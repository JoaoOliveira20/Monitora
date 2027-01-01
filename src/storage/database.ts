import { chmodSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { runDatabaseMigrations } from "./migrations.js";

export class StorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageError";
  }
}

export interface OpenedDatabase {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly schemaVersion: number;
  close(): void;
}

export interface DatabaseStats {
  path: string;
  schemaVersion: number;
  fileSizeBytes: number;
  walMode: boolean;
  ok: boolean;
}

export function getDatabaseStats(opened: OpenedDatabase): DatabaseStats {
  let fileSizeBytes = 0;
  if (opened.path !== ":memory:") {
    try {
      fileSizeBytes = statSync(opened.path).size;
    } catch {
      fileSizeBytes = 0;
    }
  }

  let walMode = false;
  let ok = false;
  try {
    const pingRow = opened.db.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
    ok = pingRow?.ok === 1;
    const journalRow = opened.db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
    walMode = String(journalRow?.journal_mode ?? "").toLowerCase() === "wal";
  } catch {
    ok = false;
  }

  return {
    path: opened.path,
    schemaVersion: opened.schemaVersion,
    fileSizeBytes,
    walMode,
    ok,
  };
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

function ensureParentDirectory(dbPath: string): void {
  if (dbPath === ":memory:") {
    return;
  }
  const parentDir = dirname(dbPath);
  if (parentDir && parentDir !== ".") {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }
}

function restrictDatabaseFilePermissions(dbPath: string): void {
  if (dbPath === ":memory:" || process.platform === "win32") {
    return;
  }
  try {
    chmodSync(dbPath, 0o600);
  } catch {
  }
}

function verifyIntegrity(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
  if (row?.quick_check !== "ok") {
    throw new StorageError(`SQLite integrity check failed: ${row?.quick_check ?? "unknown error"}`);
  }
}

export function openSqliteDatabase(dbPath: string): OpenedDatabase {
  let db: DatabaseSync | undefined;

  try {
    ensureParentDirectory(dbPath);
    db = new DatabaseSync(dbPath);

    if (dbPath !== ":memory:") {
      restrictDatabaseFilePermissions(dbPath);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
    }
    db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    db.exec("PRAGMA foreign_keys = ON");

    verifyIntegrity(db);
    const schemaVersion = runDatabaseMigrations(db);

    let closed = false;
    const handle = db;

    return {
      db: handle,
      path: dbPath,
      schemaVersion,
      close(): void {
        if (closed) {
          return;
        }
        closed = true;
        try {
          if (dbPath !== ":memory:") {
            handle.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          }
        } catch {
        }
        try {
          handle.close();
        } catch {
        }
      },
    };
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
      }
    }
    if (error instanceof StorageError) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new StorageError(`failed to initialize SQLite database at "${dbPath}": ${reason}`);
  }
}
