import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface SsrfPolicy {
  allowPrivateTargets: boolean;
  allowedPrivateHosts: ReadonlySet<string>;
}

export type SsrfValidationResult = { ok: true; url: URL } | { ok: false; error: string };
export type DnsResolutionValidationResult = { ok: true; addresses: string[] } | { ok: false; error: string };
export type CredentialValidationResult = { ok: true } | { ok: false; error: string };

export interface LookupAddressRecord {
  address: string;
  family: number;
}

export type HostLookupFunction = (hostname: string) => Promise<LookupAddressRecord[]>;

const MAX_URL_LENGTH = 2048;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const HARD_BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "metadata.azure.internal",
]);
const HARD_BLOCKED_HOSTNAME_SUFFIXES = [
  ".metadata.google.internal",
  ".metadata.goog",
  ".metadata.azure.internal",
];
const DISCORD_WEBHOOK_HOSTS = new Set([
  "discord.com",
  "ptb.discord.com",
  "canary.discord.com",
  "discordapp.com",
  "ptb.discordapp.com",
  "canary.discordapp.com",
]);
const DISCORD_WEBHOOK_PATH_REGEX = /^\/api(?:\/v\d+)?\/webhooks\/\d{17,20}\/[A-Za-z0-9_-]{30,120}$/;
const TELEGRAM_TOKEN_REGEX = /^\d{5,15}:[A-Za-z0-9_-]{20,100}$/;
const TELEGRAM_CHAT_ID_REGEX = /^(?:-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/;

export function resolveSsrfPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): SsrfPolicy {
  const allowPrivateTargets = env.MONITORA_ALLOW_PRIVATE_TARGETS?.trim().toLowerCase() === "true";
  const rawAllowedHosts = env.MONITORA_ALLOWED_PRIVATE_HOSTS ?? "";
  const allowedPrivateHosts = new Set<string>();

  for (const entry of rawAllowedHosts.split(",")) {
    const normalized = normalizeHostname(entry);
    if (normalized.length > 0) {
      allowedPrivateHosts.add(normalized);
    }
  }

  return { allowPrivateTargets, allowedPrivateHosts };
}

function normalizeHostname(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function isHardBlockedMetadataHostname(hostname: string): boolean {
  if (HARD_BLOCKED_HOSTNAMES.has(hostname)) {
    return true;
  }
  return HARD_BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

function isLocalhostName(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost");
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (octet < 0 || octet > 255) {
      return null;
    }
    result = ((result << 8) | octet) >>> 0;
  }
  return result;
}

function ipv4InCidr(ipv4: number, baseIp: string, prefixLength: number): boolean {
  const base = parseIpv4ToUint32(baseIp);
  if (base === null) {
    return false;
  }
  if (prefixLength === 0) {
    return true;
  }
  const mask = (~0 << (32 - prefixLength)) >>> 0;
  return (ipv4 & mask) === (base & mask);
}

function expandIpv6ToGroups(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1);
  }
  const zoneIndex = ip.indexOf("%");
  if (zoneIndex !== -1) {
    ip = ip.slice(0, zoneIndex);
  }
  if (ip.length === 0) {
    return null;
  }

  let ipv4Tail: number[] = [];
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const ipv4Part = ip.slice(lastColon + 1);
    const parsedIpv4 = parseIpv4ToUint32(ipv4Part);
    if (parsedIpv4 === null) {
      return null;
    }
    ipv4Tail = [(parsedIpv4 >>> 16) & 0xffff, parsedIpv4 & 0xffff];
    ip = ip.slice(0, lastColon);
    if (ip.endsWith(":")) {
      ip = `${ip}:`;
    }
  }

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSegmentList = (segmentText: string): number[] | null => {
    if (segmentText.length === 0) {
      return [];
    }
    const pieces = segmentText.split(":");
    const groups: number[] = [];
    for (const piece of pieces) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) {
        return null;
      }
      groups.push(parseInt(piece, 16));
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const parsed = parseSegmentList(doubleColonParts[0]);
    if (parsed === null) {
      return null;
    }
    const total = [...parsed, ...ipv4Tail];
    return total.length === 8 ? total : null;
  }

  const left = parseSegmentList(doubleColonParts[0]);
  const right = parseSegmentList(doubleColonParts[1]);
  if (left === null || right === null) {
    return null;
  }

  const totalProvided = left.length + right.length + ipv4Tail.length;
  if (totalProvided > 8) {
    return null;
  }

  const zerosNeeded = 8 - totalProvided;
  return [...left, ...new Array<number>(zerosNeeded).fill(0), ...right, ...ipv4Tail];
}

function extractMappedIpv4FromIpv6(groups: number[]): number | null {
  const isIpv4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (isIpv4Mapped) {
    return ((groups[6] << 16) | groups[7]) >>> 0;
  }

  const isNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;
  if (isNat64) {
    return ((groups[6] << 16) | groups[7]) >>> 0;
  }

  return null;
}

function classifyIpv4(ipv4: number): "hard_blocked" | "private" | "public" {
  if (
    ipv4InCidr(ipv4, "0.0.0.0", 8) ||
    ipv4InCidr(ipv4, "169.254.0.0", 16) ||
    ipv4InCidr(ipv4, "100.100.100.200", 32) ||
    ipv4InCidr(ipv4, "192.0.0.192", 32) ||
    ipv4InCidr(ipv4, "224.0.0.0", 4) ||
    ipv4InCidr(ipv4, "240.0.0.0", 4)
  ) {
    return "hard_blocked";
  }

  if (
    ipv4InCidr(ipv4, "127.0.0.0", 8) ||
    ipv4InCidr(ipv4, "10.0.0.0", 8) ||
    ipv4InCidr(ipv4, "172.16.0.0", 12) ||
    ipv4InCidr(ipv4, "192.168.0.0", 16) ||
    ipv4InCidr(ipv4, "100.64.0.0", 10)
  ) {
    return "private";
  }

  return "public";
}

function classifyIpv6(groups: number[]): "hard_blocked" | "private" | "public" {
  const mappedIpv4 = extractMappedIpv4FromIpv6(groups);
  if (mappedIpv4 !== null) {
    return classifyIpv4(mappedIpv4);
  }

  const isUnspecified = groups.every((group) => group === 0);
  if (isUnspecified) {
    return "hard_blocked";
  }

  const isLinkLocal = (groups[0] & 0xffc0) === 0xfe80;
  if (isLinkLocal) {
    return "hard_blocked";
  }

  const isAwsMetadataIpv6 =
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0x0254;
  if (isAwsMetadataIpv6) {
    return "hard_blocked";
  }

  const isMulticast = (groups[0] & 0xff00) === 0xff00;
  if (isMulticast) {
    return "hard_blocked";
  }

  const isLoopback =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1;
  if (isLoopback) {
    return "private";
  }

  const isUniqueLocal = (groups[0] & 0xfe00) === 0xfc00;
  if (isUniqueLocal) {
    return "private";
  }

  return "public";
}

function classifyIpAddress(rawIp: string): "hard_blocked" | "private" | "public" | "invalid" {
  const cleaned = normalizeHostname(rawIp);
  const ipVersion = isIP(cleaned);
  if (ipVersion === 4) {
    const ipv4 = parseIpv4ToUint32(cleaned);
    return ipv4 === null ? "invalid" : classifyIpv4(ipv4);
  }
  if (ipVersion === 6) {
    const groups = expandIpv6ToGroups(cleaned);
    return groups === null ? "invalid" : classifyIpv6(groups);
  }
  return "invalid";
}

function validateIpAgainstPolicy(
  ipAddress: string,
  originalHostname: string,
  policy: SsrfPolicy
): { ok: true } | { ok: false; error: string } {
  const classification = classifyIpAddress(ipAddress);
  if (classification === "invalid") {
    return { ok: false, error: `Invalid IP address "${ipAddress}"` };
  }
  if (classification === "hard_blocked") {
    return { ok: false, error: "Target address belongs to a restricted metadata, link-local, or reserved range" };
  }
  if (classification === "private") {
    const explicitlyAllowed =
      policy.allowPrivateTargets ||
      policy.allowedPrivateHosts.has(originalHostname) ||
      policy.allowedPrivateHosts.has(normalizeHostname(ipAddress));
    if (!explicitlyAllowed) {
      return {
        ok: false,
        error: "Target address belongs to a private or loopback network blocked by SSRF policy",
      };
    }
  }
  return { ok: true };
}

export function validateTargetUrlPolicy(
  rawUrl: string,
  options: { requireHttps?: boolean; policy: SsrfPolicy }
): SsrfValidationResult {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { ok: false, error: "Target URL must be a non-empty string" };
  }
  if (rawUrl.length > MAX_URL_LENGTH) {
    return { ok: false, error: `Target URL exceeds maximum length of ${MAX_URL_LENGTH} characters` };
  }
  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    return { ok: false, error: "Target URL must not contain control characters" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Target URL is not a valid URL" };
  }

  if (options.requireHttps) {
    if (parsed.protocol !== "https:") {
      return { ok: false, error: "Target URL must use the https:// protocol" };
    }
  } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Target URL must use http:// or https:// protocol" };
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, error: "Target URL must not contain embedded credentials" };
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (hostname.length === 0) {
    return { ok: false, error: "Target URL must include a valid hostname" };
  }

  if (isHardBlockedMetadataHostname(hostname)) {
    return { ok: false, error: "Target hostname is a restricted cloud metadata endpoint" };
  }

  if (isLocalhostName(hostname)) {
    const allowed = options.policy.allowPrivateTargets || options.policy.allowedPrivateHosts.has(hostname);
    if (!allowed) {
      return { ok: false, error: "Localhost targets are blocked by SSRF policy" };
    }
  }

  if (isIP(hostname) !== 0) {
    const ipCheck = validateIpAgainstPolicy(hostname, hostname, options.policy);
    if (!ipCheck.ok) {
      return ipCheck;
    }
  }

  return { ok: true, url: parsed };
}

export async function resolveAndValidateHostname(
  hostname: string,
  policy: SsrfPolicy,
  lookupFn?: HostLookupFunction
): Promise<DnsResolutionValidationResult> {
  const normalized = normalizeHostname(hostname);
  if (normalized.length === 0) {
    return { ok: false, error: "Hostname must be non-empty" };
  }
  if (isHardBlockedMetadataHostname(normalized)) {
    return { ok: false, error: "Target hostname is a restricted cloud metadata endpoint" };
  }

  if (isIP(normalized) !== 0) {
    const ipCheck = validateIpAgainstPolicy(normalized, normalized, policy);
    if (!ipCheck.ok) {
      return ipCheck;
    }
    return { ok: true, addresses: [normalized] };
  }

  if (isLocalhostName(normalized)) {
    const allowed = policy.allowPrivateTargets || policy.allowedPrivateHosts.has(normalized);
    if (!allowed) {
      return { ok: false, error: "Localhost targets are blocked by SSRF policy" };
    }
  }

  let records: LookupAddressRecord[];
  try {
    records = lookupFn
      ? await lookupFn(normalized)
      : await dnsLookup(normalized, { all: true, verbatim: true });
  } catch {
    return { ok: false, error: `Failed to resolve hostname "${normalized}"` };
  }

  if (records.length === 0) {
    return { ok: false, error: `Hostname "${normalized}" did not resolve to any IP address` };
  }

  const validatedAddresses: string[] = [];
  for (const record of records) {
    const ipCheck = validateIpAgainstPolicy(record.address, normalized, policy);
    if (!ipCheck.ok) {
      return ipCheck;
    }
    validatedAddresses.push(record.address);
  }

  return { ok: true, addresses: validatedAddresses };
}

export function validateDiscordWebhookUrl(rawUrl: string): SsrfValidationResult {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { ok: false, error: "Discord webhook URL must be a non-empty string" };
  }
  if (rawUrl.length > MAX_URL_LENGTH) {
    return { ok: false, error: "Discord webhook URL is too long" };
  }
  if (CONTROL_CHAR_REGEX.test(rawUrl)) {
    return { ok: false, error: "Discord webhook URL must not contain control characters" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Discord webhook URL is not a valid URL" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Discord webhook URL must use https://" };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, error: "Discord webhook URL must not include embedded credentials" };
  }
  if (parsed.port.length > 0) {
    return { ok: false, error: "Discord webhook URL must use the default HTTPS port" };
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (!DISCORD_WEBHOOK_HOSTS.has(hostname)) {
    return { ok: false, error: "Discord webhook URL must point to an official Discord host" };
  }
  if (!DISCORD_WEBHOOK_PATH_REGEX.test(parsed.pathname)) {
    return { ok: false, error: "Discord webhook URL path does not match the expected webhook format" };
  }

  return { ok: true, url: parsed };
}

export function validateTelegramCredentials(botToken: string, chatId: string): CredentialValidationResult {
  if (typeof botToken !== "string" || !TELEGRAM_TOKEN_REGEX.test(botToken.trim())) {
    return { ok: false, error: "Telegram bot token format is invalid" };
  }
  if (typeof chatId !== "string" || !TELEGRAM_CHAT_ID_REGEX.test(chatId.trim())) {
    return { ok: false, error: "Telegram chat ID must be a numeric ID or @channel username" };
  }
  return { ok: true };
}
