// Zitat der Originalmail für Antworten.
//
// Das Zitat steht NICHT im bearbeitbaren Text des Entwurfs, sondern getrennt
// am Entwurf (quote_html / quote_text). Beim Zusammensetzen kommt es immer
// ganz nach unten: eigener Text → Signatur → Zitat, so wie Outlook und Gmail
// es machen. Früher steckte das Zitat im HTML des Entwurfs, und sobald der
// Editor die Markierung umschrieb, landete die Signatur unter dem Zitat.
//
// Keine Abhängigkeiten außer signature.js, damit db.js (Migration) und
// reply.js es ohne Import-Kreis benutzen können.
import { QUOTE_CLASS } from './signature.js';

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Zeitzone für die Zitatzeile („Am … um … schrieb"); Server laufen oft in UTC. */
const TZ = process.env.MAIL_TZ || process.env.TZ || 'Europe/Berlin';
const QUOTE_MAX = 20000;

/** „Am 10.12.2026 um 16:07 schrieb Stefan Pásztor <s@x.de>:" */
export function attributionLine(message) {
  let when = '';
  const d = message?.date ? new Date(message.date) : null;
  if (d && !Number.isNaN(d.getTime())) {
    try {
      const date = d.toLocaleDateString('de-DE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' });
      const time = d.toLocaleTimeString('de-DE', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
      when = `Am ${date} um ${time} `;
    } catch {
      when = `Am ${d.toISOString().slice(0, 16).replace('T', ' ')} `;
    }
  }
  const name = String(message?.from_name || '').trim();
  const email = String(message?.from_email || '').trim();
  const who = name && email ? `${name} <${email}>` : (name || email || 'unbekannt');
  return `${when}schrieb ${who}:`;
}

/** Text der Originalmail (aufgeräumt, gekürzt). */
function originalText(message) {
  const raw = String(message?.text || message?.snippet || '').replace(/\r\n?/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
  return raw.length > QUOTE_MAX ? raw.slice(0, QUOTE_MAX) + '\n[…]' : raw;
}

/** Zitat als HTML: Zuschreibungszeile plus Blockquote mit Rand links. */
export function quoteHtml(message) {
  const text = originalText(message);
  if (!text) return '';
  return `<div class="${QUOTE_CLASS}" style="margin-top:24px">`
    + `<p style="margin:0 0 8px;color:#666;font-size:13px">${esc(attributionLine(message))}</p>`
    + '<blockquote type="cite" style="margin:0 0 0 2px;padding:2px 0 2px 12px;border-left:3px solid #c8ccd2;color:#555;white-space:pre-wrap">'
    + `${esc(text)}</blockquote></div>`;
}

/** Zitat als Klartext: Zuschreibungszeile plus „> " vor jeder Zeile. */
export function quoteText(message) {
  const text = originalText(message);
  if (!text) return '';
  return attributionLine(message) + '\n' + text.split('\n').map(l => (l.startsWith('>') ? '>' + l : '> ' + l)).join('\n');
}
