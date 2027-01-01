import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";

import { registerRuntimeSecret, unregisterRuntimeSecret } from "./redaction.js";

export const ADMIN_SESSION_COOKIE_NAME = "monitora_admin_session";
export const MIN_ADMIN_TOKEN_LENGTH = 24;
export const MAX_ADMIN_SESSIONS = 10;
export const SESSION_IDLE_TTL_MS = 8 * 60 * 60 * 1000;
export const SESSION_ABSOLUTE_TTL_MS = 24 * 60 * 60 * 1000;
export const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
export const MAX_LOGIN_FAILURES_PER_IP = 5;
export const MAX_LOGIN_FAILURES_GLOBAL = 10;

const ADMIN_TOKEN_FILENAME = ".admin-token";
const MAX_TRACKED_LOGIN_IPS = 2000;

export class AdminAuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminAuthConfigError";
  }
}

export interface AdminAuthManagerOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  trustProxy?: boolean;
  httpHost?: string;
  now?: () => Date;
  onSessionRevoked?: (sessionHash: string) => void;
  onWarning?: (message: string) => void;
}

interface AdminSessionRecord {
  rawSessionId: string;
  csrfToken: string;
  createdAtMs: number;
  lastSeenAtMs: number;
  expiresAtMs: number;
  absoluteExpiresAtMs: number;
}

export interface CreatedAdminSession {
  sessionId: string;
  csrfToken: string;
  expiresAt: string;
}

export type AdminAuthResult =
  | {
      authenticated: true;
      method: "cookie";
      sessionId: string;
      sessionHash: string;
      csrfToken: string;
      expiresAt: string;
      expiresAtMs: number;
    }
  | {
      authenticated: true;
      method: "bearer";
      sessionHash: null;
      csrfToken: null;
      expiresAt: null;
      expiresAtMs: null;
    }
  | {
      authenticated: false;
      rateLimited?: true;
      retryAfterSeconds?: number;
      bearerFailed?: true;
    };

export type LoginAttemptResult =
  | { status: "ok"; sessionId: string; csrfToken: string; expiresAt: string }
  | { status: "invalid" }
  | { status: "rate_limited"; retryAfterSeconds: number };

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf-8").digest();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf-8").digest("hex");
}

function constantTimeCompareStrings(left: string, right: string): boolean {
  return timingSafeEqual(sha256Buffer(left), sha256Buffer(right));
}

function restrictFilePermissions(filePath: string): void {
  if (process.platform === "win32") {
    return;
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
  }
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function loadOrCreateAdminTokenFile(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokenPath = join(dataDir, ADMIN_TOKEN_FILENAME);
  const generatedToken = randomBytes(32).toString("hex");

  try {
    writeFileSync(tokenPath, `${generatedToken}\n`, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    restrictFilePermissions(tokenPath);
    return generatedToken;
  } catch (error) {
    if (!isErrnoWithCode(error, "EEXIST")) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AdminAuthConfigError(`Failed to initialize admin token file: ${reason}`);
    }
  }

  const existingToken = readFileSync(tokenPath, "utf-8").trim();
  if (existingToken.length < MIN_ADMIN_TOKEN_LENGTH) {
    throw new AdminAuthConfigError(
      `Persisted admin token must be at least ${MIN_ADMIN_TOKEN_LENGTH} characters long`
    );
  }
  restrictFilePermissions(tokenPath);
  return existingToken;
}

export function parseSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader || cookieHeader.length === 0) {
    return undefined;
  }
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const separatorIndex = pair.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }
    const name = pair.slice(0, separatorIndex).trim();
    if (name !== ADMIN_SESSION_COOKIE_NAME) {
      continue;
    }
    const value = pair.slice(separatorIndex + 1).trim();
    return value.length > 0 ? value : undefined;
  }
  return undefined;
}

export function buildSessionCookieHeader(
  sessionId: string,
  options: { secure: boolean; maxAgeSeconds?: number }
): string {
  const maxAge = options.maxAgeSeconds ?? Math.floor(SESSION_IDLE_TTL_MS / 1000);
  const parts = [
    `${ADMIN_SESSION_COOKIE_NAME}=${sessionId}`,
    "Path=/api/admin",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAge}`,
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearCookieHeader(options: { secure: boolean }): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE_NAME}=`,
    "Path=/api/admin",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function isRequestSecure(req: IncomingMessage, trustProxy: boolean): boolean {
  const socket = req.socket as { encrypted?: boolean };
  if (socket.encrypted === true) {
    return true;
  }
  if (trustProxy) {
    const forwardedProto = req.headers["x-forwarded-proto"];
    if (typeof forwardedProto === "string") {
      const firstProto = forwardedProto.split(",")[0]?.trim().toLowerCase();
      if (firstProto === "https") {
        return true;
      }
    }
  }
  return false;
}

export function verifyCsrfToken(expectedCsrfToken: string, providedCsrfToken: string | undefined): boolean {
  if (typeof providedCsrfToken !== "string" || providedCsrfToken.length === 0) {
    return false;
  }
  return constantTimeCompareStrings(expectedCsrfToken, providedCsrfToken);
}

const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK_BIND_HOSTS.has(normalized);
}

export class AdminAuthManager {
  private readonly tokenDigest: Buffer;
  private readonly rawMasterToken: string;
  private readonly tokenSource: "env" | "file";
  private readonly nowFn: () => Date;
  private onSessionRevoked?: (sessionHash: string) => void;
  private readonly sessions = new Map<string, AdminSessionRecord>();
  private readonly globalFailedTimestamps: number[] = [];
  private readonly ipFailedTimestamps = new Map<string, number[]>();

  constructor(options: AdminAuthManagerOptions) {
    const env = options.env ?? process.env;
    this.nowFn = options.now ?? (() => new Date());
    this.onSessionRevoked = options.onSessionRevoked;

    const envToken = env.MONITORA_ADMIN_TOKEN?.trim();
    if (envToken && envToken.length > 0) {
      if (envToken.length < MIN_ADMIN_TOKEN_LENGTH) {
        throw new AdminAuthConfigError(
          `MONITORA_ADMIN_TOKEN must be at least ${MIN_ADMIN_TOKEN_LENGTH} characters long`
        );
      }
      this.rawMasterToken = envToken;
      this.tokenSource = "env";
    } else {
      const isProduction = env.NODE_ENV?.trim().toLowerCase() === "production";
      const trustProxy =
        options.trustProxy === true || env.HTTP_TRUST_PROXY?.trim().toLowerCase() === "true";
      if (isProduction && trustProxy) {
        throw new AdminAuthConfigError(
          "MONITORA_ADMIN_TOKEN must be explicitly configured when NODE_ENV=production and HTTP_TRUST_PROXY=true"
        );
      }
      this.rawMasterToken = loadOrCreateAdminTokenFile(options.dataDir);
      this.tokenSource = "file";

      const effectiveHost = options.httpHost ?? env.HTTP_HOST;
      if (isProduction && effectiveHost && !isLoopbackHost(effectiveHost)) {
        const warningMessage =
          `MONITORA_ADMIN_TOKEN is not explicitly set while running in production on non-loopback host "${effectiveHost}"; set MONITORA_ADMIN_TOKEN for hardened deployments`;
        if (options.onWarning) {
          options.onWarning(warningMessage);
        } else {
          console.warn(warningMessage);
        }
      }
    }

    this.tokenDigest = sha256Buffer(this.rawMasterToken);
    registerRuntimeSecret(this.rawMasterToken);
  }

  getTokenSource(): "env" | "file" {
    return this.tokenSource;
  }

  setOnSessionRevoked(callback: (sessionHash: string) => void): void {
    this.onSessionRevoked = callback;
  }

  getTokenHint(): string {
    if (this.tokenSource === "env") {
      return "Configured via MONITORA_ADMIN_TOKEN environment variable";
    }
    return "Configured via MONITORA_ADMIN_TOKEN or data/.admin-token";
  }

  get activeSessionCount(): number {
    this.pruneExpiredSessions(this.nowFn().getTime());
    return this.sessions.size;
  }

  verifyToken(candidate: string): boolean {
    if (typeof candidate !== "string" || candidate.length === 0) {
      return false;
    }
    return timingSafeEqual(sha256Buffer(candidate), this.tokenDigest);
  }

  checkLoginRateLimit(clientIp: string, now: Date = this.nowFn()): { allowed: boolean; retryAfterSeconds: number } {
    const nowMs = now.getTime();
    this.pruneLoginFailures(nowMs);

    if (this.globalFailedTimestamps.length >= MAX_LOGIN_FAILURES_GLOBAL) {
      const oldestGlobal = this.globalFailedTimestamps[0];
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldestGlobal + LOGIN_RATE_LIMIT_WINDOW_MS - nowMs) / 1000)
      );
      return { allowed: false, retryAfterSeconds };
    }

    const ipList = this.ipFailedTimestamps.get(clientIp);
    if (ipList && ipList.length >= MAX_LOGIN_FAILURES_PER_IP) {
      const oldestIp = ipList[0];
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldestIp + LOGIN_RATE_LIMIT_WINDOW_MS - nowMs) / 1000)
      );
      return { allowed: false, retryAfterSeconds };
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  recordFailedLogin(clientIp: string, now: Date = this.nowFn()): void {
    const nowMs = now.getTime();
    this.pruneLoginFailures(nowMs);
    this.globalFailedTimestamps.push(nowMs);

    let ipList = this.ipFailedTimestamps.get(clientIp);
    if (!ipList) {
      while (this.ipFailedTimestamps.size >= MAX_TRACKED_LOGIN_IPS) {
        const oldestKey = this.ipFailedTimestamps.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.ipFailedTimestamps.delete(oldestKey);
      }
      ipList = [];
      this.ipFailedTimestamps.set(clientIp, ipList);
    }
    ipList.push(nowMs);
  }

  resetIpFailures(clientIp: string): void {
    this.ipFailedTimestamps.delete(clientIp);
  }

  createSession(now: Date = this.nowFn()): CreatedAdminSession {
    const nowMs = now.getTime();
    this.pruneExpiredSessions(nowMs);

    while (this.sessions.size >= MAX_ADMIN_SESSIONS) {
      this.evictLeastRecentlyUsedSession();
    }

    const sessionId = randomBytes(32).toString("hex");
    const csrfToken = randomBytes(32).toString("hex");
    const sessionHash = sha256Hex(sessionId);
    const expiresAtMs = nowMs + SESSION_IDLE_TTL_MS;
    const absoluteExpiresAtMs = nowMs + SESSION_ABSOLUTE_TTL_MS;

    registerRuntimeSecret(sessionId);
    registerRuntimeSecret(csrfToken);

    this.sessions.set(sessionHash, {
      rawSessionId: sessionId,
      csrfToken,
      createdAtMs: nowMs,
      lastSeenAtMs: nowMs,
      expiresAtMs,
      absoluteExpiresAtMs,
    });

    return {
      sessionId,
      csrfToken,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  attemptLogin(token: string, clientIp: string, now: Date = this.nowFn()): LoginAttemptResult {
    const limitCheck = this.checkLoginRateLimit(clientIp, now);
    if (!limitCheck.allowed) {
      return { status: "rate_limited", retryAfterSeconds: limitCheck.retryAfterSeconds };
    }

    if (!this.verifyToken(token)) {
      this.recordFailedLogin(clientIp, now);
      return { status: "invalid" };
    }

    this.resetIpFailures(clientIp);
    const created = this.createSession(now);
    return {
      status: "ok",
      sessionId: created.sessionId,
      csrfToken: created.csrfToken,
      expiresAt: created.expiresAt,
    };
  }

  authenticateRequest(
    req: IncomingMessage,
    clientIp?: string,
    now: Date = this.nowFn()
  ): AdminAuthResult {
    const effectiveIp = clientIp ?? req.socket?.remoteAddress ?? "unknown";
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.length > 0) {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (match) {
        const limitCheck = this.checkLoginRateLimit(effectiveIp, now);
        if (!limitCheck.allowed) {
          return {
            authenticated: false,
            rateLimited: true,
            retryAfterSeconds: limitCheck.retryAfterSeconds,
          };
        }
        const bearerToken = match[1].trim();
        if (this.verifyToken(bearerToken)) {
          this.resetIpFailures(effectiveIp);
          return {
            authenticated: true,
            method: "bearer",
            sessionHash: null,
            csrfToken: null,
            expiresAt: null,
            expiresAtMs: null,
          };
        }
        this.recordFailedLogin(effectiveIp, now);
        return { authenticated: false, bearerFailed: true };
      }
    }

    const sessionId = parseSessionCookie(req.headers.cookie);
    if (!sessionId) {
      return { authenticated: false };
    }

    const nowMs = now.getTime();
    const sessionHash = sha256Hex(sessionId);
    const record = this.sessions.get(sessionHash);
    if (!record) {
      return { authenticated: false };
    }

    if (nowMs >= record.expiresAtMs || nowMs >= record.absoluteExpiresAtMs) {
      this.removeSessionByHash(sessionHash, record);
      return { authenticated: false };
    }

    record.lastSeenAtMs = nowMs;
    record.expiresAtMs = Math.min(nowMs + SESSION_IDLE_TTL_MS, record.absoluteExpiresAtMs);
    this.sessions.delete(sessionHash);
    this.sessions.set(sessionHash, record);

    return {
      authenticated: true,
      method: "cookie",
      sessionId,
      sessionHash,
      csrfToken: record.csrfToken,
      expiresAt: new Date(record.expiresAtMs).toISOString(),
      expiresAtMs: record.expiresAtMs,
    };
  }

  revokeSession(sessionId: string): void {
    const sessionHash = sha256Hex(sessionId);
    const record = this.sessions.get(sessionHash);
    if (record) {
      this.removeSessionByHash(sessionHash, record);
    }
  }

  verifyCsrfToken(expectedCsrfToken: string, providedCsrfToken: string | undefined): boolean {
    return verifyCsrfToken(expectedCsrfToken, providedCsrfToken);
  }

  destroy(): void {
    for (const [hash, record] of this.sessions.entries()) {
      this.removeSessionByHash(hash, record);
    }
    unregisterRuntimeSecret(this.rawMasterToken);
  }

  private removeSessionByHash(sessionHash: string, record: AdminSessionRecord): void {
    this.sessions.delete(sessionHash);
    unregisterRuntimeSecret(record.rawSessionId);
    unregisterRuntimeSecret(record.csrfToken);
    try {
      this.onSessionRevoked?.(sessionHash);
    } catch {
    }
  }

  private pruneExpiredSessions(nowMs: number): void {
    for (const [hash, record] of this.sessions.entries()) {
      if (nowMs >= record.expiresAtMs || nowMs >= record.absoluteExpiresAtMs) {
        this.removeSessionByHash(hash, record);
      }
    }
  }

  private evictLeastRecentlyUsedSession(): void {
    let oldestHash: string | undefined;
    let oldestRecord: AdminSessionRecord | undefined;

    for (const [hash, record] of this.sessions.entries()) {
      if (!oldestRecord || record.lastSeenAtMs < oldestRecord.lastSeenAtMs) {
        oldestHash = hash;
        oldestRecord = record;
      }
    }

    if (oldestHash !== undefined && oldestRecord !== undefined) {
      this.removeSessionByHash(oldestHash, oldestRecord);
    }
  }

  private pruneLoginFailures(nowMs: number): void {
    const cutoff = nowMs - LOGIN_RATE_LIMIT_WINDOW_MS;
    while (this.globalFailedTimestamps.length > 0 && this.globalFailedTimestamps[0] <= cutoff) {
      this.globalFailedTimestamps.shift();
    }

    for (const [ip, timestamps] of this.ipFailedTimestamps.entries()) {
      while (timestamps.length > 0 && timestamps[0] <= cutoff) {
        timestamps.shift();
      }
      if (timestamps.length === 0) {
        this.ipFailedTimestamps.delete(ip);
      }
    }
  }
}
