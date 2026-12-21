# 085 – Passkey auth, invite codes & runner accounts

Status: todo (Phase 2 of [083 – Self-hosted group edition](083-self-hosted-group-edition.md); depends on [084](084-storage-adapter-and-server-skeleton.md)).

Goal: gate a self-hosted instance behind WebAuthn passkeys and single-use invite codes with zero third-party OAuth setup, linking each account 1-to-1 to a runner name in `people`.

## Decisions

- **WebAuthn passkeys (via `@simplewebauthn/server`):**
  - The **only** runtime npm dependency on the server (installed in Docker via `npm ci --ignore-scripts --omit=dev`). Zero external OAuth apps, API keys, or email infrastructure required.
  - Server config needs only `PUBLIC_URL` (derives WebAuthn `rpID` and expected `origin`) and an optional `BOOTSTRAP_INVITE` env var. No `SESSION_SECRET` required — session and invite tokens are 256-bit `crypto.randomBytes(32)` opaque tokens stored only as `SHA-256` hashes in SQLite.
  - **First-user bootstrap:** if the `users` table is empty on startup, automatically create a one-time bootstrap invite (using `BOOTSTRAP_INVITE` if set, otherwise a generated token) and print the invite URL to server stdout. Restarting while `users` is still empty mints a fresh bootstrap invite if the previous one expired. No cookies, passkeys, or subsequent invite URLs are ever logged.
- **Single-use invite, social recovery & CLI lockout escape hatch:**
  - SQLite table `invites (token_hash PRIMARY KEY, kind CHECK(kind IN ('join', 'recovery')), target_user_id, created_by_user_id, expires_at, used_at)`.
  - Any logged-in member can click **"Create invite"** in Settings to generate a single-use link (valid 24 hours, e.g. `<PUBLIC_URL>/?invite=<token>`) to paste into the group chat.
  - **Second device:** any logged-in user can register an additional passkey from Settings ("Add passkey").
  - **Social passkey recovery:** if a member loses their device/passkey, any other logged-in member can click **"Reset passkey"** next to that member in Settings to generate a one-time `recovery` invite bound to `target_user_id` that lets them register a fresh passkey for their existing account.
  - **CLI lockout recovery:** provide a minimal CLI command (`docker compose exec app node server/cli.mjs recovery <name>`) that mints a one-time recovery invite directly in SQLite so a solo host (or a group where everyone lost their devices) can never be permanently locked out.
- **1-to-1 runner accounts (compatible with [038 – People and participants](038-people.md)):**
  - `course.participants` remains plain `string[]` (trimmed, case-insensitive, max 40 chars) so backups, share links, and `src/domain/stats.ts` work identically in both static and hosted modes.
  - SQLite tables:
    - `users (id PRIMARY KEY, person_name UNIQUE COLLATE NOCASE, created_at)`
    - `passkeys (credential_id PRIMARY KEY, user_id REFERENCES users(id) ON DELETE CASCADE, public_key, counter, transports, label, created_at)`
    - `sessions (token_hash PRIMARY KEY, user_id REFERENCES users(id) ON DELETE CASCADE, expires_at)`
  - **Onboarding on invite redemption:**
    1. Open invite link → pick an existing unclaimed name from `people` (e.g. after importing a backup) **or** type a new runner name (added to `people` atomically).
    2. Register passkey (Face ID / Touch ID / password manager) → signed in immediately.
  - **Guest runners:** unclaimed names in `people` continue to work normally as guest runners and can be claimed whenever that person redeems an invite later.
  - **No renaming across courses** (consistent with [038](038-people.md)). Backup imports normalize casing of participant names that match an existing `users.person_name` case-insensitively.
- **Sessions & security:**
  - Opaque 256-bit server-side session token stored `SHA-256`-hashed in SQLite, sent in an `HttpOnly`, `SameSite=Lax`, `Path=/` cookie named `__Host-rb_session` with `Secure` when `PUBLIC_URL` is `https://` (`rb_session` on `http://localhost` dev).
  - Short-lived (5-minute), single-use WebAuthn challenges stored server-side with bounded table size and consumed on first use.
  - Built-in in-memory rate limiting on `/auth/*` endpoints (login, invite lookup/redemption, passkey registration).
  - Origin / `Sec-Fetch-Site` check on mutating `/api/*` and `/auth/*` requests.
  - All `/api/*` endpoints (except `/api/health`, `/auth/*`, and `/api/me`) require a valid session (`401` otherwise).
  - Remove the temporary `ALLOW_UNAUTHENTICATED_DEV` flag from [084](084-storage-adapter-and-server-skeleton.md).
- **Documentation (`SELF_HOSTING.md`):**
  - Update `SELF_HOSTING.md` with the full first-boot walkthrough (`docker compose logs` to copy the bootstrap invite link), the recommended GitHub Pages migration order (first user signs in → Replace-import JSON backup → invite teammates to claim their names), social recovery, and the CLI lockout recovery command.
- **Frontend UX (hosted mode only):**
  - Unauthenticated gate: **"Sign in with passkey"** button + **"Have an invite code?"** input (auto-opened when visiting `/?invite=...`).
  - Completion dialog pre-selects the signed-in user's runner name plus previous runners.
  - Progress panel highlights the signed-in user's row and distinguishes member accounts from unclaimed guests.
  - Settings ("Group & Passkeys" / "Grupp & Passkeys"): signed-in name, sign out, add/remove own passkeys, create invite link, list members (with "Reset passkey" recovery link and remove member).
  - All new strings added to `sv`, `en`, and `fr`.

## Validation

- Server tests covering: bootstrap invite creation on empty DB, invite expiry & single-use enforcement, WebAuthn registration & login verification, claiming an existing unclaimed name vs. creating a new name, duplicate-name rejection (`409`), second passkey registration, social recovery flow, session expiry/logout, and CSRF/Origin checks.
- Hosted E2E journey (using Chromium's CDP virtual WebAuthn authenticator in Playwright) covering bootstrap invite → register passkey → reload session → invite second user → complete course with auto-selected runner.
