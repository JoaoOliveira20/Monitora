export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

export type TargetType = "http" | "log" | "host" | "ssl";

export interface TargetDefaults {
  intervalSeconds: number;
  timeoutMs: number;
  failureThreshold: number;
  recoveryThreshold: number;
  cooldownSeconds: number;
}

interface TargetCommon {
  id: string;
  name: string;
  enabled: boolean;
  public?: boolean;
  intervalSeconds: number;
  timeoutMs: number;
  failureThreshold: number;
  recoveryThreshold: number;
  cooldownSeconds: number;
  discordChannelId?: string;
  discordWebhookEnv?: string;
  telegramBotTokenEnv?: string;
  telegramChatIdEnv?: string;
  integrationIds?: string[];
}

export interface HttpTarget extends TargetCommon {
  type: "http";
  url?: string;
  urlEnv?: string;
  method: string;
}

export interface LogTarget extends TargetCommon {
  type: "log";
  path: string;
  patterns: string[];
}

export interface HostTarget extends TargetCommon {
  type: "host";
  metricsUrl: string;
  diskMountpoint: string;
  cpuThresholdPercent?: number;
  memoryThresholdPercent?: number;
  diskThresholdPercent?: number;
}

export interface SslTarget extends TargetCommon {
  type: "ssl";
  url?: string;
  urlEnv?: string;
  warnDaysBeforeExpiry: number;
}

export type Target = HttpTarget | LogTarget | HostTarget | SslTarget;

export interface MonitoraConfig {
  version: number;
  defaults: TargetDefaults;
  targets: Target[];
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, context: string): JsonRecord {
  if (!isRecord(value)) {
    throw new ConfigValidationError(`${context} must be an object`);
  }
  return value;
}

function requireString(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ConfigValidationError(`${context} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, context: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireString(value, context);
}

function requireBoolean(value: unknown, context: string): boolean {
  if (typeof value !== "boolean") {
    throw new ConfigValidationError(`${context} must be a boolean`);
  }
  return value;
}

function requirePositiveInteger(value: unknown, context: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new ConfigValidationError(`${context} must be a positive integer`);
  }
  return value;
}

function resolvePositiveIntegerWithDefault(value: unknown, fallback: number, context: string): number {
  if (value === undefined) {
    return fallback;
  }
  return requirePositiveInteger(value, context);
}

function optionalPercentage(value: unknown, context: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100) {
    throw new ConfigValidationError(`${context} must be a number greater than 0 and less than or equal to 100`);
  }
  return value;
}

function requireUrlString(value: string, context: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigValidationError(`${context} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigValidationError(`${context} must use http:// or https:// protocol`);
  }
  return value;
}

const MAX_INTERVAL_SECONDS = 86_400;
const MAX_TIMEOUT_MS = 60_000;
const MAX_COOLDOWN_SECONDS = 604_800;
const MAX_LOG_PATTERNS = 20;
const MAX_LOG_PATTERN_LENGTH = 200;
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function requireBoundedPositiveInteger(value: unknown, max: number, context: string): number {
  const parsed = requirePositiveInteger(value, context);
  if (parsed > max) {
    throw new ConfigValidationError(`${context} must be less than or equal to ${max}`);
  }
  return parsed;
}

function resolveBoundedPositiveIntegerWithDefault(
  value: unknown,
  fallback: number,
  max: number,
  context: string
): number {
  if (value === undefined) {
    return fallback;
  }
  return requireBoundedPositiveInteger(value, max, context);
}

function parseTargetDefaults(raw: unknown): TargetDefaults {
  const record = asRecord(raw, "defaults");
  return {
    intervalSeconds: requireBoundedPositiveInteger(
      record.intervalSeconds,
      MAX_INTERVAL_SECONDS,
      "defaults.intervalSeconds"
    ),
    timeoutMs: requireBoundedPositiveInteger(record.timeoutMs, MAX_TIMEOUT_MS, "defaults.timeoutMs"),
    failureThreshold: requirePositiveInteger(record.failureThreshold, "defaults.failureThreshold"),
    recoveryThreshold: requirePositiveInteger(record.recoveryThreshold, "defaults.recoveryThreshold"),
    cooldownSeconds: requireBoundedPositiveInteger(
      record.cooldownSeconds,
      MAX_COOLDOWN_SECONDS,
      "defaults.cooldownSeconds"
    ),
  };
}

function optionalBoolean(value: unknown, fallback: boolean, context: string): boolean {
  if (value === undefined) {
    return fallback;
  }
  return requireBoolean(value, context);
}

function optionalUniqueStringArray(value: unknown, context: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new ConfigValidationError(`${context} must be an array of non-empty strings`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const entry = requireString(value[index], `${context}[${index}]`).trim();
    if (seen.has(entry)) {
      throw new ConfigValidationError(`${context} contains duplicate entry "${entry}"`);
    }
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

function parseTargetCommon(
  record: JsonRecord,
  defaults: TargetDefaults,
  defaultPublic: boolean,
  context: string
): TargetCommon {
  const discordWebhookEnv = optionalString(record.discordWebhookEnv, `${context}.discordWebhookEnv`);
  const telegramBotTokenEnv = optionalString(record.telegramBotTokenEnv, `${context}.telegramBotTokenEnv`);
  const telegramChatIdEnv = optionalString(record.telegramChatIdEnv, `${context}.telegramChatIdEnv`);
  const integrationIds = optionalUniqueStringArray(record.integrationIds, `${context}.integrationIds`);

  if ((telegramBotTokenEnv && !telegramChatIdEnv) || (!telegramBotTokenEnv && telegramChatIdEnv)) {
    throw new ConfigValidationError(
      `${context} must define both "telegramBotTokenEnv" and "telegramChatIdEnv" when configuring Telegram`
    );
  }

  const hasIntegrations = Boolean(integrationIds && integrationIds.length > 0);
  if (!discordWebhookEnv && !telegramBotTokenEnv && !hasIntegrations) {
    throw new ConfigValidationError(
      `${context} must define at least one notification channel ("discordWebhookEnv", Telegram credentials, or "integrationIds")`
    );
  }

  return {
    id: requireString(record.id, `${context}.id`),
    name: requireString(record.name, `${context}.name`),
    enabled: requireBoolean(record.enabled, `${context}.enabled`),
    public: optionalBoolean(record.public, defaultPublic, `${context}.public`),
    intervalSeconds: resolveBoundedPositiveIntegerWithDefault(
      record.intervalSeconds,
      defaults.intervalSeconds,
      MAX_INTERVAL_SECONDS,
      `${context}.intervalSeconds`
    ),
    timeoutMs: resolveBoundedPositiveIntegerWithDefault(
      record.timeoutMs,
      defaults.timeoutMs,
      MAX_TIMEOUT_MS,
      `${context}.timeoutMs`
    ),
    failureThreshold: resolvePositiveIntegerWithDefault(
      record.failureThreshold,
      defaults.failureThreshold,
      `${context}.failureThreshold`
    ),
    recoveryThreshold: resolvePositiveIntegerWithDefault(
      record.recoveryThreshold,
      defaults.recoveryThreshold,
      `${context}.recoveryThreshold`
    ),
    cooldownSeconds: resolveBoundedPositiveIntegerWithDefault(
      record.cooldownSeconds,
      defaults.cooldownSeconds,
      MAX_COOLDOWN_SECONDS,
      `${context}.cooldownSeconds`
    ),
    discordChannelId: optionalString(record.discordChannelId, `${context}.discordChannelId`),
    discordWebhookEnv,
    telegramBotTokenEnv,
    telegramChatIdEnv,
    integrationIds: hasIntegrations ? integrationIds : undefined,
  };
}

function parseHttpTarget(record: JsonRecord, common: TargetCommon, context: string): HttpTarget {
  const url = optionalString(record.url, `${context}.url`);
  const urlEnv = optionalString(record.urlEnv, `${context}.urlEnv`);

  if (!url && !urlEnv) {
    throw new ConfigValidationError(`${context} must define either "url" or "urlEnv"`);
  }
  if (url && urlEnv) {
    throw new ConfigValidationError(`${context} must not define both "url" and "urlEnv"`);
  }
  if (url) {
    requireUrlString(url, `${context}.url`);
  }

  const rawMethod = (optionalString(record.method, `${context}.method`) ?? "GET").toUpperCase();
  if (!ALLOWED_HTTP_METHODS.has(rawMethod)) {
    throw new ConfigValidationError(`${context}.method must be one of "GET", "HEAD", "OPTIONS"`);
  }

  return { ...common, type: "http", url, urlEnv, method: rawMethod };
}

function parseLogTarget(record: JsonRecord, common: TargetCommon, context: string): LogTarget {
  const path = requireString(record.path, `${context}.path`);
  const rawPatterns = record.patterns;

  if (!Array.isArray(rawPatterns) || rawPatterns.length === 0) {
    throw new ConfigValidationError(`${context}.patterns must be a non-empty array of strings`);
  }
  if (rawPatterns.length > MAX_LOG_PATTERNS) {
    throw new ConfigValidationError(`${context}.patterns must contain at most ${MAX_LOG_PATTERNS} patterns`);
  }
  const patterns = rawPatterns.map((pattern, index) => {
    const parsed = requireString(pattern, `${context}.patterns[${index}]`);
    if (parsed.length > MAX_LOG_PATTERN_LENGTH) {
      throw new ConfigValidationError(
        `${context}.patterns[${index}] must be at most ${MAX_LOG_PATTERN_LENGTH} characters`
      );
    }
    return parsed;
  });

  return { ...common, type: "log", path, patterns };
}

function parseHostTarget(record: JsonRecord, common: TargetCommon, context: string): HostTarget {
  const metricsUrl = requireString(record.metricsUrl, `${context}.metricsUrl`);
  requireUrlString(metricsUrl, `${context}.metricsUrl`);

  const diskMountpoint = optionalString(record.diskMountpoint, `${context}.diskMountpoint`) ?? "/";

  const cpuThresholdPercent = optionalPercentage(record.cpuThresholdPercent, `${context}.cpuThresholdPercent`);
  const memoryThresholdPercent = optionalPercentage(record.memoryThresholdPercent, `${context}.memoryThresholdPercent`);
  const diskThresholdPercent = optionalPercentage(record.diskThresholdPercent, `${context}.diskThresholdPercent`);

  if (
    common.enabled &&
    cpuThresholdPercent === undefined &&
    memoryThresholdPercent === undefined &&
    diskThresholdPercent === undefined
  ) {
    throw new ConfigValidationError(
      `${context} must define at least one of "cpuThresholdPercent", "memoryThresholdPercent", or "diskThresholdPercent" when enabled`
    );
  }

  return {
    ...common,
    type: "host",
    metricsUrl,
    diskMountpoint,
    cpuThresholdPercent,
    memoryThresholdPercent,
    diskThresholdPercent,
  };
}

function requireHttpsUrlString(value: string, context: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigValidationError(`${context} must be a valid URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new ConfigValidationError(`${context} must use the https:// protocol`);
  }
  return value;
}

function parseSslTarget(record: JsonRecord, common: TargetCommon, context: string): SslTarget {
  const url = optionalString(record.url, `${context}.url`);
  const urlEnv = optionalString(record.urlEnv, `${context}.urlEnv`);

  if (!url && !urlEnv) {
    throw new ConfigValidationError(`${context} must define either "url" or "urlEnv"`);
  }
  if (url && urlEnv) {
    throw new ConfigValidationError(`${context} must not define both "url" and "urlEnv"`);
  }
  if (url) {
    requireHttpsUrlString(url, `${context}.url`);
  }

  const warnDaysBeforeExpiry = resolvePositiveIntegerWithDefault(
    record.warnDaysBeforeExpiry,
    14,
    `${context}.warnDaysBeforeExpiry`
  );
  if (warnDaysBeforeExpiry > 365) {
    throw new ConfigValidationError(`${context}.warnDaysBeforeExpiry must be less than or equal to 365`);
  }

  return { ...common, type: "ssl", url, urlEnv, warnDaysBeforeExpiry };
}

function parseTarget(raw: unknown, defaults: TargetDefaults, index: number): Target {
  const context = `targets[${index}]`;
  const record = asRecord(raw, context);
  const type = requireString(record.type, `${context}.type`);
  const defaultPublic = (type === "http" || type === "ssl") && record.urlEnv === undefined;
  const common = parseTargetCommon(record, defaults, defaultPublic, context);

  switch (type) {
    case "http":
      return parseHttpTarget(record, common, context);
    case "log":
      return parseLogTarget(record, common, context);
    case "host":
      return parseHostTarget(record, common, context);
    case "ssl":
      return parseSslTarget(record, common, context);
    default:
      throw new ConfigValidationError(`${context}.type must be one of "http", "log", "host", "ssl", got "${type}"`);
  }
}

function assertUniqueTargetIds(targets: Target[]): void {
  const seenIds = new Set<string>();
  for (const target of targets) {
    if (seenIds.has(target.id)) {
      throw new ConfigValidationError(`duplicate target id "${target.id}"`);
    }
    seenIds.add(target.id);
  }
}

export function parseMonitoraConfig(raw: unknown): MonitoraConfig {
  const record = asRecord(raw, "config");
  const version = requirePositiveInteger(record.version, "config.version");
  if (version !== 1) {
    throw new ConfigValidationError(`config.version must be 1, got ${version}`);
  }
  const defaults = parseTargetDefaults(record.defaults);

  if (!Array.isArray(record.targets)) {
    throw new ConfigValidationError("config.targets must be an array");
  }

  const targets = record.targets.map((target, index) => parseTarget(target, defaults, index));
  assertUniqueTargetIds(targets);

  return { version, defaults, targets };
}
