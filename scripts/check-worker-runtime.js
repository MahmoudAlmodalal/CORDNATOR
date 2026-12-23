'use strict';

const assert = require('node:assert/strict');
const { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { performance } = require('node:perf_hooks');
const { selectDeliveryScenarios } = require('./worker-delivery-fixtures');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { sqlCalendarInstant } = require('../src/sql-timestamps');
const { formatDeadline, shiftDay, calendarMidnight } = require('../src/dates');
const { pendingOutcomeMigrationKey } = require('../src/db');
const { awaitingIntake } = require('../src/archive');
const { archiveFingerprint } = require('../src/archive-export');
const { archiveWorkbookTextCount } = require('./archive-workbook-probe');

const legacyDeadlineIndexes = ['unsent_reminders_calendar', 'reminder_receipts_by_id',
  'reminder_receipts_by_trainer', 'open_tasks_by_deadline'];
const probeBadDate = '2020-01-15';
const probeBadDraft = '{synthetic-private-due-draft';

function findDisposableTracker(disposableDir, taskIds) {
  // Only inspect the fresh scratch storage for this probe, with workerd stopped.
  const candidates = readdirSync(disposableDir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.sqlite')).map(entry => join(entry.parentPath, entry.name));
  const matches = candidates.filter(filename => {
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tasks'").get()
        && db.prepare('SELECT id FROM tasks ORDER BY id').all().map(row => row.id).join(',') === taskIds.join(',');
    } finally { db.close(); }
  });
  assert.equal(matches.length, 1, 'expected one disposable tracker store with the probe tasks');
  return matches[0];
}

function seedLegacyDeadlines(disposableDir) {
  const filename = findDisposableTracker(disposableDir, [501, 502, 508]);
  const db = new DatabaseSync(filename);
  const previousDeadline = column => `CASE WHEN substr(${column}, 1, 5) <> '0000-' THEN ${sqlCalendarInstant(column)} END`;
  const due = previousDeadline('due_at'), last = previousDeadline('last_reminder_for');
  const open = "status IN ('waiting', 'following')";
  const unsent = `${open} AND ${last} IS NOT ${due}`;
  const unreadable = `${unsent} AND ${due} IS NOT NULL AND last_reminder_for IS NOT NULL AND ${last} IS NULL`;
  try {
    // Reproduce the previous index expressions on this synthetic archive only.
    db.exec(`BEGIN;
      ${legacyDeadlineIndexes.map(index => `DROP INDEX ${index}_v3;`).join('\n')}
      DROP INDEX trainer_recorded_notes_by_id;
      CREATE INDEX unsent_reminders_calendar_v2 ON tasks(${due},id) WHERE ${unsent};
      CREATE INDEX reminder_receipts_by_id_v2 ON tasks(id,trainer_id) WHERE ${unreadable};
      CREATE INDEX reminder_receipts_by_trainer_v2 ON tasks(trainer_id,id) WHERE ${unreadable};
      CREATE INDEX open_tasks_by_deadline_v2 ON tasks(${due},id) WHERE ${open};
      UPDATE tasks SET due_at='${probeBadDate}' WHERE id IN (501,508);
      UPDATE tasks SET due_draft='${probeBadDraft}' WHERE id IN (501,502);
      UPDATE messages SET draft='{}' WHERE id=501;
      COMMIT;`);
  } finally { db.close(); }
  return filename;
}

async function check(bundle, tooling, deliveryShard, deliveryScenarios) {
  assert.ok(bundle && tooling, 'Expected a bundled Worker file and Wrangler tool directory');
  const { Miniflare } = require(resolve(tooling, 'node_modules/miniflare'));
  const { unstable_readConfig } = require(resolve(tooling, 'node_modules/wrangler'));
  const config = unstable_readConfig({ config: 'wrangler.jsonc' });
  const contents = readFileSync(bundle, 'utf8');
  const dataDir = mkdtempSync(join(tmpdir(), 'cordnator-worker-state-'));
  const name = 'local-tracker';
  const token = 'synthetic-smoke-fixture';
  const sends = [];
  const edits = [];
  const answers = [];
  const downloads = [];
  const reminderAttempts = [];
  let stateDir = dataDir;
  let reminderOutcome = null;
  let reminderRetrySeconds = null;
  let recoveryNoticeOutcome = null;
  const reportPageOutcomes = new Map();
  let trackingFailure = null;
  let redirectText = false, redirectDocument = false, telegramRedirectsFollowed = 0;
  let nonfinalText = false, nonfinalDocument = false;
  let setupWebhookOutcome = null, setupWebhookRequests = 0;
  const telegramRedirectFixture = 'https://telegram-redirect.invalid/unused';
  let gatewayFile = null;
  let opaqueExcelReceipt = null;
  let rejectNextArchive = false;
  let rejectNextCard = false;
  let rejectNextAnswer = false;
  let rejectNextEdit = false;
  let missingEditCardId = null;
  let unexpectedPreviewUploads = 0;
  let throttleMicrosoftToken = false;
  let oneDriveProbe = null;
  const graphFixtureToken = 'synthetic-graph-probe';
  const graphRedirectFixture = 'https://onedrive-redirect.invalid/unused';
  let rangeNoticeWithoutReceipt = null;
  let tapSequence = 0;
  const bindings = Object.fromEntries(Object.entries({
    TELEGRAM_BOT_TOKEN: 'synthetic',
    TELEGRAM_WEBHOOK_SECRET: token,
    COORDINATOR_TELEGRAM_ID: '7',
    TRAINERS_JSON: JSON.stringify([{ id: 'a', name: 'أحمد', alias: 'أحمد', telegram_id: '22' }]),
  }).map(([key, value]) => [key, { type: 'json', value }]));
  let runtime;
  let workerStarts = 0;
  const started = performance.now();
  let runningPhase;
  let runningDeliveryCase;
  const finishPhase = (outcome = 'completed') => {
    if (!runningPhase) return;
    const elapsed = performance.now() - runningPhase.started;
    console.log('Worker smoke phase ' + outcome + ': ' + runningPhase.name + ' · ' +
      (elapsed / 1000).toFixed(1) + 's · worker starts: ' + (workerStarts - runningPhase.workerStarts));
    runningPhase = undefined;
  };
  const beginPhase = name => {
    finishPhase();
    const time = performance.now();
    runningPhase = { name, started: time, workerStarts };
    console.log('Worker smoke phase started: ' + name + ' · total ' + ((time - started) / 1000).toFixed(1) + 's');
  };
  beginPhase('startup, cards and reminders');
  try {
    const createRuntime = (override = {}, fixedClock) => new Miniflare({
      host: '127.0.0.1', port: 0, cf: false, enableDevRegistry: false,
      telemetry: { enabled: false }, resourcePersistencePath: stateDir,
      workers: [{
        config: {
          name,
          compatibilityDate: config.compatibility_date,
          compatibilityFlags: config.compatibility_flags,
          manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents:
            // Pin the wall clock only in a disposable isolate for boundary checks.
            fixedClock === undefined ? contents : `Date.now = () => ${Number(fixedClock)};\n${contents}` } } },
          exports: { TrainerTrackerDO: { type: 'durable-object', storage: 'sqlite', state: 'created' } },
          env: { ...bindings, ...override, TRACKER: { type: 'durable-object', worker: name, exportName: 'TrainerTrackerDO' } },
        },
        dev: { outboundService: { type: 'fetcher', async handler(request) {
          // Never pass an outbound request through to a provider.
          const url = new URL(request.url);
          if (request.url === telegramRedirectFixture) {
            telegramRedirectsFollowed++;
            return new Response(null, { status: 418 });
          }
          // Only the isolated restart probe may reach these synthetic Graph branches.
          if (url.hostname === 'login.microsoftonline.com' && oneDriveProbe) {
            if (url.pathname === '/synthetic-signin-redirect') {
              oneDriveProbe.signInRedirectsFollowed = (oneDriveProbe.signInRedirectsFollowed ?? 0) + 1;
              return new Response(null, { status: 418 });
            }
            assert.equal(request.method, 'POST');
            if (oneDriveProbe.redirectSignIn) {
              return new Response('synthetic sign-in response', {
                status: 302, headers: { Location: '/synthetic-signin-redirect' },
              });
            }
            return Response.json(oneDriveProbe.signInBody ?? { access_token: graphFixtureToken, token_type: 'Bearer' },
              { status: oneDriveProbe.signInStatus ?? 200 });
          }
          if (request.url === graphRedirectFixture && oneDriveProbe) {
            oneDriveProbe.redirectsFollowed++;
            return new Response(null, { status: 418 });
          }
          if (url.hostname === 'graph.microsoft.com' && oneDriveProbe) {
            assert.equal(request.headers.get('authorization'), 'Bearer ' + graphFixtureToken);
            const path = decodeURIComponent(url.pathname);
            if (request.method === 'GET') {
              assert.equal(path, '/v1.0/me/drive/root:/متابعة المدربين');
              oneDriveProbe.lookups++;
              assert.deepEqual(url.searchParams.get('$select').split(',').sort(),
                ['deleted', 'file', 'folder', 'id', 'package', 'parentReference', 'remoteItem'].sort());
              return Response.json({ id: 'fixture-folder', folder: {}, parentReference: { driveId: oneDriveProbe.drive },
                ...oneDriveProbe.folderFacets }, { status: oneDriveProbe.folderStatus ?? 200 });
            }
            assert.equal(request.method, 'PUT');
            assert.match(path, /^\/v1\.0\/drives\/fixture-original-drive\/items\/fixture-folder:\//u);
            const file = path.split('/').at(-2).replace(/:$/u, '');
            const bytes = Buffer.from(await request.arrayBuffer());
            assert.equal(bytes.readUInt32LE(0), 0x04034b50);
            assert.match(request.headers.get('content-type'), /^application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/u);
            oneDriveProbe.puts.push(file);
            if (file === 'أرشيف الرسائل.xlsx') oneDriveProbe.archivePayloads?.push(bytes);
            if (file === 'أرشيف الرسائل.xlsx' && oneDriveProbe.deferArchive) {
              oneDriveProbe.deferArchive = false;
              return Response.json({ id: 'synthetic-pending-archive' }, { status: 202 });
            }
            if (file === 'متابعة التكليفات.xlsx' && oneDriveProbe.trackingRetrySeconds) {
              const delay = oneDriveProbe.trackingRetrySeconds;
              oneDriveProbe.trackingRetrySeconds = null;
              return new Response('synthetic tracking throttle', { status: 429, headers: { 'Retry-After': String(delay) } });
            }
            if (file === 'متابعة التكليفات.xlsx' && oneDriveProbe.rejectTracking) {
              return new Response('synthetic tracking refusal', { status: 403 });
            }
            if (file === 'متابعة التكليفات.xlsx' && oneDriveProbe.redirectTracking) {
              return new Response(null, { status: 307, headers: { Location: graphRedirectFixture } });
            }
            return Response.json({ id: 'synthetic-drive-item', name: file, size: bytes.length,
              parentReference: { driveId: 'fixture-original-drive',
                id: oneDriveProbe.wrongReceipt ? 'fixture-wrong-folder' : 'fixture-folder' },
              ...(file === 'متابعة التكليفات.xlsx' ? oneDriveProbe.trackingFacets : {}) },
            { status: oneDriveProbe.deferTracking && file === 'متابعة التكليفات.xlsx' ? 202 : 201 });
          }
          if (url.hostname === 'login.microsoftonline.com') {
            unexpectedPreviewUploads++;
            return Response.json({ error: 'synthetic upload must remain queued' }, throttleMicrosoftToken
              ? { status: 429, headers: { 'Retry-After': '120' } } : { status: 503 });
          }
          assert.equal(url.hostname, 'api.telegram.org');
          if (url.pathname === '/botsynthetic/setWebhook') {
            assert.ok(setupWebhookOutcome);
            setupWebhookRequests++;
            assert.deepEqual(await request.json(), {
              url: 'https://worker.invalid/webhook', allowed_updates: ['message', 'callback_query'], secret_token: token,
            });
            if (setupWebhookOutcome === 'redirect') return Response.json({ ok: true, result: true, description: token },
              { status: 307, headers: { Location: telegramRedirectFixture } });
            if (setupWebhookOutcome === 'partial') return Response.json({ ok: true, result: true, description: token }, { status: 202 });
            if (setupWebhookOutcome === 'malformed') return new Response('synthetic private malformed response ' + token);
            if (setupWebhookOutcome === 'false') return Response.json({ ok: true, result: false, description: token });
            return Response.json({ ok: true, result: true, description: token });
          }
          if (url.pathname === '/botsynthetic/sendDocument') {
            const form = await request.formData();
            assert.equal(form.get('chat_id'), '7');
            const document = form.get('document');
            assert.equal(Buffer.from(await document.arrayBuffer()).readUInt32LE(0), 0x04034b50);
            downloads.push(document.name);
            if (redirectDocument && document.name === 'متابعة التكليفات.xlsx') {
              redirectDocument = false;
              return Response.json({ ok: false, error_code: 403 },
                { status: 308, headers: { Location: telegramRedirectFixture } });
            }
            if (document.name === 'أرشيف الرسائل.xlsx' && rejectNextArchive) {
              rejectNextArchive = false;
              return Response.json({ ok: false, error_code: 403 }, { status: 403 });
            }
            if (document.name === opaqueExcelReceipt) {
              opaqueExcelReceipt = null;
              return document.name === 'أرشيف الرسائل.xlsx'
                ? new Response(null, { status: 204 })
                : new Response('synthetic opaque success', { status: 200 });
            }
            if (document.name === gatewayFile) {
              gatewayFile = null;
              return new Response('synthetic gateway interruption', { status: 502 });
            }
            const failure = document.name === 'متابعة التكليفات.xlsx' ? trackingFailure : null;
            if (failure) trackingFailure = null;
            if (failure === 'rate-limit') return Response.json({
              ok: false, error_code: 429, parameters: { retry_after: 300 },
            }, { status: 429 });
            if (failure === 'timeout') return Response.json({ ok: false, error_code: 408 }, { status: 408 });
            if (failure === 'rejected') return Response.json({ ok: false, error_code: 403 }, { status: 403 });
            if (failure === 'outage') return Response.json({ ok: false, error_code: 503 }, {
              status: 503, headers: { 'Retry-After': new Date(Date.now() + 240_000).toUTCString() },
            });
            const documentStatus = nonfinalDocument && document.name === 'متابعة التكليفات.xlsx' ? 206 : 200;
            if (documentStatus !== 200) nonfinalDocument = false;
            return Response.json({ ok: true, result: {
              message_id: 200 + downloads.length, chat: { id: 7 },
              document: { file_id: 'synthetic-file', file_unique_id: 'synthetic-unique',
                file_name: document.name, file_size: document.size - Number(failure === 'wrong-size') },
            } }, { status: documentStatus });
          }
          const message = await request.json();
          if (url.pathname === '/botsynthetic/answerCallbackQuery') {
            answers.push(message);
            if (rejectNextAnswer) {
              rejectNextAnswer = false;
              return Response.json({ ok: false, error_code: 502 }, { status: 502 });
            }
            return Response.json({ ok: true, result: true });
          }
          assert.equal(String(message.chat_id), '7');
          if (url.pathname === '/botsynthetic/editMessageText') {
            edits.push(message);
            if (message.message_id === missingEditCardId) {
              missingEditCardId = null;
              return Response.json({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }, { status: 400 });
            }
            if (rejectNextEdit) {
              rejectNextEdit = false;
              return Response.json({ ok: false, error_code: 503 }, { status: 503 });
            }
            return Response.json({ ok: true, result: { message_id: message.message_id, chat: { id: 7 } } });
          }
          assert.equal(url.pathname, '/botsynthetic/sendMessage');
          if (rejectNextCard && message.reply_markup) {
            rejectNextCard = false;
            return Response.json({ ok: false, error_code: 503 }, { status: 503 });
          }
          sends.push(message);
          if (nonfinalText) {
            nonfinalText = false;
            return Response.json({ ok: true, result: { message_id: 100 + sends.length, chat: { id: 7 } } }, { status: 202 });
          }
          if (redirectText) {
            redirectText = false;
            return Response.json({ ok: true, result: { message_id: 101, chat: { id: 7 } } },
              { status: 307, headers: { Location: telegramRedirectFixture } });
          }
          if (rangeNoticeWithoutReceipt != null && message.reply_parameters?.message_id === rangeNoticeWithoutReceipt) {
            assert.match(message.text, /ما انحفظ الموعد لأنه نطاق/u);
            rangeNoticeWithoutReceipt = null;
            return Response.json({ ok: true, result: { chat: { id: 7 } } });
          }
          const reportKey = reportPageOutcomes.has(message.text) ? message.text
            : message.text.split('\n').find(line => line.startsWith('• ') && reportPageOutcomes.has(line));
          if (reportKey) {
            const outcome = reportPageOutcomes.get(reportKey);
            reportPageOutcomes.delete(reportKey);
            if (outcome === 'rejected') return Response.json({ ok: false, error_code: 429 }, { status: 429 });
            if (outcome === 'missing-receipt') return Response.json({ ok: true, result: { chat: { id: 7 } } });
          }
          if (/^تعذّر استئناف هذا التقرير/u.test(message.text)) {
            const outcome = recoveryNoticeOutcome;
            recoveryNoticeOutcome = null;
            if (outcome === 'missing-receipt') return Response.json({ ok: true, result: { chat: { id: 7 } } });
            if (outcome === 'wrapped-timeout') return Response.json({ ok: false, error_code: 408 }, { status: 400 });
            if (outcome === 'rejected') return Response.json({ ok: false, error_code: 429 }, { status: 429 });
          }
          if (/^(?:فات موعد|حان موعد) تكليف /u.test(message.text)) {
            reminderAttempts.push(message);
            if (reminderRetrySeconds != null) {
              const retry_after = reminderRetrySeconds;
              reminderRetrySeconds = null;
              return Response.json({ ok: false, error_code: 429, parameters: { retry_after } }, { status: 429 });
            }
            const outcome = reminderOutcome;
            reminderOutcome = null;
            if (outcome === 'rejected') return Response.json({ ok: false, error_code: 403 }, { status: 403 });
            if (outcome === 'missing-receipt') return Response.json({ ok: true, result: { chat: { id: 7 } } });
            if (outcome === 'wrapped-timeout') return Response.json({ ok: false, error_code: 408 }, { status: 400 });
          }
          return Response.json({ ok: true, result: { message_id: 100 + sends.length, chat: { id: 7 } } });
        } } },
      }],
    });
    const boot = (override, fixedClock) => {
      const next = createRuntime(override, fixedClock);
      workerStarts += 1;
      return next;
    };
    const restart = async (override) => {
      await runtime.dispose();
      runtime = undefined;
      runtime = boot(override);
    };
    runtime = boot();
    const health = await runtime.dispatchFetch('https://worker.invalid/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).configured, true);
    const forward = {
      message_id: 1, text: 'يرجى إرسال تقرير الحضور بتاريخ 2027-01-15 الساعة ١٧ : ٣٠',
      date: 1797163200, forward_origin: { type: 'user', date: 1797163200, sender_user: { id: 22 } },
    };
    const postUpdate = payload => runtime.dispatchFetch('https://worker.invalid/webhook', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': token },
      body: JSON.stringify(payload),
    });
    const update = async (payload, expected = { ok: true }) => {
      const response = await postUpdate(payload);
      const body = await response.text();
      if (expected === null) {
        assert.equal(response.status, 500, body.slice(0, 500));
        return;
      }
      assert.equal(response.status, 200, body.slice(0, 500));
      assert.deepEqual(JSON.parse(body), expected);
    };
    const coordinatorMessage = message => ({ message: { chat: { id: 7, type: 'private' }, from: { id: 7 }, ...message } });
    const webhook = (message, expected) => update(coordinatorMessage(message), expected);
    const buttonTap = (message_id, data) => ({ callback_query: { id: `fixture-query-${++tapSequence}`, data, from: { id: 7 },
      message: { message_id, chat: { id: 7, type: 'private' } } } });
    const press = (message_id, data, expected) => update(buttonTap(message_id, data), expected);
    await webhook(forward);
    await webhook({ message_id: 2, text: '/pending ٢٠٢٧-٠١-١٥ #أحمد' });
    assert.equal(sends.length, 2);
    assert.match(sends[1].text, /تقرير الحضور[^\n]+2027-01-15 17:30[^\n]+\/task 1/u);
    assert.match(sends[1].text, /^عدد التكليفات المطابقة: 1$/mu);
    assert.equal(sends[1].reply_parameters?.message_id, 2);
    await webhook({ message_id: 3, text: '/sync' });
    assert.equal(sends.length, 3);
    assert.match(sends[2].text, /الرفع إلى OneDrive غير مفعّل.*\/export/u);
    assert.doesNotMatch(sends[2].text, /تأكّد رفع الأرشيف في محاولة سابقة/u);
    assert.doesNotMatch(sends[2].text, /بانتظار الرفع/u);
    const exportRequest = { message_id: 7, text: '/export' };
    await webhook(exportRequest, { ok: true, exported: true });
    const bothFiles = ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx'];
    assert.deepEqual(downloads, bothFiles);
    const partialExport = { message_id: 8, text: '/export' };
    trackingFailure = 'wrong-size';
    await webhook(partialExport, null);
    assert.deepEqual(downloads, [...bothFiles, ...bothFiles]);
    await restart();
    await webhook({ message_id: 4, text: '/pending ٢٠٢٧-٠١-١٥ #أحمد' });
    assert.equal(sends.length, 4);
    assert.match(sends[3].text, /تقرير الحضور[^\n]+\/task 1/u);
    await webhook(forward);
    assert.equal(sends.length, 4, 'an already delivered task card must not be sent again on replay');
    assert.equal(edits.length, 0, 'a replay does not need to edit the existing card either');
    await webhook({ message_id: 5, text: '/pending ٢٠٢٧-٠١-١٥ #أحمد' });
    assert.equal(sends.length, 5);
    const rows = sends[4].text.split('\n').filter(line => line.startsWith('• '));
    assert.equal(rows.length, 1);
    assert.match(rows[0], /تقرير الحضور[^\n]+\/task 1/u);
    assert.equal(sends[4].reply_parameters?.message_id, 5);
    await webhook({ message_id: 6, text: '/task ١' });
    assert.deepEqual(edits.map(edit => edit.message_id), [101], 'the saved card is still reachable after restart');
    assert.equal(sends.length, 6);
    assert.match(sends[5].text, /بطاقة التكليف #1/u);
    assert.equal(sends[5].reply_parameters?.message_id, 101);
    await webhook(exportRequest, { ok: true, exported: true });
    assert.deepEqual(downloads, [...bothFiles, ...bothFiles]);
    await webhook(partialExport, { ok: true, exported: false, unconfirmed: true });
    assert.deepEqual(downloads, [...bothFiles, ...bothFiles]);
    await webhook({ message_id: 9, text: '/pending رد مقترح #أحمد' });
    assert.match(sends.at(-1).text, /لا توجد تكليفات مفتوحة لها ردّ مقترح/u);
    assert.doesNotMatch(sends.at(-1).text, /عدد التكليفات المطابقة|الصفحة/u);
    const replyText = 'رفعت تقرير الحضور';
    rejectNextCard = true;
    const beforeReply = sends.length;
    await webhook({ ...forward, message_id: 10, text: replyText,
      date: forward.date + 60, forward_origin: { ...forward.forward_origin, date: forward.date + 60 } }, null);
    assert.equal(rejectNextCard, false, 'the synthetic gateway failed the reply-card request');
    assert.equal(sends.length, beforeReply);
    await restart();
    const beforeProposalList = edits.length;
    await webhook({ message_id: 11, text: '/pending رد مقترح #أحمد' });
    const proposalReport = sends.at(-1);
    assert.match(proposalReport.text,
      /تقرير الحضور[^\n]+بانتظار الرد[^\n]+لم يتأكّد وصول البطاقة؛ راجع المحادثة قبل فتحها من جديد · \/review 10 · #1/u);
    assert.ok(!proposalReport.text.includes(replyText));
    assert.match(proposalReport.text, /^عدد التكليفات المطابقة: 1$/mu);
    assert.doesNotMatch(proposalReport.text, /الصفحة/u);
    assert.equal(proposalReport.reply_parameters?.message_id, 11);
    assert.equal(sends.length, beforeReply + 1, 'the report did not recreate the missing card');
    const reviewList = { message_id: 9900015, text: '/pending مراجعة تسليم #أحمد' };
    await webhook(reviewList);
    assert.match(sends.at(-1).text, /قد تكون بطاقة الردّ #10 وصلت؛ راجع المحادثة قبل استخدام الأمر التالي\.\nلفتح البطاقة، انسخ الأمر كما هو:\n\/review 10$/mu);
    assert.ok(!sends.at(-1).text.includes(replyText));
    assert.equal(sends.length, beforeReply + 2, 'the review queue only sent the requested report');
    assert.equal(edits.length, beforeProposalList, 'the reply lists do not open a card');
    assert.deepEqual(downloads, [...bothFiles, ...bothFiles]);
    // This fixture knows no card was delivered on the failed attempt. Only
    // the explicit coordinator command is allowed to trigger a fresh send.
    const shortcut = { message_id: 9900011, text: proposalReport.text.match(/\/review 10/u)[0] };
    await webhook(shortcut);
    const replyCard = sends.at(-1), replyCardId = 100 + sends.length;
    assert.match(replyCard.text, /رفعت تقرير الحضور/u);
    await webhook(shortcut);
    assert.equal(sends.length, beforeReply + 3, 'the command replay did not send a second card');
    assert.equal(edits.length, beforeProposalList);
    await webhook({ message_id: 9900012, text: '/pending رد مقترح #أحمد' });
    assert.match(sends.at(-1).text, /بانتظار الرد[^\n]+ردّ مقترح بانتظار التأكيد · \/review 10 · #1/u);
    assert.doesNotMatch(sends.at(-1).text, /لم يتأكّد وصول البطاقة|لم تُرسل البطاقة|رفعت تقرير الحضور/u);
    await webhook({ ...reviewList, message_id: 9900016 });
    assert.match(sends.at(-1).text, /^\/review 10$/mu);
    assert.doesNotMatch(sends.at(-1).text, /قد تكون بطاقة الردّ #10 وصلت|لم يتأكّد وصول البطاقة/u);
    const knownShortcut = { ...shortcut, message_id: 9900013 };
    rejectNextEdit = true;
    await webhook(knownShortcut, null);
    await restart();
    await webhook({ message_id: 9900014, text: '/pending رد مقترح #أحمد' });
    assert.match(sends.at(-1).text, /ردّ مقترح بانتظار التأكيد · \/review 10 · #1/u);
    assert.doesNotMatch(sends.at(-1).text, /لم يتأكّد وصول البطاقة|لم تُرسل البطاقة/u);
    await webhook(knownShortcut);
    await webhook(knownShortcut);
    assert.deepEqual(edits.slice(beforeProposalList).map(edit => edit.message_id), [replyCardId, replyCardId]);
    assert.match(sends.at(-1).text, /بطاقة الردّ #10/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, replyCardId);
    assert.deepEqual(downloads, [...bothFiles, ...bothFiles], 'no report or reply shortcut triggered downloads');
    console.log('Local workerd retained an uncertain proposed reply card after restart, cleared its warning after an explicit successful open, and kept it clear after a failed edit.');
    await webhook({ ...forward, message_id: 12, text: 'يرجى إرسال تقرير الفرز التجريبي',
      forward_origin: { ...forward.forward_origin, sender_user: { id: 7 } } });
    const intakeCardId = 100 + sends.length;
    await webhook({ message_id: 13, text: '/pending فرز' });
    assert.match(sends.at(-1).text, /الرسائل بانتظار الفرز: 1[^]*رسالة #12[^\n]+تحديد المدرب/u);
    assert.doesNotMatch(sends.at(-1).text, /تقرير الفرز التجريبي/u);
    await webhook({ message_id: 14, text: '/intake ١٢' });
    assert.equal(edits.at(-1).message_id, intakeCardId);
    assert.match(sends.at(-1).text, /بطاقة الرسالة #12/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, intakeCardId);
    await webhook({ message_id: 15, text: '/pending فرز بعد ١٢' });
    assert.match(sends.at(-1).text, /لا توجد رسائل أخرى بعد هذا الرقم/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 15);
    await webhook({ message_id: 16, text: '/sync' });
    assert.match(sends.at(-1).text, /آخر طلب Excel مسجّل في Telegram \(#8\): تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
    assert.match(sends.at(-1).text, /رسائل بانتظار الفرز: 1[^\n]+\/pending فرز/u);
    assert.match(sends.at(-1).text, /ردود بانتظار تأكيد الربط: 1[^\n]+\/pending مراجعة/u);
    assert.doesNotMatch(sends.at(-1).text, /تقرير الفرز التجريبي|رفعت تقرير الحضور/u);
    await webhook({ message_id: 19, text: '/pending تصحيح' });
    assert.match(sends.at(-1).text, /لا توجد مسودّات تصحيح معلّقة/u);
    await webhook({ message_id: 20, text: '/correction ١٢' });
    assert.match(sends.at(-1).text, /لم أجد مسودّة تصحيح لهذا الرقم/u);
    const choose = replyCard.reply_markup.inline_keyboard.flat().find(button => button.text === 'اختيار تكليف آخر');
    assert.ok(choose);
    await press(replyCardId, choose.callback_data);
    const task = edits.at(-1).reply_markup.inline_keyboard.flat().find(button => button.text.startsWith('#1 '));
    assert.ok(task);
    await press(replyCardId, task.callback_data);
    await webhook({ message_id: 21, text: '/sync' });
    assert.match(sends.at(-1).text, /مسودّات تصحيح معلّقة: 1[^\n]+\/pending تصحيح/u);
    assert.doesNotMatch(sends.at(-1).text, /ردود بانتظار تأكيد الربط|رفعت تقرير الحضور/u);
    await webhook({ message_id: 22, text: '/correction ١٠' });
    assert.match(edits.at(-1).text, /راجِع التعديل ثم أكّده/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, replyCardId);
    assert.deepEqual(downloads, [...bothFiles, ...bothFiles], 'intake did not trigger downloads');
    rejectNextCard = true;
    await webhook({ ...forward, message_id: 26, text: 'أرسل التقرير الخاص بقائمة التسليم' }, null);
    const sentBeforeReport = sends.length;
    await webhook({ message_id: 27, text: '/pending بطاقات بلا تأكيد' });
    assert.equal(sends.length, sentBeforeReport + 1, 'viewing the queue must not resend cards');
    assert.match(sends.at(-1).text, /بطاقات جديدة بلا تأكيد وصول: 1/u);
    // A server error is not proof that Telegram never created the card.
    assert.match(sends.at(-1).text, /رسالة #26 · لم يتأكّد وصول البطاقة · \/task 26/u);
    assert.match(sends.at(-1).text, /قد تكون البطاقة وصلت؛ راجع المحادثة/u);
    assert.doesNotMatch(sends.at(-1).text, /رسالة #26 · لم تُرسل بعد/u);
    assert.doesNotMatch(sends.at(-1).text, /التقرير الخاص بقائمة التسليم/u);
    const recoverCard = { message_id: 28, text: '/card ٢٦' };
    await webhook(recoverCard);
    await webhook(recoverCard);
    assert.equal(sends.length, sentBeforeReport + 2, 'only the selected card is sent once');
    assert.match(sends.at(-1).text, /^رسالة #26 · تكليف/u);
    await webhook({ message_id: 29, text: '/pending بطاقات' });
    assert.doesNotMatch(sends.at(-1).text, /رسالة #26/u);
    console.log('Local workerd listed only unconfirmed card deliveries without resending cards.');
    await webhook({ ...forward, message_id: 32, text: 'أرسل تقرير الموعد التجريبي بكرا الساعة ٥' });
    await webhook({ message_id: 33, text: '/sync' });
    assert.match(sends.at(-1).text, /مواعيد بانتظار الاختيار: 1 · \/pending توضيح الموعد/u);
    assert.doesNotMatch(sends.at(-1).text, /تقرير الموعد التجريبي/u);
    await webhook({ message_id: 34, text: '/pending توضيح الموعد' });
    assert.match(sends.at(-1).text, /تقرير الموعد التجريبي[^\n]+\/task 32/u);
    // An explicitly blank binding must not behave like a missing binding.
    await restart({ TRAINERS_JSON: { type: 'json', value: '' } });
    await webhook({ message_id: 17, text: '/sync' });
    assert.match(sends.at(-1).text, /دليل المدربين في Cloudflare غير صالح[^\n]+TRAINERS_JSON/u);
    assert.match(sends.at(-1).text, /رسائل بانتظار الفرز: 1/u, 'an invalid new directory did not replace persisted work');
    assert.match(sends.at(-1).text, /مواعيد بانتظار الاختيار: 1/u, 'the deadline draft survives a Worker restart');
    await webhook({ message_id: 23, text: '/pending تصحيح #أحمد' });
    assert.match(sends.at(-1).text, /مسودّات التصحيح المعلّقة: 1 · المدرب المحفوظ: أحمد[^]*رسالة #10/u);
    await webhook({ message_id: 24, text: '/correction ١٠' });
    assert.match(edits.at(-1).text, /راجِع التعديل ثم أكّده/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, replyCardId);
    const apply = edits.at(-1).reply_markup.inline_keyboard.flat().find(button => button.text === 'تأكيد الربط والتعديل');
    assert.ok(apply);
    const heldTap = buttonTap(replyCardId, apply.callback_data);
    rejectNextAnswer = true;
    await update(heldTap, null);
    const heldNotice = answers.at(-1);
    assert.equal(heldNotice.callback_query_id, heldTap.callback_query.id);
    assert.match(heldNotice.text, /ما انحفظ اختيارك.*دليل المدرّبين.*\/sync/u);
    await webhook({ message_id: 25, text: '/pending تصحيح' });
    assert.match(sends.at(-1).text, /مسودّات التصحيح المعلّقة: 1[^]*رسالة #10/u);
    await webhook({ message_id: 18, text: '/export' }, null);
    assert.deepEqual(downloads, [...bothFiles, ...bothFiles], 'the invalid directory blocks exports');
    await restart();
    const beforeTapReplay = [edits.length, sends.length, downloads.length, answers.length];
    await update(heldTap);
    assert.deepEqual(answers.at(-1), heldNotice, 'a replay gets the notice, not the effect of pressing the button');
    assert.deepEqual([edits.length, sends.length, downloads.length, answers.length],
      [...beforeTapReplay.slice(0, 3), beforeTapReplay[3] + 1]);
    await webhook({ message_id: 35, text: '/pending تصحيح' });
    assert.match(sends.at(-1).text, /مسودّات التصحيح المعلّقة: 1[^]*رسالة #10/u);
    console.log('Local workerd rejected a blank trainer directory after restart, preserved drafts, and did not replay a held correction after repair.');
    const heldExport = { message_id: 30, text: '/export' };
    const downloadsBeforeHold = downloads.length;
    trackingFailure = 'rate-limit';
    await webhook(heldExport, null);
    assert.deepEqual(downloads.slice(downloadsBeforeHold), bothFiles);
    const checkDeferred = async message => {
      const response = await postUpdate(coordinatorMessage(message));
      assert.equal(response.status, 503, 'the export must not be confirmed before the Telegram retry delay expires');
      assert.deepEqual(await response.json(), { ok: false, exported: false, deferred: true });
      const seconds = Number(response.headers.get('Retry-After'));
      assert.ok(Number.isInteger(seconds) && seconds > 0 && seconds <= 300);
      assert.equal(downloads.length, downloadsBeforeHold + bothFiles.length);
      return seconds;
    };
    const reportHeldExport = async message_id => {
      await webhook({ message_id, text: '/sync' });
      const reply = sends.at(-1);
      assert.equal(reply.reply_parameters?.message_id, message_id);
      const line = reply.text.split('\n').find(text => text.includes('آخر طلب Excel'));
      assert.match(line, /\(#30\): تأكّد إرسال الأرشيف فقط[^\n]+طلبات Excel مؤجّلة حتى نحو \d{4}-\d\d-\d\d \d\d:\d\d بتوقيت القدس/u);
      assert.match(line, /إذا أعاد Telegram تسليم الطلب نفسه[^\n]+ما دام الأرشيف لم يتغيّر/u);
      assert.doesNotMatch(line, /تأكّد إرسال الملفّين|[a-f0-9]{64}/u);
      assert.deepEqual(downloads.slice(downloadsBeforeHold), bothFiles, '/sync must not retry either file');
      return line;
    };
    const beforeRestart = await checkDeferred(heldExport);
    const originalHeldReport = await reportHeldExport(36);
    const syncHelpRequest = { message_id: 38, text: '/help مزامنة' };
    const beforeSyncHelpEffects = [downloads.length, unexpectedPreviewUploads, reminderAttempts.length, edits.length];
    const syncHelpReply = async message => {
      const count = sends.length;
      await webhook(message);
      assert.equal(sends.length, count + 1);
      const reply = sends.at(-1);
      assert.equal(reply.reply_parameters?.message_id, message.message_id);
      assert.match(reply.text, /^دليل المزامنة · Cloudflare/u);
      assert.match(reply.text, /\/sync يعرض[^\n]+دون بدء مزامنة/u);
      assert.match(reply.text, /\/export يطلب إرسال ملفَّي Excel/u);
      assert.doesNotMatch(reply.text, /\/planpreview|\/planmissing/u);
      return reply.text;
    };
    const originalSyncHelp = await syncHelpReply(syncHelpRequest);
    const reviewHelp = { message_id: 9900050, text: '/help مراجعة' };
    const beforeReviewHelp = sends.length;
    await webhook(reviewHelp);
    assert.equal(sends.at(-1).reply_parameters?.message_id, reviewHelp.message_id);
    assert.match(sends.at(-1).text, /\/pending رد مقترح #أحمد/u);
    assert.match(sends.at(-1).text, /\/review ٤٢[^\n]+لا رقم التكليف[^\n]+\/task ٧/u);
    assert.match(sends.at(-1).text, /لم يتأكّد وصول البطاقة[^\n]+راجع المحادثة الخاصة/u);
    assert.match(sends.at(-1).text, /إيميل غلط[^\n]+متابعة، لا تسليم/u);
    assert.ok(sends.at(-1).text.length < 1000);
    await restart();
    const afterHelpRestart = sends.length;
    assert.equal(afterHelpRestart, beforeReviewHelp + 1);
    await webhook(syncHelpRequest);
    await webhook(reviewHelp);
    assert.equal(sends.length, afterHelpRestart, 'confirmed guide responses must not replay after restart');
    assert.equal(await syncHelpReply({ message_id: 39, text: '/help sync' }), originalSyncHelp);
    assert.deepEqual([downloads.length, unexpectedPreviewUploads, reminderAttempts.length, edits.length], beforeSyncHelpEffects,
      'reading or replaying either guide must not send workbooks, retry OneDrive, send reminders, or edit cards');
    assert.equal(await reportHeldExport(37), originalHeldReport, 'the saved Excel retry time must survive a restart');
    console.log('Local workerd did not replay the sync guide after restart or start the deferred export.');
    assert.ok(await checkDeferred(heldExport) <= beforeRestart, 'a restart must not extend the saved delay');
    await checkDeferred({ message_id: 31, text: 'إكسل' });
    await webhook(exportRequest, { ok: true, exported: true });
    assert.equal(downloads.length, downloadsBeforeHold + bothFiles.length,
      'the already delivered export stays complete and no workbook is sent during the delay');
    console.log('Local workerd /sync reported the same Excel retry time after restart without sending another file.');
    console.log('Local workerd restart kept the original task and card and resumed only its undelivered Excel file.');
    console.log('The proposed-reply task filter showed only the matching open task without exposing reply text.');
    console.log('Unassigned forwarded requests stayed discoverable through intake and their card could be reopened.');
    console.log('Private diagnostics and saved cards remained available with an invalid trainer directory, without exporting.');

    // Use fresh disposable storage so the export throttle above cannot
    // affect this reminder. The Worker itself is the unchanged bundle.
    stateDir = mkdtempSync(join(dataDir, 'reminder-probe-'));
    await restart();
    const datedRequest = {
      ...forward, message_id: 101,
      text: 'يرجى إرسال تقرير التذكير التجريبي بتاريخ 2020-01-15 الساعة ١٧ : ٣٠',
      date: 1579089600,
      forward_origin: { ...forward.forward_origin, date: 1579089600 },
    };
    await webhook(datedRequest);
    const reminderCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /رسالة #101 · تكليف/u);
    const tick = async expectedStatus => {
      const response = await runtime.dispatchFetch('https://worker.invalid/tick', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token },
      });
      assert.equal(response.status, expectedStatus, (await response.text()).slice(0, 500));
    };
    const status = async message_id => {
      await webhook({ message_id, text: '/sync' });
      return sends.at(-1).text;
    };
    const dueReminders = async message_id => {
      const before = [sends.length, reminderAttempts.length, edits.length, downloads.length, answers.length];
      await webhook({ message_id, text: '/pending تذكيرات' });
      assert.deepEqual([sends.length, reminderAttempts.length, edits.length, downloads.length, answers.length],
        [before[0] + 1, ...before.slice(1)], 'viewing the private list must only reply to the command');
      assert.equal(sends.at(-1).reply_parameters?.message_id, message_id);
      return sends.at(-1).text;
    };
    const possibleDelivery = /قد يكون التذكير وصل بلا تأكيد/u;
    reminderOutcome = 'rejected';
    await tick(500);
    assert.doesNotMatch(await status(102), /محاولات تذكير بلا تأكيد وصول/u,
      'workerd must clear the new marker on explicit rejection');
    const rejectedList = await dueReminders(107);
    assert.match(rejectedList, /2020-01-15 17:30[^\n]+\/task 101/u);
    assert.match(rejectedList, /^عدد التكليفات المطابقة: 1$/mu);
    assert.doesNotMatch(rejectedList, possibleDelivery);
    reminderOutcome = 'wrapped-timeout';
    await tick(500);
    assert.match(await status(103), /محاولات تذكير بلا تأكيد وصول: 1/u);
    const uncertainList = await dueReminders(108);
    assert.match(uncertainList, /2020-01-15 17:30[^\n]+قد يكون التذكير وصل بلا تأكيد · \/task 101/u);
    assert.equal(reminderAttempts.length, 2);
    await restart();
    assert.match(await status(104), /محاولات تذكير بلا تأكيد وصول: 1/u);
    const uncertainRow = text => text.split('\n').find(row => row.startsWith('• '));
    const restoredDueList = await dueReminders(109);
    assert.equal(uncertainRow(restoredDueList), uncertainRow(uncertainList));
    assert.match(restoredDueList, /^عدد التكليفات المطابقة: 1$/mu);
    await webhook({ message_id: 105, text: '/pending محاولات التذكير' });
    assert.match(sends.at(-1).text, /\/task 101 · أحمد · 2020-01-15 17:30/u);
    assert.doesNotMatch(sends.at(-1).text, /تقرير التذكير التجريبي/u);
    assert.equal(reminderAttempts.length, 2, 'viewing the restored report is not a delivery attempt');
    reminderOutcome = 'missing-receipt';
    await tick(500);
    assert.match(await status(111), /محاولات تذكير بلا تأكيد وصول: 1/u);
    await tick(200);
    assert.doesNotMatch(await status(106), /محاولات تذكير بلا تأكيد وصول/u);
    const confirmedList = await dueReminders(110);
    assert.match(confirmedList, /لا توجد تذكيرات مستحقة غير مؤكّدة/u);
    assert.doesNotMatch(confirmedList, /قد يكون التذكير وصل بلا تأكيد|\/task 101|عدد التكليفات المطابقة/u);
    await tick(200);
    assert.equal(reminderAttempts.length, 4, 'a confirmed retry is not repeated');
    assert.ok(reminderAttempts.every(reminder => reminder.reply_parameters?.message_id === reminderCard));
    console.log('Local workerd kept the uncertain reminder through restart and cleared it only after a confirmed retry.');
    console.log('Local workerd kept a wrapped Telegram timeout unconfirmed across restart without sending during read-only reporting.');
    console.log('The private due-reminder list marked possible delivery across restart and did not send a reminder.');

    stateDir = mkdtempSync(join(dataDir, 'unreadable-telegram-wait-probe-'));
    await restart();
    const heldReminderId = 116;
    await webhook({ ...datedRequest, message_id: heldReminderId });
    const heldReminderCard = 100 + sends.length;
    await runtime.dispose();
    runtime = undefined;
    const heldReminderFile = findDisposableTracker(stateDir, [heldReminderId]);
    const delayKey = 'scheduled_telegram_throttle';
    const rawDelay = 'synthetic invalid Telegram wait';
    const waitSeed = new DatabaseSync(heldReminderFile);
    const originalReminderDue = waitSeed.prepare('SELECT due_at FROM tasks WHERE id=?').get(heldReminderId).due_at;
    try { waitSeed.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(delayKey, rawDelay); }
    finally { waitSeed.close(); }
    runtime = boot();
    const beforeHeldWait = reminderAttempts.length;
    const unreadableDelayMessage = /تعذّر قراءة مهلة إعادة الإرسال المحفوظة في Telegram؛ أُوقف الإرسال التلقائي/u;
    const waitReport = await status(117);
    assert.match(waitReport, unreadableDelayMessage);
    assert.ok(!waitReport.includes(rawDelay));
    await tick(200);
    await restart();
    await tick(200);
    assert.equal(reminderAttempts.length, beforeHeldWait);
    assert.match(await status(118), unreadableDelayMessage);
    await runtime.dispose();
    runtime = undefined;
    const restoreWait = new DatabaseSync(heldReminderFile);
    try {
      assert.equal(restoreWait.prepare('SELECT value FROM settings WHERE key=?').get(delayKey).value, rawDelay);
      assert.equal(restoreWait.prepare('SELECT last_reminder_for FROM tasks WHERE id=?').get(heldReminderId).last_reminder_for, null);
      assert.equal(restoreWait.prepare('SELECT 1 FROM reminder_unconfirmed WHERE task_id=?').get(heldReminderId), undefined);
      restoreWait.prepare('UPDATE settings SET value=? WHERE key=?')
        .run(JSON.stringify({ until: Date.now() - 1000, attempts: 1 }), delayKey);
    } finally { restoreWait.close(); }
    runtime = boot();
    await tick(200);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeHeldWait + 1);
    assert.equal(reminderAttempts.at(-1).reply_parameters?.message_id, heldReminderCard);
    assert.doesNotMatch(await status(119), unreadableDelayMessage);
    await runtime.dispose();
    runtime = undefined;
    const resumedWait = new DatabaseSync(heldReminderFile, { readOnly: true });
    try {
      const task = resumedWait.prepare('SELECT due_at,last_reminder_for FROM tasks WHERE id=?').get(heldReminderId);
      assert.equal(task.due_at, originalReminderDue);
      assert.equal(task.last_reminder_for, originalReminderDue);
      assert.equal(resumedWait.prepare('SELECT 1 FROM settings WHERE key=?').get(delayKey), undefined);
    } finally { resumedWait.close(); }
    console.log('Local workerd preserved a reminder through an unreadable Telegram wait and restart, then delivered it once after the wait was repaired.');

    stateDir = mkdtempSync(join(dataDir, 'deadline-upgrade-probe-'));
    runtime = boot();
    await webhook({ ...datedRequest, message_id: 501, text: 'يرجى إرسال تقرير الموعد القديم بتاريخ 2020-01-15 الساعة ١٧:٣٠' });
    await webhook({ ...datedRequest, message_id: 502, text: 'يرجى إرسال تقرير الموعد السليم بتاريخ 2020-01-15 الساعة ١٧:٣٠' });
    await webhook({ ...datedRequest, message_id: 508, text: 'يرجى إرسال تقرير الموعد القابل للتصحيح بتاريخ 2020-01-15 الساعة ١٧:٣٠' });
    const repairCard = 100 + sends.length;
    await runtime.dispose();
    runtime = undefined;
    const trackerFile = seedLegacyDeadlines(stateDir);
    runtime = boot();
    const beforeUpgradeTick = reminderAttempts.length;
    await webhook({ message_id: 503, text: '/pending مواعيد غير صالحة' });
    assert.match(sends.at(-1).text, /تقرير الموعد القديم[^\n]+\/task 501/u);
    assert.doesNotMatch(sends.at(-1).text, /0000|تقرير الموعد السليم/u);
    const draftStatus = await status(504);
    assert.match(draftStatus, /مواعيد محفوظة غير صالحة لكلّ المدرّبين: 2/u);
    assert.match(draftStatus, /مسودّات موعد غير قابلة للقراءة: 1 · \/task 502/u);
    const draftList = async message_id => {
      await webhook({ message_id, text: '/pending مسودات موعد تالفة id a' });
      const report = sends.at(-1).text;
      assert.match(report, /مسودّات مواعيد تحتاج إلى مراجعة/u);
      assert.match(report, /تقرير الموعد السليم[^\n]+\/task 502/u);
      assert.doesNotMatch(report, /\/task 501|synthetic-private-due-draft/u);
      return report;
    };
    const firstDraftList = await draftList(506);
    assert.equal(reminderAttempts.length, beforeUpgradeTick, 'reading the draft list must not send a reminder');
    await tick(200);
    assert.equal(reminderAttempts.length, beforeUpgradeTick + 1);
    assert.match(reminderAttempts.at(-1).text, /تقرير الموعد السليم/u);
    await restart();
    assert.match(await status(505), /مواعيد محفوظة غير صالحة لكلّ المدرّبين: 2/u);
    assert.equal(await draftList(507), firstDraftList);
    assert.equal(reminderAttempts.length, beforeUpgradeTick + 1, 'restart and listing must not resend the reminder');
    await tick(200);
    assert.equal(reminderAttempts.length, beforeUpgradeTick + 1, 'neither restart nor another tick should repeat a reminder');
    await webhook({ message_id: 509, text: '/task 508' });
    assert.equal(edits.at(-1).message_id, repairCard);
    assert.match(edits.at(-1).text, /تاريخ غير صالح/u);
    const editDate = edits.at(-1).reply_markup.inline_keyboard.flat().find(item => item.text === 'تعديل الموعد');
    assert.ok(editDate);
    await press(repairCard, editDate.callback_data);
    assert.match(await status(510), /مواعيد محفوظة غير صالحة لكلّ المدرّبين: 2/u);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeUpgradeTick + 1);
    await webhook({ message_id: 511, text: '٢٠٢٠-٠١-١٦ ١٨:٣٠', reply_to_message: { message_id: repairCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-16 18:30$/mu);
    await tick(200);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeUpgradeTick + 2);
    assert.equal(reminderAttempts.at(-1).reply_parameters?.message_id, repairCard);
    assert.match(await status(512), /مواعيد محفوظة غير صالحة لكلّ المدرّبين: 1/u);
    await runtime.dispose();
    runtime = undefined;
    const migrated = new DatabaseSync(trackerFile, { readOnly: true });
    try {
      assert.equal(migrated.prepare('SELECT due_at FROM tasks WHERE id=501').get().due_at, probeBadDate);
      assert.deepEqual(migrated.prepare('SELECT due_draft FROM tasks ORDER BY id').all().map(row => row.due_draft),
        [probeBadDraft, probeBadDraft, null]);
      const repaired = migrated.prepare('SELECT due_at,last_reminder_for FROM tasks WHERE id=508').get();
      assert.deepEqual({ ...repaired }, { due_at: '2020-01-16T16:30:00.000Z', last_reminder_for: '2020-01-16T16:30:00.000Z' });
      const indexNames = new Set(migrated.prepare("SELECT name FROM sqlite_schema WHERE type='index'").all().map(row => row.name));
      assert.ok(legacyDeadlineIndexes.every(index => !indexNames.has(`${index}_v2`) && indexNames.has(`${index}_v3`)));
      assert.ok(indexNames.has('trainer_recorded_notes_by_id') && indexNames.has('trainer_recorded_notes'));
      const notePlan = migrated.prepare("EXPLAIN QUERY PLAN SELECT id,original_text FROM messages WHERE trainer_id=? AND type='note' AND review='recorded' AND id>? ORDER BY id").all('a', 500).map(row => row.detail).join(' ');
      assert.match(notePlan, /INDEX trainer_recorded_notes_by_id \(trainer_id=\? AND id>\?\)/u);
      assert.doesNotMatch(notePlan, /TEMP B-TREE/u);
    } finally { migrated.close(); }
    console.log('Local workerd retained the damaged-draft list, left the locked card untouched, and reminded once after repairing another date-only deadline.');

    stateDir = mkdtempSync(join(dataDir, 'export-timeout-probe-'));
    runtime = boot();
    const beforeTimeout = downloads.length;
    const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
    const timedExport = { message_id: 601, text: '/export' };
    trackingFailure = 'timeout';
    await webhook(timedExport, null);
    assert.deepEqual(downloads.slice(beforeTimeout), [archive, tracking]);
    await restart();
    await webhook(timedExport, { ok: true, exported: false, unconfirmed: true });
    assert.match(await status(602), /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة[^\n]+هذا الطلب لن يُعاد تلقائيًا/u);
    assert.deepEqual(downloads.slice(beforeTimeout), [archive, tracking], 'replaying a timed-out export must not send any file');
    await webhook({ ...timedExport, message_id: 603 }, { ok: true, exported: true });
    assert.deepEqual(downloads.slice(beforeTimeout), [archive, tracking, archive, tracking]);
    console.log('Local workerd retained the uncertain Excel delivery after restart and sent files only for a fresh export.');

    for (const [index, workbook] of [archive, tracking].entries()) {
      const beforeGateway = downloads.length;
      const command = { message_id: 610 + index * 3, text: '/export' };
      gatewayFile = workbook;
      await webhook(command, null);
      const attempted = index === 0 ? [archive] : [archive, tracking];
      assert.deepEqual(downloads.slice(beforeGateway), attempted);
      await restart();
      await webhook(command, { ok: true, exported: false, unconfirmed: true });
      const report = await status(command.message_id + 1);
      assert.match(report, index === 0 ? /تعذّر تأكيد وصول ملف الأرشيف/u
        : /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
      assert.doesNotMatch(report, /بعد انتهاء المهلة/u);
      assert.deepEqual(downloads.slice(beforeGateway), attempted, 'an uncertain gateway response must not repeat a send');
      await webhook({ ...command, message_id: command.message_id + 2 }, { ok: true, exported: true });
      assert.deepEqual(downloads.slice(beforeGateway), [...attempted, archive, tracking]);
    }
    console.log('Local workerd held uncertain archive or tracking delivery after an unstructured gateway response.');

    const beforeRejection = downloads.length;
    const rejectedExport = { message_id: 617, text: '/export' };
    assert.match(await status(616), /\(#615\): تأكّد إرسال الملفّين/u);
    rejectNextArchive = true;
    await webhook(rejectedExport, null);
    assert.deepEqual(downloads.slice(beforeRejection), [archive]);
    await restart();
    const rejectedReport = await status(618);
    assert.match(rejectedReport, /\(#617\): رفض Telegram إرسال ملف الأرشيف؛ لم تُجرَ محاولة إرسال ملف المتابعة/u);
    assert.doesNotMatch(rejectedReport, /#615|تعذّر تأكيد وصول ملف الأرشيف/u);
    assert.deepEqual(downloads.slice(beforeRejection), [archive], 'status must not resend rejected files');
    await webhook(rejectedExport, { ok: true, exported: true });
    assert.deepEqual(downloads.slice(beforeRejection), [archive, archive, tracking]);
    assert.match(await status(619), /\(#617\): تأكّد إرسال الملفّين/u);
    console.log('Local workerd preserved the latest archive rejection through restart and allowed a confirmed replay.');

    const beforeTrackingRejection = downloads.length;
    const rejectedTracking = { message_id: 621, text: '/export' };
    trackingFailure = 'rejected';
    await webhook(rejectedTracking, null);
    assert.deepEqual(downloads.slice(beforeTrackingRejection), [archive, tracking]);
    await restart();
    const rejectedTrackingReport = await status(622);
    assert.match(rejectedTrackingReport, /\(#621\): تأكّد إرسال الأرشيف؛ رفض Telegram إرسال ملف المتابعة/u);
    assert.doesNotMatch(rejectedTrackingReport, /[a-f0-9]{64}|تأكّد إرسال الملفّين/u);
    assert.deepEqual(downloads.slice(beforeTrackingRejection), [archive, tracking], 'status must not resend either file');
    await webhook(rejectedTracking, { ok: true, exported: true });
    assert.deepEqual(downloads.slice(beforeTrackingRejection), [archive, tracking, tracking]);
    assert.match(await status(623), /\(#621\): تأكّد إرسال الملفّين/u);
    console.log('Local workerd kept the confirmed archive through restart and retried only the rejected tracking workbook.');

    stateDir = mkdtempSync(join(dataDir, 'telegram-outage-probe-'));
    await restart();
    await webhook({ ...datedRequest, message_id: 701 });
    const beforeOutage = [downloads.length, reminderAttempts.length];
    const outageExport = { message_id: 702, text: '/export' };
    trackingFailure = 'outage';
    await webhook(outageExport, null);
    assert.deepEqual(downloads.slice(beforeOutage[0]), [archive, tracking]);
    const outageDelay = async message => {
      const response = await postUpdate(coordinatorMessage(message));
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { ok: false, exported: false, deferred: true });
      const seconds = Number(response.headers.get('Retry-After'));
      assert.ok(Number.isInteger(seconds) && seconds > 195 && seconds <= 240, 'respect the dated delay, not the default retry');
      return seconds;
    };
    const beforeOutageRestart = await outageDelay(outageExport);
    await restart();
    assert.ok(await outageDelay(outageExport) <= beforeOutageRestart);
    await outageDelay({ ...outageExport, message_id: 703 });
    await tick(200);
    assert.equal(reminderAttempts.length, beforeOutage[1]);
    assert.deepEqual(downloads.slice(beforeOutage[0]), [archive, tracking]);
    console.log('Local workerd preserved the dated Telegram outage delay and sent no reminders or Excel files during it.');

    stateDir = mkdtempSync(join(dataDir, 'access-card-probe-'));
    await restart();
    const accessRequest = { ...datedRequest, message_id: 801,
      text: 'يرجى إرسال تقرير الرابط التجريبي بتاريخ 2020-01-15 الساعة ١٧:٣٠' };
    const forwardReply = (message_id, text, offset) => webhook({ ...accessRequest, message_id, text,
      date: accessRequest.date + offset,
      forward_origin: { ...accessRequest.forward_origin, date: accessRequest.date + offset } });
    const confirmationButton = card => {
      const button = card.reply_markup.inline_keyboard.flat().find(b => b.text === 'تأكيد الربط');
      assert.ok(button, 'expected a pending reply with a confirmation button');
      return button.callback_data;
    };
    await webhook(accessRequest);
    await forwardReply(802, 'رفعت تقرير الرابط التجريبي', 60);
    await press(100 + sends.length, confirmationButton(sends.at(-1)));
    await forwardReply(803, 'رابط التقرير بيظهر: “You do not have permission”', 120);
    const accessCardId = 100 + sends.length;
    const preview = /إذا أكّدت الربط، لن يُفتح التكليف من جديد ولن يُشغّل تذكيره/u;
    const confirmed = /هذا البلاغ لا يعيد فتح التكليف ولا يشغّل التذكير/u;
    assert.match(sends.at(-1).text, preview);
    assert.doesNotMatch(sends.at(-1).text, confirmed);
    await restart();
    await webhook({ message_id: 804, text: '/review 803' });
    assert.equal(edits.at(-1).message_id, accessCardId);
    assert.match(edits.at(-1).text, preview);
    const beforeConfirmation = edits.length;
    await press(accessCardId, confirmationButton(edits.at(-1)));
    const confirmedCard = edits.slice(beforeConfirmation).findLast(edit => edit.message_id === accessCardId);
    assert.ok(confirmedCard, 'confirmation edits the access card');
    assert.match(confirmedCard.text, confirmed);
    assert.match(confirmedCard.text, /أبلغ بالإنجاز/u);
    assert.doesNotMatch(confirmedCard.text, preview);
    const accessMenu = confirmedCard.reply_markup.inline_keyboard.flat().find(b => b.text === 'اختيار تكليف آخر');
    assert.ok(accessMenu);
    await restart();
    const beforeReopen = edits.length;
    await press(accessCardId, accessMenu.callback_data);
    const reopened = edits.slice(beforeReopen).findLast(edit => edit.message_id === accessCardId);
    assert.ok(reopened, 'the saved card menu remains available after restart');
    assert.match(reopened.text, confirmed);
    await webhook({ message_id: 806, text: '/pending' });
    assert.match(sends.at(-1).text, /لا توجد تكليفات مفتوحة/u);
    const afterAccessRestart = [reminderAttempts.length, downloads.length];
    await tick(200);
    assert.deepEqual([reminderAttempts.length, downloads.length], afterAccessRestart);
    console.log('Local workerd retained the access-card preview and confirmed hint after restart without reopening the task.');

    stateDir = mkdtempSync(join(dataDir, 'pending-outcome-upgrade-probe-'));
    await restart();
    await webhook({ ...accessRequest, message_id: 901,
      text: 'يرجى إرسال تقرير الحضور بتاريخ 2020-01-15 الساعة ١٧:٣٠' });
    const upgradedTaskCard = 100 + sends.length;
    await forwardReply(902, 'رفعت التقرير', 60);
    await press(100 + sends.length, confirmationButton(sends.at(-1)));
    await forwardReply(903, 'رفعت التقرير كامل إلا صفحتين وبدون الختم المطلوب', 120);
    await forwardReply(904, 'رفعت التقرير، بس رابط الفيديو الثاني ما عند المستلمين صلاحية', 180);
    await forwardReply(910, 'أرسلت تقرير الحضور PDF بدل صيغة Word المطلوبة، وبعت تقرير المتابعة DOCX', 240);
    await forwardReply(911, 'بعثت التقرير PDF، بس المطلوب Word. بعدين أعدت إرسال التقرير بصيغة DOCX. شكراً', 300);
    await runtime.dispose();
    runtime = undefined;
    const replyStore = findDisposableTracker(stateDir, [901]);
    const savedTask = db => db.prepare('SELECT status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=901').get();
    const savedReplies = db => db.prepare(`SELECT id,original_text,review,outcome,task_id,candidate_id,card_id,revision
      FROM messages WHERE id IN (902,903,904,910,911) ORDER BY id`).all();
    const seed = new DatabaseSync(replyStore);
    const confirmedBeforeUpgrade = db => db.prepare('SELECT * FROM messages WHERE id=902').get();
    const priorOutcomeMarker = 'pending_reply_outcome_v32';
    const orderingMarker = 'last_reply_same_trainer_v5';
    const oldOrderingMarker = 'last_reply_same_trainer_v4';
    const readGeneration = db => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
    const readLegacyReply = db => db.prepare('SELECT original_at,received_at,task_id,review FROM messages WHERE id=909').get();
    let originalTask, originalReplies, legacyReply, initialGeneration, legacyConfirmed;
    try {
      // Reproduce a historically confirmed delivery without confirming a wrong format under today's classifier.
      seed.prepare('UPDATE messages SET original_text=(SELECT original_text FROM messages WHERE id=910) WHERE id=902').run();
      legacyConfirmed = confirmedBeforeUpgrade(seed);
      assert.equal(legacyConfirmed.review, 'confirmed');
      assert.equal(legacyConfirmed.outcome, 'done');
      originalTask = savedTask(seed);
      originalReplies = savedReplies(seed);
      assert.equal(originalTask.status, 'done');
      assert.deepEqual(originalReplies.map(row => row.outcome), ['done', 'followup', 'done', 'followup', 'done']);
      seed.exec(`BEGIN;
        DELETE FROM settings WHERE key='${pendingOutcomeMigrationKey}';
        INSERT OR IGNORE INTO settings(key,value) VALUES('${priorOutcomeMarker}','1');
        UPDATE messages SET outcome='done' WHERE id IN (903,910) AND review='pending';
        UPDATE messages SET outcome='followup' WHERE id=911 AND review='pending';
        INSERT INTO messages(id,message_key,original_text,received_at,original_at,trainer_id,type,review,outcome,task_id)
          SELECT 909,'synthetic:909','سؤال سابق عن التقرير','2020-01-15T10:00:00Z','2020-01-16T20:00:00',
            trainer_id,'reply','confirmed','followup',901 FROM messages WHERE id=902;
        UPDATE tasks SET last_reply_id=909 WHERE id=901;
        DELETE FROM settings WHERE key='${orderingMarker}';
        INSERT OR REPLACE INTO settings(key,value) VALUES('${oldOrderingMarker}','1');
        COMMIT;`);
      legacyReply = readLegacyReply(seed);
      initialGeneration = Number(readGeneration(seed) ?? 0);
    } finally { seed.close(); }

    runtime = boot();
    const beforeUpgradeReview = [edits.length, reminderAttempts.length, downloads.length];
    const filter = async (message_id, type, expectedIds) => {
      await webhook({ message_id, text: '/pending مراجعة ' + type });
      const result = sends.at(-1);
      assert.equal(result.reply_parameters?.message_id, message_id);
      assert.deepEqual([...result.text.matchAll(/رسالة #(\d+)/gu)].map(match => Number(match[1])).sort((a, b) => a - b), expectedIds);
      assert.doesNotMatch(result.text, /الختم المطلوب|ما عند المستلمين صلاحية|المطلوب[ةه]? Word|صيغة Word المطلوبة|بصيغة DOCX/u);
    };
    await filter(905, 'متابعة', [903, 910]);
    await filter(906, 'تسليم', [904, 911]);
    await restart();
    await filter(907, 'تسليم', [904, 911]);
    await webhook({ message_id: 908, text: '/pending' });
    assert.match(sends.at(-1).text, /لا توجد تكليفات مفتوحة/u);
    await tick(200);
    const [cardEditsBefore, remindersBefore, downloadsBefore] = beforeUpgradeReview;
    assert.deepEqual([reminderAttempts.length, downloads.length], [remindersBefore, downloadsBefore]);
    assert.deepEqual(edits.slice(cardEditsBefore).map(edit => edit.message_id), [upgradedTaskCard],
      'only the affected task card refreshes after its last reply changes');
    await runtime.dispose();
    runtime = undefined;
    const upgraded = new DatabaseSync(replyStore, { readOnly: true });
    try {
      const marker = upgraded.prepare('SELECT value FROM settings WHERE key=?');
      assert.equal(marker.get(pendingOutcomeMigrationKey).value, '1');
      assert.equal(marker.get(priorOutcomeMarker).value, '1');
      assert.deepEqual(savedReplies(upgraded), originalReplies);
      assert.deepEqual(confirmedBeforeUpgrade(upgraded), legacyConfirmed);
      assert.deepEqual(savedTask(upgraded), originalTask);
      assert.equal(marker.get(orderingMarker).value, '1');
      assert.equal(marker.get(oldOrderingMarker).value, '1');
      assert.deepEqual(readLegacyReply(upgraded), legacyReply);
      assert.equal(readGeneration(upgraded), String(initialGeneration + 1));
    } finally { upgraded.close(); }
    console.log('Local workerd reclassified a pending Word-format mismatch without rewriting a confirmed delivery, and repaired the legacy last-reply pointer once.');

    stateDir = mkdtempSync(join(dataDir, 'overdue-report-probe-'));
    runtime = boot();
    await webhook({ ...datedRequest, message_id: 1001,
      text: 'يرجى إرسال تقرير قديم تجريبي بتاريخ 2020-01-15 الساعة ١٧:٣٠' });
    const dueCard = 100 + sends.length;
    await webhook({ ...datedRequest, message_id: 1002,
      text: 'يرجى إرسال تقرير مستقبلي تجريبي بتاريخ 2099-01-15 الساعة ١٧:٣٠' });
    await webhook({ ...datedRequest, message_id: 1003, text: 'يرجى إرسال ملخص تجريبي بلا موعد' });
    const beforeRead = [reminderAttempts.length, downloads.length, edits.length];
    const report = async (message_id, command) => {
      const before = Date.now();
      await webhook({ message_id, text: command + ' id a' });
      const after = Date.now();
      const page = sends.at(-1);
      const label = /وقت إعداد القائمة: ([^\n]+) بتوقيت القدس/u.exec(page.text)?.[1];
      assert.ok(label && label >= formatDeadline(before) && label <= formatDeadline(after), 'expected a current Jerusalem timestamp');
      assert.equal(page.reply_parameters?.message_id, message_id);
      assert.doesNotMatch(page.text, /مستقبلي تجريبي|ملخص تجريبي/u);
      return page.text;
    };
    const overdueReport = await report(1004, '/pending متأخر');
    assert.match(overdueReport, /تقرير قديم تجريبي[^\n]+\/task 1001/u);
    assert.match(overdueReport, /^عدد التكليفات المطابقة: 1$/mu);
    assert.doesNotMatch(overdueReport, /الصفحة/u);
    assert.match(await report(1005, '/pending تذكيرات'), /تقرير قديم تجريبي[^\n]+\/task 1001/u);
    await webhook({ message_id: 9910071, text: '/sync' });
    assert.match(sends.at(-1).text, /تكليفات تحتاج تحديد موعد: 1 · \/pending يحتاج موعد/u);
    assert.doesNotMatch(sends.at(-1).text, /ملخص تجريبي/u);
    await webhook({ message_id: 9910072, text: '/pending يحتاج موعد id a' });
    assert.match(sends.at(-1).text, /ملخص تجريبي[^\n]+\/task 1003/u);
    assert.doesNotMatch(sends.at(-1).text, /#100[12]|\/task 100[12]/u);
    assert.deepEqual([reminderAttempts.length, downloads.length, edits.length], beforeRead);
    await runtime.dispose();
    runtime = undefined;
    const titleStore = findDisposableTracker(stateDir, [1001, 1002, 1003]);
    const rawReportTitle = 'تقرير قديم\u202E\u0001تجريبي 👩‍🏫\u2069';
    const beforeTitleRead = new DatabaseSync(titleStore);
    try {
      beforeTitleRead.prepare('UPDATE tasks SET title=? WHERE id=1001').run(rawReportTitle);
    } finally { beforeTitleRead.close(); }
    runtime = boot();
    const restoredDueReport = await report(1006, '/pending تذكيرات');
    assert.match(restoredDueReport, /تقرير قديم تجريبي 👩‍🏫[^\n]+2020-01-15 17:30[^\n]+\/task 1001/u);
    assert.doesNotMatch(restoredDueReport, /\p{Bidi_Control}|\u0001/u);
    await runtime.dispose();
    runtime = undefined;
    const afterTitleRead = new DatabaseSync(titleStore, { readOnly: true });
    try {
      assert.equal(afterTitleRead.prepare('SELECT title FROM tasks WHERE id=1001').get().title, rawReportTitle);
    } finally { afterTitleRead.close(); }
    runtime = boot();
    console.log('Local workerd kept a deadline and task shortcut readable after restart without changing the saved task title.');
    assert.deepEqual([reminderAttempts.length, downloads.length, edits.length], beforeRead);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeRead[0] + 1);
    assert.equal(reminderAttempts.at(-1).reply_parameters?.message_id, dueCard);
    assert.match(reminderAttempts.at(-1).text, /#1001[^]*2020-01-15 17:30 بتوقيت القدس\nتقرير قديم تجريبي 👩‍🏫$/u);
    assert.doesNotMatch(reminderAttempts.at(-1).text, /\p{Bidi_Control}|\u0001/u);
    assert.match(await report(1007, '/pending تذكيرات'), /لا توجد تذكيرات مستحقة غير مؤكّدة/u);
    assert.match(await report(1008, '/pending متأخر'), /تقرير قديم تجريبي[^\n]+بانتظار الرد[^\n]+\/task 1001/u);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeRead[0] + 1);
    assert.equal(downloads.length, beforeRead[1]);
    console.log('Local workerd listed evaluated overdue reminders without sending them; only the scheduled tick sent one.');

    await runtime.dispose();
    runtime = undefined;
    const reminderFile = findDisposableTracker(stateDir, [1001, 1002, 1003]);
    const oldDeadline = '2020-01-16T15:30:00.000Z';
    const readOrphan = db => db.prepare(`SELECT t.due_at,t.status,t.last_reminder_for,m.task_id,m.card_id
      FROM tasks t JOIN messages m ON m.id=t.id WHERE t.id=1002`).get();
    const seedOrphan = new DatabaseSync(reminderFile);
    let orphan;
    try {
      seedOrphan.exec(`BEGIN;
        UPDATE tasks SET title='تقرير بلا رابط تجريبي', due_at='${oldDeadline}' WHERE id=1002;
        UPDATE messages SET task_id=NULL WHERE id=1002;
        COMMIT;`);
      orphan = readOrphan(seedOrphan);
      assert.ok(orphan.card_id > 0, 'retain the old card to check it is not used as a reply target');
      assert.equal(orphan.last_reminder_for, null);
    } finally { seedOrphan.close(); }
    runtime = boot();
    const beforeOrphan = [reminderAttempts.length, downloads.length, edits.length];
    const orphanReminder = await report(1009, '/pending تذكيرات');
    assert.match(orphanReminder, /تقرير بلا رابط تجريبي[^\n]+#1002 · رابط الطلب غير صالح/u);
    assert.doesNotMatch(orphanReminder, /\/task 1002/u);
    assert.deepEqual([reminderAttempts.length, downloads.length, edits.length], beforeOrphan);
    await tick(200);
    const outgoing = reminderAttempts.slice(beforeOrphan[0]);
    assert.equal(outgoing.length, 1);
    assert.match(outgoing[0].text, /#1002[^]*2020-01-16 17:30/u);
    assert.equal(outgoing[0].reply_parameters, undefined);
    await restart();
    assert.match(await report(1010, '/pending تذكيرات'), /لا توجد تذكيرات مستحقة غير مؤكّدة/u);
    await tick(200);
    assert.deepEqual([reminderAttempts.length, downloads.length, edits.length], [beforeOrphan[0] + 1, ...beforeOrphan.slice(1)]);
    await runtime.dispose();
    runtime = undefined;
    const checkedReminder = new DatabaseSync(reminderFile, { readOnly: true });
    try {
      assert.deepEqual({ ...readOrphan(checkedReminder) }, { ...orphan, last_reminder_for: oldDeadline });
    } finally { checkedReminder.close(); }
    runtime = boot();
    console.log('Local workerd delivered one overdue reminder without replying to a card with an invalid request link.');

    stateDir = mkdtempSync(join(dataDir, 'undated-report-receipt-probe-'));
    await restart();
    await webhook({ ...datedRequest, message_id: 9911200, text: 'أرسل تقرير متابعة تجريبي بلا موعد' });
    await runtime.dispose();
    runtime = undefined;
    const undatedReportStore = findDisposableTracker(stateDir, [9911200]);
    const seedUndated = new DatabaseSync(undatedReportStore);
    const undatedIds = [9911200];
    try {
      const task = seedUndated.prepare("INSERT INTO tasks(id,trainer_id,title,status) VALUES (?,'a',?,'waiting')");
      const request = seedUndated.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
        VALUES (?,?,'نص أرشيف تجريبي','2020-01-15T10:00:00Z','a','request','recorded',?)`);
      const proposal = seedUndated.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome,candidate_id)
        VALUES (?,?,'نص خاص للردّ التجريبي','2020-01-15T10:00:00Z','a','reply','pending','followup',?)`);
      for (let id = 9911201; id <= 9911208; id++) {
        task.run(id, 'عنوان التكليف التجريبي ' + 'فقرة '.repeat(330));
        request.run(id, 'fixture:needs-deadline:' + id, id);
        undatedIds.push(id);
        proposal.run(id + 100, 'fixture:proposal:' + id, id);
      }
      proposal.run(9911399, 'fixture:proposal:duplicate', 9911201);
    } finally { seedUndated.close(); }
    const receiptKey = 'pending_report:7:9911211';
    const readUndatedReceipt = () => {
      const disk = new DatabaseSync(undatedReportStore, { readOnly: true });
      try {
        return JSON.parse(disk.prepare('SELECT value FROM settings WHERE key=?').get(receiptKey).value);
      } finally { disk.close(); }
    };
    runtime = boot();
    const undatedCommand = '/pending يحتاج موعد id a';
    const beforeUndated = sends.length;
    const undatedEffects = [edits.length, reminderAttempts.length, downloads.length];
    await webhook({ message_id: 9911210, text: undatedCommand });
    const originalUndatedPages = sends.slice(beforeUndated).map(message => message.text);
    assert.ok(originalUndatedPages.length > 2);
    assert.equal(originalUndatedPages[0].split('\n')[2], 'عدد التكليفات المطابقة: ' + undatedIds.length);
    assert.deepEqual(originalUndatedPages.map(page => page.split('\n')[1]),
      originalUndatedPages.map((_, index) => 'الصفحة ' + (index + 1) + ' من ' + originalUndatedPages.length));
    assert.deepEqual(originalUndatedPages.flatMap(text =>
      [...text.matchAll(/\/task (\d+)$/gmu)].map(match => Number(match[1]))), undatedIds);
    const uncertainUndated = { message_id: 9911211, text: undatedCommand };
    const beforeUncertain = sends.length;
    reportPageOutcomes.set(originalUndatedPages[1], 'missing-receipt');
    await webhook(uncertainUndated, null);
    assert.deepEqual(sends.slice(beforeUncertain).map(message => message.text), originalUndatedPages.slice(0, 2));
    await runtime.dispose();
    runtime = undefined;
    const uncertainReceipt = { unconfirmed: true, confirmed: 1, total: originalUndatedPages.length };
    assert.deepEqual(readUndatedReceipt(), uncertainReceipt);

    runtime = boot();
    const beforeUncertainReplay = sends.length;
    await webhook(uncertainUndated);
    await webhook(uncertainUndated);
    assert.equal(sends.length, beforeUncertainReplay);
    await webhook({ message_id: 9911212, text: undatedCommand });
    const currentUndated = sends.slice(beforeUncertainReplay);
    assert.deepEqual(currentUndated.map(message => message.text), originalUndatedPages);
    assert.ok(currentUndated.every(message => message.reply_parameters?.message_id === 9911212));
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], undatedEffects);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(readUndatedReceipt(), uncertainReceipt);
    console.log('Local workerd retained a count-only undated report marker after restart and did not replay an uncertain page.');

    runtime = boot();
    const proposalCommand = '/pending رد مقترح id a';
    const allProposalsStart = sends.length;
    await webhook({ message_id: 9911213, text: proposalCommand });
    const proposalPages = sends.slice(allProposalsStart).map(message => message.text);
    assert.ok(proposalPages.length > 2);
    assert.match(proposalPages[0], /^عدد التكليفات المطابقة: 8$/mu);
    assert.ok(proposalPages.slice(1).every(page => !page.includes('عدد التكليفات المطابقة')));
    assert.deepEqual(proposalPages.map(page => page.split('\n')[1]),
      proposalPages.map((_, i) => 'الصفحة ' + (i + 1) + ' من ' + proposalPages.length));
    assert.ok(proposalPages.every(page => page.length <= 4096 && !page.includes('نص خاص للردّ التجريبي')));
    assert.deepEqual(proposalPages.flatMap(page => [...page.matchAll(/\/review (\d+) · #(\d+)$/gmu)]
      .map(match => match.slice(1).map(Number))), undatedIds.slice(1).map(id => [id + 100, id]));

    const proposalReplay = { message_id: 9911214, text: proposalCommand };
    reportPageOutcomes.set(proposalPages[1], 'rejected');
    const beforeRejectedProposal = sends.length;
    await webhook(proposalReplay, null);
    assert.deepEqual(sends.slice(beforeRejectedProposal).map(message => message.text), proposalPages.slice(0, 2));
    await restart();
    const beforeProposalReplay = sends.length;
    await webhook(proposalReplay);
    await webhook(proposalReplay);
    const remainingProposals = sends.slice(beforeProposalReplay);
    assert.deepEqual(remainingProposals.map(message => message.text), proposalPages.slice(1));
    assert.ok(remainingProposals.every(message => message.reply_parameters?.message_id === 9911214));
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], undatedEffects);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(readUndatedReceipt(), uncertainReceipt, 'resuming the proposal list leaves other report receipts untouched');
    console.log('Local workerd resumed numbered proposed-reply pages after restart without repeating the first page or confirming a reply.');

    // Reuse the disposable long-task storage, now with due dates. One task
    // already has a matching receipt and must not count toward the report.
    const dueReportSeed = new DatabaseSync(undatedReportStore);
    const dueDate = '2020-01-15T15:30:00.000Z';
    const overdueDueState = db => db.prepare('SELECT id,status,due_at,last_reminder_for FROM tasks ORDER BY id').all();
    let originalDueState;
    try {
      dueReportSeed.prepare('UPDATE tasks SET due_at=? WHERE id > ?').run(dueDate, undatedIds[0]);
      dueReportSeed.prepare('UPDATE tasks SET last_reminder_for=? WHERE id=?').run(dueDate, undatedIds[1]);
      dueReportSeed.prepare("UPDATE messages SET review='pending' WHERE id=?").run(undatedIds[1]);
      originalDueState = overdueDueState(dueReportSeed);
    } finally { dueReportSeed.close(); }

    runtime = boot();
    const dueCommand = '/pending تذكيرات id a';
    const beforeDueReport = sends.length;
    await webhook({ message_id: 9911215, text: dueCommand });
    const duePages = sends.slice(beforeDueReport).map(message => message.text);
    assert.ok(duePages.length > 2);
    assert.match(duePages[0], /^عدد التكليفات المطابقة: 7$/mu);
    assert.ok(duePages.slice(1).every(page => !page.includes('عدد التكليفات المطابقة')));
    assert.deepEqual(duePages.flatMap(page =>
      [...page.matchAll(/\/task (\d+)$/gmu)].map(match => Number(match[1]))), undatedIds.slice(2));

    const overdueCommand = '/pending متأخر id a';
    const beforeOverdueReport = sends.length;
    await webhook({ message_id: 9911217, text: overdueCommand });
    const overduePages = sends.slice(beforeOverdueReport).map(message => message.text);
    assert.ok(overduePages.length > 2);
    assert.match(overduePages[0], /^عدد التكليفات المطابقة: 8$/mu);
    const overdueIds = overduePages.flatMap(page =>
      [...page.matchAll(/ · (?:\/task (\d+)|#(\d+) · رابط الطلب غير صالح)$/gmu)].map(match => Number(match[1] ?? match[2])));
    assert.match(overduePages[0], /#9911201 · رابط الطلب غير صالح/u);
    assert.match(overduePages[0], /\/pending روابط الطلبات id a/u);
    assert.ok(overduePages.every(page => !page.includes('/task 9911201')));
    assert.deepEqual(overdueIds, undatedIds.slice(1),
      'a confirmed reminder still leaves its open task in the overdue list');
    const replayOverdue = { message_id: 9911218, text: overdueCommand };
    const secondOverdueRow = overduePages[1].split('\n').find(line => line.startsWith('• '));
    const beforeOverdueRejected = sends.length;
    reportPageOutcomes.set(secondOverdueRow, 'rejected');
    await webhook(replayOverdue, null);
    const overdueAttempts = sends.slice(beforeOverdueRejected);
    assert.equal(overdueAttempts.length, 2);
    assert.match(overdueAttempts[0].text, /^الصفحة 1 من \d+\nعدد التكليفات المطابقة: 8$/mu);
    assert.match(overdueAttempts[1].text, /^الصفحة 2 من \d+$/mu);

    const fixedReportReplays = [];
    for (const [index, filter] of ['2020-01-15', '2020-01'].entries()) {
      const text = '/pending ' + filter + ' id a';
      const start = sends.length;
      await webhook({ message_id: 9911230 + index * 2, text });
      const pages = sends.slice(start).map(message => message.text);
      assert.ok(pages.length > 2);
      assert.match(pages[0], /^الصفحة 1 من \d+\nعدد التكليفات المطابقة: 8$/mu);
      assert.ok(pages[0].split('\n')[0].includes(filter === '2020-01' ? '2020-01-01 إلى 2020-01-31' : filter));
      assert.deepEqual(pages.flatMap(page => [...page.matchAll(/ · (?:\/task (\d+)|#(\d+) · رابط الطلب غير صالح)$/gmu)].map(match => Number(match[1] ?? match[2]))),
        undatedIds.slice(1), 'exclude the undated task without excluding a task whose reminder arrived');
      const replay = { message_id: 9911231 + index * 2, text };
      const beforeRejection = sends.length;
      reportPageOutcomes.set(pages[1], 'rejected');
      await webhook(replay, null);
      assert.deepEqual(sends.slice(beforeRejection).map(message => message.text), pages.slice(0, 2));
      fixedReportReplays.push({ replay, pages });
    }

    // Match the time-independent row, then inspect the entire attempted
    // payload. A fresh request made just across the minute can differ in time.
    const replayDue = { message_id: 9911216, text: dueCommand };
    const secondDueRow = duePages[1].split('\n').find(line => line.startsWith('• '));
    reportPageOutcomes.set(secondDueRow, 'rejected');
    const beforeDueRejected = sends.length;
    await webhook(replayDue, null);
    const dueAttempts = sends.slice(beforeDueRejected);
    assert.equal(dueAttempts.length, 2);
    assert.match(dueAttempts[0].text, /^الصفحة 1 من \d+\nعدد التكليفات المطابقة: 7$/mu);
    assert.match(dueAttempts[1].text, /^الصفحة 2 من \d+$/mu);
    const originalDueTimestamp = dueAttempts[1].text.split('\n')[1];
    assert.match(originalDueTimestamp, /وقت إعداد القائمة: [^\n]+ بتوقيت القدس/u);
    await restart();
    const beforeDueReplay = sends.length;
    await webhook(replayDue);
    await webhook(replayDue);
    const resumedDuePages = sends.slice(beforeDueReplay);
    assert.equal(resumedDuePages.length, duePages.length - 1);
    assert.equal(resumedDuePages[0].text, dueAttempts[1].text);
    for (const [i, page] of resumedDuePages.entries()) {
      const lines = page.text.split('\n');
      assert.equal(lines[1], originalDueTimestamp);
      assert.ok(lines.includes('الصفحة ' + (i + 2) + ' من ' + duePages.length));
      assert.equal(page.reply_parameters?.message_id, 9911216);
      assert.ok(page.text.length <= 4096);
    }
    const beforeOverdueReplay = sends.length;
    await webhook(replayOverdue);
    await webhook(replayOverdue);
    const resumedOverdue = sends.slice(beforeOverdueReplay);
    assert.equal(resumedOverdue.length, overduePages.length - 1);
    assert.equal(resumedOverdue[0].text, overdueAttempts[1].text);
    const overdueTime = overdueAttempts[0].text.split('\n')[1];
    assert.match(overdueTime, /وقت إعداد القائمة: [^\n]+ بتوقيت القدس/u);
    for (const [i, page] of resumedOverdue.entries()) {
      const [, timestamp, number] = page.text.split('\n');
      assert.equal(timestamp, overdueTime);
      assert.equal(number, 'الصفحة ' + (i + 2) + ' من ' + overduePages.length);
      assert.equal(page.reply_parameters?.message_id, replayOverdue.message_id);
      assert.ok(page.text.length <= 4096);
    }
    for (const { replay, pages } of fixedReportReplays) {
      const beforeReplay = sends.length;
      await webhook(replay);
      await webhook(replay);
      const remaining = sends.slice(beforeReplay);
      assert.deepEqual(remaining.map(message => message.text), pages.slice(1));
      assert.ok(remaining.every(message => message.reply_parameters?.message_id === replay.message_id &&
        message.text.length <= 4096 && !message.text.includes('عدد التكليفات المطابقة')));
    }
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], undatedEffects);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd resumed overdue tasks and due reminders at page two and kept their original Jerusalem times; a confirmed reminder stayed in the overdue task count only.');
    console.log('Local workerd resumed numbered fixed-date and fixed-month reports at the rejected page without changing their periods or sending reminders.');

    const archiveRepair = new DatabaseSync(undatedReportStore);
    try {
      assert.deepEqual(overdueDueState(archiveRepair), originalDueState);
      assert.equal(archiveRepair.prepare("UPDATE messages SET review='recorded' WHERE id=? AND review='pending'")
        .run(undatedIds[1]).changes, 1);
      // Clear only the synthetic reject delay before testing a manual lookup.
      archiveRepair.prepare("DELETE FROM settings WHERE key='scheduled_telegram_throttle'").run();
    } finally { archiveRepair.close(); }
    runtime = boot();
    const beforeRepairedList = sends.length;
    await webhook({ message_id: 9911219, text: overdueCommand });
    const repairedOverdue = sends.slice(beforeRepairedList);
    assert.match(repairedOverdue[0].text, /\/task 9911201$/mu);
    assert.match(repairedOverdue[0].text, /^عدد التكليفات المطابقة: 8$/mu);
    assert.ok(repairedOverdue.every(page => !page.text.includes('رابط الطلب غير صالح')));
    const restoredTaskShortcut = repairedOverdue[0].text.match(/\/task 9911201$/mu)?.[0];
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], undatedEffects);
    const beforeRepairedCard = sends.length;
    const openRepaired = { message_id: 9911220, text: restoredTaskShortcut };
    await webhook(openRepaired);
    await webhook(openRepaired);
    assert.equal(sends.length, beforeRepairedCard + 1);
    assert.match(sends.at(-1).text, /^رسالة #9911201 · تكليف/u);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], undatedEffects);
    await runtime.dispose();
    runtime = undefined;
    const afterRepairedCard = new DatabaseSync(undatedReportStore, { readOnly: true });
    try { assert.deepEqual(overdueDueState(afterRepairedCard), originalDueState); }
    finally { afterRepairedCard.close(); }
    console.log('Local workerd restored the overdue task shortcut after archive repair and opened only that card without changing the task or reminder.');

    // Model an earlier Jerusalem day in the saved relative page metadata,
    // rather than changing the machine clock or waiting for midnight.
    const relativeDay = formatDeadline(Date.now()).slice(0, 10);
    const relativeDate = offset => new Date((calendarMidnight(shiftDay(relativeDay, offset)) + 12 * 3600) * 1000).toISOString();
    const relativeSeed = new DatabaseSync(undatedReportStore);
    const staleRelative = { message_id: 9911224, text: '/pending اليوم id a' };
    const staleKey = 'pending_report:7:' + staleRelative.message_id;
    let relativeTasks;
    try {
      relativeSeed.exec('UPDATE tasks SET due_at=NULL');
      const setDate = relativeSeed.prepare('UPDATE tasks SET due_at=? WHERE id=?');
      for (const [index, offset] of [0, 0, 1, 6, 7, -1].entries()) {
        setDate.run(relativeDate(offset), undatedIds[index + 1]);
      }
      relativeSeed.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(staleKey, JSON.stringify({
        pages: ['الصفحة 2 من 2\nعدد التكليفات المطابقة: 999\nنص قديم تجريبي'],
        next: 0, confirmedPrefix: 1, renderedOn: shiftDay(relativeDay, -1),
      }));
      relativeTasks = overdueDueState(relativeSeed);
    } finally { relativeSeed.close(); }
    runtime = boot();
    const beforeRelative = [edits.length, reminderAttempts.length, downloads.length,
      sends.filter(message => message.reply_markup).length];
    const beforeStaleRelative = sends.length;
    await webhook(staleRelative);
    await webhook(staleRelative);
    assert.equal(sends.length, beforeStaleRelative + 1);
    assert.match(sends.at(-1).text, /أرسل الأمر من جديد/u);
    assert.doesNotMatch(sends.at(-1).text, /نص قديم تجريبي|999|الصفحة/u);
    for (const [i, [filter, indexes]] of [
      ['اليوم', [1, 2]], ['بكرا', [3]], ['٧ أيام', [1, 2, 3, 4]],
    ].entries()) {
      const message_id = 9911225 + i;
      const before = sends.length;
      await webhook({ message_id, text: '/pending ' + filter + ' id a' });
      const pages = sends.slice(before);
      assert.ok(pages.every(page => page.reply_parameters?.message_id === message_id && page.text.length <= 4096));
      assert.ok(pages[0].text.split('\n').includes('عدد التكليفات المطابقة: ' + indexes.length));
      assert.deepEqual(pages.flatMap(page => [...page.text.matchAll(/ · \/task (\d+)$/gmu)].map(match => Number(match[1]))),
        indexes.map(index => undatedIds[index]));
      if (pages.length > 1) for (const [pageIndex, page] of pages.entries()) {
        assert.ok(page.text.split('\n').includes('الصفحة ' + (pageIndex + 1) + ' من ' + pages.length));
      }
    }
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length,
      sends.filter(message => message.reply_markup).length], beforeRelative);
    await runtime.dispose();
    runtime = undefined;
    const checkedRelative = new DatabaseSync(undatedReportStore, { readOnly: true });
    try {
      assert.deepEqual(overdueDueState(checkedRelative), relativeTasks);
      assert.equal(checkedRelative.prepare('SELECT value FROM settings WHERE key=?').get(staleKey).value, '{}');
    } finally { checkedRelative.close(); }
    console.log('Local workerd retired a previous Jerusalem-day snapshot after restart and counted only current today, tomorrow, and seven-day tasks.');

    stateDir = mkdtempSync(join(dataDir, 'report-recovery-probe-'));
    runtime = boot();
    await webhook({ ...datedRequest, message_id: 1101, text: 'يرجى إرسال تقرير الاستعادة التجريبي' });
    await runtime.dispose();
    runtime = undefined;
    const recoveryStore = findDisposableTracker(stateDir, [1101]);
    const seedRecovery = new DatabaseSync(recoveryStore);
    try {
      const insert = seedRecovery.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
      insert.run('pending_report:7:1102', '{"synthetic":"unreadable');
      insert.run('pending_report:7:1103', '{"pages":["synthetic private body"],"next":2}');
    } finally { seedRecovery.close(); }
    runtime = boot();
    const beforeRecovery = [edits.length, reminderAttempts.length, downloads.length];
    const beforeNotices = sends.length;
    const uncertainCommand = { message_id: 1102, text: '/pending' };
    const rejectedCommand = { message_id: 1103, text: '/pending' };
    recoveryNoticeOutcome = 'wrapped-timeout';
    await webhook(uncertainCommand, null);
    assert.equal(sends.length, beforeNotices + 1);
    assert.match(sends.at(-1).text, /أرسل الأمر نفسه كرسالة جديدة/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 1102);
    await restart();
    await webhook(uncertainCommand);
    assert.equal(sends.length, beforeNotices + 1, 'an uncertain notice is not replayed after restart');

    recoveryNoticeOutcome = 'rejected';
    await webhook(rejectedCommand, null);
    assert.equal(sends.length, beforeNotices + 2);
    await restart();
    await webhook(rejectedCommand);
    assert.equal(sends.length, beforeNotices + 3, 'an explicitly rejected notice may be retried');
    assert.equal(sends.at(-1).reply_parameters?.message_id, 1103);
    await webhook(rejectedCommand);
    assert.equal(sends.length, beforeNotices + 3);
    assert.ok(sends.slice(beforeNotices).every(message => !message.text.includes('synthetic private body')));
    await webhook({ message_id: 1104, text: '/pending' });
    assert.match(sends.at(-1).text, /تقرير الاستعادة التجريبي[^\n]+#1101/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 1104);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);
    await runtime.dispose();
    runtime = undefined;
    const recovered = new DatabaseSync(recoveryStore, { readOnly: true });
    try {
      const get = recovered.prepare('SELECT value FROM settings WHERE key=?');
      assert.deepEqual(JSON.parse(get.get('pending_report:7:1102').value), { recoveryNotice: 'unconfirmed' });
      assert.equal(get.get('pending_report:7:1103').value, '{}');
    } finally { recovered.close(); }
    console.log('Local workerd did not replay a report recovery notice after a wrapped Telegram timeout and restart, but retried a definite rejection.');

    const legacyPages = ['Synthetic accepted legacy page', 'Synthetic rejected legacy page', 'Synthetic last legacy page'];
    const legacyKey = 'pending_report:7:1105';
    const legacy = new DatabaseSync(recoveryStore);
    try {
      legacy.prepare('INSERT INTO settings(key,value) VALUES (?,?)')
        .run(legacyKey, JSON.stringify({ pages: legacyPages, next: 1 }));
    } finally { legacy.close(); }
    const readLegacyProgress = () => {
      const disk = new DatabaseSync(recoveryStore, { readOnly: true });
      try { return JSON.parse(disk.prepare('SELECT value FROM settings WHERE key=?').get(legacyKey).value); }
      finally { disk.close(); }
    };
    runtime = boot();
    const legacyCommand = { message_id: 1105, text: '/pending' };
    const beforeLegacy = sends.length;
    reportPageOutcomes.set(legacyPages[1], 'rejected');
    await webhook(legacyCommand, null);
    assert.deepEqual(sends.slice(beforeLegacy).map(message => message.text), [legacyPages[1]]);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(readLegacyProgress(), { pages: legacyPages.slice(1), next: 0, confirmedPrefix: 1 });

    runtime = boot();
    reportPageOutcomes.set(legacyPages[2], 'missing-receipt');
    await webhook(legacyCommand, null);
    assert.deepEqual(sends.slice(beforeLegacy).map(message => message.text), [legacyPages[1], ...legacyPages.slice(1)]);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(readLegacyProgress(), { unconfirmed: true, confirmed: 2, total: 3 });

    runtime = boot();
    await webhook(legacyCommand);
    assert.equal(sends.length, beforeLegacy + 3);
    await webhook({ message_id: 1106, text: '/pending' });
    assert.match(sends.at(-1).text, /تقرير الاستعادة التجريبي[^\n]+#1101/u);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);
    console.log('Local workerd resumed a legacy private report from its unsent suffix and retained absolute receipt counts.');

    const holdCommand = { message_id: 1107, text: '/kpihold 1101 hold' };
    const beforeHold = sends.length;
    await webhook(holdCommand);
    await webhook(holdCommand);
    assert.equal(sends.length, beforeHold + 1);
    assert.match(sends.at(-1).text, /استثناء تقييم من Google Sheets متاح في n8n فقط/u);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);
    console.log('Local workerd declined the n8n-only hold command without applying or repeating it.');

    const holdsReport = { message_id: 1108, text: '/kpiholds ٢٠٢٦-١٢' };
    await webhook(holdsReport);
    await webhook(holdsReport);
    assert.equal(sends.length, beforeHold + 2);
    assert.match(sends.at(-1).text, /قائمة استثناءات Google Sheets متاحة في n8n فقط/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 1108);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);

    const missingPlan = { message_id: 1109, text: '/planmissing ٢٠٢٦-١٢ id a' };
    await webhook(missingPlan);
    await webhook(missingPlan);
    assert.equal(sends.length, beforeHold + 3);
    assert.match(sends.at(-1).text, /عرض التكليفات بلا ملف خطة في Google Sheets متاح في n8n فقط/u);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);

    const planPreview = { message_id: 1110, text: '/planpreview ١١٠١' };
    await webhook(planPreview);
    await webhook(planPreview);
    assert.equal(sends.length, beforeHold + 4);
    assert.match(sends.at(-1).text, /معاينة خطة Google Sheets متاحة في n8n فقط/u);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);

    const planConflicts = { message_id: 1111, text: '/planconflicts ٢٠٢٦-١٢ id a' };
    await webhook(planConflicts);
    await webhook(planConflicts);
    assert.equal(sends.length, beforeHold + 5);
    assert.match(sends.at(-1).text, /عرض تعارضات أسابيع خطة Google Sheets متاح في n8n فقط/u);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);

    const missingKpi = { message_id: 1112, text: '/kpimissing ٢٠٢٦-١٢ id a' };
    await webhook(missingKpi);
    await webhook(missingKpi);
    assert.equal(sends.length, beforeHold + 6);
    assert.match(sends.at(-1).text, /عرض التقييمات بلا ملف شهر في Google Sheets متاح في n8n فقط/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 1112);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);

    const unplacedKpi = { message_id: 1113, text: '/kpiunplaced id a' };
    await webhook(unplacedKpi);
    await webhook(unplacedKpi);
    assert.equal(sends.length, beforeHold + 7);
    assert.match(sends.at(-1).text, /عرض تقييمات Google Sheets التي لم يُحدَّد شهرها متاح في n8n فقط/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 1113);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);

    const planDates = { message_id: 1114, text: '/plandates id a' };
    await webhook(planDates);
    await webhook(planDates);
    assert.equal(sends.length, beforeHold + 8);
    assert.match(sends.at(-1).text, /عرض تكليفات خطة Google Sheets التي لم يُحدَّد شهرها متاح في n8n فقط/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 1114);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);

    const planTiming = { message_id: 1115, text: '/plantiming ٢٠٢٧-٠١ id a' };
    await webhook(planTiming);
    await webhook(planTiming);
    assert.equal(sends.length, beforeHold + 9);
    assert.match(sends.at(-1).text, /عرض توقيت تسليم تكليفات خطة Google Sheets متاح في n8n فقط/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 1115);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRecovery);

    stateDir = mkdtempSync(join(dataDir, 'grouped-kpi-probe-'));
    await restart();
    const groupedText = [
      'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢ بنسبة ٨٠٪',
      String.fromCharCode(96).repeat(3), // A copied fence with no closing marker.
      'تقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-١٣ بنسبة ٪٩٠',
      'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ١٠١٪',
    ].join('\n');
    const groupedForward = { ...forward, message_id: 1201, text: groupedText };
    const noSideEffects = [downloads.length, reminderAttempts.length];
    await webhook(groupedForward);
    const groupedCardId = 100 + sends.length;
    assert.match(sends.at(-1).text, /رسالة #1201[\s\S]+حوّل كل تقييم في رسالة منفصلة/u);
    assert.match(sends.at(-1).text, /صحّح فترة أحد التقييمات/u);
    assert.match(sends.at(-1).text, /صحّح النسبة في أحد التقييمات/u);

    await restart();
    const reportCommand = { message_id: 1202, text: '/pending تقييمات مجمعة #أحمد' };
    const groupedLookup = { message_id: 1203, text: '/kpigroup ١٢٠١' };
    const beforeGroupedSends = sends.length, beforeGroupedEdits = edits.length;
    await update(coordinatorMessage({ ...reportCommand, from: { id: 8 } }), { ok: true, ignored: true });
    await update(coordinatorMessage({ ...groupedLookup, chat: { id: 7, type: 'group' } }), { ok: true, ignored: true });
    assert.deepEqual([sends.length, edits.length], [beforeGroupedSends, beforeGroupedEdits]);

    await webhook(groupedForward); // The original forward may be replayed after restart.
    assert.deepEqual([sends.length, edits.length], [beforeGroupedSends, beforeGroupedEdits]);
    await webhook(reportCommand);
    assert.equal(sends.length, beforeGroupedSends + 1);
    assert.match(sends.at(-1).text, /\/kpigroup 1201/u);
    assert.doesNotMatch(sends.at(-1).text, /جودة الشرح|جودة التلاخيص|٨٠٪|٢٠٢٦-١٢/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 1202);
    await webhook(groupedLookup);
    assert.equal(edits.length, beforeGroupedEdits + 1);
    assert.equal(edits.at(-1).message_id, groupedCardId);
    assert.match(edits.at(-1).text, /حوّل كل تقييم في رسالة منفصلة/u);
    assert.match(edits.at(-1).text, /صحّح فترة أحد التقييمات/u);
    assert.match(edits.at(-1).text, /صحّح النسبة في أحد التقييمات/u);
    await webhook({ message_id: 1204, text: '/sync' });
    assert.match(sends.at(-1).text, /\/pending تقييمات مجمعة/u);
    assert.match(sends.at(-1).text, /مزامنة Google Sheets غير متاحة في نسخة Cloudflare/u);
    const groupedButton = label => edits.at(-1)?.reply_markup?.inline_keyboard.flat()
      .find(button => button.text === label)?.callback_data;
    const dismissGroup = groupedButton('تم فصل التقييمات');
    assert.ok(dismissGroup, 'the saved group has a dismiss button');
    const wrongSender = buttonTap(groupedCardId, dismissGroup);
    wrongSender.callback_query.from.id = 8;
    const beforeWrongSender = [edits.length, answers.length, sends.length];
    await update(wrongSender, { ok: true, ignored: true });
    assert.deepEqual([edits.length, answers.length, sends.length], beforeWrongSender);

    await press(groupedCardId, dismissGroup);
    assert.match(edits.at(-1).text, /أُخرجت من القائمة دون مزامنة الرسالة الأصلية/u);
    await runtime.dispose();
    runtime = undefined;
    const groupedFilename = findDisposableTracker(stateDir, []);
    const dismissStore = new DatabaseSync(groupedFilename, { readOnly: true });
    try {
      const receipt = dismissStore.prepare('SELECT value FROM settings WHERE key=?').get('grouped_kpi_ack:1201');
      assert.match(receipt?.value, /^v1:[a-f0-9]{64}$/u);
    } finally { dismissStore.close(); }
    runtime = boot();
    await webhook({ ...reportCommand, message_id: 1205 });
    assert.match(sends.at(-1).text, /لا توجد تقييمات مجمّعة/u);
    await webhook({ message_id: 1206, text: '/sync' });
    assert.doesNotMatch(sends.at(-1).text, /\/pending تقييمات مجمعة/u);
    await webhook({ ...groupedLookup, message_id: 1207 });
    const restoreGroup = groupedButton('إرجاع إلى قائمة التقييمات المجمّعة');
    assert.ok(restoreGroup, 'the original archive card still opens after dismissal and restart');
    await press(groupedCardId, restoreGroup);
    const beforeStaleDismiss = edits.length;
    await press(groupedCardId, dismissGroup);
    assert.equal(edits.length, beforeStaleDismiss);
    assert.match(answers.at(-1).text, /افتح أحدث بطاقة/u);
    await webhook({ ...reportCommand, message_id: 1208 });
    assert.match(sends.at(-1).text, /\/kpigroup 1201/u);
    assert.deepEqual([downloads.length, reminderAttempts.length], noSideEffects);
    await runtime.dispose();
    runtime = undefined;
    const groupedStore = new DatabaseSync(groupedFilename, { readOnly: true });
    try {
      const rows = groupedStore.prepare('SELECT id,original_text,review,card_id FROM messages ORDER BY id').all()
        .map(row => ({ ...row }));
      assert.deepEqual(rows, [{ id: 1201, original_text: groupedText, review: 'pending', card_id: groupedCardId }]);
      assert.equal(groupedStore.prepare('SELECT value FROM settings WHERE key=?').get('grouped_kpi_ack:1201'), undefined);
    } finally { groupedStore.close(); }
    console.log('Local workerd held a mixed-format KPI group with a dangling fence and reopened it after restart without changing its archive or exporting.');

    stateDir = mkdtempSync(join(dataDir, 'copied-trainer-tag-probe-'));
    const copiedTagDirectory = { TRAINERS_JSON: { type: 'json', value: JSON.stringify([
      { id: 'a', name: 'أحمد', alias: 'أحمد', telegram_id: '22' },
      { id: 'b', name: 'سامي', alias: 'سامي', telegram_id: '23' },
    ]) } };
    runtime = boot(copiedTagDirectory);
    const copiedTagText = 'أرسل التقرير يوم ٢٠٩٦-٠١-١٥ الساعة ١٧:٣٠';
    await webhook({ ...forward, message_id: 1251, text: copiedTagText });
    const copiedTagCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /المدرب: أحمد/u);
    await runtime.dispose();
    runtime = undefined;

    const copiedTagPath = findDisposableTracker(stateDir, [1251]);
    const copiedTagTask = db => db.prepare('SELECT trainer_id,due_at FROM tasks WHERE id=1251').get();
    const copiedTagArchive = db => db.prepare('SELECT trainer_id,draft,original_text FROM messages WHERE id=1251').get();
    const copiedTagSeed = new DatabaseSync(copiedTagPath);
    let copiedTagInitial;
    try {
      copiedTagInitial = copiedTagTask(copiedTagSeed);
      assert.equal(copiedTagInitial.trainer_id, 'a');
      assert.ok(copiedTagInitial.due_at);
      copiedTagSeed.prepare("INSERT INTO settings(key,value) VALUES('card_reply:7:1252','1')").run();
    } finally { copiedTagSeed.close(); }
    const copiedTagReply = { message_id: 1252, text: '\u200f#سامي\u061c',
      reply_to_message: { message_id: copiedTagCard } };
    const beforeCopiedTag = edits.length;
    runtime = boot(copiedTagDirectory);
    await webhook(copiedTagReply);
    assert.equal(edits.length, beforeCopiedTag);
    await webhook({ ...copiedTagReply, message_id: 1253 });
    assert.equal(edits.length, beforeCopiedTag + 1);
    const confirmCopiedTag = edits.at(-1).reply_markup.inline_keyboard.flat()
      .find(button => button.text === 'تأكيد التعديل')?.callback_data;
    assert.ok(confirmCopiedTag);
    await runtime.dispose();
    runtime = undefined;
    const stagedCopiedTag = new DatabaseSync(copiedTagPath, { readOnly: true });
    try {
      assert.deepEqual(copiedTagTask(stagedCopiedTag), copiedTagInitial);
      assert.equal(JSON.parse(copiedTagArchive(stagedCopiedTag).draft).trainer_id, 'b');
    } finally { stagedCopiedTag.close(); }
    runtime = boot(copiedTagDirectory);
    await press(copiedTagCard, confirmCopiedTag);
    assert.match(edits.at(-1).text, /المدرب: سامي/u);
    const afterCopiedTag = edits.length;
    await webhook(copiedTagReply);
    await webhook({ ...copiedTagReply, message_id: 1253 });
    assert.equal(edits.length, afterCopiedTag);
    await runtime.dispose();
    runtime = undefined;
    const confirmedCopiedTag = new DatabaseSync(copiedTagPath, { readOnly: true });
    try {
      assert.deepEqual({ ...copiedTagTask(confirmedCopiedTag) }, { ...copiedTagInitial, trainer_id: 'b' });
      assert.deepEqual({ ...copiedTagArchive(confirmedCopiedTag) },
        { trainer_id: 'b', draft: null, original_text: copiedTagText });
    } finally { confirmedCopiedTag.close(); }
    console.log('Local workerd ignored a copied trainer reply from the old receipt namespace, confirmed only a fresh reply, and preserved its deadline.');

    stateDir = mkdtempSync(join(dataDir, 'recorded-kpi-card-probe-'));
    runtime = boot();
    const score = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
    await webhook({ ...forward, message_id: 1301, text: score });
    await runtime.dispose();
    runtime = undefined;
    const scoreFilename = findDisposableTracker(stateDir, []);
    const readScore = () => {
      const db = new DatabaseSync(scoreFilename, { readOnly: true });
      try {
        return db.prepare(`SELECT id,original_text,trainer_id,review,revision,card_id FROM messages WHERE id=1301`).get();
      } finally { db.close(); }
    };
    const recorded = readScore();
    assert.equal(recorded?.review, 'recorded');
    assert.equal(recorded.original_text, score);
    const command = { message_id: 1302, text: '/kpicard ١٣٠١' };
    const beforeScoreCard = [sends.length, edits.length, downloads.length, reminderAttempts.length];
    runtime = boot();
    await update(coordinatorMessage({ ...command, from: { id: 8 } }), { ok: true, ignored: true });
    await update(coordinatorMessage({ ...command, chat: { id: 7, type: 'group' } }), { ok: true, ignored: true });
    assert.deepEqual([sends.length, edits.length, downloads.length, reminderAttempts.length], beforeScoreCard);
    await webhook(command);
    await webhook(command);
    assert.deepEqual([sends.length, edits.length, downloads.length, reminderAttempts.length],
      [beforeScoreCard[0] + 1, beforeScoreCard[1] + 1, ...beforeScoreCard.slice(2)]);
    assert.equal(edits.at(-1).message_id, recorded.card_id);
    assert.match(edits.at(-1).text, /فترة التقييم المحدّدة: 2026-12 · الأسبوع 4/u);
    assert.match(sends.at(-1).text, /بطاقة التقييم #1301/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, recorded.card_id);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(readScore(), recorded);
    console.log('Local workerd reopened a private, recorded KPI card after restart without changing the saved evaluation or exporting.');

    // Model an archive saved by the previous parser without re-ingesting it.
    const oldText = score + '\nتقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١ بِنِسْبَة ٪٩٠';
    const readExportState = db => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'export_*' ORDER BY key").all();
    const oldArchive = new DatabaseSync(scoreFilename);
    let exportsBeforeReview;
    try {
      assert.equal(oldArchive.prepare('UPDATE messages SET original_text=? WHERE id=1301').run(oldText).changes, 1);
      exportsBeforeReview = readExportState(oldArchive);
    } finally { oldArchive.close(); }
    const beforeOldReview = [sends.length, edits.length, downloads.length, reminderAttempts.length];
    const oldList = { message_id: 1303, text: '/pending تقييمات قديمة #أحمد' };
    runtime = boot();
    await update(coordinatorMessage({ ...oldList, from: { id: 8 } }), { ok: true, ignored: true });
    await update(coordinatorMessage({ ...oldList, chat: { id: 7, type: 'group' } }), { ok: true, ignored: true });
    assert.deepEqual([sends.length, edits.length, downloads.length, reminderAttempts.length], beforeOldReview);
    await webhook(oldList);
    await webhook(oldList);
    assert.deepEqual([sends.length, edits.length, downloads.length, reminderAttempts.length],
      [beforeOldReview[0] + 1, ...beforeOldReview.slice(1)]);
    assert.deepEqual([...sends.at(-1).text.matchAll(/\/kpicard (\d+)/gu)].map(match => match[1]), ['1301']);
    assert.match(sends.at(-1).text, /صيغة نسبة تعرّف عليها البوت لاحقًا/u);
    assert.doesNotMatch(sends.at(-1).text, /جودة الشرح|جودة التلاخيص|٨٠|٩٠|٢٠٢٦|٢٠٢٧/u);
    await webhook({ ...command, message_id: 1304 });
    assert.deepEqual([sends.length, edits.length, downloads.length, reminderAttempts.length],
      [beforeOldReview[0] + 2, beforeOldReview[1] + 1, ...beforeOldReview.slice(2)]);
    assert.equal(edits.at(-1).message_id, recorded.card_id);
    assert.match(edits.at(-1).text, /قد تكون الدرجة الأولى تزامنت بالفعل/u);
    assert.doesNotMatch(edits.at(-1).text, /لم تُسجّل أي درجة للمزامنة/u);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual({ ...readScore() }, { ...recorded, original_text: oldText });
    const checkedArchive = new DatabaseSync(scoreFilename, { readOnly: true });
    try { assert.deepEqual(readExportState(checkedArchive), exportsBeforeReview); }
    finally { checkedArchive.close(); }
    console.log('Local workerd privately reviewed a vocalized legacy KPI after restart without rewriting the archived row or requesting export.');

    for (const fixture of [
      {
        key: 'wrong-task',
        breakLink: 'UPDATE messages SET task_id=1402 WHERE id=1401',
        repair: 'UPDATE messages SET task_id=id WHERE id=1401 AND task_id=1402',
        reason: 'الطلب مرتبط بتكليف آخر',
      },
      {
        key: 'unrecorded-request',
        breakLink: "UPDATE messages SET review='pending' WHERE id=1401",
        repair: "UPDATE messages SET review='recorded' WHERE id=1401 AND review='pending'",
        reason: 'الطلب غير مسجّل',
      },
    ]) {
      stateDir = mkdtempSync(join(dataDir, `request-card-${fixture.key}-probe-`));
      runtime = boot();
      const brokenText = 'يرجى إرسال ملف الاختبار الأول';
      await webhook({ ...forward, message_id: 1401, text: brokenText });
      await webhook({ ...forward, message_id: 1402, text: 'يرجى إرسال ملف الاختبار الثاني' });
      await runtime.dispose();
      runtime = undefined;
      const cardFilename = findDisposableTracker(stateDir, [1401, 1402]);
      const cardRows = db => db.prepare(`SELECT id,task_id,review,pending_view,card_id,card_creation_unconfirmed,revision
        FROM messages ORDER BY id`).all();
      const cardTasks = db => db.prepare('SELECT * FROM tasks ORDER BY id').all();
      const seedCards = new DatabaseSync(cardFilename);
      let queuedCards, unchangedTasks;
      try {
        // Stage two synthetic updates, one with an inconsistent archived request.
        seedCards.exec(`BEGIN;
          UPDATE messages SET pending_view='{}' WHERE id IN (1401,1402);
          UPDATE tasks SET due_at='2027-02-30T12:00:00Z', due_draft='{synthetic deadline draft'
            WHERE id IN (1401,1402);
          ${fixture.breakLink};
          COMMIT;`);
        queuedCards = cardRows(seedCards);
        unchangedTasks = cardTasks(seedCards);
        assert.ok(queuedCards.every(row => row.card_id > 0));
      } finally { seedCards.close(); }

      runtime = boot();
      const beforeCardEdits = edits.length, beforeCardDownloads = downloads.length;
      const probeSync = async (message_id, retryable) => {
        await webhook({ message_id, text: '/sync' });
        const report = sends.at(-1).text;
        assert.match(report, new RegExp(`بطاقات بانتظار الإرسال: ${retryable} ·`, 'u'));
        assert.match(report, /بطاقات موقوفة بسبب رابط طلب غير صالح: 1[^\n]*\/pending بطاقات موقوفة/u);
        assert.ok(!report.includes(brokenText));
      };
      const probeDeadlineLists = async (firstId, blocked) => {
        const before = [edits.length, downloads.length, reminderAttempts.length];
        await webhook({ message_id: firstId, text: '/sync' });
        const report = sends.at(-1).text;
        assert.match(report, /مواعيد محفوظة غير صالحة لكلّ المدرّبين: 2/u);
        assert.match(report, blocked
          ? /مسودّات موعد غير قابلة للقراءة: 2 · \/task 1402\n/u
          : /مسودّات موعد غير قابلة للقراءة: 2 · \/task 1401، \/task 1402\n/u);
        assert.ok(!report.includes(brokenText));
        assert.doesNotMatch(report, /synthetic deadline draft|2027-02-30/u);
        for (const [offset, command] of ['/pending مسودات موعد تالفة', '/pending مواعيد غير صالحة'].entries()) {
          await webhook({ message_id: firstId + offset + 1, text: command });
          const page = sends.at(-1).text;
          assert.match(page, /\/task 1402\b/u);
          if (blocked) {
            assert.match(page, /#1401 · رابط الطلب غير صالح/u);
            assert.match(page, /\/pending روابط الطلبات/u);
            assert.doesNotMatch(page, /\/task 1401\b/u);
          } else {
            assert.match(page, /\/task 1401\b/u);
            assert.doesNotMatch(page, /رابط الطلب غير صالح/u);
          }
          assert.doesNotMatch(page, /synthetic deadline draft|2027-02-30/u);
        }
        await webhook({ message_id: firstId + 3, text: '/pending روابط الطلبات' });
        const links = sends.at(-1).text;
        if (blocked) {
          const problem = fixture.key === 'wrong-task' ? 'الطلب مرتبط برقم تكليف مختلف' : fixture.reason;
          assert.ok(links.includes(`#1401 · ${problem}`));
          assert.doesNotMatch(links, /#1402/u);
        } else {
          assert.match(links, /لا توجد روابط طلبات أخرى تحتاج إلى مراجعة/u);
        }
        assert.deepEqual([edits.length, downloads.length, reminderAttempts.length], before);
      };
      await probeSync(1403, 1);
      await probeDeadlineLists(1410, true);
      await webhook({ message_id: 1404, text: '/pending بطاقات' });
      assert.match(sends.at(-1).text, /رسالة #1401[^\n]+رابط الطلب غير صالح/u);
      assert.match(sends.at(-1).text, /رسالة #1402[^\n]+\/task 1402/u);
      assert.doesNotMatch(sends.at(-1).text, /\/(?:task|card) 1401/u);
      await webhook({ message_id: 1407, text: '/pending بطاقات موقوفة' });
      const blockedReport = sends.at(-1).text;
      assert.match(blockedReport, new RegExp(`رسالة #1401[^\\n]+رابط الطلب غير صالح: ${fixture.reason}`, 'u'));
      assert.doesNotMatch(blockedReport, /رسالة #1402|\/(?:task|card) 1401/u);
      assert.ok(!blockedReport.includes(brokenText));
      const lookupCommands = [
        { message_id: 1405, text: '/card ١٤٠١' },
        { message_id: 1461, text: '/task ١٤٠١' },
      ];
      const beforeLookup = [edits.length, downloads.length, reminderAttempts.length];
      for (const [index, lookup] of lookupCommands.entries()) {
        await webhook(lookup);
        const notice = sends.at(-1).text;
        assert.match(notice, /رابط الطلب المحفوظ للتكليف غير صالح/u);
        assert.ok(!notice.includes(brokenText));
        const shortcut = notice.split('\n').at(-1);
        assert.equal(shortcut, '/pending بطاقات موقوفة بعد 1400');
        const follow = { message_id: 1462 + index, text: shortcut };
        await webhook(follow);
        const report = sends.at(-1).text;
        assert.deepEqual(Array.from(report.matchAll(/• رسالة #(\d+)/gu), match => match[1]), ['1401']);
        assert.ok(report.includes(fixture.reason));
        assert.ok(!report.includes(brokenText));
        const after = sends.length;
        await webhook(lookup);
        await webhook(follow);
        assert.equal(sends.length, after, 'replayed commands do not duplicate the review messages');
      }
      assert.deepEqual([edits.length, downloads.length, reminderAttempts.length], beforeLookup);
      await tick(200);
      assert.deepEqual(edits.slice(beforeCardEdits).map(edit => edit.message_id), [queuedCards[1].card_id]);
      const pause = fixture.key === 'wrong-task'
        ? JSON.stringify({ until: Date.now() + 180_000, attempts: 1 }) : null;
      const retryKey = 'scheduled_telegram_throttle';
      if (pause) {
        await runtime.dispose();
        runtime = undefined;
        const store = new DatabaseSync(cardFilename);
        try { store.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(retryKey, pause); }
        finally { store.close(); }
        runtime = boot();
      } else await restart();
      const afterRestart = [sends.length, edits.length, downloads.length, reminderAttempts.length];
      for (const lookup of lookupCommands) await webhook(lookup);
      assert.deepEqual([sends.length, edits.length, downloads.length, reminderAttempts.length], afterRestart);
      await probeSync(1406, 0);
      await probeDeadlineLists(1414, true);
      if (pause) {
        const beforeList = edits.length;
        await webhook({ message_id: 1422, text: '/pending بطاقات' });
        assert.match(sends.at(-1).text, /رسالة #1401[^\n]+رابط الطلب غير صالح/u);
        assert.match(sends.at(-1).text, /البطاقات الموقوفة لا تُرسل قبل تصحيح رابط الطلب[^\n]+\/pending بطاقات موقوفة/u);
        assert.doesNotMatch(sends.at(-1).text, /مؤجّلة|تحاول الجدولة|رسالة #1402/u);
        assert.equal(edits.length, beforeList);
      }
      await tick(200);
      assert.equal(edits.length, beforeCardEdits + 1);
      assert.equal(downloads.length, beforeCardDownloads);
      await runtime.dispose();
      runtime = undefined;
      const cardCheck = new DatabaseSync(cardFilename, { readOnly: true });
      try {
        const [blocked, delivered] = cardRows(cardCheck);
        assert.deepEqual(blocked, queuedCards[0]);
        assert.equal(delivered.pending_view, null);
        assert.equal(delivered.card_id, queuedCards[1].card_id);
        assert.deepEqual(cardTasks(cardCheck), unchangedTasks);
      } finally { cardCheck.close(); }
      // Model a corrected archive snapshot, not a production repair command.
      const repairedArchive = new DatabaseSync(cardFilename);
      try {
        assert.equal(repairedArchive.prepare(fixture.repair).run().changes, 1);
        if (pause) assert.equal(repairedArchive.prepare('SELECT value FROM settings WHERE key=?').get(retryKey)?.value, pause);
      } finally { repairedArchive.close(); }
      runtime = boot();
      await webhook({ message_id: 1408, text: '/sync' });
      assert.match(sends.at(-1).text, /بطاقات بانتظار الإرسال: 1 ·/u);
      assert.doesNotMatch(sends.at(-1).text, /بطاقات موقوفة بسبب رابط طلب غير صالح/u);
      await webhook({ message_id: 1409, text: '/pending بطاقات موقوفة' });
      assert.match(sends.at(-1).text, /لا توجد بطاقات موقوفة/u);
      await probeDeadlineLists(1418, false);
      const beforeRepairCards = sends.filter(message => message.reply_markup).length;
      const beforeRepairReminders = reminderAttempts.length;
      if (pause) {
        await webhook({ message_id: 1423, text: '/pending بطاقات' });
        assert.match(sends.at(-1).text, /رسالة #1401[^\n]+\/task 1401/u);
        assert.match(sends.at(-1).text, /إعادة محاولة البطاقات مؤجّلة حتى نحو [^\n]+بتوقيت القدس/u);
        assert.doesNotMatch(sends.at(-1).text, /لا تُرسل قبل تصحيح رابط الطلب|رابط الطلب غير صالح/u);
        assert.equal(edits.length, beforeCardEdits + 1, 'the list does not send the repaired card');
      }
      await tick(200);
      if (pause) {
        assert.equal(edits.length, beforeCardEdits + 1, 'the scheduled tick respects the saved wait');
        await runtime.dispose();
        runtime = undefined;
        const store = new DatabaseSync(cardFilename);
        try {
          // Move the synthetic delay into the past while retaining the same
          // saved state shape. This avoids sleeping for a provider timeout.
          const saved = store.prepare('SELECT value FROM settings WHERE key=?').get(retryKey);
          assert.equal(saved?.value, pause);
          store.prepare('UPDATE settings SET value=? WHERE key=?')
            .run(JSON.stringify({ until: Date.now() - 1000, attempts: 1 }), retryKey);
        } finally { store.close(); }
        runtime = boot();
      } else await restart();
      await tick(200);
      assert.deepEqual(edits.slice(beforeCardEdits).map(edit => edit.message_id),
        [queuedCards[1].card_id, queuedCards[0].card_id]);
      assert.equal(sends.filter(message => message.reply_markup).length, beforeRepairCards);
      assert.equal(reminderAttempts.length, beforeRepairReminders);
      assert.equal(downloads.length, beforeCardDownloads);
      await runtime.dispose();
      runtime = undefined;
      const repairedCheck = new DatabaseSync(cardFilename, { readOnly: true });
      try {
        assert.deepEqual(cardRows(repairedCheck).map(row => ({ ...row })), queuedCards.map(row => ({ ...row, task_id: row.id, review: 'recorded', pending_view: null })));
        assert.deepEqual(cardTasks(repairedCheck), unchangedTasks);
      } finally { repairedCheck.close(); }
      console.log(`Local workerd kept the ${fixture.key} card blocked across restart and reopened its deadline shortcuts only after archive repair.`);
      if (pause) console.log('Local workerd showed the Telegram wait only after card-link repair and delivered the pending card once after expiry.');

      if (fixture.key === 'unrecorded-request') {
        // Isolate the open-task diagnostic from queued cards, deadlines, and reminders.
        const diagnosticStore = new DatabaseSync(cardFilename);
        let expectedTasks, expectedCards;
        try {
          diagnosticStore.exec(`BEGIN;
            UPDATE tasks SET due_at=NULL,due_draft=NULL WHERE id IN (1401,1402);
            UPDATE tasks SET status='done' WHERE id=1402;
            UPDATE messages SET review='pending',pending_view=NULL WHERE id IN (1401,1402);
            COMMIT;`);
          expectedTasks = cardTasks(diagnosticStore);
          expectedCards = cardRows(diagnosticStore);
          assert.ok(expectedCards.every(row => row.pending_view === null));
        } finally { diagnosticStore.close(); }
        const effects = () => [edits.length, downloads.length, reminderAttempts.length,
          sends.filter(message => message.reply_markup).length];
        const before = effects();
        runtime = boot();
        const countLine = /تكليفات مفتوحة بروابط طلبات غير صالحة: 1 · \/pending روابط الطلبات(?:\n|$)/u;
        const readReport = async (id, present) => {
          const report = await status(id);
          if (present) assert.match(report, countLine);
          else assert.doesNotMatch(report, /تكليفات مفتوحة بروابط طلبات غير صالحة/u);
          assert.doesNotMatch(report, /(?:بطاقات بانتظار الإرسال|تذكيرات مستحقة لم تُرسل): [1-9]/u);
          assert.doesNotMatch(report, /140[12]|بطاقات موقوفة بسبب رابط طلب|مواعيد محفوظة غير صالحة/u);
          assert.ok(!report.includes(brokenText));
        };
        await readReport(1422, true);
        await webhook({ message_id: 1464, text: '/task 1401' });
        const openShortcut = sends.at(-1).text.split('\n').at(-1);
        assert.equal(openShortcut, '/pending روابط الطلبات بعد 1400');
        await webhook({ message_id: 1423, text: openShortcut });
        assert.match(sends.at(-1).text, /#1401 · الطلب غير مسجّل/u);
        assert.doesNotMatch(sends.at(-1).text, /#1402/u);
        await webhook({ message_id: 1465, text: '/task 1402' });
        assert.match(sends.at(-1).text, /راجع الأرشيف/u);
        assert.doesNotMatch(sends.at(-1).text, /\/pending/u);
        await runtime.dispose();
        runtime = undefined;
        const repairedStore = new DatabaseSync(cardFilename);
        try {
          assert.deepEqual(cardTasks(repairedStore), expectedTasks);
          assert.deepEqual(cardRows(repairedStore), expectedCards);
          assert.equal(repairedStore.prepare(fixture.repair).run().changes, 1);
          expectedCards = cardRows(repairedStore);
        } finally { repairedStore.close(); }

        runtime = boot();
        await readReport(1424, false);
        await webhook({ message_id: 1425, text: '/pending روابط الطلبات' });
        assert.match(sends.at(-1).text, /لا توجد روابط طلبات أخرى تحتاج إلى مراجعة/u);
        assert.deepEqual(effects(), before);
        await runtime.dispose();
        runtime = undefined;
        const finalDiagnostic = new DatabaseSync(cardFilename, { readOnly: true });
        try {
          assert.deepEqual(cardTasks(finalDiagnostic), expectedTasks);
          assert.deepEqual(cardRows(finalDiagnostic), expectedCards);
        } finally { finalDiagnostic.close(); }
        console.log('Local workerd cleared the private open-task link count after archive repair and restart, ignoring a closed task throughout.');

        const proposedDraft = JSON.stringify({ type: 'note', trainer_id: 'a', task_id: null });
        const stageDrafts = new DatabaseSync(cardFilename);
        const savedDrafts = db => db.prepare('SELECT id,review,type,task_id,draft,card_id FROM messages ORDER BY id').all();
        let beforeDrafts;
        try {
          stageDrafts.prepare("UPDATE messages SET draft=?, review=CASE WHEN id=1401 THEN 'pending' ELSE 'recorded' END WHERE id IN (1401,1402)")
            .run(proposedDraft);
          beforeDrafts = savedDrafts(stageDrafts);
        } finally { stageDrafts.close(); }
        const beforeCorrection = effects();
        runtime = boot();
        const blockedDraftCommand = (await status(1432))
          .match(/منها مسودّات موقوفة بسبب رابط الطلب: 1 · (\/pending تصحيح موقوفة)$/mu)?.[1];
        assert.ok(blockedDraftCommand);
        await webhook({ message_id: 1433, text: blockedDraftCommand });
        const blockedOnlyReport = sends.at(-1);
        assert.equal(blockedOnlyReport.reply_parameters?.message_id, 1433);
        assert.match(blockedOnlyReport.text, /مسودّات التصحيح الموقوفة: 1/u);
        assert.match(blockedOnlyReport.text, /رسالة #1401[^\n]+الطلب غير مسجّل/u);
        assert.doesNotMatch(blockedOnlyReport.text, /رسالة #1402|\/correction|trainer_id/u);
        assert.ok(!blockedOnlyReport.text.includes(brokenText));
        assert.deepEqual(effects(), beforeCorrection);
        await webhook({ message_id: 1426, text: '/pending تصحيح' });
        const heldDraftReport = sends.at(-1).text;
        assert.match(heldDraftReport, /مسودّات التصحيح المعلّقة: 2/u);
        assert.match(heldDraftReport, /رسالة #1401[^\n]+مسودّة موقوفة: رابط الطلب غير صالح؛ الطلب غير مسجّل/u);
        assert.match(heldDraftReport, /رسالة #1402[^\n]+تصحيح بانتظار المراجعة/u);
        assert.match(heldDraftReport, /\/correction 1402\b/u);
        assert.match(heldDraftReport, /لمراجعة سبب إيقاف #1401/u);
        assert.equal(heldDraftReport.split('\n').at(-1), '/pending روابط الطلبات بعد 1400');
        assert.doesNotMatch(heldDraftReport, /\/correction 1401\b|trainer_id/u);
        assert.ok(!heldDraftReport.includes(brokenText));
        assert.deepEqual(effects(), beforeCorrection);
        await runtime.dispose();
        runtime = undefined;
        const restoreDraftLink = new DatabaseSync(cardFilename);
        try {
          assert.deepEqual(savedDrafts(restoreDraftLink), beforeDrafts);
          assert.equal(restoreDraftLink.prepare(fixture.repair).run().changes, 1);
          beforeDrafts = savedDrafts(restoreDraftLink);
        } finally { restoreDraftLink.close(); }

        runtime = boot();
        assert.doesNotMatch(await status(1431), /منها مسودّات موقوفة بسبب رابط الطلب/u);
        await webhook({ message_id: 1434, text: blockedDraftCommand });
        assert.equal(sends.at(-1).reply_parameters?.message_id, 1434);
        assert.match(sends.at(-1).text, /لا توجد مسودّات تصحيح موقوفة/u);
        assert.doesNotMatch(sends.at(-1).text, /140[12]|\/correction/u);
        await webhook({ message_id: 1427, text: '/pending تصحيح' });
        const repairedDraftReport = sends.at(-1).text;
        assert.match(repairedDraftReport, /مسودّات التصحيح المعلّقة: 2/u);
        assert.match(repairedDraftReport, /\/correction 1401\b/u);
        assert.doesNotMatch(repairedDraftReport, /مسودّة موقوفة|الطلب غير مسجّل|trainer_id/u);
        assert.deepEqual(effects(), beforeCorrection);
        await webhook({ message_id: 1428, text: '/correction 1401' });
        assert.equal(edits.at(-1).message_id, beforeDrafts[0].card_id);
        assert.match(edits.at(-1).text, /راجِع التعديل ثم أكّده لتطبيقه/u);
        assert.deepEqual(effects(), [beforeCorrection[0] + 1, ...beforeCorrection.slice(1)]);
        await runtime.dispose();
        runtime = undefined;
        const inspectedDraft = new DatabaseSync(cardFilename, { readOnly: true });
        try {
          assert.deepEqual(savedDrafts(inspectedDraft), beforeDrafts);
          assert.deepEqual(cardTasks(inspectedDraft), expectedTasks);
        } finally { inspectedDraft.close(); }
        console.log('Local workerd restored the correction shortcut after archive repair without applying either saved draft.');

        // This closed task cannot appear in the open-task repair queue, but its
        // correction draft must still show the actual reason after startup.
        const removeBacklink = new DatabaseSync(cardFilename);
        let closedDraftFixture;
        try {
          assert.equal(removeBacklink.prepare(
            "UPDATE messages SET task_id=NULL WHERE id=1402 AND review='recorded' AND pending_view IS NULL"
          ).run().changes, 1);
          closedDraftFixture = savedDrafts(removeBacklink);
          assert.deepEqual(closedDraftFixture.map(row => ({ ...row })),
            beforeDrafts.map(row => ({ ...row, task_id: row.id === 1402 ? null : row.task_id })));
        } finally { removeBacklink.close(); }
        const beforeClosedDraftReport = effects();
        runtime = boot();
        const closedDraftStatus = await status(1430);
        assert.match(closedDraftStatus, /مسودّات تصحيح معلّقة: 2[^\n]*\nمنها مسودّات موقوفة بسبب رابط الطلب: 1/u);
        assert.doesNotMatch(closedDraftStatus, /تكليفات مفتوحة بروابط طلبات غير صالحة|بطاقات موقوفة بسبب رابط طلب|140[12]/u);
        await webhook({ message_id: 1429, text: '/pending تصحيح id a' });
        const closedDraftReport = sends.at(-1).text;
        assert.match(closedDraftReport, /مسودّات التصحيح المعلّقة: 2/u);
        assert.match(closedDraftReport, /رسالة #1402[^\n]+مسودّة موقوفة: رابط الطلب غير صالح؛ الطلب بلا رقم تكليف مرتبط/u);
        assert.match(closedDraftReport, /^\/correction 1401$/mu);
        assert.doesNotMatch(closedDraftReport, /\/correction 1402\b|\/pending (?:روابط الطلبات|بطاقات موقوفة)|trainer_id/u);
        assert.ok(!closedDraftReport.includes(brokenText));
        await webhook({ message_id: 1435, text: blockedDraftCommand + ' id a' });
        const scopedBlocked = sends.at(-1);
        assert.equal(scopedBlocked.reply_parameters?.message_id, 1435);
        assert.match(scopedBlocked.text, /مسودّات التصحيح الموقوفة: 1 · المدرب المحفوظ: أحمد/u);
        assert.match(scopedBlocked.text, /رسالة #1402[^\n]+الطلب بلا رقم تكليف مرتبط/u);
        assert.doesNotMatch(scopedBlocked.text, /رسالة #1401|\/correction/u);
        assert.deepEqual(effects(), beforeClosedDraftReport);
        await runtime.dispose();
        runtime = undefined;
        const preservedClosedDraft = new DatabaseSync(cardFilename, { readOnly: true });
        try {
          assert.deepEqual(savedDrafts(preservedClosedDraft), closedDraftFixture);
          assert.deepEqual(cardTasks(preservedClosedDraft), expectedTasks);
        } finally { preservedClosedDraft.close(); }
        console.log('Local workerd explained a closed task’s missing request backlink after restart without offering an unusable shortcut.');
        console.log('Local workerd followed the blocked-draft report shortcut, then removed only the repaired item from the filtered list.');


      }
    }

    beginPhase('intake and media');
    stateDir = mkdtempSync(join(dataDir, 'courteous-request-probe-'));
    const sharedAliasDirectory = { TRAINERS_JSON: { type: 'json', value: JSON.stringify([
      { id: 'a', name: 'أحمد', alias: 'أحمد', telegram_id: '22' },
      { id: 'b', name: 'أحمد مروان', alias: 'أحمد', telegram_id: '23' },
    ]) } };
    runtime = boot(sharedAliasDirectory);
    const politeText = 'لو سمحت، إذا بتقدر، ابعتلي تقرير التجربة بتاريخ 2027-01-15 الساعة ١٧:٣٠؟';
    const questionText = 'لو سمحت، هل ممكن أعرف إذا وصل التقرير؟';
    const politeForward = { ...forward, message_id: 1501, text: politeText };
    const questionForward = { ...forward, message_id: 1502, text: questionText };
    const doNotSend = { ...forward, message_id: 1504, text: 'لو سمحت لا تبعتلي تقرير التجربة هسا' };
    const cancellation = { ...forward, message_id: 1505, text: 'الرجاء إلغاء تكليف تقرير التجربة' };
    const unassigned = { ...forward, message_id: 1509, text: 'يرجى إرسال جدول اللقاء التجريبي',
      forward_origin: { ...forward.forward_origin, sender_user: { id: 77 } } };
    const deliveryProhibitions = [
      'يرجى ألّا ترسل تقرير التجربة بكرا',
      'الرجاء لا ترسلوا التقرير',
      'لو سمحت لا تبعته اليوم',
    ].map((text, index) => ({ ...forward, message_id: 1514 + index, text }));
    const notNecessary = { ...forward, message_id: 1518, text: 'لو سمحت مش ضروري تبعت التقرير' };
    const doNotUpload = { ...forward, message_id: 1519, text: 'لو سمحت ما بدنا نرفع الملف' };
    const scopedWaiters = [doNotSend, cancellation, ...deliveryProhibitions, notNecessary, doNotUpload];
    const otherWaiter = { ...doNotSend, message_id: 1517, text: 'لو سمحت لا تبعتلي ملخص الورشة هسا',
      forward_origin: { ...forward.forward_origin, sender_user: { id: 23 } } };
    const allWaiters = [doNotSend, cancellation, unassigned, ...deliveryProhibitions, otherWaiter, notNecessary, doNotUpload];
    const politeNotes = [
      { ...forward, message_id: 1526, text: 'لو سمحت ملاحظة: الرابط للتجربة' },
      { ...forward, message_id: 1527, text: 'يرجى العلم أن الملف نسخة تجريبية' },
    ];
    const forwarded = [politeForward, questionForward, ...allWaiters, ...politeNotes];
    const scopedIntake = '/pending فرز id a';
    const beforePolite = [sends.length, edits.length, reminderAttempts.length, downloads.length];
    for (const message of forwarded) await webhook(message);
    assert.deepEqual([sends.length, edits.length], [beforePolite[0] + forwarded.length, beforePolite[1]]);
    const showIntake = async (message_id, text, waiters, total = waiters.length) => {
      await webhook({ message_id, text });
      const page = sends.at(-1);
      assert.ok(page.text.includes(`الرسائل بانتظار الفرز: ${total}`));
      const listed = [...page.text.matchAll(/^• رسالة #(\d+)/gmu)].map(([, id]) => Number(id));
      assert.deepEqual(listed, waiters.map(waiter => waiter.message_id));
      for (const message of forwarded) assert.ok(!page.text.includes(message.text));
      assert.equal(page.reply_parameters?.message_id, message_id);
      return page.text;
    };
    const firstIntake = await showIntake(1506, '/pending فرز', allWaiters);
    const firstScopedIntake = await showIntake(1510, scopedIntake, scopedWaiters);
    assert.match(firstScopedIntake, /المدرب المحفوظ: أحمد/u);
    assert.match(firstScopedIntake, /لعرض الرسائل غير المسندة، استخدم \/pending فرز بلا مدرب/u);
    await restart(sharedAliasDirectory);
    for (const message of forwarded) await webhook(message);
    assert.deepEqual([sends.length, edits.length], [beforePolite[0] + forwarded.length + 2, beforePolite[1]]);
    const beforeUnauthorized = sends.length;
    await webhook({ message_id: 1507, text: scopedIntake, from: { id: 22 } }, { ok: true, ignored: true });
    assert.equal(sends.length, beforeUnauthorized);
    assert.equal(await showIntake(1508, '/pending فرز', allWaiters), firstIntake);
    assert.equal(await showIntake(1511, scopedIntake, scopedWaiters), firstScopedIntake);
    assert.match(await showIntake(1512, '/pending فرز بلا مدرب', [unassigned]), / · بلا مدرّب/u);
    const beforeChoice = [edits.length, reminderAttempts.length, downloads.length];
    const sharedIntake = { message_id: 1520, text: '/pending فرز بعد ١٥١٧ #أحمد' };
    await webhook(sharedIntake);
    const choice = sends.at(-1).text;
    assert.match(choice, /أكثر من مدرب[^\n]+من البداية/u);
    assert.doesNotMatch(choice, /1517|رسالة #/u);
    const routes = [...choice.matchAll(/\/pending فرز id ([ab])$/gmu)].sort((a, b) => a[1].localeCompare(b[1]));
    assert.deepEqual(routes.map(match => match[1]), ['a', 'b']);
    await showIntake(1521, routes[0][0], scopedWaiters);
    await showIntake(1522, routes[1][0], [otherWaiter]);
    await showIntake(1523, '/pending فرز بعد 1504 id a', scopedWaiters.slice(1), scopedWaiters.length);
    const foreignIntakeCursor = { message_id: 1524, text: `/pending فرز بعد ${otherWaiter.message_id} id a` };
    await webhook(foreignIntakeCursor);
    assert.match(sends.at(-1).text, /رقم المتابعة غير متاح[^\n]+الأمر \/pending فرز id a/u);
    assert.doesNotMatch(sends.at(-1).text, /رسالة #|سامي/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 1524);
    const beforeForeignReplay = sends.length;
    await webhook(foreignIntakeCursor);
    assert.equal(sends.length, beforeForeignReplay);
    await showIntake(1525, '/pending فرز id a', scopedWaiters);
    const afterChoice = sends.length;
    await webhook(sharedIntake);
    assert.equal(sends.length, afterChoice);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeChoice);
    const intakeSync = await status(1513);
    assert.match(intakeSync, /رسائل بانتظار الفرز: 9 · \/pending فرز\nمنها بلا مدرّب: 1 · \/pending فرز بلا مدرب/u);
    assert.ok(forwarded.every(message => !intakeSync.includes(message.text)));
    await webhook({ message_id: 1503, text: '/pending ٢٠٢٧-٠١-١٥ id a' });
    assert.match(sends.at(-1).text, /تقرير التجربة[^\n]+2027-01-15 17:30[^\n]+\/task 1501/u);
    assert.doesNotMatch(sends.at(-1).text, /(?:#|\/task )(?:1502|1504|1505|1509|151[45689])|لو سمحت|وصل التقرير/u);
    assert.deepEqual([reminderAttempts.length, downloads.length], beforePolite.slice(2));
    await runtime.dispose();
    runtime = undefined;
    const politeStore = new DatabaseSync(findDisposableTracker(stateDir, [1501]), { readOnly: true });
    try {
      const entry = politeStore.prepare('SELECT title,status,due_at,last_reminder_for FROM tasks WHERE id=1501').get();
      assert.match(entry.title, /^تقرير التجربة/u);
      assert.doesNotMatch(entry.title, /ابعتلي|بتقدر|[؟?]$/u);
      assert.deepEqual([entry.status, entry.due_at, entry.last_reminder_for], ['waiting', '2027-01-15T15:30:00.000Z', null]);
      assert.deepEqual(politeStore.prepare('SELECT original_text FROM messages ORDER BY id').all().map(row => row.original_text),
        forwarded.map(({ text }) => text));
      assert.deepEqual(politeStore.prepare('SELECT id FROM tasks ORDER BY id').all().map(({ id }) => id), [1501]);
      assert.deepEqual({ ...politeStore.prepare('SELECT type,review,outcome,task_id FROM messages WHERE id=1502').get() },
        { type: 'reply', review: 'pending', outcome: 'followup', task_id: null });
      const intakeRow = politeStore.prepare('SELECT type,review,task_id,trainer_id FROM messages WHERE id=?');
      for (const { message_id } of scopedWaiters) {
        assert.deepEqual({ ...intakeRow.get(message_id) },
          { type: 'unknown', review: 'pending', task_id: null, trainer_id: 'a' });
      }
      assert.deepEqual({ ...intakeRow.get(unassigned.message_id) },
        { type: 'request', review: 'pending', task_id: null, trainer_id: null });
      for (const { message_id } of politeNotes) {
        assert.deepEqual({ ...intakeRow.get(message_id) },
          { type: 'note', review: 'recorded', task_id: null, trainer_id: 'a' });
      }
      assert.deepEqual({ ...intakeRow.get(otherWaiter.message_id) },
        { type: 'unknown', review: 'pending', task_id: null, trainer_id: 'b' });
    } finally { politeStore.close(); }
    console.log('Local workerd kept the trainer-scoped intake private across restart and replay, and unassigned work stayed in the general queue.');

    stateDir = mkdtempSync(join(dataDir, 'captionless-media-probe-'));
    runtime = boot();
    const media = [
      { ...forward, message_id: 1661, text: undefined, photo: [{ file_id: 'synthetic-private-photo' }] },
      { ...forward, message_id: 1662, text: undefined, video: { file_id: 'synthetic-private-video', file_name: 'تم التسليم.mp4' } },
      { ...forward, message_id: 1668, text: undefined, voice: { file_id: 'synthetic-private-voice', duration: 19 } },
      { ...forward, message_id: 1669, text: undefined, audio: { file_id: 'synthetic-private-audio', file_name: 'تم التسليم.ogg' } },
      { ...forward, message_id: 1670, text: undefined, video_note: { file_id: 'synthetic-private-video-note', length: 240, duration: 8 },
        forward_origin: { type: 'channel', date: forward.forward_origin.date, chat: { id: -100012, title: 'قناة تجريبية' }, message_id: 7000 } },
      { ...forward, message_id: 1672, text: undefined,
        animation: { file_id: 'synthetic-private-animation', file_name: 'تم التسليم.gif' } },
    ];
    const mediaCards = [];
    const beforeMedia = [reminderAttempts.length, downloads.length];
    for (const message of media) {
      await webhook(message);
      mediaCards.push(100 + sends.length);
      assert.deepEqual(sends.at(-1).reply_parameters, { message_id: message.message_id, allow_sending_without_reply: true });
      assert.match(sends.at(-1).text, /لا يوجد نصّ أو تعليق محفوظ/u);
      assert.doesNotMatch(sends.at(-1).text, /synthetic-private|تم التسليم|تأكيد الربط/u);
    }
    const caption = 'وصف داخلي للصورة التجريبية';
    const captionedPhoto = { ...forward, message_id: 1671, text: undefined, caption,
      photo: [{ file_id: 'synthetic-private-captioned-photo' }] };
    await webhook(captionedPhoto);
    assert.ok(sends.at(-1).text.includes(caption));
    await runtime.dispose();
    runtime = undefined;
    const mediaFile = findDisposableTracker(stateDir, []);
    const legacyMedia = new DatabaseSync(mediaFile);
    try {
      const oldReceived = sqlCalendarInstant('received_at');
      legacyMedia.exec(`DROP INDEX intake_by_received_v2;
        CREATE INDEX intake_by_received ON messages(review,task_id,(${oldReceived}) IS NULL,${oldReceived},id)
        WHERE ${awaitingIntake('')};
        UPDATE messages SET received_at='2026-01-01' WHERE id=1661;`);
    } finally { legacyMedia.close(); }
    runtime = boot();
    const beforeReplay = sends.length;
    for (const message of [...media, captionedPhoto]) await webhook(message);
    assert.equal(sends.length, beforeReplay, 'replaying media does not create duplicate cards');
    await webhook({ message_id: 1663, text: '/pending فرز' });
    assert.match(sends.at(-1).text, /\/intake 1662/u);
    assert.match(sends.at(-1).text, /رسالة #1662/u);
    assert.match(sends.at(-1).text, /رسالة #1662[^]*رسالة #1661[^\n]+وقت التحويل غير متاح/u);
    const mixedIntakeRows = sends.at(-1).text.split('\n');
    for (const { message_id } of media) {
      assert.match(mixedIntakeRows.find(line => line.startsWith(`• رسالة #${message_id} ·`)) ?? '', /بلا نصّ أو تعليق محفوظ/u);
    }
    const captionedRow = mixedIntakeRows.find(line => line.startsWith('• رسالة #1671 ·'));
    assert.ok(captionedRow, 'a captioned message remains in the same intake list');
    assert.doesNotMatch(captionedRow, /بلا نصّ أو تعليق محفوظ/u);
    assert.doesNotMatch(sends.at(-1).text, /synthetic-private|تم التسليم|وصف داخلي للصورة التجريبية/u);
    for (const [i, message] of media.entries()) {
      await webhook({ message_id: 1673 + i, text: `/intake ${message.message_id}` });
      assert.equal(edits.at(-1).message_id, mediaCards[i]);
      assert.equal(edits.at(-1).reply_parameters, undefined);
      assert.ok(edits.at(-1).text.includes(`رسالة #${message.message_id}`));
      assert.match(edits.at(-1).text, /لا يوجد نصّ أو تعليق محفوظ/u);
      assert.doesNotMatch(edits.at(-1).text, /synthetic-private|تم التسليم|تأكيد الربط/u);
    }
    assert.deepEqual([reminderAttempts.length, downloads.length], beforeMedia);
    await runtime.dispose();
    runtime = undefined;
    const mediaStore = new DatabaseSync(mediaFile, { readOnly: true });
    try {
      const archived = mediaStore.prepare('SELECT id,original_text,type,review,task_id FROM messages ORDER BY id').all();
      assert.deepEqual(archived.map(row => ({ ...row })), [...media, captionedPhoto].sort((a, b) => a.message_id - b.message_id).map(message => ({
        id: message.message_id, original_text: message.caption ?? '', type: 'unknown', review: 'pending', task_id: null,
      })));
      assert.equal(mediaStore.prepare('SELECT count(*) AS total FROM tasks').get().total, 0);
      assert.equal(mediaStore.prepare('SELECT received_at FROM messages WHERE id=1661').get().received_at, '2026-01-01');
      const indexes = new Set(mediaStore.prepare("SELECT name FROM sqlite_schema WHERE type='index'").all().map(r => r.name));
      assert.ok(indexes.has('intake_by_received_v2') && !indexes.has('intake_by_received'));
    } finally { mediaStore.close(); }
    console.log('Local workerd reopened captionless media after an intake index upgrade, keeping an incomplete forwarding date last without creating a task.');
    console.log('Local workerd reopened captionless forwarded voice and audio on the original intake cards after restart without replaying them.');
    console.log('Local workerd kept attachment replies anchored to the coordinator forward, including a circular video, without changing the anchor on edit or replay.');
    console.log('Local workerd reopened a captionless forwarded animation on its original intake card without downloading it or replaying the forward.');
    console.log('Local workerd marked only the captionless rows in the mixed intake list after restart, without exposing the saved caption.');

    stateDir = mkdtempSync(join(dataDir, 'mixed-forwarded-album-probe-'));
    runtime = boot();
    const albumRequest = { ...datedRequest, message_id: 1691, text: 'أرسل تقرير الحضور بتاريخ 2020-01-15 الساعة ١٧:٣٠' };
    const albumCaption = 'تم إرسال التقرير';
    const album = {
      ...albumRequest, text: undefined, media_group_id: 'synthetic-mixed-album',
      date: albumRequest.date + 60, forward_origin: { ...albumRequest.forward_origin, date: albumRequest.date + 60 },
    };
    const captionedAlbumItem = { ...album, message_id: 1692, caption: albumCaption,
      photo: [{ file_id: 'synthetic-album-photo' }] };
    const blankAlbumItem = { ...album, message_id: 1693,
      video: { file_id: 'synthetic-album-video', file_name: 'تم التسليم.mp4' } };
    const albumEffects = [reminderAttempts.length, downloads.length];
    await webhook(albumRequest);
    await webhook(blankAlbumItem);
    const blankAlbumCard = 100 + sends.length;
    assert.deepEqual(sends.at(-1).reply_parameters, { message_id: 1693, allow_sending_without_reply: true });
    assert.match(sends.at(-1).text, /لا يوجد نصّ أو تعليق محفوظ/u);
    assert.doesNotMatch(sends.at(-1).text, /تم إرسال التقرير|تأكيد الربط|synthetic-album|تم التسليم/u);
    await restart();
    const beforeAlbumPhoto = sends.length;
    await webhook(captionedAlbumItem);
    assert.equal(sends.length, beforeAlbumPhoto + 1);
    const captionedAlbumCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^رسالة #1692 · رد/u);
    assert.match(sends.at(-1).text, /تم إرسال التقرير[^]*بانتظار التأكيد/u);
    const albumConfirm = confirmationButton(sends.at(-1));
    await restart();
    const beforeAlbumReplay = [sends.length, edits.length];
    await webhook(captionedAlbumItem);
    await webhook(blankAlbumItem);
    assert.deepEqual([sends.length, edits.length], beforeAlbumReplay);
    await webhook({ message_id: 1694, text: '/pending فرز' });
    assert.match(sends.at(-1).text, /رسالة #1693[^\n]+بلا نصّ أو تعليق محفوظ/u);
    assert.match(sends.at(-1).text, /\/intake 1693/u);
    assert.doesNotMatch(sends.at(-1).text, /رسالة #1692|تم إرسال التقرير|synthetic-album/u);
    await webhook({ message_id: 1695, text: '/intake 1693' });
    assert.equal(edits.at(-1).message_id, blankAlbumCard);
    assert.match(edits.at(-1).text, /لا يوجد نصّ أو تعليق محفوظ/u);
    await webhook({ message_id: 1696, text: '/pending مراجعة تسليم' });
    assert.match(sends.at(-1).text, /رسالة #1692[^\n]+التكليف المقترح #1691/u);
    assert.doesNotMatch(sends.at(-1).text, /رسالة #1693|تم إرسال التقرير|synthetic-album/u);
    await webhook({ message_id: 1697, text: '/pending تذكيرات' });
    assert.match(sends.at(-1).text, /تقرير الحضور[^\n]+\/task 1691/u);
    assert.deepEqual([reminderAttempts.length, downloads.length], albumEffects);
    await press(captionedAlbumCard, albumConfirm);
    await restart();
    await tick(200);
    assert.deepEqual([reminderAttempts.length, downloads.length], albumEffects);
    await runtime.dispose();
    runtime = undefined;
    const albumStore = new DatabaseSync(findDisposableTracker(stateDir, [1691]), { readOnly: true });
    try {
      const items = albumStore.prepare('SELECT id,card_id,original_text,type,review,task_id FROM messages WHERE id IN (1692,1693) ORDER BY id').all();
      assert.deepEqual(items.map(row => ({ ...row })), [
        { id: 1692, card_id: captionedAlbumCard, original_text: albumCaption, type: 'reply', review: 'confirmed', task_id: 1691 },
        { id: 1693, card_id: blankAlbumCard, original_text: '', type: 'unknown', review: 'pending', task_id: null },
      ]);
      assert.deepEqual(albumStore.prepare('SELECT id,status,last_reply_id FROM tasks').all().map(row => ({ ...row })), [
        { id: 1691, status: 'done', last_reply_id: 1692 },
      ]);
    } finally { albumStore.close(); }
    console.log('Local workerd kept mixed album captions on their own cards across restarts and confirmed only the captioned reply.');

    beginPhase('deadline clarification');
    stateDir = mkdtempSync(join(dataDir, 'deadline-draft-probe-'));
    runtime = boot();
    const draftTask = { ...forward, message_id: 1701 };
    await webhook(draftTask);
    const draftCardId = 100 + sends.length;
    const deadlineButton = (card, label) => {
      const button = card.reply_markup.inline_keyboard.flat().find(item => item.text === label);
      assert.ok(button, 'missing deadline button: ' + label);
      return button.callback_data;
    };
    await press(draftCardId, deadlineButton(sends.at(-1), 'تعديل الموعد'));
    await press(draftCardId, deadlineButton(edits.at(-1), '2027-01-16'));
    const savedDeadline = /^الموعد: 2027-01-15 17:30$/mu;
    const draftDay = /^اليوم المختار \(لم يُحفظ\): 2027-01-16 بتوقيت القدس$/mu;
    assert.match(edits.at(-1).text, savedDeadline);
    assert.match(edits.at(-1).text, draftDay);
    const beforeDeadlineProbe = [sends.length, edits.length, reminderAttempts.length, downloads.length];

    await restart();
    await webhook(draftTask);
    await webhook({ message_id: 1702, text: '/task 1701', from: { id: 22 } }, { ok: true, ignored: true });
    assert.deepEqual([sends.length, edits.length, reminderAttempts.length, downloads.length], beforeDeadlineProbe);
    await webhook({ message_id: 1703, text: '/pending توضيح الموعد' });
    assert.match(sends.at(-1).text, /2027-01-15 17:30[^\n]+تعديل الموعد بانتظار الاختيار · \/task 1701/u);
    assert.doesNotMatch(sends.at(-1).text, /2027-01-16/u);
    await webhook({ message_id: 1704, text: '/task 1701' });
    assert.equal(edits.at(-1).message_id, draftCardId);
    assert.match(edits.at(-1).text, savedDeadline);
    assert.match(edits.at(-1).text, draftDay);
    assert.deepEqual([reminderAttempts.length, downloads.length], beforeDeadlineProbe.slice(2));

    const declinedTap = buttonTap(draftCardId, deadlineButton(edits.at(-1), 'إلغاء تعديل الموعد'));
    const declinedReply = { message_id: 1706, date: Math.floor(Date.now() / 1000), text: '١٩:٠٠',
      reply_to_message: { message_id: draftCardId } };
    const editRejected = /ما انحفظ التعديل[^\n]+رابط الطلب المحفوظ غير صالح/u;
    await runtime.dispose();
    runtime = undefined;
    const deadlineStore = findDisposableTracker(stateDir, [1701]);
    const deadlineState = db => ({
      task: db.prepare('SELECT * FROM tasks WHERE id=1701').get(),
      archive: db.prepare('SELECT * FROM messages WHERE id=1701').get(),
      export: db.prepare("SELECT value FROM settings WHERE key='export_pending'").get(),
    });
    const withDeadlineStore = (readOnly, action) => {
      const db = new DatabaseSync(deadlineStore, { readOnly });
      try { return action(db); } finally { db.close(); }
    };
    const setArchivedReview = review => withDeadlineStore(false, db => {
      assert.equal(db.prepare('UPDATE messages SET review=? WHERE id=1701').run(review).changes, 1);
      return deadlineState(db);
    });
    const brokenDeadline = setArchivedReview('pending');
    runtime = boot();
    const heldEffects = [edits.length, reminderAttempts.length, downloads.length];
    await update(declinedTap);
    assert.match(answers.at(-1).text, editRejected);
    assert.equal(answers.at(-1).text.split('\n').at(-1), '/pending روابط الطلبات بعد 1700');
    const beforeDeclinedReply = sends.length;
    await webhook(declinedReply);
    assert.equal(sends.length, beforeDeclinedReply + 1);
    assert.match(sends.at(-1).text, editRejected);
    assert.equal(sends.at(-1).reply_parameters?.message_id, declinedReply.message_id);
    const reviewShortcut = sends.at(-1).text.split('\n').at(-1);
    assert.equal(reviewShortcut, '/pending روابط الطلبات بعد 1700');
    const reviewCommand = { message_id: 1713, text: reviewShortcut };
    await webhook(reviewCommand);
    assert.equal(sends.length, beforeDeclinedReply + 2);
    assert.match(sends.at(-1).text, /#1701 · الطلب غير مسجّل/u);
    assert.match(sends.at(-1).text, /للمراجعة فقط/u);
    assert.ok(!sends.at(-1).text.includes(draftTask.text));
    assert.doesNotMatch(sends.at(-1).text, /\/task 1701|١٩:٠٠/u);
    const afterReview = sends.length;
    await webhook(declinedReply);
    await webhook(reviewCommand);
    assert.equal(sends.length, afterReview);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], heldEffects);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(withDeadlineStore(true, deadlineState), brokenDeadline);
    const repairedDeadline = setArchivedReview('recorded');
    runtime = boot();
    await update(declinedTap);
    assert.match(answers.at(-1).text, /رابط الطلب المحفوظ كان غير صالح وقت المحاولة[^\n]+افتح البطاقة من جديد/u);
    assert.doesNotMatch(answers.at(-1).text, /\/pending/u);
    await webhook(declinedReply);
    await webhook(reviewCommand);
    assert.equal(sends.length, afterReview);
    await webhook({ ...reviewCommand, message_id: 1714 });
    assert.equal(sends.length, afterReview + 1);
    assert.match(sends.at(-1).text, /لا توجد روابط طلبات أخرى تحتاج إلى مراجعة/u);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], heldEffects);
    const legacyDeadline = { ...declinedReply, message_id: 1711, text: '٢٠:٣٠',
      forward_date: Math.floor(Date.now() / 1000) - 60 };
    const legacyTrainer = { ...legacyDeadline, message_id: 1712, text: '#مدرب آخر' };
    const beforeLegacyDeadline = [sends.length, edits.length, reminderAttempts.length, downloads.length];
    await webhook(legacyDeadline);
    await webhook(legacyTrainer);
    await restart();
    await webhook(legacyDeadline);
    await webhook(legacyTrainer);
    assert.deepEqual([sends.length, edits.length, reminderAttempts.length, downloads.length], beforeLegacyDeadline);
    await runtime.dispose();
    runtime = undefined;
    withDeadlineStore(true, db => {
      assert.deepEqual(deadlineState(db), repairedDeadline, 'forwarded text cannot change the original deadline, draft, or trainer');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE id IN (1711,1712)').get().n, 0);
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM settings WHERE
        key GLOB 'card_reply:*:171[12]' OR key GLOB 'hashtag:*:171[12]' OR key GLOB 'directory_held_deadline:*:171[12]'`).get().n, 0);
    });
    console.log('Local workerd ignored legacy forwarded clock and trainer edits before and after restart, preserving the saved deadline.');
    runtime = boot();

    const typedDateTime = { message_id: 1705, date: Math.floor(Date.now() / 1000),
      text: '١٧ كانون الثاني ٢٠٢٧ الساعة ١٨:٣٠ بتوقيت القدس', reply_to_message: { message_id: draftCardId } };
    const zonedReply = { ...typedDateTime, message_id: 1707, text: '١٧ كانون الثاني ٢٠٢٧ ١٨:٣٠ بتوقيت القاهرة' };
    const dateRangeReply = { ...typedDateTime, message_id: 1715, text: 'من ١٧ يناير ٢٠٢٧ إلى ١٨ يناير ٢٠٢٧' };
    const hourRangeReply = { ...typedDateTime, message_id: 1716, text: '١٧:٠٠ إلى ١٨' };
    const beforeZoneNotice = sends.length;
    await webhook(zonedReply);
    assert.equal(sends.length, beforeZoneNotice + 1);
    assert.match(sends.at(-1).text, /ما انحفظ الموعد[^\n]+بتوقيت القدس/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, zonedReply.message_id);
    const beforeRangeNotices = sends.length;
    await webhook(dateRangeReply);
    assert.match(sends.at(-1).text, /نطاق تواريخ[^\n]+تاريخًا واحدًا وساعة محدّدة/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, dateRangeReply.message_id);
    rangeNoticeWithoutReceipt = hourRangeReply.message_id;
    await webhook(hourRangeReply);
    assert.equal(rangeNoticeWithoutReceipt, null);
    assert.equal(sends.length, beforeRangeNotices + 2);
    assert.match(sends.at(-1).text, /نطاق ساعات[^\n]+ساعة واحدة/u);
    assert.equal(sends.at(-1).reply_parameters?.message_id, hourRangeReply.message_id);
    await runtime.dispose();
    runtime = undefined;
    withDeadlineStore(true, db => {
      assert.deepEqual(deadlineState(db), repairedDeadline);
      const receipt = db.prepare('SELECT value FROM settings WHERE key=?');
      for (const reply of [dateRangeReply, hourRangeReply]) {
        assert.equal(receipt.get(`card_reply:7:${reply.message_id}`).value, 'deadline-range');
      }
    });
    runtime = boot();
    await webhook(dateRangeReply);
    await webhook(hourRangeReply);
    assert.equal(sends.length, beforeRangeNotices + 2, 'restart cannot resend a range notice, even without its Telegram receipt');
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], heldEffects);
    await webhook(typedDateTime);
    assert.equal(edits.at(-1).message_id, draftCardId);
    assert.match(edits.at(-1).text, /^الموعد: 2027-01-17 18:30$/mu);
    assert.doesNotMatch(edits.at(-1).text, /اليوم المختار/u);
    await restart();
    const afterSave = [sends.length, edits.length];
    await webhook(zonedReply);
    await webhook(dateRangeReply);
    await webhook(hourRangeReply);
    await webhook(typedDateTime);
    assert.deepEqual([sends.length, edits.length], afterSave, 'the same combined date and time reply must not apply twice');
    await webhook({ message_id: 1708, text: '/pending 2027-01-17' });
    assert.match(sends.at(-1).text, /2027-01-17 18:30[^\n]*\/task 1701/u);
    for (const [index, oldDay] of ['2027-01-15', '2027-01-16'].entries()) {
      await webhook({ message_id: 1709 + index, text: `/pending ${oldDay}` });
      assert.doesNotMatch(sends.at(-1).text, /(?:#|\/task )1701/u);
    }
    assert.deepEqual([reminderAttempts.length, downloads.length], beforeDeadlineProbe.slice(2));
    await runtime.dispose();
    runtime = undefined;
    const savedDraftStore = new DatabaseSync(findDisposableTracker(stateDir, [1701]), { readOnly: true });
    try {
      const task = savedDraftStore.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1701').get();
      assert.deepEqual({ ...task }, { due_at: '2027-01-17T16:30:00.000Z', due_draft: null, last_reminder_for: null });
    } finally { savedDraftStore.close(); }
    console.log('Local workerd retained rejected deadline edits across restart and archive repair, then applied only a fresh coordinator reply.');
    console.log('Local workerd kept the saved deadline and did not repeat either range notice after restart, including a notice without a Telegram receipt.');

    for (const fixture of [
      { name: 'gregorian-new-year-with-written-hour-choice', anchor: '2020-12-31T21:50:00Z',
        when: 'أول يوم من السنة الميلادية القادمة الساعة الخامسة أو السادسة مساءً',
        day: '2021-01-01', forwardDelay: 21600, chosen: '١٧:٣٠', localTime: '17:30', utcTime: '15:30', replayOriginal: true },
      { name: 'current-gregorian-year-after-jerusalem-midnight', anchor: '2020-12-31T22:10:00Z',
        when: 'بداية هذه السنة الميلادية', day: '2021-01-01', forwardDelay: 370 * 86400,
        chosen: '١٨:٣٠', localTime: '18:30', utcTime: '16:30', replayOriginal: true },
      { name: 'current-month-original-not-forwarding-month', anchor: '2020-01-31T22:10:00Z',
        when: 'اليوم الأول من هذا الشهر', day: '2020-02-01', forwardDelay: 2678400, replayOriginal: true },
      { name: 'last-day-of-next-month-leap-february', anchor: '2020-01-31T08:00:00Z',
        when: 'نهاية الشهر القادم', day: '2020-02-29', forwardDelay: 2678400,
        chosen: '١٨:٣٠', localTime: '18:30', utcTime: '16:30', replayOriginal: true },
      { name: 'full-date-range-across-months', anchor: '2020-12-31T21:50:00Z',
        when: 'من ٢ يناير ٢٠٢١ الساعة ١٧:٠٠ إلى ٣ فبراير ٢٠٢١ الساعة ١٨:٣٠',
        day: '2021-02-03', forwardDelay: 21600, chosen: '٣ فبراير ٢٠٢١ ١٩:١٥',
        localTime: '19:15', utcTime: '17:15', replayOriginal: true, dateRange: true, rejected: ['١٨:٣٠'] },
      // The original message was already on Dec 30 in Jerusalem, even though UTC was still Dec 29.
      { name: 'morning-across-new-year', anchor: '2020-12-29T22:30:00Z', when: 'بعد يومين الصبح', day: '2021-01-01', forwardDelay: 172800 },
      { name: 'counted-weeks-offset-across-new-year', anchor: '2020-12-31T22:10:00Z',
        when: 'بعد ثلاثة أسابيع الصبح', day: '2021-01-22', forwardDelay: 21600,
        chosen: '١٦:٣٠', localTime: '16:30', utcTime: '14:30', replayOriginal: true },
      { name: 'calendar-qualified-offset-across-new-year', anchor: '2020-12-31T22:10:00Z',
        when: 'بعد ثلاثة أيام تقويمية الصبح', day: '2021-01-04', forwardDelay: 21600,
        chosen: '١٦:٣٠', localTime: '16:30', utcTime: '14:30', replayOriginal: true },
      { name: 'malformed-apology-clock-correction', anchor: '2020-01-14T09:00:00Z',
        when: 'بكرا الساعة ١٧، عفواً، موعد التسليم: ١٧:٩٩', day: '2020-01-15', forwardDelay: 0, invalidCorrectionClock: true,
        chosen: '١٦:٣٠', localTime: '16:30', utcTime: '14:30' },
      { name: 'approximate-delivery-clock', anchor: '2020-01-14T09:00:00Z',
        when: 'بكرا حوالي الساعة ١٧', day: '2020-01-15', forwardDelay: 0,
        chosen: '١٦:٣٠', rejected: ['حوالي ١٧:٠٠'], localTime: '16:30', utcTime: '14:30', replayOriginal: true },
      { name: 'approximate-clock-after-hour-label', anchor: '2020-01-14T09:00:00Z',
        when: 'بكرا الساعة تقريباً ١٧', day: '2020-01-15', forwardDelay: 0,
        chosen: '١٦:٣٠', rejected: ['الساعة حوالي ١٧'], approximateNotice: true, localTime: '16:30', utcTime: '14:30', replayOriginal: true },
      { name: 'malformed-replacement-clock', anchor: '2020-01-14T09:00:00Z',
        when: 'بكرا ١٧:٩٩ بدل الساعة ١٦', day: '2020-01-15', forwardDelay: 0, replacementClock: true,
        chosen: '١٦:٣٠', localTime: '16:30', utcTime: '14:30' },
      { name: 'mixed-clock-replacement', anchor: '2020-01-14T09:00:00Z',
        when: 'بكرا ٥ ونص المسا، بدل الساعة ٦ وربع المسا', day: '2020-01-15', forwardDelay: 0, replacementClock: true,
        chosen: '١٧:٤٥', localTime: '17:45', utcTime: '15:45', replayOriginal: true },
      { name: 'spoken-clock-apology', anchor: '2020-01-14T09:00:00Z',
        when: 'بكرا الساعة ٥ المسا، عفواً ٦ وربع المسا', day: '2020-01-15', forwardDelay: 0,
        chosen: '١٧:٤٥', localTime: '17:45', utcTime: '15:45', replayOriginal: true },
      { name: 'spoken-third-hour', anchor: '2020-01-14T09:00:00Z', when: 'بكرا المسا', day: '2020-01-15',
        forwardDelay: 0, chosen: 'الساعة ٥ إلا تلت المسا', localTime: '16:40', utcTime: '14:40' },
      { name: 'fractional-delivery-range', anchor: '2020-01-14T09:00:00Z', when: 'بكرا بين ٥ إلا تلت والـ٦ مساءً',
        day: '2020-01-15', forwardDelay: 0, chosen: '١٧:٣٠', localTime: '17:30', utcTime: '15:30' },
      { name: 'referenced-lecture-across-new-year', anchor: '2020-12-31T14:00:00Z',
        when: 'بكرا بعد المحاضرة الساعة ١٧', day: '2021-01-01', forwardDelay: 21600,
        chosen: '١٨:٣٠', localTime: '18:30', utcTime: '16:30', replayOriginal: true },
      { name: 'before-clock-upper-bound', anchor: '2020-12-31T14:00:00Z', when: 'بكرا قبل الساعة ١٧',
        day: '2021-01-01', forwardDelay: 21600, chosen: '١٦:٣٠', localTime: '16:30', utcTime: '14:30',
        replayOriginal: true, clockBound: true },
      { name: 'sunset-without-exact-hour', anchor: '2020-12-31T14:00:00Z', when: 'بكرا قبل الغروب',
        day: '2021-01-01', forwardDelay: 21600, chosen: 'بعد الظهر الساعة ٤ ونص بتوقيت القدس', localTime: '16:30', utcTime: '14:30',
        replayOriginal: true, rejected: ['المسا الساعة ٩ الصبح'] },
      { name: 'written-hour-window-across-new-year', anchor: '2020-12-31T21:50:00Z', when: 'بكرا من الساعة الرابعة مساءً للساعة الخامسة مساءً',
        day: '2021-01-01', forwardDelay: 21600, chosen: '١٦:٣٠', localTime: '16:30', utcTime: '14:30', clockRange: true },
      { name: 'labeled-numeric-clock-reply', anchor: '2020-01-14T09:00:00Z', when: 'بكرا عالظهر',
        day: '2020-01-15', forwardDelay: 0, chosen: 'الساعة ٤:٣٠ مساءً', localTime: '16:30', utcTime: '14:30',
        rejected: ['الساعة ١٦:٣٠ صباحًا', 'الساعة ١٦:٣٠ بتوقيت القاهرة'], replayForwardedClock: true },
      { name: 'jerusalem-zoned-clock-reply', anchor: '2020-01-14T09:00:00Z', when: 'بكرا الصبح',
        day: '2020-01-15', forwardDelay: 0, chosen: 'الساعة ٩:٣٠ صباحًا بتوقيت القدس', localTime: '09:30', utcTime: '07:30',
        rejected: ['الساعة ٩:٣٠ صباحًا بتوقيت القاهرة', '٠٩:٣٠+02:00 بتوقيت القدس'] },
    ]) {
      stateDir = mkdtempSync(join(dataDir, `approximate-hour-${fixture.name}-probe-`));
      runtime = boot();
      const { chosen = '٠٩:٣٠', localTime = '09:30', utcTime = '07:30' } = fixture;
      const chosenInstant = `${fixture.day}T${utcTime}:00.000Z`;
      const morningAnchor = Date.parse(fixture.anchor) / 1000;
      const morning = { ...forward, message_id: 1751, text: `أرسل التقرير ${fixture.when}`,
        date: morningAnchor + fixture.forwardDelay, forward_origin: { ...forward.forward_origin, date: morningAnchor } };
      const morningEffects = [reminderAttempts.length, downloads.length];
      await webhook(morning);
      const morningCard = 100 + sends.length;
      if (fixture.dateRange) {
        assert.match(sends.at(-1).text, /المذكور نطاق تواريخ/u);
        assert.doesNotMatch(sends.at(-1).text, /وجدت أكثر من تاريخ|الوقت المكتوب/u);
      } else {
        assert.match(sends.at(-1).text, /وقت دقيق/u);
      }
      if (fixture.replacementClock) assert.match(sends.at(-1).text, /ورد استبدال للساعة/u);
      if (fixture.clockBound) assert.match(sends.at(-1).text, /المذكور حدّ للوقت/u);
      if (fixture.invalidCorrectionClock) assert.match(sends.at(-1).text, /الساعة المصححة غير صالحة/u);
      if (fixture.clockRange) {
        assert.match(sends.at(-1).text, /اليوم المختار \(لم يُحفظ\): 2021-01-01 بتوقيت القدس/u);
        assert.match(sends.at(-1).text, /المذكور نطاق ساعات/u);
      }
      assert.doesNotMatch(sends.at(-1).text, /23:59/u);
      await tick(200);
      await runtime.dispose();
      runtime = undefined;
      assert.deepEqual([reminderAttempts.length, downloads.length], morningEffects);
      const morningFile = findDisposableTracker(stateDir, [1751]);
      if (fixture.forwardDelay) {
        const db = new DatabaseSync(morningFile, { readOnly: true });
        try {
          const archived = db.prepare('SELECT original_at,received_at FROM messages WHERE id=1751').get();
          assert.equal(Date.parse(archived.original_at), morningAnchor * 1000);
          assert.equal(Date.parse(archived.received_at), morning.date * 1000);
        } finally { db.close(); }
      }
      const readMorning = () => {
        const db = new DatabaseSync(morningFile, { readOnly: true });
        try {
          return { ...db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1751').get() };
        } finally { db.close(); }
      };
      const beforeMorning = readMorning();
      assert.equal(beforeMorning.due_at, null);
      const savedHourDraft = JSON.parse(beforeMorning.due_draft);
      if (fixture.replacementClock) assert.equal(savedHourDraft.replacedClockReview, true);
      if (fixture.invalidCorrectionClock) assert.equal(savedHourDraft.invalidCorrectionClockReview, true);
      assert.equal(savedHourDraft.day, fixture.dateRange ? null : fixture.day);
      assert.equal(savedHourDraft.hour, null);
      if (fixture.dateRange) {
        assert.equal(savedHourDraft.calendarChoices, undefined);
        assert.equal(savedHourDraft.rangeReview, true);
      }
      if (fixture.clockRange) assert.equal(savedHourDraft.clockRangeReview, true);
      assert.equal(beforeMorning.last_reminder_for, null);

      runtime = boot();
      if (fixture.clockBound) {
        assert.equal(savedHourDraft.clockBoundReview, true);
        await webhook({ message_id: 1756, text: '/pending توضيح الموعد' });
        assert.match(sends.at(-1).text, /حدّ للوقت يحتاج ساعة تسليم دقيقة · \/task 1751$/u);
        assert.doesNotMatch(sends.at(-1).text, /قبل الساعة|١٧:/u);
      }
      if (fixture.replacementClock) {
        await webhook({ message_id: 1756, text: '/pending توضيح الموعد' });
        assert.match(sends.at(-1).text, / · ورد استبدال للساعة · \/task 1751$/u);
      }
      if (fixture.dateRange) {
        await webhook({ message_id: 1756, text: '/pending توضيح الموعد' });
        assert.match(sends.at(-1).text, / · موعد بانتظار التحديد · نطاق تواريخ يحتاج موعدًا محددًا · \/task 1751$/u);
      }
      if (fixture.clockRange) {
        await webhook({ message_id: 1756, text: '/pending توضيح الموعد' });
        assert.match(sends.at(-1).text, / · موعد بانتظار التحديد · نطاق ساعات يحتاج وقتًا محددًا · \/task 1751$/u);
      }
      if (fixture.replayOriginal) {
        const beforeReplay = [sends.length, edits.length];
        await webhook(morning);
        // Both alternative times are already past in this synthetic scenario.
        await tick(200);
        assert.deepEqual([sends.length, edits.length], beforeReplay);
        assert.deepEqual([reminderAttempts.length, downloads.length], morningEffects);
      }
      const morningReply = { message_id: 1752, date: Math.floor(Date.now() / 1000), text: chosen,
        reply_to_message: { message_id: morningCard } };
      if (fixture.rejected) {
        const beforeRejected = [edits.length, reminderAttempts.length, downloads.length];
        for (const [index, text] of fixture.rejected.entries()) {
          await webhook({ ...morningReply, message_id: 1753 + index, text });
        }
        if (fixture.approximateNotice) {
          assert.match(sends.at(-1).text, /ما انحفظ الموعد لأن الساعة تقريبية[^.]*\..*17:30.*بتوقيت القدس/u);
          assert.equal(sends.at(-1).reply_parameters?.message_id, 1753);
          const afterNotice = sends.length;
          assert.deepEqual(readMorning(), beforeMorning);
          await restart();
          await webhook({ ...morningReply, message_id: 1753, text: fixture.rejected[0] });
          assert.equal(sends.length, afterNotice, 'a replay must not send another approximation notice');
          assert.deepEqual(readMorning(), beforeMorning);
        }
        await tick(200);
        assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], beforeRejected);
      }
      const forwardedClock = { ...morningReply, message_id: 1755, text: '١٩:٠٠', forward_date: morningAnchor };
      if (fixture.replayForwardedClock) {
        const before = [sends.length, edits.length];
        await webhook(forwardedClock);
        assert.deepEqual([sends.length, edits.length], before, 'a legacy forward cannot choose the hour');
      }
      await webhook(morningReply);
      assert.equal(edits.at(-1).message_id, morningCard);
      assert.ok(edits.at(-1).text.split('\n').includes(`الموعد: ${fixture.day} ${localTime}`));
      assert.deepEqual([reminderAttempts.length, downloads.length], morningEffects);
      await restart();
      await tick(200);
      assert.equal(reminderAttempts.length, morningEffects[0] + 1);
      assert.equal(reminderAttempts.at(-1).reply_parameters?.message_id, morningCard);
      assert.ok(reminderAttempts.at(-1).text.includes(`الموعد: ${fixture.day} ${localTime} بتوقيت القدس`));
      await restart();
      if (fixture.replayForwardedClock) {
        const before = [sends.length, edits.length];
        await webhook(forwardedClock);
        assert.deepEqual([sends.length, edits.length], before);
      }
      if (fixture.replayOriginal) {
        const beforeReplay = [sends.length, edits.length];
        await webhook(morning);
        assert.deepEqual([sends.length, edits.length], beforeReplay);
      }
      await webhook(morningReply);
      await tick(200);
      assert.deepEqual([reminderAttempts.length, downloads.length], [morningEffects[0] + 1, morningEffects[1]]);
      await runtime.dispose();
      runtime = undefined;
      assert.deepEqual(readMorning(), { due_at: chosenInstant, due_draft: null,
        last_reminder_for: chosenInstant });
      console.log(`Local workerd withheld reminders for ${fixture.name} and delivered one on the original card after confirming the deadline and restarting.`);
    }

    beginPhase('delivery review and reminders');
    console.log('Worker smoke delivery shard: ' + deliveryShard + ' · cases: ' + deliveryScenarios.length);
    for (const scenario of deliveryScenarios) {
      runningDeliveryCase = scenario.name;
      console.log('Worker smoke delivery case started: ' + runningDeliveryCase);
      stateDir = mkdtempSync(join(dataDir, scenario.name + '-resend-probe-'));
      runtime = boot();
      const requestTitle = scenario.requestTitle ?? 'التقرير';
      const attachmentTask = { ...datedRequest, message_id: 1801,
        text: `أرسل ${requestTitle} بتاريخ 2020-01-15 الساعة ١٧:٣٠` };
      const attachmentReply = (message_id, text, offset) => ({
        ...attachmentTask, message_id, text, date: attachmentTask.date + offset,
        forward_origin: { ...attachmentTask.forward_origin, date: attachmentTask.date + offset },
      });
      const missing = attachmentReply(1802, scenario.incomplete, 60);
      const resend = attachmentReply(1803, scenario.complete, 120);
      const resent = scenario.documentFixture ? {
        ...resend, text: undefined, caption: resend.text,
        document: { file_id: 'synthetic-format-source', file_unique_id: 'synthetic-format-unique',
          file_name: 'synthetic-format-private.pdf', mime_type: 'application/pdf' },
      } : resend;
      const beforeAttachment = [reminderAttempts.length, downloads.length];
      const beforeReviewCards = [sends.length, edits.length];
      const privateMetadata = /synthetic-format-|application\/pdf/u;
      const verifyForwardedFile = /تحقّق من الملف في الرسالة المحوّلة قبل التأكيد/u;
      await webhook(attachmentTask);
      const taskCardId = 100 + sends.length;
      let competingCardId;
      if (scenario.competingTitle) {
        // A newer open task for the same trainer must not receive either reply.
        const due = scenario.competingDeadline ? ` بتاريخ ${scenario.competingDeadline} الساعة ١٨:٣٠` : '';
        await webhook(attachmentReply(1810, 'أرسل ' + scenario.competingTitle + due, 30));
        competingCardId = 100 + sends.length;
      }
      const expectedReminderCount = beforeAttachment[0] + Number(scenario.remindBeforeConfirmation === true);
      await webhook(missing);
      const incompleteCardId = 100 + sends.length;
      if (scenario.competingDeadline) {
        assert.doesNotMatch(sends.at(-1).text, verifyForwardedFile);
        await webhook({ message_id: 1808, text: '/pending مراجعة متابعة #أحمد' });
        assert.match(sends.at(-1).text, /رسالة #1802[^\n]+التكليف المقترح #1801/u);
        assert.doesNotMatch(sends.at(-1).text, /التكليف المقترح #1810|بعت تقرير المتابعة/u);
        await webhook({ message_id: 1809, text: '/review 1802' });
        assert.equal(edits.at(-1).message_id, incompleteCardId);
      }
      await press(incompleteCardId, confirmationButton(scenario.competingDeadline ? edits.at(-1) : sends.at(-1)));
      await webhook(resent);
      const resendCardId = 100 + sends.length;
      assert.match(sends.at(-1).text, /بانتظار التأكيد/u);
      if (scenario.documentFixture) {
        assert.match(sends.at(-1).text, verifyForwardedFile);
        assert.deepEqual(sends.at(-1).reply_parameters, { message_id: 1803, allow_sending_without_reply: true });
      }
      if (scenario.competingTitle) {
        await webhook({ message_id: 1807, text: '/pending مراجعة تسليم #أحمد' });
        assert.match(sends.at(-1).text, /رسالة #1803[^\n]+التكليف المقترح #1801/u);
        assert.doesNotMatch(sends.at(-1).text, /التكليف المقترح #1810|الإيميل|البريد الإلكتروني|حجم الملف|صندوق الصادر|تحقّق من الملف/u);
      }

      await restart();
      await webhook({ message_id: 1804, text: '/pending تذكيرات' });
      assert.ok(sends.at(-1).text.includes(requestTitle));
      assert.match(sends.at(-1).text, /قيد المتابعة[^\n]+\/task 1801/u);
      if (scenario.competingDeadline) {
        assert.match(sends.at(-1).text, /تقرير المتابعة[^\n]+2020-01-16 18:30[^\n]+\/task 1810/u);
        assert.equal(reminderAttempts.length, beforeAttachment[0], 'listing both tasks sends no reminders');
      }
      if (scenario.remindBeforeConfirmation) {
        await tick(200);
        assert.equal(reminderAttempts.length, expectedReminderCount);
        assert.equal(reminderAttempts.at(-1).reply_parameters?.message_id, taskCardId);
        assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-15 17:30 بتوقيت القدس/u);
        await restart();
        await tick(200);
        assert.equal(reminderAttempts.length, expectedReminderCount, 'restart must not repeat the confirmed reminder');
      }
      await webhook({ message_id: 1805, text: '/review 1803' });
      assert.equal(edits.at(-1).message_id, resendCardId);
      if (scenario.documentFixture) {
        assert.match(edits.at(-1).text, verifyForwardedFile);
        assert.equal(edits.at(-1).reply_parameters, undefined, 'preserve the existing source link on edit');
        assert.equal(sends.at(-1).reply_parameters?.message_id, resendCardId, 'review points to the exact saved card');
      }
      let reviewCardId = resendCardId;
      let reviewCard = edits.at(-1);
      if (scenario.documentFixture) {
        const staleConfirmation = buttonTap(resendCardId, confirmationButton(reviewCard));
        const beforeReplacement = sends.length;
        missingEditCardId = resendCardId;
        const reopen = { message_id: 1812, text: '/review 1803' };
        await webhook(reopen);
        assert.equal(sends.length, beforeReplacement + 1, 'send only the replacement card');
        reviewCard = sends[beforeReplacement];
        reviewCardId = 101 + beforeReplacement;
        assert.notEqual(reviewCardId, resendCardId);
        assert.match(reviewCard.text, verifyForwardedFile);
        assert.deepEqual(reviewCard.reply_parameters, { message_id: 1803, allow_sending_without_reply: true });
        await restart();
        await webhook(reopen);
        assert.equal(sends.length, beforeReplacement + 1, 'replaying the lookup does not replace the card again');
        await webhook({ ...reopen, message_id: 1814 });
        assert.equal(sends.length, beforeReplacement + 2, 'a fresh lookup only sends a locator');
        assert.equal(sends.at(-1).reply_parameters?.message_id, reviewCardId);
        await update(staleConfirmation);
        await webhook({ message_id: 1813, text: '/pending رد مقترح #أحمد' });
        assert.match(sends.at(-1).text, /تقرير الحضور[^\n]+ردّ مقترح بانتظار التأكيد[^\n]+\/review 1803/u);
        assert.equal(reminderAttempts.length, beforeAttachment[0]);
      }
      const confirmResend = buttonTap(reviewCardId, confirmationButton(reviewCard));
      await update(confirmResend);
      assert.match(edits.at(-1).text, /أبلغ بالإنجاز/u);
      assert.doesNotMatch(edits.at(-1).text, verifyForwardedFile);
      await restart();
      const cardCounts = [sends.length, edits.length];
      await webhook(missing);
      await webhook(resent);
      await update(confirmResend);
      assert.deepEqual([sends.length, edits.length], cardCounts, 'replayed reply and confirmation do not make a new card');
      if (scenario.competingDeadline) {
        await webhook({ message_id: 1811, text: '/pending تذكيرات' });
        assert.match(sends.at(-1).text, /تقرير المتابعة[^\n]+2020-01-16 18:30[^\n]+\/task 1810/u);
        assert.doesNotMatch(sends.at(-1).text, /تقرير الحضور|\/task 1801/u);
      }
      await tick(200);
      if (scenario.competingDeadline) {
        assert.equal(reminderAttempts.at(-1).reply_parameters?.message_id, competingCardId);
        assert.match(reminderAttempts.at(-1).text, /#1810[^]*2020-01-16 18:30 بتوقيت القدس[^]*تقرير المتابعة/u);
        await restart();
        await tick(200);
      }
      await webhook({ message_id: 1806, text: '/pending تذكيرات' });
      assert.match(sends.at(-1).text, /لا توجد تذكيرات مستحقة غير مؤكّدة/u);
      assert.deepEqual([reminderAttempts.length, downloads.length], [expectedReminderCount + Number(!!scenario.competingDeadline), beforeAttachment[1]]);
      if (scenario.documentFixture) {
        assert.doesNotMatch(JSON.stringify(sends.slice(beforeReviewCards[0])), privateMetadata);
        assert.doesNotMatch(JSON.stringify(edits.slice(beforeReviewCards[1])), privateMetadata);
      }
      await runtime.dispose();
      runtime = undefined;

      const probeTasks = scenario.competingTitle ? [1801, 1810] : [1801];
      const attachmentStore = new DatabaseSync(findDisposableTracker(stateDir, probeTasks), { readOnly: true });
      try {
        const replies = attachmentStore.prepare('SELECT outcome,review,task_id FROM messages WHERE id IN (1802,1803) ORDER BY id').all();
        assert.deepEqual(replies.map(reply => ({ ...reply })), [
          { outcome: 'followup', review: 'confirmed', task_id: 1801 },
          { outcome: 'done', review: 'confirmed', task_id: 1801 },
        ]);
        if (scenario.documentFixture) {
          const savedForward = attachmentStore.prepare('SELECT * FROM messages WHERE id=1803').get();
          assert.equal(savedForward.original_text, scenario.complete);
          assert.equal(savedForward.card_id, reviewCardId);
          assert.doesNotMatch(JSON.stringify(savedForward), privateMetadata);
        }
        const task = attachmentStore.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1801').get();
        assert.deepEqual({ ...task }, { status: 'done', due_at: '2020-01-15T15:30:00.000Z', last_reminder_for: scenario.remindBeforeConfirmation ? '2020-01-15T15:30:00.000Z' : null });
        if (scenario.competingTitle) {
          const competing = attachmentStore.prepare('SELECT status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=1810').get();
          const competingDue = scenario.competingDeadline ? '2020-01-16T16:30:00.000Z' : null;
          assert.deepEqual({ ...competing }, { status: 'waiting', due_at: competingDue,
            last_reply_id: null, last_reminder_for: competingDue });
        }
      } finally { attachmentStore.close(); }
      if (scenario.documentFixture) {
        console.log('Local workerd replaced a deleted format-review card once, preserved its exact source, and rejected its stale confirmation.');
      }
      console.log('Local workerd kept the ' + scenario.name + ' task open until the coordinator confirmed its resend, without replaying reminders.');
      runningDeliveryCase = undefined;
    }

    stateDir = mkdtempSync(join(dataDir, 'named-link-stale-target-probe-'));
    runtime = boot();
    await webhook({ ...datedRequest, message_id: 1826, text: 'أرسل تقرير المتابعة بتاريخ 2020-01-15 الساعة ١٧:٣٠' });
    const unrelatedTaskCard = 100 + sends.length;
    await webhook({ ...datedRequest, message_id: 1827, text: 'رابط تقرير الحضور انحذف بعدين أرسلت رابط تقرير الحضور الجديد',
      date: datedRequest.date + 60, forward_origin: { ...datedRequest.forward_origin, date: datedRequest.date + 60 } });
    const staleNamedLinkReplyCard = 100 + sends.length;
    assert.ok(!sends.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
    await webhook({ ...datedRequest, message_id: 1825, text: 'لينك تقرير الحضور بيطلب صلاحية',
      date: datedRequest.date + 120, forward_origin: { ...datedRequest.forward_origin, date: datedRequest.date + 120 } });
    const deniedLinkCard = 100 + sends.length;
    assert.ok(!sends.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
    await webhook({ ...datedRequest, message_id: 1824, text: 'عدلت صلاحية الرابط بعدين أعدت إرسال تقرير الحضور كامل إلا صفحتين',
      date: datedRequest.date + 180, forward_origin: { ...datedRequest.forward_origin, date: datedRequest.date + 180 } });
    const permissionResendCard = 100 + sends.length;
    assert.ok(!sends.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
    await webhook({ ...datedRequest, message_id: 1823, text: 'رفعت تقرير الحضور بدون الخاتمة المطلوبة وقائمة المراجع المطلوبة وبعدين أرسلت تقرير الحضور مع الخاتمة والمراجع',
      date: datedRequest.date + 240, forward_origin: { ...datedRequest.forward_origin, date: datedRequest.date + 240 } });
    const sectionResendCard = 100 + sends.length;
    assert.ok(!sends.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
    await webhook({ ...datedRequest, message_id: 1822, text: 'رفعت تقرير الحضور كامل إلا صفحتين وبعدين أرسلت تقرير الحضور كامل',
      date: datedRequest.date + 300, forward_origin: { ...datedRequest.forward_origin, date: datedRequest.date + 300 } });
    const pageResendCard = 100 + sends.length;
    assert.ok(!sends.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
    await webhook({ ...datedRequest, message_id: 1821, text: 'رفعت تقرير الحضور بدون موافقة المشرف المطلوبة وبعدين أرسلت تقرير الحضور المعتمد من المشرف',
      date: datedRequest.date + 360, forward_origin: { ...datedRequest.forward_origin, date: datedRequest.date + 360 } });
    const approvalResendCard = 100 + sends.length;
    assert.ok(!sends.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
    assert.match(sends.at(-1).text, /لا يوجد تكليف مطابق لاسم التقرير/u);
    await webhook({ message_id: 1820, text: '/pending مراجعة تسليم #أحمد' });
    assert.match(sends.at(-1).text, /رسالة #1821.+لا يوجد تكليف مطابق/u);
    assert.doesNotMatch(sends.at(-1).text, /موافقة المشرف المطلوبة/u);
    await runtime.dispose();
    runtime = undefined;
    const namedLinkPath = findDisposableTracker(stateDir, [1826]);
    const namedLinkSeed = new DatabaseSync(namedLinkPath);
    let staleChoice, staleDeniedChoice, staleResendChoice, staleSectionChoice, stalePageChoice, staleApprovalChoice;
    try {
      const row = namedLinkSeed.prepare('SELECT candidate_id,revision FROM messages WHERE id=1827').get();
      assert.equal(row.candidate_id, null);
      namedLinkSeed.prepare('UPDATE messages SET candidate_id=1826 WHERE id=1827').run();
      staleChoice = ['1827', row.revision, 'confirm', '1826'].join(':');
      const denied = namedLinkSeed.prepare('SELECT candidate_id,revision FROM messages WHERE id=1825').get();
      assert.equal(denied.candidate_id, null);
      namedLinkSeed.prepare('UPDATE messages SET candidate_id=1826 WHERE id=1825').run();
      staleDeniedChoice = ['1825', denied.revision, 'confirm', '1826'].join(':');
      const resend = namedLinkSeed.prepare('SELECT candidate_id,revision FROM messages WHERE id=1824').get();
      assert.equal(resend.candidate_id, null);
      namedLinkSeed.prepare('UPDATE messages SET candidate_id=1826 WHERE id=1824').run();
      staleResendChoice = ['1824', resend.revision, 'confirm', '1826'].join(':');
      const section = namedLinkSeed.prepare('SELECT candidate_id,revision FROM messages WHERE id=1823').get();
      assert.equal(section.candidate_id, null);
      namedLinkSeed.prepare('UPDATE messages SET candidate_id=1826 WHERE id=1823').run();
      staleSectionChoice = ['1823', section.revision, 'confirm', '1826'].join(':');
      const pages = namedLinkSeed.prepare('SELECT candidate_id,revision FROM messages WHERE id=1822').get();
      assert.equal(pages.candidate_id, null);
      namedLinkSeed.prepare('UPDATE messages SET candidate_id=1826 WHERE id=1822').run();
      stalePageChoice = ['1822', pages.revision, 'confirm', '1826'].join(':');
      const approval = namedLinkSeed.prepare('SELECT candidate_id,revision FROM messages WHERE id=1821').get();
      assert.equal(approval.candidate_id, null);
      namedLinkSeed.prepare('UPDATE messages SET candidate_id=1826 WHERE id=1821').run();
      staleApprovalChoice = ['1821', approval.revision, 'confirm', '1826'].join(':');
      namedLinkSeed.exec(`INSERT INTO trainers(id,name) VALUES ('cursor-b','مدرب تجريبي آخر');
        INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome)
        VALUES (9901828,'synthetic:review-cursor-b','نصّ مدرّب آخر','2020-02-01T10:00:00Z','cursor-b','reply','excluded','done');`);
    } finally { namedLinkSeed.close(); }
    const beforeStaleReminder = reminderAttempts.length;
    runtime = boot();
    const wrongReviewCursor = { message_id: 9901829, text: '/pending مراجعة تسليم بعد ٩٩٠١٨٢٨ #أحمد' };
    const reviewEffects = () => [reminderAttempts.length, downloads.length, edits.length, unexpectedPreviewUploads];
    const rejectReviewCursor = async message => {
      const before = reviewEffects();
      await webhook(message);
      const reply = sends.at(-1);
      assert.equal(reply.reply_parameters?.message_id, message.message_id);
      assert.equal(reply.text, 'رقم المتابعة غير متاح. ابدأ من جديد بالأمر /pending مراجعة تسليم id a.');
      assert.deepEqual(reviewEffects(), before);
    };
    await rejectReviewCursor(wrongReviewCursor);
    await webhook({ message_id: 1828, text: '/pending مراجعة تسليم #أحمد' });
    assert.match(sends.at(-1).text, /رسالة #1827[^\n]+لا يوجد تكليف مطابق/u);
    assert.doesNotMatch(sends.at(-1).text, /التكليف المقترح #1826|انحذف/u);
    await webhook({ message_id: 1829, text: '/pending رد مقترح #أحمد' });
    assert.match(sends.at(-1).text, /لا توجد تكليفات مفتوحة لها ردّ مقترح/u);
    await webhook({ message_id: 1830, text: '/pending #أحمد' });
    assert.match(sends.at(-1).text, /تقرير المتابعة[^\n]+#1826/u);
    assert.doesNotMatch(sends.at(-1).text, /ردّ مقترح بانتظار التأكيد/u);
    const legacyTap = buttonTap(staleNamedLinkReplyCard, staleChoice);
    await update(legacyTap);
    assert.match(answers.at(-1).text, /ما انحفظ الربط/u);
    assert.match(edits.at(-1).text, /لا يوجد تكليف مطابق/u);
    assert.ok(!edits.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
    await press(deniedLinkCard, staleDeniedChoice);
    assert.match(answers.at(-1).text, /ما انحفظ الربط/u);
    assert.match(edits.at(-1).text, /لا يوجد تكليف مطابق/u);
    await press(permissionResendCard, staleResendChoice);
    assert.match(answers.at(-1).text, /ما انحفظ الربط/u);
    assert.match(edits.at(-1).text, /لا يوجد تكليف مطابق/u);
    await press(sectionResendCard, staleSectionChoice);
    assert.match(answers.at(-1).text, /ما انحفظ الربط/u);
    assert.match(edits.at(-1).text, /لا يوجد تكليف مطابق/u);
    await press(pageResendCard, stalePageChoice);
    assert.match(answers.at(-1).text, /ما انحفظ الربط/u);
    assert.match(edits.at(-1).text, /لا يوجد تكليف مطابق/u);
    await press(approvalResendCard, staleApprovalChoice);
    assert.match(answers.at(-1).text, /ما انحفظ الربط/u);
    assert.match(edits.at(-1).text, /لا يوجد تكليف مطابق/u);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeStaleReminder + 1);
    assert.equal(reminderAttempts.at(-1).reply_parameters?.message_id, unrelatedTaskCard);
    await restart();
    const beforeCursorReplay = [sends.length, ...reviewEffects()];
    await webhook(wrongReviewCursor);
    assert.deepEqual([sends.length, ...reviewEffects()], beforeCursorReplay);
    await rejectReviewCursor({ ...wrongReviewCursor, message_id: 9901830 });
    console.log('Local workerd kept a rejected review continuation scoped to its trainer across restart.');
    await update(legacyTap);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeStaleReminder + 1);
    await runtime.dispose();
    runtime = undefined;
    const linkCheck = new DatabaseSync(namedLinkPath, { readOnly: true });
    try {
      assert.deepEqual({ ...linkCheck.prepare('SELECT status,last_reminder_for FROM tasks WHERE id=1826').get() },
        { status: 'waiting', last_reminder_for: '2020-01-15T15:30:00.000Z' });
      assert.deepEqual(linkCheck.prepare('SELECT task_id,review FROM messages WHERE id IN (1821,1822,1823,1824,1825,1827) ORDER BY id').all()
        .map(row => ({ ...row })), Array(6).fill({ task_id: null, review: 'pending' }));
    } finally { linkCheck.close(); }
    console.log('Local workerd blocked stale named-report suggestions and preserved the unrelated reminder after restart.');

    stateDir = mkdtempSync(join(dataDir, 'unchanged-confirmed-link-probe-'));
    runtime = boot();
    await webhook({ ...datedRequest, message_id: 1831, text: 'أرسل التقرير بتاريخ 2020-01-15 الساعة ١٧:٣٠' });
    const unchangedTaskCard = 100 + sends.length;
    await webhook({ ...datedRequest, message_id: 1832, text: 'رفعت التقرير',
      date: datedRequest.date + 60, forward_origin: { ...datedRequest.forward_origin, date: datedRequest.date + 60 } });
    const unchangedReplyCard = 100 + sends.length;
    await press(unchangedReplyCard, confirmationButton(sends.at(-1)));
    const unchangedCard = () => edits.findLast(card => card.message_id === unchangedReplyCard);
    assert.match(unchangedCard()?.text ?? '', /تم تأكيد الربط/u);
    await press(unchangedReplyCard, deadlineButton(unchangedCard(), 'اختيار تكليف آخر'));
    const sameTarget = unchangedCard().reply_markup.inline_keyboard.flat().find(button => button.text.startsWith('#1831 '));
    assert.ok(sameTarget);
    await press(unchangedReplyCard, sameTarget.callback_data);
    const applyUnchanged = deadlineButton(unchangedCard(), 'تأكيد الربط والتعديل');
    await runtime.dispose();
    runtime = undefined;
    const unchangedFile = findDisposableTracker(stateDir, [1831]);
    const unchangedSeed = new DatabaseSync(unchangedFile);
    try { unchangedSeed.prepare("DELETE FROM settings WHERE key='export_pending'").run(); }
    finally { unchangedSeed.close(); }
    const unchangedEffects = [reminderAttempts.length, downloads.length];
    runtime = boot();
    await press(unchangedReplyCard, applyUnchanged);
    assert.match(unchangedCard().text, /تم تأكيد الربط/u);
    const taskBeforeReselect = () => edits.findLast(card => card.message_id === unchangedTaskCard);
    await webhook({ message_id: 1833, text: '/task 1831' });
    await press(unchangedTaskCard, deadlineButton(taskBeforeReselect(), 'تعديل المدرب'));
    const sameTrainer = taskBeforeReselect().reply_markup.inline_keyboard.flat().find(button => button.text.includes('أحمد'));
    assert.ok(sameTrainer);
    await press(unchangedTaskCard, sameTrainer.callback_data);
    await press(unchangedTaskCard, deadlineButton(taskBeforeReselect(), 'تأكيد التعديل'));
    assert.match(taskBeforeReselect().text, /الموعد: 2020-01-15 17:30/u);
    assert.deepEqual([reminderAttempts.length, downloads.length], unchangedEffects);
    await runtime.dispose();
    runtime = undefined;
    const unchangedStore = new DatabaseSync(unchangedFile, { readOnly: true });
    try {
      assert.equal(unchangedStore.prepare("SELECT value FROM settings WHERE key='export_pending'").get(), undefined);
      assert.deepEqual({ ...unchangedStore.prepare('SELECT review,task_id,outcome,draft FROM messages WHERE id=1832').get() },
        { review: 'confirmed', task_id: 1831, outcome: 'done', draft: null });
      assert.deepEqual({ ...unchangedStore.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1831').get() },
        { status: 'done', due_at: '2020-01-15T15:30:00.000Z', last_reminder_for: null });
    } finally { unchangedStore.close(); }
    console.log('Local workerd dismissed unchanged confirmed-link and trainer previews after restart without queuing Excel or sending a reminder.');

    const passiveSeed = new DatabaseSync(unchangedFile);
    try {
      passiveSeed.prepare("INSERT INTO settings(key,value) VALUES('export_pending','41')").run();
      passiveSeed.prepare("INSERT INTO settings(key,value) VALUES('export_last_issue',?)")
        .run(JSON.stringify({ generation: '41', file: 'archive', status: 403 }));
      passiveSeed.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,pending_view)
        VALUES(1834,'preview-queue-fixture','ملاحظة اختبارية','2020-01-15T15:30:00Z','note','recorded',987654,'{}')`).run();
    } finally { passiveSeed.close(); }
    const localMicrosoft = Object.fromEntries(['MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MS_REFRESH_TOKEN']
      .map(key => [key, { type: 'json', value: 'synthetic' }]));
    runtime = boot(localMicrosoft);
    const passiveEditsStart = edits.length;
    const priorSyncDownloads = downloads.length;
    await webhook({ message_id: 1835, text: '/sync' });
    assert.match(sends.at(-1).text, /ملف الأرشيف:.+HTTP 403/u);
    assert.match(sends.at(-1).text, /لطلب ملفّي Excel الحاليّين في محادثة Telegram الخاصة: \/export/u);
    assert.equal(downloads.length, priorSyncDownloads);
    assert.equal(unexpectedPreviewUploads, 0);
    await press(unchangedReplyCard, deadlineButton(unchangedCard(), 'اختيار تكليف آخر'));
    const passiveChoice = unchangedCard().reply_markup.inline_keyboard.flat().find(button => button.text.startsWith('#1831 '));
    assert.ok(passiveChoice);
    await press(unchangedReplyCard, passiveChoice.callback_data);
    await press(unchangedReplyCard, deadlineButton(unchangedCard(), 'إلغاء'));
    assert.deepEqual(edits.slice(passiveEditsStart).map(card => card.message_id), Array(3).fill(unchangedReplyCard));
    rejectNextAnswer = true;
    await press(unchangedReplyCard, deadlineButton(unchangedCard(), 'اختيار تكليف آخر'), null);
    rejectNextEdit = true;
    await press(unchangedReplyCard, deadlineButton(unchangedCard(), 'تعديل المدرب'), null);
    assert.equal(unexpectedPreviewUploads, 0);
    await runtime.dispose();
    runtime = undefined;
    const passiveStore = new DatabaseSync(unchangedFile, { readOnly: true });
    try {
      assert.equal(passiveStore.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '41');
      assert.deepEqual(JSON.parse(passiveStore.prepare("SELECT value FROM settings WHERE key='export_last_issue'").get().value),
        { generation: '41', file: 'archive', status: 403 });
      assert.equal(passiveStore.prepare('SELECT pending_view FROM messages WHERE id=1834').get().pending_view, '{}');
      assert.ok(passiveStore.prepare('SELECT pending_view FROM messages WHERE id=1832').get().pending_view);
      assert.equal(passiveStore.prepare('SELECT draft FROM messages WHERE id=1832').get().draft, null);
    } finally { passiveStore.close(); }
    console.log('Local workerd isolated correction previews across restart and Telegram failures without flushing unrelated work.');

    // Reuse the isolated queue after the card assertions; it has no live data.
    const tokenSeed = new DatabaseSync(unchangedFile);
    let previousArchive;
    try {
      tokenSeed.exec('UPDATE messages SET pending_view=NULL');
      previousArchive = '40:' + archiveFingerprint(tokenSeed);
      const save = tokenSeed.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
      save.run('export_archive_uploaded', '40');
      save.run('export_archive_snapshot', previousArchive);
      save.run('export_onedrive_destination', JSON.stringify({ driveId: 'synthetic-drive', folderId: 'synthetic-folder' }));
      tokenSeed.prepare('UPDATE messages SET original_text=? WHERE id=1834').run('ملاحظة تجريبية معدّلة');
    } finally { tokenSeed.close(); }
    throttleMicrosoftToken = true;
    runtime = boot(localMicrosoft);
    await tick(500);
    assert.equal(unexpectedPreviewUploads, 1);
    await runtime.dispose();
    runtime = boot(localMicrosoft);
    const throttledStatus = await status(1836);
    assert.match(throttledStatus, /تعذّر تجديد اتصال Microsoft مؤقّتًا قبل بدء رفع الملف.+HTTP 429/u);
    assert.match(throttledStatus, /الرفع مؤجّل حتى نحو/u);
    assert.match(throttledStatus, /تغيّر الأرشيف المحلي بعد آخر رفع مؤكّد للأرشيف/u);
    await tick(200);
    assert.equal(unexpectedPreviewUploads, 1, 'a restarted Worker must not refresh a throttled token early');
    await runtime.dispose();
    runtime = undefined;
    throttleMicrosoftToken = false;
    const tokenStore = new DatabaseSync(unchangedFile, { readOnly: true });
    try {
      const receipt = tokenStore.prepare('SELECT value FROM settings WHERE key=?');
      assert.equal(receipt.get('export_pending').value, '41');
      assert.equal(receipt.get('export_archive_uploaded').value, '40');
      assert.equal(receipt.get('export_archive_snapshot').value, previousArchive);
      assert.deepEqual(JSON.parse(receipt.get('export_last_issue').value),
        { generation: '41', file: 'archive', status: 429, unconfirmed: false, stage: 'auth' });
    } finally { tokenStore.close(); }
    console.log('Local workerd kept the upload queued without repeating a Microsoft token request during its retry delay.');

    // Exercise only this disposed fixture, leaving the queued OneDrive work
    // alone while explicitly requesting a separate Telegram copy.
    const damagedExport = new DatabaseSync(unchangedFile);
    const damagedExportKeys = ['export_pending', 'export_archive_uploaded', 'export_archive_snapshot', 'export_last_issue', 'export_onedrive_destination'];
    const savedExportParts = db => damagedExportKeys.map(key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value);
    let damagedExportBefore;
    try {
      damagedExport.exec("DELETE FROM settings WHERE key='export_throttle'");
      const seed = damagedExport.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
      seed.run('export_archive_snapshot', 'synthetic-private-receipt');
      seed.run('export_last_issue', 'synthetic-private-attempt');
      damagedExportBefore = savedExportParts(damagedExport);
    } finally { damagedExport.close(); }
    runtime = boot(localMicrosoft);
    const oldDownloads = downloads.length, oldRequests = unexpectedPreviewUploads;
    const unreadableExport = await status(18360);
    assert.match(unreadableExport, /تأكيد رفع الأرشيف المحفوظ غير صالح/u);
    assert.match(unreadableExport, /تعذّر قراءة نتيجة محاولة الرفع المحفوظة/u);
    assert.match(unreadableExport, /لطلب ملفّي Excel الحاليّين في محادثة Telegram الخاصة: \/export/u);
    assert.doesNotMatch(unreadableExport, /synthetic-private|HTTP 429|الرفع مؤجّل/u);
    assert.deepEqual([downloads.length, unexpectedPreviewUploads], [oldDownloads, oldRequests]);
    await webhook({ message_id: 18361, text: '/export' }, { ok: true, exported: true });
    assert.deepEqual(downloads.slice(oldDownloads), bothFiles);
    assert.equal(unexpectedPreviewUploads, oldRequests);
    await restart(localMicrosoft);
    await webhook({ message_id: 18361, text: '/export' }, { ok: true, exported: true });
    assert.deepEqual(downloads.slice(oldDownloads), bothFiles);
    await runtime.dispose();
    runtime = undefined;
    runtime = boot();
    const disabledDamagedExport = await status(18362);
    assert.match(disabledDamagedExport, /الرفع إلى OneDrive غير مفعّل في نسخة Cloudflare/u);
    assert.match(disabledDamagedExport, /تأكيد رفع الأرشيف المحفوظ غير صالح/u);
    assert.match(disabledDamagedExport, /تعذّر قراءة نتيجة محاولة الرفع المحفوظة[^\n]+قبل تفعيل الرفع/u);
    assert.equal(disabledDamagedExport.match(/\/export\b/gu)?.length, 1);
    assert.doesNotMatch(disabledDamagedExport, /synthetic-private|HTTP 429|تأكّد رفع الأرشيف/u);
    assert.deepEqual(downloads.slice(oldDownloads), bothFiles);
    assert.equal(unexpectedPreviewUploads, oldRequests);
    await runtime.dispose();
    runtime = undefined;
    const damagedExportSaved = new DatabaseSync(unchangedFile, { readOnly: true });
    try { assert.deepEqual(savedExportParts(damagedExportSaved), damagedExportBefore); }
    finally { damagedExportSaved.close(); }
    console.log('Local workerd offered a fresh Telegram download despite unreadable OneDrive receipts, without changing or starting the pending upload.');
    console.log('Local workerd retained both unreadable-receipt warnings with OneDrive disabled after restart.');

    beginPhase('provider retries and legacy recovery');
    stateDir = mkdtempSync(join(dataDir, 'onedrive-destination-restart-probe-'));
    const exportTaskId = 1840;
    runtime = boot();
    await webhook({ ...forward, message_id: exportTaskId, text: 'يرجى إرسال تقرير اختبار OneDrive بتاريخ 2096-01-15 الساعة ١٧ : ٣٠' });
    oneDriveProbe = { drive: 'fixture-original-drive', rejectTracking: true, redirectTracking: false,
      puts: [], lookups: 0, redirectsFollowed: 0 };
    await restart(localMicrosoft);
    await tick(500);
    assert.deepEqual(oneDriveProbe.puts, bothFiles);
    assert.equal(oneDriveProbe.lookups, 1);

    await runtime.dispose();
    runtime = undefined;
    const queuedOneDrivePath = findDisposableTracker(stateDir, [exportTaskId]);
    const originalPinKey = 'export_onedrive_destination';
    const pinRead = db => db.prepare('SELECT value FROM settings WHERE key=?');
    const savePin = (db, value) => db.prepare('UPDATE settings SET value=? WHERE key=?').run(value, originalPinKey);
    const badPin = JSON.stringify({ driveId: 'fixture-hidden-pin', folderId: null });
    const checkpoint = db => ['export_pending', 'export_archive_uploaded', 'export_archive_snapshot']
      .map(key => pinRead(db).get(key)?.value);
    const pinSeed = new DatabaseSync(queuedOneDrivePath);
    let fixturePin, originalCheckpoint;
    try {
      fixturePin = pinRead(pinSeed).get(originalPinKey).value;
      originalCheckpoint = checkpoint(pinSeed);
      assert.ok(originalCheckpoint.every(Boolean), 'fixture must contain a confirmed archive and pending tracking upload');
      savePin(pinSeed, badPin);
    } finally { pinSeed.close(); }
    runtime = boot(localMicrosoft);
    const brokenOneDrive = await status(1838);
    assert.match(brokenOneDrive, /تعذّر قراءة وجهة الرفع المحفوظة في OneDrive/u);
    assert.match(brokenOneDrive, /تأكيد الأرشيف يخصّ محاولة سابقة؛ ملف المتابعة معلّق/u);
    assert.match(brokenOneDrive, /\/export[^\n]+لا يغيّر حالة رفع OneDrive/u);
    assert.doesNotMatch(brokenOneDrive, /fixture-hidden-pin|آخر رفع مؤكّد للملفّين:/u);
    await tick(500);
    assert.equal(oneDriveProbe.lookups, 1, 'the corrupt saved pin holds the queue before contacting Graph');
    assert.deepEqual(oneDriveProbe.puts, bothFiles);
    await runtime.dispose();
    runtime = undefined;
    const pinRestore = new DatabaseSync(queuedOneDrivePath);
    try {
      assert.deepEqual(checkpoint(pinRestore), originalCheckpoint);
      assert.equal(pinRead(pinRestore).get(originalPinKey).value, badPin);
      assert.equal(pinRead(pinRestore).get('export_onedrive_destination_issue').value, 'unverified');
      // Restore this test's known-good original pin so the remaining probes
      // start from the same confirmed partial upload.
      savePin(pinRestore, fixturePin);
      pinRestore.prepare('DELETE FROM settings WHERE key=?').run('export_onedrive_destination_issue');
    } finally { pinRestore.close(); }
    console.log('Local workerd held a partially uploaded queue with an unreadable saved OneDrive pin after restart without losing the confirmed archive.');

    const legacyPinSeed = new DatabaseSync(queuedOneDrivePath);
    try { legacyPinSeed.prepare('DELETE FROM settings WHERE key=?').run(originalPinKey); }
    finally { legacyPinSeed.close(); }
    runtime = boot(localMicrosoft);
    const legacyPartial = await status(1853);
    assert.match(legacyPartial, /وجهة محاولة الرفع السابقة غير محفوظة.+لا يكفي ربط الحساب الحالي أو إعداد الوجهة المتوقّعة/u);
    assert.match(legacyPartial, /التأكيد يخصّ محاولة بلا وجهة محفوظة، فلا يمكن استئناف الرفع تلقائيًا/u);
    assert.match(legacyPartial, /\/export[^\n]+لا يغيّر حالة رفع OneDrive/u);
    assert.doesNotMatch(legacyPartial, /fixture-folder|fixture-original-drive/u);
    assert.equal(oneDriveProbe.lookups, 1);
    assert.deepEqual(oneDriveProbe.puts, bothFiles);
    await runtime.dispose();
    runtime = undefined;
    const legacyPinRestore = new DatabaseSync(queuedOneDrivePath);
    try {
      assert.deepEqual(checkpoint(legacyPinRestore), originalCheckpoint);
      assert.equal(pinRead(legacyPinRestore).get(originalPinKey), undefined);
      legacyPinRestore.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(originalPinKey, fixturePin);
    } finally { legacyPinRestore.close(); }
    console.log('Local workerd warned before any retry when a restored partial queue had no saved original destination.');

    runtime = boot({ MS_CLIENT_ID: { type: 'json', value: 'private-partial-fixture' } });
    const disabledWithReceipt = await status(1839);
    assert.match(disabledWithReceipt, /إعداد OneDrive غير مكتمل.+MS_CLIENT_SECRET.+MS_REFRESH_TOKEN/u);
    assert.doesNotMatch(disabledWithReceipt, /private-partial-fixture/u);
    assert.match(disabledWithReceipt, /الرفع إلى OneDrive غير مفعّل[^\n]+\/export/u);
    assert.match(disabledWithReceipt, /تأكّد رفع الأرشيف في محاولة سابقة.+الرفع المعلّق لن يُستأنف/u);
    assert.doesNotMatch(disabledWithReceipt, /آخر رفع مؤكّد للملفّين:|fixture-folder|يوجد رفع محفوظ محليًا/u);
    assert.equal(oneDriveProbe.lookups, 1, 'reading status with Microsoft disabled does not read Graph');
    assert.deepEqual(oneDriveProbe.puts, bothFiles);

    oneDriveProbe.drive = 'fixture-reconnected-drive';
    oneDriveProbe.rejectTracking = false;
    await restart(localMicrosoft);
    await tick(500);
    assert.deepEqual(oneDriveProbe.puts, bothFiles, 'a different drive must not receive the pending tracking workbook');
    assert.equal(oneDriveProbe.lookups, 2);
    const heldOneDrive = await status(1846);
    assert.match(heldOneDrive, /تغيّر حساب OneDrive أو مجلد الرفع/u);
    assert.match(heldOneDrive, /تأكيد الأرشيف يخصّ الوجهة الأصلية فقط/u);
    assert.doesNotMatch(heldOneDrive, /fixture-reconnected-drive|fixture-folder|آخر رفع مؤكّد للملفّين:/u);
    assert.equal(oneDriveProbe.lookups, 2, '/sync does not read Graph');

    oneDriveProbe.drive = 'fixture-original-drive';
    for (const statusCode of [202, 206]) {
      oneDriveProbe.folderStatus = statusCode;
      await tick(500);
      assert.deepEqual(oneDriveProbe.puts, bothFiles, 'incomplete folder metadata cannot start a file upload');
    }
    oneDriveProbe.folderStatus = 200;
    console.log('Local workerd held the partial queue on incomplete folder lookup responses.');
    for (const facet of ['file', 'deleted', 'package', 'remoteItem', 'error']) {
      oneDriveProbe.folderFacets = { [facet]: { synthetic: 'private folder facet' } };
      await tick(500);
      assert.deepEqual(oneDriveProbe.puts, bothFiles, 'contradictory folder metadata cannot start a file upload');
    }
    const unverifiedFolder = await status(1856);
    assert.match(unverifiedFolder, /تعذّر التحقّق من وجهة OneDrive.+لم يُرفع أي ملف في هذه المحاولة/u);
    assert.doesNotMatch(unverifiedFolder, /private folder facet|fixture-folder|آخر رفع مؤكّد للملفّين:/u);
    oneDriveProbe.folderFacets = { file: null, deleted: null, package: null, remoteItem: null, error: null };
    console.log('Local workerd rejected contradictory folder metadata before any new PUT, preserving the partial queue.');
    oneDriveProbe.wrongReceipt = true;
    await restart(localMicrosoft);
    await tick(500);
    assert.deepEqual(oneDriveProbe.puts, [...bothFiles, bothFiles[1]]);
    assert.match(await status(1847), /ملف المتابعة: لم يصل تأكيد الرفع/u);
    oneDriveProbe.wrongReceipt = false;
    oneDriveProbe.redirectTracking = true;
    await tick(500);
    assert.deepEqual(oneDriveProbe.puts, [...bothFiles, bothFiles[1], bothFiles[1]]);
    assert.equal(oneDriveProbe.redirectsFollowed, 0, 'the authenticated upload must not follow an alternate URL');
    const redirectStatus = await status(1848);
    assert.match(redirectStatus, /ملف المتابعة: لم يصل تأكيد الرفع/u);
    assert.doesNotMatch(redirectStatus, /onedrive-redirect|آخر رفع مؤكّد للملفّين:/u);
    oneDriveProbe.redirectTracking = false;
    oneDriveProbe.deferTracking = true;
    await tick(500);
    assert.deepEqual(oneDriveProbe.puts, [...bothFiles, bothFiles[1], bothFiles[1], bothFiles[1]]);
    const deferred = await status(1849);
    assert.match(deferred, /ملف المتابعة: لم يصل تأكيد الرفع/u);
    assert.doesNotMatch(deferred, /آخر رفع مؤكّد للملفّين:/u);
    oneDriveProbe.deferTracking = false;
    const invalidTrackingFacets = [{ folder: {} }, { deleted: {} }, { remoteItem: {} }, { package: {} }, { file: [] }, { error: { message: 'private fixture error' } }];
    for (const facets of invalidTrackingFacets) {
      oneDriveProbe.trackingFacets = facets;
      await tick(500);
    }
    assert.deepEqual(oneDriveProbe.puts, [...bothFiles, ...Array(3 + invalidTrackingFacets.length).fill(bothFiles[1])]);
    const nonFileReceipt = await status(1837);
    assert.match(nonFileReceipt, /ملف المتابعة: لم يصل تأكيد الرفع/u);
    assert.doesNotMatch(nonFileReceipt, /private fixture error|آخر رفع مؤكّد للملفّين:/u);
    oneDriveProbe.trackingFacets = { file: {}, folder: null, remoteItem: null, deleted: null, package: null, error: null };
    oneDriveProbe.redirectSignIn = true;
    const beforeSignInRedirect = [oneDriveProbe.lookups, oneDriveProbe.puts.length];
    await restart(localMicrosoft);
    await tick(500);
    assert.deepEqual([oneDriveProbe.lookups, oneDriveProbe.puts.length], beforeSignInRedirect);
    assert.equal(oneDriveProbe.signInRedirectsFollowed ?? 0, 0);
    const failedSignIn = await status(1857);
    assert.match(failedSignIn, /تعذّر تجديد اتصال Microsoft قبل بدء رفع الملف/u);
    assert.doesNotMatch(failedSignIn, /synthetic sign-in|fixture-original-drive|آخر رفع مؤكّد للملفّين:/u);
    assert.deepEqual([oneDriveProbe.lookups, oneDriveProbe.puts.length], beforeSignInRedirect);
    await runtime.dispose();
    runtime = undefined;
    const heldSignInStore = new DatabaseSync(queuedOneDrivePath, { readOnly: true });
    try {
      assert.deepEqual(checkpoint(heldSignInStore), originalCheckpoint);
      assert.equal(pinRead(heldSignInStore).get(originalPinKey).value, fixturePin);
    } finally { heldSignInStore.close(); }

    oneDriveProbe.redirectSignIn = false;
    runtime = boot(localMicrosoft);
    for (const status of [202, 206]) {
      oneDriveProbe.signInStatus = status;
      await tick(500);
      assert.deepEqual([oneDriveProbe.lookups, oneDriveProbe.puts.length], beforeSignInRedirect);
    }
    oneDriveProbe.signInStatus = 200;
    for (const body of [{ access_token: 'private malformed token' },
      { access_token: graphFixtureToken, token_type: 'DPoP' }, { access_token: graphFixtureToken, error: 'private failure' }]) {
      oneDriveProbe.signInBody = body;
      await tick(500);
      assert.deepEqual([oneDriveProbe.lookups, oneDriveProbe.puts.length], beforeSignInRedirect);
    }
    const incompleteSignIn = await status(1851);
    assert.match(incompleteSignIn, /تعذّر تجديد اتصال Microsoft قبل بدء رفع الملف/u);
    assert.doesNotMatch(incompleteSignIn, /private malformed token|private failure|synthetic-graph-probe/u);
    oneDriveProbe.signInBody = null;
    console.log('Local workerd rejected incomplete or contradictory Microsoft token responses before any Graph requests.');
    await tick(200);
    assert.deepEqual(oneDriveProbe.puts.slice(beforeSignInRedirect[1]), [bothFiles[1]]);
    assert.deepEqual(oneDriveProbe.puts, [...bothFiles, ...Array(4 + invalidTrackingFacets.length).fill(bothFiles[1])]);
    console.log('Local workerd rejected non-file workbook receipts and retried only the unconfirmed tracking workbook.');
    console.log('Local workerd kept the confirmed archive through a Microsoft sign-in redirect and resumed only the tracking upload after restart.');
    assert.match(await status(1850), /آخر رفع مؤكّد للملفّين:/u);
    await runtime.dispose();
    runtime = undefined;
    const finalOneDrivePath = findDisposableTracker(stateDir, [exportTaskId]);
    const finalOneDrive = new DatabaseSync(finalOneDrivePath, { readOnly: true });
    let previousSuccess;
    try {
      const setting = finalOneDrive.prepare('SELECT value FROM settings WHERE key=?');
      for (const key of ['export_pending', 'export_archive_uploaded', 'export_archive_snapshot',
        'export_onedrive_destination', 'export_onedrive_destination_issue', 'export_last_issue']) {
        assert.equal(setting.get(key), undefined, key);
      }
      previousSuccess = setting.get('export_last_success')?.value;
      assert.ok(previousSuccess);
      assert.equal(setting.get('export_onedrive_last_destination')?.value, fixturePin);
    } finally { finalOneDrive.close(); }

    const newerOneDrive = new DatabaseSync(finalOneDrivePath);
    try {
      newerOneDrive.exec(`BEGIN;
        INSERT INTO messages(id,message_key,original_text,received_at,type,review)
          VALUES(18996,'onedrive:pending-label','synthetic later archive text','2026-12-20T12:01:00Z','note','recorded');
        INSERT INTO settings(key,value) VALUES('export_pending','1');
        COMMIT;`);
    } finally { newerOneDrive.close(); }
    const beforeStatus = [oneDriveProbe.lookups, oneDriveProbe.puts.length];
    runtime = boot({ MS_CLIENT_ID: { type: 'json', value: 'private-partial-fixture' } });
    const disabledPending = await status(1858);
    assert.match(disabledPending, /الرفع إلى OneDrive غير مفعّل/u);
    assert.match(disabledPending, /يوجد رفع محفوظ محليًا؛ لن يبدأ ما دام OneDrive غير مفعّل/u);
    assert.doesNotMatch(disabledPending, /لا يشمل الرفع المعلّق|private-partial-fixture|synthetic later archive text/u);
    await runtime.dispose();
    runtime = undefined;
    const updateQueue = value => {
      const store = new DatabaseSync(finalOneDrivePath);
      try {
        const old = store.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
        assert.equal(store.prepare("UPDATE settings SET value=? WHERE key='export_pending'").run(value).changes, 1);
        return old;
      } finally { store.close(); }
    };
    const unreadableFixture = 'invalid synthetic queue receipt';
    assert.equal(updateQueue(unreadableFixture), '1');
    runtime = boot({ MS_CLIENT_ID: { type: 'json', value: 'private-partial-fixture' } });
    const disabledUnreadable = await status(1861);
    assert.match(disabledUnreadable, /الرفع إلى OneDrive غير مفعّل/u);
    assert.match(disabledUnreadable, /تعذّر قراءة سجلّ انتظار الرفع؛ تفعيل OneDrive لا يصلح السجلّ/u);
    assert.doesNotMatch(disabledUnreadable, /يوجد رفع محفوظ محليًا|لا يشمل الرفع المعلّق|invalid synthetic queue receipt/u);
    assert.deepEqual([oneDriveProbe.lookups, oneDriveProbe.puts.length], beforeStatus);
    await runtime.dispose();
    runtime = undefined;
    assert.equal(updateQueue('1'), unreadableFixture, 'the diagnostic did not rewrite the saved value');

    const damagedRetry = 'unreadable local retry fixture';
    const retryStore = new DatabaseSync(finalOneDrivePath);
    try { retryStore.prepare("INSERT INTO settings(key,value) VALUES ('export_throttle',?)").run(damagedRetry); }
    finally { retryStore.close(); }
    runtime = boot({ MS_CLIENT_ID: { type: 'json', value: 'private-partial-fixture' } });
    const disabledRetry = await status(1862);
    assert.match(disabledRetry, /يوجد رفع محفوظ محليًا/u);
    assert.match(disabledRetry, /تعذّر قراءة مهلة إعادة الرفع؛ سيبقى الرفع متوقّفًا بعد تفعيل OneDrive/u);
    assert.doesNotMatch(disabledRetry, /تعذّر قراءة سجلّ انتظار الرفع|unreadable local retry fixture/u);
    assert.deepEqual([oneDriveProbe.lookups, oneDriveProbe.puts.length], beforeStatus);

    await restart(localMicrosoft);
    const enabledRetry = await status(1863);
    assert.match(enabledRetry, /تعذّر قراءة مهلة إعادة الرفع المحفوظة في OneDrive؛ أُوقف الرفع التلقائي/u);
    assert.match(enabledRetry, /آخر رفع مؤكّد للملفّين:[^\n]+لا يشمل الرفع المعلّق/u);
    assert.doesNotMatch(enabledRetry, /الرفع مؤجّل حتى|unreadable local retry fixture/u);
    await tick(500);
    assert.deepEqual([oneDriveProbe.lookups, oneDriveProbe.puts.length], beforeStatus);
    await runtime.dispose();
    runtime = undefined;
    const retryRepair = new DatabaseSync(finalOneDrivePath);
    try {
      const setting = retryRepair.prepare('SELECT value FROM settings WHERE key=?');
      assert.equal(setting.get('export_last_success').value, previousSuccess);
      assert.equal(setting.get('export_pending').value, '1');
      assert.equal(setting.get('export_throttle').value, damagedRetry);
      assert.equal(setting.get('export_archive_uploaded'), undefined);
      assert.equal(retryRepair.prepare("DELETE FROM settings WHERE key='export_throttle' AND value=?").run(damagedRetry).changes, 1);
    } finally { retryRepair.close(); }

    runtime = boot(localMicrosoft);
    const pendingReport = await status(1859);
    assert.match(pendingReport, /آخر رفع مؤكّد للملفّين: \d{4}-\d{2}-\d{2} \d{2}:\d{2}؛ لا يشمل الرفع المعلّق/u);
    assert.match(pendingReport, /ملفّا الأرشيف والمتابعة بانتظار الرفع/u);
    assert.doesNotMatch(pendingReport, /تعذّر قراءة مهلة إعادة الرفع|synthetic later archive text|fixture-original-drive/u);
    assert.deepEqual([oneDriveProbe.lookups, oneDriveProbe.puts.length], beforeStatus);
    await runtime.dispose();
    runtime = undefined;
    const pendingInspection = new DatabaseSync(finalOneDrivePath, { readOnly: true });
    try {
      const setting = pendingInspection.prepare('SELECT value FROM settings WHERE key=?');
      assert.equal(setting.get('export_last_success').value, previousSuccess);
      assert.equal(setting.get('export_pending').value, '1');
      assert.equal(setting.get('export_archive_uploaded'), undefined);
    } finally { pendingInspection.close(); }

    // A restored queue may have two individually readable but conflicting
    // destination records; distinguish that from a malformed record.
    const conflictPin = JSON.stringify({ driveId: 'fixture-conflicting-drive', folderId: 'fixture-folder' });
    const conflictSeed = new DatabaseSync(finalOneDrivePath);
    try {
      conflictSeed.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(originalPinKey, conflictPin);
      conflictSeed.prepare("DELETE FROM settings WHERE key='export_last_success'").run();
    } finally { conflictSeed.close(); }
    runtime = boot(localMicrosoft);
    const conflictStatus = await status(1854);
    assert.match(conflictStatus, /وجهة رفع OneDrive المعلّقة تتعارض مع وجهة آخر رفع مؤكّد/u);
    assert.match(conflictStatus, /وقت تأكيد الرفع غير موجود/u);
    assert.doesNotMatch(conflictStatus, /fixture-conflicting-drive|fixture-folder|تعذّر قراءة وجهة الرفع المحفوظة/u);
    await tick(500);
    assert.deepEqual([oneDriveProbe.lookups, oneDriveProbe.puts.length], beforeStatus);
    await runtime.dispose();
    runtime = undefined;
    const conflictRepair = new DatabaseSync(finalOneDrivePath);
    try {
      const get = key => pinRead(conflictRepair).get(key)?.value;
      assert.equal(get(originalPinKey), conflictPin);
      assert.equal(get('export_onedrive_last_destination'), fixturePin);
      assert.equal(get('export_pending'), '1');
      assert.equal(get('export_last_success'), undefined);
      // Repair the disposable fixture only, using its independently saved data.
      conflictRepair.prepare('DELETE FROM settings WHERE key=?').run(originalPinKey);
      conflictRepair.prepare("INSERT INTO settings(key,value) VALUES('export_last_success',?)").run(previousSuccess);
    } finally { conflictRepair.close(); }
    console.log('Local workerd distinguished conflicting destination records and missing success time without provider requests.');

    oneDriveProbe.drive = 'fixture-reconnected-drive';
    runtime = boot(localMicrosoft);
    await tick(500);
    assert.deepEqual(oneDriveProbe.puts.slice(beforeStatus[1]), []);
    const crossGeneration = await status(1855);
    assert.match(crossGeneration, /تغيّر حساب OneDrive أو مجلد الرفع/u);
    assert.doesNotMatch(crossGeneration, /fixture-reconnected-drive|fixture-folder/u);
    await runtime.dispose();
    runtime = undefined;
    const boundLater = new DatabaseSync(finalOneDrivePath, { readOnly: true });
    try {
      const get = key => pinRead(boundLater).get(key)?.value;
      assert.equal(get('export_onedrive_last_destination'), fixturePin);
      assert.equal(get('export_last_success'), previousSuccess);
      assert.equal(get('export_pending'), '1');
      assert.equal(get('export_onedrive_destination'), undefined);
    } finally { boundLater.close(); }
    oneDriveProbe.drive = 'fixture-original-drive';
    runtime = boot(localMicrosoft);
    await tick(200);
    assert.deepEqual(oneDriveProbe.puts.slice(beforeStatus[1]), bothFiles);
    console.log('Local workerd refused a different valid drive across completed export generations and resumed the original destination after restart.');
    const afterUpload = await status(1860);
    assert.match(afterUpload, /آخر رفع مؤكّد للملفّين:/u);
    assert.doesNotMatch(afterUpload, /لا يشمل الرفع المعلّق|بانتظار الرفع/u);
    await runtime.dispose();
    runtime = undefined;
    oneDriveProbe = null;
    console.log('Local workerd reported a pending OneDrive upload without replacing the prior success time or contacting the provider.');
    console.log('Local workerd held OneDrive across reactivation with an unreadable retry delay and uploaded only after the disposable delay was removed.');
    console.log('Local workerd retained the pinned OneDrive folder across restart, refused a different drive, and finished only the previously unconfirmed workbook.');
    console.log('Local workerd did not follow a OneDrive upload redirect or mark its workbook confirmed.');
    console.log('Local workerd did not confirm a workbook accepted by OneDrive for later processing.');

    stateDir = mkdtempSync(join(dataDir, 'onedrive-legacy-success-probe-'));
    runtime = boot();
    const legacySuccessTask = 19870;
    await webhook({ ...forward, message_id: legacySuccessTask, text: 'يرجى إرسال تقرير تجريبي بتاريخ 2096-01-15 الساعة ١٧ : ٣٠' });
    await runtime.dispose();
    runtime = undefined;
    const legacySuccessFile = findDisposableTracker(stateDir, [legacySuccessTask]);
    const legacySuccessDb = new DatabaseSync(legacySuccessFile);
    const legacyTime = '2026-12-12T10:00:00Z';
    try { legacySuccessDb.prepare("INSERT INTO settings(key,value) VALUES('export_last_success',?)").run(legacyTime); }
    finally { legacySuccessDb.close(); }
    oneDriveProbe = { drive: 'fixture-original-drive', puts: [], lookups: 0, redirectsFollowed: 0 };
    runtime = boot(localMicrosoft);
    await tick(500);
    assert.equal(oneDriveProbe.lookups, 0);
    assert.deepEqual(oneDriveProbe.puts, []);
    const legacyStatus = await status(19871);
    assert.match(legacyStatus, /وقت آخر رفع قديم لا يثبت هوية وجهة OneDrive/u);
    const originalExpected = { ...localMicrosoft,
      ONEDRIVE_EXPECTED_DRIVE_ID: { type: 'json', value: 'fixture-original-drive' },
      ONEDRIVE_EXPECTED_FOLDER_ID: { type: 'json', value: 'fixture-folder' } };
    oneDriveProbe.drive = 'fixture-reconnected-drive';
    await restart({ ...localMicrosoft, ONEDRIVE_EXPECTED_DRIVE_ID: originalExpected.ONEDRIVE_EXPECTED_DRIVE_ID });
    const partialExpected = await status(19874);
    assert.match(partialExpected, /إعداد وجهة OneDrive المتوقّعة غير مكتمل أو غير صالح/u);
    assert.doesNotMatch(partialExpected, /fixture-original-drive|fixture-folder/u);
    assert.equal(oneDriveProbe.lookups, 0);
    await restart(originalExpected);
    const awaitingExpected = await status(19875);
    assert.match(awaitingExpected, /الإعداد محدّد؛ ينتظر التحقّق من المجلد عبر OneDrive/u);
    assert.doesNotMatch(awaitingExpected, /واضبط ONEDRIVE_EXPECTED|fixture-original-drive|fixture-folder/u);
    assert.equal(oneDriveProbe.lookups, 0);
    await tick(500);
    assert.equal(oneDriveProbe.lookups, 1);
    assert.deepEqual(oneDriveProbe.puts, []);
    const wrongExpected = await status(19872);
    assert.match(wrongExpected, /وجهة OneDrive المتوقّعة لا تطابق/u);
    assert.doesNotMatch(wrongExpected, /fixture-reconnected-drive|fixture-folder/u);
    oneDriveProbe.drive = 'fixture-original-drive';
    await restart(originalExpected);
    await tick(200);
    assert.deepEqual(oneDriveProbe.puts, bothFiles);
    const matchedExpected = await status(19873);
    assert.doesNotMatch(matchedExpected, /وقت آخر رفع قديم لا يثبت/u);
    assert.match(matchedExpected, /يطابق الوجهة المحفوظة محليًا؛ لا يثبت ذلك اتصال الحساب الحالي/u);
    const beforeExpectedMismatch = [oneDriveProbe.lookups, oneDriveProbe.puts.length];
    await restart({ ...originalExpected, ONEDRIVE_EXPECTED_FOLDER_ID: { type: 'json', value: 'fixture-other-folder' } });
    const mismatchExpected = await status(19876);
    assert.match(mismatchExpected, /إعداد وجهة OneDrive المتوقّعة يتعارض مع الوجهة المحفوظة/u);
    assert.doesNotMatch(mismatchExpected, /fixture-other-folder|fixture-original-drive|fixture-folder/u);
    assert.deepEqual([oneDriveProbe.lookups, oneDriveProbe.puts.length], beforeExpectedMismatch);
    await runtime.dispose();
    runtime = undefined;
    oneDriveProbe = null;
    console.log('Local workerd held an unbound legacy successful export until an explicitly reviewed original destination matched.');
    for (const mode of ['OneDrive first', 'Telegram first', 'archive changed', 'refreshed receipt missing', 'identical note text']) {
      const telegramFirst = mode === 'Telegram first', missingArchiveReceipt = mode === 'refreshed receipt missing';
      const distinctEqualNotes = mode === 'identical note text';
      const archiveChanged = mode === 'archive changed' || missingArchiveReceipt || distinctEqualNotes;
      stateDir = mkdtempSync(join(dataDir, 'independent-provider-waits-probe-'));
      runtime = boot();
      const independentWaitId = distinctEqualNotes ? 20010 : missingArchiveReceipt ? 20000 : archiveChanged ? 19990 : telegramFirst ? 19980 : 19970;
      await webhook({ ...datedRequest, message_id: independentWaitId });
      const independentReminderCard = 100 + sends.length;
      const beforeIndependentReminders = reminderAttempts.length;
      await runtime.dispose();
      runtime = undefined;
      const independentWaitDb = findDisposableTracker(stateDir, [independentWaitId]);
      const setIndependentWait = (key, until) => {
        const db = new DatabaseSync(independentWaitDb);
        try {
          db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)')
            .run(key, JSON.stringify({ until, attempts: 1 }));
        } finally { db.close(); }
      };
      const telegramKey = 'scheduled_telegram_throttle', driveKey = 'export_throttle';
      const telegramDelay = telegramFirst ? 240 : 360, driveDelay = telegramFirst ? 360 : 240;
      reminderRetrySeconds = telegramDelay;
      oneDriveProbe = { drive: 'fixture-original-drive', trackingRetrySeconds: driveDelay,
        puts: [], lookups: 0, redirectsFollowed: 0, archivePayloads: [] };
      runtime = boot(localMicrosoft);
      const beforeRateLimits = Date.now();
      await tick(500);
      const afterRateLimits = Date.now();
      assert.equal(reminderRetrySeconds, null);
      assert.equal(oneDriveProbe.trackingRetrySeconds, null);
      assert.deepEqual(oneDriveProbe.puts, bothFiles);
      assert.deepEqual(reminderAttempts.slice(beforeIndependentReminders)
        .map(message => message.reply_parameters?.message_id), [independentReminderCard]);
      const beforeRetry = reminderAttempts.length;
      await runtime.dispose();
      runtime = undefined;

      // Both future waits come from the fake HTTP responses, not a fixture
      // injection. Only expiry is simulated with the Durable Object stopped.
      const partialState = new DatabaseSync(independentWaitDb, { readOnly: true });
      try {
        const get = pinRead(partialState);
        assert.ok(checkpoint(partialState).every(Boolean));
        assert.equal(get.get('export_last_success'), undefined);
        for (const [key, seconds] of [[telegramKey, telegramDelay], [driveKey, driveDelay]]) {
          const saved = JSON.parse(get.get(key).value);
          assert.equal(saved.attempts, 1);
          assert.ok(saved.until >= beforeRateLimits + seconds * 1000 && saved.until <= afterRateLimits + seconds * 1000,
            `saved ${key} must honor its own provider response`);
        }
      } finally { partialState.close(); }
      runtime = boot(localMicrosoft);
      const newNote = 'ملاحظة تجريبية عن جلسة التقييم خلال انتظار الرفع';
      const forwardedNote = { ...datedRequest, message_id: independentWaitId + 4, text: newNote };
      const separateNote = { ...forwardedNote, message_id: independentWaitId + 6 };
      if (archiveChanged) {
        await webhook(forwardedNote);
        await webhook(forwardedNote);
        if (distinctEqualNotes) await webhook(separateNote);
        assert.deepEqual(oneDriveProbe.puts, bothFiles, 'a new forward cannot bypass the saved OneDrive wait');
        assert.equal(reminderAttempts.length, beforeRetry, 'a new forward cannot advance scheduled reminders');
      }
      const bothWaiting = await status(independentWaitId + 1);
      assert.match(bothWaiting, /الإرسال التلقائي مؤجّل حتى نحو/u);
      assert.match(bothWaiting, /الرفع مؤجّل حتى نحو/u);
      if (archiveChanged) {
        assert.match(bothWaiting, /تغيّر الأرشيف المحلي بعد آخر رفع مؤكّد للأرشيف/u);
        assert.ok(!bothWaiting.includes(newNote));
      } else assert.match(bothWaiting, /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
      assert.match(bothWaiting, /الخدمات التي تعثّرت في هذا الفحص: Telegram، OneDrive/u);
      await tick(200);
      assert.equal(oneDriveProbe.lookups, 1, 'neither queue may resume while its saved wait remains');
      assert.deepEqual(oneDriveProbe.puts, bothFiles);
      assert.equal(reminderAttempts.length, beforeRetry);
      await runtime.dispose();
      runtime = undefined;

      const finishedFiles = [...bothFiles, ...(missingArchiveReceipt ? [bothFiles[0]] : []),
        ...(archiveChanged ? bothFiles : [bothFiles[1]])];
      const expectPartialQueues = () => {
        const delivered = reminderAttempts.slice(beforeRetry)
          .map(message => message.reply_parameters?.message_id);
        assert.deepEqual(delivered, telegramFirst ? [independentReminderCard] : []);
        assert.deepEqual(oneDriveProbe.puts, telegramFirst ? bothFiles : finishedFiles);
      };
      if (archiveChanged) {
        runtime = boot(localMicrosoft);
        await webhook(forwardedNote);
        assert.deepEqual(oneDriveProbe.puts, bothFiles, 'a replay across restart cannot bypass the saved OneDrive wait');
        assert.equal(reminderAttempts.length, beforeRetry);
        await runtime.dispose();
        runtime = undefined;
      }
      setIndependentWait(telegramFirst ? telegramKey : driveKey, Date.now() - 1000);
      runtime = boot(localMicrosoft);
      if (missingArchiveReceipt) {
        oneDriveProbe.deferArchive = true;
        await tick(500);
        assert.deepEqual(oneDriveProbe.puts, [...bothFiles, bothFiles[0]]);
        const withheld = await status(independentWaitId + 5);
        assert.match(withheld, /ملف الأرشيف: لم يصل تأكيد الرفع/u);
        assert.match(withheld, /لم يبدأ رفع ملف المتابعة في هذه المحاولة؛ ينتظر تأكيد رفع الأرشيف/u);
        assert.match(withheld, /الإرسال التلقائي مؤجّل حتى نحو/u);
        assert.doesNotMatch(withheld, /آخر رفع مؤكّد للملفّين:|رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
        assert.equal(reminderAttempts.length, beforeRetry);
        assert.deepEqual(oneDriveProbe.puts, [...bothFiles, bothFiles[0]]);
        await restart(localMicrosoft);
      }
      await tick(200);
      expectPartialQueues();
      const oneWaiting = await status(independentWaitId + 2);
      if (telegramFirst) {
        assert.match(oneWaiting, /الرفع مؤجّل حتى نحو/u);
        assert.match(oneWaiting, /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
        assert.doesNotMatch(oneWaiting, /آخر رفع مؤكّد للملفّين:|الإرسال التلقائي مؤجّل/u);
      } else {
        assert.match(oneWaiting, /آخر رفع مؤكّد للملفّين:/u);
        assert.match(oneWaiting, /الإرسال التلقائي مؤجّل حتى نحو/u);
        assert.doesNotMatch(oneWaiting, /الرفع مؤجّل حتى نحو|ملف المتابعة بانتظار الرفع/u);
      }
      expectPartialQueues();
      await runtime.dispose();
      runtime = undefined;

      setIndependentWait(telegramFirst ? driveKey : telegramKey, Date.now() - 1000);
      runtime = boot(localMicrosoft);
      await tick(200);
      await tick(200);
      assert.deepEqual(reminderAttempts.slice(beforeRetry)
        .map(message => message.reply_parameters?.message_id), [independentReminderCard]);
      assert.deepEqual(oneDriveProbe.puts, finishedFiles);
      assert.equal(oneDriveProbe.archivePayloads.length, missingArchiveReceipt ? 3 : archiveChanged ? 2 : 1);
      if (archiveChanged) {
        assert.equal(archiveWorkbookTextCount(oneDriveProbe.archivePayloads[0], newNote), 0);
        for (const refreshed of oneDriveProbe.archivePayloads.slice(1)) {
          assert.equal(archiveWorkbookTextCount(refreshed, newNote), distinctEqualNotes ? 2 : 1);
        }
      }
      if (archiveChanged) {
        await webhook(forwardedNote);
        assert.deepEqual(oneDriveProbe.puts, finishedFiles, 'a replay after upload does not queue another export');
        assert.deepEqual(reminderAttempts.slice(beforeRetry)
          .map(message => message.reply_parameters?.message_id), [independentReminderCard]);
      }
      const bothResumed = await status(independentWaitId + 3);
      assert.match(bothResumed, /آخر رفع مؤكّد للملفّين:/u);
      assert.doesNotMatch(bothResumed, /الإرسال التلقائي مؤجّل|الرفع مؤجّل حتى نحو/u);
      await runtime.dispose();
      runtime = undefined;
      if (distinctEqualNotes) {
        const archived = new DatabaseSync(independentWaitDb, { readOnly: true });
        try {
          const keys = archived.prepare('SELECT message_key FROM messages WHERE original_text=? ORDER BY id')
            .all(newNote).map(row => row.message_key);
          assert.deepEqual(keys, [forwardedNote, separateNote].map(note => `7:${note.message_id}`));
        } finally { archived.close(); }
      }
      oneDriveProbe = null;
      console.log(distinctEqualNotes
        ? 'Local workerd kept both independently forwarded archive rows with identical text and ignored message replays.'
        : missingArchiveReceipt
        ? 'Local workerd withheld tracking across restart until the refreshed archive received confirmation.'
        : archiveChanged
        ? 'Local workerd archived a replayed forward exactly once and uploaded it before tracking without advancing Telegram.'
        : `Local workerd saved both HTTP 429 waits across restart and resumed ${mode} without duplicate work.`);
    }

    stateDir = mkdtempSync(join(dataDir, 'legacy-confirmed-reply-outcome-probe-'));
    runtime = boot();
    await webhook({ ...datedRequest, message_id: 1841, text: 'أرسل التقرير بتاريخ 2020-01-15 الساعة ١٧:٣٠' });
    const legacyOutcomeCard = 100 + sends.length;
    await webhook({ ...datedRequest, message_id: 1842, text: 'رفعت التقرير إلا الصفحتين الأخيرتين',
      date: datedRequest.date + 60, forward_origin: { ...datedRequest.forward_origin, date: datedRequest.date + 60 } });
    const legacyOutcomeReplyCard = 100 + sends.length;
    await press(legacyOutcomeReplyCard, confirmationButton(sends.at(-1)));
    await runtime.dispose();
    runtime = undefined;
    const legacyOutcomePath = findDisposableTracker(stateDir, [1841]);
    const legacyOutcomeSeed = new DatabaseSync(legacyOutcomePath);
    try {
      legacyOutcomeSeed.exec("UPDATE messages SET outcome='done' WHERE id=1842; UPDATE tasks SET status='done' WHERE id=1841;");
    } finally { legacyOutcomeSeed.close(); }
    const readLegacyOutcome = () => {
      const db = new DatabaseSync(legacyOutcomePath, { readOnly: true });
      try {
        return {
          task: { ...db.prepare('SELECT status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=1841').get() },
          reply: { ...db.prepare('SELECT review,task_id,outcome FROM messages WHERE id=1842').get() },
          exportVersion: db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value,
        };
      } finally { db.close(); }
    };
    const legacyOutcomeBefore = readLegacyOutcome();
    assert.equal(legacyOutcomeBefore.task.status, 'done');
    const legacyOutcomeEffects = [reminderAttempts.length, downloads.length];
    runtime = boot();
    await webhook({ message_id: 1843, text: '/task 1841' });
    assert.equal(edits.at(-1).message_id, legacyOutcomeCard);
    assert.match(edits.at(-1).text, /مراجعة الردّ #1842: المحفوظ «تسليم»، والتصنيف الحالي «متابعة»/u);
    assert.match(edits.at(-1).text, /لفتح بطاقة الردّ: \/reply 1842/u);
    await webhook({ message_id: 1844, text: '/reply ١٨٤٢' });
    assert.equal(edits.at(-1).message_id, legacyOutcomeReplyCard);
    await webhook({ message_id: 1845, text: '/pending اختلاف التصنيف' });
    assert.match(sends.at(-1).text, /#1842 · المحفوظ: تسليم · الحالي: متابعة · \/reply 1842/u);
    assert.doesNotMatch(sends.at(-1).text, /الصفحتين الأخيرتين/u);
    assert.match(edits.at(-1).text, /مراجعة الردّ #1842: المحفوظ «تسليم»، والتصنيف الحالي «متابعة»/u);
    assert.deepEqual([reminderAttempts.length, downloads.length], legacyOutcomeEffects);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(readLegacyOutcome(), legacyOutcomeBefore);
    console.log('Local workerd displayed the differing interpretation of a legacy confirmed reply after restart without changing tasks, reminders or exports.');

    const checkLegacyDeliveryProposal = async (name, target, originalReply) => {
      stateDir = mkdtempSync(join(dataDir, name + '-probe-'));
      runtime = boot();
      const legacyTransferMessage = (message_id, text, offset = 0) => ({
        ...datedRequest, message_id, text, date: datedRequest.date + offset,
        forward_origin: { ...datedRequest.forward_origin, date: datedRequest.date + offset },
      });
      await webhook(legacyTransferMessage(1861, 'أرسل ' + target + ' بتاريخ 2020-01-15 الساعة ١٧:٣٠'));
      await webhook(legacyTransferMessage(1862, 'أرسل تقرير المتابعة بتاريخ 2020-01-16 الساعة ١٨:٣٠', 30));
      const otherUploadTaskCard = 100 + sends.length;
      await webhook(legacyTransferMessage(1863, 'رفعت تقرير المتابعة', 60));
      const legacyTransferCard = 100 + sends.length;
      const staleTransferButton = confirmationButton(sends.at(-1));
      await runtime.dispose();
      runtime = undefined;
      const legacyTransferPath = findDisposableTracker(stateDir, [1861, 1862]);
      const legacyTransferSeed = new DatabaseSync(legacyTransferPath);
      try {
        // Preserve the old suggestion and its button while restoring the
        // original reply that an older parser paired with that suggestion.
        const changed = legacyTransferSeed.prepare("UPDATE messages SET original_text=? WHERE id=1863 AND candidate_id=1862 AND review='pending'")
          .run(originalReply);
        assert.equal(changed.changes, 1);
      } finally { legacyTransferSeed.close(); }
      const legacyTransferState = () => {
        const db = new DatabaseSync(legacyTransferPath, { readOnly: true });
        try {
          return {
            tasks: db.prepare('SELECT id,status,due_at,last_reply_id,last_reminder_for FROM tasks ORDER BY id').all(),
            reply: db.prepare('SELECT candidate_id,task_id,review,outcome FROM messages WHERE id=1863').get(),
          };
        } finally { db.close(); }
      };
      const savedLegacyTransfer = legacyTransferState();
      const beforeLegacyTransferReview = [reminderAttempts.length, downloads.length];
      runtime = boot();
      await press(legacyTransferCard, staleTransferButton);
      assert.match(answers.at(-1).text, /ما انحفظ الربط.*اختيار تكليف آخر/u);
      assert.equal(edits.at(-1).message_id, legacyTransferCard);
      assert.match(edits.at(-1).text, /الاقتراح المحفوظ قد يشير[^\\n]+التكليف #1861/u);
      assert.ok(!edits.at(-1).reply_markup.inline_keyboard.flat().some(b => b.text === 'تأكيد الربط'));
      assert.deepEqual(legacyTransferState(), savedLegacyTransfer);
      await restart();
      await press(legacyTransferCard, staleTransferButton);
      assert.match(answers.at(-1).text, /أحدث بطاقة/u);
      await webhook({ message_id: 1864, text: '/review ١٨٦٣' });
      assert.match(edits.at(-1).text, /الاقتراح المحفوظ قد يشير[^\\n]+التكليف #1861/u);
      await press(legacyTransferCard, deadlineButton(edits.at(-1), 'اختيار تكليف آخر'));
      const exactReportOption = edits.at(-1).reply_markup.inline_keyboard.flat().find(b => b.text.startsWith('#1861 '));
      assert.ok(exactReportOption, 'the exact report remains available for manual review');
      await press(legacyTransferCard, exactReportOption.callback_data);
      assert.deepEqual(legacyTransferState(), savedLegacyTransfer);
      assert.deepEqual([reminderAttempts.length, downloads.length], beforeLegacyTransferReview);
      await press(legacyTransferCard, deadlineButton(edits.at(-1), 'تأكيد الربط والتعديل'));
      await restart();
      await tick(200);
      await tick(200);
      assert.deepEqual(reminderAttempts.slice(beforeLegacyTransferReview[0]).map(m => m.reply_parameters?.message_id), [otherUploadTaskCard]);
      await runtime.dispose();
      runtime = undefined;
      const finalLegacyTransfer = legacyTransferState();
      assert.deepEqual({ ...finalLegacyTransfer.reply }, { candidate_id: 1861, task_id: 1861, review: 'confirmed', outcome: 'done' });
      assert.deepEqual(finalLegacyTransfer.tasks.map(t => [t.status, t.last_reply_id, t.last_reminder_for]), [
        ['done', 1863, null], ['waiting', null, '2020-01-16T16:30:00.000Z'],
      ]);
      console.log('Local workerd rejected the stale ' + name + ' confirmation and reminded only for the other report after manual review.');
    };
    await checkLegacyDeliveryProposal('legacy-other-upload-proposal', 'تقرير السلامة',
      'رفعت تقرير السلامة، لكن رفع تقرير المتابعة فشل أثناء المعالجة');
    await checkLegacyDeliveryProposal('legacy-elapsed-delivery-proposal', 'تقرير الحضور',
      'تم رفع تقرير الحضور بعد ساعة من استلامه');

    // Reopen both pages from persistent storage using the exact scope in
    // the displayed continuation. Seed only this disposable Worker store.
    stateDir = mkdtempSync(join(dataDir, 'scoped-card-queue-probe-'));
    runtime = boot();
    await webhook({ ...datedRequest, message_id: 1867, text: 'أرسل التقرير التجريبي بتاريخ 2020-01-15 الساعة ١٧:٣٠' });
    await runtime.dispose();
    runtime = undefined;
    const queuePath = findDisposableTracker(stateDir, [1867]);
    const queueSeed = new DatabaseSync(queuePath);
    try {
      queueSeed.exec("INSERT INTO trainers(id,name,active) VALUES ('b','مدرب تجريبي آخر',0)");
      const add = queueSeed.prepare(`INSERT INTO messages
        (id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_creation_unconfirmed)
        VALUES (?,?,'synthetic-hidden-queue-body','2020-01-15T12:00:00Z',?,'note','recorded','{}',1)`);
      for (let id = 9000; id < 9044; id++) add.run(id, 'fixture-card-scope:' + id, id % 2 === 0 ? 'a' : 'b');
      add.run(9044, 'fixture-card-scope:9044', null);
      add.run(9045, 'fixture-card-scope:9045', 'a');
      add.run(9046, 'fixture-card-scope:9046', 'a');
      add.run(9047, 'fixture-card-scope:9047', 'a');
      queueSeed.exec(`UPDATE messages SET card_creation_unconfirmed=0 WHERE id IN (9045,9046,9047);
        UPDATE messages SET card_id=9500 WHERE id=9045;
        UPDATE messages SET card_id=9007199254740993 WHERE id=9047;`);
    } finally { queueSeed.close(); }
    const queueSnapshot = () => {
      const db = new DatabaseSync(queuePath, { readOnly: true });
      try {
        return db.prepare(`SELECT id,trainer_id,pending_view,CAST(card_id AS TEXT) AS card_id,card_creation_unconfirmed
          FROM messages WHERE id BETWEEN 9000 AND 9047 ORDER BY id`).all();
      } finally { db.close(); }
    };
    const beforeQueue = queueSnapshot(), queueEffects = [edits.length, reminderAttempts.length, downloads.length];
    const beforeQueueSends = sends.length;
    const caseIds = text => Array.from(text.matchAll(/• رسالة #(\d+)/gu), hit => Number(hit[1]));
    runtime = boot();
    await webhook({ message_id: 1868, text: '/pending بطاقات بلا تأكيد #أحمد' });
    const queuePageOne = sends.at(-1).text;
    assert.match(queuePageOne, /بطاقات جديدة بلا تأكيد وصول: 22[^\n]*أحمد/u);
    assert.deepEqual(caseIds(queuePageOne), Array.from({ length: 20 }, (_, i) => 9000 + i * 2));
    const nextQueueCommand = queuePageOne.match(/لبقية البطاقات: ([^\n]+)/u)?.[1];
    assert.equal(nextQueueCommand, '/pending بطاقات بلا تأكيد بعد 9038 id a');
    await restart();
    await webhook({ message_id: 1869, text: nextQueueCommand });
    const queuePageTwo = sends.at(-1).text;
    assert.deepEqual(caseIds(queuePageTwo), [9040, 9042]);
    assert.match(queuePageTwo, /بطاقات جديدة بلا تأكيد وصول: 22[^\n]*أحمد/u);
    assert.doesNotMatch(queuePageTwo, /لبقية البطاقات|synthetic-hidden-queue-body|fixture-card-scope:/u);
    assert.doesNotMatch(queuePageOne, /synthetic-hidden-queue-body|fixture-card-scope:/u);
    await webhook({ message_id: 1870, text: '/pending بطاقات بلا تأكيد بعد 9039 id a' });
    assert.match(sends.at(-1).text, /رقم المتابعة غير متاح[^\n]+id a/u);
    assert.deepEqual(caseIds(sends.at(-1).text), []);
    await webhook({ message_id: 1871, text: '/pending بطاقات بلا تأكيد بلا مدرب' });
    assert.match(sends.at(-1).text, /بطاقات جديدة بلا تأكيد وصول: 1 · بلا مدرب/u);
    assert.deepEqual(caseIds(sends.at(-1).text), [9044]);
    assert.doesNotMatch(sends.at(-1).text, /synthetic-hidden-queue-body|fixture-card-scope:/u);
    await webhook({ message_id: 1872, text: '/sync' });
    assert.match(sends.at(-1).text, /بطاقات معلّقة بلا مدرّب: 1[^\n]+\/pending بطاقات بلا مدرب/u);
    assert.ok(sends.at(-1).text.includes('بطاقات جديدة لم تُرسل بعد: 1. لعرضها: /pending بطاقات جديدة'));
    assert.ok(sends.at(-1).text.includes('بطاقات موجودة بانتظار التحديث: 1. لعرضها: /pending بطاقات تحديث'));
    assert.match(sends.at(-1).text, /سجلّات فيها رقم بطاقة غير صالح: 1/u);
    assert.ok(sends.at(-1).text.includes('بطاقات معلّقة بأرقام غير صالحة: 1. للمراجعة: /pending بطاقات أرقام تالفة'));
    assert.match(sends.at(-1).text, /بطاقات بانتظار الإرسال: 47 ·/u);
    assert.match(sends.at(-1).text, /إجمالي البطاقات المعلّقة الموقوفة: 1/u);
    assert.doesNotMatch(sends.at(-1).text, /synthetic-hidden-queue-body|fixture-card-scope:/u);
    await webhook({ message_id: 1873, text: '/pending بطاقات تحديث id a' });
    assert.deepEqual(caseIds(sends.at(-1).text), [9045]);
    await webhook({ message_id: 1874, text: '/pending بطاقات جديدة id a' });
    assert.deepEqual(caseIds(sends.at(-1).text), [9046]);
    await webhook({ message_id: 1875, text: '/pending بطاقات بعد 9046 id a' });
    assert.deepEqual(caseIds(sends.at(-1).text), [9047]);
    assert.match(sends.at(-1).text, /رسالة #9047 · رقم البطاقة غير صالح · راجع المحادثة الخاصة/u);
    assert.doesNotMatch(sends.at(-1).text, /9007199254740993|\/card 9047/u);
    await webhook({ message_id: 1878, text: '/pending بطاقات أرقام تالفة id a' });
    assert.deepEqual(caseIds(sends.at(-1).text), [9047]);
    assert.doesNotMatch(sends.at(-1).text, /9007199254740993|\/card 9047/u);
    assert.equal(sends.length, beforeQueueSends + 9, 'only the requested private reports were sent');
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], queueEffects);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(queueSnapshot(), beforeQueue);
    console.log('Local workerd kept both card-queue pages scoped to the selected trainer across restart without delivering cards.');

    // Keep only the suspect binding and two neighbors in this disposable
    // queue so a scheduled pass can prove that a healthy card still sends.
    const deliverySeed = new DatabaseSync(queuePath);
    try {
      deliverySeed.exec(`UPDATE messages SET pending_view=NULL WHERE id BETWEEN 9000 AND 9046;
        INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,pending_view,card_id) VALUES
          (9048,'fixture-card-scope:9048','بطاقة تجربة سليمة','2020-01-15T12:00:00Z','a','note','recorded','{}',NULL),
          (9049,'fixture-card-scope:9049','بطاقة تجربة برقم غير صالح','2020-01-15T12:00:00Z','a','note','recorded','{}',0),
          (9050,'fixture-card-scope:9050','سجل تجربة غير متسق','2020-01-15T12:00:00Z','a','note','recorded','{}',NULL),
          (9053,'fixture-card-scope:9053','بطاقة تجربة بلا تأكيد','2020-01-15T12:00:00Z','a','note','recorded','{}',NULL);
        UPDATE messages SET card_creation_unconfirmed=9007199254740993 WHERE id=9050;
        UPDATE messages SET card_creation_unconfirmed=1 WHERE id=9053;`);
    } finally { deliverySeed.close(); }
    const heldBefore = queueSnapshot().find(row => row.id === 9047);
    const deliverySends = sends.length, deliveryEdits = edits.length;
    runtime = boot();
    await webhook({ message_id: 1876, text: '/card 9047' });
    await webhook({ message_id: 1877, text: '/card 9049' });
    assert.equal(sends.length, deliverySends + 2, 'manual lookup only sends the read-only notices');
    assert.ok(sends.slice(deliverySends).every(row => /رقمها المحفوظ غير صالح/u.test(row.text)));
    await webhook({ message_id: 1879, text: '/card 9050' });
    assert.equal(sends.length, deliverySends + 3);
    assert.match(sends.at(-1).text, /سجلّ تأكيد وصولها غير متّسق/u);
    await webhook({ message_id: 1880, text: '/pending بطاقات تأكيد تالف id a' });
    assert.deepEqual(caseIds(sends.at(-1).text), [9050]);
    assert.match(sends.at(-1).text, /رسالة #9050 · سجلّ الوصول غير متّسق · راجع المحادثة الخاصة/u);
    assert.doesNotMatch(sends.at(-1).text, /9007199254740993|\/card 9050/u);
    await webhook({ message_id: 1881, text: '/pending بطاقات موقوفة كلها id a' });
    assert.deepEqual(caseIds(sends.at(-1).text), [9047,9049,9050]);
    assert.doesNotMatch(sends.at(-1).text, /9007199254740993|\/card \d+/u);
    await restart();
    for (let check = 0; check < 2; check++) {
      const response = await runtime.dispatchFetch('https://worker.invalid/tick', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token },
      });
      assert.equal(response.status, 200, await response.text());
    }
    const newCards = sends.slice(deliverySends).filter(row => /^رسالة #90(?:47|48|49) ·/u.test(row.text));
    assert.equal(newCards.length, 1);
    assert.match(newCards[0].text, /^رسالة #9048 ·/u);
    assert.equal(sends.slice(deliverySends).filter(row => /^رسالة #9050 ·/u.test(row.text)).length, 0);
    assert.equal(sends.slice(deliverySends).filter(row => /^رسالة #9053 ·/u.test(row.text)).length, 1);
    assert.equal(edits.length, deliveryEdits);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(queueSnapshot().find(row => row.id === 9047), heldBefore);
    const verifyHeld = new DatabaseSync(queuePath, { readOnly: true });
    try {
      const rows = verifyHeld.prepare('SELECT id,card_id,pending_view,card_creation_unconfirmed FROM messages WHERE id IN (9048,9049) ORDER BY id').all();
      assert.ok(rows[0].card_id > 0 && rows[0].pending_view == null);
      assert.deepEqual({ ...rows[1] }, { id: 9049, card_id: 0, pending_view: '{}', card_creation_unconfirmed: 0 });
      const markerRows = verifyHeld.prepare('SELECT id,card_id,pending_view,CAST(card_creation_unconfirmed AS TEXT) AS card_creation_unconfirmed FROM messages WHERE id IN (9050,9053) ORDER BY id').all();
      assert.deepEqual({ ...markerRows[0] }, { id: 9050, card_id: null, pending_view: '{}', card_creation_unconfirmed: '9007199254740993' });
      assert.ok(markerRows[1].card_id > 0 && markerRows[1].pending_view == null && markerRows[1].card_creation_unconfirmed === '0');
    } finally { verifyHeld.close(); }
    console.log('Local workerd skipped invalid saved card IDs and sent only the healthy neighbor after restart.');
    console.log('Local workerd held the inconsistent receipt, while the genuinely unconfirmed card retried once.');

    const reminderSeed = new DatabaseSync(queuePath);
    try {
      reminderSeed.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
        (9051,'a','تكليف تذكير بلا بطاقة صالحة','2020-01-15T15:30:00.000Z'),
        (9052,'a','تكليف تذكير ببطاقة صالحة','2020-01-15T16:30:00.000Z');
        INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,card_id) VALUES
          (9051,'fixture-card-scope:9051','طلب تذكير تجريبي','2020-01-15T12:00:00Z','a','request','recorded',9051,9007199254740992),
          (9052,'fixture-card-scope:9052','طلب تذكير تجريبي','2020-01-15T12:00:00Z','a','request','recorded',9052,9552);`);
    } finally { reminderSeed.close(); }
    const reminderStart = reminderAttempts.length;
    runtime = boot();
    for (let check = 0; check < 2; check++) {
      const response = await runtime.dispatchFetch('https://worker.invalid/tick', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token },
      });
      assert.equal(response.status, 200, await response.text());
      if (check === 0) await restart();
    }
    const dueCalls = reminderAttempts.slice(reminderStart);
    assert.equal(dueCalls.length, 2);
    assert.match(dueCalls[0].text, /#9051[^]*2020-01-15 17:30 بتوقيت القدس/u);
    assert.equal(dueCalls[0].reply_parameters, undefined);
    assert.match(dueCalls[1].text, /#9052[^]*2020-01-15 18:30 بتوقيت القدس/u);
    assert.equal(dueCalls[1].reply_parameters?.message_id, 9552);
    await runtime.dispose();
    runtime = undefined;
    const verifyReminder = new DatabaseSync(queuePath, { readOnly: true });
    try {
      const rows = verifyReminder.prepare('SELECT t.last_reminder_for, CAST(m.card_id AS TEXT) AS card_id FROM tasks t JOIN messages m ON m.id=t.id WHERE t.id IN (9051,9052) ORDER BY t.id').all();
      assert.deepEqual(rows.map(row => [row.last_reminder_for, row.card_id]),
        [['2020-01-15T15:30:00.000Z','9007199254740992'], ['2020-01-15T16:30:00.000Z','9552']]);
    } finally { verifyReminder.close(); }
    console.log('Local workerd delivered both due reminders once, omitting only the malformed card reply target.');

    const reviewSeed = new DatabaseSync(queuePath);
    try {
      reviewSeed.exec(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,candidate_id,outcome,card_id,card_creation_unconfirmed) VALUES
        (9054,'fixture-card-scope:9054','synthetic-hidden-review','2020-01-15T12:00:00Z','a','reply','pending',9052,'followup',NULL,9007199254740993),
        (9055,'fixture-card-scope:9055','synthetic-hidden-review','2020-01-15T12:01:00Z','a','reply','pending',9052,'followup',9555,0),
        (9056,'fixture-card-scope:9056','synthetic-hidden-intake','2020-01-15T12:02:00Z',NULL,'unknown','pending',NULL,NULL,9007199254740994,0),
        (9057,'fixture-card-scope:9057','synthetic-hidden-intake','2020-01-15T12:03:00Z',NULL,'unknown','pending',NULL,NULL,NULL,0);`);
    } finally { reviewSeed.close(); }
    const safeReviewEffects = [edits.length, reminderAttempts.length, downloads.length];
    const safeReviewSends = sends.length;
    runtime = boot();
    await webhook({ message_id: 1882, text: '/pending مراجعة' });
    assert.match(sends.at(-1).text, /رسالة #9054[^\n]+البطاقة موقوفة/u);
    assert.match(sends.at(-1).text, /\/review 9055/u);
    assert.doesNotMatch(sends.at(-1).text, /\/review 9054|9007199254740993|synthetic-hidden/u);
    await restart();
    await webhook({ message_id: 1883, text: '/pending رد مقترح' });
    assert.match(sends.at(-1).text, /\/review 9055/u);
    assert.doesNotMatch(sends.at(-1).text, /\/review 9054|synthetic-hidden/u);
    await webhook({ message_id: 1884, text: '/pending فرز' });
    assert.match(sends.at(-1).text, /رسالة #9056[^\n]+البطاقة موقوفة/u);
    assert.match(sends.at(-1).text, /\/intake 9057/u);
    assert.doesNotMatch(sends.at(-1).text, /\/intake 9056|9007199254740994|synthetic-hidden/u);
    await webhook({ message_id: 1885, text: '/help بطاقات' });
    assert.match(sends.at(-1).text, /^دليل البطاقات المعلّقة/u);
    assert.ok(sends.at(-1).text.includes('/pending بطاقات موقوفة كلها'));
    assert.ok(sends.at(-1).text.includes('/pending بطاقات تأكيد تالف'));
    await webhook({ message_id: 1885, text: '/help بطاقات' });
    assert.equal(sends.length, safeReviewSends + 4);
    assert.deepEqual([edits.length, reminderAttempts.length, downloads.length], safeReviewEffects);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd kept review, proposed reply and intake lists readable despite damaged saved card fields.');

    beginPhase('deadline edits, exports and scheduling');
    stateDir = mkdtempSync(join(dataDir, 'relative-deadline-title-probe-'));
    runtime = boot();
    const relativeMessage = (message_id, text, offset = 0) => ({
      ...datedRequest, message_id, text, date: datedRequest.date + offset,
      forward_origin: { ...datedRequest.forward_origin, date: datedRequest.date + offset },
    });
    const namedEffects = [reminderAttempts.length, downloads.length];
    await webhook(relativeMessage(1850, 'تقرير الحضور رفعته بدون الختم المطلوب', 120));
    const lateMatchCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /لا يوجد تكليف مطابق/u);
    await webhook(relativeMessage(1856, 'تقرير الحضور رفعته بدون الخاتمة المطلوبة', 180));
    const unreadableOrderCard = 100 + sends.length;
    await webhook(relativeMessage(1851, 'أرسل تقرير الحضور بكرا الساعة ١٧'));
    await webhook(relativeMessage(1852, 'أرسل تقرير المتابعة بكرا الساعة ١٨', 60));
    const otherCard = 100 + sends.length;
    const namedReply = relativeMessage(1853, 'رفعت تقرير الحضور ومرفق تقرير المتابعة ما انرفع', 120);
    await webhook(namedReply);
    const namedReplyCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /التكليف #1851: تقرير الحضور بكرا الساعة ١٧/u);
    assert.match(sends.at(-1).text, /بانتظار التأكيد/u);
    await runtime.dispose();
    runtime = undefined;
    const namedStore = findDisposableTracker(stateDir, [1851, 1852]);
    const brokenOrder = new DatabaseSync(namedStore);
    try {
      brokenOrder.prepare("UPDATE messages SET original_at='2020-02-31T12:00:00Z' WHERE id=1856").run();
    } finally { brokenOrder.close(); }
    const namedState = () => {
      const db = new DatabaseSync(namedStore, { readOnly: true });
      try {
        return {
          tasks: db.prepare('SELECT id,status,due_at FROM tasks ORDER BY id').all().map(row => ({ ...row })),
          reply: { ...db.prepare('SELECT candidate_id,task_id,review FROM messages WHERE id=1853').get() },
          late: { ...db.prepare('SELECT candidate_id,task_id,review FROM messages WHERE id=1850').get() },
          unreadable: { ...db.prepare('SELECT original_at,candidate_id,task_id,review FROM messages WHERE id=1856').get() },
        };
      } finally { db.close(); }
    };
    const namedBefore = namedState();
    assert.deepEqual(namedBefore, {
      tasks: [
        { id: 1851, status: 'waiting', due_at: '2020-01-16T15:00:00.000Z' },
        { id: 1852, status: 'waiting', due_at: '2020-01-16T16:00:00.000Z' },
      ],
      reply: { candidate_id: 1851, task_id: null, review: 'pending' },
      late: { candidate_id: null, task_id: null, review: 'pending' },
      unreadable: { original_at: '2020-02-31T12:00:00Z', candidate_id: null, task_id: null, review: 'pending' },
    });

    runtime = boot();
    await webhook({ message_id: 1855, text: '/review 1850' });
    assert.equal(edits.at(-1).message_id, lateMatchCard);
    assert.match(edits.at(-1).text, /التكليف المطابق الآن #1851/u);
    assert.ok(!edits.at(-1).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
    await webhook({ message_id: 1857, text: '/review 1856' });
    assert.equal(edits.at(-1).message_id, unreadableOrderCard);
    assert.match(edits.at(-1).text, /تعذّر التحقّق من ترتيب الطلب والردّ/u);
    assert.doesNotMatch(edits.at(-1).text, /#1851|2020-02-31/u);
    assert.deepEqual(namedState(), namedBefore);
    await webhook({ message_id: 1854, text: '/review 1853' });
    assert.equal(edits.at(-1).message_id, namedReplyCard);
    const namedConfirm = buttonTap(namedReplyCard, confirmationButton(edits.at(-1)));
    await update(namedConfirm);
    assert.match(edits.at(-1).text, /أبلغ بالإنجاز/u);
    await restart();
    await webhook(namedReply);
    await update(namedConfirm);
    await tick(200);
    await tick(200);
    assert.deepEqual([reminderAttempts.length, downloads.length], [namedEffects[0] + 1, namedEffects[1]]);
    assert.equal(reminderAttempts.at(-1).reply_parameters?.message_id, otherCard);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(namedState(), {
      tasks: [{ ...namedBefore.tasks[0], status: 'done' }, namedBefore.tasks[1]],
      reply: { candidate_id: 1851, task_id: 1851, review: 'confirmed' },
      late: namedBefore.late,
      unreadable: namedBefore.unreadable,
    });
    console.log('Local workerd matched the report title with a relative deadline, kept both deadlines across restarts, and only reminded for the unrelated open task after coordinator confirmation.');

    stateDir = mkdtempSync(join(dataDir, 'legacy-score-intake-probe-'));
    runtime = boot();
    const intakeScore = 'السَّلامُ عليكم، تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
    const legacyScore = { ...forward, message_id: 1901, text: intakeScore,
      forward_origin: { ...forward.forward_origin, sender_user: { id: 77 } } };
    await webhook({ ...legacyScore, text: 'نص تجريبي محفوظ في الفرز' });
    const legacyScoreCard = 100 + sends.length;
    const historicalReply = 'تقرير الحضور رفعته بدون الختم المطلوب';
    await webhook({ ...forward, message_id: 1905, text: 'نص تجريبي آخر في الفرز' });
    const historicalReplyCard = 100 + sends.length;
    await runtime.dispose();
    runtime = undefined;
    const intakeFile = findDisposableTracker(stateDir, []);
    // Seed the historical classification without changing this archive's identity.
    const intakeSeed = new DatabaseSync(intakeFile);
    try {
      const row = intakeSeed.prepare('SELECT type,review,trainer_id FROM messages WHERE id=1901').get();
      assert.deepEqual({ ...row }, { type: 'unknown', review: 'pending', trainer_id: null });
      intakeSeed.prepare('UPDATE messages SET original_text=? WHERE id=1901').run(intakeScore);
      intakeSeed.prepare('UPDATE messages SET original_text=? WHERE id=1905').run(historicalReply);
    } finally { intakeSeed.close(); }
    const readIntakeScore = () => {
      const db = new DatabaseSync(intakeFile, { readOnly: true });
      try {
        return { ...db.prepare('SELECT id,original_text,type,review,trainer_id,draft,card_id FROM messages WHERE id=1901').get() };
      } finally { db.close(); }
    };
    const initialScore = readIntakeScore();
    const readHistoricalReply = () => {
      const db = new DatabaseSync(intakeFile, { readOnly: true });
      try {
        return { ...db.prepare('SELECT original_text,type,review,trainer_id,draft,task_id,candidate_id,outcome FROM messages WHERE id=1905').get() };
      } finally { db.close(); }
    };
    const originalHistoricalReply = readHistoricalReply();
    assert.equal(originalHistoricalReply.type, 'unknown');
    const chooseScore = label => {
      const button = edits.at(-1).reply_markup.inline_keyboard.flat().find(option => option.text === label);
      assert.ok(button, label);
      return press(legacyScoreCard, button.callback_data);
    };
    const outboundBeforeScore = [reminderAttempts.length, downloads.length];
    runtime = boot();
    await webhook({ message_id: 1906, text: '/intake 1905' });
    assert.equal(edits.at(-1).message_id, historicalReplyCard);
    assert.match(edits.at(-1).text, /النوع المقترح: ردّ · متابعة/u);
    assert.deepEqual(readHistoricalReply(), originalHistoricalReply);
    assert.deepEqual([reminderAttempts.length, downloads.length], outboundBeforeScore);
    await webhook(legacyScore);
    await webhook({ message_id: 1902, text: '/intake 1901', from: { id: 22 } }, { ok: true, ignored: true });
    await webhook({ message_id: 1903, text: '/intake 1901' });
    assert.equal(edits.at(-1).message_id, legacyScoreCard);
    assert.match(edits.at(-1).text, /لم يُسجّل هذا التقييم بعد/u);
    await chooseScore('تعديل النوع');
    await chooseScore('ملاحظة');
    assert.match(edits.at(-1).text, /حدّد المدرّب قبل تأكيد تسجيل التقييم/u);
    await chooseScore('أحمد (a)');
    await runtime.dispose();
    runtime = undefined;
    const stagedScore = readIntakeScore();
    assert.deepEqual({ ...stagedScore, draft: null }, initialScore);
    assert.deepEqual(JSON.parse(stagedScore.draft), { trainer_id: 'a', type: 'note', task_id: null });

    runtime = boot();
    await webhook({ message_id: 1904, text: '/correction 1901' });
    assert.equal(edits.at(-1).message_id, legacyScoreCard);
    assert.match(edits.at(-1).text, /راجِع التعديل ثم أكّده/u);
    assert.match(edits.at(-1).text, /فترة التقييم المحدّدة: 2026-12 · الأسبوع 4/u);
    await chooseScore('تأكيد التعديل');
    assert.doesNotMatch(edits.at(-1).text, /لم يُسجّل|راجِع التعديل/u);
    assert.deepEqual([reminderAttempts.length, downloads.length], outboundBeforeScore);
    await runtime.dispose();
    runtime = undefined;
    assert.deepEqual(readIntakeScore(), { ...initialScore, type: 'note', review: 'recorded', trainer_id: 'a' });
    assert.deepEqual(readHistoricalReply(), originalHistoricalReply);
    console.log('Local workerd previewed an old untyped report without changing its record, and recovered a score draft until coordinator confirmation.');

    stateDir = mkdtempSync(join(dataDir, 'deadline-removal-probe-'));
    runtime = boot();
    const lecture = { ...datedRequest, message_id: 2001, text: 'يرجى تسليم المحاضرة التجريبية بتاريخ 2020-01-15 الساعة ١٧:٣٠' };
    const removeRequest = { ...lecture, message_id: 2002, text: 'الرجاء إلغاء موعد تسليم المحاضرة التجريبية' };
    const beforeRemoval = [reminderAttempts.length, downloads.length];
    await webhook(lecture);
    const lectureCard = 100 + sends.length;
    await webhook(removeRequest);
    assert.match(sends.at(-1).text, /لم يتغيّر أي تكليف.+بطاقة التكليف الأصلي/u);

    await restart();
    const beforeRemovalReplay = [sends.length, edits.length];
    await webhook(lecture);
    await webhook(removeRequest);
    assert.deepEqual([sends.length, edits.length], beforeRemovalReplay);
    const checkLectureReminder = async message_id => {
      await webhook({ message_id, text: '/pending تذكيرات' });
      assert.match(sends.at(-1).text, /المحاضرة التجريبية[^\n]+2020-01-15 17:30[^\n]+\/task 2001/u);
    };
    await checkLectureReminder(2003);
    await webhook({ message_id: 2004, text: '/task 2001' });
    assert.equal(edits.at(-1).message_id, lectureCard);
    await press(lectureCard, deadlineButton(edits.at(-1), 'إزالة الموعد'));
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-15 17:30$/mu);
    await checkLectureReminder(2005);
    const confirmRemoval = buttonTap(lectureCard, deadlineButton(edits.at(-1), 'تأكيد إزالة الموعد'));
    await update(confirmRemoval);
    assert.doesNotMatch(edits.at(-1).text, /2020-01-15 17:30/u);

    await restart();
    const afterRemoval = [sends.length, edits.length];
    await webhook(removeRequest);
    await update(confirmRemoval);
    assert.deepEqual([sends.length, edits.length], afterRemoval);
    await tick(200);
    await webhook({ message_id: 9910069, text: '/pending بلا موعد' });
    assert.match(sends.at(-1).text, /المحاضرة التجريبية[^\n]+بلا موعد باختيار المنسّق · #2001/u);
    await webhook({ message_id: 9910073, text: '/pending بلا موعد باختيار id a' });
    assert.match(sends.at(-1).text, /المحاضرة التجريبية[^\n]+بلا موعد باختيار المنسّق · \/task 2001/u);
    await webhook({ message_id: 9910070, text: '/pending يحتاج موعد id a' });
    assert.match(sends.at(-1).text, /لا توجد تكليفات تحتاج تحديد موعد لهذا المدرب/u);
    assert.doesNotMatch(sends.at(-1).text, /2001|المحاضرة التجريبية/u);
    await webhook({ message_id: 2006, text: '/pending تذكيرات' });
    assert.match(sends.at(-1).text, /لا توجد تذكيرات مستحقة غير مؤكّدة/u);
    assert.deepEqual([reminderAttempts.length, downloads.length], beforeRemoval);
    await runtime.dispose();
    runtime = undefined;

    const removalStore = new DatabaseSync(findDisposableTracker(stateDir, [2001]), { readOnly: true });
    try {
      const tasks = removalStore.prepare('SELECT id,status,due_at,last_reminder_for FROM tasks ORDER BY id').all();
      assert.deepEqual(tasks.map(task => ({ ...task })), [
        { id: 2001, status: 'waiting', due_at: null, last_reminder_for: null },
      ]);
      const request = removalStore.prepare('SELECT type,review,task_id FROM messages WHERE id=2002').get();
      assert.deepEqual({ ...request }, { type: 'unknown', review: 'pending', task_id: null });
    } finally { removalStore.close(); }
    console.log('Local workerd kept a forwarded deadline removal in intake and stopped reminders only after explicit confirmation on the original card.');

    stateDir = mkdtempSync(join(dataDir, 'keep-deadline-probe-'));
    runtime = boot();
    const keptTask = { ...datedRequest, message_id: 2011,
      text: 'أرسل تقرير نهاية السنة المالية (صيغة الملف: PDF): موعد التسليم بتاريخ ١٥ يناير ٢٠٢٠ الساعة ١٧:٣٠ بتوقيت القدس' };
    const reminderBaseline = reminderAttempts.length;
    const downloadsBaseline = downloads.length;
    await webhook(keptTask);
    const keptCard = 100 + sends.length;
    await press(keptCard, deadlineButton(sends.at(-1), 'إزالة الموعد'));
    const retiredRemoval = deadlineButton(edits.at(-1), 'تأكيد إزالة الموعد');
    await press(keptCard, deadlineButton(edits.at(-1), 'الاحتفاظ بالموعد'));

    await restart();
    const keptCounts = [sends.length, edits.length];
    await webhook(keptTask);
    await press(keptCard, retiredRemoval);
    assert.deepEqual([sends.length, edits.length], keptCounts);
    await webhook({ message_id: 2012, text: '/task 2011' });
    assert.equal(edits.at(-1).message_id, keptCard);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-15 17:30$/mu);
    await press(keptCard, deadlineButton(edits.at(-1), 'إزالة الموعد'));
    assert.notEqual(deadlineButton(edits.at(-1), 'تأكيد إزالة الموعد'), retiredRemoval);
    const currentPreview = edits.at(-1);
    await press(keptCard, retiredRemoval);
    assert.equal(edits.at(-1), currentPreview);
    await press(keptCard, deadlineButton(edits.at(-1), 'الاحتفاظ بالموعد'));
    await webhook({ message_id: 2013, text: '/pending تذكيرات' });
    assert.match(sends.at(-1).text, /تقرير نهاية السنة المالية[^\n]+2020-01-15 17:30[^\n]+\/task 2011/u);

    await tick(200);
    assert.equal(reminderAttempts.length, reminderBaseline + 1);
    assert.equal(reminderAttempts.at(-1).reply_parameters?.message_id, keptCard);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-15 17:30 بتوقيت القدس/u);
    const separateMeeting = { ...datedRequest, message_id: 2014,
      text: 'أرسل الملخص: أنا متاح ١٦ يناير ٢٠٢٠ بعد الساعة ١٨:٠٠ بتوقيت القاهرة؛ آخر موعد للتسليم ١٧ يناير ٢٠٢٠ الساعة ١٧:٠٠ بتوقيت القدس؛ صيغة الملف: PDF' };
    const foreignDelivery = { ...datedRequest, message_id: 2015,
      text: 'أرسل التقرير: الاجتماع ١٦ يناير ٢٠٢٠ الساعة ١٨:٠٠ بتوقيت القدس؛ موعد التسليم ١٧ يناير ٢٠٢٠ الساعة ٥ ونص المسا (GMT+3)' };
    await webhook(separateMeeting);
    const localCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: 2020-01-17 17:00$/mu);
    await webhook(foreignDelivery);
    const foreignCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /الموعد مكتوب بتوقيت آخر/u);
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    const namedChoice = { ...datedRequest, message_id: 2018, text: 'أرسل تقرير الخيارات ٢، ٣ أو ٤ شباط ٢٠٢٠ الساعة ١٨:٣٠' };
    const noYearChoice = { ...datedRequest, message_id: 2019, text: 'أرسل تقرير الخيارات ٢ أو ٣ من شباط الساعة ١٨:٣٠' };
    await webhook(namedChoice);
    const choiceCard = 100 + sends.length;
    const choiceOptions = sends.at(-1);
    for (const day of ['2020-02-02', '2020-02-03', '2020-02-04']) assert.ok(deadlineButton(choiceOptions, day));
    assert.match(choiceOptions.text, /الوقت المكتوب: 18:30 بتوقيت القدس/u);
    assert.match(choiceOptions.text, /^الموعد: غير محدد$/mu);
    await webhook(noYearChoice);
    assert.match(sends.at(-1).text, /السنة غير واضحة في التاريخ المكتوب/u);
    assert.doesNotMatch(sends.at(-1).text, /الوقت المكتوب|وجدت أكثر من تاريخ/u);
    const correctedTitle = { ...datedRequest, message_id: 2020,
      text: 'أرسل تقرير نهاية السنة المالية: موعد التسليم السبت الساعة ١٧:٠٠؛ قصدي الأحد' };
    await webhook(correctedTitle);
    const correctedCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    const inlineCorrection = { ...datedRequest, message_id: 2023,
      text: 'أرسل تقرير نهاية السنة المالية: موعد التسليم السبت الساعة ١٧:٠٠ (أقصد الأحد مساءً، قصدي الاثنين)' };
    await webhook(inlineCorrection);
    const inlineCard = 100 + sends.length;
    const assertInlineChoices = message => {
      for (const day of ['2020-01-18', '2020-01-19', '2020-01-20']) assert.ok(deadlineButton(message, day));
      assert.match(message.text, /^الموعد: غير محدد$/mu);
      assert.doesNotMatch(message.text, /الوقت المكتوب/u);
    };
    assertInlineChoices(sends.at(-1));
    assert.equal(reminderAttempts.length, reminderBaseline + 1);

    await restart();
    await press(keptCard, retiredRemoval);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(reminderBaseline).map(message => message.reply_parameters?.message_id),
      [keptCard, localCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-17 17:00 بتوقيت القدس/u);
    const beforeZoneQueue = [reminderAttempts.length, downloads.length, edits.length];
    await webhook({ message_id: 2027, text: '/pending توضيح الموعد توقيت' });
    assert.match(sends.at(-1).text, /^مواعيد تحتاج تأكيد التوقيت/u);
    assert.doesNotMatch(sends.at(-1).text, /\/task 201[89]/u);
    assert.match(sends.at(-1).text, /موعد بانتظار التحديد · توقيت مختلف؛ حدّد الموعد بتوقيت القدس · \/task 2015/u);
    assert.doesNotMatch(sends.at(-1).text, /GMT\+3|الساعة ٥ ونص/u);
    assert.deepEqual([reminderAttempts.length, downloads.length, edits.length], beforeZoneQueue);
    await webhook({ message_id: 2028, text: '/sync' });
    assert.match(sends.at(-1).text, /منها تحتاج تأكيد التوقيت: 1 · \/pending توضيح الموعد توقيت/u);
    assert.doesNotMatch(sends.at(-1).text, /GMT\+3|الساعة ٥ ونص|\/task 2015/u);
    assert.deepEqual([reminderAttempts.length, downloads.length, edits.length], beforeZoneQueue);
    await webhook({ message_id: 2016, text: '/task 2015' });
    assert.equal(edits.at(-1).message_id, foreignCard);
    assert.match(edits.at(-1).text, /الموعد مكتوب بتوقيت آخر/u);
    await press(foreignCard, deadlineButton(edits.at(-1), '2020-01-18'));
    assert.match(edits.at(-1).text, /اليوم المختار \(لم يُحفظ\): 2020-01-18 بتوقيت القدس/u);
    assert.match(edits.at(-1).text, /حدّد الساعة بتوقيت القدس/u);
    await tick(200);
    assert.equal(reminderAttempts.length, reminderBaseline + 2);
    await webhook({ message_id: 2017, text: '١٩:١٥ بتوقيت القدس', reply_to_message: { message_id: foreignCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-18 19:15$/mu);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(reminderBaseline).map(message => message.reply_parameters?.message_id),
      [keptCard, localCard, foreignCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-18 19:15 بتوقيت القدس/u);
    await webhook({ message_id: 2029, text: '/pending توضيح الموعد توقيت' });
    assert.match(sends.at(-1).text, /لا توجد مواعيد تحتاج تأكيد التوقيت/u);
    const namedDateTap = buttonTap(choiceCard, deadlineButton(choiceOptions, '2020-02-03'));
    await update(namedDateTap);
    assert.equal(edits.at(-1).message_id, choiceCard);
    assert.match(edits.at(-1).text, /^الموعد: 2020-02-03 18:30$/mu);
    await tick(200);
    const namedDateStable = [sends.length, edits.length];
    await webhook(namedChoice);
    await webhook(noYearChoice);
    await update(namedDateTap);
    await tick(200);
    assert.deepEqual([sends.length, edits.length], namedDateStable);
    assert.deepEqual(reminderAttempts.slice(reminderBaseline).map(message => message.reply_parameters?.message_id),
      [keptCard, localCard, foreignCard, choiceCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-02-03 18:30 بتوقيت القدس/u);
    await webhook({ message_id: 2021, text: '/task 2020' });
    assert.equal(edits.at(-1).message_id, correctedCard);
    assert.match(edits.at(-1).text, /^الموعد: غير محدد$/mu);
    await webhook({ message_id: 2022, text: '١٩ يناير ٢٠٢٠ ١٧:١٥', reply_to_message: { message_id: correctedCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-19 17:15$/mu);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(reminderBaseline).map(message => message.reply_parameters?.message_id),
      [keptCard, localCard, foreignCard, choiceCard, correctedCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-19 17:15 بتوقيت القدس/u);
    await webhook({ message_id: 2024, text: '/task 2023' });
    assert.equal(edits.at(-1).message_id, inlineCard);
    assertInlineChoices(edits.at(-1));
    const inlineDateTap = buttonTap(inlineCard, deadlineButton(edits.at(-1), '2020-01-20'));
    await update(inlineDateTap);
    assert.match(edits.at(-1).text, /^الموعد: غير محدد$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, reminderBaseline + 5);
    const confirmInlineClock = { message_id: 2025, text: '١٨:٤٥', reply_to_message: { message_id: inlineCard } };
    await webhook(confirmInlineClock);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-20 18:45$/mu);
    await tick(200);
    const inlineStable = [sends.length, edits.length];
    await webhook(inlineCorrection);
    await update(inlineDateTap);
    await webhook(confirmInlineClock);
    await tick(200);
    assert.deepEqual([sends.length, edits.length], inlineStable);
    assert.deepEqual(reminderAttempts.slice(reminderBaseline).map(message => message.reply_parameters?.message_id),
      [keptCard, localCard, foreignCard, choiceCard, correctedCard, inlineCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-20 18:45 بتوقيت القدس/u);
    assert.equal(downloads.length, downloadsBaseline);
    await runtime.dispose();
    runtime = undefined;

    const keptStore = new DatabaseSync(findDisposableTracker(stateDir, [2011, 2014, 2015, 2018, 2019, 2020, 2023]), { readOnly: true });
    try {
      const tasks = keptStore.prepare('SELECT id,status,due_at,last_reminder_for FROM tasks ORDER BY id').all();
      const originalDue = '2020-01-15T15:30:00.000Z';
      assert.deepEqual(tasks.map(task => ({ ...task })), [
        { id: 2011, status: 'waiting', due_at: originalDue, last_reminder_for: originalDue },
        { id: 2014, status: 'waiting', due_at: '2020-01-17T15:00:00.000Z', last_reminder_for: '2020-01-17T15:00:00.000Z' },
        { id: 2015, status: 'waiting', due_at: '2020-01-18T17:15:00.000Z', last_reminder_for: '2020-01-18T17:15:00.000Z' },
        { id: 2018, status: 'waiting', due_at: '2020-02-03T16:30:00.000Z', last_reminder_for: '2020-02-03T16:30:00.000Z' },
        { id: 2019, status: 'waiting', due_at: null, last_reminder_for: null },
        { id: 2020, status: 'waiting', due_at: '2020-01-19T15:15:00.000Z', last_reminder_for: '2020-01-19T15:15:00.000Z' },
        { id: 2023, status: 'waiting', due_at: '2020-01-20T16:45:00.000Z', last_reminder_for: '2020-01-20T16:45:00.000Z' },
      ]);
      assert.equal(JSON.parse(keptStore.prepare('SELECT due_draft FROM tasks WHERE id=2019').get().due_draft).yearReview, true);
      const archivedTitle = keptStore.prepare('SELECT card_id, original_text FROM messages WHERE id=2011').get();
      assert.deepEqual({ ...archivedTitle }, { card_id: keptCard, original_text: keptTask.text });
      const archivedCorrections = keptStore.prepare('SELECT card_id, original_text FROM messages WHERE id=2023').get();
      assert.deepEqual({ ...archivedCorrections }, { card_id: inlineCard, original_text: inlineCorrection.text });
    } finally { keptStore.close(); }
    console.log('Local workerd preserved the archived format note and the explicit deadline after a report-title colon and sent its reminder once across restarts; a conflicting correction stayed unscheduled until an exact reply.');
    console.log('Local workerd kept the archived punctuation and all three grouped correction dates across restart, sent no reminder after choosing the day alone, and sent one after saving a new clock.');
    console.log('Local workerd kept availability and delivery zones separate across restart and reminded on a foreign deadline only after an exact Jerusalem reply.');
    console.log('Local workerd preserved a shared clock across restart and sent one reminder for the selected written Gregorian date, leaving the missing year unresolved.');

    stateDir = mkdtempSync(join(dataDir, 'negated-deadline-probe-'));
    runtime = boot();
    const negated = { ...datedRequest, message_id: 2030, text: 'أرسل تقرير موعد التسليم مش في يوم بكرا الساعة ١٧' };
    const beforeNegated = reminderAttempts.length;
    await webhook(negated);
    const negatedCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    assert.match(sends.at(-1).text, /ورد موعد منفيّ/u);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeNegated);
    await restart();
    await webhook({ message_id: 2032, text: '/pending توضيح الموعد' });
    assert.match(sends.at(-1).text, /ورد موعد منفيّ/u);
    assert.equal(reminderAttempts.length, beforeNegated);
    await webhook({ message_id: 2031, text: '١٨ يناير ٢٠٢٠ ١٦:٤٥', reply_to_message: { message_id: negatedCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-18 16:45$/mu);
    await webhook({ message_id: 2033, text: '/pending توضيح الموعد' });
    assert.doesNotMatch(sends.at(-1).text, /ورد موعد منفيّ/u);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeNegated).map(message => message.reply_parameters?.message_id), [negatedCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-18 16:45 بتوقيت القدس/u);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd kept a negated deadline unscheduled after restart and reminded only for the explicit replacement.');

    stateDir = mkdtempSync(join(dataDir, 'availability-only-probe-'));
    runtime = boot();
    const availabilityOnly = { ...datedRequest, message_id: 2035, text: 'أرسل التقرير: أنا موجود بكرا الساعة ١٧' };
    const availabilityBaseline = reminderAttempts.length;
    await webhook(availabilityOnly);
    const availabilityCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    assert.match(sends.at(-1).text, /في أي يوم يحين الموعد/u);
    await tick(200);
    assert.equal(reminderAttempts.length, availabilityBaseline);
    await restart();
    await webhook({ message_id: 2036, text: '/task 2035' });
    assert.equal(edits.at(-1).message_id, availabilityCard);
    assert.match(edits.at(-1).text, /^الموعد: غير محدد$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, availabilityBaseline);

    const explicitDelivery = { ...datedRequest, message_id: 2037,
      text: 'أرسل تقرير المتابعة: موعد التسليم ١٨ يناير ٢٠٢٠ الساعة ١٨:٣٠؛ أنا فاضية بكرا الساعة ٥ المسا' };
    await webhook(explicitDelivery);
    const explicitCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: 2020-01-18 18:30$/mu);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(availabilityBaseline).map(message => message.reply_parameters?.message_id), [explicitCard]);
    const exactDelivery = { message_id: 2038, text: '١٩ يناير ٢٠٢٠ ١٦:٤٥', reply_to_message: { message_id: availabilityCard } };
    await webhook(exactDelivery);
    assert.equal(edits.at(-1).message_id, availabilityCard);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-19 16:45$/mu);
    await tick(200);
    await webhook(availabilityOnly);
    await webhook(explicitDelivery);
    await webhook(exactDelivery);
    await tick(200);
    const availabilityReminders = reminderAttempts.slice(availabilityBaseline);
    assert.deepEqual(availabilityReminders.map(message => message.reply_parameters?.message_id), [explicitCard, availabilityCard]);
    assert.match(availabilityReminders[0].text, /الموعد: 2020-01-18 18:30 بتوقيت القدس/u);
    assert.match(availabilityReminders[1].text, /الموعد: 2020-01-19 16:45 بتوقيت القدس/u);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd kept colloquial availability unscheduled across restart and reminded once for each confirmed delivery deadline.');

    stateDir = mkdtempSync(join(dataDir, 'delivery-clock-before-availability-'));
    runtime = boot();
    const clockBeforeAvailability = { ...datedRequest, message_id: 62101,
      text: 'أرسل التقرير\nموعد التسليم الساعة ١٨:٣٠؛ أنا موجود بكرا الساعة ١٧' };
    const beforeClockOnly = reminderAttempts.length;
    await webhook(clockBeforeAvailability);
    const clockOnlyCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    await tick(200);
    await restart();
    await webhook({ message_id: 62102, text: '/task 62101' });
    assert.equal(edits.at(-1).message_id, clockOnlyCard);
    assert.match(edits.at(-1).text, /^الموعد: غير محدد$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeClockOnly);
    const chooseDay = buttonTap(clockOnlyCard, deadlineButton(edits.at(-1), '2020-01-20'));
    await update(chooseDay);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-20 18:30$/mu);
    await tick(200);
    await webhook(clockBeforeAvailability);
    await update(chooseDay);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeClockOnly).map(message => message.reply_parameters?.message_id), [clockOnlyCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-20 18:30 بتوقيت القدس/u);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd held a delivery clock without borrowing the later availability day, then reminded once for the selected day.');

    stateDir = mkdtempSync(join(dataDir, 'elapsed-deadline-probe-'));
    runtime = boot();
    const elapsed = { ...datedRequest, message_id: 2040, text: 'أرسل التقرير خلال ثلاثة أسابيع من الاجتماع بكرا الساعة ١٧' };
    const beforeElapsed = reminderAttempts.length;
    await webhook(elapsed);
    const elapsedCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    assert.match(sends.at(-1).text, /المذكور مدة/u);
    await tick(200);
    await restart();
    await webhook({ message_id: 2042, text: '/pending توضيح الموعد' });
    assert.match(sends.at(-1).text, /مدة تحتاج موعدًا محددًا/u);
    assert.match(sends.at(-1).text, / · مدة تحتاج موعدًا محددًا · \/task 2040/u);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeElapsed);
    await webhook({ message_id: 2041, text: '١٨ يناير ٢٠٢٠ ١٦:٥٠', reply_to_message: { message_id: elapsedCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-18 16:50$/mu);
    await webhook({ message_id: 2043, text: '/pending توضيح الموعد' });
    assert.doesNotMatch(sends.at(-1).text, /مدة تحتاج موعدًا محددًا/u);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeElapsed).map(message => message.reply_parameters?.message_id), [elapsedCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-18 16:50 بتوقيت القدس/u);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd preserved the duration clarification reason across restart and reminded once after coordinator confirmation.');

    stateDir = mkdtempSync(join(dataDir, 'relative-date-conflict-probe-'));
    runtime = boot();
    const dateConflict = { ...datedRequest, message_id: 2050,
      text: 'أرسل التقرير بتاريخ ٢٠٢٠-٠١-٢٠ يعني بعد ثلاثة أسابيع الساعة ١٧' };
    const beforeDateConflict = reminderAttempts.length;
    await webhook(dateConflict);
    const dateConflictCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    assert.match(sends.at(-1).text, /التاريخ المكتوب لا يطابق المدة/u);
    await restart();
    await webhook({ message_id: 2052, text: '/pending توضيح الموعد' });
    assert.match(sends.at(-1).text, / · التاريخ لا يطابق المدة · \/task 2050/u);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeDateConflict);
    await webhook({ message_id: 2051, text: '٢١ يناير ٢٠٢٠ ١٦:٥٠', reply_to_message: { message_id: dateConflictCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-21 16:50$/mu);
    await webhook({ message_id: 2053, text: '/pending توضيح الموعد' });
    assert.doesNotMatch(sends.at(-1).text, /التاريخ لا يطابق المدة/u);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeDateConflict).map(message => message.reply_parameters?.message_id), [dateConflictCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd preserved the contradictory day offset reason across restart and reminded once for the confirmed date.');

    stateDir = mkdtempSync(join(dataDir, 'mixed-availability-promise-probe-'));
    runtime = boot();
    const promiseBaseline = reminderAttempts.length;
    const mixedPromise = { ...datedRequest, message_id: 62001,
      text: 'أرسل التقرير؛ أنا موجود بكرا الساعة ١٧ وبسلم التقرير؛ موعد التسليم ١٨ يناير ٢٠٢٠ الساعة ١٨:٣٠' };
    await webhook(mixedPromise);
    const mixedCard = 100 + sends.length;
    const assertConflictCard = text => {
      assert.match(text, /^الموعد: غير محدد$/mu);
      assert.match(text, /ورد أكثر من موعد للتسليم/u);
    };
    assertConflictCard(sends.at(-1).text);
    await tick(200);
    assert.equal(reminderAttempts.length, promiseBaseline);
    await restart();
    await webhook({ message_id: 62002, text: '/task 62001' });
    assert.equal(edits.at(-1).message_id, mixedCard);
    assertConflictCard(edits.at(-1).text);
    await webhook({ message_id: 62003, text: '/pending توضيح الموعد تضارب id a' });
    assert.match(sends.at(-1).text, /تكليف #62001.*أكثر من موعد للتسليم · \/task 62001/u);
    assert.doesNotMatch(sends.at(-1).text, /أنا موجود/u);
    const timeOnly = { message_id: 62004, text: '١٨:٣٠', reply_to_message: { message_id: mixedCard } };
    const editsBeforeTime = edits.length;
    const sendsBeforeTime = sends.length;
    await webhook({ message_id: 62008, text: 'تمام، الساعة ١٨:٣٠', reply_to_message: { message_id: mixedCard } });
    assert.equal(sends.length, sendsBeforeTime);
    await webhook(timeOnly);
    assert.equal(sends.length, sendsBeforeTime + 1);
    assert.equal(sends.at(-1).reply_parameters?.message_id, timeOnly.message_id);
    assert.match(sends.at(-1).text, /ما انحفظ الموعد[^]*تاريخ التسليم كامل مع الساعة بتوقيت القدس/u);
    const spokenTimeOnly = { message_id: 62009, text: 'الساعة خمسة ونص المسا', reply_to_message: { message_id: mixedCard } };
    await webhook(spokenTimeOnly);
    assert.equal(sends.length, sendsBeforeTime + 2);
    assert.equal(sends.at(-1).reply_parameters?.message_id, spokenTimeOnly.message_id);
    assert.match(sends.at(-1).text, /تاريخ التسليم كامل مع الساعة بتوقيت القدس/u);
    await restart();
    await webhook(timeOnly);
    await webhook(spokenTimeOnly);
    assert.equal(sends.length, sendsBeforeTime + 2);
    assert.equal(edits.length, editsBeforeTime);
    await tick(200);
    assert.equal(reminderAttempts.length, promiseBaseline);
    await webhook({ message_id: 62005, text: '/task 62001' });
    assertConflictCard(edits.at(-1).text);

    const fixedPromise = { message_id: 62006, text: '٢٠ يناير ٢٠٢٠ ١٦:٤٥', reply_to_message: { message_id: mixedCard } };
    await webhook(fixedPromise);
    assert.equal(edits.at(-1).message_id, mixedCard);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-20 16:45$/mu);
    assert.doesNotMatch(edits.at(-1).text, /ورد أكثر من موعد للتسليم/u);
    await webhook({ message_id: 62007, text: '/pending توضيح الموعد تضارب id a' });
    assert.match(sends.at(-1).text, /لا توجد مواعيد تسليم متضاربة/u);
    await tick(200);
    await webhook(mixedPromise);
    await webhook(timeOnly);
    await webhook(fixedPromise);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(promiseBaseline).map(message => message.reply_parameters?.message_id), [mixedCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-20 16:45 بتوقيت القدس/u);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd kept a mixed delivery promise in review after a time-only reply and reminded once after an exact deadline.');

    stateDir = mkdtempSync(join(dataDir, 'later-promise-conflict-probe-'));
    runtime = boot();
    const laterPromise = { ...datedRequest, message_id: 62201,
      text: 'أرسل التقرير: موعد التسليم ١٨ يناير ٢٠٢٠ الساعة ١٨:٣٠؛ أنا موجود بكرا الساعة ١٦ وبسلم التقرير' };
    const laterPromiseBaseline = reminderAttempts.length;
    await webhook(laterPromise);
    const laterPromiseCard = 100 + sends.length;
    assertConflictCard(sends.at(-1).text);
    await tick(200);
    await restart();
    await webhook({ message_id: 62202, text: '/task 62201' });
    assert.equal(edits.at(-1).message_id, laterPromiseCard);
    assertConflictCard(edits.at(-1).text);
    const laterClock = { message_id: 62203, text: '١٩:١٥', reply_to_message: { message_id: laterPromiseCard } };
    await webhook(laterClock);
    assert.equal(sends.at(-1).reply_parameters?.message_id, laterClock.message_id);
    assert.match(sends.at(-1).text, /تاريخ التسليم كامل مع الساعة بتوقيت القدس/u);
    await tick(200);
    assert.equal(reminderAttempts.length, laterPromiseBaseline);
    const resolvedLaterPromise = { message_id: 62204, text: '٢١ يناير ٢٠٢٠ ١٩:١٥',
      reply_to_message: { message_id: laterPromiseCard } };
    await webhook(resolvedLaterPromise);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-21 19:15$/mu);
    await tick(200);
    await webhook(laterPromise);
    await webhook(laterClock);
    await webhook(resolvedLaterPromise);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(laterPromiseBaseline).map(message => message.reply_parameters?.message_id),
      [laterPromiseCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-21 19:15 بتوقيت القدس/u);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd held a later conflicting promise across restart and reminded once for the coordinator’s deadline.');

    stateDir = mkdtempSync(join(dataDir, 'repeated-delivery-deadline-probe-'));
    runtime = boot();
    const repeatBaseline = reminderAttempts.length;
    const repeatPrefix = 'أرسل التقرير: موعد التسليم ١٨ يناير ٢٠٢٠ الساعة ١٨:٣٠؛ الاجتماع بكرا الساعة ١٦؛ موعد التسليم ';
    const agreedDelivery = { ...datedRequest, message_id: 62301,
      text: repeatPrefix + '١٨ يناير ٢٠٢٠ الساعة ٦ ونص المسا' };
    const disagreedDelivery = { ...datedRequest, message_id: 62302,
      text: repeatPrefix + '١٩ يناير ٢٠٢٠ الساعة ٦ ونص المسا' };
    await webhook(agreedDelivery);
    const agreedCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: 2020-01-18 18:30$/mu);
    await webhook(disagreedDelivery);
    const disagreedCard = 100 + sends.length;
    assertConflictCard(sends.at(-1).text);
    await restart();
    await webhook({ message_id: 62303, text: '/task 62301' });
    assert.equal(edits.at(-1).message_id, agreedCard);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-18 18:30$/mu);
    await webhook({ message_id: 62304, text: '/task 62302' });
    assert.equal(edits.at(-1).message_id, disagreedCard);
    assertConflictCard(edits.at(-1).text);
    await tick(200);
    await webhook(agreedDelivery);
    await webhook(disagreedDelivery);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(repeatBaseline).map(message => message.reply_parameters?.message_id), [agreedCard]);
    assert.match(reminderAttempts.at(-1).text, /الموعد: 2020-01-18 18:30 بتوقيت القدس/u);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd reminded once for equivalent repeated deadlines after restart, and left conflicting dates unscheduled.');

    stateDir = mkdtempSync(join(dataDir, 'separate-delivery-conflict-probe-'));
    runtime = boot();
    const beforeDeliveryConflict = reminderAttempts.length;
    await webhook({ ...datedRequest, message_id: 2150,
      text: 'أرسل التقرير بكرا الساعة ١٧، موعد التسليم ١٨ يناير ٢٠٢٠ الساعة ١٨:٣٠' });
    const deliveryConflictCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    assert.match(sends.at(-1).text, /ورد أكثر من موعد للتسليم/u);
    await webhook({ ...datedRequest, message_id: 2154, text: 'أرسل التقرير بكرا بعد الساعة ١٧' });
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    await restart();
    await webhook({ message_id: 2155, text: '/pending توضيح الموعد' });
    assert.match(sends.at(-1).text, /\/task 2154/u);
    const beforeConflictReview = [edits.length, downloads.length, reminderAttempts.length];
    const helpMessage = { message_id: 2158, text: '/help مواعيد' };
    const beforeDeadlineHelp = sends.length;
    await webhook({ message_id: 2159, text: '/help مواعيد', from: { id: 99 } }, { ok: true, ignored: true });
    assert.equal(sends.length, beforeDeadlineHelp);
    await webhook(helpMessage);
    const help = sends.at(-1);
    assert.equal(help.reply_parameters?.message_id, 2158);
    assert.match(help.text, /^دليل مواعيد التسليم/u);
    assert.match(help.text, /\/pending توضيح الموعد تضارب/u);
    assert.doesNotMatch(help.text, /OneDrive|أرسل التقرير/u);
    assert.match(help.text, /«إلغاء تعديل الموعد» يبقي الموعد المحفوظ وتذكيره/u);
    assert.match(help.text, /«إزالة الموعد» ثم «تأكيد إزالة الموعد»[^\n]+يبقى التكليف مفتوحًا/u);
    assert.match(help.text, /\/pending متأخر: تكليفات مفتوحة فات موعدها، حتى لو وصل تذكيرها/u);
    assert.match(help.text, /\/pending تذكيرات: تذكيرات مستحقة لم يُؤكّد إرسالها/u);
    assert.match(help.text, /العدد في أول صفحة يخصّ الفلتر[^\n]+وقت إعداد القائمة بتوقيت القدس/u);
    assert.match(help.text, /\/pending محاولات التذكير: تذكيرات قد تكون وصلت بلا تأكيد/u);
    assert.ok(help.text.length < 1000);
    const helpTypo = { message_id: 2160, text: '/help موعيد' };
    await webhook(helpTypo);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 2160);
    assert.match(sends.at(-1).text, /أرسل \/help.*أو \/help مواعيد/u);
    assert.doesNotMatch(sends.at(-1).text, /موعيد|دليل مواعيد التسليم/u);
    await webhook({ message_id: 2161, text: '/help\nمواعيد' });
    assert.equal(sends.at(-1).reply_parameters?.message_id, 2161);
    assert.match(sends.at(-1).text, /اكتب الأمر في سطر واحد/u);
    await restart();
    await webhook(helpMessage);
    await webhook(helpTypo);
    assert.equal(sends.length, beforeDeadlineHelp + 3);
    const invalidExport = { message_id: 2162, text: '/export\u0085٢٠٢٦-١٢' };
    await webhook(invalidExport);
    assert.equal(sends.at(-1).reply_parameters?.message_id, 2162);
    assert.match(sends.at(-1).text, /\/export دون إضافات/u);
    assert.doesNotMatch(sends.at(-1).text, /٢٠٢٦/u);
    const splitCommands = [
      { message_id: 9910001, text: '/sync\n٢٠٢٦-٠١ id a' },
      { message_id: 9910002, text: '/pending توضيح الموعد\u2028id a' },
      { message_id: 9910003, text: '/task\n٢١٥٠' },
    ];
    const beforeSplitReplies = sends.length;
    const sideEffectCounts = () => [edits.length, answers.length, downloads.length, reminderAttempts.length, unexpectedPreviewUploads];
    const beforeSplitEffects = sideEffectCounts();
    for (const [i, message] of splitCommands.entries()) {
      await webhook(message);
      assert.equal(sends.length, beforeSplitReplies + i + 1);
      assert.match(sends.at(-1).text, /في سطر واحد/u);
      assert.doesNotMatch(sends.at(-1).text, /OneDrive|تقرير|مواعيد بانتظار الاختيار|#2150/u);
      if (i < 2) assert.equal(sends.at(-1).reply_parameters?.message_id, message.message_id);
      await webhook(message);
      assert.equal(sends.length, beforeSplitReplies + i + 1);
    }
    await restart();
    await webhook(invalidExport);
    for (const message of splitCommands) await webhook(message);
    assert.equal(sends.length, beforeSplitReplies + splitCommands.length);
    assert.deepEqual(sideEffectCounts(), beforeSplitEffects);
    console.log('Local workerd replied once to split reports and card commands across restart without starting queued work.');

    const beforeInvalidSync = sideEffectCounts();
    for (const message of [
      { message_id: 9910004, text: '/sync ٢٠٢٦-١٣ id a' },
      { message_id: 9910005, text: '/sync ٢٠٢٦-٠١ كل المدرّبين' },
    ]) {
      const count = sends.length;
      await webhook(message);
      await webhook(message);
      assert.equal(sends.length, count + 1);
      assert.equal(sends.at(-1).reply_parameters?.message_id, message.message_id);
      assert.match(sends.at(-1).text, /^خيارات أمر \/sync غير صالحة[^\n]+\/sync دون إضافات/u);
      assert.doesNotMatch(sends.at(-1).text, /OneDrive|مواعيد بانتظار الاختيار|٢٠٢٦|كل المدرّبين/u);
    }
    assert.deepEqual(sideEffectCounts(), beforeInvalidSync);
    console.log('Local workerd returned usage for invalid sync scope instead of reading out global status.');

    await webhook({ message_id: 2152, text: '/pending توضيح الموعد تضارب id a' });
    assert.match(sends.at(-1).text, /تكليف #2150.*أكثر من موعد للتسليم · \/task 2150/u);
    assert.doesNotMatch(sends.at(-1).text, /أرسل التقرير|\/task 2154/u);
    await webhook({ message_id: 9910006, text: '/sync ٢٠٢٦-٠١ id a' });
    assert.equal(sends.at(-1).reply_parameters?.message_id, 9910006);
    assert.match(sends.at(-1).text, /^هذه حالة عامة لكلّ المدرّبين[^\n]+لم يُطبّق فلتر الشهر أو المدرّب/u);
    assert.match(sends.at(-1).text, /مواعيد بانتظار الاختيار: 2/u);
    assert.doesNotMatch(sends.at(-1).text, /٢٠٢٦-٠١| id a/u);
    await webhook({ message_id: 2156, text: '/sync' });
    assert.doesNotMatch(sends.at(-1).text, /لم يُطبّق فلتر/u);
    assert.match(sends.at(-1).text, /مواعيد بانتظار الاختيار: 2 · \/pending توضيح الموعد/u);
    assert.match(sends.at(-1).text, /منها مواعيد تسليم متضاربة: 1 · \/pending توضيح الموعد تضارب/u);
    assert.doesNotMatch(sends.at(-1).text, /أرسل التقرير|\/task 2150/u);
    assert.deepEqual([edits.length, downloads.length, reminderAttempts.length], beforeConflictReview);
    await runtime.dispose();
    runtime = undefined;
    const conflictStore = findDisposableTracker(stateDir, [2150, 2154]);
    const changeConflictLink = (from, to) => {
      const db = new DatabaseSync(conflictStore);
      try {
        assert.equal(db.prepare("UPDATE messages SET task_id=? WHERE id=2150 AND type='request' AND task_id IS ?")
          .run(to, from).changes, 1);
      } finally { db.close(); }
    };
    changeConflictLink(2150, null);
    runtime = boot();
    await webhook({ message_id: 9910031, text: '/sync' });
    const missingLink = sends.at(-1);
    assert.equal(missingLink.reply_parameters?.message_id, 9910031);
    assert.match(missingLink.text, /منها مواعيد تسليم متضاربة: 1 · \/pending توضيح الموعد تضارب/u);
    assert.match(missingLink.text, /مواعيد تسليم متضاربة تحتاج إصلاح رابط الطلب أولًا: 1 · \/pending روابط الطلبات/u);
    assert.doesNotMatch(missingLink.text, /أرسل التقرير|\/task 2150/u);
    await webhook({ message_id: 9910032, text: '/pending توضيح الموعد تضارب id a' });
    assert.match(sends.at(-1).text, /#2150 · رابط الطلب غير صالح/u);
    assert.match(sends.at(-1).text, /\/pending روابط الطلبات id a/u);
    assert.doesNotMatch(sends.at(-1).text, /أرسل التقرير|\/task 2150/u);

    await runtime.dispose();
    runtime = undefined;
    changeConflictLink(null, 2150);
    runtime = boot();
    await webhook({ message_id: 9910033, text: '/sync' });
    assert.match(sends.at(-1).text, /منها مواعيد تسليم متضاربة: 1/u);
    assert.doesNotMatch(sends.at(-1).text, /مواعيد تسليم متضاربة تحتاج إصلاح رابط الطلب/u);
    await webhook({ message_id: 9910034, text: '/pending توضيح الموعد تضارب id a' });
    assert.match(sends.at(-1).text, /تكليف #2150.*أكثر من موعد للتسليم · \/task 2150/u);
    assert.deepEqual([edits.length, downloads.length, reminderAttempts.length], beforeConflictReview);
    console.log('Local workerd kept the conflict in review across restarts and restored its task shortcut only after repairing the saved request link.');

    await tick(200);
    assert.equal(reminderAttempts.length, beforeDeliveryConflict);
    await webhook({ message_id: 2151, text: '١٨ يناير ٢٠٢٠ ١٨:٣٠',
      reply_to_message: { message_id: deliveryConflictCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-18 18:30$/mu);
    assert.doesNotMatch(edits.at(-1).text, /ورد أكثر من موعد للتسليم/u);
    await webhook({ message_id: 2153, text: '/pending توضيح الموعد تضارب' });
    assert.match(sends.at(-1).text, /^لا توجد مواعيد تسليم متضاربة\.$/mu);
    await webhook({ message_id: 2157, text: '/sync' });
    assert.match(sends.at(-1).text, /مواعيد بانتظار الاختيار: 1/u);
    assert.doesNotMatch(sends.at(-1).text, /مواعيد تسليم متضاربة/u);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeDeliveryConflict).map(message => message.reply_parameters?.message_id),
      [deliveryConflictCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd explained unsupported Excel download arguments once across restart without starting file delivery.');

    // With the worker stopped, emulate a process exit after initiating
    // each file send but before committing a delivery confirmation.
    const interruptedStore = findDisposableTracker(stateDir, [2150, 2154]);
    const interruptedSeed = new DatabaseSync(interruptedStore);
    try {
      assert.equal(interruptedSeed.prepare('SELECT count(*) AS total FROM messages WHERE id BETWEEN 9910001 AND 9910005').get().total, 0);
      const saveAttempt = interruptedSeed.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
      saveAttempt.run('telegram_export:7:2163', 'archive-unconfirmed');
      saveAttempt.run('telegram_export:7:2164', 'tracking-unconfirmed');
    } finally { interruptedSeed.close(); }
    runtime = boot();
    const beforeInterruptedDownloads = downloads.length;
    for (const message_id of [2163, 2164]) {
      await webhook({ message_id, text: '/export' }, { ok: true, exported: false, unconfirmed: true });
    }
    await webhook({ message_id: 2165, text: '/sync' });
    assert.match(sends.at(-1).text, /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
    assert.match(sends.at(-1).text, /هذا الطلب لن يُعاد تلقائيًا/u);
    assert.equal(downloads.length, beforeInterruptedDownloads);
    await webhook({ message_id: 2166, text: '/export' }, { ok: true, exported: true });
    assert.deepEqual(downloads.slice(beforeInterruptedDownloads), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd held interrupted Excel sends after restart and sent both files only for a fresh request.');

    runtime = boot();
    const beforeIncompleteReceipt = downloads.length;
    const incompleteExcel = { message_id: 2167, text: '/export' };
    trackingFailure = 'wrong-size';
    await webhook(incompleteExcel, null);
    assert.deepEqual(downloads.slice(beforeIncompleteReceipt), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
    await restart();
    await webhook(incompleteExcel, { ok: true, exported: false, unconfirmed: true });
    await webhook({ message_id: 2168, text: '/sync' });
    assert.match(sends.at(-1).text, /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
    assert.equal(downloads.length, beforeIncompleteReceipt + 2);
    await webhook({ message_id: 2169, text: '/export' }, { ok: true, exported: true });
    assert.deepEqual(downloads.slice(beforeIncompleteReceipt + 2), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd withheld a repeated download after an incomplete file receipt and allowed a fresh request.');

    runtime = boot();
    const names = ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx'];
    for (const [index, file] of names.entries()) {
      opaqueExcelReceipt = file;
      const id = 2170 + index * 3;
      const command = { message_id: id, text: '/export' };
      const beforeOpaque = downloads.length;
      await webhook(command, null);
      await restart();
      await webhook(command, { ok: true, exported: false, unconfirmed: true });
      await webhook({ message_id: id + 1, text: '/sync' });
      assert.match(sends.at(-1).text, index === 0 ? /تعذّر تأكيد وصول ملف الأرشيف/u
        : /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
      assert.doesNotMatch(sends.at(-1).text, /synthetic opaque success/u);
      assert.deepEqual(downloads.slice(beforeOpaque), names.slice(0, index + 1));
      await webhook({ message_id: id + 2, text: '/export' }, { ok: true, exported: true });
      assert.deepEqual(downloads.slice(beforeOpaque + index + 1), names);
    }
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd held empty and unreadable Excel success responses across restart without resending the old request.');

    runtime = boot();
    trackingFailure = 'rate-limit';
    await webhook({ message_id: 2176, text: '/export' }, null);
    const beforeDeferredDownload = downloads.length;
    const deferredExcelResponse = await postUpdate(coordinatorMessage({ message_id: 2177, text: '/export' }));
    assert.equal(deferredExcelResponse.status, 503);
    assert.deepEqual(await deferredExcelResponse.json(), { ok: false, exported: false, deferred: true });
    await restart();
    await webhook({ message_id: 2178, text: '/sync' });
    const latestDeferredExcel = sends.at(-1).text.split('\n').find(line => line.includes('آخر طلب Excel'));
    assert.match(latestDeferredExcel, /\(#2177\): تأجّل الطلب قبل إرسال الأرشيف[^\n]+بتوقيت القدس/u);
    assert.doesNotMatch(latestDeferredExcel, /تأكّد إرسال الملفّين/u);
    assert.match(sends.at(-1).text, /طلب Excel السابق \(#2176\): تأكّد إرسال الأرشيف فقط؛ لم يتأكّد إرسال ملف المتابعة/u);
    assert.equal(downloads.length, beforeDeferredDownload);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd separated a new deferred Excel request from the prior partial one without starting a download.');

    stateDir = mkdtempSync(join(dataDir, 'excel-copy-source-'));
    runtime = boot();
    await webhook({ ...datedRequest, message_id: 2180 });
    const sourceComplete = { message_id: 2184, text: '/export' };
    const sourceUnconfirmed = { message_id: 2185, text: '/export' };
    const sourcePartial = { message_id: 2186, text: '/export' };
    await webhook(sourceComplete, { ok: true, exported: true });
    trackingFailure = 'wrong-size';
    await webhook(sourceUnconfirmed, null);
    trackingFailure = 'rejected';
    await webhook(sourcePartial, null);
    await runtime.dispose();
    runtime = undefined;
    const sourceExcelStore = findDisposableTracker(stateDir, [2180]);
    const sourceExcelSeed = new DatabaseSync(sourceExcelStore);
    const damagedReceiptKey = 'telegram_export:7:2190';
    const damagedReceipt = 'archive:synthetic-unreadable-receipt';
    try {
      sourceExcelSeed.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(damagedReceiptKey, damagedReceipt);
    } finally { sourceExcelSeed.close(); }

    // Exercise a separate restored persistence tree, not the original store.
    // Both trees contain only fixtures, and the source Worker is stopped.
    const sourceExcelBytes = readFileSync(sourceExcelStore);
    const restoreExcelDir = join(dataDir, 'excel-restored-copy');
    cpSync(stateDir, restoreExcelDir, { recursive: true, force: false, errorOnExist: true });
    assert.notEqual(restoreExcelDir, stateDir);
    stateDir = restoreExcelDir;
    const restoredExcelStore = findDisposableTracker(stateDir, [2180]);
    assert.notEqual(restoredExcelStore, sourceExcelStore);
    assert.deepEqual(readFileSync(restoredExcelStore), sourceExcelBytes);
    runtime = boot();
    const beforeRestoredDownloads = downloads.length;
    await webhook(sourceComplete, { ok: true, exported: true });
    await webhook(sourceUnconfirmed, { ok: true, exported: false, unconfirmed: true });
    await webhook({ message_id: 2190, text: '/export' }, { ok: true, exported: false, unconfirmed: true });
    await webhook({ message_id: 2191, text: '/sync' });
    assert.match(sends.at(-1).text, /تعذّر قراءة تأكيد الإرسال. لن يُعاد إرسال الملفّين من هذا الطلب/u);
    assert.doesNotMatch(sends.at(-1).text, /synthetic-unreadable-receipt/u);
    assert.equal(downloads.length, beforeRestoredDownloads);
    await webhook(sourcePartial, { ok: true, exported: true });
    assert.deepEqual(downloads.slice(beforeRestoredDownloads), ['متابعة التكليفات.xlsx']);
    await webhook({ message_id: 2192, text: '/export' }, { ok: true, exported: true });
    assert.deepEqual(downloads.slice(beforeRestoredDownloads + 1), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
    await runtime.dispose();
    runtime = undefined;
    const copiedReceiptCheck = new DatabaseSync(restoredExcelStore, { readOnly: true });
    try {
      const receipt = copiedReceiptCheck.prepare('SELECT value FROM settings WHERE key=?');
      assert.equal(receipt.get(damagedReceiptKey).value, damagedReceipt);
      assert.equal(receipt.get('telegram_export:7:2185').value, 'tracking-unconfirmed');
      assert.equal(receipt.get('telegram_export:7:2186').value, '1');
    } finally { copiedReceiptCheck.close(); }
    assert.deepEqual(readFileSync(sourceExcelStore), sourceExcelBytes, 'restored downloads must not update the source SQLite');
    console.log('Local workerd used a restored Excel receipt copy without resending confirmed or uncertain files or modifying the source.');


    stateDir = mkdtempSync(join(dataDir, 'replacement-day-probe-'));
    runtime = boot();
    const replacement = { ...datedRequest, message_id: 2060, text: 'أرسل التقرير الأحد، بدل بكرا الساعة ١٧' };
    const beforeReplacement = reminderAttempts.length;
    await webhook(replacement);
    const replacementCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    assert.match(sends.at(-1).text, /ورد استبدال لليوم/u);
    await restart();
    await webhook({ message_id: 2062, text: '/pending توضيح الموعد' });
    assert.match(sends.at(-1).text, / · ورد استبدال لليوم · \/task 2060/u);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeReplacement);
    const foreignReplacement = { message_id: 2063, text: '١٩ يناير ٢٠٢٠ بعد الظهر الساعة ٤ ونص (GMT+3)',
      reply_to_message: { message_id: replacementCard } };
    const beforeForeignReplacement = [sends.length, edits.length];
    await webhook(foreignReplacement);
    assert.match(sends.at(-1).text, /ما انحفظ الموعد لأنه مكتوب بتوقيت مختلف/u);
    assert.deepEqual([sends.length, edits.length], [beforeForeignReplacement[0] + 1, beforeForeignReplacement[1]]);
    await restart();
    await webhook(foreignReplacement);
    await tick(200);
    assert.deepEqual([sends.length, edits.length], [beforeForeignReplacement[0] + 1, beforeForeignReplacement[1]]);
    assert.equal(reminderAttempts.length, beforeReplacement);
    await webhook({ message_id: 2061, text: '١٩ يناير ٢٠٢٠ بعد الظهر الساعة ٤ ونص بتوقيت القدس',
      reply_to_message: { message_id: replacementCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-19 16:30$/mu);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeReplacement).map(message => message.reply_parameters?.message_id), [replacementCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd warned once for a parenthesized GMT offset in a date reply across restart and reminded only after the Jerusalem reply.');

    stateDir = mkdtempSync(join(dataDir, 'yearless-correction-probe-'));
    runtime = boot();
    const yearless = { ...datedRequest, message_id: 2070, text: 'أرسل التقرير بكرا الساعة ١٧، عفوًا ٢٠٢٠-٠٢-٣١' };
    const beforeYearless = reminderAttempts.length;
    await webhook(yearless);
    const yearlessCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    assert.match(sends.at(-1).text, /التاريخ المكتوب غير صالح/u);
    await restart();
    await webhook({ message_id: 2072, text: '/pending توضيح الموعد' });
    assert.match(sends.at(-1).text, / · تاريخ التصحيح غير صالح · \/task 2070/u);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeYearless);
    await webhook({ message_id: 2071, text: '١ فبراير ٢٠٢٠ ١٦:٣٠', reply_to_message: { message_id: yearlessCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-02-01 16:30$/mu);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeYearless).map(message => message.reply_parameters?.message_id), [yearlessCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd did not reuse either deadline field after an impossible Gregorian correction.');

    stateDir = mkdtempSync(join(dataDir, 'bare-colloquial-clock-probe-'));
    runtime = boot();
    const bareClock = { ...datedRequest, message_id: 2080, text: 'أرسل التقرير بكرا الخامسة ونص بالمسا' };
    const beforeBareClock = reminderAttempts.length;
    await webhook(bareClock);
    const bareClockCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: 2020-01-16 17:30$/mu);
    await restart();
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeBareClock).map(msg => msg.reply_parameters?.message_id), [bareClockCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd preserved the written colloquial hour with a fraction across restart and issued one reminder.');

    // Written minutes share the same precision and persistence guarantees.
    for (const writtenFixture of [
      { name: 'written-subtraction', id: 2081, due: '2020-01-16T14:50:00.000Z', clock: '16:50',
        text: 'أرسل التقرير بكرا ١٧ إلا عشر دقائق' },
      { name: 'written-additive-minutes', id: 2089, due: '2020-01-16T15:05:00.000Z', clock: '17:05',
        text: 'أرسل التقرير بكرا الساعة خمسة وخمس دقائق مساء' },
      { name: 'written-compound-minutes', id: 2099, due: '2020-01-16T15:25:00.000Z', clock: '17:25',
        text: 'أرسل التقرير بكرا الساعة خمسة وخمس وعشرين دقيقة مساء' },
      { name: 'written-compound-subtraction', id: 2103, due: '2020-01-16T14:35:00.000Z', clock: '16:35',
        text: 'أرسل التقرير بكرا الساعة ١٧ إلا خمس وعشرين دقيقة' },
      { name: 'unmarked-compound-minutes', id: 2104, due: '2020-01-16T15:25:00.000Z', clock: '17:25',
        text: 'أرسل التقرير بكرا ١٧ وخمس وعشرين دقيقة' },
      { name: 'written-delivery-before-meeting', id: 2114, due: '2020-01-16T15:05:00.000Z', clock: '17:05',
        text: 'أرسل التقرير بكرا ١٧ وخمس دقائق، وبعدها اجتماع الساعة ١٨' },
      { name: 'written-delivery-after-meeting', id: 2119, due: '2020-01-16T15:05:00.000Z', clock: '17:05', manualIntake: true,
        text: 'اجتماع بكرا الساعة ١٨؛ أرسل التقرير بكرا ١٧ وخمس دقائق' },
      { name: 'written-meeting-report-title', id: 2120, due: '2020-01-16T15:05:00.000Z', clock: '17:05',
        text: 'أرسل تقرير الاجتماع بكرا ١٧ وخمس دقائق' },
    ]) {
      stateDir = mkdtempSync(join(dataDir, writtenFixture.name + '-probe-'));
      const subtractionDue = Date.parse(writtenFixture.due);
      const subtractionText = writtenFixture.text;
      const subtraction = { ...datedRequest, message_id: writtenFixture.id, text: subtractionText };
      const beforeSubtraction = reminderAttempts.length;
      runtime = boot({}, subtractionDue - 1);
      await webhook(subtraction);
      const subtractionCard = 100 + sends.length;
      let confirmedClockCard = sends.at(-1);
      if (writtenFixture.manualIntake) {
        assert.match(confirmedClockCard.text, /غير محدد/u);
        await press(subtractionCard, deadlineButton(confirmedClockCard, 'تعديل النوع'));
        await press(subtractionCard, deadlineButton(edits.at(-1), 'تكليف'));
        confirmedClockCard = edits.at(-1);
      }
      assert.match(confirmedClockCard.text, new RegExp('^الموعد: 2020-01-16 ' + writtenFixture.clock + '$', 'mu'));
      await tick(200);
      assert.equal(reminderAttempts.length, beforeSubtraction, 'must not remind even a millisecond early');
      await runtime.dispose();
      runtime = undefined;

      const subtractionStore = new DatabaseSync(findDisposableTracker(stateDir, [writtenFixture.id]), { readOnly: true });
      try {
        assert.equal(subtractionStore.prepare('SELECT original_text FROM messages WHERE id=?').get(writtenFixture.id).original_text,
          subtractionText);
        assert.equal(subtractionStore.prepare('SELECT due_at FROM tasks WHERE id=?').get(writtenFixture.id).due_at,
          new Date(subtractionDue).toISOString());
      } finally { subtractionStore.close(); }

      runtime = boot({}, subtractionDue);
      await tick(200);
      assert.deepEqual(reminderAttempts.slice(beforeSubtraction).map(msg => msg.reply_parameters?.message_id), [subtractionCard]);
      await tick(200);
      await runtime.dispose();
      runtime = boot({}, subtractionDue + 60_000);
      await tick(200);
      assert.equal(reminderAttempts.length, beforeSubtraction + 1);
      await runtime.dispose();
      runtime = undefined;
      console.log('Local workerd sent one ' + writtenFixture.name + ' reminder at ' + writtenFixture.clock + ' Jerusalem time after restart, never before it.');
    }

    stateDir = mkdtempSync(join(dataDir, 'meeting-without-delivery-date-probe-'));
    const borrowedMeetingDate = Date.parse('2020-01-16T15:00:00.000Z');
    const selectedDeliveryDate = Date.parse('2020-01-17T15:00:00.000Z');
    const beforeMeetingDateReminder = reminderAttempts.length;
    runtime = boot({}, borrowedMeetingDate - 1);
    await webhook({ ...datedRequest, message_id: 2117, text: 'أرسل التقرير الساعة ١٧، وبعدها اجتماع بكرا الساعة ١٨' });
    const missingDateCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeMeetingDateReminder);
    await runtime.dispose();
    runtime = undefined;
    const missingDateStore = new DatabaseSync(findDisposableTracker(stateDir, [2117]), { readOnly: true });
    try {
      const saved = missingDateStore.prepare('SELECT due_at,due_draft FROM tasks WHERE id=2117').get();
      assert.equal(saved.due_at, null);
      assert.equal(JSON.parse(saved.due_draft).day, null);
      assert.equal(JSON.parse(saved.due_draft).hour, 17);
    } finally { missingDateStore.close(); }
    runtime = boot({}, borrowedMeetingDate);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeMeetingDateReminder);
    await webhook({ message_id: 2118, text: '2020-01-17 17:00', reply_to_message: { message_id: missingDateCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-17 17:00$/mu);
    await runtime.dispose();
    runtime = boot({}, selectedDeliveryDate);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeMeetingDateReminder).map(msg => msg.reply_parameters?.message_id), [missingDateCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd kept the written delivery hour but waited for its own date, not the meeting date.');

    stateDir = mkdtempSync(join(dataDir, 'meeting-without-delivery-clock-probe-'));
    const missingDeliveryDue = Date.parse('2020-01-16T15:05:00.000Z');
    const beforeMissingDeliveryReminder = reminderAttempts.length;
    runtime = boot({}, missingDeliveryDue - 1);
    await webhook({ ...datedRequest, message_id: 2115, text: 'أرسل التقرير بكرا، وبعدها اجتماع الساعة ١٨' });
    const missingDeliveryCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeMissingDeliveryReminder);
    await runtime.dispose();
    runtime = boot({}, missingDeliveryDue - 1);
    await webhook({ message_id: 2116, text: '١٧:٠٥', reply_to_message: { message_id: missingDeliveryCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-16 17:05$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeMissingDeliveryReminder);
    await runtime.dispose();
    runtime = boot({}, missingDeliveryDue);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeMissingDeliveryReminder).map(msg => msg.reply_parameters?.message_id), [missingDeliveryCard]);
    await runtime.dispose();
    runtime = boot({}, Date.parse('2020-01-16T16:00:00.000Z'));
    await tick(200);
    assert.equal(reminderAttempts.length, beforeMissingDeliveryReminder + 1);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd requested the missing delivery hour and sent one reminder at 17:05, not at the meeting time.');

    stateDir = mkdtempSync(join(dataDir, 'written-minute-range-probe-'));
    const oldRangeDue = Date.parse('2020-01-16T15:05:00.000Z');
    const chosenRangeDue = Date.parse('2020-01-16T16:02:00.000Z');
    const beforeWrittenRangeReminder = reminderAttempts.length;
    const writtenRangeText = 'بين ١٧ وخمس دقائق و١٨ ودقيقتين';
    runtime = boot({}, oldRangeDue - 1);
    await webhook({ ...datedRequest, message_id: 2110, text: 'أرسل التقرير بكرا الساعة ١٧:٠٥' });
    const oldRangeCard = 100 + sends.length;
    const editRangeButton = deadlineButton(sends.at(-1), 'تعديل الموعد');
    await webhook({ ...datedRequest, message_id: 2111, text: 'أرسل التقرير بكرا ' + writtenRangeText });
    const newRangeCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    assert.match(sends.at(-1).text, /المذكور نطاق ساعات/u);
    await press(oldRangeCard, editRangeButton);
    const editRangeReply = { message_id: 2112, text: writtenRangeText, reply_to_message: { message_id: oldRangeCard } };
    const beforeRangeEdit = edits.length;
    const beforeRangeNotice = sends.length;
    await webhook(editRangeReply);
    await webhook(editRangeReply);
    assert.equal(edits.length, beforeRangeEdit);
    assert.equal(sends.length, beforeRangeNotice + 1);
    assert.match(sends.at(-1).text, /نطاق ساعات[^\n]+تاريخًا واحدًا وساعة محدّدة/u);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeWrittenRangeReminder);
    await runtime.dispose();
    runtime = undefined;
    const rangeStore = new DatabaseSync(findDisposableTracker(stateDir, [2110,2111]), { readOnly: true });
    try {
      const read = id => rangeStore.prepare('SELECT due_at,due_draft FROM tasks WHERE id=?').get(id);
      assert.equal(read(2110).due_at, new Date(oldRangeDue).toISOString());
      assert.equal(read(2111).due_at, null);
      assert.equal(JSON.parse(read(2111).due_draft).clockRangeReview, true);
    } finally { rangeStore.close(); }
    runtime = boot({}, oldRangeDue);
    await webhook(editRangeReply);
    assert.equal(sends.filter(msg => msg.reply_parameters?.message_id === editRangeReply.message_id).length, 1);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeWrittenRangeReminder).map(msg => msg.reply_parameters?.message_id), [oldRangeCard]);
    await webhook({ message_id: 2113, text: '١٨:٠٢', reply_to_message: { message_id: newRangeCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-16 18:02$/mu);
    await runtime.dispose();
    runtime = boot({}, chosenRangeDue);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeWrittenRangeReminder).map(msg => msg.reply_parameters?.message_id), [oldRangeCard, newRangeCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd retained the old reminder during a written-minute range edit and sent the new one only after an exact choice.');

    stateDir = mkdtempSync(join(dataDir, 'unmarked-minute-bound-probe-'));
    const exactBoundDue = Date.parse('2020-01-16T14:55:00.000Z');
    const beforeBoundReminder = reminderAttempts.length;
    runtime = boot({}, exactBoundDue - 1);
    await webhook({ ...datedRequest, message_id: 2108, text: 'أرسل التقرير بكرا قبل ١٧ وخمس دقائق' });
    const boundCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeBoundReminder);
    await runtime.dispose();
    runtime = boot({}, exactBoundDue - 1);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeBoundReminder);
    const exactBoundReply = { message_id: 2109, text: '١٦:٥٥', reply_to_message: { message_id: boundCard } };
    await webhook(exactBoundReply);
    assert.equal(edits.at(-1).message_id, boundCard);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-16 16:55$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeBoundReminder);
    await runtime.dispose();
    runtime = boot({}, exactBoundDue);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeBoundReminder).map(msg => msg.reply_parameters?.message_id), [boundCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd waited for an exact time before the unmarked bound, then sent one reminder at 16:55.');

    stateDir = mkdtempSync(join(dataDir, 'unqualified-twelve-hour-probe-'));
    const chosenPeriodDue = Date.parse('2020-01-16T15:05:00.000Z');
    const beforePeriodReminder = reminderAttempts.length;
    runtime = boot({}, chosenPeriodDue - 1);
    await webhook({ ...datedRequest, message_id: 2107, text: 'أرسل التقرير بكرا خمسة وخمس دقائق' });
    const periodCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    const eveningPeriod = deadlineButton(sends.at(-1), 'مساءً');
    await tick(200);
    assert.equal(reminderAttempts.length, beforePeriodReminder);
    await runtime.dispose();
    runtime = boot({}, chosenPeriodDue - 1);
    await tick(200);
    assert.equal(reminderAttempts.length, beforePeriodReminder);
    const beforePeriodEdit = edits.length;
    await press(periodCard, eveningPeriod);
    assert.equal(edits.length, beforePeriodEdit + 1);
    assert.equal(edits.at(-1).message_id, periodCard);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-16 17:05$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, beforePeriodReminder);
    await runtime.dispose();
    runtime = undefined;
    const periodStore = new DatabaseSync(findDisposableTracker(stateDir, [2107]), { readOnly: true });
    try {
      const saved = periodStore.prepare('SELECT due_at,due_draft FROM tasks WHERE id=2107').get();
      assert.equal(saved.due_at, new Date(chosenPeriodDue).toISOString());
      assert.equal(saved.due_draft, null);
    } finally { periodStore.close(); }
    runtime = boot({}, chosenPeriodDue);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforePeriodReminder).map(msg => msg.reply_parameters?.message_id), [periodCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd preserved unqualified written minutes, waited for the period choice and sent one reminder at 17:05.');

    stateDir = mkdtempSync(join(dataDir, 'marked-first-alternative-probe-'));
    const firstAlternativeDue = Date.parse('2020-01-16T15:25:00.000Z');
    const chosenAlternativeDue = Date.parse('2020-01-16T16:02:00.000Z');
    const beforeAlternativeReminder = reminderAttempts.length;
    runtime = boot({}, firstAlternativeDue - 1);
    await webhook({ ...datedRequest, message_id: 2105, text: 'أرسل التقرير بكرا الساعة ١٧ وخمس وعشرين دقيقة أو ١٨ ودقيقتين' });
    const alternativeCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeAlternativeReminder);
    await runtime.dispose();
    runtime = boot({}, firstAlternativeDue);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeAlternativeReminder);
    const chosenAlternative = { message_id: 2106, text: '١٨:٠٢', reply_to_message: { message_id: alternativeCard } };
    const beforeAlternativeEdit = edits.length;
    await webhook(chosenAlternative);
    await webhook(chosenAlternative);
    assert.equal(edits.length, beforeAlternativeEdit + 1);
    assert.equal(edits.at(-1).message_id, alternativeCard);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-16 18:02$/mu);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeAlternativeReminder);
    await runtime.dispose();
    runtime = undefined;
    const chosenAlternativeStore = new DatabaseSync(findDisposableTracker(stateDir, [2105]), { readOnly: true });
    try {
      const saved = chosenAlternativeStore.prepare('SELECT due_at,due_draft FROM tasks WHERE id=2105').get();
      assert.equal(saved.due_at, new Date(chosenAlternativeDue).toISOString());
      assert.equal(saved.due_draft, null);
    } finally { chosenAlternativeStore.close(); }

    runtime = boot({}, chosenAlternativeDue - 1);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeAlternativeReminder);
    await runtime.dispose();
    runtime = boot({}, chosenAlternativeDue);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeAlternativeReminder).map(msg => msg.reply_parameters?.message_id), [alternativeCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd waited for the explicit alternative choice and sent one reminder at 18:02, never at 17:25.');

    stateDir = mkdtempSync(join(dataDir, 'written-subtraction-replacement-probe-'));
    const hypotheticalOriginal = Date.parse('2020-01-16T14:50:00.000Z');
    const replacementDue = Date.parse('2020-01-16T16:00:00.000Z');
    const beforeClockReplacement = reminderAttempts.length;
    runtime = boot({}, hypotheticalOriginal - 1);
    await webhook({ ...datedRequest, message_id: 2082, text: 'أرسل التقرير بكرا الساعة ٥ إلا عشر دقائق' });
    const subtractionReplacementCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    const oldPeriod = deadlineButton(sends.at(-1), 'مساءً');
    await runtime.dispose();

    runtime = boot({}, hypotheticalOriginal);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeClockReplacement);
    const typedClockReplacement = { message_id: 2094, text: 'الساعة ٦ المسا',
      reply_to_message: { message_id: subtractionReplacementCard } };
    const beforeTypedReplacement = edits.length;
    await webhook(typedClockReplacement);
    await webhook(typedClockReplacement);
    assert.equal(edits.length, beforeTypedReplacement + 1);
    assert.equal(edits.at(-1).message_id, subtractionReplacementCard);
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-16 18:00$/mu);
    await press(subtractionReplacementCard, oldPeriod);
    assert.match(answers.at(-1).text, /افتح أحدث بطاقة/u);
    assert.equal(edits.length, beforeTypedReplacement + 1);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeClockReplacement);
    await runtime.dispose();
    runtime = undefined;

    const replacementStore = new DatabaseSync(findDisposableTracker(stateDir, [2082]), { readOnly: true });
    try {
      const saved = replacementStore.prepare('SELECT due_at,due_draft FROM tasks WHERE id=2082').get();
      assert.equal(saved.due_at, new Date(replacementDue).toISOString());
      assert.equal(saved.due_draft, null);
    } finally { replacementStore.close(); }

    runtime = boot({}, replacementDue);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeClockReplacement).map(msg => msg.reply_parameters?.message_id), [subtractionReplacementCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd ignored the old period button and sent one reminder at the replacement clock after restart.');

    stateDir = mkdtempSync(join(dataDir, 'prefix-colloquial-clock-probe-'));
    runtime = boot();
    const prefixClock = { ...datedRequest, message_id: 2083, text: 'أرسل التقرير بكرا بعد الظهر الساعة ٥ ونص' };
    const beforePrefixClock = reminderAttempts.length;
    await webhook(prefixClock);
    const prefixClockCard = 100 + sends.length;
    assert.match(sends.at(-1).text, /^الموعد: 2020-01-16 17:30$/mu);
    await restart();
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforePrefixClock).map(msg => msg.reply_parameters?.message_id), [prefixClockCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd preserved the afternoon qualifier before a written clock across restart and issued one reminder.');

    stateDir = mkdtempSync(join(dataDir, 'clock-change-queue-probe-'));
    runtime = boot();
    const repeatedClock = { ...datedRequest, message_id: 2084, text: 'أرسل التقرير ٢٦ أكتوبر ٢٠٢٥ الساعة ١:٣٠ صباحًا' };
    const beforeClockChange = reminderAttempts.length;
    await webhook(repeatedClock);
    const repeatedCard = 100 + sends.length;
    const secondClock = deadlineButton(sends.at(-1), '2025-10-26 01:30 (الثانية)');
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    await restart();
    await webhook({ message_id: 2085, text: '/pending توضيح الموعد' });
    assert.match(sends.at(-1).text, /موعد بانتظار التحديد · ساعة مكرّرة؛ اختر المرة المقصودة · \/task 2084/u);
    assert.doesNotMatch(sends.at(-1).text, /2025-10-26|الأولى|الثانية/u);
    await tick(200);
    assert.equal(reminderAttempts.length, beforeClockChange);
    await press(repeatedCard, secondClock);
    assert.match(edits.at(-1).text, /^الموعد: 2025-10-26 01:30 \(الثانية\)$/mu);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeClockChange).map(msg => msg.reply_parameters?.message_id), [repeatedCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd showed the repeated-clock reason after restart and reminded only for the chosen occurrence.');

    stateDir = mkdtempSync(join(dataDir, 'clock-change-reply-probe-'));
    runtime = boot();
    const skippedClock = { ...datedRequest, message_id: 2086, text: 'أرسل التقرير ٢٨ مارس ٢٠٢٥ الساعة ٢:٣٠ صباحًا' };
    const beforeSkippedClock = reminderAttempts.length;
    await webhook(skippedClock);
    const skippedCard = 100 + sends.length;
    const oldGapButton = deadlineButton(sends.at(-1), '2025-03-28 03:30');
    assert.match(sends.at(-1).text, /ردّ بوقت دقيق بتوقيت القدس لليوم نفسه/u);
    assert.match(sends.at(-1).text, /^الموعد: غير محدد$/mu);
    await restart();
    const beforeSkippedReply = edits.length;
    await webhook({ message_id: 2087, text: '٢٩ مارس ٢٠٢٥ الصبح الساعة ٤ بتوقيت القاهرة', reply_to_message: { message_id: skippedCard } });
    assert.match(sends.at(-1).text, /ما انحفظ الموعد لأنه مكتوب بتوقيت مختلف/u);
    await tick(200);
    assert.equal(edits.length, beforeSkippedReply);
    assert.equal(reminderAttempts.length, beforeSkippedClock);
    await webhook({ message_id: 2088, text: '٢٩ مارس ٢٠٢٥ الصبح الساعة ٤ بتوقيت القدس', reply_to_message: { message_id: skippedCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2025-03-29 04:00$/mu);
    const afterDateReply = edits.length;
    await press(skippedCard, oldGapButton);
    assert.match(answers.at(-1).text, /افتح أحدث بطاقة/u);
    assert.equal(edits.length, afterDateReply);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeSkippedClock).map(msg => msg.reply_parameters?.message_id), [skippedCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd accepted a new day and hour on the skipped-clock card, rejected the stale button, and reminded once.');

    stateDir = mkdtempSync(join(dataDir, 'midnight-clock-reply-probe-'));
    runtime = boot();
    const nightClock = { ...datedRequest, message_id: 2090, text: 'أرسل التقرير بكرا الساعة ١٢ بالليل' };
    const beforeNightClock = reminderAttempts.length;
    await webhook(nightClock);
    const nightCard = 100 + sends.length;
    const nightEnd = deadlineButton(sends.at(-1), 'نهاية اليوم · 2020-01-17 00:00');
    assert.match(sends.at(-1).text, /ردّ بوقت دقيق بتوقيت القدس لليوم المحدّد/u);
    await restart();
    const beforeNightReply = edits.length;
    await webhook({ message_id: 2091, text: 'الساعة ١٢', reply_to_message: { message_id: nightCard } });
    await webhook({ message_id: 2092, text: '٤ الفجر بتوقيت القاهرة', reply_to_message: { message_id: nightCard } });
    assert.match(sends.at(-1).text, /ما انحفظ الموعد لأنه مكتوب بتوقيت مختلف/u);
    await tick(200);
    assert.equal(edits.length, beforeNightReply);
    assert.equal(reminderAttempts.length, beforeNightClock);
    await webhook({ message_id: 2093, text: '٤ الفجر بتوقيت القدس', reply_to_message: { message_id: nightCard } });
    assert.match(edits.at(-1).text, /^الموعد: 2020-01-16 04:00$/mu);
    const afterNightReply = edits.length;
    await press(nightCard, nightEnd);
    assert.match(answers.at(-1).text, /افتح أحدث بطاقة/u);
    assert.equal(edits.length, afterNightReply);
    await tick(200);
    await tick(200);
    assert.deepEqual(reminderAttempts.slice(beforeNightClock).map(msg => msg.reply_parameters?.message_id), [nightCard]);
    await runtime.dispose();
    runtime = undefined;
    console.log('Local workerd accepted a dawn-hour reply on a midnight card after restart and rejected the stale night-end button.');

    stateDir = mkdtempSync(join(dataDir, 'schedule-result-probe-'));
    runtime = boot();
    assert.match(await status(1601), /لم يُسجّل فحص مجدول بعد/u);
    await runtime.dispose();
    runtime = undefined;
    const scheduleFile = findDisposableTracker(stateDir, []);
    const oldTrigger = Date.now() - 10 * 60_000;
    const abandonedAttempt = oldTrigger + 90_000;
    const futureFinish = Date.now() + 60 * 60_000;
    const staleResult = `${oldTrigger}:ok:${abandonedAttempt}:${futureFinish}`;
    const scheduleSeed = new DatabaseSync(scheduleFile);
    const readSetting = (db, key) => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    try {
      scheduleSeed.prepare('INSERT INTO settings(key,value) VALUES (?,?),(?,?),(?,?)').run(
        'scheduled_check_started', String(oldTrigger),
        'scheduled_check_execution_started', `${oldTrigger}:${abandonedAttempt}`,
        'scheduled_check_result', staleResult);
    } finally { scheduleSeed.close(); }

    runtime = boot();
    const expectedWarning = /تعذّر التحقّق من نتيجة الفحص المحفوظة/u;
    const beforeScheduleReport = sends.length;
    const staleReport = await status(1602);
    assert.match(staleReport, expectedWarning);
    assert.ok(staleReport.includes(`آخر فحص مجدول بدأ: ${formatDeadline(abandonedAttempt)}`));
    assert.doesNotMatch(staleReport, /لم تُسجّل نتيجة لهذا الفحص|انتهى الفحص|وقت انتهاء الفحص|الخدمات التي تعثّرت/u);
    assert.ok(!staleReport.includes(staleResult));
    assert.ok(!staleReport.includes(formatDeadline(futureFinish)));
    assert.equal(sends.length, beforeScheduleReport + 1, 'a diagnosis only sends the requested report');
    await runtime.dispose();
    runtime = undefined;
    const beforeTick = new DatabaseSync(scheduleFile, { readOnly: true });
    try {
      assert.equal(readSetting(beforeTick, 'scheduled_check_result'), staleResult, 'the report must not repair saved state');
    } finally { beforeTick.close(); }

    // A plausible completion time does not make a success with failure flags valid.
    const contradictory = `${oldTrigger}:ok:${abandonedAttempt}:${abandonedAttempt + 1000}:2`;
    const contradictionSeed = new DatabaseSync(scheduleFile);
    try {
      contradictionSeed.prepare('UPDATE settings SET value=? WHERE key=?')
        .run(contradictory, 'scheduled_check_result');
    } finally { contradictionSeed.close(); }
    runtime = boot();
    const beforeContradictoryReport = sends.length;
    const contradictoryReport = await status(1603);
    assert.match(contradictoryReport, expectedWarning);
    assert.doesNotMatch(contradictoryReport, /لم تُسجّل نتيجة لهذا الفحص|انتهى الفحص|وقت انتهاء الفحص|الخدمات التي تعثّرت/u);
    assert.ok(!contradictoryReport.includes(contradictory));
    assert.equal(sends.length, beforeContradictoryReport + 1);
    await runtime.dispose();
    runtime = undefined;
    const inspected = new DatabaseSync(scheduleFile, { readOnly: true });
    try {
      assert.equal(readSetting(inspected, 'scheduled_check_result'), contradictory);
    } finally { inspected.close(); }

    runtime = boot();
    await tick(200);
    await restart();
    const repairedReport = await status(1604);
    assert.match(repairedReport, /انتهى الفحص دون أخطاء مسجّلة/u);
    assert.match(repairedReport, /وقت انتهاء الفحص:/u);
    assert.doesNotMatch(repairedReport, expectedWarning);
    await runtime.dispose();
    runtime = undefined;
    const afterTick = new DatabaseSync(scheduleFile, { readOnly: true });
    try {
      const freshTrigger = Number(readSetting(afterTick, 'scheduled_check_started'));
      assert.ok(freshTrigger > abandonedAttempt);
      const [boundTrigger, began] = readSetting(afterTick, 'scheduled_check_execution_started').split(':').map(Number);
      const [resultTrigger, outcome, resultStart, ended] = readSetting(afterTick, 'scheduled_check_result').split(':');
      assert.equal(boundTrigger, freshTrigger);
      assert.equal(Number(resultTrigger), freshTrigger);
      assert.equal(Number(resultStart), began);
      assert.equal(outcome, 'ok');
      assert.ok(Number(ended) >= began && Number(ended) <= Date.now());
    } finally { afterTick.close(); }
    console.log('Local workerd rejected a future completion from the matching attempt after restart and verified the next scheduled result.');
    console.log('Local workerd left a contradictory success receipt untouched across restart and replaced it only on the next verified check.');
    beginPhase('Telegram redirect isolation');
    await runtime?.dispose();
    runtime = undefined;
    stateDir = mkdtempSync(join(dataDir, 'telegram-redirect-probe-'));
    runtime = boot();
    const beforeRedirectSends = sends.length;
    redirectText = true;
    await webhook({ message_id: 29701, text: '/sync' }, null);
    assert.equal(sends.length, beforeRedirectSends + 1);
    assert.equal(telegramRedirectsFollowed, 0);
    await restart();
    await webhook({ message_id: 29702, text: '/sync' });
    assert.equal(sends.length, beforeRedirectSends + 2);
    const redirectFilesStart = downloads.length;
    redirectDocument = true;
    await webhook({ message_id: 29703, text: '/export' }, null);
    assert.equal(telegramRedirectsFollowed, 0);
    assert.deepEqual(downloads.slice(redirectFilesStart), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
    await restart();
    await webhook({ message_id: 29703, text: '/export' }, { ok: true, exported: false, unconfirmed: true });
    assert.equal(downloads.length, redirectFilesStart + 2);
    await webhook({ message_id: 29704, text: '/sync' });
    assert.match(sends.at(-1).text, /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
    assert.doesNotMatch(sends.at(-1).text, /telegram-redirect|HTTP 403/u);
    await webhook({ message_id: 29705, text: '/export' }, { ok: true, exported: true });
    assert.equal(telegramRedirectsFollowed, 0);
    assert.deepEqual(downloads.slice(redirectFilesStart), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
    console.log('Local workerd did not follow Telegram message or workbook redirects, and did not replay an unconfirmed old export.');
    const setupWebhook = () => runtime.dispatchFetch('https://worker.invalid/setup-webhook', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token },
    });
    for (const outcome of ['redirect', 'partial', 'malformed', 'false']) {
      setupWebhookOutcome = outcome;
      const result = await setupWebhook();
      assert.equal(result.status, 502);
      const data = await result.json();
      assert.equal(data.ok, false);
      assert.equal(data.error, 'Telegram webhook setup could not be confirmed');
      assert.doesNotMatch(JSON.stringify(data), new RegExp(token));
      assert.equal(telegramRedirectsFollowed, 0);
    }
    setupWebhookOutcome = 'success';
    const setupConfirmed = await setupWebhook();
    assert.equal(setupConfirmed.status, 200);
    assert.deepEqual(await setupConfirmed.json(), { ok: true, result: true });
    assert.equal(setupWebhookRequests, 5);
    assert.equal(telegramRedirectsFollowed, 0);
    console.log('Local workerd prevented webhook secret redirects, rejected incomplete setup responses, and returned only a verified setup confirmation.');
    const beforeNonfinalText = sends.length;
    nonfinalText = true;
    await webhook({ message_id: 29706, text: '/sync' }, null);
    assert.equal(sends.length, beforeNonfinalText + 1);
    await restart();
    await webhook({ message_id: 29707, text: '/sync' });
    assert.equal(sends.length, beforeNonfinalText + 2);
    const beforeNonfinalFiles = downloads.length;
    nonfinalDocument = true;
    await webhook({ message_id: 29708, text: '/export' }, null);
    assert.deepEqual(downloads.slice(beforeNonfinalFiles), ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
    await restart();
    await webhook({ message_id: 29708, text: '/export' }, { ok: true, exported: false, unconfirmed: true });
    assert.equal(downloads.length, beforeNonfinalFiles + 2);
    await webhook({ message_id: 29709, text: '/sync' });
    assert.match(sends.at(-1).text, /تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة/u);
    await webhook({ message_id: 29710, text: '/export' }, { ok: true, exported: true });
    assert.equal(downloads.length, beforeNonfinalFiles + 4);
    console.log('Local workerd rejected plausible HTTP 202 text and 206 document receipts and preserved the unconfirmed export across restart.');
    beginPhase('cleanup');
  } catch (error) {
    if (runningDeliveryCase) console.error('Worker smoke delivery case failed: ' + runningDeliveryCase);
    finishPhase('failed');
    throw error;
  } finally {
    try { await runtime?.dispose(); } finally { rmSync(dataDir, { recursive: true, force: true }); }
  }
  finishPhase();
  console.log('Worker smoke completed in ' + ((performance.now() - started) / 1000).toFixed(1) +
    's · worker starts: ' + workerStarts);
}

async function main(args) {
  if (args[0] === '--list-delivery-fixtures') {
    assert.ok(args.length <= 2, 'Expected at most one delivery shard.');
    console.log(selectDeliveryScenarios(args[1]).map(scenario => scenario.name).join('\n'));
    return;
  }
  const [bundle, tooling, deliveryShard = 'all', ...extra] = args;
  assert.equal(extra.length, 0, 'Expected bundle, tooling directory, and optionally a delivery shard.');
  await check(bundle, tooling, deliveryShard, selectDeliveryScenarios(deliveryShard));
}

main(process.argv.slice(2)).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
