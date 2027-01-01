import { watch, type FSWatcher } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { loadTargetsConfig } from "./loader.js";
import type { MonitoraConfig } from "./schema.js";

export interface ConfigReloadResult {
  reloaded: boolean;
  config?: MonitoraConfig;
  error?: string;
}

export interface ConfigReloaderDiagnostics {
  status: "watching" | "unavailable";
  configPath: string;
  lastReloadAt: string | null;
  lastReloadError: string | null;
}

export interface ConfigReloaderOptions {
  configPath: string;
  initialConfig: MonitoraConfig;
  debounceMs?: number;
  getValidIntegrationIds?: () => ReadonlySet<string>;
  onReload: (config: MonitoraConfig) => void;
  onError?: (errorMessage: string) => void;
}

const DEFAULT_DEBOUNCE_MS = 300;

export class ConfigReloader {
  private readonly configPath: string;
  private readonly targetFileName: string;
  private readonly debounceMs: number;
  private currentConfig: MonitoraConfig;
  private lastSerialized: string;
  private lastReloadAt: Date | null = null;
  private lastReloadError: string | null = null;
  private watcher: FSWatcher | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(private readonly options: ConfigReloaderOptions) {
    this.configPath = resolve(options.configPath);
    this.targetFileName = basename(this.configPath);
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.currentConfig = options.initialConfig;
    this.lastSerialized = JSON.stringify(options.initialConfig);
  }

  getCurrentConfig(): MonitoraConfig {
    return this.currentConfig;
  }

  syncAppliedConfig(config: MonitoraConfig): void {
    this.currentConfig = config;
    this.lastSerialized = JSON.stringify(config);
    this.lastReloadAt = new Date();
    this.lastReloadError = null;
  }

  getDiagnostics(): ConfigReloaderDiagnostics {
    return {
      status: this.watcher && !this.stopped ? "watching" : "unavailable",
      configPath: this.configPath,
      lastReloadAt: this.lastReloadAt ? this.lastReloadAt.toISOString() : null,
      lastReloadError: this.lastReloadError,
    };
  }

  start(): void {
    if (this.watcher || this.stopped) {
      return;
    }

    const dir = dirname(this.configPath);
    this.watcher = watch(dir, (_eventType, filename) => {
      if (filename && filename.toString() !== this.targetFileName) {
        return;
      }
      this.scheduleReload();
    });

    this.watcher.on("error", (error) => {
      const message = `configuration watcher error: ${error instanceof Error ? error.message : String(error)}`;
      this.lastReloadError = message;
      this.options.onError?.(message);
    });
  }

  reloadNow(): ConfigReloadResult {
    if (this.stopped) {
      return { reloaded: false };
    }

    let nextConfig: MonitoraConfig;
    try {
      const validIntegrationIds = this.options.getValidIntegrationIds?.();
      nextConfig = loadTargetsConfig(
        this.configPath,
        validIntegrationIds ? { validIntegrationIds } : undefined
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.lastReloadError = errorMessage;
      this.options.onError?.(`configuration reload rejected, keeping previous config: ${errorMessage}`);
      return { reloaded: false, error: errorMessage };
    }

    const nextSerialized = JSON.stringify(nextConfig);
    if (nextSerialized === this.lastSerialized) {
      this.lastReloadError = null;
      return { reloaded: false, config: this.currentConfig };
    }

    try {
      this.options.onReload(nextConfig);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.lastReloadError = errorMessage;
      this.options.onError?.(`configuration apply failed, keeping previous config: ${errorMessage}`);
      return { reloaded: false, error: errorMessage };
    }

    this.currentConfig = nextConfig;
    this.lastSerialized = nextSerialized;
    this.lastReloadAt = new Date();
    this.lastReloadError = null;
    return { reloaded: true, config: nextConfig };
  }

  stop(): void {
    this.stopped = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = undefined;
    }
  }

  private scheduleReload(): void {
    if (this.stopped) {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.reloadNow();
    }, this.debounceMs);
  }
}
