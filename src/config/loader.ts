import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { ConfigValidationError, parseMonitoraConfig, type MonitoraConfig, type Target } from "./schema.js";
import {
  isValidEnvRefForTelegramChatId,
  isValidEnvRefForTelegramToken,
  isValidEnvRefForUrl,
  isValidEnvRefForWebhook,
} from "./validators.js";

const DEFAULT_CONFIG_PATH = resolve(process.cwd(), "config/targets.json");
const MAX_CONFIG_FILE_BYTES = 1024 * 1024;
const SAFE_DISK_ENV_NAME_REGEX = /^[A-Z][A-Z0-9_]{1,63}$/;
const URL_ENV_SEGMENT_REGEX = /_URL(?:_|$)/;
const WEBHOOK_ENV_SEGMENT_REGEX = /(?:^|_)WEBHOOK(?:_|$)/;
const FORBIDDEN_DISK_ENV_NAMES = new Set([
  "MONITORA_ADMIN_TOKEN",
  "MONITORA_SECRET_KEY",
  "DISCORD_TOKEN",
  "DISCORD_CLIENT_ID",
  "TELEGRAM_BOT_TOKEN",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "PATH",
  "HOME",
  "USER",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "NPM_TOKEN",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
]);
const FORBIDDEN_DISK_ENV_PREFIXES = [
  "MONITORA_ADMIN_",
  "MONITORA_SECRET_",
  "DISCORD_TOKEN",
  "DISCORD_CLIENT_",
  "DATABASE_",
  "POSTGRES_",
  "REDIS_",
  "MONGO_",
  "AWS_SECRET_",
  "AWS_SESSION_",
  "PRIVATE_KEY",
];
const FORBIDDEN_DISK_URL_ENV_PREFIXES = [
  ...FORBIDDEN_DISK_ENV_PREFIXES,
  "DISCORD_WEBHOOK",
  "TELEGRAM_BOT_TOKEN",
];

export function resolveDefaultConfigPath(): string {
  return process.env.MONITORA_CONFIG_PATH || DEFAULT_CONFIG_PATH;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readConfigFile(configPath: string): unknown {
  let fileContents: string;
  try {
    const stats = statSync(configPath);
    if (!stats.isFile()) {
      throw new Error("path is not a regular file");
    }
    if (stats.size > MAX_CONFIG_FILE_BYTES) {
      throw new Error(`configuration file exceeds maximum allowed size (${MAX_CONFIG_FILE_BYTES} bytes)`);
    }
    fileContents = readFileSync(configPath, "utf-8");
  } catch (error) {
    throw new ConfigValidationError(
      `unable to read configuration file at ${configPath}: ${getErrorMessage(error)}`
    );
  }

  try {
    return JSON.parse(fileContents);
  } catch (error) {
    throw new ConfigValidationError(
      `configuration file at ${configPath} is not valid JSON: ${getErrorMessage(error)}`
    );
  }
}

function isSafeDiskWebhookEnvRef(envName: string): boolean {
  if (FORBIDDEN_DISK_ENV_NAMES.has(envName)) {
    return false;
  }
  if (FORBIDDEN_DISK_ENV_PREFIXES.some((prefix) => envName.startsWith(prefix))) {
    return false;
  }
  if (isValidEnvRefForWebhook(envName)) {
    return true;
  }
  return SAFE_DISK_ENV_NAME_REGEX.test(envName) && WEBHOOK_ENV_SEGMENT_REGEX.test(envName);
}

function isSafeDiskUrlEnvRef(envName: string): boolean {
  if (FORBIDDEN_DISK_ENV_NAMES.has(envName)) {
    return false;
  }
  if (FORBIDDEN_DISK_URL_ENV_PREFIXES.some((prefix) => envName.startsWith(prefix))) {
    return false;
  }
  if (isValidEnvRefForUrl(envName)) {
    return true;
  }
  return SAFE_DISK_ENV_NAME_REGEX.test(envName) && URL_ENV_SEGMENT_REGEX.test(envName);
}

function validateTargetEnvRefSafety(target: Target): void {
  if (target.discordWebhookEnv && !isSafeDiskWebhookEnvRef(target.discordWebhookEnv)) {
    throw new ConfigValidationError(
      `target "${target.id}" references disallowed environment variable "${target.discordWebhookEnv}" in "discordWebhookEnv"`
    );
  }

  if (target.telegramBotTokenEnv && !isValidEnvRefForTelegramToken(target.telegramBotTokenEnv)) {
    throw new ConfigValidationError(
      `target "${target.id}" references disallowed environment variable "${target.telegramBotTokenEnv}" in "telegramBotTokenEnv"`
    );
  }

  if (
    target.telegramChatIdEnv &&
    (FORBIDDEN_DISK_ENV_NAMES.has(target.telegramChatIdEnv) ||
      !isValidEnvRefForTelegramChatId(target.telegramChatIdEnv))
  ) {
    throw new ConfigValidationError(
      `target "${target.id}" references disallowed environment variable "${target.telegramChatIdEnv}" in "telegramChatIdEnv"`
    );
  }

  if ((target.type === "http" || target.type === "ssl") && target.urlEnv && !isSafeDiskUrlEnvRef(target.urlEnv)) {
    throw new ConfigValidationError(
      `target "${target.id}" references disallowed environment variable "${target.urlEnv}" in "urlEnv"`
    );
  }
}

function requireEnvVariable(variableName: string, targetId: string, field: string): void {
  const value = process.env[variableName];
  if (!value) {
    throw new ConfigValidationError(
      `target "${targetId}" references environment variable "${variableName}" in "${field}", but it is not set`
    );
  }
}

export interface LoadTargetsConfigOptions {
  validIntegrationIds?: ReadonlySet<string>;
}

function validateEnabledTargetEnvironment(target: Target, options?: LoadTargetsConfigOptions): void {
  if (target.discordWebhookEnv) {
    requireEnvVariable(target.discordWebhookEnv, target.id, "discordWebhookEnv");
  }

  if (target.telegramBotTokenEnv && target.telegramChatIdEnv) {
    requireEnvVariable(target.telegramBotTokenEnv, target.id, "telegramBotTokenEnv");
    requireEnvVariable(target.telegramChatIdEnv, target.id, "telegramChatIdEnv");
  }

  if (options?.validIntegrationIds && target.integrationIds && target.integrationIds.length > 0) {
    for (const integrationId of target.integrationIds) {
      if (!options.validIntegrationIds.has(integrationId)) {
        throw new ConfigValidationError(
          `target "${target.id}" references unknown or disabled integration "${integrationId}" in "integrationIds"`
        );
      }
    }
  }

  if ((target.type === "http" || target.type === "ssl") && target.urlEnv) {
    requireEnvVariable(target.urlEnv, target.id, "urlEnv");
  }
}

export function loadTargetsConfig(
  configPath: string = resolveDefaultConfigPath(),
  options?: LoadTargetsConfigOptions
): MonitoraConfig {
  const raw = readConfigFile(configPath);
  const config = parseMonitoraConfig(raw);

  for (const target of config.targets) {
    validateTargetEnvRefSafety(target);
    if (target.enabled) {
      validateEnabledTargetEnvironment(target, options);
    }
  }

  return config;
}
