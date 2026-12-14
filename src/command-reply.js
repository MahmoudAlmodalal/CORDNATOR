'use strict';

const { telegramDeliveryUncertain } = require('./provider-errors');

async function sendCommandReply(db, key, send, buildText) {
  if (db.prepare('SELECT 1 FROM settings WHERE key=?').get(key)) return;
  const reply = buildText();
  // Record no reply text. A process stop or lost receipt must not repeat it.
  const started = db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'unconfirmed')").run(key);
  if (!started.changes) return;
  try {
    await send(reply);
  } catch (error) {
    if (!telegramDeliveryUncertain(error)) {
      db.prepare("DELETE FROM settings WHERE key=? AND value='unconfirmed'").run(key);
    }
    throw error;
  }
  db.prepare("UPDATE settings SET value='1' WHERE key=? AND value='unconfirmed'").run(key);
}

module.exports = { sendCommandReply };
