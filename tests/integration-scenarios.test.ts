import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, truncate, unlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { buildStatusResponse } from "../src/commands/status.js";
import { handleControlCommand, type MonitoringController } from "../src/commands/control.js";
import { ConfigReloader } from "../src/config/reloader.js";
import { parseMonitoraConfig, type HostTarget, type HttpTarget, type LogTarget, type SslTarget, type Target } from "../src/config/schema.js";
import { startHttpStatusServer } from "../src/http/server.js";
import { hydrateSslMarkersIntoStateStore, persistDeliveredSslMarker, processCheckResult } from "../src/index.js";
import { LogMonitor } from "../src/logs/log-monitor.js";
import { AlertDeliveryService } from "../src/monitoring/alert-delivery.js";
import { createDispatcher } from "../src/monitoring/dispatch.js";
import { checkHttpTarget } from "../src/monitoring/http-monitor.js";
import { Scheduler } from "../src/monitoring/scheduler.js";
import { checkSslTarget } from "../src/monitoring/ssl-monitor.js";
import { StateStore } from "../src/monitoring/state-store.js";
import type { NotificationChannel } from "../src/notifications/channels.js";
import { sendAlertToTelegram } from "../src/notifications/telegram.js";
import { openSqliteDatabase } from "../src/storage/database.js";
import { PersistenceRepository } from "../src/storage/repository.js";
import { HostMonitor } from "../src/system/host-metrics.js";
import type { AlertEvent } from "../src/types/index.js";
import { generateSelfSignedCert } from "./helpers/test-certs.js";

function certWithOffsetDays(notBeforeDays: number, notAfterDays: number) {
  const now = Date.now();
  const day = 86_400_000;
  return generateSelfSignedCert({
    commonName: "127.0.0.1",
    ipv4San: "127.0.0.1",
    notBefore: new Date(now + notBeforeDays * day),
    notAfter: new Date(now + notAfterDays * day),
  });
}

async function startMutableHttpServer(
  handler: (reqUrl: string) => { status: number; body: string }
): Promise<{ server: HttpServer; url: string; close: () => Promise<void> }> {
  const server = createHttpServer((req, res) => {
    const response = handler(req.url ?? "/");
    res.writeHead(response.status, { "Content-Type": "text/plain" });
    res.end(response.body);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    server,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

async function startTlsTestServer(
  cert: string,
  key: string
): Promise<{ server: HttpsServer; url: string; close: () => Promise<void> }> {
  const server = createHttpsServer({ cert, key }, (_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    server,
    url: `https://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function createSamplePrometheusMetrics(cpuIdle: number, cpuUser: number): string {
  return [
    `node_cpu_seconds_total{cpu="0",mode="idle"} ${cpuIdle}`,
    `node_cpu_seconds_total{cpu="0",mode="user"} ${cpuUser}`,
    `node_memory_MemTotal_bytes 1000000000`,
    `node_memory_MemAvailable_bytes 700000000`,
    `node_filesystem_size_bytes{device="rootfs",fstype="rootfs",mountpoint="/"} 1000000000`,
    `node_filesystem_avail_bytes{device="rootfs",fstype="rootfs",mountpoint="/"} 100000000`,
    `node_filesystem_size_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 1000000000`,
    `node_filesystem_avail_bytes{device="/dev/sda1",fstype="ext4",mountpoint="/"} 700000000`,
  ].join("\n");
}

test("Scenario 1 & 2: Clean startup, normal multi-type monitoring, SQLite persistence, and public HTTP status", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "monitora-int-12-"));
  const dbPath = path.join(dir, "monitora.db");
  const logPath = path.join(dir, "app.log");
  await writeFile(logPath, "INFO startup\n");

  let cpuTick = 0;
  const backend = await startMutableHttpServer((reqUrl) => {
    if (reqUrl === "/metrics") {
      cpuTick += 1;
      return { status: 200, body: createSamplePrometheusMetrics(cpuTick * 80, cpuTick * 20) };
    }
    return { status: 200, body: "healthy" };
  });

  const validCert = certWithOffsetDays(-1, 60);
  const tlsServer = await startTlsTestServer(validCert.certPem, validCert.keyPem);

  const openedDb = openSqliteDatabase(dbPath);
  const repository = new PersistenceRepository(openedDb.db);
  const stateStore = new StateStore({
    initialStates: repository.loadAllTargetStates(),
    onStateChange: (s) => repository.saveTargetState(s),
  });
  const logMonitor = new LogMonitor({
    initialStates: repository.loadAllLogReadStates(),
    onStateChange: (id, rs) => repository.saveLogReadState(id, rs),
  });
  const hostMonitor = new HostMonitor({
    initialSnapshots: repository.loadAllCpuSnapshots(),
    onSnapshotChange: (id, snap) => repository.saveCpuSnapshot(id, snap),
  });

  const httpTarget: HttpTarget = {
    id: "web-1",
    name: "Public Web",
    type: "http",
    enabled: true,
    public: true,
    url: `${backend.url}/health`,
    method: "GET",
    intervalSeconds: 60,
    timeoutMs: 3000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
  };
  const logTarget: LogTarget = {
    id: "log-1",
    name: "App Log",
    type: "log",
    enabled: true,
    public: false,
    path: logPath,
    patterns: ["ERROR"],
    intervalSeconds: 60,
    timeoutMs: 3000,
    failureThreshold: 1,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
  };
  const hostTarget: HostTarget = {
    id: "host-1",
    name: "Primary Host",
    type: "host",
    enabled: true,
    public: false,
    metricsUrl: `${backend.url}/metrics`,
    diskMountpoint: "/",
    cpuThresholdPercent: 85,
    memoryThresholdPercent: 90,
    diskThresholdPercent: 85,
    intervalSeconds: 60,
    timeoutMs: 3000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
  };
  const sslTarget: SslTarget = {
    id: "ssl-1",
    name: "Public TLS",
    type: "ssl",
    enabled: true,
    public: true,
    url: tlsServer.url,
    warnDaysBeforeExpiry: 14,
    intervalSeconds: 3600,
    timeoutMs: 3000,
    failureThreshold: 1,
    recoveryThreshold: 1,
    cooldownSeconds: 86400,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
  };

  const targets: Target[] = [httpTarget, logTarget, hostTarget, sslTarget];
  const targetsById = new Map(targets.map((t) => [t.id, t]));
  const delivered: AlertEvent[] = [];
  const alertDelivery = new AlertDeliveryService(
    async (_target, event) => {
      delivered.push(event);
      return { success: true };
    },
    stateStore
  );

  const httpServer = await startHttpStatusServer({
    port: 0,
    host: "127.0.0.1",
    monitorName: "Monitora",
    getTargets: () => targets,
    stateStore,
    repository,
    statusCacheTtlMs: 0,
  });

  try {
    assert.equal(openedDb.schemaVersion, 2);

    const healthBefore = await fetch(`http://127.0.0.1:${httpServer.port}/health`);
    assert.equal(healthBefore.status, 200);

    const statusBefore = (await (await fetch(`http://127.0.0.1:${httpServer.port}/api/status`)).json()) as {
      overallStatus: string;
      services: Array<{ id: string }>;
    };
    assert.equal(statusBefore.overallStatus, "unknown");
    assert.deepEqual(
      statusBefore.services.map((s) => s.id),
      ["web-1", "ssl-1"]
    );

    const dispatcher = createDispatcher({ logMonitor, hostMonitor });
    processCheckResult(stateStore, alertDelivery, targetsById, httpTarget, await dispatcher(httpTarget), new Date(), repository);
    processCheckResult(stateStore, alertDelivery, targetsById, logTarget, await dispatcher(logTarget), new Date(), repository);
    processCheckResult(stateStore, alertDelivery, targetsById, hostTarget, await dispatcher(hostTarget), new Date(), repository);
    processCheckResult(stateStore, alertDelivery, targetsById, hostTarget, await dispatcher(hostTarget), new Date(), repository);
    const sslRes = await checkSslTarget(sslTarget, { ca: validCert.certPem });
    processCheckResult(stateStore, alertDelivery, targetsById, sslTarget, sslRes, new Date(), repository);
    await alertDelivery.whenIdle();

    assert.equal(delivered.length, 0);
    assert.equal(stateStore.getState("web-1")?.status, "UP");
    assert.equal(stateStore.getState("host-1")?.status, "UP");
    const hostMeta = stateStore.getState("host-1")?.lastMetadata as { diskPercent?: number; cpuPercent?: number };
    assert.equal(hostMeta.diskPercent, 30);
    assert.equal(Math.round(hostMeta.cpuPercent ?? 0), 20);

    const statusAfter = (await (await fetch(`http://127.0.0.1:${httpServer.port}/api/status`)).json()) as {
      overallStatus: string;
      summary: { operationalServices: number; uptime24h: number };
    };
    assert.equal(statusAfter.overallStatus, "operational");
    assert.equal(statusAfter.summary.operationalServices, 2);
    assert.equal(statusAfter.summary.uptime24h, 100);

    const discordStatus = buildStatusResponse("Monitora", targets, stateStore);
    assert.match(discordStatus, /Public Web/);
    assert.match(discordStatus, /Primary Host/);
  } finally {
    await httpServer.close();
    await alertDelivery.stop();
    openedDb.close();
    await tlsServer.close();
    await backend.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Scenario 3, 4, 6 & 7: Outage -> Recovery, and Restart during Outage -> Recovery after Restart", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "monitora-int-3467-"));
  const dbPath = path.join(dir, "monitora.db");

  let serverHealthy = true;
  const backend = await startMutableHttpServer(() => ({
    status: serverHealthy ? 200 : 503,
    body: serverHealthy ? "ok" : "unavailable",
  }));

  const target: HttpTarget = {
    id: "api-1",
    name: "Core API",
    type: "http",
    enabled: true,
    public: true,
    url: backend.url,
    method: "GET",
    intervalSeconds: 60,
    timeoutMs: 3000,
    failureThreshold: 2,
    recoveryThreshold: 2,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
  };
  const targetsById = new Map<string, Target>([[target.id, target]]);
  const events: AlertEvent[] = [];

  try {
    const db1 = openSqliteDatabase(dbPath);
    const repo1 = new PersistenceRepository(db1.db);
    const store1 = new StateStore({
      initialStates: repo1.loadAllTargetStates(),
      onStateChange: (s) => repo1.saveTargetState(s),
    });
    const delivery1 = new AlertDeliveryService(
      async (_t, e) => {
        events.push(e);
        return { success: true };
      },
      store1,
      {
        onDelivered: (k, id, e, at) => repo1.saveDeliveredAlertKey(k, id, e.type, at),
      }
    );

    const t0 = new Date("2026-01-01T10:00:00.000Z");
    const t1 = new Date("2026-01-01T10:01:00.000Z");
    const t2 = new Date("2026-01-01T10:02:00.000Z");

    const okRes = { ...(await checkHttpTarget(target)), checkedAt: t0 };
    processCheckResult(store1, delivery1, targetsById, target, okRes, t0, repo1);
    assert.equal(store1.getState(target.id)?.status, "UP");

    serverHealthy = false;
    const fail1 = { ...(await checkHttpTarget(target)), checkedAt: t1 };
    processCheckResult(store1, delivery1, targetsById, target, fail1, t1, repo1);
    await delivery1.whenIdle();
    assert.equal(store1.getState(target.id)?.status, "UP");
    assert.equal(store1.getState(target.id)?.firstFailureAt?.getTime(), t1.getTime());
    assert.equal(events.length, 0);

    const fail2 = { ...(await checkHttpTarget(target)), checkedAt: t2 };
    processCheckResult(store1, delivery1, targetsById, target, fail2, t2, repo1);
    await delivery1.whenIdle();
    assert.equal(store1.getState(target.id)?.status, "DOWN");
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "DOWN");
    assert.equal(repo1.getRecentIncidentsForTargets([target.id]).length, 1);
    assert.equal(repo1.getRecentIncidentsForTargets([target.id])[0].status, "open");

    await delivery1.stop();
    db1.close();

    const db2 = openSqliteDatabase(dbPath);
    const repo2 = new PersistenceRepository(db2.db);
    const store2 = new StateStore({
      initialStates: repo2.loadAllTargetStates(),
      onStateChange: (s) => repo2.saveTargetState(s),
    });
    const delivery2 = new AlertDeliveryService(
      async (_t, e) => {
        events.push(e);
        return { success: true };
      },
      store2,
      {
        onDelivered: (k, id, e, at) => repo2.saveDeliveredAlertKey(k, id, e.type, at),
      }
    );
    delivery2.restoreDeliveredKeys(repo2.loadDeliveredAlertKeys());

    const t3 = new Date("2026-01-01T10:04:00.000Z");
    const fail3 = { ...(await checkHttpTarget(target)), checkedAt: t3 };
    processCheckResult(store2, delivery2, targetsById, target, fail3, t3, repo2);
    await delivery2.whenIdle();
    assert.equal(events.length, 1);
    assert.equal(repo2.getRecentIncidentsForTargets([target.id]).length, 1);

    serverHealthy = true;
    const t4 = new Date("2026-01-01T10:06:00.000Z");
    const t5 = new Date("2026-01-01T10:07:00.000Z");

    const rec1 = { ...(await checkHttpTarget(target)), checkedAt: t4 };
    processCheckResult(store2, delivery2, targetsById, target, rec1, t4, repo2);
    await delivery2.whenIdle();
    assert.equal(store2.getState(target.id)?.status, "DOWN");
    assert.equal(events.length, 1);

    const rec2 = { ...(await checkHttpTarget(target)), checkedAt: t5 };
    processCheckResult(store2, delivery2, targetsById, target, rec2, t5, repo2);
    await delivery2.whenIdle();
    assert.equal(store2.getState(target.id)?.status, "UP");
    assert.equal(events.length, 2);
    assert.equal(events[1].type, "RECOVERED");
    assert.equal(events[1].metadata.downtimeMs, t5.getTime() - t1.getTime());

    const incidents = repo2.getRecentIncidentsForTargets([target.id]);
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].status, "resolved");
    assert.equal(incidents[0].downtimeMs, t5.getTime() - t1.getTime());

    await delivery2.stop();
    db2.close();
  } finally {
    await backend.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Scenario 5: Write-ahead persistence, transient retry, and permanent 404 suppression without hammering", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "monitora-int-5-"));
  const dbPath = path.join(dir, "monitora.db");
  const openedDb = openSqliteDatabase(dbPath);
  const repository = new PersistenceRepository(openedDb.db);
  const stateStore = new StateStore();

  const target: HttpTarget = {
    id: "site-5",
    name: "Site 5",
    type: "http",
    enabled: true,
    url: "https://example.com",
    method: "GET",
    intervalSeconds: 60,
    timeoutMs: 3000,
    failureThreshold: 1,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
  };

  let nowMs = new Date("2026-01-01T12:00:00.000Z").getTime();
  let mode: "permanent" | "transient" | "ok" = "permanent";
  let sendCalls = 0;
  let pendingSnapshotsDuringSend = 0;

  const delivery = new AlertDeliveryService(
    async () => {
      sendCalls += 1;
      pendingSnapshotsDuringSend = repository.loadPendingDeliveries().length;
      if (mode === "permanent") {
        return { success: false, permanent: true, error: "Discord API rejected (status 404)" };
      }
      if (mode === "transient") {
        return { success: false, permanent: false, error: "503" };
      }
      return { success: true };
    },
    stateStore,
    {
      maxAttempts: 2,
      baseDelayMs: 1,
      maxDelayMs: 5,
      permanentFailureCooldownMs: 60_000,
      sleep: async () => {},
      now: () => new Date(nowMs),
      onPendingChange: (k, d) => repository.savePendingDelivery(k, d),
      onPendingDelete: (k) => repository.deletePendingDelivery(k),
      onDelivered: (k, id, e, at) => repository.saveDeliveredAlertKey(k, id, e.type, at),
    }
  );

  try {
    stateStore.recordCheckResult(target, {
      targetId: target.id,
      success: false,
      checkedAt: new Date(nowMs),
      durationMs: 10,
      error: "503",
      metadata: {},
    });

    const event1: AlertEvent = {
      type: "DOWN",
      targetId: target.id,
      targetName: target.name,
      occurredAt: new Date(nowMs),
      message: "down",
      metadata: { consecutiveFailures: 1, lastError: "503" },
    };

    const outcome1 = await delivery.deliver(target, event1);
    assert.equal(outcome1, "permanent_failure");
    assert.equal(pendingSnapshotsDuringSend, 1);
    assert.equal(sendCalls, 1);
    assert.equal(repository.loadPendingDeliveries().length, 0);
    assert.equal(stateStore.getState(target.id)?.lastAlertAt, undefined);

    nowMs += 5_000;
    const outcome2 = await delivery.deliver(target, { ...event1, occurredAt: new Date(nowMs) });
    assert.equal(outcome2, "permanent_failure");
    assert.equal(sendCalls, 1);

    delivery.clearPermanentFailureCooldowns();
    mode = "transient";
    nowMs += 5_000;
    const outcome3 = await delivery.deliver(target, { ...event1, occurredAt: new Date(nowMs) });
    assert.equal(outcome3, "queued_for_retry");
    assert.equal(repository.loadPendingDeliveries().length, 1);

    mode = "ok";
    nowMs += 10_000;
    await delivery.retryDueDeliveries(new Map([[target.id, target]]));
    assert.equal(repository.loadPendingDeliveries().length, 0);
    assert.ok(stateStore.getState(target.id)?.lastAlertAt !== undefined);
  } finally {
    await delivery.stop();
    openedDb.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Scenario 8: Log rotation (copytruncate + recreate), secret redaction, cooldown summary across restart, and CHECK_ERROR recovery", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "monitora-int-8-"));
  const dbPath = path.join(dir, "monitora.db");
  const logPath = path.join(dir, "service.log");
  await writeFile(logPath, "INFO old line\n");

  const target: LogTarget = {
    id: "app-log",
    name: "App Log",
    type: "log",
    enabled: true,
    path: logPath,
    patterns: ["ERROR", "FATAL"],
    intervalSeconds: 60,
    timeoutMs: 3000,
    failureThreshold: 1,
    recoveryThreshold: 1,
    cooldownSeconds: 300,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
  };
  const targetsById = new Map<string, Target>([[target.id, target]]);
  const events: AlertEvent[] = [];

  let currentNow = new Date("2026-01-01T08:00:00.000Z");

  try {
    const db1 = openSqliteDatabase(dbPath);
    const repo1 = new PersistenceRepository(db1.db);
    const store1 = new StateStore({
      initialStates: repo1.loadAllTargetStates(),
      onStateChange: (s) => repo1.saveTargetState(s),
    });
    const monitor1 = new LogMonitor({
      initialStates: repo1.loadAllLogReadStates(),
      onStateChange: (id, rs) => repo1.saveLogReadState(id, rs),
    });
    const delivery1 = new AlertDeliveryService(
      async (_t, e) => {
        events.push(e);
        return { success: true };
      },
      store1,
      { now: () => currentNow }
    );

    const t0 = new Date("2026-01-01T08:00:00.000Z");
    currentNow = t0;
    processCheckResult(store1, delivery1, targetsById, target, await monitor1.checkTarget(target), t0, repo1);
    assert.equal(events.length, 0);

    await appendFile(logPath, "ERROR failed auth Authorization: Bearer super-secret-jwt-123 password=mysecret\n");
    const t1 = new Date("2026-01-01T08:01:00.000Z");
    currentNow = t1;
    processCheckResult(store1, delivery1, targetsById, target, await monitor1.checkTarget(target), t1, repo1);
    await delivery1.whenIdle();

    assert.equal(events.length, 1);
    assert.equal(events[0].type, "LOG_MATCH");
    assert.doesNotMatch(events[0].metadata.matchedLine ?? "", /super-secret-jwt-123/);
    assert.doesNotMatch(events[0].metadata.matchedLine ?? "", /mysecret/);
    assert.match(events[0].metadata.matchedLine ?? "", /\[REDACTED\]/);

    await truncate(logPath, 0);
    await appendFile(logPath, "FATAL crash after copytruncate\nERROR secondary failure\n");
    const t2 = new Date("2026-01-01T08:02:00.000Z");
    currentNow = t2;
    processCheckResult(store1, delivery1, targetsById, target, await monitor1.checkTarget(target), t2, repo1);
    await delivery1.whenIdle();
    assert.equal(events.length, 1);
    assert.equal(store1.getState(target.id)?.pendingLogSummary?.totalMatches, 2);

    await delivery1.stop();
    db1.close();

    const db2 = openSqliteDatabase(dbPath);
    const repo2 = new PersistenceRepository(db2.db);
    const store2 = new StateStore({
      initialStates: repo2.loadAllTargetStates(),
      onStateChange: (s) => repo2.saveTargetState(s),
    });
    const monitor2 = new LogMonitor({
      initialStates: repo2.loadAllLogReadStates(),
      onStateChange: (id, rs) => repo2.saveLogReadState(id, rs),
    });
    const delivery2 = new AlertDeliveryService(
      async (_t, e) => {
        events.push(e);
        return { success: true };
      },
      store2,
      { now: () => currentNow }
    );

    const t3 = new Date("2026-01-01T08:07:00.000Z");
    currentNow = t3;
    processCheckResult(store2, delivery2, targetsById, target, await monitor2.checkTarget(target), t3, repo2);
    await delivery2.whenIdle();
    assert.equal(events.length, 2);
    assert.equal(events[1].type, "LOG_MATCH");
    assert.equal(events[1].metadata.isCooldownSummary, true);
    assert.equal(events[1].metadata.matchCount, 2);

    await unlink(logPath);
    const t4 = new Date("2026-01-01T08:08:00.000Z");
    currentNow = t4;
    processCheckResult(store2, delivery2, targetsById, target, await monitor2.checkTarget(target), t4, repo2);
    await delivery2.whenIdle();
    assert.equal(events[2].type, "CHECK_ERROR");

    await writeFile(logPath, "INFO recreated\n");
    const t5 = new Date("2026-01-01T08:09:00.000Z");
    currentNow = t5;
    processCheckResult(store2, delivery2, targetsById, target, await monitor2.checkTarget(target), t5, repo2);
    await delivery2.whenIdle();
    assert.equal(events[3].type, "CHECK_RECOVERED");

    await delivery2.stop();
    db2.close();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Scenario 9: SSL expiring soon -> daily limit across restart -> expired escalation & accurate incident -> renewal recovery", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "monitora-int-9-"));
  const dbPath = path.join(dir, "monitora.db");

  const expiringCert = certWithOffsetDays(-10, 5);
  const expiredCert = certWithOffsetDays(-40, -2);
  const renewedCert = certWithOffsetDays(-1, 75);

  const sExpiring = await startTlsTestServer(expiringCert.certPem, expiringCert.keyPem);
  const sExpired = await startTlsTestServer(expiredCert.certPem, expiredCert.keyPem);
  const sRenewed = await startTlsTestServer(renewedCert.certPem, renewedCert.keyPem);

  const baseTarget: SslTarget = {
    id: "checkout-ssl",
    name: "Checkout SSL",
    type: "ssl",
    enabled: true,
    public: true,
    url: sExpiring.url,
    warnDaysBeforeExpiry: 14,
    intervalSeconds: 3600,
    timeoutMs: 3000,
    failureThreshold: 1,
    recoveryThreshold: 1,
    cooldownSeconds: 86400,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
  };
  const events: AlertEvent[] = [];

  try {
    const db1 = openSqliteDatabase(dbPath);
    const repo1 = new PersistenceRepository(db1.db);
    const store1 = new StateStore({
      initialStates: repo1.loadAllTargetStates(),
      onStateChange: (s) => repo1.saveTargetState(s),
    });
    hydrateSslMarkersIntoStateStore(store1, repo1);
    const delivery1 = new AlertDeliveryService(
      async (_t, e) => {
        events.push(e);
        return { success: true };
      },
      store1,
      {
        onDelivered: (k, id, e, at, isFirst) => {
          repo1.saveDeliveredAlertKey(k, id, e.type, at);
          if (isFirst) {
            persistDeliveredSslMarker(repo1, id, e, at);
          }
        },
      }
    );

    const tDay1 = new Date();
    const resExpSoon = await checkSslTarget(baseTarget, { ca: expiringCert.certPem, now: () => tDay1 });
    processCheckResult(store1, delivery1, new Map([[baseTarget.id, baseTarget]]), baseTarget, resExpSoon, tDay1, repo1);
    await delivery1.whenIdle();

    assert.equal(events.length, 1);
    assert.equal(events[0].type, "SSL_ALERT");
    assert.equal(events[0].metadata.condition, "expiring_soon");
    assert.equal(repo1.getRecentIncidentsForTargets([baseTarget.id]).length, 0);

    await delivery1.stop();
    db1.close();

    const db2 = openSqliteDatabase(dbPath);
    const repo2 = new PersistenceRepository(db2.db);
    const store2 = new StateStore({
      initialStates: repo2.loadAllTargetStates(),
      onStateChange: (s) => repo2.saveTargetState(s),
    });
    hydrateSslMarkersIntoStateStore(store2, repo2);
    const delivery2 = new AlertDeliveryService(
      async (_t, e) => {
        events.push(e);
        return { success: true };
      },
      store2,
      {
        onDelivered: (k, id, e, at, isFirst) => {
          repo2.saveDeliveredAlertKey(k, id, e.type, at);
          if (isFirst) {
            persistDeliveredSslMarker(repo2, id, e, at);
          }
        },
      }
    );

    const tSameDay = new Date(tDay1.getTime() + 60 * 60_000);
    const resExpSoon2 = await checkSslTarget(baseTarget, { ca: expiringCert.certPem, now: () => tSameDay });
    processCheckResult(store2, delivery2, new Map([[baseTarget.id, baseTarget]]), baseTarget, resExpSoon2, tSameDay, repo2);
    await delivery2.whenIdle();
    assert.equal(events.length, 1);

    const tExpired = new Date(tDay1.getTime() + 2 * 60 * 60_000);
    const expiredTarget: SslTarget = { ...baseTarget, url: sExpired.url };
    const resExpired = await checkSslTarget(expiredTarget, { ca: expiredCert.certPem, now: () => tExpired });
    processCheckResult(
      store2,
      delivery2,
      new Map([[expiredTarget.id, expiredTarget]]),
      expiredTarget,
      resExpired,
      tExpired,
      repo2
    );
    await delivery2.whenIdle();

    assert.equal(events.length, 2);
    assert.equal(events[1].type, "SSL_ALERT");
    assert.equal(events[1].metadata.condition, "expired");
    const openIncidents = repo2.getRecentIncidentsForTargets([baseTarget.id]);
    assert.equal(openIncidents.length, 1);
    assert.equal(openIncidents[0].status, "open");
    assert.equal(openIncidents[0].startedAt.getTime(), tExpired.getTime());

    const tRenewed = new Date(tExpired.getTime() + 30 * 60_000);
    const renewedTarget: SslTarget = { ...baseTarget, url: sRenewed.url };
    const resRenewed = await checkSslTarget(renewedTarget, { ca: renewedCert.certPem, now: () => tRenewed });
    processCheckResult(
      store2,
      delivery2,
      new Map([[renewedTarget.id, renewedTarget]]),
      renewedTarget,
      resRenewed,
      tRenewed,
      repo2
    );
    await delivery2.whenIdle();

    assert.equal(events.length, 3);
    assert.equal(events[2].type, "SSL_RECOVERED");
    const resolvedIncidents = repo2.getRecentIncidentsForTargets([baseTarget.id]);
    assert.equal(resolvedIncidents[0].status, "resolved");

    await delivery2.stop();
    db2.close();
  } finally {
    await sExpiring.close();
    await sExpired.close();
    await sRenewed.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Scenario 10: Config hot-reload without restart discards stale in-flight results and preserves config on invalid edits", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "monitora-int-10-"));
  const cfgPath = path.join(dir, "targets.json");
  process.env.INT10_WEBHOOK = "https://discord.com/api/webhooks/123456/abcdef";

  const makeCfg = (targets: unknown[]) =>
    JSON.stringify({
      version: 1,
      defaults: {
        intervalSeconds: 30,
        timeoutMs: 3000,
        failureThreshold: 2,
        recoveryThreshold: 1,
        cooldownSeconds: 60,
      },
      targets,
    });

  const initialRaw = makeCfg([
    {
      id: "svc-a",
      name: "Service A",
      type: "http",
      enabled: true,
      url: "https://old.example.com",
      discordWebhookEnv: "INT10_WEBHOOK",
    },
  ]);
  await writeFile(cfgPath, initialRaw);

  const initialConfig = parseMonitoraConfig(JSON.parse(initialRaw));
  const deliveredResults: Array<{ id: string; url?: string }> = [];
  let releaseOldCheck: (() => void) | undefined;
  let oldCheckStarted!: () => void;
  const oldStartedPromise = new Promise<void>((r) => {
    oldCheckStarted = r;
  });

  const scheduler = new Scheduler(
    initialConfig.targets,
    async (target) => {
      if (target.type === "http" && target.url === "https://old.example.com") {
        oldCheckStarted();
        await new Promise<void>((r) => {
          releaseOldCheck = r;
        });
      }
      return {
        targetId: target.id,
        success: true,
        checkedAt: new Date(),
        durationMs: 10,
        metadata: {},
      };
    },
    {
      onResult: (target) => {
        deliveredResults.push({ id: target.id, url: target.type === "http" ? target.url : undefined });
      },
    }
  );

  const reloadErrors: string[] = [];
  const reloader = new ConfigReloader({
    configPath: cfgPath,
    initialConfig,
    onReload: (next) => {
      scheduler.updateTargets(next.targets);
    },
    onError: (msg) => reloadErrors.push(msg),
  });

  try {
    scheduler.start();
    await oldStartedPromise;

    await writeFile(
      cfgPath,
      makeCfg([
        {
          id: "svc-a",
          name: "Service A",
          type: "http",
          enabled: true,
          url: "https://new.example.com",
          discordWebhookEnv: "INT10_WEBHOOK",
        },
        {
          id: "svc-b",
          name: "Service B",
          type: "http",
          enabled: true,
          url: "https://b.example.com",
          discordWebhookEnv: "INT10_WEBHOOK",
        },
      ])
    );
    assert.equal(reloader.reloadNow().reloaded, true);
    releaseOldCheck?.();

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      deliveredResults.some((entry) => entry.url === "https://old.example.com"),
      false
    );
    assert.equal(
      deliveredResults.some((entry) => entry.id === "svc-a" && entry.url === "https://new.example.com"),
      true
    );
    assert.equal(
      deliveredResults.some((entry) => entry.id === "svc-b"),
      true
    );

    await writeFile(cfgPath, "{ invalid json");
    assert.equal(reloader.reloadNow().reloaded, false);
    assert.equal(reloadErrors.length, 1);
    assert.equal(reloader.getCurrentConfig().targets.length, 2);
  } finally {
    releaseOldCheck?.();
    reloader.stop();
    await scheduler.stop(1000);
    delete process.env.INT10_WEBHOOK;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Scenario 11: Pause/resume authorization, restart persistence, and CRITICAL regression preserving pending alerts during /pause", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "monitora-int-11-"));
  const dbPath = path.join(dir, "monitora.db");
  const target: HttpTarget = {
    id: "svc-pause",
    name: "Pause Service",
    type: "http",
    enabled: true,
    url: "https://example.com",
    method: "GET",
    intervalSeconds: 60,
    timeoutMs: 3000,
    failureThreshold: 1,
    recoveryThreshold: 1,
    cooldownSeconds: 60,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
  };
  const targetsById = new Map<string, Target>([[target.id, target]]);

  const openedDb = openSqliteDatabase(dbPath);
  const repository = new PersistenceRepository(openedDb.db);
  const stateStore = new StateStore();
  const scheduler = new Scheduler([target], async (t) => ({
    targetId: t.id,
    success: true,
    checkedAt: new Date(),
    durationMs: 1,
    metadata: {},
  }));

  let nowMs = new Date("2026-01-01T15:00:00.000Z").getTime();
  let allowDelivery = false;
  const sent: AlertEvent[] = [];

  const delivery = new AlertDeliveryService(
    async (_t, e) => {
      if (!allowDelivery) {
        return { success: false, permanent: false, error: "503" };
      }
      sent.push(e);
      return { success: true };
    },
    stateStore,
    {
      maxAttempts: 1,
      baseDelayMs: 1,
      maxDelayMs: 10,
      sleep: async () => {},
      now: () => new Date(nowMs),
      onPendingChange: (k, d) => repository.savePendingDelivery(k, d),
      onPendingDelete: (k) => repository.deletePendingDelivery(k),
    }
  );

  const controller: MonitoringController = {
    getTargets: () => [target],
    isAllPaused: () => scheduler.isAllPaused(),
    isTargetPaused: (id) => scheduler.isTargetPaused(id),
    pauseAll: (actor) => {
      const changed = scheduler.pauseAll();
      if (changed) repository.saveGlobalPause(true, actor, new Date(nowMs));
      return changed;
    },
    resumeAll: () => {
      const changed = scheduler.resumeAll();
      if (changed) {
        repository.saveGlobalPause(false);
        repository.clearAllPausedTargets();
      }
      return changed;
    },
    pauseTarget: (id, actor) => {
      const changed = scheduler.pauseTarget(id);
      if (changed) repository.savePausedTarget(id, true, new Date(nowMs), actor);
      return changed;
    },
    resumeTarget: (id) => {
      const changed = scheduler.resumeTarget(id);
      if (changed) repository.savePausedTarget(id, false);
      return changed;
    },
  };

  try {
    const denied = handleControlCommand(
      "pause",
      undefined,
      { inGuild: true, guildId: "g1", configuredGuildId: "g1", hasManageGuildPermission: false, userId: "u1" },
      controller
    );
    assert.equal(denied.allowed, false);

    const event: AlertEvent = {
      type: "DOWN",
      targetId: target.id,
      targetName: target.name,
      occurredAt: new Date(nowMs),
      message: "down",
      metadata: { consecutiveFailures: 1 },
    };
    const outcome = await delivery.deliver(target, event);
    assert.equal(outcome, "queued_for_retry");
    assert.equal(repository.loadPendingDeliveries().length, 1);

    const paused = handleControlCommand(
      "pause",
      undefined,
      { inGuild: true, guildId: "g1", configuredGuildId: "g1", hasManageGuildPermission: true, userId: "admin" },
      controller
    );
    assert.equal(paused.allowed, true);
    assert.equal(repository.loadGlobalPause(), true);

    nowMs += 60_000;
    allowDelivery = true;
    await delivery.retryDueDeliveries(targetsById, (id) => scheduler.isTargetPaused(id));
    assert.equal(sent.length, 0);
    assert.equal(repository.loadPendingDeliveries().length, 1);

    handleControlCommand(
      "resume",
      undefined,
      { inGuild: true, guildId: "g1", configuredGuildId: "g1", hasManageGuildPermission: true, userId: "admin" },
      controller
    );
    assert.equal(repository.loadGlobalPause(), false);

    await delivery.retryDueDeliveries(targetsById, (id) => scheduler.isTargetPaused(id));
    assert.equal(sent.length, 1);
    assert.equal(repository.loadPendingDeliveries().length, 0);
  } finally {
    await delivery.stop();
    await scheduler.stop();
    openedDb.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Scenario 12: One notification channel fails while the other succeeds; restart retry preserves dedup, lastAlertAt, and multi-channel log summary", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "monitora-int-12-"));
  const dbPath = path.join(dir, "monitora.db");

  const telegramReceived: string[] = [];
  const telegramServer = await startMutableHttpServer(() => {
    telegramReceived.push("sent");
    return { status: 200, body: JSON.stringify({ ok: true }) };
  });

  process.env.INT12_TG_TOKEN = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345";
  process.env.INT12_TG_CHAT = "-1001234567890";

  const target: LogTarget = {
    id: "dual-log",
    name: "Dual Channel Log",
    type: "log",
    enabled: true,
    path: "/tmp/unused.log",
    patterns: ["ERROR"],
    intervalSeconds: 60,
    timeoutMs: 3000,
    failureThreshold: 1,
    recoveryThreshold: 1,
    cooldownSeconds: 60,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    telegramBotTokenEnv: "INT12_TG_TOKEN",
    telegramChatIdEnv: "INT12_TG_CHAT",
  };
  const targetsById = new Map<string, Target>([[target.id, target]]);

  let discordUp = false;
  const discordDelivered: AlertEvent[] = [];
  const makeChannels = (): NotificationChannel[] => [
    {
      name: "discord",
      isConfiguredFor: (t) => Boolean(t.discordWebhookEnv),
      send: async (_t, e) => {
        if (!discordUp) {
          return { success: false, permanent: false, error: "503" };
        }
        discordDelivered.push(e);
        return { success: true };
      },
    },
    {
      name: "telegram",
      isConfiguredFor: (t) => Boolean(t.telegramBotTokenEnv && t.telegramChatIdEnv),
      send: (t, e) => sendAlertToTelegram(t, e, { apiBaseUrl: telegramServer.url }),
    },
  ];

  let nowMs = new Date("2026-01-01T16:00:00.000Z").getTime();

  try {
    const db1 = openSqliteDatabase(dbPath);
    const repo1 = new PersistenceRepository(db1.db);
    const store1 = new StateStore({
      initialStates: repo1.loadAllTargetStates(),
      onStateChange: (s) => repo1.saveTargetState(s),
    });
    const delivery1 = new AlertDeliveryService(makeChannels(), store1, {
      maxAttempts: 1,
      baseDelayMs: 1,
      maxDelayMs: 10,
      sleep: async () => {},
      now: () => new Date(nowMs),
      onPendingChange: (k, d) => repo1.savePendingDelivery(k, d),
      onPendingDelete: (k) => repo1.deletePendingDelivery(k),
      onDelivered: (k, id, e, at) => repo1.saveDeliveredAlertKey(k, id, e.type, at),
    });

    processCheckResult(
      store1,
      delivery1,
      targetsById,
      target,
      {
        targetId: target.id,
        success: false,
        checkedAt: new Date(nowMs),
        durationMs: 2,
        error: "matched",
        metadata: { matchedPattern: "ERROR", matchedLine: "ERROR first", matchCount: 1, patternCounts: { ERROR: 1 } },
      },
      new Date(nowMs),
      repo1
    );
    await delivery1.whenIdle();

    assert.equal(telegramReceived.length, 1);
    assert.equal(discordDelivered.length, 0);
    assert.equal(repo1.loadPendingDeliveries().length, 1);
    const originalAlertAt = store1.getState(target.id)?.lastAlertAt?.getTime();
    assert.equal(originalAlertAt, nowMs);

    assert.equal(delivery1.hasActiveOrPending(target.id, "LOG_MATCH", target), true);

    nowMs += 120_000;
    processCheckResult(
      store1,
      delivery1,
      targetsById,
      target,
      {
        targetId: target.id,
        success: false,
        checkedAt: new Date(nowMs),
        durationMs: 2,
        error: "matched",
        metadata: { matchedPattern: "ERROR", matchedLine: "ERROR second", matchCount: 3, patternCounts: { ERROR: 3 } },
      },
      new Date(nowMs),
      repo1
    );
    await delivery1.whenIdle();
    assert.equal(store1.getState(target.id)?.pendingLogSummary?.totalMatches, 3);

    await delivery1.stop();
    db1.close();

    const db2 = openSqliteDatabase(dbPath);
    const repo2 = new PersistenceRepository(db2.db);
    const store2 = new StateStore({
      initialStates: repo2.loadAllTargetStates(),
      onStateChange: (s) => repo2.saveTargetState(s),
    });
    const delivery2 = new AlertDeliveryService(makeChannels(), store2, {
      maxAttempts: 1,
      baseDelayMs: 1,
      maxDelayMs: 10,
      sleep: async () => {},
      now: () => new Date(nowMs),
      onPendingChange: (k, d) => repo2.savePendingDelivery(k, d),
      onPendingDelete: (k) => repo2.deletePendingDelivery(k),
      onDelivered: (k, id, e, at) => repo2.saveDeliveredAlertKey(k, id, e.type, at),
    });
    delivery2.restoreDeliveredKeys(repo2.loadDeliveredAlertKeys());
    delivery2.restorePendingDeliveries(repo2.loadPendingDeliveries());

    discordUp = true;
    nowMs += 60_000;
    await delivery2.retryDueDeliveries(targetsById);

    assert.equal(discordDelivered.length, 1);
    assert.equal(telegramReceived.length, 1);
    assert.equal(store2.getState(target.id)?.lastAlertAt?.getTime(), originalAlertAt);

    await delivery2.stop();
    db2.close();
  } finally {
    delete process.env.INT12_TG_TOKEN;
    delete process.env.INT12_TG_CHAT;
    await telegramServer.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Audit regressions: SQLite v1->v2 migration, /health 503 on DB error, HostMonitor 5MB cap, schema bounds & HTTP method allowlist", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "monitora-int-reg-"));
  const dbPath = path.join(dir, "v1.db");

  const v1Db = new DatabaseSync(dbPath);
  v1Db.exec(`
    CREATE TABLE target_states (target_id TEXT PRIMARY KEY, status TEXT NOT NULL, consecutive_failures INTEGER NOT NULL, consecutive_successes INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE pending_alert_deliveries (lock_key TEXT PRIMARY KEY, dedup_key TEXT NOT NULL, target_id TEXT NOT NULL, event_json TEXT NOT NULL, attempts INTEGER NOT NULL, next_retry_at INTEGER NOT NULL, last_error TEXT, updated_at INTEGER NOT NULL);
    PRAGMA user_version = 1;
  `);
  v1Db.close();

  const migrated = openSqliteDatabase(dbPath);
  assert.equal(migrated.schemaVersion, 2);
  const cols = migrated.db.prepare("PRAGMA table_info(pending_alert_deliveries)").all() as Array<{ name: string }>;
  assert.ok(cols.some((c) => c.name === "channel_name"));

  const repo = new PersistenceRepository(migrated.db);
  const httpServer = await startHttpStatusServer({
    port: 0,
    host: "127.0.0.1",
    monitorName: "Monitora",
    getTargets: () => [],
    stateStore: new StateStore(),
    repository: repo,
  });

  const oversizedServer = await startMutableHttpServer(() => ({
    status: 200,
    body: "x".repeat(5 * 1024 * 1024 + 1024),
  }));

  try {
    assert.equal((await fetch(`http://127.0.0.1:${httpServer.port}/health`)).status, 200);
    migrated.close();
    assert.equal((await fetch(`http://127.0.0.1:${httpServer.port}/health`)).status, 503);

    const hostMonitor = new HostMonitor();
    const oversizedRes = await hostMonitor.checkTarget({
      id: "big-host",
      name: "Big Host",
      type: "host",
      enabled: true,
      metricsUrl: oversizedServer.url,
      diskMountpoint: "/",
      cpuThresholdPercent: 90,
      intervalSeconds: 60,
      timeoutMs: 5000,
      failureThreshold: 1,
      recoveryThreshold: 1,
      cooldownSeconds: 60,
      discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    });
    assert.equal(oversizedRes.success, false);
    assert.equal(oversizedRes.isCheckError, true);
    assert.match(oversizedRes.error ?? "", /byte limit/);

    assert.throws(
      () =>
        parseMonitoraConfig({
          version: 2,
          defaults: { intervalSeconds: 60, timeoutMs: 5000, failureThreshold: 2, recoveryThreshold: 1, cooldownSeconds: 60 },
          targets: [],
        }),
      /config\.version must be 1/
    );
    assert.throws(
      () =>
        parseMonitoraConfig({
          version: 1,
          defaults: { intervalSeconds: 60, timeoutMs: 999_999, failureThreshold: 2, recoveryThreshold: 1, cooldownSeconds: 60 },
          targets: [],
        }),
      /timeoutMs must be less than or equal to 60000/
    );
    assert.throws(
      () =>
        parseMonitoraConfig({
          version: 1,
          defaults: { intervalSeconds: 60, timeoutMs: 5000, failureThreshold: 2, recoveryThreshold: 1, cooldownSeconds: 60 },
          targets: [
            {
              id: "bad-method",
              name: "Bad Method",
              type: "http",
              enabled: true,
              url: "https://example.com",
              method: "DELETE",
              discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
            },
          ],
        }),
      /method must be one of/
    );
  } finally {
    await httpServer.close();
    await oversizedServer.close();
    migrated.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
