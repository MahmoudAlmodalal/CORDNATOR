'use strict';
const { createHash } = require('node:crypto');
const { types } = require('./labels');
const { brokenRequestCardLink } = require('./archive');
const { confirmedLink } = require('./replies');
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
  // Consume SQLite cursors before loading the writer or yielding control.
  const values = [columns.map(column => ({ value: column.header, fontWeight: 'bold' }))];
  for (const row of rows) values.push(rowValues(columns, row));
  const { default: writeExcelFile } = await import('write-excel-file/universal');
  const blob = await writeExcelFile(values, {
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
  const confirmedReply = message.type === 'reply' && message.review === 'confirmed';
  if (message.broken_request || ((confirmedReply || message.task_id != null) && message.linked_task_id == null)) {
    return 'رابط التكليف يحتاج مراجعة';
  }
  if (message.review === 'confirmed') return 'مؤكد';
  if (message.review === 'recorded') return 'مسجّل';
  if (message.review === 'excluded') return 'خارج المراجعة · دون ربط';
  if (!message.trainer_id) return 'بانتظار تحديد المدرب';
  if (message.type === 'reply') return 'بانتظار التأكيد';
  return 'بانتظار المراجعة';
}

function* archiveRows(db) {
  const select = db.prepare(`SELECT m.id, m.message_key, m.original_text, m.trainer_id, m.type, m.review, m.task_id,
    t.name AS trainer_name, linked.id AS linked_task_id,
    (${brokenRequestCardLink()}) AS broken_request,
    ${sqlInstant('m.received_at', { validateDay: true })} AS received_instant,
    ${sqlInstant('m.original_at', { validateDay: true })} AS original_instant
    FROM messages m LEFT JOIN trainers t ON t.id=m.trainer_id
    LEFT JOIN tasks linked ON linked.id=m.task_id AND (
      ${confirmedLink('m', 'linked')} OR
      (m.type='request' AND m.review='recorded' AND m.id=linked.id AND m.trainer_id=linked.trainer_id)
    )
    ORDER BY received_instant IS NULL, received_instant, m.id`);
  // Keep compatibility with adapters that only implement all().
  const messages = typeof select.iterate === 'function' ? select.iterate() : select.all();
  for (const message of messages) {
    yield {
      ...message,
      received_at: localTimestamp(instantMillis(message.received_instant)),
      original_at: localTimestamp(instantMillis(message.original_instant)),
      type: types[message.type],
      review: reviewLabel(message),
      task_id: message.linked_task_id,
    };
  }
}

function archiveWorkbook(db) {
  return writeWorkbook('أرشيف الرسائل', archiveColumns, archiveRows(db));
}

function fingerprintRows(rows) {
  // The XLSX container contains timestamps. Fingerprint the exported cells,
  // not the ZIP bytes, so an unchanged snapshot survives a retry.
  const hash = createHash('sha256').update(JSON.stringify(archiveColumns));
  for (const row of rows) hash.update(JSON.stringify(rowValues(archiveColumns, row)));
  return hash.digest('hex');
}

function archiveFingerprint(db) {
  return fingerprintRows(archiveRows(db));
}

function archiveSnapshot(db) {
  const rows = Array.from(archiveRows(db));
  return { hash: fingerprintRows(rows), workbook: () => writeWorkbook('أرشيف الرسائل', archiveColumns, rows) };
}

module.exports = { archiveWorkbook, archiveFingerprint, archiveSnapshot, writeWorkbook, localTimestamp };
