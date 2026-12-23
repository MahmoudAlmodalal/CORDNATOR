'use strict';
const { confirmedReplyOrder, confirmedLink, awaitingReview, excludedFromReview, replyOutcome } = require('./replies');
const { reminderQueue, unreadableReminderReceipt, reminderReceiptIndex, scopedReminderReceiptIndex } = require('./reminder-query');
const { sqlDeadline, sqlExactInstant } = require('./sql-timestamps');
const { awaitingIntake } = require('./archive');
const { awaitingCorrection } = require('./corrections');
const { maxExportGeneration } = require('./export-receipts');
const { inconsistentCardDelivery, invalidSavedCardIdSql } = require('./card-delivery-status');

// A cast alone turns damaged text into a plausible counter. Require an
// exact positive integer round trip and never wrap an exhausted generation.
const markDirtySql = `INSERT INTO settings(key, value) VALUES ('export_pending', '1')
  ON CONFLICT(key) DO UPDATE SET value = CASE
    WHEN CAST(value AS INTEGER) = ${maxExportGeneration} THEN 'exhausted' ELSE CAST(value AS INTEGER) + 1 END
  WHERE CAST(value AS INTEGER) > 0 AND value = CAST(CAST(value AS INTEGER) AS TEXT) COLLATE BINARY`;
const lastReplyMigrationKey = 'last_reply_same_trainer_v5';
// Bump when a classifier release changes the outcome of existing proposals.
const pendingOutcomeMigrationKey = 'pending_reply_outcome_v33';

function refreshPendingOutcomes(db) {
  const scope = `${awaitingReview('')} AND task_id IS NULL AND outcome IN ('done','followup')`;
  const batch = db.prepare(`SELECT id, original_text, outcome FROM messages
    WHERE id > ? AND ${scope} ORDER BY id LIMIT 200`);
  const update = db.prepare('UPDATE messages SET outcome=? WHERE id=?');
  // Message IDs used by the bot are positive. Walk the primary key in
  // batches rather than retaining all queued message bodies in memory.
  let after = 0;
  for (let rows = batch.all(after); rows.length; rows = batch.all(after)) {
    for (const row of rows) {
      const outcome = replyOutcome(row.original_text);
      if (outcome !== row.outcome) update.run(outcome, row.id);
    }
    after = rows[rows.length - 1].id;
  }
}

// Older backups may omit these fields; the runtime adds them on open.
const additiveColumns = [
  ['trainers', 'active', 'INTEGER NOT NULL DEFAULT 1'],
  ['messages', 'card_view', 'TEXT'],
  ['messages', 'card_creation_unconfirmed', 'INTEGER NOT NULL DEFAULT 0'],
  ['tasks', 'due_cleared', 'INTEGER NOT NULL DEFAULT 0'],
];

function markDirty(db) {
  db.prepare(markDirtySql).run();
}

function initSchema(db) {
  const reminders = reminderQueue();
  const received = sqlExactInstant('received_at');
  db.exec(`
    CREATE TABLE IF NOT EXISTS trainers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, alias TEXT, telegram_id TEXT UNIQUE,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, message_key TEXT UNIQUE NOT NULL, original_text TEXT NOT NULL,
      received_at TEXT NOT NULL, original_at TEXT, origin_user_id TEXT, origin_name TEXT,
      trainer_id TEXT REFERENCES trainers(id), type TEXT NOT NULL DEFAULT 'unknown',
      review TEXT NOT NULL DEFAULT 'pending', outcome TEXT, task_id INTEGER, candidate_id INTEGER,
      draft TEXT, card_id INTEGER UNIQUE, pending_view TEXT, card_view TEXT, revision INTEGER NOT NULL DEFAULT 0,
      card_creation_unconfirmed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY, trainer_id TEXT NOT NULL REFERENCES trainers(id), title TEXT NOT NULL,
      due_at TEXT, status TEXT NOT NULL DEFAULT 'waiting', last_reply_id INTEGER,
      last_reminder_for TEXT, due_draft TEXT, due_cleared INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reminder_unconfirmed (
      task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      deadline TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS clear_unconfirmed_reminder_v3 AFTER UPDATE OF due_at,status,last_reminder_for ON tasks
    WHEN NEW.status NOT IN ('waiting','following')
      OR ${sqlDeadline('OLD.due_at')} IS NOT ${sqlDeadline('NEW.due_at')}
      OR (${sqlDeadline('NEW.last_reminder_for')} IS NOT NULL
        AND ${sqlDeadline('NEW.last_reminder_for')} = ${sqlDeadline('NEW.due_at')})
    BEGIN
      DELETE FROM reminder_unconfirmed WHERE task_id=NEW.id;
    END;
    DROP TRIGGER IF EXISTS clear_unconfirmed_reminder;
    CREATE TRIGGER IF NOT EXISTS delete_unconfirmed_reminder AFTER DELETE ON tasks
    BEGIN
      DELETE FROM reminder_unconfirmed WHERE task_id=OLD.id;
    END;
    CREATE INDEX IF NOT EXISTS confirmed_replies ON messages(task_id,type,review);
    CREATE INDEX IF NOT EXISTS confirmed_reply_audit_id ON messages(id)
      WHERE type='reply' AND review='confirmed' AND outcome IN ('done','followup');
    CREATE INDEX IF NOT EXISTS confirmed_reply_audit_trainer ON messages(trainer_id,id)
      WHERE type='reply' AND review='confirmed' AND outcome IN ('done','followup');
    CREATE INDEX IF NOT EXISTS reply_review_candidates ON messages(candidate_id,trainer_id)
      WHERE ${awaitingReview('')};
    CREATE INDEX IF NOT EXISTS reply_review_excluded ON messages(trainer_id,id) WHERE ${excludedFromReview('')};
    CREATE INDEX IF NOT EXISTS intake_by_received_v2 ON messages(review,task_id,(${received}) IS NULL,${received},id)
      WHERE ${awaitingIntake('')};
    CREATE INDEX IF NOT EXISTS intake_by_trainer_received_v2 ON messages(trainer_id,review,task_id,(${received}) IS NULL,${received},id)
      WHERE ${awaitingIntake('')};
    CREATE INDEX IF NOT EXISTS corrections_by_received_v2 ON messages((${received}) IS NULL,${received},id)
      WHERE ${awaitingCorrection('')};
    CREATE INDEX IF NOT EXISTS corrections_by_trainer_received_v2 ON messages(trainer_id,(${received}) IS NULL,${received},id)
      WHERE ${awaitingCorrection('')};
    CREATE INDEX IF NOT EXISTS pending_cards ON messages(id) WHERE pending_view IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pending_cards_by_trainer ON messages(trainer_id,id) WHERE pending_view IS NOT NULL;
    -- Archive scans stream in forwarding order, keeping unreadable dates last.
    CREATE INDEX IF NOT EXISTS archive_by_received_v2 ON messages((${received}) IS NULL,${received},id);
    DROP INDEX IF EXISTS archive_by_received;
    DROP INDEX IF EXISTS intake_by_received;
    DROP INDEX IF EXISTS intake_by_trainer_received;
    DROP INDEX IF EXISTS corrections_by_received;
    DROP INDEX IF EXISTS corrections_by_trainer_received;
    -- Version expressions and partial predicates when SQL deadline rules change.
    CREATE INDEX IF NOT EXISTS unsent_reminders_calendar_v3 ON tasks(${reminders.due},id)
      WHERE ${reminders.unsent};
    CREATE INDEX IF NOT EXISTS ${reminderReceiptIndex} ON tasks(id,trainer_id)
      WHERE ${unreadableReminderReceipt()};
    CREATE INDEX IF NOT EXISTS ${scopedReminderReceiptIndex} ON tasks(trainer_id,id)
      WHERE ${unreadableReminderReceipt()};
    DROP INDEX IF EXISTS unsent_reminders_instant;
    DROP INDEX IF EXISTS unsent_reminders;
    CREATE INDEX IF NOT EXISTS tasks_by_trainer ON tasks(trainer_id);
    CREATE INDEX IF NOT EXISTS open_tasks_by_deadline_v3 ON tasks(${sqlDeadline('due_at')},id)
      WHERE status IN ('waiting', 'following');
    DROP INDEX IF EXISTS unsent_reminders_calendar;
    DROP INDEX IF EXISTS reminder_receipts_by_id;
    DROP INDEX IF EXISTS reminder_receipts_by_trainer;
    DROP INDEX IF EXISTS open_tasks_by_deadline;
    DROP INDEX IF EXISTS unsent_reminders_calendar_v2;
    DROP INDEX IF EXISTS open_tasks_by_deadline_v2;
    DROP INDEX IF EXISTS reminder_receipts_by_id_v2;
    DROP INDEX IF EXISTS reminder_receipts_by_trainer_v2;
    DROP TRIGGER IF EXISTS clear_unconfirmed_reminder_v2;
    CREATE INDEX IF NOT EXISTS trainer_recorded_notes ON messages(trainer_id,COALESCE(original_at,received_at),id)
      WHERE type='note' AND review='recorded';
    -- Page review cards by local ID without sorting a trainer's entire note history.
    CREATE INDEX IF NOT EXISTS trainer_recorded_notes_by_id ON messages(trainer_id,id)
      WHERE type='note' AND review='recorded';
    -- A newly queued export starts at generation 1. Receipts and issues
    -- left without a pending export do not belong to it. Preserve any
    -- provider-wide throttle; an UPSERT of an existing export skips this trigger.
    CREATE TRIGGER IF NOT EXISTS clear_stale_receipts_for_new_export_v2 AFTER INSERT ON settings
    WHEN NEW.key = 'export_pending'
    BEGIN
      DELETE FROM settings WHERE key IN ('export_archive_uploaded', 'export_archive_snapshot', 'export_last_issue');
    END;
    DROP TRIGGER IF EXISTS clear_stale_receipts_for_new_export;
    CREATE TRIGGER IF NOT EXISTS refresh_exports_after_trainer_rename_v2 AFTER UPDATE OF name ON trainers
    WHEN NEW.name IS NOT OLD.name AND (
      EXISTS (SELECT 1 FROM messages WHERE trainer_id=NEW.id) OR
      EXISTS (SELECT 1 FROM tasks WHERE trainer_id=NEW.id)
    )
    BEGIN
      ${markDirtySql};
    END;
    DROP TRIGGER IF EXISTS refresh_exports_after_trainer_rename;
    CREATE TRIGGER IF NOT EXISTS refresh_request_card AFTER UPDATE OF status,last_reply_id ON tasks
    WHEN NEW.status IS NOT OLD.status OR NEW.last_reply_id IS NOT OLD.last_reply_id
    BEGIN
      UPDATE messages SET pending_view='{}', revision=revision+1
      WHERE id=NEW.id AND card_id IS NOT NULL;
    END;
    CREATE TRIGGER IF NOT EXISTS refresh_detached_card AFTER UPDATE OF task_id,candidate_id ON messages
    WHEN NEW.type='reply' AND NEW.card_id IS NOT NULL AND
      ((OLD.task_id IS NOT NULL AND NEW.task_id IS NULL) OR
       (OLD.candidate_id IS NOT NULL AND NEW.candidate_id IS NULL))
    BEGIN
      UPDATE messages SET pending_view='{}', revision=revision+1 WHERE id=NEW.id;
    END;
  `);
  transaction(db, () => {
    const hasColumn = db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?');
    for (const [table, name, definition] of additiveColumns) {
      if (!hasColumn.get(table, name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
    // Legacy trackers gain the marker column above. Keep the diagnostic
    // sparse even when the saved archive contains a large message history.
    db.exec(`CREATE INDEX IF NOT EXISTS inconsistent_card_delivery_by_id
      ON messages(id) WHERE ${inconsistentCardDelivery}`);
    db.exec(`CREATE INDEX IF NOT EXISTS invalid_saved_card_ids
      ON messages(card_id) WHERE ${invalidSavedCardIdSql()}`);
    if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get(lastReplyMigrationKey)) {
      const updated = db.prepare(`
        WITH latest AS (
          SELECT t.id AS task_id, (
            SELECT reply.id FROM messages reply WHERE ${confirmedLink('reply', 't')}
            ORDER BY ${confirmedReplyOrder('reply')} LIMIT 1
          ) AS reply_id FROM tasks t
        )
        UPDATE tasks SET last_reply_id=latest.reply_id FROM latest
        WHERE tasks.id=latest.task_id AND tasks.last_reply_id IS NOT latest.reply_id
      `).run();
      if (updated.changes) markDirty(db);
      db.prepare("INSERT INTO settings(key,value) VALUES(?,'1')").run(lastReplyMigrationKey);
    }
    if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get(pendingOutcomeMigrationKey)) {
      refreshPendingOutcomes(db);
      db.prepare("INSERT INTO settings(key,value) VALUES(?,'1')").run(pendingOutcomeMigrationKey);
    }
  });
}

function openDb(filename = ':memory:') {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  initSchema(db);
  return db;
}

function transaction(db, work) {
  if (typeof db.transaction === 'function') {
    return db.transaction(work);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

class TrainerDirectoryError extends Error {}
class TrainerDisplayNameError extends TrainerDirectoryError {}

// Only validate that a label has something to display. Do not strip direction
// marks or joiners from a real name before storing or showing it.
const visibleNameCharacter = /[^\s\p{Cc}\p{Cs}\p{Default_Ignorable_Code_Point}]/u;

function readDirectory(trainers) {
  if (!Array.isArray(trainers)) throw new TrainerDirectoryError('Expected an array of trainers in trainers.json');
  const directory = new Map();
  const telegramOwners = new Map();
  for (const trainer of trainers) {
    if (typeof trainer?.id !== 'string' || !/^[\w-]{1,24}$/.test(trainer.id) || directory.has(trainer.id)) {
      throw new TrainerDirectoryError('Each trainer needs a unique 1–24 character ASCII ID');
    }
    if (typeof trainer.name !== 'string' || !visibleNameCharacter.test(trainer.name)) {
      throw new TrainerDisplayNameError('Each trainer name must contain a visible character');
    }
    const identity = trainer.telegram_id;
    if (identity != null && (!(typeof identity === 'string' || typeof identity === 'number')
        || !/^[1-9]\d*$/.test(String(identity)) || !Number.isSafeInteger(Number(identity)))) {
      throw new TrainerDirectoryError(`Invalid Telegram user ID for trainer ${trainer.id}`);
    }
    if (trainer.alias != null && typeof trainer.alias !== 'string') throw new TrainerDirectoryError(`Invalid alias for ${trainer.id}`);
    const telegramId = identity == null ? null : String(identity);
    if (telegramId != null) {
      const owner = telegramOwners.get(telegramId);
      if (owner) throw new TrainerDirectoryError(`Trainers ${owner} and ${trainer.id} share a Telegram user ID`);
      telegramOwners.set(telegramId, trainer.id);
    }
    directory.set(trainer.id, { ...trainer, telegram_id: telegramId });
  }
  return directory;
}

function loadTrainers(db, trainers) {
  const directory = readDirectory(trainers);
  const upsert = db.prepare(`INSERT INTO trainers(id,name,alias,telegram_id) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,alias=excluded.alias,telegram_id=excluded.telegram_id,active=1
    WHERE trainers.active=0 OR trainers.name IS NOT excluded.name OR trainers.alias IS NOT excluded.alias
       OR trainers.telegram_id IS NOT excluded.telegram_id`);
  transaction(db, () => {
    // Release old identities before inserting any replacements, including swaps.
    const retire = db.prepare('UPDATE trainers SET active=0, telegram_id=NULL WHERE id=?');
    for (const row of db.prepare('SELECT id, telegram_id FROM trainers WHERE active=1').all()) {
      const next = directory.get(row.id);
      if (!next || next.telegram_id !== row.telegram_id) {
        retire.run(row.id);
      }
    }
    for (const trainer of directory.values()) {
      upsert.run(trainer.id, trainer.name, trainer.alias || null, trainer.telegram_id);
    }
  });
}

module.exports = { openDb, initSchema, transaction, readDirectory, loadTrainers, markDirty, additiveColumns,
  lastReplyMigrationKey, pendingOutcomeMigrationKey, TrainerDirectoryError, TrainerDisplayNameError };
