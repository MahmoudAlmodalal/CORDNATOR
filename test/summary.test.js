'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { sendSummary } = require('../src/summary');
const { confirmReply } = require('../src/replies');
const { stageCorrection, commitCorrection } = require('../src/corrections');

test('sends once at five in Jerusalem in winter and summer, including an empty summary', async t => {
  const db = openDb();
  t.after(() => db.close());
  const inbox = [];
  const tick = iso => sendSummary(db, new Date(iso), async text => inbox.push(text));
  await tick('2026-01-15T14:59:00Z');
  assert.equal(inbox.length, 0);
  await tick('2026-01-15T15:00:00Z');
  await tick('2026-01-15T15:00:50Z');
  assert.equal(inbox.length, 1);
  assert.match(inbox[0], /لا توجد تكليفات مفتوحة/);
  await tick('2026-07-15T13:59:00Z');
  assert.equal(inbox.length, 1);
  await tick('2026-07-15T14:00:00Z');
  await tick('2026-07-15T15:00:00Z');
  assert.equal(inbox.length, 2);
});

test('catches up once the same day if the five o’clock tick is missed', async t => {
  const db = openDb();
  t.after(() => db.close());
  const inbox = [];
  const tick = iso => sendSummary(db, new Date(iso), async text => inbox.push(text));
  await tick('2026-01-15T14:59:00Z');
  assert.equal(inbox.length, 0);
  await tick('2026-01-15T15:04:00Z');
  await tick('2026-01-15T15:05:00Z');
  await tick('2026-01-16T08:00:00Z');
  assert.equal(inbox.length, 1);
  assert.match(inbox[0], /ملخص التكليفات المفتوحة/);
  await tick('2026-01-16T15:00:00Z');
  assert.equal(inbox.length, 2);
});

test('replaying an older scheduled tick cannot resend or reset a newer daily summary', async t => {
  const db = openDb();
  t.after(() => db.close());
  const inbox = [];
  const tick = iso => sendSummary(db, new Date(iso), async text => inbox.push(text));
  const progress = () => JSON.parse(db.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value);
  await tick('2026-01-16T15:01:00Z');
  assert.equal(inbox.length, 1);
  await tick('2026-01-15T15:03:00Z');
  assert.deepEqual(progress(), { date: '2026-01-16' });
  await tick('2026-01-16T15:04:00Z');
  assert.equal(inbox.length, 1);
  await tick('2026-01-17T15:00:00Z');
  assert.equal(inbox.length, 2);
  assert.deepEqual(progress(), { date: '2026-01-17' });
});

test('unreadable summary progress avoids a same-day duplicate and resumes the next day', async t => {
  const db = openDb();
  t.after(() => db.close());
  const saved = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('daily_summary',?)");
  const current = () => JSON.parse(db.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value);
  const inbox = [];
  const tick = iso => sendSummary(db, new Date(iso), async text => inbox.push(text));
  saved.run('{synthetic-unreadable');
  await tick('2026-01-15T15:01:00Z');
  await tick('2026-01-15T15:02:00Z');
  assert.deepEqual(inbox, []);
  assert.deepEqual(current(), { date: '2026-01-15', recovered: true });
  await tick('2026-01-16T15:01:00Z');
  await tick('2026-01-16T15:02:00Z');
  assert.equal(inbox.length, 1);
  assert.deepEqual(current(), { date: '2026-01-16' });

  saved.run(JSON.stringify({ date: '2026-01-16', pages: ['not a live Telegram message'], next: -1 }));
  await tick('2026-01-16T15:03:00Z');
  assert.equal(inbox.length, 1, 'invalid progress never sends a page from the damaged snapshot');
  await tick('2026-01-17T15:01:00Z');
  assert.equal(inbox.length, 2);
});

test('the daily summary shows Jerusalem deadlines in order and flags only overdue tasks', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO trainers (id,name) VALUES ('a','أحمد');
    INSERT INTO tasks (id,trainer_id,title,due_at,status) VALUES
      (1,'a','تكليف بلا تاريخ',NULL,'following'),
      (2,'a','تكليف قريب','2026-01-15T16:00:00.000Z','waiting'),
      (3,'a','تكليف قديم','2026-01-15T14:00:00.000Z','following'),
      (4,'a','تكليف مستحق الآن','2026-01-15T15:00:00.000Z','waiting'),
      (5,'a','تكليف مكتمل','2026-01-15T13:00:00.000Z','done');`);
  const inbox = [];
  await sendSummary(db, new Date('2026-01-15T15:00:00Z'), async text => inbox.push(text));
  const entries = inbox[0].split('\n').filter(line => line.startsWith('•'));
  assert.deepEqual(entries.map(line => line.split(' — ')[0]), [
    '• تكليف قديم', '• تكليف مستحق الآن', '• تكليف قريب', '• تكليف بلا تاريخ',
  ]);
  assert.match(entries[0], /2026-01-15 16:00.*متأخر/);
  assert.match(entries[1], /2026-01-15 17:00/);
  assert.match(entries[2], /2026-01-15 18:00/);
  assert.match(entries[3], /بلا موعد/);
  assert.ok(entries.slice(1).every(line => !line.includes('متأخر')));
  assert.deepEqual(entries.map(line => line.match(/#\d+$/u)?.[0]), ['#3', '#4', '#2', '#1']);
});

test('resumes a long summary at the failed Telegram message on the following minute', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec("INSERT INTO trainers(id,name) VALUES ('a', 'أحمد')");
  const insert = db.prepare("INSERT INTO tasks(id,trainer_id,title) VALUES (?, 'a', ?)");
  for (let id = 1; id <= 80; id++) insert.run(id, `تكليف ${id} ` + 'تقرير '.repeat(20));
  const inbox = [];
  await assert.rejects(sendSummary(db, new Date('2026-01-15T15:00Z'), async text => {
    if (inbox.length) throw new Error('temporary failure');
    inbox.push(text);
  }), /temporary failure/);
  await sendSummary(db, new Date('2026-01-15T15:01Z'), async text => inbox.push(text));
  assert.ok(inbox.every(page => page.length <= 4096));
  assert.equal(inbox.join('').match(/تكليف 1 /g).length, 1);
  assert.match(inbox.at(-1), /تكليف 80 /);
});

test('every summary page keeps the trainer, and an oversized title keeps its own deadline and number', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد'), ('b','بلال');
    INSERT INTO tasks(id,trainer_id,title) VALUES (2,'a','التكليف القصير'), (3,'b','تقرير بلال');`);
  const longTitle = 'تقرير طويل 📌\n' + '📌'.repeat(2200);
  db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a',?,?)")
    .run(longTitle, '2026-01-15T14:00:00.000Z');
  const inbox = [];
  await sendSummary(db, new Date('2026-01-15T15:00Z'), async text => inbox.push(text));
  assert.equal(inbox.length, 2);
  assert.ok(inbox.every(page => page.length <= 4096 && page.isWellFormed()));
  assert.match(inbox[0], /^ملخص التكليفات المفتوحة\n\nأحمد\n• تقرير طويل [^\n]+… — بانتظار الرد · 2026-01-15 16:00 \(متأخر\) · #1$/u);
  assert.match(inbox[1], /^ملخص التكليفات المفتوحة \(متابعة\)\n\nأحمد\n• التكليف القصير[^\n]+#2\n\nبلال\n• تقرير بلال[^\n]+#3$/u);
  assert.equal(db.prepare('SELECT title FROM tasks WHERE id=1').get().title, longTitle);
});

test('lists open assignments under their trainer and includes reopened assignments next day', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'), ('b','بلال');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES
      (1,'a','تقرير الحضور','waiting'), (2,'a','صور الأسبوع','following'),
      (3,'b','جدول التدريب','waiting'), (4,'b','طلب مغلق','waiting');
    INSERT INTO messages(id, message_key, trainer_id, type, original_text, received_at, candidate_id)
      VALUES (5,'11:5','b','reply','تم الإرسال','2026-01-14T14:00:00Z',4);
  `);
  confirmReply(db, 5, 4);
  const inbox = [];
  const tick = day => sendSummary(db, new Date(day + 'T15:00:00Z'), async text => inbox.push(text));
  await tick('2026-01-15');
  assert.match(inbox[0], /أحمد[\s\S]+تقرير الحضور[^\n]*بانتظار الرد[\s\S]+صور الأسبوع[^\n]*قيد المتابعة[\s\S]+بلال[\s\S]+جدول التدريب/);
  assert.doesNotMatch(inbox[0], /طلب مغلق/);
  stageCorrection(db, 5, { task_id: 3 });
  commitCorrection(db, 5);
  await tick('2026-01-16');
  assert.match(inbox[1], /طلب مغلق/);
  assert.doesNotMatch(inbox[1], /جدول التدريب/);
});
