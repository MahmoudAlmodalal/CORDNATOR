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

function unreadableKpiHoldCount(db) {
  let count = 0;
  for (const { key, value } of db.prepare('SELECT key, value FROM settings WHERE key GLOB ?').iterate(prefix + '*')) {
    const id = key.slice(prefix.length);
    if (!/^[1-9]\d*$/u.test(id) || !Number.isSafeInteger(Number(id)) || !parseKpiHold(value)) count++;
  }
  return count;
}

function* activeKpiHoldReceipts(db) {
  for (const { key, value } of db.prepare('SELECT key,value FROM settings WHERE key GLOB ?').iterate(prefix + '*')) {
    const suffix = key.slice(prefix.length);
    const id = Number(suffix);
    if (!/^[1-9]\d*$/u.test(suffix) || !Number.isSafeInteger(id)) continue;
    const saved = parseKpiHold(value);
    if (saved?.held) yield { id, binding: saved.binding };
  }
}

module.exports = { kpiHoldKey, parseKpiHold, unreadableKpiHoldCount, activeKpiHoldReceipts };
