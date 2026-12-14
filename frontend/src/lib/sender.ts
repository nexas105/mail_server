// Spiegelt backend/src/sender.js – Absenderdaten ({{from_…}}) und bedingte
// Abschnitte ({{#feld}}…{{/feld}}, {{^feld}}…{{/feld}}). Die Live-Vorschau im
// Editor muss genau so rechnen wie der Server beim Versand. Ändert sich die
// Logik dort, hier nachziehen.
import type { Variant } from './types';

type AccountLike = {
  name?: string | null; from_name?: string | null; from_email?: string | null; reply_to?: string | null;
  profile?: Record<string, string> | null;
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
  const p = normalizeProfile(account?.profile);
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
export const SENDER_PLACEHOLDERS = [
  { key: 'from_name', label: 'Name' },
  { key: 'from_rolle', label: 'Rolle' },
  { key: 'from_firma', label: 'Firma' },
  { key: 'from_absender', label: 'Firma oder Name' },
  { key: 'from_email', label: 'E-Mail' },
  { key: 'from_telefon', label: 'Telefon' },
  { key: 'from_mobil', label: 'Mobil' },
  { key: 'from_adresse', label: 'Anschrift' },
  { key: 'from_website', label: 'Website' },
  { key: 'from_website_url', label: 'Website-Link' },
  { key: 'from_impressum_url', label: 'Impressum-Link' },
  { key: 'from_datenschutz_url', label: 'Datenschutz-Link' },
];

export function nextFreeSlot(list: Variant[]): number | null {
  for (let s = 1; s <= MAX_VARIANTS; s++) if (!list.some(v => v.slot === s)) return s;
  return null;
}
