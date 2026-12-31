# Installation Guide

This guide covers setting up Monitora locally (with Docker Compose or directly with Node.js) and preparing the optional companion services such as Node Exporter.

---

## Requirements

### Option A — Docker (Recommended)

- [Docker](https://docs.docker.com/get-docker/) 24+ with Docker Compose v2
- Git

The host machine does **not** need Node.js or npm installed when running via Docker.

### Option B — Local Node.js Runtime

- **Node.js 22.13.0 or newer** (Monitora uses the built-in `node:sqlite`, `node:http`, `node:tls`, and `fetch` APIs with zero native C++ addons)
- npm 10+
- Git

---

## 1. Clone the Repository

```bash
git clone https://github.com/JoaoOliveira20/Monitora.git
cd Monitora
```

## 2. Create Local Configuration Files

Monitora separates public templates from local, installation-specific files. Both local files are git-ignored:

**macOS / Linux (bash/zsh):**

```bash
cp .env.example .env
cp config/targets.example.json config/targets.json
```

**Windows (PowerShell):**

```powershell
Copy-Item .env.example .env
Copy-Item config\targets.example.json config\targets.json
```

Next, do three quick edits:

1. Open `.env`, set `HTTP_PORT=3000` (if you want the local status page), and paste your `DISCORD_WEBHOOK_MAIN` URL (or Telegram credentials).
2. Open `config/targets.json` and change `"enabled": false` to `"enabled": true` on at least one target (for example, `example-website`).
3. Need help finding your Discord Webhook URL, Bot Token, or Telegram Chat ID? Follow the click-by-click walkthrough in [`CONFIGURATION.md#alert-channel-setup-step-by-step`](CONFIGURATION.md#alert-channel-setup-step-by-step).

> Never commit `.env` or `config/targets.json` to version control.

---

## 3. Run with Docker Compose (Development)

```bash
docker compose build
docker compose up -d
```

Inspect logs to confirm Monitora started cleanly:

```bash
docker compose logs -f monitor
```

What Docker Compose sets up automatically:

- Builds the `development` stage of the `Dockerfile` running as the non-root `node` user.
- Mounts a persistent named volume (`monitora_data`) at `/app/data` for the SQLite database (`/app/data/monitora.db`).
- Binds the HTTP status API and public status page to `127.0.0.1:3000` by default (`http://127.0.0.1:3000`).
- Starts a companion `prom/node-exporter:v1.8.2` container reachable from `monitor` at `http://node-exporter:9100/metrics`.

### Mounting Host Log Files

If you configure `type: "log"` targets, mount the host log directory read-only into the `monitor` container in `docker-compose.yml` (or a `docker-compose.override.yml`):

```yaml
services:
  monitor:
    volumes:
      - /var/log/my-app:/var/log/monitored/my-app:ro
```

Then set `"path": "/var/log/monitored/my-app/app.log"` in `config/targets.json`. Ensure the file is readable by the `node` user (UID `1000` in `node:22.14-alpine`).

---

## 4. Run Locally Without Docker

Install dependencies cleanly from the lockfile:

```bash
npm ci
```

Outside Docker Compose, Monitora does not parse `.env` automatically — use Node.js's built-in `--env-file=.env` flag (works identically on **Windows PowerShell**, **macOS**, and **Linux** without extra packages):

```bash
# Development mode (auto-reloads on code edits and loads .env)
npx tsx --env-file=.env watch src/index.ts

# Production build and execution (loads .env)
npm run build
node --env-file=.env dist/index.js
```

> If you prefer setting environment variables manually in your terminal instead of using `--env-file=.env`, `npm run dev` and `npm start` also work directly.

When running outside Docker:

- The default SQLite database path is `data/monitora.db` (created automatically with parent directories).
- The HTTP status server is disabled unless `HTTP_PORT` is set in `.env` or the shell (for example, `HTTP_PORT=3000`). It binds to `127.0.0.1` by default.
- Host targets require a reachable Prometheus Node Exporter endpoint (such as `http://127.0.0.1:9100/metrics`).
- On Windows, remember to run the commands from the repository root folder so relative paths like `config/targets.json` and `data/monitora.db` resolve properly.

---

## 5. Verify the Installation

Run the validation suite locally:

```bash
npm run typecheck
npm test
npm run build
```

If the HTTP server is enabled (`HTTP_PORT=3000`), verify the health endpoint:

```bash
curl http://127.0.0.1:3000/health
```

Expected response:

```json
{"status":"ok","timestamp":"2026-01-01T00:00:00.000Z"}
```

Open `http://127.0.0.1:3000` in your browser to view the public status page.
