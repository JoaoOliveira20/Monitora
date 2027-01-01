import { DEFAULT_HISTORY_RETENTION_DAYS, type PersistenceRepository } from "../storage/repository.js";

export interface AlertPreferences {
  defaultIntegrationId: string | null;
  muteCheckErrors: boolean;
  defaultSslWarnDays: number;
  permanentFailureCooldownMinutes: number;
}

export interface RuntimeSettings {
  monitorName: string;
  historyRetentionDays: number;
  publicStatusEnabled: boolean;
  publicStatusTitle: string;
  alertPreferences: AlertPreferences;
}

export interface RuntimeSettingsPatch {
  monitorName?: string;
  historyRetentionDays?: number;
  publicStatusEnabled?: boolean;
  publicStatusTitle?: string;
  alertPreferences?: Partial<AlertPreferences>;
}

export class RuntimeSettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeSettingsValidationError";
  }
}

const SETTING_KEY_MONITOR_NAME = "monitorName";
const SETTING_KEY_RETENTION_DAYS = "historyRetentionDays";
const SETTING_KEY_PUBLIC_STATUS_ENABLED = "publicStatusEnabled";
const SETTING_KEY_PUBLIC_STATUS_TITLE = "publicStatusTitle";
const SETTING_KEY_ALERT_PREFERENCES = "alertPreferences";

const DEFAULT_MONITOR_NAME = "Monitora";
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 3650;
const MIN_SSL_WARN_DAYS = 1;
const MAX_SSL_WARN_DAYS = 365;
const MIN_PERMANENT_COOLDOWN_MINUTES = 1;
const MAX_PERMANENT_COOLDOWN_MINUTES = 10_080;
const MAX_MONITOR_NAME_LENGTH = 80;
const MAX_PUBLIC_TITLE_LENGTH = 100;

const DEFAULT_ALERT_PREFERENCES: AlertPreferences = {
  defaultIntegrationId: null,
  muteCheckErrors: false,
  defaultSslWarnDays: 14,
  permanentFailureCooldownMinutes: 30,
};

function resolveEnvMonitorName(env: NodeJS.ProcessEnv): string {
  const raw = env.MONITOR_NAME?.trim();
  if (raw && raw.length > 0 && raw.length <= MAX_MONITOR_NAME_LENGTH) {
    return raw;
  }
  return DEFAULT_MONITOR_NAME;
}

function resolveEnvRetentionDays(env: NodeJS.ProcessEnv): number {
  const raw = env.MONITORA_HISTORY_RETENTION_DAYS?.trim();
  if (!raw) {
    return DEFAULT_HISTORY_RETENTION_DAYS;
  }
  if (/^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= MIN_RETENTION_DAYS && parsed <= MAX_RETENTION_DAYS) {
      return parsed;
    }
  }
  return DEFAULT_HISTORY_RETENTION_DAYS;
}

function parseStoredAlertPreferences(raw: unknown): AlertPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_ALERT_PREFERENCES };
  }
  const record = raw as Record<string, unknown>;
  const defaultIntegrationId =
    typeof record.defaultIntegrationId === "string" && record.defaultIntegrationId.trim().length > 0
      ? record.defaultIntegrationId.trim()
      : null;
  const muteCheckErrors =
    typeof record.muteCheckErrors === "boolean"
      ? record.muteCheckErrors
      : DEFAULT_ALERT_PREFERENCES.muteCheckErrors;
  const defaultSslWarnDays =
    typeof record.defaultSslWarnDays === "number" &&
    Number.isInteger(record.defaultSslWarnDays) &&
    record.defaultSslWarnDays >= MIN_SSL_WARN_DAYS &&
    record.defaultSslWarnDays <= MAX_SSL_WARN_DAYS
      ? record.defaultSslWarnDays
      : DEFAULT_ALERT_PREFERENCES.defaultSslWarnDays;
  const permanentFailureCooldownMinutes =
    typeof record.permanentFailureCooldownMinutes === "number" &&
    Number.isInteger(record.permanentFailureCooldownMinutes) &&
    record.permanentFailureCooldownMinutes >= MIN_PERMANENT_COOLDOWN_MINUTES &&
    record.permanentFailureCooldownMinutes <= MAX_PERMANENT_COOLDOWN_MINUTES
      ? record.permanentFailureCooldownMinutes
      : DEFAULT_ALERT_PREFERENCES.permanentFailureCooldownMinutes;

  return {
    defaultIntegrationId,
    muteCheckErrors,
    defaultSslWarnDays,
    permanentFailureCooldownMinutes,
  };
}

export class RuntimeSettingsStore {
  private settings: RuntimeSettings;
  private readonly fallbackMonitorName: string;
  private readonly fallbackRetentionDays: number;

  constructor(
    private readonly repository: PersistenceRepository,
    env: NodeJS.ProcessEnv = process.env
  ) {
    this.fallbackMonitorName = resolveEnvMonitorName(env);
    this.fallbackRetentionDays = resolveEnvRetentionDays(env);
    this.settings = this.loadFromRepository();
  }

  reload(): RuntimeSettings {
    this.settings = this.loadFromRepository();
    return this.getSettings();
  }

  getSettings(): RuntimeSettings {
    return {
      ...this.settings,
      alertPreferences: { ...this.settings.alertPreferences },
    };
  }

  getMonitorName(): string {
    return this.settings.monitorName;
  }

  getHistoryRetentionDays(): number {
    return this.settings.historyRetentionDays;
  }

  isPublicStatusEnabled(): boolean {
    return this.settings.publicStatusEnabled;
  }

  getPublicStatusTitle(): string {
    return this.settings.publicStatusTitle;
  }

  getAlertPreferences(): AlertPreferences {
    return { ...this.settings.alertPreferences };
  }

  updateSettings(patch: RuntimeSettingsPatch, now: Date = new Date()): RuntimeSettings {
    const next: RuntimeSettings = this.getSettings();

    if (patch.monitorName !== undefined) {
      if (typeof patch.monitorName !== "string") {
        throw new RuntimeSettingsValidationError("monitorName must be a string");
      }
      const trimmed = patch.monitorName.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_MONITOR_NAME_LENGTH) {
        throw new RuntimeSettingsValidationError(
          `monitorName must be between 1 and ${MAX_MONITOR_NAME_LENGTH} characters`
        );
      }
      next.monitorName = trimmed;
      this.repository.saveAppSetting(SETTING_KEY_MONITOR_NAME, trimmed, now);
    }

    if (patch.historyRetentionDays !== undefined) {
      if (
        typeof patch.historyRetentionDays !== "number" ||
        !Number.isInteger(patch.historyRetentionDays) ||
        patch.historyRetentionDays < MIN_RETENTION_DAYS ||
        patch.historyRetentionDays > MAX_RETENTION_DAYS
      ) {
        throw new RuntimeSettingsValidationError(
          `historyRetentionDays must be an integer between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}`
        );
      }
      next.historyRetentionDays = patch.historyRetentionDays;
      this.repository.saveAppSetting(SETTING_KEY_RETENTION_DAYS, patch.historyRetentionDays, now);
    }

    if (patch.publicStatusEnabled !== undefined) {
      if (typeof patch.publicStatusEnabled !== "boolean") {
        throw new RuntimeSettingsValidationError("publicStatusEnabled must be a boolean");
      }
      next.publicStatusEnabled = patch.publicStatusEnabled;
      this.repository.saveAppSetting(SETTING_KEY_PUBLIC_STATUS_ENABLED, patch.publicStatusEnabled, now);
    }

    if (patch.publicStatusTitle !== undefined) {
      if (typeof patch.publicStatusTitle !== "string") {
        throw new RuntimeSettingsValidationError("publicStatusTitle must be a string");
      }
      const trimmed = patch.publicStatusTitle.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_PUBLIC_TITLE_LENGTH) {
        throw new RuntimeSettingsValidationError(
          `publicStatusTitle must be between 1 and ${MAX_PUBLIC_TITLE_LENGTH} characters`
        );
      }
      next.publicStatusTitle = trimmed;
      this.repository.saveAppSetting(SETTING_KEY_PUBLIC_STATUS_TITLE, trimmed, now);
    }

    if (patch.alertPreferences !== undefined) {
      const merged = { ...next.alertPreferences };

      if (patch.alertPreferences.defaultIntegrationId !== undefined) {
        const candidate = patch.alertPreferences.defaultIntegrationId;
        if (candidate !== null && (typeof candidate !== "string" || candidate.trim().length === 0)) {
          throw new RuntimeSettingsValidationError("alertPreferences.defaultIntegrationId must be a string or null");
        }
        merged.defaultIntegrationId = candidate === null ? null : candidate.trim();
      }

      if (patch.alertPreferences.muteCheckErrors !== undefined) {
        if (typeof patch.alertPreferences.muteCheckErrors !== "boolean") {
          throw new RuntimeSettingsValidationError("alertPreferences.muteCheckErrors must be a boolean");
        }
        merged.muteCheckErrors = patch.alertPreferences.muteCheckErrors;
      }

      if (patch.alertPreferences.defaultSslWarnDays !== undefined) {
        const value = patch.alertPreferences.defaultSslWarnDays;
        if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < MIN_SSL_WARN_DAYS ||
          value > MAX_SSL_WARN_DAYS
        ) {
          throw new RuntimeSettingsValidationError(
            `alertPreferences.defaultSslWarnDays must be an integer between ${MIN_SSL_WARN_DAYS} and ${MAX_SSL_WARN_DAYS}`
          );
        }
        merged.defaultSslWarnDays = value;
      }

      if (patch.alertPreferences.permanentFailureCooldownMinutes !== undefined) {
        const value = patch.alertPreferences.permanentFailureCooldownMinutes;
        if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < MIN_PERMANENT_COOLDOWN_MINUTES ||
          value > MAX_PERMANENT_COOLDOWN_MINUTES
        ) {
          throw new RuntimeSettingsValidationError(
            `alertPreferences.permanentFailureCooldownMinutes must be an integer between ${MIN_PERMANENT_COOLDOWN_MINUTES} and ${MAX_PERMANENT_COOLDOWN_MINUTES}`
          );
        }
        merged.permanentFailureCooldownMinutes = value;
      }

      next.alertPreferences = merged;
      this.repository.saveAppSetting(SETTING_KEY_ALERT_PREFERENCES, merged, now);
    }

    this.settings = next;
    return this.getSettings();
  }

  private loadFromRepository(): RuntimeSettings {
    const stored = this.repository.getAllAppSettings();

    const rawMonitorName = stored[SETTING_KEY_MONITOR_NAME];
    const monitorName =
      typeof rawMonitorName === "string" &&
      rawMonitorName.trim().length > 0 &&
      rawMonitorName.trim().length <= MAX_MONITOR_NAME_LENGTH
        ? rawMonitorName.trim()
        : this.fallbackMonitorName;

    const rawRetention = stored[SETTING_KEY_RETENTION_DAYS];
    const historyRetentionDays =
      typeof rawRetention === "number" &&
      Number.isInteger(rawRetention) &&
      rawRetention >= MIN_RETENTION_DAYS &&
      rawRetention <= MAX_RETENTION_DAYS
        ? rawRetention
        : this.fallbackRetentionDays;

    const rawPublicEnabled = stored[SETTING_KEY_PUBLIC_STATUS_ENABLED];
    const publicStatusEnabled = typeof rawPublicEnabled === "boolean" ? rawPublicEnabled : true;

    const rawPublicTitle = stored[SETTING_KEY_PUBLIC_STATUS_TITLE];
    const publicStatusTitle =
      typeof rawPublicTitle === "string" &&
      rawPublicTitle.trim().length > 0 &&
      rawPublicTitle.trim().length <= MAX_PUBLIC_TITLE_LENGTH
        ? rawPublicTitle.trim()
        : monitorName;

    const alertPreferences = parseStoredAlertPreferences(stored[SETTING_KEY_ALERT_PREFERENCES]);

    return {
      monitorName,
      historyRetentionDays,
      publicStatusEnabled,
      publicStatusTitle,
      alertPreferences,
    };
  }
}
