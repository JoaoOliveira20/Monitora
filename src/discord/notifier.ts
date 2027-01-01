import { performance } from "node:perf_hooks";

import { Colors, EmbedBuilder, WebhookClient } from "discord.js";

import type { Target } from "../config/schema.js";
import { redactSensitiveText, type NotifierResult } from "../notifications/types.js";
import { validateDiscordWebhookUrl } from "../security/ssrf.js";
import type { AlertEvent } from "../types/index.js";
import { formatDuration } from "../utils/format.js";

export type { NotifierResult } from "../notifications/types.js";

export interface DiscordWebhookPayload {
  embeds: EmbedBuilder[];
  allowedMentions: { parse: [] };
}

export interface DiscordSendOptions {
  webhookUrlOverride?: string;
  sendMessage?: (webhookUrl: string, payload: DiscordWebhookPayload) => Promise<void>;
}

export interface WebhookTestResult {
  success: boolean;
  durationMs: number;
  error: string | null;
}

const MAX_EMBED_FIELD_LENGTH = 1024;
const MAX_RETRY_AFTER_MS = 60_000;
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 405, 422]);

function truncateField(value: string): string {
  if (value.length <= MAX_EMBED_FIELD_LENGTH) {
    return value;
  }
  return `${value.slice(0, MAX_EMBED_FIELD_LENGTH - 1)}…`;
}

function formatCodeBlockField(value: string): string {
  const neutralized = value.replace(/```/g, "``\u200b`");
  const maxInnerLength = MAX_EMBED_FIELD_LENGTH - 12;
  const trimmed =
    neutralized.length <= maxInnerLength ? neutralized : `${neutralized.slice(0, maxInnerLength - 1)}…`;
  return `\`\`\`text\n${trimmed}\n\`\`\``;
}

function resolveWebhookUrl(target: Target): string {
  if (!target.discordWebhookEnv) {
    throw new Error(`target "${target.id}" does not configure a Discord webhook`);
  }
  const value = process.env[target.discordWebhookEnv];
  if (!value) {
    throw new Error(
      `target "${target.id}" references environment variable "${target.discordWebhookEnv}" in "discordWebhookEnv", but it is not set`
    );
  }
  return value;
}

function formatTime(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}

function buildDownEmbed(event: Extract<AlertEvent, { type: "DOWN" }>): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle("🔴 Service DOWN")
    .setColor(Colors.Red)
    .addFields(
      { name: "Service", value: truncateField(event.targetName), inline: true },
      { name: "Failures", value: String(event.metadata.consecutiveFailures), inline: true },
      { name: "Detected at", value: formatTime(event.occurredAt), inline: true }
    );

  if (event.metadata.lastError) {
    embed.addFields({ name: "Error", value: truncateField(event.metadata.lastError) });
  }

  return embed;
}

function buildRecoveredEmbed(event: Extract<AlertEvent, { type: "RECOVERED" }>): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle("🟢 Service RECOVERED")
    .setColor(Colors.Green)
    .addFields(
      { name: "Service", value: truncateField(event.targetName), inline: true },
      {
        name: "Downtime",
        value: event.metadata.downtimeMs !== undefined ? formatDuration(event.metadata.downtimeMs) : "unknown",
        inline: true,
      },
      { name: "Recovered at", value: formatTime(event.occurredAt), inline: true }
    );
}

function buildLogMatchEmbed(event: Extract<AlertEvent, { type: "LOG_MATCH" }>): EmbedBuilder {
  const title = event.metadata.isCooldownSummary ? "🟠 Log Pattern Summary (Cooldown)" : "🟠 Log Pattern Matched";
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(Colors.Orange)
    .addFields(
      { name: "Service", value: truncateField(event.targetName), inline: true },
      { name: "Matches", value: String(event.metadata.matchCount), inline: true },
      { name: "Detected at", value: formatTime(event.occurredAt), inline: true }
    );

  if (event.metadata.isCooldownSummary && event.metadata.patternCounts) {
    const summaryText = Object.entries(event.metadata.patternCounts)
      .map(([pattern, count]) => `${pattern}: ${count}`)
      .join(", ");
    if (summaryText.length > 0) {
      embed.addFields({ name: "Patterns", value: truncateField(summaryText) });
    }
  } else if (event.metadata.matchedPattern) {
    embed.addFields({ name: "Pattern", value: truncateField(event.metadata.matchedPattern), inline: true });
  }

  if (event.metadata.matchedLine) {
    const label = event.metadata.isCooldownSummary ? "Sample line" : "Line";
    embed.addFields({ name: label, value: formatCodeBlockField(event.metadata.matchedLine) });
  }

  return embed;
}

function formatPercent(value: number | undefined): string {
  return value !== undefined ? `${value.toFixed(1)}%` : "unknown";
}

function buildHostThresholdEmbed(event: Extract<AlertEvent, { type: "HOST_THRESHOLD" }>): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle("🟠 Host threshold exceeded")
    .setColor(Colors.Orange)
    .addFields(
      { name: "Service", value: truncateField(event.targetName), inline: true },
      { name: "CPU", value: formatPercent(event.metadata.cpuPercent), inline: true },
      { name: "Memory", value: formatPercent(event.metadata.memoryPercent), inline: true },
      { name: "Disk", value: formatPercent(event.metadata.diskPercent), inline: true },
      { name: "Detected at", value: formatTime(event.occurredAt), inline: true }
    );
}

function buildCheckErrorEmbed(event: Extract<AlertEvent, { type: "CHECK_ERROR" }>): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle("⚠️ Monitoring Check Failed")
    .setColor(Colors.Yellow)
    .addFields(
      { name: "Service", value: truncateField(event.targetName), inline: true },
      { name: "Detected at", value: formatTime(event.occurredAt), inline: true },
      { name: "Error", value: truncateField(event.metadata.error) }
    );
}

function buildCheckRecoveredEmbed(event: Extract<AlertEvent, { type: "CHECK_RECOVERED" }>): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle("🟢 Monitoring Check Recovered")
    .setColor(Colors.Green)
    .addFields(
      { name: "Service", value: truncateField(event.targetName), inline: true },
      {
        name: "Duration",
        value: event.metadata.durationMs !== undefined ? formatDuration(event.metadata.durationMs) : "unknown",
        inline: true,
      },
      { name: "Recovered at", value: formatTime(event.occurredAt), inline: true }
    );
}

function buildSslAlertEmbed(event: Extract<AlertEvent, { type: "SSL_ALERT" }>): EmbedBuilder {
  const isCritical = event.metadata.condition === "expired" || event.metadata.condition === "invalid";
  const title =
    event.metadata.condition === "expired"
      ? "🔴 SSL Certificate Expired"
      : event.metadata.condition === "invalid"
        ? "🔴 SSL Certificate Invalid"
        : "🟠 SSL Certificate Expiring Soon";

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(isCritical ? Colors.Red : Colors.Orange)
    .addFields(
      { name: "Service", value: truncateField(event.targetName), inline: true },
      { name: "Condition", value: event.metadata.condition, inline: true },
      { name: "Detected at", value: formatTime(event.occurredAt), inline: true }
    );

  if (event.metadata.validTo) {
    embed.addFields({ name: "Expires at", value: event.metadata.validTo.slice(0, 10), inline: true });
  }
  if (event.metadata.daysRemaining !== undefined) {
    embed.addFields({ name: "Days remaining", value: String(event.metadata.daysRemaining), inline: true });
  }
  if (event.metadata.authorizationError) {
    embed.addFields({ name: "Detail", value: truncateField(event.metadata.authorizationError) });
  }

  return embed;
}

function buildSslRecoveredEmbed(event: Extract<AlertEvent, { type: "SSL_RECOVERED" }>): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle("🟢 SSL Certificate Renewed")
    .setColor(Colors.Green)
    .addFields(
      { name: "Service", value: truncateField(event.targetName), inline: true },
      { name: "Recovered at", value: formatTime(event.occurredAt), inline: true }
    );

  if (event.metadata.validTo) {
    embed.addFields({ name: "Expires at", value: event.metadata.validTo.slice(0, 10), inline: true });
  }
  if (event.metadata.daysRemaining !== undefined) {
    embed.addFields({ name: "Days remaining", value: String(event.metadata.daysRemaining), inline: true });
  }

  return embed;
}

function buildEmbed(event: AlertEvent): EmbedBuilder {
  switch (event.type) {
    case "DOWN":
      return buildDownEmbed(event);
    case "RECOVERED":
      return buildRecoveredEmbed(event);
    case "LOG_MATCH":
      return buildLogMatchEmbed(event);
    case "HOST_THRESHOLD":
      return buildHostThresholdEmbed(event);
    case "CHECK_ERROR":
      return buildCheckErrorEmbed(event);
    case "CHECK_RECOVERED":
      return buildCheckRecoveredEmbed(event);
    case "SSL_ALERT":
      return buildSslAlertEmbed(event);
    case "SSL_RECOVERED":
      return buildSslRecoveredEmbed(event);
  }
}

function extractRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }

  const record = error as {
    retryAfter?: unknown;
    timeToReset?: unknown;
    rawError?: { retry_after?: unknown };
  };

  if (typeof record.retryAfter === "number" && Number.isFinite(record.retryAfter) && record.retryAfter > 0) {
    return Math.min(record.retryAfter, MAX_RETRY_AFTER_MS);
  }

  if (typeof record.timeToReset === "number" && Number.isFinite(record.timeToReset) && record.timeToReset > 0) {
    return Math.min(record.timeToReset, MAX_RETRY_AFTER_MS);
  }

  const rawRetryAfter = record.rawError?.retry_after;
  if (typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0) {
    return Math.min(Math.ceil(rawRetryAfter * 1000), MAX_RETRY_AFTER_MS);
  }

  return undefined;
}

function classifyDeliveryFailure(error: unknown): NotifierResult {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    const code = "code" in error ? (error as { code?: unknown }).code : undefined;
    const numericStatus = typeof status === "number" ? status : undefined;
    const permanent = numericStatus !== undefined && PERMANENT_HTTP_STATUSES.has(numericStatus);
    const retryAfterMs = numericStatus === 429 ? extractRetryAfterMs(error) : undefined;

    return {
      success: false,
      permanent,
      retryAfterMs,
      error: `Discord API rejected the notification (status ${String(status)}${code !== undefined ? `, code ${String(code)}` : ""})`,
    };
  }

  const retryAfterMs = extractRetryAfterMs(error);
  if (retryAfterMs !== undefined) {
    return {
      success: false,
      permanent: false,
      retryAfterMs,
      error: "Discord API rate limited the notification",
    };
  }

  return {
    success: false,
    permanent: false,
    error: "failed to deliver Discord notification",
  };
}

export async function sendAlertToDiscord(
  target: Target,
  event: AlertEvent,
  options: DiscordSendOptions = {}
): Promise<NotifierResult> {
  let webhookUrl: string;
  if (options.webhookUrlOverride !== undefined) {
    webhookUrl = options.webhookUrlOverride;
  } else {
    try {
      webhookUrl = resolveWebhookUrl(target);
    } catch (error) {
      return {
        success: false,
        permanent: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const validation = validateDiscordWebhookUrl(webhookUrl);
  if (!validation.ok) {
    return {
      success: false,
      permanent: true,
      error:
        options.webhookUrlOverride !== undefined
          ? validation.error
          : `invalid Discord webhook URL configured in "${target.discordWebhookEnv}"`,
    };
  }

  const payload: DiscordWebhookPayload = {
    embeds: [buildEmbed(event)],
    allowedMentions: { parse: [] },
  };

  if (options.sendMessage) {
    try {
      await options.sendMessage(webhookUrl, payload);
      return { success: true };
    } catch (error) {
      return classifyDeliveryFailure(error);
    }
  }

  let client: WebhookClient;
  try {
    client = new WebhookClient({ url: webhookUrl }, { rest: { retries: 0 } });
  } catch {
    return {
      success: false,
      permanent: true,
      error:
        options.webhookUrlOverride !== undefined
          ? "invalid Discord webhook URL"
          : `invalid Discord webhook URL configured in "${target.discordWebhookEnv}"`,
    };
  }

  try {
    await client.send(payload);
    return { success: true };
  } catch (error) {
    return classifyDeliveryFailure(error);
  } finally {
    client.destroy();
  }
}

export async function sendTestDiscordWebhook(
  webhookUrl: string,
  monitorName: string,
  options: DiscordSendOptions = {}
): Promise<WebhookTestResult> {
  const startedAt = performance.now();
  const validation = validateDiscordWebhookUrl(webhookUrl);
  if (!validation.ok) {
    return {
      success: false,
      durationMs: Math.round(performance.now() - startedAt),
      error: validation.error,
    };
  }

  const now = new Date();
  const embed = new EmbedBuilder()
    .setTitle("🔔 Monitora — Test Notification")
    .setColor(Colors.Green)
    .setDescription("This is a test notification sent from the Monitora Web Panel.")
    .addFields(
      { name: "Monitor", value: truncateField(monitorName), inline: true },
      { name: "Sent at", value: formatTime(now), inline: true }
    );

  const payload: DiscordWebhookPayload = {
    embeds: [embed],
    allowedMentions: { parse: [] },
  };

  if (options.sendMessage) {
    try {
      await options.sendMessage(webhookUrl, payload);
      return {
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
        error: null,
      };
    } catch (error) {
      const classified = classifyDeliveryFailure(error);
      return {
        success: false,
        durationMs: Math.round(performance.now() - startedAt),
        error: redactSensitiveText(classified.error ?? "failed to deliver Discord test notification"),
      };
    }
  }

  let client: WebhookClient;
  try {
    client = new WebhookClient({ url: webhookUrl }, { rest: { retries: 0 } });
  } catch {
    return {
      success: false,
      durationMs: Math.round(performance.now() - startedAt),
      error: "invalid Discord webhook URL",
    };
  }

  try {
    await client.send(payload);
    return {
      success: true,
      durationMs: Math.round(performance.now() - startedAt),
      error: null,
    };
  } catch (error) {
    const classified = classifyDeliveryFailure(error);
    return {
      success: false,
      durationMs: Math.round(performance.now() - startedAt),
      error: redactSensitiveText(classified.error ?? "failed to deliver Discord test notification"),
    };
  } finally {
    client.destroy();
  }
}
