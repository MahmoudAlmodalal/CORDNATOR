'use strict';
const { formatDeadline } = require('./dates');
const { isRateLimit, ProviderRequestError, TelegramCredentialUnavailableError } = require('./provider-errors');
const { dueRemindersSql, dueReminderCountSql, unreadableReminderReceiptCountSql,
  markUnconfirmedReminderSql, unconfirmedReminderCountSql } = require('./reminder-query');

function clip(text, limit) {
  return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
}

function dueReminderCount(db, now) {
  return db.prepare(dueReminderCountSql).get(now.getTime() / 1000).total;
}

function unreadableReminderReceiptCount(db) {
  return db.prepare(unreadableReminderReceiptCountSql()).get().total;
}

function unconfirmedReminderCount(db) {
  return db.prepare(unconfirmedReminderCountSql()).get().total;
}

function definitelyNotDelivered(error) {
  // Resolve a failure before transmission, or a definitive rejection; timeouts,
  // server errors and unreadable replies still leave delivery uncertain.
  return error instanceof TelegramCredentialUnavailableError ||
    (error instanceof ProviderRequestError && error.status >= 400 && error.status < 500 && error.status !== 408);
}

async function sendReminders(db, now, send) {
  const due = db.prepare(dueRemindersSql).all(now.getTime() / 1000);
  const markSent = db.prepare('UPDATE tasks SET last_reminder_for = ? WHERE id = ? AND due_at = ?');
  const markUnconfirmed = db.prepare(markUnconfirmedReminderSql);
  const clearUnconfirmed = db.prepare('DELETE FROM reminder_unconfirmed WHERE task_id=? AND deadline=?');
  const failures = [];
  for (const task of due) {
    const dueAt = Math.round(task.due_instant * 1000);
    const canonicalDeadline = new Date(dueAt).toISOString();
    let startedHere = false;
    try {
      // Seconds of jitter are normal for the once-per-minute schedule.
      const headline = now.getTime() - dueAt >= 60_000 ? 'فات موعد' : 'حان موعد';
      const trainer = clip(task.trainer.replace(/\s+/gu, ' ').trim() || 'غير محدد', 250);
      const deadline = `\nالموعد: ${formatDeadline(dueAt)} بتوقيت القدس`;
      const header = `${headline} تكليف ${trainer} (#${task.id})${deadline}\n`;
      // Reserve the task number and deadline before truncating free-text fields.
      const message = header + clip(task.title, 4096 - header.length);
      // Commit before the provider call. If we stop while waiting for the
      // reply, the next check cannot mistake this for a never-attempted send.
      startedHere = markUnconfirmed.run(canonicalDeadline, task.id, task.due_instant).changes > 0;
      if (task.card_id == null) await send(message);
      else await send(message, task.card_id);
    } catch (error) {
      failures.push(error);
      if (startedHere && definitelyNotDelivered(error)) {
        // This failure only settles this attempt. If a prior uncertain attempt
        // existed for the same deadline, keep it until delivery is confirmed.
        clearUnconfirmed.run(task.id, canonicalDeadline);
      }
      if (isRateLimit(error)) break;
      continue;
    }
    markSent.run(task.due_at, task.id, task.due_at);
  }
  if (failures.length) throw new AggregateError(failures, 'تعذّر إرسال بعض التذكيرات');
}

async function remindDuringDirectoryFailure(db, now, telegram, directoryError) {
  // Previously saved deadlines can still remind the private coordinator.
  // Neither a successful send nor a Telegram deferral clears the configuration failure.
  try {
    if (telegram.ready()) await sendReminders(db, now, telegram.send);
    telegram.finish();
  } catch (deliveryError) {
    throw new AggregateError([directoryError, deliveryError], `${directoryError.message}; reminder delivery also failed`);
  }
  throw directoryError;
}

module.exports = { sendReminders, dueReminderCount, unreadableReminderReceiptCount, unconfirmedReminderCount, remindDuringDirectoryFailure };
