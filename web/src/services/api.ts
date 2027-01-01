import type {
  AdminAuthLoginResponse,
  AdminAuthLogoutResponse,
  AdminAuthMeResponse,
  AdminConfigReloadResponse,
  AdminDiscordBotStatus,
  AdminDiscordBotTestResponse,
  AdminIncidentDetail,
  AdminIncidentsListResponse,
  AdminIntegrationRecord,
  AdminIntegrationsResponse,
  AdminIntegrationTestResponse,
  AdminLogsResponse,
  AdminManualCheckResponse,
  AdminMetricsChecksResponse,
  AdminMetricsOverviewResponse,
  AdminMonitoringPauseResponse,
  AdminNotificationHistoryResponse,
  AdminOverviewResponse,
  AdminPruneResponse,
  AdminServiceHistoryResponse,
  AdminServiceMetricsResponse,
  AdminServicesListResponse,
  AdminSettingsPatchRequest,
  AdminSettingsResponse,
  AdminSystemHealthResponse,
  AdminSystemRestartResponse,
  AdminTargetDetail,
  AdminTargetMutationInput,
  AdminTargetPatchInput,
  AdminTargetPauseResponse,
  ApiErrorCode,
  ApiErrorEnvelope,
  CreateIntegrationPayload,
  UpdateDiscordBotPayload,
  UpdateIntegrationPayload,
} from "@/types/api";

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly details?: Record<string, string[]>;

  constructor(
    message: string,
    status: number,
    code: ApiErrorCode = "INTERNAL_ERROR",
    details?: Record<string, string[]>
  ) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let inMemoryCsrfToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setCsrfToken(token: string | null): void {
  inMemoryCsrfToken = token;
}

export function getCsrfToken(): string | null {
  return inMemoryCsrfToken;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  signal?: AbortSignal;
  skipAuthRedirect?: boolean;
}

function buildUrl(path: string, query?: RequestOptions["query"]): string {
  if (!query) {
    return path;
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") {
      params.set(key, String(value));
    }
  }
  const queryString = params.toString();
  return queryString ? `${path}?${queryString}` : path;
}

function isApiErrorEnvelope(value: unknown): value is ApiErrorEnvelope {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.error === "string" && typeof record.code === "string";
}

async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const isMutation = method !== "GET";
  const headers: Record<string, string> = {
    Accept: "application/json",
  };

  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  if (isMutation && inMemoryCsrfToken) {
    headers["X-Monitora-CSRF"] = inMemoryCsrfToken;
  }

  let response: Response;
  try {
    response = await fetch(buildUrl(path, options.query), {
      method,
      credentials: "same-origin",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new ApiClientError(
      "Não foi possível conectar ao servidor do Monitora.",
      0,
      "SERVICE_UNAVAILABLE"
    );
  }

  const contentType = response.headers.get("content-type") ?? "";
  let parsedBody: unknown = null;
  if (contentType.includes("application/json")) {
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = null;
    }
  }

  if (!response.ok) {
    if (response.status === 401 && !options.skipAuthRedirect) {
      inMemoryCsrfToken = null;
      unauthorizedHandler?.();
    }

    if (isApiErrorEnvelope(parsedBody)) {
      throw new ApiClientError(
        parsedBody.error,
        response.status,
        parsedBody.code,
        parsedBody.details
      );
    }

    const fallbackMessage =
      response.status === 429
        ? "Muitas tentativas. Aguarde antes de tentar novamente."
        : response.status === 401
          ? "Sessão expirada ou credenciais inválidas."
          : response.status === 403
            ? "Ação bloqueada pela política de segurança."
            : `Erro HTTP ${response.status} ao comunicar com a API.`;

    const fallbackCode: ApiErrorCode =
      response.status === 401
        ? "UNAUTHORIZED"
        : response.status === 403
          ? "FORBIDDEN"
          : response.status === 404
            ? "NOT_FOUND"
            : response.status === 429
              ? "RATE_LIMITED"
              : "INTERNAL_ERROR";

    throw new ApiClientError(fallbackMessage, response.status, fallbackCode);
  }

  return parsedBody as T;
}

export const adminApi = {
  auth: {
    me: (signal?: AbortSignal) =>
      apiRequest<AdminAuthMeResponse>("/api/admin/auth/me", {
        signal,
        skipAuthRedirect: true,
      }),
    login: (token: string) =>
      apiRequest<AdminAuthLoginResponse>("/api/admin/auth/login", {
        method: "POST",
        body: { token },
        skipAuthRedirect: true,
      }),
    logout: () =>
      apiRequest<AdminAuthLogoutResponse>("/api/admin/auth/logout", {
        method: "POST",
        skipAuthRedirect: true,
      }),
  },

  overview: {
    get: (signal?: AbortSignal) =>
      apiRequest<AdminOverviewResponse>("/api/admin/overview", { signal }),
  },

  services: {
    list: (
      filters?: {
        type?: string;
        status?: string;
        q?: string;
        public?: boolean;
      },
      signal?: AbortSignal
    ) =>
      apiRequest<AdminServicesListResponse>("/api/admin/services", {
        query: filters,
        signal,
      }),
    get: (id: string, signal?: AbortSignal) =>
      apiRequest<AdminTargetDetail>(`/api/admin/services/${encodeURIComponent(id)}`, {
        signal,
      }),
    create: (payload: AdminTargetMutationInput) =>
      apiRequest<AdminTargetDetail>("/api/admin/services", {
        method: "POST",
        body: payload,
      }),
    update: (id: string, payload: AdminTargetPatchInput) =>
      apiRequest<AdminTargetDetail>(`/api/admin/services/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: payload,
      }),
    remove: (id: string, purgeHistory: boolean = false) =>
      apiRequest<{ deleted: true; id: string }>(
        `/api/admin/services/${encodeURIComponent(id)}`,
        {
          method: "DELETE",
          query: { purgeHistory },
        }
      ),
    enable: (id: string) =>
      apiRequest<AdminTargetDetail>(
        `/api/admin/services/${encodeURIComponent(id)}/enable`,
        { method: "POST" }
      ),
    disable: (id: string) =>
      apiRequest<AdminTargetDetail>(
        `/api/admin/services/${encodeURIComponent(id)}/disable`,
        { method: "POST" }
      ),
    pause: (id: string) =>
      apiRequest<AdminTargetPauseResponse>(
        `/api/admin/services/${encodeURIComponent(id)}/pause`,
        { method: "POST" }
      ),
    resume: (id: string) =>
      apiRequest<AdminTargetPauseResponse>(
        `/api/admin/services/${encodeURIComponent(id)}/resume`,
        { method: "POST" }
      ),
    checkNow: (id: string, dryRun: boolean = false) =>
      apiRequest<AdminManualCheckResponse>(
        `/api/admin/services/${encodeURIComponent(id)}/check`,
        {
          method: "POST",
          body: { dryRun },
        }
      ),
    history: (
      id: string,
      params?: {
        hours?: number;
        limit?: number;
        offset?: number;
        onlyFailures?: boolean;
      },
      signal?: AbortSignal
    ) =>
      apiRequest<AdminServiceHistoryResponse>(
        `/api/admin/services/${encodeURIComponent(id)}/history`,
        { query: params, signal }
      ),
    metrics: (
      id: string,
      params?: { hours?: number; points?: number },
      signal?: AbortSignal
    ) =>
      apiRequest<AdminServiceMetricsResponse>(
        `/api/admin/services/${encodeURIComponent(id)}/metrics`,
        { query: params, signal }
      ),
  },

  monitoring: {
    pauseAll: () =>
      apiRequest<AdminMonitoringPauseResponse>("/api/admin/monitoring/pause", {
        method: "POST",
      }),
    resumeAll: () =>
      apiRequest<AdminMonitoringPauseResponse>("/api/admin/monitoring/resume", {
        method: "POST",
      }),
    reloadConfig: () =>
      apiRequest<AdminConfigReloadResponse>("/api/admin/config/reload", {
        method: "POST",
      }),
  },

  incidents: {
    list: (
      params?: {
        status?: "all" | "open" | "resolved";
        targetId?: string;
        type?: string;
        from?: string;
        to?: string;
        limit?: number;
        offset?: number;
      },
      signal?: AbortSignal
    ) =>
      apiRequest<AdminIncidentsListResponse>("/api/admin/incidents", {
        query: params,
        signal,
      }),
    get: (id: number, signal?: AbortSignal) =>
      apiRequest<AdminIncidentDetail>(`/api/admin/incidents/${id}`, { signal }),
  },

  metrics: {
    overview: (
      params?: { range?: "24h" | "7d" | "30d"; compare?: boolean },
      signal?: AbortSignal
    ) =>
      apiRequest<AdminMetricsOverviewResponse>("/api/admin/metrics/overview", {
        query: params,
        signal,
      }),
    checks: (
      params?: {
        targetId?: string;
        status?: "all" | "ok" | "fail" | "check_error";
        from?: string;
        to?: string;
        limit?: number;
        offset?: number;
      },
      signal?: AbortSignal
    ) =>
      apiRequest<AdminMetricsChecksResponse>("/api/admin/metrics/checks", {
        query: params,
        signal,
      }),
  },

  integrations: {
    list: (signal?: AbortSignal) =>
      apiRequest<AdminIntegrationsResponse>("/api/admin/integrations", { signal }),
    create: (payload: CreateIntegrationPayload) =>
      apiRequest<AdminIntegrationRecord>("/api/admin/integrations", {
        method: "POST",
        body: payload,
      }),
    update: (id: string, payload: UpdateIntegrationPayload) =>
      apiRequest<AdminIntegrationRecord>(
        `/api/admin/integrations/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          body: payload,
        }
      ),
    remove: (id: string) =>
      apiRequest<{ deleted: true; id: string }>(
        `/api/admin/integrations/${encodeURIComponent(id)}`,
        { method: "DELETE" }
      ),
    setTargets: (id: string, targetIds: string[]) =>
      apiRequest<AdminIntegrationRecord>(
        `/api/admin/integrations/${encodeURIComponent(id)}/targets`,
        {
          method: "PUT",
          body: { targetIds },
        }
      ),
    test: (id: string) =>
      apiRequest<AdminIntegrationTestResponse>(
        `/api/admin/integrations/${encodeURIComponent(id)}/test`,
        { method: "POST" }
      ),
    updateDiscordBot: (payload: UpdateDiscordBotPayload) =>
      apiRequest<AdminDiscordBotStatus>("/api/admin/integrations/discord-bot", {
        method: "PUT",
        body: payload,
      }),
    reconnectDiscordBot: () =>
      apiRequest<AdminDiscordBotStatus>(
        "/api/admin/integrations/discord-bot/reconnect",
        { method: "POST" }
      ),
    testDiscordBot: () =>
      apiRequest<AdminDiscordBotTestResponse>(
        "/api/admin/integrations/discord-bot/test",
        { method: "POST" }
      ),
  },

  notifications: {
    history: (
      params?: {
        targetId?: string;
        channel?: string;
        status?: string;
        limit?: number;
        offset?: number;
      },
      signal?: AbortSignal
    ) =>
      apiRequest<AdminNotificationHistoryResponse>(
        "/api/admin/notifications/history",
        { query: params, signal }
      ),
  },

  settings: {
    get: (signal?: AbortSignal) =>
      apiRequest<AdminSettingsResponse>("/api/admin/settings", { signal }),
    update: (payload: AdminSettingsPatchRequest) =>
      apiRequest<AdminSettingsResponse>("/api/admin/settings", {
        method: "PATCH",
        body: payload,
      }),
    prune: () =>
      apiRequest<AdminPruneResponse>("/api/admin/settings/prune", {
        method: "POST",
      }),
    restartSystem: () =>
      apiRequest<AdminSystemRestartResponse>("/api/admin/system/restart", {
        method: "POST",
        body: { confirm: true },
      }),
  },

  logs: {
    list: (
      params?: {
        level?: string;
        category?: string;
        targetId?: string;
        q?: string;
        source?: "all" | "live" | "persisted";
        limit?: number;
        beforeId?: number;
      },
      signal?: AbortSignal
    ) =>
      apiRequest<AdminLogsResponse>("/api/admin/logs", {
        query: params,
        signal,
      }),
  },

  health: {
    get: (signal?: AbortSignal) =>
      apiRequest<AdminSystemHealthResponse>("/api/admin/health", { signal }),
  },
};
