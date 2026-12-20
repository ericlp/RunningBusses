# 085 – Passkey auth, invite codes & runner accounts

Status: todo (Phase 2 of [083 – Self-hosted group edition](083-self-hosted-group-edition.md); depends on [084](084-storage-adapter-and-server-skeleton.md)).

Goal: gate a self-hosted instance behind WebAuthn passkeys and single-use invite codes with zero third-party OAuth setup, linking each account 1-to-1 to a runner name in `people`.

## Decisions

- **WebAuthn passkeys (via `@simplewebauthn/server`):**
  - Zero external OAuth apps, API keys, or email infrastructure required.
  - Server config needs only `PUBLIC_URL` (derives WebAuthn `rpID` and expected `origin`), `SESSION_SECRET`, and an optional `BOOTSTRAP_INVITE` env var.
  - **First-user bootstrap:** if the `users` table is empty on startup, automatically create a one-time bootstrap invite (using `BOOTSTRAP_INVITE` if set, otherwise a generated token) and print the invite URL to server stdout.
- **Single-use invite & recovery codes:**
  - SQLite table `invites (token_hash PRIMARY KEY, kind CHECK(kind IN ('join', 'recovery')), target_user_id, created_by_user_id, expires_at, used_at)`.
  - Any logged-in member can click **"Create invite"** in Settings to generate a single-use link (valid 24 hours, e.g. `<PUBLIC_URL>/?invite=<token>`) to paste into the group chat.
  - **Second device:** any logged-in user can register an additional passkey from Settings ("Add passkey").
  - **Social passkey recovery:** if a member loses their device/passkey, any other logged-in member can click **"Reset passkey"** next to that member in Settings to generate a one-time `recovery` invite bound to `target_user_id` that lets them register a fresh passkey for their existing account.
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
  - Opaque server-side session token in an `HttpOnly`, `SameSite=Lax`, `Secure` (when `PUBLIC_URL` is `https://`) cookie.
  - Short-lived WebAuthn challenges stored server-side and consumed on first use.
  - Origin/Referer check on mutating `/api/*` requests.
  - All `/api/*` endpoints (except `/api/health`, `/auth/*`, and `/api/me`) require a valid session (`401` otherwise).
- **Frontend UX (hosted mode only):**
  - Unauthenticated gate: **"Sign in with passkey"** button + **"Have an invite code?"** input (auto-opened when visiting `/?invite=...`).
  - Completion dialog pre-selects the signed-in user's runner name plus previous runners.
  - Progress panel highlights the signed-in user's row and distinguishes member accounts from unclaimed guests.
  - Settings ("Group & Passkeys" / "Grupp & Passkeys"): signed-in name, sign out, add/remove own passkeys, create invite link, list members (with "Reset passkey" recovery link and remove member).
  - All new strings added to `sv`, `en`, and `fr`.

## Validation

- Server tests covering: bootstrap invite creation on empty DB, invite expiry & single-use enforcement, WebAuthn registration & login verification, claiming an existing unclaimed name vs. creating a new name, duplicate-name rejection (`409`), second passkey registration, social recovery flow, session expiry/logout, and CSRF/Origin checks.
- Hosted E2E journey (using Chromium's CDP virtual WebAuthn authenticator in Playwright) covering bootstrap invite → register passkey → reload session → invite second user → complete course with auto-selected runner.
