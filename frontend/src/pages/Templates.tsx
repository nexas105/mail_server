import { useEffect, useMemo, useRef, useState, lazy, Suspense } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { toast } from '../lib/toast';
import { personalize } from '../lib/personalize';
import { fillSender, brandProfile, SENDER_PLACEHOLDERS, RECIPIENT_PLACEHOLDERS, detectPosition, nextFreeSlot, MAX_VARIANTS, POSITION_LABEL } from '../lib/sender';
import { composeMail } from '../lib/signature';
import { wrapPreviewHtml } from '../lib/emailShell';
import { confirmDialog } from '../components/Dialog';
import { resolveDefaultAccountId } from '../lib/settings';
import { Icon } from '../components/Icon';
import { useAssets, AssetGrid, AssetDropzone, assetUrl } from '../components/AssetPicker';
import type { HtmlEditorHandle } from '../components/HtmlEditor';
const HtmlEditor = lazy(() => import('../components/HtmlEditor').then(m => ({ default: m.HtmlEditor })));
import { previewVars, brandPreviewVars } from '../lib/previewVars';
import type { Template, TemplateKind, Account, CustomField, Brand, SenderMeta, Variant } from '../lib/types';
import { ROUTES } from '../lib/routes';

/**
 * Vorlagen in zwei klar getrennten Bereichen:
 *   Mail-Vorlagen   Inhalt für Entwürfe (ganze Mail mit Betreff oder Textbaustein)
 *   Signatur & Header  gestaltete Bausteine, die man in ein Postfach übernimmt –
 *                      danach leben sie dort (Konten → Absender & Signatur).
 * Technische Einzelheiten (eigene Variablen, Start-Vorlagen) stehen unter
 * „Erweitert". Den alten „Zusammenbauen"-Weg (Header + Body + Footer als
 * Vorlagen am Entwurf) gibt es nicht mehr: Header und Signatur kommen vom
 * Postfach, sonst stünden Absenderdaten doppelt in der Mail.
 */

type Area = 'mail' | 'blocks';
const KIND_LABEL: Record<TemplateKind, string> = {
  full: 'Ganze Mail', body: 'Textbaustein', header: 'Header', footer: 'Signatur / Fußzeile',
};
const AREA_KINDS: Record<Area, TemplateKind[]> = { mail: ['full', 'body'], blocks: ['footer', 'header'] };
const emptyForm = (kind: TemplateKind) => ({
  id: 0, name: '', subject: '', kind,
  html: kind === 'full' || kind === 'body' ? '<p>Hallo {{name}},</p>\n<p>…</p>' : '',
});

/** Ein Baustein in der Galerie: gespeicherte Vorlage oder eingebauter Startpunkt. */
interface Block { key: string; name: string; kind: 'signature' | 'header'; html: string; text: string; template?: Template }
const shortName = (n: string) => n.replace(/^(Footer|Header)\s*·\s*/i, '');

export function Templates() {
  const [area, setArea] = useState<Area>('mail');
  const [templates, setTemplates] = useState<Template[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [meta, setMeta] = useState<SenderMeta | null>(null);
  const [fields, setFields] = useState<CustomField[]>([]);
  const [brands, setBrands] = useState<Brand[]>([]);
  // '' = Marke des gewählten Postfachs (wie beim Versand), 0 = ohne Marke, n = diese Marke.
  const [brandId, setBrandId] = useState<number | ''>('');
  const [senderId, setSenderId] = useState<number | ''>('');
  const [form, setForm] = useState(emptyForm('full'));
  const [editorOpen, setEditorOpen] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [applying, setApplying] = useState<Block | null>(null);
  const editorRef = useRef<HtmlEditorHandle>(null);
  const editorCardRef = useRef<HTMLDivElement>(null);
  const nav = useNavigate();

  const load = () => api<Template[]>('/templates').then(setTemplates);
  const loadFields = () => api<CustomField[]>('/custom-fields').then(setFields);
  const loadAccounts = () => api<Account[]>('/accounts').then(list => {
    setAccounts(list);
    setSenderId(prev => prev || list[0]?.id || '');
    return list;
  });
  useEffect(() => {
    load(); loadFields(); loadAccounts();
    api<SenderMeta>('/sender/meta').then(setMeta).catch(() => {});
    api<Brand[]>('/brands').then(setBrands).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const rawSender = accounts.find(a => a.id === senderId) ?? null;
  const senderBrand = (rawSender?.brand_id ? brands.find(b => b.id === rawSender.brand_id) : undefined) ?? brands.find(b => b.is_default) ?? null;
  const selectedBrand = brandId === '' ? senderBrand : brandId === 0 ? null : brands.find(b => b.id === brandId) ?? null;
  const vars = previewVars(fields, brandPreviewVars(selectedBrand));
  const sender = rawSender ? { ...rawSender, brand_profile: brandProfile(selectedBrand?.vars) } : null;
  const render = (html: string) => wrapPreviewHtml(personalize(fillSender(html, sender), vars));

  const mailTemplates = useMemo(
    () => templates.filter(t => AREA_KINDS.mail.includes(t.kind)).sort((a, b) => a.name.localeCompare(b.name)),
    [templates]);
  const blocks: Block[] = useMemo(() => {
    const out: Block[] = [];
    for (const s of meta?.signature_starters ?? []) out.push({ key: 'st-sig-' + s.key, name: s.name, kind: 'signature', html: s.html, text: s.text });
    for (const t of templates.filter(x => x.kind === 'footer')) out.push({ key: 't' + t.id, name: shortName(t.name), kind: 'signature', html: t.html, text: '', template: t });
    for (const s of meta?.header_starters ?? []) out.push({ key: 'st-hdr-' + s.key, name: s.name, kind: 'header', html: s.html, text: s.text });
    for (const t of templates.filter(x => x.kind === 'header')) out.push({ key: 't' + t.id, name: shortName(t.name), kind: 'header', html: t.html, text: '', template: t });
    return out;
  }, [templates, meta]);

  const set = <K extends keyof ReturnType<typeof emptyForm>>(k: K, v: ReturnType<typeof emptyForm>[K]) => setForm(f => ({ ...f, [k]: v }));

  function openEditor(t?: Template, kind: TemplateKind = area === 'mail' ? 'full' : 'footer') {
    setForm(t ? { id: t.id, name: t.name, subject: t.subject, html: t.html, kind: t.kind } : emptyForm(kind));
    setEditorOpen(true);
    setTimeout(() => editorCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 30);
  }

  async function save() {
    if (!form.name.trim()) return toast('Bitte einen Namen eingeben', 'err');
    const body = { name: form.name, subject: form.kind === 'full' ? form.subject : '', html: form.html, kind: form.kind };
    try {
      if (form.id) await api('/templates/' + form.id, { method: 'PUT', body });
      else await api('/templates', { method: 'POST', body });
      toast('Vorlage gespeichert'); setEditorOpen(false); load();
    } catch (e) { toast((e as Error).message, 'err'); }
  }

  async function del(t: Template) {
    const ok = await confirmDialog({
      title: `Vorlage „${shortName(t.name)}“ löschen?`,
      message: 'Postfächer, die sie übernommen haben, behalten ihre Kopie.', danger: true,
    });
    if (!ok) return;
    await api('/templates/' + t.id, { method: 'DELETE' });
    if (form.id === t.id) setEditorOpen(false);
    load();
  }

  async function makeDraft(t: Template) {
    const d = await api<{ id: number }>('/drafts', {
      method: 'POST',
      body: { account_id: await resolveDefaultAccountId(accounts), subject: t.subject, html: t.html },
    });
    if (brandId !== '' && selectedBrand) await api(`/drafts/${d.id}/apply-brand/${selectedBrand.id}`, { method: 'POST', body: {} }).catch(() => {});
    toast('Entwurf erstellt – Header und Signatur kommen vom Postfach');
    nav(ROUTES.email.draft(d.id));
  }

  async function seed() {
    try { await api('/templates/seed', { method: 'POST', body: {} }); toast('Start-Vorlagen geladen'); load(); }
    catch (e) { toast((e as Error).message, 'err'); }
  }

  const isBlockKind = form.kind === 'header' || form.kind === 'footer';
  const chips = isBlockKind
    ? SENDER_PLACEHOLDERS
    : [...RECIPIENT_PLACEHOLDERS, ...fields.filter(f => !f.field_key.startsWith('brand_')).map(f => ({ key: f.field_key, label: f.label || f.field_key, snippet: `{{${f.field_key}}}` }))];
  const editorPreview = isBlockKind
    ? render(form.kind === 'header'
      ? composeMail({ header: form.html, body: SAMPLE_BODY })
      : composeMail({ body: SAMPLE_BODY, signature: { html: form.html, position: detectPosition(form.html) } }))
    : render(form.html);

  return (
    <div className="tpl-page">
      <div className="toolbar">
        <strong className="grow page-title">Vorlagen</strong>
        <label className="inline tpl-lookas" title="Vorschau mit den Angaben und der Marke eines Postfachs">
          <span className="muted small">Vorschau für</span>
          <select value={senderId} onChange={e => setSenderId(e.target.value ? Number(e.target.value) : '')}>
            {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <select value={brandId} onChange={e => setBrandId(e.target.value === '' ? '' : Number(e.target.value))} title="Marke für die Vorschau">
            <option value="">{'Marke des Postfachs' + (senderBrand ? ` – ${senderBrand.name}` : '')}</option>
            {brands.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            <option value="0">ohne Marke</option>
          </select>
        </label>
      </div>

      <div className="template-view-switch" role="tablist" aria-label="Vorlagenbereich">
        <button role="tab" aria-selected={area === 'mail'} className={area === 'mail' ? 'active' : ''}
          onClick={() => { setArea('mail'); setEditorOpen(false); setApplying(null); }}>
          <Icon name="mail" size={15} />
          <span><strong>Mail-Vorlagen</strong><small>Fertige Texte, aus denen du einen Entwurf startest</small></span>
        </button>
        <button role="tab" aria-selected={area === 'blocks'} className={area === 'blocks' ? 'active' : ''}
          onClick={() => { setArea('blocks'); setEditorOpen(false); }}>
          <Icon name="edit" size={15} />
          <span><strong>Signatur & Header</strong><small>Gestaltete Vorlagen zum Übernehmen in ein Postfach</small></span>
        </button>
      </div>

      {area === 'blocks' && (
        <p className="muted small tpl-intro">
          Wähle eine Vorlage und übernimm sie in ein Postfach. Dort kannst du sie anpassen – unter{' '}
          <Link to={ROUTES.manage.accounts}>Konten → Absender & Signatur</Link>. Deine Angaben (Name, Telefon …) setzt
          sie automatisch ein, Farben und Logo kommen von der Marke des Postfachs. Die Vorschau zeigt „{rawSender?.name ?? '–'}“.
        </p>
      )}

      {applying && (
        <ApplyPanel block={applying} accounts={accounts} onClose={() => setApplying(null)}
          onDone={async () => { setApplying(null); await loadAccounts(); }} />
      )}

      {editorOpen && (
        <div className="card" ref={editorCardRef}>
          <div className="toolbar" style={{ marginBottom: 8 }}>
            <h2 className="grow" style={{ margin: 0 }}>{form.id ? `„${shortName(form.name)}“ bearbeiten` : 'Neue Vorlage'}</h2>
            <button className="btn ghost sm" onClick={() => setEditorOpen(false)}><Icon name="x" size={13} /> Schließen</button>
          </div>
          <div className="tpl-editor">
            <div className="tpl-editor-main">
              <div className="acct-2col">
                <div><label>Name</label><input value={form.name} onChange={e => set('name', e.target.value)} placeholder="z. B. Angebot, Kurze Rückfrage" /></div>
                <div>
                  <label>Art</label>
                  <select style={{ width: '100%' }} value={form.kind} onChange={e => set('kind', e.target.value as TemplateKind)}>
                    {AREA_KINDS[area].map(k => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
                  </select>
                </div>
              </div>
              <div className="muted small" style={{ marginTop: 4 }}>
                {form.kind === 'full' ? 'Ganze Mail mit Betreff – daraus startest du einen Entwurf.'
                  : form.kind === 'body' ? 'Nur Text ohne Betreff – zum Einsetzen in einen Entwurf.'
                    : form.kind === 'header' ? 'Kopfbereich über der Mail (volle Breite). Übernimm ihn danach in ein Postfach.'
                      : 'Signatur oder gestaltete Fußzeile. Übernimm sie danach in ein Postfach.'}
              </div>
              {form.kind === 'full' && <>
                <label>Betreff</label>
                <input value={form.subject} onChange={e => set('subject', e.target.value)} />
              </>}
              <label>{isBlockKind ? 'Eigene Angabe einfügen' : 'Einfügen'}</label>
              <div className="sig-chips">
                {chips.map(c => (
                  <button key={c.key} type="button" className="chip" title={c.snippet} onClick={() => editorRef.current?.insert(c.snippet)}>
                    {c.label}
                  </button>
                ))}
              </div>
              <Suspense fallback={<div className="skel" style={{ height: 320 }} />}>
                <HtmlEditor key={form.id + form.kind} ref={editorRef} value={form.html} onChange={v => set('html', v)} rows={12} />
              </Suspense>
              <MediaInsert onInsert={snippet => editorRef.current?.insert(snippet)} />
              <div className="toolbar" style={{ marginTop: 12, marginBottom: 0 }}>
                <button className="btn" onClick={save}><Icon name="save" size={14} /> {form.id ? 'Speichern' : 'Anlegen'}</button>
              </div>
            </div>
            <div className="tpl-editor-preview">
              <div className="muted small" style={{ marginBottom: 6 }}>Vorschau</div>
              <iframe className="preview" title="Vorschau" sandbox="allow-same-origin" srcDoc={editorPreview} />
            </div>
          </div>
        </div>
      )}

      {area === 'mail' ? (
        <div className="card">
          <div className="toolbar" style={{ marginBottom: 10 }}>
            <h2 className="grow" style={{ margin: 0 }}>Mail-Vorlagen <span className="muted small">({mailTemplates.length})</span></h2>
            <button className="btn sm" onClick={() => openEditor(undefined, 'full')}><Icon name="plus" size={13} /> Neue Mail-Vorlage</button>
          </div>
          {mailTemplates.length === 0 ? (
            <div className="muted small">Noch keine Mail-Vorlagen. Lege eine an oder lade unter „Erweitert“ die Start-Vorlagen.</div>
          ) : (
            <div className="tpl-grid">
              {mailTemplates.map(t => (
                <div key={t.id} className="tpl-card" style={{ cursor: 'default' }}>
                  <span className="tpl-thumb">
                    <iframe tabIndex={-1} title={t.name} srcDoc={render(t.html)} sandbox="allow-same-origin" loading="lazy" scrolling="no" />
                  </span>
                  <span className="tpl-meta">
                    <span className="title">{t.name}</span>
                    <span className="sub">{KIND_LABEL[t.kind]}{t.kind === 'full' && t.subject ? ` · ${t.subject}` : ''}</span>
                  </span>
                  <span className="inline" style={{ padding: '0 8px 8px', gap: 4 }}>
                    <button className="btn sm grow" onClick={() => makeDraft(t)}><Icon name="plus" size={13} /> Entwurf</button>
                    <button className="btn ghost sm icon-only" title="Bearbeiten" onClick={() => openEditor(t)}><Icon name="edit" size={13} /></button>
                    <button className="btn ghost sm icon-only" title="Löschen" onClick={() => del(t)}><Icon name="trash" size={13} /></button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        (['signature', 'header'] as const).map(kind => {
          const list = blocks.filter(b => b.kind === kind);
          return (
            <div className="card" key={kind}>
              <div className="toolbar" style={{ marginBottom: 10 }}>
                <h2 className="grow" style={{ margin: 0 }}>{kind === 'signature' ? 'Signaturen & Fußzeilen' : 'Header'}</h2>
                <button className="btn ghost sm" onClick={() => openEditor(undefined, kind === 'signature' ? 'footer' : 'header')}>
                  <Icon name="plus" size={13} /> Eigene Vorlage
                </button>
              </div>
              {(kind === 'signature' ? [
                { title: 'Unter dem Text', hint: 'wie in jedem Mailprogramm, bei Antworten über dem Zitat', items: list.filter(b => detectPosition(b.html) === 'inline') },
                { title: 'Fußzeile in voller Breite', hint: 'gestaltet, mit Hintergrund – ganz unten in der Mail', items: list.filter(b => detectPosition(b.html) === 'footer') },
              ] : [
                { title: 'Oben über der Mail', hint: 'nur bei neuen Mails, nicht bei Antworten', items: list },
              ]).filter(g => g.items.length).map(g => (
                <div key={g.title} className="blocks-group">
                  <div className="blocks-group-title"><strong>{g.title}</strong> <span className="muted small">– {g.hint}</span></div>
                  <div className="tpl-grid blocks-grid">
                    {g.items.map(b => (
                      <div key={b.key} className={'tpl-card' + (applying?.key === b.key && applying.kind === b.kind ? ' sel' : '')} style={{ cursor: 'default' }}>
                        <span className="tpl-thumb block-thumb">
                          <iframe tabIndex={-1} title={b.name} sandbox="allow-same-origin" scrolling="no"
                            srcDoc={render(kind === 'header'
                              ? composeMail({ header: b.html, body: THUMB_BODY })
                              : composeMail({ body: THUMB_BODY, signature: { html: b.html, position: detectPosition(b.html) } }))} />
                        </span>
                        <span className="tpl-meta">
                          <span className="title">{b.name}</span>
                          <span className="sub">{kind === 'header' ? 'Oben über der Mail' : POSITION_LABEL[detectPosition(b.html)]}</span>
                        </span>
                        <span className="inline" style={{ padding: '0 8px 8px', gap: 4 }}>
                          <button className="btn sm grow" onClick={() => { setApplying(b); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>
                            <Icon name="check" size={13} /> In Postfach übernehmen
                          </button>
                          {b.template && <>
                            <button className="btn ghost sm icon-only" title="Bearbeiten" onClick={() => openEditor(b.template)}><Icon name="edit" size={13} /></button>
                            <button className="btn ghost sm icon-only" title="Löschen" onClick={() => del(b.template!)}><Icon name="trash" size={13} /></button>
                          </>}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          );
        })
      )}

      <div className="card advanced-card">
        <button className="btn ghost sm" onClick={() => setAdvanced(a => !a)} aria-expanded={advanced}>
          <Icon name={advanced ? 'chevronDown' : 'chevronRight'} size={13} /> Erweitert
        </button>
        {advanced && (
          <div style={{ marginTop: 10 }}>
            <AdvancedFields fields={fields} reload={loadFields} />
            <div className="toolbar" style={{ marginTop: 14, marginBottom: 0 }}>
              <span className="grow muted small">Fehlen die mitgelieferten Vorlagen? Lädt sie neu (vorhandene bleiben unverändert).</span>
              <button className="btn ghost sm" onClick={seed}><Icon name="sparkle" size={13} /> Start-Vorlagen laden</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

const SAMPLE_BODY = '<p>Hallo {{name}},</p><p>hier steht der Text deiner Mail.</p><p>Viele Grüße</p>';
const THUMB_BODY = '<p style="font:14px sans-serif;color:#444">Hallo {{name}},</p><p style="font:14px sans-serif;color:#444">hier steht der Text deiner Mail …</p>';

/**
 * Baustein in ein Postfach übernehmen: als neue Signatur/Header oder anstelle
 * einer vorhandenen; optional gleich als Standard. Speichert direkt am Konto.
 */
function ApplyPanel({ block, accounts, onClose, onDone }: {
  block: Block; accounts: Account[]; onClose: () => void; onDone: () => void;
}) {
  const [accountId, setAccountId] = useState<number | ''>(accounts[0]?.id ?? '');
  const account = accounts.find(a => a.id === accountId) ?? null;
  const list: Variant[] = (block.kind === 'header' ? account?.headers : account?.signatures) ?? [];
  const free = nextFreeSlot(list);
  const [target, setTarget] = useState<string>('new');
  const [makeDefault, setMakeDefault] = useState(true);
  const [saving, setSaving] = useState(false);
  const what = block.kind === 'header' ? 'Header' : 'Signatur';

  useEffect(() => { setTarget(free ? 'new' : String(list[0]?.slot ?? '')); }, [accountId]); // eslint-disable-line react-hooks/exhaustive-deps

  async function apply() {
    if (!account) return;
    const slot = target === 'new' ? free : Number(target);
    if (!slot) return toast(`Schon ${MAX_VARIANTS} – bitte eine ersetzen`, 'err');
    const v: Variant = {
      slot, name: block.name, html: block.html, text: block.text,
      ...(block.kind === 'signature' ? { position: detectPosition(block.html) } : {}),
    };
    const next = [...list.filter(x => x.slot !== slot), v].sort((a, b) => a.slot - b.slot);
    const defKey = block.kind === 'header' ? 'header_default' : 'signature_default';
    const curDef = block.kind === 'header' ? account.header_default : account.signature_default;
    setSaving(true);
    try {
      await api('/accounts/' + account.id, {
        method: 'PUT',
        body: { [block.kind === 'header' ? 'headers' : 'signatures']: next, [defKey]: makeDefault ? slot : curDef ?? null },
      });
      toast(`„${block.name}“ ist jetzt ${what} von „${account.name}“${makeDefault ? ' (Standard)' : ''}`);
      onDone();
    } catch (e) { toast((e as Error).message, 'err'); }
    setSaving(false);
  }

  return (
    <div className="card apply-panel">
      <div className="toolbar" style={{ marginBottom: 8 }}>
        <h2 className="grow" style={{ margin: 0 }}>„{block.name}“ in ein Postfach übernehmen</h2>
        <button className="btn ghost sm" onClick={onClose}><Icon name="x" size={13} /> Abbrechen</button>
      </div>
      <div className="apply-row">
        <div>
          <label>Postfach</label>
          <select value={accountId} onChange={e => setAccountId(e.target.value ? Number(e.target.value) : '')}>
            {accounts.map(a => <option key={a.id} value={a.id}>{a.name} · {a.from_email}</option>)}
          </select>
        </div>
        <div>
          <label>Als</label>
          <select value={target} onChange={e => setTarget(e.target.value)}>
            {free && <option value="new">neue {what}</option>}
            {list.map(v => <option key={v.slot} value={v.slot}>ersetzt „{v.name}“</option>)}
          </select>
        </div>
        <label className="sig-switch" style={{ alignSelf: 'end', paddingBottom: 8 }}>
          <input type="checkbox" checked={makeDefault} onChange={e => setMakeDefault(e.target.checked)} />
          <span>als Standard verwenden</span>
        </label>
        <button className="btn" style={{ alignSelf: 'end' }} onClick={apply} disabled={saving || !account}>
          <Icon name="check" size={14} /> {saving ? 'Übernimmt …' : 'Übernehmen'}
        </button>
      </div>
      <div className="muted small" style={{ marginTop: 6 }}>
        Das Postfach bekommt eine eigene Kopie – spätere Änderungen an der Vorlage ändern sie nicht.
        {block.kind === 'signature' && <> Position: {POSITION_LABEL[detectPosition(block.html)].toLowerCase()} (am Postfach änderbar).</>}
      </div>
    </div>
  );
}

/** Bild aus der Mediathek einfügen. */
function MediaInsert({ onInsert }: { onInsert: (snippet: string) => void }) {
  const [open, setOpen] = useState(false);
  const { assets, uploading, upload } = useAssets();
  return (
    <>
      <div className="inline" style={{ marginTop: 10 }}>
        <button className="btn ghost sm" onClick={() => setOpen(o => !o)}>
          <Icon name={open ? 'chevronDown' : 'image'} size={14} />
          {open ? 'Bilder schließen' : `Bild einfügen (${assets.length})`}
        </button>
      </div>
      {open && (
        <div style={{ marginTop: 10 }}>
          <AssetDropzone onFiles={upload} uploading={uploading} />
          <div style={{ marginTop: 10 }}>
            <AssetGrid assets={assets} pickLabel="Einfügen"
              onPick={a => onInsert(`<img src="${assetUrl(a.id)}" alt="${a.filename}" style="max-width:100%;height:auto" />`)} />
          </div>
        </div>
      )}
    </>
  );
}

/** Eigene Variablen (Empfänger-Werte mit Standardwert) – für Fortgeschrittene. */
function AdvancedFields({ fields, reload }: { fields: CustomField[]; reload: () => void }) {
  const [key, setKey] = useState('');
  const [label, setLabel] = useState('');
  const [def, setDef] = useState('');
  async function add() {
    const k = key.trim().replace(/[^\w.]/g, '');
    if (!k || k === 'name' || k === 'email') return toast('Bitte einen eigenen Namen eingeben', 'err');
    await api('/custom-fields', { method: 'POST', body: { field_key: k, label: label.trim(), default_value: def } });
    setKey(''); setLabel(''); setDef(''); reload();
    toast('Feld gespeichert');
  }
  async function remove(f: CustomField) {
    const ok = await confirmDialog({ title: `Feld „${f.label || f.field_key}“ löschen?`, message: 'Bei Empfängern eingetragene Werte bleiben erhalten.', danger: true });
    if (!ok) return;
    await api('/custom-fields/' + f.id, { method: 'DELETE' });
    reload();
  }
  const own = fields.filter(f => !f.field_key.startsWith('brand_'));
  return (
    <>
      <h3 style={{ margin: '0 0 4px', fontSize: 14 }}>Eigene Empfänger-Felder</h3>
      <div className="muted small" style={{ marginBottom: 8 }}>
        Werte, die je Empfänger verschieden sind (z. B. Kundennummer). Sie stehen dann in Mail-Vorlagen unter „Einfügen“ bereit.
      </div>
      <div className="inline variable-form">
        <div><label>Kurzname</label><input value={key} onChange={e => setKey(e.target.value)} placeholder="kundennr" /></div>
        <div className="grow"><label>Bezeichnung</label><input value={label} onChange={e => setLabel(e.target.value)} placeholder="Kundennummer" /></div>
        <div className="grow"><label>Standardwert</label><input value={def} onChange={e => setDef(e.target.value)} /></div>
        <button className="btn" onClick={add}><Icon name="plus" size={14} /> Anlegen</button>
      </div>
      <div className="variable-list">
        {own.map(f => (
          <span className="pill" key={f.id}>
            {f.label || f.field_key} <code>{`{{${f.field_key}}}`}</code>{f.default_value ? ` · ${f.default_value}` : ''}
            <button className="variable-remove" onClick={() => remove(f)} aria-label={`${f.field_key} löschen`}><Icon name="x" size={11} /></button>
          </span>
        ))}
      </div>
    </>
  );
}
