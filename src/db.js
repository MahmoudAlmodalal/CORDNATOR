'use strict';

function initSchema(db) {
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
      draft TEXT, card_id INTEGER UNIQUE, pending_view TEXT, card_view TEXT, revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY, trainer_id TEXT NOT NULL REFERENCES trainers(id), title TEXT NOT NULL,
      due_at TEXT, status TEXT NOT NULL DEFAULT 'waiting', last_reply_id INTEGER,
      last_reminder_for TEXT, due_draft TEXT
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS confirmed_replies ON messages(task_id,type,review);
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
    if (!db.prepare("SELECT 1 FROM pragma_table_info('trainers') WHERE name='active'").get()) {
      db.exec('ALTER TABLE trainers ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='card_view'").get()) {
      db.exec('ALTER TABLE messages ADD COLUMN card_view TEXT');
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

function readDirectory(trainers) {
  if (!Array.isArray(trainers)) throw new Error('Expected an array of trainers');
  const directory = new Map();
  for (const trainer of trainers) {
    if (typeof trainer?.id !== 'string' || !/^[\w-]{1,24}$/.test(trainer.id) || directory.has(trainer.id)
        || typeof trainer.name !== 'string' || !trainer.name.trim()) {
      throw new Error('Each trainer needs a name and a unique 1–24 character ASCII ID');
    }
    const identity = trainer.telegram_id;
    if (identity != null && (!(typeof identity === 'string' || typeof identity === 'number')
        || !/^[1-9]\d*$/.test(String(identity)) || !Number.isSafeInteger(Number(identity)))) {
      throw new Error(`Invalid Telegram user ID for trainer ${trainer.id}`);
    }
    if (trainer.alias != null && typeof trainer.alias !== 'string') throw new Error(`Invalid alias for ${trainer.id}`);
    directory.set(trainer.id, { ...trainer, telegram_id: identity == null ? null : String(identity) });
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

module.exports = { openDb, initSchema, transaction, loadTrainers };
