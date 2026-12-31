import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { Client } from "discord.js";

import { loadTargetsConfig } from "./config/loader.js";
import type { MonitoraConfig, Target } from "./config/schema.js";
import { startDiscordBot } from "./discord/bot.js";
import { sendAlertToDiscord } from "./discord/notifier.js";
import { startHttpStatusServer, type RunningHttpServer } from "./http/server.js";
import { LogMonitor } from "./logs/log-monitor.js";
import { AlertDeliveryService } from "./monitoring/alert-delivery.js";
import {
  buildCooldownLogSummaryEvent,
  buildLogMatchEvent,
  evaluateAlerts,
  shouldDeferLogMatch,
} from "./monitoring/alert-policy.js";
import { createDispatcher } from "./monitoring/dispatch.js";
import { Scheduler } from "./monitoring/scheduler.js";
import { isCheckExecutionError, StateStore } from "./monitoring/state-store.js";
import { openSqliteDatabase, type OpenedDatabase } from "./storage/database.js";
import { DEFAULT_HISTORY_RETENTION_DAYS, PersistenceRepository } from "./storage/repository.js";
import { HostMonitor } from "./system/host-metrics.js";
import type { AlertEvent, CheckResult, LogCheckMetadata, SslCheckMetadata, SslCondition } from "./types/index.js";

const RETRY_POLL_INTERVAL_MS = 5_000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_RETENTION_DAYS = 365;

export function resolveMonitorName(env: NodeJS.ProcessEnv): string {
  return env.MONITOR_NAME || "Monitora";
}

export function resolveDatabasePath(env: NodeJS.ProcessEnv): string {
  return env.MONITORA_DB_PATH || resolve(process.cwd(), "data/monitora.db");
}

export interface HttpServerConfig {
  port: number;
  host: string;
  trustProxy: boolean;
}

export function resolveHttpServerConfig(env: NodeJS.ProcessEnv): HttpServerConfig | undefined {
  const rawPort = env.HTTP_PORT;
  if (!rawPort) {
    return undefined;
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("HTTP_PORT must be an integer between 1 and 65535");
  }
  return {
    port,
    host: env.HTTP_HOST || "127.0.0.1",
    trustProxy: env.HTTP_TRUST_PROXY === "true",
  };
}

export function resolveHistoryRetentionDays(env: NodeJS.ProcessEnv): number {
  const raw = env.MONITORA_HISTORY_RETENTION_DAYS;
  if (!raw) {
    return DEFAULT_HISTORY_RETENTION_DAYS;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_RETENTION_DAYS) {
    throw new Error(`MONITORA_HISTORY_RETENTION_DAYS must be an integer between 1 and ${MAX_RETENTION_DAYS}`);
  }
  return parsed;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runSafePersistenceWrite(context: string, operation: () => void): void {
  try {
    operation();
  } catch (error) {
    console.error(`persistence write failed (${context}): ${getErrorMessage(error)}`);
  }
}

function loadConfigOrExit(): MonitoraConfig {
  try {
    return loadTargetsConfig();
  } catch (error) {
    console.error(`failed to load configuration: ${getErrorMessage(error)}`);
    process.exit(1);
  }
}

function openDatabaseOrExit(dbPath: string): OpenedDatabase {
  try {
    return openSqliteDatabase(dbPath);
  } catch (error) {
    console.error(`failed to open database: ${getErrorMessage(error)}`);
    process.exit(1);
  }
}

function handleCheckError(target: Target, error: unknown): void {
  console.error(`check failed for target "${target.id}": ${getErrorMessage(error)}`);
}

function resolveLogMatchEvent(
  stateStore: StateStore,
  alertDelivery: AlertDeliveryService,
  target: Target,
  result: CheckResult<LogCheckMetadata>,
  now: Date
): AlertEvent | undefined {
  const state = stateStore.getState(target.id);
  if (!state) {
    return undefined;
  }

  const hasCurrentMatch = !result.success && result.metadata.matchCount > 0;
  const deferLogMatch = shouldDeferLogMatch(
    target,
    state,
    alertDelivery.hasActiveOrPending(target.id, "LOG_MATCH"),
    now
  );

  if (deferLogMatch) {
    if (hasCurrentMatch) {
      stateStore.accumulateLogMatches(target.id, result.metadata, result.checkedAt);
    }
    return undefined;
  }

  if (state.pendingLogSummary) {
    if (hasCurrentMatch) {
      stateStore.accumulateLogMatches(target.id, result.metadata, result.checkedAt);
    }
    const summary = stateStore.takePendingLogSummary(target.id);
    return summary ? buildCooldownLogSummaryEvent(target, summary, now) : undefined;
  }

  if (hasCurrentMatch) {
    return buildLogMatchEvent(target, result.metadata, now);
  }

  return undefined;
}

export function processCheckResult(
  stateStore: StateStore,
  alertDelivery: AlertDeliveryService,
  targetsById: Map<string, Target>,
  target: Target,
  result: CheckResult,
  now: Date = new Date(),
  repository?: PersistenceRepository
): void {
  const transition = stateStore.recordCheckResult(target, result);
  const state = stateStore.getState(target.id);
  if (!state) {
    return;
  }

  if (repository) {
    runSafePersistenceWrite(`check_history:${target.id}`, () => {
      repository.recordCheckHistory(result, isCheckExecutionError(target, result));
      if (target.type === "ssl") {
        const sslMeta = result.metadata as SslCheckMetadata | undefined;
        if (sslMeta?.condition === "expired" || sslMeta?.condition === "invalid") {
          repository.openIncident(target.id, state.firstFailureAt ?? result.checkedAt, result.error);
        } else if (sslMeta?.condition === "valid") {
          repository.resolveIncident(target.id, result.checkedAt, transition?.downtimeMs);
        }
      } else if (target.type !== "log") {
        if (transition?.newStatus === "DOWN") {
          repository.openIncident(target.id, state.firstFailureAt ?? transition.occurredAt, state.lastError);
        } else if (transition?.previousStatus === "DOWN" && transition.newStatus === "UP") {
          repository.resolveIncident(target.id, transition.occurredAt, transition.downtimeMs);
        }
      }
    });
  }

  const events: AlertEvent[] = [];

  if (target.type === "log" && !isCheckExecutionError(target, result)) {
    for (const event of evaluateAlerts(target, state, transition, result, now)) {
      if (event.type !== "LOG_MATCH") {
        events.push(event);
      }
    }
    const logEvent = resolveLogMatchEvent(
      stateStore,
      alertDelivery,
      target,
      result as CheckResult<LogCheckMetadata>,
      now
    );
    if (logEvent) {
      events.push(logEvent);
    }
  } else {
    events.push(...evaluateAlerts(target, state, transition, result, now));
  }

  for (const event of events) {
    if (event.type === "CHECK_RECOVERED") {
      stateStore.clearCheckErrorRecoveryPending(target.id);
    }
    if (event.type === "SSL_RECOVERED") {
      stateStore.clearActiveSslCondition(target.id);
      if (repository) {
        runSafePersistenceWrite(`ssl_active_clear:${target.id}`, () => {
          repository.deleteAlertMarker(`ssl:${target.id}:active`);
        });
      }
    }
    void alertDelivery.deliver(target, event).catch((error) => {
      console.error(`unexpected alert delivery error for target "${target.id}": ${getErrorMessage(error)}`);
    });
  }

  void alertDelivery.retryDueDeliveries(targetsById).catch((error) => {
    console.error(`unexpected error retrying pending alerts: ${getErrorMessage(error)}`);
  });
}

function keepProcessAlive(): NodeJS.Timeout {
  return setInterval(() => {}, 2_147_483_647);
}

async function maybeStartDiscordBot(
  monitorName: string,
  config: MonitoraConfig,
  stateStore: StateStore
): Promise<Client | undefined> {
  const token = process.env.DISCORD_TOKEN;
  const clientId = process.env.DISCORD_CLIENT_ID;

  if (!token || !clientId) {
    console.log("Discord bot disabled: DISCORD_TOKEN/DISCORD_CLIENT_ID not set");
    return undefined;
  }

  try {
    const client = await startDiscordBot({
      token,
      clientId,
      guildId: process.env.DISCORD_GUILD_ID || undefined,
      monitorName,
      targets: config.targets,
      stateStore,
    });
    console.log("Discord bot connected, /status command registered");
    return client;
  } catch (error) {
    console.error(`failed to start Discord bot: ${getErrorMessage(error)}`);
    return undefined;
  }
}

export function hydrateSslMarkersIntoStateStore(stateStore: StateStore, repository: PersistenceRepository): void {
  const markers = repository.loadAllAlertMarkers();
  const byTarget = new Map<string, { active?: SslCondition; sentByCondition: Record<string, Date> }>();

  for (const marker of markers) {
    if (!marker.markerKey.startsWith("ssl:")) {
      continue;
    }
    const parts = marker.markerKey.split(":");
    const suffix = parts[parts.length - 1];
    const entry = byTarget.get(marker.targetId) ?? { sentByCondition: {} };

    if (suffix === "active") {
      const meta = marker.metadata as { condition?: SslCondition } | undefined;
      if (meta?.condition) {
        entry.active = meta.condition;
      }
    } else if (suffix) {
      entry.sentByCondition[suffix] = marker.lastSentAt;
    }
    byTarget.set(marker.targetId, entry);
  }

  for (const [targetId, info] of byTarget.entries()) {
    stateStore.restoreSslAlertMarkers(targetId, info.active, info.sentByCondition);
  }
}

export function persistDeliveredSslMarker(
  repository: PersistenceRepository,
  targetId: string,
  event: AlertEvent,
  deliveredAt: Date
): void {
  if (event.type === "SSL_ALERT") {
    repository.saveAlertMarker(`ssl:${targetId}:${event.metadata.condition}`, targetId, deliveredAt, {
      daysRemaining: event.metadata.daysRemaining,
      validTo: event.metadata.validTo,
    });
    repository.saveAlertMarker(`ssl:${targetId}:active`, targetId, deliveredAt, {
      condition: event.metadata.condition,
    });
  } else if (event.type === "SSL_RECOVERED") {
    repository.deleteAlertMarker(`ssl:${targetId}:active`);
  }
}

async function startMonitoring(
  monitorName: string,
  config: MonitoraConfig,
  openedDb: OpenedDatabase,
  retentionDays: number,
  httpConfig: HttpServerConfig | undefined
): Promise<void> {
  const enabledCount = config.targets.filter((target) => target.enabled).length;
  console.log(`loaded ${config.targets.length} target(s), ${enabledCount} enabled`);

  const repository = new PersistenceRepository(openedDb.db);
  runSafePersistenceWrite("initial_prune", () => {
    const pruned = repository.pruneExpiredRecords(new Date(), retentionDays);
    if (pruned.deletedCheckHistory > 0 || pruned.deletedDeliveredKeys > 0 || pruned.deletedIncidents > 0) {
      console.log(
        `pruned expired records (checks=${pruned.deletedCheckHistory}, deliveredKeys=${pruned.deletedDeliveredKeys}, incidents=${pruned.deletedIncidents})`
      );
    }
  });

  const stateStore = new StateStore({
    initialStates: repository.loadAllTargetStates(),
    onStateChange: (state) => {
      runSafePersistenceWrite(`target_state:${state.targetId}`, () => {
        repository.saveTargetState(state);
      });
    },
  });
  hydrateSslMarkersIntoStateStore(stateStore, repository);

  const logMonitor = new LogMonitor({
    initialStates: repository.loadAllLogReadStates(),
    onStateChange: (targetId, readState) => {
      runSafePersistenceWrite(`log_read_state:${targetId}`, () => {
        repository.saveLogReadState(targetId, readState);
      });
    },
  });

  const hostMonitor = new HostMonitor({
    initialSnapshots: repository.loadAllCpuSnapshots(),
    onSnapshotChange: (targetId, snapshot) => {
      runSafePersistenceWrite(`cpu_baseline:${targetId}`, () => {
        repository.saveCpuSnapshot(targetId, snapshot);
      });
    },
  });

  const targetsById = new Map<string, Target>(config.targets.map((target) => [target.id, target]));
  const alertDelivery = new AlertDeliveryService(sendAlertToDiscord, stateStore, {
    onError: (targetId, message) => {
      console.error(`alert delivery error for target "${targetId}": ${message}`);
    },
    onPendingChange: (lockKey, delivery) => {
      runSafePersistenceWrite(`pending_delivery:${lockKey}`, () => {
        repository.savePendingDelivery(lockKey, delivery);
      });
    },
    onPendingDelete: (lockKey) => {
      runSafePersistenceWrite(`delete_pending_delivery:${lockKey}`, () => {
        repository.deletePendingDelivery(lockKey);
      });
    },
    onDelivered: (dedupKey, targetId, event, deliveredAt) => {
      runSafePersistenceWrite(`delivered_key:${dedupKey}`, () => {
        repository.saveDeliveredAlertKey(dedupKey, targetId, event.type, deliveredAt);
        persistDeliveredSslMarker(repository, targetId, event, deliveredAt);
      });
    },
  });

  alertDelivery.restoreDeliveredKeys(repository.loadDeliveredAlertKeys());
  alertDelivery.restorePendingDeliveries(repository.loadPendingDeliveries());

  const checkTarget = createDispatcher({ logMonitor, hostMonitor });

  const scheduler = new Scheduler(config.targets, checkTarget, {
    onResult: (target, result) =>
      processCheckResult(stateStore, alertDelivery, targetsById, target, result, new Date(), repository),
    onCheckError: handleCheckError,
  });

  const keepAliveHandle = keepProcessAlive();
  const retryTimer = setInterval(() => {
    void alertDelivery.retryDueDeliveries(targetsById).catch((error) => {
      console.error(`unexpected error retrying pending alerts: ${getErrorMessage(error)}`);
    });
  }, RETRY_POLL_INTERVAL_MS);
  const pruneTimer = setInterval(() => {
    runSafePersistenceWrite("scheduled_prune", () => {
      repository.pruneExpiredRecords(new Date(), retentionDays);
    });
  }, PRUNE_INTERVAL_MS);

  let discordClient: Client | undefined;
  let httpServer: RunningHttpServer | undefined;
  let isShuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    console.log(`received ${signal}, shutting down`);
    clearInterval(pruneTimer);
    clearInterval(retryTimer);
    clearInterval(keepAliveHandle);
    await scheduler.stop();
    await alertDelivery.stop();
    await httpServer?.close();
    await discordClient?.destroy();
    openedDb.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  if (httpConfig) {
    try {
      httpServer = await startHttpStatusServer({
        port: httpConfig.port,
        host: httpConfig.host,
        trustProxy: httpConfig.trustProxy,
        monitorName,
        getTargets: () => config.targets,
        stateStore,
        repository,
      });
      console.log(`HTTP status server listening on http://${httpServer.host}:${httpServer.port}`);
    } catch (error) {
      clearInterval(pruneTimer);
      clearInterval(retryTimer);
      clearInterval(keepAliveHandle);
      openedDb.close();
      console.error(`failed to start HTTP status server: ${getErrorMessage(error)}`);
      process.exit(1);
    }
  }

  scheduler.start();
  void alertDelivery.retryDueDeliveries(targetsById).catch((error) => {
    console.error(`unexpected error retrying restored pending alerts: ${getErrorMessage(error)}`);
  });

  discordClient = await maybeStartDiscordBot(monitorName, config, stateStore);
}

async function main(): Promise<void> {
  const environment = process.env.NODE_ENV ?? "development";
  const monitorName = resolveMonitorName(process.env);

  console.log(`${monitorName} starting in ${environment} mode`);

  const config = loadConfigOrExit();
  let retentionDays: number;
  let httpConfig: HttpServerConfig | undefined;
  try {
    retentionDays = resolveHistoryRetentionDays(process.env);
    httpConfig = resolveHttpServerConfig(process.env);
  } catch (error) {
    console.error(`invalid configuration: ${getErrorMessage(error)}`);
    process.exit(1);
  }

  const dbPath = resolveDatabasePath(process.env);
  const openedDb = openDatabaseOrExit(dbPath);
  console.log(`SQLite storage ready at ${openedDb.path} (schema v${openedDb.schemaVersion}, retention ${retentionDays}d)`);

  await startMonitoring(monitorName, config, openedDb, retentionDays, httpConfig);
}

const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  void main();
}
