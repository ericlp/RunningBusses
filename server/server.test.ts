import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, parsePublicUrl, type ServerConfig } from './config';
import { MAX_SNAPSHOTS, StateDb, sha256Hex } from './db';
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

  it('loads default server config with WebAuthn settings', () => {
    const cfg = loadConfig({ PUBLIC_URL: 'http://localhost:8080' });
    expect(cfg.port).toBe(8080);
    expect(cfg.origin).toBe('http://localhost:8080');
    expect(cfg.rpID).toBe('localhost');
    expect(cfg.secureCookie).toBe(false);
    expect(cfg.sessionCookieName).toBe('rb_session');

    const httpsCfg = loadConfig({ PUBLIC_URL: 'https://buses.example.com' });
    expect(httpsCfg.rpID).toBe('buses.example.com');
    expect(httpsCfg.secureCookie).toBe(true);
    expect(httpsCfg.sessionCookieName).toBe('__Host-rb_session');
  });
});

describe('server HTTP + SQLite integration', () => {
  async function startTestServer(
    overrides: Partial<ServerConfig> = {},
    serverOpts?: { authRateLimit?: { maxRequests: number; windowMs: number } },
  ) {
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
      rpID: '127.0.0.1',
      rpName: 'RunningBusses',
      secureCookie: false,
      sessionCookieName: 'rb_session',
      sessionTtlMs: 3600_000,
      inviteTtlMs: 3600_000,
      challengeTtlMs: 300_000,
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      distDir,
      maxBodyBytes: 64 * 1024,
      ...overrides,
    };

    const server = createAppServer(config, db, serverOpts);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    config.origin = baseUrl;
    config.publicUrl = new URL(baseUrl);

    const seedMember = (personName: string, credentialId = `cred-${personName}`) => {
      const invite = db.createInvite({ kind: 'join', ttlMs: 60_000 });
      const res = db.completeInviteRegistration({
        inviteTokenHash: sha256Hex(invite.token),
        personName,
        credentialId,
        publicKey: new Uint8Array([1, 2, 3, 4]),
        counter: 0,
        transports: ['internal'],
        label: 'Test device',
      });
      if (!res.ok) throw new Error(`Failed to seed member: ${res.reason}`);
      const session = db.createSession(res.user.id, config.sessionTtlMs);
      return { user: res.user, cookie: `${config.sessionCookieName}=${session.token}` };
    };

    const close = async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    };
    return { baseUrl, db, dbPath, seedMember, close };
  }

  it('gates /api/state behind session auth, serves health, and persists state across restarts', async () => {
    const srv = await startTestServer();
    try {
      const health = await fetch(`${srv.baseUrl}/api/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });
      expect(health.headers.get('x-content-type-options')).toBe('nosniff');
      expect(health.headers.get('x-frame-options')).toBe('DENY');
      expect(health.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      expect(health.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(health.headers.get('content-security-policy')).toContain(
        "img-src 'self' data: blob: https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
      );
      expect(health.headers.get('content-security-policy')).toContain(
        "connect-src 'self' https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
      );

      // Unauthenticated requests are rejected with 401
      expect((await fetch(`${srv.baseUrl}/api/state`)).status).toBe(401);
      expect((await fetch(`${srv.baseUrl}/api/snapshots`)).status).toBe(401);
      expect(await (await fetch(`${srv.baseUrl}/api/me`)).json()).toEqual({ authenticated: false });

      const { cookie } = srv.seedMember('Alice');
      const me = await (await fetch(`${srv.baseUrl}/api/me`, { headers: { cookie } })).json();
      expect(me).toMatchObject({ authenticated: true, user: { personName: 'Alice' } });

      const initial = (await (await fetch(`${srv.baseUrl}/api/state`, { headers: { cookie } })).json()) as {
        revision: number;
        people: string[];
      };
      expect(initial.people).toEqual(['Alice']);

      const putRes = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie },
        body: JSON.stringify({
          expectedRevision: initial.revision,
          courses: [{ id: 'c1', name: 'Morning 59', legs: [], participants: ['alice'] }],
          people: ['alice', 'Guest'],
          log: [{ id: 'e1' }],
        }),
      });
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toEqual({ revision: initial.revision + 1 });

      // Stale revision returns 409 Conflict
      const conflictRes = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie },
        body: JSON.stringify({ expectedRevision: 0, courses: [], people: [], log: [] }),
      });
      expect(conflictRes.status).toBe(409);
      expect(await conflictRes.json()).toEqual({ error: 'conflict', revision: initial.revision + 1 });
    } finally {
      await srv.close();
    }

    // Reopen SQLite file and verify persistence + canonical participant casing
    const reopened = new StateDb(srv.dbPath);
    try {
      const state = reopened.getState();
      expect(state.revision).toBe(2);
      expect(state.people).toEqual(['Alice', 'Guest']);
      expect(state.courses).toEqual([{ id: 'c1', name: 'Morning 59', legs: [], participants: ['Alice'] }]);
    } finally {
      reopened.close();
    }
  });

  it('caps snapshot history at 20 and restores a previous snapshot atomically', async () => {
    const srv = await startTestServer();
    try {
      const { cookie } = srv.seedMember('Alice');
      let rev = srv.db.getState().revision;
      for (let i = 1; i <= MAX_SNAPSHOTS + 5; i++) {
        const res = await fetch(`${srv.baseUrl}/api/state`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie },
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

      const snapsBody = (await (await fetch(`${srv.baseUrl}/api/snapshots`, { headers: { cookie } })).json()) as {
        snapshots: Array<{ id: number; revision: number; savedBy: string | null }>;
      };
      expect(snapsBody.snapshots).toHaveLength(MAX_SNAPSHOTS);
      expect(snapsBody.snapshots[0].savedBy).toBe('Alice');
      const oldestKept = snapsBody.snapshots[snapsBody.snapshots.length - 1];

      const restoreRes = await fetch(`${srv.baseUrl}/api/snapshots/${oldestKept.id}/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie },
        body: JSON.stringify({ expectedRevision: rev }),
      });
      expect(restoreRes.status).toBe(200);
      const restored = (await restoreRes.json()) as { revision: number; people: string[] };
      expect(restored.revision).toBe(rev + 1);
      expect(restored.people).toEqual([`Runner ${oldestKept.revision - 1}`]);
    } finally {
      await srv.close();
    }
  });

  it('enforces origin/CSRF checks, content-type, payload validation, and body size limit', async () => {
    const srv = await startTestServer({ maxBodyBytes: 256 });
    try {
      const { cookie } = srv.seedMember('Alice');
      const badOrigin = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example', cookie },
        body: JSON.stringify({ expectedRevision: 1, courses: [], people: [], log: [] }),
      });
      expect(badOrigin.status).toBe(403);

      const badSite = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site', cookie },
        body: JSON.stringify({ expectedRevision: 1, courses: [], people: [], log: [] }),
      });
      expect(badSite.status).toBe(403);

      const badType = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'text/plain', origin: srv.baseUrl, cookie },
        body: '{}',
      });
      expect(badType.status).toBe(415);

      const badPayload = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie },
        body: JSON.stringify({ expectedRevision: -1, courses: [], people: [], log: [] }),
      });
      expect(badPayload.status).toBe(400);

      const tooLarge = await fetch(`${srv.baseUrl}/api/state`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie },
        body: JSON.stringify({
          expectedRevision: 1,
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

  it('handles bootstrap invites, single-use/expiry, duplicate names, recovery, passkeys, logout, and rate limits', async () => {
    const srv = await startTestServer({}, { authRateLimit: { maxRequests: 5, windowMs: 60_000 } });
    try {
      // Bootstrap invite created only when DB has no users
      const bootstrap = srv.db.ensureBootstrapInvite(60_000, 'boot-token-1');
      expect(bootstrap?.token).toBe('boot-token-1');

      const inspectRes = await fetch(`${srv.baseUrl}/auth/invite?token=boot-token-1`);
      expect(inspectRes.status).toBe(200);
      expect(await inspectRes.json()).toEqual({ kind: 'join', targetPersonName: null, unclaimedPeople: [] });

      // Register Alice via bootstrap invite
      const alice = srv.seedMember('Alice', 'cred-a1');
      expect(srv.db.ensureBootstrapInvite(60_000)).toBeNull();

      // Expired invite rejected
      const expired = srv.db.createInvite({ kind: 'join', ttlMs: -1000 });
      expect(srv.db.inspectInvite(expired.token)).toEqual({ valid: false, reason: 'expired' });

      // Authenticated member creates a join invite
      const invRes = await fetch(`${srv.baseUrl}/api/invites`, {
        method: 'POST',
        headers: { origin: srv.baseUrl, cookie: alice.cookie },
      });
      expect(invRes.status).toBe(200);
      const inv = (await invRes.json()) as { token: string; url: string };
      expect(inv.url).toContain(`/?invite=${inv.token}`);

      // Duplicate name rejected with 409 case-insensitively
      const dupRes = await fetch(`${srv.baseUrl}/auth/register/options`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl },
        body: JSON.stringify({ inviteToken: inv.token, personName: 'alice' }),
      });
      expect(dupRes.status).toBe(409);

      // Social recovery link for a second member + passkey deletion guard
      const bob = srv.seedMember('Bob', 'cred-b1');
      const recRes = await fetch(`${srv.baseUrl}/api/members/${bob.user.id}/recovery`, {
        method: 'POST',
        headers: { origin: srv.baseUrl, cookie: alice.cookie },
      });
      expect(recRes.status).toBe(200);
      const rec = (await recRes.json()) as { token: string; personName: string };
      expect(rec.personName).toBe('Bob');
      expect(srv.db.inspectInvite(rec.token)).toMatchObject({ valid: true, kind: 'recovery', targetUser: { personName: 'Bob' } });

      // Cannot delete last passkey
      const delLastPk = await fetch(`${srv.baseUrl}/api/passkeys/cred-a1`, {
        method: 'DELETE',
        headers: { origin: srv.baseUrl, cookie: alice.cookie },
      });
      expect(delLastPk.status).toBe(400);

      // Adding a second passkey allows deleting the first
      expect(srv.db.addPasskey({
        userId: alice.user.id,
        credentialId: 'cred-a2',
        publicKey: new Uint8Array([5, 6, 7]),
        counter: 0,
        transports: [],
        label: 'Phone',
      })).toBe(true);
      const delFirstPk = await fetch(`${srv.baseUrl}/api/passkeys/cred-a1`, {
        method: 'DELETE',
        headers: { origin: srv.baseUrl, cookie: alice.cookie },
      });
      expect(delFirstPk.status).toBe(200);

      // Cannot delete self, can delete another member
      const delSelf = await fetch(`${srv.baseUrl}/api/members/${alice.user.id}`, {
        method: 'DELETE',
        headers: { origin: srv.baseUrl, cookie: alice.cookie },
      });
      expect(delSelf.status).toBe(400);
      const delBob = await fetch(`${srv.baseUrl}/api/members/${bob.user.id}`, {
        method: 'DELETE',
        headers: { origin: srv.baseUrl, cookie: alice.cookie },
      });
      expect(delBob.status).toBe(200);

      // Logout invalidates session
      const outRes = await fetch(`${srv.baseUrl}/auth/logout`, {
        method: 'POST',
        headers: { origin: srv.baseUrl, cookie: alice.cookie },
      });
      expect(outRes.status).toBe(200);
      expect((await fetch(`${srv.baseUrl}/api/state`, { headers: { cookie: alice.cookie } })).status).toBe(401);

      // Rate limiter on /auth/* triggers 429
      let saw429 = false;
      for (let i = 0; i < 6; i++) {
        const r = await fetch(`${srv.baseUrl}/auth/invite?token=nope`);
        if (r.status === 429) { saw429 = true; break; }
      }
      expect(saw429).toBe(true);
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
