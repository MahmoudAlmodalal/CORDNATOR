'use strict';
const { archiveSnapshot, writeWorkbook, localTimestamp } = require('./archive-export');
const { transaction } = require('./db');
const { ProviderRequestError, MissingUploadConfirmationError } = require('./provider-errors');
const { readThrottle, nextThrottle } = require('./provider-throttle');
const { sqlCalendarInstant, sqlDeadline, instantMillis, confirmedAtMillis } = require('./sql-timestamps');
const { confirmedLink } = require('./replies');

const { statuses } = require('./labels');
const trackingColumns = [
  { header: 'معرّف التكليف', key: 'id', width: 16 },
  { header: 'العنوان', key: 'title', width: 45 },
  { header: 'المدرب', key: 'name', width: 24 },
  { header: 'الموعد (القدس)', key: 'due_at', width: 23 },
  { header: 'الحالة', key: 'status', width: 21 },
  { header: 'آخر رد مؤكّد', key: 'last_reply', width: 65 },
  { header: 'وقت آخر رد مؤكّد (القدس)', key: 'last_reply_at', width: 27 },
];

function trackingWorkbook(db) {
  const tasks = db.prepare(`
    SELECT t.id, t.title, tr.name, ${sqlDeadline('t.due_at')} AS due_instant, t.status, reply.original_text AS last_reply,
      COALESCE(${sqlCalendarInstant('reply.original_at')}, ${sqlCalendarInstant('reply.received_at')}) AS reply_instant
    FROM tasks t JOIN trainers tr ON tr.id = t.trainer_id
    LEFT JOIN messages reply ON reply.id = t.last_reply_id AND ${confirmedLink('reply', 't')}
    ORDER BY t.id
  `).all();
  const rows = tasks.map(task => ({
    ...task, due_at: localTimestamp(instantMillis(task.due_instant)), status: statuses[task.status],
    last_reply_at: localTimestamp(instantMillis(task.reply_instant)),
  }));
  return writeWorkbook('متابعة التكليفات', trackingColumns, rows);
}

const archiveCheckpoint = 'export_archive_uploaded';
const archiveSnapshotCheckpoint = 'export_archive_snapshot';
const lastExportSuccess = 'export_last_success';
const lastExportIssue = 'export_last_issue';
const exportThrottle = 'export_throttle';

function earlierGeneration(previous, current) {
  const generation = /^[1-9][0-9]{0,18}$/u;
  return generation.test(previous ?? '') && generation.test(current ?? '') && BigInt(previous) < BigInt(current);
}

function issueForSnapshot(raw, pending, file) {
  if (!raw || pending == null) return null;
  try {
    const issue = JSON.parse(raw);
    if (issue?.generation !== pending || issue.file !== file) return null;
    const { status } = issue;
    return { file, status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : null,
      unconfirmed: issue.unconfirmed === true };
  } catch { return null; }
}

function exportStatus(db, asOf = Date.now()) {
  const select = db.prepare('SELECT value FROM settings WHERE key=?');
  const pending = select.get('export_pending')?.value;
  const archiveUploaded = pending != null && select.get(archiveCheckpoint)?.value === pending;
  const until = pending != null ? readThrottle(select.get(exportThrottle)?.value)?.until : null;
  const savedSuccess = select.get(lastExportSuccess)?.value;
  const lastSuccess = confirmedAtMillis(savedSuccess, asOf);
  return {
    pending: pending != null,
    archiveUploaded,
    lastSuccess,
    lastSuccessUnreadable: savedSuccess != null && lastSuccess == null,
    issue: issueForSnapshot(select.get(lastExportIssue)?.value, pending, archiveUploaded ? 'tracking' : 'archive'),
    retryAt: until > asOf ? until : null,
  };
}

// Called by the single serial workflow executor. Both reads precede either upload.
async function exportPending(db, upload, clock = Date.now) {
  const select = db.prepare('SELECT value FROM settings WHERE key=?');
  const pending = select.get('export_pending');
  if (!pending) return;
  const throttle = readThrottle(select.get(exportThrottle)?.value);
  // The limit applies to the provider, even if newer local data arrives.
  if (throttle?.until > clock()) return;
  const archiveGeneration = select.get(archiveCheckpoint)?.value;
  const archiveUploaded = archiveGeneration === pending.value;
  const snapshot = archiveUploaded ? null : archiveSnapshot(db);
  // A changed deadline can queue a newer tracking workbook while the earlier
  // archive is already confirmed. Reuse only the exact received archive.
  const reuseArchive = snapshot && earlierGeneration(archiveGeneration, pending.value) &&
    select.get(archiveSnapshotCheckpoint)?.value === `${archiveGeneration}:${snapshot.hash}`;
  const save = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const remove = db.prepare('DELETE FROM settings WHERE key=?');
  async function uploadWorkbook(file, name, data) {
    try { await upload(name, data); } catch (error) {
      const status = error instanceof ProviderRequestError ? error.status : null;
      transaction(db, () => {
        save.run(lastExportIssue, JSON.stringify({
          generation: pending.value, file, status, unconfirmed: error instanceof MissingUploadConfirmationError,
        }));
        if (status === 429 || status === 503) {
          save.run(exportThrottle, JSON.stringify(nextThrottle(throttle, error.retryAfterSeconds, clock(), error.retryAfterAt)));
        } else if (throttle) remove.run(exportThrottle);
      });
      throw error;
    }
  }
  const [archive, tracking] = await Promise.all([snapshot && !reuseArchive ? snapshot.workbook() : null, trackingWorkbook(db)]);
  if (snapshot) {
    if (archive) {
      // Once a replacement begins, a lost response may leave the new file
      // on OneDrive. The previous confirmation can no longer justify a skip.
      transaction(db, () => {
        remove.run(archiveCheckpoint);
        remove.run(archiveSnapshotCheckpoint);
      });
      await uploadWorkbook('archive', 'أرشيف الرسائل.xlsx', archive);
    }
    transaction(db, () => {
      save.run(archiveCheckpoint, pending.value);
      save.run(archiveSnapshotCheckpoint, `${pending.value}:${snapshot.hash}`);
    });
  }
  await uploadWorkbook('tracking', 'متابعة التكليفات.xlsx', tracking);
  transaction(db, () => {
    const clear = db.prepare('DELETE FROM settings WHERE key=? AND value=?');
    const completed = clear.run('export_pending', pending.value);
    if (clear.run(archiveCheckpoint, pending.value).changes) remove.run(archiveSnapshotCheckpoint);
    if (throttle) remove.run(exportThrottle);
    if (completed.changes) {
      remove.run(lastExportIssue);
      save.run(lastExportSuccess, new Date(clock()).toISOString());
    }
  });
}

module.exports = { exportPending, exportStatus, trackingWorkbook };
