'use strict';
const { readThrottle } = require('./provider-throttle');
const exportThrottle = 'export_throttle';

// export_pending is incremented using SQLite's signed 64-bit INTEGER type.
const maxExportGeneration = 9223372036854775807n;
const validExportGeneration = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/u.test(value)
  && BigInt(value) <= maxExportGeneration;

function readArchiveSnapshotReceipt(value) {
  const match = typeof value === 'string' && /^([1-9][0-9]{0,18}):([a-f0-9]{64})$/u.exec(value);
  return match && validExportGeneration(match[1]) ? { generation: match[1], hash: match[2] } : null;
}

function readTelegramArchiveReceipt(value) {
  const match = typeof value === 'string' && /^archive:([a-f0-9]{64})(:tracking-rejected)?$/u.exec(value);
  return match ? { hash: match[1], trackingRejected: Boolean(match[2]) } : null;
}

function readTelegramExcelReceipt(value) {
  if (value === '1') return { state: 'complete' };
  if (['archive-timeout', 'tracking-timeout', 'archive-unconfirmed', 'tracking-unconfirmed'].includes(value)) {
    return { state: 'unconfirmed' };
  }
  if (value === 'archive-deferred' || value === 'archive-rejected') return { state: value };
  const archive = readTelegramArchiveReceipt(value);
  return archive ? { state: 'partial', archive } : null;
}

function readExportAttemptResult(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const result = JSON.parse(raw);
    if (!result || !validExportGeneration(result.generation) || !['archive', 'tracking'].includes(result.file)) return null;
    const { status, unconfirmed, stage } = result;
    if (status != null && (!Number.isInteger(status) || status < 400 || status > 599)) return null;
    if (unconfirmed !== undefined && typeof unconfirmed !== 'boolean') return null;
    if (stage !== undefined && (stage !== 'auth' || unconfirmed === true)) return null;
    return { generation: result.generation, file: result.file, status: status ?? null, unconfirmed: unconfirmed === true,
      ...(stage === 'auth' ? { stage } : {}) };
  } catch { return null; }
}

function pendingExportRetryDelay(select, pending) {
  const stored = pending != null ? select.get(exportThrottle)?.value : null;
  const delay = readThrottle(stored);
  return { until: delay?.until, unreadable: stored != null && delay == null };
}

module.exports = { maxExportGeneration, validExportGeneration, readArchiveSnapshotReceipt, readTelegramArchiveReceipt, readTelegramExcelReceipt,
  pendingExportRetryDelay, exportThrottle, readExportAttemptResult };
