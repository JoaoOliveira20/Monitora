export interface NotifierResult {
  success: boolean;
  error?: string;
  permanent?: boolean;
  retryAfterMs?: number;
}

export function redactSensitiveText(text: string): string {
  return text
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]")
    .replace(/https?:\/\/discord(?:app)?\.com\/api\/webhooks\/[^\s"'<>]+/gi, "https://discord.com/api/webhooks/[REDACTED]")
    .replace(/(\bBearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, "$1[REDACTED]")
    .replace(/(\bBasic\s+)[A-Za-z0-9+/]+=*/gi, "$1[REDACTED]")
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:)[^@\s/]+@/g, "$1[REDACTED]@")
    .replace(/(\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*)([^\s&;,"']+)/gi, "$1[REDACTED]");
}
