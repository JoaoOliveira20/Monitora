import type { Target } from "../config/schema.js";
import type {
  AlertEventType,
  CheckResult,
  HostCheckMetadata,
  LogCheckMetadata,
  MonitorState,
  PendingLogSummary,
  SslCheckMetadata,
  SslCondition,
  StateTransition,
  TargetStatus,
} from "../types/index.js";

function createInitialState(targetId: string): MonitorState {
  return {
    targetId,
    status: "UNKNOWN",
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
  };
}

function hasAnyHostMetric(metadata: HostCheckMetadata | undefined): boolean {
  if (!metadata) {
    return false;
  }
  return (
    metadata.cpuPercent !== undefined ||
    metadata.memoryPercent !== undefined ||
    metadata.diskPercent !== undefined
  );
}

export function isCheckExecutionError(target: Target, result: CheckResult): boolean {
  if (result.isCheckError) {
    return true;
  }
  if (result.success) {
    return false;
  }
  if (target.type === "log") {
    const metadata = result.metadata as LogCheckMetadata | undefined;
    return metadata?.matchCount === 0;
  }
  if (target.type === "host") {
    const metadata = result.metadata as HostCheckMetadata | undefined;
    return !hasAnyHostMetric(metadata);
  }
  if (target.type === "ssl") {
    const metadata = result.metadata as SslCheckMetadata | undefined;
    return metadata?.condition === "check_error";
  }
  return false;
}

export function mergeLogPatternCounts(
  existing: Record<string, number>,
  incoming: LogCheckMetadata
): Record<string, number> {
  const merged: Record<string, number> = { ...existing };

  if (incoming.patternCounts) {
    for (const [pattern, count] of Object.entries(incoming.patternCounts)) {
      merged[pattern] = (merged[pattern] ?? 0) + count;
    }
    return merged;
  }

  if (incoming.matchedPattern && incoming.matchCount > 0) {
    merged[incoming.matchedPattern] = (merged[incoming.matchedPattern] ?? 0) + incoming.matchCount;
  }

  return merged;
}

function resolveNextStatus(
  previousStatus: TargetStatus,
  consecutiveFailures: number,
  consecutiveSuccesses: number,
  target: Target
): TargetStatus {
  if (previousStatus === "DOWN") {
    return consecutiveSuccesses >= target.recoveryThreshold ? "UP" : "DOWN";
  }

  if (consecutiveFailures >= target.failureThreshold) {
    return "DOWN";
  }

  if (consecutiveSuccesses >= 1) {
    return "UP";
  }

  return previousStatus;
}

export interface StateStoreOptions {
  initialStates?: MonitorState[];
  onStateChange?: (state: MonitorState) => void;
}

export class StateStore {
  private readonly states = new Map<string, MonitorState>();
  private readonly onStateChange?: (state: MonitorState) => void;

  constructor(options: StateStoreOptions = {}) {
    if (options.initialStates) {
      for (const state of options.initialStates) {
        this.states.set(state.targetId, state);
      }
    }
    this.onStateChange = options.onStateChange;
  }

  private saveState(state: MonitorState): void {
    this.states.set(state.targetId, state);
    this.onStateChange?.(state);
  }

  getState(targetId: string): MonitorState | undefined {
    return this.states.get(targetId);
  }

  getAllStates(): MonitorState[] {
    return [...this.states.values()];
  }

  pruneTargets(activeIds: ReadonlySet<string>): void {
    for (const targetId of this.states.keys()) {
      if (!activeIds.has(targetId)) {
        this.states.delete(targetId);
      }
    }
  }

  recordAlertSent(
    targetId: string,
    sentAt: Date,
    eventType?: AlertEventType,
    sslCondition?: SslCondition
  ): void {
    const state = this.states.get(targetId);
    if (!state) {
      return;
    }

    if (eventType === "CHECK_ERROR") {
      if (state.checkError === undefined) {
        return;
      }
      this.saveState({
        ...state,
        checkErrorAlerted: true,
        lastCheckErrorAlertAt: sentAt,
      });
      return;
    }

    if (eventType === "CHECK_RECOVERED") {
      this.saveState({
        ...state,
        checkErrorAlerted: false,
        checkErrorRecoveryPending: false,
        checkErrorRecoveredDurationMs: undefined,
      });
      return;
    }

    if (eventType === "SSL_ALERT") {
      const updatedMap: Record<string, Date> = { ...(state.sslAlertSentAtByCondition ?? {}) };
      if (sslCondition) {
        updatedMap[sslCondition] = sentAt;
      }
      this.saveState({
        ...state,
        activeSslCondition: sslCondition ?? state.activeSslCondition,
        sslAlertSentAtByCondition: updatedMap,
        lastAlertAt: sentAt,
      });
      return;
    }

    if (eventType === "SSL_RECOVERED") {
      this.saveState({
        ...state,
        activeSslCondition: undefined,
      });
      return;
    }

    if (eventType === "RECOVERED") {
      return;
    }

    this.saveState({ ...state, lastAlertAt: sentAt });
  }

  clearActiveSslCondition(targetId: string): void {
    const state = this.states.get(targetId);
    if (!state || state.activeSslCondition === undefined) {
      return;
    }
    this.saveState({ ...state, activeSslCondition: undefined });
  }

  restoreSslAlertMarkers(
    targetId: string,
    activeCondition: SslCondition | undefined,
    sentAtByCondition: Record<string, Date>
  ): void {
    const existing = this.states.get(targetId) ?? createInitialState(targetId);
    this.states.set(targetId, {
      ...existing,
      activeSslCondition: activeCondition ?? existing.activeSslCondition,
      sslAlertSentAtByCondition: {
        ...(existing.sslAlertSentAtByCondition ?? {}),
        ...sentAtByCondition,
      },
    });
  }

  clearCheckErrorRecoveryPending(targetId: string): void {
    const state = this.states.get(targetId);
    if (!state || !state.checkErrorRecoveryPending) {
      return;
    }
    this.saveState({
      ...state,
      checkErrorRecoveryPending: false,
      checkErrorRecoveredDurationMs: undefined,
    });
  }

  accumulateLogMatches(targetId: string, metadata: LogCheckMetadata, matchedAt: Date): void {
    if (metadata.matchCount <= 0) {
      return;
    }

    const state = this.states.get(targetId) ?? createInitialState(targetId);
    const existing = state.pendingLogSummary;

    const updatedSummary: PendingLogSummary = {
      totalMatches: (existing?.totalMatches ?? 0) + metadata.matchCount,
      patternCounts: mergeLogPatternCounts(existing?.patternCounts ?? {}, metadata),
      sampleLine: existing?.sampleLine ?? metadata.matchedLine,
      firstMatchedAt: existing?.firstMatchedAt ?? matchedAt,
      lastMatchedAt: matchedAt,
    };

    this.saveState({ ...state, pendingLogSummary: updatedSummary });
  }

  takePendingLogSummary(targetId: string): PendingLogSummary | undefined {
    const state = this.states.get(targetId);
    if (!state || !state.pendingLogSummary) {
      return undefined;
    }

    const summary = state.pendingLogSummary;
    this.saveState({ ...state, pendingLogSummary: undefined });
    return summary;
  }

  recordCheckResult(target: Target, result: CheckResult): StateTransition | undefined {
    const previous = this.states.get(target.id) ?? createInitialState(target.id);

    if (isCheckExecutionError(target, result)) {
      const next: MonitorState = {
        ...previous,
        lastCheckedAt: result.checkedAt,
        lastLatencyMs: result.durationMs,
        checkError: result.error ?? "monitoring check failed",
        checkErrorSince: previous.checkErrorSince ?? result.checkedAt,
        checkErrorRecoveryPending: false,
        checkErrorRecoveredDurationMs: undefined,
      };
      this.saveState(next);
      return undefined;
    }

    const recoveredFromAlertedCheckError = previous.checkError !== undefined && previous.checkErrorAlerted === true;
    const checkErrorRecoveredDurationMs =
      recoveredFromAlertedCheckError && previous.checkErrorSince
        ? Math.max(0, result.checkedAt.getTime() - previous.checkErrorSince.getTime())
        : undefined;

    const previousStatus = previous.status;

    const consecutiveSuccesses = result.success ? previous.consecutiveSuccesses + 1 : 0;
    const consecutiveFailures = result.success ? 0 : previous.consecutiveFailures + 1;

    const nextStatus = resolveNextStatus(previousStatus, consecutiveFailures, consecutiveSuccesses, target);

    const ongoingFirstFailureAt = previous.firstFailureAt ?? (result.success ? undefined : result.checkedAt);
    const shouldClearFailure = result.success && nextStatus === "UP";

    const next: MonitorState = {
      targetId: target.id,
      status: nextStatus,
      consecutiveFailures,
      consecutiveSuccesses,
      firstFailureAt: shouldClearFailure ? undefined : ongoingFirstFailureAt,
      lastCheckedAt: result.checkedAt,
      lastSuccessAt: result.success ? result.checkedAt : previous.lastSuccessAt,
      lastFailureAt: result.success ? previous.lastFailureAt : result.checkedAt,
      lastLatencyMs: result.durationMs,
      lastError: shouldClearFailure ? undefined : result.success ? previous.lastError : result.error,
      lastAlertAt: previous.lastAlertAt,
      lastMetadata: result.metadata,
      checkError: undefined,
      checkErrorSince: undefined,
      checkErrorAlerted: false,
      lastCheckErrorAlertAt: previous.lastCheckErrorAlertAt,
      checkErrorRecoveryPending: recoveredFromAlertedCheckError,
      checkErrorRecoveredDurationMs,
      pendingLogSummary: previous.pendingLogSummary,
      activeSslCondition: previous.activeSslCondition,
      sslAlertSentAtByCondition: previous.sslAlertSentAtByCondition,
    };

    this.saveState(next);

    if (nextStatus === previousStatus) {
      return undefined;
    }

    const transition: StateTransition = {
      targetId: target.id,
      previousStatus,
      newStatus: nextStatus,
      occurredAt: result.checkedAt,
    };

    if (previousStatus === "DOWN" && nextStatus === "UP" && previous.firstFailureAt) {
      transition.downtimeMs = Math.max(0, result.checkedAt.getTime() - previous.firstFailureAt.getTime());
    }

    return transition;
  }
}
