'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const ExcelJS = require('exceljs');
const { openDb, markDirty } = require('../src/db');
const { startDue, enterDueDate, parseDue } = require('../src/dates');
const { run } = require('../src/runtime');
const { recordScheduledCheck, recordScheduledResult } = require('../src/schedule-status');
const { telegramApi } = require('../nodes/TrainerTracking.node');

test('an unreadable Telegram wait holds scheduled reminders without blocking OneDrive or /sync', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-unreadable-telegram-wait-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  let wall = Date.parse('2026-01-15T12:00:00Z');
  const trainer = { id: 'a', name: 'مدرّب تجريبي' };
  const bad = 'synthetic unreadable wait';
  const key = 'scheduled_telegram_throttle';
  const readState = () => {
    const db = openDb(filename);
    try {
      return [db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value,
        db.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for];
    } finally { db.close(); }
  };
  const db = openDb(filename);
  try {
    db.prepare('INSERT INTO trainers(id,name) VALUES (?,?)').run(trainer.id, trainer.name);
    db.exec("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تقرير تجريبي','2026-01-15T11:00:00Z')");
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(key, bad);
    markDirty(db);
  } finally { db.close(); }
  const sent = [], uploads = [];
  const options = { filename, clock: () => wall, trainers: [trainer], config: { chatId: 7, coordinatorId: 7 },
    api: { async send(text) { sent.push(text); }, async upload(name) { uploads.push(name); } } };
  const tick = () => run({ ...options, scheduledAt: new Date(wall) });
  await tick();
  assert.deepEqual(sent, [], 'a damaged wait must not be treated as an expired wait');
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  assert.deepEqual(readState(), [bad, null]);
  await run({ ...options, update: { message: { message_id: 81, text: '/sync',
    from: { id: 7 }, chat: { id: 7, type: 'private' } } } });
  assert.match(sent[0], /تعذّر قراءة مهلة إعادة الإرسال المحفوظة في Telegram؛ أُوقف الإرسال التلقائي/u);
  assert.doesNotMatch(sent[0], /synthetic unreadable wait/u);
  assert.deepEqual(readState(), [bad, null], 'the report does not repair the stored wait');

  const repair = openDb(filename);
  try {
    repair.prepare('UPDATE settings SET value=? WHERE key=?')
      .run(JSON.stringify({ until: wall + 60_000, attempts: 1 }), key);
  } finally { repair.close(); }
  await tick();
  assert.equal(sent.length, 1);
  wall += 60_000;
  await tick();
  await tick();
  assert.equal(sent.length, 2);
  assert.match(sent[1], /فات موعد تكليف[^\n]+#1/u);
  assert.equal(uploads.length, 2);
  assert.deepEqual(readState(), [undefined, '2026-01-15T11:00:00Z']);
});

test('an unusable Telegram message ID leaves archives and queued exports alone', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-invalid-message-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  const options = { filename, trainers: [], config: { chatId: 7, coordinatorId: 7 },
    api: {
      async card() { assert.fail('invalid message must not create a card'); },
      async send() { assert.fail('invalid message must not receive a reply'); },
      async upload() { assert.fail('invalid message must not trigger an upload'); },
    },
  };
  const envelope = { message_id: 0, chat: { id: 7, type: 'private' }, from: { id: 7 } };
  await run({ ...options, update: { message: { ...envelope, text: '/sync' } } });
  await run({ ...options, update: { message: { ...envelope, text: 'يرجى إرسال التقرير', date: 1768471200,
    forward_origin: { type: 'hidden_user' } } } });
  const saved = openDb(filename);
  try {
    assert.equal(saved.prepare('SELECT count(*) AS count FROM messages').get().count, 0);
    assert.equal(saved.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { saved.close(); }
});

test('reminders stay queued until Telegram confirms a usable message ID in the intended chat', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-reminder-receipt-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainers = [{ id: 'a', name: 'أحمد' }];
  const now = new Date('2025-01-06T10:00:00Z');
  const deadline = '2025-01-06T09:00:00Z';
  const db = openDb(filename);
  try {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد')");
    db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تقرير الحضور',?)").run(deadline);
    markDirty(db);
  } finally { db.close(); }
  const attempts = [], uploads = [];
  const telegram = telegramApi({ helpers: { async httpRequest({ body }) {
    attempts.push(body.text);
    return { statusCode: 200, body: { ok: true, result: {
      message_id: attempts.length === 1 ? 0 : 101, chat: { id: attempts.length === 2 ? 8 : 7 },
    } } };
  } } }, { accessToken: 'synthetic' }, '7');
  const options = { filename, trainers, config: { chatId: 7, coordinatorId: 7 }, now, clock: () => now.getTime(),
    api: { ...telegram, async upload(name) { uploads.push(name); } } };
  const marked = () => {
    const staged = openDb(filename);
    try { return staged.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for; }
    finally { staged.close(); }
  };
  await assert.rejects(run(options), error => error.errors?.some(failure => /missing or invalid message ID/u.test(failure.message)));
  assert.equal(marked(), null);
  assert.equal(uploads.length, 2, 'an invalid Telegram receipt must not block OneDrive');
  await assert.rejects(run(options), error => error.errors?.some(failure => /missing or mismatched chat confirmation/u.test(failure.message)));
  assert.equal(marked(), null, 'a receipt for a different chat does not clear the reminder');
  await run(options);
  await run(options);
  assert.equal(attempts.length, 3);
  assert.ok(attempts.every(text => /تقرير الحضور/u.test(text)));
  assert.equal(marked(), deadline);
  assert.equal(uploads.length, 2);
});

test('n8n serializes a pending reminder, coordinator confirmation and the next check', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-reminder-order-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const cards = new Map(), reminders = [];
  const now = new Date('2026-01-15T10:00:00Z');
  let began, release;
  const beganSending = new Promise(resolve => { began = resolve; });
  const allowReceipt = new Promise(resolve => { release = resolve; });
  const options = { filename, config: { chatId: 7, coordinatorId: 7 }, now, clock: () => now.getTime(),
    trainers: [{ id: 'a', name: 'أحمد', telegram_id: '22' }],
    api: {
      async card(id, body) { id ??= cards.size + 101; cards.set(id, body); return id; },
      async answer() {},
      async send(text, replyTo) {
        reminders.push({ text, replyTo });
        began();
        await allowReceipt;
      },
      async upload() {},
    },
  };
  const deliver = update => run({ ...options, update });
  const date = now.getTime() / 1000;
  const forward = (id, text) => deliver({ message: {
    message_id: id, chat, from, text, date,
    forward_origin: { type: 'user', sender_user: { id: 22 }, date },
  } });
  const state = () => {
    const db = openDb(filename);
    try {
      return {
        ...db.prepare('SELECT status,last_reminder_for,last_reply_id FROM tasks WHERE id=1').get(),
        inFlight: db.prepare('SELECT deadline FROM reminder_unconfirmed WHERE task_id=1').get()?.deadline ?? null,
      };
    } finally { db.close(); }
  };
  const deadline = '2026-01-15T09:00:00.000Z';
  await forward(1, 'أرسل تقرير الحضور يوم ٢٠٢٦-٠١-١٥ الساعة ١١:٠٠ صباحًا');
  await forward(2, 'تم الإرسال');
  const button = cards.get(102).reply_markup.inline_keyboard.flat().find(b => b.text.includes('تأكيد الربط'));
  assert.ok(button);
  const confirmation = { callback_query: { id: 'confirm', data: button.callback_data, from,
    message: { message_id: 102, chat } } };

  const first = run(options);
  let queued;
  try {
    await Promise.race([beganSending, first.then(() => assert.fail('scheduled check did not reach the held send'))]);
    queued = Promise.allSettled([first, deliver(confirmation), run(options)]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(state(), { status: 'waiting', last_reminder_for: null, last_reply_id: null, inFlight: deadline });
    assert.equal(reminders.length, 1, 'a second check must not send while the first is still in flight');
  } finally {
    release();
    if (queued) await queued;
    else await first.catch(() => {});
  }
  for (const result of await queued) assert.equal(result.status, 'fulfilled', String(result.reason ?? ''));
  assert.deepEqual(state(), { status: 'done', last_reminder_for: deadline, last_reply_id: 2, inFlight: null });
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].replyTo, 101);
  assert.match(reminders[0].text, /الموعد: 2026-01-15 11:00 بتوقيت القدس/u);
});

test('a mismatched Telegram edit receipt keeps the same card queued without re-exporting', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-edit-receipt-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainers = [{ id: 'a', name: 'أحمد' }];
  const now = new Date('2025-01-06T10:00:00Z');
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
      INSERT INTO messages(id,message_key,received_at,original_text,type,trainer_id,card_id,pending_view,revision)
      VALUES (7,'7:7','2025-01-06T08:00:00Z','ملاحظة تجريبية','note','a',101,'{}',2);`);
    markDirty(db);
  } finally { db.close(); }
  const attempts = [], uploads = [];
  const telegram = telegramApi({ helpers: { async httpRequest({ url, body }) {
    attempts.push({ method: url.split('/').at(-1), body });
    return { statusCode: 200, body: { ok: true, result: {
      message_id: attempts.length === 1 ? 202 : 101, chat: { id: 7 },
    } } };
  } } }, { accessToken: 'synthetic' }, '7');
  const options = { filename, trainers, config: { chatId: 7, coordinatorId: 7 }, now, clock: () => now.getTime(),
    api: { ...telegram, async upload(name) { uploads.push(name); } } };
  const card = () => {
    const staged = openDb(filename);
    try { return { ...staged.prepare('SELECT card_id,pending_view,revision FROM messages WHERE id=7').get() }; }
    finally { staged.close(); }
  };
  await assert.rejects(run(options), /Telegram editMessageText: missing or mismatched card confirmation/u);
  assert.deepEqual(card(), { card_id: 101, pending_view: '{}', revision: 2 });
  assert.equal(uploads.length, 2, 'a bad Telegram receipt does not block OneDrive');
  await run(options);
  await run(options);
  assert.deepEqual(attempts.map(x => [x.method, x.body.message_id]), [['editMessageText', 101], ['editMessageText', 101]]);
  assert.deepEqual(card(), { card_id: 101, pending_view: null, revision: 2 });
  assert.equal(uploads.length, 2);
});

for (const failure of ['missing replacement receipt', 'replacement rate limit']) {
  test(`n8n retires the confirmed missing card before sending a replacement: ${failure}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'trainer-replacement-card-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const filename = join(dir, 'tracker.sqlite');
    const db = openDb(filename);
    try {
      db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
        INSERT INTO messages(id,message_key,received_at,original_text,type,trainer_id,card_id,pending_view,revision)
        VALUES (7,'7:7','2025-01-06T08:00:00Z','Synthetic card','note','a',101,'{}',2);`);
    } finally { db.close(); }
    const snapshot = () => {
      const current = openDb(filename);
      try { return { ...current.prepare('SELECT card_id,card_creation_unconfirmed,pending_view,revision FROM messages WHERE id=7').get() }; }
      finally { current.close(); }
    };
    const attempts = [];
    let stateAtReplacement;
    let wall = Date.parse('2025-01-06T10:00:00Z');
    const api = telegramApi({ helpers: { async httpRequest({ url, body }) {
      attempts.push([url.split('/').at(-1), body.message_id]);
      if (attempts.length === 1) return { statusCode: 400, body: { ok: false, description: 'Bad Request: message to edit not found' } };
      if (attempts.length === 2) {
        stateAtReplacement = snapshot();
        return failure === 'replacement rate limit'
          ? { statusCode: 429, body: { ok: false, parameters: { retry_after: 90 } } }
          : { statusCode: 200, body: { ok: true, result: { chat: { id: 7 } } } };
      }
      return { statusCode: 200, body: { ok: true, result: { message_id: 201, chat: { id: 7 } } } };
    } } }, { accessToken: 'fixture' }, '7');
    const options = { filename, trainers: [{ id: 'a', name: 'أحمد' }],
      config: { chatId: 7, coordinatorId: 7 }, clock: () => wall, api };
    await assert.rejects(run(options), failure === 'replacement rate limit' ? /HTTP 429/u : /missing or invalid message ID/u);
    assert.deepEqual(stateAtReplacement, { card_id: null, card_creation_unconfirmed: 1, pending_view: '{}', revision: 2 });
    assert.deepEqual(snapshot(), { ...stateAtReplacement, card_creation_unconfirmed: failure === 'replacement rate limit' ? 0 : 1 });
    wall += 90_000;
    await run(options);
    await run(options);
    assert.deepEqual(attempts, [['editMessageText', 101], ['sendMessage', undefined], ['sendMessage', undefined]]);
    assert.deepEqual(snapshot(), { card_id: 201, card_creation_unconfirmed: 0, pending_view: null, revision: 2 });
  });
}

test('Telegram throttling defers scheduled reminders and cards without delaying OneDrive', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-telegram-throttle-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const now = new Date('2026-01-15T15:00:00.000Z');
  let wall = now.getTime();
  const calls = [], uploads = [];
  let limited = true;
  const telegram = telegramApi({ helpers: { async httpRequest({ url, body }) {
    calls.push({ method: url.split('/').at(-1), text: body.text });
    if (limited && body.text.startsWith('فات موعد')) {
      limited = false;
      return { statusCode: 429, body: { ok: false, parameters: { retry_after: 90 }, description: 'synthetic private response' } };
    }
    return { statusCode: 200, body: { ok: true, result: { message_id: 100 + calls.length, chat: { id: 7 } } } };
  } } }, { accessToken: 'fixture' }, '7');
  const trainers = [{ id: 'a', name: 'أحمد' }];
  const options = {
    filename, now, clock: () => wall, trainers, config: { chatId: 7, coordinatorId: 7 },
    api: { ...telegram, async upload(name) { uploads.push(name); } },
  };
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (1,'a','التكليف الأول','2026-01-15T13:00:00.000Z'),(2,'a','التكليف الثاني','2026-01-15T14:00:00.000Z');
      INSERT INTO messages(id,message_key,received_at,original_text,type,trainer_id,pending_view)
      VALUES(7,'7:7','2026-01-15T12:00:00.000Z','بطاقة معلّقة','note','a','{}');`);
  } finally { db.close(); }

  await assert.rejects(run(options), error => /تعذّر إرسال بعض التذكيرات/u.test(error.message) &&
    error.errors.some(cause => cause.message === 'Telegram sendMessage: HTTP 429' && !cause.cause));
  assert.equal(calls.length, 2, 'the second reminder and pending card should not be sent yet');
  assert.match(calls[0].text, /^ملخص/u);
  assert.match(calls[1].text, /التكليف الأول/u);
  const queued = openDb(filename);
  try { markDirty(queued); } finally { queued.close(); }
  wall += 89_999;
  await run(options);
  assert.equal(calls.length, 2);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  wall++;
  await run(options);
  await run(options);
  assert.equal(calls.length, 5);
  assert.match(calls[2].text, /التكليف الأول/u);
  assert.match(calls[3].text, /التكليف الثاني/u);
  assert.match(calls[4].text, /بطاقة معلّقة/u);
});

for (const telegramFirst of [true, false]) test(
  `restored Telegram and OneDrive waits resume independently (${telegramFirst ? 'Telegram' : 'OneDrive'} first)`, async t => {
  const { spawnSync } = require('node:child_process');
  const { copyFileSync, readFileSync } = require('node:fs');
  const { resolve } = require('node:path');
  const { ProviderRequestError } = require('../src/provider-errors');
  const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-dual-provider-waits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.sqlite'), restored = join(dir, 'restored.sqlite');
  const trainer = { id: 'a', name: 'مدرّب تجريبي' };
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const initial = Date.parse('2026-01-15T11:00:00.000Z'), due = '2026-01-15T10:59:00.000Z';
  const telegramDelay = telegramFirst ? 90 : 150, driveDelay = telegramFirst ? 150 : 90;
  const telegramAt = initial + telegramDelay * 1000, driveAt = initial + driveDelay * 1000;
  let wall = initial, telegramLimited = true, driveLimited = true;
  const reminders = [], reports = [], uploads = [];
  const execute = (filename, update) => run({
    filename, update, trainers: [trainer], clock: () => wall, config: { chatId: 7, coordinatorId: 7 },
    api: {
      async send(text, replyTo) {
        if (!/^(?:فات|حان) موعد تكليف/u.test(text)) return void reports.push(text);
        reminders.push({ wall, replyTo, text });
        if (telegramLimited) throw new ProviderRequestError('Synthetic Telegram rate limit', 429, telegramDelay);
      },
      async upload(name) {
        uploads.push({ name, wall });
        if (driveLimited && name === tracking) throw new ProviderRequestError('Synthetic OneDrive rate limit', 429, driveDelay);
      },
    },
  });
  const read = (filename, inspect) => {
    const db = openDb(filename);
    try { return inspect(db); } finally { db.close(); }
  };
  read(source, db => {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','مدرّب تجريبي');
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تكليف تجريبي','${due}');
      INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at,card_id)
        VALUES (1,'fixture:dual-wait','a','request','recorded',1,'أرسل تقرير الحضور','2026-01-15T10:00:00Z',101)`);
    markDirty(db);
  });
  const state = filename => read(filename, db => {
    const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    return {
      telegram: JSON.parse(get('scheduled_telegram_throttle') ?? 'null')?.until,
      drive: JSON.parse(get('export_throttle') ?? 'null')?.until,
      archive: get('export_archive_snapshot'),
      exported: get('export_last_success'),
      reminder: db.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for,
    };
  });
  const report = async message_id => {
    await execute(restored, { message: { message_id, text: '/sync', chat: { id: 7, type: 'private' }, from: { id: 7 } } });
    assert.doesNotMatch(reports.at(-1), /Synthetic (?:Telegram|OneDrive)|أرسل تقرير الحضور/u);
    return reports.at(-1);
  };

  await assert.rejects(execute(source), error => /تعذّر إرسال بعض التذكيرات/u.test(error.message)
    && error.errors.some(cause => /Synthetic Telegram rate limit: HTTP 429/u.test(cause.message)));
  assert.deepEqual(reminders.map(item => [item.wall, item.replyTo]), [[initial, 101]]);
  assert.deepEqual(uploads, [{ name: archive, wall: initial }, { name: tracking, wall: initial }]);
  const paused = state(source);
  assert.equal(paused.telegram, telegramAt);
  assert.equal(paused.drive, driveAt);
  assert.ok(paused.archive);
  assert.equal(paused.exported, undefined);
  assert.equal(paused.reminder, null);
  const bytes = readFileSync(source);
  const check = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), source],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /passed its local integrity check/u);
  assert.doesNotMatch(check.stdout + check.stderr, /fixture:dual-wait|أرسل تقرير الحضور/u);
  copyFileSync(source, restored);
  assert.deepEqual(state(restored), paused);

  telegramLimited = false;
  driveLimited = false;
  const telegramWait = telegramFirst ? '13:02' : '13:03', driveWait = telegramFirst ? '13:03' : '13:02';
  const matches = (text, index) => {
    const didRemind = index >= telegramAt, didUpload = index >= driveAt;
    if (didRemind) assert.doesNotMatch(text, /الإرسال التلقائي مؤجّل/u);
    else assert.ok(text.includes(`الإرسال التلقائي مؤجّل حتى نحو 2026-01-15 ${telegramWait}`));
    if (didUpload) {
      assert.match(text, /آخر رفع مؤكّد للملفّين/u);
      assert.doesNotMatch(text, /الرفع مؤجّل|ملف المتابعة بانتظار الرفع/u);
    } else {
      assert.ok(text.includes(`الرفع مؤجّل حتى نحو 2026-01-15 ${driveWait}`));
      assert.match(text, /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
    }
  };
  const expectQueues = () => {
    const didRemind = wall >= telegramAt, didUpload = wall >= driveAt;
    assert.deepEqual(reminders.map(item => [item.wall, item.replyTo]),
      didRemind ? [[initial, 101], [telegramAt, 101]] : [[initial, 101]]);
    const pending = [{ name: archive, wall: initial }, { name: tracking, wall: initial }];
    assert.deepEqual(uploads, didUpload ? [...pending, { name: tracking, wall: driveAt }] : pending);
    const current = state(restored);
    assert.equal(current.telegram, didRemind ? undefined : telegramAt);
    assert.equal(current.reminder, didRemind ? due : null);
    assert.equal(current.drive, didUpload ? undefined : driveAt);
    assert.equal(current.exported, didUpload ? new Date(driveAt).toISOString() : undefined);
  };

  wall = initial + 89_999;
  const waiting = await report(90);
  matches(waiting, wall);
  assert.match(waiting, /الخدمات التي تعثّرت في هذا الفحص: Telegram، OneDrive/u);
  expectQueues();
  for (const offset of [89_999, 90_000, 149_999, 150_000]) {
    wall = initial + offset;
    await execute(restored);
    expectQueues();
    if (offset === 90_000) {
      matches(await report(91), wall);
      expectQueues();
    }
  }
  await execute(restored);
  matches(await report(92), wall);
  expectQueues();
  assert.deepEqual(readFileSync(source), bytes);
});

test('both repeated Jerusalem times stay distinct on reopened cards and reminders', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-repeated-hour-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const draft = parseDue('اليوم الساعة ١:٣٠ صباحًا', '2025-10-26T09:30:00Z').draft;
  const instants = ['2025-10-25T22:30:00.000Z', '2025-10-25T23:30:00.000Z'];
  const labels = ['2025-10-26 01:30 (الأولى)', '2025-10-26 01:30 (الثانية)'];
  const db = openDb(filename);
  try {
    db.exec("INSERT INTO trainers(id,name) VALUES('a','مدرّب تجريبي')");
    for (const id of [1, 2]) {
      db.prepare("INSERT INTO tasks(id,trainer_id,title,due_draft) VALUES(?,'a',?,?)")
        .run(id, `تقرير تجريبي ${id}`, JSON.stringify(draft));
      db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id,revision)
        VALUES(?,?,?,'2025-10-25T09:00:00Z','a','request','recorded',?,?,3)`)
        .run(id, `7:${id}`, `أرسل التقرير ${id}`, id, 100 + id);
    }
  } finally { db.close(); }
  const opened = new Map(), sent = [];
  const from = { id: 7 }, chat = { id: 7, type: 'private' };
  const choices = ['dst0', 'dst1'];
  let wall = Date.parse('2025-10-25T21:00:00Z');
  const options = { filename, clock: () => wall, config: { chatId: 7, coordinatorId: 7 },
    trainers: [{ id: 'a', name: 'مدرّب تجريبي' }], api: {
      async answer() {}, async upload() {},
      async card(id, card) { opened.set(id, card.text); return id; },
      async send(text, replyTo) { sent.push({ text, replyTo }); },
    },
  };
  for (const [index, value] of choices.entries()) {
    const id = index + 1, cardId = 100 + id;
    await run({ ...options, update: { callback_query: { id: `choice-${id}`, data: `${id}:3:due:${value}`, from,
      message: { message_id: cardId, chat },
    } } });
  }
  const persisted = openDb(filename);
  try {
    assert.deepEqual(persisted.prepare('SELECT due_at FROM tasks ORDER BY id').all().map(row => row.due_at), instants);
    persisted.prepare('UPDATE tasks SET due_at=? WHERE id=2').run('2025-10-26T01:30:00+02:00');
  } finally { persisted.close(); }
  opened.clear();
  for (const id of [1, 2]) {
    await run({ ...options, update: { message: { message_id: id + 10, text: `/task ${id}`, from, chat } } });
    assert.equal(opened.get(100 + id).split('\n').find(line => line.startsWith('الموعد: ')), `الموعد: ${labels[id - 1]}`);
  }
  sent.length = 0;
  for (const [index, instant] of instants.entries()) {
    wall = Date.parse(instant) - 1;
    await run(options);
    assert.equal(sent.length, index);
    wall++;
    await run(options);
    await run(options);
    assert.equal(sent.length, index + 1);
    assert.equal(sent[index].replyTo, 101 + index);
    assert.ok(sent[index].text.includes(`الموعد: ${labels[index]} بتوقيت القدس`));
  }
});

test('a written deadline held during a directory failure stays unapplied after restart and repair', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-held-written-deadline-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const due = '2026-01-16T13:00:00.000Z';
  const draft = JSON.stringify(enterDueDate(startDue(due).draft, '2026-01-16').draft);
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','مدرب تجريبي');
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id,revision)
      VALUES(1,'7:1','أرسل التقرير','2026-01-15T09:00:00Z','a','request','recorded',1,101,3);`);
    db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,due_draft) VALUES(1,'a','تقرير تجريبي',?,?)").run(due, draft);
  } finally { db.close(); }
  const saved = () => {
    const state = openDb(filename);
    try { return { ...state.prepare('SELECT t.due_at,t.due_draft,m.revision,m.pending_view FROM tasks t JOIN messages m ON m.id=t.id WHERE t.id=1').get() }; }
    finally { state.close(); }
  };
  const before = saved(), notices = [], edits = [], uploads = [];
  const config = { chatId: 7, coordinatorId: 7 };
  const api = telegramApi({ helpers: { async httpRequest({ url, body }) {
    if (url.endsWith('/sendMessage')) {
      notices.push(body);
      return { statusCode: 503, body: { ok: false } };
    }
    if (url.endsWith('/answerCallbackQuery')) return { statusCode: 200, body: { ok: true, result: true } };
    assert.ok(url.endsWith('/editMessageText'));
    edits.push(body);
    return { statusCode: 200, body: { ok: true, result: { message_id: 101, chat: { id: 7 } } } };
  } } }, { accessToken: 'fixture' }, '7');
  const options = { filename, config, clock: () => Date.parse('2026-01-15T12:00:00Z'), api: {
    ...api, async upload(name) { uploads.push(name); },
  } };
  const reply = (message_id, text = '١٧:٣٠', actor = 7) => ({ message: {
    message_id, text, from: { id: actor }, chat: { id: 7, type: 'private' }, reply_to_message: { message_id: 101 },
  } });
  const ready = [{ id: 'a', name: 'مدرب تجريبي' }];
  const held = reply(2);
  await run({ ...options, update: reply(2, '١٧:٣٠', 99), trainers: null });
  await assert.rejects(run({ ...options, update: reply(3, 'شكرًا'), trainers: null }), /trainers\.json/u);
  assert.deepEqual(notices, []);
  await assert.rejects(run({ ...options, update: held, trainers: null }), /Telegram sendMessage: HTTP 503/u);
  assert.deepEqual(saved(), before);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].reply_parameters.message_id, 2);
  assert.match(notices[0].text, /ما انحفظ الموعد.*دليل المدرّبين.*\/sync/u);
  assert.doesNotMatch(notices[0].text, /١٧:٣٠|تقرير تجريبي/u);
  await run({ ...options, update: held, trainers: null });
  await run({ ...options, update: held, trainers: ready });
  assert.deepEqual(saved(), before);
  assert.equal(notices.length, 1);
  assert.deepEqual(edits, []);
  assert.deepEqual(uploads, []);

  const fresh = reply(4, '١٨:٠٠');
  await run({ ...options, update: fresh, trainers: ready });
  assert.deepEqual(saved(), { due_at: '2026-01-16T16:00:00.000Z', due_draft: null, revision: 4, pending_view: null });
  assert.equal(edits.length, 1);
  assert.equal(uploads.length, 2);
  await run({ ...options, update: fresh, trainers: null });
  assert.equal(notices.length, 1, 'an already saved reply must not be reported as held');
  const reopen = { callback_query: { id: 'reopen', data: '1:4:startDue:0', from: { id: 7 },
    message: { message_id: 101, chat: { id: 7, type: 'private' } },
  } };
  await run({ ...options, update: reopen, trainers: ready });
  const reopened = saved();
  assert.ok(reopened.due_draft);
  const delayed = reply(5, '٢٠٢٦-٠١-١٦ ١٩:٠٠');
  delayed.message.date = Date.parse('2026-01-15T11:55:00Z') / 1000;
  await run({ ...options, update: delayed, trainers: ready });
  await run({ ...options, update: delayed, trainers: ready });
  assert.deepEqual(saved(), reopened);
  assert.equal(edits.length, 2);
  assert.equal(uploads.length, 2);
  assert.equal(notices.length, 2, 'a stale typed time gets one notice, even when delivery fails');
  assert.equal(notices.at(-1).reply_parameters.message_id, 5);
  assert.match(notices.at(-1).text, /قبل فتح تعديل الموعد الحالي/u);
});

test('a missing date hint without Telegram confirmation is not retried or allowed to change the deadline', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-missing-date-notice-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainer = { id: 'a', name: 'مدرب تجريبي' };
  const earlierDue = '2026-01-16T13:00:00.000Z';
  const exactDue = '2026-01-19T14:45:00.000Z';
  let wall = Date.parse('2026-01-15T12:00:00.000Z');
  const request = 'أرسل التقرير؛ أنا موجود بكرا الساعة ١٧ وبسلم التقرير؛ موعد التسليم السبت الساعة ١٨:٣٠';
  const draft = parseDue(request, new Date(wall).toISOString()).draft;
  assert.equal(draft.deliveryConflictReview, true);
  const db = openDb(filename);
  try {
    db.prepare('INSERT INTO trainers(id,name) VALUES (?,?)').run(trainer.id, trainer.name);
    db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id,revision)
      VALUES(1,'7:1',?,'2026-01-15T11:00:00Z','a','request','recorded',1,101,3)`).run(request);
    db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,due_draft) VALUES(1,'a','تقرير تجريبي',?,?)")
      .run(earlierDue, JSON.stringify(draft));
    markDirty(db);
  } finally { db.close(); }
  const readSaved = () => {
    const saved = openDb(filename);
    try {
      return {
        task: { ...saved.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get() },
        exportQueue: saved.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value,
      };
    } finally { saved.close(); }
  };
  const before = readSaved(), notices = [], reminders = [], edits = [], uploads = [];
  const api = telegramApi({ helpers: { async httpRequest({ url, body }) {
    if (url.endsWith('/sendMessage')) {
      if (/تاريخ التسليم كامل مع الساعة/u.test(body.text)) {
        notices.push(body);
        return { statusCode: 200, body: { ok: true, result: { chat: { id: 7 } } } };
      }
      assert.match(body.text, /موعد تكليف|موعد التكليف/u);
      reminders.push(body);
      return { statusCode: 200, body: { ok: true, result: { message_id: 201 + reminders.length, chat: { id: 7 } } } };
    }
    assert.ok(url.endsWith('/editMessageText'));
    edits.push(body);
    return { statusCode: 200, body: { ok: true, result: { message_id: 101, chat: { id: 7 } } } };
  } } }, { accessToken: 'fixture' }, '7');
  const options = { filename, trainers: [trainer], config: { chatId: 7, coordinatorId: 7 }, clock: () => wall,
    api: { ...api, async upload(name) { uploads.push(name); } } };
  const reply = (message_id, text) => ({ message: {
    message_id, text, from: { id: 7 }, chat: { id: 7, type: 'private' }, reply_to_message: { message_id: 101 },
  } });
  const clockOnly = reply(2, 'الساعة خمسة ونص المسا');
  await run({ ...options, update: clockOnly });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].reply_parameters.message_id, 2);
  assert.doesNotMatch(notices[0].text, /خمسة|تقرير تجريبي/u);
  assert.deepEqual(readSaved(), before);
  await run({ ...options, update: clockOnly });
  assert.deepEqual(readSaved(), before);
  assert.deepEqual([notices.length, reminders.length, edits.length, uploads.length], [1, 0, 0, 0]);

  wall = Date.parse(earlierDue);
  await run(options);
  assert.equal(readSaved().task.last_reminder_for, earlierDue, 'the already saved reminder remains active');
  assert.equal(reminders.length, 1);
  await run({ ...options, update: reply(3, '١٩ يناير ٢٠٢٦ ١٦:٤٥') });
  assert.equal(readSaved().task.due_at, exactDue);
  assert.equal(readSaved().task.due_draft, null);
  assert.equal(edits.length, 1);
  wall = Date.parse(exactDue);
  await run(options);
  await run(options);
  assert.equal(readSaved().task.last_reminder_for, exactDue);
  assert.deepEqual(reminders.map(item => item.reply_parameters.message_id), [101, 101]);
  assert.match(reminders.at(-1).text, /2026-01-19 16:45 بتوقيت القدس/u);
  assert.equal(notices.length, 1);
});

test('a button press with two retry delays leaves background cards paused for the longer one', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-telegram-button-throttle-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const now = new Date('2026-01-15T12:00:00.000Z');
  let wall = now.getTime();
  const calls = [];
  let limited = true;
  const api = telegramApi({ helpers: { async httpRequest({ url }) {
    const method = url.split('/').at(-1);
    calls.push(method);
    if (limited) return { statusCode: 429, body: {
      ok: false, parameters: { retry_after: method === 'answerCallbackQuery' ? 90 : 30 },
    } };
    return { statusCode: 200, body: { ok: true, result: { message_id: 100, chat: { id: 7 } } } };
  } } }, { accessToken: 'fixture' }, '7');
  const options = { filename, now, clock: () => wall, trainers: [{ id: 'a', name: 'أحمد' }],
    config: { chatId: 7, coordinatorId: 7 }, api };
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
      INSERT INTO messages(id,message_key,received_at,original_text,type,trainer_id,card_id,revision)
      VALUES(7,'7:7','2026-01-15T11:00:00.000Z','ملاحظة تجريبية','note','a',100,1);`);
  } finally { db.close(); }

  await assert.rejects(run({ ...options, update: { callback_query: {
    id: 'click', data: '7:1:text:0', from: { id: 7 }, message: { message_id: 100, chat: { id: 7, type: 'private' } },
  } } }), /Telegram acknowledgement and card delivery failed/u);
  assert.deepEqual(calls, ['answerCallbackQuery', 'editMessageText']);
  limited = false;
  wall += 30_000;
  await run(options);
  wall += 59_999;
  await run(options);
  assert.equal(calls.length, 2);
  wall++;
  await run(options);
  await run(options);
  assert.deepEqual(calls, ['answerCallbackQuery', 'editMessageText', 'editMessageText']);
});

test('/sync describes queued Telegram work and the retry window without doing that work', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-telegram-status-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const now = new Date('2026-01-15T12:00:00.000Z');
  let wall = now.getTime();
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','اسم داخلي');
      INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reminder_for) VALUES
      (1,'a','مهمة سرية','2026-01-15T11:00:00.000Z','waiting',NULL),
      (2,'a','تذكير مرسل','2026-01-15T11:00:00.000Z','waiting','2026-01-15T11:00:00.000Z'),
      (3,'a','موعد لاحق','2026-01-15T16:00:00.000Z','waiting',NULL),
      (4,'a','مهمة منجزة','2026-01-15T11:00:00.000Z','done',NULL);
      INSERT INTO messages(id,message_key,received_at,original_text,type,trainer_id,pending_view)
      VALUES(7,'7:7','2026-01-15T11:00:00.000Z','ملاحظة خاصة','note','a','{}');`);
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('scheduled_telegram_throttle',
      JSON.stringify({ until: wall + 90_000, attempts: 1 }));
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('daily_summary', JSON.stringify({
      date: '2026-01-15', recovered: true, pages: ['synthetic-corrupt-summary'], next: 0,
    }));
    markDirty(db);
  } finally { db.close(); }

  const replies = [];
  const request = message_id => run({ filename, now, clock: () => wall, trainers: [],
    config: { chatId: 7, coordinatorId: 7 }, update: { message: {
      message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
    } }, api: {
      async send(text) { replies.push(text); },
      async card() { assert.fail('status must not deliver queued cards'); },
      async upload() { assert.fail('status must not run exports'); },
    },
  });
  await request(1);
  assert.match(replies[0], /Telegram[^\n]*\nبطاقات بانتظار الإرسال: 1 · تذكيرات مستحقة لم تُرسل: 1/u);
  assert.match(replies[0], /الإرسال التلقائي مؤجّل حتى نحو 2026-01-15 14:02/u);
  assert.match(replies[0], /تعذّر تأكيد إرسال ملخّص اليوم؛ استخدم \/pending/u);
  assert.doesNotMatch(replies[0], /اسم داخلي|مهمة سرية|ملاحظة خاصة|synthetic-corrupt-summary/u);
  wall += 90_000;
  await request(2);
  assert.match(replies[1], /تذكيرات مستحقة لم تُرسل: 1/u);
  assert.doesNotMatch(replies[1], /الإرسال التلقائي مؤجّل/u);
});

test('/sync shows an incomplete daily summary without sending or exposing its pages', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-summary-status-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const failedAt = Date.parse('2026-01-15T15:01:00Z');
  let wall = failedAt;
  const trainers = [{ id: 'a', name: 'مدرّب تجريبي' }];
  const db = openDb(filename);
  try {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','مدرّب تجريبي')");
    const insert = db.prepare("INSERT INTO tasks(id,trainer_id,title) VALUES (?,'a',?)");
    for (let id = 1; id <= 3; id++) insert.run(id, 'عنوان خاص ' + id + ' ' + 'س'.repeat(3500));
  } finally { db.close(); }
  const sendPages = [], reports = [];
  const options = { filename, trainers, clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) {
      if (sendPages.length === 1 && wall === failedAt) throw new Error('synthetic rejection');
      sendPages.push(text);
    },
  } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, text: '/sync', chat: { id: 7, type: 'private' }, from: { id: 7 },
  } }, api: { async send(text) { reports.push(text); } } });
  await assert.rejects(run(options), /synthetic rejection/u);
  assert.equal(sendPages.length, 1);
  await report(20);
  assert.match(reports[0], /ملخّص اليوم: الرسائل المؤكّد إرسالها 1 من أصل 3\./u);
  assert.match(reports[0], /استخدم \/pending/u);
  assert.doesNotMatch(reports[0], /عنوان خاص|مدرّب تجريبي|synthetic rejection/u);
  assert.equal(sendPages.length, 1);

  wall += 60_000;
  await run(options);
  await report(21);
  assert.equal(sendPages.length, 3);
  assert.deepEqual(sendPages.map(page => page.match(/عنوان خاص (\d)/u)?.[1]), ['1', '2', '3']);
  assert.doesNotMatch(reports[1], /ملخّص اليوم/u);
});

for (const { failure, status, error } of [
  { failure: 'lost connection', status: null, error: /Telegram sendMessage: connection failed/u },
  { failure: 'gateway error', status: 502, error: /Telegram sendMessage: HTTP 502/u },
]) test(`a Telegram rejection is retryable but a daily summary is not replayed after a ${failure}`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-summary-confirmation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const date = '2026-01-15';
  const pages = ['synthetic first page', 'synthetic uncertain second page', 'synthetic third page'];
  const db = openDb(filename);
  try { db.prepare("INSERT INTO settings(key,value) VALUES('daily_summary',?)").run(JSON.stringify({ date, pages, next: 0 })); }
  finally { db.close(); }
  let wall = Date.parse(date + 'T15:01:00Z');
  const attempts = [], reports = [];
  const api = telegramApi({ helpers: { async httpRequest({ url, body }) {
    assert.match(url, /\/sendMessage$/u);
    attempts.push(body.text);
    if (attempts.length === 2) return { statusCode: 429, body: { ok: false, parameters: { retry_after: 90 } } };
    if (attempts.length === 3) {
      if (status != null) return { statusCode: status, body: null };
      throw new Error('synthetic private request details');
    }
    return { statusCode: 200, body: { ok: true, result: { message_id: 100 + attempts.length, chat: { id: 7 } } } };
  } } }, { accessToken: 'synthetic' }, '7');
  const options = { filename, trainers: [], clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, api };
  const report = message_id => run({ ...options, update: { message: {
    message_id, text: '/sync', chat: { id: 7, type: 'private' }, from: { id: 7 },
  } }, api: { async send(text) { reports.push(text); } } });
  await assert.rejects(run(options), /HTTP 429/u);
  assert.deepEqual(attempts, pages.slice(0, 2));
  wall += 89_999;
  await run(options);
  assert.equal(attempts.length, 2);
  wall++;
  await assert.rejects(run(options), error);
  assert.deepEqual(attempts, [pages[0], pages[1], pages[1]]);
  wall += 60_000;
  await run(options);
  await report(60);
  assert.equal(attempts.length, 3, 'do not repeat the uncertain second page or skip ahead to the third');
  assert.match(reports[0], /أُكّد إرسال 1 من 3.+تعذّر تأكيد وصول الصفحة التالية/u);
  assert.match(reports[0], /استخدم \/pending/u);
  assert.doesNotMatch(reports[0], /synthetic/u);
  wall = Date.parse('2026-01-16T15:00:00Z');
  await run(options);
  await run(options);
  assert.equal(attempts.length, 4);
  assert.match(attempts[3], /2026-01-16 17:00/u);
});

test('a running summary stops before its next page when Jerusalem reaches midnight', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-summary-midnight-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  let wall = Date.parse('2026-07-10T20:59:59.800Z');
  const progress = { date: '2026-07-10', pages: ['synthetic first page', 'synthetic second page'], next: 0 };
  const db = openDb(filename);
  try { db.prepare("INSERT INTO settings(key,value) VALUES('daily_summary',?)").run(JSON.stringify(progress)); }
  finally { db.close(); }

  const pages = [];
  const options = { filename, clock: () => wall, trainers: [], config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) {
      pages.push(text);
      if (text === progress.pages[0]) wall += 400; // Delivery finishes after local midnight.
    },
    async upload() { assert.fail('this check must not upload'); },
  } };
  await run(options);
  assert.deepEqual(pages, [progress.pages[0]]);
  const paused = openDb(filename);
  try {
    const saved = paused.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value;
    assert.deepEqual(JSON.parse(saved), { ...progress, next: 1 });
  } finally { paused.close(); }
  await run(options);
  assert.deepEqual(pages, [progress.pages[0]]);
  wall = Date.parse('2026-07-11T14:00:00Z');
  await run(options);
  assert.equal(pages.length, 2);
  assert.match(pages[1], /2026-07-11 17:00/u);
  assert.doesNotMatch(pages[1], /synthetic second page/u);
});

test('/sync reports a partially delivered summary after midnight without replaying old pages', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-expired-summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  let wall = Date.parse('2026-12-31T22:01:00Z'); // January 1 in Jerusalem.
  const old = JSON.stringify({ date: '2026-12-31', pages: ['synthetic old page 1', 'synthetic old page 2'], next: 1 });
  const db = openDb(filename);
  try { db.prepare("INSERT INTO settings(key,value) VALUES('daily_summary',?)").run(old); }
  finally { db.close(); }
  const scheduled = [], reports = [];
  const options = { filename, trainers: [], clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) { scheduled.push(text); }, async upload() { assert.fail('this check must not upload'); },
  } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, text: '/sync', chat: { id: 7, type: 'private' }, from: { id: 7 },
  } }, api: { async send(text) { reports.push(text); }, async upload() { assert.fail('/sync must not upload'); } } });
  await report(20);
  assert.match(reports[0], /ملخّص 2026-12-31 لم يكتمل: أُكّد إرسال 1 من 2\./u);
  assert.match(reports[0], /استخدم \/pending/u);
  assert.doesNotMatch(reports[0], /synthetic old page|لم يُسجّل إرسال ملخّص اليوم/u);
  assert.deepEqual(scheduled, []);
  await run(options);
  const afterMidnight = openDb(filename);
  try { assert.equal(afterMidnight.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value, old); }
  finally { afterMidnight.close(); }
  wall = Date.parse('2027-01-01T15:00:00Z');
  await report(21);
  assert.match(reports[1], /ملخّص 2026-12-31 لم يكتمل/u);
  assert.match(reports[1], /لم يُسجّل إرسال ملخّص اليوم بعد/u);
  await run(options);
  await report(22);
  assert.equal(scheduled.length, 1);
  assert.match(scheduled[0], /2027-01-01 17:00/u);
  assert.doesNotMatch(scheduled[0], /synthetic old page/u);
  assert.doesNotMatch(reports[2], /لم يكتمل|لم يُسجّل إرسال ملخّص اليوم/u);
});

test('/sync keeps an unconfirmed prior summary visible until the next daily send', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-unconfirmed-summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  let wall = Date.parse('2026-12-31T22:01:00Z');
  const sent = [], reports = [];
  const options = { filename, trainers: [], clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) { sent.push(text); }, async upload() { assert.fail('the summary check must not export'); },
  } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, text: '/sync', chat: { id: 7, type: 'private' }, from: { id: 7 },
  } }, api: { async send(text) { reports.push(text); }, async upload() { assert.fail('/sync must not export'); } } });
  for (const [index, state] of [{ date: '2026-12-31', recovered: true },
    { date: '2026-12-31', recovered: true, pages: ['synthetic old page'], next: 0 }].entries()) {
    const raw = JSON.stringify(state);
    const db = openDb(filename);
    try { db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('daily_summary',?)").run(raw); }
    finally { db.close(); }
    await report(30 + index);
    assert.match(reports.at(-1), /تعذّر تأكيد إرسال ملخّص 2026-12-31/u);
    assert.match(reports.at(-1), /استخدم \/pending/u);
    assert.doesNotMatch(reports.at(-1), /synthetic old page|أُكّد إرسال \d|لم يُسجّل إرسال ملخّص اليوم/u);
    await run(options);
    const saved = openDb(filename);
    try { assert.equal(saved.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value, raw); }
    finally { saved.close(); }
  }
  assert.deepEqual(sent, []);

  wall = Date.parse('2027-01-01T15:00:00Z');
  await report(32);
  assert.match(reports.at(-1), /تعذّر تأكيد إرسال ملخّص 2026-12-31/u);
  assert.match(reports.at(-1), /لم يُسجّل إرسال ملخّص اليوم بعد/u);
  await run(options);
  await run(options);
  await report(33);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /2027-01-01 17:00/u);
  assert.doesNotMatch(sent[0], /synthetic old page/u);
  assert.doesNotMatch(reports.at(-1), /تعذّر تأكيد إرسال ملخّص 2026-12-31|لم يُسجّل إرسال ملخّص اليوم بعد/u);
});

test('/sync preserves a verified confirmed-page count after the Jerusalem year rollover', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-expired-summary-count-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  let wall = Date.parse('2026-12-31T21:59:59Z');
  const stored = JSON.stringify({ date: '2026-12-31', unconfirmed: true, confirmed: 1, total: 3 });
  const db = openDb(filename);
  try { db.prepare("INSERT INTO settings(key,value) VALUES('daily_summary',?)").run(stored); }
  finally { db.close(); }

  const sent = [], reports = [];
  const options = { filename, trainers: [], clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) { sent.push(text); }, async upload() { assert.fail('the summary must not export'); },
  } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, text: '/sync', chat: { id: 7, type: 'private' }, from: { id: 7 },
  } }, api: { async send(text) { reports.push(text); }, async upload() { assert.fail('/sync must not export'); } } });

  await report(40);
  assert.match(reports[0], /ملخّص اليوم: أُكّد إرسال 1 من 3/u);
  wall += 1000;
  await report(41);
  assert.match(reports[1], /ملخّص 2026-12-31: أُكّد إرسال 1 من 3/u);
  assert.match(reports[1], /تعذّر تأكيد وصول الصفحة التالية/u);
  assert.match(reports[1], /لن تُرسل بقية صفحاته بعد تبدّل اليوم/u);
  assert.match(reports[1], /استخدم \/pending/u);
  assert.doesNotMatch(reports[1], /لم يُسجّل إرسال ملخّص اليوم|unconfirmed/u);
  await run(options);
  assert.deepEqual(sent, []);
  const saved = openDb(filename);
  try { assert.equal(saved.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value, stored); }
  finally { saved.close(); }

  wall = Date.parse('2027-01-01T15:00:00Z');
  await report(42);
  assert.match(reports[2], /ملخّص 2026-12-31: أُكّد إرسال 1 من 3/u);
  assert.match(reports[2], /لم يُسجّل إرسال ملخّص اليوم بعد/u);
  await run(options);
  await run(options);
  await report(43);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /2027-01-01 17:00/u);
  assert.doesNotMatch(reports[3], /ملخّص 2026-12-31|أُكّد إرسال 1 من 3|لم يُسجّل إرسال ملخّص اليوم/u);
});

test('/sync explains a future summary record without resending or exposing the saved pages', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-future-summary-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  let wall = Date.parse('2026-07-11T13:00:00Z');
  const progress = JSON.stringify({ date: '2026-07-12', pages: ['synthetic future private page'], next: 0 });
  const db = openDb(filename);
  try { db.prepare("INSERT INTO settings(key,value) VALUES('daily_summary',?)").run(progress); }
  finally { db.close(); }
  const sent = [];
  const options = { filename, trainers: [], clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text, replyTo) { sent.push({ text, replyTo }); },
    async upload() { assert.fail('neither a status report nor an empty scheduled check should upload'); },
  } };
  const news = message_id => run({ ...options, update: { message: {
    message_id, text: '/sync', chat: { id: 7, type: 'private' }, from: { id: 7 },
  } } });
  await news(20);
  wall = Date.parse('2026-07-11T14:10:00Z');
  await run(options);
  await news(21);
  assert.deepEqual(sent.map(row => row.replyTo), [20, 21]);
  for (const { text } of sent) {
    assert.match(text, /تاريخ الملخّص المحفوظ \(2026-07-12\) لاحق لليوم/u);
    assert.match(text, /راجع ساعة التشغيل/);
    assert.doesNotMatch(text, /synthetic future private page|لم يُسجّل إرسال ملخّص اليوم بعد/u);
  }
  const after = openDb(filename);
  try { assert.equal(after.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value, progress); }
  finally { after.close(); }
});

test('/sync shows when the daily summary is due but Telegram has not started it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-summary-not-started-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const dueAt = Date.parse('2026-07-15T14:00:00Z'); // 17:00 in Jerusalem in summer.
  const retryAt = dueAt + 90_000;
  let wall = dueAt - 1000;
  const db = openDb(filename);
  try {
    const save = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
    save.run('daily_summary', JSON.stringify({ date: '2026-07-14' }));
    save.run('scheduled_telegram_throttle', JSON.stringify({ until: retryAt, attempts: 1 }));
  } finally { db.close(); }
  const sent = [], reports = [];
  const options = { filename, trainers: [], clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) { sent.push(text); },
  } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, text: '/sync', chat: { id: 7, type: 'private' }, from: { id: 7 },
  } }, api: { async send(text) { reports.push(text); } } });
  await report(31);
  assert.doesNotMatch(reports[0], /ملخّص اليوم/u);

  wall = dueAt;
  await run(options);
  await report(32);
  assert.match(reports[1], /لم يُسجّل إرسال ملخّص اليوم بعد\./u);
  assert.match(reports[1], /الإرسال التلقائي مؤجّل/u);
  assert.match(reports[1], /استخدم \/pending/u);
  assert.match(reports[1], /انتهى الفحص دون أخطاء مسجّلة/u);
  assert.deepEqual(sent, []);

  wall = retryAt;
  await run(options);
  await report(33);
  await run(options);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /ملخص التكليفات المفتوحة/u);
  assert.doesNotMatch(reports[2], /ملخّص اليوم/u);
});

test('/sync distinguishes a recent scheduled check from a stale or missing one', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-schedule-status-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const now = new Date('2026-01-15T12:02:00.000Z');
  let wall = now.getTime();
  const replies = [];
  const options = { filename, now, clock: () => wall, trainers: [], config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) { replies.push(text); }, async upload() { assert.fail('no changes to upload'); },
  } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  await report(1);
  assert.match(replies[0], /لم يُسجّل فحص مجدول بعد/u);
  await run(options);
  await run({ ...options, now: new Date('2026-01-15T11:59:00.000Z') });
  await report(2);
  assert.match(replies[1], /آخر فحص مجدول بدأ: 2026-01-15 14:02/u);
  assert.match(replies[1], /انتهى الفحص دون أخطاء مسجّلة/u);
  assert.doesNotMatch(replies[1], /تأخّر الفحص|13:59/u);
  wall += 5 * 60_000 + 1;
  await report(3);
  assert.match(replies[2], /آخر فحص مجدول بدأ: 2026-01-15 14:02/u);
  assert.match(replies[2], /تأخّر الفحص المجدول لأكثر من ٥ دقائق/u);
  await assert.rejects(run({ ...options, now: new Date(wall), trainers: null }), /Expected an array of trainers/u);
  await run(options); // A successful replay of an older check cannot hide the latest failure.
  await report(4);
  assert.match(replies[3], /آخر فحص مجدول بدأ: 2026-01-15 14:07/u);
  assert.match(replies[3], /انتهى الفحص مع مشكلة؛ راجع حالة الخدمات وإعدادات n8n/u);
  assert.match(replies[3], /لا يوجد رفع مؤكّد/u);
  assert.doesNotMatch(replies[3], /Expected an array of trainers|انتهى الفحص دون أخطاء/u);
  const db = openDb(filename);
  try {
    // Simulate a newer check interrupted after recording its start.
    recordScheduledCheck(db, new Date(wall + 1000), wall + 1000);
  } finally { db.close(); }
  wall += 1000;
  await report(5);
  assert.match(replies[4], /لم تُسجّل نتيجة لهذا الفحص/u);
  assert.doesNotMatch(replies[4], /انتهى الفحص/u);
  wall += 60_000;
  await run({ ...options, now: new Date(wall) });
  await report(6);
  assert.match(replies[5], /آخر فحص مجدول بدأ: 2026-01-15 14:08/u);
  assert.match(replies[5], /انتهى الفحص دون أخطاء مسجّلة/u);
});

test('/sync separates a delayed trigger from the time the check actually started', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-schedule-delay-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  let wall = Date.parse('2026-01-15T12:08:00Z');
  const scheduledAt = new Date('2026-01-15T12:00:00Z');
  const replies = [];
  const options = { filename, clock: () => wall, scheduledAt, trainers: [], config: { chatId: 7, coordinatorId: 7 },
    api: { async send(text) { replies.push(text); }, async upload() { assert.fail('no changes to upload'); } } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  await run(options);
  await report(1);
  assert.match(replies[0], /آخر فحص مجدول بدأ: 2026-01-15 14:08/u);
  assert.match(replies[0], /موعد التفعيل المجدول: 2026-01-15 14:00/u);
  assert.doesNotMatch(replies[0], /تأخّر الفحص المجدول لأكثر/u);

  wall += 5 * 60_000 + 1;
  await run({ ...options, scheduledAt: new Date('2026-01-15T11:59:00Z') });
  await report(2);
  assert.match(replies[1], /آخر فحص مجدول بدأ: 2026-01-15 14:08/u);
  assert.match(replies[1], /تأخّر الفحص المجدول لأكثر من ٥ دقائق/u);
  assert.doesNotMatch(replies[1], /13:59|14:13/u);

  const db = openDb(filename);
  try { recordScheduledCheck(db, scheduledAt, wall); } finally { db.close(); }
  await report(3);
  assert.match(replies[2], /آخر فحص مجدول بدأ: 2026-01-15 14:13/u);
  assert.match(replies[2], /لم تُسجّل نتيجة لهذا الفحص/u);
  assert.doesNotMatch(replies[2], /انتهى الفحص دون أخطاء/u);
});

test('/sync shows only the scheduled trigger when the actual start record is unusable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-schedule-start-record-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const scheduledAt = new Date('2026-01-15T12:00:00Z');
  const trigger = scheduledAt.getTime();
  const wall = trigger + 8 * 60_000;
  const replies = [];
  const options = { filename, clock: () => wall, scheduledAt, trainers: [], config: { chatId: 7, coordinatorId: 7 },
    api: { async send(text) { replies.push(text); }, async upload() { assert.fail('no changes to upload'); } } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  openDb(filename).close();
  const update = value => {
    const db = openDb(filename);
    try {
      const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
      set.run('scheduled_check_started', String(trigger));
      // The result appears to match the trigger, but not a verified attempt.
      set.run('scheduled_check_result', `${trigger}:ok:${trigger}:${trigger + 1000}`);
      if (value != null) set.run('scheduled_check_execution_started', value);
    } finally { db.close(); }
  };

  // A truly old snapshot can still show its legacy result.
  update(null);
  const legacy = openDb(filename);
  try {
    legacy.prepare("UPDATE settings SET value=? WHERE key='scheduled_check_result'").run(`${trigger}:ok`);
  } finally { legacy.close(); }
  await report(1);
  assert.match(replies.at(-1), /موعد التفعيل المجدول: 2026-01-15 14:00/u);
  assert.match(replies.at(-1), /انتهى الفحص دون أخطاء/u);
  assert.doesNotMatch(replies.at(-1), /تعذّر قراءة سجل بدء الفحص الفعلي|آخر فحص مجدول بدأ|تأخّر الفحص/u);

  let id = 2;
  for (const value of ['fixture private start', `${trigger - 60_000}:${wall - 60_000}`, `${trigger}:${trigger - 1000}`, `${trigger}:${wall + 1000}`]) {
    update(value);
    await report(id++);
    assert.match(replies.at(-1), /موعد التفعيل المجدول: 2026-01-15 14:00/u);
    assert.match(replies.at(-1), /تعذّر قراءة سجل بدء الفحص الفعلي/u);
    assert.doesNotMatch(replies.at(-1), /آخر فحص مجدول بدأ|تأخّر الفحص|انتهى الفحص|وقت انتهاء الفحص|fixture private start/u);
  }
  await run(options);
  await report(id);
  assert.match(replies.at(-1), /آخر فحص مجدول بدأ: 2026-01-15 14:08/u);
  assert.match(replies.at(-1), /انتهى الفحص دون أخطاء/u);
});

test('/sync reports when the current check ended and rejects a superseded result for the same trigger', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-schedule-finished-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const scheduledAt = new Date('2026-01-15T12:00:00Z');
  let wall = Date.parse('2026-01-15T12:01:00Z');
  const replies = [];
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  const options = { filename, clock: () => wall, scheduledAt, trainers: [], config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) { replies.push(text); },
    async upload(name) { if (name.startsWith('متابعة')) { wall += 2 * 60_000; throw Error('private provider fixture'); } },
  } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  await assert.rejects(run(options), /private provider fixture/u);
  await report(1);
  assert.match(replies[0], /آخر فحص مجدول بدأ: 2026-01-15 14:01/u);
  assert.match(replies[0], /انتهى الفحص مع مشكلة/u);
  assert.match(replies[0], /وقت انتهاء الفحص: 2026-01-15 14:03/u);
  assert.doesNotMatch(replies[0], /private provider fixture/u);

  // Simulate a retry starting while the previous attempt's result is late.
  const local = openDb(filename);
  let current;
  try {
    const stale = recordScheduledCheck(local, scheduledAt, wall);
    wall += 60_000;
    current = recordScheduledCheck(local, scheduledAt, wall);
    recordScheduledResult(local, stale, true, wall);
  } finally { local.close(); }
  await report(2);
  assert.match(replies[1], /آخر فحص مجدول بدأ: 2026-01-15 14:04/u);
  assert.match(replies[1], /لم تُسجّل نتيجة لهذا الفحص/u);
  assert.doesNotMatch(replies[1], /وقت انتهاء الفحص/u);

  const completed = openDb(filename);
  try { recordScheduledResult(completed, current, true, wall + 60_000); }
  finally { completed.close(); }
  await report(3);
  assert.match(replies[2], /تعذّر التحقّق من نتيجة الفحص المحفوظة/u);
  assert.doesNotMatch(replies[2], /وقت انتهاء الفحص|انتهى الفحص دون أخطاء/u, 'a future end time cannot verify success');
});

test('/sync distinguishes an unfinished check from an unreadable or superseded result', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-schedule-result-record-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const scheduledAt = new Date('2026-01-15T12:00:00Z');
  const trigger = scheduledAt.getTime();
  const wall = trigger + 2 * 60_000;
  const replies = [];
  const options = { filename, clock: () => wall, scheduledAt, trainers: [], config: { chatId: 7, coordinatorId: 7 },
    api: { async send(text) { replies.push(text); }, async upload() { assert.fail('no changes to upload'); } } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  const db = openDb(filename);
  try { recordScheduledCheck(db, scheduledAt, wall); } finally { db.close(); }
  await report(1);
  assert.match(replies.at(-1), /لم تُسجّل نتيجة لهذا الفحص/u);
  assert.doesNotMatch(replies.at(-1), /تعذّر التحقّق من نتيجة الفحص المحفوظة/u);

  let id = 2;
  const saveResult = value => {
    const snapshot = openDb(filename);
    try { snapshot.prepare("UPDATE settings SET value=? WHERE key='scheduled_check_result'").run(value); }
    finally { snapshot.close(); }
  };
  for (const value of ['fixture private result', `${trigger - 1000}:ok`, `${trigger}:ok`,
    `${trigger}:failed:${wall - 1000}:${wall}:3`, `${trigger}:ok:${wall}:${wall - 1000}`,
    `${trigger}:ok:${wall}:0`, `${trigger}:ok:${wall}:${wall}:2`]) {
    saveResult(value);
    await report(id++);
    assert.match(replies.at(-1), /آخر فحص مجدول بدأ: 2026-01-15 14:02/u);
    assert.match(replies.at(-1), /تعذّر التحقّق من نتيجة الفحص المحفوظة/u);
    assert.doesNotMatch(replies.at(-1), /fixture private result|لم تُسجّل نتيجة|انتهى الفحص|الخدمات التي تعثّرت/u);
    assert.ok(!replies.at(-1).includes(value));
    const snapshot = openDb(filename);
    try { assert.equal(snapshot.prepare("SELECT value FROM settings WHERE key='scheduled_check_result'").get().value, value); }
    finally { snapshot.close(); }
  }

  saveResult(`${trigger}:failed:${wall}:${wall}:2`);
  await report(id++);
  assert.match(replies.at(-1), /الخدمات التي تعثّرت في هذا الفحص: OneDrive/u);
  assert.doesNotMatch(replies.at(-1), /تعذّر التحقّق من نتيجة الفحص المحفوظة/u);

  await run(options);
  await report(id);
  assert.match(replies.at(-1), /انتهى الفحص دون أخطاء/u);
  assert.doesNotMatch(replies.at(-1), /تعذّر التحقّق من نتيجة الفحص المحفوظة/u);
});

test('/sync distinguishes orphaned scheduled check records from a first run', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-orphaned-schedule-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const scheduledAt = new Date('2026-01-15T12:00:00Z');
  const trigger = scheduledAt.getTime();
  const wall = trigger + 2 * 60_000;
  const replies = [];
  const options = { filename, clock: () => wall, scheduledAt, trainers: [], config: { chatId: 7, coordinatorId: 7 },
    api: { async send(text) { replies.push(text); }, async upload() { assert.fail('no changes to upload'); } } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  const replace = (key, value) => {
    const db = openDb(filename);
    try {
      db.prepare('DELETE FROM settings WHERE key IN (?,?)').run('scheduled_check_execution_started', 'scheduled_check_result');
      db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(key, value);
    } finally { db.close(); }
  };
  const warning = /وُجد سجلّ فحص محفوظ دون وقت التفعيل المجدول/u;
  replace('scheduled_check_result', '');
  await report(1);
  assert.match(replies.at(-1), /لم يُسجّل فحص مجدول بعد/u);
  assert.doesNotMatch(replies.at(-1), warning);
  let id = 2;
  for (const [key, value] of [
    ['scheduled_check_execution_started', `${trigger}:${trigger + 1000}`],
    ['scheduled_check_result', `${trigger}:ok:${trigger + 1000}:${trigger + 2000}`],
  ]) {
    replace(key, value);
    await report(id++);
    assert.match(replies.at(-1), warning);
    assert.doesNotMatch(replies.at(-1), /لم يُسجّل فحص مجدول بعد|انتهى الفحص|وقت انتهاء الفحص|آخر فحص مجدول بدأ/u);
    assert.ok(!replies.at(-1).includes(value));
    const db = openDb(filename);
    try {
      assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(key).value, value);
      assert.equal(db.prepare("SELECT 1 FROM settings WHERE key='scheduled_check_started'").get(), undefined);
    } finally { db.close(); }
  }
  await run(options);
  await report(id);
  assert.match(replies.at(-1), /انتهى الفحص دون أخطاء/u);
  assert.doesNotMatch(replies.at(-1), warning);
});

test('future schedule timestamps cannot hide subsequent checks or suppress stale detection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-future-schedule-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const future = new Date('2099-01-15T12:01:00Z');
  const db = openDb(filename);
  try {
    const save = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
    save.run('scheduled_check_started', String(future.getTime()));
    save.run('scheduled_check_result', `${future.getTime()}:ok`);
  } finally { db.close(); }
  let wall = Date.parse('2026-01-15T12:00:00Z');
  const replies = [];
  const options = { filename, clock: () => wall, trainers: [], config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) { replies.push(text); }, async upload() { assert.fail('no changes to upload'); },
  } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  await report(1);
  assert.match(replies[0], /وقت الفحص المجدول المحفوظ يقع في المستقبل/u);
  assert.doesNotMatch(replies[0], /2099|انتهى الفحص|لم يُسجّل فحص مجدول بعد/u);
  await run({ ...options, scheduledAt: future });
  await report(2);
  assert.match(replies[1], /آخر فحص مجدول بدأ: 2026-01-15 14:00/u);
  assert.match(replies[1], /انتهى الفحص دون أخطاء مسجّلة/u);
  wall += 6 * 60_000;
  await report(3);
  assert.match(replies[2], /تأخّر الفحص المجدول/u);
  await run(options);
  await report(4);
  assert.match(replies[3], /آخر فحص مجدول بدأ: 2026-01-15 14:06/u);
  assert.doesNotMatch(replies[3], /تأخّر الفحص/u);

  const tracker = openDb(filename);
  try {
    tracker.prepare("UPDATE settings SET value=? WHERE key='scheduled_check_started'").run('fixture private time');
  } finally { tracker.close(); }
  await report(5);
  assert.match(replies[4], /تعذّر قراءة وقت الفحص المجدول المحفوظ/u);
  assert.doesNotMatch(replies[4], /fixture private time|لم يُسجّل فحص مجدول بعد|انتهى الفحص/u);
  wall += 60_000;
  await run(options);
  await report(6);
  assert.match(replies[5], /آخر فحص مجدول بدأ: 2026-01-15 14:07/u);
  assert.doesNotMatch(replies[5], /تعذّر قراءة وقت الفحص/u);
});

test('Excel shows the saved delivery date without filling a competing deadline from the request', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-export-deadline-choice-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = new Map(), cards = new Map(), uploads = [];
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const instant = Date.parse('2027-01-01T12:00:00Z');
  const date = instant / 1000;
  const options = {
    filename: join(dir, 'tracker.sqlite'), config: { coordinatorId: '7', chatId: '7' },
    trainers: [{ id: 'a', name: 'أحمد', telegram_id: '22' }], clock: () => instant,
    api: {
      async answer() {},
      async card(id, body) { id ??= 101 + cards.size; cards.set(id, body); return id; },
      async send() {},
      async upload(name, bytes) { uploads.push(name); files.set(name, bytes); },
    },
  };
  const update = message => run({ ...options, update: { message: { chat, from, date, ...message } } });
  const forward = (message_id, text) => update({ message_id, text,
    forward_origin: { type: 'user', sender_user: { id: 22 }, date } });
  const sheet = async (name, bytes = files.get(name + '.xlsx')) => {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(bytes);
    return book.worksheets[0];
  };
  const deadlines = async bytes => {
    const tracking = await sheet('متابعة التكليفات', bytes);
    assert.equal(tracking.getCell('A1').value, 'معرّف التكليف');
    assert.equal(tracking.getCell('D1').value, 'الموعد (القدس)');
    assert.equal(tracking.getCell('E1').value, 'الحالة');
    const entries = new Map();
    tracking.eachRow((row, index) => {
      if (index === 1) return;
      const id = Number(row.getCell(1).value);
      assert.ok(!entries.has(id));
      entries.set(id, row.getCell(4).value);
      assert.equal(row.getCell(5).value, 'بانتظار الرد');
    });
    return entries;
  };
  const archived = async () => {
    const archive = await sheet('أرشيف الرسائل');
    assert.equal(archive.getCell('H1').value, 'رقم التكليف المرتبط');
    assert.equal(archive.getCell('I1').value, 'رقم الرسالة في البوت');
    const entries = new Map();
    archive.eachRow((row, index) => {
      if (index === 1) return;
      const id = Number(row.getCell(9).value);
      assert.ok(!entries.has(id));
      entries.set(id, [row.getCell(2).value, Number(row.getCell(8).value)]);
    });
    return entries;
  };
  const first = 'أرسل تقرير الحضور: موعد التسليم السبت الساعة ١٨:٣٠؛ الاجتماع بكرا الساعة ١٦؛ موعد التسليم السبت الساعة ٦ ونص المسا';
  const second = 'أرسل تقرير التدريب: موعد التسليم السبت الساعة ١٨:٣٠؛ أنا موجود الأحد الساعة ١٧؛ موعد التسليم الاثنين الساعة ١٦';
  await forward(51, first);
  await forward(52, second);
  assert.match(cards.get(102).text, /ورد أكثر من موعد للتسليم/u);
  assert.deepEqual(await deadlines(), new Map([[51, '2027-01-02 18:30:00'], [52, null]]));
  const archiveBefore = await archived();
  assert.deepEqual(archiveBefore, new Map([[51, [first, 51]], [52, [second, 52]]]));

  await update({ message_id: 53, text: '٥ يناير ٢٠٢٧ ١٩:١٥', reply_to_message: { message_id: 102 } });
  await forward(52, second);
  assert.equal(cards.size, 2);
  assert.match(cards.get(102).text, /^الموعد: 2027-01-05 19:15$/mu);
  assert.deepEqual(await deadlines(), new Map([[51, '2027-01-02 18:30:00'], [52, '2027-01-05 19:15:00']]));
  assert.deepEqual(await archived(), archiveBefore);

  const press = async (label, id) => {
    const button = cards.get(102).reply_markup.inline_keyboard.flat().find(item => item.text === label);
    assert.ok(button, label);
    await run({ ...options, update: { callback_query: { id, from, data: button.callback_data,
      message: { message_id: 102, chat } } } });
    return button.callback_data;
  };
  await press('تعديل الموعد', 'synthetic-deadline-replacement');
  const readSaved = () => {
    const db = openDb(options.filename);
    try { return { ...db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=52').get() }; }
    finally { db.close(); }
  };
  const pending = readSaved();
  assert.ok(pending.due_draft, 'the coordinator started a real deadline edit');
  assert.equal(pending.due_at, '2027-01-05T17:15:00.000Z');
  assert.match(cards.get(102).text, /^الموعد: 2027-01-05 19:15$/mu);

  // Force a fresh export while the edit is open; do not read the cached file
  // from before the coordinator pressed the button.
  const third = 'أرسل كشف المتابعة: موعد التسليم الأربعاء الساعة ١٦';
  await forward(54, third);
  assert.deepEqual(await deadlines(), new Map([[51, '2027-01-02 18:30:00'], [52, '2027-01-05 19:15:00'], [54, '2027-01-06 16:00:00']]));
  const archiveDuringEdit = new Map([...archiveBefore, [54, [third, 54]]]);
  assert.deepEqual(await archived(), archiveDuringEdit);
  assert.deepEqual(readSaved(), pending);

  await update({ message_id: 55, text: '٧ يناير ٢٠٢٧ ١٥:٤٥', reply_to_message: { message_id: 102 } });
  assert.match(cards.get(102).text, /^الموعد: 2027-01-07 15:45$/mu);
  assert.deepEqual(readSaved(), { due_at: '2027-01-07T13:45:00.000Z', due_draft: null });
  assert.deepEqual(await deadlines(), new Map([[51, '2027-01-02 18:30:00'], [52, '2027-01-07 15:45:00'], [54, '2027-01-06 16:00:00']]));
  assert.deepEqual(await archived(), archiveDuringEdit);

  const { trackingWorkbook } = require('../src/exports');
  const freshDeadlines = async () => {
    const db = openDb(options.filename);
    try { return await deadlines(await trackingWorkbook(db)); }
    finally { db.close(); }
  };
  const saved = await deadlines();
  const beforeCancel = uploads.length;
  await press('تعديل الموعد', 'synthetic-deadline-edit-again');
  await press('إلغاء تعديل الموعد', 'synthetic-cancel-deadline-edit');
  assert.deepEqual(readSaved(), { due_at: '2027-01-07T13:45:00.000Z', due_draft: null });
  assert.deepEqual(await freshDeadlines(), saved);
  assert.equal(uploads.length, beforeCancel);

  await press('إزالة الموعد', 'synthetic-preview-deadline-removal');
  assert.equal(readSaved().due_at, '2027-01-07T13:45:00.000Z');
  assert.deepEqual(await freshDeadlines(), saved);
  assert.equal(uploads.length, beforeCancel);
  const confirmation = await press('تأكيد إزالة الموعد', 'synthetic-confirm-deadline-removal');
  assert.deepEqual(readSaved(), { due_at: null, due_draft: null });
  assert.ok(uploads.slice(beforeCancel).includes('متابعة التكليفات.xlsx'));
  saved.set(52, null);
  assert.deepEqual(await deadlines(), saved);
  const afterRemoval = uploads.length;
  await run({ ...options, update: { callback_query: { id: 'synthetic-repeat-deadline-removal', from, data: confirmation,
    message: { message_id: 102, chat } } } });
  assert.equal(uploads.length, afterRemoval);
  assert.deepEqual(await archived(), archiveDuringEdit);
});

test('a moved completion reopens the original task across restarts and a failed OneDrive upload', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-runtime-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const cards = new Map();
  const files = new Map();
  const notifications = [];
  const chat = { id: 7, type: 'private' };
  let offline = false;
  const options = {
    filename: join(dir, 'tracker.sqlite'), config: { coordinatorId: '7', chatId: '7' },
    trainers: [{ id: 'a', name: 'أحمد', telegram_id: '22' }],
    api: {
      async card(id, body) { id ??= cards.size + 101; cards.set(id, body); return id; },
      async answer() {},
      async send(text) { notifications.push(text); },
      async upload(name, data) {
        if (offline && name.startsWith('متابعة')) throw Error('OneDrive offline');
        files.set(name, data);
      },
    },
  };
  const deliver = update => run({ ...options, update });
  const forward = (id, text) => deliver({ message: {
    message_id: id, chat, from: { id: 7 }, text, date: 1736208000,
    forward_origin: { type: 'user', sender_user: { id: 22 }, date: 1736208000 },
  } });
  const callback = (id, label, from = 7) => {
    const button = cards.get(id).reply_markup.inline_keyboard.flat().find(b => b.text.includes(label));
    assert.ok(button, label);
    return { callback_query: { data: button.callback_data, from: { id: from }, message: { message_id: id, chat }, id: 'click' } };
  };
  const rows = async name => {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(files.get(name + '.xlsx'));
    return book.worksheets[0].getSheetValues().filter(Boolean).map(row => row.slice(1));
  };
  await Promise.all([forward(1, 'يرجى إرسال الحضور اليوم الساعة ١٦:٠٠'), forward(2, 'يرجى إرسال الموازنة')]);
  await forward(3, 'تم الإرسال');
  const forbidden = callback(103, 'تأكيد الربط', 99);
  await deliver(forbidden);
  assert.ok((await rows('متابعة التكليفات')).slice(1).every(row => row.includes('بانتظار الرد')));
  await deliver(callback(103, 'اختيار تكليف آخر'));
  await deliver(callback(103, '#1'));
  await deliver(callback(103, 'تأكيد الربط'));
  await run({ ...options, now: new Date('2025-01-07T15:00Z') });
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /الموازنة/);
  assert.doesNotMatch(notifications[0], /الحضور/);
  await deliver(callback(103, 'اختيار تكليف آخر'));
  await deliver(callback(103, '#2'));
  let tracking = await rows('متابعة التكليفات');
  assert.ok(tracking[1].includes('أبلغ بالإنجاز'));
  const move = callback(103, 'تأكيد الربط');
  offline = true;
  await assert.rejects(deliver(move), /offline/);
  offline = false;
  await run({ ...options, now: new Date('2025-01-08T15:00Z') });
  assert.ok(notifications.some(text => text.includes('فات موعد') && text.includes('الحضور')));
  assert.ok(notifications.some(text => text.includes('ملخص') && text.includes('الحضور') && !text.includes('الموازنة')));
  await deliver(move);
  tracking = await rows('متابعة التكليفات');
  assert.ok(tracking[1].includes('بانتظار الرد'));
  assert.ok(!tracking[1].includes('تم الإرسال'));
  assert.ok(tracking[2].includes('أبلغ بالإنجاز') && tracking[2].includes('تم الإرسال'));
  assert.equal((await rows('أرشيف الرسائل')).filter(row => row.includes('تم الإرسال')).length, 1);
});

test('a failed card delivery is retried by the next minute tick', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-retry-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const sent = [];
  const options = {
    filename: join(dir, 'tracker.sqlite'), trainers: [], config: { chatId: 7, coordinatorId: 7 },
    api: { async card() { throw Error('offline'); }, async upload() {}, async send() {} },
    now: new Date('2025-01-01T00:00Z'),
  };
  await assert.rejects(run({ ...options, update: { message: {
    message_id: 5, chat: { type: 'private', id: 7 }, from: { id: 7 }, text: 'ملاحظة', date: 1736208000,
    forward_origin: { type: 'hidden_user', sender_user_name: 'أحمد' },
  } } }), /offline/);
  const api = { ...options.api, async card(id, card) { sent.push(card.text); return 6; } };
  await run({ ...options, api });
  await run({ ...options, api });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /ملاحظة/);
});

test('/sync shows which OneDrive file is pending and when both uploads were confirmed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-export-status-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const messages = [];
  const uploads = [];
  let offline = true;
  let wall = Date.parse('2025-01-06T10:00Z');
  const options = {
    filename: join(dir, 'tracker.sqlite'), trainers: [], config: { chatId: 7, coordinatorId: 7 },
    now: new Date('2025-01-06T10:00Z'),
    clock: () => wall,
    api: {
      async send(text) { messages.push(text); },
      async card(id) { return id ?? 101; },
      async upload(name) {
        uploads.push(name);
        if (offline && name.startsWith('متابعة')) throw Error('hidden provider failure');
        if (name.startsWith('متابعة')) wall += 60_000;
      },
    },
  };
  const update = message => run({ ...options, update: { message: {
    chat: { type: 'private', id: 7 }, from: { id: 7 }, ...message,
  } } });
  await update({ message_id: 1, text: '/sync' });
  assert.match(messages[0], /OneDrive[^\n]*\nلا يوجد رفع مؤكّد للملفّين بعد/u);

  await assert.rejects(update({ message_id: 2, text: 'ملاحظة', date: 1736157600,
    forward_origin: { type: 'hidden_user', sender_user_name: 'مدرب تجريبي' } }), /hidden provider failure/);
  await update({ message_id: 3, text: '/sync' });
  assert.match(messages[1], /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
  assert.doesNotMatch(messages[1], /hidden provider failure/u);
  assert.equal(uploads.length, 2);

  offline = false;
  wall += 3 * 60_000;
  await run({ ...options, now: new Date('2025-01-06T09:59Z') });
  await update({ message_id: 4, text: '/sync' });
  assert.match(messages[2], /آخر رفع مؤكّد للملفّين: 2025-01-06 12:04/u);
  assert.doesNotMatch(messages[2], /بانتظار الرفع/u);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);
});

test('/sync does not report impossible or future saved timestamps as confirmed provider success', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-provider-status-dates-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const wall = Date.parse('2026-03-03T10:00:00Z');
  const messages = [];
  const options = { filename, config: { chatId: 7, coordinatorId: 7 }, clock: () => wall,
    trainers: [{ id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2026-03': 'fake-sheet-march' } }], api: {
      async send(text) { messages.push(text); },
      async upload() { assert.fail('reading status must not upload'); },
      sheets: { async read() { assert.fail('reading status must not contact Google'); } },
    } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, text: '/sync', from: { id: 7 }, chat: { id: 7, type: 'private' },
  } } });
  const save = (drive, sheets) => {
    const db = openDb(filename);
    try {
      const put = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
      put.run('export_last_success', drive);
      put.run('google_sheets_status:fake-sheet-march', JSON.stringify({ lastSuccess: sheets }));
    } finally { db.close(); }
  };
  const invalid = ['2026-02-30T08:00:00.000Z', '2026-03-04T08:00:00.000Z', '0000-01-01T00:00:00Z'];
  for (const [index, bad] of invalid.entries()) {
    save(bad, bad);
    await report(index + 1);
    assert.match(messages[index], /وقت آخر رفع محفوظ غير صالح/u);
    assert.match(messages[index], /حالة المزامنة المحفوظة غير قابلة للقراءة/u);
    assert.doesNotMatch(messages[index], /آخر (?:رفع|نجاح) مؤكّد|2026-03-0[24]|1-01-01|0000|fake-sheet-march/u);
  }
  save('2026-03-03T10:00:00Z', '2026-03-03T10:00:00.000Z');
  await report(invalid.length + 1);
  assert.match(messages.at(-1), /آخر رفع مؤكّد للملفّين: 2026-03-03 12:00/u);
  assert.match(messages.at(-1), /آخر نجاح سابق: 2026-03-03 12:00؛ لم يُتحقّق من مطابقته للربط الحالي/u);
});

test('previewing or cancelling a trainer correction does not upload unchanged workbooks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-preview-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const uploads = [];
  let card;
  const options = {
    filename: join(dir, 'tracker.sqlite'), now: new Date('2025-01-06T10:00Z'), config: { chatId: 7, coordinatorId: 7 },
    trainers: [{ id: 'a', name: 'أحمد', telegram_id: '22' }, { id: 'b', name: 'سامي', alias: 'سامي' }],
    api: {
      async card(id, view) { card = view; return id ?? 101; },
      async answer() {},
      async upload(name) { uploads.push(name); },
    },
  };
  const chat = { type: 'private', id: 7 };
  const from = { id: 7 };
  const deliver = update => run({ ...options, update });
  const click = label => {
    const button = card.reply_markup.inline_keyboard.flat().find(item => item.text.includes(label));
    assert.ok(button, label);
    return deliver({ callback_query: { id: 'click', from, data: button.callback_data, message: { chat, message_id: 101 } } });
  };
  await deliver({ message: { from, chat, message_id: 1, text: 'يرجى إرسال التقرير', date: 1736157600,
    forward_origin: { type: 'user', sender_user: { id: 22 }, date: 1736157600 } } });
  assert.equal(uploads.length, 2);
  await click('تعديل المدرب');
  await click('سامي');
  assert.match(card.text, /راجِع التعديل/u);
  assert.equal(uploads.length, 2);
  await click('إلغاء');
  assert.match(card.text, /أحمد/u);
  assert.equal(uploads.length, 2);

  await deliver({ message: { from, chat, message_id: 2, text: '#سامي', reply_to_message: { message_id: 101 } } });
  assert.equal(uploads.length, 2);
  await click('تأكيد التعديل');
  assert.match(card.text, /سامي/u);
  assert.deepEqual(uploads.slice(2), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
});

test('replaying a lookup after an interrupted card edit links once without invalidating its buttons', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-lookup-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const requests = [];
  const uploads = [];
  let offline = false;
  const api = telegramApi({ helpers: { async httpRequest({ url, body }) {
    const method = url.split('/').at(-1);
    requests.push({ method, body });
    if (offline) throw Error('connection reset');
    return { statusCode: 200, body: { ok: true, result: { message_id: 101, chat: { id: 7 } } } };
  } } }, { accessToken: 'fixture' }, '7');
  const options = {
    filename: join(dir, 'tracker.sqlite'), config: { chatId: 7, coordinatorId: 7 },
    trainers: [{ id: 'a', name: 'أحمد', telegram_id: '22' }],
    api: { ...api, async upload(name) { uploads.push(name); } },
    now: new Date('2025-01-06T10:00Z'),
  };
  const chat = { id: 7, type: 'private' };
  const from = { id: 7 };
  const deliver = message => run({ ...options, update: { message: { chat, from, ...message } } });
  await deliver({ message_id: 1, text: 'يرجى إرسال الحضور', date: 1736157600,
    forward_origin: { type: 'user', sender_user: { id: 22 }, date: 1736157600 } });
  const original = requests[0].body;
  assert.equal(uploads.length, 2);

  const lookup = { message_id: 2, text: '/task ١' };
  offline = true;
  await assert.rejects(deliver(lookup), /editMessageText: connection failed/);
  assert.deepEqual(requests.map(r => r.method), ['sendMessage', 'editMessageText']);
  offline = false;
  await deliver(lookup);
  await run(options);
  await deliver(lookup);
  assert.deepEqual(requests.map(r => r.method), ['sendMessage', 'editMessageText', 'editMessageText', 'sendMessage']);
  assert.deepEqual(requests[2].body.reply_markup, original.reply_markup);
  assert.deepEqual(requests[3].body, {
    chat_id: '7', text: 'بطاقة التكليف #1', reply_parameters: { message_id: 101, allow_sending_without_reply: true },
  });
  assert.equal(uploads.length, 2, 'looking up a card does not rewrite either workbook');
});

test('/task retries a rejected pointer but not one with an uncertain outcome', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-lookup-pointer-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
      INSERT INTO tasks(id,trainer_id,title) VALUES(1,'a','الحضور');
      INSERT INTO messages(id,message_key,received_at,original_text,type,review,trainer_id,task_id,card_id,revision)
      VALUES(1,'fixture:1','2026-01-15T10:00:00Z','أرسل الحضور','request','recorded','a',1,101,1);`);
  } finally { db.close(); }
  let failure = 'limited';
  let wall = Date.parse('2026-01-15T10:05:00Z');
  const pointers = [];
  const api = telegramApi({ helpers: { async httpRequest({ url, body }) {
    if (url.endsWith('/sendMessage')) {
      pointers.push(body);
      if (failure === 'limited') return { statusCode: 429, body: { ok: false, parameters: { retry_after: 30 } } };
      if (failure === 'uncertain') throw Error('synthetic reset after send');
    }
    return { statusCode: 200, body: { ok: true, result: { message_id: 101, chat: { id: 7 } } } };
  } } }, { accessToken: 'fixture' }, '7');
  const deliver = message_id => run({ filename, config: { chatId: 7, coordinatorId: 7 }, trainers: [], api, clock: () => wall,
    update: { message: { message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/task ١' } },
  });
  await assert.rejects(deliver(8), /Telegram sendMessage: HTTP 429/u);
  failure = null;
  await deliver(8);
  assert.equal(pointers.length, 1, 'the pointer also waits for the rate-limit delay');
  wall += 30_000;
  await deliver(8);
  await deliver(8);
  assert.equal(pointers.length, 2);
  assert.deepEqual(pointers[1].reply_parameters, { message_id: 101, allow_sending_without_reply: true });

  failure = 'uncertain';
  await assert.rejects(deliver(9), /Telegram sendMessage: connection failed/u);
  failure = null;
  await deliver(9);
  assert.equal(pointers.length, 3);
});
