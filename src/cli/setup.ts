import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import { createInterface, type Interface } from "node:readline";
import { pathToFileURL } from "node:url";

import { parseMonitoraConfig, type MonitoraConfig, type Target } from "../config/schema.js";
import { sendAlertToDiscord } from "../discord/notifier.js";

const DISCORD_WEBHOOK_PATH_PATTERN = /^\/api\/webhooks\/\d+\/[\w-]+$/;
const ALLOWED_DISCORD_HOSTS = new Set([
  "discord.com",
  "ptb.discord.com",
  "canary.discord.com",
  "discordapp.com",
  "ptb.discordapp.com",
  "canary.discordapp.com",
]);
const TELEGRAM_BOT_TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]{20,}$/;
const TELEGRAM_CHAT_ID_PATTERN = /^(?:-?\d+|@[A-Za-z0-9_]{5,})$/;
const DISCORD_SNOWFLAKE_PATTERN = /^\d{17,20}$/;

export type AlertChannelChoice = "discord" | "telegram" | "both" | "skip";

export interface NormalizedUrlResult {
  ok: true;
  url: string;
  isHttps: boolean;
  hostname: string;
}

export interface NormalizedUrlError {
  ok: false;
  error: string;
}

export interface StarterTargetsOptions {
  url: string;
  displayName: string;
  includeSsl: boolean;
  useDiscord: boolean;
  useTelegram: boolean;
  enabled: boolean;
}

export function stripBom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

export function parseEnvFile(content: string): Map<string, string> {
  const entries = new Map<string, string>();
  const clean = stripBom(content);

  for (const rawLine of clean.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex < 1) {
      continue;
    }
    const key = trimmed.slice(0, separatorIndex).trim();
    let value = trimmed.slice(separatorIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    entries.set(key, value);
  }

  return entries;
}

function sanitizeEnvValue(value: string): string {
  return value.replace(/[\r\n]+/g, "").trim();
}

export function upsertEnvContent(baseContent: string, updates: ReadonlyMap<string, string>): string {
  const clean = stripBom(baseContent);
  const lineEnding = clean.includes("\r\n") ? "\r\n" : "\n";
  const lines = clean.length > 0 ? clean.split(/\r?\n/) : [];
  const handledKeys = new Set<string>();

  const updatedLines = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      return line;
    }
    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex < 1) {
      return line;
    }
    const key = trimmed.slice(0, separatorIndex).trim();
    if (!updates.has(key)) {
      return line;
    }
    handledKeys.add(key);
    const nextValue = sanitizeEnvValue(updates.get(key) ?? "");
    return `${key}=${nextValue}`;
  });

  for (const [key, value] of updates.entries()) {
    if (!handledKeys.has(key)) {
      updatedLines.push(`${key}=${sanitizeEnvValue(value)}`);
    }
  }

  const joined = updatedLines.join(lineEnding);
  return joined.endsWith(lineEnding) ? joined : `${joined}${lineEnding}`;
}

export function isValidDiscordWebhookUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return (
      parsed.protocol === "https:" &&
      ALLOWED_DISCORD_HOSTS.has(parsed.hostname.toLowerCase()) &&
      DISCORD_WEBHOOK_PATH_PATTERN.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

export function isValidTelegramBotToken(raw: string): boolean {
  return TELEGRAM_BOT_TOKEN_PATTERN.test(raw.trim());
}

export function isValidTelegramChatId(raw: string): boolean {
  return TELEGRAM_CHAT_ID_PATTERN.test(raw.trim());
}

export function isValidDiscordSnowflake(raw: string): boolean {
  return DISCORD_SNOWFLAKE_PATTERN.test(raw.trim());
}

export function isValidHttpPort(raw: string): boolean {
  if (!/^\d+$/.test(raw.trim())) {
    return false;
  }
  const port = Number(raw.trim());
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

export function normalizeMonitorUrl(rawInput: string): NormalizedUrlResult | NormalizedUrlError {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "URL cannot be empty." };
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: "Please enter a valid URL (for example, https://example.com)." };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http:// and https:// URLs are supported." };
  }

  const hostname = parsed.hostname;
  if (!hostname || (hostname !== "localhost" && !hostname.includes(".") && !hostname.includes(":"))) {
    return { ok: false, error: "Please include a full domain name (for example, https://example.com)." };
  }

  const normalized =
    parsed.pathname === "/" && parsed.search === "" && parsed.hash === ""
      ? `${parsed.protocol}//${parsed.host}`
      : parsed.toString();

  return {
    ok: true,
    url: normalized,
    isHttps: parsed.protocol === "https:",
    hostname,
  };
}

export function buildTargetIdFromHostname(hostname: string): string {
  const cleaned = hostname
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : "primary-website";
}

export function buildDefaultDisplayName(hostname: string): string {
  const withoutWww = hostname.replace(/^www\./i, "");
  if (withoutWww.length === 0) {
    return "Primary Website";
  }
  return withoutWww.charAt(0).toUpperCase() + withoutWww.slice(1);
}

export function buildStarterTargetsConfig(options: StarterTargetsOptions): MonitoraConfig {
  const parsed = new URL(options.url);
  const baseId = buildTargetIdFromHostname(parsed.hostname);
  const channelFields: {
    discordWebhookEnv?: string;
    telegramBotTokenEnv?: string;
    telegramChatIdEnv?: string;
  } = {};

  if (options.useDiscord || (!options.useDiscord && !options.useTelegram)) {
    channelFields.discordWebhookEnv = "DISCORD_WEBHOOK_MAIN";
  }
  if (options.useTelegram) {
    channelFields.telegramBotTokenEnv = "TELEGRAM_BOT_TOKEN";
    channelFields.telegramChatIdEnv = "TELEGRAM_CHAT_ID";
  }

  const rawTargets: Array<Record<string, unknown>> = [
    {
      id: `${baseId}-http`,
      name: options.displayName,
      type: "http",
      enabled: options.enabled,
      public: true,
      url: options.url,
      method: "GET",
      ...channelFields,
    },
  ];

  if (options.includeSsl && parsed.protocol === "https:") {
    rawTargets.push({
      id: `${baseId}-ssl`,
      name: `${options.displayName} SSL`,
      type: "ssl",
      enabled: options.enabled,
      public: true,
      url: options.url,
      warnDaysBeforeExpiry: 14,
      intervalSeconds: 3600,
      ...channelFields,
    });
  }

  return parseMonitoraConfig({
    version: 1,
    defaults: {
      intervalSeconds: 60,
      timeoutMs: 5000,
      failureThreshold: 2,
      recoveryThreshold: 1,
      cooldownSeconds: 900,
    },
    targets: rawTargets,
  });
}

function serializeMonitoraConfig(config: MonitoraConfig): string {
  const cleanTargets = config.targets.map((target) => stripUndefinedFields(target));
  return `${JSON.stringify(
    {
      version: config.version,
      defaults: config.defaults,
      targets: cleanTargets,
    },
    null,
    2
  )}\n`;
}

function stripUndefinedFields(target: Target): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(target)) {
    if (value !== undefined) {
      record[key] = value;
    }
  }
  return record;
}

function loadExistingEnabledCount(targetsPath: string): { exists: boolean; total: number; enabled: number } {
  if (!existsSync(targetsPath)) {
    return { exists: false, total: 0, enabled: 0 };
  }
  try {
    const raw = JSON.parse(stripBom(readFileSync(targetsPath, "utf-8"))) as unknown;
    const parsed = parseMonitoraConfig(raw);
    return {
      exists: true,
      total: parsed.targets.length,
      enabled: parsed.targets.filter((target) => target.enabled).length,
    };
  } catch {
    return { exists: true, total: 0, enabled: 0 };
  }
}

class SetupCanceledError extends Error {
  constructor() {
    super("Setup canceled");
    this.name = "SetupCanceledError";
  }
}

class PromptSession {
  private readonly rl: Interface;
  private readonly queuedLines: string[] = [];
  private readonly waiters: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
  private closed = false;

  constructor() {
    this.rl = createInterface({ input, output });
    this.rl.on("line", (line) => {
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter.resolve(line);
      } else {
        this.queuedLines.push(line);
      }
    });
    this.rl.on("SIGINT", () => {
      this.cancel();
    });
    this.rl.on("close", () => {
      this.closed = true;
      while (this.waiters.length > 0) {
        this.waiters.shift()?.reject(new SetupCanceledError());
      }
    });
  }

  question(prompt: string): Promise<string> {
    output.write(prompt);
    if (this.queuedLines.length > 0) {
      return Promise.resolve(this.queuedLines.shift() ?? "");
    }
    if (this.closed) {
      return Promise.reject(new SetupCanceledError());
    }
    return new Promise((resolvePromise, rejectPromise) => {
      this.waiters.push({ resolve: resolvePromise, reject: rejectPromise });
    });
  }

  cancel(): void {
    this.closed = true;
    this.queuedLines.length = 0;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(new SetupCanceledError());
    }
    this.rl.close();
  }

  close(): void {
    this.closed = true;
    this.rl.close();
  }
}

async function askYesNo(promptSession: PromptSession, prompt: string, defaultYes: boolean): Promise<boolean> {
  const suffix = defaultYes ? "(Y/n)" : "(y/N)";
  const answer = (await promptSession.question(`${prompt} ${suffix}: `)).trim().toLowerCase();
  if (answer.length === 0) {
    return defaultYes;
  }
  return answer === "y" || answer === "yes" || answer === "s" || answer === "sim";
}

async function askChannelChoice(
  promptSession: PromptSession,
  hasDiscord: boolean,
  hasTelegram: boolean
): Promise<AlertChannelChoice> {
  const defaultChoice = hasDiscord && hasTelegram ? "3" : hasTelegram && !hasDiscord ? "2" : "1";

  console.log("\nStep 2 of 4 — Alert Channel");
  console.log("  1) Discord Webhook (fastest — recommended)");
  console.log("  2) Telegram Bot");
  console.log("  3) Both Discord + Telegram");
  console.log("  4) Skip alerts for now (create files with monitoring paused until you add credentials)");

  while (true) {
    const answer = (await promptSession.question(`Choose an option [${defaultChoice}]: `)).trim() || defaultChoice;
    if (answer === "1") {
      return "discord";
    }
    if (answer === "2") {
      return "telegram";
    }
    if (answer === "3") {
      return "both";
    }
    if (answer === "4") {
      return "skip";
    }
    console.log("  Please enter 1, 2, 3, or 4.");
  }
}

async function askValidatedSecret(
  promptSession: PromptSession,
  label: string,
  existingValue: string | undefined,
  validator: (value: string) => boolean,
  invalidMessage: string
): Promise<string | undefined> {
  const hasExisting = Boolean(existingValue && existingValue.trim().length > 0);
  const prompt = hasExisting
    ? `${label} [already set — press Enter to keep, paste new value, or type "skip"]: `
    : `${label} (or type "skip"): `;

  while (true) {
    const raw = (await promptSession.question(prompt)).trim();
    if (raw.length === 0 && hasExisting) {
      return existingValue;
    }
    if (raw.toLowerCase() === "skip" || (raw.length === 0 && !hasExisting)) {
      return undefined;
    }
    if (validator(raw)) {
      return raw;
    }
    console.log(`  ${invalidMessage}`);
  }
}

async function verifyDiscordWebhook(webhookUrl: string): Promise<boolean> {
  const previousValue = process.env.DISCORD_WEBHOOK_MAIN;
  process.env.DISCORD_WEBHOOK_MAIN = webhookUrl;

  try {
    const result = await sendAlertToDiscord(
      {
        id: "setup-verification",
        name: "Monitora Setup Check",
        type: "http",
        enabled: true,
        url: "https://example.com",
        method: "GET",
        intervalSeconds: 60,
        timeoutMs: 5000,
        failureThreshold: 2,
        recoveryThreshold: 1,
        cooldownSeconds: 900,
        discordWebhookEnv: "DISCORD_WEBHOOK_MAIN",
      },
      {
        type: "RECOVERED",
        targetId: "setup-verification",
        targetName: "Monitora Setup Check",
        occurredAt: new Date(),
        message: "Setup verification succeeded",
        metadata: { downtimeMs: 0 },
      }
    );

    if (result.success) {
      console.log("  [OK] Test notification delivered to Discord!");
      return true;
    }
    console.log(`  [WARN] Could not deliver test notification: ${result.error ?? "unknown error"}`);
    return false;
  } finally {
    if (previousValue === undefined) {
      delete process.env.DISCORD_WEBHOOK_MAIN;
    } else {
      process.env.DISCORD_WEBHOOK_MAIN = previousValue;
    }
  }
}

export async function runInteractiveSetup(projectRoot: string = process.cwd()): Promise<void> {
  const envPath = resolve(projectRoot, ".env");
  const envExamplePath = resolve(projectRoot, ".env.example");
  const targetsPath = resolve(projectRoot, "config/targets.json");
  const dataDirPath = resolve(projectRoot, "data");

  const baseEnvContent = existsSync(envPath)
    ? readFileSync(envPath, "utf-8")
    : existsSync(envExamplePath)
      ? readFileSync(envExamplePath, "utf-8")
      : "";
  const existingEnv = parseEnvFile(baseEnvContent);

  const rl = new PromptSession();
  const onSigint = (): void => {
    rl.cancel();
  };
  process.once("SIGINT", onSigint);

  try {
    console.log("");
    console.log("============================================================");
    console.log("  Monitora — Interactive Local Setup");
    console.log("============================================================");
    console.log("Creates or updates your local .env and config/targets.json.");
    console.log("Both files are git-ignored and stay only on your machine.");
    console.log("Press Enter to accept defaults. Press Ctrl+C to cancel.");

    console.log("\nStep 1 of 4 — Basic Settings");
    const defaultName = existingEnv.get("MONITOR_NAME") || "Monitora";
    const monitorNameInput = (await rl.question(`Monitor display name [${defaultName}]: `)).trim();
    const monitorName = monitorNameInput.length > 0 ? monitorNameInput : defaultName;

    const existingPort = existingEnv.get("HTTP_PORT") || "3000";
    let httpPort = existingPort;
    while (true) {
      const portInput = (
        await rl.question(`Status page HTTP port (1-65535, or "off" to disable) [${existingPort}]: `)
      ).trim();
      if (portInput.length === 0) {
        httpPort = existingPort;
        break;
      }
      if (portInput.toLowerCase() === "off" || portInput.toLowerCase() === "none") {
        httpPort = "";
        break;
      }
      if (isValidHttpPort(portInput)) {
        httpPort = portInput;
        break;
      }
      console.log('  Please enter an integer between 1 and 65535, or "off".');
    }

    const existingDiscordWebhook = existingEnv.get("DISCORD_WEBHOOK_MAIN");
    const existingTelegramToken = existingEnv.get("TELEGRAM_BOT_TOKEN");
    const existingTelegramChatId = existingEnv.get("TELEGRAM_CHAT_ID");
    const channelChoice = await askChannelChoice(
      rl,
      Boolean(existingDiscordWebhook),
      Boolean(existingTelegramToken && existingTelegramChatId)
    );

    let discordWebhook: string | undefined;
    let telegramBotToken: string | undefined;
    let telegramChatId: string | undefined;

    if (channelChoice === "discord" || channelChoice === "both") {
      console.log("  Tip: Discord -> Channel Settings (gear) -> Integrations -> Webhooks -> Copy Webhook URL");
      discordWebhook = await askValidatedSecret(
        rl,
        "Discord Webhook URL",
        existingDiscordWebhook,
        isValidDiscordWebhookUrl,
        "Invalid Discord webhook URL. Expected: https://discord.com/api/webhooks/<id>/<token>"
      );
    }

    if (channelChoice === "telegram" || channelChoice === "both") {
      console.log("  Tip: Create a bot with @BotFather, send it a message, then open:");
      console.log("       https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates to find chat.id");
      telegramBotToken = await askValidatedSecret(
        rl,
        "Telegram Bot Token",
        existingTelegramToken,
        isValidTelegramBotToken,
        "Invalid Telegram bot token format (expected <digits>:<token>)."
      );
      if (telegramBotToken) {
        telegramChatId = await askValidatedSecret(
          rl,
          "Telegram Chat ID",
          existingTelegramChatId,
          isValidTelegramChatId,
          "Invalid Telegram chat ID (expected a number like 123456789 / -100... or @channel)."
        );
        if (!telegramChatId) {
          telegramBotToken = undefined;
        }
      }
    }

    console.log("\nStep 3 of 4 — Optional Discord Bot (/status, /pause, /resume)");
    const hasExistingBot = Boolean(existingEnv.get("DISCORD_TOKEN") && existingEnv.get("DISCORD_CLIENT_ID"));
    const configureBot = await askYesNo(
      rl,
      "Do you want to configure the optional Discord Bot for slash commands?",
      hasExistingBot
    );

    let discordClientId: string | undefined;
    let discordToken: string | undefined;
    let discordGuildId: string | undefined;

    if (configureBot) {
      console.log("  Tip: Discord Developer Portal -> Application -> General Information (Application ID) & Bot (Token)");
      discordClientId = await askValidatedSecret(
        rl,
        "Discord Application ID (DISCORD_CLIENT_ID)",
        existingEnv.get("DISCORD_CLIENT_ID"),
        isValidDiscordSnowflake,
        "Invalid Application ID (expected a 17-20 digit number)."
      );
      if (discordClientId) {
        discordToken = await askValidatedSecret(
          rl,
          "Discord Bot Token (DISCORD_TOKEN)",
          existingEnv.get("DISCORD_TOKEN"),
          (value) => value.length >= 20,
          "Bot token looks too short. Paste the full token from Discord Developer Portal."
        );
      }
      if (discordClientId && discordToken) {
        console.log("  Tip: Leave Server ID blank to discover it automatically from Monitora's startup log.");
        discordGuildId = await askValidatedSecret(
          rl,
          "Discord Server ID (DISCORD_GUILD_ID, optional)",
          existingEnv.get("DISCORD_GUILD_ID"),
          isValidDiscordSnowflake,
          "Invalid Server ID (expected a 17-20 digit number, or type skip)."
        );
      }
    }

    const useDiscord = Boolean(discordWebhook);
    const useTelegram = Boolean(telegramBotToken && telegramChatId);
    const hasAnyAlertChannel = useDiscord || useTelegram;

    console.log("\nStep 4 of 4 — First Website to Monitor");
    const existingTargetsInfo = loadExistingEnabledCount(targetsPath);
    let keepExistingTargets = false;
    if (existingTargetsInfo.exists && existingTargetsInfo.enabled > 0) {
      console.log(
        `  Found existing config/targets.json with ${existingTargetsInfo.enabled} enabled target(s) (${existingTargetsInfo.total} total).`
      );
      keepExistingTargets = await askYesNo(rl, "Keep your existing config/targets.json unchanged?", true);
    }

    let generatedConfig: MonitoraConfig | undefined;
    if (!keepExistingTargets) {
      let normalizedUrl: NormalizedUrlResult;
      while (true) {
        const rawUrl = (await rl.question("Website URL to monitor [https://example.com]: ")).trim() || "https://example.com";
        const result = normalizeMonitorUrl(rawUrl);
        if (result.ok) {
          normalizedUrl = result;
          break;
        }
        console.log(`  ${result.error}`);
      }

      const defaultDisplay = buildDefaultDisplayName(normalizedUrl.hostname);
      const displayInput = (await rl.question(`Service display name [${defaultDisplay}]: `)).trim();
      const displayName = displayInput.length > 0 ? displayInput : defaultDisplay;

      const includeSsl = normalizedUrl.isHttps
        ? await askYesNo(rl, "Also monitor its SSL certificate expiration?", true)
        : false;

      generatedConfig = buildStarterTargetsConfig({
        url: normalizedUrl.url,
        displayName,
        includeSsl,
        useDiscord,
        useTelegram,
        enabled: hasAnyAlertChannel,
      });
    }

    const envUpdates = new Map<string, string>([
      ["NODE_ENV", existingEnv.get("NODE_ENV") || "development"],
      ["MONITOR_NAME", monitorName],
      ["HTTP_PORT", httpPort],
      ["HTTP_HOST", existingEnv.get("HTTP_HOST") || "127.0.0.1"],
    ]);

    if (discordWebhook !== undefined) {
      envUpdates.set("DISCORD_WEBHOOK_MAIN", discordWebhook);
    }
    if (telegramBotToken !== undefined && telegramChatId !== undefined) {
      envUpdates.set("TELEGRAM_BOT_TOKEN", telegramBotToken);
      envUpdates.set("TELEGRAM_CHAT_ID", telegramChatId);
    }
    if (discordClientId !== undefined && discordToken !== undefined) {
      envUpdates.set("DISCORD_CLIENT_ID", discordClientId);
      envUpdates.set("DISCORD_TOKEN", discordToken);
      if (discordGuildId !== undefined) {
        envUpdates.set("DISCORD_GUILD_ID", discordGuildId);
      }
    }

    mkdirSync(dataDirPath, { recursive: true });
    writeFileSync(envPath, upsertEnvContent(baseEnvContent, envUpdates), "utf-8");

    if (generatedConfig) {
      mkdirSync(dirname(targetsPath), { recursive: true });
      writeFileSync(targetsPath, serializeMonitoraConfig(generatedConfig), "utf-8");
    }

    if (discordWebhook) {
      const shouldTest = await askYesNo(rl, "\nSend a quick test alert to Discord now to verify?", true);
      if (shouldTest) {
        await verifyDiscordWebhook(discordWebhook);
      }
    }

    console.log("\n============================================================");
    console.log("  Setup complete!");
    console.log("============================================================");
    console.log("  Saved: .env");
    if (generatedConfig) {
      console.log(`  Saved: config/targets.json (${generatedConfig.targets.length} target(s))`);
    } else {
      console.log("  Kept : config/targets.json");
    }

    if (!hasAnyAlertChannel && generatedConfig) {
      console.log("\n  Note: No alert channel was configured yet, so your starter targets were");
      console.log("  saved with enabled: false. Run `npm run setup` again once you have a");
      console.log("  Discord Webhook URL or Telegram Bot Token to activate monitoring.");
    }

    console.log("\n  Next steps:");
    console.log("    1. Start Monitora locally : npm run dev");
    console.log("       (or with Docker)       : docker compose up -d");
    if (httpPort) {
      console.log(`    2. Open the status page   : http://127.0.0.1:${httpPort}`);
    }
    console.log("");
  } catch (error) {
    if (error instanceof SetupCanceledError) {
      console.log("\nSetup canceled. No files were modified.");
      return;
    }
    throw error;
  } finally {
    process.off("SIGINT", onSigint);
    rl.close();
  }
}

function resolveEntryHref(entryPath: string): string {
  try {
    return pathToFileURL(realpathSync(entryPath)).href;
  } catch {
    return pathToFileURL(entryPath).href;
  }
}

const isMainModule = process.argv[1] !== undefined && import.meta.url === resolveEntryHref(process.argv[1]);

if (isMainModule) {
  void runInteractiveSetup().catch((error) => {
    console.error(`setup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
