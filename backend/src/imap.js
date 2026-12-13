import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { mailStored } from './webhooks.js';
import {
  getImapCreds, insertMessage, maxMessageUid, addMessageAttachment,
  getMessageByUid, findSentRecipient, recordBounce, markMessageBounce, recipientAccountId,
} from './db.js';
import { parseReferences } from './reply.js';
import { looksLikeBounce, parseBounce } from './tracking.js';

// Baut einen IMAP-Client aus den Account-Zugangsdaten (IMAP-spezifisch, sonst SMTP-Fallback).
function clientFor(account) {
  const c = getImapCreds(account);
  if (!c.host) throw new Error('Kein IMAP-Host konfiguriert');
  return new ImapFlow({
    host: c.host,
    port: c.port,
    secure: c.secure,
    auth: { user: c.user, pass: c.pass },
    logger: false,
    // Zertifikat wird geprüft – sonst könnte sich jeder auf dem Weg als
    // IMAP-Server ausgeben und das Passwort abgreifen. Für selbstsignierte
    // Zertifikate lokaler Server: MAIL_IMAP_ALLOW_SELF_SIGNED=1.
    tls: { rejectUnauthorized: process.env.MAIL_IMAP_ALLOW_SELF_SIGNED !== '1' },
  });
}

// Prüft die IMAP-Zugangsdaten, ohne Mails zu laden.
export async function verifyImap(account) {
  const client = clientFor(account);
  await client.connect();
  await client.logout();
  return true;
}

// Liefert alle auswählbaren IMAP-Ordner. `specialUse` erlaubt der Oberfläche,
// Posteingang, Gesendet, Entwürfe, Archiv, Spam und Papierkorb sauber zu benennen.
export async function listMailboxes(account) {
  const client = clientFor(account);
  await client.connect();
  try {
    const boxes = await client.list();
    return boxes
      .filter(box => !box.flags?.has('\\Noselect'))
      .map(box => ({
        path: box.path,
        name: box.name || box.path,
        delimiter: box.delimiter || '/',
        specialUse: box.specialUse || null,
      }));
  } finally {
    await client.logout().catch(() => {});
  }
}

/**
 * Legt einen IMAP-Ordner an. Existiert er schon, ist das kein Fehler.
 * Gibt { path, created } zurueck.
 */
export async function createMailbox(account, path) {
  const target = String(path || '').trim();
  if (!target) throw new Error('Kein Ordnername angegeben');
  const client = clientFor(account);
  await client.connect();
  try {
    const info = await client.mailboxCreate(target);
    return { path: info?.path || target, created: true };
  } catch (e) {
    // ALREADYEXISTS ist der Normalfall beim zweiten Aufruf.
    if (/alreadyexists|already exists/i.test(e.message || '')) return { path: target, created: false };
    throw e;
  } finally {
    await client.logout().catch(() => {});
  }
}

/**
 * Verschiebt Mails serverseitig per IMAP von einem Ordner in einen anderen.
 * `uids` sind die IMAP-UIDs im QUELLordner; im Zielordner vergibt der Server
 * neue UIDs, die alten sind danach wertlos. Der Aufrufer muss die lokalen
 * Zeilen deshalb verwerfen und den Zielordner bei Bedarf neu abrufen.
 *
 * Kann der Server MOVE nicht, faellt imapflow selbst auf COPY plus EXPUNGE
 * zurueck; fuer den Aufrufer bleibt es dasselbe.
 */
export async function moveMessages(account, { folder = 'INBOX', uids = [], target, createTarget = false } = {}) {
  const dest = String(target || '').trim();
  if (!dest) throw new Error('Kein Zielordner angegeben');
  if (dest === folder) throw new Error('Quell- und Zielordner sind identisch');
  const list = [...new Set((uids || []).map(Number).filter(Number.isInteger))];
  if (!list.length) return { moved: 0, uids: [], folder, target: dest };

  if (createTarget) await createMailbox(account, dest);

  const client = clientFor(account);
  await client.connect();
  const lock = await client.getMailboxLock(folder);
  try {
    await client.messageMove(list.join(','), dest, { uid: true });
    return { moved: list.length, uids: list, folder, target: dest };
  } catch (e) {
    // Haeufigster Fall: der Zielordner existiert nicht. Das dem Aufrufer sagen,
    // statt ihn mit "TRYCREATE" allein zu lassen.
    if (/trycreate|nonexistent|does not exist/i.test(e.message || '')) {
      throw new Error(`Zielordner "${dest}" existiert nicht. Mit create_target=true anlegen lassen `
        + `oder list_mailboxes aufrufen, um die vorhandenen Ordner zu sehen.`);
    }
    throw e;
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
}

/**
 * Setzt oder entfernt IMAP-Flags serverseitig, z.B. \\Answered nach einer
 * Antwort. Ohne das sieht jedes andere Mailprogramm die Mail weiter als
 * unbeantwortet – der lokale Merker allein bleibt in dieser App gefangen.
 */
export async function setFlags(account, { folder = 'INBOX', uids = [], add = [], remove = [] } = {}) {
  const list = [...new Set((uids || []).map(Number).filter(Number.isInteger))];
  if (!list.length || (!add.length && !remove.length)) return { changed: 0 };
  const client = clientFor(account);
  await client.connect();
  const lock = await client.getMailboxLock(folder);
  try {
    if (add.length) await client.messageFlagsAdd(list.join(','), add, { uid: true });
    if (remove.length) await client.messageFlagsRemove(list.join(','), remove, { uid: true });
    return { changed: list.length, folder, add, remove };
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
}

/**
 * Findet den Ordner "Gesendet" eines Kontos. Bevorzugt wird die
 * SPECIAL-USE-Auszeichnung \\Sent des Servers; erst wenn der Server keine
 * liefert, wird nach den ueblichen Namen geraten. Ohne Treffer: null – dann
 * wird eben keine Kopie abgelegt, statt einen Ordner zu erfinden.
 */
export async function sentMailbox(account) {
  const boxes = await listMailboxes(account);
  const special = boxes.find(b => b.specialUse === '\\Sent');
  if (special) return special.path;
  const guess = /^(sent|sent items|sent messages|gesendet|gesendete objekte|gesendete elemente|invio|enviados)$/i;
  return boxes.find(b => guess.test(b.name) || guess.test(b.path))?.path || null;
}

/**
 * Legt eine fertige MIME-Nachricht in einem Ordner ab (IMAP APPEND).
 * Gebraucht fuer gesendete Antworten: der Versand laeuft ueber SMTP, davon
 * merkt sich das Postfach nichts. Ohne Kopie fehlt die eigene Antwort im
 * Gespraechsfaden, sobald der Nutzer sein normales Mailprogramm oeffnet.
 */
export async function appendMessage(account, { folder, raw, flags = ['\\Seen'], date = new Date() } = {}) {
  if (!folder) throw new Error('Kein Zielordner angegeben');
  if (!raw) throw new Error('Keine Nachricht angegeben');
  const client = clientFor(account);
  await client.connect();
  try {
    const info = await client.append(folder, raw, flags, date);
    return { folder, uid: info?.uid ?? null };
  } finally {
    await client.logout().catch(() => {});
  }
}

function snippetOf(text, html) {
  const src = text || (html ? html.replace(/<[^>]+>/g, ' ') : '');
  return src.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Ruft neue Mails eines Ordners per IMAP ab und speichert sie lokal.
 * Inkrementell: nur UIDs oberhalb der höchsten bereits gespeicherten werden geladen.
 * onProgress({ index, total }) wird pro verarbeiteter Mail aufgerufen.
 * Gibt { fetched, saved, total } zurück.
 */
export async function fetchInbox(account, { folder = 'INBOX', limit = 50, onProgress = () => {} } = {}) {
  const client = clientFor(account);
  await client.connect();
  let fetched = 0, saved = 0, bounced = 0;
  const lock = await client.getMailboxLock(folder);
  try {
    const sinceUid = maxMessageUid(account.id, folder);
    // Nur neuere UIDs; beim ersten Sync die letzten `limit` Nachrichten.
    const mailbox = client.mailbox;
    const range = sinceUid > 0 ? `${sinceUid + 1}:*` : '1:*';

    const uids = await client.search({ uid: range }, { uid: true });
    // search kann bei "N:*" die letzte Nachricht doppelt liefern; auf > sinceUid filtern.
    let targets = (uids || []).filter(u => u > sinceUid);
    // Beim Erstabruf (kein sinceUid) auf die neuesten `limit` begrenzen.
    if (sinceUid === 0 && targets.length > limit) targets = targets.slice(-limit);
    const total = targets.length;

    if (total > 0) {
      let index = 0;
      for await (const msg of client.fetch(
        { uid: targets.join(',') },
        { uid: true, envelope: true, flags: true, source: true },
        { uid: true },
      )) {
        index++;
        let parsed = {};
        try { parsed = await simpleParser(msg.source); } catch { /* Rohquelle unparsbar */ }
        const env = msg.envelope || {};
        const fromAddr = (env.from && env.from[0]) || (parsed.from?.value?.[0]) || {};
        const html = parsed.html || null;
        const text = parsed.text || null;
        const seen = msg.flags ? msg.flags.has('\\Seen') : false;
        const flagged = msg.flags ? msg.flags.has('\\Flagged') : false;
        const answered = msg.flags ? msg.flags.has('\\Answered') : false;
        // Fuer spaetere Antworten: Rueckadresse, Mitleser und die bisherige
        // References-Kette. Wird das hier nicht gespeichert, laesst sich eine
        // Antwort nachtraeglich nicht mehr in den Gespraechsfaden einhaengen.
        const replyToText = parsed.replyTo?.text
          || (env.replyTo || []).map(a => (a.name ? `"${a.name}" <${a.address}>` : a.address)).join(', ')
          || null;
        const chain = [...parseReferences(parsed.references), ...parseReferences(parsed.inReplyTo || env.inReplyTo)];
        const row = {
          account_id: account.id,
          folder,
          uid: msg.uid,
          message_id: env.messageId || parsed.messageId || null,
          from_name: fromAddr.name || null,
          from_email: fromAddr.address || null,
          to_text: parsed.to?.text || (env.to || []).map(a => a.address).join(', ') || null,
          cc_text: parsed.cc?.text || (env.cc || []).map(a => a.address).join(', ') || null,
          reply_to: replyToText,
          refs: chain.length ? [...new Set(chain)].join(' ') : null,
          answered,
          subject: env.subject || parsed.subject || '(kein Betreff)',
          date: (env.date || parsed.date || new Date(0)).toISOString?.() || null,
          snippet: snippetOf(text, html),
          text,
          html,
          seen,
          flagged,
        };
        const { id: localId, isNew } = insertMessage(row);
        fetched++;
        if (isNew) {
          saved++;
          mailStored(account, folder, msg.uid, parsed, row);
          bounced += noteBounce(account, folder, msg.uid, parsed) ? 1 : 0;
          if (localId) saveRealAttachments(localId, parsed.attachments);
        }
        onProgress({ index, total });
      }
    }
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
  return { fetched, saved, bounced };
}

// Speichert aus einer mailparser-Anhangsliste nur die echten Datei-Anhänge.
// `related` setzt mailparser bei Bildern, die per cid: im HTML referenziert
// werden (Logos in Signaturen) – das sind keine Anhänge im eigentlichen Sinn,
// sonst hätte jede Mail mit Signatur "Anhänge". Einzelne defekte Anhänge
// dürfen den Sync nicht abbrechen, darum pro Anhang try/catch.
function saveRealAttachments(messageId, attachments) {
  const saved = [];
  for (const att of attachments || []) {
    if (att.related) continue;
    try { saved.push(addMessageAttachment(messageId, att)); } catch { /* dieser eine Anhang wird übersprungen */ }
  }
  return saved;
}

/**
 * Holt die echten Datei-Anhänge einer bereits gespeicherten Mail nachträglich
 * per IMAP (z.B. für Mails, die vor Einführung der Anhangsspeicherung
 * synchronisiert wurden). `message` braucht { id, folder, uid }.
 */
export async function fetchMessageAttachments(account, message) {
  const client = clientFor(account);
  await client.connect();
  try {
    const lock = await client.getMailboxLock(message.folder);
    let parsed = null;
    try {
      for await (const msg of client.fetch({ uid: message.uid }, { uid: true, source: true }, { uid: true })) {
        parsed = await simpleParser(msg.source);
      }
    } finally {
      lock.release();
    }
    if (!parsed) throw new Error('Mail nicht mehr auf dem Server gefunden (UID ungültig oder verschoben)');
    return saveRealAttachments(message.id, parsed.attachments);
  } finally {
    await client.logout().catch(() => {});
  }
}

/**
 * Ordnet eine eingegangene Unzustellbarkeitsmeldung dem ursprünglichen
 * Empfänger zu. Das schließt die Lücke zwischen „SMTP hat angenommen" und
 * „wirklich zugestellt" – ohne das steht im Postausgang für immer „gesendet".
 *
 * Zuordnung in dieser Reihenfolge:
 *   1. X-Relay-Ref aus der zitierten Originalmail: 128 Bit Zufall je
 *      Empfänger, den nur kennt, wer die Mail wirklich bekommen hat. Bei
 *      mehreren Referenzen (Sammelmail) entscheidet die Final-Recipient-
 *      Adresse; ohne Adresse zählt nur eine einzelne, eindeutige Referenz.
 *   2. Message-ID aus der zitierten Originalmail (von nodemailer zufällig
 *      vergeben, also ebenfalls nicht erratbar).
 *   3. Final-Recipient/X-Failed-Recipients → letzte gesendete Mail an die
 *      Adresse – aber NUR, wenn ein echter Zustellbericht (multipart/report,
 *      message/delivery-status) vorliegt.
 * In allen drei Fällen muss der Bounce im Postfach des Kontos ankommen, über
 * das der Empfänger versendet wurde – sonst wird er verworfen.
 * X-Relay-Recipient (fortlaufende ID, erratbar) ist KEIN Beleg mehr: Sonst
 * könnte jede Mail mit Betreff „Undeliverable" und „X-Relay-Recipient: 345"
 * im Text einen fremden Versand auf „fehlgeschlagen" setzen, und
 * resend_failed würde ihn erneut verschicken. Ohne Beleg wird der Empfänger
 * nicht angefasst; die Mail selbst wird trotzdem als Bounce markiert – dann
 * eben ohne Zuordnung, statt sie stillschweigend als normale Mail abzulegen.
 */
export function noteBounce(account, folder, uid, parsed) {
  try {
    if (!parsed || !looksLikeBounce(parsed)) return false;
    const info = parseBounce(parsed);
    const stored = getMessageByUid(account.id, folder, uid);

    let recipient = null;
    if (info.relayRefs?.length) {
      const hits = [];
      for (const ref of info.relayRefs) {
        const hit = findSentRecipient({ email: null, relayRef: ref });
        if (hit && !hits.some(h => h.id === hit.id)) hits.push(hit);
      }
      if (info.email) {
        recipient = hits.find(h => String(h.email).toLowerCase() === info.email) || null;
      } else if (hits.length === 1) {
        recipient = hits[0];
      }
    }
    if (!recipient && info.messageId) {
      recipient = findSentRecipient({ email: null, messageId: info.messageId });
    }
    if (!recipient && info.structured && info.email) {
      recipient = findSentRecipient({ email: info.email });
    }
    // Kontobindung: Ein Bounce landet im Postfach des sendenden Kontos. Kommt
    // er woanders an, ist er entweder fremd oder gefälscht.
    if (recipient && recipientAccountId(recipient) !== account.id) {
      console.log(`[bounce] Konto passt nicht (Empfänger ${recipient.id}, Konto ${account.id}, uid ${uid}) – verworfen`);
      recipient = null;
    }

    if (recipient) {
      recordBounce(recipient.id, { type: info.type, code: info.code, reason: info.reason });
    } else {
      console.log(`[bounce] unbestätigt, nicht zugeordnet (${info.email || 'ohne Adresse'}, uid ${uid})`);
    }
    if (stored) {
      markMessageBounce(stored.id, { draftId: recipient?.draft_id ?? null, email: info.email });
    }
    return !!recipient;
  } catch (e) {
    console.error('[bounce]', e.message);
    return false;
  }
}
