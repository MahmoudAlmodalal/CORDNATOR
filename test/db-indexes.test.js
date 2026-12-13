'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, initSchema } = require('../src/db');
const { dueRemindersSql, dueReminderCountSql } = require('../src/reminder-query');
const { sqlInstant } = require('../src/sql-timestamps');
const { awaitingReview, excludedFromReview } = require('../src/replies');
const { parsePendingRequest, sendOpenTasks } = require('../src/summary');

test('upgrading an existing archive narrows minute checks to pending cards and unsent reminders', t => {
  const db = openDb();
  t.after(() => db.close());
  const due = '2026-12-12T12:00:00.000Z';
  db.exec(`
    DROP INDEX IF EXISTS pending_cards;
    DROP INDEX IF EXISTS unsent_reminders_calendar;
    CREATE INDEX unsent_reminders ON tasks(due_at,id)
      WHERE status IN ('waiting', 'following') AND last_reminder_for IS NOT due_at;
    CREATE INDEX unsent_reminders_instant ON tasks(${sqlInstant('due_at')},id)
      WHERE status IN ('waiting', 'following') AND ${sqlInstant('last_reminder_for')} IS NOT ${sqlInstant('due_at')};
    INSERT INTO trainers(id,name) VALUES ('a','مدرب تجريبي');
    WITH RECURSIVE old(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM old WHERE id<2000)
    INSERT INTO messages(id,message_key,original_text,received_at) SELECT id,'test:'||id,'أرشيف', '${due}' FROM old;
    INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reminder_for)
      SELECT id,'a','تكليف قديم','${due}','waiting','${due}' FROM messages;
    UPDATE tasks SET last_reminder_for=NULL WHERE id=1 OR id=2;
    UPDATE tasks SET status='done' WHERE id=2;
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(3000,'a','تاريخ قديم غير صالح','now');
    UPDATE messages SET pending_view='{}' WHERE id=1;
  `);
  initSchema(db);
  initSchema(db);
  const cutoff = Date.parse(due) / 1000;
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='unsent_reminders'").get(), undefined);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='unsent_reminders_instant'").get(), undefined);
  const pending = 'SELECT id FROM messages WHERE pending_view IS NOT NULL ORDER BY id';
  const plan = (sql, ...args) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail).join('\n');
  assert.match(plan(pending), /USING (?:COVERING )?INDEX pending_cards/u);
  assert.match(plan(dueRemindersSql, cutoff), /USING (?:COVERING )?INDEX unsent_reminders_calendar \(<expr><\?\)/u);
  assert.match(plan(dueReminderCountSql, cutoff), /USING (?:COVERING )?INDEX unsent_reminders_calendar \(<expr><\?\)/u);
  assert.match(plan(`SELECT 1 FROM messages m WHERE ${awaitingReview()} AND m.candidate_id=? AND m.trainer_id=? LIMIT 1`, 1, 'a'),
    /USING (?:COVERING )?INDEX reply_review_candidates/u);
  assert.match(plan(`SELECT COUNT(*) FROM messages m WHERE ${excludedFromReview()} AND m.trainer_id=?`, 'a'),
    /USING (?:COVERING )?INDEX reply_review_excluded/u);
  assert.deepEqual(db.prepare(pending).all().map(row => row.id), [1]);
  assert.deepEqual(db.prepare(dueRemindersSql).all(cutoff).map(row => row.id), [1]);
  db.exec('UPDATE messages SET pending_view=NULL WHERE id=1; UPDATE tasks SET last_reminder_for=due_at WHERE id=1');
  assert.deepEqual(db.prepare(pending).all(), []);
  assert.deepEqual(db.prepare(dueRemindersSql).all(cutoff), []);
  assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 2000);
});

test('trainer lookups use their indexes and KPI notes keep original message order', t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title) VALUES (1,'a','تكليف أول'),(2,'b','تكليف آخر');
    INSERT INTO messages(id,message_key,original_text,received_at,original_at,trainer_id,type,review) VALUES
      (1,'test:1','ملاحظة','2026-01-15T12:00:00Z','2026-01-15T11:00:00Z','a','note','recorded'),
      (2,'test:2','ملاحظة','2026-01-15T13:00:00Z','2026-01-15T10:00:00Z','a','note','recorded'),
      (3,'test:3','ملاحظة','2026-01-15T09:00:00Z',NULL,'b','note','recorded'),
      (4,'test:4','ملاحظة','2026-01-15T08:00:00Z',NULL,'a','note','pending');`);
  const tasks = 'SELECT id FROM tasks WHERE trainer_id=?';
  const notes = `SELECT id, original_text, COALESCE(original_at,received_at) AS sent_at
    FROM messages WHERE type='note' AND review='recorded' AND trainer_id=? ORDER BY sent_at,id`;
  const plan = query => db.prepare('EXPLAIN QUERY PLAN ' + query).all('a').map(row => row.detail).join('\n');
  assert.match(plan(tasks), /INDEX tasks_by_trainer/u);
  assert.match(plan(notes), /INDEX trainer_recorded_notes/u);
  assert.doesNotMatch(plan(notes), /TEMP B-TREE/u);
  assert.deepEqual(db.prepare(tasks).all('a').map(row => row.id), [1]);
  assert.deepEqual(db.prepare(notes).all('a').map(row => row.id), [2, 1]);
});

test('date-filtered reports read only open tasks in the local calendar window after upgrading', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`
    DROP INDEX IF EXISTS open_tasks_by_deadline;
    INSERT INTO trainers(id,name) VALUES ('a','مدرب تجريبي');
    WITH RECURSIVE other(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM other WHERE id<5000)
    INSERT INTO tasks(id,trainer_id,title,due_at)
      SELECT id,'a','تكليف أقدم','2026-10-24T20:59:59Z' FROM other;
    INSERT INTO tasks(id,trainer_id,title,due_at,status) VALUES
      (5001,'a','أول الفترة','2026-10-24T21:00:00Z','waiting'),
      (5002,'a','آخر الفترة','2026-10-31T21:59:59Z','following'),
      (5003,'a','بعد الفترة','2026-10-31T22:00:00Z','waiting'),
      (5004,'a','مكتمل','2026-10-28T03:00:00Z','done'),
      (5005,'a','بلا موعد',NULL,'waiting'),
      (5006,'a','تاريخ غير صالح','2026-10-32T00:00:00Z','waiting');
  `);
  initSchema(db);
  initSchema(db);
  let queryPlan, selected;
  const observed = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes('SELECT tasks.id, tasks.trainer_id')) return statement;
    return { all(...args) {
      queryPlan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail).join('\n');
      const rows = statement.all(...args);
      selected = rows.map(row => row.id);
      return rows;
    } };
  } };
  const command = { message_id: 1, chat: { id: 1 }, text: '/pending ٧ أيام' };
  const messages = [];
  await sendOpenTasks(observed, new Date('2026-10-24T21:10:00Z'), command,
    parsePendingRequest(command), text => { messages.push(text); });
  assert.match(queryPlan, /SEARCH tasks USING INDEX open_tasks_by_deadline/u);
  assert.deepEqual(selected, [5001, 5002]);
  assert.match(messages[0], /أول الفترة[^\n]+#5001/u);
  assert.match(messages[0], /آخر الفترة[^\n]+#5002/u);
});
