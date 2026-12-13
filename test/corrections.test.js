'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { stageCorrection, commitCorrection } = require('../src/corrections');
const { confirmReply, candidates } = require('../src/replies');

function fixture(t) {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`
    INSERT INTO trainers (id, name) VALUES ('a','أحمد'), ('b','محمد');
    INSERT INTO tasks (id, trainer_id, title) VALUES (1,'a','تقرير الحضور'), (2,'b','تقرير العمل');
    INSERT INTO messages (id, message_key, trainer_id, type, review, original_text, received_at, task_id)
      VALUES (1,'100:1','a','request','recorded','يرجى إرسال تقرير الحضور','2026-12-01',1),
             (2,'100:2','b','request','recorded','يرجى إرسال تقرير العمل','2026-12-02',2);
  `);
  const reply = (id, text) => {
    db.prepare(`INSERT INTO messages
      (id, message_key, trainer_id, type, review, original_text, received_at, candidate_id)
      VALUES (?, ?, 'a', 'reply', 'pending', ?, ?, 1)`).run(id, `100:${id}`, text, `2026-12-0${id}`);
    return confirmReply(db, id, 1);
  };
  return { db, reply, task: trainer => candidates(db, trainer)[0] };
}

test('moving the only confirmed completion from an older card waits for confirmation', t => {
  const { db, reply, task } = fixture(t);
  reply(3, 'تم الإرسال');
  stageCorrection(db, 3, { trainer_id: 'b' });
  stageCorrection(db, 3, { task_id: 2 });
  assert.equal(task('a').status, 'done');
  assert.equal(task('b').status, 'waiting');
  const corrected = commitCorrection(db, 3);
  assert.equal(corrected.task_id, 2);
  assert.equal(corrected.original_text, 'تم الإرسال');
  assert.equal(task('a').status, 'waiting');
  assert.equal(task('a').last_reply_id, null);
  assert.equal(task('b').status, 'done');
  assert.equal(task('b').last_reply_id, 3);
  assert.equal(commitCorrection(db, 3).task_id, 2);
});

test('correcting the trainer leaves a reply pending when the only request came later', t => {
  const { db, reply, task } = fixture(t);
  reply(3, 'تم الإرسال');
  db.exec(`UPDATE messages SET original_at = '2026-12-02T09:00:00.000Z' WHERE id=2;
    UPDATE messages SET original_at = '2026-12-01T10:00:00.000Z' WHERE id=3;`);
  assert.equal(stageCorrection(db, 3, { trainer_id: 'b' }).task_id, null);
  const corrected = commitCorrection(db, 3);
  assert.equal(corrected.trainer_id, 'b');
  assert.equal(corrected.review, 'pending');
  assert.equal(corrected.candidate_id, null);
  assert.equal(task('a').status, 'waiting');
  assert.equal(task('b').status, 'waiting');
});

for (const [remaining, expected] of [['أي فترة بدك بالتقرير؟', 'following'], ['تم التسليم', 'done']]) {
  test(`moving a completion keeps the old assignment ${expected} based on remaining replies`, t => {
    const { db, reply, task } = fixture(t);
    reply(3, remaining);
    reply(4, 'تم الإرسال');
    stageCorrection(db, 4, { trainer_id: 'b' });
    commitCorrection(db, 4);
    assert.equal(task('a').status, expected);
    assert.equal(task('a').last_reply_id, 3);
    assert.equal(task('b').last_reply_id, 4);
  });
}

test('converting a request to a note preserves its replies for a new link', t => {
  const { db, reply, task } = fixture(t);
  reply(3, 'تم الإرسال');
  stageCorrection(db, 1, { type: 'note' });
  assert.equal(task('a').last_reply_id, 3);
  assert.equal(commitCorrection(db, 1).type, 'note');
  assert.equal(task('a'), undefined);
  const detached = commitCorrection(db, 3);
  assert.equal(detached.review, 'pending');
  assert.equal(detached.task_id, null);
  assert.equal(detached.candidate_id, null);
  assert.equal(detached.original_text, 'تم الإرسال');
});

test('a request changing trainers retains its deadline and releases the original trainer’s replies', t => {
  const { db, reply } = fixture(t);
  db.prepare('UPDATE tasks SET due_at = ? WHERE id = 1').run('2026-12-10T12:00:00Z');
  reply(3, 'تم الإرسال');
  stageCorrection(db, 1, { trainer_id: 'b' });
  commitCorrection(db, 1);
  const reassigned = candidates(db, 'b').find(task => task.id === 1);
  assert.equal(reassigned.due_at, '2026-12-10T12:00:00Z');
  assert.equal(reassigned.status, 'waiting');
  const pending = commitCorrection(db, 3);
  assert.equal(pending.trainer_id, 'a');
  assert.equal(pending.review, 'pending');
});

test('a target removed between selection and confirmation requires a fresh preview', t => {
  const { db, reply, task } = fixture(t);
  reply(3, 'تم الإرسال');
  stageCorrection(db, 3, { trainer_id: 'b' });
  stageCorrection(db, 2, { type: 'note' });
  commitCorrection(db, 2);
  const preview = commitCorrection(db, 3);
  assert.equal(preview.task_id, 1);
  assert.equal(JSON.parse(preview.draft).task_id, null);
  assert.equal(task('a').status, 'done');
  const pending = commitCorrection(db, 3);
  assert.equal(pending.review, 'pending');
  assert.equal(task('a').status, 'waiting');
});
