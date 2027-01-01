import type {
  OperationalStatus,
  SslCondition,
  TargetType,
} from "../types/api.js";

const ptBrDateTime = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const ptBrShortDateTime = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

const ptBrTimeOnly = new Intl.DateTimeFormat("pt-BR", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const ptBrDateOnly = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

const ptBrRelative = new Intl.RelativeTimeFormat("pt-BR", {
  numeric: "auto",
});

function toDate(value: string | number | Date | null | undefined): Date | null {
  if (value === null || value === undefined) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDateTime(value: string | number | Date | null | undefined): string {
  const date = toDate(value);
  return date ? ptBrDateTime.format(date) : "—";
}

export function formatShortDateTime(value: string | number | Date | null | undefined): string {
  const date = toDate(value);
  return date ? ptBrShortDateTime.format(date) : "—";
}

export function formatTime(value: string | number | Date | null | undefined): string {
  const date = toDate(value);
  return date ? ptBrTimeOnly.format(date) : "—";
}

export function formatDate(value: string | number | Date | null | undefined): string {
  const date = toDate(value);
  return date ? ptBrDateOnly.format(date) : "—";
}

export function formatRelativeTime(value: string | number | Date | null | undefined, nowMs: number = Date.now()): string {
  const date = toDate(value);
  if (!date) {
    return "—";
  }

  const diffSeconds = Math.round((date.getTime() - nowMs) / 1000);
  const absSeconds = Math.abs(diffSeconds);

  if (absSeconds < 5) {
    return "agora";
  }
  if (absSeconds < 60) {
    return ptBrRelative.format(diffSeconds, "second");
  }
  const diffMinutes = Math.round(diffSeconds / 60);
  if (Math.abs(diffMinutes) < 60) {
    return ptBrRelative.format(diffMinutes, "minute");
  }
  const diffHours = Math.round(diffMinutes / 60);
  if (Math.abs(diffHours) < 24) {
    return ptBrRelative.format(diffHours, "hour");
  }
  const diffDays = Math.round(diffHours / 24);
  if (Math.abs(diffDays) < 30) {
    return ptBrRelative.format(diffDays, "day");
  }
  return ptBrDateOnly.format(date);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return "—";
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatUptimePercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  if (value === 100) {
    return "100%";
  }
  return `${value.toFixed(2)}%`;
}

export function formatPercent(value: number | null | undefined, digits: number = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  return `${value.toFixed(digits)}%`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "—";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[unitIndex] ?? "TB"}`;
}

export function formatStatusLabel(status: OperationalStatus): string {
  switch (status) {
    case "operational":
      return "Operacional";
    case "degraded":
      return "Degradado";
    case "outage":
      return "Indisponível";
    case "paused":
      return "Pausado";
    case "disabled":
      return "Desativado";
    case "unknown":
    default:
      return "Sem dados";
  }
}

export function formatTargetTypeLabel(type: TargetType): string {
  switch (type) {
    case "http":
      return "HTTP";
    case "ssl":
      return "SSL";
    case "log":
      return "LOG";
    case "host":
      return "HOST";
  }
}

export function formatSslConditionLabel(condition: SslCondition | undefined): string {
  switch (condition) {
    case "valid":
      return "Válido";
    case "expiring_soon":
      return "Expirando em breve";
    case "expired":
      return "Expirado";
    case "invalid":
      return "Inválido";
    case "check_error":
      return "Erro de checagem";
    default:
      return "Desconhecido";
  }
}
