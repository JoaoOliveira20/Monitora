# Public HTTP API Reference

Monitora exposes a lightweight, read-only HTTP server using Node's native `node:http` module. It powers the built-in public status page and lets external consumers query public service status, uptime, latency, and incident history without exposing internal infrastructure details.

The HTTP server is optional. Set `HTTP_PORT` (1–65535) to enable it.

---

## Security and Data Sanitization Guarantees

Because the status page and API are designed to be publicly accessible, Monitora enforces strict server-side sanitization:

- **Read-only surface**: Only `GET` and `HEAD` requests are accepted. Any other HTTP method returns `405 Method Not Allowed` with `Allow: GET, HEAD`.
- **No administrative endpoints**: There are no endpoints to modify targets, trigger checks, reload configuration, or pause monitoring.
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
