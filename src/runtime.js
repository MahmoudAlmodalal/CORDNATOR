'use strict';
const { openDb, loadTrainers } = require('./db');
const { handleUpdate, deliverCard } = require('./bot');
const { authorized } = require('./archive');
const { sendSummary } = require('./summary');
const { sendReminders } = require('./reminders');
const { exportPending } = require('./exports');
const { sheetTargets, syncTrainerSheets } = require('./trainer-sheets');

// Both n8n triggers share one regular-mode process. Keep external writes in
// execution order, including when an earlier Telegram or OneDrive call fails.
let queue = Promise.resolve();
function run(options) {
  const next = queue.then(() => execute(options));
  queue = next.catch(() => {});
  return next;
}

async function execute({ filename, trainers, config, update, api, now = new Date() }) {
  if (update !== undefined && !authorized(update, config)) return;
  const db = openDb(filename);
  try {
    loadTrainers(db, trainers);
    const errors = [];
    async function attempt(action) {
      try { await action(); } catch (error) { errors.push(error); }
    }
    if (update !== undefined) {
      await attempt(() => handleUpdate(db, update, config, api, now));
    } else {
      await attempt(() => sendSummary(db, now, api.send));
      await attempt(() => sendReminders(db, now, api.send));
    }
    if (update === undefined || !errors.length) {
      for (const message of db.prepare('SELECT id FROM messages WHERE pending_view IS NOT NULL ORDER BY id').all()) {
        await attempt(() => deliverCard(db, api, message.id));
      }
    }
    await attempt(() => exportPending(db, api.upload));
    await attempt(() => syncTrainerSheets(db, sheetTargets(trainers), api.sheets, now));
    if (errors.length) throw errors[0];
  } finally {
    db.close();
  }
}

module.exports = { run };
