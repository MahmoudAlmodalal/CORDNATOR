const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openDb, loadTrainers } = require('../src/db');
const { sendReminders, dueReminderCount, unconfirmedReminderCount } = require('../src/reminders');
const { ProviderRequestError, TelegramSendUnconfirmedError } = require('../src/provider-errors');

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

test('malformed card bindings cannot stop reminders or become reply targets', async t => {
  const { db, add } = fixture(t);
  for (let i = 1; i <= 5; i++) add('تكليف تجريبي '+i);
  db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id) VALUES
    (1,'fixture:1','طلب تجريبي','2026-12-10T10:00:00Z','ahmad','request','recorded',1,9007199254740993),
    (2,'fixture:2','طلب تجريبي','2026-12-10T10:00:00Z','ahmad','request','recorded',2,0),
    (3,'fixture:3','طلب تجريبي','2026-12-10T10:00:00Z','ahmad','request','recorded',3,'private-invalid-id'),
    (4,'fixture:4','طلب تجريبي','2026-12-10T10:00:00Z','ahmad','request','recorded',4,104);`);
  const bindings = () => db.prepare('SELECT id,CAST(card_id AS TEXT) AS card_id FROM messages ORDER BY id').all();
  const before = bindings(), calls = [];
  const send = async (...args) => calls.push(args);
  assert.equal(dueReminderCount(db, new Date(later)), 5);
  await sendReminders(db, new Date(later), send);
  assert.deepEqual(calls.map(call => call[1]), [undefined,undefined,undefined,104,undefined]);
  for (const [i, [message]] of calls.entries()) {
    assert.match(message, new RegExp('#' + (i+1) + '\\)'));
    assert.match(message, /الموعد: 2026-12-10 14:00 بتوقيت القدس/u);
    assert.doesNotMatch(message, /9007199254740993|private-invalid-id/u);
  }
  assert.equal(dueReminderCount(db, new Date(later)), 0);
  await sendReminders(db, new Date(later), send);
  assert.equal(calls.length, 5);
  assert.deepEqual(bindings(), before);
  assert.ok(db.prepare('SELECT last_reminder_for FROM tasks').all().every(row => row.last_reminder_for===due));
});

test('the due reminder list shows the Telegram wait on every page without sending a reminder', async t => {
  const { db, add } = fixture(t);
  const { sendOpenTasks, parsePendingRequest } = require('../src/summary');
  assert.equal(Number(add('م'.repeat(4500)).lastInsertRowid), 1);
  assert.equal(Number(add('ت'.repeat(4500)).lastInsertRowid), 2);
  const when = new Date(later);
  const key = 'scheduled_telegram_throttle';
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
  const tasks = () => db.prepare('SELECT id,due_at,last_reminder_for FROM tasks ORDER BY id').all();
  const before = tasks();
  let id = 90;
  const cases = [
    [JSON.stringify({ until: when.getTime() + 60_000, attempts: 1 }), /الإرسال التلقائي مؤجّل حتى نحو 2026-12-10 14:02 بتوقيت القدس/u],
    ['synthetic hidden malformed Telegram wait', /الإرسال التلقائي متوقّف لأن مهلة Telegram غير قابلة للقراءة/u],
    [JSON.stringify({ until: when.getTime() - 1, attempts: 1 }), null],
    [null, null],
  ];
  for (const [value, note] of cases) {
    if (value == null) db.prepare('DELETE FROM settings WHERE key=?').run(key);
    else save.run(key, value);
    const message = { text: '/pending تذكيرات', message_id: id++, chat: { id: 11 } };
    const pages = [];
    await sendOpenTasks(db, when, message, parsePendingRequest(message), async page => { pages.push(page); });
    assert.equal(pages.length, 2);
    for (const [index, page] of pages.entries()) {
      assert.ok(page.length <= 4096);
      assert.match(page, /وقت إعداد القائمة: 2026-12-10 14:01 بتوقيت القدس/u);
      assert.ok(page.includes('#' + (index + 1) + ' · رابط الطلب غير صالح'));
      if (note) assert.match(page, note);
      else assert.doesNotMatch(page, /الإرسال التلقائي (?:مؤجّل|متوقّف)/u);
      assert.doesNotMatch(page, /synthetic hidden|scheduled_telegram_throttle|فات موعد تكليف/u);
    }
    assert.deepEqual(tasks(), before);
    assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value, value ?? undefined);
  }
});

test('a deadline reminder keeps trainer names and titles readable without changing the stored values or card link', async t => {
  const { db, add } = fixture(t);
  const name = 'مُدرّب\n\u202Eتجريبي\u0001 👩‍🏫';
  db.prepare("UPDATE trainers SET name=? WHERE id='ahmad'").run(name);
  const title = 'تقرير\u202E\u0001الحضور 👩‍🏫\u2069';
  const id = Number(add(title).lastInsertRowid);
  const emptyTitle = '\u202E\u0001';
  const untitled = Number(add(emptyTitle).lastInsertRowid);
  db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id) VALUES(?,?,'أرسل التقرير',?,'ahmad','request','recorded',?,91)")
    .run(id, 'synthetic:reminder', due, id);
  const sends = [];
  const send = async (text, card) => { sends.push({ text, card }); };
  await sendReminders(db, new Date(later), send);
  await sendReminders(db, new Date(later), send);
  assert.deepEqual(sends, [{
    text: 'فات موعد تكليف مُدرّب تجريبي 👩‍🏫 (#' + id + ')\nالموعد: 2026-12-10 14:00 بتوقيت القدس\nتقرير الحضور 👩‍🏫',
    card: 91,
  }, {
    text: 'فات موعد تكليف مُدرّب تجريبي 👩‍🏫 (#' + untitled + ')\nالموعد: 2026-12-10 14:00 بتوقيت القدس\nعنوان غير متاح',
    card: undefined,
  }]);
  assert.deepEqual(db.prepare('SELECT title FROM tasks ORDER BY id').all().map(row => row.title), [title, emptyTitle]);
  assert.equal(db.prepare("SELECT name FROM trainers WHERE id='ahmad'").get().name, name);
  assert.equal(db.prepare('SELECT due_at,last_reminder_for FROM tasks WHERE id=?').get(id).last_reminder_for, due);
  assert.equal(dueReminderCount(db, new Date(later)), 0);
});

test('an unconfirmed reminder survives restart without treating the attempt as delivered', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-reminder-uncertain-'));
  const file = join(dir, 'tracker.sqlite');
  let db = openDb(file);
  t.after(() => { db?.close(); rmSync(dir, { recursive: true }); });
  db.exec("INSERT INTO trainers(id,name) VALUES ('a','Synthetic trainer'); " +
    "INSERT INTO tasks(id,trainer_id,title,due_at) VALUES " +
    "(1,'a','synthetic first','2026-12-10T14:00:00+02:00'),(2,'a','synthetic second','2026-12-10T12:00:00Z')");
  const ids = [];
  await assert.rejects(sendReminders(db, new Date(due), async text => {
    ids.push(Number(/\(#(\d+)\)/u.exec(text)[1]));
    if (ids.at(-1) === 1) throw new TelegramSendUnconfirmedError('synthetic missing reply');
    throw new ProviderRequestError('Telegram sendMessage', 429, '90');
  }), /تعذّر إرسال بعض التذكيرات/u);
  assert.deepEqual(ids, [1, 2]);
  assert.equal(dueReminderCount(db, new Date(due)), 2);
  assert.equal(unconfirmedReminderCount(db), 1, 'a definitive rate limit is not an uncertain send');
  assert.equal(db.prepare('SELECT deadline FROM reminder_unconfirmed WHERE task_id=1').get().deadline, due);
  assert.equal(db.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for, null);

  db.close();
  db = openDb(file);
  assert.equal(unconfirmedReminderCount(db), 1);
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run(due);
  assert.equal(unconfirmedReminderCount(db), 1, 'an equivalent timezone spelling preserves the same attempt');
  await assert.rejects(sendReminders(db, new Date(later), async text => {
    ids.push(Number(/\(#(\d+)\)/u.exec(text)[1]));
    throw new ProviderRequestError('Telegram sendMessage', 429, '90');
  }), /تعذّر إرسال بعض التذكيرات/u);
  assert.equal(unconfirmedReminderCount(db), 1, 'a rejection of the retry does not settle the earlier attempt');
  await sendReminders(db, new Date(Date.parse(later) + 90_000), async text => { ids.push(Number(/\(#(\d+)\)/u.exec(text)[1])); });
  assert.deepEqual(ids, [1, 2, 1, 1, 2], 'existing retry behavior is unchanged');
  assert.equal(unconfirmedReminderCount(db), 0);
  assert.equal(db.prepare('SELECT count(*) AS total FROM reminder_unconfirmed').get().total, 0);
  assert.equal(dueReminderCount(db, new Date(later)), 0);
});

test('a terminated sender leaves the in-flight reminder unconfirmed in SQLite', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-reminder-interrupted-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'tracker.sqlite');
  const seeded = openDb(file);
  try {
    seeded.exec("INSERT INTO trainers(id,name) VALUES ('a','Synthetic trainer'); " +
      "INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','Synthetic assignment','2026-12-10T12:00:00Z')");
  } finally { seeded.close(); }
  const child = spawn(process.execPath, ['-e', `
    const [dbModule, remindersModule, file, now] = process.argv.slice(1);
    const { openDb, loadTrainers } = require(dbModule);
    const { sendReminders } = require(remindersModule);
    const db = openDb(file);
    sendReminders(db, new Date(now), () => new Promise(() => {
      process.send('response still pending');
      setInterval(() => {}, 1000);
    })).catch(() => process.exit(2));
  `, require.resolve('../src/db'), require.resolve('../src/reminders'), file, due], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = once(child, 'exit');
  try {
    const [message] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    assert.equal(message, 'response still pending');
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  const restored = openDb(file);
  try {
    assert.equal(unconfirmedReminderCount(restored), 1, 'the attempt must commit before the response');
    assert.equal(dueReminderCount(restored, new Date(due)), 1, 'an interruption does not mark the reminder sent');
    assert.equal(restored.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for, null);
    const retries = [];
    await sendReminders(restored, new Date(later), async text => { retries.push(text); });
    assert.equal(retries.length, 1);
    assert.equal(unconfirmedReminderCount(restored), 0);
    assert.equal(dueReminderCount(restored, new Date(later)), 0);
  } finally { restored.close(); }
});

test('a changed deadline or closed task discards uncertain reminder state', async t => {
  const { db, add } = fixture(t);
  add('synthetic changed');
  add('synthetic closed');
  add('synthetic deleted');
  await assert.rejects(sendReminders(db, new Date(due),
    async () => { throw new TelegramSendUnconfirmedError('synthetic missing reply'); }));
  assert.equal(unconfirmedReminderCount(db), 3);
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run(later);
  db.exec("UPDATE tasks SET status='done' WHERE id=2; DELETE FROM tasks WHERE id=3");
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run(due);
  db.exec("UPDATE tasks SET status='waiting' WHERE id=2");
  assert.equal(db.prepare('SELECT count(*) AS total FROM reminder_unconfirmed').get().total, 0);
  assert.equal(unconfirmedReminderCount(db), 0);
  assert.equal(dueReminderCount(db, new Date(later)), 2);
});

test('an explicit rejection clears only a fresh attempt; a server error stays uncertain', async t => {
  const { db, add } = fixture(t);
  const rejected = Number(add('synthetic rejection').lastInsertRowid);
  const uncertain = Number(add('synthetic gateway').lastInsertRowid);
  await assert.rejects(sendReminders(db, new Date(due), async text => {
    const id = Number(/\(#(\d+)\)/u.exec(text)[1]);
    throw new ProviderRequestError('Telegram sendMessage', id === rejected ? 403 : 502);
  }));
  assert.equal(unconfirmedReminderCount(db), 1);
  assert.deepEqual(db.prepare('SELECT task_id FROM reminder_unconfirmed').all().map(row => row.task_id), [uncertain]);
  assert.equal(dueReminderCount(db, new Date(due)), 2, 'neither outcome counts as delivery');
});

test('a Telegram 503 with Retry-After stops the current reminder batch without marking delivery', async t => {
  const { telegramDelivery, telegramRetryAt } = require('../src/telegram-delivery');
  const { db, add } = fixture(t);
  const first = Number(add('synthetic first').lastInsertRowid);
  const second = Number(add('synthetic second').lastInsertRowid);
  const now = Date.parse(due);
  const sent = [];
  const offline = telegramDelivery(db, { async send(text) {
    sent.push(text);
    throw new ProviderRequestError('Telegram sendMessage', 503, '120');
  } }, () => now);
  await assert.rejects(sendReminders(db, new Date(now), offline.send));
  assert.equal(sent.length, 1);
  assert.match(sent[0], new RegExp(`#${first}\\)`));
  assert.deepEqual(db.prepare('SELECT task_id FROM reminder_unconfirmed').all().map(row => row.task_id), [first]);
  assert.equal(telegramRetryAt(db, now), now + 120_000);
  assert.equal(telegramDelivery(db, {}, () => now + 119_999).ready(), false);
  assert.equal(telegramDelivery(db, {}, () => now + 120_000).ready(), true);
  assert.equal(dueReminderCount(db, new Date(now)), 2);
  await sendReminders(db, new Date(now + 120_000), async text => sent.push(text));
  assert.equal(sent.length, 3);
  assert.match(sent[2], new RegExp(`#${second}\\)`));
  assert.equal(unconfirmedReminderCount(db), 0);
});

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
  add('تاريخ بلا ساعة', 'waiting', '2026-12-10');
  add('ساعة بلا توقيت', 'waiting', '2026-12-10T10:00:00');
  add('منتصف ليل غير معيّن', 'waiting', '2026-12-09T24:00:00Z');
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
  db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,trainer_id,task_id)
    VALUES (?,'test:request','أرسل الحضور',?,'request','recorded',321,'ahmad',?)`).run(taskId, due, taskId);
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
  const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,card_id,task_id)
    VALUES (?,?,'رسالة تجريبية',?,?,?,?,?,?)`);
  for (const [id, title, trainer, type, linked, review = 'recorded'] of [
    [1, 'بطاقة مطابقة', 'ahmad', 'request', 1],
    [2, 'بطاقة لمدرب آخر', 'other', 'request', 2],
    [3, 'بطاقة لتكليف آخر', 'ahmad', 'request', 1],
    [4, 'بطاقة بلا رابط', 'ahmad', 'request', null],
    [5, 'بطاقة ملاحظة', 'ahmad', 'note', 5],
    [6, 'بطاقة معلّقة', 'ahmad', 'request', 6, 'pending'],
    [7, 'بطاقة مستثناة', 'ahmad', 'request', 7, 'excluded'],
  ]) {
    assert.equal(add(title).lastInsertRowid, id);
    insert.run(id, `fixture:${id}`, due, trainer, type, review, 100 + id, linked);
  }
  const now = new Date(due);
  const received = [];
  const send = async (text, replyTo) => received.push({ text, replyTo });
  assert.equal(dueReminderCount(db, now), 7);
  await sendReminders(db, now, send);
  assert.equal(dueReminderCount(db, now), 0);
  await sendReminders(db, new Date(later), send);
  assert.deepEqual(received.map(row => row.replyTo), [101, undefined, undefined, undefined, undefined, undefined, undefined]);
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
  db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,trainer_id,task_id)
    VALUES (?,'fixture:request','أرسل الحضور',?,'request','recorded',321,'ahmad',?)`).run(id, due, id);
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

test('a queued reminder is checked again after another send yields', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'مدرب تجريبي' }]);
  const oldDue = '2026-12-17T10:00:00.000Z';
  const newDue = '2026-12-18T10:00:00.000Z';
  for (const id of [1, 2, 3, 4]) {
    db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(?,?,?,?)')
      .run(id, 'a', 'تكليف تجريبي ' + id, oldDue);
  }
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async text => {
    sent.push(Number(text.match(/#(\d+)/u)[1]));
    if (sent.length !== 1) return;
    await Promise.resolve();
    db.prepare('UPDATE tasks SET due_at=? WHERE id=2').run(newDue);
    db.exec("UPDATE tasks SET status='done' WHERE id=3");
    db.prepare('UPDATE tasks SET last_reminder_for=? WHERE id=4').run(oldDue);
  });
  await tick(oldDue);
  assert.deepEqual(sent, [1]);
  assert.deepEqual(db.prepare('SELECT last_reminder_for FROM tasks WHERE id IN (2,3) ORDER BY id')
    .all().map(row => row.last_reminder_for), [null, null]);
  assert.equal(db.prepare('SELECT count(*) AS total FROM reminder_unconfirmed WHERE task_id IN (2,3,4)').get().total, 0);
  await tick(newDue);
  await tick(newDue);
  assert.deepEqual(sent, [1, 2]);
  assert.equal(db.prepare('SELECT last_reminder_for FROM tasks WHERE id=2').get().last_reminder_for, newDue);
});

test('a still-due queued reminder uses the latest title, trainer and card', async t => {
  const { db, add } = fixture(t);
  add('الأول');
  add('العنوان القديم');
  db.exec(`INSERT INTO trainers(id,name) VALUES ('b','سارة');
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id,card_id)
    VALUES (2,'test:2','العنوان القديم','${due}','request','recorded','ahmad',2,102)`);
  const sent = [];
  const send = async (text, replyTo) => {
    sent.push({ text, replyTo });
    if (sent.length !== 1) return;
    await Promise.resolve();
    db.exec(`UPDATE tasks SET title='العنوان الجديد',trainer_id='b' WHERE id=2;
      UPDATE messages SET trainer_id='b',card_id=202 WHERE id=2;`);
  };
  await sendReminders(db, new Date(due), send);
  await sendReminders(db, new Date(later), send);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].replyTo, 202);
  assert.match(sent[1].text, /سارة \(#2\)/u);
  assert.match(sent[1].text, /العنوان الجديد/u);
  assert.doesNotMatch(sent[1].text, /أحمد|العنوان القديم/u);
});

test('an in-flight reminder records delivery for the same instant, not a replacement time', async t => {
  const { db, add } = fixture(t);
  add('صيغة مختلفة لنفس الموعد');
  add('موعد جديد');
  const sameInstant = '2026-12-10T14:00:00+02:00';
  const replace = db.prepare('UPDATE tasks SET due_at=? WHERE id=?');
  const read = id => db.prepare('SELECT due_at,last_reminder_for FROM tasks WHERE id=?').get(id);
  const attempts = [];
  const send = async text => {
    const id = Number(text.match(/#(\d+)/u)[1]);
    attempts.push(id);
    if (attempts.length > 2) return;
    await Promise.resolve();
    replace.run(id === 1 ? sameInstant : later, id);
  };
  await sendReminders(db, new Date(due), send);
  assert.deepEqual({ ...read(1) }, { due_at: sameInstant, last_reminder_for: sameInstant });
  assert.deepEqual({ ...read(2) }, { due_at: later, last_reminder_for: null });
  assert.equal(unconfirmedReminderCount(db), 0);
  await sendReminders(db, new Date(due), send);
  await sendReminders(db, new Date(later), send);
  await sendReminders(db, new Date(later), send);
  assert.deepEqual(attempts, [1, 2, 2]);
  assert.equal(read(2).last_reminder_for, later);
});

test('confirmed reminder delivery survives restart when the deadline spelling changed during send', async t => {
  const { parsePendingRequest, sendOpenTasks } = require('../src/summary');
  const dir = mkdtempSync(join(tmpdir(), 'reminder-time-spelling-'));
  const file = join(dir, 'tracker.sqlite');
  let db = openDb(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const equivalent = '2026-12-10T14:00:00+02:00';
  db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تقرير تجريبي','${due}');`);
  const attempts = [];
  await sendReminders(db, new Date(due), async text => {
    attempts.push(text);
    await Promise.resolve();
    db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run(equivalent);
  });

  db.close();
  db = openDb(file);
  assert.equal(dueReminderCount(db, new Date(due)), 0);
  assert.equal(unconfirmedReminderCount(db), 0);
  const read = () => db.prepare('SELECT due_at,last_reminder_for FROM tasks WHERE id=1').get();
  assert.deepEqual({ ...read() }, { due_at: equivalent, last_reminder_for: equivalent });
  const reports = [];
  const message = { text: '/pending تذكيرات', message_id: 10, chat: { id: 11 } };
  await sendOpenTasks(db, new Date(due), message,
    parsePendingRequest(message), async body => reports.push(body));
  assert.match(reports.join('\n'), /لا توجد تذكيرات مستحقة غير مؤكّدة/u);
  const send = async body => attempts.push(body);
  await sendReminders(db, new Date(due), send);
  assert.equal(attempts.length, 1);

  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run(later);
  assert.equal(dueReminderCount(db, new Date(later)), 1);
  await sendReminders(db, new Date(later), send);
  await sendReminders(db, new Date(later), send);
  assert.equal(attempts.length, 2);
  assert.match(attempts[1], /الموعد: 2026-12-10 14:01 بتوقيت القدس/u);
});

test('due and unconfirmed reminder lists agree with retry eligibility after a deadline is rescheduled', async t => {
  const { parsePendingRequest, sendOpenTasks } = require('../src/summary');
  const { db, add } = fixture(t);
  add('نص داخلي تجريبي 1');
  add('نص داخلي تجريبي 2');
  add('نص داخلي تجريبي 3');
  add('نص داخلي تجريبي 4');
  db.prepare("UPDATE tasks SET last_reminder_for='2026-12-10T14:00:00+02:00' WHERE id=1").run();
  const idFromText = text => Number(text.match(/#(\d+)/u)[1]);
  const attempts = [];
  await assert.rejects(sendReminders(db, new Date(due), async text => {
    const id = idFromText(text);
    attempts.push(id);
    if (id === 2) throw new TelegramSendUnconfirmedError('synthetic response lost');
    if (id === 3) throw new ProviderRequestError('Telegram sendMessage', 400);
  }), /تعذّر إرسال بعض التذكيرات/u);
  assert.deepEqual(attempts, [2, 3, 4]);
  assert.equal(dueReminderCount(db, new Date(due)), 2);
  assert.equal(unconfirmedReminderCount(db), 1);
  const show = async (id, text) => {
    const pages = [];
    const message = { message_id: id, text, chat: { id: 7 } };
    await sendOpenTasks(db, new Date(due), message, parsePendingRequest(message), async body => pages.push(body));
    return pages.join('\n');
  };
  const allDue = await show(70, '/pending تذكيرات');
  assert.match(allDue, /#2.*رابط الطلب غير صالح/u);
  assert.match(allDue, /#3.*رابط الطلب غير صالح/u);
  assert.doesNotMatch(allDue, /#1\b|#4\b/u);
  const uncertain = await show(71, '/pending محاولات التذكير id ahmad');
  assert.match(uncertain, /#2.*رابط الطلب غير صالح/u);
  assert.doesNotMatch(uncertain, /#1\b|#3\b|#4\b|نص داخلي|synthetic/u);
  assert.deepEqual(attempts, [2, 3, 4]);

  db.prepare('UPDATE tasks SET due_at=? WHERE id=2').run(later);
  assert.match(await show(72, '/pending محاولات التذكير'), /لا توجد تكليفات لها محاولة تذكير/u);
  const pending = await show(73, '/pending تذكيرات');
  assert.match(pending, /#3\b/u);
  assert.doesNotMatch(pending, /#2\b/u);
  const retry = async text => attempts.push(idFromText(text));
  await sendReminders(db, new Date(due), retry);
  await sendReminders(db, new Date(later), retry);
  await sendReminders(db, new Date(later), retry);
  assert.deepEqual(attempts, [2, 3, 4, 3, 2]);
  assert.equal(unconfirmedReminderCount(db), 0);
});

test('reminder reports do not offer links to matching but unrecorded requests', async t => {
  const { parsePendingRequest, sendOpenTasks } = require('../src/summary');
  const { db, add } = fixture(t);
  const addRequest = db.prepare(`INSERT INTO messages
    (id,message_key,original_text,received_at,type,review,trainer_id,task_id,card_id)
    VALUES(?,?,'نص خاص تجريبي',?,'request',?,'ahmad',?,?)`);
  for (const [id, review] of [[1, 'recorded'], [2, 'pending'], [3, 'excluded']]) {
    add('تكليف تجريبي ' + id);
    addRequest.run(id, 'fixture:' + id, due, review, id, 100 + id);
    db.prepare('INSERT INTO reminder_unconfirmed(task_id,deadline) VALUES(?,?)').run(id, due);
  }
  const show = async (message_id, text) => {
    const pages = [];
    const message = { message_id, text, chat: { id: 7 } };
    await sendOpenTasks(db, new Date(due), message, parsePendingRequest(message), async body => pages.push(body));
    return pages.join('\n');
  };
  for (const [id, command] of [[91, '/pending تذكيرات'], [92, '/pending محاولات التذكير']]) {
    const output = await show(id, command);
    assert.match(output, /\/task 1\b/u);
    assert.match(output, /#2 · رابط الطلب غير صالح/u);
    assert.match(output, /#3 · رابط الطلب غير صالح/u);
    assert.doesNotMatch(output, /\/task [23]\b|نص خاص تجريبي/u);
  }
  const diagnostics = await show(93, '/pending روابط الطلبات');
  for (const id of [2, 3]) assert.ok(diagnostics.includes(`#${id} · الطلب غير مسجّل`));
  assert.doesNotMatch(diagnostics, /#1\b|نص خاص تجريبي/u);
  assert.equal(dueReminderCount(db, new Date(due)), 3);
  assert.equal(unconfirmedReminderCount(db), 3);
});
