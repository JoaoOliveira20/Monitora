# HTTP API Reference (Public & Administrative)

Monitora runs a unified native `node:http` server serving:

1. **Public Read-Only Surface (`/`, `/status`, `/health`, `/api/status`, `/api/incidents`, `/api/services/:id/latency`)**: strictly read-only (`GET`/`HEAD`) and sanitized.
2. **Protected Administrative Surface (`/panel/*`, `/admin`, `/api/admin/*`)**: powers the Monitora Web Control Panel with local token + `HttpOnly` session authentication, CSRF/Origin/Host validation, AES-256-GCM encrypted integration secrets, and live Server-Sent Events (`/api/admin/events`). Disable completely by setting `MONITORA_ADMIN_ENABLED=false`.

The HTTP server is optional. Set `HTTP_PORT` (1–65535) to enable it.

---

## Public Surface Security and Data Sanitization Guarantees

Because the status page and public API are designed to be publicly accessible, Monitora enforces strict server-side sanitization on public routes:

- **Read-only public surface**: Public routes only accept `GET` and `HEAD`. Any other HTTP method returns `405 Method Not Allowed` with `Allow: GET, HEAD`.
- **Isolated administrative surface**: Administrative mutations live exclusively under `/api/admin/*` and require valid authentication, Host allowlisting, Origin verification, and CSRF tokens (see [`docs/SECURITY.md`](SECURITY.md)).
- **Public allowlist (`public` flag)**:
  - Disabled targets (`enabled: false`) are never exposed.
  - Targets of type `log`, `host`, or any target using `urlEnv` default to `public: false`.
  - Targets of type `http` and `ssl` with a literal `url` default to `public: true`.
  - Any target can explicitly set `"public": true` or `"public": false` in `config/targets.json`.
- **Zero internal leakage**: Public JSON payloads and HTML never contain target URLs, internal IPs, hostnames, log lines, raw monitor errors, stack traces, environment variable names, tokens, or credentials.
- **Security headers**: Every response includes:
  - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'none'`
  - `X-Content-Type-Options: nosniff`
  - `X-Frame-Options: DENY`
  - `Referrer-Policy: no-referrer`
  - `Permissions-Policy: geolocation=(), microphone=(), camera=()`
- **Abuse protection**:
  - Per-IP fixed-window rate limiter (default `120` requests per minute per client IP, bounded memory cap of `2,000` active IP entries). Exceeding the limit returns `429 Too Many Requests` with `Retry-After`.
  - Request URI length capped at `2048` characters (`414 Request URI too long`).
  - Slowloris protection via server timeouts (`headersTimeout: 10s`, `requestTimeout: 15s`, `keepAliveTimeout: 5s`).
  - Bounded 2-second TTL micro-cache on expensive SQLite read endpoints to protect against traffic spikes.
  - When deployed behind a reverse proxy, set `HTTP_TRUST_PROXY=true` so rate limiting uses the rightmost proxy-appended entry of `X-Forwarded-For` rather than trusting spoofable client-supplied leftmost entries.

---

## Endpoints

### `GET /health`

Lightweight liveness probe (used by Docker `HEALTHCHECK`).

**Response (`200 OK`)**

```json
{
  "status": "ok",
  "timestamp": "2026-01-15T14:30:00.000Z"
}
```

---

### `GET /` and `GET /status`

Serves the self-contained HTML public status page. Static assets are served locally with zero third-party CDNs:

- `GET /assets/status.css` (`Cache-Control: public, max-age=300`)
- `GET /assets/status.js` (`Cache-Control: public, max-age=300`)

---

### `GET /api/status`

Returns the current overall system status, summary metrics, per-service status, 24h / 7d / 30d uptime percentages, 30-day daily uptime bars, and the 25 most recent public incidents.

**Response (`200 OK`, `Cache-Control: no-store`)**

```json
{
  "monitorName": "Monitora",
  "generatedAt": "2026-01-15T14:30:00.000Z",
  "overallStatus": "operational",
  "summary": {
    "totalServices": 3,
    "operationalServices": 3,
    "degradedServices": 0,
    "outageServices": 0,
    "uptime24h": 99.95,
    "uptime7d": 99.82,
    "uptime30d": 99.78,
    "averageLatencyMs": 142
  },
  "services": [
    {
      "id": "public-api",
      "name": "Public API",
      "category": "web",
      "status": "operational",
      "lastCheckedAt": "2026-01-15T14:29:45.000Z",
      "lastLatencyMs": 118,
      "uptime": {
        "last24h": 100,
        "last7d": 99.91,
        "last30d": 99.88
      },
      "uptimeBars": [
        {
          "date": "2026-01-15",
          "status": "operational",
          "uptimePercent": 100,
          "totalChecks": 870
        }
      ]
    }
  ],
  "incidents": [
    {
      "id": 4,
      "targetId": "public-api",
      "targetName": "Public API",
      "status": "resolved",
      "summary": "Service disruption resolved",
      "startedAt": "2026-01-12T03:10:00.000Z",
      "resolvedAt": "2026-01-12T03:16:00.000Z",
      "downtimeMs": 360000
    }
  ]
}
```

**Status values**

| Field | Allowed Values | Meaning |
| --- | --- | --- |
| `overallStatus` | `operational`, `degraded`, `outage`, `unknown` | Aggregate health across public services. `outage` when all known services are down; `degraded` when any service is degraded or down; `operational` when all known services are healthy. |
| `services[].status` | `operational`, `degraded`, `outage`, `unknown` | Individual service health (`degraded` includes partial failure before `failureThreshold`, check execution errors, or an SSL certificate expiring soon). |
| `services[].category` | `web`, `system`, `log`, `certificate` | High-level target category derived from target `type`. |
| `uptimeBars[].status` | `operational`, `degraded`, `outage`, `nodata` | Daily bar classification (`100%` operational, `95%–99.99%` degraded, `<95%` outage). |

---

### `GET /api/services/:id/latency`

Returns bucketed latency data points for a single public service over a configurable lookback window. Aggregation runs directly in SQLite so 7-day and 30-day queries remain fast and bounded to at most 120 points.

**Path Parameters**

- `id`: URL-encoded target `id`. Private or disabled targets return `404 Not Found` (preventing target enumeration).

**Query Parameters**

| Parameter | Type | Default | Range | Description |
| --- | --- | --- | --- | --- |
| `hours` | integer | `24` | `1`–`720` | Lookback window in hours (e.g. `24`, `168` for 7 days, `720` for 30 days). |

**Response (`200 OK`, `Cache-Control: no-store`)**

```json
{
  "targetId": "public-api",
  "targetName": "Public API",
  "windowHours": 24,
  "points": [
    {
      "timestamp": "2026-01-15T13:30:00.000Z",
      "latencyMs": 124,
      "ok": true
    }
  ]
}
```

**Error Responses**

- `400 Bad Request`: Invalid `hours` parameter or malformed URL encoding.
- `404 Not Found`: Target does not exist, is disabled, or is not marked public.

---

### `GET /api/incidents`

Returns recent sanitized incidents for public services only, ordered newest first.

**Query Parameters**

| Parameter | Type | Default | Range | Description |
| --- | --- | --- | --- | --- |
| `limit` | integer | `25` | `1`–`100` | Maximum number of incident records to return. |

**Response (`200 OK`, `Cache-Control: no-store`)**

```json
{
  "incidents": [
    {
      "id": 7,
      "targetId": "checkout-ssl",
      "targetName": "Checkout TLS Certificate",
      "status": "ongoing",
      "summary": "SSL certificate attention required",
      "startedAt": "2026-01-15T09:00:00.000Z",
      "resolvedAt": null,
      "downtimeMs": null
    }
  ]
}
```

---

## Standard Error Format

All error responses return JSON with an `error` message and zero stack traces or internal details:

```json
{
  "error": "Service not found"
}
```

| HTTP Status | Meaning |
| --- | --- |
| `400` | Invalid query parameter or malformed URL |
| `404` | Unknown route or non-public/unknown service ID |
| `405` | Non-`GET`/`HEAD` request |
| `414` | Request URL longer than 2048 characters |
| `429` | Per-IP rate limit exceeded (`Retry-After` header included) |
| `500` | Unexpected internal error (sanitized generic message) |

---

## Administrative API (`/api/admin/*`)

All `/api/admin/*` endpoints return `Cache-Control: no-store, private`, enforce `Host` allowlisting, reject cross-origin requests, cap JSON bodies at 64 KiB, and return structured errors `{ "error": string, "code": ApiErrorCode, "details"?: Record<string, string[]> }`.

Authentication uses either an `HttpOnly; SameSite=Strict; Path=/api/admin` session cookie (with `X-Monitora-CSRF` + matching `Origin` on all mutations) or `Authorization: Bearer <token>` (subject to the same brute-force lockout).

| Group | Method & Path | Purpose |
| --- | --- | --- |
| **Auth** | `GET /api/admin/auth/me` | Check current admin session and retrieve in-memory CSRF token |
| | `POST /api/admin/auth/login` | Validate admin token (`MONITORA_ADMIN_TOKEN` or `data/.admin-token`) and issue session cookie |
| | `POST /api/admin/auth/logout` | Revoke session, clear cookie, and close active SSE streams for that session |
| **Dashboard** | `GET /api/admin/overview` | Global counts, 24h/7d/30d uptime, target summaries, active/recent incidents, recent notifications, health summary |
| **Services** | `GET /api/admin/services` | List targets (filter by `type`, `status`, `q`, `public`) + current `defaults` and `globalPaused` |
| | `POST /api/admin/services` | Create and atomically persist target to `config/targets.json` with SSRF/path/schema validation |
| | `GET /api/admin/services/:id` | Detailed target config, live state, uptime bars, recent checks, and related incidents |
| | `PATCH /api/admin/services/:id` | Update target configuration atomically with rollback on error |
| | `DELETE /api/admin/services/:id` | Delete target (optional `?purgeHistory=true`) |
| | `POST /api/admin/services/:id/enable` / `disable` | Toggle `enabled` atomically |
| | `POST /api/admin/services/:id/pause` / `resume` | Pause/resume via shared `MonitoringController` (synced with Discord Bot) |
| | `POST /api/admin/services/:id/check` | Trigger manual immediate check (`dryRun` automatic on paused/disabled targets) |
| | `GET /api/admin/services/:id/history` | Paginated check history and range latency stats (`min`, `avg`, `max`, `p95`) |
| | `GET /api/admin/services/:id/metrics` | Latency series, daily uptime, and host resource series (`cpu`, `memory`, `disk`) |
| **Control** | `POST /api/admin/monitoring/pause` / `resume` | Global monitoring pause/resume |
| | `POST /api/admin/config/reload` | Trigger manual hot-reload of `config/targets.json` |
| **Incidents** | `GET /api/admin/incidents` | Filterable paginated incidents (`status`, `targetId`, `type`, `from`, `to`, `limit`, `offset`) |
| | `GET /api/admin/incidents/:id` | Incident details with chronological timeline, related checks, and notifications |
| **Metrics** | `GET /api/admin/metrics/overview` | Aggregated `24h`/`7d`/`30d` metrics with optional previous-period comparison (`compare=true`) |
| | `GET /api/admin/metrics/checks` | Cross-service check history query (`targetId`, `status`, `from`, `to`, `limit`, `offset`) |
| **Integrations** | `GET /api/admin/integrations` | List stored + `.env` Discord webhooks, Telegram channels, and Discord Bot status (never returns raw secrets); delivery queue & history live in `/overview`, `/health`, and `/notifications/history` |
| | `POST /api/admin/integrations` | Create encrypted Discord webhook or Telegram integration |
| | `PATCH /api/admin/integrations/:id` | Update integration (write-only secrets; omitting preserves existing) |
| | `DELETE /api/admin/integrations/:id` | Delete DB integration (`409` if assigned to an enabled target; `403` for `.env`) |
| | `PUT /api/admin/integrations/:id/targets` | Atomically assign/unassign targets to an integration |
| | `POST /api/admin/integrations/:id/test` | Send live test notification and record result |
| | `PUT /api/admin/integrations/discord-bot` | Save Discord Bot settings/token (write-only) and live-reconnect |
| | `POST /api/admin/integrations/discord-bot/reconnect` / `test` | Reconnect or verify Discord Bot status |
| | `GET /api/admin/notifications/history` | Paginated alert and test delivery history |
| **Settings** | `GET /api/admin/settings` | Runtime settings, `defaults`, and read-only restart-required environment info |
| | `PATCH /api/admin/settings` | Update runtime settings (`app_settings`) and/or `defaults` (`config/targets.json`) immediately |
| | `POST /api/admin/settings/prune` | Run immediate SQLite retention pruning |
| | `POST /api/admin/system/restart` | Opt-in graceful shutdown (`MONITORA_ALLOW_ADMIN_RESTART=true` + `{ "confirm": true }`) |
| **Diagnostics** | `GET /api/admin/logs` | Redacted operational logs from ring buffer & SQLite (`level`, `category`, `targetId`, `q`, `beforeId`) |
| | `GET /api/admin/health` | Full process, SQLite, Scheduler, ConfigReloader, AlertDelivery, Discord Bot, and HTTP diagnostics |
| **Real-Time** | `GET /api/admin/events` | Authenticated SSE stream (`connected`, `check.completed`, `incident.changed`, `alert.delivered`, `config.updated`, `monitoring.pause_changed`, `integration.updated`, `settings.updated`, `log.entry`) |
