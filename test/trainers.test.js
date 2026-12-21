const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openDb, loadTrainers } = require('../src/db');
const { identify, trainerChoices, trainerLabel } = require('../src/trainers');

function directory(t) {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [
    { id: 'a1', name: 'أحمد حسن', alias: 'أحمد', telegram_id: '1450' },
    { id: 'a2', name: 'أحمد علي', alias: 'احمد' },
    { id: 'c1', name: 'المنسّق', alias: 'منسق', telegram_id: '42' },
  ]);
  return db;
}

test('only the original trainer Telegram identity determines an automatic selection', t => {
  const db = directory(t);
  const config = { coordinatorId: 42 };
  assert.equal(identify(db, { origin_user_id: '1450' }, config), 'a1');
  assert.equal(identify(db, { origin_user_id: '42' }, config), null);
  assert.equal(identify(db, { origin_name: 'أحمد حسن' }, config), null);
  assert.equal(identify(db, { origin_user_id: '555', origin_name: 'أحمد حسن' }, config), null);
});

test('editing the directory transfers identities and keeps retired trainer names on old records', t => {
  const db = directory(t);
  loadTrainers(db, [{ id: 'a2', name: 'أحمد علي', telegram_id: '1450' }]);
  assert.deepEqual(trainerChoices(db).map(row => row.id), ['a2']);
  assert.equal(identify(db, { origin_user_id: '1450' }, { coordinatorId: 90 }), 'a2');
  assert.equal(identify(db, { origin_user_id: '42' }, { coordinatorId: 90 }), null);
  assert.equal(trainerLabel(db, 'a1'), 'أحمد حسن');
});

test('two existing trainers can swap valid Telegram identities in one directory replacement', t => {
  const db = directory(t);
  const config = { coordinatorId: 90 };
  loadTrainers(db, [{ id: 'a1', name: 'أحمد حسن', telegram_id: '42' },
    { id: 'c1', name: 'المنسّق', telegram_id: 1450 }]);
  assert.equal(identify(db, { origin_user_id: '1450' }, config), 'c1');
  assert.equal(identify(db, { origin_user_id: '42' }, config), 'a1');
  assert.equal(trainerLabel(db, 'a2'), 'أحمد علي');
});

test('invalid directory replacements leave the previous trainers available', t => {
  const db = directory(t);
  const trainer = { id: 'new', name: 'سامي', telegram_id: '80' };
  for (const entries of [
    [trainer, { ...trainer, telegram_id: '81' }],
    [trainer, { ...trainer, id: 'other', telegram_id: 80 }],
    [{ ...trainer, id: undefined }],
    [{ ...trainer, name: ' ' }],
    [trainer, { ...trainer, id: 'hidden', name: '\u2068\u200f\u2069' }],
    [{ ...trainer, name: '\u200b\u200d\u0000' }],
    [{ ...trainer, name: '\ud800' }],
    [{ ...trainer, telegram_id: -8 }],
    [{ ...trainer, telegram_id: 'invalid' }],
  ]) {
    assert.throws(() => loadTrainers(db, entries));
    assert.deepEqual(trainerChoices(db).map(row => row.id).sort(), ['a1', 'a2', 'c1']);
  }
});

test('a trainer name containing visible Arabic or emoji is stored exactly as entered', t => {
  const db = directory(t);
  const arabic = '\u200fأَحْمَد\u200f';
  const emoji = '👩‍🏫';
  loadTrainers(db, [{ id: 'a1', name: arabic }, { id: 'a2', name: emoji }]);
  assert.equal(trainerLabel(db, 'a1'), arabic);
  assert.equal(trainerLabel(db, 'a2'), emoji);
});

test('opening an older directory keeps trainer history and upgrades card storage', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-directory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tracker.sqlite');
  const old = openDb(path);
  old.exec(`ALTER TABLE trainers DROP COLUMN active;
    ALTER TABLE messages DROP COLUMN card_view;
    ALTER TABLE tasks DROP COLUMN due_cleared;
    INSERT INTO trainers(id,name) VALUES('old','خالد');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'old','تقرير الحضور','2025-01-07T15:00:00.000Z');`);
  old.close();
  const db = openDb(path);
  try {
    assert.equal(trainerChoices(db)[0].name, 'خالد');
    assert.deepEqual(db.prepare('SELECT card_view FROM messages').all(), []);
    assert.deepEqual({ ...db.prepare('SELECT due_at,due_cleared FROM tasks WHERE id=1').get() },
      { due_at: '2025-01-07T15:00:00.000Z', due_cleared: 0 });
    loadTrainers(db, []);
    assert.equal(trainerLabel(db, 'old'), 'خالد');
  } finally {
    db.close();
  }
});

test('trainer choices retain both candidates for a shared Arabic hashtag', t => {
  const db = directory(t);
  assert.deepEqual(trainerChoices(db, '#أَحْمد').map(row => row.id).sort(), ['a1', 'a2']);
  assert.deepEqual(trainerChoices(db, '#أحمد_حسن').map(row => row.id), ['a1']);
  assert.equal(trainerChoices(db).length, 3);
  assert.deepEqual(trainerChoices(db, '#منال'), []);
  assert.deepEqual(trainerChoices(db, '#'), []);
  assert.equal(trainerLabel(db, 'a2'), 'أحمد علي');
});
