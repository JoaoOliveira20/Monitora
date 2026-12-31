# Deployment Guide

This guide provides a reproducible, security-conscious procedure for deploying Monitora on a Linux server (VPS or dedicated host) with Docker, persistent SQLite storage, and HTTPS via a reverse proxy.

---

## Architecture Overview

```text
Internet (HTTPS :443)
        │
        ▼
  Reverse Proxy (Caddy or Nginx)
  - Automatic TLS (Let's Encrypt)
  - Sets X-Forwarded-For
        │
        ▼ (localhost only — 127.0.0.1:3000)
  Monitora (Docker production image, non-root `node` user)
  - SQLite persisted in Docker volume `/app/data/monitora.db`
  - Outbound checks + Discord/Telegram alerts
```

Key security principle: **Never expose Monitora directly on `0.0.0.0:3000` to the public internet.** Publish Monitora only on `127.0.0.1:3000` and terminate TLS at a reverse proxy.

---

## 1. Prepare the Server

On an Ubuntu/Debian Linux server:

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git ufw
```

Install Docker Engine and the Docker Compose plugin following the official [Docker Engine installation instructions](https://docs.docker.com/engine/install/).

Configure a basic firewall allowing only SSH, HTTP (for ACME challenge), and HTTPS:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

Create a dedicated directory for Monitora:

```bash
sudo mkdir -p /opt/monitora
sudo chown "$USER:$USER" /opt/monitora
git clone https://github.com/JoaoOliveira20/Monitora.git /opt/monitora
cd /opt/monitora
```

---

## 2. Configure Environment Variables and Targets

Create the local configuration files from the templates:

```bash
cp .env.example .env
cp config/targets.example.json config/targets.json
chmod 600 .env
```

Edit `.env` for production:

```dotenv
NODE_ENV=production
MONITOR_NAME=My Services Status
MONITORA_DB_PATH=/app/data/monitora.db
MONITORA_HISTORY_RETENTION_DAYS=35

HTTP_PORT=3000
HTTP_HOST=0.0.0.0
HTTP_TRUST_PROXY=true
MONITORA_HTTP_BIND=127.0.0.1

DISCORD_WEBHOOK_MAIN=https://discord.com/api/webhooks/REPLACE_ME
# Optional Discord Bot (for /status, /pause, /resume)
DISCORD_TOKEN=
DISCORD_CLIENT_ID=
DISCORD_GUILD_ID=

# Optional Telegram channel
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
```

> Notice `HTTP_TRUST_PROXY=true`: set this **only** because Monitora will sit behind a trusted reverse proxy on `127.0.0.1`. This ensures per-IP rate limiting uses the proxy-appended client IP instead of attributing all traffic to `127.0.0.1`.

Edit `config/targets.json` with your real services. Keep internal services (`urlEnv`, `host`, `log`) private by leaving `"public"` unset (defaults to `false`) or explicitly setting `"public": false`.

---

## 3. Create a Production Compose File

Create `docker-compose.prod.yml` (do not use the development target in production, because `development` mounts source code and runs `tsx watch`):

```yaml
services:
  monitor:
    build:
      context: .
      target: production
    init: true
    stop_grace_period: 15s
    env_file:
      - .env
    ports:
      - "${MONITORA_HTTP_BIND:-127.0.0.1}:${HTTP_PORT:-3000}:${HTTP_PORT:-3000}"
    volumes:
      - ./config/targets.json:/app/config/targets.json:ro
      - monitora_data:/app/data
      # Optional read-only log mounts:
      # - /var/log/my-app:/var/log/monitored/my-app:ro
    read_only: true
    tmpfs:
      - /tmp
    security_opt:
      - no-new-privileges:true
    restart: unless-stopped

  node-exporter:
    image: prom/node-exporter:v1.8.2
    volumes:
      - /proc:/host/proc:ro
      - /sys:/host/sys:ro
      - /:/rootfs:ro
    command:
      - --path.procfs=/host/proc
      - --path.sysfs=/host/sys
      - --path.rootfs=/rootfs
      - --collector.filesystem.mount-points-exclude=^/(sys|proc|dev|host|etc)($$|/)
    restart: unless-stopped

volumes:
  monitora_data:
```

> **Hot-reload note with Docker bind mounts:** If you mount a single file (`./config/targets.json:/app/config/targets.json:ro`), editors that perform atomic save-and-rename on the host can change the file's inode outside the container. Mount the directory instead (`./config:/app/config:ro`) if you want live hot-reload inside Docker!

Build and start the production stack:

```bash
docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml up -d
```

---

## 4. Configure Domain and HTTPS (Reverse Proxy)

Point a DNS `A` (and optionally `AAAA`) record such as `status.yourdomain.com` to your server's public IP address.

### Option A — Caddy (Automatic HTTPS)

Install [Caddy](https://caddyserver.com/docs/install) and configure `/etc/caddy/Caddyfile`:

```caddyfile
status.yourdomain.com {
    reverse_proxy 127.0.0.1:3000
}
```

Reload Caddy:

```bash
sudo systemctl reload caddy
```

Caddy automatically obtains and renews Let's Encrypt TLS certificates and forwards `X-Forwarded-For`.

### Option B — Nginx + Certbot

Create `/etc/nginx/sites-available/monitora`:

```nginx
server {
    listen 80;
    server_name status.yourdomain.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 15s;
    }
}
```

Enable the site and provision TLS with Certbot:

```bash
sudo ln -s /etc/nginx/sites-available/monitora /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d status.yourdomain.com
```

---

## 5. Verify the Deployment

1. Check container status and Docker healthcheck:
   ```bash
   docker compose -f docker-compose.prod.yml ps
   ```
   The `monitor` service should report `(healthy)`.

2. Check application startup logs:
   ```bash
   docker compose -f docker-compose.prod.yml logs --tail=50 monitor
   ```
   Confirm targets loaded, SQLite opened cleanly, and the HTTP server is listening.

3. Verify the local and public endpoints:
   ```bash
   curl -fsS http://127.0.0.1:3000/health
   curl -fsSI https://status.yourdomain.com/api/status
   ```
   Confirm `200 OK` and security headers (`Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`).

4. Verify persistence across restarts:
   ```bash
   docker compose -f docker-compose.prod.yml restart monitor
   ```
   Reload `https://status.yourdomain.com` and confirm uptime history and service states remain intact.

---

## 6. Updates and Maintenance

### Updating Monitora

```bash
cd /opt/monitora
git pull origin main
docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml up -d
```

SQLite migrations execute automatically and transactionally on startup when a newer schema version is detected.

### Updating Targets Without Restart

If you mounted `./config:/app/config:ro`, editing `/opt/monitora/config/targets.json` triggers automatic validation and hot-reload within ~300 ms without container downtime.

### Backing Up SQLite

Schedule a daily cron job using SQLite's online `VACUUM INTO` backup procedure documented in [`OPERATIONS.md`](OPERATIONS.md#safe-online-backups), and copy backups off-host.
