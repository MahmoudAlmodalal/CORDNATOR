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

function pendingExportRetryDelay(select, pending) {
  const stored = pending != null ? select.get(exportThrottle)?.value : null;
  const delay = readThrottle(stored);
  return { until: delay?.until, unreadable: stored != null && delay == null };
}

module.exports = { maxExportGeneration, validExportGeneration, readArchiveSnapshotReceipt, pendingExportRetryDelay, exportThrottle };
