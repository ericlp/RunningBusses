import { randomUUID } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import {
  RateLimiter,
  buildClearSessionCookie,
  buildSessionCookie,
  createLoginOptions,
  createRegistrationOptions,
  formatUser,
  parseCookie,
  verifyLogin,
  verifyRegistration,
} from './auth.js';
import type { ServerConfig } from './config.js';
import { sha256Hex, type StateDb, type UserRecord } from './db.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
  "connect-src 'self' https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
  "font-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');

const MAX_PEOPLE = 200;
const MAX_PERSON_LEN = 40;
const MAX_LOG_ENTRIES = 500;
const MAX_COURSES = 2000;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  // Send origin on HTTPS cross-origin requests (required by OSM's tile usage policy) without leaking paths/queries.
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=()');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

function checkSameOrigin(req: IncomingMessage, config: ServerConfig): void {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== config.origin) {
    throw new HttpError(403, 'Cross-origin request rejected.');
  }
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw new HttpError(403, 'Cross-site request rejected.');
  }
}

function checkJsonContentType(req: IncomingMessage): void {
  const ct = req.headers['content-type'] ?? '';
  if (!ct.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json.');
  }
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        fail(new HttpError(413, 'Request body too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', (err) => fail(err));
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.length ? JSON.parse(raw) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON body.'));
      }
    });
  });
}

function validateStatePayload(body: unknown): {
  expectedRevision: number;
  courses: unknown[];
  people: string[];
  log: unknown[];
} {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be a JSON object.');
  }
  const obj = body as Record<string, unknown>;
  const expectedRevision = obj.expectedRevision;
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new HttpError(400, 'expectedRevision must be a non-negative integer.');
  }
  if (!Array.isArray(obj.courses) || obj.courses.length > MAX_COURSES) {
    throw new HttpError(400, 'courses must be an array.');
  }
  for (const c of obj.courses) {
    if (
      typeof c !== 'object' ||
      c === null ||
      typeof (c as Record<string, unknown>).id !== 'string' ||
      typeof (c as Record<string, unknown>).name !== 'string' ||
      !Array.isArray((c as Record<string, unknown>).legs)
    ) {
      throw new HttpError(400, 'Invalid course entry.');
    }
  }
  if (!Array.isArray(obj.people) || obj.people.length > MAX_PEOPLE) {
    throw new HttpError(400, 'people must be an array of runner names.');
  }
  const people: string[] = [];
  for (const p of obj.people) {
    if (typeof p !== 'string') throw new HttpError(400, 'Each person must be a string.');
    const trimmed = p.trim();
    if (!trimmed || trimmed.length > MAX_PERSON_LEN) {
      throw new HttpError(400, 'Invalid person name.');
    }
    people.push(trimmed);
  }
  if (!Array.isArray(obj.log) || obj.log.length > MAX_LOG_ENTRIES) {
    throw new HttpError(400, 'log must be an array.');
  }
  for (const entry of obj.log) {
    if (typeof entry !== 'object' || entry === null) {
      throw new HttpError(400, 'Invalid log entry.');
    }
  }
  return { expectedRevision, courses: obj.courses, people, log: obj.log };
}

function isImmutableAsset(relPath: string): boolean {
  if (relPath.startsWith('assets/')) return true;
  if (/^data\/(?:catalog\.[a-f0-9]+\.json|categories\/[^/]+\.[a-f0-9]+\.json|extras\/(?:elevation|runnable)\/[^/]+\.[a-f0-9]+\.json)$/.test(relPath)) {
    return true;
  }
  return false;
}

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, distRoot: string): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, HEAD');
    res.end();
    return;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.statusCode = 400;
    res.end('Bad Request');
    return;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    res.statusCode = 400;
    res.end('Bad Request');
    return;
  }

  const segments = decoded.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..' || s.startsWith('.'))) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  const rel = segments.length === 0 ? 'index.html' : segments.join('/');
  const candidate = path.resolve(distRoot, rel);
  if (candidate !== distRoot && !candidate.startsWith(distRoot + path.sep)) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  let filePath = candidate;
  let relServed = rel;
  let stat;
  try {
    stat = statSync(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      relServed = `${rel}/index.html`;
      stat = statSync(filePath);
    }
  } catch {
    // SPA fallback only for extensionless navigation routes
    if (path.extname(rel)) {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }
    filePath = path.join(distRoot, 'index.html');
    relServed = 'index.html';
    try {
      stat = statSync(filePath);
    } catch {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
  res.setHeader('Content-Length', stat.size);
  res.setHeader(
    'Cache-Control',
    isImmutableAsset(relServed) ? 'public, max-age=31536000, immutable' : 'no-cache',
  );

  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
  stream.pipe(res);
}

export interface AppServerOptions {
  authRateLimit?: { maxRequests: number; windowMs: number };
}

export function createAppServer(
  config: ServerConfig,
  db: StateDb,
  options: AppServerOptions = {},
): http.Server {
  const distRoot = path.resolve(config.distDir);
  const authLimiter = new RateLimiter(
    options.authRateLimit?.maxRequests ?? 30,
    options.authRateLimit?.windowMs ?? 60_000,
  );

  const getSessionUser = (req: IncomingMessage): UserRecord | null => {
    const token = parseCookie(req.headers.cookie, config.sessionCookieName);
    return db.getSessionUser(token);
  };

  const requireSession = (req: IncomingMessage): UserRecord => {
    const user = getSessionUser(req);
    if (!user) throw new HttpError(401, 'Authentication required.');
    return user;
  };

  const issueSessionCookie = (res: ServerResponse, userId: string): void => {
    const session = db.createSession(userId, config.sessionTtlMs);
    res.setHeader('Set-Cookie', buildSessionCookie(config, session.token, config.sessionTtlMs / 1000));
  };

  const server = http.createServer(async (req, res) => {
    setSecurityHeaders(res);
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const rawPath = rawUrl.split('?', 1)[0];
    if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPath)) {
      sendJson(res, 403, { error: 'Forbidden.' });
      return;
    }
    let url: URL;
    try {
      url = new URL(rawUrl, config.origin);
    } catch {
      sendJson(res, 400, { error: 'Invalid request URL.' });
      return;
    }
    const pathname = url.pathname;

    try {
      if (pathname === '/api/health') {
        if (method !== 'GET' && method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }
        const ok = db.ping();
        sendJson(res, ok ? 200 : 503, { ok });
        return;
      }

      if (pathname === '/api/me') {
        if (method !== 'GET') {
          res.setHeader('Allow', 'GET');
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }
        const user = getSessionUser(req);
        if (!user) {
          sendJson(res, 200, { authenticated: false });
          return;
        }
        sendJson(res, 200, {
          authenticated: true,
          user: formatUser(user),
          members: db.listUsers(),
          passkeys: db.listPasskeys(user.id),
        });
        return;
      }

      // ---- Auth endpoints (rate limited) ----
      if (pathname.startsWith('/auth/')) {
        if (!authLimiter.allow(req)) {
          sendJson(res, 429, { error: 'Too many requests. Please wait a minute and try again.' });
          return;
        }

        if (pathname === '/auth/invite') {
          if (method !== 'GET') {
            res.setHeader('Allow', 'GET');
            sendJson(res, 405, { error: 'Method not allowed.' });
            return;
          }
          const token = url.searchParams.get('token') ?? '';
          const inspected = db.inspectInvite(token);
          if (!inspected.valid) {
            sendJson(res, 404, { error: 'Invite is invalid, used, or expired.', reason: inspected.reason });
            return;
          }
          sendJson(res, 200, {
            kind: inspected.kind,
            targetPersonName: inspected.targetUser?.personName ?? null,
            unclaimedPeople: inspected.unclaimedPeople,
          });
          return;
        }

        if (pathname === '/auth/register/options') {
          if (method !== 'POST') {
            res.setHeader('Allow', 'POST');
            sendJson(res, 405, { error: 'Method not allowed.' });
            return;
          }
          checkSameOrigin(req, config);
          checkJsonContentType(req);
          const body = (await readJsonBody(req, 4096)) as Record<string, unknown>;
          const inviteToken = typeof body.inviteToken === 'string' ? body.inviteToken.trim() : '';
          const inspected = db.inspectInvite(inviteToken);
          if (!inspected.valid) {
            sendJson(res, 400, { error: 'Invite is invalid, used, or expired.', reason: inspected.reason });
            return;
          }

          let personName: string;
          let userId: string;
          let excludeCredentialIds: string[] = [];

          if (inspected.kind === 'join') {
            const rawName = typeof body.personName === 'string' ? body.personName.trim() : '';
            if (!rawName || rawName.length > MAX_PERSON_LEN) {
              throw new HttpError(400, 'Please enter a runner name (1–40 characters).');
            }
            if (db.getUserByName(rawName)) {
              sendJson(res, 409, { error: 'That runner name is already claimed by another member.' });
              return;
            }
            personName = rawName;
            userId = randomUUID();
          } else {
            personName = inspected.targetUser!.personName;
            userId = inspected.targetUser!.id;
            excludeCredentialIds = db.listPasskeys(userId).map((p) => p.credentialId);
          }

          const regOptions = await createRegistrationOptions(config, {
            userId,
            personName,
            excludeCredentialIds,
          });
          const challengeId = db.createChallenge({
            challenge: regOptions.challenge,
            kind: 'register_invite',
            inviteTokenHash: sha256Hex(inviteToken),
            userId: inspected.kind === 'recovery' ? userId : null,
            personName,
            ttlMs: config.challengeTtlMs,
          });
          sendJson(res, 200, { challengeId, options: regOptions });
          return;
        }

        if (pathname === '/auth/register/verify') {
          if (method !== 'POST') {
            res.setHeader('Allow', 'POST');
            sendJson(res, 405, { error: 'Method not allowed.' });
            return;
          }
          checkSameOrigin(req, config);
          checkJsonContentType(req);
          const body = (await readJsonBody(req, 32 * 1024)) as Record<string, unknown>;
          const challengeId = typeof body.challengeId === 'string' ? body.challengeId : '';
          const label = typeof body.label === 'string' ? body.label : 'Passkey';
          const challenge = db.consumeChallenge(challengeId);
          if (!challenge || challenge.kind !== 'register_invite' || !challenge.inviteTokenHash) {
            throw new HttpError(400, 'Registration challenge expired or invalid.');
          }
          let verification;
          try {
            verification = await verifyRegistration(
              config,
              challenge.challenge,
              body.response as RegistrationResponseJSON,
            );
          } catch {
            throw new HttpError(400, 'Passkey verification failed.');
          }
          if (!verification.verified || !verification.registrationInfo) {
            throw new HttpError(400, 'Passkey verification failed.');
          }
          const { credential } = verification.registrationInfo;
          const completed = db.completeInviteRegistration({
            inviteTokenHash: challenge.inviteTokenHash,
            personName: challenge.personName,
            credentialId: credential.id,
            publicKey: credential.publicKey,
            counter: credential.counter,
            transports: credential.transports ?? [],
            label,
          });
          if (!completed.ok) {
            if (completed.reason === 'name_taken') {
              sendJson(res, 409, { error: 'That runner name is already claimed.' });
            } else {
              sendJson(res, 400, { error: 'Could not complete registration.', reason: completed.reason });
            }
            return;
          }
          issueSessionCookie(res, completed.user.id);
          sendJson(res, 200, { user: formatUser(completed.user) });
          return;
        }

        if (pathname === '/auth/login/options') {
          if (method !== 'POST') {
            res.setHeader('Allow', 'POST');
            sendJson(res, 405, { error: 'Method not allowed.' });
            return;
          }
          checkSameOrigin(req, config);
          const authOptions = await createLoginOptions(config);
          const challengeId = db.createChallenge({
            challenge: authOptions.challenge,
            kind: 'login',
            ttlMs: config.challengeTtlMs,
          });
          sendJson(res, 200, { challengeId, options: authOptions });
          return;
        }

        if (pathname === '/auth/login/verify') {
          if (method !== 'POST') {
            res.setHeader('Allow', 'POST');
            sendJson(res, 405, { error: 'Method not allowed.' });
            return;
          }
          checkSameOrigin(req, config);
          checkJsonContentType(req);
          const body = (await readJsonBody(req, 32 * 1024)) as Record<string, unknown>;
          const challengeId = typeof body.challengeId === 'string' ? body.challengeId : '';
          const challenge = db.consumeChallenge(challengeId);
          if (!challenge || challenge.kind !== 'login') {
            throw new HttpError(400, 'Login challenge expired or invalid.');
          }
          const response = body.response as AuthenticationResponseJSON | undefined;
          if (!response || typeof response.id !== 'string') {
            throw new HttpError(400, 'Missing passkey response.');
          }
          const passkey = db.getPasskeyByCredentialId(response.id);
          if (!passkey) {
            throw new HttpError(401, 'Unknown passkey.');
          }
          const user = db.getUserById(passkey.userId);
          if (!user) {
            throw new HttpError(401, 'Account not found.');
          }
          let verification;
          try {
            verification = await verifyLogin(config, challenge.challenge, passkey, response);
          } catch {
            throw new HttpError(401, 'Passkey verification failed.');
          }
          if (!verification.verified) {
            throw new HttpError(401, 'Passkey verification failed.');
          }
          db.updatePasskeyCounter(passkey.credentialId, verification.authenticationInfo.newCounter);
          issueSessionCookie(res, user.id);
          sendJson(res, 200, { user: formatUser(user) });
          return;
        }

        if (pathname === '/auth/logout') {
          if (method !== 'POST') {
            res.setHeader('Allow', 'POST');
            sendJson(res, 405, { error: 'Method not allowed.' });
            return;
          }
          checkSameOrigin(req, config);
          const token = parseCookie(req.headers.cookie, config.sessionCookieName);
          db.deleteSession(token);
          res.setHeader('Set-Cookie', buildClearSessionCookie(config));
          sendJson(res, 200, { ok: true });
          return;
        }

        sendJson(res, 404, { error: 'Not found.' });
        return;
      }

      // ---- Authenticated /api/* endpoints ----
      if (pathname === '/api/state') {
        const user = requireSession(req);
        if (method === 'GET') {
          sendJson(res, 200, db.getState());
          return;
        }
        if (method === 'PUT') {
          checkSameOrigin(req, config);
          checkJsonContentType(req);
          const body = await readJsonBody(req, config.maxBodyBytes);
          const payload = validateStatePayload(body);
          const result = db.saveState(
            payload.expectedRevision,
            {
              courses: payload.courses,
              people: payload.people,
              log: payload.log,
            },
            user.personName,
          );
          if (!result.ok) {
            sendJson(res, 409, { error: 'conflict', revision: result.currentRevision });
            return;
          }
          sendJson(res, 200, { revision: result.revision });
          return;
        }
        res.setHeader('Allow', 'GET, PUT');
        sendJson(res, 405, { error: 'Method not allowed.' });
        return;
      }

      if (pathname === '/api/snapshots') {
        requireSession(req);
        if (method !== 'GET') {
          res.setHeader('Allow', 'GET');
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }
        sendJson(res, 200, { snapshots: db.listSnapshots() });
        return;
      }

      const restoreMatch = pathname.match(/^\/api\/snapshots\/(\d+)\/restore$/);
      if (restoreMatch) {
        const user = requireSession(req);
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST');
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }
        checkSameOrigin(req, config);
        checkJsonContentType(req);
        const snapshotId = Number(restoreMatch[1]);
        const body = (await readJsonBody(req, 4096)) as Record<string, unknown>;
        const expectedRevision = body?.expectedRevision;
        if (
          typeof expectedRevision !== 'number' ||
          !Number.isInteger(expectedRevision) ||
          expectedRevision < 0
        ) {
          throw new HttpError(400, 'expectedRevision must be a non-negative integer.');
        }
        const result = db.restoreSnapshot(snapshotId, expectedRevision, user.personName);
        if (!result.ok) {
          if (result.reason === 'not_found') {
            sendJson(res, 404, { error: 'Snapshot not found.' });
          } else {
            sendJson(res, 409, { error: 'conflict', revision: result.currentRevision });
          }
          return;
        }
        sendJson(res, 200, result.state);
        return;
      }

      if (pathname === '/api/invites') {
        const user = requireSession(req);
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST');
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }
        checkSameOrigin(req, config);
        const invite = db.createInvite({
          kind: 'join',
          createdByUserId: user.id,
          ttlMs: config.inviteTtlMs,
        });
        sendJson(res, 200, {
          url: `${config.origin}/?invite=${invite.token}`,
          token: invite.token,
          expiresAt: invite.expiresAt,
        });
        return;
      }

      const recoveryMatch = pathname.match(/^\/api\/members\/([^/]+)\/recovery$/);
      if (recoveryMatch) {
        const user = requireSession(req);
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST');
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }
        checkSameOrigin(req, config);
        const targetId = decodeURIComponent(recoveryMatch[1]);
        const target = db.getUserById(targetId);
        if (!target) {
          sendJson(res, 404, { error: 'Member not found.' });
          return;
        }
        const invite = db.createInvite({
          kind: 'recovery',
          targetUserId: target.id,
          createdByUserId: user.id,
          ttlMs: config.inviteTtlMs,
        });
        sendJson(res, 200, {
          url: `${config.origin}/?invite=${invite.token}`,
          token: invite.token,
          expiresAt: invite.expiresAt,
          personName: target.personName,
        });
        return;
      }

      const memberMatch = pathname.match(/^\/api\/members\/([^/]+)$/);
      if (memberMatch) {
        const user = requireSession(req);
        if (method !== 'DELETE') {
          res.setHeader('Allow', 'DELETE');
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }
        checkSameOrigin(req, config);
        const targetId = decodeURIComponent(memberMatch[1]);
        if (targetId === user.id) {
          throw new HttpError(400, 'You cannot remove your own account.');
        }
        const deleted = db.deleteUser(targetId);
        if (!deleted) {
          sendJson(res, 404, { error: 'Member not found.' });
          return;
        }
        sendJson(res, 200, { ok: true, members: db.listUsers() });
        return;
      }

      if (pathname === '/api/passkeys/options') {
        const user = requireSession(req);
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST');
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }
        checkSameOrigin(req, config);
        const existing = db.listPasskeys(user.id).map((p) => p.credentialId);
        const regOptions = await createRegistrationOptions(config, {
          userId: user.id,
          personName: user.personName,
          excludeCredentialIds: existing,
        });
        const challengeId = db.createChallenge({
          challenge: regOptions.challenge,
          kind: 'register_device',
          userId: user.id,
          personName: user.personName,
          ttlMs: config.challengeTtlMs,
        });
        sendJson(res, 200, { challengeId, options: regOptions });
        return;
      }

      if (pathname === '/api/passkeys/verify') {
        const user = requireSession(req);
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST');
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }
        checkSameOrigin(req, config);
        checkJsonContentType(req);
        const body = (await readJsonBody(req, 32 * 1024)) as Record<string, unknown>;
        const challengeId = typeof body.challengeId === 'string' ? body.challengeId : '';
        const label = typeof body.label === 'string' ? body.label : 'Passkey';
        const challenge = db.consumeChallenge(challengeId);
        if (!challenge || challenge.kind !== 'register_device' || challenge.userId !== user.id) {
          throw new HttpError(400, 'Passkey registration challenge expired or invalid.');
        }
        let verification;
        try {
          verification = await verifyRegistration(
            config,
            challenge.challenge,
            body.response as RegistrationResponseJSON,
          );
        } catch {
          throw new HttpError(400, 'Passkey verification failed.');
        }
        if (!verification.verified || !verification.registrationInfo) {
          throw new HttpError(400, 'Passkey verification failed.');
        }
        const { credential } = verification.registrationInfo;
        const added = db.addPasskey({
          userId: user.id,
          credentialId: credential.id,
          publicKey: credential.publicKey,
          counter: credential.counter,
          transports: credential.transports ?? [],
          label,
        });
        if (!added) {
          sendJson(res, 409, { error: 'That passkey is already registered.' });
          return;
        }
        sendJson(res, 200, { passkeys: db.listPasskeys(user.id) });
        return;
      }

      const passkeyMatch = pathname.match(/^\/api\/passkeys\/([^/]+)$/);
      if (passkeyMatch) {
        const user = requireSession(req);
        if (method !== 'DELETE') {
          res.setHeader('Allow', 'DELETE');
          sendJson(res, 405, { error: 'Method not allowed.' });
          return;
        }
        checkSameOrigin(req, config);
        const credentialId = decodeURIComponent(passkeyMatch[1]);
        const result = db.deletePasskey(user.id, credentialId);
        if (result === 'not_found') {
          sendJson(res, 404, { error: 'Passkey not found.' });
          return;
        }
        if (result === 'last_passkey') {
          sendJson(res, 400, { error: 'Cannot remove your last passkey.' });
          return;
        }
        sendJson(res, 200, { passkeys: db.listPasskeys(user.id) });
        return;
      }

      if (pathname.startsWith('/api/') || pathname === '/api' || pathname === '/auth') {
        sendJson(res, 404, { error: 'Not found.' });
        return;
      }

      serveStatic(req, res, pathname, distRoot);
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
        return;
      }
      console.error('Unhandled server error:', error);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal server error.' });
      } else {
        res.end();
      }
    }
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  return server;
}
