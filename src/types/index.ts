export interface CheckResult<Metadata = unknown> {
  targetId: string;
  success: boolean;
  isCheckError?: boolean;
  checkedAt: Date;
  durationMs: number;
  error?: string;
  metadata: Metadata;
}

export type TargetStatus = "UNKNOWN" | "UP" | "DOWN";

export interface PendingLogSummary {
  totalMatches: number;
  patternCounts: Record<string, number>;
  sampleLine?: string;
  firstMatchedAt: Date;
  lastMatchedAt: Date;
}

export type SslCondition = "valid" | "expiring_soon" | "expired" | "invalid" | "check_error";

export interface SslCheckMetadata {
  condition: SslCondition;
  validFrom?: string;
  validTo?: string;
  daysRemaining?: number;
  subject?: string;
  issuer?: string;
  authorized?: boolean;
  authorizationError?: string;
}

export interface SslRecoveredAlertMetadata {
  validTo?: string;
  daysRemaining?: number;
  previousCondition?: SslCondition;
}

export interface MonitorState {
  targetId: string;
  status: TargetStatus;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  firstFailureAt?: Date;
  lastCheckedAt?: Date;
  lastSuccessAt?: Date;
  lastFailureAt?: Date;
  lastLatencyMs?: number;
  lastError?: string;
  lastAlertAt?: Date;
  lastMetadata?: unknown;
  checkError?: string;
  checkErrorSince?: Date;
  checkErrorAlerted?: boolean;
  lastCheckErrorAlertAt?: Date;
  checkErrorRecoveryPending?: boolean;
  checkErrorRecoveredDurationMs?: number;
  pendingLogSummary?: PendingLogSummary;
  activeSslCondition?: SslCondition;
  sslAlertSentAtByCondition?: Record<string, Date>;
}

export interface StateTransition {
  targetId: string;
  previousStatus: TargetStatus;
  newStatus: TargetStatus;
  occurredAt: Date;
  downtimeMs?: number;
}

export type AlertEventType =
  | "DOWN"
  | "RECOVERED"
  | "LOG_MATCH"
  | "HOST_THRESHOLD"
  | "CHECK_ERROR"
  | "CHECK_RECOVERED"
  | "SSL_ALERT"
  | "SSL_RECOVERED";

export interface DownAlertMetadata {
  consecutiveFailures: number;
  lastError?: string;
}

export interface RecoveredAlertMetadata {
  downtimeMs?: number;
}

export interface LogCheckMetadata {
  matchedPattern?: string;
  matchedLine?: string;
  matchCount: number;
  patternCounts?: Record<string, number>;
  isCooldownSummary?: boolean;
  suppressedSince?: Date;
  suppressedUntil?: Date;
}

export interface HostCheckMetadata {
  cpuPercent?: number;
  memoryPercent?: number;
  diskPercent?: number;
}

export interface CheckErrorAlertMetadata {
  error: string;
  since?: Date;
}

export interface CheckRecoveredAlertMetadata {
  durationMs?: number;
}

interface AlertEventCommon {
  targetId: string;
  targetName: string;
  occurredAt: Date;
  message: string;
}

export interface DownAlertEvent extends AlertEventCommon {
  type: "DOWN";
  metadata: DownAlertMetadata;
}

export interface RecoveredAlertEvent extends AlertEventCommon {
  type: "RECOVERED";
  metadata: RecoveredAlertMetadata;
}

export interface LogMatchAlertEvent extends AlertEventCommon {
  type: "LOG_MATCH";
  metadata: LogCheckMetadata;
}

export interface HostThresholdAlertEvent extends AlertEventCommon {
  type: "HOST_THRESHOLD";
  metadata: HostCheckMetadata;
}

export interface CheckErrorAlertEvent extends AlertEventCommon {
  type: "CHECK_ERROR";
  metadata: CheckErrorAlertMetadata;
}

export interface CheckRecoveredAlertEvent extends AlertEventCommon {
  type: "CHECK_RECOVERED";
  metadata: CheckRecoveredAlertMetadata;
}

export interface SslAlertEvent extends AlertEventCommon {
  type: "SSL_ALERT";
  metadata: SslCheckMetadata;
}

export interface SslRecoveredAlertEvent extends AlertEventCommon {
  type: "SSL_RECOVERED";
  metadata: SslRecoveredAlertMetadata;
}

export type AlertEvent =
  | DownAlertEvent
  | RecoveredAlertEvent
  | LogMatchAlertEvent
  | HostThresholdAlertEvent
  | CheckErrorAlertEvent
  | CheckRecoveredAlertEvent
  | SslAlertEvent
  | SslRecoveredAlertEvent;
