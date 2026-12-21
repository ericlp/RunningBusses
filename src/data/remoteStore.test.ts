import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { idbSet } from './idb';
import { RemoteUserStore, ServerUnreachableError, WriteConflict } from './store';

async function clearDb() {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase('running-busses');
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

describe('RemoteUserStore', () => {
  beforeEach(async () => {
    await clearDb();
  });

  it('loads shared state from /api/state and keeps drafts local in IndexedDB', async () => {
    await idbSet('draft', { name: 'Local draft', legs: [] });
    const calls: string[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
      if (String(input) === '/api/state' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ revision: 3, courses: [], people: ['Eva'], log: [] }), { status: 200 });
      }
      throw new Error(`Unexpected call: ${String(input)}`);
    };

    const store = new RemoteUserStore({ fetchFn });
    const loaded = await store.load();
    expect(loaded.people).toEqual(['Eva']);
    expect(loaded.draft).toEqual({ name: 'Local draft', legs: [] });

    await store.save([['draft', { name: 'Updated draft', legs: [] }]], 'draft');
    // Draft writes must stay local and never hit /api/state
    expect(calls).toEqual(['GET /api/state']);
  });

  it('sends expectedRevision on state saves and surfaces WriteConflict on 409', async () => {
    let serverRev = 2;
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      if (String(input) === '/api/state' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ revision: serverRev, courses: [], people: [], log: [] }), { status: 200 });
      }
      if (String(input) === '/api/state' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        bodies.push(body);
        if (body.expectedRevision !== serverRev) {
          return new Response(JSON.stringify({ error: 'conflict', revision: serverRev }), { status: 409 });
        }
        serverRev += 1;
        return new Response(JSON.stringify({ revision: serverRev }), { status: 200 });
      }
      throw new Error(`Unexpected call: ${String(input)}`);
    };

    const store = new RemoteUserStore({ fetchFn });
    await store.load();
    await store.save([['people', ['Bo']]]);
    expect(bodies[0]).toMatchObject({ expectedRevision: 2, people: ['Bo'] });

    // Simulate another runner advancing the server revision
    serverRev = 5;
    await expect(store.save([['people', ['Bo', 'Li']]])).rejects.toBeInstanceOf(WriteConflict);
    // Subsequent writes stay locked until refreshed
    await expect(store.save([['people', ['Bo']]])).rejects.toBeInstanceOf(WriteConflict);

    const refreshed = await store.refresh();
    expect(refreshed.changed).toBe(true);
    await store.save([['people', ['Bo']]]);
    expect(bodies[bodies.length - 1]).toMatchObject({ expectedRevision: 5, people: ['Bo'] });
  });

  it('throws ServerUnreachableError on network or 5xx errors and supports snapshot restore', async () => {
    const failing = new RemoteUserStore({
      fetchFn: async () => { throw new TypeError('Failed to fetch'); },
    });
    await expect(failing.load()).rejects.toBeInstanceOf(ServerUnreachableError);

    const fetchFn: typeof fetch = async (input, init) => {
      if (String(input) === '/api/state') {
        return new Response(JSON.stringify({ revision: 4, courses: [], people: ['Now'], log: [] }), { status: 200 });
      }
      if (String(input) === '/api/snapshots') {
        return new Response(JSON.stringify({
          snapshots: [{ id: 9, revision: 3, savedAt: '2026-12-20T10:00:00.000Z', savedBy: null, courseCount: 1 }],
        }), { status: 200 });
      }
      if (String(input) === '/api/snapshots/9/restore' && init?.method === 'POST') {
        return new Response(JSON.stringify({ revision: 5, courses: [], people: ['Before'], log: [] }), { status: 200 });
      }
      return new Response('', { status: 500 });
    };

    const store = new RemoteUserStore({ fetchFn });
    await store.load();
    const snaps = await store.listSnapshots();
    expect(snaps).toHaveLength(1);
    const restored = await store.restoreSnapshot(9);
    expect(restored.people).toEqual(['Before']);
  });
});
