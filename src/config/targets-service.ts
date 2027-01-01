import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { AdminTargetMutationInput, AdminTargetPatchInput } from "../http/admin-types.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import { resolveAllowedLogDirs, validateLogFilePath } from "../security/path-guard.js";
import {
  resolveAndValidateHostname,
  resolveSsrfPolicyFromEnv,
  validateTargetUrlPolicy,
  type HostLookupFunction,
  type SsrfPolicy,
} from "../security/ssrf.js";
import type { ConfigReloader } from "./reloader.js";
import {
  ConfigValidationError,
  parseMonitoraConfig,
  type MonitoraConfig,
  type Target,
  type TargetDefaults,
  type TargetType,
} from "./schema.js";
import {
  isValidEnvRefForTelegramChatId,
  isValidEnvRefForTelegramToken,
  isValidEnvRefForUrl,
  isValidEnvRefForWebhook,
  isValidTargetSlug,
} from "./validators.js";

export type TargetsServiceErrorCode = "VALIDATION_ERROR" | "NOT_FOUND" | "CONFLICT" | "INTERNAL_ERROR";

export class TargetsServiceError extends Error {
  constructor(
    message: string,
    public readonly code: TargetsServiceErrorCode,
    public readonly statusCode: number,
    public readonly details?: Record<string, string[]>
  ) {
    super(message);
    this.name = "TargetsServiceError";
  }
}

export interface RawTargetRecord {
  id: string;
  name: string;
  type: TargetType;
  enabled: boolean;
  public?: boolean;
  intervalSeconds?: number;
  timeoutMs?: number;
  failureThreshold?: number;
  recoveryThreshold?: number;
  cooldownSeconds?: number;
  discordChannelId?: string;
  discordWebhookEnv?: string;
  telegramBotTokenEnv?: string;
  telegramChatIdEnv?: string;
  integrationIds?: string[];
  url?: string;
  urlEnv?: string;
  method?: string;
  path?: string;
  patterns?: string[];
  metricsUrl?: string;
  diskMountpoint?: string;
  cpuThresholdPercent?: number;
  memoryThresholdPercent?: number;
  diskThresholdPercent?: number;
  warnDaysBeforeExpiry?: number;
}

export interface RawMonitoraConfig {
  version: number;
  defaults: TargetDefaults;
  targets: RawTargetRecord[];
}

export interface TargetsConfigServiceOptions {
  configPath: string;
  applyConfig: (config: MonitoraConfig) => void;
  reloader?: ConfigReloader;
  integrationRegistry?: IntegrationRegistry;
  ssrfPolicy?: SsrfPolicy;
  allowedLogDirs?: string[];
  protectedExactPaths?: string[];
  enforceAllowedLogDirs?: boolean;
  lookupFn?: HostLookupFunction;
  env?: NodeJS.ProcessEnv;
}

const WINDOWS_RENAME_RETRY_COUNT = 3;
const WINDOWS_RENAME_RETRY_DELAY_MS = 40;

function isErrnoWithCode(error: unknown, codes: string[]): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

function generateSlugFromName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (base.length > 0 && isValidTargetSlug(base)) {
    return base;
  }
  return `target-${randomBytes(4).toString("hex")}`;
}

function normalizeOptionalStringField(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    return String(value);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalNumberField(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return value as number;
}

function cleanRawTargetRecord(record: RawTargetRecord): RawTargetRecord {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) {
      continue;
    }
    if (key === "integrationIds" && Array.isArray(value) && value.length === 0) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned as unknown as RawTargetRecord;
}

function stripTypeSpecificFields(target: RawTargetRecord, keepType: TargetType): void {
  if (keepType !== "http" && keepType !== "ssl") {
    delete target.url;
    delete target.urlEnv;
  }
  if (keepType !== "http") {
    delete target.method;
  }
  if (keepType !== "ssl") {
    delete target.warnDaysBeforeExpiry;
  }
  if (keepType !== "log") {
    delete target.path;
    delete target.patterns;
  }
  if (keepType !== "host") {
    delete target.metricsUrl;
    delete target.diskMountpoint;
    delete target.cpuThresholdPercent;
    delete target.memoryThresholdPercent;
    delete target.diskThresholdPercent;
  }
}

async function writeFileAtomically(filePath: string, content: Buffer | string): Promise<void> {
  const dir = dirname(filePath);
  const nonce = randomBytes(6).toString("hex");
  const tempPath = join(dir, `.targets.json.${process.pid}.${nonce}.tmp`);
  const buffer = typeof content === "string" ? Buffer.from(content, "utf-8") : content;

  let handle = await open(tempPath, "w", 0o600);
  try {
    await handle.writeFile(buffer);
    await handle.sync();
  } finally {
    await handle.close();
  }

  for (let attempt = 0; attempt <= WINDOWS_RENAME_RETRY_COUNT; attempt++) {
    try {
      await rename(tempPath, filePath);
      return;
    } catch (error) {
      const retryableWindowsLock =
        process.platform === "win32" && isErrnoWithCode(error, ["EBUSY", "EPERM", "EACCES"]);
      if (retryableWindowsLock && attempt < WINDOWS_RENAME_RETRY_COUNT) {
        await delay(WINDOWS_RENAME_RETRY_DELAY_MS * (attempt + 1));
        continue;
      }
      if (retryableWindowsLock) {
        try {
          await writeFile(filePath, buffer);
          await unlink(tempPath).catch(() => {});
          return;
        } catch (fallbackError) {
          await unlink(tempPath).catch(() => {});
          throw fallbackError;
        }
      }
      await unlink(tempPath).catch(() => {});
      throw error;
    }
  }
}

export class TargetsConfigService {
  private readonly configPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly ssrfPolicy: SsrfPolicy;
  private readonly allowedLogDirs: string[];
  private readonly protectedExactPaths: string[];
  private readonly enforceAllowedLogDirs: boolean;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: TargetsConfigServiceOptions) {
    this.configPath = resolve(options.configPath);
    this.env = options.env ?? process.env;
    this.ssrfPolicy = options.ssrfPolicy ?? resolveSsrfPolicyFromEnv(this.env);
    this.allowedLogDirs = options.allowedLogDirs ?? resolveAllowedLogDirs(this.env);
    this.protectedExactPaths = options.protectedExactPaths ?? [this.configPath];
    this.enforceAllowedLogDirs = options.enforceAllowedLogDirs ?? true;
  }

  getRawConfig(): RawMonitoraConfig {
    let rawContents: string;
    try {
      rawContents = readFileSync(this.configPath, "utf-8");
    } catch (error) {
      throw new TargetsServiceError(
        `Unable to read configuration file: ${error instanceof Error ? error.message : String(error)}`,
        "INTERNAL_ERROR",
        500
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawContents);
    } catch (error) {
      throw new TargetsServiceError(
        `Configuration file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        "INTERNAL_ERROR",
        500
      );
    }

    parseMonitoraConfig(parsed);
    return structuredClone(parsed as RawMonitoraConfig);
  }

  getResolvedConfig(): MonitoraConfig {
    return parseMonitoraConfig(this.getRawConfig());
  }

  createTarget(input: AdminTargetMutationInput): Promise<{ config: MonitoraConfig; target: Target }> {
    return this.runSerialized(async () => {
      const rawConfig = this.getRawConfig();
      const targetId = input.id !== undefined ? input.id.trim() : generateSlugFromName(input.name);

      if (!isValidTargetSlug(targetId)) {
        throw new TargetsServiceError(
          `Target ID "${targetId}" must match ^[a-z0-9][a-z0-9_-]{0,63}$`,
          "VALIDATION_ERROR",
          400,
          { id: ["Target ID must start with lowercase letter/digit and contain only [a-z0-9_-] (max 64 chars)"] }
        );
      }

      if (rawConfig.targets.some((existing) => existing.id === targetId)) {
        throw new TargetsServiceError(`Target "${targetId}" already exists`, "CONFLICT", 409);
      }

      const rawTarget = this.buildRawTargetFromCreate(targetId, input);
      this.validateEnvReferences(rawTarget);

      const nextRawConfig: RawMonitoraConfig = {
        ...rawConfig,
        targets: [...rawConfig.targets, rawTarget],
      };

      const nextConfig = this.parseOrThrowValidation(nextRawConfig);
      const createdTarget = nextConfig.targets.find((item) => item.id === targetId)!;
      await this.validateTargetSecurityAndDependencies(createdTarget);

      await this.commitRawConfig(nextRawConfig, nextConfig);
      return { config: nextConfig, target: createdTarget };
    });
  }

  updateTarget(
    id: string,
    patch: AdminTargetPatchInput
  ): Promise<{ config: MonitoraConfig; target: Target }> {
    return this.runSerialized(async () => {
      const rawConfig = this.getRawConfig();
      const index = rawConfig.targets.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new TargetsServiceError(`Target "${id}" not found`, "NOT_FOUND", 404);
      }

      if (patch.id !== undefined && patch.id.trim() !== id) {
        throw new TargetsServiceError("Target ID cannot be changed after creation", "VALIDATION_ERROR", 400);
      }

      const mergedRaw = this.mergeRawTarget(rawConfig.targets[index], patch);
      this.validateEnvReferences(mergedRaw);

      const nextTargets = [...rawConfig.targets];
      nextTargets[index] = mergedRaw;

      const nextRawConfig: RawMonitoraConfig = {
        ...rawConfig,
        targets: nextTargets,
      };

      const nextConfig = this.parseOrThrowValidation(nextRawConfig);
      const updatedTarget = nextConfig.targets.find((item) => item.id === id)!;
      await this.validateTargetSecurityAndDependencies(updatedTarget);

      await this.commitRawConfig(nextRawConfig, nextConfig);
      return { config: nextConfig, target: updatedTarget };
    });
  }

  deleteTarget(id: string): Promise<{ config: MonitoraConfig; deletedId: string }> {
    return this.runSerialized(async () => {
      const rawConfig = this.getRawConfig();
      const index = rawConfig.targets.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new TargetsServiceError(`Target "${id}" not found`, "NOT_FOUND", 404);
      }

      const nextRawConfig: RawMonitoraConfig = {
        ...rawConfig,
        targets: rawConfig.targets.filter((item) => item.id !== id),
      };

      const nextConfig = this.parseOrThrowValidation(nextRawConfig);
      await this.commitRawConfig(nextRawConfig, nextConfig);
      return { config: nextConfig, deletedId: id };
    });
  }

  setTargetEnabled(id: string, enabled: boolean): Promise<{ config: MonitoraConfig; target: Target }> {
    return this.runSerialized(async () => {
      const rawConfig = this.getRawConfig();
      const index = rawConfig.targets.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new TargetsServiceError(`Target "${id}" not found`, "NOT_FOUND", 404);
      }

      const nextTargets = [...rawConfig.targets];
      nextTargets[index] = { ...nextTargets[index], enabled };

      const nextRawConfig: RawMonitoraConfig = {
        ...rawConfig,
        targets: nextTargets,
      };

      const nextConfig = this.parseOrThrowValidation(nextRawConfig);
      const updatedTarget = nextConfig.targets.find((item) => item.id === id)!;

      if (enabled) {
        this.validateEnvReferences(nextTargets[index]);
        await this.validateTargetSecurityAndDependencies(updatedTarget);
      }

      await this.commitRawConfig(nextRawConfig, nextConfig);
      return { config: nextConfig, target: updatedTarget };
    });
  }

  updateDefaults(
    patch: Partial<TargetDefaults>
  ): Promise<{ config: MonitoraConfig; defaults: TargetDefaults }> {
    return this.runSerialized(async () => {
      const rawConfig = this.getRawConfig();
      const nextRawConfig: RawMonitoraConfig = {
        ...rawConfig,
        defaults: {
          ...rawConfig.defaults,
          ...patch,
        },
      };

      const nextConfig = this.parseOrThrowValidation(nextRawConfig);
      await this.commitRawConfig(nextRawConfig, nextConfig);
      return { config: nextConfig, defaults: nextConfig.defaults };
    });
  }

  assignIntegrationTargets(
    integrationId: string,
    targetIds: string[]
  ): Promise<{ config: MonitoraConfig; assignedTargetIds: string[] }> {
    return this.runSerialized(async () => {
      if (this.options.integrationRegistry) {
        const meta = this.options.integrationRegistry.getChannelIntegrationMeta(integrationId);
        if (!meta) {
          throw new TargetsServiceError(`Integration "${integrationId}" not found`, "NOT_FOUND", 404);
        }
      }

      const rawConfig = this.getRawConfig();
      const knownTargetIds = new Set(rawConfig.targets.map((item) => item.id));
      const uniqueRequestedIds = [...new Set(targetIds.map((item) => item.trim()).filter((item) => item.length > 0))];

      for (const targetId of uniqueRequestedIds) {
        if (!knownTargetIds.has(targetId)) {
          throw new TargetsServiceError(`Target "${targetId}" not found`, "NOT_FOUND", 404);
        }
      }

      const requestedSet = new Set(uniqueRequestedIds);
      const nextTargets = rawConfig.targets.map((rawTarget) => {
        const currentIds = Array.isArray(rawTarget.integrationIds) ? [...rawTarget.integrationIds] : [];
        const currentlyAssigned = currentIds.includes(integrationId);
        const shouldBeAssigned = requestedSet.has(rawTarget.id);

        if (currentlyAssigned === shouldBeAssigned) {
          return rawTarget;
        }

        const nextIds = shouldBeAssigned
          ? [...currentIds, integrationId]
          : currentIds.filter((entry) => entry !== integrationId);

        const updated: RawTargetRecord = {
          ...rawTarget,
          integrationIds: nextIds.length > 0 ? nextIds : undefined,
        };
        return cleanRawTargetRecord(updated);
      });

      const nextRawConfig: RawMonitoraConfig = {
        ...rawConfig,
        targets: nextTargets,
      };

      const nextConfig = this.parseOrThrowValidation(nextRawConfig);
      await this.commitRawConfig(nextRawConfig, nextConfig);

      const assignedTargetIds = nextConfig.targets
        .filter((target) => Boolean(target.integrationIds?.includes(integrationId)))
        .map((target) => target.id);

      return { config: nextConfig, assignedTargetIds };
    });
  }

  private runSerialized<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });

    return previous
      .catch(() => {})
      .then(() => operation())
      .finally(() => release());
  }

  private buildRawTargetFromCreate(targetId: string, input: AdminTargetMutationInput): RawTargetRecord {
    const raw: RawTargetRecord = {
      id: targetId,
      name: input.name,
      type: input.type,
      enabled: input.enabled,
      public: input.public,
      intervalSeconds: normalizeOptionalNumberField(input.intervalSeconds),
      timeoutMs: normalizeOptionalNumberField(input.timeoutMs),
      failureThreshold: normalizeOptionalNumberField(input.failureThreshold),
      recoveryThreshold: normalizeOptionalNumberField(input.recoveryThreshold),
      cooldownSeconds: normalizeOptionalNumberField(input.cooldownSeconds),
      discordChannelId: normalizeOptionalStringField(input.discordChannelId),
      discordWebhookEnv: normalizeOptionalStringField(input.discordWebhookEnv),
      telegramBotTokenEnv: normalizeOptionalStringField(input.telegramBotTokenEnv),
      telegramChatIdEnv: normalizeOptionalStringField(input.telegramChatIdEnv),
      integrationIds:
        input.integrationIds && input.integrationIds.length > 0
          ? [...new Set(input.integrationIds.map((item) => item.trim()).filter((item) => item.length > 0))]
          : undefined,
      url: normalizeOptionalStringField(input.url),
      urlEnv: normalizeOptionalStringField(input.urlEnv),
      method: normalizeOptionalStringField(input.method),
      path: normalizeOptionalStringField(input.path),
      patterns: input.patterns,
      metricsUrl: normalizeOptionalStringField(input.metricsUrl),
      diskMountpoint: normalizeOptionalStringField(input.diskMountpoint),
      cpuThresholdPercent: normalizeOptionalNumberField(input.cpuThresholdPercent),
      memoryThresholdPercent: normalizeOptionalNumberField(input.memoryThresholdPercent),
      diskThresholdPercent: normalizeOptionalNumberField(input.diskThresholdPercent),
      warnDaysBeforeExpiry: normalizeOptionalNumberField(input.warnDaysBeforeExpiry),
    };

    stripTypeSpecificFields(raw, input.type);
    return cleanRawTargetRecord(raw);
  }

  private mergeRawTarget(existing: RawTargetRecord, patch: AdminTargetPatchInput): RawTargetRecord {
    const next: RawTargetRecord = { ...existing };
    const patchRecord = patch as Record<string, unknown>;

    if ("name" in patchRecord && patch.name !== undefined) {
      next.name = patch.name;
    }
    if ("type" in patchRecord && patch.type !== undefined) {
      next.type = patch.type;
    }
    if ("enabled" in patchRecord && patch.enabled !== undefined) {
      next.enabled = patch.enabled;
    }
    if ("public" in patchRecord) {
      next.public = patch.public;
    }
    if ("intervalSeconds" in patchRecord) {
      next.intervalSeconds = normalizeOptionalNumberField(patchRecord.intervalSeconds);
    }
    if ("timeoutMs" in patchRecord) {
      next.timeoutMs = normalizeOptionalNumberField(patchRecord.timeoutMs);
    }
    if ("failureThreshold" in patchRecord) {
      next.failureThreshold = normalizeOptionalNumberField(patchRecord.failureThreshold);
    }
    if ("recoveryThreshold" in patchRecord) {
      next.recoveryThreshold = normalizeOptionalNumberField(patchRecord.recoveryThreshold);
    }
    if ("cooldownSeconds" in patchRecord) {
      next.cooldownSeconds = normalizeOptionalNumberField(patchRecord.cooldownSeconds);
    }
    if ("discordChannelId" in patchRecord) {
      next.discordChannelId = normalizeOptionalStringField(patchRecord.discordChannelId);
    }
    if ("discordWebhookEnv" in patchRecord) {
      next.discordWebhookEnv = normalizeOptionalStringField(patchRecord.discordWebhookEnv);
    }
    if ("telegramBotTokenEnv" in patchRecord) {
      next.telegramBotTokenEnv = normalizeOptionalStringField(patchRecord.telegramBotTokenEnv);
    }
    if ("telegramChatIdEnv" in patchRecord) {
      next.telegramChatIdEnv = normalizeOptionalStringField(patchRecord.telegramChatIdEnv);
    }
    if ("integrationIds" in patchRecord) {
      const incoming = patch.integrationIds;
      next.integrationIds =
        incoming && incoming.length > 0
          ? [...new Set(incoming.map((item) => item.trim()).filter((item) => item.length > 0))]
          : undefined;
    }
    if ("url" in patchRecord) {
      next.url = normalizeOptionalStringField(patchRecord.url);
      if (next.url !== undefined && !("urlEnv" in patchRecord)) {
        delete next.urlEnv;
      }
    }
    if ("urlEnv" in patchRecord) {
      next.urlEnv = normalizeOptionalStringField(patchRecord.urlEnv);
      if (next.urlEnv !== undefined && !("url" in patchRecord)) {
        delete next.url;
      }
    }
    if ("method" in patchRecord) {
      next.method = normalizeOptionalStringField(patchRecord.method);
    }
    if ("path" in patchRecord) {
      next.path = normalizeOptionalStringField(patchRecord.path);
    }
    if ("patterns" in patchRecord) {
      next.patterns = patch.patterns;
    }
    if ("metricsUrl" in patchRecord) {
      next.metricsUrl = normalizeOptionalStringField(patchRecord.metricsUrl);
    }
    if ("diskMountpoint" in patchRecord) {
      next.diskMountpoint = normalizeOptionalStringField(patchRecord.diskMountpoint);
    }
    if ("cpuThresholdPercent" in patchRecord) {
      next.cpuThresholdPercent = normalizeOptionalNumberField(patchRecord.cpuThresholdPercent);
    }
    if ("memoryThresholdPercent" in patchRecord) {
      next.memoryThresholdPercent = normalizeOptionalNumberField(patchRecord.memoryThresholdPercent);
    }
    if ("diskThresholdPercent" in patchRecord) {
      next.diskThresholdPercent = normalizeOptionalNumberField(patchRecord.diskThresholdPercent);
    }
    if ("warnDaysBeforeExpiry" in patchRecord) {
      next.warnDaysBeforeExpiry = normalizeOptionalNumberField(patchRecord.warnDaysBeforeExpiry);
    }

    stripTypeSpecificFields(next, next.type);
    return cleanRawTargetRecord(next);
  }

  private validateEnvReferences(rawTarget: RawTargetRecord): void {
    const details: Record<string, string[]> = {};

    if (rawTarget.discordWebhookEnv && !isValidEnvRefForWebhook(rawTarget.discordWebhookEnv)) {
      details.discordWebhookEnv = ["discordWebhookEnv must match DISCORD_WEBHOOK or DISCORD_WEBHOOK_<SUFFIX>"];
    }
    if (rawTarget.telegramBotTokenEnv && !isValidEnvRefForTelegramToken(rawTarget.telegramBotTokenEnv)) {
      details.telegramBotTokenEnv = [
        "telegramBotTokenEnv must match TELEGRAM_BOT_TOKEN or TELEGRAM_BOT_TOKEN_<SUFFIX>",
      ];
    }
    if (rawTarget.telegramChatIdEnv && !isValidEnvRefForTelegramChatId(rawTarget.telegramChatIdEnv)) {
      details.telegramChatIdEnv = [
        "telegramChatIdEnv must match TELEGRAM_CHAT_ID or TELEGRAM_CHAT_ID_<SUFFIX>",
      ];
    }
    if (rawTarget.urlEnv && !isValidEnvRefForUrl(rawTarget.urlEnv)) {
      details.urlEnv = ["urlEnv must end with _URL and must not reference sensitive environment variables"];
    }

    if (Object.keys(details).length > 0) {
      throw new TargetsServiceError("Invalid environment variable reference", "VALIDATION_ERROR", 400, details);
    }
  }

  private parseOrThrowValidation(rawConfig: RawMonitoraConfig): MonitoraConfig {
    try {
      return parseMonitoraConfig(rawConfig);
    } catch (error) {
      if (error instanceof ConfigValidationError) {
        throw new TargetsServiceError(error.message, "VALIDATION_ERROR", 400);
      }
      throw error;
    }
  }

  private async validateTargetSecurityAndDependencies(target: Target): Promise<void> {
    if (target.integrationIds && target.integrationIds.length > 0 && this.options.integrationRegistry) {
      const validIds = this.options.integrationRegistry.getValidIntegrationIdSet();
      for (const integrationId of target.integrationIds) {
        const meta = this.options.integrationRegistry.getChannelIntegrationMeta(integrationId);
        if (!meta) {
          throw new TargetsServiceError(
            `Target "${target.id}" references unknown integration "${integrationId}"`,
            "VALIDATION_ERROR",
            400,
            { integrationIds: [`Unknown integration "${integrationId}"`] }
          );
        }
        if (target.enabled && !validIds.has(integrationId)) {
          throw new TargetsServiceError(
            `Target "${target.id}" references disabled integration "${integrationId}"`,
            "VALIDATION_ERROR",
            400,
            { integrationIds: [`Integration "${integrationId}" is disabled`] }
          );
        }
      }
    }

    if (target.enabled) {
      if (target.discordWebhookEnv && !this.env[target.discordWebhookEnv]?.trim()) {
        throw new TargetsServiceError(
          `Environment variable "${target.discordWebhookEnv}" is not set`,
          "VALIDATION_ERROR",
          400,
          { discordWebhookEnv: [`Environment variable "${target.discordWebhookEnv}" is not set`] }
        );
      }
      if (target.telegramBotTokenEnv && !this.env[target.telegramBotTokenEnv]?.trim()) {
        throw new TargetsServiceError(
          `Environment variable "${target.telegramBotTokenEnv}" is not set`,
          "VALIDATION_ERROR",
          400,
          { telegramBotTokenEnv: [`Environment variable "${target.telegramBotTokenEnv}" is not set`] }
        );
      }
      if (target.telegramChatIdEnv && !this.env[target.telegramChatIdEnv]?.trim()) {
        throw new TargetsServiceError(
          `Environment variable "${target.telegramChatIdEnv}" is not set`,
          "VALIDATION_ERROR",
          400,
          { telegramChatIdEnv: [`Environment variable "${target.telegramChatIdEnv}" is not set`] }
        );
      }
      if ((target.type === "http" || target.type === "ssl") && target.urlEnv && !this.env[target.urlEnv]?.trim()) {
        throw new TargetsServiceError(
          `Environment variable "${target.urlEnv}" is not set`,
          "VALIDATION_ERROR",
          400,
          { urlEnv: [`Environment variable "${target.urlEnv}" is not set`] }
        );
      }
    }

    if (target.type === "http" || target.type === "ssl") {
      const resolvedUrl = target.url ?? (target.urlEnv ? this.env[target.urlEnv]?.trim() : undefined);
      if (resolvedUrl) {
        await this.validateUrlSsrf(resolvedUrl, target.type === "ssl", target.url ? "url" : "urlEnv");
      }
    } else if (target.type === "host") {
      await this.validateUrlSsrf(target.metricsUrl, false, "metricsUrl");
    } else if (target.type === "log") {
      const pathCheck = await validateLogFilePath(target.path, {
        allowedDirs: this.allowedLogDirs,
        protectedExactPaths: this.protectedExactPaths,
        enforceAllowedDirs: this.enforceAllowedLogDirs,
      });
      if (!pathCheck.ok) {
        throw new TargetsServiceError(pathCheck.error, "VALIDATION_ERROR", 400, {
          path: [pathCheck.error],
        });
      }
    }
  }

  private async validateUrlSsrf(rawUrl: string, requireHttps: boolean, fieldName: string): Promise<void> {
    const policyCheck = validateTargetUrlPolicy(rawUrl, {
      requireHttps,
      policy: this.ssrfPolicy,
    });
    if (!policyCheck.ok) {
      throw new TargetsServiceError(policyCheck.error, "VALIDATION_ERROR", 400, {
        [fieldName]: [policyCheck.error],
      });
    }

    const dnsCheck = await resolveAndValidateHostname(
      policyCheck.url.hostname,
      this.ssrfPolicy,
      this.options.lookupFn
    );
    if (!dnsCheck.ok) {
      throw new TargetsServiceError(dnsCheck.error, "VALIDATION_ERROR", 400, {
        [fieldName]: [dnsCheck.error],
      });
    }
  }

  private async commitRawConfig(nextRawConfig: RawMonitoraConfig, nextConfig: MonitoraConfig): Promise<void> {
    const previousBytes = await readFile(this.configPath);
    const serialized = `${JSON.stringify(nextRawConfig, null, 2)}\n`;

    await writeFileAtomically(this.configPath, serialized);

    try {
      this.options.applyConfig(nextConfig);
      this.options.reloader?.syncAppliedConfig(nextConfig);
    } catch (error) {
      await writeFileAtomically(this.configPath, previousBytes).catch(() => {});
      throw error;
    }
  }
}
