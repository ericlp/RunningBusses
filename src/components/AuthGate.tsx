import { useEffect, useState } from 'react';
import {
  AuthApiError,
  inspectInvite,
  loginWithPasskey,
  registerWithInvite,
  type InviteInfo,
} from '../data/auth';
import { MAX_PERSON_NAME } from '../domain/stats';
import { t } from '../i18n';

interface Props {
  initialInviteToken: string | null;
  onAuthenticated: () => void;
}

export function AuthGate({ initialInviteToken, onAuthenticated }: Props) {
  const [inviteOpen, setInviteOpen] = useState(Boolean(initialInviteToken));
  const [tokenInput, setTokenInput] = useState(initialInviteToken ?? '');
  const [inviteInfo, setInviteInfo] = useState<InviteInfo | null>(null);
  const [personName, setPersonName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const checkToken = async (raw: string) => {
    const cleaned = extractToken(raw);
    if (!cleaned) return;
    setBusy(true);
    setError(null);
    try {
      const info = await inspectInvite(cleaned);
      setTokenInput(cleaned);
      setInviteInfo(info);
      setPersonName(info.targetPersonName ?? '');
    } catch (err) {
      setInviteInfo(null);
      setError(err instanceof AuthApiError ? t('auth.inviteInvalid') : t('storage.serverUnreachable'));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (initialInviteToken) {
      void checkToken(initialInviteToken);
    }
  }, [initialInviteToken]);

  const signIn = async () => {
    setBusy(true);
    setError(null);
    try {
      await loginWithPasskey();
      onAuthenticated();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        setError(t('auth.cancelled'));
      } else if (err instanceof AuthApiError) {
        setError(err.message);
      } else {
        setError(t('auth.loginFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  const register = async () => {
    if (!inviteInfo) return;
    const nameToUse = inviteInfo.kind === 'recovery' ? inviteInfo.targetPersonName : personName.trim();
    if (inviteInfo.kind === 'join' && !nameToUse) {
      setError(t('auth.nameRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await registerWithInvite(tokenInput, nameToUse);
      // Clean ?invite=... from the URL bar once consumed
      const url = new URL(location.href);
      if (url.searchParams.has('invite')) {
        url.searchParams.delete('invite');
        history.replaceState(null, '', url.pathname + url.search + url.hash);
      }
      onAuthenticated();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        setError(t('auth.cancelled'));
      } else if (err instanceof AuthApiError && err.status === 409) {
        setError(t('auth.nameTaken'));
      } else if (err instanceof AuthApiError) {
        setError(err.message);
      } else {
        setError(t('auth.registerFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="status" style={{ padding: '1.5rem' }}>
      <div className="modal" style={{ maxWidth: '420px', width: '100%', textAlign: 'left' }}>
        <h2>{t('app.title')}</h2>
        <p className="muted">{t('auth.intro')}</p>

        {error && (
          <p role="alert" style={{ color: 'var(--danger, #c62828)' }}>
            {error}
          </p>
        )}

        {!inviteInfo && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', marginTop: '1rem' }}>
            <button className="primary" disabled={busy} onClick={() => void signIn()}>
              {t('auth.signIn')}
            </button>
            <button
              className="chip"
              disabled={busy}
              onClick={() => {
                setInviteOpen((v) => !v);
                setError(null);
              }}
            >
              {t('auth.haveInvite')}
            </button>
          </div>
        )}

        {inviteOpen && !inviteInfo && (
          <div className="field" style={{ marginTop: '1rem', display: 'flex', gap: '0.5rem' }}>
            <input
              value={tokenInput}
              placeholder={t('auth.invitePlaceholder')}
              aria-label={t('auth.invitePlaceholder')}
              onChange={(e) => setTokenInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void checkToken(tokenInput)}
            />
            <button className="chip" disabled={busy || !tokenInput.trim()} onClick={() => void checkToken(tokenInput)}>
              {t('auth.continue')}
            </button>
          </div>
        )}

        {inviteInfo && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', marginTop: '1rem' }}>
            {inviteInfo.kind === 'recovery' ? (
              <p>{t('auth.recoveryIntro', { name: inviteInfo.targetPersonName ?? '' })}</p>
            ) : (
              <>
                {inviteInfo.unclaimedPeople.length > 0 && (
                  <div>
                    <p className="muted">{t('auth.claimExisting')}</p>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', marginTop: '0.35rem' }}>
                      {inviteInfo.unclaimedPeople.map((name) => (
                        <button
                          key={name}
                          type="button"
                          className={`chip check${personName.toLowerCase() === name.toLowerCase() ? ' on' : ''}`}
                          aria-pressed={personName.toLowerCase() === name.toLowerCase()}
                          onClick={() => setPersonName(name)}
                        >
                          {name}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="field">
                  <label htmlFor="rb-invite-name">{t('auth.runnerName')}</label>
                  <input
                    id="rb-invite-name"
                    value={personName}
                    maxLength={MAX_PERSON_NAME}
                    placeholder={t('auth.runnerNamePlaceholder')}
                    onChange={(e) => setPersonName(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void register()}
                  />
                </div>
              </>
            )}

            <button
              className="primary"
              disabled={busy || (inviteInfo.kind === 'join' && !personName.trim())}
              onClick={() => void register()}
            >
              {inviteInfo.kind === 'recovery' ? t('auth.registerNewPasskey') : t('auth.registerPasskey')}
            </button>
            <button
              className="chip"
              disabled={busy}
              onClick={() => {
                setInviteInfo(null);
                setError(null);
              }}
            >
              {t('auth.backToSignIn')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function extractToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const param = parsed.searchParams.get('invite');
    if (param) return param.trim();
  } catch {
    // Plain token, not a URL
  }
  return trimmed;
}
