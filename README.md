# MC Panel — Self-Hosted Multi-Server Minecraft Control Panel

A lightweight, self-hosted web control panel for managing one or more Dockerized Minecraft servers — featuring live resource telemetry, real-time WebSocket console, persistent RCON, file manager with CodeMirror 6 editor, automated backups with optional multi-account Google Drive sync, and granular per-server RBAC.

> **Status:** Production-tested on a self-hosted Linux server running Docker. All environment-specific values, domains, and credentials are configured via `.env`.

## Key Features

- **Multi-Server Management & Per-Server RBAC** — Register multiple Minecraft Docker containers (`itzg/minecraft-server`), share individual servers with team members, and assign granular permissions (`view_dashboard`, `console_send`, `config_edit`, `files_manage`, `backup_manage`, power controls).
- **Live Monitoring Dashboard** — Real-time CPU, memory, player count, uptime, and network RX/TX speed charts powered by Docker stats and Minecraft Server List Ping (SLP) with **zero RCON overhead** during polling.
- **Real-Time Console & Persistent RCON** — Stream live container logs over WebSocket and send serialized commands over a persistent, auto-reconnecting RCON connection.
- **Full File Manager & Config Editor** — Browse, search, upload (chunked with retry), extract archives, move/copy, restore from trash, and edit YAML/JSON/properties files in-browser with CodeMirror 6 syntax highlighting and validation.
- **Searchable Server Config & Live Game Rules** — Manage `server.properties` and live in-game rules (supports Purpur and NeoForge/Paper outputs) with restart-required detection.
- **Local & Multi-Account Google Drive Backups** — Manual and scheduled weekly backups with retention limits, separate pre-restore safety backups, background job execution with progress, and optional resumable chunked uploads to Google Drive (`drive.file` scope) verified with MD5 checksums.
- **Optional Resource Anti-OOM Lock** — Pause Minecraft server starts/restarts whenever a configured high-priority Docker container (e.g., an AI/GPU worker sharing the same host) is running.
- **Public Modpack Downloads & OAuth Pages** — Optional allowlisted `/api/modpack` downloads and configurable `/privacy` and `/terms` pages driven by `.env`.

## Architecture

```text
Browser (Desktop / Mobile)
        │  HTTPS / WebSocket
        ▼
Reverse Proxy (Caddy / Nginx / Cloudflare Tunnel)
        │  PANEL_TRUSTED_PROXIES
        ▼
MC Panel (Node.js 22 + Express + ws + SQLite)
  ├── Docker Engine API (dockerode) ──► Start / Stop / Restart / Stats / Logs / Lock Check
  ├── Minecraft SLP (TCP)           ──► Player Count / Version / Status Polling
  ├── RCON (TCP, persistent)        ──► Commands / TPS / Live Gamerules
  ├── Filesystem Mounts             ──► Worlds, Configs, Backups, Trash, Modpacks
  └── Google Drive API (optional)   ──► Resumable MD5 Uploads & Restores (drive.file)
```

## Tech Stack

| Layer | Technology |
| --- | --- |
| Backend | Node.js 22, Express 4, `ws`, `dockerode`, `rcon-client`, `yaml`, built-in `node:sqlite` |
| Frontend | Vanilla JS, CSS, CodeMirror 6 (`esbuild` bundle), responsive mobile-friendly layout |
| Storage | SQLite (`panel.db`) + local filesystem mounts + optional Google Drive (`drive.file`) |
| Containerization | Docker & Docker Compose (`node:22-alpine`) |
| Testing | Built-in `node:test` + `node:assert/strict` (54 unit & integration tests) |

## Quick Start (Docker Compose)

1. **Copy templates and configure environment variables:**
   ```bash
   cp .env.example .env
   cp docker-compose.example.yml docker-compose.yml
   ```

2. **Generate required secrets:**
   ```bash
   # Admin password hash (scrypt)
   node panel/src/hash-password.js "ReplaceWithStrongPassword!"

   # Session secret (64 hex chars)
   openssl rand -hex 32
   ```
   Paste the outputs into `PANEL_PASSWORD_HASH` and `PANEL_SESSION_SECRET` in `.env`, and update `RCON_PASSWORD`, `PANEL_PUBLIC_URL`, `MC_PUBLIC_ADDRESS`, and `MC_LAN_ADDRESS`.

3. **Start the stack:**
   ```bash
   docker compose up -d --build
   ```
   By default `mc-panel` binds to `127.0.0.1:3000`. Put a reverse proxy (Caddy, Nginx, or Cloudflare Tunnel) in front for HTTPS and set `PANEL_TRUSTED_PROXIES` to the proxy's IP/CIDR.

4. **Verify health:**
   ```bash
   curl http://127.0.0.1:3000/api/health
   ```

## Local Development & Tests

```bash
cd panel
npm ci
npm test
npm run build:editor   # only needed when editing panel/tools/editor.js
npm start
```

> **Windows Note:** All 54 tests run natively on Windows with `node:test`. Ensure `C:\Windows\System32` precedes Git Bash utilities in `PATH` if running tar-based backup tests outside PowerShell.

## Environment Variables Reference

| Group | Variables | Purpose |
| --- | --- | --- |
| Core & Auth | `PORT`, `PANEL_APP_NAME`, `PANEL_PUBLIC_URL`, `PANEL_CONTACT_EMAIL`, `PANEL_USER`, `PANEL_PASSWORD_HASH`, `PANEL_SESSION_SECRET`, `PANEL_TRUSTED_PROXIES` | Server binding, branding/legal pages, admin seeding, session signing, proxy IP trust |
| Paths & Docker | `DOCKER_SOCKET`, `PANEL_DATA_DIR`, `MC_DATA_DIR`, `BACKUPS_DIR`, `DOWNLOADS_DIR`, `PANEL_SERVER_ROOTS` | Storage locations and allowed container mount roots |
| Default Server | `MC_SERVER_NAME`, `MC_CONTAINER`, `MC_VERSION_LABEL`, `MC_PUBLIC_ADDRESS`, `MC_LAN_ADDRESS`, `MC_SLP_HOST`, `MC_SLP_PORT`, `RCON_HOST`, `RCON_PORT`, `RCON_PASSWORD`, `MC_SHOW_MODPACK` | Initial server registration and connectivity |
| Google Drive (Optional) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GDRIVE_REDIRECT_URI`, `GDRIVE_TOKEN_KEY` | Multi-account OAuth 2.0 backup (`drive.file` scope) |
| Anti-OOM Lock (Optional) | `RESOURCE_LOCK_CONTAINER`, `RESOURCE_LOCK_REASON` | Block server start/restart while a specified container is running |

See [`.env.example`](.env.example) for full defaults and comments.

## Security Highlights

- **Password & Session Hardening** — `scrypt` password hashing with per-user salt; HMAC-signed session cookies tied to a password version hash so changing/resetting a password invalidates old sessions immediately.
- **Reverse Proxy Aware Lockout** — `CF-Connecting-IP` / `X-Forwarded-For` headers are only trusted when requests originate from `PANEL_TRUSTED_PROXIES`.
- **Encrypted Cloud Tokens** — Google OAuth refresh tokens are encrypted at rest with AES-256-GCM inside `panel.db`.
- **Filesystem & Archive Guards** — Strict path traversal confinement inside allowed server roots, allowlisted modpack downloads, and zip-slip protection on world archive extraction.
- **Production Tip** — Mounting `/var/run/docker.sock` grants elevated privileges on the Docker host. For shared hosts, front the socket with a restricted Docker Socket Proxy and never expose port `3000` directly to the public internet.

## License

This project is licensed under the [MIT License](LICENSE).
