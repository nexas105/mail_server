// Spiegelt backend/src/signature.js – die Live-Vorschau im Editor muss die
// Signatur genauso setzen wie der Server beim Versand (unter den Text, bei
// Antworten über das Zitat). Ändert sich die Logik dort, hier nachziehen.
import type { Account } from './types';

export const SIGNATURE_CLASS = 'relay-signature';
export const QUOTE_CLASS = 'relay-quote';
export type SignatureMode = 'auto' | 'none' | 'custom';

const QUOTE_START_RE = new RegExp(
  `<div[^>]*class="[^"]*\\b${QUOTE_CLASS}\\b[^"]*"[^>]*>`
  + '|<hr\\s*\\/?>\\s*<p style="color:#777;font-size:13px">Am ',
  'i',
);

type AccountLike = Pick<Account, 'name' | 'from_name' | 'from_email' | 'reply_to'>
  & Partial<Pick<Account, 'signature_html' | 'signature_new' | 'signature_reply'>>;

export function fillAccountPlaceholders(html: string | null | undefined, account?: AccountLike | null): string {
  if (!html) return '';
  const values: Record<string, string> = {
    from_name: account?.from_name || account?.name || '',
    from_email: account?.from_email || '',
    reply_to: account?.reply_to || account?.from_email || '',
    account_name: account?.name || '',
  };
  return html.replace(/\{\{\s*(from_name|from_email|reply_to|account_name)\s*\}\}/g, (_, k: string) => values[k]);
}

export function hasContent(html: string | null | undefined): boolean {
  if (!html) return false;
  if (/<img\b/i.test(html)) return true;
  return html.replace(/<[^>]+>/g, '').replace(/&nbsp;|\s/g, '').length > 0;
}

export function resolveSignature(
  draft: { signature_mode?: string | null; signature_html?: string | null; reply_message_id?: number | null; in_reply_to?: string | null },
  account?: AccountLike | null,
): { html: string; source: 'account' | 'custom' | null } {
  const mode = draft.signature_mode || 'auto';
  if (mode === 'none') return { html: '', source: null };
  if (mode === 'custom') {
    return hasContent(draft.signature_html)
      ? { html: fillAccountPlaceholders(draft.signature_html, account), source: 'custom' }
      : { html: '', source: null };
  }
  if (!account || !hasContent(account.signature_html)) return { html: '', source: null };
  const isReply = !!(draft.reply_message_id || draft.in_reply_to);
  const enabled = isReply ? account.signature_reply !== 0 : account.signature_new !== 0;
  if (!enabled) return { html: '', source: null };
  return { html: fillAccountPlaceholders(account.signature_html, account), source: 'account' };
}

export function insertSignature(body: string, signatureHtml: string): string {
  const html = body || '';
  if (!signatureHtml) return html;
  if (html.includes(`class="${SIGNATURE_CLASS}"`)) return html;
  const block = `<div class="${SIGNATURE_CLASS}">${signatureHtml}</div>`;
  const m = html.match(QUOTE_START_RE);
  if (m && m.index != null) return html.slice(0, m.index) + block + '\n' + html.slice(m.index);
  return html + (html ? '\n' : '') + block;
}

/** Bausteine für den Signatur-Editor: Platzhalter, die das Postfach füllt. */
export const SIGNATURE_PLACEHOLDERS = [
  { key: 'from_name', label: 'Absender-Name' },
  { key: 'from_email', label: 'Absender-Adresse' },
  { key: 'reply_to', label: 'Antwort-Adresse' },
  { key: 'account_name', label: 'Konto-Name' },
];

/** Startpunkt, wenn ein Postfach noch keine Signatur hat. */
export const SIGNATURE_STARTER = `<table cellpadding="0" cellspacing="0" style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#333">
  <tr><td style="padding-top:12px">Viele Grüße</td></tr>
  <tr><td style="padding-top:8px"><strong>{{from_name}}</strong></td></tr>
  <tr><td style="color:#666"><a href="mailto:{{from_email}}" style="color:#666">{{from_email}}</a></td></tr>
</table>`;
