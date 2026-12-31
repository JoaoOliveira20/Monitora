# Configuration Guide

This document explains how Monitora configuration works, how public templates differ from local installation files, and how every environment variable and target option behaves.

---

## Public Templates vs. Local Configuration

Monitora strictly separates public templates (versioned in Git) from installation-specific files (git-ignored):

| File | Versioned? | Purpose |
| --- | --- | --- |
| `.env.example` | **Yes (public)** | Documents all supported environment variables with empty or placeholder values. |
| `config/targets.example.json` | **Yes (public)** | Valid template demonstrating all four target types (`http`, `log`, `host`, `ssl`). All example targets ship with `enabled: false`. |
| `.env` | **No (local)** | Holds real secrets (Discord webhooks, bot token, Telegram credentials, private URLs). Listed in `.gitignore`. |
| `config/targets.json` | **No (local)** | Your actual monitored services and thresholds. Listed in `.gitignore`. |

Create your local files from the templates after cloning:

```bash
cp .env.example .env
cp config/targets.example.json config/targets.json
```

---

## Secrets Management

Secrets **never** belong in `config/targets.json` or any versioned file:

- `config/targets.json` references environment variable **names** (`discordWebhookEnv`, `telegramBotTokenEnv`, `telegramChatIdEnv`, `urlEnv`), never raw values.
- The actual values live only in `.env` (or container runtime secrets).
- At startup (and during hot-reload), Monitora verifies that every environment variable referenced by an `enabled: true` target exists and is non-empty.

---

## Environment Variables (`.env`)

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `NODE_ENV` | No | `development` (`production` in prod image) | Runtime environment identifier. |
| `MONITOR_NAME` | No | `Monitora` | Display name shown in startup logs, `/status`, and the public status page. |
| `MONITORA_CONFIG_PATH` | No | `config/targets.json` | Path to the JSON targets file. |
| `MONITORA_DB_PATH` | No | `data/monitora.db` (`/app/data/monitora.db` in Docker) | Path to the local SQLite database file. |
| `MONITORA_HISTORY_RETENTION_DAYS` | No | `35` | Check history and dedup key retention in days (`1`–`365`). Resolved incidents are retained for at least 90 days. |
| `HTTP_PORT` | No | *(disabled locally; `3000` in Compose)* | TCP port (`1`–`65535`) for the read-only HTTP API and public status page. Leave empty to run headless. |
| `HTTP_HOST` | No | `127.0.0.1` (`0.0.0.0` in Docker) | Interface address the HTTP server binds to. |
| `HTTP_TRUST_PROXY` | No | `false` | Set to `true` only behind a trusted reverse proxy so rate limiting reads the proxy-appended `X-Forwarded-For` address. |
| `MONITORA_HTTP_BIND` | No | `127.0.0.1` | Host IP used by `docker-compose.yml` when publishing `HTTP_PORT`. |
| `DISCORD_WEBHOOK_*` | If referenced | — | Full Discord webhook URL referenced by a target's `discordWebhookEnv`. You may define multiple variables for different channels. |
| `DISCORD_TOKEN` | Only for bot | — | Discord bot token enabling `/status`, `/pause`, and `/resume`. |
| `DISCORD_CLIENT_ID` | Only for bot | — | Discord application ID used to register slash commands. |
| `DISCORD_GUILD_ID` | No | — | If set, slash commands register immediately in that guild and `/pause`/`/resume` are restricted to that guild. If empty, commands register globally (up to ~1h propagation). |
| `TELEGRAM_BOT_TOKEN` | If referenced | — | Optional Telegram Bot API token referenced by a target's `telegramBotTokenEnv`. |
| `TELEGRAM_CHAT_ID` | If referenced | — | Optional Telegram target chat/channel ID referenced by a target's `telegramChatIdEnv`. |

---

## `config/targets.json` Reference

Top-level structure:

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
  "targets": []
}
```

### Common Target Fields

| Field | Required | Description |
| --- | --- | --- |
| `id` | Yes | Unique target identifier used for state tracking, SQLite records, `/pause`, and API routes. |
| `name` | Yes | Human-readable name displayed in alerts, `/status`, and the status page. |
| `type` | Yes | One of `"http"`, `"log"`, `"host"`, or `"ssl"`. |
| `enabled` | Yes | Boolean flag to enable or disable a target without removing it. |
| `public` | No | Controls visibility on the public status page and HTTP API. Defaults to `true` for `http`/`ssl` targets with a literal `url`, and `false` for `log`, `host`, and `urlEnv` targets. |
| `intervalSeconds` | No | Seconds between checks (inherits from `defaults`). |
| `timeoutMs` | No | Per-check timeout in milliseconds (inherits from `defaults`). |
| `failureThreshold` | No | Consecutive failures before transitioning `UP → DOWN` (applies to `http` and `host`). |
| `recoveryThreshold` | No | Consecutive successes before transitioning `DOWN → UP` (applies to `http` and `host`). |
| `cooldownSeconds` | No | Minimum interval between repeated alerts while an issue persists. For `log` targets, matches during cooldown are accumulated and flushed as a summary when the window expires. |
| `discordWebhookEnv` | At least one channel | Name of the environment variable holding the Discord webhook URL. |
| `telegramBotTokenEnv` | Pair with `telegramChatIdEnv` | Name of the environment variable holding the Telegram bot token. |
| `telegramChatIdEnv` | Pair with `telegramBotTokenEnv` | Name of the environment variable holding the Telegram chat ID. |

Every target must configure at least one notification channel (`discordWebhookEnv`, `telegramBotTokenEnv` + `telegramChatIdEnv`, or both).

### `type: "http"`

| Field | Required | Description |
| --- | --- | --- |
| `url` | One of `url` or `urlEnv` | `http://` or `https://` URL to check. |
| `urlEnv` | One of `url` or `urlEnv` | Environment variable name holding an internal or sensitive URL. |
| `method` | No | HTTP method (`GET` by default). |

### `type: "ssl"`

| Field | Required | Description |
| --- | --- | --- |
| `url` | One of `url` or `urlEnv` | `https://` URL whose TLS certificate will be verified. |
| `urlEnv` | One of `url` or `urlEnv` | Environment variable name holding an `https://` URL. |
| `warnDaysBeforeExpiry` | No | Days before expiration to trigger a warning (`1`–`365`, default `14`). |

Alerts are rate-limited to at most once per 24 hours per target and condition (`expiring_soon`, `expired`, `invalid`), persisted in SQLite. Connection or TLS handshake failures emit `CHECK_ERROR` rather than false certificate alerts.

### `type: "log"`

| Field | Required | Description |
| --- | --- | --- |
| `path` | Yes | Path to the log file inside the container or host process. |
| `patterns` | Yes | Non-empty list of plain substring patterns (case-sensitive). |

Monitora reads incrementally from the end of the file on first sight, tracks both inode (64-bit string safe) and a 64-byte tail fingerprint to detect log rotation/truncation even when inodes are reused, and persists read offsets in SQLite.

### `type: "host"`

| Field | Required | Description |
| --- | --- | --- |
| `metricsUrl` | Yes | `http://` or `https://` URL of a Prometheus Node Exporter `/metrics` endpoint. |
| `diskMountpoint` | No | Filesystem mountpoint evaluated for disk usage (default `/`). |
| `cpuThresholdPercent` | At least one when enabled | CPU usage threshold (`> 0` up to `100`). |
| `memoryThresholdPercent` | At least one when enabled | Memory usage threshold (`> 0` up to `100`). |
| `diskThresholdPercent` | At least one when enabled | Disk usage threshold (`> 0` up to `100`). |

---

## Hot-Reload Behavior

Edits to `config/targets.json` are detected automatically (or via `SIGHUP`), validated completely before application, and applied differentially without restarting the process. Invalid edits are rejected safely while the previous configuration remains active.

---

## Maintaining Public Configuration Examples

`config/targets.example.json` and `.env.example` are part of Monitora's public contract. Whenever the schema, defaults, or environment variables change, both files and this document must be updated in the same change. `tests/config-examples.test.ts` automatically validates that `config/targets.example.json` parses cleanly against the real schema and that `.env.example` contains no real credentials.
