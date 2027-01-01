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

Create your local files automatically with the guided setup wizard:

```bash
npm run setup
```

Or copy the templates manually (useful for Docker-only hosts):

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
| `MONITORA_ADMIN_ENABLED` | No | `true` | Enables (`/panel/*`, `/api/admin/*`) or disables (`false` -> `404`) the Web Admin Panel and Admin API. |
| `MONITORA_ADMIN_TOKEN` | No (recommended in prod) | Auto-generated in `data/.admin-token` | Master admin token (at least 24 characters) for `/api/admin/auth/login` and `Authorization: Bearer`. Required if `NODE_ENV=production` and `HTTP_TRUST_PROXY=true`. |
| `MONITORA_SECRET_KEY` | No | Auto-generated in `data/.secret-key` | 64-hex-character (32-byte) AES-256-GCM master key used to encrypt Web Panel integration secrets in SQLite. |
| `MONITORA_ALLOWED_HOSTS` | No | *(loopback only)* | Comma-separated additional `Host` header hostnames allowed to access `/panel/*` and `/api/admin/*` (anti-DNS-rebinding). |
| `MONITORA_ALLOW_PRIVATE_TARGETS` | No | `false` | Set to `true` to allow monitoring RFC1918/loopback targets (cloud metadata ranges remain unconditionally blocked). |
| `MONITORA_ALLOWED_PRIVATE_HOSTS` | No | `node-exporter` (in Compose) | Comma-separated exact private hostnames/IPs allowed without enabling blanket private-network targets. |
| `MONITORA_ALLOWED_LOG_DIRS` | No | `./logs, /var/log/monitored` | Comma-separated absolute directories permitted for `type: "log"` targets. |
| `MONITORA_ALLOW_ADMIN_RESTART` | No | `false` | Set to `true` to enable controlled graceful shutdown via `POST /api/admin/system/restart` (intended for Docker/systemd supervisors). |

### Runtime vs. Restart-Required Settings

Settings managed through the Web Panel (`/panel/settings`) are separated into four explicit tiers:

1. **Runtime (applied immediately, no restart):** `monitorName`, `publicStatusEnabled`, `publicStatusTitle`, `historyRetentionDays`, `alertPreferences` (persisted in SQLite `app_settings`), `config/targets.json` `defaults` and `targets` (applied via atomic hot-reload), and global/target pause state.
2. **Restart-required (bootstrap environment):** `HTTP_PORT`, `HTTP_HOST`, `HTTP_TRUST_PROXY`, `MONITORA_CONFIG_PATH`, `MONITORA_DB_PATH`, `NODE_ENV`, and security policy flags. Displayed read-only in the Web Panel with restart instructions.
3. **Write-only secrets:** Discord Webhook URLs, Telegram tokens/chat IDs, Discord Bot token, and Admin Token. Encrypted at rest in SQLite or read from `.env` and never returned in API responses.
4. **Internal (non-exposed):** Encryption keys, arbitrary process environment variables, and raw `urlEnv` values.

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
| `integrationIds` | At least one channel | Array of SQLite-managed integration IDs created in the Web Panel (`/panel/integrations`), supporting Discord Webhooks and Telegram without editing `.env`. |
| `discordWebhookEnv` | At least one channel | Name of the environment variable holding the Discord webhook URL. |
| `telegramBotTokenEnv` | Pair with `telegramChatIdEnv` | Name of the environment variable holding the Telegram bot token. |
| `telegramChatIdEnv` | Pair with `telegramBotTokenEnv` | Name of the environment variable holding the Telegram chat ID. |

Every target must configure at least one notification channel (`integrationIds`, `discordWebhookEnv`, `telegramBotTokenEnv` + `telegramChatIdEnv`, or a combination of them).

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

## Alert Channel Setup (Step-by-Step)

You do **not** need to configure every integration. At minimum, configure **one** alert channel (a **Discord Webhook** is the fastest way to start — it takes less than 1 minute).

### Discord Webhook vs. Discord Bot (What is the difference?)

| Integration | Purpose | Required? | `.env` Variables |
| --- | --- | --- | --- |
| **Discord Webhook** | Sends alert messages (`DOWN`, `RECOVERED`, `LOG_MATCH`, `SSL_ALERT`, `HOST_THRESHOLD`) into a channel | Yes, if using Discord alerts | `DISCORD_WEBHOOK_MAIN` (or any custom `DISCORD_WEBHOOK_*` name) |
| **Discord Bot** | Connects to your server to answer `/status`, `/pause`, and `/resume` slash commands | **Optional** | `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID` |
| **Telegram Bot** | Sends alerts to a Telegram chat, group, or channel | **Optional** | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` |

> **Common confusion:** Configuring only `DISCORD_WEBHOOK_MAIN` sends alerts to Discord, but does **not** make `/status` work. Slash commands require the optional **Discord Bot** below.

---

### 1. Discord Webhook (Alerts in a Channel)

1. Open Discord and go to the server where you want to receive alerts.
2. Hover over the target text channel (for example, `#alerts`) and click the **gear icon (Edit Channel)**.
3. In the left sidebar, click **Integrations** → **Webhooks**.
4. Click **New Webhook** (or click an existing webhook if you already created one).
5. Optionally rename it (for example, `Monitora`) and click **Copy Webhook URL**.
6. Open your local `.env` file and paste the full URL after `DISCORD_WEBHOOK_MAIN=`:
   ```dotenv
   DISCORD_WEBHOOK_MAIN=https://discord.com/api/webhooks/REPLACE_ME
   ```
7. In `config/targets.json`, make sure your enabled targets reference that same variable name:
   ```json
   "discordWebhookEnv": "DISCORD_WEBHOOK_MAIN"
   ```
8. Save both files and start (or restart) Monitora.

> **Security:** Never share your webhook URL or commit `.env` to Git. Anyone with the URL can post messages to that channel.

---

### 2. Discord Bot (Optional — `/status`, `/pause`, `/resume`)

Skip this section if you only want alert notifications. Follow these steps if you also want to check live status or pause/resume monitoring directly from Discord:

1. **Create the application:**
   - Go to the [Discord Developer Portal](https://discord.com/developers/applications) and sign in.
   - Click **New Application**, give it a name (for example, `Monitora`), and click **Create**.
2. **Copy the Application ID (`DISCORD_CLIENT_ID`):**
   - In the left menu, open **General Information**.
   - Click **Copy** under **Application ID** and paste it into `.env`:
     ```dotenv
     DISCORD_CLIENT_ID=your-application-id
     ```
3. **Generate the Bot Token (`DISCORD_TOKEN`):**
   - In the left menu, open **Bot**.
   - Click **Reset Token** (and confirm if asked), then click **Copy**.
   - Paste it into `.env`:
     ```dotenv
     DISCORD_TOKEN=your-bot-token
     ```
   - *(You do **not** need to enable any Privileged Gateway Intents — Monitora uses only the minimal `Guilds` intent.)*
4. **Invite the bot to your Discord server:**
   - In the left menu, open **OAuth2** → **URL Generator**.
   - Under **Scopes**, check both **`bot`** and **`applications.commands`**.
   - Copy the **Generated URL** at the bottom, open it in your browser, select your Discord server, and click **Authorize**.
5. **Get your Server ID automatically (`DISCORD_GUILD_ID`):**
   - Start Monitora once with `DISCORD_TOKEN` and `DISCORD_CLIENT_ID` filled in.
   - Look at Monitora's startup logs — it automatically prints every server the bot is connected to:
     ```text
     Discord bot ready as Monitora#1234
     Connected to 1 guild(s): My Server (123456789012345678)
     ```
   - Copy the number in parentheses into `.env`:
     ```dotenv
     DISCORD_GUILD_ID=123456789012345678
     ```
   - Restart Monitora. Setting `DISCORD_GUILD_ID` registers `/status`, `/pause`, and `/resume` **instantly** in that server (without it, Discord uses global registration, which can take up to ~1 hour to appear).
6. **Command permissions:**
   - `/status` can be used by members inside the authorized server.
   - `/pause` and `/resume` require the Discord **Manage Server (`ManageGuild`)** or **Administrator** permission (and never work in DMs).

---

### 3. Telegram Alerts (Optional Second Channel)

You can use Telegram instead of Discord or alongside Discord (each channel has its own independent retry queue):

1. **Create a Telegram bot (`TELEGRAM_BOT_TOKEN`):**
   - Open Telegram, search for **`@BotFather`**, and start a chat.
   - Send `/newbot`, choose a display name and a username ending in `bot` (for example, `my_monitora_bot`).
   - Copy the **HTTP API token** `@BotFather` sends you and paste it into `.env`:
     ```dotenv
     TELEGRAM_BOT_TOKEN=123456789:REPLACE_WITH_YOUR_BOT_TOKEN
     ```
2. **Find your Chat ID (`TELEGRAM_CHAT_ID`):**
   - Send any message (for example, `hello`) to your new bot in Telegram — or add the bot to a group/channel and post a message there.
   - Open this address in your browser (replacing `<YOUR_TOKEN>` with your real token):
     ```text
     https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates
     ```
   - Look for `"chat":{"id":...}` in the JSON response:
     - Private chat: a positive number (for example, `987654321`).
     - Group or channel: a negative number (for example, `-1001234567890`).
   - Paste that ID into `.env`:
     ```dotenv
     TELEGRAM_CHAT_ID=987654321
     ```
3. **Enable Telegram on a target:**
   - In `config/targets.json`, add both variable names to any target that should notify Telegram:
     ```json
     "telegramBotTokenEnv": "TELEGRAM_BOT_TOKEN",
     "telegramChatIdEnv": "TELEGRAM_CHAT_ID"
     ```
4. Restart Monitora so the new `.env` values are loaded.

---

### Quick Configuration Troubleshooting

- **Monitora exits at startup saying `environment variable "DISCORD_WEBHOOK_MAIN" ... is not set`:**
  - Make sure `.env` exists and has a value after `DISCORD_WEBHOOK_MAIN=`.
  - If running outside Docker, remember that Node.js does not load `.env` unless you pass `--env-file=.env` (see [`INSTALLATION.md`](INSTALLATION.md#4-run-locally-without-docker)).
- **The `/status` command does not respond in Discord:**
  - Check that `DISCORD_TOKEN` and `DISCORD_CLIENT_ID` are set in `.env` (a webhook alone does not run the bot).
  - If you just started the bot without `DISCORD_GUILD_ID`, copy the server ID printed in the startup logs into `DISCORD_GUILD_ID` and restart Monitora.
- **I edited `.env`, why didn't it apply automatically?**
  - Only `config/targets.json` is hot-reloaded live. Changes to `.env` always require restarting Monitora.

---

## Hot-Reload Behavior

Edits to `config/targets.json` are detected automatically (or via `SIGHUP`), validated completely before application, and applied differentially without restarting the process. Invalid edits are rejected safely while the previous configuration remains active.

---

## Maintaining Public Configuration Examples

`config/targets.example.json` and `.env.example` are part of Monitora's public contract. Whenever the schema, defaults, or environment variables change, both files and this document must be updated in the same change. `tests/config-examples.test.ts` automatically validates that `config/targets.example.json` parses cleanly against the real schema and that `.env.example` contains no real credentials.
