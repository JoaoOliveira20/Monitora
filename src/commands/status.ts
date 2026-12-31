import type { Target } from "../config/schema.js";
import type { StateStore } from "../monitoring/state-store.js";
import type { HostCheckMetadata, MonitorState, SslCheckMetadata, TargetStatus } from "../types/index.js";
import { formatDuration } from "../utils/format.js";

function statusEmoji(target: Target, state: MonitorState | undefined): string {
  if (state?.checkError) {
    return "⚠️";
  }
  if (target.type === "ssl") {
    const sslMetadata = state?.lastMetadata as SslCheckMetadata | undefined;
    if (sslMetadata?.condition === "valid") {
      return "🟢";
    }
    if (sslMetadata?.condition === "expiring_soon") {
      return "🟠";
    }
    if (sslMetadata?.condition === "expired" || sslMetadata?.condition === "invalid") {
      return "🔴";
    }
  }
  const status: TargetStatus | undefined = state?.status;
  if (status === "UP") {
    return "🟢";
  }
  if (status === "DOWN") {
    return "🔴";
  }
  return "⚪";
}

function formatCheckLine(state: MonitorState | undefined, now: Date): string {
  if (state?.checkError) {
    return `CHECK ERROR · ${state.checkError}`;
  }

  if (!state || state.status === "UNKNOWN") {
    return "UNKNOWN · waiting for first check";
  }

  if (state.status === "UP") {
    return state.lastLatencyMs !== undefined ? `UP · ${state.lastLatencyMs}ms` : "UP";
  }

  if (state.firstFailureAt) {
    const downtimeMs = now.getTime() - state.firstFailureAt.getTime();
    return `DOWN · ${formatDuration(downtimeMs)}`;
  }

  return "DOWN";
}

function formatHostLine(state: MonitorState | undefined): string {
  if (state?.checkError) {
    return `CHECK ERROR · ${state.checkError}`;
  }

  if (!state || state.status === "UNKNOWN") {
    return "UNKNOWN · waiting for first check";
  }

  const metadata = state.lastMetadata as HostCheckMetadata | undefined;
  const parts: string[] = [];

  if (metadata?.cpuPercent !== undefined) {
    parts.push(`CPU ${metadata.cpuPercent.toFixed(0)}%`);
  }
  if (metadata?.memoryPercent !== undefined) {
    parts.push(`RAM ${metadata.memoryPercent.toFixed(0)}%`);
  }
  if (metadata?.diskPercent !== undefined) {
    parts.push(`Disk ${metadata.diskPercent.toFixed(0)}%`);
  }

  return parts.length > 0 ? parts.join(" · ") : "no metrics available yet";
}

function formatSslLine(state: MonitorState | undefined): string {
  if (state?.checkError) {
    return `CHECK ERROR · ${state.checkError}`;
  }

  if (!state || state.status === "UNKNOWN") {
    return "UNKNOWN · waiting for first check";
  }

  const metadata = state.lastMetadata as SslCheckMetadata | undefined;
  if (!metadata) {
    return state.status;
  }

  if (metadata.condition === "expired") {
    return "SSL · EXPIRED";
  }
  if (metadata.condition === "invalid") {
    return "SSL · INVALID";
  }
  if (metadata.condition === "expiring_soon" && metadata.daysRemaining !== undefined) {
    return `SSL · expiring in ${metadata.daysRemaining}d`;
  }
  if (metadata.daysRemaining !== undefined) {
    return `SSL · ${metadata.daysRemaining}d remaining`;
  }
  return "SSL · valid";
}

export interface StatusPauseInfo {
  allPaused?: boolean;
  pausedTargetIds?: ReadonlySet<string>;
}

export function buildStatusResponse(
  monitorName: string,
  targets: Target[],
  stateStore: StateStore,
  now: Date = new Date(),
  pauseInfo?: StatusPauseInfo
): string {
  const enabledTargets = targets.filter((target) => target.enabled);
  const header = pauseInfo?.allPaused ? `${monitorName} (PAUSED)` : monitorName;

  if (enabledTargets.length === 0) {
    return `${header}\n\nNo targets configured.`;
  }

  const lines = enabledTargets.map((target) => {
    const isPaused = Boolean(pauseInfo?.allPaused || pauseInfo?.pausedTargetIds?.has(target.id));
    if (isPaused) {
      return `⏸️ ${target.name}\nPAUSED · checks and alerts suspended`;
    }
    const state = stateStore.getState(target.id);
    const emoji = statusEmoji(target, state);
    const detail =
      target.type === "host"
        ? formatHostLine(state)
        : target.type === "ssl"
          ? formatSslLine(state)
          : formatCheckLine(state, now);
    return `${emoji} ${target.name}\n${detail}`;
  });

  return `${header}\n\n${lines.join("\n\n")}`;
}
