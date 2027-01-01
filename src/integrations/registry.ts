import { randomBytes } from "node:crypto";

import type { Target } from "../config/schema.js";
import {
  isValidEnvRefForWebhook,
  isValidTargetSlug,
  maskChatIdHint,
  maskDiscordWebhookUrl,
  maskSecretHint,
} from "../config/validators.js";
import { sendTestDiscordWebhook, type DiscordSendOptions } from "../discord/notifier.js";
import type { AdminIntegrationRecord, AdminIntegrationTestResponse } from "../http/admin-types.js";
import { sendTestTelegramMessage, type TelegramCredentials, type TelegramSendOptions } from "../notifications/telegram.js";
import { redactSensitiveText, registerRuntimeSecret, unregisterRuntimeSecret } from "../security/redaction.js";
import type { SecretCipher } from "../security/secret-cipher.js";
import { validateDiscordWebhookUrl, validateTelegramCredentials } from "../security/ssrf.js";
import type { PersistenceRepository, StoredIntegrationRecord } from "../storage/repository.js";

export type ChannelIntegrationType = "discord_webhook" | "telegram";
export type IntegrationRegistryErrorCode = "VALIDATION_ERROR" | "NOT_FOUND" | "CONFLICT" | "FORBIDDEN";

export class IntegrationRegistryError extends Error {
  constructor(
    message: string,
    public readonly code: IntegrationRegistryErrorCode,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = "IntegrationRegistryError";
  }
}

export interface CreateIntegrationInput {
  id?: string;
  type: ChannelIntegrationType;
  name: string;
  enabled?: boolean;
  webhookUrl?: string;
  botToken?: string;
  chatId?: string;
}

export interface UpdateIntegrationInput {
  name?: string;
  enabled?: boolean;
  webhookUrl?: string;
  botToken?: string;
  chatId?: string;
}

export interface SaveDiscordBotInput {
  enabled?: boolean;
  token?: string;
  clientId?: string;
  guildId?: string | null;
}

export interface ResolvedDiscordBotCredentials {
  enabled: boolean;
  configured: boolean;
  token: string | null;
  clientId: string | null;
  guildId: string | null;
  tokenHint: string | null;
  source: "stored" | "env" | "none";
}

export interface ChannelIntegrationMeta {
  id: string;
  type: ChannelIntegrationType;
  name: string;
  enabled: boolean;
  source: "stored" | "env";
}

export interface IntegrationRegistryOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  discordSendOptions?: DiscordSendOptions;
  telegramSendOptions?: TelegramSendOptions;
}

interface DiscordWebhookSecretPayload {
  webhookUrl: string;
}

interface TelegramSecretPayload {
  botToken: string;
  chatId: string;
}

interface DiscordBotSecretPayload {
  token: string;
}

interface DiscoveredEnvDiscordIntegration {
  id: string;
  type: "discord_webhook";
  envVar: string;
  webhookUrl: string;
}

interface DiscoveredEnvTelegramIntegration {
  id: string;
  type: "telegram";
  tokenEnvVar: string;
  chatIdEnvVar: string;
  botToken: string;
  chatId: string;
}

type DiscoveredEnvIntegration = DiscoveredEnvDiscordIntegration | DiscoveredEnvTelegramIntegration;

export const DISCORD_BOT_INTEGRATION_ID = "discord-bot";
const ENV_INTEGRATION_PREFIX = "env:";
const MAX_INTEGRATION_NAME_LENGTH = 80;
const TELEGRAM_TOKEN_ENV_PREFIX = "TELEGRAM_BOT_TOKEN";
const TELEGRAM_CHAT_ID_ENV_PREFIX = "TELEGRAM_CHAT_ID";

function buildCipherContext(id: string): string {
  return `integration:${id}`;
}

function validateIntegrationName(name: unknown): string {
  if (typeof name !== "string") {
    throw new IntegrationRegistryError("Integration name must be a non-empty string", "VALIDATION_ERROR", 400);
  }
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_INTEGRATION_NAME_LENGTH) {
    throw new IntegrationRegistryError(
      `Integration name must be between 1 and ${MAX_INTEGRATION_NAME_LENGTH} characters`,
      "VALIDATION_ERROR",
      400
    );
  }
  return trimmed;
}

function generateIntegrationId(type: ChannelIntegrationType, name: string): string {
  const prefix = type === "discord_webhook" ? "discord" : "telegram";
  const slugPart = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = randomBytes(4).toString("hex");
  return slugPart.length > 0 ? `${prefix}-${slugPart}-${suffix}` : `${prefix}-${suffix}`;
}

function sanitizeStoredConfigForDto(config: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    const lowerKey = key.toLowerCase();
    if (
      lowerKey.includes("token") ||
      lowerKey.includes("secret") ||
      lowerKey.includes("webhookurl") ||
      lowerKey.includes("password")
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

export class IntegrationRegistry {
  private readonly env: NodeJS.ProcessEnv;
  private readonly nowFn: () => Date;
  private readonly discordSendOptions?: DiscordSendOptions;
  private readonly telegramSendOptions?: TelegramSendOptions;
  private readonly registeredSecretsById = new Map<string, string[]>();

  constructor(
    private readonly repository: PersistenceRepository,
    private readonly cipher: SecretCipher,
    options: IntegrationRegistryOptions = {}
  ) {
    this.env = options.env ?? process.env;
    this.nowFn = options.now ?? (() => new Date());
    this.discordSendOptions = options.discordSendOptions;
    this.telegramSendOptions = options.telegramSendOptions;
    this.registerAllKnownSecrets();
  }

  listChannelIntegrations(targets: Target[] = []): AdminIntegrationRecord[] {
    const stored = this.repository
      .listIntegrations()
      .filter((record) => record.type === "discord_webhook" || record.type === "telegram")
      .map((record) => this.mapStoredRecordToDto(record, targets));

    const envDiscovered = this.discoverEnvChannelIntegrations().map((entry) =>
      this.mapEnvIntegrationToDto(entry, targets)
    );

    return [...stored, ...envDiscovered];
  }

  getIntegrationById(id: string, targets: Target[] = []): AdminIntegrationRecord | undefined {
    if (id.startsWith(ENV_INTEGRATION_PREFIX)) {
      const envEntry = this.discoverEnvChannelIntegrations().find((item) => item.id === id);
      return envEntry ? this.mapEnvIntegrationToDto(envEntry, targets) : undefined;
    }

    const stored = this.repository.getIntegrationById(id);
    if (!stored || stored.type === "discord_bot") {
      return undefined;
    }
    return this.mapStoredRecordToDto(stored, targets);
  }

  getChannelIntegrationMeta(integrationId: string): ChannelIntegrationMeta | undefined {
    if (integrationId.startsWith(ENV_INTEGRATION_PREFIX)) {
      const envEntry = this.discoverEnvChannelIntegrations().find((item) => item.id === integrationId);
      if (!envEntry) {
        return undefined;
      }
      return {
        id: envEntry.id,
        type: envEntry.type,
        name:
          envEntry.type === "discord_webhook"
            ? `Discord (${envEntry.envVar})`
            : `Telegram (${envEntry.tokenEnvVar})`,
        enabled: true,
        source: "env",
      };
    }

    const stored = this.repository.getIntegrationById(integrationId);
    if (!stored || stored.type === "discord_bot") {
      return undefined;
    }
    return {
      id: stored.id,
      type: stored.type,
      name: stored.name,
      enabled: stored.enabled,
      source: "stored",
    };
  }

  createIntegration(input: CreateIntegrationInput, targets: Target[] = []): AdminIntegrationRecord {
    if (input.type !== "discord_webhook" && input.type !== "telegram") {
      throw new IntegrationRegistryError(
        'Integration type must be "discord_webhook" or "telegram"',
        "VALIDATION_ERROR",
        400
      );
    }

    const name = validateIntegrationName(input.name);
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;

    let id: string;
    if (input.id !== undefined) {
      const trimmedId = input.id.trim();
      if (
        trimmedId.startsWith(ENV_INTEGRATION_PREFIX) ||
        trimmedId === DISCORD_BOT_INTEGRATION_ID ||
        !isValidTargetSlug(trimmedId)
      ) {
        throw new IntegrationRegistryError(
          "Integration ID must match ^[a-z0-9][a-z0-9_-]{0,63}$ and must not use reserved prefixes",
          "VALIDATION_ERROR",
          400
        );
      }
      if (this.repository.getIntegrationById(trimmedId)) {
        throw new IntegrationRegistryError(`Integration "${trimmedId}" already exists`, "CONFLICT", 409);
      }
      id = trimmedId;
    } else {
      id = generateIntegrationId(input.type, name);
      while (this.repository.getIntegrationById(id)) {
        id = generateIntegrationId(input.type, name);
      }
    }

    const prepared = this.prepareChannelSecretPayload(id, input.type, {
      webhookUrl: input.webhookUrl,
      botToken: input.botToken,
      chatId: input.chatId,
    });

    const saved = this.repository.upsertIntegration(
      {
        id,
        type: input.type,
        name,
        enabled,
        config: prepared.config,
        secretPayload: prepared.secretPayload,
        secretHint: prepared.secretHint,
      },
      this.nowFn()
    );

    this.replaceRegisteredSecrets(id, prepared.secretsToRegister);
    return this.mapStoredRecordToDto(saved, targets);
  }

  updateIntegration(
    id: string,
    input: UpdateIntegrationInput,
    targets: Target[] = []
  ): AdminIntegrationRecord {
    if (id.startsWith(ENV_INTEGRATION_PREFIX)) {
      throw new IntegrationRegistryError(
        "Environment variable integrations are read-only and cannot be modified",
        "FORBIDDEN",
        403
      );
    }

    const existing = this.repository.getIntegrationById(id);
    if (!existing || existing.type === "discord_bot") {
      throw new IntegrationRegistryError(`Integration "${id}" not found`, "NOT_FOUND", 404);
    }

    const nextName = input.name !== undefined ? validateIntegrationName(input.name) : existing.name;
    const nextEnabled = input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled;

    let nextConfig = existing.config;
    let nextSecretPayload = existing.secretPayload;
    let nextSecretHint = existing.secretHint;
    let updatedSecrets: string[] | undefined;

    if (existing.type === "discord_webhook" && input.webhookUrl !== undefined) {
      const prepared = this.prepareChannelSecretPayload(id, "discord_webhook", {
        webhookUrl: input.webhookUrl,
      });
      nextConfig = prepared.config;
      nextSecretPayload = prepared.secretPayload;
      nextSecretHint = prepared.secretHint;
      updatedSecrets = prepared.secretsToRegister;
    } else if (existing.type === "telegram" && (input.botToken !== undefined || input.chatId !== undefined)) {
      const currentCreds = this.decryptTelegramPayload(existing);
      const nextBotToken = input.botToken !== undefined ? input.botToken : currentCreds?.botToken;
      const nextChatId = input.chatId !== undefined ? input.chatId : currentCreds?.chatId;
      const prepared = this.prepareChannelSecretPayload(id, "telegram", {
        botToken: nextBotToken,
        chatId: nextChatId,
      });
      nextConfig = prepared.config;
      nextSecretPayload = prepared.secretPayload;
      nextSecretHint = prepared.secretHint;
      updatedSecrets = prepared.secretsToRegister;
    }

    const saved = this.repository.upsertIntegration(
      {
        id,
        type: existing.type,
        name: nextName,
        enabled: nextEnabled,
        config: nextConfig,
        secretPayload: nextSecretPayload ?? null,
        secretHint: nextSecretHint ?? null,
      },
      this.nowFn()
    );

    if (updatedSecrets !== undefined) {
      this.replaceRegisteredSecrets(id, updatedSecrets);
    }

    return this.mapStoredRecordToDto(saved, targets);
  }

  deleteIntegration(id: string, targets: Target[] = []): void {
    if (id.startsWith(ENV_INTEGRATION_PREFIX)) {
      throw new IntegrationRegistryError(
        "Environment variable integrations are read-only and cannot be deleted",
        "FORBIDDEN",
        403
      );
    }

    const existing = this.repository.getIntegrationById(id);
    if (!existing || existing.type === "discord_bot") {
      throw new IntegrationRegistryError(`Integration "${id}" not found`, "NOT_FOUND", 404);
    }

    const referencingEnabledTargets = targets.filter(
      (target) => target.enabled && Boolean(target.integrationIds?.includes(id))
    );
    if (referencingEnabledTargets.length > 0) {
      const ids = referencingEnabledTargets.map((target) => target.id).join(", ");
      throw new IntegrationRegistryError(
        `Cannot delete integration "${id}" while it is referenced by enabled target(s): ${ids}`,
        "CONFLICT",
        409
      );
    }

    this.unregisterSecretsForId(id);
    this.repository.deleteIntegration(id);
  }

  resolveDiscordWebhookUrl(integrationId: string): string | null {
    if (integrationId.startsWith(ENV_INTEGRATION_PREFIX)) {
      const envName = integrationId.slice(ENV_INTEGRATION_PREFIX.length);
      if (!isValidEnvRefForWebhook(envName)) {
        return null;
      }
      const value = this.env[envName]?.trim();
      if (!value) {
        return null;
      }
      return validateDiscordWebhookUrl(value).ok ? value : null;
    }

    const stored = this.repository.getIntegrationById(integrationId);
    if (!stored || stored.type !== "discord_webhook" || !stored.enabled || !stored.secretPayload) {
      return null;
    }

    const payload = this.decryptDiscordWebhookPayload(stored);
    if (!payload) {
      return null;
    }
    return validateDiscordWebhookUrl(payload.webhookUrl).ok ? payload.webhookUrl : null;
  }

  resolveTelegramCredentials(integrationId: string): TelegramCredentials | null {
    if (integrationId.startsWith(ENV_INTEGRATION_PREFIX)) {
      const envEntry = this.discoverEnvChannelIntegrations().find(
        (item): item is DiscoveredEnvTelegramIntegration => item.id === integrationId && item.type === "telegram"
      );
      if (!envEntry) {
        return null;
      }
      const validation = validateTelegramCredentials(envEntry.botToken, envEntry.chatId);
      return validation.ok ? { botToken: envEntry.botToken, chatId: envEntry.chatId } : null;
    }

    const stored = this.repository.getIntegrationById(integrationId);
    if (!stored || stored.type !== "telegram" || !stored.enabled || !stored.secretPayload) {
      return null;
    }

    const payload = this.decryptTelegramPayload(stored);
    if (!payload) {
      return null;
    }
    const validation = validateTelegramCredentials(payload.botToken, payload.chatId);
    return validation.ok ? payload : null;
  }

  getValidIntegrationIdSet(): ReadonlySet<string> {
    const validIds = new Set<string>();
    for (const record of this.repository.listIntegrations()) {
      if ((record.type === "discord_webhook" || record.type === "telegram") && record.enabled) {
        validIds.add(record.id);
      }
    }
    for (const envEntry of this.discoverEnvChannelIntegrations()) {
      validIds.add(envEntry.id);
    }
    return validIds;
  }

  getDiscordBotCredentials(): ResolvedDiscordBotCredentials {
    const stored = this.repository.getIntegrationById(DISCORD_BOT_INTEGRATION_ID);
    const envToken = this.env.DISCORD_TOKEN?.trim() || null;
    const envClientId = this.env.DISCORD_CLIENT_ID?.trim() || null;
    const envGuildId = this.env.DISCORD_GUILD_ID?.trim() || null;

    if (stored && stored.type === "discord_bot") {
      const decryptedToken = this.decryptDiscordBotToken(stored);
      const effectiveToken = decryptedToken ?? envToken;
      const storedClientId =
        typeof stored.config.clientId === "string" && stored.config.clientId.trim().length > 0
          ? stored.config.clientId.trim()
          : null;
      const storedGuildId =
        typeof stored.config.guildId === "string" && stored.config.guildId.trim().length > 0
          ? stored.config.guildId.trim()
          : null;
      const clientId = storedClientId ?? envClientId;
      const guildId = storedGuildId;
      const configured = Boolean(effectiveToken && clientId);

      return {
        enabled: stored.enabled,
        configured,
        token: effectiveToken,
        clientId,
        guildId,
        tokenHint: effectiveToken ? maskSecretHint(effectiveToken) : stored.secretHint ?? null,
        source: "stored",
      };
    }

    if (envToken && envClientId) {
      return {
        enabled: true,
        configured: true,
        token: envToken,
        clientId: envClientId,
        guildId: envGuildId,
        tokenHint: maskSecretHint(envToken),
        source: "env",
      };
    }

    return {
      enabled: false,
      configured: false,
      token: null,
      clientId: envClientId,
      guildId: envGuildId,
      tokenHint: null,
      source: "none",
    };
  }

  saveDiscordBotConfig(input: SaveDiscordBotInput): ResolvedDiscordBotCredentials {
    const existing = this.repository.getIntegrationById(DISCORD_BOT_INTEGRATION_ID);
    const current = this.getDiscordBotCredentials();

    const nextEnabled = input.enabled !== undefined ? Boolean(input.enabled) : current.enabled;
    const nextClientId =
      input.clientId !== undefined
        ? input.clientId.trim() || null
        : current.clientId;
    const nextGuildId =
      input.guildId !== undefined
        ? input.guildId === null || input.guildId.trim().length === 0
          ? null
          : input.guildId.trim()
        : current.guildId;

    if (nextClientId !== null && !/^\d{17,22}$/.test(nextClientId)) {
      throw new IntegrationRegistryError(
        "Discord clientId must be a valid numeric application ID",
        "VALIDATION_ERROR",
        400
      );
    }

    if (nextGuildId !== null && !/^\d{17,22}$/.test(nextGuildId)) {
      throw new IntegrationRegistryError(
        "Discord guildId must be a valid numeric server ID",
        "VALIDATION_ERROR",
        400
      );
    }

    let nextSecretPayload: string | null | undefined = existing?.secretPayload;
    let nextSecretHint: string | null | undefined = existing?.secretHint;
    let nextTokenToRegister: string | undefined;

    if (input.token !== undefined && input.token.trim().length > 0) {
      const trimmedToken = input.token.trim();
      if (trimmedToken.length < 24 || /\s/.test(trimmedToken)) {
        throw new IntegrationRegistryError("Discord bot token format is invalid", "VALIDATION_ERROR", 400);
      }
      const payload: DiscordBotSecretPayload = { token: trimmedToken };
      nextSecretPayload = this.cipher.encrypt(JSON.stringify(payload), buildCipherContext(DISCORD_BOT_INTEGRATION_ID));
      nextSecretHint = maskSecretHint(trimmedToken);
      nextTokenToRegister = trimmedToken;
    }

    const effectiveHasToken = Boolean(nextTokenToRegister ?? current.token);
    if (nextEnabled && (!effectiveHasToken || !nextClientId)) {
      throw new IntegrationRegistryError(
        "Both Discord bot token and clientId are required when enabling the Discord bot",
        "VALIDATION_ERROR",
        400
      );
    }

    this.repository.upsertIntegration(
      {
        id: DISCORD_BOT_INTEGRATION_ID,
        type: "discord_bot",
        name: "Discord Bot",
        enabled: nextEnabled,
        config: {
          clientId: nextClientId,
          guildId: nextGuildId,
        },
        secretPayload: nextSecretPayload ?? null,
        secretHint: nextSecretHint ?? null,
      },
      this.nowFn()
    );

    if (nextTokenToRegister) {
      this.replaceRegisteredSecrets(DISCORD_BOT_INTEGRATION_ID, [nextTokenToRegister]);
    }

    return this.getDiscordBotCredentials();
  }

  updateDiscordBotTestResult(ok: boolean, error: string | null, testedAt: Date = this.nowFn()): void {
    const existing = this.repository.getIntegrationById(DISCORD_BOT_INTEGRATION_ID);
    if (!existing) {
      return;
    }
    this.repository.updateIntegrationTestResult(
      DISCORD_BOT_INTEGRATION_ID,
      ok,
      error ? redactSensitiveText(error) : null,
      testedAt
    );
  }

  async testIntegration(id: string, monitorName: string): Promise<AdminIntegrationTestResponse> {
    const meta = this.getChannelIntegrationMeta(id);
    if (!meta) {
      throw new IntegrationRegistryError(`Integration "${id}" not found`, "NOT_FOUND", 404);
    }

    const testedAt = this.nowFn();
    let result: { success: boolean; durationMs: number; error: string | null };
    let channelName: string;

    if (meta.type === "discord_webhook") {
      channelName = `discord:${id}`;
      const webhookUrl = this.resolveDiscordWebhookUrlForTest(id);
      if (!webhookUrl) {
        result = { success: false, durationMs: 0, error: "Discord webhook URL is missing or invalid" };
      } else {
        result = await sendTestDiscordWebhook(webhookUrl, monitorName, this.discordSendOptions);
      }
    } else {
      channelName = `telegram:${id}`;
      const creds = this.resolveTelegramCredentialsForTest(id);
      if (!creds) {
        result = { success: false, durationMs: 0, error: "Telegram credentials are missing or invalid" };
      } else {
        result = await sendTestTelegramMessage(
          creds.botToken,
          creds.chatId,
          monitorName,
          this.telegramSendOptions
        );
      }
    }

    const safeError = result.error ? redactSensitiveText(result.error) : null;

    if (meta.source === "stored") {
      this.repository.updateIntegrationTestResult(id, result.success, safeError, testedAt);
    }

    this.repository.recordNotificationHistory({
      integrationId: id,
      channelName,
      eventType: "TEST",
      status: result.success ? "test_ok" : "test_failed",
      message: result.success
        ? `Test notification sent via ${meta.name}`
        : `Test notification failed for ${meta.name}`,
      error: safeError ?? undefined,
      attempts: 1,
      createdAt: testedAt,
    });

    return {
      success: result.success,
      durationMs: result.durationMs,
      testedAt: testedAt.toISOString(),
      error: safeError,
    };
  }

  dispose(): void {
    for (const id of [...this.registeredSecretsById.keys()]) {
      this.unregisterSecretsForId(id);
    }
  }

  private resolveDiscordWebhookUrlForTest(integrationId: string): string | null {
    if (integrationId.startsWith(ENV_INTEGRATION_PREFIX)) {
      return this.resolveDiscordWebhookUrl(integrationId);
    }
    const stored = this.repository.getIntegrationById(integrationId);
    if (!stored || stored.type !== "discord_webhook" || !stored.secretPayload) {
      return null;
    }
    const payload = this.decryptDiscordWebhookPayload(stored);
    if (!payload) {
      return null;
    }
    return validateDiscordWebhookUrl(payload.webhookUrl).ok ? payload.webhookUrl : null;
  }

  private resolveTelegramCredentialsForTest(integrationId: string): TelegramCredentials | null {
    if (integrationId.startsWith(ENV_INTEGRATION_PREFIX)) {
      return this.resolveTelegramCredentials(integrationId);
    }
    const stored = this.repository.getIntegrationById(integrationId);
    if (!stored || stored.type !== "telegram" || !stored.secretPayload) {
      return null;
    }
    const payload = this.decryptTelegramPayload(stored);
    if (!payload) {
      return null;
    }
    return validateTelegramCredentials(payload.botToken, payload.chatId).ok ? payload : null;
  }

  private prepareChannelSecretPayload(
    id: string,
    type: ChannelIntegrationType,
    input: { webhookUrl?: string; botToken?: string; chatId?: string }
  ): {
    config: Record<string, unknown>;
    secretPayload: string;
    secretHint: string;
    secretsToRegister: string[];
  } {
    if (type === "discord_webhook") {
      const webhookUrl = typeof input.webhookUrl === "string" ? input.webhookUrl.trim() : "";
      const validation = validateDiscordWebhookUrl(webhookUrl);
      if (!validation.ok) {
        throw new IntegrationRegistryError(validation.error, "VALIDATION_ERROR", 400);
      }
      const payload: DiscordWebhookSecretPayload = { webhookUrl };
      return {
        config: {},
        secretPayload: this.cipher.encrypt(JSON.stringify(payload), buildCipherContext(id)),
        secretHint: maskDiscordWebhookUrl(webhookUrl),
        secretsToRegister: [webhookUrl],
      };
    }

    const botToken = typeof input.botToken === "string" ? input.botToken.trim() : "";
    const chatId = typeof input.chatId === "string" ? input.chatId.trim() : "";
    const validation = validateTelegramCredentials(botToken, chatId);
    if (!validation.ok) {
      throw new IntegrationRegistryError(validation.error, "VALIDATION_ERROR", 400);
    }

    const payload: TelegramSecretPayload = { botToken, chatId };
    return {
      config: { chatIdHint: maskChatIdHint(chatId) },
      secretPayload: this.cipher.encrypt(JSON.stringify(payload), buildCipherContext(id)),
      secretHint: maskSecretHint(botToken),
      secretsToRegister: [botToken],
    };
  }

  private discoverEnvChannelIntegrations(): DiscoveredEnvIntegration[] {
    const discovered: DiscoveredEnvIntegration[] = [];
    const envKeys = Object.keys(this.env).sort();

    for (const key of envKeys) {
      if (isValidEnvRefForWebhook(key)) {
        const value = this.env[key]?.trim();
        if (value && value.length > 0) {
          discovered.push({
            id: `${ENV_INTEGRATION_PREFIX}${key}`,
            type: "discord_webhook",
            envVar: key,
            webhookUrl: value,
          });
        }
      }
    }

    for (const key of envKeys) {
      if (key === TELEGRAM_TOKEN_ENV_PREFIX || key.startsWith(`${TELEGRAM_TOKEN_ENV_PREFIX}_`)) {
        const suffix = key.slice(TELEGRAM_TOKEN_ENV_PREFIX.length);
        const chatIdEnvVar = `${TELEGRAM_CHAT_ID_ENV_PREFIX}${suffix}`;
        const botToken = this.env[key]?.trim();
        const chatId = this.env[chatIdEnvVar]?.trim();
        if (botToken && chatId) {
          discovered.push({
            id: `${ENV_INTEGRATION_PREFIX}${key}`,
            type: "telegram",
            tokenEnvVar: key,
            chatIdEnvVar,
            botToken,
            chatId,
          });
        }
      }
    }

    return discovered;
  }

  private mapStoredRecordToDto(record: StoredIntegrationRecord, targets: Target[]): AdminIntegrationRecord {
    const assignedTargetIds = targets
      .filter((target) => Boolean(target.integrationIds?.includes(record.id)))
      .map((target) => target.id);

    return {
      id: record.id,
      type: record.type,
      name: record.name,
      enabled: record.enabled,
      source: "stored",
      secretHint: record.secretHint ?? null,
      config: sanitizeStoredConfigForDto(record.config),
      assignedTargetIds,
      lastTestedAt: record.lastTestedAt ? record.lastTestedAt.toISOString() : null,
      lastTestOk: record.lastTestOk ?? null,
      lastTestError: record.lastTestError ? redactSensitiveText(record.lastTestError) : null,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  private mapEnvIntegrationToDto(entry: DiscoveredEnvIntegration, targets: Target[]): AdminIntegrationRecord {
    if (entry.type === "discord_webhook") {
      const assignedTargetIds = targets
        .filter(
          (target) =>
            target.discordWebhookEnv === entry.envVar || Boolean(target.integrationIds?.includes(entry.id))
        )
        .map((target) => target.id);

      return {
        id: entry.id,
        type: "discord_webhook",
        name: `Discord (${entry.envVar})`,
        enabled: true,
        source: "env",
        secretHint: maskDiscordWebhookUrl(entry.webhookUrl),
        config: { envVar: entry.envVar },
        assignedTargetIds,
        lastTestedAt: null,
        lastTestOk: null,
        lastTestError: null,
        createdAt: null,
        updatedAt: null,
      };
    }

    const assignedTargetIds = targets
      .filter(
        (target) =>
          (target.telegramBotTokenEnv === entry.tokenEnvVar &&
            target.telegramChatIdEnv === entry.chatIdEnvVar) ||
          Boolean(target.integrationIds?.includes(entry.id))
      )
      .map((target) => target.id);

    return {
      id: entry.id,
      type: "telegram",
      name: `Telegram (${entry.tokenEnvVar})`,
      enabled: true,
      source: "env",
      secretHint: maskSecretHint(entry.botToken),
      config: {
        tokenEnvVar: entry.tokenEnvVar,
        chatIdEnvVar: entry.chatIdEnvVar,
        chatIdHint: maskChatIdHint(entry.chatId),
      },
      assignedTargetIds,
      lastTestedAt: null,
      lastTestOk: null,
      lastTestError: null,
      createdAt: null,
      updatedAt: null,
    };
  }

  private decryptDiscordWebhookPayload(record: StoredIntegrationRecord): DiscordWebhookSecretPayload | null {
    if (!record.secretPayload) {
      return null;
    }
    try {
      const raw = this.cipher.decrypt(record.secretPayload, buildCipherContext(record.id));
      const parsed = JSON.parse(raw) as Partial<DiscordWebhookSecretPayload>;
      if (typeof parsed.webhookUrl === "string" && parsed.webhookUrl.trim().length > 0) {
        return { webhookUrl: parsed.webhookUrl.trim() };
      }
      return null;
    } catch {
      return null;
    }
  }

  private decryptTelegramPayload(record: StoredIntegrationRecord): TelegramSecretPayload | null {
    if (!record.secretPayload) {
      return null;
    }
    try {
      const raw = this.cipher.decrypt(record.secretPayload, buildCipherContext(record.id));
      const parsed = JSON.parse(raw) as Partial<TelegramSecretPayload>;
      if (
        typeof parsed.botToken === "string" &&
        parsed.botToken.trim().length > 0 &&
        typeof parsed.chatId === "string" &&
        parsed.chatId.trim().length > 0
      ) {
        return { botToken: parsed.botToken.trim(), chatId: parsed.chatId.trim() };
      }
      return null;
    } catch {
      return null;
    }
  }

  private decryptDiscordBotToken(record: StoredIntegrationRecord): string | null {
    if (!record.secretPayload) {
      return null;
    }
    try {
      const raw = this.cipher.decrypt(record.secretPayload, buildCipherContext(record.id));
      const parsed = JSON.parse(raw) as Partial<DiscordBotSecretPayload>;
      return typeof parsed.token === "string" && parsed.token.trim().length > 0 ? parsed.token.trim() : null;
    } catch {
      return null;
    }
  }

  private registerAllKnownSecrets(): void {
    for (const record of this.repository.listIntegrations()) {
      if (record.type === "discord_webhook") {
        const payload = this.decryptDiscordWebhookPayload(record);
        if (payload) {
          this.replaceRegisteredSecrets(record.id, [payload.webhookUrl]);
        }
      } else if (record.type === "telegram") {
        const payload = this.decryptTelegramPayload(record);
        if (payload) {
          this.replaceRegisteredSecrets(record.id, [payload.botToken]);
        }
      } else if (record.type === "discord_bot") {
        const token = this.decryptDiscordBotToken(record);
        if (token) {
          this.replaceRegisteredSecrets(record.id, [token]);
        }
      }
    }

    for (const envEntry of this.discoverEnvChannelIntegrations()) {
      if (envEntry.type === "discord_webhook") {
        this.replaceRegisteredSecrets(envEntry.id, [envEntry.webhookUrl]);
      } else {
        this.replaceRegisteredSecrets(envEntry.id, [envEntry.botToken]);
      }
    }

    const envBotToken = this.env.DISCORD_TOKEN?.trim();
    if (envBotToken) {
      this.replaceRegisteredSecrets(`${ENV_INTEGRATION_PREFIX}DISCORD_TOKEN`, [envBotToken]);
    }
  }

  private replaceRegisteredSecrets(id: string, secrets: string[]): void {
    this.unregisterSecretsForId(id);
    const cleaned = secrets.map((item) => item.trim()).filter((item) => item.length > 0);
    for (const secret of cleaned) {
      registerRuntimeSecret(secret);
    }
    if (cleaned.length > 0) {
      this.registeredSecretsById.set(id, cleaned);
    }
  }

  private unregisterSecretsForId(id: string): void {
    const existing = this.registeredSecretsById.get(id);
    if (!existing) {
      return;
    }
    for (const secret of existing) {
      unregisterRuntimeSecret(secret);
    }
    this.registeredSecretsById.delete(id);
  }
}
