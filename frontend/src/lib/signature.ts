// Spiegelt backend/src/signature.js – die Live-Vorschau im Editor muss Header
// und Signatur genauso setzen wie der Server beim Versand (Header oben,
// Signatur unter den Text, das Zitat einer Antwort immer darunter). Ändert
// sich die Logik dort, hier nachziehen.
import type { Account, Variant } from './types';
import { fillSender } from './sender';

export const SIGNATURE_CLASS = 'relay-signature';
export const QUOTE_CLASS = 'relay-quote';
export type SignatureMode = 'auto' | 'none' | 'custom' | 'variant';
export type HeaderMode = 'auto' | 'none' | 'custom' | 'variant';

const QUOTE_START_RE = new RegExp(
  `<div\\b[^>]*\\bclass=["'][^"']*\\b${QUOTE_CLASS}\\b[^"']*["'][^>]*>`
  + '|<hr\\b[^>]*>\\s*<p\\b[^>]*>\\s*Am ',
  'i',
);

type AccountLike = Pick<Account, 'name' | 'from_name' | 'from_email' | 'reply_to'>
  & Partial<Pick<Account, 'profile' | 'signatures' | 'headers' | 'signature_default' | 'header_default' | 'signature_new' | 'signature_reply'>>;

/** Absender-Platzhalter einsetzen (Kompatibilität zum alten Namen). */
export function fillAccountPlaceholders(html: string | null | undefined, account?: AccountLike | null): string {
  return fillSender(html || '', account, 'html');
}

export function hasContent(html: string | null | undefined): boolean {
  if (!html) return false;
  if (/<img\b/i.test(html)) return true;
  return html.replace(/<[^>]+>/g, '').replace(/&nbsp;|\s/g, '').length > 0;
}

type Resolved = { html: string; text: string; source: 'account' | 'variant' | 'custom' | null; variant: number | null; name?: string };
const NONE: Resolved = { html: '', text: '', source: null, variant: null };

const bySlot = (list: Variant[] | undefined, slot: number | null | undefined) =>
  slot == null ? null : (list ?? []).find(v => v.slot === Number(slot)) ?? null;
const fromVariant = (v: Variant | null, source: Resolved['source']): Resolved =>
  v && (hasContent(v.html) || v.text.trim()) ? { html: v.html, text: v.text, source, variant: v.slot, name: v.name } : NONE;

export function resolveSignature(
  draft: { signature_mode?: string | null; signature_html?: string | null; signature_variant?: number | null; reply_message_id?: number | null; in_reply_to?: string | null },
  account?: AccountLike | null,
): Resolved {
  const mode = draft.signature_mode || 'auto';
  if (mode === 'none') return NONE;
  if (mode === 'custom') {
    return hasContent(draft.signature_html) ? { html: draft.signature_html!, text: '', source: 'custom', variant: null } : NONE;
  }
  if (!account) return NONE;
  if (mode === 'variant') {
    const v = bySlot(account.signatures, draft.signature_variant);
    if (v) return fromVariant(v, 'variant');
  }
  const isReply = !!(draft.reply_message_id || draft.in_reply_to);
  const enabled = isReply ? account.signature_reply !== 0 : account.signature_new !== 0;
  if (!enabled) return NONE;
  return fromVariant(bySlot(account.signatures, account.signature_default), 'account');
}

export function resolveHeader(
  draft: { header_mode?: string | null; header_html?: string | null; header_variant?: number | null; reply_message_id?: number | null; in_reply_to?: string | null },
  account?: AccountLike | null,
): Resolved {
  const mode = draft.header_mode || 'auto';
  if (mode === 'none') return NONE;
  if (mode === 'custom') {
    return hasContent(draft.header_html) ? { html: draft.header_html!, text: '', source: 'custom', variant: null } : NONE;
  }
  if (mode === 'variant') {
    const v = bySlot(account?.headers, draft.header_variant);
    if (v) return fromVariant(v, 'variant');
  }
  if (mode === 'auto' && hasContent(draft.header_html)) return { html: draft.header_html!, text: '', source: 'custom', variant: null };
  if (!account || draft.reply_message_id || draft.in_reply_to) return NONE;
  return fromVariant(bySlot(account.headers, account.header_default), 'account');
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
