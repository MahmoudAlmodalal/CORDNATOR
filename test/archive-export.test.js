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
