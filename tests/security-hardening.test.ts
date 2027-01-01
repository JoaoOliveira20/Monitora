import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadTargetsConfig } from "../src/config/loader.js";
import { ConfigValidationError, parseMonitoraConfig } from "../src/config/schema.js";
import { checkHttpTarget } from "../src/monitoring/http-monitor.js";
import { validateLogFilePath } from "../src/security/path-guard.js";
import {
  clearRuntimeSecrets,
  redactSensitiveText,
  registerRuntimeSecret,
  unregisterRuntimeSecret,
} from "../src/security/redaction.js";
import { resolveSecretCipher, SecretCipher, SecretCipherError } from "../src/security/secret-cipher.js";
import {
  resolveAndValidateHostname,
  validateDiscordWebhookUrl,
  validateTargetUrlPolicy,
  validateTelegramCredentials,
  type SsrfPolicy,
} from "../src/security/ssrf.js";
import { HostMonitor } from "../src/system/host-metrics.js";
import { SystemLogger } from "../src/utils/logger.js";

test("redaction scrubs Discord webhook URLs across official subdomains and API versions", () => {
  const token = "a".repeat(68);
  const samples = [
    `Webhook https://discord.com/api/webhooks/123456789012345678/${token} failed`,
    `Webhook https://ptb.discord.com/api/webhooks/123456789012345678/${token} failed`,
    `Webhook https://canary.discord.com/api/webhooks/123456789012345678/${token} failed`,
    `Webhook https://discord.com/api/v10/webhooks/123456789012345678/${token} failed`,
    `Webhook https://discordapp.com/api/webhooks/123456789012345678/${token} failed`,
  ];

  for (const sample of samples) {
    const redacted = redactSensitiveText(sample);
    assert.equal(redacted, "Webhook https://discord.com/api/webhooks/[REDACTED] failed");
    assert.ok(!redacted.includes(token));
  }
});

test("redaction scrubs Discord bot tokens, Telegram URLs, and raw Telegram tokens", () => {
  const discordBotToken = `${"M".repeat(24)}.${"A".repeat(6)}.${"B".repeat(32)}`;
  const telegramToken = `123456789:${"T".repeat(35)}`;

  const discordRedacted = redactSensitiveText(`Bot login error using ${discordBotToken}`);
  assert.ok(!discordRedacted.includes(discordBotToken));
  assert.match(discordRedacted, /\[REDACTED\]/);

  const telegramUrlRedacted = redactSensitiveText(
    `POST https://api.telegram.org/bot${telegramToken}/sendMessage returned 401`
  );
  assert.ok(!telegramUrlRedacted.includes(telegramToken));
  assert.equal(telegramUrlRedacted, "POST https://api.telegram.org/bot[REDACTED]/sendMessage returned 401");

  const telegramRawRedacted = redactSensitiveText(`Invalid credentials ${telegramToken}`);
  assert.ok(!telegramRawRedacted.includes(telegramToken));
  assert.equal(telegramRawRedacted, "Invalid credentials [REDACTED]");
});

test("redaction scrubs quoted JSON secrets, HTTP auth headers, cookies, CSRF tokens, and URL userinfo", () => {
  const jsonInput = JSON.stringify({
    token: "secret-val",
    password: "my-super-password",
    webhook_url: "https://internal.example/hook",
  });
  const redactedJson = redactSensitiveText(jsonInput);
  assert.ok(!redactedJson.includes("secret-val"));
  assert.ok(!redactedJson.includes("my-super-password"));
  assert.ok(!redactedJson.includes("https://internal.example/hook"));
  assert.match(redactedJson, /"token":"\[REDACTED\]"/);

  const headerBlock = [
    "Authorization: Bearer super-secret-bearer-token-12345",
    "Cookie: monitora_admin_session=abcdef0123456789abcdef0123456789",
    "Set-Cookie: monitora_admin_session=fedcba9876543210fedcba9876543210; HttpOnly",
    "X-Monitora-CSRF: csrf-secret-value-99999",
    "X-Monitora-Token: token-secret-value-88888",
  ].join("\n");
  const redactedHeaders = redactSensitiveText(headerBlock);
  assert.ok(!redactedHeaders.includes("super-secret-bearer-token-12345"));
  assert.ok(!redactedHeaders.includes("abcdef0123456789abcdef0123456789"));
  assert.ok(!redactedHeaders.includes("fedcba9876543210fedcba9876543210"));
  assert.ok(!redactedHeaders.includes("csrf-secret-value-99999"));
  assert.ok(!redactedHeaders.includes("token-secret-value-88888"));

  const inlineCsrf = redactSensitiveText('headers X-Monitora-CSRF="inline-csrf-token-value"');
  assert.ok(!inlineCsrf.includes("inline-csrf-token-value"));

  const userinfo = redactSensitiveText("Failed to reach https://admin:s3cr3tP4ss@db.internal:5432/metrics");
  assert.equal(userinfo, "Failed to reach https://admin:[REDACTED]@db.internal:5432/metrics");
});

test("redaction supports dynamic registerRuntimeSecret and unregisterRuntimeSecret lifecycle", () => {
  const dynamicSecret = "MonitoraRuntimeSecretValue_987654321";
  const shortSecret = "too-short";

  try {
    registerRuntimeSecret(dynamicSecret);
    registerRuntimeSecret(shortSecret);

    assert.equal(
      redactSensitiveText(`Leak check: ${dynamicSecret} and ${shortSecret}`),
      `Leak check: [REDACTED] and ${shortSecret}`
    );

    unregisterRuntimeSecret(dynamicSecret);
    assert.equal(
      redactSensitiveText(`After unregister: ${dynamicSecret}`),
      `After unregister: ${dynamicSecret}`
    );
  } finally {
    unregisterRuntimeSecret(dynamicSecret);
    clearRuntimeSecrets();
  }
});

test("SecretCipher performs AES-256-GCM round-trip and rejects AAD mismatch, tampering, and bad keys", () => {
  assert.throws(() => new SecretCipher(randomBytes(16)), SecretCipherError);

  const cipher = new SecretCipher(randomBytes(32));
  const plaintext = JSON.stringify({ webhookUrl: "https://discord.com/api/webhooks/1/abc", note: "olá" });

  const encryptedA = cipher.encrypt(plaintext, "integration:discord-ops");
  const encryptedB = cipher.encrypt(plaintext, "integration:discord-ops");
  assert.notEqual(encryptedA, encryptedB);
  assert.ok(encryptedA.startsWith("v1:"));
  assert.ok(!encryptedA.includes("discord.com"));

  assert.equal(cipher.decrypt(encryptedA, "integration:discord-ops"), plaintext);

  assert.throws(() => cipher.decrypt(encryptedA, "integration:other-id"), SecretCipherError);

  const parts = encryptedA.split(":");
  const tamperedCiphertextByte = parts[3].startsWith("00") ? `ff${parts[3].slice(2)}` : `00${parts[3].slice(2)}`;
  const tamperedPayload = `${parts[0]}:${parts[1]}:${parts[2]}:${tamperedCiphertextByte}`;
  assert.throws(() => cipher.decrypt(tamperedPayload, "integration:discord-ops"), SecretCipherError);

  const tamperedTag = `${parts[0]}:${parts[1]}:${"00".repeat(16)}:${parts[3]}`;
  assert.throws(() => cipher.decrypt(tamperedTag, "integration:discord-ops"), SecretCipherError);

  assert.throws(() => cipher.decrypt("v2:bad:payload", "integration:discord-ops"), SecretCipherError);
  assert.throws(() => cipher.encrypt("secret", ""), SecretCipherError);
  assert.throws(() => cipher.decrypt(encryptedA, ""), SecretCipherError);
});

test("resolveSecretCipher auto-generates and reloads .secret-key in dataDir and validates env override", async () => {
  const dir = await mkdtemp(join(tmpdir(), "monitora-sec-cipher-"));
  try {
    const firstCipher = resolveSecretCipher(dir, {});
    const persistedKeyHex = (await readFile(join(dir, ".secret-key"), "utf-8")).trim();
    assert.match(persistedKeyHex, /^[0-9a-f]{64}$/);
    assert.equal(redactSensitiveText(`key=${persistedKeyHex}`), "key=[REDACTED]");

    const sealed = firstCipher.encrypt("persisted-secret-payload", "ctx:1");

    const reloadedCipher = resolveSecretCipher(dir, {});
    assert.equal(reloadedCipher.decrypt(sealed, "ctx:1"), "persisted-secret-payload");

    const envKey = randomBytes(32).toString("hex");
    const envCipher = resolveSecretCipher(dir, { MONITORA_SECRET_KEY: envKey });
    assert.throws(() => envCipher.decrypt(sealed, "ctx:1"), SecretCipherError);
    assert.equal(envCipher.decrypt(envCipher.encrypt("env-secret", "ctx:env"), "ctx:env"), "env-secret");

    assert.throws(() => resolveSecretCipher(dir, { MONITORA_SECRET_KEY: "not-hex-64" }), SecretCipherError);
  } finally {
    clearRuntimeSecrets();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SSRF policy hard-blocks cloud metadata, unsafe protocols, and embedded credentials regardless of allowPrivateTargets", async () => {
  const permissivePolicy: SsrfPolicy = {
    allowPrivateTargets: true,
    allowedPrivateHosts: new Set(["metadata.google.internal", "169.254.169.254"]),
  };

  const hardBlockedUrls = [
    "http://169.254.169.254/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[fd00:ec2::254]/latest/meta-data/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://sub.metadata.google.internal/",
    "http://100.100.100.200/latest/meta-data/",
    "http://[fe80::1]/",
    "file:///etc/passwd",
    "ftp://example.com/file",
    "https://user:pass@example.com/health",
  ];

  for (const candidate of hardBlockedUrls) {
    const result = validateTargetUrlPolicy(candidate, { policy: permissivePolicy });
    assert.equal(result.ok, false, `Expected ${candidate} to be blocked`);
  }

  const httpsOnlyResult = validateTargetUrlPolicy("http://example.com/", {
    requireHttps: true,
    policy: permissivePolicy,
  });
  assert.equal(httpsOnlyResult.ok, false);

  const mappedMetadataDns = await resolveAndValidateHostname(
    "rebind.example",
    permissivePolicy,
    async () => [{ address: "::ffff:169.254.169.254", family: 6 }]
  );
  assert.equal(mappedMetadataDns.ok, false);
});

test("SSRF policy differentiates strict private rejection, allowPrivateTargets, and allowedPrivateHosts", async () => {
  const strictPolicy: SsrfPolicy = {
    allowPrivateTargets: false,
    allowedPrivateHosts: new Set(),
  };

  for (const privateUrl of [
    "http://127.0.0.1:9100/metrics",
    "http://localhost:9100/metrics",
    "http://10.0.0.15:8080/health",
    "http://172.18.0.4:9100/metrics",
    "http://192.168.1.50/health",
    "http://[::1]:8080/health",
  ]) {
    assert.equal(validateTargetUrlPolicy(privateUrl, { policy: strictPolicy }).ok, false);
  }

  const allowAllPrivate: SsrfPolicy = {
    allowPrivateTargets: true,
    allowedPrivateHosts: new Set(),
  };
  assert.equal(validateTargetUrlPolicy("http://127.0.0.1:9100/metrics", { policy: allowAllPrivate }).ok, true);
  assert.equal(validateTargetUrlPolicy("http://192.168.1.50/health", { policy: allowAllPrivate }).ok, true);

  const allowSpecificHost: SsrfPolicy = {
    allowPrivateTargets: false,
    allowedPrivateHosts: new Set(["node-exporter"]),
  };

  const allowedDns = await resolveAndValidateHostname("node-exporter", allowSpecificHost, async () => [
    { address: "172.18.0.5", family: 4 },
  ]);
  assert.equal(allowedDns.ok, true);

  const blockedOtherHostDns = await resolveAndValidateHostname("internal-admin", allowSpecificHost, async () => [
    { address: "172.18.0.5", family: 4 },
  ]);
  assert.equal(blockedOtherHostDns.ok, false);

  const blockedMetadataEvenForAllowedHost = await resolveAndValidateHostname(
    "node-exporter",
    allowSpecificHost,
    async () => [{ address: "169.254.169.254", family: 4 }]
  );
  assert.equal(blockedMetadataEvenForAllowedHost.ok, false);
});

test("SSRF Discord webhook allowlist and Telegram credential validators enforce strict formats", () => {
  const validToken = "a".repeat(68);
  assert.equal(
    validateDiscordWebhookUrl(`https://discord.com/api/webhooks/123456789012345678/${validToken}`).ok,
    true
  );
  assert.equal(
    validateDiscordWebhookUrl(`https://ptb.discord.com/api/v10/webhooks/123456789012345678/${validToken}`).ok,
    true
  );
  assert.equal(
    validateDiscordWebhookUrl(`https://canary.discord.com/api/webhooks/123456789012345678/${validToken}`).ok,
    true
  );

  assert.equal(
    validateDiscordWebhookUrl(`http://discord.com/api/webhooks/123456789012345678/${validToken}`).ok,
    false
  );
  assert.equal(
    validateDiscordWebhookUrl(`https://evil.discord.com.attacker.test/api/webhooks/123456789012345678/${validToken}`)
      .ok,
    false
  );
  assert.equal(
    validateDiscordWebhookUrl(`https://discord.com:8443/api/webhooks/123456789012345678/${validToken}`).ok,
    false
  );
  assert.equal(
    validateDiscordWebhookUrl(`https://user:pass@discord.com/api/webhooks/123456789012345678/${validToken}`).ok,
    false
  );
  assert.equal(validateDiscordWebhookUrl("https://discord.com/api/v10/users/@me").ok, false);

  assert.equal(validateTelegramCredentials(`123456789:${"T".repeat(35)}`, "-1001234567890").ok, true);
  assert.equal(validateTelegramCredentials(`123456789:${"T".repeat(35)}`, "@ops_alerts_channel").ok, true);
  assert.equal(validateTelegramCredentials("not-a-valid-token", "-1001234567890").ok, false);
  assert.equal(validateTelegramCredentials(`123456789:${"T".repeat(35)}`, "invalid chat id").ok, false);
});

test("path-guard blocks sensitive files, pseudo-filesystems, traversal, and symlink escape while allowing valid log files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "monitora-sec-path-"));
  const allowedDir = join(dir, "logs");
  const outsideDir = join(dir, "outside");
  await mkdir(allowedDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const validLog = join(allowedDir, "app.log");
  const outsideFile = join(outsideDir, "secret.log");
  await writeFile(validLog, "INFO ok\n", "utf-8");
  await writeFile(outsideFile, "TOP SECRET\n", "utf-8");

  const options = {
    allowedDirs: [allowedDir],
    protectedExactPaths: [join(allowedDir, "protected-config.json")],
    enforceAllowedDirs: true,
  };

  try {
    const blockedCandidates = [
      join(allowedDir, ".env"),
      join(allowedDir, ".env.production"),
      join(allowedDir, "monitora.db"),
      join(allowedDir, "monitora.db-wal"),
      join(allowedDir, "private.key"),
      join(allowedDir, "cert.pem"),
      join(allowedDir, ".admin-token"),
      join(allowedDir, ".secret-key"),
      join(allowedDir, "protected-config.json"),
      "/dev/null",
      "/proc/self/environ",
      "/sys/kernel/hostname",
      join(allowedDir, "..", "outside", "secret.log"),
      outsideFile,
    ];

    for (const candidate of blockedCandidates) {
      const result = await validateLogFilePath(candidate, options);
      assert.equal(result.ok, false, `Expected path ${candidate} to be rejected`);
    }

    const escapeLinkDir = join(allowedDir, "escaped-link");
    let createdSymlink = false;
    try {
      await symlink(outsideDir, escapeLinkDir, process.platform === "win32" ? "junction" : "dir");
      createdSymlink = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") {
        throw error;
      }
    }
    if (createdSymlink) {
      const escapedViaLink = await validateLogFilePath(join(escapeLinkDir, "secret.log"), options);
      assert.equal(escapedViaLink.ok, false);
    }

    const allowedExisting = await validateLogFilePath(validLog, options);
    assert.equal(allowedExisting.ok, true);

    const allowedFuture = await validateLogFilePath(join(allowedDir, "subdir", "future.log"), options);
    assert.equal(allowedFuture.ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SystemLogger redacts sensitive object keys in details even for arbitrary non-pattern values", () => {
  const logger = new SystemLogger({ mirrorToConsole: false });
  const entry = logger.info("audit", "Checked payload", {
    details: {
      token: "arbitrary-short",
      secret: "plain-non-pattern",
      password: "abc",
      webhookUrl: "opaque-value",
      nested: {
        apiKey: "xyz123",
        safeField: "keep-visible",
      },
      statusCode: 200,
    },
  });

  assert.ok(entry.details);
  assert.equal(entry.details.token, "[REDACTED]");
  assert.equal(entry.details.secret, "[REDACTED]");
  assert.equal(entry.details.password, "[REDACTED]");
  assert.equal(entry.details.webhookUrl, "[REDACTED]");
  assert.equal(entry.details.statusCode, 200);
  const nested = entry.details.nested as Record<string, unknown>;
  assert.equal(nested.apiKey, "[REDACTED]");
  assert.equal(nested.safeField, "keep-visible");
});

test("parseMonitoraConfig enforces log pattern limits and loadTargetsConfig rejects dangerous env-refs", async () => {
  const baseDefaults = {
    intervalSeconds: 60,
    timeoutMs: 5000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
  };

  assert.throws(
    () =>
      parseMonitoraConfig({
        version: 1,
        defaults: baseDefaults,
        targets: [
          {
            id: "too-many-patterns",
            name: "Too Many Patterns",
            type: "log",
            enabled: false,
            path: "/var/log/monitored/app.log",
            patterns: Array.from({ length: 21 }, (_, idx) => `ERR_${idx}`),
            discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
          },
        ],
      }),
    ConfigValidationError
  );

  assert.throws(
    () =>
      parseMonitoraConfig({
        version: 1,
        defaults: baseDefaults,
        targets: [
          {
            id: "long-pattern",
            name: "Long Pattern",
            type: "log",
            enabled: false,
            path: "/var/log/monitored/app.log",
            patterns: ["E".repeat(201)],
            discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
          },
        ],
      }),
    ConfigValidationError
  );

  const dir = await mkdtemp(join(tmpdir(), "monitora-sec-envref-"));
  try {
    const adminTokenRefPath = join(dir, "admin-ref.json");
    await writeFile(
      adminTokenRefPath,
      JSON.stringify({
        version: 1,
        defaults: baseDefaults,
        targets: [
          {
            id: "bad-url-env",
            name: "Bad URL Env",
            type: "http",
            enabled: false,
            urlEnv: "MONITORA_ADMIN_TOKEN",
            discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
          },
        ],
      }),
      "utf-8"
    );
    assert.throws(() => loadTargetsConfig(adminTokenRefPath), ConfigValidationError);

    const discordTokenRefPath = join(dir, "discord-ref.json");
    await writeFile(
      discordTokenRefPath,
      JSON.stringify({
        version: 1,
        defaults: baseDefaults,
        targets: [
          {
            id: "bad-webhook-env",
            name: "Bad Webhook Env",
            type: "http",
            enabled: false,
            url: "https://example.com/health",
            discordWebhookEnv: "DISCORD_TOKEN",
          },
        ],
      }),
      "utf-8"
    );
    assert.throws(() => loadTargetsConfig(discordTokenRefPath), ConfigValidationError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("http-monitor and host-metrics reject DNS resolving to 169.254.169.254 even when ssrfPolicy is omitted", async () => {
  let fetchCalled = false;
  const mockFetch = (async () => {
    fetchCalled = true;
    return new Response("ok", { status: 200 });
  }) as unknown as typeof fetch;

  const metadataLookup = async () => [{ address: "169.254.169.254", family: 4 }];

  const httpResult = await checkHttpTarget(
    {
      id: "http-dns-meta",
      name: "HTTP DNS Metadata",
      type: "http",
      enabled: true,
      intervalSeconds: 60,
      timeoutMs: 2000,
      failureThreshold: 2,
      recoveryThreshold: 1,
      cooldownSeconds: 900,
      discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
      url: "http://metadata-rebind.example.test/latest/meta-data/",
      method: "GET",
    },
    undefined,
    {
      lookupFn: metadataLookup,
      fetchFn: mockFetch,
    }
  );
  assert.equal(httpResult.success, false);
  assert.equal(httpResult.isCheckError, true);
  assert.equal(fetchCalled, false);

  const hostMonitor = new HostMonitor({
    lookupFn: metadataLookup,
    fetchFn: mockFetch,
  });
  const hostResult = await hostMonitor.checkTarget({
    id: "host-dns-meta",
    name: "Host DNS Metadata",
    type: "host",
    enabled: true,
    intervalSeconds: 60,
    timeoutMs: 2000,
    failureThreshold: 2,
    recoveryThreshold: 1,
    cooldownSeconds: 900,
    discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
    metricsUrl: "http://metadata-rebind.example.test:9100/metrics",
    diskMountpoint: "/",
    cpuThresholdPercent: 90,
  });
  assert.equal(hostResult.success, false);
  assert.equal(hostResult.isCheckError, true);
  assert.equal(fetchCalled, false);
});
