'use strict';
const oneDriveFolder = { id: 'synthetic-folder', folder: {}, parentReference: { driveId: 'synthetic-drive' } };

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const manifest = require('../package.json');
const workflow = require('../workflows/trainer-tracking.json');

test('the Worker archive row probe reads generated Excel with runtime-only dependencies', async () => {
  const { archiveWorkbookTextCount } = require('../scripts/archive-workbook-probe');
  const { writeWorkbook } = require('../src/archive-export');
  const text = 'ملاحظة تجريبية في أرشيف الرسائل';
  const columns = [{ header: 'معرّف الرسالة', key: 'id', width: 23 },
    { header: 'النص الأصلي أو تعليق المرفق', key: 'text', width: 65 }];
  const before = await writeWorkbook('أرشيف الرسائل', columns, [{ id: text, text: 'رسالة أخرى' }]);
  const after = await writeWorkbook('أرشيف الرسائل', columns, [{ id: 'fixture:1', text }]);
  assert.equal(archiveWorkbookTextCount(before, text), 0, 'text outside column B does not count');
  assert.equal(archiveWorkbookTextCount(after, text), 1);
  const duplicates = await writeWorkbook('أرشيف الرسائل', columns, [{ id: 'fixture:1', text }, { id: 'fixture:2', text }]);
  assert.equal(archiveWorkbookTextCount(duplicates, text), 2, 'repeated shared strings still count both rows');
});

test('the packaged node matches both operations in the inactive, credential-free n8n workflow', () => {
  assert.equal(workflow.active, false);
  assert.ok(workflow.nodes.every(node => !Object.keys(node.credentials ?? {}).length));
  assert.deepEqual(manifest.n8n.nodes, ['nodes/TrainerTracking.node.js']);
  const { TrainerTracking } = require(resolve(__dirname, '..', manifest.n8n.nodes[0]));
  const node = new TrainerTracking();
  assert.equal(typeof node.execute, 'function');
  const custom = workflow.nodes.filter(entry => entry.type.startsWith('CUSTOM.'));
  assert.equal(custom.length, 2);
  assert.deepEqual(custom.map(entry => entry.parameters.operation).sort(), ['tick', 'update']);
  const operation = node.description.properties.find(property => property.name === 'operation');
  for (const entry of custom) {
    assert.equal(entry.type, `CUSTOM.${node.description.name}`);
    assert.equal(entry.typeVersion, node.description.version);
    assert.ok(operation.options.some(option => option.value === entry.parameters.operation));
  }
  for (const [triggerType, expected] of [
    ['n8n-nodes-base.telegramTrigger', 'update'], ['n8n-nodes-base.scheduleTrigger', 'tick'],
  ]) {
    const trigger = workflow.nodes.find(entry => entry.type === triggerType);
    assert.ok(trigger, `missing ${triggerType}`);
    const next = workflow.connections[trigger.name].main.flat().map(connection => connection.node);
    assert.deepEqual(next, [custom.find(entry => entry.parameters.operation === expected).name]);
  }
});

test('the n8n template disables execution history and per-node progress snapshots', () => {
  assert.equal(workflow.settings.saveDataSuccessExecution, 'none');
  assert.equal(workflow.settings.saveDataErrorExecution, 'none');
  assert.equal(workflow.settings.saveManualExecutions, false);
  assert.equal(workflow.settings.saveExecutionProgress, false);
  assert.deepEqual(Object.keys(workflow.pinData ?? {}), [], 'never export pinned message samples');
});

test('the n8n template uses Jerusalem time, checks every minute, and receives card button presses', () => {
  const timer = workflow.nodes.find(entry => entry.type === 'n8n-nodes-base.scheduleTrigger');
  const telegram = workflow.nodes.find(entry => entry.type === 'n8n-nodes-base.telegramTrigger');
  assert.equal(workflow.settings.timezone, 'Asia/Jerusalem');
  assert.deepEqual(timer.parameters.rule.interval, [{ field: 'minutes', minutesInterval: 1 }]);
  assert.deepEqual([...telegram.parameters.updates].sort(), ['callback_query', 'message']);
});

test('an empty Telegram input cannot run the scheduled path or request credentials', async () => {
  const { TrainerTracking } = require('../nodes/TrainerTracking.node');
  for (const input of [[], [{}], [{ json: null }], [{ json: [] }]]) {
    const context = {
      getNodeParameter: () => 'update', getInputData: () => input,
      async getCredentials() { assert.fail('invalid input must not reach credentials'); },
    };
    await assert.rejects(TrainerTracking.prototype.execute.call(context), /Telegram update must be an object/u);
  }
  const unrecognized = { getNodeParameter: () => 'unexpected', getInputData() { assert.fail('must validate the operation first'); } };
  await assert.rejects(TrainerTracking.prototype.execute.call(unrecognized), /Unsupported Trainer Tracking operation/u);
});

test('the packaged execution paths deliver a synthetic card, export, and scheduled summary', async t => {
  const { executeTracker } = require('../nodes/TrainerTracking.node');
  const { openDb } = require('../src/db');
  const dir = mkdtempSync(join(tmpdir(), 'trainer-packaged-execution-'));
  t.after(() => rmSync(dir, { recursive: true }));
  let wall = Date.parse('2026-01-15T13:40:00.000Z');
  const settings = { filename: join(dir, 'tracker.sqlite'), clock: () => wall,
    env: { COORDINATOR_CHAT_ID: '7', COORDINATOR_TELEGRAM_ID: '7' },
    readTrainers: () => [{ id: 'a', name: 'أحمد', telegram_id: '22' }],
  };
  const messages = [], uploads = [];
  const context = (operation, json) => ({
    getNodeParameter: () => operation, getInputData: () => [{ json }],
    async getCredentials(id) {
      assert.equal(id, 'telegramApi');
      return { accessToken: 'fixture' };
    },
    helpers: {
      async httpRequest({ url, body }) {
        assert.ok(url.endsWith('/sendMessage'));
        assert.equal(body.chat_id, '7');
        messages.push(body.text);
        return { statusCode: 200, body: { ok: true, result: { message_id: 100 + messages.length, chat: { id: 7 } } } };
      },
      async httpRequestWithAuthentication(id, { url, method, body }) {
        assert.equal(id, 'microsoftOAuth2Api');
        if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
        assert.equal(method, 'PUT');
        assert.equal(body.readUInt32LE(0), 0x04034b50);
        const name = url.split('/').at(-2).replace(/:$/u, '');
        uploads.push(decodeURIComponent(name));
        return { statusCode: 200, body: { id: 'synthetic-drive-item' } };
      },
    },
  });
  const update = { message: { message_id: 1, text: 'يرجى إرسال تقرير الحضور بتاريخ 2026-01-15 الساعة ١٥', date: 1768471200,
    chat: { id: 7, type: 'private' }, from: { id: 7 }, forward_origin: { type: 'user', sender_user: { id: 22 } },
  } };
  assert.deepEqual(await executeTracker(context('update', update), settings), [[{ json: { operation: 'update' } }]]);
  assert.match(messages[0], /تقرير الحضور/u);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  const replay = context('tick', { timestamp: '2026-01-14T15:00:00.000Z' });
  assert.deepEqual(await executeTracker(replay, settings),
    [[{ json: { operation: 'tick' } }]]);
  assert.match(messages[1], /^فات موعد[\s\S]+تقرير الحضور/u);
  assert.equal(messages.length, 2, 'the old tick must not send a summary before 17:00 today');
  wall = Date.parse('2026-01-15T15:00:00.000Z');
  await executeTracker(replay, settings);
  await executeTracker(replay, settings);
  assert.match(messages[2], /^ملخص التكليفات المفتوحة[\s\S]+تقرير الحضور/u);
  assert.equal(messages.length, 3, 'the current summary and reminder each reach Telegram once');
  const db = openDb(settings.filename);
  try {
    const status = db.prepare('SELECT value FROM settings WHERE key=?');
    assert.deepEqual(JSON.parse(status.get('daily_summary').value), { date: '2026-01-15' });
    assert.equal(Number(status.get('scheduled_check_started').value), Date.parse('2026-01-14T15:00:00.000Z'));
  } finally { db.close(); }
  assert.equal(uploads.length, 2, 'the scheduled run reuses unchanged exports');
});

test('packaged n8n tells the coordinator when a stale card button saved nothing', async t => {
  const { executeTracker } = require('../nodes/TrainerTracking.node');
  const { openDb } = require('../src/db');
  const dir = mkdtempSync(join(tmpdir(), 'trainer-stale-card-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','مدرّب تجريبي');
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تقرير تجريبي','2026-01-16T11:30:00Z');
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,card_id,revision,task_id,candidate_id)
      VALUES(1,'7:1','أرسل التقرير','2026-01-15T09:00:00Z','a','request','recorded',101,3,1,NULL),
        (2,'7:2','رفعت التقرير','2026-01-15T10:00:00Z','a','reply','pending',204,3,NULL,1);`);
  } finally { db.close(); }
  const snapshot = () => {
    const current = openDb(filename);
    try {
      return {
        task: { ...current.prepare('SELECT status,due_at,due_draft,last_reply_id FROM tasks WHERE id=1').get() },
        reply: { ...current.prepare('SELECT review,task_id,card_id,revision FROM messages WHERE id=2').get() },
      };
    } finally { current.close(); }
  };
  const before = snapshot();
  const calls = [], uploads = [];
  const settings = { filename, clock: () => Date.parse('2026-01-15T12:00:00Z'),
    env: { COORDINATOR_CHAT_ID: '7', COORDINATOR_TELEGRAM_ID: '7' },
    readTrainers: () => [{ id: 'a', name: 'مدرّب تجريبي' }],
  };
  const tap = (id, message_id, data, actor = 7) => executeTracker({
    getNodeParameter: () => 'update',
    getInputData: () => [{ json: { callback_query: { id, data, from: { id: actor },
      message: { message_id, chat: { id: 7, type: 'private' } },
    } } }],
    async getCredentials() { return { accessToken: 'fixture' }; },
    helpers: { async httpRequest({ url, body }) {
      const method = url.split('/').at(-1);
      calls.push({ method, body });
      if (method === 'answerCallbackQuery') {
        return body.callback_query_id === 'expired'
          ? { statusCode: 400, body: { ok: false, description: 'Bad Request: query is too old' } }
          : { statusCode: 200, body: { ok: true, result: true } };
      }
      assert.equal(method, 'editMessageText');
      assert.ok([101, 204].includes(body.message_id));
      return { statusCode: 200, body: { ok: true, result: { message_id: body.message_id, chat: { id: 7 } } } };
    }, async httpRequestWithAuthentication(id, { method }) {
      assert.equal(id, 'microsoftOAuth2Api');
        if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
      assert.equal(method, 'PUT');
      uploads.push(method);
      return { statusCode: 200, body: { id: 'synthetic-drive-item' } };
    } },
  }, settings);

  await tap('stranger', 104, '2:3:confirm:1', 99);
  assert.deepEqual(calls, []);
  for (const [id, card, data] of [['replaced', 104, '2:3:confirm:1'], ['expired', 101, '1:2:startDue:0']]) {
    await tap(id, card, data);
    assert.equal(calls.length, 1);
    const [{ method, body }] = calls.splice(0);
    assert.equal(method, 'answerCallbackQuery');
    assert.equal(body.callback_query_id, id);
    assert.match(body.text, /ما انحفظ اختيارك/u);
    assert.deepEqual(snapshot(), before);
  }
  await tap('wrong-record', 101, '2:3:confirm:1');
  assert.deepEqual(calls.splice(0), [{ method: 'answerCallbackQuery', body: { callback_query_id: 'wrong-record' } }]);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(uploads, []);
  await tap('current', 204, '2:3:confirm:1');
  assert.deepEqual(calls.map(call => call.method).sort(), ['answerCallbackQuery', 'editMessageText', 'editMessageText']);
  assert.deepEqual(calls.find(call => call.method === 'answerCallbackQuery').body, { callback_query_id: 'current' });
  const confirmed = snapshot();
  assert.deepEqual(confirmed, { task: { ...before.task, status: 'done', last_reply_id: 2 },
    reply: { ...before.reply, review: 'confirmed', task_id: 1, revision: 4 } });
  calls.length = 0;
  await tap('replay', 204, '2:3:confirm:1');
  assert.deepEqual(calls.map(call => call.method), ['answerCallbackQuery']);
  assert.deepEqual(uploads, ['PUT', 'PUT']);
  assert.deepEqual(snapshot(), confirmed);
});

test('an unreadable trainer file still allows private status without altering stored trainers', async t => {
  const { executeTracker } = require('../nodes/TrainerTracking.node');
  const { openDb, markDirty } = require('../src/db');
  const dir = mkdtempSync(join(tmpdir(), 'trainer-directory-status-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name,telegram_id) VALUES ('fixture','اسم خاص','22');
      INSERT INTO tasks(id,trainer_id,title) VALUES (42,'fixture','تكليف تجريبي محفوظ');`);
    markDirty(db);
  } finally { db.close(); }
  const settings = { filename, clock: () => Date.parse('2026-01-15T12:00:00Z'),
    env: { COORDINATOR_CHAT_ID: '7', COORDINATOR_TELEGRAM_ID: '7' },
    readTrainers() { throw new SyntaxError('synthetic sensitive directory contents'); },
  };
  const replies = [];
  const context = (operation, json) => ({
    getNodeParameter: () => operation, getInputData: () => [{ json }],
    async getCredentials() { return { accessToken: 'fixture' }; },
    helpers: {
      async httpRequest({ url, body }) {
        assert.ok(url.endsWith('/sendMessage'));
        replies.push(body);
        return { statusCode: 200, body: { ok: true, result: { message_id: 101, chat: { id: 7 } } } };
      },
      async httpRequestWithAuthentication() { assert.fail('invalid configuration cannot upload'); },
    },
  });
  await assert.rejects(executeTracker(context('tick', {}), settings), /trainers\.json/u);
  assert.deepEqual(replies, []);
  const message = { message_id: 1, chat: { id: 7, type: 'private' }, from: { id: 99 }, text: '/sync' };
  await executeTracker(context('update', { message }), settings);
  assert.deepEqual(replies, []);
  await executeTracker(context('update', { message: { ...message, from: { id: 7 } } }), settings);
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /دليل المدربين[^\n]+trainers\.json/u);
  assert.match(replies[0].text, /انتهى الفحص مع مشكلة/u);
  assert.doesNotMatch(replies[0].text, /synthetic sensitive|اسم خاص/u);
  await executeTracker(context('update', { message: { ...message, message_id: 2, from: { id: 7 } } }), {
    ...settings, readTrainers: () => [{ id: 'a', name: 'private fixture A', telegram_id: '559999991' },
      { id: 'b', name: 'private fixture B', telegram_id: '559999991' }],
  });
  assert.match(replies[1].text, /دليل المدربين[^\n]+trainers\.json/u);
  assert.doesNotMatch(replies[1].text, /private fixture|559999991/u);
  assert.match(replies[0].text, /استخدم \/pending لعرض التكليفات المحفوظة/u);
  const list = { message: { ...message, message_id: 3, text: '/pending id fixture', from: { id: 7 } } };
  await executeTracker(context('update', list), settings);
  await executeTracker(context('update', list), settings);
  assert.equal(replies.length, 3);
  assert.match(replies[2].text, /تكليف تجريبي محفوظ[^\n]+#42/u);
  assert.equal(replies[2].reply_parameters.message_id, 3);
  const general = /هذه حالة عامة؛ تعذّر تطبيق فلتر الشهر أو المدرّب على Google Sheets/u;
  assert.doesNotMatch(replies[0].text, general);
  for (const [message_id, text] of [[4, '/sync ٢٠٢٦-٠١'], [5, '/sync id fixture'], [6, '/sync ٢٠٢٦-٠١ id fixture']]) {
    const scoped = { message: { ...message, message_id, text, from: { id: 7 } } };
    await executeTracker(context('update', scoped), settings);
    assert.match(replies.at(-1).text.split('\n')[0], general);
    assert.match(replies.at(-1).text, /استخدم \/pending/u);
    assert.doesNotMatch(replies.at(-1).text, /synthetic sensitive|اسم خاص|تكليف تجريبي محفوظ/u);
  }
  const restored = openDb(filename);
  try {
    assert.equal(restored.prepare("SELECT active FROM trainers WHERE id='fixture'").get().active, 1);
    assert.equal(restored.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
    assert.equal(restored.prepare('SELECT status FROM tasks WHERE id=42').get().status, 'waiting');
  } finally { restored.close(); }
});

test('n8n rejects a card tap during a trainer directory failure and does not apply its replay after repair', async t => {
  const { executeTracker } = require('../nodes/TrainerTracking.node');
  const { openDb } = require('../src/db');
  const dir = mkdtempSync(join(tmpdir(), 'trainer-held-card-tap-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','مدرب تجريبي');
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تكليف تجريبي','2026-01-16T13:00:00Z');
      INSERT INTO messages(id,message_key,original_text,received_at,type,trainer_id,review,card_id,revision,task_id)
      VALUES(1,'7:1','أرسل التقرير','2026-01-15T09:00:00Z','request','a','recorded',101,3,1);`);
  } finally { db.close(); }
  const saved = () => {
    const state = openDb(filename);
    try { return {
      task: { ...state.prepare('SELECT due_at,due_draft,status FROM tasks WHERE id=1').get() },
      card: { ...state.prepare('SELECT card_id,revision,pending_view FROM messages WHERE id=1').get() },
    }; } finally { state.close(); }
  };
  const before = saved(), calls = [];
  let broken = true, lost = false;
  const settings = { filename, clock: () => Date.parse('2026-01-15T12:00:00Z'),
    env: { COORDINATOR_CHAT_ID: '7', COORDINATOR_TELEGRAM_ID: '7' },
    readTrainers() {
      if (broken) throw new SyntaxError('sensitive directory fixture');
      return [{ id: 'a', name: 'مدرب تجريبي' }];
    },
  };
  const tap = (id, actor = 7, revision = 3) => executeTracker({
    getNodeParameter: () => 'update',
    getInputData: () => [{ json: { callback_query: { id, data: `1:${revision}:startDue:0`, from: { id: actor },
      message: { message_id: 101, chat: { id: 7, type: 'private' } },
    } } }],
    async getCredentials() { return { accessToken: 'fixture' }; },
    helpers: { async httpRequest({ url, body }) {
      const method = url.split('/').at(-1);
      calls.push({ method, body });
      if (method === 'answerCallbackQuery') {
        if (lost) throw new Error('synthetic lost acknowledgement');
        return { statusCode: 200, body: { ok: true, result: true } };
      }
      assert.equal(method, 'editMessageText');
      return { statusCode: 200, body: { ok: true, result: { message_id: 101, chat: { id: 7 } } } };
    }, async httpRequestWithAuthentication() { assert.fail('this tap must not upload or sync'); } },
  }, settings);

  await tap('unauthorized', 99);
  assert.deepEqual(calls, []);
  lost = true;
  await assert.rejects(tap('lost'), /answerCallbackQuery: connection failed/u);
  lost = false;
  await tap('old-version', 7, 2);
  assert.deepEqual(saved(), before);
  broken = false;
  await tap('lost');
  assert.deepEqual(saved(), before);
  assert.deepEqual(calls.map(({ method, body }) => [method, body.callback_query_id]),
    [['answerCallbackQuery', 'lost'], ['answerCallbackQuery', 'old-version'], ['answerCallbackQuery', 'lost']]);
  for (const { body } of calls.splice(0)) {
    assert.match(body.text, /ما انحفظ اختيارك.*دليل المدرّبين.*\/sync/u);
    assert.doesNotMatch(body.text, /sensitive directory fixture/u);
  }
  await tap('fresh');
  assert.deepEqual(calls.map(call => call.method).sort(), ['answerCallbackQuery', 'editMessageText']);
  assert.deepEqual(calls.find(call => call.method === 'answerCallbackQuery').body, { callback_query_id: 'fresh' });
  assert.equal(saved().task.due_at, before.task.due_at);
  assert.notEqual(saved().task.due_draft, null);
  assert.equal(saved().card.revision, 4);
});

test('a scheduled reminder keeps its stored deadline when the trainer directory is unreadable', async t => {
  const { executeTracker } = require('../nodes/TrainerTracking.node');
  const { openDb, markDirty } = require('../src/db');
  const dir = mkdtempSync(join(tmpdir(), 'trainer-directory-reminders-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const deadline = '2026-01-15T11:30:00.000Z';
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name,telegram_id) VALUES ('a','أحمد','22');
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تقرير الحضور','${deadline}');
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id)
        VALUES (1,'fixture:1','أرسل تقرير الحضور','2026-01-15T10:00:00Z','a','request','recorded',1,101);`);
    markDirty(db);
  } finally { db.close(); }
  const settings = { filename, clock: () => Date.parse('2026-01-15T12:00:00Z'),
    env: { COORDINATOR_CHAT_ID: '7', COORDINATOR_TELEGRAM_ID: '7' },
    readTrainers() { throw new SyntaxError('synthetic sensitive directory contents'); },
  };
  const sent = [];
  const ctx = (operation, json) => ({
    getNodeParameter: () => operation, getInputData: () => [{ json }],
    async getCredentials() { return { accessToken: 'fixture' }; },
    helpers: {
      async httpRequest({ url, body }) {
        assert.ok(url.endsWith('/sendMessage'));
        assert.equal(body.chat_id, '7');
        sent.push(body);
        return { statusCode: 200, body: { ok: true, result: { message_id: 202, chat: { id: 7 } } } };
      },
      async httpRequestWithAuthentication() { assert.fail('invalid directory cannot trigger file synchronization'); },
    },
  });
  await assert.rejects(executeTracker(ctx('tick', {}), settings), /trainers\.json/u);
  await assert.rejects(executeTracker(ctx('tick', {}), settings), /trainers\.json/u);
  assert.equal(sent.length, 1, 'an already confirmed reminder must not be sent twice');
  assert.match(sent[0].text, /فات موعد تكليف أحمد[^\n]+#1[^]*تقرير الحضور/u);
  assert.equal(sent[0].reply_parameters.message_id, 101);

  const message = { message_id: 3, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: 'يرجى إرسال تقرير آخر',
    date: 1768478400, forward_origin: { type: 'user', date: 1768478400, sender_user: { id: 22 } } };
  await assert.rejects(executeTracker(ctx('update', { message }), settings), /trainers\.json/u);
  const check = openDb(filename);
  try {
    assert.equal(check.prepare('SELECT count(*) AS total FROM messages').get().total, 1);
    assert.deepEqual({ ...check.prepare('SELECT due_at,last_reminder_for FROM tasks WHERE id=1').get() },
      { due_at: deadline, last_reminder_for: deadline });
    assert.deepEqual({ ...check.prepare("SELECT active,telegram_id FROM trainers WHERE id='a'").get() },
      { active: 1, telegram_id: '22' });
    assert.equal(check.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  } finally { check.close(); }
});

test('OneDrive uploads can finish while loading the Telegram credential fails', async t => {
  const { executeTracker } = require('../nodes/TrainerTracking.node');
  const { openDb, markDirty } = require('../src/db');
  const { sendReminders } = require('../src/reminders');
  const { TelegramSendUnconfirmedError } = require('../src/provider-errors');
  const dir = mkdtempSync(join(tmpdir(), 'trainer-telegram-credential-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (1,'a','التكليف الأول','2026-01-15T11:00:00Z'),(2,'a','التكليف الثاني','2026-01-15T11:30:00Z');`);
    // The first task already had a genuine uncertain send before the outage.
    await assert.rejects(sendReminders(db, new Date('2026-01-15T11:00:00Z'), async () => {
      throw new TelegramSendUnconfirmedError('synthetic lost confirmation');
    }), AggregateError);
    markDirty(db);
  } finally { db.close(); }
  const settings = { filename, clock: () => Date.parse('2026-01-15T12:00:00Z'),
    env: { COORDINATOR_CHAT_ID: '7', COORDINATOR_TELEGRAM_ID: '7' },
    readTrainers: () => [{ id: 'a', name: 'أحمد' }],
  };
  let reads = 0, credential = 'unavailable';
  const notices = [], uploads = [];
  const context = {
    getNodeParameter: () => 'tick', getInputData: () => [{}],
    async getCredentials(id) {
      assert.equal(id, 'telegramApi');
      reads++;
      if (credential === 'unavailable') throw Error('private synthetic credential details');
      return { accessToken: credential === 'blank' ? '  ' : 'fixture' };
    },
    helpers: {
      async httpRequest({ url, body }) {
        assert.ok(url.endsWith('/sendMessage'));
        notices.push(body.text);
        return { statusCode: 200, body: { ok: true, result: { message_id: 101 + notices.length, chat: { id: 7 } } } };
      },
      async httpRequestWithAuthentication(id, { method, body }) {
        assert.equal(id, 'microsoftOAuth2Api');
        if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
        assert.equal(method, 'PUT');
        assert.equal(body.readUInt32LE(0), 0x04034b50);
        uploads.push(id);
        return { statusCode: 200, body: { id: 'synthetic-drive-item' } };
      },
    },
  };
  const attemptIds = () => {
    const saved = openDb(filename);
    try { return saved.prepare('SELECT task_id FROM reminder_unconfirmed ORDER BY task_id').all().map(row => row.task_id); }
    finally { saved.close(); }
  };
  for (const mode of ['unavailable', 'blank']) {
    credential = mode;
    const before = reads;
    await assert.rejects(executeTracker(context, settings), error =>
      /تعذّر إرسال بعض التذكيرات/u.test(error.message) &&
      error.errors.length === 2 && error.errors.every(cause => cause.message === 'Telegram credential unavailable'));
    assert.equal(reads, before + 1, 'load the credential at most once per run');
    assert.equal(uploads.length, 2);
    assert.deepEqual(notices, []);
    assert.deepEqual(attemptIds(), [1], 'keep the genuine earlier send only, not a new attempt before Telegram access');
  }
  credential = 'ready';
  await executeTracker(context, settings);
  await executeTracker(context, settings);
  assert.equal(reads, 3, 'an idle check does not need Telegram credentials');
  assert.deepEqual(attemptIds(), []);
  assert.equal(uploads.length, 2);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /التكليف الأول/u);
  assert.match(notices[1], /التكليف الثاني/u);
});
