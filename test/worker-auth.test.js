'use strict';
const oneDriveFolder = { id: 'synthetic-folder', folder: {}, parentReference: { driveId: 'synthetic-drive' } };
function oneDriveMetadata(url) {
  assert.equal(decodeURIComponent(url.pathname), '/v1.0/me/drive/root:/متابعة المدربين');
  return Response.json(oneDriveFolder);
}

const { readFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { after, before, mock, test } = require('node:test');
const ExcelJS = require('exceljs');
const { loadTrainers, markDirty, openDb } = require('../src/db');
const { archiveSnapshot } = require('../src/archive-export');
const { exportStatus } = require('../src/exports');

const workerUrl = pathToFileURL(resolve(__dirname, '../cloudflare/worker.js')).href;
const fixtureModules = new Map([
  ['cloudflare:workers', 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.env = env; } }'],
  ['../config/trainers.example.json', 'data:text/javascript,export default []'],
]);
let worker, Tracker, fixtureFetch;
before(async () => {
  mock.method(globalThis, 'fetch', (...args) => {
    if (!fixtureFetch) assert.fail('Worker tests must not contact external services');
    return fixtureFetch(...args);
  });
  // Load the real routing code, substituting only the Cloudflare base class
  // and the trainer fixture. No Worker host or external service is used.
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const url = context.parentURL === workerUrl ? fixtureModules.get(specifier) : undefined;
      return url ? { url, shortCircuit: true } : next(specifier, context);
    },
    load(url, context, next) {
      return url === workerUrl
        ? { format: 'module', source: readFileSync(new URL(url)), shortCircuit: true }
        : next(url, context);
    },
  });
  try {
    const module = await import(workerUrl);
    worker = module.default;
    Tracker = module.TrainerTrackerDO;
  } finally { hooks.deregister(); }
});
after(() => mock.restoreAll());

const secret = 'synthetic-webhook-fixture';
const ready = { TELEGRAM_WEBHOOK_SECRET: secret, TELEGRAM_BOT_TOKEN: 'fixture', COORDINATOR_TELEGRAM_ID: '1' };
const paths = ['/webhook', '/tick', '/reset-db', '/setup-webhook'];
const request = (path, headers, body) => new Request('https://worker.invalid' + path, { method: 'POST', headers, body });

test('Worker rejects protected requests before loading storage when the runtime secret is not configured', async () => {
  for (const value of [undefined, '', ' ', 'wrong format', 'valid-looking\n', 'a'.repeat(257)]) {
    const env = {
      ...ready, TELEGRAM_WEBHOOK_SECRET: value,
      get TRACKER() { assert.fail('storage should not be used'); },
    };
    for (const path of paths) {
      const response = await worker.fetch(request(path), env);
      assert.equal(response.status, 503);
    }
    const health = await worker.fetch(new Request('https://worker.invalid/health'), env);
    assert.equal((await health.json()).configured, false);
  }
  const notFound = await worker.fetch(request('/unknown'), {});
  assert.equal(notFound.status, 404);
});

test('authenticated webhook setup never follows redirects or exposes unverified provider bodies', async t => {
  t.after(() => { fixtureFetch = undefined; });
  const env = { ...ready, get TRACKER() { assert.fail('webhook setup should not access storage'); } };
  const requests = [];
  let reply;
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.equal(url.pathname, '/botfixture/setWebhook');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.method, 'POST');
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(options.body), {
      url: 'https://worker.invalid/webhook',
      allowed_updates: ['message', 'callback_query'], secret_token: secret,
    });
    requests.push(url.pathname);
    return reply();
  };
  const setup = () => worker.fetch(request('/setup-webhook', { Authorization: 'Bearer ' + secret }), env);
  const sensitive = { ok: true, result: true, description: 'synthetic private provider body ' + secret };
  for (const status of [202, 206, 302, 307, 308, 401, 429, 503]) {
    reply = () => Response.json(sensitive, { status, headers: { location: 'https://synthetic-private-redirect.invalid/unused' } });
    const response = await setup();
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { ok: false, error: 'Telegram webhook setup could not be confirmed', providerStatus: status });
  }
  for (const body of [{ ok: false, result: true }, { ok: true, result: false }, { ok: true },
    { ok: true, result: 'true' }, { ok: 'true', result: true }]) {
    reply = () => Response.json({ ...body, description: secret });
    const response = await setup();
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { ok: false, error: 'Telegram webhook setup could not be confirmed', providerStatus: 200 });
  }
  reply = () => new Response('synthetic-private malformed body');
  assert.equal((await setup()).status, 502);
  reply = () => { throw new Error('synthetic private transport error ' + secret); };
  const disconnected = await setup();
  assert.equal(disconnected.status, 502);
  assert.deepEqual(await disconnected.json(), { ok: false, error: 'Telegram webhook setup could not be confirmed' });
  reply = () => Response.json(sensitive);
  const success = await setup();
  assert.equal(success.status, 200);
  assert.deepEqual(await success.json(), { ok: true, result: true });
  const before = requests.length;
  const missing = await worker.fetch(request('/setup-webhook', { Authorization: 'Bearer ' + secret }), { ...ready, TELEGRAM_BOT_TOKEN: '', get TRACKER() { assert.fail('webhook setup should not access storage'); } });
  assert.equal(missing.status, 400);
  assert.equal(requests.length, before);
});

test('Worker enforces the authentication for each route even with storage configured', async () => {
  const env = { ...ready, get TRACKER() { assert.fail('storage should not be used'); } };
  const health = await worker.fetch(new Request('https://worker.invalid/health'), env);
  assert.equal((await health.json()).configured, true);
  for (const path of paths) {
    const denied = await worker.fetch(request(path), env);
    assert.equal(denied.status, 401);
  }
  const wrong = await worker.fetch(request('/webhook', { 'X-Telegram-Bot-Api-Secret-Token': 'different-fixture' }), env);
  assert.equal(wrong.status, 401);
});

test('Worker readiness validates the same coordinator configuration processing needs', async () => {
  const cases = [
    [{}, true],
    [{ COORDINATOR_CHAT_ID: ' 1 ' }, true],
    [{ TELEGRAM_BOT_TOKEN: '  ' }, false],
    [{ COORDINATOR_TELEGRAM_ID: '0' }, false],
    [{ COORDINATOR_TELEGRAM_ID: '01' }, false],
    [{ COORDINATOR_TELEGRAM_ID: '9007199254740992' }, false],
    [{ COORDINATOR_CHAT_ID: '2' }, false],
  ];
  for (const [change, configured] of cases) {
    const env = { ...ready, ...change, get TRACKER() { assert.fail('health does not need storage'); } };
    for (const path of ['/', '/health']) {
      const response = await worker.fetch(new Request('https://worker.invalid' + path), env);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, service: 'trainer-tracking', configured });
    }
  }
});

test('configured authenticated requests and internal scheduled checks still reach the stub', async () => {
  const calls = [];
  const env = {
    ...ready,
    TRACKER: {
      idFromName: name => name,
      get: () => ({
        fetch: async (url, options) => {
          calls.push({ path: new URL(url).pathname, body: JSON.parse(options.body) });
          return Response.json({ ok: true });
        },
      }),
    },
  };
  const update = { update_id: 42 };
  const received = await worker.fetch(request('/webhook', { 'X-Telegram-Bot-Api-Secret-Token': secret }, JSON.stringify(update)), env);
  assert.equal(received.status, 200);
  assert.deepEqual(calls[0], { path: '/update', body: update });
  const checked = await worker.fetch(request('/tick', { Authorization: `Bearer ${secret}` }), env);
  assert.equal(checked.status, 200);
  assert.equal(calls[1].path, '/tick');
  let scheduled;
  await worker.scheduled({ scheduledTime: 12345 }, { TRACKER: env.TRACKER }, { waitUntil(p) { scheduled = p; } });
  await scheduled;
  assert.deepEqual(calls[2], { path: '/tick', body: { scheduledTime: 12345 } });
});

test('the Worker OneDrive status consumes archive rows through its SQLite cursor', t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,pending_view) VALUES
    (2,'fixture:2','2026-12-13T10:00:00Z','نص تجريبي','fixture private view'),
    (1,'fixture:1','2026-12-13T12:00:00+03:00','نص سابق',NULL);
    INSERT INTO settings(key,value) VALUES ('export_pending','2'),('export_archive_uploaded','1');`);
  const receipt = `1:${archiveSnapshot(db).hash}`;
  const checkpoint = db.prepare("SELECT value FROM settings WHERE key='export_archive_snapshot'");
  db.prepare("INSERT INTO settings(key,value) VALUES('export_archive_snapshot',?)").run(receipt);
  let streamed = 0;
  const tracker = new Tracker({ storage: { sql: { exec(query, ...args) {
    const statement = db.prepare(query);
    if (!query.includes('FROM messages m LEFT JOIN trainers t')) return { toArray: () => statement.all(...args) };
    return {
      toArray() { assert.fail('The Durable Object must iterate the archive cursor'); },
      *[Symbol.iterator]() {
        for (const row of statement.iterate(...args)) {
          assert.ok(!Object.hasOwn(row, 'pending_view'));
          streamed++;
          yield row;
        }
      },
    };
  } } } }, ready);
  const asOf = Date.parse('2026-12-13T12:00:00Z');
  const status = exportStatus(tracker.db, asOf);
  assert.equal(status.archiveUploaded, true);
  assert.equal(status.archiveMatchesEarlier, true);
  assert.equal(streamed, 2);
  db.exec("UPDATE messages SET original_text='fixture changed archive content' WHERE id=2");
  assert.equal(exportStatus(tracker.db, asOf).archiveUploaded, false);
  assert.equal(streamed, 4);
  assert.equal(checkpoint.get().value, receipt, 'read-only status never advances the receipt');
});

test('a Telegram Excel download does not cancel the queued OneDrive upload', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-13T12:00:00Z'));
  const trainers = [{ id: 'a', name: 'مدرّب تجريبي' }];
  const env = {
    ...ready, TRAINERS_JSON: JSON.stringify(trainers),
    MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture',
  };
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  loadTrainers(db, trainers);
  db.exec("INSERT INTO tasks(id,trainer_id,title) VALUES (1,'a','تقرير تجريبي')");
  markDirty(db);
  const setting = db.prepare('SELECT value FROM settings WHERE key=?');
  const queued = setting.get('export_pending').value;
  db.prepare("INSERT INTO settings(key,value) VALUES('export_archive_uploaded',?)").run(queued);
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('export_onedrive_destination',
    JSON.stringify({ driveId: 'synthetic-drive', folderId: 'synthetic-folder' }));
  db.prepare("INSERT INTO settings(key,value) VALUES('export_archive_snapshot',?)").run(`${queued}:${archiveSnapshot(db).hash}`);
  const tracker = new Tracker({ storage: {} }, env);
  tracker.initialized = true;
  tracker.db = db; // Exercise Worker orchestration with a real local SQLite database.
  const downloads = [], uploads = [], usage = [];
  let tokenRequests = 0;
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'graph.microsoft.com' && options.method === 'GET') return oneDriveMetadata(url);
    if (url.hostname === 'api.telegram.org' && url.pathname.endsWith('/sendMessage')) {
      const body = JSON.parse(options.body);
      usage.push(body);
      return Response.json({ ok: true, result: { message_id: 99, chat: { id: 1 } } });
    }
    if (url.hostname === 'api.telegram.org' && url.pathname.endsWith('/sendDocument')) {
      const document = options.body.get('document');
      assert.equal(options.body.get('chat_id'), '1');
      assert.equal(Buffer.from(await document.arrayBuffer()).readUInt32LE(0), 0x04034b50);
      downloads.push(document.name);
      return documentReceipt(document, 100 + downloads.length);
    }
    if (url.hostname === 'login.microsoftonline.com') {
      tokenRequests++;
      return Response.json({ access_token: 'fixture' });
    }
    if (url.hostname === 'graph.microsoft.com' && options.method === 'PUT') {
      uploads.push(decodeURIComponent(url.pathname).split('/').at(-2).replace(/:$/u, ''));
      return Response.json({ id: 'fixture' });
    }
    assert.fail('unexpected synthetic provider request');
  };
  const internal = (path, data) => new Request('https://tracker.invalid' + path, {
    method: 'POST', body: JSON.stringify(data),
  });
  const downloadRequest = { message: {
    message_id: 42, text: '/export', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } };
  const invalid = { message: { ...downloadRequest.message, message_id: 41, text: '/export ٢٠٢٦-١٢' } };
  const copied = { message: { ...downloadRequest.message, message_id: 43, text: '/export\u0085٢٠٢٦-١٢' } };
  await tracker.fetch(internal('/update', invalid));
  await tracker.fetch(internal('/update', invalid));
  await tracker.fetch(internal('/update', copied));
  await tracker.fetch(internal('/update', copied));
  assert.equal(tokenRequests, 0);
  assert.deepEqual(downloads, []);
  assert.deepEqual(uploads, []);
  assert.deepEqual(usage.map(reply => reply.reply_parameters?.message_id), [41, 43]);
  assert.equal(usage[0].text, usage[1].text);
  assert.match(usage[0].text, /\/export دون إضافات/u);
  assert.doesNotMatch(usage[0].text, /٢٠٢٦/u);
  assert.equal(setting.get('export_pending')?.value, queued);
  const response = await tracker.fetch(internal('/update', downloadRequest));
  assert.deepEqual(await response.json(), { ok: true, exported: true });
  await tracker.fetch(internal('/update', downloadRequest));
  assert.deepEqual(downloads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  assert.equal(tokenRequests, 0);
  assert.deepEqual(uploads, []);
  assert.equal(setting.get('export_pending')?.value, queued);
  assert.equal(setting.get('export_archive_uploaded')?.value, queued);
  const tick = await tracker.fetch(internal('/tick', { scheduledTime: Date.parse('2026-12-13T12:00:00Z') }));
  assert.deepEqual(await tick.json(), { ok: true });
  assert.equal(tokenRequests, 1);
  assert.deepEqual(uploads, ['متابعة التكليفات.xlsx']);
  assert.equal(setting.get('export_pending'), undefined);
});

for (const status of [429, 503]) test(`Worker respects a Microsoft token refresh retry delay (HTTP ${status})`, async t => {
  let wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const env = { ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' };
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  markDirty(db);
  const saved = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const generation = saved('export_pending');
  const makeTracker = () => {
    const tracker = new Tracker({ storage: {} }, env);
    tracker.initialized = true;
    tracker.db = db;
    return tracker;
  };
  let tracker = makeTracker();
  const uploads = [];
  let tokens = 0;
  const until = wall + 120_000;
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'graph.microsoft.com' && options.method === 'GET') return oneDriveMetadata(url);
    if (url.hostname === 'login.microsoftonline.com') {
      tokens++;
      if (tokens === 1) return new Response('synthetic private response', {
        status, headers: { 'Retry-After': status === 429 ? '120' : new Date(until).toUTCString() },
      });
      return Response.json({ access_token: 'synthetic' });
    }
    if (url.hostname === 'graph.microsoft.com' && options.method === 'PUT') {
      uploads.push(decodeURIComponent(url.pathname).split('/').at(-2).replace(/:$/u, ''));
      return Response.json({ id: 'fixture' });
    }
    assert.fail('unexpected synthetic provider request');
  };
  const tick = () => tracker.fetch(new Request('https://tracker.invalid/tick', {
    method: 'POST', body: JSON.stringify({ scheduledTime: wall }),
  }));
  await assert.rejects(tick(), error => {
    assert.match(error.message, new RegExp('Microsoft OAuth token refresh failed: HTTP ' + status));
    assert.doesNotMatch(error.message, /synthetic private response/u);
    return true;
  });
  assert.equal(saved('export_pending'), generation);
  assert.deepEqual(JSON.parse(saved('export_throttle') ?? 'null'), { until, attempts: 1 });
  assert.equal(exportStatus(db, wall).issue?.status, status);
  assert.equal(exportStatus(db, wall).retryAt, until);
  assert.deepEqual(uploads, []);

  tracker = makeTracker();
  wall += 119_999;
  await tick();
  assert.equal(tokens, 1);
  assert.deepEqual(uploads, []);
  assert.equal(saved('export_pending'), generation);
  wall++;
  await tick();
  await tick();
  assert.equal(tokens, 2);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  assert.equal(saved('export_pending'), undefined);
  assert.equal(saved('export_throttle'), undefined);
});

test('Worker sync distinguishes a rejected Microsoft connection from a refused folder upload', async t => {
  const wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const env = { ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' };
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  markDirty(db);
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const generation = get('export_pending');
  const makeTracker = () => {
    const tracker = new Tracker({ storage: {} }, env);
    tracker.initialized = true;
    tracker.db = db;
    return tracker;
  };
  let tracker = makeTracker();
  let credentialRejected = true, authCalls = 0, writeCalls = 0;
  const notices = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'graph.microsoft.com' && options.method === 'GET') return oneDriveMetadata(url);
    if (url.hostname === 'login.microsoftonline.com') {
      authCalls++;
      return credentialRejected ? new Response('synthetic private credential response', { status: 401 })
        : Response.json({ access_token: 'synthetic' });
    }
    if (url.hostname === 'graph.microsoft.com') {
      writeCalls++;
      return new Response('synthetic private provider response', { status: 403 });
    }
    assert.equal(url.hostname, 'api.telegram.org');
    assert.match(url.pathname, /\/sendMessage$/u);
    const body = JSON.parse(options.body);
    notices.push(body.text);
    return Response.json({ ok: true, result: { message_id: 400 + notices.length, chat: { id: 1 } } });
  };
  const post = (path, body) => tracker.fetch(new Request('https://tracker.invalid' + path, {
    method: 'POST', body: JSON.stringify(body),
  }));
  const tick = () => post('/tick', { scheduledTime: wall });
  const sync = message_id => post('/update', { message: {
    message_id, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  await assert.rejects(tick(), error => /Microsoft OAuth.+HTTP 401/u.test(error.message) && !/synthetic private/u.test(error.message));
  const issue = get('export_last_issue');
  assert.deepEqual(JSON.parse(issue), { generation, file: 'archive', status: 401, unconfirmed: false, stage: 'auth' });
  assert.equal(get('export_pending'), generation);
  assert.equal(writeCalls, 0);

  tracker = makeTracker();
  await sync(501);
  assert.match(notices.at(-1), /تعذّر تجديد اتصال Microsoft.+راجع ربط حساب Microsoft.+HTTP 401/u);
  assert.match(notices.at(-1), /\/export/u);
  assert.doesNotMatch(notices.at(-1), /صلاحية حساب Microsoft للكتابة|synthetic private|refresh_token/u);
  assert.deepEqual([authCalls, writeCalls, get('export_last_issue')], [1, 0, issue]);

  credentialRejected = false;
  await assert.rejects(tick(), /OneDrive upload: HTTP 403/u);
  assert.deepEqual(JSON.parse(get('export_last_issue')), { generation, file: 'archive', status: 403, unconfirmed: false });
  await sync(502);
  assert.match(notices.at(-1), /راجع صلاحية حساب Microsoft للكتابة.+HTTP 403/u);
  assert.match(notices.at(-1), /\/export/u);
  assert.doesNotMatch(notices.at(-1), /تعذّر تجديد اتصال Microsoft|synthetic private/u);
  assert.deepEqual([authCalls, writeCalls], [2, 1]);
  assert.equal(get('export_pending'), generation);
});

test('a disconnected Microsoft renewal keeps the archive receipt but an interrupted file write does not', async t => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const env = { ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' };
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  const settings = db.prepare('SELECT value FROM settings WHERE key=?');
  const save = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
  const read = key => settings.get(key)?.value;
  const previous = '1:' + archiveSnapshot(db).hash;
  save.run('export_pending', '1');
  save.run('export_archive_uploaded', '1');
  save.run('export_archive_snapshot', previous);
  save.run('export_onedrive_destination', JSON.stringify({ driveId: 'synthetic-drive', folderId: 'synthetic-folder' }));
  db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,type,review)
    VALUES(1,'fixture:note','Synthetic archive edit','2026-12-13T10:00:00Z','note','recorded')`);
  markDirty(db);
  const generation = read('export_pending');
  const makeTracker = () => {
    const tracker = new Tracker({ storage: {} }, env);
    tracker.initialized = true;
    tracker.db = db;
    return tracker;
  };
  let tracker = makeTracker(), phase = 'token', tokens = 0;
  const writes = [], notices = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'graph.microsoft.com' && options.method === 'GET') {
      if (phase === 'lookup') throw new TypeError('synthetic private folder lookup detail');
      return oneDriveMetadata(url);
    }
    if (url.hostname === 'login.microsoftonline.com') {
      tokens++;
      if (phase === 'token') throw new DOMException('synthetic private renewal detail', 'TimeoutError');
      return Response.json({ access_token: 'fixture' });
    }
    if (url.hostname === 'graph.microsoft.com') {
      writes.push(decodeURIComponent(url.pathname).split('/').at(-2).replace(/:$/u, ''));
      if (phase === 'write') throw new TypeError('synthetic interrupted file write');
      return Response.json({ id: 'fixture' });
    }
    assert.equal(url.hostname, 'api.telegram.org');
    assert.match(url.pathname, /\/sendMessage$/u);
    notices.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 510 + notices.length, chat: { id: 1 } } });
  };
  const request = (path, body) => tracker.fetch(new Request('https://tracker.invalid' + path, {
    method: 'POST', body: JSON.stringify(body),
  }));
  const tick = () => request('/tick', { scheduledTime: now });
  await assert.rejects(tick(), error =>
    /Microsoft OAuth token refresh failed: request failed/u.test(error.message) &&
    !/synthetic private renewal detail/u.test(error.message));
  assert.deepEqual(writes, []);
  assert.equal(tokens, 1);
  assert.equal(read('export_pending'), generation);
  assert.equal(read('export_archive_uploaded'), '1');
  assert.equal(read('export_archive_snapshot'), previous);
  assert.deepEqual(JSON.parse(read('export_last_issue')), {
    generation, file: 'archive', status: null, unconfirmed: false, stage: 'auth',
  });

  tracker = makeTracker();
  await request('/update', { message: { message_id: 514, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' } } });
  assert.match(notices[0], /تعذّر تجديد اتصال Microsoft قبل بدء رفع الملف/u);
  assert.doesNotMatch(notices[0], /synthetic private renewal detail|fixture:note|Synthetic archive edit/u);
  assert.equal(tokens, 1);
  assert.deepEqual(writes, []);

  phase = 'lookup';
  await assert.rejects(tick(), error =>
    /OneDrive folder lookup: request failed/u.test(error.message) &&
    !/synthetic private folder lookup detail/u.test(error.stack));
  assert.deepEqual(writes, []);
  assert.equal(read('export_archive_snapshot'), previous);
  assert.equal(read('export_archive_uploaded'), '1');
  assert.equal(read('export_onedrive_destination'), JSON.stringify({ driveId: 'synthetic-drive', folderId: 'synthetic-folder' }));
  await request('/update', { message: { message_id: 515, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' } } });
  assert.match(notices.at(-1), /تعذّر التحقّق من وجهة OneDrive/u);
  assert.doesNotMatch(notices.at(-1), /لم يصل تأكيد الرفع|synthetic private folder lookup detail/u);

  phase = 'write';
  await assert.rejects(tick(), error =>
    /OneDrive upload: missing or invalid confirmation/u.test(error.message) &&
    !/synthetic interrupted file write/u.test(error.stack));
  assert.equal(read('export_archive_uploaded'), undefined);
  assert.equal(read('export_archive_snapshot'), undefined);
  assert.equal(read('export_pending'), generation);
  assert.deepEqual(JSON.parse(read('export_last_issue')), { generation, file: 'archive', status: null, unconfirmed: true });
  phase = 'done';
  await tick();
  assert.deepEqual(writes, ['أرشيف الرسائل.xlsx', 'أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  assert.equal(read('export_pending'), undefined);
});

test('Worker resumes only the unconfirmed OneDrive file after the retry delay', async t => {
  let wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  markDirty(db);
  const setting = db.prepare('SELECT value FROM settings WHERE key=?');
  const queued = setting.get('export_pending').value;
  const tracker = new Tracker({ storage: {} }, {
    ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture',
  });
  tracker.initialized = true;
  tracker.db = db;
  const uploads = [];
  let tokenRequests = 0;
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'graph.microsoft.com' && options.method === 'GET') return oneDriveMetadata(url);
    if (url.hostname === 'login.microsoftonline.com') {
      tokenRequests++;
      return Response.json({ access_token: 'fixture' });
    }
    if (url.hostname === 'graph.microsoft.com' && options.method === 'PUT') {
      const name = decodeURIComponent(url.pathname).split('/').at(-2).replace(/:$/u, '');
      uploads.push(name);
      const size = options.body.byteLength;
      if (uploads.length === 2) return Response.json({ id: 'fixture', name, size: size - 1 });
      if (uploads.length === 3) return new Response(null, { status: 503, headers: { 'Retry-After': '90' } });
      return Response.json({ id: 'fixture', name, size });
    }
    assert.fail('unexpected synthetic provider request');
  };
  const tick = () => tracker.fetch(new Request('https://tracker.invalid/tick', {
    method: 'POST', body: JSON.stringify({ scheduledTime: wall }),
  }));
  await assert.rejects(tick(), /OneDrive upload: missing or invalid confirmation/u);
  assert.equal(setting.get('export_pending')?.value, queued);
  assert.equal(setting.get('export_archive_uploaded')?.value, queued);
  await assert.rejects(tick(), /OneDrive upload: HTTP 503/u);
  wall += 89_000;
  await tick();
  assert.equal(tokenRequests, 2, 'a deferred tick does not contact either provider');
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);
  wall += 1_000;
  await tick();
  await tick();
  assert.equal(tokenRequests, 3);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);
  assert.equal(setting.get('export_pending'), undefined);
  assert.equal(setting.get('export_last_success')?.value, new Date(wall).toISOString());
});

function documentReceipt(file, id, chat = 1) {
  return Response.json({ ok: true, result: {
    message_id: id, chat: { id: chat },
    document: { file_id: 'synthetic-file', file_unique_id: 'synthetic-unique',
      file_name: file.name.normalize('NFD'), file_size: file.size },
  } });
}

function workerTracker(t, env = {}) {
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  const tracker = new Tracker({ storage: {} }, { ...ready, ...env });
  tracker.initialized = true;
  tracker.db = db;
  const call = (path, payload) => tracker.fetch(new Request('https://tracker.invalid' + path, {
    method: 'POST', body: JSON.stringify(payload),
  }));
  return { db, call, tracker };
}

for (const { failure, status, error } of [
  { failure: 'an incomplete Telegram receipt', status: null, error: /missing or invalid message ID/u },
  { failure: 'a Telegram server error', status: 503, error: /Telegram sendMessage: HTTP 503/u },
  { failure: 'a Telegram redirect', status: 307, error: /Telegram sendMessage: redirect response without confirmation/u },
  { failure: 'a queued Telegram response with matching message receipt', status: 202, error: /incomplete response without confirmation/u },
  { failure: 'a partial Telegram response with matching message receipt', status: 206, error: /incomplete response without confirmation/u },
]) test(`Worker does not repeat a daily summary page after ${failure}`, async t => {
  const { db, call } = workerTracker(t);
  const date = '2026-12-13';
  let wall = Date.parse(date + 'T15:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const pages = ['synthetic confirmed page', 'synthetic possibly delivered page'];
  db.prepare("INSERT INTO settings(key,value) VALUES('daily_summary',?)").run(JSON.stringify({ date, pages, next: 1 }));
  const attempts = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.match(url.pathname, /\/sendMessage$/u);
    const { text } = JSON.parse(options.body);
    attempts.push(text);
    assert.equal(options.redirect, 'manual');
    if ([202, 206].includes(status) && text === pages[1]) return Response.json({ ok: true, result: { chat: { id: 1 }, message_id: 101 } }, { status });
    if (status === 307 && text === pages[1]) return Response.json({ ok: true, result: { chat: { id: 1 }, message_id: 101 } },
      { status, headers: { location: 'https://synthetic-redirect.invalid/unused' } });
    if (status != null && text === pages[1]) return new Response(null, { status });
    return Response.json({ ok: true, result: text === pages[1] ? { chat: { id: 1 } }
      : { chat: { id: 1 }, message_id: 101 } });
  };
  await assert.rejects(call('/tick', { scheduledTime: wall }), error);
  assert.deepEqual(JSON.parse(db.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value),
    { date, unconfirmed: true, confirmed: 1, total: 2 });
  wall += 60_000;
  await call('/tick', { scheduledTime: wall });
  assert.deepEqual(attempts, [pages[1]]);
  await call('/update', { message: { message_id: 25, chat: { id: 1, type: 'private' }, from: { id: 1 }, text: '/sync' } });
  assert.match(attempts[1], /أُكّد إرسال 1 من 2.+تعذّر تأكيد وصول الصفحة التالية/u);
  assert.doesNotMatch(attempts[1], /synthetic possibly delivered page/u);
});

test('Worker tracks a missing card replacement as a new delivery before requesting it', async t => {
  const { db, call } = workerTracker(t);
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,type,review,card_id,pending_view,revision)
    VALUES(4,'4:4','2026-12-13T10:00:00Z','Synthetic replacement body','note','recorded',101,'{}',1);`);
  const saved = () => ({ ...db.prepare('SELECT card_id,card_creation_unconfirmed,pending_view,revision FROM messages WHERE id=4').get() });
  const attempts = [];
  let statusReport, atReplacement;
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    const method = url.pathname.split('/').at(-1);
    const body = JSON.parse(options.body);
    if (method === 'editMessageText') {
      attempts.push(method);
      assert.equal(body.message_id, 101);
      return Response.json({ ok: false, description: 'Bad Request: message to edit not found' }, { status: 400 });
    }
    assert.equal(method, 'sendMessage');
    if (body.text.startsWith('بطاقات بانتظار الإرسال')) statusReport = body.text;
    else {
      attempts.push(method);
      if (attempts.length === 2) {
        atReplacement = saved();
        return Response.json({ ok: true, result: { chat: { id: 1 } } });
      }
    }
    return Response.json({ ok: true, result: { message_id: 201, chat: { id: 1 } } });
  };
  const command = (text, message_id) => call('/update', { message: {
    text, message_id, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  await assert.rejects(command('/card 4', 24), /missing or invalid message ID/u);
  assert.deepEqual(atReplacement, { card_id: null, card_creation_unconfirmed: 1, pending_view: '{}', revision: 1 });
  await command('/pending بطاقات', 25);
  assert.match(statusReport, /رسالة #4 · لم يتأكّد وصول البطاقة/u);
  assert.doesNotMatch(statusReport, /Synthetic replacement body|تحديث معلّق/u);
  assert.deepEqual(saved(), atReplacement);
  await command('/card 4', 26);
  assert.deepEqual(attempts, ['editMessageText', 'sendMessage', 'sendMessage']);
  assert.deepEqual(saved(), { card_id: 201, card_creation_unconfirmed: 0, pending_view: null, revision: 1 });
});

test('Worker explains an unconfirmed card button without binding or resending the card', async t => {
  const now = Date.parse('2026-12-13T10:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const { db, call } = workerTracker(t);
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,type,review,revision,pending_view,card_creation_unconfirmed)
    VALUES(4,'4:4','2026-12-13T10:00:00Z','Synthetic unseen card','unknown','pending',3,'{}',1);`);
  const snapshot = () => ({ ...db.prepare('SELECT type,review,card_id,revision,pending_view,card_creation_unconfirmed FROM messages WHERE id=4').get() });
  const before = snapshot();
  const requests = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    const method = url.pathname.split('/').at(-1);
    const body = JSON.parse(options.body);
    requests.push({ method, body });
    return Response.json({ ok: true, result: method === 'answerCallbackQuery' ? true : { chat: { id: 1 }, message_id: 201 } });
  };
  const response = await call('/update', { callback_query: { id: 'not-confirmed', data: '4:3:type:note',
    from: { id: 1 }, message: { message_id: 101, chat: { id: 1, type: 'private' } },
  } });
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(requests.map(request => request.method), ['answerCallbackQuery']);
  assert.equal(requests[0].body.callback_query_id, 'not-confirmed');
  assert.match(requests[0].body.text, /ما انحفظ اختيارك.*\/pending بطاقات بلا تأكيد/u);
  assert.doesNotMatch(requests[0].body.text, /Synthetic unseen card/u);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(await (await call('/tick', { scheduledTime: now })).json(), { ok: true });
  assert.deepEqual(requests.map(request => request.method), ['answerCallbackQuery', 'sendMessage']);
  assert.deepEqual(snapshot(), { ...before, card_id: 201, pending_view: null, card_creation_unconfirmed: 0 });
});

test('Worker rejects a first-seen written time sent before the current edit opened', async t => {
  const wall = Date.parse('2026-12-13T10:05:00.750Z');
  t.mock.method(Date, 'now', () => wall);
  const trainers = JSON.stringify([{ id: 'a', name: 'مدرّب تجريبي' }]);
  const { db, call } = workerTracker(t, { TRAINERS_JSON: trainers });
  db.exec(`INSERT INTO trainers(id,name) VALUES('a','مدرّب تجريبي');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تقرير تجريبي','2026-12-15T14:00:00.000Z');
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id,card_id,revision)
    VALUES(1,'1:1','أرسل التقرير','2026-12-13T09:00:00Z','request','recorded','a',1,101,3);`);
  const methods = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    const method = url.pathname.split('/').at(-1);
    methods.push(method);
    if (method === 'answerCallbackQuery') return Response.json({ ok: true, result: true });
    if (method === 'sendMessage') {
      const body = JSON.parse(options.body);
      assert.equal(body.reply_parameters.message_id, 20);
      assert.match(body.text, /ما انحفظ الموعد/u);
      return Response.json({ ok: false, error_code: 503 }, { status: 503 });
    }
    assert.equal(method, 'editMessageText');
    return Response.json({ ok: true, result: { chat: { id: 1 }, message_id: JSON.parse(options.body).message_id } });
  };
  const from = { id: 1 }, chat = { id: 1, type: 'private' };
  const tap = { callback_query: { id: 'open', from, data: '1:3:startDue:0', message: { chat, message_id: 101 } } };
  const reply = (message_id, date) => ({ message: { from, chat, message_id, date, text: '٢٠٢٦-١٢-١٥ ١٧:٣٠',
    reply_to_message: { message_id: 101 },
  } });
  const save = () => ({ ...db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get() });
  await call('/update', tap);
  const opened = save();
  assert.ok(opened.due_draft);
  assert.deepEqual(methods.sort(), ['answerCallbackQuery', 'editMessageText']);
  methods.length = 0;
  db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,revision,pending_view)
    VALUES(22,'1:22','بطاقة تجريبية معلّقة','2026-12-13T09:00:00Z','unknown','pending',1,'{}');`);
  const old = reply(20, Math.floor(wall / 1000) - 60);
  assert.deepEqual(await (await call('/update', old)).json(), { ok: true });
  assert.deepEqual(await (await call('/update', old)).json(), { ok: true });
  assert.deepEqual(save(), opened);
  assert.deepEqual(methods, ['sendMessage']);
  assert.equal(db.prepare('SELECT pending_view FROM messages WHERE id=22').get().pending_view, '{}');
  db.exec('DELETE FROM messages WHERE id=22');
  await call('/update', reply(21, Math.floor(wall / 1000)));
  assert.deepEqual(save(), { due_at: '2026-12-15T15:30:00.000Z', due_draft: null });
  assert.deepEqual(methods, ['sendMessage', 'editMessageText']);
});

test('Worker intake cards reply to the coordinator forward without copying the attachment', async t => {
  const { call, db } = workerTracker(t);
  const requests = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    const method = url.pathname.split('/').at(-1);
    assert.ok(method === 'sendMessage' || method === 'editMessageText', 'no media download or forwarding');
    const payload = JSON.parse(options.body);
    requests.push({ method, payload });
    return Response.json({ ok: true, result: { message_id: payload.message_id ?? 90 + requests.length, chat: { id: 1 } } });
  };
  const chat = { id: 1, type: 'private' }, date = 1767258000;
  const media = { chat, from: { id: 1 }, message_id: 66, date, voice: { file_id: 'synthetic-hidden-voice' },
    forward_origin: { type: 'channel', date, chat: { id: -10001, title: 'قناة تجريبية' }, message_id: 700 } };
  const update = message => call('/update', { message });
  await update(media);
  await update(media);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].payload.reply_parameters, { message_id: 66, allow_sending_without_reply: true });
  assert.equal(requests[0].payload.chat_id, '1');
  assert.doesNotMatch(JSON.stringify(requests[0]), /synthetic-hidden-voice|700/u);
  await update({ chat, from: { id: 1 }, message_id: 67, date, text: '/intake 66' });
  assert.equal(requests.length, 3);
  assert.equal(requests[1].method, 'editMessageText');
  assert.equal(requests[1].payload.message_id, 91);
  assert.equal(requests[1].payload.reply_parameters, undefined);
  assert.equal(requests[2].method, 'sendMessage');
  assert.match(requests[2].payload.text, /^بطاقة الرسالة #66$/u);
  assert.equal(requests[2].payload.reply_parameters.message_id, 91);
  assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 0);
  assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=66').get().original_text, '');
});

test('Worker does not replay a /sync or /help reply without confirmation', async t => {
  const { call } = workerTracker(t);
  const replies = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.match(url.pathname, /\/sendMessage$/u);
    const { reply_parameters: { message_id } } = JSON.parse(options.body);
    replies.push(message_id);
    if (message_id === 71) return new Response(null, { status: 503 });
    if (message_id === 72) return Response.json({ ok: true, result: { chat: { id: 1 } } });
    if (message_id === 75) return Response.json({ ok: false, error_code: 408 }, { status: 400 });
    return Response.json({ ok: true, result: { message_id: 100 + replies.length, chat: { id: 1 } } });
  };
  const run = (text, message_id) => call('/update', { message: {
    text, message_id, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  await assert.rejects(run('/sync', 71), /HTTP 503/u);
  await assert.rejects(run('/help', 72), /missing or invalid message ID/u);
  await assert.rejects(run('/sync', 75), /HTTP 408/u);
  await run('/sync', 71);
  await run('/help', 72);
  await run('/sync', 75);
  assert.deepEqual(replies, [71, 72, 75]);
  await run('/sync', 73);
  await run('/help', 74);
  assert.deepEqual(replies, [71, 72, 75, 73, 74]);
});

test('Worker sync help is private and explains Excel downloads without sending files', async t => {
  const { db, call } = workerTracker(t);
  db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','1')");
  const replies = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.match(url.pathname, /\/sendMessage$/u);
    const body = JSON.parse(options.body);
    replies.push(body);
    return Response.json({ ok: true, result: { message_id: 100 + replies.length, chat: { id: 1 } } });
  };
  const run = (message_id, from = 1, type = 'private') => call('/update', { message: {
    text: '/help مزامنة', message_id, from: { id: from }, chat: { id: 1, type },
  } });
  await run(71, 2);
  await run(71, 1, 'group');
  assert.deepEqual(replies, []);
  await run(71);
  await run(71);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].reply_parameters.message_id, 71);
  assert.match(replies[0].text, /^دليل المزامنة · Cloudflare/u);
  assert.match(replies[0].text, /\/sync يعرض[^\n]+دون بدء مزامنة/u);
  assert.match(replies[0].text, /لا تزامن نسخة Cloudflare مع Google Sheets/u);
  assert.match(replies[0].text, /\/export يطلب إرسال ملفَّي Excel[^\n]+لا يُلغي رفع OneDrive المعلّق/u);
  assert.doesNotMatch(replies[0].text, /\/planpreview|\/planmissing/u);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
});

test('Worker keeps general and review help in single replies with no card actions', async t => {
  const { call } = workerTracker(t);
  const replies = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.match(url.pathname, /\/sendMessage$/u);
    replies.push(JSON.parse(options.body));
    return Response.json({ ok: true, result: { message_id: 101, chat: { id: 1 } } });
  };
  const run = (message_id, text, from = 1, type = 'private') => call('/update', { message: {
    message_id, text, from: { id: from }, chat: { id: 1, type },
  } });
  await run(71, '/help');
  await run(71, '/help');
  assert.equal(replies.length, 1);
  const { text } = replies[0];
  assert.ok(text.length <= 3000);
  for (const command of ['/pending ٧ أيام:', '/pending بطاقات بلا تأكيد:', '/help مزامنة', '/help مواعيد', '/help مراجعة', '/export:']) {
    assert.ok(text.includes(command), 'missing shortcut ' + command);
  }
  assert.doesNotMatch(text, /^\/(?:planpreview|planmissing|planweek|kpicard|kpihold|kpimissing|kpiunplaced|plandates|plantiming)/mu);
  await run(72, '/help مراجعة', 99);
  await run(72, '/help مراجعة', 1, 'group');
  assert.equal(replies.length, 1);
  await run(72, '/help مراجعة');
  await run(72, '/help مراجعة');
  assert.equal(replies.length, 2);
  const guide = replies[1].text;
  assert.equal(replies[1].reply_parameters.message_id, 72);
  assert.match(guide, /^دليل فرز الرسائل ومراجعة الردود/u);
  assert.match(guide, /\/review ٤٢: افتح الردّ المنتظر/u);
  assert.match(guide, /\/reply ٤٢: افتح ردًّا مؤكّدًا/u);
  assert.match(guide, /\/correction ٤٢/u);
  assert.doesNotMatch(guide, /\/export|Google Sheets/u);
});

test('Worker does not continue a relative task report across Jerusalem midnight', async t => {
  const { db, call } = workerTracker(t);
  let wall = Date.parse('2026-12-31T21:59:59.900Z');
  t.mock.method(Date, 'now', () => wall);
  db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد')");
  const insert = db.prepare(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a',?,'2026-12-31T15:00:00Z')`);
  for (const id of [1, 2]) insert.run(id, `تكليف ${id} ` + '📌'.repeat(2200));
  const sent = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.match(url.pathname, /\/sendMessage$/u);
    const { text } = JSON.parse(options.body);
    sent.push(text);
    if (sent.length === 1) wall += 200;
    return Response.json({ ok: true, result: { message_id: 100 + sent.length, chat: { id: 1 } } });
  };
  const report = message_id => call('/update', { message: {
    message_id, text: '/pending اليوم', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  await report(25);
  await report(25);
  assert.equal(sent.length, 2);
  assert.match(sent[0], /تكليف 1 /u);
  assert.ok(/أرسل الأمر من جديد/u.test(sent[1]), 'the second response is a freshness notice, not the old page');
  assert.doesNotMatch(sent.join('\n'), /تكليف 2 /u);
  await report(26);
  assert.match(sent[2], /2027-01-01[\s\S]+لا توجد تكليفات تستحق اليوم/u);
});

test('Excel export is marked complete only after confirmed delivery to the coordinator', async t => {
  const { call } = workerTracker(t);
  const downloads = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.ok(url.pathname.endsWith('/sendDocument'));
    const file = options.body.get('document');
    downloads.push(file.name);
    return documentReceipt(file, 100 + downloads.length, downloads.length === 1 ? 2 : 1);
  };
  const request = message_id => call('/update', { message: {
    message_id, text: '/export', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  await assert.rejects(request(1), /Telegram sendDocument: missing or mismatched chat confirmation/u);
  assert.deepEqual(downloads, ['أرشيف الرسائل.xlsx']);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await (await request(1)).json(), { ok: true, exported: false, unconfirmed: true });
  }
  assert.deepEqual(downloads, ['أرشيف الرسائل.xlsx']);
  await request(2);
  assert.deepEqual(downloads.slice(1), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
});

for (const fault of ['missing document', 'different name', 'different size', 'missing message ID']) {
  test(`/export holds a tracking receipt with ${fault} instead of resending it`, async t => {
    const { db, call } = workerTracker(t);
    const downloads = [], reports = [];
    const state = id => db.prepare('SELECT value FROM settings WHERE key=?').get('telegram_export:1:' + id)?.value;
    fixtureFetch = async (address, options) => {
      const url = new URL(address);
      assert.equal(url.hostname, 'api.telegram.org');
      if (url.pathname.endsWith('/sendMessage')) {
        reports.push(JSON.parse(options.body).text);
        return Response.json({ ok: true, result: { message_id: 200 + reports.length, chat: { id: 1 } } });
      }
      assert.ok(url.pathname.endsWith('/sendDocument'));
      const file = options.body.get('document');
      const count = downloads.push(file.name);
      if (count !== 2) return documentReceipt(file, 100 + count);
      const message = { message_id: 102, chat: { id: 1 },
        document: { file_id: 'synthetic-file', file_name: file.name, file_size: file.size } };
      if (fault === 'missing document') delete message.document;
      if (fault === 'different name') message.document.file_name = 'unrelated.xlsx';
      if (fault === 'different size') message.document.file_size--;
      if (fault === 'missing message ID') delete message.message_id;
      return Response.json({ ok: true, result: message });
    };
    const request = (message_id, text = '/export') => call('/update', { message: {
      message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
    } });
    await assert.rejects(request(14), fault === 'missing message ID'
      ? /Telegram sendDocument: missing or invalid message ID/u : /Telegram sendDocument: missing or mismatched document confirmation/u);
    assert.equal(state(14), 'tracking-unconfirmed');
    assert.deepEqual(await (await request(14)).json(), { ok: true, exported: false, unconfirmed: true });
    await request(15, '/sync');
    assert.match(reports.at(-1), /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
    assert.doesNotMatch(reports.at(-1), /unrelated\.xlsx|synthetic-file/u);
    assert.deepEqual(downloads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
    assert.deepEqual(await (await request(16)).json(), { ok: true, exported: true });
    assert.equal(state(14), 'tracking-unconfirmed');
    assert.equal(state(16), '1');
    assert.deepEqual(downloads.slice(2), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  });
}

for (const fileIndex of [1, 2]) {
  for (const failure of ['http', 'local', 'receipt']) test(`/export does not replay workbook ${fileIndex} after a ${failure} timeout`, async t => {
    const { db, call } = workerTracker(t);
    const downloads = [], reports = [];
    fixtureFetch = async (address, options) => {
      const url = new URL(address);
      assert.equal(url.hostname, 'api.telegram.org');
      if (url.pathname.endsWith('/sendDocument')) {
        const file = options.body.get('document');
        downloads.push(file.name);
        if (downloads.length === fileIndex) {
          assert.ok(options.signal instanceof AbortSignal);
          if (failure === 'http') return Response.json({ ok: false, error_code: 408 }, { status: 408 });
          const timedOut = new DOMException('synthetic deadline', 'TimeoutError');
          if (failure === 'local') throw timedOut;
          return { ok: true, status: 200, async json() { throw timedOut; } };
        }
        return documentReceipt(file, 100 + downloads.length);
      }
      assert.ok(url.pathname.endsWith('/sendMessage'));
      reports.push(JSON.parse(options.body).text);
      return Response.json({ ok: true, result: { message_id: 200 + reports.length, chat: { id: 1 } } });
    };
    const command = (id, text = '/export') => call('/update', { message: {
      message_id: id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
    } });
    await assert.rejects(command(14), failure === 'http' ? /Telegram sendDocument: HTTP 408/u : /Telegram sendDocument: timed out/u);
    const replay = await command(14);
    assert.equal(downloads.length, fileIndex);
    assert.deepEqual(await replay.json(), { ok: true, exported: false, unconfirmed: true });
    await command(15, '/sync');
    assert.match(reports.at(-1), fileIndex === 1 ? /تعذّر تأكيد وصول ملف الأرشيف/u : /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
    assert.match(reports.at(-1), /هذا الطلب لن يُعاد تلقائيًا/u);
    if (fileIndex === 1) assert.match(reports.at(-1), /لم تبدأ محاولة إرسال ملف المتابعة/u);
    else assert.doesNotMatch(reports.at(-1), /لم تبدأ محاولة إرسال ملف المتابعة/u);
    assert.match(reports.at(-1), /أرسل \/export كرسالة جديدة/u);
    assert.equal(downloads.length, fileIndex);
    assert.deepEqual(await (await command(16)).json(), { ok: true, exported: true });
    assert.deepEqual(downloads.slice(fileIndex), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='telegram_export:1:16'").get().value, '1');
  });
}

for (const disconnected of [true, false]) {
  test(`/export distinguishes ${disconnected ? 'connection loss' : 'explicit rejection'} from the other`, async t => {
    const { db, call } = workerTracker(t);
    db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','9')");
    const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
    const downloads = [], reports = [];
    fixtureFetch = async (address, options) => {
      const url = new URL(address);
      assert.equal(url.hostname, 'api.telegram.org');
      if (url.pathname.endsWith('/sendDocument')) {
        const file = options.body.get('document');
        downloads.push(file.name);
        if (downloads.length === 2) {
          if (disconnected) throw new TypeError('fixture connection lost after send');
          return Response.json({ ok: false, error_code: 502 }, { status: 502 });
        }
        return documentReceipt(file, 100 + downloads.length);
      }
      assert.ok(url.pathname.endsWith('/sendMessage'));
      reports.push(JSON.parse(options.body).text);
      return Response.json({ ok: true, result: { message_id: 300 + reports.length, chat: { id: 1 } } });
    };
    const command = (id, text = '/export') => call('/update', { message: {
      message_id: id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
    } });
    await assert.rejects(command(41), disconnected ? /delivery unconfirmed/u : /HTTP 502/u);
    assert.deepEqual(downloads, [archive, tracking]);
    await command(42, '/sync');
    if (disconnected) {
      assert.match(reports.at(-1), /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
      assert.doesNotMatch(reports.at(-1), /بعد انتهاء المهلة/u);
      assert.deepEqual(await (await command(41)).json(), { ok: true, exported: false, unconfirmed: true });
      assert.deepEqual(downloads, [archive, tracking]);
      assert.deepEqual(await (await command(43)).json(), { ok: true, exported: true });
      assert.deepEqual(downloads, [archive, tracking, archive, tracking]);
    } else {
      assert.match(reports.at(-1), /تأكّد إرسال الأرشيف فقط/u);
      assert.deepEqual(await (await command(41)).json(), { ok: true, exported: true });
      assert.deepEqual(downloads, [archive, tracking, tracking]);
    }
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '9');
  });
}

test('a fresh private Worker Excel download reflects only confirmed delivery dates', async t => {
  const wall = Date.parse('2027-01-01T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const { db, call } = workerTracker(t, {
    TRAINERS_JSON: JSON.stringify([{ id: 'a', name: 'أحمد', telegram_id: '22' }]),
  });
  const files = [], cards = [], edits = new Map();
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org', 'manual Excel must not touch Microsoft');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      assert.equal(String(options.body.get('chat_id')), '1');
      files.push({ name: file.name, bytes: Buffer.from(await file.arrayBuffer()) });
      return documentReceipt(file, 300 + files.length);
    }
    const body = JSON.parse(options.body);
    if (url.pathname.endsWith('/answerCallbackQuery')) {
      assert.equal(body.callback_query_id, 'synthetic-replace-deadline');
      return Response.json({ ok: true, result: true });
    }
    assert.equal(String(body.chat_id), '1');
    if (url.pathname.endsWith('/editMessageText')) {
      edits.set(body.message_id, body);
      return Response.json({ ok: true, result: { message_id: body.message_id, chat: { id: 1 } } });
    }
    assert.ok(url.pathname.endsWith('/sendMessage'));
    cards.push(body.text);
    return Response.json({ ok: true, result: { message_id: 100 + cards.length, chat: { id: 1 } } });
  };
  const update = (message_id, text, extra = {}) => call('/update', { message: {
    message_id, text, date: wall / 1000, from: { id: 1 }, chat: { id: 1, type: 'private' }, ...extra,
  } });
  const forward = (id, text) => update(id, text, {
    forward_origin: { type: 'user', date: wall / 1000, sender_user: { id: 22 } },
  });
  const tracking = 'متابعة التكليفات.xlsx', archive = 'أرشيف الرسائل.xlsx';
  const deadlines = async index => {
    const book = new ExcelJS.Workbook();
    assert.equal(files[index].name, tracking);
    await book.xlsx.load(files[index].bytes);
    const sheet = book.getWorksheet('متابعة التكليفات');
    assert.equal(sheet.getCell('D1').value, 'الموعد (القدس)');
    const entries = new Map();
    sheet.eachRow((row, i) => {
      if (i === 1) return;
      const id = Number(row.getCell(1).value);
      assert.ok(!entries.has(id));
      entries.set(id, row.getCell(4).value);
      assert.equal(row.getCell(5).value, 'بانتظار الرد');
    });
    return entries;
  };
  const pending = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
  await forward(51, 'أرسل تقرير الحضور: موعد التسليم السبت الساعة ١٨:٣٠؛ الاجتماع بكرا الساعة ١٦؛ موعد التسليم السبت الساعة ٦ ونص المسا');
  await forward(52, 'أرسل تقرير التدريب: موعد التسليم السبت الساعة ١٨:٣٠؛ أنا موجود الأحد الساعة ١٧؛ موعد التسليم الاثنين الساعة ١٦');
  assert.match(cards[1], /ورد أكثر من موعد للتسليم/u);
  const before = pending();
  await update(53, '/export');
  await update(53, '/export');
  assert.deepEqual(files.map(file => file.name), [archive, tracking]);
  assert.deepEqual(await deadlines(1), new Map([[51, '2027-01-02 18:30:00'], [52, null]]));
  assert.equal(pending(), before);

  await update(54, '٥ يناير ٢٠٢٧ ١٩:١٥', { reply_to_message: { message_id: 102 } });
  const after = pending();
  await update(55, '/export');
  await update(55, '/export');
  assert.deepEqual(files.map(file => file.name), [archive, tracking, archive, tracking]);
  assert.deepEqual(await deadlines(3), new Map([[51, '2027-01-02 18:30:00'], [52, '2027-01-05 19:15:00']]));
  assert.equal(pending(), after);

  const edit = edits.get(102).reply_markup.inline_keyboard.flat().find(button => button.text === 'تعديل الموعد');
  assert.ok(edit);
  await call('/update', { callback_query: { id: 'synthetic-replace-deadline', data: edit.callback_data,
    from: { id: 1 }, message: { message_id: 102, chat: { id: 1, type: 'private' } } } });
  const savedDate = () => ({ ...db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=52').get() });
  const draft = savedDate();
  assert.ok(draft.due_draft);
  assert.equal(draft.due_at, '2027-01-05T17:15:00.000Z');
  assert.match(edits.get(102).text, /^الموعد: 2027-01-05 19:15$/mu);
  const beforeManual = pending();
  await update(56, '/export');
  await update(56, '/export');
  assert.deepEqual(files.slice(4).map(file => file.name), [archive, tracking]);
  assert.deepEqual(await deadlines(5), new Map([[51, '2027-01-02 18:30:00'], [52, '2027-01-05 19:15:00']]));
  assert.deepEqual(savedDate(), draft);
  assert.equal(pending(), beforeManual);

  await update(57, '٧ يناير ٢٠٢٧ ١٥:٤٥', { reply_to_message: { message_id: 102 } });
  const afterReplacement = pending();
  assert.deepEqual(savedDate(), { due_at: '2027-01-07T13:45:00.000Z', due_draft: null });
  await update(58, '/export');
  await update(58, '/export');
  assert.deepEqual(files.slice(6).map(file => file.name), [archive, tracking]);
  assert.deepEqual(await deadlines(7), new Map([[51, '2027-01-02 18:30:00'], [52, '2027-01-07 15:45:00']]));
  assert.equal(pending(), afterReplacement);
});

for (const archiveChanged of [false, true]) {
  test(`/export retries a failed tracking file (${archiveChanged ? 'archive changed' : 'archive unchanged'})`, async t => {
    const { db, call } = workerTracker(t);
    db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,type,review)
      VALUES (42,'1:7001','رد تجريبي ينتظر المراجعة','2026-12-13T11:00:00Z','reply','pending')`);
    const archive = 'أرشيف الرسائل.xlsx';
    const tracking = 'متابعة التكليفات.xlsx';
    const downloads = [];
    fixtureFetch = async (address, options) => {
      const url = new URL(address);
      assert.equal(url.hostname, 'api.telegram.org');
      assert.ok(url.pathname.endsWith('/sendDocument'));
      const file = options.body.get('document');
      downloads.push(file.name);
      if (file.name === archive) {
        const book = new ExcelJS.Workbook();
        await book.xlsx.load(Buffer.from(await file.arrayBuffer()));
        const sheet = book.getWorksheet('أرشيف الرسائل');
        assert.equal(sheet.getCell('I1').value, 'رقم الرسالة في البوت');
        assert.equal(sheet.getCell('I2').value, 42);
        assert.equal(sheet.getCell('A2').value, '1:7001');
        assert.equal(sheet.getCell('H2').value, null);
      }
      if (downloads.length === 2) return Response.json({ ok: false, error_code: 503 }, { status: 503 });
      return documentReceipt(file, 100 + downloads.length);
    };
    const request = () => call('/update', { message: {
      message_id: 14, text: '/export', from: { id: 1 }, chat: { id: 1, type: 'private' },
    } });
    await assert.rejects(request(), /Telegram sendDocument: HTTP 503/u);
    if (archiveChanged) db.exec(`INSERT INTO messages(message_key,original_text,received_at)
      VALUES ('synthetic:1','تغيير تجريبي','2026-12-13T12:00:00Z')`);
    await request();
    await request();
    assert.deepEqual(downloads, [archive, tracking, ...(archiveChanged ? [archive] : []), tracking]);
  });
}

test('Cloudflare sync distinguishes a partial Telegram Excel delivery from a newer completed one', async t => {
  const { db, call } = workerTracker(t);
  const downloads = [], reports = [];
  const command = (message_id, text) => call('/update', { message: {
    message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      downloads.push(file.name);
      if (downloads.length === 2) return Response.json({ ok: false, error_code: 503 }, { status: 503 });
      return documentReceipt(file, 100 + downloads.length);
    }
    assert.ok(url.pathname.endsWith('/sendMessage'));
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 200 + reports.length, chat: { id: 1 } } });
  };
  db.exec("INSERT INTO settings(key,value) VALUES ('telegram_export:2:999','1'), ('telegram_export:1:987x','1')");
  await command(7, '/sync');
  assert.doesNotMatch(reports.at(-1), /آخر طلب Excel مسجّل/u);
  assert.deepEqual(downloads, []);
  await assert.rejects(command(8, '/export'), /Telegram sendDocument: HTTP 503/u);
  await command(10, '/sync');
  assert.match(reports.at(-1), /آخر طلب Excel مسجّل في Telegram \(#8\): تأكّد إرسال الأرشيف فقط؛ لم يتأكّد إرسال ملف المتابعة/u);
  assert.doesNotMatch(reports.at(-1), /archive:[a-f0-9]+|#999|#987/u);
  assert.equal(downloads.length, 2, 'sync observes delivery without resending a workbook');
  await command(12, '/export');
  await command(13, '/sync');
  assert.match(reports.at(-1), /آخر طلب Excel مسجّل في Telegram \(#12\): تأكّد إرسال الملفّين/u);
  assert.doesNotMatch(reports.at(-1), /#8|لم يتأكّد إرسال ملف المتابعة/u);
  assert.equal(downloads.length, 4);
});

test('Cloudflare sync shows a newer archive rejection without resending or hiding confirmed receipts', async t => {
  const { db, call } = workerTracker(t);
  db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','9')");
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const downloads = [], reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      downloads.push(file.name);
      if (downloads.length === 3) return Response.json({ ok: false, error_code: 403 }, { status: 403 });
      return documentReceipt(file, 100 + downloads.length);
    }
    assert.ok(url.pathname.endsWith('/sendMessage'));
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 200 + reports.length, chat: { id: 1 } } });
  };
  const command = (message_id, text = '/export') => call('/update', { message: {
    message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  await command(8);
  await assert.rejects(command(9), /Telegram sendDocument: HTTP 403/u);
  await command(10, '/sync');
  assert.match(reports.at(-1), /آخر طلب Excel مسجّل في Telegram \(#9\): رفض Telegram إرسال ملف الأرشيف؛ لم تُجرَ محاولة إرسال ملف المتابعة/u);
  assert.doesNotMatch(reports.at(-1), /#8|تأكّد إرسال الملفّين|HTTP 403/u);
  assert.deepEqual(downloads, [archive, tracking, archive]);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='telegram_export:1:8'").get().value, '1');
  assert.deepEqual(await (await command(9)).json(), { ok: true, exported: true });
  await command(11, '/sync');
  assert.match(reports.at(-1), /\(#9\): تأكّد إرسال الملفّين/u);
  assert.deepEqual(downloads, [archive, tracking, archive, archive, tracking]);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '9');
});

for (const archiveChanged of [false, true]) test(`Cloudflare reports a definite tracking rejection and retains archive confirmation (changed: ${archiveChanged})`, async t => {
  const { db, call } = workerTracker(t);
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','9')");
  const reports = [], downloads = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      const count = downloads.push(file.name);
      if (count === 2) return Response.json({ ok: false, error_code: 403 }, { status: 403 });
      if (!archiveChanged && count === 3) return Response.json({ ok: false, error_code: 503 }, { status: 503 });
      return documentReceipt(file, 100 + count);
    }
    assert.ok(url.pathname.endsWith('/sendMessage'));
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 200 + reports.length, chat: { id: 1 } } });
  };
  const command = (message_id, text = '/export') => call('/update', { message: {
    message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  await assert.rejects(command(8), /Telegram sendDocument: HTTP 403/u);
  await command(9, '/sync');
  assert.match(reports.at(-1), /آخر طلب Excel مسجّل في Telegram \(#8\): تأكّد إرسال الأرشيف؛ رفض Telegram إرسال ملف المتابعة/u);
  assert.doesNotMatch(reports.at(-1), /[a-f0-9]{64}|HTTP 403|تأكّد إرسال الملفّين/u);
  assert.deepEqual(downloads, [archive, tracking], '/sync only observes the outcome');
  if (archiveChanged) db.exec(`INSERT INTO messages(message_key,original_text,received_at)
    VALUES ('synthetic:1','تغيير تجريبي','2026-12-13T12:00:00Z')`);
  else {
    await assert.rejects(command(8), /Telegram sendDocument: HTTP 503/u);
    await command(10, '/sync');
    assert.match(reports.at(-1), /تأكّد إرسال الأرشيف فقط؛ لم يتأكّد إرسال ملف المتابعة/u);
    assert.doesNotMatch(reports.at(-1), /رفض Telegram إرسال ملف المتابعة/u);
  }
  assert.deepEqual(await (await command(8)).json(), { ok: true, exported: true });
  await command(11, '/sync');
  assert.match(reports.at(-1), /\(#8\): تأكّد إرسال الملفّين/u);
  assert.doesNotMatch(reports.at(-1), /رفض Telegram إرسال ملف المتابعة/u);
  assert.deepEqual(downloads, [archive, tracking, ...(archiveChanged ? [archive] : [tracking]), tracking]);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '9');
});

for (const bodyDelay of [90, undefined, 'invalid']) test(`Worker defers Excel retries using a valid hint (body: ${bodyDelay})`, async t => {
  let wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const { db, tracker } = workerTracker(t);
  const env = { ...ready, TRACKER: {
    idFromName: name => name,
    get: () => ({ fetch: (url, options) => tracker.fetch(new Request(url, options)) }),
  } };
  const downloads = [], reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    if (url.pathname.endsWith('/sendMessage')) {
      reports.push(JSON.parse(options.body).text);
      return Response.json({ ok: true, result: { message_id: 300 + reports.length, chat: { id: 1 } } });
    }
    assert.ok(url.pathname.endsWith('/sendDocument'));
    const file = options.body.get('document');
    downloads.push(file.name);
    if (downloads.length === 4) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: bodyDelay } },
      { status: 429, headers: { 'Retry-After': bodyDelay === 90 ? '120' : new Date(wall + 90_000).toUTCString() } });
    return documentReceipt(file, 100 + downloads.length);
  };
  const send = (message_id, text = '/export') => worker.fetch(request('/webhook',
    { 'X-Telegram-Bot-Api-Secret-Token': secret }, JSON.stringify({ message: {
      message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
    } })), env);
  const state = messageId => db.prepare('SELECT value FROM settings WHERE key=?')
    .get(`telegram_export:1:${messageId}`)?.value;
  assert.equal((await send(13)).status, 200);
  await assert.rejects(send(14), /Telegram sendDocument: HTTP 429/u);
  const checkpoint = state(14);
  assert.match(checkpoint, /^archive:/u);

  const held = await send(14);
  assert.equal(held.status, 503);
  assert.equal(held.headers.get('Retry-After'), '90');
  assert.deepEqual(await held.json(), { ok: false, exported: false, deferred: true });
  assert.equal(state(14), checkpoint);
  assert.equal((await send(13)).status, 200, 'already delivered exports are still acknowledged');
  await send(12, '/sync');
  assert.match(reports.at(-1), /\(#14\): تأكّد إرسال الأرشيف فقط[^\n]+طلبات Excel مؤجّلة حتى نحو 2026-12-13 14:02/u);
  assert.match(reports.at(-1), /إذا أعاد Telegram تسليم الطلب نفسه[^\n]+ما دام الأرشيف لم يتغيّر/u);
  wall += 89_000;
  const other = await send(15, 'إكسل');
  assert.equal(other.status, 503);
  assert.equal(other.headers.get('Retry-After'), '1');
  assert.equal(state(15), 'archive-deferred');
  await send(16, '/sync');
  assert.match(reports.at(-1), /\(#15\): تأجّل الطلب قبل إرسال الأرشيف[^\n]+حتى نحو 2026-12-13 14:02/u);
  assert.match(reports.at(-1), /طلب Excel السابق \(#14\): تأكّد إرسال الأرشيف فقط؛ لم يتأكّد إرسال ملف المتابعة/u);
  assert.doesNotMatch(reports.at(-1), /تأكّد إرسال الملفّين|[a-f0-9]{64}/u);
  assert.equal(state(14), checkpoint);
  assert.equal(downloads.length, 4, 'no upload occurs during the delay');

  wall += 1000;
  await send(17, '/sync');
  assert.doesNotMatch(reports.at(-1), /حتى نحو 2026-12-13 14:02/u);
  assert.match(reports.at(-1), /\(#15\): تأجّل الطلب قبل إرسال الأرشيف/u);
  assert.deepEqual(await (await send(14)).json(), { ok: true, exported: true });
  assert.equal((await send(14)).status, 200);
  assert.equal(state(14), '1');
  await send(18, '/sync');
  assert.match(reports.at(-1), /\(#15\): تأجّل الطلب قبل إرسال الأرشيف/u);
  assert.doesNotMatch(reports.at(-1), /\(#14\)|تأكّد إرسال الملفّين/u);
  assert.deepEqual(downloads, [
    'أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx',
    'أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx',
  ]);
});

for (const providerStatus of [429, 503]) test(`Telegram HTTP ${providerStatus} with a retry delay defers reminders without blocking OneDrive`, async t => {
  let wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const trainers = [{ id: 'a', name: 'مدرّب تجريبي' }];
  const { db, call } = workerTracker(t, {
    TRAINERS_JSON: JSON.stringify(trainers), MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture',
  });
  loadTrainers(db, trainers);
  db.exec("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','التقرير','2026-12-13T11:00:00Z')");
  markDirty(db);
  const files = [], reminders = [], uploads = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'graph.microsoft.com' && options.method === 'GET') return oneDriveMetadata(url);
    if (url.hostname === 'api.telegram.org') {
      if (url.pathname.endsWith('/sendDocument')) {
        const file = options.body.get('document');
        files.push(file.name);
        if (files.length === 2) return Response.json({
          ok: false, error_code: providerStatus, parameters: { retry_after: 90 }, description: 'synthetic provider details',
        });
        return documentReceipt(file, 100 + files.length);
      }
      assert.ok(url.pathname.endsWith('/sendMessage'));
      reminders.push(JSON.parse(options.body).text);
      return Response.json({ ok: true, result: { message_id: 201, chat: { id: 1 } } });
    }
    if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 'fixture' });
    if (url.hostname === 'graph.microsoft.com') {
      assert.equal(options.method, 'PUT');
      uploads.push(url.pathname);
      return Response.json({ id: 'fixture' });
    }
    assert.fail('unexpected synthetic provider request');
  };
  const download = () => call('/update', { message: {
    message_id: 14, text: '/export', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  const tick = () => call('/tick', { scheduledTime: wall });
  await assert.rejects(download(), new RegExp(`Telegram sendDocument: HTTP ${providerStatus}`, 'u'));
  assert.equal(uploads.length, 0);
  await tick();
  assert.equal(uploads.length, 2);
  assert.deepEqual(reminders, []);
  wall += 89_000;
  await tick();
  assert.deepEqual(reminders, []);
  wall += 1000;
  await tick();
  assert.equal(reminders.length, 1);
  await download();
  assert.deepEqual(files, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);
  assert.equal(uploads.length, 2);
});

test('Worker rejects an out-of-range coordinator ID before updating its local state', async t => {
  const { db, call } = workerTracker(t, { COORDINATOR_TELEGRAM_ID: '9007199254740992' });
  await assert.rejects(call('/tick', { scheduledTime: 1797163200000 }), /same positive private Telegram ID/u);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='scheduled_check_started'").get(), undefined);
});

test('Worker keeps date-filtered pending, help, and Cloudflare-specific sync private', async t => {
  let wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const trainers = [{ id: 'a', name: 'أحمد', alias: 'أحمد' }];
  const { db, call } = workerTracker(t, { TRAINERS_JSON: JSON.stringify(trainers) });
  loadTrainers(db, trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','التكليف المطلوب','2026-12-14T22:00:00Z'),
    (2,'a','تكليف اليوم التالي','2026-12-15T22:00:00Z'),
    (3,'a','تكليف خارج الفترة','2026-12-24T22:00:00Z');`);
  markDirty(db);
  const setting = db.prepare('SELECT value FROM settings WHERE key=?');
  const pending = setting.get('export_pending').value;
  const messages = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.ok(url.pathname.endsWith('/sendMessage'));
    const body = JSON.parse(options.body);
    messages.push(body);
    return Response.json({ ok: true, result: { message_id: 100 + messages.length, chat: { id: 1 } } });
  };
  const command = (message_id, text, from = 1) => call('/update', { message: {
    message_id, text, from: { id: from }, chat: { id: 1, type: 'private' },
  } });
  assert.deepEqual(await (await command(1, '/pending ٢٠٢٦-١٢-١٥ #أحمد', 2)).json(), { ok: true, ignored: true });
  await command(2, '/pending ٢٠٢٦-١٢-١٥ #أحمد');
  await command(2, '/pending ٢٠٢٦-١٢-١٥ #أحمد');
  assert.match(messages[0].text, /التكليف المطلوب[^\n]+#1/u);
  assert.doesNotMatch(messages[0].text, /تكليف اليوم التالي|#2/u);
  await call('/tick', { scheduledTime: wall - 120_000 });
  wall += 360_000;
  await command(3, '/sync 2026-12');
  assert.match(messages[1].text, /آخر فحص مجدول بدأ: 2026-12-13 14:00/u);
  assert.match(messages[1].text, /موعد التفعيل المجدول: 2026-12-13 13:58/u);
  assert.match(messages[1].text, /انتهى الفحص دون أخطاء مسجّلة/u);
  assert.match(messages[1].text, /راجع الجدولة في Cloudflare/u);
  assert.match(messages[1].text, /مزامنة Google Sheets غير متاحة في نسخة Cloudflare/u);
  assert.doesNotMatch(messages[1].text, /إعدادات n8n|لا توجد ملفات Google Sheets مرتبطة/u);
  await command(4, '/help');
  assert.match(messages[2].text, /\/export/u);
  assert.doesNotMatch(messages[2].text, /\/sync ٢٠٢٦-١٢|\/plan(?:week|preview|missing|conflicts)\b/u);
  assert.ok(messages[2].text.length <= 4096);
  await command(5, '/pending ٧ أيام #أحمد');
  assert.match(messages[3].text, /2026-12-13 إلى 2026-12-19/u);
  assert.match(messages[3].text, /تكليف اليوم التالي[^\n]+#2/u);
  assert.doesNotMatch(messages[3].text, /تكليف خارج الفترة|#3/u);
  assert.deepEqual(messages.map(x => x.reply_parameters?.message_id), [2, 3, 4, 5]);
  assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 0);
  assert.equal(setting.get('export_pending').value, pending);
});

test('Worker redirects the private n8n plan-week command without retrying queued work', async t => {
  const { db, call, tracker } = workerTracker(t);
  db.exec(`INSERT INTO messages(id,message_key,type,review,original_text,received_at,pending_view)
    VALUES (11,'fixture:11','note','recorded','synthetic private card','2026-12-13T08:00:00Z','{}');
    INSERT INTO settings(key,value) VALUES ('export_pending','1');`);
  const sends = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.ok(url.pathname.endsWith('/sendMessage'));
    const body = JSON.parse(options.body);
    assert.doesNotMatch(body.text, /synthetic private card/u);
    assert.equal(body.reply_markup, undefined);
    sends.push(body);
    return Response.json({ ok: true, result: { message_id: 101 + sends.length, chat: { id: 1 } } });
  };
  const command = (message_id, extra = {}) => call('/update', { message: {
    message_id, text: '/planweek ٤٢ ٣', from: { id: 1 }, chat: { id: 1, type: 'private' }, ...extra,
  } });
  assert.deepEqual(await (await command(1, { from: { id: 2 } })).json(), { ok: true, ignored: true });
  assert.deepEqual(await (await command(1, { chat: { id: 1, type: 'group' } })).json(), { ok: true, ignored: true });
  assert.equal(sends.length, 0);
  await command(1);
  await command(1);
  tracker.env.TRAINERS_JSON = '{synthetic-invalid';
  await command(2, { text: '/planweek' });
  assert.deepEqual(sends.map(body => body.reply_parameters?.message_id), [1, 2]);
  assert.ok(sends.every(body => /اختيار أسبوع الخطة متاح في n8n فقط/u.test(body.text)));
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  assert.equal(db.prepare('SELECT pending_view FROM messages WHERE id=11').get().pending_view, '{}');
  assert.equal(db.prepare("SELECT count(*) AS n FROM settings WHERE key GLOB 'sheets_plan_week:*'").get().n, 0);

  tracker.env.TRAINERS_JSON = '[]';
  db.exec("DELETE FROM messages WHERE id=11; DELETE FROM settings WHERE key='export_pending';");
  await command(3, { forward_origin: { type: 'hidden_user' } });
  assert.equal(sends.length, 2, 'a forwarded command lookalike does not get the notice');
});

for (const [env, configured, missing = []] of [
  [{}, false],
  [{ MS_CLIENT_ID: '  ', MS_CLIENT_SECRET: '', MS_REFRESH_TOKEN: '\t' }, false],
  [{ MS_CLIENT_ID: 'private-client-fixture' }, false, ['MS_CLIENT_SECRET', 'MS_REFRESH_TOKEN']],
  [{ MS_CLIENT_ID: 'private-client-fixture', MS_CLIENT_SECRET: 'private-secret-fixture', MS_REFRESH_TOKEN: ' ' }, false, ['MS_REFRESH_TOKEN']],
  [{ MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' }, true],
]) {
  test(`Worker /sync distinguishes OneDrive setup from queued work (${Object.keys(env).length}, ${configured}, ${missing.length})`, async t => {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-13T12:00:00Z'));
    const { db, call, tracker } = workerTracker(t, env);
    markDirty(db);
    const pending = db.prepare("SELECT value FROM settings WHERE key='export_pending'");
    db.exec("INSERT INTO settings(key,value) VALUES('export_last_success','2026-12-12T10:00:00Z')");
    const before = pending.get().value;
    let report;
    fixtureFetch = async (address, options) => {
      const url = new URL(address);
      assert.equal(url.hostname, 'api.telegram.org', '/sync must not call OneDrive or Microsoft sign-in');
      assert.ok(url.pathname.endsWith('/sendMessage'));
      report = JSON.parse(options.body).text;
      return Response.json({ ok: true, result: { message_id: 101, chat: { id: 1 } } });
    };
    const sync = message_id => call('/update', { message: { message_id, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' } } });
    await sync(2);
    assert.match(report, /آخر رفع مؤكّد للملفّين: 2026-12-12 12:00/u);
    if (missing.length) {
      const settings = report.match(/إعداد OneDrive غير مكتمل[^\n]*/u)?.[0];
      assert.ok(settings);
      assert.deepEqual(settings.match(/MS_[A-Z_]+/gu), missing);
    } else assert.doesNotMatch(report, /إعداد OneDrive غير مكتمل/u);
    assert.doesNotMatch(report, /private-client-fixture|private-secret-fixture/u);
    if (configured) {
      assert.match(report, /ملفّا الأرشيف والمتابعة بانتظار الرفع/u);
      assert.doesNotMatch(report, /غير مفعّل|يوجد رفع محفوظ محليًا/u);
    } else {
      assert.match(report, /الرفع إلى OneDrive غير مفعّل[^\n]+\/export/u);
      assert.match(report, /يوجد رفع محفوظ محليًا؛ لن يبدأ ما دام OneDrive غير مفعّل/u);
      assert.doesNotMatch(report, /بانتظار الرفع|مؤجّل حتى/u);
      const throttle = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('scheduled_telegram_throttle',?)");
      throttle.run(JSON.stringify({ until: Date.now() + 60_000, attempts: 1 }));
      await sync(3);
      assert.match(report, /الرفع إلى OneDrive غير مفعّل[^\n]+بعد انتهاء مهلة Telegram: \/export/u);
      throttle.run('synthetic unreadable retry delay');
      await sync(4);
      assert.match(report, /الرفع إلى OneDrive غير مفعّل[^\n]+بعد التحقّق من حالة الإرسال في Telegram: \/export/u);
      assert.doesNotMatch(report, /synthetic unreadable/u);
      const driveThrottle = db.prepare("SELECT value FROM settings WHERE key='export_throttle'");
      db.exec("INSERT INTO settings(key,value) VALUES ('export_throttle','synthetic invalid drive retry')");
      await sync(9);
      assert.match(report, /يوجد رفع محفوظ محليًا/u);
      assert.match(report, /تعذّر قراءة مهلة إعادة الرفع؛ سيبقى الرفع متوقّفًا بعد تفعيل OneDrive/u);
      assert.match(report, /آخر رفع مؤكّد للملفّين: 2026-12-12 12:00/u);
      assert.doesNotMatch(report, /synthetic invalid drive retry|الرفع مؤجّل حتى/u);
      assert.equal(driveThrottle.get().value, 'synthetic invalid drive retry');
      assert.equal(pending.get().value, before);
      tracker.env.TRAINERS_JSON = '{synthetic-invalid';
      await sync(5);
      assert.match(report, /الرفع إلى OneDrive غير مفعّل/u);
      assert.match(report, /دليل المدربين في Cloudflare غير صالح/u);
      assert.doesNotMatch(report, /\/export/u);
      assert.match(report, /يوجد رفع محفوظ محليًا/u);
      assert.equal(pending.get().value, before);
      const replaceQueue = db.prepare("UPDATE settings SET value=? WHERE key='export_pending'");
      replaceQueue.run('synthetic invalid queue');
      await sync(6);
      assert.match(report, /الرفع إلى OneDrive غير مفعّل/u);
      assert.match(report, /تعذّر قراءة سجلّ انتظار الرفع؛ تفعيل OneDrive لا يصلح السجلّ/u);
      assert.match(report, /آخر رفع مؤكّد للملفّين: 2026-12-12 12:00/u);
      assert.doesNotMatch(report, /يوجد رفع محفوظ محليًا|لا يشمل الرفع المعلّق|synthetic invalid queue/u);
      assert.equal(pending.get().value, 'synthetic invalid queue');
      assert.doesNotMatch(report, /تعذّر قراءة مهلة إعادة الرفع/u);
      assert.equal(driveThrottle.get().value, 'synthetic invalid drive retry');
      db.exec("DELETE FROM settings WHERE key='export_pending'");
      await sync(7);
      assert.doesNotMatch(report, /يوجد رفع محفوظ محليًا|تعذّر قراءة سجلّ انتظار الرفع/u);
      assert.equal(pending.get(), undefined);
      db.prepare("INSERT INTO settings(key,value) VALUES ('export_pending',?)").run(before);
      db.exec("DELETE FROM settings WHERE key='export_throttle'");
      await sync(8);
      assert.match(report, /يوجد رفع محفوظ محليًا/u);
      assert.doesNotMatch(report, /تعذّر قراءة سجلّ انتظار الرفع|تعذّر قراءة مهلة إعادة الرفع/u);
    }
    const health = await call('/health');
    assert.doesNotMatch(await health.text(), /OneDrive|MS_CLIENT|MS_REFRESH|private-client-fixture/u);
    assert.equal(pending.get().value, before);
  });
}

for (const [kind, directory] of [
  ['an explicitly blank directory', ''],
  ['an invisible-only trainer name', JSON.stringify([{ id: 'private-fixture', name: '\u200f\u200b' }])],
  ['unreadable JSON', '{"synthetic-private-trainer":'],
  ['invalid records', JSON.stringify([{ id: 'private-fixture', name: 'synthetic-private-trainer', telegram_id: 0 }])],
]) test(`Worker diagnoses ${kind} and keeps stored cards available without replacing the directory`, async t => {
  const wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const { db, call, tracker } = workerTracker(t, { TRAINERS_JSON: directory,
    MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' });
  db.exec(`
    INSERT INTO trainers(id,name,alias,telegram_id) VALUES ('saved','اسم محفوظ خاص','مدرب','22');
    INSERT INTO tasks(id,trainer_id,title) VALUES (11,'saved','تكليف محفوظ');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id)
      VALUES (11,'fixture:11','رسالة محفوظة','2026-12-13T10:00:00Z','saved','request','recorded',11,101);
  `);
  markDirty(db);
  const sent = [], edits = [], answers = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org', 'a bad directory must not trigger a provider upload');
    const body = JSON.parse(options.body);
    if (url.pathname.endsWith('/answerCallbackQuery')) {
      answers.push(body);
      return Response.json({ ok: true, result: true });
    }
    assert.equal(body.chat_id, '1');
    if (url.pathname.endsWith('/editMessageText')) {
      edits.push(body);
      return Response.json({ ok: true, result: { message_id: body.message_id, chat: { id: 1 } } });
    }
    assert.ok(url.pathname.endsWith('/sendMessage'));
    sent.push(body);
    return Response.json({ ok: true, result: { message_id: 102, chat: { id: 1 } } });
  };
  const command = (message_id, text, actor = 1) => call('/update', { message: {
    message_id, text, from: { id: actor }, chat: { id: 1, type: 'private' },
  } });
  assert.deepEqual(await (await command(1, '/sync', 2)).json(), { ok: true, ignored: true });
  await assert.rejects(call('/tick', { scheduledTime: wall }), /TRAINERS_JSON/u);
  await assert.rejects(command(2, '/export'), /TRAINERS_JSON/u);
  assert.deepEqual(sent, []);
  await command(3, '/sync');
  await command(3, '/sync');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].reply_parameters.message_id, 3);
  assert.match(sent[0].text, /دليل المدربين في Cloudflare غير صالح[^\n]+TRAINERS_JSON/u);
  if (kind === 'an invisible-only trainer name') {
    assert.match(sent[0].text, /أحد أسماء المدرّبين لا يحتوي على حرف أو رمز ظاهر\. صحّح حقل name/u);
  } else assert.doesNotMatch(sent[0].text, /حرف أو رمز ظاهر/u);
  assert.match(sent[0].text, /انتهى الفحص مع مشكلة/u);
  assert.match(sent[0].text, /مزامنة Google Sheets غير متاحة في نسخة Cloudflare/u);
  assert.doesNotMatch(sent[0].text, /synthetic-private-trainer|private-fixture|اسم محفوظ خاص/u);
  await command(4, '/pending #مدرب', 2);
  await command(5, '/task ١١', 2);
  assert.equal(sent.length, 1);
  assert.deepEqual(edits, []);
  await command(6, '/help');
  assert.match(sent.at(-1).text, /أوامر المنسّق/u);
  await command(7, '/pending #مدرب');
  assert.match(sent.at(-1).text, /تكليف محفوظ[^\n]+#11/u);
  await command(8, '/task ١١');
  await command(8, '/task ١١');
  assert.deepEqual(edits.map(edit => edit.message_id), [101]);
  assert.match(edits[0].text, /رسالة محفوظة/u);
  assert.match(sent.at(-1).text, /بطاقة التكليف #11/u);
  assert.equal(sent.at(-1).reply_parameters.message_id, 101);
  const blockedUpdate = call('/update', { message: { message_id: 9, text: 'يرجى إرسال تقرير جديد', date: wall / 1000,
    forward_origin: { type: 'user', date: wall / 1000, sender_user: { id: 22 } },
    from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  await assert.rejects(blockedUpdate, /TRAINERS_JSON/u);
  assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 1);
  assert.deepEqual(db.prepare('SELECT id,active,telegram_id FROM trainers').all().map(row => ({ ...row })),
    [{ id: 'saved', active: 1, telegram_id: '22' }]);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  const task = () => ({ ...db.prepare('SELECT due_draft,due_at,status FROM tasks WHERE id=11').get() });
  const card = () => ({ ...db.prepare('SELECT card_id,revision,pending_view FROM messages WHERE id=11').get() });
  const original = { task: task(), card: card() };
  const tap = (actor = 1) => call('/update', { callback_query: { id: 'held', data: `11:${original.card.revision}:startDue:0`,
    from: { id: actor }, message: { message_id: 101, chat: { id: 1, type: 'private' } },
  } });
  assert.deepEqual(await (await tap(2)).json(), { ok: true, ignored: true });
  assert.deepEqual(answers, []);
  const sentCount = sent.length;
  assert.deepEqual(await (await tap()).json(), { ok: true });
  const deadlineDraft = JSON.stringify({ page: '2026-12-15', day: '2026-12-15', hour: null, minute: 0, period: null });
  db.prepare('UPDATE tasks SET due_draft=? WHERE id=11').run(deadlineDraft);
  const reply = () => call('/update', { message: { message_id: 10, text: '١٧:٣٠', reply_to_message: { message_id: 101 },
    from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  assert.deepEqual(await (await reply()).json(), { ok: true });
  assert.equal(sent.length, sentCount + 1);
  assert.equal(sent.at(-1).reply_parameters.message_id, 10);
  assert.match(sent.at(-1).text, /ما انحفظ الموعد.*دليل المدرّبين.*\/sync/u);
  assert.doesNotMatch(sent.at(-1).text, /synthetic-private-trainer|١٧:٣٠/u);
  tracker.env.TRAINERS_JSON = JSON.stringify([{ id: 'saved', name: 'اسم محفوظ خاص', alias: 'مدرب', telegram_id: '22' }]);
  assert.deepEqual(await (await tap()).json(), { ok: true });
  assert.deepEqual(await (await reply()).json(), { ok: true });
  assert.equal(answers.length, 2);
  for (const answer of answers) {
    assert.equal(answer.callback_query_id, 'held');
    assert.match(answer.text, /ما انحفظ اختيارك.*دليل المدرّبين.*\/sync/u);
    assert.doesNotMatch(answer.text, /synthetic-private-trainer|اسم محفوظ خاص/u);
  }
  assert.deepEqual({ task: task(), card: card() }, { ...original, task: { ...original.task, due_draft: deadlineDraft } });
  assert.deepEqual(edits.map(edit => edit.message_id), [101]);
  assert.equal(sent.length, sentCount + 1);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
});

test('Worker can retry stored deadline reminders when its trainer directory is explicitly blank', async t => {
  let wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const { db, call } = workerTracker(t, { TRAINERS_JSON: '',
    MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' });
  const deadline = '2026-12-13T11:30:00Z';
  db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تقرير الحضور','${deadline}');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id)
      VALUES (1,'fixture:1','أرسل تقرير الحضور','2026-12-13T10:00:00Z','a','request','recorded',1,101);`);
  markDirty(db);
  const sent = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org', 'invalid configuration must not start file exports');
    assert.ok(url.pathname.endsWith('/sendMessage'));
    const body = JSON.parse(options.body);
    assert.equal(body.chat_id, '1');
    assert.equal(body.reply_parameters.message_id, 101);
    sent.push(body.text);
    if (sent.length === 1) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 90 } });
    return Response.json({ ok: true, result: { message_id: 202, chat: { id: 1 } } });
  };
  const tick = () => call('/tick', { scheduledTime: wall });
  const last = () => db.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for;
  await assert.rejects(tick(), /TRAINERS_JSON/u);
  assert.equal(sent.length, 1, 'already scheduled work is attempted');
  assert.equal(last(), null, 'a rejected reminder remains pending');
  wall += 89_000;
  await assert.rejects(tick(), /TRAINERS_JSON/u);
  assert.equal(sent.length, 1, 'the saved Telegram delay is respected');
  wall += 1000;
  await assert.rejects(tick(), /TRAINERS_JSON/u);
  await assert.rejects(tick(), /TRAINERS_JSON/u);
  assert.equal(sent.length, 2, 'the confirmed retry is not repeated');
  assert.match(sent[1], /فات موعد تكليف أحمد[^\n]+#1[^]*تقرير الحضور/u);
  assert.equal(last(), deadline);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 1);
});

for (const successBody of [false, true]) test(`Worker defers reminders on a rate limit without blocking OneDrive (success body: ${successBody})`, async t => {
  let wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const trainers = [{ id: 'a', name: 'مدرّب تجريبي' }];
  const { db, call } = workerTracker(t, { TRAINERS_JSON: JSON.stringify(trainers),
    MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' });
  loadTrainers(db, trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','التقرير','2026-12-13T11:00:00Z');`);
  markDirty(db);
  const reminders = [], uploads = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'graph.microsoft.com' && options.method === 'GET') return oneDriveMetadata(url);
    if (url.hostname === 'api.telegram.org' && url.pathname.endsWith('/sendMessage')) {
      reminders.push(JSON.parse(options.body).text);
      if (reminders.length === 1) return Response.json(successBody ? {
        ok: true, result: { message_id: 101, chat: { id: 1 } }, parameters: { retry_after: 90 },
      } : {
        ok: false, error_code: 429, parameters: { retry_after: 90 },
      }, { status: 429 });
      return Response.json({ ok: true, result: { message_id: 101, chat: { id: 1 } } });
    }
    if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 'fixture' });
    if (url.hostname === 'graph.microsoft.com' && options.method === 'PUT') {
      uploads.push(url.pathname);
      return Response.json({ id: 'fixture' });
    }
    assert.fail('unexpected synthetic provider request');
  };
  const tick = () => call('/tick', { scheduledTime: wall });
  const marker = () => db.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for;
  await assert.rejects(tick(), error => error.errors?.some(failure => failure.status === 429));
  assert.equal(uploads.length, 2);
  assert.equal(marker(), null);
  wall += 89_000;
  await tick();
  assert.equal(reminders.length, 1);
  wall += 1000;
  await tick();
  await tick();
  assert.equal(reminders.length, 2);
  assert.equal(uploads.length, 2);
  assert.equal(marker(), '2026-12-13T11:00:00Z');
});

for (const failure of ['lost response', 'wrapped timeout']) test(
  'Worker /sync distinguishes a ' + failure + ' from a never-attempted reminder', async t => {
  let wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const trainers = [{ id: 'a', name: 'Synthetic trainer' }];
  const { db, call } = workerTracker(t, { TRAINERS_JSON: JSON.stringify(trainers) });
  loadTrainers(db, trainers);
  db.exec("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (811,'a','private fixture','2026-12-13T11:30:00Z')");
  const attempts = [], reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.ok(url.pathname.endsWith('/sendMessage'));
    const body = JSON.parse(options.body);
    assert.equal(body.chat_id, '1');
    if (body.text.startsWith('فات موعد')) {
      attempts.push(body.text);
      if (attempts.length === 1) {
        if (failure === 'lost response') throw Error('synthetic private connection error');
        return Response.json({ ok: false, error_code: 408, description: 'synthetic private timeout' }, { status: 400 });
      }
    } else reports.push(body.text);
    return Response.json({ ok: true, result: { message_id: 101, chat: { id: 1 } } });
  };
  const sync = (id, from = 1) => call('/update', { message: { message_id: id, text: '/sync',
    from: { id: from }, chat: { id: 1, type: 'private' } } });
  const tick = () => call('/tick', { scheduledTime: wall });
  await assert.rejects(tick(), /تعذّر إرسال بعض التذكيرات/u);
  await sync(78, 2);
  assert.deepEqual(reports, []);
  await sync(78);
  assert.match(reports[0], /محاولات تذكير بلا تأكيد وصول: 1/u);
  assert.match(reports[0], /\/pending محاولات التذكير/u);
  assert.doesNotMatch(reports[0], /private|تعذّر قراءة تأكيد تذكير محفوظ|#811/u);
  const list = id => call('/update', { message: { message_id: id, text: '/pending محاولات التذكير',
    from: { id: 1 }, chat: { id: 1, type: 'private' } } });
  await list(80);
  assert.match(reports[1], /#811 · رابط الطلب غير صالح · Synthetic trainer/u);
  assert.doesNotMatch(reports[1], /private fixture/u);
  assert.equal(attempts.length, 1, '/sync must not attempt a reminder');
  assert.equal(db.prepare('SELECT last_reminder_for FROM tasks WHERE id=811').get().last_reminder_for, null);
  wall += 60_000;
  await tick();
  await sync(79);
  assert.doesNotMatch(reports[2], /محاولات تذكير بلا تأكيد وصول/u);
  await list(81);
  assert.match(reports[3], /لا توجد تكليفات لها محاولة تذكير بلا تأكيد وصول/u);
  assert.equal(attempts.length, 2);
});

test('Worker /sync reports unreadable reminder history even before the deadline', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-13T12:00:00Z'));
  const trainers = [{ id: 'a', name: 'اسم خاص تجريبي' }];
  const { db, call } = workerTracker(t, { TRAINERS_JSON: JSON.stringify(trainers) });
  loadTrainers(db, trainers);
  db.exec("INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) " +
    "VALUES (801,'a','private fixture','2026-12-14T10:00:00Z','invalid private receipt')");
  const reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.ok(url.pathname.endsWith('/sendMessage'));
    reports.push(JSON.parse(options.body));
    return Response.json({ ok: true, result: { message_id: 101, chat: { id: 1 } } });
  };
  const sync = (from, type) => call('/update', { message: { message_id: 77, text: '/sync',
    from: { id: from }, chat: { id: 1, type } } });
  await sync(2, 'private');
  await sync(1, 'group');
  assert.deepEqual(reports, []);
  await sync(1, 'private');
  assert.equal(reports.length, 1);
  assert.match(reports[0].text, /تعذّر قراءة تأكيد تذكير محفوظ: 1/u);
  assert.match(reports[0].text, /تذكيرات مستحقة غير مؤكّدة الإرسال: 0/u);
  assert.match(reports[0].text, /\/pending تأكيد التذكيرات/u);
  assert.doesNotMatch(reports[0].text, /private|اسم خاص تجريبي|#801/u);
  await call('/update', { message: { message_id: 78, text: '/pending تأكيد التذكيرات',
    from: { id: 1 }, chat: { id: 1, type: 'private' } } });
  assert.equal(reports.length, 2);
  assert.match(reports[1].text, /#801 · رابط الطلب غير صالح · اسم خاص تجريبي · 2026-12-14/u);
  assert.doesNotMatch(reports[1].text, /private receipt|private fixture/u);
  assert.equal(db.prepare('SELECT last_reminder_for FROM tasks WHERE id=801').get().last_reminder_for,
    'invalid private receipt');
});

test('a rejected Worker reminder releases the queued completion without retrying a closed task', async t => {
  const wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const trainers = [{ id: 'a', name: 'مدرّب تجريبي', telegram_id: '22' }];
  const { db, call, tracker } = workerTracker(t, { TRAINERS_JSON: JSON.stringify(trainers) });
  const cards = new Map(), reminders = [];
  let began, release;
  const beganSending = new Promise(resolve => { began = resolve; });
  const allowRejection = new Promise(resolve => { release = resolve; });
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    const method = url.pathname.split('/').at(-1);
    const body = JSON.parse(options.body);
    if (method === 'answerCallbackQuery') return Response.json({ ok: true, result: true });
    assert.ok(method === 'sendMessage' || method === 'editMessageText');
    if (body.text.startsWith('فات موعد')) {
      reminders.push(body);
      began();
      await allowRejection;
      return Response.json({ ok: false, error_code: 403 }, { status: 403 });
    }
    const id = body.message_id ?? cards.size + 101;
    cards.set(id, body);
    return Response.json({ ok: true, result: { message_id: id, chat: { id: 1 } } });
  };
  const chat = { id: 1, type: 'private' }, from = { id: 1 }, date = wall / 1000;
  const forward = (message_id, text) => call('/update', { message: {
    chat, from, message_id, date, text, forward_origin: { type: 'user', date, sender_user: { id: 22 } },
  } });
  await forward(1, 'أرسل تقرير الحضور يوم ٢٠٢٦-١٢-١٣ الساعة ١٣:٠٠');
  await forward(2, 'تم الإرسال');
  const button = cards.get(102).reply_markup.inline_keyboard.flat().find(b => b.text.includes('تأكيد الربط'));
  assert.ok(button);
  const confirmation = { callback_query: { id: 'confirm', from, data: button.callback_data,
    message: { chat, message_id: 102 } } };
  const task = () => ({ ...db.prepare('SELECT status,last_reply_id,last_reminder_for FROM tasks WHERE id=1').get() });
  const attempt = () => db.prepare('SELECT deadline FROM reminder_unconfirmed WHERE task_id=1').get();
  const deadline = '2026-12-13T11:00:00.000Z';
  const first = call('/tick', { scheduledTime: wall - 60_000 });
  let queued;
  try {
    await Promise.race([beganSending, first.then(() => assert.fail('first check did not await the reminder'))]);
    let readConfirmation;
    const bodyRead = new Promise(resolve => { readConfirmation = resolve; });
    const request = new Request('https://tracker.invalid/update', { method: 'POST' });
    request.json = async () => { readConfirmation(); return confirmation; };
    const confirm = tracker.fetch(request);
    await bodyRead;
    queued = Promise.allSettled([first, confirm, call('/tick', { scheduledTime: wall })]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(task(), { status: 'waiting', last_reply_id: null, last_reminder_for: null });
    assert.equal(attempt()?.deadline, deadline);
    assert.equal(reminders.length, 1);
  } finally {
    release();
    if (queued) await queued;
    else await first.catch(() => {});
  }
  const [failed, confirmed, checked] = await queued;
  assert.equal(failed.status, 'rejected');
  assert.match(failed.reason.message, /تعذّر إرسال بعض التذكيرات/u);
  for (const result of [confirmed, checked]) {
    assert.equal(result.status, 'fulfilled', String(result.reason ?? ''));
    assert.deepEqual(await result.value.json(), { ok: true });
  }
  assert.deepEqual(task(), { status: 'done', last_reply_id: 2, last_reminder_for: null });
  assert.equal(attempt(), undefined, 'a rejected reminder must not leave an unconfirmed receipt');
  assert.equal(reminders.length, 1, 'the next check must not remind for the completed task');
  assert.equal(reminders[0].reply_parameters.message_id, 101);
});

test('Worker /sync diagnoses an unreadable OneDrive destination before any upload is attempted', async t => {
  const { db, call } = workerTracker(t, { MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' });
  markDirty(db);
  const pin = '{"driveId":"hidden-private-drive","folderId":null}';
  db.prepare("INSERT INTO settings(key,value) VALUES ('export_onedrive_destination',?)").run(pin);
  const snapshot = () => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'export_*' ORDER BY key").all();
  const before = snapshot();
  const reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org', '/sync must not contact OneDrive or Microsoft sign-in');
    assert.match(url.pathname, /\/sendMessage$/u);
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 101, chat: { id: 1 } } });
  };
  await call('/update', { message: { message_id: 610, text: '/sync',
    from: { id: 1 }, chat: { id: 1, type: 'private' } } });
  assert.equal(reports.length, 1);
  assert.match(reports[0], /تعذّر قراءة وجهة الرفع المحفوظة في OneDrive/u);
  assert.match(reports[0], /\/export[^\n]+لا يغيّر حالة رفع OneDrive/u);
  assert.doesNotMatch(reports[0], /hidden-private-drive|لم يُرفع أي ملف في هذه المحاولة/u);
  assert.deepEqual(snapshot(), before);
});

test('Worker /sync distinguishes a saved OneDrive pin with no pending upload from an idle queue', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-13T12:00:00Z'));
  const { db, call } = workerTracker(t, { MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' });
  const pin = '{"driveId":"private-old-drive","folderId":"private-old-folder"}';
  db.prepare("INSERT INTO settings(key,value) VALUES ('export_onedrive_destination',?),('export_last_success',?)")
    .run(pin, '2026-12-12T10:00:00Z');
  const snapshot = () => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'export_*' ORDER BY key").all();
  const before = snapshot();
  const reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org', 'the local diagnosis must not contact Microsoft');
    assert.match(url.pathname, /\/sendMessage$/u);
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 100 + reports.length, chat: { id: 1 } } });
  };
  const sync = message_id => call('/update', { message: { message_id, text: '/sync',
    from: { id: 1 }, chat: { id: 1, type: 'private' } } });
  const warning = /يوجد سجلّ وجهة OneDrive محفوظ دون رفع معلّق/u;
  await sync(611);
  assert.match(reports.at(-1), warning);
  assert.match(reports.at(-1), /آخر رفع مؤكّد للملفّين: 2026-12-12 12:00/u);
  assert.doesNotMatch(reports.at(-1), /private-old|ملفّا الأرشيف والمتابعة بانتظار الرفع|\/export/u);
  assert.deepEqual(snapshot(), before);
  db.exec("DELETE FROM settings WHERE key='export_onedrive_destination'");
  await sync(612);
  assert.doesNotMatch(reports.at(-1), warning);
});

test('Worker /sync lists Telegram and OneDrive failures from the same scheduled check', async t => {
  let wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const trainers = [{ id: 'a', name: 'مدرّب تجريبي' }];
  const { db, call } = workerTracker(t, { TRAINERS_JSON: JSON.stringify(trainers),
    MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' });
  loadTrainers(db, trainers);
  db.exec("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تقرير تجريبي','2026-12-13T11:00:00Z')");
  markDirty(db);
  let telegramDown = true, trackingDown = true;
  const reminders = [], uploads = [], reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'graph.microsoft.com' && options.method === 'GET') return oneDriveMetadata(url);
    if (url.hostname === 'api.telegram.org' && url.pathname.endsWith('/sendMessage')) {
      const { text } = JSON.parse(options.body);
      if (text.startsWith('فات موعد')) {
        reminders.push(text);
        if (telegramDown) return Response.json({ ok: false, error_code: 500,
          description: 'private Telegram fixture' }, { status: 500 });
      } else {
        reports.push(text);
      }
      return Response.json({ ok: true, result: { message_id: 101, chat: { id: 1 } } });
    }
    if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 'fixture' });
    if (url.hostname === 'graph.microsoft.com' && options.method === 'PUT') {
      const name = decodeURIComponent(url.pathname).split('/').at(-2).replace(/:$/u, '');
      uploads.push(name);
      if (name.startsWith('متابعة') && trackingDown) return new Response('private OneDrive fixture', { status: 500 });
      return Response.json({ id: 'fixture' });
    }
    assert.fail('unexpected synthetic provider request');
  };
  const tick = () => call('/tick', { scheduledTime: wall });
  const sync = async message_id => {
    await call('/update', { message: { message_id, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' } } });
    return reports.at(-1);
  };

  await assert.rejects(tick(), /تعذّر إرسال بعض التذكيرات/u);
  const both = await sync(61);
  assert.match(both, /الخدمات التي تعثّرت في هذا الفحص: Telegram، OneDrive\./u);
  assert.match(both, /مزامنة Google Sheets غير متاحة في نسخة Cloudflare/u);
  assert.match(both, /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
  assert.doesNotMatch(both, /private Telegram|private OneDrive/u);

  wall += 60_000;
  telegramDown = false;
  await assert.rejects(tick(), /OneDrive upload: HTTP 500/u);
  assert.match(await sync(62), /الخدمات التي تعثّرت في هذا الفحص: OneDrive\./u);
  assert.equal(reminders.length, 2);
  wall += 60_000;
  trackingDown = false;
  await tick();
  const healthy = await sync(63);
  assert.match(healthy, /انتهى الفحص دون أخطاء مسجّلة/u);
  assert.doesNotMatch(healthy, /الخدمات التي تعثّرت/u);
  assert.equal(reminders.length, 2, 'the confirmed reminder is not replayed');
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);
});

for (const firstFails of [false, true]) {
  test(`overlapping Worker checks wait for the current export (${firstFails ? 'failed' : 'successful'} upload)`, async t => {
    const wall = Date.parse('2026-12-13T12:00:00Z');
    t.mock.method(Date, 'now', () => wall);
    const { db, call, tracker } = workerTracker(t, {
      MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture',
    });
    markDirty(db);
    const setting = db.prepare('SELECT value FROM settings WHERE key=?');
    const earlier = wall - 60_000;
    const uploads = [];
    let start, release;
    const firstUploadStarted = new Promise(resolve => { start = resolve; });
    const allowFirstUpload = new Promise(resolve => { release = resolve; });
    fixtureFetch = async (address, options) => {
      const url = new URL(address);
      if (url.hostname === 'graph.microsoft.com' && options.method === 'GET') return oneDriveMetadata(url);
      if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 'fixture' });
      if (url.hostname !== 'graph.microsoft.com' || options.method !== 'PUT') assert.fail('unexpected synthetic provider request');
      uploads.push(decodeURIComponent(url.pathname).split('/').at(-2).replace(/:$/u, ''));
      if (uploads.length === 1) {
        start();
        await allowFirstUpload;
        if (firstFails) return new Response(null, { status: 500 });
      }
      return Response.json({ id: 'fixture' });
    };
    const first = call('/tick', { scheduledTime: earlier });
    await Promise.race([firstUploadStarted, first.then(() => assert.fail('first check must reach the held upload'))]);
    let bodyRead;
    const secondBodyRead = new Promise(resolve => { bodyRead = resolve; });
    const request = new Request('https://tracker.invalid/tick', { method: 'POST' });
    request.json = async () => { bodyRead(); return { scheduledTime: wall }; };
    const second = tracker.fetch(request);
    let activeTrigger;
    try {
      await secondBodyRead;
      await new Promise(resolve => setImmediate(resolve));
      activeTrigger = setting.get('scheduled_check_started')?.value;
    } finally {
      release();
    }
    const [one, two] = await Promise.allSettled([first, second]);
    assert.equal(activeTrigger, String(earlier), 'the second check must not start while the first is awaiting OneDrive');
    assert.equal(one.status, firstFails ? 'rejected' : 'fulfilled');
    if (firstFails) assert.match(one.reason.message, /OneDrive upload: HTTP 500/u);
    assert.equal(two.status, 'fulfilled');
    assert.deepEqual(await two.value.json(), { ok: true });
    assert.deepEqual(uploads, [
      'أرشيف الرسائل.xlsx', ...(firstFails ? ['أرشيف الرسائل.xlsx'] : []), 'متابعة التكليفات.xlsx',
    ]);
    assert.equal(setting.get('export_pending'), undefined);
    assert.equal(setting.get('scheduled_check_started').value, String(wall));
  });
}

test('a deferred OneDrive upload offers a separate Excel download without bypassing Telegram wait', async t => {
  let now = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const { db, call, tracker } = workerTracker(t,
    { MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' });
  markDirty(db);
  const set = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
  const oneDrive = () => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'export_*' ORDER BY key").all();
  const replies = [], files = [];
  let messageId = 700;
  const command = text => call('/update', { message: {
    message_id: ++messageId, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org', 'the preview and download must not touch OneDrive');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      files.push(file.name);
      return documentReceipt(file, 201 + files.length, 1);
    }
    assert.ok(url.pathname.endsWith('/sendMessage'));
    replies.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 101 + replies.length, chat: { id: 1 } } });
  };
  await command('/sync');
  assert.match(replies.at(-1), /بانتظار الرفع/u);
  assert.doesNotMatch(replies.at(-1), /\/export/u);
  set.run('export_throttle', JSON.stringify({ until: now + 120_000, attempts: 1 }));
  const waiting = oneDrive();
  set.run('scheduled_telegram_throttle', JSON.stringify({ until: now + 60_000, attempts: 1 }));
  await command('/sync');
  assert.match(replies.at(-1), /لطلب ملفّي Excel الحاليّين[^\n]+بعد انتهاء مهلة Telegram: \/export/u);
  await command('/export');
  assert.deepEqual(files, []);
  assert.deepEqual(oneDrive(), waiting);
  now += 60_000;

  tracker.env.TRAINERS_JSON = '{fixture-invalid';
  await command('/sync');
  assert.match(replies.at(-1), /دليل المدربين في Cloudflare غير صالح/u);
  assert.doesNotMatch(replies.at(-1), /\/export/u);
  tracker.env.TRAINERS_JSON = '[]';
  await command('/sync');
  const ready = replies.at(-1);
  assert.match(ready, /الرفع مؤجّل حتى نحو 2026-12-13 14:02/u);
  const download = ready.match(/الخاصة: (\/export) \(لا يغيّر حالة رفع OneDrive\)/u)?.[1];
  assert.ok(download);
  assert.doesNotMatch(ready, /بعد انتهاء مهلة Telegram/u);
  await command(download);
  assert.deepEqual(files, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  assert.deepEqual(oneDrive(), waiting);
});

for (const { state, key, warning } of [
  { state: 'an unreadable OneDrive queue', key: 'export_pending', warning: /تعذّر قراءة سجلّ انتظار الرفع في OneDrive/u },
  { state: 'an unreadable OneDrive retry delay', key: 'export_throttle', warning: /تعذّر قراءة مهلة إعادة الرفع المحفوظة في OneDrive/u },
]) {
  test(`Worker offers an independent Excel download with ${state}`, async t => {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-13T12:00:00Z'));
    const { db, call } = workerTracker(t, {
      MS_CLIENT_ID: 'synthetic-microsoft-client',
      MS_CLIENT_SECRET: 'synthetic-microsoft-secret',
      MS_REFRESH_TOKEN: 'synthetic-microsoft-refresh',
    });
    markDirty(db);
    const set = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
    set.run('export_last_success', '2026-12-12T10:00:00Z');
    set.run(key, 'synthetic-unreadable-state');
    const oneDrive = () => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'export_*' ORDER BY key").all();
    const before = oneDrive();
    const replies = [], files = [];
    fixtureFetch = async (address, options) => {
      const url = new URL(address);
      assert.equal(url.hostname, 'api.telegram.org', 'the command must not contact Microsoft');
      if (url.pathname.endsWith('/sendDocument')) {
        assert.equal(String(options.body.get('chat_id')), '1');
        const file = options.body.get('document');
        files.push(file.name);
        return documentReceipt(file, 201 + files.length);
      }
      assert.ok(url.pathname.endsWith('/sendMessage'));
      const { chat_id, text } = JSON.parse(options.body);
      assert.equal(String(chat_id), '1');
      replies.push(text);
      return Response.json({ ok: true, result: { message_id: 101 + replies.length, chat: { id: 1 } } });
    };
    const command = (message_id, text) => call('/update', { message: {
      message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
    } });

    await command(711, '/sync');
    const report = replies.at(-1);
    assert.match(report, warning);
    assert.match(report, /آخر رفع مؤكّد للملفّين: 2026-12-12 12:00/u);
    assert.doesNotMatch(report, /synthetic-(?:unreadable|microsoft)/u);
    const download = report.match(/الخاصة: (\/export) \(لا يغيّر حالة رفع OneDrive\)/u)?.[1];
    assert.ok(download, 'the status report offers the independent download');
    assert.deepEqual(files, [], '/sync must not send the files itself');
    assert.deepEqual(oneDrive(), before);

    await command(712, download);
    await command(712, download);
    assert.deepEqual(files, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
    await command(713, '/sync');
    assert.match(replies.at(-1), warning);
    assert.deepEqual(oneDrive(), before);
  });
}

test('forwarded Excel lookalikes cannot create a document delivery receipt', async t => {
  const { db, call } = workerTracker(t);
  const files = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      files.push(file.name);
      return documentReceipt(file, 201 + files.length);
    }
    assert.ok(url.pathname.endsWith('/sendMessage'));
    return Response.json({ ok: true, result: { message_id: 101, chat: { id: 1 } } });
  };
  const command = (message_id, text, fields = {}) => call('/update', { message: {
    message_id, text, date: 1797163200, from: { id: 1 }, chat: { id: 1, type: 'private' }, ...fields,
  } });
  const receipts = () => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'telegram_export:*' ORDER BY key").all()
    .map(row => ({ ...row }));
  await command(41, '/export', { forward_date: 1797163000 });
  await command(42, 'إكسل', { forward_date: 1797163000 });
  await command(43, '/export', { forward_origin: { type: 'hidden_user', sender_user_name: 'Synthetic Trainer', date: 1797163000 } });
  await command(44, '/export', { from: { id: 2 } });
  await command(45, 'تصدير', { chat: { id: 1, type: 'group' } });
  await command(0, '/export');
  assert.deepEqual(files, []);
  assert.deepEqual(receipts(), []);
  const archived = db.prepare('SELECT original_text FROM messages WHERE id=43').get();
  assert.equal(archived?.original_text, '/export', 'supported forwarded content still follows regular intake');

  await command(46, '/export');
  await command(46, '/export');
  assert.deepEqual(files, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  assert.deepEqual(receipts(), [{ key: 'telegram_export:1:46', value: '1' }]);
});

test('a Worker reconnect cannot finish a partial OneDrive export in a different drive', async t => {
  const wall = Date.parse('2026-12-13T09:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const env = { ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' };
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  markDirty(db);
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const boot = (config = env) => {
    const tracker = new Tracker({ storage: {} }, config);
    tracker.initialized = true;
    tracker.db = db;
    return tracker;
  };
  let tracker = boot(), token = 'first-token', folder = oneDriveFolder, denied = true, folderStatus = 200;
  const writes = [], notices = [];
  let lookups = 0;
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: token });
    if (url.hostname === 'graph.microsoft.com') {
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      if (options.method === 'GET') {
        lookups++;
        assert.deepEqual(url.searchParams.get('$select').split(',').sort(),
          ['deleted', 'file', 'folder', 'id', 'package', 'parentReference', 'remoteItem'].sort());
        return Response.json(folder, { status: folderStatus });
      }
      assert.equal(options.method, 'PUT');
      const path = decodeURIComponent(url.pathname);
      assert.match(path, /^\/v1\.0\/drives\/synthetic-drive\/items\/synthetic-folder:\//u);
      writes.push(path.split('/').at(-2).replace(/:$/u, ''));
      if (denied && writes.at(-1).startsWith('متابعة')) return new Response(null, { status: 403 });
      return Response.json({ id: 'synthetic-file' });
    }
    assert.equal(url.hostname, 'api.telegram.org');
    notices.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 1200 + notices.length, chat: { id: 1 } } });
  };
  const post = (path, body) => tracker.fetch(new Request('https://tracker.invalid' + path, {
    method: 'POST', body: JSON.stringify(body),
  }));
  const tick = () => post('/tick', { scheduledTime: wall });
  await assert.rejects(tick(), /HTTP 403/u);
  // Temporarily removing the Microsoft connection cannot hide or clear
  // previously confirmed partial progress.
  const partialReceipt = get('export_archive_snapshot');
  const pendingGeneration = get('export_pending');
  const earlyWrites = [...writes];
  tracker = boot(ready);
  await post('/update', { message: {
    message_id: 1190, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  const disabledReport = notices.at(-1);
  assert.match(disabledReport, /الرفع إلى OneDrive غير مفعّل/u);
  assert.match(disabledReport, /تأكّد رفع الأرشيف في محاولة سابقة/u);
  assert.match(disabledReport, /الرفع المعلّق لن يُستأنف ما دام OneDrive غير مفعّل/u);
  assert.match(disabledReport, /\/export/u);
  assert.doesNotMatch(disabledReport, /synthetic-folder|first-token|آخر رفع مؤكّد للملفّين:|يوجد رفع محفوظ محليًا/u);
  assert.deepEqual(writes, earlyWrites);
  assert.equal(get('export_pending'), pendingGeneration);
  assert.equal(get('export_archive_snapshot'), partialReceipt);
  assert.equal(lookups, 1, 'reading status while disabled does not check the provider');
  token = 'reconnected-token';
  folder = { ...oneDriveFolder, parentReference: { driveId: 'other-private-drive' } };
  tracker = boot();
  await assert.rejects(tick(), /OneDrive destination changed/u);
  assert.deepEqual(writes, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  assert.ok(get('export_pending'));
  assert.equal(get('export_last_success'), undefined);
  await post('/update', { message: {
    message_id: 1191, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  assert.match(notices.at(-1), /تغيّر حساب OneDrive أو مجلد الرفع.+\/export/su);
  assert.doesNotMatch(notices.at(-1), /other-private-drive|synthetic-folder|reconnected-token/u);

  const pinned = get('export_onedrive_destination');
  folder = oneDriveFolder;
  for (const status of [202, 206]) {
    folderStatus = status;
    await assert.rejects(tick(), /OneDrive destination could not be verified/u);
    assert.deepEqual(writes, earlyWrites);
    assert.equal(get('export_pending'), pendingGeneration);
    assert.equal(get('export_archive_snapshot'), partialReceipt);
    assert.equal(get('export_onedrive_destination'), pinned);
    assert.equal(get('export_last_success'), undefined);
  }
  folderStatus = 200;
  for (const facet of ['file', 'deleted', 'package', 'remoteItem', 'error']) {
    folder = { ...oneDriveFolder, [facet]: { synthetic: 'private folder facet' } };
    await assert.rejects(tick(), /OneDrive destination could not be verified/u);
    assert.deepEqual(writes, earlyWrites);
    assert.equal(get('export_pending'), pendingGeneration);
    assert.equal(get('export_archive_snapshot'), partialReceipt);
    assert.equal(get('export_onedrive_destination'), pinned);
    assert.equal(get('export_last_success'), undefined);
  }
  await post('/update', { message: {
    message_id: 1192, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  assert.match(notices.at(-1), /تعذّر التحقّق من وجهة OneDrive.+لم يُرفع أي ملف في هذه المحاولة/u);
  assert.doesNotMatch(notices.at(-1), /private folder facet|synthetic-folder|آخر رفع مؤكّد للملفّين:/u);
  denied = false;
  folder = { ...oneDriveFolder, file: null, deleted: null, package: null, remoteItem: null, error: null };
  tracker = boot();
  assert.equal((await tick()).status, 200);
  assert.deepEqual(writes, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);
  assert.equal(get('export_pending'), undefined);
  assert.ok(get('export_last_success'));
});

test('the Worker reports a new auth failure after a folder lookup wait, not a stale lookup limit', async t => {
  let wall = Date.parse('2026-12-13T09:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const env = { ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' };
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  markDirty(db);
  const boot = () => {
    const tracker = new Tracker({ storage: {} }, env);
    tracker.initialized = true;
    tracker.db = db;
    return tracker;
  };
  let tracker = boot(), tokenCalls = 0, lookups = 0;
  const notices = [], writes = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'login.microsoftonline.com') {
      tokenCalls++;
      if (tokenCalls === 2) return new Response('private token rejection', { status: 401 });
      return Response.json({ access_token: 'fixture' });
    }
    if (url.hostname === 'graph.microsoft.com') {
      if (options.method === 'GET') {
        lookups++;
        if (lookups === 1) return new Response('private lookup wait', { status: 429, headers: { 'Retry-After': '120' } });
        return oneDriveMetadata(url);
      }
      writes.push(url.pathname);
      return Response.json({ id: 'fixture-workbook' });
    }
    assert.equal(url.hostname, 'api.telegram.org');
    notices.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 101 + notices.length, chat: { id: 1 } } });
  };
  const post = (path, body) => tracker.fetch(new Request('https://tracker.invalid' + path, {
    method: 'POST', body: JSON.stringify(body),
  }));
  const tick = () => post('/tick', { scheduledTime: wall });
  const report = async message_id => {
    await post('/update', { message: { message_id, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' } } });
    return notices.at(-1);
  };
  await assert.rejects(tick(), /folder lookup: HTTP 429/u);
  tracker = boot();
  assert.match(await report(901), /فحص مجلد OneDrive بلغ حدّ الطلبات؛ لم يبدأ رفع أي ملف \(HTTP 429\)/u);
  wall += 119999;
  await tick();
  assert.deepEqual([tokenCalls, lookups, writes.length], [1, 1, 0]);
  wall++;
  await assert.rejects(tick(), /Microsoft OAuth token refresh failed: HTTP 401/u);
  const updated = await report(902);
  assert.match(updated, /تعذّر تجديد اتصال Microsoft قبل بدء رفع الملف.+HTTP 401/u);
  assert.doesNotMatch(updated, /فحص مجلد OneDrive|HTTP 429|private token|private lookup/u);
  assert.deepEqual([tokenCalls, lookups, writes.length], [2, 1, 0]);
  await tick();
  assert.deepEqual([tokenCalls, lookups, writes.length], [3, 2, 2]);
});

test('the Worker leaves the upload queued when Microsoft sign-in returns a redirect', async t => {
  const wall = Date.parse('2026-12-13T09:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const env = { ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' };
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  markDirty(db);
  const tracker = new Tracker({ storage: {} }, env);
  tracker.initialized = true;
  tracker.db = db;
  const setting = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const pending = setting('export_pending'), requests = [], notices = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'api.telegram.org') {
      notices.push(JSON.parse(options.body).text);
      return Response.json({ ok: true, result: { message_id: 101 + notices.length, chat: { id: 1 } } });
    }
    requests.push([url.hostname, options.redirect]);
    assert.equal(url.hostname, 'login.microsoftonline.com', 'no file or folder operation should start');
    return new Response('private fixture sign-in response', { status: 302 });
  };
  const post = (path, body) => tracker.fetch(new Request('https://tracker.invalid' + path, {
    method: 'POST', body: JSON.stringify(body),
  }));
  await assert.rejects(post('/tick', { scheduledTime: wall }), /Microsoft OAuth token refresh failed/u);
  assert.deepEqual(requests, [['login.microsoftonline.com', 'manual']]);
  assert.equal(setting('export_pending'), pending);
  assert.equal(setting('export_onedrive_destination'), undefined);
  assert.equal(setting('export_archive_uploaded'), undefined);
  assert.equal(setting('export_last_success'), undefined);
  await post('/update', { message: { message_id: 903, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' } } });
  assert.match(notices.at(-1), /تعذّر تجديد اتصال Microsoft قبل بدء رفع الملف/u);
  assert.doesNotMatch(notices.at(-1), /private fixture|login\.microsoftonline|fixture:/u);
  assert.equal(requests.length, 1);
});

test('Worker requires a complete usable Microsoft token response before checking the folder or uploading', async t => {
  const wall = Date.parse('2026-12-13T09:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const env = { ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' };
  const { db, call } = workerTracker(t, env);
  markDirty(db);
  const setting = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const pending = setting('export_pending'), notices = [], graph = [];
  let reply, denied = false;
  const valid = { access_token: 'synthetic-token.abc_123~+/=', token_type: 'Bearer' };
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'login.microsoftonline.com') return reply();
    if (url.hostname === 'graph.microsoft.com') {
      graph.push(options.method);
      assert.equal(options.headers.Authorization, 'Bearer ' + valid.access_token);
      if (options.method === 'GET') return oneDriveMetadata(url);
      if (denied && decodeURIComponent(url.pathname).includes('متابعة التكليفات.xlsx')) return new Response(null, { status: 403 });
      return Response.json({ id: 'synthetic-workbook' });
    }
    assert.equal(url.hostname, 'api.telegram.org');
    notices.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 101 + notices.length, chat: { id: 1 } } });
  };
  const tick = () => call('/tick', { scheduledTime: wall });
  const failed = async () => assert.rejects(tick(), error => {
    assert.equal(error.message, 'Microsoft OAuth token refresh failed: request failed');
    assert.doesNotMatch(error.stack, /synthetic-token|private fixture|login\.microsoftonline/u);
    return true;
  });
  for (const status of [201, 202, 206]) {
    reply = () => Response.json(valid, { status });
    await failed();
  }
  for (const body of [
    { access_token: 'private fixture' }, { access_token: 'private-fixture\r\n' },
    { access_token: '=private-fixture' }, { access_token: 'private-fixture=middle' },
    { ...valid, token_type: 'DPoP' }, { ...valid, token_type: 5 },
    { ...valid, error: 'private fixture' },
  ]) {
    reply = () => Response.json(body);
    await failed();
  }
  assert.deepEqual(graph, []);
  assert.equal(setting('export_pending'), pending);
  assert.equal(setting('export_onedrive_destination'), undefined);
  assert.equal(setting('export_last_success'), undefined);
  await call('/update', { message: { message_id: 904, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' } } });
  assert.match(notices.at(-1), /تعذّر تجديد اتصال Microsoft قبل بدء رفع الملف/u);
  assert.doesNotMatch(notices.at(-1), /private fixture|synthetic-token/u);
  reply = () => Response.json(valid);
  denied = true;
  await assert.rejects(tick(), /HTTP 403/u);
  assert.deepEqual(graph, ['GET','PUT','PUT']);
  const savedArchive = setting('export_archive_snapshot'), savedPin = setting('export_onedrive_destination');
  assert.ok(savedArchive && savedPin);
  reply = () => Response.json(valid, { status: 202 });
  await failed();
  assert.equal(setting('export_archive_snapshot'), savedArchive);
  assert.equal(setting('export_onedrive_destination'), savedPin);
  assert.equal(graph.length, 3);
  reply = () => Response.json({ ...valid, token_type: 'bearer' });
  denied = false;
  await tick();
  assert.deepEqual(graph, ['GET','PUT','PUT','GET','PUT']);
  assert.ok(setting('export_last_success'));
});

test('a Worker leaves a workbook unconfirmed if Graph names a different parent, redirects or returns a non-file receipt', async t => {
  const wall = Date.parse('2026-12-13T09:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  markDirty(db);
  const env = { ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' };
  const tracker = new Tracker({ storage: {} }, env);
  tracker.initialized = true;
  tracker.db = db;
  const writes = [], notices = [];
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  let parentReference, redirectTracking = false, facets = {};
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 'fixture' });
    if (url.hostname === 'graph.microsoft.com') {
      if (options.method === 'GET') return oneDriveMetadata(url);
      assert.equal(options.method, 'PUT');
      assert.equal(options.redirect, 'manual');
      assert.match(decodeURIComponent(url.pathname), /^\/v1\.0\/drives\/synthetic-drive\/items\/synthetic-folder:\//u);
      const name = decodeURIComponent(url.pathname).split('/').at(-2).replace(/:$/u, '');
      writes.push(name);
      if (redirectTracking && name === tracking) {
        return new Response(null, { status: 307, headers: { Location: 'https://synthetic-redirect.invalid/unused' } });
      }
      return Response.json(name === archive ? { id: 'fixture-archive' } :
        { id: 'fixture-tracking', name, parentReference, ...facets });
    }
    assert.equal(url.hostname, 'api.telegram.org');
    notices.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 2600 + notices.length, chat: { id: 1 } } });
  };
  const post = (path, body) => tracker.fetch(new Request('https://tracker.invalid' + path, {
    method: 'POST', body: JSON.stringify(body),
  }));
  const tick = () => post('/tick', { scheduledTime: wall });
  for (const invalid of [{ driveId: 'synthetic-drive', id: 'different-private-folder' },
    { id: 42 }, 'private raw parent', null]) {
    parentReference = invalid;
    await assert.rejects(tick(), error => {
      assert.equal(error.message, 'OneDrive upload: missing or invalid confirmation');
      assert.doesNotMatch(error.stack, /different-private-folder|private raw parent/u);
      return true;
    });
  }
  await post('/update', { message: {
    message_id: 2601, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  assert.match(notices.at(-1), /ملف المتابعة: لم يصل تأكيد الرفع/u);
  assert.doesNotMatch(notices.at(-1), /different-private-folder|private raw parent|آخر رفع مؤكّد للملفّين:/u);
  assert.deepEqual(writes, [archive, tracking, tracking, tracking, tracking]);
  redirectTracking = true;
  await assert.rejects(tick(), /OneDrive upload: missing or invalid confirmation/u);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_last_success'").get(), undefined);
  redirectTracking = false;
  parentReference = { id: 'synthetic-folder' };
  const invalidFacets = [{ folder: {} }, { deleted: {} }, { remoteItem: {} }, { package: {} },
    { file: false }, { file: [] }, { file: {}, folder: {} }, { error: { message: 'private fixture error' } }];
  for (const invalid of invalidFacets) {
    facets = invalid;
    await assert.rejects(tick(), /OneDrive upload: missing or invalid confirmation/u);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_last_success'").get(), undefined);
  }
  facets = { file: {}, folder: null, deleted: null, remoteItem: null, package: null };
  assert.equal((await tick()).status, 200);
  assert.deepEqual(writes, [archive, ...Array(6 + invalidFacets.length).fill(tracking)]);
  assert.ok(db.prepare("SELECT value FROM settings WHERE key='export_last_success'").get()?.value);
});

test('a lost Worker tracking upload response is recorded as unconfirmed and retries tracking only', async t => {
  const wall = Date.parse('2026-12-13T09:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  markDirty(db);
  const env = { ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' };
  const start = () => {
    const tracker = new Tracker({ storage: {} }, env);
    tracker.initialized = true;
    tracker.db = db;
    return tracker;
  };
  let tracker = start(), disconnected = true;
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const writes = [], notices = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 'fixture' });
    if (url.hostname === 'graph.microsoft.com') {
      if (options.method === 'GET') return oneDriveMetadata(url);
      assert.equal(options.method, 'PUT');
      const file = decodeURIComponent(url.pathname).split('/').at(-2).replace(/:$/u, '');
      writes.push(file);
      if (file === tracking && disconnected) throw new DOMException('synthetic private transport payload', 'TimeoutError');
      return Response.json({ id: 'fixture' });
    }
    assert.equal(url.hostname, 'api.telegram.org');
    notices.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 2800 + notices.length, chat: { id: 1 } } });
  };
  const post = (path, body) => tracker.fetch(new Request('https://tracker.invalid' + path, {
    method: 'POST', body: JSON.stringify(body),
  }));
  const tick = () => post('/tick', { scheduledTime: wall });
  await assert.rejects(tick(), error =>
    /OneDrive upload: missing or invalid confirmation/u.test(error.message) &&
    !/synthetic private transport payload/u.test(error.stack));
  assert.deepEqual(writes, [archive, tracking]);
  tracker = start();
  await post('/update', { message: {
    message_id: 2810, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  assert.match(notices.at(-1), /ملف المتابعة: لم يصل تأكيد الرفع/u);
  assert.doesNotMatch(notices.at(-1), /synthetic private transport payload|آخر رفع مؤكّد للملفّين:/u);
  assert.deepEqual(writes, [archive, tracking]);
  disconnected = false;
  assert.equal((await tick()).status, 200);
  assert.deepEqual(writes, [archive, tracking, tracking]);
});

test('a Worker OneDrive upload accepted for later processing is not a completed confirmation', async t => {
  const wall = Date.parse('2026-12-13T09:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const db = openDb();
  t.after(() => { fixtureFetch = undefined; db.close(); });
  markDirty(db);
  const tracker = new Tracker({ storage: {} },
    { ...ready, MS_CLIENT_ID: 'fixture', MS_CLIENT_SECRET: 'fixture', MS_REFRESH_TOKEN: 'fixture' });
  tracker.initialized = true;
  tracker.db = db;
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const writes = [], notices = [];
  let deferred = true;
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    if (url.hostname === 'login.microsoftonline.com') return Response.json({ access_token: 'fixture' });
    if (url.hostname === 'graph.microsoft.com') {
      if (options.method === 'GET') return oneDriveMetadata(url);
      assert.equal(options.method, 'PUT');
      const name = decodeURIComponent(url.pathname).split('/').at(-2).replace(/:$/u, '');
      writes.push(name);
      return Response.json({ id: 'synthetic-item-with-matching-metadata', name,
        parentReference: { driveId: 'synthetic-drive', id: 'synthetic-folder' } },
      { status: name === tracking && deferred ? 202 : name === archive ? 201 : 200 });
    }
    assert.equal(url.hostname, 'api.telegram.org');
    notices.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 3100 + notices.length, chat: { id: 1 } } });
  };
  const post = (path, body) => tracker.fetch(new Request('https://tracker.invalid' + path, {
    method: 'POST', body: JSON.stringify(body),
  }));
  const tick = () => post('/tick', { scheduledTime: wall });
  await assert.rejects(tick(), /OneDrive upload: missing or invalid confirmation/u);
  assert.deepEqual(writes, [archive, tracking]);
  await post('/update', { message: {
    message_id: 3111, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  assert.match(notices.at(-1), /ملف المتابعة: لم يصل تأكيد الرفع/u);
  assert.doesNotMatch(notices.at(-1), /آخر رفع مؤكّد للملفّين:|synthetic-item-with-matching-metadata/u);
  deferred = false;
  assert.equal((await tick()).status, 200);
  assert.deepEqual(writes, [archive, tracking, tracking]);
});

test('/export saves an interruption marker before either workbook reaches Telegram', async t => {
  const { db, call } = workerTracker(t);
  const current = id => db.prepare('SELECT value FROM settings WHERE key=?').get('telegram_export:1:' + id)?.value;
  const files = [], reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      files.push(file.name);
      assert.equal(current(41), files.length === 1 ? 'archive-unconfirmed' : 'tracking-unconfirmed');
      return documentReceipt(file, 100 + files.length);
    }
    assert.ok(url.pathname.endsWith('/sendMessage'));
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 200 + reports.length, chat: { id: 1 } } });
  };
  const cmd = (message_id, text = '/export') => call('/update', { message: {
    message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  assert.deepEqual(await (await cmd(41)).json(), { ok: true, exported: true });
  assert.equal(current(41), '1');
  const seed = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
  for (const [id, file] of [[42, 'archive'], [44, 'tracking']]) {
    seed.run('telegram_export:1:' + id, file + '-unconfirmed');
    assert.deepEqual(await (await cmd(id)).json(), { ok: true, exported: false, unconfirmed: true });
    await cmd(id + 1, '/sync');
    assert.match(reports.at(-1), file === 'archive' ? /تعذّر تأكيد وصول ملف الأرشيف/u
      : /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
    assert.match(reports.at(-1), /هذا الطلب لن يُعاد تلقائيًا/u);
    assert.equal(current(id), file + '-unconfirmed');
  }
  assert.deepEqual(files, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
});

for (const fileIndex of [1, 2]) test(`Worker refuses a document redirect for workbook ${fileIndex} and never replays the old request`, async t => {
  const { db, call } = workerTracker(t);
  const downloads = [], reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.equal(options.redirect, 'manual');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      const count = downloads.push(file.name);
      if (count === fileIndex) return Response.json({ ok: false, error_code: 403 },
        { status: 308, headers: { location: 'https://synthetic-private-redirect.invalid/unused' } });
      return documentReceipt(file, 100 + count);
    }
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 300 + reports.length, chat: { id: 1 } } });
  };
  const command = (message_id, text = '/export') => call('/update', { message: {
    message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  await assert.rejects(command(41), /Telegram sendDocument: redirect response without confirmation; delivery unconfirmed/u);
  const state = db.prepare("SELECT value FROM settings WHERE key='telegram_export:1:41'");
  assert.equal(state.get()?.value, fileIndex === 1 ? 'archive-unconfirmed' : 'tracking-unconfirmed');
  assert.deepEqual(await (await command(41)).json(), { ok: true, exported: false, unconfirmed: true });
  assert.equal(downloads.length, fileIndex);
  await command(42, '/sync');
  assert.match(reports.at(-1), /هذا الطلب لن يُعاد تلقائيًا/u);
  assert.doesNotMatch(reports.at(-1), /synthetic-private-redirect|HTTP 403/u);
  assert.deepEqual(await (await command(43)).json(), { ok: true, exported: true });
  assert.deepEqual(downloads.slice(fileIndex), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
});

for (const [statusCode, fileIndex] of [[202, 1], [206, 2]]) test(`Worker does not confirm a non-final ${statusCode} document response with matching receipt`, async t => {
  const { db, call } = workerTracker(t);
  const downloads = [], reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      const count = downloads.push(file.name);
      const receipt = documentReceipt(file, 100 + count);
      if (count === fileIndex) return Response.json(await receipt.json(), { status: statusCode });
      return receipt;
    }
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 300 + reports.length, chat: { id: 1 } } });
  };
  const command = (message_id, text = '/export') => call('/update', { message: {
    message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  await assert.rejects(command(41), /Telegram sendDocument: invalid response; delivery unconfirmed/u);
  const state = db.prepare("SELECT value FROM settings WHERE key='telegram_export:1:41'");
  assert.equal(state.get()?.value, fileIndex === 1 ? 'archive-unconfirmed' : 'tracking-unconfirmed');
  assert.deepEqual(await (await command(41)).json(), { ok: true, exported: false, unconfirmed: true });
  assert.equal(downloads.length, fileIndex);
  await command(42, '/sync');
  assert.match(reports.at(-1), /هذا الطلب لن يُعاد تلقائيًا/u);
  assert.deepEqual(await (await command(43)).json(), { ok: true, exported: true });
  assert.deepEqual(downloads.slice(fileIndex), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
});

for (const [shape, fileIndex, response] of [
  ['empty 204', 1, () => new Response(null, { status: 204 })],
  ['unreadable 200', 2, () => new Response('<html>synthetic opaque success</html>', { status: 200 })],
  ['partial 200', 1, () => Response.json({ result: {} })],
  ['unstructured API failure in 200', 2, () => Response.json({ ok: false })],
]) {
  test(`/export treats ${shape} as unconfirmed without retrying either workbook`, async t => {
    const { db, call } = workerTracker(t);
    const downloads = [], reports = [];
    fixtureFetch = async (address, options) => {
      const url = new URL(address);
      assert.equal(url.hostname, 'api.telegram.org');
      if (url.pathname.endsWith('/sendDocument')) {
        const file = options.body.get('document');
        const count = downloads.push(file.name);
        return count === fileIndex ? response() : documentReceipt(file, 200 + count);
      }
      assert.ok(url.pathname.endsWith('/sendMessage'));
      reports.push(JSON.parse(options.body).text);
      return Response.json({ ok: true, result: { message_id: 300 + reports.length, chat: { id: 1 } } });
    };
    const command = (message_id, text = '/export') => call('/update', { message: {
      message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
    } });
    await assert.rejects(command(41), /Telegram sendDocument: invalid response; delivery unconfirmed/u);
    assert.equal(downloads.length, fileIndex);
    const state = db.prepare("SELECT value FROM settings WHERE key='telegram_export:1:41'");
    const expected = fileIndex === 1 ? 'archive-unconfirmed' : 'tracking-unconfirmed';
    assert.equal(state.get()?.value, expected);
    assert.deepEqual(await (await command(41)).json(), { ok: true, exported: false, unconfirmed: true });
    await command(42, '/sync');
    assert.match(reports.at(-1), fileIndex === 1 ? /تعذّر تأكيد وصول ملف الأرشيف/u
      : /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
    assert.doesNotMatch(reports.at(-1), /synthetic opaque success/u);
    assert.equal(downloads.length, fileIndex);
    assert.equal(state.get()?.value, expected);
    assert.deepEqual(await (await command(43)).json(), { ok: true, exported: true });
    assert.deepEqual(downloads.slice(fileIndex), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  });
}

test('an archive rate limit records the latest Excel request without claiming delivery', async t => {
  let wall = Date.parse('2026-12-13T12:00:00Z');
  t.mock.method(Date, 'now', () => wall);
  const { db, call } = workerTracker(t);
  const files = [], reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      const count = files.push(file.name);
      if (count === 3) return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 60 } }, { status: 429 });
      if (count === 4) return Response.json({ ok: false, error_code: 403 }, { status: 403 });
      return documentReceipt(file, 100 + count);
    }
    assert.ok(url.pathname.endsWith('/sendMessage'));
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 200 + reports.length, chat: { id: 1 } } });
  };
  const command = (message_id, text = '/export') => call('/update', { message: {
    message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  const state = id => db.prepare('SELECT value FROM settings WHERE key=?').get('telegram_export:1:' + id)?.value;
  await command(40);
  await assert.rejects(command(41), /HTTP 429/u);
  assert.deepEqual([state(40), state(41)], ['1', 'archive-deferred']);
  await command(42, '/sync');
  assert.match(reports.at(-1), /\(#41\): تأجّل الطلب قبل إرسال الأرشيف[^\n]+حتى نحو 2026-12-13 14:01/u);
  assert.doesNotMatch(reports.at(-1), /تأكّد إرسال الملفّين|تُعاد المحاولة تلقائيًا/u);
  assert.equal(files.length, 3);
  wall += 60_000;
  await assert.rejects(command(41), /HTTP 403/u);
  assert.equal(state(41), 'archive-rejected');
  assert.deepEqual(await (await command(41)).json(), { ok: true, exported: true });
  assert.equal(state(41), '1');
  assert.deepEqual(files.slice(3), ['أرشيف الرسائل.xlsx', 'أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
});

test('the deferred Excel status keeps only the immediately prior partial delivery in view', async t => {
  const { db, call } = workerTracker(t);
  const saved = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  for (const [key, value] of [
    ['telegram_export:1:41', '1'], ['telegram_export:1:42', 'tracking-unconfirmed'],
    ['telegram_export:1:43', 'archive-deferred'], ['telegram_export:1:50x', 'tracking-unconfirmed'],
    ['telegram_export:1:0', 'tracking-unconfirmed'], ['telegram_export:1:9007199254740992', 'archive-deferred'],
    ['telegram_export:2:52', 'tracking-unconfirmed'],
  ]) saved.run(key, value);
  const reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    assert.ok(url.pathname.endsWith('/sendMessage'));
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 300 + reports.length, chat: { id: 1 } } });
  };
  const report = message_id => call('/update', { message: {
    message_id, text: '/sync', from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  const snapshot = () => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'telegram_export:*' ORDER BY key").all();
  const before = snapshot();
  await report(46);
  assert.match(reports.at(-1), /\(#43\): تأجّل الطلب قبل إرسال الأرشيف[^\n]*\nطلب Excel السابق \(#42\): تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
  assert.doesNotMatch(reports.at(-1), /#41\b|#52\b|#50x|9007199254740992|تأكّد إرسال الملفّين/u);
  assert.deepEqual(snapshot(), before);
  saved.run('telegram_export:1:43', '1');
  await report(47);
  assert.match(reports.at(-1), /\(#43\): تأكّد إرسال الملفّين/u);
  assert.doesNotMatch(reports.at(-1), /طلب Excel السابق|#42\b/u);
});

test('an unreadable saved Excel receipt blocks only replay of its own request', async t => {
  const { db, call } = workerTracker(t);
  const save = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
  const cases = [[41, 'archive:fixture-invalid'], [42, ''], [43, 'synthetic damaged value']];
  const files = [], reports = [];
  fixtureFetch = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.hostname, 'api.telegram.org');
    if (url.pathname.endsWith('/sendDocument')) {
      const file = options.body.get('document');
      files.push(file.name);
      return documentReceipt(file, 100 + files.length);
    }
    assert.ok(url.pathname.endsWith('/sendMessage'));
    reports.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: { message_id: 200 + reports.length, chat: { id: 1 } } });
  };
  const command = (message_id, text = '/export') => call('/update', { message: {
    message_id, text, from: { id: 1 }, chat: { id: 1, type: 'private' },
  } });
  const state = id => db.prepare('SELECT value FROM settings WHERE key=?').get('telegram_export:1:' + id)?.value;
  for (const [id, value] of cases) {
    save.run('telegram_export:1:' + id, value);
    assert.deepEqual(await (await command(id)).json(), { ok: true, exported: false, unconfirmed: true });
    assert.equal(state(id), value);
  }
  await command(44, '/sync');
  assert.match(reports.at(-1), /\(#43\): تعذّر قراءة تأكيد الإرسال/u);
  assert.match(reports.at(-1), /لن يُعاد إرسال الملفّين من هذا الطلب/u);
  assert.doesNotMatch(reports.at(-1), /fixture-invalid|synthetic damaged value/u);
  assert.deepEqual(files, []);
  assert.deepEqual(await (await command(45)).json(), { ok: true, exported: true });
  assert.deepEqual(files, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  for (const [id, value] of cases) assert.equal(state(id), value);
});

test('Worker declines the private n8n-only missing KPI report without external work', async t => {
  const { call, db } = workerTracker(t);
  const replies=[];
  fixtureFetch=async(address,options)=>{
    const url=new URL(address);
    assert.equal(url.hostname,'api.telegram.org');
    assert.match(url.pathname,/\/sendMessage$/u);
    replies.push(JSON.parse(options.body));
    return Response.json({ok:true,result:{message_id:101,chat:{id:1}}});
  };
  db.prepare("INSERT INTO settings(key,value) VALUES ('export_pending','1')").run();
  const run=(from=1,type='private')=>call('/update',{message:{
    message_id:93,text:'/kpimissing ٢٠٢٧-٠١ id a',from:{id:from},chat:{id:1,type},
  }});
  await run(2);
  await run(1,'group');
  assert.deepEqual(replies,[]);
  await run();
  await run();
  assert.equal(replies.length,1);
  assert.match(replies[0].text,/عرض التقييمات بلا ملف شهر في Google Sheets متاح في n8n فقط/u);
  assert.equal(replies[0].reply_parameters.message_id,93);
  const unplaced=()=>call('/update',{message:{message_id:94,text:'/kpiunplaced id a',from:{id:1},chat:{id:1,type:'private'}}});
  await unplaced();
  await unplaced();
  assert.equal(replies.length,2);
  assert.match(replies[1].text,/عرض تقييمات Google Sheets التي لم يُحدَّد شهرها متاح في n8n فقط/u);
  assert.equal(replies[1].reply_parameters.message_id,94);
  const planDates=()=>call('/update',{message:{message_id:95,text:'/plandates id a',from:{id:1},chat:{id:1,type:'private'}}});
  await planDates();
  await planDates();
  assert.equal(replies.length,3);
  assert.match(replies[2].text,/عرض تكليفات خطة Google Sheets التي لم يُحدَّد شهرها متاح في n8n فقط/u);
  assert.equal(replies[2].reply_parameters.message_id,95);
  const timing=()=>call('/update',{message:{message_id:96,text:'/plantiming 2027-01 id a',from:{id:1},chat:{id:1,type:'private'}}});
  await timing();await timing();
  assert.equal(replies.length,4);
  assert.match(replies[3].text,/عرض توقيت تسليم تكليفات خطة Google Sheets متاح في n8n فقط/u);
  assert.equal(replies[3].reply_parameters.message_id,96);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n,0);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value,'1');
});
