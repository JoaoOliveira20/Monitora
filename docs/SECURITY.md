# Security Architecture

Monitora is designed for **safe local-first administration** without assuming that `localhost` alone is a sufficient security boundary. Every administrative route, monitoring check, log reader, and secret store enforces defense-in-depth.

---

## 1. Administrative Authentication & Sessions

- **Opt-out switch:** Set `MONITORA_ADMIN_ENABLED=false` to completely disable `/panel/*`, `/admin`, and `/api/admin/*` (`404`).
- **Master Token (`MONITORA_ADMIN_TOKEN`):**
  - If set in `.env`, must be at least 24 characters.
  - If unset in local mode, Monitora generates a 32-byte (64-hex-char) random token once into `<dataDir>/.admin-token` (`0600` on POSIX).
  - Fail-closed: if `NODE_ENV=production` and `HTTP_TRUST_PROXY=true` without `MONITORA_ADMIN_TOKEN`, Monitora refuses to start with an explicit security error rather than auto-generating a token.
  - Verified in constant time using `SHA-256` + `crypto.timingSafeEqual`.
- **Sessions & Cookies:**
  - `POST /api/admin/auth/login` issues an `HttpOnly; SameSite=Strict; Path=/api/admin` session cookie (`Secure` added automatically over HTTPS/trusted reverse proxy).
  - Scoping `Path=/api/admin` prevents the session cookie from being sent to `/` or public status assets.
  - Server-side in-memory LRU session store (max 10 sessions, 8h sliding idle TTL, 24h absolute max TTL).
  - Logout, session expiration, and LRU eviction immediately close active SSE streams (`/api/admin/events`) owned by that session.
- **Brute-Force Protection:**
  - Both `POST /api/admin/auth/login` and `Authorization: Bearer` authentication enforce lockout after **5 failed attempts / 15 min per IP** and **10 failed attempts / 15 min globally** (`429 RATE_LIMITED` with `Retry-After`).

---

## 2. Anti-CSRF, Anti-DNS-Rebinding, CORS & Body Limits

- **DNS Rebinding Protection (`Host` allowlist):** Every `/panel/*`, `/admin`, and `/api/admin/*` request validates `req.headers.host` against `127.0.0.1`, `localhost`, `::1`, plus explicit hostnames in `MONITORA_ALLOWED_HOSTS` (`403` otherwise).
- **No Cross-Origin Access:** No `Access-Control-Allow-Origin` headers are emitted on `/api/admin/*`; `OPTIONS` is rejected.
- **CSRF Protection:** Cookie-authenticated mutations (`POST`/`PUT`/`PATCH`/`DELETE`) require:
  1. Matching `Origin` header (`new URL(origin).host === req.headers.host`, non-`"null"`) and `Sec-Fetch-Site: same-origin` when present.
  2. Valid `X-Monitora-CSRF` header verified in constant time (the frontend keeps `csrfToken` strictly in JS memory, never in `localStorage`/`sessionStorage`).
  3. `Content-Type: application/json` on JSON payloads.
- **Request Limits & Prototype Pollution Guard:** Streaming 64 KiB JSON body cap (`413`), max nesting depth 32, and recursive rejection of `__proto__`, `constructor`, and `prototype` keys (`400`).
- **Tiered Rate Limits:** Isolated per-IP limiters for public endpoints (120/min), admin reads (120/min), admin mutations (30/min), active checks/tests (15/min + max 2 concurrent probes globally), and controlled restart (1/30s).

---

## 3. Secret Storage & Redaction

- **Write-Only Secrets:** Webhook URLs, Telegram tokens/chat IDs, Discord Bot tokens, and admin tokens are **never returned** in any API response, error payload, or UI input.
- **AES-256-GCM Vault:** UI-created channel secrets are encrypted in SQLite (`integrations.secret_payload`) with random 12-byte IVs, 16-byte authentication tags, and per-integration AAD (`integration:<id>`). The 32-byte master key (`MONITORA_SECRET_KEY` or `<dataDir>/.secret-key` with `0600`) lives outside SQLite.
- **Centralized Redaction (`src/security/redaction.ts`):**
  - Masks Discord webhooks (all subdomains/API versions), Discord bot tokens, Telegram API URLs and raw tokens, `Authorization`/`Cookie`/`Set-Cookie`/`X-Monitora-CSRF` headers, URL userinfo, quoted/unquoted secret key-values, sensitive object keys in `SystemLogger.details`, and exact matches of all active runtime secrets (`registerRuntimeSecret`).
  - Applied to operational logs, `LogMonitor` matched lines, persisted check/incident errors, Discord/Telegram errors, and Admin API responses.

---

## 4. SSRF & DNS Rebinding Protection (`src/security/ssrf.ts`, `src/monitoring/http-pinned.ts`)

- **Hard-Blocked Destinations (always blocked, even if `MONITORA_ALLOW_PRIVATE_TARGETS=true`):**
  - Cloud metadata & link-local: `169.254.0.0/16` (`169.254.169.254`, `169.254.170.2`), `fe80::/10`, `fd00:ec2::254`, `100.100.100.200`, `192.0.0.192`, `metadata.google.internal`, `metadata.goog`, `instance-data`, `metadata.azure.internal`.
  - Unspecified, multicast, and reserved ranges (`0.0.0.0/8`, `::/128`, `224.0.0.0/4`, `240.0.0.0/4`, `ff00::/8`), with IPv4-mapped IPv6 (`::ffff:...`) normalized to IPv4 before checking.
  - Embedded URL credentials and non-`http:`/`https:` schemes (`ssl` requires `https:` only).
- **Private Network Policy:**
  - RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), loopback (`127.0.0.0/8`, `::1`), CGNAT (`100.64.0.0/10`), and IPv6 ULA (`fc00::/7`) are blocked by default.
  - Use `MONITORA_ALLOWED_PRIVATE_HOSTS` (e.g., `node-exporter` in Docker Compose) for selective internal targets, or `MONITORA_ALLOW_PRIVATE_TARGETS=true` for local lab testing.
- **DNS Pinning (TOCTOU Prevention):** HTTP, SSL, and Host monitors resolve and validate all DNS records first, then pin the validated IP directly on the underlying `node:http`/`node:https`/`node:tls` socket (preserving `Host` header, TLS `servername` SNI, and `redirect: "manual"`).

---

## 5. Log File Path Sandboxing (`src/security/path-guard.ts`)

- `log` targets must reside inside directories listed in `MONITORA_ALLOWED_LOG_DIRS` (defaults safely to `./logs` and `/var/log/monitored`).
- Canonicalizes paths with `realpath`, rejects symlinks via POSIX `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, blocks UNC/device/`/proc`/`/sys`/`/dev` paths, and unconditionally denies sensitive files (`.env*`, `*.db*`, `*.sqlite*`, `*.pem`, `*.key`, `.admin-token`, `.secret-key`, `.ssh`, `.git`, `node_modules`, and active config/database paths).
- Patterns use plain substring matching (zero regex/ReDoS), capped at 20 patterns of up to 200 characters each.

---

## 6. Static Panel & Public Surface Isolation

- Static assets in `web/dist` are served under `/panel/*` with `realpathSync` containment checks, symlink rejection (`lstatSync`), case-normalized Windows path comparison, and a strict self-hosted Content Security Policy (zero external scripts or external font CDNs).
- Public endpoints (`/status`, `/api/status`, `/api/incidents`, `/api/services/:id/latency`, `/health`) remain strictly read-only (`GET`/`HEAD`) and never expose private targets, internal URLs, raw error messages, log paths, or admin state.
- Zero arbitrary command execution (`child_process`, `eval`, `new Function` are never used). Controlled graceful shutdown via `POST /api/admin/system/restart` is opt-in (`MONITORA_ALLOW_ADMIN_RESTART=true`) and requires `{ confirm: true }`.
