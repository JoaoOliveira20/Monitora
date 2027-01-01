# Integrations & Notifications

Monitora delivers alerts through independent per-channel retry queues (`AlertDeliveryService`) and exposes interactive slash commands through the optional Discord Bot. Both the Web Panel and the monitoring engine share a single source of truth (`IntegrationRegistry` + `config/targets.json` + SQLite).

---

## Channel Storage Model

Monitora supports two seamless sources for notification channels:

1. **Web Panel Managed Integrations (`source: "stored"`):**
   - Created and managed in `/panel/integrations` or via `/api/admin/integrations`.
   - Stored in SQLite (`integrations` table) with secrets encrypted at rest via **AES-256-GCM** (`node:crypto`) using `MONITORA_SECRET_KEY` or an auto-generated `data/.secret-key` (`0600` on POSIX) stored outside SQLite.
   - Referenced by targets via `integrationIds: ["..."]` in `config/targets.json`.
   - Take effect immediately without restarting Monitora.
2. **Environment Variable Integrations (`source: "env"`, read-only in UI):**
   - Existing `DISCORD_WEBHOOK_*`, `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`, and `DISCORD_TOKEN` + `DISCORD_CLIENT_ID` variables in `.env` are automatically discovered and displayed as read-only integrations.
   - Referenced by targets via `discordWebhookEnv`, `telegramBotTokenEnv`, and `telegramChatIdEnv`.

A target is valid when it references at least one integration (`integrationIds`, `discordWebhookEnv`, or `telegramBotTokenEnv` + `telegramChatIdEnv`), and can send to **multiple channels simultaneously** with isolated delivery queues (`discord:<id>`, `telegram:<id>`, `discord`, `telegram`).

---

## Discord Webhooks

- **Creation:** Open `/panel/integrations` → **Discord Webhooks** → **Novo Webhook**. Enter a friendly name and paste the Discord Webhook URL (`https://discord.com/api/webhooks/...`).
- **Write-only secrets:** After saving, the URL is encrypted at rest and **never returned** by the API. Only a non-sensitive masked hint is displayed.
- **Validation:** Only official Discord hosts (`discord.com`, `ptb.discord.com`, `canary.discord.com`, `discordapp.com`) over HTTPS with valid webhook paths are accepted.
- **Testing & Assignment:** Use **Testar envio** to send a real verification embed and **Atribuir Serviços** to attach or detach targets atomically.

---

## Discord Bot (`/status`, `/pause`, `/resume`)

The Discord Bot remains an integral part of Monitora and shares the exact same `StateStore`, `TargetsConfigService`, and `MonitoringController` as the Web Panel:

- `/status`: Displays instant live status for all enabled targets (including pause state and dynamic monitor name).
- `/pause [target]`: Suspends checks and alerts globally or for a single target (persisted in SQLite and immediately reflected in the Web Panel via SSE). Requires Discord `ManageGuild` (or `Administrator`) permission; DMs are disabled.
- `/resume [target]`: Resumes checks and alerts and syncs immediately with the Web Panel.

### Live Configuration via Web Panel

You can configure `enabled`, `clientId`, `guildId`, and `token` (write-only) in `/panel/integrations` → **Discord Bot**. `DiscordBotManager` reconnects in-process without restarting Node.js. If no database configuration exists, Monitora automatically falls back to `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, and `DISCORD_GUILD_ID` from `.env`.

---

## Telegram

- Create one or more named Telegram integrations in `/panel/integrations` → **Telegram** with a Bot Token (from `@BotFather`) and Chat ID.
- Both values are stored encrypted at rest (write-only) and validated strictly before saving.
- All Telegram API requests are hardcoded to `https://api.telegram.org` with `redirect: "manual"`.
- Supports live test messages (`POST /api/admin/integrations/:id/test`) and visual service assignment.

---

## Alert Delivery & Preferences

- **Retry & Backoff:** Transient errors retry with exponential backoff (`1s → 2s → 4s`), honoring HTTP `429 Retry-After` up to 60 seconds and persisting pending retries in SQLite across restarts.
- **Permanent Failure Cooldown:** Permanent `4xx` errors fail fast and enter a configurable suppression cooldown (`alertPreferences.permanentFailureCooldownMinutes`, configurable at runtime in `/panel/settings`).
- **Check Error Muting:** `alertPreferences.muteCheckErrors` lets you suppress `CHECK_ERROR` / `CHECK_RECOVERED` alerts globally at runtime without disabling service outage alerts.
- **Delivery History:** Every real alert and integration test is recorded in `notification_history` (with secrets redacted) and visible in `/panel/integrations` and incident timelines.
