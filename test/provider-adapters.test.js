'use strict';
const completedUpload = body => ({ statusCode: 200, body });
const oneDriveFolder = { id: 'synthetic-folder', folder: {}, parentReference: { driveId: 'synthetic-drive' } };
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openDb, markDirty } = require('../src/db');
const { run } = require('../src/runtime');
const { googleSheetsApi, oneDriveUpload } = require('../nodes/TrainerTracking.node');
const { ProviderRequestError } = require('../src/provider-errors');

test('authenticated adapter failures keep operation and HTTP status without retaining request or response details', async () => {
  const fixture = 'synthetic-secret-request-details';
  const context = { helpers: { async httpRequestWithAuthentication(_credential, options) {
    throw Object.assign(new Error(fixture), {
      response: { status: options.method === 'GET' ? 403 : options.method === 'PUT' ? 503 : fixture, body: fixture },
      request: { body: options.body, headers: { authorization: fixture } },
    });
  } } };
  const safe = (message, status) => error => {
    assert.equal(error.message, message);
    assert.equal(error.status, status);
    assert.equal(error.cause, undefined);
    assert.equal(error.request, undefined);
    assert.equal(error.response, undefined);
    assert.doesNotMatch(error.stack, new RegExp(fixture));
    return true;
  };
  const sheets = googleSheetsApi(context);
  await assert.rejects(sheets.read(fixture), safe('Google Sheets read: HTTP 403', 403));
  await assert.rejects(sheets.write(fixture, [fixture]), error => {
    assert.equal(error.message, 'Google Sheets write: missing or invalid confirmation');
    assert.doesNotMatch(error.stack, new RegExp(fixture));
    assert.equal(error.cause, undefined);
    return true;
  });
  await assert.rejects(oneDriveUpload(context)('synthetic.xlsx', Buffer.from(fixture), { driveId: 'synthetic-drive', folderId: 'synthetic-folder' }), safe('OneDrive upload: HTTP 503', 503));
});

test('successful adapters preserve the Sheets payload and upload the original workbook', async () => {
  const calls = [];
  const sample = { spreadsheetId: 'synthetic-file', sheets: [] };
  const receipt = { spreadsheetId: 'synthetic-file', replies: [{}] };
  const book = Buffer.from('synthetic workbook');
  const context = { helpers: { async httpRequestWithAuthentication(credential, options) {
    calls.push({ credential, ...options });
    if (credential === 'microsoftOAuth2Api' && options.method === 'GET') return { statusCode: 200, body: oneDriveFolder };
    return options.method === 'PUT' ? completedUpload(Buffer.from('{"id":"synthetic-drive-item"}'))
      : { statusCode: 200, body: options.method === 'POST' ? receipt : sample };
  } } };
  const sheets = googleSheetsApi(context);
  assert.deepEqual(await sheets.read('synthetic-file'), sample);
  const requests = [{ updateCells: {} }];
  assert.deepEqual(await sheets.write('synthetic-file', requests), receipt);
  const upload = oneDriveUpload(context);
  await upload('اختبار.xlsx', book, await upload.resolveDestination());
  assert.deepEqual(calls.map(({ credential, method }) => [credential, method]), [
    ['googleSheetsOAuth2Api', 'GET'], ['googleSheetsOAuth2Api', 'POST'], ['microsoftOAuth2Api', 'GET'], ['microsoftOAuth2Api', 'PUT'],
  ]);
  assert.equal(calls[3].body, book);
  assert.match(decodeURIComponent(calls[2].url), /\/me\/drive\/root:\/متابعة المدربين\?\$select=/u);
  assert.deepEqual(new URL(calls[2].url).searchParams.get('$select').split(',').sort(),
    ['deleted', 'file', 'folder', 'id', 'package', 'parentReference', 'remoteItem'].sort());
  assert.match(decodeURIComponent(calls[3].url), /\/drives\/synthetic-drive\/items\/synthetic-folder:\/اختبار\.xlsx:\/content$/u);
  assert.deepEqual(calls[1].body, { requests });
  assert.ok(calls.slice(0, 2).every(call => call.disableFollowRedirect === true && call.returnFullResponse === true));
  assert.match(calls[0].qs.fields, /^spreadsheetId,/u);
});

test('Google Sheets never follows authenticated redirects or trusts a non-final response body', async () => {
  const id = 'synthetic-file', requests = [{ updateCells: {} }];
  const observed = [];
  let status = 307, throws = true;
  const api = googleSheetsApi({ helpers: { async httpRequestWithAuthentication(credential, options) {
    assert.equal(credential, 'googleSheetsOAuth2Api');
    assert.equal(options.disableFollowRedirect, true);
    assert.equal(options.returnFullResponse, true);
    const url = new URL(options.url);
    assert.equal(url.hostname, 'sheets.googleapis.com');
    observed.push([options.method, url.pathname]);
    if (throws) throw { response: { status, headers: { location: 'https://synthetic-private-redirect.invalid/unused' } } };
    const body = options.method === 'GET' ? { spreadsheetId: id, sheets: [] } : { spreadsheetId: id, replies: [{}] };
    return { statusCode: status, body, headers: { location: 'https://synthetic-private-redirect.invalid/unused' } };
  } } });
  for (const code of [302, 307, 308]) {
    status = code;
    await assert.rejects(api.read(id), /Google Sheets read: request failed/u);
    await assert.rejects(api.write(id, requests), error => error.message === 'Google Sheets write: missing or invalid confirmation' &&
      !/synthetic-private-redirect/u.test(error.stack));
  }
  throws = false;
  for (const code of [202, 206, 307, 308, undefined]) {
    status = code;
    await assert.rejects(api.read(id), /spreadsheet identity could not be verified/u);
    await assert.rejects(api.write(id, requests), /Google Sheets write: missing or invalid confirmation/u);
  }
  status = 200;
  assert.equal((await api.read(id)).spreadsheetId, id);
  assert.equal((await api.write(id, requests)).spreadsheetId, id);
  assert.equal(observed.length, 18);
  assert.ok(observed.every(([method, path]) => path === '/v4/spreadsheets/' + id + (method === 'POST' ? ':batchUpdate' : '')));
});

function setup(t, trainers, api, clock) {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-provider-status-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const messages = [];
  const opts = { filename, trainers, config: { chatId: 7, coordinatorId: 7 }, now: new Date('2026-01-15T12:00:00.000Z'), clock,
    api: { ...api, async send(text) { messages.push(text); } },
  };
  const report = async message_id => {
    await run({ ...opts, update: { message: {
      message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
    } } });
    return messages.at(-1);
  };
  return { filename, report, tick: () => run(opts) };
}

test('Google Sheets write confirmation must match the spreadsheet and acknowledge every request', async () => {
  const spreadsheetId = 'synthetic-file';
  const requests = [{ updateCells: {} }, { setDataValidation: {} }];
  let receipt;
  const api = googleSheetsApi({ helpers: { async httpRequestWithAuthentication() { return { statusCode: 200, body: receipt }; } } });
  for (const invalid of [undefined, { spreadsheetId: 'different-file', replies: [{}, {}] },
    { spreadsheetId, replies: [{}] }, { spreadsheetId, replies: [{}, null] }]) {
    receipt = invalid;
    await assert.rejects(api.write(spreadsheetId, requests), /Google Sheets write: missing or invalid confirmation/u);
  }
  receipt = { spreadsheetId, replies: [{}, {}] };
  assert.deepEqual(await api.write(spreadsheetId, requests), receipt);
});

test('a malformed OneDrive receipt leaves only the unconfirmed workbook pending', async t => {
  const wall = Date.parse('2026-01-15T12:00:00Z');
  const uploads = [];
  let unconfirmed = true;
  const { filename, report, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_credential, { url, method }) {
      if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
      const file = decodeURIComponent(url.split('/').at(-2).replace(/:$/u, ''));
      uploads.push(file);
      if (file.startsWith('أرشيف')) return completedUpload({ id: 'synthetic-private-archive-id' });
      if (unconfirmed) return completedUpload('<html>synthetic-private-proxy-response</html>');
      return completedUpload(JSON.stringify({ id: 'synthetic-private-tracking-id' }));
    } } }),
  }, () => wall);
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }

  await assert.rejects(tick(), error => {
    assert.equal(error.message, 'OneDrive upload: missing or invalid confirmation');
    assert.doesNotMatch(error.stack, /synthetic-private/u);
    return true;
  });
  const pending = await report(30);
  assert.match(pending, /لا يوجد رفع مؤكّد للملفّين بعد/u);
  assert.match(pending, /ملف المتابعة: لم يصل تأكيد الرفع/u);
  assert.doesNotMatch(pending, /synthetic-private/u);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  unconfirmed = false;
  await tick();
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);
  assert.match(await report(31), /آخر رفع مؤكّد للملفّين: 2026-01-15 14:00/u);
});

test('OneDrive does not confirm a workbook when its receipt names a different file or byte count', async t => {
  const wall = Date.parse('2026-01-15T12:00:00Z');
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const uploads = [];
  const { filename, report, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_credential, { url, body, method }) {
      if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
      const file = decodeURIComponent(url.split('/').at(-2).replace(/:$/u, ''));
      uploads.push(file);
      const receipt = { id: 'synthetic-upload-item', name: file.normalize('NFD').toUpperCase(), size: body.byteLength };
      if (uploads.length === 2) receipt.name = 'synthetic-private-other.xlsx';
      if (uploads.length === 3) receipt.size--;
      return completedUpload(receipt);
    } } }),
  }, () => wall);
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }

  for (const id of [30, 31]) {
    await assert.rejects(tick(), error => {
      assert.equal(error.message, 'OneDrive upload: missing or invalid confirmation');
      assert.doesNotMatch(error.stack, /synthetic-private/u);
      return true;
    });
    const pending = await report(id);
    assert.match(pending, /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
    assert.match(pending, /ملف المتابعة: لم يصل تأكيد الرفع/u);
    assert.doesNotMatch(pending, /synthetic-private/u);
  }
  await tick();
  await tick();
  assert.deepEqual(uploads, [archive, tracking, tracking, tracking]);
  assert.match(await report(32), /آخر رفع مؤكّد للملفّين: 2026-01-15 14:00/u);
});

test('/sync distinguishes access, missing file and rate limit errors from Google without exposing request data', async t => {
  let status = 403;
  const sheet = 'synthetic-private-file';
  const { filename, report, tick } = setup(t, [{ id: 'a', name: 'أحمد', google_sheets: { '2026-01': sheet } }], {
    sheets: googleSheetsApi({ helpers: { async httpRequestWithAuthentication() {
      throw Object.assign(new Error('synthetic failure'), { response: { status } });
    } } }),
  });
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
      INSERT INTO messages(message_key, original_text, received_at, trainer_id, type, review)
      VALUES ('fixture:1','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-15T10:00:00.000Z','a','note','recorded');`);
  } finally { db.close(); }
  for (const [code, hint] of [[401, /أعد ربط اعتماد Google Sheets OAuth2/u],
    [403, /تعذّرت قراءة الملف[^\n]+مشاركة الملف مع حساب Google المتصل/u],
    [404, /راجع معرّف ملف/u], [429, /حدّ الطلبات/u]]) {
    status = code;
    await assert.rejects(tick(), new RegExp(`Google Sheets read: HTTP ${code}`));
    const text = await report(code);
    assert.match(text, hint);
    assert.match(text, new RegExp(`HTTP ${code}`));
    assert.doesNotMatch(text, /synthetic/u);
  }
});

for (const [status, format] of [[429, 'seconds'], [503, 'seconds'], [503, 'date']]) test(`OneDrive waits for Retry-After (HTTP ${status}, ${format}) before retrying just the failed workbook`, async t => {
  const start = Date.parse('2026-01-15T12:00:00Z');
  let wall = start;
  let rejected = true;
  const uploads = [];
  const { filename, report, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_credential, { url, method }) {
      if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
      const file = decodeURIComponent(url.split('/').at(-2).replace(/:$/u, ''));
      uploads.push(file);
      if (rejected && file.startsWith('متابعة')) {
        // The wait starts when the response arrives, not when the tick began.
        wall += 5000;
        throw Object.assign(new Error('sensitive header details'), {
          response: { status, headers: { 'Retry-After': format === 'date'
            ? new Date(start + 125000).toUTCString() : '120', authorization: 'sensitive' } },
        });
      }
      return completedUpload({ id: 'synthetic-drive-item' });
    } } }),
  }, () => wall);
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  await assert.rejects(tick(), new RegExp(`OneDrive upload: HTTP ${status}`, 'u'));
  rejected = false;
  wall = start + 124999;
  await tick();
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  const waiting = await report(10);
  assert.match(waiting, /مؤجّل حتى نحو 2026-01-15 14:03/u);
  if (status === 503) assert.match(waiting, /OneDrive غير متاح مؤقّتًا[^\n]+HTTP 503/u);
  assert.doesNotMatch(waiting, /sensitive/u);
  wall = start + 125000;
  await tick();
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);
  assert.doesNotMatch(await report(11), /HTTP (?:429|503)|مؤجّل/u);
});

test('a Retry-After date is retained only for retryable statuses and valid GMT dates', () => {
  const valid = new Date('2026-02-28T12:00:00.000Z').toUTCString();
  assert.equal(new ProviderRequestError('fixture', 503, valid).retryAfterAt, Date.parse(valid));
  assert.equal(new ProviderRequestError('fixture', 403, valid).retryAfterAt, null);
  assert.equal(new ProviderRequestError('fixture', 503, 'Mon, 30 Feb 2026 12:00:00 GMT').retryAfterAt, null);
  assert.equal(new ProviderRequestError('fixture', 503, '2026-02-28').retryAfterAt, null);
});

test('/sync keeps the OneDrive issue tied to the failed snapshot and retries only its tracking file', async t => {
  let wall = Date.parse('2026-01-15T12:00:00Z');
  let failure = 403;
  const uploads = [];
  const { filename, report, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_credential, { url, method }) {
      if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
      const file = decodeURIComponent(url.split('/').at(-2).replace(/:$/u, ''));
      uploads.push(file);
      if (file.startsWith('متابعة') && failure) {
        throw Object.assign(new Error('synthetic detail'), {
          statusCode: failure, headers: { 'retry-after': 'synthetic invalid delay' },
        });
      }
      return completedUpload({ id: 'synthetic-drive-item' });
    } } }),
  }, () => wall);
  const mark = () => { const db = openDb(filename); try { markDirty(db); } finally { db.close(); } };
  mark();
  await assert.rejects(tick(), /OneDrive upload: HTTP 403/u);
  const text = await report(1);
  assert.match(text, /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
  assert.match(text, /ملف المتابعة: راجع صلاحية حساب Microsoft.+HTTP 403/u);
  assert.doesNotMatch(text, /synthetic/u);
  failure = 0;
  await tick();
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);
  assert.doesNotMatch(await report(2), /HTTP 403|بانتظار الرفع/u);

  mark();
  failure = 429;
  await assert.rejects(tick(), /OneDrive upload: HTTP 429/u);
  assert.match(await report(3), /حدّ الطلبات/u);
  mark();
  const exportState = () => {
    const db = openDb(filename);
    try { return db.prepare("SELECT * FROM settings WHERE key GLOB 'export_*' ORDER BY key").all(); }
    finally { db.close(); }
  };
  const beforeReport = exportState(), previous = uploads.length;
  const newSnapshot = await report(4);
  assert.match(newSnapshot, /الأرشيف المرفوع مطابق؛ ملف المتابعة بانتظار الرفع/u);
  assert.doesNotMatch(newSnapshot, /HTTP 429|synthetic/u);
  assert.match(newSnapshot, /الرفع مؤجّل/u);
  assert.equal(uploads.length, previous, '/sync must not run the upload while it is waiting');
  assert.deepEqual(exportState(), beforeReport, 'checking the archive does not advance its receipt');
  wall += 59_999;
  await tick();
  assert.equal(uploads.length, previous);
  wall++;
  await assert.rejects(tick(), /OneDrive upload: HTTP 429/u);
  assert.deepEqual(uploads.slice(previous), ['متابعة التكليفات.xlsx'], 'the newer snapshot has the same confirmed archive');
  const retry = await report(5);
  assert.match(retry, /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
  assert.match(retry, /ملف المتابعة: بلغ الرفع حدّ الطلبات.+HTTP 429/u);
  failure = 0;
  wall += 119_999;
  await tick();
  assert.equal(uploads.length, previous + 1);
  wall++;
  await tick();
  assert.deepEqual(uploads.slice(previous + 1), ['متابعة التكليفات.xlsx']);
});

test('/sync points to the OneDrive folder when the first file cannot be uploaded', async t => {
  const files = [];
  const { filename, report, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_credential, { url, method }) {
      if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
      files.push(decodeURIComponent(url.split('/').at(-2).replace(/:$/u, '')));
      throw Object.assign(new Error('synthetic endpoint'), { response: { status: 404 } });
    } } }),
  });
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  await assert.rejects(tick(), /OneDrive upload: HTTP 404/u);
  assert.match(await report(1), /ملف الأرشيف: تحقّق من وجود مجلد.+HTTP 404/u);
  assert.deepEqual(files, ['أرشيف الرسائل.xlsx']);
});

test('n8n skips all Graph writes after folder change and resumes only tracking in the original folder', async t => {
  const writes = [];
  let folder = oneDriveFolder, lookups = 0, rejectTracking = true, statusCode = 200;
  const { filename, report, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(credential, { url, method }) {
      assert.equal(credential, 'microsoftOAuth2Api');
      const path = decodeURIComponent(new URL(url).pathname);
      if (method === 'GET') {
        lookups++;
        assert.equal(path, '/v1.0/me/drive/root:/متابعة المدربين');
        return { statusCode, body: folder };
      }
      assert.equal(method, 'PUT');
      assert.match(path, /^\/v1\.0\/drives\/synthetic-drive\/items\/synthetic-folder:\//u);
      writes.push(path.split('/').at(-2).replace(/:$/u, ''));
      if (rejectTracking && writes.at(-1).startsWith('متابعة')) throw { statusCode: 403 };
      return completedUpload({ id: 'synthetic-item' });
    } } }),
  });
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  await assert.rejects(tick(), /HTTP 403/u);

  folder = { ...oneDriveFolder, id: 'private-recreated-folder' };
  await assert.rejects(tick(), /OneDrive destination changed/u);
  const mismatch = await report(401);
  assert.match(mismatch, /تغيّر حساب OneDrive أو مجلد الرفع/u);
  assert.match(mismatch, /تأكيد الأرشيف يخصّ الوجهة الأصلية فقط؛ ملف المتابعة معلّق/u);
  assert.doesNotMatch(mismatch, /^رُفع الأرشيف؛/mu);
  assert.doesNotMatch(mismatch, /private-recreated-folder|synthetic-folder|synthetic-drive/u);
  assert.equal(lookups, 2, '/sync must not read OneDrive');
  assert.deepEqual(writes, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);

  const checkpoint = () => {
    const db = openDb(filename);
    try { return ['export_pending', 'export_archive_uploaded', 'export_archive_snapshot', 'export_onedrive_destination']
      .map(key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value); }
    finally { db.close(); }
  };
  const saved = checkpoint();
  assert.ok(saved.every(Boolean));
  folder = oneDriveFolder;
  for (const status of [202, 206]) {
    statusCode = status;
    await assert.rejects(tick(), /OneDrive destination could not be verified/u);
    assert.deepEqual(checkpoint(), saved);
    assert.deepEqual(writes, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  }
  statusCode = 200;
  for (const facet of ['file', 'deleted', 'package', 'remoteItem', 'error']) {
    folder = { ...oneDriveFolder, [facet]: { synthetic: 'private fixture facet' } };
    await assert.rejects(tick(), /OneDrive destination could not be verified/u);
    assert.deepEqual(checkpoint(), saved);
    assert.deepEqual(writes, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  }
  const unverified = await report(403);
  assert.match(unverified, /تعذّر التحقّق من وجهة OneDrive.+لم يُرفع أي ملف في هذه المحاولة/u);
  assert.doesNotMatch(unverified, /private fixture facet|synthetic-folder|آخر رفع مؤكّد للملفّين:/u);
  folder = { ...oneDriveFolder, file: null, deleted: null, package: null, remoteItem: null, error: null };
  rejectTracking = false;
  await tick();
  assert.deepEqual(writes, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);
  assert.doesNotMatch(await report(402), /تغيّر حساب OneDrive/u);
});

test('n8n retains the confirmed destination between completed OneDrive export generations', async t => {
  let folder = oneDriveFolder;
  const writes = [];
  const { filename, tick, report } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_, { url, method }) {
      if (method === 'GET') return { statusCode: 200, body: folder };
      writes.push(decodeURIComponent(new URL(url).pathname));
      return completedUpload({ id: 'synthetic-item' });
    } } }),
  });
  const db = openDb(filename);
  t.after(() => db.close());
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  markDirty(db);
  await tick();
  assert.equal(writes.length, 2);
  const last = get('export_onedrive_last_destination'), success = get('export_last_success');
  assert.deepEqual(JSON.parse(last), { driveId: 'synthetic-drive', folderId: 'synthetic-folder' });
  assert.equal(get('export_onedrive_destination'), undefined);
  markDirty(db);
  const queued = get('export_pending');
  for (const replacement of [
    { ...oneDriveFolder, parentReference: { driveId: 'different-private-drive' } },
    { ...oneDriveFolder, id: 'different-private-folder' },
  ]) {
    folder = replacement;
    await assert.rejects(tick(), /OneDrive destination changed/u);
    assert.equal(writes.length, 2);
    assert.equal(get('export_pending'), queued);
    assert.equal(get('export_onedrive_last_destination'), last);
    assert.equal(get('export_last_success'), success);
    assert.equal(get('export_onedrive_destination'), undefined);
  }
  const text = await report(404);
  assert.match(text, /تغيّر حساب OneDrive أو مجلد الرفع/u);
  assert.doesNotMatch(text, /different-private|synthetic-drive|synthetic-folder/u);
  folder = oneDriveFolder;
  await tick();
  assert.equal(writes.length, 4);
  assert.ok(writes.every(path => path.startsWith('/v1.0/drives/synthetic-drive/items/synthetic-folder:/')));
  assert.equal(get('export_pending'), undefined);
  assert.equal(get('export_onedrive_last_destination'), last);
});

test('n8n /sync exposes an old unbound partial export before attempting any provider request', async t => {
  const writes = [], archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  let lookups = 0, denied = true;
  const upload = oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_, { url, method }) {
    if (method === 'GET') { lookups++; return { statusCode: 200, body: oneDriveFolder }; }
    const name = decodeURIComponent(new URL(url).pathname).split('/').at(-2).replace(/:$/u, '');
    writes.push(name);
    if (denied && name === tracking) throw { statusCode: 403 };
    return completedUpload({ id: 'synthetic-item' });
  } } }, { ONEDRIVE_EXPECTED_DRIVE_ID: 'synthetic-drive', ONEDRIVE_EXPECTED_FOLDER_ID: 'synthetic-folder' });
  const { filename, tick, report } = setup(t, [], { upload });
  const db = openDb(filename);
  t.after(() => db.close());
  markDirty(db);
  await assert.rejects(tick(), /HTTP 403/u);
  // Older databases may have a confirmed archive but no saved destination.
  db.exec("DELETE FROM settings WHERE key='export_onedrive_destination'");
  const state = () => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'export_*' ORDER BY key").all();
  const before = state();
  const initial = await report(411);
  assert.match(initial, /وجهة محاولة الرفع السابقة غير محفوظة.+لا يكفي ربط الحساب الحالي أو إعداد الوجهة المتوقّعة/u);
  assert.match(initial, /التأكيد يخصّ محاولة بلا وجهة محفوظة، فلا يمكن استئناف الرفع تلقائيًا/u);
  assert.doesNotMatch(initial, /synthetic-drive|synthetic-folder|سيُتحقّق من الحساب والمجلد قبل الرفع/u);
  assert.deepEqual(state(), before);
  assert.equal(lookups, 1);
  assert.deepEqual(writes, [archive, tracking]);
  denied = false;
  await assert.rejects(tick(), /destination was not recorded for the prior attempt/u);
  const persisted = await report(412);
  assert.equal((persisted.match(/وجهة محاولة الرفع السابقة غير محفوظة/gu) ?? []).length, 1);
  assert.equal(lookups, 1);
  assert.deepEqual(writes, [archive, tracking]);
  // Authentication failure alone does not prove a prior file request began.
  const generation = db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value;
  db.exec("DELETE FROM settings WHERE key IN ('export_archive_uploaded','export_archive_snapshot','export_onedrive_destination_issue','export_last_issue')");
  db.prepare("INSERT INTO settings(key,value) VALUES('export_last_issue',?)")
    .run(JSON.stringify({ generation, file: 'archive', status: 403, stage: 'auth' }));
  const auth = await report(413);
  assert.doesNotMatch(auth, /وجهة محاولة الرفع السابقة غير محفوظة/u);
  assert.match(auth, /تعذّر تجديد اتصال Microsoft قبل بدء رفع الملف/u);
  assert.equal(lookups, 1);
});

test('n8n legacy completed exports require a verified explicit original destination', async t => {
  let settings = {}, folder = oneDriveFolder, lookups = 0;
  const writes = [];
  const helper = { helpers: { async httpRequestWithAuthentication(_, { url, method }) {
    if (method === 'GET') { lookups++; return { statusCode: 200, body: folder }; }
    writes.push(decodeURIComponent(new URL(url).pathname));
    return completedUpload({ id: 'synthetic-item' });
  } } };
  // Recreate the adapter each scheduled attempt, as the node does.
  const upload = Object.assign((...args) => oneDriveUpload(helper, settings)(...args), {
    resolveDestination: () => oneDriveUpload(helper, settings).resolveDestination(),
  });
  Object.defineProperty(upload, 'expectedDestination', { get: () => oneDriveUpload(helper, settings).expectedDestination });
  const { filename, tick, report } = setup(t, [], { upload });
  const db = openDb(filename);
  t.after(() => db.close());
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const earlier = '2026-01-14T12:00:00Z';
  db.prepare("INSERT INTO settings(key,value) VALUES('export_last_success',?)").run(earlier);
  markDirty(db);
  const pending = get('export_pending');
  await assert.rejects(tick(), /last successful destination was not recorded/u);
  assert.equal(lookups, 0);
  assert.match(await report(405), /وقت آخر رفع قديم لا يثبت هوية وجهة OneDrive/u);
  settings = { ONEDRIVE_EXPECTED_DRIVE_ID: 'synthetic-drive' };
  const state = () => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'export_*' ORDER BY key").all();
  const beforeInvalid = state();
  const preflight = await report(407);
  assert.match(preflight, /إعداد وجهة OneDrive المتوقّعة غير مكتمل أو غير صالح/u);
  assert.doesNotMatch(preflight, /synthetic-drive|synthetic-folder/u);
  assert.deepEqual(state(), beforeInvalid);
  assert.equal(lookups, 0);
  await assert.rejects(tick(), /expected destination configuration is invalid/u);
  assert.equal(lookups, 0);
  settings = { ...settings, ONEDRIVE_EXPECTED_FOLDER_ID: 'synthetic-folder' };
  const beforeAwaiting = state();
  const awaiting = await report(408);
  assert.match(awaiting, /الإعداد محدّد؛ ينتظر التحقّق من المجلد عبر OneDrive/u);
  assert.doesNotMatch(awaiting, /إعداد وجهة OneDrive المتوقّعة غير مكتمل|واضبط ONEDRIVE_EXPECTED/u);
  assert.deepEqual(state(), beforeAwaiting);
  assert.equal(lookups, 0);
  folder = { ...oneDriveFolder, id: 'private-different-folder' };
  await assert.rejects(tick(), /expected destination does not match/u);
  assert.equal(lookups, 1);
  assert.deepEqual(writes, []);
  assert.equal(get('export_pending'), pending);
  assert.equal(get('export_last_success'), earlier);
  assert.equal(get('export_onedrive_last_destination'), undefined);
  assert.equal(get('export_onedrive_destination'), undefined);
  folder = oneDriveFolder;
  await tick();
  assert.equal(writes.length, 2);
  assert.equal(get('export_pending'), undefined);
  assert.ok(get('export_onedrive_last_destination'));
  const matched = await report(406);
  assert.doesNotMatch(matched, /وقت آخر رفع قديم لا يثبت/u);
  assert.match(matched, /يطابق الوجهة المحفوظة محليًا؛ لا يثبت ذلك اتصال الحساب الحالي/u);
  settings = { ...settings, ONEDRIVE_EXPECTED_FOLDER_ID: 'private-different-folder' };
  markDirty(db);
  const beforeMismatch = state();
  const mismatch = await report(409);
  assert.match(mismatch, /إعداد وجهة OneDrive المتوقّعة يتعارض مع الوجهة المحفوظة/u);
  assert.doesNotMatch(mismatch, /private-different-folder|synthetic-drive|synthetic-folder/u);
  assert.deepEqual(state(), beforeMismatch);
  assert.equal(lookups, 2);
  await assert.rejects(tick(), /expected destination does not match/u);
  assert.equal(writes.length, 2);
  assert.equal(lookups, 2);
});

test('n8n rejects missing or malformed folder metadata before either OneDrive PUT', async () => {
  let metadata;
  const upload = oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_, options) {
    assert.equal(options.method, 'GET');
    return { statusCode: 200, body: metadata };
  } } });
  for (const invalid of [null, { ...oneDriveFolder, folder: null },
    { ...oneDriveFolder, org: 'fixture', id: '../different' }, { ...oneDriveFolder, remoteItem: {} },
    { ...oneDriveFolder, file: {} }, { ...oneDriveFolder, deleted: {} },
    { ...oneDriveFolder, package: {} }, { ...oneDriveFolder, parentReference: {} },
    { ...oneDriveFolder, error: { message: 'private fixture error' } }]) {
    metadata = invalid;
    assert.equal(await upload.resolveDestination(), null);
  }
});

test('n8n never pins a new export to an incomplete or contradictory folder response', async t => {
  let folder = oneDriveFolder, statusCode = 202;
  const writes = [];
  const { filename, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_, { url, method }) {
      if (method === 'GET') return { statusCode, body: folder };
      writes.push(decodeURIComponent(new URL(url).pathname).split('/').at(-2).replace(/:$/u, ''));
      return completedUpload({ id: 'synthetic-item' });
    } } }),
  });
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  for (const status of [202, 206, undefined]) {
    statusCode = status;
    await assert.rejects(tick(), /OneDrive destination could not be verified/u);
  }
  statusCode = 200;
  folder = { ...oneDriveFolder, deleted: {} };
  await assert.rejects(tick(), /OneDrive destination could not be verified/u);
  folder = { ...oneDriveFolder, error: { message: 'private fixture error' } };
  await assert.rejects(tick(), /OneDrive destination could not be verified/u);
  const pending = openDb(filename);
  try {
    const get = key => pending.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    assert.ok(get('export_pending'));
    assert.equal(get('export_onedrive_destination'), undefined);
    assert.equal(get('export_archive_uploaded'), undefined);
  } finally { pending.close(); }
  assert.deepEqual(writes, []);
  folder = oneDriveFolder;
  await tick();
  assert.deepEqual(writes, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
});

for (const status of [429, 503]) test(`a folder lookup HTTP ${status} pauses OneDrive before writes, without asking to reconnect`, async t => {
  const start = Date.parse('2026-01-15T12:00:00Z');
  let wall = start, lookups = 0, lookupLimited = false, trackingRejected = true;
  const writes = [];
  const { filename, report, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_, { url, method }) {
      if (method === 'GET') {
        lookups++;
        if (lookupLimited) throw Object.assign(new Error('private lookup response'), {
          response: { status, headers: { 'Retry-After': status === 429 ? '120' : new Date(start + 120000).toUTCString() } },
        });
        return { statusCode: 200, body: oneDriveFolder };
      }
      assert.equal(method, 'PUT');
      writes.push(decodeURIComponent(url.split('/').at(-2).replace(/:$/u, '')));
      if (trackingRejected && writes.at(-1).startsWith('متابعة')) throw { statusCode: 403 };
      return completedUpload({ id: 'synthetic-item' });
    } } }),
  }, () => wall);
  const initialWrites = ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx'];
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  await assert.rejects(tick(), /OneDrive upload: HTTP 403/u);
  lookupLimited = true;
  await assert.rejects(tick(), new RegExp(`OneDrive folder lookup: HTTP ${status}`));
  const read = () => {
    const saved = openDb(filename);
    try { return saved.prepare("SELECT key,value FROM settings WHERE key GLOB 'export_*' ORDER BY key").all(); }
    finally { saved.close(); }
  };
  const held = read();
  const diagnostic = await report(600);
  assert.match(diagnostic, new RegExp(`فحص مجلد OneDrive.{0,140}لم يبدأ رفع أي ملف.{0,30}HTTP ${status}`, 'u'));
  assert.match(diagnostic, /الرفع مؤجّل حتى نحو 2026-01-15 14:02/u);
  assert.doesNotMatch(diagnostic, /راجع ربط الحساب|private lookup|synthetic-drive|HTTP 403/u);
  assert.deepEqual(read(), held, '/sync must not modify the queue or status');
  assert.ok(held.some(row => row.key === 'export_archive_snapshot'));
  assert.ok(held.some(row => row.key === 'export_onedrive_destination'));
  assert.deepEqual(writes, initialWrites);
  assert.equal(lookups, 2);
  wall += 119999;
  lookupLimited = false;
  trackingRejected = false;
  await tick();
  assert.deepEqual(writes, initialWrites);
  assert.equal(lookups, 2);
  wall++;
  await tick();
  assert.equal(lookups, 3);
  assert.deepEqual(writes, [...initialWrites, 'متابعة التكليفات.xlsx']);
  assert.doesNotMatch(await report(601), /فحص مجلد OneDrive|الرفع مؤجّل/u);
});

test('/sync reports actual folder permission and missing-folder errors without claiming an upload started', async t => {
  let status = 401, lookups = 0;
  const { filename, report, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_, { method }) {
      assert.equal(method, 'GET');
      lookups++;
      return { statusCode: status, body: 'private fixture response' };
    } } }),
  });
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  for (const [code, expected] of [[401, /راجع صلاحية الحساب لقراءة المجلد/u],
    [403, /راجع صلاحية الحساب لقراءة المجلد/u], [404, /لم يُعثر على مجلد «متابعة المدربين»/u]]) {
    status = code;
    await assert.rejects(tick(), new RegExp(`OneDrive folder lookup: HTTP ${code}`));
    const diagnostic = await report(code);
    assert.match(diagnostic, expected);
    assert.match(diagnostic, new RegExp(`لم يبدأ رفع أي ملف.{0,55}HTTP ${code}`, 'u'));
    assert.doesNotMatch(diagnostic, /private fixture response|حدّ الطلبات|الرفع مؤجّل|صلاحية حساب Microsoft للكتابة/u);
  }
  assert.equal(lookups, 3);
});

for (const mismatch of ['archive drive', 'tracking folder']) test(`rejects a Graph receipt identifying a different ${mismatch}`, async t => {
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const writes = [];
  let contradict = true;
  const { filename, report, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_, { url, method }) {
      if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
      assert.equal(method, 'PUT');
      assert.match(decodeURIComponent(new URL(url).pathname), /^\/v1\.0\/drives\/synthetic-drive\/items\/synthetic-folder:\//u);
      const name = decodeURIComponent(url.split('/').at(-2).replace(/:$/u, ''));
      writes.push(name);
      let parentReference = { driveId: 'synthetic-drive', id: 'synthetic-folder' };
      if (contradict && mismatch === 'archive drive' && name === archive) parentReference.driveId = 'other-private-drive';
      if (contradict && mismatch === 'tracking folder' && name === tracking) parentReference.id = 'other-private-folder';
      return completedUpload({ id: 'synthetic-uploaded-item', name, parentReference });
    } } }),
  });
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  await assert.rejects(tick(), /OneDrive upload: missing or invalid confirmation/u);
  const text = await report(701);
  assert.match(text, /لا يوجد رفع مؤكّد للملفّين بعد/u);
  assert.match(text, new RegExp(`ملف ${mismatch.startsWith('archive') ? 'الأرشيف' : 'المتابعة'}: لم يصل تأكيد الرفع`, 'u'));
  assert.doesNotMatch(text, /other-private|synthetic-drive|synthetic-folder/u);
  assert.deepEqual(writes, mismatch.startsWith('archive') ? [archive] : [archive, tracking]);
  contradict = false;
  await tick();
  assert.deepEqual(writes, mismatch.startsWith('archive') ? [archive, archive, tracking] : [archive, tracking, tracking]);
  assert.match(await report(702), /آخر رفع مؤكّد للملفّين:/u);
});

test('n8n OneDrive rejects non-file receipts and retries only the unconfirmed workbook', async t => {
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const writes = [];
  let facets = {};
  const { filename, tick, report } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_, { url, method }) {
      if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
      const name = decodeURIComponent(new URL(url).pathname).split('/').at(-2).replace(/:$/u, '');
      writes.push(name);
      return completedUpload({ id: 'synthetic-item', name,
        ...(name === tracking ? facets : { file: {} }) });
    } } }),
  });
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  const invalid = [{ folder: {} }, { remoteItem: {} }, { deleted: {} }, { package: {} },
    { file: [] }, { file: 'private synthetic facet' }, { file: {}, deleted: {} },
    { error: { message: 'private synthetic facet' } }];
  for (const receipt of invalid) {
    facets = receipt;
    await assert.rejects(tick(), error => error.message === 'OneDrive upload: missing or invalid confirmation' &&
      !/private synthetic facet/u.test(error.stack));
  }
  assert.deepEqual(writes, [archive, ...invalid.map(() => tracking)]);
  const held = await report(709);
  assert.match(held, /ملف المتابعة: لم يصل تأكيد الرفع/u);
  assert.doesNotMatch(held, /private synthetic facet|آخر رفع مؤكّد للملفّين:/u);
  facets = { file: {}, folder: null, remoteItem: null, deleted: null, package: null, error: null };
  await tick();
  assert.deepEqual(writes, [archive, ...invalid.map(() => tracking), tracking]);
  assert.match(await report(710), /آخر رفع مؤكّد للملفّين:/u);
});

for (const lostFile of ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']) test(`statusless n8n OneDrive failure leaves ${lostFile} unconfirmed`, async t => {
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const writes = [];
  let lookupFails = false, loseFile = true, lookups = 0;
  const { filename, report, tick } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_, { url, method }) {
      if (method === 'GET') {
        lookups++;
        if (lookupFails) throw Error('private synthetic lookup error');
        return { statusCode: 200, body: oneDriveFolder };
      }
      assert.equal(method, 'PUT');
      const file = decodeURIComponent(new URL(url).pathname).split('/').at(-2).replace(/:$/u, '');
      writes.push(file);
      if (loseFile && file === lostFile) throw new TypeError('private synthetic upload error');
      return completedUpload({ id: 'synthetic-file' });
    } } }),
  });
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  lookupFails = true;
  await assert.rejects(tick(), error =>
    error.message === 'OneDrive folder lookup: request failed' && !/private synthetic lookup error/u.test(error.stack));
  const waitingForArchive = /ينتظر تأكيد رفع الأرشيف/u;
  const unresolvedDestination = await report(610);
  assert.match(unresolvedDestination, /تعذّر التحقّق من وجهة OneDrive/u);
  assert.doesNotMatch(unresolvedDestination, waitingForArchive);
  assert.deepEqual(writes, []);
  lookupFails = false;
  await assert.rejects(tick(), error =>
    error.message === 'OneDrive upload: missing or invalid confirmation' && !/private synthetic upload error/u.test(error.stack));
  const diagnostic = await report(611);
  assert.match(diagnostic, lostFile === archive ? /ملف الأرشيف: لم يصل تأكيد الرفع/u : /ملف المتابعة: لم يصل تأكيد الرفع/u);
  assert.doesNotMatch(diagnostic, /private synthetic|آخر رفع مؤكّد للملفّين:/u);
  if (lostFile === archive) assert.match(diagnostic, waitingForArchive);
  else assert.doesNotMatch(diagnostic, waitingForArchive);
  assert.equal(lookups, 2);
  assert.deepEqual(writes, lostFile === archive ? [archive] : [archive, tracking]);
  loseFile = false;
  await tick();
  assert.deepEqual(writes, lostFile === archive ? [archive, archive, tracking] : [archive, tracking, tracking]);
  const recovered = await report(612);
  assert.match(recovered, /آخر رفع مؤكّد للملفّين:/u);
  assert.doesNotMatch(recovered, waitingForArchive);
});

test('the n8n OneDrive adapter opts out of redirects for folder lookup and upload', async t => {
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const writes = [], requestOptions = [];
  let redirectLookup = true, redirectTracking = true, lookupCount = 0;
  const { filename, tick, report } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(credential, options) {
      assert.equal(credential, 'microsoftOAuth2Api');
      requestOptions.push([options.method, options.disableFollowRedirect]);
      const url = new URL(options.url);
      assert.equal(url.hostname, 'graph.microsoft.com');
      const redirected = () => {
        throw { response: { status: 307, headers: { location: 'https://synthetic-one-drive-redirect.invalid/never-used' } } };
      };
      if (options.method === 'GET') {
        lookupCount++;
        if (redirectLookup) return redirected();
        return { statusCode: 200, body: oneDriveFolder };
      }
      assert.equal(options.method, 'PUT');
      const name = decodeURIComponent(url.pathname).split('/').at(-2).replace(/:$/u, '');
      writes.push(name);
      if (redirectTracking && name === tracking) return redirected();
      return completedUpload({ id: 'synthetic-uploaded-item' });
    } } }),
  });
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  await assert.rejects(tick(), /OneDrive folder lookup: request failed/u);
  assert.deepEqual(writes, []);
  assert.deepEqual(requestOptions, [['GET', true]]);
  assert.match(await report(801), /تعذّر التحقّق من وجهة OneDrive/u);
  redirectLookup = false;
  await assert.rejects(tick(), /OneDrive upload: missing or invalid confirmation/u);
  assert.deepEqual(writes, [archive, tracking]);
  const held = await report(802);
  assert.match(held, /ملف المتابعة: لم يصل تأكيد الرفع/u);
  assert.doesNotMatch(held, /synthetic-one-drive-redirect|آخر رفع مؤكّد للملفّين:/u);
  assert.equal(lookupCount, 2, '/sync must not repeat the lookup');
  redirectTracking = false;
  await tick();
  assert.deepEqual(writes, [archive, tracking, tracking]);
  assert.deepEqual(requestOptions, [['GET', true], ['GET', true], ['PUT', true], ['PUT', true], ['GET', true], ['PUT', true]]);
  assert.match(await report(803), /آخر رفع مؤكّد للملفّين:/u);
});

test('a queued n8n OneDrive response is unconfirmed until a completed workbook receipt', async t => {
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const writes = [], modes = [];
  let deferred = true;
  const { filename, tick, report } = setup(t, [], {
    upload: oneDriveUpload({ helpers: { async httpRequestWithAuthentication(_, options) {
      if (options.method === 'GET') {
        assert.equal(options.returnFullResponse, true);
        return { statusCode: 200, body: oneDriveFolder };
      }
      assert.equal(options.method, 'PUT');
      modes.push(options.returnFullResponse);
      const name = decodeURIComponent(new URL(options.url).pathname).split('/').at(-2).replace(/:$/u, '');
      writes.push(name);
      const body = { id: 'synthetic-item', name, parentReference: { driveId: 'synthetic-drive', id: 'synthetic-folder' } };
      return options.returnFullResponse ? {
        statusCode: name === tracking && deferred ? 202 : name === archive ? 201 : 200,
        body,
      } : body;
    } } }),
  });
  const db = openDb(filename);
  try { markDirty(db); } finally { db.close(); }
  await assert.rejects(tick(), /OneDrive upload: missing or invalid confirmation/u);
  assert.deepEqual(writes, [archive, tracking]);
  assert.deepEqual(modes, [true, true]);
  const held = await report(851);
  assert.match(held, /ملف المتابعة: لم يصل تأكيد الرفع/u);
  assert.doesNotMatch(held, /synthetic-item|آخر رفع مؤكّد للملفّين:/u);
  deferred = false;
  await tick();
  assert.deepEqual(writes, [archive, tracking, tracking]);
  assert.match(await report(852), /آخر رفع مؤكّد للملفّين:/u);
});
