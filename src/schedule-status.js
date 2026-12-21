'use strict';

const key = 'scheduled_check_started';
const resultKey = 'scheduled_check_result';
const executionKey = 'scheduled_check_execution_started';
// Persist only these service flags, never request errors or details.
const services = ['telegram', 'onedrive', 'sheets'];

const validStamp = value => Number.isSafeInteger(value) && value > 0 && value < 8e15;

function scheduledCheckTimestamp(db, asOf) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  if (!row) {
    const orphaned = db.prepare("SELECT 1 FROM settings WHERE key IN (?,?) AND value<>'' LIMIT 1")
      .get(executionKey, resultKey);
    return { status: orphaned ? 'orphaned' : 'missing' };
  }
  const stamp = typeof row.value === 'string' && /^[1-9]\d*$/u.test(row.value) ? Number(row.value) : NaN;
  if (!validStamp(stamp)) return { status: 'unreadable' };
  if (stamp > asOf) return { status: 'future' };
  return { status: 'valid', stamp };
}

function scheduledExecutionStart(db, trigger, asOf) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(executionKey);
  if (!row) return { status: 'missing' };
  const pair = typeof row.value === 'string' ? /^([1-9]\d*):([1-9]\d*)$/u.exec(row.value) : null;
  const actual = Number(pair?.[2]);
  if (Number(pair?.[1]) !== trigger || !validStamp(actual) || actual < trigger || actual > asOf) {
    return { status: 'unreadable' };
  }
  return { status: 'valid', stamp: actual };
}

function recordScheduledCheck(db, scheduledAt, asOf) {
  // Future trigger times should not make real checks appear older forever.
  const stamp = Math.min(scheduledAt.getTime(), asOf);
  if (!validStamp(stamp) || !validStamp(asOf)) return null;
  const previous = scheduledCheckTimestamp(db, asOf);
  if (previous.status === 'valid' && stamp < previous.stamp) return null;
  // Store the trigger used for replay ordering separately from the time we
  // actually began. Start and result reset are atomic even for a retry.
  db.prepare(`INSERT INTO settings(key,value) VALUES (?,?),(?,?),(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(key, String(stamp), executionKey, `${stamp}:${asOf}`, resultKey, '');
  return { trigger: stamp, began: asOf };
}

function recordScheduledResult(db, { trigger, began }, ok, endedAt, failedServices = new Set()) {
  const stamp = String(trigger);
  const time = validStamp(endedAt) && endedAt >= began ? endedAt : 0;
  const flags = ok ? 0 : services.reduce((mask, service, index) =>
    failedServices.has(service) ? mask | (1 << index) : mask, 0);
  const suffix = flags ? `:${flags}` : '';
  // A retry of the same trigger is a different attempt. Do not let its
  // predecessor's result overwrite the new attempt's still-open status.
  db.prepare(`INSERT INTO settings(key,value) SELECT ?,?
    WHERE EXISTS (SELECT 1 FROM settings WHERE key=? AND value=?)
      AND EXISTS (SELECT 1 FROM settings WHERE key=? AND value=?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(resultKey, `${stamp}:${ok ? 'ok' : 'failed'}:${began}:${time}${suffix}`, key, stamp, executionKey, `${stamp}:${began}`);
}

/** @returns {{status: 'missing' | 'unreadable'} | {status: 'valid', outcome: string, endedAt: number | null, failedServices?: string[]}} */
function scheduledResult(db, stamp, began, asOf) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(resultKey);
  if (!row || row.value === '') return { status: 'missing' };
  const match = typeof row.value === 'string' ? /^([1-9]\d*):(ok|failed)(?::([1-9]\d*):(0|[1-9]\d*)(?::([1-7]))?)?$/u.exec(row.value) : null;
  // Legacy results are meaningful only without an attempt start to bind.
  const recordedStart = match?.[3] == null ? undefined : Number(match[3]);
  if (!match || Number(match[1]) !== stamp || recordedStart !== began) return { status: 'unreadable' };
  // The writer emits provider failure flags only for failed attempts.
  if (match[2] === 'ok' && match[5] != null) return { status: 'unreadable' };
  const endedAt = match[4] == null ? null : Number(match[4]);
  // A modern result must finish within the observed lifetime of the attempt.
  // Keep accepting the legacy status-only record when no attempt was saved.
  if (endedAt != null && (!validStamp(endedAt) || endedAt < began || endedAt > asOf)) {
    return { status: 'unreadable' };
  }
  const flags = match[2] === 'failed' && match[5] != null ? Number(match[5]) : 0;
  return { status: 'valid', outcome: match[2], endedAt,
    ...(flags ? { failedServices: services.filter((_, index) => flags & (1 << index)) } : {}) };
}

module.exports = { scheduledCheckTimestamp, scheduledExecutionStart, recordScheduledCheck, recordScheduledResult, scheduledResult };
