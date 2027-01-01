import type { Target } from "../config/schema.js";
import { sendAlertToDiscord } from "../discord/notifier.js";
import type { IntegrationRegistry } from "../integrations/registry.js";
import type { AlertEvent } from "../types/index.js";
import { sendAlertToTelegram } from "./telegram.js";
import type { NotifierResult } from "./types.js";

export interface NotificationChannel {
  readonly name: string;
  readonly integrationId?: string;
  isConfiguredFor(target: Target): boolean;
  send(target: Target, event: AlertEvent): Promise<NotifierResult>;
}

const DISCORD_INTEGRATION_PREFIX = "discord:";
const TELEGRAM_INTEGRATION_PREFIX = "telegram:";

function createDynamicDiscordChannel(
  integrationId: string,
  integrationRegistry: IntegrationRegistry
): NotificationChannel {
  return {
    name: `${DISCORD_INTEGRATION_PREFIX}${integrationId}`,
    integrationId,
    isConfiguredFor: (target) => Boolean(target.integrationIds?.includes(integrationId)),
    send: async (target, event) => {
      const webhookUrl = integrationRegistry.resolveDiscordWebhookUrl(integrationId);
      if (!webhookUrl) {
        return {
          success: false,
          permanent: true,
          error: `Discord integration "${integrationId}" is disabled, missing, or invalid`,
        };
      }
      return sendAlertToDiscord(target, event, { webhookUrlOverride: webhookUrl });
    },
  };
}

function createDynamicTelegramChannel(
  integrationId: string,
  integrationRegistry: IntegrationRegistry
): NotificationChannel {
  return {
    name: `${TELEGRAM_INTEGRATION_PREFIX}${integrationId}`,
    integrationId,
    isConfiguredFor: (target) => Boolean(target.integrationIds?.includes(integrationId)),
    send: async (target, event) => {
      const credentials = integrationRegistry.resolveTelegramCredentials(integrationId);
      if (!credentials) {
        return {
          success: false,
          permanent: true,
          error: `Telegram integration "${integrationId}" is disabled, missing, or invalid`,
        };
      }
      return sendAlertToTelegram(target, event, { credentialsOverride: credentials });
    },
  };
}

export function createDefaultNotificationChannels(): NotificationChannel[] {
  return [
    {
      name: "discord",
      isConfiguredFor: (target) => Boolean(target.discordWebhookEnv),
      send: (target, event) => sendAlertToDiscord(target, event),
    },
    {
      name: "telegram",
      isConfiguredFor: (target) => Boolean(target.telegramBotTokenEnv && target.telegramChatIdEnv),
      send: (target, event) => sendAlertToTelegram(target, event),
    },
  ];
}

export function createNotificationChannels(_integrationRegistry?: IntegrationRegistry): NotificationChannel[] {
  return createDefaultNotificationChannels();
}

export function resolveDynamicNotificationChannel(
  channelName: string,
  integrationRegistry?: IntegrationRegistry
): NotificationChannel | undefined {
  if (!integrationRegistry) {
    return undefined;
  }

  if (channelName.startsWith(DISCORD_INTEGRATION_PREFIX)) {
    const integrationId = channelName.slice(DISCORD_INTEGRATION_PREFIX.length);
    const meta = integrationRegistry.getChannelIntegrationMeta(integrationId);
    if (!meta || meta.type !== "discord_webhook" || !meta.enabled) {
      return undefined;
    }
    return createDynamicDiscordChannel(integrationId, integrationRegistry);
  }

  if (channelName.startsWith(TELEGRAM_INTEGRATION_PREFIX)) {
    const integrationId = channelName.slice(TELEGRAM_INTEGRATION_PREFIX.length);
    const meta = integrationRegistry.getChannelIntegrationMeta(integrationId);
    if (!meta || meta.type !== "telegram" || !meta.enabled) {
      return undefined;
    }
    return createDynamicTelegramChannel(integrationId, integrationRegistry);
  }

  return undefined;
}

export function resolveNotificationChannelsForTarget(
  target: Target,
  baseChannels: NotificationChannel[],
  integrationRegistry?: IntegrationRegistry
): NotificationChannel[] {
  const resolved: NotificationChannel[] = [];
  const seenNames = new Set<string>();

  for (const channel of baseChannels) {
    if (channel.isConfiguredFor(target) && !seenNames.has(channel.name)) {
      seenNames.add(channel.name);
      resolved.push(channel);
    }
  }

  if (integrationRegistry && target.integrationIds && target.integrationIds.length > 0) {
    for (const integrationId of target.integrationIds) {
      const meta = integrationRegistry.getChannelIntegrationMeta(integrationId);
      if (!meta || !meta.enabled) {
        continue;
      }

      const dynamicChannel =
        meta.type === "discord_webhook"
          ? createDynamicDiscordChannel(integrationId, integrationRegistry)
          : createDynamicTelegramChannel(integrationId, integrationRegistry);

      if (!seenNames.has(dynamicChannel.name)) {
        seenNames.add(dynamicChannel.name);
        resolved.push(dynamicChannel);
      }
    }
  }

  return resolved;
}
