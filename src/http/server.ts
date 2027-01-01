import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";

import type { Target } from "../config/schema.js";
import type { StateStore } from "../monitoring/state-store.js";
import { isAllowedAdminHost } from "../security/http-guards.js";
import type { PersistenceRepository } from "../storage/repository.js";
import type { AdminRouter } from "./admin-router.js";
import {
  buildPublicIncidents,
  buildPublicLatencyPayload,
  buildPublicStatusPayload,
  isTargetPublic,
} from "./public-status.js";
import type { AdminSseHub } from "./sse-hub.js";
import { serveStaticPanelRequest } from "./static-panel.js";
import { renderStatusPageHtml, STATUS_PAGE_CSS, STATUS_PAGE_JS } from "./status-page.js";

export interface HttpAdminServerOptions {
  enabled: boolean;
  router: AdminRouter;
  panelDistDir: string;
  extraAllowedHosts: string[];
  sseHub: AdminSseHub;
}

export interface HttpStatusServerOptions {
  port: number;
  host: string;
  monitorName: string;
  getMonitorName?: () => string;
  isPublicStatusEnabled?: () => boolean;
  admin?: HttpAdminServerOptions;
  getTargets: () => Target[];
  stateStore: StateStore;
  repository: PersistenceRepository;
  trustProxy?: boolean;
  rateLimitPerMinute?: number;
  statusCacheTtlMs?: number;
  now?: () => Date;
  onError?: (message: string) => void;
}

export interface RunningHttpServer {
  readonly port: number;
  readonly host: string;
  readonly server: Server;
  invalidateCache(): void;
  close(timeoutMs?: number): Promise<void>;
}

const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;
const RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_STATUS_CACHE_TTL_MS = 2_000;
const MAX_RATE_LIMIT_CLIENTS = 2000;
const MAX_API_CACHE_ENTRIES = 200;
const MAX_URL_LENGTH = 2048;

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
};

interface RateLimitBucket {
  count: number;
  resetAtMs: number;
}

export class ClientRateLimiter {
  private readonly buckets = new Map<string, RateLimitBucket>();

  constructor(
    private readonly maxRequestsPerWindow: number,
    private readonly maxClients: number = MAX_RATE_LIMIT_CLIENTS
  ) {}

  get size(): number {
    return this.buckets.size;
  }

  check(clientIp: string, nowMs: number): { allowed: boolean; retryAfterSeconds: number } {
    const existing = this.buckets.get(clientIp);
    if (existing && existing.resetAtMs > nowMs) {
      if (existing.count >= this.maxRequestsPerWindow) {
        const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000));
        return { allowed: false, retryAfterSeconds };
      }
      existing.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (existing) {
      this.buckets.delete(clientIp);
    }

    while (this.buckets.size >= this.maxClients) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.buckets.delete(oldestKey);
    }

    this.buckets.set(clientIp, { count: 1, resetAtMs: nowMs + RATE_LIMIT_WINDOW_MS });
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

interface CacheEntry<T> {
  payload: T;
  expiresAtMs: number;
}

class BoundedTtlCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number = MAX_API_CACHE_ENTRIES
  ) {}

  getOrCompute<T>(key: string, nowMs: number, compute: () => T): T {
    if (this.ttlMs <= 0) {
      return compute();
    }

    const existing = this.entries.get(key);
    if (existing && nowMs < existing.expiresAtMs) {
      return existing.payload as T;
    }

    if (existing) {
      this.entries.delete(key);
    }

    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.entries.delete(oldestKey);
    }

    const payload = compute();
    this.entries.set(key, { payload, expiresAtMs: nowMs + this.ttlMs });
    return payload;
  }
  clear(): void {
    this.entries.clear();
  }
}

function resolveClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.length > 0) {
      const candidates = forwarded
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0 && part.length <= 64);
      const proxyAppendedIp = candidates[candidates.length - 1];
      if (proxyAppendedIp && isIP(proxyAppendedIp) !== 0) {
        return proxyAppendedIp;
      }
    }
  }
  return req.socket.remoteAddress ?? "unknown";
}

function writeResponse(
  res: ServerResponse,
  statusCode: number,
  contentType: string,
  body: string,
  isHead: boolean,
  extraHeaders: Record<string, string> = {}
): void {
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    "Content-Type": contentType,
    "Content-Length": String(Buffer.byteLength(body, "utf-8")),
    ...extraHeaders,
  };
  res.writeHead(statusCode, headers);
  if (isHead) {
    res.end();
    return;
  }
  res.end(body);
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  isHead: boolean,
  extraHeaders: Record<string, string> = {}
): void {
  writeResponse(res, statusCode, "application/json; charset=utf-8", JSON.stringify(payload), isHead, {
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
}

function parsePositiveIntegerParam(raw: string | null, fallback: number, min: number, max: number): number | null {
  if (raw === null || raw.length === 0) {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

export function startHttpStatusServer(options: HttpStatusServerOptions): Promise<RunningHttpServer> {
  const nowFn = options.now ?? (() => new Date());
  const trustProxy = options.trustProxy === true;
  const cacheTtlMs = options.statusCacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS;
  const rateLimiter = new ClientRateLimiter(options.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MINUTE);
  const statusCache = new BoundedTtlCache(cacheTtlMs, 2);
  const apiCache = new BoundedTtlCache(cacheTtlMs);
  const onError = options.onError ?? ((message: string) => console.error(message));
  const resolveMonitorName = (): string => options.getMonitorName?.() ?? options.monitorName;
  const isPublicEnabled = (): boolean => (options.isPublicStatusEnabled ? options.isPublicStatusEnabled() : true);
  const adminEnabled = options.admin?.enabled === true;

  const server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const isHead = method === "HEAD";
    const now = nowFn();
    const clientIp = resolveClientIp(req, trustProxy);

    const rawUrl = req.url ?? "/";
    if (rawUrl.length > MAX_URL_LENGTH) {
      writeJson(res, 414, { error: "Request URI too long" }, isHead, { Connection: "close" });
      return;
    }

    let requestUrl: URL;
    try {
      requestUrl = new URL(rawUrl, "http://localhost");
    } catch {
      writeJson(res, 400, { error: "Invalid request URL" }, isHead);
      return;
    }

    const pathname = requestUrl.pathname;

    if (pathname === "/api/admin" || pathname.startsWith("/api/admin/")) {
      if (!adminEnabled || !options.admin) {
        writeJson(res, 404, { error: "Not found" }, isHead);
        return;
      }
      void options.admin.router.handleRequest(req, res, requestUrl, clientIp).catch((error) => {
        const errorName = error instanceof Error ? error.name : "Error";
        onError(`HTTP admin router error on ${pathnameForLog(pathname)}: ${errorName}`);
        if (!res.headersSent) {
          writeJson(res, 500, { error: "Internal server error", code: "INTERNAL_ERROR" }, isHead);
        }
      });
      return;
    }

    const rateCheck = rateLimiter.check(clientIp, now.getTime());

    if (!rateCheck.allowed) {
      writeJson(res, 429, { error: "Too many requests" }, isHead, {
        "Retry-After": String(rateCheck.retryAfterSeconds),
      });
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      writeJson(res, 405, { error: "Method not allowed" }, false, {
        Allow: "GET, HEAD",
        Connection: "close",
      });
      return;
    }

    try {
      if (pathname === "/admin" || pathname === "/admin/") {
        if (!adminEnabled || !options.admin) {
          writeJson(res, 404, { error: "Not found" }, isHead);
          return;
        }
        if (!isAllowedAdminHost(req.headers.host, options.admin.extraAllowedHosts)) {
          writeJson(res, 403, { error: "Forbidden host" }, isHead);
          return;
        }
        res.writeHead(302, {
          ...SECURITY_HEADERS,
          Location: "/panel/",
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      if (pathname === "/panel" || pathname.startsWith("/panel/")) {
        if (!adminEnabled || !options.admin) {
          writeJson(res, 404, { error: "Not found" }, isHead);
          return;
        }
        if (!isAllowedAdminHost(req.headers.host, options.admin.extraAllowedHosts)) {
          writeJson(res, 403, { error: "Forbidden host" }, isHead);
          return;
        }
        serveStaticPanelRequest(req, res, pathname, options.admin.panelDistDir, isHead);
        return;
      }

      if (pathname === "/health") {
        const dbHealthy = options.repository.ping();
        if (!dbHealthy) {
          writeJson(res, 503, { status: "degraded", timestamp: now.toISOString() }, isHead);
          return;
        }
        writeJson(res, 200, { status: "ok", timestamp: now.toISOString() }, isHead);
        return;
      }

      if (!isPublicEnabled()) {
        if (
          pathname === "/" &&
          adminEnabled &&
          options.admin &&
          isAllowedAdminHost(req.headers.host, options.admin.extraAllowedHosts)
        ) {
          res.writeHead(302, {
            ...SECURITY_HEADERS,
            Location: "/panel/",
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        writeJson(res, 404, { error: "Not found" }, isHead);
        return;
      }

      if (pathname === "/" || pathname === "/status") {
        writeResponse(res, 200, "text/html; charset=utf-8", renderStatusPageHtml(resolveMonitorName()), isHead, {
          "Cache-Control": "no-cache",
        });
        return;
      }

      if (pathname === "/assets/status.css") {
        writeResponse(res, 200, "text/css; charset=utf-8", STATUS_PAGE_CSS, isHead, {
          "Cache-Control": "public, max-age=300",
        });
        return;
      }

      if (pathname === "/assets/status.js") {
        writeResponse(res, 200, "application/javascript; charset=utf-8", STATUS_PAGE_JS, isHead, {
          "Cache-Control": "public, max-age=300",
        });
        return;
      }

      if (pathname === "/api/status") {
        const currentMonitorName = resolveMonitorName();
        const payload = statusCache.getOrCompute(`status:${currentMonitorName}`, now.getTime(), () =>
          buildPublicStatusPayload(
            currentMonitorName,
            options.getTargets(),
            options.stateStore,
            options.repository,
            now
          )
        );
        writeJson(res, 200, payload, isHead);
        return;
      }

      if (pathname === "/api/incidents") {
        const limit = parsePositiveIntegerParam(requestUrl.searchParams.get("limit"), 25, 1, 100);
        if (limit === null) {
          writeJson(res, 400, { error: "Invalid limit parameter (expected integer between 1 and 100)" }, isHead);
          return;
        }
        const allIncidents = statusCache.getOrCompute("incidents:all", now.getTime(), () => {
          const publicTargets = options.getTargets().filter(isTargetPublic);
          const byId = new Map(publicTargets.map((target) => [target.id, target]));
          return buildPublicIncidents(byId, options.repository, 100);
        });
        writeJson(res, 200, { incidents: allIncidents.slice(0, limit) }, isHead);
        return;
      }

      const latencyMatch = /^\/api\/services\/([^/]+)\/latency$/.exec(pathname);
      if (latencyMatch) {
        let targetId: string;
        try {
          targetId = decodeURIComponent(latencyMatch[1]);
        } catch {
          writeJson(res, 400, { error: "Invalid service identifier" }, isHead);
          return;
        }

        const windowHours = parsePositiveIntegerParam(requestUrl.searchParams.get("hours"), 24, 1, 720);
        if (windowHours === null) {
          writeJson(res, 400, { error: "Invalid hours parameter (expected integer between 1 and 720)" }, isHead);
          return;
        }

        const target = options.getTargets().find((candidate) => candidate.id === targetId && isTargetPublic(candidate));
        if (!target) {
          writeJson(res, 404, { error: "Service not found" }, isHead);
          return;
        }

        const payload = apiCache.getOrCompute(`latency:${target.id}:${windowHours}`, now.getTime(), () =>
          buildPublicLatencyPayload(target, options.repository, windowHours, now)
        );
        writeJson(res, 200, payload, isHead);
        return;
      }

      writeJson(res, 404, { error: "Not found" }, isHead);
    } catch (error) {
      const errorName = error instanceof Error ? error.name : "Error";
      onError(`HTTP status server error on ${pathnameForLog(requestUrl.pathname)}: ${errorName}`);
      if (!res.headersSent) {
        writeJson(res, 500, { error: "Internal server error" }, isHead);
      }
    }
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 500;
  server.maxHeadersCount = 100;

  return new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(options.port, options.host, () => {
      server.off("error", rejectPromise);
      const address = server.address();
      const boundPort = address && typeof address !== "string" ? address.port : options.port;
      resolvePromise({
        port: boundPort,
        host: options.host,
        server,
        invalidateCache(): void {
          statusCache.clear();
          apiCache.clear();
        },
        close(timeoutMs: number = 2000): Promise<void> {
          options.admin?.sseHub.closeAll();
          return new Promise((resolveClose) => {
            const forceTimer = setTimeout(() => {
              server.closeAllConnections?.();
            }, timeoutMs);
            forceTimer.unref();
            server.close(() => {
              clearTimeout(forceTimer);
              resolveClose();
            });
            server.closeIdleConnections?.();
          });
        },
      });
    });
  });
}

function pathnameForLog(pathname: string): string {
  return pathname.slice(0, 128);
}
