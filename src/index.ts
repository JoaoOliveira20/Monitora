import { pathToFileURL } from "node:url";

import type { Client } from "discord.js";

import { loadTargetsConfig } from "./config/loader.js";
import type { MonitoraConfig, Target } from "./config/schema.js";
import { startDiscordBot } from "./discord/bot.js";
import { sendAlertToDiscord } from "./discord/notifier.js";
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
import type { AlertEvent, CheckResult, LogCheckMetadata } from "./types/index.js";

const RETRY_POLL_INTERVAL_MS = 5_000;

export function resolveMonitorName(env: NodeJS.ProcessEnv): string {
  return env.MONITOR_NAME || "Monitora";
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loadConfigOrExit(): MonitoraConfig {
  try {
    return loadTargetsConfig();
  } catch (error) {
    console.error(`failed to load configuration: ${getErrorMessage(error)}`);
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
  now: Date = new Date()
): void {
  const transition = stateStore.recordCheckResult(target, result);
  const state = stateStore.getState(target.id);
  if (!state) {
    return;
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

async function startMonitoring(monitorName: string, config: MonitoraConfig): Promise<void> {
  const enabledCount = config.targets.filter((target) => target.enabled).length;
  console.log(`loaded ${config.targets.length} target(s), ${enabledCount} enabled`);

  const stateStore = new StateStore();
  const targetsById = new Map<string, Target>(config.targets.map((target) => [target.id, target]));
  const alertDelivery = new AlertDeliveryService(sendAlertToDiscord, stateStore, {
    onError: (targetId, message) => {
      console.error(`alert delivery error for target "${targetId}": ${message}`);
    },
  });
  const checkTarget = createDispatcher();

  const scheduler = new Scheduler(config.targets, checkTarget, {
    onResult: (target, result) => processCheckResult(stateStore, alertDelivery, targetsById, target, result),
    onCheckError: handleCheckError,
  });

  const keepAliveHandle = keepProcessAlive();
  const retryTimer = setInterval(() => {
    void alertDelivery.retryDueDeliveries(targetsById).catch((error) => {
      console.error(`unexpected error retrying pending alerts: ${getErrorMessage(error)}`);
    });
  }, RETRY_POLL_INTERVAL_MS);
  let discordClient: Client | undefined;
  let isShuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    console.log(`received ${signal}, shutting down`);
    clearInterval(retryTimer);
    clearInterval(keepAliveHandle);
    await scheduler.stop();
    await alertDelivery.stop();
    await discordClient?.destroy();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  scheduler.start();
  discordClient = await maybeStartDiscordBot(monitorName, config, stateStore);
}

async function main(): Promise<void> {
  const environment = process.env.NODE_ENV ?? "development";
  const monitorName = resolveMonitorName(process.env);

  console.log(`${monitorName} starting in ${environment} mode`);

  const config = loadConfigOrExit();
  await startMonitoring(monitorName, config);
}

const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  void main();
}
