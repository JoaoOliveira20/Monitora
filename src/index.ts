import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import type { Client } from "discord.js";

import type { MonitoringController } from "./commands/control.js";
import type { StatusPauseInfo } from "./commands/status.js";
import { loadTargetsConfig, resolveDefaultConfigPath } from "./config/loader.js";
import { ConfigReloader } from "./config/reloader.js";
import type { MonitoraConfig, Target } from "./config/schema.js";
import { startDiscordBot } from "./discord/bot.js";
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
import { createDefaultNotificationChannels } from "./notifications/channels.js";
import { redactSensitiveText } from "./notifications/types.js";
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
  return redactSensitiveText(error instanceof Error ? error.message : String(error));
}

function runSafePersistenceWrite(context: string, operation: () => void): void {
  try {
    operation();
  } catch (error) {
    console.error(`persistence write failed (${context}): ${getErrorMessage(error)}`);
  }
}

function loadConfigOrExit(configPath: string): MonitoraConfig {
  try {
    return loadTargetsConfig(configPath);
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
    alertDelivery.hasActiveOrPending(target.id, "LOG_MATCH", target),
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
  repository?: PersistenceRepository,
  isPaused?: (targetId: string) => boolean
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
          repository.openIncident(target.id, result.checkedAt, result.error);
        } else if (sslMeta?.condition === "valid" || sslMeta?.condition === "expiring_soon") {
          repository.resolveIncident(target.id, result.checkedAt);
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

  void alertDelivery.retryDueDeliveries(targetsById, isPaused).catch((error) => {
    console.error(`unexpected error retrying pending alerts: ${getErrorMessage(error)}`);
  });
}

function keepProcessAlive(): NodeJS.Timeout {
  return setInterval(() => {}, 2_147_483_647);
}

async function maybeStartDiscordBot(
  monitorName: string,
  getTargets: () => Target[],
  stateStore: StateStore,
  controller: MonitoringController,
  getPauseInfo: () => StatusPauseInfo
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
      getTargets,
      stateStore,
      controller,
      getPauseInfo,
    });
    console.log("Discord bot connected, /status, /pause and /resume commands registered");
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
  initialConfig: MonitoraConfig,
  configPath: string,
  openedDb: OpenedDatabase,
  retentionDays: number,
  httpConfig: HttpServerConfig | undefined
): Promise<void> {
  let activeTargets: Target[] = [...initialConfig.targets];
  const targetsById = new Map<string, Target>(activeTargets.map((target) => [target.id, target]));
  const enabledCount = activeTargets.filter((target) => target.enabled).length;
  console.log(`loaded ${activeTargets.length} target(s), ${enabledCount} enabled`);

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

  const alertDelivery = new AlertDeliveryService(createDefaultNotificationChannels(), stateStore, {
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
    onDelivered: (dedupKey, targetId, event, deliveredAt, isFirstChannelDelivery) => {
      runSafePersistenceWrite(`delivered_key:${dedupKey}`, () => {
        repository.saveDeliveredAlertKey(dedupKey, targetId, event.type, deliveredAt);
        if (isFirstChannelDelivery) {
          persistDeliveredSslMarker(repository, targetId, event, deliveredAt);
        }
      });
    },
  });

  alertDelivery.restoreDeliveredKeys(repository.loadDeliveredAlertKeys());
  alertDelivery.restorePendingDeliveries(repository.loadPendingDeliveries());

  const checkTarget = createDispatcher({ logMonitor, hostMonitor });
  const initialPausedIds = repository.loadPausedTargetIds();
  const initialAllPaused = repository.loadGlobalPause();

  const isTargetPaused = (targetId: string): boolean => scheduler.isTargetPaused(targetId);

  const scheduler = new Scheduler(
    activeTargets,
    checkTarget,
    {
      onResult: (target, result) =>
        processCheckResult(
          stateStore,
          alertDelivery,
          targetsById,
          target,
          result,
          new Date(),
          repository,
          isTargetPaused
        ),
      onCheckError: handleCheckError,
    },
    initialPausedIds,
    initialAllPaused
  );

  const controller: MonitoringController = {
    getTargets: () => [...activeTargets],
    isAllPaused: () => scheduler.isAllPaused(),
    isTargetPaused: (targetId) => scheduler.isTargetPaused(targetId),
    pauseAll: (actorUserId) => {
      const changed = scheduler.pauseAll();
      if (changed) {
        const pausedAt = new Date();
        runSafePersistenceWrite("global_pause:true", () => {
          repository.saveGlobalPause(true, actorUserId, pausedAt);
        });
      }
      return changed;
    },
    resumeAll: () => {
      const changed = scheduler.resumeAll();
      if (changed) {
        runSafePersistenceWrite("global_pause:false", () => {
          repository.saveGlobalPause(false);
          repository.clearAllPausedTargets();
        });
      }
      return changed;
    },
    pauseTarget: (targetId, actorUserId) => {
      const changed = scheduler.pauseTarget(targetId);
      if (changed) {
        runSafePersistenceWrite(`pause:${targetId}`, () => {
          repository.savePausedTarget(targetId, true, new Date(), actorUserId);
        });
      }
      return changed;
    },
    resumeTarget: (targetId) => {
      const changed = scheduler.resumeTarget(targetId);
      if (changed) {
        runSafePersistenceWrite(`resume:${targetId}`, () => {
          repository.savePausedTarget(targetId, false);
        });
      }
      return changed;
    },
  };

  let discordClient: Client | undefined;
  let httpServer: RunningHttpServer | undefined;

  const configReloader = new ConfigReloader({
    configPath,
    initialConfig,
    onReload: (nextConfig) => {
      const nextTargets = [...nextConfig.targets];
      scheduler.updateTargets(nextTargets);
      activeTargets = nextTargets;
      targetsById.clear();
      const activeIds = new Set<string>();
      for (const target of activeTargets) {
        targetsById.set(target.id, target);
        activeIds.add(target.id);
      }
      stateStore.pruneTargets(activeIds);
      logMonitor.pruneTargets(activeIds);
      hostMonitor.pruneTargets(activeIds);
      alertDelivery.clearPermanentFailureCooldowns();
      httpServer?.invalidateCache();
      const nextEnabledCount = activeTargets.filter((target) => target.enabled).length;
      console.log(`reloaded configuration: ${activeTargets.length} target(s), ${nextEnabledCount} enabled`);
    },
    onError: (message) => {
      console.error(message);
    },
  });

  const keepAliveHandle = keepProcessAlive();
  const retryTimer = setInterval(() => {
    void alertDelivery.retryDueDeliveries(targetsById, isTargetPaused).catch((error) => {
      console.error(`unexpected error retrying pending alerts: ${getErrorMessage(error)}`);
    });
  }, RETRY_POLL_INTERVAL_MS);
  const pruneTimer = setInterval(() => {
    runSafePersistenceWrite("scheduled_prune", () => {
      repository.pruneExpiredRecords(new Date(), retentionDays);
    });
  }, PRUNE_INTERVAL_MS);

  let isShuttingDown = false;

  const shutdown = async (reason: string, exitCode: number = 0): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    console.log(`received ${reason}, shutting down`);

    const watchdog = setTimeout(() => {
      openedDb.close();
      process.exit(exitCode);
    }, 13_000);
    watchdog.unref();

    configReloader.stop();
    clearInterval(pruneTimer);
    clearInterval(retryTimer);
    clearInterval(keepAliveHandle);
    await scheduler.stop(5_000);
    await alertDelivery.stop(4_000);
    await httpServer?.close(2_000);
    if (discordClient) {
      const destroyTimeout = new AbortController();
      const destroyPromise = discordClient.destroy().catch(() => {}).finally(() => destroyTimeout.abort());
      const waitLimit = delay(2_000, undefined, { signal: destroyTimeout.signal }).catch(() => {});
      await Promise.race([destroyPromise, waitLimit]);
    }
    clearTimeout(watchdog);
    openedDb.close();
    process.exit(exitCode);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.on("unhandledRejection", (reason) => {
    console.error(`unhandled promise rejection: ${getErrorMessage(reason)}`);
  });
  process.on("uncaughtException", (error) => {
    console.error(`uncaught exception: ${getErrorMessage(error)}`);
    void shutdown("uncaughtException", 1);
  });
  if (process.platform !== "win32") {
    process.on("SIGHUP", () => {
      configReloader.reloadNow();
    });
  }

  if (httpConfig) {
    try {
      httpServer = await startHttpStatusServer({
        port: httpConfig.port,
        host: httpConfig.host,
        trustProxy: httpConfig.trustProxy,
        monitorName,
        getTargets: () => [...activeTargets],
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
  try {
    configReloader.start();
  } catch (error) {
    console.error(`configuration file watcher unavailable, hot-reload via fs.watch disabled: ${getErrorMessage(error)}`);
  }
  void alertDelivery.retryDueDeliveries(targetsById, isTargetPaused).catch((error) => {
    console.error(`unexpected error retrying restored pending alerts: ${getErrorMessage(error)}`);
  });

  discordClient = await maybeStartDiscordBot(
    monitorName,
    () => [...activeTargets],
    stateStore,
    controller,
    () => ({
      allPaused: scheduler.isAllPaused(),
      pausedTargetIds: scheduler.getPausedTargetIds(),
    })
  );
}

async function main(): Promise<void> {
  const environment = process.env.NODE_ENV ?? "development";
  const monitorName = resolveMonitorName(process.env);

  console.log(`${monitorName} starting in ${environment} mode`);

  const configPath = resolveDefaultConfigPath();
  const config = loadConfigOrExit(configPath);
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

  await startMonitoring(monitorName, config, configPath, openedDb, retentionDays, httpConfig);
}

function resolveEntryHref(entryPath: string): string {
  try {
    return pathToFileURL(realpathSync(entryPath)).href;
  } catch {
    return pathToFileURL(entryPath).href;
  }
}

const isMainModule = process.argv[1] !== undefined && import.meta.url === resolveEntryHref(process.argv[1]);

if (isMainModule) {
  void main().catch((error) => {
    console.error(`fatal startup error: ${getErrorMessage(error)}`);
    process.exit(1);
  });
}
