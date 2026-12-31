import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { parseMonitoraConfig } from "../src/config/schema.js";
import {
  buildDefaultDisplayName,
  buildStarterTargetsConfig,
  buildTargetIdFromHostname,
  isValidDiscordSnowflake,
  isValidDiscordWebhookUrl,
  isValidHttpPort,
  isValidTelegramBotToken,
  isValidTelegramChatId,
  normalizeMonitorUrl,
  parseEnvFile,
  upsertEnvContent,
} from "../src/cli/setup.js";

test("parseEnvFile strips BOM, ignores comments, and unwraps surrounding quotes", () => {
  const raw = '\uFEFF# comment\nMONITOR_NAME="My Monitor"\nHTTP_PORT=\'3000\'\nEMPTY=\nINVALID_LINE\n';
  const parsed = parseEnvFile(raw);

  assert.equal(parsed.get("MONITOR_NAME"), "My Monitor");
  assert.equal(parsed.get("HTTP_PORT"), "3000");
  assert.equal(parsed.get("EMPTY"), "");
  assert.equal(parsed.has("INVALID_LINE"), false);
});

test("upsertEnvContent preserves comments, unrelated keys, and appends missing keys", () => {
  const base = "# header\nNODE_ENV=development\nHTTP_PORT=\nOTHER_KEY=keep-me\n";
  const updates = new Map<string, string>([
    ["HTTP_PORT", "3000"],
    ["MONITOR_NAME", "Status Hub"],
  ]);

  const updated = upsertEnvContent(base, updates);

  assert.match(updated, /^# header\n/);
  assert.match(updated, /^HTTP_PORT=3000$/m);
  assert.match(updated, /^OTHER_KEY=keep-me$/m);
  assert.match(updated, /^MONITOR_NAME=Status Hub$/m);
});

test("isValidDiscordWebhookUrl accepts official webhook URLs and rejects invalid or spoofed hosts", () => {
  assert.equal(
    isValidDiscordWebhookUrl("https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz1234567890"),
    true
  );
  assert.equal(
    isValidDiscordWebhookUrl("https://canary.discord.com/api/webhooks/123456789012345678/token_value-123"),
    true
  );
  assert.equal(isValidDiscordWebhookUrl("http://discord.com/api/webhooks/123456789012345678/token"), false);
  assert.equal(isValidDiscordWebhookUrl("https://evil.example.com/api/webhooks/123456789012345678/token"), false);
  assert.equal(isValidDiscordWebhookUrl("not-a-url"), false);
});

test("Telegram and Discord snowflake validators match expected formats", () => {
  assert.equal(isValidTelegramBotToken("123456789:ABCDEFGHIJKLMNOPQRSTUVWX1234"), true);
  assert.equal(isValidTelegramBotToken("bad-token"), false);

  assert.equal(isValidTelegramChatId("987654321"), true);
  assert.equal(isValidTelegramChatId("-1001234567890"), true);
  assert.equal(isValidTelegramChatId("@my_alerts_channel"), true);
  assert.equal(isValidTelegramChatId("abc"), false);

  assert.equal(isValidDiscordSnowflake("123456789012345678"), true);
  assert.equal(isValidDiscordSnowflake("12345"), false);
});

test("isValidHttpPort accepts integers 1..65535 and rejects invalid ports", () => {
  assert.equal(isValidHttpPort("3000"), true);
  assert.equal(isValidHttpPort("1"), true);
  assert.equal(isValidHttpPort("65535"), true);
  assert.equal(isValidHttpPort("0"), false);
  assert.equal(isValidHttpPort("65536"), false);
  assert.equal(isValidHttpPort("abc"), false);
});

test("normalizeMonitorUrl prepends https:// when omitted and rejects unsupported protocols", () => {
  const bare = normalizeMonitorUrl("example.com");
  assert.equal(bare.ok, true);
  if (bare.ok) {
    assert.equal(bare.url, "https://example.com");
    assert.equal(bare.isHttps, true);
  }

  const httpLocal = normalizeMonitorUrl("http://localhost:8080/health");
  assert.equal(httpLocal.ok, true);
  if (httpLocal.ok) {
    assert.equal(httpLocal.url, "http://localhost:8080/health");
    assert.equal(httpLocal.isHttps, false);
  }

  const ftp = normalizeMonitorUrl("ftp://example.com");
  assert.equal(ftp.ok, false);

  const incomplete = normalizeMonitorUrl("mywebsite");
  assert.equal(incomplete.ok, false);
});

test("buildTargetIdFromHostname and buildDefaultDisplayName produce clean identifiers", () => {
  assert.equal(buildTargetIdFromHostname("www.My-Site.com"), "my-site-com");
  assert.equal(buildDefaultDisplayName("www.example.com"), "Example.com");
});

test("buildStarterTargetsConfig generates schema-valid HTTP + SSL targets for Discord and Telegram", () => {
  const config = buildStarterTargetsConfig({
    url: "https://example.com",
    displayName: "Example.com",
    includeSsl: true,
    useDiscord: true,
    useTelegram: true,
    enabled: true,
  });

  assert.equal(config.targets.length, 2);
  assert.equal(config.targets[0].type, "http");
  assert.equal(config.targets[0].enabled, true);
  assert.equal(config.targets[0].discordWebhookEnv, "DISCORD_WEBHOOK_MAIN");
  assert.equal(config.targets[0].telegramBotTokenEnv, "TELEGRAM_BOT_TOKEN");
  assert.equal(config.targets[0].telegramChatIdEnv, "TELEGRAM_CHAT_ID");
  assert.equal(config.targets[1].type, "ssl");
  assert.equal(config.targets[1].enabled, true);
});

test("buildStarterTargetsConfig skips SSL for http:// URLs and disables targets when alerts are skipped", () => {
  const config = buildStarterTargetsConfig({
    url: "http://localhost:8080/health",
    displayName: "Local API",
    includeSsl: true,
    useDiscord: false,
    useTelegram: false,
    enabled: false,
  });

  assert.equal(config.targets.length, 1);
  assert.equal(config.targets[0].type, "http");
  assert.equal(config.targets[0].enabled, false);
  assert.equal(config.targets[0].discordWebhookEnv, "DISCORD_WEBHOOK_MAIN");
});

test("interactive setup CLI creates valid .env and config/targets.json in a fresh folder", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "monitora-setup-test-"));
  const repoRoot = process.cwd();
  const tsxCli = resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
  const setupScript = resolve(repoRoot, "src/cli/setup.ts");

  try {
    copyFileSync(resolve(repoRoot, ".env.example"), join(tempDir, ".env.example"));

    const answers = [
      "Demo Status",
      "3100",
      "4",
      "n",
      "example.com",
      "Example Home",
      "y",
    ].join("\n") + "\n";

    const run = spawnSync(process.execPath, [tsxCli, setupScript], {
      cwd: tempDir,
      input: answers,
      encoding: "utf-8",
      timeout: 15_000,
    });

    assert.equal(run.status, 0, `setup failed: ${run.stderr}\n${run.stdout}`);
    assert.equal(existsSync(join(tempDir, ".env")), true);
    assert.equal(existsSync(join(tempDir, "config/targets.json")), true);
    assert.equal(existsSync(join(tempDir, "data")), true);

    const envMap = parseEnvFile(readFileSync(join(tempDir, ".env"), "utf-8"));
    assert.equal(envMap.get("MONITOR_NAME"), "Demo Status");
    assert.equal(envMap.get("HTTP_PORT"), "3100");

    const parsedTargets = parseMonitoraConfig(JSON.parse(readFileSync(join(tempDir, "config/targets.json"), "utf-8")));
    assert.equal(parsedTargets.targets.length, 2);
    assert.equal(parsedTargets.targets[0].enabled, false);
    assert.equal(parsedTargets.targets[0].type, "http");
    assert.equal(parsedTargets.targets[1].type, "ssl");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("interactive setup CLI preserves existing Discord webhook and enabled targets when user presses Enter", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "monitora-setup-preserve-"));
  const repoRoot = process.cwd();
  const tsxCli = resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
  const setupScript = resolve(repoRoot, "src/cli/setup.ts");
  const fakeWebhook = "https://discord.com/api/webhooks/123456789012345678/existing_webhook_token_1234567890";

  try {
    copyFileSync(resolve(repoRoot, ".env.example"), join(tempDir, ".env.example"));

    const firstAnswers = [
      "Existing Monitor",
      "3000",
      "1",
      fakeWebhook,
      "n",
      "https://example.com",
      "Example Site",
      "n",
      "n",
    ].join("\n") + "\n";

    const firstRun = spawnSync(process.execPath, [tsxCli, setupScript], {
      cwd: tempDir,
      input: firstAnswers,
      encoding: "utf-8",
      timeout: 15_000,
    });
    assert.equal(firstRun.status, 0, `first setup failed: ${firstRun.stderr}\n${firstRun.stdout}`);
    assert.doesNotMatch(firstRun.stdout, /existing_webhook_token/);

    const secondAnswers = [
      "",
      "",
      "1",
      "",
      "n",
      "y",
      "n",
    ].join("\n") + "\n";

    const secondRun = spawnSync(process.execPath, [tsxCli, setupScript], {
      cwd: tempDir,
      input: secondAnswers,
      encoding: "utf-8",
      timeout: 15_000,
    });
    assert.equal(secondRun.status, 0, `second setup failed: ${secondRun.stderr}\n${secondRun.stdout}`);
    assert.doesNotMatch(secondRun.stdout, /existing_webhook_token/);

    const envMap = parseEnvFile(readFileSync(join(tempDir, ".env"), "utf-8"));
    assert.equal(envMap.get("DISCORD_WEBHOOK_MAIN"), fakeWebhook);
    assert.equal(envMap.get("MONITOR_NAME"), "Existing Monitor");

    const parsedTargets = parseMonitoraConfig(JSON.parse(readFileSync(join(tempDir, "config/targets.json"), "utf-8")));
    assert.equal(parsedTargets.targets.length, 1);
    assert.equal(parsedTargets.targets[0].enabled, true);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
