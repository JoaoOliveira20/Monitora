import type { Target } from "../config/schema.js";

export type ControlAction = "pause" | "resume";

export interface ControlAuthContext {
  inGuild: boolean;
  guildId?: string;
  configuredGuildId?: string;
  hasManageGuildPermission: boolean;
  userId: string;
}

export interface MonitoringController {
  getTargets(): Target[];
  isAllPaused(): boolean;
  isTargetPaused(targetId: string): boolean;
  pauseAll(actorUserId: string): boolean;
  resumeAll(): boolean;
  pauseTarget(targetId: string, actorUserId: string): boolean;
  resumeTarget(targetId: string): boolean;
}

export interface ControlCommandResponse {
  allowed: boolean;
  ephemeral: boolean;
  content: string;
}

export function isAuthorizedServerManager(auth: ControlAuthContext): boolean {
  if (!auth.inGuild) {
    return false;
  }
  if (auth.configuredGuildId && auth.guildId !== auth.configuredGuildId) {
    return false;
  }
  return auth.hasManageGuildPermission;
}

export function handleControlCommand(
  action: ControlAction,
  targetId: string | undefined,
  auth: ControlAuthContext,
  controller: MonitoringController
): ControlCommandResponse {
  if (!isAuthorizedServerManager(auth)) {
    return {
      allowed: false,
      ephemeral: true,
      content: "Access denied: only users with the Manage Server permission can run this command.",
    };
  }

  const normalizedTargetId = targetId?.trim() || undefined;

  if (!normalizedTargetId) {
    if (action === "pause") {
      const changed = controller.pauseAll(auth.userId);
      if (!changed) {
        return {
          allowed: true,
          ephemeral: false,
          content: "Monitoring is already paused for all targets. Checks and alerts are currently suspended.",
        };
      }
      return {
        allowed: true,
        ephemeral: false,
        content: "Monitoring paused for all targets. Scheduled checks and new alerts are suspended until /resume is run.",
      };
    }

    const changed = controller.resumeAll();
    if (!changed) {
      return {
        allowed: true,
        ephemeral: false,
        content: "Monitoring is already active. All enabled targets are running normally.",
      };
    }
    return {
      allowed: true,
      ephemeral: false,
      content: "Monitoring resumed for all enabled targets. Scheduled checks and alerts are active again.",
    };
  }

  const target = controller.getTargets().find((candidate) => candidate.id === normalizedTargetId);
  if (!target) {
    return {
      allowed: true,
      ephemeral: true,
      content: `Target "${normalizedTargetId}" was not found in the active configuration.`,
    };
  }

  if (action === "pause") {
    if (controller.isAllPaused()) {
      return {
        allowed: true,
        ephemeral: false,
        content: `All monitoring is already paused, including "${target.name}" (${target.id}).`,
      };
    }
    const changed = controller.pauseTarget(target.id, auth.userId);
    if (!changed) {
      return {
        allowed: true,
        ephemeral: false,
        content: `Target "${target.name}" (${target.id}) is already paused.`,
      };
    }
    return {
      allowed: true,
      ephemeral: false,
      content: `Paused target "${target.name}" (${target.id}). Its checks and alerts are suspended until resumed.`,
    };
  }

  if (controller.isAllPaused()) {
    return {
      allowed: true,
      ephemeral: false,
      content: `All monitoring is currently paused globally. Run /resume without a target to resume all monitoring.`,
    };
  }

  const changed = controller.resumeTarget(target.id);
  if (!changed) {
    return {
      allowed: true,
      ephemeral: false,
      content: `Target "${target.name}" (${target.id}) is already active.`,
    };
  }
  return {
    allowed: true,
    ephemeral: false,
    content: `Resumed target "${target.name}" (${target.id}). Scheduled checks and alerts are active again.`,
  };
}
