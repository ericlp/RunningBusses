import type { IncomingMessage } from 'node:http';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { ServerConfig } from './config.js';
import type { PasskeyRecord, UserRecord } from './db.js';

export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  const parts = header.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return undefined;
}

export function buildSessionCookie(config: ServerConfig, token: string, maxAgeSeconds: number): string {
  const attrs = [
    `${config.sessionCookieName}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (config.secureCookie) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearSessionCookie(config: ServerConfig): string {
  return buildSessionCookie(config, '', 0);
}

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests = 30, windowMs = 60_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  allow(req: IncomingMessage): boolean {
    const key = req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequests) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 2000) {
      for (const [k, list] of this.hits) {
        if (!list.some((ts) => ts > cutoff)) this.hits.delete(k);
      }
    }
    return true;
  }
}

export async function createRegistrationOptions(
  config: ServerConfig,
  opts: {
    userId: string;
    personName: string;
    excludeCredentialIds?: string[];
  },
) {
  return generateRegistrationOptions({
    rpName: config.rpName,
    rpID: config.rpID,
    userID: new TextEncoder().encode(opts.userId),
    userName: opts.personName,
    userDisplayName: opts.personName,
    attestationType: 'none',
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
    excludeCredentials: (opts.excludeCredentialIds ?? []).map((id) => ({ id })),
  });
}

export async function verifyRegistration(
  config: ServerConfig,
  expectedChallenge: string,
  response: RegistrationResponseJSON,
) {
  return verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin: config.origin,
    expectedRPID: config.rpID,
    requireUserVerification: false,
  });
}

export async function createLoginOptions(config: ServerConfig) {
  return generateAuthenticationOptions({
    rpID: config.rpID,
    userVerification: 'preferred',
  });
}

export async function verifyLogin(
  config: ServerConfig,
  expectedChallenge: string,
  passkey: PasskeyRecord,
  response: AuthenticationResponseJSON,
) {
  return verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: config.origin,
    expectedRPID: config.rpID,
    requireUserVerification: false,
    credential: {
      id: passkey.credentialId,
      publicKey: new Uint8Array(passkey.publicKey),
      counter: passkey.counter,
      transports: passkey.transports as AuthenticatorTransport[],
    },
  });
}

export function formatUser(user: UserRecord) {
  return { id: user.id, personName: user.personName };
}
