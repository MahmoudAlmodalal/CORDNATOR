'use strict';

const prefix = 'sheets_kpi_hold:v1:';
const kpiHoldKey = id => prefix + id;

function parseKpiHold(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) || Object.keys(saved).length !== 3) return null;
    return typeof saved.binding === 'string' && /^[a-f0-9]{64}$/u.test(saved.binding)
      && typeof saved.version === 'string' && /^[a-f0-9]{16}$/u.test(saved.version)
      && typeof saved.held === 'boolean' ? saved : null;
  } catch { return null; }
}

function kpiHoldRecordStatus(db, id, binding) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(kpiHoldKey(id));
  if (!row) return 'none';
  const saved = parseKpiHold(row.value);
  if (!saved) return 'unreadable';
  if (!saved.held) return 'none';
  return saved.binding === binding ? 'held' : 'stale';
}

function kpiHoldRecordWarning(status) {
  if (status === 'unreadable') return 'سجلّ الاستثناء المحفوظ غير قابل للقراءة ولم يُطبّق';
  if (status === 'stale') return 'الاستثناء المحفوظ لا يطابق ملاحظة التقييم الحالية ولم يُطبّق';
  return '';
}

function unreadableKpiHoldCount(db) {
  let count = 0;
  for (const { key, value } of db.prepare('SELECT key, value FROM settings WHERE key GLOB ?').iterate(prefix + '*')) {
    const id = key.slice(prefix.length);
    if (!/^[1-9]\d*$/u.test(id) || !Number.isSafeInteger(Number(id)) || !parseKpiHold(value)) count++;
  }
  return count;
}

function* activeKpiHoldReceipts(db, trainerId = null, before = null) {
  // A scoped page needs neither other trainers' receipts nor newer pages.
  // The all-records scan remains useful to diagnose orphaned receipts in backups.
  const cutoff = Number.isSafeInteger(before) && before > 0;
  const candidates = trainerId == null
    ? db.prepare('SELECT key,value FROM settings WHERE key GLOB ?').iterate(prefix + '*')
    : db.prepare(`SELECT s.key,s.value FROM messages m JOIN settings s ON s.key = ? || m.id
      WHERE m.trainer_id=? AND m.type='note' AND m.review='recorded'${cutoff ? ' AND m.id < ?' : ''}`)
      .iterate(prefix, trainerId, ...(cutoff ? [before] : []));
  for (const { key, value } of candidates) {
    const suffix = key.slice(prefix.length);
    const id = Number(suffix);
    if (!/^[1-9]\d*$/u.test(suffix) || !Number.isSafeInteger(id)) continue;
    const saved = parseKpiHold(value);
    if (saved?.held) yield { id, binding: saved.binding };
  }
}

module.exports = { kpiHoldKey, parseKpiHold, kpiHoldRecordStatus, kpiHoldRecordWarning, unreadableKpiHoldCount, activeKpiHoldReceipts };
