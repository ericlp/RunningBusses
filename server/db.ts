import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const MAX_SNAPSHOTS = 20;
const MAX_CHALLENGES = 500;
const MAX_PERSON_LEN = 40;

export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export interface UserRecord {
  id: string;
  personName: string;
  createdAt: string;
}

export interface MemberSummary extends UserRecord {
  passkeyCount: number;
}

export interface PasskeyRecord {
  credentialId: string;
  userId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  label: string;
  createdAt: string;
}

export interface PasskeySummary {
  credentialId: string;
  label: string;
  createdAt: string;
}

export type InviteKind = 'join' | 'recovery';

export type InviteInspection =
  | {
      valid: true;
      kind: InviteKind;
      targetUser: UserRecord | null;
      unclaimedPeople: string[];
    }
  | { valid: false; reason: 'invalid' | 'expired' | 'used' };

export interface ChallengeRecord {
  id: string;
  challenge: string;
  kind: 'register_invite' | 'register_device' | 'login';
  inviteTokenHash: string | null;
  userId: string | null;
  personName: string | null;
  expiresAt: string;
}

export type CompleteInviteResult =
  | { ok: true; user: UserRecord }
  | { ok: false; reason: 'invite_invalid' | 'name_taken' | 'duplicate_credential' | 'invalid_name' };

export interface SharedStateRecord {
  revision: number;
  courses: unknown[];
  people: string[];
  log: unknown[];
}

export interface SnapshotSummary {
  id: number;
  revision: number;
  savedAt: string;
  savedBy: string | null;
  courseCount: number;
}

export type SaveResult =
  | { ok: true; revision: number }
  | { ok: false; currentRevision: number };

export type RestoreResult =
  | { ok: true; state: SharedStateRecord }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'conflict'; currentRevision: number };

interface AppStateRow {
  revision: number;
  courses_json: string;
  people_json: string;
  log_json: string;
  updated_at: string;
  updated_by: string | null;
}

interface SnapshotRow {
  id: number;
  revision: number;
  courses_json: string;
  people_json: string;
  log_json: string;
  course_count: number;
  saved_at: string;
  saved_by: string | null;
}

export class StateDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // Ignore on filesystems that do not support POSIX chmod.
      }
    }
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    const applied = new Set<number>(
      (this.db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map(
        (row) => row.version,
      ),
    );
    if (!applied.has(1)) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const now = new Date().toISOString();
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS app_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            revision INTEGER NOT NULL DEFAULT 0,
            courses_json TEXT NOT NULL DEFAULT '[]',
            people_json TEXT NOT NULL DEFAULT '[]',
            log_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL,
            updated_by TEXT
          );
          CREATE TABLE IF NOT EXISTS state_snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            revision INTEGER NOT NULL,
            courses_json TEXT NOT NULL,
            people_json TEXT NOT NULL,
            log_json TEXT NOT NULL,
            course_count INTEGER NOT NULL,
            saved_at TEXT NOT NULL,
            saved_by TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_state_snapshots_id ON state_snapshots (id DESC);
        `);
        this.db
          .prepare(
            `INSERT OR IGNORE INTO app_state (id, revision, courses_json, people_json, log_json, updated_at)
             VALUES (1, 0, '[]', '[]', '[]', ?)`,
          )
          .run(now);
        this.db
          .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)')
          .run(now);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    if (!applied.has(2)) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const now = new Date().toISOString();
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            person_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
            created_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS passkeys (
            credential_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            public_key BLOB NOT NULL,
            counter INTEGER NOT NULL DEFAULT 0,
            transports_json TEXT NOT NULL DEFAULT '[]',
            label TEXT NOT NULL DEFAULT 'Passkey',
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_passkeys_user_id ON passkeys (user_id);

          CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id);

          CREATE TABLE IF NOT EXISTS invites (
            token_hash TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('join', 'recovery')),
            target_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
            created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
            expires_at TEXT NOT NULL,
            used_at TEXT,
            created_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS webauthn_challenges (
            id TEXT PRIMARY KEY,
            challenge TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('register_invite', 'register_device', 'login')),
            invite_token_hash TEXT,
            user_id TEXT,
            person_name TEXT,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
        `);
        this.db
          .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (2, ?)')
          .run(now);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
  }

  ping(): boolean {
    const row = this.db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  getState(): SharedStateRecord {
    const row = this.db
      .prepare('SELECT revision, courses_json, people_json, log_json FROM app_state WHERE id = 1')
      .get() as unknown as AppStateRow;
    return {
      revision: row.revision,
      courses: JSON.parse(row.courses_json) as unknown[],
      people: JSON.parse(row.people_json) as string[],
      log: JSON.parse(row.log_json) as unknown[],
    };
  }

  private recordSnapshot(current: AppStateRow, savedAt: string): void {
    const courses = JSON.parse(current.courses_json) as unknown[];
    this.db
      .prepare(
        `INSERT INTO state_snapshots (revision, courses_json, people_json, log_json, course_count, saved_at, saved_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        current.revision,
        current.courses_json,
        current.people_json,
        current.log_json,
        Array.isArray(courses) ? courses.length : 0,
        savedAt,
        current.updated_by,
      );
    this.db
      .prepare(
        `DELETE FROM state_snapshots
         WHERE id NOT IN (SELECT id FROM state_snapshots ORDER BY id DESC LIMIT ?)`,
      )
      .run(MAX_SNAPSHOTS);
  }

  private canonicalUserNames(): Map<string, string> {
    const rows = this.db.prepare('SELECT person_name FROM users').all() as Array<{ person_name: string }>;
    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(row.person_name.toLowerCase(), row.person_name);
    }
    return map;
  }

  private normalizeStateNames(next: { courses: unknown[]; people: string[]; log: unknown[] }): {
    courses: unknown[];
    people: string[];
    log: unknown[];
  } {
    const canonical = this.canonicalUserNames();
    if (canonical.size === 0) return next;
    const norm = (name: string) => canonical.get(name.trim().toLowerCase()) ?? name.trim();
    const seen = new Set<string>();
    const people: string[] = [];
    for (const p of next.people) {
      const normalized = norm(p);
      const key = normalized.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        people.push(normalized);
      }
    }
    const courses = next.courses.map((course) => {
      if (typeof course !== 'object' || course === null) return course;
      const obj = course as Record<string, unknown>;
      if (!Array.isArray(obj.participants)) return course;
      const participants = obj.participants.map((p) => (typeof p === 'string' ? norm(p) : p));
      return { ...obj, participants };
    });
    return { courses, people, log: next.log };
  }

  saveState(
    expectedRevision: number,
    next: { courses: unknown[]; people: string[]; log: unknown[] },
    savedBy: string | null = null,
  ): SaveResult {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db
        .prepare(
          'SELECT revision, courses_json, people_json, log_json, updated_at, updated_by FROM app_state WHERE id = 1',
        )
        .get() as unknown as AppStateRow;

      if (current.revision !== expectedRevision) {
        this.db.exec('ROLLBACK');
        return { ok: false, currentRevision: current.revision };
      }

      const normalized = this.normalizeStateNames(next);
      const now = new Date().toISOString();
      this.recordSnapshot(current, now);

      const nextRevision = current.revision + 1;
      this.db
        .prepare(
          `UPDATE app_state
           SET revision = ?, courses_json = ?, people_json = ?, log_json = ?, updated_at = ?, updated_by = ?
           WHERE id = 1`,
        )
        .run(
          nextRevision,
          JSON.stringify(normalized.courses),
          JSON.stringify(normalized.people),
          JSON.stringify(normalized.log),
          now,
          savedBy,
        );

      this.db.exec('COMMIT');
      return { ok: true, revision: nextRevision };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listSnapshots(): SnapshotSummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, revision, course_count, saved_at, saved_by
         FROM state_snapshots
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(MAX_SNAPSHOTS) as unknown as SnapshotRow[];
    return rows.map((row) => ({
      id: row.id,
      revision: row.revision,
      savedAt: row.saved_at,
      savedBy: row.saved_by,
      courseCount: row.course_count,
    }));
  }

  restoreSnapshot(
    snapshotId: number,
    expectedRevision: number,
    restoredBy: string | null = null,
  ): RestoreResult {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db
        .prepare(
          'SELECT revision, courses_json, people_json, log_json, updated_at, updated_by FROM app_state WHERE id = 1',
        )
        .get() as unknown as AppStateRow;

      if (current.revision !== expectedRevision) {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'conflict', currentRevision: current.revision };
      }

      const snapshot = this.db
        .prepare(
          'SELECT id, revision, courses_json, people_json, log_json, course_count, saved_at, saved_by FROM state_snapshots WHERE id = ?',
        )
        .get(snapshotId) as unknown as SnapshotRow | undefined;

      if (!snapshot) {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }

      const now = new Date().toISOString();
      this.recordSnapshot(current, now);

      const nextRevision = current.revision + 1;
      this.db
        .prepare(
          `UPDATE app_state
           SET revision = ?, courses_json = ?, people_json = ?, log_json = ?, updated_at = ?, updated_by = ?
           WHERE id = 1`,
        )
        .run(
          nextRevision,
          snapshot.courses_json,
          snapshot.people_json,
          snapshot.log_json,
          now,
          restoredBy,
        );

      this.db.exec('COMMIT');
      return {
        ok: true,
        state: {
          revision: nextRevision,
          courses: JSON.parse(snapshot.courses_json) as unknown[],
          people: JSON.parse(snapshot.people_json) as string[],
          log: JSON.parse(snapshot.log_json) as unknown[],
        },
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ---- Auth: users, passkeys, sessions, invites, challenges ----

  hasUsers(): boolean {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
    return row.count > 0;
  }

  listUsers(): MemberSummary[] {
    const rows = this.db
      .prepare(
        `SELECT u.id, u.person_name, u.created_at, COUNT(p.credential_id) AS passkey_count
         FROM users u
         LEFT JOIN passkeys p ON p.user_id = u.id
         GROUP BY u.id
         ORDER BY u.person_name COLLATE NOCASE ASC`,
      )
      .all() as Array<{ id: string; person_name: string; created_at: string; passkey_count: number }>;
    return rows.map((r) => ({
      id: r.id,
      personName: r.person_name,
      createdAt: r.created_at,
      passkeyCount: Number(r.passkey_count),
    }));
  }

  getUserById(id: string): UserRecord | null {
    const row = this.db
      .prepare('SELECT id, person_name, created_at FROM users WHERE id = ?')
      .get(id) as { id: string; person_name: string; created_at: string } | undefined;
    return row ? { id: row.id, personName: row.person_name, createdAt: row.created_at } : null;
  }

  getUserByName(name: string): UserRecord | null {
    const row = this.db
      .prepare('SELECT id, person_name, created_at FROM users WHERE person_name = ? COLLATE NOCASE')
      .get(name.trim()) as { id: string; person_name: string; created_at: string } | undefined;
    return row ? { id: row.id, personName: row.person_name, createdAt: row.created_at } : null;
  }

  deleteUser(id: string): boolean {
    const result = this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  getUnclaimedPeople(): string[] {
    const state = this.getState();
    const claimed = this.canonicalUserNames();
    const seen = new Set<string>();
    const unclaimed: string[] = [];
    for (const p of state.people) {
      const trimmed = p.trim();
      const key = trimmed.toLowerCase();
      if (trimmed && !claimed.has(key) && !seen.has(key)) {
        seen.add(key);
        unclaimed.push(trimmed);
      }
    }
    return unclaimed.sort((a, b) => a.localeCompare(b));
  }

  createInvite(opts: {
    kind: InviteKind;
    targetUserId?: string | null;
    createdByUserId?: string | null;
    ttlMs: number;
    rawToken?: string;
  }): { token: string; expiresAt: string } {
    const token = opts.rawToken?.trim() || randomToken(32);
    const tokenHash = sha256Hex(token);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + opts.ttlMs).toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO invites (token_hash, kind, target_user_id, created_by_user_id, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        tokenHash,
        opts.kind,
        opts.targetUserId ?? null,
        opts.createdByUserId ?? null,
        expiresAt,
        now.toISOString(),
      );
    return { token, expiresAt };
  }

  ensureBootstrapInvite(ttlMs: number, presetToken?: string): { token: string; expiresAt: string } | null {
    if (this.hasUsers()) return null;
    return this.createInvite({
      kind: 'join',
      ttlMs,
      rawToken: presetToken,
    });
  }

  inspectInvite(rawToken: string): InviteInspection {
    if (!rawToken || !rawToken.trim()) return { valid: false, reason: 'invalid' };
    const tokenHash = sha256Hex(rawToken.trim());
    const row = this.db
      .prepare(
        'SELECT token_hash, kind, target_user_id, expires_at, used_at FROM invites WHERE token_hash = ?',
      )
      .get(tokenHash) as
      | { token_hash: string; kind: InviteKind; target_user_id: string | null; expires_at: string; used_at: string | null }
      | undefined;
    if (!row) return { valid: false, reason: 'invalid' };
    if (row.used_at !== null) return { valid: false, reason: 'used' };
    if (Date.parse(row.expires_at) <= Date.now()) return { valid: false, reason: 'expired' };
    const targetUser = row.target_user_id ? this.getUserById(row.target_user_id) : null;
    if (row.kind === 'recovery' && !targetUser) return { valid: false, reason: 'invalid' };
    return {
      valid: true,
      kind: row.kind,
      targetUser,
      unclaimedPeople: row.kind === 'join' ? this.getUnclaimedPeople() : [],
    };
  }

  createChallenge(opts: {
    challenge: string;
    kind: ChallengeRecord['kind'];
    inviteTokenHash?: string | null;
    userId?: string | null;
    personName?: string | null;
    ttlMs: number;
  }): string {
    const id = randomToken(24);
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + opts.ttlMs).toISOString();
    this.db.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ?').run(nowIso);
    this.db
      .prepare(
        `INSERT INTO webauthn_challenges (id, challenge, kind, invite_token_hash, user_id, person_name, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        opts.challenge,
        opts.kind,
        opts.inviteTokenHash ?? null,
        opts.userId ?? null,
        opts.personName ?? null,
        expiresAt,
        nowIso,
      );
    this.db
      .prepare(
        `DELETE FROM webauthn_challenges
         WHERE id NOT IN (SELECT id FROM webauthn_challenges ORDER BY created_at DESC LIMIT ?)`,
      )
      .run(MAX_CHALLENGES);
    return id;
  }

  consumeChallenge(id: string): ChallengeRecord | null {
    if (!id) return null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(
          'SELECT id, challenge, kind, invite_token_hash, user_id, person_name, expires_at FROM webauthn_challenges WHERE id = ?',
        )
        .get(id) as
        | {
            id: string;
            challenge: string;
            kind: ChallengeRecord['kind'];
            invite_token_hash: string | null;
            user_id: string | null;
            person_name: string | null;
            expires_at: string;
          }
        | undefined;
      if (row) {
        this.db.prepare('DELETE FROM webauthn_challenges WHERE id = ?').run(id);
      }
      this.db.exec('COMMIT');
      if (!row || Date.parse(row.expires_at) <= Date.now()) return null;
      return {
        id: row.id,
        challenge: row.challenge,
        kind: row.kind,
        inviteTokenHash: row.invite_token_hash,
        userId: row.user_id,
        personName: row.person_name,
        expiresAt: row.expires_at,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  completeInviteRegistration(opts: {
    inviteTokenHash: string;
    personName: string | null;
    credentialId: string;
    publicKey: Uint8Array;
    counter: number;
    transports: string[];
    label: string;
  }): CompleteInviteResult {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = new Date().toISOString();
      const invite = this.db
        .prepare('SELECT kind, target_user_id, expires_at, used_at FROM invites WHERE token_hash = ?')
        .get(opts.inviteTokenHash) as
        | { kind: InviteKind; target_user_id: string | null; expires_at: string; used_at: string | null }
        | undefined;

      if (!invite || invite.used_at !== null || Date.parse(invite.expires_at) <= Date.now()) {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'invite_invalid' };
      }

      const existingCred = this.db
        .prepare('SELECT credential_id FROM passkeys WHERE credential_id = ?')
        .get(opts.credentialId);
      if (existingCred) {
        this.db.exec('ROLLBACK');
        return { ok: false, reason: 'duplicate_credential' };
      }

      let user: UserRecord;
      if (invite.kind === 'join') {
        const trimmed = (opts.personName ?? '').trim();
        if (!trimmed || trimmed.length > MAX_PERSON_LEN) {
          this.db.exec('ROLLBACK');
          return { ok: false, reason: 'invalid_name' };
        }
        const existingUser = this.db
          .prepare('SELECT id FROM users WHERE person_name = ? COLLATE NOCASE')
          .get(trimmed);
        if (existingUser) {
          this.db.exec('ROLLBACK');
          return { ok: false, reason: 'name_taken' };
        }
        const id = randomUUID();
        this.db
          .prepare('INSERT INTO users (id, person_name, created_at) VALUES (?, ?, ?)')
          .run(id, trimmed, now);
        user = { id, personName: trimmed, createdAt: now };

        // Add person to app_state.people if not already present (case-insensitive)
        const stateRow = this.db
          .prepare('SELECT revision, people_json FROM app_state WHERE id = 1')
          .get() as { revision: number; people_json: string };
        const people = JSON.parse(stateRow.people_json) as string[];
        const existsIdx = people.findIndex((p) => p.trim().toLowerCase() === trimmed.toLowerCase());
        if (existsIdx === -1) {
          people.push(trimmed);
          this.db
            .prepare('UPDATE app_state SET revision = ?, people_json = ?, updated_at = ?, updated_by = ? WHERE id = 1')
            .run(stateRow.revision + 1, JSON.stringify(people), now, trimmed);
        } else if (people[existsIdx] !== trimmed) {
          people[existsIdx] = trimmed;
          this.db
            .prepare('UPDATE app_state SET revision = ?, people_json = ?, updated_at = ?, updated_by = ? WHERE id = 1')
            .run(stateRow.revision + 1, JSON.stringify(people), now, trimmed);
        }
      } else {
        const target = invite.target_user_id ? this.getUserById(invite.target_user_id) : null;
        if (!target) {
          this.db.exec('ROLLBACK');
          return { ok: false, reason: 'invite_invalid' };
        }
        user = target;
      }

      this.db
        .prepare(
          `INSERT INTO passkeys (credential_id, user_id, public_key, counter, transports_json, label, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          opts.credentialId,
          user.id,
          Buffer.from(opts.publicKey),
          opts.counter,
          JSON.stringify(opts.transports),
          opts.label.trim().slice(0, 60) || 'Passkey',
          now,
        );

      this.db
        .prepare('UPDATE invites SET used_at = ? WHERE token_hash = ?')
        .run(now, opts.inviteTokenHash);

      this.db.exec('COMMIT');
      return { ok: true, user };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  addPasskey(opts: {
    userId: string;
    credentialId: string;
    publicKey: Uint8Array;
    counter: number;
    transports: string[];
    label: string;
  }): boolean {
    const existing = this.db
      .prepare('SELECT credential_id FROM passkeys WHERE credential_id = ?')
      .get(opts.credentialId);
    if (existing) return false;
    this.db
      .prepare(
        `INSERT INTO passkeys (credential_id, user_id, public_key, counter, transports_json, label, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        opts.credentialId,
        opts.userId,
        Buffer.from(opts.publicKey),
        opts.counter,
        JSON.stringify(opts.transports),
        opts.label.trim().slice(0, 60) || 'Passkey',
        new Date().toISOString(),
      );
    return true;
  }

  listPasskeys(userId: string): PasskeySummary[] {
    const rows = this.db
      .prepare(
        'SELECT credential_id, label, created_at FROM passkeys WHERE user_id = ? ORDER BY created_at ASC',
      )
      .all(userId) as Array<{ credential_id: string; label: string; created_at: string }>;
    return rows.map((r) => ({
      credentialId: r.credential_id,
      label: r.label,
      createdAt: r.created_at,
    }));
  }

  getPasskeyByCredentialId(credentialId: string): PasskeyRecord | null {
    const row = this.db
      .prepare(
        'SELECT credential_id, user_id, public_key, counter, transports_json, label, created_at FROM passkeys WHERE credential_id = ?',
      )
      .get(credentialId) as
      | {
          credential_id: string;
          user_id: string;
          public_key: Uint8Array;
          counter: number;
          transports_json: string;
          label: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      credentialId: row.credential_id,
      userId: row.user_id,
      publicKey: new Uint8Array(row.public_key),
      counter: row.counter,
      transports: JSON.parse(row.transports_json) as string[],
      label: row.label,
      createdAt: row.created_at,
    };
  }

  updatePasskeyCounter(credentialId: string, newCounter: number): void {
    this.db.prepare('UPDATE passkeys SET counter = ? WHERE credential_id = ?').run(newCounter, credentialId);
  }

  deletePasskey(userId: string, credentialId: string): 'deleted' | 'not_found' | 'last_passkey' {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const countRow = this.db
        .prepare('SELECT COUNT(*) AS count FROM passkeys WHERE user_id = ?')
        .get(userId) as { count: number };
      const target = this.db
        .prepare('SELECT credential_id FROM passkeys WHERE user_id = ? AND credential_id = ?')
        .get(userId, credentialId);
      if (!target) {
        this.db.exec('ROLLBACK');
        return 'not_found';
      }
      if (countRow.count <= 1) {
        this.db.exec('ROLLBACK');
        return 'last_passkey';
      }
      this.db.prepare('DELETE FROM passkeys WHERE user_id = ? AND credential_id = ?').run(userId, credentialId);
      this.db.exec('COMMIT');
      return 'deleted';
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  createSession(userId: string, ttlMs: number): { token: string; expiresAt: string } {
    const token = randomToken(32);
    const tokenHash = sha256Hex(token);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(tokenHash, userId, expiresAt, now.toISOString());
    return { token, expiresAt };
  }

  getSessionUser(rawToken: string | undefined): UserRecord | null {
    if (!rawToken) return null;
    const tokenHash = sha256Hex(rawToken);
    const row = this.db
      .prepare(
        `SELECT s.expires_at, u.id, u.person_name, u.created_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      )
      .get(tokenHash) as
      | { expires_at: string; id: string; person_name: string; created_at: string }
      | undefined;
    if (!row) return null;
    if (Date.parse(row.expires_at) <= Date.now()) {
      this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    return { id: row.id, personName: row.person_name, createdAt: row.created_at };
  }

  deleteSession(rawToken: string | undefined): void {
    if (!rawToken) return;
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(rawToken));
  }

  close(): void {
    this.db.close();
  }
}
