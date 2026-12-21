# 083 – Self-hosted group edition (umbrella plan)

Status: todo (roadmap agreed; broken into two lean phases below).

Goal: ship a **parallel, self-hosted release** of RunningBusses backed by SQLite and passkey login so a running group can share courses, progress, and completion history without passing backup files or share links around — while keeping the existing static GitHub Pages site completely unchanged.

## Core architecture

- **One repository, two release artifacts:**
  - **Static release (GitHub Pages):** unchanged. Built in `local` mode (IndexedDB + `localStorage`), zero backend, zero auth UI.
  - **Self-hosted release (Docker image):** packages the same Vite frontend built in `remote` mode together with a thin Node 24 + built-in `node:sqlite` server (`server/`) in a single multi-stage, multi-arch (`linux/amd64` + `linux/arm64`) `Dockerfile`, also auto-published to GitHub Container Registry (`ghcr.io`) on push/release so a host can either pull the image or build locally. One container + one mounted `/data` volume + `PUBLIC_URL` (root domain/subdomain) is all a host needs — zero third-party OAuth apps, zero API keys, and no `SESSION_SECRET` to manage.
- **Security & minimal dependency surface:**
  - Server runtime uses Node 24 built-ins (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:path`) with zero framework/ORM/native-addon dependencies; only `@simplewebauthn/server` is installed at runtime in Phase 2 (via `npm ci --ignore-scripts --omit=dev`).
  - Hardened container defaults: non-root `USER node`, read-only root filesystem (`read_only: true`), `cap_drop: [ALL]`, `no-new-privileges`, strict security headers, `__Host-` session cookies over HTTPS, Origin/CSRF checks, request size/timeout caps, and `/auth/*` rate limiting.
- **Documentation (`SELF_HOSTING.md` + `README.md`):**
  - Add a short **Self-hosting** section in `README.md` linking to a step-by-step `SELF_HOSTING.md` covering Docker Compose setup, HTTPS reverse-proxy examples (Caddy, Cloudflare Tunnel, Tailscale Serve), grabbing the first-boot invite link from `docker compose logs`, migrating an existing GitHub Pages JSON backup before inviting teammates, monthly transit updates (`docker compose pull && docker compose up -d`), SQLite backup, and lockout recovery.
- **What moves to the database vs. what stays on the device:**
  - **Database (shared across the group):** `courses`, `people`, `log`, automatic state snapshot history (for rollback), `users` (1-to-1 with runner names), WebAuthn passkeys, sessions, and one-time invite/recovery codes.
  - **Device (`localStorage` / IndexedDB):** personal UI preferences (theme, map style, language, filters, sort, radius, solo-course toggle), OSM tile cache, cached transit dataset/sidecars, and **unsaved drafts** (so two runners planning routes at the same time never overwrite each other's draft).
- **High-trust flat group (no permission tiers):**
  - Every logged-in member is equal: create/edit/complete/unlock/delete courses, merge or replace backups, create invites, and issue passkey recovery links.
  - Instead of role-based locks, SQLite automatically retains the last N state snapshots so any accidental overwrite can be rolled back cleanly.
- **Transit dataset stays static:** `public/data/` (catalogue, category geometry, elevation, runnable GPX sidecars) continues to be built and served as immutable static files by the container. It does not move into SQLite.
- **Reuses existing domain and concurrency model:** `src/domain/` stays pure and mode-agnostic. The server speaks `GET`/`PUT /api/state` matching [UserStore](../src/data/store.ts)'s optimistic `revision` check (`409 Conflict` on stale writes).
- **Phone access requires HTTPS:** Self-hosting over `http://localhost:8080` works for local desktop testing, but phones require HTTPS (e.g. via Caddy, Cloudflare Tunnel, or Tailscale Serve) because browsers require a secure context for WebAuthn passkeys, `crypto.subtle`, Service Workers, and `Secure` cookies.

## Phased implementation plans

Each phase is independently buildable, testable, and shippable:

1. **[084 – Storage adapter, SQLite server & Dockerfile](084-storage-adapter-and-server-skeleton.md)**
   Extract a storage interface from `UserStore`, add `RemoteUserStore` (`GET`/`PUT /api/state`), build the Node 24 + SQLite server with automatic snapshot history, make `public/sw.js` bypass `/api/*` and `/auth/*`, and add the multi-stage `Dockerfile` + GHCR workflow.
2. **[085 – Passkey auth, invite codes & runner accounts](085-passkey-auth-and-runner-accounts.md)**
   Gate the hosted app behind WebAuthn passkeys and single-use invite links (with first-boot bootstrap invite), linking each account 1-to-1 to a runner name in `people` with social passkey recovery.

## Related independent plan

- **[086 – Split a long route into two parts](086-split-route-into-parts.md)**
  Allows courses to track Half 1 and Half 2 of a long route (split at a runnable-reachable bus stop) so an injured runner can run >20 km lines in two ~10 km courses. Works identically in both static and self-hosted modes.

## Non-goals (for v1 of hosted mode)

- Multi-tenant hosting (one container = one running group).
- Permission tiers / RBAC (flat high-trust group + automatic SQLite snapshots).
- Offline read-only state mirroring in hosted mode (show a clean "Can't reach server — Retry" message when offline).
- Real-time collaborative editing / WebSockets (refresh-on-focus + `409 Conflict` reload is sufficient for a small group).
- Replacing or deprecating the static GitHub Pages deployment.
