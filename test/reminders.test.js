const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { sendReminders, dueReminderCount } = require('../src/reminders');

const due = '2026-12-10T12:00:00.000Z';
const later = '2026-12-10T12:01:00.000Z';

function fixture(t) {
  const db = openDb();
  t.after(() => db.close());
  db.exec("INSERT INTO trainers (id,name) VALUES ('ahmad','أحمد')");
  const insert = db.prepare('INSERT INTO tasks (trainer_id,title,due_at,status) VALUES (?,?,?,?)');
  const add = (title, status = 'waiting', when = due) => insert.run('ahmad', title, when, status);
  return { db, add };
}

test('reminders and queue counts agree across legacy time formats and ignore unusable dates', async t => {
  const { db, add } = fixture(t);
  add('موعد قديم', 'waiting', '2026-12-10T11:58:00Z');
  add('الموعد الآن', 'waiting', '2026-12-10T14:00:00+02:00');
  add('موعد لاحق', 'waiting', '2026-12-10T08:15:00-04:00');
  add('موعد تالف', 'waiting', '2026-12-10T00:broken');
  add('وقت نسبي غير صالح', 'waiting', 'now');
  const old = add('تذكير سابق', 'waiting', '2026-12-10T14:00:00.000+02:00');
  db.prepare('UPDATE tasks SET last_reminder_for=? WHERE id=?').run('2026-12-10T12:00:00Z', old.lastInsertRowid);
  add('يوم غير موجود', 'waiting', '2026-02-30T10:00:00Z');
  const leap = add('يوم كبيس صحيح', 'waiting', '2024-02-29T10:00:00Z');

  const inbox = [];
  const send = async text => inbox.push(text);
  const now = new Date(due);
  assert.equal(dueReminderCount(db, now), 3);
  await sendReminders(db, now, send);
  assert.equal(inbox.length, 3);
  assert.match(inbox[0], new RegExp(`^فات موعد.+#${leap.lastInsertRowid}\\)`, 'u'));
  assert.match(inbox[1], /^فات موعد.+#1\)/u);
  assert.match(inbox[2], /^حان موعد.+#2\)/u);
  assert.equal(dueReminderCount(db, now), 0);
  await sendReminders(db, new Date('2026-12-10T12:15:00Z'), send);
  assert.equal(inbox.length, 4);
  assert.match(inbox[3], /^حان موعد.+#3\)/u);
});

test('reminds the coordinator once per due date for each open assignment', async (t) => {
  const { db, add } = fixture(t);
  add('الحضور');
  add('النفقات', 'following');
  add('المخزون', 'done');
  add('القائمة', 'waiting', null);
  const received = [];
  const send = async (text) => received.push(text);
  await sendReminders(db, new Date('2026-12-10T11:59:59Z'), send);
  assert.deepEqual(received, []);
  await sendReminders(db, new Date(due), send);
  assert.equal(received.length, 2);
  assert.ok(received.every(text => text.includes('أحمد')));
  assert.ok(received.every(text => /حان موعد[^\n]+\nالموعد: 2026-12-10 14:00 بتوقيت القدس/u.test(text)));
  assert.ok(received.some(text => text.includes('الحضور')));
  assert.ok(received.some(text => text.includes('النفقات')));
  await sendReminders(db, new Date(later), send);
  assert.equal(received.length, 2);
});

test('a due reminder points to the existing card, but tasks without cards still send once', async t => {
  const { db, add } = fixture(t);
  const taskId = add('الحضور').lastInsertRowid;
  add('النفقات');
  db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,card_id,trainer_id,task_id)
    VALUES (?,'test:request','أرسل الحضور',?,'request',321,'ahmad',?)`).run(taskId, due, taskId);
  const messages = [];
  const send = async (text, replyTo) => messages.push({ text, replyTo });
  await sendReminders(db, new Date(due), send);
  await sendReminders(db, new Date(later), send);
  assert.equal(messages.length, 2);
  assert.match(messages[0].text, /الحضور/);
  assert.equal(messages[0].replyTo, 321);
  assert.match(messages[1].text, /النفقات/);
  assert.equal(messages[1].replyTo, undefined);
});

test('a reminder still sends once without linking to a stale or mismatched request card', async t => {
  const { db, add } = fixture(t);
  db.exec("INSERT INTO trainers(id,name) VALUES ('other','مدرب آخر')");
  const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,card_id,task_id)
    VALUES (?,?,'رسالة تجريبية',?,?,?,?,?)`);
  for (const [id, title, trainer, type, linked] of [
    [1, 'بطاقة مطابقة', 'ahmad', 'request', 1],
    [2, 'بطاقة لمدرب آخر', 'other', 'request', 2],
    [3, 'بطاقة لتكليف آخر', 'ahmad', 'request', 1],
    [4, 'بطاقة بلا رابط', 'ahmad', 'request', null],
    [5, 'بطاقة ملاحظة', 'ahmad', 'note', 5],
  ]) {
    assert.equal(add(title).lastInsertRowid, id);
    insert.run(id, `fixture:${id}`, due, trainer, type, 100 + id, linked);
  }
  const now = new Date(due);
  const received = [];
  const send = async (text, replyTo) => received.push({ text, replyTo });
  assert.equal(dueReminderCount(db, now), 5);
  await sendReminders(db, now, send);
  assert.equal(dueReminderCount(db, now), 0);
  await sendReminders(db, new Date(later), send);
  assert.deepEqual(received.map(row => row.replyTo), [101, undefined, undefined, undefined, undefined]);
  for (const [index, row] of received.entries()) assert.match(row.text, new RegExp(`تكليف أحمد \\(#${index + 1}\\)`, 'u'));
});

test('a failed delivery remains due and does not block other assignments', async (t) => {
  const { db, add } = fixture(t);
  add('الحضور');
  add('النفقات');
  const received = [];
  const error = new Error('Telegram unavailable');
  await assert.rejects(sendReminders(db, new Date(due), async text => {
    if (text.includes('الحضور')) throw error;
    received.push(text);
  }));
  assert.equal(received.length, 1);
  assert.match(received[0], /النفقات/);
  await sendReminders(db, new Date(later), async text => received.push(text));
  assert.equal(received.length, 2);
  assert.match(received[1], /فات موعد تكليف أحمد \(#1\)\nالموعد: 2026-12-10 14:00 بتوقيت القدس\nالحضور/u);
});

test('a reminder arriving a few seconds later is still due now and uses the local summer date', async t => {
  const { db, add } = fixture(t);
  add('الحضور', 'waiting', '2026-07-15T21:03:00.000Z');
  const received = [];
  await sendReminders(db, new Date('2026-07-15T21:03:51Z'), async text => received.push(text));
  assert.deepEqual(received, ['حان موعد تكليف أحمد (#1)\nالموعد: 2026-07-16 00:03 بتوقيت القدس\nالحضور']);
});

test('long reminder text keeps its task number, deadline and card reference intact', async t => {
  const { db, add } = fixture(t);
  const name = 'أحمد\nاسم إضافي ' + '📌'.repeat(2300);
  const title = 'تقرير الحضور ' + '🗂️'.repeat(2500);
  db.prepare('UPDATE trainers SET name=? WHERE id=?').run(name, 'ahmad');
  const id = add(title).lastInsertRowid;
  db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,card_id,trainer_id,task_id)
    VALUES (?,'fixture:request','أرسل الحضور',?,'request',321,'ahmad',?)`).run(id, due, id);
  const inbox = [];
  const send = async (text, replyTo) => inbox.push({ text, replyTo });
  await sendReminders(db, new Date(due), send);
  await sendReminders(db, new Date(later), send);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].replyTo, 321);
  assert.match(inbox[0].text, /^حان موعد تكليف أحمد اسم إضافي [^\n]+\(#1\)\nالموعد: 2026-12-10 14:00 بتوقيت القدس\nتقرير الحضور /u);
  assert.ok(inbox[0].text.length <= 4096);
  assert.ok(inbox[0].text.isWellFormed());
  assert.equal(db.prepare('SELECT title FROM tasks WHERE id=?').get(id).title, title);
  assert.equal(db.prepare("SELECT name FROM trainers WHERE id='ahmad'").get().name, name);
});
