import type { IncomingMessage } from "node:http";

export const DEFAULT_MAX_JSON_BODY_BYTES = 65_536;
const MAX_JSON_DEPTH = 32;
const DEFAULT_ALLOWED_ADMIN_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_OR_WHITESPACE_REGEX = /[\x00-\x20\x7f]/;

export type HttpGuardStatusCode = 400 | 403 | 413 | 415;

export class HttpGuardError extends Error {
  constructor(
    public readonly statusCode: HttpGuardStatusCode,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "HttpGuardError";
  }
}

function normalizeHostEntry(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || CONTROL_OR_WHITESPACE_REGEX.test(trimmed)) {
    return null;
  }

  if (trimmed.startsWith("[")) {
    const closingBracket = trimmed.indexOf("]");
    if (closingBracket === -1) {
      return null;
    }
    const ipv6Host = trimmed.slice(1, closingBracket);
    const remainder = trimmed.slice(closingBracket + 1);
    if (remainder.length > 0 && !/^:\d{1,5}$/.test(remainder)) {
      return null;
    }
    return ipv6Host.length > 0 ? ipv6Host : null;
  }

  const colonCount = (trimmed.match(/:/g) ?? []).length;
  if (colonCount > 1) {
    return trimmed;
  }
  if (colonCount === 1) {
    const separator = trimmed.indexOf(":");
    const hostPart = trimmed.slice(0, separator);
    const portPart = trimmed.slice(separator + 1);
    if (!/^\d{1,5}$/.test(portPart) || hostPart.length === 0) {
      return null;
    }
    return hostPart;
  }

  return trimmed;
}

export function resolveExtraAllowedHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.MONITORA_ALLOWED_HOSTS?.trim();
  if (!raw) {
    return [];
  }
  const hosts: string[] = [];
  for (const part of raw.split(",")) {
    const normalized = normalizeHostEntry(part);
    if (normalized) {
      hosts.push(normalized);
    }
  }
  return hosts;
}

export function isAllowedAdminHost(
  hostHeader: string | undefined,
  extraAllowedHosts: readonly string[] = []
): boolean {
  if (typeof hostHeader !== "string" || hostHeader.trim().length === 0) {
    return false;
  }
  if (hostHeader.includes(",")) {
    return false;
  }
  const hostname = normalizeHostEntry(hostHeader);
  if (!hostname) {
    return false;
  }
  if (DEFAULT_ALLOWED_ADMIN_HOSTS.has(hostname)) {
    return true;
  }
  for (const extra of extraAllowedHosts) {
    const normalizedExtra = normalizeHostEntry(extra);
    if (normalizedExtra && normalizedExtra === hostname) {
      return true;
    }
  }
  return false;
}

export function validateAdminMutationOrigin(
  req: IncomingMessage,
  options: { requireOrigin?: boolean } = {}
): { ok: true } | { ok: false; error: string } {
  const requireOrigin = options.requireOrigin !== false;
  const secFetchSite = req.headers["sec-fetch-site"];
  if (typeof secFetchSite === "string" && secFetchSite.trim().length > 0) {
    if (secFetchSite.trim().toLowerCase() !== "same-origin") {
      return { ok: false, error: "Cross-site mutation blocked by Sec-Fetch-Site policy" };
    }
  }

  const originHeader = req.headers.origin;
  if (originHeader === undefined || originHeader.trim().length === 0) {
    if (requireOrigin) {
      return { ok: false, error: "Missing Origin header on admin mutation" };
    }
    return { ok: true };
  }

  const trimmedOrigin = originHeader.trim();
  if (trimmedOrigin === "null") {
    return { ok: false, error: "Null Origin header is not allowed" };
  }

  const hostHeader = req.headers.host;
  if (typeof hostHeader !== "string" || hostHeader.trim().length === 0) {
    return { ok: false, error: "Missing Host header" };
  }

  let parsedOrigin: URL;
  let parsedHost: URL;
  try {
    parsedOrigin = new URL(trimmedOrigin);
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
      return { ok: false, error: "Invalid Origin protocol" };
    }
    parsedHost = new URL(`${parsedOrigin.protocol}//${hostHeader.trim()}`);
  } catch {
    return { ok: false, error: "Invalid Origin or Host header" };
  }

  if (parsedOrigin.host.toLowerCase() !== parsedHost.host.toLowerCase()) {
    return { ok: false, error: "Origin header does not match Host header" };
  }

  return { ok: true };
}

function isJsonContentType(contentTypeHeader: string | undefined): boolean {
  if (typeof contentTypeHeader !== "string") {
    return false;
  }
  const mediaType = contentTypeHeader.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function assertNoForbiddenKeys(value: unknown, depth: number = 0): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new HttpGuardError(400, "BAD_REQUEST", "JSON payload nesting depth exceeded");
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const element of value) {
      assertNoForbiddenKeys(element, depth + 1);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new HttpGuardError(400, "BAD_REQUEST", `Forbidden property name "${key}" in JSON payload`);
    }
    assertNoForbiddenKeys(record[key], depth + 1);
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = DEFAULT_MAX_JSON_BODY_BYTES
): Promise<unknown> {
  const contentTypeHeader = req.headers["content-type"];
  if (contentTypeHeader !== undefined && contentTypeHeader.trim().length > 0 && !isJsonContentType(contentTypeHeader)) {
    throw new HttpGuardError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  }

  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string" && /^\d+$/.test(contentLengthHeader.trim())) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (declaredLength > maxBytes) {
      throw new HttpGuardError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${maxBytes} bytes`);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const bufferChunk = typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : (chunk as Buffer);
    totalBytes += bufferChunk.length;
    if (totalBytes > maxBytes) {
      throw new HttpGuardError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(bufferChunk);
  }

  if (totalBytes === 0) {
    return undefined;
  }

  if (!isJsonContentType(contentTypeHeader)) {
    throw new HttpGuardError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  }

  const rawText = Buffer.concat(chunks, totalBytes).toString("utf-8").trim();
  if (rawText.length === 0) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new HttpGuardError(400, "BAD_REQUEST", "Invalid JSON payload");
  }

  assertNoForbiddenKeys(parsed);
  return parsed;
}
