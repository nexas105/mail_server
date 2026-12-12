// Signaturen je Postfach.
//
// Die Signatur gehört zum Absender, nicht zum Entwurf: Sie steht am Konto,
// und jeder Entwurf mit diesem Konto bekommt sie beim Zusammensetzen
// (Vorschau, Test, Versand) automatisch – auch wenn sie später am Konto
// geändert wird. Ein Entwurf kann sie abschalten ('none') oder eine eigene
// setzen ('custom'); ohne Angabe ('auto' bzw. NULL) gilt das Konto.
//
// Platz: direkt unter dem eigenen Text, bei Antworten also VOR dem Zitat und
// immer vor dem Footer. Die Datei hat keine Abhängigkeiten, damit
// frontend/src/lib/signature.ts sie 1:1 spiegeln kann (Live-Vorschau).

/** Hülle um die Signatur – Mailprogramme und wir selbst erkennen sie daran. */
export const SIGNATURE_CLASS = 'relay-signature';
/** Hülle um das Zitat einer Antwort (reply.js setzt sie). */
export const QUOTE_CLASS = 'relay-quote';

const QUOTE_START_RE = new RegExp(
  // neuer Marker …
  `<div[^>]*class="[^"]*\\b${QUOTE_CLASS}\\b[^"]*"[^>]*>`
  // … oder das Zitat älterer Antwort-Entwürfe (vor dem Marker gebaut).
  + '|<hr\\s*\\/?>\\s*<p style="color:#777;font-size:13px">Am ',
  'i',
);

export const SIGNATURE_MODES = ['auto', 'none', 'custom'];

/**
 * Konto-Platzhalter in der Signatur auflösen. Bewusst vor der
 * Personalisierung: {{from_name}} meint den Absender, nicht den Empfänger,
 * und darf im Vorflug-Check nicht als „offen" auftauchen. Alles andere
 * ({{name}}, {{firma}}, Markenfarben …) bleibt für personalize stehen.
 */
export function fillAccountPlaceholders(html, account) {
  if (!html) return '';
  const values = {
    from_name: account?.from_name || account?.name || '',
    from_email: account?.from_email || '',
    reply_to: account?.reply_to || account?.from_email || '',
    account_name: account?.name || '',
  };
  return String(html).replace(/\{\{\s*(from_name|from_email|reply_to|account_name)\s*\}\}/g, (_, k) => values[k]);
}

/** Ist im HTML überhaupt etwas Sichtbares? (leerer TinyMCE-Absatz zählt nicht) */
export function hasContent(html) {
  if (!html) return false;
  if (/<img\b/i.test(html)) return true;
  return String(html).replace(/<[^>]+>/g, '').replace(/&nbsp;|\s/g, '').length > 0;
}

/**
 * Welche Signatur gilt für diesen Entwurf?
 * @returns {{ html: string, source: 'account'|'custom'|null }}
 */
export function resolveSignature(draft, account) {
  const mode = draft?.signature_mode || 'auto';
  if (mode === 'none') return { html: '', source: null };
  if (mode === 'custom') {
    return hasContent(draft.signature_html)
      ? { html: fillAccountPlaceholders(draft.signature_html, account), source: 'custom' }
      : { html: '', source: null };
  }
  if (!account || !hasContent(account.signature_html)) return { html: '', source: null };
  const isReply = !!(draft?.reply_message_id || draft?.in_reply_to);
  const enabled = isReply ? account.signature_reply !== 0 : account.signature_new !== 0;
  if (!enabled) return { html: '', source: null };
  return { html: fillAccountPlaceholders(account.signature_html, account), source: 'account' };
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
