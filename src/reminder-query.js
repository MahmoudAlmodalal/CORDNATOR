'use strict';

const { sqlDeadline } = require('./sql-timestamps');

function reminderQueue(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  const due = sqlDeadline(`${prefix}due_at`);
  const last = sqlDeadline(`${prefix}last_reminder_for`);
  const unsent = `${prefix}status IN ('waiting', 'following') AND ${last} IS NOT ${due}`;
  return { due, unsent };
}

function unreadableReminderReceipt(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  const { due, unsent } = reminderQueue(alias);
  // A readable receipt for a previous deadline is normal after rescheduling.
  return `${unsent} AND ${due} IS NOT NULL AND ${prefix}last_reminder_for IS NOT NULL
    AND ${sqlDeadline(`${prefix}last_reminder_for`)} IS NULL`;
}

const { due, unsent } = reminderQueue('t');
const dueRemindersSql = `SELECT t.id, t.title, t.due_at, ${due} AS due_instant, r.name AS trainer, m.card_id
  FROM tasks t JOIN trainers r ON r.id = t.trainer_id
  LEFT JOIN messages m ON m.id = t.id AND m.type = 'request' AND m.task_id = t.id AND m.trainer_id = t.trainer_id
  WHERE ${unsent} AND ${due} <= ?
  ORDER BY ${due}, t.id`;
const dueReminderCountSql = `SELECT count(*) AS total FROM tasks t JOIN trainers r ON r.id = t.trainer_id
  WHERE ${unsent} AND ${due} <= ?`;
const unreadableReminderReceiptCountSql = `SELECT count(*) AS total FROM tasks t JOIN trainers r ON r.id = t.trainer_id
  WHERE ${unreadableReminderReceipt('t')}`;

module.exports = { reminderQueue, dueRemindersSql, dueReminderCountSql, unreadableReminderReceiptCountSql, unreadableReminderReceipt };
