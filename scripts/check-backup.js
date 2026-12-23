'use strict';

const { spawnSync } = require('node:child_process');
const { closeSync, copyFileSync, mkdtempSync, openSync, readSync, rmSync, statSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openDb, additiveColumns, lastReplyMigrationKey } = require('../src/db');
const { readCorrectionDraft } = require('../src/corrections');
const { readDueDraft } = require('../src/dates');
const { confirmedLink, confirmedReplyOrder } = require('../src/replies');
const { sqlDeadline, sqlExactInstant, confirmedAtMillis } = require('../src/sql-timestamps');
const { telegramRetryDelayUnreadable } = require('../src/telegram-delivery');
const { unconfirmedReminderCountSql } = require('../src/reminder-query');
const { inconsistentCardCount, invalidSavedCardIdCount } = require('../src/card-delivery-status');
const { dailySummaryProgress, pendingCardCounts, unconfirmedCardCommand, unconfirmedReminderCommand,
  invalidDeadlineCount, invalidDeadlineCommand, damagedDraftCommand, pendingReportBackupWarnings, deadlineDecisionStatus, deliveryConflictCommand } = require('../src/summary');
const { validExportGeneration, readArchiveSnapshotReceipt, readExportAttemptResult, pendingExportRetryDelay, readTelegramExcelReceipt } = require('../src/export-receipts');
const { readDestinationBinding } = require('../src/onedrive-destination');
const { scheduledCheckTimestamp, scheduledExecutionStart, scheduledResult } = require('../src/schedule-status');
const { sheetSyncBackupWarnings } = require('../src/trainer-sheets');
const { unreadablePlanWeekDecisionCount } = require('../src/plan-week-receipt');
const { unreadableKpiHoldCount } = require('../src/kpi-hold-receipt');
const { invalidGroupedKpiAcknowledgementCount, staleKpiHoldCounts, ineligiblePlanWeekChoiceCount, kpiDateBackupWarnings, planDateBackupWarnings, completionTimingBackupWarningCount } = require('../src/trainer-sheet-data');

class BackupCheckError extends Error {}

function uniqueKeys(db, table) {
  const indexes = new Map();
  const columns = db.prepare(`SELECT idx.name AS index_name, col.name AS column_name, col.coll AS collation
    FROM pragma_index_list(?) AS idx JOIN pragma_index_xinfo(idx.name) AS col
    WHERE idx."unique"=1 AND idx.partial=0 AND idx.origin <> 'pk' AND col."key"=1
    ORDER BY idx.name, col.seqno`).all(table);
  for (const { index_name, column_name, collation } of columns) {
    if (!indexes.has(index_name)) indexes.set(index_name, []);
    indexes.get(index_name).push([column_name, collation]);
  }
  // A matching explicit index is enough; names of SQLite's auto-indexes may differ.
  return [...indexes.values()].map(columns => JSON.stringify(columns));
}

function checkSchema(db) {
  const expected = openDb();
  try {
    const actualInfo = db.prepare('SELECT name, pk FROM pragma_table_info(?)');
    const expectedInfo = expected.prepare('SELECT name, pk FROM pragma_table_info(?)');
    const allowed = new Set(additiveColumns.map(([table, column]) => `${table}.${column}`));
    for (const table of ['trainers', 'messages', 'tasks', 'settings']) {
      const actual = actualInfo.all(table);
      const required = expectedInfo.all(table);
      const keys = rows => rows.filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name);
      const missing = required.some(column => !actual.some(found => found.name === column.name) &&
        !allowed.has(`${table}.${column.name}`));
      if (missing || JSON.stringify(keys(actual)) !== JSON.stringify(keys(required))) {
        throw new BackupCheckError('Tracking database schema is missing required fields or keys.');
      }
      const actualUnique = new Set(uniqueKeys(db, table));
      if (uniqueKeys(expected, table).some(key => !actualUnique.has(key))) {
        throw new BackupCheckError('Tracking database schema is missing required unique constraints.');
      }
    }
  } finally { expected.close(); }
}

function usableCardView(raw) {
  if (typeof raw !== 'string') return false;
  try {
    const state = JSON.parse(raw);
    return state && typeof state === 'object' && !Array.isArray(state);
  } catch { return false; }
}

function checkCardState(db) {
  const fields = db.prepare('SELECT name FROM pragma_table_info(?)');
  for (const [table, columns] of [
    ['messages', ['draft', 'pending_view', 'card_view']],
    ['tasks', ['due_draft']],
  ]) {
    // Older backups may omit card_view; checkSchema already checks all required fields.
    const present = new Set(fields.all(table).map(({ name }) => name));
    const names = columns.filter(name => present.has(name));
    const rows = db.prepare(`SELECT id, ${names.join(', ')} FROM ${table}
      WHERE ${names.map(name => `${name} IS NOT NULL`).join(' OR ')}`).iterate();
    for (const { id, ...row } of rows) {
      for (const [name, value] of Object.entries(row)) {
        if (value === null) continue;
        // Drafts must be usable by the runtime, not just syntactically valid JSON.
        const canRead = name === 'draft' ? raw => readCorrectionDraft(raw, id)
          : name === 'due_draft' ? readDueDraft : usableCardView;
        if (typeof value !== 'string' || !canRead(value)) {
          if (name === 'due_draft') {
            throw new BackupCheckError('Tracking database contains an unreadable deadline draft. '
              + `If the original tracker is available, review open drafts via ${damagedDraftCommand} in the private coordinator chat, `
              + 'then create and check a fresh backup. Otherwise, use a previously verified backup.');
          }
          throw new BackupCheckError('Tracking database contains unreadable card state or drafts.');
        }
      }
    }
  }
}

function checkConfirmedLinks(db) {
  // task_id is managed by the bot, not a declared foreign key. A pending
  // suggestion may be stale, but a confirmed reply must have its own task.
  const invalid = db.prepare(`SELECT 1 FROM messages AS reply
    LEFT JOIN tasks AS task ON task.id=reply.task_id
    WHERE reply.type='reply' AND reply.review='confirmed'
      AND (task.id IS NULL OR reply.trainer_id IS NOT task.trainer_id)
    LIMIT 1`).get();
  if (invalid) {
    throw new BackupCheckError('A confirmed reply is missing its task or points to a different trainer.');
  }
}

function checkRequestTaskPairs(db) {
  // The forwarded request supplies the task number. Do not require a task
  // for a request that still awaits review or trainer selection.
  const invalid = db.prepare(`SELECT 1 FROM messages AS request
    LEFT JOIN tasks AS task ON task.id=request.id
    WHERE request.type='request' AND request.review='recorded'
      AND (task.id IS NULL OR request.task_id IS NOT task.id OR request.trainer_id IS NOT task.trainer_id)
    LIMIT 1`).get();
  if (invalid) throw new BackupCheckError('A recorded request does not match its task and trainer.');

  // The reverse link matters too: otherwise an orphan task can appear in a
  // reminder or export, but the coordinator cannot find its original card.
  const orphan = db.prepare(`SELECT 1 FROM tasks AS task
    LEFT JOIN messages AS request ON request.id=task.id AND request.task_id=task.id
      AND request.trainer_id=task.trainer_id AND request.type='request' AND request.review='recorded'
    WHERE request.id IS NULL LIMIT 1`).get();
  if (orphan) throw new BackupCheckError('A saved task is missing its matching recorded request.');
}

function checkUnexpectedTaskLinks(db) {
  // Pending proposals belong in candidate_id. A committed task_id on any
  // other kind of message is also flagged as invalid in the Excel archive.
  const invalid = db.prepare(`SELECT 1 FROM messages
    WHERE task_id IS NOT NULL AND review IS NOT 'excluded'
      AND NOT ((type IS 'reply' AND review IS 'confirmed')
        OR (type IS 'request' AND review IS 'recorded'))
    LIMIT 1`).get();
  if (invalid) throw new BackupCheckError('A message that is not a confirmed reply or recorded request has a saved task link.');
}

function checkConfirmedReplyOutcomes(db) {
  // Confirmation always saves an outcome. In particular, NULL must not be
  // treated as a follow-up just because the task's current status is following.
  const missing = db.prepare(`SELECT 1 FROM messages
    WHERE type='reply' AND review='confirmed'
      AND (outcome IS NULL OR outcome COLLATE BINARY NOT IN ('done', 'followup'))
    LIMIT 1`).get();
  if (missing) throw new BackupCheckError('A confirmed reply has a missing or invalid saved outcome.');
}

function checkTaskStatus(db) {
  // Mirror the reply reducer without replaying messages. Use the outcome
  // stored when each reply was confirmed, not the current wording rules.
  const confirmed = `SELECT 1 FROM messages AS reply WHERE ${confirmedLink('reply', 'task')}`;
  const invalid = db.prepare(`SELECT 1 FROM tasks AS task
    WHERE task.status IS NOT (CASE
      WHEN EXISTS (${confirmed} AND reply.outcome='done') THEN 'done'
      WHEN EXISTS (${confirmed}) THEN 'following'
      ELSE 'waiting' END)
    LIMIT 1`).get();
  if (invalid) throw new BackupCheckError('A saved task status disagrees with its confirmed replies.');
}

function checkTaskLastReply(db) {
  // A supported backup from before this migration can have an older pointer;
  // initSchema rebuilds it upon opening the restored copy.
  if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get(lastReplyMigrationKey)) return;
  const invalid = db.prepare(`SELECT 1 FROM tasks AS task
    WHERE task.last_reply_id IS NOT (
      SELECT reply.id FROM messages AS reply WHERE ${confirmedLink('reply', 'task')}
      ORDER BY ${confirmedReplyOrder('reply')} LIMIT 1
    ) LIMIT 1`).get();
  if (invalid) throw new BackupCheckError('A saved task does not reference its latest confirmed reply.');
}

function checkClearedDeadlineState(db) {
  // Older backups have no removal marker. An empty legacy date remains
  // equivalent to no date, and a still-unconfirmed new draft is allowed.
  const hasMarker = db.prepare("PRAGMA table_info('tasks')").all().some(column => column.name === 'due_cleared');
  if (hasMarker && db.prepare("SELECT 1 FROM tasks WHERE due_cleared=1 AND due_at IS NOT NULL AND due_at<>'' LIMIT 1").get()) {
    throw new BackupCheckError('A saved assignment deadline contradicts its removal record. Verify another backup before restoring.');
  }
}

function checkReminderReceipts(db) {
  // Use the same date rules as the sender. A valid receipt may belong to an
  // earlier deadline after rescheduling and need not equal the current one.
  const invalid = db.prepare(`SELECT 1 FROM tasks WHERE last_reminder_for IS NOT NULL
    AND ${sqlDeadline('last_reminder_for')} IS NULL LIMIT 1`).get();
  if (invalid) throw new BackupCheckError('A saved reminder receipt has an invalid deadline; restoring could repeat the reminder.');
}

function warnAboutCardAttempts(db, warn) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='card_id'").get()) {
    const invalidIds = invalidSavedCardIdCount(db);
    if (invalidIds) warn(`Saved Telegram card IDs are invalid: ${invalidIds}. Review the coordinator's chat before resuming delivery.`);
  }
  // The backup may predate tracking these attempts. Inspect it without
  // running the migration, and never infer uncertainty from an empty ID.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='card_creation_unconfirmed'").get()) return;
  const inconsistent = inconsistentCardCount(db);
  if (inconsistent) {
    warn(`Inconsistent saved Telegram card delivery states: ${inconsistent}.`);
    warn("Check the coordinator's Telegram chat or use another verified backup; do not resume automatic card delivery until these records are verified.");
  }
  const { unconfirmed } = pendingCardCounts(db);
  if (!unconfirmed) return;
  warn(`New Telegram cards with unconfirmed delivery: ${unconfirmed}.`);
  warn(`Some cards may already have arrived; review the coordinator's Telegram chat before resuming automatic delivery. After restoring, use ${unconfirmedCardCommand} to see the cards still pending confirmation.`);
}

function warnAboutReminderAttempts(db, warn) {
  // Older supported backups predate attempt tracking. A saved attempt is not
  // a delivery receipt; report unusable rows without changing retry policy.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reminder_unconfirmed'").get()) return;
  const saved = db.prepare('SELECT count(*) AS total FROM reminder_unconfirmed').get().total;
  if (!saved) return;
  const current = db.prepare(unconfirmedReminderCountSql()).get().total;
  if (current) warn(`Telegram reminders with unconfirmed delivery: ${current}.`);
  if (saved > current) {
    warn(`Unreadable or outdated reminder attempts: ${saved - current}.`);
  }
  warn('Some reminders may already have arrived; review the private Telegram chat before resuming scheduled reminders.');
  if (current) warn(`After restoring, use ${unconfirmedReminderCommand} to list current attempts without resending them.`);
}

// These commands share the text-free sendCommandReply receipt format.
function commandReceiptCounts(db, prefixes) {
  const rows = db.prepare('SELECT key,value FROM settings WHERE key GLOB ?');
  let unconfirmed = 0, unreadable = 0;
  for (const prefix of prefixes) {
    for (const { key, value } of rows.iterate(prefix + ':*')) {
      const match = /^(-?[1-9]\d*):([1-9]\d*)$/u.exec(key.slice(prefix.length + 1));
      if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2])) ||
          (value !== '1' && value !== 'unconfirmed')) unreadable++;
      else if (value === 'unconfirmed') unconfirmed++;
    }
  }
  return { unconfirmed, unreadable };
}

function checkPrivateCommandReceipts(db, warn) {
  const { unconfirmed, unreadable } = commandReceiptCounts(db, [
    'sync_report', 'help', 'kpi_holds_report', 'kpi_missing_report',
    'kpi_unplaced_report', 'plan_timing_report', 'plan_dates_report',
    'plan_conflicts_report', 'plan_missing_report', 'plan_preview_report',
    'export_command_notice',
  ]);
  if (unconfirmed) warn(`Saved read-only command replies with unconfirmed delivery: ${unconfirmed}.`);
  if (unreadable) warn(`Unreadable saved read-only command reply receipts: ${unreadable}.`);
  if (unconfirmed || unreadable) {
    warn('These may be older requests. After restoring, send a new /sync or other relevant read-only command for current information; do not replay old requests.');
  }
}

function checkDecisionCommandReceipts(db, warn) {
  const { unconfirmed, unreadable } = commandReceiptCounts(db, ['plan_week_command', 'kpi_hold_command']);
  if (unconfirmed) warn(`Saved plan or KPI decision command replies with unconfirmed delivery: ${unconfirmed}.`);
  if (unreadable) warn(`Unreadable saved plan or KPI decision command reply receipts: ${unreadable}.`);
  if (unconfirmed || unreadable) {
    warn('A local decision may already have been saved; the receipt alone does not prove a decision was made. After restoring, review current state using a new /planpreview or /kpiholds command. Do not replay an old confirmation.');
  }
}

function checkTelegramExcelReceipts(db, warn) {
  let unreadable = 0, unconfirmed = 0;
  for (const { key, value } of db.prepare("SELECT key,value FROM settings WHERE key GLOB 'telegram_export:*'").iterate()) {
    const identifiers = /^telegram_export:([1-9][0-9]*):([1-9][0-9]*)$/u.exec(key);
    const receipt = identifiers && identifiers.slice(1).every(id => Number.isSafeInteger(Number(id)))
      ? readTelegramExcelReceipt(value) : null;
    if (!receipt) unreadable++;
    else if (receipt.state === 'unconfirmed') unconfirmed++;
  }
  if (unreadable) warn(`Unreadable saved Telegram Excel download receipts: ${unreadable}.`);
  if (unconfirmed) warn(`Saved Telegram Excel downloads with unconfirmed delivery: ${unconfirmed}.`);
  if (unreadable || unconfirmed) {
    warn('The file may already have arrived; review the private Telegram chat before requesting another copy.');
  }
}

function checkExportProgress(db, warn) {
  const setting = db.prepare('SELECT value FROM settings WHERE key=?');
  const pending = setting.get('export_pending')?.value;
  const archive = setting.get('export_archive_uploaded')?.value;
  const snapshot = setting.get('export_archive_snapshot')?.value;
  if (pending != null && !validExportGeneration(pending)) {
    throw new BackupCheckError('The saved OneDrive upload queue could not be read. Check another verified backup before resuming uploads.');
  }
  // A newer pending snapshot can leave an older archive receipt behind.
  // Without a pending snapshot, an orphan receipt could be mistaken for the
  // next export's receipt when its generation starts at 1 again.
  if (archive != null && (!validExportGeneration(archive) || pending == null || BigInt(archive) > BigInt(pending))) {
    throw new BackupCheckError('The saved OneDrive archive receipt does not match the pending upload. Do not use it to skip uploading the archive.');
  }
  // The fingerprint describes what reached OneDrive, not necessarily the
  // current cells in the backup. Check the receipt, not the current workbook.
  if (snapshot != null) {
    const receipt = readArchiveSnapshotReceipt(snapshot);
    if (!receipt || receipt.generation !== archive) {
      throw new BackupCheckError('OneDrive archive fingerprint does not match the saved upload receipt.');
    }
  }
  const savedIssue = setting.get('export_last_issue')?.value;
  const issue = readExportAttemptResult(savedIssue);
  if (pending != null && savedIssue !== undefined && !issue) {
    warn('The saved OneDrive upload attempt result could not be read. The upload queue remains pending; review /sync after the next scheduled check.');
  } else if (pending != null && issue?.generation === pending && issue.unconfirmed &&
      (issue.file !== 'archive' || archive !== pending)) {
    const file = issue.file === 'archive' ? 'archive' : 'tracking workbook';
    warn(`The pending OneDrive ${file} upload has no saved confirmation. The file may already exist; review the original OneDrive folder and /sync after restoring.`);
  }
  const { issue: destinationIssue, legacySuccessUnbound, lastDestination, conflict } = readDestinationBinding(setting);
  if (conflict) {
    warn('The pending OneDrive destination conflicts with the last confirmed destination. Automatic retries stay paused; review the original folder before resuming uploads.');
  } else if (destinationIssue === 'unverified') {
    warn('The saved OneDrive destination could not be read. Automatic retries stay paused; review the original folder before resuming uploads.');
  } else if (destinationIssue === 'legacy') {
    warn('A prior OneDrive attempt has no saved destination. Automatic retries stay paused; review the prior files and original folder.');
  } else if (destinationIssue === 'orphan') {
    warn('The saved OneDrive destination has no pending upload. Review the isolated record before resuming uploads.');
  }
  if (legacySuccessUnbound && !destinationIssue) {
    warn('A previous confirmed OneDrive upload has a saved time but no saved destination. Verify and explicitly configure the original drive and folder before resuming uploads.');
  }
  const lastSuccess = setting.get('export_last_success')?.value;
  if (lastDestination && lastSuccess == null) {
    warn('The saved OneDrive last destination has no confirmed upload time. Keep the saved destination bound; review the missing time before resuming uploads.');
  } else if (lastSuccess != null && confirmedAtMillis(lastSuccess, Date.now()) == null) {
    warn('The saved time of the last confirmed OneDrive upload is invalid. Check the system clock and use /sync to review the next confirmed upload.');
  }
  if (pendingExportRetryDelay(setting, pending).unreadable) {
    warn('The saved OneDrive retry delay could not be read. Verify the waiting period before resuming scheduled uploads.');
  }
}

function checkExcludedReview(db) {
  // Exclusion keeps the original reply, but clears its suggested task and
  // unconfirmed outcome. A partial record can otherwise be impossible to reopen.
  const invalid = db.prepare(`SELECT 1 FROM messages WHERE review='excluded'
    AND (type IS NOT 'reply' OR task_id IS NOT NULL OR candidate_id IS NOT NULL
      OR draft IS NOT NULL OR outcome IS NOT NULL) LIMIT 1`).get();
  if (invalid) throw new BackupCheckError('An excluded review record has an invalid type, link, draft, or outcome.');
}

const sourceStat = filename => statSync(filename, { bigint: true, throwIfNoEntry: false });
const sourceChanged = (before, after) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']
  .some(field => before?.[field] !== after?.[field]);

function stageSqlite(filename, staged) {
  const paths = [filename, filename + '-wal'];
  const readStats = () => paths.map(sourceStat);
  try {
    const before = readStats();
    if (!before[0]?.isFile() || (before[1] && !before[1].isFile())) throw Error();
    try {
      copyFileSync(filename, staged);
      if (before[1]) copyFileSync(filename + '-wal', staged + '-wal');
    } finally {
      const after = readStats();
      if (before.some((old, index) => sourceChanged(old, after[index]))) {
        throw new BackupCheckError('The source database or its SQLite journal changed while copying. Check a completed backup from stopped n8n.');
      }
    }
  } catch (error) {
    if (error instanceof BackupCheckError) throw error;
    throw new BackupCheckError('Cannot copy the backup file or its SQLite journal.');
  }
}

function stageArchive(filename, staged) {
  const archive = resolve(filename);
  const before = sourceStat(archive);
  if (!before?.isFile()) throw new BackupCheckError('Cannot read the compressed backup archive.');
  try {
    readArchiveMembers(archive, staged);
  } finally {
    if (sourceChanged(before, sourceStat(archive))) {
      throw new BackupCheckError('The compressed backup archive changed while reading it. Check a completed backup.');
    }
  }
}

function readArchiveMembers(archive, staged) {
  const unreadable = 'Cannot read the compressed backup archive.';
  // Discard any inherited tar/gzip options, and never emit paths, member
  // names, or diagnostics from the archive tools.
  const env = { PATH: process.env.PATH, LC_ALL: 'C' };
  const gzip = spawnSync('gzip', ['-t', '--', archive], { env, stdio: 'ignore' });
  if (gzip.status !== 0) throw new BackupCheckError(unreadable);
  function tar(args, output = 'pipe') {
    const result = spawnSync('tar', ['--force-local', '--gzip', '--file', archive, '--quoting-style=escape', ...args],
      { env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', output, 'ignore'] });
    if (result.status !== 0) throw new BackupCheckError(unreadable);
    return result.stdout;
  }
  const listed = tar(['--list']).split('\n');
  const dbMembers = listed.filter(name => name === 'trainer-tracking.sqlite' || name === './trainer-tracking.sqlite');
  const walMembers = listed.filter(name => name === 'trainer-tracking.sqlite-wal' || name === './trainer-tracking.sqlite-wal');
  if (!dbMembers.length) throw new BackupCheckError('The backup archive has no tracking database at its root.');
  if (dbMembers.length !== 1 || walMembers.length > 1) {
    throw new BackupCheckError('The backup archive has multiple tracking databases or SQLite journals.');
  }
  const members = [...dbMembers, ...walMembers];
  const select = ['--no-recursion', '--no-wildcards', '--anchored'];
  const details = tar(['--list', '--verbose', ...select, '--', ...members]).trimEnd().split('\n');
  if (details.length !== members.length || details.some(line => !line.startsWith('-'))) {
    throw new BackupCheckError('The tracking database and its SQLite journal must be regular archive files.');
  }
  for (const [index, member] of members.entries()) {
    // Stream only these literal members into files we create in the private
    // staging directory; never restore any archive path, links, or permissions.
    const file = openSync(index === 0 ? staged : staged + '-wal', 'wx', 0o600);
    try {
      tar(['--extract', '--to-stdout', ...select, '--', member], file);
    } finally {
      closeSync(file);
    }
  }
}

function trackerJournalWarning(filename) {
  const size = statSync(filename, { throwIfNoEntry: false })?.size ?? 0;
  if (!size) return null;
  // SQLite's WAL header is 32 bytes and each frame is 24 bytes plus a page.
  // https://www.sqlite.org/fileformat.html#wal_file_format
  if (size < 32) return 'header';
  const fd = openSync(filename, 'r');
  try {
    const layout = Buffer.alloc(12);
    if (readSync(fd, layout, 0, layout.length, 0) !== layout.length) return 'unrecognized';
    const magic = layout.readUInt32BE(0);
    const page = layout.readUInt32BE(8);
    if ((magic !== 0x377f0682 && magic !== 0x377f0683) || layout.readUInt32BE(4) !== 3007000 ||
        page < 512 || page > 65536 || (page & (page - 1))) return 'unrecognized';
    return (size - 32) % (24 + page) ? 'frame' : null;
  } finally { closeSync(fd); }
}

function checkBackup(args) {
  const strict = args[0] === '--fail-on-warning';
  const files = strict ? args.slice(1) : args;
  if (files.length !== 1 || !files[0] || files[0].startsWith('-')) {
    throw new BackupCheckError('Usage: npm run check:backup -- [--fail-on-warning] <trainer-tracking.sqlite|n8n-backup.tar.gz>');
  }
  const [filename] = files;
  let warned = false;
  const warn = message => {
    warned = true;
    console.warn(message);
  };
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-check-'));
  const staged = join(dir, 'tracker.sqlite');
  try {
    if (filename.endsWith('.tar.gz')) stageArchive(filename, staged);
    else stageSqlite(filename, staged);
    if (statSync(staged).size === 0) {
      throw new BackupCheckError('The backup contains an empty tracking database. Choose a different backup.');
    }
    const journalWarning = trackerJournalWarning(staged + '-wal');

    // Read a disposable copy so SQLite cannot create journal files beside the backup.
    const db = new DatabaseSync(staged, { readOnly: true });
    try {
      const required = db.prepare(`SELECT count(*) AS total FROM sqlite_schema WHERE type='table'
        AND name IN ('trainers', 'messages', 'tasks', 'settings')`).get().total;
      if (required !== 4) throw new BackupCheckError('This is not a CORDNATOR tracking database.');
      checkSchema(db);
      if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' ||
          db.prepare('PRAGMA foreign_key_check').get()) {
        throw new BackupCheckError('The database or its record links failed the integrity check.');
      }
      checkCardState(db);
      checkConfirmedLinks(db);
      checkRequestTaskPairs(db);
      checkExcludedReview(db);
      checkUnexpectedTaskLinks(db);
      checkConfirmedReplyOutcomes(db);
      checkTaskStatus(db);
      checkTaskLastReply(db);
      checkClearedDeadlineState(db);
      checkReminderReceipts(db);
      checkExportProgress(db, warn);
      checkTelegramExcelReceipts(db, warn);
      const scheduleAsOf = Date.now();
      const scheduled = scheduledCheckTimestamp(db, scheduleAsOf);
      if (scheduled.status === 'unreadable') {
        warn('The saved scheduled-check timestamp could not be read. Review /sync after the next scheduled check.');
      } else if (scheduled.status === 'orphaned') {
        warn('Saved scheduled check records have no scheduled trigger. Review /sync after the next scheduled check.');
      } else if (scheduled.status === 'future') {
        warn('The saved scheduled-check timestamp is in the future. Check the system clock. Review /sync after the next scheduled check.');
      } else if (scheduled.status === 'valid') {
        const start = scheduledExecutionStart(db, scheduled.stamp, scheduleAsOf);
        if (start.status === 'unreadable') {
          warn('The saved actual start of the scheduled check could not be verified. Review /sync after the next scheduled check.');
        } else if (scheduledResult(db, scheduled.stamp, start.stamp, scheduleAsOf).status === 'unreadable') {
          warn('The saved result of the scheduled check could not be verified. Review /sync after the next scheduled check.');
        }
      }
      const summary = dailySummaryProgress(db);
      if (summary?.unreadable) {
        throw new BackupCheckError('Saved daily summary delivery progress is unreadable; the remaining pages may not resume after restoring.');
      }
      if (summary?.unconfirmed) {
        warn(`Unconfirmed daily summary delivery: ${summary.confirmed} of ${summary.total} pages confirmed.`);
        warn("The next page may already have arrived, so that day's summary will not replay automatically. After restoring, use /pending to see current assignments.");
      }
      const { unconfirmedPages, unconfirmedNotices, unreadable } = pendingReportBackupWarnings(db);
      if (unconfirmedPages) warn(`Saved private report records with an unconfirmed page: ${unconfirmedPages}.`);
      if (unconfirmedNotices) warn(`Saved private report recovery notices with unconfirmed delivery: ${unconfirmedNotices}.`);
      if (unreadable) warn(`Unreadable saved private report records: ${unreadable}.`);
      if (unconfirmedPages || unconfirmedNotices || unreadable) {
        warn('After restoring, send a new /pending command if you need the current list.');
      }
      checkPrivateCommandReceipts(db, warn);
      checkDecisionCommandReceipts(db, warn);
      const invalidDeadlines = invalidDeadlineCount(db);
      if (invalidDeadlines) {
        warn(`Open assignments with invalid saved deadlines: ${invalidDeadlines}.`);
        warn(`After restoring, use ${invalidDeadlineCommand} to find them and open the cards to correct their deadlines.`);
      }
      const planDates = planDateBackupWarnings(db);
      if (planDates.deadlines) {
        warn(`Plan assignments with an unusable saved deadline: ${planDates.deadlines} (completed: ${planDates.completed}).`);
      }
      if (planDates.requests) {
        warn(`Plan assignments without a saved deadline or usable request timestamp: ${planDates.requests}.`);
      }
      if (planDates.deadlines || planDates.requests) {
        warn('For trainers using Google Sheets, these assignments may block every linked month, including completed assignments. After restoring, review /sync by trainer and /planpreview by assignment. Do not guess a date.');
      }
      const archiveTimes = db.prepare(`SELECT
        count(*) FILTER (WHERE original_at IS NOT NULL AND ${sqlExactInstant('original_at')} IS NULL) AS originals,
        count(*) FILTER (WHERE ${sqlExactInstant('received_at')} IS NULL) AS forwards
        FROM messages`).get();
      if (archiveTimes.originals || archiveTimes.forwards) {
        if (archiveTimes.originals) warn(`Archived messages with an unusable original timestamp: ${archiveTimes.originals}.`);
        if (archiveTimes.forwards) warn(`Archived messages with an unusable forwarding timestamp: ${archiveTimes.forwards}.`);
        warn('Archive Excel leaves those timestamp cells blank. Check the original conversation before relying on an affected time.');
      }
      if (archiveTimes.forwards) {
        const uncertainCompletion = completionTimingBackupWarningCount(db);
        if (uncertainCompletion) {
          warn(`Completed assignments with uncertain delivery timing: ${uncertainCompletion}.`);
          warn('Completion remains recorded. If a trainer uses Google Sheets, the generated delivery timing cell may remain blank rather than misclassifying lateness. After restoring, review /plantiming id <trainer> and /sync.');
        }
      }
      if (archiveTimes.forwards) {
        const kpiDates = kpiDateBackupWarnings(db);
        if (kpiDates.unplaced) {
          warn(`Recorded KPI evaluations with an unknown month and no usable timestamp: ${kpiDates.unplaced}.`);
          warn('For trainers using Google Sheets, these evaluations may block every linked month. After restoring, review /kpiunplaced id <trainer> and do not guess a month.');
        }
        if (kpiDates.explicit) {
          warn(`Recorded KPI evaluations with an explicit month, unusable timestamps and no active matching hold: ${kpiDates.explicit}.`);
          warn('These evaluations may block their linked monthly workbook. After restoring, review /sync for the affected trainer and month.');
        }
      }
      warnAboutCardAttempts(db, warn);
      warnAboutReminderAttempts(db, warn);
      if (telegramRetryDelayUnreadable(db)) {
        warn('The saved Telegram retry delay could not be read. Verify the waiting period before resuming automatic Telegram delivery.');
      }
      const { pendingWrites, unreadableProgress, unreadableStatuses, unreadablePlanObservations,
        unreadableScoreObservations, unreadableGlobalRetry, unreadableFileRetries } = sheetSyncBackupWarnings(db);
      if (pendingWrites) warn(`Google Sheets workbooks with unconfirmed writes: ${pendingWrites}.`);
      if (unreadableProgress) warn(`Google Sheets workbooks with unreadable saved sync progress: ${unreadableProgress}.`);
      if (unreadableStatuses) warn(`Google Sheets workbooks with unreadable saved sync status: ${unreadableStatuses}.`);
      if (unreadablePlanObservations) {
        warn(`Google Sheets workbooks with unreadable saved protected plan observations: ${unreadablePlanObservations}.`);
      }
      if (unreadableScoreObservations) {
        warn(`Google Sheets workbooks with unreadable saved protected score observations: ${unreadableScoreObservations}.`);
      }
      if (pendingWrites || unreadableProgress || unreadableStatuses || unreadablePlanObservations || unreadableScoreObservations) {
        warn('After restoring, let scheduled sync recheck linked workbooks and review /sync before relying on their status.');
      }
      const invalidGroupedDismissals = invalidGroupedKpiAcknowledgementCount(db);
      if (invalidGroupedDismissals) {
        warn(`Invalid saved grouped KPI dismissals: ${invalidGroupedDismissals}.`);
        warn('Invalid dismissals are not applied. After restoring, check /pending تقييمات مجمعة; an archived group may reappear without syncing its scores.');
      }
      const unreadableKpiHolds = unreadableKpiHoldCount(db);
      if (unreadableKpiHolds) {
        warn(`Unreadable saved Google Sheets KPI holds: ${unreadableKpiHolds}.`);
        warn('Malformed holds are not applied. Review /sync after restoring.');
      }
      const staleHolds = staleKpiHoldCounts(db);
      if (staleHolds.changed) {
        warn(`Saved active Google Sheets KPI holds with a changed evaluation: ${staleHolds.changed}.`);
      }
      if (staleHolds.ineligible) {
        warn(`Saved active Google Sheets KPI holds with no eligible evaluation: ${staleHolds.ineligible}.`);
      }
      if (staleHolds.changed || staleHolds.ineligible) {
        warn('Stale holds are not applied; existing evaluation records remain unchanged. Review /sync after restoring.');
      }
      if (unreadableGlobalRetry) warn('The saved global Google Sheets retry delay could not be read.');
      if (unreadableFileRetries) warn(`Saved Google Sheets workbook retry delays that could not be read: ${unreadableFileRetries}.`);
      if (unreadableGlobalRetry || unreadableFileRetries) {
        warn('Verify the waiting period before resuming scheduled Google Sheets sync.');
      }
      const unreadableWeekDecisions = unreadablePlanWeekDecisionCount(db);
      if (unreadableWeekDecisions) {
        warn(`Unreadable saved Google Sheets plan-week decisions: ${unreadableWeekDecisions}.`);
        warn('Malformed choices are not used. Review /sync after restoring and confirm a replacement with /planweek if needed.');
      }
      const ineligibleWeekChoices = ineligiblePlanWeekChoiceCount(db);
      if (ineligibleWeekChoices) {
        warn(`Saved active Google Sheets plan-week choices without an eligible archived assignment: ${ineligibleWeekChoices}.`);
        warn('These choices are not applied to the current archived records. Workbook bindings were not checked.');
      }
      if (journalWarning === 'header') {
        warn('The tracker SQLite journal has an incomplete header. Recent changes may be missing. Before restoring, verify a complete backup from stopped n8n.');
      } else if (journalWarning === 'unrecognized') {
        warn('The tracker SQLite journal header is not recognized. Before restoring, verify a complete backup from stopped n8n.');
      } else if (journalWarning === 'frame') {
        warn('The tracker SQLite journal ends with an incomplete frame. Recent changes may be missing. Before restoring, verify a complete backup from stopped n8n.');
      }
      console.log('Tracking database passed its local integrity check.');
      const { deliveryConflicts } = deadlineDecisionStatus(db);
      if (deliveryConflicts) {
        console.log(`Open assignments awaiting a delivery deadline decision: ${deliveryConflicts}.`);
        console.log(`After restoring, review them with ${deliveryConflictCommand} in the private coordinator chat.`);
      }
      if (strict && warned) {
        console.error('Review the backup warnings before proceeding.');
        return 2;
      }
      return 0;
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  process.exitCode = checkBackup(process.argv.slice(2));
} catch (error) {
  // Do not echo the filename, SQL errors, or backup contents.
  console.error(error instanceof BackupCheckError ? error.message : 'Cannot read this backup as a valid SQLite database.');
  process.exitCode = 1;
}
