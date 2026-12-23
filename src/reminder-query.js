'use strict';

const { sqlDeadline } = require('./sql-timestamps');
const { usableSavedCardIdSql } = require('./card-delivery-status');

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
// A broken card reference must not prevent any due reminder from sending.
const reminderRows = `SELECT t.id, t.title, t.due_at, ${due} AS due_instant, r.name AS trainer,
  CASE WHEN ${usableSavedCardIdSql('m.card_id')} THEN m.card_id END AS card_id
  FROM tasks t JOIN trainers r ON r.id = t.trainer_id
  LEFT JOIN messages m ON m.id = t.id AND m.type = 'request' AND m.task_id = t.id AND m.trainer_id = t.trainer_id AND m.review = 'recorded'
  WHERE ${unsent}`;
const dueRemindersSql = `${reminderRows} AND ${due} <= ? ORDER BY ${due}, t.id`;
const currentReminderSql = `${reminderRows} AND t.id=? AND ${due}=?`;
const dueReminderCountSql = `SELECT count(*) AS total FROM tasks t JOIN trainers r ON r.id = t.trainer_id
  WHERE ${unsent} AND ${due} <= ?`;
const markUnconfirmedReminderSql = `INSERT INTO reminder_unconfirmed(task_id,deadline)
  SELECT t.id,? FROM tasks t WHERE t.id=? AND ${due}=? AND ${unsent}
  ON CONFLICT(task_id) DO UPDATE SET deadline=excluded.deadline
    WHERE reminder_unconfirmed.deadline IS NOT excluded.deadline`;
// A receipt belongs to the delivered instant, not its original date spelling.
const markReminderSentSql = `UPDATE tasks SET last_reminder_for=due_at
  WHERE id=? AND ${sqlDeadline('due_at')}=?`;
function reminderAttemptMatches(taskAlias, attemptAlias, dueInstant = sqlDeadline(`${taskAlias}.due_at`)) {
  return `${attemptAlias}.task_id=${taskAlias}.id AND ${dueInstant}=${sqlDeadline(`${attemptAlias}.deadline`)}`;
}

function unconfirmedReminderSource(scoped) {
  // Start with the sparse record of attempts, not all assignments.
  return `FROM reminder_unconfirmed u CROSS JOIN tasks t JOIN trainers r ON r.id=t.trainer_id
    WHERE ${reminderAttemptMatches('t', 'u', due)} AND ${unsent}
    ${scoped ? 'AND t.trainer_id=?' : ''}`;
}

function unconfirmedReminderCountSql(scoped = false) {
  return `SELECT count(*) AS total ${unconfirmedReminderSource(scoped)}`;
}

// A receipt can outlive its exact archived request link. Keep it visible,
// but only offer a task card when the matching request still exists.
const hasTaskCard = `EXISTS (SELECT 1 FROM messages m WHERE m.id=t.id
  AND m.type='request' AND m.review='recorded' AND m.task_id=t.id AND m.trainer_id=t.trainer_id)`;

function unconfirmedReminderPageSql(scoped = false) {
  return `SELECT t.id, r.name, ${due} AS due_instant, ${hasTaskCard} AS has_task_card ${unconfirmedReminderSource(scoped)}
    AND u.task_id>? ORDER BY u.task_id LIMIT ?`;
}
const reminderReceiptIndex = 'reminder_receipts_by_id_v3';
const scopedReminderReceiptIndex = 'reminder_receipts_by_trainer_v3';

function unreadableReceiptSource(scoped) {
  // A newly upgraded archive may have no SQLite statistics. Use the matching
  // sparse index rather than letting an estimate choose all open tasks.
  const index = scoped ? scopedReminderReceiptIndex : reminderReceiptIndex;
  return `FROM tasks t INDEXED BY ${index} JOIN trainers r ON r.id=t.trainer_id
    WHERE ${unreadableReminderReceipt('t')} ${scoped ? 'AND t.trainer_id=?' : ''}`;
}

function unreadableReminderReceiptCountSql(scoped = false) {
  return `SELECT count(*) AS total ${unreadableReceiptSource(scoped)}`;
}

function unreadableReminderReceiptPageSql(scoped = false) {
  return `SELECT t.id, r.name, ${due} AS due_instant, ${hasTaskCard} AS has_task_card ${unreadableReceiptSource(scoped)}
    AND t.id>? ORDER BY t.id LIMIT ?`;
}

module.exports = { reminderQueue, dueRemindersSql, currentReminderSql, dueReminderCountSql, unreadableReminderReceipt,
  unreadableReminderReceiptCountSql, unreadableReminderReceiptPageSql, reminderReceiptIndex, scopedReminderReceiptIndex,
  markUnconfirmedReminderSql, markReminderSentSql, reminderAttemptMatches, unconfirmedReminderCountSql, unconfirmedReminderPageSql };
