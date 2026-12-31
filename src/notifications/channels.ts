import type { Target } from "../config/schema.js";
import { sendAlertToDiscord } from "../discord/notifier.js";
import type { AlertEvent } from "../types/index.js";
import { sendAlertToTelegram } from "./telegram.js";
import type { NotifierResult } from "./types.js";

export interface NotificationChannel {
  readonly name: string;
  isConfiguredFor(target: Target): boolean;
  send(target: Target, event: AlertEvent): Promise<NotifierResult>;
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
