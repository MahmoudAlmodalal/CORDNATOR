'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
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

for (const deadlineEdit of ['none', 'same instant', 'rescheduled']) test(
  `a cold restore preserves confirmed reminders and the current deadline (edit: ${deadlineEdit})`, async t => {
  const reschedule = deadlineEdit === 'rescheduled';
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-uncertain-reminder-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'private-reminder.sqlite'), restored = join(dir, 'restored.sqlite');
  const { TelegramSendUnconfirmedError } = require('../src/provider-errors');
  const trainer = { id: 'a', name: 'مدرّب تجريبي', telegram_id: '22' };
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const reminders = [], reports = [], uploads = [], cards = new Map();
  let wall = Date.parse('2025-01-12T08:00:00Z'), nextCard = 101, loseReceipt = true;
  const config = { chatId: 7, coordinatorId: 7 };
  const execute = (filename, update) => run({
    filename, config, trainers: [trainer], update, now: new Date(wall), clock: () => wall,
    api: {
      async card(id, card) {
        const key = id ?? nextCard++;
        cards.set(key, card);
        return key;
      },
      async answer() {},
      async send(text, replyTo) {
        if (!/^(?:فات|حان) موعد تكليف/u.test(text)) return void reports.push(text);
        reminders.push({ text, replyTo });
        if (loseReceipt && replyTo === 102) throw new TelegramSendUnconfirmedError('private synthetic timeout');
      },
      async upload(name) { uploads.push(name); },
    },
  });
  const forward = (message_id, text) => execute(source, { message: { chat, from, message_id, text, date: wall / 1000,
    forward_origin: { type: 'user', sender_user: { id: 22 }, date: wall / 1000 } } });
  await forward(1, 'أرسل تقرير الحضور بتاريخ 2025-01-12 الساعة ١١:٠٠ صباحًا');
  await forward(2, 'أرسل تقرير المتابعة بتاريخ 2025-01-12 الساعة ١١:٠٥ صباحًا');
  wall = Date.parse('2025-01-12T09:06:00Z');
  await assert.rejects(execute(source), /تعذّر إرسال بعض التذكيرات/u);
  assert.deepEqual(reminders.map(row => row.replyTo), [101, 102]);

  if (deadlineEdit !== 'none') {
    const beforeEdit = uploads.length;
    if (!reschedule) {
      // A stored offset and the coordinator's re-entered Jerusalem time represent the same deadline.
      const db = openDb(source);
      try { db.prepare('UPDATE tasks SET due_at=? WHERE id=2').run('2025-01-12T11:05:00+02:00'); }
      finally { db.close(); }
    }
    const edit = cards.get(102).reply_markup.inline_keyboard.flat().find(button => button.text === 'تعديل الموعد');
    assert.ok(edit);
    await execute(source, { callback_query: { id: 'fixture-edit', from, data: edit.callback_data,
      message: { chat, message_id: 102 } } });
    await execute(source, { message: { chat, from, message_id: 9, date: wall / 1000,
      text: reschedule ? '٢٠٢٥-٠١-١٢ ١٣:٣٠' : '٢٠٢٥-٠١-١٢ ١١:٠٥ صباحًا',
      reply_to_message: { message_id: 102 } } });
    assert.match(cards.get(102).text, reschedule ? /الموعد: 2025-01-12 13:30/u : /الموعد: 2025-01-12 11:05/u);
    if (!reschedule) {
      assert.equal(uploads.length, beforeEdit, 'saving the same instant must not mark exports dirty');
      const db = openDb(source);
      try {
        const saved = db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=2').get();
        assert.equal(saved.due_at, '2025-01-12T09:05:00.000Z');
        assert.equal(saved.due_draft, null);
        assert.equal(db.prepare('SELECT deadline FROM reminder_unconfirmed WHERE task_id=2').get().deadline,
          '2025-01-12T09:05:00.000Z');
      } finally { db.close(); }
    }
    assert.deepEqual(reminders.map(row => row.replyTo), [101, 102], 'saving the deadline does not retry the old reminder');
  }

  const original = readFileSync(source);
  const check = filename => spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), filename],
    { cwd: dir, env: {}, encoding: 'utf8' });
  const validated = check(source);
  assert.equal(validated.status, 0, validated.stderr);
  assert.match(validated.stdout, /passed its local integrity check/u);
  if (reschedule) {
    assert.doesNotMatch(validated.stderr, /Unreadable or outdated reminder attempts/u);
    assert.doesNotMatch(validated.stderr, /Telegram reminders with unconfirmed delivery/u);
  } else assert.match(validated.stderr, /Telegram reminders with unconfirmed delivery: 1\./u);
  assert.doesNotMatch(validated.stdout + validated.stderr, /private-reminder|private synthetic timeout|تقرير الحضور|تقرير المتابعة/u);
  assert.deepEqual(readFileSync(source), original);
  copyFileSync(source, restored);
  const restoredState = openDb(restored);
  try {
    assert.equal(restoredState.prepare('SELECT count(*) AS total FROM reminder_unconfirmed').get().total, reschedule ? 0 : 1);
  } finally { restoredState.close(); }
  const command = (message_id, text) => execute(restored, { message: { chat, from, message_id, text } });
  const before = uploads.length;
  await command(91, '/pending محاولات التذكير');
  if (reschedule) assert.doesNotMatch(reports.at(-1), /\/task 2|تكليفات لها محاولة تذكير بلا تأكيد وصول: 1/u);
  else {
    assert.match(reports.at(-1), /تكليفات لها محاولة تذكير بلا تأكيد وصول: 1/u);
    assert.match(reports.at(-1), /\/task 2/u);
  }
  assert.doesNotMatch(reports.at(-1), /\/task 1|تقرير الحضور|تقرير المتابعة/u);
  assert.deepEqual(reminders.map(row => row.replyTo), [101, 102]);

  loseReceipt = false;
  wall += 60_000;
  if (reschedule) {
    await execute(restored);
    assert.deepEqual(reminders.map(row => row.replyTo), [101, 102]);
    wall = Date.parse('2025-01-12T11:29:59Z');
    await execute(restored);
    assert.deepEqual(reminders.map(row => row.replyTo), [101, 102]);
    wall += 1_000;
  }
  await execute(restored);
  await execute(restored);
  assert.deepEqual(reminders.map(row => row.replyTo), [101, 102, 102]);
  assert.match(reminders.at(-1).text, reschedule
    ? /الموعد: 2025-01-12 13:30 بتوقيت القدس/u : /الموعد: 2025-01-12 11:05 بتوقيت القدس/u);
  await command(92, '/sync');
  assert.doesNotMatch(reports.at(-1), /محاولات تذكير بلا تأكيد وصول/u);
  assert.equal(uploads.length, before, 'neither review nor the confirmed reminder retry repeats an export');
  const after = check(restored);
  assert.equal(after.status, 0, after.stderr);
  assert.doesNotMatch(after.stderr, /Telegram reminders with unconfirmed delivery/u);
  assert.deepEqual(readFileSync(source), original, 'retries never update the source backup');
});

for (const delivered of [false, true]) test(
  `a restored unconfirmed reminder respects the coordinator’s confirmed ${delivered ? 'delivery' : 'follow-up'}`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-reminder-reply-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'private-reply-restore.sqlite'), restored = join(dir, 'restored.sqlite');
  const { TelegramSendUnconfirmedError } = require('../src/provider-errors');
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const trainers = [{ id: 'a', name: 'أحمد التجريبي', telegram_id: 22 }, { id: 'b', name: 'سامي التجريبي', telegram_id: 23 }];
  const cards = new Map(), attempts = [], reports = [], uploads = [];
  let wall = Date.parse('2025-01-12T08:00:00Z'), nextCard = 101, loseReceipt = true;
  const execute = (filename, update) => run({
    filename, update, now: new Date(wall), clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, trainers,
    api: {
      async card(id, payload) { id ??= nextCard++; cards.set(id, payload); return id; },
      async answer() {},
      async send(text, replyTo) {
        if (!/^(?:فات|حان) موعد تكليف/u.test(text)) return void reports.push(text);
        attempts.push(replyTo);
        if (loseReceipt) throw new TelegramSendUnconfirmedError('private synthetic timeout');
      },
      async upload(name) { uploads.push(name); },
    },
  });
  const forward = (filename, message_id, author, text) => execute(filename, { message: {
    chat, from, message_id, text, date: wall / 1000,
    forward_origin: { type: 'user', sender_user: { id: author }, date: wall / 1000 },
  } });
  const read = (filename, sql) => {
    const db = openDb(filename);
    try { return db.prepare(sql).all().map(row => ({ ...row })); } finally { db.close(); }
  };
  const pending = filename => read(filename, 'SELECT task_id FROM reminder_unconfirmed ORDER BY task_id')
    .map(row => row.task_id);
  const statuses = () => read(restored, 'SELECT status FROM tasks ORDER BY id').map(row => row.status);
  const check = filename => spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), filename],
    { cwd: dir, env: {}, encoding: 'utf8' });
  const list = message_id => execute(restored, { message: { chat, from, message_id, text: '/pending محاولات التذكير' } });

  await forward(source, 1, 22, 'أرسل التقرير بتاريخ ٢٠٢٥-٠١-١٢ الساعة ١١:٠٠ صباحًا');
  await forward(source, 2, 23, 'أرسل كشف الحضور بتاريخ ٢٠٢٥-٠١-١٢ الساعة ١١:٠٥ صباحًا');
  wall = Date.parse('2025-01-12T09:06:00Z');
  await assert.rejects(execute(source), /تعذّر إرسال بعض التذكيرات/u);
  assert.deepEqual(attempts, [101, 102]);
  assert.deepEqual(pending(source), [1, 2]);
  const bytes = readFileSync(source);
  const before = check(source);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stderr, /Telegram reminders with unconfirmed delivery: 2\./u);
  assert.doesNotMatch(before.stdout + before.stderr, /private synthetic timeout|أحمد التجريبي|كشف الحضور/u);
  copyFileSync(source, restored);

  await forward(restored, 3, 22, delivered ? 'أرسلت التقرير' : 'بعثت التقرير، بس المرفق ما وصل');
  assert.deepEqual(statuses(), ['waiting', 'waiting']);
  assert.deepEqual(pending(restored), [1, 2], 'a proposed link cannot clear the retry');
  await list(4);
  assert.match(reports.at(-1), /\/task 1/u);
  assert.match(reports.at(-1), /\/task 2/u);

  const button = cards.get(103).reply_markup.inline_keyboard.flat().find(item => item.text === 'تأكيد الربط');
  assert.ok(button);
  await execute(restored, { callback_query: { id: 'confirm-restored-reply', from, data: button.callback_data,
    message: { chat, message_id: 103 } } });
  assert.deepEqual(statuses(), [delivered ? 'done' : 'following', 'waiting']);
  assert.deepEqual(pending(restored), delivered ? [2] : [1, 2]);
  await list(5);
  if (delivered) assert.doesNotMatch(reports.at(-1), /\/task 1/u);
  else assert.match(reports.at(-1), /\/task 1/u);
  assert.match(reports.at(-1), /\/task 2/u);
  assert.deepEqual(attempts, [101, 102], 'commands and confirmation do not run the reminder queue');

  const beforeRetryUploads = uploads.length;
  loseReceipt = false;
  wall += 60_000;
  await execute(restored);
  await execute(restored);
  assert.deepEqual(attempts.slice(2), delivered ? [102] : [101, 102]);
  assert.deepEqual(pending(restored), []);
  assert.equal(uploads.length, beforeRetryUploads);
  const after = check(restored);
  assert.equal(after.status, 0, after.stderr);
  assert.doesNotMatch(after.stderr, /Telegram reminders with unconfirmed delivery/u);
  assert.deepEqual(readFileSync(source), bytes);
});

for (const receiptConfirmed of [false, true]) test(
  `correcting a restored delivery reopens the assignment without losing its reminder history (receipt: ${receiptConfirmed})`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-reopen-delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.sqlite'), restored = join(dir, 'restored.sqlite');
  const { TelegramSendUnconfirmedError } = require('../src/provider-errors');
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const trainers = [{ id: 'demo', name: 'مدرّب تجريبي', telegram_id: 22 }];
  const cards = new Map(), attempts = [], uploads = [];
  const deadline = '2025-01-12T09:05:00.000Z';
  let wall = Date.parse('2025-01-12T08:00:00Z'), nextCard = 101, loseReceipt = !receiptConfirmed;
  const execute = (filename, update) => run({
    filename, update, now: new Date(wall), clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, trainers,
    api: {
      async card(id, payload) { id ??= nextCard++; cards.set(id, payload); return id; },
      async answer() {},
      async send(text, replyTo) {
        if (!/^(?:فات|حان) موعد تكليف/u.test(text)) return;
        attempts.push({ text, replyTo });
        if (loseReceipt) throw new TelegramSendUnconfirmedError('synthetic missing receipt');
      },
      async upload(name) { uploads.push(name); },
    },
  });
  const forward = (message_id, text) => execute(source, { message: { message_id, text, chat, from,
    date: wall / 1000, forward_origin: { type: 'user', sender_user: { id: 22 }, date: wall / 1000 },
  } });
  const button = predicate => {
    const match = cards.get(102).reply_markup.inline_keyboard.flat().find(predicate);
    assert.ok(match);
    return match.callback_data;
  };
  const press = (filename, id, data) => execute(filename, { callback_query: { id, data, from,
    message: { chat, message_id: 102 } } });
  const read = filename => {
    const db = openDb(filename);
    try {
      return {
        ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get(),
        pending: db.prepare('SELECT count(*) AS n FROM reminder_unconfirmed').get().n,
        reply: { ...db.prepare('SELECT type,review,task_id,draft FROM messages WHERE id=2').get() },
      };
    } finally { db.close(); }
  };
  const check = filename => spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), filename],
    { cwd: dir, env: {}, encoding: 'utf8' });

  await forward(1, 'أرسل التقرير بتاريخ ٢٠٢٥-٠١-١٢ الساعة ١١:٠٥ صباحًا');
  wall = Date.parse(deadline);
  if (receiptConfirmed) await execute(source);
  else await assert.rejects(execute(source), /تعذّر إرسال بعض التذكيرات/u);
  assert.deepEqual(attempts.map(item => item.replyTo), [101]);
  await forward(2, 'أرسلت التقرير');
  await press(source, 'confirm-delivery', button(item => item.text === 'تأكيد الربط'));
  const closed = read(source);
  assert.equal(closed.status, 'done');
  assert.equal(closed.last_reminder_for, receiptConfirmed ? deadline : null);
  assert.equal(closed.pending, 0);
  const bytes = readFileSync(source);
  const verified = check(source);
  assert.equal(verified.status, 0, verified.stderr);
  assert.doesNotMatch(verified.stderr, /Telegram reminders with unconfirmed delivery/u);
  copyFileSync(source, restored);
  assert.deepEqual(read(restored), closed);

  loseReceipt = false;
  wall += 60_000;
  cards.delete(102);
  await execute(restored, { message: { chat, from, message_id: 3, text: '/reply 2' } });
  await press(restored, 'open-type-menu', button(item => item.text === 'تعديل النوع'));
  await press(restored, 'stage-note', button(item => item.callback_data.endsWith(':type:note')));
  const draft = read(restored);
  assert.ok(draft.reply.draft);
  assert.deepEqual({ ...draft, reply: { ...draft.reply, draft: null } }, closed);
  await execute(restored);
  assert.deepEqual(attempts.map(item => item.replyTo), [101]);

  await press(restored, 'apply-note', button(item => item.text === 'تأكيد التعديل'));
  const open = read(restored);
  assert.deepEqual(open, { ...closed, status: 'waiting', reply: { type: 'note', review: 'recorded', task_id: null, draft: null } });
  assert.deepEqual(attempts.map(item => item.replyTo), [101]);
  const afterCorrectionUploads = uploads.length;
  await execute(restored);
  await execute(restored);
  assert.deepEqual(attempts.map(item => item.replyTo), receiptConfirmed ? [101] : [101, 101]);
  assert.match(attempts.at(-1).text, /الموعد: 2025-01-12 11:05 بتوقيت القدس/u);
  assert.deepEqual(read(restored), { ...open, last_reminder_for: deadline });
  assert.equal(uploads.length, afterCorrectionUploads);
  const after = check(restored);
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(readFileSync(source), bytes);
});

function clockRestoreFixture(t, start) {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-clock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'private-clock-source.sqlite'), restored = join(dir, 'restored.sqlite');
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const trainers = [{ id: 'a', name: 'مدرب تجريبي', telegram_id: '22' }];
  const cards = new Map(), reminders = [], uploads = [], reports = [], answers = [];
  let wall = Date.parse(start);
  const execute = (filename, update) => run({
    filename, trainers, update, now: new Date(wall), clock: () => wall,
    config: { chatId: 7, coordinatorId: 7 },
    api: {
      async card(id, card) { const key = id ?? 100 + cards.size; cards.set(key, card); return key; },
      async answer(id, text) { answers.push({ id, text }); },
      async send(text, replyTo) {
        if (/^(?:فات|حان) موعد تكليف/u.test(text)) reminders.push({ text, replyTo });
        else reports.push(text);
      },
      async upload(name) { uploads.push(name); },
    },
  });
  const saved = filename => {
    const db = openDb(filename);
    try { return { ...db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get() }; }
    finally { db.close(); }
  };
  const cardId = 100;
  const button = label => {
    const item = cards.get(cardId).reply_markup.inline_keyboard.flat().find(entry => entry.text === label);
    assert.ok(item, `missing deadline option: ${label}`);
    return item.callback_data;
  };
  const forward = text => execute(source, { message: { message_id: 1, chat, from, date: wall / 1000, text,
    forward_origin: { type: 'user', sender_user: { id: 22 }, date: wall / 1000 } } });
  const command = (message_id, text, replyTo, filename = restored) => execute(filename, { message: { chat, from, message_id, text,
    ...(replyTo == null ? {} : { reply_to_message: { message_id: replyTo } }) } });
  const press = (filename, id, data) => execute(filename, { callback_query: { id, data, from,
    message: { chat, message_id: cardId } } });
  const restore = () => {
    const original = readFileSync(source);
    const checked = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), source],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(checked.stdout + checked.stderr, /private-clock-source|تقرير الحضور/u);
    copyFileSync(source, restored);
    return original;
  };
  return { source, restored, cardId, cards, reminders, uploads, reports, answers, at: instant => { wall = Date.parse(instant); },
    execute, saved, forward, command, press, button, restore };
}

for (const chosenBeforeBackup of [true, false]) test(chosenBeforeBackup
  ? 'a cold restore sends a repeated-hour reminder only at the coordinator’s chosen occurrence'
  : 'a cold restore leaves a repeated-hour deadline unset until the coordinator chooses', async t => {
  const { source, restored, cardId, cards, reminders, uploads, reports, at,
    execute, saved, forward, command, press, button, restore } = clockRestoreFixture(t, '2025-10-25T09:00:00Z');
  await forward('أرسل تقرير الحضور ٢٦ أكتوبر ٢٠٢٥ الساعة ١:٣٠ صباحًا');
  const chooseSecond = async filename => {
    await press(filename, 'fixture-choice', button('2025-10-26 01:30 (الثانية)'));
    assert.match(cards.get(cardId).text, /^الموعد: 2025-10-26 01:30 \(الثانية\)$/mu);
  };
  const draftState = saved(source);
  assert.equal(draftState.due_at, null);
  assert.ok(draftState.due_draft);
  assert.equal(draftState.last_reminder_for, null);
  const chosen = '2025-10-25T23:30:00.000Z';
  const chosenState = { due_at: chosen, due_draft: null, last_reminder_for: null };
  if (chosenBeforeBackup) await chooseSecond(source);
  const backupState = chosenBeforeBackup ? chosenState : draftState;
  assert.deepEqual(saved(source), backupState);
  const original = restore();
  assert.deepEqual(saved(restored), backupState);
  const uploadsBeforeChoice = uploads.length;
  at('2025-10-25T22:30:00Z');
  await execute(restored);
  assert.deepEqual(reminders, []);
  assert.deepEqual(saved(restored), backupState);
  assert.equal(uploads.length, uploadsBeforeChoice);
  if (!chosenBeforeBackup) {
    await command(2, '/pending توضيح الموعد');
    assert.match(reports.at(-1), /موعد بانتظار التحديد · ساعة مكرّرة؛ اختر المرة المقصودة · \/task 1/u);
    assert.doesNotMatch(reports.at(-1), /2025-10-26|الأولى|الثانية/u);
    cards.delete(cardId);
    await command(3, '/task 1');
    assert.match(cards.get(cardId).text, /^الموعد: غير محدد$/mu);
    assert.ok(cards.get(cardId).reply_markup.inline_keyboard.flat()
      .some(button => button.text === '2025-10-26 01:30 (الأولى)'));
    assert.deepEqual(saved(restored), draftState);
    assert.deepEqual(reminders, []);
    assert.equal(uploads.length, uploadsBeforeChoice);
    await chooseSecond(restored);
    assert.deepEqual(saved(restored), chosenState);
  }
  const previousUploads = uploads.length;
  at('2025-10-25T23:29:59Z');
  await execute(restored);
  assert.deepEqual(reminders, []);
  assert.deepEqual(saved(restored), chosenState);
  at(chosen);
  await execute(restored);
  await execute(restored);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].replyTo, cardId);
  assert.match(reminders[0].text, /الموعد: 2025-10-26 01:30 \(الثانية\) بتوقيت القدس/u);
  assert.deepEqual(saved(restored), { ...chosenState, last_reminder_for: chosen });
  assert.equal(uploads.length, previousUploads);
  assert.deepEqual(readFileSync(source), original);
});

for (const hasConfirmedDeadline of [false, true]) test(hasConfirmedDeadline
  ? 'a cold restore keeps the confirmed reminder while a skipped-hour replacement awaits approval'
  : 'a cold restore does not adopt the suggested replacement for a skipped local hour', async t => {
  const { source, restored, cardId, cards, reminders, uploads, reports, answers, at,
    execute, saved, forward, command, press, button, restore } = clockRestoreFixture(t, '2025-03-27T09:00:00Z');
  const confirmed = hasConfirmedDeadline ? '2025-03-27T23:50:00.000Z' : null;
  await forward(hasConfirmedDeadline
    ? 'أرسل تقرير الحضور ٢٨ مارس ٢٠٢٥ الساعة ١:٥٠ صباحًا'
    : 'أرسل تقرير الحضور ٢٨ مارس ٢٠٢٥ الساعة ٢:٣٠ صباحًا');
  if (hasConfirmedDeadline) {
    assert.deepEqual(saved(source), { due_at: confirmed, due_draft: null, last_reminder_for: null });
    const initialUploads = uploads.length;
    await press(source, 'begin-deadline-edit', button('تعديل الموعد'));
    await command(5, '٢٨ مارس ٢٠٢٥ الساعة ٢:٣٠ صباحًا', cardId, source);
    assert.equal(uploads.length, initialUploads, 'an unresolved edit leaves published deadlines intact');
  }
  const draft = saved(source);
  assert.equal(draft.due_at, confirmed);
  assert.ok(draft.due_draft);
  assert.equal(draft.last_reminder_for, null);
  const original = restore();
  assert.deepEqual(saved(restored), draft);

  at('2025-03-27T23:49:59Z');
  await command(6, '/pending توضيح الموعد');
  assert.match(reports.at(-1), hasConfirmedDeadline
    ? /2025-03-28 01:50[^\n]*تعديل الموعد بانتظار الاختيار · ساعة غير موجودة بسبب تغيير التوقيت · \/task 1/u
    : /موعد بانتظار التحديد · ساعة غير موجودة بسبب تغيير التوقيت · \/task 1/u);
  cards.delete(cardId);
  await command(7, '/task 1');
  assert.match(cards.get(cardId).text, hasConfirmedDeadline
    ? /^الموعد: 2025-03-28 01:50$/mu : /^الموعد: غير محدد$/mu);
  const suggestion = button('2025-03-28 03:30');
  const beforeEditUploads = uploads.length;
  await execute(restored);
  assert.deepEqual(reminders, []);
  if (hasConfirmedDeadline) {
    at(confirmed);
    await execute(restored);
    await execute(restored);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].replyTo, cardId);
    assert.match(reminders[0].text, /الموعد: 2025-03-28 01:50 بتوقيت القدس/u);
  }
  const remindersBeforeChoice = reminders.slice();
  const retained = { ...draft, last_reminder_for: confirmed };
  for (const instant of ['2025-03-28T00:00:00Z', '2025-03-28T00:30:00Z']) {
    at(instant);
    await execute(restored);
    assert.deepEqual(reminders, remindersBeforeChoice);
    assert.deepEqual(saved(restored), retained);
  }
  assert.equal(uploads.length, beforeEditUploads);
  await command(8, 'الساعة ٤:١٥ صباحًا بتوقيت القدس', cardId);
  assert.match(cards.get(cardId).text, /^الموعد: 2025-03-28 04:15$/mu);
  const chosen = '2025-03-28T01:15:00.000Z';
  const current = { due_at: chosen, due_draft: null, last_reminder_for: confirmed };
  assert.deepEqual(saved(restored), current);
  const afterEditUploads = uploads.length;
  await press(restored, 'old-gap-suggestion', suggestion);
  assert.equal(answers.at(-1)?.id, 'old-gap-suggestion');
  assert.match(answers.at(-1).text, /افتح أحدث بطاقة/u);
  assert.deepEqual(saved(restored), current);
  assert.deepEqual(reminders, remindersBeforeChoice);
  at('2025-03-28T01:14:59Z');
  await execute(restored);
  assert.deepEqual(reminders, remindersBeforeChoice);
  at(chosen);
  await execute(restored);
  await execute(restored);
  assert.equal(reminders.length, remindersBeforeChoice.length + 1);
  assert.equal(reminders.at(-1).replyTo, cardId);
  assert.match(reminders.at(-1).text, /الموعد: 2025-03-28 04:15 بتوقيت القدس/u);
  assert.deepEqual(saved(restored), { ...current, last_reminder_for: chosen });
  assert.equal(uploads.length, afterEditUploads);
  assert.deepEqual(readFileSync(source), original);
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

test('restoring confirmed attachment replies preserves saved outcomes without reclassifying old completions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-attachment-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const original = join(dir, 'source.sqlite'), restored = join(dir, 'restored.sqlite');
  const now = new Date('2026-12-15T10:00:00Z');
  const cards = new Map(), sends = [], uploads = [];
  const chat = { id: 7, type: 'private' }, from = { id: 7 }, date = now.getTime() / 1000;
  const options = {
    now, clock: () => now.getTime(), config: { chatId: 7, coordinatorId: 7 },
    trainers: [{ id: 'a', name: 'أحمد', telegram_id: 22 }, { id: 'b', name: 'سامي', telegram_id: 23 }],
    api: {
      async card(id, payload) { const key = id ?? 101 + cards.size; cards.set(key, payload); return key; },
      async send(text) { sends.push(text); }, async answer() {}, async upload(name) { uploads.push(name); },
    },
  };
  const update = (filename, event) => run({ ...options, filename, update: event });
  const forward = (message_id, text, author = 22) => update(original, { message: {
    chat, from, message_id, text, date, forward_origin: { type: 'user', date, sender_user: { id: author } },
  } });
  const confirm = message_id => {
    const button = cards.get(message_id).reply_markup.inline_keyboard.flat().find(item => item.text === 'تأكيد الربط');
    assert.ok(button);
    return { callback_query: { id: 'confirm:' + message_id, from, data: button.callback_data, message: { chat, message_id } } };
  };
  await forward(1, 'أرسل التقرير بتاريخ ٢٠٢٦-١٢-١٥ الساعة ١١:٠٠ صباحًا');
  await forward(2, 'بعثت التقرير، بس المرفق ما وصل');
  await update(original, confirm(102));
  await forward(3, 'بعثت التقرير، بس المرفق ما وصل، وبعدين أعدت إرسال المرفق');
  const acceptedResend = confirm(103);
  await update(original, acceptedResend);
  await forward(4, 'أرسل الملف بتاريخ ٢٠٢٦-١٢-١٥ الساعة ١١:٠٠ صباحًا', 23);
  await forward(5, 'أرسلت الملف', 23);
  await update(original, confirm(105));

  const old = openDb(original);
  try {
    // Simulate a confirmed outcome saved by an older classifier.
    const legacyText = 'أرسلت الملف، بس المرفق تبعه ناقص';
    assert.equal(require('../src/replies').replyOutcome(legacyText), 'followup');
    old.prepare('UPDATE messages SET original_text=? WHERE id=5').run(legacyText);
  } finally { old.close(); }
  copyFileSync(original, restored);
  const sourceBytes = readFileSync(original);
  const check = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), restored],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.doesNotMatch(check.stdout + check.stderr, /المرفق|أحمد|سامي|source.sqlite/u);
  assert.deepEqual(readFileSync(restored), sourceBytes, 'the check does not modify the copied database');

  const before = [sends.length, uploads.length, cards.size];
  await update(restored, acceptedResend);
  await run({ ...options, filename: restored });
  assert.deepEqual([sends.length, uploads.length, cards.size], before, 'replay and the due check send nothing');
  await update(restored, { message: { chat, from, message_id: 6, text: '/review ٥' } });
  assert.doesNotMatch(cards.get(105).text, /التصنيف الحالي قبل التأكيد/u);
  await update(restored, { message: { chat, from, message_id: 7, text: '/pending تذكيرات' } });
  assert.match(sends.at(-1), /لا توجد تذكيرات مستحقة غير مؤكّدة/u);
  const db = openDb(restored);
  try {
    assert.deepEqual(db.prepare("SELECT outcome,review FROM messages WHERE type='reply' ORDER BY id").all().map(({ outcome, review }) => [outcome, review]),
      [['followup', 'confirmed'], ['done', 'confirmed'], ['done', 'confirmed']]);
    assert.deepEqual(db.prepare('SELECT status,due_at,last_reminder_for FROM tasks ORDER BY id').all().map(row => ({ ...row })),
      Array.from({ length: 2 }, () => ({ status: 'done', due_at: '2026-12-15T09:00:00.000Z', last_reminder_for: null })));
  } finally { db.close(); }
  assert.deepEqual(readFileSync(original), sourceBytes, 'running the restored copy never touches the original');
});

test('verified restored requests reopen by task number; wrong-trainer and legacy links fail backup validation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-card-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = join(dir, 'source.sqlite');
  const restored = join(dir, 'restored.sqlite');
  const cards = [], notices = [];
  const config = { chatId: 7, coordinatorId: 7 };
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const trainers = [{ id: 'a', name: 'أحمد', telegram_id: '22' }, { id: 'b', name: 'سارة', telegram_id: '23' }];
  const now = new Date('2026-01-15T11:00:00Z');
  const clock = () => now.getTime(), date = now.getTime() / 1000;
  const api = { async card(id, value) { cards.push([id, value]); return id ?? 901; },
    async send(text) { notices.push(text); }, async upload() {} };
  const options = { trainers, config, now, clock, api };
  await run({ ...options, filename: original, update: { message: {
    message_id: 61, chat, from, date, text: 'يرجى إرسال التقرير التجريبي اليوم الساعة ١٧:٣٠',
    forward_origin: { type: 'user', sender_user: { id: 22 }, date },
  } } });
  copyFileSync(original, restored);
  const check = file => {
    const before = readFileSync(file);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), file],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(file), before);
    assert.doesNotMatch(result.stderr, /التقرير التجريبي|أحمد|سارة|restored\.sqlite|#61/u);
    return result;
  };
  assert.equal(check(restored).status, 0);
  const source = readFileSync(original);
  const deadlineState = () => {
    const db = openDb(restored);
    try { return db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=61').get(); }
    finally { db.close(); }
  };
  const saved = deadlineState();
  const lookup = message_id => run({ ...options, filename: restored, api: {
    ...api, async upload() { assert.fail('card lookup must not upload'); },
    get sheets() { assert.fail('card lookup must not sync'); },
  }, update: { message: { message_id, chat, from, text: '/task ٦١' } } });
  await lookup(62);
  assert.deepEqual(cards.map(([id]) => id), [null, 901]);
  assert.match(cards.at(-1)[1].text, /التقرير التجريبي/u);
  assert.deepEqual(deadlineState(), saved);
  for (const [i, [trainer, task]] of [['b',61], ['a',null]].entries()) {
    const db = openDb(restored);
    try { db.prepare('UPDATE messages SET trainer_id=?,task_id=? WHERE id=61').run(trainer, task); }
    finally { db.close(); }
    const rejected = check(restored);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /A recorded request does not match its task and trainer/u);
    await lookup(63 + i);
    assert.equal(cards.length, 2, 'a rejected backup relationship cannot reopen a card either');
    assert.match(notices.at(-1), /رابط الطلب المحفوظ للتكليف غير صالح/u);
    assert.deepEqual(deadlineState(), saved);
  }
  assert.deepEqual(readFileSync(original), source);
});

test('a restored delivery conflict stays in private review without sending an unscheduled reminder', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-conflicted-deadline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = join(dir, 'original.sqlite'), restored = join(dir, 'restored.sqlite');
  const cards = new Map(), sends = [], uploads = [];
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  let wall = Date.parse('2020-01-15T10:00:00Z');
  const date = wall / 1000;
  const options = {
    config: { chatId: 7, coordinatorId: 7 }, trainers: [{ id: 'demo', name: 'مدرب تجريبي', telegram_id: '22' }],
    clock: () => wall,
    api: {
      async card(id, body) { id ??= 101 + cards.size; cards.set(id, body); return id; },
      async send(text, replyTo) { sends.push({ text, replyTo }); },
      async answer() {},
      upload: Object.assign(async name => { uploads.push(name); }, { resolveDestination: async () => ({ driveId: 'synthetic-drive', folderId: 'synthetic-folder' }) }),
    },
  };
  const update = (filename, message_id, text, extra = {}) => run({
    ...options, filename, update: { message: { chat, from, message_id, text, date, ...extra } },
  });
  const readDue = filename => {
    const db = openDb(filename);
    try {
      const { due_at, due_draft, last_reminder_for } =
        db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=21').get();
      return { due_at, due_draft: due_draft ? JSON.parse(due_draft) : null, last_reminder_for };
    } finally { db.close(); }
  };
  const request = 'أرسل التقرير: موعد التسليم السبت الساعة ١٨:٣٠؛ أنا موجود بكرا الساعة ١٦ وبسلم التقرير';
  await update(original, 21, request,
    { forward_origin: { type: 'user', sender_user: { id: 22 }, date } });
  assert.match(cards.get(101).text, /ورد أكثر من موعد للتسليم/u);
  const before = readDue(original);
  assert.equal(before.due_at, null);
  assert.equal(before.due_draft?.deliveryConflictReview, true);
  const forwarded = { forward_origin: { type: 'user', sender_user: { id: 22 }, date } };
  await update(original, 24, request.replace('أرسل التقرير', 'أرسل كشف الحضور'), forwarded);
  await update(original, 25, 'أرسل ملخص التدريب بكرا الصبح', forwarded);
  const withDraft = openDb(original);
  try {
    const { stageCorrection } = require('../src/corrections');
    stageCorrection(withDraft, 24, { type: 'note' });
    assert.ok(withDraft.prepare('SELECT draft FROM messages WHERE id=24').get().draft);
    assert.equal(JSON.parse(withDraft.prepare('SELECT due_draft FROM tasks WHERE id=24').get().due_draft).deliveryConflictReview, true);
    assert.ok(withDraft.prepare('SELECT due_draft FROM tasks WHERE id=25').get().due_draft);
  } finally { withDraft.close(); }
  const originalBytes = readFileSync(original);
  copyFileSync(original, restored);
  // Node 22 emits an experimental SQLite warning before the CLI can print
  // its own diagnostics. Keep the assertion strict for application stderr.
  const check = (filename = restored) => spawnSync(process.execPath,
    [resolve(__dirname, '../scripts/check-backup.js'), '--fail-on-warning', filename],
    { cwd: dir, env: { NODE_NO_WARNINGS: '1', PATH: process.env.PATH }, encoding: 'utf8' });
  const validation = check();
  assert.equal(validation.status, 0, validation.stderr);
  assert.match(validation.stdout, /passed its local integrity check/u);
  assert.equal(validation.stderr, '');
  assert.match(validation.stdout, /Open assignments awaiting a delivery deadline decision: 1\./u);
  assert.match(validation.stdout, /\/pending توضيح الموعد تضارب/u);
  assert.doesNotMatch(validation.stdout, /#(?:21|24|25)|أنا موجود|التقرير|كشف الحضور|ملخص التدريب/u);
  assert.deepEqual(readFileSync(restored), originalBytes, 'validation must not edit the backup');

  const gnuTar = spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout?.includes('GNU tar');
  await t.test('compressed n8n backups report actionable conflicts, including committed journal changes',
    { skip: !gnuTar && 'n8n archive inspection requires GNU tar' }, () => {
      const tracker = 'trainer-tracking.sqlite';
      const trackerPath = join(dir, tracker);
      const wal = tracker + '-wal';
      const n8n = 'database.sqlite';
      copyFileSync(original, trackerPath);
      writeFileSync(join(dir, n8n), 'synthetic private n8n contents');
      const build = (name, ...members) => {
        const archive = join(dir, name + '.tar.gz');
        const result = spawnSync('tar', ['-czf', archive, '-C', dir, '--', tracker, n8n, ...members],
          { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        return archive;
      };
      const assertArchiveOutput = (archive, expected) => {
        const bytes = readFileSync(archive);
        const result = check(archive);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, '');
        assert.equal(result.stdout, expected);
        assert.deepEqual(readFileSync(archive), bytes, 'validation must not edit the archive');
      };
      assertArchiveOutput(build('private-conflict-backup'), validation.stdout);

      // Isolate the on-disk effect of cancelling #24's correction (the actual
      // callback is exercised below). Leave the committed write in the journal.
      const journaled = openDb(trackerPath);
      try {
        journaled.exec('PRAGMA wal_autocheckpoint=0');
        assert.equal(journaled.prepare('UPDATE messages SET draft=NULL WHERE id=24 AND draft IS NOT NULL').run().changes, 1);
        assert.ok(readFileSync(join(dir, wal)).length > 32);
        assert.deepEqual(readFileSync(trackerPath), originalBytes, 'the latest change exists only in the journal');
        assertArchiveOutput(build('private-conflict-without-journal'), validation.stdout);
        assertArchiveOutput(build('private-conflict-with-journal', wal),
          validation.stdout.replace('deadline decision: 1.', 'deadline decision: 2.'));
      } finally { journaled.close(); }
      assert.deepEqual(readFileSync(original), originalBytes);
    });

  const beforeUploads = uploads.length;
  await update(restored, 22, '/pending توضيح الموعد تضارب');
  assert.equal(sends.at(-1).replyTo, 22);
  assert.match(sends.at(-1).text, /تكليف #21.*أكثر من موعد للتسليم · \/task 21/u);
  const reportedIds = [...sends.at(-1).text.matchAll(/\/task (\d+)/gu)].map(match => Number(match[1]));
  assert.deepEqual(reportedIds, [21]);
  assert.equal(Number(/awaiting a delivery deadline decision: (\d+)/u.exec(validation.stdout)[1]), reportedIds.length);
  assert.doesNotMatch(sends.at(-1).text, /أنا موجود|كشف الحضور|ملخص التدريب/u);
  assert.equal(uploads.length, beforeUploads);
  wall = Date.parse('2020-01-17T12:00:00Z');
  await run({ ...options, filename: restored });
  assert.equal(sends.length, 1);
  assert.deepEqual(readDue(restored), before);

  const due = '2020-01-19T12:00:00.000Z';
  await update(restored, 23, '١٩ يناير ٢٠٢٠ ١٤:٠٠', { reply_to_message: { message_id: 101 } });
  assert.match(cards.get(101).text, /^الموعد: 2020-01-19 14:00$/mu);
  assert.deepEqual(readDue(restored), { due_at: due, due_draft: null, last_reminder_for: null });
  wall = Date.parse(due);
  await run({ ...options, filename: restored });
  await run({ ...options, filename: restored });
  assert.equal(sends.length, 2);
  assert.equal(sends.at(-1).replyTo, 101);
  assert.match(sends.at(-1).text, /الموعد: 2020-01-19 14:00 بتوقيت القدس/u);
  assert.equal(readDue(restored).last_reminder_for, due);
  const resolved = check();
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.equal(resolved.stderr, '');
  assert.doesNotMatch(resolved.stdout, /awaiting a delivery deadline decision/u);
  const readBlocked = () => {
    const db = openDb(restored);
    try {
      return { ...db.prepare(`SELECT t.due_at, t.due_draft, t.last_reminder_for, m.draft
        FROM tasks t JOIN messages m ON m.id=t.id WHERE t.id=24`).get() };
    } finally { db.close(); }
  };
  const blocked = readBlocked();
  assert.ok(blocked.draft);
  assert.equal(blocked.due_at, null);
  await update(restored, 26, '/correction 24');
  const button = cards.get(102).reply_markup.inline_keyboard.flat().find(item => item.text === 'إلغاء');
  assert.ok(button, 'the restored correction card permits cancellation');
  const cancel = { callback_query: { id: 'synthetic-cancel-24', from, data: button.callback_data,
    message: { message_id: 102, chat } } };
  await run({ ...options, filename: restored, update: cancel });
  await run({ ...options, filename: restored, update: cancel });
  assert.deepEqual(readBlocked(), { ...blocked, draft: null });
  await update(restored, 27, '/pending توضيح الموعد تضارب');
  assert.equal(sends.at(-1).replyTo, 27);
  assert.deepEqual([...sends.at(-1).text.matchAll(/\/task (\d+)/gu)].map(match => Number(match[1])), [24]);
  const reopened = check();
  assert.equal(reopened.status, 0, reopened.stderr);
  assert.equal(reopened.stderr, '');
  assert.match(reopened.stdout, /Open assignments awaiting a delivery deadline decision: 1\./u);
  assert.doesNotMatch(reopened.stdout, /#24|كشف الحضور/u);
  await run({ ...options, filename: restored });
  assert.equal(sends.filter(message => /الموعد:.*بتوقيت القدس/u.test(message.text)).length, 1);
  assert.deepEqual(readBlocked(), { ...blocked, draft: null });
  assert.deepEqual(readFileSync(original), originalBytes, 'exercise only the restored copy');
});

test('restoring a confirmed deadline removal never reuses the archived date or its reminder', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-cleared-deadline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = join(dir, 'original.sqlite'), restored = join(dir, 'restored.sqlite');
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const cards = new Map(), sends = [];
  let wall = Date.parse('2026-01-15T10:00:00Z');
  const date = wall / 1000;
  const options = {
    config: { chatId: 7, coordinatorId: 7 }, trainers: [{ id: 'demo', name: 'مدرب تجريبي', telegram_id: '22' }],
    clock: () => wall,
    api: {
      async card(id, body) { id ??= 101 + cards.size; cards.set(id, body); return id; },
      async answer() {},
      async send(text, replyTo) { sends.push({ text, replyTo }); },
      upload: Object.assign(async () => {}, { resolveDestination: async () => ({ driveId: 'synthetic-drive', folderId: 'synthetic-folder' }) }),
    },
  };
  const forward = (message_id, text) => ({ message: {
    chat, from, message_id, date, text, forward_origin: { type: 'user', sender_user: { id: 22 }, date },
  } });
  const cleared = forward(21, 'أرسل كشف الحضور، موعد التسليم اليوم الساعة ١٤:٠٠');
  const control = forward(22, 'أرسل تقرير التدريب، موعد التسليم اليوم الساعة ١٤:٠٠');
  const saved = '2026-01-15T12:00:00.000Z';
  await run({ ...options, filename: original, update: cleared });
  await run({ ...options, filename: original, update: control });
  assert.match(cards.get(101).text, /^الموعد: 2026-01-15 14:00$/mu);
  assert.match(cards.get(102).text, /^الموعد: 2026-01-15 14:00$/mu);
  const press = (label, id) => {
    const button = cards.get(101).reply_markup.inline_keyboard.flat().find(entry => entry.text === label);
    assert.ok(button, label);
    return run({ ...options, filename: original, update: { callback_query: {
      id, data: button.callback_data, from, message: { message_id: 101, chat },
    } } });
  };
  const state = filename => {
    const db = openDb(filename);
    try {
      return db.prepare('SELECT id,status,due_at,due_cleared,last_reminder_for FROM tasks ORDER BY id')
        .all().map(row => ({ ...row }));
    } finally { db.close(); }
  };
  await press('إزالة الموعد', 'synthetic-preview-removal');
  assert.equal(state(original)[0].due_at, saved);
  await press('تأكيد إزالة الموعد', 'synthetic-confirm-removal');
  const clearedTask = { id: 21, status: 'waiting', due_at: null, due_cleared: 1, last_reminder_for: null };
  const intactTask = { id: 22, status: 'waiting', due_at: saved, due_cleared: 0, last_reminder_for: null };
  assert.deepEqual(state(original), [clearedTask, intactTask]);
  const originalBytes = readFileSync(original);
  copyFileSync(original, restored);
  const strict = spawnSync(process.execPath,
    [resolve(__dirname, '../scripts/check-backup.js'), '--fail-on-warning', restored],
    { cwd: dir, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
  assert.equal(strict.status, 0, strict.stderr);
  assert.equal(strict.stderr, '');
  assert.match(strict.stdout, /passed its local integrity check/u);
  assert.deepEqual(readFileSync(restored), originalBytes);

  await run({ ...options, filename: restored, update: cleared });
  await run({ ...options, filename: restored, update: { message: { chat, from, message_id: 23, date, text: '/task 21' } } });
  assert.match(cards.get(101).text, /^الموعد: غير محدد$/mu);
  assert.deepEqual(state(restored), [clearedTask, intactTask]);

  const beforeChecks = sends.length;
  wall = Date.parse(saved);
  await run({ ...options, filename: restored });
  await run({ ...options, filename: restored });
  const reminders = sends.slice(beforeChecks);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].replyTo, 102);
  assert.match(reminders[0].text, /الموعد: 2026-01-15 14:00 بتوقيت القدس/u);
  assert.deepEqual(state(restored), [clearedTask, { ...intactTask, last_reminder_for: saved }]);
  assert.deepEqual(readFileSync(original), originalBytes, 'restore and replay must not edit the source backup');
});

test('a restored needs-deadline report with an unconfirmed page waits for a new request', async t => {
  const { telegramApi } = require('../nodes/TrainerTracking.node');
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-uncertain-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = join(dir, 'private-report-source.sqlite'), restored = join(dir, 'private-report-restored.sqlite');
  const now = new Date('2026-01-15T10:00:00Z');
  const seed = openDb(original);
  try {
    seed.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','مدرب تجريبي أول','أحمد'),('b','مدرب تجريبي آخر','سارة')");
    const task = seed.prepare("INSERT INTO tasks(id,trainer_id,title,status) VALUES (?,?,?,'waiting')");
    const archive = seed.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
      VALUES (?,?,'نص طلب تجريبي خاص','2026-01-15T10:00:00Z',?,'request','recorded',?)`);
    for (let id = 1; id <= 12; id++) {
      const trainer = id === 12 ? 'b' : 'a';
      task.run(id, trainer, 'عنوان تكليف تجريبي خاص ' + 'فقرة '.repeat(330));
      archive.run(id, 'fixture:uncertain-restore:' + id, trainer, id);
    }
  } finally { seed.close(); }
  const attempts = [];
  const api = { ...telegramApi({ helpers: { async httpRequest({ url, body }) {
    assert.match(url, /\/sendMessage$/u);
    assert.equal(body.chat_id, '7');
    attempts.push(body);
    if (attempts.length === 2) return { statusCode: 502, body: null };
    return { statusCode: 200, body: { ok: true, result: { message_id: 800 + attempts.length, chat: { id: 7 } } } };
  } } }, { accessToken: 'synthetic' }, '7'), async upload() { assert.fail('report recovery must not upload'); } };
  const message = message_id => ({
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 },
    date: now.getTime() / 1000, text: '/pending يحتاج موعد id a',
  });
  const command = (filename, message_id) => run({
    filename, config: { chatId: 7, coordinatorId: 7 }, trainers: [], now, api,
    update: { message: message(message_id) },
  });
  const marker = filename => {
    const db = openDb(filename);
    try {
      return JSON.parse(db.prepare("SELECT value FROM settings WHERE key='pending_report:7:40'").get().value);
    } finally { db.close(); }
  };
  await assert.rejects(command(original, 40), /HTTP 502/u);
  const pending = marker(original);
  assert.ok(pending.total > 2);
  assert.deepEqual(pending, { unconfirmed: true, confirmed: 1, total: pending.total });
  assert.equal(attempts.length, 2);
  const bytes = readFileSync(original);
  copyFileSync(original, restored);
  const strict = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), '--fail-on-warning', restored],
    { cwd: dir, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
  assert.equal(strict.status, 2, strict.stderr);
  assert.match(strict.stdout, /passed its local integrity check/u);
  assert.match(strict.stderr, /Saved private report records with an unconfirmed page: 1/u);
  assert.match(strict.stderr, /send a new \/pending command/u);
  assert.doesNotMatch(strict.stdout + strict.stderr, /private-report|عنوان تكليف|نص طلب|مدرب تجريبي|uncertain-restore|pending_report:/u);
  assert.deepEqual(readFileSync(restored), bytes, 'the validation must not edit the restored copy');

  await command(restored, 40);
  await command(restored, 40);
  assert.equal(attempts.length, 2, 'no uncertain page or later page is sent for the original request');
  assert.deepEqual(marker(restored), pending);

  const restoredDb = openDb(restored);
  try { restoredDb.exec('UPDATE tasks SET due_cleared=1 WHERE id=5'); }
  finally { restoredDb.close(); }
  await command(restored, 41);
  await command(restored, 41);
  const current = attempts.slice(2);
  assert.ok(current.length > 2);
  assert.ok(current.every(body => body.reply_parameters.message_id === 41));
  assert.deepEqual(current.flatMap(body => [...body.text.matchAll(/\/task (\d+)$/gmu)].map(match => Number(match[1]))),
    [1, 2, 3, 4, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(marker(restored), pending);
  assert.deepEqual(readFileSync(original), bytes);
});

test('restored text-free paginated command receipt suppresses replay but allows a fresh report', async t => {
  const { sendCommandReply } = require('../src/command-reply');
  const { syncReplyPages } = require('../src/sync-report');
  const { ProviderRequestError } = require('../src/provider-errors');
  const dir = mkdtempSync(join(tmpdir(), 'trainer-command-report-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.sqlite'), restored = join(dir, 'restored.sqlite');
  const pages = syncReplyPages('private synthetic report\n' + 'أ'.repeat(2090) + '\n' + 'ب'.repeat(2090));
  assert.equal(pages.length, 2);
  let db = openDb(source);
  const key = 'sync_report:777777:888801';
  try {
    let sent = 0;
    await assert.rejects(sendCommandReply(db, key, async () => {
      if (++sent === 2) throw new ProviderRequestError('Telegram sendMessage', 403);
    }, () => pages));
    assert.equal(sent, 2);
    assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(key).value, 'unconfirmed');
  } finally { db.close(); }
  const bytes = readFileSync(source);
  const checked = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), '--fail-on-warning', source],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(checked.status, 2, checked.stderr);
  assert.match(checked.stderr, /Saved read-only command replies with unconfirmed delivery: 1\./u);
  assert.doesNotMatch(checked.stdout + checked.stderr, /private synthetic|777777|888801/u);
  copyFileSync(source, restored);
  db = openDb(restored);
  try {
    await sendCommandReply(db, key, async () => assert.fail('old request must not repeat'), () => assert.fail('old report must not rebuild'));
    const fresh = [];
    await sendCommandReply(db, 'sync_report:777777:888802', async page => fresh.push(page), () => pages);
    assert.deepEqual(fresh, pages);
    assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get('sync_report:777777:888802').value, '1');
    assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(key).value, 'unconfirmed');
  } finally { db.close(); }
  assert.deepEqual(readFileSync(source), bytes);
});

for (const kind of ['planweek', 'kpihold']) test(
  `restore warns about an unconfirmed /${kind} response without replaying the saved decision`, async t => {
  const { loadTrainers } = require('../src/db');
  const { ProviderRequestError } = require('../src/provider-errors');
  const { planWeekDecisionKey } = require('../src/plan-week-receipt');
  const { kpiHoldKey } = require('../src/kpi-hold-receipt');
  const plan = kind === 'planweek';
  const dir = mkdtempSync(join(tmpdir(), 'trainer-decision-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.sqlite'), restored = join(dir, 'restored.sqlite');
  const trainer = { id: 'a', name: 'private fixture trainer', google_sheets: { '2026-01': 'private-fixture-workbook' } };
  const decisionKey = plan ? planWeekDecisionKey(42) : kpiHoldKey(42);
  const prefix = plan ? 'plan_week_command' : 'kpi_hold_command';
  const coordinator = 777777, previewId = 888801, confirmId = 888802;
  const db = openDb(source);
  try {
    loadTrainers(db, [trainer]);
    if (plan) {
      db.exec("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES (42,'fixture:plan','أرسل التقرير من الأسبوع ٢ إلى الأسبوع ٣','2026-01-14T10:00:00Z','a','request','recorded',42)");
      db.exec("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (42,'a','private fixture title','2026-01-15T15:00:00Z')");
    } else {
      db.exec("INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review) VALUES (42,'fixture:kpi','تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-٠١: ٨٠٪','invalid','invalid','a','note','recorded')");
    }
  } finally { db.close(); }
  const call = (filename, message_id, text, send) => run({
    filename, trainers: [trainer], config: { chatId: coordinator, coordinatorId: coordinator },
    now: new Date('2026-01-15T12:00:00Z'),
    api: { send, async upload() { assert.fail('no upload'); },
      get sheets() { assert.fail('no Sheets request'); } },
    update: { message: { message_id, text, chat: { id: coordinator, type: 'private' }, from: { id: coordinator } } },
  });
  const preview = plan ? '/planweek 42 2' : '/kpihold 42 hold';
  let confirmation;
  await call(source, previewId, preview, async text => {
    confirmation = text.match(new RegExp(preview + ' [a-f0-9]{16}', 'u'))?.[0];
  });
  assert.ok(confirmation);
  await assert.rejects(call(source, confirmId, confirmation, async () => {
    throw new ProviderRequestError('Telegram sendMessage', 403);
  }), /403/u);
  const read = file => {
    const check = openDb(file);
    try {
      const get = key => check.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
      return { decision: get(decisionKey), receipt: get(prefix + ':' + coordinator + ':' + confirmId) };
    } finally { check.close(); }
  };
  const saved = read(source), bytes = readFileSync(source);
  assert.equal(saved.receipt, 'unconfirmed');
  assert.equal(JSON.parse(saved.decision)[plan ? 'week' : 'held'], plan ? 2 : true);
  copyFileSync(source, restored);
  const checked = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), '--fail-on-warning', restored],
    { cwd: dir, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
  assert.equal(checked.status, 2, checked.stderr);
  assert.match(checked.stderr, /Saved plan or KPI decision command replies with unconfirmed delivery: 1\./u);
  assert.match(checked.stderr, /Do not replay an old confirmation/u);
  assert.doesNotMatch(checked.stderr, /Saved read-only command replies with unconfirmed delivery/u);
  assert.doesNotMatch(checked.stdout + checked.stderr, /private fixture|private-fixture|777777|88880|[a-f0-9]{16}/u);
  assert.deepEqual(readFileSync(restored), bytes);
  await call(restored, confirmId, confirmation, async () => assert.fail('old confirmation must not replay'));
  const replies = [];
  await call(restored, 888803, plan ? '/planpreview 42' : '/kpiholds 2026-01 id a', async text => replies.push(text));
  assert.equal(replies.length, 1);
  if (plan) {
    assert.match(replies[0], /الأسبوع 2/u);
    assert.match(replies[0], /اختيار محفوظ للربط الحالي/u);
  } else {
    assert.match(replies[0], /استثناءات تقييم فعّالة/u);
    assert.match(replies[0], /\/kpicard 42/u);
  }
  assert.deepEqual(read(restored), saved);
  assert.deepEqual(readFileSync(source), bytes);
});
