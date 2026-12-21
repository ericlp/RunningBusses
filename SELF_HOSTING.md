# Self-hosting RunningBusses

Run a shared, passkey-protected instance of RunningBusses for your running group using a single Docker container backed by SQLite — zero external OAuth apps, zero API keys, and no `SESSION_SECRET` to manage. The static GitHub Pages site remains completely unchanged.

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
4. **Get the first-boot invite link from the logs:**
   ```sh
   docker compose logs runningbusses
   ```
   When no members exist yet, the server prints a one-time invite URL (`https://buses.example.com/?invite=...`, valid for 24 hours). Open it in your browser, enter your runner name, and register a passkey (Face ID, Touch ID, Windows Hello, or password manager).

   If the first-boot invite expires before anyone uses it, simply restart the container (`docker compose restart`) to generate a fresh one.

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

**Important:** `PUBLIC_URL` must be a root domain or subdomain (no sub-path). Changing the domain later invalidates existing passkeys because WebAuthn binds passkeys to the hostname.

## Migrating from GitHub Pages

To keep everyone's runner history linked cleanly to their accounts, follow this order:

1. On the static GitHub Pages site, open **⚙ → Backup → Export** to download your JSON backup.
2. Register the **first member** using the bootstrap invite link from `docker compose logs`.
3. Open **⚙ → Backup → Import…**, select your backup file, and choose **Replace**.
4. Open **⚙ → Group & Passkeys → Create invite** to generate one-time invite links for your teammates. When they open their link, they can tap their existing runner name from the imported list to claim it.

## Inviting members, second devices & passkey recovery

- **Invite a teammate:** any signed-in member can click **⚙ → Group & Passkeys → Create invite** to create a single-use link (valid 24 hours).
- **Add a second device:** open **⚙ → Group & Passkeys → Add passkey** on your signed-in device (or sign in via a synced passkey manager).
- **Lost device (social recovery):** any other signed-in member can click **Reset passkey** next to your name in **⚙ → Group & Passkeys** and send you the one-time recovery link.
- **Total lockout (CLI escape hatch):** if you host solo or everyone loses their devices, generate a one-time recovery link from the server terminal:
  ```sh
  docker compose exec runningbusses node dist-server/cli.js recovery "Your Name"
  ```

## Automatic rollback snapshots

Before every save, the server stores a copy of the previous state in SQLite (keeping the last 20 saves, tagged with who saved). Open **⚙ → Recent saves** to restore an earlier version in one click if something is overwritten by mistake.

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

- **Minimal runtime dependencies:** the server uses Node 24 built-ins (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:path`) plus `@simplewebauthn/server` for WebAuthn verification, installed with `npm ci --ignore-scripts --omit=dev`.
- **Hardened container:** runs as non-root `node` user with a read-only root filesystem (`read_only: true`), `cap_drop: [ALL]`, and `no-new-privileges:true`. Only the `/data` volume is writable.
- **Sessions & HTTP hardening:** 256-bit opaque session tokens stored `SHA-256`-hashed in SQLite, `__Host-rb_session` `HttpOnly; Secure; SameSite=Lax` cookies over HTTPS, single-use 5-minute WebAuthn challenges, `/auth/*` rate limiting, `Origin`/`Sec-Fetch-Site` CSRF checks, strict `Content-Security-Policy`, and request size/timeout caps.
