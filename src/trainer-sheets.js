'use strict';

const { createHash } = require('node:crypto');
const { RecordDateError, RecordLinkError, PlanWeekConflictError, kpiLabels, kpiRow, sheetRecordsByMonth, sheetText, sheetWeek } = require('./trainer-sheet-data');
const { transaction } = require('./db');
const { ProviderRequestError, MissingSheetsConfirmationError, UnverifiedSpreadsheetError } = require('./provider-errors');
const { readThrottle, nextThrottle } = require('./provider-throttle');
const { confirmedAtMillis } = require('./sql-timestamps');
const { validCalendarMonth } = require('./dates');

class TemplateError extends Error {
  constructor(message, code, week = null, cell = null, otherCell = null, missingCriteria = null) {
    super(message);
    this.issue = { code, week, cell, ...(otherCell == null ? {} : { otherCell }),
      ...(missingCriteria == null ? {} : { missingCriteria }) };
  }
}

class UnsupportedSubjectRoutingError extends Error {
  constructor(month, trainerId) {
    super(`Google Sheets supports only one workbook per trainer and month; subject routing is not supported (${month}).`);
    this.month = month;
    this.trainerId = trainerId;
  }
}

class InvalidSheetMappingError extends Error {
  constructor(trainerId, kind, month = '') {
    const detail = kind === 'month' ? 'Google Sheets month must use YYYY-MM (nonzero year, month 01–12)'
      : kind === 'id' ? `invalid Google Sheets mapping for ${month}`
        : 'google_sheets must map YYYY-MM to spreadsheet IDs';
    super(`Trainer ${trainerId}: ${detail}`);
    this.trainerId = trainerId;
    this.kind = kind;
    this.month = month;
  }
}

class DuplicateSheetMappingError extends Error {
  constructor(first, second) {
    super(`Duplicate Google Sheets mapping for ${first.id} (${first.month}) and ${second.id} (${second.month})`);
    this.first = first;
    this.second = second;
  }
}

function syncIssue(error, operation) {
  if (error instanceof TemplateError || error instanceof RecordDateError || error instanceof RecordLinkError
      || error instanceof PlanWeekConflictError) return error.issue;
  if (error instanceof MissingSheetsConfirmationError) return { code: 'write_unconfirmed' };
  if (error instanceof UnverifiedSpreadsheetError) return { code: 'read_identity_unverified' };
  if (error instanceof ProviderRequestError) {
    const status = error.status;
    if (status === 401 || status === 403) return { code: 'access', status,
      ...(operation ? { operation } : {}) };
    if (status === 404) return { code: 'not_found', status };
    if (status === 429) return { code: 'rate_limit', status };
    if (status) return { code: 'unavailable', status };
  }
  return { code: 'unavailable' };
}

const progressPrefix = 'google_sheets:';
const progressKey = spreadsheetId => `${progressPrefix}${spreadsheetId}`;
const writePending = 'pending';
const validFingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const protectedCellRecheckMs = 60 * 60_000;
const statusPrefix = 'google_sheets_status:';
const statusKey = spreadsheetId => `${statusPrefix}${spreadsheetId}`;
const throttleKey = 'google_sheets_throttle';
const fileThrottlePrefix = 'google_sheets_file_throttle:';
const fileThrottleKey = spreadsheetId => `${fileThrottlePrefix}${spreadsheetId}`;
function safeProtectedScores(value) {
  const cells = new Map();
  if (Array.isArray(value)) for (const entry of value.slice(0, 36)) {
    if ([1, 2, 3, 4].includes(entry?.week) && typeof entry.cell === 'string' && /^D[1-9]\d{0,6}$/u.test(entry.cell) &&
        (entry.nonNumeric === undefined || entry.nonNumeric === true) &&
        (entry.staleMalformed === undefined || entry.staleMalformed === true) &&
        !(entry.nonNumeric && entry.staleMalformed)) {
      cells.set(`${entry.week}:${entry.cell}`, { week: entry.week, cell: entry.cell,
        ...(entry.nonNumeric === true ? { nonNumeric: true } : {}),
        ...(entry.staleMalformed === true ? { staleMalformed: true } : {}) });
    }
  }
  return [...cells.values()];
}

function safePlanObservation(value, column = 'C') {
  if (!Number.isSafeInteger(value?.count) || value.count < 1 || value.count > 9_999_999 || !Array.isArray(value.cells)) return;
  const { count, cells, afterConfirmedInsert } = value;
  if (afterConfirmedInsert !== undefined && afterConfirmedInsert !== true) return;
  if (cells.length === Math.min(count, 3) && new Set(cells).size === cells.length &&
      cells.every(cell => typeof cell === 'string' && cell[0] === column && /^[1-9]\d{0,6}$/u.test(cell.slice(1)))) {
    return { count, cells, ...(afterConfirmedInsert === true ? { afterConfirmedInsert: true } : {}) };
  }
}

/** @typedef {{count: number, cells: string[], afterConfirmedInsert?: boolean}} PlanObservation */

/** @typedef {{lastSuccess?: string, legacyMapping?: boolean, unreadablePlanObservation?: boolean, unreadableScoreObservation?: boolean, issue?: {code: string, taskId?: number|null, noteId?: number}, protectedPlanDeadlines?: PlanObservation, protectedPlanStatuses?: PlanObservation, stalePlanStatuses?: PlanObservation, stalePlanDeadlines?: PlanObservation, protectedScores?: Array<{week: number, cell: string, nonNumeric?: boolean, staleMalformed?: boolean}>}} SavedSheetStatus */

// A status bound to this workbook's current mapping can prove earlier
// reconciliation even when the separate progress fingerprint is lost.
// Unbound legacy status and a different mapping cannot prove that history.
function hasMappedPending(raw, mapping = undefined) {
  let saved;
  try { saved = JSON.parse(raw); } catch { return false; }
  return validFingerprint(saved?.mapping) && (mapping === undefined || saved.mapping === mapping) &&
    (saved.writeAttemptPending === true || saved.issue?.code === 'write_unconfirmed');
}

function hasMappedHistory(raw, status, mapping = undefined) {
  let saved;
  try { saved = JSON.parse(raw); } catch { return false; }
  return validFingerprint(saved?.mapping) && (mapping === undefined || saved.mapping === mapping) &&
    Boolean(hasMappedPending(raw, mapping) || status.lastSuccess || status.protectedScores?.length || status.protectedPlanDeadlines ||
      status.stalePlanDeadlines || status.protectedPlanStatuses || status.stalePlanStatuses);
}

/** @returns {SavedSheetStatus & {pendingWrite?: boolean, unreadableProgress?: boolean}} */
function lookupSheetStatus(get, spreadsheetId, asOf, mapping) {
  const raw = get.get(statusKey(spreadsheetId))?.value;
  const saved = readSheetStatus(raw, asOf, mapping);
  const progress = get.get(progressKey(spreadsheetId))?.value;
  // A failed re-read can replace the last issue without confirming the write.
  if (progress === writePending) return { ...saved, pendingWrite: true };
  if (saved.issue?.code === 'mapping_changed') return saved;
  if (hasMappedPending(raw, mapping)) {
    return { ...saved, pendingWrite: true, ...(!validFingerprint(progress) ? { unreadableProgress: true } : {}) };
  }
  if (progress !== undefined ? !validFingerprint(progress) : hasMappedHistory(raw, saved, mapping)) {
    return { ...saved, unreadableProgress: true };
  }
  return saved;
}

function sheetSyncStatus(db, spreadsheetId, asOf = Date.now()) {
  return lookupSheetStatus(db.prepare('SELECT value FROM settings WHERE key=?'), spreadsheetId, asOf);
}

/** @returns {SavedSheetStatus} */
function readSheetStatus(value, asOf, mapping) {
  if (value === undefined) return {};
  const unreadable = { issue: { code: 'status_unreadable' } };
  let saved;
  try { saved = JSON.parse(value); } catch { return unreadable; }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return unreadable;
  // Legacy statuses had no mapping identity. Preserve their existing display
  // until the next reconciliation records an identity for the workbook.
  if (saved.mapping !== undefined && !validFingerprint(saved.mapping)) return unreadable;
  if (mapping !== undefined && saved.mapping !== undefined && saved.mapping !== mapping) {
    return { issue: { code: 'mapping_changed' } };
  }
  const { lastSuccess, issue } = saved;
  const validTime = confirmedAtMillis(lastSuccess, asOf) != null;
  const protectedScores = safeProtectedScores(saved.protectedScores);
  const unreadableScores = saved.protectedScores !== undefined &&
    (!Array.isArray(saved.protectedScores) || saved.protectedScores.length !== protectedScores.length);
  const protectedPlanDeadlines = safePlanObservation(saved.protectedPlanDeadlines);
  const stalePlanDeadlines = safePlanObservation(saved.stalePlanDeadlines);
  const protectedPlanStatuses = safePlanObservation(saved.protectedPlanStatuses, 'D');
  const stalePlanStatuses = safePlanObservation(saved.stalePlanStatuses, 'D');
  const previous = { ...(validTime ? { lastSuccess } : {}), ...(protectedScores.length ? { protectedScores } : {}),
    ...(unreadableScores || saved.unreadableScoreObservation === true ? { unreadableScoreObservation: true } : {}),
    ...(protectedPlanDeadlines ? { protectedPlanDeadlines } : {}),
    ...(stalePlanDeadlines ? { stalePlanDeadlines } : {}),
    ...(protectedPlanStatuses ? { protectedPlanStatuses } : {}),
    ...(stalePlanStatuses ? { stalePlanStatuses } : {}),
    ...(saved.unreadablePlanObservation === true || (!protectedPlanDeadlines && saved.protectedPlanDeadlines !== undefined) ||
      (!stalePlanDeadlines && saved.stalePlanDeadlines !== undefined) ||
      (!protectedPlanStatuses && saved.protectedPlanStatuses !== undefined) ||
      (!stalePlanStatuses && saved.stalePlanStatuses !== undefined) ? { unreadablePlanObservation: true } : {}) };
  const legacy = mapping !== undefined && saved.mapping === undefined &&
    Boolean(validTime || protectedScores.length || protectedPlanDeadlines || stalePlanDeadlines || protectedPlanStatuses || stalePlanStatuses)
    ? { legacyMapping: true } : {};
  // Only literal true or absence is valid. A corrupt marker is not a
  // delivery receipt, nor proof that a first write never happened.
  if (saved.writeAttemptPending !== undefined && saved.writeAttemptPending !== true) {
    return { ...previous, ...legacy, issue: { code: 'pending_marker_unreadable' } };
  }
  if ((lastSuccess != null && !validTime) || (issue != null && typeof issue.code !== 'string')) {
    return { ...previous, ...legacy, ...unreadable };
  }
  return { ...previous, ...legacy, ...(issue ? { issue } : {}) };
}

function sheetSyncBackupWarnings(db, asOf = Date.now()) {
  let pendingWrites = 0;
  let unreadableProgress = 0;
  let unreadableStatuses = 0;
  const progressExists = db.prepare('SELECT value FROM settings WHERE key=?');
  let unreadablePlanObservations = 0;
  let unreadableScoreObservations = 0;
  let unreadableGlobalRetry = false;
  let unreadableFileRetries = 0;
  const rows = db.prepare('SELECT key, value FROM settings WHERE key = ? OR key GLOB ? OR key GLOB ? OR key GLOB ?')
    .iterate(throttleKey, `${fileThrottlePrefix}?*`, `${progressPrefix}?*`, `${statusPrefix}?*`);
  for (const { key, value } of rows) {
    if (key === throttleKey) {
      unreadableGlobalRetry = !readThrottle(value);
    } else if (key.startsWith(fileThrottlePrefix)) {
      if (!readThrottle(value)) unreadableFileRetries++;
    } else if (key.startsWith(progressPrefix)) {
      if (value === writePending) pendingWrites++;
      else if (!validFingerprint(value)) unreadableProgress++;
    } else {
      const status = readSheetStatus(value, asOf);
      if (hasMappedHistory(value, status)) {
        const progress = progressExists.get(progressKey(key.slice(statusPrefix.length)))?.value;
        if (progress === undefined) unreadableProgress++;
        if (progress !== writePending && hasMappedPending(value)) pendingWrites++;
      }
      if (['status_unreadable','pending_marker_unreadable'].includes(status.issue?.code)) unreadableStatuses++;
      if ('unreadablePlanObservation' in status && status.unreadablePlanObservation) unreadablePlanObservations++;
      if (status.unreadableScoreObservation) unreadableScoreObservations++;
    }
  }
  return { pendingWrites, unreadableProgress, unreadableStatuses, unreadablePlanObservations, unreadableScoreObservations,
    unreadableGlobalRetry, unreadableFileRetries };
}

function lookupSheetRetry(get, asOf, spreadsheetId = null) {
  const key = spreadsheetId == null ? throttleKey : fileThrottleKey(spreadsheetId);
  const value = get.get(key)?.value;
  const throttle = readThrottle(value);
  return { retryAt: throttle?.until > asOf ? throttle.until : null, unreadable: value !== undefined && !throttle };
}

function sheetRetryStatus(db, asOf, spreadsheetId = null) {
  return lookupSheetRetry(db.prepare('SELECT value FROM settings WHERE key=?'), asOf, spreadsheetId);
}

function sheetDiagnosticsReader(db, asOf) {
  // Each key stays scoped to the visible workbook, but one statement serves
  // both workbook and global diagnostics for this report.
  const get = db.prepare('SELECT value FROM settings WHERE key=?');
  return {
    status: (spreadsheetId, trainer, month) => lookupSheetStatus(get, spreadsheetId, asOf, mappingFingerprint(trainer, month)),
    retry: (spreadsheetId = null) => lookupSheetRetry(get, asOf, spreadsheetId),
  };
}

const notePrefix = 'متابعة المدربين';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const mappingFingerprint = (trainer, month) => digest([trainer.id, trainer.name, month]);
const rowsOf = sheet => sheet.data?.[0]?.rowData ?? [];
const cellsOf = (rows, index) => rows[index]?.values ?? [];
const scalar = value => typeof value === 'number' ? { numberValue: value } : { stringValue: value };
const textOf = cell => cell?.userEnteredValue?.stringValue;
// Sheets may return a calculated result without an entered value, e.g.
// from a neighboring formula. This is not a free cell, even for zero or "".
const calculatedOnly = cell => cell?.userEnteredValue == null && cell?.effectiveValue != null;
const occupied = cell => cell?.userEnteredValue != null || calculatedOnly(cell) || !!cell?.note;

// The namespace is reserved for our cell links. A malformed key must not
// become an unrelated manual note or be treated as a stale managed record.
function validOwnerKey(key) {
  if (typeof key !== 'string') return false;
  if (/^plan:[1-9][0-9]*$/u.test(key)) {
    const id = Number(key.slice(5));
    return Number.isSafeInteger(id) && String(id) === key.slice(5);
  }
  if (/^kpi:(?:0|[1-9][0-9]*)$/u.test(key)) {
    const id = Number(key.slice(4));
    return id < kpiLabels.length && String(id) === key.slice(4);
  }
  return false;
}

function owner(cell) {
  const note = cell?.note ?? '';
  const [prefix, key] = note.split('|', 2);
  if (prefix !== notePrefix || !validOwnerKey(key)) return null;
  // Keep an identifiable row link, but never write or erase a malformed note.
  // Separate lines after a valid checksum belong to the supervisor.
  const parsed = /^([a-f0-9]{64})(?:(\r?\n)([\s\S]*))?$/u.exec(note.slice(prefix.length + key.length + 2));
  return { key, checksum: parsed?.[1], separator: parsed?.[2], annotation: parsed?.[3] };
}

function writeCell(requests, sheetId, rowIndex, columnIndex, cell, key, value) {
  // Even a surviving bot note cannot authorize replacing a calculated-only
  // cell. No spill range is inferred from the response.
  if (calculatedOnly(cell)) return 'protected';
  const marker = owner(cell);
  if (marker?.key !== key && occupied(cell)) return 'protected';
  if (marker && marker.checksum == null) return 'protected';
  const manuallyChanged = marker && marker.checksum !== digest(cell.userEnteredValue ?? null);
  if (value != null && manuallyChanged) return 'protected';
  const next = value == null ? null : scalar(value);
  const annotation = marker?.annotation;
  const note = next
    ? `${notePrefix}|${key}|${digest(next)}${annotation == null ? '' : marker.separator + annotation}`
    : annotation || null;
  if (cell?.note === note || (!note && !marker)) return;
  const update = { updateCells: {
    start: { sheetId, rowIndex, columnIndex },
    rows: [{ values: [next ? { userEnteredValue: next, note } : note ? { note } : {}] }],
    fields: manuallyChanged ? 'note' : 'userEnteredValue,note',
  } };
  requests.push(update);
}

function planSections(rows, rowCount) {
  const sections = rows.flatMap((row, index) => {
    const title = sheetText(textOf(row.values?.[0]));
    // A visible standalone week title is a boundary even if its A/B
    // headings were damaged. Ignoring it could assign the following
    // empty rows to a different week. Incidental longer text is not a
    // standalone title; retain the existing recognized-template logic.
    const standalonePattern = /^الاسبوع(?:\s*:\s*|\s+)([0-9]{1,2}|الاول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر)$/u;
    const headers = cellsOf(rows, index + 1);
    const validHeaders = sheetText(textOf(headers[0])) === 'نوع المهمة' &&
      sheetText(textOf(headers[1])) === 'المطلوب بالتحديد';
    const headingLike = value => standalonePattern.test(value) ||
      (validHeaders && value.startsWith('الاسبوع ') && sheetWeek(value));
    const effective = row.values?.[0]?.effectiveValue;
    const visible = sheetText(effective?.stringValue);
    // A calculated heading is positive evidence of an ambiguous boundary,
    // not a stable literal label. Also reject inconsistent returned labels.
    if (effective != null && title !== visible && (headingLike(title) || headingLike(visible))) {
      throw new TemplateError('Plan week heading is calculated or inconsistent', 'plan_section_heading_calculated', null, `A${index + 1}`);
    }
    const standalone = standalonePattern.exec(title);
    if (standalone && !/^(?:[1-4]|الاول|الثاني|الثالث|الرابع)$/u.test(standalone[1])) {
      // The final section otherwise extends through these extra rows.
      // Never silently reinterpret a fifth (or other unsupported) week.
      throw new TemplateError('Plan heading names an unsupported week', 'plan_section_week_unsupported', null, `A${index + 1}`);
    }
    const week = standalone ? sheetWeek('الاسبوع ' + standalone[1])
      : title.startsWith('الاسبوع ') ? sheetWeek(title) : 0;
    if (standalone && !validHeaders) {
      throw new TemplateError('Plan week heading has invalid following headers', 'plan_section_heading_invalid', week, `A${index + 1}`);
    }
    return week && validHeaders ? [{ week, index, start: index + 2 }] : [];
  });
  return sections.map((section, index) => {
    const next = sections[index + 1];
    return { ...section, end: next ? next.index - 1 : Math.min(rowCount, Math.max(section.start + 3, rows.length)) };
  });
}

function extraPlanRows(requests, insertions, sheet, index, plans, seed) {
  if (!plans.length) return;
  const { sheetId, gridProperties } = sheet.properties;
  const endIndex = index + plans.length;
  if (endIndex > gridProperties.rowCount) {
    insertions.push({ appendDimension: { sheetId, dimension: 'ROWS', length: endIndex - gridProperties.rowCount } });
  }
  insertions.push({ insertDimension: { range: { sheetId, dimension: 'ROWS', startIndex: index, endIndex },
    inheritFromBefore: true } });
  insertions.push({ copyPaste: {
    source: { sheetId, startRowIndex: endIndex, endRowIndex: endIndex + 1, startColumnIndex: 0, endColumnIndex: 5 },
    destination: { sheetId, startRowIndex: index, endRowIndex: endIndex, startColumnIndex: 0, endColumnIndex: 5 },
    pasteType: 'PASTE_FORMAT',
  } });
  for (const column of [0, 3]) {
    if (!seed[column]?.dataValidation) continue;
    insertions.push({ setDataValidation: {
      range: { sheetId, startRowIndex: index, endRowIndex: endIndex, startColumnIndex: column, endColumnIndex: column + 1 },
      rule: seed[column].dataValidation,
    } });
  }
  plans.forEach((plan, offset) => {
    plan.values.forEach((value, column) => writeCell(insertions, sheetId, index + offset, column, null, `plan:${plan.id}`, value));
  });
}

function trackPlanObservation(observation, row, column = 'C') {
  observation.count++;
  // Keep the first three coordinates in sheet order despite bottom-up edits.
  observation.cells.push(`${column}${row + 1}`);
  observation.cells.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  if (observation.cells.length > 3) observation.cells.pop();
}

function verifiedMerges(sheet, week = null) {
  const ranges = sheet.merges ?? [];
  const invalid = () => new TemplateError('Workbook: invalid merged range metadata', 'sheet_merge_invalid', week);
  if (!Array.isArray(ranges)) throw invalid();
  const { rowCount, columnCount } = sheet.properties.gridProperties;
  return ranges.map(range => {
    if (!range || typeof range !== 'object' || Array.isArray(range)) throw invalid();
    const { sheetId = 0, startRowIndex: startRow = 0, endRowIndex: endRow,
      startColumnIndex: startColumn = 0, endColumnIndex: endColumn } = range;
    if (sheetId !== sheet.properties.sheetId ||
        ![startRow, endRow, startColumn, endColumn].every(Number.isSafeInteger) ||
        startRow < 0 || startColumn < 0 || endRow <= startRow || endColumn <= startColumn ||
        endRow > rowCount || endColumn > columnCount) throw invalid();
    return { startRow, endRow, startColumn, endColumn };
  });
}

function writePlan(requests, sheet, plans, protectedDeadlines, staleDeadlines, protectedStatuses, staleStatuses) {
  const rows = rowsOf(sheet);
  const sections = planSections(rows, sheet.properties.gridProperties.rowCount);
  if (sections.map(section => section.week).join(',') !== '1,2,3,4') {
    throw new TemplateError('Invalid trainer plan sections', 'plan_sections');
  }
  // The older template may omit the last three headings. Do not guess
  // unknown labels, but an explicitly recognized heading in the wrong
  // column proves that the fixed-coordinate writes would be unsafe.
  const headingColumns = new Map([
    ['نوع المهمة', 0], ['المطلوب بالتحديد', 1],
    ['اخر موعد للتسليم', 2], ['موعد التسليم', 2],
    ['الحالة', 3], ['حالة التسليم', 3], ['ملاحظات المشرف', 4],
  ]);
  for (const { index, week } of sections) {
    const headers = cellsOf(rows, index + 1);
    for (let column = 2; column < 5; column++) {
      const header = headers[column];
      // The displayed heading can be supplied by a formula or a
      // calculated-only cell. Either recognized label is evidence of a
      // wrong destination; unknown labels remain uninterpreted.
      const labels = [textOf(header), header?.effectiveValue?.stringValue];
      if (labels.some(label => {
        const expected = headingColumns.get(sheetText(label));
        return expected !== undefined && expected !== column;
      })) {
        const position = `${String.fromCharCode(65 + column)}${index + 2}`;
        throw new TemplateError('Plan heading is in the wrong column', 'plan_header_column_mismatch', week, position);
      }
    }
  }
  // Overflow inserts use an existing task slot as their format seed.
  // If the rows between weeks were deleted, end - 1 could be the header
  // or even a row before it. Do not insert into a malformed section.
  for (const { start, end, week } of sections) {
    if (end <= start) throw new TemplateError('Plan week has no valid task slot', 'plan_section_space', week);
  }
  const merges = verifiedMerges(sheet);
  for (const { start, end } of sections) {
    const overlap = merges.find(range => range.startRow < end && range.endRow > start && range.startColumn < 5);
    if (overlap) {
      const column = String.fromCharCode(65 + overlap.startColumn);
      const cell = column + (Math.max(start, overlap.startRow) + 1);
      throw new TemplateError('Plan task cells intersect a merged range', 'sheet_merge_conflict', null, cell);
    }
  }
  // A manually moved or copied task marker outside the writable slots
  // is not a free row or evidence that the original task disappeared.
  // Do not duplicate it or clear the ambiguous copy.
  for (const [row, entry] of rows.entries()) {
    const inSection = sections.some(section => row >= section.start && row < section.end);
    // A KPI cell moved into the active plan is still owned data, not a
    // manual note. Updating the KPI tab could otherwise create a duplicate.
    if ((entry.values ?? []).some(cell => owner(cell)?.key.startsWith('kpi:'))) {
      throw new TemplateError('KPI marker is on the active plan tab', 'plan_kpi_marker', null, `B${row + 1}`);
    }
    if ((entry.values ?? []).some((cell, column) =>
      (!inSection || column >= 5) && owner(cell)?.key.startsWith('plan:'))) {
      throw new TemplateError('Plan task marker is outside expected task slots', 'plan_marker_outside_section', null, `B${row + 1}`);
    }
  }
  const seen = new Map();
  const checked = sections.map(section => ({ ...section,
    slots: Array.from({ length: section.end - section.start }, (_, offset) => {
      const row = section.start + offset;
      const allCells = cellsOf(rows, row);
      const cells = allCells.slice(0, 5);
      // Repeated notes for the same task in one row are normal. Mixed keys
      // or a second row with the same key can be a copy/paste conflict.
      const keys = new Set(cells.map(owner).map(marker => marker?.key).filter(key => key?.startsWith('plan:')));
      const cell = `B${row + 1}`;
      if (keys.size > 1) throw new TemplateError(`Plan row has multiple tasks in ${cell}`, 'plan_row_mixed', null, cell);
      const [key] = keys;
      if (key && seen.has(key)) {
        const otherCell = seen.get(key);
        throw new TemplateError(`Plan rows have the same task in ${otherCell} and ${cell}`,
          'plan_row_duplicate', null, otherCell, cell);
      }
      if (key) seen.set(key, cell);
      return { row, cells, key, empty: !allCells.some(occupied) };
    }),
  }));
  // Moving a task between weeks in one workbook must remove every old
  // ownership marker in the same batch. A damaged checksum protects its
  // cell from cleanup; creating the destination row would leave two links.
  const destinationWeeks = new Map(plans.map(plan => [`plan:${plan.id}`, plan.week]));
  for (const { week, slots } of checked) {
    for (const slot of slots) {
      const destination = destinationWeeks.get(slot.key);
      if (destination == null || destination === week) continue;
      const column = slot.cells.findIndex(cell => {
        const marker = owner(cell);
        return marker?.key === slot.key && (marker.checksum == null || calculatedOnly(cell));
      });
      if (column >= 0) {
        const position = `${String.fromCharCode(65 + column)}${slot.row + 1}`;
        throw new TemplateError('Plan move has a protected source marker', 'plan_move_protected_marker', week, position);
      }
    }
  }
  const insertions = [];
  // Work bottom up so inserts cannot change coordinates for another week's inserts.
  for (const { week, end, slots } of checked.reverse()) {
    const tasks = plans.filter(plan => plan.week === week);
    const desired = new Set(tasks.map(task => `plan:${task.id}`));
    const extra = [];
    const owned = new Map();
    const empty = [];
    for (const slot of slots) {
      if (slot.key) owned.set(slot.key, slot);
      else if (slot.empty) empty.push(slot);
    }
    let nextEmpty = 0;
    for (const plan of tasks) {
      const key = `plan:${plan.id}`;
      // Notes, formulas, or values anywhere in the row can belong to a
      // manual entry. Only our own task marker authorizes reusing that row.
      const existing = owned.get(key);
      if (existing) owned.delete(key);
      const slot = existing ?? empty[nextEmpty++];
      if (!slot) { extra.push(plan); continue; }
      plan.values.forEach((value, column) => {
        const cell = slot.cells[column];
        const result = writeCell(requests, sheet.properties.sheetId, slot.row, column, cell, key, value);
        if (column === 2 && slot.key === key && value != null && result === 'protected' && textOf(cell) !== value) {
          trackPlanObservation(protectedDeadlines, slot.row);
        }
        if (column === 3 && slot.key === key) {
          // A protected status is not evidence of the local task's state.
          // For an unknown local status, cleanup may detach a manually
          // edited value rather than erase it; that also needs a warning.
          const marker = owner(cell);
          const retained = result === 'protected' || (value == null && marker?.checksum &&
            marker.checksum !== digest(cell?.userEnteredValue ?? null));
          if (retained && (value == null ? cell?.userEnteredValue != null || calculatedOnly(cell) : textOf(cell) !== value)) {
            trackPlanObservation(protectedStatuses, slot.row, 'D');
          }
        }
      });
    }
    for (const slot of slots) {
      if (!slot.key || desired.has(slot.key)) continue;
      slot.cells.forEach((cell, column) => {
        const result = writeCell(requests, sheet.properties.sheetId, slot.row, column, cell, slot.key, null);
        if ([2, 3].includes(column) && result === 'protected' && (cell?.userEnteredValue != null || calculatedOnly(cell))) {
          const marker = owner(cell);
          if (marker?.key === slot.key && (marker.checksum == null || calculatedOnly(cell))) {
            if (column === 2) trackPlanObservation(staleDeadlines, slot.row);
            else trackPlanObservation(staleStatuses, slot.row, 'D');
          }
        }
      });
    }
    if (extra.length && merges.some(range => range.startRow < end - 1 && range.endRow > end - 1)) {
      throw new TemplateError('Plan insertion would split a merged range', 'sheet_merge_conflict', null, `B${end}`);
    }
    extraPlanRows(requests, insertions, sheet, end - 1, extra, cellsOf(rows, end - 1));
  }
  requests.push(...insertions);
}

function planTitlesByWeekAndCriterion(plans) {
  /** @type {Map<string, Set<string>>} */
  const groups = new Map();
  for (const { week, criterion, values } of plans) {
    if (criterion == null) continue;
    const key = `${week}:${criterion}`;
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(values[1]);
  }
  return groups;
}

function writeEvaluations(requests, protectedScores, sheet, week, evaluations, planTitles) {
  const rows = rowsOf(sheet);
  const merges = verifiedMerges(sheet, week);
  const criteria = new Set();
  const current = new Map();
  for (const evaluation of evaluations.filter(entry => entry.week === week)) {
    const { criterion } = evaluation;
    current.set(criterion, { ...current.get(criterion), ...evaluation });
  }
  for (let index = 0; index < rows.length; index += 1) {
    const cells = cellsOf(rows, index);
    const criterion = kpiRow(textOf(cells[0]));
    // A moved or copied ownership marker outside the recognized criterion
    // rows or writable columns is ambiguous, not proof the old cell is gone.
    const misplaced = cells.findIndex((cell, column) =>
      (criterion < 0 || ![2, 3, 5].includes(column)) && owner(cell));
    if (misplaced >= 0) {
      const cell = `${misplaced < 6 ? String.fromCharCode(65 + misplaced) : 'A'}${index + 1}`;
      throw new TemplateError('KPI marker is outside expected criterion cells', 'kpi_marker_outside_criterion', week, cell);
    }
    if (criterion < 0) continue;
    const mergedColumn = [2, 3, 5].find(column => merges.some(range =>
      range.startRow <= index && range.endRow > index && range.startColumn <= column && range.endColumn > column));
    if (mergedColumn !== undefined) {
      const cell = `${String.fromCharCode(65 + mergedColumn)}${index + 1}`;
      throw new TemplateError('KPI criterion cells intersect a merged range', 'sheet_merge_conflict', week, cell);
    }
    if (criteria.has(criterion)) {
      const cell = `A${index + 1}`;
      throw new TemplateError(`KPI week ${week}: duplicate criterion in ${cell}`, 'duplicate_criterion', week, cell);
    }
    if (!cells[4]?.userEnteredValue?.formulaValue) {
      const cell = `E${index + 1}`;
      throw new TemplateError(`KPI week ${week}: missing formula in ${cell}`, 'missing_formula', week, cell);
    }
    const key = `kpi:${criterion}`;
    for (const column of [2, 3, 5]) {
      const marker = owner(cells[column]);
      if (marker && marker.key !== key) {
        const cell = `${String.fromCharCode(65 + column)}${index + 1}`;
        throw new TemplateError(`KPI week ${week}: mismatched criterion marker in ${cell}`, 'kpi_row_link', week, cell);
      }
    }
    criteria.add(criterion);
    const evaluation = current.get(criterion);
    const plan = evaluation?.plan ?? Array.from(planTitles.get(`${week}:${criterion}`) ?? []).join('\n');
    writeCell(requests, sheet.properties.sheetId, index, 2, cells[2], key, plan || null);
    const score = evaluation?.score ?? null;
    const existing = cells[3]?.userEnteredValue?.numberValue;
    const result = writeCell(requests, sheet.properties.sheetId, index, 3, cells[3], key, score);
    if (result === 'protected' && score != null && existing !== score) {
      protectedScores.push({ week, cell: `D${index + 1}`,
        ...(Number.isFinite(existing) ? {} : { nonNumeric: true }) });
    } else if (result === 'protected' && score == null && (cells[3]?.userEnteredValue != null || calculatedOnly(cells[3]))) {
      const marker = owner(cells[3]);
      if (marker?.key === key && (marker.checksum == null || calculatedOnly(cells[3]))) {
        // Retain the established stale-link observation flag for both
        // damaged notes and calculated-only cells whose links cannot clear.
        protectedScores.push({ week, cell: `D${index + 1}`, staleMalformed: true });
      }
    }
    writeCell(requests, sheet.properties.sheetId, index, 5, cells[5], key, evaluation?.notes || null);
  }
  if (criteria.size !== kpiLabels.length) {
    const missing = kpiLabels.map((_, index) => index).filter(index => !criteria.has(index));
    throw new TemplateError(`KPI week ${week}: expected nine criteria in column A, found ${criteria.size}`,
      'criteria_count', week, null, null, missing);
  }
}

function uniqueTab(sheets, title, week = null) {
  const matches = sheets.filter(sheet => sheetText(sheet?.properties?.title) === title);
  if (matches.length > 1) {
    const target = week == null ? 'the plan' : `KPI week ${week}`;
    throw new TemplateError(`Workbook: multiple tabs match ${target}`, 'duplicate_sheet_tab', week);
  }
  return matches[0];
}

function movePlanObservationAfterInsert(observation, requests, planSheetId, column = 'C') {
  if (!observation) return observation;
  const rows = observation.cells.map(cell => Number(cell.slice(1)) - 1);
  for (const { insertDimension } of requests) {
    const range = insertDimension?.range;
    if (!range || range.sheetId !== planSheetId || range.dimension !== 'ROWS') continue;
    const { startIndex, endIndex } = range;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i] >= startIndex) rows[i] += endIndex - startIndex;
    }
  }
  const cells = rows.map(row => `${column}${row + 1}`);
  return cells.some((cell, index) => cell !== observation.cells[index])
    ? safePlanObservation({ count: observation.count, cells, afterConfirmedInsert: true }, column) : observation;
}

function verifySheetIdentities(sheets) {
  // Titles select the intended tabs, but write requests address numeric
  // IDs. A response with aliases or invalid IDs cannot authorize a write.
  if (!Array.isArray(sheets)) throw new TemplateError('Workbook: invalid tab identities', 'sheet_id_invalid');
  const seen = new Set();
  for (const sheet of sheets) {
    const id = sheet?.properties?.sheetId;
    if (!Number.isSafeInteger(id) || id < 0) {
      throw new TemplateError('Workbook: invalid tab identity', 'sheet_id_invalid');
    }
    if (seen.has(id)) throw new TemplateError('Workbook: duplicate tab identity', 'sheet_id_duplicate');
    seen.add(id);
  }
}

function verifyGridOrigin(sheet, week = null) {
  // This reader requests the entire tab. Its cell indexes are meaningful
  // only with one grid block beginning at A1 (omitted offsets mean zero).
  const data = sheet.data;
  const grid = Array.isArray(data) && data.length === 1 ? data[0] : null;
  if (!grid || !Array.isArray(grid.rowData) ||
      (grid.startRow !== undefined && grid.startRow !== 0) ||
      (grid.startColumn !== undefined && grid.startColumn !== 0)) {
    throw new TemplateError('Workbook: grid does not have a verified A1 origin', 'sheet_grid_origin', week);
  }
  const { rowCount, columnCount } = sheet.properties?.gridProperties ?? {};
  const dimensions = () => new TemplateError('Workbook: invalid or inconsistent grid dimensions', 'sheet_grid_dimensions', week);
  if (!Number.isSafeInteger(rowCount) || rowCount < 1 ||
      !Number.isSafeInteger(columnCount) || columnCount < (week == null ? 5 : 6) ||
      grid.rowData.length > rowCount) throw dimensions();
  // A malformed value can't prove a cell is empty. Validate returned
  // row/cell shapes before the planner can reuse or clear any cell.
  const object = value => value != null && typeof value === 'object' && !Array.isArray(value);
  const invalid = () => new TemplateError('Workbook: invalid row or cell data', 'sheet_grid_shape', week);
  for (const [rowIndex, row] of grid.rowData.entries()) {
    if (!object(row) || (row.values !== undefined && !Array.isArray(row.values))) throw invalid();
    if ((row.values?.length ?? 0) > columnCount) throw dimensions();
    for (const [columnIndex, cell] of (row.values ?? []).entries()) {
      // A sparse array slot is an omitted position, not a returned value.
      if (cell === undefined) continue;
      if (!object(cell) ||
          (cell.note != null && typeof cell.note !== 'string') ||
          (cell.userEnteredValue != null && !object(cell.userEnteredValue)) ||
          (cell.effectiveValue != null && !object(cell.effectiveValue)) ||
          (cell.dataValidation != null && !object(cell.dataValidation))) throw invalid();
      if (cell.note?.startsWith(notePrefix + '|') && !validOwnerKey(cell.note.split('|', 2)[1])) {
        const position = `${columnIndex < 6 ? String.fromCharCode(65 + columnIndex) : 'A'}${rowIndex + 1}`;
        throw new TemplateError('Workbook: invalid ownership marker key', 'sheet_marker_key_invalid', week, position);
      }
    }
  }
}

function workbookChanges(workbook, trainer, month, records) {
  const [year, monthNumber] = month.split('-');
  const requests = [];
  const protectedScores = [];
  const protectedPlanDeadlines = { count: 0, cells: [] };
  const stalePlanDeadlines = { count: 0, cells: [] };
  const protectedPlanStatuses = { count: 0, cells: [] };
  const stalePlanStatuses = { count: 0, cells: [] };
  const sheets = workbook.sheets ?? [];
  verifySheetIdentities(sheets);
  const plan = uniqueTab(sheets, `خطة المهام - شهر ${Number(monthNumber)}`);
  if (!plan) {
    throw new TemplateError(`Trainer ${trainer.id}: missing plan tab for ${month}`, 'plan_tab_missing');
  }
  verifyGridOrigin(plan);
  if (sheetText(textOf(cellsOf(rowsOf(plan), 1)[1])) !== sheetText(trainer.name)) {
    throw new TemplateError(`Trainer ${trainer.id}: trainer name in B2 does not match ${month}`, 'plan_trainer_name');
  }
  writePlan(requests, plan, records.plans, protectedPlanDeadlines, stalePlanDeadlines, protectedPlanStatuses, stalePlanStatuses);
  const planTitles = planTitlesByWeekAndCriterion(records.plans);
  for (let week = 1; week <= 4; week += 1) {
    const sheet = uniqueTab(sheets, `الاسبوع ${week}`, week);
    if (!sheet) {
      throw new TemplateError(`Trainer ${trainer.id}: missing KPI week ${week} tab`, 'kpi_tab_missing', week);
    }
    verifyGridOrigin(sheet, week);
    const displayedPeriod = sheetText(textOf(cellsOf(rowsOf(sheet), 4)[1]));
    const period = /^(\d{1,2})\s*[-‐‑‒–—−]\s*(\d{4})$/u.exec(displayedPeriod);
    if (!period || Number(period[1]) !== Number(monthNumber) || period[2] !== year) {
      throw new TemplateError(`Trainer ${trainer.id}: KPI week ${week} does not match ${month}`, 'kpi_period_mismatch', week);
    }
    writeEvaluations(requests, protectedScores, sheet, week, records.evaluations, planTitles);
  }
  return { requests, protectedScores, protectedPlanDeadlines, stalePlanDeadlines, protectedPlanStatuses, stalePlanStatuses, planSheetId: plan.properties.sheetId };
}

function sheetTargets(trainers) {
  const targets = [];
  const seen = new Map();
  for (const trainer of trainers) {
    if (trainer.google_sheets == null) continue;
    if (typeof trainer.google_sheets !== 'object' || Array.isArray(trainer.google_sheets)) {
      throw new InvalidSheetMappingError(trainer.id, 'shape');
    }
    for (const [month, spreadsheetId] of Object.entries(trainer.google_sheets)) {
      if (!validCalendarMonth(month)) {
        throw new InvalidSheetMappingError(trainer.id, 'month');
      }
      if (spreadsheetId != null && typeof spreadsheetId === 'object') {
        throw new UnsupportedSubjectRoutingError(month, trainer.id);
      }
      if (typeof spreadsheetId !== 'string' || !/^[\w-]{10,}$/u.test(spreadsheetId)) {
        throw new InvalidSheetMappingError(trainer.id, 'id', month);
      }
      const mapping = { id: trainer.id, month };
      const before = seen.get(spreadsheetId);
      if (before) throw new DuplicateSheetMappingError(before, mapping);
      seen.set(spreadsheetId, mapping);
      targets.push({ trainer, month, spreadsheetId });
    }
  }
  return targets;
}

async function syncTrainerSheets(db, targets, api, now, clock = Date.now, { recheckProtectedCells = false } = {}) {
  if (!targets.length) return;
  if (!api) throw Error('Connect Google Sheets OAuth2 on both Trainer Tracking nodes');
  const failures = [];
  const get = db.prepare('SELECT value FROM settings WHERE key=?');
  const storedThrottle = get.get(throttleKey)?.value;
  const throttle = readThrottle(storedThrottle);
  if (throttle?.until > clock()) return;
  const save = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const remove = db.prepare('DELETE FROM settings WHERE key=? AND value=?');
  const targetsByTrainer = new Map();
  const recordsByTrainer = new Map();
  let limited = false;
  let reconciled = false;
  for (const target of targets) {
    const { trainer, month } = target;
    if (!targetsByTrainer.has(trainer.id)) targetsByTrainer.set(trainer.id, new Map());
    targetsByTrainer.get(trainer.id).set(month, target);
  }
  for (const { trainer, month, spreadsheetId } of targets) {
    const fileKey = fileThrottleKey(spreadsheetId);
    const storedFileThrottle = get.get(fileKey)?.value;
    const fileThrottle = readThrottle(storedFileThrottle);
    const asOf = clock();
    if (fileThrottle?.until > asOf) continue;
    // Clear an expired valid pause, but keep a damaged pause visible
    // until this workbook actually reconciles or a new pause replaces it.
    const clearFileThrottle = (reconciled = false) => {
      if (storedFileThrottle !== undefined && (fileThrottle || reconciled)) remove.run(fileKey, storedFileThrottle);
    };
    const mapping = mappingFingerprint(trainer, month);
    const savedStatus = get.get(statusKey(spreadsheetId))?.value;
    const status = readSheetStatus(savedStatus, asOf, mapping);
    const damagedSavedStatus = ['status_unreadable','pending_marker_unreadable'].includes(status.issue?.code);
    // A failed or skipped check cannot bind a legacy success to this mapping.
    const mappedSuccess = status.legacyMapping ? undefined : status.lastSuccess;
    const saveStatus = value => save.run(statusKey(spreadsheetId), JSON.stringify({ ...value, mapping }));
    let observedScores = status.legacyMapping ? undefined : status.protectedScores;
    let unreadableScoreObservation = status.unreadableScoreObservation;
    let observedPlanDeadlines = status.legacyMapping ? undefined : status.protectedPlanDeadlines;
    let observedStaleDeadlines = status.legacyMapping ? undefined : status.stalePlanDeadlines;
    let observedPlanStatuses = status.legacyMapping ? undefined : status.protectedPlanStatuses;
    let observedStaleStatuses = status.legacyMapping ? undefined : status.stalePlanStatuses;
    let unreadablePlanObservation = status.unreadablePlanObservation;
    let operation;
    let pendingAttempt = hasMappedPending(savedStatus, mapping);
    try {
      const key = progressKey(spreadsheetId);
      const previous = get.get(key)?.value;
      if (!recordsByTrainer.has(trainer.id)) {
        try {
          const currentTargets = targetsByTrainer.get(trainer.id);
          recordsByTrainer.set(trainer.id, { months: sheetRecordsByMonth(db, trainer.id, [...currentTargets.keys()], now, currentTargets) });
        } catch (error) {
          recordsByTrainer.set(trainer.id, { error });
        }
      }
      const snapshot = recordsByTrainer.get(trainer.id);
      if ('error' in snapshot) throw snapshot.error;
      const records = snapshot.months.get(month);
      if (records.error) throw records.error;
      if (previous === undefined && !hasMappedHistory(savedStatus, status, mapping) && !records.plans.length && !records.evaluations.length) {
        if (status.issue && status.issue.code !== 'mapping_changed' && !damagedSavedStatus) saveStatus({ lastSuccess: mappedSuccess, protectedScores: observedScores,
          protectedPlanDeadlines: observedPlanDeadlines, stalePlanDeadlines: observedStaleDeadlines, protectedPlanStatuses: observedPlanStatuses, stalePlanStatuses: observedStaleStatuses, unreadablePlanObservation, unreadableScoreObservation });
        clearFileThrottle();
        continue;
      }
      const fingerprint = digest([1, trainer.id, trainer.name, month, records]);
      // A fresh read can confirm a manual repair or rebuild a damaged
      // protection observation. Do not poll healthy files for either.
      const recheckDue = recheckProtectedCells &&
        (status.protectedScores?.length || status.protectedPlanDeadlines || status.stalePlanDeadlines || status.protectedPlanStatuses || status.stalePlanStatuses || status.unreadablePlanObservation || unreadableScoreObservation) &&
        (!status.lastSuccess || asOf - Date.parse(status.lastSuccess) >= protectedCellRecheckMs);
      if (previous === fingerprint && !status.issue && !recheckDue && !pendingAttempt) {
        // Only an exact, confirmed snapshot proves which mapping produced a
        // legacy success. Preserve its saved time and observations as-is.
        if (status.legacyMapping && !status.unreadablePlanObservation && !status.unreadableScoreObservation) {
          db.prepare('UPDATE settings SET value=? WHERE key=? AND value=?')
            .run(JSON.stringify({ ...JSON.parse(savedStatus), mapping }), statusKey(spreadsheetId), savedStatus);
        }
        clearFileThrottle();
        continue;
      }
      operation = 'read';
      const workbook = await api.read(spreadsheetId);
      operation = undefined;
      const { requests, protectedScores, protectedPlanDeadlines, stalePlanDeadlines, protectedPlanStatuses, stalePlanStatuses, planSheetId } = workbookChanges(workbook, trainer, month, records);
      // A successful read establishes which manual scores were kept, even
      // if a later write to other cells fails. A failed read proves nothing.
      observedScores = protectedScores.length ? protectedScores : undefined;
      unreadableScoreObservation = undefined;
      observedPlanDeadlines = safePlanObservation(protectedPlanDeadlines);
      observedStaleDeadlines = safePlanObservation(stalePlanDeadlines);
      observedPlanStatuses = safePlanObservation(protectedPlanStatuses, 'D');
      observedStaleStatuses = safePlanObservation(stalePlanStatuses, 'D');
      unreadablePlanObservation = undefined;
      if (requests.length) {
        // A response can be lost after Google applies the write. Re-read even
        // if a subsequent Telegram correction returns to the prior snapshot.
        // Keep redundant, mapping-bound evidence before contacting Google.
        // Both records commit atomically; the marker survives loss of either
        // the write receipt or the separate progress fingerprint.
        transaction(db, () => {
          save.run(key, writePending);
          saveStatus({ lastSuccess: mappedSuccess, protectedScores: observedScores,
            protectedPlanDeadlines: observedPlanDeadlines, stalePlanDeadlines: observedStaleDeadlines,
            protectedPlanStatuses: observedPlanStatuses, stalePlanStatuses: observedStaleStatuses, writeAttemptPending: true });
        });
        pendingAttempt = true;
        operation = 'write';
        await api.write(spreadsheetId, requests);
        operation = undefined;
        // A lost reply leaves the last-read coordinates intact until re-read.
        observedPlanDeadlines = movePlanObservationAfterInsert(observedPlanDeadlines, requests, planSheetId);
        observedStaleDeadlines = movePlanObservationAfterInsert(observedStaleDeadlines, requests, planSheetId);
        observedPlanStatuses = movePlanObservationAfterInsert(observedPlanStatuses, requests, planSheetId, 'D');
        observedStaleStatuses = movePlanObservationAfterInsert(observedStaleStatuses, requests, planSheetId, 'D');
      }
      transaction(db, () => {
        save.run(key, fingerprint);
        saveStatus({ lastSuccess: new Date(clock()).toISOString(), protectedScores: observedScores,
          protectedPlanDeadlines: observedPlanDeadlines, stalePlanDeadlines: observedStaleDeadlines, protectedPlanStatuses: observedPlanStatuses, stalePlanStatuses: observedStaleStatuses });
        clearFileThrottle(true);
      });
      reconciled = true;
    } catch (error) {
      const issue = syncIssue(error, operation);
      limited = issue.code === 'rate_limit';
      transaction(db, () => {
        // Do not silently replace damaged status evidence on an unsuccessful
        // verification. A fresh verified write attempt may supersede it.
        if (!damagedSavedStatus || pendingAttempt) {
          saveStatus({ lastSuccess: mappedSuccess, protectedScores: observedScores,
            protectedPlanDeadlines: observedPlanDeadlines, stalePlanDeadlines: observedStaleDeadlines, protectedPlanStatuses: observedPlanStatuses, stalePlanStatuses: observedStaleStatuses, unreadablePlanObservation, unreadableScoreObservation, issue, ...(pendingAttempt ? { writeAttemptPending: true } : {}) });
        }
        // 503 can be specific to a complex spreadsheet. Back off just that file.
        if ('status' in issue && issue.status === 503) {
          save.run(fileKey, JSON.stringify(nextThrottle(fileThrottle, error.retryAfterSeconds, clock(), error.retryAfterAt)));
        } else {
          clearFileThrottle();
          if (limited) {
            save.run(throttleKey, JSON.stringify(nextThrottle(throttle, error.retryAfterSeconds, clock(), error.retryAfterAt)));
          }
        }
      });
      failures.push(new Error(`Google Sheets for trainer ${trainer.id} (${month}): ${error.message}`));
      // The same Sheets credential serves every target. Don't amplify a quota error.
      if (limited) break;
    }
  }
  // No-op or failed passes do not show that a damaged global delay is stale.
  if (storedThrottle !== undefined && !limited && (throttle || (reconciled && !failures.length))) {
    remove.run(throttleKey, storedThrottle);
  }
  if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
}

module.exports = { sheetTargets, syncTrainerSheets, sheetSyncStatus, sheetSyncBackupWarnings, sheetRetryStatus,
  sheetDiagnosticsReader, UnsupportedSubjectRoutingError, DuplicateSheetMappingError, InvalidSheetMappingError };
