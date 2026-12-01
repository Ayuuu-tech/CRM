/**
 * Email settings — the company mailbox (main/mail.ts).
 *
 * Two things make this different from the other connection blocks:
 *  - the password is WRITE-ONLY. It goes straight to the OS-encrypted store in
 *    main and nothing here can read it back, so the field shows whether one is
 *    saved, never the value.
 *  - sending is OFF by default. 'draft' renders an .eml and sends nothing, which
 *    is the mode to demo in; 'send' is a deliberate, explained switch, gated
 *    further by the allowed-domains list and the hourly cap.
 *
 * Deliberately in English only (like IntegrationsRegistry): these are setup
 * mechanics a user configures once, and the Gmail terms below are proper nouns.
 */
import { useEffect, useState } from 'react';
import type { HarnessConfig } from '@/store/config';
import { PixelButton } from './PixelButton';

export interface MailSettingsProps {
  config: HarnessConfig;
  onConfigChange?: (config: HarnessConfig) => void;
}

const DEFAULTS = {
  enabled: false,
  address: '',
  smtpHost: 'smtp.gmail.com',
  smtpPort: 465,
  imapHost: 'imap.gmail.com',
  imapPort: 993,
  mode: 'draft' as 'draft' | 'send',
  allowedDomains: [] as string[],
  maxPerHour: 20,
  readInbox: true
};

const head: React.CSSProperties = {
  fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px',
  color: 'var(--cth-ink-500)', textTransform: 'uppercase'
};
const input: React.CSSProperties = {
  width: '100%', padding: '6px 8px', background: 'var(--cth-cream-100)',
  border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
  fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: 'var(--cth-ink-900)'
};
const note: React.CSSProperties = { fontSize: 12, lineHeight: '18px', color: 'var(--cth-ink-500)' };

export function MailSettings({ config, onConfigChange }: MailSettingsProps) {
  const mail = { ...DEFAULTS, ...(config.mail ?? {}) };
  const [address, setAddress] = useState(mail.address);
  const [domains, setDomains] = useState(mail.allowedDomains.join(', '));
  const [password, setPassword] = useState('');
  const [hasPassword, setHasPassword] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => { void window.cth.mailHasPassword().then(setHasPassword).catch(() => undefined); }, []);

  const save = async (patch: Partial<typeof DEFAULTS>): Promise<void> => {
    try {
      const next = await window.cth.updateConfig({ mail: { ...mail, ...patch } });
      onConfigChange?.(next);
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'could not save');
    }
  };

  const savePassword = async (): Promise<void> => {
    if (!password) return;
    const res = await window.cth.mailSetPassword(password);
    setPassword('');
    if (res.ok) { setHasPassword(true); setStatus('Password saved.'); }
    else setStatus(res.error ?? 'could not save the password');
  };

  const verify = async (): Promise<void> => {
    setBusy(true);
    setStatus('Checking…');
    try {
      const r = await window.cth.mailVerify();
      setStatus(r.ok ? 'Both sending and reading work.' : `Sending: ${r.smtp ?? '—'} · Reading: ${r.imap ?? '—'}`);
    } catch (e) {
      setStatus(e instanceof Error ? e.message : 'check failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={head}>Email</div>
      <p style={{ ...note, margin: 0 }}>
        The company mailbox. Agents never send mail themselves — they write a request, and this app
        applies the rules below. Use a <strong>separate test account</strong>, not your personal one.
        For Gmail: turn on 2-step verification, then create an <em>App password</em> and paste it here.
      </p>

      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
        <input
          type="checkbox"
          checked={mail.enabled}
          onChange={(e) => void save({ enabled: e.target.checked })}
        />
        Enable email
      </label>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <div>
          <div style={head}>Address</div>
          <input
            style={input}
            value={address}
            placeholder="aegis.demo@gmail.com"
            onChange={(e) => setAddress(e.target.value)}
            onBlur={() => void save({ address: address.trim() })}
          />
        </div>
        <div>
          <div style={head}>{hasPassword ? 'App password (saved)' : 'App password'}</div>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              style={input}
              type="password"
              value={password}
              placeholder={hasPassword ? '••••••••••••' : 'from Google account settings'}
              onChange={(e) => setPassword(e.target.value)}
            />
            <PixelButton size="sm" variant="secondary" onClick={() => void savePassword()} disabled={!password}>
              save
            </PixelButton>
          </div>
        </div>
      </div>

      <div>
        <div style={head}>Sending</div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <PixelButton
            size="sm"
            variant={mail.mode === 'draft' ? 'primary' : 'secondary'}
            onClick={() => void save({ mode: 'draft' })}
          >
            draft only
          </PixelButton>
          <PixelButton
            size="sm"
            variant={mail.mode === 'send' ? 'destructive' : 'secondary'}
            onClick={() => void save({ mode: 'send' })}
          >
            really send
          </PixelButton>
          <span style={note}>
            {mail.mode === 'draft'
              ? 'Nothing leaves this machine — messages are written as .eml drafts.'
              : 'Approved messages to allowed domains will actually be delivered.'}
          </span>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 8 }}>
        <div>
          <div style={head}>Allowed recipient domains</div>
          <input
            style={input}
            value={domains}
            placeholder="gmail.com, orion.example"
            onChange={(e) => setDomains(e.target.value)}
            onBlur={() => void save({
              allowedDomains: domains.split(',').map((d) => d.trim().replace(/^@/, '')).filter(Boolean)
            })}
          />
        </div>
        <div>
          <div style={head}>Max per hour</div>
          <input
            style={input}
            type="number"
            min={1}
            value={mail.maxPerHour}
            onChange={(e) => void save({ maxPerHour: Math.max(1, Number(e.target.value) || 1) })}
          />
        </div>
      </div>
      <p style={{ ...note, margin: 0 }}>
        A message is only sent when the CEO Agent marks it approved, the recipient's domain is on this
        list, and the cap has room. Everything else is kept as a draft and written to
        company/mail_log.md.
      </p>

      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
        <input
          type="checkbox"
          checked={mail.readInbox}
          onChange={(e) => void save({ readInbox: e.target.checked })}
        />
        Read incoming mail and hand it to the CEO Agent
      </label>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <PixelButton size="sm" variant="secondary" onClick={() => void verify()} disabled={busy}>
          test connection
        </PixelButton>
        {hasPassword && (
          <PixelButton
            size="sm"
            variant="secondary"
            onClick={() => void window.cth.mailClearPassword().then(() => { setHasPassword(false); setStatus('Password removed.'); })}
          >
            forget password
          </PixelButton>
        )}
        {status && <span style={note}>{status}</span>}
      </div>
    </div>
  );
}
