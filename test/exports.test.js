'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { openDb, loadTrainers } = require('../src/db');
const { confirmReply } = require('../src/replies');
const { stageCorrection, commitCorrection } = require('../src/corrections');
const { markDirty, exportPending } = require('../src/exports');

const archive = 'أرشيف الرسائل.xlsx';
const tracking = 'متابعة التكليفات.xlsx';

async function rows(file) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(file);
  return workbook.worksheets[0].getSheetValues().filter(Boolean).map(row => row.slice(1));
}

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
  db.exec(`INSERT INTO tasks(id,trainer_id,title) VALUES
    (1,'a','تقرير الحضور'),(2,'a','تقرير الغياب')`);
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
});

test('a change during an upload remains eligible for the next export', async t => {
  const db = openDb();
  t.after(() => db.close());
  const published = [];
  markDirty(db);
  await exportPending(db, async (file, data) => {
    if (file === archive) {
      db.exec(`INSERT INTO messages(id,message_key,received_at,original_text)
        VALUES(5,'1:5','2026-12-10T12:00:00Z','ملاحظة جديدة')`);
      markDirty(db);
    }
    published.push([file, data]);
  });
  await exportPending(db, async (file, data) => { published.push([file, data]); });
  assert.deepEqual(published.map(([file]) => file), [archive, tracking, archive, tracking]);
  assert.equal((await rows(published[0][1])).length, 1);
  assert.ok((await rows(published[2][1])).some(row => row.includes('ملاحظة جديدة')));
});
