import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import * as db from './db.js';
import { sendDraft, renderPreview, verifyAccount, sendTestMail, preflightDraft, renderSignaturePreview } from './mailer.js';
import { fetchContacts } from './carddav.js';
import { fetchInbox, verifyImap, listMailboxes, createMailbox, moveMessages, fetchMessageAttachments } from './imap.js';
import { createReplyDraft } from './reply.js';
import * as gh from './github.js';
import { policy, assertToolAllowed, resolveAttachmentPath, isReadTool } from './mcp-policy.js';
import { TOOLSETS, toolsetsOf, inToolsets } from './mcp-toolsets.js';
import { getServiceToken } from './auth.js';
import { trackingBaseUrl, trackingReachable } from './tracking.js';
import { logMcpEvent, summarizeArgs } from './mcp-access.js';
import { registerContextTools } from './mcp-context-tools.js';
import { registerBrainTools } from './mcp-brain-tools.js';
import { createUpload, takeUpload } from './mcp-uploads.js';

/**
 * Baut eine frische MCP-Server-Instanz mit allen Werkzeugen.
 *
 * Eine Instanz je Verbindung: Der stdio-Betrieb nutzt genau eine, der
 * HTTP-Betrieb eine pro Sitzung – ein McpServer kann immer nur an einem
 * Transport hängen.
 */
/**
 * Verzeichnis der tatsächlich registrierten Werkzeuge.
 *
 * Existiert, damit die Anleitung in der Oberfläche nicht von Hand nachgepflegt
 * werden muss – eine handgeschriebene Liste ist nach dem ersten neuen Werkzeug
 * falsch. Gefüllt wird beim Registrieren, gelesen über toolCatalog().
 */
const CATALOG = new Map();

export function toolCatalog() {
  if (!CATALOG.size) createMcpServer();   // einmal bauen, nur um die Namen zu kennen
  return [...CATALOG].map(([name, description]) => ({ name, description, toolsets: toolsetsOf(name) }));
}

/**
 * Hinweise für MCP-Clients (Feld `instructions` beim initialize). Kurz halten:
 * das steht in JEDEM Kontext, auch wenn kein Werkzeug benutzt wird.
 */
function buildInstructions(selected) {
  const has = s => !selected || selected.has(s);
  const lines = ['mail-server: E-Mail, WhatsApp und Brain (Notizen) des Nutzers. Antworten sind kompaktes JSON.'];
  if (has('mail') || has('whatsapp')) lines.push('Vor dem Verfassen einer Nachricht an eine Person: get_writing_briefing (Kontext, Stil, fehlende Angaben).');
  if (has('mail')) {
    lines.push('Mail: create_draft/reply_to_message legen nur Entwürfe an, der Nutzer sendet in der UI. '
      + 'html ist nur der Inhalt – Header und Signatur des Postfachs (eigene Absenderdaten) und Marke hängt der Server an '
      + '(Standard-Variante oder header_variant/signature_variant 1–3, null = ohne; brand_id). '
      + 'Keine Grußformel mit Name/Kontaktdaten selbst schreiben, wenn das Postfach eine Signatur hat (get_signature). '
      + 'Platzhalter: {{name}}/{{email}}/{{firma}} = Empfänger, {{from_…}} = eigene Absenderdaten. '
      + 'send_draft nur auf ausdrücklichen Wunsch. Mails finden: search_messages (gefiltert) statt list_inbox; '
      + 'get_message liefert standardmäßig nur Text (format="html" für HTML). '
      + 'Antworten: erst get_thread (Verlauf), dann reply_to_message – das legt einen Entwurf im Gesprächsfaden an.');
  }
  if (has('whatsapp')) {
    lines.push('WhatsApp: list_wa_chats → list_wa_messages(chat_id). send_wa_* SENDET SOFORT ohne Vorschau – '
      + 'nur mit bestätigtem Empfänger und Wortlaut.');
  }
  if (has('brain')) {
    lines.push('Brain: Wissen des Nutzers als Notizen und Dateien (allgemein/… und projekte/<projekt>/…). Zu Beginn '
      + 'get_brain_overview, für ein Projekt get_brain_context; gezielt read_brain_file (liest auch PDFs und Bilder) und '
      + 'search_brain. Neue Erkenntnisse und Entscheidungen festhalten (edit_brain_file oder write_brain_file mode="append", '
      + 'etag als if_match). Dateien: add_brain_file, Mail-/WhatsApp-Anhänge: save_to_brain.');
  }
  if (selected) {
    const off = Object.keys(TOOLSETS).filter(s => !selected.has(s));
    if (off.length) lines.push(`Dieser Zugang zeigt nur: ${[...selected].join(', ')}. Ausgeblendet: ${off.join(', ')}.`);
  }
  return lines.join('\n');
}

/** Hinweise für den Client, was ein Werkzeug tut – aus dem Namen abgeleitet. */
function annotationsFor(name) {
  const readOnly = isReadTool(name);
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && /^(delete_|remove_|merge_|move_|unlink_|cancel_)/.test(name),
    openWorldHint: /^(send_|sync_|reply_|test_send|resend_|schedule_|verify_|fetch_|create_mailbox|move_messages|mark_wa|transcribe|link_contact_repo)/.test(name)
      || /repo/.test(name),
  };
}

/**
 * @param {object} ctx  Herkunft dieser Verbindung – landet im Protokoll und
 *                      entscheidet, ob das Token nur lesen darf.
 *                      { transport, tokenId, tokenName, readonly }
 */
export function createMcpServer(ctx = {}) {
  const readOnlySession = !!ctx.readonly;
  // null = alle Sets; sonst nur die gewählten (siehe mcp-toolsets.js).
  const selected = ctx.toolsets ?? null;

  // Werkzeuge, die die Richtlinie verbietet (MCP_READONLY, MCP_DISABLED_TOOLS),
  // die ein nur-lesendes Token ausschließt oder die nicht zum gewählten
  // Werkzeug-Set gehören, werden gar nicht erst registriert – sie tauchen dann
  // auch in tools/list nicht auf und kosten keinen Kontext.
  const tool = (name, description, ...rest) => {
    if (!assertToolAllowed(name, { readonly: readOnlySession })) return undefined;
    if (!selected) CATALOG.set(name, String(description || '').split(/(?<=\.)\s/)[0]);
    if (!inToolsets(name, selected)) return undefined;

    // Jeden Aufruf protokollieren: Werkzeug, Dauer, Erfolg und eine knappe
    // Zusammenfassung der Argumente – ohne Inhalte. Ein MCP-Server handelt
    // sonst unbeobachtet im Namen des Nutzers.
    const handler = rest[rest.length - 1];
    if (typeof handler === 'function') {
      rest[rest.length - 1] = async (...args) => {
        const started = Date.now();
        try {
          const result = await handler(...args);
          logMcpEvent({
            ...ctx, tool: name, ok: !result?.isError, durationMs: Date.now() - started,
            summary: summarizeArgs(args[0]),
            error: result?.isError ? String(result?.content?.[0]?.text || '').slice(0, 300) : null,
          });
          return result;
        } catch (e) {
          logMcpEvent({
            ...ctx, tool: name, ok: false, durationMs: Date.now() - started,
            summary: summarizeArgs(args[0]), error: e.message,
          });
          throw e;
        }
      };
    }
    // Form hier immer (schema, handler) → Annotationen dazwischenschieben.
    if (rest.length === 2) return server.tool(name, description, rest[0], annotationsFor(name), rest[1]);
    return server.tool(name, description, ...rest);
  };


// UI: interne Adresse des Web-Servers (WhatsApp-Socket, Service-Aufrufe). Im
// Container ist das http://backend:3000 – für Links an den Nutzer unbrauchbar.
// LINK: öffentliche Adresse für open_in_ui & Co.; fällt auf UI zurück.
const UI = process.env.MAIL_UI_URL || `http://localhost:${process.env.PORT || 3000}`;
const LINK = String(process.env.MAIL_PUBLIC_URL || UI).replace(/\/+$/, '');
const server = new McpServer(
  { name: 'mail-server', version: '1.1.0' },
  { instructions: buildInstructions(selected) },
);

// Kompaktes JSON: Einrückung kostet bei Listen gut ein Drittel mehr Token,
// ohne dass ein Modell sie zum Lesen braucht. null/undefined fallen weg.
const ok = obj => ({ content: [{ type: 'text', text: JSON.stringify(obj, (k, v) => (v === null ? undefined : v)) ?? 'null' }] });
const draftLink = id => `${LINK}/draft/${id}`;
// Uploads gehören dem Token, das sie angelegt hat (siehe mcp-uploads.js).
const uploadOwner = `${ctx.tokenId ?? ''}|${ctx.tokenName ?? ''}`;

/** Grobes HTML → Text für Mails ohne Text-Teil. Reicht zum Verstehen, nicht zum Rendern. */
const htmlToPlain = html => String(html)
  .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
  .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();

/** Mail-Zeile für Übersichten: nur was man zum Auswählen braucht. */
const compactMessage = m => ({
  id: m.id, account_id: m.account_id, folder: m.folder,
  from: m.from_name ? `${m.from_name} <${m.from_email}>` : m.from_email,
  subject: m.subject, date: m.date, snippet: m.snippet ? String(m.snippet).slice(0, 160) : undefined,
  unread: !m.seen || undefined, flagged: !!m.flagged || undefined, answered: !!m.answered || undefined,
});

/**
 * Was am Entwurf automatisch dranhängt – damit die KI Header, Footer und Marke
 * NICHT selbst ins HTML schreibt (sonst stehen sie doppelt in der Mail).
 */
function bausteine(draft) {
  const t = id => { const x = id ? db.getTemplate(id) : null; return x ? { id: x.id, name: x.name } : null; };
  let vars = {};
  try { vars = draft.vars ? (typeof draft.vars === 'string' ? JSON.parse(draft.vars) : draft.vars) : {}; } catch { /* egal */ }
  const brand = db.resolveDraftBrand(draft);
  const sig = db.draftSignature(draft);
  const head = db.draftHeader(draft);
  const label = (x, what) => (!x.source ? 'ohne'
    : x.source === 'custom' ? `eigener ${what} am Entwurf`
      : `Variante ${x.variant}${x.name ? ` „${x.name}"` : ''} vom Postfach${x.source === 'account' ? ' (Standard)' : ''}`);
  return {
    header: label(head, 'Header'),
    signature: label(sig, 'Signatur') + (sig.source ? (sig.position === 'footer' ? ' · als Fußzeile in voller Breite' : ' · unter dem Text') : ''),
    ...(draft.footer_html || draft.footer_template_id
      ? { footer: sig.source ? 'alte Fußzeile – entfällt, weil eine Signatur gilt' : (t(draft.footer_template_id) || 'eigene Fußzeile (alt)') }
      : {}),
    brand: brand
      ? { id: brand.id, name: brand.name, quelle: draft.brand_id ? 'am Entwurf gewählt' : 'vom Postfach' }
      : (vars.brand_color ? { name: '(eigene Farben)' } : 'keine'),
    hinweis: 'html enthält nur den Inhalt – Header, Signatur (mit den Absenderdaten des Postfachs) und Marke setzt der Server drumherum. Nicht selbst ins HTML schreiben.',
  };
}

/**
 * Marke am Entwurf (MCP): Zahl = diese Marke, null = keine Marke (0),
 * weggelassen = die Marke des Postfachs (Konten → Marke, sonst Standardmarke).
 */
function brandField(brandId) {
  if (brandId === undefined) return {};
  if (brandId === null) return { brand_id: 0 };
  if (!db.getBrand(brandId)) throw new Error(`Marke ${brandId} nicht gefunden – list_brands aufrufen`);
  return { brand_id: brandId };
}

const variantNo = z.number().int().min(1).max(3).nullable().optional();
const signatureShape = {
  signature_variant: variantNo
    .describe('Signatur-Variante des Postfachs (1–3, siehe get_signature). Weglassen = Standard-Variante, null = ohne Signatur'),
  header_variant: variantNo
    .describe('Header-Variante des Postfachs (1–3). Weglassen = Standard-Header (nur neue Mails), null = ohne Header'),
  signature: z.enum(['auto', 'none', 'custom']).optional()
    .describe('Alternative zu signature_variant: auto = Standard des Postfachs, none = ohne, custom = signature_html'),
  signature_html: z.string().optional().describe('Eigene Signatur nur für diesen Entwurf (nur mit signature="custom")'),
};
/** MCP-Felder → Spalten am Entwurf (Signatur- und Header-Wahl). */
function signatureFields({ signature, signature_html, signature_variant, header_variant }) {
  const out = {};
  if (signature !== undefined) out.signature_mode = signature;
  else if (signature_html !== undefined) out.signature_mode = 'custom';
  if (signature_html !== undefined) out.signature_html = signature_html;
  if (signature_variant !== undefined) {
    out.signature_mode = signature_variant == null ? 'none' : 'variant';
    out.signature_variant = signature_variant;
  }
  if (header_variant !== undefined) {
    out.header_mode = header_variant == null ? 'none' : 'variant';
    out.header_variant = header_variant;
  }
  return out;
}

const headerFooterShape = {
  header_template_id: z.number().int().nullable().optional()
    .describe('Veraltet – besser header_variant. Vorlage (kind=header) einmalig als eigener Header; null = ohne Header'),
  footer_template_id: z.number().int().nullable().optional()
    .describe('Veraltet – Absenderdaten gehören in die Signatur des Postfachs. Vorlage (kind=footer) als zusätzliche Fußzeile'),
  brand_id: z.number().int().nullable().optional()
    .describe('Marke (Farben, Logo, Firmendaten) aus list_brands. Weglassen = Marke des Postfachs, null = keine'),
  ...signatureShape,
};

const recipientSchema = z.object({
  email: z.string().email(),
  name: z.string().optional(),
  kind: z.enum(['to', 'cc', 'bcc']).optional().default('to'),
  vars: z.record(z.string()).optional().describe('Custom-Platzhalter, z.B. {"firma":"ACME","betrag":"99€"} → {{firma}}/{{betrag}}'),
});

// ---- Anhänge --------------------------------------------------------------
const ATTACH_MAX_BYTES = 20 * 1024 * 1024;
const MIME_BY_EXT = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.heic': 'image/heic',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text', '.rtf': 'application/rtf',
  '.txt': 'text/plain', '.csv': 'text/csv', '.md': 'text/markdown', '.json': 'application/json',
  '.zip': 'application/zip', '.ics': 'text/calendar', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4',
};
const mimeForName = name => MIME_BY_EXT[path.extname(name).toLowerCase()] || 'application/octet-stream';

const attachmentSchema = z.object({
  path: z.string().optional().describe('Pfad zur Datei auf diesem Rechner – der bevorzugte Weg (spart Tokens, "~" wird aufgelöst)'),
  base64: z.string().optional().describe('Alternative zu path: Dateiinhalt base64-kodiert (dann ist filename Pflicht)'),
  filename: z.string().optional().describe('Dateiname beim Empfänger (Standard: der Name aus path)'),
  mimetype: z.string().optional().describe('Standard: aus der Dateiendung abgeleitet'),
  upload_id: z.string().optional().describe('Über HTTP der bevorzugte Weg: ID aus create_upload, nachdem die Datei per curl -T an die upload_url geschickt wurde'),
}).describe('Datei-Anhang: path (nur lokal), upload_id (aus create_upload) oder base64 + filename');

/**
 * Pfad für Fehlermeldungen. Über HTTP sitzt der Aufrufer woanders – der
 * absolute Pfad verriete ihm Ordnerstruktur und Benutzername des Servers.
 */
const shownPath = file => (policy.transport === 'http' ? path.basename(file) : file);

/** Liest einen Anhang aus path oder base64 und normalisiert ihn für db.addAttachment. */
function readAttachment(a) {
  if (a.upload_id) {
    const up = takeUpload(a.upload_id, uploadOwner);
    if (up.buffer.length > ATTACH_MAX_BYTES) throw new Error(`Zu groß (${(up.buffer.length / 1048576).toFixed(1)} MB, max. 20 MB): ${up.filename}`);
    const filename = a.filename || up.filename;
    return { filename, mimetype: a.mimetype || up.mimetype || mimeForName(filename), base64: up.buffer.toString('base64'), size: up.buffer.length };
  }
  if (a.path) {
    // Die Richtlinie entscheidet, ob und aus welchem Ordner überhaupt gelesen werden darf.
    const file = resolveAttachmentPath(a.path);
    if (!fs.existsSync(file)) throw new Error(`Datei nicht gefunden: ${shownPath(file)}`);
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error(`Kein reguläre Datei: ${shownPath(file)}`);
    if (stat.size > ATTACH_MAX_BYTES) throw new Error(`Zu groß (${(stat.size / 1048576).toFixed(1)} MB, max. 20 MB): ${shownPath(file)}`);
    const filename = a.filename || path.basename(file);
    return { filename, mimetype: a.mimetype || mimeForName(filename), base64: fs.readFileSync(file).toString('base64'), size: stat.size };
  }
  if (a.base64) {
    if (!a.filename) throw new Error('filename ist erforderlich, wenn base64 genutzt wird');
    const size = Math.floor(a.base64.length * 0.75);
    if (size > ATTACH_MAX_BYTES) throw new Error(`Zu groß (${(size / 1048576).toFixed(1)} MB, max. 20 MB): ${a.filename}`);
    return { filename: a.filename, mimetype: a.mimetype || mimeForName(a.filename), base64: a.base64, size };
  }
  throw new Error('Anhang braucht upload_id, path oder base64');
}

/** Hängt eine Liste an einen Entwurf; prüft die Gesamtgröße vorab (alles oder nichts). */
function attachAll(draftId, list = []) {
  if (!list.length) return [];
  const files = list.map(readAttachment);
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total > ATTACH_MAX_BYTES) throw new Error(`Anhänge zusammen ${(total / 1048576).toFixed(1)} MB – erlaubt sind 20 MB`);
  return files.map(f => {
    const row = db.addAttachment(draftId, f);
    return { id: row.id, filename: row.filename, mimetype: row.mimetype, size: row.size };
  });
}

tool(
  'list_smtp_accounts',
  'Liste der konfigurierten SMTP-Accounts (Absender). Nutze eine id als account_id beim Entwurf.',
  {},
  // Signatur-/Header-HTML nicht in die Liste – das kostet nur Kontext; get_signature liefert es.
  async () => ok(db.listAccounts().map(({ signature_html, signatures, headers, profile, ...a }) => ({
    ...a,
    signatures: signatures.map(v => ({ variant: v.slot, name: v.name, default: v.slot === a.signature_default || undefined })),
    headers: headers.map(v => ({ variant: v.slot, name: v.name, default: v.slot === a.header_default || undefined })),
    profile_fields: Object.keys(profile),
  }))),
);

// ---- Absenderdaten, Signaturen und Header je Postfach ----------------------
const SIGNATURE_HINT = 'Absender-Platzhalter (Werte aus set_sender_profile): {{from_name}}, {{from_rolle}}, {{from_firma}}, '
  + '{{from_email}}, {{from_telefon}}, {{from_mobil}}, {{from_adresse}}, {{from_website}} (Anzeige) / {{from_website_url}} (Link), '
  + '{{from_impressum_url}}, {{from_datenschutz_url}}, {{from_absender}} (Firma, sonst Name), jedes eigene Feld x als {{from_x}}. '
  + 'Leere Felder ausblenden: {{#from_telefon}}Tel. {{from_telefon}}{{/from_telefon}}, Gegenteil {{^from_firma}}…{{/from_firma}}. '
  + 'Empfänger-Werte ({{name}}, {{email}}, {{firma}}) sind NICHT die eigenen. Je Postfach bis zu 3 Signatur- und 3 Header-Varianten, '
  + 'jeweils HTML + Klartext (text, für den Nur-Text-Teil; leer = aus HTML erzeugt).';

const variantSummary = (a, kind) => {
  const list = kind === 'header' ? a.headers : a.signatures;
  const def = kind === 'header' ? a.header_default : a.signature_default;
  return list.map(v => ({ variant: v.slot, name: v.name, default: v.slot === def, ...(kind === 'header' ? {} : { position: v.position }), html: v.html, text: v.text }));
};

tool(
  'get_signature',
  'Absenderdaten, Signatur- und Header-Varianten eines Postfachs (SMTP-Account) mit Vorschau der Standard-Signatur. '
  + 'Signatur und Header hängt der Server an jeden Entwurf dieses Postfachs – nicht selbst ins HTML schreiben.',
  {
    account_id: z.number().int().describe('id aus list_smtp_accounts'),
    brand_id: z.number().int().optional().describe('Vorschau mit dieser Marke (sonst die Marke des Postfachs)'),
  },
  async ({ account_id, brand_id }) => {
    const raw = db.getAccount(account_id);
    if (!raw) throw new Error('Account nicht gefunden');
    const a = db.getAccountPublic(account_id);
    const def = a.signatures.find(v => v.slot === a.signature_default);
    return ok({
      account_id: a.id, account: a.name, from: a.from_email,
      profile: a.profile,
      signatures: variantSummary(a, 'signature'),
      headers: variantSummary(a, 'header'),
      on_new: a.signature_new !== 0, on_reply: a.signature_reply !== 0,
      preview: def ? renderSignaturePreview(raw, def, { brandId: brand_id }) : null,
      hinweis: SIGNATURE_HINT,
    });
  },
);

tool(
  'preview_signature',
  'Rendert eine Signatur- oder Header-Variante zur Probe, OHNE zu speichern: HTML wie beim Empfänger (in Beispiel-Mail), '
  + 'Text-Fassung, offene Platzhalter. Mit html/text wird das Angegebene gerendert, sonst die gespeicherte Variante.',
  {
    account_id: z.number().int(),
    kind: z.enum(['signature', 'header']).optional().default('signature'),
    variant: z.number().int().min(1).max(3).optional().describe('Gespeicherte Variante (sonst Standard)'),
    html: z.string().optional().describe('HTML zum Ausprobieren'),
    text: z.string().optional().describe('Klartext-Fassung zum Ausprobieren'),
    brand_id: z.number().int().optional().describe('Vorschau mit dieser Marke (sonst die Marke des Postfachs)'),
  },
  async ({ account_id, kind, variant, html, text, brand_id }) => {
    const raw = db.getAccount(account_id);
    if (!raw) throw new Error('Account nicht gefunden');
    const a = db.getAccountPublic(account_id);
    const list = kind === 'header' ? a.headers : a.signatures;
    const slot = variant ?? (kind === 'header' ? a.header_default : a.signature_default);
    const saved = list.find(v => v.slot === slot);
    const block = html !== undefined || text !== undefined ? { html: html ?? '', text: text ?? '' } : saved;
    if (!block || (!block.html.trim() && !block.text.trim())) {
      return ok({ empty: true, hint: `Keine ${kind === 'header' ? 'Header' : 'Signatur'}-Variante – set_signature anlegen.` });
    }
    return ok(renderSignaturePreview(raw, block, { brandId: brand_id, kind }));
  },
);

tool(
  'set_sender_profile',
  'Setzt die eigenen Absenderdaten eines Postfachs – die Werte hinter {{from_…}} in Signatur und Header '
  + '(Name, Rolle, Firma, E-Mail, Telefon, Mobil, Anschrift, Website, Impressum-/Datenschutz-Link, eigene Felder). '
  + 'Wird mit den bestehenden Daten gemischt; leerer String oder null löscht ein Feld. Nichts erfinden: '
  + 'unbekannte Felder leer lassen, sie verschwinden dann samt Beschriftung aus der Mail.',
  {
    account_id: z.number().int(),
    profile: z.record(z.string().nullable()).describe('z.B. {"firma":"Muster GmbH","telefon":"+49 …","website":"muster.de","rolle":"Geschäftsführer"}'),
  },
  async ({ account_id, profile }) => {
    const cur = db.getAccountPublic(account_id);
    if (!cur) throw new Error('Account nicht gefunden');
    const next = { ...cur.profile };
    for (const [k, v] of Object.entries(profile)) { if (v == null || v === '') delete next[k]; else next[k] = v; }
    const a = db.updateAccount(account_id, { profile: next });
    const def = a.signatures.find(v => v.slot === a.signature_default);
    return ok({
      account_id, profile: a.profile,
      preview: def ? renderSignaturePreview(db.getAccount(account_id), def) : null,
    });
  },
);

tool(
  'set_signature',
  'Legt eine Signatur- (kind="signature") oder Header-Variante (kind="header") eines Postfachs an bzw. ändert sie. '
  + 'Je Art bis zu 3 Varianten (variant 1–3); die Standard-Variante hängt der Server automatisch an alle Entwürfe dieses '
  + 'Postfachs (Signatur unter den Text, bei Antworten über das Zitat; Header nur bei neuen Mails), im Entwurf wählbar per '
  + 'signature_variant/header_variant. html="" und text="" bzw. remove=true löscht die Variante. '
  + 'on_new / on_reply steuern, ob die Standard-Signatur bei neuen Mails bzw. Antworten kommt. '
  + 'Gibt die gerenderte Vorschau zurück. ' + SIGNATURE_HINT,
  {
    account_id: z.number().int(),
    kind: z.enum(['signature', 'header']).optional().default('signature'),
    variant: z.number().int().min(1).max(3).optional().describe('Welche Variante (Standard: die Standard-Variante, sonst 1)'),
    name: z.string().optional().describe('Name der Variante, z.B. "Kurz", "Geschäftlich"'),
    html: z.string().optional().describe('HTML (kurz halten, Inline-Styles)'),
    text: z.string().optional().describe('Klartext-Fassung für den Nur-Text-Teil der Mail (leer = aus HTML erzeugen)'),
    position: z.enum(['inline', 'footer']).optional().describe('Nur Signatur: "inline" = direkt unter dem Text (bei Antworten über dem Zitat), '
      + '"footer" = als Fußzeile in voller Breite ganz unten (für Layout-Bausteine mit 100%-Tabelle). Ohne Angabe am HTML erkannt.'),
    make_default: z.boolean().optional().describe('Diese Variante zum Standard machen'),
    remove: z.boolean().optional().describe('Variante löschen'),
    on_new: z.boolean().optional().describe('Standard-Signatur bei neuen Mails anhängen (Standard true)'),
    on_reply: z.boolean().optional().describe('Standard-Signatur bei Antworten anhängen (Standard true)'),
  },
  async ({ account_id, kind, variant, name, html, text, position, make_default, remove, on_new, on_reply }) => {
    const cur = db.getAccountPublic(account_id);
    if (!cur) throw new Error('Account nicht gefunden');
    if ([variant, name, html, text, position, make_default, remove, on_new, on_reply].every(v => v === undefined)) {
      throw new Error('Nichts zu ändern – html, text, name, make_default, remove, on_new oder on_reply angeben');
    }
    const listKey = kind === 'header' ? 'headers' : 'signatures';
    const defKey = kind === 'header' ? 'header_default' : 'signature_default';
    let list = cur[listKey].map(v => ({ ...v }));
    const slot = variant ?? cur[defKey] ?? 1;
    const patch = {};
    let existing = list.find(v => v.slot === slot);
    const touched = name !== undefined || html !== undefined || text !== undefined || position !== undefined;
    if (remove || (existing && touched && (html ?? existing.html) === '' && (text ?? existing.text) === '')) {
      list = list.filter(v => v.slot !== slot);
    } else if (touched) {
      if (!existing) {
        if (list.length >= 3) throw new Error('Schon 3 Varianten – eine ändern (variant) oder löschen (remove)');
        existing = { slot, name: name || `Variante ${slot}`, html: '', text: '' };
        list.push(existing);
      }
      if (name !== undefined) existing.name = name;
      if (html !== undefined) existing.html = html;
      if (text !== undefined) existing.text = text;
      // Neues HTML ohne ausdrückliche Position: neu erkennen lassen.
      if (position !== undefined) existing.position = position;
      else if (html !== undefined) delete existing.position;
    }
    patch[listKey] = list;
    let def = cur[defKey];
    if (make_default) def = slot;
    if (def != null && !list.some(v => v.slot === def)) def = list[0]?.slot ?? null;
    // Erste Variante wird Standard (auch beim Header – sonst erscheint er nirgends).
    if (def == null && list.length && (kind === 'signature' || !cur[listKey].length)) def = list[0].slot;
    patch[defKey] = def;
    if (on_new !== undefined) patch.signature_new = on_new;
    if (on_reply !== undefined) patch.signature_reply = on_reply;
    const a = db.updateAccount(account_id, patch);
    const shown = (kind === 'header' ? a.headers : a.signatures).find(v => v.slot === slot);
    return ok({
      account_id, kind, saved: true,
      variants: variantSummary(a, kind).map(({ html: _h, text: _t, ...v }) => v),
      on_new: a.signature_new !== 0, on_reply: a.signature_reply !== 0,
      preview: shown ? renderSignaturePreview(db.getAccount(account_id), shown, { kind }) : null,
    });
  },
);

tool(
  'create_draft',
  'Legt einen HTML-Mail-Entwurf an. Er wird NICHT gesendet — der Nutzer prüft die Vorschau in der Web-UI und klickt auf Senden. '
  + 'html ist NUR der Inhalt: Header und Signatur des Postfachs (mit den eigenen Absenderdaten) und Marke (Farben/Logo) hängt '
  + 'der Server automatisch an – die Standard-Varianten des Postfachs bzw. Standardmarke, wählbar mit header_variant/'
  + 'signature_variant (1–3, null = ohne) und brand_id. Die Antwort nennt unter "bausteine", was dran ist. '
  + 'Platzhalter {{name}}, {{email}}, {{firma}} … sind Empfänger-Werte und werden pro Empfänger ersetzt. '
  + 'mode "batch" = pro Empfänger eine eigene Mail; "single" = eine gemeinsame Mail.',
  {
    account_id: z.number().int().describe('SMTP-Account-ID aus list_smtp_accounts'),
    subject: z.string(),
    html: z.string().describe('Nur der Inhalt (ohne Header/Signatur), darf {{name}}/{{email}} enthalten'),
    text: z.string().optional().describe('Optionaler Plaintext-Fallback (sonst automatisch aus HTML)'),
    mode: z.enum(['batch', 'single']).optional().default('batch'),
    reply_to: z.string().email().optional().describe('Optionale Reply-To-Adresse (sonst Account-Standard)'),
    ...headerFooterShape,
    vars: z.record(z.string()).optional().describe('Eigene Variablen (gewinnen gegen die Marke; Empfänger können überschreiben)'),
    recipients: z.array(recipientSchema).optional().default([]),
    attachments: z.array(attachmentSchema).optional().default([])
      .describe('Datei-Anhänge, z.B. [{"path":"~/Downloads/Bewerbung.pdf"}] – zusammen max. 20 MB'),
  },
  async ({ attachments = [], brand_id, vars, signature, signature_html, signature_variant, header_variant, ...a }) => {
    const d = db.createDraft({
      ...a, ...signatureFields({ signature, signature_html, signature_variant, header_variant }),
      vars: vars ?? null, ...brandField(brand_id),
    });
    const files = attachAll(d.id, attachments);
    return ok({
      id: d.id, status: d.status, recipients: d.recipients.length,
      bausteine: bausteine(d), attachments: files, open_in_ui: draftLink(d.id),
      hint: 'Entwurf in der UI prüfen und senden.',
    });
  },
);

tool(
  'update_draft',
  'Ändert einen Entwurf: Betreff, Inhalt, Modus, Absender, Header-/Signatur-Variante (header_variant/signature_variant 1–3, null = ohne), '
  + 'Signatur (auto/none/custom), Marke (brand_id, null = keine), '
  + 'Variablen, Öffnungs-Messung. Nur angegebene Felder ändern sich.',
  {
    id: z.number().int(),
    account_id: z.number().int().optional(),
    subject: z.string().optional(),
    html: z.string().optional().describe('Nur der Inhalt, ohne Header/Signatur'),
    text: z.string().optional(),
    mode: z.enum(['batch', 'single']).optional(),
    reply_to: z.string().optional().describe('Reply-To-Adresse; leerer String = Account-Standard'),
    header_template_id: z.number().int().nullable().optional().describe('Veraltet – besser header_variant. Vorlage als eigener Header; null = ohne Header'),
    footer_template_id: z.number().int().nullable().optional().describe('Veraltet. Zusätzliche Fußzeile aus Vorlage; null = alte Fußzeile entfernen'),
    brand_id: z.number().int().nullable().optional().describe('Marke wechseln (Farben, Logo, Firmendaten für Header/Signatur); null = keine Marke'),
    vars: z.record(z.string()).optional().describe('Entwurfs-Variablen (werden mit den bestehenden gemischt)'),
    track_opens: z.boolean().nullable().optional()
      .describe('Öffnungen dieser Mail messen; null = globale Einstellung übernehmen'),
    ...signatureShape,
  },
  async ({ id, brand_id, vars, signature, signature_html, signature_variant, header_variant, ...patch }) => {
    const cur = db.getDraft(id);
    if (!cur) throw new Error('Entwurf nicht gefunden');
    Object.assign(patch, signatureFields({ signature, signature_html, signature_variant, header_variant }));
    // footer_template_id: null entfernt auch eine alte, eingebettete Fußzeile.
    if (patch.footer_template_id === null) patch.footer_html = null;
    if (vars !== undefined) {
      let curVars = {};
      try { curVars = cur.vars ? JSON.parse(cur.vars) : {}; } catch { /* egal */ }
      patch.vars = { ...curVars, ...vars };
    }
    // Marke zuletzt (räumt alte, in vars kopierte Markenwerte ab).
    Object.assign(patch, brandField(brand_id));
    const d = db.updateDraft(id, patch);
    return ok({ id: d.id, status: d.status, bausteine: bausteine(d), open_in_ui: draftLink(d.id) });
  },
);

tool(
  'add_recipients',
  'Fügt einem Entwurf Empfänger hinzu (oder ersetzt alle mit replace=true).',
  {
    id: z.number().int(),
    recipients: z.array(recipientSchema),
    replace: z.boolean().optional().default(false),
  },
  async ({ id, recipients, replace }) => {
    if (replace) db.clearRecipients(id);
    const r = db.addRecipients(id, recipients);
    return ok({ id, recipients: r.length, open_in_ui: draftLink(id) });
  },
);

tool(
  'add_recipients_from_list',
  'Fügt alle Kontakte einer gespeicherten Liste als Empfänger hinzu (Batch).',
  { id: z.number().int(), list_id: z.number().int(), kind: z.enum(['to', 'cc', 'bcc']).optional().default('to') },
  async ({ id, list_id, kind }) => {
    const members = db.getListMembers(list_id);
    const r = db.addRecipients(id, members.map(m => ({ email: m.email, name: m.name, kind })));
    return ok({ id, added: members.length, total_recipients: r.length, open_in_ui: draftLink(id) });
  },
);

tool(
  'list_drafts',
  'Listet Entwürfe, optional gefiltert nach Status (draft|sending|sent|failed|partial).',
  { status: z.string().optional() },
  async ({ status }) => ok(db.listDrafts(status).map(d => ({
    id: d.id, subject: d.subject, status: d.status, recipients: d.recipient_count,
    account: d.account?.from_email, updated_at: d.updated_at,
  }))),
);

tool(
  'get_draft',
  'Details eines Entwurfs inkl. personalisierter Vorschau (Betreff, HTML, Text) für den ersten Empfänger.',
  { id: z.number().int() },
  async ({ id }) => {
    const d = db.getDraft(id);
    if (!d) throw new Error('Entwurf nicht gefunden');
    const preview = renderPreview(id);
    return ok({ ...d, preview, open_in_ui: draftLink(id) });
  },
);

tool(
  'preview_draft',
  'Rendert die personalisierte Vorschau eines Entwurfs (optional für einen bestimmten Empfänger).',
  { id: z.number().int(), recipient_id: z.number().int().optional() },
  async ({ id, recipient_id }) => ok(renderPreview(id, recipient_id ?? null)),
);

tool(
  'send_draft',
  'SENDET einen Entwurf sofort (Batch). Standardmäßig sendet der Nutzer selbst über die UI — dieses '
  + 'Tool nur nutzen, wenn ausdrücklich gewünscht. Vorher läuft derselbe Vorflug-Check wie in der '
  + 'Oberfläche; blockiert er, wird nichts gesendet und die Gründe kommen zurück.',
  {
    id: z.number().int(),
    only_failed: z.boolean().optional().default(false).describe('Nur die fehlgeschlagenen Empfänger erneut versuchen'),
  },
  async ({ id, only_failed }) => {
    // Die Leitplanke gehört in den Server, nicht in die Werkzeug-Beschreibung:
    // so gilt sie für Oberfläche und KI gleichermaßen.
    const check = preflightDraft(id);
    if (!check.ok) {
      return ok({
        sent: 0, blocked: true,
        reason: 'Vorflug-Check hat den Versand blockiert',
        blockers: check.blockers, duplicates: check.duplicates, unresolved: check.unresolved,
        hint: 'Ursachen beheben (preflight_draft zeigt Details) und erneut versuchen.',
      });
    }
    const result = await sendDraft(id, () => {}, { onlyFailed: only_failed });
    return ok({ ...result, warnings: check.warnings, open_in_ui: draftLink(id) });
  },
);

tool(
  'delete_draft',
  'Löscht einen Entwurf endgültig.',
  { id: z.number().int() },
  async ({ id }) => ok({ deleted: db.deleteDraft(id) }),
);

tool(
  'duplicate_draft',
  'Dupliziert einen Entwurf (inkl. Inhalt/Empfänger) und gibt den neuen Entwurf zurück.',
  { id: z.number().int() },
  async ({ id }) => {
    const d = db.duplicateDraft(id);
    if (!d) throw new Error('Entwurf nicht gefunden');
    return ok({ id: d.id, open_in_ui: draftLink(d.id) });
  },
);

tool(
  'test_send_draft',
  'Schickt eine personalisierte TEST-Mail des Entwurfs an eine beliebige Adresse ([TEST]-Betreff). Ändert weder Empfänger- noch Entwurfsstatus.',
  { id: z.number().int(), to: z.string().email() },
  async ({ id, to }) => ok(await sendTestMail(id, to)),
);

tool(
  'get_settings',
  'Liest globale Einstellungen (z.B. default_account_id für den Standard-Absender).',
  {},
  async () => ok(db.getAllSettings()),
);
tool(
  'set_default_account',
  'Setzt den Standard-Absender (default_account_id), der für neue Entwürfe vorausgewählt wird.',
  { account_id: z.number().int().nullable() },
  async ({ account_id }) => ok(db.setSettings({ default_account_id: account_id })),
);

// ---- E-Mail-Vorlagen ------------------------------------------------------
tool(
  'list_templates',
  'Vorlagen – nur id, Name, Art, Betreff. kind="header"/"footer" sind Bausteine für header_template_id/footer_template_id, '
  + '"full"/"body" ganze Mails (create_draft_from_template). Den HTML-Inhalt liefert get_template.',
  { kind: z.enum(['full', 'header', 'body', 'footer']).optional() },
  async ({ kind }) => ok(db.listTemplates(kind).map(t => ({ id: t.id, name: t.name, kind: t.kind, subject: t.subject || undefined }))),
);
tool(
  'get_template',
  'Eine Vorlage mit vollem HTML.',
  { id: z.number().int() },
  async ({ id }) => {
    const t = db.getTemplate(id);
    if (!t) throw new Error('Vorlage nicht gefunden');
    return ok(t);
  },
);
tool(
  'create_template',
  'Legt eine wiederverwendbare Vorlage an. kind: "full" (Betreff+Body), "header" (oben) oder "footer" (unten). {{name}}/{{email}}/Custom-Felder erlaubt.',
  { name: z.string(), subject: z.string().optional(), html: z.string().optional(), kind: z.enum(['full', 'header', 'body', 'footer']).optional().default('full') },
  async (t) => ok(db.createTemplate(t)),
);
tool(
  'update_template',
  'Aktualisiert eine Vorlage (inkl. kind: full|header|footer).',
  { id: z.number().int(), name: z.string().optional(), subject: z.string().optional(), html: z.string().optional(), kind: z.enum(['full', 'header', 'body', 'footer']).optional() },
  async ({ id, ...t }) => {
    const r = db.updateTemplate(id, t);
    if (!r) throw new Error('Vorlage nicht gefunden');
    return ok(r);
  },
);
tool('delete_template', 'Löscht eine Vorlage.', { id: z.number().int() },
  async ({ id }) => ok({ deleted: db.deleteTemplate(id) }));

tool('list_custom_fields', 'Globale Custom-Felder (Platzhalter) mit Standardwerten.', {}, async () => ok(db.listCustomFields()));
tool(
  'set_custom_field',
  'Legt ein globales Custom-Feld an bzw. aktualisiert es. field_key wird als {{field_key}} genutzt; default_value füllt fehlende Empfängerwerte.',
  { field_key: z.string(), label: z.string().optional(), default_value: z.string().optional() },
  async (f) => ok(db.upsertCustomField(f)),
);
tool('delete_custom_field', 'Löscht ein globales Custom-Feld.', { id: z.number().int() },
  async ({ id }) => ok({ deleted: db.deleteCustomField(id) }));

// ---- Marken (Brands) ------------------------------------------------------
tool(
  'list_brands',
  'Marken (Farben, Logo, Firmendaten), z.B. Erohub, DBFV NRW – kompakt: id, Name, Standard, Hauptfarbe, Variablen-Namen. '
  + 'Zum Anwenden brand_id bei create_draft/update_draft. full=true liefert alle Werte inkl. Palette.',
  { full: z.boolean().optional().default(false) },
  async ({ full }) => ok(full ? db.listBrands() : db.listBrands().map(b => ({
    id: b.id, name: b.name, is_default: !!b.is_default || undefined,
    color: b.vars?.brand_color, firma: b.vars?.firma, logo: !!b.asset_id || undefined,
    vars: Object.keys(b.vars || {}).filter(k => !k.startsWith('brand_')),
  }))),
);
tool(
  'set_brand',
  'Legt eine Marke an bzw. aktualisiert sie. vars = Preset von Platzhaltern (firma, website, ansprechpartner …) plus Farb-Palette: brand_color (Primär), brand_color_2 (Sekundär), brand_accent, brand_bg, brand_surface, brand_text, brand_muted, brand_border. Nicht gesetzte Farb-Slots werden automatisch aus brand_color abgeleitet, ebenso brand_on_color/brand_on_color_2/brand_on_accent (lesbare Schriftfarbe), brand_soft und brand_gradient. asset_id optional = Logo aus der Medien-Bibliothek (wird beim Versand CID-eingebettet). is_default=true → neue Entwürfe erben diese Marke.',
  { id: z.number().int().optional(), name: z.string(), vars: z.record(z.string()), asset_id: z.number().int().nullable().optional(), is_default: z.boolean().optional() },
  async (b) => ok(db.upsertBrand(b)),
);
tool(
  'apply_brand_to_draft',
  'Setzt die Marke eines Entwurfs (Farben, Logo, Firmendaten – auch für Header und Signatur). Gleich wie update_draft mit brand_id.',
  { draft_id: z.number().int(), brand_id: z.number().int() },
  async ({ draft_id, brand_id }) => {
    const brand = db.getBrand(brand_id);
    if (!brand) throw new Error('Marke nicht gefunden');
    const cur = db.getDraft(draft_id);
    if (!cur) throw new Error('Entwurf nicht gefunden');
    const d = db.updateDraft(draft_id, { brand_id });
    return ok({ id: d.id, bausteine: bausteine(d), open_in_ui: draftLink(d.id) });
  },
);

// ---- Assets (Logos/Bilder für Vorlagen) -----------------------------------
tool('list_assets', 'Bilder/Logos der Medien-Bibliothek (id, filename, mimetype, size).', {}, async () => ok(db.listAssets()));
tool(
  'add_asset',
  'Lädt ein Bild/Logo hoch (base64). In HTML per <img src="' + LINK + '/api/assets/<id>/file"> einbinden – beim Versand wird es automatisch zum Inline-Anhang (kommt beim Empfänger an).',
  { filename: z.string(), mimetype: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']), base64: z.string() },
  async (a) => {
    const asset = db.addAsset(a);
    return ok({ id: asset.id, filename: asset.filename, url: `${LINK}/api/assets/${asset.id}/file` });
  },
);

tool(
  'create_upload',
  'Für Dateien vom eigenen Rechner, wenn dieser MCP-Server remote läuft: liefert eine einmalige Upload-URL (15 Min. gültig). '
  + 'Datei hochladen mit: curl -sS -T <datei> <upload_url> – danach upload_id bei add_attachment, create_draft (attachments) oder add_brain_file angeben. Spart die base64-Übertragung.',
  {
    filename: z.string().describe('Dateiname beim Empfänger, z.B. "Angebot.pdf"'),
    mimetype: z.string().optional().describe('Standard: aus der Dateiendung abgeleitet'),
  },
  async ({ filename, mimetype }) => {
    const up = createUpload({ filename, mimetype, owner: uploadOwner });
    return ok({ ...up, how: `curl -sS -T <datei> '${up.upload_url}'` });
  },
);

tool(
  'add_attachment',
  'Hängt eine Datei an einen bestehenden Entwurf (PDF, Office, Bilder …). Läuft dieser Server remote (HTTP), liegt die Datei auf DEINEM Rechner: erst create_upload, dann curl -T <datei> <upload_url>, dann hier upload_id angeben. "path" geht nur, wenn der Server auf demselben Rechner läuft. Anhänge sind echte Datei-Anhänge (anders als add_asset, das Bilder INLINE ins HTML einbettet).',
  {
    draft_id: z.number().int(),
    path: z.string().optional().describe('Pfad zur Datei, z.B. "~/Downloads/Bewerbung.pdf"'),
    base64: z.string().optional().describe('Alternative zu path (dann filename angeben)'),
    filename: z.string().optional().describe('Dateiname beim Empfänger (Standard: Name aus path)'),
    mimetype: z.string().optional().describe('Standard: aus der Dateiendung abgeleitet'),
    upload_id: z.string().optional().describe('ID aus create_upload (über HTTP der bevorzugte Weg für Dateien vom eigenen Rechner)'),
  },
  async ({ draft_id, ...a }) => {
    if (!db.getDraft(draft_id)) throw new Error(`Entwurf ${draft_id} nicht gefunden`);
    const [file] = attachAll(draft_id, [a]);
    return ok({ ...file, draft_id, open_in_ui: draftLink(draft_id) });
  },
);

tool(
  'list_attachments',
  'Datei-Anhänge eines Entwurfs (id, filename, mimetype, size).',
  { draft_id: z.number().int() },
  async ({ draft_id }) => ok(db.listAttachments(draft_id)),
);

tool(
  'delete_attachment',
  'Entfernt einen Datei-Anhang (id aus list_attachments).',
  { id: z.number().int() },
  async ({ id }) => ok({ deleted: db.deleteAttachment(id) }),
);
tool(
  'create_draft_from_template',
  'Erstellt einen Entwurf aus einer Vorlage (Betreff/HTML werden übernommen). Header-/Signatur-Variante und Marke wie bei create_draft '
  + '(weglassen = Standard des Postfachs, null = ohne). Sendet NICHT.',
  {
    template_id: z.number().int(),
    account_id: z.number().int(),
    recipients: z.array(recipientSchema).optional().default([]),
    mode: z.enum(['batch', 'single']).optional().default('batch'),
    ...headerFooterShape,
    vars: z.record(z.string()).optional(),
    attachments: z.array(attachmentSchema).optional().default([])
      .describe('Datei-Anhänge, z.B. [{"path":"~/Downloads/Angebot.pdf"}] – zusammen max. 20 MB'),
  },
  async ({ template_id, attachments = [], brand_id, vars, signature, signature_html, signature_variant, header_variant, ...a }) => {
    Object.assign(a, signatureFields({ signature, signature_html, signature_variant, header_variant }));
    const t = db.getTemplate(template_id);
    if (!t) throw new Error('Vorlage nicht gefunden');
    const d = db.createDraft({ ...a, subject: t.subject, html: t.html, vars: vars ?? null, ...brandField(brand_id) });
    const files = attachAll(d.id, attachments);
    return ok({ id: d.id, from_template: t.name, bausteine: bausteine(d), attachments: files, open_in_ui: draftLink(d.id) });
  },
);

tool(
  'resend_failed',
  'Sendet einen (teilweise) fehlgeschlagenen Versand erneut – nur an die fehlgeschlagenen Empfänger.',
  { id: z.number().int() },
  async ({ id }) => ok(await sendDraft(id, () => {}, { onlyFailed: true })),
);

tool(
  'list_send_events',
  'Versand-Protokoll (Audit-Trail): jede Zustellung/Fehler mit Zeitstempel. Optional für einen Entwurf.',
  { draft_id: z.number().int().optional(), limit: z.number().int().optional().default(100) },
  async ({ draft_id, limit }) => ok(db.listSendEvents({ draftId: draft_id ?? null, limit })),
);

// ---- SMTP-Account-Verwaltung ---------------------------------------------
const accountShape = {
  name: z.string(),
  host: z.string(),
  port: z.number().int().optional().default(587),
  secure: z.boolean().optional().default(false).describe('true = SSL/TLS (465), false = STARTTLS (587)'),
  username: z.string(),
  password: z.string().describe('Wird verschlüsselt gespeichert'),
  from_name: z.string().optional(),
  from_email: z.string().email(),
  reply_to: z.string().email().optional(),
  brand_id: z.number().int().optional().describe('Marke des Postfachs (list_brands) – Farben/Logo für Header und Signatur'),
  signature_html: z.string().optional().describe('Feste Signatur dieses Postfachs (HTML), siehe set_signature'),
};

tool(
  'create_smtp_account',
  'Legt einen neuen SMTP-Account (Absender) an. Das Passwort wird verschlüsselt gespeichert.',
  accountShape,
  async (a) => ok(db.createAccount(a)),
);

tool(
  'update_smtp_account',
  'Aktualisiert einen SMTP-Account. Nur angegebene Felder ändern sich; Passwort nur setzen, wenn es '
  + 'geändert werden soll. WICHTIG: Ein Server-Wechsel (host, port oder secure) geht nur zusammen mit '
  + 'einem neuen password im selben Aufruf – sonst lehnt der Server die Änderung ab. Das verhindert, '
  + 'dass ein gespeichertes Passwort unbemerkt an einen fremden Server geschickt wird. Gleiches gilt '
  + 'für IMAP (imap_host/imap_port/imap_secure → imap_password) und CardDAV (carddav_url → carddav_password), '
  + 'die in der Web-UI gepflegt werden.',
  {
    id: z.number().int(),
    name: z.string().optional(),
    host: z.string().optional().describe('SMTP-Server. Änderung nur zusammen mit password'),
    port: z.number().int().optional().describe('Änderung nur zusammen mit password'),
    secure: z.boolean().optional().describe('true = SSL/TLS, false = STARTTLS. Änderung nur zusammen mit password'),
    username: z.string().optional(),
    password: z.string().optional().describe('Neues Passwort (verschlüsselt gespeichert). Pflicht, wenn host/port/secure geändert werden'),
    from_name: z.string().optional(),
    from_email: z.string().email().optional(), reply_to: z.string().optional(),
    default_header_template_id: z.number().int().nullable().optional().describe('Veraltet, ohne Wirkung – Header über set_signature'),
    default_footer_template_id: z.number().int().nullable().optional().describe('Veraltet, ohne Wirkung – Signatur über set_signature'),
    brand_id: z.number().int().nullable().optional()
      .describe('Marke des Postfachs (list_brands): Farben/Logo für Header und Signatur, Firmendaten als Rückfall für leere eigene Angaben; null = Standardmarke'),
  },
  async ({ id, ...patch }) => {
    const a = db.updateAccount(id, patch);
    if (!a) throw new Error('Account nicht gefunden');
    return ok(a);
  },
);

tool(
  'delete_smtp_account',
  'Löscht einen SMTP-Account.',
  { id: z.number().int() },
  async ({ id }) => ok({ deleted: db.deleteAccount(id) }),
);

tool(
  'duplicate_smtp_account',
  'Dupliziert einen SMTP-Account (inkl. Passwort) unter neuem Namen.',
  { id: z.number().int(), name: z.string().optional() },
  async ({ id, name }) => {
    const a = db.duplicateAccount(id, name);
    if (!a) throw new Error('Account nicht gefunden');
    return ok(a);
  },
);

tool(
  'verify_smtp_account',
  'Testet die SMTP-Verbindung/Anmeldung eines Accounts, ohne eine Mail zu senden.',
  { id: z.number().int() },
  async ({ id }) => {
    const a = db.getAccount(id);
    if (!a) throw new Error('Account nicht gefunden');
    try { await verifyAccount(a); return ok({ ok: true }); }
    catch (e) { return ok({ ok: false, error: e.message }); }
  },
);

tool(
  'sync_carddav_contacts',
  'Synchronisiert die Kontakte des Postfachs via CardDAV in das Adressbuch (optional in eine Liste). Erfordert am Account eine CardDAV-URL.',
  { id: z.number().int(), list: z.string().optional().describe('Optionaler Listenname für den Import') },
  async ({ id, list }) => {
    const account = db.getAccount(id);
    if (!account) throw new Error('Account nicht gefunden');
    if (!account.carddav_url) throw new Error('Keine CardDAV-URL konfiguriert');
    const { url, user, pass } = db.getCardDavCreds(account);
    const contacts = await fetchContacts(url, user, pass);
    let listObj = null;
    if (list) listObj = db.createList(list);
    let imported = 0;
    for (const c of contacts) {
      const contact = db.upsertContact(c.email, c.name);
      if (listObj) db.addContactToList(listObj.id, contact.id);
      imported++;
    }
    return ok({ found: contacts.length, imported, list: listObj?.name || null });
  },
);

// ---- Kontakte & Listen ----------------------------------------------------
tool(
  'list_contacts',
  'Kontakte aus dem Adressbuch (id, name, email, company, phone). Mit query suchen statt alles zu laden.',
  {
    query: z.string().optional().describe('Teilstring in Name, Adresse oder Firma'),
    limit: z.number().int().optional().default(50),
    offset: z.number().int().optional().default(0),
  },
  async ({ query, limit, offset }) => {
    const q = String(query || '').toLowerCase();
    const all = db.listContacts().filter(c => !q
      || [c.name, c.email, c.company].some(v => String(v || '').toLowerCase().includes(q)));
    return ok({
      total: all.length,
      contacts: all.slice(offset, offset + limit).map(c => ({
        id: c.id, name: c.name, email: c.email, company: c.company, phone: c.phone,
        repos: c.repo_count || undefined,
      })),
    });
  },
);
tool(
  'list_lists',
  'Kontaktlisten mit Mitgliederzahl. Mitglieder nur mit list_id oder include_members=true.',
  {
    list_id: z.number().int().optional().describe('Nur diese Liste, inkl. Mitglieder'),
    include_members: z.boolean().optional().default(false),
  },
  async ({ list_id, include_members }) => {
    const lists = db.listLists().filter(l => list_id == null || l.id === list_id);
    return ok(lists.map(l => ({
      id: l.id, name: l.name, member_count: l.members.length,
      members: (include_members || list_id != null)
        ? l.members.map(c => ({ id: c.id, name: c.name, email: c.email }))
        : undefined,
    })));
  },
);
tool(
  'add_contact',
  'Legt einen Kontakt an bzw. aktualisiert ihn – inkl. Variablen (company/phone/notes + freie vars). '
  + 'Diese Werte werden automatisch als Empfänger-Platzhalter übernommen, wenn der Kontakt/die Liste in einen Entwurf geladen wird. '
  + 'company→{{firma}}, phone→{{telefon}}, vars-Schlüssel→{{schlüssel}}.',
  {
    email: z.string().email(), name: z.string().optional(),
    company: z.string().optional(), phone: z.string().optional(), notes: z.string().optional(),
    vars: z.record(z.string()).optional().describe('Freie Felder, z.B. {"ort":"Berlin","kundennr":"K-2025"}'),
  },
  async ({ email, name, ...extra }) => {
    const c = db.upsertContact(email, name);
    if (extra.company != null || extra.phone != null || extra.notes != null || extra.vars != null) {
      return ok(db.updateContact(c.id, extra));
    }
    return ok(c);
  },
);
tool(
  'import_contacts',
  'Importiert mehrere Kontakte auf einmal (Upsert).',
  { contacts: z.array(z.object({ email: z.string().email(), name: z.string().optional() })) },
  async ({ contacts }) => {
    let imported = 0;
    for (const c of contacts) { db.upsertContact(c.email, c.name); imported++; }
    return ok({ imported });
  },
);
tool(
  'delete_contact',
  'Löscht einen Kontakt.',
  { id: z.number().int() },
  async ({ id }) => ok({ deleted: db.deleteContact(id) }),
);
tool(
  'create_list',
  'Legt eine Kontaktliste an (idempotent per Name).',
  { name: z.string() },
  async ({ name }) => ok(db.createList(name)),
);
tool(
  'delete_list',
  'Löscht eine Kontaktliste.',
  { id: z.number().int() },
  async ({ id }) => ok({ deleted: db.deleteList(id) }),
);
tool(
  'add_contact_to_list',
  'Fügt einen Kontakt (per E-Mail) einer Liste hinzu; legt ihn bei Bedarf an.',
  { list_id: z.number().int(), email: z.string().email(), name: z.string().optional() },
  async ({ list_id, email, name }) => {
    const c = db.upsertContact(email, name);
    db.addContactToList(list_id, c.id);
    return ok({ list_id, contact: c });
  },
);
tool(
  'import_contacts_to_list',
  'Importiert mehrere Kontakte direkt in eine Liste (Upsert + Zuordnung).',
  { list_id: z.number().int(), contacts: z.array(z.object({ email: z.string().email(), name: z.string().optional() })) },
  async ({ list_id, contacts }) => {
    let imported = 0;
    for (const c of contacts) {
      const contact = db.upsertContact(c.email, c.name);
      db.addContactToList(list_id, contact.id);
      imported++;
    }
    return ok({ list_id, imported });
  },
);

// ---- Posteingang (empfangene Mails) --------------------------------------
tool(
  'sync_inbox',
  'Ruft neue Mails eines Accounts per IMAP ab und speichert sie im Posteingang. Inkrementell (nur neue UIDs).',
  {
    account_id: z.number().int().describe('Account-ID aus list_smtp_accounts (muss IMAP konfiguriert haben)'),
    folder: z.string().optional().default('INBOX').describe('IMAP-Ordner, z.B. "INBOX" oder "Sent"'),
    limit: z.number().int().optional().default(50).describe('Max. Mails beim Erstabruf'),
  },
  async ({ account_id, folder, limit }) => {
    const account = db.getAccount(account_id);
    if (!account) return ok({ error: 'Account nicht gefunden' });
    if (!account.imap_host) return ok({ error: 'Kein IMAP-Host konfiguriert' });
    // bounced: dabei erkannte Unzustellbarkeitsmeldungen, die einem Versand zugeordnet wurden.
    const result = await fetchInbox(account, { folder, limit });
    return ok({ ...result, folder, inbox_link: `${LINK}/inbox` });
  },
);
tool(
  'list_inbox',
  'Neueste empfangene Mails eines Ordners (Übersicht ohne Volltext). Für Gezieltes search_messages nehmen.',
  {
    account_id: z.number().int().optional().describe('Optional: nur Mails dieses Accounts'),
    folder: z.string().optional().default('INBOX'),
    unread_only: z.boolean().optional().default(false),
    limit: z.number().int().optional().default(25),
  },
  async ({ account_id, folder, unread_only, limit }) => {
    let rows = db.listMessages({ accountId: account_id ?? null, folder, limit: unread_only ? limit * 4 : limit });
    if (unread_only) rows = rows.filter(m => !m.seen).slice(0, limit);
    return ok(rows.map(compactMessage));
  },
);
tool(
  'search_messages',
  'Durchsucht den Posteingang gezielt (Absender, Betreff, Zeitraum, Ordner, Volltext) statt alle Mails '
  + 'per list_inbox zu laden. Alle Filter sind optional und kombinierbar; ohne Filter wie list_inbox.',
  {
    account_id: z.number().int().optional().describe('Optional: nur Mails dieses Accounts'),
    folder: z.string().optional().describe('IMAP-Ordner, z.B. "INBOX" – ohne Angabe alle Ordner'),
    from: z.string().optional().describe('Teilstring auf Absender-Adresse oder -Name'),
    subject: z.string().optional().describe('Teilstring im Betreff'),
    text: z.string().optional().describe('Volltext – durchsucht Betreff, Textauszug und Body'),
    since: z.string().optional().describe('Nur Mails ab diesem Datum (ISO, z.B. "2026-10-01")'),
    until: z.string().optional().describe('Nur Mails bis zu diesem Datum (ISO)'),
    limit: z.number().int().optional().default(50),
  },
  async ({ account_id, folder, from, subject, text, since, until, limit }) => ok(
    db.searchMessages({
      accountId: account_id ?? null, folder: folder ?? null, from: from ?? null,
      subject: subject ?? null, text: text ?? null, since: since ?? null, until: until ?? null, limit,
    }).map(compactMessage)),
);
tool(
  'get_message',
  'Liefert eine empfangene Mail. Standard: nur der Text (gekürzt auf max_chars) – HTML ist meist '
  + 'zehnmal so lang und bringt fürs Verstehen nichts; nur mit format="html" anfordern. Lesen verändert '
  + 'nichts, außer mit mark_seen=true.',
  {
    id: z.number().int(),
    format: z.enum(['text', 'html', 'both']).optional().default('text'),
    max_chars: z.number().int().optional().default(8000).describe('Body-Länge kappen; 0 = ungekürzt'),
    mark_seen: z.boolean().optional().default(false)
      .describe('true = Mail dabei als gelesen markieren. Im Nur-Lesen-Betrieb ohne Wirkung.'),
  },
  async ({ id, format, max_chars, mark_seen }) => {
    const row = db.getMessage(id);
    if (!row) return ok({ error: 'Mail nicht gefunden' });
    const cut = s => (s && max_chars > 0 && s.length > max_chars ? s.slice(0, max_chars) : s);
    const { html, text, raw, ...m } = row;
    const plain = text || (html ? htmlToPlain(html) : '');
    if (format !== 'html') m.text = cut(plain);
    if (format !== 'text') m.html = cut(html);
    const full = format === 'html' ? html : plain;
    if (full && max_chars > 0 && full.length > max_chars) {
      m.truncated = true;
      m.total_chars = full.length;
    }
    const files = db.listMessageAttachments(id);
    if (files.length) m.attachments = files.map(a => ({ id: a.id, filename: a.filename, mimetype: a.mimetype, size: a.size }));
    // Früher wurde hier immer als gelesen markiert – ein Schreibzugriff hinter
    // einem get_-Werkzeug, den auch nur-lesende Token ausgelöst haben. Jetzt nur
    // auf Wunsch, und nie, wenn Richtlinie oder Token nur lesen dürfen.
    if (mark_seen && !readOnlySession && !policy.readonly) {
      db.setMessageSeen(id, true);
      m.seen = 1;
    }
    return ok(m);
  },
);
/** Zitierte Vorgänger abschneiden – im Verlauf stehen die ohnehin einzeln. */
const stripQuoted = s => {
  const lines = String(s || '').split('\n');
  const out = [];
  for (const line of lines) {
    if (/^\s*(Am .{5,120}schrieb.*:|On .{5,160}wrote:|-{2,}\s*(Original|Ursprüngliche) (Message|Nachricht)|Von: .+@)/i.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
};

tool(
  'get_thread',
  'Gesprächsverlauf zu einer Mail: alle zusammenhängenden Mails (über Message-ID/References, '
  + 'alle lokal gespeicherten Ordner – eigene Antworten erscheinen, wenn "Sent" synchronisiert ist '
  + 'oder sie aus dieser App gesendet wurden), älteste zuerst, Zitate entfernt. VOR reply_to_message '
  + 'aufrufen, um den Zusammenhang zu kennen.',
  {
    message_id: z.number().int().describe('id einer beliebigen Mail des Fadens (aus list_inbox/search_messages)'),
    max_chars_per_mail: z.number().int().optional().default(2000),
    max_mails: z.number().int().optional().default(20),
  },
  async ({ message_id, max_chars_per_mail, max_mails }) => {
    const t = db.getThread(message_id, { max: max_mails });
    if (!t) return ok({ error: 'Mail nicht gefunden' });
    const cut = s => (s.length > max_chars_per_mail ? `${s.slice(0, max_chars_per_mail)} …[gekürzt]` : s);
    const items = t.mails.map(m => ({
      id: m.id, folder: m.folder, date: m.date,
      from: m.from_name ? `${m.from_name} <${m.from_email}>` : m.from_email,
      to: m.to_text, cc: m.cc_text || undefined, subject: m.subject,
      text: cut(stripQuoted(m.text || htmlToPlain(m.html || ''))),
    }));
    for (const d of t.sentReplies) {
      items.push({
        draft_id: d.id, folder: '(aus der App gesendet)', date: d.sent_at, from: 'ich', subject: d.subject,
        text: cut(stripQuoted(d.text || htmlToPlain(d.html || ''))),
      });
    }
    items.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
    const folders = db.listMessageFolders(t.start.account_id).map(f => f.folder);
    return ok({
      count: items.length,
      messages: items,
      hint: folders.some(f => /sent|gesendet/i.test(f)) ? undefined
        : 'Gesendet-Ordner ist nicht synchronisiert – eigene Antworten aus anderen Mailprogrammen fehlen. sync_inbox mit folder="Sent" (Name per list_mailboxes) holt sie.',
    });
  },
);

tool(
  'list_message_attachments',
  'Echte Datei-Anhänge einer empfangenen Mail (PDF, Office, Bilder …) – ohne reine Signatur-/Deko-Bilder, '
  + 'die nur per cid: im HTML eingebunden sind. Liefert leere Liste, wenn die Mail vor Einführung dieser '
  + 'Funktion synchronisiert wurde oder keine Anhänge hat; im ersten Fall vorher fetch_message_attachments '
  + 'aufrufen. id hier dient get_message_attachment zum Herunterladen.',
  { message_id: z.number().int() },
  async ({ message_id }) => {
    if (!db.getMessage(message_id)) return ok({ error: 'Mail nicht gefunden' });
    return ok(db.listMessageAttachments(message_id));
  },
);
tool(
  'get_message_attachment',
  'Lädt einen Datei-Anhang einer empfangenen Mail als base64 herunter (id aus list_message_attachments).',
  { id: z.number().int() },
  async ({ id }) => {
    const a = db.getMessageAttachment(id);
    if (!a) return ok({ error: 'Anhang nicht gefunden' });
    const buf = fs.readFileSync(a.stored_path);
    return ok({
      id: a.id, message_id: a.message_id, filename: a.filename,
      mimetype: a.mimetype, size: a.size, base64: buf.toString('base64'),
    });
  },
);
tool(
  'fetch_message_attachments',
  'Holt die echten Datei-Anhänge einer bereits gespeicherten Mail nachträglich per IMAP (nötig für Mails, '
  + 'die vor Einführung der Anhangsspeicherung synchronisiert wurden – list_message_attachments liefert für '
  + 'die sonst dauerhaft eine leere Liste). Danach mit list_message_attachments / get_message_attachment abrufen.',
  { message_id: z.number().int() },
  async ({ message_id }) => {
    const m = db.getMessage(message_id);
    if (!m) return ok({ error: 'Mail nicht gefunden' });
    const account = db.getAccount(m.account_id);
    if (!account?.imap_host) return ok({ error: 'Kein IMAP-Host konfiguriert' });
    const saved = await fetchMessageAttachments(account, m);
    return ok({ message_id, saved: saved.length, attachments: saved.map(a => ({ id: a.id, filename: a.filename, mimetype: a.mimetype, size: a.size })) });
  },
);


// ---- GitHub-Repos ---------------------------------------------------------
// Repos werden über die link_id aus list_contact_repos adressiert, NIE über einen
// frei gewählten "owner/name". Damit kann dieses Werkzeug grundsätzlich nur Repos
// lesen, die der Nutzer selbst an einen Kontakt gehängt hat.
// Fehlerstil hier: werfen (wie die Entwurfs-Tools), damit der Client einen Fehler
// als Fehler sieht und nicht als erfolgreiches Ergebnis.

/** Löst eine link_id zu { creds, link } auf. */
function resolveRepoLink(link_id) {
  const link = db.getContactRepo(link_id);
  if (!link) throw new Error(`Keine Repo-Verknüpfung mit der ID ${link_id} – erst list_contact_repos aufrufen.`);
  const conn = db.getGithubConnection(link.connection_id) || db.getDefaultGithubConnection();
  if (!conn) throw new Error('Keine GitHub-Verbindung hinterlegt – in den Einstellungen der Web-UI anlegen.');
  return { creds: db.getGithubToken(conn), link, owner: link.owner, repo: link.name };
}

tool(
  'list_contact_repos',
  'GitHub-Repos, die an Kontakte verknüpft sind. Ohne Argumente: alle. Die zurückgegebene '
  + 'link_id ist der Schlüssel für alle anderen Repo-Tools. Kostet keine GitHub-Anfrage.',
  {
    contact_id: z.number().int().optional().describe('Nur Repos dieses Kontakts'),
    email: z.string().optional().describe('Alternativ: Kontakt über die E-Mail-Adresse'),
  },
  async ({ contact_id, email }) => {
    let id = contact_id ?? null;
    if (id == null && email) {
      const c = db.getContactByEmail(email);
      if (!c) throw new Error(`Kein Kontakt mit der Adresse ${email}`);
      id = c.id;
    }
    const rows = db.listContactRepos(id);
    return ok(rows.map(r => ({
      link_id: r.id,
      contact: { id: r.contact_id, name: r.contact_name, email: r.contact_email },
      repo: r.full_name,
      private: !!r.private,
      default_branch: r.default_branch,
      description: r.description,
      role: r.role,
      html_url: r.html_url,
      open_in_ui: `${LINK}/contacts`,
    })));
  },
);

tool(
  'get_repo_tree',
  'Dateien und Ordner eines verknüpften Repos. Standardmäßig nur eine Ebene – das ist gewollt, '
  + 'ein ganzer Baum sprengt schnell den Kontext. Mit path tiefer gehen, recursive nur bei kleinen Repos.',
  {
    link_id: z.number().int().describe('Aus list_contact_repos'),
    path: z.string().optional().default('').describe('Unterordner, z.B. "src/lib"'),
    ref: z.string().optional().describe('Branch, Tag oder Commit (Standard: Haupt-Branch)'),
    recursive: z.boolean().optional().default(false),
    limit: z.number().int().optional().default(200),
  },
  async ({ link_id, ...a }) => {
    const { creds, owner, repo } = resolveRepoLink(link_id);
    return ok(await gh.getTree(creds, { owner, repo, ...a }));
  },
);

tool(
  'read_repo_file',
  'Liest eine Datei aus einem verknüpften Repo. Bei großen Dateien mit start_line/end_line '
  + 'gezielt einen Ausschnitt holen statt alles – der Rückgabewert nennt lines_total. '
  + 'Binärdateien werden erkannt und nicht eingelesen.',
  {
    link_id: z.number().int().describe('Aus list_contact_repos'),
    path: z.string().describe('Pfad im Repo, z.B. "src/index.js"'),
    ref: z.string().optional(),
    start_line: z.number().int().optional().describe('Erste Zeile (1-basiert)'),
    end_line: z.number().int().optional(),
    max_bytes: z.number().int().optional().default(60000),
  },
  async ({ link_id, start_line, end_line, max_bytes, ...a }) => {
    const { creds, owner, repo } = resolveRepoLink(link_id);
    return ok(await gh.readFile(creds, { owner, repo, ...a, startLine: start_line, endLine: end_line, maxBytes: max_bytes }));
  },
);

tool(
  'list_repo_commits',
  'Commits eines verknüpften Repos, neueste zuerst. Nur Kopfzeile je Commit – den Diff liefert get_repo_commit.',
  {
    link_id: z.number().int(),
    ref: z.string().optional().describe('Branch oder Commit'),
    path: z.string().optional().describe('Nur Commits, die diese Datei berühren'),
    author: z.string().optional(),
    since: z.string().optional().describe('ISO-Datum, z.B. "2026-08-01"'),
    until: z.string().optional(),
    limit: z.number().int().optional().default(20),
  },
  async ({ link_id, ...a }) => {
    const { creds, owner, repo } = resolveRepoLink(link_id);
    return ok(await gh.listCommits(creds, { owner, repo, ...a }));
  },
);

tool(
  'get_repo_commit',
  'Ein einzelner Commit mit geänderten Dateien. include_patch=true liefert die Diffs – das ist '
  + 'der mit Abstand größte Kontextfresser, also nur wenn der Diff wirklich gebraucht wird.',
  {
    link_id: z.number().int(),
    sha: z.string(),
    include_patch: z.boolean().optional().default(false),
    max_patch_bytes: z.number().int().optional().default(20000),
  },
  async ({ link_id, sha, include_patch, max_patch_bytes }) => {
    const { creds, owner, repo } = resolveRepoLink(link_id);
    return ok(await gh.getCommit(creds, { owner, repo, sha, includePatch: include_patch, maxPatchBytes: max_patch_bytes }));
  },
);

tool(
  'list_repo_issues',
  'Issues und Pull Requests eines verknüpften Repos – ohne Beschreibungstexte. '
  + 'Den Text eines einzelnen Vorgangs liefert get_repo_issue.',
  {
    link_id: z.number().int(),
    state: z.enum(['open', 'closed', 'all']).optional().default('open'),
    kind: z.enum(['all', 'issue', 'pr']).optional().default('all'),
    labels: z.string().optional().describe('Komma-getrennt, z.B. "bug,urgent"'),
    limit: z.number().int().optional().default(20),
  },
  async ({ link_id, ...a }) => {
    const { creds, owner, repo } = resolveRepoLink(link_id);
    return ok(await gh.listIssues(creds, { owner, repo, ...a }));
  },
);

tool(
  'get_repo_issue',
  'Ein Issue oder Pull Request mit Beschreibungstext, optional mit Kommentaren.',
  {
    link_id: z.number().int(),
    number: z.number().int(),
    include_comments: z.boolean().optional().default(false),
  },
  async ({ link_id, number, include_comments }) => {
    const { creds, owner, repo } = resolveRepoLink(link_id);
    return ok(await gh.getIssue(creds, { owner, repo, number, includeComments: include_comments }));
  },
);

tool(
  'link_contact_repo',
  'Verknüpft ein GitHub-Repo mit einem Kontakt. Das Repo wird dabei einmal bei GitHub aufgelöst; '
  + 'schlägt das fehl, hat das Token keinen Zugriff darauf.',
  {
    contact_id: z.number().int().optional(),
    email: z.string().optional().describe('Alternativ zum contact_id'),
    repo: z.string().describe('"owner/name"'),
    connection_id: z.number().int().optional(),
    role: z.string().optional().describe('Freie Notiz, z.B. "Kundenprojekt"'),
  },
  async ({ contact_id, email, repo, connection_id, role }) => {
    const contact = contact_id ? db.getContactById(contact_id) : (email ? db.getContactByEmail(email) : null);
    if (!contact) throw new Error('Kontakt nicht gefunden – contact_id oder email angeben.');
    const [owner, name] = String(repo).split('/');
    if (!owner || !name) throw new Error('Repo als "owner/name" angeben.');
    const conn = connection_id ? db.getGithubConnection(connection_id) : db.getDefaultGithubConnection();
    if (!conn) throw new Error('Keine GitHub-Verbindung hinterlegt – in den Einstellungen der Web-UI anlegen.');
    const meta = await gh.getRepo(db.getGithubToken(conn), { owner, repo: name });
    const row = db.addContactRepo(contact.id, { ...meta, connection_id: conn.id, role });
    return ok({ link_id: row.id, repo: row.full_name, contact: contact.email, open_in_ui: `${LINK}/contacts` });
  },
);

tool(
  'unlink_contact_repo',
  'Löst eine Repo-Verknüpfung wieder (link_id aus list_contact_repos). Löscht nichts bei GitHub.',
  { link_id: z.number().int() },
  async ({ link_id }) => ok({ deleted: db.deleteContactRepo(link_id) }),
);


// ---- WhatsApp -------------------------------------------------------------
// Lesen geht direkt in die SQLite. Alles, was den Socket anfasst (senden, lesen
// bestätigen, Verlauf nachladen), läuft über HTTP an den Web-Server – der Socket
// lebt nur dort, siehe Kopfkommentar in src/whatsapp.js.

/** HTTP-Aufruf an den Web-Server. Erstes MCP-Tool im Projekt, das das tut. */
async function ui(path, { method = 'GET', body, timeoutMs = 20000 } = {}) {
  let r;
  try {
    r = await fetch(`${UI}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Origin': 'mcp',
        // Der Web-Server verlangt seit der Anmeldepflicht einen Ausweis. Das
        // Service-Token liegt verschlüsselt in derselben SQLite-Datei, die sich
        // beide Prozesse teilen – deshalb ohne Konfiguration.
        Authorization: `Bearer ${getServiceToken()}`,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error(
      `Web-Server nicht erreichbar (${UI}). WhatsApp läuft ausschließlich im Web-Server-Prozess – `
      + 'bitte "npm start" starten oder den Launcher auf http://localhost:3999 nutzen.');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

tool(
  'list_wa_accounts',
  'WhatsApp-Konten mit Live-Status (verbunden, wartet auf Kopplung, abgemeldet …). '
  + 'Fragt den Web-Server; ist der aus, kommt der zuletzt gespeicherte Stand mit live=false.',
  {},
  async () => {
    try { return ok(await ui('/api/whatsapp/accounts')); }
    catch { return ok(db.listWaAccounts().map(a => ({ ...a, live: false, note: 'Web-Server nicht erreichbar – Stand aus der Datenbank' }))); }
  },
);

tool(
  'list_wa_chats',
  'WhatsApp-Chats, neueste zuerst. Ohne Nachrichtentexte – nur der letzte Ausschnitt je Chat. '
  + 'Die chat_id ist der Schlüssel für list_wa_messages und send_wa_message.',
  {
    account_id: z.number().int().optional(),
    query: z.string().optional().describe('Sucht in Chat-Namen'),
    limit: z.number().int().optional().default(30),
  },
  async ({ account_id, query, limit }) => ok(
    db.listWaChats({ waAccountId: account_id ?? null, query: query ?? null, limit })
      .map(c => ({
        chat_id: c.id,
        name: c.name || c.jid.split('@')[0],
        jid: c.jid,
        is_group: !!c.is_group,
        participant_count: c.participant_count ?? null,
        unread: c.unread,
        last_message_at: c.last_message_ts ? new Date(c.last_message_ts * 1000).toISOString() : null,
        last_snippet: c.last_snippet,
        linked_contact_email: c.contact_email || null,
        open_in_ui: `${LINK}/whatsapp`,
      }))),
);

tool(
  'get_wa_chat',
  'Ein WhatsApp-Chat im Detail. Bei Gruppen mit Betreff und Teilnehmerliste – nützlich, '
  + 'um vor dem Antworten zu wissen, wer mitliest.',
  { chat_id: z.number().int() },
  async ({ chat_id }) => {
    const c = db.getWaChat(chat_id);
    if (!c) return ok({ error: `Kein Chat mit der ID ${chat_id}`, hint: 'Erst list_wa_chats aufrufen.' });
    const participants = db.waChatParticipants(c);
    return ok({
      chat_id: c.id,
      name: c.name || c.jid.split('@')[0],
      jid: c.jid,
      is_group: !!c.is_group,
      unread: c.unread,
      last_message_at: c.last_message_ts ? new Date(c.last_message_ts * 1000).toISOString() : null,
      linked_contact: c.contact_email ? { id: c.contact_id, email: c.contact_email, name: c.contact_name } : null,
      participant_count: c.participant_count ?? (c.is_group ? null : 1),
      participants: participants.map(p => ({ jid: p.jid, phone: p.phone, admin: p.admin })),
      participants_synced_at: c.meta_synced_at,
      note: c.is_group && !c.meta_synced_at
        ? 'Teilnehmer noch nicht abgefragt – das passiert automatisch beim nächsten Empfang in dieser Gruppe.'
        : undefined,
      open_in_ui: `${LINK}/whatsapp`,
    });
  },
);

tool(
  'list_wa_messages',
  'Nachrichten eines Chats, neueste zuerst. Lange Texte sind gekürzt – den vollen Text '
  + 'liefert get_wa_message. Mit before_ts (Unix-Sekunden) weiter zurückblättern.',
  {
    chat_id: z.number().int(),
    limit: z.number().int().optional().default(50),
    before_ts: z.number().int().optional(),
  },
  async ({ chat_id, limit, before_ts }) => {
    const chat = db.getWaChat(chat_id);
    if (!chat) return ok({ error: `Kein Chat mit der ID ${chat_id}`, hint: 'Erst list_wa_chats aufrufen.' });
    return ok({
      chat: { chat_id: chat.id, name: chat.name, jid: chat.jid, is_group: !!chat.is_group },
      messages: db.listWaMessages({ chatId: chat_id, limit, beforeTs: before_ts ?? null }).map(m => ({
        id: m.id,
        at: new Date(m.ts * 1000).toISOString(),
        from_me: !!m.from_me,
        sender: m.from_me ? 'ich' : (m.sender_name || m.sender_jid),
        type: m.type,
        text: m.body ? String(m.body).slice(0, 500) : m.snippet,
        truncated: !!(m.body && m.body.length > 500),
        media: m.media_mime ? { mime: m.media_mime, filename: m.media_filename, downloaded: !!m.media_downloaded } : null,
        transcript: m.type === 'audio' ? (m.transcript_status || 'none') : undefined,
        status: m.status,
        origin: m.origin,
      })),
      open_in_ui: `${LINK}/whatsapp`,
    });
  },
);

tool(
  'get_wa_message',
  'Eine einzelne WhatsApp-Nachricht mit vollem Text.',
  { id: z.number().int() },
  async ({ id }) => {
    const m = db.getWaMessage(id);
    if (!m) return ok({ error: 'Nachricht nicht gefunden' });
    const { raw, ...rest } = m;
    return ok({ ...rest, at: new Date(m.ts * 1000).toISOString(), open_in_ui: `${LINK}/whatsapp` });
  },
);

tool(
  'search_wa_messages',
  'Durchsucht die Texte aller gespeicherten WhatsApp-Nachrichten.',
  {
    query: z.string(),
    account_id: z.number().int().optional(),
    limit: z.number().int().optional().default(30),
  },
  async ({ query, account_id, limit }) => ok(
    db.searchWaMessages({ query, waAccountId: account_id ?? null, limit }).map(m => ({
      id: m.id, chat_id: m.chat_id, chat: m.chat_name || m.chat_jid,
      at: new Date(m.ts * 1000).toISOString(), from_me: !!m.from_me, text: m.snippet,
    }))),
);

tool(
  'list_wa_contacts',
  'WhatsApp-Kontakte. contact_id/contact_email zeigen, ob eine Verknüpfung ins Adressbuch besteht.',
  {
    account_id: z.number().int().optional(),
    query: z.string().optional(),
    limit: z.number().int().optional().default(50),
  },
  async ({ account_id, query, limit }) => ok(
    db.listWaContacts({ waAccountId: account_id ?? null, query: query ?? null, limit })
      .map(c => ({
        wa_contact_id: c.id, jid: c.jid, phone: c.phone,
        name: c.name || c.push_name, is_group: !!c.is_group,
        contact_id: c.contact_id, contact_email: c.contact_email || null,
      }))),
);

tool(
  'send_wa_message',
  'SENDET SOFORT eine WhatsApp-Nachricht an einen echten Menschen. Es gibt keine Vorschau, '
  + 'kein Zurück und keine Rückfrage beim Nutzer – anders als bei Mail, wo nur ein Entwurf entsteht. '
  + 'Nur benutzen, wenn Empfänger UND Wortlaut ausdrücklich bestätigt sind; im Zweifel den Text '
  + 'vorschlagen und über open_in_ui den Nutzer selbst senden lassen. Kein Massenversand – '
  + 'WhatsApp sperrt Nummern dafür dauerhaft.',
  {
    chat_id: z.number().int().optional().describe('Aus list_wa_chats – der übliche Weg'),
    to: z.string().optional().describe('Telefonnummer, nur wenn es noch keinen Chat gibt'),
    account_id: z.number().int().optional().describe('Nötig, wenn nur `to` angegeben wird'),
    text: z.string(),
    quote_wa_id: z.string().optional().describe('Auf diese Nachricht antworten'),
  },
  async ({ chat_id, to, account_id, text, quote_wa_id }) => {
    try {
      if (chat_id) {
        return ok({ ...await ui(`/api/whatsapp/chats/${chat_id}/messages`, {
          method: 'POST', body: { text, quote_wa_id },
        }), open_in_ui: `${LINK}/whatsapp` });
      }
      if (!to || !account_id) return ok({ error: 'chat_id angeben – oder to zusammen mit account_id' });
      return ok({ ...await ui(`/api/whatsapp/accounts/${account_id}/messages`, {
        method: 'POST', body: { to, text },
      }), open_in_ui: `${LINK}/whatsapp` });
    } catch (e) {
      return ok({ error: e.message, open_in_ui: `${LINK}/whatsapp` });
    }
  },
);

// Medien: die Datei muss als Inhalt mitkommen (base64), als Adresse (url, lädt
// der Web-Server selbst) oder per path – letzteres nur, wo die Richtlinie
// Dateizugriff erlaubt (stdio auf demselben Rechner oder MCP_FILES_DIR), genau
// wie bei Mail-Anhängen. Über HTTP sieht dieser Server den Rechner des Clients nicht.
const WA_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
const WA_MIME_EXTRA = {
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.aac': 'audio/aac',
  '.mov': 'video/quicktime', '.webm': 'video/webm', '.3gp': 'video/3gpp',
};
const waMimeForName = name => WA_MIME_EXTRA[path.extname(name || '').toLowerCase()] || mimeForName(name || '');

tool(
  'send_wa_media',
  'SENDET SOFORT ein Bild, Video, eine Datei oder Audio per WhatsApp an einen echten Menschen. Keine '
  + 'Vorschau, kein Zurück, keine Rückfrage beim Nutzer. Nur benutzen, wenn Empfänger, Datei UND '
  + 'Bildunterschrift ausdrücklich bestätigt sind. Die Datei kommt als base64 (mit filename), als url '
  + '(der Server lädt sie selbst, nur öffentliche https-Adressen) oder als path – path geht nur, wenn '
  + 'dieser Server auf demselben Rechner läuft bzw. MCP_FILES_DIR freigegeben ist. Grenzen: Bild/Audio '
  + '16 MB, Video 64 MB, Datei 100 MB; base64 über MCP-HTTP zusätzlich durch MCP_MAX_BODY (30 MB) begrenzt. '
  + 'Videos sollten MP4 (H.264) sein, sonst lieber als Datei (kind=document).',
  {
    chat_id: z.number().int().describe('Aus list_wa_chats'),
    base64: z.string().optional().describe('Dateiinhalt base64-kodiert (dann filename angeben)'),
    url: z.string().optional().describe('Alternative: öffentliche https-Adresse, die der Server herunterlädt'),
    path: z.string().optional().describe('Alternative: Pfad auf dem Rechner DIESES Servers (nur lokal oder in MCP_FILES_DIR)'),
    filename: z.string().optional().describe('Dateiname beim Empfänger (wichtig bei Dokumenten)'),
    mime: z.string().optional().describe('Standard: aus filename abgeleitet bzw. vom Download'),
    caption: z.string().optional().describe('Bildunterschrift (Bild, Video, Dokument)'),
    kind: z.enum(['image', 'video', 'document', 'audio', 'voice']).optional()
      .describe('Standard: aus dem MIME-Typ (JPEG/PNG/WebP → image, MP4 → video, audio/* → audio, sonst document). '
        + 'voice = als Sprachnachricht umwandeln'),
  },
  async ({ chat_id, base64, url, path: filePath, filename, mime, caption, kind }) => {
    try {
      const body = { filename, mime, caption, kind };
      if (base64) {
        body.base64 = base64;
      } else if (filePath) {
        const file = resolveAttachmentPath(filePath);
        if (!fs.existsSync(file)) throw new Error(`Datei nicht gefunden: ${shownPath(file)}`);
        const stat = fs.statSync(file);
        if (!stat.isFile()) throw new Error(`Keine reguläre Datei: ${shownPath(file)}`);
        if (stat.size > WA_MEDIA_MAX_BYTES) throw new Error(`Zu groß (${(stat.size / 1048576).toFixed(1)} MB, max. 100 MB): ${shownPath(file)}`);
        body.base64 = fs.readFileSync(file).toString('base64');
        body.filename = filename || path.basename(file);
      } else if (url) {
        body.url = url;
      } else {
        return ok({ error: 'base64, url oder path angeben' });
      }
      if (!body.mime && body.filename) body.mime = waMimeForName(body.filename);
      const r = await ui(`/api/whatsapp/chats/${chat_id}/media`, { method: 'POST', body, timeoutMs: 5 * 60_000 });
      return ok({ ...r, open_in_ui: `${LINK}/whatsapp` });
    } catch (e) {
      return ok({ error: e.message, open_in_ui: `${LINK}/whatsapp` });
    }
  },
);

tool(
  'send_wa_voice',
  'SENDET SOFORT eine WhatsApp-Sprachnachricht: der Text wird mit der GEKLONTEN STIMME des Nutzers '
  + 'vorgelesen – der Empfänger hört also den Nutzer selbst sprechen. Keine Vorschau, kein Zurück. Nur '
  + 'benutzen, wenn Empfänger UND exakter Wortlaut ausdrücklich bestätigt sind, und nie, um sich als '
  + 'der Nutzer auszugeben, wo er das nicht will. Höchstens 1500 Zeichen; die Erzeugung dauert je nach '
  + 'Länge und GPU zwischen Sekunden und gut zwei Minuten. Der Text steht danach als Transkript an der Nachricht.',
  {
    chat_id: z.number().int().describe('Aus list_wa_chats'),
    text: z.string().describe('Wortlaut, der vorgelesen wird – so schreiben, wie man spricht'),
    profile_id: z.string().optional().describe('Anderes Stimmprofil als VOICE_PROFILE_ID'),
    language: z.string().optional().describe('Sprachcode, Standard de'),
  },
  async ({ chat_id, text, profile_id, language }) => {
    try {
      const r = await ui(`/api/whatsapp/chats/${chat_id}/voice`, {
        method: 'POST', body: { text, profile_id, language }, timeoutMs: 5 * 60_000,
      });
      return ok({ ...r, open_in_ui: `${LINK}/whatsapp` });
    } catch (e) {
      return ok({ error: e.message, open_in_ui: `${LINK}/whatsapp` });
    }
  },
);

const schedView = r => ({
  scheduled_id: r.id, chat_id: r.chat_id, chat: r.chat_name || r.chat_jid,
  send_at: new Date(r.send_at * 1000).toISOString(), status: r.status,
  text: r.text, note: r.note, origin: r.origin, error: r.error || null,
  sent_at: r.sent_at || null, wa_id: r.wa_id || null,
});

tool(
  'schedule_wa_message',
  'PLANT eine WhatsApp-Nachricht: Text jetzt, Versand zu einem Zeitpunkt in der Zukunft. Der Web-Server '
  + 'schickt sie dann von selbst (er muss zu dem Zeitpunkt laufen und das Konto verbunden sein). Bis dahin '
  + 'lässt sie sich mit cancel_wa_scheduled zurückziehen oder in der Oberfläche ändern. Dieselben Regeln wie '
  + 'send_wa_message: Empfänger und Wortlaut müssen vom Nutzer bestätigt sein.',
  {
    chat_id: z.number().int().describe('Aus list_wa_chats'),
    text: z.string(),
    send_at: z.string().describe('ISO-8601 mit Zeitzone, z.B. 2026-09-11T18:00:00+02:00 – oder Unix-Sekunden'),
    note: z.string().optional().describe('Merkzettel für den Nutzer, z.B. "Freitag: nach ihrer Woche fragen"'),
  },
  async ({ chat_id, text, send_at, note }) => {
    try {
      const row = await ui(`/api/whatsapp/chats/${chat_id}/scheduled`, {
        method: 'POST', body: { text, send_at, note },
      });
      return ok({ ...schedView(row), open_in_ui: `${LINK}/whatsapp` });
    } catch (e) {
      return ok({ error: e.message, open_in_ui: `${LINK}/whatsapp` });
    }
  },
);

tool(
  'list_wa_scheduled',
  'Geplante WhatsApp-Nachrichten: offene zuerst (nach Sendezeit), danach die zuletzt gesendeten, '
  + 'gescheiterten und zurückgezogenen.',
  {
    chat_id: z.number().int().optional(),
    account_id: z.number().int().optional(),
    status: z.enum(['pending', 'sent', 'failed', 'cancelled']).optional(),
    limit: z.number().int().optional().default(50),
  },
  async ({ chat_id, account_id, status, limit }) => ok(
    db.listWaScheduled({ chatId: chat_id ?? null, waAccountId: account_id ?? null, status: status ?? null, limit })
      .map(schedView)),
);

tool(
  'cancel_wa_scheduled',
  'Zieht eine geplante WhatsApp-Nachricht zurück, solange sie noch nicht gesendet ist.',
  { scheduled_id: z.number().int() },
  async ({ scheduled_id }) => {
    try { return ok(schedView(await ui(`/api/whatsapp/scheduled/${scheduled_id}`, { method: 'DELETE' }))); }
    catch (e) { return ok({ error: e.message }); }
  },
);

tool(
  'merge_wa_chats',
  'Führt zwei Einzelchats derselben Person zusammen – typisch, wenn WhatsApp jemanden einmal unter der '
  + 'Nummer (…@s.whatsapp.net) und einmal unter einer @lid-Kennung führt. Nachrichten, Name und Verknüpfung '
  + 'wandern in den Ziel-Chat, der Quell-Chat verschwindet, die Zuordnung wird gemerkt. Nur mit Bestätigung '
  + 'des Nutzers – ein falscher Merge vermischt zwei fremde Gespräche.',
  {
    chat_id: z.number().int().describe('Quell-Chat, der aufgelöst wird'),
    into_chat_id: z.number().int().describe('Ziel-Chat, meist der mit der Telefonnummer'),
  },
  async ({ chat_id, into_chat_id }) => {
    try {
      const r = await ui(`/api/whatsapp/chats/${chat_id}/merge`, { method: 'POST', body: { into_chat_id } });
      return ok({ merged: true, moved_messages: r.moved, chat_id: r.chat?.id, jid: r.chat?.jid, name: r.chat?.name, open_in_ui: `${LINK}/whatsapp` });
    } catch (e) { return ok({ error: e.message }); }
  },
);

tool(
  'transcribe_wa_message',
  'Sprachnachricht in Text (Whisper). Läuft automatisch für neue Sprachnachrichten, wenn ein '
  + 'Transkriptions-Dienst konfiguriert ist; hiermit lässt sich eine einzelne sofort nachholen. '
  + 'Der Text steht danach in text/body der Nachricht.',
  { message_id: z.number().int() },
  async ({ message_id }) => {
    try {
      const m = await ui(`/api/whatsapp/messages/${message_id}/transcribe`, { method: 'POST', timeoutMs: 6 * 60_000 });
      return ok({ message_id: m.id, status: m.transcript_status, text: m.transcript, error: m.transcript_error || null });
    } catch (e) { return ok({ error: e.message }); }
  },
);

tool(
  'mark_wa_chat_read',
  'Setzt einen Chat auf gelesen und schickt Lesebestätigungen.',
  { chat_id: z.number().int() },
  async ({ chat_id }) => {
    try { return ok(await ui(`/api/whatsapp/chats/${chat_id}/read`, { method: 'POST' })); }
    catch (e) { return ok({ error: e.message }); }
  },
);

tool(
  'sync_wa_history',
  'Versucht, ältere Nachrichten eines Chats nachzuladen. Wichtig: WhatsApp liefert Verlauf nur, '
  + 'soweit das Telefon ihn hergibt – 50 Nachrichten pro Anfrage, mit Wartezeiten, manchmal gar nichts. '
  + 'complete=false heißt: mehr war gerade nicht zu holen.',
  {
    chat_id: z.number().int(),
    days: z.number().int().optional().default(90),
    max_rounds: z.number().int().optional().default(10),
  },
  async ({ chat_id, days, max_rounds }) => {
    try { return ok(await ui(`/api/whatsapp/chats/${chat_id}/backfill`, { method: 'POST', body: { days, max_rounds }, timeoutMs: 180000 })); }
    catch (e) { return ok({ error: e.message }); }
  },
);

tool(
  'link_wa_contact',
  'Verknüpft eine WhatsApp-Identität mit einem Kontakt aus dem Adressbuch – danach gehören '
  + 'Mailverlauf und WhatsApp-Verlauf sichtbar zusammen.',
  {
    wa_contact_id: z.number().int().describe('Aus list_wa_contacts'),
    contact_id: z.number().int().optional(),
    email: z.string().optional().describe('Alternativ: Kontakt über die Adresse (wird ggf. angelegt)'),
  },
  async ({ wa_contact_id, contact_id, email }) => {
    const contact = contact_id ? db.getContactById(contact_id) : (email ? db.upsertContact(email) : null);
    if (!contact) throw new Error('contact_id oder email angeben');
    return ok({ ...db.linkWaContact(wa_contact_id, contact.id), contact_email: contact.email });
  },
);

  // Kontakt-Kontext, Schreibstile, Vermeiden-Regeln – liegen in einer eigenen Datei.
  registerContextTools({ tool, ok, UI: LINK });
  // Brain: Markdown-Wissen (eigenes Set /mcp/brain).
  registerBrainTools({ tool, ok, UI: LINK, uploadOwner });

// ===========================================================================
// Vervollständigung: alles, was die Oberfläche kann, kann der KI-Client auch.
// Bewusst NICHT dabei: Benutzer/Anmeldung und GitHub-Token anlegen – dort würden
// Zugangsdaten durch den Modell-Kontext laufen. Das bleibt der Oberfläche.
// ===========================================================================

tool(
  'remove_recipients',
  'Entfernt einzelne Empfänger aus einem Entwurf – per recipient_id oder per Adresse. '
  + 'Ohne beides und mit all=true werden alle entfernt. Bisher ging nur „alle oder keiner".',
  {
    draft_id: z.number().int(),
    recipient_ids: z.array(z.number().int()).optional(),
    emails: z.array(z.string()).optional(),
    all: z.boolean().optional().default(false),
  },
  async ({ draft_id, recipient_ids = [], emails = [], all }) => {
    if (!db.getDraft(draft_id)) throw new Error(`Entwurf ${draft_id} nicht gefunden`);
    if (all) {
      const before = db.getRecipients(draft_id).length;
      db.clearRecipients(draft_id);
      return ok({ removed: before, remaining: 0, open_in_ui: draftLink(draft_id) });
    }
    if (!recipient_ids.length && !emails.length) {
      throw new Error('recipient_ids, emails oder all=true angeben');
    }
    const removed = db.removeRecipients(draft_id, { ids: recipient_ids, emails });
    return ok({ removed, remaining: db.getRecipients(draft_id).length, open_in_ui: draftLink(draft_id) });
  },
);

tool(
  'preflight_draft',
  'Prüft einen Entwurf VOR dem Versand: unaufgelöste Platzhalter, doppelte Adressen, fehlender '
  + 'Account/Betreff, Anhangsgröße, ob ein Testversand lief. Genau diese Prüfung blockiert auch '
  + 'den Versand – wer sie vorher aufruft, weiß, woran es hakt.',
  { id: z.number().int() },
  async ({ id }) => ok(preflightDraft(id)),
);

tool(
  'get_delivery_status',
  'Was ist nach dem Versand passiert? Zählt Zustellung, Öffnungen und Unzustellbarkeit je Entwurf '
  + 'und listet die Empfänger mit Zustand. Achtung: „gesendet" heißt nur, dass der SMTP-Server '
  + 'angenommen hat. Öffnungen sind eine Untergrenze (blockierte Bilder zählen nie).',
  {
    draft_id: z.number().int(),
    only: z.enum(['all', 'opened', 'bounced', 'failed']).optional().default('all'),
  },
  async ({ draft_id, only }) => {
    if (!db.getDraft(draft_id)) throw new Error(`Entwurf ${draft_id} nicht gefunden`);
    const stats = db.trackingStats(draft_id);
    const rows = db.getRecipients(draft_id)
      .filter(r => only === 'all'
        || (only === 'opened' && r.opened_at)
        || (only === 'bounced' && r.bounced_at)
        || (only === 'failed' && r.status === 'failed'))
      .map(r => ({
        recipient_id: r.id, email: r.email, kind: r.kind, status: r.status,
        sent_at: r.sent_at, opened_at: r.opened_at, open_count: r.open_count || 0,
        bounced_at: r.bounced_at, bounce_type: r.bounce_type, bounce_code: r.bounce_code,
        bounce_reason: r.bounce_reason, error: r.error,
      }));
    return ok({ ...stats, recipients: rows, open_in_ui: `${LINK}/outbox` });
  },
);

tool(
  'set_tracking',
  'Schaltet die Öffnungs-Messung global ein oder aus (Zählpixel in gesendeten Mails). '
  + 'Braucht eine von außen erreichbare Adresse (MAIL_PUBLIC_URL) – ohne sie wird kein Pixel '
  + 'eingebaut. Je Entwurf lässt sich das mit update_draft(track_opens) überschreiben. '
  + 'Die Messung ist personenbezogen: nur einschalten, wenn der Nutzer das will.',
  { track_opens: z.boolean() },
  async ({ track_opens }) => {
    db.setSettings({ track_opens: track_opens ? '1' : '0' });
    return ok({
      track_opens,
      public_url: trackingBaseUrl() || null,
      reachable: trackingReachable(),
      note: trackingReachable() ? undefined
        : 'Ohne erreichbare MAIL_PUBLIC_URL wird trotz Einstellung kein Pixel eingebaut.',
    });
  },
);

tool(
  'update_contact',
  'Ändert einen Kontakt: Name, Firma, Telefon, Notiz und eigene Variablen (vars). '
  + 'Die Variablen eines Kontakts gewinnen beim Versand gegen Entwurfs- und Standardwerte.',
  {
    contact_id: z.number().int().optional(),
    email: z.string().optional().describe('Alternativ zur contact_id'),
    name: z.string().optional(),
    company: z.string().optional(),
    phone: z.string().optional(),
    notes: z.string().optional(),
    vars: z.record(z.string()).optional(),
  },
  async ({ contact_id, email, ...patch }) => {
    const c = contact_id ? db.getContactById(contact_id) : (email ? db.getContactByEmail(email) : null);
    if (!c) throw new Error('Kontakt nicht gefunden – contact_id oder email angeben.');
    const updated = db.updateContact(c.id, patch);
    return ok({ id: updated.id, email: updated.email, name: updated.name });
  },
);

tool(
  'remove_contact_from_list',
  'Nimmt einen Kontakt aus einer Liste (der Kontakt selbst bleibt im Adressbuch).',
  { list_id: z.number().int(), contact_id: z.number().int().optional(), email: z.string().optional() },
  async ({ list_id, contact_id, email }) => {
    const c = contact_id ? db.getContactById(contact_id) : (email ? db.getContactByEmail(email) : null);
    if (!c) throw new Error('Kontakt nicht gefunden – contact_id oder email angeben.');
    return ok({ removed: db.removeContactFromList(list_id, c.id) });
  },
);

tool(
  'delete_asset',
  'Löscht ein Bild aus der Medien-Bibliothek. Vorsicht: Vorlagen, die es einbinden, zeigen danach '
  + 'ein totes Bild – vorher mit list_templates prüfen, wer es benutzt.',
  { id: z.number().int() },
  async ({ id }) => ok({ deleted: db.deleteAsset(id) }),
);

tool(
  'delete_brand',
  'Löscht eine Marke. Entwürfe behalten die bereits übernommenen Werte – die Marke ist nur die Quelle.',
  { id: z.number().int() },
  async ({ id }) => ok({ deleted: db.deleteBrand(id) }),
);

tool(
  'set_default_brand',
  'Legt fest, welche Marke neue Entwürfe vorbelegt.',
  { id: z.number().int() },
  async ({ id }) => {
    const b = db.setDefaultBrand(id);
    if (!b) throw new Error('Marke nicht gefunden');
    return ok({ id: b.id, name: b.name, is_default: true });
  },
);

tool(
  'list_message_folders',
  'Welche Ordner des Postfachs sind lokal gespeichert, mit Anzahl und Ungelesenen? '
  + 'Der Ordnername ist der Schlüssel für sync_inbox und list_inbox.',
  { account_id: z.number().int().optional() },
  async ({ account_id }) => ok(db.listMessageFolders(account_id ?? null)),
);

tool(
  'set_message_flags',
  'Markiert eine empfangene Mail als gelesen/ungelesen bzw. setzt oder entfernt die Markierung.',
  {
    id: z.number().int(),
    seen: z.boolean().optional(),
    flagged: z.boolean().optional(),
  },
  async ({ id, seen, flagged }) => {
    if (!db.getMessage(id)) throw new Error('Nachricht nicht gefunden');
    if (seen !== undefined) db.setMessageSeen(id, seen);
    if (flagged !== undefined) db.setMessageFlagged(id, flagged);
    const m = db.getMessage(id);
    return ok({ id: m.id, seen: !!m.seen, flagged: !!m.flagged });
  },
);

tool(
  'delete_message',
  'Entfernt eine Mail aus dem LOKALEN Posteingang. Auf dem Mail-Server bleibt sie liegen und '
  + 'kommt beim nächsten Abruf ggf. wieder.',
  { id: z.number().int() },
  async ({ id }) => ok({ deleted: db.deleteMessage(id) }),
);

tool(
  'list_mailboxes',
  'Welche Ordner liegen auf dem MAIL-SERVER? Anders als list_message_folders, das nur die lokal '
  + 'gespeicherten Ordner zeigt. Liefert Pfad, Name, Trennzeichen und specialUse (Posteingang, '
  + 'Gesendet, Entwuerfe, Archiv, Spam, Papierkorb). Der Pfad ist der Schluessel fuer move_messages.',
  { account_id: z.number().int().describe('Account-ID aus list_smtp_accounts (muss IMAP konfiguriert haben)') },
  async ({ account_id }) => {
    const account = db.getAccount(account_id);
    if (!account) return ok({ error: 'Account nicht gefunden' });
    if (!account.imap_host) return ok({ error: 'Kein IMAP-Host konfiguriert' });
    return ok({ account_id, mailboxes: await listMailboxes(account) });
  },
);

tool(
  'create_mailbox',
  'Legt einen Ordner auf dem Mail-Server an, z.B. "Werbung". Verschachtelt wird mit dem '
  + 'Trennzeichen des Servers geschrieben, das list_mailboxes als delimiter ausweist, etwa '
  + '"INBOX/Werbung". Existiert der Ordner schon, passiert nichts.',
  {
    account_id: z.number().int(),
    path: z.string().min(1).describe('Ordnerpfad, z.B. "Werbung" oder "INBOX/Werbung"'),
  },
  async ({ account_id, path: mailboxPath }) => {
    const account = db.getAccount(account_id);
    if (!account) throw new Error('Account nicht gefunden');
    if (!account.imap_host) throw new Error('Kein IMAP-Host konfiguriert');
    return ok(await createMailbox(account, mailboxPath));
  },
);

tool(
  'move_messages',
  'Verschiebt empfangene Mails auf dem MAIL-SERVER in einen anderen Ordner, z.B. Werbung aus dem '
  + 'Posteingang heraus. Anders als delete_message wirkt das auf dem Server und haelt auch beim '
  + 'naechsten Abruf. Die Mails werden dabei aus dem lokalen Posteingang entfernt, weil der Server '
  + 'im Zielordner neue UIDs vergibt; mit sync_inbox auf den Zielordner holt man sie wieder herein. '
  + 'Zielordner vorher mit list_mailboxes pruefen oder create_target=true setzen.',
  {
    ids: z.array(z.number().int()).min(1).max(500).describe('ids aus list_inbox'),
    target: z.string().min(1).describe('Zielordner, z.B. "Werbung"'),
    create_target: z.boolean().optional().default(false)
      .describe('Zielordner anlegen, falls er noch nicht existiert'),
  },
  async ({ ids, target, create_target }) => {
    // Nach Konto und Quellordner buendeln: eine IMAP-Verbindung pro Gruppe statt
    // pro Mail, und ein Zielordner kann je Konto etwas anderes bedeuten.
    const groups = new Map();
    const missing = [];
    for (const id of ids) {
      const m = db.getMessage(id);
      if (!m) { missing.push(id); continue; }
      const key = `${m.account_id}::${m.folder}`;
      if (!groups.has(key)) groups.set(key, { account_id: m.account_id, folder: m.folder, rows: [] });
      groups.get(key).rows.push(m);
    }
    if (!groups.size) return ok({ moved: 0, target, missing, error: 'Keine der ids gefunden' });

    const results = [];
    let moved = 0;
    let createdOnce = false;
    for (const g of groups.values()) {
      const account = db.getAccount(g.account_id);
      if (!account?.imap_host) {
        results.push({ account_id: g.account_id, folder: g.folder, moved: 0, error: 'Kein IMAP-Host konfiguriert' });
        continue;
      }
      try {
        const r = await moveMessages(account, {
          folder: g.folder,
          uids: g.rows.map(m => m.uid),
          target,
          createTarget: create_target && !createdOnce,
        });
        createdOnce = createdOnce || create_target;
        // Erst nach erfolgreichem Verschieben lokal aufraeumen. Schlaegt der Zug
        // fehl, bleibt der lokale Stand so, wie der Server ihn auch sieht.
        for (const m of g.rows) db.deleteMessage(m.id);
        moved += r.moved;
        results.push({ account_id: g.account_id, folder: g.folder, moved: r.moved });
      } catch (e) {
        results.push({ account_id: g.account_id, folder: g.folder, moved: 0, error: e.message });
      }
    }
    return ok({ moved, target, groups: results, missing, inbox_link: `${LINK}/inbox` });
  },
);

tool(
  'reply_to_message',
  'Antwortet auf eine empfangene Mail – als ECHTE Antwort: Betreff mit Re:, Zieladresse aus '
  + 'Reply-To bzw. Absender, Originaltext als Zitat und vor allem die Kopfzeilen In-Reply-To und '
  + 'References, damit die Antwort beim Empfänger im selben Gesprächsfaden hängt. '
  + 'Vorher get_thread lesen, um den bisherigen Verlauf zu kennen. '
  + 'Standardmäßig entsteht nur ein Entwurf, den der Nutzer in der Oberfläche prüft und abschickt. '
  + 'Mit send=true geht die Antwort sofort raus (derselbe Vorflug-Check wie send_draft); das '
  + 'Original wird dann als beantwortet markiert und eine Kopie landet im Ordner „Gesendet".',
  {
    message_id: z.number().int().describe('id aus list_inbox'),
    html: z.string().optional().describe('Antworttext als HTML; ohne Angabe entsteht ein Gerüst'),
    text: z.string().optional().describe('Optionaler Nur-Text-Teil; sonst aus dem HTML erzeugt'),
    subject: z.string().optional().describe('Eigener Betreff; sonst "Re: <Originalbetreff>"'),
    quote: z.boolean().optional().default(true).describe('Original als Zitat anhängen'),
    reply_all: z.boolean().optional().default(false)
      .describe('Auch die übrigen Empfänger der Originalmail auf Cc setzen (ohne die eigene Adresse)'),
    cc: z.array(z.string()).optional().describe('Zusätzliche Cc-Adressen'),
    send: z.boolean().optional().default(false)
      .describe('Sofort senden statt nur einen Entwurf anzulegen – nur auf ausdrücklichen Wunsch'),
    brand_id: z.number().int().nullable().optional()
      .describe('Marke (list_brands). Weglassen = Marke des Postfachs, null = keine'),
    ...signatureShape,
  },
  async ({ message_id, html, text, subject, quote, reply_all, cc, send, signature, signature_html, signature_variant, header_variant, brand_id }) => {
    const { draft, message, to, cc: ccList, threaded } = createReplyDraft(message_id, {
      html: html ?? null, text: text ?? null, subject: subject ?? null,
      quote, replyAll: reply_all, cc: cc || [],
      ...signatureFields({ signature, signature_html, signature_variant, header_variant }),
      ...brandField(brand_id),
    });
    const base = {
      draft_id: draft.id,
      subject: draft.subject,
      to: to.map(a => a.email),
      cc: ccList.map(a => a.email),
      // Sichtbar machen, ob die Antwort wirklich im Faden landet: ohne
      // Message-ID am Original geht das nicht, und das soll der Aufrufer
      // wissen, statt es anzunehmen.
      threaded,
      in_reply_to: draft.in_reply_to,
      ...(threaded ? {} : { note: 'Die Originalmail hat keine Message-ID – die Antwort kann nicht in den Gesprächsfaden eingehängt werden.' }),
      open_in_ui: draftLink(draft.id),
    };
    if (!send) return ok({ ...base, sent: false, hint: 'Zum Abschicken send_draft aufrufen oder reply_to_message mit send=true.' });

    const check = preflightDraft(draft.id);
    if (!check.ok) {
      return ok({
        ...base, sent: false, blocked: true,
        reason: 'Vorflug-Check hat den Versand blockiert',
        blockers: check.blockers, duplicates: check.duplicates, unresolved: check.unresolved,
        hint: 'Entwurf ist angelegt; Ursachen beheben (preflight_draft) und send_draft aufrufen.',
      });
    }
    const result = await sendDraft(draft.id);
    return ok({
      ...base, sent: result.totalSent > 0, status: result.status,
      answered_on_server: result.reply?.answered ?? false,
      copy_in_sent: result.reply?.copied ?? false,
      warnings: check.warnings,
      original: { id: message.id, subject: message.subject, from: message.from_email },
    });
  },
);

tool(
  'verify_imap_account',
  'Prüft die IMAP-Zugangsdaten eines Accounts, ohne Mails zu laden.',
  { id: z.number().int() },
  async ({ id }) => {
    const a = db.getAccount(id);
    if (!a) throw new Error('Account nicht gefunden');
    if (!a.imap_host) throw new Error('Kein IMAP-Host konfiguriert');
    try { await verifyImap(a); return ok({ ok: true }); }
    catch (e) { return ok({ ok: false, error: e.message }); }
  },
);

  return server;
}
