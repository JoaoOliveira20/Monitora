import assert from "node:assert/strict";
import { test } from "node:test";

import {
  formatBytes,
  formatDate,
  formatDateTime,
  formatDuration,
  formatLatency,
  formatPercent,
  formatRelativeTime,
  formatShortDateTime,
  formatSslConditionLabel,
  formatStatusLabel,
  formatTargetTypeLabel,
  formatTime,
  formatUptimePercent,
} from "../web/src/lib/formatters.js";
import {
  buildTargetPayload,
  createDefaultFormValues,
  serviceFormSchema,
  slugifyTargetId,
  targetDetailToFormValues,
  type ServiceFormValues,
} from "../web/src/schemas/service.js";
import type { AdminTargetDetail } from "../web/src/types/api.js";

function withBaseValues(overrides: Partial<ServiceFormValues>): ServiceFormValues {
  return {
    ...createDefaultFormValues(overrides.type ?? "http"),
    id: "service-1",
    name: "Service One",
    integrationIds: ["discord-ops"],
    ...overrides,
  };
}

test("slugifyTargetId normalizes diacritics, casing, symbols, edges, and max length", () => {
  assert.equal(slugifyTargetId("API Produção Principal!"), "api-producao-principal");
  assert.equal(slugifyTargetId("  ---My_Service 01---  "), "my_service-01");
  assert.equal(slugifyTargetId("!!!@@@###"), "");
  assert.equal(slugifyTargetId("a".repeat(80)).length, 64);
});

test("serviceFormSchema validates HTTP targets in direct and env modes and rejects invalid inputs", () => {
  const validDirect = serviceFormSchema.safeParse(
    withBaseValues({
      type: "http",
      urlMode: "direct",
      url: "https://api.example.com/health",
      method: "HEAD",
      intervalSeconds: "30",
      timeoutMs: "4000",
    })
  );
  assert.equal(validDirect.success, true);

  const validEnv = serviceFormSchema.safeParse(
    withBaseValues({
      type: "http",
      urlMode: "env",
      url: "",
      urlEnv: "API_HEALTH_URL",
      integrationIds: [],
      discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    })
  );
  assert.equal(validEnv.success, true);

  const invalidProtocol = serviceFormSchema.safeParse(
    withBaseValues({
      type: "http",
      urlMode: "direct",
      url: "ftp://example.com/file",
    })
  );
  assert.equal(invalidProtocol.success, false);

  const missingChannel = serviceFormSchema.safeParse(
    withBaseValues({
      type: "http",
      urlMode: "direct",
      url: "https://api.example.com/health",
      integrationIds: [],
    })
  );
  assert.equal(missingChannel.success, false);

  const partialTelegram = serviceFormSchema.safeParse(
    withBaseValues({
      type: "http",
      urlMode: "direct",
      url: "https://api.example.com/health",
      integrationIds: [],
      telegramBotTokenEnv: "TELEGRAM_BOT_TOKEN",
      telegramChatIdEnv: "",
    })
  );
  assert.equal(partialTelegram.success, false);
});

test("serviceFormSchema validates SSL, Log, and Host targets with type-specific constraints", () => {
  const validSsl = serviceFormSchema.safeParse(
    withBaseValues({
      type: "ssl",
      urlMode: "direct",
      url: "https://secure.example.com",
      warnDaysBeforeExpiry: "21",
    })
  );
  assert.equal(validSsl.success, true);

  const httpOnSslRejected = serviceFormSchema.safeParse(
    withBaseValues({
      type: "ssl",
      urlMode: "direct",
      url: "http://insecure.example.com",
    })
  );
  assert.equal(httpOnSslRejected.success, false);

  const validLog = serviceFormSchema.safeParse(
    withBaseValues({
      type: "log",
      path: "/var/log/monitored/app.log",
      patterns: ["ERROR", "FATAL"],
    })
  );
  assert.equal(validLog.success, true);

  const emptyLogPatterns = serviceFormSchema.safeParse(
    withBaseValues({
      type: "log",
      path: "/var/log/monitored/app.log",
      patterns: [],
    })
  );
  assert.equal(emptyLogPatterns.success, false);

  const validHost = serviceFormSchema.safeParse(
    withBaseValues({
      type: "host",
      metricsUrl: "http://node-exporter:9100/metrics",
      diskMountpoint: "/",
      cpuThresholdPercent: "85",
      memoryThresholdPercent: "90",
      diskThresholdPercent: "95",
    })
  );
  assert.equal(validHost.success, true);

  const enabledHostNoThresholds = serviceFormSchema.safeParse(
    withBaseValues({
      type: "host",
      enabled: true,
      metricsUrl: "http://node-exporter:9100/metrics",
      cpuThresholdPercent: "",
      memoryThresholdPercent: "",
      diskThresholdPercent: "",
    })
  );
  assert.equal(enabledHostNoThresholds.success, false);

  const disabledHostNoThresholds = serviceFormSchema.safeParse(
    withBaseValues({
      type: "host",
      enabled: false,
      metricsUrl: "http://node-exporter:9100/metrics",
      cpuThresholdPercent: "",
      memoryThresholdPercent: "",
      diskThresholdPercent: "",
    })
  );
  assert.equal(disabledHostNoThresholds.success, true);
});

test("createDefaultFormValues, targetDetailToFormValues, and buildTargetPayload map all 4 target types accurately", () => {
  assert.equal(createDefaultFormValues("http").public, true);
  assert.equal(createDefaultFormValues("ssl").intervalSeconds, "3600");
  assert.equal(createDefaultFormValues("log").public, false);
  assert.equal(createDefaultFormValues("host").public, false);

  const httpPayloadCreate = buildTargetPayload(
    withBaseValues({
      type: "http",
      id: "main-api",
      name: "Main API",
      urlMode: "direct",
      url: "https://api.example.com/health",
      method: "GET",
      intervalSeconds: "30",
      path: "/should/be/ignored",
      metricsUrl: "http://ignored:9100/metrics",
    }),
    false
  );
  assert.equal(httpPayloadCreate.id, "main-api");
  assert.equal(httpPayloadCreate.url, "https://api.example.com/health");
  assert.equal(httpPayloadCreate.intervalSeconds, 30);
  assert.equal(httpPayloadCreate.path, undefined);
  assert.equal(httpPayloadCreate.metricsUrl, undefined);

  const sslPayloadEdit = buildTargetPayload(
    withBaseValues({
      type: "ssl",
      id: "ssl-site",
      name: "SSL Site",
      urlMode: "env",
      urlEnv: "SITE_SSL_URL",
      warnDaysBeforeExpiry: "15",
    }),
    true
  );
  assert.equal("id" in sslPayloadEdit, false);
  assert.equal(sslPayloadEdit.urlEnv, "SITE_SSL_URL");
  assert.equal(sslPayloadEdit.warnDaysBeforeExpiry, 15);

  const editClearedHttp = buildTargetPayload(
    withBaseValues({
      type: "http",
      id: "main-api",
      name: "Main API",
      urlMode: "direct",
      url: "https://api.example.com/health",
      integrationIds: [],
      discordChannelId: "",
      discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
      telegramBotTokenEnv: "",
      telegramChatIdEnv: "",
      intervalSeconds: "",
      timeoutMs: "",
      failureThreshold: "",
      recoveryThreshold: "",
      cooldownSeconds: "",
    }),
    true
  );
  assert.deepEqual(editClearedHttp.integrationIds, []);
  assert.equal(editClearedHttp.discordChannelId, "");
  assert.equal(editClearedHttp.discordWebhookEnv, "DISCORD_WEBHOOK_MAIN");
  assert.equal(editClearedHttp.telegramBotTokenEnv, "");
  assert.equal(editClearedHttp.telegramChatIdEnv, "");
  assert.equal(editClearedHttp.intervalSeconds, null);
  assert.equal(editClearedHttp.timeoutMs, null);
  assert.equal(editClearedHttp.failureThreshold, null);
  assert.equal(editClearedHttp.recoveryThreshold, null);
  assert.equal(editClearedHttp.cooldownSeconds, null);

  const editClearedHost = buildTargetPayload(
    withBaseValues({
      type: "host",
      id: "host-node",
      name: "Host Node",
      metricsUrl: "http://node-exporter:9100/metrics",
      cpuThresholdPercent: "85",
      memoryThresholdPercent: "",
      diskThresholdPercent: "",
      intervalSeconds: "30",
    }),
    true
  );
  assert.equal(editClearedHost.cpuThresholdPercent, 85);
  assert.equal(editClearedHost.memoryThresholdPercent, null);
  assert.equal(editClearedHost.diskThresholdPercent, null);
  assert.equal(editClearedHost.intervalSeconds, 30);
  assert.equal(editClearedHost.timeoutMs, null);

  const logPayload = buildTargetPayload(
    withBaseValues({
      type: "log",
      id: "error-log",
      name: "Error Log",
      path: "/var/log/monitored/err.log",
      patterns: [" ERROR ", "CRITICAL"],
    }),
    false
  );
  assert.equal(logPayload.path, "/var/log/monitored/err.log");
  assert.deepEqual(logPayload.patterns, ["ERROR", "CRITICAL"]);

  const hostPayload = buildTargetPayload(
    withBaseValues({
      type: "host",
      id: "host-node",
      name: "Host Node",
      metricsUrl: "http://node-exporter:9100/metrics",
      diskMountpoint: "",
      cpuThresholdPercent: "80",
      memoryThresholdPercent: "",
      diskThresholdPercent: "92",
    }),
    false
  );
  assert.equal(hostPayload.diskMountpoint, "/");
  assert.equal(hostPayload.cpuThresholdPercent, 80);
  assert.equal(hostPayload.memoryThresholdPercent, undefined);
  assert.equal(hostPayload.diskThresholdPercent, 92);

  const sampleDetail: AdminTargetDetail = {
    id: "main-api",
    name: "Main API",
    type: "http",
    enabled: true,
    public: true,
    paused: false,
    status: "UP",
    healthState: "operational",
    intervalSeconds: 60,
    timeoutMs: 8000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    lastCheckedAt: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastLatencyMs: 42,
    lastError: null,
    checkError: null,
    consecutiveFailures: 0,
    consecutiveSuccesses: 1,
    uptime24h: 100,
    uptime7d: 99.95,
    uptime30d: 99.9,
    targetSummary: "env:MAIN_API_URL",
    integrationIds: ["discord-ops"],
    hasDiscordWebhookEnv: false,
    hasTelegramEnv: false,
    urlEnv: "MAIN_API_URL",
    method: "HEAD",
    lastMetadata: null,
  };

  const formValues = targetDetailToFormValues(sampleDetail, {
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
  });
  assert.equal(formValues.urlMode, "env");
  assert.equal(formValues.urlEnv, "MAIN_API_URL");
  assert.equal(formValues.method, "HEAD");
  assert.equal(formValues.intervalSeconds, "");
  assert.equal(formValues.timeoutMs, "8000");
});

test("web formatters handle dates, relative time, durations, latency, percentages, bytes, and labels", () => {
  const isoDate = "2026-06-15T14:30:05.000Z";
  assert.notEqual(formatDateTime(isoDate), "—");
  assert.notEqual(formatShortDateTime(isoDate), "—");
  assert.notEqual(formatTime(isoDate), "—");
  assert.notEqual(formatDate(isoDate), "—");
  assert.equal(formatDateTime(null), "—");
  assert.equal(formatDateTime("not-a-date"), "—");

  const nowMs = Date.parse("2026-06-15T14:30:05.000Z");
  assert.equal(formatRelativeTime(nowMs - 2_000, nowMs), "agora");
  assert.equal(formatRelativeTime(null, nowMs), "—");
  assert.notEqual(formatRelativeTime(nowMs - 30_000, nowMs), "—");
  assert.notEqual(formatRelativeTime(nowMs - 10 * 60_000, nowMs), "—");
  assert.notEqual(formatRelativeTime(nowMs - 3 * 3_600_000, nowMs), "—");
  assert.notEqual(formatRelativeTime(nowMs - 5 * 86_400_000, nowMs), "—");
  assert.equal(formatRelativeTime(nowMs - 45 * 86_400_000, nowMs), formatDate(nowMs - 45 * 86_400_000));

  assert.equal(formatDuration(null), "—");
  assert.equal(formatDuration(-10), "—");
  assert.equal(formatDuration(450), "450ms");
  assert.equal(formatDuration(15_000), "15s");
  assert.equal(formatDuration(125_000), "2m 5s");
  assert.equal(formatDuration(3_720_000), "1h 2m");
  assert.equal(formatDuration(90_000_000), "1d 1h");

  assert.equal(formatLatency(null), "—");
  assert.equal(formatLatency(84.6), "85 ms");
  assert.equal(formatLatency(1450), "1.45 s");

  assert.equal(formatUptimePercent(null), "—");
  assert.equal(formatUptimePercent(100), "100%");
  assert.equal(formatUptimePercent(99.954), "99.95%");

  assert.equal(formatPercent(null), "—");
  assert.equal(formatPercent(45.67, 1), "45.7%");

  assert.equal(formatBytes(null), "—");
  assert.equal(formatBytes(-1), "—");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.00 KB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.00 MB");

  assert.equal(formatStatusLabel("operational"), "Operacional");
  assert.equal(formatStatusLabel("degraded"), "Degradado");
  assert.equal(formatStatusLabel("outage"), "Indisponível");
  assert.equal(formatStatusLabel("paused"), "Pausado");
  assert.equal(formatStatusLabel("disabled"), "Desativado");
  assert.equal(formatStatusLabel("unknown"), "Sem dados");

  assert.equal(formatTargetTypeLabel("http"), "HTTP");
  assert.equal(formatTargetTypeLabel("ssl"), "SSL");
  assert.equal(formatTargetTypeLabel("log"), "LOG");
  assert.equal(formatTargetTypeLabel("host"), "HOST");

  assert.equal(formatSslConditionLabel("valid"), "Válido");
  assert.equal(formatSslConditionLabel("expiring_soon"), "Expirando em breve");
  assert.equal(formatSslConditionLabel("expired"), "Expirado");
  assert.equal(formatSslConditionLabel("invalid"), "Inválido");
  assert.equal(formatSslConditionLabel("check_error"), "Erro de checagem");
  assert.equal(formatSslConditionLabel(undefined), "Desconhecido");
});
