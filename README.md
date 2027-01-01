<p align="center">
  <img src="docs/images/monitora-cover.svg" alt="Monitora conceptual overview: central monitoring engine observing services and dispatching alerts" width="680">
</p>

<h1 align="center">Monitora</h1>

<p align="center">
  A resilient, zero-bloat monitoring service built with Node.js 22, strict TypeScript, native SQLite persistence, multi-channel alerting (Discord &amp; Telegram), and a built-in public status page.
</p>

---

## Table of contents

- [Overview](#overview)
- [Web Control Panel & Public Status Page](#public-status-page)
- [Features](#features)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Requirements](#requirements)
- [Installation and execution](#installation-and-execution)
- [Configuration](#configuration)
- [Alert channels](#alert-channels)
- [SQLite persistence and retention](#sqlite-persistence-and-retention)
- [Known limitations](#known-limitations)
- [Technical summary](#technical-summary)
- [Documentation](#documentation)

---

## Overview

Monitora watches web endpoints, TLS certificates, log files, and host metrics defined declaratively in a single JSON configuration file (`config/targets.json`). Each target runs in its own isolated loop, persists state and history in local SQLite, dispatches deduplicated alerts with retries to Discord and/or Telegram, and optionally exposes a hardened read-only HTTP API and responsive public status page.

It is engineered for personal infrastructure, side projects, and small teams that need genuine reliability (crash recovery, log rotation handling, retry queues, TLS expiration warnings, and public uptime visibility) without deploying a heavy Prometheus + Alertmanager + Grafana + Postgres stack.

---

## Public status page

Monitora includes **two complementary web interfaces** served on the same `node:http` server:

1. **Admin Web Control Panel (`/panel/`, with `/admin` redirecting to `/panel/`)**: A dark-first React + TypeScript + Tailwind CSS + shadcn/ui + Recharts observability console to visually manage services (`http`, `ssl`, `log`, `host`), inspect live incidents, analyze metrics & history, configure encrypted Discord/Telegram integrations and the Discord Bot, tune runtime settings, stream redacted operational logs via SSE, and inspect system health — without manually editing JSON or `.env` files. See [`docs/WEB_PANEL.md`](docs/WEB_PANEL.md).
2. **Public Status Page (`/` and `/status`)**: An optional, self-contained read-only public status page (`GET /`, `GET /api/status`, `GET /api/services/:id/latency`, `GET /api/incidents`) displaying overall system health, per-service 24h / 7d / 30d uptime metrics, 30-day daily availability bars, an interactive SVG response-latency chart, and sanitized incident history — with zero external CDNs and strict server-side sanitization so internal URLs, logs, errors, and tokens are never exposed.

### Desktop view

<p align="center">
  <img src="docs/images/status-page-desktop.png" alt="Monitora live public status page on desktop showing system health, 30-day uptime bars, response latency chart, and incident history" width="820">
</p>

### Mobile view

<p align="center">
  <img src="docs/images/status-page-mobile.png" alt="Monitora live public status page on mobile showing responsive stacked KPI cards, service availability bars, and latency chart" width="360">
</p>

<sub>Captured directly from a running Monitora instance serving real SQLite-backed data via headless Chromium.</sub>

---

## Features

### Monitoring engines

- **HTTP monitoring (`http`)**: Checks `http://` and `https://` endpoints without following redirects (`2xx`/`3xx` healthy), cancels unread response bodies, enforces per-target timeouts, and sanitizes connection/DNS/TLS errors.
- **SSL certificate monitoring (`ssl`)**: Inspects live TLS certificates and chains via `node:tls`, tracks expiration dates with configurable warning lead time (`warnDaysBeforeExpiry`), sends at most one alert per day per target/condition (persisted in SQLite), detects renewals (`SSL_RECOVERED`), and separates transport failures (`CHECK_ERROR`) from actual certificate issues (`expiring_soon`, `expired`, `invalid`).
- **Incremental log monitoring (`log`)**: Reads only newly appended bytes (capped per cycle), persists offsets in SQLite, detects rotation and `copytruncate` using both 64-bit string inodes and a 64-byte tail fingerprint (handling Linux inode reuse safely), and matches configurable substring patterns.
- **Host metrics monitoring (`host`)**: Scrapes Prometheus Node Exporter `/metrics` for CPU, memory, and disk usage against configurable thresholds, persisting CPU counter baselines in SQLite so calculations survive restarts.

### State management and alerting reliability

- **Accurate outage tracking**: Per-target state machine (`UNKNOWN`, `UP`, `DOWN`) with configurable `failureThreshold` and `recoveryThreshold`. Records `firstFailureAt` on the initial failure so reported recovery downtime reflects true outage duration.
- **Check errors vs. service outages**: Missing log files, permission errors, unreachable Node Exporter instances, and TLS transport failures emit dedicated `CHECK_ERROR` and `CHECK_RECOVERED` alerts instead of false `DOWN`, `HOST_THRESHOLD`, or `LOG_MATCH` notifications.
- **Log cooldown accumulation**: Log matches occurring during cooldown are accumulated per pattern and flushed as a structured cooldown summary (`LOG_MATCH` with `isCooldownSummary: true`) when the cooldown window expires, preventing silent event loss.
- **Reliable multi-channel alert delivery**: Independent delivery queues for **Discord** and optional **Telegram** with exponential backoff (`1s → 2s → 4s`), HTTP `429 Retry-After` handling, fail-fast on permanent errors (`400`/`401`/`403`/`404`), deduplication, opposite-event cancellation (`DOWN`↔`RECOVERED`), and SQLite queue persistence across restarts.

### Operations, control, and developer experience

- **Configuration hot-reload**: Watches `config/targets.json` (plus `SIGHUP`), validates changes completely before applying, keeps the previous valid config on error, and updates target loops differentially without restarting unrelated targets.
- **Optional Discord bot**: Provides `/status` (instant snapshot from state store) plus `/pause` and `/resume` (persisted in SQLite, restricted to Discord users with `ManageGuild` permission and audit-logged).
- **Hardened Docker & CI**: Multi-stage Alpine `Dockerfile` running as non-root `USER node`, SQLite named volume, Docker `HEALTHCHECK`, graceful `SIGTERM`/`SIGINT` shutdown, and GitHub Actions CI (`typecheck`, `test`, `build`).

---

## Architecture

```mermaid
flowchart LR
    config[("config/targets.json")] --> loader["Config Loader &<br/>Schema Validator"]
    reloader["Config Reloader<br/>(watch + SIGHUP)"] --> loader
    loader --> scheduler["Scheduler<br/>(isolated target loops)"]
    scheduler --> dispatcher["Dispatcher"]
    dispatcher --> http["HTTP Monitor"]
    dispatcher --> ssl["SSL Monitor"]
    dispatcher --> log["Log Monitor"]
    dispatcher --> host["Host Monitor"]
    host -. "HTTP /metrics" .-> exporter[("Node Exporter")]
    http --> store["State Store"]
    ssl --> store
    log --> store
    host --> store
    store <--> sqlite[("SQLite WAL<br/>(node:sqlite)")]
    store --> policy["Alert Policy"]
    policy --> delivery["Alert Delivery Service<br/>(retry, dedup, channels)"]
    delivery <--> sqlite
    delivery --> discord["Discord Webhook"]
    delivery --> telegram["Telegram Bot API"]
    store --> api["Public HTTP API &<br/>Status Page"]
    sqlite --> api
    bot["Discord Bot<br/>(/status, /pause, /resume)"] --> store
    bot --> scheduler
    bot <--> sqlite
```

| Module | Location | Responsibility |
| --- | --- | --- |
| Entry point | [`src/index.ts`](src/index.ts) | Wires persistence, monitors, alert delivery, hot-reload, HTTP server, optional bot, and graceful shutdown. |
| Configuration | [`src/config/`](src/config/) | Schema validation, file/env loader, and atomic debounced hot-reloader. |
| Scheduler & dispatcher | [`src/monitoring/scheduler.ts`](src/monitoring/scheduler.ts), [`dispatch.ts`](src/monitoring/dispatch.ts) | Independent per-target loops, concurrency locking, differential hot-reload, and pause/resume control. |
| Monitors | [`src/monitoring/http-monitor.ts`](src/monitoring/http-monitor.ts), [`ssl-monitor.ts`](src/monitoring/ssl-monitor.ts), [`src/logs/`](src/logs/), [`src/system/`](src/system/) | Execute checks and return normalized `CheckResult` values without coupling to notification channels. |
| State & alert policy | [`src/monitoring/state-store.ts`](src/monitoring/state-store.ts), [`alert-policy.ts`](src/monitoring/alert-policy.ts) | Per-target state machine, downtime math, check errors, log cooldown summaries, and SSL daily alert limits. |
| Delivery & channels | [`src/monitoring/alert-delivery.ts`](src/monitoring/alert-delivery.ts), [`src/discord/notifier.ts`](src/discord/notifier.ts), [`src/notifications/`](src/notifications/) | Per-channel retry/backoff queues, deduplication, Discord embeds, and Telegram HTML notifications. |
| Persistence | [`src/storage/`](src/storage/) | Native `node:sqlite` database, WAL configuration, transactional migrations, SQL aggregations, and automatic retention pruning. |
| Public API & UI | [`src/http/`](src/http/) | Read-only `node:http` server, sanitized DTOs, rate limiting, security headers, and self-contained status page. |
| Discord bot | [`src/discord/bot.ts`](src/discord/bot.ts), [`src/commands/`](src/commands/) | Registers `/status`, `/pause`, and `/resume` with pure formatting and permission enforcement. |

Full architectural details and rationale live in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

---

## Tech stack

| Technology | Role |
| --- | --- |
| **Node.js 22 (`>= 22.13.0`)** | Runtime providing native `node:sqlite`, `node:http`, `node:tls`, `node:fs/promises`, and `fetch` — eliminating unnecessary third-party libraries. |
| **TypeScript (strict)** | End-to-end static typing with zero `any`. |
| **SQLite (WAL mode)** | Embedded local persistence via `node:sqlite` (`DatabaseSync`), transactional `PRAGMA user_version` migrations, and automated retention cleanup. |
| **`discord.js` 14** | Sole runtime dependency, powering Discord webhooks and the optional slash-command bot. |
| **Docker & Docker Compose** | Multi-stage Alpine builds (`development`, `build`, `production`) running as non-root `USER node`, paired with Node Exporter. |
| **`node:test` + `tsx`** | Fast, dependency-light automated test suite (offline local servers, synthetic X.509 certificates, and mocked gateways). |
| **GitHub Actions** | Automated CI running `npm ci`, `typecheck`, `test`, and `build` on every push and pull request. |

---

## Requirements

- **Docker execution (recommended):** Docker 24+ with Docker Compose v2 and Git (no host Node.js required).
- **Local execution:** Node.js `>= 22.13.0`, npm 10+, and Git.
- **Alert channel:** At least one Discord Webhook URL or Telegram Bot Token + Chat ID.

---

## Installation and execution

### Quick Start (Recommended — Guided Setup)

The fastest way to start locally on **Windows, macOS, or Linux** (requires Node.js `>= 22.13.0`):

```bash
git clone https://github.com/JoaoOliveira20/Monitora.git
cd Monitora
npm ci
npm --prefix web ci
npm run setup
npm run dev:all
```

What `npm run dev:all` starts for you in one command:

- **Backend API & Public Status Page:** `http://127.0.0.1:3000` (`http://127.0.0.1:3000/status`, defaulting `HTTP_PORT=3000` if unset).
- **Web Admin Panel (Vite HMR):** `http://127.0.0.1:5173/panel/` (proxying `/api`, `/health`, `/status`, and SSE `/api/admin/events` to the backend).
- For single-port production mode locally, run `npm run build:all` and `npm start`, then open `http://127.0.0.1:3000/panel/`.

#### Logging into the Web Admin Panel (`/panel/`)

Admin routes are protected even on `localhost`. On first boot without `MONITORA_ADMIN_TOKEN` in `.env`, Monitora automatically generates a 64-character token in `data/.admin-token`:

- **Windows (PowerShell) — copy token to clipboard:**
  ```powershell
  (Get-Content data\.admin-token -Raw).Trim() | Set-Clipboard
  ```
  *(or display it in the terminal with `Get-Content data\.admin-token`)*
- **macOS / Linux:**
  ```bash
  cat data/.admin-token
  ```
- **Docker Compose:**
  ```bash
  docker compose exec monitor cat /app/data/.admin-token
  ```
- **Or configure your own fixed token in `.env` (minimum 24 characters):**
  ```env
  MONITORA_ADMIN_TOKEN=replace-with-a-secret-token-with-at-least-24-chars
  ```

Paste the token on `http://127.0.0.1:5173/panel/` (or `http://127.0.0.1:3000/panel/` in single-port mode) and click **Entrar**. Your browser keeps an `HttpOnly` session cookie (8h sliding idle / 24h max).

What `npm run setup` does for you automatically:

- Creates (or safely updates) your local `.env` and `config/targets.json` without overwriting existing secrets or targets unless you ask it to.
- Walks you through setting the status page port (`3000`), alert channel (Discord Webhook, Telegram, both, or skip for later), optional Discord Bot, and your first website (HTTP + SSL).
- Optionally sends a live test notification to Discord to confirm your webhook works right away.
- `npm run dev` and `npm start` automatically load `.env` via Node's built-in `--env-file-if-exists=.env` flag.

Once started, open `http://127.0.0.1:3000` in your browser to view the live status page.

---

### Option B — Run with Docker Compose

1. Create your local configuration files (either run `npm run setup` if Node.js is installed, or copy the templates manually):
   ```bash
   cp .env.example .env
   cp config/targets.example.json config/targets.json
   ```
   Edit `.env` with your credentials and `config/targets.json` to enable your desired targets. Neither file is committed to Git.

2. Build and start the containers:
   ```bash
   docker compose build
   docker compose up -d
   docker compose logs -f monitor
   ```

By default, Docker Compose:

- Persists SQLite data in the `monitora_data` volume (`/app/data/monitora.db`).
- Exposes the status page only on `http://127.0.0.1:3000` (safe behind a reverse proxy).
- Starts `prom/node-exporter:v1.8.2` for host metrics.

To build the hardened production image:

```bash
docker build --target production -t monitora:latest .
```

See [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for a full Linux VPS + reverse proxy + HTTPS deployment guide.

### Validation and production build (local)

```bash
npm run typecheck
npm test
npm run build
npm start        # runs compiled dist/index.js and auto-loads .env
```

Detailed installation instructions (including Windows PowerShell tips and read-only host log volume mounts) are in [`docs/INSTALLATION.md`](docs/INSTALLATION.md).

---

## Configuration

Example `config/targets.json` showing all four target types (`http`, `ssl`, `log`, `host`) and multi-channel routing:

```json
{
  "version": 1,
  "defaults": {
    "intervalSeconds": 60,
    "timeoutMs": 5000,
    "failureThreshold": 2,
    "recoveryThreshold": 1,
    "cooldownSeconds": 900
  },
  "targets": [
    {
      "id": "public-website",
      "name": "Public Website",
      "type": "http",
      "enabled": true,
      "public": true,
      "url": "https://example.com",
      "method": "GET",
      "discordWebhookEnv": "DISCORD_WEBHOOK_MAIN",
      "telegramBotTokenEnv": "TELEGRAM_BOT_TOKEN",
      "telegramChatIdEnv": "TELEGRAM_CHAT_ID"
    },
    {
      "id": "public-website-ssl",
      "name": "Public Website SSL",
      "type": "ssl",
      "enabled": true,
      "public": true,
      "url": "https://example.com",
      "warnDaysBeforeExpiry": 14,
      "intervalSeconds": 3600,
      "discordWebhookEnv": "DISCORD_WEBHOOK_MAIN"
    },
    {
      "id": "app-error-log",
      "name": "Application Error Log",
      "type": "log",
      "enabled": true,
      "path": "/var/log/monitored/app.log",
      "patterns": ["ERROR", "FATAL"],
      "discordWebhookEnv": "DISCORD_WEBHOOK_MAIN"
    },
    {
      "id": "primary-host",
      "name": "Primary Host",
      "type": "host",
      "enabled": true,
      "metricsUrl": "http://node-exporter:9100/metrics",
      "diskMountpoint": "/",
      "cpuThresholdPercent": 85,
      "memoryThresholdPercent": 90,
      "diskThresholdPercent": 85,
      "discordWebhookEnv": "DISCORD_WEBHOOK_MAIN"
    }
  ]
}
```

Secrets never live inside `config/targets.json` — targets only reference environment variable names. Edits to `config/targets.json` are hot-reloaded automatically without restarting the service. See [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md) for the complete schema and environment variable reference.

---

## Alert channels

Each target can notify **Discord**, **Telegram**, or **both** simultaneously (with independent retry queues):

- **Discord Webhooks (alerts)**: Sends notifications to a channel. Create a webhook in *Channel Settings → Integrations → Webhooks*, paste the URL into `DISCORD_WEBHOOK_MAIN` in `.env`, and reference it via `"discordWebhookEnv": "DISCORD_WEBHOOK_MAIN"`.
- **Discord Bot (optional — `/status`, `/pause`, `/resume`)**: Separate from webhooks. Set `DISCORD_TOKEN` and `DISCORD_CLIENT_ID` in `.env`, start Monitora once to read the server ID printed automatically in the startup logs, and copy it into `DISCORD_GUILD_ID` so commands register instantly. Only members with **Manage Server (`ManageGuild`)** can pause or resume monitoring.
- **Telegram (optional)**: Create a bot via `@BotFather`, retrieve your `chat_id` via `getUpdates`, store `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`, and reference them in `config/targets.json`. Telegram is completely optional — Monitora runs normally with Discord only or Telegram only.

For a beginner-friendly, click-by-click setup walkthrough (including how to get every token, webhook URL, Guild ID, and Telegram Chat ID), see [`docs/CONFIGURATION.md#alert-channel-setup-step-by-step`](docs/CONFIGURATION.md#alert-channel-setup-step-by-step).

---

## SQLite persistence and retention

Monitora stores operational state in a local SQLite database (`MONITORA_DB_PATH`, defaulting to `data/monitora.db` locally and `/app/data/monitora.db` in Docker):

- **What is persisted**: Target states (including pending log summaries and check errors), timestamped check history, incident timeline, log read offsets (64-bit string inode + 64-byte tail fingerprint), CPU counter baselines, pending alert retry queues per channel, delivered alert deduplication keys, SSL daily alert markers, and paused targets.
- **Reliability settings**: `WAL` journal mode, `synchronous=NORMAL`, `busy_timeout=5000`, `PRAGMA quick_check` startup verification, transactional `PRAGMA user_version` migrations, and `wal_checkpoint(TRUNCATE)` on graceful shutdown.
- **Automatic retention**: Check history and deduplication keys are pruned after `MONITORA_HISTORY_RETENTION_DAYS` days (default **`35` days**, supporting 24h / 7d / 30d status page stats with a 5-day safety buffer). Resolved incidents are kept for at least **90 days**. Pruning runs automatically on startup and every 6 hours.

See [`docs/OPERATIONS.md`](docs/OPERATIONS.md) for online backup instructions (`VACUUM INTO`) and troubleshooting.

---

## Known limitations

- **Single-node architecture**: Monitora uses embedded local SQLite and is designed for single-instance deployments rather than multi-node active-active clusters.
- **Environment variable reload requires restart**: While `config/targets.json` supports live hot-reload, changing secrets or server ports in `.env` requires restarting the process or container.
- **Log line redaction**: When a `log` target matches a pattern, the matching line (truncated) is included in alert notifications. Choose patterns carefully and keep credentials out of monitored application logs.
- **Docker Desktop host metrics**: On Windows and macOS, `node-exporter` reports metrics from Docker Desktop's Linux VM rather than the physical host OS.
- **No built-in TLS termination**: In production, place Monitora behind a reverse proxy such as Caddy or Nginx for HTTPS termination (documented in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)).

---

## Technical summary

This section highlights the engineering work performed to evolve Monitora from an in-memory MVP into a resilient, production-minded monitoring service.

### Problems identified and fixed

1. **Inaccurate outage duration (`firstFailureAt` overwritten)**: `StateStore` previously cleared `firstFailureAt` when a failure occurred while `UP`, causing reported downtime upon recovery to undercount real outage duration. Fixed to preserve the first consecutive failure timestamp until confirmed `UP` recovery.
2. **Fragile inode-only log rotation detection**: Relying solely on inode numbers misses `copytruncate` rotations and Linux inode reuse. Upgraded `LogMonitor` to open descriptors atomically (`open` + `handle.stat({ bigint: true })`), store 64-bit string inodes (avoiding `ERR_OUT_OF_RANGE` on 64-bit NTFS/XFS filesystems), and compare a 64-byte hex tail fingerprint before reading.
3. **False alerts on monitor execution failures**: Missing log files, permission errors, and unreachable Node Exporter endpoints previously triggered misleading service failure alerts. Separated check execution failures into `CHECK_ERROR` / `CHECK_RECOVERED` events.
4. **Silent event loss during log cooldown**: Log matches occurring during cooldown were previously dropped. Implemented per-pattern accumulation with atomic snapshot draining (`takePendingLogSummary`) flushed as a cooldown summary (`LOG_MATCH`) after cooldown expires.
5. **Lost alerts on Discord outages**: Failed webhook calls previously marked alerts as sent and dropped them. Built `AlertDeliveryService` with exponential backoff, `429 Retry-After` support, fail-fast on permanent `4xx` errors, deduplication, opposite-event cancellation, post-confirmation `recordAlertSent`, and SQLite persistence across restarts.
6. **Dependency vulnerabilities**: Audited and resolved 2 high-severity transitive vulnerabilities (`undici`, `ws`) via `npm audit fix` (0 known vulnerabilities).

### Key architectural decisions

- **Zero new runtime dependencies**: Used Node 22 built-ins (`node:sqlite`, `node:http`, `node:tls`, native `fetch`) rather than adding Express, `better-sqlite3`, or Telegram SDKs — keeping Docker images small, startup fast, and supply-chain risk minimal.
- **SQL-side time-bucket aggregation**: 7-day and 30-day latency charts aggregate directly in SQLite to a bounded 120 points instead of loading tens of thousands of rows into Node.js memory.
- **Fail-closed public API surface**: Public exposure defaults to `false` for `log`, `host`, and `urlEnv` targets, strips all internal URLs/errors/stack traces, enforces strict CSP without external assets, and protects against abuse with bounded per-IP rate limiting and micro-caching.
- **Independent multi-channel delivery lanes**: Discord and Telegram queues are isolated per channel in SQLite so an outage in one provider never delays or suppresses alerts on the other.

### Key engineering challenges solved

- **Windows/NTFS 64-bit inodes with `node:sqlite`**: Standard JS `Number` overflows 64-bit filesystem inodes (`> 2^53 - 1`), causing `node:sqlite` `ERR_OUT_OF_RANGE`. Resolved by reading `BigInt` stats and storing inodes as `TEXT` in SQLite.
- **TLS SNI compliance and full-chain validation**: IPv4/IPv6 literal targets cannot be passed as RFC 6066 SNI hostnames (`ERR_TLS_CERT_ALTNAME_INVALID`), and Node 22 wraps connection errors in `AggregateError`. Built custom certificate chain walking, IPv6 bracket normalization, and recursive error code extraction, verified with pure-Node synthetic X.509 RSA-2048 certificates in offline tests.
- **Race-free hot-reload and pause/resume**: Prevented overlapping checks for the same target during rapid pause/resume or config edits via `inFlightByTarget` synchronization and immediate differential loop wakeup.

---

## Documentation

- [`docs/WEB_PANEL.md`](docs/WEB_PANEL.md) — Admin Web Control Panel modules, authentication, and real-time SSE updates
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — System architecture, module boundaries, and design decisions
- [`docs/INSTALLATION.md`](docs/INSTALLATION.md) — Local (`npm run dev:all` / `build:all`) and Docker Compose setup
- [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md) — Environment variables, target schema, runtime vs. restart settings, and hot-reload
- [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) — Discord Webhooks, Discord Bot, Telegram, encrypted secret storage, and alert delivery
- [`docs/API.md`](docs/API.md) — Public read-only API and protected `/api/admin/*` + SSE contracts
- [`docs/SECURITY.md`](docs/SECURITY.md) — Local auth, CSRF/Host/Origin guards, AES-256-GCM vault, SSRF DNS pinning, and log path sandboxing
- [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) — Local backend + frontend development workflow, structure, and verification commands
- [`docs/OPERATIONS.md`](docs/OPERATIONS.md) — Graceful shutdown, backups, retention tuning, and troubleshooting
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — Reproducible Linux VPS + Docker + HTTPS reverse-proxy deployment guide
- [`docs/TECHNICAL_AUDIT.md`](docs/TECHNICAL_AUDIT.md) — Independent multi-agent technical audit report, fixes, and residual risks
- [`docs/PROGRESS.md`](docs/PROGRESS.md) — Historical development log
- [`docs/PROJECT_BLUEPRINT.md`](docs/PROJECT_BLUEPRINT.md) — Original project specification
