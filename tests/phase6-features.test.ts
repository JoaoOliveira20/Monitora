import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { REST } from "discord.js";

import { handleControlCommand, type MonitoringController } from "../src/commands/control.js";
import { buildStatusResponse } from "../src/commands/status.js";
import { ConfigReloader } from "../src/config/reloader.js";
import { ConfigValidationError, parseMonitoraConfig, type HttpTarget, type Target } from "../src/config/schema.js";
import { registerSlashCommands } from "../src/discord/bot.js";
import { AlertDeliveryService } from "../src/monitoring/alert-delivery.js";
import { Scheduler } from "../src/monitoring/scheduler.js";
import { StateStore } from "../src/monitoring/state-store.js";
import type { NotificationChannel } from "../src/notifications/channels.js";
import { formatTelegramMessage, sendAlertToTelegram } from "../src/notifications/telegram.js";
import { openSqliteDatabase } from "../src/storage/database.js";
import { PersistenceRepository } from "../src/storage/repository.js";
import type { AlertEvent, CheckResult } from "../src/types/index.js";

const VALID_DEFAULTS = {
  intervalSeconds: 60,
  timeoutMs: 5000,
  failureThreshold: 2,
  recoveryThreshold: 1,
  cooldownSeconds: 900,
};

function buildHttpTarget(overrides: Partial<HttpTarget> = {}): HttpTarget {
  return {
    id: "site-1",
    name: "Example Site",
    type: "http",
    enabled: true,
    intervalSeconds: 1,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    url: "https://example.com",
    method: "GET",
    ...overrides,
  };
}

function fakeResult(targetId: string): CheckResult {
  return { targetId, success: true, checkedAt: new Date(), durationMs: 5, metadata: {} };
}

test("ConfigReloader validates new config atomically, keeps previous config on error, and applies valid updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "monitora-reload-"));
  const configPath = join(dir, "targets.json");
  process.env.RELOAD_TEST_WEBHOOK = "https://discord.com/api/webhooks/1/test";

  try {
    const initialJson = {
      version: 1,
      defaults: VALID_DEFAULTS,
      targets: [
        {
          id: "svc-a",
          name: "Service A",
          type: "http",
          enabled: true,
          url: "https://example.com",
          discordWebhookEnv: "RELOAD_TEST_WEBHOOK",
        },
      ],
    };
    await writeFile(configPath, JSON.stringify(initialJson));

    const reloadedConfigs: Target[][] = [];
    const errors: string[] = [];
    const initialConfig = parseMonitoraConfig(initialJson);

    const reloader = new ConfigReloader({
      configPath,
      initialConfig,
      debounceMs: 30,
      onReload: (cfg) => reloadedConfigs.push(cfg.targets),
      onError: (msg) => errors.push(msg),
    });

    await writeFile(configPath, "{ invalid json");
    const invalidResult = reloader.reloadNow();
    assert.equal(invalidResult.reloaded, false);
    assert.ok(invalidResult.error);
    assert.equal(reloader.getCurrentConfig().targets.length, 1);
    assert.equal(errors.length, 1);

    const updatedJson = {
      version: 1,
      defaults: VALID_DEFAULTS,
      targets: [
        ...initialJson.targets,
        {
          id: "svc-b",
          name: "Service B",
          type: "http",
          enabled: true,
          url: "https://example.org",
          discordWebhookEnv: "RELOAD_TEST_WEBHOOK",
        },
      ],
    };
    await writeFile(configPath, JSON.stringify(updatedJson));
    const validResult = reloader.reloadNow();
    assert.equal(validResult.reloaded, true);
    assert.equal(reloader.getCurrentConfig().targets.length, 2);
    assert.equal(reloadedConfigs.length, 1);

    const noOpResult = reloader.reloadNow();
    assert.equal(noOpResult.reloaded, false);
    assert.equal(reloadedConfigs.length, 1);

    reloader.stop();
  } finally {
    delete process.env.RELOAD_TEST_WEBHOOK;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Scheduler.updateTargets adds, removes, and pauses/resumes targets without restarting unchanged loops", async () => {
  const targetA = buildHttpTarget({ id: "a", intervalSeconds: 0.03 });
  const targetB = buildHttpTarget({ id: "b", intervalSeconds: 0.03 });
  const counts: Record<string, number> = { a: 0, b: 0 };

  const scheduler = new Scheduler([targetA], async (target) => {
    counts[target.id] = (counts[target.id] ?? 0) + 1;
    return fakeResult(target.id);
  });

  scheduler.start();
  await delay(80);
  assert.ok(counts.a >= 1);
  assert.equal(counts.b, 0);

  scheduler.updateTargets([targetA, targetB]);
  await delay(80);
  assert.ok(counts.b >= 1);

  assert.equal(scheduler.pauseTarget("b"), true);
  assert.equal(scheduler.pauseTarget("b"), false);
  const pausedBCount = counts.b;
  await delay(90);
  assert.equal(counts.b, pausedBCount);

  assert.equal(scheduler.resumeTarget("b"), true);
  await delay(80);
  assert.ok(counts.b > pausedBCount);

  scheduler.updateTargets([targetA]);
  const removedBCount = counts.b;
  await delay(90);
  assert.equal(counts.b, removedBCount);

  await scheduler.stop();
});

test("handleControlCommand enforces ManageGuild authorization, handles pause/resume idempotently, and reflects in /status", () => {
  const targetA = buildHttpTarget({ id: "api", name: "Core API" });
  const targetB = buildHttpTarget({ id: "web", name: "Web App" });
  const scheduler = new Scheduler([targetA, targetB], async (t) => fakeResult(t.id));

  const controller: MonitoringController = {
    getTargets: () => scheduler.getTargets(),
    isAllPaused: () => scheduler.isAllPaused(),
    isTargetPaused: (id) => scheduler.isTargetPaused(id),
    pauseAll: () => scheduler.pauseAll(),
    resumeAll: () => scheduler.resumeAll(),
    pauseTarget: (id) => scheduler.pauseTarget(id),
    resumeTarget: (id) => scheduler.resumeTarget(id),
  };

  const deniedNoPerm = handleControlCommand(
    "pause",
    undefined,
    { inGuild: true, guildId: "g-1", configuredGuildId: "g-1", hasManageGuildPermission: false, userId: "u-1" },
    controller
  );
  assert.equal(deniedNoPerm.allowed, false);
  assert.equal(deniedNoPerm.ephemeral, true);
  assert.equal(scheduler.isAllPaused(), false);

  const deniedDm = handleControlCommand(
    "pause",
    undefined,
    { inGuild: false, hasManageGuildPermission: true, userId: "u-1" },
    controller
  );
  assert.equal(deniedDm.allowed, false);

  const deniedWrongGuild = handleControlCommand(
    "pause",
    undefined,
    { inGuild: true, guildId: "g-other", configuredGuildId: "g-1", hasManageGuildPermission: true, userId: "u-1" },
    controller
  );
  assert.equal(deniedWrongGuild.allowed, false);

  const auth = { inGuild: true, guildId: "g-1", configuredGuildId: "g-1", hasManageGuildPermission: true, userId: "admin" };

  const unknownTarget = handleControlCommand("pause", "does-not-exist", auth, controller);
  assert.equal(unknownTarget.ephemeral, true);
  assert.match(unknownTarget.content, /not found/);

  const pauseOne = handleControlCommand("pause", "api", auth, controller);
  assert.equal(pauseOne.allowed, true);
  assert.equal(scheduler.isTargetPaused("api"), true);
  assert.equal(scheduler.isTargetPaused("web"), false);

  const duplicatePauseOne = handleControlCommand("pause", "api", auth, controller);
  assert.match(duplicatePauseOne.content, /already paused/);

  const statusWithPaused = buildStatusResponse("Monitora", [targetA, targetB], new StateStore(), new Date(), {
    allPaused: scheduler.isAllPaused(),
    pausedTargetIds: scheduler.getPausedTargetIds(),
  });
  assert.match(statusWithPaused, /⏸️ Core API\nPAUSED/);

  const resumeOne = handleControlCommand("resume", "api", auth, controller);
  assert.equal(scheduler.isTargetPaused("api"), false);
  assert.match(resumeOne.content, /Resumed/);

  const pauseAll = handleControlCommand("pause", undefined, auth, controller);
  assert.equal(scheduler.isAllPaused(), true);
  assert.match(pauseAll.content, /paused for all/);

  const statusAllPaused = buildStatusResponse("Monitora", [targetA, targetB], new StateStore(), new Date(), {
    allPaused: scheduler.isAllPaused(),
    pausedTargetIds: scheduler.getPausedTargetIds(),
  });
  assert.match(statusAllPaused, /^Monitora \(PAUSED\)/);

  const resumeAll = handleControlCommand("resume", undefined, auth, controller);
  assert.equal(scheduler.isAllPaused(), false);
  assert.match(resumeAll.content, /resumed/);
});

test("registerSlashCommands registers status, pause, and resume commands", async () => {
  const rest = new REST().setToken("fake-token");
  const putMock = mock.method(rest, "put", async () => []);

  try {
    await registerSlashCommands(rest, "client-1", "guild-1");
    const [, options] = putMock.mock.calls[0].arguments;
    const names = (options as { body: { name: string }[] }).body.map((cmd) => cmd.name);
    assert.deepEqual(names, ["status", "pause", "resume"]);
  } finally {
    mock.restoreAll();
  }
});

test("schema supports Telegram-only and Discord+Telegram targets and rejects incomplete notification config", () => {
  const telegramOnly = parseMonitoraConfig({
    version: 1,
    defaults: VALID_DEFAULTS,
    targets: [
      {
        id: "tg-only",
        name: "Telegram Only",
        type: "http",
        enabled: true,
        url: "https://example.com",
        telegramBotTokenEnv: "TG_TOKEN",
        telegramChatIdEnv: "TG_CHAT",
      },
    ],
  });
  assert.equal(telegramOnly.targets[0].discordWebhookEnv, undefined);
  assert.equal(telegramOnly.targets[0].telegramBotTokenEnv, "TG_TOKEN");

  assert.throws(
    () =>
      parseMonitoraConfig({
        version: 1,
        defaults: VALID_DEFAULTS,
        targets: [
          {
            id: "partial-tg",
            name: "Partial Telegram",
            type: "http",
            enabled: true,
            url: "https://example.com",
            telegramBotTokenEnv: "TG_TOKEN",
          },
        ],
      }),
    ConfigValidationError
  );

  assert.throws(
    () =>
      parseMonitoraConfig({
        version: 1,
        defaults: VALID_DEFAULTS,
        targets: [
          {
            id: "no-channels",
            name: "No Channels",
            type: "http",
            enabled: true,
            url: "https://example.com",
          },
        ],
      }),
    ConfigValidationError
  );
});

test("sendAlertToTelegram sends escaped HTML, handles 429 retry_after and 401 permanent failure, and never leaks bot token", async () => {
  const receivedBodies: Array<Record<string, unknown>> = [];
  let responseStatus = 200;
  let responseBody: Record<string, unknown> = { ok: true };

  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      if (raw) {
        receivedBodies.push(JSON.parse(raw) as Record<string, unknown>);
      }
      res.writeHead(responseStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify(responseBody));
    });
  });

  const baseUrl = await new Promise<string>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolvePromise(typeof address === "object" && address ? `http://127.0.0.1:${address.port}` : "");
    });
  });

  const secretToken = "123456789:AAFakeSecretTelegramTokenXYZ";
  process.env.TEST_TG_TOKEN = secretToken;
  process.env.TEST_TG_CHAT = "-1001234567890";

  const target = buildHttpTarget({
    discordWebhookEnv: undefined,
    telegramBotTokenEnv: "TEST_TG_TOKEN",
    telegramChatIdEnv: "TEST_TG_CHAT",
  });

  const event: AlertEvent = {
    type: "DOWN",
    targetId: target.id,
    targetName: "API <Prod> & Co",
    occurredAt: new Date("2026-06-01T12:00:00.000Z"),
    message: "down",
    metadata: { consecutiveFailures: 2, lastError: "500 <internal>" },
  };

  try {
    const okResult = await sendAlertToTelegram(target, event, { apiBaseUrl: baseUrl });
    assert.deepEqual(okResult, { success: true });
    assert.equal(receivedBodies.length, 1);
    assert.equal(receivedBodies[0].chat_id, "-1001234567890");
    assert.equal(receivedBodies[0].parse_mode, "HTML");
    assert.equal(receivedBodies[0].disable_web_page_preview, true);
    assert.match(String(receivedBodies[0].text), /API &lt;Prod&gt; &amp; Co/);

    responseStatus = 429;
    responseBody = { ok: false, parameters: { retry_after: 3 } };
    const rateLimited = await sendAlertToTelegram(target, event, { apiBaseUrl: baseUrl });
    assert.equal(rateLimited.success, false);
    assert.equal(rateLimited.permanent, false);
    assert.equal(rateLimited.retryAfterMs, 3000);

    responseStatus = 401;
    responseBody = { ok: false };
    const unauthorized = await sendAlertToTelegram(target, event, { apiBaseUrl: baseUrl });
    assert.equal(unauthorized.success, false);
    assert.equal(unauthorized.permanent, true);

    const netFailure = await sendAlertToTelegram(target, event, {
      apiBaseUrl: "http://127.0.0.1:1",
      fetchImpl: async () => {
        throw new Error(`request to https://api.telegram.org/bot${secretToken}/sendMessage failed`);
      },
    });
    assert.equal(netFailure.success, false);
    assert.equal(netFailure.permanent, false);
    assert.doesNotMatch(netFailure.error ?? "", new RegExp(secretToken));

    const formattedSsl = formatTelegramMessage({
      type: "SSL_ALERT",
      targetId: "ssl-1",
      targetName: "SSL <Main>",
      occurredAt: new Date("2026-06-01T12:00:00.000Z"),
      message: "expiring",
      metadata: { condition: "expiring_soon", daysRemaining: 7, validTo: "2026-06-08T00:00:00.000Z" },
    });
    assert.match(formattedSsl, /SSL &lt;Main&gt;/);
    assert.match(formattedSsl, /7/);
  } finally {
    delete process.env.TEST_TG_TOKEN;
    delete process.env.TEST_TG_CHAT;
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("AlertDeliveryService isolates channel failures: Discord delivers once while Telegram retries independently", async () => {
  const store = new StateStore();
  const target = buildHttpTarget({
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    telegramBotTokenEnv: "TELEGRAM_BOT_TOKEN",
    telegramChatIdEnv: "TELEGRAM_CHAT_ID",
  });
  store.recordCheckResult(target, {
    targetId: target.id,
    success: false,
    checkedAt: new Date(1000),
    durationMs: 10,
    metadata: {},
  });

  let discordCalls = 0;
  let telegramCalls = 0;
  let telegramHealthy = false;
  let currentNowMs = 10_000;

  const channels: NotificationChannel[] = [
    {
      name: "discord",
      isConfiguredFor: (t) => Boolean(t.discordWebhookEnv),
      send: async () => {
        discordCalls++;
        return { success: true };
      },
    },
    {
      name: "telegram",
      isConfiguredFor: (t) => Boolean(t.telegramBotTokenEnv && t.telegramChatIdEnv),
      send: async () => {
        telegramCalls++;
        if (!telegramHealthy) {
          return { success: false, permanent: false, error: "Telegram 503" };
        }
        return { success: true };
      },
    },
  ];

  const delivery = new AlertDeliveryService(channels, store, {
    maxAttempts: 1,
    maxDelayMs: 5000,
    sleep: async () => {},
    now: () => new Date(currentNowMs),
  });

  const event: AlertEvent = {
    type: "DOWN",
    targetId: target.id,
    targetName: target.name,
    occurredAt: new Date(1000),
    message: "down",
    metadata: { consecutiveFailures: 2 },
  };

  await delivery.deliver(target, event);
  assert.equal(discordCalls, 1);
  assert.equal(telegramCalls, 1);
  assert.equal(delivery.getPendingDeliveries().length, 1);
  assert.equal(delivery.getPendingDeliveries()[0].channelName, "telegram");

  telegramHealthy = true;
  currentNowMs += 6000;
  await delivery.retryDueDeliveries(new Map([[target.id, target]]));

  assert.equal(discordCalls, 1);
  assert.equal(telegramCalls, 2);
  assert.equal(delivery.getPendingDeliveries().length, 0);
});

test("multi-channel pending deliveries and global/target pause states persist across SQLite restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "monitora-p6-restart-"));
  const dbPath = join(dir, "monitora.db");
  const target = buildHttpTarget({
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    telegramBotTokenEnv: "TELEGRAM_BOT_TOKEN",
    telegramChatIdEnv: "TELEGRAM_CHAT_ID",
  });
  const event: AlertEvent = {
    type: "DOWN",
    targetId: target.id,
    targetName: target.name,
    occurredAt: new Date(10_000),
    message: "down",
    metadata: { consecutiveFailures: 2 },
  };

  let discordCalls = 0;
  let telegramCalls = 0;

  try {
    const db1 = openSqliteDatabase(dbPath);
    try {
      const repo1 = new PersistenceRepository(db1.db);
      const store1 = new StateStore();
      const channels1: NotificationChannel[] = [
        {
          name: "discord",
          isConfiguredFor: () => true,
          send: async () => {
            discordCalls++;
            return { success: true };
          },
        },
        {
          name: "telegram",
          isConfiguredFor: () => true,
          send: async () => {
            telegramCalls++;
            return { success: false, permanent: false, error: "503" };
          },
        },
      ];

      const delivery1 = new AlertDeliveryService(channels1, store1, {
        maxAttempts: 1,
        maxDelayMs: 5000,
        sleep: async () => {},
        now: () => new Date(10_000),
        onPendingChange: (lockKey, pending) => repo1.savePendingDelivery(lockKey, pending),
        onPendingDelete: (lockKey) => repo1.deletePendingDelivery(lockKey),
        onDelivered: (dedupKey, targetId, ev, at) => repo1.saveDeliveredAlertKey(dedupKey, targetId, ev.type, at),
      });

      await delivery1.deliver(target, event);
      repo1.saveGlobalPause(true, "admin-1", new Date(10_000));
    } finally {
      db1.close();
    }

    const db2 = openSqliteDatabase(dbPath);
    try {
      const repo2 = new PersistenceRepository(db2.db);
      assert.equal(repo2.loadGlobalPause(), true);
      const loadedPending = repo2.loadPendingDeliveries();
      assert.equal(loadedPending.length, 1);
      assert.equal(loadedPending[0].channelName, "telegram");

      const store2 = new StateStore();
      const channels2: NotificationChannel[] = [
        {
          name: "discord",
          isConfiguredFor: () => true,
          send: async () => {
            discordCalls++;
            return { success: true };
          },
        },
        {
          name: "telegram",
          isConfiguredFor: () => true,
          send: async () => {
            telegramCalls++;
            return { success: true };
          },
        },
      ];

      const delivery2 = new AlertDeliveryService(channels2, store2, {
        now: () => new Date(20_000),
        onPendingChange: (lockKey, pending) => repo2.savePendingDelivery(lockKey, pending),
        onPendingDelete: (lockKey) => repo2.deletePendingDelivery(lockKey),
        onDelivered: (dedupKey, targetId, ev, at) => repo2.saveDeliveredAlertKey(dedupKey, targetId, ev.type, at),
      });
      delivery2.restoreDeliveredKeys(repo2.loadDeliveredAlertKeys());
      delivery2.restorePendingDeliveries(loadedPending);

      await delivery2.retryDueDeliveries(new Map([[target.id, target]]));
      assert.equal(discordCalls, 1);
      assert.equal(telegramCalls, 2);
      assert.equal(repo2.loadPendingDeliveries().length, 0);

      repo2.saveGlobalPause(false);
      repo2.clearAllPausedTargets();
      assert.equal(repo2.loadGlobalPause(), false);
    } finally {
      db2.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Scheduler prevents concurrent checks during rapid pause+resume and wakes long sleep on intervalSeconds change", async () => {
  let activeChecks = 0;
  let maxConcurrent = 0;
  let totalCalls = 0;

  const target = buildHttpTarget({ id: "race-target", intervalSeconds: 60 });
  const scheduler = new Scheduler([target], async (t) => {
    activeChecks++;
    maxConcurrent = Math.max(maxConcurrent, activeChecks);
    totalCalls++;
    await delay(40);
    activeChecks--;
    return fakeResult(t.id);
  });

  scheduler.start();
  await delay(10);
  scheduler.pauseTarget("race-target");
  scheduler.resumeTarget("race-target");
  await delay(80);
  assert.equal(maxConcurrent, 1);

  const callsBeforeUpdate = totalCalls;
  scheduler.updateTargets([{ ...target, intervalSeconds: 0.02 }]);
  await delay(120);
  assert.ok(totalCalls > callsBeforeUpdate);

  await scheduler.stop();
});
