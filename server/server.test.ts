import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, parsePublicUrl, type ServerConfig } from './config';
import { MAX_SNAPSHOTS, StateDb } from './db';
import { createAppServer } from './http';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rb-server-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('server config', () => {
  it('validates PUBLIC_URL and requires https for non-localhost', () => {
    expect(parsePublicUrl('https://buses.example.com').origin).toBe('https://buses.example.com');
    expect(parsePublicUrl('http://localhost:8080').origin).toBe('http://localhost:8080');
    expect(() => parsePublicUrl(undefined)).toThrow(/PUBLIC_URL is required/);
    expect(() => parsePublicUrl('http://buses.example.com')).toThrow(/https:\/\//);
    expect(() => parsePublicUrl('https://example.com/buses')).toThrow(/root domain or subdomain/);
  });

  it('refuses to start without ALLOW_UNAUTHENTICATED_DEV=true', () => {
    expect(() => loadConfig({ PUBLIC_URL: 'http://localhost:8080' })).toThrow(/ALLOW_UNAUTHENTICATED_DEV/);
    const cfg = loadConfig({ PUBLIC_URL: 'http://localhost:8080', ALLOW_UNAUTHENTICATED_DEV: 'true' });
    expect(cfg.port).toBe(8080);
    expect(cfg.origin).toBe('http://localhost:8080');
  });
});

describe('server HTTP + SQLite integration', () => {
  async function startTestServer(overrides: Partial<ServerConfig> = {}) {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    writeFileSync(path.join(distDir, 'assets', 'app.abc123.js'), 'console.log(1);');
    writeFileSync(path.join(distDir, '.secret'), 'nope');

    const dbPath = path.join(dir, 'runningbusses.db');
    const db = new StateDb(dbPath);
    const config: ServerConfig = {
      publicUrl: new URL('http://127.0.0.1:8080'),
      origin: 'http://127.0.0.1:8080',
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      distDir,
      maxBodyBytes: 64 * 1024,
      allowUnauthenticatedDev: true,
      ...overrides,
    };

    const server = createAppServer(config, db);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    config.origin = baseUrl;
    config.publicUrl = new URL(baseUrl);

    const close = async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    };
    return { baseUrl, db, dbPath, close };
  }

  it('serves health with security headers and persists state across restarts', async () => {
    const srv = await startTestServer();
    try {
      const health = await fetch(`${srv.baseUrl}/api/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });
      expect(health.headers.get('x-content-type-options')).toBe('nosniff');
      expect(health.headers.get('x-frame-options')).toBe('DENY');
      expect(health.headers.get('content-security-policy')).toContain("default-src 'self'");

      const initial = await (await fetch(`${srv.baseUrl}/api/state`)).json();
      expect(initial).toEqual({ revision: 0, courses: [], people: [], log: [] });

      const putRes = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl },
        body: JSON.stringify({
          expectedRevision: 0,
          courses: [{ id: 'c1', name: 'Morning 59', legs: [] }],
          people: ['Alice'],
          log: [{ id: 'e1' }],
        }),
      });
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toEqual({ revision: 1 });

      // Stale revision returns 409 Conflict
      const conflictRes = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl },
        body: JSON.stringify({ expectedRevision: 0, courses: [], people: [], log: [] }),
      });
      expect(conflictRes.status).toBe(409);
      expect(await conflictRes.json()).toEqual({ error: 'conflict', revision: 1 });
    } finally {
      await srv.close();
    }

    // Reopen SQLite file and verify persistence
    const reopened = new StateDb(srv.dbPath);
    try {
      const state = reopened.getState();
      expect(state.revision).toBe(1);
      expect(state.people).toEqual(['Alice']);
      expect(state.courses).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });

  it('caps snapshot history at 20 and restores a previous snapshot atomically', async () => {
    const srv = await startTestServer();
    try {
      let rev = 0;
      for (let i = 1; i <= MAX_SNAPSHOTS + 5; i++) {
        const res = await fetch(`${srv.baseUrl}/api/state`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl },
          body: JSON.stringify({
            expectedRevision: rev,
            courses: [{ id: `c${i}`, name: `Course ${i}`, legs: [] }],
            people: [`Runner ${i}`],
            log: [],
          }),
        });
        expect(res.status).toBe(200);
        rev = ((await res.json()) as { revision: number }).revision;
      }

      const snapsBody = (await (await fetch(`${srv.baseUrl}/api/snapshots`)).json()) as {
        snapshots: Array<{ id: number; revision: number }>;
      };
      expect(snapsBody.snapshots).toHaveLength(MAX_SNAPSHOTS);
      const oldestKept = snapsBody.snapshots[snapsBody.snapshots.length - 1];

      const restoreRes = await fetch(`${srv.baseUrl}/api/snapshots/${oldestKept.id}/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl },
        body: JSON.stringify({ expectedRevision: rev }),
      });
      expect(restoreRes.status).toBe(200);
      const restored = (await restoreRes.json()) as { revision: number; people: string[] };
      expect(restored.revision).toBe(rev + 1);
      expect(restored.people).toEqual([`Runner ${oldestKept.revision}`]);
    } finally {
      await srv.close();
    }
  });

  it('enforces origin/CSRF checks, content-type, payload validation, and body size limit', async () => {
    const srv = await startTestServer({ maxBodyBytes: 256 });
    try {
      const badOrigin = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ expectedRevision: 0, courses: [], people: [], log: [] }),
      });
      expect(badOrigin.status).toBe(403);

      const badSite = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
        body: JSON.stringify({ expectedRevision: 0, courses: [], people: [], log: [] }),
      });
      expect(badSite.status).toBe(403);

      const badType = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'text/plain', origin: srv.baseUrl },
        body: '{}',
      });
      expect(badType.status).toBe(415);

      const badPayload = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl },
        body: JSON.stringify({ expectedRevision: -1, courses: [], people: [], log: [] }),
      });
      expect(badPayload.status).toBe(400);

      const tooLarge = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl },
        body: JSON.stringify({
          expectedRevision: 0,
          courses: [{ id: 'c1', name: 'x'.repeat(500), legs: [] }],
          people: [],
          log: [],
        }),
      });
      expect(tooLarge.status).toBe(413);
    } finally {
      await srv.close();
    }
  });

  it('serves static files with proper caching and blocks traversal and dotfiles', async () => {
    const srv = await startTestServer();
    try {
      const index = await fetch(`${srv.baseUrl}/`);
      expect(index.status).toBe(200);
      expect(index.headers.get('cache-control')).toBe('no-cache');
      expect(await index.text()).toContain('ok');

      const asset = await fetch(`${srv.baseUrl}/assets/app.abc123.js`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get('cache-control')).toContain('immutable');

      const dotfile = await fetch(`${srv.baseUrl}/.secret`);
      expect(dotfile.status).toBe(403);

      const traversalStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port: Number(new URL(srv.baseUrl).port), path: '/%2e%2e/runningbusses.db', method: 'GET' },
          (res) => { res.resume(); resolve(res.statusCode ?? 0); },
        );
        req.on('error', reject);
        req.end();
      });
      expect(traversalStatus).toBe(403);

      const missingJson = await fetch(`${srv.baseUrl}/data/missing.json`);
      expect(missingJson.status).toBe(404);
    } finally {
      await srv.close();
    }
  });
});
