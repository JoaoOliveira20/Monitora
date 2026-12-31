# Monitora — Architecture

## 1. Overview

Monitora is a configurable, resilient monitoring platform built with Node.js 22, strict TypeScript, native SQLite persistence, and Docker.

Its purpose is to monitor independent targets across web endpoints, TLS certificates, log files, and host metrics; track reliable state across restarts; deliver deduplicated alerts across Discord and optional Telegram channels; and expose a safe, read-only public status page and HTTP API.

Core design principles:

- runs cleanly in Docker as the non-root `node` user or directly on Node.js 22+;
- zero unnecessary external dependencies (`discord.js` is the sole runtime dependency; SQLite, HTTP server, TLS inspection, and Telegram HTTP requests use Node.js built-ins);
- targets are managed declaratively in `config/targets.json` with live hot-reload;
- every monitor returns a normalized `CheckResult` before downstream processing;
- strict separation between monitoring, state management, alert policy, delivery reliability, persistence, and public presentation;
- safe for public GitHub repositories and third-party forks (no secrets or installation targets in version control).

---

## 2. Architectural Goals

Prioritized order when trade-offs arise:

1. Correctness
2. Security
3. Simplicity
4. Component isolation
5. Testability
6. Observability of Monitora itself
7. Performance
8. Convenience

---

## 3. Technology Stack & Constraints

- **Runtime**: Node.js `>= 22.13.0` (`node:sqlite`, `node:http`, `node:tls`, `node:fs/promises`, native `fetch`).
- **Language**: Strict TypeScript (`noImplicitAny`, `strictNullChecks`, zero `any`).
- **Single Runtime Dependency**: `discord.js` `14.x` (webhooks + optional slash-command bot).
- **Persistence**: Embedded SQLite via native `node:sqlite` (`DatabaseSync`) with WAL mode and transactional `PRAGMA user_version` migrations.
- **Packaging**: Multi-stage `Dockerfile` (`development`, `build`, `production`) based on `node:22.14-alpine` with non-root `USER node` and Docker `HEALTHCHECK`.

Heavy external infrastructure (PostgreSQL, Redis, Kafka, RabbitMQ, Kubernetes, full Prometheus stacks) is intentionally excluded to keep deployment simple and self-contained.

---

## 4. High-Level Architecture

```mermaid
flowchart LR
    config[("config/targets.json")] --> loader["Config Loader &<br/>Schema Validator"]
    reloader["Config Reloader<br/>(fs.watch + SIGHUP)"] --> loader
    loader --> scheduler["Scheduler<br/>(per-target isolated loops)"]
    scheduler --> dispatcher["Dispatcher"]
    dispatcher --> http["HTTP Monitor"]
    dispatcher --> ssl["SSL Monitor<br/>(node:tls)"]
    dispatcher --> log["Log Monitor<br/>(tail fingerprint)"]
    dispatcher --> host["Host Monitor<br/>(Node Exporter)"]
    host -. "HTTP /metrics" .-> exporter[("Node Exporter")]
    http --> store["State Store"]
    ssl --> store
    log --> store
    host --> store
    store <--> sqlite[("SQLite WAL<br/>(node:sqlite)")]
    store --> policy["Alert Policy<br/>(thresholds, cooldown,<br/>log summary, check errors)"]
    policy --> delivery["Alert Delivery Service<br/>(backoff, dedup, cancel,<br/>multi-channel lanes)"]
    delivery <--> sqlite
    delivery --> discord["Discord Webhook"]
    delivery --> telegram["Telegram Bot API"]
    store --> api["Public HTTP API &<br/>Status Page (node:http)"]
    sqlite --> api
    bot["Discord Bot<br/>(/status, /pause, /resume)"] --> store
    bot --> scheduler
    bot <--> sqlite
```

---

## 5. Module Boundaries and Responsibilities

### Configuration (`src/config/`)

- `schema.ts`: Validates `config/targets.json` (types, protocols `http:`/`https:`, finite numeric ranges, at least one notification channel per target, unique IDs) and applies `defaults`.
- `loader.ts`: Enforces 1 MB file limit, verifies regular file, reads JSON, runs schema validation, and verifies referenced environment variables for enabled targets.
- `reloader.ts`: Watches the config directory with debouncing (and listens for `SIGHUP`), validates candidate configs completely before swapping, preserves the previous config on error, and rolls back if applying the diff fails.

### Scheduler (`src/monitoring/scheduler.ts`)

- Maintains an independent async loop per enabled target (never uncontrolled `setInterval`).
- Enforces an `inFlightByTarget` lock so rapid pause/resume or hot-reload cycles can never run overlapping checks for the same target.
- Supports differential `updateTargets()` (adding, removing, or updating individual targets without restarting unrelated loops; waking long intervals immediately when a target changes).
- Supports per-target and global `pause` / `resume` state synchronized with SQLite.

### Monitors (`src/monitoring/`, `src/logs/`, `src/system/`)

Monitors perform checks and return normalized `CheckResult` values. They **never** send alerts or read notification credentials.

- **HTTP Monitor (`src/monitoring/http-monitor.ts`)**: `fetch` with `redirect: "manual"`, `AbortSignal` timeout, body cancellation (`response.body?.cancel()`), sanitized error descriptions, and HTTP `2xx`/`3xx` success criteria.
- **SSL Monitor (`src/monitoring/ssl-monitor.ts`)**: Direct `node:tls` inspection supporting `https://` targets (`url` or `urlEnv`), IPv6 bracket normalization, RFC 6066 SNI safety (omitting `servername` for raw IP literals), full certificate chain expiration checks, and strict separation between real certificate problems (`expiring_soon`, `expired`, `invalid`) and verification transport errors (`isCheckError: true`).
- **Log Monitor (`src/logs/log-monitor.ts`)**: Opens file descriptors atomically (`open` + `handle.stat({ bigint: true })`), reads incrementally with a 4 MB per-cycle cap, tracks 64-bit string inodes plus a 64-byte hex tail fingerprint to detect rotation/truncation even across inode reuse or `copytruncate`, and returns `isCheckError: true` when files disappear or lose permissions.
- **Host Monitor (`src/system/host-metrics.ts`)**: Scrapes Prometheus Node Exporter metrics (`prometheus-parser.ts`), computes CPU deltas across persisted counter baselines, evaluates memory and disk mountpoint thresholds, and returns `isCheckError: true` when Node Exporter is unreachable or returns a non-2xx HTTP status.

### State Store (`src/monitoring/state-store.ts`)

Maintains isolated per-target `MonitorState` (`UNKNOWN`, `UP`, `DOWN`):

- Preserves `firstFailureAt` from the first consecutive failure while `UP` so reported downtime reflects true outage duration rather than only post-threshold time.
- Tracks `checkError` separately from service outage state so check execution problems generate `CHECK_ERROR` / `CHECK_RECOVERED` instead of false `DOWN` / `HOST_THRESHOLD` / `LOG_MATCH` alerts.
- Accumulates log pattern matches occurring during cooldown in `pendingLogSummary` and exposes atomic snapshot drain (`takePendingLogSummary`) so events are neither lost nor double-sent if delivery fails.

### Alert Policy (`src/monitoring/alert-policy.ts`)

Pure decision engine converting `StateTransition` + `CheckResult` into `AlertEvent` instances:

- Event types: `DOWN`, `RECOVERED`, `HOST_THRESHOLD`, `LOG_MATCH` (including cooldown summaries marked with `isCooldownSummary: true`), `CHECK_ERROR`, `CHECK_RECOVERED`, `SSL_ALERT` (carrying `condition: "expiring_soon" | "expired" | "invalid"`), and `SSL_RECOVERED`.
- Enforces cooldown reminders for persistent failures and daily-rate-limited SSL alerts (persisted in SQLite `target_alert_markers`), with immediate escalation if an expiring certificate becomes expired.
- Flushes accumulated log match summaries once cooldown expires.

### Reliable Multi-Channel Alert Delivery (`src/monitoring/alert-delivery.ts`, `src/discord/notifier.ts`, `src/notifications/`)

- Resolves per-target channels (`discord`, `telegram`, or both) through `createDefaultNotificationChannels()`.
- Runs independent delivery lanes per channel so an outage in Discord never blocks Telegram (and vice versa).
- Implements exponential backoff (`1s → 2s → 4s`), respects HTTP `429 Retry-After` (capped at 60s), and fails fast on permanent errors (`400`, `401`, `403`, `404`, missing env var, malformed URL/token).
- Deduplicates alerts (`deliveredKeys` + `activeLockKeys` + `pendingDeliveries`), persists pending deliveries and delivered keys in SQLite across restarts, cancels stale opposite events (`DOWN`↔`RECOVERED`, `CHECK_ERROR`↔`CHECK_RECOVERED`, `SSL_ALERT` condition escalation / `SSL_RECOVERED`), and records `lastAlertAt` only after confirmed delivery.
- Redacts sensitive credentials (such as Telegram `/bot<TOKEN>`) before logging any error.

### Persistence Layer (`src/storage/`)

- `database.ts`: Opens SQLite with `WAL`, `synchronous=NORMAL`, `busy_timeout=5000`, `foreign_keys=ON`, runs `PRAGMA quick_check`, executes migrations, and checkpoints WAL on shutdown.
- `migrations.ts`: Transactional `PRAGMA user_version` schema migrations (currently v2: `target_states` including per-target `paused`/`paused_at`/`paused_by`, `check_history`, `incidents`, `log_read_states` with `inode TEXT`, `host_cpu_baselines`, `pending_alert_deliveries` with `channel_name`, `delivered_alert_keys`, and `target_alert_markers` including `system:global_pause`).
- `repository.ts`: Encapsulates all SQL queries, SQL-side bucket aggregation for 7d/30d latency charts, daily uptime buckets, public-filtered incident queries, and automatic history retention pruning. Runtime persistence errors are caught and logged without terminating monitoring loops.

### Public HTTP API & Status Page (`src/http/`)

- `public-status.ts`: Strict allowlist DTO builder that computes overall status, 24h/7d/30d uptime, 30-day daily bars, bucketed latency series, and sanitized incident summaries without ever exposing internal URLs, logs, raw errors, stack traces, or env var names.
- `status-page.ts`: Self-contained responsive HTML, CSS, and DOM-safe JavaScript (zero `innerHTML`, zero external CDNs).
- `server.ts`: Native `node:http` read-only server (`GET`/`HEAD`) with strict CSP and security headers, bounded per-IP rate limiting (`ClientRateLimiter`), bounded 2s TTL micro-cache, Slowloris timeouts, and reverse-proxy-safe `X-Forwarded-For` handling.

### Discord Bot (`src/discord/bot.ts`, `src/commands/`)

- Optional slash-command interface registering `/status`, `/pause`, and `/resume`.
- Pure formatting (`src/commands/status.ts`) and authorization/control (`src/commands/control.ts`) functions with no direct dependency on `discord.js` runtime state.
- `/pause` and `/resume` enforce guild-only execution (`setDMPermission(false)`), optional `DISCORD_GUILD_ID` boundary, runtime `ManageGuild`/`Administrator` permission checks, `allowedMentions: { parse: [] }`, and audit logging.

---

## 6. Key Architectural Decisions

| Decision | Choice | Rationale |
| --- | --- | --- |
| Embedded SQLite via `node:sqlite` | Native Node 22 built-in (`DatabaseSync`) | Zero native C++ compilation (`better-sqlite3` build toolchains avoided in Alpine Docker), synchronous simplicity with WAL concurrency, single portable file. |
| Native `node:http` + self-contained UI | No Express/Fastify/React bundle | Minimal attack surface, zero supply-chain bloat, instant startup, strict CSP without inline script hazards or third-party CDNs. |
| 64-bit string inodes + 64-byte tail fingerprint | `handle.stat({ bigint: true })` + `inode TEXT` | Prevents `ERR_OUT_OF_RANGE` on 64-bit NTFS/XFS filesystems and catches `copytruncate` or inode reuse where inode-only checks fail. |
| Separate `CHECK_ERROR` from service `DOWN` | Dedicated state field & event pair | Prevents operators from receiving misleading "service down" or "threshold exceeded" pages when the real fault is a missing log file or unreachable Node Exporter. |
| Per-channel delivery queues in SQLite | `channel_name` dimension in `pending_alert_deliveries` | Guarantees channel independence (Telegram keeps working during Discord outages) and restart durability without introducing Redis/RabbitMQ. |
| Default-private public status exposure | `public: false` default for `log`, `host`, and `urlEnv` | Fail-closed posture ensures internal infrastructure cannot accidentally leak on a public status page. |

---

## 7. Permanent Architectural Rules

1. **Monitors never send notifications** — they return normalized `CheckResult` objects.
2. **Discord/Telegram adapters never run monitoring logic** — they deliver decided `AlertEvent`s or read current state.
3. **Alert Policy owns alert decisions** — delivery services only transport and retry decided events.
4. **Configuration is declarative** — adding/removing targets never requires TypeScript edits.
5. **State is strictly isolated per target** — one failing target never corrupts or blocks another.
6. **Public API is strictly read-only and sanitized** — no admin mutations, no internal URLs, logs, errors, or secrets.
7. **Secrets live exclusively in environment variables** — never in source code, committed config, or logs.

---

## 8. Project Structure

```text
.github/workflows/ci.yml        GitHub Actions CI (typecheck, test, build)
config/
  targets.example.json          Public example configuration (versioned)
  targets.json                  Local configuration (git-ignored)
docs/
  images/                       Cover artwork and real status page screenshots
  API.md                        Public HTTP API reference
  ARCHITECTURE.md               System architecture and design decisions
  CONFIGURATION.md              Configuration and secrets workflow
  DEPLOYMENT.md                 Production deployment guide (Docker + HTTPS)
  INSTALLATION.md               Local and Docker setup guide
  OPERATIONS.md                 Operations, backups, retention, troubleshooting
  PROGRESS.md                   Historical development log
  PROJECT_BLUEPRINT.md          Original specification
src/
  commands/                     Pure /status formatting and /pause + /resume control
  config/                       Schema validation, loader, and hot-reloader
  discord/                      Discord bot and webhook notifier
  http/                         Read-only HTTP server, public DTOs, status page UI
  logs/                         Incremental log monitor with tail-fingerprint rotation
  monitoring/                   Scheduler, dispatcher, HTTP/SSL monitors, state store,
                                alert policy, multi-channel alert delivery, parser
  notifications/                Telegram sender and multi-channel resolver
  storage/                      SQLite database, migrations, and repository
  system/                       Host monitor (Node Exporter)
  types/                        Shared domain types
  utils/                        Formatting helpers
  index.ts                      Application entry point and lifecycle orchestration
tests/                          Automated test suite (node:test via tsx)
```
