'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const ExcelJS = require('exceljs');
const { openDb, loadTrainers, markDirty } = require('../src/db');
const { prepareReply, confirmReply } = require('../src/replies');
const { stageCorrection, commitCorrection } = require('../src/corrections');
const { exportPending, exportStatus, trackingWorkbook } = require('../src/exports');
const { archiveSnapshot } = require('../src/archive-export');
const { MissingUploadConfirmationError, ProviderRequestError, MicrosoftTokenRefreshError } = require('../src/provider-errors');
const { run } = require('../src/runtime');

const archive = 'أرشيف الرسائل.xlsx';
const tracking = 'متابعة التكليفات.xlsx';

async function rows(file) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(file);
  return workbook.worksheets[0].getSheetValues().filter(Boolean).map(row => row.slice(1));
}

test('tracking workbook consumes the SQLite cursor before yielding to the caller', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','نسخة قبل التعديل','2026-12-14T08:00:00Z'),(2,'a','تكليف بلا موعد',NULL);`);
  let read = 0;
  const dbFor = stream => ({ prepare(sql) {
    const statement = db.prepare(sql);
    if (!stream) return { all: () => statement.all() };
    return { all: () => assert.fail('tracking must not buffer raw SQLite rows'),
      *iterate() { for (const task of statement.iterate()) { read++; yield task; } } };
  } });
  const fallback = await rows(await trackingWorkbook(dbFor(false)));
  const pending = trackingWorkbook(dbFor(true));
  assert.equal(read, 2, 'consume all rows synchronously before another edit');
  db.exec("UPDATE tasks SET title='نسخة بعد التعديل' WHERE id=1");
  assert.deepEqual(await rows(await pending), fallback);
  const fresh = await rows(await trackingWorkbook(dbFor(true)));
  assert.equal(fresh[1][1], 'نسخة بعد التعديل');
});

test('tracking shows the original time of the same confirmed reply, with a forwarding-time fallback', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title) VALUES
    (1,'a','تقرير الحضور'),(2,'a','تقرير الغياب'),(3,'a','مراجعة');
    INSERT INTO messages(id,message_key,received_at,original_at,original_text,type,trainer_id) VALUES
    (4,'1:4','2026-07-10T13:00:00.000Z','2026-07-10T10:15:00.000Z','أحدث رد مؤكّد','reply','a'),
    (5,'1:5','2026-07-10T14:00:00.000Z','2026-07-09T11:00:00.000Z','رد أقدم وصل لاحقًا','reply','a'),
    (6,'1:6','2026-07-10T15:00:00.000Z','2026-07-10T14:00:00.000Z','رد لم يتأكد','reply','a'),
    (7,'1:7','2026-01-10T10:45:00.000Z',NULL,'رد بلا وقت أصلي','reply','a');`);
  confirmReply(db, 4, 1);
  confirmReply(db, 5, 1);
  confirmReply(db, 7, 2);
  db.prepare('UPDATE messages SET candidate_id=1 WHERE id=6').run();
  const sheet = await rows(await trackingWorkbook(db));
  const textCol = sheet[0].indexOf('آخر رد مؤكّد');
  const timeCol = sheet[0].indexOf('وقت آخر رد مؤكّد (القدس)');
  assert.equal(timeCol, textCol + 1);
  assert.equal(sheet[1][textCol], 'أحدث رد مؤكّد');
  assert.equal(sheet[1][timeCol], '2026-07-10 13:15:00');
  assert.equal(sheet[2][timeCol], '2026-01-10 12:45:00');
  assert.equal(sheet[3][timeCol] ?? null, null);
  assert.ok(sheet.every(row => !row.includes('رد لم يتأكد')));
});

test('tracking omits mismatched last replies and uses valid forwarding dates instead of impossible originals', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'سارة' }]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,last_reply_id) VALUES
    (1,'a','له ردّ مطابق',10),(2,'a','مرجع لتكليف آخر',10),(3,'a','مرجع لمدرب آخر',11),
    (4,'a','مرجع غير مؤكد',12),(5,'a','ردّ بلا وقت صالح',13),
    (6,'a','ردّ بتوقيت تحويل دقيق',14),(7,'a','ردّ دون ساعة موثوقة',15);
    INSERT INTO messages(id,message_key,trainer_id,original_text,type,review,task_id,original_at,received_at) VALUES
    (10,'test:10','a','رد مطابق','reply','confirmed',1,'2026-02-30T10:00:00Z','2026-02-27T08:00:00Z'),
    (11,'test:11','b','رد مدرب آخر','reply','confirmed',3,'2026-02-27T07:00:00Z','2026-02-27T08:00:00Z'),
    (12,'test:12','a','رد غير مؤكد','reply','pending',4,'2026-02-27T07:00:00Z','2026-02-27T08:00:00Z'),
    (13,'test:13','a','رد دون وقت','reply','confirmed',5,'2026-02-30T11:00:00Z','2026-02-30T12:00:00Z'),
    (14,'test:14','a','رد مع وقت تحويل','reply','confirmed',6,'2026-02-27','2026-02-27T22:30:00Z'),
    (15,'test:15','a','رد مع وقت ناقص','reply','confirmed',7,'2026-02-27T11:00:00','2026-02-27');`);
  const sheet = await rows(await trackingWorkbook(db));
  const reply = sheet[0].indexOf('آخر رد مؤكّد');
  const time = sheet[0].indexOf('وقت آخر رد مؤكّد (القدس)');
  assert.equal(sheet[1][reply], 'رد مطابق');
  assert.equal(sheet[1][time], '2026-02-27 10:00:00');
  for (const row of sheet.slice(2, 5)) {
    assert.equal(row[reply] ?? null, null);
    assert.equal(row[time] ?? null, null);
  }
  assert.equal(sheet[5][reply], 'رد دون وقت');
  assert.equal(sheet[5][time] ?? null, null);
  assert.equal(sheet[6][reply], 'رد مع وقت تحويل');
  assert.equal(sheet[6][time], '2026-02-28 00:30:00');
  assert.equal(sheet[7][reply], 'رد مع وقت ناقص');
  assert.equal(sheet[7][time] ?? null, null);
  assert.equal(db.prepare('SELECT original_at FROM messages WHERE id=14').get().original_at, '2026-02-27');
});

test('tracking leaves an impossible deadline blank instead of rolling it into the next month', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','تاريخ يحتاج تصحيحًا','2026-02-30T10:00:00Z'),
    (2,'a','تاريخ كبيس','2024-02-29T10:00:00+02:00'),
    (3,'a','تاريخ بلا ساعة','2026-01-04'),
    (4,'a','ساعة بلا توقيت','2026-01-04T14:00:00'),
    (5,'a','منتصف ليل غير معيّن','2026-01-04T24:00:00Z');`);
  const sheet = await rows(await trackingWorkbook(db));
  const due = sheet[0].indexOf('الموعد (القدس)');
  assert.equal(sheet[1][due] ?? null, null);
  assert.equal(sheet[2][due], '2024-02-29 10:00:00');
  for (const row of sheet.slice(3)) assert.equal(row[due] ?? null, null);
});

test('deadline edits update Excel only when the confirmed instant changes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-export-deadline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const date = Date.parse('2026-12-14T10:00:00Z') / 1000;
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  let card, query = 0;
  const files = [], remote = new Map();
  const api = { async card(id, data) {
    if (data.text.startsWith('رسالة #1 ·')) {
      card = data;
      return id ?? 101;
    }
    assert.ok(data.text.startsWith('رسالة #90 ·'), 'unexpected synthetic card');
    return id ?? 102;
  }, async answer() {}, async send() {},
    async upload(name, bytes) { files.push(name); remote.set(name, bytes); } };
  const update = event => run({ filename, clock: () => date * 1000, trainers: [{ id: 'a', name: 'مدرّب تجريبي', telegram_id: 22 }],
    config: { chatId: 7, coordinatorId: 7 }, update: event, api });
  const message = (message_id, text, extra = {}) => ({ message: { message_id, text, chat, from, date, ...extra } });
  const press = label => {
    const button = card.reply_markup.inline_keyboard.flat().find(entry => entry.text === label);
    assert.ok(button, label);
    return update({ callback_query: { id: `fixture-${++query}`, from, data: button.callback_data, message: { message_id: 101, chat } } });
  };
  const deadline = sheet => sheet[1][sheet[0].indexOf('الموعد (القدس)')];
  const restoreOffset = (due, receipt) => {
    const restored = openDb(filename);
    try { restored.prepare('UPDATE tasks SET due_at=?,last_reminder_for=? WHERE id=1').run(due, receipt); }
    finally { restored.close(); }
  };
  const original = 'أرسل تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦';
  await update(message(1, original, { forward_origin: { type: 'user', date, sender_user: { id: 22 } } }));
  assert.deepEqual(files, [archive, tracking]);
  const firstWorkbook = remote.get(tracking);
  assert.equal(deadline(await rows(firstWorkbook)), '2026-12-15 16:00:00');

  restoreOffset('2026-12-15T16:00:00+02:00', '2026-12-15T14:00:00.000Z');
  await press('تعديل الموعد');
  await press('2026-12-15');
  await press('مساءً');
  await press('16:00');
  assert.deepEqual(files, [archive, tracking], 'saving the same instant by button did not queue an upload');
  assert.equal(remote.get(tracking), firstWorkbook);

  await press('تعديل الموعد');
  const db = openDb(filename);
  try {
    db.prepare('UPDATE tasks SET due_draft=? WHERE id=1').run('{synthetic-private-draft');
    const draftExport = await rows(await trackingWorkbook(db));
    assert.equal(deadline(draftExport), '2026-12-15 16:00:00');
    assert.doesNotMatch(JSON.stringify(draftExport), /synthetic-private-draft/u);
  } finally { db.close(); }
  await update(message(2, '/task ١'));
  await press('إعادة اختيار الموعد');
  await press('2026-12-16');
  assert.deepEqual(files, [archive, tracking], 'a recovered draft did not queue another upload');
  assert.equal(remote.get(tracking), firstWorkbook);

  // A separate archived forward can trigger an export mid-edit. The saved
  // date and status must remain identical in the newly rendered workbook.
  const unrelated = 'ملاحظة للاجتماع التجريبي';
  await update(message(90, unrelated, { forward_origin: { type: 'user', date, sender_user: { id: 22 } } }));
  assert.deepEqual(files, [archive, tracking, archive, tracking], 'an unrelated forward refreshed the workbooks');
  const midEdit = remote.get(tracking);
  assert.notEqual(midEdit, firstWorkbook);
  assert.deepEqual(await rows(midEdit), await rows(firstWorkbook));
  const midState = openDb(filename);
  try {
    const task = midState.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get();
    assert.equal(Date.parse(task.due_at), Date.parse('2026-12-15T14:00:00Z'));
    assert.equal(JSON.parse(task.due_draft).day, '2026-12-16');
    assert.equal(task.last_reminder_for, '2026-12-15T14:00:00.000Z');
  } finally { midState.close(); }

  const picked = message(3, '١٧:٣٠', { reply_to_message: { message_id: 101 } });
  await update(picked);
  await update(picked);
  assert.deepEqual(files, [archive, tracking, archive, tracking, archive, tracking], 'one export followed the saved change');
  assert.equal(deadline(await rows(remote.get(tracking))), '2026-12-16 17:30:00');
  const archived = await rows(remote.get(archive));
  assert.equal(archived.length, 3, 'deadline choices are not forwarded archive records');
  assert.deepEqual(archived.slice(1).map(row => row[1]).sort(), [original, unrelated].sort());

  restoreOffset('2026-12-16T17:30:00+02:00', '2026-12-16T15:30:00.000Z');
  await press('تعديل الموعد');
  await update(message(4, '٢٠٢٦-١٢-١٦ ١٧:٣٠', { reply_to_message: { message_id: 101 } }));
  assert.deepEqual(files, [archive, tracking, archive, tracking, archive, tracking], 'typing the same instant did not queue an upload');
  const saved = openDb(filename);
  try {
    assert.deepEqual({ ...saved.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get() }, {
      due_at: '2026-12-16T15:30:00.000Z', due_draft: null, last_reminder_for: '2026-12-16T15:30:00.000Z',
    });
  } finally { saved.close(); }
});

for (const authBeforeWrite of [true, false]) test(`a failed archive replacement preserves its previous receipt only before a write (auth: ${authBeforeWrite})`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-confirmed-archive-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  let db = openDb(filename);
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'مدرّب تجريبي' }]);
  const original = 'ملاحظة اصطناعية';
  db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review)
    VALUES(1,'fixture:1',?,'2026-12-13T10:00:00Z','a','note','recorded')`).run(original);
  markDirty(db);
  const files = [], archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const state = () => Object.fromEntries(db.prepare(`SELECT key,value FROM settings WHERE key IN
    ('export_pending','export_archive_uploaded','export_archive_snapshot')`).all().map(({ key, value }) => [key, value]));
  const upload = async name => {
    files.push(name);
    if (name === tracking) throw new Error('synthetic tracking write failed');
  };
  await assert.rejects(exportPending(db, upload), /synthetic tracking write failed/u);
  assert.deepEqual(files, [archive, tracking]);
  const prior = state();
  assert.equal(prior.export_archive_uploaded, prior.export_pending);
  assert.ok(prior.export_archive_snapshot);
  db.prepare('UPDATE messages SET original_text=? WHERE id=1').run('ملاحظة اصطناعية معدّلة');
  markDirty(db);
  const newer = state().export_pending;
  const failure = authBeforeWrite ? new MicrosoftTokenRefreshError(401, null) : new MissingUploadConfirmationError();
  await assert.rejects(exportPending(db, async name => {
    assert.equal(name, archive);
    const during = state();
    assert.equal(during.export_archive_snapshot, undefined, 'invalidated before any possible write');
    throw failure;
  }), error => error === failure);
  db.close();
  db = openDb(filename);
  assert.equal(state().export_pending, newer);
  if (authBeforeWrite) {
    assert.deepEqual(state(), { ...prior, export_pending: newer });
    assert.equal(exportStatus(db).archiveNeedsRefresh, true, 'changed local data still needs a replacement');
    assert.equal(exportStatus(db).issue.stage, 'auth');
  } else {
    assert.equal(state().export_archive_uploaded, undefined);
    assert.equal(state().export_archive_snapshot, undefined);
  }
  db.prepare('UPDATE messages SET original_text=? WHERE id=1').run(original);
  markDirty(db);
  const retry = [];
  await exportPending(db, async name => retry.push(name));
  assert.deepEqual(retry, authBeforeWrite ? [tracking] : [archive, tracking]);
  assert.deepEqual(state(), {});
});

test('retry replaces both OneDrive workbooks with the latest confirmed links', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  const message = db.prepare(`INSERT INTO messages
    (id,message_key,received_at,original_text,type,trainer_id) VALUES(?,?,'2026-12-10T12:00:00Z',?,?,'a')`);
  message.run(1, '1:1', 'أرسل تقرير الحضور', 'request');
  message.run(2, '1:2', 'أرسل تقرير الغياب', 'request');
  message.run(3, '1:3', 'تم إرسال التقرير', 'reply');
  message.run(4, '1:4', 'أي فترة؟', 'reply');
  message.run(5, '1:5', 'ردّ خارج المراجعة', 'reply');
  db.exec(`INSERT INTO tasks(id,trainer_id,title) VALUES
    (1,'a','تقرير الحضور'),(2,'a','تقرير الغياب');
    UPDATE messages SET review='excluded' WHERE id=5;`);
  confirmReply(db, 3, 1);
  const remote = new Map();
  const files = [];
  const upload = async (name, data) => { files.push(name); remote.set(name, data); };
  markDirty(db);
  await exportPending(db, upload);
  const initial = await rows(remote.get(tracking));
  assert.ok(initial.some(row => row.includes('تقرير الحضور') && row.includes('تم إرسال التقرير')));
  assert.ok(initial.every(row => !row.includes('أي فترة؟')));

  markDirty(db);
  await assert.rejects(exportPending(db, async (name, data) => {
    if (name === tracking) throw new Error('offline');
    await upload(name, data);
  }), /offline/);
  stageCorrection(db, 3, {task_id: 2});
  commitCorrection(db, 3);
  markDirty(db);
  assert.equal(exportStatus(db).archiveUploaded, false, 'the archive must still be uploaded if the confirmed link changed');
  await exportPending(db, upload);
  await exportPending(db, upload);
  assert.deepEqual(files, [archive, tracking, archive, archive, tracking]);
  const published = await rows(remote.get(tracking));
  assert.equal(published.length, 3);
  assert.ok(published.some(row => row.includes('تقرير الحضور') && row.includes('بانتظار الرد') && !row.includes('تم إرسال التقرير')));
  assert.ok(published.some(row => row.includes('تقرير الغياب') && row.includes('أحمد') && row.includes('أبلغ بالإنجاز') && row.includes('تم إرسال التقرير')));
  const archived = await rows(remote.get(archive));
  assert.equal(archived.filter(row => row.includes('تم إرسال التقرير')).length, 1);
  assert.ok(archived.some(row => row.includes('أي فترة؟')));
  assert.ok(archived.some(row => row.includes('ردّ خارج المراجعة') && row.includes('خارج المراجعة · دون ربط')));
  assert.ok(published.every(row => !row.includes('ردّ خارج المراجعة')));
});

test('a repaired task reference refreshes the confirmed archive before retrying tracking', async t => {
  const db = openDb();
  t.after(() => db.close());
  const now = Date.parse('2026-12-17T20:00:00Z');
  const due = '2026-12-18T14:00:00.000Z';
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'سارة' }]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (42,'a','تقرير الحضور','${due}'), (9,'b','تقرير الغياب',NULL);
    INSERT INTO messages (id,message_key,trainer_id,original_text,type,review,task_id,received_at,original_at,card_id) VALUES
    (42,'7:7001','a','أرسل تقرير الحضور','request','recorded',9,'2026-12-17T09:00:00Z','2026-12-17T08:00:00Z',142),
    (9,'7:7002','b','أرسل تقرير الغياب','request','recorded',9,'2026-12-17T10:00:00Z',NULL,109);`);
  markDirty(db);
  const attempts = [];
  const published = new Map();
  let trackingUnavailable = true;
  const upload = async (name, data) => {
    attempts.push(name);
    if (name === tracking && trackingUnavailable) throw Error('synthetic tracking rejection');
    published.set(name, data);
  };
  const runExport = () => exportPending(db, upload, () => now);
  await assert.rejects(runExport(), /synthetic tracking rejection/u);
  assert.deepEqual(attempts, [archive, tracking]);
  assert.equal(exportStatus(db, now).archiveUploaded, true);
  const before = await rows(published.get(archive));
  const incomplete = before.find(row => row[0] === '7:7001');
  assert.deepEqual([...incomplete], ['7:7001', 'أرسل تقرير الحضور', '2026-12-17 11:00:00',
    '2026-12-17 10:00:00', 'أحمد', 'تكليف', 'رابط التكليف يحتاج مراجعة', undefined, 42]);

  // Repair the stored reference without changing the deadline or queue generation.
  db.exec('UPDATE messages SET task_id=42 WHERE id=42');
  assert.equal(exportStatus(db, now).archiveNeedsRefresh, true);
  trackingUnavailable = false;
  await runExport();
  await runExport();
  assert.deepEqual(attempts, [archive, tracking, archive, tracking]);
  const refreshed = await rows(published.get(archive));
  assert.deepEqual(refreshed, [before[0], [...incomplete.slice(0, 6), 'مسجّل', 42, 42], before[2]]);
  const tracked = await rows(published.get(tracking));
  assert.ok(tracked.some(row => row.includes('تقرير الحضور') && row.includes('2026-12-18 16:00:00')));
  assert.equal(db.prepare('SELECT due_at FROM tasks WHERE id=42').get().due_at, due);
  assert.equal(exportStatus(db, now).pending, false);
});

test('a corrected unrecorded request refreshes the archive during a tracking retry after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-archive-request-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const now = Date.parse('2027-01-02T10:00:00Z');
  const withDb = async action => {
    const db = openDb(filename);
    try { return await action(db); } finally { db.close(); }
  };
  const taskRows = db => db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const generation = db => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
  const attempts = [];
  const published = new Map();
  let rejectTracking = true;
  const upload = async (name, data) => {
    attempts.push(name);
    if (name === tracking && rejectTracking) throw Error('synthetic tracking rejection');
    published.set(name, data);
  };
  let originalTasks, pendingGeneration;
  await withDb(async db => {
    loadTrainers(db, [{ id: 'a', name: 'مدرب تجريبي' }]);
    db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
      (42,'a','تقرير تجريبي','2027-01-01T15:00:00Z','2027-01-01T15:00:00Z');
      INSERT INTO messages(id,message_key,trainer_id,original_text,type,review,task_id,received_at) VALUES
      (42,'synthetic:42','a','أرسل التقرير','request','pending',NULL,'2027-01-01T09:00:00Z'),
      (43,'synthetic:43','a','طلب جديد','request','pending',NULL,'2027-01-01T10:00:00Z');`);
    originalTasks = taskRows(db);
    markDirty(db);
    pendingGeneration = generation(db);
    assert.ok(pendingGeneration);
    await assert.rejects(exportPending(db, upload, () => now), /synthetic tracking rejection/u);
    assert.equal(exportStatus(db, now).archiveUploaded, true);
  });
  assert.deepEqual(attempts, [archive, tracking]);
  const before = await rows(published.get(archive));
  assert.deepEqual([...before[1].slice(6)], ['رابط التكليف يحتاج مراجعة', undefined, 42]);
  assert.deepEqual([...before[2].slice(6)], ['بانتظار المراجعة', undefined, 43]);

  await withDb(db => {
    assert.equal(exportStatus(db, now).archiveUploaded, true);
    // Only the synthetic source row is corrected, with no new export generation.
    db.exec("UPDATE messages SET review='recorded',task_id=id WHERE id=42");
    assert.equal(generation(db), pendingGeneration);
    assert.equal(exportStatus(db, now).archiveNeedsRefresh, true);
    assert.deepEqual(attempts, [archive, tracking]);
  });

  rejectTracking = false;
  await withDb(async db => {
    assert.equal(exportStatus(db, now).archiveNeedsRefresh, true);
    await exportPending(db, upload, () => now);
    assert.equal(exportStatus(db, now).pending, false);
    assert.deepEqual(taskRows(db), originalTasks);
  });
  await withDb(db => exportPending(db, upload, () => now));
  assert.deepEqual(attempts, [archive, tracking, archive, tracking]);
  const after = await rows(published.get(archive));
  assert.deepEqual([after[0], after[2]], [before[0], before[2]]);
  assert.deepEqual(after[1].slice(0, 6), before[1].slice(0, 6));
  assert.deepEqual(after[1].slice(6), ['مسجّل', 42, 42]);
  const tracked = await rows(published.get(tracking));
  assert.equal(tracked.length, 2);
  assert.ok(tracked[1].includes('2027-01-01 17:00:00'));
});

test('the same export resumes after restart without uploading the successful archive again', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-export-retry-'));
  const filename = join(dir, 'tracker.sqlite');
  let db = openDb(filename);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const attempts = [];
  let trackingUnavailable = true;
  const upload = async name => {
    attempts.push(name);
    if (trackingUnavailable && name === tracking) throw new Error('tracking upload unavailable');
  };
  markDirty(db);
  await assert.rejects(exportPending(db, upload), /tracking upload unavailable/);
  assert.deepEqual(attempts, [archive, tracking]);

  db.close();
  db = openDb(filename);
  trackingUnavailable = false;
  await exportPending(db, upload);
  await exportPending(db, upload);
  assert.deepEqual(attempts, [archive, tracking, tracking]);

  markDirty(db);
  await exportPending(db, upload);
  assert.deepEqual(attempts, [archive, tracking, tracking, archive, tracking]);
});

test('after reopening SQLite an unreadable attempt result does not restart a confirmed archive upload', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-export-attempt-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainers = [{ id: 'a', name: 'مدرب تجريبي' }];
  const withDb = action => {
    const db = openDb(filename);
    try { return action(db); } finally { db.close(); }
  };
  withDb(db => {
    loadTrainers(db, trainers);
    db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
      VALUES(1,'fixture:1','a','request','recorded',1,'أرسل التقرير التجريبي','2026-12-14T08:00:00Z');
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','التقرير التجريبي','2026-12-16T15:00:00Z');`);
    markDirty(db);
  });
  const initial = Date.parse('2026-12-14T09:00:00Z');
  let wall = initial, limited = true;
  const attempts = [], reports = [];
  const params = { filename, trainers, clock: () => wall, config: { chatId: 7, coordinatorId: 7 },
    api: {
      async upload(name, bytes) {
        attempts.push({ name, bytes });
        if (name === tracking && limited) throw new ProviderRequestError('synthetic OneDrive throttle', 429, 120);
      },
      async send(text) { reports.push(text); },
    },
  };
  const report = message_id => run({ ...params, update: { message: {
    message_id, text: '/sync', chat: { id: 7, type: 'private' }, from: { id: 7 },
  } } });
  const readState = () => withDb(db => {
    const read = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    return {
      pending: read('export_pending'), receipt: read('export_archive_snapshot'), throttle: read('export_throttle'),
      issue: read('export_last_issue'), success: read('export_last_success'),
    };
  });
  await assert.rejects(run(params), /synthetic OneDrive throttle: HTTP 429/u);
  assert.deepEqual(attempts.map(item => item.name), [archive, tracking]);
  const previous = readState();
  assert.ok(previous.receipt);
  assert.equal(JSON.parse(previous.throttle).until, initial + 120_000);
  assert.equal(previous.success, undefined);
  assert.equal(JSON.parse(previous.issue).file, 'tracking');

  const damaged = '{fixture private attempt';
  withDb(db => db.prepare("UPDATE settings SET value=? WHERE key='export_last_issue'").run(damaged));
  const paused = { ...previous, issue: damaged };
  await report(31);
  assert.match(reports.at(-1), /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
  assert.match(reports.at(-1), /تعذّر قراءة نتيجة محاولة الرفع المحفوظة/u);
  assert.match(reports.at(-1), /الرفع مؤجّل حتى نحو 2026-12-14 11:02/u);
  assert.doesNotMatch(reports.at(-1), /fixture private attempt|أُوقف الرفع التلقائي|التقرير التجريبي/u);
  limited = false;
  wall = initial + 119_999;
  await run(params);
  assert.equal(attempts.length, 2);
  assert.deepEqual(readState(), paused);

  wall++;
  await run(params);
  await run(params);
  assert.deepEqual(attempts.map(item => item.name), [archive, tracking, tracking]);
  assert.deepEqual(await rows(attempts[2].bytes), await rows(attempts[1].bytes));
  assert.deepEqual(readState(), {
    pending: undefined, receipt: undefined, throttle: undefined, issue: undefined, success: new Date(wall).toISOString(),
  });
  await report(32);
  assert.match(reports.at(-1), /آخر رفع مؤكّد للملفّين: 2026-12-14 11:02/u);
  assert.doesNotMatch(reports.at(-1), /تعذّر قراءة نتيجة محاولة الرفع|بانتظار الرفع/u);
});

for (const outdatedHash of [null, 'a'.repeat(64)]) {
  test(`an older confirmed archive is refreshed before resuming tracking (${outdatedHash ? 'old fingerprint' : 'legacy receipt'})`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'trainer-old-archive-'));
    const filename = join(dir, 'tracker.sqlite');
    const saved = openDb(filename);
    try {
      saved.exec(`INSERT INTO messages(id,message_key,received_at,original_text)
        VALUES(42,'7:7001','2026-12-14T10:00:00Z','رد تجريبي');`);
      markDirty(saved);
      saved.exec("INSERT INTO settings(key,value) VALUES('export_archive_uploaded','1')");
      if (outdatedHash) saved.prepare("INSERT INTO settings(key,value) VALUES('export_archive_snapshot',?)").run(`1:${outdatedHash}`);
    } finally { saved.close(); }
    const db = openDb(filename);
    t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    assert.equal(exportStatus(db).archiveUploaded, false, 'without matching content the archive still needs refreshing');
    const attempts = [];
    const upload = async (name, bytes) => {
      attempts.push(name);
      if (name === archive) {
        const sheet = await rows(bytes);
        assert.equal(sheet[0][8], 'رقم الرسالة في البوت');
        assert.equal(sheet[1][8], 42);
      }
    };
    await exportPending(db, upload);
    await exportPending(db, upload);
    assert.deepEqual(attempts, [archive, tracking]);
    assert.equal(exportStatus(db).pending, false);
  });
}

for (const reuse of [true, false]) {
  test(`a changed deadline reuses a partial export archive only with its matching receipt (${reuse})`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'trainer-export-deadline-retry-'));
    const filename = join(dir, 'tracker.sqlite');
    let db = openDb(filename);
    t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
    db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review,task_id)
      VALUES(1,'fixture:1','2026-12-14T10:00:00Z','أرسل تقرير الحضور','a','request','recorded',1);
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تقرير الحضور','2026-12-15T14:00:00Z');`);
    const attempts = [], remote = new Map();
    let unavailable = true;
    const upload = async (name, data) => {
      attempts.push(name);
      if (name === tracking && unavailable) throw Error('synthetic tracking failure');
      remote.set(name, data);
    };
    markDirty(db);
    await assert.rejects(exportPending(db, upload), /synthetic tracking failure/u);
    assert.deepEqual(attempts, [archive, tracking]);
    const firstArchive = remote.get(archive);
    const fingerprint = archiveSnapshot(db).hash;
    db.exec("UPDATE tasks SET due_at='2026-12-16T15:30:00Z' WHERE id=1");
    markDirty(db);
    if (!reuse) {
      // The right fingerprint with the wrong generation is not a receipt.
      db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('export_archive_snapshot',?)").run(`9:${fingerprint}`);
    }
    db.close();
    db = openDb(filename);
    const status = exportStatus(db);
    assert.equal(status.archiveUploaded, reuse);
    assert.equal(status.archiveMatchesEarlier, reuse);
    unavailable = false;
    await exportPending(db, upload);
    await exportPending(db, upload);
    assert.deepEqual(attempts, reuse ? [archive, tracking, tracking] : [archive, tracking, archive, tracking]);
    if (reuse) assert.equal(remote.get(archive), firstArchive);
    const sheet = await rows(remote.get(tracking));
    assert.equal(sheet[1][sheet[0].indexOf('الموعد (القدس)')], '2026-12-16 17:30:00');
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_archive_snapshot'").get(), undefined);
  });
}

test('queueing new data preserves an unreadable OneDrive generation across a trigger upgrade', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-export-queue-upgrade-'));
  const filename = join(dir, 'tracker.sqlite');
  let db = openDb(filename);
  t.after(() => { db?.close(); rmSync(dir, { recursive: true, force: true }); });
  loadTrainers(db, [{ id: 'a', name: 'اسم تجريبي قديم' }]);
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,trainer_id)
    VALUES (1,'fixture:1','2026-12-14T10:00:00Z','سجل تجريبي','a');
    DROP TRIGGER IF EXISTS refresh_exports_after_trainer_rename;
    DROP TRIGGER IF EXISTS refresh_exports_after_trainer_rename_v2;
    CREATE TRIGGER refresh_exports_after_trainer_rename AFTER UPDATE OF name ON trainers
    WHEN NEW.name IS NOT OLD.name BEGIN
      INSERT INTO settings(key,value) VALUES ('export_pending','1')
      ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    END;
    INSERT INTO settings(key,value) VALUES ('export_pending','fixture damaged queue'),
      ('export_archive_uploaded','1'),('export_throttle','fixture saved pause');`);
  db.close();
  db = undefined;
  db = openDb(filename);
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  loadTrainers(db, [{ id: 'a', name: 'اسم تجريبي جديد' }]);
  assert.equal(db.prepare("SELECT name FROM trainers WHERE id='a'").get().name, 'اسم تجريبي جديد');
  assert.equal(get('export_pending'), 'fixture damaged queue', 'an upgraded legacy trigger keeps the hold');
  const set = db.prepare("UPDATE settings SET value=? WHERE key='export_pending'");
  for (const invalid of ['fixture damaged queue', '01', '1e2', '9223372036854775808']) {
    set.run(invalid);
    markDirty(db);
    assert.equal(get('export_pending'), invalid);
  }
  assert.equal(get('export_archive_uploaded'), '1');
  assert.equal(get('export_throttle'), 'fixture saved pause');
  await assert.rejects(exportPending(db, () => assert.fail('damaged progress must not reach OneDrive')),
    /Unreadable saved OneDrive upload queue/u);
  set.run('1');
  markDirty(db);
  assert.equal(get('export_pending'), '2');
  loadTrainers(db, [{ id: 'a', name: 'اسم تجريبي آخر' }]);
  assert.equal(get('export_pending'), '3');
  set.run('9223372036854775806');
  markDirty(db);
  assert.equal(get('export_pending'), '9223372036854775807');
  markDirty(db);
  const exhausted = get('export_pending');
  assert.equal(exportStatus(db).pendingUnreadable, true);
  markDirty(db);
  assert.equal(get('export_pending'), exhausted, 'an exhausted generation is not reused or reset');
});

test('an invalid local OneDrive queue stops upload and stays distinct from a provider retry', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-export-invalid-queue-'));
  const filename = join(dir, 'tracker.sqlite');
  const db = openDb(filename);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const instant = Date.parse('2026-12-14T09:00:00Z');
  const earlier = new Date(instant - 60_000).toISOString();
  const set = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  set.run('export_last_success', earlier);
  const attempts = [], messages = [];
  const options = { filename, now: new Date(instant), clock: () => instant, trainers: [],
    config: { chatId: 7, coordinatorId: 7 },
    api: { async upload(name) { attempts.push(name); }, async send(text) { messages.push(text); } } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, text: '/sync', chat: { id: 7, type: 'private' }, from: { id: 7 },
  } } });
  for (const invalid of ['fixture private invalid generation', '01', '9223372036854775808']) {
    set.run('export_pending', invalid);
    await assert.rejects(run(options), /Unreadable saved OneDrive upload queue/u);
    assert.equal(get('export_pending'), invalid);
    assert.equal(get('export_last_success'), earlier);
  }
  assert.deepEqual(attempts, []);
  assert.equal(get('export_last_issue'), undefined, 'no provider attempt was made');
  await report(801);
  assert.match(messages.at(-1), /تعذّر قراءة سجلّ انتظار الرفع في OneDrive؛ أُوقف الرفع التلقائي/u);
  assert.match(messages.at(-1), /آخر رفع مؤكّد للملفّين: 2026-12-14 10:59/u);
  assert.doesNotMatch(messages.at(-1), /لا يشمل الرفع المعلّق/u);
  assert.match(messages.at(-1), /الخدمات التي تعثّرت في هذا الفحص: OneDrive/u);
  assert.doesNotMatch(messages.at(-1), /fixture private|922337|ملفّا الأرشيف والمتابعة بانتظار الرفع/u);

  const delay = JSON.stringify({ until: instant + 60_000, attempts: 1 });
  set.run('export_throttle', delay);
  await report(802);
  assert.match(messages.at(-1), /مهلة الرفع المحفوظة حتى نحو 2026-12-14 11:01/u);
  assert.equal(get('export_throttle'), delay);
  set.run('export_pending', '1');
  await run(options);
  assert.deepEqual(attempts, [], 'a valid queue still waits for the provider delay');
  await run({ ...options, now: new Date(instant + 60_000), clock: () => instant + 60_000 });
  assert.deepEqual(attempts, [archive, tracking]);
  assert.equal(get('export_pending'), undefined);
});

test('an unreadable OneDrive retry delay holds a pending export without losing its partial receipt', async t => {
  const db = openDb();
  t.after(() => db.close());
  const { sendSyncReport } = require('../src/sync-report');
  const instant = Date.parse('2026-12-14T09:00:00Z');
  let now = instant;
  const uploads = [];
  let trackingUnavailable = true;
  const upload = async name => {
    uploads.push(name);
    if (name === tracking && trackingUnavailable) throw new Error('fixture tracking unavailable');
  };
  const runExport = () => exportPending(db, upload, () => now);
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const damaged = 'fixture private unreadable export delay';
  save.run('export_throttle', damaged);
  await runExport();
  assert.deepEqual(uploads, [], 'a stale delay alone does not create an export');
  assert.equal(exportStatus(db, now).retryDelayUnreadable, false);

  db.prepare("DELETE FROM settings WHERE key='export_throttle'").run();
  markDirty(db);
  await assert.rejects(runExport(), /fixture tracking unavailable/u);
  const receipt = get('export_archive_snapshot');
  assert.ok(receipt);
  save.run('export_throttle', damaged);
  markDirty(db); // A tracking-only change can queue more work, not lift the provider pause.
  const waiting = get('export_pending');
  await assert.rejects(runExport(), /Unreadable saved OneDrive retry delay/u);
  assert.deepEqual(uploads, [archive, tracking]);
  assert.equal(get('export_pending'), waiting);
  assert.equal(get('export_archive_snapshot'), receipt);
  assert.equal(get('export_throttle'), damaged);
  assert.equal(get('export_last_success'), undefined);
  let output;
  await sendSyncReport(db, [], { message_id: 812, chat: { id: 7 } }, { month: '' },
    async text => { output = text; }, () => now);
  assert.match(output, /الأرشيف المرفوع مطابق؛ ملف المتابعة بانتظار الرفع/u);
  assert.match(output, /تعذّر قراءة مهلة إعادة الرفع المحفوظة في OneDrive؛ أُوقف الرفع التلقائي/u);
  assert.doesNotMatch(output, /fixture private|الرفع مؤجّل حتى/u);

  trackingUnavailable = false;
  save.run('export_throttle', JSON.stringify({ until: instant + 60_000, attempts: 1 }));
  now = instant + 59_999;
  await runExport();
  assert.deepEqual(uploads, [archive, tracking]);
  now = instant + 60_000;
  await runExport();
  assert.deepEqual(uploads, [archive, tracking, tracking]);
  assert.equal(get('export_pending'), undefined);
  assert.equal(get('export_throttle'), undefined);
});

test('OneDrive status does not promise a retry when an unconfirmed upload is held', async t => {
  const db = openDb();
  t.after(() => db.close());
  const { sendSyncReport } = require('../src/sync-report');
  let now = Date.parse('2026-12-14T09:00:00Z');
  let confirmTracking = false;
  const uploads = [];
  const runExport = () => exportPending(db, async name => {
    uploads.push(name);
    if (name === tracking && !confirmTracking) throw new MissingUploadConfirmationError();
  }, () => now);
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const report = async message_id => {
    let output;
    await sendSyncReport(db, [], { message_id, chat: { id: 7 } }, { month: '' },
      async text => { output = text; }, () => now);
    return output;
  };
  markDirty(db);
  await assert.rejects(runExport(), MissingUploadConfirmationError);
  assert.match(await report(813), /ملف المتابعة: لم يصل تأكيد الرفع؛ بقي الملف بانتظار المحاولة التالية/u);
  const receipt = get('export_archive_snapshot');
  assert.ok(receipt);
  save.run('export_throttle', 'fixture corrupt hold');
  const held = await report(814);
  assert.match(held, /ملف المتابعة: لم يصل تأكيد الرفع\./u);
  assert.match(held, /تعذّر قراءة مهلة إعادة الرفع المحفوظة في OneDrive؛ أُوقف الرفع التلقائي/u);
  assert.doesNotMatch(held, /المحاولة التالية|fixture corrupt hold/u);
  await assert.rejects(runExport(), /Unreadable saved OneDrive retry delay/u);
  assert.deepEqual(uploads, [archive, tracking]);
  assert.equal(get('export_archive_snapshot'), receipt);

  confirmTracking = true;
  const retryAt = now + 60_000;
  save.run('export_throttle', JSON.stringify({ until: retryAt, attempts: 1 }));
  await runExport();
  assert.deepEqual(uploads, [archive, tracking]);
  now = retryAt;
  await runExport();
  assert.deepEqual(uploads, [archive, tracking, tracking]);
  assert.doesNotMatch(await report(815), /لم يصل تأكيد الرفع|أُوقف الرفع التلقائي/u);
});

test('OneDrive status fingerprints archive rows without collecting internal message fields', t => {
  const db = openDb();
  t.after(() => db.close());
  const put = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,pending_view,draft)
    VALUES (?,?,?,?,'fixture internal view','fixture internal draft')`);
  for (let id = 1; id <= 50; id++) {
    put.run(id, `fixture:${id}`, `نص تجريبي ${id}`, id === 1 ? 'fixture invalid' : '2027-01-01T06:00:00Z');
  }
  const hash = archiveSnapshot(db).hash;
  db.exec("INSERT INTO settings(key,value) VALUES ('export_pending','2'),('export_archive_uploaded','1')");
  db.prepare("INSERT INTO settings(key,value) VALUES ('export_archive_snapshot',?)").run(`1:${hash}`);
  const seen = { streamed: 0, fallback: 0 };
  const traced = canStream => ({ prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes('FROM messages m LEFT JOIN trainers t')) return statement;
    const verify = row => {
      assert.ok(!Object.hasOwn(row, 'pending_view') && !Object.hasOwn(row, 'draft'));
      return row;
    };
    return canStream ? {
      all() { assert.fail('Fingerprint-only status must not materialize the complete archive'); },
      *iterate() { for (const row of statement.iterate()) { seen.streamed++; yield verify(row); } },
    } : { all() { seen.fallback += 1; return statement.all().map(verify); } };
  } });
  const asOf = Date.parse('2027-01-01T09:00:00Z');
  db.exec("UPDATE messages SET pending_view='new private view' WHERE id=1");
  const status = exportStatus(traced(true), asOf);
  assert.equal(status.archiveUploaded, true);
  assert.equal(status.archiveMatchesEarlier, true);
  assert.deepEqual(exportStatus(traced(false), asOf), status);
  assert.deepEqual(seen, { streamed: 50, fallback: 1 });
  db.exec("UPDATE messages SET original_text='new exported row content' WHERE id=1");
  assert.equal(exportStatus(traced(true), asOf).archiveUploaded, false);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_archive_snapshot'").get().value, `1:${hash}`);
});

test('/sync distinguishes inconsistent OneDrive receipts from a routine archive refresh', async t => {
  const db = openDb();
  t.after(() => db.close());
  const { sendSyncReport } = require('../src/sync-report');
  const instant = Date.parse('2026-12-14T09:00:00Z');
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_text)
    VALUES (1,'fixture:1','2026-12-13T09:00:00Z','نص أرشيف تجريبي');
    INSERT INTO settings(key,value) VALUES ('export_pending','2'),('export_archive_uploaded','1');`);
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const hash = archiveSnapshot(db).hash;
  const earlier = new Date(instant - 60_000).toISOString();
  save.run('export_last_success', earlier);
  const warning = /تأكيد رفع الأرشيف المحفوظ غير صالح/u;
  let message_id = 890;
  const report = async () => {
    let output;
    await sendSyncReport(db, [], { message_id: ++message_id, chat: { id: 7 } }, { month: '' },
      async text => { output = text; }, () => instant);
    assert.doesNotMatch(output, /fixture private|نص أرشيف|export_archive|[a-f0-9]{64}/u);
    return output;
  };
  const legacy = await report();
  assert.match(legacy, /ملفّا الأرشيف والمتابعة بانتظار الرفع/u);
  assert.doesNotMatch(legacy, /تغيّر الأرشيف المحلي/u);
  assert.doesNotMatch(legacy, warning);
  for (const raw of ['fixture private receipt', '', `2:${hash}`]) {
    save.run('export_archive_snapshot', raw);
    const output = await report();
    assert.match(output, warning);
    assert.match(output, /آخر رفع مؤكّد للملفّين: 2026-12-14 10:59/u);
    assert.doesNotMatch(output, /الأرشيف المرفوع مطابق/u);
    assert.equal(get('export_archive_snapshot'), raw);
  }
  save.run('export_archive_snapshot', `1:${hash}`);
  assert.match(await report(), /الأرشيف المرفوع مطابق/u);
  db.exec("UPDATE messages SET original_text='محتوى تجريبي جديد' WHERE id=1");
  const changed = await report();
  assert.doesNotMatch(changed, warning);
  assert.match(changed, /ملفّا الأرشيف والمتابعة بانتظار الرفع/u);
  assert.match(changed, /تغيّر الأرشيف المحلي بعد آخر رفع مؤكّد للأرشيف/u);
  assert.equal(get('export_archive_snapshot'), `1:${hash}`);
  save.run('export_throttle', 'fixture private damaged delay');
  const heldChanged = await report();
  assert.match(heldChanged, /تغيّر الأرشيف المحلي/u);
  assert.match(heldChanged, /تعذّر قراءة مهلة إعادة الرفع المحفوظة في OneDrive؛ أُوقف الرفع التلقائي/u);
  assert.equal(get('export_throttle'), 'fixture private damaged delay');
  assert.equal(get('export_last_success'), earlier);
  db.prepare("DELETE FROM settings WHERE key='export_throttle'").run();
  save.run('export_archive_snapshot', `2:${hash}`);
  const files = [];
  await exportPending(db, async name => files.push(name), () => instant);
  assert.deepEqual(files, [archive, tracking], 'an inconsistent receipt cannot skip the archive');
  assert.doesNotMatch(await report(), warning);
});

test('a reverted archive needs only tracking after a valid OneDrive wait', async t => {
  const db = openDb();
  t.after(() => db.close());
  const { sendSyncReport } = require('../src/sync-report');
  let now = Date.parse('2026-12-14T09:00:00Z');
  const originalText = 'نص مؤرشف تجريبي', changedText = 'نص مؤرشف معدّل للتجربة';
  db.prepare(`INSERT INTO messages(id,message_key,received_at,original_text)
    VALUES (1,'fixture:1','2026-12-13T09:00:00Z',?)`).run(originalText);
  markDirty(db);
  const files = [];
  await assert.rejects(exportPending(db, async name => {
    files.push(name);
    if (name === tracking) throw Error('synthetic tracking rejection');
  }, () => now), /synthetic tracking rejection/u);
  const setting = db.prepare('SELECT value FROM settings WHERE key=?');
  const earlierReceipt = setting.get('export_archive_snapshot')?.value;
  assert.ok(earlierReceipt);
  db.prepare('INSERT INTO settings(key,value) VALUES (?,?)')
    .run('export_throttle', JSON.stringify({ until: now + 60_000, attempts: 1 }));
  const edit = db.prepare('UPDATE messages SET original_text=? WHERE id=1');
  let command = 940;
  const status = async () => {
    let output;
    await sendSyncReport(db, [], { message_id: ++command, chat: { id: 7 } }, { month: '' },
      async text => { output = text; }, () => now);
    assert.deepEqual(files, [archive, tracking], 'status must not retry either file');
    assert.equal(setting.get('export_archive_snapshot')?.value, earlierReceipt);
    return output;
  };
  edit.run(changedText);
  markDirty(db);
  assert.match(await status(), /تغيّر الأرشيف المحلي/u);
  edit.run(originalText);
  markDirty(db);
  const restored = await status();
  assert.match(restored, /الأرشيف المرفوع مطابق؛ ملف المتابعة بانتظار الرفع/u);
  assert.match(restored, /الرفع مؤجّل حتى نحو 2026-12-14 11:01/u);
  assert.doesNotMatch(restored, /تغيّر الأرشيف المحلي|تأكيد رفع الأرشيف المحفوظ غير صالح/u);
  await exportPending(db, async name => files.push(name), () => now);
  assert.deepEqual(files, [archive, tracking]);
  now += 60_000;
  await exportPending(db, async name => files.push(name), () => now);
  assert.deepEqual(files, [archive, tracking, tracking]);
  assert.equal(exportStatus(db, now).pending, false);
});

test('a replacement receipt fingerprints the uploaded archive even when its rows change between reads', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_text)
    VALUES (1,'fixture:1','2026-12-14T08:00:00Z','الأرشيف المؤكّد القديم');
    INSERT INTO settings(key,value) VALUES ('export_pending','2'),('export_archive_uploaded','1');`);
  db.prepare("INSERT INTO settings(key,value) VALUES('export_archive_snapshot',?)").run(`1:${archiveSnapshot(db).hash}`);
  const edit = db.prepare('UPDATE messages SET original_text=? WHERE id=1');
  edit.run('محتوى عند فحص البصمة');
  const preliminaryHash = archiveSnapshot(db).hash;
  let reads = 0;
  const traced = { exec: sql => db.exec(sql), prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes('FROM messages m LEFT JOIN trainers t')) return statement;
    return { *iterate() {
      const read = ++reads;
      yield* statement.iterate();
      if (read === 1) edit.run('محتوى نسخة الرفع الجديدة');
    } };
  } };
  const uploads = [];
  let trackingUnavailable = true;
  const upload = async (name, data) => {
    uploads.push(name);
    if (name === archive) assert.equal((await rows(data))[1][1], 'محتوى نسخة الرفع الجديدة');
    else if (trackingUnavailable) throw new Error('fixture tracking unavailable');
  };
  await assert.rejects(exportPending(traced, upload), /fixture tracking unavailable/u);
  assert.equal(reads, 2);
  const actualHash = archiveSnapshot(db).hash;
  assert.notEqual(actualHash, preliminaryHash);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_archive_snapshot'").get().value, `2:${actualHash}`);
  trackingUnavailable = false;
  await exportPending(traced, upload);
  assert.equal(reads, 3);
  assert.deepEqual(uploads, [archive, tracking, tracking]);
  assert.equal(exportStatus(db).pending, false);
});

test('an unconfirmed archive replacement invalidates the previous archive receipt', async t => {
  const db = openDb();
  t.after(() => db.close());
  const rename = name => loadTrainers(db, [{ id: 'a', name }]);
  rename('الاسم الأصلي');
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,trainer_id)
    VALUES (1,'fixture:1','2026-12-14T10:00:00Z','ملاحظة تجريبية','a')`);
  markDirty(db);
  await assert.rejects(exportPending(db, async name => {
    if (name === tracking) throw Error('synthetic tracking failure');
  }), /synthetic tracking failure/u);

  rename('الاسم الجديد');
  let currentArchive;
  await assert.rejects(exportPending(db, async (name, data) => {
    assert.equal(name, archive);
    currentArchive = data; // The service received the replacement, but the confirmation was lost.
    throw new MissingUploadConfirmationError();
  }), MissingUploadConfirmationError);
  assert.ok((await rows(currentArchive))[1].includes('الاسم الجديد'));
  rename('الاسم الأصلي');
  const retried = [];
  await exportPending(db, async (name, data) => { retried.push(name); if (name === archive) currentArchive = data; });
  assert.deepEqual(retried, [archive, tracking]);
  assert.ok((await rows(currentArchive))[1].includes('الاسم الأصلي'));
});

for (const change of ['a new record', 'a trainer rename']) {
  test(`${change} starts a fresh export without trusting an orphaned archive receipt`, async t => {
    const db = openDb();
    t.after(() => db.close());
    let wall = Date.parse('2026-12-13T12:00:00Z');
    loadTrainers(db, [{ id: 'a', name: 'الاسم الأصلي' }]);
    db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,trainer_id)
      VALUES (1,'fixture:1','2026-12-13T10:00:00Z','ملاحظة تجريبية','a')`);
    const set = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
    const setting = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    const throttle = JSON.stringify({ until: wall + 90_000, attempts: 1 });
    set.run('export_archive_uploaded', '1');
    set.run('export_archive_snapshot', `1:${archiveSnapshot(db).hash}`);
    set.run('export_last_issue', JSON.stringify({ generation: '1', file: 'tracking', status: 503 }));
    set.run('export_throttle', throttle);

    if (change === 'a trainer rename') loadTrainers(db, [{ id: 'a', name: 'الاسم الجديد' }]);
    else markDirty(db);
    assert.equal(setting('export_pending'), '1');
    assert.equal(setting('export_archive_uploaded'), undefined);
    assert.equal(setting('export_archive_snapshot'), undefined);
    assert.equal(setting('export_last_issue'), undefined);
    assert.equal(setting('export_throttle'), throttle, 'the provider delay survives a new export');

    const attempts = [];
    let rejectTracking = true;
    const upload = async name => {
      attempts.push(name);
      if (name === tracking && rejectTracking) throw Error('synthetic tracking failure');
    };
    await exportPending(db, upload, () => wall);
    assert.deepEqual(attempts, []);
    wall += 90_000;
    await assert.rejects(exportPending(db, upload, () => wall), /synthetic tracking failure/u);
    assert.equal(setting('export_archive_uploaded'), '1');
    rejectTracking = false;
    await exportPending(db, upload, () => wall);
    assert.deepEqual(attempts, [archive, tracking, tracking]);
  });
}

test('upgrading the queue trigger clears stale fingerprints only when a new export begins', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-export-trigger-upgrade-'));
  const filename = join(dir, 'tracker.sqlite');
  const old = openDb(filename);
  let receipt;
  try {
    old.exec(`DROP TRIGGER IF EXISTS clear_stale_receipts_for_new_export_v2;
      CREATE TRIGGER IF NOT EXISTS clear_stale_receipts_for_new_export AFTER INSERT ON settings
      WHEN NEW.key='export_pending' BEGIN
        DELETE FROM settings WHERE key IN ('export_archive_uploaded','export_last_issue');
      END;`);
    markDirty(old);
    old.exec("INSERT INTO settings(key,value) VALUES('export_archive_uploaded','1')");
    receipt = `1:${archiveSnapshot(old).hash}`;
    old.prepare("INSERT INTO settings(key,value) VALUES('export_archive_snapshot',?)").run(receipt);
  } finally { old.close(); }

  const db = openDb(filename);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const select = db.prepare('SELECT value FROM settings WHERE key=?');
  assert.equal(select.get('export_archive_snapshot').value, receipt, 'upgrading preserves a pending receipt');
  markDirty(db);
  assert.equal(select.get('export_pending').value, '2');
  assert.equal(select.get('export_archive_snapshot').value, receipt, 'queuing newer data in the same export preserves its receipt');
  const attempts = [];
  await exportPending(db, async name => attempts.push(name));
  assert.deepEqual(attempts, [tracking]);
  assert.equal(select.get('export_archive_snapshot'), undefined, 'success clears the confirmed fingerprint');
  db.prepare("INSERT INTO settings(key,value) VALUES('export_archive_snapshot',?)").run(receipt);
  markDirty(db);
  assert.equal(select.get('export_pending').value, '1');
  assert.equal(select.get('export_archive_snapshot'), undefined, 'a new export drops an isolated old fingerprint');
});

test('a change during an upload remains eligible for the next export', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-newer-export-'));
  const filename = join(dir, 'tracker.sqlite');
  let db = openDb(filename);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const published = [];
  let wall = Date.parse('2026-12-10T12:00:00Z');
  const clock = () => wall;
  markDirty(db);
  await exportPending(db, async (file, data) => {
    if (file === archive) {
      db.exec(`INSERT INTO messages(id,message_key,received_at,original_text)
        VALUES(5,'1:5','2026-12-10T12:00:00Z','ملاحظة جديدة')`);
      markDirty(db);
    }
    if (file === tracking) wall += 60_000;
    published.push([file, data]);
  }, clock);
  const olderSuccess = wall;
  const read = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const newerGeneration = read('export_pending');
  const archiveReceipt = read('export_archive_uploaded');
  assert.notEqual(newerGeneration, archiveReceipt, 'a newer generation must remain pending');
  assert.deepEqual(published.map(([file]) => file), [archive, tracking]);
  db.close();
  db = openDb(filename);
  assert.equal(exportStatus(db, wall).lastSuccess, olderSuccess);
  assert.equal(exportStatus(db, wall).archiveNeedsRefresh, true);
  assert.equal(read('export_pending'), newerGeneration);
  assert.equal(read('export_archive_uploaded'), archiveReceipt);
  const reports = [];
  await run({ filename, trainers: [], now: new Date(wall), clock, config: { chatId: 7, coordinatorId: 7 },
    update: { message: { message_id: 2800, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync' } },
    api: { async send(text) { reports.push(text); }, async upload() { assert.fail('/sync must not upload'); } },
  });
  assert.equal(reports.length, 1);
  assert.match(reports[0], /آخر رفع مؤكّد للملفّين: 2026-12-10 14:01؛ لا يشمل الرفع المعلّق/u);
  assert.match(reports[0], /ملفّا الأرشيف والمتابعة بانتظار الرفع/u);
  assert.doesNotMatch(reports[0], /ملاحظة جديدة|لا يوجد رفع مؤكّد/u);
  assert.equal(read('export_pending'), newerGeneration);

  wall += 60_000;
  await exportPending(db, async (file, data) => { published.push([file, data]); }, clock);
  assert.equal(exportStatus(db, wall).lastSuccess, wall);
  assert.equal(read('export_pending'), undefined);
  assert.deepEqual(published.map(([file]) => file), [archive, tracking, archive, tracking]);
  assert.equal((await rows(published[0][1])).length, 1);
  assert.ok((await rows(published[2][1])).some(row => row.includes('ملاحظة جديدة')));
});

test('a newer unconfirmed tracking upload leaves the earlier confirmed OneDrive time after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-newer-unconfirmed-export-'));
  const filename = join(dir, 'tracker.sqlite');
  let db = openDb(filename);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const first = Date.parse('2026-12-20T11:00:00Z');
  let wall = first, phase = 'older', destination = { driveId: 'fixture-drive', folderId: 'fixture-folder' };
  const originalDestination = destination;
  const calls = [], reports = [];
  const clock = () => wall;
  const upload = Object.assign(async (name, data, pinned) => {
    assert.deepEqual(pinned, originalDestination);
    calls.push({ phase, name, data });
    if (phase === 'older' && name === archive) {
      db.exec(`INSERT INTO messages(id,message_key,received_at,original_text)
        VALUES (1,'fixture:1','2026-12-20T11:00:00Z','رسالة تجريبية أحدث')`);
      markDirty(db);
    }
    if (phase === 'newer-unconfirmed' && name === tracking) throw new MissingUploadConfirmationError();
  }, { resolveDestination: async () => destination });
  const report = async message_id => run({ filename, trainers: [], now: new Date(wall), clock,
    config: { chatId: 7, coordinatorId: 7 },
    update: { message: { message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync' } },
    api: { async send(text) { reports.push(text); }, async upload() { assert.fail('/sync must not upload'); } },
  });
  markDirty(db);
  await exportPending(db, upload, clock);
  assert.equal(exportStatus(db, wall).lastSuccess, first);
  assert.equal(exportStatus(db, wall).pending, true);

  wall += 60_000;
  phase = 'newer-unconfirmed';
  await assert.rejects(exportPending(db, upload, clock), MissingUploadConfirmationError);
  const read = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const pending = read('export_pending');
  const receipt = read('export_archive_snapshot');
  assert.ok(receipt);
  assert.equal(read('export_archive_uploaded'), pending);
  db.close();
  db = openDb(filename);
  await report(2901);
  assert.match(reports[0], /آخر رفع مؤكّد للملفّين: 2026-12-20 13:00؛ لا يشمل الرفع المعلّق/u);
  assert.match(reports[0], /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
  assert.match(reports[0], /ملف المتابعة: لم يصل تأكيد الرفع/u);
  assert.doesNotMatch(reports[0], /13:01|رسالة تجريبية أحدث|fixture-(drive|folder)/u);
  assert.equal(exportStatus(db, wall).lastSuccess, first);
  assert.equal(read('export_archive_snapshot'), receipt);
  assert.deepEqual(calls.map(x => x.name), [archive, tracking, archive, tracking]);

  destination = { ...originalDestination, folderId: 'fixture-other-folder' };
  await assert.rejects(exportPending(db, upload, clock), /OneDrive destination changed/u);
  assert.equal(calls.length, 4);
  assert.equal(read('export_pending'), pending);
  assert.equal(exportStatus(db, wall).lastSuccess, first);

  destination = originalDestination;
  wall += 60_000;
  phase = 'newer-confirmed';
  await exportPending(db, upload, clock);
  await exportPending(db, upload, clock);
  assert.deepEqual(calls.map(x => x.name), [archive, tracking, archive, tracking, tracking]);
  assert.deepEqual(await rows(calls[3].data), await rows(calls[4].data));
  assert.equal(read('export_pending'), undefined);
  assert.equal(read('export_archive_snapshot'), undefined);
  assert.equal(exportStatus(db, wall).lastSuccess, wall);
  await report(2902);
  assert.match(reports[1], /آخر رفع مؤكّد للملفّين: 2026-12-20 13:02/u);
  assert.doesNotMatch(reports[1], /لا يشمل الرفع المعلّق|لم يصل تأكيد الرفع|بانتظار الرفع|fixture-(drive|folder)/u);
});

test('renaming a referenced trainer refreshes both workbooks without another message', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'الاسم السابق' }]);
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,trainer_id)
    VALUES(1,'1:1','2026-12-10T12:00:00Z','أرسل تقرير الحضور','a');
    INSERT INTO tasks(id,trainer_id,title) VALUES(1,'a','تقرير الحضور');`);
  const published = new Map();
  let uploads = 0;
  const upload = async (name, data) => { uploads++; published.set(name, data); };
  markDirty(db);
  await exportPending(db, upload);
  assert.equal(uploads, 2);

  loadTrainers(db, [{ id: 'a', name: 'الاسم الجديد' }]);
  await exportPending(db, upload);
  assert.equal(uploads, 4);
  for (const filename of [archive, tracking]) {
    const cells = (await rows(published.get(filename)))[1];
    assert.ok(cells.includes('الاسم الجديد'), filename);
    assert.ok(!cells.includes('الاسم السابق'), filename);
  }

  loadTrainers(db, [{ id: 'a', name: 'الاسم الجديد', alias: 'وسم جديد' }]);
  await exportPending(db, upload);
  assert.equal(uploads, 4);
});

test('tracking Excel shows a confirmed broken-link follow-up until the replacement is confirmed', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,type,trainer_id)
    VALUES(1,'fixture:1','2026-12-15T11:00:00Z','أرسل تقرير الحضور','request','a');
    INSERT INTO tasks(id,trainer_id,title,due_at)
    VALUES(1,'a','تقرير الحضور','2026-12-15T14:00:00Z');`);
  const addReply = (id, text, sentAt) => prepareReply(db, db.prepare(`INSERT INTO messages
    (id,message_key,received_at,original_at,original_text,type,trainer_id)
    VALUES(?,?,'2026-12-15T14:30:00Z',?,?,'reply','a') RETURNING *`)
    .get(id, `fixture:${id}`, sentAt, text));
  const snapshot = async () => {
    const [header, row] = await rows(await trackingWorkbook(db));
    return ['الموعد (القدس)', 'الحالة', 'آخر رد مؤكّد', 'وقت آخر رد مؤكّد (القدس)']
      .map(label => { assert.ok(header.includes(label)); return row[header.indexOf(label)] ?? null; });
  };
  const deadline = '2026-12-15 16:00:00';
  const broken = 'رفعت التقرير بس الرابط خربان';
  const replacement = 'أعدت إرسال التقرير والرابط شغّال';
  assert.equal(addReply(2, broken, '2026-12-15T13:55:00Z').outcome, 'followup');
  assert.deepEqual(await snapshot(), [deadline, 'بانتظار الرد', null, null]);
  confirmReply(db, 2, 1);
  const openRow = [deadline, 'قيد المتابعة', broken, '2026-12-15 15:55:00'];
  assert.deepEqual(await snapshot(), openRow);
  assert.equal(addReply(3, replacement, '2026-12-15T14:10:00Z').outcome, 'done');
  assert.deepEqual(await snapshot(), openRow);
  confirmReply(db, 3, 1);
  assert.deepEqual(await snapshot(), [deadline, 'أبلغ بالإنجاز', replacement, '2026-12-15 16:10:00']);
});

for (const archiveChanged of [true, false]) {
  test(`a confirmed tracking retry preserves newer edits during its send (archive ${archiveChanged ? 'changed' : 'unchanged'})`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'superseded-export-'));
    const filename = join(dir, 'tracker.sqlite');
    let db = openDb(filename);
    t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    const now = Date.parse('2026-12-17T10:00:00Z');
    loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
    db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (1,'a','تقرير تجريبي','2026-12-18T14:00:00.000Z');
      INSERT INTO messages(id,message_key,received_at,original_text,type,review,trainer_id,task_id) VALUES
      (1,'fixture:1','2026-12-17T08:00:00Z','أرسل التقرير','request','recorded','a',1);`);
    const sent = [];
    const upload = async (file, data) => { sent.push([file, data]); };
    const status = () => exportStatus(db, now);
    markDirty(db);
    await assert.rejects(exportPending(db, async (file, data) => {
      if (file === tracking) throw Error('synthetic tracking failure');
      await upload(file, data);
    }, () => now), /synthetic tracking failure/u);
    assert.equal(status().archiveUploaded, true);
    assert.equal(status().lastSuccess, null, 'the missing tracking receipt does not confirm the pair');
    await exportPending(db, async (file, data) => {
      assert.equal(file, tracking, 'a matching archive does not upload again on this retry');
      await Promise.resolve();
      db.exec("UPDATE tasks SET due_at='2026-12-19T15:00:00.000Z' WHERE id=1");
      if (archiveChanged) db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,type,review,trainer_id) VALUES
        (2,'fixture:2','2026-12-17T09:00:00Z','تحديث جديد أثناء الرفع','note','recorded','a');`);
      markDirty(db);
      await upload(file, data);
    }, () => now);
    db.close();
    db = openDb(filename);
    const { sendSyncReport } = require('../src/sync-report');
    const reports = [];
    const command = async message_id => sendSyncReport(db, [], { message_id, chat: { id: 7 } }, { month: '' },
      async text => reports.push(text), () => now + 60_000);
    await command(901);
    if (archiveChanged) assert.match(reports.at(-1), /تغيّر الأرشيف المحلي بعد آخر رفع مؤكّد للأرشيف/u);
    else assert.match(reports.at(-1), /الأرشيف المرفوع مطابق؛ ملف المتابعة بانتظار الرفع/u);
    assert.match(reports.at(-1), /آخر رفع مؤكّد للملفّين: 2026-12-17 12:00/u);
    assert.doesNotMatch(reports.at(-1), /تقرير تجريبي|أرسل التقرير|[a-f0-9]{64}/u);
    assert.deepEqual(sent.map(([file]) => file), [archive, tracking], 'status is a local read only');
    assert.equal(status().pending, true);
    assert.equal(status().archiveUploaded, !archiveChanged);
    assert.equal(status().archiveNeedsRefresh, archiveChanged);
    assert.equal(status().lastSuccess, now);
    await exportPending(db, upload, () => now + 60_000);
    await exportPending(db, upload, () => now + 60_000);
    assert.deepEqual(sent.map(([file]) => file), archiveChanged ? [archive, tracking, archive, tracking] : [archive, tracking, tracking]);

    if (archiveChanged) {
      const originalArchive = await rows(sent[0][1]);
      const updatedArchive = await rows(sent[2][1]);
      assert.deepEqual(updatedArchive.slice(0, 2), originalArchive);
      assert.equal(updatedArchive[2][1], 'تحديث جديد أثناء الرفع');
    }
    assert.ok((await rows(sent[1][1]))[1].includes('2026-12-18 16:00:00'));
    assert.ok((await rows(sent.at(-1)[1]))[1].includes('2026-12-19 17:00:00'));
    assert.equal(db.prepare("SELECT count(*) AS total FROM settings WHERE key IN ('export_archive_uploaded','export_archive_snapshot')").get().total, 0);
    assert.equal(status().pending, false);
    await command(902);
    assert.match(reports.at(-1), /آخر رفع مؤكّد للملفّين: 2026-12-17 12:01/u);
    assert.doesNotMatch(reports.at(-1), /ملف المتابعة بانتظار الرفع|تغيّر الأرشيف المحلي/u);
  });
}

test('a pre-upgrade archive receipt is reused only when timestamp cleanup leaves the workbook unchanged', async t => {
  const { sqlCalendarInstant, sqlExactInstant } = require('../src/sql-timestamps');
  for (const changed of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), 'trainer-archive-timestamp-upgrade-'));
    const filename = join(dir, 'tracker.sqlite');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const saved = openDb(filename);
    const original = changed ? '2026-12-14' : '2026-12-14T08:00:00Z';
    try {
      saved.prepare(`INSERT INTO messages(id,message_key,received_at,original_at,original_text)
        VALUES(1,'fixture:1','2026-12-14T10:00:00Z',?,'رسالة قديمة محفوظة')`).run(original);
      const oldSnapshot = archiveSnapshot({ prepare(sql) {
        for (const column of ['m.received_at', 'm.original_at']) {
          const current = sqlExactInstant(column);
          assert.ok(sql.includes(current));
          sql = sql.replace(current, sqlCalendarInstant(column));
        }
        return saved.prepare(sql);
      } });
      assert.equal((await rows(await oldSnapshot.workbook()))[1][3], changed ? '2026-12-14 02:00:00' : '2026-12-14 10:00:00');
      markDirty(saved);
      saved.exec("INSERT INTO settings(key,value) VALUES('export_archive_uploaded','1')");
      saved.prepare("INSERT INTO settings(key,value) VALUES('export_archive_snapshot',?)").run(`1:${oldSnapshot.hash}`);
    } finally { saved.close(); }
    const db = openDb(filename);
    try {
      const status = exportStatus(db);
      assert.equal(status.archiveNeedsRefresh, changed);
      assert.equal(status.archiveUploaded, !changed);
      const attempts = [];
      const upload = async (name, bytes) => {
        attempts.push(name);
        if (name === archive) {
          const sheet = await rows(bytes);
          assert.equal(sheet[1][1], 'رسالة قديمة محفوظة');
          assert.equal(sheet[1][3] ?? null, null);
        }
      };
      await exportPending(db, upload);
      await exportPending(db, upload);
      assert.deepEqual(attempts, changed ? [archive, tracking] : [tracking]);
      assert.equal(exportStatus(db).pending, false);
      assert.equal(db.prepare('SELECT original_at FROM messages WHERE id=1').get().original_at, original);
    } finally { db.close(); }
  }
});

test('a partial OneDrive export stays in its original drive and folder across retries and restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-destination-'));
  const path = join(dir, 'state.sqlite');
  let db = openDb(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const initial = { driveId: 'test-drive-A', folderId: 'test-folder-1' };
  const calls = [];
  let destination = initial;
  let denyTracking = true;
  const upload = Object.assign(async (name, data, pinned) => {
    calls.push([name, pinned]);
    if (denyTracking && name === tracking) throw new ProviderRequestError('OneDrive upload', 403);
  }, { resolveDestination: async () => destination });
  markDirty(db);
  await assert.rejects(exportPending(db, upload), /HTTP 403/u);
  assert.deepEqual(calls.splice(0), [[archive, initial], [tracking, initial]]);
  db.close();
  db = openDb(path);
  denyTracking = false;
  for (const changed of [{ ...initial, driveId: 'test-drive-B' }, { ...initial, folderId: 'test-folder-2' }]) {
    destination = changed;
    await assert.rejects(exportPending(db, upload), /OneDrive destination changed/u);
    assert.deepEqual(calls, []);
    assert.equal(exportStatus(db).pending, true);
    assert.equal(exportStatus(db).destinationIssue, 'changed');
    assert.equal(exportStatus(db).lastSuccess, null);
  }
  destination = initial;
  await exportPending(db, upload);
  assert.deepEqual(calls, [[tracking, initial]]);
  assert.equal(exportStatus(db).pending, false);
  assert.equal(exportStatus(db).destinationIssue, null);
  assert.notEqual(exportStatus(db).lastSuccess, null);
});

test('an unreadable or contradictory last confirmed OneDrive destination holds the next queue before lookup', async t => {
  const db = openDb();
  t.after(() => db.close());
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
  const last = 'export_onedrive_last_destination';
  const original = { driveId: 'fixture-drive', folderId: 'fixture-folder' };
  let calls = 0;
  const upload = Object.assign(async () => { calls++; }, {
    async resolveDestination() { calls++; return original; },
  });
  save.run(last, 'unreadable private destination');
  assert.equal(exportStatus(db).destinationBindingUnreadable, true);
  markDirty(db);
  await assert.rejects(exportPending(db, upload), /OneDrive destination could not be verified/u);
  assert.equal(calls, 0);
  save.run(last, JSON.stringify(original));
  save.run('export_onedrive_destination', JSON.stringify({ ...original, folderId: 'other-fixture-folder' }));
  await assert.rejects(exportPending(db, upload), /OneDrive destination could not be verified/u);
  assert.equal(calls, 0);
  assert.equal(exportStatus(db).destinationBindingUnreadable, true);
  assert.equal(exportStatus(db).destinationBindingConflict, true);
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(last).value, JSON.stringify(original));
});

test('OneDrive status distinguishes an unreadable saved destination from a new unbound queue', t => {
  const db = openDb();
  t.after(() => db.close());
  markDirty(db);
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
  assert.equal(exportStatus(db).destinationBindingUnreadable, false);
  save.run('export_onedrive_destination', '{"driveId":"fixture-drive","folderId":"fixture-folder"}');
  assert.equal(exportStatus(db).destinationBindingUnreadable, false);
  save.run('export_onedrive_destination', 'synthetic unreadable pin');
  const before = db.prepare('SELECT key,value FROM settings ORDER BY key').all();
  assert.equal(exportStatus(db).destinationBindingUnreadable, true);
  assert.deepEqual(db.prepare('SELECT key,value FROM settings ORDER BY key').all(), before);
  save.run('export_pending', 'malformed queue');
  assert.equal(exportStatus(db).destinationBindingUnreadable, false, 'an unreadable queue has its own diagnostic');
  assert.equal(exportStatus(db).destinationBindingOrphaned, false);
  db.exec("DELETE FROM settings WHERE key='export_pending'");
  const idle = exportStatus(db);
  assert.equal(idle.pending, false);
  assert.equal(idle.destinationBindingOrphaned, true, 'the pin exists but cannot be associated with a pending upload');
  assert.equal(idle.destinationBindingUnreadable, false);
  db.exec("DELETE FROM settings WHERE key='export_onedrive_destination'");
  assert.equal(exportStatus(db).destinationBindingOrphaned, false);
});

test('an unbound partial OneDrive export cannot claim the current folder as its original destination', async t => {
  const db = openDb();
  t.after(() => db.close());
  markDirty(db);
  await assert.rejects(exportPending(db, async name => {
    if (name === tracking) throw new ProviderRequestError('OneDrive upload', 403);
  }), /HTTP 403/u);
  const upload = Object.assign(async () => assert.fail('cannot upload either workbook'),
    { resolveDestination: async () => assert.fail('a prior unbound partial needs review, not automatic binding') });
  await assert.rejects(exportPending(db, upload), /OneDrive destination was not recorded/u);
  assert.equal(exportStatus(db).pending, true);
  assert.equal(exportStatus(db).destinationIssue, 'legacy');
  assert.equal(exportStatus(db).lastSuccess, null);
});

test('even an archive PUT with lost confirmation pins the pending OneDrive folder', async t => {
  const db = openDb();
  t.after(() => db.close());
  let folder = 'original-folder', lost = true;
  const writes = [];
  const upload = Object.assign(async (name, data, destination) => {
    writes.push([name, destination.folderId]);
    if (lost) throw new MissingUploadConfirmationError();
  }, { resolveDestination: async () => ({ driveId: 'fixture-drive', folderId: folder }) });
  markDirty(db);
  await assert.rejects(exportPending(db, upload), /missing or invalid confirmation/u);
  assert.equal(exportStatus(db).archiveUploaded, false);
  // A changed local snapshot must not allow a different destination to take over.
  markDirty(db);
  folder = 'different-folder';
  lost = false;
  await assert.rejects(exportPending(db, upload), /OneDrive destination changed/u);
  assert.deepEqual(writes, [[archive, 'original-folder']]);
  assert.equal(exportStatus(db).pending, true);
  assert.equal(exportStatus(db).lastSuccess, null);
  folder = 'original-folder';
  await exportPending(db, upload);
  assert.deepEqual(writes, [[archive, folder], [archive, folder], [tracking, folder]]);
});
