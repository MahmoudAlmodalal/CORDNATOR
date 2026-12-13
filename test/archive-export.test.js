'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { openDb, loadTrainers } = require('../src/db');
const { archive } = require('../src/archive');
const { archiveWorkbook } = require('../src/archive-export');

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
    (4,'1:4','2026-02-30T12:00:00Z',NULL,'لا يُسقط من الأرشيف');`);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await archiveWorkbook(db));
  const sheet = book.getWorksheet('أرشيف الرسائل');
  assert.deepEqual([2, 3, 4, 5].map(row => sheet.getCell(row, 1).value), ['1:2', '1:3', '1:1', '1:4']);
  assert.deepEqual([2, 3, 4, 5].map(row => sheet.getCell(row, 3).value), [
    '2026-01-02 00:30:00', '2026-01-02 00:30:00', '2026-01-02 02:00:00', null,
  ]);
  assert.equal(sheet.getCell(2, 4).value, null);
  assert.equal(sheet.getCell(5, 2).value, 'لا يُسقط من الأرشيف');
});
