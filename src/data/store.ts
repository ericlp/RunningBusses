import type { Course, Leg } from '../domain/course';
import { isLogEntry, type LogEntry } from '../domain/log';
import { idbBatch, idbGet, idbRead, idbSet, idbUpdate } from './idb';

export type StorageMode = 'local' | 'remote';

export const STORAGE_MODE: StorageMode =
  import.meta.env.VITE_STORAGE_MODE === 'remote' ? 'remote' : 'local';

export interface Draft {
  name: string;
  legs: Leg[];
  /** Set when the draft is an edit of this saved course rather than a new course. */
  editingId?: string;
}

export interface LoadedUserState {
  courses: Course[];
  draft: Draft | null;
  people: string[];
  log: LogEntry[];
}

export interface SharedUserState {
  courses: Course[];
  people: string[];
  log: LogEntry[];
}

export interface StateSnapshotSummary {
  id: number;
  revision: number;
  savedAt: string;
  savedBy: string | null;
  courseCount: number;
}

export interface UserStoreApi {
  readonly mode: StorageMode;
  load(): Promise<LoadedUserState>;
  save(entries: [string, unknown][], kind?: 'state' | 'draft'): Promise<void>;
  loadRecovery(): Promise<Recovery | null>;
  refresh?(): Promise<SharedUserState & { changed: boolean }>;
  listSnapshots?(): Promise<StateSnapshotSummary[]>;
  restoreSnapshot?(id: number): Promise<SharedUserState>;
}

export const DEFAULT_RADIUS_M = 500;

interface Revision {
  state: string | null;
  draft: string | null;
}

export class WriteConflict extends Error {
  constructor() { super('Saved data changed in another tab.'); }
}

export class ServerUnreachableError extends Error {
  constructor(message = 'Could not reach the server.') {
    super(message);
    this.name = 'ServerUnreachableError';
  }
}

export class AuthRequiredError extends Error {
  constructor() {
    super('Authentication required.');
    this.name = 'AuthRequiredError';
  }
}

function normalizeSharedState(raw: unknown): SharedUserState {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    courses: Array.isArray(obj.courses) ? (obj.courses as Course[]) : [],
    people: Array.isArray(obj.people) ? obj.people.filter((x): x is string => typeof x === 'string') : [],
    log: Array.isArray(obj.log) ? obj.log.filter(isLogEntry) : [],
  };
}

export class LocalUserStore implements UserStoreApi {
  readonly mode: StorageMode = 'local';
  private revision: Revision = { state: null, draft: null };
  private loaded = false;
  private conflicted = false;
  private queue: Promise<void> = Promise.resolve();

  async load(): Promise<LoadedUserState> {
    const [courses, draft, people, log, revision] = await idbRead(['courses', 'draft', 'people', 'log', 'user.revision']);
    if (revision !== undefined && (typeof revision !== 'object' || revision === null ||
        !('state' in revision) || !('draft' in revision) ||
        (revision.state !== null && typeof revision.state !== 'string') ||
        (revision.draft !== null && typeof revision.draft !== 'string'))) {
      throw new Error('Invalid saved user revision.');
    }
    this.revision = (revision as Revision | undefined) ?? { state: null, draft: null };
    this.loaded = true;
    return {
      courses: (courses as Course[] | undefined) ?? [],
      draft: (draft as Draft | undefined) ?? null,
      people: Array.isArray(people) ? people.filter((x): x is string => typeof x === 'string') : [],
      log: Array.isArray(log) ? log.filter(isLogEntry) : [],
    };
  }

  save(entries: [string, unknown][], kind: 'state' | 'draft' = 'state'): Promise<void> {
    const state = this.revision.state;
    const write = this.queue.then(async () => {
      if (!this.loaded) throw new Error('User data has not been loaded.');
      if (this.conflicted) throw new WriteConflict();
      const next: Revision = { ...this.revision, [kind]: crypto.randomUUID() };
      try {
        await idbUpdate<Revision>('user.revision', (previous) => {
          const current = previous ?? { state: null, draft: null };
          if (current.state !== this.revision.state || current.draft !== this.revision.draft ||
              (kind === 'state' && state !== this.revision.state)) throw new WriteConflict();
          return { value: next, entries };
        });
        this.revision = next;
      } catch (error) {
        if (error instanceof WriteConflict) this.conflicted = true;
        throw error;
      }
    });
    this.queue = write.catch(() => {});
    return write;
  }

  async loadRecovery(): Promise<Recovery | null> {
    return loadRecovery();
  }
}

export { LocalUserStore as UserStore };

export interface RemoteUserStoreOptions {
  apiBase?: string;
  fetchFn?: typeof fetch;
}

export class RemoteUserStore implements UserStoreApi {
  readonly mode: StorageMode = 'remote';
  private readonly apiBase: string;
  private readonly fetchFn: typeof fetch;
  private revision: number | null = null;
  private cached: SharedUserState = { courses: [], people: [], log: [] };
  private loaded = false;
  private conflicted = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: RemoteUserStoreOptions = {}) {
    this.apiBase = (options.apiBase ?? '').replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  private async request(path: string, init?: RequestInit): Promise<Response> {
    try {
      return await this.fetchFn(`${this.apiBase}${path}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...init,
      });
    } catch (error) {
      throw new ServerUnreachableError(error instanceof Error ? error.message : 'Could not reach the server.');
    }
  }

  private async fetchSharedState(): Promise<{ revision: number; state: SharedUserState }> {
    const res = await this.request('/api/state');
    if (res.status === 401) throw new AuthRequiredError();
    if (!res.ok) throw new ServerUnreachableError(`Server responded with ${res.status}`);
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.revision !== 'number' || !Number.isInteger(body.revision) || body.revision < 0) {
      throw new ServerUnreachableError('Invalid server state revision.');
    }
    return { revision: body.revision, state: normalizeSharedState(body) };
  }

  async load(): Promise<LoadedUserState> {
    const [{ revision, state }, draft] = await Promise.all([
      this.fetchSharedState(),
      idbGet<Draft>('draft').catch(() => undefined),
    ]);
    this.revision = revision;
    this.cached = state;
    this.loaded = true;
    this.conflicted = false;
    return { ...state, draft: draft ?? null };
  }

  async refresh(): Promise<SharedUserState & { changed: boolean }> {
    const { revision, state } = await this.fetchSharedState();
    const changed = revision !== this.revision;
    this.revision = revision;
    this.cached = state;
    this.loaded = true;
    this.conflicted = false;
    return { ...state, changed };
  }

  save(entries: [string, unknown][], kind: 'state' | 'draft' = 'state'): Promise<void> {
    if (kind === 'draft') {
      return idbBatch(entries);
    }
    const write = this.queue.then(async () => {
      if (!this.loaded || this.revision === null) throw new Error('User data has not been loaded.');
      if (this.conflicted) throw new WriteConflict();

      const next: SharedUserState = {
        courses: this.cached.courses,
        people: this.cached.people,
        log: this.cached.log,
      };
      let recovery: Recovery | undefined;
      for (const [key, value] of entries) {
        if (key === 'courses') next.courses = value as Course[];
        else if (key === 'people') next.people = value as string[];
        else if (key === 'log') next.log = value as LogEntry[];
        else if (key === 'recovery') recovery = value as Recovery;
      }

      if (recovery !== undefined) {
        await idbSet('recovery', recovery).catch(() => {});
      }

      const res = await this.request('/api/state', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: this.revision,
          courses: next.courses,
          people: next.people,
          log: next.log,
        }),
      });

      if (res.status === 401) throw new AuthRequiredError();
      if (res.status === 409) {
        this.conflicted = true;
        throw new WriteConflict();
      }
      if (!res.ok) {
        throw new ServerUnreachableError(`Server responded with ${res.status}`);
      }
      const body = (await res.json()) as Record<string, unknown>;
      if (typeof body.revision !== 'number' || !Number.isInteger(body.revision)) {
        throw new ServerUnreachableError('Invalid server state revision.');
      }
      this.revision = body.revision;
      this.cached = next;
    });
    this.queue = write.catch(() => {});
    return write;
  }

  async loadRecovery(): Promise<Recovery | null> {
    return loadRecovery();
  }

  async listSnapshots(): Promise<StateSnapshotSummary[]> {
    const res = await this.request('/api/snapshots');
    if (res.status === 401) throw new AuthRequiredError();
    if (!res.ok) throw new ServerUnreachableError(`Server responded with ${res.status}`);
    const body = (await res.json()) as { snapshots?: StateSnapshotSummary[] };
    return Array.isArray(body.snapshots) ? body.snapshots : [];
  }

  async restoreSnapshot(id: number): Promise<SharedUserState> {
    const task = this.queue.then(async () => {
      if (!this.loaded || this.revision === null) throw new Error('User data has not been loaded.');
      const res = await this.request(`/api/snapshots/${encodeURIComponent(String(id))}/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedRevision: this.revision }),
      });
      if (res.status === 401) throw new AuthRequiredError();
      if (res.status === 409) {
        this.conflicted = true;
        throw new WriteConflict();
      }
      if (!res.ok) throw new ServerUnreachableError(`Server responded with ${res.status}`);
      const body = (await res.json()) as Record<string, unknown>;
      if (typeof body.revision !== 'number' || !Number.isInteger(body.revision)) {
        throw new ServerUnreachableError('Invalid server state revision.');
      }
      const state = normalizeSharedState(body);
      this.revision = body.revision;
      this.cached = state;
      this.conflicted = false;
      return state;
    });
    this.queue = task.then(() => {}, () => {});
    return task;
  }
}

export function createUserStore(): UserStoreApi {
  return STORAGE_MODE === 'remote' ? new RemoteUserStore() : new LocalUserStore();
}

export function loadRadius(): number {
  try {
    const v = Number(localStorage.getItem('radiusM'));
    return Number.isFinite(v) && v >= 50 && v <= 5000 ? v : DEFAULT_RADIUS_M;
  } catch {
    return DEFAULT_RADIUS_M;
  }
}

export function saveRadius(m: number): void {
  try {
    localStorage.setItem('radiusM', String(m));
  } catch {
    /* storage unavailable */
  }
}

export interface Recovery {
  savedAt: string;
  courses: Course[];
}

/** The state from just before the last import, so a wrong import can be undone from a file. */
export async function loadRecovery(): Promise<Recovery | null> {
  return (await idbGet<Recovery>('recovery')) ?? null;
}
