import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { toast } from '../lib/toast';
import { confirmDialog, promptDialog } from '../components/Dialog';
import { Icon } from '../components/Icon';
import { Menu } from '../components/Menu';
import { getSettings, setDefaultAccount } from '../lib/settings';
import type { Account, Brand, SenderMeta, Template, Variant } from '../lib/types';
import { brandSwatch } from '../lib/brandPalette';
import { ROUTES } from '../lib/routes';
import { Link } from 'react-router-dom';
import type { HtmlEditorHandle } from '../components/HtmlEditor';
import { wrapPreviewHtml } from '../lib/emailShell';
import { SENDER_PLACEHOLDERS, nextFreeSlot, MAX_VARIANTS, POSITION_LABEL, detectPosition, brandProfile, type Position } from '../lib/sender';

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
  brand_id: number | null;
}

const EMPTY: Form = {
  name: '', host: '', port: 587, secure: false, username: '', password: '',
  from_name: '', from_email: '', reply_to: '',
  carddav_url: '', carddav_username: '', carddav_password: '',
  imap_host: '', imap_port: 993, imap_secure: true, imap_username: '', imap_password: '',
  profile: {}, signatures: [], signature_default: null, headers: [], header_default: null,
  signature_new: true, signature_reply: true, brand_id: null,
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
  brand_id: a.brand_id ?? null,
});

type Section = 'sender' | 'identity' | 'inbox' | 'contacts';
type Probe = { state: 'busy' | 'ok' | 'err'; message?: string; at?: number };
type Selection = number | 'new' | null;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const initial = (s: string) => (s.trim().charAt(0) || '?').toUpperCase();

export function Accounts() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [meta, setMeta] = useState<SenderMeta | null>(null);
  const [brands, setBrands] = useState<Brand[]>([]);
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
    api<Brand[]>('/brands').then(setBrands).catch(() => {});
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

  /** Vom Editor nur umformatiert: Formular und Ausgangsstand gleich setzen (sonst „ungespeichert" ohne Änderung). */
  const normalize = (kind: 'signatures' | 'headers', slot: number, html: string) => {
    const fix = (f: Form) => ({ ...f, [kind]: f[kind].map(v => (v.slot === slot ? { ...v, html } : v)) });
    setForm(fix); setBaseline(fix);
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
      brand_id: form.brand_id,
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
    { key: 'sender', label: 'Postfach & Server', icon: 'mail' },
    { key: 'identity', label: 'Absender & Signatur', icon: 'edit', on: form.signature_default != null || Object.values(form.profile).some(v => v.trim()) },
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
        <div className={'acct-grid' + (section === 'identity' ? ' wide' : '')}>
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
                    <SenderSummary a={a} brands={brands} />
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

                {section === 'identity' && (
                  <IdentitySection
                    key={isNew ? 'new' : String(current?.id)}
                    accountId={isNew ? 0 : current?.id ?? 0} form={form} meta={meta} templates={templates} set={set} brands={brands}
                    normalize={normalize}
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

/* ------------------------------------------------- Absender & Signatur */

/** Angaben, deren Fehlen man in der Übersicht sehen soll (Name/E-Mail haben Rückfallwerte). */
const KEY_FIELDS: { key: string; label: string }[] = [
  { key: 'firma', label: 'Firma' }, { key: 'telefon', label: 'Telefon' }, { key: 'adresse', label: 'Anschrift' },
  { key: 'website', label: 'Website' }, { key: 'impressum_url', label: 'Impressum' }, { key: 'datenschutz_url', label: 'Datenschutz' },
];
const missingFields = (profile: Record<string, string> | null | undefined) =>
  KEY_FIELDS.filter(f => !(profile?.[f.key] ?? '').trim()).map(f => f.label);

/** Übersicht in der Kontenliste: was ist für Absender, Signatur und Header eingerichtet? */
function SenderSummary({ a, brands }: { a: Account; brands: Brand[] }) {
  const brand = (a.brand_id ? brands.find(b => b.id === a.brand_id) : undefined) ?? brands.find(b => b.is_default) ?? null;
  // Firmendaten der Marke springen für leere eigene Angaben ein – fehlt also nur, was beide nicht haben.
  const missing = missingFields({ ...brandProfile(brand?.vars), ...(a.profile ?? {}) });
  const sig = (a.signatures ?? []).find(v => v.slot === a.signature_default);
  const hdr = (a.headers ?? []).find(v => v.slot === a.header_default);
  return (
    <dl className="acct-summary">
      <div className={missing.length ? 'warn' : 'ok'}>
        <dt>Angaben</dt>
        <dd>{!missing.length ? 'vollständig' : missing.length === KEY_FIELDS.length ? 'noch keine' : 'fehlt: ' + missing.join(', ')}</dd>
      </div>
      <div className={sig ? 'ok' : 'off'}>
        <dt>Signatur</dt>
        <dd>{sig ? sig.name : 'keine'}</dd>
      </div>
      <div className={hdr ? 'ok' : 'off'}>
        <dt>Header</dt>
        <dd>{hdr ? hdr.name : 'keiner'}</dd>
      </div>
      <div className={brand ? 'has-brand' : 'off'}>
        <dt>Marke</dt>
        <dd>
          {brand && <span className="brand-dot" style={{ background: brandSwatch(brand) }} />}
          {brand ? brand.name + (a.brand_id ? '' : ' (Standard)') : 'keine'}
        </dd>
      </div>
    </dl>
  );
}

interface SenderPreview { html: string; text: string; unresolved: string[] }
type Starter = { key: string; name: string; html: string; text: string };

/**
 * Alles, was der Empfänger vom Absender sieht, an EINER Stelle und von oben
 * nach unten: 1. eigene Angaben, 2. Signatur, 3. Header – daneben eine
 * Beispiel-Mail, die beim Tippen mitläuft (gerendert vom Server über
 * denselben Weg wie ein echter Entwurf, inkl. Nur-Text-Teil).
 */
function IdentitySection({ accountId, form, meta, templates, set, normalize, brands }: {
  accountId: number; form: Form; meta: SenderMeta | null; templates: Template[]; brands: Brand[];
  set: <K extends keyof Form>(k: K, v: Form[K]) => void;
  /** Vom Editor nur umformatiertes HTML (keine Änderung des Nutzers) – Formular UND Ausgangsstand setzen. */
  normalize: (kind: 'signatures' | 'headers', slot: number, html: string) => void;
}) {
  const [sigSlot, setSigSlot] = useState<number | null>(form.signature_default ?? form.signatures[0]?.slot ?? null);
  const [hdrSlot, setHdrSlot] = useState<number | null>(form.header_default ?? form.headers[0]?.slot ?? null);
  const [reply, setReply] = useState(false);
  const [view, setView] = useState<'mail' | 'text'>('mail');
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [preview, setPreview] = useState<SenderPreview | null>(null);

  const defaultBrand = brands.find(b => b.is_default) ?? null;
  const chosenBrand = (form.brand_id ? brands.find(b => b.id === form.brand_id) : undefined) ?? defaultBrand;
  const sig = form.signatures.find(v => v.slot === sigSlot) ?? form.signatures[0] ?? null;
  const hdr = form.headers.find(v => v.slot === hdrSlot) ?? form.headers[0] ?? null;

  useEffect(() => {
    const t = setTimeout(() => {
      api<SenderPreview>(`/accounts/${accountId}/sender/preview`, {
        method: 'POST',
        body: {
          account: { name: form.name, from_name: form.from_name, from_email: form.from_email, reply_to: form.reply_to, profile: form.profile, brand_id: form.brand_id },
          header: hdr ? { html: hdr.html, text: hdr.text } : null,
          signature: sig ? { html: sig.html, text: sig.text, position: sig.position ?? detectPosition(sig.html) } : null,
          reply,
        },
      }).then(setPreview).catch(() => {});
    }, 250);
    return () => clearTimeout(t);
  }, [accountId, reply, sig?.html, sig?.text, sig?.position, hdr?.html, hdr?.text, form.name, form.from_name, form.from_email, form.reply_to, form.profile, form.brand_id]); // eslint-disable-line react-hooks/exhaustive-deps

  const sigIsDefault = !!sig && form.signature_default === sig.slot;
  const hdrIsDefault = !!hdr && form.header_default === hdr.slot;
  const sigAuto = reply ? form.signature_reply : form.signature_new;
  const caption = [
    !hdr ? 'ohne Header'
      : reply ? 'Antwort: ohne Header (im Entwurf wählbar)'
        : `Header „${hdr.name}“${hdrIsDefault ? '' : ' – nicht Standard, nur wenn im Entwurf gewählt'}`,
    !sig ? 'ohne Signatur'
      : `Signatur „${sig.name}“${!sigIsDefault ? ' – nicht Standard, nur wenn im Entwurf gewählt' : !sigAuto ? (reply ? ' – bei Antworten ausgeschaltet' : ' – bei neuen Mails ausgeschaltet') : ''}`,
  ].join(' · ');

  return (
    <div className="identity-layout">
      <div className="identity-steps">
        <section className="identity-step">
          <h3><span className="step-dot">1</span> Deine Angaben</h3>
          <p className="muted small">
            Name, Telefon, Anschrift usw. dieses Postfachs. Signatur und Header setzen sie automatisch ein.
            Leere Felder tauchen in der Mail nicht auf – auch nicht ihre Beschriftung.
          </p>
          <div className="brand-pick">
            <Field label="Marke (Farben & Logo)">
              <select value={form.brand_id ?? ''} onChange={e => set('brand_id', e.target.value ? Number(e.target.value) : null)}>
                <option value="">{'Standardmarke' + (defaultBrand ? ` – ${defaultBrand.name}` : ' – keine')}</option>
                {brands.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </Field>
            <div className="muted small">
              {chosenBrand && <span className="brand-dot" style={{ background: brandSwatch(chosenBrand), display: 'inline-block', marginRight: 5 }} />}
              Header und Signatur nehmen Farben und Logo dieser Marke. Firma, Website usw. aus der Marke springen ein,
              wenn du sie unten leer lässt. <Link to={ROUTES.manage.brands}>Marken bearbeiten</Link>
            </div>
          </div>
          <ProfileForm form={form} meta={meta} onProfile={v => set('profile', v)} brandFallback={brandProfile(chosenBrand?.vars)} />
        </section>

        <section className="identity-step">
          <h3><span className="step-dot">2</span> Signatur</h3>
          <p className="muted small">
            Steht unter jeder Mail dieses Postfachs. Du kannst bis zu {MAX_VARIANTS} Signaturen anlegen (z. B. „Kurz“ und
            „Ausführlich“); die Standard-Signatur kommt automatisch, im Entwurf kannst du eine andere wählen.
          </p>
          <div className="sig-switches">
            <span className="muted small">Automatisch einfügen bei</span>
            <label className="sig-switch">
              <input type="checkbox" checked={form.signature_new} onChange={e => set('signature_new', e.target.checked)} />
              <span>neuen Mails</span>
            </label>
            <label className="sig-switch">
              <input type="checkbox" checked={form.signature_reply} onChange={e => set('signature_reply', e.target.checked)} />
              <span>Antworten</span>
            </label>
          </div>
          <VariantEditor
            kind="signature" list={form.signatures} def={form.signature_default} active={sig?.slot ?? null}
            onActive={setSigSlot} onList={v => set('signatures', v)} onDefault={v => set('signature_default', v)}
            onNormalize={(slot, html) => normalize('signatures', slot, html)}
            starters={meta?.signature_starters ?? []} templates={templates.filter(t => t.kind === 'footer')}
          />
        </section>

        <section className="identity-step">
          <h3><span className="step-dot">3</span> Header <span className="muted small">(optional)</span></h3>
          <p className="muted small">
            Steht oben über neuen Mails, z. B. Firmenname oder Logo, in voller Breite. Antworten bekommen keinen Header,
            außer du wählst ihn im Entwurf.
          </p>
          <VariantEditor
            kind="header" list={form.headers} def={form.header_default} active={hdr?.slot ?? null}
            onActive={setHdrSlot} onList={v => set('headers', v)} onDefault={v => set('header_default', v)}
            onNormalize={(slot, html) => normalize('headers', slot, html)}
            starters={meta?.header_starters ?? []} templates={templates.filter(t => t.kind === 'header')}
          />
        </section>
      </div>

      <aside className="identity-preview">
        <div className="toolbar" style={{ marginBottom: 8 }}>
          <strong className="grow">So sieht es beim Empfänger aus</strong>
        </div>
        <div className="toolbar" style={{ marginBottom: 8, gap: 6 }}>
          <div className="tabs2" style={{ margin: 0 }}>
            <button className={!reply ? 'active' : ''} onClick={() => setReply(false)}>Neue Mail</button>
            <button className={reply ? 'active' : ''} onClick={() => setReply(true)}>Antwort</button>
          </div>
          <div className="tabs2" style={{ margin: 0 }}>
            <button className={view === 'mail' ? 'active' : ''} onClick={() => setView('mail')}>HTML</button>
            <button className={view === 'text' ? 'active' : ''} onClick={() => setView('text')}>Nur Text</button>
          </div>
          {view === 'mail' && (
            <div className="tabs2" style={{ margin: 0 }}>
              <button className={device === 'desktop' ? 'active' : ''} title="Desktop-Breite" onClick={() => setDevice('desktop')}>
                <Icon name="monitor" size={13} />
              </button>
              <button className={device === 'mobile' ? 'active' : ''} title="Handy-Breite (375 px)" onClick={() => setDevice('mobile')}>
                <Icon name="smartphone" size={13} />
              </button>
            </div>
          )}
        </div>
        <div className="muted small" style={{ marginBottom: 8 }}>{caption}</div>
        {view === 'mail' ? (
          <div className={'preview-frame ' + device}>
            {/* allow-same-origin ohne allow-scripts: eigenes HTML, Skripte bleiben aus –
                aber Bilder unter /api (Marken-Logo) bekommen das Login-Cookie (SameSite=Lax). */}
            <iframe className="preview identity-frame" title="Beispiel-Mail" sandbox="allow-same-origin"
              srcDoc={preview ? wrapPreviewHtml(preview.html) : ''} />
          </div>
        ) : (
          <pre className="sig-text identity-text">{preview?.text ?? ''}</pre>
        )}
        {preview && preview.unresolved.filter(k => !k.startsWith('brand_')).length > 0 && (
          <div className="acct-probe err" style={{ marginTop: 8 }}>
            <Icon name="alert" size={13} />
            <span className="grow">
              Nicht ausgefüllt: {preview.unresolved.filter(k => !k.startsWith('brand_')).map(k => `{{${k}}}`).join(', ')}.
              Eigene Angaben bitte über „Eigene Angabe einfügen“ setzen.
            </span>
          </div>
        )}
      </aside>
    </div>
  );
}

/** Formular der eigenen Angaben (Profil des Postfachs). */
function ProfileForm({ form, meta, onProfile, brandFallback }: {
  form: Form; meta: SenderMeta | null; onProfile: (v: Record<string, string>) => void;
  /** Werte der Marke, die für leere Felder einspringen – als Platzhalter gezeigt. */
  brandFallback: Record<string, string>;
}) {
  const fields = meta?.fields ?? [];
  const known = new Set(fields.map(f => f.key));
  const extra = Object.keys(form.profile).filter(k => !known.has(k)).sort();
  const setField = (k: string, v: string) => onProfile({ ...form.profile, [k]: v });
  const removeField = (k: string) => { const next = { ...form.profile }; delete next[k]; onProfile(next); };

  async function addField() {
    const label = await promptDialog({
      title: 'Weitere Angabe',
      message: 'Zum Beispiel „USt-IdNr.“ oder „Handelsregister“. Danach steht sie unter „Eigene Angabe einfügen“ bereit.',
      label: 'Bezeichnung', placeholder: 'USt-IdNr.', confirmLabel: 'Hinzufügen',
    });
    const clean = (label || '').trim().toLowerCase()
      .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
      .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!clean || !/^[a-z]/.test(clean)) return;
    setField(clean, form.profile[clean] ?? '');
  }

  const placeholderFor = (k: string) =>
    k === 'name' ? (form.from_name || form.name || 'Max Muster')
      : k === 'email' ? (form.from_email || 'info@example.com')
        : brandFallback[k] ? `${brandFallback[k]} (aus der Marke)` : '';

  return (
    <>
      <div className="acct-2col">
        {fields.map(f => (
          <Field key={f.key} label={f.label} hint={f.hint}>
            {f.multiline
              ? <textarea rows={2} value={form.profile[f.key] ?? ''} placeholder={placeholderFor(f.key)}
                  onChange={e => setField(f.key, e.target.value)} />
              : <input value={form.profile[f.key] ?? ''} placeholder={placeholderFor(f.key)}
                  onChange={e => setField(f.key, e.target.value)} />}
          </Field>
        ))}
        {extra.map(k => (
          <Field key={k} label={k.replace(/_/g, ' ')}>
            <div className="inline" style={{ gap: 6, flexWrap: 'nowrap' }}>
              <input className="grow" value={form.profile[k] ?? ''} onChange={e => setField(k, e.target.value)} />
              <button className="btn ghost sm icon-only" title="Angabe entfernen" onClick={() => removeField(k)}>
                <Icon name="x" size={12} />
              </button>
            </div>
          </Field>
        ))}
      </div>
      <button className="btn ghost sm" style={{ marginTop: 10 }} onClick={addField}>
        <Icon name="plus" size={13} /> Weitere Angabe
      </button>
    </>
  );
}

/**
 * Bis zu drei Signaturen bzw. Header eines Postfachs: Reiter je Fassung, darunter
 * Name, (bei Signaturen) Position, Standard-Schalter, Editor. Die Nur-Text-Fassung
 * ist eingeklappt – ohne sie wird der Text aus dem HTML erzeugt.
 */
function VariantEditor({ kind, list, def, active, onActive, onList, onDefault, onNormalize, starters, templates }: {
  kind: 'signature' | 'header'; list: Variant[]; def: number | null; active: number | null;
  onActive: (slot: number | null) => void; onList: (v: Variant[]) => void; onDefault: (v: number | null) => void;
  onNormalize: (slot: number, html: string) => void;
  starters: Starter[]; templates: Template[];
}) {
  const editorRef = useRef<HtmlEditorHandle>(null);
  const cur = list.find(v => v.slot === active) ?? null;
  const what = kind === 'header' ? 'Header' : 'Signatur';
  // Editoren eingeklappt: die Beispiel-Mail rechts zeigt das Ergebnis, der
  // Editor ist nur zum Feinschliff da (gestaltete Bausteine sehen darin roh aus).
  const [showHtml, setShowHtml] = useState(false);
  const [showText, setShowText] = useState(false);
  // TinyMCE meldet beim Start das umformatierte HTML – das ist keine Änderung.
  const openedAt = useRef(0);
  useEffect(() => { openedAt.current = Date.now(); }, [showHtml, cur?.slot]);
  const onHtml = (html: string) => {
    if (!cur) return;
    if (Date.now() - openedAt.current < 900) onNormalize(cur.slot, html);
    else patch({ html });
  };

  const patch = (p: Partial<Variant>) => cur && onList(list.map(v => (v.slot === cur.slot ? { ...v, ...p } : v)));

  function add() {
    const slot = nextFreeSlot(list);
    if (!slot) return toast(`Höchstens ${MAX_VARIANTS}`, 'err');
    const from = list.length === 0 ? starters[0] : undefined;
    const v: Variant = {
      slot, name: from?.name || (kind === 'header' ? `Header ${slot}` : `Signatur ${slot}`),
      html: from?.html || '', text: from?.text || '',
      ...(kind === 'signature' ? { position: detectPosition(from?.html) } : {}),
    };
    onList([...list, v].sort((a, b) => a.slot - b.slot));
    // Die erste wird Standard – sonst erscheint sie in keinem Entwurf.
    if (def == null && list.length === 0) onDefault(slot);
    onActive(slot);
  }

  async function remove(v: Variant) {
    const ok = await confirmDialog({
      title: `„${v.name}“ löschen?`,
      message: `Entwürfe, die genau diese ${what} gewählt haben, bekommen dann den Standard.`, danger: true,
    });
    if (!ok) return;
    const next = list.filter(x => x.slot !== v.slot);
    onList(next);
    if (def === v.slot) onDefault(next[0]?.slot ?? null);
    onActive(next[0]?.slot ?? null);
  }

  function useBlock(value: string) {
    if (!cur || !value) return;
    const [src, id] = value.split(':');
    const b = src === 'starter' ? starters.find(x => x.key === id) : templates.find(t => String(t.id) === id);
    if (!b) return;
    patch({
      html: b.html, text: 'text' in b ? b.text : '',
      ...(kind === 'signature' ? { position: detectPosition(b.html) } : {}),
    });
  }

  return (
    <>
      <div className="tabs2" style={{ flexWrap: 'wrap' }}>
        {list.map(v => (
          <button key={v.slot} className={cur?.slot === v.slot ? 'active' : ''} onClick={() => onActive(v.slot)}>
            {v.name}
            {def === v.slot && <span className="badge sent variant-badge">Standard</span>}
          </button>
        ))}
        {list.length < MAX_VARIANTS && (
          <button onClick={add}><Icon name="plus" size={13} /> {list.length ? `Weitere ${what}` : `${what} anlegen`}</button>
        )}
      </div>

      {!cur ? (
        <div className="muted small identity-empty">
          {kind === 'header' ? 'Kein Header – neue Mails beginnen direkt mit dem Text.' : 'Keine Signatur – Mails enden mit deinem Text.'}
        </div>
      ) : (
        <div className="variant-edit">
          <div className="acct-2col">
            <Field label="Name" hint="Nur für dich – zum Auswählen im Entwurf">
              <input value={cur.name} onChange={e => patch({ name: e.target.value })} />
            </Field>
            <Field label="Aus Vorlage übernehmen" hint="Ersetzt den Inhalt unten">
              <select value="" onChange={e => useBlock(e.target.value)}>
                <option value="">— Vorlage wählen —</option>
                {starters.length > 0 && <optgroup label="Einfach">
                  {starters.map(b => <option key={b.key} value={'starter:' + b.key}>{b.name}</option>)}
                </optgroup>}
                {templates.length > 0 && <optgroup label={kind === 'header' ? 'Gestaltete Header' : 'Gestaltete Fußzeilen'}>
                  {templates.map(t => <option key={t.id} value={'tpl:' + t.id}>{t.name.replace(/^(Footer|Header)\s*·\s*/i, '')}</option>)}
                </optgroup>}
              </select>
            </Field>
          </div>

          {kind === 'signature' && (
            <Field label="Position in der Mail">
              <div className="tabs2" style={{ marginBottom: 0 }}>
                {(['inline', 'footer'] as Position[]).map(p => (
                  <button key={p} className={(cur.position ?? detectPosition(cur.html)) === p ? 'active' : ''} onClick={() => patch({ position: p })}>
                    {POSITION_LABEL[p]}
                  </button>
                ))}
              </div>
              <div className="muted small" style={{ marginTop: 4 }}>
                {(cur.position ?? detectPosition(cur.html)) === 'footer'
                  ? 'Ganz unten über die volle Breite – für gestaltete Fußzeilen mit Hintergrund. Bei Antworten unter dem Zitat.'
                  : 'Direkt unter deinem Text wie in jedem Mailprogramm – bei Antworten über dem Zitat.'}
              </div>
            </Field>
          )}

          <div className="variant-actions">
            <label className="sig-switch">
              <input type="checkbox" checked={def === cur.slot} onChange={e => onDefault(e.target.checked ? cur.slot : null)} />
              <span>{kind === 'header' ? 'Standard-Header für neue Mails' : 'Standard-Signatur'}</span>
            </label>
            <span className="grow muted small">
              {def === cur.slot ? 'Kommt automatisch.' : def == null
                ? (kind === 'header' ? 'Kein Standard: neue Mails haben keinen Header.' : 'Kein Standard: Mails haben keine Signatur.')
                : 'Nur, wenn du sie im Entwurf auswählst.'}
            </span>
            <button className="btn ghost sm" onClick={() => remove(cur)}><Icon name="trash" size={13} /> Löschen</button>
          </div>

          <div className="variant-toggles">
            <button className="btn ghost sm" onClick={() => setShowHtml(s => !s)} aria-expanded={showHtml}>
              <Icon name={showHtml ? 'chevronDown' : 'chevronRight'} size={13} /> Gestaltung bearbeiten (HTML)
            </button>
          </div>
          {showHtml && (
            <>
              <div className="sig-chips">
                <span className="muted small">Eigene Angabe einfügen:</span>
                {SENDER_PLACEHOLDERS.map(p => (
                  <button key={p.key} type="button" className="chip" title={`Fügt ${p.snippet} ein – bleibt leer, wenn die Angabe fehlt`}
                    onClick={() => editorRef.current?.insert(p.snippet)}>
                    {p.label}
                  </button>
                ))}
              </div>
              <Suspense fallback={<div className="skel" style={{ height: 200 }} />}>
                <HtmlEditor key={kind + cur.slot} ref={editorRef} value={cur.html} onChange={onHtml} rows={8}
                  placeholder={kind === 'header' ? 'Firmenname, Logo …' : 'Viele Grüße …'} />
              </Suspense>
              <div className="muted small" style={{ marginTop: 4 }}>
                Ausdrücke in doppelten geschweiften Klammern sind deine Angaben – sie werden beim Versand ersetzt.
              </div>
            </>
          )}

          <button className="btn ghost sm" style={{ marginTop: 4 }} onClick={() => setShowText(s => !s)} aria-expanded={showText}>
            <Icon name={showText ? 'chevronDown' : 'chevronRight'} size={13} />
            Nur-Text-Fassung bearbeiten {cur.text.trim() ? '(eigene)' : '(sonst automatisch)'}
          </button>
          {showText && (
            <>
              <textarea rows={5} value={cur.text} spellCheck={false} style={{ marginTop: 6 }}
                placeholder="Leer lassen = wird automatisch aus dem HTML erzeugt."
                onChange={e => patch({ text: e.target.value })} />
              <div className="muted small" style={{ marginTop: 4 }}>
                Für Mailprogramme, die kein HTML anzeigen. Rechts unter „Nur Text“ siehst du das Ergebnis.
              </div>
            </>
          )}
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
