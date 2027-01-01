import type { Target } from "../config/schema.js";
import type {
  AlertEvent,
  CheckResult,
  HostCheckMetadata,
  LogCheckMetadata,
  MonitorState,
  PendingLogSummary,
  SslCheckMetadata,
  StateTransition,
} from "../types/index.js";
import { formatDuration } from "../utils/format.js";
import { isCheckExecutionError, mergeLogPatternCounts } from "./state-store.js";

export { formatDuration };

export function isCooldownElapsed(lastAlertAt: Date | undefined, cooldownSeconds: number, now: Date): boolean {
  if (!lastAlertAt) {
    return true;
  }
  return now.getTime() - lastAlertAt.getTime() >= cooldownSeconds * 1000;
}

function buildDownEvent(target: Target, state: MonitorState, now: Date): AlertEvent {
  const errorSuffix = state.lastError ? `: ${state.lastError}` : "";

  return {
    type: "DOWN",
    targetId: target.id,
    targetName: target.name,
    occurredAt: now,
    message: `${target.name} is DOWN after ${state.consecutiveFailures} consecutive failures${errorSuffix}`,
    metadata: {
      consecutiveFailures: state.consecutiveFailures,
      lastError: state.lastError,
    },
  };
}

function buildRecoveredEvent(target: Target, transition: StateTransition, now: Date): AlertEvent {
  const downtimeSuffix = transition.downtimeMs !== undefined ? ` after ${formatDuration(transition.downtimeMs)}` : "";

  return {
    type: "RECOVERED",
    targetId: target.id,
    targetName: target.name,
    occurredAt: now,
    message: `${target.name} recovered${downtimeSuffix}`,
    metadata: {
      downtimeMs: transition.downtimeMs,
    },
  };
}

function buildCheckErrorEvent(target: Target, state: MonitorState, result: CheckResult, now: Date): AlertEvent {
  const errorText = result.error ?? state.checkError ?? "monitoring check failed";

  return {
    type: "CHECK_ERROR",
    targetId: target.id,
    targetName: target.name,
    occurredAt: now,
    message: `${target.name} monitoring check failed: ${errorText}`,
    metadata: {
      error: errorText,
      since: state.checkErrorSince ?? result.checkedAt,
    },
  };
}

function buildCheckRecoveredEvent(target: Target, state: MonitorState, now: Date): AlertEvent {
  const durationSuffix =
    state.checkErrorRecoveredDurationMs !== undefined
      ? ` after ${formatDuration(state.checkErrorRecoveredDurationMs)}`
      : "";

  return {
    type: "CHECK_RECOVERED",
    targetId: target.id,
    targetName: target.name,
    occurredAt: now,
    message: `${target.name} monitoring check recovered${durationSuffix}`,
    metadata: {
      durationMs: state.checkErrorRecoveredDurationMs,
    },
  };
}

function formatPatternCounts(patternCounts: Record<string, number>): string {
  return Object.entries(patternCounts)
    .map(([pattern, count]) => `"${pattern}" (${count})`)
    .join(", ");
}

function mergeLogSummaryMetadata(
  pending: PendingLogSummary,
  current: LogCheckMetadata | undefined,
  currentTime: Date
): LogCheckMetadata {
  const patternCounts =
    current && current.matchCount > 0 ? mergeLogPatternCounts(pending.patternCounts, current) : { ...pending.patternCounts };
  const totalMatches = pending.totalMatches + (current && current.matchCount > 0 ? current.matchCount : 0);
  const suppressedUntil = current && current.matchCount > 0 ? currentTime : pending.lastMatchedAt;
  const topPattern = Object.entries(patternCounts).sort((a, b) => b[1] - a[1])[0]?.[0];

  return {
    matchedPattern: topPattern ?? current?.matchedPattern,
    matchedLine: pending.sampleLine ?? current?.matchedLine,
    matchCount: totalMatches,
    patternCounts,
    isCooldownSummary: true,
    suppressedSince: pending.firstMatchedAt,
    suppressedUntil,
  };
}

export function buildLogMatchEvent(target: Target, metadata: LogCheckMetadata, now: Date): AlertEvent {
  if (metadata.isCooldownSummary) {
    const breakdown = metadata.patternCounts ? ` (${formatPatternCounts(metadata.patternCounts)})` : "";
    const lineSuffix = metadata.matchedLine ? `: ${metadata.matchedLine}` : "";

    return {
      type: "LOG_MATCH",
      targetId: target.id,
      targetName: target.name,
      occurredAt: now,
      message: `${target.name} accumulated ${metadata.matchCount} log match(es) during cooldown${breakdown}${lineSuffix}`,
      metadata,
    };
  }

  const patternSuffix = metadata.matchedPattern ? ` (pattern "${metadata.matchedPattern}")` : "";
  const lineSuffix = metadata.matchedLine ? `: ${metadata.matchedLine}` : "";

  return {
    type: "LOG_MATCH",
    targetId: target.id,
    targetName: target.name,
    occurredAt: now,
    message: `${target.name} matched ${metadata.matchCount} new log line(s)${patternSuffix}${lineSuffix}`,
    metadata,
  };
}

export function buildCooldownLogSummaryEvent(target: Target, summary: PendingLogSummary, now: Date): AlertEvent {
  const metadata = mergeLogSummaryMetadata(summary, undefined, now);
  return buildLogMatchEvent(target, metadata, now);
}

export function shouldDeferLogMatch(
  target: Target,
  state: MonitorState,
  hasActiveOrPendingLogDelivery: boolean,
  now: Date
): boolean {
  if (hasActiveOrPendingLogDelivery) {
    return true;
  }
  return !isCooldownElapsed(state.lastAlertAt, target.cooldownSeconds, now);
}

function evaluateCheckErrorAlert(
  target: Target,
  state: MonitorState,
  result: CheckResult,
  now: Date
): AlertEvent | undefined {
  if (!state.checkErrorAlerted) {
    return buildCheckErrorEvent(target, state, result, now);
  }

  if (isCooldownElapsed(state.lastCheckErrorAlertAt, target.cooldownSeconds, now)) {
    return buildCheckErrorEvent(target, state, result, now);
  }

  return undefined;
}

function evaluateLogAlert(
  target: Target,
  state: MonitorState,
  result: CheckResult<LogCheckMetadata>,
  now: Date
): AlertEvent | undefined {
  const hasCurrentMatch = !result.success && result.metadata.matchCount > 0;
  const hasPendingSummary = state.pendingLogSummary !== undefined && state.pendingLogSummary.totalMatches > 0;

  if (!hasCurrentMatch && !hasPendingSummary) {
    return undefined;
  }

  if (!isCooldownElapsed(state.lastAlertAt, target.cooldownSeconds, now)) {
    return undefined;
  }

  if (hasPendingSummary && state.pendingLogSummary) {
    const mergedMetadata = mergeLogSummaryMetadata(
      state.pendingLogSummary,
      hasCurrentMatch ? result.metadata : undefined,
      result.checkedAt
    );
    return buildLogMatchEvent(target, mergedMetadata, now);
  }

  return buildLogMatchEvent(target, result.metadata, now);
}

function buildHostThresholdEvent(target: Target, metadata: HostCheckMetadata, now: Date): AlertEvent {
  const parts: string[] = [];
  if (metadata.cpuPercent !== undefined) {
    parts.push(`CPU: ${metadata.cpuPercent.toFixed(1)}%`);
  }
  if (metadata.memoryPercent !== undefined) {
    parts.push(`Memory: ${metadata.memoryPercent.toFixed(1)}%`);
  }
  if (metadata.diskPercent !== undefined) {
    parts.push(`Disk: ${metadata.diskPercent.toFixed(1)}%`);
  }

  return {
    type: "HOST_THRESHOLD",
    targetId: target.id,
    targetName: target.name,
    occurredAt: now,
    message: `${target.name} host threshold exceeded (${parts.join(", ")})`,
    metadata,
  };
}

function evaluateHostAlert(
  target: Target,
  state: MonitorState,
  transition: StateTransition | undefined,
  result: CheckResult<HostCheckMetadata>,
  now: Date
): AlertEvent | undefined {
  if (transition?.newStatus === "DOWN") {
    return buildHostThresholdEvent(target, result.metadata, now);
  }

  if (transition?.previousStatus === "DOWN" && transition.newStatus === "UP") {
    return buildRecoveredEvent(target, transition, now);
  }

  if (
    !transition &&
    !result.success &&
    state.status === "DOWN" &&
    isCooldownElapsed(state.lastAlertAt, target.cooldownSeconds, now)
  ) {
    return buildHostThresholdEvent(target, result.metadata, now);
  }

  return undefined;
}

const SSL_DAILY_ALERT_INTERVAL_MS = 24 * 60 * 60 * 1000;

function buildSslAlertEvent(target: Target, metadata: SslCheckMetadata, result: CheckResult, now: Date): AlertEvent {
  const detail = result.error ?? `SSL certificate condition: ${metadata.condition}`;
  return {
    type: "SSL_ALERT",
    targetId: target.id,
    targetName: target.name,
    occurredAt: now,
    message: `${target.name}: ${detail}`,
    metadata,
  };
}

function buildSslRecoveredEvent(
  target: Target,
  state: MonitorState,
  metadata: SslCheckMetadata,
  now: Date
): AlertEvent {
  const expirySuffix =
    metadata.daysRemaining !== undefined
      ? ` (valid for ${metadata.daysRemaining} day(s))`
      : metadata.validTo
        ? ` (valid until ${metadata.validTo.slice(0, 10)})`
        : "";

  return {
    type: "SSL_RECOVERED",
    targetId: target.id,
    targetName: target.name,
    occurredAt: now,
    message: `${target.name} SSL certificate is valid again${expirySuffix}`,
    metadata: {
      validTo: metadata.validTo,
      daysRemaining: metadata.daysRemaining,
      previousCondition: state.activeSslCondition,
    },
  };
}

function evaluateSslAlert(
  target: Target,
  state: MonitorState,
  result: CheckResult<SslCheckMetadata>,
  now: Date
): AlertEvent | undefined {
  const condition = result.metadata.condition;

  if (condition === "valid") {
    if (state.activeSslCondition && state.activeSslCondition !== "valid") {
      return buildSslRecoveredEvent(target, state, result.metadata, now);
    }
    return undefined;
  }

  if (condition === "check_error") {
    return undefined;
  }

  const lastSentAt = state.sslAlertSentAtByCondition?.[condition];
  if (lastSentAt && now.getTime() - lastSentAt.getTime() < SSL_DAILY_ALERT_INTERVAL_MS) {
    return undefined;
  }

  return buildSslAlertEvent(target, result.metadata, result, now);
}

export interface AlertPolicyPreferences {
  muteCheckErrors?: boolean;
}

export function evaluateAlerts(
  target: Target,
  state: MonitorState,
  transition: StateTransition | undefined,
  result: CheckResult,
  now: Date,
  preferences?: AlertPolicyPreferences
): AlertEvent[] {
  const muteCheckErrors = preferences?.muteCheckErrors === true;

  if (isCheckExecutionError(target, result)) {
    if (muteCheckErrors) {
      return [];
    }
    const checkErrorEvent = evaluateCheckErrorAlert(target, state, result, now);
    return checkErrorEvent ? [checkErrorEvent] : [];
  }

  const events: AlertEvent[] = [];

  if (state.checkErrorRecoveryPending && !muteCheckErrors) {
    events.push(buildCheckRecoveredEvent(target, state, now));
  }

  if (target.type === "log") {
    const logEvent = evaluateLogAlert(target, state, result as CheckResult<LogCheckMetadata>, now);
    if (logEvent) {
      events.push(logEvent);
    }
    return events;
  }

  if (target.type === "host") {
    const hostEvent = evaluateHostAlert(target, state, transition, result as CheckResult<HostCheckMetadata>, now);
    if (hostEvent) {
      events.push(hostEvent);
    }
    return events;
  }

  if (target.type === "ssl") {
    const sslEvent = evaluateSslAlert(target, state, result as CheckResult<SslCheckMetadata>, now);
    if (sslEvent) {
      events.push(sslEvent);
    }
    return events;
  }

  if (transition?.newStatus === "DOWN") {
    events.push(buildDownEvent(target, state, now));
  } else if (transition?.previousStatus === "DOWN" && transition.newStatus === "UP") {
    events.push(buildRecoveredEvent(target, transition, now));
  } else if (
    !transition &&
    !result.success &&
    state.status === "DOWN" &&
    isCooldownElapsed(state.lastAlertAt, target.cooldownSeconds, now)
  ) {
    events.push(buildDownEvent(target, state, now));
  }

  return events;
}

export function evaluateAlert(
  target: Target,
  state: MonitorState,
  transition: StateTransition | undefined,
  result: CheckResult,
  now: Date,
  preferences?: AlertPolicyPreferences
): AlertEvent | undefined {
  return evaluateAlerts(target, state, transition, result, now, preferences)[0];
}
