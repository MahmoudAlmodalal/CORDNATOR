'use strict';

const { telegramDeliveryUncertain } = require('./provider-errors');

async function sendCommandReply(db, key, send, buildText) {
  if (db.prepare('SELECT 1 FROM settings WHERE key=?').get(key)) return;
  const reply = buildText();
  const pages = Array.isArray(reply) ? reply : [reply];
  // Record no reply text. A process stop or lost receipt must not repeat it.
  const started = db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'unconfirmed')").run(key);
  if (!started.changes) return;
  let confirmed = 0;
  try {
    for (const page of pages) {
      await send(page);
      confirmed++;
    }
  } catch (error) {
    // A later rejection cannot erase confirmation of an earlier page.
    // Repeating the old command would duplicate its confirmed content.
    if (confirmed === 0 && !telegramDeliveryUncertain(error)) {
      db.prepare("DELETE FROM settings WHERE key=? AND value='unconfirmed'").run(key);
    }
    throw error;
  }
  db.prepare("UPDATE settings SET value='1' WHERE key=? AND value='unconfirmed'").run(key);
}

module.exports = { sendCommandReply };
