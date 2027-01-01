import { constants as fsConstants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import type { LogTarget } from "../config/schema.js";
import { redactSensitiveText } from "../notifications/types.js";
import { validateLogFilePath } from "../security/path-guard.js";
import type { CheckResult, LogCheckMetadata } from "../types/index.js";

export type LogCheckResult = CheckResult<LogCheckMetadata>;

export interface LogReadState {
  offset: number;
  inode: string;
  tailBytesHex: string;
  tailLength: number;
  wasMissing?: boolean;
}

export interface LogMonitorOptions {
  initialStates?: Map<string, LogReadState>;
  onStateChange?: (targetId: string, readState: LogReadState) => void;
  allowedLogDirs?: string[];
  protectedExactPaths?: string[];
  enforceAllowedDirs?: boolean;
}

const MAX_MATCHED_LINE_LENGTH = 500;
const NEWLINE_BYTE = 0x0a;
const FINGERPRINT_BYTE_LENGTH = 64;
const MAX_READ_BYTES_PER_CHECK = 4 * 1024 * 1024;

function sanitizeAndTruncateLine(line: string): string {
  const redacted = redactSensitiveText(line);
  if (redacted.length <= MAX_MATCHED_LINE_LENGTH) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_MATCHED_LINE_LENGTH)}…`;
}

function findMatch(line: string, patterns: string[]): string | undefined {
  return patterns.find((pattern) => line.includes(pattern));
}

function getErrnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
}

function describeFileError(error: unknown): string {
  const code = getErrnoCode(error);

  if (code === "ENOENT") {
    return "log file not found";
  }
  if (code === "EACCES" || code === "EPERM") {
    return "permission denied reading log file";
  }
  if (code === "EISDIR") {
    return "log path is a directory, not a regular file";
  }
  if (code === "ELOOP") {
    return "log path cannot be a symbolic link";
  }
  return "failed to read log file";
}

function describeMatchesError(
  firstPattern: string,
  totalMatches: number,
  patternCounts: Record<string, number>
): string {
  const distinctPatterns = Object.keys(patternCounts).length;
  if (distinctPatterns > 1) {
    return `matched ${totalMatches} new line(s) across ${distinctPatterns} patterns`;
  }
  return `pattern "${firstPattern}" matched ${totalMatches} new line(s)`;
}

async function readTailFingerprint(
  handle: FileHandle,
  endOffset: number,
  maxBytes: number = FINGERPRINT_BYTE_LENGTH
): Promise<{ tailBytesHex: string; tailLength: number }> {
  const length = Math.min(endOffset, maxBytes);
  if (length <= 0) {
    return { tailBytesHex: "", tailLength: 0 };
  }

  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, endOffset - length);
  const slice = buffer.subarray(0, bytesRead);
  return { tailBytesHex: slice.toString("hex"), tailLength: bytesRead };
}

async function hasTailChanged(handle: FileHandle, previous: LogReadState): Promise<boolean> {
  if (previous.offset <= 0 || previous.tailLength <= 0) {
    return false;
  }

  const current = await readTailFingerprint(handle, previous.offset, previous.tailLength);
  return current.tailLength !== previous.tailLength || current.tailBytesHex !== previous.tailBytesHex;
}

async function readNewLinesFromHandle(
  handle: FileHandle,
  start: number,
  fileSize: number
): Promise<{ lines: string[]; bytesRead: number }> {
  const remaining = fileSize - start;
  if (remaining <= 0) {
    return { lines: [], bytesRead: 0 };
  }

  const length = Math.min(remaining, MAX_READ_BYTES_PER_CHECK);
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, start);

  if (bytesRead <= 0) {
    return { lines: [], bytesRead: 0 };
  }

  const actualBuffer = buffer.subarray(0, bytesRead);
  const lastNewlineByteIndex = actualBuffer.lastIndexOf(NEWLINE_BYTE);

  if (lastNewlineByteIndex === -1) {
    if (bytesRead < MAX_READ_BYTES_PER_CHECK) {
      return { lines: [], bytesRead: 0 };
    }

    const forcedLine = actualBuffer.toString("utf-8").replace(/\r$/, "");
    return {
      lines: forcedLine.length > 0 ? [forcedLine] : [],
      bytesRead,
    };
  }

  const completeBuffer = actualBuffer.subarray(0, lastNewlineByteIndex);
  const lines = completeBuffer
    .toString("utf-8")
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length > 0);

  return { lines, bytesRead: lastNewlineByteIndex + 1 };
}

export class LogMonitor {
  private readonly state: Map<string, LogReadState>;
  private readonly targetPaths = new Map<string, string>();
  private readonly onStateChange?: (targetId: string, readState: LogReadState) => void;
  private readonly allowedLogDirs?: string[];
  private readonly protectedExactPaths?: string[];
  private readonly enforceAllowedDirs: boolean;

  constructor(options: LogMonitorOptions = {}) {
    this.state = new Map(options.initialStates);
    this.onStateChange = options.onStateChange;
    this.allowedLogDirs = options.allowedLogDirs;
    this.protectedExactPaths = options.protectedExactPaths;
    this.enforceAllowedDirs = options.enforceAllowedDirs ?? false;
  }

  pruneTargets(activeIds: ReadonlySet<string>): void {
    for (const targetId of this.state.keys()) {
      if (!activeIds.has(targetId)) {
        this.state.delete(targetId);
        this.targetPaths.delete(targetId);
      }
    }
  }

  private saveState(targetId: string, readState: LogReadState): void {
    this.state.set(targetId, readState);
    this.onStateChange?.(targetId, readState);
  }

  async checkTarget(target: LogTarget): Promise<LogCheckResult> {
    const checkedAt = new Date();
    const startedAt = performance.now();

    const buildResult = (
      success: boolean,
      error: string | undefined,
      metadata: LogCheckMetadata,
      isCheckError?: boolean
    ): LogCheckResult => ({
      targetId: target.id,
      success,
      isCheckError,
      checkedAt,
      durationMs: Math.round(performance.now() - startedAt),
      error,
      metadata,
    });

    const pathValidation = await validateLogFilePath(target.path, {
      allowedDirs: this.allowedLogDirs,
      protectedExactPaths: this.protectedExactPaths,
      enforceAllowedDirs: this.enforceAllowedDirs,
    });
    if (!pathValidation.ok) {
      return buildResult(false, pathValidation.error, { matchCount: 0 }, true);
    }

    const canonicalPath = pathValidation.canonicalPath;
    const previous = this.state.get(target.id);

    let handle: FileHandle;
    try {
      if (this.enforceAllowedDirs && process.platform !== "win32") {
        const flags =
          fsConstants.O_RDONLY |
          (fsConstants.O_NOFOLLOW ?? 0) |
          (fsConstants.O_NONBLOCK ?? 0);
        handle = await open(canonicalPath, flags);
      } else {
        handle = await open(canonicalPath, "r");
      }
    } catch (error) {
      if (previous !== undefined && getErrnoCode(error) === "ENOENT") {
        this.saveState(target.id, { ...previous, wasMissing: true });
      }
      return buildResult(false, describeFileError(error), { matchCount: 0 }, true);
    }

    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile()) {
        return buildResult(false, "log path is not a regular file", { matchCount: 0 }, true);
      }

      const fileSize = Number(stats.size);
      const inode = stats.ino.toString();
      const previousPath = this.targetPaths.get(target.id);
      const pathChanged = previousPath !== undefined && previousPath !== canonicalPath;
      this.targetPaths.set(target.id, canonicalPath);

      if (previous === undefined || pathChanged) {
        const fingerprint = await readTailFingerprint(handle, fileSize);
        this.saveState(target.id, {
          offset: fileSize,
          inode,
          tailBytesHex: fingerprint.tailBytesHex,
          tailLength: fingerprint.tailLength,
        });
        return buildResult(true, undefined, { matchCount: 0 });
      }

      const rotatedByInode = previous.inode !== inode;
      const truncated = fileSize < previous.offset;
      const rotatedByMissing = previous.wasMissing === true;
      const rotatedByFingerprint =
        !rotatedByInode && !truncated && !rotatedByMissing ? await hasTailChanged(handle, previous) : false;

      const rotated = rotatedByInode || truncated || rotatedByMissing || rotatedByFingerprint;
      const startOffset = rotated ? 0 : previous.offset;

      if (fileSize <= startOffset) {
        if (rotated) {
          const fingerprint = await readTailFingerprint(handle, startOffset);
          this.saveState(target.id, {
            offset: startOffset,
            inode,
            tailBytesHex: fingerprint.tailBytesHex,
            tailLength: fingerprint.tailLength,
          });
        }
        return buildResult(true, undefined, { matchCount: 0 });
      }

      const readResult = await readNewLinesFromHandle(handle, startOffset, fileSize);
      const nextOffset = startOffset + readResult.bytesRead;
      const fingerprint = await readTailFingerprint(handle, nextOffset);

      if (nextOffset > 0 && fingerprint.tailLength === 0) {
        this.saveState(target.id, {
          offset: 0,
          inode,
          tailBytesHex: "",
          tailLength: 0,
        });
      } else {
        this.saveState(target.id, {
          offset: nextOffset,
          inode,
          tailBytesHex: fingerprint.tailBytesHex,
          tailLength: fingerprint.tailLength,
        });
      }

      const matches = readResult.lines
        .map((line) => ({ line, pattern: findMatch(line, target.patterns) }))
        .filter((entry): entry is { line: string; pattern: string } => entry.pattern !== undefined);

      if (matches.length === 0) {
        return buildResult(true, undefined, { matchCount: 0 });
      }

      const patternCounts: Record<string, number> = {};
      for (const match of matches) {
        patternCounts[match.pattern] = (patternCounts[match.pattern] ?? 0) + 1;
      }

      const [firstMatch] = matches;
      return buildResult(false, describeMatchesError(firstMatch.pattern, matches.length, patternCounts), {
        matchedPattern: firstMatch.pattern,
        matchedLine: sanitizeAndTruncateLine(firstMatch.line),
        matchCount: matches.length,
        patternCounts,
      });
    } catch (error) {
      return buildResult(false, describeFileError(error), { matchCount: 0 }, true);
    } finally {
      await handle.close();
    }
  }
}
