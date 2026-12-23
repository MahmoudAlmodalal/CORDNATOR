'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openDb, loadTrainers, pendingOutcomeMigrationKey } = require('../src/db');
const { trainerChoices } = require('../src/trainers');
const { parseDue } = require('../src/dates');
const { run } = require('../src/runtime');
const { telegramApi } = require('../nodes/TrainerTracking.node');
const { ProviderRequestError } = require('../src/provider-errors');

function fixture(t, seed = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-command-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const db = openDb(filename);
  try { seed(db); } finally { db.close(); }
  const config = { chatId: 7, coordinatorId: 7 };
  const options = { filename, trainers: [], config, now: new Date('2026-01-15T12:00:00Z') };
  const request = (text, api, message_id = 8, from = 7, type = 'private') => run({ ...options, api,
    update: { message: { message_id, chat: { id: 7, type }, from: { id: from }, text } },
  });
  return { filename, options, request };
}

for (const [command, heading] of [['/help', /\/pending متأخر #أحمد/u], ['/help مواعيد', /^دليل مواعيد التسليم/u], ['/help بطاقات', /^دليل البطاقات المعلّقة/u], ['/sync ٢٠٢٦-١٢', /OneDrive/u]]) {
  test(`${command} replies privately to the original command and retries only a rejected send`, async t => {
    const { request } = fixture(t, db => db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')"));
    const attempts = [];
    const api = { ...telegramApi({ helpers: { async httpRequest({ url, body }) {
      assert.equal(url.split('/').at(-1), 'sendMessage');
      assert.equal(body.chat_id, '7');
      attempts.push(body);
      return attempts.length === 1 ? { statusCode: 429, body: { ok: false } }
        : { statusCode: 200, body: { ok: true, result: { message_id: 101, chat: { id: 7 } } } };
    } } }, { accessToken: 'synthetic' }, '7'), async upload() { assert.fail('command must not upload'); } };
    await request(command, api, 8, 99);
    await request(command, api, 8, 7, 'group');
    assert.equal(attempts.length, 0);
    await assert.rejects(request(command, api), /Telegram sendMessage: HTTP 429/u);
    await Promise.all([request(command, api), request(command, api)]);
    await request(command, api, 9);
    assert.deepEqual(attempts.map(x => x.reply_parameters), [8, 8, 9]
      .map(message_id => ({ message_id, allow_sending_without_reply: true })));
    assert.ok(attempts.every(x => heading.test(x.text)));
  });
}

test('split scoped reports give usage without showing results or retrying queued work', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (1,'a','تكليف تجريبي أول','2026-01-15T16:00:00Z'),(2,'b','تكليف تجريبي ثانٍ','2026-01-15T16:00:00Z');
    INSERT INTO settings(key,value) VALUES('export_pending','1');
  `));
  options.trainers = [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'سارة' }];
  const replies = [];
  const api = {
    async send(text) { replies.push(text); },
    async card() { assert.fail('report must not create a card'); },
    async upload() { assert.fail('report must not retry an export'); },
    get sheets() { assert.fail('report must not access a workbook'); },
  };
  for (const [index, separator] of ['\n', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029'].entries()) {
    await request('/sync ٢٠٢٦-٠١' + separator + 'id a', api, 20 + index);
    assert.match(replies.at(-1), /^اكتب أمر \/sync واختياراته في سطر واحد/u);
    await request('/pending' + separator + 'اليوم id b', api, 30 + index);
    assert.match(replies.at(-1), /^اكتب أمر \/pending واختياراته في سطر واحد/u);
  }
  assert.equal(replies.length, 14);
  assert.ok(replies.every(text => !/تكليف تجريبي|OneDrive|أحمد|سارة/u.test(text)));
  await request('/pending اليوم\t\u00a0id a', api, 40);
  assert.match(replies.at(-1), /تكليف تجريبي أول/u);
  assert.doesNotMatch(replies.at(-1), /تكليف تجريبي ثانٍ/u);
  await request('/sync\t\u00a0۲۰۲۶-۰۱ id a', api, 41);
  assert.match(replies.at(-1), /OneDrive/u);

  const { parseSyncRequest, sendSyncReport } = require('../src/sync-report');
  const db = openDb(filename);
  try {
    const message = { message_id: 42, chat: { id: 7 }, text: '/sync\n2026-01 id a' };
    await sendSyncReport(db, options.trainers, message, parseSyncRequest(message),
      async text => { replies.push(text); }, () => options.now.getTime(), { runtime: 'Cloudflare' });
    assert.match(replies.at(-1), /^اكتب أمر \/sync واختياراته في سطر واحد/u);
    assert.doesNotMatch(replies.at(-1), /OneDrive|التذكيرات/u);
    for (const [index, text] of ['/sync ٢٠٢٦-١٣ id a', '/sync 2026-01 id', '/sync nonsense'].entries()) {
      const invalid = { message_id: 43 + index, chat: { id: 7 }, text };
      await sendSyncReport(db, options.trainers, invalid, parseSyncRequest(invalid),
        async text => { replies.push(text); }, () => options.now.getTime(), { runtime: 'Cloudflare' });
      assert.match(replies.at(-1), /^خيارات أمر \/sync غير صالحة/u);
      assert.doesNotMatch(replies.at(-1), /OneDrive|التذكيرات|nonsense/u);
    }
    const bare = { message_id: 46, chat: { id: 7 }, text: '/sync' };
    await sendSyncReport(db, options.trainers, bare, parseSyncRequest(bare),
      async text => { replies.push(text); }, () => options.now.getTime(), { runtime: 'Cloudflare' });
    const general = replies.at(-1);
    assert.match(general, /OneDrive[^]*مزامنة Google Sheets غير متاحة/u);
    assert.doesNotMatch(general, /لم يُطبّق فلتر/u);
    for (const [index, text] of ['/sync ٢٠٢٦-٠١', '/sync #أحمد', '/sync ۲۰۲۶-۰۱ id a'].entries()) {
      const scoped = { message_id: 47 + index, chat: { id: 7 }, text };
      await sendSyncReport(db, options.trainers, scoped, parseSyncRequest(scoped),
        async text => { replies.push(text); }, () => options.now.getTime(), { runtime: 'Cloudflare' });
      assert.match(replies.at(-1), /^هذه حالة عامة لكلّ المدرّبين[^\n]+لم يُطبّق فلتر الشهر أو المدرّب/u);
      assert.match(replies.at(-1), /OneDrive[^]*مزامنة Google Sheets غير متاحة/u);
      assert.doesNotMatch(replies.at(-1), /أحمد|2026-01|٢٠٢٦-٠١| id a/u);
    }
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
    assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 0);
    assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 2);
  } finally { db.close(); }
});

test('n8n help explains how to preview and separately confirm a plan week choice', async t => {
  const { request, filename } = fixture(t);
  const replies = [];
  await request('/help', {
    async send(text) { replies.push(text); },
    async upload() { assert.fail('help must not start an upload'); },
    get sheets() { assert.fail('help must not open a workbook'); },
  });
  assert.equal(replies.length, 1);
  assert.ok(replies[0].length <= 3500, 'leave room below the Telegram message limit');
  assert.match(replies[0], /\/help مواعيد/u);
  assert.match(replies[0], /\/help مزامنة/u);
  assert.match(replies[0], /\/help مراجعة/u);
  assert.match(replies[0], /المواعيد بتوقيت القدس/u);
  for (const command of ['/pending ٧ أيام:', '/pending تأكيد التذكيرات:', '/pending فرز بلا مدرب:',
    '/pending بطاقات بلا تأكيد:', '/card ٤٢:', '/task ٤٢:']) {
    assert.ok(replies[0].includes(command), 'missing shortcut ' + command);
  }
  assert.doesNotMatch(replies[0], /^\/export:/mu);
  assert.match(replies[0], /^\/planconflicts ٢٠٢٦-٠١ #أحمد: [^\n]+على صفحات/mu);
  assert.match(replies[0], /^\/planweek ٤٢ ٢: معاينة[^\n]+بتأكيد منفصل/mu);
  const db = openDb(filename);
  try {
    assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 0);
    assert.deepEqual(db.prepare("SELECT key FROM settings WHERE key GLOB 'sheets_plan_week:*'").all(), []);
  } finally { db.close(); }
});

test('copied confirmation and help commands never run queued work or apply a choice across lines', async t => {
  const { request, filename } = fixture(t, db => db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')"));
  const { parsePlanWeekCommand } = require('../src/plan-week-input');
  const { parseKpiHoldCommand } = require('../src/kpi-hold-input');
  const { isHelpRequest } = require('../src/help');
  const token = '0123456789abcdef';
  const plain = (command, args) => ({ message_id: 1, text: command + ' ' + args });
  assert.deepEqual(parsePlanWeekCommand(plain('/planweek', '٤٢ ٢ ' + token)), { taskId: 42, choice: '2', token });
  assert.deepEqual(parseKpiHoldCommand(plain('/kpihold', '٤٢ hold ' + token)), { noteId: 42, action: 'hold', token });
  assert.equal(parsePlanWeekCommand(plain('/planweek_extra', '٤٢ ٢')), null);
  assert.equal(parseKpiHoldCommand(plain('/kpihold_extra', '٤٢ hold')), null);
  assert.equal(isHelpRequest(plain('/helpful', 'review')), false);
  const sent = [];
  const api = {
    async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('split command must not open cards'); },
    async upload() { assert.fail('split command must not upload'); },
    get sheets() { assert.fail('split command must not open a workbook'); },
  };
  const commands = [['/planweek', '٤٢ ٢ ' + token], ['/kpihold', '٤٢ hold ' + token], ['/help', 'مراجعة']];
  for (const [index, [command, args]] of commands.entries()) {
    const id = 91 + index;
    const text = command + '\u0085' + args;
    await request(text, api, id);
    await request(text, api, id);
    assert.equal(sent.at(-1).replyTo, id);
    assert.match(sent.at(-1).text, /اكتب الأمر في سطر واحد/u);
    assert.ok(sent.at(-1).text.includes(command));
    assert.doesNotMatch(sent.at(-1).text, /0123456789abcdef|^دليل فرز الرسائل ومراجعة الردود/u);
  }
  assert.equal(sent.length, 3);
  const db = openDb(filename);
  try {
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
    assert.deepEqual(db.prepare("SELECT key FROM settings WHERE key GLOB 'sheets_plan_week:*' OR key GLOB 'sheets_kpi_hold:*'").all(), []);
  } finally { db.close(); }
});

test('plan week previews require direct messages with usable message IDs', async t => {
  const { parsePlanWeekCommand } = require('../src/plan-week-input');
  const text = '/planweek ٤٢ ٢';
  assert.deepEqual(parsePlanWeekCommand({ message_id: 8, text }), { taskId: 42, choice: '2', token: undefined });
  assert.deepEqual(parsePlanWeekCommand({ message_id: 8, text: '/planweek\t٤٢\u00a0٢' }),
    { taskId: 42, choice: '2', token: undefined });
  for (const multiline of ['/planweek\n42 2', '/planweek 42\r\nclear', '/planweek 42 2\u2029abcdef0123456789']) {
    assert.deepEqual(parsePlanWeekCommand({ message_id: 8, text: multiline }), { taskId: null });
  }
  for (const message_id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, undefined]) {
    assert.equal(parsePlanWeekCommand({ message_id, text }), null);
  }
  assert.equal(parsePlanWeekCommand({ message_id: 8, text, forward_origin: { type: 'user' } }), null);
  assert.equal(parsePlanWeekCommand({ message_id: 8, text, forward_date: 1768478400 }), null);

  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'fixture-plan' } };
  const { filename, options } = fixture(t, db => {
    loadTrainers(db, [trainer]);
    db.exec("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES (42,'plan-fixture:42','أرسل التقرير من الأسبوع ٢ إلى الأسبوع ٣','2026-01-14T10:00:00Z','a','request','recorded',42)");
    db.exec("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (42,'a','تقرير تجريبي','2026-01-15T15:00:00Z')");
  });
  const replies = [];
  const command = (message_id, metadata = {}, current = trainer) => run({ ...options, trainers: [current],
    update: { message: { message_id, text, chat: { id: 7, type: 'private' }, from: { id: 7 }, ...metadata } },
    api: {
      async send(reply) { replies.push(reply); },
      async upload() { assert.fail('preview must not upload'); },
      sheets: {
        async read() { assert.fail('preview must not open a workbook'); },
        async write() { assert.fail('preview must not write to a workbook'); },
      },
    },
  });
  const unlinkedTrainer = { ...trainer, google_sheets: {} };
  await command(8, { forward_date: 1768478400 }, unlinkedTrainer);
  await command(0, {}, unlinkedTrainer);
  assert.deepEqual(replies, []);
  await command(9);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /\/planweek 42 2 [a-f0-9]{16}/u);
  const db = openDb(filename);
  try {
    assert.deepEqual(db.prepare("SELECT key FROM settings WHERE key GLOB 'sheets_plan_week:*'").all(), []);
    assert.equal(db.prepare('SELECT due_at FROM tasks WHERE id=42').get().due_at, '2026-01-15T15:00:00Z');
  } finally { db.close(); }
});

for (const { command, prefix, failure, status, error } of [
  { command: '/help', prefix: 'help', failure: 'missing receipt', error: /missing or invalid message ID/u },
  { command: '/sync ٢٠٢٦-١٢', prefix: 'sync_report', failure: 'gateway error', status: 502, error: /HTTP 502/u },
  { command: '/sync ٢٠٢٦-١٢', prefix: 'sync_report', failure: 'request timeout', status: 408, error: /HTTP 408/u },
]) test(`${command} does not replay the same reply after a ${failure}`, async t => {
  const { request, filename } = fixture(t, db => {
    db.prepare("INSERT INTO settings(key,value) VALUES(?,'1')").run(prefix + ':7:31');
  });
  const read = id => {
    const db = openDb(filename);
    try { return db.prepare('SELECT value FROM settings WHERE key=?').get(prefix + ':7:' + id)?.value; }
    finally { db.close(); }
  };
  const replies = [];
  let duringSend;
  const api = { ...telegramApi({ helpers: { async httpRequest({ url, body }) {
    assert.match(url, /\/sendMessage$/u);
    const id = body.reply_parameters?.message_id;
    replies.push(id);
    if (replies.length === 1) {
      duringSend = read(id);
      return status ? { statusCode: status, body: null }
        : { statusCode: 200, body: { ok: true, result: { chat: { id: 7 } } } };
    }
    return { statusCode: 200, body: { ok: true, result: { message_id: 101, chat: { id: 7 } } } };
  } } }, { accessToken: 'fixture' }, '7'), async upload() { assert.fail('command must not upload'); } };

  await request(command, api, 31);
  assert.deepEqual(replies, [], 'a completed existing receipt is respected');
  await assert.rejects(request(command, api, 32), error);
  await request(command, api, 32);
  assert.deepEqual(replies, [32], 'same command cannot send a possibly delivered reply twice');
  assert.equal(duringSend, 'unconfirmed');
  assert.equal(read(32), 'unconfirmed', 'keep only status, never reply content');
  await request(command, api, 33);
  await request(command, api, 33);
  assert.deepEqual(replies, [32, 33], 'a fresh request can still be answered');
  assert.equal(read(33), '1');
});

test('a forwarded /help is archived instead of running the command', async t => {
  const { options, filename } = fixture(t);
  const cards = [];
  await run({ ...options, update: { message: { message_id: 8, chat: { id: 7, type: 'private' },
    from: { id: 7 }, text: '/help', date: 1768478400,
    forward_origin: { type: 'hidden_user', sender_user_name: 'مدرب تجريبي' },
  } }, api: { async card(id, view) { cards.push(view.text); return id ?? 101; },
    async send() { assert.fail('forwarded command must not run'); }, async upload() {},
  } });
  assert.match(cards[0], /\/help/u);
  const db = openDb(filename);
  try { assert.equal(db.prepare('SELECT original_text FROM messages').get().original_text, '/help'); }
  finally { db.close(); }
});

test('n8n /sync reports a reminder that lacked a usable Telegram confirmation', async t => {
  let wall = Date.parse('2026-01-15T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const { request, options } = fixture(t, db => db.exec("INSERT INTO trainers(id,name) VALUES ('a','Synthetic trainer'); " +
    "INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (811,'a','private fixture','2026-01-15T11:30:00Z')"));
  const attempts = [], reports = [];
  const api = { ...telegramApi({ helpers: { async httpRequest({ url, body }) {
    assert.equal(url.split('/').at(-1), 'sendMessage');
    if (body.text.startsWith('فات موعد')) {
      attempts.push(body.text);
      if (attempts.length === 1) return { statusCode: 200, body: { ok: true, result: { chat: { id: 7 } } } };
    } else reports.push(body.text);
    return { statusCode: 200, body: { ok: true, result: { message_id: 101, chat: { id: 7 } } } };
  } } }, { accessToken: 'synthetic' }, '7'), async upload() { assert.fail('fixture must not upload'); } };
  await assert.rejects(run({ ...options, api }), /تعذّر إرسال بعض التذكيرات/u);
  await request('/sync', api, 88);
  assert.match(reports[0], /محاولات تذكير بلا تأكيد وصول: 1/u);
  assert.match(reports[0], /\/pending محاولات التذكير/u);
  assert.doesNotMatch(reports[0], /private|تعذّر قراءة تأكيد تذكير محفوظ|#811/u);
  assert.equal(attempts.length, 1);
  wall += 60_000;
  await run({ ...options, api, now: new Date(wall) });
  await request('/sync', api, 89);
  assert.doesNotMatch(reports[1], /محاولات تذكير بلا تأكيد وصول/u);
  assert.equal(attempts.length, 2);
});

test('/pending محاولات التذكير matches the private sync count and pages only current attempts', async t => {
  let now = Date.parse('2026-01-15T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const { options, request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias,active) VALUES ('a','أحمد','أحمد',0),('b','سمير','سمير',1)");
    const due = '2026-01-15T10:00:00.000Z';
    const insert = db.prepare('INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reminder_for) VALUES (?,?,?,?,?,?)');
    const attempt = db.prepare('INSERT INTO reminder_unconfirmed(task_id,deadline) VALUES (?,?)');
    for (let id = 1; id <= 23; id++) {
      insert.run(id, id < 23 ? 'a' : 'b', 'hidden task', 'waiting', '2026-01-15T12:00:00+02:00', id === 1 ? 'hidden invalid receipt' : null);
      attempt.run(id, due);
    }
    insert.run(24, 'a', 'hidden receipt-only task', 'waiting', due, 'hidden invalid receipt');
    insert.run(25, 'a', 'hidden stale attempt', 'waiting', '2026-01-16T10:00:00Z', null);
    insert.run(26, 'a', 'hidden closed task', 'done', due, null);
    insert.run(27, 'a', 'hidden confirmed task', 'waiting', due, due);
    insert.run(28, 'a', 'hidden pending task', 'waiting', due, null);
    for (const id of [25, 26, 27]) attempt.run(id, due);
  });
  const reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('review must not deliver a card'); },
    async upload() { assert.fail('review must not upload'); } };
  const command = '/pending محاولات التذكير';
  await request(command, api, 100, 99);
  await request(command, api, 100, 7, 'group');
  assert.deepEqual(reports, []);
  await request(command + ' #أحمد', api, 100);
  await request(command + ' #أحمد', api, 100);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /تكليفات لها محاولة تذكير بلا تأكيد وصول: 22/u);
  assert.match(reports[0], /للمتابعة: \/pending محاولات التذكير بعد 20 id a/u);
  assert.ok(reports[0].length <= 4096);
  assert.equal(reports[0].match(/لمراجعة روابط الطلبات: \/pending روابط الطلبات id a$/gmu)?.length, 1);
  await request(command + ' بعد ٢٠ id a', api, 101);
  await request(command + ' بعد 20', api, 102);
  const ids = text => [...text.matchAll(/#(\d+) · رابط الطلب غير صالح/gu)].map(match => Number(match[1]));
  assert.deepEqual(ids(reports[1]), [21, 22]);
  assert.match(reports[1], /لمراجعة روابط الطلبات: \/pending روابط الطلبات id a$/u);
  assert.deepEqual(ids(reports[2]), [21, 22, 23]);
  assert.match(reports[2], /لمراجعة روابط الطلبات: \/pending روابط الطلبات$/u);
  await request('/sync', api, 103);
  assert.match(reports[3], /محاولات تذكير بلا تأكيد وصول: 23/u);
  assert.match(reports[3], /تعذّر قراءة تأكيد تذكير محفوظ: 2/u);
  await request('/pending تأكيد التذكيرات', api, 104);
  assert.deepEqual(ids(reports[4]), [1, 24]);
  await request(command + ' بعد ٢٣ #أحمد', api, 109);
  assert.match(reports.at(-1), /رقم المتابعة غير متاح[^\n]+الأمر \/pending محاولات التذكير id a/u);
  assert.deepEqual(ids(reports.at(-1)), []);
  assert.ok(reports.every(text => !text.includes('hidden')));
  const db = openDb(filename);
  try {
    assert.equal(db.prepare('SELECT count(*) AS total FROM reminder_unconfirmed').get().total, 26);
    assert.equal(db.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for, 'hidden invalid receipt');
    const rows = () => [db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare('SELECT * FROM reminder_unconfirmed ORDER BY task_id').all()];
    const baseline = rows();
    const pause = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('scheduled_telegram_throttle',?)");
    const until = now + 61_000;
    const sendAt = (instant, text, id) => {
      options.now = new Date(now = instant);
      return request(text, api, id);
    };
    pause.run(JSON.stringify({ until, attempts: 1 }));
    await sendAt(until - 1, command + ' id a', 105);
    assert.match(reports.at(-1), /وقت إعداد القائمة، كانت مهلة Telegram حتى نحو 2026-01-15 14:02 بتوقيت القدس/u);
    assert.doesNotMatch(reports.at(-1), /سمير|hidden/u);
    await sendAt(until - 1, command + ' بعد 24 id a', 106);
    assert.match(reports.at(-1), /لا توجد تكليفات أخرى/u);
    assert.doesNotMatch(reports.at(-1), /مهلة Telegram/u);
    await sendAt(until, command + ' id a', 107);
    assert.doesNotMatch(reports.at(-1), /مهلة Telegram/u);
    pause.run('hidden malformed pause');
    await sendAt(until, command + ' id b', 108);
    assert.match(reports.at(-1), /الإرسال التلقائي متوقّف لأن مهلة Telegram غير قابلة للقراءة/u);
    assert.doesNotMatch(reports.at(-1), /أُوقف|أحمد|hidden/u);
    assert.deepEqual(rows(), baseline);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='scheduled_telegram_throttle'").get().value, 'hidden malformed pause');
  } finally { db.close(); }
});

test('private reminder review distinguishes the repeated hour without revealing or re-sending a reminder', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سمير','سمير');
    INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
      (3,'a','hidden task one','2025-10-26T01:30:00+03:00','hidden receipt 1'),
      (9,'a','hidden task two','2025-10-26T01:30:00+02:00','hidden receipt 2'),
      (10,'a','hidden normal task','2025-10-27T01:30:00+02:00','hidden receipt 3'),
      (11,'b','hidden other trainer','2025-10-26T01:30:00+02:00','hidden receipt 4');
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id) VALUES
      (3,'fixture:3','hidden archived text','2025-10-25T12:00:00Z','request','recorded','a',3),
      (9,'fixture:9','hidden archived text','2025-10-25T12:00:00Z','request','recorded','a',9),
      (10,'fixture:10','hidden archived text','2025-10-25T12:00:00Z','request','recorded','a',10);
    INSERT INTO reminder_unconfirmed(task_id,deadline) VALUES
      (3,'2025-10-25T22:30:00Z'),(9,'2025-10-25T23:30:00Z'),
      (10,'2025-10-26T23:30:00Z'),(11,'2025-10-25T23:30:00Z');
  `));
  const snapshot = () => {
    const db = openDb(filename);
    try {
      return { tasks: db.prepare('SELECT id,due_at,last_reminder_for FROM tasks ORDER BY id').all(),
        attempts: db.prepare('SELECT task_id,deadline FROM reminder_unconfirmed ORDER BY task_id').all(),
        export: db.prepare("SELECT value FROM settings WHERE key='export_pending'").get() };
    } finally { db.close(); }
  };
  const before = snapshot(), reports = [];
  const api = { async send(text, id) { reports.push({ text, id }); },
    async card() { assert.fail('review must not deliver a card'); },
    async upload() { assert.fail('review must not export'); } };
  const taskLines = report => report.text.split('\n').filter(line => line.startsWith('• /task '));
  for (const [index, view] of ['تأكيد التذكيرات', 'محاولات التذكير'].entries()) {
    const id = 41 + index * 2;
    const command = `/pending ${view}`;
    await request(`${command} #أحمد`, api, id, 99);
    await request(`${command} #أحمد`, api, id);
    await request(`${command} #أحمد`, api, id);
    const report = reports.at(-1);
    assert.equal(report.id, id);
    assert.match(report.text, /: 3 \(بتوقيت القدس\)/u);
    assert.deepEqual(taskLines(report), [
      '• /task 3 · أحمد · 2025-10-26 01:30 (الأولى)',
      '• /task 9 · أحمد · 2025-10-26 01:30 (الثانية)',
      '• /task 10 · أحمد · 2025-10-27 01:30',
    ]);
    assert.doesNotMatch(report.text, /hidden|سمير/u);
    await request(`${command} بعد ٨ id a`, api, id + 1);
    assert.deepEqual(taskLines(reports.at(-1)), taskLines(report).slice(1));
  }
  assert.deepEqual(reports.map(report => report.id), [41, 42, 43, 44]);
  assert.deepEqual(snapshot(), before);
});

test('private reminder and intake queues keep names readable without changing saved trainer names', async t => {
  const raw = 'أحمد\u202E\n\u0001 سالم 👩‍🏫\u2069';
  const { request, filename } = fixture(t, db => {
    db.prepare("INSERT INTO trainers(id,name) VALUES ('a',?),('b',?)").run(raw, '\u2069');
    db.exec(`
      INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reminder_for) VALUES
        (1,'a','synthetic hidden task','waiting','2026-01-15T10:00:00Z','synthetic invalid receipt');
      INSERT INTO reminder_unconfirmed(task_id,deadline) VALUES (1,'2026-01-15T10:00:00Z');
      INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id,draft) VALUES
        (1,'7:1','synthetic task text','2026-01-15T09:00:00Z','request','recorded','a',1,NULL),
        (2,'7:2','synthetic intake text','2026-01-15T09:10:00Z','unknown','pending','a',NULL,NULL),
        (3,'7:3','synthetic correction text','2026-01-15T09:20:00Z','note','recorded','a',NULL,'{"type":"note","trainer_id":"a","task_id":null}'),
        (4,'7:4','synthetic other text','2026-01-15T09:30:00Z','unknown','pending','b',NULL,NULL);`);
  });
  const reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('review must not deliver a card'); },
    async upload() { assert.fail('review must not export'); } };
  for (const [index, command] of ['تأكيد التذكيرات id a','محاولات التذكير id a','فرز id a','تصحيح id a','فرز id b'].entries()) {
    await request('/pending ' + command, api, 80 + index);
  }
  assert.equal(reports.length, 5);
  for (const report of reports.slice(0, 2)) assert.match(report, /\/task 1 · أحمد سالم 👩‍🏫 · 2026-01-15 12:00/u);
  for (const report of reports.slice(2, 4)) assert.match(report, /المدرب المحفوظ: أحمد سالم 👩‍🏫/u);
  assert.match(reports[4], /المدرب المحفوظ: اسم غير متاح/u);
  assert.ok(reports.every(text => !/\p{Bidi_Control}|\u0001|synthetic/u.test(text)));
  const db = openDb(filename);
  try {
    assert.deepEqual(db.prepare('SELECT name FROM trainers ORDER BY id').all().map(row => row.name), [raw, '\u2069']);
    assert.equal(db.prepare('SELECT count(*) AS total FROM reminder_unconfirmed').get().total, 1);
  } finally { db.close(); }
});

test('/sync privately warns about unreadable active reminder receipts without changing delivery', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-01-15T12:00:00Z'));
  const { request, filename } = fixture(t, db => db.exec(
    "INSERT INTO trainers(id,name) VALUES ('a','اسم خاص تجريبي'); " +
    "INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reminder_for) VALUES " +
    "(801,'a','private due','waiting','2026-01-15T10:00:00Z','private receipt'), " +
    "(802,'a','private future','following','2026-01-16T10:00:00Z','2026-02-30T10:00:00Z'), " +
    "(803,'a','private closed','done','2026-01-15T10:00:00Z','private receipt'), " +
    "(804,'a','private invalid deadline','waiting','2026-02-30T10:00:00Z','private receipt'), " +
    "(805,'a','private rescheduled','waiting','2026-01-15T10:00:00Z','2026-01-14T10:00:00Z'), " +
    "(806,'a','private confirmed','waiting','2026-01-15T10:00:00Z','2026-01-15T12:00:00+02:00');"));
  const reports = [];
  const api = { async send(text, id) { reports.push({ text, id }); },
    async card() { assert.fail('/sync must not deliver cards'); },
    async upload() { assert.fail('/sync must not upload'); } };
  await request('/sync', api, 77, 99);
  await request('/sync', api, 77, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/sync', api, 77);
  assert.equal(reports[0].id, 77);
  assert.match(reports[0].text, /تذكيرات مستحقة غير مؤكّدة الإرسال: 2/u);
  assert.match(reports[0].text, /تعذّر قراءة تأكيد تذكير محفوظ: 2/u);
  assert.match(reports[0].text, /\/pending تأكيد التذكيرات/u);
  assert.doesNotMatch(reports[0].text, /private|اسم خاص تجريبي|2026-02-30|#80[1-6]/u);

  const db = openDb(filename);
  try {
    const saved = db.prepare('SELECT last_reminder_for FROM tasks WHERE id BETWEEN 801 AND 802 ORDER BY id').all();
    assert.deepEqual(saved.map(row => row.last_reminder_for), ['private receipt', '2026-02-30T10:00:00Z']);
    db.exec('UPDATE tasks SET last_reminder_for=due_at WHERE id IN (801,802)');
  } finally { db.close(); }
  await request('/sync', api, 78);
  assert.doesNotMatch(reports[1].text, /تعذّر قراءة تأكيد تذكير محفوظ/u);
  assert.match(reports[1].text, /تذكيرات مستحقة لم تُرسل: 1/u);
});

test('/pending تأكيد التذكيرات shows a private paged list without exposing task text or receipts', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias,active) VALUES ('a','أحمد','أحمد',0),('b','سمير','سمير',1)");
    const insert = db.prepare('INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reminder_for) VALUES (?,?,?,?,?,?)');
    for (let id = 1; id <= 22; id++) insert.run(id, 'a', 'hidden task text', 'waiting', '2026-01-16T10:00:00Z', 'hidden receipt');
    insert.run(23, 'b', 'hidden task text', 'following', '2026-01-14T10:00:00Z', '2026-02-30T10:00:00Z');
    insert.run(24, 'a', 'closed fixture', 'done', '2026-01-14T10:00:00Z', 'hidden receipt');
    insert.run(25, 'a', 'rescheduled fixture', 'waiting', '2026-01-15T10:00:00Z', '2026-01-14T10:00:00Z');
    insert.run(26, 'a', 'bad deadline fixture', 'waiting', '2026-02-30T10:00:00Z', 'hidden receipt');
    insert.run(27, 'a', 'untouched fixture', 'waiting', '2026-01-15T10:00:00Z', null);
    const link = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id)
      VALUES (?,?,'hidden archived text','2026-01-14T09:00:00Z','request','recorded',?,?)`);
    for (let id = 1; id <= 23; id++) if (id !== 21) link.run(id, 'fixture:' + id, id === 22 || id === 23 ? 'b' : 'a', id);
  });
  const replies = [];
  const api = { async send(text, id) { replies.push({ text, id }); },
    async card() { assert.fail('receipt report must not deliver cards'); },
    async upload() { assert.fail('receipt report must not upload'); } };
  const command = '/pending تأكيد التذكيرات';
  await request(command, api, 91, 99);
  await request(command, api, 91, 7, 'group');
  assert.deepEqual(replies, []);
  await request(command + ' #أحمد', api, 91);
  await request(command + ' #أحمد', api, 91);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 91);
  assert.match(replies[0].text, /تكليفات تحتاج مراجعة تأكيد التذكير: 22/u);
  assert.match(replies[0].text, /\/task 1 · أحمد · 2026-01-16/u);
  assert.match(replies[0].text, /\/task 20 · أحمد/u);
  assert.match(replies[0].text, /للمتابعة: \/pending تأكيد التذكيرات بعد 20 id a/u);
  assert.doesNotMatch(replies[0].text, /hidden|سمير|\/task 2[1-7]\b/u);
  assert.ok(replies[0].text.length <= 4096);
  assert.doesNotMatch(replies[0].text, /روابط الطلبات/u, 'a broken look-ahead row cannot affect this page');
  await request(command + ' بعد ٢٠ id a', api, 92);
  assert.deepEqual([...replies[1].text.matchAll(/\/task (\d+) ·/gu)].map(match => Number(match[1])), []);
  assert.match(replies[1].text, /#21 · رابط الطلب غير صالح/u);
  assert.match(replies[1].text, /#22 · رابط الطلب غير صالح/u);
  const scopedReview = replies[1].text.match(/\/pending روابط الطلبات id a$/u)?.[0];
  assert.ok(scopedReview);
  await request(command + ' بعد 20', api, 93);
  assert.match(replies[2].text, /مراجعة تأكيد التذكير: 23/u);
  assert.deepEqual([...replies[2].text.matchAll(/\/task (\d+) ·/gu)].map(match => Number(match[1])), [23]);
  assert.doesNotMatch(replies[2].text, /hidden|2026-02-30/u);
  assert.match(replies[2].text, /لمراجعة روابط الطلبات: \/pending روابط الطلبات$/u);
  await request(scopedReview, api, 94);
  assert.match(replies[3].text, /#21 · الطلب الأصلي غير موجود/u);
  assert.match(replies[3].text, /#22 · المدرّب في الأرشيف لا يطابق التكليف/u);
  assert.doesNotMatch(replies[3].text, /سمير|hidden|#23/u);
  await request(command + ' بعد 22 id a', api, 95);
  assert.doesNotMatch(replies[4].text, /روابط الطلبات/u, 'no shortcut on an empty page');
  await request(command + ' بعد ٢٣ id a', api, 96);
  assert.match(replies.at(-1).text, /رقم المتابعة غير متاح[^\n]+الأمر \/pending تأكيد التذكيرات id a/u);
  assert.doesNotMatch(replies.at(-1).text, /سمير|#23|\/task/u);
  await request(command + ' بعد ٩٩ id a', api, 97);
  assert.match(replies.at(-1).text, /لا توجد تكليفات أخرى بعد هذا الرقم/u);
  assert.doesNotMatch(replies.at(-1).text, /رقم المتابعة غير متاح/u);
  const db = openDb(filename);
  try { assert.equal(db.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for, 'hidden receipt'); }
  finally { db.close(); }
});

test('/sync separates intake, reply review, and saved corrections from undelivered Telegram cards', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','اسم خاص تجريبي');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,card_id,pending_view,draft) VALUES
      (1,'fixture:1','private intake','2026-01-15T10:00:00Z',NULL,'request','pending',101,NULL,NULL),
      (2,'fixture:2','private unknown','2026-01-15T10:01:00Z','a','unknown','pending',102,NULL,NULL),
      (3,'fixture:3','private review','2026-01-15T10:02:00Z','a','reply','pending',103,NULL,NULL),
      (4,'fixture:4','private recorded','2026-01-15T10:03:00Z','a','note','recorded',NULL,'{}',NULL),
      (5,'fixture:5','private excluded','2026-01-15T10:04:00Z','a','reply','excluded',105,NULL,NULL),
      (6,'fixture:6','private draft','2026-01-15T10:05:00Z','a','reply','pending',106,NULL,'{}');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const inbox = [];
  const api = { async send(text, replyTo) { inbox.push({ text, replyTo }); },
    async card() { assert.fail('/sync must not deliver cards'); },
    async upload() { assert.fail('/sync must not upload'); } };
  await request('/sync', api, 51, 99);
  await request('/sync', api, 51, 7, 'group');
  assert.deepEqual(inbox, []);
  await request('/sync', api, 51);
  assert.equal(inbox[0].replyTo, 51);
  assert.match(inbox[0].text, /بطاقات بانتظار الإرسال: 1[^]*لعرض البطاقات بانتظار الإرسال أو التحديث: \/pending بطاقات/u);
  assert.match(inbox[0].text, /بانتظار قرار المنسّق\nرسائل بانتظار الفرز: 2 · \/pending فرز\nمنها بلا مدرّب: 1 · \/pending فرز بلا مدرب\nردود بانتظار تأكيد الربط: 1 · \/pending مراجعة/u);
  assert.match(inbox[0].text, /مسودّات تصحيح معلّقة: 1 · \/pending تصحيح/u);
  assert.doesNotMatch(inbox[0].text, /private |اسم خاص تجريبي/u);
  await request('/sync ٢٠٢٦-٠١ id a', api, 54);
  assert.match(inbox.at(-1).text, /بانتظار قرار المنسّق \(كلّ المدرّبين\)[^]*منها بلا مدرّب: 1 · \/pending فرز بلا مدرب/u);
  const db = openDb(filename);
  try {
    assert.equal(db.prepare("SELECT count(*) AS total FROM messages WHERE review='pending'").get().total, 4);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
    db.exec("UPDATE messages SET trainer_id='a',type='note',review='recorded' WHERE id=1; UPDATE messages SET review='excluded' WHERE id=3");
  } finally { db.close(); }
  await request('/sync', api, 55);
  assert.match(inbox.at(-1).text, /رسائل بانتظار الفرز: 1 · \/pending فرز/u);
  assert.doesNotMatch(inbox.at(-1).text, /منها بلا مدرّب|\/pending فرز بلا مدرب/u);
  const lastIntake = openDb(filename);
  try { lastIntake.exec("UPDATE messages SET type='note',review='recorded' WHERE id=2"); }
  finally { lastIntake.close(); }
  await request('/sync', api, 52);
  assert.match(inbox.at(-1).text, /بطاقات بانتظار الإرسال: 1/u);
  assert.match(inbox.at(-1).text, /مسودّات تصحيح معلّقة: 1 · \/pending تصحيح/u);
  assert.doesNotMatch(inbox.at(-1).text, /رسائل بانتظار الفرز|ردود بانتظار تأكيد الربط/u);
  const resolved = openDb(filename);
  try { resolved.exec("UPDATE messages SET draft=NULL,review='excluded' WHERE id=6"); }
  finally { resolved.close(); }
  await request('/sync', api, 53);
  assert.match(inbox.at(-1).text, /بطاقات بانتظار الإرسال: 1/u);
  assert.doesNotMatch(inbox.at(-1).text, /بانتظار قرار المنسّق/u);
});

test('/sync distinguishes unreadable OneDrive attempts from earlier and current attempts', async t => {
  const { request, filename } = fixture(t, db => db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','3')"));
  const pages = [];
  const api = { async send(text) { pages.push(text); }, async upload() { assert.fail('no provider action'); },
    async card() { assert.fail('no card action'); } };
  const diagnostic = /تعذّر قراءة نتيجة محاولة الرفع المحفوظة في OneDrive/u;
  const report = async (id, value) => {
    const db = openDb(filename);
    try {
      if (value !== undefined) db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('export_last_issue',?)").run(value);
      await request('/sync', api, id);
      assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '3');
      assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_last_issue'").get()?.value, value);
      assert.doesNotMatch(pages.at(-1), /private fixture/u);
      return pages.at(-1);
    } finally { db.close(); }
  };
  const waitingForArchive = /ينتظر تأكيد رفع الأرشيف/u;
  assert.doesNotMatch(await report(211), diagnostic);
  assert.match(await report(212, '{private fixture'), diagnostic);
  assert.match(await report(213, JSON.stringify({ generation: '3', file: 'archive', status: 'private fixture' })), diagnostic);
  const older = await report(214, JSON.stringify({ generation: '2', file: 'archive', status: 403 }));
  assert.doesNotMatch(older, /HTTP 403|تعذّر قراءة نتيجة محاولة الرفع/u);
  assert.doesNotMatch(older, waitingForArchive);
  assert.doesNotMatch(await report(216, JSON.stringify({ generation: '2', file: 'archive', status: null, unconfirmed: true })), waitingForArchive);
  const current = await report(215, JSON.stringify({ generation: '3', file: 'archive', status: null, unconfirmed: true }));
  assert.match(current, /ملف الأرشيف: لم يصل تأكيد الرفع/u);
  assert.doesNotMatch(current, diagnostic);
  assert.match(current, waitingForArchive);
});

test('the delivery queue shows unsent cards and pending updates without retrying them', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','اسم خاص');
    WITH RECURSIVE records(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM records WHERE id<22)
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,card_id,pending_view)
      SELECT id,'fixture:'||id,'نص خاص','2026-01-15T10:00:00Z','a','note','recorded',
        CASE WHEN id<>1 THEN id+100 END, CASE WHEN id<22 THEN '{}' END FROM records;
    INSERT INTO tasks(id,trainer_id,title) VALUES (2,'a','عنوان خاص');
    UPDATE messages SET type='request',task_id=2 WHERE id=2;
    UPDATE messages SET type='reply',review='pending' WHERE id=3;
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const reports = [];
  const api = { async send(text, replyTo) { reports.push({ text, replyTo }); },
    async card() { assert.fail('the report must not retry a card'); },
    async upload() { assert.fail('the report must not export'); } };
  const ids = report => [...report.matchAll(/• رسالة #(\d+)/gu)].map(match => Number(match[1]));
  await request('/pending بطاقات', api, 51, 99);
  await request('/pending بطاقات', api, 51, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/pending بطاقات', api, 51);
  await request('/pending بطاقات', api, 51);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].replyTo, 51);
  assert.match(reports[0].text, /بطاقات بانتظار الإرسال أو التحديث: 21/u);
  assert.match(reports[0].text, /رسالة #1 · لم تُرسل بعد · \/card 1/u);
  assert.match(reports[0].text, /رسالة #2 · تحديث معلّق · \/task 2/u);
  assert.match(reports[0].text, /رسالة #3 · تحديث معلّق · \/review 3/u);
  assert.match(reports[0].text, /\/pending بطاقات بعد 20/u);
  assert.deepEqual(ids(reports[0].text), Array.from({ length: 20 }, (_, i) => i + 1));
  const db = openDb(filename);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages WHERE pending_view IS NOT NULL').get().n, 21);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
    db.exec('UPDATE messages SET pending_view=NULL WHERE id=20');
  } finally { db.close(); }
  await request('/pending بطاقات بعد ٢٠', api, 52);
  assert.deepEqual(ids(reports[1].text), [21]);
  await request('/pending بطاقات بعد ٢٢', api, 53);
  assert.match(reports[2].text, /لا توجد بطاقات أخرى بعد هذا الرقم/u);
  assert.ok(reports.every(({ text }) => !/نص خاص|اسم خاص|عنوان خاص|fixture:/u.test(text)));
});

test('the private card queue distinguishes an unclear initial delivery from a rejection or failed edit', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,pending_view) VALUES
      (1,'fixture:1','نص خاص تجريبي ١','2026-01-15T10:00:00Z','note','recorded',NULL,'{}'),
      (2,'fixture:2','نص خاص تجريبي ٢','2026-01-15T10:01:00Z','note','recorded',NULL,'{}'),
      (3,'fixture:3','نص خاص تجريبي ٣','2026-01-15T10:02:00Z','note','recorded',103,'{}');`));
  const { deliverCard } = require('../src/bot');
  const card = async (id, operation, response) => {
    const db = openDb(filename);
    try {
      return await deliverCard(db, telegramApi({ helpers: { async httpRequest({ url }) {
        assert.equal(url.split('/').at(-1), operation);
        return response;
      } } }, { accessToken: 'fixture' }, '7'), id);
    } finally { db.close(); }
  };
  const unreadableReceipt = { statusCode: 200, body: { ok: true, result: { chat: { id: 7 } } } };
  const rejection = { statusCode: 403, body: { ok: false } };
  await assert.rejects(card(1, 'sendMessage', unreadableReceipt), /missing or invalid message ID/u);
  await assert.rejects(card(2, 'sendMessage', rejection), /HTTP 403/u);
  await assert.rejects(card(3, 'editMessageText', { statusCode: 502, body: null }), /HTTP 502/u);
  await assert.rejects(card(1, 'sendMessage', rejection), /HTTP 403/u);

  const reports = [];
  const api = {
    async send(text) { reports.push(text); },
    async card() { assert.fail('the private list must not retry cards'); },
    async upload() { assert.fail('the private list must not export'); },
  };
  await request('/pending بطاقات', api, 61, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/pending بطاقات', api, 61);
  assert.match(reports[0], /رسالة #1 · لم يتأكّد وصول البطاقة · \/card 1/u);
  assert.match(reports[0], /رسالة #2 · لم تُرسل بعد · \/card 2/u);
  assert.match(reports[0], /رسالة #3 · تحديث معلّق · \/card 3/u);
  assert.doesNotMatch(reports[0], /نص خاص|fixture:/u);
  await request('/sync', api, 65);
  assert.match(reports.at(-1), /بطاقات جديدة بلا تأكيد وصول: 1[^\n]*\/pending بطاقات بلا تأكيد/u);

  await request('/card 1', { ...api, async card(previous) {
    assert.equal(previous, null);
    return 201;
  } }, 62);
  await request('/pending بطاقات', api, 63);
  assert.doesNotMatch(reports.at(-1), /رسالة #1|لم يتأكّد وصول البطاقة/u);
  assert.match(reports.at(-1), /رسالة #2 · لم تُرسل بعد/u);
  await request('/sync', api, 66);
  assert.doesNotMatch(reports.at(-1), /بطاقات جديدة بلا تأكيد وصول/u);
  await request('/pending بطاقات بلا تأكيد', api, 67);
  assert.match(reports.at(-1), /لا توجد بطاقات جديدة بلا تأكيد وصول/u);
  const db = openDb(filename);
  try {
    assert.deepEqual({ ...db.prepare('SELECT card_id,pending_view,card_creation_unconfirmed FROM messages WHERE id=1').get() },
      { card_id: 201, pending_view: null, card_creation_unconfirmed: 0 });
  } finally { db.close(); }
});

test('/sync separates inconsistent card records from real delivery uncertainty', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,pending_view,card_creation_unconfirmed) VALUES
      (301,'fixture:301','private synthetic body','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',1),
      (302,'fixture:302','private synthetic body','2026-01-15T10:00:00Z','note','recorded',NULL,NULL,1),
      (303,'fixture:303','private synthetic body','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',2),
      (304,'fixture:304','private synthetic body','2026-01-15T10:00:00Z','note','recorded',901,'{}',1),
      (305,'fixture:305','private synthetic body','2026-01-15T10:00:00Z','note','recorded',902,'{}',0),
      (306,'fixture:306','private synthetic body','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',0);
  `));
  const read = () => {
    const db = openDb(filename);
    try {
      return db.prepare('SELECT id,card_id,pending_view,card_creation_unconfirmed FROM messages ORDER BY id').all();
    } finally { db.close(); }
  };
  const before = read(), inbox = [];
  await request('/sync', {
    async send(text) { inbox.push(text); },
    async card() { assert.fail('status must not deliver a card'); },
    async upload() { assert.fail('status must not export'); },
  }, 69);
  assert.equal(inbox.length, 1);
  assert.match(inbox[0], /سجلّات إرسال بطاقات غير متّسقة: 3/u);
  assert.match(inbox[0], /بطاقات جديدة بلا تأكيد وصول: 1/u);
  assert.match(inbox[0], /راجع المحادثة الخاصة والنسخة الاحتياطية/u);
  assert.doesNotMatch(inbox[0], /private synthetic body|fixture:|\b30[1-6]\b|\b90[12]\b/u);
  assert.ok(inbox[0].length <= 4096);
  assert.deepEqual(read(), before);
});

test('invalid saved card IDs remain diagnostic, never definite new sends or update links', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,pending_view) VALUES
      (80,'fixture:80','نص خاص','2026-01-15T10:00:00Z','note','recorded',0,'{}'),
      (81,'fixture:81','نص خاص','2026-01-15T10:00:00Z','note','recorded',9007199254740993,'{}'),
      (82,'fixture:82','نص خاص','2026-01-15T10:00:00Z','note','recorded','private-invalid-id','{}'),
      (83,'fixture:83','نص خاص','2026-01-15T10:00:00Z','note','recorded',NULL,'{}'),
      (84,'fixture:84','نص خاص','2026-01-15T10:00:00Z','note','recorded',184,'{}'),
      (85,'fixture:85','نص خاص','2026-01-15T10:00:00Z','note','recorded',-9,NULL);`));
  const read = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT id,CAST(card_id AS TEXT) AS saved,pending_view FROM messages WHERE message_key LIKE 'fixture:%' ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = read(), reports = [];
  const api = { async send(text) { reports.push(text); }, async card() { assert.fail('must not send cards'); },
    async upload() { assert.fail('must not export'); } };
  await request('/sync', api, 90);
  assert.match(reports[0], /سجلّات فيها رقم بطاقة غير صالح: 4/u);
  assert.doesNotMatch(reports[0], /بطاقات جديدة بلا تأكيد وصول|• رسالة #/u);
  await request('/pending بطاقات', api, 91);
  for (const id of [80,81,82]) {
    const line = reports[1].split('\n').find(s => s.startsWith('• رسالة #' + id + ' '));
    assert.ok(line?.includes('رقم البطاقة غير صالح'));
    assert.doesNotMatch(line, /\/card|لم تُرسل بعد|تحديث معلّق/u);
  }
  await request('/pending بطاقات جديدة', api, 92);
  assert.deepEqual([...reports[2].matchAll(/• رسالة #(\d+)/gu)].map(m => Number(m[1])), [83]);
  await request('/pending بطاقات تحديث', api, 93);
  assert.deepEqual([...reports[3].matchAll(/• رسالة #(\d+)/gu)].map(m => Number(m[1])), [84]);
  assert.ok(reports.every(s => !/نص خاص|private-invalid-id|9007199254740993/u.test(s)));
  assert.deepEqual(read(), before);
});

test('invalid card queue paginates only pending malformed bindings without shortcuts to resend', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,active) VALUES ('a','أحمد',1),('old','مدرب سابق',0);
    WITH RECURSIVE samples(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM samples WHERE id<46)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_id)
    SELECT id,'fixture:'||id,'محتوى خاص','2026-01-15T10:00:00Z',
      CASE WHEN id<45 AND id%2=0 THEN 'a' WHEN id<45 THEN 'old' END,
      'note','recorded',CASE WHEN id<46 THEN '{}' END,'synthetic-invalid-'||id FROM samples;`));
  options.trainers = [{ id: 'a', name: 'أحمد' }];
  const reports = [];
  const api = { async send(text) { reports.push(text); }, async card() { assert.fail('must not send cards'); },
    async upload() { assert.fail('must not export'); } };
  const read = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT id,card_id,pending_view FROM messages WHERE message_key LIKE 'fixture:%' ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = read(), last = () => reports.at(-1);
  const ids = () => [...last().matchAll(/• رسالة #(\d+)/gu)].map(m => Number(m[1]));
  await request('/pending بطاقات أرقام تالفة id a', api, 80, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/sync', api, 81);
  assert.match(last(), /سجلّات فيها رقم بطاقة غير صالح: 46/u);
  assert.ok(last().includes('بطاقات معلّقة بأرقام غير صالحة: 45. للمراجعة: /pending بطاقات أرقام تالفة'));
  await request('/pending بطاقات أرقام تالفة #أحمد', api, 82);
  assert.match(last(), /بطاقات معلّقة بأرقام غير صالحة: 22/u);
  assert.deepEqual(ids(), Array.from({ length: 20 }, (_, i) => (i+1)*2));
  assert.ok(last().includes('/pending بطاقات أرقام تالفة بعد 40 id a'));
  await request('/pending بطاقات أرقام تالفة بعد ٤٠ id a', api, 83);
  assert.deepEqual(ids(), [42,44]);
  await request('/pending بطاقات أرقام تالفة بلا مدرب', api, 84);
  assert.deepEqual(ids(), [45]);
  await request('/pending بطاقات أرقام تالفة #مدرب سابق', api, 85);
  assert.deepEqual(ids(), Array.from({ length: 20 }, (_, i) => i*2+1));
  await request('/pending بطاقات أرقام تالفة بعد ٤١ id a', api, 86);
  assert.match(last(), /رقم المتابعة غير متاح/u);
  assert.deepEqual(ids(), []);
  assert.ok(reports.every(text => !/محتوى خاص|synthetic-invalid-|fixture:|\/card \d+/u.test(text)));
  assert.deepEqual(read(), before);
});

test('manual lookup and scheduled delivery leave invalid card bindings untouched and send healthy cards', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,pending_view) VALUES
      (80,'fixture:80','رسالة تالفة','2026-01-15T10:00:00Z','note','recorded',0,'{}'),
      (81,'fixture:81','رسالة تالفة','2026-01-15T10:00:00Z','note','recorded',9007199254740993,'{}'),
      (82,'fixture:82','رسالة تالفة','2026-01-15T10:00:00Z','note','recorded','private-id','{}'),
      (83,'fixture:83','بطاقة سليمة جديدة','2026-01-15T10:00:00Z','note','recorded',NULL,'{}'),
      (84,'fixture:84','بطاقة سليمة للتحديث','2026-01-15T10:00:00Z','note','recorded',184,'{}');`));
  const read = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT id, CAST(card_id AS TEXT) AS saved, pending_view, card_creation_unconfirmed, revision FROM messages WHERE id BETWEEN 80 AND 84 ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = read(), notices = [], cards = [];
  const api = {
    async send(text) { notices.push(text); },
    async card(id, card) {
      cards.push([id, card.text]);
      assert.match(card.text, /بطاقة سليمة/u);
      return id ?? 183;
    },
    async upload() {},
  };
  await request('/card 81', api, 90, 7, 'group');
  assert.deepEqual(notices, []);
  for (const [i, id] of [80,81,82].entries()) {
    await request('/card '+id, api, 91+i);
    assert.match(notices.at(-1), /رقمها المحفوظ غير صالح/u);
  }
  assert.ok(notices.every(text => !/9007199254740993|private-id|رسالة تالفة/u.test(text)));
  assert.deepEqual(cards, []);
  assert.deepEqual(read(), before);
  await run({ ...options, api });
  await run({ ...options, api });
  assert.deepEqual(cards.map(([id]) => id), [null,184]);
  const after = read();
  assert.deepEqual(after.slice(0,3), before.slice(0,3));
  assert.deepEqual(after.slice(3).map(row => [row.saved,row.pending_view]), [['183',null],['184',null]]);
});

test('review, intake and correction reports survive damaged card bindings without opening them', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تكليف تجريبي','2026-01-15T15:00:00Z');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id,outcome,card_id,card_creation_unconfirmed,draft) VALUES
      (1,'fixture:1','طلب خاص','2026-01-15T10:00:00Z','a','request','recorded',1,NULL,NULL,101,0,NULL),
      (80,'fixture:80','رد خاص','2026-01-15T10:01:00Z','a','reply','pending',NULL,1,'followup',NULL,9007199254740993,NULL),
      (81,'fixture:81','رد خاص','2026-01-15T10:02:00Z','a','reply','pending',NULL,1,'followup',181,0,NULL),
      (82,'fixture:82','فرز خاص','2026-01-15T10:03:00Z',NULL,'unknown','pending',NULL,NULL,NULL,9007199254740992,0,NULL),
      (83,'fixture:83','فرز خاص','2026-01-15T10:04:00Z',NULL,'unknown','pending',NULL,NULL,NULL,NULL,0,NULL),
      (84,'fixture:84','تصحيح خاص','2026-01-15T10:05:00Z','a','note','recorded',NULL,NULL,NULL,184,2,'{}'),
      (85,'fixture:85','تصحيح خاص','2026-01-15T10:06:00Z','a','note','recorded',NULL,NULL,NULL,185,0,'{}');`));
  options.trainers = [{ id: 'a', name: 'أحمد' }];
  const reports = [], api = { async send(text) { reports.push(text); },
    async card() { assert.fail('read-only list'); }, async upload() { assert.fail('read-only list'); } };
  const read = () => {
    const db=openDb(filename);
    try { return db.prepare("SELECT id,CAST(card_id AS TEXT) AS binding,CAST(card_creation_unconfirmed AS TEXT) AS marker,pending_view,draft FROM messages ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = read(), last = () => reports.at(-1);
  for (const [i,[command,bad,good,shortcut]] of [
    ['/pending مراجعة',80,81,'/review'],
    ['/pending فرز',82,83,'/intake'],
    ['/pending تصحيح',84,85,'/correction']
  ].entries()) {
    await request(command,api,90+i);
    assert.match(last(), new RegExp('رسالة #'+bad+'[^\n]+البطاقة موقوفة بسبب سجلّ وصول أو رقم غير صالح','u'));
    assert.ok(last().includes(shortcut+' '+good));
    assert.ok(!last().includes(shortcut+' '+bad));
  }
  await request('/pending رد مقترح', api, 93);
  assert.ok(last().includes('/review 81'));
  assert.doesNotMatch(last(), /\/review 80/u);
  assert.ok(reports.every(text => !/900719925474099[23]|رد خاص|فرز خاص|تصحيح خاص|fixture:/u.test(text)));
  assert.deepEqual(read(), before);
});

test('pending card reports safely list inconsistent receipt markers and keep trainer scope', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,active) VALUES ('a','أحمد',1),('old','مدرب سابق',0);
    WITH RECURSIVE samples(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM samples WHERE id<46)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_creation_unconfirmed)
    SELECT id,'fixture:'||id,'محتوى خاص','2026-01-15T10:00:00Z',
      CASE WHEN id<45 AND id%2=0 THEN 'a' WHEN id<45 THEN 'old' END,
      'note','recorded',CASE WHEN id<46 THEN '{}' END, CASE WHEN id=2 THEN 9007199254740993 ELSE 2 END FROM samples;
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_creation_unconfirmed)
      VALUES(47,'fixture:47','محتوى خاص','2026-01-15T10:00:00Z','a','note','recorded','{}',1);`));
  options.trainers = [{ id: 'a', name: 'أحمد' }];
  const reports = [], api = { async send(text) { reports.push(text); },
    async card() { assert.fail('report must not deliver'); }, async upload() { assert.fail('report must not export'); } };
  const read = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT id,CAST(card_creation_unconfirmed AS TEXT) AS marker,pending_view FROM messages ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = read(), last = () => reports.at(-1);
  const ids = () => [...last().matchAll(/• رسالة #(\d+)/gu)].map(m => Number(m[1]));
  await request('/pending بطاقات تأكيد تالف id a', api, 80, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/sync', api, 81);
  assert.match(last(), /سجلّات إرسال بطاقات غير متّسقة: 46/u);
  assert.ok(last().includes('بطاقات معلّقة بسجلّ وصول غير متّسق: 45. للمراجعة: /pending بطاقات تأكيد تالف'));
  await request('/pending بطاقات #أحمد', api, 82);
  assert.match(last(), /رسالة #2 · سجلّ الوصول غير متّسق · راجع المحادثة الخاصة/u);
  await request('/pending بطاقات تأكيد تالف #أحمد', api, 83);
  assert.deepEqual(ids(), Array.from({length:20}, (_,i)=>(i+1)*2));
  assert.ok(last().includes('/pending بطاقات تأكيد تالف بعد 40 id a'));
  await request('/pending بطاقات تأكيد تالف بعد ٤٠ id a', api, 84);
  assert.deepEqual(ids(), [42,44]);
  await request('/pending بطاقات تأكيد تالف بلا مدرب', api, 85);
  assert.deepEqual(ids(), [45]);
  await request('/pending بطاقات تأكيد تالف #مدرب سابق', api, 86);
  assert.deepEqual(ids(), Array.from({length:20}, (_,i)=>i*2+1));
  await request('/pending بطاقات تأكيد تالف بعد ٤١ id a', api, 87);
  assert.deepEqual(ids(), []);
  assert.match(last(), /رقم المتابعة غير متاح/u);
  assert.ok(reports.every(text => !/محتوى خاص|fixture:|9007199254740993|\/card \d+/u.test(text)));
  await request('/pending بطاقات بلا تأكيد id a', api, 88);
  assert.deepEqual(ids(), [47]);
  assert.deepEqual(read(), before);
});

test('inconsistent card delivery markers cannot trigger manual or automatic sends, while valid uncertainty still retries', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,pending_view,card_creation_unconfirmed) VALUES
      (80,'fixture:80','سجل غير متسق','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',2),
      (81,'fixture:81','سجل غير متسق','2026-01-15T10:00:00Z','note','recorded',NULL,'{}','private-bad-marker'),
      (82,'fixture:82','سجل غير متسق','2026-01-15T10:00:00Z','note','recorded',182,'{}',1),
      (83,'fixture:83','سجل غير متسق','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',9007199254740993),
      (84,'fixture:84','بطاقة سليمة','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',0),
      (85,'fixture:85','بطاقة لم يتأكد وصولها','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',1);`));
  const read = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT id,card_id,pending_view,CAST(card_creation_unconfirmed AS TEXT) AS marker FROM messages WHERE id BETWEEN 80 AND 85 ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = read(), notices = [], cards = [];
  const api = { async send(text) { notices.push(text); },
    async card(id, card) { cards.push([id,card.text]); return 190+cards.length; }, async upload() {} };
  for (let id=80; id<=83; id++) {
    await request('/card '+id,api,id+20);
    assert.match(notices.at(-1), /سجلّ تأكيد وصولها غير متّسق/u);
  }
  assert.deepEqual(cards, []);
  assert.deepEqual(read(), before);
  await run({ ...options, api });
  await run({ ...options, api });
  assert.equal(cards.length, 2);
  assert.ok(cards.every(([id, text]) => id == null && !text.includes('سجل غير متسق')));
  assert.deepEqual(read().slice(0,4), before.slice(0,4));
  assert.ok(read().slice(4).every(row => row.pending_view===null && row.marker==='0'));
  assert.ok(notices.every(text => !/private-bad-marker|9007199254740993|سجل غير متسق/u.test(text)));
});

test('/sync excludes the union of held cards from retryable totals, not each overlapping reason', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,pending_view,card_creation_unconfirmed) VALUES
      (80,'fixture:80','نص خاص','2026-01-15T10:00:00Z','request','recorded',0,'{}',2),
      (81,'fixture:81','نص خاص','2026-01-15T10:00:00Z','note','recorded',-2,'{}',0),
      (82,'fixture:82','نص خاص','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',2),
      (83,'fixture:83','نص خاص','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',1),
      (84,'fixture:84','نص خاص','2026-01-15T10:00:00Z','note','recorded',184,'{}',0),
      (85,'fixture:85','نص خاص','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',0),
      (86,'fixture:86','نص خاص','2026-01-15T10:00:00Z','note','recorded',-3,NULL,0);`));
  const read = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT id,card_id,pending_view,card_creation_unconfirmed FROM messages WHERE id BETWEEN 80 AND 86 ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = read(), reports = [];
  const api = { async send(text) { reports.push(text); }, async card() { assert.fail('read-only report'); },
    async upload() { assert.fail('read-only report'); } };
  await request('/sync', api, 90);
  assert.match(reports[0], /بطاقات بانتظار الإرسال: 3 ·/u);
  assert.match(reports[0], /إجمالي البطاقات المعلّقة الموقوفة: 3/u);
  assert.match(reports[0], /بطاقات موقوفة بسبب رابط طلب غير صالح: 1/u);
  assert.match(reports[0], /بطاقات معلّقة بأرقام غير صالحة: 2/u);
  assert.match(reports[0], /بطاقات معلّقة بسجلّ وصول غير متّسق: 2/u);
  assert.match(reports[0], /سجلّات فيها رقم بطاقة غير صالح: 3/u);
  assert.match(reports[0], /بطاقات جديدة بلا تأكيد وصول: 1/u);
  assert.ok(reports[0].includes('/pending بطاقات موقوفة كلها'));
  await request('/pending بطاقات موقوفة كلها', api, 94);
  const held = reports.at(-1);
  assert.deepEqual([...held.matchAll(/• رسالة #(\d+)/gu)].map(m => Number(m[1])), [80,81,82]);
  assert.match(held, /رسالة #80 · رابط الطلب غير صالح[^\n]+رقم البطاقة غير صالح؛ سجلّ الوصول غير متّسق/u);
  assert.doesNotMatch(held, /\/card \d+|\/task \d+/u);
  assert.deepEqual(read(), before);
  const db = openDb(filename);
  try { db.exec('UPDATE messages SET pending_view=NULL,card_creation_unconfirmed=0 WHERE id IN (83,84,85)'); }
  finally { db.close(); }
  await request('/sync', api, 91);
  assert.match(reports.at(-1), /بطاقات بانتظار الإرسال: 0 ·/u);
  assert.match(reports.at(-1), /إجمالي البطاقات المعلّقة الموقوفة: 3/u);
  assert.doesNotMatch(reports.at(-1), /لعرض البطاقات بانتظار الإرسال أو التحديث/u);
  assert.ok(reports.every(text => !/نص خاص|fixture:/u.test(text)));
});

test('unified held-card view keeps the scope and pagination over mixed reasons', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,active) VALUES ('a','أحمد',1),('b','مدرب سابق',0);
    WITH RECURSIVE samples(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM samples WHERE id<46)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_creation_unconfirmed,card_id)
    SELECT id,'fixture:'||id,'محتوى خاص','2026-01-15T10:00:00Z',
      CASE WHEN id<45 AND id%2=0 THEN 'a' WHEN id<45 THEN 'b' END,
      CASE WHEN id%3=0 THEN 'request' ELSE 'note' END,'recorded', '{}', 2,
      CASE WHEN id%2=0 THEN 'synthetic-bad-id-'||id END FROM samples;`));
  options.trainers = [{ id: 'a', name: 'أحمد' }];
  const reports = [], api = { async send(text) { reports.push(text); }, async card() { assert.fail('must not send'); },
    async upload() { assert.fail('must not export'); } };
  const ids = () => [...reports.at(-1).matchAll(/• رسالة #(\d+)/gu)].map(m=>Number(m[1]));
  await request('/pending بطاقات موقوفة كلها #أحمد', api, 90, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/pending بطاقات موقوفة كلها #أحمد', api, 91);
  assert.match(reports.at(-1), /إجمالي البطاقات المعلّقة الموقوفة: 22/u);
  assert.deepEqual(ids(), Array.from({length:20},(_,i)=>(i+1)*2));
  assert.ok(reports.at(-1).includes('/pending بطاقات موقوفة كلها بعد 40 id a'));
  await request('/pending بطاقات موقوفة كلها بعد ٤٠ id a', api, 92);
  assert.deepEqual(ids(), [42,44]);
  await request('/pending بطاقات موقوفة كلها بلا مدرب', api, 93);
  assert.deepEqual(ids(), [45,46]);
  await request('/pending بطاقات موقوفة كلها #مدرب سابق', api, 94);
  assert.deepEqual(ids(), Array.from({length:20},(_,i)=>i*2+1));
  assert.ok(reports.every(text => !/محتوى خاص|synthetic-bad-id|fixture:|\/card \d+/u.test(text)));
  const db=openDb(filename);
  try { assert.equal(db.prepare('SELECT count(*) AS total FROM messages WHERE pending_view IS NOT NULL').get().total,46); }
  finally { db.close(); }
});

test('/sync counts only pending cards without an assigned trainer and points to the read-only list', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,active) VALUES ('a','أحمد',1),('b','مدرب سابق',0);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_creation_unconfirmed) VALUES
      (1,'fixture:1','محتوى خاص','2026-01-15T10:00:00Z',NULL,'note','recorded','{}',1),
      (2,'fixture:2','محتوى خاص','2026-01-15T10:00:00Z',NULL,'request','recorded','{}',0),
      (3,'fixture:3','محتوى خاص','2026-01-15T10:00:00Z','a','note','recorded','{}',0),
      (4,'fixture:4','محتوى خاص','2026-01-15T10:00:00Z','b','note','recorded','{}',0),
      (5,'fixture:5','محتوى خاص','2026-01-15T10:00:00Z',NULL,'note','recorded',NULL,0);`));
  options.trainers = [{ id: 'a', name: 'أحمد' }];
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT id,trainer_id,pending_view,card_id,card_creation_unconfirmed FROM messages WHERE message_key LIKE 'fixture:%' ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = snapshot(), reports = [];
  const api = { async send(text) { reports.push(text); }, async card() { assert.fail('must not send cards'); },
    async upload() { assert.fail('must not export'); } };
  await request('/sync', api, 79, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/sync', api, 80);
  assert.match(reports[0], /بطاقات بانتظار الإرسال: 3/u);
  assert.match(reports[0], /بطاقات موقوفة بسبب رابط طلب غير صالح: 1/u);
  assert.match(reports[0], /بطاقات جديدة بلا تأكيد وصول: 1/u);
  assert.match(reports[0], /بطاقات معلّقة بلا مدرّب: 2[^\n]+\/pending بطاقات بلا مدرب/u);
  assert.doesNotMatch(reports[0], /محتوى خاص|fixture:|• رسالة #/u);
  await request('/pending بطاقات بلا مدرب', api, 81);
  assert.deepEqual([...reports[1].matchAll(/• رسالة #(\d+)/gu)].map(m => Number(m[1])), [1, 2]);
  assert.deepEqual(snapshot(), before);
  const db = openDb(filename);
  try { db.exec('UPDATE messages SET pending_view=NULL WHERE trainer_id IS NULL'); } finally { db.close(); }
  await request('/sync', api, 82);
  assert.doesNotMatch(reports[2], /بطاقات معلّقة بلا مدرّب|\/pending بطاقات بلا مدرب/u);
});

test('/pending lists unconfirmed new cards separately and preserves the filter on later pages', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    WITH RECURSIVE entries(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM entries WHERE id<46)
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,pending_view,card_creation_unconfirmed)
      SELECT id,'probe:'||id,'نص غير معروض','2026-01-15T10:00:00Z','note','recorded',
        CASE WHEN id%2=1 AND id>1 THEN id+100 END,
        CASE WHEN id<46 THEN '{}' END,
        CASE WHEN id%2=0 OR id=45 THEN 1 ELSE 0 END
      FROM entries;`));
  const sent = [];
  const api = {
    async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('the report must not send or edit cards'); },
    async upload() { assert.fail('the report must not export'); },
  };
  const ids = ({ text }) => [...text.matchAll(/• رسالة #(\d+)/gu)].map(match => Number(match[1]));
  await request('/pending بطاقات بلا تأكيد', api, 72, 7, 'group');
  assert.deepEqual(sent, []);
  await request('/pending بطاقات بلا تأكيد', api, 72);
  assert.match(sent[0].text, /بطاقات جديدة بلا تأكيد وصول: 22/u);
  assert.deepEqual(ids(sent[0]), Array.from({ length: 20 }, (_, i) => (i + 1) * 2));
  assert.match(sent[0].text, /\/pending بطاقات بلا تأكيد بعد 40/u);
  await request('/pending بطاقات بلا تأكيد بعد ٤٠', api, 73);
  assert.deepEqual(ids(sent[1]), [42, 44]);
  assert.doesNotMatch(sent[1].text, /لبقية البطاقات/u);
  await request('/pending بطاقات بلا تأكيد بعد ٤٤', api, 74);
  assert.match(sent[2].text, /لا توجد بطاقات أخرى بعد هذا الرقم/u);
  assert.match(sent[2].text, /إلى البداية، أرسل \/pending بطاقات بلا تأكيد/u);
  await request('/pending بطاقات', api, 75);
  assert.deepEqual(ids(sent[3]), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.match(sent[3].text, /لبقية البطاقات: \/pending بطاقات بعد 20/u);
  assert.ok(sent.every(report => !/نص غير معروض|probe:/u.test(report.text)));
  const db = openDb(filename);
  try { assert.equal(db.prepare('SELECT count(*) AS total FROM messages WHERE pending_view IS NOT NULL').get().total, 45); }
  finally { db.close(); }
});

test('pending card views keep trainer scope, including counts and copied continuation', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias,active) VALUES
      ('a','مدرب أول','مشترك',1),('b','مدرب ثان','مشترك',1),('c','مدرب سابق','السابق',0);
    WITH RECURSIVE samples(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM samples WHERE id<46)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_creation_unconfirmed)
    SELECT id,'fixture:'||id,'محتوى خاص لا يظهر','2026-01-15T10:00:00Z',
      CASE WHEN id<=44 AND id%2=0 THEN 'a' WHEN id<44 THEN 'b' WHEN id=45 THEN 'c' END,
      CASE WHEN id IN (2,3) THEN 'request' ELSE 'note' END,
      'recorded','{}', CASE WHEN id<=44 THEN 1 ELSE 0 END FROM samples;`));
  options.trainers = [{ id: 'a', name: 'مدرب أول', alias: 'مشترك' }, { id: 'b', name: 'مدرب ثان', alias: 'مشترك' }];
  const reports = [];
  const api = { async send(text) { reports.push(text); }, async card() { assert.fail('must not send cards'); },
    async upload() { assert.fail('must not export'); } };
  const read = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT id, pending_view, card_id, card_creation_unconfirmed FROM messages WHERE message_key LIKE 'fixture:%' ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = read();
  const ids = () => [...reports.at(-1).matchAll(/• رسالة #(\d+)/gu)].map(match => Number(match[1]));
  await request('/pending بطاقات id a', api, 81, 7, 'group');
  await request('/pending بطاقات id a', api, 82, 99);
  assert.equal(reports.length, 0);
  await request('/pending بطاقات بلا تأكيد id a', api, 83);
  assert.deepEqual(ids(), Array.from({ length: 20 }, (_, i) => (i+1)*2));
  assert.match(reports.at(-1), /بلا تأكيد وصول: 22[^\n]*مدرب أول/u);
  assert.match(reports.at(-1), /\/pending بطاقات بلا تأكيد بعد 40 id a/u);
  await request('/pending بطاقات بلا تأكيد بعد ٤٠ id a', api, 84);
  assert.deepEqual(ids(), [42,44]);
  assert.doesNotMatch(reports.at(-1), /لبقية البطاقات/u);
  await request('/pending بطاقات بلا تأكيد بعد ٤١ id a', api, 85);
  assert.deepEqual(ids(), []);
  assert.match(reports.at(-1), /ابدأ من جديد بالأمر \/pending بطاقات بلا تأكيد id a/u);
  await request('/pending بطاقات بعد غلط id a', api, 86);
  assert.match(reports.at(-1), /رقم المتابعة غير صالح[^\n]+\/pending بطاقات id a/u);
  await request('/pending بطاقات موقوفة بعد ٤٠ #مشترك', api, 87);
  assert.match(reports.at(-1), /من البداية/u);
  assert.match(reports.at(-1), /\/pending بطاقات موقوفة id a/u);
  assert.match(reports.at(-1), /\/pending بطاقات موقوفة id b/u);
  assert.doesNotMatch(reports.at(-1), /بعد 40|• رسالة/u);
  await request('/pending بطاقات موقوفة id a', api, 88);
  assert.deepEqual(ids(), [2]);
  await request('/pending بطاقات id a', api, 89);
  assert.match(reports.at(-1), /للمراجعة: \/pending بطاقات موقوفة id a/u);
  await request('/pending بطاقات #السابق', api, 90);
  assert.deepEqual(ids(), [45]);
  await request('/pending بطاقات بلا تأكيد #السابق', api, 91);
  assert.match(reports.at(-1), /لم أجد مدربًا مطابقًا/u);
  await request('/pending بطاقات بعد ٤٤', api, 92);
  assert.deepEqual(ids(), [45,46]);
  assert.ok(reports.every(text => !/محتوى خاص لا يظهر|fixture:/u.test(text)));
  assert.deepEqual(read(), before);
});

test('no-trainer card queues use only unassigned rows and keep that scope on following pages', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,active) VALUES ('a','أحمد',1),('b','مدرب سابق',0);
    WITH RECURSIVE samples(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM samples WHERE id<48)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_creation_unconfirmed)
    SELECT id,'fixture:'||id,'محتوى اختبار خاص','2026-01-15T10:00:00Z',
      CASE WHEN id%2=1 THEN 'a' WHEN id=48 THEN 'b' END,
      CASE WHEN id IN (2,3) THEN 'request' ELSE 'note' END,
      'recorded','{}',CASE WHEN id=46 THEN 0 ELSE 1 END FROM samples;`));
  options.trainers = [{ id: 'a', name: 'أحمد' }];
  const reports = [];
  const api = { async send(text) { reports.push(text); }, async card() { assert.fail('must not send cards'); },
    async upload() { assert.fail('must not export'); } };
  const last = () => reports.at(-1);
  const ids = () => [...last().matchAll(/• رسالة #(\d+)/gu)].map(match => Number(match[1]));
  const read = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT id,trainer_id,pending_view,card_id,card_creation_unconfirmed FROM messages WHERE message_key LIKE 'fixture:%' ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = read();
  await request('/pending بطاقات بلا مدرب', api, 81, 7, 'group');
  assert.equal(reports.length, 0);
  await request('/pending بطاقات بلا مدرب', api, 82);
  assert.match(last(), /التحديث: 23 · بلا مدرب/u);
  assert.deepEqual(ids(), Array.from({ length: 20 }, (_, i) => (i+1)*2));
  assert.ok(last().includes('/pending بطاقات بلا مدرب بعد 40'));
  assert.ok(last().includes('/pending بطاقات موقوفة بلا مدرب'));
  await request('/pending بطاقات بلا مدرب بعد ٤٠', api, 83);
  assert.deepEqual(ids(), [42,44,46]);
  await request('/pending بطاقات بلا تأكيد بلا مدرب بعد ٤٠', api, 84);
  assert.match(last(), /بلا تأكيد وصول: 22 · بلا مدرب/u);
  assert.deepEqual(ids(), [42,44]);
  await request('/pending بطاقات موقوفة بلا مدرب', api, 85);
  assert.deepEqual(ids(), [2]);
  await request('/pending بطاقات بلا مدرب بعد ٤١', api, 86);
  assert.deepEqual(ids(), []);
  assert.match(last(), /رقم المتابعة غير متاح/u);
  await request('/pending بطاقات بلا تأكيد بلا مدرب بعد صفر', api, 87);
  assert.ok(last().includes('ابدأ من جديد بالأمر /pending بطاقات بلا تأكيد بلا مدرب'));
  for (const [i, scope] of ['#أحمد','id a'].entries()) {
    await request('/pending بطاقات بلا مدرب '+scope, api, 88+i);
    assert.deepEqual(ids(), []);
    assert.match(last(), /لا تجمع فلتر/u);
  }
  await request('/pending بطاقات بعد ٤٤', api, 90);
  assert.deepEqual(ids(), [45,46,47,48]);
  assert.ok(reports.every(text => !/محتوى اختبار خاص|fixture:/u.test(text)));
  assert.deepEqual(read(), before);
});

test('split pending card views separate clean updates from definite new sends without delivery', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,active) VALUES ('a','أحمد',1),('old','مدرب سابق',0);
    WITH RECURSIVE samples(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM samples WHERE id<22)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_id)
      SELECT id,'synthetic:'||id,'نص خاص بالاختبار','2026-01-15T10:00:00Z','a','note','recorded','{}',100+id FROM samples;
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_id,card_creation_unconfirmed) VALUES
      (23,'synthetic:23','نص خاص بالاختبار','2026-01-15T10:00:00Z','a','note','recorded','{}',NULL,0),
      (24,'synthetic:24','نص خاص بالاختبار','2026-01-15T10:00:00Z','a','note','recorded','{}',NULL,1),
      (25,'synthetic:25','نص خاص بالاختبار','2026-01-15T10:00:00Z','a','request','recorded','{}',125,0),
      (26,'synthetic:26','نص خاص بالاختبار','2026-01-15T10:00:00Z','a','note','recorded',NULL,126,0),
      (27,'synthetic:27','نص خاص بالاختبار','2026-01-15T10:00:00Z','a','note','recorded','{}',127,1),
      (28,'synthetic:28','نص خاص بالاختبار','2026-01-15T10:00:00Z',NULL,'note','recorded','{}',128,0),
      (29,'synthetic:29','نص خاص بالاختبار','2026-01-15T10:00:00Z','old','note','recorded','{}',129,0),
      (30,'synthetic:30','نص خاص بالاختبار','2026-01-15T10:00:00Z','a','note','recorded','{}',0,0),
      (31,'synthetic:31','نص خاص بالاختبار','2026-01-15T10:00:00Z','a','request','recorded','{}',NULL,0);`));
  options.trainers = [{ id: 'a', name: 'أحمد' }];
  const reports = [];
  const api = { async send(text) { reports.push(text); }, async card() { assert.fail('must not send cards'); },
    async upload() { assert.fail('must not export'); } };
  const rows = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT id,card_id,card_creation_unconfirmed,pending_view FROM messages WHERE message_key LIKE 'synthetic:%' ORDER BY id").all(); }
    finally { db.close(); }
  };
  const before = rows();
  const last = () => reports.at(-1);
  const ids = () => [...last().matchAll(/• رسالة #(\d+)/gu)].map(m => Number(m[1]));
  await request('/pending بطاقات تحديث #أحمد', api, 80, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/pending بطاقات تحديث #أحمد', api, 81);
  assert.match(last(), /بطاقات موجودة بانتظار التحديث: 22/u);
  assert.deepEqual(ids(), Array.from({ length: 20 }, (_, i) => i+1));
  assert.ok(last().includes('/pending بطاقات تحديث بعد 20 id a'));
  await request('/pending بطاقات تحديث بعد ٢٠ id a', api, 82);
  assert.deepEqual(ids(), [21,22]);
  await request('/pending بطاقات جديدة id a', api, 83);
  assert.deepEqual(ids(), [23]);
  await request('/pending بطاقات بلا تأكيد id a', api, 84);
  assert.deepEqual(ids(), [24]);
  await request('/pending بطاقات موقوفة id a', api, 85);
  assert.deepEqual(ids(), [25,31]);
  await request('/pending بطاقات تحديث بلا مدرب', api, 86);
  assert.deepEqual(ids(), [28]);
  await request('/pending بطاقات تحديث #مدرب سابق', api, 87);
  assert.deepEqual(ids(), [29]);
  await request('/pending بطاقات تحديث بعد ٢٩ id a', api, 88);
  assert.ok(last().includes('ابدأ من جديد بالأمر /pending بطاقات تحديث id a'));
  assert.deepEqual(ids(), []);
  await request('/sync', api, 89);
  assert.ok(last().includes("بطاقات جديدة لم تُرسل بعد: 1. لعرضها: /pending بطاقات جديدة"));
  assert.ok(last().includes("بطاقات موجودة بانتظار التحديث: 24. لعرضها: /pending بطاقات تحديث"));
  assert.match(last(), /بطاقات موقوفة بسبب رابط طلب غير صالح: 2/u);
  assert.match(last(), /بطاقات جديدة بلا تأكيد وصول: 1/u);
  assert.doesNotMatch(last(), /• رسالة #/u);
  await request('/pending بطاقات تحديث', api, 90);
  const updateIDs = ids();
  await request('/pending بطاقات تحديث بعد ' + updateIDs.at(-1), api, 91);
  assert.deepEqual([...updateIDs, ...ids()], [...Array.from({ length: 22 }, (_, i) => i+1), 28, 29]);
  await request('/pending بطاقات جديدة', api, 92);
  assert.deepEqual(ids(), [23]);

  assert.ok(reports.every(text => !/نص خاص بالاختبار|synthetic:/u.test(text)));
  assert.deepEqual(rows(), before);
});

test('/card retries only the requested pending card, including a recorded note', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,card_id,pending_view) VALUES
      (1,'fixture:1','ملاحظة لم تصل','2026-01-15T10:00:00Z','a','note','recorded',NULL,'{}'),
      (2,'fixture:2','بطاقة أخرى تنتظر','2026-01-15T10:01:00Z','a','reply','confirmed',102,'{}'),
      (3,'fixture:3','بطاقة مكتملة','2026-01-15T10:02:00Z','a','note','recorded',103,NULL);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const reports = [], attempts = [];
  const api = { async send(text) { reports.push(text); }, async card(id, payload) {
    attempts.push({ id, text: payload.text });
    if (attempts.length === 1) throw Error('synthetic card failure');
    return 201;
  }, async upload() { assert.fail('retrying one card must not export'); } };
  await request('/card ١', api, 50, 99);
  await request('/card ١', api, 50, 7, 'group');
  assert.deepEqual(attempts, []);
  await request('/card ٣', api, 51);
  assert.match(reports[0], /لا توجد بطاقة معلّقة بهذا الرقم/u);
  await assert.rejects(request('/card ١', api, 52), /synthetic card failure/u);
  const snapshot = () => {
    const db = openDb(filename);
    try {
      assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
      return db.prepare('SELECT id,card_id,pending_view,type,review FROM messages ORDER BY id').all().map(row => ({ ...row }));
    } finally { db.close(); }
  };
  const before = snapshot();
  assert.equal(before[0].pending_view, '{}');
  await request('/card ١', api, 52);
  await request('/card ١', api, 52);
  assert.deepEqual(attempts.map(item => item.id), [null, null]);
  assert.ok(attempts.every(item => /رسالة #1 · ملاحظة[^]*ملاحظة لم تصل/u.test(item.text)));
  assert.deepEqual(snapshot(), [{ ...before[0], card_id: 201, pending_view: null }, ...before.slice(1)]);
  await request('/pending بطاقات', api, 53);
  assert.match(reports.at(-1), /رسالة #2 · تحديث معلّق · \/card 2/u);
  assert.doesNotMatch(reports.at(-1), /رسالة #1|بطاقة أخرى تنتظر/u);
});

test('a broken request card stays pending without blocking valid card recovery or scheduled delivery', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,active) VALUES ('a','أحمد',1),('b','باسل',1);
    INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
      (1,'b','عنوان محمي','2026-01-15T11:00:00Z','2026-01-15T11:00:00Z'),
      (2,'a','تكليف آخر',NULL,NULL),
      (3,'a','تكليف بلا رابط',NULL,NULL);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id,pending_view) VALUES
      (1,'fixture:1','طلب غير مطابق','2026-01-15T10:00:00Z','a','request','recorded',1,101,'{}'),
      (2,'fixture:2','رابط إلى تكليف آخر','2026-01-15T10:00:00Z','a','request','recorded',3,102,'{}'),
      (3,'fixture:3','طلب بلا رابط','2026-01-15T10:00:00Z','a','request','recorded',NULL,NULL,'{}'),
      (4,'fixture:4','طلب بانتظار الفرز','2026-01-15T10:00:00Z',NULL,'request','pending',NULL,NULL,'{}'),
      (5,'fixture:5','رد مؤكد','2026-01-15T10:00:00Z','a','reply','confirmed',2,NULL,'{}'),
      (6,'fixture:6','ملاحظة جاهزة','2026-01-15T10:00:00Z','a','note','recorded',NULL,NULL,'{}'),
      (7,'fixture:7','طلب بتكليف مفقود','2026-01-15T10:00:00Z','a','request','recorded',7,NULL,'{}');`));
  const notices = [], cards = [];
  const api = { async send(text) { notices.push(text); }, async card(_, card) {
    cards.push(card.text);
    return 200 + cards.length;
  }, async upload() { assert.fail('a card retry must not export'); } };
  const snapshot = () => {
    const db = openDb(filename);
    try {
      return {
        tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
        cards: db.prepare('SELECT * FROM messages WHERE id IN (1,2,3,7) ORDER BY id').all(),
      };
    } finally { db.close(); }
  };
  const before = snapshot();
  await request('/pending بطاقات', api, 51);
  for (const id of [1, 2, 3, 7]) {
    assert.match(notices[0], new RegExp(`رسالة #${id} · .* · رابط الطلب غير صالح(?:\\n|$)`, 'u'));
    assert.doesNotMatch(notices[0], new RegExp(`/(?:task|card) ${id}(?:\\n|$)`, 'u'));
  }
  assert.match(notices[0], /رسالة #4[^\n]+\/intake 4/u);
  assert.doesNotMatch(notices[0], /عنوان محمي|طلب غير مطابق/u);
  await request('/pending بطاقات موقوفة', api, 52);
  const blocked = notices.at(-1);
  assert.match(blocked, /رسالة #1 · تحديث معلّق · رابط الطلب غير صالح: مدرّب الطلب لا يطابق التكليف/u);
  assert.match(blocked, /رسالة #2 · تحديث معلّق · رابط الطلب غير صالح: الطلب مرتبط بتكليف آخر/u);
  assert.match(blocked, /رسالة #3 · لم تُرسل بعد · رابط الطلب غير صالح: الطلب بلا رقم تكليف مرتبط/u);
  assert.match(blocked, /رسالة #7 · لم تُرسل بعد · رابط الطلب غير صالح: سجلّ التكليف مفقود/u);
  assert.doesNotMatch(blocked, /عنوان محمي|طلب غير مطابق|رسالة #[456]|\/(?:task|card) \d/u);
  assert.deepEqual(snapshot(), before);
  for (const id of [1, 2, 3, 7]) {
    await request(`/card ${id}`, api, 60 + id);
    assert.match(notices.at(-1), /رابط الطلب المحفوظ للتكليف غير صالح/u);
  }
  assert.deepEqual(cards, []);
  await request('/card ٤', api, 71);
  await request('/card ٥', api, 72);
  await run({ ...options, trainers: [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'باسل' }],
    api, clock: () => options.now.getTime() });
  assert.deepEqual(cards.map(text => Number(text.match(/رسالة #(\d+)/u)[1])), [4, 5, 6]);
  assert.deepEqual(snapshot(), before);
});

test('/sync separates blocked request-card links from the delivery queue without changing receipts', async t => {
  const { request, filename, options } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','باسل');
    INSERT INTO tasks(id,trainer_id,title) VALUES (1,'b','عنوان لا يظهر');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,pending_view,card_creation_unconfirmed)
      VALUES (1,'fixture:1','طلب خاص','2026-01-15T10:00:00Z','a','request','recorded',1,'{}',1),
             (2,'fixture:2','ملاحظة خاصة','2026-01-15T10:00:00Z','a','note','recorded',NULL,'{}',0),
             (3,'fixture:3','طلب بلا تكليف','2026-01-15T10:00:00Z','a','request','recorded',3,'{}',0),
             (4,'fixture:4','طلب قديم','2026-01-15T10:00:00Z','a','request','recorded',4,NULL,0);`));
  const read = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT id,task_id,pending_view,card_creation_unconfirmed FROM messages ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = read(), reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('status cannot retry cards'); },
    async upload() { assert.fail('status cannot export'); } };
  await request('/sync', api, 51, 17);
  assert.deepEqual(reports, []);
  await request('/sync', api, 52);
  assert.match(reports[0], /بطاقات بانتظار الإرسال: 1 ·/u);
  assert.match(reports[0], /بطاقات موقوفة بسبب رابط طلب غير صالح: 2[^\n]+\/pending بطاقات موقوفة/u);
  assert.match(reports[0], /بطاقات جديدة بلا تأكيد وصول: 1/u);
  assert.doesNotMatch(reports[0], /عنوان لا يظهر|طلب خاص|ملاحظة خاصة/u);
  assert.deepEqual(read(), before);
  const write = action => {
    const db = openDb(filename);
    try { return action(db); } finally { db.close(); }
  };
  const pause = JSON.stringify({ until: options.now.getTime() + 120_000, attempts: 1 });
  write(db => db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('scheduled_telegram_throttle', pause));
  await request('/pending بطاقات', api, 54);
  assert.match(reports.at(-1), /البطاقات الموقوفة لا تُرسل قبل تصحيح رابط الطلب[^\n]+\/pending بطاقات موقوفة/u);
  assert.match(reports.at(-1), /إعادة محاولة البطاقات القابلة للإرسال مؤجّلة حتى نحو 2026-01-15 14:02 بتوقيت القدس/u);
  assert.match(reports.at(-1), /رسالة #2[^\n]+\/card 2/u);
  assert.deepEqual(read(), before);
  for (const [index, command] of ['/pending بطاقات بلا تأكيد', '/pending بطاقات موقوفة'].entries()) {
    await request(command, api, 55 + index);
    assert.match(reports.at(-1), /لا تُرسل[^\n]+قبل تصحيح رابط الطلب/u);
    assert.match(reports.at(-1), /راجع المحادثة الخاصة/u);
    assert.doesNotMatch(reports.at(-1), /تحاول الجدولة|مؤجّلة|\/card 1|\/task 1|طلب خاص/u);
  }
  const setPause = value => write(db => db.prepare("UPDATE settings SET value=? WHERE key='scheduled_telegram_throttle'").run(value));
  setPause('fixture unreadable pause');
  await request('/pending بطاقات', api, 58);
  assert.match(reports.at(-1), /تعذّر قراءة مهلة Telegram[^\n]+أُوقف الإرسال التلقائي للبطاقات القابلة للإرسال/u);
  assert.doesNotMatch(reports.at(-1), /fixture unreadable pause/u);
  assert.deepEqual(read(), before);
  setPause(pause);
  write(db => db.prepare('UPDATE messages SET pending_view=NULL WHERE id=2').run());
  await request('/sync', api, 53);
  assert.match(reports.at(-1), /بطاقات بانتظار الإرسال: 0 ·/u);
  assert.match(reports.at(-1), /بطاقات موقوفة بسبب رابط طلب غير صالح: 2/u);
  assert.doesNotMatch(reports.at(-1), /لعرض البطاقات بانتظار الإرسال أو التحديث/u);
  const allBlocked = read();
  await request('/pending بطاقات', api, 57);
  assert.match(reports.at(-1), /البطاقات الموقوفة لا تُرسل قبل تصحيح رابط الطلب/u);
  assert.doesNotMatch(reports.at(-1), /تحاول الجدولة|مؤجّلة|ملاحظة خاصة/u);
  assert.deepEqual(read(), allBlocked);
  assert.equal(write(db => db.prepare("SELECT value FROM settings WHERE key='scheduled_telegram_throttle'").get().value), pause);
});

test('blocked card lookups point only to review queues that contain the requested item', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','باسل');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES
      (1,'b','عنوان خاص','waiting'),(2,'a','عنوان خاص','following'),(3,'a','عنوان خاص','done');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,pending_view)
      VALUES (1,'fixture:1','طلب خاص','2026-01-15T10:00:00Z','a','request','recorded',1,'{}'),
             (3,'fixture:3','طلب خاص','2026-01-15T10:00:00Z','a','request','pending',3,NULL),
             (4,'fixture:4','طلب خاص','2026-01-15T10:00:00Z','a','request','recorded',NULL,'{}');`));
  const snapshot = () => {
    const db = openDb(filename);
    try {
      return ['tasks', 'messages'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
    } finally { db.close(); }
  };
  const before = snapshot(), reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('a broken lookup cannot send or edit a card'); },
    async upload() { assert.fail('a broken lookup cannot export'); } };
  await request('/card 1', api, 50, 99);
  await request('/task 1', api, 51, 7, 'group');
  assert.deepEqual(reports, []);
  for (const [index, [lookup, queue, row]] of [
    ['/card 1', '/pending بطاقات موقوفة', /رسالة #1/u],
    ['/task 1', '/pending بطاقات موقوفة', /رسالة #1/u],
    ['/task 2', '/pending روابط الطلبات بعد 1', /#2 · الطلب الأصلي غير موجود/u],
    ['/card 4', '/pending بطاقات موقوفة بعد 3', /رسالة #4/u],
  ].entries()) {
    await request(lookup, api, 52 + index * 2);
    const notice = reports.at(-1);
    assert.match(notice, /رابط الطلب المحفوظ للتكليف غير صالح/u);
    assert.equal(notice.split('\n').at(-1), queue);
    assert.doesNotMatch(notice, /عنوان خاص|طلب خاص/u);
    await request(notice.split('\n').at(-1), api, 53 + index * 2);
    assert.match(reports.at(-1), row);
    assert.doesNotMatch(reports.at(-1), /عنوان خاص|طلب خاص/u);
  }
  await request('/task 3', api, 60);
  assert.match(reports.at(-1), /راجع الأرشيف/u);
  assert.doesNotMatch(reports.at(-1), /\/pending/u);
  await request('/task 9', api, 61);
  assert.match(reports.at(-1), /لم أجد تكليفًا/u);
  assert.doesNotMatch(reports.at(-1), /\/pending/u);
  assert.deepEqual(snapshot(), before);
});

test('blocked-card review skips healthy cards, pages only blocked IDs, and never sends them', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    WITH RECURSIVE ids(id) AS (VALUES (1) UNION ALL SELECT id+1 FROM ids WHERE id<46)
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,pending_view,card_creation_unconfirmed)
      SELECT id,'fixture:'||id,'نص خاص','2026-01-15T10:00:00Z',
        CASE WHEN id<=24 THEN 'note' ELSE 'request' END, 'recorded',
        CASE WHEN id=46 THEN NULL ELSE '{}' END, CASE WHEN id=25 THEN 1 ELSE 0 END FROM ids;`));
  const sent = [];
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('the report cannot resend cards'); },
    async upload() { assert.fail('the report cannot export'); } };
  const ids = text => Array.from(text.matchAll(/• رسالة #(\d+)/gu), match => Number(match[1]));
  await request('/pending بطاقات موقوفة', api, 51, 99);
  await request('/pending بطاقات موقوفة', api, 52, 7, 'group');
  assert.deepEqual(sent, []);
  await request('/pending بطاقات موقوفة', api, 53);
  assert.match(sent[0], /بطاقات موقوفة بسبب رابط طلب غير صالح: 21/u);
  assert.match(sent[0], /\/pending بطاقات موقوفة بعد 44/u);
  assert.match(sent[0], /لم يتأكّد وصول البطاقة/u);
  assert.deepEqual(ids(sent[0]), Array.from({ length: 20 }, (_, i) => 25 + i));
  assert.doesNotMatch(sent[0], /نص خاص|\/(?:card|task) \d/u);
  await request('/pending بطاقات موقوفة بعد ٤٤', api, 54);
  assert.deepEqual(ids(sent.at(-1)), [45]);
  await request('/pending بطاقات موقوفة بعد ٠', api, 55);
  assert.match(sent.at(-1), /رقم المتابعة غير صالح[^\n]+\/pending بطاقات موقوفة/u);
  await request('/pending بطاقات بلا تأكيد', api, 56);
  assert.deepEqual(ids(sent.at(-1)), [25]);
  await request('/pending بطاقات', api, 57);
  assert.deepEqual(ids(sent.at(-1)), Array.from({ length: 20 }, (_, i) => i + 1));
  const db = openDb(filename);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages WHERE pending_view IS NOT NULL').get().n, 45);
    assert.equal(db.prepare('SELECT card_creation_unconfirmed AS held FROM messages WHERE id=25').get().held, 1);
  } finally { db.close(); }
});

test('manual card recovery respects Telegram’s retry window and leaves the card pending', async t => {
  const { options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title) VALUES (1,'a','تكليف تجريبي');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,pending_view)
      VALUES (1,'fixture:1','تكليف تجريبي','2026-01-15T10:00:00Z','a','request','recorded',1,'{}');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  let wall = Date.parse('2026-01-15T10:00:00Z');
  const reports = [], attempts = [];
  const api = { async send(text) { reports.push(text); }, async card(id, payload) {
    attempts.push({ id, text: payload.text });
    if (attempts.length === 1) throw new ProviderRequestError('Telegram sendMessage', 429, 90);
    return 201;
  }, async upload() { assert.fail('recovery cannot export'); } };
  const command = (message_id, text) => run({ ...options, clock: () => wall, now: new Date(wall), api,
    update: { message: { message_id, text, from: { id: 7 }, chat: { id: 7, type: 'private' } } } });
  await assert.rejects(command(40, '/card ١'), /HTTP 429/u);
  wall += 89000;
  await command(41, '/card ١');
  await command(42, '/task ١');
  assert.equal(attempts.length, 1);
  assert.deepEqual(reports, []);
  await command(43, '/pending بطاقات');
  assert.match(reports.at(-1), /رسالة #1 · لم تُرسل بعد/u);
  assert.match(reports.at(-1), /إعادة محاولة البطاقات مؤجّلة حتى نحو 2026-01-15 12:02 بتوقيت القدس/u);
  wall += 1000;
  await command(41, '/card ١');
  await command(41, '/card ١');
  assert.deepEqual(attempts.map(attempt => attempt.id), [null, null]);
  const db = openDb(filename);
  try {
    assert.deepEqual({ ...db.prepare('SELECT card_id,pending_view FROM messages WHERE id=1').get() },
      { card_id: 201, pending_view: null });
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { db.close(); }
});

test('/pending combines trainer and deadline filters without losing the filter on shared tags', async t => {
  const { request } = fixture(t, db => db.exec(`INSERT INTO trainers(id,name,alias) VALUES
    ('a','أحمد حسن','أحمد'),('b','أحمد علي','احمد');
    INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES
    (1,'a','متأخر للأول','waiting','2026-01-15T11:00:00.000Z'),
    (2,'b','متأخر للثاني','waiting','2026-01-15T11:15:00.000Z'),
    (3,'a','بلا موعد للأول','following',NULL),
    (4,'a','مستحق الآن للأول','waiting','2026-01-15T12:00:00.000Z'),
    (5,'a','مكتمل للأول','done','2026-01-15T11:00:00.000Z');`));
  const inbox = [];
  const api = { async send(text) { inbox.push(text); }, async upload() { assert.fail('command must not upload'); } };
  await request('/pending مـتأخّر #أَحْمَد حسن', api, 1);
  assert.match(inbox[0], /متأخر للأول[^\n]+#1/u);
  assert.doesNotMatch(inbox[0], /#2|#3|#4|#5/u);
  await request('/pending متأخر #أحمد', api, 2);
  assert.match(inbox[1], /\/pending متأخر id a/u);
  assert.match(inbox[1], /\/pending متأخر id b/u);
  await request('/pending overdue id b', api, 3);
  assert.match(inbox[2], /متأخر للثاني[^\n]+#2/u);
  assert.doesNotMatch(inbox[2], /#1|#3|#4|#5/u);
  await request('/pending بلا   موعد id a', api, 4);
  assert.match(inbox[3], /بلا موعد للأول[^\n]+#3/u);
  assert.doesNotMatch(inbox[3], /#1|#2|#4|#5/u);
  await request('/pending بلا موعد #أحمد_علي', api, 5);
  assert.match(inbox[4], /لا توجد تكليفات بلا موعد لهذا المدرب: أحمد علي/u);
  await request('/pending اليوم #أحمد', api, 6);
  assert.match(inbox[5], /\/pending اليوم id a/u);
  assert.match(inbox[5], /\/pending اليوم id b/u);
});

test('/pending matches copied Arabic direction marks without broadening trainer scope', async t => {
  const { request } = fixture(t, db => db.exec(`INSERT INTO trainers(id,name,alias,active) VALUES
    ('a','أحمد حسن','أحمد',1),('b','أحمد علي','\u200fاحمد',1),('c','أحمد سابق','أحمد',0);
    INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES
    (1,'a','تكليف الأول','waiting','2026-01-15T11:00:00Z'),
    (2,'b','تكليف الثاني','waiting','2026-01-15T11:00:00Z'),
    (3,'c','تكليف سابق','done','2026-01-15T11:00:00Z');`));
  const inbox = [];
  const api = { async send(text) { inbox.push(text); }, async upload() { assert.fail('must not upload'); } };
  const scoped = '/pending متأخر ';
  await request(scoped + '#\u061cأحمد\u200f_حسن\u200e', api, 1, 8);
  assert.deepEqual(inbox, []);
  await request(scoped + '#\u061cأحمد\u200f_حسن\u200e', api, 1);
  assert.match(inbox.at(-1), /تكليف الأول[^\n]+#1/u);
  assert.doesNotMatch(inbox.at(-1), /تكليف الثاني|تكليف سابق/u);
  await request(scoped + '#أحمد\u200e', api, 2);
  assert.match(inbox.at(-1), /\/pending متأخر id a/u);
  assert.match(inbox.at(-1), /\/pending متأخر id b/u);
  assert.doesNotMatch(inbox.at(-1), /id c|تكليف الأول|تكليف الثاني|[\u061c\u200e\u200f]/u);
  await request(scoped + 'id b', api, 3);
  assert.match(inbox.at(-1), /تكليف الثاني[^\n]+#2/u);
  assert.doesNotMatch(inbox.at(-1), /تكليف الأول|تكليف سابق/u);
  await request(scoped + '#\u061c\u200f', api, 4);
  assert.match(inbox.at(-1), /لم أجد مدربًا مطابقًا/u);
  assert.doesNotMatch(inbox.at(-1), /تكليف الأول|تكليف الثاني/u);
});

test('a copied direction mark before a trainer tag keeps command scope explicit', async t => {
  const { parsePendingRequest } = require('../src/summary');
  const { parseSyncRequest } = require('../src/sync-report');
  const { parsePlanMissingRequest } = require('../src/plan-missing-report');
  const selector = '\u200f\u061c#أحمد_علي\u200e';
  const msg = text => ({ message_id: 9, text });
  assert.deepEqual(parsePendingRequest(msg('/pending ' + selector)), { filter: 'all', alias: selector });
  assert.deepEqual(parseSyncRequest(msg('/sync ٢٠٢٧-٠١ ' + selector)), { month: '2027-01', alias: selector });
  assert.deepEqual(parsePlanMissingRequest(msg('/planmissing ٢٠٢٧-٠١ ' + selector)),
    { month: '2027-01', after: 0, alias: selector });
  assert.deepEqual(parsePendingRequest(msg('/pending متأخر\n' + selector)), { filter: 'split_line' });
  assert.deepEqual(parseSyncRequest(msg('/sync ٢٠٢٧-٠١ \u200fid a')), { month: null });
  assert.equal(parsePendingRequest({ ...msg('/pending ' + selector), forward_origin: { type: 'user' } }), null);

  const { request } = fixture(t, db => db.exec(`INSERT INTO trainers(id,name,alias) VALUES
    ('a','أحمد علي','أحمد'),('b','أحمد حسن','أحمد');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (11,'a','موعد أول','2026-01-15T11:00:00Z'),(12,'b','موعد ثاني','2026-01-15T11:00:00Z');`));
  const inbox = [];
  const api = { async send(text) { inbox.push(text); }, async upload() { assert.fail('list must not export'); },
    get sheets() { assert.fail('list must not sync'); } };
  await request('/pending متأخر ' + selector, api, 1);
  assert.match(inbox.at(-1), /موعد أول[^\n]+#11/u);
  assert.doesNotMatch(inbox.at(-1), /موعد ثاني|#12/u);
  await request('/pending متأخر \u200f#أحمد', api, 2);
  assert.match(inbox.at(-1), /\/pending متأخر id a/u);
  assert.match(inbox.at(-1), /\/pending متأخر id b/u);
  assert.doesNotMatch(inbox.at(-1), /موعد أول|موعد ثاني/u);
  await request('/pending متأخر \u200f#\u061c', api, 3);
  assert.match(inbox.at(-1), /لم أجد مدربًا مطابقًا/u);
  assert.doesNotMatch(inbox.at(-1), /موعد أول|موعد ثاني/u);
});

test('/pending finds retired trainers with open tasks without offering them for new assignments', async t => {
  const { request } = fixture(t, db => {
    db.exec(`INSERT INTO trainers(id,name,alias,active) VALUES
      ('active','أحمد الجديد','أحمد',1),('old','أحمد السابق','أحمد',0),('closed','أحمد الثالث','أحمد',0);
      INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES
      (1,'old','تكليف مفتوح سابق','following','2026-01-15T11:00:00Z'),
      (2,'active','تكليف المدرب الحالي','waiting','2026-01-15T13:00:00Z'),
      (3,'closed','تكليف مغلق','done','2026-01-15T11:00:00Z');`);
    assert.deepEqual(trainerChoices(db, '#أحمد').map(row => row.id), ['active']);
  });
  const inbox = [];
  const api = { async send(text) { inbox.push(text); }, async upload() { assert.fail('report must not upload'); } };
  await request('/pending متأخر #أحمد_السابق', api, 1);
  assert.match(inbox[0], /تكليف مفتوح سابق[^\n]+#1/u);
  assert.doesNotMatch(inbox[0], /#2|#3/u);
  await request('/pending اليوم #أحمد', api, 2);
  assert.match(inbox[1], /أحمد السابق \(غير نشط\): \/pending اليوم id old/u);
  assert.match(inbox[1], /أحمد الجديد: \/pending اليوم id active/u);
  assert.doesNotMatch(inbox[1], /id closed/u);
  await request('/pending اليوم id old', api, 3);
  assert.match(inbox[2], /تكليف مفتوح سابق[^\n]+#1/u);
});

test('the needs-deadline list is private and separates unassigned dates from choices and invalid records', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','مدرب أول','أحمد'),('b','مدرب ثان','سارة'),('c','مدرب ثالث','نور')");
    const draft = JSON.stringify(parseDue('التسليم بكرا الصبح', '2026-01-15T12:00:00Z').draft);
    const task = db.prepare('INSERT INTO tasks(id,trainer_id,title,status,due_at,due_draft,due_cleared) VALUES (?,?,?,?,?,?,?)');
    for (const row of [
      [11,'a','تكليف ينتظر موعدًا','waiting',null,null,0],
      [12,'a','خانة قديمة فارغة','following','',null,0],
      [13,'a','متروك بلا موعد','waiting',null,null,1],
      [14,'a','اختيار موعد مفتوح','waiting',null,draft,0],
      [15,'a','مسودّة غير مقروءة','waiting',null,'{synthetic',0],
      [16,'a','موعد تالف','waiting','2026-02-30T10:00:00Z',null,0],
      [17,'a','موعد صالح','waiting','2026-01-15T14:00:00Z',null,0],
      [18,'a','تكليف مغلق','done',null,null,0],
      [19,'b','تكليف المدرّب الآخر','waiting',null,null,0],
    ]) task.run(...row);
    db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
      SELECT id,'fixture:'||id,'طلب تجريبي','2026-01-15T10:00:00Z',trainer_id,'request','recorded',id FROM tasks`);
  });
  const snapshots = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshots(), sends = [];
  const api = { async send(text, replyTo) { sends.push({ text, replyTo }); },
    async upload() { assert.fail('the list must not export'); }, async card() { assert.fail('the list must not open a card'); } };
  const ids = text => [...text.matchAll(/\/task (\d+)/gu)].map(match => Number(match[1]));
  await request('/pending يحتاج موعد', api, 61, 99);
  await request('/pending يحتاج موعد', api, 62, 7, 'group');
  assert.deepEqual(sends, []);
  await request('/pending يحتاج موعد', api, 63);
  assert.match(sends[0].text, /^تكليفات تحتاج تحديد موعد/u);
  assert.deepEqual(ids(sends[0].text), [11, 12, 19]);
  await request('/pending يحتاج موعد #أحمد', api, 64);
  assert.equal(sends[1].replyTo, 64);
  assert.deepEqual(ids(sends[1].text), [11, 12]);
  assert.doesNotMatch(sends[1].text, /تكليف المدرّب الآخر|متروك بلا موعد|2026-02-30|synthetic/u);
  await request('/pending needs deadline id c', api, 65);
  assert.match(sends[2].text, /لا توجد تكليفات تحتاج تحديد موعد لهذا المدرب: مدرب ثالث/u);
  await request('/pending بلا موعد #أحمد', api, 66);
  assert.match(sends[3].text, /بلا موعد باختيار المنسّق/u);
  assert.match(sends[3].text, /موعد بانتظار التحديد/u);
  await request('/sync', api, 67);
  await request('/sync ٢٠٢٦-٠١ #أحمد', api, 68);
  const syncLine = /^تكليفات تحتاج تحديد موعد: (\d+) · \/pending يحتاج موعد$/mu;
  for (const report of sends.slice(4)) {
    assert.equal(Number(syncLine.exec(report.text)?.[1]), ids(sends[0].text).length);
    assert.doesNotMatch(report.text, /تكليف ينتظر موعدًا|متروك بلا موعد|تكليف المدرّب الآخر/u);
  }
  assert.match(sends[5].text, /بانتظار قرار المنسّق \(كلّ المدرّبين\)/u);
  assert.deepEqual(snapshots(), before);
  const done = openDb(filename);
  try {
    done.exec("UPDATE tasks SET due_cleared=1 WHERE id=11; UPDATE tasks SET due_at='2026-01-15T14:00:00Z' WHERE id IN (12,19)");
  } finally { done.close(); }
  await request('/sync', api, 69);
  assert.doesNotMatch(sends[6].text, syncLine);
});

test('open-task reports distinguish a deadline draft from an active or absent deadline', async t => {
  const { request, options } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','مدرّب تجريبي')");
    const draft = JSON.stringify(parseDue('اليوم الساعة الثانية عشرة ليلًا', '2026-01-15T12:00:00Z').draft);
    const insert = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,due_draft) VALUES (?,'a',?,?,?)");
    insert.run(1, 'تكليف بلا وقت', null, null);
    insert.run(2, 'اختيار منتصف الليل', null, draft);
    insert.run(3, 'تعديل موعد قائم', '2026-01-15T14:30:00Z', draft);
    insert.run(4, 'مسودّة تالفة', null, '{synthetic-private-draft');
    insert.run(5, 'تكليف متروك بلا وقت', null, null);
    insert.run(6, 'تحديد موعد جديد', null, draft);
    insert.run(7, 'موعد مخزّن غير صالح', '2026-02-30T10:00:00Z', null);
    db.exec('UPDATE tasks SET due_cleared=1 WHERE id IN (5,6)');
  });
  const inbox = [];
  const api = { async send(text, replyTo) { inbox.push({ text, replyTo }); },
    async upload() { assert.fail('reports and reminders must not upload without data changes'); } };
  await request('/pending بلا موعد', api, 51);
  assert.match(inbox[0].text, /تكليف بلا وقت[^\n]+بلا موعد · #1/u);
  assert.match(inbox[0].text, /اختيار منتصف الليل[^\n]+موعد بانتظار التحديد · #2/u);
  assert.match(inbox[0].text, /مسودّة تالفة[^\n]+مسودّة الموعد بحاجة إلى مراجعة · #4/u);
  assert.match(inbox[0].text, /تكليف متروك بلا وقت[^\n]+بلا موعد باختيار المنسّق · #5/u);
  assert.match(inbox[0].text, /تحديد موعد جديد[^\n]+موعد بانتظار التحديد · #6/u);
  assert.match(inbox[0].text, /موعد مخزّن غير صالح[^\n]+موعد غير صالح · #7/u);
  assert.doesNotMatch(inbox[0].text, /#3|synthetic-private-draft/u);

  await request('/pending', api, 52);
  assert.match(inbox[1].text, /تعديل موعد قائم[^\n]+2026-01-15 16:30 · تعديل الموعد بانتظار الاختيار · #3/u);
  const now = new Date('2026-01-15T15:00:00Z');
  await run({ ...options, trainers: [{ id: 'a', name: 'مدرّب تجريبي' }], now, clock: () => now.getTime(), api });
  assert.match(inbox[2].text, /^ملخص التكليفات المفتوحة/u);
  assert.match(inbox[2].text, /اختيار منتصف الليل[^\n]+موعد بانتظار التحديد/u);
  assert.match(inbox[2].text, /تعديل موعد قائم[^\n]+2026-01-15 16:30 \(متأخر\) · تعديل الموعد بانتظار الاختيار/u);
  assert.equal(inbox.length, 4, 'only the task with a saved deadline prompted a reminder');
  assert.match(inbox[3].text, /^فات موعد[^#]+#3/u);
});

test('/sync counts first dates and replacements that /pending توضيح الموعد can show', async t => {
  const draft = JSON.stringify(parseDue('اليوم الساعة ١٢ ليلًا', '2026-01-15T12:00:00Z').draft);
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias,active) VALUES ('a','أحمد الأول','أحمد',1),('b','أحمد السابق','أحمد',0)");
    const insert = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,status,last_reminder_for) VALUES (?,?,?,?,?,?,?)');
    insert.run(1, 'a', 'موعد أول', null, draft, 'waiting', null);
    insert.run(2, 'a', 'موعد بديل', '2026-01-15T14:30:00Z', draft, 'following', '2026-01-15T14:30:00Z');
    insert.run(3, 'a', 'بدون موعد عمدًا', null, null, 'waiting', null);
    insert.run(4, 'a', 'مسودة خاصة تالفة', null, '{synthetic-corrupt', 'waiting', null);
    insert.run(5, 'a', 'تكليف مغلق', null, draft, 'done', null);
    insert.run(6, 'b', 'تكليف المدرب السابق', null, draft, 'waiting', null);
    const link = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
      VALUES (?,?, 'نص تجريبي خاص','2026-01-15T11:00:00Z',?,'request','recorded',?)`);
    for (const [id, trainer] of [[1,'a'],[2,'a'],[4,'a'],[6,'b']]) link.run(id, 'fixture:' + id, trainer, id);
    db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')");
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshot(), inbox = [];
  const api = { async send(text) { inbox.push(text); },
    async card() { assert.fail('the list must not edit a card'); },
    async upload() { assert.fail('the list must not run exports'); } };
  await request('/pending توضيح الموعد #أحمد', api, 61);
  assert.match(inbox[0], /\/pending توضيح الموعد id a/u);
  assert.match(inbox[0], /أحمد السابق \(غير نشط\): \/pending توضيح الموعد id b/u);
  await request('/pending تَوضيح الموعد id a', api, 62);
  assert.match(inbox[1], /موعد أول[^\n]+موعد بانتظار التحديد · اختر بداية اليوم أو نهايته · \/task 1/u);
  assert.match(inbox[1], /موعد بديل[^\n]+2026-01-15 16:30 · تعديل الموعد بانتظار الاختيار · اختر بداية اليوم أو نهايته · \/task 2/u);
  assert.doesNotMatch(inbox[1], /\/task [3-6]|synthetic-corrupt|مسودة خاصة تالفة/u);
  await request('/pending توضيح الموعد #أحمد_السابق', api, 63);
  assert.match(inbox[2], /تكليف المدرب السابق[^\n]+\/task 6/u);
  assert.doesNotMatch(inbox[2], /\/task [1-5]/u);
  await request('/sync', api, 64, 99);
  await request('/sync', api, 64, 7, 'group');
  assert.equal(inbox.length, 3, 'only the private coordinator can see the count');
  await request('/sync ٢٠٢٦-٠١', api, 64);
  assert.match(inbox[3], /مواعيد بانتظار الاختيار: 3 · \/pending توضيح الموعد/u);
  assert.match(inbox[3], /مسودّات موعد غير قابلة للقراءة: 1 · \/task 4/u);
  assert.doesNotMatch(inbox[3], /موعد أول|موعد بديل|تكليف المدرب السابق|synthetic-corrupt|مسودة خاصة تالفة|\/task [12356]/u);
  assert.deepEqual(snapshot(), before);
});

test('deadline reports offer card shortcuts only for recorded requests', async t => {
  const draft = JSON.stringify(parseDue('اليوم الساعة ١٢ ليلًا', '2026-01-15T12:00:00Z').draft);
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','مدرب تجريبي')");
    const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,last_reminder_for) VALUES (?,'a',?,?,?,?)");
    const archived = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
      VALUES (?,?,'نص أرشيف خاص','2026-01-15T11:00:00Z','a','request',?,?)`);
    for (const [id, title, due, value, review, receipt] of [
      [41, 'موعد يحتاج إصلاحًا', '2026-02-30T14:00:00Z', '{synthetic damaged', 'pending', null],
      [42, 'موعد قابل للإصلاح', '2026-02-30T14:00:00Z', '{synthetic damaged', 'recorded', null],
      [43, 'اختيار موعد محجوب', '2026-01-15T14:30:00Z', draft, 'pending', null],
      [44, 'اختيار موعد متاح', '2026-01-15T14:30:00Z', draft, 'recorded', '2026-01-15T14:30:00Z'],
    ]) {
      task.run(id, title, due, value, receipt);
      archived.run(id, 'fixture:' + id, review, id);
    }
  });
  const snapshot = () => {
    const db = openDb(filename, { readOnly: true });
    try { return ['tasks', 'messages'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()); }
    finally { db.close(); }
  };
  const before = snapshot(), sent = [];
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('a report must not send cards'); },
    async upload() { assert.fail('a report must not export'); } };
  await request('/sync', api, 70);
  assert.match(sent[0], /مسودّات موعد غير قابلة للقراءة: 2 · \/task 42/u);
  assert.match(sent[0], /مواعيد بانتظار الاختيار: 2/u);
  assert.doesNotMatch(sent[0], /\/task 41|نص أرشيف خاص|synthetic/u);
  for (const [index, [command, blocked, available]] of [
    ['/pending مسودات موعد تالفة', 41, 42],
    ['/pending مواعيد غير صالحة', 41, 42],
    ['/pending توضيح الموعد', 43, 44],
  ].entries()) {
    await request(command, api, 71 + index);
    const page = sent.at(-1);
    assert.ok(page.includes(`#${blocked} · رابط الطلب غير صالح`));
    assert.ok(page.includes(`/task ${available}`));
    assert.ok(!page.includes(`/task ${blocked}`));
    assert.match(page, /\/pending روابط الطلبات/u);
    assert.doesNotMatch(page, /نص أرشيف خاص|synthetic/u);
  }
  assert.deepEqual(snapshot(), before);
});

test('/sync points to damaged deadline cards without changing saved deadlines or drafts', async t => {
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','اسم تجريبي خاص')");
    const insert = db.prepare(`INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,status,last_reminder_for)
      VALUES (?,'a','عنوان تجريبي خاص','2026-01-15T10:00:00Z',?,?, '2026-01-15T10:00:00Z')`);
    for (const id of [43, 44, 42, 41, 45, 46]) insert.run(id, '{synthetic-private-draft', id === 45 ? 'done' : 'following');
    db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,draft,card_id) VALUES
      (41,'fixture:41','أرسل التقرير','2026-01-15T09:00:00Z','a','request','recorded',41,NULL,101),
      (46,'fixture:46','نص تجريبي خاص','2026-01-15T09:00:00Z','a','request','recorded',46,'{}',106)`);
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT id,due_at,due_draft,last_reminder_for FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshot(), sent = [], cards = [];
  const api = { async send(text) { sent.push(text); }, async card(id, card) { cards.push(card); return id; }, async answer() {},
    async upload() { assert.fail('viewing a damaged draft must not run exports'); } };
  await request('/sync', api, 65);
  assert.equal(cards.length, 0, 'status must not deliver a card automatically');
  assert.match(sent[0], /مسودّات موعد غير قابلة للقراءة: 4 · \/task 41/u);
  assert.match(sent[0], /للمزيد[^\n]+\/pending مسودات موعد تالفة/u);
  assert.match(sent[0], /مسودّات تصحيح معلّقة: 1/u);
  assert.doesNotMatch(sent[0], /مواعيد بانتظار الاختيار|\/task 4[2-6]|synthetic-private-draft|تجريبي خاص/u);
  await request('/task ٤١', api, 66);
  assert.match(cards[0].text, /تعذّر قراءة مسودّة الموعد/u);
  const restart = cards[0].reply_markup.inline_keyboard.flat().find(button => button.text === 'إعادة اختيار الموعد');
  assert.ok(restart);
  assert.deepEqual(snapshot(), before);

  await run({ ...options, api, update: { callback_query: {
    id: 'fixture-restart', data: restart.callback_data, from: { id: 7 }, message: { message_id: 101, chat: { id: 7, type: 'private' } },
  } } });
  await request('/sync', api, 67);
  assert.match(sent.at(-1), /مواعيد بانتظار الاختيار: 1/u);
  assert.match(sent.at(-1), /مسودّات موعد غير قابلة للقراءة: 3\nللمزيد/u);
  const [restarted, ...untouched] = snapshot();
  assert.deepEqual(untouched, before.slice(1));
  assert.equal(restarted.due_at, before[0].due_at);
  assert.equal(restarted.last_reminder_for, before[0].last_reminder_for);
});

test('the damaged deadline draft list is private, scoped and read-only', async t => {
  const draft = JSON.stringify(parseDue('اليوم الساعة ١٢ ليلًا', '2026-01-15T12:00:00Z').draft);
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','بلال')");
    const put = db.prepare(`INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,status)
      VALUES (?,?,?,'2026-01-15T10:00:00Z',?,?)`);
    for (const id of [51, 52, 53, 54]) put.run(id, 'a', 'تكليف للمراجعة', '{synthetic private', 'following');
    put.run(55, 'a', 'اختيار صالح', draft, 'waiting');
    put.run(56, 'b', 'تكليف مدرّب آخر', '{synthetic other', 'waiting');
    put.run(57, 'a', 'تكليف مغلق', '{synthetic closed', 'done');
    put.run(58, 'a', 'تصحيح معلّق', '{synthetic locked', 'waiting');
    db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,draft)
      VALUES (58,'fixture:58','نص تجريبي','2026-01-15T09:00:00Z','a','request','recorded',58,'{}')`);
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT id,due_at,due_draft,status,last_reminder_for FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshot(), replies = [];
  const api = { async send(text) { replies.push(text); },
    async upload() { assert.fail('listing drafts must not trigger OneDrive'); },
    async card() { assert.fail('listing drafts must not edit cards'); } };
  const command = '/pending مسودّات موعد تالفة #أحمد';
  await request(command, api, 68, 7, 'group');
  await request(command, api, 68, 99);
  assert.deepEqual(replies, []);
  await request(command, api, 68);
  assert.match(replies[0], /مسودّات مواعيد تحتاج إلى مراجعة/u);
  assert.deepEqual([...replies[0].matchAll(/#(\d+) · رابط الطلب غير صالح/gu)].map(match => Number(match[1])), [51, 52, 53, 54]);
  assert.doesNotMatch(replies[0], /synthetic|اختيار صالح|مدرّب آخر|تكليف مغلق|تصحيح معلّق/u);
  await request('/pending مسودات موعد تالفة', api, 69);
  assert.match(replies[1], /#56 · رابط الطلب غير صالح/u);
  assert.deepEqual(snapshot(), before);
});

test('a deadline choice becomes actionable again after cancelling a pending card correction', async t => {
  const draft = JSON.stringify(parseDue('اليوم الساعة ١٢ ليلًا', '2026-01-15T12:00:00Z').draft);
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد')");
    db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,due_draft) VALUES (1,'a','التقرير','2026-01-15T14:30:00Z',?)")
      .run(draft);
    db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,draft,card_id,revision)
      VALUES (1,'fixture:1','أرسل التقرير','2026-01-15T10:00:00Z','a','request','recorded',1,?,107,1)`)
      .run(JSON.stringify({ type: 'note', trainer_id: 'a', task_id: null }));
  });
  const sent = [], cards = [];
  const api = {
    async send(text) { sent.push(text); },
    async card(id, card) { cards.push(card); return id; },
    async answer() {},
    async upload() { assert.fail('cancelling a preview must not upload'); },
  };
  await request('/pending توضيح الموعد', api, 81);
  assert.match(sent.at(-1), /لا توجد مواعيد تنتظر اختيارًا/u);
  await request('/sync', api, 85);
  assert.match(sent.at(-1), /مسودّات تصحيح معلّقة: 1/u);
  assert.doesNotMatch(sent.at(-1), /مواعيد بانتظار الاختيار/u);
  await request('/pending', api, 82);
  assert.match(sent.at(-1), /التقرير[^\n]+2026-01-15 16:30[^\n]+راجع تصحيح البطاقة أولًا/u);
  await request('/task 1', api, 83);
  const cancel = cards.at(-1).reply_markup.inline_keyboard.flat().find(button => button.text === 'إلغاء');
  assert.ok(cancel);
  await run({ ...options, trainers: [{ id: 'a', name: 'أحمد' }], api, update: { callback_query: {
    id: 'fixture', data: cancel.callback_data, from: { id: 7 }, message: { message_id: 107, chat: { id: 7, type: 'private' } },
  } } });
  await request('/pending توضيح الموعد', api, 84);
  assert.match(sent.at(-1), /التقرير[^\n]+تعديل الموعد بانتظار الاختيار · اختر بداية اليوم أو نهايته · \/task 1/u);
  await request('/sync', api, 86);
  assert.match(sent.at(-1), /مواعيد بانتظار الاختيار: 1 · \/pending توضيح الموعد/u);
  const db = openDb(filename);
  try {
    assert.deepEqual({ ...db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get() },
      { due_at: '2026-01-15T14:30:00Z', due_draft: draft, last_reminder_for: null });
  } finally { db.close(); }
});

test('the deadline choice list resumes a rejected page without repeating earlier pages', async t => {
  const draft = JSON.stringify(parseDue('بكرا الساعة ٥', '2026-01-15T12:00:00Z').draft);
  const { request } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة')");
    const insert = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_draft) VALUES (?,?,?,?)");
    insert.run(1, 'a', 'تكليف أول ' + 'س'.repeat(4090), draft);
    insert.run(2, 'a', 'تكليف ثاني ' + 'ن'.repeat(4090), draft);
    insert.run(3, 'b', 'تكليف مختلف', draft);
  });
  const attempts = [];
  const api = { async send(text, replyTo) {
    attempts.push({ text, replyTo });
    if (attempts.length === 2) throw new Error('synthetic rejection of second page');
  } };
  const command = '/pending توضيح الموعد #أحمد';
  await assert.rejects(request(command, api, 64), /synthetic rejection/u);
  await request(command, api, 64);
  await request(command, api, 64);
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts.map(attempt => attempt.replyTo), [64, 64, 64]);
  assert.match(attempts[0].text, /#1 · رابط الطلب غير صالح/u);
  assert.doesNotMatch(attempts[0].text, /#[23] · رابط الطلب غير صالح/u);
  assert.match(attempts[1].text, /#2 · رابط الطلب غير صالح/u);
  assert.doesNotMatch(attempts[1].text, /#[13] · رابط الطلب غير صالح/u);
  assert.deepEqual(attempts[2], attempts[1]);
  assert.ok(attempts.every(attempt => attempt.text.length <= 4096));
});

test('open-task lists distinguish a proposed reply without treating it as confirmed', async t => {
  const { request, options } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة');
    INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES
      (1,'a','الحضور','waiting','2026-01-15T11:00:00Z'),(2,'a','التقرير','waiting','2026-01-15T11:10:00Z'),
      (3,'a','المراجعة','following','2026-01-15T11:20:00Z');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,candidate_id,draft) VALUES
      (11,'fixture:11','private text','2026-01-15T11:30:00Z','a','reply','pending',1,NULL),
      (12,'fixture:12','private reply to other trainer','2026-01-15T11:30:00Z','b','reply','pending',2,NULL),
      (13,'fixture:13','private draft','2026-01-15T11:30:00Z','a','reply','pending',3,'{}');`));
  const inbox = [];
  const api = { async send(text) { inbox.push(text); }, async upload() { assert.fail('no data changes to upload'); } };
  await request('/pending متأخر #أحمد', api, 71);
  await run({ ...options, trainers: [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'سارة' }],
    now: new Date('2026-01-15T15:01:00Z'), api });
  for (const report of inbox.slice(0, 2)) {
    assert.match(report, /الحضور[^\n]+بانتظار الرد[^\n]+ردّ مقترح بانتظار التأكيد[^\n]+#1/u);
    assert.doesNotMatch(report, /(?:التقرير|المراجعة)[^\n]+ردّ مقترح بانتظار التأكيد|private|\/review/u);
  }
  assert.ok(inbox.slice(2).some(text => /^فات موعد[^\n]+#1/u.test(text)), 'reminders are not suppressed');
});

test('/pending رد مقترح shows only open tasks with an actionable reply from the same trainer', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias,active) VALUES ('a','أحمد','أحمد',1),('b','أحمد السابق','أحمد',0);
    INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reminder_for) VALUES
      (1,'a','الحضور','waiting','2026-01-15T11:00:00Z','2026-01-15T11:00:00Z'),
      (2,'a','التقرير','following',NULL,NULL), (3,'a','المراجعة','waiting',NULL,NULL),
      (4,'a','تكليف مغلق','done',NULL,NULL), (5,'a','تكليف سابق','following',NULL,NULL),
      (6,'b','مهمة المدرب السابق','following',NULL,NULL);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,candidate_id,draft) VALUES
      (11,'fixture:11','private text','2026-01-15T11:30:00Z','a','reply','pending',1,NULL),
      (12,'fixture:12','private text','2026-01-15T11:30:00Z','a','reply','pending',1,NULL),
      (13,'fixture:13','private text','2026-01-15T11:30:00Z','b','reply','pending',2,NULL),
      (14,'fixture:14','private text','2026-01-15T11:30:00Z','a','reply','pending',3,'{}'),
      (15,'fixture:15','private text','2026-01-15T11:30:00Z','a','reply','pending',4,NULL),
      (16,'fixture:16','private text','2026-01-15T11:30:00Z','a','reply','excluded',5,NULL),
      (17,'fixture:17','private text','2026-01-15T11:30:00Z','a','reply','confirmed',5,NULL),
      (18,'fixture:18','private text','2026-01-15T11:30:00Z','a','reply','pending',NULL,NULL),
      (19,'fixture:19','private text','2026-01-15T11:30:00Z','b','reply','pending',6,NULL);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const snapshot = () => {
    const db = openDb(filename);
    try { return ['tasks', 'messages'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()); }
    finally { db.close(); }
  };
  const before = snapshot(), inbox = [];
  const api = { async send(text, replyTo) { inbox.push({ text, replyTo }); },
    async card() { assert.fail('the report must not edit cards'); },
    async upload() { assert.fail('the report must not upload'); } };
  await request('/pending رد مقترح', api, 90, 99);
  await request('/pending رد مقترح', api, 90, 7, 'group');
  assert.equal(inbox.length, 0);
  await request('/pending رد مقترح', api, 90);
  await request('/pending رد مقترح', api, 90);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].replyTo, 90);
  assert.match(inbox[0].text, /^عدد التكليفات المطابقة: 2$/mu);
  assert.doesNotMatch(inbox[0].text, /الصفحة/u);
  assert.deepEqual([...inbox[0].text.matchAll(/ · #(\d+)$/gmu)].map(row => row[1]), ['1', '6']);
  assert.match(inbox[0].text, /الحضور[^\n]+بانتظار الرد[^\n]+ردّ مقترح بانتظار التأكيد · لم تُرسل البطاقة بعد · \/review 11 · #1/u);
  assert.doesNotMatch(inbox[0].text, /private|\/review 12/u);
  await request('/pending ردّ مقترح #أحمد', api, 91);
  assert.match(inbox[1].text, /\/pending رد مقترح id a/u);
  assert.match(inbox[1].text, /أحمد السابق \(غير نشط\): \/pending رد مقترح id b/u);
  await request('/pending رد مقترح id b', api, 92);
  assert.match(inbox[2].text, /مهمة المدرب السابق[^\n]+\/review 19 · #6/u);
  assert.doesNotMatch(inbox[2].text, /#1/u);
  assert.match(inbox[2].text, /^عدد التكليفات المطابقة: 1$/mu);
  assert.deepEqual(snapshot(), before);
});

test('proposed reply shortcuts fit long reports and open only the selected card', async t => {
  const { request, filename, options } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES
      (1,'a','الحضور ' || printf('%06000d', 0),'waiting'),
      (2,'a','التقرير ' || printf('%06000d', 0),'following'),
      (3,'a','الملخص','waiting');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,candidate_id) VALUES
      (-2,'fixture:-2','private invalid ID','2026-01-15T10:00:00Z','a','reply','pending',1),
      (11,'fixture:11','private selected reply','2026-01-15T10:00:00Z','a','reply','pending',1),
      (12,'fixture:12','private other reply','2026-01-15T10:00:00Z','a','reply','pending',2),
      (0,'fixture:0','private unusable ID','2026-01-15T10:00:00Z','a','reply','pending',3);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const reports = [], cards = [], attempts = [];
  const api = {
    async send(text) {
      attempts.push(text);
      if (attempts.length === 2) throw new ProviderRequestError('Telegram sendMessage', 429);
      reports.push(text);
    },
    async card(id, payload) { cards.push([id, payload]); return 201; },
    async upload() { assert.fail('list and card lookup must not export'); },
  };
  options.clock = () => options.now.getTime();
  await assert.rejects(request('/pending رد مقترح', api, 930), /HTTP 429/u);
  await request('/pending رد مقترح', api, 930);
  await request('/pending رد مقترح', api, 930);
  assert.equal(attempts[2], attempts[1], 'retry must preserve the rejected page including its numbering');
  assert.equal(attempts.length, reports.length + 1);
  assert.ok(reports.length > 1);
  for (const [i, text] of reports.entries()) {
    assert.ok(text.split('\n').includes('الصفحة ' + (i + 1) + ' من ' + reports.length));
    if (i) assert.doesNotMatch(text, /عدد التكليفات المطابقة/u);
    else assert.match(text, /^عدد التكليفات المطابقة: 3$/mu);
  }
  assert.ok(reports.every(text => text.length <= 4096 && !/private|\/review (?:0|-2)/u.test(text)));
  assert.equal(cards.length, 0);
  assert.deepEqual(reports.join('\n').match(/\/review \d+ · #\d+/gu), ['/review 11 · #1', '/review 12 · #2']);
  assert.match(reports.at(-1), /الملخص[^\n]+ردّ مقترح بانتظار التأكيد · #3/u);
  const shortcut = reports.join('\n').match(/\/review 11/u)[0];
  options.now = new Date('2026-01-15T12:10:00Z');
  await request(shortcut, api, 931);
  assert.equal(cards.length, 1);
  assert.match(cards[0][1].text, /private selected reply/u);
  const db = openDb(filename);
  try {
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'waiting');
    assert.deepEqual({ ...db.prepare('SELECT review,task_id,candidate_id FROM messages WHERE id=11').get() },
      { review: 'pending', task_id: null, candidate_id: 1 });
    assert.equal(db.prepare('SELECT card_id FROM messages WHERE id=12').get().card_id, null);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { db.close(); }
});

test('proposed tasks flag uncertain reply cards without recreating them or confusing a pending edit', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES
      (1,'a','إرسال غير مؤكّد ' || printf('%06000d', 0),'waiting'),
      (2,'a','بطاقة لم ترسل','waiting'),
      (3,'a','تحديث بطاقة موجودة','waiting');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,candidate_id,card_id,card_creation_unconfirmed,pending_view) VALUES
      (11,'fixture:11','private uncertain','2026-01-15T10:00:00Z','a','reply','pending',1,NULL,1,'{}'),
      (12,'fixture:12','private unsent','2026-01-15T10:00:00Z','a','reply','pending',2,NULL,0,'{}'),
      (13,'fixture:13','private existing','2026-01-15T10:00:00Z','a','reply','pending',3,101,0,'{}');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const saved = () => {
    const db = openDb(filename);
    try {
      return [db.prepare('SELECT * FROM messages ORDER BY id').all(),
        db.prepare('SELECT * FROM tasks ORDER BY id').all(),
        db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()];
    } finally { db.close(); }
  };
  const before = saved(), reports = [];
  const api = {
    async send(text) { reports.push(text); },
    async card() { assert.fail('reading the list must not create or update a card'); },
    async upload() { assert.fail('reading the list must not export'); },
  };
  await request('/pending رد مقترح', api, 932);
  assert.ok(reports.every(text => text.length <= 4096 && !/private/u.test(text)));
  const rows = reports.join('\n').split('\n').filter(line => line.startsWith('• '));
  assert.equal(rows.length, 3);
  assert.match(rows[0], /إرسال غير مؤكّد[^\n]+لم يتأكّد وصول البطاقة؛ راجع المحادثة قبل فتحها من جديد · \/review 11 · #1$/u);
  assert.match(rows[1], /بطاقة لم ترسل[^\n]+لم تُرسل البطاقة بعد · \/review 12 · #2$/u);
  assert.match(rows[2], /تحديث بطاقة موجودة[^\n]+ردّ مقترح بانتظار التأكيد · \/review 13 · #3$/u);
  assert.doesNotMatch(rows[2], /لم يتأكّد وصول|لم تُرسل البطاقة/u);
  reports.length = 0;
  await request('/pending', api, 933);
  assert.ok(reports.every(text => !/\/review |لم يتأكّد وصول البطاقة|لم تُرسل البطاقة/u.test(text)));
  assert.deepEqual(saved(), before);
});

test('task lists count valid proposals, not stale saved replies for other reports', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة');
    INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES
      (1,'a','تقرير المتابعة','waiting','2026-01-15T13:00:00Z'),
      (2,'a','مستند آخر','following','2026-01-15T14:00:00Z'),
      (3,'b','تكليف منفصل','waiting','2026-01-15T15:00:00Z');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome,candidate_id) VALUES
      (11,'fixture:11','رابط تقرير الحضور انحذف بعدين أرسلت رابط تقرير الحضور الجديد','2026-01-15T10:00:00Z','a','reply','pending','done',1),
      (12,'fixture:12','مرفق تقرير الحضور ما وصل','2026-01-15T10:00:00Z','a','reply','pending','followup',2),
      (13,'fixture:13','نص خاص للرد الصحيح','2026-01-15T11:00:00Z','a','reply','pending','followup',2),
      (14,'fixture:14','نص خاص للمدرب الآخر','2026-01-15T11:00:00Z','b','reply','pending','followup',3);
    INSERT INTO settings(key,value) VALUES('export_pending','51');
  `));
  const snapshot = () => {
    const db = openDb(filename);
    try { return [db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare('SELECT * FROM messages ORDER BY id').all(),
      db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()]; }
    finally { db.close(); }
  };
  const before = snapshot(), reports = [];
  const api = { async send(text) { reports.push(text); }, async upload() { assert.fail('report must not export'); },
    async card() { assert.fail('report must not open any card'); } };
  await request('/pending', api, 920);
  await request('/pending رد مقترح #أحمد', api, 921);
  await request('/pending ٢٠٢٦-٠١-١٥ #أحمد', api, 922);
  await request('/pending مراجعة', api, 923);
  assert.match(reports[0], /تقرير المتابعة[^\n]+#1/u);
  assert.doesNotMatch(reports[0], /تقرير المتابعة[^\n]+ردّ مقترح بانتظار التأكيد/u);
  assert.match(reports[0], /تكليف منفصل[^\n]+ردّ مقترح بانتظار التأكيد[^\n]+#3/u);
  assert.doesNotMatch(reports[1], /#1|#3|تقرير المتابعة|تكليف منفصل/u);
  assert.match(reports[1], /مستند آخر[^\n]+ردّ مقترح بانتظار التأكيد · لم تُرسل البطاقة بعد · \/review 13 · #2/u);
  assert.doesNotMatch(reports[1], /\/review (?:11|12|14)/u);
  assert.match(reports[2], /تقرير المتابعة[^\n]+#1/u);
  assert.doesNotMatch(reports[2], /تقرير المتابعة[^\n]+ردّ مقترح بانتظار التأكيد|تكليف منفصل/u);
  assert.match(reports[3], /رسالة #11[^\n]+لا يوجد تكليف مطابق/u);
  assert.ok(reports.every(text => !/نص خاص|انحذف/u.test(text)));
  assert.deepEqual(snapshot(), before);
});

test('/pending تذكيرات lists only due, unconfirmed reminders without sending them', async t => {
  const { request, filename, options } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة');
    INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reminder_for) VALUES
      (1,'a','تقرير مستحق الآن','waiting','2026-01-15T14:00:00+02:00',NULL),
      (2,'a','تذكير مؤكّد','waiting','2026-01-15T14:00:00+02:00','2026-01-15T12:00:00Z'),
      (3,'b','ملف مؤجل سابقًا','following','2026-01-15T11:59:00Z','2026-01-15T11:00:00Z'),
      (4,'a','تكليف منجَز','done','2026-01-15T11:59:00Z',NULL),
      (5,'a','موعد مستقبلي','waiting','2026-01-15T12:01:00Z',NULL),
      (6,'a','موعد مستحيل','waiting','2026-01-00T12:00:00Z',NULL),
      (7,'a','تكليف غير مؤرّخ','waiting',NULL,NULL),
      (8,'a','طلب غير مطابق','waiting','2026-01-15T11:58:00Z',NULL);
    INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review,task_id) VALUES
      (1,'fixture:1','2026-01-15T10:00:00Z','طلب خاص','a','request','recorded',1),
      (8,'fixture:8','2026-01-15T10:00:00Z','طلب خاص لمدرب مختلف','b','request','recorded',8);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  options.clock = () => options.now.getTime();
  const snapshot = () => {
    const db = openDb(filename);
    try { return [db.prepare('SELECT * FROM tasks ORDER BY id').all(),
      db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value]; }
    finally { db.close(); }
  };
  const before = snapshot(), inbox = [];
  const api = { async send(text, replyTo) { inbox.push({ text, replyTo }); },
    async card() { assert.fail('viewing reminders must not edit or send cards'); },
    async upload() { assert.fail('viewing reminders must not upload'); } };
  await request('/pending تذكيرات', api, 90, 99);
  await request('/pending تذكيرات', api, 90, 7, 'group');
  assert.deepEqual(inbox, []);
  await request('/pending تذكيرات', api, 90);
  await request('/pending تذكيرات', api, 90);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].replyTo, 90);
  assert.match(inbox[0].text, /تذكيرات مستحقة لم يُؤكّد إرسالها/u);
  assert.match(inbox[0].text, /^عدد التكليفات المطابقة: 3$/mu);
  assert.doesNotMatch(inbox[0].text, /الصفحة/u);
  const taskIds = text => [...text.matchAll(/ · \/task (\d+)$/gmu)].map(row => row[1]).sort();
  assert.deepEqual(taskIds(inbox[0].text), ['1']);
  assert.match(inbox[0].text, /ملف مؤجل سابقًا[^\n]+#3 · رابط الطلب غير صالح/u);
  assert.match(inbox[0].text, /طلب غير مطابق[^\n]+#8 · رابط الطلب غير صالح/u);
  assert.doesNotMatch(inbox[0].text, /طلب خاص لمدرب مختلف/u);
  assert.match(inbox[0].text, /لمراجعة روابط الطلبات: \/pending روابط الطلبات$/u);
  await request('/pending تذكيرات #أحمد', api, 91);
  assert.deepEqual(taskIds(inbox[1].text), ['1']);
  assert.match(inbox[1].text, /^عدد التكليفات المطابقة: 2$/mu);
  assert.match(inbox[1].text, /#8 · رابط الطلب غير صالح/u);
  assert.doesNotMatch(inbox[1].text, /#3/u);
  await request('/sync', api, 92);
  assert.match(inbox[2].text, /تذكيرات مستحقة لم تُرسل: 3[^]*لعرض التذكيرات المستحقة غير المرسلة: \/pending تذكيرات/u);
  assert.doesNotMatch(inbox[2].text, /تقرير مستحق الآن|ملف مؤجل سابقًا/u);
  const review = inbox[1].text.match(/\/pending روابط الطلبات id a$/u)?.[0];
  assert.ok(review);
  await request(review, api, 93);
  assert.match(inbox[3].text, /#8 · المدرّب في الأرشيف لا يطابق التكليف/u);
  assert.doesNotMatch(inbox[3].text, /#3|طلب خاص لمدرب مختلف/u);
  assert.deepEqual(snapshot(), before);
});


test('due reminder pages keep the original count, Jerusalem time and shortcuts after rejection', async t => {
  const { request, options } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة');
    INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES
      (1,'a','التقرير ' || printf('%06000d',0),'waiting','2026-01-15T11:00:00Z'),
      (2,'a','المتابعة ' || printf('%06000d',0),'following','2026-01-15T11:01:00Z'),
      (3,'a','موعد لم يحن','waiting','2026-01-15T12:01:00Z'),
      (4,'b','مستحق خارج الفلتر','waiting','2026-01-15T11:00:00Z');
    INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review,task_id) VALUES
      (1,'fixture:1','2026-01-15T10:00:00Z','طلب خاص','a','request','recorded',1),
      (2,'fixture:2','2026-01-15T10:00:00Z','طلب خاص','a','request','recorded',2);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  options.clock = () => options.now.getTime();
  const reports = [];
  const api = {
    async send(text, replyTo) {
      assert.equal(replyTo, 940);
      reports.push(text);
      if (reports.length === 2) throw new ProviderRequestError('Telegram sendMessage', 429);
    },
    async card() { assert.fail('the report must not open a card'); },
    async upload() { assert.fail('the report must not start an export'); },
  };
  const command = '/pending تذكيرات #أحمد';
  await assert.rejects(request(command, api, 940), /HTTP 429/u);
  options.now = new Date('2026-01-15T12:03:00Z');
  await request(command, api, 940);
  await request(command, api, 940);
  assert.equal(reports.length, 3);
  assert.equal(reports[1], reports[2]);
  assert.match(reports[0], /^الصفحة 1 من 2\nعدد التكليفات المطابقة: 2$/mu);
  assert.match(reports[0], /\/task 1$/mu);
  assert.match(reports[1], /^الصفحة 2 من 2$/mu);
  assert.match(reports[1], /\/task 2$/mu);
  assert.doesNotMatch(reports[1], /عدد التكليفات المطابقة/u);
  for (const text of reports) {
    assert.match(text, /وقت إعداد القائمة: 2026-01-15 14:00 بتوقيت القدس/u);
    assert.doesNotMatch(text, /مستحق خارج الفلتر|موعد لم يحن|طلب خاص|14:03/u);
    assert.ok(text.length <= 4096);
  }
});

test('/pending تذكيرات marks only the matching attempt or unreadable receipt without changing reminders', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
      (101,'a','Plain due','2026-01-15T11:00:00Z',NULL),
      (102,'a','Matching due','2026-01-15T13:00:00+02:00',NULL),
      (103,'a','Stale due','2026-01-15T11:00:00Z',NULL),
      (104,'a','Unreadable due','2026-01-15T11:00:00Z','private invalid receipt'),
      (105,'a','Future reminder','2026-01-15T12:01:00Z',NULL),
      (106,'a','Confirmed reminder','2026-01-15T11:00:00Z','2026-01-15T13:00:00+02:00'),
      (107,'b','Other trainer due','2026-01-15T11:00:00Z',NULL);
    INSERT INTO reminder_unconfirmed(task_id,deadline) VALUES
      (102,'2026-01-15T11:00:00.000Z'),(103,'2026-01-15T10:00:00.000Z'),(105,'2026-01-15T12:01:00.000Z');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  options.clock = () => options.now.getTime();
  function snapshot() {
    const db = openDb(filename);
    try {
      return [db.prepare('SELECT * FROM tasks ORDER BY id').all(),
        db.prepare('SELECT * FROM reminder_unconfirmed ORDER BY task_id').all(),
        db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()];
    } finally { db.close(); }
  }
  const saved = snapshot(), reports = [];
  const api = { async send(text, id) { reports.push({ text, id }); },
    async card() { assert.fail('viewing reminders must not deliver a card'); },
    async upload() { assert.fail('viewing reminders must not trigger an upload'); } };
  await request('/pending تذكيرات id a', api, 191, 99);
  await request('/pending تذكيرات id a', api, 191, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/pending تذكيرات id a', api, 191);
  assert.equal(reports.length, 1, 'only the private command reply is sent');
  assert.equal(reports[0].id, 191);
  const rows = reports[0].text.split('\n').filter(line => line.startsWith('• '));
  assert.equal(rows.length, 4);
  const uncertain = /قد يكون التذكير وصل بلا تأكيد/u;
  const unreadable = /تأكيد تذكير غير مقروء/u;
  assert.match(rows[1], uncertain);
  assert.match(rows[3], unreadable);
  for (const i of [0, 2, 3]) assert.doesNotMatch(rows[i], uncertain);
  for (const i of [0, 1, 2]) assert.doesNotMatch(rows[i], unreadable);
  assert.doesNotMatch(reports[0].text, /private invalid receipt|Future reminder|Confirmed reminder|Other trainer due/u);
  await request('/pending id a', api, 192);
  assert.equal(reports.length, 2);
  assert.doesNotMatch(reports[1].text, uncertain);
  assert.doesNotMatch(reports[1].text, unreadable);
  assert.deepEqual(snapshot(), saved);
});

test('long reminder pages keep the deadline and scoped review shortcut without sending reminders', async t => {
  const { request, options, filename } = fixture(t, db => {
    db.exec(`
      INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة');
      INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review,task_id) VALUES
        (1,'fixture:1','2026-01-15T10:00:00Z','طلب خاص','a','request','recorded',1),
        (3,'fixture:3','2026-01-15T10:00:00Z','طلب خاص','a','request','recorded',3);`);
    const insert = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(?,?,?,?)');
    for (const [id, trainer, minute] of [[1,'a','00'],[2,'a','01'],[3,'a','02'],[4,'b','03']]) {
      insert.run(id, trainer, 'عنوان تجريبي ' + '📎'.repeat(3000), `2026-01-15T11:${minute}:00Z`);
    }
    db.exec("INSERT INTO reminder_unconfirmed(task_id,deadline) VALUES (2,'2026-01-15T11:01:00Z')");
  });
  options.clock = () => options.now.getTime();
  const read = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = read(), pages = [];
  const api = { async send(text, replyTo) { pages.push({ text, replyTo }); },
    async card() { assert.fail('viewing must not update any card'); },
    async upload() { assert.fail('viewing must not upload'); } };
  await request('/pending تذكيرات id a', api, 94);
  await request('/pending تذكيرات id a', api, 94);
  assert.equal(pages.length, 3);
  const hint = /لمراجعة روابط الطلبات: \/pending روابط الطلبات id a$/u;
  for (const [index, { text, replyTo }] of pages.entries()) {
    assert.equal(replyTo, 94);
    assert.ok(text.length <= 4096);
    assert.equal(text.isWellFormed(), true, 'truncation must preserve whole characters');
    assert.match(text, new RegExp(`2026-01-15 13:0${index}`, 'u'));
  }
  assert.match(pages[0].text, /\/task 1$/u);
  assert.match(pages[1].text, /#2 · رابط الطلب غير صالح/u);
  assert.match(pages[1].text, /قد يكون التذكير وصل بلا تأكيد/u);
  assert.match(pages[1].text, hint);
  assert.match(pages[2].text, /\/task 3$/u);
  assert.doesNotMatch(pages[0].text + pages[2].text, /لمراجعة روابط الطلبات/u);
  assert.ok(pages.every(({ text }) => !/سارة|#4|طلب خاص/u.test(text)));
  assert.deepEqual(read(), before);
});

test('/pending مراجعة lists unconfirmed replies without changing tasks or publishing reply text', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES (10,'a','عنوان خاص','waiting'),(11,'b','تكليف آخر','waiting');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id,card_id,draft) VALUES
      (21,'fixture:21','private reply 1','2026-01-15T10:00:00Z','a','reply','pending',NULL,10,101,NULL),
      (22,'fixture:22','private reply 2','2026-01-15T10:30:00+02:00','b','reply','pending',NULL,NULL,NULL,NULL),
      (23,'fixture:23','private reply 3','2026-01-15T11:00:00Z','a','reply','pending',NULL,11,103,NULL),
      (24,'fixture:24','private reply 4','2026-01-15T08:00:00Z','a','reply','confirmed',10,10,104,NULL),
      (25,'fixture:25','private recorded note','2026-01-15T08:00:00Z','a','note','pending',NULL,NULL,105,NULL),
      (26,'fixture:26','private draft','2026-01-15T08:00:00Z','a','reply','pending',NULL,10,106,'{}');
    UPDATE messages SET outcome='done' WHERE id IN (21,24);
    UPDATE messages SET outcome='followup' WHERE id=22;
    UPDATE messages SET outcome='private-invalid-outcome' WHERE id=23;
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const inbox = [];
  const api = { async send(text, replyTo) { inbox.push([text, replyTo]); },
    async card() { assert.fail('review report must not deliver cards'); },
    async upload() { assert.fail('review report must not upload'); } };
  await request('/pending مراجعة', api, 62, 99);
  await request('/pending مراجعة', api, 62, 7, 'group');
  await request('/pending مُراجعة', api, 62);
  await request('/pending مُراجعة', api, 62);
  assert.equal(inbox.length, 1);
  const [[report, replyTo]] = inbox;
  assert.equal(replyTo, 62);
  assert.match(report, /الردود بانتظار تأكيد الربط: 3/u);
  assert.deepEqual([...report.matchAll(/رسالة #([0-9]+)/gu)].map(match => Number(match[1])), [22, 21, 23]);
  assert.match(report, /رسالة #21[^\n]+التكليف المقترح #10 · اقتراح: تسليم/u);
  assert.match(report, /^\/review 22$/mu);
  assert.match(report, /استبدل الرقم برقم رسالتها/u);
  assert.match(report, /رسالة #22[^\n]+يحتاج اختيار تكليف · اقتراح: متابعة[^\n]+لم تُرسل البطاقة/u);
  assert.match(report, /رسالة #23[^\n]+يحتاج اختيار تكليف/u);
  assert.doesNotMatch(report, /رسالة #23[^\n]+اقتراح:/u);
  assert.doesNotMatch(report, /private|عنوان خاص|#11|#24|#25|#26/u);
  await request('/pending مراجعة تسليم id a', api, 63);
  const single = inbox.at(-1)[0];
  const copy = single.match(/^\/review 21$/mu)?.[0];
  assert.ok(copy);
  assert.doesNotMatch(single, /استبدل الرقم|#22|#23/u);
  const cardIds = [];
  await request(copy, { ...api, async card(id) { cardIds.push(id); return id; } }, 64);
  assert.deepEqual(cardIds, [101]);

  const db = openDb(filename);
  try {
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id=10').get().status, 'waiting');
    assert.equal(db.prepare('SELECT review FROM messages WHERE id=21').get().review, 'pending');
    assert.equal(db.prepare('SELECT draft FROM messages WHERE id=26').get().draft, '{}');
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { db.close(); }
});

test('/pending review caps the list while showing the full count', async t => {
  const { request } = fixture(t, db => {
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,review)
      VALUES (?,?,'synthetic','2026-01-15T10:00:00Z','reply','pending')`);
    for (let id = 1; id <= 25; id++) insert.run(id, `fixture:${id}`);
  });
  const inbox = [];
  await request('/pending review', { async send(text) { inbox.push(text); } });
  assert.equal(inbox.length, 1);
  assert.match(inbox[0], /تأكيد الربط: 25/u);
  assert.match(inbox[0], /عرض أقدم 20 ردًّا/u);
  assert.equal([...inbox[0].matchAll(/رسالة #/gu)].length, 20);
  assert.ok(inbox[0].length <= 4096);
});

test('/pending مراجعة can continue past a confirmed anchor without skipping later replies', async t => {
  const { request, filename } = fixture(t, db => {
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,review)
      VALUES (?,?,'not for display',?,'reply','pending')`);
    for (let id = 1; id <= 45; id++) {
      const date = id <= 5 ? '2026-02-30T10:00:00Z'
        : id <= 25 ? '2026-01-15T13:00:00+03:00' : '2026-01-15T10:00:00Z';
      insert.run(id, `fixture:${id}`, date);
    }
  });
  const inbox = [];
  const api = { async send(text, replyTo) { inbox.push([text, replyTo]); },
    async card() { assert.fail('review pagination must not deliver cards'); },
    async upload() { assert.fail('review pagination must not upload'); } };
  const ids = index => [...inbox[index][0].matchAll(/رسالة #(\d+)/gu)].map(match => Number(match[1]));

  await request('/pending مراجعة', api, 90);
  assert.deepEqual(ids(0), Array.from({ length: 20 }, (_, i) => i + 6));
  assert.match(inbox[0][0], /\/pending مراجعة بعد 25/u);
  const db = openDb(filename);
  try { db.exec("UPDATE messages SET review='confirmed' WHERE id IN (6,25)"); } finally { db.close(); }
  await request('/pending مراجعة بعد ٢٥', api, 91, 99);
  await request('/pending مراجعة بعد ٢٥', api, 91);
  await request('/pending مراجعة بعد ٢٥', api, 91);
  assert.equal(inbox.length, 2);
  assert.equal(inbox[1][1], 91);
  assert.match(inbox[1][0], /تأكيد الربط: 43/u);
  assert.deepEqual(ids(1), Array.from({ length: 20 }, (_, i) => i + 26));
  assert.match(inbox[1][0], /\/pending مراجعة بعد 45/u);

  await request('/pending review after 45', api, 92);
  assert.deepEqual(ids(2), [1, 2, 3, 4, 5]);
  assert.match(inbox[2][0], /وقت التحويل غير متاح/u);
  assert.doesNotMatch(inbox[2][0], /\/pending مراجعة بعد/u);
  await request('/pending مراجعة بعد ٣', api, 93);
  assert.deepEqual(ids(3), [4, 5]);
  await request('/pending مراجعة بعد ٥', api, 94);
  assert.match(inbox[4][0], /لا توجد ردود أخرى/u);
  for (const [i, command] of ['/pending review after 99', '/pending مراجعة بعد ٩٠٠٧١٩٩٢٥٤٧٤٠٩٩٢'].entries()) {
    await request(command, api, 95 + i);
    assert.match(inbox[5 + i][0], /ابدأ من جديد/u);
  }
  assert.ok(inbox.every(([text]) => text.length <= 4096 && !text.includes('not for display')));
});

test('/pending مراجعة filters and paginates by trainer, including inactive trainers with replies to review', async t => {
  const { request } = fixture(t, db => {
    db.exec(`INSERT INTO trainers(id,name,alias,active) VALUES
      ('a','أحمد حسن','أحمد',1),('b','أحمد علي','احمد',0),('c','أحمد زيد','أحمد',0),('d','سارة','سارة',1);
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review) VALUES
        (1,'fixture:1','synthetic','2026-01-15T09:00:00Z','a','reply','pending'),
        (2,'fixture:2','synthetic','2026-01-15T09:00:00Z','c','reply','confirmed'),
        (3,'fixture:3','synthetic','2026-01-15T09:00:00Z',NULL,'reply','pending');`);
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review)
      VALUES (?,?,'synthetic','2026-01-15T10:00:00Z','b','reply','pending')`);
    for (let id = 4; id <= 25; id++) insert.run(id, `fixture:${id}`);
  });
  const inbox = [];
  const api = { async send(text) { inbox.push(text); },
    async upload() { assert.fail('review filters must not upload'); },
    async card() { assert.fail('review filters must not deliver cards'); } };
  const ids = index => [...inbox[index].matchAll(/رسالة #(\d+)/gu)].map(match => Number(match[1]));
  await request('/pending مُراجعة #أحمد', api, 101);
  assert.match(inbox[0], /\/pending مراجعة id a/u);
  assert.match(inbox[0], /أحمد علي \(غير نشط\): \/pending مراجعة id b/u);
  assert.doesNotMatch(inbox[0], /أحمد زيد|رسالة #/u);
  await request('/pending review #أحمد_علي', api, 102);
  assert.match(inbox[1], /^الردود بانتظار تأكيد الربط: 22 · أحمد علي · سابق$/mu);
  assert.match(inbox[1], /^• رسالة #4 · أحمد علي · سابق · /mu);
  assert.deepEqual(ids(1), Array.from({ length: 20 }, (_, i) => i + 4));
  assert.match(inbox[1], /\/pending مراجعة بعد 23 id b/u);
  await request('/pending مراجعة بعد ٢٣ #أحمد', api, 103);
  const chooseFormer = inbox[2].match(/أحمد علي \(غير نشط\): (\/pending مراجعة id b)/u)?.[1];
  assert.ok(chooseFormer);
  assert.doesNotMatch(inbox[2], /بعد 23/u);
  await request('/pending مراجعة بعد 23 id b', api, 104);
  assert.deepEqual(ids(3), [24, 25]);
  assert.match(inbox[3], /^الردود بانتظار تأكيد الربط: 22 · أحمد علي · سابق$/mu);
  await request('/pending مراجعة #سارة', api, 105);
  assert.match(inbox[4], /لا توجد ردود بانتظار تأكيد الربط لهذا المدرّب: سارة/u);
  await request('/pending مراجعة بعد 99 id b', api, 106);
  assert.match(inbox[5], /ابدأ من جديد بالأمر \/pending مراجعة id b/u);
  await request('/pending مراجعة', api, 107);
  assert.match(inbox[6], /^• رسالة #1 · أحمد حسن · 2026-/mu);
  assert.match(inbox[6], /^• رسالة #3 · مدرّب غير محدد · 2026-/mu);
  await request(chooseFormer, api, 108);
  assert.deepEqual(ids(7), ids(1));
  assert.ok(inbox.every(text => !text.includes('synthetic') && text.length <= 4096));
});

test('/pending خارج المراجعة finds archived unlinked replies without reopening them', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec(`INSERT INTO trainers(id,name,active) VALUES ('a','أحمد',0),('b','سارة',1);
      INSERT INTO messages(id,message_key,trainer_id,received_at,original_text,type,review) VALUES
        (1,'test:1','a','2026-01-15T07:00:00Z','private body','reply','pending'),
        (2,'test:2','a','2026-01-15T07:00:00Z','private body','reply','confirmed'),
        (3,'test:3','b','2026-01-15T07:00:00Z','private body','reply','excluded');`);
    const insert = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,received_at,original_text,type,review)
      VALUES (?,?,'a','2026-01-15T08:00:00Z','private body','reply','excluded')`);
    for (let id = 4; id <= 25; id++) insert.run(id, `test:${id}`);
  });
  const inbox = [];
  const api = { async send(text, replyTo) { inbox.push([text, replyTo]); },
    async upload() { assert.fail('the archived reply list must not upload'); },
    async card() { assert.fail('listing archived replies must not reopen cards'); } };
  const ids = index => [...inbox[index][0].matchAll(/رسالة #(\d+)/gu)].map(match => Number(match[1]));
  await request('/pending خارج المراجعة', api, 110, 99);
  await request('/pending خارج المراجعة', api, 110, 7, 'group');
  await request('/pending خارج المراجعة #أحمد', api, 110);
  await request('/pending خارج المراجعة #أحمد', api, 110);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0][1], 110);
  assert.match(inbox[0][0], /^الردود خارج المراجعة: 22 · أحمد · سابق$/mu);
  assert.match(inbox[0][0], /^• رسالة #4 · أحمد · سابق · /mu);
  assert.deepEqual(ids(0), Array.from({ length: 20 }, (_, i) => i + 4));
  assert.match(inbox[0][0], /\/pending خارج المراجعة بعد 23 id a/u);
  assert.match(inbox[0][0], /^\/review 4$/mu);
  const copyNext = inbox[0][0].match(/^\/pending خارج المراجعة بعد 23 id a$/mu)?.[0];
  assert.ok(copyNext);
  await request(copyNext, api, 111);
  assert.deepEqual(ids(1), [24, 25]);
  assert.doesNotMatch(inbox[1][0], /لبقية الردود، انسخ الأمر|^\/pending/mu);
  assert.match(inbox[1][0], /^\/review 24$/mu);
  assert.ok(inbox.every(([text]) => !/private body|يحتاج اختيار تكليف/u.test(text) && text.length <= 4096));
  const db = openDb(filename);
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE review='excluded'").get().count, 23);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE pending_view IS NOT NULL").get().count, 0);
  } finally { db.close(); }
});

test('private reply lists distinguish unconfirmed card delivery from unsent cards', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');");
    const row = db.prepare(`INSERT INTO messages(id,message_key,received_at,original_text,type,review,card_id,card_creation_unconfirmed,pending_view,trainer_id,outcome)
      VALUES (?,?,'2026-01-15T09:00:00Z','private reply','reply',?,?,?,'{}',?,?)`);
    for (const [group, review] of ['pending', 'excluded'].entries()) {
      for (const [i, [card, uncertain]] of [[null, 0], [null, 1], [400 + group, 0]].entries()) {
        const id = 3 * group + i + 1;
        row.run(id, `fixture:${id}`, review, card, uncertain, 'a', review === 'pending' ? 'followup' : null);
      }
    }
    row.run(9, 'fixture:9', 'pending', null, 1, 'b', 'followup');
    row.run(10, 'fixture:10', 'pending', null, 1, 'a', 'done');
  });
  const readCards = () => {
    const db = openDb(filename);
    try {
      return db.prepare('SELECT card_id,card_creation_unconfirmed,pending_view,review FROM messages ORDER BY id').all();
    } finally { db.close(); }
  };
  const before = readCards();
  const inbox = [];
  const api = {
    async send(text) { inbox.push(text); },
    async card() { assert.fail('listing replies must not deliver cards'); },
    async upload() { assert.fail('listing replies must not upload'); },
  };
  await request('/pending مراجعة متابعة id a', api, 130);
  await request('/pending خارج المراجعة', api, 131);
  for (const [i, text] of inbox.entries()) {
    const rows = text.split('\n').filter(line => line.startsWith('•'));
    assert.equal(rows.length, 3);
    assert.match(rows[0], /لم تُرسل البطاقة بعد$/u);
    assert.match(rows[1], /لم يتأكّد وصول البطاقة$/u);
    assert.doesNotMatch(rows[2], /لم تُرسل|لم يتأكّد/u);
    assert.match(text, new RegExp('^/review ' + (3 * i + 1) + '$', 'mu'));
    assert.doesNotMatch(text, /private reply|راجع المحادثة قبل استخدام الأمر التالي/u);
  }
  await request('/pending مراجعة متابعة بعد 1 id a', api, 132);
  await request('/pending خارج المراجعة بعد 4', api, 133);
  for (const [i, reply] of [2, 5].entries()) {
    const text = inbox[i + 2];
    assert.ok(text.includes(`قد تكون بطاقة الردّ #${reply} وصلت؛ راجع المحادثة قبل استخدام الأمر التالي.\nلفتح البطاقة، انسخ الأمر كما هو:\n/review ${reply}\n`));
    assert.doesNotMatch(text, /رسالة #(9|10) |private reply/u);
    assert.ok(text.length <= 4096);
  }
  await request('/pending مراجعة متابعة بعد 2 id a', api, 134);
  assert.match(inbox[4], /^\/review 3$/mu);
  assert.doesNotMatch(inbox[4], /راجع المحادثة قبل استخدام الأمر التالي/u);
  assert.equal(inbox.length, 5);
  assert.deepEqual(readCards(), before);
});

test('a full private review page keeps long former-trainer labels inside the name budget', async t => {
  const name = 'مدرّب ' + '👩'.repeat(100);
  const { request } = fixture(t, db => {
    db.prepare("INSERT INTO trainers(id,name,active) VALUES ('a',?,0)").run(name);
    const insert = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,received_at,original_text,type,review,outcome)
      VALUES (?,?,'a','2026-01-15T08:00:00Z','private body','reply','pending','followup')`);
    for (let id = 1; id <= 21; id++) insert.run(id, `fixture:${id}`);
  });
  const inbox = [];
  await request('/pending مراجعة id a', { async send(text) { inbox.push(text); } });
  assert.equal(inbox.length, 1);
  const rows = [...inbox[0].matchAll(/^• رسالة #\d+ · (.+? · سابق) · 2026-/gmu)];
  assert.equal(rows.length, 20);
  assert.ok(rows.every(([, label]) => label.length <= 60 && !/[\uD800-\uDFFF]/u.test(label)));
  assert.match(inbox[0], /\/pending مراجعة بعد 20 id a/u);
  assert.doesNotMatch(inbox[0], /private body/u);
  assert.ok(inbox[0].length <= 4096);
});

test('private review continuation includes every reply when 20 rows would exceed the Telegram limit', async t => {
  const trainer = 'a'.repeat(24), base = Number.MAX_SAFE_INTEGER - 100;
  const expected = Array.from({ length: 41 }, (_, i) => base + 50 + i);
  const { request } = fixture(t, db => {
    db.prepare("INSERT INTO trainers(id,name,active) VALUES (?,?,1)").run(trainer, 'س'.repeat(120));
    const task = db.prepare("INSERT INTO tasks(id,trainer_id,title) VALUES(?,?,'private task')");
    const reply = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,received_at,original_text,type,review,candidate_id,outcome,card_creation_unconfirmed,pending_view)
      VALUES (?,?,?,'invalid','private reply','reply','pending',?,'followup',1,'{}')`);
    for (const [i, id] of expected.entries()) {
      task.run(base + i, trainer);
      reply.run(id, `fixture:${i}`, trainer, base + i);
    }
  });
  const received = [];
  let command = '/pending مراجعة متابعة id ' + trainer;
  for (let i = 0; command && i < 5; i++) {
    const inbox = [];
    await request(command, { async send(text) { inbox.push(text); } }, 120 + i);
    assert.equal(inbox.length, 1);
    const text = inbox[0];
    assert.ok(text.length <= 4096, `page ${i + 1} has ${text.length} UTF-16 units`);
    assert.doesNotMatch(text, /private task|private reply/u);
    const ids = [...text.matchAll(/^• رسالة #(\d+) · /gmu)].map(match => Number(match[1]));
    assert.ok(ids.length > 0 && ids.length <= 20);
    if (!i) assert.match(text, new RegExp('عرض أقدم ' + ids.length + ' ردًّا', 'u'));
    assert.match(text, new RegExp('^/review ' + ids[0] + '$', 'mu'));
    assert.ok(text.includes(`قد تكون بطاقة الردّ #${ids[0]} وصلت؛ راجع المحادثة قبل استخدام الأمر التالي.`));
    received.push(...ids);
    command = text.match(/^لبقية الردود، انسخ الأمر:\n(\/pending [^\n]+)$/mu)?.[1];
    if (!command) assert.doesNotMatch(text, /لبقية الردود، انسخ الأمر|^\/pending/mu);
    if (command) assert.equal(command, `/pending مراجعة متابعة بعد ${ids.at(-1)} id ${trainer}`);
  }
  assert.equal(command, undefined);
  assert.deepEqual(received, expected);
});

test('/pending sorts by actual times and distinguishes invalid dates from missing ones', async t => {
  const { request } = fixture(t, db => db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','أقدم موعد فعلي','2026-01-15T13:00:00+02:00'),
    (2,'a','موعد فات','2026-01-15T09:30:00-02:00'),
    (3,'a','موعد لاحق','2026-01-15T09:15:00-04:00'),
    (4,'a','يحتاج تصحيحًا','2026-02-30T10:00:00Z'),
    (5,'a','يحتاج موعدًا',NULL);
    INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review,task_id) VALUES
      (1,'fixture:1','2026-01-15T10:00:00Z','أقدم طلب خاص','a','request','recorded',1),
      (2,'fixture:2','2026-01-15T10:00:00Z','طلب خاص لمدرّب آخر','b','request','recorded',2);`));
  const inbox = [];
  const api = { async send(text) { inbox.push(text); },
    async card() { assert.fail('listing overdue tasks must not open a card'); },
    async upload() { assert.fail('listing overdue tasks must not export'); } };
  const ids = text => [...text.matchAll(/#(\d+)$/gmu)].map(match => Number(match[1]));
  await request('/pending', api, 1);
  assert.deepEqual(ids(inbox[0]), [1, 2, 3, 4, 5]);
  assert.match(inbox[0], /موعد لاحق[^\n]+15:15 · #3/u);
  assert.match(inbox[0], /يحتاج تصحيحًا[^\n]+موعد غير صالح · #4/u);
  assert.match(inbox[0], /يحتاج موعدًا[^\n]+بلا موعد · #5/u);
  await request('/pending متأخر', api, 2);
  assert.match(inbox[1], /^عدد التكليفات المطابقة: 2$/mu);
  assert.match(inbox[1], /أقدم موعد فعلي[^\n]+\/task 1$/mu);
  assert.match(inbox[1], /موعد فات[^\n]+#2 · رابط الطلب غير صالح$/mu);
  assert.match(inbox[1], /لمراجعة روابط الطلبات: \/pending روابط الطلبات$/u);
  assert.doesNotMatch(inbox[1], /\/task 2|طلب خاص/u);
  await request('/pending بلا موعد', api, 3);
  assert.deepEqual(ids(inbox[2]), [4, 5]);
  assert.doesNotMatch(inbox.join('\n'), /2026-02-30|2026-03-02/u);
});

test('/pending مواعيد غير صالحة privately lists only corrupt saved deadlines without changing them', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias,active) VALUES
      ('a','أحمد الحسين','أحمد',1),('b','أحمد سالم','احمد',0),('c','ليلى','ليلى',1);
    INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reminder_for) VALUES
      (1,'a','يحتاج تصحيحًا','waiting','2026-02-30T10:00:00Z',NULL),
      (2,'a','بلا موعد حقيقي','waiting',NULL,NULL),
      (3,'a','اليوم الكبيس','waiting','2028-02-29T11:00:00Z',NULL),
      (4,'a','تكليف مغلق','done','private closed deadline',NULL),
      (5,'b','تكليف مفتوح سابق','following','private malformed deadline','2026-01-14T11:00:00Z'),
      (6,'a','موعد فارغ قديم','following','',NULL),
      (7,'c','موعد مسجّل','waiting','2026-01-16T11:00:00Z',NULL);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const snapshot = () => {
    const db = openDb(filename);
    try { return [db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare('SELECT * FROM messages').all(),
      db.prepare("SELECT key,value FROM settings WHERE key NOT GLOB 'pending_report:*' ORDER BY key").all()]; }
    finally { db.close(); }
  };
  const before = snapshot(), sent = [], command = '/pending مواعيد غير صالحة';
  const api = { async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('listing invalid dates must not reopen cards'); },
    async upload() { assert.fail('listing invalid dates must not upload'); } };
  const ids = text => [...text.matchAll(/#(\d+) · رابط الطلب غير صالح$/gmu)].map(match => Number(match[1]));
  await request(command, api, 70, 99);
  await request(command, api, 71, 7, 'group');
  assert.deepEqual(sent, []);
  await request(command, api, 72);
  assert.equal(sent[0].replyTo, 72);
  assert.deepEqual(ids(sent[0].text).sort((a, b) => a - b), [1, 5]);
  assert.match(sent[0].text, /التكليفات المفتوحة بمواعيد غير صالحة/u);
  assert.doesNotMatch(sent[0].text, /بلا موعد حقيقي|اليوم الكبيس|تكليف مغلق|موعد فارغ قديم|private|2026-02-30|2026-03-02/u);
  await request(`${command} #أحمد`, api, 73);
  assert.match(sent[1].text, /مواعيد غير صالحة id a/u);
  assert.match(sent[1].text, /مواعيد غير صالحة id b/u);
  await request(`${command} id b`, api, 74);
  assert.deepEqual(ids(sent[2].text), [5]);
  await request(`${command} #ليلى`, api, 75);
  assert.match(sent[3].text, /لا توجد تكليفات مفتوحة بمواعيد غير صالحة/u);
  assert.deepEqual(snapshot(), before);
});

test('/sync rejects year zero in Arabic or ASCII without dropping the month filter', async t => {
  const { request } = fixture(t);
  const sent = [];
  const api = { async send(text) { sent.push(text); }, async upload() { assert.fail('reading status must not upload'); } };
  await request('/sync 0000-01', api, 90);
  await request('/sync ٠٠٠٠-٠١ id a', api, 91);
  await request('/sync ٠٠٠١-٠١', api, 92);
  assert.match(sent[0], /اكتب الشهر بصيغة/u);
  assert.match(sent[1], /اكتب الشهر بصيغة/u);
  assert.doesNotMatch(sent[2], /اكتب الشهر بصيغة/u);
  const { parseSyncRequest } = require('../src/sync-report');
  assert.deepEqual(parseSyncRequest({ message_id: 93, text: '/sync ٠٠٠١-٠١ id a' }), { month: '0001-01', localId: 'a' });
});

test('/sync reports an unreadable OneDrive retry delay only when a configured upload is pending', async () => {
  const { sendSyncReport } = require('../src/sync-report');
  const db = openDb();
  try {
    const now = Date.parse('2026-01-15T12:00:00Z');
    const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
    const read = () => db.prepare("SELECT value FROM settings WHERE key='export_throttle'").get()?.value;
    let message_id = 0;
    const report = async (runtime, oneDriveConfigured) => {
      const sent = [];
      await sendSyncReport(db, [], { chat: { id: 7 }, message_id: ++message_id }, { month: '' },
        async text => sent.push(text), () => now, { runtime, oneDriveConfigured });
      assert.equal(sent.length, 1);
      assert.doesNotMatch(sent[0], /private invalid OneDrive delay|export_throttle|"until"/u);
      return sent[0];
    };
    const warning = /تعذّر قراءة مهلة إعادة الرفع المحفوظة في OneDrive/u;
    save.run('export_throttle', 'private invalid OneDrive delay');
    assert.doesNotMatch(await report('n8n', true), warning);
    save.run('export_pending', '1');
    assert.doesNotMatch(await report('Cloudflare', false), warning);
    const cloudPending = await report('Cloudflare', true);
    assert.match(cloudPending, warning);
    assert.match(cloudPending, /لطلب ملفّي Excel الحاليّين في محادثة Telegram الخاصة: \/export/u);
    const pending = await report('n8n', true);
    assert.match(pending, warning);
    assert.match(pending, /ملفّا الأرشيف والمتابعة بانتظار الرفع/u);
    assert.doesNotMatch(pending, /الرفع مؤجّل حتى|\/export/u);
    assert.equal(read(), 'private invalid OneDrive delay');
    save.run('export_throttle', JSON.stringify({ until: now + 120_000, attempts: 1 }));
    const deferred = await report('n8n', true);
    assert.doesNotMatch(deferred, warning);
    assert.match(deferred, /الرفع مؤجّل حتى نحو 2026-01-15 14:02/u);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { db.close(); }
});

test('Cloudflare sync offers Excel in Telegram after a current OneDrive failure without starting either transfer', async () => {
  const { sendSyncReport } = require('../src/sync-report');
  const db = openDb();
  try {
    const now = Date.parse('2026-01-15T12:00:00Z');
    const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
    const snapshot = () => db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'sync_report:*' ORDER BY key").all();
    let message_id = 300;
    const status = async (runtime = 'Cloudflare', trainers = [], oneDriveConfigured = true) => {
      const replies = [], before = snapshot();
      await sendSyncReport(db, trainers, { chat: { id: 7 }, message_id: ++message_id }, { month: '' },
        async text => replies.push(text), () => now, { runtime, oneDriveConfigured });
      assert.equal(replies.length, 1);
      assert.deepEqual(snapshot(), before);
      return replies[0];
    };
    const shortcut = /لطلب ملفّي Excel الحاليّين في محادثة Telegram الخاصة: \/export \(لا يغيّر حالة رفع OneDrive\)/u;
    save.run('export_pending', '3');
    assert.doesNotMatch(await status(), /\/export/u, 'healthy queued uploads do not need a workaround');
    for (const code of [401, 403, 404]) {
      save.run('export_last_issue', JSON.stringify({ generation: '3', file: 'archive', status: code }));
      const text = await status();
      assert.match(text, new RegExp('HTTP ' + code));
      assert.match(text, shortcut);
    }
    assert.doesNotMatch(await status('n8n'), /\/export/u);
    assert.doesNotMatch(await status('Cloudflare', null), /\/export/u, 'an invalid directory blocks the download');
    save.run('scheduled_telegram_throttle', JSON.stringify({ until: now + 120_000, attempts: 1 }));
    assert.match(await status(), /في محادثة Telegram الخاصة بعد انتهاء مهلة Telegram: \/export/u);
    db.exec("DELETE FROM settings WHERE key='scheduled_telegram_throttle'");
    save.run('export_last_issue', JSON.stringify({ generation: '3', file: 'archive', status: null, unconfirmed: true }));
    assert.match(await status(), shortcut);
    for (const issue of [
      { generation: '2', file: 'archive', status: 403 },
      { generation: '3', file: 'tracking', status: 403 },
    ]) {
      save.run('export_last_issue', JSON.stringify(issue));
      const stale = await status();
      assert.doesNotMatch(stale, /HTTP 403/u, 'the stale HTTP failure is not current');
      assert.match(stale, /وجهة محاولة الرفع السابقة غير محفوظة/u);
      assert.match(stale, shortcut, 'the previous unbound write still prevents safe automatic uploads');
    }
    save.run('export_last_issue', '{synthetic private issue');
    const unreadableIssue = await status();
    assert.match(unreadableIssue, /تعذّر قراءة نتيجة محاولة الرفع المحفوظة/u);
    assert.match(unreadableIssue, shortcut);
    assert.doesNotMatch(unreadableIssue, /synthetic private/u);
    assert.doesNotMatch(await status('n8n'), /\/export/u);
    assert.doesNotMatch(await status('Cloudflare', null), /\/export/u);
    db.exec("DELETE FROM settings WHERE key='export_last_issue'");
    save.run('export_archive_uploaded', '3');
    save.run('export_archive_snapshot', 'synthetic private receipt');
    const unreadableReceipt = await status();
    assert.match(unreadableReceipt, /تأكيد رفع الأرشيف المحفوظ غير صالح/u);
    assert.match(unreadableReceipt, shortcut);
    assert.doesNotMatch(unreadableReceipt, /synthetic private|تأكّد رفع الأرشيف/u);
    save.run('scheduled_telegram_throttle', JSON.stringify({ until: now + 120_000, attempts: 1 }));
    assert.match(await status(), /في محادثة Telegram الخاصة بعد انتهاء مهلة Telegram: \/export/u);
    save.run('export_last_issue', '{synthetic private disabled issue');
    const disabled = await status('Cloudflare', [], false);
    assert.match(disabled, /الرفع إلى OneDrive غير مفعّل في نسخة Cloudflare/u);
    assert.match(disabled, /تأكيد رفع الأرشيف المحفوظ غير صالح/u);
    assert.match(disabled, /تعذّر قراءة نتيجة محاولة الرفع المحفوظة[^\n]+قبل تفعيل الرفع/u);
    assert.equal(disabled.match(/\/export\b/gu)?.length, 1);
    assert.doesNotMatch(disabled, /synthetic private|تأكّد رفع الأرشيف|بعد الفحص التالي/u);
    assert.doesNotMatch(await status('Cloudflare', null, false), /\/export/u);
    save.run('export_last_issue', JSON.stringify({ generation: '2', file: 'archive', status: 403 }));
    assert.doesNotMatch(await status('Cloudflare', [], false), /HTTP 403|تعذّر قراءة نتيجة محاولة الرفع/u);
    save.run('export_last_issue', '{synthetic private disabled issue');
    db.exec("DELETE FROM settings WHERE key='export_pending'");
    assert.doesNotMatch(await status('Cloudflare', [], false), /تأكيد رفع الأرشيف المحفوظ غير صالح|تعذّر قراءة نتيجة محاولة الرفع/u);
    assert.doesNotMatch(await status(), /\/export/u, 'orphaned receipts are not a pending upload');
  } finally { db.close(); }
});

test('/sync distinguishes a damaged Telegram retry delay from an active or absent pause', async () => {
  const { sendSyncReport } = require('../src/sync-report');
  const db = openDb();
  try {
    const now = Date.parse('2026-01-15T12:00:00Z');
    const key = 'scheduled_telegram_throttle';
    const insert = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
    const read = () => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    let message_id = 0;
    const expected = /تعذّر قراءة مهلة إعادة الإرسال المحفوظة في Telegram/u;
    for (const runtime of ['n8n', 'Cloudflare']) {
      for (const [value, kind] of [[null, 'absent'], ['', 'unreadable'], ['private invalid pause', 'unreadable'],
        [JSON.stringify({ until: now + 120_000, attempts: 1 }), 'active'],
        [JSON.stringify({ until: now - 1, attempts: 1 }), 'expired']]) {
        if (value === null) db.prepare('DELETE FROM settings WHERE key=?').run(key);
        else insert.run(key, value);
        const reports = [];
        await sendSyncReport(db, [], { chat: { id: 7 }, message_id: ++message_id }, { month: '' },
          async text => reports.push(text), () => now, { runtime, oneDriveConfigured: false });
        assert.equal(reports.length, 1);
        if (kind === 'unreadable') assert.match(reports[0], expected);
        else assert.doesNotMatch(reports[0], expected);
        if (kind === 'active') assert.match(reports[0], /الإرسال التلقائي مؤجّل حتى نحو 2026-01-15 14:02/u);
        else assert.doesNotMatch(reports[0], /الإرسال التلقائي مؤجّل حتى/u);
        assert.doesNotMatch(reports[0], /private invalid pause|scheduled_telegram_throttle|"until"/u);
        assert.equal(read(), value ?? undefined);
      }
    }
  } finally { db.close(); }
});

test('/sync shows the overall invalid deadline count in either runtime without exposing the records', async () => {
  const { sendSyncReport } = require('../src/sync-report');
  const db = openDb();
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
      INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES
        (1,'a','private task one','waiting','2026-02-30T10:00:00Z'),
        (2,'b','private task two','following','private bad date'),
        (3,'a','private task three','waiting',NULL),
        (4,'b','private task four','waiting',''),
        (5,'b','private task five','waiting','2028-02-29T12:00:00Z'),
        (6,'b','private task six','done','private corrupt closed date'),
        (7,'a','private date only','waiting','2026-01-04'),
        (8,'a','private no offset','waiting','2026-01-04T14:00:00');`);
    const read = () => db.prepare('SELECT * FROM tasks ORDER BY id').all();
    const before = read();
    let message_id = 0;
    const report = async (runtime, scope) => {
      const sent = [];
      await sendSyncReport(db, [], { chat: { id: 7 }, message_id: ++message_id }, scope,
        async text => sent.push(text), () => Date.parse('2026-01-15T12:00:00Z'), { runtime, oneDriveConfigured: false });
      assert.equal(sent.length, 1);
      return sent[0];
    };
    for (const runtime of ['n8n', 'Cloudflare']) {
      for (const scope of [{ month: '' }, { month: '2026-01', localId: 'a' }]) {
        const text = await report(runtime, scope);
        assert.match(text, /مواعيد محفوظة غير صالحة لكلّ المدرّبين: 4 · \/pending مواعيد غير صالحة/u);
        assert.match(text, /لا تُرسل تذكيرات لهذه المواعيد.*حدّد موعدًا كاملًا بتوقيت القدس/u);
        assert.doesNotMatch(text, /private|2026-02-30|2026-01-04|مسودّات موعد غير قابلة للقراءة/u);
      }
    }
    assert.deepEqual(read(), before);
    db.exec('UPDATE tasks SET due_at=NULL WHERE id IN (1,2,7,8)');
    for (const runtime of ['n8n', 'Cloudflare']) {
      assert.doesNotMatch(await report(runtime, { month: '' }), /مواعيد محفوظة غير صالحة|\/pending مواعيد غير صالحة/u);
    }
  } finally { db.close(); }
});

test('/pending resumes the failed page as a reply without changing the daily summary', async t => {
  const { request, options } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد')");
    const insert = db.prepare("INSERT INTO tasks(id,trainer_id,title,status) VALUES (?,'a',?,'waiting')");
    for (const id of [1, 2]) insert.run(id, `تكليف ${id} ` + '📌'.repeat(2200));
  });
  const inbox = [];
  const linkedTo = [];
  let fail = true;
  const api = { async send(text, replyTo) {
    linkedTo.push(replyTo);
    if (fail && text.includes('(متابعة)')) throw Error('synthetic page failure');
    inbox.push(text);
  } };
  await assert.rejects(request('/pending', api), /synthetic page failure/u);
  fail = false;
  await request('/pending', api);
  await request('/pending', api);
  assert.equal(inbox.length, 2);
  assert.ok(inbox.every(page => page.length <= 4096));
  await run({ ...options, trainers: [{ id: 'a', name: 'أحمد' }], now: new Date('2026-01-15T15:01:00Z'), api });
  assert.equal(inbox.length, 4);
  assert.match(inbox[2], /^ملخص التكليفات المفتوحة/u);
  assert.deepEqual(linkedTo, [8, 8, 8, undefined, undefined]);
});

for (const status of [502, 408]) test(`/pending does not replay a monthly page after HTTP ${status}, but a new message shows current tasks`, async t => {
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد')");
    const insert = db.prepare(`INSERT INTO tasks(id,trainer_id,title,status,due_at)
      VALUES (?,'a',?,'waiting','2027-01-12T11:00:00Z')`);
    for (const id of [1, 2, 3]) insert.run(id, `تكليف تجريبي ${id} ` + '📌'.repeat(2200));
  });
  const read = () => {
    const saved = openDb(filename);
    try {
      return JSON.parse(saved.prepare("SELECT value FROM settings WHERE key='pending_report:7:40'").get().value);
    } finally { saved.close(); }
  };
  const attempts = [];
  let stateDuringSend;
  const api = telegramApi({ helpers: { async httpRequest({ url, body }) {
    assert.match(url, /\/sendMessage$/u);
    assert.ok(body.text.length <= 4096);
    attempts.push({ text: body.text, replyTo: body.reply_parameters?.message_id });
    if (attempts.length === 2) return { statusCode: 429, body: { ok: false } };
    if (attempts.length === 3) {
      stateDuringSend = read();
      return { statusCode: status, body: null };
    }
    return { statusCode: 200, body: { ok: true, result: { message_id: 100 + attempts.length, chat: { id: 7 } } } };
  } } }, { accessToken: 'fixture' }, '7');

  await assert.rejects(request('/pending ٢٠٢٧-٠١', api, 40), /HTTP 429/u);
  assert.equal(read().confirmedPrefix, 1, 'a clear rejection retains the accepted-page count');
  assert.equal(read().next, 0, 'retry starts at the first remaining page');
  assert.deepEqual(read().pages.slice(0, 1), [attempts[1].text]);
  await assert.rejects(request('/pending ٢٠٢٧-٠١', api, 40), new RegExp(`HTTP ${status}`, 'u'));
  assert.equal(attempts[1].text, attempts[2].text, 'a clear rejection only resends the failed page');
  await request('/pending ٢٠٢٧-٠١', api, 40);
  assert.deepEqual(attempts.map(sent => sent.replyTo), [40, 40, 40], 'no replay or skip ahead without a receipt');
  assert.deepEqual(stateDuringSend, { unconfirmed: true, confirmed: 1, total: 3 });
  assert.deepEqual(read(), stateDuringSend);

  const updated = openDb(filename);
  try {
    updated.exec("UPDATE tasks SET status='done' WHERE id IN (1,2); UPDATE tasks SET title='عنوان التكليف الحالي' WHERE id=3;");
  } finally { updated.close(); }
  await request('/pending ٢٠٢٧-٠١', api, 41);
  await request('/pending ٢٠٢٧-٠١', api, 41);
  assert.equal(attempts.length, 4);
  assert.equal(attempts[3].replyTo, 41);
  assert.match(attempts[3].text, /عنوان التكليف الحالي/u);
  assert.doesNotMatch(attempts[3].text, /تكليف تجريبي/u);
});

test('/pending retires a relative snapshot at Jerusalem midnight but lets an explicit month resume', async t => {
  const { options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد')");
    const insert = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,\'a\',?,?)');
    for (const id of [1, 2, 3]) insert.run(id, `تكليف قبل منتصف الليل ${id} ` + '📌'.repeat(2200), '2026-12-31T11:00:00Z');
    insert.run(4, 'تكليف يوم جديد', '2027-01-01T11:00:00Z');
  });
  let wall = Date.parse('2026-12-31T21:58:00Z');
  const attempts = [];
  let rejectContinuation = true;
  const api = {
    async send(text, id) {
      attempts.push({ text, id });
      if (rejectContinuation && text.includes('(متابعة)')) throw new ProviderRequestError('Telegram sendMessage', 429);
    },
    async upload() { assert.fail('pending reports must not upload'); },
  };
  const request = (text, message_id) => run({ ...options, now: undefined, clock: () => wall, api, update: {
    message: { text, message_id, from: { id: 7 }, chat: { id: 7, type: 'private' } },
  } });
  const saved = id => {
    const db = openDb(filename);
    try { return JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get('pending_report:7:' + id).value); }
    finally { db.close(); }
  };
  await assert.rejects(request('/pending اليوم', 40), /HTTP 429/u);
  await assert.rejects(request('/pending 2026-12', 50), /HTTP 429/u);
  assert.match(attempts[0].text, /^الصفحة 1 من 3\nعدد التكليفات المطابقة: 3$/mu);
  assert.match(attempts[1].text, /^الصفحة 2 من 3$/mu);
  assert.match(attempts[2].text, /^الصفحة 1 من 3\nعدد التكليفات المطابقة: 3$/mu);
  assert.match(attempts[3].text, /^الصفحة 2 من 3$/mu);
  assert.equal(saved(40).renderedOn, '2026-12-31');
  assert.equal(saved(50).renderedOn, undefined);
  wall = Date.parse('2026-12-31T21:59:00Z');
  await assert.rejects(request('/pending اليوم', 40), /HTTP 429/u);
  assert.equal(attempts[4].text, attempts[1].text, 'a same-day retry resumes just the rejected page');

  rejectContinuation = false;
  wall = Date.parse('2026-12-31T22:03:00Z');
  await request('/pending اليوم', 40);
  await request('/pending اليوم', 40);
  assert.equal(attempts.length, 6);
  assert.equal(attempts[5].id, 40);
  assert.match(attempts[5].text, /أرسل الأمر من جديد/u);
  assert.doesNotMatch(attempts[5].text, /تكليف قبل منتصف الليل|تكليف يوم جديد/u);
  assert.deepEqual(saved(40), {});
  await request('/pending اليوم', 41);
  assert.match(attempts[6].text, /2027-01-01[\s\S]+تكليف يوم جديد/u);
  assert.match(attempts[6].text, /^عدد التكليفات المطابقة: 1$/mu);
  await request('/pending 2026-12', 50);
  assert.deepEqual(attempts.slice(7).map(page => page.id), [50, 50]);
  assert.equal(attempts[7].text, attempts[3].text, 'the explicit month kept its original snapshot');
  assert.doesNotMatch(attempts[7].text, /تكليف يوم جديد/u);
});

test('/pending stops an in-progress relative report between pages when the real clock crosses midnight', async t => {
  const { options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد')");
    const insert = db.prepare(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a',?,'2027-01-01T11:00:00Z')`);
    for (const id of [1, 2]) insert.run(id, `تكليف ${id} ` + '📌'.repeat(2200));
    const setting = db.prepare("INSERT INTO settings(key,value) VALUES (?,?)");
    setting.run('pending_report:7:51', JSON.stringify({ pages: ['Synthetic legacy page'], next: 0 }));
    setting.run('pending_report:7:52', JSON.stringify({ unconfirmed: true, confirmed: 1, total: 2 }));
  });
  let wall = Date.parse('2026-12-31T21:59:59.900Z');
  const sent = [];
  const request = (text, message_id) => run({ ...options, now: undefined, clock: () => wall, api: {
    async send(text) { sent.push(text); if (sent.length === 1) wall += 200; },
  }, update: { message: { text, message_id, from: { id: 7 }, chat: { id: 7, type: 'private' } } } });
  await request('/pending بكرا', 50);
  await request('/pending بكرا', 50);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /تكليف 1 /u);
  assert.match(sent[1], /أرسل الأمر من جديد/u);
  await request('/pending ٧ أيام', 51);
  await request('/pending ٧ أيام', 51);
  assert.match(sent[2], /أرسل الأمر من جديد/u);
  assert.doesNotMatch(sent.join('\n'), /Synthetic legacy page|تكليف 2 /u);
  await request('/pending ٧ أيام', 52);
  assert.equal(sent.length, 3, 'an earlier uncertain delivery stays quiet');
  const db = openDb(filename);
  try {
    for (const id of [50, 51]) assert.equal(db.prepare('SELECT value FROM settings WHERE key=?')
      .get('pending_report:7:' + id).value, '{}');
  } finally { db.close(); }
});

test('/pending asks for a fresh command when saved pages are unreadable', async t => {
  const invalid = ['{"secret":"synthetic', 'null', '[]', '{"unexpected":true}',
    '{"unconfirmed":true,"confirmed":2,"total":2}',
    '{"unconfirmed":true,"confirmed":0,"total":2,"pages":["synthetic"]}',
    '{"pages":["synthetic"],"next":1}', '{"pages":["synthetic",5],"next":0}',
    '{"pages":[""],"next":0}', JSON.stringify({ pages: ['x'.repeat(4097)], next: 0 })];
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد'); INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES (1,'a','متابعة التقرير','waiting','2026-01-15T11:00:00Z')");
    const insert = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    invalid.forEach((state, i) => insert.run(`pending_report:7:${i + 1}`, state));
    insert.run('daily_summary', '{"date":"2026-01-15"}');
    insert.run('pending_report:7:20', '{}');
  });
  const inbox = [];
  const api = { async send(text, replyTo) { inbox.push([text, replyTo]); } };
  await assert.rejects(request('/pending متأخر #أحمد', {
    async send() { throw Error('synthetic recovery notice rejection'); },
  }, 1), /synthetic recovery notice rejection/u);
  for (const [i] of invalid.entries()) {
    await request('/pending متأخر #أحمد', api, i + 1);
    await request('/pending متأخر #أحمد', api, i + 1);
  }
  await request('/pending متأخر #أحمد', api, 20);
  assert.deepEqual(inbox.map(([, id]) => id), invalid.map((_, i) => i + 1));
  assert.ok(inbox.every(([notice]) => /أرسل الأمر نفسه كرسالة جديدة/u.test(notice)));
  assert.doesNotMatch(inbox.flat().join(' '), /synthetic|متابعة التقرير/u);
  await request('/pending متأخر #أحمد', api, 21);
  assert.match(inbox.at(-1)[0], /متابعة التقرير[^\n]+#1/u);
  const db = openDb(filename);
  try {
    const read = db.prepare('SELECT value FROM settings WHERE key=?');
    assert.equal(read.get('pending_report:7:1').value, '{}');
    assert.equal(read.get('daily_summary').value, '{"date":"2026-01-15"}');
  } finally { db.close(); }
});

for (const timestamp of ['2026-01-15T22:15:00.000Z', '2026-07-15T21:15:00.000Z']) {
  test(`/pending اليوم follows the Jerusalem day near midnight (${timestamp.slice(0, 7)})`, async t => {
    const now = new Date(timestamp);
    const deadline = minutes => new Date(now.getTime() + minutes * 60000).toISOString();
    const { options } = fixture(t, db => {
      db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة')");
      const insert = db.prepare('INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES(?,?,?,?,?)');
      insert.run(1, 'a', 'أمس', 'waiting', deadline(-16));
      insert.run(2, 'a', 'منتصف الليل', 'waiting', deadline(-15));
      insert.run(3, 'a', 'نهاية اليوم', 'following', deadline(23 * 60 + 44));
      insert.run(4, 'a', 'غدًا', 'waiting', deadline(23 * 60 + 45));
      insert.run(5, 'a', 'تم إغلاقه', 'done', deadline(3));
      insert.run(6, 'a', 'موعده مجهول', 'waiting', null);
      insert.run(7, 'b', 'مطلوب من سارة', 'waiting', deadline(3));
    });
    const messages = [];
    const request = (message_id, text) => run({ ...options, now, update: { message: {
      message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text,
    } }, api: { async send(text) { messages.push(text); } } });
    await request(1, '/pending اليَوم #أحمد');
    assert.match(messages[0], /^عدد التكليفات المطابقة: 2$/mu);
    assert.match(messages[0], /بتوقيت القدس\) · 2026-(?:01|07)-16/u);
    assert.match(messages[0], /منتصف الليل[^\n]+00:00 \(متأخر\) · #2/u);
    assert.match(messages[0], /نهاية اليوم[^\n]+23:59 · #3/u);
    assert.doesNotMatch(messages[0], /#1|#4|#5|#6|#7/u);
    await request(2, '/pending today');
    assert.match(messages[1], /^عدد التكليفات المطابقة: 3$/mu);
    assert.match(messages[1], /مطلوب من سارة[^\n]+#7/u);
    assert.doesNotMatch(messages[1], /#1|#4|#5|#6/u);
  });
}

for (const [timestamp, begins, day] of [
  ['2026-10-24T21:10:00Z', '2026-10-25T22:00:00Z', '2026-10-26'],
  ['2026-12-31T21:50:00Z', '2026-12-31T22:00:00Z', '2027-01-01'],
]) {
  test(`/pending بكرا uses the next local calendar day (${day})`, async t => {
    const boundary = Date.parse(begins);
    const expiry = seconds => new Date(boundary + seconds * 1000).toISOString();
    const { options } = fixture(t, db => {
      db.exec(`INSERT INTO trainers(id,name,alias) VALUES
        ('a','أحمد حسن','أحمد'),('b','أحمد علي','احمد');
        INSERT INTO settings(key,value) VALUES('export_pending','1');`);
      const insert = db.prepare('INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES(?,?,?,?,?)');
      insert.run(1, 'a', 'آخر اليوم الحالي', 'waiting', expiry(-1));
      insert.run(2, 'a', 'بداية بكرا', 'waiting', expiry(0));
      insert.run(3, 'a', 'نهاية بكرا', 'following', expiry(24 * 60 * 60 - 1));
      insert.run(4, 'a', 'أول بعد بكرا', 'waiting', expiry(24 * 60 * 60));
      insert.run(5, 'a', 'مكتمل', 'done', expiry(1));
      insert.run(6, 'a', 'بلا موعد', 'waiting', null);
      insert.run(7, 'b', 'تكليف للثاني', 'waiting', expiry(2));
    });
    const messages = [];
    const request = (message_id, text) => run({
      ...options, now: new Date(timestamp),
      update: { message: { message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text } },
      api: {
        async send(text, replyTo) { messages.push({ text, replyTo }); },
        async upload() { assert.fail('read-only report must not upload'); },
      },
    });
    await request(1, '/pending بُكرا #أحمد');
    assert.match(messages[0].text, /\/pending بكرا id a/u);
    assert.match(messages[0].text, /\/pending بكرا id b/u);
    await request(2, '/pending غدًا id a');
    assert.ok(messages[1].text.startsWith(`تكليفات بكرا (بتوقيت القدس) · ${day}`));
    assert.match(messages[1].text, /^عدد التكليفات المطابقة: 2$/mu);
    assert.match(messages[1].text, /بداية بكرا[^\n]+00:00 · #2/u);
    assert.match(messages[1].text, /نهاية بكرا[^\n]+23:59 · #3/u);
    assert.doesNotMatch(messages[1].text, /#1|#4|#5|#6|#7/u);
    await request(3, '/pending tomorrow');
    assert.match(messages[2].text, /تكليف للثاني[^\n]+#7/u);
    assert.deepEqual(messages.map(message => message.replyTo), [1, 2, 3]);
  });
}

for (const sample of [
  { now: '2026-10-24T21:10:00Z', start: '2026-10-25T00:00:00+03:00', end: '2026-10-31T23:59:59+02:00' },
  { now: '2026-12-31T21:50:00Z', start: '2026-12-31T00:00:00+02:00', end: '2027-01-06T23:59:59+02:00' },
]) {
  test(`/pending ٧ أيام shows seven local calendar days from ${sample.start.slice(0, 10)}`, async t => {
    const { options } = fixture(t, db => {
      db.exec(`INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد حسن','أحمد'),('b','أحمد علي','احمد');
        INSERT INTO settings(key,value) VALUES('export_pending','1');`);
      const insert = db.prepare('INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES(?,?,?,?,?)');
      insert.run(1, 'a', 'قبل الفترة', 'waiting', new Date(Date.parse(sample.start) - 1000).toISOString());
      insert.run(2, 'a', 'أول دقيقة', 'waiting', sample.start);
      insert.run(3, 'a', 'آخر دقيقة', 'following', sample.end);
      insert.run(4, 'a', 'بعد الفترة', 'waiting', new Date(Date.parse(sample.end) + 1000).toISOString());
      insert.run(5, 'a', 'مكتمل', 'done', sample.end);
      insert.run(6, 'a', 'بلا موعد', 'waiting', null);
      insert.run(7, 'b', 'تكليف للثاني', 'waiting', sample.end);
    });
    const messages = [];
    const request = (message_id, text) => run({
      ...options, now: new Date(sample.now),
      update: { message: { message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text } },
      api: {
        async send(text, replyTo) { messages.push({ text, replyTo }); },
        async upload() { assert.fail('read-only report must not upload'); },
      },
    });
    await request(1, '/pending ٧ أيّام #أحمد');
    assert.match(messages[0].text, /\/pending ٧ أيام id a/u);
    assert.match(messages[0].text, /\/pending ٧ أيام id b/u);
    await request(2, '/pending 7 days id a');
    assert.match(messages[1].text, /^عدد التكليفات المطابقة: 2$/mu);
    assert.ok(messages[1].text.includes(`${sample.start.slice(0, 10)} إلى ${sample.end.slice(0, 10)}`));
    assert.match(messages[1].text, /أول دقيقة[^\n]+00:00 \(متأخر\) · #2/u);
    assert.match(messages[1].text, /آخر دقيقة[^\n]+23:59 · #3/u);
    assert.doesNotMatch(messages[1].text, /#1|#4|#5|#6|#7/u);
    await request(3, '/pending ۷ أيام');
    assert.match(messages[2].text, /^عدد التكليفات المطابقة: 3$/mu);
    assert.match(messages[2].text, /تكليف للثاني[^\n]+#7/u);
    assert.deepEqual(messages.map(x => x.replyTo), [1, 2, 3]);
  });
}

test('/pending accepts an exact Jerusalem date and preserves it when choosing a trainer', async t => {
  const { request } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد حسن','أحمد'),('b','أحمد علي','احمد');
    INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES
      (1,'a','آخر يوم سابق','waiting','2028-02-28T21:59:59Z'),
      (2,'a','بداية اليوم المطلوب','waiting','2028-02-28T22:00:00Z'),
      (3,'a','نهاية اليوم المطلوب','following','2028-02-29T23:59:59+02:00'),
      (4,'a','أول يوم تالٍ','waiting','2028-02-29T22:00:00Z'),
      (5,'a','تكليف مكتمل','done','2028-02-29T10:00:00Z'),
      (6,'b','تكليف المدرب الثاني','waiting','2028-02-29T10:00:00Z');
    INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review,task_id) VALUES
      (2,'fixture:date:2','2028-02-28T11:00:00Z','نص طلب خاص','a','request','recorded',2),
      (3,'fixture:date:3','2028-02-28T11:00:00Z','طلب خاص لمدرّب آخر','b','request','recorded',3);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const messages = [];
  const api = {
    async send(text, replyTo) { messages.push({ text, replyTo }); },
    async card() { assert.fail('viewing the date report must not open a card'); },
    async upload() { assert.fail('this report must not upload'); },
  };
  await request('/pending ٢٠٢٨-٠٢-٢٩ #أحمد', api, 1);
  assert.match(messages[0].text, /\/pending 2028-02-29 id a/u);
  assert.match(messages[0].text, /\/pending 2028-02-29 id b/u);
  await request('/pending 2028-02-29 id a', api, 2);
  assert.match(messages[1].text, /بتوقيت القدس\) · 2028-02-29/u);
  assert.match(messages[1].text, /^عدد التكليفات المطابقة: 2$/mu);
  assert.match(messages[1].text, /بداية اليوم المطلوب[^\n]+00:00 · \/task 2$/mu);
  assert.match(messages[1].text, /نهاية اليوم المطلوب[^\n]+23:59 · #3 · رابط الطلب غير صالح$/mu);
  assert.doesNotMatch(messages[1].text, /#1|#4|#5|#6/u);
  assert.match(messages[1].text, /\/pending روابط الطلبات id a$/u);
  assert.doesNotMatch(messages[1].text, /\/task 3|طلب خاص/u);
  await request('/pending ۲۰۲۸-۰۲-۲۹', api, 3);
  assert.match(messages[2].text, /تكليف المدرب الثاني[^\n]+#6/u);
  assert.match(messages[2].text, /^عدد التكليفات المطابقة: 3$/mu);
  await request('/pending ٢٠٢٦-٠٢-٢٩ #أحمد', api, 4);
  assert.match(messages[3].text, /التاريخ غير صالح/u);
  assert.doesNotMatch(messages[3].text, /تكليف المدرب الثاني|#\d/u);
  await request('/pending 2028-03-02 id a', api, 5);
  assert.match(messages[4].text, /2028-03-02[^\n]*\nلا توجد تكليفات تستحق في هذا التاريخ/u);
  await request('/pending ٠٠٠٠-٠١-٠١ #أحمد', api, 6);
  assert.match(messages[5].text, /التاريخ غير صالح/u);
  assert.doesNotMatch(messages[5].text, /المعرّف المحلي|#\d/u);
  assert.deepEqual(messages.map(x => x.replyTo), [1, 2, 3, 4, 5, 6]);
});

test('/pending shows one Jerusalem calendar month and keeps the month when choosing a trainer', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد حسن','أحمد'),('b','أحمد علي','احمد');
    INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES
      (1,'a','قبل أول فبراير','waiting','2028-01-31T21:59:59Z'),
      (2,'a','أول دقيقة في فبراير','waiting','2028-01-31T22:00:00Z'),
      (3,'a','آخر دقيقة في فبراير','following','2028-02-29T23:59:59+02:00'),
      (4,'a','أول مارس','waiting','2028-02-29T22:00:00Z'),
      (5,'a','تكليف مكتمل في فبراير','done','2028-02-16T10:00:00Z'),
      (6,'b','تكليف المدرّب الثاني','waiting','2028-02-16T10:00:00Z'),
      (7,'a','تكليف من دون موعد','waiting',NULL),
      (8,'a','آخر دقيقة السنة','waiting','2027-12-31T21:59:59Z'),
      (9,'a','أول دقيقة السنة التالية','waiting','2027-12-31T22:00:00Z');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const reports = [];
  const api = {
    async send(text, replyTo) { reports.push({ text, replyTo }); },
    async card() { assert.fail('the month report must not change a card'); },
    async upload() { assert.fail('the month report must not upload'); },
  };
  await request('/pending ٢٠٢٨-٠٢ #أحمد', api, 90, 7, 'group');
  assert.deepEqual(reports, [], 'monthly task lists stay in the private coordinator chat');
  await request('/pending ٢٠٢٨-٠٢ #أحمد', api, 1);
  assert.match(reports[0].text, /\/pending 2028-02 id a/u);
  assert.match(reports[0].text, /\/pending 2028-02 id b/u);
  await request('/pending 2028-02 id a', api, 2);
  assert.match(reports[1].text, /بتوقيت القدس\) · 2028-02-01 إلى 2028-02-29/u);
  assert.match(reports[1].text, /^عدد التكليفات المطابقة: 2$/mu);
  assert.match(reports[1].text, /أول دقيقة في فبراير[^\n]+00:00 · #2/u);
  assert.match(reports[1].text, /آخر دقيقة في فبراير[^\n]+23:59 · #3/u);
  assert.doesNotMatch(reports[1].text, /#(?:1|4|5|6|7|8|9)\b/u);
  await request('/pending ۲۰۲۸-۰۲', api, 3);
  assert.match(reports[2].text, /تكليف المدرّب الثاني[^\n]+#6/u);
  assert.match(reports[2].text, /^عدد التكليفات المطابقة: 3$/mu);
  await request('/pending ٢٠٢٨-١٣ #أحمد', api, 4);
  assert.match(reports[3].text, /الشهر غير صالح/u);
  assert.doesNotMatch(reports[3].text, /#\d/u);
  await request('/pending 2027-12 id a', api, 5);
  assert.match(reports[4].text, /آخر دقيقة السنة[^\n]+23:59 · #8/u);
  assert.doesNotMatch(reports[4].text, /#9/u);
  await request('/pending 2028-04 id a', api, 6);
  assert.match(reports[5].text, /لا توجد تكليفات تستحق في هذا الشهر/u);
  assert.deepEqual(reports.map(report => report.replyTo), [1, 2, 3, 4, 5, 6]);
  const saved = openDb(filename);
  try {
    assert.equal(saved.prepare('SELECT count(*) AS total FROM tasks').get().total, 9);
    assert.equal(saved.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { saved.close(); }
});

test('the Arabic quick-reference calendar commands open the intended private lists', async t => {
  const { request, options } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة');
    INSERT INTO tasks(id,trainer_id,title,status,due_at) VALUES
      (42,'a','تكليف اليوم','waiting','2027-02-03T13:00:00Z'),
      (43,'a','تكليف غد','waiting','2027-02-04T12:00:00Z'),
      (44,'a','تكليف آخر الشهر','waiting','2027-02-26T12:00:00Z'),
      (45,'b','تكليف خارج الفلتر','waiting','2027-02-03T13:00:00Z');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES
      (42,'fixture:42','طلب تجريبي خاص','2027-02-03T10:00:00Z','a','request','recorded',42);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  options.now = new Date('2027-02-03T12:00:00Z');
  options.clock = () => options.now.getTime();
  const doc = readFileSync(join(__dirname, '../docs/deadlines-quick-ar.md'), 'utf8');
  const calendar = doc.split('## التخطيط حسب التاريخ\n')[1].split('\n## ')[0];
  const commands = [...calendar.matchAll(/^\|[^\n]+\| `(\/pending [^`]+)` \|$/gmu)].map(match => match[1]);
  const expected = [[42], [43], [42, 43], [42], [42, 43, 44]];
  assert.equal(commands.length, expected.length);
  const reports = [];
  const api = {
    async send(text) { reports.push(text); },
    async upload() { assert.fail('calendar help examples must not start an export'); },
    async card() { assert.fail('viewing a list must not open a card'); },
    get sheets() { assert.fail('calendar help examples must not open Google Sheets'); },
  };
  for (const [i, command] of commands.entries()) {
    await request(command, api, 9100 + i);
    assert.equal(reports.length, i + 1);
    const ids = [...reports[i].matchAll(/ · (?:\/task (\d+)|#(\d+) · رابط الطلب غير صالح)$/gmu)]
      .map(match => Number(match[1] ?? match[2]));
    assert.deepEqual(ids, expected[i], command);
    assert.ok(reports[i].split('\n').includes('عدد التكليفات المطابقة: ' + ids.length));
    assert.doesNotMatch(reports[i], /طلب تجريبي خاص|تكليف خارج الفلتر/u);
  }
});

test('/task only opens the requested card, leaving other card and export retries queued', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id,pending_view) VALUES
      (1,'fixture:1','إرسال الحضور','2026-01-15T10:00:00.000Z','a','request','recorded',1,101,NULL),
      (2,'fixture:2','إرسال التقرير','2026-01-15T10:00:00.000Z','a','request','recorded',2,102,'{}');
    INSERT INTO tasks(id,trainer_id,title) VALUES (1,'a','إرسال الحضور'),(2,'a','إرسال التقرير');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const opened = [];
  const replies = [];
  const api = {
    async card(id) { opened.push(id); return id; },
    async send(text, replyTo) { replies.push([text, replyTo]); },
    async upload() { assert.fail('lookup must not upload'); },
    sheets: {
      async read() { assert.fail('lookup must not read a workbook'); },
      async write() { assert.fail('lookup must not write a workbook'); },
    },
  };
  for (const [index, text] of ['/task\n١', '/kpicard\u0085١', '/review\u2028١'].entries()) {
    await request(text, api, 10 + index);
    assert.match(replies.at(-1)[0], /في سطر واحد/u);
  }
  assert.deepEqual(opened, [], 'malformed card requests must not open or edit a card');
  await request('/task\t\u00a0#۱', api, 13);
  assert.deepEqual(opened, [101]);
  assert.deepEqual(replies.at(-1), ['بطاقة التكليف #1', 101]);
  const db = openDb(filename);
  try {
    assert.equal(db.prepare('SELECT pending_view FROM messages WHERE id=2').get().pending_view, '{}');
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { db.close(); }
});

test('/review opens one pending reply card without confirming it or publishing other work', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES (10,'a','الحضور','waiting');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id,card_id,pending_view,draft) VALUES
      (22,'fixture:22','رد تجريبي','2026-01-15T10:00:00Z','a','reply','pending',NULL,10,101,NULL,NULL),
      (23,'fixture:23','رد بلا بطاقة','2026-01-15T10:00:00Z','a','reply','pending',NULL,NULL,NULL,NULL,NULL),
      (24,'fixture:24','رد مع مسودة','2026-01-15T10:00:00Z','a','reply','pending',NULL,10,104,'{}','{}'),
      (25,'fixture:25','رد مربوط','2026-01-15T10:00:00Z','a','reply','confirmed',10,10,105,NULL,NULL);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const opened = [], replies = [];
  const api = {
    async card(id, payload) { opened.push([id, payload]); return id ?? 201; },
    async send(text, replyTo) { replies.push([text, replyTo]); },
    async upload() { assert.fail('review lookup must not upload'); },
  };
  await request('/review ٢٢', api, 62, 99);
  await request('/review ٢٢', api, 62, 7, 'group');
  await request('/review ٢٢', api, 62);
  await request('/review ٢٢', api, 62);
  await request('/review #23', api, 63);
  assert.deepEqual(opened.map(([id]) => id), [101, null]);
  assert.match(opened[0][1].text, /رد تجريبي/u);
  assert.match(opened[1][1].text, /رد بلا بطاقة/u);
  assert.deepEqual(replies, [['بطاقة الردّ #22', 101]]);
  for (const [messageId, target] of [[64, 24], [65, 25]]) await request(`/review ${target}`, api, messageId);
  assert.equal(opened.length, 2);
  assert.ok(replies.slice(1).every(([text]) => /لم أجد ردًّا بهذا الرقم بانتظار المراجعة/u.test(text)));
  const db = openDb(filename);
  try {
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id=10').get().status, 'waiting');
    assert.deepEqual({ ...db.prepare('SELECT review,task_id FROM messages WHERE id=22').get() }, { review: 'pending', task_id: null });
    assert.equal(db.prepare('SELECT card_id FROM messages WHERE id=23').get().card_id, 201);
    assert.equal(db.prepare('SELECT pending_view FROM messages WHERE id=24').get().pending_view, '{}');
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { db.close(); }
});

test('an invalid continuation offers the same trainer scope and reply filter when restarting', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد الأول','مشترك'),('b','أحمد الثاني','مشترك');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome) VALUES
      (41,'fixture:41','رد تجريبي أ','2026-01-15T10:00:00Z','a','reply','pending','done'),
      (42,'fixture:42','رد تجريبي ب','2026-01-15T10:00:00Z','b','reply','pending','done');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const sent = [];
  const api = { async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('a continuation must not open a card'); },
    async upload() { assert.fail('a continuation must not upload'); } };
  await request('/pending مراجعة تسليم بعد ٠ #أحمد الأول', api, 91);
  assert.match(sent.at(-1).text, /رقم المتابعة غير صالح[^\n]+\/pending مراجعة تسليم id a\.$/u);
  await request('/pending مراجعة تسليم بعد ٠ id a', api, 92);
  assert.equal(sent.at(-1).text, sent[0].text);
  await request('/pending مراجعة تسليم بعد ٠', api, 93);
  assert.match(sent.at(-1).text, /رقم المتابعة غير صالح[^\n]+\/pending مراجعة تسليم\.$/u);
  await request('/pending مراجعة تسليم بعد خطأ #مشترك', api, 94);
  assert.match(sent.at(-1).text, /أكثر من مدرب[^]*\/pending مراجعة تسليم id a[^]*\/pending مراجعة تسليم id b/u);
  await request('/pending تأكيد التذكيرات بعد ٠ #أحمد الأول', api, 95);
  assert.match(sent.at(-1).text, /\/pending تأكيد التذكيرات id a\.$/u);
  assert.doesNotMatch(sent.map(reply => reply.text).join('\n'), /رد تجريبي|#41|#42/u);
  await request('/pending مراجعة تسليم id a', api, 96);
  assert.match(sent.at(-1).text, /#41/u);
  assert.doesNotMatch(sent.at(-1).text, /#42|رد تجريبي/u);
  const db = openDb(filename);
  try { assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1'); }
  finally { db.close(); }
});

test('/pending اختلاف التصنيف privately pages bounded valid confirmed replies without changing them', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,status,last_reply_id) VALUES
      (10,'a','تكليف سري','done',160),(11,'b','عمل آخر','done',170);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES
      (10,'fixture:10','أرسل التقرير','2026-01-15T10:00:00Z','a','request','recorded',10),
      (11,'fixture:11','أرسل العرض','2026-01-15T10:00:00Z','b','request','recorded',11);
    WITH RECURSIVE ids(id) AS (VALUES(100) UNION ALL SELECT id+1 FROM ids WHERE id<160)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,outcome)
    SELECT id,'fixture:'||id,CASE WHEN id=160 THEN 'رفعت التقرير إلا الصفحتين الأخيرتين' ELSE 'رفعت التقرير' END,
      '2026-01-15T10:01:00Z','a','reply','confirmed',10,'done' FROM ids;
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,outcome) VALUES
      (170,'fixture:170','رفعت التقرير بس المرفق بكرا','2026-01-15T10:02:00Z','b','reply','confirmed',11,'done'),
      (171,'fixture:171','رفعت التقرير بس المرفق قيد الرفع','2026-01-15T10:02:00Z','a','reply','confirmed',11,'done'),
      (172,'fixture:172','رفعت التقرير بس المرفق ما انرفع','2026-01-15T10:02:00Z','a','reply','pending',NULL,'done');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const posted = [];
  const api = {
    async send(text) { posted.push(text); },
    async card() { assert.fail('classification audit must not refresh individual cards'); },
    async upload() { assert.fail('classification audit must not upload'); },
  };
  await request('/pending اختلاف التصنيف #أحمد', api, 91, 99);
  await request('/pending اختلاف التصنيف #أحمد', api, 91, 7, 'group');
  assert.deepEqual(posted, []);
  await request('/pending اختلاف التصنيف #أحمد', api, 91);
  assert.match(posted[0], /لا يوجد اختلاف في هذه الدفعة/u);
  assert.match(posted[0], /للمتابعة: \/pending اختلاف التصنيف بعد 159 id a/u);
  await request('/pending اختلاف التصنيف بعد ١٥٩ id a', api, 92);
  assert.match(posted[1], /#160 · المحفوظ: تسليم · الحالي: متابعة · \/reply 160/u);
  assert.doesNotMatch(posted[1], /#170|#171|#172|للمتابعة/u);
  await request('/pending اختلاف التصنيف #سارة', api, 93);
  assert.match(posted[2], /#170 · المحفوظ: تسليم/u);
  assert.doesNotMatch(posted[2], /#160|#171|#172/u);
  await request('/pending اختلاف التصنيف بعد ٠ id a', api, 94);
  assert.match(posted[3], /رقم المتابعة غير صالح/u);
  assert.doesNotMatch(posted.join('\n'), /تكليف سري|رفع[ت]? التقرير|الصفحتين|المرفق/u);

  const db = openDb(filename);
  try {
    assert.deepEqual({ ...db.prepare('SELECT status,last_reply_id,last_reminder_for FROM tasks WHERE id=10').get() },
      { status: 'done', last_reply_id: 160, last_reminder_for: null });
    assert.deepEqual({ ...db.prepare('SELECT review,outcome,task_id FROM messages WHERE id=160').get() },
      { review: 'confirmed', outcome: 'done', task_id: 10 });
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { db.close(); }
});

test('classification audit resumes after the last displayed reply even when that reply is corrected', async t => {
  const { request, filename, options } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,status,last_reply_id) VALUES
      (10,'a','أرسل التقرير الأول','done',119),(11,'b','عنوان خاص','done',10000);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES
      (10,'fixture:10','أرسل التقرير الأول','2026-01-15T10:00:00Z','a','request','recorded',10),
      (11,'fixture:11','أرسل التقرير الثاني','2026-01-15T10:00:00Z','b','request','recorded',11);
    WITH RECURSIVE ids(id) AS (VALUES(100) UNION ALL SELECT id+1 FROM ids WHERE id<119)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id,outcome)
    SELECT id,'fixture:'||id,'رفعت التقرير إلا الصفحتين الأخيرتين','2026-01-15T10:01:00Z',
      'a','reply','confirmed',10,id+1000,'done' FROM ids;
    WITH RECURSIVE ids(id) AS (VALUES(10000) UNION ALL SELECT id+1 FROM ids WHERE id<15999)
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,outcome)
    SELECT id,'fixture:'||id,'رد تجريبي خاص بمدرب آخر','2026-01-15T10:02:00Z','b',
      CASE WHEN id%2=0 THEN 'reply' ELSE 'note' END,'confirmed',11,'done' FROM ids;
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const posted = [];
  const api = {
    async send(text) { posted.push(text); },
    async card() { assert.fail('audit does not open cards'); },
    async upload() { assert.fail('audit does not upload'); },
  };
  const idsIn = text => [...text.matchAll(/^• الردّ #(\d+)/gmu)].map(match => Number(match[1]));
  await request('/pending اختلاف التصنيف #أحمد', api, 181);
  assert.deepEqual(idsIn(posted[0]), Array.from({ length: 15 }, (_, i) => 100 + i));
  const continuation = posted[0].match(/للمتابعة: (.+)$/mu)?.[1];
  assert.equal(continuation, '/pending اختلاف التصنيف بعد 114 id a');
  assert.doesNotMatch(posted[0], /#115|عنوان خاص|الصفحتين|مدرب آخر/u);

  const { handleUpdate } = require('../src/bot');
  const db = openDb(filename);
  try {
    const chat = { id: 7, type: 'private' };
    const from = { id: 7 };
    let rendered;
    const cardApi = {
      async card(id, card) { assert.equal(id, 1114); rendered = card; return id; },
      async send() {}, async answer() {},
    };
    await handleUpdate(db, { message: { chat, from, message_id: 182, text: '/reply 114' } },
      options.config, cardApi, options.now);
    for (const [index, label] of ['اختيار تكليف آخر', '#10', 'تأكيد الربط والتعديل'].entries()) {
      const button = rendered.reply_markup.inline_keyboard.flat().find(item => item.text.includes(label));
      assert.ok(button);
      await handleUpdate(db, { callback_query: { id: 'correct-audit-cursor-' + index, from, data: button.callback_data,
        message: { chat, message_id: 1114 } } }, options.config, cardApi, options.now);
    }
    assert.deepEqual({ ...db.prepare('SELECT review,outcome,task_id FROM messages WHERE id=114').get() },
      { review: 'confirmed', outcome: 'followup', task_id: 10 });
  } finally { db.close(); }

  await request(continuation, api, 183);
  assert.deepEqual(idsIn(posted[1]), [115, 116, 117, 118, 119]);
  assert.doesNotMatch(posted[1], /للمتابعة|#114|مدرب آخر|الصفحتين/u);
  await request('/pending اختلاف التصنيف #أحمد', api, 184);
  assert.deepEqual(idsIn(posted[2]), [...Array.from({ length: 14 }, (_, i) => 100 + i), 115]);
  const saved = openDb(filename);
  try {
    assert.deepEqual({ ...saved.prepare('SELECT status,last_reply_id,last_reminder_for FROM tasks WHERE id=10').get() },
      { status: 'done', last_reply_id: 119, last_reminder_for: null });
    assert.equal(saved.prepare('SELECT outcome FROM messages WHERE id=115').get().outcome, 'done');
  } finally { saved.close(); }
});

test('opening, selecting and canceling a correction preview never flushes unrelated queued work', async t => {
  const { request, filename, options } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,status,last_reply_id) VALUES (10,'a','تقرير أول','done',20),(11,'a','تقرير ثان','waiting',NULL);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id,card_id,pending_view,outcome) VALUES
      (10,'fixture:10','أرسل التقرير الأول','2026-01-15T10:00:00Z','a','request','recorded',10,NULL,100,NULL,NULL),
      (11,'fixture:11','أرسل التقرير الثاني','2026-01-15T10:00:00Z','a','request','recorded',11,NULL,111,'{}',NULL),
      (20,'fixture:20','رفعت التقرير','2026-01-15T10:01:00Z','a','reply','confirmed',10,10,120,NULL,'done');
    INSERT INTO settings(key,value) VALUES ('export_pending','41');`));
  const edited = [], uploads = [], byCard = new Map();
  const api = {
    async card(id, card) { edited.push(id); byCard.set(id, card); return id; },
    async send() {}, async answer() {},
    async upload(name) { uploads.push(name); },
  };
  const chat = { id: 7, type: 'private' };
  await request('/reply 20', api, 190);
  const press = async (index, label) => {
    const button = byCard.get(120).reply_markup.inline_keyboard.flat().find(item => item.text.includes(label));
    assert.ok(button);
    await run({ ...options, trainers: [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'سارة' }], api,
      update: { callback_query: { id: 'preview-' + index, data: button.callback_data,
        message: { chat, message_id: 120 }, from: { id: 7 } } } });
  };
  const state = () => {
    const db = openDb(filename);
    try {
      return {
        pending: db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value,
        other: db.prepare('SELECT pending_view FROM messages WHERE id=11').get()?.pending_view,
        reply: { ...db.prepare('SELECT task_id,review,outcome,draft FROM messages WHERE id=20').get() },
      };
    } finally { db.close(); }
  };
  const before = state();
  await press(1, 'اختيار تكليف آخر');
  await press(2, '#11');
  assert.match(state().reply.draft, /"task_id":11/u);
  assert.equal(state().pending, '41');
  await press(3, 'إلغاء');
  await press(4, 'تعديل المدرب');
  await press(5, 'سارة');
  assert.match(state().reply.draft, /"trainer_id":"b"/u);
  await press(6, 'إلغاء');
  assert.deepEqual(state(), before);
  assert.deepEqual(uploads, []);
  assert.deepEqual(edited, Array(7).fill(120));

  await press(7, 'اختيار تكليف آخر');
  await press(8, '#11');
  assert.deepEqual(uploads, []);
  await press(9, 'تأكيد الربط والتعديل');
  assert.deepEqual(state().reply, { task_id: 11, review: 'confirmed', outcome: 'done', draft: null });
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  assert.equal(state().pending, undefined);
  assert.equal(state().other, null);
});

test('failed passive card delivery keeps unrelated OneDrive and Sheets work queued', async t => {
  const { filename, options } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,status,last_reply_id) VALUES (10,'a','تقرير أول','done',20);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id,card_id,pending_view,outcome) VALUES
      (10,'fixture:10','أرسل التقرير الأول','2026-01-15T10:00:00Z','a','request','recorded',10,NULL,100,'{}',NULL),
      (20,'fixture:20','رفعت التقرير','2026-01-15T10:01:00Z','a','reply','confirmed',10,10,120,NULL,'done');
    INSERT INTO settings(key,value) VALUES ('export_pending','41');`));
  const chat = { id: 7, type: 'private' };
  const from = { id: 7 };
  const editError = new Error('synthetic edit interrupted');
  const answerError = new Error('synthetic acknowledgement interrupted');
  let card, editFailure, answerFailure, acknowledgements = 0, sheetsReads = 0;
  const edited = [], uploads = [];
  const api = {
    async card(id, value) { edited.push(id); if (editFailure) throw editFailure; card = value; return id; },
    async send() {},
    async answer() { acknowledgements++; if (answerFailure) throw answerFailure; },
    async upload(name) { uploads.push(name); },
    get sheets() { sheetsReads++; return undefined; },
  };
  const execute = update => run({ ...options, trainers: [{ id: 'a', name: 'أحمد' }], api, update });
  await execute({ message: { chat, from, message_id: 191, text: '/reply 20' } });
  const data = card.reply_markup.inline_keyboard.flat().find(item => item.text.includes('اختيار تكليف آخر'))?.callback_data;
  assert.ok(data);
  const press = (id, callbackData = data) => execute({ callback_query: {
    from, id, data: callbackData, message: { chat, message_id: 120 },
  } });
  const state = () => {
    const db = openDb(filename);
    try {
      return {
        generation: db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value,
        other: db.prepare('SELECT pending_view FROM messages WHERE id=10').get().pending_view,
        reply: { ...db.prepare('SELECT task_id,review,outcome,draft,pending_view FROM messages WHERE id=20').get() },
      };
    } finally { db.close(); }
  };
  const before = state();
  editFailure = editError;
  await assert.rejects(press('preview-edit-failed'), error => error === editError);
  assert.equal(acknowledgements, 1);
  const failedEdit = state();
  assert.ok(failedEdit.reply.pending_view);
  assert.deepEqual({ ...failedEdit, reply: { ...failedEdit.reply, pending_view: null } }, before);

  editFailure = null;
  await execute({ message: { chat, from, message_id: 192, text: '/card 20' } });
  const reopen = card.reply_markup.inline_keyboard.flat().find(item => item.text.includes('اختيار تكليف آخر'))?.callback_data;
  assert.ok(reopen);
  answerFailure = answerError;
  await assert.rejects(press('preview-answer-failed', reopen), error => error === answerError);
  assert.deepEqual(state(), before);

  const trainers = card.reply_markup.inline_keyboard.flat().find(item => item.text.includes('تعديل المدرب'))?.callback_data;
  assert.ok(trainers);
  editFailure = editError;
  await assert.rejects(press('preview-both-failed', trainers), error =>
    error instanceof AggregateError && error.errors[0] === answerError && error.errors[1] === editError);
  assert.equal(acknowledgements, 3);
  assert.deepEqual(edited, Array(5).fill(120));
  assert.deepEqual(uploads, []);
  assert.equal(sheetsReads, 0);
  assert.equal(state().generation, '41');
  assert.equal(state().other, '{}');
});

test('/reply opens only the requested confirmed reply without touching the task or queues', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,status,last_reply_id) VALUES (10,'a','الحضور','done',22);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id,card_id,outcome) VALUES
      (10,'fixture:10','أرسل التقرير','2026-01-15T10:00:00Z','a','request','recorded',10,NULL,100,NULL),
      (22,'fixture:22','رفعت التقرير إلا الصفحتين الأخيرتين','2026-01-15T10:01:00Z','a','reply','confirmed',10,10,101,'done'),
      (23,'fixture:23','رد بانتظار التأكيد','2026-01-15T10:02:00Z','a','reply','pending',NULL,10,103,'followup'),
      (24,'fixture:24','رد بربط غير مطابق','2026-01-15T10:03:00Z','b','reply','confirmed',10,10,104,'done');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const opened = [], replies = [];
  const api = {
    async card(id, payload) { opened.push([id, payload]); return id; },
    async send(text, replyTo) { replies.push([text, replyTo]); },
    async upload() { assert.fail('confirmed reply lookup must not upload'); },
  };
  await request('/reply ٢٢', api, 81, 99);
  await request('/reply ٢٢', api, 81, 7, 'group');
  await request('/reply #٢٢', api, 81);
  await request('/reply #٢٢', api, 81);
  assert.deepEqual(opened.map(([id]) => id), [101]);
  assert.match(opened[0][1].text, /مراجعة الردّ #22: المحفوظ «تسليم»، والتصنيف الحالي «متابعة»/u);
  assert.deepEqual(replies, [['بطاقة الردّ #22', 101]]);
  for (const [id, text] of [[82, '/reply 23'], [83, '/reply 24'], [84, '/reply 10'],
    [85, '/reply 200'], [86, '/review 22']]) await request(text, api, id);
  assert.equal(opened.length, 1);
  assert.match(replies[1][0], /لم أجد ردًّا مؤكّدًا/u);
  assert.match(replies.at(-1)[0], /بانتظار المراجعة/u);
  const db = openDb(filename);
  try {
    assert.deepEqual({ ...db.prepare('SELECT status,last_reply_id,last_reminder_for FROM tasks WHERE id=10').get() },
      { status: 'done', last_reply_id: 22, last_reminder_for: null });
    assert.deepEqual({ ...db.prepare('SELECT review,outcome,task_id,pending_view FROM messages WHERE id=22').get() },
      { review: 'confirmed', outcome: 'done', task_id: 10, pending_view: null });
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { db.close(); }
});

test('/review never shows another trainer’s task details for a mismatched saved suggestion', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reply_id) VALUES
      (10,'a','تكليف أحمد','waiting',NULL,NULL),
      (12,'b','عنوان خاص بمدرّب آخر','done','2026-06-13T07:15:00Z',32);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id,card_id) VALUES
      (21,'fixture:21','ردّ ينتظر الاختيار','2026-01-15T10:00:00Z','a','reply','pending',NULL,12,101),
      (22,'fixture:22','ردّ له اقتراح صحيح','2026-01-15T10:01:00Z','a','reply','pending',NULL,10,102),
      (32,'fixture:32','ردّ مؤكّد خاص بمدرّب آخر','2026-01-15T10:02:00Z','b','reply','confirmed',12,12,103);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const opened = [], notices = [];
  const api = {
    async card(id, payload) { opened.push(payload); return id; },
    async send(text, replyTo) { notices.push([text, replyTo]); },
    async upload() { assert.fail('review must not upload'); },
  };
  await request('/review ٢١', api, 71);
  assert.match(opened[0].text, /لا يوجد تكليف محدد للربط/u);
  assert.doesNotMatch(opened[0].text, /خاص بمدرّب آخر|#12|2026-06-13/u);
  const buttons = card => card.reply_markup.inline_keyboard.flat().map(x => x.text);
  assert.ok(buttons(opened[0]).includes('اختيار تكليف'));
  assert.ok(!buttons(opened[0]).includes('تأكيد الربط'));
  await request('/review ٢٢', api, 72);
  assert.match(opened[1].text, /التكليف #10: تكليف أحمد/u);
  assert.ok(buttons(opened[1]).includes('تأكيد الربط'));
  assert.deepEqual(notices, [['بطاقة الردّ #21', 101], ['بطاقة الردّ #22', 102]]);
  const db = openDb(filename);
  try {
    assert.deepEqual({ ...db.prepare('SELECT review,task_id,candidate_id FROM messages WHERE id=21').get() },
      { review: 'pending', task_id: null, candidate_id: 12 });
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id=12').get().status, 'done');
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { db.close(); }
});

test('intake can find and reopen forwarded messages before they become tasks', async t => {
  const { request, options, filename } = fixture(t);
  const trainers = [{ id: 'a', name: 'أحمد', telegram_id: '22' }];
  const cards = new Map(), reports = [], uploads = [];
  const api = {
    async card(id, payload) { const key = id ?? 100 + cards.size; cards.set(key, payload); return key; },
    async send(text, replyTo) { reports.push({ text, replyTo }); },
    async answer() {}, async upload(name) { uploads.push(name); },
  };
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const forward = (id, text, origin, date = 1768478400) => run({ ...options, trainers, api, update: { message: {
    chat, from, message_id: id, date, text,
    forward_origin: { type: 'user', date, sender_user: { id: origin } },
  } } });
  await forward(1, 'يرجى إرسال التقرير التجريبي', 7);
  await forward(2, 'تفاصيل خاصة لم يتحدّد نوعها', 22, 1768478300);
  await forward(3, 'ملاحظة: محفوظة', 22);
  await forward(4, 'تم الإرسال', 22);
  const countUploads = uploads.length;
  function read(sql) {
    const db = openDb(filename);
    try { return db.prepare(sql).all(); } finally { db.close(); }
  }
  const rows = () => read('SELECT id,type,trainer_id,review,task_id,draft FROM messages ORDER BY id');
  const original = rows();
  assert.deepEqual(read('SELECT id FROM tasks'), []);
  await request('/pending فرز', api, 30, 99);
  await request('/intake ١', api, 31, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/pending فرز', api, 30);
  await request('/pending فرز', api, 30);
  assert.equal(reports.length, 1);
  assert.match(reports[0].text, /الرسائل بانتظار الفرز: 2/u);
  assert.deepEqual([...reports[0].text.matchAll(/• رسالة #(\d+)/gu)].map(m => m[1]), ['2', '1']);
  assert.match(reports[0].text, /رسالة #2[^\n]+تحديد النوع/u);
  assert.match(reports[0].text, /رسالة #1[^\n]+تحديد المدرب/u);
  assert.doesNotMatch(reports[0].text, /تفاصيل خاصة|التقرير التجريبي|رسالة #[34]/u);
  const intakeShortcut = reports[0].text.match(/^\/intake 2$/mu)?.[0];
  assert.ok(intakeShortcut, 'the first available intake command can be copied as a whole line');
  assert.match(reports[0].text, /استبدل الرقم برقم رسالتها/u);
  await request(intakeShortcut, api, 29);
  assert.match(reports.at(-1).text, /^بطاقة الرسالة #2$/u);
  await request('/intake ١', api, 31);
  assert.deepEqual(reports.at(-1), { text: 'بطاقة الرسالة #1', replyTo: 100 });
  await request('/intake ٣', api, 32);
  assert.match(reports.at(-1).text, /لم أجد رسالة بهذا الرقم بانتظار الفرز/u);
  assert.deepEqual(rows(), original);
  assert.deepEqual(read('SELECT id FROM tasks'), []);
  assert.equal(uploads.length, countUploads);

  const press = (card, label) => {
    const button = cards.get(card).reply_markup.inline_keyboard.flat().find(x => x.text === label);
    assert.ok(button, label);
    return run({ ...options, trainers, api, update: { callback_query: {
      id: 'fixture', data: button.callback_data, from, message: { chat, message_id: card },
    } } });
  };
  await press(100, 'أحمد (a)');
  await press(101, 'ملاحظة');
  await request('/pending فرز', api, 33);
  assert.match(reports.at(-1).text, /لا توجد رسائل بانتظار الفرز/u);
  assert.deepEqual(read('SELECT id FROM tasks').map(row => row.id), [1]);
});

test('intake pages continue past a resolved anchor and keep unreadable dates last', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    WITH RECURSIVE pending(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM pending WHERE id<24)
    INSERT INTO messages(id,message_key,original_text,received_at,type)
      SELECT id,'fixture:'||id,'private text',CASE WHEN id=1 THEN '2026-01-14' WHEN id=24 THEN '2026-01-14T10:00:00'
        ELSE '2026-01-15T10:00:00Z' END,'request' FROM pending;
    UPDATE messages SET draft='{}' WHERE id=22;
    UPDATE messages SET review='recorded' WHERE id=23;`));
  const reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('the intake report must not open cards'); },
    async upload() { assert.fail('the intake report must not upload'); } };
  const ids = report => [...report.matchAll(/• رسالة #(\d+)/gu)].map(m => Number(m[1]));
  await request('/pending فرز', api, 81);
  assert.match(reports[0], /الرسائل بانتظار الفرز: 22/u);
  assert.match(reports[0], /عرض أقدم 20 رسالة/u);
  assert.deepEqual(ids(reports[0]), Array.from({ length: 20 }, (_, i) => i + 2));
  assert.match(reports[0], /\/pending فرز بعد 21/u);
  const db = openDb(filename);
  try { db.exec("UPDATE messages SET type='note',review='recorded' WHERE id IN (3,21)"); }
  finally { db.close(); }
  await request('/pending فرز بعد ٢١', api, 82);
  await request('/pending فرز بعد ٢١', api, 82);
  assert.equal(reports.length, 2);
  assert.match(reports[1], /الرسائل بانتظار الفرز: 20/u);
  assert.deepEqual(ids(reports[1]), [1, 24]);
  assert.match(reports[1], /رسالة #1[^\n]+وقت التحويل غير متاح/u);
  assert.doesNotMatch(reports[1], /\/pending فرز بعد/u);
  await request('/pending intake after 1', api, 83);
  assert.deepEqual(ids(reports[2]), [24]);
  await request('/pending فرز بعد ٢٤', api, 84);
  assert.match(reports[3], /لا توجد رسائل أخرى[^\n]+\/pending فرز/u);
  await request('/pending فرز بعد ٩٩', api, 85);
  assert.match(reports[4], /رقم المتابعة غير متاح[^\n]+\/pending فرز/u);
  await request('/pending فرز بعد ٩٠٠٧١٩٩٢٥٤٧٤٠٩٩٢', api, 86);
  assert.match(reports[5], /رقم المتابعة غير صالح[^\n]+\/pending فرز/u);
  assert.ok(reports.every(report => !/private text|2026-02-30/u.test(report)));
});

test('private intake can filter by saved trainer without hiding unassigned messages globally', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias,active) VALUES
      ('a','أحمد','الفرز',1),('b','سامي','الفرز',0),('c','ليلى','ليلى',1);
    WITH RECURSIVE awaiting(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM awaiting WHERE id<23)
    INSERT INTO messages(id,message_key,original_text,received_at,type,trainer_id)
      SELECT id,'intake:'||id,'fixture private content','2026-01-15T10:00:00Z','unknown',
        CASE WHEN id=22 THEN 'b' WHEN id=23 THEN NULL ELSE 'a' END FROM awaiting;`));
  const pages = [];
  const api = { async send(text) { pages.push(text); },
    async upload() { assert.fail('the intake report must not upload'); },
    async card() { assert.fail('the intake report must not change cards'); } };
  const ids = page => [...page.matchAll(/^• رسالة #(\d+)/gmu)].map(([, id]) => +id);
  await request('/pending فرز id a', api, 181, 99);
  assert.deepEqual(pages, []);
  await request('/pending فرز #الفرز', api, 181);
  assert.match(pages.at(-1), /أحمد: \/pending فرز id a/u);
  assert.match(pages.at(-1), /سامي \(غير نشط\): \/pending فرز id b/u);

  await request('/pending فرز id a', api, 182);
  assert.match(pages.at(-1), /الرسائل بانتظار الفرز: 21 · المدرب المحفوظ: أحمد/u);
  assert.deepEqual(ids(pages.at(-1)), Array.from({ length: 20 }, (_, index) => index + 1));
  const follow = pages.at(-1).match(/^\/pending فرز بعد 20 id a$/mu)?.[0];
  assert.ok(follow);
  assert.ok(pages.at(-1).length <= 4096);
  assert.match(pages.at(-1), /لعرض الرسائل غير المسندة، استخدم \/pending فرز بلا مدرب/u);
  const db = openDb(filename);
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE review='pending'").get().n, 23); }
  finally { db.close(); }

  await request(follow, api, 183);
  assert.deepEqual(ids(pages.at(-1)), [21]);
  assert.doesNotMatch(pages.at(-1), /لبقية الرسائل|^\/pending فرز بعد/mu);
  await request('/pending intake id b', api, 184);
  assert.deepEqual(ids(pages.at(-1)), [22]);
  assert.match(pages.at(-1), /رسالة #22[^\n]+تحديد النوع · المدرّب المحفوظ غير نشط/u);
  await request('/pending فرز id c', api, 185);
  assert.match(pages.at(-1), /لا توجد رسائل بانتظار الفرز · المدرب المحفوظ: ليلى/u);
  assert.match(pages.at(-1), /غير المسندة/u);
  await request('/pending فرز بعد ٢٠', api, 186);
  assert.deepEqual(ids(pages.at(-1)), [21, 22, 23]);
  assert.match(pages.at(-1), /رسالة #23[^\n]+تحديد النوع والمدرب/u);
  assert.match(pages.at(-1), /رسالة #22[^\n]+المدرّب المحفوظ غير نشط/u);
  assert.doesNotMatch(pages.at(-1), /رسالة #(21|23)[^\n]+غير نشط|أحمد|سامي|ليلى/u);
  const updatedDirectory = openDb(filename);
  try { updatedDirectory.exec("UPDATE trainers SET active=1 WHERE id='b'"); }
  finally { updatedDirectory.close(); }
  await request('/pending فرز بعد ٢٠', api, 187);
  assert.deepEqual(ids(pages.at(-1)), [21, 22, 23]);
  assert.doesNotMatch(pages.at(-1), /غير نشط/u);
  await request('/pending فرز بعد ٢٢ id a', api, 188);
  assert.match(pages.at(-1), /رقم المتابعة غير متاح[^\n]+الأمر \/pending فرز id a/u);
  assert.deepEqual(ids(pages.at(-1)), []);
  const classified = openDb(filename);
  try { classified.exec("UPDATE messages SET type='note', review='recorded' WHERE id=20"); }
  finally { classified.close(); }
  await request(follow, api, 189);
  assert.deepEqual(ids(pages.at(-1)), [21], 'the same trainer’s classified row still anchors the next page');
  assert.ok(pages.every(text => !text.includes('fixture private content')));
});

test('unassigned intake lists only unresolved forwards without a trainer across pages', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    WITH RECURSIVE pending(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM pending WHERE id<26)
    INSERT INTO messages(id,message_key,original_text,received_at,type,trainer_id,review)
      SELECT id,'unassigned:'||id,'fixture private content',
        CASE WHEN id=23 THEN '' ELSE '2026-01-15T10:00:00Z' END,
        CASE WHEN id=24 THEN 'reply' ELSE 'unknown' END,
        CASE WHEN id IN (21,26) THEN 'a' ELSE NULL END,
        CASE WHEN id=25 THEN 'recorded' ELSE 'pending' END FROM pending;`));
  const pages = [];
  const api = { async send(text) { pages.push(text); },
    async card() { assert.fail('the list must not open cards'); },
    async upload() { assert.fail('the list must not upload'); } };
  const ids = page => [...page.matchAll(/^• رسالة #(\d+)/gmu)].map(([, id]) => Number(id));
  await request('/pending فرز بلا مدرب', api, 191, 99);
  assert.deepEqual(pages, []);
  await request('/pending فرز بلا مدرب', api, 191);
  assert.match(pages.at(-1), /الرسائل بانتظار الفرز: 22 · بلا مدرّب/u);
  assert.deepEqual(ids(pages.at(-1)), Array.from({ length: 20 }, (_, index) => index + 1));
  const follow = pages.at(-1).match(/^\/pending فرز بلا مدرب بعد 20$/mu)?.[0];
  assert.ok(follow);
  assert.ok(pages.at(-1).length <= 4096);
  await request(follow, api, 192);
  assert.deepEqual(ids(pages.at(-1)), [22, 23]);
  assert.doesNotMatch(pages.at(-1), /لبقية الرسائل|^\/pending فرز بلا مدرب بعد/mu);
  assert.match(pages.at(-1), /رسالة #23[^\n]+وقت التحويل غير متاح/u);
  await request('/pending فرز بلا مدرب بعد ٢٣', api, 193);
  assert.match(pages.at(-1), /لا توجد رسائل أخرى[^\n]+\/pending فرز بلا مدرب/u);
  await request('/pending فرز بلا مدرب id a', api, 194);
  assert.match(pages.at(-1), /لا تجمع فلتر «بلا مدرّب» مع وسم أو معرّف مدرّب/u);
  await request('/pending intake unassigned after 0', api, 195);
  assert.match(pages.at(-1), /رقم المتابعة غير صالح[^\n]+\/pending فرز بلا مدرب/u);
  await request('/pending فرز بعد ٢٠', api, 196);
  assert.deepEqual(ids(pages.at(-1)), [21, 22, 26, 23], 'the global queue still includes known trainers');
  assert.ok(pages.every(page => !page.includes('fixture private content')));
  const db = openDb(filename);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE trainer_id IS NOT NULL").get().n, 2);
  } finally { db.close(); }
});

test('a saved reply correction can be found and reopened without applying it', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,status,last_reply_id) VALUES (1,'a','أول','done',21),(2,'a','ثان','waiting',NULL);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id,card_id,draft,outcome) VALUES
      (21,'fixture:21','تم الإرسال','2026-01-15T10:00:00Z','a','reply','confirmed',1,1,101,'{"type":"reply","trainer_id":"a","task_id":2}','done'),
      (22,'fixture:22','private malformed','2026-01-15T10:01:00Z','a','note','recorded',NULL,NULL,102,'{"type":"reply","trainer_id":"a","task_id":22}',NULL),
      (23,'fixture:23','private review','2026-01-15T10:02:00Z','a','reply','pending',NULL,2,103,NULL,NULL),
      (24,'fixture:24','private intake','2026-01-15T10:03:00Z',NULL,'unknown','pending',NULL,NULL,104,NULL,NULL);`));
  const config = { ...options, trainers: [{ id: 'a', name: 'أحمد' }] };
  const reports = [], cards = new Map(), uploads = [];
  const api = { async send(text, replyTo) { reports.push({ text, replyTo }); },
    async card(id, payload) { cards.set(id, payload); return id; }, async answer() {}, async upload(name) { uploads.push(name); } };
  const saved = () => {
    const db = openDb(filename);
    try { return [db.prepare('SELECT * FROM tasks ORDER BY id').all(),
      db.prepare('SELECT task_id,draft,review FROM messages WHERE id=21').get()]; }
    finally { db.close(); }
  };
  const initial = saved();
  await request('/pending تصحيح', api, 60, 99);
  await request('/correction ٢١', api, 61, 7, 'group');
  assert.equal(reports.length, 0);
  await request('/pending تصحيح', api, 60);
  assert.match(reports.at(-1).text, /مسودّات التصحيح المعلّقة: 2/u);
  assert.match(reports.at(-1).text, /رسالة #22[^\n]+مسودّة غير قابلة للقراءة/u);
  const correctionShortcut = reports.at(-1).text.match(/^\/correction 21$/mu)?.[0];
  assert.ok(correctionShortcut);
  assert.doesNotMatch(reports.at(-1).text, /private |تم الإرسال|#23|#24|أحمد/u);
  await request('/pending مراجعة', api, 62);
  assert.match(reports.at(-1).text, /رسالة #23/u);
  assert.doesNotMatch(reports.at(-1).text, /#21|#22|#24/u);
  await request('/pending فرز', api, 63);
  assert.match(reports.at(-1).text, /رسالة #24/u);
  assert.doesNotMatch(reports.at(-1).text, /#21|#22|#23/u);
  await request(correctionShortcut, api, 64);
  assert.deepEqual(reports.at(-1), { text: 'بطاقة الرسالة #21', replyTo: 101 });
  await request('/correction ٢٢', api, 65);
  assert.match(cards.get(102).text, /تعذّر قراءة مسودّة التصحيح/u);
  assert.deepEqual(saved(), initial);
  assert.deepEqual(uploads, []);
  const press = (card, label) => {
    const button = cards.get(card).reply_markup.inline_keyboard.flat().find(item => item.text === label);
    assert.ok(button, label);
    return run({ ...config, api, update: { callback_query: { id: 'test', from: { id: 7 }, data: button.callback_data,
      message: { message_id: card, chat: { id: 7, type: 'private' } } } } });
  };
  await press(102, 'إلغاء مسودّة التصحيح');
  assert.deepEqual(saved(), initial);
  await press(101, 'تأكيد الربط والتعديل');
  const [tasks, reply] = saved();
  assert.deepEqual(tasks.map(task => task.status), ['waiting', 'done']);
  assert.deepEqual({ ...reply }, { task_id: 2, draft: null, review: 'confirmed' });
  await request('/pending تصحيح', api, 66);
  assert.match(reports.at(-1).text, /لا توجد مسودّات تصحيح معلّقة/u);
});

test('the correction queue filters by saved trainer and keeps that scope during pagination', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec(`INSERT INTO trainers(id,name,alias,active)
      VALUES ('a','أحمد','فريق',1),('b','سامي','فريق',0);
      WITH RECURSIVE fixtures(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM fixtures WHERE id<22)
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft)
      SELECT id,'draft:'||id,'نص خاص تجريبي','2026-01-15T10:00:00Z',CASE WHEN id=22 THEN 'b' ELSE 'a' END,
        'note','recorded','{"type":"note","trainer_id":"b","task_id":null}' FROM fixtures;`);
  });
  const reports = [];
  const api = { async send(text) { reports.push(text); }, async upload() { assert.fail('must not upload'); },
    async card() { assert.fail('must not change cards'); } };
  const ids = report => [...report.matchAll(/رسالة #(\d+)/gu)].map(match => Number(match[1]));
  await request('/pending تصحيح #فريق', api, 60, 99);
  assert.deepEqual(reports, []);
  await request('/pending تصحيح #فريق', api, 60);
  assert.match(reports[0], /أحمد: \/pending تصحيح id a/u);
  assert.match(reports[0], /سامي \(غير نشط\): \/pending تصحيح id b/u);
  await request('/pending تصحيح #أحمد', api, 61);
  assert.match(reports[1], /مسودّات التصحيح المعلّقة: 21 · المدرب المحفوظ: أحمد/u);
  assert.deepEqual(ids(reports[1]), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.match(reports[1], /\/pending تصحيح بعد 20 id a/u);
  const db = openDb(filename);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages WHERE draft IS NOT NULL').get().n, 22);
    db.exec('UPDATE messages SET draft=NULL WHERE id=20');
  } finally { db.close(); }
  await request('/pending تصحيح بعد ٢٠ id a', api, 62);
  assert.deepEqual(ids(reports[2]), [21]);
  await request('/pending تصحيح id b', api, 63);
  assert.deepEqual(ids(reports[3]), [22]);
  await request('/pending تصحيح بعد ٢٢ id a', api, 64);
  assert.match(reports.at(-1), /رقم المتابعة غير متاح[^\n]+الأمر \/pending تصحيح id a/u);
  assert.deepEqual(ids(reports.at(-1)), []);
  assert.ok(reports.every(report => !/نص خاص|trainer_id/u.test(report)));
});

test('scoped correction pages cross tied instants and missing dates without dropping a draft', async t => {
  const valid = Array.from({ length: 21 }, (_, index) => index * 2 + 2);
  const undated = Array.from({ length: 25 }, (_, index) => index * 2 + 101);
  const sameInstant = ['2026-01-15T10:00:00Z', '2026-01-15T11:00:00+01:00', '2026-01-15T05:00:00-05:00'];
  const missingDates = ['', 'fixture private malformed date', '2026-02-30T10:00:00Z'];
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','مدرّب الفرز'),('b','مدرّب خارج النطاق')");
    const seed = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft)
      VALUES (?,?,'fixture private message',?,?,'note','recorded',?)`);
    for (const [ids, times] of [[valid, sameInstant], [undated, missingDates]]) {
      ids.forEach((id, index) => {
        const at = times[index % times.length];
        seed.run(id, 'correction:' + id, at, 'a', '{"type":"note","trainer_id":"a","task_id":null}');
        seed.run(id + 500, 'correction-other:' + id, at, 'b', '{"type":"note","trainer_id":"b","task_id":null}');
      });
    }
  });
  const reports = [];
  const api = { async send(text) { reports.push(text); }, async upload() { assert.fail('must not upload'); },
    async card() { assert.fail('must not change cards'); } };
  const list = text => [...text.matchAll(/^• رسالة #(\d+)/gmu)].map(([, id]) => Number(id));
  const cursor = text => /^لبقية الرسائل، انسخ الأمر:\n(\/pending تصحيح بعد \d+ id a)$/mu.exec(text)?.[1];
  const db = openDb(filename);
  t.after(() => db.close());
  const snapshot = () => db.prepare('SELECT id, received_at, trainer_id, draft FROM messages ORDER BY id').all();
  const initial = snapshot();

  await request('/pending تصحيح id a', api, 171);
  assert.match(reports[0], /مسودّات التصحيح المعلّقة: 46 · المدرب المحفوظ: مدرّب الفرز/u);
  assert.deepEqual(list(reports[0]), valid.slice(0, 20));
  assert.equal(cursor(reports[0]), `/pending تصحيح بعد ${valid[19]} id a`);
  assert.deepEqual(snapshot(), initial);

  await request(cursor(reports[0]), api, 172);
  const middle = [valid[20], ...undated.slice(0, 19)];
  assert.deepEqual(list(reports[1]), middle);
  assert.equal((reports[1].match(/وقت التحويل غير متاح/gu) ?? []).length, 19);
  assert.equal(cursor(reports[1]), `/pending تصحيح بعد ${undated[18]} id a`);
  assert.deepEqual(snapshot(), initial);

  // Another coordinator action can resolve the last displayed draft. The
  // original message still anchors the remaining undated rows.
  db.prepare('UPDATE messages SET draft=NULL WHERE id=?').run(undated[18]);
  const resolved = snapshot();
  await request(cursor(reports[1]), api, 173);
  assert.deepEqual(list(reports[2]), undated.slice(19));
  assert.match(reports[2], /مسودّات التصحيح المعلّقة: 45/u);
  assert.equal(cursor(reports[2]), undefined);
  assert.deepEqual(reports.flatMap(list), [...valid, ...undated]);
  assert.ok(reports.every(text => !/fixture private|2026-02-30|مدرّب خارج النطاق/u.test(text)));
  assert.deepEqual(snapshot(), resolved);
});

test('private review filters preserve the proposed outcome and trainer across pages', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد حسن','أحمد'),('b','أحمد علي','أحمد');");
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,outcome)
      VALUES(?,?,'private fixture reply','2026-01-15T10:00:00Z','reply',?,?,?)`);
    for (let id = 1; id <= 42; id++) insert.run(id, `fixture:${id}`, 'pending', 'a', id % 2 ? 'done' : 'followup');
    insert.run(43, 'fixture:43', 'pending', 'a', 'private-invalid');
    insert.run(44, 'fixture:44', 'pending', 'b', 'done');
    insert.run(45, 'fixture:45', 'excluded', 'a', 'done');
  });
  const sent = [];
  const api = { async send(text) { sent.push(text); }, async card() { assert.fail('read-only list'); },
    async upload() { assert.fail('read-only list'); } };
  const ids = text => [...text.matchAll(/رسالة #(\d+)/gu)].map(m => Number(m[1]));
  await request('/pending مراجعة تسليم id a', api, 90, 99);
  await request('/pending مراجعة تسليم id a', api, 90, 7, 'group');
  assert.equal(sent.length, 0);
  await request('/pending مراجعة تسليم #أحمد', api, 91);
  assert.match(sent[0], /\/pending مراجعة تسليم id a/u);
  assert.match(sent[0], /\/pending مراجعة تسليم id b/u);
  await request('/pending مراجعة تسليم id a', api, 92);
  assert.match(sent[1], /21/u);
  assert.deepEqual(ids(sent[1]), Array.from({ length: 20 }, (_, i) => i * 2 + 1));
  assert.match(sent[1], /\/pending مراجعة تسليم بعد 39 id a/u);
  await request('/pending مراجعة تسليم بعد ٣٩ id a', api, 93);
  assert.deepEqual(ids(sent[2]), [41]);
  await request('/pending مراجعة متابعة بعد ٣٨ id a', api, 94);
  assert.deepEqual(ids(sent[3]), [40, 42]);
  assert.match(sent[3], /اقتراح: متابعة/u);
  await request('/pending مراجعة تسليم بعد ٩٩ id a', api, 95);
  assert.match(sent[4], /ابدأ من جديد بالأمر \/pending مراجعة تسليم id a/u);
  await request('/pending مراجعة بعد ٤٢ id a', api, 96);
  assert.deepEqual(ids(sent[5]), [43]);
  await request('/pending خارج المراجعة id a', api, 97);
  assert.deepEqual(ids(sent[6]), [45]);
  assert.doesNotMatch(sent[6], /اقتراح:/u);
  await request('/pending مراجعة تسليم بعد ٤٤ id a', api, 98);
  assert.equal(sent[7], 'رقم المتابعة غير متاح. ابدأ من جديد بالأمر /pending مراجعة تسليم id a.');
  await request('/pending مراجعة تسليم بعد ٤١', api, 99);
  assert.deepEqual(ids(sent[8]), [44], 'the queue without a trainer can keep reading across trainers');
  assert.ok(sent.every(text => !/private/u.test(text)));
  const db = openDb(filename);
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE review='pending' AND task_id IS NULL").get().n, 44);
    db.prepare("UPDATE messages SET review='excluded' WHERE id=39").run();
    await request('/pending مراجعة تسليم بعد ٣٩ id a', api, 100);
    assert.deepEqual(ids(sent[9]), [41], 'a same-trainer anchor still works after leaving the review queue');
  } finally { db.close(); }
});

test('upgrading v27 moves old incomplete reports to follow-up without revising confirmed records', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    DELETE FROM settings WHERE key='${pendingOutcomeMigrationKey}';
    INSERT OR IGNORE INTO settings(key,value) VALUES('pending_reply_outcome_v27','1'),('export_pending','9');
    INSERT INTO trainers(id,name) VALUES('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reply_id,last_reminder_for)
      VALUES(1,'a','تقرير تجريبي','done','2026-01-15T10:00:00Z',5,'2026-01-15T10:00:00Z');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome,candidate_id,task_id,draft,card_id,revision)
      VALUES
      (2,'sample-v27:2','رفعت التقرير إلا صفحتين','2026-01-15T08:00:00Z','a','reply','pending','done',1,NULL,NULL,102,5),
      (3,'sample-v27:3','رفعت التقرير، بس ناقص صفحتين','2026-01-15T09:00:00Z','a','reply','pending','done',1,NULL,NULL,103,6),
      (4,'sample-v27:4','سلّمت التقرير كامل','2026-01-15T09:10:00Z','a','reply','pending','done',1,NULL,NULL,104,7),
      (5,'sample-v27:5','رفعت التقرير إلا صفحتين','2026-01-15T09:20:00Z','a','reply','confirmed','done',NULL,1,NULL,105,8),
      (6,'sample-v27:6','رفعت التقرير، بس ناقص صفحتين','2026-01-15T09:30:00Z','a','reply','pending','done',1,NULL,'{}',106,9),
      (7,'sample-v27:7','رفعت التقرير، بس ناقص صفحتين','2026-01-15T09:40:00Z','a','reply','excluded',NULL,NULL,NULL,NULL,107,10);
  `));
  const inbox = [];
  const api = {
    async send(text) { inbox.push(text); },
    async card() { assert.fail('review list must not send a card'); },
    async upload() { assert.fail('review list must not export'); },
  };
  const ids = index => [...inbox[index].matchAll(/رسالة #(\d+)/gu)].map(match => Number(match[1]));
  await request('/pending مراجعة تسليم', api, 711);
  await request('/pending مراجعة متابعة', api, 712);
  assert.deepEqual(ids(0), [4]);
  assert.deepEqual(ids(1), [2, 3]);
  assert.ok(inbox.every(text => !/ناقص صفحتين|إلا صفحتين|التقرير كامل/u.test(text)));
  const db = openDb(filename);
  try {
    const rows = db.prepare('SELECT outcome, candidate_id, task_id, draft, card_id, revision, pending_view FROM messages ORDER BY id').all();
    assert.deepEqual(rows.map(row => Object.values(row)), [
      ['followup', 1, null, null, 102, 5, null], ['followup', 1, null, null, 103, 6, null],
      ['done', 1, null, null, 104, 7, null], ['done', null, 1, null, 105, 8, null],
      ['done', 1, null, '{}', 106, 9, null], [null, null, null, null, 107, 10, null],
    ]);
    assert.deepEqual(Object.values(db.prepare('SELECT status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=1').get()),
      ['done', '2026-01-15T10:00:00Z', 5, '2026-01-15T10:00:00Z']);
    const marker = db.prepare('SELECT value FROM settings WHERE key=?');
    assert.equal(marker.get('export_pending').value, '9');
    assert.equal(marker.get('pending_reply_outcome_v27').value, '1');
    assert.equal(marker.get(pendingOutcomeMigrationKey).value, '1');
    db.exec("CREATE TRIGGER block_outcome_rewrites BEFORE UPDATE OF outcome ON messages BEGIN SELECT RAISE(ABORT,'already migrated'); END;");
  } finally { db.close(); }
  await request('/pending مراجعة متابعة', api, 713);
  assert.deepEqual(ids(2), [2, 3]);
});

test('opening a legacy tracker refreshes only pending proposals for the review filters', async t => {
  const key = pendingOutcomeMigrationKey;
  const { filename, request } = fixture(t, db => db.exec(`
    DELETE FROM settings WHERE key='${key}';
    INSERT INTO trainers(id,name) VALUES('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reply_id,last_reminder_for)
      VALUES(1,'a','تقرير','done','2026-01-15T10:00:00Z',4,'2026-01-15T10:00:00Z');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome,candidate_id,task_id,draft)
      VALUES
      (2,'legacy:2','رفعت التقرير بس الرابط خربان','2026-01-15T08:00:00Z','a','reply','pending','done',1,NULL,NULL),
      (3,'legacy:3','تمت إعادة إرسال التقرير','2026-01-15T09:00:00Z','a','reply','pending','followup',1,NULL,NULL),
      (4,'legacy:4','رفعت التقرير بس الرابط خربان','2026-01-15T10:00:00Z','a','reply','confirmed','done',1,1,NULL),
      (5,'legacy:5','تمت إعادة إرسال التقرير','2026-01-15T10:00:00Z','a','reply','pending','followup',1,NULL,'{}'),
      (6,'legacy:6','تمت إعادة إرسال التقرير','2026-01-15T10:00:00Z','a','reply','excluded','followup',NULL,NULL,NULL),
      (7,'legacy:7','تمت إعادة إرسال التقرير','2026-01-15T10:00:00Z','a','reply','pending','followup',1,1,NULL);
  `));
  const inbox = [];
  const api = { async send(text) { inbox.push(text); },
    async upload() { assert.fail('opening the review list must not upload'); },
    async card() { assert.fail('opening the review list must not deliver cards'); } };
  await request('/pending مراجعة تسليم', api, 700);
  await request('/pending مراجعة متابعة', api, 701);
  assert.match(inbox[0], /رسالة #3[^\n]+اقتراح: تسليم/u);
  assert.doesNotMatch(inbox[0], /رسالة #2/u);
  assert.match(inbox[1], /رسالة #2[^\n]+اقتراح: متابعة/u);
  assert.doesNotMatch(inbox[1], /رسالة #3/u);
  assert.ok(inbox.every(text => !text.includes('الرابط خربان') && !text.includes('إعادة إرسال')));

  const db = openDb(filename);
  try {
    assert.deepEqual(db.prepare('SELECT outcome,candidate_id FROM messages ORDER BY id').all()
      .map(row => [row.outcome, row.candidate_id]), [
      ['followup', 1], ['done', 1], ['done', 1], ['followup', 1], ['followup', null], ['followup', 1],
    ]);
    assert.deepEqual({ ...db.prepare('SELECT status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=1').get() }, {
      status: 'done', due_at: '2026-01-15T10:00:00Z', last_reply_id: 4, last_reminder_for: '2026-01-15T10:00:00Z',
    });
    assert.equal(db.prepare("SELECT 1 FROM settings WHERE key='export_pending'").get(), undefined);
    assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(key).value, '1');
    db.exec("CREATE TRIGGER no_repeat BEFORE UPDATE OF outcome ON messages BEGIN SELECT RAISE(ABORT,'already migrated'); END;");
  } finally { db.close(); }
  await request('/pending مراجعة تسليم', api, 702);
  assert.match(inbox[2], /رسالة #3[^\n]+اقتراح: تسليم/u);
});

test('a v28 tracker refreshes compound-shortage proposals once and preserves confirmed history', async t => {
  const shortage = 'تقرير الحضور رفعته كامل إلا صفحتين وبدون الختم المطلوب';
  const completed = shortage + ' وبعدين أرسلت تقرير الحضور كامل ومختوم';
  const { filename, request } = fixture(t, db => {
    db.exec(`
      DELETE FROM settings WHERE key='${pendingOutcomeMigrationKey}' AND key<>'pending_reply_outcome_v28';
      INSERT OR IGNORE INTO settings(key,value) VALUES('pending_reply_outcome_v28','1');
      INSERT INTO trainers(id,name) VALUES('a','مدرّب تجريبي');
      INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reply_id,last_reminder_for)
        VALUES(1,'a','تقرير الحضور','done','2026-01-15T10:00:00Z',4,'2026-01-15T10:00:00Z');
    `);
    const insert = db.prepare(`INSERT INTO messages
      (id,message_key,original_text,received_at,trainer_id,type,review,outcome,candidate_id,task_id,draft,card_id,revision)
      VALUES(?,'v28:'||?,?, '2026-01-15T08:00:00Z','a','reply',?,?,1,?,?,?,?)`);
    for (const [id,text,review,outcome,task,draft] of [
      [2,shortage,'pending','done',null,null],
      [3,completed,'pending','followup',null,null],
      [4,shortage,'confirmed','done',1,null],
      [5,shortage,'pending','done',null,'{}'],
      [6,shortage,'excluded','done',null,null],
    ]) insert.run(id,id,text,review,outcome,task,draft,100+id,20+id);
  });
  const messages = [];
  const api = {
    async send(text) { messages.push(text); },
    async card() { assert.fail('refresh must not deliver cards'); },
    async upload() { assert.fail('refresh must not upload'); },
  };
  await request('/pending مراجعة متابعة', api, 802);
  await request('/pending مراجعة تسليم', api, 803);
  assert.match(messages[0], /رسالة #2.+اقتراح: متابعة/u);
  assert.match(messages[1], /رسالة #3.+اقتراح: تسليم/u);
  assert.doesNotMatch(messages[0], /رسالة #[3456]/u);
  assert.doesNotMatch(messages[1], /رسالة #[2456]/u);
  assert.ok(messages.every(text => !text.includes(shortage)));
  const db = openDb(filename);
  try {
    assert.deepEqual(db.prepare('SELECT review,outcome,task_id,candidate_id,revision,card_id FROM messages ORDER BY id').all()
      .map(row => Object.values(row)), [
      ['pending','followup',null,1,22,102], ['pending','done',null,1,23,103],
      ['confirmed','done',1,1,24,104], ['pending','done',null,1,25,105], ['excluded','done',null,1,26,106],
    ]);
    assert.deepEqual({ ...db.prepare('SELECT status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=1').get() },
      { status: 'done', due_at: '2026-01-15T10:00:00Z', last_reply_id: 4, last_reminder_for: '2026-01-15T10:00:00Z' });
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='pending_reply_outcome_v28'").get().value, '1');
    assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(pendingOutcomeMigrationKey).value, '1');
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get(), undefined);
    db.exec("CREATE TRIGGER verify_no_refresh_repeat BEFORE UPDATE OF outcome ON messages BEGIN SELECT RAISE(ABORT,'unexpected repeat'); END;");
  } finally { db.close(); }
  await request('/pending مراجعة متابعة', api, 804);
  assert.match(messages[2], /رسالة #2.+اقتراح: متابعة/u);
});

test('review lists flag stale matching proposals privately without changing saved replies or pagination', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec(`
      INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
      INSERT INTO tasks(id,trainer_id,title,status) VALUES (1,'a','تقرير المتابعة','waiting'),
        (2,'b','تقرير الحضور','waiting');
      INSERT INTO settings(key,value) VALUES ('export_pending','41');
    `);
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome,candidate_id)
      VALUES(?,?,?,?,?,'reply','pending','done',?)`);
    const stale = 'رابط تقرير الحضور انحذف بعدين أرسلت رابط تقرير الحضور الجديد';
    for (let i = 0; i < 21; i++) insert.run(10 + i, 'fixture:' + i, i % 2 === 0 ? stale : 'رفعت التقرير كامل',
      '2026-01-15T08:00:00Z', 'a', 1);
    insert.run(80, 'fixture:80', stale, '2026-01-15T09:00:00Z', 'b', 2);
  });
  const before = () => {
    const db = openDb(filename);
    try {
      return [
        db.prepare('SELECT id,candidate_id,review,outcome FROM messages ORDER BY id').all(),
        db.prepare('SELECT * FROM tasks ORDER BY id').all(),
        db.prepare("SELECT value FROM settings WHERE key='export_pending'").get(),
      ];
    } finally { db.close(); }
  };
  const saved = before(), reports = [];
  const api = { async send(text) { reports.push(text); },
    async upload() { assert.fail('review must not upload'); },
    async card() { assert.fail('review must not open a card'); } };
  const command = '/pending مراجعة تسليم id a';
  await request(command, api, 910);
  assert.match(reports[0], /رسالة #10[^\n]+لا يوجد تكليف مطابق/u);
  assert.doesNotMatch(reports[0], /رسالة #10[^\n]+التكليف المقترح #1/u);
  assert.match(reports[0], /رسالة #11[^\n]+التكليف المقترح #1/u);
  assert.doesNotMatch(reports[0], /رسالة #80|رابط تقرير الحضور|انحذف/u);
  const next = reports[0].match(/^لبقية الردود، انسخ الأمر:\n(\/pending [^\n]+)$/mu)?.[1];
  assert.equal(next, '/pending مراجعة تسليم بعد 29 id a');
  await request(next, api, 911);
  assert.match(reports[1], /رسالة #30[^\n]+لا يوجد تكليف مطابق/u);
  assert.doesNotMatch(reports[1], /رسالة #29/u);
  await request('/pending مراجعة تسليم id b', api, 912);
  assert.match(reports[2], /رسالة #80[^\n]+التكليف المقترح #2/u);
  assert.doesNotMatch(reports[2], /رسالة #10|انحذف/u);
  assert.deepEqual(before(), saved);
});

test('/pending does not repeat a malformed-report notice if its Telegram receipt is lost', async t => {
  const { TelegramSendUnconfirmedError } = require('../src/provider-errors');
  const { filename, request } = fixture(t, db => {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تكليف تجريبي','2026-01-15T11:00:00Z');
      INSERT INTO settings(key,value) VALUES ('pending_report:7:50','{"private":"fixture-only'),
        ('pending_report:7:51','{"pages":[],"next":3}');`);
  });
  const sent = [];
  const api = { async send(text, replyTo) {
    sent.push({ text, replyTo });
    if (sent.length === 1) throw new TelegramSendUnconfirmedError('synthetic missing notice receipt');
  }, async card() { assert.fail('a report request must not refresh cards'); },
  async upload() { assert.fail('a report request must not export'); } };
  const command = '/pending متأخر id a';
  await assert.rejects(request(command, api, 50), /synthetic missing notice receipt/u);
  // Each request reopens its SQLite tracker, so this checks persisted replay behavior.
  await request(command, api, 50);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /أرسل الأمر نفسه كرسالة جديدة/u);
  assert.doesNotMatch(sent[0].text, /fixture-only|تكليف تجريبي/u);

  await assert.rejects(request(command, {
    async send() { throw new ProviderRequestError('Telegram sendMessage', 429); },
  }, 51), /HTTP 429/u);
  const db = openDb(filename);
  try {
    const get = db.prepare('SELECT value FROM settings WHERE key=?');
    assert.deepEqual(JSON.parse(get.get('pending_report:7:50').value), { recoveryNotice: 'unconfirmed' });
    assert.deepEqual(JSON.parse(get.get('pending_report:7:51').value), { recoveryNotice: 'retry' });
  } finally { db.close(); }
  await request(command, api, 51);
  await request(command, api, 51);
  await request(command, api, 52);
  assert.deepEqual(sent.map(({ replyTo }) => replyTo), [50, 51, 52]);
  assert.match(sent[1].text, /أرسل الأمر نفسه كرسالة جديدة/u);
  assert.match(sent[2].text, /تكليف تجريبي[^\n]+#1/u);
});

test('/pending saves only the unsent suffix and keeps full receipt counts across reopen', async t => {
  const { TelegramSendUnconfirmedError } = require('../src/provider-errors');
  const { filename, request } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES('a','أحمد')");
    const add = db.prepare("INSERT INTO tasks(id,trainer_id,title) VALUES(?,'a',?)");
    for (const [i, title] of ['accepted-only marker', 'retry-only marker', 'last-page marker'].entries()) {
      add.run(i + 1, title + ' 📌'.repeat(2100));
    }
  });
  const state = id => {
    const db = openDb(filename);
    try {
      return JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get('pending_report:7:' + id).value);
    } finally { db.close(); }
  };
  const sent = [];
  const rejectSecond = { async send(text) {
    if (text.includes('retry-only marker')) throw new ProviderRequestError('Telegram sendMessage', 429);
    sent.push(text);
  } };
  await assert.rejects(request('/pending', rejectSecond, 70), /HTTP 429/u);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /accepted-only marker/u);
  const saved = state(70);
  assert.equal(saved.confirmedPrefix, 1);
  assert.equal(saved.next, 0);
  assert.equal(saved.pages.length, 2);
  assert.match(saved.pages[0], /retry-only marker/u);
  assert.match(saved.pages[1], /last-page marker/u);
  assert.doesNotMatch(JSON.stringify(saved), /accepted-only marker/u);

  const loseLast = { async send(text) {
    sent.push(text);
    if (text.includes('last-page marker')) throw new TelegramSendUnconfirmedError('synthetic missing page receipt');
  } };
  await assert.rejects(request('/pending', loseLast, 70), /synthetic missing page receipt/u);
  assert.deepEqual(state(70), { unconfirmed: true, confirmed: 2, total: 3 });
  await request('/pending', loseLast, 70);
  assert.equal(sent.length, 3);
  assert.match(sent[1], /retry-only marker/u);
  assert.match(sent[2], /last-page marker/u);

  const fresh = [];
  await request('/pending', { async send(text) { fresh.push(text); } }, 71);
  assert.deepEqual(fresh, sent);
  assert.deepEqual(state(71), {});
});

for (const [priorVersion, accessReport, draftReport] of [
  [1, 'الرابط اللي بعثته صار شغال', 'رجّعت صلاحية الرابط اللي بعثته'],
  [2, 'رفعت التقرير، بس الرابط بيفتحش', 'الرابط اللي بعثته بيفتحش'],
  [3, 'رفعت التقرير، رابط التقرير خربان', 'رفعت التقرير، رابط العرض ما بيفتح'],
  [4, 'رفعت التقرير، الرابط اللي بعثته خربان', 'رفعت التقرير، الملف الذي أرسلته تالف'],
  [5, 'رفعت التقرير، بس الملف تالف عند المستلمين', 'رفعت التقرير، الرابط خربان لدى المستلمين'],
  [6, 'رفعت تقرير الحضور، والرابط الخاص بتقرير الحضور خربان', 'رفعت تقرير المتابعة بس ملف تقرير المتابعة مقفول'],
  [7, 'تقرير الحضور انبعت، والرابط الخاص بتقرير الحضور خربان', 'تقرير المتابعة انرفع بس ملف تقرير المتابعة تالف عند المستلمين'],
  [8, 'تقرير الحضور انبعت ورابط تقرير الحضور خربان', 'الفيديو انرفع والرابط خربان'],
  [9, 'رفعت التقرير ورابط التقرير ما بيفتح', 'رفعت التقرير ورابط الفيديو ما بيفتح'],
  [10, 'رفعت التقرير، بس الرابط بيطلب صلاحية', 'رفعت التقرير، بس الرابط يطلب صلاحية الوصول'],
  [11, 'رفعت الفيديو الثاني، بس رابط الفيديو الثاني تالف', 'رفعت الفيديو الأول، بس رابط الفيديو الأول بيطلب صلاحية'],
  [12, 'رفعت الفيديو الثاني، بس رابط الفيديو الثاني ما بيفتح', 'رفعت الفيديو الثاني ورابط التقرير لا يعمل'],
  [13, 'رفعت التقرير، بس الرابط بيطلع طلب وصول', 'رفعت التقرير، بس الرابط بيظهر طلب إذن الوصول'],
  [14, 'رفعت التقرير، بس الرابط بيطلع الوصول مرفوض', 'رفعت التقرير، بس الرابط بيظهر الوصول مرفوض'],
  [15, 'رفعت التقرير، بس الرابط بيظهر "الوصول مرفوض"', 'رفعت التقرير، الرابط بيطلع «طلب وصول»'],
  [16, 'رفعت التقرير، الرابط بيظهر: «الوصول مرفوض»', 'رفعت التقرير، الرابط بيظهر: طلب وصول'],
  [17, 'رفعت التقرير، بس الرابط بيطلع “Access denied”', 'رفعت التقرير، الرابط بيظهر: “You need access”'],
  [18, 'عدلت صلاحية رابط التقرير وبعدين أعدت إرسال التقرير بكرا', 'عدلت صلاحية ملف الفيديو وبعدين أعدت إرسال الفيديو بكرا'],
  [19, 'رابط التقرير اللي بعثته صار شغال', 'ملف الفيديو اللي رفعته صار يفتح وبعدين أعدت إرسال الفيديو بكرا'],
  [20, 'ملف الفيديو اللي رفعته تالف', 'رابط التقرير اللي بعثته خربان'],
  [21, 'رفعت التقرير، الرابط بيظهر «الوصول مرفوض.»', 'رفعت التقرير، الرابط بيظهر: «طلب وصول!»'],
  [22, 'ملف الفيديو الأول اللي رفعته تالف', 'رابط الفيديو الأول اللي بعثته صار شغال، وبعدين أعدت إرسال الفيديو الأول بكرا'],
  [23, 'عدلت صلاحية رابط الفيديو الثاني وبعدين أعدت إرسال الفيديو الثاني بكرا', 'عدلت صلاحية ملف الفيديو الأول وبعدين أعدت إرسال الفيديو الأول بكرا'],
  [24, 'رفعت التقرير، بس الرابط غير متاح عند المستلمين', 'رفعت التقرير، الرابط غير متاح لدى المستلمين'],
  [25, 'رفعت التقرير، بس الرابط المستلمين ما عندهم صلاحية', 'رفعت التقرير، بس رابط الفيديو الثاني ما عند المستلمين صلاحية'],
  [26, 'رفعت التقرير، بس الرابط بيظهر “You do not have permission”', 'رفعت التقرير، الرابط بيظهر “You don’t have permission”'],
]) test(`upgrading a v${priorVersion} tracker corrects only unconfirmed access proposals`, async t => {
  const { filename, request } = fixture(t, db => db.exec(`
    DELETE FROM settings WHERE key='${pendingOutcomeMigrationKey}';
    INSERT OR IGNORE INTO settings(key,value) VALUES('pending_reply_outcome_v${priorVersion}','1');
    INSERT INTO trainers(id,name) VALUES('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reply_id)
      VALUES(1,'a','تقرير تجريبي','waiting','2026-01-15T10:00:00Z',NULL),
            (99,'a','تقرير مؤكد','done','2026-01-15T10:00:00Z',4);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
      VALUES(99,'sample-v1:99','ارفع التقرير','2026-01-15T07:00:00Z','a','request','recorded',99);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome,candidate_id,task_id,draft,revision)
      VALUES
      (2,'sample-v1:2','${accessReport}','2026-01-15T08:00:00Z','a','reply','pending','${[9, 12, 25].includes(priorVersion) ? 'followup' : 'done'}',1,NULL,NULL,5),
      (3,'sample-v1:3','رفعت التقرير والرابط شغال','2026-01-15T09:00:00Z','a','reply','pending','done',1,NULL,NULL,6),
      (4,'sample-v1:4','${accessReport}','2026-01-15T09:00:00Z','a','reply','confirmed','done',NULL,99,NULL,7),
      (5,'sample-v1:5','${draftReport}','2026-01-15T09:00:00Z','a','reply','pending','${[9, 12, 25].includes(priorVersion) ? 'followup' : 'done'}',1,NULL,'{}',8),
      (6,'sample-v1:6','الملف اللي أرسلته صار يفتح','2026-01-15T09:00:00Z','a','unknown','pending',NULL,NULL,NULL,NULL,9),
      (7,'sample-v1:7','الرابط اللي بعثته صار شغال','2026-01-15T09:00:00Z','a','reply','excluded',NULL,NULL,NULL,NULL,10),
      (8,'sample-v1:8','رفعت التقرير، رابط العرض ما بيفتح','2026-01-15T09:00:00Z','a','reply','pending','${priorVersion >= 4 ? 'done' : 'followup'}',1,NULL,NULL,11),
      (9,'sample-v1:9','رفعت التقرير ورابط الفيديو ما بيفتح','2026-01-15T09:00:00Z','a','reply','pending','${priorVersion >= 10 ? 'done' : 'followup'}',1,NULL,NULL,12),
      (10,'sample-v1:10','الرابط بيطلب صلاحية','2026-01-15T09:00:00Z','a','unknown','pending',NULL,NULL,NULL,NULL,13),
      (11,'sample-v1:11','رفعت التقرير، بس رابط الفيديو الثاني ما بيفتح','2026-01-15T09:00:00Z','a','reply','pending','${priorVersion >= 13 ? 'done' : 'followup'}',1,NULL,NULL,14),
      (12,'sample-v1:12','الرابط بيطلع طلب وصول','2026-01-15T09:00:00Z','a','unknown','pending',NULL,NULL,NULL,NULL,15),
      (13,'sample-v1:13','الرابط بيظهر الوصول مرفوض','2026-01-15T09:00:00Z','a','unknown','pending',NULL,NULL,NULL,NULL,16),
      (14,'sample-v1:14','الرابط بيظهر «الوصول مرفوض»','2026-01-15T09:00:00Z','a','unknown','pending',NULL,NULL,NULL,NULL,17),
      (15,'sample-v1:15','الرابط بيظهر: طلب وصول','2026-01-15T09:00:00Z','a','unknown','pending',NULL,NULL,NULL,NULL,18),
      (16,'sample-v1:16','الرابط بيطلع “Access denied”','2026-01-15T09:00:00Z','a','unknown','pending',NULL,NULL,NULL,NULL,19),
      (17,'sample-v1:17','عدلت صلاحية رابط التقرير','2026-01-15T09:00:00Z','a','unknown','pending',NULL,NULL,NULL,NULL,20),
      (18,'sample-v1:18','رابط التقرير اللي بعثته صار شغال','2026-01-15T09:00:00Z','a','unknown','pending',NULL,NULL,NULL,NULL,21),
      (19,'sample-v1:19','رابط التقرير اللي بعثته خربان','2026-01-15T09:00:00Z','a','unknown','pending',NULL,NULL,NULL,NULL,22),
      (20,'sample-v1:20','رفعت التقرير، بس رابط الفيديو الثاني ما عند المستلمين صلاحية','2026-01-15T09:00:00Z','a','reply','pending','followup',1,NULL,NULL,23);
  `));
  const sent = [];
  const api = {
    async send(text) { sent.push(text); },
    async card() { assert.fail('listing proposals must not send cards'); },
    async upload() { assert.fail('listing proposals must not upload'); },
  };
  await request('/pending مراجعة متابعة', api, 751);
  await request('/pending مراجعة تسليم', api, 752);
  assert.match(sent[0], /رسالة #2[^\n]+اقتراح: متابعة/u);
  assert.doesNotMatch(sent[1], /رسالة #2(?!\d)/u);
  assert.match(sent[1], /رسالة #3[^\n]+اقتراح: تسليم/u);
  assert.match(sent[1], /رسالة #8[^\n]+اقتراح: تسليم/u);
  assert.match(sent[1], /رسالة #9[^\n]+اقتراح: تسليم/u);
  assert.match(sent[1], /رسالة #11[^\n]+اقتراح: تسليم/u);
  assert.match(sent[1], /رسالة #20[^\n]+اقتراح: تسليم/u);
  assert.doesNotMatch(sent[0], /رسالة #20(?!\d)/u);
  assert.doesNotMatch(sent[0], /رسالة #8/u);
  assert.doesNotMatch(sent[0], /رسالة #9/u);
  assert.ok(sent.every(text => !text.includes(accessReport)));
  const db = openDb(filename);
  try {
    const rows = db.prepare('SELECT type,review,outcome,candidate_id,task_id,revision FROM messages WHERE id<99 ORDER BY id').all();
    assert.deepEqual(rows.map(row => [row.type, row.review, row.outcome, row.candidate_id, row.task_id, row.revision]), [
      ['reply', 'pending', 'followup', 1, null, 5],
      ['reply', 'pending', 'done', 1, null, 6],
      ['reply', 'confirmed', 'done', null, 99, 7],
      ['reply', 'pending', [9, 12, 25].includes(priorVersion) ? 'followup' : 'done', 1, null, 8],
      ['unknown', 'pending', null, null, null, 9],
      ['reply', 'excluded', null, null, null, 10],
      ['reply', 'pending', 'done', 1, null, 11],
      ['reply', 'pending', 'done', 1, null, 12],
      ['unknown', 'pending', null, null, null, 13],
      ['reply', 'pending', 'done', 1, null, 14],
      ['unknown', 'pending', null, null, null, 15],
      ['unknown', 'pending', null, null, null, 16],
      ['unknown', 'pending', null, null, null, 17],
      ['unknown', 'pending', null, null, null, 18],
      ['unknown', 'pending', null, null, null, 19],
      ['unknown', 'pending', null, null, null, 20],
      ['unknown', 'pending', null, null, null, 21],
      ['unknown', 'pending', null, null, null, 22],
      ['reply', 'pending', 'done', 1, null, 23],
    ]);
    assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(pendingOutcomeMigrationKey).value, '1');
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get(), undefined);
    assert.equal(db.prepare("SELECT status FROM tasks WHERE id=1").get().status, 'waiting');
  } finally { db.close(); }
});

test('the private deadline choice list shows clarification reasons without changing saved reminders', async t => {
  const anchor = '2026-01-15T12:00:00Z';
  const conflict = parseDue('أرسل التقرير الثلاثاء (١ كانون الثاني ٢٠٢٧) الساعة ١٧:٠٠', anchor).draft;
  const incomplete = parseDue('أرسل التقرير الجمعة (١/١) الساعة ١٧:٠٠', anchor).draft;
  const ordinary = parseDue('بكرا الساعة ٥', anchor).draft;
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة')");
    const insert = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,last_reminder_for) VALUES (?,?,?,?,?,?)');
    const old = '2026-01-15T14:30:00Z';
    insert.run(1, 'a', 'تقرير الحضور', old, JSON.stringify(conflict), old);
    insert.run(2, 'a', 'تقرير الأداء', null, JSON.stringify(ordinary), null);
    insert.run(3, 'b', 'تكليف مدرب آخر', null, JSON.stringify(incomplete), null);
    insert.run(4, 'a', 'تكليف بمسودة تالفة', null, JSON.stringify({ ...conflict, weekdayReview: 'true' }), null);
    insert.run(5, 'a', 'تقرير المراجعة', old, JSON.stringify(incomplete), old);
    insert.run(6, 'a', 'تكليف آخر بمسودة تالفة', null, JSON.stringify({ ...incomplete, yearReview: 'true' }), null);
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshot(), inbox = [];
  const api = { async send(text) { inbox.push(text); },
    async card() { assert.fail('the list must not edit a card'); },
    async upload() { assert.fail('the list must not upload'); } };
  const command = '/pending توضيح الموعد #أحمد';
  await request(command, api, 75, 99);
  await request(command, api, 75, 7, 'group');
  assert.deepEqual(inbox, []);
  await request(command, api, 75);
  assert.equal(inbox.length, 1);
  assert.match(inbox[0], /تقرير الحضور[^\n]+2026-01-15 16:30[^\n]+اسم اليوم لا يطابق التاريخ · #1 · رابط الطلب غير صالح/u);
  assert.match(inbox[0], /تقرير الأداء[^\n]+موعد بانتظار التحديد · #2 · رابط الطلب غير صالح/u);
  assert.match(inbox[0], /تقرير المراجعة[^\n]+2026-01-15 16:30[^\n]+السنة غير واضحة · #5 · رابط الطلب غير صالح/u);
  assert.doesNotMatch(inbox[0], /\/task [346]|weekdayReview|yearReview|كانون الثاني|2027-01-01|الثلاثاء|١\/١/u);
  assert.ok(inbox[0].length <= 4096);
  await request('/pending #أحمد', api, 76);
  assert.doesNotMatch(inbox[1], /اسم اليوم لا يطابق التاريخ|السنة غير واضحة/u);
  assert.deepEqual(snapshot(), before);
});

test('the private grouped KPI list shows only saved unsynced bundles and can reopen one card', async t => {
  const grouped = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪\nتقييم جودة التلاخيص للأسبوع الأول شهر ٢٠٢٧-٠١: ٩٠٪';
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة')");
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft,card_id)
      VALUES (?,?,?,'2026-01-15T11:30:00Z',?,'note',?,?,?)`);
    const add = (id, text, trainer = 'a', review = 'pending', draft = null) =>
      insert.run(id, 'fixture:group:' + id, text, trainer, review, draft, 1000 + id);
    add(1, grouped);
    add(2, grouped, 'b');
    add(3, grouped, 'a', 'recorded');
    add(4, grouped, 'a', 'pending', '{}');
    add(5, grouped.split('\n')[0] + '\nملاحظة خاصة', null);
    add(6, grouped, null);
    for (let id = 10; id < 30; id++) add(id, grouped);
  });
  const state = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT id, original_text, review, draft FROM messages ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = state(), sent = [], cards = [];
  const api = { async send(text) { sent.push(text); },
    async card(id, view) { cards.push({ id, view }); return id; },
    async upload() { assert.fail('list and lookup must not upload'); } };
  const command = '/pending تقييمات مجمعة';
  await request(command, api, 83, 99);
  await request(command, api, 83, 7, 'group');
  await request('/kpigroup 1', api, 83, 99);
  assert.deepEqual([sent, cards], [[], []]);
  await request(command + ' #أحمد', api, 83);
  assert.match(sent[0], /\/kpigroup 1\b/u);
  assert.match(sent[0], /\/pending تقييمات مجمعة بعد 28 id a/u);
  assert.doesNotMatch(sent[0], /\/kpigroup [2-6]\b|\/kpigroup 29\b|جودة الشرح|٨٠٪|٢٠٢٦-١٢/u);
  assert.equal(cards.length, 0);
  await request(command + ' بعد ٢٨ id a', api, 84);
  assert.match(sent[1], /\/kpigroup 29\b/u);
  assert.doesNotMatch(sent[1], /\/kpigroup 28\b/u);
  await request(command + ' بعد ٢٩ id a', api, 85);
  assert.match(sent[2], /لا توجد تقييمات مجمّعة/u);
  await request('/kpigroup 3', api, 86);
  assert.match(sent[3], /لم أجد رسالة تقييمات مجمّعة/u);
  await request('/kpigroup ١', api, 87);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 1001);
  assert.match(cards[0].view.text, /حوّل كل تقييم في رسالة منفصلة/u);
  assert.deepEqual(state(), before);
});

test('/sync points to grouped KPI archives only for the relevant scope without showing their contents', async t => {
  const combined = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪\nتقييم جودة التلاخيص للأسبوع الأول شهر ٢٠٢٧-٠١: ٩٠٪';
  const trainers = [{ id: 'a', name: 'أحمد', alias: 'أحمد' }, { id: 'b', name: 'سارة', alias: 'سارة' }];
  const { options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة')");
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft)
      VALUES (?,?,?,'2026-01-15T11:30:00Z',?,'note',?,?)`);
    insert.run(10, 'archive:held', combined, 'a', 'pending', null);
    insert.run(20, 'archive:recorded', combined, 'b', 'recorded', null);
    insert.run(21, 'archive:editing', combined, 'b', 'pending', '{}');
    insert.run(22, 'archive:single', combined.split('\n')[0] + '\nملاحظة تجريبية', 'b', 'pending', null);
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM messages ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshot(), replies = [];
  const api = { async send(text) { replies.push(text); },
    async card() { assert.fail('/sync must not open cards'); },
    async upload() { assert.fail('/sync must not upload'); } };
  const request = (text, message_id, sender = 7, type = 'private') => run({ ...options, trainers, api,
    update: { message: { message_id, text, from: { id: sender }, chat: { id: 7, type } } } });
  await request('/sync', 91, 99);
  await request('/sync', 91, 7, 'group');
  assert.equal(replies.length, 0);
  await request('/sync', 91);
  await request('/sync #أحمد', 92);
  await request('/sync #سارة', 93);
  await request('/sync ٢٠٢٦-١٢ #أحمد', 94);
  assert.match(replies[0], /رسائل تقييم مجمّعة لم تُزامَن كرسالة واحدة · \/pending تقييمات مجمعة/u);
  assert.match(replies[1], /\/pending تقييمات مجمعة id a/u);
  assert.doesNotMatch(replies[2], /\/pending تقييمات مجمعة/u);
  assert.doesNotMatch(replies[3], /\/pending تقييمات مجمعة/u);
  for (const reply of replies) assert.doesNotMatch(reply, /جودة الشرح|جودة التلاخيص|٨٠٪|٩٠٪|ملاحظة تجريبية|\/kpigroup/u);
  assert.deepEqual(snapshot(), before);
});

test('coordinator can dismiss and restore one archived KPI group without syncing or changing the original', async t => {
  const text = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪\nتقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١: ٩٠٪';
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد')");
    db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,card_id,revision)
      VALUES (44,'group:44',?,'2026-01-15T11:30:00Z','a','note','pending',1044,1)`).run(text);
    db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')");
  });
  const archived = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT original_text,type,review,trainer_id FROM messages WHERE id=44').get(); }
    finally { db.close(); }
  };
  const before = archived(), inbox = [], cards = [];
  const api = { async send(text) { inbox.push(text); }, async answer() {},
    async card(id, card) { assert.equal(id, 1044); cards.push(card); return id; },
    async upload() { assert.fail('dismissing a list entry must not upload'); },
    sheets: { async read() { assert.fail('no Sheets reads'); }, async write() { assert.fail('no Sheets writes'); } } };
  const tap = (id, data, sender = 7, type = 'private') => run({ ...options, api,
    update: { callback_query: { id, data, from: { id: sender },
      message: { message_id: 1044, chat: { id: 7, type } } } } });
  const button = label => cards.at(-1)?.reply_markup?.inline_keyboard.flat().find(item => item.text === label)?.callback_data;
  await request('/kpigroup 44', api, 80);
  const dismiss = button('تم فصل التقييمات');
  assert.ok(dismiss);
  await tap('other-sender', dismiss, 99);
  await tap('from-group', dismiss, 7, 'group');
  await request('/pending تقييمات مجمعة', api, 81);
  assert.match(inbox.at(-1), /\/kpigroup 44/u);
  await tap('approved', dismiss);
  assert.match(cards.at(-1).text, /أُخرجت من القائمة دون مزامنة الرسالة الأصلية/u);
  await request('/pending تقييمات مجمعة', api, 82);
  assert.doesNotMatch(inbox.at(-1), /\/kpigroup 44/u);
  await request('/sync', api, 83);
  assert.doesNotMatch(inbox.at(-1), /\/pending تقييمات مجمعة/u);
  await request('/kpigroup 44', api, 84);
  const restore = button('إرجاع إلى قائمة التقييمات المجمّعة');
  assert.ok(restore);
  await tap('restore', restore);
  await tap('stale-dismiss', dismiss);
  await request('/pending تقييمات مجمعة', api, 85);
  assert.match(inbox.at(-1), /\/kpigroup 44/u);
  assert.deepEqual(archived(), before);
});

for (const staged of [false, true]) test(`a real trainer change expires a KPI dismissal even after switching back (draft=${staged})`, async t => {
  const { handleUpdate } = require('../src/bot');
  const { stageCorrection } = require('../src/corrections');
  const text = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪\nتقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١: ٩٠٪';
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة')");
    db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,card_id,revision)
      VALUES (44,'group:44',?,'2026-01-15T11:30:00Z','a','note','pending',1044,1)`).run(text);
  });
  const config = { chatId: 7, coordinatorId: 7 };
  const date = new Date('2026-01-15T12:00:00Z'), chat = { id: 7, type: 'private' }, from = { id: 7 };
  const read = fn => {
    const db = openDb(filename);
    try { return fn(db); } finally { db.close(); }
  };
  const inbox = [], cards = [];
  const api = { async send(text) { inbox.push(text); }, async answer() {},
    async card(id, view) { assert.equal(id, 1044); cards.push(view); return id; } };
  const act = async update => {
    const db = openDb(filename);
    try { await handleUpdate(db, update, config, api, date); } finally { db.close(); }
  };
  const button = label => cards.at(-1).reply_markup.inline_keyboard.flat().find(item => item.text === label).callback_data;
  const click = (id, data) => act({ callback_query: { id, data, from, message: { chat, message_id: 1044 } } });
  await request('/kpigroup 44', api, 80);
  await click('dismiss', button('تم فصل التقييمات'));
  await request('/pending تقييمات مجمعة id a', api, 81);
  assert.doesNotMatch(inbox.at(-1), /\/kpigroup 44/u);
  const transfer = async (id, trainer, alias) => {
    if (staged) {
      read(db => stageCorrection(db, 44, { trainer_id: trainer }));
      await request('/correction 44', api, 90 + id);
      await click('apply-' + id, button('تأكيد التعديل'));
    } else {
      await act({ message: { chat, from, message_id: 90 + id, text: '#' + alias,
        reply_to_message: { message_id: 1044 } } });
    }
  };
  await transfer(1, 'b', 'سارة');
  await request('/pending تقييمات مجمعة id b', api, 82);
  assert.match(inbox.at(-1), /\/kpigroup 44/u);
  await transfer(2, 'a', 'أحمد');
  await request('/pending تقييمات مجمعة id a', api, 83);
  assert.match(inbox.at(-1), /\/kpigroup 44/u, 'returning to the former trainer must not revive the old dismissal');
  assert.equal(read(db => db.prepare("SELECT value FROM settings WHERE key='grouped_kpi_ack:44'").get()), undefined);
  assert.deepEqual({ ...read(db => db.prepare('SELECT original_text, trainer_id, type, review FROM messages WHERE id=44').get()) },
    { original_text: text, trainer_id: 'a', type: 'note', review: 'pending' });
});

test('/kpicard privately reopens a recorded KPI without changing its revision, score or hold', async t => {
  const { kpiHoldContext } = require('../src/trainer-sheet-data');
  const { kpiHoldKey } = require('../src/kpi-hold-receipt');
  const score = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد')");
    const insert = db.prepare(`INSERT INTO messages
      (id,message_key,original_text,original_at,received_at,trainer_id,type,review,draft,revision,card_id)
      VALUES (?,?,?,'unreadable','unreadable',?,'note',?,?,5,?)`);
    insert.run(41, 'fixture:score', score, 'a', 'recorded', null, 141);
    insert.run(42, 'fixture:ordinary', 'ملاحظة تجريبية خاصة', 'a', 'recorded', null, 142);
    insert.run(43, 'fixture:pending', score, 'a', 'pending', null, 143);
    insert.run(44, 'fixture:draft', score, 'a', 'recorded', '{}', 144);
    insert.run(45, 'fixture:no-trainer', score, null, 'recorded', null, 145);
    insert.run(46, 'fixture:bad-score', score.replace('٨٠', '١٨٠'), 'a', 'recorded', null, 146);
    insert.run(47, 'fixture:no-card', score.replace('٨٠', '٥٠'), 'a', 'recorded', null, null);
    insert.run(48, 'fixture:lost-card', score.replace('٨٠', '٦٠'), 'a', 'recorded', null, 148);
    const hold = { binding: kpiHoldContext(db, 41).binding, held: true, version: '1'.repeat(16) };
    const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    set.run(kpiHoldKey(41), JSON.stringify(hold));
    set.run('export_pending', '1');
  });
  options.trainers = [{ id: 'a', name: 'أحمد', alias: 'أحمد', google_sheets: { '2026-12': 'synthetic-kpi-file' } }];
  const snapshot = () => {
    const db = openDb(filename);
    try {
      return {
        archive: db.prepare(`SELECT id,message_key,original_text,original_at,received_at,trainer_id,
          type,review,draft,revision FROM messages ORDER BY id`).all(),
        tasks: db.prepare('SELECT * FROM tasks').all(),
        settings: db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'kpicard_lookup:*' ORDER BY key").all(),
      };
    } finally { db.close(); }
  };
  const original = snapshot(), notices = [], cards = [];
  const api = {
    async send(text, replyTo) { notices.push({ text, replyTo }); },
    async card(id, view, beforeReplacement) {
      cards.push({ id, view });
      if (id === 148) { beforeReplacement(); return 248; }
      return id ?? 247;
    },
    async upload() { assert.fail('lookup must not run exports'); },
    get sheets() { assert.fail('lookup must not run worksheet sync'); },
  };

  await request('/kpicard ٤١', api, 80, 99);
  await request('/kpicard ٤١', api, 80, 7, 'group');
  assert.deepEqual([notices, cards], [[], []]);
  for (const [i, id] of [42, 43, 44, 45, 46, 999].entries()) {
    await request('/kpicard ' + id, api, 81 + i);
    assert.match(notices.at(-1)?.text, /لم أجد ملاحظة تقييم مسجّلة متاحة بهذا الرقم/u);
  }
  await request('/kpicard -1', api, 89);
  assert.match(notices.at(-1)?.text, /مثل \/kpicard 42/u);
  assert.deepEqual(cards, []);
  assert.ok(notices.every(({ text }) => !/ملاحظة تجريبية خاصة|٨٠٪|جودة الشرح/u.test(text)));

  await request('/kpicard ٤١', api, 90);
  await request('/kpicard ٤١', api, 90); // Exact command replay.
  assert.deepEqual(notices.at(-1), { text: 'بطاقة التقييم #41', replyTo: 141 });
  assert.equal(cards.length, 1);
  assert.match(cards[0].view.text, /استُثني هذا التقييم/u);
  await request('/kpicard #۴۷', api, 91);
  assert.match(cards[1].view.text, /٢٠٢٦-١٢|2026-12/u);
  assert.equal(cards[1].id, null);
  await run({ ...options, api, update: { message: { message_id: 92, chat: { id: 7, type: 'private' },
    from: { id: 7 }, reply_to_message: { message_id: 142 }, text: '/kpicard 48' } } });
  assert.equal(cards[2].id, 148);
  assert.deepEqual(snapshot(), original);
  const db = openDb(filename);
  try {
    assert.deepEqual(db.prepare('SELECT card_id FROM messages WHERE id IN (47,48) ORDER BY id').all().map(x => x.card_id),
      [247, 248]);
  } finally { db.close(); }
});

test('/kpiholds privately pages through matching confirmed exclusions without running sync', async t => {
  const { kpiHoldContext } = require('../src/trainer-sheet-data');
  const { kpiHoldKey } = require('../src/kpi-hold-receipt');
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة')");
    const insert = db.prepare(`INSERT INTO messages
      (id,message_key,original_text,received_at,trainer_id,type,review)
      VALUES (?, ?, ?, 'fixture invalid date', ?, 'note', 'recorded')`);
    const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    const add = (id, trainer = 'a', month = '2026-12', held = true, stale = false) => {
      insert.run(id, 'private-source-' + id, `تقييم جودة الشرح للأسبوع ٤ شهر ${month}: ٧٦٪\nتعليق تجريبي خاص`, trainer);
      const { binding } = kpiHoldContext(db, id);
      set.run(kpiHoldKey(id), JSON.stringify({ held, binding: stale ? 'f'.repeat(64) : binding, version: 'a'.repeat(16) }));
    };
    for (let id = 21; id <= 33; id++) add(id);
    add(34, 'a', '2026-12', false);
    add(35, 'a', '2026-12', true, true);
    add(36, 'a', '2026-11');
    add(37, 'b');
    set.run('export_pending', '1');
  });
  options.trainers = [
    { id: 'a', name: 'أحمد', alias: 'أحمد', google_sheets: { '2026-12': 'private-workbook' } },
    { id: 'b', name: 'سارة', alias: 'سارة' },
  ];
  const snapshot = () => {
    const db = openDb(filename);
    try { return [db.prepare('SELECT * FROM messages ORDER BY id').all(),
      db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'kpi_holds_report:*' AND key NOT GLOB 'sync_report:*' ORDER BY key").all()]; }
    finally { db.close(); }
  };
  const before = snapshot(), replies = [];
  const api = {
    async send(text, replyTo) { replies.push({ text, replyTo }); },
    async card() { assert.fail('report must not send a card'); },
    async upload() { assert.fail('report must not upload'); },
    get sheets() { assert.fail('report must not run worksheet sync'); },
  };
  const first = '/kpiholds ٢٠٢٦-١٢ #أحمد';
  await request(first, api, 170, 99);
  await request(first, api, 170, 7, 'group');
  assert.deepEqual(replies, []);
  await request(first, api, 170);
  await request(first, api, 170);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].replyTo, 170);
  const ids = text => [...text.matchAll(/\/kpicard (\d+)/gu)].map(x => Number(x[1]));
  assert.deepEqual(ids(replies[0].text), [33, 32, 31, 30, 29, 28, 27, 26, 25, 24]);
  const next = replies[0].text.match(/\/kpiholds 2026-12 id a قبل 24/u)?.[0];
  assert.ok(next, 'the continuation must preserve the selected trainer and month');
  await request(next.replace('24', '٢٤'), api, 171);
  assert.deepEqual(ids(replies[1].text), [23, 22, 21]);
  assert.doesNotMatch(replies[1].text, /قبل/u);
  for (const [index, text] of [
    first.replace(' ', '\n'),
    first.replace(' #', '\u2028#'),
    next.replace(' قبل ', '\tقبل\r\n'),
    next.replace(' 24', '\u0085٢٤'),
  ].entries()) {
    await request(text, api, 177 + index);
    assert.equal(replies.at(-1).replyTo, 177 + index);
    assert.match(replies.at(-1).text, /^اكتب أمر \/kpiholds وفلاتره في سطر واحد/u);
    assert.doesNotMatch(replies.at(-1).text, /استثناءات تقييم فعّالة|\/kpicard|أحمد|سارة/u);
  }
  const horizontal = next.replace(' 24', '\t\u00a0۲۴');
  await request(horizontal, api, 181);
  assert.deepEqual(ids(replies.at(-1).text), [23, 22, 21]);
  await request('/kpiholds 2026-11 id a', api, 172);
  assert.match(replies.at(-1).text, /2026-11 · الملف غير مرتبط · \/kpicard 36 · \/kpihold 36 clear/u);
  await request('/kpiholds 2026-12 id unknown', api, 173);
  assert.match(replies.at(-1).text, /لم أجد مدرّبًا/u);
  await request('/kpiholds قبل 9007199254740992', api, 174);
  assert.match(replies.at(-1).text, /استخدم \/kpiholds/u);
  await request('/kpiholds 2026-12 id a قبل 21', api, 175);
  assert.match(replies.at(-1).text, /لا توجد استثناءات تقييم فعّالة/u);
  assert.match(replies.at(-1).text, /بداية القائمة: \/kpiholds 2026-12 id a$/u);

  // Changing trainers while retaining an old cursor must not silently
  // hide the newer hold of the selected trainer. Never name its owner.
  for (const [index, input] of ['/kpiholds 2026-12 id b قبل 24', '/kpiholds ٢٠٢٦-١٢ #سارة قبل ٢٤'].entries()) {
    const id = 187 + index;
    await request(input, api, id);
    const warning = replies.at(-1).text;
    assert.match(warning, /^رقم المتابعة لا يخصّ المدرّب المحدّد/u);
    assert.equal(warning.split('\n').at(-1), '/kpiholds 2026-12 id b');
    assert.doesNotMatch(warning, /أحمد|سارة|\/kpicard|قبل 24|لا توجد استثناءات/u);
    const length = replies.length;
    await request(input, api, id);
    assert.equal(replies.length, length);
  }
  await request('/kpiholds 2026-12 id b', api, 189);
  assert.deepEqual(ids(replies.at(-1).text), [37]);
  await request('/kpiholds 2026-12 قبل 24', api, 190);
  assert.deepEqual(ids(replies.at(-1).text), [23, 22, 21], 'global numeric cursor keeps its meaning');
  assert.match(replies.at(-1).text, /بداية القائمة: \/kpiholds 2026-12$/u);
  await request('/kpiholds 2026-12 id b قبل 1000', api, 191);
  assert.deepEqual(ids(replies.at(-1).text), [37], 'unknown numeric cutoffs remain usable');
  await request('/kpiholds 2026-12 id a قبل 36', api, 192);
  assert.deepEqual(ids(replies.at(-1).text), [33, 32, 31, 30, 29, 28, 27, 26, 25, 24], 'same-trainer old cutoffs remain usable');
  await request('/sync 2026-12 id a', api, 176);
  assert.match(replies.at(-1).text, /و9 أخرى[^\n]+\/kpiholds 2026-12 id a قبل 30/u);

  options.trainers = options.trainers.map(trainer => trainer.id === 'b' ? { ...trainer, alias: 'احمد' } : trainer);
  await request('/kpiholds ٢٠٢٦-١٢ #أحمد قبل ٢٤', api, 182);
  const disambiguation = replies.at(-1).text;
  assert.match(disambiguation, /^وجدت أكثر من مدرّب[^\n]+من البداية/u);
  assert.doesNotMatch(disambiguation, /قبل|\/kpicard|استثناءات تقييم فعّالة/u);
  const scopes = [...disambiguation.matchAll(/^(\/kpiholds 2026-12 id [ab])$/gmu)].map(match => match[1]);
  assert.deepEqual(scopes.sort(), ['/kpiholds 2026-12 id a', '/kpiholds 2026-12 id b']);
  await request(scopes[1], api, 183);
  assert.deepEqual(ids(replies.at(-1).text), [37], 'a cursor from the ambiguous view cannot hide newer holds');
  await request('/kpiholds 2026-12 id a قبل 24', api, 184);
  assert.deepEqual(ids(replies.at(-1).text), [23, 22, 21], 'a uniquely scoped continuation keeps its cursor');
  options.trainers = [...options.trainers, ...Array.from({ length: 7 }, (_, index) => ({
    id: 'demo-' + index, name: `مدرّب تجريبي ${index}\u202e`, alias: 'احمد',
  }))];
  await request('/kpiholds 2026-12 #أحمد', api, 185);
  const capped = replies.at(-1).text;
  assert.match(capped, /عُرض أول 8 مدرّبين من 9[^\n]+المعرّف المحلي/u);
  const visible = [...capped.matchAll(/^\/kpiholds 2026-12 id ([a-z0-9-]+)$/gmu)].map(match => match[1]);
  assert.equal(new Set(visible).size, 8);
  assert.doesNotMatch(capped, /\p{Bidi_Control}|\/kpicard|قبل/u);
  const missingTrainer = options.trainers.find(trainer => !visible.includes(trainer.id));
  assert.ok(missingTrainer);
  await request('/kpiholds 2026-12 id ' + missingTrainer.id, api, 186);
  const expected = { a: [33, 32, 31, 30, 29, 28, 27, 26, 25, 24], b: [37] };
  assert.deepEqual(ids(replies.at(-1).text), expected[missingTrainer.id] ?? []);
  assert.doesNotMatch(replies.at(-1).text, /لم أجد مدرّبًا|وجدت أكثر من مدرّب/u);
  for (const { text } of replies) {
    assert.doesNotMatch(text, /٧٦٪|جودة الشرح|تعليق تجريبي خاص|private-source|private-workbook|aaaaaaaaaaaaaaaa/u);
    assert.ok(text.length <= 4096);
  }
  assert.deepEqual(snapshot(), before);
});

test('a trainer-scoped KPI hold list does not load other archived note bodies', async t => {
  const { kpiHoldKey } = require('../src/kpi-hold-receipt');
  const { archivedKpiHoldContext } = require('../src/trainer-sheet-data');
  const { parseKpiHoldsRequest, sendKpiHoldsReport } = require('../src/sync-report');
  const trainers = [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'سارة' }];
  const { filename } = fixture(t, db => {
    loadTrainers(db, trainers);
    const note = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٧٦٪';
    const put = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,received_at)
      VALUES (?,? ,?,'note','recorded',?,'invalid date')`);
    const save = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    for (const [id, trainerId] of [[1, 'a'], [2, 'b'], [4003, 'a']]) {
      put.run(id, 'held:' + id, trainerId, note);
      const { binding } = archivedKpiHoldContext(db, id);
      save.run(kpiHoldKey(id), JSON.stringify({ binding, held: true, version: 'a'.repeat(16) }));
    }
    db.exec(`WITH RECURSIVE ids(id) AS (VALUES(3) UNION ALL SELECT id+1 FROM ids WHERE id<4002)
      INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,received_at)
      SELECT id,'outside:' || id,'b','note','recorded','محتوى تجريبي آخر','invalid date' FROM ids`);
    db.prepare(`INSERT INTO settings(key,value) SELECT ? || id, ? FROM messages WHERE id BETWEEN 3 AND 4002`)
      .run(kpiHoldKey(''), JSON.stringify({ binding: 'b'.repeat(64), held: true, version: 'b'.repeat(16) }));
  });
  const db = openDb(filename);
  t.after(() => db.close());
  const archiveReads = [], candidateReads = [];
  const observer = { prepare(sql) {
    const query = db.prepare(sql);
    if (/SELECT s.key,s.value FROM messages m JOIN settings/u.test(sql)) {
      return { *iterate(...args) {
        for (const row of query.iterate(...args)) {
          candidateReads.push(Number(row.key.split(':').at(-1)));
          yield row;
        }
      } };
    }
    if (!/SELECT id,message_key,trainer_id,original_text,original_at,received_at,revision/u.test(sql)) return query;
    return { get(id) { archiveReads.push(id); return query.get(id); } };
  } };
  const requestPage = async (message_id, text) => {
    const message = { message_id, chat: { id: 7 }, text };
    let reply;
    await sendKpiHoldsReport(observer, trainers, message, parseKpiHoldsRequest(message), async text => { reply = text; });
    return reply;
  };
  const first = await requestPage(500, '/kpiholds 2026-12 id a');
  assert.deepEqual(candidateReads.sort((a, b) => a - b), [1, 4003]);
  assert.deepEqual(archiveReads.sort((a, b) => a - b), [1, 4003]);
  assert.match(first, /\/kpicard 4003[^]*\/kpicard 1\b/u);
  candidateReads.length = archiveReads.length = 0;
  const older = await requestPage(501, '/kpiholds 2026-12 id a قبل 4003');
  assert.deepEqual(candidateReads, [1], 'SQL must not return newer receipts for this page');
  assert.deepEqual(archiveReads, [1]);
  assert.match(older, /\/kpicard 1\b/u);
  assert.doesNotMatch(older, /\/kpicard [2-9]|سارة|٧٦٪|محتوى تجريبي/u);
  assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 4003);
});

test('/planmissing privately lists exact missing plan rows including closed and undated tasks', async t => {
  const start = '2025-12-31T22:00:00Z', jan3 = '2026-01-03T12:00:00Z', old = '2025-12-31T21:59:59Z';
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة'),('c','أحمد آخر','أحمد')");
    const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status) VALUES (?,?,'عنوان تجريبي خاص',?,?)");
    const archive = db.prepare(`INSERT INTO messages(id,message_key,received_at,original_at,original_text,type,review,trainer_id,task_id)
      VALUES (?, ?, ?, ?, 'النص الاصلي التجريبي', 'request', 'recorded', ?, ?)`);
    const add = (id, due, sent = old, trainer = 'a', status = 'waiting', link = id, original = null) => {
      task.run(id, trainer, due, status);
      archive.run(id, 'private-source-' + id, sent, original, trainer, link);
    };
    add(41, start, old, 'a', 'done');
    add(42, null, jan3, 'a', 'waiting', 42, start);
    add(43, old, start);
    add(44, '2026-02-30T22:00:00Z', start);
    add(45, '2026-01-31T22:00:00Z');
    add(46, null, jan3, 'a', 'waiting', null, '2026-02-30T09:00:00Z');
    add(47, start, old, 'a', 'waiting', 41);
    add(48, start, old, 'b');
    for (let id = 49; id <= 59; id++) add(id, start);
    add(60, null, '2026-02-30T12:00:00Z', 'a', 'waiting', 60, 'fixture bad date');
    db.prepare('UPDATE messages SET draft=? WHERE id IN (43,48,59)').run('{"private":"correction"}');
    db.prepare('UPDATE tasks SET due_draft=? WHERE id IN (42,43,48,59)').run('{"page":"2026-02-01","day":"2026-02-01","hour":null,"minute":0,"period":null}');

  });
  options.trainers = [
    { id: 'a', name: 'أحمد', alias: 'أحمد', google_sheets: { '2025-12': 'private-workbook' } },
    { id: 'b', name: 'سارة', alias: 'سارة' }, { id: 'c', name: 'أحمد آخر', alias: 'أحمد' },
  ];
  const sent = [];
  const api = { async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('list must not send a card'); },
    async upload() { assert.fail('list must not upload'); },
    get sheets() { assert.fail('list must not run sync'); } };
  const first = '/planmissing ٢٠٢٦-٠١ id a';
  await request(first, api, 170, 99);
  await request(first, api, 170, 7, 'group');
  assert.deepEqual(sent, []);
  await request(first, api, 170);
  await request(first, api, 170);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 170);
  assert.match(sent[0].text, /^إجمالي التكليفات المطابقة محليًا: 14$/mu);
  assert.doesNotMatch(sent[0].text,/بداية القائمة:/u);
  assert.match(sent[0].text,/^تحتاج مراجعة مسودّة تصحيح قبل ربط الملف: 1$/mu);
  assert.match(sent[0].text,/^اختيارات موعد لم تُحفظ بعد \(الشهر المحفوظ\): 2$/mu);
  assert.match(sent[0].text,/قد يشمل العددان التكليف نفسه/u);
  assert.match(sent[0].text,/مسودّات هذا المدرّب: \/pending تصحيح id a/u);
  assert.doesNotMatch(sent[0].text,/\/planpreview 59\b|2026-02-01/u);

  assert.match(sent[0].text, /^عدد التكليفات في هذه الصفحة: 10$/mu);
  assert.match(sent[0].text, /\/task 41 · الموعد المحفوظ: 2026-01-01 · \/planpreview 41/u); // A completed task moved to January.
  assert.match(sent[0].text, /\/task 42 · تاريخ الطلب: 2026-01-01/u); // Original date wins over the later receipt.
  assert.match(sent[0].text, /#46 · وقت التحويل: 2026-01-03[^\n]+الأرشيف · \/planpreview 46/u); // Accepted legacy link; no non-working command.
  assert.doesNotMatch(sent[0].text, /\/task 4[3-8]\b|\/planpreview 4[34578]\b/u);
  await request('/planpreview 46', api, 186);
  assert.match(sent.at(-1).text, /#46[^\n]*2026-01[^\n]*الأسبوع 1/u);
  assert.match(sent.at(-1).text, /بحسب وقت التحويل: 2026-01-03/u);
  await request('/planpreview 47', api, 187);
  assert.match(sent.at(-1).text, /لم أجد تكليفًا محفوظًا برابط طلب مطابق/u);
  const next = sent[0].text.match(/\/planmissing 2026-01 id a بعد 55/u)?.[0];
  assert.ok(next);
  await request(next, api, 171);
  assert.deepEqual([...sent.at(-1).text.matchAll(/\/task (\d+)/gu)].map(x => Number(x[1])), [56, 57, 58, 59]);
  assert.match(sent.at(-1).text, /\/task 59 · الموعد المحفوظ: 2026-01-01/u);
  assert.match(sent.at(-1).text, /^عدد التكليفات في هذه الصفحة: 4$/mu);
  assert.match(sent.at(-1).text,/^بداية القائمة: \/planmissing 2026-01 id a$/mu);
  assert.match(sent.at(-1).text,/\/planpreview 59[^\n]+مسودّة التصحيح[^\n]+اختيار الموعد/u);
  assert.match(sent.at(-1).text,/مسودّات هذا المدرّب: \/pending تصحيح id a/u);
  assert.doesNotMatch(sent.at(-1).text,/تحتاج مراجعة مسودّة تصحيح قبل ربط الملف:|اختيارات موعد لم تُحفظ بعد \(الشهر المحفوظ\):/u);
  assert.doesNotMatch(sent.at(-1).text, /إجمالي التكليفات المطابقة|عرض مسودّات التصحيح:|عرض اختيارات الموعد:/u);
  await request('/planmissing ٢٠٢٦-٠١ #أحمد', api, 172);
  assert.match(sent.at(-1).text, /أكثر من مدرّب/u);
  await request('/planmissing 2025-12 id a', api, 173);
  const linked = sent.at(-1).text.match(/لهذا الشهر ملف خطة مرتبط[^\n]+(\/sync 2025-12 id a)$/u)?.[1];
  assert.ok(linked);
  await request(linked, api, 188);
  assert.match(sent.at(-1).text, /آخر حالة مسجّلة لمزامنة Google Sheets[^\n]+2025-12 · أحمد\nالملفات: 1/u);
  await request('/planmissing 2026-01 id b', api, 174);
  assert.match(sent.at(-1).text, /ليس لهذا المدرّب أي ملف خطة مرتبط/u);
  await request('/sync 2026-01 id a', api, 175);
  assert.match(sent.at(-1).text, /2026-01: 14 · \/planmissing 2026-01 id a/u);
  const correctionQuery=sent[0].text.match(/عرض مسودّات التصحيح: (\/planmissing [^\n]+)$/mu)?.[1];
  const deadlineQuery=sent[0].text.match(/عرض اختيارات الموعد: (\/planmissing [^\n]+)$/mu)?.[1];
  assert.equal(correctionQuery,'/planmissing 2026-01 id a مسودة تصحيح');
  assert.equal(deadlineQuery,'/planmissing 2026-01 id a مسودة موعد');
  const previewIds = text => [...text.matchAll(/\/planpreview (\d+)/gu)].map(m=>Number(m[1]));
  await request(correctionQuery, api, 193);
  assert.deepEqual(previewIds(sent.at(-1).text), [59]);
  assert.match(sent.at(-1).text,/المسودّة المحدّدة: تصحيح/u);
  assert.match(sent.at(-1).text,/إجمالي التكليفات المطابقة محليًا: 1/u);
  assert.match(sent.at(-1).text,/كل التكليفات: \/planmissing 2026-01 id a$/u);
  assert.doesNotMatch(sent.at(-1).text,/عرض مسودّات التصحيح:|عرض اختيارات الموعد:/u);
  await request(deadlineQuery, api, 194);
  assert.deepEqual(previewIds(sent.at(-1).text), [42,59]);
  assert.match(sent.at(-1).text,/إجمالي التكليفات المطابقة محليًا: 2/u);
  await request('/planmissing 2026-01 #أحمد مسودة تصحيح بعد 50', api, 195);
  assert.match(sent.at(-1).text,/أكثر من مدرّب/u);
  assert.ok(sent.at(-1).text.includes(correctionQuery));
  assert.ok(sent.at(-1).text.includes('/planmissing 2026-01 id c مسودة تصحيح'));
  assert.doesNotMatch(sent.at(-1).text,/بعد 50/u);
  await request(correctionQuery+' بعد 48', api, 196);
  assert.match(sent.at(-1).text,/رقم المتابعة لا يخصّ المدرّب/u);
  assert.equal(sent.at(-1).text.split('\n').at(-1),correctionQuery);
  for (const bad of ['مسودة','مسودة غيرمعروفة','مسودة تصحيح مسودة موعد']) {
    await request('/planmissing 2026-01 id a '+bad, api, 197+['مسودة','مسودة غيرمعروفة','مسودة تصحيح مسودة موعد'].indexOf(bad));
    assert.match(sent.at(-1).text,/استخدم \/planmissing/u);
    assert.deepEqual(previewIds(sent.at(-1).text), []);
  }
  await request('/planmissing 2026-03 id a', api, 189);
  assert.match(sent.at(-1).text, /^إجمالي التكليفات المطابقة محليًا: 0$/mu);
  assert.doesNotMatch(sent.at(-1).text,/مسودّات هذا المدرّب:|اختيارات موعد لم تُحفظ بعد|عرض مسودّات التصحيح:|عرض اختيارات الموعد:/u);
  const move = openDb(filename);
  try { move.prepare('UPDATE tasks SET due_at=? WHERE id=59').run(old); }
  finally { move.close(); }
  await request(first, api, 190);
  assert.match(sent.at(-1).text, /^إجمالي التكليفات المطابقة محليًا: 13$/mu);
  assert.match(sent.at(-1).text,/^اختيارات موعد لم تُحفظ بعد \(الشهر المحفوظ\): 1$/mu);
  assert.doesNotMatch(sent.at(-1).text,/تحتاج مراجعة مسودّة تصحيح قبل ربط الملف:|مسودّات هذا المدرّب:|عرض مسودّات التصحيح:/u);
  assert.match(sent.at(-1).text,/عرض اختيارات الموعد: \/planmissing 2026-01 id a مسودة موعد$/mu);
  await request(next, api, 191);
  assert.match(sent.at(-1).text, /^عدد التكليفات في هذه الصفحة: 3$/mu);
  assert.doesNotMatch(sent.at(-1).text, /\/planpreview 59/u);
  await request('/sync 2026-01 id a', api, 192);
  assert.match(sent.at(-1).text, /2026-01: 13 · \/planmissing 2026-01 id a/u);
  await request(correctionQuery, api, 200);
  assert.deepEqual(previewIds(sent.at(-1).text), []);
  assert.match(sent.at(-1).text,/إجمالي التكليفات المطابقة محليًا: 0/u);
  assert.match(sent.at(-1).text,/كل التكليفات: \/planmissing 2026-01 id a$/u);
  const allDrafts = openDb(filename);
  try { allDrafts.prepare("UPDATE tasks SET due_draft='{}' WHERE id IN (41,42,46,49,50,51,52,53,54,55,56,57,58)").run(); }
  finally { allDrafts.close(); }
  await request(deadlineQuery, api, 201);
  assert.match(sent.at(-1).text,/إجمالي التكليفات المطابقة محليًا: 13/u);
  const draftNext = sent.at(-1).text.match(/التالي: (\/planmissing [^\n]+)/u)?.[1];
  assert.equal(draftNext, deadlineQuery+' بعد 55');
  await request(draftNext, api, 202);
  assert.deepEqual(previewIds(sent.at(-1).text), [56,57,58]);
  assert.doesNotMatch(sent.at(-1).text,/إجمالي التكليفات المطابقة/u);
  assert.match(sent.at(-1).text,/المسودّة المحدّدة: موعد لم يُحفظ/u);
  const restart = sent.at(-1).text.match(/^بداية القائمة: (\/planmissing [^\n]+)$/mu)?.[1];
  assert.equal(restart,deadlineQuery);
  assert.match(sent.at(-1).text,/^كل التكليفات: \/planmissing 2026-01 id a$/mu);
  const movedEarlier = openDb(filename);
  try {
    movedEarlier.prepare('UPDATE tasks SET due_at=? WHERE id=43').run(start);
    movedEarlier.prepare('UPDATE tasks SET due_draft=NULL WHERE id IN (56,57,58)').run();
  } finally { movedEarlier.close(); }
  await request(draftNext, api, 203);
  assert.deepEqual(previewIds(sent.at(-1).text), []);
  assert.match(sent.at(-1).text,/لا توجد تكليفات أخرى/u);
  assert.equal(sent.at(-1).text.match(/^بداية القائمة: (\/planmissing [^\n]+)$/mu)?.[1],restart);
  await request(restart, api, 204);
  assert.ok(previewIds(sent.at(-1).text).includes(43));
  assert.match(sent.at(-1).text,/إجمالي التكليفات المطابقة محليًا: 11/u);
  assert.doesNotMatch(sent.at(-1).text,/بداية القائمة:/u);

  for (const { text } of sent) {
    assert.ok(text.length <= 4096);
    assert.doesNotMatch(text, /عنوان تجريبي خاص|النص الاصلي|private-source|private-workbook|fixture bad date|2026-02-30|private.*correction/u);
  }
  const db = openDb(filename);
  try { assert.equal(db.prepare('SELECT status FROM tasks WHERE id=41').get().status, 'done'); }
  finally { db.close(); }
});

test('/planpreview explains the expected local month and week without reading a workbook', async t => {
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد')");
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_at,received_at,original_text,type,review,trainer_id,task_id)
      VALUES (?, ?, ?, ?, ?, ?, 'recorded', 'a', ?)`);
    const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a','عنوان تجريبي خاص',?)");
    const add = (id, due, text, original, sent, type = 'request', link = id) => {
      insert.run(id, 'private-source-' + id, original, sent, text, type, link);
      task.run(id, due);
    };
    const dec = '2025-12-31T21:59:59Z', jan = '2025-12-31T22:00:00Z';
    add(41, jan, 'طلب تجريبي خاص', dec, dec);
    add(42, null, 'طلب تجريبي خاص للأسبوع ٤', jan, '2026-01-15T05:00:00Z');
    add(43, null, 'طلب تجريبي خاص', 'bad source', '2026-02-08T07:00:00Z');
    add(44, '2026-02-30T10:00:00Z', 'طلب تجريبي خاص', jan, jan);
    add(45, null, 'طلب تجريبي خاص', jan, jan, 'note');
    add(46, null, 'طلب تجريبي خاص', jan, jan, 'request', 41);
    add(47, jan, 'طلب تجريبي خاص من الأسبوع ٢ إلى الأسبوع ٤', dec, dec);
  });
  options.trainers = [{ id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'private-workbook' } }];
  const snapshot = () => {
    const db = openDb(filename);
    try { return [db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare('SELECT * FROM messages ORDER BY id').all(),
      db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'plan_preview_report:*' ORDER BY key").all()]; }
    finally { db.close(); }
  };
  const before = snapshot(), sent = [];
  const api = { async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('preview must not modify cards'); },
    async upload() { assert.fail('preview must not upload'); },
    get sheets() { assert.fail('preview must not read or write a workbook'); } };
  await request('/planpreview ٤١', api, 170, 99);
  await request('/planpreview ٤١', api, 170, 7, 'group');
  assert.deepEqual(sent, []);
  await request('/planpreview ٤١', api, 170);
  await request('/planpreview ٤١', api, 170);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 170);
  assert.match(sent[0].text, /#41[^\n]*2026-01[^\n]*الأسبوع 1/u);
  assert.match(sent[0].text, /بحسب الموعد المحفوظ: 2026-01-01/u);
  assert.match(sent[0].text, /ليست تأكيدًا للكتابة/u);
  await request('/planpreview 42', api, 171);
  assert.match(sent.at(-1).text, /2026-01[^\n]*الأسبوع 4/u);
  assert.match(sent.at(-1).text, /بحسب تاريخ الطلب: 2026-01-01/u);
  assert.match(sent.at(-1).text, /الأسبوع مذكور في الطلب/u);
  await request('/planpreview 43', api, 172);
  assert.match(sent.at(-1).text, /2026-02[^\n]*الأسبوع 2/u);
  assert.match(sent.at(-1).text, /بحسب وقت التحويل: 2026-02-08/u);
  assert.match(sent.at(-1).text, /لا يوجد ملف خطة مرتبط/u);
  await request('/planpreview 44', api, 173);
  assert.match(sent.at(-1).text, /الموعد المحفوظ غير صالح/u);
  assert.doesNotMatch(sent.at(-1).text, /الأسبوع|2026-01/u);
  for (const [index, id] of [45, 46, 99].entries()) {
    await request('/planpreview ' + id, api, 174 + index);
    assert.match(sent.at(-1).text, /لم أجد تكليفًا محفوظًا برابط طلب مطابق/u);
  }
  await request('/planpreview 47', api, 177);
  assert.match(sent.at(-1).text, /لم يُحدَّد الأسبوع[^\n]*تعارض/u);
  assert.match(sent.at(-1).text, /\/planweek 47/u);
  assert.doesNotMatch(sent.at(-1).text, /الأسبوع [1-4]/u);
  for (const { text } of sent) assert.doesNotMatch(text, /طلب تجريبي|عنوان تجريبي|private-|bad source|2026-02-30/u);
  assert.deepEqual(snapshot(), before);
});

test('local plan views do not offer cards for archived requests that were not recorded', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,due_at,due_draft) VALUES
      (41,'a','عنوان خاص','2026-02-02T12:00:00Z','{draft'),
      (42,'a','عنوان خاص','2026-02-03T12:00:00Z','{draft'),
      (43,'a','عنوان خاص','2026-02-30T12:00:00Z',NULL),
      (44,'a','عنوان خاص','2026-02-04T12:00:00Z','{draft');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES
      (41,'fixture:41','طلب خاص','2026-01-15T08:00:00Z','a','request','recorded',41),
      (42,'fixture:42','طلب خاص','2026-01-15T08:00:00Z','a','request','pending',42),
      (43,'fixture:43','طلب خاص','2026-01-15T08:00:00Z','a','request','pending',43),
      (44,'fixture:44','طلب خاص','2026-01-15T08:00:00Z','a','request','recorded',NULL);`));
  options.trainers = [{ id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'private-workbook' } }];
  const rows = () => {
    const db = openDb(filename);
    try { return ['tasks','messages'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()); }
    finally { db.close(); }
  };
  const before = rows(), sent = [];
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('plan reports must not open a card'); },
    async upload() { assert.fail('plan reports must not export'); },
    get sheets() { assert.fail('plan reports must not access Sheets'); } };
  await request('/planmissing 2026-02 id a', api, 195);
  assert.match(sent[0], /\/task 41[^\n]+\/planpreview 41/u);
  assert.match(sent[0], /#42[^\n]+الطلب غير مسجّل[^\n]+\/planpreview 42/u);
  assert.match(sent[0], /#44[^\n]+ربط قديم[^\n]+\/planpreview 44/u);
  assert.doesNotMatch(sent[0], /\/task (?:42|44)\b|#43/u);
  await request('/planpreview 41', api, 196);
  assert.match(sent.at(-1), /لمتابعة التعديل: \/task 41/u);
  for (const [index, id] of [42, 43, 44].entries()) {
    await request('/planpreview ' + id, api, 197 + index);
    assert.match(sent.at(-1), /راجع رابط الطلب في الأرشيف/u);
    assert.doesNotMatch(sent.at(-1), /\/task|\{draft|طلب خاص|عنوان خاص|private-workbook/u);
    if (id !== 43) assert.match(sent.at(-1), /2026-02[^\n]+الأسبوع/u);
  }
  assert.deepEqual(rows(), before);
});

test('copied plan reports with a line break return one-line usage without processing queued work', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')");
  });
  const { parsePlanMissingRequest, parsePlanConflictsRequest, parseKpiMissingRequest } = require('../src/plan-missing-report');
  const { parsePlanPreviewRequest } = require('../src/plan-preview-command');
  const sent = [];
  const api = {
    async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('a malformed report must not open a card'); },
    async upload() { assert.fail('a malformed report must not start an upload'); },
    get sheets() { assert.fail('a malformed report must not open a workbook'); },
  };
  const commands = [['/planmissing', parsePlanMissingRequest, '٢٠٢٦-٠١ id a'],
    ['/planconflicts', parsePlanConflictsRequest, '٢٠٢٦-٠١ id a'], ['/kpimissing', parseKpiMissingRequest, '٢٠٢٦-٠١ id a'], ['/planpreview', parsePlanPreviewRequest, '٤٢']];
  let id = 91;
  for (const [command, parse, args] of commands) {
    const message = text => ({ message_id: id, text });
    assert.equal(parse(message(command + '_extra ' + args)), null);
    assert.equal(parse({ ...message(command + ' ' + args), forward_date: 0 }), null);
    assert.equal(parse({ ...message(command + ' ' + args), message_id: 0 }), null);
    const valid = parse(message(command + '\t' + args));
    if (command === '/planpreview') assert.deepEqual(valid, { taskId: 42 });
    else assert.deepEqual(valid, { month: '2026-01', localId: 'a', after: 0 });
    for (const separator of ['\u0085', '\n', '\u2028']) {
      await request(command + separator + args, api, id);
      assert.equal(sent.at(-1).replyTo, id);
      assert.match(sent.at(-1).text, /اكتب الأمر في سطر واحد/u);
      assert.ok(sent.at(-1).text.includes(command));
      id++;
    }
  }
  assert.equal(sent.length, 12);
  const db = openDb(filename);
  try {
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
    assert.equal(db.prepare('SELECT count(*) FROM messages').get()['count(*)'], 0);
  } finally { db.close(); }
});

test('/planconflicts privately pages current unresolved weeks for a linked trainer and month', async t => {
  const { planWeekConflictContext } = require('../src/trainer-sheet-data');
  const { sheetTargets } = require('../src/trainer-sheets');
  const { planWeekDecisionKey } = require('../src/plan-week-receipt');
  const trainers = [
    { id: 'a', name: 'أحمد', alias: 'أحمد', google_sheets: { '2026-01': 'private-january', '2026-02': 'private-february' } },
    { id: 'b', name: 'سارة', alias: 'سارة', google_sheets: { '2026-01': 'private-other' } },
    { id: 'c', name: 'مدرّب بلا ملف' },
  ];
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة')");
    const addTask = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,?,'عنوان اختبار خاص',?)");
    const addMessage = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id,draft)
      VALUES (?, ?, ?, '2025-12-31T22:00:00Z', 'request', 'recorded', ?, ?, ?)`);
    const conflict = 'طلب خاص من الأسبوع ٢ إلى الأسبوع ٣';
    const add = (id, text = conflict, due = '2026-01-02T12:00:00Z', who = 'a', link = id, draft = null) => {
      addTask.run(id, who, due);
      addMessage.run(id, 'synthetic-private-' + id, text, who, link, draft);
    };
    add(41);
    add(42, 'طلب خاص للأسبوع الخامس');
    add(43); // A confirmed choice for this exact month and workbook resolves it.
    add(44); // A valid-looking choice from a replaced workbook does not.
    add(45, conflict, null, 'a', null);
    add(46, conflict, '2026-01-10T12:00:00Z', 'a', 46, '{"private":"draft"}');
    add(47, conflict, '2026-02-30T12:00:00Z');
    add(48, conflict, '2026-01-31T22:00:00Z');
    add(49, conflict, '2026-01-10T12:00:00Z', 'b');
    add(50, conflict, '2026-01-10T12:00:00Z', 'a', 41);
    for (let id = 51; id <= 58; id++) add(id);
    add(59, conflict, '2026-03-10T12:00:00Z');
    add(60, conflict, '2026-03-10T12:00:00Z', 'b');
    db.prepare('UPDATE tasks SET due_draft=? WHERE id IN (41,46)').run(JSON.stringify({
      page: '2026-02-22', day: '2026-02-22', hour: null, minute: 0, period: null,
    }));
    const save = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    const target = sheetTargets(trainers);
    const binding = planWeekConflictContext(db, target, 43).binding;
    save.run(planWeekDecisionKey(43), JSON.stringify({ binding, week: 3, version: 'a'.repeat(16) }));
    save.run(planWeekDecisionKey(44), JSON.stringify({ binding: 'b'.repeat(64), week: 3, version: 'c'.repeat(16) }));
    save.run(planWeekDecisionKey(58), 'unreadable-fixture');
    save.run('export_pending', '1');
  });
  options.trainers = trainers;
  const snapshot = () => {
    const db = openDb(filename);
    try { return [db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare('SELECT * FROM messages ORDER BY id').all(),
      db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'plan_conflicts_report:*' AND key NOT GLOB 'plan_missing_report:*' AND key NOT GLOB 'sync_report:*' ORDER BY key").all()]; }
    finally { db.close(); }
  };
  const before = snapshot(), replies = [];
  const api = {
    async send(text, replyTo) { replies.push({ text, replyTo }); },
    async upload() { assert.fail('list must not export'); },
    async card() { assert.fail('list must not modify cards'); },
    get sheets() { assert.fail('list must not read workbooks'); },
  };
  const command = '/planconflicts ٢٠٢٦-٠١ #أحمد';
  await request(command, api, 181, 99);
  await request(command, api, 181, 7, 'group');
  assert.equal(replies.length, 0);
  await request(command, api, 181);
  await request(command, api, 181);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].replyTo, 181);
  assert.match(replies[0].text, /^إجمالي تعارضات الأسابيع محليًا: 13$/mu);
  assert.match(replies[0].text, /^حسب السبب: أسابيع متعارضة في الطلب: 10 · الأسبوع خارج نطاق القالب: 1 · اختيار الأسبوع المحفوظ غير قابل للقراءة: 1 · اختيار الأسبوع المحفوظ لا يطابق الربط الحالي: 1$/mu);

  assert.match(replies[0].text, /^عدد التعارضات في هذه الصفحة: 10$/mu);
  assert.match(replies[0].text,/^تحتاج مراجعة مسودّة تصحيح قبل اختيار الأسبوع: 1$/mu);
  assert.match(replies[0].text,/^اختيارات موعد لم تُحفظ بعد \(الشهر المحفوظ\): 2$/mu);
  assert.match(replies[0].text,/قد يشمل العددان التكليف نفسه/u);
  assert.match(replies[0].text,/مسودّات هذا المدرّب: \/pending تصحيح id a/u);

  const ids = text => [...text.matchAll(/\/planpreview (\d+)/gu)].map(x => Number(x[1]));
  assert.deepEqual(ids(replies[0].text), [41,42,44,45,46,51,52,53,54,55]);
  assert.match(replies[0].text, /خارج نطاق القالب[^\n]+\/planpreview 42/u);
  assert.match(replies[0].text, /لا يطابق الربط الحالي[^\n]+\/planpreview 44/u);
  assert.match(replies[0].text, /\/planpreview 46[^\n]+مسودّة التصحيح/u);
  assert.match(replies[0].text, /\/planpreview 41[^\n]+\/planweek 41[^\n]+اختيار الموعد لم يُحفظ بعد؛ القائمة تخصّ الشهر المحفوظ/u);
  assert.match(replies[0].text, /\/planpreview 46[^\n]+مسودّة التصحيح[^\n]+اختيار الموعد لم يُحفظ بعد/u);
  assert.doesNotMatch(replies[0].text, /2026-02-22/u);
  assert.doesNotMatch(replies[0].text, /\/planweek 46\b/u);
  assert.match(replies[0].text, /حالة الملف وأي مشكلة أخرى: \/sync 2026-01 id a$/u);
  const next = replies[0].text.match(/\/planconflicts 2026-01 id a بعد 55/u)?.[0];
  assert.ok(next);
  await request(next, api, 182);
  assert.deepEqual(ids(replies.at(-1).text), [56,57,58]);
  assert.match(replies.at(-1).text, /^عدد التعارضات في هذه الصفحة: 3$/mu);
  assert.doesNotMatch(replies.at(-1).text, /إجمالي تعارضات الأسابيع|حسب السبب:|تحتاج مراجعة مسودّة|اختيارات موعد لم تُحفظ بعد|مسودّات هذا المدرّب:/u);
  await request('/planconflicts 2026-02 id a', api, 183);
  assert.deepEqual(ids(replies.at(-1).text), [48]);
  assert.match(replies.at(-1).text, /^إجمالي تعارضات الأسابيع محليًا: 1$/mu);
  assert.match(replies.at(-1).text, /^حسب السبب: أسابيع متعارضة في الطلب: 1$/mu);
  assert.doesNotMatch(replies.at(-1).text, /اختيار الموعد لم يُحفظ بعد/u);
  await request('/planconflicts 2026-01 id b', api, 184);
  assert.deepEqual(ids(replies.at(-1).text), [49]);
  await request('/planconflicts ٢٠٢٦-٠٣ #أحمد بعد ١٠٠', api, 185);
  const noFile = replies.at(-1).text;
  assert.match(noFile, /لا يوجد ملف خطة مرتبط/u);
  assert.doesNotMatch(noFile, /إجمالي تعارضات الأسابيع|بداية القائمة:/u);
  const toMissing = noFile.match(/تكليفات تنتظر ربط الملف: (\/planmissing[^\n]+)$/mu)?.[1];
  assert.equal(toMissing, '/planmissing 2026-03 id a');
  await request(toMissing, api, 188);
  assert.deepEqual(ids(replies.at(-1).text), [59], 'follow the new list from the start and exclude other trainers');
  const toSync = noFile.match(/آخر حالة مسجّلة: (\/sync[^\n]+)$/mu)?.[1];
  assert.equal(toSync, '/sync 2026-03 id a');
  await request(toSync, api, 189);
  assert.match(replies.at(-1).text, /لا توجد ملفات Google Sheets مرتبطة لشهر 2026-03 للمدرّب أحمد/u);
  assert.doesNotMatch(replies.at(-1).text, /سارة|2026-01|2026-02/u);
  await request('/planconflicts 2026-01 id a بعد 58', api, 186);
  assert.match(replies.at(-1).text, /لا توجد تعارضات أسابيع أخرى[^]*\/sync 2026-01 id a$/u);
  assert.match(replies.at(-1).text,/^بداية القائمة: \/planconflicts 2026-01 id a$/mu);
  await request('/planconflicts 2026-03 id c', api, 190);
  assert.match(replies.at(-1).text, /لا يوجد ملف خطة مرتبط[^]*\/sync 2026-03 id c$/u);
  assert.doesNotMatch(replies.at(-1).text, /\/planmissing/u);
  for (const { text } of replies) {
    assert.ok(text.length <= 4096);
    assert.doesNotMatch(text, /عنوان اختبار خاص|طلب خاص|private-|draft|[a-f0-9]{16}/u);
  }
  await request('/planconflicts 2026-01 id a سبب قالب', api, 194);
  assert.doesNotMatch(replies.at(-1).text,/تحتاج مراجعة مسودّة|اختيارات موعد لم تُحفظ بعد|مسودّات هذا المدرّب:/u);
  await request('/planconflicts 2026-01 id a سبب تعارض', api, 195);
  assert.match(replies.at(-1).text,/تحتاج مراجعة مسودّة تصحيح قبل اختيار الأسبوع: 1/u);
  assert.match(replies.at(-1).text,/اختيارات موعد لم تُحفظ بعد \(الشهر المحفوظ\): 2/u);
  assert.deepEqual(snapshot(), before);
  // The only held correction is moved beyond page one without changing its trainer/month.
  const laterDraft = openDb(filename);
  try {
    laterDraft.prepare('UPDATE messages SET draft=NULL WHERE id=46').run();
    laterDraft.prepare('UPDATE messages SET draft=? WHERE id=56').run('{"private":"draft"}');
  } finally { laterDraft.close(); }
  await request(command, api, 196);
  assert.doesNotMatch(replies.at(-1).text,/\/planpreview 56\b/u);
  assert.match(replies.at(-1).text,/تحتاج مراجعة مسودّة تصحيح قبل اختيار الأسبوع: 1/u);
  assert.match(replies.at(-1).text,/مسودّات هذا المدرّب: \/pending تصحيح id a/u);
  await request(next, api, 197);
  assert.match(replies.at(-1).text,/\/planpreview 56[^\n]+مسودّة التصحيح/u);
  assert.match(replies.at(-1).text,/مسودّات هذا المدرّب: \/pending تصحيح id a/u);
  assert.doesNotMatch(replies.at(-1).text,/تحتاج مراجعة مسودّة تصحيح قبل اختيار الأسبوع: 1/u);

  const moved = openDb(filename);
  try { moved.prepare('UPDATE tasks SET due_at=? WHERE id=58').run('2026-02-10T12:00:00Z'); }
  finally { moved.close(); }
  await request(command, api, 191);
  assert.match(replies.at(-1).text, /^إجمالي تعارضات الأسابيع محليًا: 12$/mu);
  assert.match(replies.at(-1).text, /^حسب السبب: أسابيع متعارضة في الطلب: 10 · الأسبوع خارج نطاق القالب: 1 · اختيار الأسبوع المحفوظ لا يطابق الربط الحالي: 1$/mu);
  await request(next, api, 192);
  assert.deepEqual(ids(replies.at(-1).text), [56,57]);
  assert.match(replies.at(-1).text, /^عدد التعارضات في هذه الصفحة: 2$/mu);
  const emptied = openDb(filename);
  try { emptied.prepare('UPDATE tasks SET due_at=? WHERE id IN (41,42,44,45,46,51,52,53,54,55,56,57)').run('2026-02-10T12:00:00Z'); }
  finally { emptied.close(); }
  await request(command, api, 193);
  assert.match(replies.at(-1).text, /^إجمالي تعارضات الأسابيع محليًا: 0$/mu);
  assert.doesNotMatch(replies.at(-1).text, /حسب السبب:/u);
  assert.deepEqual(ids(replies.at(-1).text), []);
  assert.doesNotMatch(replies.at(-1).text,/تحتاج مراجعة مسودّة|اختيارات موعد لم تُحفظ بعد|مسودّات هذا المدرّب:/u);

});

test('/planconflicts reason filters retain trainer, month and reason through pagination', async t => {
  const { planWeekDecisionKey } = require('../src/plan-week-receipt');
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد سالم','أحمد'),('b','أحمد آخر','أحمد')");
    const addTask = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,?,'عنوان خاص',?)");
    const addMessage = db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id) VALUES (?, ?, ?, '2025-12-31T22:00:00Z', 'request', 'recorded', ?, ?)");
    const conflicting = 'طلب خاص من الأسبوع ٢ إلى الأسبوع ٣';
    const add = (id, text = conflicting, who = 'a', month = '2026-01') => {
      addTask.run(id, who, month+'-04T12:00:00Z');
      addMessage.run(id, 'private-fixture-' + id, text, who, id);
    };
    for (let id=1; id<=13; id++) add(id);
    add(14,'الأسبوع الخامس');
    add(15); add(16);
    add(17,conflicting,'b'); add(18,conflicting,'a','2026-02');
    const save = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    save.run(planWeekDecisionKey(15), 'damaged-private');
    save.run(planWeekDecisionKey(16), JSON.stringify({ binding: 'a'.repeat(64), week: 2, version: 'b'.repeat(16) }));
    save.run('export_pending','1');
  });
  options.trainers = [
    { id:'a',name:'أحمد سالم',alias:'أحمد',google_sheets:{'2026-01':'private-test-a','2026-02':'private-test-feb'} },
    { id:'b',name:'أحمد آخر',alias:'أحمد',google_sheets:{'2026-01':'private-test-b'} },
  ];
  const reports = [];
  const api = { async send(text) { reports.push(text); }, async upload() { assert.fail('no export'); },
    async card() { assert.fail('no card change'); }, get sheets() { assert.fail('no Sheets access'); } };
  let messageId = 800;
  const ask = async command => { await request(command,api,messageId++); return reports.at(-1); };
  const ids = text => [...text.matchAll(/\/planpreview (\d+)/gu)].map(x=>Number(x[1]));
  const base = '/planconflicts 2026-01 id a';
  const all = await ask(base);
  const shortcuts = Object.fromEntries([...all.matchAll(/^([^\n]+): (\/planconflicts [^\n]+ سبب (تعارض|قالب|تالف|قديم))$/gmu)]
    .map(match => [match[3],match[2]]));
  assert.deepEqual(shortcuts,{ تعارض: base+' سبب تعارض', قالب: base+' سبب قالب', تالف: base+' سبب تالف', قديم: base+' سبب قديم' });
  const first = await ask(shortcuts.تعارض);
  assert.match(first,/إجمالي تعارضات الأسابيع محليًا: 13/u);
  assert.equal(first.match(/كل الأسباب: (\/planconflicts [^\n]+)/u)?.[1],base);
  assert.doesNotMatch(first,/للتصفية حسب السبب:|بداية القائمة:/u);
  assert.deepEqual(ids(first),[1,2,3,4,5,6,7,8,9,10]);
  const next = first.match(/التالي: (\/planconflicts [^\n]+)/u)?.[1];
  assert.equal(next,base+' سبب تعارض بعد 10');
  const continuation = await ask(next);
  assert.deepEqual(ids(continuation),[11,12,13]);
  assert.match(continuation,/السبب المحدّد: أسابيع متعارضة/u);
  assert.doesNotMatch(continuation,/إجمالي تعارضات الأسابيع/u);
  assert.equal(continuation.match(/كل الأسباب: (\/planconflicts [^\n]+)/u)?.[1],base);
  const restart = continuation.match(/^بداية القائمة: (\/planconflicts [^\n]+)$/mu)?.[1];
  assert.equal(restart,shortcuts.تعارض);
  for (const [reason,id] of [['قالب',14],['تالف',15],['قديم',16]]) {
    const text = await ask(shortcuts[reason]);
    assert.deepEqual(ids(text),[id]);
    assert.match(text,/إجمالي تعارضات الأسابيع محليًا: 1/u);
  }
  const empty = await ask('/planconflicts 2026-02 id a سبب تالف');
  assert.match(empty,/السبب المحدّد: اختيار الأسبوع المحفوظ غير قابل للقراءة/u);
  assert.match(empty,/إجمالي تعارضات الأسابيع محليًا: 0/u);
  const back = empty.match(/كل الأسباب: (\/planconflicts [^\n]+)/u)?.[1];
  assert.equal(back,'/planconflicts 2026-02 id a');
  const restored = await ask(back);
  assert.deepEqual(ids(restored),[18]);
  assert.match(restored,/للتصفية حسب السبب:/u);
  assert.doesNotMatch(restored,/سبب تالف|سبب قديم|سبب قالب/u);
  const allNext=all.match(/التالي: (\/planconflicts [^\n]+)/u)?.[1];
  const allContinuation=await ask(allNext);
  assert.doesNotMatch(allContinuation,/للتصفية حسب السبب:|كل الأسباب:/u);
  assert.equal(allContinuation.match(/^بداية القائمة: (\/planconflicts [^\n]+)$/mu)?.[1],base);
  const menu = await ask('/planconflicts 2026-01 #أحمد سبب تعارض بعد 10');
  assert.match(menu,/أكثر من مدرّب/u);
  assert.ok(menu.includes(base+' سبب تعارض'));
  assert.ok(menu.includes('/planconflicts 2026-01 id b سبب تعارض'));
  assert.doesNotMatch(menu,/بعد 10/u);
  const foreign = await ask(base+' سبب تعارض بعد 17');
  assert.match(foreign,/رقم المتابعة لا يخصّ المدرّب/u);
  assert.equal(foreign.split('\n').at(-1),base+' سبب تعارض');
  for (const invalid of ['سبب','سبب خطأ','سبب تعارض سبب تالف']) {
    const text = await ask(base+' '+invalid);
    assert.match(text,/استخدم \/planconflicts/u);
    assert.deepEqual(ids(text),[]);
  }
  const move = openDb(filename);
  try {
    move.prepare("UPDATE tasks SET due_at='2026-02-04T12:00:00Z' WHERE id IN (11,12,13)").run();
    move.prepare("DELETE FROM settings WHERE key=?").run(planWeekDecisionKey(15));
    move.prepare("UPDATE tasks SET due_at='2026-01-04T12:00:00Z' WHERE id=18").run();
    // A newly matching earlier row must be visible after restarting.
    move.prepare("UPDATE messages SET original_text='طلب للأسبوع الخامس' WHERE id=1").run();
    move.prepare("UPDATE messages SET original_text='طلب من الأسبوع ٢ إلى الأسبوع ٣' WHERE id=14").run();
  } finally {move.close();}
  const exhausted=await ask(restart+' بعد 18');
  assert.deepEqual(ids(exhausted),[]);
  assert.equal(exhausted.match(/^بداية القائمة: (\/planconflicts [^\n]+)$/mu)?.[1],restart);
  const restarted=await ask(restart);
  assert.deepEqual(ids(restarted),[2,3,4,5,6,7,8,9,10,14]);
  assert.match(restarted,/إجمالي تعارضات الأسابيع محليًا: 12/u);
  assert.doesNotMatch(restarted,/بداية القائمة:/u);
  for (const text of reports) {
    assert.ok(text.length <= 4096);
    assert.doesNotMatch(text,/عنوان خاص|طلب خاص|private-|damaged-private/u);
  }
  const db=openDb(filename);
  try {assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value,'1');}
  finally {db.close();}
});

test('plan report shortcuts fit entire private pages with long trainer labels', async t => {
  const { planWeekDecisionKey } = require('../src/plan-week-receipt');
  const id='trainer-abcdefghijklmnop';
  assert.equal(id.length,24);
  const name='مدرّب '+ '👩'.repeat(100);
  const { request, options } = fixture(t, db => {
    db.prepare('INSERT INTO trainers(id,name) VALUES (?,?)').run(id,name);
    const task=db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,due_draft) VALUES (?,?,'private title','2026-01-04T12:00:00Z','{}')");
    const msg=db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id,draft) VALUES (?,?,?,'2026-01-02T12:00:00Z','request','recorded',?,?,'{}')");
    for (let n=1;n<=12;n++) {
      task.run(n,id);
      msg.run(n,'private-item-'+n,n===2?'طلب للأسبوع الخامس':'طلب من الأسبوع ٢ إلى الأسبوع ٣',id,n);
    }
    const febTask=db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,due_draft) VALUES (?,?,'private title','2026-02-04T12:00:00Z','{}')");
    for (let n=21;n<=32;n++) {
      febTask.run(n,id);
      msg.run(n,'private-item-'+n,'طلب خاص',id,n);
    }
    const save=db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    save.run(planWeekDecisionKey(3),'private-invalid');
    save.run(planWeekDecisionKey(4),JSON.stringify({binding:'a'.repeat(64),week:2,version:'b'.repeat(16)}));
  });
  options.trainers=[{id,name,google_sheets:{'2026-01':'private-long-workbook'}}];
  const texts=[];
  const api={async send(text){texts.push(text);},async upload(){assert.fail('no export');},get sheets(){assert.fail('no Sheets access');}};
  await request('/planconflicts 2026-01 id '+id,api,999);
  const text=texts[0];
  assert.ok(text.length <= 4096,text.length);
  assert.match(text,/إجمالي تعارضات الأسابيع محليًا: 12/u);
  assert.match(text,/عدد التعارضات في هذه الصفحة: 10/u);
  const shortcuts=[...text.matchAll(/: (\/planconflicts [^\n]+ سبب (تعارض|قالب|تالف|قديم))$/gmu)].map(match=>match[1]);
  assert.deepEqual(shortcuts,['تعارض','قالب','تالف','قديم'].map(reason=>'/planconflicts 2026-01 id '+id+' سبب '+reason));
  assert.doesNotMatch(text,/private|[a-f0-9]{16}/u);
  await request('/planmissing 2026-02 id '+id,api,1000);
  const missing=texts[1];
  assert.ok(missing.length <= 4096,missing.length);
  assert.match(missing,/إجمالي التكليفات المطابقة محليًا: 12/u);
  assert.match(missing,/عدد التكليفات في هذه الصفحة: 10/u);
  const draftShortcuts=[...missing.matchAll(/: (\/planmissing [^\n]+ مسودة (تصحيح|موعد))$/gmu)].map(match=>match[1]);
  assert.deepEqual(draftShortcuts,['تصحيح','موعد'].map(draft=>'/planmissing 2026-02 id '+id+' مسودة '+draft));
  assert.doesNotMatch(missing,/private|[a-f0-9]{16}/u);

});

test('ambiguous plan report choices preserve the month but restart each trainer at page one', async t => {
  const { request, options } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد سالم','أحمد'),('b','أحمد مروان','أحمد')");
    const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,?,'عنوان خاص',?)");
    const archive = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id)
      VALUES (?, ?, 'أرسل التقرير من الأسبوع ٢ إلى الأسبوع ٣', '2025-12-31T22:00:00Z', 'request', 'recorded', ?, ?)`);
    for (const [month, pairs] of [['2026-01', [[41, 61], [42, 62]]], ['2026-02', [[43, 63], [44, 64]]]]) {
      for (const [index, ids] of pairs.entries()) {
        const trainer = ['a', 'b'][index];
        for (const id of ids) {
          task.run(id, trainer, `${month}-04T12:00:00Z`);
          archive.run(id, `fixture:${id}`, trainer, id);
        }
      }
    }
  });
  options.trainers = [
    { id: 'a', name: 'أحمد سالم', alias: 'أحمد', google_sheets: { '2026-01': 'private-sheet-a' } },
    { id: 'b', name: 'أحمد مروان', alias: 'أحمد', google_sheets: { '2026-01': 'private-sheet-b' } },
  ];
  let messageId = 300;
  const sent = [];
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('review cannot open a card'); },
    async upload() { assert.fail('review cannot export'); },
    get sheets() { assert.fail('review must not access Sheets'); } };
  const previewIds = report => Array.from(report.matchAll(/\/planpreview (\d+)/gu), match => Number(match[1]));
  for (const [command, month, pairs] of [
    ['/planconflicts', '2026-01', [[41, 61], [42, 62]]],
    ['/planmissing', '2026-02', [[43, 63], [44, 64]]],
  ]) {
    const ask = text => request(text, api, messageId++);
    await ask(`${command} ${month} #أحمد بعد ٥٠`);
    const menu = sent.at(-1);
    assert.match(menu, /أكثر من مدرّب[^\n]+من البداية/u);
    const choices = [`${command} ${month} id a`, `${command} ${month} id b`];
    assert.deepEqual(menu.split('\n').slice(1), [
      '• أحمد سالم · id a', choices[0], '• أحمد مروان · id b', choices[1],
    ]);
    for (const [index, choice] of choices.entries()) {
      await ask(choice);
      assert.deepEqual(previewIds(sent.at(-1)), pairs[index]);
      assert.doesNotMatch(sent.at(-1), /عنوان خاص|private-sheet|fixture:/u);
      await ask(choice + ' بعد ٥٠');
      assert.deepEqual(previewIds(sent.at(-1)), [pairs[index][1]]);
      await ask(choice + ' بعد ' + pairs[index][0]);
      assert.deepEqual(previewIds(sent.at(-1)), [pairs[index][1]]);
      await ask(choice + ' بعد ' + pairs[1 - index][1]);
      const notice = sent.at(-1);
      assert.match(notice, /رقم المتابعة لا يخصّ المدرّب المحدّد/u);
      assert.equal(notice.split('\n').at(-1), choice);
      assert.deepEqual(previewIds(notice), []);
      assert.doesNotMatch(notice, /أحمد|عنوان خاص|private-sheet|fixture:/u);
      await ask(notice.split('\n').at(-1));
      assert.deepEqual(previewIds(sent.at(-1)), pairs[index]);
    }
    await ask(`${command} ${month} #أحمد_سالم بعد ٥٠`);
    assert.deepEqual(previewIds(sent.at(-1)), [pairs[0][1]]);
  }
});

test('a crowded plan report menu keeps display names on one line and explains the result limit', async t => {
  const { request, options } = fixture(t);
  options.trainers = Array.from({ length: 11 }, (_, index) => ({
    id: `t${index + 1}`, alias: 'أحمد',
    name: index === 0 ? 'أحمد\nسالم\u202E' : index === 1 ? 'أحمد ' + 'أ'.repeat(200) : 'أحمد ' + (index + 1),
  }));
  const sent = [];
  const api = { async send(text) { sent.push(text); },
    get sheets() { assert.fail('choosing a trainer must not access Sheets'); } };
  await request('/planmissing ٢٠٢٦-٠٢ #أحمد بعد ٥٠', api, 316);
  assert.equal(sent.length, 1);
  const lines = sent[0].split('\n');
  assert.deepEqual(lines.slice(1, 3), ['• أحمد سالم · id t1', '/planmissing 2026-02 id t1']);
  assert.ok(lines[3].length < 130);
  assert.match(lines[3], /id t2$/u);
  assert.deepEqual(lines.filter(line => line.startsWith('/planmissing')), options.trainers.slice(0, 10)
    .map(trainer => `/planmissing 2026-02 id ${trainer.id}`));
  assert.match(lines.at(-1), /عُرض أول 10[^\n]+الاسم الكامل/u);
});

test('/pending تقييمات قديمة privately pages recorded legacy scores without changing them', async t => {
  const first = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
  const second = 'تقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١: ٩٠٪';
  const fence = String.fromCharCode(96).repeat(3);
  const broken = [first, fence, second].join('\n');
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة')");
    db.exec("UPDATE trainers SET active=0 WHERE id='b'; INSERT INTO trainers(id,name,alias,active) VALUES ('c','سارة أخرى','سارة',0), ('d','أحمد سابق','أحمد',0);");
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft)
      VALUES (?, ?, ?, '2027-01-01T12:00:00Z', ?, 'note', ?, ?)`);
    const add = (id, text = broken, review = 'recorded', trainer = 'a', draft = null) =>
      insert.run(id, 'fixture:' + id, text, trainer, review, draft);
    add(1, [first, fence, second, fence].join('\n'));
    add(2, broken, 'pending');
    add(3, broken, 'recorded', 'b');
    add(4, broken, 'recorded', 'a', '{}');
    add(5, [first, second].join('\n'));
    add(6, broken, 'pending', 'c');
    add(7, [first, fence, second, fence].join('\n'), 'recorded', 'd');
    for (let id = 11; id <= 32; id++) add(id);
    const phrase = second.replace(': ٩٠٪', ' بنسبة ٪٩٠');
    add(33, [first, phrase].join('\n'));
    add(34, [first, '«', phrase, '»'].join('\n'));
    add(35, [first, phrase, second].join('\n')); // Already recognizable before the new syntax.
    add(36, [first, phrase].join('\n'), 'pending');
    add(37, [first, phrase.replace('بنسبة', 'بِنِسْبَة')].join('\n'));
    add(38, [first.replace('٪', '％'), second.replace(': ٩٠٪', ' بِنِسْبَة ٩٠﹪')].join('\n'));
  });
  const archive = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM messages ORDER BY id').all(); } finally { db.close(); }
  };
  const before = archive(), sent = [];
  const api = { async send(text) { sent.push(text); },
    async upload() { assert.fail('list must not export'); },
    async card() { assert.fail('list must only show card IDs'); },
    get sheets() { assert.fail('list must not start sync'); } };
  const command = '/pending تقييمات قديمة';
  await request(command + ' #أحمد', api, 171, 99);
  await request(command + ' #أحمد', api, 171, 7, 'group');
  assert.equal(sent.length, 0);
  await request(command, api, 171);
  assert.match(sent[0], /حدّد المدرّب/u);
  await request(command + ' #أحمد', api, 172);
  await request(command + ' #أحمد', api, 172);
  assert.equal(sent.length, 2);
  const ids = text => [...text.matchAll(/\/kpicard (\d+)/gu)].map(x => Number(x[1]));
  assert.deepEqual(ids(sent[1]), Array.from({length: 20}, (_, i) => i + 11));
  const next = sent[1].match(/\/pending تقييمات قديمة بعد 30 id a/u)?.[0];
  assert.ok(next);
  await request(next, api, 173);
  assert.deepEqual(ids(sent[2]), [31,32,33,37,38]);
  assert.match(sent[2], /\/kpicard 33 · صيغة نسبة تعرّف عليها البوت لاحقًا/u);
  await request(command + ' id b', api, 174);
  assert.deepEqual(ids(sent[3]), [3]);
  await request(command + ' #سارة', api, 175);
  assert.deepEqual(ids(sent[4]), [3]);
  await request(command + ' بعد ٣ #سارة', api, 176);
  assert.match(sent[5], /لا توجد بطاقات تقييم قديمة أخرى/u);
  await request('/pending #سارة', api, 177);
  assert.match(sent[6], /لم أجد مدربًا مطابقًا/u, 'regular task lookup must not reactivate an archived trainer');
  for (const text of sent) assert.doesNotMatch(text, /جودة الشرح|٨٠٪|٩٠٪|٢٠٢٦-١٢|fixture:/u);
  assert.deepEqual(archive(), before);
});

test('/task opens only an archive request that belongs to the saved trainer', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','سارة','سارة');
    INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
      (61,'a','تكليف تجريبي','2026-01-15T15:00:00Z','2026-01-15T15:00:00Z'),
      (62,'a','تكليف تجريبي آخر','2026-01-15T15:00:00Z','2026-01-15T15:00:00Z'),
      (63,'a','تكليف بلا رابط','2026-01-15T15:00:00Z','2026-01-15T15:00:00Z');
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id,card_id,revision)
      VALUES (61,'fixture:61','طلب مطابق تجريبي','2026-01-15T12:00:00Z','request','recorded','a',61,161,3),
             (62,'fixture:62','طلب تجريبي لمدرّب آخر','2026-01-15T12:00:00Z','request','recorded','b',62,162,5);
    INSERT INTO settings(key,value) VALUES ('export_pending','1');
  `));
  const snapshot = () => {
    const db = openDb(filename);
    try { return [db.prepare('SELECT * FROM tasks ORDER BY id').all(),
      db.prepare('SELECT trainer_id,task_id,revision,card_id,pending_view FROM messages ORDER BY id').all(),
      db.prepare("SELECT * FROM settings WHERE key='export_pending'").get()]; }
    finally { db.close(); }
  };
  const before = snapshot(), cards = [], sent = [];
  const api = { async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card(id, value) { cards.push({ id, value }); return id; },
    async upload() { assert.fail('task lookup must not upload'); },
    get sheets() { assert.fail('task lookup must not sync'); } };
  await request('/task 62', api, 291, 99);
  await request('/task 62', api, 291, 7, 'group');
  assert.deepEqual([cards, sent], [[], []]);
  await request('/task ٦١', api, 292);
  await request('/task 62', api, 293);
  await request('/task 62', api, 293);
  await request('/task 63', api, 294);
  await request('/task 99', api, 295);
  assert.deepEqual(cards.map(card => card.id), [161]);
  assert.match(cards[0].value.text, /طلب مطابق تجريبي/u);
  assert.equal(sent[0].replyTo, 161);
  assert.equal(sent.length, 4);
  for (const pos of [1, 2]) assert.match(sent[pos].text, /تعذّر فتح البطاقة: رابط الطلب المحفوظ للتكليف غير صالح/u);
  assert.match(sent[3].text, /لم أجد تكليفًا بهذا الرقم/u);
  assert.ok(sent.every(({text}) => !/طلب تجريبي لمدرّب آخر|2026-01-15/u.test(text)));
  assert.deepEqual(snapshot(), before);
});

test('/pending روابط الطلبات privately pages broken request links without side effects', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias,active) VALUES ('a','أحمد سالم','أحمد',0),('b','أحمد مروان','أحمد',1)");
    const put = db.prepare("INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reminder_for) VALUES (?,?,'عنوان خاص تجريبي',?,'2026-01-15T15:00:00Z','2026-01-15T15:00:00Z')");
    const link = db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id) VALUES (?,?,'نص خاص تجريبي','2026-01-15T10:00:00Z',?,'recorded',?,?)");
    for (let id = 1; id <= 27; id++) put.run(id, id === 26 ? 'b' : 'a', id === 27 ? 'done' : 'waiting');
    link.run(1,'fixture:1','request','a',1);
    link.run(2,'fixture:2','note','a',2);
    link.run(3,'fixture:3','request','b',3);
    link.run(4,'fixture:4','request','a',null);
    link.run(5,'fixture:5','request','a',1);
    db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')");
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return [db.prepare('SELECT * FROM tasks ORDER BY id').all(),db.prepare('SELECT * FROM messages ORDER BY id').all()]; }
    finally { db.close(); }
  };
  const before = snapshot(), sent = [], command = '/pending روابط الطلبات';
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('report must not open cards'); },
    async upload() { assert.fail('report must not export'); },
    get sheets() { assert.fail('report must not sync'); } };
  await request(command, api, 230, 99);
  await request(command, api, 230, 7, 'group');
  assert.deepEqual(sent, []);
  await request(command + ' #أحمد_سالم', api, 230);
  await request(command + ' #أحمد_سالم', api, 230);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /#2 · السجل ليس طلبًا/u);
  assert.match(sent[0], /#3 · المدرّب في الأرشيف لا يطابق التكليف/u);
  assert.match(sent[0], /#4 · الطلب القديم بلا رقم تكليف مرتبط/u);
  assert.match(sent[0], /#5 · الطلب مرتبط برقم تكليف مختلف/u);
  assert.match(sent[0], /#6 · الطلب الأصلي غير موجود/u);
  assert.doesNotMatch(sent[0], /#1\b|#26\b|#27\b/u);
  const next = sent[0].match(/\/pending روابط الطلبات بعد 21 id a/u)?.[0];
  assert.ok(next);
  await request(next, api, 231);
  assert.deepEqual([...sent.at(-1).matchAll(/#(\d+) ·/gu)].map(x => Number(x[1])), [22,23,24,25]);
  await request(command + ' id b', api, 232);
  assert.match(sent.at(-1), /#26 · الطلب الأصلي غير موجود/u);
  await request(command + ' بعد ٢١ #أحمد_سالم', api, 233);
  assert.deepEqual([...sent.at(-1).matchAll(/#(\d+) ·/gu)].map(x => Number(x[1])), [22,23,24,25]);
  await request(command + ' بعد ٣٠ #أحمد', api, 234);
  const menu = sent.at(-1);
  assert.match(menu, /أكثر من مدرب[^\n]+من البداية/u);
  assert.match(menu, /أحمد سالم \(غير نشط\)/u);
  assert.doesNotMatch(menu, /بعد 30/u);
  const choices = [...menu.matchAll(/\/pending روابط الطلبات id ([ab])$/gmu)];
  assert.deepEqual(choices.map(([, id]) => id).sort(), ['a', 'b']);
  for (const [index, [choice, id]] of choices.entries()) {
    await request(choice, api, 235 + index);
    const ids = [...sent.at(-1).matchAll(/#(\d+) ·/gu)].map(x => Number(x[1]));
    assert.deepEqual(ids, id === 'a' ? Array.from({ length: 20 }, (_, i) => i + 2) : [26]);
  }
  for (const line of sent) assert.doesNotMatch(line, /نص خاص|عنوان خاص|\/task |fixture:|2026-01-15/u);
  assert.deepEqual(snapshot(), before);
});

test('/sync summarizes open broken request links even without queued cards or deadlines', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','مدرّب تجريبي أول'),('b','مدرّب تجريبي ثان');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES
      (701,'a','عنوان خاص','waiting'),(702,'b','عنوان آخر','following'),
      (703,'a','تكليف سليم','waiting'),(704,'a','تكليف مغلق','done');
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id) VALUES
      (701,'fixture:701','نص خاص','2026-01-15T09:00:00Z','request','pending','a',701),
      (703,'fixture:703','طلب سليم','2026-01-15T09:00:00Z','request','recorded','a',703);
  `));
  const current = () => {
    const db = openDb(filename);
    try { return ['tasks', 'messages'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()); }
    finally { db.close(); }
  };
  const before = current(), sent = [];
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('status must not open cards'); },
    async upload() { assert.fail('status must not export'); } };
  const count = /تكليفات مفتوحة بروابط طلبات غير صالحة: 2 · \/pending روابط الطلبات(?:\n|$)/u;
  await request('/sync', api, 240, 99);
  await request('/sync', api, 240, 7, 'group');
  assert.deepEqual(sent, []);
  for (const [i, command] of ['/sync', '/sync 2026-01 id a'].entries()) {
    await request(command, api, 240 + i);
    assert.match(sent.at(-1), count);
    assert.doesNotMatch(sent.at(-1), /#70[1-4]\b|عنوان خاص|عنوان آخر|نص خاص|fixture:|بطاقات موقوفة بسبب رابط طلب/u);
  }
  await request('/pending روابط الطلبات', api, 242);
  assert.deepEqual([...sent.at(-1).matchAll(/^• #(\d+)/gmu)].map(([, id]) => Number(id)), [701, 702]);
  assert.match(sent.at(-1), /#701 · الطلب غير مسجّل/u);
  assert.match(sent.at(-1), /#702 · الطلب الأصلي غير موجود/u);
  assert.deepEqual(current(), before);
});

test('ambiguous trainer choices restart intake and delivery review without losing the active filter', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد سالم','أحمد'),('b','أحمد مروان','أحمد');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome) VALUES
      (301,'fixture:301','نص خاص','2026-01-15T08:00:00Z','a','unknown','pending',NULL),
      (302,'fixture:302','نص خاص','2026-01-15T09:00:00Z','b','unknown','pending',NULL),
      (303,'fixture:303','نص خاص','2026-01-15T10:00:00Z','a','note','recorded',NULL),
      (304,'fixture:304','نص خاص','2026-01-15T11:00:00Z','a','unknown','pending',NULL),
      (305,'fixture:305','نص خاص','2026-01-15T12:00:00Z','b','unknown','pending',NULL),
      (306,'fixture:306','نص خاص','2026-01-15T09:00:00Z',NULL,'unknown','pending',NULL),
      (307,'fixture:307','نص خاص','2026-01-15T12:00:00Z',NULL,'unknown','pending',NULL),
      (311,'fixture:311','نص خاص','2026-01-15T08:00:00Z','a','reply','pending','done'),
      (312,'fixture:312','نص خاص','2026-01-15T09:00:00Z','b','reply','pending','done'),
      (313,'fixture:313','نص خاص','2026-01-15T09:15:00Z','a','reply','pending','followup'),
      (314,'fixture:314','نص خاص','2026-01-15T11:00:00Z','a','reply','pending','done'),
      (315,'fixture:315','نص خاص','2026-01-15T12:00:00Z','b','reply','pending','done'),
      (316,'fixture:316','نص خاص','2026-01-15T12:15:00Z','b','reply','pending','followup');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const snapshot = () => {
    const db = openDb(filename);
    try {
      return [db.prepare('SELECT * FROM messages ORDER BY id').all(),
        db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'pending_report:*' ORDER BY key").all()];
    } finally { db.close(); }
  };
  const before = snapshot(), reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('review must not open or edit cards'); },
    async upload() { assert.fail('review must not export'); } };
  let id = 330;
  const ask = command => request(command, api, id++);
  const rows = () => [...reports.at(-1).matchAll(/^• رسالة #(\d+)/gmu)].map(match => Number(match[1]));
  for (const [command, expected] of [
    ['/pending فرز', [[301, 304], [302, 305]]],
    ['/pending مراجعة تسليم', [[311, 314], [312, 315]]],
  ]) {
    await ask(command + ' بعد ٣٠٣ #أحمد');
    const menu = reports.at(-1);
    assert.match(menu, /أكثر من مدرب[^\n]+من البداية/u);
    assert.doesNotMatch(menu, /بعد 303/u);
    const choices = menu.split('\n').slice(1).map(line => line.slice(line.indexOf('/pending'))).sort();
    assert.deepEqual(choices, [command + ' id a', command + ' id b']);
    for (const [index, choice] of choices.entries()) {
      await ask(choice);
      assert.deepEqual(rows(), expected[index]);
    }
    await ask(command + ' بعد ٣٠٣ id a');
    assert.deepEqual(rows(), [expected[0][1]]);
  }
  await ask('/pending فرز بلا مدرب بعد ٣٠٣');
  assert.deepEqual(rows(), [307]);
  for (const report of reports) assert.doesNotMatch(report, /نص خاص|fixture:/u);
  assert.deepEqual(snapshot(), before);
});

test('choosing among matching trainers restarts correction review without losing a valid continuation', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد سالم','أحمد'),('b','أحمد مروان','أحمد');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft) VALUES
      (401,'fixture:401','محتوى خاص','2026-01-15T07:00:00Z','a','note','recorded','{"type":"note","trainer_id":"a","task_id":null}'),
      (302,'fixture:302','محتوى خاص','2026-01-15T10:00:00Z','a','note','recorded',NULL),
      (201,'fixture:201','محتوى خاص','2026-01-15T11:00:00Z','a','note','recorded','{"type":"note","trainer_id":"a","task_id":null}'),
      (402,'fixture:402','محتوى خاص','2026-01-15T08:00:00Z','b','note','recorded','{"type":"note","trainer_id":"b","task_id":null}'),
      (202,'fixture:202','محتوى خاص','2026-01-15T12:00:00Z','b','note','recorded','{"type":"note","trainer_id":"b","task_id":null}');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  const snapshot = () => {
    const db = openDb(filename);
    try {
      return [db.prepare('SELECT * FROM messages ORDER BY id').all(),
        db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'pending_report:*' ORDER BY key").all()];
    } finally { db.close(); }
  };
  const before = snapshot(), reports = [], command = '/pending تصحيح';
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('review must not open or edit a card'); },
    async upload() { assert.fail('review must not export'); } };
  const rows = report => Array.from(report.matchAll(/^• رسالة #(\d+)/gmu), match => Number(match[1]));
  await request(command + ' بعد ٣٠٢ #أحمد', api, 320);
  assert.match(reports[0], /أكثر من مدرب[^\n]+من البداية/u);
  const choices = [...reports[0].matchAll(/\/pending تصحيح id ([ab])$/gmu)];
  assert.deepEqual(choices.map(([, id]) => id).sort(), ['a', 'b']);
  for (const [index, [choice, id]] of choices.entries()) {
    await request(choice, api, 321 + index);
    assert.deepEqual(rows(reports.at(-1)), id === 'a' ? [401, 201] : [402, 202]);
  }
  // The previous page's draft was resolved, but its saved position still works.
  await request(command + ' بعد ٣٠٢ id a', api, 323);
  assert.deepEqual(rows(reports.at(-1)), [201]);
  assert.match(reports.at(-1), /^\/correction 201$/mu);
  assert.doesNotMatch(reports.at(-1), /استبدل الرقم/u);
  await request(command + ' بعد ٣٠٢ #أحمد_مروان', api, 324);
  assert.match(reports.at(-1), /رقم المتابعة غير متاح[^\n]+الأمر \/pending تصحيح id b/u);
  assert.deepEqual(rows(reports.at(-1)), []);
  await request(command + ' بعد ٤٠٢ #أحمد_مروان', api, 325);
  assert.deepEqual(rows(reports.at(-1)), [202]);
  for (const report of reports) assert.doesNotMatch(report, /محتوى خاص|fixture:|trainer_id/u);
  assert.deepEqual(snapshot(), before);
});

test('correction queue keeps blocked drafts visible without offering an unusable card shortcut', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سامي'),('c','باسل'),('d','رامي');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES
      (81,'a','عنوان خاص','waiting'),(82,'b','عنوان آخر','waiting'),
      (84,'c','عنوان خاص','done'),(85,'d','عنوان خاص','done');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,draft,card_id,pending_view) VALUES
      (81,'fixture:81','طلب خاص','2026-01-15T08:00:00Z','a','request','pending',81,'{synthetic private draft',181,NULL),
      (82,'fixture:82','طلب آخر','2026-01-15T09:00:00Z','b','request','recorded',82,'{"type":"request","trainer_id":"b","task_id":null}',182,NULL),
      (83,'fixture:83','رد خاص','2026-01-15T10:00:00Z','b','reply','pending',NULL,'{"type":"reply","trainer_id":"b","task_id":82}',183,NULL),
      (84,'fixture:84','طلب خاص','2026-01-15T07:00:00Z','c','request','pending',84,'{synthetic private draft',184,NULL),
      (85,'fixture:85','طلب خاص','2026-01-15T11:00:00Z','d','request','pending',85,'{synthetic private draft',185,'{}');
  `));
  const records = () => {
    const db = openDb(filename);
    try { return ['messages','tasks'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()); }
    finally { db.close(); }
  };
  const before = records(), sent = [];
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('listing corrections must not open a card'); },
    async upload() { assert.fail('listing corrections must not export'); } };
  await request('/pending تصحيح', api, 244);
  assert.match(sent[0], /مسودّات التصحيح المعلّقة: 5/u);
  assert.deepEqual([...sent[0].matchAll(/^• رسالة #(\d+)/gmu)].map(([, id]) => Number(id)), [84, 81, 82, 83, 85]);
  assert.match(sent[0], /#81[^\n]+مسودّة موقوفة: رابط الطلب غير صالح؛ الطلب غير مسجّل/u);
  assert.match(sent[0], /#83[^\n]+تصحيح بانتظار المراجعة/u);
  assert.match(sent[0], /^\/correction 82$/mu);
  assert.match(sent[0], /استبدل الرقم برقم رسالتها/u);
  assert.ok(sent[0].length <= 4096);
  assert.match(sent[0], /#81[^\n]+أرسل:\n\/pending روابط الطلبات بعد 80$/u);
  await request('/pending تصحيح id a', api, 245);
  assert.match(sent[1], /مسودّات التصحيح المعلّقة: 1/u);
  assert.doesNotMatch(sent[1], /\/correction\s|#8[2-5]/u);
  await request(sent[1].split('\n').at(-1), api, 246);
  assert.match(sent.at(-1), /#81 · الطلب غير مسجّل/u);
  await request('/pending تصحيح id c', api, 247);
  assert.match(sent.at(-1), /للمسودّات الموقوفة، راجع الطلب المؤرشف/u);
  assert.match(sent.at(-1), /#84[^\n]+رابط الطلب غير صالح؛ الطلب غير مسجّل/u);
  assert.doesNotMatch(sent.at(-1), /\/pending روابط|\/pending بطاقات|\/correction/u);
  await request('/pending تصحيح id d', api, 248);
  const blockedShortcut = sent.at(-1).split('\n').at(-1);
  assert.equal(blockedShortcut, '/pending بطاقات موقوفة بعد 84');
  await request(blockedShortcut, api, 249);
  assert.match(sent.at(-1), /رسالة #85[^\n]+الطلب غير مسجّل/u);
  assert.doesNotMatch(sent.at(-1), /#8[1-4]/u);
  for (const line of sent) {
    assert.doesNotMatch(line, /\/correction 81|ألغِها من البطاقة|synthetic|fixture:|عنوان خاص|طلب خاص|رد خاص/u);
  }
  assert.deepEqual(records(), before);
});

test('blocked correction drafts explain the saved link problem without opening cards', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','مدرّب مختلف');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES
      (92,'a','private task','waiting'), (93,'a','private task','waiting'),
      (94,'b','private task','done'), (95,'a','private task','done'),
      (96,'a','private task','waiting');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,draft) VALUES
      (91,'fixture:91','private request','2026-01-15T10:00:00Z','a','request','recorded',91,'{}'),
      (92,'fixture:92','private request','2026-01-15T10:00:00Z','a','request','recorded',NULL,'{}'),
      (93,'fixture:93','private request','2026-01-15T10:00:00Z','a','request','recorded',999,'{}'),
      (94,'fixture:94','private request','2026-01-15T10:00:00Z','a','request','recorded',94,'{}'),
      (95,'fixture:95','private request','2026-01-15T10:00:00Z','a','request','recorded',95,'{}'),
      (96,'fixture:96','private request','2026-01-15T10:00:00Z','a','request','recorded',96,'{"type":"request","trainer_id":"a","task_id":null}');
  `));
  const stored = () => {
    const db = openDb(filename);
    try { return ['messages','tasks'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()); }
    finally { db.close(); }
  };
  const before = stored(), reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('the diagnostic must not open cards'); },
    async upload() { assert.fail('the diagnostic must not export'); } };
  await request('/pending تصحيح id a', api, 250, 99);
  await request('/pending تصحيح id a', api, 250, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/pending تصحيح id a', api, 250);
  assert.equal(reports.length, 1);
  const page = reports[0];
  for (const [id, reason] of [[91,'سجلّ التكليف مفقود'],[92,'الطلب بلا رقم تكليف مرتبط'],
    [93,'الطلب مرتبط بتكليف آخر'],[94,'مدرّب الطلب لا يطابق التكليف']]) {
    assert.match(page, new RegExp(`^• رسالة #${id}[^\\n]+رابط الطلب غير صالح؛ ${reason}$`, 'mu'));
    assert.doesNotMatch(page, new RegExp(`^/correction ${id}$`, 'mu'));
  }
  assert.match(page, /#95[^\n]+مسودّة غير قابلة للقراءة/u);
  assert.match(page, /#96[^\n]+تصحيح بانتظار المراجعة/u);
  assert.match(page, /^\/correction 95$/mu);
  assert.doesNotMatch(page, /private|مدرّب مختلف|999|fixture:|trainer_id/u);
  assert.ok(page.length <= 4096);
  assert.deepEqual(stored(), before);
});

test('/sync counts blocked correction drafts even when a closed task has no queued card', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','مدرّب الاختبار'),('b','مدرّب خاص آخر');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES
      (51,'a','private open','waiting'),(52,'b','private closed','done'),
      (53,'a','private active','waiting'),(54,'b','private excluded','done');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,draft,original_text,received_at) VALUES
      (51,'synthetic:51','a','request','pending',51,'{}','private request','2026-01-15T10:00:00Z'),
      (52,'synthetic:52','b','request','recorded',NULL,'{}','private request','2026-01-15T10:00:00Z'),
      (53,'synthetic:53','a','request','recorded',53,'{}','private request','2026-01-15T10:00:00Z'),
      (54,'synthetic:54','b','request','excluded',54,'{}','private request','2026-01-15T10:00:00Z');
  `));
  const db = openDb(filename);
  t.after(() => db.close());
  const snapshot = () => ['tasks','messages'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  const before = snapshot(), reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('/sync must not open a card'); },
    async upload() { assert.fail('/sync must not schedule an export'); },
    get sheets() { assert.fail('/sync must not read Sheets'); } };
  const count = /مسودّات تصحيح معلّقة: 3 · \/pending تصحيح/u;
  await request('/sync 2026-01 id a', api, 254, 99);
  await request('/sync 2026-01 id a', api, 254, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/sync 2026-01 id a', api, 254);
  assert.match(reports[0], /بانتظار قرار المنسّق \(كلّ المدرّبين\)/u);
  assert.match(reports[0], count);
  assert.match(reports[0], /منها مسودّات موقوفة بسبب رابط الطلب: 2/u);
  assert.match(reports[0], /تكليفات مفتوحة بروابط طلبات غير صالحة: 1/u);
  assert.deepEqual(snapshot(), before);
  db.exec("UPDATE messages SET review='recorded' WHERE id=51");
  const withClosedBlocked = snapshot();
  await request('/sync', api, 255);
  assert.match(reports[1], count);
  assert.match(reports[1], /منها مسودّات موقوفة بسبب رابط الطلب: 1/u);
  assert.doesNotMatch(reports[1], /تكليفات مفتوحة بروابط طلبات غير صالحة|بطاقات موقوفة بسبب رابط طلب/u);
  assert.deepEqual(snapshot(), withClosedBlocked);
  db.exec('UPDATE messages SET task_id=id WHERE id=52');
  const repaired = snapshot();
  await request('/sync', api, 256);
  assert.match(reports[2], count);
  assert.doesNotMatch(reports[2], /منها مسودّات موقوفة بسبب رابط الطلب/u);
  assert.deepEqual(snapshot(), repaired);
  assert.ok(reports.every(text => !/private|مدرّب خاص آخر|#[5][1-4]|synthetic:|\{\}/u.test(text)));
});

test('the blocked correction filter keeps only blocked drafts and keeps scope across pages', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد الأول','أحمد'),('b','أحمد الثاني','أحمد');
    WITH RECURSIVE ids(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM ids WHERE id<25)
      INSERT INTO tasks(id,trainer_id,title,status)
      SELECT id,CASE WHEN id=24 THEN 'b' ELSE 'a' END,'private task','done' FROM ids;
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,draft,original_text,received_at)
      SELECT id,'synthetic:'||id,trainer_id,'request',
        CASE WHEN id=25 THEN 'excluded' ELSE 'recorded' END,
        CASE WHEN id=23 THEN id ELSE NULL END,'{}','private request','2026-01-15T10:00:00Z'
      FROM tasks;
  `));
  const reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('listing must not open a card'); },
    async upload() { assert.fail('listing must not export'); } };
  const db = openDb(filename);
  t.after(() => db.close());
  const snapshot = () => db.prepare('SELECT id,trainer_id,review,task_id,draft FROM messages ORDER BY id').all();
  const before = snapshot();
  const command = '/pending تصحيح موقوفة';
  await request(command, api, 260, 99);
  await request(command, api, 260, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/sync', api, 260);
  assert.match(reports[0], /منها مسودّات موقوفة بسبب رابط الطلب: 23 · \/pending تصحيح موقوفة/u);
  await request(command + ' بعد 20 #أحمد', api, 261);
  const scoped = reports[1].match(/(\/pending تصحيح موقوفة id a)$/mu)?.[1];
  assert.ok(scoped);
  assert.match(reports[1], /من البداية/u);
  await request(scoped, api, 262);
  const first = reports[2], ids = text => [...text.matchAll(/^• رسالة #(\d+)/gmu)].map(m => Number(m[1]));
  assert.match(first, /مسودّات التصحيح الموقوفة: 22/u);
  assert.deepEqual(ids(first), Array.from({ length: 20 }, (_, i) => i + 1));
  const next = first.match(/^(\/pending تصحيح موقوفة بعد 20 id a)$/mu)?.[1];
  assert.ok(next);
  assert.deepEqual(snapshot(), before);
  db.exec('UPDATE messages SET task_id=id WHERE id=20');
  const repaired = snapshot();
  await request(next, api, 263);
  assert.deepEqual(ids(reports[3]), [21, 22]);
  assert.match(reports[3], /مسودّات التصحيح الموقوفة: 21/u);
  assert.doesNotMatch(reports[3], /لبقية الرسائل/u);
  await request('/pending correction blocked id b', api, 264);
  assert.deepEqual(ids(reports[4]), [24]);
  await request(command + ' بعد 99 id a', api, 265);
  assert.match(reports[5], /ابدأ من جديد بالأمر \/pending تصحيح موقوفة id a/u);
  await request('/pending تصحيح\nموقوفة id a', api, 266);
  assert.match(reports[6], /في سطر واحد/u);
  assert.ok(reports.every(text => text.length <= 4096 && !/private request|synthetic:|\/correction \d/u.test(text)));
  assert.deepEqual(snapshot(), repaired);
});

test('blocked correction aliases include an inactive trainer only while that trainer has a blocked draft', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias,active) VALUES ('a','مدرّب حالي','مشترك',1),('b','مدرّب سابق','مشترك',0);
    INSERT INTO tasks(id,trainer_id,title,status) VALUES
      (71,'a','private task','waiting'),(72,'b','private task','done');
    INSERT INTO messages(id,message_key,trainer_id,received_at,type,review,task_id,draft,original_text) VALUES
      (71,'fixture:71','a','2026-01-15T10:00:00Z','request','recorded',NULL,'{}','private text'),
      (72,'fixture:72','b','2026-01-15T11:00:00Z','request','recorded',72,'{}','private text');
  `));
  const reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('lists must not open cards'); },
    async upload() { assert.fail('lists must not export'); } };
  const db = openDb(filename);
  t.after(() => db.close());
  const read = () => db.prepare('SELECT id,trainer_id,task_id,draft FROM messages ORDER BY id').all();
  const initial = read(), command = '/pending تصحيح موقوفة';
  await request(command + ' #مشترك', api, 270);
  assert.match(reports[0], /مسودّات التصحيح الموقوفة: 1[^\n]+مدرّب حالي/u);
  assert.match(reports[0], /رسالة #71/u);
  assert.doesNotMatch(reports[0], /أكثر من مدرب|مدرّب سابق|رسالة #72/u);
  await request('/pending تصحيح #مشترك', api, 271);
  assert.match(reports[1], /أكثر من مدرب/u);
  assert.match(reports[1], /مدرّب سابق \(غير نشط\): \/pending تصحيح id b/u);
  await request(command + ' id b', api, 272);
  assert.match(reports[2], /لا توجد مسودّات تصحيح موقوفة[^\n]+مدرّب سابق/u);
  assert.deepEqual(read(), initial);

  db.exec('UPDATE messages SET task_id=NULL WHERE id=72');
  const broken = read();
  await request(command + ' بعد 71 #مشترك', api, 273);
  assert.match(reports[3], /أكثر من مدرب[^\n]+من البداية/u);
  const choice = reports[3].match(/مدرّب سابق \(غير نشط\): (\/pending تصحيح موقوفة id b)$/mu)?.[1];
  assert.ok(choice);
  assert.doesNotMatch(reports[3], /بعد 71/u);
  await request(choice, api, 274);
  assert.match(reports[4], /رسالة #72[^\n]+الطلب بلا رقم تكليف مرتبط/u);
  assert.doesNotMatch(reports[4], /رسالة #71|\/correction/u);
  assert.deepEqual(read(), broken);

  db.exec('UPDATE messages SET task_id=id WHERE id=72');
  await request(command + ' #مشترك', api, 275);
  assert.doesNotMatch(reports[5], /أكثر من مدرب|مدرّب سابق/u);
  assert.match(reports[5], /رسالة #71/u);
  assert.deepEqual(read(), initial);
  assert.ok(reports.every(text => !/private text|fixture:/u.test(text)));
});

test('a crowded shared /pending alias explains the result cap and keeps names and commands on one line', async t => {
  const { request, filename } = fixture(t, db => {
    const train = db.prepare("INSERT INTO trainers(id,name,alias) VALUES (?,?,'مشترك')");
    const draft = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,received_at,type,review,original_text,draft)
      VALUES (?,?,?,'2026-01-15T10:00:00Z','request','recorded','private title','{}')`);
    for (let i = 1; i <= 14; i++) {
      const id = 't' + String(i).padStart(2, '0');
      const name = i === 1 ? id + '\n\u202Eمدرّب\u0001أول' : id + ' ' + '📎'.repeat(i === 2 ? 80 : 1);
      train.run(id, name);
      draft.run(200 + i, 'synthetic:' + id, id);
    }
  });
  const reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('chooser must not open a card'); },
    async upload() { assert.fail('chooser must not export'); } };
  const db = openDb(filename);
  t.after(() => db.close());
  const drafts = () => db.prepare('SELECT id,trainer_id,draft FROM messages ORDER BY id').all();
  const before = drafts();
  await request('/pending تصحيح موقوفة بعد 201 #مشترك', api, 280);
  const menu = reports[0];
  assert.match(menu, /أكثر من مدرب[^\n]+من البداية/u);
  assert.match(menu, /عُرض أول 12 من 14 مدرّبًا/u);
  assert.match(menu, /^t01 مدرّب أول: \/pending تصحيح موقوفة id t01$/mu);
  assert.doesNotMatch(menu, /\p{Bidi_Control}|\u0001|بعد 201|private title|synthetic:/u);
  assert.ok(menu.length <= 4096 && menu.isWellFormed());
  const choices = [...menu.matchAll(/(\/pending تصحيح موقوفة id (t\d+))$/gmu)];
  assert.deepEqual(choices.map(([, , id]) => id), Array.from({ length: 12 }, (_, i) => 't' + String(i + 1).padStart(2, '0')));
  await request(choices[0][1], api, 281);
  assert.match(reports[1], /رسالة #201[^\n]+سجلّ التكليف مفقود/u);
  assert.doesNotMatch(reports[1], /رسالة #20[2-9]/u);
  await request('/pending تصحيح موقوفة id t14', api, 282);
  assert.match(reports[2], /رسالة #214[^\n]+سجلّ التكليف مفقود/u);
  assert.doesNotMatch(reports[2], /رسالة #201|private title/u);
  assert.deepEqual(drafts(), before);
});

test('private reports treat forwarded command text as content, not a new request', async t => {
  const { options, filename } = fixture(t);
  const { isHelpRequest } = require('../src/help');
  const { parsePendingRequest } = require('../src/summary');
  const { parseSyncRequest, parseKpiHoldsRequest } = require('../src/sync-report');
  const cases = [
    ['/help', isHelpRequest, /\/pending متأخر/u],
    ['/pending ٧ أيام', parsePendingRequest, /تكليفات/u],
    ['/sync ٢٠٢٦-٠١', parseSyncRequest, /OneDrive/u],
    ['/kpiholds ٢٠٢٦-٠١', parseKpiHoldsRequest, /لا توجد استثناءات تقييم فعّالة/u],
  ];
  const output = [];
  const api = {
    async send(text, replyTo) { output.push({ text, replyTo }); },
    async card() { assert.fail('these reports must not open cards'); },
    async upload() { assert.fail('these reports must not start uploads'); },
    sheets: { async read() { assert.fail('these reports must not read Sheets'); },
      async write() { assert.fail('these reports must not write Sheets'); } },
  };
  const dispatch = message => run({ ...options, api, update: { message } });
  const direct = (text, message_id) => ({ text, message_id, from: { id: 7 },
    chat: { id: 7, type: 'private' }, date: 1768478400 });
  for (const [index, [command, parse]] of cases.entries()) {
    const message = direct(command, 70 + index);
    assert.ok(parse(message));
    assert.ok(!parse({ ...message, forward_origin: { type: 'hidden_user', date: 1768478300 } }));
    // Test actual delivery with legacy metadata, not merely the parser.
    await dispatch({ ...message, forward_date: 1768478300 });
  }
  assert.deepEqual(output, [], 'no private report was requested directly');
  const db = openDb(filename);
  try {
    assert.deepEqual(db.prepare(`SELECT key FROM settings WHERE key GLOB 'help:7:7[0-3]'
      OR key GLOB 'pending_report:7:7[0-3]' OR key GLOB 'sync_report:7:7[0-3]'
      OR key GLOB 'kpi_holds_report:7:7[0-3]'`).all(), []);
  } finally { db.close(); }

  for (const [index, [command, , heading]] of cases.entries()) {
    const message = direct(command, 80 + index);
    await dispatch(message);
    assert.equal(output.length, index + 1);
    assert.equal(output.at(-1).replyTo, message.message_id);
    assert.match(output.at(-1).text, heading);
  }
});

test('forwarded numbered commands do not reopen task, evaluation or correction cards', async t => {
  const { cardLookupInput } = require('../src/bot');
  const { options, filename, request } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title) VALUES (41,'a','تكليف تجريبي محفوظ');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id,draft) VALUES
      (41,'fixture-task','أرسل التقرير التجريبي','2026-01-15T10:00:00Z','a','request','recorded',41,141,NULL),
      (42,'fixture-score','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-15T10:00:00Z','a','note','recorded',NULL,142,NULL),
      (43,'fixture-edit','مسودّة تصحيح تجريبية','2026-01-15T10:00:00Z','a','note','recorded',NULL,143,
        '{"type":"note","trainer_id":"a","task_id":null}');
    UPDATE messages SET card_view='{}' WHERE id IN (41,42,43);
  `));
  options.trainers = [{ id: 'a', name: 'أحمد' }];
  const events = [];
  const api = {
    async card(id) { events.push(['card', id]); return id; },
    async send(text, replyTo) { events.push(['send', text, replyTo]); },
    async upload() { assert.fail('card lookup must not upload'); },
    sheets: { async read() { assert.fail('must not read Sheets'); }, async write() { assert.fail('must not write Sheets'); } },
  };
  const read = action => {
    const db = openDb(filename);
    try { return action(db); } finally { db.close(); }
  };
  const snapshot = () => read(db => [
    db.prepare('SELECT * FROM tasks ORDER BY id').all(),
    db.prepare('SELECT * FROM messages ORDER BY id').all(),
    db.prepare("SELECT * FROM settings WHERE key GLOB '*_lookup:*' ORDER BY key").all(),
  ]);
  const before = snapshot();
  const cases = [['/task ٤١', 141], ['/kpicard ٤٢', 142], ['/correction ٤٣', 143]];
  for (const [index, [text]] of cases.entries()) {
    await run({ ...options, api, update: { message: {
      message_id: 70 + index, chat: { id: 7, type: 'private' }, from: { id: 7 }, text, forward_date: 1768478300,
    } } });
  }
  assert.deepEqual(events, [], 'forwarded lookalikes must not open stored cards');
  assert.deepEqual(snapshot(), before, 'no lookup receipt, draft change or card update');
  for (const kind of ['task', 'card', 'review', 'reply', 'intake', 'correction', 'kpigroup', 'kpicard']) {
    const message = { message_id: 73, text: '/' + kind + ' ٤٢' };
    assert.deepEqual(cardLookupInput(message), { kind, id: 42 });
    for (const separator of ['\n', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029']) {
      assert.deepEqual(cardLookupInput({ ...message, text: '/' + kind + separator + '٤٢' }), { kind, id: NaN });
    }
    assert.equal(cardLookupInput({ ...message, forward_date: 1768478300 }), null);
    assert.equal(cardLookupInput({ ...message, forward_origin: { type: 'user' } }), null);
  }

  const edit = openDb(filename);
  try { edit.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')"); }
  finally { edit.close(); }
  for (const [index, [text, cardId]] of cases.entries()) {
    await request(text, api, 80 + index);
    assert.equal(events.length, (index + 1) * 2);
    assert.deepEqual(events.at(-2), ['card', cardId]);
    assert.equal(events.at(-1)[2], cardId);
  }
  assert.equal(read(db => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value), '1');
  assert.deepEqual(snapshot().slice(0, 2), before.slice(0, 2), 'direct viewing leaves the task and correction draft unchanged');
});

test('/pending توضيح الموعد explains a foreign clock without exposing it or changing reminders', async t => {
  const at = '2026-01-15T12:00:00Z';
  const original = 'أرسل التقرير بكرا GMT+3 الساعة ٥ المسا';
  const foreign = JSON.stringify(parseDue(original, at).draft);
  const ordinary = JSON.stringify(parseDue('التسليم بكرا الصبح', at).draft);
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','مدرب أول','أحمد'),('b','مدرب ثان','سليم')");
    const insert = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,status,last_reminder_for) VALUES (?,?,?,?,?,'waiting',?)");
    insert.run(1, 'a', original, null, foreign, null);
    insert.run(2, 'a', 'تعديل موعد محفوظ GMT+3', '2026-01-14T14:30:00Z', foreign, '2026-01-14T14:30:00Z');
    insert.run(3, 'a', 'اختيار ساعة', null, ordinary, null);
    insert.run(4, 'b', 'موعد مدرب آخر', null, foreign, null);
    const link = db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES (?,?,?,?,?,'request','recorded',?)");
    for (const [id, trainer] of [[1, 'a'], [2, 'a'], [3, 'a'], [4, 'b']]) {
      link.run(id, 'fixture:zone:' + id, original, at, trainer, id);
    }
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('export_pending', '1');
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return [db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()]; }
    finally { db.close(); }
  };
  const before = snapshot(), sent = [];
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('diagnostics must not edit cards'); },
    async upload() { assert.fail('diagnostics must not start exports'); } };
  const command = '/pending توضيح الموعد #أحمد';
  await request(command, api, 80, 99);
  await request(command, api, 81, 7, 'group');
  assert.deepEqual(sent, []);
  await request(command, api, 82);
  assert.match(sent[0], /تكليف #1[^\n]+موعد بانتظار التحديد · توقيت مختلف؛ حدّد الموعد بتوقيت القدس · \/task 1/u);
  assert.match(sent[0], /تكليف #2[^\n]+2026-01-14 16:30 \(متأخر\) · تعديل الموعد بانتظار الاختيار · توقيت مختلف؛ حدّد الموعد بتوقيت القدس · \/task 2/u);
  assert.match(sent[0], /اختيار ساعة[^\n]+موعد بانتظار التحديد · \/task 3/u);
  assert.doesNotMatch(sent[0], /GMT\+3|الساعة ٥|موعد مدرب آخر/u);
  await request('/pending', api, 83);
  assert.doesNotMatch(sent[1], /توقيت مختلف؛ حدّد الموعد/u);
  assert.equal(sent.length, 2);
  assert.deepEqual(snapshot(), before);
});

test('/pending توضيح الموعد توقيت isolates valid foreign zone drafts and keeps trainer scope', async t => {
  const at = '2026-01-15T12:00:00Z';
  const raw = 'أرسل التقرير بكرا GMT+3 الساعة ٥ المسا';
  const zone = JSON.stringify(parseDue(raw, at).draft);
  const ordinary = JSON.stringify(parseDue('التسليم بكرا الصبح', at).draft);
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias,active) VALUES ('a','مدرب أول','أحمد',1),('b','مدرب سابق','أحمد',0),('c','مدرب ثالث','سليم',1)");
    const insert = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,status) VALUES (?,?,?,?,?,?)');
    insert.run(1, 'a', raw, '2026-01-14T14:30:00Z', zone, 'waiting');
    insert.run(2, 'a', 'اختيار ساعة', null, ordinary, 'waiting');
    insert.run(3, 'a', 'موعد غير مقروء', null, '{"zoneReview":true,invalid', 'waiting');
    insert.run(4, 'b', raw, null, zone, 'waiting');
    insert.run(5, 'a', 'تكليف مغلق', null, zone, 'done');
    insert.run(6, 'c', 'اختيار يوم', null, ordinary, 'waiting');
    const link = db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES (?,?,?,?,?,'request','recorded',?)");
    for (const [id, trainer] of [[1, 'a'], [2, 'a'], [3, 'a'], [4, 'b'], [5, 'a'], [6, 'c']]) {
      link.run(id, 'fixture:zone-filter:' + id, raw, at, trainer, id);
    }
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshot(), reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('filter must not edit a card'); },
    async upload() { assert.fail('filter must not upload'); } };
  const command = '/pending توضيح الموعد توقيت';
  await request(command, api, 90, 99);
  await request(command, api, 91, 7, 'group');
  assert.deepEqual(reports, []);
  await request(command, api, 92);
  assert.match(reports[0], /^مواعيد تحتاج تأكيد التوقيت/u);
  assert.match(reports[0], /تكليف #1[^\n]+2026-01-14 16:30 \(متأخر\)[^\n]+\/task 1/u);
  assert.match(reports[0], /تكليف #4[^\n]+\/task 4/u);
  assert.doesNotMatch(reports[0], /\/task [2356]|GMT\+3|الساعة ٥|invalid/u);
  await request(command + ' #أحمد', api, 93);
  assert.match(reports[1], /\/pending توضيح الموعد توقيت id a/u);
  assert.match(reports[1], /مدرب سابق \(غير نشط\): \/pending توضيح الموعد توقيت id b/u);
  await request(command + ' id b', api, 94);
  assert.match(reports[2], /\/task 4/u);
  assert.doesNotMatch(reports[2], /\/task [12356]/u);
  await request(command + ' #سليم', api, 95);
  assert.match(reports[3], /^لا توجد مواعيد تحتاج تأكيد التوقيت لهذا المدرب: مدرب ثالث\.$/mu);
  assert.deepEqual(snapshot(), before);
});

test('/sync counts timezone clarification as a private subset of actionable deadline drafts', async t => {
  const at = '2026-01-15T12:00:00Z';
  const source = 'أرسل التقرير بكرا GMT+3 الساعة ٥ المسا';
  const zone = JSON.stringify(parseDue(source, at).draft);
  const ordinary = JSON.stringify(parseDue('التسليم بكرا الصبح', at).draft);
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','مدرب أول','أحمد'),('b','مدرب ثان','سليم')");
    const task = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,status) VALUES (?,?,?,?,?,?)');
    const link = db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,draft) VALUES (?,?,?,?,?,'request','recorded',?,?)");
    for (const [id, trainer, raw, status, correction] of [
      [11, 'a', zone, 'waiting', null], [12, 'b', zone, 'waiting', null],
      [13, 'a', ordinary, 'waiting', null], [14, 'a', '{"zoneReview":true,invalid', 'waiting', null],
      [15, 'b', zone, 'done', null], [16, 'b', zone, 'waiting', '{"synthetic":"held"}'],
    ]) {
      task.run(id, trainer, 'عنوان خاص ' + id, id === 12 ? '2026-01-14T14:30:00Z' : null, raw, status);
      link.run(id, 'fixture:summary-zone:' + id, source, at, trainer, id, correction);
    }
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshot(), sent = [];
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('diagnostics must not edit cards'); },
    async upload() { assert.fail('diagnostics must not export'); } };
  await request('/sync', api, 96, 99);
  await request('/sync', api, 97, 7, 'group');
  assert.deepEqual(sent, []);
  for (const command of ['/sync', '/sync ٢٠٢٦-٠١ #أحمد']) await request(command, api, 98 + sent.length);
  for (const report of sent) {
    assert.match(report, /مواعيد بانتظار الاختيار: 3 · \/pending توضيح الموعد\nمنها تحتاج تأكيد التوقيت: 2 · \/pending توضيح الموعد توقيت/u);
    assert.doesNotMatch(report, /GMT\+3|عنوان خاص|الساعة ٥|\/task 1[12356]/u);
  }
  assert.match(sent[1], /بانتظار قرار المنسّق \(كلّ المدرّبين\)/u);
  assert.deepEqual(snapshot(), before);
});

test('/pending توضيح الموعد distinguishes midnight, repeated hours and skipped hours', async t => {
  const midnight = parseDue('التسليم بكرا الساعة ١٢ ليلًا', '2026-01-15T12:00:00Z').draft;
  const repeated = parseDue('التسليم اليوم الساعة ١:٣٠ صباحًا', '2025-10-26T09:30:00Z').draft;
  const skipped = parseDue('التسليم اليوم الساعة ٢:٣٠ صباحًا', '2025-03-28T07:00:00Z').draft;
  assert.ok(midnight?.nightBoundary && repeated?.repeated && skipped?.repeated === false);
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','مدرب تجريبي','أحمد')");
    const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,status) VALUES (?,'a',?,?,?,'waiting')");
    const link = db.prepare("INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id,review) VALUES (?,?,'a','request','synthetic original with private clock','2026-01-15T11:00:00Z',?,'recorded')");
    task.run(1, 'تكليف أول', null, JSON.stringify(midnight));
    task.run(2, 'تكليف ثان', '2026-01-14T14:30:00Z', JSON.stringify(repeated));
    task.run(3, 'تكليف ثالث', null, JSON.stringify(skipped));
    for (const id of [1, 2, 3]) link.run(id, 'fixture:clock-change:' + id, id);
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshot(), sent = [];
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('list must not edit cards'); },
    async upload() { assert.fail('list must not export'); } };
  await request('/pending توضيح الموعد #أحمد', api, 110);
  assert.match(sent[0], /تكليف أول[^\n]+موعد بانتظار التحديد · اختر بداية اليوم أو نهايته · \/task 1/u);
  assert.match(sent[0], /تكليف ثان[^\n]+2026-01-14 16:30 \(متأخر\) · تعديل الموعد بانتظار الاختيار · ساعة مكرّرة؛ اختر المرة المقصودة · \/task 2/u);
  assert.match(sent[0], /تكليف ثالث[^\n]+موعد بانتظار التحديد · ساعة غير موجودة بسبب تغيير التوقيت · \/task 3/u);
  assert.doesNotMatch(sent[0], /synthetic|2025-10-26|2025-03-28|01:30|03:30/u);
  await request('/pending', api, 111);
  assert.doesNotMatch(sent[1], /اختر بداية اليوم|ساعة مكرّرة|ساعة غير موجودة/u);
  assert.deepEqual(snapshot(), before);
});

test('/pending توضيح الموعد تضارب lists only actionable conflicts and leaves deadlines untouched', async t => {
  const at = '2026-01-15T12:00:00Z';
  const source = 'أرسل التقرير بكرا الساعة ١٧، موعد التسليم السبت الساعة ١٨:٣٠';
  const conflict = JSON.stringify(parseDue(source, at).draft);
  const zone = JSON.stringify(parseDue('التسليم بكرا الساعة ١٧ بتوقيت القاهرة', at).draft);
  const ordinary = JSON.stringify(parseDue('التسليم بكرا الصبح', at).draft);
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias,active) VALUES ('a','مدرب أول','أحمد',1),('b','مدرب سابق','أحمد',0),('c','مدرب ثالث','سليم',1)");
    const task = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,status) VALUES (?,?,?,?,?,?)');
    const link = db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,draft) VALUES (?,?,?,?,?,'request','recorded',?,?)");
    for (const [id, trainer, draft, status, correction] of [
      [1, 'a', conflict, 'waiting', null], [2, 'b', conflict, 'following', null], [3, 'a', ordinary, 'waiting', null],
      [4, 'a', zone, 'waiting', null], [5, 'b', conflict, 'done', null], [6, 'a', conflict, 'waiting', '{}'],
      [7, 'a', '{"deliveryConflictReview":true,invalid', 'waiting', null],
    ]) {
      task.run(id, trainer, source, id === 1 ? '2026-01-14T14:30:00Z' : null, draft, status);
      link.run(id, 'fixture:delivery-conflicts:' + id, source, at, trainer, id, correction);
    }
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshot(), reports = [];
  const api = { async send(text) { reports.push(text); },
    async card() { assert.fail('filter must not edit a card'); },
    async upload() { assert.fail('filter must not upload'); } };
  const command = '/pending توضيح الموعد تضارب';
  const ids = text => [...text.matchAll(/\/task (\d+)/gu)].map(match => Number(match[1]));
  await request(command, api, 90, 99);
  await request(command, api, 91, 7, 'group');
  assert.deepEqual(reports, []);
  await request(command, api, 92);
  assert.match(reports[0], /^مواعيد تسليم متضاربة/u);
  assert.match(reports[0], /تكليف #1[^\n]+2026-01-14 16:30 \(متأخر\)/u);
  assert.deepEqual(ids(reports[0]), [1, 2]);
  assert.doesNotMatch(reports[0], /أرسل التقرير|الساعة ١٧/u);
  await request(command + ' #أحمد', api, 93);
  assert.match(reports[1], /مدرب سابق \(غير نشط\): \/pending توضيح الموعد تضارب id b/u);
  await request('/pending deadline conflict id b', api, 94);
  assert.deepEqual(ids(reports[2]), [2]);
  await request(command + ' #سليم', api, 95);
  assert.match(reports[3], /^لا توجد مواعيد تسليم متضاربة لهذا المدرب: مدرب ثالث\.$/mu);
  assert.deepEqual(snapshot(), before);
});

test('every page of scoped delivery conflicts includes only the selected trainer', async t => {
  const at = '2026-01-15T12:00:00Z';
  const source = 'أرسل تقريرًا خاصًا بكرا الساعة ١٧، موعد التسليم السبت الساعة ١٨:٣٠';
  const conflict = JSON.stringify(parseDue(source, at).draft);
  const ordinary = JSON.stringify(parseDue('التسليم بكرا الصبح', at).draft);
  const expected = [];
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','المدرب المحدد','أحمد'),('b','مدرب خارج النطاق','سارة')");
    const task = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,last_reminder_for) VALUES (?,?,?,?,?,?)');
    const link = db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,draft) VALUES (?,?,?,?,?,'request','recorded',?,?)");
    const due = '2026-01-14T14:30:00.000Z';
    for (let id = 1; id <= 220; id++) {
      const trainer = id % 4 === 0 ? 'b' : 'a';
      const draft = id % 7 === 0 ? ordinary : conflict;
      const correction = id % 23 === 0 ? '{"type":"note","trainer_id":"a","task_id":null}' : null;
      task.run(id, trainer, source, due, draft, due);
      link.run(id, 'fixture:scoped-conflict:' + id, source, at, trainer, id, correction);
      if (trainer === 'a' && draft === conflict && !correction) expected.push(id);
    }
  });
  const snapshot = () => {
    const db = openDb(filename);
    try {
      return [
        db.prepare('SELECT * FROM tasks ORDER BY id').all(),
        db.prepare('SELECT id,draft,original_text FROM messages ORDER BY id').all(),
      ];
    } finally { db.close(); }
  };
  const pages = [], before = snapshot();
  const api = { async send(text, replyTo) { pages.push({ text, replyTo }); },
    async card() { assert.fail('private review must not edit a card'); },
    async upload() { assert.fail('private review must not upload'); } };
  const command = '/pending توضيح الموعد تضارب #أحمد';
  await request(command, api, 96);
  assert.ok(pages.length > 1);
  const count = pages.length;
  for (const [index, { text, replyTo }] of pages.entries()) {
    assert.equal(replyTo, 96);
    assert.ok(text.length <= 4096);
    assert.match(text, /^مواعيد تسليم متضاربة/u);
    assert.match(text, /^المدرب المحدد$/mu);
    if (index > 0) assert.match(text, /متابعة/u);
    assert.doesNotMatch(text, /مدرب خارج النطاق|تقريرًا خاصًا|الساعة ١٧/u);
    assert.ok(/\/task \d+/u.test(text));
  }
  assert.deepEqual(pages.flatMap(({ text }) => [...text.matchAll(/\/task (\d+)/gu)].map(match => Number(match[1]))), expected);
  await request(command, api, 96);
  assert.equal(pages.length, count, 'replaying the Telegram update must not resend any page');
  assert.deepEqual(snapshot(), before);
});

test('/sync links the actionable competing-deadline subset without publishing titles', async t => {
  const at = '2026-01-15T12:00:00Z';
  const conflict = JSON.stringify(parseDue('أرسل التقرير بكرا الساعة ١٧، موعد التسليم السبت الساعة ١٨:٣٠', at).draft);
  const generic = JSON.stringify(parseDue('التسليم بكرا الصبح', at).draft);
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','مدرب أول','أحمد'),('b','مدرب ثان','سليم')");
    const task = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,status) VALUES (?,?,?,?,?,?)');
    const link = db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,draft) VALUES (?,?,?,?,?,'request','recorded',?,?)");
    for (const [id, trainer, draft, status, correction] of [
      [41, 'a', conflict, 'waiting', null], [42, 'b', conflict, 'following', null], [43, 'a', generic, 'waiting', null],
      [44, 'b', conflict, 'done', null], [45, 'a', conflict, 'waiting', '{}'],
      [46, 'b', '{"deliveryConflictReview":true,invalid', 'waiting', null],
      [47, 'a', conflict, 'waiting', null], [48, 'a', generic, 'waiting', null],
    ]) {
      task.run(id, trainer, 'عنوان تجريبي محجوب', id === 41 ? '2026-01-14T14:30:00Z' : null, draft, status);
      if (id < 47) link.run(id, 'fixture:sync-conflicts:' + id, 'نص تجريبي محجوب', at, trainer, id, correction);
    }
  });
  const snapshot = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = snapshot(), sent = [];
  const api = { async send(text) { sent.push(text); },
    async card() { assert.fail('diagnostics must not edit cards'); },
    async upload() { assert.fail('diagnostics must not export'); } };
  for (const command of ['/sync', '/sync ٢٠٢٦-٠١ #أحمد']) await request(command, api, 92 + sent.length);
  for (const report of sent) {
    assert.match(report, /مواعيد بانتظار الاختيار: 5 · \/pending توضيح الموعد\nمنها مواعيد تسليم متضاربة: 3 · \/pending توضيح الموعد تضارب/u);
    assert.match(report, /مواعيد تسليم متضاربة تحتاج إصلاح رابط الطلب أولًا: 1 · \/pending روابط الطلبات/u);
    assert.doesNotMatch(report, /تجريبي محجوب|\/task 4[1-57]/u);
  }
  assert.match(sent[1], /بانتظار قرار المنسّق \(كلّ المدرّبين\)/u);
  assert.deepEqual(snapshot(), before);
  await request('/pending توضيح الموعد تضارب #أحمد', api, 94);
  assert.match(sent[2], /\/task 41/u);
  assert.match(sent[2], /#47 · رابط الطلب غير صالح/u);
  assert.match(sent[2], /\/pending روابط الطلبات id a/u);
  assert.doesNotMatch(sent[2], /تجريبي محجوب|\/task (?:42|47|48)/u);
  assert.deepEqual(snapshot(), before);

  const db = openDb(filename);
  try {
    db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
      VALUES (47,'fixture:restored-link','نص تجريبي محجوب',?,'a','request','recorded',47)`).run(at);
  } finally { db.close(); }
  await request('/sync', api, 95);
  assert.match(sent[3], /منها مواعيد تسليم متضاربة: 3/u);
  assert.match(sent[3], /تكليفات مفتوحة بروابط طلبات غير صالحة: 1/u);
  assert.doesNotMatch(sent[3], /مواعيد تسليم متضاربة تحتاج إصلاح رابط الطلب/u);
  const afterRepair = openDb(filename);
  try { afterRepair.exec('UPDATE tasks SET due_draft=NULL WHERE id IN (41,42,47)'); } finally { afterRepair.close(); }
  await request('/sync', api, 96);
  assert.match(sent[4], /مواعيد بانتظار الاختيار: 2/u);
  assert.doesNotMatch(sent[4], /مواعيد تسليم متضاربة|\/pending توضيح الموعد تضارب/u);
});

test('deadline help is brief and ignores forwarded requests', async t => {
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','مدرب تجريبي'); INSERT INTO tasks(id,trainer_id,title) VALUES (1,'a','عنوان خاص');");
  });
  const output = [];
  const api = { async send(text, replyTo) { output.push({ text, replyTo }); },
    async card() { assert.fail('help must not open a card'); },
    async upload() { assert.fail('help must not start an upload'); } };
  await run({ ...options, api, update: { message: { message_id: 91, text: '/help مواعيد',
    from: { id: 7 }, chat: { id: 7, type: 'private' }, forward_date: 1768478300, date: 1768478400 } } });
  assert.deepEqual(output, []);
  Object.defineProperty(api, 'sheets', { get() { assert.fail('help must not open a workbook'); } });
  await request('/help مواعيد', api, 94);
  await request('/help\tdeadlines', api, 95);
  assert.deepEqual(output.map(x => x.replyTo), [94, 95]);
  assert.equal(output[0].text, output[1].text);
  const reply = output[0].text;
  assert.match(reply, /\/pending متأخر: تكليفات مفتوحة فات موعدها، حتى لو وصل تذكيرها/u);
  assert.match(reply, /\/pending تذكيرات: تذكيرات مستحقة لم يُؤكّد إرسالها/u);
  assert.match(reply, /العدد في أول صفحة يخصّ الفلتر[^\n]+تُرقّم الصفحات إذا تعدّدت[^\n]+وقت إعداد القائمة بتوقيت القدس/u);
  assert.match(reply, /\/pending محاولات التذكير: تذكيرات قد تكون وصلت بلا تأكيد/u);
  assert.ok(reply.length < 1000);
  for (const pattern of [/^دليل مواعيد التسليم/u, /بتوقيت القدس/u, /2027-02-03 17:30/u, /\/task ٤٢/u,
    /\/pending توضيح الموعد تضارب/u, /\/pending توضيح الموعد توقيت/u, /\/pending مواعيد غير صالحة/u, /\/pending تذكيرات/u]) {
    assert.match(reply, pattern);
  }
  assert.match(output[0].text, /«إلغاء تعديل الموعد» يبقي الموعد المحفوظ وتذكيره/u);
  assert.match(output[0].text, /«إزالة الموعد» ثم «تأكيد إزالة الموعد»[^\n]+يبقى التكليف مفتوحًا/u);
  assert.doesNotMatch(reply, /عنوان خاص|\/planweek|OneDrive/u);
  const db = openDb(filename);
  try { assert.deepEqual({ ...db.prepare('SELECT title,due_at,due_draft FROM tasks WHERE id=1').get() },
    { title: 'عنوان خاص', due_at: null, due_draft: null }); }
  finally { db.close(); }
});

test('n8n sync help distinguishes local reports from scheduled writes and leaves uploads queued', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')");
  });
  const { isHelpRequest } = require('../src/help');
  assert.equal(isHelpRequest({ message_id: 90, text: '/help مزامنة', forward_date: 1768478300 }), false);
  const sent = [];
  const api = { async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('help must not open a card'); },
    async upload() { assert.fail('help must not upload'); },
    get sheets() { assert.fail('help must not open a Sheets workbook'); } };
  await request('/help مزامنة', api, 91, 99);
  await request('/help مزامنة', api, 91, 7, 'group');
  assert.deepEqual(sent, []);
  await request('/help مزامنة', api, 91);
  await request('/help مزامنة', api, 91);
  await request('/help\tsync', api, 92);
  assert.deepEqual(sent.map(item => item.replyTo), [91, 92]);
  assert.equal(sent[0].text, sent[1].text);
  const reply = sent[0].text;
  assert.ok(reply.length < 1000);
  assert.match(reply, /\/sync يعرض آخر حالة[^\n]+دون بدء مزامنة/u);
  assert.match(reply, /\/planpreview ٤٢[^\n]+لا يؤكّد كتابة الخلايا/u);
  assert.match(reply, /\/planmissing ٢٠٢٦-١٢ #أحمد/u);
  assert.match(reply, /\/kpimissing ٢٠٢٦-١٢ #أحمد/u);
  assert.match(reply, /\/kpiunplaced id a/u);
  assert.match(reply, /\/plandates id a/u);
  assert.match(reply, /\/plantiming id a/u);
  assert.match(reply, /الكتابة[^\n]+أثناء الفحص المجدول/u);
  assert.match(reply, /\/export متاح في Cloudflare فقط/u);
  const db = openDb(filename);
  try { assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1'); }
  finally { db.close(); }
});

test('n8n sync explains a non-visible trainer name without exposing directory values', async t => {
  const { request, options, filename } = fixture(t, db => db.exec(`
    INSERT INTO trainers(id,name,alias,active) VALUES ('saved','مدرّب قديم','قديم',1);
    INSERT INTO tasks(id,trainer_id,title) VALUES (1,'saved','تكليف وهمي محفوظ');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`));
  options.trainers = [{ id: 'synthetic-hidden-record', name: '\u200f\u200b', telegram_id: '775555555' }];
  const sent = [];
  const api = { async send(text) { sent.push(text); },
    async upload() { assert.fail('sync report must not upload'); },
    get sheets() { assert.fail('sync report must not open a workbook'); } };
  await request('/sync', api, 91, 99);
  await request('/sync', api, 91, 7, 'group');
  assert.deepEqual(sent, []);
  await request('/sync', api, 91);
  assert.match(sent[0], /trainers\.json/u);
  assert.match(sent[0], /أحد أسماء المدرّبين لا يحتوي على حرف أو رمز ظاهر\. صحّح حقل name/u);
  assert.match(sent[0], /تستمرّ تذكيرات المواعيد المحفوظة/u);
  assert.doesNotMatch(sent[0], /synthetic-hidden-record|775555555|تكليف وهمي محفوظ|[\u200f\u200b]/u);
  options.trainers = null;
  await request('/sync', api, 92);
  assert.match(sent[1], /trainers\.json/u);
  assert.doesNotMatch(sent[1], /حرف أو رمز ظاهر/u);
  const db = openDb(filename);
  try {
    assert.deepEqual(db.prepare('SELECT id FROM trainers').all().map(row => row.id), ['saved']);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { db.close(); }
});

test('n8n review help separates looking up a reply from confirming it without processing the queue', async t => {
  const { request, filename } = fixture(t, db => db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')"));
  const sent = [];
  const api = { async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('help must not open cards'); },
    async upload() { assert.fail('help must not upload'); },
    get sheets() { assert.fail('help must not access Sheets'); } };
  await request('/help مراجعة', api, 91, 99);
  await request('/help مراجعة', api, 91, 7, 'group');
  assert.deepEqual(sent, []);
  await request('/help مراجعة', api, 91);
  await request('/help مراجعة', api, 91);
  await request('/help\treview', api, 92);
  assert.deepEqual(sent.map(item => item.replyTo), [91, 92]);
  const guide = sent[0].text;
  assert.equal(guide, sent[1].text);
  assert.ok(guide.length < 1000);
  assert.match(guide, /\/pending فرز[^\n]+\/intake ٤٢/u);
  assert.match(guide, /\/pending مراجعة تسليم #أحمد/u);
  assert.match(guide, /\/pending رد مقترح #أحمد/u);
  assert.match(guide, /\/review ٤٢: افتح الردّ المنتظر برقم الرسالة في البوت، لا رقم التكليف[^\n]+\/task ٧/u);
  assert.match(guide, /لم يتأكّد وصول البطاقة[^\n]+راجع المحادثة الخاصة قبل فتحها/u);
  assert.match(guide, /راجع التصنيف والتكليف[^\n]+اضغط «تأكيد الربط»/u);
  assert.match(guide, /إيميل غلط[^\n]+متابعة، لا تسليم[^\n]+البوت لا يتحقّق من البريد/u);
  assert.match(guide, /\/reply ٤٢: افتح ردًّا مؤكّدًا/u);
  assert.match(guide, /\/correction ٤٢[^\n]+أكّدها أو ألغها/u);
  assert.match(guide, /لا يؤكّد ربطًا ولا يغيّر تذكيرًا/u);
  const db = openDb(filename);
  try { assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1'); }
  finally { db.close(); }
});

test('card help explains each review queue without retrying delivery or reading archive contents', async t => {
  const { request, filename } = fixture(t, db => db.exec(`
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,pending_view) VALUES
      (1,'fixture:1','محتوى خاص','2026-01-15T10:00:00Z','note','recorded','{}');`));
  const reports = [], api = { async send(text) { reports.push(text); },
    async card() { assert.fail('help must not deliver cards'); }, async upload() { assert.fail('help must not export'); } };
  await request('/help بطاقات', api, 90, 7, 'group');
  assert.deepEqual(reports, []);
  await request('/help بطاقات', api, 91);
  await request('/help بطاقات', api, 91);
  assert.equal(reports.length, 1);
  await request('/help cards', api, 92);
  assert.deepEqual(reports,[reports[0],reports[0]]);
  const guide = reports[0];
  for (const command of ['/pending بطاقات جديدة','/pending بطاقات تحديث','/pending بطاقات بلا تأكيد',
    '/pending بطاقات موقوفة كلها','/pending بطاقات أرقام تالفة','/pending بطاقات تأكيد تالف','/card ٤٢','#أحمد','بلا مدرب']) {
    assert.ok(guide.includes(command), command);
  }
  assert.match(guide, /لا يعيد الإرسال ولا يغيّر التكليفات أو التذكيرات/u);
  assert.doesNotMatch(guide, /محتوى خاص|fixture:/u);
  await request('/help\nبطاقات', api, 93);
  assert.match(reports.at(-1), /اكتب الأمر في سطر واحد/u);
  const db=openDb(filename);
  try { assert.equal(db.prepare('SELECT pending_view FROM messages WHERE id=1').get().pending_view,'{}'); }
  finally { db.close(); }
});

test('unknown help topics reply once without retrying queued work', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')");
  });
  const { isHelpRequest } = require('../src/help');
  for (const command of ['/helpdesk', '/helpful', '/help@otherbot']) {
    assert.equal(isHelpRequest({ message_id: 91, text: command }), false);
  }
  const sent = [];
  const api = { async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('help typo must not open a card'); },
    async upload() { assert.fail('help typo must not retry uploads'); },
    get sheets() { assert.fail('help typo must not open a workbook'); } };
  await request('/help موعيد', api, 91, 99);
  await request('/help موعيد', api, 91, 7, 'group');
  assert.deepEqual(sent, []);
  await request('/help موعيد', api, 92);
  await request('/help موعيد', api, 92);
  await request('/help\nمواعيد', api, 93);
  assert.deepEqual(sent.map(reply => reply.replyTo), [92, 93]);
  for (const { text } of sent) {
    assert.match(text, /\/help.*\/help مواعيد/u);
    assert.doesNotMatch(text, /موعيد|دليل مواعيد التسليم|OneDrive/u);
  }
  const db = openDb(filename);
  try { assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1'); }
  finally { db.close(); }
});

test('n8n redirects direct Excel downloads without processing its export queue', async t => {
  const { parseExcelDownloadRequest } = require('../src/exports');
  const command = { message_id: 90, text: '/export' };
  assert.equal(parseExcelDownloadRequest({ ...command, forward_date: 1768478300 }, true), null);
  assert.equal(parseExcelDownloadRequest({ ...command, forward_origin: { type: 'user' } }, true), null);
  assert.equal(parseExcelDownloadRequest({ ...command, text: '/export_status' }, true), null);
  assert.equal(parseExcelDownloadRequest({ ...command, text: '/export\u00852026-12' }, true), 'usage');
  assert.equal(parseExcelDownloadRequest({ ...command, text: 'Excel' }), null);
  assert.equal(parseExcelDownloadRequest({ ...command, text: 'Excel' }, true), 'download');
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')");
  });
  const sent = [];
  const api = { async send(text, replyTo) { sent.push({ text, replyTo }); },
    async card() { assert.fail('download redirect must not open cards'); },
    async upload() { assert.fail('download redirect must not retry OneDrive'); },
    get sheets() { assert.fail('download redirect must not open Sheets'); } };
  await request('/export', api, 91, 99);
  await request('/export', api, 91, 7, 'group');
  assert.deepEqual(sent, []);
  await request('/export', api, 92);
  await request('/export', api, 92);
  await request('/export ٢٠٢٦-١٢', api, 93);
  await request('/export\u0085٢٠٢٦-١٢', api, 94);
  await request('/export\u0085٢٠٢٦-١٢', api, 94);
  assert.deepEqual(sent.map(reply => reply.replyTo), [92, 93, 94]);
  for (const { text } of sent) {
    assert.match(text, /متاح في Cloudflare فقط.*\/sync.*n8n/u);
    assert.doesNotMatch(text, /٢٠٢٦/u);
  }
  const db = openDb(filename);
  try { assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1'); }
  finally { db.close(); }
});

test('real card decisions update the needs-deadline count without closing the tasks', async t => {
  const { request, options, filename } = fixture(t);
  const cards = new Map(), sends = [];
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  let wall = Date.parse('2026-01-15T10:00:00Z');
  const date = () => wall / 1000;
  options.clock = () => wall;
  options.now = new Date(wall);
  options.trainers = [{ id: 'a', name: 'أحمد', telegram_id: '22' }];
  const api = {
    async card(id, body) { id ??= 101 + cards.size; cards.set(id, body); return id; },
    async answer() {},
    async send(text, replyTo) { sends.push({ text, replyTo }); },
    async upload() {},
  };
  const update = event => run({ ...options, api, update: event });
  const forward = (message_id, text) => update({ message: {
    chat, from, message_id, text, date: date(),
    forward_origin: { type: 'user', sender_user: { id: 22 }, date: date() },
  } });
  const press = async (card, label, id) => {
    const button = cards.get(card).reply_markup.inline_keyboard.flat().find(entry => entry.text === label);
    assert.ok(button, label);
    await update({ callback_query: { id, from, data: button.callback_data, message: { message_id: card, chat } } });
  };
  await forward(81, 'أرسل تقرير الحضور');
  await forward(82, 'أرسل كشف التدريب');
  let commandId = 90;
  const list = async expected => {
    await request('/sync', api, commandId++);
    const sync = sends.at(-1).text;
    const count = /^تكليفات تحتاج تحديد موعد: (\d+) · \/pending يحتاج موعد$/mu.exec(sync);
    assert.equal(count ? Number(count[1]) : 0, expected.length);
    assert.doesNotMatch(sync, /تقرير الحضور|كشف التدريب/u);
    await request('/pending يحتاج موعد id a', api, commandId++);
    const result = sends.at(-1).text;
    assert.deepEqual([...result.matchAll(/\/task (\d+)/gu)].map(match => Number(match[1])), expected);
    return result;
  };
  await list([81, 82]);
  await press(101, 'تحديد الموعد', 'synthetic-choose-date');
  wall += 60_000;
  options.now = new Date(wall);
  await update({ message: { chat, from, message_id: 83, date: date(), text: '١٥ يناير ٢٠٢٦ ١٥:٠٠',
    reply_to_message: { message_id: 101 } } });
  assert.match(cards.get(101).text, /^الموعد: 2026-01-15 15:00$/mu);
  await list([82]);

  await press(102, 'تحديد الموعد', 'synthetic-open-date-choice');
  await request('/pending توضيح الموعد', api, commandId++);
  assert.match(sends.at(-1).text, /\/task 82/u);
  await press(102, 'ترك التكليف بلا موعد', 'synthetic-keep-undated');
  assert.match(await list([]), /لا توجد تكليفات تحتاج تحديد موعد/u);
  await request('/pending بلا موعد', api, commandId++);
  assert.match(sends.at(-1).text, /كشف التدريب[^\n]+بلا موعد باختيار المنسّق · #82/u);
  assert.doesNotMatch(sends.at(-1).text, /#81|تقرير الحضور/u);

  const beforeTick = sends.length;
  wall = Date.parse('2026-01-15T13:00:00Z');
  options.now = new Date(wall);
  await run({ ...options, api });
  await run({ ...options, api });
  assert.deepEqual(sends.slice(beforeTick).map(row => row.replyTo), [101]);
  const state = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT id,status,due_at,due_cleared FROM tasks ORDER BY id').all().map(row => ({ ...row })); }
    finally { db.close(); }
  };
  const firstTask = { id: 81, status: 'waiting', due_at: '2026-01-15T13:00:00.000Z', due_cleared: 0 };
  assert.deepEqual(state(), [firstTask, { id: 82, status: 'waiting', due_at: null, due_cleared: 1 }]);

  const deliberatelyUndated = '/pending بلا موعد باختيار id a';
  await request(deliberatelyUndated, api, commandId++);
  assert.match(sends.at(-1).text, /كشف التدريب[^\n]+بلا موعد باختيار المنسّق · \/task 82/u);
  await press(102, 'تحديد الموعد', 'synthetic-set-a-date-after-opt-out');
  await request(deliberatelyUndated, api, commandId++);
  assert.match(sends.at(-1).text, /لا توجد تكليفات تُركت بلا موعد باختيار المنسّق/u);
  await request('/pending توضيح الموعد', api, commandId++);
  assert.match(sends.at(-1).text, /كشف التدريب[^\n]+موعد بانتظار التحديد · \/task 82/u);

  wall += 60_000;
  options.now = new Date(wall);
  await update({ message: { chat, from, message_id: 84, date: date(), text: '١٦ يناير ٢٠٢٦ ١٤:٠٠',
    reply_to_message: { message_id: 102 } } });
  assert.match(cards.get(102).text, /^الموعد: 2026-01-16 14:00$/mu);
  assert.deepEqual(state(), [firstTask, { id: 82, status: 'waiting', due_at: '2026-01-16T12:00:00.000Z', due_cleared: 0 }]);
  await request(deliberatelyUndated, api, commandId++);
  assert.match(sends.at(-1).text, /لا توجد تكليفات تُركت بلا موعد باختيار المنسّق/u);
  assert.doesNotMatch(sends.at(-1).text, /كشف التدريب|\/task 82/u);

  const beforeNextDue = sends.length;
  wall = Date.parse('2026-01-16T11:59:00Z');
  options.now = new Date(wall);
  await run({ ...options, api });
  assert.equal(sends.length, beforeNextDue);
  wall += 60_000;
  options.now = new Date(wall);
  await run({ ...options, api });
  await run({ ...options, api });
  const nextReminders = sends.slice(beforeNextDue);
  assert.deepEqual(nextReminders.map(row => row.replyTo), [102]);
  assert.match(nextReminders[0].text, /الموعد: 2026-01-16 14:00 بتوقيت القدس/u);
});

test('a tonight-or-tomorrow conflict only reminds once for the deadline confirmed on its card', async t => {
  const { request, options, filename } = fixture(t);
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const cardId = 301, taskId = 81;
  let wall = Date.parse('2026-12-31T10:00:00Z');
  options.clock = () => wall;
  options.trainers = [{ id: 'a', name: 'أحمد', telegram_id: '22' }];
  const at = iso => { wall = Date.parse(iso); options.now = new Date(wall); };
  at('2026-12-31T10:00:00Z');
  const sent = [];
  let card;
  const api = {
    async card(id, body) { assert.ok(id == null || id === cardId); card = body; return cardId; },
    async send(text, replyTo) { sent.push({ text, replyTo }); },
    async upload() {},
  };
  const update = message => run({ ...options, api, update: { message: { chat, from, date: wall / 1000, ...message } } });
  const tick = async () => run({ ...options, api });
  const task = () => {
    const db = openDb(filename);
    try { return { ...db.prepare('SELECT status,due_at,due_draft,last_reminder_for FROM tasks WHERE id=?').get(taskId) }; }
    finally { db.close(); }
  };
  const conflictQueue = '/pending توضيح الموعد تضارب id a';
  const reminders = () => sent.filter(reply => reply.replyTo === cardId && /(?:حان|فات) موعد تكليف/u.test(reply.text));
  await update({ message_id: taskId, text: 'يرجى إرسال تقرير الحضور الليلة أو بكرا الساعة ٢٠:٠٠',
    forward_origin: { type: 'user', sender_user: { id: 22 }, date: wall / 1000 } });
  assert.match(card.text, /^الموعد: غير محدد$/mu);
  assert.match(card.text, /ورد أكثر من موعد للتسليم/u);
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).deliveryConflictReview, true);
  await request(conflictQueue, api, 91);
  assert.match(sent.at(-1).text, /\/task 81/u);
  for (const iso of ['2026-12-31T18:00:00Z', '2027-01-01T18:00:00Z']) {
    at(iso);
    await tick();
    assert.deepEqual(reminders(), []);
    assert.equal(task().last_reminder_for, null);
  }

  const answer = { message_id: 92, text: '١ يناير ٢٠٢٧ ٢١:٣٠', reply_to_message: { message_id: cardId } };
  await update(answer);
  await update(answer);
  const due = '2027-01-01T19:30:00.000Z';
  assert.deepEqual(task(), { status: 'waiting', due_at: due, due_draft: null, last_reminder_for: null });
  assert.match(card.text, /^الموعد: 2027-01-01 21:30$/mu);
  await request(conflictQueue, api, 93);
  assert.match(sent.at(-1).text, /لا توجد مواعيد تسليم متضاربة/u);
  assert.doesNotMatch(sent.at(-1).text, /\/task 81/u);

  at('2027-01-01T19:29:59Z');
  await tick();
  assert.deepEqual(reminders(), []);
  at(due);
  await tick();
  await tick();
  assert.equal(reminders().length, 1);
  assert.match(reminders()[0].text, /الموعد: 2027-01-01 21:30 بتوقيت القدس/u);
  assert.equal(task().last_reminder_for, due);
});

test('long pages of assignments needing a deadline keep trainer scope and intact shortcuts', async t => {
  const expected = [];
  const brokenId = 13, longId = 25;
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','مدرّب الصفحات المحدد','أحمد'),('b','مدرّب غير مطلُوب','سارة')");
    const addTask = db.prepare('INSERT INTO tasks(id,trainer_id,title,status,due_at,due_draft,due_cleared) VALUES (?,?,?,?,?,?,?)');
    const addRequest = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
      VALUES (?,?,'أصل أرشيف تجريبي خصوصي','2026-01-15T10:00:00Z',?,'request','recorded',?)`);
    const draft = JSON.stringify(parseDue('التسليم بكرا الصبح', '2026-01-15T12:00:00Z').draft);
    for (let id = 1; id <= 60; id++) {
      const trainer = id % 3 === 0 ? 'b' : 'a';
      const optedOut = id % 7 === 0, pending = id % 11 === 0, invalid = id % 17 === 0;
      const title = (trainer === 'a' ? 'عنوان تجريبي طويل ' : 'عنوان لمدرّب غير مطلوب ') + 'فقرة '.repeat(id === longId ? 1000 : 120);
      addTask.run(id, trainer, title, 'waiting', invalid ? '2026-02-30T10:00:00Z' : null, pending ? draft : null, optedOut ? 1 : 0);
      if (id !== brokenId) addRequest.run(id, 'fixture:long-needs-deadline:' + id, trainer, id);
      if (trainer === 'a' && !optedOut && !pending && !invalid) expected.push(id);
    }
  });
  const saved = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT id,due_at,due_cleared,due_draft,status FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = saved(), pages = [];
  const api = { async send(text, replyTo) { pages.push({ text, replyTo }); },
    async upload() { assert.fail('listing must not export'); }, async card() { assert.fail('listing must not open a card'); } };
  const command = '/pending يحتاج موعد #أحمد';
  await request(command, api, 300);
  assert.ok(pages.length > 2);
  const found = [];
  for (const [index, { text, replyTo }] of pages.entries()) {
    assert.equal(replyTo, 300);
    assert.equal(text.split('\n')[1], 'الصفحة ' + (index + 1) + ' من ' + pages.length);
    if (index === 0) assert.equal(text.split('\n')[2], 'عدد التكليفات المطابقة: ' + expected.length);
    else assert.doesNotMatch(text, /عدد التكليفات المطابقة/u);
    assert.ok(text.length <= 4096);
    assert.match(text, /^تكليفات تحتاج تحديد موعد/u);
    assert.match(text, /^مدرّب الصفحات المحدد$/mu);
    assert.doesNotMatch(text, /غير مطلوب|غير مطلُوب|أصل أرشيف تجريبي|2026-02-30/u);
    if (index > 0) assert.match(text, /متابعة/u);
    const rows = [...text.matchAll(/(?:\/task (\d+)|#(\d+) · رابط الطلب غير صالح)$/gmu)];
    assert.ok(rows.length > 0);
    found.push(...rows.map(match => Number(match[1] ?? match[2])));
    if (rows.some(match => Number(match[2]) === brokenId)) {
      assert.match(text, /\/pending روابط الطلبات id a/u);
      assert.doesNotMatch(text, /\/task 13\b/u);
    } else assert.doesNotMatch(text, /\/pending روابط الطلبات/u);
  }
  assert.ok(found.includes(longId) && found.includes(brokenId));
  assert.deepEqual(found, expected);
  const sent = pages.length;
  await request(command, api, 300);
  assert.equal(pages.length, sent);
  assert.deepEqual(saved(), before);

  await t.test('a rejected middle page resumes without repeating the confirmed first page', async () => {
    const attempts = [], accepted = [];
    const provider = { ...telegramApi({ helpers: { async httpRequest({ url, body }) {
      assert.equal(url.split('/').at(-1), 'sendMessage');
      assert.equal(body.chat_id, '7');
      attempts.push(body);
      if (attempts.length === 2) return { statusCode: 429, body: { ok: false } };
      accepted.push(body);
      return { statusCode: 200, body: { ok: true, result: { message_id: 900 + accepted.length, chat: { id: 7 } } } };
    } } }, { accessToken: 'synthetic' }, '7'), async upload() { assert.fail('listing must not export'); } };
    await assert.rejects(request(command, provider, 301), /Telegram sendMessage: HTTP 429/u);
    assert.deepEqual(attempts.map(page => page.text), pages.slice(0, 2).map(page => page.text));
    assert.deepEqual(accepted.map(page => page.text), [pages[0].text]);

    // The retry is a continuation of this message's snapshot, not a freshly
    // narrowed query after the coordinator changes a task in another message.
    const changedId = Number(/\/task (\d+)$/mu.exec(pages[1].text)?.[1]);
    assert.ok(expected.includes(changedId));
    const db = openDb(filename);
    try { assert.equal(db.prepare('UPDATE tasks SET due_cleared=1 WHERE id=?').run(changedId).changes, 1); }
    finally { db.close(); }
    const afterChange = saved();
    await request(command, provider, 301);
    assert.deepEqual(attempts.map(page => page.text),
      [pages[0], pages[1], ...pages.slice(1)].map(page => page.text));
    assert.deepEqual(accepted.map(page => page.text), pages.map(page => page.text));
    assert.ok(attempts.every(page => page.reply_parameters.message_id === 301));
    await request(command, provider, 301);
    assert.equal(attempts.length, pages.length + 1);

    const beforeFresh = accepted.length;
    await request(command, provider, 302);
    const fresh = accepted.slice(beforeFresh);
    assert.ok(fresh.length > 1);
    const ids = fresh.flatMap(page => [...page.text.matchAll(/(?:\/task (\d+)|#(\d+) · رابط الطلب غير صالح)$/gmu)]
      .map(match => Number(match[1] ?? match[2])));
    assert.deepEqual(ids, expected.filter(id => id !== changedId));
    assert.equal(fresh[0].text.split('\n')[2], 'عدد التكليفات المطابقة: ' + ids.length);
    assert.doesNotMatch(fresh[1].text, /عدد التكليفات المطابقة/u);
    assert.ok(fresh.every(page => page.reply_parameters.message_id === 302));
    assert.deepEqual(fresh.map(page => page.text.split('\n')[1]),
      fresh.map((_, index) => 'الصفحة ' + (index + 1) + ' من ' + fresh.length));
    assert.deepEqual(saved(), afterChange);
  });

  await t.test('a page with unknown delivery is not replayed or skipped on the same request', async () => {
    const beforeUnknown = saved();
    const attempts = [];
    const countOnly = () => {
      const db = openDb(filename);
      try { return JSON.parse(db.prepare("SELECT value FROM settings WHERE key='pending_report:7:303'").get().value); }
      finally { db.close(); }
    };
    let onWire;
    const provider = { ...telegramApi({ helpers: { async httpRequest({ url, body }) {
      assert.match(url, /\/sendMessage$/u);
      assert.equal(body.chat_id, '7');
      attempts.push(body);
      if (attempts.length === 2) {
        onWire = countOnly();
        return { statusCode: 502, body: null };
      }
      return { statusCode: 200, body: { ok: true, result: { message_id: 950 + attempts.length, chat: { id: 7 } } } };
    } } }, { accessToken: 'synthetic' }, '7'), async upload() { assert.fail('listing must not export'); } };
    await assert.rejects(request(command, provider, 303), /Telegram sendMessage: HTTP 502/u);
    assert.equal(onWire.confirmed, 1);
    assert.ok(onWire.total > 2);
    assert.deepEqual(onWire, { unconfirmed: true, confirmed: 1, total: onWire.total });
    await request(command, provider, 303);
    await request(command, provider, 303);
    assert.deepEqual(attempts.map(page => page.reply_parameters.message_id), [303, 303]);
    assert.deepEqual(countOnly(), onWire);

    // A newly sent command intentionally requests a fresh complete list.
    await request(command, provider, 304);
    await request(command, provider, 304);
    const fresh = attempts.slice(2);
    assert.equal(fresh.length, onWire.total);
    assert.ok(fresh.every(page => page.reply_parameters.message_id === 304));
    assert.deepEqual(fresh.slice(0, 2).map(page => page.text), attempts.slice(0, 2).map(page => page.text));
    const ids = fresh.flatMap(page => [...page.text.matchAll(/(?:\/task (\d+)|#(\d+) · رابط الطلب غير صالح)$/gmu)]
      .map(match => Number(match[1] ?? match[2])));
    assert.deepEqual(ids, expected.filter(id => !beforeUnknown.find(row => row.id === id).due_cleared));
    assert.deepEqual(saved(), beforeUnknown);
  });
  await t.test('long deliberately undated lists use the same numbering without broadening scope', async () => {
    const db = openDb(filename);
    try { db.exec("UPDATE tasks SET due_cleared=1 WHERE trainer_id='a' AND due_at IS NULL AND due_draft IS NULL"); }
    finally { db.close(); }
    const beforeChosen = pages.length;
    await request('/pending بلا موعد باختيار #أحمد', api, 305);
    const chosen = pages.slice(beforeChosen);
    assert.ok(chosen.length > 2);
    const chosenCount = saved().filter(row => row.due_cleared === 1 && (row.due_at == null || row.due_at === '')
      && row.due_draft == null && row.id % 3 !== 0).length;
    assert.equal(chosen[0].text.split('\n')[2], 'عدد التكليفات المطابقة: ' + chosenCount);
    for (const [index, page] of chosen.entries()) {
      assert.equal(page.text.split('\n')[1], 'الصفحة ' + (index + 1) + ' من ' + chosen.length);
      assert.ok(page.text.length <= 4096);
      assert.match(page.text, /^مدرّب الصفحات المحدد$/mu);
      assert.doesNotMatch(page.text, /غير مطلوب|غير مطلُوب/u);
    }
  });
});

test('the needs-deadline list preserves trainer choice when active and former trainers share a tag', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec(`INSERT INTO trainers(id,name,alias,active) VALUES
      ('current','المدرّب الحالي','أحمد',1),('former','المدرّب السابق','أحمد',0),('retired','المدرّب المنتهي','أحمد',0);
      INSERT INTO tasks(id,trainer_id,title,status,due_at,due_cleared) VALUES
        (81,'current','عنوان نشط تجريبي','waiting',NULL,0),
        (82,'former','عنوان سابق تجريبي','following',NULL,0),
        (83,'former','عنوان بلا موعد عن قصد','waiting',NULL,1),
        (84,'former','عنوان موعد محفوظ','waiting','2026-01-16T12:00:00Z',0),
        (85,'retired','عنوان مغلق تجريبي','done',NULL,0);
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
        SELECT id,'fixture:shared-deadline:'||id,'أصل طلب تجريبي','2026-01-15T10:00:00Z',trainer_id,'request','recorded',id FROM tasks;`);
  });
  const saved = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = saved(), sends = [];
  const api = { async send(text, replyTo) { sends.push({ text, replyTo }); },
    async card() { assert.fail('trainer selection must not edit the card'); },
    async upload() { assert.fail('trainer selection must not sync'); } };
  const command = '/pending يحتاج موعد #أحمد';
  await request(command, api, 305, 99);
  await request(command, api, 306, 7, 'group');
  assert.deepEqual(sends, []);
  await request(command, api, 307);
  await request(command, api, 307);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].replyTo, 307);
  assert.match(sends[0].text, /المدرّب الحالي: \/pending يحتاج موعد id current/u);
  assert.match(sends[0].text, /المدرّب السابق \(غير نشط\): \/pending يحتاج موعد id former/u);
  assert.doesNotMatch(sends[0].text, /المدرّب المنتهي|id retired|عنوان|\/task|أصل طلب/u);
  const ids = text => [...text.matchAll(/\/task (\d+)/gu)].map(match => Number(match[1]));
  for (const [index, [id, taskId]] of [['current', 81], ['former', 82]].entries()) {
    const shortcut = sends[0].text.split('\n').find(line => line.endsWith('id ' + id)).split(': ').at(-1);
    await request(shortcut, api, 308 + index);
    assert.deepEqual(ids(sends.at(-1).text), [taskId]);
    assert.doesNotMatch(sends.at(-1).text, /عنوان بلا موعد عن قصد|عنوان موعد محفوظ|عنوان مغلق تجريبي|أصل طلب/u);
  }
  assert.deepEqual(saved(), before);
});

test('the deliberate undated filter includes only coordinator choices without an active draft', async t => {
  const { request, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','مدرب أول','أحمد'),('b','مدرب ثان','سارة')");
    const draft = JSON.stringify(parseDue('التسليم بكرا الصبح', '2026-01-15T12:00:00Z').draft);
    const task = db.prepare('INSERT INTO tasks(id,trainer_id,title,status,due_at,due_draft,due_cleared) VALUES (?,?,?,?,?,?,?)');
    for (const row of [
      [31,'a','بلا موعد بقرار','waiting',null,null,1],
      [32,'a','تاريخ فارغ قديم','following','',null,1],
      [33,'a','لم يحدد موعد','waiting',null,null,0],
      [34,'a','تحديد جديد مفتوح','waiting',null,draft,1],
      [35,'a','سجل موعد متناقض','waiting','2026-01-17T10:00:00Z',null,1],
      [36,'a','موعد محفوظ تالف','waiting','2026-02-30T10:00:00Z',null,1],
      [37,'a','تكليف مغلق','done',null,null,1],
      [38,'b','قرار مدرب آخر','waiting',null,null,1],
    ]) task.run(...row);
    db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
      SELECT id,'fixture:chosen-undated:'||id,'أصل تجريبي','2026-01-15T11:00:00Z',trainer_id,'request','recorded',id FROM tasks`);
  });
  const state = () => {
    const db = openDb(filename);
    try { return db.prepare('SELECT * FROM tasks ORDER BY id').all(); }
    finally { db.close(); }
  };
  const before = state(), sends = [];
  const api = { async send(text, replyTo) { sends.push({ text, replyTo }); },
    async card() { assert.fail('the list must not open cards'); },
    async upload() { assert.fail('the list must not export'); } };
  const command = '/pending بلا موعد باختيار';
  await request(command, api, 70, 99);
  await request(command, api, 71, 7, 'group');
  assert.deepEqual(sends, []);
  const ids = text => [...text.matchAll(/\/task (\d+)/gu)].map(match => Number(match[1]));
  await request(command, api, 72);
  assert.deepEqual(ids(sends.at(-1).text), [31, 32, 38]);
  await request(command + ' المنسّق #أحمد', api, 73);
  assert.deepEqual(ids(sends.at(-1).text), [31, 32]);
  assert.match(sends.at(-1).text, /^عدد التكليفات المطابقة: 2$/mu);
  assert.doesNotMatch(sends.at(-1).text, /^الصفحة /mu);
  assert.match(sends.at(-1).text, /بلا موعد باختيار المنسّق · \/task 31/u);
  assert.doesNotMatch(sends.at(-1).text, /قرار مدرب آخر|موعد متناقض|أصل تجريبي/u);
  await request('/pending يحتاج موعد id a', api, 74);
  assert.deepEqual(ids(sends.at(-1).text), [33]);
  await request('/pending بلا موعد id a', api, 75);
  assert.match(sends.at(-1).text, /تحديد جديد مفتوح[^\n]+بانتظار التحديد/u);
  assert.match(sends.at(-1).text, /موعد محفوظ تالف[^\n]+موعد غير صالح/u);
  assert.deepEqual(state(), before);

});

test('/kpimissing privately lists saved evaluation IDs with exact scope, drafts and pagination', async t => {
  const { archivedKpiHoldContext } = require('../src/trainer-sheet-data');
  const { kpiHoldKey } = require('../src/kpi-hold-receipt');
  const { request, options, filename } = fixture(t, db => {
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','أحمد آخر','أحمد')");
    const insert=db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft) VALUES (?,?,?,?,?,?,?,?)");
    const explicit='تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٧-٠١: ٨٦٪';
    const add=(id,who='a',date='2026-12-31T22:00:00Z',draft=null,text=explicit,type='note',review='recorded')=>
      insert.run(id,'private-fixture-'+id,text+'\nprivate-body',date,who,type,review,draft);
    for(let id=1;id<=12;id++) add(id);
    add(13,'a','bad');
    add(14,'a','bad','{}');
    add(15,'a','bad');
    add(16,'b');
    add(17,'a','2026-12-31T21:59:59Z',null,explicit.replace('٢٠٢٧-٠١','٢٠٢٦-١٢'));
    add(18,'a','2026-12-31T22:00:00Z',null,explicit,'note','pending');
    const hold=archivedKpiHoldContext(db,15);
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(kpiHoldKey(15),JSON.stringify({binding:hold.binding,held:true,version:'a'.repeat(16)}));
    db.prepare("INSERT INTO settings(key,value) VALUES ('export_pending','1')").run();
  });
  options.trainers=[
    {id:'a',name:'أحمد',alias:'أحمد',google_sheets:{'2026-12':'private-december'}},
    {id:'b',name:'أحمد آخر',alias:'أحمد'}
  ];
  const sent=[];
  const api={async send(text,replyTo){sent.push({text,replyTo});},async card(){assert.fail('read-only list');},
    async upload(){assert.fail('no export');},get sheets(){assert.fail('no Sheets access');}};
  const db=openDb(filename);
  t.after(()=>db.close());
  const snapshot=()=>[db.prepare('SELECT * FROM messages ORDER BY id').all(),
    db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'kpi_missing_report:*' AND key NOT GLOB 'sync_report:*' ORDER BY key").all()];
  const before=snapshot();
  const command='/kpimissing 2027-01 id a';
  await request(command,api,800,99);
  await request(command,api,800,7,'group');
  assert.deepEqual(sent,[]);
  await request(command,api,800);
  await request(command,api,800);
  assert.equal(sent.length,1);
  const first=sent[0].text;
  const ids=text=>[...text.matchAll(/\/(?:kpicard|correction) (\d+)/gu)].map(m=>Number(m[1]));
  assert.deepEqual(ids(first),[1,2,3,4,5,6,7,8,9,10]);
  assert.match(first,/إجمالي مدخلات التقييم المطابقة محليًا: 14/u);
  assert.match(first,/تواريخ محفوظة تحتاج مراجعة: 2/u);
  assert.match(first,/مسودّات تصحيح لم تُطبّق بعد: 1/u);
  const next=first.match(/^التالي: (\/kpimissing [^\n]+)$/mu)?.[1];
  assert.equal(next,command+' بعد 10');
  await request(next,api,801);
  assert.deepEqual(ids(sent.at(-1).text),[11,12,13,14]);
  assert.match(sent.at(-1).text,/\/kpicard 13 · تاريخ محفوظ/u);
  assert.match(sent.at(-1).text,/\/correction 14 · مسودّة تصحيح لم تُطبّق · تاريخ محفوظ/u);
  assert.match(sent.at(-1).text,/بداية القائمة: \/kpimissing 2027-01 id a/u);
  assert.doesNotMatch(sent.at(-1).text,/إجمالي مدخلات/u);
  await request(command+' بعد 14',api,802);
  assert.deepEqual(ids(sent.at(-1).text),[]);
  assert.match(sent.at(-1).text,/بداية القائمة: \/kpimissing 2027-01 id a/u);
  await request(command+' بعد 16',api,803);
  assert.match(sent.at(-1).text,/رقم المتابعة لا يخصّ المدرّب/u);
  assert.equal(sent.at(-1).text.split('\n').at(-1),command);
  await request('/kpimissing ٢٠٢٧-٠١ #أحمد بعد ١٠',api,804);
  assert.match(sent.at(-1).text,/أكثر من مدرّب/u);
  assert.ok(sent.at(-1).text.includes(command));
  assert.ok(sent.at(-1).text.includes('/kpimissing 2027-01 id b'));
  assert.doesNotMatch(sent.at(-1).text,/بعد 10/u);
  await request('/kpimissing 2027-01 id b',api,805);
  assert.deepEqual(ids(sent.at(-1).text),[16]);
  await request('/kpimissing 2026-12 id a',api,806);
  assert.match(sent.at(-1).text,/ملف تقييم مرتبط بالفعل[^\n]+\/sync 2026-12 id a/u);
  await request('/kpimissing 2027-13 id a',api,807);
  assert.match(sent.at(-1).text,/استخدم \/kpimissing/u);
  assert.deepEqual(ids(sent.at(-1).text),[]);
  assert.deepEqual(snapshot(),before);
  for(const {text} of sent) {
    assert.ok(text.length<=4096);
    assert.doesNotMatch(text,/private|جودة الشرح|٨٦٪|bad/u);
  }
});

test('/kpiunplaced opens a private trainer-scoped list from the current sync count', async t => {
  const { parseKpiUnplacedRequest }=require('../src/plan-missing-report');
  const { request, options, filename }=fixture(t,db=>{
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','أحمد آخر','أحمد'),('c','مدرب مستقل','مستقل')");
    const put=db.prepare("INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review,draft) VALUES (?,?,?,?,?,?,?,?,?)");
    const implicit='تقييم جودة الشرح للأسبوع ١: ٨٧٪';
    const add=(id,who='a',text=implicit,received='bad',type='note',review='recorded',draft=null)=>
      put.run(id,'private-fixture:'+id,who,text+'\nprivate-body','bad',received,type,review,draft);
    for(let id=1;id<=13;id++) add(id);
    add(14,'a',implicit,'bad','note','recorded','{}');
    add(15,'a','تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٧-٠١: ٨٧٪');
    add(16,'a',implicit,'2027-01-01T10:00:00Z');
    add(17,'b');
    add(18,'c');
    add(19,'a',implicit,'bad','note','pending');
    db.prepare("INSERT INTO settings(key,value) VALUES ('export_pending','1')").run();
  });
  options.trainers=[
    {id:'a',name:'أحمد',alias:'أحمد',google_sheets:{'2027-01':'private-jan-a'}},
    {id:'b',name:'أحمد آخر',alias:'أحمد',google_sheets:{'2027-01':'private-jan-b'}},
    {id:'c',name:'مدرب مستقل',alias:'مستقل'},
  ];
  const sent=[];
  const api={async send(text,replyTo){sent.push({text,replyTo});},async card(){assert.fail('list must not open card');},
    async upload(){assert.fail('no export');},get sheets(){assert.fail('no Sheets access');}};
  const db=openDb(filename);t.after(()=>db.close());
  const snapshot=()=>[db.prepare('SELECT * FROM messages ORDER BY id').all(),
    db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'kpi_unplaced_report:*' AND key NOT GLOB 'sync_report:*' ORDER BY key").all()];
  const before=snapshot();
  const command='/kpiunplaced id a';
  const parser=text=>parseKpiUnplacedRequest({message_id:1,text});
  assert.equal(parser('/kpiunplaced_extra id a'),null);
  assert.equal(parseKpiUnplacedRequest({message_id:1,text:command,forward_date:0}),null);
  assert.equal(parseKpiUnplacedRequest({message_id:0,text:command}),null);
  assert.deepEqual(parser('/kpiunplaced\t id a بعد ۱۰'),{localId:'a',after:10});
  assert.deepEqual(parser('/kpiunplaced\nid a'),{splitLine:true});
  for(const bad of ['/kpiunplaced','/kpiunplaced id a بعد nope','/kpiunplaced id a بعد 999999999999999999','/kpiunplaced 2027-01 id a']) assert.deepEqual(parser(bad),{});
  await request(command,api,900,99);
  await request(command,api,900,7,'group');
  assert.deepEqual(sent,[]);
  await request('/sync id a',api,901);
  const source=sent.at(-1).text;
  assert.match(source,/تقييمات محفوظة لم يُحدَّد شهرها حاليًا: 14/u);
  const shortcut=source.match(/^عرض بطاقات التقييم مجهولة الشهر: (\/kpiunplaced [^\n]+)$/mu)?.[1];
  assert.equal(shortcut,command);
  await request(shortcut,api,902);
  await request(shortcut,api,902);
  assert.equal(sent.length,2);
  const first=sent.at(-1).text;
  const ids=text=>[...text.matchAll(/\/(?:kpicard|correction) (\d+)/gu)].map(m=>Number(m[1]));
  assert.deepEqual(ids(first),[1,2,3,4,5,6,7,8,9,10]);
  assert.match(first,/إجمالي التقييمات المطابقة محليًا: 14/u);
  assert.match(first,/مسودّات تصحيح غير مطبّقة: 1/u);
  const next=first.match(/^التالي: (\/kpiunplaced [^\n]+)$/mu)?.[1];
  assert.equal(next,command+' بعد 10');
  await request(next,api,903);
  assert.deepEqual(ids(sent.at(-1).text),[11,12,13,14]);
  assert.match(sent.at(-1).text,/\/correction 14 · مسودّة تصحيح لم تُطبّق/u);
  assert.match(sent.at(-1).text,/بداية القائمة: \/kpiunplaced id a/u);
  assert.doesNotMatch(sent.at(-1).text,/إجمالي التقييمات/u);
  await request(command+' بعد 14',api,904);
  assert.match(sent.at(-1).text,/لا توجد تقييمات أخرى/u);
  assert.match(sent.at(-1).text,/بداية القائمة: \/kpiunplaced id a/u);
  await request(command+' بعد 17',api,905);
  assert.match(sent.at(-1).text,/رقم المتابعة لا يخصّ المدرّب/u);
  await request('/kpiunplaced #أحمد بعد ١٠',api,906);
  assert.match(sent.at(-1).text,/أكثر من مدرّب/u);
  assert.ok(sent.at(-1).text.includes(command));
  assert.ok(sent.at(-1).text.includes('/kpiunplaced id b'));
  assert.doesNotMatch(sent.at(-1).text,/بعد 10/u);
  await request('/kpiunplaced id b',api,907);
  assert.deepEqual(ids(sent.at(-1).text),[17]);
  await request('/kpiunplaced id c',api,908);
  assert.match(sent.at(-1).text,/ليس لهذا المدرّب أي ملف Google Sheets مرتبط/u);
  assert.deepEqual(ids(sent.at(-1).text),[]);
  await request('/kpiunplaced\nid a',api,909);
  assert.match(sent.at(-1).text,/اكتب الأمر في سطر واحد/u);
  assert.deepEqual(snapshot(),before);
  db.prepare("UPDATE messages SET received_at='2027-01-01T10:00:00Z' WHERE id=1").run();
  await request(command,api,910);
  assert.match(sent.at(-1).text,/إجمالي التقييمات المطابقة محليًا: 13/u);
  assert.deepEqual(ids(sent.at(-1).text),[2,3,4,5,6,7,8,9,10,11]);
  await request('/sync id a',api,911);
  assert.match(sent.at(-1).text,/تقييمات محفوظة لم يُحدَّد شهرها حاليًا: 13/u);
  db.prepare("UPDATE messages SET received_at='bad' WHERE id=1").run();
  assert.deepEqual(snapshot(),before);
  for(const {text} of sent) {
    assert.ok(text.length<=4096);
    assert.doesNotMatch(text,/private|جودة الشرح|٨٧٪|bad|\/kpihold \d+/u);
  }
});

test('/plandates follows scoped sync to current plan-date blockers without exposing or editing requests', async t => {
  const { parsePlanDatesRequest }=require('../src/plan-missing-report');
  const { request, options, filename }=fixture(t,db=>{
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','أحمد آخر','أحمد'),('c','مستقل','مستقل')");
    const task=db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status,due_draft) VALUES (?,?,'private title',?,?,?)");
    const msg=db.prepare("INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review,task_id,draft) VALUES (?,?,?,'private request',?,?,'request',?,?,?)");
    const valid='2027-01-01T10:00:00Z', invalid='2026-02-30T12:00:00Z';
    const add=(id,who='a',due=invalid,original=valid,received=valid,status='waiting',link=id,review='recorded',draft=null,dueDraft=null)=>{
      task.run(id,who,due,status,dueDraft);
      msg.run(id,'private-key-'+id,who,original,received,review,link,draft);
    };
    for(let id=1;id<=10;id++) add(id);
    add(11,'a',invalid,valid,valid,'done');
    add(12,'a',null,'bad','bad');
    add(13,'a','',null,'bad','done',null);
    add(14,'a',invalid,valid,valid,'waiting',14,'recorded','{}','{}');
    add(15,'a',null,'bad',valid);
    add(16,'a',valid,'bad','bad');
    add(17,'b');
    add(18,'c');
    db.prepare("INSERT INTO settings(key,value) VALUES ('export_pending','1')").run();
  });
  options.trainers=[
    {id:'a',name:'أحمد',alias:'أحمد',google_sheets:{'2027-01':'private-jan-a'}},
    {id:'b',name:'أحمد آخر',alias:'أحمد',google_sheets:{'2027-01':'private-jan-b'}},
    {id:'c',name:'مستقل',alias:'مستقل'}
  ];
  const sent=[];
  const api={async send(text,replyTo){sent.push({text,replyTo});},async card(){assert.fail('list must not open card');},
    async upload(){assert.fail('no export');},get sheets(){assert.fail('no Sheets access');}};
  const db=openDb(filename);t.after(()=>db.close());
  const snapshot=()=>[db.prepare('SELECT * FROM tasks ORDER BY id').all(),db.prepare('SELECT * FROM messages ORDER BY id').all(),
    db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'plan_dates_report:*' AND key NOT GLOB 'sync_report:*' AND key NOT GLOB 'plan_preview_report:*' AND key NOT GLOB 'plan_week_command:*' ORDER BY key").all()];
  const before=snapshot(),command='/plandates id a';
  const parser=text=>parsePlanDatesRequest({message_id:1,text});
  assert.equal(parser('/plandates_extra id a'),null);
  assert.equal(parsePlanDatesRequest({message_id:1,text:command,forward_date:0}),null);
  assert.deepEqual(parser('/plandates\t id a بعد ۱۰'),{localId:'a',after:10});
  assert.deepEqual(parser('/plandates\nid a'),{splitLine:true});
  for(const bad of ['/plandates','/plandates id a بعد nope','/plandates id a بعد 999999999999999999','/plandates 2027-01 id a']) assert.deepEqual(parser(bad),{});
  await request(command,api,930,99);
  await request(command,api,930,7,'group');
  assert.deepEqual(sent,[]);
  await request('/sync id a',api,931);
  assert.match(sent.at(-1).text,/تكليفات محفوظة لا يمكن تحديد شهر خطتها حاليًا: 14 · منها مكتملة: 2/u);
  const shortcut=sent.at(-1).text.match(/^عرض تكليفات الخطة مجهولة الشهر: (\/plandates [^\n]+)$/mu)?.[1];
  assert.equal(shortcut,command);
  await request(shortcut,api,932);
  await request(shortcut,api,932);
  assert.equal(sent.length,2);
  const first=sent.at(-1).text;
  const ids=text=>[...text.matchAll(/\/planpreview (\d+)/gu)].map(m=>Number(m[1]));
  assert.deepEqual(ids(first),[1,2,3,4,5,6,7,8,9,10]);
  assert.match(first,/إجمالي التكليفات المطابقة محليًا: 14 · منها مكتملة: 2/u);
  assert.match(first,/مواعيد محفوظة غير صالحة: 12 · بلا موعد أو تاريخ طلب صالح: 2/u);
  assert.match(first,/مسودّات تصحيح غير مطبّقة: 1/u);
  assert.match(first,/اختيارات موعد لم تُحفظ: 1/u);
  const next=first.match(/^التالي: (\/plandates [^\n]+)$/mu)?.[1];
  assert.equal(next,command+' بعد 10');
  await request(next,api,933);
  const second=sent.at(-1).text;
  assert.deepEqual(ids(second),[11,12,13,14]);
  assert.match(second,/\/planpreview 11 · \/task 11 · مكتمل · موعد محفوظ غير صالح/u);
  assert.match(second,/\/planpreview 12 · \/task 12 · بلا موعد أو تاريخ طلب صالح/u);
  assert.match(second,/\/planpreview 13 · الطلب لا يملك بطاقة تكليف قابلة للفتح[^\n]+مكتمل · بلا موعد أو تاريخ طلب صالح/u);
  assert.doesNotMatch(second,/\/task 13\b/u);
  assert.match(second,/\/planpreview 14[^\n]+مسودّة تصحيح لم تُطبّق · اختيار موعد لم يُحفظ/u);
  assert.match(second,/بداية القائمة: \/plandates id a/u);
  assert.doesNotMatch(second,/إجمالي التكليفات/u);
  const previewCommands=[...second.matchAll(/\/planpreview \d+/gu)].map(m=>m[0]);
  await request(previewCommands[0],api,950);
  const completed=sent.at(-1).text;
  assert.match(completed,/معاينة خطة التكليف #11 · شهر غير محدّد/u);
  assert.match(completed,/التكليف مكتمل[^\n]+لا يُعاد تشغيل التذكير/u);
  assert.match(completed,/الموعد المحفوظ غير صالح/u);
  assert.match(completed,/تكليفات هذا المدرّب مجهولة شهر الخطة: \/plandates id a/u);
  assert.match(completed,/معاينة محلية لا تبدأ المزامنة/u);
  await request(previewCommands[2],api,951);
  const legacy=sent.at(-1).text;
  assert.match(legacy,/تاريخ الطلب ووقت التحويل غير صالحين/u);
  assert.match(legacy,/التكليف مكتمل/u);
  assert.match(legacy,/راجع رابط الطلب في الأرشيف/u);
  assert.doesNotMatch(legacy,/\/task 13/u);
  await request(previewCommands[3],api,952);
  const draft=sent.at(-1).text;
  assert.match(draft,/مسودّة التصحيح لم تُطبّق/u);
  assert.match(draft,/راجع مسودّة التكليف: \/correction 14/u);
  assert.match(draft,/تعديل الموعد لم يُحفظ بعد؛ لا تُستخدم المسودّة لتحديد شهر الخطة/u);
  assert.doesNotMatch(draft,/\/task 14|\/planweek/u);
  await request('/planweek 14 2',api,953);
  assert.match(sent.at(-1).text,/لم يُحفظ الاختيار[^\n]+مسودّة تصحيح[^\n]+\/pending تصحيح id a/u);
  assert.match(sent.at(-1).text,/\/planpreview 14/u);
  assert.match(sent.at(-1).text,/\/plandates id a/u);
  assert.doesNotMatch(sent.at(-1).text,/للتأكيد أرسل/u);
  await request('/planpreview 18',api,954);
  assert.doesNotMatch(sent.at(-1).text,/\/plandates/u,'trainer without mappings has no plan-date report suggestion');

  await request(command+' بعد 14',api,934);
  assert.match(sent.at(-1).text,/لا توجد تكليفات أخرى/u);
  assert.match(sent.at(-1).text,/بداية القائمة: \/plandates id a/u);
  await request(command+' بعد 17',api,935);
  assert.match(sent.at(-1).text,/رقم المتابعة لا يخصّ المدرّب/u);
  await request('/plandates #أحمد بعد ١٠',api,936);
  assert.match(sent.at(-1).text,/أكثر من مدرّب/u);
  assert.ok(sent.at(-1).text.includes(command));
  assert.ok(sent.at(-1).text.includes('/plandates id b'));
  assert.doesNotMatch(sent.at(-1).text,/بعد 10/u);
  await request('/plandates id b',api,937);
  assert.deepEqual(ids(sent.at(-1).text),[17]);
  await request('/plandates id c',api,938);
  assert.match(sent.at(-1).text,/ليس لهذا المدرّب أي ملف Google Sheets مرتبط/u);
  await request('/plandates\nid a',api,939);
  assert.match(sent.at(-1).text,/اكتب الأمر في سطر واحد/u);
  assert.deepEqual(snapshot(),before);
  db.prepare("UPDATE tasks SET due_at='2027-01-01T10:00:00Z' WHERE id=1").run();
  await request(command,api,940);
  assert.match(sent.at(-1).text,/إجمالي التكليفات المطابقة محليًا: 13/u);
  assert.deepEqual(ids(sent.at(-1).text),[2,3,4,5,6,7,8,9,10,11]);
  await request('/sync id a',api,941);
  assert.match(sent.at(-1).text,/تكليفات محفوظة لا يمكن تحديد شهر خطتها حاليًا: 13/u);
  db.prepare("UPDATE tasks SET due_at='2026-02-30T12:00:00Z' WHERE id=1").run();
  assert.deepEqual(snapshot(),before);
  for(const {text} of sent) {
    assert.ok(text.length<=4096);
    assert.doesNotMatch(text,/private|2026-02-30|bad/u);
  }
});

test('/plantiming follows scoped sync to all uncertain completed deliveries across pages', async t => {
  const { parsePlanTimingRequest }=require('../src/plan-missing-report');
  const { request, options, filename }=fixture(t,db=>{
    db.exec("INSERT INTO trainers(id,name,alias) VALUES ('a','أحمد','أحمد'),('b','أحمد آخر','أحمد'),('c','مستقل','مستقل')");
    const task=db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reply_id) VALUES (?,?,'private title',?,'done',?)");
    const msg=db.prepare("INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review,task_id,outcome) VALUES (?,?,?,'private reply',?,?,?,?,?,?)");
    const due='2026-12-31T22:00:00Z',late='2027-01-01T10:00:00Z',early='2026-12-31T21:59:59Z';
    const add=(id,who='a',deadline=due,delivery=late)=>{
      task.run(id,who,deadline,id+100);
      msg.run(id,'private-key-'+id,who,null,early,'request','recorded',id,null);
      msg.run(id+100,'private-known-'+id,who,delivery,delivery,'reply','confirmed',id,'done');
      msg.run(id+200,'private-unknown-'+id,who,'bad original','bad receipt','reply','confirmed',id,'done');
    };
    for(let id=1;id<=13;id++)add(id);
    add(14,'a','2026-12-30T13:00:00Z'); // Previous linked month.
    add(15,'a','2027-02-01T10:00:00Z','bad original'); // Unlinked.
    add(16,'a',due,early); // Timely despite unknown.
    add(17,'b');
    add(18,'c');
    db.prepare("INSERT INTO settings(key,value) VALUES ('export_pending','1')").run();
  });
  options.trainers=[
    {id:'a',name:'أحمد',alias:'أحمد',google_sheets:{'2026-12':'private-dec-a','2027-01':'private-jan-a'}},
    {id:'b',name:'أحمد آخر',alias:'أحمد',google_sheets:{'2027-01':'private-jan-b'}},
    {id:'c',name:'مستقل',alias:'مستقل'}
  ];
  const sent=[];
  const api={async send(text,replyTo){sent.push({text,replyTo});},async card(){assert.fail('list must not open card');},
    async upload(){assert.fail('no export');},get sheets(){assert.fail('no Sheets access');}};
  const db=openDb(filename);t.after(()=>db.close());
  const snapshot=()=>[db.prepare('SELECT * FROM tasks ORDER BY id').all(),db.prepare('SELECT * FROM messages ORDER BY id').all(),
    db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'plan_timing_report:*' AND key NOT GLOB 'sync_report:*' AND key NOT GLOB 'plan_preview_report:*' ORDER BY key").all()];
  const before=snapshot(),command='/plantiming 2027-01 id a';
  const parse=text=>parsePlanTimingRequest({message_id:1,text});
  assert.equal(parse('/plantiming_extra id a'),null);
  assert.equal(parsePlanTimingRequest({message_id:1,text:command,forward_date:0}),null);
  assert.deepEqual(parse('/plantiming ٢٠٢٧-٠١ id a بعد ۱۰'),{month:'2027-01',localId:'a',after:10});
  assert.deepEqual(parse('/plantiming id a'),{localId:'a',after:0});
  assert.deepEqual(parse('/plantiming\nid a'),{splitLine:true});
  for(const bad of ['/plantiming','/plantiming 2027-13 id a','/plantiming id a بعد nope','/plantiming 2027-01 id a بعد 999999999999999999'])assert.deepEqual(parse(bad),{});
  await request(command,api,970,99);
  await request(command,api,970,7,'group');
  assert.deepEqual(sent,[]);
  await request('/sync 2027-01 id a',api,971);
  assert.match(sent.at(-1).text,/تكليفات مكتملة توقيت تسليمها غير محسوم محليًا: 13/u);
  const shortcut=sent.at(-1).text.match(/^عرض كل حالات توقيت التسليم غير المحسوم: (\/plantiming [^\n]+)$/mu)?.[1];
  assert.equal(shortcut,command);
  await request(shortcut,api,972);
  await request(shortcut,api,972);
  assert.equal(sent.length,2);
  const ids=text=>[...text.matchAll(/\/planpreview (\d+)/gu)].map(m=>Number(m[1]));
  const first=sent.at(-1).text;
  assert.deepEqual(ids(first),[1,2,3,4,5,6,7,8,9,10]);
  assert.match(first,/إجمالي التكليفات المطابقة محليًا: 13/u);
  const next=first.match(/^التالي: (\/plantiming [^\n]+)$/mu)?.[1];
  assert.equal(next,command+' بعد 10');
  await request(next,api,973);
  assert.deepEqual(ids(sent.at(-1).text),[11,12,13]);
  assert.doesNotMatch(sent.at(-1).text,/إجمالي التكليفات/u);
  assert.match(sent.at(-1).text,/بداية القائمة: \/plantiming 2027-01 id a/u);
  await request(command+' بعد 13',api,974);
  assert.match(sent.at(-1).text,/لا توجد تكليفات أخرى/u);
  await request(command+' بعد 17',api,975);
  assert.match(sent.at(-1).text,/رقم المتابعة لا يخصّ المدرّب/u);
  await request('/plantiming 2027-01 #أحمد بعد 10',api,976);
  assert.match(sent.at(-1).text,/أكثر من مدرّب/u);
  assert.ok(sent.at(-1).text.includes(command));
  assert.ok(sent.at(-1).text.includes('/plantiming 2027-01 id b'));
  assert.doesNotMatch(sent.at(-1).text,/بعد 10/u);
  await request('/plantiming id a',api,977);
  assert.match(sent.at(-1).text,/إجمالي التكليفات المطابقة محليًا: 14/u);
  await request('/plantiming id a بعد 10',api,978);
  assert.deepEqual(ids(sent.at(-1).text),[11,12,13,14]);
  await request('/plantiming 2027-02 id a',api,979);
  assert.match(sent.at(-1).text,/لا يوجد ملف خطة مرتبط[^\n]+\/sync 2027-02 id a/u);
  await request('/plantiming id b',api,980);
  assert.deepEqual(ids(sent.at(-1).text),[17]);
  await request('/plantiming id c',api,981);
  assert.match(sent.at(-1).text,/ليس لهذا المدرّب أي ملف Google Sheets مرتبط/u);
  await request('/planpreview '+ids(first)[0],api,982);
  assert.match(sent.at(-1).text,/توقيت التسليم غير محسوم/u);
  assert.deepEqual(snapshot(),before);
  db.prepare("UPDATE messages SET received_at='2027-01-01T10:00:00Z' WHERE id=201").run();
  await request(command,api,983);
  assert.match(sent.at(-1).text,/إجمالي التكليفات المطابقة محليًا: 12/u);
  assert.deepEqual(ids(sent.at(-1).text),[2,3,4,5,6,7,8,9,10,11]);
  db.prepare("UPDATE messages SET received_at='bad receipt' WHERE id=201").run();
  assert.deepEqual(snapshot(),before);
  for(const {text} of sent){assert.ok(text.length<=4096);assert.doesNotMatch(text,/private|bad original|bad receipt|2026-12-31T21:59:59/u);}
});

for (const kind of ['planweek', 'kpihold']) test(
  `/${kind} commits the decision and its text-free receipt atomically before delivery`, async t => {
  const plan = kind === 'planweek';
  const { planWeekDecisionKey } = require('../src/plan-week-receipt');
  const { kpiHoldKey } = require('../src/kpi-hold-receipt');
  const decisionKey = plan ? planWeekDecisionKey(42) : kpiHoldKey(42);
  const prefix = plan ? 'plan_week_command' : 'kpi_hold_command';
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'fixture-sheet' } };
  const { filename, options, request } = fixture(t, db => {
    loadTrainers(db, [trainer]);
    if (plan) {
      db.exec("INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES (42,'fixture:plan','أرسل التقرير من الأسبوع ٢ إلى الأسبوع ٣','2026-01-14T10:00:00Z','a','request','recorded',42)");
      db.exec("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (42,'a','تقرير تجريبي','2026-01-15T15:00:00Z')");
    } else {
      db.exec("INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review) VALUES (42,'fixture:kpi','تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-٠١: ٨٠٪','invalid','invalid','a','note','recorded')");
    }
  });
  options.trainers = [trainer];
  const read = id => {
    const db = openDb(filename);
    try {
      const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
      return { decision: get(decisionKey), receipt: get(prefix + ':7:' + id) };
    } finally { db.close(); }
  };
  const dbExec = sql => {
    const db = openDb(filename);
    try { db.exec(sql); } finally { db.close(); }
  };
  const replies = [];
  const api = {
    async send(text) { replies.push(text); },
    async upload() { assert.fail('local commands must not upload'); },
    sheets: { async read() { assert.fail('local commands must not open Sheets'); },
      async write() { assert.fail('local commands must not write Sheets'); } },
  };
  const preview = plan ? '/planweek 42 2' : '/kpihold 42 hold';
  await assert.rejects(request(preview, { ...api, async send() { throw new ProviderRequestError('Telegram sendMessage', 403); } }, 80));
  assert.deepEqual(read(80), { decision: undefined, receipt: undefined });
  await request(preview, api, 80);
  const confirmation = replies.pop()?.match(new RegExp(preview + ' [a-f0-9]{16}', 'u'))?.[0];
  assert.ok(confirmation, 'real preview must issue a valid confirmation');
  // Both persistence failures must roll back all local state.
  for (const [id, condition] of [[81, `NEW.key='${prefix}:7:81'`], [82, `NEW.key='${decisionKey}'`]]) {
    dbExec(`CREATE TRIGGER fail_fixture_write BEFORE INSERT ON settings WHEN ${condition}
      BEGIN SELECT RAISE(ABORT,'fixture atomic persistence failure'); END`);
    await assert.rejects(request(confirmation, api, id), /fixture atomic persistence failure/u);
    assert.deepEqual(read(id), { decision: undefined, receipt: undefined });
    assert.deepEqual(replies, []);
    dbExec('DROP TRIGGER fail_fixture_write');
  }
  // A claim silently ignored by storage also must not execute the decision.
  dbExec(`CREATE TRIGGER ignore_fixture_claim BEFORE INSERT ON settings WHEN NEW.key='${prefix}:7:83'
      BEGIN SELECT RAISE(IGNORE); END`);
  await request(confirmation, api, 83);
  assert.deepEqual(read(83), { decision: undefined, receipt: undefined });
  assert.deepEqual(replies, []);
  dbExec('DROP TRIGGER ignore_fixture_claim');
  // The same validated confirmation now commits both before sending.
  let saved;
  await assert.rejects(request(confirmation, { ...api, async send() {
    saved = read(81);
    assert.equal(saved.receipt, 'unconfirmed');
    assert.ok(saved.decision);
    throw new ProviderRequestError('Telegram sendMessage', 403);
  } }, 81), /403/u);
  assert.equal(JSON.parse(saved.decision)[plan ? 'week' : 'held'], plan ? 2 : true);
  assert.deepEqual(read(81), saved);
  await request(confirmation, api, 81);
  assert.deepEqual(read(81), saved, 'the old request must not mutate or send again');
  assert.deepEqual(replies, []);
  // A fresh request reviews the committed decision without replay.
  await request(preview, api, 84);
  assert.match(replies.at(-1), plan ? /محفوظ بالفعل/u : /مستثناة بالفعل/u);
  assert.deepEqual(read(84), { decision: saved.decision, receipt: '1' });
});
