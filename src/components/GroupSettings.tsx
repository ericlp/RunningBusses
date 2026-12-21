import { useState } from 'react';
import {
  addDevicePasskey,
  createInviteLink,
  createRecoveryLink,
  logout,
  removeMember,
  removePasskey,
  type AuthMember,
  type AuthPasskey,
  type AuthUser,
} from '../data/auth';
import { t } from '../i18n';

interface Props {
  user: AuthUser;
  members: AuthMember[];
  passkeys: AuthPasskey[];
  onMembersChange: (members: AuthMember[]) => void;
  onPasskeysChange: (passkeys: AuthPasskey[]) => void;
  onSignedOut: () => void;
  onToast: (message: string) => void;
}

export function GroupSettings({
  user,
  members,
  passkeys,
  onMembersChange,
  onPasskeysChange,
  onSignedOut,
  onToast,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [generatedLink, setGeneratedLink] = useState<{ label: string; url: string } | null>(null);

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      onToast(t('group.linkCopied'));
    } catch {
      // Link remains visible in input for manual copy
    }
  };

  const handleCreateInvite = async () => {
    setBusy(true);
    try {
      const res = await createInviteLink();
      setGeneratedLink({ label: t('group.inviteReady'), url: res.url });
      await copyLink(res.url);
    } catch {
      onToast(t('group.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleRecovery = async (member: AuthMember) => {
    setBusy(true);
    try {
      const res = await createRecoveryLink(member.id);
      setGeneratedLink({
        label: t('group.recoveryReady', { name: member.personName }),
        url: res.url,
      });
      await copyLink(res.url);
    } catch {
      onToast(t('group.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveMember = async (member: AuthMember) => {
    if (!confirm(t('group.confirmRemoveMember', { name: member.personName }))) return;
    setBusy(true);
    try {
      const next = await removeMember(member.id);
      onMembersChange(next);
    } catch {
      onToast(t('group.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleAddPasskey = async () => {
    setBusy(true);
    try {
      const label = navigator.platform ? `Passkey (${navigator.platform})` : 'Passkey';
      const next = await addDevicePasskey(label);
      onPasskeysChange(next);
      onToast(t('group.passkeyAdded'));
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        onToast(t('auth.cancelled'));
      } else {
        onToast(t('group.actionFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRemovePasskey = async (pk: AuthPasskey) => {
    if (!confirm(t('group.confirmRemovePasskey'))) return;
    setBusy(true);
    try {
      const next = await removePasskey(pk.credentialId);
      onPasskeysChange(next);
    } catch {
      onToast(t('group.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    setBusy(true);
    try {
      await logout();
      onSignedOut();
    } catch {
      onToast(t('group.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-group" aria-label={t('group.title')}>
      <h3>{t('group.title')}</h3>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <span>{t('group.signedInAs', { name: user.personName })}</span>
        <button className="chip" disabled={busy} onClick={() => void handleSignOut()}>
          {t('group.signOut')}
        </button>
      </div>

      <div style={{ marginTop: '0.75rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <strong>{t('group.passkeys')}</strong>
          <button className="chip" disabled={busy} onClick={() => void handleAddPasskey()}>
            {t('group.addPasskey')}
          </button>
        </div>
        <ul className="offline-list">
          {passkeys.map((pk) => (
            <li key={pk.credentialId}>
              <span>
                {pk.label} · {pk.createdAt.slice(0, 10)}
              </span>
              {passkeys.length > 1 && (
                <button className="chip" disabled={busy} onClick={() => void handleRemovePasskey(pk)}>
                  {t('group.remove')}
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>

      <div style={{ marginTop: '0.75rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <strong>{t('group.members')}</strong>
          <button className="chip" disabled={busy} onClick={() => void handleCreateInvite()}>
            {t('group.createInvite')}
          </button>
        </div>

        {generatedLink && (
          <div style={{ marginTop: '0.5rem', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
            <span className="muted">{generatedLink.label}</span>
            <div style={{ display: 'flex', gap: '0.4rem' }}>
              <input
                readOnly
                value={generatedLink.url}
                aria-label={generatedLink.label}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button className="chip" onClick={() => void copyLink(generatedLink.url)}>
                {t('group.copy')}
              </button>
            </div>
          </div>
        )}

        <ul className="offline-list">
          {members.map((m) => (
            <li key={m.id}>
              <span>
                {m.personName}
                {m.id === user.id ? ` (${t('group.you')})` : ''}
              </span>
              <span style={{ display: 'flex', gap: '0.35rem' }}>
                {m.id !== user.id && (
                  <>
                    <button className="chip" disabled={busy} onClick={() => void handleRecovery(m)}>
                      {t('group.resetPasskey')}
                    </button>
                    <button className="chip" disabled={busy} onClick={() => void handleRemoveMember(m)}>
                      {t('group.remove')}
                    </button>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
