import path from 'node:path';

export interface ServerConfig {
  publicUrl: URL;
  origin: string;
  rpID: string;
  rpName: string;
  secureCookie: boolean;
  sessionCookieName: string;
  sessionTtlMs: number;
  inviteTtlMs: number;
  challengeTtlMs: number;
  bootstrapInvite?: string;
  port: number;
  host: string;
  dataDir: string;
  distDir: string;
  maxBodyBytes: number;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function parsePublicUrl(raw: string | undefined): URL {
  if (!raw || !raw.trim()) {
    throw new Error('PUBLIC_URL is required (e.g. https://buses.example.com).');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid PUBLIC_URL: "${raw}".`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`PUBLIC_URL must use https:// (or http://localhost for local dev).`);
  }
  if (parsed.protocol === 'http:' && !LOCAL_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `PUBLIC_URL "${parsed.origin}" uses http:// on a non-localhost host. Use https:// (reverse proxy with TLS is required for passkeys and Secure cookies).`,
    );
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error(
      `PUBLIC_URL must be a root domain or subdomain with no path, query, or hash (got "${raw}").`,
    );
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const publicUrl = parsePublicUrl(env.PUBLIC_URL);
  const portRaw = env.PORT ?? '8080';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: "${portRaw}".`);
  }

  const host = env.HOST?.trim() || '0.0.0.0';
  const dataDir = path.resolve(env.DATA_DIR?.trim() || '/data');
  const distDir = path.resolve(env.DIST_DIR?.trim() || 'dist');
  const secureCookie = publicUrl.protocol === 'https:';
  const bootstrapInvite = env.BOOTSTRAP_INVITE?.trim() || undefined;

  return {
    publicUrl,
    origin: publicUrl.origin,
    rpID: publicUrl.hostname,
    rpName: 'RunningBusses',
    secureCookie,
    sessionCookieName: secureCookie ? '__Host-rb_session' : 'rb_session',
    sessionTtlMs: 30 * 24 * 60 * 60 * 1000,
    inviteTtlMs: 24 * 60 * 60 * 1000,
    challengeTtlMs: 5 * 60 * 1000,
    bootstrapInvite,
    port,
    host,
    dataDir,
    distDir,
    maxBodyBytes: 4 * 1024 * 1024,
  };
}
