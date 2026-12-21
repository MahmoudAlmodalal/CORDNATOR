'use strict';

const assert = require('node:assert/strict');
const { lstatSync, readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const ExcelJS = require('exceljs');

const transcript = 'اقرأني.txt';
const before = 'متابعة التكليفات قبل تأكيد الموعد.xlsx';
const after = 'متابعة التكليفات.xlsx';
const revision = 'revision.txt';

async function check(directory, expectedRevision) {
  assert.ok(directory && /^[0-9a-f]{40}$/u.test(expectedRevision ?? ''),
    'Supply the staged synthetic files directory and its full source revision.');
  assert.ok(lstatSync(directory).isDirectory(), 'The staged download must be a directory.');
  const names = [transcript, before, after, revision];
  assert.deepEqual(readdirSync(directory).sort(), names.sort(), 'Unexpected files in the synthetic download.');
  for (const name of names) {
    const info = lstatSync(join(directory, name));
    assert.ok(info.isFile() && info.size > 0, 'The download must contain four non-empty regular files.');
  }
  assert.ok(readFileSync(join(directory, revision), 'utf8').split(/\r?\n/u).includes('Source revision: ' + expectedRevision),
    'The staged source revision does not match the checked-out commit.');
  const walkthrough = readFileSync(join(directory, transcript), 'utf8');
  assert.match(walkthrough, /بيانات تجريبية فقط/u);
  assert.equal((walkthrough.match(/حان موعد تكليف/gu) ?? []).length, 1, 'The walkthrough must show exactly one reminder.');

  for (const [filename, wantedDeadline] of [[before, null], [after, '2026-01-16 14:00:00']]) {
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(join(directory, filename));
    const sheet = book.getWorksheet('متابعة التكليفات');
    assert.ok(book.worksheets.length === 1 && sheet?.rowCount === 2, 'Expected one sheet with one synthetic assignment.');
    assert.equal(sheet.getCell('D2').value, wantedDeadline, 'Unexpected deadline in the staged workbook.');
    assert.equal(sheet.getCell('E2').value, 'بانتظار الرد', 'The staged assignment must stay open.');
  }
}

const [directory, expectedRevision, ...extra] = process.argv.slice(2);
Promise.resolve().then(() => {
  assert.equal(extra.length, 0, 'Supply only the staged directory and its source revision.');
  return check(directory, expectedRevision);
}).then(
  () => console.log('Verified the exact staged synthetic download files.'),
  error => { console.error(error.message); process.exitCode = 1; },
);
