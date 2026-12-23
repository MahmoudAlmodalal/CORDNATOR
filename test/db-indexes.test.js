'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { copyFileSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openDb, initSchema } = require('../src/db');
const { dueRemindersSql, currentReminderSql, dueReminderCountSql, unreadableReminderReceiptCountSql,
  unreadableReminderReceiptPageSql } = require('../src/reminder-query');
const { sqlInstant, sqlCalendarInstant, sqlExactInstant } = require('../src/sql-timestamps');
const { awaitingReview, excludedFromReview } = require('../src/replies');
const { awaitingCorrection } = require('../src/corrections');
const { parsePendingRequest, sendOpenTasks } = require('../src/summary');

test('card delivery corruption count uses a sparse index after an older tracker is upgraded', t => {
  const { inconsistentCardCountSql } = require('../src/card-delivery-status');
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-card-state-index-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tracker.sqlite');
  const old = openDb(file);
  try {
    old.exec(`DROP INDEX inconsistent_card_delivery_by_id;
      ALTER TABLE messages DROP COLUMN card_creation_unconfirmed;
      WITH RECURSIVE entries(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM entries WHERE id<2000)
      INSERT INTO messages(id,message_key,original_text,received_at)
      SELECT id,'fixture:'||id,'synthetic','2026-01-15T10:00:00Z' FROM entries;`);
  } finally { old.close(); }
  const db = openDb(file);
  t.after(() => db.close());
  assert.equal(db.prepare(inconsistentCardCountSql).get().total, 0);
  db.exec('UPDATE messages SET card_creation_unconfirmed=1 WHERE id=1999;');
  assert.equal(db.prepare(inconsistentCardCountSql).get().total, 1);
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + inconsistentCardCountSql).all().map(row => row.detail).join(' ');
  assert.match(plan, /INDEX inconsistent_card_delivery_by_id/u);
});

test('the deadline schema upgrade suppresses stored year-zero reminders and keeps valid ones', async t => {
  const { sendReminders } = require('../src/reminders');
  const { invalidDeadlineCount } = require('../src/summary');
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-deadline-schema-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tracker.sqlite');
  const old = openDb(file);
  try {
    const oldDue = sqlCalendarInstant('due_at');
    const oldLast = sqlCalendarInstant('last_reminder_for');
    const oldOpen = "status IN ('waiting', 'following')";
    const oldUnsent = `${oldOpen} AND ${oldLast} IS NOT ${oldDue}`;
    const oldUnreadable = `${oldUnsent} AND ${oldDue} IS NOT NULL AND last_reminder_for IS NOT NULL AND ${oldLast} IS NULL`;
    // Replace the fresh schema objects with their prior definitions before opening again.
    old.exec(`DROP INDEX IF EXISTS unsent_reminders_calendar_v3;
      DROP INDEX IF EXISTS reminder_receipts_by_id_v3;
      DROP INDEX IF EXISTS reminder_receipts_by_trainer_v3;
      DROP INDEX IF EXISTS open_tasks_by_deadline_v3;
      DROP TRIGGER IF EXISTS clear_unconfirmed_reminder_v3;
      CREATE INDEX IF NOT EXISTS unsent_reminders_calendar ON tasks(${oldDue},id) WHERE ${oldUnsent};
      CREATE INDEX IF NOT EXISTS reminder_receipts_by_id ON tasks(id,trainer_id) WHERE ${oldUnreadable};
      CREATE INDEX IF NOT EXISTS reminder_receipts_by_trainer ON tasks(trainer_id,id) WHERE ${oldUnreadable};
      CREATE INDEX IF NOT EXISTS open_tasks_by_deadline ON tasks(${oldDue},id) WHERE ${oldOpen};
      CREATE TRIGGER IF NOT EXISTS clear_unconfirmed_reminder AFTER UPDATE OF due_at,status,last_reminder_for ON tasks
      WHEN ${sqlCalendarInstant('OLD.due_at')} IS NOT ${sqlCalendarInstant('NEW.due_at')}
      BEGIN DELETE FROM reminder_unconfirmed WHERE task_id=NEW.id; END;
      INSERT INTO trainers(id,name) VALUES ('a','مدرّب تجريبي');
      INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
        (1,'a','موعد تالف','0000-02-29T12:00:00Z',NULL),
        (2,'a','تذكير صالح','2028-02-29T11:00:00Z',NULL),
        (3,'a','إيصال قديم غير صالح','2028-03-01T10:00:00Z','0000-01-01T12:00:00Z');`);
  } finally { old.close(); }

  const db = openDb(file);
  try {
    initSchema(db);
    const now = new Date('2028-02-29T11:00:00Z');
    assert.equal(invalidDeadlineCount(db), 1);
    assert.equal(db.prepare(unreadableReminderReceiptCountSql()).get().total, 1);
    assert.equal(db.prepare(unreadableReminderReceiptCountSql(true)).get('a').total, 1);
    assert.equal(db.prepare('SELECT due_at FROM tasks WHERE id=1').get().due_at, '0000-02-29T12:00:00Z');
    const sent = [];
    await sendReminders(db, now, async text => sent.push(text));
    assert.equal(sent.length, 1);
    assert.match(sent[0], /تذكير صالح/u);
    assert.equal(db.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for, null);
    assert.doesNotMatch(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('unsent_reminders_calendar','open_tasks_by_deadline','reminder_receipts_by_id','reminder_receipts_by_trainer','clear_unconfirmed_reminder')").all().map(row => row.name).join(' '), /reminder|deadline/u);
  } finally { db.close(); }
});

test('upgrading an existing archive narrows minute checks to pending cards and unsent reminders', t => {
  const db = openDb();
  t.after(() => db.close());
  const due = '2026-12-12T12:00:00.000Z';
  db.exec(`
    DROP INDEX IF EXISTS pending_cards;
    DROP INDEX IF EXISTS unsent_reminders_calendar_v3;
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
  assert.match(plan(dueRemindersSql, cutoff), /USING (?:COVERING )?INDEX unsent_reminders_calendar_v3 \(<expr><\?\)/u);
  assert.match(plan(currentReminderSql, 1, cutoff), /SEARCH t USING INTEGER PRIMARY KEY \(rowid=\?\)/u);
  assert.match(plan(dueReminderCountSql, cutoff), /USING (?:COVERING )?INDEX unsent_reminders_calendar_v3 \(<expr><\?\)/u);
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

test('an upgraded tracker counts and pages only unreadable reminder receipts, even in a large archive', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-reminder-index-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const original = join(dir, 'before-indexes.sqlite');
  const restored = join(dir, 'restored.sqlite');
  const old = openDb(original);
  try {
    old.exec(`
      DROP INDEX reminder_receipts_by_id_v3;
      DROP INDEX reminder_receipts_by_trainer_v3;
      INSERT INTO trainers(id,name) VALUES ('a','Synthetic trainer A'),('b','Synthetic trainer B');
      WITH RECURSIVE synthetic(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM synthetic WHERE id<12000)
      INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for)
        SELECT id,CASE WHEN id%2=0 THEN 'a' ELSE 'b' END,'fixture','2026-01-15T12:00:00Z',
          CASE id%3 WHEN 0 THEN '2026-01-15T12:00:00Z' WHEN 1 THEN NULL ELSE '2026-01-14T12:00:00Z' END
        FROM synthetic;
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
        SELECT id,'fixture:'||id,'synthetic request','2026-01-10T12:00:00Z',trainer_id,'request','recorded',id FROM tasks;
      UPDATE tasks SET last_reminder_for='unreadable' WHERE id IN (3,6,9,6001,11992,11999,12000);
      UPDATE tasks SET status='done' WHERE id=6;
      UPDATE tasks SET due_at='2026-02-30T10:00:00Z' WHERE id=9;
    `);
  } finally { old.close(); }
  const bytes = readFileSync(original);
  copyFileSync(original, restored);
  const db = openDb(restored);
  try {
    initSchema(db);
    const globalCount = unreadableReminderReceiptCountSql();
    const trainerCount = unreadableReminderReceiptCountSql(true);
    const globalPage = unreadableReminderReceiptPageSql();
    const trainerPage = unreadableReminderReceiptPageSql(true);
    const plan = (sql, ...args) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail).join('\n');
    for (const [sql, expected, ...args] of [
      [globalCount, /SCAN t USING INDEX reminder_receipts_by_id_v3/u],
      [trainerCount, /SEARCH t USING INDEX reminder_receipts_by_trainer_v3 \(trainer_id=\?\)/u, 'a'],
      [globalPage, /SEARCH t USING INDEX reminder_receipts_by_id_v3 \(id>\?\)/u, 6001, 21],
      [trainerPage, /SEARCH t USING INDEX reminder_receipts_by_trainer_v3 \(trainer_id=\? AND id>\?\)/u, 'a', 11992, 21],
    ]) {
      const detail = plan(sql, ...args);
      assert.match(detail, expected);
      assert.doesNotMatch(detail, /TEMP B-TREE/u);
    }
    assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 12000);
    assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 12000);
    assert.equal(db.prepare(globalCount).get().total, 5);
    assert.equal(db.prepare(trainerCount).get('a').total, 2);
    assert.deepEqual(db.prepare(globalPage).all(6001, 21).map(row => row.id), [11992, 11999, 12000]);
    assert.deepEqual(db.prepare(trainerPage).all('a', 11992, 21).map(row => row.id), [12000]);
    db.exec('UPDATE tasks SET last_reminder_for=due_at WHERE id=11992');
    assert.equal(db.prepare(trainerCount).get('a').total, 1);
    assert.deepEqual(db.prepare(globalPage).all(6001, 21).map(row => row.id), [11999, 12000]);
  } finally { db.close(); }
  assert.deepEqual(readFileSync(original), bytes, 'the original backup must survive the upgrade intact');
});

test('date-filtered reports read only open tasks in the local calendar window after upgrading', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`
    DROP INDEX IF EXISTS open_tasks_by_deadline_v3;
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
  assert.match(queryPlan, /SEARCH tasks USING INDEX open_tasks_by_deadline_v3/u);
  assert.deepEqual(selected, [5001, 5002]);
  assert.match(messages[0], /أول الفترة[^\n]+#5001/u);
  assert.match(messages[0], /آخر الفترة[^\n]+#5002/u);
});

test('upgrading an archive lets intake count and page through only unresolved forwards in order', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`DROP INDEX IF EXISTS intake_by_received_v2;
    DROP INDEX IF EXISTS intake_by_trainer_received_v2;
    INSERT INTO trainers(id,name) VALUES ('a','مدرّب تجريبي');
    WITH RECURSIVE archived(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM archived WHERE id<8000)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review)
      SELECT id,'test:'||id,'أرشيف','2026-01-15T12:00:00Z','a','note','recorded' FROM archived;
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft) VALUES
      (8001,'test:8001','نص تجريبي','2026-01-15T11:00:00Z',NULL,'request','pending',NULL),
      (8002,'test:8002','نص تجريبي','2026-01-15T12:30:00+03:00','a','unknown','pending',NULL),
      (8003,'test:8003','نص تجريبي','2026-02-30T11:00:00Z',NULL,'note','pending',NULL),
      (8004,'test:8004','نص تجريبي','2026-01-15T09:00:00Z','a','reply','pending',NULL),
      (8005,'test:8005','نص تجريبي','2026-01-15T09:00:00Z',NULL,'request','pending','{}');`);
  initSchema(db);
  initSchema(db);
  const plans = {};
  const observed = { prepare(sql) {
    const statement = db.prepare(sql);
    const plan = (...args) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail).join('\n');
    if (sql.includes('SELECT count(*) AS total FROM messages m')) return { get(...args) {
      plans.count = plan(...args);
      return statement.get(...args);
    } };
    if (sql.includes('SELECT m.id, m.type, m.trainer_id,')) return { all(...args) {
      plans.rows = plan(...args);
      return statement.all(...args);
    } };
    return statement;
  } };
  const report = async (message_id, text) => {
    const message = { message_id, text, chat: { id: 7 } };
    const pages = [];
    await sendOpenTasks(observed, new Date('2026-01-15T13:00:00Z'), message,
      parsePendingRequest(message), page => { pages.push(page); });
    assert.equal(pages.length, 1);
    return pages[0];
  };
  const ids = page => [...page.matchAll(/• رسالة #(\d+)/gu)].map(match => Number(match[1]));
  const first = await report(1, '/pending فرز');
  assert.match(plans.count, /INDEX intake_by_received_v2/u);
  assert.match(plans.rows, /INDEX intake_by_received_v2/u);
  assert.doesNotMatch(plans.rows, /TEMP B-TREE/u);
  assert.match(first, /الرسائل بانتظار الفرز: 3/u);
  assert.deepEqual(ids(first), [8002, 8001, 8003]);
  const scoped = await report(3, '/pending فرز id a');
  assert.match(plans.count, /INDEX intake_by_trainer_received_v2/u);
  assert.match(plans.rows, /INDEX intake_by_trainer_received_v2/u);
  assert.doesNotMatch(plans.rows, /TEMP B-TREE/u);
  assert.deepEqual(ids(scoped), [8002]);
  const unassigned = await report(4, '/pending فرز بلا مدرب');
  assert.match(plans.count, /INDEX intake_by_(?:trainer_)?received/u);
  assert.match(plans.rows, /INDEX intake_by_(?:trainer_)?received/u);
  assert.doesNotMatch(plans.rows, /TEMP B-TREE/u);
  assert.deepEqual(ids(unassigned), [8001, 8003]);
  db.exec("UPDATE messages SET review='recorded',type='note' WHERE id=8002");
  const after = await report(2, '/pending فرز بعد ٨٠٠٢');
  assert.match(plans.rows, /INDEX intake_by_received_v2/u);
  assert.doesNotMatch(plans.rows, /TEMP B-TREE/u);
  assert.match(after, /الرسائل بانتظار الفرز: 2/u);
  assert.deepEqual(ids(after), [8001, 8003]);
  assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 8005);
});

test('counting or paging through saved corrections uses only the partial correction index', t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`DROP INDEX IF EXISTS corrections_by_received_v2;
    INSERT INTO messages(id,message_key,original_text,received_at,review,draft) VALUES
      (1,'test:1','أرشيف تجريبي','2026-01-15T10:00:00Z','recorded',NULL),
      (2,'test:2','مسودّة تجريبية','2026-01-15T11:00:00Z','pending','{}'),
      (3,'test:3','مسودّة تجريبية','2026-01-15T12:30:00+03:00','confirmed','{}'),
      (4,'test:4','خارج القائمة','2026-01-15T09:00:00Z','excluded','{}');`);
  initSchema(db);
  const predicate = awaitingCorrection();
  const received = sqlExactInstant('m.received_at');
  const count = `SELECT count(*) AS total FROM messages m WHERE ${predicate}`;
  const page = `SELECT m.id, ${received} AS received FROM messages m WHERE ${predicate}
    ORDER BY received IS NULL, received, m.id LIMIT 21`;
  for (const sql of [count, page]) {
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join('\n');
    assert.match(plan, /INDEX corrections_by_received_v2/u);
    assert.doesNotMatch(plan, /TEMP B-TREE/u);
  }
  assert.equal(db.prepare(count).get().total, 2);
  assert.deepEqual(db.prepare(page).all().map(row => row.id), [3, 2]);
  db.exec('UPDATE messages SET draft=NULL WHERE id=3');
  assert.equal(db.prepare(count).get().total, 1);
});

test('scoped correction pages seek to one trainer without sorting other trainers’ drafts', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`DROP INDEX IF EXISTS corrections_by_trainer_received_v2;
    INSERT INTO trainers(id,name) VALUES ('a','مدرّب أول'),('b','مدرّب ثان');
    WITH RECURSIVE archive(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM archive WHERE id<6000)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft)
      SELECT id,'test:'||id,'أرشيف تجريبي','2026-01-15T08:00:00Z','b','note','recorded',
        CASE WHEN id>4000 THEN '{"type":"note","trainer_id":"b","task_id":null}' END FROM archive;
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft) VALUES
      (6001,'test:6001','مسودّة','2026-01-15T11:00:00Z','a','note','recorded','{}'),
      (6002,'test:6002','مسودّة','2026-01-15T12:30:00+03:00','a','note','recorded','{}'),
      (6003,'test:6003','مسودّة','2026-02-30T11:00:00Z','a','note','recorded','{}'),
      (6004,'test:6004','مسودّة','2026-01-15T09:00:00Z','a','reply','excluded','{}');`);
  initSchema(db);
  initSchema(db);

  const plans = [];
  const observed = { prepare(sql) {
    const statement = db.prepare(sql);
    const explain = (...args) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail).join('\n');
    if (sql.includes('SELECT count(*) AS total FROM messages m')) return { get(...args) {
      plans.push(explain(...args));
      return statement.get(...args);
    } };
    if (sql.includes('SELECT m.id, m.type, m.trainer_id,')) return { all(...args) {
      plans.push(explain(...args));
      return statement.all(...args);
    } };
    return statement;
  } };
  const report = async (message_id, text) => {
    const message = { message_id, text, chat: { id: 7 } }, pages = [];
    await sendOpenTasks(observed, new Date('2026-01-15T13:00:00Z'), message,
      parsePendingRequest(message), page => { pages.push(page); });
    assert.equal(pages.length, 1);
    return pages[0];
  };
  const ids = page => [...page.matchAll(/• رسالة #(\d+)/gu)].map(match => Number(match[1]));
  const first = await report(1, '/pending تصحيح id a');
  assert.match(first, /مسودّات التصحيح المعلّقة: 3/u);
  assert.deepEqual(ids(first), [6002, 6001, 6003]);
  db.exec('UPDATE messages SET draft=NULL WHERE id=6002');
  const after = await report(2, '/pending تصحيح بعد ٦٠٠٢ id a');
  assert.match(after, /مسودّات التصحيح المعلّقة: 2/u);
  assert.deepEqual(ids(after), [6001, 6003]);
  assert.equal(plans.length, 4);
  for (const plan of plans) {
    assert.match(plan, /SEARCH m USING INDEX corrections_by_trainer_received_v2 \(trainer_id=\?\)/u);
    assert.doesNotMatch(plan, /TEMP B-TREE/u);
  }
});

test('restored KPI pages seek by trainer and local ID and stop at the lookahead row', t => {
  const { unlinkedKpiPage } = require('../src/trainer-sheet-data');
  const dir=mkdtempSync(join(tmpdir(),'cordnator-kpi-page-index-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const original=join(dir,'old.sqlite'), restored=join(dir,'restored.sqlite');
  const old=openDb(original);
  try {
    old.exec(`
      DROP INDEX trainer_recorded_notes_by_id;
      INSERT INTO trainers(id,name) VALUES ('a','Synthetic A'),('b','Synthetic B');
      WITH RECURSIVE synthetic(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM synthetic WHERE id<12000)
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review)
      SELECT id,'fixture:'||id,'تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٧-٠١: ٨٠٪',
        '2027-01-05T12:00:00Z',CASE WHEN id%4=0 THEN 'a' ELSE 'b' END,
        CASE WHEN id%28=0 THEN 'reply' ELSE 'note' END,
        CASE WHEN id%20=0 THEN 'pending' ELSE 'recorded' END FROM synthetic;
    `);
  } finally {old.close();}
  const originalBytes=readFileSync(original);
  copyFileSync(original,restored);
  const db=openDb(restored);
  try {
    initSchema(db);
    const before=db.prepare('SELECT count(*) AS n FROM messages').get().n;
    assert.equal(before,12000);
    const seen=[], plans=[], params=[];
    const traced={prepare(sql){
      const stmt=db.prepare(sql);
      if (!/FROM messages WHERE trainer_id=\? AND type='note' AND review='recorded'/u.test(sql)) return stmt;
      return {*iterate(...args){
        params.push(args);
        plans.push(db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail).join(' '));
        for(const row of stmt.iterate(...args)) {seen.push([row.trainer_id,row.id]);yield row;}
      }};
    }};
    const linked=new Set(['2026-12']), month='2027-01', cursor=10000;
    const expected=db.prepare("SELECT id FROM messages WHERE trainer_id='a' AND type='note' AND review='recorded' AND id>? ORDER BY id LIMIT 11").all(cursor).map(row=>row.id);
    const page=unlinkedKpiPage(traced,'a',linked,month,cursor);
    assert.deepEqual(page.rows.map(row=>row.id),expected);
    assert.equal(expected.length,11);
    assert.deepEqual(seen,expected.map(id=>['a',id]));
    assert.deepEqual(params,[['a',cursor]]);
    assert.match(plans[0],/INDEX trainer_recorded_notes_by_id \(trainer_id=\? AND id>\?\)/u);
    assert.doesNotMatch(plans[0],/TEMP B-TREE/u);
    assert.equal(page.stats,null);
    seen.length=0;plans.length=0;params.length=0;
    const first=unlinkedKpiPage(traced,'a',linked,month);
    const count=db.prepare("SELECT count(*) AS n FROM messages WHERE trainer_id='a' AND type='note' AND review='recorded'").get().n;
    assert.deepEqual(first.stats,{count,badDates:0,corrections:0});
    assert.equal(first.rows.length,11);
    assert.equal(seen.length,count);
    assert.ok(seen.every(([trainer])=>trainer==='a'));
    assert.match(plans[0],/INDEX trainer_recorded_notes_by_id/u);
    assert.doesNotMatch(plans[0],/TEMP B-TREE/u);
    const writer=db.prepare("EXPLAIN QUERY PLAN SELECT id,original_text,COALESCE(original_at,received_at) AS sent_at FROM messages WHERE type='note' AND review='recorded' AND trainer_id=? ORDER BY sent_at,id").all('a').map(row=>row.detail).join(' ');
    assert.match(writer,/INDEX trainer_recorded_notes \(trainer_id=\?\)/u);
    assert.doesNotMatch(writer,/TEMP B-TREE/u);
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n,before);
  } finally {db.close();}
  assert.deepEqual(readFileSync(original),originalBytes);
});
