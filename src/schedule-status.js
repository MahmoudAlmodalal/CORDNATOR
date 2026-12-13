'use strict';

const key = 'scheduled_check_started';
const resultKey = 'scheduled_check_result';
const executionKey = 'scheduled_check_execution_started';

const validStamp = value => Number.isSafeInteger(value) && value > 0 && value < 8e15;

function lastScheduledCheck(db, asOf) {
  const raw = db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const stamp = Number(raw);
  return validStamp(stamp) && stamp <= asOf ? stamp : null;
}

function scheduledExecutionStart(db, trigger, asOf) {
  const raw = db.prepare('SELECT value FROM settings WHERE key=?').get(executionKey)?.value;
  const pair = typeof raw === 'string' ? /^(\d+):(\d+)$/u.exec(raw) : null;
  const actual = Number(pair?.[2]);
  return Number(pair?.[1]) === trigger && validStamp(actual) && actual >= trigger && actual <= asOf ? actual : trigger;
}

function recordScheduledCheck(db, scheduledAt, asOf) {
  // Future trigger times should not make real checks appear older forever.
  const stamp = Math.min(scheduledAt.getTime(), asOf);
  if (!validStamp(stamp) || !validStamp(asOf)) return null;
  const previous = lastScheduledCheck(db, asOf);
  if (previous != null && stamp < previous) return null;
  // Store the trigger used for replay ordering separately from the time we
  // actually began. Start and result reset are atomic even for a retry.
  db.prepare(`INSERT INTO settings(key,value) VALUES (?,?),(?,?),(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(key, String(stamp), executionKey, `${stamp}:${asOf}`, resultKey, '');
  return { trigger: stamp, began: asOf };
}

function recordScheduledResult(db, { trigger, began }, ok, endedAt) {
  const stamp = String(trigger);
  const time = validStamp(endedAt) && endedAt >= began ? endedAt : 0;
  // A retry of the same trigger is a different attempt. Do not let its
  // predecessor's result overwrite the new attempt's still-open status.
  db.prepare(`INSERT INTO settings(key,value) SELECT ?,?
    WHERE EXISTS (SELECT 1 FROM settings WHERE key=? AND value=?)
      AND EXISTS (SELECT 1 FROM settings WHERE key=? AND value=?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(resultKey, `${stamp}:${ok ? 'ok' : 'failed'}:${began}:${time}`, key, stamp, executionKey, `${stamp}:${began}`);
}

function scheduledResult(db, stamp, began, asOf) {
  const raw = db.prepare('SELECT value FROM settings WHERE key=?').get(resultKey)?.value;
  const match = typeof raw === 'string' ? /^(\d+):(ok|failed)(?::(\d+):(\d+))?$/u.exec(raw) : null;
  if (!match || Number(match[1]) !== stamp || (match[3] != null && Number(match[3]) !== began)) return null;
  const endedAt = Number(match[4]);
  return { outcome: match[2], endedAt: validStamp(endedAt) && endedAt >= began && endedAt <= asOf ? endedAt : null };
}

module.exports = { lastScheduledCheck, scheduledExecutionStart, recordScheduledCheck, recordScheduledResult, scheduledResult };
