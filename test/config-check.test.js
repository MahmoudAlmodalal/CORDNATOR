'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

test('the config check uses runtime validation without credentials or private values in its output', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-config-check-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'trainers.json');
  const script = resolve(__dirname, '../scripts/check-config.js');
  const check = input => {
    writeFileSync(file, input, { mode: 0o600 });
    return spawnSync(process.execPath, [script, file], { cwd: dir, env: {}, encoding: 'utf8' });
  };
  const trainer = { id: 'trainer', name: 'اسم تجريبي', telegram_id: '775555555', google_sheets: { '2026-01': 'fake-private-sheet' } };
  let result = check(JSON.stringify([trainer]));
  assert.equal(result.status, 0);
  assert.match(result.stdout, /1 trainer\(s\), 1 Google Sheets mapping\(s\)/u);
  assert.doesNotMatch(result.stdout, /fake-private-sheet|775555555|اسم تجريبي/u);

  result = check('{ "secret-fixture":');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not valid JSON/u);
  assert.doesNotMatch(result.stderr, /secret-fixture/u);

  result = check(JSON.stringify([{ ...trainer, google_sheets: { 'private-invalid-key': 'fake-private-sheet' } }]));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Google Sheets month must use YYYY-MM/u);
  assert.doesNotMatch(result.stderr, /private-invalid-key|fake-private-sheet/u);

  result = check(JSON.stringify([{ ...trainer, google_sheets: { '0000-01': 'fake-private-sheet' } }]));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Google Sheets month must use YYYY-MM/u);
  assert.doesNotMatch(result.stderr, /fake-private-sheet/u);

  result = check(JSON.stringify([{ ...trainer, google_sheets: { '0001-01': 'fake-private-sheet' } }]));
  assert.equal(result.status, 0);

  for (const mapping of [['first-private-sheet', 'second-private-sheet'],
    { 'مادة خاصة': 'first-private-sheet' }]) {
    result = check(JSON.stringify([{ ...trainer, google_sheets: { '2026-01': mapping } }]));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /supports only one workbook per trainer and month; subject routing is not supported/u);
    assert.doesNotMatch(result.stderr, /private-sheet|مادة خاصة|775555555/u);
  }

  result = check(JSON.stringify([trainer, { ...trainer, id: 'alternate', telegram_id: Number(trainer.telegram_id) }]));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Trainers trainer and alternate share a Telegram user ID/u);
  assert.doesNotMatch(result.stderr, /775555555/u);
});

test('the optional env-file check rejects mismatched and invalid coordinator IDs without printing values', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-coordinator-check-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'trainers.json');
  const envFile = join(dir, 'local settings.env');
  const script = resolve(__dirname, '../scripts/check-config.js');
  writeFileSync(file, '[]');
  const check = (user, chat) => {
    writeFileSync(envFile, `BOT_DOMAIN=not-for-output.example\nCOORDINATOR_TELEGRAM_ID=${user}\nCOORDINATOR_CHAT_ID=${chat}\n`);
    const result = spawnSync(process.execPath, [script, '--coordinator-env', envFile, file], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.doesNotMatch(result.stdout + result.stderr, /not-for-output|775555555|887777777|9007199254740992/u);
    return result;
  };
  const good = check('"775555555"', '775555555 # private chat');
  assert.equal(good.status, 0);
  assert.match(good.stdout, /Coordinator IDs valid/u);
  for (const [user, chat] of [
    ['775555555', '887777777'], ['0', '0'], ['0775555555', '0775555555'],
    ['9007199254740992', '9007199254740992'], ['775555555', ''],
  ]) {
    const bad = check(user, chat);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /same positive private Telegram ID/u);
  }
  const missing = spawnSync(process.execPath, [script, file, '--coordinator-env', 'private-file-name'], { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Cannot read the environment file/u);
  assert.doesNotMatch(missing.stderr, /private-file-name/u);
});
