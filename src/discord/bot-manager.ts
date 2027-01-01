import { REST, Routes, type Client } from "discord.js";

import type { MonitoringController } from "../commands/control.js";
import type { StatusPauseInfo } from "../commands/status.js";
import type { Target } from "../config/schema.js";
import type { AdminDiscordBotStatus, AdminDiscordBotTestResponse } from "../http/admin-types.js";
import type { IntegrationRegistry, SaveDiscordBotInput } from "../integrations/registry.js";
import type { StateStore } from "../monitoring/state-store.js";
import { redactSensitiveText } from "../security/redaction.js";
import type { SystemLogger } from "../utils/logger.js";
import { startDiscordBot, type DiscordBotOptions, type DiscordBotReadyInfo } from "./bot.js";

export interface DiscordBotTestProbeResult {
  botTag: string;
  guildCount: number;
}

export interface DiscordBotManagerOptions {
  integrationRegistry: IntegrationRegistry;
  getMonitorName: () => string;
  getTargets: () => Target[];
  stateStore: StateStore;
  controller?: MonitoringController;
  getPauseInfo?: () => StatusPauseInfo;
  logger?: SystemLogger;
  startBotFn?: (options: DiscordBotOptions) => Promise<Client>;
  testRestFn?: (token: string, clientId: string, guildId?: string) => Promise<DiscordBotTestProbeResult>;
}

interface DiscordUserResponse {
  username?: string;
  discriminator?: string;
}

async function defaultTestDiscordRest(
  token: string,
  _clientId: string,
  _guildId?: string
): Promise<DiscordBotTestProbeResult> {
  const rest = new REST().setToken(token);
  const user = (await rest.get(Routes.user("@me"))) as DiscordUserResponse;
  const guilds = (await rest.get(Routes.userGuilds())) as unknown[];
  const username = typeof user?.username === "string" && user.username.length > 0 ? user.username : "DiscordBot";
  const discriminator =
    typeof user?.discriminator === "string" && user.discriminator !== "0" ? `#${user.discriminator}` : "";
  return {
    botTag: `${username}${discriminator}`,
    guildCount: Array.isArray(guilds) ? guilds.length : 0,
  };
}

export class DiscordBotManager {
  private client: Client | null = null;
  private status: AdminDiscordBotStatus["status"] = "disconnected";
  private botTag: string | null = null;
  private guildCount = 0;
  private lastError: string | null = null;
  private lifecycleQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: DiscordBotManagerOptions) {}

  getStatus(): AdminDiscordBotStatus {
    const creds = this.options.integrationRegistry.getDiscordBotCredentials();
    const effectiveStatus: AdminDiscordBotStatus["status"] = !creds.enabled
      ? "disabled"
      : !creds.configured
        ? "disconnected"
        : this.status;

    return {
      enabled: creds.enabled,
      configured: creds.configured,
      connected: effectiveStatus === "connected" && this.client !== null,
      status: effectiveStatus,
      botTag: this.botTag,
      clientId: creds.clientId,
      guildId: creds.guildId,
      guildCount: this.guildCount,
      tokenHint: creds.tokenHint,
      source: creds.source,
      lastError: this.lastError,
    };
  }

  start(): Promise<AdminDiscordBotStatus> {
    return this.runSerialized(() => this.startInternal());
  }

  stop(): Promise<void> {
    return this.runSerialized(() => this.stopInternal());
  }

  reconfigure(input: SaveDiscordBotInput): Promise<AdminDiscordBotStatus> {
    return this.runSerialized(async () => {
      this.options.integrationRegistry.saveDiscordBotConfig(input);
      await this.stopInternal();
      return this.startInternal();
    });
  }

  reconnect(): Promise<AdminDiscordBotStatus> {
    return this.runSerialized(async () => {
      await this.stopInternal();
      return this.startInternal();
    });
  }

  async testConnection(): Promise<AdminDiscordBotTestResponse> {
    const creds = this.options.integrationRegistry.getDiscordBotCredentials();
    if (!creds.token || !creds.clientId) {
      return {
        success: false,
        botTag: null,
        guildCount: 0,
        error: "Discord bot token and clientId must be configured before testing",
      };
    }

    const probeFn = this.options.testRestFn ?? defaultTestDiscordRest;
    try {
      const result = await probeFn(creds.token, creds.clientId, creds.guildId ?? undefined);
      this.options.integrationRegistry.updateDiscordBotTestResult(true, null);
      this.options.logger?.info("discord-bot", `Discord bot test succeeded as ${result.botTag}`, {
        details: { guildCount: result.guildCount },
      });
      return {
        success: true,
        botTag: result.botTag,
        guildCount: result.guildCount,
        error: null,
      };
    } catch (error) {
      const safeError = redactSensitiveText(error instanceof Error ? error.message : String(error));
      this.options.integrationRegistry.updateDiscordBotTestResult(false, safeError);
      this.options.logger?.warn("discord-bot", `Discord bot test failed: ${safeError}`);
      return {
        success: false,
        botTag: null,
        guildCount: 0,
        error: safeError,
      };
    }
  }

  private runSerialized<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleQueue;
    let release!: () => void;
    this.lifecycleQueue = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });

    return previous
      .catch(() => {})
      .then(() => operation())
      .finally(() => release());
  }

  private async startInternal(): Promise<AdminDiscordBotStatus> {
    const creds = this.options.integrationRegistry.getDiscordBotCredentials();

    if (!creds.enabled) {
      await this.stopInternal();
      this.status = "disabled";
      this.lastError = null;
      return this.getStatus();
    }

    if (!creds.configured || !creds.token || !creds.clientId) {
      await this.stopInternal();
      this.status = "disconnected";
      this.lastError = null;
      return this.getStatus();
    }

    await this.stopInternal();
    this.status = "connecting";
    this.lastError = null;

    const startBot = this.options.startBotFn ?? startDiscordBot;
    try {
      const client = await startBot({
        token: creds.token,
        clientId: creds.clientId,
        guildId: creds.guildId ?? undefined,
        monitorName: this.options.getMonitorName(),
        getMonitorName: this.options.getMonitorName,
        getTargets: this.options.getTargets,
        stateStore: this.options.stateStore,
        controller: this.options.controller,
        getPauseInfo: this.options.getPauseInfo,
        onReady: (info: DiscordBotReadyInfo) => {
          this.status = "connected";
          this.botTag = info.botTag;
          this.guildCount = info.guilds.length;
          this.lastError = null;
          this.options.logger?.info("discord-bot", `Discord bot connected as ${info.botTag}`, {
            details: { guildCount: info.guilds.length },
          });
        },
        onClientError: (message: string) => {
          const safeMessage = redactSensitiveText(message);
          this.lastError = safeMessage;
          this.options.logger?.error("discord-bot", `Discord bot client error: ${safeMessage}`);
        },
      });

      this.client = client;
      if (this.status === "connecting" && client.user) {
        this.status = "connected";
        this.botTag = client.user.tag;
        this.guildCount = client.guilds?.cache?.size ?? 0;
      }
      return this.getStatus();
    } catch (error) {
      const safeError = redactSensitiveText(error instanceof Error ? error.message : String(error));
      this.client = null;
      this.status = "error";
      this.botTag = null;
      this.guildCount = 0;
      this.lastError = safeError;
      this.options.logger?.error("discord-bot", `Failed to start Discord bot: ${safeError}`);
      return this.getStatus();
    }
  }

  private async stopInternal(): Promise<void> {
    const activeClient = this.client;
    this.client = null;
    this.botTag = null;
    this.guildCount = 0;

    if (activeClient) {
      try {
        await activeClient.destroy();
      } catch {
      }
    }

    const creds = this.options.integrationRegistry.getDiscordBotCredentials();
    this.status = creds.enabled ? "disconnected" : "disabled";
  }
}
