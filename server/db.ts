import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const MAX_SNAPSHOTS = 20;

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
          JSON.stringify(next.courses),
          JSON.stringify(next.people),
          JSON.stringify(next.log),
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

  close(): void {
    this.db.close();
  }
}
