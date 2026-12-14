// Signaturen und Header je Postfach.
//
// Signatur und Header gehören zum Absender, nicht zum Entwurf: Je Postfach
// gibt es bis zu drei Varianten von jedem (HTML + Klartext), eine davon ist
// Standard. Jeder Entwurf bekommt beim Zusammensetzen (Vorschau, Test,
// Versand) die gewählte Variante – auch wenn sie später am Konto geändert
// wird. Ein Entwurf kann sie abschalten ('none'), eine Variante wählen
// ('variant') oder eine eigene setzen ('custom'); ohne Angabe ('auto' bzw.
// NULL) gilt der Standard des Postfachs. Die Absenderdaten ({{from_…}})
// kommen aus sender.js.
//
// Platz: Header oben, Signatur direkt unter dem eigenen Text, bei Antworten
// also VOR dem Zitat. Nur von sender.js abhängig, damit
// frontend/src/lib/signature.ts sie 1:1 spiegeln kann (Live-Vorschau).

import { fillSender, normalizeVariants } from './sender.js';

/** Hülle um die Signatur – Mailprogramme und wir selbst erkennen sie daran. */
export const SIGNATURE_CLASS = 'relay-signature';
/** Hülle um das Zitat einer Antwort (reply.js setzt sie). */
export const QUOTE_CLASS = 'relay-quote';

const QUOTE_START_RE = new RegExp(
  // Markierung (Klasse, auch nachdem ein Editor Attribute umsortiert hat) …
  `<div\\b[^>]*\\bclass=["'][^"']*\\b${QUOTE_CLASS}\\b[^"']*["'][^>]*>`
  // … oder das Zitat älterer Antwort-Entwürfe (vor der Markierung gebaut),
  // auch mit vom Editor umformatiertem style-Attribut.
  + '|<hr\\b[^>]*>\\s*<p\\b[^>]*>\\s*Am ',
  'i',
);

export const SIGNATURE_MODES = ['auto', 'none', 'custom', 'variant'];
export const HEADER_MODES = ['auto', 'none', 'custom', 'variant'];

/**
 * Absender-Platzhalter einsetzen (Kompatibilität: früher nur from_name,
 * from_email, reply_to, account_name – heute alle {{from_…}}-Werte des
 * Postfachs, siehe sender.js).
 */
export function fillAccountPlaceholders(html, account) {
  if (!html) return '';
  return fillSender(html, account, 'html');
}

/** Ist im HTML überhaupt etwas Sichtbares? (leerer TinyMCE-Absatz zählt nicht) */
export function hasContent(html) {
  if (!html) return false;
  if (/<img\b/i.test(html)) return true;
  return String(html).replace(/<[^>]+>/g, '').replace(/&nbsp;|\s/g, '').length > 0;
}

/** Varianten (Signatur oder Header) eines Kontos. */
export function accountVariants(account, kind) {
  return normalizeVariants(kind === 'header' ? account?.headers : account?.signatures);
}

/** Variante nach Slot; ohne Treffer null. */
function variantBySlot(account, kind, slot) {
  if (slot == null) return null;
  return accountVariants(account, kind).find(v => v.slot === Number(slot)) || null;
}

/** Standard-Variante des Kontos (signature_default / header_default). */
export function defaultVariant(account, kind) {
  return variantBySlot(account, kind, kind === 'header' ? account?.header_default : account?.signature_default);
}

const NONE = { html: '', text: '', source: null, variant: null };
const fromVariant = (v, source) => (v && (hasContent(v.html) || v.text.trim())
  ? { html: v.html, text: v.text, source, variant: v.slot, name: v.name }
  : NONE);

/**
 * Welche Signatur gilt für diesen Entwurf? Rohes HTML/Text – die
 * Absender-Platzhalter setzt erst das Zusammensetzen ein (composeDraftHtml).
 *   none     ohne
 *   custom   eigene am Entwurf (signature_html)
 *   variant  Variante signature_variant des Postfachs
 *   auto     Standard-Variante des Postfachs (sofern für neue Mails bzw.
 *            Antworten eingeschaltet)
 * @returns {{ html: string, text: string, source: 'account'|'variant'|'custom'|null, variant: number|null }}
 */
export function resolveSignature(draft, account) {
  const mode = draft?.signature_mode || 'auto';
  if (mode === 'none') return NONE;
  if (mode === 'custom') {
    return hasContent(draft.signature_html)
      ? { html: draft.signature_html, text: '', source: 'custom', variant: null }
      : NONE;
  }
  if (!account) return NONE;
  if (mode === 'variant') {
    const v = variantBySlot(account, 'signature', draft.signature_variant);
    if (v) return fromVariant(v, 'variant');
  }
  const isReply = !!(draft?.reply_message_id || draft?.in_reply_to);
  const enabled = isReply ? account.signature_reply !== 0 : account.signature_new !== 0;
  if (!enabled) return NONE;
  return fromVariant(defaultVariant(account, 'signature'), 'account');
}

/**
 * Welcher Header gilt? Wie die Signatur, aber:
 *   auto     Standard-Header des Postfachs, nur bei neuen Mails (nicht bei
 *            Antworten). Alte Entwürfe mit gespeichertem header_html behalten
 *            ihren Header.
 *   custom   header_html am Entwurf (z. B. per header_template_id gesetzt)
 * @returns {{ html: string, text: string, source: string|null, variant: number|null }}
 */
export function resolveHeader(draft, account) {
  const mode = draft?.header_mode || 'auto';
  if (mode === 'none') return NONE;
  if (mode === 'custom') {
    return hasContent(draft.header_html) ? { html: draft.header_html, text: '', source: 'custom', variant: null } : NONE;
  }
  if (mode === 'variant') {
    const v = variantBySlot(account, 'header', draft.header_variant);
    if (v) return fromVariant(v, 'variant');
  }
  if (mode === 'auto' && hasContent(draft?.header_html)) {
    return { html: draft.header_html, text: '', source: 'custom', variant: null };
  }
  if (!account || draft?.reply_message_id || draft?.in_reply_to) return NONE;
  return fromVariant(defaultVariant(account, 'header'), 'account');
}

/**
 * Altes, im Text eingebettetes Zitat abtrennen (Entwürfe von vor quote.js).
 * @returns {{ body: string, quote: string }}
 */
export function splitQuote(html) {
  const s = String(html || '');
  const m = s.match(QUOTE_START_RE);
  if (!m || m.index == null) return { body: s, quote: '' };
  return { body: s.slice(0, m.index).replace(/\s+$/, ''), quote: s.slice(m.index) };
}

/** Signatur in ihre Hülle packen. */
export function wrapSignature(html) {
  return `<div class="${SIGNATURE_CLASS}">${html}</div>`;
}

/**
 * Signatur in den Inhalt setzen: vor ein vorhandenes Zitat, sonst ans Ende.
 * Steht schon eine Signatur-Hülle im Inhalt (z. B. von Hand eingefügt),
 * passiert nichts – sonst stünde sie doppelt in der Mail.
 */
export function insertSignature(body, signatureHtml) {
  const html = String(body || '');
  if (!signatureHtml) return html;
  if (html.includes(`class="${SIGNATURE_CLASS}"`)) return html;
  const block = wrapSignature(signatureHtml);
  const m = html.match(QUOTE_START_RE);
  if (m && m.index != null) return html.slice(0, m.index) + block + '\n' + html.slice(m.index);
  return html + (html ? '\n' : '') + block;
}
