'use strict';
const { createHash } = require('node:crypto');
const { types } = require('./labels');
const { sqlInstant, instantMillis } = require('./sql-timestamps');

const jerusalem = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function localTimestamp(iso) {
  const timestamp = typeof iso === 'string' ? Date.parse(iso) : (typeof iso === 'number' ? iso : NaN);
  return Number.isFinite(timestamp) ? jerusalem.format(timestamp) : null;
}

async function writeWorkbook(sheetName, columns, rows) {
  const { default: writeExcelFile } = await import('write-excel-file/universal');
  const header = columns.map(column => ({ value: column.header, fontWeight: 'bold' }));
  const values = rows.map(row => rowValues(columns, row));
  const blob = await writeExcelFile([header, ...values], {
    sheet: sheetName,
    rightToLeft: true,
    stickyRowsCount: 1,
    columns: columns.map(column => ({ width: column.width })),
  }).toBlob();
  return Buffer.from(await blob.arrayBuffer());
}

const rowValues = (columns, row) => columns.map(column => row[column.key] ?? null);

const archiveColumns = [
  { header: 'معرّف الرسالة', key: 'message_key', width: 23 },
  { header: 'النص الأصلي أو تعليق المرفق', key: 'original_text', width: 65 },
  { header: 'وقت التحويل (القدس)', key: 'received_at', width: 23 },
  { header: 'وقت الرسالة الأصلية (القدس)', key: 'original_at', width: 25 },
  { header: 'المدرب', key: 'trainer_name', width: 23 },
  { header: 'نوع الرسالة', key: 'type', width: 16 },
  { header: 'حالة المراجعة', key: 'review', width: 25 },
  { header: 'رقم التكليف المرتبط', key: 'task_id', width: 20 },
  { header: 'رقم الرسالة في البوت', key: 'id', width: 23 },
];

function reviewLabel(message) {
  if (message.review === 'confirmed') return 'مؤكد';
  if (message.review === 'recorded') return 'مسجّل';
  if (message.review === 'excluded') return 'خارج المراجعة · دون ربط';
  if (!message.trainer_id) return 'بانتظار تحديد المدرب';
  if (message.type === 'reply') return 'بانتظار التأكيد';
  return 'بانتظار المراجعة';
}

function archiveRows(db) {
  const messages = db.prepare(`SELECT m.*, t.name AS trainer_name,
    ${sqlInstant('m.received_at', { validateDay: true })} AS received_instant,
    ${sqlInstant('m.original_at', { validateDay: true })} AS original_instant
    FROM messages m LEFT JOIN trainers t ON t.id=m.trainer_id
    ORDER BY received_instant IS NULL, received_instant, m.id`).all();
  return messages.map(message => ({
    ...message,
    received_at: localTimestamp(instantMillis(message.received_instant)),
    original_at: localTimestamp(instantMillis(message.original_instant)),
    type: types[message.type],
    review: reviewLabel(message),
  }));
}

function archiveWorkbook(db) {
  return writeWorkbook('أرشيف الرسائل', archiveColumns, archiveRows(db));
}

function archiveSnapshot(db) {
  const rows = archiveRows(db);
  // The XLSX container contains timestamps. Fingerprint the exported cells,
  // not the ZIP bytes, so an unchanged snapshot survives a retry.
  const hash = createHash('sha256').update(JSON.stringify(archiveColumns));
  for (const row of rows) hash.update(JSON.stringify(rowValues(archiveColumns, row)));
  return { hash: hash.digest('hex'), workbook: () => writeWorkbook('أرشيف الرسائل', archiveColumns, rows) };
}

module.exports = { archiveWorkbook, archiveSnapshot, writeWorkbook, localTimestamp };
