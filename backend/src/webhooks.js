/**
 * Ausgehende Webhooks an die Website (Arbeitsplatz-Eingang).
 *
 * Aus, solange WEBSITE_WEBHOOK_URL oder WEBSITE_WEBHOOK_SECRET fehlen.
 * Enqueue ist ein einzelnes INSERT in eine eigene Tabelle: Mail-Sync und
 * WhatsApp laufen unverändert weiter, auch wenn die Website nicht erreichbar
 * ist. Ein Hintergrund-Takt stellt mit Wiederholung (Backoff) zu.
 *
 * Format und Signatur: Website frontend/lib/work/relay-event.ts
 *   X-Relay-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, `${t}.${body}`)>
 * Die Ereignis-ID ist stabil; die Website verarbeitet jede ID nur einmal.
 */
import crypto from 'node:crypto';
import { db } from './db.js';

const URL_ = process.env.WEBSITE_WEBHOOK_URL || '';
const SECRET = process.env.WEBSITE_WEBHOOK_SECRET || '';
const MAX_ATTEMPTS = 12;

db.exec(`
CREATE TABLE IF NOT EXISTS webhook_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,       -- Unix-Sekunden
  delivered_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_webhook_outbox_due ON webhook_outbox(delivered_at, next_at);
`);

export const webhooksEnabled = () => Boolean(URL_ && SECRET);

/** Kopfzeilen, die der Mailcheck der Website braucht (klein geschrieben). */
const HEADER_KEYS = [
  'list-id', 'list-unsubscribe', 'precedence', 'auto-submitted', 'x-auto-response-suppress',
  'x-autoreply', 'x-autorespond', 'x-spam-flag', 'x-spam-status', 'x-spam-score', 'x-spam-level',
  'content-type', 'return-path', 'x-mailer', 'feedback-id', 'x-campaign', 'x-failed-recipients',
];

function headerValue(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(headerValue).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    if (typeof v.value === 'string') {
      const params = v.params ? Object.entries(v.params).map(([k, p]) => `${k}=${p}`).join('; ') : '';
      return params ? `${v.value}; ${params}` : v.value;
    }
    if (v.text) return v.text;
    try { return JSON.stringify(v); } catch { return null; }
  }
  return String(v);
}

/** Wählt aus mailparser-`parsed.headers` (Map) die relevanten Kopfzeilen. */
export function pickHeaders(parsed, folder) {
  const out = {};
  const h = parsed?.headers;
  if (h && typeof h.get === 'function') {
    for (const k of HEADER_KEYS) {
      const v = headerValue(h.get(k));
      if (v) out[k] = v.slice(0, 1000);
    }
  }
  if (folder) out['x-relay-folder'] = folder;
  return out;
}

function enqueue(event) {
  if (!webhooksEnabled()) return;
  try {
    db.prepare('INSERT OR IGNORE INTO webhook_outbox (event_id, body, next_at) VALUES (?, ?, 0)')
      .run(event.id, JSON.stringify(event));
  } catch (e) {
    console.error('[webhook] enqueue:', e.message);
  }
}

/** Neu gespeicherte Mail (nur isNew). `account` = accounts-Zeile. */
export function mailStored(account, folder, uid, parsed, row) {
  if (!webhooksEnabled()) return;
  // Erstabruf/Nachladen alter Mails nicht in den Eingang spülen.
  const ts = Date.parse(row.date || '');
  if (Number.isFinite(ts) && Date.now() - ts > 72 * 3600_000) return;
  const own = String(account.from_email || '').toLowerCase();
  const sent = /^(sent|gesendet|gesendete)/i.test(folder) || (row.from_email || '').toLowerCase() === own;
  const atts = (parsed?.attachments || []).filter(a => !a.related).map(a => ({
    name: a.filename || 'Anhang',
    mime: a.contentType || undefined,
    size: a.size || undefined,
    // Verschlüsselte/defekte Inhalte (z. B. passwortgeschützte PDFs) erkennt der Relay nicht sicher.
    readable: !(a.contentType === 'application/pkcs7-mime' || a.contentType === 'application/pgp-encrypted'),
  }));
  enqueue({
    id: `mail:${account.id}:${folder}:${uid}`,
    type: sent ? 'mail.sent' : 'mail.received',
    occurred_at: new Date().toISOString(),
    account: account.from_email || account.name,
    folder,
    thread_key: null,
    relay_ref: `mail:${account.id}:${folder}:${uid}`,
    direction: sent ? 'out' : 'in',
    message: {
      message_id: row.message_id || null,
      in_reply_to: (parsed?.inReplyTo && String(parsed.inReplyTo)) || null,
      references: row.refs || null,
      from: { name: row.from_name || null, addr: row.from_email || 'unbekannt' },
      to: row.to_text || null,
      cc: row.cc_text || null,
      subject: row.subject || null,
      text: (row.text || '').slice(0, 100000) || null,
      date: row.date || null,
      headers: pickHeaders(parsed, folder),
      attachments: atts,
    },
  });
}

/** Neu gespeicherte WhatsApp-Nachricht. `stored` = wa_messages-Zeile. */
export function waStored(session, stored) {
  if (!webhooksEnabled() || !stored) return;
  if (String(stored.chat_jid || '').endsWith('@g.us')) return; // Gruppen nicht in den Eingang
  const phone = String(stored.chat_jid || '').split('@')[0];
  enqueue({
    id: `wa:${session.id}:${stored.chat_jid}:${stored.wa_id}`,
    type: 'wa.message',
    occurred_at: new Date().toISOString(),
    account: session.name || session.phone || `wa-${session.id}`,
    thread_key: stored.chat_jid,
    relay_ref: `wa:${stored.id}`,
    direction: stored.from_me ? 'out' : 'in',
    message: {
      message_id: stored.wa_id,
      from: { name: stored.from_me ? null : (stored.sender_name || null), addr: stored.from_me ? (session.phone ? `+${session.phone}` : 'ich') : `+${phone}` },
      text: stored.body || (stored.type !== 'text' ? `[${stored.type}${stored.media_filename ? `: ${stored.media_filename}` : ''}]` : null),
      date: new Date(Number(stored.ts) * 1000).toISOString(),
      attachments: stored.media_mime ? [{ name: stored.media_filename || stored.type, mime: stored.media_mime, size: stored.media_size || undefined, readable: true }] : [],
    },
  });
}

function sign(body, t = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

let running = false;
export async function deliverDue(limit = 20) {
  if (!webhooksEnabled() || running) return;
  running = true;
  try {
    const now = Math.floor(Date.now() / 1000);
    const rows = db.prepare(`SELECT id, body, attempts FROM webhook_outbox
      WHERE delivered_at IS NULL AND attempts < ? AND next_at <= ? ORDER BY id LIMIT ?`).all(MAX_ATTEMPTS, now, limit);
    for (const r of rows) {
      let error = null;
      try {
        const res = await fetch(URL_, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-relay-signature': sign(r.body) },
          body: r.body,
          signal: AbortSignal.timeout(20_000),
        });
        // 4xx außer 408/429: Meldung ist kaputt oder abgelehnt — nicht endlos wiederholen.
        if (res.ok) {
          db.prepare("UPDATE webhook_outbox SET delivered_at = datetime('now'), attempts = attempts + 1, last_error = NULL WHERE id = ?").run(r.id);
          continue;
        }
        error = `HTTP ${res.status}`;
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          db.prepare('UPDATE webhook_outbox SET attempts = ?, last_error = ? WHERE id = ?').run(MAX_ATTEMPTS, error, r.id);
          continue;
        }
      } catch (e) {
        error = e.message;
      }
      const wait = Math.min(3600, 30 * 2 ** r.attempts);
      db.prepare('UPDATE webhook_outbox SET attempts = attempts + 1, next_at = ?, last_error = ? WHERE id = ?')
        .run(now + wait, String(error).slice(0, 500), r.id);
    }
    // Zugestelltes nach 14 Tagen aufräumen.
    db.prepare("DELETE FROM webhook_outbox WHERE delivered_at IS NOT NULL AND delivered_at < datetime('now', '-14 days')").run();
  } finally {
    running = false;
  }
}

export function startWebhooks() {
  if (!webhooksEnabled()) {
    console.log('[webhook] aus (WEBSITE_WEBHOOK_URL/SECRET nicht gesetzt)');
    return;
  }
  setInterval(() => deliverDue().catch(e => console.error('[webhook]', e.message)), 15_000).unref();
  console.log('[webhook] Zustellung an', new URL(URL_).host);
}

export function outboxStats() {
  return db.prepare(`SELECT
    SUM(delivered_at IS NULL AND attempts < ${MAX_ATTEMPTS}) AS pending,
    SUM(delivered_at IS NULL AND attempts >= ${MAX_ATTEMPTS}) AS failed,
    SUM(delivered_at IS NOT NULL) AS delivered FROM webhook_outbox`).get();
}
