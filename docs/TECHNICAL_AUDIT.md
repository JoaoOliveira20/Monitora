# Monitora — Final Technical Audit Report

**Date:** 2026-12-31  
**Branch:** `feat/monitora-evolution`  
**Audit Phase:** Phase 8 — Comprehensive Multi-Agent Independent Technical Audit

---

## 1. Scope of the Audit

The audit inspected the entire evolved Monitora repository after completing Phases 0 through 7:

- All application modules under `src/` (configuration, scheduler, HTTP/SSL/Log/Host monitors, state machine, alert policy, multi-channel alert delivery, Discord bot/webhooks, Telegram notifications, SQLite persistence/migrations, public HTTP API, and self-contained status page UI).
- Full automated test suite under `tests/` (unit, persistence, HTTP/API, SSL/TLS, Phase 6 feature tests, and end-to-end integration scenarios).
- Infrastructure and operational files: `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `.github/workflows/ci.yml`, `.env.example`, `config/targets.example.json`, `package.json`, and `docs/`.

---

## 2. Methodology and Participating Agents

Each domain was audited independently by a specialized agent instructed to actively seek defects, edge cases, security issues, and regressions rather than rubber-stamp passing tests:

| Agent | Audit Area | Focus |
| --- | --- | --- |
| **Software Architect** | 8.1 Architecture | Module boundaries, coupling/cohesion, circular dependencies, shared mutable state, abstractions, and duplication. |
| **DevOps & Infrastructure Engineer** | 8.2 Reliability & Operations | Crash recovery, Docker `SIGTERM`/`SIGKILL` timing, SQLite failures, log rotation races, retry queues, CI, and container hardening. |
| **Security Engineer** | 8.3 Security | Secrets exposure, authn/authz, input validation, injection vectors, public API leakage/abuse, Docker security, and dependency audit (`npm audit`). |
| **QA Test Engineer** | 8.5 Tests & 8.8 Integration | Coverage gaps, fragile tests, false positives, concurrency races, and designing/validating all 12 real-world end-to-end scenarios. |
| **Independent Technical Reviewer** | 8.4 Database, 8.6 Performance, 8.7 UI/API & Final Sign-off | SQLite integrity/indices/queries, memory/resource leaks, WCAG accessibility, UI fetch races, code quality (`CLAUDE.md` §5 & §8), and post-fix verification. |

---

## 3. Findings, Severity Classification, Evidence, and Remediations

### Critical Findings

| ID | Category | Finding & Evidence | Remediation Applied | Regression Test |
| --- | --- | --- | --- | --- |
| **C-1** | 8.1 / 8.2 / 8.4 / 8.5 | **Pausing monitoring deleted pending alert retries from SQLite.** `src/index.ts` passed `getActiveUnpausedTargets()` (which omitted paused targets) to `AlertDeliveryService.retryDueDeliveries()`, where a missing target was treated as removed from configuration and permanently deleted from `pending_alert_deliveries`. | Passed full `targetsById` plus an explicit `isPaused(targetId)` predicate to `retryDueDeliveries()`. Paused targets are skipped without deleting pending deliveries; only targets removed or disabled in config are cleared. | `tests/integration-scenarios.test.ts` (Scenario 11) |
| **C-2** | 8.2 | **Alert loss window on crash/`SIGTERM` and unbounded shutdown risking Docker `SIGKILL`.** `AlertDeliveryService` only persisted pending alerts *after* initial attempts failed; `shutdown()` had no global time budget and `httpServer.close()` only closed idle connections; `unhandledRejection`/`uncaughtException` were uncaught. | Added write-ahead persistence in `AlertDeliveryService.executeDelivery()` (persisted before attempt 1, deleted on delivery/permanent failure); added bounded shutdown budgets (`scheduler.stop(5000)`, `alertDelivery.stop(4000)`, `httpServer.close(2000)` forcing `closeAllConnections()`, `discordClient.destroy()` bounded to 2s, 13s watchdog `< 15s` Docker grace period) and process-level rejection/exception handlers. | `tests/integration-scenarios.test.ts` (Scenario 5) |

### High Findings

| ID | Category | Finding & Evidence | Remediation Applied | Regression Test |
| --- | --- | --- | --- | --- |
| **H-1** | 8.1 / 8.2 / 8.5 | **Multi-channel log cooldown summaries lost when one channel is degraded.** `AlertDeliveryService.hasActiveOrPending()` used `applicable.every(...)`, draining `pendingLogSummary` when Telegram was healthy while Discord still held a pending `LOG_MATCH`, causing Discord to drop the summary as `"deduplicated"`. | Changed `hasActiveOrPending()` to `applicable.some(...)` so log summaries remain accumulated until no channel holds a pending delivery for that event. | `tests/integration-scenarios.test.ts` (Scenario 12) |
| **H-2** | 8.1 / 8.2 / 8.4 / 8.5 | **Late second-channel retry after restart overwrote `lastAlertAt` and SSL markers.** `restoreDeliveredKeys()` did not repopulate `recordedBaseEventKeys`, and `onDelivered` ran `persistDeliveredSslMarker` unconditionally on every channel confirmation. | Reconstructed `recordedBaseEventKeys` during `restoreDeliveredKeys()` and passed `isFirstChannelDelivery` to `onDelivered`, restricting `persistDeliveredSslMarker` to the first confirmed channel delivery. | `tests/integration-scenarios.test.ts` (Scenario 12) |
| **H-3** | 8.2 | **Permanent notification errors (`401`/`404`) retried every check cycle indefinitely.** Because `lastAlertAt` is intentionally not updated on permanent failure, `evaluateAlerts()` generated a fresh event every `intervalSeconds`, risking Discord/Telegram IP bans. | Added per-channel/target/event `permanentFailureUntil` cooldown suppression (`15m`, cleared on hot-reload or success) without marking `lastAlertAt` as sent. | `tests/integration-scenarios.test.ts` (Scenario 5) |
| **H-4** | 8.1 / 8.5 | **In-flight checks not aborted on shutdown/hot-reload and stale results committed after config change.** `Scheduler` did not propagate `AbortSignal` to HTTP/SSL/Host checks and did not verify `runner.signature` on check completion; removed targets were not pruned from `StateStore`, `LogMonitor`, `HostMonitor`, or `Scheduler.pausedTargetIds`. | Propagated `AbortSignal` through `TargetChecker` into HTTP, SSL, and Host monitors; discarded stale results when `runner.signature` changed mid-flight; added `configChanged` wakeup flag; ordered `scheduler.updateTargets()` before state swap; added `pruneTargets()` across stateful components. | `tests/integration-scenarios.test.ts` (Scenario 10) |
| **H-5** | 8.3 | **Unredacted secrets & Markdown phishing injection in `matchedLine` + SQLite file permissions.** Raw log lines containing Bearer tokens/passwords were stored and sent verbatim; Discord embed rendered `matchedLine` without a code block (allowing `[text](https://phishing)` injection); SQLite files lacked restrictive POSIX modes. | Added `redactSensitiveText()` in `src/notifications/types.ts` applied in `LogMonitor`, `AlertDeliveryService`, `Telegram`, and `index.ts`; wrapped Discord `matchedLine` in fenced code blocks with triple-backtick neutralization; set `0o700` dir / `0o600` file permissions on POSIX SQLite files. | `tests/discord-notifier.test.ts`, `tests/integration-scenarios.test.ts` (Scenario 8) |
| **H-6** | 8.3 / 8.2 | **Unbounded `HostMonitor` response body (OOM DoS), permissive HTTP methods, and unbounded timer values.** `HostMonitor.fetchMetrics()` read `response.text()` without a byte cap; `schema.ts` accepted arbitrary HTTP methods (`DELETE`/`POST`) and unbounded `intervalSeconds`/`timeoutMs` (32-bit timer overflow to 1ms); `version` accepted any integer. | Enforced 5 MiB stream cap in `HostMonitor.fetchMetrics()`; restricted HTTP `method` to `GET`/`HEAD`/`OPTIONS`; bounded `intervalSeconds <= 86400`, `timeoutMs <= 60000`, `cooldownSeconds <= 604800`; enforced `version === 1`. | `tests/integration-scenarios.test.ts` (Audit regressions) |
| **H-7** | 8.1 / 8.2 | **Inverted dependency on `discord/notifier.ts`, SSL incident lifecycle bugs, `DiscordBot` client leak, and `/health` blind to SQLite failures.** `alert-delivery.ts`, `channels.ts`, and `telegram.ts` imported `NotifierResult` from `discord/notifier.ts`; SSL incidents used `firstFailureAt` from earlier `expiring_soon` checks; `client.login()` errors leaked `Client`; `/health` always returned `200`. | Extracted `NotifierResult` to `src/notifications/types.ts`; fixed SSL incident open/resolve timestamps and transitions; destroyed `Client` on login failure; added `repository.ping()` check to `GET /health` returning `503` if SQLite is unavailable. | `tests/integration-scenarios.test.ts` (Scenarios 9 & Audit regressions) |

### Medium Findings

| ID | Category | Finding & Evidence | Remediation Applied | Regression Test |
| --- | --- | --- | --- | --- |
| **M-1** | 8.2 / 8.6 | **`LogMonitor` `copytruncate` mid-read race, redundant idle SQLite writes, and `path` hot-reload replay.** Idle cycles re-read tail and wrote SQLite every tick; mid-read truncation to 0 could store a stale high offset with empty fingerprint; changing `target.path` for an existing ID replayed the whole file. | Skipped tail re-read and SQLite writes on unchanged idle cycles; detected empty fingerprint at `nextOffset > 0` as truncation and reset safely; tracked target path to reset to EOF on path changes. | `tests/integration-scenarios.test.ts` (Scenario 8), `tests/log-monitor.test.ts` |
| **M-2** | 8.4 / 8.6 / 8.3 | **3 redundant uptime SQL scans per target, `getLatencySeries` exact boundary drop, missing upper bound on daily buckets, and shared API cache eviction.** | Added single-pass `getMultiWindowUptimeSummary()`; clamped `bucket_index` via `MIN(? - 1, ...)` in `getLatencySeries`; added `checked_at < ?` upper bound in `getDailyUptimeBuckets`; isolated `/api/status` and `/api/incidents` in a dedicated cache slot; added `invalidateCache()` on hot-reload; validated `X-Forwarded-For` with `net.isIP()`; set `maxConnections = 500` and `maxHeadersCount = 100`. | `tests/http-status-api.test.ts`, `tests/integration-scenarios.test.ts` |
| **M-3** | 8.7 | **Status page fetch race, tab-switch refresh storm, keyboard focus loss, and low WCAG contrast.** `fetchLatency` lacked request ordering/cancellation; `visibilitychange` had no throttle; `renderServices()` recreated DOM on selection dropping focus; `--text-muted: #64748b` yielded ~3.38:1 contrast. | Added `latencyRequestSeq` + `AbortController` in `fetchLatency`; added `isRefreshing` guard and 5s visibility throttle; updated card selection classes/`aria-pressed` in place and preserved focus across refreshes; updated `--text-muted` and SVG axis labels to `#94a3b8` (~6.4:1, WCAG AA). | Verified in live browser rendering + `tests/http-status-api.test.ts` |
| **M-4** | 8.1 / 8.2 / 8.3 | **`HostMonitor` virtual filesystem ambiguity, `AggregateError` in `network-errors.ts`, `parseLabels` prototype safety, `pauseAll` ghost SQLite rows, and Telegram 4096-char HTML overflow guard.** | Deprioritized virtual filesystems (`rootfs`/`tmpfs`/`overlay`) and matched `device` in `calculateDiskPercent`; unwrapped `AggregateError` in `network-errors.ts`; switched `parseLabels` to `Object.create(null)`; removed redundant per-target `savePausedTarget` loop from `pauseAll()`; added final 4096-char HTML-safe fallback in `telegram.ts`. | `tests/integration-scenarios.test.ts` (Scenarios 1–2, 11) |
| **M-5** | 8.2 / 8.3 | **Docker Compose log rotation / Node Exporter collector scope & CI hardening.** | Added `json-file` log rotation (`10m` × 3) to Compose services; restricted Node Exporter to `--collector.disable-defaults --collector.cpu --collector.meminfo --collector.filesystem`; added `persist-credentials: false`, `npm audit --omit=dev --audit-level=high`, and a Docker `production` build job to `.github/workflows/ci.yml`. | Real `docker build --target production` verified |
| **M-6** | 8.5 | **Fragile timing in `tests/scheduler.test.ts`, hardcoded port `59999` in `tests/http-monitor.test.ts`, incomplete slash-command assertions in `tests/bot.test.ts`, and `/status` DM/guild enforcement.** | Replaced `delay(10)` with deterministic start Promise in `scheduler.test.ts`; replaced hardcoded port `59999` with closed ephemeral port; asserted all 3 commands (`/status`, `/pause`, `/resume`) with permissions in `bot.test.ts`; enforced guild boundary on `/status` in `src/discord/bot.ts`. | `tests/bot.test.ts`, `tests/scheduler.test.ts`, `tests/http-monitor.test.ts` |

---

## 4. Verification and Test Results

| Verification | Command / Method | Result |
| --- | --- | --- |
| **Static Typecheck** | `npm run typecheck` (`tsc --noEmit`) | **PASS** (0 errors) |
| **Automated Test Suite** | `npm test` (`tsx --test "tests/**/*.test.ts"`) | **PASS** (**216 / 216** tests passing in ~3.1s, including all 12 Phase 8.8 end-to-end integration scenarios) |
| **Production TypeScript Build** | `npm run build` (`tsc -p tsconfig.build.json`) | **PASS** |
| **Dependency Security Audit** | `npm audit` | **PASS** (0 vulnerabilities) |
| **Docker Production Image Build** | `docker build --target production` | **PASS** (Alpine `node:22.14-alpine`, 0 vulnerabilities) |
| **Docker Container Persistence & Restart Test** | Live container run as `USER node` (`uid=1000`), named volume `/app/data`, HTTP `/health` & `/api/status`, `docker restart` (`SIGTERM` graceful shutdown), post-restart SQLite continuity (`check_history` 3 → 6, `PRAGMA quick_check: ok`) | **PASS** |
| **Code Quality Rules (`CLAUDE.md` §5 & §8)** | Zero `any`, zero comments in `src/` | **PASS** |

---

## 5. Residual Risks

These risks are known, accepted within Monitora's current single-node scope, and documented transparently:

1. **Public status page default visibility for literal `url` targets:** `http` and `ssl` targets configured with a literal `url` default to `public: true` unless `"public": false` is explicitly set (while `log`, `host`, and `urlEnv` default to `public: false`). Operators monitoring private IP/LAN services with literal `url` should explicitly set `"public": false` or use `urlEnv`.
2. **SSRF against cloud metadata endpoints via trusted local config:** Monitora trusts `config/targets.json` as operator-owned configuration and intentionally allows private RFC 1918 addresses for internal service monitoring. If untrusted users are ever granted write access to `targets.json`, cloud metadata IPs (`169.254.169.254`) are not blocked at DNS lookup time.
3. **Discord bot startup availability:** If the Discord Gateway is completely unreachable at container boot, the bot logs the failure and stays disabled while monitoring, SQLite persistence, webhook/Telegram alerts, and the HTTP status page continue operating normally.
4. **Hot-reload inside Docker with single-file bind mounts:** Mounting a single file (`targets.json`) instead of the directory (`./config:/app/config:ro`) can prevent `fs.watch` from seeing atomic editor renames on Linux hosts; this operational detail is documented in `docs/DEPLOYMENT.md`.
5. **Single-node SQLite concurrency & disk capacity:** Embedded SQLite WAL handles Monitora's single-process workload comfortably, but does not support multi-instance active-active deployments.

---

## 6. Recommended Future Improvements (Low Priority / Out of Scope)

1. **Modularize `src/index.ts` and `src/storage/repository.ts`:** Extract check processing (`check-processor.ts`) and split `PersistenceRepository` into focused `StateRepository`, `HistoryRepository`, and `DeliveryRepository` modules as the codebase grows.
2. **Discord bot background reconnect:** Add cancelable exponential backoff reconnect when initial Discord Gateway login fails transiently at startup.
3. **Shared `WebhookClient` pool:** Cache Discord `WebhookClient` instances per webhook URL (closing on shutdown) so `discord.js` rate-limit buckets are preserved across bursts.
4. **Configurable reverse-proxy hop count (`HTTP_TRUST_PROXY_HOPS`):** Support multi-proxy topologies (e.g., Cloudflare → Nginx → Monitora) for per-client rate limiting.
5. **Orphan cleanup & public pause indicator:** Periodically prune stale rows for permanently removed targets in auxiliary tables and surface active maintenance pauses on the public status page.
6. **Pin GitHub Actions and Docker base images by immutable SHA digest** and enable Dependabot for automated security PRs.
