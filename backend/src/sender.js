// Absender-Daten („eigene Daten") je Postfach – für Signatur und Header.
//
// Warum ein eigener Namensraum: {{name}}, {{email}} und – über das Adressbuch –
// auch {{firma}} und {{telefon}} sind EMPFÄNGER-Werte. Eine Signatur, die damit
// die eigene Adresse oder Firma zeigen will, zeigt beim Empfänger dessen eigene
// Daten. Absender-Werte heißen deshalb immer {{from_…}}, stehen am Postfach
// (Konten → Absenderdaten) und werden VOR der Personalisierung eingesetzt:
// kein Empfänger, kein Kontakt und keine Entwurfs-Variable kann sie ändern.
//
// Leere Felder: {{#from_telefon}}…{{/from_telefon}} erscheint nur, wenn das Feld
// einen Wert hat, {{^from_firma}}…{{/from_firma}} nur, wenn nicht. So bleiben
// keine Beschriftungen („Telefon") oder Trenner („ · ") ohne Inhalt stehen.
// Dieselbe Syntax funktioniert auch für Empfänger-Werte ({{#email}}…{{/email}}),
// die löst personalize() auf.
//
// Keine Abhängigkeiten, damit frontend/src/lib/sender.ts sie 1:1 spiegeln kann
// (Live-Vorschau im Editor). Ändert sich hier etwas, dort nachziehen.

/** Felder der Absenderdaten. key → Platzhalter {{from_<key>}}. */
export const PROFILE_FIELDS = [
  { key: 'name', label: 'Name', hint: 'Leer = Absender-Name des Kontos' },
  { key: 'rolle', label: 'Position / Rolle' },
  { key: 'firma', label: 'Firma' },
  { key: 'email', label: 'E-Mail', hint: 'Leer = Absender-Adresse des Kontos' },
  { key: 'telefon', label: 'Telefon' },
  { key: 'mobil', label: 'Mobil' },
  { key: 'adresse', label: 'Anschrift', multiline: true },
  { key: 'website', label: 'Website' },
  { key: 'impressum_url', label: 'Impressum (Link)' },
  { key: 'datenschutz_url', label: 'Datenschutz (Link)' },
];

/** Höchstens so viele Varianten je Art (Signatur / Header) und Postfach. */
export const MAX_VARIANTS = 3;

/** Ist der Platzhalter ein Absender-Wert? */
export const isSenderKey = k => k.startsWith('from_') || k === 'reply_to' || k === 'account_name';

const filled = v => v != null && String(v).trim() !== '';
const KEY_RE = /^[a-z][a-z0-9_]*$/;

/** Profil-JSON des Kontos lesen (kaputt/leer → {}). */
export function parseProfile(p) {
  if (!p) return {};
  if (typeof p === 'object') return p;
  try { const v = JSON.parse(p); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}

/** Profil säubern: nur einfache Schlüssel, nur Text, leere Werte raus. */
export function normalizeProfile(p) {
  const out = {};
  for (const [k, v] of Object.entries(parseProfile(p))) {
    const key = String(k).trim().toLowerCase();
    if (!KEY_RE.test(key) || v == null) continue;
    const val = String(v).trim();
    if (val) out[key] = val.slice(0, 2000);
  }
  return out;
}

const withScheme = u => (/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : 'https://' + u.replace(/^\/+/, ''));
const bareHost = u => u.replace(/^https?:\/\//i, '').replace(/\/+$/, '');

/**
 * Alle Absender-Werte eines Kontos. Aus jedem Profilfeld wird {{from_<key>}};
 * dazu abgeleitete Hilfswerte:
 *   from_website      ohne https:// (zum Anzeigen)
 *   from_website_url  mit https:// (für href)
 *   from_impressum_url / from_datenschutz_url  immer mit Schema
 *   from_telefon_link / from_mobil_link  für tel:-Links
 *   from_absender     Firma, sonst Name – „wer schreibt"
 *   from_hat_rechtliches  gesetzt, wenn Impressum oder Datenschutz verlinkt ist
 */
export function senderVars(account) {
  const p = normalizeProfile(account?.profile);
  const out = {};
  for (const [k, v] of Object.entries(p)) out['from_' + k] = v;
  out.from_name = p.name || account?.from_name || account?.name || '';
  out.from_email = p.email || account?.from_email || '';
  if (p.website) { out.from_website = bareHost(p.website); out.from_website_url = withScheme(p.website); }
  for (const k of ['impressum_url', 'datenschutz_url']) if (p[k]) out['from_' + k] = withScheme(p[k]);
  for (const k of ['telefon', 'mobil']) if (p[k]) out[`from_${k}_link`] = p[k].replace(/[^\d+]/g, '');
  out.from_absender = p.firma || out.from_name;
  // Hilfsschalter für Bausteine: „gibt es überhaupt Rechtliches zu verlinken?"
  if (p.impressum_url || p.datenschutz_url) out.from_hat_rechtliches = '1';
  out.reply_to = account?.reply_to || account?.from_email || '';
  out.account_name = account?.name || '';
  return out;
}

const SECTION_RE = /\{\{\s*([#^])\s*([\w.]+)\s*\}\}([\s\S]*?)\{\{\s*\/\s*\2\s*\}\}/;

/**
 * Bedingte Abschnitte auflösen. `only` begrenzt auf bestimmte Schlüssel (z. B.
 * nur Absender-Werte, bevor die Empfänger feststehen); ohne `only` zählt ein
 * fehlender Wert als leer. Verschachtelung mit verschiedenen Schlüsseln geht.
 */
export function applySections(str, vars, only = null) {
  if (!str) return str;
  const out = String(str);
  if (!/\{\{\s*[#^]/.test(out)) return out;
  let rest = out, done = '';
  // Von links nach rechts: jeden Abschnitt einmal entscheiden, Inneres rekursiv.
  for (let guard = 0; guard < 1000; guard++) {
    const m = rest.match(SECTION_RE);
    if (!m) break;
    const [whole, kind, key, inner] = m;
    const before = rest.slice(0, m.index);
    if (only && !only(key)) {
      // Nicht unsere Sache – Öffnungs-Tag stehen lassen, Inneres trotzdem bearbeiten.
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

const escHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Absender-Platzhalter einsetzen. mode 'html' maskiert die Werte und macht aus
 * Zeilenumbrüchen <br>; 'text' setzt sie roh ein. Unbekannte {{from_…}} werden
 * leer – das Feld ist am Postfach nicht gepflegt –, statt roh in der Mail zu
 * stehen. Empfänger-Platzhalter bleiben für personalize() stehen.
 */
export function fillSender(str, account, mode = 'html') {
  if (!str) return '';
  const values = senderVars(account);
  const fmt = v => (mode === 'html' ? escHtml(v).replace(/\r?\n/g, '<br>') : String(v));
  return applySections(String(str), values, isSenderKey)
    .replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, k) => (isSenderKey(k) ? fmt(values[k] ?? '') : m));
}

/** Varianten-Liste eines Kontos lesen und säubern (max. 3, Slots 1–3 eindeutig). */
export function normalizeVariants(list) {
  let arr = list;
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { arr = []; } }
  if (!Array.isArray(arr)) return [];
  const used = new Set();
  const out = [];
  for (const v of arr) {
    if (!v || typeof v !== 'object') continue;
    let slot = Number(v.slot);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_VARIANTS || used.has(slot)) {
      slot = [1, 2, 3].find(s => !used.has(s));
    }
    if (!slot) break;
    used.add(slot);
    out.push({
      slot,
      name: String(v.name || '').trim().slice(0, 80) || `Variante ${slot}`,
      html: String(v.html || ''),
      text: String(v.text || ''),
    });
    if (out.length >= MAX_VARIANTS) break;
  }
  return out.sort((a, b) => a.slot - b.slot);
}

// ---- Bausteine zum Starten (Absender-Platzhalter, leere Felder verschwinden) ----

const FONT = 'Arial,Helvetica,sans-serif';
const LINK = 'color:#555;text-decoration:none';

/** Startpunkte für Signaturen: html + text. */
export const SIGNATURE_STARTERS = [
  {
    key: 'standard', name: 'Standard',
    html: `<table cellpadding="0" cellspacing="0" border="0" style="font-family:${FONT};font-size:14px;line-height:1.5;color:#333">`
      + `<tr><td style="padding-top:12px"><strong>{{from_name}}</strong>{{#from_rolle}}<br><span style="color:#666">{{from_rolle}}</span>{{/from_rolle}}{{#from_firma}}<br>{{from_firma}}{{/from_firma}}</td></tr>`
      + `<tr><td style="padding-top:6px;color:#555;font-size:13px">`
      + `{{#from_telefon}}Tel. <a href="tel:{{from_telefon_link}}" style="${LINK}">{{from_telefon}}</a><br>{{/from_telefon}}`
      + `{{#from_mobil}}Mobil <a href="tel:{{from_mobil_link}}" style="${LINK}">{{from_mobil}}</a><br>{{/from_mobil}}`
      + `<a href="mailto:{{from_email}}" style="${LINK}">{{from_email}}</a>`
      + `{{#from_website}}<br><a href="{{from_website_url}}" style="${LINK}">{{from_website}}</a>{{/from_website}}`
      + `</td></tr>`
      + `{{#from_adresse}}<tr><td style="padding-top:6px;color:#777;font-size:12px">{{from_adresse}}</td></tr>{{/from_adresse}}`
      + `</table>`,
    text: '{{from_name}}{{#from_rolle}}\n{{from_rolle}}{{/from_rolle}}{{#from_firma}}\n{{from_firma}}{{/from_firma}}'
      + '{{#from_telefon}}\nTel. {{from_telefon}}{{/from_telefon}}{{#from_mobil}}\nMobil {{from_mobil}}{{/from_mobil}}'
      + '\n{{from_email}}{{#from_website}}\n{{from_website}}{{/from_website}}{{#from_adresse}}\n{{from_adresse}}{{/from_adresse}}',
  },
  {
    key: 'kurz', name: 'Kurz',
    html: `<p style="margin:12px 0 0;font-family:${FONT};font-size:14px;line-height:1.5;color:#333">`
      + `{{from_name}}{{#from_firma}} · {{from_firma}}{{/from_firma}}<br>`
      + `<a href="mailto:{{from_email}}" style="${LINK}">{{from_email}}</a>{{#from_telefon}} · {{from_telefon}}{{/from_telefon}}</p>`,
    text: '{{from_name}}{{#from_firma}} · {{from_firma}}{{/from_firma}}\n{{from_email}}{{#from_telefon}} · {{from_telefon}}{{/from_telefon}}',
  },
  {
    key: 'geschaeftlich', name: 'Geschäftlich (mit Rechtlichem)',
    html: `<table cellpadding="0" cellspacing="0" border="0" style="font-family:${FONT};font-size:14px;line-height:1.5;color:#333">`
      + `<tr><td style="padding-top:12px"><strong>{{from_name}}</strong>{{#from_rolle}} · {{from_rolle}}{{/from_rolle}}</td></tr>`
      + `{{#from_firma}}<tr><td>{{from_firma}}</td></tr>{{/from_firma}}`
      + `{{#from_adresse}}<tr><td style="color:#666;font-size:13px">{{from_adresse}}</td></tr>{{/from_adresse}}`
      + `<tr><td style="padding-top:6px;color:#555;font-size:13px">`
      + `{{#from_telefon}}Tel. {{from_telefon}} · {{/from_telefon}}<a href="mailto:{{from_email}}" style="${LINK}">{{from_email}}</a>`
      + `{{#from_website}} · <a href="{{from_website_url}}" style="${LINK}">{{from_website}}</a>{{/from_website}}</td></tr>`
      + `{{#from_impressum_url}}<tr><td style="padding-top:8px;font-size:12px"><a href="{{from_impressum_url}}" style="color:#888">Impressum</a>`
      + `{{#from_datenschutz_url}} · <a href="{{from_datenschutz_url}}" style="color:#888">Datenschutz</a>{{/from_datenschutz_url}}</td></tr>{{/from_impressum_url}}`
      + `{{^from_impressum_url}}{{#from_datenschutz_url}}<tr><td style="padding-top:8px;font-size:12px"><a href="{{from_datenschutz_url}}" style="color:#888">Datenschutz</a></td></tr>{{/from_datenschutz_url}}{{/from_impressum_url}}`
      + `</table>`,
    text: '{{from_name}}{{#from_rolle}} · {{from_rolle}}{{/from_rolle}}{{#from_firma}}\n{{from_firma}}{{/from_firma}}'
      + '{{#from_adresse}}\n{{from_adresse}}{{/from_adresse}}{{#from_telefon}}\nTel. {{from_telefon}}{{/from_telefon}}'
      + '\n{{from_email}}{{#from_website}}\n{{from_website}}{{/from_website}}'
      + '{{#from_impressum_url}}\nImpressum: {{from_impressum_url}}{{/from_impressum_url}}'
      + '{{#from_datenschutz_url}}\nDatenschutz: {{from_datenschutz_url}}{{/from_datenschutz_url}}',
  },
];

/** Startpunkte für Header. */
export const HEADER_STARTERS = [
  {
    key: 'schlicht', name: 'Schlicht',
    html: `<div style="padding:0 0 14px;margin:0 0 18px;border-bottom:1px solid #e5e7eb;font-family:${FONT}">`
      + `<strong style="font-size:17px;color:#111">{{from_absender}}</strong>`
      + `{{#from_website}}<span style="float:right;font-size:12px;line-height:24px"><a href="{{from_website_url}}" style="color:#777;text-decoration:none">{{from_website}}</a></span>{{/from_website}}</div>`,
    text: '{{from_absender}}{{#from_website}} · {{from_website}}{{/from_website}}',
  },
];
