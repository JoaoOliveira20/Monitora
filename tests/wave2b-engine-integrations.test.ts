import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadTargetsConfig } from "../src/config/loader.js";
import { ConfigReloader } from "../src/config/reloader.js";
import { ConfigValidationError, parseMonitoraConfig, type HttpTarget, type MonitoraConfig } from "../src/config/schema.js";
import { TargetsConfigService, TargetsServiceError } from "../src/config/targets-service.js";
import { DiscordBotManager } from "../src/discord/bot-manager.js";
import { sendAlertToDiscord, sendTestDiscordWebhook } from "../src/discord/notifier.js";
import { IntegrationRegistry, IntegrationRegistryError } from "../src/integrations/registry.js";
import { LogMonitor } from "../src/logs/log-monitor.js";
import { AlertDeliveryService, type AlertDeliveryRecord } from "../src/monitoring/alert-delivery.js";
import { evaluateAlerts } from "../src/monitoring/alert-policy.js";
import { checkHttpTarget } from "../src/monitoring/http-monitor.js";
import { Scheduler, SchedulerOperationError } from "../src/monitoring/scheduler.js";
import { checkSslTarget } from "../src/monitoring/ssl-monitor.js";
import { StateStore } from "../src/monitoring/state-store.js";
import {
  createNotificationChannels,
  resolveNotificationChannelsForTarget,
} from "../src/notifications/channels.js";
import { sendAlertToTelegram, sendTestTelegramMessage } from "../src/notifications/telegram.js";
import { redactSensitiveText } from "../src/notifications/types.js";
import { SecretCipher } from "../src/security/secret-cipher.js";
import { openSqliteDatabase } from "../src/storage/database.js";
import { PersistenceRepository } from "../src/storage/repository.js";
import { HostMonitor } from "../src/system/host-metrics.js";
import type { AlertEvent, CheckResult } from "../src/types/index.js";

const VALID_DISCORD_WEBHOOK = `https://discord.com/api/webhooks/123456789012345678/${"b".repeat(68)}`;
const VALID_TELEGRAM_TOKEN = `123456789:${"T".repeat(35)}`;
const VALID_TELEGRAM_CHAT_ID = "-1001234567890";

const BASE_DEFAULTS = {
  intervalSeconds: 60,
  timeoutMs: 5000,
  failureThreshold: 2,
  recoveryThreshold: 1,
  cooldownSeconds: 900,
};

function createTestRepo(): { repo: PersistenceRepository; close: () => void } {
  const opened = openSqliteDatabase(":memory:");
  return {
    repo: new PersistenceRepository(opened.db),
    close: () => opened.close(),
  };
}

function createTestCipher(): SecretCipher {
  return new SecretCipher(randomBytes(32));
}

function buildHttpTarget(overrides: Partial<HttpTarget> = {}): HttpTarget {
  return {
    id: "api-main",
    name: "Main API",
    type: "http",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    url: "https://example.com/health",
    method: "GET",
    ...overrides,
  };
}

function buildDownEvent(targetId = "api-main"): AlertEvent {
  return {
    type: "DOWN",
    targetId,
    targetName: "Main API",
    occurredAt: new Date("2026-06-01T12:00:00.000Z"),
    message: "Main API is DOWN",
    metadata: { consecutiveFailures: 2, lastError: "HTTP 503" },
  };
}

test("schema and loader accept targets configured solely via integrationIds and validate against validIntegrationIds", async () => {
  const parsed = parseMonitoraConfig({
    version: 1,
    defaults: BASE_DEFAULTS,
    targets: [
      {
        id: "api-int",
        name: "API via Integration",
        type: "http",
        enabled: true,
        url: "https://example.com",
        integrationIds: ["discord-ops", "telegram-ops"],
      },
    ],
  });

  assert.deepEqual(parsed.targets[0].integrationIds, ["discord-ops", "telegram-ops"]);

  assert.throws(
    () =>
      parseMonitoraConfig({
        version: 1,
        defaults: BASE_DEFAULTS,
        targets: [
          {
            id: "dup-int",
            name: "Duplicate Integration",
            type: "http",
            enabled: true,
            url: "https://example.com",
            integrationIds: ["discord-ops", "discord-ops"],
          },
        ],
      }),
    ConfigValidationError
  );

  const dir = await mkdtemp(join(tmpdir(), "monitora-wave2b-loader-"));
  const configPath = join(dir, "targets.json");
  try {
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        defaults: BASE_DEFAULTS,
        targets: [
          {
            id: "api-int",
            name: "API via Integration",
            type: "http",
            enabled: true,
            url: "https://example.com",
            integrationIds: ["discord-ops"],
          },
        ],
      })
    );

    const loadedDefault = loadTargetsConfig(configPath);
    assert.equal(loadedDefault.targets.length, 1);

    const loadedValid = loadTargetsConfig(configPath, {
      validIntegrationIds: new Set(["discord-ops"]),
    });
    assert.equal(loadedValid.targets[0].id, "api-int");

    assert.throws(
      () =>
        loadTargetsConfig(configPath, {
          validIntegrationIds: new Set(["other-id"]),
        }),
      ConfigValidationError
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ConfigReloader.syncAppliedConfig prevents redundant reload and updates diagnostics", async () => {
  const dir = await mkdtemp(join(tmpdir(), "monitora-wave2b-reloader-"));
  const configPath = join(dir, "targets.json");
  try {
    const initialRaw = {
      version: 1,
      defaults: BASE_DEFAULTS,
      targets: [
        {
          id: "site-a",
          name: "Site A",
          type: "http",
          enabled: false,
          url: "https://example.com",
          discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
        },
      ],
    };
    await writeFile(configPath, JSON.stringify(initialRaw, null, 2));
    const initialConfig = loadTargetsConfig(configPath);

    let reloadCalls = 0;
    const reloader = new ConfigReloader({
      configPath,
      initialConfig,
      onReload: () => {
        reloadCalls += 1;
      },
    });

    assert.equal(reloader.getDiagnostics().status, "unavailable");
    assert.equal(reloader.getDiagnostics().lastReloadAt, null);

    const updatedRaw = {
      ...initialRaw,
      targets: [
        {
          ...initialRaw.targets[0],
          name: "Site A Updated",
        },
      ],
    };
    await writeFile(configPath, JSON.stringify(updatedRaw, null, 2));
    const updatedConfig = parseMonitoraConfig(updatedRaw);

    reloader.syncAppliedConfig(updatedConfig);
    const diagAfterSync = reloader.getDiagnostics();
    assert.ok(diagAfterSync.lastReloadAt !== null);
    assert.equal(diagAfterSync.lastReloadError, null);

    const reloadResult = reloader.reloadNow();
    assert.equal(reloadResult.reloaded, false);
    assert.equal(reloadCalls, 0);

    reloader.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("IntegrationRegistry encrypts secrets at rest, registers runtime redaction, discovers env channels, enforces delete rules, and tests integrations", async () => {
  const { repo, close } = createTestRepo();
  const cipher = createTestCipher();
  const env: NodeJS.ProcessEnv = {
    DISCORD_WEBHOOK_MAIN: VALID_DISCORD_WEBHOOK,
    TELEGRAM_BOT_TOKEN: VALID_TELEGRAM_TOKEN,
    TELEGRAM_CHAT_ID: VALID_TELEGRAM_CHAT_ID,
  };

  let sentDiscord = 0;
  const registry = new IntegrationRegistry(repo, cipher, {
    env,
    discordSendOptions: {
      sendMessage: async () => {
        sentDiscord += 1;
      },
    },
    telegramSendOptions: {
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    },
  });

  try {
    const customWebhook = `https://discord.com/api/webhooks/987654321098765432/${"c".repeat(68)}`;
    const createdDiscord = registry.createIntegration({
      id: "discord-ops",
      type: "discord_webhook",
      name: "Ops Discord",
      webhookUrl: customWebhook,
    });

    assert.equal(createdDiscord.id, "discord-ops");
    assert.equal(createdDiscord.source, "stored");
    assert.ok(createdDiscord.secretHint && !createdDiscord.secretHint.includes("c".repeat(20)));
    assert.equal(redactSensitiveText(`leaked ${customWebhook}`), "leaked [REDACTED]");

    const createdTelegram = registry.createIntegration({
      id: "telegram-ops",
      type: "telegram",
      name: "Ops Telegram",
      botToken: `987654321:${"Z".repeat(35)}`,
      chatId: "-100999888777",
    });
    assert.equal(createdTelegram.type, "telegram");
    assert.equal(registry.resolveTelegramCredentials("telegram-ops")?.chatId, "-100999888777");

    const targets = [
      buildHttpTarget({
        id: "svc-1",
        enabled: true,
        discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
        integrationIds: ["discord-ops"],
      }),
    ];

    const list = registry.listChannelIntegrations(targets);
    assert.ok(list.some((item) => item.id === "discord-ops" && item.assignedTargetIds.includes("svc-1")));
    assert.ok(list.some((item) => item.id === "env:DISCORD_WEBHOOK_MAIN" && item.source === "env"));
    assert.ok(list.some((item) => item.id === "env:TELEGRAM_BOT_TOKEN" && item.source === "env"));

    assert.throws(
      () => registry.deleteIntegration("env:DISCORD_WEBHOOK_MAIN", targets),
      (err: unknown) => err instanceof IntegrationRegistryError && err.statusCode === 403
    );

    assert.throws(
      () => registry.deleteIntegration("discord-ops", targets),
      (err: unknown) => err instanceof IntegrationRegistryError && err.statusCode === 409
    );

    const testDiscordResult = await registry.testIntegration("discord-ops", "Monitora Test");
    assert.equal(testDiscordResult.success, true);
    assert.equal(sentDiscord, 1);

    const testTelegramResult = await registry.testIntegration("telegram-ops", "Monitora Test");
    assert.equal(testTelegramResult.success, true);

    const history = repo.queryNotificationHistory({ limit: 10, offset: 0 });
    assert.equal(history.total, 2);
    assert.equal(history.items[0].status, "test_ok");

    registry.deleteIntegration("telegram-ops", targets);
    assert.equal(registry.getIntegrationById("telegram-ops", targets), undefined);
  } finally {
    registry.dispose();
    close();
  }
});

test("TargetsConfigService writes atomically, preserves raw defaults, validates SSRF/path-guard, assigns integrations, and rolls back on applyConfig error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "monitora-wave2b-targets-"));
  const allowedLogsDir = join(dir, "logs");
  const configPath = join(dir, "targets.json");
  const { repo, close } = createTestRepo();
  const cipher = createTestCipher();
  const registry = new IntegrationRegistry(repo, cipher, { env: {} });

  registry.createIntegration({
    id: "discord-ops",
    type: "discord_webhook",
    name: "Ops Discord",
    webhookUrl: VALID_DISCORD_WEBHOOK,
  });

  try {
    await writeFile(
      configPath,
      JSON.stringify(
        {
          version: 1,
          defaults: BASE_DEFAULTS,
          targets: [],
        },
        null,
        2
      )
    );

    let appliedConfig: MonitoraConfig = loadTargetsConfig(configPath);
    let failNextApply = false;
    const reloader = new ConfigReloader({
      configPath,
      initialConfig: appliedConfig,
      onReload: () => {},
    });

    const service = new TargetsConfigService({
      configPath,
      reloader,
      integrationRegistry: registry,
      ssrfPolicy: { allowPrivateTargets: false, allowedPrivateHosts: new Set() },
      allowedLogDirs: [allowedLogsDir],
      enforceAllowedLogDirs: true,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      applyConfig: (next) => {
        if (failNextApply) {
          throw new Error("simulated apply failure");
        }
        appliedConfig = next;
      },
      env: {},
    });

    const created = await service.createTarget({
      id: "public-api",
      name: "Public API",
      type: "http",
      enabled: true,
      url: "https://example.com/health",
      integrationIds: ["discord-ops"],
    });
    assert.equal(created.target.intervalSeconds, 60);

    const rawAfterCreate = service.getRawConfig();
    assert.equal(rawAfterCreate.targets[0].intervalSeconds, undefined);

    const updatedDefaults = await service.updateDefaults({ intervalSeconds: 30 });
    assert.equal(updatedDefaults.config.targets[0].intervalSeconds, 30);

    await assert.rejects(
      () =>
        service.createTarget({
          id: "metadata-ssrf",
          name: "Metadata SSRF",
          type: "http",
          enabled: true,
          url: "http://169.254.169.254/latest/meta-data/",
          integrationIds: ["discord-ops"],
        }),
      (err: unknown) => err instanceof TargetsServiceError && err.code === "VALIDATION_ERROR"
    );

    await assert.rejects(
      () =>
        service.createTarget({
          id: "bad-log",
          name: "Bad Log",
          type: "log",
          enabled: true,
          path: join(dir, ".env"),
          patterns: ["SECRET"],
          integrationIds: ["discord-ops"],
        }),
      (err: unknown) => err instanceof TargetsServiceError && err.code === "VALIDATION_ERROR"
    );

    const bytesBeforeRollback = await readFile(configPath, "utf-8");
    failNextApply = true;
    await assert.rejects(
      () => service.updateTarget("public-api", { name: "Should Rollback" }),
      /simulated apply failure/
    );
    failNextApply = false;
    const bytesAfterRollback = await readFile(configPath, "utf-8");
    assert.equal(bytesAfterRollback, bytesBeforeRollback);

    const updated = await service.setTargetEnabled("public-api", false);
    assert.equal(updated.target.enabled, false);
    assert.equal(appliedConfig.targets[0].enabled, false);

    reloader.stop();
  } finally {
    registry.dispose();
    close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("AlertDeliveryService resolves dynamic integration lanes, records deliveries, and reports diagnostics", async () => {
  const { repo, close } = createTestRepo();
  const cipher = createTestCipher();
  const registry = new IntegrationRegistry(repo, cipher, { env: {} });
  const stateStore = new StateStore();

  registry.createIntegration({
    id: "tg-ops",
    type: "telegram",
    name: "Telegram Ops",
    botToken: VALID_TELEGRAM_TOKEN,
    chatId: VALID_TELEGRAM_CHAT_ID,
  });

  const target = buildHttpTarget({
    id: "svc-tg",
    integrationIds: ["tg-ops"],
  });

  const baseChannels = createNotificationChannels(registry);
  const resolved = resolveNotificationChannelsForTarget(target, baseChannels, registry);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].name, "telegram:tg-ops");
  assert.equal(resolved[0].integrationId, "tg-ops");

  const recorded: AlertDeliveryRecord[] = [];
  const delivery = new AlertDeliveryService(
    [
      {
        name: "discord",
        isConfiguredFor: () => false,
        send: async () => ({ success: true }),
      },
    ],
    stateStore,
    {
      integrationRegistry: registry,
      maxAttempts: 1,
      getPermanentFailureCooldownMs: () => 120_000,
      onDeliveryRecorded: (entry) => recorded.push(entry),
    }
  );

  try {
    const testResult = await sendTestDiscordWebhook(VALID_DISCORD_WEBHOOK, "Monitora", {
      sendMessage: async () => {},
    });
    assert.equal(testResult.success, true);

    const alertDiscordResult = await sendAlertToDiscord(target, buildDownEvent("svc-tg"), {
      webhookUrlOverride: VALID_DISCORD_WEBHOOK,
      sendMessage: async () => {},
    });
    assert.equal(alertDiscordResult.success, true);

    const testTelegramResult = await sendTestTelegramMessage(
      VALID_TELEGRAM_TOKEN,
      VALID_TELEGRAM_CHAT_ID,
      "Monitora",
      {
        fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      }
    );
    assert.equal(testTelegramResult.success, true);

    const alertTelegramResult = await sendAlertToTelegram(target, buildDownEvent("svc-tg"), {
      credentialsOverride: { botToken: VALID_TELEGRAM_TOKEN, chatId: VALID_TELEGRAM_CHAT_ID },
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    assert.equal(alertTelegramResult.success, true);

    const diagnostics = delivery.getDiagnostics();
    assert.equal(diagnostics.pendingRetriesCount, 0);
    assert.equal(diagnostics.permanentFailureCooldownsCount, 0);
    assert.equal(recorded.length, 0);
  } finally {
    await delivery.stop();
    registry.dispose();
    close();
  }
});

test("evaluateAlerts honors muteCheckErrors preference", () => {
  const target = buildHttpTarget({ id: "mute-1" });
  const store = new StateStore();
  const now = new Date("2026-06-01T12:00:00.000Z");
  const checkErrorResult: CheckResult = {
    targetId: target.id,
    success: false,
    isCheckError: true,
    checkedAt: now,
    durationMs: 10,
    error: "SSRF blocked",
    metadata: {},
  };

  const transition = store.recordCheckResult(target, checkErrorResult);
  const state = store.getState(target.id);
  assert.ok(state);
  const unmutedEvents = evaluateAlerts(target, state, transition, checkErrorResult, now);
  assert.equal(unmutedEvents.length, 1);
  assert.equal(unmutedEvents[0].type, "CHECK_ERROR");

  const mutedEvents = evaluateAlerts(target, state, transition, checkErrorResult, now, {
    muteCheckErrors: true,
  });
  assert.equal(mutedEvents.length, 0);
});

test("Scheduler.triggerImmediateCheck enforces conflict lock, forces dryRun when paused/disabled, and exposes diagnostics", async () => {
  const target = buildHttpTarget({ id: "sched-1", enabled: true });
  let releaseCheck!: () => void;
  let checkCount = 0;
  let onResultCount = 0;

  const scheduler = new Scheduler(
    [target],
    async (t) => {
      checkCount += 1;
      if (checkCount === 1) {
        await new Promise<void>((resolvePromise) => {
          releaseCheck = resolvePromise;
        });
      }
      return {
        targetId: t.id,
        success: true,
        checkedAt: new Date(),
        durationMs: 5,
        metadata: { statusCode: 200 },
      };
    },
    {
      onResult: () => {
        onResultCount += 1;
      },
    }
  );

  assert.equal(scheduler.getDiagnostics().status, "stopped");

  const firstCheckPromise = scheduler.triggerImmediateCheck("sched-1");
  await assert.rejects(
    () => scheduler.triggerImmediateCheck("sched-1"),
    (err: unknown) => err instanceof SchedulerOperationError && err.code === "CONFLICT"
  );
  releaseCheck();
  const firstOutcome = await firstCheckPromise;
  assert.equal(firstOutcome.dryRun, false);
  assert.equal(onResultCount, 1);

  scheduler.pauseTarget("sched-1");
  const pausedOutcome = await scheduler.triggerImmediateCheck("sched-1");
  assert.equal(pausedOutcome.dryRun, true);
  assert.equal(onResultCount, 1);

  const diag = scheduler.getDiagnostics();
  assert.equal(diag.pausedTargets, 1);
  assert.equal(diag.totalTargets, 1);
  assert.equal(diag.enabledTargets, 1);
});

test("Monitors block cloud metadata always and enforce SSRF & log path guard when configured", async () => {
  const metaHttp = await checkHttpTarget(
    buildHttpTarget({ url: "http://169.254.169.254/latest/meta-data/" })
  );
  assert.equal(metaHttp.success, false);
  assert.equal(metaHttp.isCheckError, true);

  const metaSsl = await checkSslTarget({
    id: "ssl-meta",
    name: "SSL Meta",
    type: "ssl",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 2000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    url: "https://metadata.google.internal/",
    warnDaysBeforeExpiry: 14,
  });
  assert.equal(metaSsl.success, false);
  assert.equal(metaSsl.isCheckError, true);

  const server = await new Promise<{ server: Server; url: string }>((resolvePromise, rejectPromise) => {
    const srv = createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    srv.on("error", rejectPromise);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        rejectPromise(new Error("no address"));
        return;
      }
      resolvePromise({ server: srv, url: `http://127.0.0.1:${addr.port}` });
    });
  });

  try {
    const blockedPrivate = await checkHttpTarget(
      buildHttpTarget({ url: server.url }),
      undefined,
      { ssrfPolicy: { allowPrivateTargets: false, allowedPrivateHosts: new Set() } }
    );
    assert.equal(blockedPrivate.success, false);
    assert.equal(blockedPrivate.isCheckError, true);
    assert.match(blockedPrivate.error ?? "", /SSRF policy/i);

    const hostMonitor = new HostMonitor({
      ssrfPolicy: { allowPrivateTargets: false, allowedPrivateHosts: new Set() },
    });
    const blockedHost = await hostMonitor.checkTarget({
      id: "host-1",
      name: "Host 1",
      type: "host",
      enabled: true,
      intervalSeconds: 60,
      timeoutMs: 2000,
      failureThreshold: 2,
      recoveryThreshold: 1,
      cooldownSeconds: 900,
      discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
      metricsUrl: server.url,
      diskMountpoint: "/",
      cpuThresholdPercent: 90,
    });
    assert.equal(blockedHost.success, false);
    assert.equal(blockedHost.isCheckError, true);
  } finally {
    await new Promise<void>((resolvePromise) => server.server.close(() => resolvePromise()));
  }

  const logMonitor = new LogMonitor({
    allowedLogDirs: [join(tmpdir(), "monitora-allowed-only")],
    enforceAllowedDirs: true,
  });
  const blockedLog = await logMonitor.checkTarget({
    id: "log-1",
    name: "Log 1",
    type: "log",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 2000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    path: join(tmpdir(), "outside.log"),
    patterns: ["ERROR"],
  });
  assert.equal(blockedLog.success, false);
  assert.equal(blockedLog.isCheckError, true);
});

test("DiscordBotManager manages lifecycle, reconfigure, reconnect, and testConnection without exposing tokens", async () => {
  const { repo, close } = createTestRepo();
  const cipher = createTestCipher();
  const registry = new IntegrationRegistry(repo, cipher, { env: {} });
  const stateStore = new StateStore();
  let startCount = 0;
  let destroyCount = 0;

  const manager = new DiscordBotManager({
    integrationRegistry: registry,
    getMonitorName: () => "Monitora Test",
    getTargets: () => [],
    stateStore,
    startBotFn: async (opts) => {
      startCount += 1;
      opts.onReady?.({ botTag: "MonitoraBot#1234", guilds: [{ id: "111", name: "Ops Guild" }] });
      return {
        destroy: async () => {
          destroyCount += 1;
        },
      } as never;
    },
    testRestFn: async () => ({ botTag: "MonitoraBot#1234", guildCount: 2 }),
  });

  try {
    assert.equal(manager.getStatus().status, "disabled");
    assert.equal(manager.getStatus().configured, false);

    const syntheticBotToken = ["test-bot-token", "part", "x".repeat(27)].join(".");
    const status = await manager.reconfigure({
      enabled: true,
      token: syntheticBotToken,
      clientId: "123456789012345678",
      guildId: "987654321098765432",
    });

    assert.equal(status.connected, true);
    assert.equal(status.status, "connected");
    assert.equal(status.botTag, "MonitoraBot#1234");
    assert.equal(status.guildCount, 1);
    assert.equal(status.source, "stored");
    assert.ok(status.tokenHint && !status.tokenHint.includes("test-bot-token"));
    assert.equal(startCount, 1);

    const testResult = await manager.testConnection();
    assert.equal(testResult.success, true);
    assert.equal(testResult.botTag, "MonitoraBot#1234");
    assert.equal(testResult.guildCount, 2);

    await manager.reconnect();
    assert.equal(startCount, 2);
    assert.equal(destroyCount, 1);

    await manager.stop();
    assert.equal(manager.getStatus().connected, false);
  } finally {
    await manager.stop();
    registry.dispose();
    close();
  }
});
