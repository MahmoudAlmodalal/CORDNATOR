'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { candidates, prepareReply, confirmReply } = require('../src/replies');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, trainer_id TEXT, title TEXT, due_at TEXT,
      status TEXT DEFAULT 'waiting', last_reply_id INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, trainer_id TEXT, type TEXT, original_text TEXT,
      received_at TEXT, review TEXT DEFAULT 'pending', task_id INTEGER, candidate_id INTEGER,
      outcome TEXT);
    INSERT INTO tasks (id, trainer_id, title) VALUES (1, 'a', 'تقرير الحضور');
  `);
  const incoming = (id, text, trainer = 'a') => db.prepare(`
    INSERT INTO messages (id, trainer_id, type, original_text, received_at)
    VALUES (?, ?, 'reply', ?, '2026-05-10T08:00:00.000Z') RETURNING *
  `).get(id, trainer, text);
  return { db, incoming };
}

test('a single matching task remains open until the coordinator confirms the reply', t => {
  const { db, incoming } = fixture(t);
  const reply = prepareReply(db, incoming(2, 'تم الإرسال'));
  assert.equal(reply.review, 'pending');
  assert.equal(reply.task_id, null);
  assert.equal(reply.candidate_id, 1);
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  assert.equal(confirmReply(db, 2, 1).review, 'confirmed');
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(candidates(db, 'a')[0].last_reply_id, 2);
});

test('only confirmed replies determine status and the last reply, even after redelivery', t => {
  const { db, incoming } = fixture(t);
  const task = () => candidates(db, 'a')[0];
  prepareReply(db, incoming(2, 'ما تم إرسال التقرير'));
  confirmReply(db, 2, 1);
  assert.equal(task().status, 'following');
  const completion = incoming(3, 'تم إرسال التقرير على الإيميل');
  prepareReply(db, completion);
  assert.equal(task().last_reply_id, 2);
  prepareReply(db, incoming(4, 'أي فترة بدك بالتقرير؟'));
  confirmReply(db, 4, 1);
  assert.equal(task().status, 'following');
  confirmReply(db, 3, 1);
  assert.equal(task().status, 'done');
  assert.equal(task().last_reply_id, 4);
  assert.equal(prepareReply(db, completion).review, 'confirmed');
  confirmReply(db, 3, 1);
  assert.equal(task().last_reply_id, 4);
});

test('a reply can target another matching task, but never a different trainer', t => {
  const { db, incoming } = fixture(t);
  db.exec("INSERT INTO tasks (id, trainer_id, title) VALUES (2, 'a', 'قائمة الدوام')");
  const reply = prepareReply(db, incoming(3, 'تم الإرسال'));
  assert.equal(reply.candidate_id, 2);
  assert.equal(confirmReply(db, 3, 1).task_id, 1);
  assert.equal(candidates(db, 'a').find(row => row.id === 2).status, 'waiting');
  const other = prepareReply(db, incoming(4, 'تم الإرسال', 'b'));
  assert.equal(other.candidate_id, null);
  assert.equal(other.review, 'pending');
  assert.equal(confirmReply(db, 4, 1), undefined);
});
