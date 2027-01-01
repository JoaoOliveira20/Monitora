import { performance } from "node:perf_hooks";

import type { Target } from "../config/schema.js";
import { describeFetchFailure } from "../monitoring/network-errors.js";
import { validateTelegramCredentials } from "../security/ssrf.js";
import type { AlertEvent } from "../types/index.js";
import { formatDuration } from "../utils/format.js";
import { redactSensitiveText, type NotifierResult } from "./types.js";

const TELEGRAM_API_BASE_URL = "https://api.telegram.org";
const TELEGRAM_TIMEOUT_MS = 10_000;
const MAX_FIELD_LENGTH = 800;
const MAX_TELEGRAM_MESSAGE_LENGTH = 4096;
const MAX_RETRY_AFTER_MS = 60_000;
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 405]);
const VALID_BOT_TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]{20,}$/;
const VALID_CHAT_ID_PATTERN = /^(?:-?\d+|@[A-Za-z0-9_]{5,})$/;

export interface TelegramCredentials {
  botToken: string;
  chatId: string;
}

export interface TelegramSendOptions {
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  credentialsOverride?: TelegramCredentials;
}

export interface TelegramTestResult {
  success: boolean;
  durationMs: number;
  error: string | null;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function safeField(text: string, maxLength: number = MAX_FIELD_LENGTH): string {
  const truncated = text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
  return escapeHtml(truncated);
}

function enforceTelegramLengthLimit(html: string): string {
  if (html.length <= MAX_TELEGRAM_MESSAGE_LENGTH) {
    return html;
  }
  const plainFallback = html.replace(/<\/?(?:b|code)>/g, "");
  return `${plainFallback.slice(0, MAX_TELEGRAM_MESSAGE_LENGTH - 1)}…`;
}

export function formatTelegramMessage(event: AlertEvent): string {
  return enforceTelegramLengthLimit(buildTelegramHtml(event));
}

function buildTelegramHtml(event: AlertEvent): string {
  const safeName = safeField(event.targetName, 200);
  const timeStr = event.occurredAt.toISOString().replace("T", " ").slice(0, 19) + " UTC";

  switch (event.type) {
    case "DOWN": {
      const lines = [
        `🔴 <b>Service DOWN</b>`,
        `<b>Service:</b> ${safeName}`,
        `<b>Failures:</b> ${event.metadata.consecutiveFailures}`,
        `<b>Detected at:</b> ${timeStr}`,
      ];
      if (event.metadata.lastError) {
        lines.push(`<b>Error:</b> ${safeField(event.metadata.lastError)}`);
      }
      return lines.join("\n");
    }
    case "RECOVERED": {
      const downtime =
        event.metadata.downtimeMs !== undefined ? formatDuration(event.metadata.downtimeMs) : "unknown";
      return [
        `🟢 <b>Service RECOVERED</b>`,
        `<b>Service:</b> ${safeName}`,
        `<b>Downtime:</b> ${safeField(downtime, 64)}`,
        `<b>Recovered at:</b> ${timeStr}`,
      ].join("\n");
    }
    case "LOG_MATCH": {
      const title = event.metadata.isCooldownSummary
        ? `🟠 <b>Log Pattern Summary (Cooldown)</b>`
        : `🟠 <b>Log Pattern Matched</b>`;
      const lines = [
        title,
        `<b>Service:</b> ${safeName}`,
        `<b>Matches:</b> ${event.metadata.matchCount}`,
        `<b>Detected at:</b> ${timeStr}`,
      ];
      if (event.metadata.isCooldownSummary && event.metadata.patternCounts) {
        const patternsText = Object.entries(event.metadata.patternCounts)
          .map(([pattern, count]) => `${pattern}: ${count}`)
          .join(", ");
        if (patternsText.length > 0) {
          lines.push(`<b>Patterns:</b> ${safeField(patternsText, 500)}`);
        }
      } else if (event.metadata.matchedPattern) {
        lines.push(`<b>Pattern:</b> ${safeField(event.metadata.matchedPattern, 200)}`);
      }
      if (event.metadata.matchedLine) {
        lines.push(`<b>Line:</b> <code>${safeField(event.metadata.matchedLine, 600)}</code>`);
      }
      return lines.join("\n");
    }
    case "HOST_THRESHOLD": {
      const fmt = (value: number | undefined): string => (value !== undefined ? `${value.toFixed(1)}%` : "unknown");
      return [
        `🟠 <b>Host threshold exceeded</b>`,
        `<b>Service:</b> ${safeName}`,
        `<b>CPU:</b> ${fmt(event.metadata.cpuPercent)} | <b>RAM:</b> ${fmt(event.metadata.memoryPercent)} | <b>Disk:</b> ${fmt(event.metadata.diskPercent)}`,
        `<b>Detected at:</b> ${timeStr}`,
      ].join("\n");
    }
    case "CHECK_ERROR":
      return [
        `⚠️ <b>Monitoring Check Failed</b>`,
        `<b>Service:</b> ${safeName}`,
        `<b>Error:</b> ${safeField(event.metadata.error)}`,
        `<b>Detected at:</b> ${timeStr}`,
      ].join("\n");
    case "CHECK_RECOVERED": {
      const duration =
        event.metadata.durationMs !== undefined ? formatDuration(event.metadata.durationMs) : "unknown";
      return [
        `🟢 <b>Monitoring Check Recovered</b>`,
        `<b>Service:</b> ${safeName}`,
        `<b>Duration:</b> ${safeField(duration, 64)}`,
        `<b>Recovered at:</b> ${timeStr}`,
      ].join("\n");
    }
    case "SSL_ALERT": {
      const header =
        event.metadata.condition === "expired"
          ? `🔴 <b>SSL Certificate Expired</b>`
          : event.metadata.condition === "invalid"
            ? `🔴 <b>SSL Certificate Invalid</b>`
            : `🟠 <b>SSL Certificate Expiring Soon</b>`;
      const lines = [
        header,
        `<b>Service:</b> ${safeName}`,
        `<b>Condition:</b> ${safeField(event.metadata.condition, 64)}`,
        `<b>Detected at:</b> ${timeStr}`,
      ];
      if (event.metadata.validTo) {
        lines.push(`<b>Expires at:</b> ${safeField(event.metadata.validTo.slice(0, 10), 32)}`);
      }
      if (event.metadata.daysRemaining !== undefined) {
        lines.push(`<b>Days remaining:</b> ${event.metadata.daysRemaining}`);
      }
      if (event.metadata.authorizationError) {
        lines.push(`<b>Detail:</b> ${safeField(event.metadata.authorizationError, 300)}`);
      }
      return lines.join("\n");
    }
    case "SSL_RECOVERED": {
      const lines = [
        `🟢 <b>SSL Certificate Renewed</b>`,
        `<b>Service:</b> ${safeName}`,
        `<b>Recovered at:</b> ${timeStr}`,
      ];
      if (event.metadata.validTo) {
        lines.push(`<b>Expires at:</b> ${safeField(event.metadata.validTo.slice(0, 10), 32)}`);
      }
      if (event.metadata.daysRemaining !== undefined) {
        lines.push(`<b>Days remaining:</b> ${event.metadata.daysRemaining}`);
      }
      return lines.join("\n");
    }
  }
}

async function postTelegramHtmlMessage(
  botToken: string,
  chatId: string,
  htmlText: string,
  options: TelegramSendOptions = {}
): Promise<NotifierResult> {
  const baseUrl = (options.apiBaseUrl ?? TELEGRAM_API_BASE_URL).replace(/\/+$/, "");
  const endpoint = `${baseUrl}/bot${botToken}/sendMessage`;
  const timeoutMs = options.timeoutMs ?? TELEGRAM_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? fetch;

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;

  try {
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      redirect: "manual",
      signal,
    });

    if (response.ok) {
      await response.body?.cancel();
      return { success: true };
    }

    let retryAfterMs: number | undefined;
    try {
      const bodyJson = (await response.json()) as { parameters?: { retry_after?: unknown } };
      const retryAfterSec = bodyJson?.parameters?.retry_after;
      if (typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
        retryAfterMs = Math.min(Math.ceil(retryAfterSec * 1000), MAX_RETRY_AFTER_MS);
      }
    } catch {
    }

    return {
      success: false,
      permanent: PERMANENT_HTTP_STATUSES.has(response.status),
      retryAfterMs,
      error: `Telegram API rejected the notification (status ${response.status})`,
    };
  } catch (error) {
    return {
      success: false,
      permanent: false,
      error: redactSensitiveText(`Telegram delivery failed: ${describeFetchFailure(error, timeoutMs)}`),
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

export async function sendAlertToTelegram(
  target: Target,
  event: AlertEvent,
  options: TelegramSendOptions = {}
): Promise<NotifierResult> {
  let botToken: string;
  let chatId: string;

  if (options.credentialsOverride) {
    botToken = options.credentialsOverride.botToken.trim();
    chatId = options.credentialsOverride.chatId.trim();
    const validation = validateTelegramCredentials(botToken, chatId);
    if (!validation.ok) {
      return {
        success: false,
        permanent: true,
        error: validation.error,
      };
    }
  } else {
    if (!target.telegramBotTokenEnv || !target.telegramChatIdEnv) {
      return {
        success: false,
        permanent: true,
        error: `target "${target.id}" does not configure Telegram notification variables`,
      };
    }

    const envBotToken = process.env[target.telegramBotTokenEnv];
    if (!envBotToken) {
      return {
        success: false,
        permanent: true,
        error: `target "${target.id}" references environment variable "${target.telegramBotTokenEnv}" in "telegramBotTokenEnv", but it is not set`,
      };
    }
    if (!VALID_BOT_TOKEN_PATTERN.test(envBotToken)) {
      return {
        success: false,
        permanent: true,
        error: `invalid Telegram bot token format configured in "${target.telegramBotTokenEnv}"`,
      };
    }

    const envChatId = process.env[target.telegramChatIdEnv];
    if (!envChatId) {
      return {
        success: false,
        permanent: true,
        error: `target "${target.id}" references environment variable "${target.telegramChatIdEnv}" in "telegramChatIdEnv", but it is not set`,
      };
    }
    if (!VALID_CHAT_ID_PATTERN.test(envChatId)) {
      return {
        success: false,
        permanent: true,
        error: `invalid Telegram chat ID format configured in "${target.telegramChatIdEnv}"`,
      };
    }

    botToken = envBotToken;
    chatId = envChatId;
  }

  return postTelegramHtmlMessage(botToken, chatId, formatTelegramMessage(event), options);
}

export async function sendTestTelegramMessage(
  botToken: string,
  chatId: string,
  monitorName: string,
  options: TelegramSendOptions = {}
): Promise<TelegramTestResult> {
  const startedAt = performance.now();
  const trimmedToken = botToken.trim();
  const trimmedChatId = chatId.trim();
  const validation = validateTelegramCredentials(trimmedToken, trimmedChatId);
  if (!validation.ok) {
    return {
      success: false,
      durationMs: Math.round(performance.now() - startedAt),
      error: validation.error,
    };
  }

  const timeStr = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  const htmlText = [
    `🔔 <b>Monitora — Test Notification</b>`,
    `<b>Monitor:</b> ${safeField(monitorName, 200)}`,
    `<b>Sent at:</b> ${timeStr}`,
  ].join("\n");

  const result = await postTelegramHtmlMessage(trimmedToken, trimmedChatId, htmlText, options);
  return {
    success: result.success,
    durationMs: Math.round(performance.now() - startedAt),
    error: result.success ? null : redactSensitiveText(result.error ?? "failed to deliver Telegram test notification"),
  };
}
