import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import type { MonitoringController } from "../src/commands/control.js";
import { loadTargetsConfig } from "../src/config/loader.js";
import { ConfigReloader } from "../src/config/reloader.js";
import { RuntimeSettingsStore } from "../src/config/runtime-settings.js";
import type { MonitoraConfig, Target } from "../src/config/schema.js";
import { TargetsConfigService } from "../src/config/targets-service.js";
import { DiscordBotManager } from "../src/discord/bot-manager.js";
import { AdminRouter } from "../src/http/admin-router.js";
import type {
  AdminDiscordBotStatus,
  AdminDiscordBotTestResponse,
  AdminIncidentDetail,
  AdminIncidentsListResponse,
  AdminIntegrationRecord,
  AdminIntegrationsResponse,
  AdminIntegrationTestResponse,
  AdminLogsResponse,
  AdminManualCheckResponse,
  AdminMetricsChecksResponse,
  AdminMetricsOverviewResponse,
  AdminNotificationHistoryResponse,
  AdminOverviewResponse,
  AdminPruneResponse,
  AdminServiceHistoryResponse,
  AdminServiceMetricsResponse,
  AdminServicesListResponse,
  AdminSettingsResponse,
  AdminSystemHealthResponse,
  AdminTargetDetail,
} from "../src/http/admin-types.js";
import { startHttpStatusServer, type RunningHttpServer } from "../src/http/server.js";
import { AdminSseHub } from "../src/http/sse-hub.js";
import { processCheckResult } from "../src/index.js";
import { IntegrationRegistry } from "../src/integrations/registry.js";
import { AlertDeliveryService } from "../src/monitoring/alert-delivery.js";
import { Scheduler } from "../src/monitoring/scheduler.js";
import { StateStore } from "../src/monitoring/state-store.js";
import { AdminAuthManager } from "../src/security/admin-auth.js";
import { clearRuntimeSecrets, registerRuntimeSecret } from "../src/security/redaction.js";
import { resolveSecretCipher } from "../src/security/secret-cipher.js";
import { openSqliteDatabase, type OpenedDatabase } from "../src/storage/database.js";
import { PersistenceRepository } from "../src/storage/repository.js";
import type { CheckResult } from "../src/types/index.js";
import { SystemLogger } from "../src/utils/logger.js";

const TEST_ADMIN_TOKEN = "monitora-test-admin-token-0123456789abcdef";
const VALID_DISCORD_WEBHOOK = `https://discord.com/api/webhooks/123456789012345678/${"w".repeat(68)}`;
const VALID_TELEGRAM_TOKEN = `123456789:${"T".repeat(35)}`;
const VALID_TELEGRAM_CHAT_ID = "-1001234567890";
const VALID_DISCORD_BOT_TOKEN = `${"M".repeat(24)}.${"A".repeat(6)}.${"B".repeat(32)}`;
const PANEL_DIST_DIR = resolve(process.cwd(), "web", "dist");

const BASE_DEFAULTS = {
  intervalSeconds: 60,
  timeoutMs: 5000,
  failureThreshold: 2,
  recoveryThreshold: 1,
  cooldownSeconds: 900,
};

interface RawHttpResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawHttpResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
      }
    );
    req.on("error", rejectPromise);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function parseJsonBody<T>(response: RawHttpResponse): T {
  return JSON.parse(response.body) as T;
}

function extractCookieValue(setCookieHeader: string | string[] | undefined): string {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  assert.ok(first, "Expected Set-Cookie header");
  return first.split(";")[0];
}

interface AdminTestStack {
  rootDir: string;
  dataDir: string;
  configPath: string;
  dbPath: string;
  allowedLogsDir: string;
  port: number;
  origin: string;
  openedDb: OpenedDatabase;
  repository: PersistenceRepository;
  stateStore: StateStore;
  scheduler: Scheduler;
  alertDelivery: AlertDeliveryService;
  integrationRegistry: IntegrationRegistry;
  runtimeSettings: RuntimeSettingsStore;
  logger: SystemLogger;
  sseHub: AdminSseHub;
  authManager: AdminAuthManager;
  httpServer: RunningHttpServer;
  discordSendCount: () => number;
  telegramSendCount: () => number;
  closeServerAndDb: () => Promise<void>;
  cleanup: () => Promise<void>;
}

async function createAdminTestStack(options: {
  rootDir?: string;
  trustProxy?: boolean;
  env?: NodeJS.ProcessEnv;
  initialTargets?: unknown[];
  allowPrivateTargets?: boolean;
  allowedPrivateHosts?: string[];
  now?: () => Date;
} = {}): Promise<AdminTestStack> {
  const rootDir = options.rootDir ?? (await mkdtemp(join(tmpdir(), "monitora-admin-api-")));
  const dataDir = join(rootDir, "data");
  const configDir = join(rootDir, "config");
  const allowedLogsDir = join(rootDir, "logs");
  await mkdir(dataDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await mkdir(allowedLogsDir, { recursive: true });

  const configPath = join(configDir, "targets.json");
  const dbPath = join(dataDir, "monitora.db");

  if (!options.rootDir) {
    await writeFile(
      configPath,
      JSON.stringify(
        {
          version: 1,
          defaults: BASE_DEFAULTS,
          targets: options.initialTargets ?? [],
        },
        null,
        2
      ),
      "utf-8"
    );
  }

  const openedDb = openSqliteDatabase(dbPath);
  const repository = new PersistenceRepository(openedDb.db);
  const cipher = resolveSecretCipher(dataDir, {});

  let discordSent = 0;
  let telegramSent = 0;
  const testEnv: NodeJS.ProcessEnv = {
    MONITORA_ADMIN_TOKEN: TEST_ADMIN_TOKEN,
    ...options.env,
  };

  const integrationRegistry = new IntegrationRegistry(repository, cipher, {
    env: testEnv,
    now: options.now,
    discordSendOptions: {
      sendMessage: async () => {
        discordSent += 1;
      },
    },
    telegramSendOptions: {
      fetchImpl: async () => {
        telegramSent += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    },
  });

  const initialConfig = loadTargetsConfig(configPath, {
    validIntegrationIds: integrationRegistry.getValidIntegrationIdSet(),
  });
  let activeConfig: MonitoraConfig = initialConfig;
  let activeTargets: Target[] = [...initialConfig.targets];
  const targetsById = new Map<string, Target>(activeTargets.map((target) => [target.id, target]));

  const runtimeSettings = new RuntimeSettingsStore(repository, testEnv);
  const sseHub = new AdminSseHub({ now: options.now });
  const logger = new SystemLogger({
    repository,
    mirrorToConsole: false,
    now: options.now,
  });

  const stateStore = new StateStore({
    initialStates: repository.loadAllTargetStates(),
    onStateChange: (state) => {
      repository.saveTargetState(state);
    },
  });

  const alertDelivery = new AlertDeliveryService(
    [
      {
        name: "discord",
        isConfiguredFor: () => false,
        send: async () => ({ success: true }),
      },
    ],
    stateStore,
    {
      integrationRegistry,
      maxAttempts: 1,
    }
  );

  const checkTarget = async (target: Target): Promise<CheckResult> => {
    const checkedAt = options.now ? options.now() : new Date();
    if (target.type === "host") {
      return {
        targetId: target.id,
        success: true,
        checkedAt,
        durationMs: 25,
        metadata: {
          cpuPercent: 22.5,
          memoryPercent: 48.2,
          diskPercent: 35.1,
          diskMountpoint: target.diskMountpoint,
          breachedMetrics: [],
        },
      };
    }
    if (target.type === "ssl") {
      return {
        targetId: target.id,
        success: true,
        checkedAt,
        durationMs: 42,
        metadata: {
          condition: "valid",
          daysRemaining: 60,
          validTo: new Date(checkedAt.getTime() + 60 * 86_400_000).toISOString(),
          issuer: "Let's Encrypt",
          subject: "ssl.example.com",
        },
      };
    }
    if (target.type === "log") {
      return {
        targetId: target.id,
        success: true,
        checkedAt,
        durationMs: 8,
        metadata: {
          matchCount: 0,
          matchedPatterns: [],
          sampleLines: [],
        },
      };
    }
    return {
      targetId: target.id,
      success: true,
      checkedAt,
      durationMs: 31,
      metadata: { statusCode: 200 },
    };
  };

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
          options.now ? options.now() : new Date(),
          repository,
          (targetId) => scheduler.isTargetPaused(targetId)
        ),
    },
    repository.loadPausedTargetIds(),
    repository.loadGlobalPause()
  );

  const controller: MonitoringController = {
    getTargets: () => [...activeTargets],
    isAllPaused: () => scheduler.isAllPaused(),
    isTargetPaused: (targetId) => scheduler.isTargetPaused(targetId),
    pauseAll: (actorUserId) => {
      const changed = scheduler.pauseAll();
      if (changed) {
        repository.saveGlobalPause(true, actorUserId, options.now ? options.now() : new Date());
      }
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
    pauseTarget: (targetId, actorUserId) => {
      const changed = scheduler.pauseTarget(targetId);
      if (changed) {
        repository.savePausedTarget(targetId, true, options.now ? options.now() : new Date(), actorUserId);
      }
      return changed;
    },
    resumeTarget: (targetId) => {
      const changed = scheduler.resumeTarget(targetId);
      if (changed) {
        repository.savePausedTarget(targetId, false);
      }
      return changed;
    },
  };

  let httpServer!: RunningHttpServer;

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
    httpServer?.invalidateCache();
  };

  const configReloader = new ConfigReloader({
    configPath,
    initialConfig,
    getValidIntegrationIds: () => integrationRegistry.getValidIntegrationIdSet(),
    onReload: (nextConfig) => {
      applyConfig(nextConfig);
    },
  });

  const ssrfPolicy = {
    allowPrivateTargets: options.allowPrivateTargets === true,
    allowedPrivateHosts: new Set(options.allowedPrivateHosts ?? ["node-exporter"]),
  };

  const targetsService = new TargetsConfigService({
    configPath,
    applyConfig,
    reloader: configReloader,
    integrationRegistry,
    ssrfPolicy,
    allowedLogDirs: [allowedLogsDir],
    protectedExactPaths: [configPath, dbPath, join(dataDir, ".admin-token"), join(dataDir, ".secret-key")],
    enforceAllowedLogDirs: true,
    lookupFn: async (hostname) => {
      if (hostname === "node-exporter") {
        return [{ address: "172.18.0.5", family: 4 }];
      }
      return [{ address: "93.184.216.34", family: 4 }];
    },
    env: testEnv,
  });

  const discordBotManager = new DiscordBotManager({
    integrationRegistry,
    getMonitorName: () => runtimeSettings.getMonitorName(),
    getTargets: () => [...activeTargets],
    stateStore,
    controller,
    logger,
    startBotFn: async (botOpts) => {
      botOpts.onReady?.({ botTag: "MonitoraQA#0001", guilds: [{ id: "111222333444555666", name: "QA Guild" }] });
      return {
        destroy: async () => {},
      } as never;
    },
    testRestFn: async () => ({ botTag: "MonitoraQA#0001", guildCount: 1 }),
  });

  const authManager = new AdminAuthManager({
    dataDir,
    env: testEnv,
    trustProxy: options.trustProxy === true,
    now: options.now,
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
    extraAllowedHosts: [],
    trustProxy: options.trustProxy === true,
    allowPrivateTargets: ssrfPolicy.allowPrivateTargets,
    allowedLogDirs: [allowedLogsDir],
    allowAdminRestart: false,
    configPath,
    httpHost: "127.0.0.1",
    httpPort: 0,
    invalidatePublicCache: () => httpServer?.invalidateCache(),
    now: options.now,
  });

  httpServer = await startHttpStatusServer({
    port: 0,
    host: "127.0.0.1",
    trustProxy: options.trustProxy === true,
    monitorName: runtimeSettings.getMonitorName(),
    getMonitorName: () => runtimeSettings.getPublicStatusTitle(),
    isPublicStatusEnabled: () => runtimeSettings.isPublicStatusEnabled(),
    admin: {
      enabled: true,
      router: adminRouter,
      panelDistDir: PANEL_DIST_DIR,
      extraAllowedHosts: [],
      sseHub,
    },
    getTargets: () => [...activeTargets],
    stateStore,
    repository,
    statusCacheTtlMs: 0,
    now: options.now,
  });

  let closed = false;
  const closeServerAndDb = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    configReloader.stop();
    sseHub.closeAll();
    await scheduler.stop(1000);
    await alertDelivery.stop(1000);
    await httpServer.close(1000);
    await discordBotManager.stop();
    authManager.destroy();
    integrationRegistry.dispose();
    openedDb.close();
  };

  return {
    rootDir,
    dataDir,
    configPath,
    dbPath,
    allowedLogsDir,
    port: httpServer.port,
    origin: `http://127.0.0.1:${httpServer.port}`,
    openedDb,
    repository,
    stateStore,
    scheduler,
    alertDelivery,
    integrationRegistry,
    runtimeSettings,
    logger,
    sseHub,
    authManager,
    httpServer,
    discordSendCount: () => discordSent,
    telegramSendCount: () => telegramSent,
    closeServerAndDb,
    cleanup: async () => {
      await closeServerAndDb();
      clearRuntimeSecrets();
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

async function loginAsAdmin(port: number): Promise<{ cookie: string; csrfToken: string; origin: string }> {
  const origin = `http://127.0.0.1:${port}`;
  const loginRes = await rawHttpRequest({
    port,
    method: "POST",
    path: "/api/admin/auth/login",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({ token: TEST_ADMIN_TOKEN }),
  });
  assert.equal(loginRes.statusCode, 200);
  const body = parseJsonBody<{ authenticated: true; csrfToken: string; expiresAt: string }>(loginRes);
  const cookie = extractCookieValue(loginRes.headers["set-cookie"]);
  return { cookie, csrfToken: body.csrfToken, origin };
}

test("Admin API enforces auth, brute-force lockout, cookies, CSRF, Origin, Host, body size, prototype pollution, logout, and Bearer", async () => {
  const stack = await createAdminTestStack({ trustProxy: true });
  try {
    const unauthOverview = await rawHttpRequest({ port: stack.port, path: "/api/admin/overview" });
    assert.equal(unauthOverview.statusCode, 401);

    const meUnauth = await rawHttpRequest({ port: stack.port, path: "/api/admin/auth/me" });
    assert.equal(meUnauth.statusCode, 200);
    assert.equal(parseJsonBody<{ authenticated: boolean }>(meUnauth).authenticated, false);

    for (let attempt = 0; attempt < 5; attempt++) {
      const badLogin = await rawHttpRequest({
        port: stack.port,
        method: "POST",
        path: "/api/admin/auth/login",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.50",
        },
        body: JSON.stringify({ token: "wrong-admin-token-value-123456" }),
      });
      assert.equal(badLogin.statusCode, 401);
    }

    const lockedOut = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/auth/login",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.50",
      },
      body: JSON.stringify({ token: TEST_ADMIN_TOKEN }),
    });
    assert.equal(lockedOut.statusCode, 429);
    assert.ok(lockedOut.headers["retry-after"]);

    const validLogin = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/auth/login",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.99",
        Origin: stack.origin,
      },
      body: JSON.stringify({ token: TEST_ADMIN_TOKEN }),
    });
    assert.equal(validLogin.statusCode, 200);
    const setCookieHeader = Array.isArray(validLogin.headers["set-cookie"])
      ? validLogin.headers["set-cookie"][0]
      : validLogin.headers["set-cookie"];
    assert.ok(setCookieHeader);
    assert.match(setCookieHeader, /HttpOnly/i);
    assert.match(setCookieHeader, /SameSite=Strict/i);
    assert.match(setCookieHeader, /Path=\/api\/admin/i);

    const loginPayload = parseJsonBody<{ authenticated: boolean; csrfToken: string }>(validLogin);
    assert.equal(loginPayload.authenticated, true);
    assert.ok(loginPayload.csrfToken.length >= 32);
    const sessionCookie = extractCookieValue(setCookieHeader);

    const meAuth = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/auth/me",
      headers: { Cookie: sessionCookie },
    });
    assert.equal(meAuth.statusCode, 200);
    assert.equal(parseJsonBody<{ authenticated: boolean }>(meAuth).authenticated, true);

    const missingCsrf = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/monitoring/pause",
      headers: {
        Cookie: sessionCookie,
        Origin: stack.origin,
      },
    });
    assert.equal(missingCsrf.statusCode, 403);

    const badOrigin = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/monitoring/pause",
      headers: {
        Cookie: sessionCookie,
        Origin: "http://evil.test",
        "X-Monitora-CSRF": loginPayload.csrfToken,
      },
    });
    assert.equal(badOrigin.statusCode, 403);

    const badHost = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/overview",
      headers: {
        Host: "evil.test",
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      },
    });
    assert.equal(badHost.statusCode, 403);

    const oversizedBody = JSON.stringify({ name: "a".repeat(70_000) });
    const tooLarge = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: {
        Cookie: sessionCookie,
        Origin: stack.origin,
        "X-Monitora-CSRF": loginPayload.csrfToken,
        "Content-Type": "application/json",
      },
      body: oversizedBody,
    });
    assert.equal(tooLarge.statusCode, 413);

    const protoPollution = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: {
        Cookie: sessionCookie,
        Origin: stack.origin,
        "X-Monitora-CSRF": loginPayload.csrfToken,
        "Content-Type": "application/json",
      },
      body: '{"__proto__":{"polluted":true},"name":"Bad"}',
    });
    assert.equal(protoPollution.statusCode, 400);

    const logoutRes = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/auth/logout",
      headers: {
        Cookie: sessionCookie,
        Origin: stack.origin,
        "X-Monitora-CSRF": loginPayload.csrfToken,
      },
    });
    assert.equal(logoutRes.statusCode, 200);
    assert.equal(parseJsonBody<{ authenticated: boolean }>(logoutRes).authenticated, false);

    const afterLogout = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/overview",
      headers: { Cookie: sessionCookie },
    });
    assert.equal(afterLogout.statusCode, 401);

    const bearerRead = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/overview",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(bearerRead.statusCode, 200);

    const bearerMutation = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/monitoring/pause",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(bearerMutation.statusCode, 200);
  } finally {
    await stack.cleanup();
  }
});

test("Admin API rate-limits invalid Authorization Bearer brute-force with 429 RATE_LIMITED", async () => {
  const stack = await createAdminTestStack({ trustProxy: true });
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const failedBearer = await rawHttpRequest({
        port: stack.port,
        path: "/api/admin/overview",
        headers: {
          "X-Forwarded-For": "203.0.113.77",
          Authorization: `Bearer invalid-bearer-attempt-${attempt}-000000`,
        },
      });
      assert.equal(failedBearer.statusCode, 401);
    }

    const lockedBearer = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/overview",
      headers: {
        "X-Forwarded-For": "203.0.113.77",
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      },
    });
    assert.equal(lockedBearer.statusCode, 429);
    assert.equal(parseJsonBody<{ code: string }>(lockedBearer).code, "RATE_LIMITED");
    assert.ok(lockedBearer.headers["retry-after"]);
  } finally {
    await stack.cleanup();
  }
});

test("Admin API logout immediately closes active SSE connections belonging to the revoked session", async () => {
  const stack = await createAdminTestStack();
  try {
    const sessionA = await loginAsAdmin(stack.port);
    const sessionB = await loginAsAdmin(stack.port);

    let streamAClosed = false;
    let streamBClosed = false;

    const openSse = (cookie: string, onClosed: () => void): Promise<void> =>
      new Promise((resolveConnected, rejectConnected) => {
        const chunks: string[] = [];
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: stack.port,
            method: "GET",
            path: "/api/admin/events",
            headers: { Cookie: cookie, Accept: "text/event-stream" },
          },
          (res) => {
            assert.equal(res.statusCode, 200);
            res.on("data", (chunk: Buffer) => {
              chunks.push(chunk.toString("utf-8"));
              if (chunks.join("").includes("event: connected")) {
                resolveConnected();
              }
            });
            res.on("end", onClosed);
          }
        );
        req.on("error", rejectConnected);
        req.end();
      });

    await openSse(sessionA.cookie, () => {
      streamAClosed = true;
    });
    await openSse(sessionB.cookie, () => {
      streamBClosed = true;
    });
    assert.equal(stack.sseHub.activeClientCount, 2);

    const logoutRes = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/auth/logout",
      headers: {
        Cookie: sessionA.cookie,
        Origin: sessionA.origin,
        "X-Monitora-CSRF": sessionA.csrfToken,
      },
    });
    assert.equal(logoutRes.statusCode, 200);

    await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
    assert.equal(streamAClosed, true);
    assert.equal(streamBClosed, false);
    assert.equal(stack.sseHub.activeClientCount, 1);
  } finally {
    await stack.cleanup();
  }
});

test("Admin API supports CRUD for all 4 target types, rollback on invalid update, pause/resume, manual check, and purgeHistory", async () => {
  const stack = await createAdminTestStack();
  try {
    stack.integrationRegistry.createIntegration({
      id: "discord-ops",
      type: "discord_webhook",
      name: "Ops Discord",
      webhookUrl: VALID_DISCORD_WEBHOOK,
    });

    const authHeaders = {
      Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      "Content-Type": "application/json",
    };

    const httpCreate = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "web-api",
        name: "Public Web API",
        type: "http",
        enabled: true,
        public: true,
        url: "https://api.example.com/health",
        method: "GET",
        integrationIds: ["discord-ops"],
      }),
    });
    assert.equal(httpCreate.statusCode, 201);
    assert.equal(parseJsonBody<AdminTargetDetail>(httpCreate).type, "http");

    const sslCreate = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "main-ssl",
        name: "Main SSL",
        type: "ssl",
        enabled: true,
        public: true,
        url: "https://ssl.example.com",
        warnDaysBeforeExpiry: 14,
        integrationIds: ["discord-ops"],
      }),
    });
    assert.equal(sslCreate.statusCode, 201);
    assert.equal(parseJsonBody<AdminTargetDetail>(sslCreate).warnDaysBeforeExpiry, 14);

    const logFilePath = join(stack.allowedLogsDir, "backend.log");
    await writeFile(logFilePath, "INFO boot\n", "utf-8");

    const logCreate = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "app-logs",
        name: "Backend Error Logs",
        type: "log",
        enabled: true,
        public: false,
        path: logFilePath,
        patterns: ["ERROR", "FATAL"],
        integrationIds: ["discord-ops"],
      }),
    });
    assert.equal(logCreate.statusCode, 201);
    assert.deepEqual(parseJsonBody<AdminTargetDetail>(logCreate).patterns, ["ERROR", "FATAL"]);

    const hostCreate = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "prod-host",
        name: "Production Host",
        type: "host",
        enabled: true,
        public: false,
        metricsUrl: "http://node-exporter:9100/metrics",
        diskMountpoint: "/",
        cpuThresholdPercent: 85,
        memoryThresholdPercent: 90,
        diskThresholdPercent: 90,
        integrationIds: ["discord-ops"],
      }),
    });
    assert.equal(hostCreate.statusCode, 201);
    assert.equal(parseJsonBody<AdminTargetDetail>(hostCreate).cpuThresholdPercent, 85);

    const listAll = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/services",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(listAll.statusCode, 200);
    assert.equal(parseJsonBody<AdminServicesListResponse>(listAll).targets.length, 4);

    const detailRes = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/services/web-api",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(detailRes.statusCode, 200);
    assert.equal(parseJsonBody<AdminTargetDetail>(detailRes).url, "https://api.example.com/health");

    const updateRes = await rawHttpRequest({
      port: stack.port,
      method: "PATCH",
      path: "/api/admin/services/web-api",
      headers: authHeaders,
      body: JSON.stringify({ name: "Public Web API v2", intervalSeconds: 30 }),
    });
    assert.equal(updateRes.statusCode, 200);
    const updatedDetail = parseJsonBody<AdminTargetDetail>(updateRes);
    assert.equal(updatedDetail.name, "Public Web API v2");
    assert.equal(updatedDetail.intervalSeconds, 30);

    const validBytesBeforeBadUpdate = await readFile(stack.configPath, "utf-8");
    const invalidUpdate = await rawHttpRequest({
      port: stack.port,
      method: "PATCH",
      path: "/api/admin/services/web-api",
      headers: authHeaders,
      body: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data/" }),
    });
    assert.equal(invalidUpdate.statusCode, 400);
    assert.equal(await readFile(stack.configPath, "utf-8"), validBytesBeforeBadUpdate);

    const disableRes = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services/main-ssl/disable",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(disableRes.statusCode, 200);
    assert.equal(parseJsonBody<AdminTargetDetail>(disableRes).enabled, false);

    const enableRes = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services/main-ssl/enable",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(enableRes.statusCode, 200);
    assert.equal(parseJsonBody<AdminTargetDetail>(enableRes).enabled, true);

    const manualCheck = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services/web-api/check",
      headers: authHeaders,
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(manualCheck.statusCode, 200);
    const checkBody = parseJsonBody<AdminManualCheckResponse>(manualCheck);
    assert.equal(checkBody.success, true);
    assert.equal(checkBody.dryRun, false);

    const pauseRes = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services/web-api/pause",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(pauseRes.statusCode, 200);
    assert.equal(stack.scheduler.isTargetPaused("web-api"), true);

    const pausedCheck = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services/web-api/check",
      headers: authHeaders,
      body: JSON.stringify({ dryRun: false }),
    });
    assert.equal(pausedCheck.statusCode, 200);
    assert.equal(parseJsonBody<AdminManualCheckResponse>(pausedCheck).dryRun, true);

    const resumeRes = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services/web-api/resume",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(resumeRes.statusCode, 200);
    assert.equal(stack.scheduler.isTargetPaused("web-api"), false);

    await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services/prod-host/check",
      headers: authHeaders,
      body: JSON.stringify({ dryRun: false }),
    });

    const deleteKeepHistory = await rawHttpRequest({
      port: stack.port,
      method: "DELETE",
      path: "/api/admin/services/web-api",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(deleteKeepHistory.statusCode, 200);
    assert.ok(stack.repository.queryCheckHistory({ targetId: "web-api", limit: 10, offset: 0 }).total >= 1);

    const deletePurgeHistory = await rawHttpRequest({
      port: stack.port,
      method: "DELETE",
      path: "/api/admin/services/prod-host?purgeHistory=true",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(deletePurgeHistory.statusCode, 200);
    assert.equal(stack.repository.queryCheckHistory({ targetId: "prod-host", limit: 10, offset: 0 }).total, 0);
  } finally {
    await stack.cleanup();
  }
});

test("Admin API manages integrations with AES-256-GCM at rest, secret masking, live test mocks, target assignment, delete guard, and Discord bot", async () => {
  const stack = await createAdminTestStack();
  try {
    const authHeaders = {
      Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      "Content-Type": "application/json",
    };

    const createDiscord = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/integrations",
      headers: authHeaders,
      body: JSON.stringify({
        id: "discord-alerts",
        type: "discord_webhook",
        name: "Alerts Discord",
        webhookUrl: VALID_DISCORD_WEBHOOK,
      }),
    });
    assert.equal(createDiscord.statusCode, 201);
    assert.ok(!createDiscord.body.includes(VALID_DISCORD_WEBHOOK));
    const discordDto = parseJsonBody<AdminIntegrationRecord>(createDiscord);
    assert.ok(discordDto.secretHint && !discordDto.secretHint.includes("w".repeat(16)));

    const createTelegram = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/integrations",
      headers: authHeaders,
      body: JSON.stringify({
        id: "telegram-alerts",
        type: "telegram",
        name: "Alerts Telegram",
        botToken: VALID_TELEGRAM_TOKEN,
        chatId: VALID_TELEGRAM_CHAT_ID,
      }),
    });
    assert.equal(createTelegram.statusCode, 201);
    assert.ok(!createTelegram.body.includes(VALID_TELEGRAM_TOKEN));

    const storedDiscordRow = stack.openedDb.db
      .prepare("SELECT secret_payload FROM integrations WHERE id = ?")
      .get("discord-alerts") as { secret_payload: string } | undefined;
    assert.ok(storedDiscordRow);
    assert.ok(storedDiscordRow.secret_payload.startsWith("v1:"));
    assert.ok(!storedDiscordRow.secret_payload.includes("discord.com"));

    const storedTelegramRow = stack.openedDb.db
      .prepare("SELECT secret_payload FROM integrations WHERE id = ?")
      .get("telegram-alerts") as { secret_payload: string } | undefined;
    assert.ok(storedTelegramRow);
    assert.ok(storedTelegramRow.secret_payload.startsWith("v1:"));
    assert.ok(!storedTelegramRow.secret_payload.includes(VALID_TELEGRAM_TOKEN));

    const patchDiscordName = await rawHttpRequest({
      port: stack.port,
      method: "PATCH",
      path: "/api/admin/integrations/discord-alerts",
      headers: authHeaders,
      body: JSON.stringify({ name: "Primary Ops Discord" }),
    });
    assert.equal(patchDiscordName.statusCode, 200);
    assert.ok(!patchDiscordName.body.includes(VALID_DISCORD_WEBHOOK));
    assert.equal(parseJsonBody<AdminIntegrationRecord>(patchDiscordName).name, "Primary Ops Discord");

    const testDiscord = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/integrations/discord-alerts/test",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(testDiscord.statusCode, 200);
    assert.equal(parseJsonBody<AdminIntegrationTestResponse>(testDiscord).success, true);
    assert.equal(stack.discordSendCount(), 1);

    const testTelegram = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/integrations/telegram-alerts/test",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(testTelegram.statusCode, 200);
    assert.equal(parseJsonBody<AdminIntegrationTestResponse>(testTelegram).success, true);
    assert.equal(stack.telegramSendCount(), 1);

    const createSvc = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "api-svc",
        name: "API Service",
        type: "http",
        enabled: true,
        url: "https://api.example.com/health",
        integrationIds: ["discord-alerts"],
      }),
    });
    assert.equal(createSvc.statusCode, 201);

    const assignTelegram = await rawHttpRequest({
      port: stack.port,
      method: "PUT",
      path: "/api/admin/integrations/telegram-alerts/targets",
      headers: authHeaders,
      body: JSON.stringify({ targetIds: ["api-svc"] }),
    });
    assert.equal(assignTelegram.statusCode, 200);
    assert.deepEqual(parseJsonBody<AdminIntegrationRecord>(assignTelegram).assignedTargetIds, ["api-svc"]);

    const blockedDelete = await rawHttpRequest({
      port: stack.port,
      method: "DELETE",
      path: "/api/admin/integrations/telegram-alerts",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(blockedDelete.statusCode, 409);

    const unassignTelegram = await rawHttpRequest({
      port: stack.port,
      method: "PUT",
      path: "/api/admin/integrations/telegram-alerts/targets",
      headers: authHeaders,
      body: JSON.stringify({ targetIds: [] }),
    });
    assert.equal(unassignTelegram.statusCode, 200);

    const allowedDelete = await rawHttpRequest({
      port: stack.port,
      method: "DELETE",
      path: "/api/admin/integrations/telegram-alerts",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(allowedDelete.statusCode, 200);

    const botUpdate = await rawHttpRequest({
      port: stack.port,
      method: "PUT",
      path: "/api/admin/integrations/discord-bot",
      headers: authHeaders,
      body: JSON.stringify({
        enabled: true,
        botToken: VALID_DISCORD_BOT_TOKEN,
        clientId: "123456789012345678",
        guildId: "987654321098765432",
      }),
    });
    assert.equal(botUpdate.statusCode, 200);
    assert.ok(!botUpdate.body.includes(VALID_DISCORD_BOT_TOKEN));
    const botStatus = parseJsonBody<AdminDiscordBotStatus>(botUpdate);
    assert.equal(botStatus.connected, true);
    assert.ok(botStatus.tokenHint && !botStatus.tokenHint.includes("M".repeat(10)));

    const botTest = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/integrations/discord-bot/test",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(botTest.statusCode, 200);
    assert.equal(parseJsonBody<AdminDiscordBotTestResponse>(botTest).success, true);

    const listIntegrations = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/integrations",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(listIntegrations.statusCode, 200);
    assert.ok(!listIntegrations.body.includes(VALID_DISCORD_WEBHOOK));
    assert.ok(!listIntegrations.body.includes(VALID_DISCORD_BOT_TOKEN));
    const integrationsPayload = parseJsonBody<AdminIntegrationsResponse>(listIntegrations);
    assert.equal(integrationsPayload.discordBot.botTag, "MonitoraQA#0001");

    const notifHistory = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/notifications/history",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(notifHistory.statusCode, 200);
    assert.equal(parseJsonBody<AdminNotificationHistoryResponse>(notifHistory).total, 2);
  } finally {
    await stack.cleanup();
  }
});

test("Admin API updates runtime settings, defaults, prunes data, reloads config, and isolates public status", async () => {
  const stack = await createAdminTestStack();
  try {
    stack.integrationRegistry.createIntegration({
      id: "discord-ops",
      type: "discord_webhook",
      name: "Ops Discord",
      webhookUrl: VALID_DISCORD_WEBHOOK,
    });

    const authHeaders = {
      Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      "Content-Type": "application/json",
    };

    await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "public-web",
        name: "Public Web",
        type: "http",
        enabled: true,
        public: true,
        url: "https://api.example.com/public",
        integrationIds: ["discord-ops"],
      }),
    });

    await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "private-host",
        name: "Internal Secret Host",
        type: "host",
        enabled: true,
        public: false,
        metricsUrl: "http://node-exporter:9100/metrics",
        cpuThresholdPercent: 90,
        integrationIds: ["discord-ops"],
      }),
    });

    const publicStatusBefore = await rawHttpRequest({ port: stack.port, path: "/api/status" });
    assert.equal(publicStatusBefore.statusCode, 200);
    assert.ok(publicStatusBefore.body.includes("public-web"));
    assert.ok(!publicStatusBefore.body.includes("private-host"));
    assert.ok(!publicStatusBefore.body.includes("api.example.com"));
    assert.ok(!publicStatusBefore.body.includes("node-exporter"));
    assert.ok(!publicStatusBefore.body.includes("discord-ops"));

    const patchSettings = await rawHttpRequest({
      port: stack.port,
      method: "PATCH",
      path: "/api/admin/settings",
      headers: authHeaders,
      body: JSON.stringify({
        monitorName: "Monitora QA Platform",
        publicStatusEnabled: false,
        publicStatusTitle: "Status QA",
        historyRetentionDays: 45,
        alertPreferences: {
          muteCheckErrors: true,
          defaultSslWarnDays: 21,
          permanentFailureCooldownMinutes: 15,
        },
        defaults: {
          intervalSeconds: 45,
          failureThreshold: 3,
        },
      }),
    });
    assert.equal(patchSettings.statusCode, 200);
    const settingsBody = parseJsonBody<AdminSettingsResponse>(patchSettings);
    assert.equal(settingsBody.monitorName, "Monitora QA Platform");
    assert.equal(settingsBody.publicStatusEnabled, false);
    assert.equal(settingsBody.historyRetentionDays, 45);
    assert.equal(settingsBody.alertPreferences.muteCheckErrors, true);
    assert.equal(settingsBody.defaults.intervalSeconds, 45);
    assert.equal(settingsBody.defaults.failureThreshold, 3);

    const publicStatusDisabled = await rawHttpRequest({ port: stack.port, path: "/api/status" });
    assert.equal(publicStatusDisabled.statusCode, 404);

    const rootRedirect = await rawHttpRequest({ port: stack.port, path: "/" });
    assert.equal(rootRedirect.statusCode, 302);
    assert.equal(rootRedirect.headers.location, "/panel/");

    const healthStillOk = await rawHttpRequest({ port: stack.port, path: "/health" });
    assert.equal(healthStillOk.statusCode, 200);
    assert.equal(parseJsonBody<{ status: string }>(healthStillOk).status, "ok");

    const pruneRes = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/settings/prune",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(pruneRes.statusCode, 200);
    const pruneBody = parseJsonBody<AdminPruneResponse>(pruneRes);
    assert.equal(typeof pruneBody.deletedCheckHistory, "number");

    const reloadRes = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/config/reload",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(reloadRes.statusCode, 200);
    assert.equal(parseJsonBody<{ targetCount: number }>(reloadRes).targetCount, 2);
  } finally {
    await stack.cleanup();
  }
});

test("Admin API serves incidents with timeline, metrics overview/checks, redacted logs, and system health", async () => {
  const now = new Date("2026-06-15T12:00:00.000Z");
  const stack = await createAdminTestStack({ now: () => now });
  const runtimeSecret = "SuperSecretRuntimeDiagnosticToken_123456";
  try {
    registerRuntimeSecret(runtimeSecret);
    stack.integrationRegistry.createIntegration({
      id: "discord-ops",
      type: "discord_webhook",
      name: "Ops Discord",
      webhookUrl: VALID_DISCORD_WEBHOOK,
    });

    const authHeaders = {
      Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      "Content-Type": "application/json",
    };

    await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "checkout-api",
        name: "Checkout API",
        type: "http",
        enabled: true,
        url: "https://api.example.com/checkout",
        integrationIds: ["discord-ops"],
      }),
    });

    const t1 = new Date(now.getTime() - 3 * 3_600_000);
    const t2 = new Date(now.getTime() - 2 * 3_600_000);
    const t3 = new Date(now.getTime() - 30 * 60_000);

    stack.repository.recordCheckHistory(
      { targetId: "checkout-api", success: true, checkedAt: t1, durationMs: 45, metadata: { statusCode: 200 } },
      false
    );
    stack.repository.recordCheckHistory(
      {
        targetId: "checkout-api",
        success: false,
        checkedAt: t2,
        durationMs: 500,
        error: "HTTP 503",
        metadata: { statusCode: 503 },
      },
      false
    );
    stack.repository.openIncident("checkout-api", t2, "HTTP 503");
    stack.repository.recordNotificationHistory({
      targetId: "checkout-api",
      integrationId: "discord-ops",
      channelName: "discord:discord-ops",
      eventType: "DOWN",
      status: "sent",
      message: "Checkout API is DOWN",
      attempts: 1,
      createdAt: new Date(t2.getTime() + 1_000),
    });
    stack.repository.recordCheckHistory(
      { targetId: "checkout-api", success: true, checkedAt: t3, durationMs: 40, metadata: { statusCode: 200 } },
      false
    );
    stack.repository.resolveIncident("checkout-api", t3, t3.getTime() - t2.getTime());

    stack.logger.error(
      "diagnostics",
      `Failed call using ${VALID_DISCORD_WEBHOOK} and ${runtimeSecret}`,
      { targetId: "checkout-api", details: { token: "leaked-json-secret" } }
    );

    const incidentsRes = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/incidents?status=resolved&targetId=checkout-api&type=http",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(incidentsRes.statusCode, 200);
    const incidentsList = parseJsonBody<AdminIncidentsListResponse>(incidentsRes);
    assert.equal(incidentsList.total, 1);
    assert.equal(incidentsList.incidents[0].status, "resolved");

    const incidentId = incidentsList.incidents[0].id;
    const incidentDetailRes = await rawHttpRequest({
      port: stack.port,
      path: `/api/admin/incidents/${incidentId}`,
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(incidentDetailRes.statusCode, 200);
    const detail = parseJsonBody<AdminIncidentDetail>(incidentDetailRes);
    assert.equal(detail.incident.id, incidentId);
    assert.ok(detail.relatedChecks.length >= 2);
    assert.equal(detail.relatedNotifications.length, 1);

    const metricsOverviewRes = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/metrics/overview?range=24h&compare=true",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(metricsOverviewRes.statusCode, 200);
    const metricsOverview = parseJsonBody<AdminMetricsOverviewResponse>(metricsOverviewRes);
    assert.equal(metricsOverview.range, "24h");
    assert.equal(metricsOverview.current.totalChecks, 3);
    assert.equal(metricsOverview.current.failedChecks, 1);
    assert.ok(metricsOverview.previous !== null);

    const metricsChecksRes = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/metrics/checks?status=fail&targetId=checkout-api",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(metricsChecksRes.statusCode, 200);
    const checksBody = parseJsonBody<AdminMetricsChecksResponse>(metricsChecksRes);
    assert.equal(checksBody.total, 1);
    assert.equal(checksBody.checks[0].error, "HTTP 503");

    const svcHistoryRes = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/services/checkout-api/history?hours=24",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(svcHistoryRes.statusCode, 200);
    assert.equal(parseJsonBody<AdminServiceHistoryResponse>(svcHistoryRes).total, 3);

    const svcMetricsRes = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/services/checkout-api/metrics?hours=24",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(svcMetricsRes.statusCode, 200);
    assert.equal(parseJsonBody<AdminServiceMetricsResponse>(svcMetricsRes).latencyPoints.length, 3);

    const logsRes = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/logs?level=error&category=diagnostics",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(logsRes.statusCode, 200);
    assert.ok(!logsRes.body.includes(VALID_DISCORD_WEBHOOK));
    assert.ok(!logsRes.body.includes(runtimeSecret));
    assert.ok(!logsRes.body.includes("leaked-json-secret"));
    const logsBody = parseJsonBody<AdminLogsResponse>(logsRes);
    assert.equal(logsBody.entries.length, 1);
    assert.match(logsBody.entries[0].message, /\[REDACTED\]/);

    const healthRes = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/health",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(healthRes.statusCode, 200);
    const health = parseJsonBody<AdminSystemHealthResponse>(healthRes);
    assert.equal(health.status, "healthy");
    assert.equal(health.database.ok, true);
    assert.equal(health.database.checkHistoryCount, 3);
    assert.equal(health.config.targetCount, 1);

    const overviewRes = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/overview",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(overviewRes.statusCode, 200);
    assert.equal(parseJsonBody<AdminOverviewResponse>(overviewRes).counts.total, 1);
  } finally {
    await stack.cleanup();
  }
});

test("Admin API SSE connects with session cookie, receives connected and broadcast events, and closes cleanly on server shutdown", async () => {
  const stack = await createAdminTestStack();
  try {
    const session = await loginAsAdmin(stack.port);

    const receivedChunks: string[] = [];
    let streamClosed = false;

    const connectedPromise = new Promise<void>((resolveConnected, rejectConnected) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: stack.port,
          method: "GET",
          path: "/api/admin/events",
          headers: {
            Cookie: session.cookie,
            Accept: "text/event-stream",
          },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(String(res.headers["content-type"]), /text\/event-stream/i);
          res.on("data", (chunk: Buffer) => {
            const text = chunk.toString("utf-8");
            receivedChunks.push(text);
            if (receivedChunks.join("").includes("event: connected")) {
              resolveConnected();
            }
          });
          res.on("end", () => {
            streamClosed = true;
          });
        }
      );
      req.on("error", rejectConnected);
      req.end();
    });

    await connectedPromise;
    assert.equal(stack.sseHub.activeClientCount, 1);

    const broadcastPromise = new Promise<void>((resolveBroadcast) => {
      const checkInterval = setInterval(() => {
        if (receivedChunks.join("").includes("event: settings.updated")) {
          clearInterval(checkInterval);
          resolveBroadcast();
        }
      }, 10);
      stack.sseHub.broadcast({
        type: "settings.updated",
        timestamp: new Date().toISOString(),
        payload: { defaultsUpdated: true },
      });
    });

    await broadcastPromise;
    assert.match(receivedChunks.join(""), /event: connected/);
    assert.match(receivedChunks.join(""), /event: settings\.updated/);

    await stack.httpServer.close(1000);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    assert.equal(stack.sseHub.activeClientCount, 0);
    assert.equal(streamClosed, true);
  } finally {
    await stack.cleanup();
  }
});

test("Admin API serves built static panel, redirects /admin, blocks traversal, and persists full state across simulated restart", async () => {
  const stack = await createAdminTestStack();
  const persistedRootDir = stack.rootDir;
  try {
    const panelRes = await rawHttpRequest({ port: stack.port, path: "/panel/" });
    assert.equal(panelRes.statusCode, 200);
    assert.match(String(panelRes.headers["content-type"]), /text\/html/i);
    assert.match(panelRes.body, /<!doctype html>/i);

    const adminRedirect = await rawHttpRequest({ port: stack.port, path: "/admin" });
    assert.equal(adminRedirect.statusCode, 302);
    assert.equal(adminRedirect.headers.location, "/panel/");

    const traversalBlocked = await rawHttpRequest({ port: stack.port, path: "/panel/..%2f.env" });
    assert.equal(traversalBlocked.statusCode, 403);

    const authHeaders = {
      Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      "Content-Type": "application/json",
    };

    const intRes = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/integrations",
      headers: authHeaders,
      body: JSON.stringify({
        id: "discord-persist",
        type: "discord_webhook",
        name: "Persisted Discord",
        webhookUrl: VALID_DISCORD_WEBHOOK,
      }),
    });
    assert.equal(intRes.statusCode, 201);

    const svcRes = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "persisted-api",
        name: "Persisted API",
        type: "http",
        enabled: true,
        public: true,
        url: "https://api.example.com/persist",
        integrationIds: ["discord-persist"],
      }),
    });
    assert.equal(svcRes.statusCode, 201);

    await rawHttpRequest({
      port: stack.port,
      method: "PATCH",
      path: "/api/admin/settings",
      headers: authHeaders,
      body: JSON.stringify({
        monitorName: "Monitora Restarted",
        publicStatusEnabled: false,
        historyRetentionDays: 60,
        alertPreferences: { muteCheckErrors: true },
        defaults: { intervalSeconds: 90 },
      }),
    });

    await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services/persisted-api/check",
      headers: authHeaders,
      body: JSON.stringify({ dryRun: false }),
    });

    await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services/persisted-api/pause",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });

    stack.repository.openIncident("persisted-api", new Date("2026-06-15T10:00:00.000Z"), "Simulated outage");

    await stack.closeServerAndDb();
    clearRuntimeSecrets();

    const restartedStack = await createAdminTestStack({ rootDir: persistedRootDir });
    try {
      const servicesAfterRestart = await rawHttpRequest({
        port: restartedStack.port,
        path: "/api/admin/services",
        headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
      });
      assert.equal(servicesAfterRestart.statusCode, 200);
      const servicesPayload = parseJsonBody<AdminServicesListResponse>(servicesAfterRestart);
      assert.equal(servicesPayload.targets.length, 1);
      assert.equal(servicesPayload.targets[0].id, "persisted-api");
      assert.equal(servicesPayload.targets[0].paused, true);
      assert.equal(servicesPayload.defaults.intervalSeconds, 90);

      const settingsAfterRestart = await rawHttpRequest({
        port: restartedStack.port,
        path: "/api/admin/settings",
        headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
      });
      assert.equal(settingsAfterRestart.statusCode, 200);
      const settingsPayload = parseJsonBody<AdminSettingsResponse>(settingsAfterRestart);
      assert.equal(settingsPayload.monitorName, "Monitora Restarted");
      assert.equal(settingsPayload.publicStatusEnabled, false);
      assert.equal(settingsPayload.historyRetentionDays, 60);
      assert.equal(settingsPayload.alertPreferences.muteCheckErrors, true);

      assert.equal(
        restartedStack.integrationRegistry.resolveDiscordWebhookUrl("discord-persist"),
        VALID_DISCORD_WEBHOOK
      );

      const incidentsAfterRestart = await rawHttpRequest({
        port: restartedStack.port,
        path: "/api/admin/incidents?status=open",
        headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
      });
      assert.equal(incidentsAfterRestart.statusCode, 200);
      assert.equal(parseJsonBody<AdminIncidentsListResponse>(incidentsAfterRestart).total, 1);

      const historyAfterRestart = await rawHttpRequest({
        port: restartedStack.port,
        path: "/api/admin/services/persisted-api/history?hours=24",
        headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
      });
      assert.equal(historyAfterRestart.statusCode, 200);
      assert.ok(parseJsonBody<AdminServiceHistoryResponse>(historyAfterRestart).total >= 1);
    } finally {
      await restartedStack.cleanup();
    }
  } finally {
    await stack.closeServerAndDb();
    clearRuntimeSecrets();
    await rm(persistedRootDir, { recursive: true, force: true });
  }
});

test("PATCH /api/admin/services/:id clears optional string and numeric fields cleanly via empty string and null", async () => {
  const stack = await createAdminTestStack({
    env: {
      DISCORD_WEBHOOK_MAIN: VALID_DISCORD_WEBHOOK,
    },
  });
  try {
    stack.integrationRegistry.createIntegration({
      id: "discord-ops",
      type: "discord_webhook",
      name: "Ops Discord",
      webhookUrl: VALID_DISCORD_WEBHOOK,
    });

    const authHeaders = {
      Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      "Content-Type": "application/json",
    };

    const createHttp = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "clearable-api",
        name: "Clearable API",
        type: "http",
        enabled: true,
        public: true,
        url: "https://clearable.example.com",
        method: "GET",
        intervalSeconds: 15,
        discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
      }),
    });
    assert.equal(createHttp.statusCode, 201);
    const createdHttp = parseJsonBody<AdminTargetDetail>(createHttp);
    assert.equal(createdHttp.discordWebhookEnv, "DISCORD_WEBHOOK_MAIN");
    assert.equal(createdHttp.intervalSeconds, 15);

    const switchChannelRes = await rawHttpRequest({
      port: stack.port,
      method: "PATCH",
      path: "/api/admin/services/clearable-api",
      headers: authHeaders,
      body: JSON.stringify({
        integrationIds: ["discord-ops"],
        discordWebhookEnv: "",
        intervalSeconds: null,
      }),
    });
    assert.equal(switchChannelRes.statusCode, 200);
    const switchedDetail = parseJsonBody<AdminTargetDetail>(switchChannelRes);
    assert.deepEqual(switchedDetail.integrationIds, ["discord-ops"]);
    assert.equal(switchedDetail.discordWebhookEnv, undefined);
    assert.equal(switchedDetail.intervalSeconds, 60);

    const fetchedDetailRes = await rawHttpRequest({
      port: stack.port,
      path: "/api/admin/services/clearable-api",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(fetchedDetailRes.statusCode, 200);
    const fetchedDetail = parseJsonBody<AdminTargetDetail>(fetchedDetailRes);
    assert.equal(fetchedDetail.discordWebhookEnv, undefined);
    assert.equal(fetchedDetail.intervalSeconds, 60);

    const rawAfterHttpPatch = JSON.parse(await readFile(stack.configPath, "utf-8")) as {
      targets: Array<Record<string, unknown>>;
    };
    const rawHttpTarget = rawAfterHttpPatch.targets.find((item) => item.id === "clearable-api");
    assert.ok(rawHttpTarget);
    assert.equal("discordWebhookEnv" in rawHttpTarget, false);
    assert.equal("intervalSeconds" in rawHttpTarget, false);

    const createHost = await rawHttpRequest({
      port: stack.port,
      method: "POST",
      path: "/api/admin/services",
      headers: authHeaders,
      body: JSON.stringify({
        id: "clearable-host",
        name: "Clearable Host",
        type: "host",
        enabled: true,
        public: false,
        metricsUrl: "http://node-exporter:9100/metrics",
        diskMountpoint: "/",
        cpuThresholdPercent: 85,
        diskThresholdPercent: 90,
        integrationIds: ["discord-ops"],
      }),
    });
    assert.equal(createHost.statusCode, 201);

    const clearDiskRes = await rawHttpRequest({
      port: stack.port,
      method: "PATCH",
      path: "/api/admin/services/clearable-host",
      headers: authHeaders,
      body: JSON.stringify({
        diskThresholdPercent: null,
      }),
    });
    assert.equal(clearDiskRes.statusCode, 200);
    const clearedHost = parseJsonBody<AdminTargetDetail>(clearDiskRes);
    assert.equal(clearedHost.cpuThresholdPercent, 85);
    assert.equal(clearedHost.diskThresholdPercent, undefined);

    const rawAfterHostPatch = JSON.parse(await readFile(stack.configPath, "utf-8")) as {
      targets: Array<Record<string, unknown>>;
    };
    const rawHostTarget = rawAfterHostPatch.targets.find((item) => item.id === "clearable-host");
    assert.ok(rawHostTarget);
    assert.equal(rawHostTarget.cpuThresholdPercent, 85);
    assert.equal("diskThresholdPercent" in rawHostTarget, false);
  } finally {
    await stack.cleanup();
  }
});
