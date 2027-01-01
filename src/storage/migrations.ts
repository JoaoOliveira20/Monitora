import type { DatabaseSync } from "node:sqlite";

export interface DatabaseMigration {
  version: number;
  name: string;
  up(db: DatabaseSync): void;
}

export const DATABASE_MIGRATIONS: DatabaseMigration[] = [
  {
    version: 1,
    name: "initial_schema",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS target_states (
          target_id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          consecutive_successes INTEGER NOT NULL DEFAULT 0,
          first_failure_at INTEGER,
          last_checked_at INTEGER,
          last_success_at INTEGER,
          last_failure_at INTEGER,
          last_latency_ms INTEGER,
          last_error TEXT,
          last_alert_at INTEGER,
          last_metadata_json TEXT,
          check_error TEXT,
          check_error_since INTEGER,
          check_error_alerted INTEGER NOT NULL DEFAULT 0,
          last_check_error_alert_at INTEGER,
          check_error_recovery_pending INTEGER NOT NULL DEFAULT 0,
          check_error_recovered_duration_ms INTEGER,
          pending_log_summary_json TEXT,
          paused INTEGER NOT NULL DEFAULT 0,
          paused_at INTEGER,
          paused_by TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS check_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          target_id TEXT NOT NULL,
          success INTEGER NOT NULL,
          is_check_error INTEGER NOT NULL DEFAULT 0,
          checked_at INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          error TEXT,
          metadata_json TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_check_history_target_checked_at
          ON check_history (target_id, checked_at DESC);

        CREATE INDEX IF NOT EXISTS idx_check_history_checked_at
          ON check_history (checked_at);

        CREATE TABLE IF NOT EXISTS incidents (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          target_id TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          resolved_at INTEGER,
          downtime_ms INTEGER,
          error TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_incidents_target_started_at
          ON incidents (target_id, started_at DESC);

        CREATE INDEX IF NOT EXISTS idx_incidents_started_at
          ON incidents (started_at DESC);

        CREATE TABLE IF NOT EXISTS log_read_states (
          target_id TEXT PRIMARY KEY,
          offset INTEGER NOT NULL,
          inode TEXT NOT NULL,
          tail_bytes_hex TEXT NOT NULL,
          tail_length INTEGER NOT NULL,
          was_missing INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS host_cpu_baselines (
          target_id TEXT PRIMARY KEY,
          total_seconds REAL NOT NULL,
          idle_seconds REAL NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS pending_alert_deliveries (
          lock_key TEXT PRIMARY KEY,
          dedup_key TEXT NOT NULL,
          target_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          event_json TEXT NOT NULL,
          attempts INTEGER NOT NULL,
          next_retry_at INTEGER NOT NULL,
          last_error TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_pending_alert_deliveries_next_retry
          ON pending_alert_deliveries (next_retry_at);

        CREATE TABLE IF NOT EXISTS delivered_alert_keys (
          dedup_key TEXT PRIMARY KEY,
          target_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          delivered_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_delivered_alert_keys_delivered_at
          ON delivered_alert_keys (delivered_at);

        CREATE TABLE IF NOT EXISTS target_alert_markers (
          marker_key TEXT PRIMARY KEY,
          target_id TEXT NOT NULL,
          last_sent_at INTEGER NOT NULL,
          metadata_json TEXT
        );
      `);
    },
  },
  {
    version: 2,
    name: "add_channel_name_to_pending_deliveries",
    up(db: DatabaseSync): void {
      const columns = db.prepare("PRAGMA table_info(pending_alert_deliveries)").all() as Array<{ name?: string }>;
      const hasChannelName = columns.some((column) => column.name === "channel_name");
      if (!hasChannelName) {
        db.exec("ALTER TABLE pending_alert_deliveries ADD COLUMN channel_name TEXT");
      }
    },
  },
  {
    version: 3,
    name: "web_platform_tables",
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS integrations (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          name TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          config_json TEXT NOT NULL DEFAULT '{}',
          secret_payload TEXT,
          secret_hint TEXT,
          last_tested_at INTEGER,
          last_test_ok INTEGER,
          last_test_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_integrations_type
          ON integrations (type);

        CREATE TABLE IF NOT EXISTS notification_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          target_id TEXT,
          integration_id TEXT,
          channel_name TEXT NOT NULL,
          event_type TEXT NOT NULL,
          status TEXT NOT NULL,
          message TEXT NOT NULL,
          error TEXT,
          attempts INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_notification_history_created_at
          ON notification_history (created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_notification_history_target_created
          ON notification_history (target_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS operational_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp INTEGER NOT NULL,
          level TEXT NOT NULL,
          category TEXT NOT NULL,
          target_id TEXT,
          message TEXT NOT NULL,
          details_json TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_operational_logs_timestamp
          ON operational_logs (timestamp DESC);

        CREATE INDEX IF NOT EXISTS idx_operational_logs_level_cat_ts
          ON operational_logs (level, category, timestamp DESC);

        CREATE TABLE IF NOT EXISTS admin_audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          occurred_at INTEGER NOT NULL,
          action TEXT NOT NULL,
          resource_id TEXT,
          client_ip TEXT,
          outcome TEXT NOT NULL,
          detail TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_occurred_at
          ON admin_audit_logs (occurred_at DESC);
      `);
    },
  },
];

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return typeof row?.user_version === "number" ? row.user_version : 0;
}

export function runDatabaseMigrations(db: DatabaseSync): number {
  let currentVersion = readUserVersion(db);

  for (const migration of DATABASE_MIGRATIONS) {
    if (migration.version <= currentVersion) {
      continue;
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec("COMMIT");
      currentVersion = migration.version;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
      throw error;
    }
  }

  return currentVersion;
}
