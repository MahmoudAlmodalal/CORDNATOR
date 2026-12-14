'use strict';

// export_pending is incremented using SQLite's signed 64-bit INTEGER type.
const validExportGeneration = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/u.test(value)
  && BigInt(value) <= 9223372036854775807n;

function readArchiveSnapshotReceipt(value) {
  const match = typeof value === 'string' && /^([1-9][0-9]{0,18}):([a-f0-9]{64})$/u.exec(value);
  return match && validExportGeneration(match[1]) ? { generation: match[1], hash: match[2] } : null;
}

module.exports = { validExportGeneration, readArchiveSnapshotReceipt };
