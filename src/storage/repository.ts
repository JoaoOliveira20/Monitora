import type { DatabaseSync } from "node:sqlite";

import type { LogReadState } from "../logs/log-monitor.js";
import type { PendingDelivery } from "../monitoring/alert-delivery.js";
import type { CpuSnapshot } from "../system/host-metrics.js";
import type {
  AlertEvent,
  AlertEventType,
  CheckResult,
  MonitorState,
  PendingLogSummary,
  TargetStatus,
} from "../types/index.js";

export interface CheckHistoryRecord {
  id: number;
  targetId: string;
  success: boolean;
  isCheckError: boolean;
  checkedAt: Date;
  durationMs: number;
  error?: string;
  metadata?: unknown;
}

export interface UptimeSummary {
  totalChecks: number;
  successfulChecks: number;
  uptimePercent: number | null;
  averageLatencyMs: number | null;
}

export interface DailyUptimeBucket {
  dayStartMs: number;
  totalChecks: number;
  successfulChecks: number;
}

export interface LatencyPoint {
  checkedAt: Date;
  durationMs: number;
  success: boolean;
}

export interface IncidentRecord {
  id: number;
  targetId: string;
  status: "open" | "resolved";
  startedAt: Date;
  resolvedAt?: Date;
  downtimeMs?: number;
  error?: string;
}

export interface TargetAlertMarker {
  markerKey: string;
  targetId: string;
  lastSentAt: Date;
  metadata?: unknown;
}

export interface PruneResult {
  deletedCheckHistory: number;
  deletedDeliveredKeys: number;
  deletedIncidents: number;
}

export const DEFAULT_HISTORY_RETENTION_DAYS = 35;
const MIN_INCIDENT_RETENTION_DAYS = 90;
const MS_PER_DAY = 86_400_000;

function toEpochMs(date: Date | undefined): number | null {
  return date ? date.getTime() : null;
}

function fromEpochMs(value: unknown): Date | undefined {
  return typeof value === "number" ? new Date(value) : undefined;
}

function safeJsonStringify(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  return JSON.stringify(value);
}

function safeJsonParse<T>(raw: unknown): T | undefined {
  if (typeof raw !== "string" || raw.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

interface SerializedPendingLogSummary {
  totalMatches: number;
  patternCounts: Record<string, number>;
  sampleLine?: string;
  firstMatchedAtMs: number;
  lastMatchedAtMs: number;
}

function serializePendingLogSummary(summary: PendingLogSummary | undefined): string | null {
  if (!summary) {
    return null;
  }
  const payload: SerializedPendingLogSummary = {
    totalMatches: summary.totalMatches,
    patternCounts: summary.patternCounts,
    sampleLine: summary.sampleLine,
    firstMatchedAtMs: summary.firstMatchedAt.getTime(),
    lastMatchedAtMs: summary.lastMatchedAt.getTime(),
  };
  return JSON.stringify(payload);
}

function deserializePendingLogSummary(raw: unknown): PendingLogSummary | undefined {
  const parsed = safeJsonParse<Partial<SerializedPendingLogSummary>>(raw);
  if (
    !parsed ||
    typeof parsed.totalMatches !== "number" ||
    typeof parsed.firstMatchedAtMs !== "number" ||
    typeof parsed.lastMatchedAtMs !== "number" ||
    !parsed.patternCounts ||
    typeof parsed.patternCounts !== "object"
  ) {
    return undefined;
  }
  return {
    totalMatches: parsed.totalMatches,
    patternCounts: parsed.patternCounts,
    sampleLine: typeof parsed.sampleLine === "string" ? parsed.sampleLine : undefined,
    firstMatchedAt: new Date(parsed.firstMatchedAtMs),
    lastMatchedAt: new Date(parsed.lastMatchedAtMs),
  };
}

function serializeAlertEvent(event: AlertEvent): string {
  return JSON.stringify({
    ...event,
    occurredAt: event.occurredAt.getTime(),
    metadata:
      event.type === "CHECK_ERROR"
        ? { ...event.metadata, since: event.metadata.since?.getTime() }
        : event.type === "LOG_MATCH"
          ? {
              ...event.metadata,
              suppressedSince: event.metadata.suppressedSince?.getTime(),
              suppressedUntil: event.metadata.suppressedUntil?.getTime(),
            }
          : event.metadata,
  });
}

function deserializeAlertEvent(raw: string): AlertEvent | undefined {
  const parsed = safeJsonParse<Record<string, unknown>>(raw);
  if (!parsed || typeof parsed.type !== "string" || typeof parsed.occurredAt !== "number") {
    return undefined;
  }

  const base = {
    targetId: String(parsed.targetId),
    targetName: String(parsed.targetName),
    occurredAt: new Date(parsed.occurredAt),
    message: String(parsed.message),
  };

  const rawMeta = (parsed.metadata ?? {}) as Record<string, unknown>;

  switch (parsed.type) {
    case "DOWN":
      return {
        ...base,
        type: "DOWN",
        metadata: {
          consecutiveFailures: Number(rawMeta.consecutiveFailures ?? 0),
          lastError: typeof rawMeta.lastError === "string" ? rawMeta.lastError : undefined,
        },
      };
    case "RECOVERED":
      return {
        ...base,
        type: "RECOVERED",
        metadata: {
          downtimeMs: typeof rawMeta.downtimeMs === "number" ? rawMeta.downtimeMs : undefined,
        },
      };
    case "LOG_MATCH":
      return {
        ...base,
        type: "LOG_MATCH",
        metadata: {
          matchedPattern: typeof rawMeta.matchedPattern === "string" ? rawMeta.matchedPattern : undefined,
          matchedLine: typeof rawMeta.matchedLine === "string" ? rawMeta.matchedLine : undefined,
          matchCount: Number(rawMeta.matchCount ?? 0),
          patternCounts:
            rawMeta.patternCounts && typeof rawMeta.patternCounts === "object"
              ? (rawMeta.patternCounts as Record<string, number>)
              : undefined,
          isCooldownSummary: typeof rawMeta.isCooldownSummary === "boolean" ? rawMeta.isCooldownSummary : undefined,
          suppressedSince: fromEpochMs(rawMeta.suppressedSince),
          suppressedUntil: fromEpochMs(rawMeta.suppressedUntil),
        },
      };
    case "HOST_THRESHOLD":
      return {
        ...base,
        type: "HOST_THRESHOLD",
        metadata: {
          cpuPercent: typeof rawMeta.cpuPercent === "number" ? rawMeta.cpuPercent : undefined,
          memoryPercent: typeof rawMeta.memoryPercent === "number" ? rawMeta.memoryPercent : undefined,
          diskPercent: typeof rawMeta.diskPercent === "number" ? rawMeta.diskPercent : undefined,
        },
      };
    case "CHECK_ERROR":
      return {
        ...base,
        type: "CHECK_ERROR",
        metadata: {
          error: String(rawMeta.error ?? "monitoring check failed"),
          since: fromEpochMs(rawMeta.since),
        },
      };
    case "CHECK_RECOVERED":
      return {
        ...base,
        type: "CHECK_RECOVERED",
        metadata: {
          durationMs: typeof rawMeta.durationMs === "number" ? rawMeta.durationMs : undefined,
        },
      };
    case "SSL_ALERT":
      return {
        ...base,
        type: "SSL_ALERT",
        metadata: {
          condition: String(rawMeta.condition ?? "invalid") as "valid" | "expiring_soon" | "expired" | "invalid" | "check_error",
          validFrom: typeof rawMeta.validFrom === "string" ? rawMeta.validFrom : undefined,
          validTo: typeof rawMeta.validTo === "string" ? rawMeta.validTo : undefined,
          daysRemaining: typeof rawMeta.daysRemaining === "number" ? rawMeta.daysRemaining : undefined,
          subject: typeof rawMeta.subject === "string" ? rawMeta.subject : undefined,
          issuer: typeof rawMeta.issuer === "string" ? rawMeta.issuer : undefined,
          authorized: typeof rawMeta.authorized === "boolean" ? rawMeta.authorized : undefined,
          authorizationError: typeof rawMeta.authorizationError === "string" ? rawMeta.authorizationError : undefined,
        },
      };
    case "SSL_RECOVERED":
      return {
        ...base,
        type: "SSL_RECOVERED",
        metadata: {
          validTo: typeof rawMeta.validTo === "string" ? rawMeta.validTo : undefined,
          daysRemaining: typeof rawMeta.daysRemaining === "number" ? rawMeta.daysRemaining : undefined,
          previousCondition:
            typeof rawMeta.previousCondition === "string"
              ? (rawMeta.previousCondition as "valid" | "expiring_soon" | "expired" | "invalid" | "check_error")
              : undefined,
        },
      };
    default:
      return undefined;
  }
}

export class PersistenceRepository {
  constructor(private readonly db: DatabaseSync) {}

  saveTargetState(state: MonitorState, now: Date = new Date()): void {
    this.db
      .prepare(
        `INSERT INTO target_states (
          target_id, status, consecutive_failures, consecutive_successes,
          first_failure_at, last_checked_at, last_success_at, last_failure_at,
          last_latency_ms, last_error, last_alert_at, last_metadata_json,
          check_error, check_error_since, check_error_alerted,
          last_check_error_alert_at, check_error_recovery_pending,
          check_error_recovered_duration_ms, pending_log_summary_json,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(target_id) DO UPDATE SET
          status = excluded.status,
          consecutive_failures = excluded.consecutive_failures,
          consecutive_successes = excluded.consecutive_successes,
          first_failure_at = excluded.first_failure_at,
          last_checked_at = excluded.last_checked_at,
          last_success_at = excluded.last_success_at,
          last_failure_at = excluded.last_failure_at,
          last_latency_ms = excluded.last_latency_ms,
          last_error = excluded.last_error,
          last_alert_at = excluded.last_alert_at,
          last_metadata_json = excluded.last_metadata_json,
          check_error = excluded.check_error,
          check_error_since = excluded.check_error_since,
          check_error_alerted = excluded.check_error_alerted,
          last_check_error_alert_at = excluded.last_check_error_alert_at,
          check_error_recovery_pending = excluded.check_error_recovery_pending,
          check_error_recovered_duration_ms = excluded.check_error_recovered_duration_ms,
          pending_log_summary_json = excluded.pending_log_summary_json,
          updated_at = excluded.updated_at`
      )
      .run(
        state.targetId,
        state.status,
        state.consecutiveFailures,
        state.consecutiveSuccesses,
        toEpochMs(state.firstFailureAt),
        toEpochMs(state.lastCheckedAt),
        toEpochMs(state.lastSuccessAt),
        toEpochMs(state.lastFailureAt),
        state.lastLatencyMs ?? null,
        state.lastError ?? null,
        toEpochMs(state.lastAlertAt),
        safeJsonStringify(state.lastMetadata),
        state.checkError ?? null,
        toEpochMs(state.checkErrorSince),
        state.checkErrorAlerted ? 1 : 0,
        toEpochMs(state.lastCheckErrorAlertAt),
        state.checkErrorRecoveryPending ? 1 : 0,
        state.checkErrorRecoveredDurationMs ?? null,
        serializePendingLogSummary(state.pendingLogSummary),
        now.getTime()
      );
  }

  loadAllTargetStates(): MonitorState[] {
    const rows = this.db.prepare("SELECT * FROM target_states").all() as Record<string, unknown>[];

    return rows.map((row) => ({
      targetId: String(row.target_id),
      status: String(row.status) as TargetStatus,
      consecutiveFailures: Number(row.consecutive_failures ?? 0),
      consecutiveSuccesses: Number(row.consecutive_successes ?? 0),
      firstFailureAt: fromEpochMs(row.first_failure_at),
      lastCheckedAt: fromEpochMs(row.last_checked_at),
      lastSuccessAt: fromEpochMs(row.last_success_at),
      lastFailureAt: fromEpochMs(row.last_failure_at),
      lastLatencyMs: typeof row.last_latency_ms === "number" ? row.last_latency_ms : undefined,
      lastError: typeof row.last_error === "string" ? row.last_error : undefined,
      lastAlertAt: fromEpochMs(row.last_alert_at),
      lastMetadata: safeJsonParse<unknown>(row.last_metadata_json),
      checkError: typeof row.check_error === "string" ? row.check_error : undefined,
      checkErrorSince: fromEpochMs(row.check_error_since),
      checkErrorAlerted: row.check_error_alerted === 1,
      lastCheckErrorAlertAt: fromEpochMs(row.last_check_error_alert_at),
      checkErrorRecoveryPending: row.check_error_recovery_pending === 1,
      checkErrorRecoveredDurationMs:
        typeof row.check_error_recovered_duration_ms === "number" ? row.check_error_recovered_duration_ms : undefined,
      pendingLogSummary: deserializePendingLogSummary(row.pending_log_summary_json),
    }));
  }

  recordCheckHistory(result: CheckResult, isCheckError: boolean = Boolean(result.isCheckError)): void {
    this.db
      .prepare(
        `INSERT INTO check_history (target_id, success, is_check_error, checked_at, duration_ms, error, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        result.targetId,
        result.success ? 1 : 0,
        isCheckError ? 1 : 0,
        result.checkedAt.getTime(),
        result.durationMs,
        result.error ?? null,
        safeJsonStringify(result.metadata)
      );
  }

  ping(): boolean {
    try {
      const row = this.db.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  getCheckHistory(targetId: string, since: Date, limit: number = 500): CheckHistoryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, target_id, success, is_check_error, checked_at, duration_ms, error, metadata_json
         FROM check_history
         WHERE target_id = ? AND checked_at >= ?
         ORDER BY checked_at DESC
         LIMIT ?`
      )
      .all(targetId, since.getTime(), limit) as Record<string, unknown>[];

    return rows
      .map((row) => ({
        id: Number(row.id),
        targetId: String(row.target_id),
        success: row.success === 1,
        isCheckError: row.is_check_error === 1,
        checkedAt: new Date(Number(row.checked_at)),
        durationMs: Number(row.duration_ms),
        error: typeof row.error === "string" ? row.error : undefined,
        metadata: safeJsonParse<unknown>(row.metadata_json),
      }))
      .reverse();
  }

  getUptimeSummary(targetId: string, since: Date): UptimeSummary {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_checks,
           COALESCE(SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END), 0) AS successful_checks,
           AVG(CASE WHEN is_check_error = 0 THEN duration_ms ELSE NULL END) AS avg_latency_ms
         FROM check_history
         WHERE target_id = ? AND checked_at >= ? AND is_check_error = 0`
      )
      .get(targetId, since.getTime()) as Record<string, unknown> | undefined;

    const totalChecks = Number(row?.total_checks ?? 0);
    const successfulChecks = Number(row?.successful_checks ?? 0);
    const uptimePercent = totalChecks > 0 ? Number(((successfulChecks / totalChecks) * 100).toFixed(2)) : null;
    const averageLatencyMs =
      typeof row?.avg_latency_ms === "number" ? Math.round(row.avg_latency_ms) : null;

    return { totalChecks, successfulChecks, uptimePercent, averageLatencyMs };
  }

  getMultiWindowUptimeSummary(
    targetId: string,
    since24h: Date,
    since7d: Date,
    since30d: Date
  ): { last24h: number | null; last7d: number | null; last30d: number | null } {
    const row = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN checked_at >= ? THEN 1 ELSE 0 END) AS total_24h,
           SUM(CASE WHEN checked_at >= ? AND success = 1 THEN 1 ELSE 0 END) AS ok_24h,
           SUM(CASE WHEN checked_at >= ? THEN 1 ELSE 0 END) AS total_7d,
           SUM(CASE WHEN checked_at >= ? AND success = 1 THEN 1 ELSE 0 END) AS ok_7d,
           COUNT(*) AS total_30d,
           SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS ok_30d
         FROM check_history
         WHERE target_id = ? AND checked_at >= ? AND is_check_error = 0`
      )
      .get(
        since24h.getTime(),
        since24h.getTime(),
        since7d.getTime(),
        since7d.getTime(),
        targetId,
        since30d.getTime()
      ) as Record<string, unknown> | undefined;

    const toPct = (okVal: unknown, totalVal: unknown): number | null => {
      const total = Number(totalVal ?? 0);
      if (total <= 0) {
        return null;
      }
      const ok = Number(okVal ?? 0);
      return Number(((ok / total) * 100).toFixed(2));
    };

    return {
      last24h: toPct(row?.ok_24h, row?.total_24h),
      last7d: toPct(row?.ok_7d, row?.total_7d),
      last30d: toPct(row?.ok_30d, row?.total_30d),
    };
  }

  getDailyUptimeBuckets(targetId: string, days: number = 30, now: Date = new Date()): DailyUptimeBucket[] {
    const safeDays = Math.max(1, Math.min(90, Math.floor(days)));
    const todayUtcStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const startMs = todayUtcStartMs - (safeDays - 1) * MS_PER_DAY;
    const endExclusiveMs = todayUtcStartMs + MS_PER_DAY;

    const rows = this.db
      .prepare(
        `SELECT
           CAST((checked_at / 86400000) AS INTEGER) * 86400000 AS day_start_ms,
           COUNT(*) AS total_checks,
           COALESCE(SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END), 0) AS successful_checks
         FROM check_history
         WHERE target_id = ? AND checked_at >= ? AND checked_at < ? AND is_check_error = 0
         GROUP BY day_start_ms
         ORDER BY day_start_ms ASC`
      )
      .all(targetId, startMs, endExclusiveMs) as Record<string, unknown>[];

    const byDay = new Map<number, { totalChecks: number; successfulChecks: number }>();
    for (const row of rows) {
      byDay.set(Number(row.day_start_ms), {
        totalChecks: Number(row.total_checks ?? 0),
        successfulChecks: Number(row.successful_checks ?? 0),
      });
    }

    const buckets: DailyUptimeBucket[] = [];
    for (let index = 0; index < safeDays; index++) {
      const dayStartMs = startMs + index * MS_PER_DAY;
      const stats = byDay.get(dayStartMs);
      buckets.push({
        dayStartMs,
        totalChecks: stats?.totalChecks ?? 0,
        successfulChecks: stats?.successfulChecks ?? 0,
      });
    }

    return buckets;
  }

  getLatencySeries(targetId: string, since: Date, maxPoints: number = 120, now: Date = new Date()): LatencyPoint[] {
    const safeMax = Math.max(1, Math.min(500, Math.floor(maxPoints)));
    const sinceMs = since.getTime();
    const nowMs = Math.max(sinceMs + 1, now.getTime());

    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM check_history
         WHERE target_id = ? AND checked_at >= ? AND checked_at <= ? AND is_check_error = 0`
      )
      .get(targetId, sinceMs, nowMs) as { total?: number } | undefined;

    const total = Number(countRow?.total ?? 0);
    if (total === 0) {
      return [];
    }

    if (total <= safeMax) {
      const rows = this.db
        .prepare(
          `SELECT checked_at, duration_ms, success
           FROM check_history
           WHERE target_id = ? AND checked_at >= ? AND checked_at <= ? AND is_check_error = 0
           ORDER BY checked_at ASC`
        )
        .all(targetId, sinceMs, nowMs) as Record<string, unknown>[];

      return rows.map((row) => ({
        checkedAt: new Date(Number(row.checked_at)),
        durationMs: Number(row.duration_ms),
        success: row.success === 1,
      }));
    }

    const bucketWidthMs = Math.max(1, Math.ceil((nowMs - sinceMs) / safeMax));
    const rows = this.db
      .prepare(
        `SELECT
           MIN(? - 1, CAST(((checked_at - ?) / ?) AS INTEGER)) AS bucket_index,
           CAST(AVG(checked_at) AS INTEGER) AS avg_checked_at,
           CAST(ROUND(AVG(duration_ms)) AS INTEGER) AS avg_duration_ms,
           MIN(success) AS all_success
         FROM check_history
         WHERE target_id = ? AND checked_at >= ? AND checked_at <= ? AND is_check_error = 0
         GROUP BY bucket_index
         ORDER BY bucket_index ASC
         LIMIT ?`
      )
      .all(safeMax, sinceMs, bucketWidthMs, targetId, sinceMs, nowMs, safeMax) as Record<string, unknown>[];

    return rows.map((row) => ({
      checkedAt: new Date(Number(row.avg_checked_at)),
      durationMs: Number(row.avg_duration_ms),
      success: row.all_success === 1,
    }));
  }

  openIncident(targetId: string, startedAt: Date, error?: string): void {
    const existingOpen = this.db
      .prepare("SELECT id FROM incidents WHERE target_id = ? AND status = 'open' LIMIT 1")
      .get(targetId) as { id?: number } | undefined;

    if (existingOpen?.id !== undefined) {
      return;
    }

    this.db
      .prepare("INSERT INTO incidents (target_id, status, started_at, error) VALUES (?, 'open', ?, ?)")
      .run(targetId, startedAt.getTime(), error ?? null);
  }

  resolveIncident(targetId: string, resolvedAt: Date, downtimeMs?: number): void {
    const openIncident = this.db
      .prepare("SELECT id, started_at FROM incidents WHERE target_id = ? AND status = 'open' ORDER BY started_at DESC LIMIT 1")
      .get(targetId) as { id?: number; started_at?: number } | undefined;

    if (openIncident?.id === undefined) {
      return;
    }

    const computedDowntime =
      downtimeMs ??
      (typeof openIncident.started_at === "number"
        ? Math.max(0, resolvedAt.getTime() - openIncident.started_at)
        : null);

    this.db
      .prepare("UPDATE incidents SET status = 'resolved', resolved_at = ?, downtime_ms = ? WHERE id = ?")
      .run(resolvedAt.getTime(), computedDowntime, openIncident.id);
  }

  getRecentIncidentsForTargets(targetIds: string[], limit: number = 50): IncidentRecord[] {
    if (targetIds.length === 0) {
      return [];
    }
    const placeholders = targetIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, target_id, status, started_at, resolved_at, downtime_ms, error
         FROM incidents
         WHERE target_id IN (${placeholders})
         ORDER BY started_at DESC
         LIMIT ?`
      )
      .all(...targetIds, limit) as Record<string, unknown>[];

    return rows.map((row) => ({
      id: Number(row.id),
      targetId: String(row.target_id),
      status: row.status === "open" ? "open" : "resolved",
      startedAt: new Date(Number(row.started_at)),
      resolvedAt: fromEpochMs(row.resolved_at),
      downtimeMs: typeof row.downtime_ms === "number" ? row.downtime_ms : undefined,
      error: typeof row.error === "string" ? row.error : undefined,
    }));
  }

  getRecentIncidents(limit: number = 50, targetId?: string): IncidentRecord[] {
    const rows = (
      targetId
        ? this.db
            .prepare(
              `SELECT id, target_id, status, started_at, resolved_at, downtime_ms, error
               FROM incidents
               WHERE target_id = ?
               ORDER BY started_at DESC
               LIMIT ?`
            )
            .all(targetId, limit)
        : this.db
            .prepare(
              `SELECT id, target_id, status, started_at, resolved_at, downtime_ms, error
               FROM incidents
               ORDER BY started_at DESC
               LIMIT ?`
            )
            .all(limit)
    ) as Record<string, unknown>[];

    return rows.map((row) => ({
      id: Number(row.id),
      targetId: String(row.target_id),
      status: row.status === "open" ? "open" : "resolved",
      startedAt: new Date(Number(row.started_at)),
      resolvedAt: fromEpochMs(row.resolved_at),
      downtimeMs: typeof row.downtime_ms === "number" ? row.downtime_ms : undefined,
      error: typeof row.error === "string" ? row.error : undefined,
    }));
  }

  saveLogReadState(targetId: string, readState: LogReadState, now: Date = new Date()): void {
    this.db
      .prepare(
        `INSERT INTO log_read_states (target_id, offset, inode, tail_bytes_hex, tail_length, was_missing, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(target_id) DO UPDATE SET
           offset = excluded.offset,
           inode = excluded.inode,
           tail_bytes_hex = excluded.tail_bytes_hex,
           tail_length = excluded.tail_length,
           was_missing = excluded.was_missing,
           updated_at = excluded.updated_at`
      )
      .run(
        targetId,
        readState.offset,
        readState.inode,
        readState.tailBytesHex,
        readState.tailLength,
        readState.wasMissing ? 1 : 0,
        now.getTime()
      );
  }

  loadAllLogReadStates(): Map<string, LogReadState> {
    const rows = this.db
      .prepare(
        "SELECT target_id, offset, CAST(inode AS TEXT) AS inode_text, tail_bytes_hex, tail_length, was_missing FROM log_read_states"
      )
      .all() as Record<string, unknown>[];
    const map = new Map<string, LogReadState>();

    for (const row of rows) {
      map.set(String(row.target_id), {
        offset: Number(row.offset),
        inode: String(row.inode_text),
        tailBytesHex: String(row.tail_bytes_hex),
        tailLength: Number(row.tail_length),
        wasMissing: row.was_missing === 1 ? true : undefined,
      });
    }

    return map;
  }

  saveCpuSnapshot(targetId: string, snapshot: CpuSnapshot, now: Date = new Date()): void {
    this.db
      .prepare(
        `INSERT INTO host_cpu_baselines (target_id, total_seconds, idle_seconds, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(target_id) DO UPDATE SET
           total_seconds = excluded.total_seconds,
           idle_seconds = excluded.idle_seconds,
           updated_at = excluded.updated_at`
      )
      .run(targetId, snapshot.totalSeconds, snapshot.idleSeconds, now.getTime());
  }

  loadAllCpuSnapshots(): Map<string, CpuSnapshot> {
    const rows = this.db.prepare("SELECT * FROM host_cpu_baselines").all() as Record<string, unknown>[];
    const map = new Map<string, CpuSnapshot>();

    for (const row of rows) {
      map.set(String(row.target_id), {
        totalSeconds: Number(row.total_seconds),
        idleSeconds: Number(row.idle_seconds),
      });
    }

    return map;
  }

  savePendingDelivery(lockKey: string, delivery: PendingDelivery, now: Date = new Date()): void {
    this.db
      .prepare(
        `INSERT INTO pending_alert_deliveries (
           lock_key, dedup_key, target_id, channel_name, event_type, event_json, attempts, next_retry_at, last_error, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(lock_key) DO UPDATE SET
           dedup_key = excluded.dedup_key,
           target_id = excluded.target_id,
           channel_name = excluded.channel_name,
           event_type = excluded.event_type,
           event_json = excluded.event_json,
           attempts = excluded.attempts,
           next_retry_at = excluded.next_retry_at,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`
      )
      .run(
        lockKey,
        delivery.dedupKey,
        delivery.targetId,
        delivery.channelName ?? null,
        delivery.event.type,
        serializeAlertEvent(delivery.event),
        delivery.attempts,
        delivery.nextRetryAt.getTime(),
        delivery.lastError ?? null,
        now.getTime()
      );
  }

  deletePendingDelivery(lockKey: string): void {
    this.db.prepare("DELETE FROM pending_alert_deliveries WHERE lock_key = ?").run(lockKey);
  }

  loadPendingDeliveries(): PendingDelivery[] {
    const rows = this.db.prepare("SELECT * FROM pending_alert_deliveries").all() as Record<string, unknown>[];
    const deliveries: PendingDelivery[] = [];

    for (const row of rows) {
      const event = deserializeAlertEvent(String(row.event_json));
      if (!event) {
        continue;
      }
      deliveries.push({
        dedupKey: String(row.dedup_key),
        targetId: String(row.target_id),
        channelName: typeof row.channel_name === "string" ? row.channel_name : undefined,
        event,
        attempts: Number(row.attempts),
        nextRetryAt: new Date(Number(row.next_retry_at)),
        lastError: typeof row.last_error === "string" ? row.last_error : undefined,
      });
    }

    return deliveries;
  }

  saveDeliveredAlertKey(dedupKey: string, targetId: string, eventType: AlertEventType, deliveredAt: Date): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO delivered_alert_keys (dedup_key, target_id, event_type, delivered_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(dedupKey, targetId, eventType, deliveredAt.getTime());
  }

  loadDeliveredAlertKeys(limit: number = 500): string[] {
    const rows = this.db
      .prepare("SELECT dedup_key FROM delivered_alert_keys ORDER BY delivered_at DESC LIMIT ?")
      .all(limit) as { dedup_key?: string }[];

    return rows
      .map((row) => row.dedup_key)
      .filter((key): key is string => typeof key === "string")
      .reverse();
  }

  saveAlertMarker(markerKey: string, targetId: string, lastSentAt: Date, metadata?: unknown): void {
    this.db
      .prepare(
        `INSERT INTO target_alert_markers (marker_key, target_id, last_sent_at, metadata_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(marker_key) DO UPDATE SET
           target_id = excluded.target_id,
           last_sent_at = excluded.last_sent_at,
           metadata_json = excluded.metadata_json`
      )
      .run(markerKey, targetId, lastSentAt.getTime(), safeJsonStringify(metadata));
  }

  getAlertMarker(markerKey: string): TargetAlertMarker | undefined {
    const row = this.db
      .prepare("SELECT * FROM target_alert_markers WHERE marker_key = ?")
      .get(markerKey) as Record<string, unknown> | undefined;

    if (!row) {
      return undefined;
    }

    return {
      markerKey: String(row.marker_key),
      targetId: String(row.target_id),
      lastSentAt: new Date(Number(row.last_sent_at)),
      metadata: safeJsonParse<unknown>(row.metadata_json),
    };
  }

  loadAllAlertMarkers(): TargetAlertMarker[] {
    const rows = this.db.prepare("SELECT * FROM target_alert_markers").all() as Record<string, unknown>[];
    return rows.map((row) => ({
      markerKey: String(row.marker_key),
      targetId: String(row.target_id),
      lastSentAt: new Date(Number(row.last_sent_at)),
      metadata: safeJsonParse<unknown>(row.metadata_json),
    }));
  }

  deleteAlertMarker(markerKey: string): void {
    this.db.prepare("DELETE FROM target_alert_markers WHERE marker_key = ?").run(markerKey);
  }

  savePausedTarget(targetId: string, paused: boolean, pausedAt?: Date, pausedBy?: string): void {
    this.db
      .prepare(
        `INSERT INTO target_states (target_id, status, paused, paused_at, paused_by, updated_at)
         VALUES (?, 'UNKNOWN', ?, ?, ?, ?)
         ON CONFLICT(target_id) DO UPDATE SET
           paused = excluded.paused,
           paused_at = excluded.paused_at,
           paused_by = excluded.paused_by,
           updated_at = excluded.updated_at`
      )
      .run(targetId, paused ? 1 : 0, toEpochMs(pausedAt), pausedBy ?? null, Date.now());
  }

  clearAllPausedTargets(): void {
    this.db.prepare("UPDATE target_states SET paused = 0, paused_at = NULL, paused_by = NULL WHERE paused = 1").run();
  }

  saveGlobalPause(paused: boolean, actorUserId?: string, now: Date = new Date()): void {
    if (paused) {
      this.saveAlertMarker("system:global_pause", "__system__", now, { pausedBy: actorUserId });
    } else {
      this.deleteAlertMarker("system:global_pause");
    }
  }

  loadGlobalPause(): boolean {
    return this.getAlertMarker("system:global_pause") !== undefined;
  }

  loadPausedTargetIds(): Set<string> {
    const rows = this.db
      .prepare("SELECT target_id FROM target_states WHERE paused = 1")
      .all() as { target_id?: string }[];
    const ids = new Set<string>();
    for (const row of rows) {
      if (typeof row.target_id === "string") {
        ids.add(row.target_id);
      }
    }
    return ids;
  }

  pruneExpiredRecords(now: Date = new Date(), retentionDays: number = DEFAULT_HISTORY_RETENTION_DAYS): PruneResult {
    const safeDays = Math.max(1, Math.floor(retentionDays));
    const historyCutoffMs = now.getTime() - safeDays * MS_PER_DAY;
    const incidentCutoffMs = now.getTime() - Math.max(safeDays, MIN_INCIDENT_RETENTION_DAYS) * MS_PER_DAY;

    let deletedCheckHistory = 0;
    let deletedDeliveredKeys = 0;
    let deletedIncidents = 0;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const historyResult = this.db.prepare("DELETE FROM check_history WHERE checked_at < ?").run(historyCutoffMs);
      deletedCheckHistory = Number(historyResult.changes);

      const deliveredResult = this.db
        .prepare("DELETE FROM delivered_alert_keys WHERE delivered_at < ?")
        .run(historyCutoffMs);
      deletedDeliveredKeys = Number(deliveredResult.changes);

      const incidentsResult = this.db
        .prepare("DELETE FROM incidents WHERE status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at < ?")
        .run(incidentCutoffMs);
      deletedIncidents = Number(incidentsResult.changes);

      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
      }
      throw error;
    }

    return { deletedCheckHistory, deletedDeliveredKeys, deletedIncidents };
  }
}
