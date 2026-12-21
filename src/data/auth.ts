import { AuthRequiredError, ServerUnreachableError } from './store';

export interface AuthUser {
  id: string;
  personName: string;
}

export interface AuthMember {
  id: string;
  personName: string;
  createdAt: string;
  passkeyCount: number;
}

export interface AuthPasskey {
  credentialId: string;
  label: string;
  createdAt: string;
}

export type AuthMeResponse =
  | { authenticated: false }
  | {
      authenticated: true;
      user: AuthUser;
      members: AuthMember[];
      passkeys: AuthPasskey[];
    };

export interface InviteInfo {
  kind: 'join' | 'recovery';
  targetPersonName: string | null;
  unclaimedPeople: string[];
}

export interface InviteLinkResponse {
  url: string;
  token: string;
  expiresAt: string;
  personName?: string;
}

export class AuthApiError extends Error {
  readonly status: number;
  readonly reason?: string;
  constructor(status: number, message: string, reason?: string) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

function base64UrlToBuffer(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function bufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
    });
  } catch (error) {
    throw new ServerUnreachableError(error instanceof Error ? error.message : 'Could not reach the server.');
  }
}

async function readError(res: Response): Promise<AuthApiError> {
  let msg = `Request failed (${res.status})`;
  let reason: string | undefined;
  try {
    const body = (await res.json()) as { error?: string; reason?: string };
    if (body.error) msg = body.error;
    reason = body.reason;
  } catch {
    // ignore
  }
  return new AuthApiError(res.status, msg, reason);
}

export function inviteTokenFromSearch(search: string): string | null {
  const token = new URLSearchParams(search).get('invite')?.trim();
  return token || null;
}

export async function fetchMe(): Promise<AuthMeResponse> {
  const res = await apiFetch('/api/me');
  if (!res.ok) throw new ServerUnreachableError(`Server responded with ${res.status}`);
  return (await res.json()) as AuthMeResponse;
}

export async function inspectInvite(token: string): Promise<InviteInfo> {
  const res = await apiFetch(`/auth/invite?token=${encodeURIComponent(token.trim())}`);
  if (!res.ok) throw await readError(res);
  return (await res.json()) as InviteInfo;
}

function prepareCreationOptions(raw: Record<string, unknown>): PublicKeyCredentialCreationOptions {
  const user = raw.user as Record<string, unknown>;
  const exclude = Array.isArray(raw.excludeCredentials) ? raw.excludeCredentials : [];
  return {
    ...(raw as unknown as PublicKeyCredentialCreationOptions),
    challenge: base64UrlToBuffer(String(raw.challenge)),
    user: {
      ...(user as unknown as PublicKeyCredentialUserEntity),
      id: base64UrlToBuffer(String(user.id)),
    },
    excludeCredentials: exclude.map((c: Record<string, unknown>) => ({
      ...(c as unknown as PublicKeyCredentialDescriptor),
      id: base64UrlToBuffer(String(c.id)),
    })),
  };
}

function serializeRegistration(cred: PublicKeyCredential): Record<string, unknown> {
  const response = cred.response as AuthenticatorAttestationResponse;
  return {
    id: cred.id,
    rawId: bufferToBase64Url(cred.rawId),
    type: cred.type,
    authenticatorAttachment: (cred as PublicKeyCredential & { authenticatorAttachment?: string }).authenticatorAttachment ?? undefined,
    clientExtensionResults: cred.getClientExtensionResults(),
    response: {
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      attestationObject: bufferToBase64Url(response.attestationObject),
      transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
    },
  };
}

function prepareRequestOptions(raw: Record<string, unknown>): PublicKeyCredentialRequestOptions {
  const allow = Array.isArray(raw.allowCredentials) ? raw.allowCredentials : undefined;
  return {
    ...(raw as unknown as PublicKeyCredentialRequestOptions),
    challenge: base64UrlToBuffer(String(raw.challenge)),
    allowCredentials: allow?.map((c: Record<string, unknown>) => ({
      ...(c as unknown as PublicKeyCredentialDescriptor),
      id: base64UrlToBuffer(String(c.id)),
    })),
  };
}

function serializeAuthentication(cred: PublicKeyCredential): Record<string, unknown> {
  const response = cred.response as AuthenticatorAssertionResponse;
  return {
    id: cred.id,
    rawId: bufferToBase64Url(cred.rawId),
    type: cred.type,
    authenticatorAttachment: (cred as PublicKeyCredential & { authenticatorAttachment?: string }).authenticatorAttachment ?? undefined,
    clientExtensionResults: cred.getClientExtensionResults(),
    response: {
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      authenticatorData: bufferToBase64Url(response.authenticatorData),
      signature: bufferToBase64Url(response.signature),
      userHandle: response.userHandle ? bufferToBase64Url(response.userHandle) : undefined,
    },
  };
}

export async function registerWithInvite(
  inviteToken: string,
  personName: string | null,
  label = 'Passkey',
): Promise<AuthUser> {
  if (!navigator.credentials?.create) {
    throw new AuthApiError(0, 'Passkeys are not supported in this browser.');
  }
  const optRes = await apiFetch('/auth/register/options', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ inviteToken: inviteToken.trim(), personName }),
  });
  if (!optRes.ok) throw await readError(optRes);
  const { challengeId, options } = (await optRes.json()) as {
    challengeId: string;
    options: Record<string, unknown>;
  };

  const credential = (await navigator.credentials.create({
    publicKey: prepareCreationOptions(options),
  })) as PublicKeyCredential | null;
  if (!credential) throw new AuthApiError(0, 'Passkey creation was cancelled.');

  const verifyRes = await apiFetch('/auth/register/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challengeId,
      label,
      response: serializeRegistration(credential),
    }),
  });
  if (!verifyRes.ok) throw await readError(verifyRes);
  const { user } = (await verifyRes.json()) as { user: AuthUser };
  return user;
}

export async function loginWithPasskey(): Promise<AuthUser> {
  if (!navigator.credentials?.get) {
    throw new AuthApiError(0, 'Passkeys are not supported in this browser.');
  }
  const optRes = await apiFetch('/auth/login/options', { method: 'POST' });
  if (!optRes.ok) throw await readError(optRes);
  const { challengeId, options } = (await optRes.json()) as {
    challengeId: string;
    options: Record<string, unknown>;
  };

  const credential = (await navigator.credentials.get({
    publicKey: prepareRequestOptions(options),
  })) as PublicKeyCredential | null;
  if (!credential) throw new AuthApiError(0, 'Passkey sign-in was cancelled.');

  const verifyRes = await apiFetch('/auth/login/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challengeId,
      response: serializeAuthentication(credential),
    }),
  });
  if (!verifyRes.ok) throw await readError(verifyRes);
  const { user } = (await verifyRes.json()) as { user: AuthUser };
  return user;
}

export async function logout(): Promise<void> {
  await apiFetch('/auth/logout', { method: 'POST' });
}

export async function createInviteLink(): Promise<InviteLinkResponse> {
  const res = await apiFetch('/api/invites', { method: 'POST' });
  if (res.status === 401) throw new AuthRequiredError();
  if (!res.ok) throw await readError(res);
  return (await res.json()) as InviteLinkResponse;
}

export async function createRecoveryLink(memberId: string): Promise<InviteLinkResponse> {
  const res = await apiFetch(`/api/members/${encodeURIComponent(memberId)}/recovery`, { method: 'POST' });
  if (res.status === 401) throw new AuthRequiredError();
  if (!res.ok) throw await readError(res);
  return (await res.json()) as InviteLinkResponse;
}

export async function removeMember(memberId: string): Promise<AuthMember[]> {
  const res = await apiFetch(`/api/members/${encodeURIComponent(memberId)}`, { method: 'DELETE' });
  if (res.status === 401) throw new AuthRequiredError();
  if (!res.ok) throw await readError(res);
  const body = (await res.json()) as { members: AuthMember[] };
  return body.members;
}

export async function addDevicePasskey(label = 'Passkey'): Promise<AuthPasskey[]> {
  if (!navigator.credentials?.create) {
    throw new AuthApiError(0, 'Passkeys are not supported in this browser.');
  }
  const optRes = await apiFetch('/api/passkeys/options', { method: 'POST' });
  if (optRes.status === 401) throw new AuthRequiredError();
  if (!optRes.ok) throw await readError(optRes);
  const { challengeId, options } = (await optRes.json()) as {
    challengeId: string;
    options: Record<string, unknown>;
  };

  const credential = (await navigator.credentials.create({
    publicKey: prepareCreationOptions(options),
  })) as PublicKeyCredential | null;
  if (!credential) throw new AuthApiError(0, 'Passkey creation was cancelled.');

  const verifyRes = await apiFetch('/api/passkeys/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challengeId,
      label,
      response: serializeRegistration(credential),
    }),
  });
  if (verifyRes.status === 401) throw new AuthRequiredError();
  if (!verifyRes.ok) throw await readError(verifyRes);
  const body = (await verifyRes.json()) as { passkeys: AuthPasskey[] };
  return body.passkeys;
}

export async function removePasskey(credentialId: string): Promise<AuthPasskey[]> {
  const res = await apiFetch(`/api/passkeys/${encodeURIComponent(credentialId)}`, { method: 'DELETE' });
  if (res.status === 401) throw new AuthRequiredError();
  if (!res.ok) throw await readError(res);
  const body = (await res.json()) as { passkeys: AuthPasskey[] };
  return body.passkeys;
}
