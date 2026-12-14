'use strict';
const { formatDeadline } = require('./dates');
const { isRateLimit, TelegramSendUnconfirmedError } = require('./provider-errors');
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

async function sendReminders(db, now, send) {
  const due = db.prepare(dueRemindersSql).all(now.getTime() / 1000);
  const markSent = db.prepare('UPDATE tasks SET last_reminder_for = ? WHERE id = ? AND due_at = ?');
  const markUnconfirmed = db.prepare(markUnconfirmedReminderSql);
  const failures = [];
  for (const task of due) {
    const dueAt = Math.round(task.due_instant * 1000);
    try {
      // Seconds of jitter are normal for the once-per-minute schedule.
      const headline = now.getTime() - dueAt >= 60_000 ? 'فات موعد' : 'حان موعد';
      const trainer = clip(task.trainer.replace(/\s+/gu, ' ').trim() || 'غير محدد', 250);
      const deadline = `\nالموعد: ${formatDeadline(dueAt)} بتوقيت القدس`;
      const header = `${headline} تكليف ${trainer} (#${task.id})${deadline}\n`;
      // Reserve the task number and deadline before truncating free-text fields.
      const message = header + clip(task.title, 4096 - header.length);
      if (task.card_id == null) await send(message);
      else await send(message, task.card_id);
    } catch (error) {
      failures.push(error);
      if (error instanceof TelegramSendUnconfirmedError) {
        // Telegram may have received the reminder, but no usable confirmation
        // returned. Keep this separate from delivery and the retry schedule.
        markUnconfirmed.run(new Date(dueAt).toISOString(), task.id, task.due_instant);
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
