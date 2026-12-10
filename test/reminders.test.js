const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { sendReminders } = require('../src/reminders');

const due = '2026-12-10T12:00:00.000Z';
const later = '2026-12-10T12:01:00.000Z';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE trainers (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, trainer_id TEXT, title TEXT,
      due_at TEXT, status TEXT, last_reminder_for TEXT);
    INSERT INTO trainers VALUES ('ahmad', 'أحمد');
  `);
  const insert = db.prepare('INSERT INTO tasks (trainer_id,title,due_at,status) VALUES (?,?,?,?)');
  const add = (title, status = 'waiting', when = due) => insert.run('ahmad', title, when, status);
  return { db, add };
}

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
  assert.ok(received.some(text => text.includes('الحضور')));
  assert.ok(received.some(text => text.includes('النفقات')));
  await sendReminders(db, new Date(later), send);
  assert.equal(received.length, 2);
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
  assert.match(received[1], /الحضور/);
});
