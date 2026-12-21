import path from 'node:path';

export interface ServerConfig {
  publicUrl: URL;
  origin: string;
  port: number;
  host: string;
  dataDir: string;
  distDir: string;
  maxBodyBytes: number;
  allowUnauthenticatedDev: boolean;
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

  const allowUnauthenticatedDev = env.ALLOW_UNAUTHENTICATED_DEV === 'true';
  if (!allowUnauthenticatedDev) {
    throw new Error(
      'Passkey authentication (plan 085) is not yet enabled. Set ALLOW_UNAUTHENTICATED_DEV=true only for local development.',
    );
  }

  const host = env.HOST?.trim() || '0.0.0.0';
  const dataDir = path.resolve(env.DATA_DIR?.trim() || '/data');
  const distDir = path.resolve(env.DIST_DIR?.trim() || 'dist');

  return {
    publicUrl,
    origin: publicUrl.origin,
    port,
    host,
    dataDir,
    distDir,
    maxBodyBytes: 4 * 1024 * 1024,
    allowUnauthenticatedDev,
  };
}
