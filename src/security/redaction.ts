const MIN_REGISTERED_SECRET_LENGTH = 12;
const runtimeSecrets = new Set<string>();

export function registerRuntimeSecret(secret: string): void {
  if (typeof secret !== "string") {
    return;
  }
  const trimmed = secret.trim();
  if (trimmed.length < MIN_REGISTERED_SECRET_LENGTH) {
    return;
  }
  runtimeSecrets.add(trimmed);
}

export function unregisterRuntimeSecret(secret: string): void {
  if (typeof secret !== "string") {
    return;
  }
  const trimmed = secret.trim();
  if (trimmed.length > 0) {
    runtimeSecrets.delete(trimmed);
  }
}

export function clearRuntimeSecrets(): void {
  runtimeSecrets.clear();
}

function scrubRegisteredSecrets(input: string): string {
  if (runtimeSecrets.size === 0) {
    return input;
  }
  let output = input;
  const sorted = [...runtimeSecrets].sort((left, right) => right.length - left.length);
  for (const secret of sorted) {
    if (output.includes(secret)) {
      output = output.split(secret).join("[REDACTED]");
    }
  }
  return output;
}

const DISCORD_WEBHOOK_REGEX =
  /https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/[^\s"'<>]+/gi;
const TELEGRAM_API_URL_REGEX = /https?:\/\/api\.telegram\.org\/bot\d+:[A-Za-z0-9_-]+/gi;
const TELEGRAM_BOT_PREFIX_REGEX = /\bbot\d+:[A-Za-z0-9_-]+/g;
const RAW_TELEGRAM_TOKEN_REGEX = /\b\d{5,15}:[A-Za-z0-9_-]{20,100}\b/g;
const DISCORD_BOT_TOKEN_REGEX = /\b[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,}\b/g;
const AUTH_SCHEME_REGEX = /(\b(?:Bearer|Basic|Token)\s+)[A-Za-z0-9\-._~+/]+=*/gi;
const HEADER_LINE_SECRET_REGEX =
  /((?:^|[\r\n])\s*(?:Authorization|Cookie|Set-Cookie|X-Monitora-Token|X-Monitora-CSRF)\s*:\s*)([^\r\n]+)/gim;
const INLINE_MONITORA_HEADER_REGEX =
  /(\b(?:X-Monitora-Token|X-Monitora-CSRF)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,"'}\]]+)/gi;
const SESSION_COOKIE_REGEX = /(\bmonitora_admin_session=)([^;\s"',}]+)/gi;
const URL_USERINFO_REGEX = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:)[^@\s/]+@/g;
const SECRET_FIELD_NAMES =
  "password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|webhook[_-]?url|bot[_-]?token|session[_-]?id|csrf[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|admin[_-]?token|x-monitora-token|x-monitora-csrf|cookie|set-cookie|authorization";
const QUOTED_SECRET_FIELD_REGEX = new RegExp(
  `(["']?(?:${SECRET_FIELD_NAMES})["']?\\s*[:=]\\s*)(["'])(?:\\\\.|(?!\\2).)*\\2`,
  "gi"
);
const UNQUOTED_SECRET_FIELD_REGEX = new RegExp(
  `(\\b(?:${SECRET_FIELD_NAMES})\\s*[:=]\\s*)([^\\s&;,"'}\\]]+)`,
  "gi"
);

export function redactSensitiveText(input: string): string {
  if (input.length === 0) {
    return input;
  }

  let output = scrubRegisteredSecrets(input);
  output = output
    .replace(DISCORD_WEBHOOK_REGEX, "https://discord.com/api/webhooks/[REDACTED]")
    .replace(TELEGRAM_API_URL_REGEX, "https://api.telegram.org/bot[REDACTED]")
    .replace(TELEGRAM_BOT_PREFIX_REGEX, "bot[REDACTED]")
    .replace(RAW_TELEGRAM_TOKEN_REGEX, "[REDACTED]")
    .replace(DISCORD_BOT_TOKEN_REGEX, "[REDACTED]")
    .replace(HEADER_LINE_SECRET_REGEX, "$1[REDACTED]")
    .replace(INLINE_MONITORA_HEADER_REGEX, "$1[REDACTED]")
    .replace(SESSION_COOKIE_REGEX, "$1[REDACTED]")
    .replace(AUTH_SCHEME_REGEX, "$1[REDACTED]")
    .replace(URL_USERINFO_REGEX, "$1[REDACTED]@")
    .replace(QUOTED_SECRET_FIELD_REGEX, "$1$2[REDACTED]$2")
    .replace(UNQUOTED_SECRET_FIELD_REGEX, "$1[REDACTED]");

  return output;
}
