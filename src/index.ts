import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { MonitoringController } from "./commands/control.js";
import { loadTargetsConfig, resolveDefaultConfigPath } from "./config/loader.js";
import { ConfigReloader } from "./config/reloader.js";
import { RuntimeSettingsStore } from "./config/runtime-settings.js";
import type { MonitoraConfig, Target } from "./config/schema.js";
import { TargetsConfigService } from "./config/targets-service.js";
import { DiscordBotManager } from "./discord/bot-manager.js";
import { AdminRouter } from "./http/admin-router.js";
import { startHttpStatusServer, type RunningHttpServer } from "./http/server.js";
import { AdminSseHub } from "./http/sse-hub.js";
import { IntegrationRegistry } from "./integrations/registry.js";
import { LogMonitor } from "./logs/log-monitor.js";
import { AlertDeliveryService, type AlertDeliveryRecord } from "./monitoring/alert-delivery.js";
import {
  buildCooldownLogSummaryEvent,
  buildLogMatchEvent,
  evaluateAlerts,
  shouldDeferLogMatch,
  type AlertPolicyPreferences,
} from "./monitoring/alert-policy.js";
import { createDispatcher } from "./monitoring/dispatch.js";
import { Scheduler } from "./monitoring/scheduler.js";
import { isCheckExecutionError, StateStore } from "./monitoring/state-store.js";
import { createDefaultNotificationChannels } from "./notifications/channels.js";
import { AdminAuthManager } from "./security/admin-auth.js";
import { resolveExtraAllowedHosts } from "./security/http-guards.js";
import { resolveAllowedLogDirs } from "./security/path-guard.js";
import { redactSensitiveText } from "./security/redaction.js";
import { resolveSecretCipher } from "./security/secret-cipher.js";
import { resolveSsrfPolicyFromEnv } from "./security/ssrf.js";
import { openSqliteDatabase, type OpenedDatabase } from "./storage/database.js";
import {
  DEFAULT_HISTORY_RETENTION_DAYS,
  PersistenceRepository,
  type NotificationDeliveryStatus,
} from "./storage/repository.js";
import { HostMonitor } from "./system/host-metrics.js";
import type { AlertEvent, CheckResult, LogCheckMetadata, SslCheckMetadata, SslCondition } from "./types/index.js";
import { SystemLogger } from "./utils/logger.js";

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

export interface ProcessCheckResultOptions {
  alertPreferences?: AlertPolicyPreferences;
  onCheckProcessed?: (target: Target, result: CheckResult, now: Date) => void;
  onIncidentChanged?: (target: Target, action: "opened" | "resolved", now: Date) => void;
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

function loadConfigOrExit(configPath: string, validIntegrationIds?: ReadonlySet<string>): MonitoraConfig {
  try {
    return loadTargetsConfig(configPath, validIntegrationIds ? { validIntegrationIds } : undefined);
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
  isPaused?: (targetId: string) => boolean,
  options?: ProcessCheckResultOptions
): void {
  const transition = stateStore.recordCheckResult(target, result);
  const state = stateStore.getState(target.id);
  if (!state) {
    return;
  }

  let incidentAction: "opened" | "resolved" | undefined;

  if (repository) {
    const sanitizedResultError = result.error ? redactSensitiveText(result.error) : undefined;
    const sanitizedStateError = state.lastError ? redactSensitiveText(state.lastError) : undefined;
    const sanitizedResult: CheckResult =
      sanitizedResultError !== result.error ? { ...result, error: sanitizedResultError } : result;

    runSafePersistenceWrite(`check_history:${target.id}`, () => {
      repository.recordCheckHistory(sanitizedResult, isCheckExecutionError(target, result));
      if (target.type === "ssl") {
        const sslMeta = result.metadata as SslCheckMetadata | undefined;
        if (sslMeta?.condition === "expired" || sslMeta?.condition === "invalid") {
          repository.openIncident(target.id, result.checkedAt, sanitizedResultError);
          incidentAction = "opened";
        } else if (sslMeta?.condition === "valid" || sslMeta?.condition === "expiring_soon") {
          repository.resolveIncident(target.id, result.checkedAt);
          incidentAction = "resolved";
        }
      } else if (target.type !== "log") {
        if (transition?.newStatus === "DOWN") {
          repository.openIncident(target.id, state.firstFailureAt ?? transition.occurredAt, sanitizedStateError);
          incidentAction = "opened";
        } else if (transition?.previousStatus === "DOWN" && transition.newStatus === "UP") {
          repository.resolveIncident(target.id, transition.occurredAt, transition.downtimeMs);
          incidentAction = "resolved";
        }
      }
    });
  }

  options?.onCheckProcessed?.(target, result, now);
  if (incidentAction) {
    options?.onIncidentChanged?.(target, incidentAction, now);
  }

  const events: AlertEvent[] = [];

  if (target.type === "log" && !isCheckExecutionError(target, result)) {
    for (const event of evaluateAlerts(target, state, transition, result, now, options?.alertPreferences)) {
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
    events.push(...evaluateAlerts(target, state, transition, result, now, options?.alertPreferences));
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

function mapDeliveryRecordStatus(status: AlertDeliveryRecord["status"]): NotificationDeliveryStatus {
  switch (status) {
    case "delivered":
      return "sent";
    case "queued_for_retry":
      return "retrying";
    case "permanent_failure":
      return "failed";
  }
}

function resolvePanelDistDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  return resolve(currentDir, "..", "web", "dist");
}

function isAdminEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.MONITORA_ADMIN_ENABLED?.trim().toLowerCase() !== "false";
}

function isAdminRestartAllowed(env: NodeJS.ProcessEnv): boolean {
  return env.MONITORA_ALLOW_ADMIN_RESTART?.trim().toLowerCase() === "true";
}

async function startMonitoring(
  initialConfig: MonitoraConfig,
  configPath: string,
  openedDb: OpenedDatabase,
  repository: PersistenceRepository,
  integrationRegistry: IntegrationRegistry,
  dataDir: string,
  httpConfig: HttpServerConfig | undefined
): Promise<void> {
  let activeConfig: MonitoraConfig = initialConfig;
  let activeTargets: Target[] = [...initialConfig.targets];
  const targetsById = new Map<string, Target>(activeTargets.map((target) => [target.id, target]));

  const sseHub = new AdminSseHub();
  const logger = new SystemLogger({ repository });
  logger.subscribe((entry) => {
    sseHub.broadcast({
      type: "log.entry",
      timestamp: entry.timestamp,
      payload: { entry },
    });
  });

  const runtimeSettings = new RuntimeSettingsStore(repository, process.env);
  const ssrfPolicy = resolveSsrfPolicyFromEnv(process.env);
  const allowedLogDirs = resolveAllowedLogDirs(process.env);
  const resolvedConfigPath = resolve(configPath);
  const resolvedDbPath = openedDb.path === ":memory:" ? join(dataDir, "monitora.db") : resolve(openedDb.path);
  const protectedExactPaths = [
    resolve(process.cwd(), ".env"),
    resolvedConfigPath,
    resolvedDbPath,
    `${resolvedDbPath}-wal`,
    `${resolvedDbPath}-shm`,
    join(dataDir, ".admin-token"),
    join(dataDir, ".secret-key"),
  ];

  const enabledCount = activeTargets.filter((target) => target.enabled).length;
  logger.info("startup", `Loaded ${activeTargets.length} target(s), ${enabledCount} enabled`);

  runSafePersistenceWrite("initial_prune", () => {
    const pruned = repository.pruneExpiredRecords(new Date(), runtimeSettings.getHistoryRetentionDays());
    if (
      pruned.deletedCheckHistory > 0 ||
      pruned.deletedDeliveredKeys > 0 ||
      pruned.deletedIncidents > 0 ||
      pruned.deletedNotifications > 0 ||
      pruned.deletedLogs > 0
    ) {
      logger.info(
        "storage",
        `Pruned expired records (checks=${pruned.deletedCheckHistory}, deliveredKeys=${pruned.deletedDeliveredKeys}, incidents=${pruned.deletedIncidents}, notifications=${pruned.deletedNotifications}, logs=${pruned.deletedLogs})`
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
    allowedLogDirs,
    protectedExactPaths,
    enforceAllowedDirs: true,
  });

  const hostMonitor = new HostMonitor({
    initialSnapshots: repository.loadAllCpuSnapshots(),
    onSnapshotChange: (targetId, snapshot) => {
      runSafePersistenceWrite(`cpu_baseline:${targetId}`, () => {
        repository.saveCpuSnapshot(targetId, snapshot);
      });
    },
    ssrfPolicy,
  });

  const alertDelivery = new AlertDeliveryService(createDefaultNotificationChannels(), stateStore, {
    integrationRegistry,
    getPermanentFailureCooldownMs: () =>
      runtimeSettings.getAlertPreferences().permanentFailureCooldownMinutes * 60_000,
    onError: (targetId, message) => {
      logger.error("alerts", `Alert delivery error: ${message}`, { targetId });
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
    onDeliveryRecorded: (record) => {
      const deliveryStatus = mapDeliveryRecordStatus(record.status);
      runSafePersistenceWrite(`notification_history:${record.targetId}`, () => {
        repository.recordNotificationHistory({
          targetId: record.targetId,
          integrationId: record.integrationId,
          channelName: record.channelName,
          eventType: record.event.type,
          status: deliveryStatus,
          message: redactSensitiveText(record.event.message),
          error: record.error ? redactSensitiveText(record.error) : undefined,
          attempts: record.attempts,
          createdAt: record.occurredAt,
        });
      });
      sseHub.broadcast({
        type: "alert.delivered",
        timestamp: record.occurredAt.toISOString(),
        payload: {
          targetId: record.targetId,
          channelName: record.channelName,
          eventType: record.event.type,
          status: deliveryStatus,
          attempts: record.attempts,
        },
      });
    },
  });

  alertDelivery.restoreDeliveredKeys(repository.loadDeliveredAlertKeys());
  alertDelivery.restorePendingDeliveries(repository.loadPendingDeliveries());

  const checkTarget = createDispatcher({ logMonitor, hostMonitor, ssrfPolicy });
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
          isTargetPaused,
          {
            alertPreferences: {
              muteCheckErrors: runtimeSettings.getAlertPreferences().muteCheckErrors,
            },
            onCheckProcessed: (checkedTarget, checkedResult, processedAt) => {
              sseHub.broadcast({
                type: "check.completed",
                timestamp: processedAt.toISOString(),
                payload: {
                  targetId: checkedTarget.id,
                  success: checkedResult.success,
                  isCheckError: Boolean(checkedResult.isCheckError),
                  durationMs: checkedResult.durationMs,
                },
              });
            },
            onIncidentChanged: (changedTarget, action, changedAt) => {
              sseHub.broadcast({
                type: "incident.changed",
                timestamp: changedAt.toISOString(),
                payload: {
                  targetId: changedTarget.id,
                  action,
                },
              });
            },
          }
        ),
      onCheckError: (target, error) => {
        logger.error("monitor", `Check failed: ${getErrorMessage(error)}`, { targetId: target.id });
      },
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
        sseHub.broadcast({
          type: "monitoring.pause_changed",
          timestamp: pausedAt.toISOString(),
          payload: { scope: "global", paused: true, changed: true },
        });
      }
      return changed;
    },
    resumeAll: () => {
      const changed = scheduler.resumeAll();
      if (changed) {
        const resumedAt = new Date();
        runSafePersistenceWrite("global_pause:false", () => {
          repository.saveGlobalPause(false);
          repository.clearAllPausedTargets();
        });
        sseHub.broadcast({
          type: "monitoring.pause_changed",
          timestamp: resumedAt.toISOString(),
          payload: { scope: "global", paused: false, changed: true },
        });
      }
      return changed;
    },
    pauseTarget: (targetId, actorUserId) => {
      const changed = scheduler.pauseTarget(targetId);
      if (changed) {
        const pausedAt = new Date();
        runSafePersistenceWrite(`pause:${targetId}`, () => {
          repository.savePausedTarget(targetId, true, pausedAt, actorUserId);
        });
        sseHub.broadcast({
          type: "monitoring.pause_changed",
          timestamp: pausedAt.toISOString(),
          payload: { scope: "target", targetId, paused: true, changed: true },
        });
      }
      return changed;
    },
    resumeTarget: (targetId) => {
      const changed = scheduler.resumeTarget(targetId);
      if (changed) {
        const resumedAt = new Date();
        runSafePersistenceWrite(`resume:${targetId}`, () => {
          repository.savePausedTarget(targetId, false);
        });
        sseHub.broadcast({
          type: "monitoring.pause_changed",
          timestamp: resumedAt.toISOString(),
          payload: { scope: "target", targetId, paused: false, changed: true },
        });
      }
      return changed;
    },
  };

  let httpServer: RunningHttpServer | undefined;
  let authManager: AdminAuthManager | undefined;

  const applyConfig = (nextConfig: MonitoraConfig): void => {
    const nextTargets = [...nextConfig.targets];
    scheduler.updateTargets(nextTargets);
    activeConfig = nextConfig;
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
    logger.info("config", `Applied configuration: ${activeTargets.length} target(s), ${nextEnabledCount} enabled`);
  };

  const configReloader = new ConfigReloader({
    configPath,
    initialConfig,
    getValidIntegrationIds: () => integrationRegistry.getValidIntegrationIdSet(),
    onReload: (nextConfig) => {
      applyConfig(nextConfig);
      sseHub.broadcast({
        type: "config.updated",
        timestamp: new Date().toISOString(),
        payload: {
          action: "reloaded",
          targetCount: nextConfig.targets.length,
          enabledCount: nextConfig.targets.filter((target) => target.enabled).length,
        },
      });
    },
    onError: (message) => {
      logger.error("config", message);
    },
  });

  const targetsService = new TargetsConfigService({
    configPath,
    applyConfig,
    reloader: configReloader,
    integrationRegistry,
    ssrfPolicy,
    allowedLogDirs,
    protectedExactPaths,
    enforceAllowedLogDirs: true,
    env: process.env,
  });

  const discordBotManager = new DiscordBotManager({
    integrationRegistry,
    getMonitorName: () => runtimeSettings.getMonitorName(),
    getTargets: () => [...activeTargets],
    stateStore,
    controller,
    getPauseInfo: () => ({
      allPaused: scheduler.isAllPaused(),
      pausedTargetIds: scheduler.getPausedTargetIds(),
    }),
    logger,
  });

  const keepAliveHandle = keepProcessAlive();
  const retryTimer = setInterval(() => {
    void alertDelivery.retryDueDeliveries(targetsById, isTargetPaused).catch((error) => {
      logger.error("alerts", `Unexpected error retrying pending alerts: ${getErrorMessage(error)}`);
    });
  }, RETRY_POLL_INTERVAL_MS);
  const pruneTimer = setInterval(() => {
    runSafePersistenceWrite("scheduled_prune", () => {
      repository.pruneExpiredRecords(new Date(), runtimeSettings.getHistoryRetentionDays());
    });
  }, PRUNE_INTERVAL_MS);

  let isShuttingDown = false;

  const shutdown = async (reason: string, exitCode: number = 0): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    logger.info("system", `Received ${reason}, shutting down`);

    const watchdog = setTimeout(() => {
      openedDb.close();
      process.exit(exitCode);
    }, 13_000);
    watchdog.unref();

    configReloader.stop();
    clearInterval(pruneTimer);
    clearInterval(retryTimer);
    clearInterval(keepAliveHandle);
    sseHub.closeAll();
    await scheduler.stop(5_000);
    await alertDelivery.stop(4_000);
    await httpServer?.close(2_000);
    await discordBotManager.stop();
    authManager?.destroy();
    integrationRegistry.dispose();
    clearTimeout(watchdog);
    openedDb.close();
    process.exit(exitCode);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.on("unhandledRejection", (reason) => {
    logger.error("system", `Unhandled promise rejection: ${getErrorMessage(reason)}`);
  });
  process.on("uncaughtException", (error) => {
    logger.error("system", `Uncaught exception: ${getErrorMessage(error)}`);
    void shutdown("uncaughtException", 1);
  });
  if (process.platform !== "win32") {
    process.on("SIGHUP", () => {
      configReloader.reloadNow();
    });
  }

  if (httpConfig) {
    try {
      const adminPanelEnabled = isAdminEnabled(process.env);
      const extraAllowedHosts = resolveExtraAllowedHosts(process.env);
      let adminServerOptions:
        | {
            enabled: boolean;
            router: AdminRouter;
            panelDistDir: string;
            extraAllowedHosts: string[];
            sseHub: AdminSseHub;
          }
        | undefined;

      if (adminPanelEnabled) {
        authManager = new AdminAuthManager({
          dataDir,
          env: process.env,
          trustProxy: httpConfig.trustProxy,
          httpHost: httpConfig.host,
          onSessionRevoked: (sessionHash) => sseHub.closeSession(sessionHash),
          onWarning: (warningMessage) => logger.warn("security", warningMessage),
        });
        const adminRouter = new AdminRouter({
          authManager,
          sseHub,
          repository,
          openedDatabase: openedDb,
          stateStore,
          scheduler,
          alertDelivery,
          controller,
          targetsService,
          configReloader,
          integrationRegistry,
          discordBotManager,
          runtimeSettings,
          logger,
          getTargets: () => [...activeTargets],
          getDefaults: () => ({ ...activeConfig.defaults }),
          extraAllowedHosts,
          trustProxy: httpConfig.trustProxy,
          allowPrivateTargets: ssrfPolicy.allowPrivateTargets,
          allowedLogDirs,
          allowAdminRestart: isAdminRestartAllowed(process.env),
          configPath: resolvedConfigPath,
          httpHost: httpConfig.host,
          httpPort: httpConfig.port,
          invalidatePublicCache: () => httpServer?.invalidateCache(),
          onRequestRestart: () => {
            void shutdown("admin-restart", 0);
          },
        });
        adminServerOptions = {
          enabled: true,
          router: adminRouter,
          panelDistDir: resolvePanelDistDir(),
          extraAllowedHosts,
          sseHub,
        };
      }

      httpServer = await startHttpStatusServer({
        port: httpConfig.port,
        host: httpConfig.host,
        trustProxy: httpConfig.trustProxy,
        monitorName: runtimeSettings.getMonitorName(),
        getMonitorName: () => runtimeSettings.getPublicStatusTitle(),
        isPublicStatusEnabled: () => runtimeSettings.isPublicStatusEnabled(),
        admin: adminServerOptions,
        getTargets: () => [...activeTargets],
        stateStore,
        repository,
        onError: (message) => {
          logger.error("http", message);
        },
      });
      logger.info("http", `HTTP server listening on http://${httpServer.host}:${httpServer.port}`);
      if (adminPanelEnabled && authManager) {
        console.log(`Admin panel available at http://${httpServer.host}:${httpServer.port}/panel/`);
        console.log(`Admin auth: ${authManager.getTokenHint()}`);
      }
    } catch (error) {
      clearInterval(pruneTimer);
      clearInterval(retryTimer);
      clearInterval(keepAliveHandle);
      authManager?.destroy();
      integrationRegistry.dispose();
      openedDb.close();
      console.error(`failed to start HTTP server: ${getErrorMessage(error)}`);
      process.exit(1);
    }
  }

  scheduler.start();
  try {
    configReloader.start();
  } catch (error) {
    logger.warn(
      "config",
      `Configuration file watcher unavailable, hot-reload via fs.watch disabled: ${getErrorMessage(error)}`
    );
  }
  void alertDelivery.retryDueDeliveries(targetsById, isTargetPaused).catch((error) => {
    logger.error("alerts", `Unexpected error retrying restored pending alerts: ${getErrorMessage(error)}`);
  });

  const botStatus = await discordBotManager.start();
  if (!botStatus.configured) {
    logger.info("discord-bot", "Discord bot disabled: no bot token/clientId configured");
  }
}

async function main(): Promise<void> {
  const environment = process.env.NODE_ENV ?? "development";
  const monitorName = resolveMonitorName(process.env);

  console.log(`${monitorName} starting in ${environment} mode`);

  const configPath = resolveDefaultConfigPath();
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
  const dataDir = openedDb.path === ":memory:" ? resolve(process.cwd(), "data") : dirname(resolve(openedDb.path));
  const repository = new PersistenceRepository(openedDb.db);

  let integrationRegistry: IntegrationRegistry;
  try {
    const secretCipher = resolveSecretCipher(dataDir, process.env);
    integrationRegistry = new IntegrationRegistry(repository, secretCipher, { env: process.env });
  } catch (error) {
    openedDb.close();
    console.error(`failed to initialize security/integration layer: ${getErrorMessage(error)}`);
    process.exit(1);
  }

  const config = loadConfigOrExit(configPath, integrationRegistry.getValidIntegrationIdSet());
  console.log(`SQLite storage ready at ${openedDb.path} (schema v${openedDb.schemaVersion}, retention ${retentionDays}d)`);

  await startMonitoring(config, configPath, openedDb, repository, integrationRegistry, dataDir, httpConfig);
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
