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
