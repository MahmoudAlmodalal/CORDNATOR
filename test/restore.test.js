'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { openDb } = require('../src/db');
const { exportStatus } = require('../src/exports');
const { run } = require('../src/runtime');

test('restoring the closed tracking database preserves reminder and export progress', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const original = join(dir, 'source.sqlite');
  const restored = join(dir, 'restored.sqlite');
  const inbox = [];
  const uploads = [];
  let trackingUnavailable = false;
  let cardId = 100;
  const options = {
    config: { chatId: 7, coordinatorId: 7 }, trainers: [{ id: 'demo', name: 'مدرب تجريبي', telegram_id: '22' }],
    api: {
      async card(id) { return id ?? ++cardId; },
      async send(text, replyTo) { inbox.push({ text, replyTo }); },
      async upload(name) {
        uploads.push(name);
        if (trackingUnavailable && name.startsWith('متابعة')) throw Error('test upload unavailable');
      },
    },
  };
  const first = new Date('2025-01-06T10:00:00.000Z');
  const seconds = first.getTime() / 1000;
  const forward = (message_id, text) => run({ ...options, filename: original, now: first, update: { message: {
    chat: { id: 7, type: 'private' }, from: { id: 7 }, message_id, text, date: seconds,
    forward_origin: { type: 'user', sender_user: { id: 22 }, date: seconds },
  } } });
  const tick = (filename, time) => run({ ...options, filename, now: new Date(time) });

  await forward(1, 'يرجى إرسال تقرير الحضور اليوم الساعة ١٤');
  trackingUnavailable = true;
  await assert.rejects(forward(2, 'يرجى إرسال تقرير الموازنة بكرا الساعة ١٤'), /test upload unavailable/);
  await assert.rejects(tick(original, '2025-01-06T15:00Z'), /test upload unavailable/);
  assert.equal(inbox.length, 2);
  assert.match(inbox[0].text, /ملخص التكليفات/u);
  assert.match(inbox[1].text, /الحضور/u);
  assert.equal(inbox[1].replyTo, 101);

  // run() has closed the source database. Restore its cold copy separately.
  copyFileSync(original, restored);
  const validation = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), restored],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(validation.status, 0, validation.stderr);
  assert.match(validation.stdout, /passed its local integrity check/u);
  uploads.length = 0;
  trackingUnavailable = false;
  await tick(restored, '2025-01-06T15:01Z');
  assert.deepEqual(uploads, ['متابعة التكليفات.xlsx']);
  assert.equal(inbox.length, 2, 'the restored copy remembers the reminder and summary that already went out');
  await tick(restored, '2025-01-07T12:00Z');
  await tick(restored, '2025-01-07T12:01Z');
  assert.equal(inbox.length, 3);
  assert.match(inbox[2].text, /الموازنة/u);
  assert.equal(inbox[2].replyTo, 102);

  const db = openDb(restored);
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 2);
    assert.equal(exportStatus(db).pending, false);
  } finally {
    db.close();
  }
});

test('restoring an archived reply leaves it outside review until the coordinator reopens it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-review-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const original = join(dir, 'source.sqlite');
  const restored = join(dir, 'restored.sqlite');
  const inbox = [];
  const cards = new Map();
  const chat = { id: 7, type: 'private' };
  const from = { id: 7 };
  const now = new Date('2025-01-06T10:00:00Z');
  const date = now.getTime() / 1000;
  const options = {
    config: { chatId: 7, coordinatorId: 7 }, trainers: [{ id: 'demo', name: 'مدرب تجريبي', telegram_id: '22' }],
    now, clock: () => now.getTime(), api: {
      async card(id, payload) { const key = id ?? 100 + cards.size; cards.set(key, payload); return key; },
      async send(text) { inbox.push(text); }, async answer() {}, async upload() {},
    },
  };
  const update = (filename, update) => run({ ...options, filename, update });
  const forward = (message_id, text) => update(original, { message: { chat, from, message_id, text, date,
    forward_origin: { type: 'user', sender_user: { id: 22 }, date } } });
  const command = (message_id, text) => update(restored, { message: { chat, from, message_id, text } });
  const button = label => cards.get(101).reply_markup.inline_keyboard.flat().find(item => item.text === label).callback_data;
  const press = (filename, data) => update(filename, { callback_query: { id: 'q', from, data, message: { chat, message_id: 101 } } });

  await forward(1, 'يرجى إرسال تقرير الحضور');
  await forward(2, 'تم الإرسال');
  const stale = button('تأكيد الربط');
  await press(original, button('إخراج من قائمة المراجعة'));
  copyFileSync(original, restored);
  await press(restored, stale);
  await command(3, '/pending مراجعة');
  assert.match(inbox.at(-1), /لا توجد ردود بانتظار تأكيد الربط/u);
  await command(4, '/pending خارج المراجعة');
  assert.match(inbox.at(-1), /رسالة #2/u);
  await command(5, '/review ٢');
  await press(restored, button('إرجاع إلى المراجعة'));
  await command(6, '/pending مراجعة');
  assert.match(inbox.at(-1), /رسالة #2/u);
  const db = openDb(restored);
  try {
    assert.deepEqual({ ...db.prepare('SELECT review,task_id FROM messages WHERE id=2').get() },
      { review: 'pending', task_id: null });
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'waiting');
  } finally { db.close(); }
});
