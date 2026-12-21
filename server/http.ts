import { createReadStream, statSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { ServerConfig } from './config.js';
import type { StateDb } from './db.js';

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
  "img-src 'self' data: blob: https://*.tile.openstreetmap.org",
  "connect-src 'self' https://*.tile.openstreetmap.org",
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
  res.setHeader('Referrer-Policy', 'same-origin');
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

export function createAppServer(config: ServerConfig, db: StateDb): http.Server {
  const distRoot = path.resolve(config.distDir);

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

      if (pathname === '/api/state') {
        if (method === 'GET') {
          sendJson(res, 200, db.getState());
          return;
        }
        if (method === 'PUT') {
          checkSameOrigin(req, config);
          checkJsonContentType(req);
          const body = await readJsonBody(req, config.maxBodyBytes);
          const payload = validateStatePayload(body);
          const result = db.saveState(payload.expectedRevision, {
            courses: payload.courses,
            people: payload.people,
            log: payload.log,
          });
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
        const result = db.restoreSnapshot(snapshotId, expectedRevision);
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

      if (pathname.startsWith('/api/') || pathname === '/api' || pathname.startsWith('/auth/') || pathname === '/auth') {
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
