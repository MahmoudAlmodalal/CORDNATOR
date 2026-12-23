'use strict';
const { archiveFingerprint, archiveSnapshot, writeWorkbook, localTimestamp } = require('./archive-export');
const { transaction } = require('./db');
const { isForwarded, usableMessageId } = require('./archive');
const { sendCommandReply } = require('./command-reply');
const { validDestination, readDestinationBinding, destinationKey, lastDestinationKey, expectedDestinationStatus, sameDestination, destinationLookupIssue, readDestinationIssue } = require('./onedrive-destination');
const { ProviderRequestError, MicrosoftTokenRefreshError, MissingUploadConfirmationError } = require('./provider-errors');
const { readThrottle, nextThrottle } = require('./provider-throttle');
const { sqlExactInstant, sqlDeadline, instantMillis, confirmedAtMillis } = require('./sql-timestamps');
const { confirmedLink } = require('./replies');
const { validExportGeneration, readArchiveSnapshotReceipt, readExportAttemptResult, pendingExportRetryDelay, exportThrottle } = require('./export-receipts');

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

function* trackingRows(db) {
  const select = db.prepare(`
    SELECT t.id, t.title, tr.name, ${sqlDeadline('t.due_at')} AS due_instant, t.status, reply.original_text AS last_reply,
      COALESCE(${sqlExactInstant('reply.original_at')}, ${sqlExactInstant('reply.received_at')}) AS reply_instant
    FROM tasks t JOIN trainers tr ON tr.id = t.trainer_id
    LEFT JOIN messages reply ON reply.id = t.last_reply_id AND ${confirmedLink('reply', 't')}
    ORDER BY t.id
  `);
  const tasks = typeof select.iterate === 'function' ? select.iterate() : select.all();
  for (const task of tasks) {
    yield {
      ...task, due_at: localTimestamp(instantMillis(task.due_instant)), status: statuses[task.status],
      last_reply_at: localTimestamp(instantMillis(task.reply_instant)),
    };
  }
}

function trackingWorkbook(db) {
  return writeWorkbook('متابعة التكليفات', trackingColumns, trackingRows(db));
}

const archiveCheckpoint = 'export_archive_uploaded';
const archiveSnapshotCheckpoint = 'export_archive_snapshot';
const lastExportSuccess = 'export_last_success';
const lastExportIssue = 'export_last_issue';
const destinationIssueKey = 'export_onedrive_destination_issue';
const destinationIssues = {
  changed: 'OneDrive destination changed',
  legacy: 'OneDrive destination was not recorded for the prior attempt',
  unverified: 'OneDrive destination could not be verified',
  legacy_success: 'OneDrive last successful destination was not recorded',
  expected_invalid: 'OneDrive expected destination configuration is invalid',
  expected_mismatch: 'OneDrive expected destination does not match',
};

function savedArchiveReceipt(select, archiveGeneration, pending) {
  if (!validExportGeneration(pending)) return { hash: null, unreadable: false };
  const snapshot = select.get(archiveSnapshotCheckpoint)?.value;
  if (archiveGeneration == null) return { hash: null, unreadable: snapshot != null };
  if (!validExportGeneration(archiveGeneration) || BigInt(archiveGeneration) > BigInt(pending)) {
    return { hash: null, unreadable: true };
  }
  if (snapshot == null) return { hash: null, unreadable: false }; // Legacy receipt without a fingerprint.
  const receipt = readArchiveSnapshotReceipt(snapshot);
  return receipt?.generation === archiveGeneration
    ? { hash: receipt.hash, unreadable: false } : { hash: null, unreadable: true };
}

function exportStatus(db, asOf = Date.now()) {
  const select = db.prepare('SELECT value FROM settings WHERE key=?');
  const pending = select.get('export_pending')?.value;
  const pendingUnreadable = pending != null && !validExportGeneration(pending);
  const archiveGeneration = select.get(archiveCheckpoint)?.value;
  const { hash: confirmedHash, unreadable: archiveReceiptUnreadable } = savedArchiveReceipt(select, archiveGeneration, pending);
  // Compare the exported cells locally, without rendering a workbook, advancing
  // the receipt, or asking OneDrive to read or write a file.
  const archiveUploaded = confirmedHash != null && archiveFingerprint(db) === confirmedHash;
  const archiveNeedsRefresh = confirmedHash != null && !archiveUploaded;
  const archiveMatchesEarlier = archiveUploaded && archiveGeneration !== pending;
  const { until, unreadable: retryDelayUnreadable } = pendingExportRetryDelay(select, pending);
  const savedSuccess = select.get(lastExportSuccess)?.value;
  const lastSuccess = confirmedAtMillis(savedSuccess, asOf);
  const rawIssue = pending != null && !pendingUnreadable ? select.get(lastExportIssue)?.value : undefined;
  const savedIssue = readExportAttemptResult(rawIssue);
  const matchingIssue = savedIssue?.generation === pending && savedIssue?.file === (archiveUploaded ? 'tracking' : 'archive')
    ? { file: savedIssue.file, status: savedIssue.status, unconfirmed: savedIssue.unconfirmed,
      ...(savedIssue.stage === 'auth' ? { stage: savedIssue.stage } : {}) } : null;
  const destination = readDestinationIssue(pending == null || pendingUnreadable ? null : select.get(destinationIssueKey)?.value);
  const binding = pendingUnreadable ? null : readDestinationBinding(select);
  const destinationBindingIssue = binding?.issue;
  return {
    pending: pending != null,
    pendingUnreadable,
    archiveUploaded,
    archiveMatchesEarlier,
    archiveNeedsRefresh,
    archiveReceiptUnreadable,
    lastSuccess,
    lastSuccessUnreadable: savedSuccess != null && lastSuccess == null,
    issue: matchingIssue,
    destinationIssue: destination.reason,
    destinationLookupStatus: destination.lookupStatus,
    destinationBindingUnreadable: destinationBindingIssue === 'unverified',
    destinationBindingConflict: Boolean(binding?.conflict),
    lastDestinationTimeMissing: Boolean(binding?.lastDestination && savedSuccess == null),
    destinationBindingOrphaned: destinationBindingIssue === 'orphan',
    destinationBindingLegacy: destinationBindingIssue === 'legacy',
    legacySuccessUnbound: Boolean(binding?.legacySuccessUnbound && !binding.issue),
    issueUnreadable: rawIssue !== undefined && !savedIssue,
    retryAt: until > asOf ? until : null,
    retryDelayUnreadable,
  };
}

// Called by the single serial workflow executor. Both reads precede either upload.
async function exportPending(db, upload, clock = Date.now) {
  const select = db.prepare('SELECT value FROM settings WHERE key=?');
  const pending = select.get('export_pending');
  if (!pending) return;
  if (!validExportGeneration(pending.value)) throw new Error('Unreadable saved OneDrive upload queue');
  const storedThrottle = select.get(exportThrottle)?.value;
  const throttle = readThrottle(storedThrottle);
  if (storedThrottle != null && !throttle) throw new Error('Unreadable saved OneDrive retry delay');
  // The limit applies to the provider, even if newer local data arrives.
  if (throttle?.until > clock()) return;
  const archiveGeneration = select.get(archiveCheckpoint)?.value;
  const { hash: savedHash } = savedArchiveReceipt(select, archiveGeneration, pending.value);
  const matchesArchive = () => savedHash != null && archiveFingerprint(db) === savedHash;
  const save = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const remove = db.prepare('DELETE FROM settings WHERE key=?');
  function recordFailure(file, error, writeNotStarted = false) {
    const status = error instanceof ProviderRequestError ? error.status : null;
    const failedBeforeWrite = error instanceof MicrosoftTokenRefreshError;
    transaction(db, () => {
      // A token rejection proves this replacement never reached the file
      // endpoint. Restore only a validated prior receipt, without replacing
      // any new receipt or treating the current local snapshot as uploaded.
      if (file === 'archive' && !writeNotStarted && failedBeforeWrite && savedHash != null && archiveGeneration != null &&
          !select.get(archiveCheckpoint) && !select.get(archiveSnapshotCheckpoint)) {
        const queued = select.get('export_pending')?.value;
        if (validExportGeneration(queued) && BigInt(queued) >= BigInt(archiveGeneration)) {
          save.run(archiveCheckpoint, archiveGeneration);
          save.run(archiveSnapshotCheckpoint, `${archiveGeneration}:${savedHash}`);
        }
      }
      save.run(lastExportIssue, JSON.stringify({
        generation: pending.value, file, status, unconfirmed: error instanceof MissingUploadConfirmationError,
        ...(failedBeforeWrite ? { stage: 'auth' } : {}),
      }));
      if (status === 429 || status === 503) {
        save.run(exportThrottle, JSON.stringify(nextThrottle(throttle, error.retryAfterSeconds, clock(), error.retryAfterAt)));
      } else if (throttle) remove.run(exportThrottle);
    });
  }
  async function uploadWorkbook(file, name, data) {
    try { await upload(name, data, destination); } catch (error) {
      recordFailure(file, error);
      throw error;
    }
  }

  let destination;
  const savedDestination = select.get(destinationKey)?.value;
  const savedLastDestination = select.get(lastDestinationKey)?.value;
  function holdDestination(reason) {
    save.run(destinationIssueKey, reason);
    throw new Error(destinationIssues[reason]);
  }
  // Both production adapters resolve the folder before any file request.
  // The pin survives a crash or an updated generation until the pair completes.
  if (typeof upload.resolveDestination === 'function' || savedDestination != null || savedLastDestination != null) {
    const binding = readDestinationBinding(select);
    const { destination: pinned, lastDestination, legacySuccessUnbound, issue } = binding;
    if (issue) holdDestination(issue === 'legacy' ? 'legacy' : 'unverified');
    if (typeof upload.resolveDestination !== 'function') holdDestination('unverified');
    const expected = upload.expectedDestination;
    const expectedStatus = expectedDestinationStatus(binding, expected);
    if (expectedStatus === 'invalid') holdDestination('expected_invalid');
    if (legacySuccessUnbound && expected === undefined) holdDestination('legacy_success');
    if (expectedStatus === 'mismatch') holdDestination('expected_mismatch');
    try { destination = await upload.resolveDestination(); } catch (error) {
      // No file request began; preserve any previous archive receipt.
      // OAuth failures retain their existing status and retry behavior.
      if (error instanceof MicrosoftTokenRefreshError) {
        const file = matchesArchive() ? 'tracking' : 'archive';
        recordFailure(file, error, true);
        // Current authentication failure supersedes an old failed lookup,
        // but it does not undo an already observed destination change.
        if (readDestinationIssue(select.get(destinationIssueKey)?.value).reason === 'unverified') remove.run(destinationIssueKey);
      } else {
        const status = error instanceof ProviderRequestError ? error.status : null;
        transaction(db, () => {
          save.run(destinationIssueKey, destinationLookupIssue(status));
          if (error instanceof ProviderRequestError && [429, 503].includes(status)) {
            save.run(exportThrottle, JSON.stringify(nextThrottle(throttle, error.retryAfterSeconds, clock(), error.retryAfterAt)));
          }
        });
      }
      throw error;
    }
    if (!validDestination(destination)) holdDestination('unverified');
    if (expected && !sameDestination(expected, destination)) holdDestination('expected_mismatch');
    if ((pinned && !sameDestination(pinned, destination)) ||
        (lastDestination && !sameDestination(lastDestination, destination))) holdDestination('changed');
    if (!pinned) save.run(destinationKey, JSON.stringify(destination));
    remove.run(destinationIssueKey);
  }

  // Take both workbook snapshots together, after the asynchronous lookup.
  // An unchanged generation can still need a new archive after layout changes.
  const reuseArchive = matchesArchive();
  const snapshot = reuseArchive ? null : archiveSnapshot(db);
  const archiveHash = snapshot?.hash ?? savedHash;
  const [archive, tracking] = await Promise.all([snapshot?.workbook(), trackingWorkbook(db)]);
  if (archive) {
    // Once a replacement begins, a lost response may leave the new file
    // on OneDrive. The previous confirmation can no longer justify a skip.
    transaction(db, () => {
      remove.run(archiveCheckpoint);
      remove.run(archiveSnapshotCheckpoint);
    });
    await uploadWorkbook('archive', 'أرشيف الرسائل.xlsx', archive);
  }
  if (archive || archiveGeneration !== pending.value) {
    transaction(db, () => {
      save.run(archiveCheckpoint, pending.value);
      save.run(archiveSnapshotCheckpoint, `${pending.value}:${archiveHash}`);
    });
  }
  await uploadWorkbook('tracking', 'متابعة التكليفات.xlsx', tracking);
  transaction(db, () => {
    const clear = db.prepare('DELETE FROM settings WHERE key=? AND value=?');
    const completed = clear.run('export_pending', pending.value);
    const remaining = select.get('export_pending')?.value;
    // If newer data was queued during tracking upload, the archive receipt
    // still describes what reached OneDrive. Recheck its hash on the next run.
    const newerPending = validExportGeneration(remaining) && BigInt(remaining) > BigInt(pending.value);
    if (!newerPending && clear.run(archiveCheckpoint, pending.value).changes) remove.run(archiveSnapshotCheckpoint);
    if (throttle) remove.run(exportThrottle);
    if (completed.changes) {
      remove.run(lastExportIssue);
      remove.run(destinationKey);
      remove.run(destinationIssueKey);
    }
    // The earlier pair can be confirmed even while fresher data still waits.
    if (completed.changes || newerPending) {
      save.run(lastExportSuccess, new Date(clock()).toISOString());
      // Retain the verified target across idle periods and restarts. Token
      // renewal may resume, but a different authenticated destination may not.
      if (destination) save.run(lastDestinationKey, JSON.stringify(destination));
    }
  });
}

function parseExcelDownloadRequest(message, allowAliases = false) {
  if (!usableMessageId(message?.message_id) || isForwarded(message) || typeof message.text !== 'string') return null;
  const text = message.text.trim();
  if (/^\/export$/iu.test(text) || (allowAliases && /^(?:اكسل|إكسل|تصدير|excel)$/iu.test(text))) return 'download';
  return /^\/export(?=[\s\u0085])/iu.test(text) ? 'usage' : null;
}

function sendExcelDownloadNotice(db, message, send, runtime) {
  const key = `export_command_notice:${message.chat.id}:${message.message_id}`;
  const notice = runtime === 'Cloudflare'
    ? 'أرسل /export دون إضافات لطلب ملفَّي Excel الحاليَّين. لم يُطلب تنزيل أو رفع.'
    : 'تنزيل ملفَّي Excel عبر Telegram متاح في Cloudflare فقط. استخدم /sync لمعرفة حالة الرفع في n8n.';
  return sendCommandReply(db, key, send, () => notice);
}

module.exports = { exportPending, exportStatus, trackingWorkbook, parseExcelDownloadRequest, sendExcelDownloadNotice };
