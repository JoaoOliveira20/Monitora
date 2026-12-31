import type { Target } from "../config/schema.js";
import type { StateStore } from "../monitoring/state-store.js";
import type { DailyUptimeBucket, IncidentRecord, PersistenceRepository } from "../storage/repository.js";
import type { MonitorState, SslCheckMetadata } from "../types/index.js";

export type PublicOverallStatus = "operational" | "degraded" | "outage" | "unknown";
export type PublicServiceStatus = "operational" | "degraded" | "outage" | "unknown";
export type PublicServiceCategory = "web" | "system" | "log" | "certificate";
export type PublicBucketStatus = "operational" | "degraded" | "outage" | "nodata";

export interface PublicUptimeBar {
  date: string;
  status: PublicBucketStatus;
  uptimePercent: number | null;
  totalChecks: number;
}

export interface PublicServiceSummary {
  id: string;
  name: string;
  category: PublicServiceCategory;
  status: PublicServiceStatus;
  lastCheckedAt: string | null;
  lastLatencyMs: number | null;
  uptime: {
    last24h: number | null;
    last7d: number | null;
    last30d: number | null;
  };
  uptimeBars: PublicUptimeBar[];
}

export interface PublicIncident {
  id: number;
  targetId: string;
  targetName: string;
  status: "ongoing" | "resolved";
  summary: string;
  startedAt: string;
  resolvedAt: string | null;
  downtimeMs: number | null;
}

export interface PublicStatusPayload {
  monitorName: string;
  generatedAt: string;
  overallStatus: PublicOverallStatus;
  summary: {
    totalServices: number;
    operationalServices: number;
    degradedServices: number;
    outageServices: number;
    uptime24h: number | null;
    uptime7d: number | null;
    uptime30d: number | null;
    averageLatencyMs: number | null;
  };
  services: PublicServiceSummary[];
  incidents: PublicIncident[];
}

export interface PublicLatencyPayload {
  targetId: string;
  targetName: string;
  windowHours: number;
  points: Array<{
    timestamp: string;
    latencyMs: number;
    ok: boolean;
  }>;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export function isTargetPublic(target: Target): boolean {
  if (!target.enabled) {
    return false;
  }
  if (target.public !== undefined) {
    return target.public;
  }
  return (target.type === "http" || target.type === "ssl") && target.urlEnv === undefined;
}

function mapCategory(target: Target): PublicServiceCategory {
  switch (target.type) {
    case "http":
      return "web";
    case "host":
      return "system";
    case "log":
      return "log";
    case "ssl":
      return "certificate";
  }
}

function mapServiceStatus(target: Target, state: MonitorState | undefined): PublicServiceStatus {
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

function resolveOverallStatus(services: PublicServiceSummary[]): PublicOverallStatus {
  if (services.length === 0) {
    return "unknown";
  }

  const known = services.filter((service) => service.status !== "unknown");
  if (known.length === 0) {
    return "unknown";
  }

  const outages = known.filter((service) => service.status === "outage").length;
  const degraded = known.filter((service) => service.status === "degraded").length;

  if (outages === known.length) {
    return "outage";
  }
  if (outages > 0 || degraded > 0) {
    return "degraded";
  }
  return "operational";
}

function mapBucketStatus(bucket: DailyUptimeBucket): PublicUptimeBar {
  const date = new Date(bucket.dayStartMs).toISOString().slice(0, 10);
  if (bucket.totalChecks === 0) {
    return { date, status: "nodata", uptimePercent: null, totalChecks: 0 };
  }

  const uptimePercent = Number(((bucket.successfulChecks / bucket.totalChecks) * 100).toFixed(2));
  let status: PublicBucketStatus = "operational";
  if (uptimePercent < 95) {
    status = "outage";
  } else if (uptimePercent < 100) {
    status = "degraded";
  }

  return { date, status, uptimePercent, totalChecks: bucket.totalChecks };
}

function sanitizeIncidentSummary(target: Target, incident: IncidentRecord): string {
  if (target.type === "host") {
    return incident.status === "open"
      ? "Resource threshold exceeded on monitored service"
      : "Resource utilization returned to normal levels";
  }
  if (target.type === "ssl") {
    return incident.status === "open"
      ? "SSL certificate attention required"
      : "SSL certificate issue resolved";
  }
  return incident.status === "open"
    ? "Service disruption detected"
    : "Service disruption resolved";
}

function averageNullable(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value !== null);
  if (present.length === 0) {
    return null;
  }
  const sum = present.reduce((accumulator, value) => accumulator + value, 0);
  return Number((sum / present.length).toFixed(2));
}

export function buildPublicStatusPayload(
  monitorName: string,
  targets: Target[],
  stateStore: StateStore,
  repository: PersistenceRepository,
  now: Date = new Date()
): PublicStatusPayload {
  const publicTargets = targets.filter(isTargetPublic);
  const publicTargetMap = new Map(publicTargets.map((target) => [target.id, target]));

  const since24h = new Date(now.getTime() - 24 * HOUR_MS);
  const since7d = new Date(now.getTime() - 7 * DAY_MS);
  const since30d = new Date(now.getTime() - 30 * DAY_MS);

  const services: PublicServiceSummary[] = publicTargets.map((target) => {
    const state = stateStore.getState(target.id);
    const uptime24h = repository.getUptimeSummary(target.id, since24h);
    const uptime7d = repository.getUptimeSummary(target.id, since7d);
    const uptime30d = repository.getUptimeSummary(target.id, since30d);
    const dailyBuckets = repository.getDailyUptimeBuckets(target.id, 30, now);

    return {
      id: target.id,
      name: target.name,
      category: mapCategory(target),
      status: mapServiceStatus(target, state),
      lastCheckedAt: state?.lastCheckedAt ? state.lastCheckedAt.toISOString() : null,
      lastLatencyMs: state?.lastLatencyMs ?? null,
      uptime: {
        last24h: uptime24h.uptimePercent,
        last7d: uptime7d.uptimePercent,
        last30d: uptime30d.uptimePercent,
      },
      uptimeBars: dailyBuckets.map(mapBucketStatus),
    };
  });

  const incidents = buildPublicIncidents(publicTargetMap, repository, 25);

  const latencies = services.map((service) => service.lastLatencyMs);
  const averageLatency = averageNullable(latencies);

  return {
    monitorName,
    generatedAt: now.toISOString(),
    overallStatus: resolveOverallStatus(services),
    summary: {
      totalServices: services.length,
      operationalServices: services.filter((service) => service.status === "operational").length,
      degradedServices: services.filter((service) => service.status === "degraded").length,
      outageServices: services.filter((service) => service.status === "outage").length,
      uptime24h: averageNullable(services.map((service) => service.uptime.last24h)),
      uptime7d: averageNullable(services.map((service) => service.uptime.last7d)),
      uptime30d: averageNullable(services.map((service) => service.uptime.last30d)),
      averageLatencyMs: averageLatency !== null ? Math.round(averageLatency) : null,
    },
    services,
    incidents,
  };
}

export function buildPublicIncidents(
  publicTargetsById: Map<string, Target>,
  repository: PersistenceRepository,
  limit: number = 25
): PublicIncident[] {
  if (publicTargetsById.size === 0) {
    return [];
  }

  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const rawIncidents = repository.getRecentIncidentsForTargets([...publicTargetsById.keys()], safeLimit);

  return rawIncidents.map((incident) => {
    const target = publicTargetsById.get(incident.targetId);
    return {
      id: incident.id,
      targetId: incident.targetId,
      targetName: target?.name ?? incident.targetId,
      status: incident.status === "open" ? "ongoing" : "resolved",
      summary: target ? sanitizeIncidentSummary(target, incident) : "Service disruption recorded",
      startedAt: incident.startedAt.toISOString(),
      resolvedAt: incident.resolvedAt ? incident.resolvedAt.toISOString() : null,
      downtimeMs: incident.downtimeMs ?? null,
    };
  });
}

export function buildPublicLatencyPayload(
  target: Target,
  repository: PersistenceRepository,
  windowHours: number,
  now: Date = new Date()
): PublicLatencyPayload {
  const safeHours = Math.max(1, Math.min(720, Math.floor(windowHours)));
  const since = new Date(now.getTime() - safeHours * HOUR_MS);
  const points = repository.getLatencySeries(target.id, since, 120, now);

  return {
    targetId: target.id,
    targetName: target.name,
    windowHours: safeHours,
    points: points.map((point) => ({
      timestamp: point.checkedAt.toISOString(),
      latencyMs: point.durationMs,
      ok: point.success,
    })),
  };
}
