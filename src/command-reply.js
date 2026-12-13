'use strict';

// Called by runtime's serial executor. Remember the command only after
// Telegram acknowledges the reply so an explicit failure can be replayed.
async function sendCommandReply(db, key, send, buildText) {
  if (db.prepare('SELECT 1 FROM settings WHERE key=?').get(key)) return;
  await send(buildText());
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'1')").run(key);
}

module.exports = { sendCommandReply };
