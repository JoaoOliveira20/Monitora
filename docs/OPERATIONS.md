# Operations and Maintenance Guide

This document explains how to operate, observe, back up, and troubleshoot Monitora in day-to-day usage.

---

## Lifecycle and Graceful Shutdown

Monitora traps `SIGTERM` and `SIGINT` and executes an orderly shutdown sequence:

1. Stops the configuration file watcher (`ConfigReloader`).
2. Stops the `Scheduler`, canceling pending timers and waiting for any in-flight check to complete.
3. Stops `AlertDeliveryService`, aborting pending backoff timers (leaving undelivered alerts persisted in SQLite for the next startup) and waiting up to 5 seconds for in-flight notification requests to complete.
4. Closes the HTTP status server (if enabled).
5. Destroys the Discord bot client cleanly (if enabled).
6. Runs `PRAGMA wal_checkpoint(TRUNCATE)` and closes the SQLite database cleanly.

In Docker Compose, `init: true` and `stop_grace_period: 15s` ensure PID 1 signal forwarding works reliably and the process has time to drain before Docker forces termination.

---

## Configuration Hot-Reload

Monitora automatically watches the directory containing `config/targets.json` (debounced at 300 ms) and also listens for `SIGHUP` on Unix/Linux systems.

When `config/targets.json` changes:

1. The new file is read and validated against the full schema and required environment variables.
2. **If invalid**: Monitora logs the validation error and keeps the previous valid configuration running without interruption.
3. **If valid**: The scheduler applies a differential update:
   - Added targets start immediately.
   - Removed or disabled targets stop their loops cleanly.
   - Modified targets update their runner parameters and wake long intervals immediately without restarting unrelated targets.

> Changes to `.env` (adding or rotating secrets, changing `HTTP_PORT` or `MONITORA_DB_PATH`) require restarting the container or process.

---

## Pausing and Resuming Monitoring

When the optional Discord bot is configured, users with the Discord **Manage Server (`ManageGuild`)** permission can pause and resume monitoring directly from Discord:

- `/pause` — pauses all monitoring globally.
- `/pause target:<id>` — pauses a single target.
- `/resume` — resumes all paused targets and global pause.
- `/resume target:<id>` — resumes a specific target.
- `/status` — shows live status for all targets, marking paused targets with `⏸️ PAUSED`.

Behavior while paused:

- Scheduled checks for paused targets are suspended (no HTTP requests, log reads, host scrapes, or SSL handshakes run).
- No new alerts are generated while paused.
- Pause state is persisted in SQLite (`target_states` pause columns for individual targets and the `system:global_pause` marker in `target_alert_markers`), so restarting Monitora will not unexpectedly resume a paused maintenance window.
- Every pause/resume action is audit-logged with the Discord user ID and scope.

---

## SQLite Persistence, Retention, and Backups

### Database Configuration

Monitora configures SQLite automatically at startup:

- `PRAGMA journal_mode = WAL` (allows concurrent reads from the HTTP API while checks write).
- `PRAGMA synchronous = NORMAL` (durable and fast under WAL).
- `PRAGMA busy_timeout = 5000` (absorbs brief write contention).
- `PRAGMA foreign_keys = ON`.
- Startup integrity check via `PRAGMA quick_check`.
- Transactional schema migrations tracked via `PRAGMA user_version`.

If a runtime write fails (for example, disk full or read-only volume), Monitora logs a structured error and keeps the monitoring loop alive in memory instead of crashing the process.

### Data Retention Policy

To keep the SQLite file bounded over months of continuous operation:

- **Check history (`check_history`)** and **delivered alert deduplication keys (`delivered_alert_keys`)** are retained for `MONITORA_HISTORY_RETENTION_DAYS` days (default: **`35` days**, which covers the 24h, 7d, and 30d status page windows with a 5-day buffer).
- **Resolved incidents (`incidents`)** are retained for at least **90 days** (`max(90, retentionDays)`). Open incidents are never pruned.
- Automatic pruning runs once at startup and every 6 hours afterward.

### Safe Online Backups

Because SQLite runs in WAL mode, avoid copying the `.db` file blindly while Monitora is writing. Use SQLite's `VACUUM INTO` for a consistent hot backup:

```bash
docker compose exec monitor node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('/app/data/monitora.db');
  const file = '/app/data/backup-' + new Date().toISOString().slice(0, 10) + '.db';
  db.exec(\"VACUUM INTO '\" + file + \"'\");
  db.close();
"
```

Or copy the database while the `monitor` container is stopped (`docker compose stop monitor`).

---

## Alert Delivery Reliability

Monitora's `AlertDeliveryService` separates alert decisions from external HTTP delivery:

- **Per-channel isolation**: Discord and Telegram run in independent delivery lanes. A Discord outage never blocks Telegram delivery (and vice versa).
- **Retries with exponential backoff**: Transient failures (`5xx`, timeouts, network errors) retry automatically (`1s → 2s → 4s`, honoring HTTP `429 Retry-After` up to 60s).
- **Permanent error handling**: Invalid credentials or misconfigured webhooks (`400`, `401`, `403`, `404`) fail fast without useless retry storms.
- **Restart resilience**: Pending deliveries and delivered deduplication keys are persisted in SQLite. If Monitora restarts mid-outage, pending alerts resume delivery and already-delivered alerts are not duplicated.
- **Opposite-event cancellation**: If a target recovers (`RECOVERED`) while an older `DOWN` alert is still waiting to retry, the stale `DOWN` alert is canceled automatically.

---

## Troubleshooting

### Monitora exits immediately at startup

- Check container logs (`docker compose logs monitor`).
- Most startup exits are caused by invalid `config/targets.json` syntax, schema violations, or missing environment variables referenced by enabled targets (`discordWebhookEnv`, `telegramBotTokenEnv`, `telegramChatIdEnv`, `urlEnv`).

### `SQLITE_READONLY` or permission denied on `/app/data/monitora.db`

- The production and development images run as `USER node` (UID `1000`, GID `1000`).
- If you bind-mount a host directory instead of using a Docker named volume, ensure ownership matches UID `1000`:
  ```bash
  sudo chown -R 1000:1000 /srv/monitora/data
  ```

### `CHECK_ERROR` alerts on Log or Host targets

- `CHECK_ERROR` specifically indicates that Monitora could not execute the check itself (missing log file, unreadable permissions, Node Exporter unreachable, DNS/TLS transport error) rather than the monitored service failing.
- Once the underlying access issue is fixed, Monitora emits a `CHECK_RECOVERED` notification automatically.

### Status page shows "No public services configured"

- Check whether your targets are `enabled: true` and eligible for public display (`http` and `ssl` targets with a literal `url` default to `public: true`; `log`, `host`, and `urlEnv` targets default to `public: false` unless `"public": true` is explicitly set).
