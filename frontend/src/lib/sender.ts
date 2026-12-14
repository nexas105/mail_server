// Spiegelt backend/src/sender.js – Absenderdaten ({{from_…}}) und bedingte
// Abschnitte ({{#feld}}…{{/feld}}, {{^feld}}…{{/feld}}). Die Live-Vorschau im
// Editor muss genau so rechnen wie der Server beim Versand. Ändert sich die
// Logik dort, hier nachziehen.
import type { Variant } from './types';

type AccountLike = {
  name?: string | null; from_name?: string | null; from_email?: string | null; reply_to?: string | null;
  profile?: Record<string, string> | null;
  /** Firmendaten der Marke (Rückfall für leere eigene Felder), siehe brandProfile. */
  brand_profile?: Record<string, string> | null;
};

export const MAX_VARIANTS = 3;
export const isSenderKey = (k: string) => k.startsWith('from_') || k === 'reply_to' || k === 'account_name';

const filled = (v: unknown) => v != null && String(v).trim() !== '';
const withScheme = (u: string) => (/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : 'https://' + u.replace(/^\/+/, ''));
const bareHost = (u: string) => u.replace(/^https?:\/\//i, '').replace(/\/+$/, '');

export function normalizeProfile(p: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p || {})) {
    const key = k.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]*$/.test(key) || v == null) continue;
    const val = String(v).trim();
    if (val) out[key] = val.slice(0, 2000);
  }
  return out;
}

export function senderVars(account?: AccountLike | null): Record<string, string> {
  // Firmendaten der Marke des Postfachs füllen leere eigene Felder (eigene Angaben gewinnen).
  const p = { ...normalizeProfile(account?.brand_profile), ...normalizeProfile(account?.profile) };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) out['from_' + k] = v;
  out.from_name = p.name || account?.from_name || account?.name || '';
  out.from_email = p.email || account?.from_email || '';
  if (p.website) { out.from_website = bareHost(p.website); out.from_website_url = withScheme(p.website); }
  for (const k of ['impressum_url', 'datenschutz_url']) if (p[k]) out['from_' + k] = withScheme(p[k]);
  for (const k of ['telefon', 'mobil']) if (p[k]) out[`from_${k}_link`] = p[k].replace(/[^\d+]/g, '');
  out.from_absender = p.firma || out.from_name;
  if (p.impressum_url || p.datenschutz_url) out.from_hat_rechtliches = '1';
  out.reply_to = account?.reply_to || account?.from_email || '';
  out.account_name = account?.name || '';
  return out;
}

const SECTION_RE = /\{\{\s*([#^])\s*([\w.]+)\s*\}\}([\s\S]*?)\{\{\s*\/\s*\2\s*\}\}/;

export function applySections(str: string, vars: Record<string, string>, only: ((k: string) => boolean) | null = null): string {
  if (!str) return str;
  const out = String(str);
  if (!/\{\{\s*[#^]/.test(out)) return out;
  let rest = out, done = '';
  for (let guard = 0; guard < 1000; guard++) {
    const m = rest.match(SECTION_RE);
    if (!m || m.index == null) break;
    const [whole, kind, key, inner] = m;
    const before = rest.slice(0, m.index);
    if (only && !only(key)) {
      const open = whole.slice(0, whole.indexOf('}}') + 2);
      done += before + open;
      rest = rest.slice(m.index + open.length);
      continue;
    }
    const on = filled(vars?.[key]);
    done += before + ((kind === '#' ? on : !on) ? applySections(inner, vars, only) : '');
    rest = rest.slice(m.index + whole.length);
  }
  return done + rest;
}

const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function fillSender(str: string, account?: AccountLike | null, mode: 'html' | 'text' = 'html'): string {
  if (!str) return '';
  const values = senderVars(account);
  const fmt = (v: string) => (mode === 'html' ? escHtml(v).replace(/\r?\n/g, '<br>') : v);
  return applySections(str, values, isSenderKey)
    .replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, k: string) => (isSenderKey(k) ? fmt(values[k] ?? '') : m));
}

/** Platzhalter-Chips für Signatur-/Header-Editor. */
/**
 * Klick-Liste „Eigene Angabe einfügen": Beschriftung für Menschen, dahinter
 * der Platzhalter. Optionale Felder werden gleich so eingefügt, dass sie samt
 * Beschriftung verschwinden, wenn sie leer sind ({{#feld}}…{{/feld}}).
 */
export const SENDER_PLACEHOLDERS: { key: string; label: string; snippet: string }[] = [
  { key: 'from_name', label: 'Name', snippet: '{{from_name}}' },
  { key: 'from_rolle', label: 'Position', snippet: '{{#from_rolle}}{{from_rolle}}{{/from_rolle}}' },
  { key: 'from_firma', label: 'Firma', snippet: '{{#from_firma}}{{from_firma}}{{/from_firma}}' },
  { key: 'from_absender', label: 'Firma, sonst Name', snippet: '{{from_absender}}' },
  { key: 'from_email', label: 'E-Mail', snippet: '{{from_email}}' },
  { key: 'from_telefon', label: 'Telefon', snippet: '{{#from_telefon}}Tel. {{from_telefon}}{{/from_telefon}}' },
  { key: 'from_mobil', label: 'Mobil', snippet: '{{#from_mobil}}Mobil {{from_mobil}}{{/from_mobil}}' },
  { key: 'from_adresse', label: 'Anschrift', snippet: '{{#from_adresse}}{{from_adresse}}{{/from_adresse}}' },
  { key: 'from_website', label: 'Website', snippet: '{{#from_website}}{{from_website}}{{/from_website}}' },
  { key: 'from_impressum_url', label: 'Impressum-Link', snippet: '{{#from_impressum_url}}{{from_impressum_url}}{{/from_impressum_url}}' },
  { key: 'from_datenschutz_url', label: 'Datenschutz-Link', snippet: '{{#from_datenschutz_url}}{{from_datenschutz_url}}{{/from_datenschutz_url}}' },
];

/** Platzhalter für Empfänger-Werte (Mail-Vorlagen). */
export const RECIPIENT_PLACEHOLDERS: { key: string; label: string; snippet: string }[] = [
  { key: 'name', label: 'Name des Empfängers', snippet: '{{name}}' },
  { key: 'email', label: 'E-Mail des Empfängers', snippet: '{{email}}' },
];

/** Wo eine Signatur sitzt – spiegelt POSITIONS/detectPosition in sender.js. */
export type Position = 'inline' | 'footer';
export const POSITION_LABEL: Record<Position, string> = {
  inline: 'Unter dem Text',
  footer: 'Als Fußzeile in voller Breite',
};
export function detectPosition(html: string | null | undefined): Position {
  return /<table\b[^>]*(?:\bwidth\s*=\s*["']?100%|width\s*:\s*100%)/i.test(String(html || '')) ? 'footer' : 'inline';
}

export function nextFreeSlot(list: Variant[]): number | null {
  for (let s = 1; s <= MAX_VARIANTS; s++) if (!list.some(v => v.slot === s)) return s;
  return null;
}

/** Felder der Marke, die als Rückfall für leere eigene Angaben dienen. */
export const BRAND_SENDER_KEYS = ['firma', 'website', 'telefon', 'mobil', 'adresse', 'impressum_url', 'datenschutz_url'];
export function brandProfile(vars: Record<string, string> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of BRAND_SENDER_KEYS) if (vars?.[k] && String(vars[k]).trim()) out[k] = String(vars[k]);
  return out;
}
