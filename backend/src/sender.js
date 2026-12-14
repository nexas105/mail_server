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

/**
 * Felder der Marke (Konten → Marke), die als Rückfall für leere eigene Angaben
 * dienen: Firma, Website usw. aus „Marken" müssen nicht doppelt gepflegt werden.
 */
export const BRAND_SENDER_KEYS = ['firma', 'website', 'telefon', 'mobil', 'adresse', 'impressum_url', 'datenschutz_url'];
export function brandProfile(vars) {
  const out = {};
  for (const k of BRAND_SENDER_KEYS) if (vars?.[k] && String(vars[k]).trim()) out[k] = String(vars[k]);
  return out;
}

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
  // Firmendaten der Marke des Postfachs füllen leere eigene Felder (eigene Angaben gewinnen).
  const p = { ...normalizeProfile(account?.brand_profile), ...normalizeProfile(account?.profile) };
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

/**
 * Wo eine Signatur sitzt:
 *   inline  direkt unter dem eigenen Text (bei Antworten über dem Zitat),
 *           in der Hülle div.relay-signature – für normale Signaturen.
 *   footer  als Fußzeile in voller Breite ganz unten in der Mail, auf
 *           derselben Ebene wie der Header – für Layout-Bausteine (Tabelle
 *           mit 100 % Breite und zentrierter Karte), die im Textfluss
 *           eingerückt bzw. falsch ausgerichtet wären.
 * Header sitzen immer oben in voller Breite.
 */
export const POSITIONS = ['inline', 'footer'];

/** Layout-Baustein? (Tabelle mit 100 % Breite → Fußzeile in voller Breite) */
export function detectPosition(html) {
  return /<table\b[^>]*(?:\bwidth\s*=\s*["']?100%|width\s*:\s*100%)/i.test(String(html || '')) ? 'footer' : 'inline';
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
      // Ohne ausdrückliche Angabe am HTML erkennen; gespeichert wird sie dann explizit.
      position: POSITIONS.includes(v.position) ? v.position : detectPosition(v.html),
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
  {
    // Visitenkarte: Logo der Marke (sonst Firmenname) links, farbige Trennlinie,
    // rechts die Angaben. Unter dem Text, feste Breite – wirkt auch in Outlook.
    key: 'visitenkarte', name: 'Visitenkarte mit Logo',
    html: `<table cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin-top:16px;font-family:${FONT};font-size:13px;line-height:1.55;color:#333">`
      + `<tr>`
      + `<td valign="top" style="padding:2px 16px 2px 0">`
      + `{{#brand_logo}}<img src="{{brand_logo}}" alt="{{from_absender}}" width="72" style="display:block;width:72px;max-width:72px;height:auto;border:0">{{/brand_logo}}`
      + `{{^brand_logo}}<div style="width:72px;font-size:15px;font-weight:700;line-height:1.25;color:{{brand_color}}">{{from_absender}}</div>{{/brand_logo}}`
      + `</td>`
      + `<td width="3" style="width:3px;background:{{brand_color}};font-size:0;line-height:0" bgcolor="{{brand_color}}">&nbsp;</td>`
      + `<td valign="top" style="padding:0 0 0 16px">`
      + `<div style="font-size:15px;font-weight:700;color:#111">{{from_name}}</div>`
      + `{{#from_rolle}}<div style="color:#666">{{from_rolle}}</div>{{/from_rolle}}`
      + `{{#from_firma}}<div style="color:#666">{{from_firma}}</div>{{/from_firma}}`
      + `<div style="padding-top:6px">`
      + `{{#from_telefon}}<span style="color:{{brand_color}};font-weight:700">T</span>&nbsp;<a href="tel:{{from_telefon_link}}" style="${LINK}">{{from_telefon}}</a><br>{{/from_telefon}}`
      + `{{#from_mobil}}<span style="color:{{brand_color}};font-weight:700">M</span>&nbsp;<a href="tel:{{from_mobil_link}}" style="${LINK}">{{from_mobil}}</a><br>{{/from_mobil}}`
      + `<span style="color:{{brand_color}};font-weight:700">E</span>&nbsp;<a href="mailto:{{from_email}}" style="${LINK}">{{from_email}}</a>`
      + `{{#from_website}}<br><span style="color:{{brand_color}};font-weight:700">W</span>&nbsp;<a href="{{from_website_url}}" style="${LINK}">{{from_website}}</a>{{/from_website}}`
      + `</div>`
      + `{{#from_adresse}}<div style="padding-top:6px;font-size:12px;color:#888">{{from_adresse}}</div>{{/from_adresse}}`
      + `</td></tr></table>`,
    text: '{{from_name}}{{#from_rolle}}\n{{from_rolle}}{{/from_rolle}}{{#from_firma}}\n{{from_firma}}{{/from_firma}}\n'
      + '{{#from_telefon}}\nT {{from_telefon}}{{/from_telefon}}{{#from_mobil}}\nM {{from_mobil}}{{/from_mobil}}'
      + '\nE {{from_email}}{{#from_website}}\nW {{from_website}}{{/from_website}}{{#from_adresse}}\n\n{{from_adresse}}{{/from_adresse}}',
  },
  {
    // Eine Zeile, dezent – für kurze Antworten und Folge-Mails.
    key: 'einzeilig', name: 'Minimal einzeilig',
    html: `<table cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin-top:14px;font-family:${FONT};font-size:12px;line-height:1.5;color:#777">`
      + `<tr><td style="padding-top:8px;border-top:1px solid #e5e7eb">`
      + `<strong style="color:#333">{{from_name}}</strong>{{#from_firma}} · {{from_firma}}{{/from_firma}}`
      + `{{#from_telefon}} · <a href="tel:{{from_telefon_link}}" style="color:#777;text-decoration:none">{{from_telefon}}</a>{{/from_telefon}}`
      + `{{#from_website}} · <a href="{{from_website_url}}" style="color:{{brand_color}};text-decoration:none">{{from_website}}</a>{{/from_website}}`
      + `</td></tr></table>`,
    text: '{{from_name}}{{#from_firma}} · {{from_firma}}{{/from_firma}}{{#from_telefon}} · {{from_telefon}}{{/from_telefon}}{{#from_website}} · {{from_website}}{{/from_website}}',
  },
];

/** Startpunkte für Header. */
export const HEADER_STARTERS = [
  {
    key: 'schlicht', name: 'Textzeile',
    html: `<div style="padding:0 0 14px;margin:0 0 18px;border-bottom:1px solid #e5e7eb;font-family:${FONT}">`
      + `<strong style="font-size:17px;color:#111">{{from_absender}}</strong>`
      + `{{#from_website}}<span style="float:right;font-size:12px;line-height:24px"><a href="{{from_website_url}}" style="color:#777;text-decoration:none">{{from_website}}</a></span>{{/from_website}}</div>`,
    text: '{{from_absender}}{{#from_website}} · {{from_website}}{{/from_website}}',
  },
  {
    // Logo der Marke links (sonst Firmenname), Website rechts, feine Linie in
    // Markenfarbe darunter. Volle Breite, Inhalt 600 px zentriert.
    key: 'logo_links', name: 'Logo links, schlicht',
    html: `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%">`
      + `<tr><td align="center" style="padding:20px 12px 0">`
      + `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" class="sm-full" style="width:600px;max-width:600px;border-bottom:2px solid {{brand_color}}">`
      + `<tr>`
      + `<td align="left" valign="middle" style="padding:0 0 14px;font-family:${FONT}">`
      + `{{#brand_logo}}<img src="{{brand_logo}}" alt="{{from_absender}}" height="40" style="display:block;max-height:40px;width:auto;max-width:220px;border:0">{{/brand_logo}}`
      + `{{^brand_logo}}<span style="font-size:20px;font-weight:700;color:{{brand_text}}">{{from_absender}}</span>{{/brand_logo}}`
      + `</td>`
      + `{{#from_website}}<td align="right" valign="middle" style="padding:0 0 14px;font-family:${FONT};font-size:12px">`
      + `<a href="{{from_website_url}}" style="color:{{brand_muted}};text-decoration:none">{{from_website}}</a></td>{{/from_website}}`
      + `</tr></table>`
      + `</td></tr></table>`,
    text: '{{from_absender}}{{#from_website}} · {{from_website}}{{/from_website}}',
  },
  {
    // Farbband über die volle Breite mit Firmenname und Untertitel.
    key: 'farbband', name: 'Farbband mit Firmenname',
    html: `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="{{brand_color}}" style="width:100%;background:{{brand_color}}">`
      + `<tr><td align="center" style="padding:22px 12px">`
      + `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" class="sm-full" style="width:600px;max-width:600px">`
      + `<tr><td align="left" style="font-family:${FONT}">`
      + `<div style="font-size:22px;font-weight:700;letter-spacing:-.2px;color:{{brand_on_color}}">{{from_absender}}</div>`
      + `{{#from_firma}}{{#from_rolle}}<div style="padding-top:2px;font-size:13px;color:{{brand_on_color}};opacity:.85">{{from_name}} · {{from_rolle}}</div>{{/from_rolle}}{{/from_firma}}`
      + `{{^from_rolle}}{{#from_website}}<div style="padding-top:2px;font-size:13px;color:{{brand_on_color}};opacity:.85">{{from_website}}</div>{{/from_website}}{{/from_rolle}}`
      + `</td></tr></table>`
      + `</td></tr></table>`,
    text: '{{from_absender}}{{#from_firma}}{{#from_rolle}}\n{{from_name}} · {{from_rolle}}{{/from_rolle}}{{/from_firma}}',
  },
];
