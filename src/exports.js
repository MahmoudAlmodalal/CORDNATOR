'use strict';
const { archiveWorkbook, writeWorkbook, localTimestamp } = require('./archive-export');

const { statuses } = require('./labels');
const trackingColumns = [
  { header: 'معرّف التكليف', key: 'id', width: 16 },
  { header: 'العنوان', key: 'title', width: 45 },
  { header: 'المدرب', key: 'name', width: 24 },
  { header: 'الموعد (القدس)', key: 'due_at', width: 23 },
  { header: 'الحالة', key: 'status', width: 21 },
  { header: 'آخر رد مؤكّد', key: 'last_reply', width: 65 },
];

function trackingWorkbook(db) {
  const tasks = db.prepare(`
    SELECT t.id, t.title, tr.name, t.due_at, t.status, reply.original_text AS last_reply
    FROM tasks t JOIN trainers tr ON tr.id = t.trainer_id
    LEFT JOIN messages reply ON reply.id = t.last_reply_id AND reply.task_id = t.id
      AND reply.type = 'reply' AND reply.review = 'confirmed'
    ORDER BY t.id
  `).all();
  const rows = tasks.map(task => ({
    ...task, due_at: localTimestamp(task.due_at), status: statuses[task.status],
  }));
  return writeWorkbook('متابعة التكليفات', trackingColumns, rows);
}

// Persist the pending generation in the same transaction as the Telegram action.
function markDirty(db) {
  db.prepare(`INSERT INTO settings(key, value) VALUES ('export_pending', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`).run();
}

// Called by the single serial workflow executor. Both reads precede either upload.
async function exportPending(db, upload) {
  const pending = db.prepare("SELECT value FROM settings WHERE key = 'export_pending'").get();
  if (!pending) return;
  const [archive, tracking] = await Promise.all([archiveWorkbook(db), trackingWorkbook(db)]);
  await upload('أرشيف الرسائل.xlsx', archive);
  await upload('متابعة التكليفات.xlsx', tracking);
  db.prepare("DELETE FROM settings WHERE key = 'export_pending' AND value = ?").run(pending.value);
}

module.exports = { markDirty, exportPending, trackingWorkbook };
