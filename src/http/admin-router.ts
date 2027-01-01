import type { IncomingMessage, ServerResponse } from "node:http";

import type { MonitoringController } from "../commands/control.js";
import type { ConfigReloader } from "../config/reloader.js";
import {
  RuntimeSettingsValidationError,
  type RuntimeSettingsPatch,
  type RuntimeSettingsStore,
} from "../config/runtime-settings.js";
import type { Target, TargetDefaults, TargetType } from "../config/schema.js";
import { TargetsServiceError, type TargetsConfigService } from "../config/targets-service.js";
import type { DiscordBotManager } from "../discord/bot-manager.js";
import {
  IntegrationRegistryError,
  type ChannelIntegrationType,
  type IntegrationRegistry,
} from "../integrations/registry.js";
import type { AlertDeliveryService } from "../monitoring/alert-delivery.js";
import { SchedulerOperationError, type Scheduler } from "../monitoring/scheduler.js";
import type { StateStore } from "../monitoring/state-store.js";
import {
  buildClearCookieHeader,
  buildSessionCookieHeader,
  isRequestSecure,
  type AdminAuthManager,
  type AdminAuthResult,
} from "../security/admin-auth.js";
import {
  HttpGuardError,
  isAllowedAdminHost,
  readJsonBody,
  validateAdminMutationOrigin,
} from "../security/http-guards.js";
import { redactSensitiveText } from "../security/redaction.js";
import { getDatabaseStats, type OpenedDatabase } from "../storage/database.js";
import type {
  CheckHistoryRecord,
  IncidentRecord,
  NotificationHistoryEntry,
  OperationalLogLevel,
  PersistenceRepository,
} from "../storage/repository.js";
import type { HostCheckMetadata, MonitorState, SslCheckMetadata } from "../types/index.js";
import type { SystemLogEntry, SystemLogger } from "../utils/logger.js";
import type {
  AdminCheckRecord,
  AdminConfigReloadResponse,
  AdminIncident,
  AdminIncidentDetail,
  AdminIncidentsListResponse,
  AdminIntegrationsResponse,
  AdminLogsResponse,
  AdminManualCheckResponse,
  AdminMetricsChecksResponse,
  AdminMetricsOverviewResponse,
  AdminNotificationHistoryResponse,
  AdminNotificationRecord,
  AdminOverviewResponse,
  AdminServiceHistoryResponse,
  AdminServiceMetricsResponse,
  AdminServicesListResponse,
  AdminSettingsResponse,
  AdminSseEvent,
  AdminSseEventType,
  AdminSystemHealthResponse,
  AdminTargetDetail,
  AdminTargetHealthState,
  AdminTargetMutationInput,
  AdminTargetPatchInput,
  AdminTargetSummary,
  ApiErrorCode,
  ApiErrorResponse,
} from "./admin-types.js";
import { isTargetPublic } from "./public-status.js";
import { ClientRateLimiter } from "./server.js";
import type { AdminSseHub } from "./sse-hub.js";

export interface AdminRouterOptions {
  authManager: AdminAuthManager;
  sseHub: AdminSseHub;
  repository: PersistenceRepository;
  openedDatabase: OpenedDatabase;
  stateStore: StateStore;
  scheduler: Scheduler;
  alertDelivery: AlertDeliveryService;
  controller: MonitoringController;
  targetsService: TargetsConfigService;
  configReloader: ConfigReloader;
  integrationRegistry: IntegrationRegistry;
  discordBotManager: DiscordBotManager;
  runtimeSettings: RuntimeSettingsStore;
  logger: SystemLogger;
  getTargets: () => Target[];
  getDefaults: () => TargetDefaults;
  extraAllowedHosts: string[];
  trustProxy: boolean;
  allowPrivateTargets: boolean;
  allowedLogDirs: string[];
  allowAdminRestart: boolean;
  configPath: string;
  httpHost: string;
  httpPort: number;
  invalidatePublicCache?: () => void;
  onRequestRestart?: () => void;
  now?: () => Date;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const ADMIN_READ_LIMIT_PER_MIN = 120;
const ADMIN_MUTATION_LIMIT_PER_MIN = 30;
const ADMIN_PROBE_LIMIT_PER_MIN = 15;
const MAX_CONCURRENT_PROBES = 2;
const RESTART_COOLDOWN_MS = 30_000;

const ADMIN_SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
  "Cache-Control": "no-store, private",
  Pragma: "no-cache",
  Vary: "Cookie, Origin",
};

const VALID_TARGET_TYPES = new Set<string>(["http", "ssl", "log", "host"]);
const VALID_LOG_LEVELS = new Set<string>(["info", "warn", "error", "audit"]);
const ALLOWED_ADMIN_METHODS = new Set<string>(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeAdminJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  isHead: boolean,
  extraHeaders: Record<string, string> = {}
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...ADMIN_SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body, "utf-8")),
    ...extraHeaders,
  });
  if (isHead) {
    res.end();
    return;
  }
  res.end(body);
}

function writeAdminError(
  res: ServerResponse,
  statusCode: number,
  code: ApiErrorCode,
  error: string,
  isHead: boolean,
  details?: Record<string, string[]>,
  extraHeaders: Record<string, string> = {}
): void {
  const payload: ApiErrorResponse = details ? { error, code, details } : { error, code };
  writeAdminJson(res, statusCode, payload, isHead, extraHeaders);
}

function parseIntQuery(
  raw: string | null,
  fallback: number,
  min: number,
  max: number
): number | null {
  if (raw === null || raw.trim().length === 0) {
    return fallback;
  }
  if (!/^\d+$/.test(raw.trim())) {
    return null;
  }
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

function parseOptionalIntQuery(raw: string | null, min: number, max: number): number | undefined | null {
  if (raw === null || raw.trim().length === 0) {
    return undefined;
  }
  if (!/^\d+$/.test(raw.trim())) {
    return null;
  }
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

function parseTimestampQuery(raw: string | null): number | undefined | null {
  if (raw === null || raw.trim().length === 0) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed);
    return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

function decodeSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function averageNullable(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value !== null);
  if (present.length === 0) {
    return null;
  }
  const sum = present.reduce((acc, current) => acc + current, 0);
  return Number((sum / present.length).toFixed(2));
}

function computeTargetHealthState(
  target: Target,
  state: MonitorState | undefined,
  paused: boolean
): AdminTargetHealthState {
  if (!target.enabled) {
    return "disabled";
  }
  if (paused) {
    return "paused";
  }
  if (!state) {
    return "unknown";
  }
  if (state.checkError !== undefined) {
    return "degraded";
  }
  if (target.type === "ssl") {
    const sslMeta = state.lastMetadata as SslCheckMetadata | undefined;
    if (sslMeta?.condition === "expired" || sslMeta?.condition === "invalid") {
      return "outage";
    }
    if (sslMeta?.condition === "expiring_soon") {
      return "degraded";
    }
    if (sslMeta?.condition === "valid") {
      return "operational";
    }
  }
  if (state.status === "DOWN") {
    return "outage";
  }
  if (state.status === "UP") {
    return state.consecutiveFailures > 0 ? "degraded" : "operational";
  }
  return "unknown";
}

function describeTargetSummary(target: Target): string {
  switch (target.type) {
    case "http":
    case "ssl":
      return target.url ?? (target.urlEnv ? `env:${target.urlEnv}` : "");
    case "log":
      return target.path;
    case "host":
      return `${target.metricsUrl} (${target.diskMountpoint})`;
  }
}

function mapCheckRecord(record: CheckHistoryRecord): AdminCheckRecord {
  return {
    id: record.id,
    targetId: record.targetId,
    success: record.success,
    isCheckError: record.isCheckError,
    checkedAt: record.checkedAt.toISOString(),
    durationMs: record.durationMs,
    error: record.error ? redactSensitiveText(record.error) : null,
    metadata: record.metadata ?? null,
  };
}

function mapIncidentRecord(
  incident: IncidentRecord,
  targetsById: Map<string, Target>
): AdminIncident {
  const target = targetsById.get(incident.targetId);
  return {
    id: incident.id,
    targetId: incident.targetId,
    targetName: target?.name ?? incident.targetId,
    targetType: target?.type ?? "unknown",
    status: incident.status,
    startedAt: incident.startedAt.toISOString(),
    resolvedAt: incident.resolvedAt ? incident.resolvedAt.toISOString() : null,
    downtimeMs: incident.downtimeMs ?? null,
    error: incident.error ? redactSensitiveText(incident.error) : null,
  };
}

function mapNotificationEntry(
  entry: NotificationHistoryEntry,
  targetsById: Map<string, Target>
): AdminNotificationRecord {
  const target = entry.targetId ? targetsById.get(entry.targetId) : undefined;
  return {
    id: entry.id,
    targetId: entry.targetId ?? null,
    targetName: target?.name ?? (entry.targetId ?? null),
    integrationId: entry.integrationId ?? null,
    channelName: entry.channelName,
    eventType: entry.eventType,
    status: entry.status,
    message: redactSensitiveText(entry.message),
    error: entry.error ? redactSensitiveText(entry.error) : null,
    attempts: entry.attempts,
    createdAt: entry.createdAt.toISOString(),
  };
}

export class AdminRouter {
  private readonly readRateLimiter = new ClientRateLimiter(ADMIN_READ_LIMIT_PER_MIN);
  private readonly mutationRateLimiter = new ClientRateLimiter(ADMIN_MUTATION_LIMIT_PER_MIN);
  private readonly probeRateLimiter = new ClientRateLimiter(ADMIN_PROBE_LIMIT_PER_MIN);
  private readonly nowFn: () => Date;
  private inFlightProbes = 0;
  private lastRestartRequestAtMs = 0;

  constructor(private readonly options: AdminRouterOptions) {
    this.nowFn = options.now ?? (() => new Date());
  }

  async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    requestUrl: URL,
    clientIp: string
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const isHead = method === "HEAD";
    const pathname = requestUrl.pathname;
    const now = this.nowFn();

    if (!isAllowedAdminHost(req.headers.host, this.options.extraAllowedHosts)) {
      this.recordAudit("security.host_denied", undefined, clientIp, "denied", `Disallowed Host header`);
      writeAdminError(res, 403, "FORBIDDEN", "Host header is not allowed for admin endpoints", isHead);
      return;
    }

    if (!ALLOWED_ADMIN_METHODS.has(method)) {
      writeAdminError(res, 405, "BAD_REQUEST", "Method not allowed", false, undefined, {
        Allow: "GET, HEAD, POST, PUT, PATCH, DELETE",
      });
      return;
    }

    const isMutation = method !== "GET" && method !== "HEAD";
    const isProbeRoute = this.isActiveProbeRoute(method, pathname);
    const isLoginRoute = method === "POST" && pathname === "/api/admin/auth/login";

    const rateLimiter = isMutation ? this.mutationRateLimiter : this.readRateLimiter;
    const rateCheck = rateLimiter.check(clientIp, now.getTime());
    if (!rateCheck.allowed) {
      writeAdminError(
        res,
        429,
        "RATE_LIMITED",
        "Too many admin requests",
        isHead,
        undefined,
        { "Retry-After": String(rateCheck.retryAfterSeconds) }
      );
      return;
    }

    if (isProbeRoute) {
      const probeCheck = this.probeRateLimiter.check(clientIp, now.getTime());
      if (!probeCheck.allowed) {
        writeAdminError(
          res,
          429,
          "RATE_LIMITED",
          "Too many active probe requests",
          isHead,
          undefined,
          { "Retry-After": String(probeCheck.retryAfterSeconds) }
        );
        return;
      }
      if (this.inFlightProbes >= MAX_CONCURRENT_PROBES) {
        writeAdminError(
          res,
          429,
          "RATE_LIMITED",
          "Maximum concurrent active probes reached; retry shortly",
          isHead,
          undefined,
          { "Retry-After": "2" }
        );
        return;
      }
    }

    try {
      if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/auth/me") {
        const auth = this.options.authManager.authenticateRequest(req, clientIp, now);
        if (auth.authenticated) {
          writeAdminJson(
            res,
            200,
            {
              authenticated: true,
              csrfToken: auth.csrfToken,
              expiresAt: auth.expiresAt,
            },
            isHead
          );
          return;
        }
        if (auth.rateLimited) {
          this.recordAudit("security.bearer_rate_limited", pathname, clientIp, "denied", "Bearer auth rate limit exceeded");
          writeAdminError(
            res,
            429,
            "RATE_LIMITED",
            "Too many failed authentication attempts",
            isHead,
            undefined,
            { "Retry-After": String(auth.retryAfterSeconds ?? 60) }
          );
          return;
        }
        if (auth.bearerFailed) {
          this.recordAudit("security.bearer_denied", pathname, clientIp, "denied", "Invalid Bearer token");
        }
        writeAdminJson(
          res,
          200,
          {
            authenticated: false,
            tokenHint: this.options.authManager.getTokenHint(),
          },
          isHead
        );
        return;
      }

      if (isLoginRoute) {
        await this.handleLogin(req, res, clientIp, now);
        return;
      }

      const auth = this.options.authManager.authenticateRequest(req, clientIp, now);
      if (!auth.authenticated) {
        if (auth.rateLimited) {
          this.recordAudit("security.bearer_rate_limited", pathname, clientIp, "denied", "Bearer auth rate limit exceeded");
          writeAdminError(
            res,
            429,
            "RATE_LIMITED",
            "Too many failed authentication attempts",
            isHead,
            undefined,
            { "Retry-After": String(auth.retryAfterSeconds ?? 60) }
          );
          return;
        }
        if (auth.bearerFailed) {
          this.recordAudit("security.bearer_denied", pathname, clientIp, "denied", "Invalid Bearer token");
        }
        writeAdminError(res, 401, "UNAUTHORIZED", "Authentication required", isHead);
        return;
      }

      if (isMutation && auth.method === "cookie") {
        const originCheck = validateAdminMutationOrigin(req, { requireOrigin: true });
        if (!originCheck.ok) {
          this.recordAudit("security.origin_denied", pathname, clientIp, "denied", originCheck.error);
          writeAdminError(res, 403, "FORBIDDEN", originCheck.error, false);
          return;
        }

        const csrfHeader = req.headers["x-monitora-csrf"];
        const providedCsrf = typeof csrfHeader === "string" ? csrfHeader.trim() : undefined;
        if (!this.options.authManager.verifyCsrfToken(auth.csrfToken, providedCsrf)) {
          this.recordAudit("security.csrf_denied", pathname, clientIp, "denied", "Invalid or missing CSRF token");
          writeAdminError(res, 403, "FORBIDDEN", "Invalid or missing CSRF token", false);
          return;
        }
      }

      await this.dispatchAuthenticatedRoute(req, res, method, isHead, pathname, requestUrl, clientIp, auth, now);
    } catch (error) {
      this.handleRouteError(res, pathname, isHead, error);
    }
  }

  private isActiveProbeRoute(method: string, pathname: string): boolean {
    if (method !== "POST") {
      return false;
    }
    return (
      /^\/api\/admin\/services\/[^/]+\/check$/.test(pathname) ||
      /^\/api\/admin\/integrations\/[^/]+\/test$/.test(pathname) ||
      pathname === "/api/admin/integrations/discord-bot/test"
    );
  }

  private async handleLogin(
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
    now: Date
  ): Promise<void> {
    const secFetchMode = req.headers["sec-fetch-mode"];
    const requireOrigin = typeof secFetchMode === "string" && secFetchMode.trim().length > 0;
    const originCheck = validateAdminMutationOrigin(req, { requireOrigin });
    if (!originCheck.ok) {
      this.recordAudit("auth.login", undefined, clientIp, "denied", originCheck.error);
      writeAdminError(res, 403, "FORBIDDEN", originCheck.error, false);
      return;
    }

    const body = await readJsonBody(req);
    if (!isRecord(body) || typeof body.token !== "string" || body.token.trim().length === 0) {
      writeAdminError(res, 400, "VALIDATION_ERROR", "Token is required", false, {
        token: ["Token must be a non-empty string"],
      });
      return;
    }

    const attempt = this.options.authManager.attemptLogin(body.token.trim(), clientIp, now);
    if (attempt.status === "rate_limited") {
      this.recordAudit("auth.login", undefined, clientIp, "denied", "Login rate limit exceeded");
      writeAdminError(
        res,
        429,
        "RATE_LIMITED",
        "Too many failed login attempts",
        false,
        undefined,
        { "Retry-After": String(attempt.retryAfterSeconds) }
      );
      return;
    }

    if (attempt.status === "invalid") {
      this.recordAudit("auth.login", undefined, clientIp, "denied", "Invalid admin token");
      writeAdminError(res, 401, "UNAUTHORIZED", "Invalid admin token", false);
      return;
    }

    this.recordAudit("auth.login", undefined, clientIp, "ok", "Admin session established");
    const secure = isRequestSecure(req, this.options.trustProxy);
    writeAdminJson(
      res,
      200,
      {
        authenticated: true,
        csrfToken: attempt.csrfToken,
        expiresAt: attempt.expiresAt,
      },
      false,
      {
        "Set-Cookie": buildSessionCookieHeader(attempt.sessionId, { secure }),
      }
    );
  }

  private async dispatchAuthenticatedRoute(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    isHead: boolean,
    pathname: string,
    requestUrl: URL,
    clientIp: string,
    auth: Extract<AdminAuthResult, { authenticated: true }>,
    now: Date
  ): Promise<void> {
    if (method === "POST" && pathname === "/api/admin/auth/logout") {
      if (auth.method === "cookie") {
        this.options.authManager.revokeSession(auth.sessionId);
        this.options.sseHub.closeSession(auth.sessionHash);
      }
      this.recordAudit("auth.logout", undefined, clientIp, "ok", "Admin session closed");
      const secure = isRequestSecure(req, this.options.trustProxy);
      writeAdminJson(res, 200, { authenticated: false }, false, {
        "Set-Cookie": buildClearCookieHeader({ secure }),
      });
      return;
    }

    if (method === "GET" && pathname === "/api/admin/events") {
      const attached = this.options.sseHub.addClient(
        req,
        res,
        {
          "Content-Security-Policy": ADMIN_SECURITY_HEADERS["Content-Security-Policy"],
          "X-Content-Type-Options": ADMIN_SECURITY_HEADERS["X-Content-Type-Options"],
          "X-Frame-Options": ADMIN_SECURITY_HEADERS["X-Frame-Options"],
          "Referrer-Policy": ADMIN_SECURITY_HEADERS["Referrer-Policy"],
          "Permissions-Policy": ADMIN_SECURITY_HEADERS["Permissions-Policy"],
        },
        {
          sessionHash: auth.sessionHash,
          expiresAtMs: auth.expiresAtMs,
        }
      );
      if (!attached) {
        writeAdminError(res, 503, "SERVICE_UNAVAILABLE", "Maximum concurrent SSE clients reached", false);
      }
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/overview") {
      writeAdminJson(res, 200, this.buildOverviewResponse(now), isHead);
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/services") {
      writeAdminJson(res, 200, this.buildServicesListResponse(requestUrl, now), isHead);
      return;
    }

    if (method === "POST" && pathname === "/api/admin/services") {
      const body = await readJsonBody(req);
      if (!isRecord(body)) {
        writeAdminError(res, 400, "VALIDATION_ERROR", "Request body must be a JSON object", false);
        return;
      }
      const created = await this.options.targetsService.createTarget(
        body as unknown as AdminTargetMutationInput
      );
      this.options.invalidatePublicCache?.();
      this.emitSse("config.updated", { action: "created", targetId: created.target.id }, now);
      this.recordAudit("service.create", created.target.id, clientIp, "ok", `Created target "${created.target.name}"`);
      writeAdminJson(res, 201, this.buildTargetDetail(created.target, now), false);
      return;
    }

    if (method === "POST" && pathname === "/api/admin/monitoring/pause") {
      const changed = this.options.controller.pauseAll("admin-panel");
      this.recordAudit("monitoring.pause_all", undefined, clientIp, "ok", changed ? "Paused all monitoring" : "Already paused");
      writeAdminJson(res, 200, { globalPaused: true, changed }, false);
      return;
    }

    if (method === "POST" && pathname === "/api/admin/monitoring/resume") {
      const changed = this.options.controller.resumeAll();
      this.recordAudit("monitoring.resume_all", undefined, clientIp, "ok", changed ? "Resumed all monitoring" : "Already active");
      writeAdminJson(res, 200, { globalPaused: false, changed }, false);
      return;
    }

    if (method === "POST" && pathname === "/api/admin/config/reload") {
      const result = this.options.configReloader.reloadNow();
      const targets = this.options.getTargets();
      const enabledCount = targets.filter((target) => target.enabled).length;
      if (result.reloaded) {
        this.options.invalidatePublicCache?.();
        this.emitSse("config.updated", { action: "reloaded", targetCount: targets.length, enabledCount }, now);
      }
      this.recordAudit(
        "config.reload",
        undefined,
        clientIp,
        result.error ? "error" : "ok",
        result.error ? redactSensitiveText(result.error) : `Reloaded=${result.reloaded}`
      );
      const response: AdminConfigReloadResponse = {
        reloaded: result.reloaded,
        targetCount: targets.length,
        enabledCount,
        ...(result.error ? { error: redactSensitiveText(result.error) } : {}),
      };
      writeAdminJson(res, 200, response, false);
      return;
    }

    const serviceActionMatch = /^\/api\/admin\/services\/([^/]+)\/(enable|disable|pause|resume|check|history|metrics)$/.exec(
      pathname
    );
    if (serviceActionMatch) {
      const targetId = decodeSegment(serviceActionMatch[1]);
      const action = serviceActionMatch[2];
      if (!targetId) {
        writeAdminError(res, 400, "BAD_REQUEST", "Invalid service identifier", isHead);
        return;
      }
      await this.handleServiceAction(req, res, method, isHead, targetId, action, requestUrl, clientIp, now);
      return;
    }

    const serviceItemMatch = /^\/api\/admin\/services\/([^/]+)$/.exec(pathname);
    if (serviceItemMatch) {
      const targetId = decodeSegment(serviceItemMatch[1]);
      if (!targetId) {
        writeAdminError(res, 400, "BAD_REQUEST", "Invalid service identifier", isHead);
        return;
      }
      await this.handleServiceItem(req, res, method, isHead, targetId, requestUrl, clientIp, now);
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/incidents") {
      this.handleIncidentsList(res, isHead, requestUrl);
      return;
    }

    const incidentItemMatch = /^\/api\/admin\/incidents\/(\d+)$/.exec(pathname);
    if ((method === "GET" || method === "HEAD") && incidentItemMatch) {
      const incidentId = Number(incidentItemMatch[1]);
      this.handleIncidentDetail(res, isHead, incidentId, now);
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/metrics/overview") {
      this.handleMetricsOverview(res, isHead, requestUrl, now);
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/metrics/checks") {
      this.handleMetricsChecks(res, isHead, requestUrl);
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/integrations") {
      const payload: AdminIntegrationsResponse = {
        integrations: this.options.integrationRegistry.listChannelIntegrations(this.options.getTargets()),
        discordBot: this.options.discordBotManager.getStatus(),
      };
      writeAdminJson(res, 200, payload, isHead);
      return;
    }

    if (method === "POST" && pathname === "/api/admin/integrations") {
      await this.handleIntegrationCreate(req, res, clientIp, now);
      return;
    }

    if (method === "PUT" && pathname === "/api/admin/integrations/discord-bot") {
      await this.handleDiscordBotUpdate(req, res, clientIp, now);
      return;
    }

    if (method === "POST" && pathname === "/api/admin/integrations/discord-bot/reconnect") {
      const status = await this.options.discordBotManager.reconnect();
      this.emitSse("integration.updated", { integrationId: "discord-bot", action: "reconnected" }, now);
      this.recordAudit("discord_bot.reconnect", "discord-bot", clientIp, "ok", `Status=${status.status}`);
      writeAdminJson(res, 200, status, false);
      return;
    }

    if (method === "POST" && pathname === "/api/admin/integrations/discord-bot/test") {
      const testResult = await this.runActiveProbe(() => this.options.discordBotManager.testConnection());
      this.recordAudit(
        "discord_bot.test",
        "discord-bot",
        clientIp,
        testResult.success ? "ok" : "error",
        testResult.success ? `Connected as ${testResult.botTag ?? "bot"}` : (testResult.error ?? "Failed")
      );
      writeAdminJson(res, 200, testResult, false);
      return;
    }

    const integrationTargetsMatch = /^\/api\/admin\/integrations\/([^/]+)\/targets$/.exec(pathname);
    if (method === "PUT" && integrationTargetsMatch) {
      const integrationId = decodeSegment(integrationTargetsMatch[1]);
      if (!integrationId) {
        writeAdminError(res, 400, "BAD_REQUEST", "Invalid integration identifier", false);
        return;
      }
      await this.handleIntegrationAssignTargets(req, res, integrationId, clientIp, now);
      return;
    }

    const integrationTestMatch = /^\/api\/admin\/integrations\/([^/]+)\/test$/.exec(pathname);
    if (method === "POST" && integrationTestMatch) {
      const integrationId = decodeSegment(integrationTestMatch[1]);
      if (!integrationId) {
        writeAdminError(res, 400, "BAD_REQUEST", "Invalid integration identifier", false);
        return;
      }
      const result = await this.runActiveProbe(() =>
        this.options.integrationRegistry.testIntegration(
          integrationId,
          this.options.runtimeSettings.getMonitorName()
        )
      );
      this.recordAudit(
        "integration.test",
        integrationId,
        clientIp,
        result.success ? "ok" : "error",
        result.success ? `Test succeeded (${result.durationMs}ms)` : (result.error ?? "Test failed")
      );
      writeAdminJson(res, 200, result, false);
      return;
    }

    const integrationItemMatch = /^\/api\/admin\/integrations\/([^/]+)$/.exec(pathname);
    if (integrationItemMatch) {
      const integrationId = decodeSegment(integrationItemMatch[1]);
      if (!integrationId) {
        writeAdminError(res, 400, "BAD_REQUEST", "Invalid integration identifier", isHead);
        return;
      }
      if (method === "PATCH") {
        await this.handleIntegrationUpdate(req, res, integrationId, clientIp, now);
        return;
      }
      if (method === "DELETE") {
        this.options.integrationRegistry.deleteIntegration(integrationId, this.options.getTargets());
        this.emitSse("integration.updated", { integrationId, action: "deleted" }, now);
        this.recordAudit("integration.delete", integrationId, clientIp, "ok", "Deleted integration");
        writeAdminJson(res, 200, { deleted: true, id: integrationId }, false);
        return;
      }
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/notifications/history") {
      this.handleNotificationHistory(res, isHead, requestUrl);
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/settings") {
      writeAdminJson(res, 200, this.buildSettingsResponse(), isHead);
      return;
    }

    if (method === "PATCH" && pathname === "/api/admin/settings") {
      await this.handleSettingsPatch(req, res, clientIp, now);
      return;
    }

    if (method === "POST" && pathname === "/api/admin/settings/prune") {
      const pruned = this.options.repository.pruneExpiredRecords(
        now,
        this.options.runtimeSettings.getHistoryRetentionDays()
      );
      this.recordAudit(
        "settings.prune",
        undefined,
        clientIp,
        "ok",
        `checks=${pruned.deletedCheckHistory}, incidents=${pruned.deletedIncidents}, logs=${pruned.deletedLogs}`
      );
      this.options.logger.info("storage", "Manual data retention prune executed", {
        details: { ...pruned },
      });
      writeAdminJson(res, 200, pruned, false);
      return;
    }

    if (method === "POST" && pathname === "/api/admin/system/restart") {
      await this.handleSystemRestart(req, res, clientIp, now);
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/logs") {
      this.handleLogsQuery(res, isHead, requestUrl);
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/admin/health") {
      writeAdminJson(res, 200, this.buildHealthResponse(now), isHead);
      return;
    }

    writeAdminError(res, 404, "NOT_FOUND", "Admin endpoint not found", isHead);
  }

  private async handleServiceItem(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    isHead: boolean,
    targetId: string,
    requestUrl: URL,
    clientIp: string,
    now: Date
  ): Promise<void> {
    if (method === "GET" || method === "HEAD") {
      const target = this.options.getTargets().find((item) => item.id === targetId);
      if (!target) {
        writeAdminError(res, 404, "NOT_FOUND", `Service "${targetId}" not found`, isHead);
        return;
      }
      writeAdminJson(res, 200, this.buildTargetDetail(target, now), isHead);
      return;
    }

    if (method === "PATCH") {
      const body = await readJsonBody(req);
      if (!isRecord(body)) {
        writeAdminError(res, 400, "VALIDATION_ERROR", "Request body must be a JSON object", false);
        return;
      }
      const updated = await this.options.targetsService.updateTarget(
        targetId,
        body as AdminTargetPatchInput
      );
      this.options.invalidatePublicCache?.();
      this.emitSse("config.updated", { action: "updated", targetId }, now);
      this.recordAudit("service.update", targetId, clientIp, "ok", `Updated target "${updated.target.name}"`);
      writeAdminJson(res, 200, this.buildTargetDetail(updated.target, now), false);
      return;
    }

    if (method === "DELETE") {
      const purgeHistory = requestUrl.searchParams.get("purgeHistory") === "true";
      await this.options.targetsService.deleteTarget(targetId);
      if (purgeHistory) {
        this.options.repository.deleteTargetHistory(targetId);
      }
      this.options.invalidatePublicCache?.();
      this.emitSse("config.updated", { action: "deleted", targetId, purgeHistory }, now);
      this.recordAudit("service.delete", targetId, clientIp, "ok", `Deleted target (purgeHistory=${purgeHistory})`);
      writeAdminJson(res, 200, { deleted: true, id: targetId }, false);
      return;
    }

    writeAdminError(res, 405, "BAD_REQUEST", "Method not allowed", false);
  }

  private async handleServiceAction(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    isHead: boolean,
    targetId: string,
    action: string,
    requestUrl: URL,
    clientIp: string,
    now: Date
  ): Promise<void> {
    if (action === "enable" || action === "disable") {
      if (method !== "POST") {
        writeAdminError(res, 405, "BAD_REQUEST", "Method not allowed", false);
        return;
      }
      const enabled = action === "enable";
      const updated = await this.options.targetsService.setTargetEnabled(targetId, enabled);
      this.options.invalidatePublicCache?.();
      this.emitSse("config.updated", { action, targetId, enabled }, now);
      this.recordAudit(`service.${action}`, targetId, clientIp, "ok", `Set enabled=${enabled}`);
      writeAdminJson(res, 200, this.buildTargetDetail(updated.target, now), false);
      return;
    }

    if (action === "pause" || action === "resume") {
      if (method !== "POST") {
        writeAdminError(res, 405, "BAD_REQUEST", "Method not allowed", false);
        return;
      }
      const exists = this.options.getTargets().some((item) => item.id === targetId);
      if (!exists) {
        writeAdminError(res, 404, "NOT_FOUND", `Service "${targetId}" not found`, false);
        return;
      }
      const paused = action === "pause";
      const changed = paused
        ? this.options.controller.pauseTarget(targetId, "admin-panel")
        : this.options.controller.resumeTarget(targetId);
      this.recordAudit(`service.${action}`, targetId, clientIp, "ok", `paused=${paused}, changed=${changed}`);
      writeAdminJson(res, 200, { targetId, paused, changed }, false);
      return;
    }

    if (action === "check") {
      if (method !== "POST") {
        writeAdminError(res, 405, "BAD_REQUEST", "Method not allowed", false);
        return;
      }
      const body = await readJsonBody(req);
      let dryRun = false;
      if (body !== undefined) {
        if (!isRecord(body)) {
          writeAdminError(res, 400, "VALIDATION_ERROR", "Request body must be a JSON object", false);
          return;
        }
        if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") {
          writeAdminError(res, 400, "VALIDATION_ERROR", "dryRun must be a boolean", false, {
            dryRun: ["Expected boolean"],
          });
          return;
        }
        dryRun = body.dryRun === true;
      }

      const checkOutcome = await this.runActiveProbe(() =>
        this.options.scheduler.triggerImmediateCheck(targetId, { dryRun })
      );
      this.recordAudit(
        "service.check",
        targetId,
        clientIp,
        "ok",
        `dryRun=${checkOutcome.dryRun}, success=${checkOutcome.result.success}`
      );
      const response: AdminManualCheckResponse = {
        targetId,
        dryRun: checkOutcome.dryRun,
        success: checkOutcome.result.success,
        isCheckError: Boolean(checkOutcome.result.isCheckError),
        checkedAt: checkOutcome.result.checkedAt.toISOString(),
        durationMs: checkOutcome.result.durationMs,
        error: checkOutcome.result.error ? redactSensitiveText(checkOutcome.result.error) : null,
        metadata: checkOutcome.result.metadata ?? null,
      };
      writeAdminJson(res, 200, response, false);
      return;
    }

    if (action === "history") {
      if (method !== "GET" && method !== "HEAD") {
        writeAdminError(res, 405, "BAD_REQUEST", "Method not allowed", false);
        return;
      }
      const target = this.options.getTargets().find((item) => item.id === targetId);
      if (!target) {
        writeAdminError(res, 404, "NOT_FOUND", `Service "${targetId}" not found`, isHead);
        return;
      }
      const hours = parseIntQuery(requestUrl.searchParams.get("hours"), 24, 1, 720);
      const limit = parseIntQuery(requestUrl.searchParams.get("limit"), 100, 1, 500);
      const offset = parseIntQuery(requestUrl.searchParams.get("offset"), 0, 0, 100_000);
      if (hours === null || limit === null || offset === null) {
        writeAdminError(res, 400, "VALIDATION_ERROR", "Invalid pagination or window parameters", isHead);
        return;
      }
      const onlyFailures = requestUrl.searchParams.get("onlyFailures") === "true";
      const toMs = now.getTime();
      const fromMs = toMs - hours * HOUR_MS;

      const history = this.options.repository.queryCheckHistory({
        targetId,
        status: onlyFailures ? "fail" : "all",
        fromMs,
        toMs,
        limit,
        offset,
      });
      const stats = this.options.repository.getCheckStatsForRange(targetId, fromMs, toMs);

      const response: AdminServiceHistoryResponse = {
        targetId,
        windowHours: hours,
        total: history.total,
        stats,
        checks: history.items.map(mapCheckRecord),
      };
      writeAdminJson(res, 200, response, isHead);
      return;
    }

    if (action === "metrics") {
      if (method !== "GET" && method !== "HEAD") {
        writeAdminError(res, 405, "BAD_REQUEST", "Method not allowed", false);
        return;
      }
      const target = this.options.getTargets().find((item) => item.id === targetId);
      if (!target) {
        writeAdminError(res, 404, "NOT_FOUND", `Service "${targetId}" not found`, isHead);
        return;
      }
      const hours = parseIntQuery(requestUrl.searchParams.get("hours"), 24, 1, 720);
      const points = parseIntQuery(requestUrl.searchParams.get("points"), 120, 10, 500);
      if (hours === null || points === null) {
        writeAdminError(res, 400, "VALIDATION_ERROR", "Invalid hours or points parameter", isHead);
        return;
      }

      const since = new Date(now.getTime() - hours * HOUR_MS);
      const latencyPoints = this.options.repository.getLatencySeries(targetId, since, points, now).map((point) => ({
        timestamp: point.checkedAt.toISOString(),
        latencyMs: point.durationMs,
        ok: point.success,
      }));
      const hostPoints =
        target.type === "host"
          ? this.options.repository.getHostMetricsSeries(targetId, since, points, now).map((point) => ({
              timestamp: point.checkedAt.toISOString(),
              cpuPercent: point.cpuPercent,
              memoryPercent: point.memoryPercent,
              diskPercent: point.diskPercent,
            }))
          : [];
      const dailyBuckets = this.options.repository.getDailyUptimeBuckets(targetId, 30, now).map((bucket) => ({
        date: new Date(bucket.dayStartMs).toISOString().slice(0, 10),
        totalChecks: bucket.totalChecks,
        successfulChecks: bucket.successfulChecks,
        uptimePercent:
          bucket.totalChecks > 0
            ? Number(((bucket.successfulChecks / bucket.totalChecks) * 100).toFixed(2))
            : null,
      }));

      const response: AdminServiceMetricsResponse = {
        targetId,
        targetType: target.type,
        windowHours: hours,
        latencyPoints,
        hostPoints,
        dailyBuckets,
      };
      writeAdminJson(res, 200, response, isHead);
    }
  }

  private handleIncidentsList(res: ServerResponse, isHead: boolean, requestUrl: URL): void {
    const rawStatus = requestUrl.searchParams.get("status") ?? "all";
    if (rawStatus !== "all" && rawStatus !== "open" && rawStatus !== "resolved") {
      writeAdminError(res, 400, "VALIDATION_ERROR", 'status must be "all", "open", or "resolved"', isHead);
      return;
    }

    const targetId = requestUrl.searchParams.get("targetId")?.trim() || undefined;
    const rawType = requestUrl.searchParams.get("type")?.trim() || undefined;
    if (rawType && !VALID_TARGET_TYPES.has(rawType)) {
      writeAdminError(res, 400, "VALIDATION_ERROR", 'type must be "http", "ssl", "log", or "host"', isHead);
      return;
    }

    const fromMs = parseTimestampQuery(requestUrl.searchParams.get("from"));
    const toMs = parseTimestampQuery(requestUrl.searchParams.get("to"));
    const limit = parseIntQuery(requestUrl.searchParams.get("limit"), 50, 1, 500);
    const offset = parseIntQuery(requestUrl.searchParams.get("offset"), 0, 0, 100_000);
    if (fromMs === null || toMs === null || limit === null || offset === null) {
      writeAdminError(res, 400, "VALIDATION_ERROR", "Invalid date range or pagination parameters", isHead);
      return;
    }

    const targets = this.options.getTargets();
    const targetsById = new Map(targets.map((target) => [target.id, target]));
    const targetIds = rawType
      ? targets.filter((target) => target.type === (rawType as TargetType)).map((target) => target.id)
      : undefined;

    const queryResult = this.options.repository.queryIncidents({
      status: rawStatus,
      targetId,
      targetIds,
      fromMs,
      toMs,
      limit,
      offset,
    });

    const response: AdminIncidentsListResponse = {
      incidents: queryResult.items.map((incident) => mapIncidentRecord(incident, targetsById)),
      total: queryResult.total,
      openCount: queryResult.openCount,
    };
    writeAdminJson(res, 200, response, isHead);
  }

  private handleIncidentDetail(res: ServerResponse, isHead: boolean, incidentId: number, now: Date): void {
    const incident = this.options.repository.getIncidentById(incidentId);
    if (!incident) {
      writeAdminError(res, 404, "NOT_FOUND", `Incident #${incidentId} not found`, isHead);
      return;
    }

    const targetsById = new Map(this.options.getTargets().map((target) => [target.id, target]));
    const windowPaddingMs = 10 * 60_000;
    const fromMs = Math.max(0, incident.startedAt.getTime() - windowPaddingMs);
    const toMs = (incident.resolvedAt ? incident.resolvedAt.getTime() : now.getTime()) + windowPaddingMs;

    const relatedChecks = this.options.repository.queryCheckHistory({
      targetId: incident.targetId,
      fromMs,
      toMs,
      limit: 50,
      offset: 0,
    });

    const notifications = this.options.repository.queryNotificationHistory({
      targetId: incident.targetId,
      limit: 25,
      offset: 0,
    });
    const relatedNotifications = notifications.items
      .filter((entry) => {
        const ts = entry.createdAt.getTime();
        return ts >= fromMs && ts <= toMs;
      })
      .map((entry) => mapNotificationEntry(entry, targetsById));

    const payload: AdminIncidentDetail = {
      incident: mapIncidentRecord(incident, targetsById),
      relatedChecks: relatedChecks.items.map(mapCheckRecord),
      relatedNotifications,
    };
    writeAdminJson(res, 200, payload, isHead);
  }

  private handleMetricsOverview(res: ServerResponse, isHead: boolean, requestUrl: URL, now: Date): void {
    const rawRange = requestUrl.searchParams.get("range") ?? "24h";
    if (rawRange !== "24h" && rawRange !== "7d" && rawRange !== "30d") {
      writeAdminError(res, 400, "VALIDATION_ERROR", 'range must be "24h", "7d", or "30d"', isHead);
      return;
    }

    const compare = requestUrl.searchParams.get("compare") !== "false";
    const spanMs = rawRange === "24h" ? DAY_MS : rawRange === "7d" ? 7 * DAY_MS : 30 * DAY_MS;
    const days = rawRange === "24h" ? 7 : rawRange === "7d" ? 7 : 30;
    const toMs = now.getTime();
    const fromMs = toMs - spanMs;

    const targets = this.options.getTargets();
    const targetIds = targets.map((target) => target.id);
    const current = this.options.repository.getPeriodSummary(targetIds, fromMs, toMs);
    const previous = compare
      ? this.options.repository.getPeriodSummary(targetIds, fromMs - spanMs, fromMs)
      : null;
    const dailySeries = this.options.repository.getDailyAggregatedSeries(targetIds, days, now).map((point) => ({
      date: point.date,
      uptimePercent: point.uptimePercent,
      avgLatencyMs: point.avgLatencyMs,
      totalChecks: point.totalChecks,
    }));

    const perTarget = targets.map((target) => {
      const stats = this.options.repository.getCheckStatsForRange(target.id, fromMs, toMs);
      return {
        targetId: target.id,
        targetName: target.name,
        targetType: target.type,
        uptimePercent: stats.uptimePercent,
        avgLatencyMs: stats.avgLatencyMs,
        p95LatencyMs: stats.p95LatencyMs,
        totalChecks: stats.totalChecks,
        failedChecks: stats.failedChecks,
      };
    });

    const response: AdminMetricsOverviewResponse = {
      range: rawRange,
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      current,
      previous,
      dailySeries,
      perTarget,
    };
    writeAdminJson(res, 200, response, isHead);
  }

  private handleMetricsChecks(res: ServerResponse, isHead: boolean, requestUrl: URL): void {
    const rawStatus = requestUrl.searchParams.get("status") ?? "all";
    if (rawStatus !== "all" && rawStatus !== "ok" && rawStatus !== "fail" && rawStatus !== "check_error") {
      writeAdminError(res, 400, "VALIDATION_ERROR", 'status must be "all", "ok", "fail", or "check_error"', isHead);
      return;
    }

    const targetId = requestUrl.searchParams.get("targetId")?.trim() || undefined;
    const fromMs = parseTimestampQuery(requestUrl.searchParams.get("from"));
    const toMs = parseTimestampQuery(requestUrl.searchParams.get("to"));
    const limit = parseIntQuery(requestUrl.searchParams.get("limit"), 100, 1, 500);
    const offset = parseIntQuery(requestUrl.searchParams.get("offset"), 0, 0, 100_000);
    if (fromMs === null || toMs === null || limit === null || offset === null) {
      writeAdminError(res, 400, "VALIDATION_ERROR", "Invalid date range or pagination parameters", isHead);
      return;
    }

    const targetsById = new Map(this.options.getTargets().map((target) => [target.id, target]));
    const result = this.options.repository.queryCheckHistory({
      targetId,
      status: rawStatus,
      fromMs,
      toMs,
      limit,
      offset,
    });

    const response: AdminMetricsChecksResponse = {
      total: result.total,
      checks: result.items.map((record) => {
        const target = targetsById.get(record.targetId);
        return {
          ...mapCheckRecord(record),
          targetName: target?.name ?? record.targetId,
          targetType: target?.type ?? "unknown",
        };
      }),
    };
    writeAdminJson(res, 200, response, isHead);
  }

  private async handleIntegrationCreate(
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
    now: Date
  ): Promise<void> {
    const body = await readJsonBody(req);
    if (!isRecord(body)) {
      writeAdminError(res, 400, "VALIDATION_ERROR", "Request body must be a JSON object", false);
      return;
    }

    const created = this.options.integrationRegistry.createIntegration(
      {
        id: typeof body.id === "string" ? body.id : undefined,
        type: body.type as ChannelIntegrationType,
        name: typeof body.name === "string" ? body.name : "",
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        webhookUrl: typeof body.webhookUrl === "string" ? body.webhookUrl : undefined,
        botToken: typeof body.botToken === "string" ? body.botToken : undefined,
        chatId: typeof body.chatId === "string" ? body.chatId : undefined,
      },
      this.options.getTargets()
    );

    let finalRecord = created;
    if (Array.isArray(body.targetIds) && body.targetIds.length > 0) {
      const targetIds = body.targetIds.filter((item): item is string => typeof item === "string");
      await this.options.targetsService.assignIntegrationTargets(created.id, targetIds);
      this.options.invalidatePublicCache?.();
      this.emitSse("config.updated", { action: "integration_assigned", integrationId: created.id }, now);
      finalRecord =
        this.options.integrationRegistry.getIntegrationById(created.id, this.options.getTargets()) ?? created;
    }

    this.emitSse("integration.updated", { integrationId: created.id, action: "created" }, now);
    this.recordAudit("integration.create", created.id, clientIp, "ok", `Created ${created.type} integration`);
    writeAdminJson(res, 201, finalRecord, false);
  }

  private async handleIntegrationUpdate(
    req: IncomingMessage,
    res: ServerResponse,
    integrationId: string,
    clientIp: string,
    now: Date
  ): Promise<void> {
    const body = await readJsonBody(req);
    if (!isRecord(body)) {
      writeAdminError(res, 400, "VALIDATION_ERROR", "Request body must be a JSON object", false);
      return;
    }

    const updated = this.options.integrationRegistry.updateIntegration(
      integrationId,
      {
        name: typeof body.name === "string" ? body.name : undefined,
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        webhookUrl: typeof body.webhookUrl === "string" ? body.webhookUrl : undefined,
        botToken: typeof body.botToken === "string" ? body.botToken : undefined,
        chatId: typeof body.chatId === "string" ? body.chatId : undefined,
      },
      this.options.getTargets()
    );

    this.emitSse("integration.updated", { integrationId, action: "updated" }, now);
    this.recordAudit("integration.update", integrationId, clientIp, "ok", "Updated integration");
    writeAdminJson(res, 200, updated, false);
  }

  private async handleIntegrationAssignTargets(
    req: IncomingMessage,
    res: ServerResponse,
    integrationId: string,
    clientIp: string,
    now: Date
  ): Promise<void> {
    const body = await readJsonBody(req);
    if (!isRecord(body) || !Array.isArray(body.targetIds)) {
      writeAdminError(res, 400, "VALIDATION_ERROR", "targetIds must be an array of target IDs", false, {
        targetIds: ["Expected array of strings"],
      });
      return;
    }

    const targetIds: string[] = [];
    for (const item of body.targetIds) {
      if (typeof item !== "string") {
        writeAdminError(res, 400, "VALIDATION_ERROR", "targetIds must contain only strings", false, {
          targetIds: ["All target IDs must be strings"],
        });
        return;
      }
      targetIds.push(item);
    }

    const assigned = await this.options.targetsService.assignIntegrationTargets(integrationId, targetIds);
    this.options.invalidatePublicCache?.();
    this.emitSse("integration.updated", { integrationId, action: "targets_updated" }, now);
    this.emitSse("config.updated", { action: "integration_assigned", integrationId }, now);
    this.recordAudit(
      "integration.assign_targets",
      integrationId,
      clientIp,
      "ok",
      `Assigned ${assigned.assignedTargetIds.length} target(s)`
    );

    const record = this.options.integrationRegistry.getIntegrationById(integrationId, this.options.getTargets());
    if (!record) {
      writeAdminError(res, 404, "NOT_FOUND", `Integration "${integrationId}" not found`, false);
      return;
    }
    writeAdminJson(res, 200, record, false);
  }

  private async handleDiscordBotUpdate(
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
    now: Date
  ): Promise<void> {
    const body = await readJsonBody(req);
    if (!isRecord(body)) {
      writeAdminError(res, 400, "VALIDATION_ERROR", "Request body must be a JSON object", false);
      return;
    }

    const rawToken = typeof body.botToken === "string" ? body.botToken : typeof body.token === "string" ? body.token : undefined;
    const rawClientId =
      body.clientId === null ? "" : typeof body.clientId === "string" ? body.clientId : undefined;
    const rawGuildId =
      body.guildId === null ? null : typeof body.guildId === "string" ? body.guildId : undefined;

    const status = await this.options.discordBotManager.reconfigure({
      enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      token: rawToken,
      clientId: rawClientId,
      guildId: rawGuildId,
    });

    this.emitSse("integration.updated", { integrationId: "discord-bot", action: "updated" }, now);
    this.recordAudit("discord_bot.update", "discord-bot", clientIp, "ok", `Enabled=${status.enabled}, status=${status.status}`);
    writeAdminJson(res, 200, status, false);
  }

  private handleNotificationHistory(res: ServerResponse, isHead: boolean, requestUrl: URL): void {
    const targetId = requestUrl.searchParams.get("targetId")?.trim() || undefined;
    const channel = requestUrl.searchParams.get("channel")?.trim() || undefined;
    const status = requestUrl.searchParams.get("status")?.trim() || undefined;
    const limit = parseIntQuery(requestUrl.searchParams.get("limit"), 50, 1, 500);
    const offset = parseIntQuery(requestUrl.searchParams.get("offset"), 0, 0, 100_000);

    if (limit === null || offset === null) {
      writeAdminError(res, 400, "VALIDATION_ERROR", "Invalid pagination parameters", isHead);
      return;
    }

    const targetsById = new Map(this.options.getTargets().map((target) => [target.id, target]));
    const result = this.options.repository.queryNotificationHistory({
      targetId,
      channel,
      status,
      limit,
      offset,
    });

    const response: AdminNotificationHistoryResponse = {
      total: result.total,
      items: result.items.map((item) => mapNotificationEntry(item, targetsById)),
    };
    writeAdminJson(res, 200, response, isHead);
  }

  private async handleSettingsPatch(
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
    now: Date
  ): Promise<void> {
    const body = await readJsonBody(req);
    if (!isRecord(body)) {
      writeAdminError(res, 400, "VALIDATION_ERROR", "Request body must be a JSON object", false);
      return;
    }

    const runtimePatch: RuntimeSettingsPatch = {};
    if ("monitorName" in body) {
      runtimePatch.monitorName = body.monitorName as string;
    }
    if ("historyRetentionDays" in body) {
      runtimePatch.historyRetentionDays = body.historyRetentionDays as number;
    }
    if ("publicStatusEnabled" in body) {
      runtimePatch.publicStatusEnabled = body.publicStatusEnabled as boolean;
    }
    if ("publicStatusTitle" in body) {
      runtimePatch.publicStatusTitle = body.publicStatusTitle as string;
    }
    if ("alertPreferences" in body) {
      if (!isRecord(body.alertPreferences)) {
        writeAdminError(res, 400, "VALIDATION_ERROR", "alertPreferences must be an object", false);
        return;
      }
      runtimePatch.alertPreferences = body.alertPreferences as RuntimeSettingsPatch["alertPreferences"];
    }

    if (Object.keys(runtimePatch).length > 0) {
      this.options.runtimeSettings.updateSettings(runtimePatch, now);
    }

    let defaultsUpdated = false;
    if ("defaults" in body && body.defaults !== undefined) {
      if (!isRecord(body.defaults)) {
        writeAdminError(res, 400, "VALIDATION_ERROR", "defaults must be an object", false);
        return;
      }
      await this.options.targetsService.updateDefaults(body.defaults as Partial<TargetDefaults>);
      defaultsUpdated = true;
    }

    this.options.invalidatePublicCache?.();
    this.emitSse("settings.updated", { defaultsUpdated }, now);
    if (defaultsUpdated) {
      this.emitSse("config.updated", { action: "defaults_updated" }, now);
    }
    this.recordAudit("settings.update", undefined, clientIp, "ok", "Updated runtime settings");
    writeAdminJson(res, 200, this.buildSettingsResponse(), false);
  }

  private async handleSystemRestart(
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
    now: Date
  ): Promise<void> {
    if (!this.options.allowAdminRestart) {
      this.recordAudit("system.restart", undefined, clientIp, "denied", "Admin restart disabled by env");
      writeAdminError(
        res,
        403,
        "FORBIDDEN",
        "Controlled restart is disabled (set MONITORA_ALLOW_ADMIN_RESTART=true to enable)",
        false
      );
      return;
    }

    const nowMs = now.getTime();
    if (nowMs - this.lastRestartRequestAtMs < RESTART_COOLDOWN_MS) {
      const retryAfter = Math.max(1, Math.ceil((RESTART_COOLDOWN_MS - (nowMs - this.lastRestartRequestAtMs)) / 1000));
      writeAdminError(res, 429, "RATE_LIMITED", "Restart was already requested recently", false, undefined, {
        "Retry-After": String(retryAfter),
      });
      return;
    }

    const body = await readJsonBody(req);
    if (!isRecord(body) || body.confirm !== true) {
      writeAdminError(res, 400, "VALIDATION_ERROR", 'Request body must include { "confirm": true }', false, {
        confirm: ["Must be true"],
      });
      return;
    }

    this.lastRestartRequestAtMs = nowMs;
    this.recordAudit("system.restart", undefined, clientIp, "ok", "Controlled restart requested");
    this.options.logger.warn("system", "Controlled graceful restart requested via admin panel");
    writeAdminJson(res, 202, { restarting: true }, false);

    if (this.options.onRequestRestart) {
      const timer = setTimeout(() => {
        this.options.onRequestRestart?.();
      }, 150);
      timer.unref();
    }
  }

  private handleLogsQuery(res: ServerResponse, isHead: boolean, requestUrl: URL): void {
    const rawLevel = requestUrl.searchParams.get("level")?.trim() || undefined;
    if (rawLevel && !VALID_LOG_LEVELS.has(rawLevel)) {
      writeAdminError(res, 400, "VALIDATION_ERROR", 'level must be "info", "warn", "error", or "audit"', isHead);
      return;
    }

    const rawSource = requestUrl.searchParams.get("source")?.trim() || "all";
    if (rawSource !== "all" && rawSource !== "live" && rawSource !== "persisted") {
      writeAdminError(res, 400, "VALIDATION_ERROR", 'source must be "all", "live", or "persisted"', isHead);
      return;
    }

    const category = requestUrl.searchParams.get("category")?.trim() || undefined;
    const targetId = requestUrl.searchParams.get("targetId")?.trim() || undefined;
    const q = requestUrl.searchParams.get("q")?.trim() || undefined;
    const limit = parseIntQuery(requestUrl.searchParams.get("limit"), 100, 1, 500);
    const beforeId = parseOptionalIntQuery(requestUrl.searchParams.get("beforeId"), 1, Number.MAX_SAFE_INTEGER);
    if (limit === null || beforeId === null) {
      writeAdminError(res, 400, "VALIDATION_ERROR", "Invalid limit or beforeId parameter", isHead);
      return;
    }

    const level = rawLevel as OperationalLogLevel | undefined;
    let entries: SystemLogEntry[];
    let hasMore = false;

    if (rawSource === "live") {
      const buffered = this.options.logger.getBufferedEntries({
        level,
        category,
        targetId,
        q,
        limit: limit + 1,
        beforeId,
      });
      hasMore = buffered.length > limit;
      entries = buffered.slice(0, limit);
    } else {
      const persisted = this.options.repository.queryOperationalLogs({
        level,
        category,
        targetId,
        q,
        limit: limit + 1,
        beforeId,
      });
      hasMore = persisted.length > limit;
      entries = persisted.slice(0, limit).map((row) => ({
        id: row.id,
        timestamp: row.timestamp.toISOString(),
        level: row.level,
        category: row.category,
        targetId: row.targetId ?? null,
        message: row.message,
        details: row.details ?? null,
      }));
    }

    const payload: AdminLogsResponse = {
      entries,
      hasMore,
      bufferSize: this.options.logger.getBufferSize(),
    };
    writeAdminJson(res, 200, payload, isHead);
  }

  private buildTargetSummary(target: Target, now: Date): AdminTargetSummary {
    const state = this.options.stateStore.getState(target.id);
    const paused = this.options.scheduler.isTargetPaused(target.id);
    const healthState = computeTargetHealthState(target, state, paused);
    const since24h = new Date(now.getTime() - 24 * HOUR_MS);
    const since7d = new Date(now.getTime() - 7 * DAY_MS);
    const since30d = new Date(now.getTime() - 30 * DAY_MS);
    const uptime = this.options.repository.getMultiWindowUptimeSummary(target.id, since24h, since7d, since30d);

    let sslCondition: AdminTargetSummary["sslCondition"] = undefined;
    let sslDaysRemaining: number | null | undefined = undefined;
    let hostCpuPercent: number | null | undefined = undefined;
    let hostMemoryPercent: number | null | undefined = undefined;
    let hostDiskPercent: number | null | undefined = undefined;

    if (target.type === "ssl") {
      const sslMeta = state?.lastMetadata as SslCheckMetadata | undefined;
      sslCondition = sslMeta?.condition ?? null;
      sslDaysRemaining = sslMeta?.daysRemaining ?? null;
    } else if (target.type === "host") {
      const hostMeta = state?.lastMetadata as HostCheckMetadata | undefined;
      hostCpuPercent = hostMeta?.cpuPercent !== undefined ? Number(hostMeta.cpuPercent.toFixed(1)) : null;
      hostMemoryPercent = hostMeta?.memoryPercent !== undefined ? Number(hostMeta.memoryPercent.toFixed(1)) : null;
      hostDiskPercent = hostMeta?.diskPercent !== undefined ? Number(hostMeta.diskPercent.toFixed(1)) : null;
    }

    return {
      id: target.id,
      name: target.name,
      type: target.type,
      enabled: target.enabled,
      public: isTargetPublic(target),
      paused,
      status: state?.status ?? "UNKNOWN",
      healthState,
      intervalSeconds: target.intervalSeconds,
      timeoutMs: target.timeoutMs,
      failureThreshold: target.failureThreshold,
      recoveryThreshold: target.recoveryThreshold,
      cooldownSeconds: target.cooldownSeconds,
      lastCheckedAt: state?.lastCheckedAt ? state.lastCheckedAt.toISOString() : null,
      lastSuccessAt: state?.lastSuccessAt ? state.lastSuccessAt.toISOString() : null,
      lastFailureAt: state?.lastFailureAt ? state.lastFailureAt.toISOString() : null,
      lastLatencyMs: state?.lastLatencyMs ?? null,
      lastError: state?.lastError ? redactSensitiveText(state.lastError) : null,
      checkError: state?.checkError ? redactSensitiveText(state.checkError) : null,
      consecutiveFailures: state?.consecutiveFailures ?? 0,
      consecutiveSuccesses: state?.consecutiveSuccesses ?? 0,
      uptime24h: uptime.last24h,
      uptime7d: uptime.last7d,
      uptime30d: uptime.last30d,
      targetSummary: describeTargetSummary(target),
      sslCondition,
      sslDaysRemaining,
      hostCpuPercent,
      hostMemoryPercent,
      hostDiskPercent,
      integrationIds: target.integrationIds ? [...target.integrationIds] : [],
      hasDiscordWebhookEnv: Boolean(target.discordWebhookEnv),
      hasTelegramEnv: Boolean(target.telegramBotTokenEnv && target.telegramChatIdEnv),
    };
  }

  private buildTargetDetail(target: Target, now: Date): AdminTargetDetail {
    const summary = this.buildTargetSummary(target, now);
    const state = this.options.stateStore.getState(target.id);
    const detail: AdminTargetDetail = {
      ...summary,
      discordChannelId: target.discordChannelId,
      discordWebhookEnv: target.discordWebhookEnv,
      telegramBotTokenEnv: target.telegramBotTokenEnv,
      telegramChatIdEnv: target.telegramChatIdEnv,
      lastMetadata: state?.lastMetadata ?? null,
    };

    if (target.type === "http") {
      detail.url = target.url;
      detail.urlEnv = target.urlEnv;
      detail.method = target.method;
    } else if (target.type === "ssl") {
      detail.url = target.url;
      detail.urlEnv = target.urlEnv;
      detail.warnDaysBeforeExpiry = target.warnDaysBeforeExpiry;
    } else if (target.type === "log") {
      detail.path = target.path;
      detail.patterns = [...target.patterns];
    } else if (target.type === "host") {
      detail.metricsUrl = target.metricsUrl;
      detail.diskMountpoint = target.diskMountpoint;
      detail.cpuThresholdPercent = target.cpuThresholdPercent;
      detail.memoryThresholdPercent = target.memoryThresholdPercent;
      detail.diskThresholdPercent = target.diskThresholdPercent;
    }

    return detail;
  }

  private buildServicesListResponse(requestUrl: URL, now: Date): AdminServicesListResponse {
    const typeFilter = requestUrl.searchParams.get("type")?.trim() || undefined;
    const statusFilter = requestUrl.searchParams.get("status")?.trim().toLowerCase() || undefined;
    const queryFilter = requestUrl.searchParams.get("q")?.trim().toLowerCase() || undefined;
    const publicFilter = requestUrl.searchParams.get("public")?.trim().toLowerCase() || undefined;

    let summaries = this.options.getTargets().map((target) => this.buildTargetSummary(target, now));

    if (typeFilter) {
      summaries = summaries.filter((item) => item.type === typeFilter);
    }
    if (statusFilter) {
      summaries = summaries.filter(
        (item) => item.healthState === statusFilter || item.status.toLowerCase() === statusFilter
      );
    }
    if (publicFilter === "true" || publicFilter === "false") {
      const wantPublic = publicFilter === "true";
      summaries = summaries.filter((item) => item.public === wantPublic);
    }
    if (queryFilter) {
      summaries = summaries.filter(
        (item) =>
          item.id.toLowerCase().includes(queryFilter) ||
          item.name.toLowerCase().includes(queryFilter) ||
          item.targetSummary.toLowerCase().includes(queryFilter)
      );
    }

    return {
      targets: summaries,
      defaults: this.options.getDefaults(),
      globalPaused: this.options.scheduler.isAllPaused(),
    };
  }

  private buildOverviewResponse(now: Date): AdminOverviewResponse {
    const rawTargets = this.options.getTargets();
    const targetsById = new Map(rawTargets.map((target) => [target.id, target]));
    const targets = rawTargets.map((target) => this.buildTargetSummary(target, now));

    const counts = {
      total: targets.length,
      enabled: targets.filter((item) => item.enabled).length,
      disabled: targets.filter((item) => !item.enabled).length,
      paused: targets.filter((item) => item.enabled && item.paused).length,
      operational: targets.filter((item) => item.healthState === "operational").length,
      degraded: targets.filter((item) => item.healthState === "degraded").length,
      outage: targets.filter((item) => item.healthState === "outage").length,
      unknown: targets.filter((item) => item.healthState === "unknown").length,
    };

    const activeTargets = targets.filter((item) => item.enabled);
    const avgLatency = averageNullable(activeTargets.map((item) => item.lastLatencyMs));

    const activeIncidentQuery = this.options.repository.queryIncidents({
      status: "open",
      limit: 20,
      offset: 0,
    });
    const recentNotifQuery = this.options.repository.queryNotificationHistory({
      limit: 15,
      offset: 0,
    });
    const dailySeries = this.options.repository
      .getDailyAggregatedSeries(
        rawTargets.map((target) => target.id),
        14,
        now
      )
      .map((point) => ({
        date: point.date,
        uptimePercent: point.uptimePercent,
        avgLatencyMs: point.avgLatencyMs,
        totalChecks: point.totalChecks,
      }));

    const deliveryDiagnostics = this.options.alertDelivery.getDiagnostics();

    return {
      monitorName: this.options.runtimeSettings.getMonitorName(),
      generatedAt: now.toISOString(),
      globalPaused: this.options.scheduler.isAllPaused(),
      counts,
      summary: {
        uptime24h: averageNullable(activeTargets.map((item) => item.uptime24h)),
        uptime7d: averageNullable(activeTargets.map((item) => item.uptime7d)),
        uptime30d: averageNullable(activeTargets.map((item) => item.uptime30d)),
        averageLatencyMs: avgLatency !== null ? Math.round(avgLatency) : null,
        openIncidents: activeIncidentQuery.openCount,
        pendingDeliveries: deliveryDiagnostics.pendingRetriesCount,
      },
      targets,
      activeIncidents: activeIncidentQuery.items.map((incident) => mapIncidentRecord(incident, targetsById)),
      recentNotifications: recentNotifQuery.items.map((entry) => mapNotificationEntry(entry, targetsById)),
      dailySeries,
    };
  }

  private buildSettingsResponse(): AdminSettingsResponse {
    const runtime = this.options.runtimeSettings.getSettings();
    return {
      monitorName: runtime.monitorName,
      historyRetentionDays: runtime.historyRetentionDays,
      publicStatusEnabled: runtime.publicStatusEnabled,
      publicStatusTitle: runtime.publicStatusTitle,
      alertPreferences: runtime.alertPreferences,
      defaults: this.options.getDefaults(),
      environment: {
        nodeVersion: process.version,
        configPath: this.options.configPath,
        databasePath: this.options.openedDatabase.path,
        allowPrivateTargets: this.options.allowPrivateTargets,
        allowedLogDirs: [...this.options.allowedLogDirs],
        allowAdminRestart: this.options.allowAdminRestart,
        httpHost: this.options.httpHost,
        httpPort: this.options.httpPort,
        trustProxy: this.options.trustProxy,
      },
    };
  }

  private buildHealthResponse(now: Date): AdminSystemHealthResponse {
    const dbStats = getDatabaseStats(this.options.openedDatabase);
    const rowCounts = dbStats.ok
      ? this.options.repository.getTableRowCounts()
      : { checkHistoryCount: 0, incidentsCount: 0 };
    const schedulerDiag = this.options.scheduler.getDiagnostics();
    const deliveryDiag = this.options.alertDelivery.getDiagnostics();
    const reloaderDiag = this.options.configReloader.getDiagnostics();
    const discordBot = this.options.discordBotManager.getStatus();
    const integrations = this.options.integrationRegistry.listChannelIntegrations(this.options.getTargets());
    const memory = process.memoryUsage();
    const targets = this.options.getTargets();

    const isHealthy = dbStats.ok && reloaderDiag.lastReloadError === null;

    return {
      status: isHealthy ? "healthy" : "degraded",
      timestamp: now.toISOString(),
      process: {
        pid: process.pid,
        nodeVersion: process.version,
        platform: process.platform,
        uptimeSeconds: Math.floor(process.uptime()),
        memoryRssBytes: memory.rss,
        memoryHeapUsedBytes: memory.heapUsed,
        memoryHeapTotalBytes: memory.heapTotal,
      },
      database: {
        ok: dbStats.ok,
        path: dbStats.path,
        schemaVersion: dbStats.schemaVersion,
        fileSizeBytes: dbStats.fileSizeBytes,
        walMode: dbStats.walMode,
        checkHistoryCount: rowCounts.checkHistoryCount,
        incidentsCount: rowCounts.incidentsCount,
      },
      scheduler: {
        running: schedulerDiag.status !== "stopped",
        globalPaused: schedulerDiag.globalPaused,
        activeLoops: schedulerDiag.activeRunners,
        pausedTargets: schedulerDiag.pausedTargets,
      },
      delivery: {
        pendingRetries: deliveryDiag.pendingRetriesCount,
        activeChannels: integrations.filter((item) => item.enabled).length,
      },
      discordBot,
      sse: {
        connectedClients: this.options.sseHub.activeClientCount,
      },
      config: {
        path: reloaderDiag.configPath,
        lastLoadedAt: reloaderDiag.lastReloadAt,
        lastReloadError: reloaderDiag.lastReloadError,
        targetCount: targets.length,
        enabledCount: targets.filter((target) => target.enabled).length,
      },
    };
  }

  private async runActiveProbe<T>(operation: () => Promise<T>): Promise<T> {
    this.inFlightProbes += 1;
    try {
      return await operation();
    } finally {
      this.inFlightProbes = Math.max(0, this.inFlightProbes - 1);
    }
  }

  private emitSse(type: AdminSseEventType, payload: Record<string, unknown>, now: Date): void {
    const event: AdminSseEvent = {
      type,
      timestamp: now.toISOString(),
      payload,
    };
    this.options.sseHub.broadcast(event);
  }

  private recordAudit(
    action: string,
    resourceId: string | undefined,
    clientIp: string,
    outcome: "ok" | "denied" | "error",
    detail?: string
  ): void {
    const safeDetail = detail ? redactSensitiveText(detail) : undefined;
    try {
      this.options.repository.recordAdminAuditLog({
        occurredAt: this.nowFn(),
        action,
        resourceId,
        clientIp,
        outcome,
        detail: safeDetail,
      });
    } catch {
    }
    this.options.logger.audit("admin", `${action}${resourceId ? ` (${resourceId})` : ""}: ${outcome}`, {
      targetId: action.startsWith("service.") ? resourceId : undefined,
      details: {
        clientIp,
        outcome,
        ...(safeDetail ? { detail: safeDetail } : {}),
      },
    });
  }

  private handleRouteError(res: ServerResponse, pathname: string, isHead: boolean, error: unknown): void {
    if (res.headersSent) {
      return;
    }

    if (error instanceof HttpGuardError) {
      writeAdminError(res, error.statusCode, error.code as ApiErrorCode, error.message, isHead);
      return;
    }

    if (error instanceof TargetsServiceError) {
      writeAdminError(res, error.statusCode, error.code, error.message, isHead, error.details);
      return;
    }

    if (error instanceof IntegrationRegistryError) {
      writeAdminError(res, error.statusCode, error.code, error.message, isHead);
      return;
    }

    if (error instanceof RuntimeSettingsValidationError) {
      writeAdminError(res, 400, "VALIDATION_ERROR", error.message, isHead);
      return;
    }

    if (error instanceof SchedulerOperationError) {
      const statusCode = error.code === "NOT_FOUND" ? 404 : 409;
      writeAdminError(res, statusCode, error.code, error.message, isHead);
      return;
    }

    const safeMessage = redactSensitiveText(error instanceof Error ? error.message : String(error));
    this.options.logger.error("admin-api", `Unhandled error on ${pathname.slice(0, 128)}: ${safeMessage}`);
    writeAdminError(res, 500, "INTERNAL_ERROR", "Internal server error", isHead);
  }
}
