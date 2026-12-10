'use strict';

async function sendReminders(db, now, send) {
  const due = db.prepare(`
    SELECT t.id, t.title, t.due_at, r.name AS trainer
    FROM tasks t JOIN trainers r ON r.id = t.trainer_id
    WHERE t.status IN ('waiting', 'following')
      AND t.due_at <= ? AND t.last_reminder_for IS NOT t.due_at
    ORDER BY t.due_at, t.id
  `).all(now.toISOString());
  const markSent = db.prepare('UPDATE tasks SET last_reminder_for = ? WHERE id = ? AND due_at = ?');
  const failures = [];
  for (const task of due) {
    try {
      const text = `حان موعد تكليف ${task.trainer} (#${task.id})\n${task.title}`;
      await send(text.length > 4096 ? text.slice(0, 4095).replace(/[\uD800-\uDBFF]$/u, '') + '…' : text);
    } catch (error) {
      failures.push(error);
      continue;
    }
    markSent.run(task.due_at, task.id, task.due_at);
  }
  if (failures.length) throw new AggregateError(failures, 'تعذّر إرسال بعض التذكيرات');
}

module.exports = { sendReminders };
