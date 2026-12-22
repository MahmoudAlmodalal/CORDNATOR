'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openDb, loadTrainers, initSchema } = require('../src/db');
const { archive } = require('../src/archive');
const { archiveWorkbook, archiveFingerprint, archiveSnapshot } = require('../src/archive-export');
const { handleUpdate } = require('../src/bot');

test('whole archive keeps original content and pending records on successive exports', async (t) => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  const forward = {
    chat: { id: 99 }, message_id: 1, date: Date.UTC(2026, 0, 1, 10) / 1000,
    caption: '=SUM(1,2)\n  كما ورد  ', forward_origin: { type: 'hidden_user' },
  };
  const read = async () => {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await archiveWorkbook(db));
    return book.getWorksheet('أرشيف الرسائل');
  };

  archive(db, forward);
  const first = await read();
  assert.equal(first.rowCount, 2);
  assert.ok(first.getRow(1).values.includes('وقت التحويل (القدس)'));
  const cells = first.getRow(2).values;
  assert.ok(cells.includes(forward.caption));
  assert.ok(cells.includes('2026-01-01 12:00:00'));
  assert.ok(cells.includes('بانتظار تحديد المدرب'));

  archive(db, { ...forward, message_id: 2, text: 'تم الإرسال', forward_origin: {
    type: 'user', date: Date.UTC(2025, 6, 1, 10) / 1000, sender_user: { id: 9 },
  } });
  db.prepare("UPDATE messages SET trainer_id='a', type='reply' WHERE id=2").run();
  archive(db, forward);
  const latest = await read();
  assert.equal(latest.rowCount, 3);
  const reply = latest.getRow(3).values;
  for (const value of ['99:2', 'تم الإرسال', '2025-07-01 13:00:00', 'أحمد', 'رد', 'بانتظار التأكيد']) {
    assert.ok(reply.includes(value), value);
  }
});

test('the archive has the exact local message number to open a pending card without confirming it', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'مدرّب تجريبي' }]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title) VALUES(19,'a','تقرير الحضور');
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id,candidate_id,card_id) VALUES
      (19,'7:7000','أرسل تقرير الحضور','2026-12-14T10:00:00Z','request','recorded','a',19,NULL,119),
      (42,'7:7001','رفعت تقرير الحضور','2026-12-14T10:01:00Z','reply','pending','a',NULL,19,142),
      (43,'7:7002','أرسل التقرير الجديد','2026-12-14T10:02:00Z','request','pending',NULL,NULL,NULL,143),
      (7001,'7:7003','ملاحظة لا علاقة لها','2026-12-14T10:03:00Z','note','recorded','a',NULL,NULL,144);`);
  const exported = archiveSnapshot(db);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await exported.workbook());
  const sheet = book.getWorksheet('أرشيف الرسائل');
  assert.deepEqual(sheet.getRow(1).values.slice(1), [
    'معرّف الرسالة', 'النص الأصلي أو تعليق المرفق', 'وقت التحويل (القدس)', 'وقت الرسالة الأصلية (القدس)',
    'المدرب', 'نوع الرسالة', 'حالة المراجعة', 'رقم التكليف المرتبط', 'رقم الرسالة في البوت',
  ]);
  assert.equal(sheet.getCell('H2').value, 19);
  assert.equal(sheet.getCell('A3').value, '7:7001');
  assert.equal(sheet.getCell('H3').value, null);
  assert.equal(sheet.getCell('I3').value, 42);
  assert.equal(sheet.getCell('I4').value, 43);

  const opened = [], sent = [];
  const api = { async card(id, card) { opened.push({ id, text: card.text }); return id; }, async send(text) { sent.push(text); } };
  const command = (id, text) => handleUpdate(db, { message: { message_id: id, text,
    chat: { id: 7, type: 'private' }, from: { id: 7 } } }, { chatId: 7, coordinatorId: 7 }, api);
  await command(7100, '/review ٧٠٠١');
  assert.match(sent.at(-1), /لم أجد ردًّا/u);
  assert.deepEqual(opened, []);
  await command(7101, `/review ${sheet.getCell('I3').value}`);
  await command(7102, `/intake ${sheet.getCell('I4').value}`);
  assert.deepEqual(opened.map(card => card.id), [142, 143]);
  assert.match(opened[0].text, /رفعت تقرير الحضور/u);
  assert.match(opened[1].text, /أرسل التقرير الجديد/u);
  assert.deepEqual({ ...db.prepare('SELECT review, task_id FROM messages WHERE id=42').get() }, { review: 'pending', task_id: null });
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=19').get().status, 'waiting');
  assert.equal(archiveSnapshot(db).hash, exported.hash, 'opening the card leaves the exported cells unchanged');
  db.prepare('UPDATE messages SET id=44 WHERE id=42').run();
  assert.notEqual(archiveSnapshot(db).hash, exported.hash, 'the numeric reference belongs to the archive fingerprint');
});

test('archive distinguishes an unrecorded request with an existing task from new intake', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title) VALUES (10,'a','تقرير تجريبي');
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id) VALUES
      (10,'7:10','طلب مرتبط غير مسجّل','2027-01-01T10:00:00Z','request','pending','a',NULL),
      (11,'7:11','طلب جديد','2027-01-01T10:00:00Z','request','pending','a',NULL);`);
  const rows = () => ({
    messages: db.prepare('SELECT * FROM messages ORDER BY id').all(),
    tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
  });
  async function cells(snapshot) {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await snapshot.workbook());
    const sheet = book.getWorksheet('أرشيف الرسائل');
    return [2, 3].map(row => [7, 8, 9].map(column => sheet.getCell(row, column).value));
  }
  const original = rows();
  const snapshot = archiveSnapshot(db);
  assert.deepEqual(await cells(snapshot), [
    ['رابط التكليف يحتاج مراجعة', null, 10],
    ['بانتظار المراجعة', null, 11],
  ]);
  assert.deepEqual(rows(), original);
  assert.equal(archiveFingerprint(db), snapshot.hash);

  db.exec("UPDATE messages SET review='recorded',task_id=id WHERE id=10");
  const repaired = rows();
  const corrected = archiveSnapshot(db);
  assert.deepEqual(await cells(corrected), [
    ['مسجّل', 10, 10],
    ['بانتظار المراجعة', null, 11],
  ]);
  assert.notEqual(corrected.hash, snapshot.hash);
  assert.deepEqual(rows(), repaired);
  assert.deepEqual(repaired.tasks, original.tasks);
});

test('archive warns instead of exporting missing or mismatched saved task links', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'سامي' }]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title) VALUES (10,'a','تقرير تجريبي'),(20,'b','عرض تجريبي');
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id) VALUES
      (10,'7:10','طلب التقرير','2027-01-01T10:00:00Z','request','recorded','a',10),
      (11,'7:11','رد مطابق','2027-01-01T10:00:00Z','reply','confirmed','a',10),
      (12,'7:12','رد مرتبط بمدرّب آخر','2027-01-01T10:00:00Z','reply','confirmed','a',20),
      (13,'7:13','رد مرتبط بتكليف مفقود','2027-01-01T10:00:00Z','reply','confirmed','a',99),
      (14,'7:14','رد مؤكد بلا رابط','2027-01-01T10:00:00Z','reply','confirmed','a',NULL),
      (15,'7:15','طلب مرتبط برقم آخر','2027-01-01T10:00:00Z','request','recorded','a',10),
      (16,'7:16','رد بانتظار التأكيد','2027-01-01T10:00:00Z','reply','pending','a',NULL);`);
  const rows = () => db.prepare('SELECT * FROM messages ORDER BY id').all();
  const original = rows();
  const snapshot = archiveSnapshot(db);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await snapshot.workbook());
  const sheet = book.getWorksheet('أرشيف الرسائل');
  assert.equal(sheet.getCell('H2').value, 10);
  assert.equal(sheet.getCell('H3').value, 10);
  assert.equal(sheet.getCell('G3').value, 'مؤكد');
  for (const [row, id] of [[4, 12], [5, 13], [6, 14], [7, 15]]) {
    assert.equal(sheet.getCell(row, 7).value, 'رابط التكليف يحتاج مراجعة');
    assert.equal(sheet.getCell(row, 8).value, null);
    assert.equal(sheet.getCell(row, 9).value, id);
    assert.equal(sheet.getCell(row, 2).value, original.find(m => m.id === id).original_text);
  }
  assert.equal(sheet.getCell('G8').value, 'بانتظار التأكيد');
  assert.equal(sheet.getCell('H8').value, null);
  assert.deepEqual(rows(), original, 'the workbook does not repair or rewrite records');
  assert.equal(archiveFingerprint(db), snapshot.hash);
  db.prepare('UPDATE messages SET task_id=10 WHERE id=12').run();
  assert.notEqual(archiveFingerprint(db), snapshot.hash, 'repairing a link changes the exported cells');
});

test('a malformed historical date does not block the remaining archive export', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_at,original_text) VALUES
    (1,'1:1','2026-01-01T10:00:00Z','invalid-fixture-date','نص يبقى في الأرشيف'),
    (2,'1:2','2026-01-01T11:00:00Z','2026-01-01T10:30:00Z','سجل آخر');`);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await archiveWorkbook(db));
  const sheet = book.getWorksheet('أرشيف الرسائل');
  assert.equal(sheet.getCell(2, 2).value, 'نص يبقى في الأرشيف');
  assert.equal(sheet.getCell(2, 4).value, null);
  assert.equal(sheet.getCell(3, 4).value, '2026-01-01 12:30:00');
});

test('archive ordering uses actual forwarding time and keeps unreadable dates blank', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_at,original_text) VALUES
    (1,'1:1','2026-01-01T20:00:00-04:00',NULL,'وصل لاحقًا'),
    (2,'1:2','2026-01-02T00:30:00+02:00','2026-02-30T13:00:00Z','وصل أولًا'),
    (3,'1:3','2026-01-01T22:30:00Z',NULL,'نفس وقت التحويل'),
    (4,'1:4','2026-02-30T12:00:00Z',NULL,'لا يُسقط من الأرشيف'),
    (5,'1:5','2026-01-01','2026-01-01T14:00:00','يبقى النص دون وقت'),
    (6,'1:6','2026-01-01T10:00:00','2026-01-01','ساعة دون توقيت');`);
  const { sqlCalendarInstant } = require('../src/sql-timestamps');
  const old = sqlCalendarInstant('received_at');
  db.exec(`DROP INDEX archive_by_received_v2;
    CREATE INDEX archive_by_received ON messages((${old}) IS NULL,${old},id);`);
  initSchema(db);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='archive_by_received'").get(), undefined);
  let select;
  const fingerprint = archiveFingerprint({ prepare(sql) { select = sql; return db.prepare(sql); } });
  const executionPlan = db.prepare('EXPLAIN QUERY PLAN ' + select).all().map(row => row.detail).join('\n');
  assert.match(executionPlan, /USING INDEX archive_by_received_v2/u);
  assert.doesNotMatch(executionPlan, /USE TEMP B-TREE FOR ORDER BY/u);
  db.exec('DROP INDEX archive_by_received_v2');
  assert.equal(archiveFingerprint(db), fingerprint, 'the indexed scan must keep the legacy fingerprint');
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await archiveWorkbook(db));
  const sheet = book.getWorksheet('أرشيف الرسائل');
  assert.deepEqual([2, 3, 4, 5].map(row => sheet.getCell(row, 1).value), ['1:2', '1:3', '1:1', '1:4']);
  assert.deepEqual([2, 3, 4, 5].map(row => sheet.getCell(row, 3).value), [
    '2026-01-02 00:30:00', '2026-01-02 00:30:00', '2026-01-02 02:00:00', null,
  ]);
  assert.equal(sheet.getCell(2, 4).value, null);
  assert.equal(sheet.getCell(5, 2).value, 'لا يُسقط من الأرشيف');
  assert.deepEqual([6, 7].map(row => sheet.getCell(row, 2).value), ['يبقى النص دون وقت', 'ساعة دون توقيت']);
  for (const row of [6, 7]) for (const col of [3, 4]) assert.equal(sheet.getCell(row, col).value, null);
  assert.equal(db.prepare('SELECT received_at FROM messages WHERE id=5').get().received_at, '2026-01-01');
});

test('a captionless forwarded document keeps its archive row and intake number after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'captionless-archive-'));
  const filename = join(dir, 'tracker.sqlite');
  let db = openDb(filename);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  loadTrainers(db, [{ id: 'a', name: 'مدرّب تجريبي', telegram_id: 42 }]);
  const chat = { id: 7, type: 'private' };
  const forwarded = { chat, from: { id: 7 }, message_id: 41, date: Date.UTC(2026, 11, 18, 8) / 1000,
    document: { file_id: 'synthetic-private-file', file_name: 'synthetic-private-name.pdf' },
    forward_origin: { type: 'user', sender_user: { id: 42 }, date: Date.UTC(2026, 11, 18, 7) / 1000 } };
  const cards = [];
  const api = { async card(id, value) { cards.push(value.text); return id ?? cards.length + 500; }, async send() {} };
  const visit = message => handleUpdate(db, { message }, { chatId: 7, coordinatorId: 7 }, api);
  const caption = '  ملاحظة كما وردت\nبدون تعديل  ';
  await visit(forwarded);
  await visit({ ...forwarded, message_id: 42, date: forwarded.date + 60, caption });
  db.close();
  db = openDb(filename);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await archiveWorkbook(db));
  const sheet = book.getWorksheet('أرشيف الرسائل');
  assert.equal(sheet.rowCount, 3);
  assert.equal(sheet.getCell('A2').value, '7:41');
  assert.equal(sheet.getCell('B2').value ?? '', '');
  assert.equal(sheet.getCell('C2').value, '2026-12-18 10:00:00');
  assert.equal(sheet.getCell('H2').value, null);
  assert.equal(sheet.getCell('I2').value, 41);
  assert.equal(sheet.getCell('B3').value, caption);
  assert.doesNotMatch(JSON.stringify(sheet.getSheetValues()), /synthetic-private/u);
  await visit({ chat, from: { id: 7 }, message_id: 51, text: `/intake ${sheet.getCell('I2').value}` });
  assert.match(cards.at(-1), /رسالة #41[^\n]+\nلا يوجد نصّ أو تعليق محفوظ/u);
  assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 0);
  assert.deepEqual({ ...db.prepare('SELECT type,review,task_id,original_text FROM messages WHERE id=41').get() },
    { type: 'unknown', review: 'pending', task_id: null, original_text: '' });
});

test('captionless forwarded photos, videos and audio are kept in intake without media details', async t => {
  const db = openDb();
  t.after(() => db.close());
  const chat = { id: 7, type: 'private' };
  const base = { chat, from: { id: 7 }, date: 1767258000,
    forward_origin: { type: 'user', sender_user: { id: 42 }, date: 1767254400 } };
  const photo = [{ file_id: 'synthetic-photo-small' }, { file_id: 'synthetic-photo-large' }];
  const video = { file_id: 'synthetic-video-id', file_name: 'تم التسليم.mp4' };
  const cards = [];
  const api = { async card(id, card) { cards.push(card.text); return id ?? cards.length + 700; } };
  const visit = message => handleUpdate(db, { message }, { chatId: 7, coordinatorId: 7 }, api);
  await visit({ ...base, message_id: 1, photo });
  await visit({ ...base, message_id: 2, video, caption: '' });
  await visit({ ...base, message_id: 3, photo: [{ file_id: ' ' }, null] });
  await visit({ ...base, message_id: 4, video: {} });
  await visit({ ...base, message_id: 5, photo, forward_origin: undefined });
  await visit({ ...base, message_id: 6, photo, caption: '  وصف الصورة كما ورد  ' });
  await visit({ ...base, message_id: 7, voice: { file_id: 'synthetic-voice-id', duration: 23 } });
  await visit({ ...base, message_id: 8, audio: { file_id: 'synthetic-audio-id', file_name: 'تم التسليم.ogg', title: 'اسم التسجيل التجريبي' }, caption: '' });
  await visit({ ...base, message_id: 9, voice: { file_id: ' ' } });
  await visit({ ...base, message_id: 10, audio: { file_id: 'synthetic-unforwarded-audio' }, forward_origin: undefined });
  const rows = db.prepare('SELECT id,original_text,type,review,task_id FROM messages ORDER BY id').all();
  assert.deepEqual(rows.map(row => ({ ...row })), [
    { id: 1, original_text: '', type: 'unknown', review: 'pending', task_id: null },
    { id: 2, original_text: '', type: 'unknown', review: 'pending', task_id: null },
    { id: 6, original_text: '  وصف الصورة كما ورد  ', type: 'unknown', review: 'pending', task_id: null },
    { id: 7, original_text: '', type: 'unknown', review: 'pending', task_id: null },
    { id: 8, original_text: '', type: 'unknown', review: 'pending', task_id: null },
  ]);
  assert.equal(cards.length, 5);
  assert.ok([cards[0], cards[1], cards[3], cards[4]].every(text => /لا يوجد نصّ أو تعليق محفوظ/u.test(text)));
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await archiveWorkbook(db));
  const sheet = book.getWorksheet('أرشيف الرسائل');
  assert.deepEqual([2, 3, 4, 5, 6].map(row => sheet.getCell(row, 9).value), [1, 2, 6, 7, 8]);
  assert.ok([5, 6].every(row => [null, ''].includes(sheet.getCell(row, 2).value)));
  assert.doesNotMatch(JSON.stringify(sheet.getSheetValues()), /synthetic-|تم التسليم\.(?:mp4|ogg)|اسم التسجيل التجريبي/u);
  assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 0);
});

for (const [kind, field] of [['circular video', 'video_note'], ['animation', 'animation']]) test(
  `a forwarded ${kind} gets one intake card without storing media details`, async t => {
  const { sendOpenTasks, parsePendingRequest } = require('../src/summary');
  const db = openDb();
  t.after(() => db.close());
  const chat = { id: 7, type: 'private' }, date = Date.parse('2026-01-15T12:00:00Z') / 1000;
  const media = { chat, from: { id: 7 }, message_id: 21, date,
    forward_origin: { type: 'user', sender_user: { id: 42 }, date },
    [field]: { file_id: 'private-media-fixture', file_name: 'private-animation-name.gif', length: 240, duration: 8 } };
  const cards = [];
  const api = { async card(id, card) { cards.push(card.text); return id ?? 900 + cards.length; } };
  const accept = message => handleUpdate(db, { message }, { chatId: 7, coordinatorId: 7 }, api);
  await accept({ ...media, message_id: 22, from: { id: 8 } });
  await accept({ ...media, message_id: 23, [field]: { file_id: ' ' } });
  await accept({ ...media, message_id: 24, forward_origin: undefined });
  assert.deepEqual(cards, []);
  await accept(media);
  await accept(media);
  assert.equal(cards.length, 1);
  assert.match(cards[0], /رسالة #21[^]*لا يوجد نصّ أو تعليق محفوظ/u);
  assert.doesNotMatch(cards[0], /private-media-fixture|private-animation-name|تأكيد الربط/u);
  assert.deepEqual(db.prepare('SELECT id,original_text,type,review,task_id FROM messages').all().map(row => ({ ...row })), [
    { id: 21, original_text: '', type: 'unknown', review: 'pending', task_id: null },
  ]);
  await accept({ ...media, message_id: 26, ...(field === 'animation' ? { caption: 'وصف داخلي للتجربة لا يظهر في القائمة' }
    : { [field]: undefined, text: 'وصف داخلي للتجربة لا يظهر في القائمة' }) });
  const snapshot = () => db.prepare('SELECT * FROM messages ORDER BY id').all();
  const before = snapshot();
  for (const [i, text] of ['/pending فرز', '/pending فرز بلا مدرب'].entries()) {
    const reports = [];
    const request = { message_id: 27 + i, chat, text };
    await sendOpenTasks(db, new Date(date * 1000), request, parsePendingRequest(request), async message => { reports.push(message); });
    const report = reports.join('\n');
    assert.match(report, /\/intake 21/u);
    assert.match(report, /رسالة #21[^\n]*بلا نصّ أو تعليق محفوظ/u);
    assert.match(report, /رسالة #26/u);
    assert.doesNotMatch(report, /رسالة #26[^\n]*بلا نصّ أو تعليق محفوظ|وصف داخلي للتجربة|private-media-fixture|private-animation-name/u);
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(cards.length, 2);
  assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 0);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await archiveWorkbook(db));
  const sheet = book.getWorksheet('أرشيف الرسائل');
  assert.equal(sheet.getCell(2, 9).value, 21);
  assert.ok([null, ''].includes(sheet.getCell(2, 2).value));
  assert.equal(sheet.getCell(3, 2).value, 'وصف داخلي للتجربة لا يظهر في القائمة');
  assert.doesNotMatch(JSON.stringify(sheet.getSheetValues()), /private-media-fixture|private-animation-name/u);
});

test('a mixed forwarded album keeps separate cards and never borrows a sibling caption', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'مدرّب تجريبي', telegram_id: 42 }]);
  const chat = { id: 7, type: 'private' };
  const date = Date.UTC(2026, 11, 18, 8) / 1000;
  const base = { chat, from: { id: 7 }, date, media_group_id: 'synthetic-album',
    forward_origin: { type: 'user', sender_user: { id: 42 }, date } };
  const sent = new Map();
  let created = 0;
  const api = {
    async card(id, card) { const key = id ?? 800 + ++created; sent.set(key, card); return key; },
    async answer() {},
  };
  const visit = update => handleUpdate(db, update, { chatId: 7, coordinatorId: 7 }, api, new Date(date * 1000));
  await visit({ message: { ...base, media_group_id: undefined, message_id: 1,
    text: 'أرسل تقرير الحضور بتاريخ 2026-12-19 الساعة ١٦:٠٠' } });
  const caption = 'تم إرسال التقرير';
  const withCaption = { ...base, message_id: 41, caption, photo: [{ file_id: 'synthetic-photo' }] };
  const blank = { ...base, message_id: 42, video: { file_id: 'synthetic-video' } };
  await visit({ message: blank });
  await visit({ message: withCaption });
  await visit({ message: withCaption });
  await visit({ message: blank });
  assert.equal(created, 3);
  const status = () => db.prepare('SELECT status FROM tasks WHERE id=1').get().status;
  assert.equal(status(), 'waiting');
  assert.match(sent.get(802).text, /لا يوجد نصّ أو تعليق محفوظ/u);
  assert.doesNotMatch(sent.get(802).text, /تم إرسال التقرير|تأكيد الربط/u);
  const captionedCard = sent.get(803);
  assert.match(captionedCard.text, /بانتظار التأكيد/u);

  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await archiveWorkbook(db));
  const sheet = book.getWorksheet('أرشيف الرسائل');
  assert.deepEqual([2, 3, 4].map(row => sheet.getCell(row, 9).value), [1, 41, 42]);
  assert.equal(sheet.getCell('B3').value, caption);
  assert.equal(sheet.getCell('B4').value ?? '', '');
  assert.doesNotMatch(JSON.stringify(sheet.getSheetValues()), /synthetic-/u);
  const button = captionedCard.reply_markup.inline_keyboard.flat().find(option => option.text.includes('تأكيد الربط'));
  assert.ok(button);
  await visit({ callback_query: { id: 'synthetic-confirmation', from: { id: 7 },
    data: button.callback_data, message: { chat, message_id: 803 } } });
  assert.equal(status(), 'done');
  assert.deepEqual({ ...db.prepare('SELECT type,review,task_id FROM messages WHERE id=42').get() },
    { type: 'unknown', review: 'pending', task_id: null });
});
