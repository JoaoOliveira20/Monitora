# Monitora Web Panel

The Monitora Web Panel is a dark-first observability and administration console served directly by Monitora at `/panel/` (with `/admin` redirecting to `/panel/`), built with React, TypeScript, Vite, Tailwind CSS, shadcn/ui, TanStack Query, React Hook Form, Zod, Lucide React, Sonner, and Recharts.

It works side-by-side with the **Public Status Page** (`/status`) and the **Discord Bot** (`/status`, `/pause`, `/resume`), sharing the exact same backend, SQLite database, monitoring engine, and `config/targets.json` configuration.

---

## Accessing the Panel

- **Development (single command):**
  ```bash
  npm run dev:all
  ```
  - Web Panel (Vite HMR): `http://127.0.0.1:5173/panel/`
  - Backend API & Public Status Page: `http://127.0.0.1:3000/status`
- **Production / Built single-port mode:**
  ```bash
  npm run build:all
  HTTP_PORT=3000 npm start
  ```
  - Web Panel: `http://127.0.0.1:3000/panel/`
  - Public Status Page: `http://127.0.0.1:3000/status`

### Local Authentication

Admin endpoints are protected even on `localhost`:

1. Set `MONITORA_ADMIN_TOKEN` (at least 24 characters) in `.env`, **or**
2. Let Monitora auto-generate a secure 64-character local token on first boot in `data/.admin-token` (`0600` permissions on POSIX).
   - **Windows (PowerShell — copy to clipboard):** `(Get-Content data\.admin-token -Raw).Trim() | Set-Clipboard` (or `Get-Content data\.admin-token`)
   - **macOS / Linux:** `cat data/.admin-token`
   - **Docker Compose:** `docker compose exec monitor cat /app/data/.admin-token`
3. Paste the token on the `/panel/` login screen and click **Entrar**. Monitora issues an `HttpOnly`, `SameSite=Strict` session cookie scoped to `/api/admin` (8h sliding idle / 24h max) and keeps a per-session CSRF token in JavaScript memory only (never in `localStorage`).

---

## Modules

| Route (`/panel/...`) | Module | Capabilities |
| --- | --- | --- |
| `/` | **Dashboard** | Global health banner, Pause/Resume All control, 5-segment KPI strip (total, online, offline, alerts/errors, 24h uptime), interactive latency/host Recharts graph (`24h`/`7d`/`30d`), active incidents panel, severity-ordered services matrix with one-click manual check, integrations status strip, and recent notification deliveries. |
| `/services` | **Services** | Search and filter by type (`HTTP`, `SSL`, `LOG`, `HOST`) and status; create, edit, enable/disable, pause/resume, trigger manual checks, and delete targets through the Smart Service Form (no JSON editing required). |
| `/services/:id` | **Service Detail** | 24h/7d/30d uptime, 30-day availability strip, latency and host resource charts (with configured threshold reference lines), active error/SSL/log diagnostic banners, configuration summary, check history table, and related incidents. |
| `/incidents` | **Incidents** | Highlighted ongoing incidents with live duration, resolved history with filters (status, service, type, time window), and full chronological incident timeline (checks + alerts). |
| `/history` | **History & Metrics** | Aggregated cross-service availability with previous-period comparison deltas (when sufficient baseline data exists), per-service comparison table, single-service drill-down, downtime windows, and paginated check history. |
| `/integrations` | **Integrations & Notifications** | Visual CRUD for Discord Webhooks and Telegram channels (write-only encrypted secrets, live test button, service assignment), Discord Bot live status/commands/configuration/reconnect/test, alert preferences, retry queue, and delivery history. |
| `/logs` | **Logs & Diagnostics** | Live SSE-streamed operational logs + SQLite persisted history with level/category/service/search filters, expandable structured details, and automatic server-side secret redaction. |
| `/health` | **System Health** | Process uptime and memory, SQLite integrity/WAL/size/row counts, Scheduler active runners & reloader status, Discord Bot & alert queue health, and actionable diagnostic warnings. |
| `/settings` | **General Settings** | Clearly separated **Runtime (no restart)** settings (system name, public status toggle/title, global target defaults, retention days, alert preferences, manual prune, disk reload, global pause) vs **Restart-required** bootstrap environment settings (`HTTP_PORT`, `HTTP_HOST`, `HTTP_TRUST_PROXY`, paths). |

---

## Real-Time Updates

The panel opens a single Server-Sent Events stream (`GET /api/admin/events`) authenticated via the session cookie. Check completions, incident transitions, alert deliveries, configuration reloads, pause/resume actions (including those executed from Discord `/pause` and `/resume`), integration updates, settings updates, and live logs invalidate the relevant TanStack Query views automatically with a 300 ms debounce and fall back gracefully to polling when disconnected.
