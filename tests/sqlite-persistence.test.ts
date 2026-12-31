import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { HostTarget, HttpTarget, LogTarget } from "../src/config/schema.js";
import {
  processCheckResult,
  resolveDatabasePath,
  resolveHistoryRetentionDays,
} from "../src/index.js";
import { LogMonitor } from "../src/logs/log-monitor.js";
import { AlertDeliveryService, buildAlertDedupKey } from "../src/monitoring/alert-delivery.js";
import { StateStore } from "../src/monitoring/state-store.js";
import { openSqliteDatabase, StorageError } from "../src/storage/database.js";
import { PersistenceRepository } from "../src/storage/repository.js";
import { HostMonitor } from "../src/system/host-metrics.js";
import type { AlertEvent } from "../src/types/index.js";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "monitora-sqlite-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function buildHttpTarget(overrides: Partial<HttpTarget> = {}): HttpTarget {
  return {
    id: "site-1",
    name: "Example Site",
    type: "http",
    enabled: true,
    intervalSeconds: 60,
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

function buildLogTarget(path: string, overrides: Partial<LogTarget> = {}): LogTarget {
  return {
    id: "log-1",
    name: "App Log",
    type: "log",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    path,
    patterns: ["ERROR"],
    ...overrides,
  };
}

function buildHostTarget(metricsUrl: string, overrides: Partial<HostTarget> = {}): HostTarget {
  return {
    id: "host-1",
    name: "Host 1",
    type: "host",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    metricsUrl,
    diskMountpoint: "/",
    cpuThresholdPercent: 90,
    ...overrides,
  };
}

function startMetricsServer(getBody: () => string): Promise<{ server: Server; url: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(getBody());
    });
    server.on("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        rejectPromise(new Error("failed to determine address"));
        return;
      }
      resolvePromise({ server, url: `http://127.0.0.1:${address.port}/metrics` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolvePromise) => server.close(() => resolvePromise()));
}

test("openSqliteDatabase runs migrations idempotently and rejects corrupted database files", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "nested", "monitora.db");

    const first = openSqliteDatabase(dbPath);
    assert.equal(first.schemaVersion, 1);
    first.close();

    const reopened = openSqliteDatabase(dbPath);
    assert.equal(reopened.schemaVersion, 1);
    reopened.close();

    const corruptPath = join(dir, "corrupt.db");
    await writeFile(corruptPath, "this is definitely not a valid sqlite database file!!!");
    assert.throws(() => openSqliteDatabase(corruptPath), StorageError);
  });
});

test("StateStore + PersistenceRepository recover DOWN state, downtime, and incidents across process restarts", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "monitora.db");
    const target = buildHttpTarget({ failureThreshold: 2, recoveryThreshold: 1, cooldownSeconds: 900 });
    const targetsById = new Map([[target.id, target]]);
    const sentBeforeRestart: AlertEvent[] = [];

    const db1 = openSqliteDatabase(dbPath);
    const repo1 = new PersistenceRepository(db1.db);
    const store1 = new StateStore({
      initialStates: repo1.loadAllTargetStates(),
      onStateChange: (state) => repo1.saveTargetState(state),
    });
    const delivery1 = new AlertDeliveryService(
      async (_t, event) => {
        sentBeforeRestart.push(event);
        return { success: true };
      },
      store1,
      {
        now: () => new Date(120_000),
        onDelivered: (dedupKey, targetId, eventType, deliveredAt) =>
          repo1.saveDeliveredAlertKey(dedupKey, targetId, eventType, deliveredAt),
      }
    );

    processCheckResult(
      store1,
      delivery1,
      targetsById,
      target,
      { targetId: target.id, success: true, checkedAt: new Date(0), durationMs: 20, metadata: { statusCode: 200 } },
      new Date(0),
      repo1
    );
    processCheckResult(
      store1,
      delivery1,
      targetsById,
      target,
      { targetId: target.id, success: false, checkedAt: new Date(60_000), durationMs: 50, error: "timeout", metadata: {} },
      new Date(60_000),
      repo1
    );
    processCheckResult(
      store1,
      delivery1,
      targetsById,
      target,
      { targetId: target.id, success: false, checkedAt: new Date(120_000), durationMs: 50, error: "timeout", metadata: {} },
      new Date(120_000),
      repo1
    );
    await delivery1.whenIdle();
    assert.equal(sentBeforeRestart.length, 1);
    assert.equal(sentBeforeRestart[0].type, "DOWN");
    db1.close();

    const db2 = openSqliteDatabase(dbPath);
    const repo2 = new PersistenceRepository(db2.db);
    const store2 = new StateStore({
      initialStates: repo2.loadAllTargetStates(),
      onStateChange: (state) => repo2.saveTargetState(state),
    });
    const sentAfterRestart: AlertEvent[] = [];
    const delivery2 = new AlertDeliveryService(
      async (_t, event) => {
        sentAfterRestart.push(event);
        return { success: true };
      },
      store2,
      {
        now: () => new Date(300_000),
        onDelivered: (dedupKey, targetId, eventType, deliveredAt) =>
          repo2.saveDeliveredAlertKey(dedupKey, targetId, eventType, deliveredAt),
      }
    );
    delivery2.restoreDeliveredKeys(repo2.loadDeliveredAlertKeys());
    delivery2.restorePendingDeliveries(repo2.loadPendingDeliveries());

    processCheckResult(
      store2,
      delivery2,
      targetsById,
      target,
      { targetId: target.id, success: false, checkedAt: new Date(180_000), durationMs: 50, error: "timeout", metadata: {} },
      new Date(180_000),
      repo2
    );
    await delivery2.whenIdle();
    assert.equal(sentAfterRestart.length, 0);

    processCheckResult(
      store2,
      delivery2,
      targetsById,
      target,
      { targetId: target.id, success: true, checkedAt: new Date(300_000), durationMs: 25, metadata: { statusCode: 200 } },
      new Date(300_000),
      repo2
    );
    await delivery2.whenIdle();

    assert.equal(sentAfterRestart.length, 1);
    assert.equal(sentAfterRestart[0].type, "RECOVERED");
    if (sentAfterRestart[0].type === "RECOVERED") {
      assert.equal(sentAfterRestart[0].metadata.downtimeMs, 240_000);
    }

    const incidents = repo2.getRecentIncidents(10, target.id);
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].status, "resolved");
    assert.equal(incidents[0].downtimeMs, 240_000);

    const uptime = repo2.getUptimeSummary(target.id, new Date(0));
    assert.equal(uptime.totalChecks, 5);
    assert.equal(uptime.successfulChecks, 2);
    assert.equal(uptime.uptimePercent, 40);

    db2.close();
  });
});

test("LogMonitor preserves reading offset and tail fingerprint across process restarts without replay or loss", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "monitora.db");
    const logPath = join(dir, "app.log");
    const target = buildLogTarget(logPath);

    await writeFile(logPath, "ERROR historical before boot\nINFO steady\n");

    const db1 = openSqliteDatabase(dbPath);
    const repo1 = new PersistenceRepository(db1.db);
    const monitor1 = new LogMonitor({
      initialStates: repo1.loadAllLogReadStates(),
      onStateChange: (targetId, readState) => repo1.saveLogReadState(targetId, readState),
    });

    const first = await monitor1.checkTarget(target);
    assert.equal(first.success, true);
    db1.close();

    await writeFile(logPath, "ERROR historical before boot\nINFO steady\nERROR written while monitora was offline\n");

    const db2 = openSqliteDatabase(dbPath);
    try {
      const repo2 = new PersistenceRepository(db2.db);
      const monitor2 = new LogMonitor({
        initialStates: repo2.loadAllLogReadStates(),
        onStateChange: (targetId, readState) => repo2.saveLogReadState(targetId, readState),
      });

      const afterRestart = await monitor2.checkTarget(target);
      assert.equal(afterRestart.success, false);
      assert.equal(afterRestart.metadata.matchCount, 1);
      assert.equal(afterRestart.metadata.matchedLine, "ERROR written while monitora was offline");

      const secondAfterRestart = await monitor2.checkTarget(target);
      assert.equal(secondAfterRestart.success, true);
      assert.equal(secondAfterRestart.metadata.matchCount, 0);
    } finally {
      db2.close();
    }
  });
});

test("HostMonitor preserves CPU baseline across process restarts and computes cpuPercent on the first scrape", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "monitora.db");
    let body = `
node_cpu_seconds_total{cpu="0",mode="idle"} 1000
node_cpu_seconds_total{cpu="0",mode="user"} 100
node_memory_MemTotal_bytes 1000
node_memory_MemAvailable_bytes 500
`;
    const { server, url } = await startMetricsServer(() => body);

    try {
      const target = buildHostTarget(url);

      const db1 = openSqliteDatabase(dbPath);
      const repo1 = new PersistenceRepository(db1.db);
      const host1 = new HostMonitor({
        initialSnapshots: repo1.loadAllCpuSnapshots(),
        onSnapshotChange: (targetId, snapshot) => repo1.saveCpuSnapshot(targetId, snapshot),
      });

      const first = await host1.checkTarget(target);
      assert.equal(first.metadata.cpuPercent, undefined);
      db1.close();

      body = `
node_cpu_seconds_total{cpu="0",mode="idle"} 1050
node_cpu_seconds_total{cpu="0",mode="user"} 150
node_memory_MemTotal_bytes 1000
node_memory_MemAvailable_bytes 500
`;

      const db2 = openSqliteDatabase(dbPath);
      const repo2 = new PersistenceRepository(db2.db);
      const host2 = new HostMonitor({
        initialSnapshots: repo2.loadAllCpuSnapshots(),
        onSnapshotChange: (targetId, snapshot) => repo2.saveCpuSnapshot(targetId, snapshot),
      });

      const afterRestart = await host2.checkTarget(target);
      assert.equal(afterRestart.metadata.cpuPercent, 50);
      db2.close();
    } finally {
      await closeServer(server);
    }
  });
});

test("AlertDeliveryService persists pending retries across restarts and avoids duplicate sends", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "monitora.db");
    const target = buildHttpTarget();
    const targetsById = new Map([[target.id, target]]);
    const event: AlertEvent = {
      type: "DOWN",
      targetId: target.id,
      targetName: target.name,
      occurredAt: new Date(10_000),
      message: "Example Site is DOWN",
      metadata: { consecutiveFailures: 2, lastError: "timeout" },
    };

    const db1 = openSqliteDatabase(dbPath);
    const repo1 = new PersistenceRepository(db1.db);
    const store1 = new StateStore({
      initialStates: repo1.loadAllTargetStates(),
      onStateChange: (state) => repo1.saveTargetState(state),
    });
    store1.recordCheckResult(target, {
      targetId: target.id,
      success: false,
      checkedAt: new Date(10_000),
      durationMs: 10,
      metadata: {},
    });

    const delivery1 = new AlertDeliveryService(
      async () => ({ success: false, permanent: false, error: "503" }),
      store1,
      {
        maxAttempts: 1,
        maxDelayMs: 5000,
        sleep: async () => {},
        now: () => new Date(10_000),
        onPendingChange: (lockKey, pending) => repo1.savePendingDelivery(lockKey, pending),
        onPendingDelete: (lockKey) => repo1.deletePendingDelivery(lockKey),
        onDelivered: (dedupKey, targetId, eventType, deliveredAt) =>
          repo1.saveDeliveredAlertKey(dedupKey, targetId, eventType, deliveredAt),
      }
    );

    const outcome1 = await delivery1.deliver(target, event);
    assert.equal(outcome1, "queued_for_retry");
    assert.equal(repo1.loadPendingDeliveries().length, 1);
    db1.close();

    const db2 = openSqliteDatabase(dbPath);
    const repo2 = new PersistenceRepository(db2.db);
    const store2 = new StateStore({
      initialStates: repo2.loadAllTargetStates(),
      onStateChange: (state) => repo2.saveTargetState(state),
    });
    let deliveredCount = 0;

    const delivery2 = new AlertDeliveryService(
      async () => {
        deliveredCount++;
        return { success: true };
      },
      store2,
      {
        now: () => new Date(20_000),
        onPendingChange: (lockKey, pending) => repo2.savePendingDelivery(lockKey, pending),
        onPendingDelete: (lockKey) => repo2.deletePendingDelivery(lockKey),
        onDelivered: (dedupKey, targetId, eventType, deliveredAt) =>
          repo2.saveDeliveredAlertKey(dedupKey, targetId, eventType, deliveredAt),
      }
    );
    delivery2.restoreDeliveredKeys(repo2.loadDeliveredAlertKeys());
    delivery2.restorePendingDeliveries(repo2.loadPendingDeliveries());

    await delivery2.retryDueDeliveries(targetsById);
    assert.equal(deliveredCount, 1);
    assert.equal(repo2.loadPendingDeliveries().length, 0);
    assert.ok(repo2.loadDeliveredAlertKeys().includes(buildAlertDedupKey(event)));

    const duplicateOutcome = await delivery2.deliver(target, event);
    assert.equal(duplicateOutcome, "deduplicated");
    assert.equal(deliveredCount, 1);

    db2.close();
  });
});

test("PersistenceRepository.pruneExpiredRecords deletes expired history while keeping recent records and open incidents", async () => {
  const opened = openSqliteDatabase(":memory:");
  try {
    const repo = new PersistenceRepository(opened.db);
    const now = new Date("2026-06-01T00:00:00.000Z");
    const dayMs = 86_400_000;

    repo.recordCheckHistory({
      targetId: "site-1",
      success: true,
      checkedAt: new Date(now.getTime() - 40 * dayMs),
      durationMs: 10,
      metadata: {},
    });
    repo.recordCheckHistory({
      targetId: "site-1",
      success: true,
      checkedAt: new Date(now.getTime() - 5 * dayMs),
      durationMs: 15,
      metadata: {},
    });

    repo.saveDeliveredAlertKey("old-key", "site-1", "DOWN", new Date(now.getTime() - 40 * dayMs));
    repo.saveDeliveredAlertKey("recent-key", "site-1", "DOWN", new Date(now.getTime() - 2 * dayMs));

    repo.openIncident("site-1", new Date(now.getTime() - 120 * dayMs), "old outage");
    repo.resolveIncident("site-1", new Date(now.getTime() - 100 * dayMs), 20 * dayMs);
    repo.openIncident("site-2", new Date(now.getTime() - 120 * dayMs), "still open");

    const pruned = repo.pruneExpiredRecords(now, 35);

    assert.equal(pruned.deletedCheckHistory, 1);
    assert.equal(pruned.deletedDeliveredKeys, 1);
    assert.equal(pruned.deletedIncidents, 1);

    assert.equal(repo.getCheckHistory("site-1", new Date(0)).length, 1);
    assert.deepEqual(repo.loadDeliveredAlertKeys(), ["recent-key"]);
    const remainingIncidents = repo.getRecentIncidents(10);
    assert.equal(remainingIncidents.length, 1);
    assert.equal(remainingIncidents[0].targetId, "site-2");
    assert.equal(remainingIncidents[0].status, "open");
  } finally {
    opened.close();
  }
});

test("resolveDatabasePath and resolveHistoryRetentionDays handle defaults and validation", () => {
  assert.match(resolveDatabasePath({}), /data[\\/]monitora\.db$/);
  assert.equal(resolveDatabasePath({ MONITORA_DB_PATH: "/app/data/custom.db" }), "/app/data/custom.db");

  assert.equal(resolveHistoryRetentionDays({}), 35);
  assert.equal(resolveHistoryRetentionDays({ MONITORA_HISTORY_RETENTION_DAYS: "60" }), 60);
  assert.throws(() => resolveHistoryRetentionDays({ MONITORA_HISTORY_RETENTION_DAYS: "0" }));
  assert.throws(() => resolveHistoryRetentionDays({ MONITORA_HISTORY_RETENTION_DAYS: "abc" }));
});

test("PersistenceRepository.getCheckHistory returns the most recent records in chronological order when limited", () => {
  const opened = openSqliteDatabase(":memory:");
  try {
    const repo = new PersistenceRepository(opened.db);
    for (let index = 1; index <= 5; index++) {
      repo.recordCheckHistory({
        targetId: "site-1",
        success: true,
        checkedAt: new Date(index * 1000),
        durationMs: index * 10,
        metadata: {},
      });
    }

    const recent = repo.getCheckHistory("site-1", new Date(0), 2);
    assert.deepEqual(
      recent.map((entry) => entry.durationMs),
      [40, 50]
    );
  } finally {
    opened.close();
  }
});

test("pendingLogSummary, alert markers, and paused targets survive process restarts", async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, "monitora.db");

    const db1 = openSqliteDatabase(dbPath);
    try {
      const repo1 = new PersistenceRepository(db1.db);
      const store1 = new StateStore({ onStateChange: (state) => repo1.saveTargetState(state) });
      store1.accumulateLogMatches(
        "log-1",
        { matchCount: 3, matchedPattern: "ERROR", matchedLine: "ERROR persisted", patternCounts: { ERROR: 3 } },
        new Date(60_000)
      );
      repo1.saveAlertMarker("ssl:site-1:expiring", "site-1", new Date(100_000), { daysRemaining: 7 });
      repo1.savePausedTarget("site-1", true, new Date(120_000), "admin-1");
    } finally {
      db1.close();
    }

    const db2 = openSqliteDatabase(dbPath);
    try {
      const repo2 = new PersistenceRepository(db2.db);
      const store2 = new StateStore({ initialStates: repo2.loadAllTargetStates() });
      const summary = store2.getState("log-1")?.pendingLogSummary;

      assert.equal(summary?.totalMatches, 3);
      assert.deepEqual(summary?.patternCounts, { ERROR: 3 });
      assert.equal(summary?.sampleLine, "ERROR persisted");

      const marker = repo2.getAlertMarker("ssl:site-1:expiring");
      assert.deepEqual(marker?.lastSentAt, new Date(100_000));
      assert.deepEqual(marker?.metadata, { daysRemaining: 7 });

      assert.equal(repo2.loadPausedTargetIds().has("site-1"), true);
    } finally {
      db2.close();
    }
  });
});

test("processCheckResult continues working in memory when SQLite write fails at runtime", async () => {
  const opened = openSqliteDatabase(":memory:");
  const repo = new PersistenceRepository(opened.db);
  opened.close();

  const target = buildHttpTarget();
  const targetsById = new Map([[target.id, target]]);
  const store = new StateStore();
  const delivery = new AlertDeliveryService(async () => ({ success: true }), store);

  processCheckResult(
    store,
    delivery,
    targetsById,
    target,
    { targetId: target.id, success: true, checkedAt: new Date(1000), durationMs: 25, metadata: { statusCode: 200 } },
    new Date(1000),
    repo
  );
  await delivery.whenIdle();

  assert.equal(store.getState(target.id)?.status, "UP");
  assert.equal(store.getState(target.id)?.lastLatencyMs, 25);
});
