import assert from "node:assert/strict";
import { test } from "node:test";

import type { HostTarget, HttpTarget, LogTarget, Target } from "../src/config/schema.js";
import { isTargetPublic } from "../src/http/public-status.js";
import { ClientRateLimiter, startHttpStatusServer } from "../src/http/server.js";
import { STATUS_PAGE_JS } from "../src/http/status-page.js";
import { resolveHttpServerConfig } from "../src/index.js";
import { StateStore } from "../src/monitoring/state-store.js";
import { openSqliteDatabase } from "../src/storage/database.js";
import { PersistenceRepository } from "../src/storage/repository.js";

function buildTargets(): Target[] {
  const publicSite: HttpTarget = {
    id: "public-api",
    name: "Public API",
    type: "http",
    enabled: true,
    public: true,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "SECRET_WEBHOOK_ENV",
    url: "https://secret-internal.corp.local/health?token=super-secret-123",
    method: "GET",
  };

  const privateSite: HttpTarget = {
    id: "internal-admin",
    name: "Internal Admin Panel",
    type: "http",
    enabled: true,
    public: false,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "SECRET_WEBHOOK_ENV",
    url: "http://10.0.0.99:8080/admin",
    method: "GET",
  };

  const logTarget: LogTarget = {
    id: "app-log",
    name: "Secret App Log",
    type: "log",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "SECRET_WEBHOOK_ENV",
    path: "/var/log/secret/payments.log",
    patterns: ["ERROR"],
  };

  const hostTarget: HostTarget = {
    id: "prod-host",
    name: "Production Server",
    type: "host",
    enabled: true,
    public: true,
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "SECRET_WEBHOOK_ENV",
    metricsUrl: "http://node-exporter.internal:9100/metrics",
    diskMountpoint: "/",
    cpuThresholdPercent: 90,
  };

  return [publicSite, privateSite, logTarget, hostTarget];
}

test("HTTP status API serves sanitized public status, uptime, latency, incidents, and security headers without leaking internal data", async () => {
  const opened = openSqliteDatabase(":memory:");
  const repo = new PersistenceRepository(opened.db);
  const store = new StateStore();
  const targets = buildTargets();
  const now = new Date("2026-06-15T12:00:00.000Z");

  store.recordCheckResult(targets[0], {
    targetId: "public-api",
    success: true,
    checkedAt: new Date(now.getTime() - 60_000),
    durationMs: 142,
    metadata: { statusCode: 200 },
  });
  store.recordCheckResult(targets[2], {
    targetId: "app-log",
    success: false,
    checkedAt: new Date(now.getTime() - 60_000),
    durationMs: 4,
    error: "pattern matched",
    metadata: { matchCount: 1, matchedPattern: "ERROR", matchedLine: "ERROR Bearer secret-jwt-token-abc" },
  });
  store.recordCheckResult(targets[3], {
    targetId: "prod-host",
    success: false,
    checkedAt: new Date(now.getTime() - 60_000),
    durationMs: 30,
    error: "host threshold exceeded: CPU 96.0% > 90% on internal-node-01",
    metadata: { cpuPercent: 96 },
  });

  repo.recordCheckHistory({
    targetId: "public-api",
    success: true,
    checkedAt: new Date(now.getTime() - 2 * 3_600_000),
    durationMs: 120,
    metadata: {},
  });
  repo.recordCheckHistory({
    targetId: "public-api",
    success: false,
    checkedAt: new Date(now.getTime() - 3_600_000),
    durationMs: 300,
    error: "raw internal stack trace at /app/secret.ts:99",
    metadata: {},
  });
  repo.openIncident("public-api", new Date(now.getTime() - 3_600_000), "raw internal error with https://secret-internal.corp.local");
  repo.resolveIncident("public-api", new Date(now.getTime() - 1_800_000), 1_800_000);
  repo.openIncident("internal-admin", new Date(now.getTime() - 900_000), "private outage");

  const running = await startHttpStatusServer({
    port: 0,
    host: "127.0.0.1",
    monitorName: 'Monitora <script>alert("xss")</script>',
    getTargets: () => targets,
    stateStore: store,
    repository: repo,
    statusCacheTtlMs: 0,
    now: () => now,
  });

  const baseUrl = `http://127.0.0.1:${running.port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(healthRes.headers.get("x-frame-options"), "DENY");
    assert.match(healthRes.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    const healthJson = (await healthRes.json()) as { status: string };
    assert.equal(healthJson.status, "ok");

    const statusRes = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusRes.status, 200);
    const rawStatusBody = await statusRes.text();

    assert.doesNotMatch(rawStatusBody, /secret-internal\.corp\.local/);
    assert.doesNotMatch(rawStatusBody, /super-secret-123/);
    assert.doesNotMatch(rawStatusBody, /SECRET_WEBHOOK_ENV/);
    assert.doesNotMatch(rawStatusBody, /node-exporter\.internal/);
    assert.doesNotMatch(rawStatusBody, /payments\.log/);
    assert.doesNotMatch(rawStatusBody, /secret-jwt-token-abc/);
    assert.doesNotMatch(rawStatusBody, /internal-admin/);
    assert.doesNotMatch(rawStatusBody, /raw internal/);

    const statusJson = JSON.parse(rawStatusBody) as {
      overallStatus: string;
      services: Array<{
        id: string;
        status: string;
        uptime: { last24h: number | null; last7d: number | null; last30d: number | null };
        uptimeBars: unknown[];
      }>;
      incidents: Array<{ targetId: string; summary: string; status: string }>;
    };

    assert.deepEqual(
      statusJson.services.map((service) => service.id),
      ["public-api", "prod-host"]
    );
    assert.equal(statusJson.services[0].uptime.last24h, 50);
    assert.equal(statusJson.services[0].uptime.last7d, 50);
    assert.equal(statusJson.services[0].uptime.last30d, 50);
    assert.equal(statusJson.services[0].uptimeBars.length, 30);
    assert.equal(statusJson.incidents.length, 1);
    assert.equal(statusJson.incidents[0].targetId, "public-api");
    assert.equal(statusJson.incidents[0].summary, "Service disruption resolved");

    const latencyRes = await fetch(`${baseUrl}/api/services/public-api/latency?hours=24`);
    assert.equal(latencyRes.status, 200);
    const latencyJson = (await latencyRes.json()) as { points: Array<{ latencyMs: number; ok: boolean }> };
    assert.equal(latencyJson.points.length, 2);
    assert.equal(latencyJson.points[0].latencyMs, 120);
    assert.equal(latencyJson.points[1].latencyMs, 300);

    const privateLatencyRes = await fetch(`${baseUrl}/api/services/internal-admin/latency?hours=24`);
    assert.equal(privateLatencyRes.status, 404);

    const invalidHoursRes = await fetch(`${baseUrl}/api/services/public-api/latency?hours=9999`);
    assert.equal(invalidHoursRes.status, 400);

    const invalidLimitRes = await fetch(`${baseUrl}/api/incidents?limit=0`);
    assert.equal(invalidLimitRes.status, 400);

    const postRes = await fetch(`${baseUrl}/api/status`, { method: "POST" });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get("allow"), "GET, HEAD");

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /&lt;script&gt;alert/);

    const cssRes = await fetch(`${baseUrl}/assets/status.css`);
    assert.equal(cssRes.status, 200);
    const jsRes = await fetch(`${baseUrl}/assets/status.js`);
    assert.equal(jsRes.status, 200);
    assert.doesNotMatch(STATUS_PAGE_JS, /innerHTML/);
  } finally {
    await running.close();
    opened.close();
  }
});

test("HTTP status server enforces rate limiting and ignores X-Forwarded-For unless trustProxy is enabled", async () => {
  const opened = openSqliteDatabase(":memory:");
  const repo = new PersistenceRepository(opened.db);
  const store = new StateStore();

  const running = await startHttpStatusServer({
    port: 0,
    host: "127.0.0.1",
    monitorName: "Monitora",
    getTargets: () => [],
    stateStore: store,
    repository: repo,
    trustProxy: false,
    rateLimitPerMinute: 2,
  });

  const baseUrl = `http://127.0.0.1:${running.port}`;

  try {
    const first = await fetch(`${baseUrl}/health`, { headers: { "X-Forwarded-For": "1.1.1.1" } });
    assert.equal(first.status, 200);

    const second = await fetch(`${baseUrl}/health`, { headers: { "X-Forwarded-For": "2.2.2.2" } });
    assert.equal(second.status, 200);

    const third = await fetch(`${baseUrl}/health`, { headers: { "X-Forwarded-For": "3.3.3.3" } });
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) >= 1);
  } finally {
    await running.close();
    opened.close();
  }
});

test("resolveHttpServerConfig handles optional HTTP port and validates range", () => {
  assert.equal(resolveHttpServerConfig({}), undefined);
  assert.deepEqual(resolveHttpServerConfig({ HTTP_PORT: "3000" }), {
    port: 3000,
    host: "127.0.0.1",
    trustProxy: false,
  });
  assert.deepEqual(resolveHttpServerConfig({ HTTP_PORT: "8080", HTTP_HOST: "0.0.0.0", HTTP_TRUST_PROXY: "true" }), {
    port: 8080,
    host: "0.0.0.0",
    trustProxy: true,
  });
  assert.throws(() => resolveHttpServerConfig({ HTTP_PORT: "0" }));
  assert.throws(() => resolveHttpServerConfig({ HTTP_PORT: "70000" }));
  assert.throws(() => resolveHttpServerConfig({ HTTP_PORT: "abc" }));
});

test("ClientRateLimiter enforces strict max client cap with FIFO eviction and trustProxy reads last X-Forwarded-For hop", async () => {
  const limiter = new ClientRateLimiter(5, 3);
  limiter.check("10.0.0.1", 1000);
  limiter.check("10.0.0.2", 1000);
  limiter.check("10.0.0.3", 1000);
  limiter.check("10.0.0.4", 1000);
  assert.equal(limiter.size, 3);

  const opened = openSqliteDatabase(":memory:");
  const repo = new PersistenceRepository(opened.db);
  const store = new StateStore();
  const running = await startHttpStatusServer({
    port: 0,
    host: "127.0.0.1",
    monitorName: "Monitora",
    getTargets: () => [],
    stateStore: store,
    repository: repo,
    trustProxy: true,
    rateLimitPerMinute: 2,
  });

  const baseUrl = `http://127.0.0.1:${running.port}`;
  try {
    const r1 = await fetch(`${baseUrl}/health`, { headers: { "X-Forwarded-For": "1.1.1.1, 203.0.113.10" } });
    assert.equal(r1.status, 200);
    const r2 = await fetch(`${baseUrl}/api/status`, { method: "POST", headers: { "X-Forwarded-For": "2.2.2.2, 203.0.113.10" } });
    assert.equal(r2.status, 405);
    const r3 = await fetch(`${baseUrl}/health`, { headers: { "X-Forwarded-For": "3.3.3.3, 203.0.113.10" } });
    assert.equal(r3.status, 429);
  } finally {
    await running.close();
    opened.close();
  }
});

test("HTTP status API aggregates 30-day latency without 2000-row truncation, filters private incidents in SQL, handles HEAD/500/zero targets, and hides urlEnv by default", async () => {
  const opened = openSqliteDatabase(":memory:");
  const repo = new PersistenceRepository(opened.db);
  const store = new StateStore();
  const now = new Date("2026-06-30T12:00:00.000Z");

  const publicHttp = buildTargets()[0] as HttpTarget;
  const envUrlHttp: HttpTarget = {
    ...publicHttp,
    id: "internal-env-http",
    name: "Internal Env Service",
    public: undefined,
    url: undefined,
    urlEnv: "INTERNAL_URL_ENV",
  };
  assert.equal(isTargetPublic(envUrlHttp), false);

  const dayMs = 86_400_000;
  for (let i = 0; i < 2500; i++) {
    const checkedAt = new Date(now.getTime() - 29 * dayMs + Math.floor((i / 2500) * 29 * dayMs));
    repo.recordCheckHistory({
      targetId: "public-api",
      success: i !== 100,
      checkedAt,
      durationMs: 50 + (i % 40),
      metadata: {},
    });
  }

  repo.openIncident("public-api", new Date(now.getTime() - 10 * dayMs), "early public incident");
  for (let i = 0; i < 60; i++) {
    repo.openIncident("internal-env-http", new Date(now.getTime() - (60 - i) * 60_000), "private noise");
    repo.resolveIncident("internal-env-http", new Date(now.getTime() - (59 - i) * 60_000), 60_000);
  }

  const errors: string[] = [];
  let activeTargets: Target[] = [publicHttp, envUrlHttp];

  const running = await startHttpStatusServer({
    port: 0,
    host: "127.0.0.1",
    monitorName: "Monitora",
    getTargets: () => activeTargets,
    stateStore: store,
    repository: repo,
    statusCacheTtlMs: 0,
    now: () => now,
    onError: (msg) => errors.push(msg),
  });

  const baseUrl = `http://127.0.0.1:${running.port}`;
  try {
    const latencyRes = await fetch(`${baseUrl}/api/services/public-api/latency?hours=720`);
    assert.equal(latencyRes.status, 200);
    const latencyJson = (await latencyRes.json()) as { points: Array<{ timestamp: string; latencyMs: number; ok: boolean }> };
    assert.ok(latencyJson.points.length <= 120);
    assert.ok(latencyJson.points.length >= 60);
    const firstTs = new Date(latencyJson.points[0].timestamp).getTime();
    const lastTs = new Date(latencyJson.points[latencyJson.points.length - 1].timestamp).getTime();
    assert.ok(lastTs - firstTs > 25 * dayMs);
    assert.equal(latencyJson.points.some((point) => !point.ok), true);

    const incidentsRes = await fetch(`${baseUrl}/api/incidents?limit=10`);
    assert.equal(incidentsRes.status, 200);
    const incidentsJson = (await incidentsRes.json()) as { incidents: Array<{ targetId: string }> };
    assert.equal(incidentsJson.incidents.length, 1);
    assert.equal(incidentsJson.incidents[0].targetId, "public-api");

    const headRes = await fetch(`${baseUrl}/api/status`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");

    const oversizedUrlRes = await fetch(`${baseUrl}/api/status?pad=${"a".repeat(2100)}`);
    assert.equal(oversizedUrlRes.status, 414);

    activeTargets = [];
    const emptyRes = await fetch(`${baseUrl}/api/status`);
    assert.equal(emptyRes.status, 200);
    const emptyJson = (await emptyRes.json()) as { overallStatus: string; services: unknown[] };
    assert.equal(emptyJson.overallStatus, "unknown");
    assert.deepEqual(emptyJson.services, []);

    activeTargets = [publicHttp];
    opened.close();
    const errRes = await fetch(`${baseUrl}/api/status`);
    assert.equal(errRes.status, 500);
    assert.deepEqual(await errRes.json(), { error: "Internal server error" });
    assert.equal(errors.length, 1);
  } finally {
    await running.close();
    opened.close();
  }
});
