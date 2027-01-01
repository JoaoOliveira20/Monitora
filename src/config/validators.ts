const TARGET_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DISCORD_WEBHOOK_ENV_REGEX = /^DISCORD_WEBHOOK(?:_[A-Z0-9]+)*$/;
const TELEGRAM_TOKEN_ENV_REGEX = /^TELEGRAM_BOT_TOKEN(?:_[A-Z0-9]+)*$/;
const TELEGRAM_CHAT_ID_ENV_REGEX = /^TELEGRAM_CHAT_ID(?:_[A-Z0-9]+)*$/;
const URL_ENV_REGEX = /^[A-Z][A-Z0-9_]{1,60}_URL$/;
const FORBIDDEN_URL_ENV_PREFIXES = [
  "DISCORD_WEBHOOK",
  "DATABASE_",
  "POSTGRES_",
  "REDIS_",
  "MONGO_",
  "MONITORA_ADMIN_",
  "MONITORA_SECRET_",
];
const MAX_ENV_NAME_LENGTH = 64;

export function isValidTargetSlug(value: string): boolean {
  return TARGET_SLUG_REGEX.test(value);
}

export function isValidEnvRefForWebhook(envName: string): boolean {
  return envName.length <= MAX_ENV_NAME_LENGTH && DISCORD_WEBHOOK_ENV_REGEX.test(envName);
}

export function isValidEnvRefForTelegramToken(envName: string): boolean {
  return envName.length <= MAX_ENV_NAME_LENGTH && TELEGRAM_TOKEN_ENV_REGEX.test(envName);
}

export function isValidEnvRefForTelegramChatId(envName: string): boolean {
  return envName.length <= MAX_ENV_NAME_LENGTH && TELEGRAM_CHAT_ID_ENV_REGEX.test(envName);
}

export function isValidEnvRefForUrl(envName: string): boolean {
  if (envName.length > MAX_ENV_NAME_LENGTH || !URL_ENV_REGEX.test(envName)) {
    return false;
  }
  return !FORBIDDEN_URL_ENV_PREFIXES.some((prefix) => envName.startsWith(prefix));
}

export function maskDiscordWebhookUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const match = /^\/api(?:\/v\d+)?\/webhooks\/(\d{17,20})\/([A-Za-z0-9_-]{30,120})$/.exec(parsed.pathname);
    if (!match) {
      return `${parsed.origin}/api/webhooks/••••`;
    }
    const webhookId = match[1];
    const idHint = webhookId.length > 8 ? `${webhookId.slice(0, 4)}…${webhookId.slice(-4)}` : webhookId;
    return `${parsed.origin}/api/webhooks/${idHint}/••••`;
  } catch {
    return "https://discord.com/api/webhooks/••••";
  }
}

export function maskSecretHint(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length < 8) {
    return "••••";
  }
  return `••••${trimmed.slice(-4)}`;
}

export function maskChatIdHint(chatId: string): string {
  const trimmed = chatId.trim();
  if (trimmed.startsWith("@")) {
    if (trimmed.length <= 5) {
      return "@••••";
    }
    return `${trimmed.slice(0, 3)}••••${trimmed.slice(-2)}`;
  }
  if (trimmed.length <= 4) {
    return "••••";
  }
  const prefix = trimmed.startsWith("-100") ? "-100" : trimmed.startsWith("-") ? "-" : "";
  return `${prefix}••••${trimmed.slice(-4)}`;
}
