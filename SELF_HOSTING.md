# Self-hosting RunningBusses

Run a shared instance of RunningBusses for your running group using a single Docker container backed by SQLite, while keeping the static GitHub Pages version untouched.

> **Status:** Phase 1 ([plan 084](plans/084-storage-adapter-and-server-skeleton.md)) provides the shared SQLite server, automatic snapshot rollback, and Docker image. Passkey login and invite links arrive in Phase 2 ([plan 085](plans/085-passkey-auth-and-runner-accounts.md)). Until Phase 2 lands, the server requires `ALLOW_UNAUTHENTICATED_DEV=true` and must **not** be exposed directly to the public internet without your own access control.

## Quick start (Docker Compose)

1. Copy the example compose file:
   ```sh
   cp docker-compose.example.yml docker-compose.yml
   ```
2. Set `PUBLIC_URL` in `.env` (or directly in `docker-compose.yml`):
   ```env
   PUBLIC_URL=https://buses.example.com
   ```
   For local desktop testing only, `PUBLIC_URL=http://localhost:8080` is allowed. Any non-localhost host **must** use `https://`.
3. Start the container:
   ```sh
   docker compose up -d
   ```
   Or build locally from source instead of pulling from GHCR:
   ```sh
   docker build -t runningbusses .
   ```

## HTTPS is required for phones

Browsers require a secure context (`https://`) for WebAuthn passkeys, `crypto.subtle`, Service Workers, and `Secure` cookies. Put a TLS reverse proxy in front of `127.0.0.1:8080`:

- **Caddy** (automatic Let's Encrypt):
  ```caddy
  buses.example.com {
      reverse_proxy 127.0.0.1:8080
  }
  ```
- **Tailscale Serve** (private tailnet HTTPS with zero port forwarding):
  ```sh
  tailscale serve --bg 8080
  ```
- **Cloudflare Tunnel:** point the tunnel service to `http://127.0.0.1:8080` and set `PUBLIC_URL` to your tunnel hostname.

**Important:** `PUBLIC_URL` must be a root domain or subdomain (no sub-path). Changing the domain later will invalidate existing passkeys once Phase 2 is enabled.

## Migrating from GitHub Pages

1. On the static GitHub Pages site, open **⚙ → Backup → Export** to download your JSON backup.
2. Open your self-hosted instance, go to **⚙ → Backup → Import…**, and choose **Replace**.
3. Your courses, people, and completion history are now stored in SQLite on the server.

## Automatic rollback snapshots

Before every save, the server stores a copy of the previous state in SQLite (keeping the last 20 saves). Open **⚙ → Recent saves** to restore an earlier version in one click if something is overwritten by mistake.

## Updating & monthly transit data

Västtrafik transit data (`public/data/`) is baked into the Docker image and rebuilt automatically when the monthly refresh updates `master`. To update both the app and transit data:

```sh
docker compose pull && docker compose up -d
```

Database schema migrations run automatically on startup.

## Backing up SQLite

All shared group data lives in `/data/runningbusses.db` inside the `rb_data` volume. Back up the volume (or export a JSON backup from Settings) before major upgrades:

```sh
docker compose exec runningbusses node -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync('/data/runningbusses.db'); db.exec(\"VACUUM INTO '/data/backup.db'\");"
```

## Security design

- **Minimal runtime dependencies:** the server uses Node 24 built-ins (`node:http`, `node:sqlite`, `node:fs`, `node:path`) with zero framework or native-addon dependencies.
- **Hardened container:** runs as non-root `node` user with a read-only root filesystem (`read_only: true`), `cap_drop: [ALL]`, and `no-new-privileges:true`. Only the `/data` volume is writable.
- **HTTP hardening:** strict `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Origin`/`Sec-Fetch-Site` checks on mutating endpoints, request-size caps, and HTTP timeouts.
