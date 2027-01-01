import { redactSensitiveText } from "../security/redaction.js";
import type { OperationalLogLevel, PersistenceRepository } from "../storage/repository.js";

export type SystemLogLevel = OperationalLogLevel;

export interface SystemLogEntry {
  id: number;
  timestamp: string;
  level: SystemLogLevel;
  category: string;
  targetId: string | null;
  message: string;
  details: Record<string, unknown> | null;
}

export interface LogWriteOptions {
  targetId?: string;
  details?: Record<string, unknown>;
}

export interface BufferedLogFilter {
  level?: SystemLogLevel;
  category?: string;
  targetId?: string;
  q?: string;
  limit?: number;
  beforeId?: number;
}

export type SystemLogSubscriber = (entry: SystemLogEntry) => void;

export interface SystemLoggerOptions {
  repository?: PersistenceRepository;
  maxBufferSize?: number;
  mirrorToConsole?: boolean;
  now?: () => Date;
}

const DEFAULT_MAX_BUFFER_SIZE = 1000;
const MAX_SANITIZE_DEPTH = 10;
const SENSITIVE_KEY_REGEX =
  /(?:password|passwd|pwd|secret|token|api[_-]?key|webhook|cookie|authorization|csrf|private[_-]?key)/i;

function sanitizeValue(value: unknown, depth: number = 0): unknown {
  if (depth > MAX_SANITIZE_DEPTH) {
    return "[TRUNCATED]";
  }
  if (typeof value === "string") {
    return redactSensitiveText(value);
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    return redactSensitiveText(value.message);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      if (entryValue === undefined) {
        continue;
      }
      if (SENSITIVE_KEY_REGEX.test(key)) {
        output[key] = "[REDACTED]";
        continue;
      }
      output[key] = sanitizeValue(entryValue, depth + 1);
    }
    return output;
  }
  return redactSensitiveText(String(value));
}

function sanitizeDetails(details: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!details) {
    return null;
  }
  const sanitized = sanitizeValue(details, 0) as Record<string, unknown>;
  try {
    const serialized = JSON.stringify(sanitized);
    const redactedSerialized = redactSensitiveText(serialized);
    return JSON.parse(redactedSerialized) as Record<string, unknown>;
  } catch {
    return sanitized;
  }
}

export class SystemLogger {
  private readonly buffer: SystemLogEntry[] = [];
  private readonly subscribers = new Set<SystemLogSubscriber>();
  private readonly maxBufferSize: number;
  private readonly mirrorToConsole: boolean;
  private readonly nowFn: () => Date;
  private repository?: PersistenceRepository;
  private nextMemoryId = 1;

  constructor(options: SystemLoggerOptions = {}) {
    this.repository = options.repository;
    this.maxBufferSize = Math.max(10, Math.floor(options.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE));
    this.mirrorToConsole = options.mirrorToConsole !== false;
    this.nowFn = options.now ?? (() => new Date());
  }

  attachRepository(repository: PersistenceRepository): void {
    this.repository = repository;
  }

  subscribe(listener: SystemLogSubscriber): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  getBufferSize(): number {
    return this.buffer.length;
  }

  info(category: string, message: string, options?: LogWriteOptions): SystemLogEntry {
    return this.write("info", category, message, options);
  }

  warn(category: string, message: string, options?: LogWriteOptions): SystemLogEntry {
    return this.write("warn", category, message, options);
  }

  error(category: string, message: string, options?: LogWriteOptions): SystemLogEntry {
    return this.write("error", category, message, options);
  }

  audit(category: string, message: string, options?: LogWriteOptions): SystemLogEntry {
    return this.write("audit", category, message, options);
  }

  getBufferedEntries(filter: BufferedLogFilter = {}): SystemLogEntry[] {
    const search = filter.q?.trim().toLowerCase();
    const results: SystemLogEntry[] = [];

    for (let index = this.buffer.length - 1; index >= 0; index--) {
      const entry = this.buffer[index];
      if (filter.level && entry.level !== filter.level) {
        continue;
      }
      if (filter.category && entry.category !== filter.category) {
        continue;
      }
      if (filter.targetId && entry.targetId !== filter.targetId) {
        continue;
      }
      if (filter.beforeId !== undefined && entry.id >= filter.beforeId) {
        continue;
      }
      if (search && search.length > 0) {
        const matchesMessage = entry.message.toLowerCase().includes(search);
        const matchesCategory = entry.category.toLowerCase().includes(search);
        const matchesTarget = (entry.targetId ?? "").toLowerCase().includes(search);
        if (!matchesMessage && !matchesCategory && !matchesTarget) {
          continue;
        }
      }
      results.push(entry);
      if (filter.limit !== undefined && results.length >= filter.limit) {
        break;
      }
    }

    return results;
  }

  private write(
    level: SystemLogLevel,
    category: string,
    rawMessage: string,
    options?: LogWriteOptions
  ): SystemLogEntry {
    const now = this.nowFn();
    const sanitizedMessage = redactSensitiveText(rawMessage);
    const sanitizedDetails = sanitizeDetails(options?.details);
    const targetId = options?.targetId ?? null;

    let entryId = this.nextMemoryId++;
    if (this.repository) {
      try {
        const persistedId = this.repository.insertOperationalLog({
          timestamp: now,
          level,
          category,
          targetId: targetId ?? undefined,
          message: sanitizedMessage,
          details: sanitizedDetails ?? undefined,
        });
        entryId = persistedId;
        if (persistedId >= this.nextMemoryId) {
          this.nextMemoryId = persistedId + 1;
        }
      } catch {
      }
    }

    const entry: SystemLogEntry = {
      id: entryId,
      timestamp: now.toISOString(),
      level,
      category,
      targetId,
      message: sanitizedMessage,
      details: sanitizedDetails,
    };

    this.buffer.push(entry);
    while (this.buffer.length > this.maxBufferSize) {
      this.buffer.shift();
    }

    if (this.mirrorToConsole) {
      const prefix = `[${entry.timestamp}] [${level.toUpperCase()}] [${category}]${targetId ? ` [${targetId}]` : ""}`;
      if (level === "error") {
        console.error(`${prefix} ${sanitizedMessage}`);
      } else if (level === "warn") {
        console.warn(`${prefix} ${sanitizedMessage}`);
      } else {
        console.log(`${prefix} ${sanitizedMessage}`);
      }
    }

    for (const subscriber of this.subscribers) {
      try {
        subscriber(entry);
      } catch {
      }
    }

    return entry;
  }
}
