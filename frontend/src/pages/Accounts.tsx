import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { toast } from '../lib/toast';
import { confirmDialog, promptDialog } from '../components/Dialog';
import { Icon } from '../components/Icon';
import { Menu } from '../components/Menu';
import { getSettings, setDefaultAccount } from '../lib/settings';
import type { Account, SenderMeta, Template, Variant } from '../lib/types';
import type { HtmlEditorHandle } from '../components/HtmlEditor';
import { wrapPreviewHtml } from '../lib/emailShell';
import { hasContent } from '../lib/signature';
import { SENDER_PLACEHOLDERS, nextFreeSlot, MAX_VARIANTS } from '../lib/sender';

const HtmlEditor = lazy(() => import('../components/HtmlEditor').then(m => ({ default: m.HtmlEditor })));

/**
 * E-Mail-Konten als Meister/Detail statt „Formular links, Liste rechts".
 *
 * Der alte Aufbau hatte drei Probleme, die hier gezielt gelöst sind:
 *   1. Das Formular war immer da, auch wenn man nur nachsehen wollte. Jetzt
 *      trägt die Liste die Seite, das Formular gehört sichtbar zum gewählten
 *      Konto (Auswahl bleibt markiert, kein Sprung nach oben).
 *   2. Ungespeicherte Änderungen verschwanden beim Umschalten still. Jetzt gibt
 *      es einen Dirty-Zustand, eine Speicherleiste (⌘S) und eine Rückfrage.
 *   3. „Testen" war ein Toast, der weg war, bevor man ihn lesen konnte. Jetzt
 *      bleibt das Ergebnis am Konto stehen – inklusive Fehlertext.
 */

interface Form {
  name: string; host: string; port: number; secure: boolean;
  username: string; password: string; from_name: string; from_email: string; reply_to: string;
  carddav_url: string; carddav_username: string; carddav_password: string;
  imap_host: string; imap_port: number | ''; imap_secure: boolean; imap_username: string; imap_password: string;
  profile: Record<string, string>;
  signatures: Variant[]; signature_default: number | null;
  headers: Variant[]; header_default: number | null;
  signature_new: boolean; signature_reply: boolean;
}

const EMPTY: Form = {
  name: '', host: '', port: 587, secure: false, username: '', password: '',
  from_name: '', from_email: '', reply_to: '',
  carddav_url: '', carddav_username: '', carddav_password: '',
  imap_host: '', imap_port: 993, imap_secure: true, imap_username: '', imap_password: '',
  profile: {}, signatures: [], signature_default: null, headers: [], header_default: null,
  signature_new: true, signature_reply: true,
};

const toForm = (a: Account): Form => ({
  name: a.name, host: a.host, port: a.port, secure: !!a.secure,
  username: a.username, password: '',
  from_name: a.from_name || '', from_email: a.from_email, reply_to: a.reply_to || '',
  carddav_url: a.carddav_url || '', carddav_username: a.carddav_username || '', carddav_password: '',
  imap_host: a.imap_host || '', imap_port: a.imap_port ?? 993,
  imap_secure: a.imap_secure != null ? !!a.imap_secure : true,
  imap_username: a.imap_username || '', imap_password: '',
  profile: { ...(a.profile ?? {}) },
  signatures: (a.signatures ?? []).map(v => ({ ...v })), signature_default: a.signature_default ?? null,
  headers: (a.headers ?? []).map(v => ({ ...v })), header_default: a.header_default ?? null,
  signature_new: a.signature_new !== 0,
  signature_reply: a.signature_reply !== 0,
});

type Section = 'sender' | 'profile' | 'signature' | 'header' | 'inbox' | 'contacts';
type Probe = { state: 'busy' | 'ok' | 'err'; message?: string; at?: number };
type Selection = number | 'new' | null;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const initial = (s: string) => (s.trim().charAt(0) || '?').toUpperCase();

export function Accounts() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [meta, setMeta] = useState<SenderMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Selection>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [baseline, setBaseline] = useState<Form>(EMPTY);
  const [section, setSection] = useState<Section>('sender');
  const [defaultId, setDefaultId] = useState<number | null>(null);
  const [errors, setErrors] = useState<Partial<Record<keyof Form, string>>>({});
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  // Prüfergebnisse je Konto und Protokoll, Schlüssel `${id}:smtp` / `${id}:imap`.
  const [probes, setProbes] = useState<Record<string, Probe>>({});

  const isNew = selected === 'new';
  const current = typeof selected === 'number' ? accounts.find(a => a.id === selected) ?? null : null;
  const dirty = (isNew || current != null) && JSON.stringify(form) !== JSON.stringify(baseline);

  const load = () => api<Account[]>('/accounts').then(list => { setAccounts(list); return list; });

  useEffect(() => {
    load().then(list => {
      setLoading(false);
      // Ohne Auswahl startet man sonst vor einer leeren Fläche.
      if (list.length) setSelected(prev => prev ?? list[0].id);
    }).catch(() => setLoading(false));
    api<Template[]>('/templates').then(setTemplates).catch(() => {});
    api<SenderMeta>('/sender/meta').then(setMeta).catch(() => {});
    getSettings().then(s => setDefaultId(s.default_account_id ?? null)).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Auswahl wechselt → Formular neu befüllen (nur wenn wirklich ein anderes Konto).
  useEffect(() => {
    if (isNew) { setForm(EMPTY); setBaseline(EMPTY); }
    else if (current) { const f = toForm(current); setForm(f); setBaseline(f); }
    setErrors({}); setSection('sender');
  }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  // ⌘S / Strg+S speichert, solange etwas offen ist.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && dirty) {
        e.preventDefault(); save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const set = <K extends keyof Form>(k: K, v: Form[K]) => {
    setForm(f => ({ ...f, [k]: v }));
    if (errors[k]) setErrors(e => ({ ...e, [k]: undefined }));
  };

  /** Verschlüsselung und Port gehören zusammen – sonst tippt man ewig aneinander vorbei. */
  const setSmtpSecure = (secure: boolean) => setForm(f => ({
    ...f, secure, port: f.port === 587 || f.port === 465 ? (secure ? 465 : 587) : f.port,
  }));
  const setImapSecure = (secure: boolean) => setForm(f => ({
    ...f, imap_secure: secure, imap_port: f.imap_port === 993 || f.imap_port === 143 ? (secure ? 993 : 143) : f.imap_port,
  }));

  /** Wechsel der Auswahl, aber nicht auf Kosten ungespeicherter Eingaben. */
  async function selectAccount(next: Selection) {
    if (next === selected) return;
    if (dirty) {
      const ok = await confirmDialog({
        title: 'Änderungen verwerfen?',
        message: 'Am gewählten Konto gibt es ungespeicherte Änderungen.',
        confirmLabel: 'Verwerfen', danger: true,
      });
      if (!ok) return;
    }
    setSelected(next);
  }

  function validate(): boolean {
    const next: Partial<Record<keyof Form, string>> = {};
    if (!form.name.trim()) next.name = 'Ein Anzeigename hilft beim Auseinanderhalten';
    if (!form.host.trim()) next.host = 'SMTP-Host erforderlich';
    if (!form.from_email.trim()) next.from_email = 'Absender-Adresse erforderlich';
    else if (!EMAIL_RE.test(form.from_email.trim())) next.from_email = 'Das sieht nicht nach einer E-Mail-Adresse aus';
    if (form.reply_to.trim() && !EMAIL_RE.test(form.reply_to.trim())) next.reply_to = 'Ungültige Adresse';
    if (!form.username.trim()) next.username = 'Benutzername erforderlich';
    if (isNew && !form.password) next.password = 'Passwort erforderlich';
    setErrors(next);
    if (Object.keys(next).length) {
      // Zum ersten Fehler springen: alle Pflichtfelder liegen im ersten Abschnitt.
      setSection('sender');
      toast('Bitte die markierten Felder prüfen', 'err');
      return false;
    }
    return true;
  }

  async function save() {
    if (saving || !validate()) return;
    const body: Record<string, unknown> = {
      name: form.name.trim(), host: form.host.trim(), port: form.port, secure: form.secure,
      username: form.username.trim(), from_name: form.from_name.trim(),
      from_email: form.from_email.trim(), reply_to: form.reply_to.trim(),
      carddav_url: form.carddav_url.trim(), carddav_username: form.carddav_username.trim(),
      imap_host: form.imap_host.trim(), imap_port: form.imap_port || null, imap_secure: form.imap_secure,
      imap_username: form.imap_username.trim(),
      // Eigene Absenderdaten und Varianten (leere Werte räumt der Server ab).
      profile: form.profile,
      signatures: form.signatures, signature_default: form.signature_default,
      headers: form.headers, header_default: form.header_default,
      signature_new: form.signature_new, signature_reply: form.signature_reply,
    };
    if (form.password) body.password = form.password;
    if (form.carddav_password) body.carddav_password = form.carddav_password;
    if (form.imap_password) body.imap_password = form.imap_password;

    setSaving(true);
    try {
      const saved = isNew
        ? await api<Account>('/accounts', { method: 'POST', body })
        : await api<Account>('/accounts/' + selected, { method: 'PUT', body });
      const list = await load();
      const fresh = list.find(a => a.id === saved.id);
      // Passwörter kommen nie zurück – Baseline aus dem Server-Stand, Felder leer.
      if (fresh) { const f = toForm(fresh); setForm(f); setBaseline(f); }
      setSelected(saved.id);
      toast(isNew ? `„${saved.name}" angelegt` : 'Gespeichert');
    } catch (e) { toast((e as Error).message, 'err'); }
    setSaving(false);
  }

  function discard() {
    setForm(baseline); setErrors({});
    if (isNew) setSelected(accounts[0]?.id ?? null);
  }

  async function toggleDefault(a: Account) {
    const next = defaultId === a.id ? null : a.id;
    await setDefaultAccount(next);
    setDefaultId(next);
    toast(next ? `„${a.name}" ist jetzt Standard-Absender`
      : 'Kein Standard-Absender mehr – neue Entwürfe nehmen das erste Konto');
  }

  async function probe(a: Account, kind: 'smtp' | 'imap') {
    const key = `${a.id}:${kind}`;
    setProbes(p => ({ ...p, [key]: { state: 'busy' } }));
    const path = kind === 'smtp' ? `/accounts/${a.id}/verify` : `/accounts/${a.id}/imap/verify`;
    try {
      await api(path, { method: 'POST' });
      setProbes(p => ({ ...p, [key]: { state: 'ok', at: Date.now() } }));
    } catch (e) {
      setProbes(p => ({ ...p, [key]: { state: 'err', message: (e as Error).message, at: Date.now() } }));
    }
  }

  async function duplicate(a: Account) {
    const name = await promptDialog({
      title: 'Konto duplizieren',
      message: 'Zugangsdaten und Einstellungen werden übernommen.',
      label: 'Name der Kopie', defaultValue: a.name + ' (Kopie)', confirmLabel: 'Duplizieren',
    });
    if (name === null) return;
    const copy = await api<Account>(`/accounts/${a.id}/duplicate`, { method: 'POST', body: { name } });
    await load();
    setSelected(copy.id);
    toast('Konto dupliziert');
  }

  async function remove(a: Account) {
    const ok = await confirmDialog({
      title: `Konto „${a.name}" löschen?`,
      message: 'Entwürfe mit diesem Absender behalten keinen Account mehr und müssen neu zugewiesen werden.',
      confirmLabel: 'Löschen', danger: true,
    });
    if (!ok) return;
    await api(`/accounts/${a.id}`, { method: 'DELETE' });
    const list = await load();
    setSelected(list[0]?.id ?? null);
  }

  async function syncCardDav(a: Account) {
    const list = await promptDialog({
      title: 'CardDAV-Kontakte importieren',
      message: 'In welche Liste sollen die Kontakte? Leer lassen für „nur Adressbuch".',
      label: 'Listenname (optional)', defaultValue: a.name, confirmLabel: 'Importieren',
    });
    if (list === null) return;
    setBusy(true);
    try {
      const r = await api<{ found: number; imported: number }>(`/accounts/${a.id}/carddav/sync`,
        { method: 'POST', body: { list: list || undefined } });
      toast(`${r.imported} von ${r.found} Kontakten importiert`);
    } catch (e) { toast('CardDAV: ' + (e as Error).message, 'err'); }
    setBusy(false);
  }

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return accounts;
    return accounts.filter(a => [a.name, a.from_email, a.host, a.username]
      .some(v => (v || '').toLowerCase().includes(q)));
  }, [accounts, query]);

  const sections: { key: Section; label: string; icon: 'mail' | 'inbox' | 'users' | 'template' | 'edit'; on?: boolean }[] = [
    { key: 'sender', label: 'Absender', icon: 'mail' },
    { key: 'profile', label: 'Eigene Daten', icon: 'users', on: Object.values(form.profile).some(v => v.trim()) },
    { key: 'signature', label: 'Signatur', icon: 'edit', on: form.signature_default != null },
    { key: 'header', label: 'Header', icon: 'template', on: form.header_default != null },
    { key: 'inbox', label: 'Empfang', icon: 'inbox', on: !!form.imap_host.trim() },
    { key: 'contacts', label: 'Kontakte', icon: 'users', on: !!form.carddav_url.trim() },
  ];

  return (
    <>
      <div className="toolbar sticky-bar">
        <strong className="grow">
          E-Mail-Konten
          {accounts.length > 0 && <span className="badge" style={{ marginLeft: 8 }}>{accounts.length}</span>}
        </strong>
        <div className="searchbox" style={{ width: 240 }}>
          <Icon name="search" size={15} />
          <input placeholder="Name, Adresse oder Host …" value={query} onChange={e => setQuery(e.target.value)} />
        </div>
        <button className="btn" onClick={() => selectAccount('new')}>
          <Icon name="plus" size={14} /> Neues Konto
        </button>
      </div>

      {loading ? (
        <div className="acct-grid">
          <div>{[0, 1, 2].map(i => <div key={i} className="skel skel-row" />)}</div>
          <div className="card"><div className="skel" style={{ height: 220 }} /></div>
        </div>
      ) : accounts.length === 0 && !isNew ? (
        <div className="empty">
          <Icon name="server" size={28} />
          <div>Noch kein E-Mail-Konto hinterlegt.</div>
          <div className="muted small" style={{ maxWidth: 420, margin: '6px auto 14px' }}>
            Ein Konto besteht aus dem Postausgang (SMTP) und optional dem Posteingang (IMAP).
            Die Zugangsdaten deines Anbieters findest du dort unter „E-Mail-Programm einrichten".
          </div>
          <button className="btn" onClick={() => setSelected('new')}>
            <Icon name="plus" size={14} /> Erstes Konto anlegen
          </button>
        </div>
      ) : (
        <div className="acct-grid">
          {/* ---------------------------------------------------- Liste */}
          <div className="acct-list">
            {isNew && (
              <div className="list-item sel acct-row">
                <span className="acct-avatar new"><Icon name="plus" size={14} /></span>
                <div className="grow">
                  <div className="title">{form.name.trim() || 'Neues Konto'}</div>
                  <div className="muted small">wird angelegt …</div>
                </div>
              </div>
            )}

            {shown.map(a => {
              const smtp = probes[`${a.id}:smtp`];
              const imap = probes[`${a.id}:imap`];
              return (
                <div
                  key={a.id}
                  className={'list-item acct-row' + (selected === a.id ? ' sel' : '')}
                  onClick={() => selectAccount(a.id)}
                  role="button" tabIndex={0}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectAccount(a.id); } }}
                  aria-current={selected === a.id}
                >
                  <span className="acct-avatar">{initial(a.name || a.from_email)}</span>
                  <div className="grow">
                    <div className="title">
                      {a.name}
                      {defaultId === a.id && <span className="acct-default">Standard</span>}
                    </div>
                    <div className="muted small acct-mail">{a.from_email}</div>
                    <div className="acct-caps">
                      <Cap label="SMTP" on probe={smtp} />
                      <Cap label="IMAP" on={!!a.has_imap} probe={imap} />
                      <Cap label="CardDAV" on={!!a.has_carddav} />
                    </div>
                  </div>
                  <button
                    className={'flag-btn' + (defaultId === a.id ? ' flagged' : '')}
                    title={defaultId === a.id ? 'Standard-Absender entfernen' : 'Als Standard-Absender setzen'}
                    aria-label="Standard-Absender"
                    onClick={e => { e.stopPropagation(); toggleDefault(a); }}
                  >
                    <Icon name="sparkle" size={14} />
                  </button>
                </div>
              );
            })}

            {shown.length === 0 && !isNew && (
              <div className="empty" style={{ padding: 24 }}>
                <Icon name="search" size={22} />Nichts passt zu „{query}".
              </div>
            )}
          </div>

          {/* --------------------------------------------------- Detail */}
          <div className="acct-detail">
            {!isNew && !current ? (
              <div className="empty"><Icon name="server" size={28} />Wähle links ein Konto aus.</div>
            ) : (
              <div className="card" style={{ marginBottom: 0 }}>
                <div className="toolbar" style={{ marginBottom: 14 }}>
                  <strong className="grow">
                    {isNew ? 'Neues Konto' : current!.name}
                    {!isNew && defaultId === current!.id && <span className="badge sent" style={{ marginLeft: 8 }}>Standard</span>}
                  </strong>
                  {!isNew && current && (
                    <>
                      <button className="btn ghost sm" onClick={() => probe(current, 'smtp')}
                        disabled={probes[`${current.id}:smtp`]?.state === 'busy'}>
                        <Icon name="check" size={13} />
                        {probes[`${current.id}:smtp`]?.state === 'busy' ? 'Prüft …' : 'Verbindung testen'}
                      </button>
                      <Menu
                        title="Weitere Aktionen"
                        trigger={<Icon name="command" size={14} />}
                        items={[
                          {
                            icon: 'sparkle',
                            label: defaultId === current.id ? 'Standard-Absender entfernen' : 'Als Standard-Absender',
                            onSelect: () => toggleDefault(current),
                          },
                          ...(current.has_imap ? [{
                            icon: 'inbox' as const, label: 'IMAP testen', onSelect: () => probe(current, 'imap'),
                          }] : []),
                          ...(current.has_carddav ? [{
                            icon: 'refresh' as const, label: 'CardDAV synchronisieren', onSelect: () => syncCardDav(current),
                          }] : []),
                          { icon: 'copy', label: 'Duplizieren', onSelect: () => duplicate(current) },
                          { icon: 'trash', label: 'Löschen', onSelect: () => remove(current) },
                        ]}
                      />
                    </>
                  )}
                </div>

                {!isNew && current && <ProbeResults smtp={probes[`${current.id}:smtp`]} imap={probes[`${current.id}:imap`]} />}

                <div className="tabs2">
                  {sections.map(s => (
                    <button key={s.key} className={section === s.key ? 'active' : ''} onClick={() => setSection(s.key)}>
                      <Icon name={s.icon} size={13} />
                      {s.label}
                      {s.on && <span className="tab-dot" aria-label="konfiguriert" />}
                    </button>
                  ))}
                </div>

                {section === 'sender' && (
                  <>
                    <Field label="Anzeigename" hint="Nur intern – erscheint in Auswahllisten" error={errors.name}>
                      <input value={form.name} onChange={e => set('name', e.target.value)} placeholder="z.B. Firma Info" />
                    </Field>

                    <div className="acct-2col">
                      <Field label="Absender-Name" error={undefined}>
                        <input value={form.from_name} onChange={e => set('from_name', e.target.value)} placeholder="Firma GmbH" />
                      </Field>
                      <Field label="Absender-Adresse" error={errors.from_email}>
                        <input
                          value={form.from_email}
                          onChange={e => {
                            set('from_email', e.target.value);
                            // Beim Anlegen ist der Benutzername fast immer die Adresse.
                            if (isNew && !form.username) set('username', e.target.value);
                          }}
                          placeholder="info@example.com"
                        />
                      </Field>
                    </div>

                    <Field label="Antwort-Adresse (Reply-To)" hint="Optional – Antworten gehen sonst an die Absender-Adresse" error={errors.reply_to}>
                      <input value={form.reply_to} onChange={e => set('reply_to', e.target.value)} placeholder="antwort@example.com" />
                    </Field>

                    <div className="acct-sep">Postausgang (SMTP)</div>

                    <div className="acct-2col">
                      <Field label="Host" error={errors.host}>
                        <input value={form.host} onChange={e => set('host', e.target.value)} placeholder="smtp.example.com" />
                      </Field>
                      <Field label="Port">
                        <input type="number" value={form.port} onChange={e => set('port', Number(e.target.value))} />
                      </Field>
                    </div>

                    <Field label="Verschlüsselung">
                      <div className="tabs2" style={{ marginBottom: 0 }}>
                        <button className={!form.secure ? 'active' : ''} onClick={() => setSmtpSecure(false)}>STARTTLS · 587</button>
                        <button className={form.secure ? 'active' : ''} onClick={() => setSmtpSecure(true)}>SSL/TLS · 465</button>
                      </div>
                    </Field>

                    <div className="acct-2col">
                      <Field label="Benutzername" error={errors.username}>
                        <input value={form.username} onChange={e => set('username', e.target.value)} placeholder="user@example.com" />
                      </Field>
                      <Field
                        label="Passwort"
                        hint={isNew ? undefined : 'Leer lassen = unverändert'}
                        error={errors.password}
                      >
                        <input type="password" value={form.password} onChange={e => set('password', e.target.value)}
                          placeholder={isNew ? '' : '••••••••'} autoComplete="new-password" />
                      </Field>
                    </div>
                    <div className="muted small">Das Passwort wird AES-256-GCM-verschlüsselt gespeichert und nie wieder ausgeliefert.</div>
                  </>
                )}

                {section === 'profile' && (
                  <ProfileSection form={form} meta={meta} onProfile={v => set('profile', v)} />
                )}

                {section === 'signature' && (
                  <VariantSection
                    kind="signature" accountId={isNew ? 0 : current?.id ?? 0} form={form} meta={meta}
                    templates={templates.filter(t => t.kind === 'footer')}
                    list={form.signatures} def={form.signature_default}
                    onList={v => set('signatures', v)} onDefault={v => set('signature_default', v)}
                    onNew={v => set('signature_new', v)} onReply={v => set('signature_reply', v)}
                  />
                )}

                {section === 'header' && (
                  <VariantSection
                    kind="header" accountId={isNew ? 0 : current?.id ?? 0} form={form} meta={meta}
                    templates={templates.filter(t => t.kind === 'header')}
                    list={form.headers} def={form.header_default}
                    onList={v => set('headers', v)} onDefault={v => set('header_default', v)}
                  />
                )}

                {section === 'inbox' && (
                  <>
                    <div className="muted small" style={{ marginBottom: 4 }}>
                      Mit IMAP holt der Server empfangene Mails in den <strong>Posteingang</strong>.
                      Ohne Angaben bleibt das Konto reiner Absender.
                    </div>
                    <div className="acct-2col">
                      <Field label="IMAP-Host">
                        <input value={form.imap_host} onChange={e => set('imap_host', e.target.value)} placeholder="imap.example.com" />
                      </Field>
                      <Field label="Port">
                        <input type="number" value={form.imap_port}
                          onChange={e => set('imap_port', e.target.value === '' ? '' : Number(e.target.value))} />
                      </Field>
                    </div>
                    <Field label="Verschlüsselung">
                      <div className="tabs2" style={{ marginBottom: 0 }}>
                        <button className={form.imap_secure ? 'active' : ''} onClick={() => setImapSecure(true)}>SSL/TLS · 993</button>
                        <button className={!form.imap_secure ? 'active' : ''} onClick={() => setImapSecure(false)}>STARTTLS · 143</button>
                      </div>
                    </Field>
                    <div className="acct-2col">
                      <Field label="Benutzername" hint="Leer = wie SMTP">
                        <input value={form.imap_username} onChange={e => set('imap_username', e.target.value)} placeholder={form.username || 'user@example.com'} />
                      </Field>
                      <Field label="Passwort" hint="Leer = wie SMTP">
                        <input type="password" value={form.imap_password} onChange={e => set('imap_password', e.target.value)} autoComplete="new-password" />
                      </Field>
                    </div>
                    {!isNew && current?.has_imap && (
                      <button className="btn ghost sm" style={{ marginTop: 12 }}
                        onClick={() => probe(current, 'imap')} disabled={probes[`${current.id}:imap`]?.state === 'busy'}>
                        <Icon name="inbox" size={13} />
                        {probes[`${current.id}:imap`]?.state === 'busy' ? 'Prüft …' : 'IMAP testen'}
                      </button>
                    )}
                  </>
                )}

                {section === 'contacts' && (
                  <>
                    <div className="muted small" style={{ marginBottom: 4 }}>
                      CardDAV holt das Adressbuch des Postfachs in die <strong>Kontakte</strong> – wahlweise direkt in eine Liste.
                    </div>
                    <Field label="Adressbuch-URL">
                      <input value={form.carddav_url} onChange={e => set('carddav_url', e.target.value)}
                        placeholder="https://carddav.provider.de/…/addressbook/" />
                    </Field>
                    <div className="acct-2col">
                      <Field label="Benutzername" hint="Leer = wie SMTP">
                        <input value={form.carddav_username} onChange={e => set('carddav_username', e.target.value)} placeholder={form.username || ''} />
                      </Field>
                      <Field label="Passwort" hint="Leer = wie SMTP">
                        <input type="password" value={form.carddav_password} onChange={e => set('carddav_password', e.target.value)} autoComplete="new-password" />
                      </Field>
                    </div>
                    {!isNew && current?.has_carddav && (
                      <button className="btn ghost sm" style={{ marginTop: 12 }} onClick={() => syncCardDav(current)} disabled={busy}>
                        <Icon name="refresh" size={13} /> {busy ? 'Synchronisiert …' : 'Jetzt synchronisieren'}
                      </button>
                    )}
                  </>
                )}

              </div>
            )}

            {/* Speicherleiste erscheint nur, wenn es etwas zu speichern gibt. */}
            {(dirty || isNew) && (
              <div className="acct-savebar">
                <span className="grow muted small">
                  {isNew ? 'Neues Konto – noch nicht gespeichert' : 'Ungespeicherte Änderungen'}
                </span>
                <button className="btn ghost sm" onClick={discard} disabled={saving}>Verwerfen</button>
                <button className="btn sm" onClick={save} disabled={saving}>
                  <Icon name="save" size={13} /> {saving ? 'Speichert …' : isNew ? 'Konto anlegen' : 'Speichern'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------- Eigene Daten */

/**
 * Eigene Absenderdaten des Postfachs. Sie stecken hinter {{from_…}} in
 * Signatur und Header – getrennt von den Empfänger-Werten ({{name}},
 * {{email}}, {{firma}}). Leere Felder verschwinden in der Mail samt
 * Beschriftung, deshalb hier nichts erfinden.
 */
function ProfileSection({ form, meta, onProfile }: {
  form: Form; meta: SenderMeta | null; onProfile: (v: Record<string, string>) => void;
}) {
  const fields = meta?.fields ?? [];
  const known = new Set(fields.map(f => f.key));
  const extra = Object.keys(form.profile).filter(k => !known.has(k)).sort();
  const setField = (k: string, v: string) => onProfile({ ...form.profile, [k]: v });
  const removeField = (k: string) => { const next = { ...form.profile }; delete next[k]; onProfile(next); };

  async function addField() {
    const key = await promptDialog({
      title: 'Eigenes Feld',
      message: 'Der Schlüssel wird zum Platzhalter: z. B. ustid → {{from_ustid}}.',
      label: 'Schlüssel', placeholder: 'ustid', confirmLabel: 'Hinzufügen',
    });
    const clean = (key || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!clean || !/^[a-z]/.test(clean)) return;
    setField(clean, form.profile[clean] ?? '');
  }

  const placeholderFor = (k: string) =>
    k === 'name' ? (form.from_name || form.name || 'Max Muster')
      : k === 'email' ? (form.from_email || 'info@example.com') : '';

  return (
    <>
      <div className="muted small" style={{ marginBottom: 10 }}>
        Deine <strong>eigenen Daten</strong> für dieses Postfach. Signatur und Header setzen sie über
        Platzhalter wie <code>{'{{from_telefon}}'}</code> ein – nie die Daten des Empfängers. Was du leer lässt,
        erscheint in der Mail gar nicht (auch nicht die Beschriftung davor).
      </div>
      <div className="acct-2col">
        {fields.map(f => (
          <Field key={f.key} label={f.label} hint={f.hint ? `${f.hint} · {{from_${f.key}}}` : `{{from_${f.key}}}`}>
            {f.multiline
              ? <textarea rows={2} value={form.profile[f.key] ?? ''} placeholder={placeholderFor(f.key)}
                  onChange={e => setField(f.key, e.target.value)} />
              : <input value={form.profile[f.key] ?? ''} placeholder={placeholderFor(f.key)}
                  onChange={e => setField(f.key, e.target.value)} />}
          </Field>
        ))}
        {extra.map(k => (
          <Field key={k} label={k} hint={`{{from_${k}}}`}>
            <div className="inline" style={{ gap: 6, flexWrap: 'nowrap' }}>
              <input className="grow" value={form.profile[k] ?? ''} onChange={e => setField(k, e.target.value)} />
              <button className="btn ghost sm icon-only" title="Feld entfernen" onClick={() => removeField(k)}>
                <Icon name="x" size={12} />
              </button>
            </div>
          </Field>
        ))}
      </div>
      <button className="btn ghost sm" style={{ marginTop: 10 }} onClick={addField}>
        <Icon name="plus" size={13} /> Eigenes Feld
      </button>
    </>
  );
}

/* ------------------------------------------------------- Signatur / Header */

interface SigPreview { html: string; mail_html: string; text: string; text_source?: string; unresolved: string[] }

/**
 * Bis zu drei Varianten (Signatur oder Header) je Postfach, jeweils als HTML
 * und Klartext. Eine ist Standard; im Entwurf lässt sich eine andere oder
 * keine wählen. Vorlagen (Fußzeilen/Header) und eingebaute Startpunkte
 * dienen als Bausteine. Die Vorschau rendert der Server mit den
 * ungespeicherten Formularwerten.
 */
function VariantSection({ kind, accountId, form, meta, templates, list, def, onList, onDefault, onNew, onReply }: {
  kind: 'signature' | 'header'; accountId: number; form: Form; meta: SenderMeta | null; templates: Template[];
  list: Variant[]; def: number | null;
  onList: (v: Variant[]) => void; onDefault: (v: number | null) => void;
  onNew?: (v: boolean) => void; onReply?: (v: boolean) => void;
}) {
  const editorRef = useRef<HtmlEditorHandle>(null);
  const [active, setActive] = useState<number | null>(list[0]?.slot ?? null);
  const [preview, setPreview] = useState<SigPreview | null>(null);
  const [view, setView] = useState<'mail' | 'text'>('mail');
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const cur = list.find(v => v.slot === active) ?? list[0] ?? null;
  const what = kind === 'header' ? 'Header' : 'Signatur';
  const starters = (kind === 'header' ? meta?.header_starters : meta?.signature_starters) ?? [];

  useEffect(() => { if (cur && cur.slot !== active) setActive(cur.slot); }, [cur, active]);

  const patch = (p: Partial<Variant>) => cur && onList(list.map(v => (v.slot === cur.slot ? { ...v, ...p } : v)));

  function add(from?: { name: string; html: string; text: string }) {
    const slot = nextFreeSlot(list);
    if (!slot) return toast(`Höchstens ${MAX_VARIANTS} Varianten`, 'err');
    const v: Variant = { slot, name: from?.name || `Variante ${slot}`, html: from?.html || '', text: from?.text || '' };
    onList([...list, v].sort((a, b) => a.slot - b.slot));
    if (def == null && kind === 'signature') onDefault(slot);
    setActive(slot);
  }

  async function remove(v: Variant) {
    const ok = await confirmDialog({ title: `„${v.name}" löschen?`, message: 'Entwürfe, die diese Variante gewählt haben, nehmen dann den Standard.', danger: true });
    if (!ok) return;
    const next = list.filter(x => x.slot !== v.slot);
    onList(next);
    if (def === v.slot) onDefault(kind === 'signature' ? next[0]?.slot ?? null : null);
    setActive(next[0]?.slot ?? null);
  }

  function useBlock(value: string) {
    if (!cur || !value) return;
    const [src, id] = value.split(':');
    const b = src === 'starter' ? starters.find(x => x.key === id) : templates.find(t => String(t.id) === id);
    if (!b) return;
    patch({ html: b.html, text: 'text' in b ? (b as { text: string }).text : cur.text });
  }

  useEffect(() => {
    if (!cur || (!hasContent(cur.html) && !cur.text.trim())) { setPreview(null); return; }
    const t = setTimeout(() => {
      api<SigPreview>(`/accounts/${accountId}/signature/preview`, {
        method: 'POST',
        body: {
          kind, html: cur.html, text: cur.text,
          account: { name: form.name, from_name: form.from_name, from_email: form.from_email, reply_to: form.reply_to, profile: form.profile },
        },
      }).then(setPreview).catch(() => {});
    }, 350);
    return () => clearTimeout(t);
  }, [accountId, kind, cur?.html, cur?.text, form.name, form.from_name, form.from_email, form.reply_to, form.profile]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <div className="muted small" style={{ marginBottom: 10 }}>
        {kind === 'signature'
          ? <>Die <strong>Standard-Signatur</strong> kommt automatisch unter jede Mail dieses Postfachs – bei Antworten
            direkt unter deinen Text und über das Zitat. Bis zu {MAX_VARIANTS} Varianten; im Entwurf wählst du eine
            andere oder keine.</>
          : <>Ein <strong>Header</strong> steht über dem Text neuer Mails (bei Antworten nur, wenn du ihn im Entwurf
            ausdrücklich wählst). Ohne Standard bleiben Mails ohne Header.</>}
        {' '}Eigene Daten kommen aus „Eigene Daten“ (<code>{'{{from_…}}'}</code>); <code>{'{{name}}'}</code> und
        {' '}<code>{'{{email}}'}</code> wären der Empfänger.
      </div>

      {kind === 'signature' && onNew && onReply && (
        <div className="sig-switches">
          <label className="sig-switch">
            <input type="checkbox" checked={form.signature_new} onChange={e => onNew(e.target.checked)} />
            <span>Standard bei neuen Mails</span>
          </label>
          <label className="sig-switch">
            <input type="checkbox" checked={form.signature_reply} onChange={e => onReply(e.target.checked)} />
            <span>Standard bei Antworten</span>
          </label>
        </div>
      )}

      <div className="tabs2" style={{ flexWrap: 'wrap' }}>
        {list.map(v => (
          <button key={v.slot} className={cur?.slot === v.slot ? 'active' : ''} onClick={() => setActive(v.slot)}>
            {v.slot}. {v.name}
            {def === v.slot && <span className="tab-dot" aria-label="Standard" title="Standard" />}
          </button>
        ))}
        {list.length < MAX_VARIANTS && (
          <button onClick={() => add(starters[0] && list.length === 0 ? starters[0] : undefined)}>
            <Icon name="plus" size={13} /> Variante
          </button>
        )}
      </div>

      {!cur ? (
        <div className="empty" style={{ padding: 22 }}>
          <Icon name="edit" size={22} />Noch keine {what} – Mails gehen ohne raus.
        </div>
      ) : (
        <div className="sig-layout">
          <div className="sig-edit">
            <div className="acct-2col">
              <Field label="Name der Variante">
                <input value={cur.name} onChange={e => patch({ name: e.target.value })} />
              </Field>
              <Field label="Baustein einsetzen" hint="Ersetzt HTML (und Text, falls vorhanden)">
                <select value="" onChange={e => useBlock(e.target.value)} style={{ width: '100%' }}>
                  <option value="">— auswählen —</option>
                  {starters.length > 0 && <optgroup label="Startpunkte">
                    {starters.map(b => <option key={b.key} value={'starter:' + b.key}>{b.name}</option>)}
                  </optgroup>}
                  {templates.length > 0 && <optgroup label={kind === 'header' ? 'Header-Vorlagen' : 'Fußzeilen-Vorlagen'}>
                    {templates.map(t => <option key={t.id} value={'tpl:' + t.id}>{t.name}</option>)}
                  </optgroup>}
                </select>
              </Field>
            </div>
            <div className="toolbar" style={{ margin: '6px 0' }}>
              <span className="grow">
                {def === cur.slot
                  ? <span className="badge sent">Standard für dieses Postfach</span>
                  : <button className="btn ghost sm" onClick={() => onDefault(cur.slot)}><Icon name="sparkle" size={13} /> Als Standard</button>}
              </span>
              {kind === 'header' && def === cur.slot && (
                <button className="btn ghost sm" onClick={() => onDefault(null)}>Kein Standard-Header</button>
              )}
              <button className="btn danger sm" onClick={() => remove(cur)}><Icon name="trash" size={13} /> Löschen</button>
            </div>
            <div className="sig-chips">
              {SENDER_PLACEHOLDERS.map(p => (
                <button key={p.key} type="button" className="chip" title={`{{${p.key}}} einfügen`}
                  onClick={() => editorRef.current?.insert(`{{${p.key}}}`)}>
                  {p.label}
                </button>
              ))}
            </div>
            <Suspense fallback={<div className="skel" style={{ height: 220 }} />}>
              <HtmlEditor key={kind + cur.slot} ref={editorRef} value={cur.html} onChange={v => patch({ html: v })} rows={9}
                placeholder={kind === 'header' ? 'Firmenname, Logo …' : 'Viele Grüße …'} />
            </Suspense>
            <label style={{ marginTop: 10 }}>Klartext-Fassung</label>
            <textarea rows={5} value={cur.text} spellCheck={false}
              placeholder="Leer = automatisch aus dem HTML. Für den Nur-Text-Teil der Mail."
              onChange={e => patch({ text: e.target.value })} />
            <div className="muted small" style={{ marginTop: 6 }}>
              Leere Felder ausblenden: <code>{'{{#from_telefon}}Tel. {{from_telefon}}{{/from_telefon}}'}</code> erscheint
              nur mit Telefonnummer; <code>{'{{^from_firma}}…{{/from_firma}}'}</code> nur ohne Firma.
            </div>
          </div>

          <div className="sig-preview">
            <div className="toolbar" style={{ marginBottom: 8 }}>
              <strong className="grow small">Vorschau</strong>
              <div className="tabs2" style={{ margin: 0 }}>
                <button className={view === 'mail' ? 'active' : ''} onClick={() => setView('mail')}>Mail</button>
                <button className={view === 'text' ? 'active' : ''} onClick={() => setView('text')}>Text</button>
              </div>
              {view === 'mail' && (
                <div className="tabs2" style={{ margin: 0 }}>
                  <button className={device === 'desktop' ? 'active' : ''} title="Desktop-Breite" onClick={() => setDevice('desktop')}>
                    <Icon name="monitor" size={13} />
                  </button>
                  <button className={device === 'mobile' ? 'active' : ''} title="Mobil-Breite (375 px)" onClick={() => setDevice('mobile')}>
                    <Icon name="smartphone" size={13} />
                  </button>
                </div>
              )}
            </div>
            {!hasContent(cur.html) && !cur.text.trim() ? (
              <div className="empty" style={{ padding: 22 }}>
                <Icon name="edit" size={22} />Leer – einen Baustein einsetzen oder schreiben.
              </div>
            ) : view === 'mail' ? (
              <div className={'preview-frame ' + device}>
                <iframe className="preview sig-frame" title={`${what}-Vorschau`} sandbox=""
                  srcDoc={preview ? wrapPreviewHtml(preview.mail_html) : ''} />
              </div>
            ) : (
              <>
                <pre className="sig-text">{preview?.text ?? ''}</pre>
                {preview?.text_source && <div className="muted small">Klartext: {preview.text_source}</div>}
              </>
            )}
            {preview && preview.unresolved.length > 0 && (
              <div className="acct-probe err" style={{ marginTop: 8 }}>
                <Icon name="alert" size={13} />
                <span className="grow">
                  Offen in der Vorschau: {preview.unresolved.map(k => `{{${k}}}`).join(', ')} – kommt aus Marke,
                  Entwurf oder Empfänger. Eigene Daten gehören in <code>{'{{from_…}}'}</code>.
                </span>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ Bausteine */

function Field({ label, hint, error, children }: {
  label: string; hint?: string; error?: string; children: React.ReactNode;
}) {
  return (
    <div className={'acct-field' + (error ? ' has-error' : '')}>
      <label>{label}</label>
      {children}
      {error ? <div className="acct-error"><Icon name="alert" size={12} /> {error}</div>
        : hint ? <div className="muted small">{hint}</div> : null}
    </div>
  );
}

/** Fähigkeits-Plakette in der Liste; färbt sich nach dem letzten Prüfergebnis. */
function Cap({ label, on, probe }: { label: string; on: boolean; probe?: Probe }) {
  const state = !on ? 'off' : probe?.state === 'ok' ? 'ok' : probe?.state === 'err' ? 'err' : 'on';
  const title = !on ? `${label} nicht konfiguriert`
    : state === 'ok' ? `${label}: Verbindung geprüft`
      : state === 'err' ? `${label}: ${probe?.message}` : `${label} konfiguriert`;
  return <span className={'acct-cap ' + state} title={title}>{label}</span>;
}

/** Prüfergebnis bleibt sichtbar – ein Toast ist weg, bevor man den Fehler liest. */
function ProbeResults({ smtp, imap }: { smtp?: Probe; imap?: Probe }) {
  const rows = [
    { key: 'SMTP', p: smtp },
    { key: 'IMAP', p: imap },
  ].filter(r => r.p && r.p.state !== 'busy');
  if (!rows.length) return null;
  return (
    <div className="acct-probes">
      {rows.map(({ key, p }) => (
        <div key={key} className={'acct-probe ' + p!.state}>
          <Icon name={p!.state === 'ok' ? 'check' : 'alert'} size={13} />
          <span className="grow">
            <strong>{key}</strong> {p!.state === 'ok' ? 'Verbindung und Anmeldung in Ordnung' : p!.message}
          </span>
        </div>
      ))}
    </div>
  );
}
