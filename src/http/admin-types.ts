import type { AlertPreferences } from "../config/runtime-settings.js";
import type { TargetDefaults, TargetType } from "../config/schema.js";
import type { IntegrationType, NotificationDeliveryStatus } from "../storage/repository.js";
import type { SslCondition, TargetStatus } from "../types/index.js";
import type { SystemLogEntry, SystemLogLevel } from "../utils/logger.js";

export type { SystemLogEntry, SystemLogLevel };

export type ApiErrorCode =
  | "BAD_REQUEST"
  | "VALIDATION_ERROR"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "RATE_LIMITED"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL_ERROR";

export interface ApiErrorResponse {
  error: string;
  code: ApiErrorCode;
  details?: Record<string, string[]>;
}

export type AdminAuthMeResponse =
  | {
      authenticated: true;
      csrfToken: string | null;
      expiresAt: string | null;
    }
  | {
      authenticated: false;
      tokenHint: string;
    };

export interface AdminAuthLoginRequest {
  token: string;
}

export interface AdminAuthLoginResponse {
  authenticated: true;
  csrfToken: string;
  expiresAt: string;
}

export interface AdminAuthLogoutResponse {
  authenticated: false;
}

export type AdminTargetHealthState =
  | "operational"
  | "degraded"
  | "outage"
  | "paused"
  | "disabled"
  | "unknown";

export interface AdminTargetSummary {
  id: string;
  name: string;
  type: TargetType;
  enabled: boolean;
  public: boolean;
  paused: boolean;
  status: TargetStatus;
  healthState: AdminTargetHealthState;
  intervalSeconds: number;
  timeoutMs: number;
  failureThreshold: number;
  recoveryThreshold: number;
  cooldownSeconds: number;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  checkError: string | null;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  uptime24h: number | null;
  uptime7d: number | null;
  uptime30d: number | null;
  targetSummary: string;
  sslCondition?: SslCondition | null;
  sslDaysRemaining?: number | null;
  hostCpuPercent?: number | null;
  hostMemoryPercent?: number | null;
  hostDiskPercent?: number | null;
  integrationIds: string[];
  hasDiscordWebhookEnv: boolean;
  hasTelegramEnv: boolean;
}

export interface AdminTargetDetail extends AdminTargetSummary {
  url?: string;
  urlEnv?: string;
  method?: string;
  path?: string;
  patterns?: string[];
  metricsUrl?: string;
  diskMountpoint?: string;
  cpuThresholdPercent?: number;
  memoryThresholdPercent?: number;
  diskThresholdPercent?: number;
  warnDaysBeforeExpiry?: number;
  discordChannelId?: string;
  discordWebhookEnv?: string;
  telegramBotTokenEnv?: string;
  telegramChatIdEnv?: string;
  lastMetadata: unknown;
}

export interface AdminServicesListResponse {
  targets: AdminTargetSummary[];
  defaults: TargetDefaults;
  globalPaused: boolean;
}

export interface AdminTargetMutationInput {
  id?: string;
  name: string;
  type: TargetType;
  enabled: boolean;
  public?: boolean;
  intervalSeconds?: number | null;
  timeoutMs?: number | null;
  failureThreshold?: number | null;
  recoveryThreshold?: number | null;
  cooldownSeconds?: number | null;
  discordChannelId?: string | null;
  discordWebhookEnv?: string | null;
  telegramBotTokenEnv?: string | null;
  telegramChatIdEnv?: string | null;
  integrationIds?: string[] | null;
  url?: string | null;
  urlEnv?: string | null;
  method?: string;
  path?: string;
  patterns?: string[];
  metricsUrl?: string;
  diskMountpoint?: string;
  cpuThresholdPercent?: number | null;
  memoryThresholdPercent?: number | null;
  diskThresholdPercent?: number | null;
  warnDaysBeforeExpiry?: number | null;
}

export type AdminTargetPatchInput = Partial<AdminTargetMutationInput>;

export interface AdminManualCheckResponse {
  targetId: string;
  dryRun: boolean;
  success: boolean;
  isCheckError: boolean;
  checkedAt: string;
  durationMs: number;
  error: string | null;
  metadata: unknown;
}

export interface AdminCheckRecord {
  id: number;
  targetId: string;
  success: boolean;
  isCheckError: boolean;
  checkedAt: string;
  durationMs: number;
  error: string | null;
  metadata: unknown;
}

export interface AdminServiceHistoryResponse {
  targetId: string;
  windowHours: number;
  total: number;
  stats: {
    totalChecks: number;
    successfulChecks: number;
    failedChecks: number;
    checkErrorCount: number;
    uptimePercent: number | null;
    avgLatencyMs: number | null;
    minLatencyMs: number | null;
    maxLatencyMs: number | null;
    p95LatencyMs: number | null;
  };
  checks: AdminCheckRecord[];
}

export interface AdminServiceMetricsResponse {
  targetId: string;
  targetType: TargetType;
  windowHours: number;
  latencyPoints: Array<{
    timestamp: string;
    latencyMs: number;
    ok: boolean;
  }>;
  hostPoints: Array<{
    timestamp: string;
    cpuPercent: number | null;
    memoryPercent: number | null;
    diskPercent: number | null;
  }>;
  dailyBuckets: Array<{
    date: string;
    totalChecks: number;
    successfulChecks: number;
    uptimePercent: number | null;
  }>;
}

export interface AdminMonitoringPauseResponse {
  globalPaused: boolean;
  changed: boolean;
}

export interface AdminTargetPauseResponse {
  targetId: string;
  paused: boolean;
  changed: boolean;
}

export interface AdminConfigReloadResponse {
  reloaded: boolean;
  targetCount: number;
  enabledCount: number;
  error?: string;
}

export interface AdminIncident {
  id: number;
  targetId: string;
  targetName: string;
  targetType: TargetType | "unknown";
  status: "open" | "resolved";
  startedAt: string;
  resolvedAt: string | null;
  downtimeMs: number | null;
  error: string | null;
}

export interface AdminIncidentsListResponse {
  incidents: AdminIncident[];
  total: number;
  openCount: number;
}

export interface AdminIncidentDetail {
  incident: AdminIncident;
  relatedChecks: AdminCheckRecord[];
  relatedNotifications: AdminNotificationRecord[];
}

export interface AdminOverviewResponse {
  monitorName: string;
  generatedAt: string;
  globalPaused: boolean;
  counts: {
    total: number;
    enabled: number;
    disabled: number;
    paused: number;
    operational: number;
    degraded: number;
    outage: number;
    unknown: number;
  };
  summary: {
    uptime24h: number | null;
    uptime7d: number | null;
    uptime30d: number | null;
    averageLatencyMs: number | null;
    openIncidents: number;
    pendingDeliveries: number;
  };
  targets: AdminTargetSummary[];
  activeIncidents: AdminIncident[];
  recentNotifications: AdminNotificationRecord[];
  dailySeries: Array<{
    date: string;
    uptimePercent: number | null;
    avgLatencyMs: number | null;
    totalChecks: number;
  }>;
}

export interface AdminPeriodSummaryDto {
  uptimePercent: number | null;
  avgLatencyMs: number | null;
  totalChecks: number;
  failedChecks: number;
  checkErrorCount: number;
  incidentCount: number;
  totalDowntimeMs: number;
  mttrMs: number | null;
}

export interface AdminMetricsOverviewResponse {
  range: "24h" | "7d" | "30d";
  from: string;
  to: string;
  current: AdminPeriodSummaryDto;
  previous: AdminPeriodSummaryDto | null;
  dailySeries: Array<{
    date: string;
    uptimePercent: number | null;
    avgLatencyMs: number | null;
    totalChecks: number;
  }>;
  perTarget: Array<{
    targetId: string;
    targetName: string;
    targetType: TargetType;
    uptimePercent: number | null;
    avgLatencyMs: number | null;
    p95LatencyMs: number | null;
    totalChecks: number;
    failedChecks: number;
  }>;
}

export interface AdminMetricsChecksResponse {
  total: number;
  checks: Array<AdminCheckRecord & { targetName: string; targetType: TargetType | "unknown" }>;
}

export type AdminIntegrationType = IntegrationType;

export interface AdminIntegrationRecord {
  id: string;
  type: AdminIntegrationType;
  name: string;
  enabled: boolean;
  source: "stored" | "env";
  secretHint: string | null;
  config: Record<string, unknown>;
  assignedTargetIds: string[];
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface AdminDiscordBotStatus {
  enabled: boolean;
  configured: boolean;
  connected: boolean;
  status: "connected" | "connecting" | "disconnected" | "disabled" | "error";
  botTag: string | null;
  clientId: string | null;
  guildId: string | null;
  guildCount: number;
  tokenHint: string | null;
  source: "stored" | "env" | "none";
  lastError: string | null;
}

export interface AdminIntegrationsResponse {
  integrations: AdminIntegrationRecord[];
  discordBot: AdminDiscordBotStatus;
}

export interface AdminIntegrationTestResponse {
  success: boolean;
  durationMs: number;
  testedAt: string;
  error: string | null;
}

export interface AdminDiscordBotTestResponse {
  success: boolean;
  botTag: string | null;
  guildCount: number;
  error: string | null;
}

export interface AdminNotificationRecord {
  id: number;
  targetId: string | null;
  targetName: string | null;
  integrationId: string | null;
  channelName: string;
  eventType: string;
  status: NotificationDeliveryStatus;
  message: string;
  error: string | null;
  attempts: number;
  createdAt: string;
}

export interface AdminNotificationHistoryResponse {
  total: number;
  items: AdminNotificationRecord[];
}

export interface AdminSettingsResponse {
  monitorName: string;
  historyRetentionDays: number;
  publicStatusEnabled: boolean;
  publicStatusTitle: string;
  alertPreferences: AlertPreferences;
  defaults: TargetDefaults;
  environment: {
    nodeVersion: string;
    configPath: string;
    databasePath: string;
    allowPrivateTargets: boolean;
    allowedLogDirs: string[];
    allowAdminRestart: boolean;
    httpHost: string;
    httpPort: number;
    trustProxy: boolean;
  };
}

export interface AdminSettingsPatchRequest {
  monitorName?: string;
  historyRetentionDays?: number;
  publicStatusEnabled?: boolean;
  publicStatusTitle?: string;
  alertPreferences?: Partial<AlertPreferences>;
  defaults?: Partial<TargetDefaults>;
}

export interface AdminPruneResponse {
  deletedCheckHistory: number;
  deletedDeliveredKeys: number;
  deletedIncidents: number;
  deletedNotifications: number;
  deletedLogs: number;
}

export interface AdminSystemRestartResponse {
  restarting: true;
}

export interface AdminLogsResponse {
  entries: SystemLogEntry[];
  hasMore: boolean;
  bufferSize: number;
}

export interface AdminSystemHealthResponse {
  status: "healthy" | "degraded";
  timestamp: string;
  process: {
    pid: number;
    nodeVersion: string;
    platform: string;
    uptimeSeconds: number;
    memoryRssBytes: number;
    memoryHeapUsedBytes: number;
    memoryHeapTotalBytes: number;
  };
  database: {
    ok: boolean;
    path: string;
    schemaVersion: number;
    fileSizeBytes: number;
    walMode: boolean;
    checkHistoryCount: number;
    incidentsCount: number;
  };
  scheduler: {
    running: boolean;
    globalPaused: boolean;
    activeLoops: number;
    pausedTargets: number;
  };
  delivery: {
    pendingRetries: number;
    activeChannels: number;
  };
  discordBot: AdminDiscordBotStatus;
  sse: {
    connectedClients: number;
  };
  config: {
    path: string;
    lastLoadedAt: string | null;
    lastReloadError: string | null;
    targetCount: number;
    enabledCount: number;
  };
}

export type AdminSseEventType =
  | "connected"
  | "check.completed"
  | "incident.changed"
  | "alert.delivered"
  | "config.updated"
  | "monitoring.pause_changed"
  | "integration.updated"
  | "settings.updated"
  | "log.entry";

export interface AdminSseEvent<Payload = Record<string, unknown>> {
  type: AdminSseEventType;
  timestamp: string;
  payload: Payload;
}
