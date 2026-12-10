'use strict';

const { createHash } = require('node:crypto');
const { kpiRow, sheetRecords, sheetText, sheetWeek } = require('./trainer-sheet-data');

const notePrefix = 'متابعة المدربين';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const rowsOf = sheet => sheet.data?.[0]?.rowData ?? [];
const cellsOf = (rows, index) => rows[index]?.values ?? [];
const scalar = value => typeof value === 'number' ? { numberValue: value } : { stringValue: value };
const textOf = cell => cell?.userEnteredValue?.stringValue;
const occupied = cell => cell?.userEnteredValue != null || !!cell?.note;

function owner(cell) {
  const [prefix, key, checksum] = (cell?.note ?? '').split('|');
  return prefix === notePrefix && /^(?:plan|kpi):\d+$/u.test(key) ? { key, checksum } : null;
}

function writeCell(requests, sheetId, rowIndex, columnIndex, cell, key, value) {
  const marker = owner(cell);
  if (marker?.key !== key && occupied(cell)) return;
  const manuallyChanged = marker && marker.checksum !== digest(cell.userEnteredValue ?? null);
  if (value != null && manuallyChanged) return;
  const next = value == null ? null : scalar(value);
  const note = next ? `${notePrefix}|${key}|${digest(next)}` : null;
  if (cell?.note === note || (!note && !marker)) return;
  const update = { updateCells: {
    start: { sheetId, rowIndex, columnIndex },
    rows: [{ values: [next ? { userEnteredValue: next, note } : {}] }],
    fields: manuallyChanged ? 'note' : 'userEnteredValue,note',
  } };
  requests.push(update);
}

function planSections(rows) {
  const sections = rows.flatMap((row, index) => {
    const title = sheetText(textOf(row.values?.[0]));
    const week = title.startsWith('الاسبوع ') ? sheetWeek(title) : 0;
    const headers = cellsOf(rows, index + 1);
    return week && sheetText(textOf(headers[0])) === 'نوع المهمة' &&
      sheetText(textOf(headers[1])) === 'المطلوب بالتحديد' ? [{ week, index, start: index + 2 }] : [];
  });
  return sections.map((section, index) => {
    const next = sections[index + 1];
    return { ...section, end: next ? next.index - 1 : Math.max(section.start + 3, rows.length) };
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

function writePlan(requests, sheet, plans) {
  const rows = rowsOf(sheet);
  const sections = planSections(rows);
  if (sections.map(section => section.week).join(',') !== '1,2,3,4') throw Error('Invalid trainer plan sections');
  const insertions = [];
  // Work bottom up so inserts cannot change coordinates for another week's inserts.
  for (const { week, start, end } of sections.reverse()) {
    const tasks = plans.filter(plan => plan.week === week);
    const desired = new Set(tasks.map(task => `plan:${task.id}`));
    const slots = Array.from({ length: end - start }, (_, offset) => {
      const row = start + offset;
      const cells = cellsOf(rows, row).slice(0, 5);
      const key = cells.map(owner).find(marker => marker?.key.startsWith('plan:'))?.key;
      return { row, cells, key, used: false };
    });
    const extra = [];
    for (const plan of tasks) {
      const key = `plan:${plan.id}`;
      const available = slots.filter(slot => !slot.used);
      const slot = available.find(slot => slot.key === key) ??
        available.find(slot => !slot.key && sheetText(textOf(slot.cells[1])) === sheetText(plan.values[1])) ??
        available.find(slot => !slot.cells.some(occupied));
      if (!slot) { extra.push(plan); continue; }
      slot.used = true;
      plan.values.forEach((value, column) => writeCell(requests, sheet.properties.sheetId, slot.row,
        column, slot.cells[column], key, value));
    }
    for (const slot of slots) {
      if (!slot.key || desired.has(slot.key)) continue;
      slot.cells.forEach((cell, column) => writeCell(requests, sheet.properties.sheetId, slot.row,
        column, cell, slot.key, null));
    }
    extraPlanRows(requests, insertions, sheet, end - 1, extra, cellsOf(rows, end - 1));
  }
  requests.push(...insertions);
}

function writeEvaluations(requests, sheet, week, { plans, evaluations }) {
  const rows = rowsOf(sheet);
  const criteria = new Set();
  const current = new Map();
  for (const evaluation of evaluations.filter(entry => entry.week === week)) {
    const { criterion } = evaluation;
    current.set(criterion, { ...current.get(criterion), ...evaluation });
  }
  for (let index = 0; index < rows.length; index += 1) {
    const cells = cellsOf(rows, index);
    const criterion = kpiRow(textOf(cells[0]));
    if (criterion < 0) continue;
    if (criteria.has(criterion) || !cells[4]?.userEnteredValue?.formulaValue) throw Error('Invalid trainer KPI rows');
    criteria.add(criterion);
    const evaluation = current.get(criterion);
    const tasks = plans.filter(plan => plan.week === week && plan.criterion === criterion);
    const plan = evaluation?.plan ?? [...new Set(tasks.map(task => task.values[1]))].join('\n');
    const key = `kpi:${criterion}`;
    writeCell(requests, sheet.properties.sheetId, index, 2, cells[2], key, plan || null);
    writeCell(requests, sheet.properties.sheetId, index, 3, cells[3], key, evaluation?.score ?? null);
    writeCell(requests, sheet.properties.sheetId, index, 5, cells[5], key, evaluation?.notes || null);
  }
  if (criteria.size !== 9) throw Error('Trainer KPI sheet must contain all nine criteria');
}

function workbookChanges(workbook, trainer, month, records) {
  const [year, monthNumber] = month.split('-');
  const requests = [];
  const sheets = workbook.sheets ?? [];
  const plan = sheets.find(sheet => sheetText(sheet.properties.title) === `خطة المهام - شهر ${Number(monthNumber)}`);
  if (!plan || sheetText(textOf(cellsOf(rowsOf(plan), 1)[1])) !== sheetText(trainer.name)) {
    throw Error(`Trainer ${trainer.id}: plan tab or trainer name does not match ${month}`);
  }
  writePlan(requests, plan, records.plans);
  for (let week = 1; week <= 4; week += 1) {
    const sheet = sheets.find(candidate => sheetText(candidate.properties.title) === `الاسبوع ${week}`);
    const displayedPeriod = sheetText(sheet && textOf(cellsOf(rowsOf(sheet), 4)[1]));
    if (!sheet || !displayedPeriod.startsWith(`${Number(monthNumber)} -`) || !displayedPeriod.endsWith(year)) {
      throw Error(`Trainer ${trainer.id}: KPI week ${week} does not match ${month}`);
    }
    writeEvaluations(requests, sheet, week, records);
  }
  return requests;
}

function sheetTargets(trainers) {
  const targets = [];
  const seen = new Set();
  for (const trainer of trainers) {
    if (trainer.google_sheets == null) continue;
    if (typeof trainer.google_sheets !== 'object' || Array.isArray(trainer.google_sheets)) {
      throw Error(`Trainer ${trainer.id}: google_sheets must map YYYY-MM to spreadsheet IDs`);
    }
    for (const [month, spreadsheetId] of Object.entries(trainer.google_sheets)) {
      if (!/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(month) || typeof spreadsheetId !== 'string' ||
          !/^[\w-]{10,}$/u.test(spreadsheetId) || seen.has(spreadsheetId)) {
        throw Error(`Trainer ${trainer.id}: invalid or duplicate Google Sheets mapping for ${month}`);
      }
      seen.add(spreadsheetId);
      targets.push({ trainer, month, spreadsheetId });
    }
  }
  return targets;
}

async function syncTrainerSheets(db, targets, api, now) {
  if (!targets.length) return;
  if (!api) throw Error('Connect Google Sheets OAuth2 on both Trainer Tracking nodes');
  const failures = [];
  const get = db.prepare('SELECT value FROM settings WHERE key=?');
  const save = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  for (const { trainer, month, spreadsheetId } of targets) {
    try {
      const key = `google_sheets:${spreadsheetId}`;
      const previous = get.get(key)?.value;
      const records = sheetRecords(db, trainer.id, month, now);
      if (!previous && !records.plans.length && !records.evaluations.length) continue;
      const fingerprint = digest([1, trainer.id, trainer.name, month, records]);
      if (previous === fingerprint) continue;
      const workbook = await api.read(spreadsheetId);
      const requests = workbookChanges(workbook, trainer, month, records);
      if (requests.length) {
        // A response can be lost after Google applies the write. Re-read even
        // if a subsequent Telegram correction returns to the prior snapshot.
        save.run(key, 'pending');
        await api.write(spreadsheetId, requests);
      }
      save.run(key, fingerprint);
    } catch (error) {
      failures.push(new Error(`Google Sheets for trainer ${trainer.id} (${month}): ${error.message}`));
    }
  }
  if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
}

module.exports = { sheetTargets, syncTrainerSheets };
