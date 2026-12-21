# 084 – Storage adapter, SQLite server & Dockerfile

Status: done (Phase 1 of [083 – Self-hosted group edition](083-self-hosted-group-edition.md)).

Goal: introduce a clean storage boundary in the frontend, a minimal Node 24 + SQLite server that persists shared group state with automatic snapshot history, and a single `Dockerfile` (plus GHCR image publishing) that anyone can run locally. Auth comes next in [085](085-passkey-auth-and-runner-accounts.md).

## Decisions

- **Mode selection:** Vite build-time flag `VITE_STORAGE_MODE=local|remote` (default `local`).
  - `local` produces the exact current GitHub Pages bundle with zero server/auth code paths active.
  - `remote` uses `RemoteUserStore` for shared state (`courses`, `people`, `log`) while keeping `draft` in IndexedDB and UI preferences in `localStorage`.
- **Storage interface (`src/data/store.ts`):**
  - Extract a `UserStoreApi` interface matching the existing `UserStore` contract (`load()`, `save(entries, kind)`, `loadRecovery()`), implemented by `LocalUserStore` (existing IndexedDB logic) and `RemoteUserStore` (`GET`/`PUT /api/state`).
  - Keep `WriteConflict` semantics identical: `RemoteUserStore` sends `expectedRevision`, receives `409 Conflict` if another runner saved meanwhile, and surfaces the existing conflict recovery UI.
  - Refresh shared state when the browser tab regains focus/visibility (if not mid-edit) so phones pick up each other's completions without a manual reload.
  - **Dataset auto-reconciliation:** serialize via the normal `expectedRevision` check (if another client already reconciled and bumped the revision, reload cleanly instead of double-writing).
- **Server (`server/`):**
  - Node 24 (matching `mise.toml`) using **only Node built-ins** (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:path`) — zero runtime npm dependencies and zero native C++ addons.
  - SQLite (`DatabaseSync`, `WAL` mode, `PRAGMA foreign_keys = ON`) stored at `DATA_DIR/runningbusses.db` (default `/data/runningbusses.db`, `0600` permissions). Automatic idempotent schema migrations on startup.
  - Config: `PUBLIC_URL` (required, root domain/subdomain only — no sub-path in v1; fails closed if missing, invalid, or plain `http://` on a non-localhost host), `PORT` (default `8080`), `DATA_DIR` (default `/data`).
  - Serves static `dist/` assets with strict canonical path-traversal checks alongside:
    - `GET /api/health` – liveness + SQLite connectivity check.
    - `GET /api/state` – returns `{ revision, courses, people, log }`.
    - `PUT /api/state` – atomic SQLite transaction checking `expectedRevision`, validating payload shape/size, saving the previous state into `state_snapshots` (capped to the last 20 snapshots so any accidental overwrite or bad Replace import can be rolled back), writing updated entries, and returning the new `revision` (or `409 Conflict`).
    - `GET /api/snapshots` / `POST /api/snapshots/:id/restore` – list recent snapshots (with timestamp & who saved) and restore a previous snapshot atomically, surfaced via a simple **"Recent saves / Restore"** section in Settings (hosted mode only, strings in `sv`, `en`, `fr`).
  - **Built-in HTTP hardening:** strict security headers (`Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`), hard request-body byte limit before JSON parsing, HTTP request/header timeouts, and `Origin` / `Sec-Fetch-Site` check on mutating requests.
  - **No open public mode without auth in production:** until [085](085-passkey-auth-and-runner-accounts.md) lands, require an explicit `ALLOW_UNAUTHENTICATED_DEV=true` env var to start the server so an unauthenticated instance is never exposed by accident.
- **Service worker (`public/sw.js`) & offline behaviour:**
  - Bypass caching for `/api/*` and `/auth/*` completely (network-only).
  - No separate offline IndexedDB state mirror in hosted mode: if the server cannot be reached, show a clear "Can't reach server — Retry" message.
- **Docker packaging, HTTPS, docs & delivery:**
  - Multi-stage, multi-arch (`linux/amd64` + `linux/arm64`) `Dockerfile`: build `dist/` with `VITE_STORAGE_MODE=remote` and compile `server/` in the builder stage (`npm ci --ignore-scripts`); copy only `dist/` and compiled `server/` into a slim Node 24 runtime image running as non-root `USER node`, compatible with a read-only root filesystem (`read_only: true`, only `/data` writable), declaring `VOLUME /data`, exposing `8080`, and including `HEALTHCHECK`.
  - Add a GitHub Actions workflow step to build and push the multi-arch container image to GitHub Container Registry (`ghcr.io/<owner>/runningbusses`) on push to `master` and on release tags, while keeping the `Dockerfile` directly buildable locally. (Note: GHCR packages default to private on first push until flipped to public in GitHub package settings.)
  - Provide a hardened `docker-compose.example.yml` (`read_only: true`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, named volume `rb_data:/data`), `.env.example`, a short **Self-hosting** section in `README.md`, and `SELF_HOSTING.md` (with Caddy / Cloudflare Tunnel / Tailscale Serve HTTPS examples, warning that changing `PUBLIC_URL` invalidates passkeys, updating via `docker compose pull && docker compose up -d`, and SQLite backups).

## Validation

- Existing `npm run check` remains green for `local` mode, and CI also validates `VITE_STORAGE_MODE=remote` typecheck + build so the two modes never drift.
- Unit/integration tests for `server/` (SQLite persistence, `409` revision conflicts, snapshot history cap & restore, payload validation, static serving) and `RemoteUserStore`.
- Docker build smoke test verifying container startup, `/api/health`, and state round-trip across container restart with a mounted volume.
