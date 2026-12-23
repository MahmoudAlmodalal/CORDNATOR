'use strict';

const { telegramDeliveryUncertain } = require('./provider-errors');
const { transaction } = require('./db');

async function sendCommandReply(db, key, send, buildText) {
  if (db.prepare('SELECT 1 FROM settings WHERE key=?').get(key)) return;
  const reply = buildText();
  // Record no reply text. A process stop or lost receipt must not repeat it.
  if (!claimReply(db, key)) return;
  return deliverReply(db, key, send, reply, false);
}

function claimReply(db, key) {
  return db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'unconfirmed')").run(key).changes;
}

// A local decision and its delivery marker must commit together. Claim
// before building so a duplicate or failed claim cannot execute a decision.
// The callback is synchronous; no provider is contacted inside the transaction.
async function sendAtomicCommandReply(db, key, send, buildText, retainOnReject) {
  const prepared = transaction(db, () => {
    if (!claimReply(db, key)) return null;
    return { reply: buildText() };
  });
  if (!prepared) return;
  return deliverReply(db, key, send, prepared.reply, retainOnReject);
}

async function deliverReply(db, key, send, reply, retainOnReject) {
  const pages = Array.isArray(reply) ? reply : [reply];
  let confirmed = 0;
  try {
    for (const page of pages) {
      await send(page);
      confirmed++;
    }
  } catch (error) {
    // A later rejection cannot erase confirmation of an earlier page.
    // Repeating the old command would duplicate its confirmed content.
    // A confirmation could have committed a decision even if Telegram
    // definitely rejected the reply. Review it with a fresh command instead.
    if (!retainOnReject && confirmed === 0 && !telegramDeliveryUncertain(error)) {
      db.prepare("DELETE FROM settings WHERE key=? AND value='unconfirmed'").run(key);
    }
    throw error;
  }
  db.prepare("UPDATE settings SET value='1' WHERE key=? AND value='unconfirmed'").run(key);
}

module.exports = { sendCommandReply, sendAtomicCommandReply };
