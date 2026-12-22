'use strict';

const { createRequire } = require('node:module');
const assert = require('node:assert/strict');
// CI's Worker smoke runs after npm ci --omit=dev. Resolve the ZIP reader as
// a dependency of the actual workbook writer, not of the test-only ExcelJS.
const { unzipSync, strFromU8 } = createRequire(require.resolve('write-excel-file/universal'))('fflate');

// This probe recognizes the generated archive format only. Confirm the
// shared text is referenced from the archive's message-text column (B).
function archiveWorkbookTextCount(bytes, text) {
  const entries = unzipSync(bytes);
  assert.ok(entries['xl/sharedStrings.xml'] && entries['xl/worksheets/sheet1.xml'],
    'expected the generated archive worksheet and its shared strings');
  const strings = [...strFromU8(entries['xl/sharedStrings.xml'])
    .matchAll(/<si>[\s\S]*?<t(?:\s[^>]*)?>([\s\S]*?)<\/t>[\s\S]*?<\/si>/gu)];
  const index = strings.findIndex(item => item[1] === text);
  const sheet = strFromU8(entries['xl/worksheets/sheet1.xml']);
  if (index < 0) return 0;
  const cell = new RegExp(`<c\\b[^>]*\\br="B[0-9]+"[^>]*><v>${index}</v></c>`, 'gu');
  return [...sheet.matchAll(cell)].length;
}

module.exports = { archiveWorkbookTextCount };
