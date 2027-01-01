# Development Guide

This guide explains how to run, build, test, and extend both the **Monitora Backend** (`src/`) and the **Web Panel Frontend** (`web/`) locally.

---

## Prerequisites

- **Node.js `>= 22.13.0`** (provides native `node:sqlite`, `node:http`, `node:tls`, `node:crypto`, and `fetch`).
- **npm 10+**
- **Docker Desktop / Engine** (optional, for container builds and `node-exporter`).

---

## Repository Structure

```text
Monitora/
├── src/
│   ├── cli/             # Interactive setup wizard (`npm run setup`)
│   ├── commands/        # Discord slash-command formatting & MonitoringController
│   ├── config/          # Schema, loader, reloader, validators, TargetsConfigService, RuntimeSettingsStore
│   ├── discord/         # Discord Bot, DiscordBotManager, Discord webhook notifier
│   ├── http/            # Public status server, AdminRouter, SSE hub, static panel server, DTOs
│   ├── integrations/    # IntegrationRegistry (SQLite encrypted + .env discovery)
│   ├── logs/            # Incremental LogMonitor (inode + tail fingerprint + path guard)
│   ├── monitoring/      # Scheduler, Dispatcher, HTTP/SSL/pinned monitors, StateStore, AlertPolicy, AlertDelivery
│   ├── notifications/   # Channel resolver, Telegram notifier
│   ├── security/        # Redaction, SecretCipher, SSRF, PathGuard, AdminAuthManager, HTTP guards
│   ├── storage/         # Native node:sqlite wrapper, migrations (v1-v3), PersistenceRepository
│   ├── system/          # Prometheus Node Exporter HostMonitor
│   ├── types/           # Core monitoring domain types
│   └── utils/           # Formatting and SystemLogger
├── web/                 # React + TypeScript + Vite + Tailwind CSS + shadcn/ui Admin Panel
│   ├── src/
│   │   ├── components/  # ui/, telemetry/, charts/, services/, auth/
│   │   ├── hooks/       # useAuth, useRealtimeEvents (SSE + TanStack Query)
│   │   ├── layouts/     # AppShell (sidebar, mobile drawer, header, health pill)
│   │   ├── lib/         # formatters, utils
│   │   ├── pages/       # Dashboard, Services, ServiceDetail, Incidents, History, Integrations, Logs, Health, Settings
│   │   ├── schemas/     # Zod schemas for Smart Service Form
│   │   ├── services/    # Typed API client with in-memory CSRF management
│   │   ├── styles/      # Obsidian Telemetry CSS custom properties
│   │   └── types/       # Frontend TypeScript DTOs aligned 1:1 with src/http/admin-types.ts
│   └── package.json
├── config/              # targets.example.json (versioned) & targets.json (local, gitignored)
├── data/                # Local SQLite database & auto-generated .admin-token / .secret-key (gitignored)
├── scripts/             # dev-all.mjs unified development launcher
├── tests/               # Node native test runner suite (`tsx --test`)
└── docs/                # Project documentation
```

---

## Installing Dependencies

```bash
npm ci
npm --prefix web ci
```

If this is a fresh clone, initialize your local `.env` and `config/targets.json`:

```bash
npm run setup
```

---

## Running Locally

### Recommended: Single Command (Backend + Frontend)

```bash
npm run dev:all
```

`scripts/dev-all.mjs` starts both services concurrently with clean `SIGINT`/`SIGTERM` shutdown:
- Backend (`npm run dev`, defaulting `HTTP_PORT=3000` if unset): `http://127.0.0.1:3000`
- Web Panel Vite Dev Server (HMR + proxy to backend): `http://127.0.0.1:5173/panel/`
- Public Status Page: `http://127.0.0.1:3000/status` (also proxied at `http://127.0.0.1:5173/status`)

### Running Separately

```bash
# Terminal 1 — Backend
npm run dev

# Terminal 2 — Web Panel
npm run dev:web
```

### Production Build & Single-Port Execution

```bash
npm run build:all
HTTP_PORT=3000 npm start
```

Open `http://127.0.0.1:3000/panel/` for the admin panel and `http://127.0.0.1:3000/status` for the public status page.

---

## Verification Commands

```bash
# Backend typecheck, tests, and build
npm run typecheck
npm test
npm run build

# Frontend typecheck and production build
npm --prefix web run typecheck
npm --prefix web run build

# Docker validation
docker compose config
docker build --target production -t monitora:latest .
```

---

## Coding Conventions (`CLAUDE.md`)

- **Backend (`src/`)**: Strict TypeScript, zero `any`, zero unnecessary runtime dependencies (Node 22 built-ins + `discord.js` only), and **zero inline comments** in `src/` (code communicates intent through clear names and module boundaries; documentation lives in `docs/`).
- **Frontend (`web/`)**: Strict TypeScript, zero `any`, zero mock data presented as real data, all API calls routed through `web/src/services/api.ts`, and design tokens defined in `web/src/styles/tokens.css`.
- **Configuration contract**: Whenever a new environment variable is read from `process.env`, document it in `.env.example` and `docs/CONFIGURATION.md` and update `tests/config-examples.test.ts`.
