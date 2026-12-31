import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";

import { WebhookClient } from "discord.js";

import { buildStatusResponse } from "../src/commands/status.js";
import { ConfigValidationError, parseMonitoraConfig, type SslTarget } from "../src/config/schema.js";
import { sendAlertToDiscord } from "../src/discord/notifier.js";
import {
  hydrateSslMarkersIntoStateStore,
  persistDeliveredSslMarker,
  processCheckResult,
} from "../src/index.js";
import { AlertDeliveryService } from "../src/monitoring/alert-delivery.js";
import { checkSslTarget } from "../src/monitoring/ssl-monitor.js";
import { StateStore } from "../src/monitoring/state-store.js";
import { openSqliteDatabase } from "../src/storage/database.js";
import { PersistenceRepository } from "../src/storage/repository.js";
import type { AlertEvent } from "../src/types/index.js";
import { generateSelfSignedCert } from "./helpers/test-certs.js";

const DAY_MS = 86_400_000;

function startTlsTestServer(keyPem: string, certPem: string): Promise<{ server: TlsServer; port: number }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createTlsServer({ key: keyPem, cert: certPem }, (socket) => {
      socket.end();
    });
    server.on("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        rejectPromise(new Error("failed to get tls port"));
        return;
      }
      resolvePromise({ server, port: address.port });
    });
  });
}

function closeServer(server: { close(cb: () => void): void }): Promise<void> {
  return new Promise((resolvePromise) => server.close(() => resolvePromise()));
}

function buildSslTarget(overrides: Partial<SslTarget> = {}): SslTarget {
  return {
    id: "ssl-site",
    name: "Example HTTPS",
    type: "ssl",
    enabled: true,
    public: true,
    intervalSeconds: 3600,
    timeoutMs: 5000,
    failureThreshold: 1,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    url: "https://localhost:443",
    warnDaysBeforeExpiry: 14,
    ...overrides,
  };
}

test("parseMonitoraConfig validates ssl targets, requires https://, and defaults warnDaysBeforeExpiry to 14", () => {
  const defaults = {
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
  };

  const valid = parseMonitoraConfig({
    version: 1,
    defaults,
    targets: [
      {
        id: "my-ssl",
        name: "My SSL",
        type: "ssl",
        enabled: true,
        url: "https://example.com",
        discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
      },
    ],
  });

  const target = valid.targets[0];
  assert.equal(target.type, "ssl");
  if (target.type === "ssl") {
    assert.equal(target.warnDaysBeforeExpiry, 14);
  }

  assert.throws(
    () =>
      parseMonitoraConfig({
        version: 1,
        defaults,
        targets: [
          {
            id: "bad-ssl",
            name: "Bad SSL",
            type: "ssl",
            enabled: true,
            url: "http://example.com",
            discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
          },
        ],
      }),
    (error: unknown) => error instanceof ConfigValidationError && /https:\/\//.test(error.message)
  );
});

test("checkSslTarget detects valid, expiring soon, expired, and invalid certificates accurately offline", async () => {
  const now = new Date();

  const validCert = generateSelfSignedCert({
    commonName: "localhost",
    ipv4San: "127.0.0.1",
    notBefore: new Date(now.getTime() - 2 * DAY_MS),
    notAfter: new Date(now.getTime() + 60 * DAY_MS),
  });
  const validSrv = await startTlsTestServer(validCert.keyPem, validCert.certPem);
  try {
    const target = buildSslTarget({ url: `https://127.0.0.1:${validSrv.port}`, warnDaysBeforeExpiry: 14 });
    const result = await checkSslTarget(target, { ca: validCert.certPem, now: () => now });

    assert.equal(result.success, true);
    assert.equal(result.isCheckError, undefined);
    assert.equal(result.metadata.condition, "valid");
    assert.equal(result.metadata.authorized, true);
    assert.ok((result.metadata.daysRemaining ?? 0) >= 59);
  } finally {
    await closeServer(validSrv.server);
  }

  const expiringCert = generateSelfSignedCert({
    commonName: "localhost",
    ipv4San: "127.0.0.1",
    notBefore: new Date(now.getTime() - 10 * DAY_MS),
    notAfter: new Date(now.getTime() + 5 * DAY_MS),
  });
  const expiringSrv = await startTlsTestServer(expiringCert.keyPem, expiringCert.certPem);
  try {
    const target = buildSslTarget({ url: `https://127.0.0.1:${expiringSrv.port}`, warnDaysBeforeExpiry: 14 });
    const result = await checkSslTarget(target, { ca: expiringCert.certPem, now: () => now });

    assert.equal(result.success, false);
    assert.equal(result.isCheckError, undefined);
    assert.equal(result.metadata.condition, "expiring_soon");
    assert.match(result.error ?? "", /expires in/);
  } finally {
    await closeServer(expiringSrv.server);
  }

  const expiredCert = generateSelfSignedCert({
    commonName: "localhost",
    ipv4San: "127.0.0.1",
    notBefore: new Date(now.getTime() - 30 * DAY_MS),
    notAfter: new Date(now.getTime() - 2 * DAY_MS),
  });
  const expiredSrv = await startTlsTestServer(expiredCert.keyPem, expiredCert.certPem);
  try {
    const target = buildSslTarget({ url: `https://127.0.0.1:${expiredSrv.port}`, warnDaysBeforeExpiry: 14 });
    const result = await checkSslTarget(target, { ca: expiredCert.certPem, now: () => now });

    assert.equal(result.success, false);
    assert.equal(result.isCheckError, undefined);
    assert.equal(result.metadata.condition, "expired");
    assert.match(result.error ?? "", /expired/);
  } finally {
    await closeServer(expiredSrv.server);
  }

  const untrustedSrv = await startTlsTestServer(validCert.keyPem, validCert.certPem);
  try {
    const target = buildSslTarget({ url: `https://127.0.0.1:${untrustedSrv.port}`, warnDaysBeforeExpiry: 14 });
    const result = await checkSslTarget(target, { now: () => now });

    assert.equal(result.success, false);
    assert.equal(result.isCheckError, undefined);
    assert.equal(result.metadata.condition, "invalid");
    assert.equal(result.metadata.authorized, false);
  } finally {
    await closeServer(untrustedSrv.server);
  }
});

test("checkSslTarget differentiates TLS/connection failures as check_error instead of certificate issues", async () => {
  const plainServer = createHttpServer((_req, res) => {
    res.writeHead(200);
    res.end("not tls");
  });
  const port = await new Promise<number>((resolvePromise) => {
    plainServer.listen(0, "127.0.0.1", () => {
      const address = plainServer.address();
      resolvePromise(typeof address === "object" && address ? address.port : 0);
    });
  });

  try {
    const plainResult = await checkSslTarget(buildSslTarget({ url: `https://127.0.0.1:${port}`, timeoutMs: 2000 }));
    assert.equal(plainResult.success, false);
    assert.equal(plainResult.isCheckError, true);
    assert.equal(plainResult.metadata.condition, "check_error");
  } finally {
    await closeServer(plainServer);
  }

  const refusedResult = await checkSslTarget(buildSslTarget({ url: `https://127.0.0.1:${port}`, timeoutMs: 2000 }));
  assert.equal(refusedResult.success, false);
  assert.equal(refusedResult.isCheckError, true);
  assert.equal(refusedResult.metadata.condition, "check_error");
  assert.match(refusedResult.error ?? "", /connection refused/);

  const acceptedSockets = new Set<{ destroy(): void }>();
  const silentTcpServer = createNetServer((socket) => {
    acceptedSockets.add(socket);
    socket.once("close", () => acceptedSockets.delete(socket));
  });
  const silentPort = await new Promise<number>((resolvePromise) => {
    silentTcpServer.listen(0, "127.0.0.1", () => {
      const address = silentTcpServer.address();
      resolvePromise(typeof address === "object" && address ? address.port : 0);
    });
  });
  try {
    const timedOutResult = await checkSslTarget(buildSslTarget({ url: `https://127.0.0.1:${silentPort}`, timeoutMs: 80 }));
    assert.equal(timedOutResult.success, false);
    assert.equal(timedOutResult.isCheckError, true);
    assert.equal(timedOutResult.metadata.condition, "check_error");
    assert.match(timedOutResult.error ?? "", /timed out/);
  } finally {
    for (const socket of acceptedSockets) {
      socket.destroy();
    }
    await closeServer(silentTcpServer);
  }

  delete process.env.SSL_MISSING_URL_ENV;
  const missingEnvResult = await checkSslTarget(
    buildSslTarget({ url: undefined, urlEnv: "SSL_MISSING_URL_ENV" })
  );
  assert.equal(missingEnvResult.success, false);
  assert.equal(missingEnvResult.isCheckError, true);
  assert.equal(missingEnvResult.metadata.condition, "check_error");
});

test("SSL escalation (expiring_soon -> expired) replaces pending delivery, /status uses condition emoji, and Discord formats SSL embeds", async () => {
  const target = buildSslTarget({ failureThreshold: 2 });
  const store = new StateStore();
  store.recordCheckResult(target, {
    targetId: target.id,
    success: true,
    checkedAt: new Date(0),
    durationMs: 10,
    metadata: { condition: "valid", daysRemaining: 60 },
  });
  store.recordCheckResult(target, {
    targetId: target.id,
    success: false,
    checkedAt: new Date(1000),
    durationMs: 10,
    error: "SSL certificate expired",
    metadata: { condition: "expired", daysRemaining: -1 },
  });
  assert.match(buildStatusResponse("Monitora", [target], store, new Date(1000)), /🔴 Example HTTPS\nSSL · EXPIRED/);

  let shouldFail = true;
  const deliveredConditions: string[] = [];
  const delivery = new AlertDeliveryService(
    async (_t, event) => {
      if (shouldFail) {
        return { success: false, permanent: false, error: "503" };
      }
      if (event.type === "SSL_ALERT") {
        deliveredConditions.push(event.metadata.condition);
      }
      return { success: true };
    },
    store,
    { maxAttempts: 1, maxDelayMs: 1000, sleep: async () => {}, now: () => new Date(10_000) }
  );

  await delivery.deliver(target, {
    type: "SSL_ALERT",
    targetId: target.id,
    targetName: target.name,
    occurredAt: new Date(1000),
    message: "expiring soon",
    metadata: { condition: "expiring_soon", daysRemaining: 3 },
  });
  assert.equal(delivery.getPendingDeliveries().length, 1);

  shouldFail = false;
  await delivery.deliver(target, {
    type: "SSL_ALERT",
    targetId: target.id,
    targetName: target.name,
    occurredAt: new Date(2000),
    message: "expired",
    metadata: { condition: "expired", daysRemaining: -1 },
  });
  assert.deepEqual(deliveredConditions, ["expired"]);
  assert.equal(delivery.getPendingDeliveries().length, 0);

  process.env.DISCORD_WEBHOOK_MAIN = `https://discord.com/api/webhooks/123456789012345678/${"b".repeat(68)}`;
  const sendMock = mock.method(WebhookClient.prototype, "send", async () => ({}) as never);
  mock.method(WebhookClient.prototype, "destroy", () => {});
  try {
    await sendAlertToDiscord(target, {
      type: "SSL_ALERT",
      targetId: target.id,
      targetName: target.name,
      occurredAt: new Date(2026, 5, 1, 10, 0, 0),
      message: "expiring",
      metadata: { condition: "expiring_soon", daysRemaining: 5, validTo: "2026-06-06T00:00:00.000Z" },
    });
    await sendAlertToDiscord(target, {
      type: "SSL_RECOVERED",
      targetId: target.id,
      targetName: target.name,
      occurredAt: new Date(2026, 5, 2, 10, 0, 0),
      message: "renewed",
      metadata: { daysRemaining: 90, validTo: "2026-09-01T00:00:00.000Z" },
    });

    const alertEmbed = (
      sendMock.mock.calls[0].arguments[0] as { embeds: { toJSON(): Record<string, unknown> }[] }
    ).embeds[0].toJSON() as { title?: string };
    const recoveredEmbed = (
      sendMock.mock.calls[1].arguments[0] as { embeds: { toJSON(): Record<string, unknown> }[] }
    ).embeds[0].toJSON() as { title?: string };

    assert.equal(alertEmbed.title, "🟠 SSL Certificate Expiring Soon");
    assert.equal(recoveredEmbed.title, "🟢 SSL Certificate Renewed");
  } finally {
    mock.restoreAll();
    delete process.env.DISCORD_WEBHOOK_MAIN;
  }
});

test("SSL alerts send at most once per day per target+condition, survive restarts via SQLite, escalate on condition change, and emit SSL_RECOVERED on renewal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "monitora-ssl-persist-"));
  const dbPath = join(dir, "monitora.db");
  const target = buildSslTarget();
  const targetsById = new Map([[target.id, target]]);

  try {
    const day1 = new Date("2026-06-01T10:00:00.000Z");
    const sentRun1: AlertEvent[] = [];

    const db1 = openSqliteDatabase(dbPath);
    try {
      const repo1 = new PersistenceRepository(db1.db);
      const store1 = new StateStore({
        initialStates: repo1.loadAllTargetStates(),
        onStateChange: (state) => repo1.saveTargetState(state),
      });
      hydrateSslMarkersIntoStateStore(store1, repo1);

      let currentNow = day1;
      const delivery1 = new AlertDeliveryService(
        async (_t, event) => {
          sentRun1.push(event);
          return { success: true };
        },
        store1,
        {
          now: () => currentNow,
          onDelivered: (dedupKey, targetId, event, deliveredAt) => {
            repo1.saveDeliveredAlertKey(dedupKey, targetId, event.type, deliveredAt);
            persistDeliveredSslMarker(repo1, targetId, event, deliveredAt);
          },
        }
      );

      processCheckResult(
        store1,
        delivery1,
        targetsById,
        target,
        {
          targetId: target.id,
          success: false,
          checkedAt: day1,
          durationMs: 25,
          error: "SSL certificate expires in 10 day(s)",
          metadata: { condition: "expiring_soon", daysRemaining: 10, validTo: "2026-06-11T00:00:00.000Z" },
        },
        day1,
        repo1
      );
      await delivery1.whenIdle();
      assert.equal(sentRun1.length, 1);
      assert.equal(sentRun1[0].type, "SSL_ALERT");

      const statusText = buildStatusResponse("Monitora", [target], store1, day1);
      assert.match(statusText, /SSL · expiring in 10d/);
    } finally {
      db1.close();
    }

    const db2 = openSqliteDatabase(dbPath);
    try {
      const repo2 = new PersistenceRepository(db2.db);
      const store2 = new StateStore({
        initialStates: repo2.loadAllTargetStates(),
        onStateChange: (state) => repo2.saveTargetState(state),
      });
      hydrateSslMarkersIntoStateStore(store2, repo2);

      const sentRun2: AlertEvent[] = [];
      let currentNow = new Date(day1.getTime() + 6 * 3_600_000);
      const delivery2 = new AlertDeliveryService(
        async (_t, event) => {
          sentRun2.push(event);
          return { success: true };
        },
        store2,
        {
          now: () => currentNow,
          onDelivered: (dedupKey, targetId, event, deliveredAt) => {
            repo2.saveDeliveredAlertKey(dedupKey, targetId, event.type, deliveredAt);
            persistDeliveredSslMarker(repo2, targetId, event, deliveredAt);
          },
        }
      );

      processCheckResult(
        store2,
        delivery2,
        targetsById,
        target,
        {
          targetId: target.id,
          success: false,
          checkedAt: currentNow,
          durationMs: 25,
          error: "SSL certificate expires in 10 day(s)",
          metadata: { condition: "expiring_soon", daysRemaining: 10, validTo: "2026-06-11T00:00:00.000Z" },
        },
        currentNow,
        repo2
      );
      await delivery2.whenIdle();
      assert.equal(sentRun2.length, 0);

      currentNow = new Date(day1.getTime() + 25 * 3_600_000);
      processCheckResult(
        store2,
        delivery2,
        targetsById,
        target,
        {
          targetId: target.id,
          success: false,
          checkedAt: currentNow,
          durationMs: 25,
          error: "SSL certificate expires in 9 day(s)",
          metadata: { condition: "expiring_soon", daysRemaining: 9, validTo: "2026-06-11T00:00:00.000Z" },
        },
        currentNow,
        repo2
      );
      await delivery2.whenIdle();
      assert.equal(sentRun2.length, 1);
      assert.equal(sentRun2[0].type, "SSL_ALERT");

      currentNow = new Date(day1.getTime() + 26 * 3_600_000);
      processCheckResult(
        store2,
        delivery2,
        targetsById,
        target,
        {
          targetId: target.id,
          success: false,
          checkedAt: currentNow,
          durationMs: 25,
          error: "SSL certificate expired",
          metadata: { condition: "expired", daysRemaining: -1, validTo: "2026-06-01T00:00:00.000Z" },
        },
        currentNow,
        repo2
      );
      await delivery2.whenIdle();
      assert.equal(sentRun2.length, 2);
      assert.equal(sentRun2[1].type, "SSL_ALERT");

      currentNow = new Date(day1.getTime() + 27 * 3_600_000);
      processCheckResult(
        store2,
        delivery2,
        targetsById,
        target,
        {
          targetId: target.id,
          success: true,
          checkedAt: currentNow,
          durationMs: 25,
          metadata: { condition: "valid", daysRemaining: 89, validTo: "2026-08-30T00:00:00.000Z" },
        },
        currentNow,
        repo2
      );
      await delivery2.whenIdle();
      assert.equal(sentRun2.length, 3);
      assert.equal(sentRun2[2].type, "SSL_RECOVERED");
    } finally {
      db2.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
