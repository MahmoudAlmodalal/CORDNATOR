'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

test('config help needs no files and duplicate file options fail before either is read', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-config-help-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = resolve(__dirname, '../scripts/check-config.js');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: dir, env: {}, encoding: 'utf8' });
  const help = run('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Checks local configuration only/u);
  for (const flag of ['--coordinator-env', '--cloudflare-env', '--onedrive-env']) {
    assert.ok(help.stdout.includes(flag));
    for (const args of [[flag, 'private-first-path', flag, 'private-last-path'],
      [flag + '=private-first-path', flag + '=private-last-path']]) {
      const duplicate = run('private-trainers-path', ...args);
      assert.equal(duplicate.status, 1);
      assert.equal(duplicate.stdout, '');
      assert.ok(duplicate.stderr.includes('Use ' + flag + ' at most once.'));
      assert.doesNotMatch(duplicate.stderr, /private-|Cannot read/u);
    }
  }
  assert.doesNotMatch(help.stderr, /Cannot read/u);
});

test('the config check uses runtime validation without credentials or private values in its output', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-config-check-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'trainers.json');
  const script = resolve(__dirname, '../scripts/check-config.js');
  const check = input => {
    writeFileSync(file, input, { mode: 0o600 });
    // Node 22 warns about SQLite on stderr; the fixture checks the CLI diagnostic.
    return spawnSync(process.execPath, [script, file], { cwd: dir, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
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

  result = check(JSON.stringify([{ ...trainer, id: 'private-invisible-label', name: ' \u200f\u200b ' }]));
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 'Each trainer name must contain a visible character');
  assert.equal(result.stdout, '');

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

test('every environment preflight validates both expected OneDrive identifiers without printing their values', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-expected-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'trainers.json'), envFile = join(dir, 'fixture-private-target.env');
  const script = resolve(__dirname, '../scripts/check-config.js');
  writeFileSync(file, '[]');
  const shared = 'COORDINATOR_TELEGRAM_ID=775555555\nCOORDINATOR_CHAT_ID=775555555\nTELEGRAM_BOT_TOKEN=sample-private-token\nTELEGRAM_WEBHOOK_SECRET=sample-private-secret\n';
  const ms = 'MS_CLIENT_ID=sample-private-client\nMS_CLIENT_SECRET=sample-private-password\nMS_REFRESH_TOKEN=sample-private-refresh\n';
  const drive = 'ONEDRIVE_EXPECTED_DRIVE_ID=sample-private-drive\n';
  const folder = 'ONEDRIVE_EXPECTED_FOLDER_ID=sample-private-folder\n';
  const verify = (contents, options) => {
    writeFileSync(envFile, contents, { mode: 0o600 });
    const original = readFileSync(envFile);
    const result = spawnSync(process.execPath, [script, file, ...options], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-private|sample-private|775555555/u);
    assert.deepEqual(readFileSync(envFile), original);
    return result;
  };
  const invalid = /set both ONEDRIVE_EXPECTED_DRIVE_ID and ONEDRIVE_EXPECTED_FOLDER_ID to valid identifiers/u;
  const passed = /expected OneDrive destination fields valid locally; identity and connection were not checked/u;
  for (const flag of ['--coordinator-env', '--cloudflare-env', '--onedrive-env']) {
    const options = [flag, envFile];
    const baseline = shared + (flag === '--onedrive-env' ? ms : '');
    for (const contents of [drive, folder, drive + 'ONEDRIVE_EXPECTED_FOLDER_ID="../sample-private-folder"\n',
      folder + 'ONEDRIVE_EXPECTED_DRIVE_ID=" "\n']) {
      const result = verify(baseline + contents, options);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, invalid);
      assert.doesNotMatch(result.stdout, /Configuration valid/u);
    }
    for (const contents of ['', 'ONEDRIVE_EXPECTED_DRIVE_ID=\nONEDRIVE_EXPECTED_FOLDER_ID=""\n']) {
      const result = verify(baseline + contents, options);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, passed);
    }
    const result = verify(baseline + drive + folder, options);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, passed);
  }
  const combined = verify(shared + ms + drive + folder,
    ['--coordinator-env', envFile, '--cloudflare-env', envFile, '--onedrive-env', envFile]);
  assert.equal(combined.status, 0, combined.stderr);
  assert.equal((combined.stdout.match(new RegExp(passed.source, 'gu')) ?? []).length, 1);
  const second = join(dir, 'fixture-private-other.env');
  writeFileSync(second, ms + drive + folder, { mode: 0o600 });
  const separate = verify(shared + drive, ['--cloudflare-env', envFile, '--onedrive-env', second]);
  assert.equal(separate.status, 1, separate.stderr);
  assert.match(separate.stderr, /Cloudflare environment: set both ONEDRIVE_EXPECTED_DRIVE_ID/u);
});

test('the optional OneDrive preflight sees complete, partial and unused local setup without exposing values', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-onedrive-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'trainers.json');
  const envFile = join(dir, 'fixture-private-settings.env');
  const script = resolve(__dirname, '../scripts/check-config.js');
  writeFileSync(file, '[]');
  const verify = contents => {
    writeFileSync(envFile, contents, { mode: 0o600 });
    const result = spawnSync(process.execPath, [script, file, '--onedrive-env', envFile], {
      cwd: dir, env: {}, encoding: 'utf8',
    });
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-private|sample-private|775555555/u);
    return result;
  };
  const optional = verify('MS_CLIENT_ID=""\nMS_REFRESH_TOKEN=" "\n');
  assert.equal(optional.status, 0, optional.stderr);
  assert.match(optional.stdout, /OneDrive not configured/u);

  const missing = verify('MS_CLIENT_ID=sample-private-id\nMS_REFRESH_TOKEN=" "\n');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /OneDrive setup incomplete: MS_CLIENT_SECRET, MS_REFRESH_TOKEN/u);

  const present = verify('MS_CLIENT_ID=sample-private-id\nMS_CLIENT_SECRET="sample-private-secret"\nMS_REFRESH_TOKEN=sample-private-token\n');
  assert.equal(present.status, 0, present.stderr);
  assert.match(present.stdout, /OneDrive fields are present locally/u);
  assert.match(present.stdout, /connection was not checked/u);

  const coordinator = join(dir, 'fixture-private-coordinator.env');
  writeFileSync(coordinator, 'COORDINATOR_TELEGRAM_ID=775555555\nCOORDINATOR_CHAT_ID=775555555\n', { mode: 0o600 });
  const combined = spawnSync(process.execPath, [script, file, '--onedrive-env', envFile, '--coordinator-env', coordinator], {
    cwd: dir, env: {}, encoding: 'utf8',
  });
  assert.equal(combined.status, 0, combined.stderr);
  assert.match(combined.stdout, /Coordinator IDs valid.+OneDrive fields are present locally/u);
  assert.doesNotMatch(combined.stdout + combined.stderr, /fixture-private|sample-private|775555555/u);

  const unreadable = spawnSync(process.execPath, [script, file, '--onedrive-env', join(dir, 'fixture-private-missing')], {
    cwd: dir, env: {}, encoding: 'utf8',
  });
  assert.equal(unreadable.status, 1);
  assert.doesNotMatch(unreadable.stderr, /fixture-private/u);
  assert.match(unreadable.stderr, /Cannot read the OneDrive environment file/u);
});

test('the offline Cloudflare Telegram preflight matches optional-chat setup and never prints secret values', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-worker-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'trainers.json'), envFile = join(dir, 'private-worker-env');
  writeFileSync(file, '[]');
  const script = resolve(__dirname, '../scripts/check-config.js');
  const values = {
    COORDINATOR_TELEGRAM_ID: '775555555',
    TELEGRAM_BOT_TOKEN: 'synthetic-private-bot-value',
    TELEGRAM_WEBHOOK_SECRET: 'synthetic_private_webhook',
  };
  const verify = (bindings, ...extra) => {
    writeFileSync(envFile, Object.entries(bindings).map(([key, value]) => `${key}="${value}"`).join('\n'), { mode: 0o600 });
    const result = spawnSync(process.execPath, [script, file, '--cloudflare-env', envFile, ...extra], {
      cwd: dir, env: {}, encoding: 'utf8',
    });
    assert.doesNotMatch(result.stdout + result.stderr, /private-worker-env|synthetic.private|775555555|887777777/u);
    return result;
  };
  for (const env of [values, { ...values, COORDINATOR_CHAT_ID: '775555555' }]) {
    const local = verify(env);
    assert.equal(local.status, 0, local.stderr);
    assert.match(local.stdout, /Cloudflare Telegram settings valid locally/u);
    assert.match(local.stdout, /connection was not checked/u);
  }
  for (const [env, wanted] of [
    [{ ...values, COORDINATOR_CHAT_ID: '887777777' }, /coordinator IDs/u],
    [{ ...values, COORDINATOR_TELEGRAM_ID: '0' }, /coordinator IDs/u],
    [{ ...values, TELEGRAM_BOT_TOKEN: ' ' }, /TELEGRAM_BOT_TOKEN/u],
    [{ ...values, TELEGRAM_WEBHOOK_SECRET: '' }, /TELEGRAM_WEBHOOK_SECRET/u],
    [{ ...values, TELEGRAM_WEBHOOK_SECRET: 'synthetic private invalid value' }, /TELEGRAM_WEBHOOK_SECRET/u],
  ]) {
    const local = verify(env);
    assert.equal(local.status, 1);
    assert.match(local.stderr, wanted);
  }
  const combined = verify(values, '--onedrive-env', envFile);
  assert.equal(combined.status, 0, combined.stderr);
  assert.match(combined.stdout, /Cloudflare Telegram settings valid locally.+OneDrive not configured/u);
});

test('the Cloudflare preflight distinguishes unchecked OneDrive fields from validated ones', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-cloudflare-onedrive-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'trainers.json'), envFile = join(dir, 'fixture-private-worker-env');
  const separateFile = join(dir, 'fixture-private-graph-env');
  const script = resolve(__dirname, '../scripts/check-config.js');
  writeFileSync(file, '[]');
  const telegram = [
    'COORDINATOR_TELEGRAM_ID=775555555',
    'TELEGRAM_BOT_TOKEN=fixture-private-bot',
    'TELEGRAM_WEBHOOK_SECRET=fixture_private_webhook',
    '',
  ].join('\n');
  const partial = 'MS_CLIENT_ID=fixture-private-graph-id\n';
  const complete = partial + 'MS_CLIENT_SECRET=fixture-private-graph-secret\nMS_REFRESH_TOKEN=fixture-private-graph-token\n';
  const verify = (suffix, checkedFile) => {
    writeFileSync(envFile, telegram + suffix, { mode: 0o600 });
    const args = [script, file, '--cloudflare-env', envFile];
    if (checkedFile != null) args.push('--onedrive-env', checkedFile);
    const r = spawnSync(process.execPath, args, { cwd: dir, env: {}, encoding: 'utf8' });
    assert.doesNotMatch(r.stdout + r.stderr, /fixture[-_]private|775555555/u);
    return r;
  };
  for (const fields of [partial, complete]) {
    const r = verify(fields);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Cloudflare Telegram settings valid locally/u);
    assert.match(r.stdout, /OneDrive fields in the Cloudflare environment were not checked; add --onedrive-env/u);
    assert.doesNotMatch(r.stdout, /OneDrive fields are present locally/u);
  }
  for (const fields of ['', 'MS_CLIENT_ID=" " \nMS_REFRESH_TOKEN=""\n']) {
    const r = verify(fields);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /OneDrive fields in the Cloudflare environment/u);
  }
  const missing = verify(partial, envFile);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /OneDrive setup incomplete: MS_CLIENT_SECRET, MS_REFRESH_TOKEN/u);
  const present = verify(complete, envFile);
  assert.equal(present.status, 0, present.stderr);
  assert.match(present.stdout, /OneDrive fields are present locally; connection was not checked/u);
  assert.doesNotMatch(present.stdout, /OneDrive fields in the Cloudflare environment were not checked/u);
  writeFileSync(separateFile, complete, { mode: 0o600 });
  const separate = verify(partial, separateFile);
  assert.equal(separate.status, 0, separate.stderr);
  assert.match(separate.stdout, /OneDrive fields are present locally; connection was not checked/u);
  assert.match(separate.stdout, /OneDrive fields in the Cloudflare environment were not checked; --onedrive-env selected a different file/u);
});

test('config preflight counts ambiguous selectors separately without exposing trainer details', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-shared-selector-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'trainers.json'), envFile = join(dir, 'worker.vars');
  const script = resolve(__dirname, '../scripts/check-config.js');
  const local = [
    { id: 'private-local-first', name: 'أحمد تجريبي', alias: 'وسم محلي خاص' },
    { id: 'private-local-second', name: 'وسم محلي خاص', alias: 'احمد\u200f تجريبي' },
    { id: 'private-local-third', name: 'اسم مستقل', alias: 'اسم مستقل' },
  ];
  const cloud = [
    { id: 'private-worker-first', name: 'اسم سحابي خاص', alias: 'وسم سحابي' },
    { id: 'private-worker-second', name: 'اسم سحابي آخر', alias: 'وسم\u061c سحابي' },
    { id: 'private-worker-third', name: 'وسم سحابي', alias: ' ' },
  ];
  writeFileSync(filename, JSON.stringify(local));
  writeFileSync(envFile, ['TELEGRAM_BOT_TOKEN=private-test-bot',
    'TELEGRAM_WEBHOOK_SECRET=private-test-hook', 'COORDINATOR_TELEGRAM_ID=7',
    "TRAINERS_JSON='" + JSON.stringify(cloud) + "'"].join('\n'), { mode: 0o600 });
  const run = (...args) => spawnSync(process.execPath, [script, filename, ...args],
    { cwd: dir, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
  const result = run('--cloudflare-env', envFile);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Configuration valid: 3 trainer\(s\)/u);
  assert.match(result.stdout, /Local trainer directory: 2 ambiguous trainer selector\(s\)/u);
  assert.match(result.stdout, /Cloudflare TRAINERS_JSON: 1 ambiguous trainer selector\(s\)/u);
  assert.match(result.stdout, /Use exact local trainer IDs/u);
  assert.doesNotMatch(result.stdout + result.stderr, /private-|وسم|أحمد|اسم مستقل/u);
  assert.equal(result.stderr, '');
  writeFileSync(filename, JSON.stringify([local[2]]));
  const unique = run();
  assert.equal(unique.status, 0, unique.stderr);
  assert.doesNotMatch(unique.stdout, /ambiguous trainer/u);
});

test('Cloudflare preflight checks the effective inline trainer directory without printing its contents', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-worker-inline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const localDirectory = join(dir, 'trainers.json'), envFile = join(dir, 'private-inline-file');
  writeFileSync(localDirectory, '[]');
  const script = resolve(__dirname, '../scripts/check-config.js');
  const check = inline => {
    const lines = ['TELEGRAM_BOT_TOKEN=fixture-bot', 'TELEGRAM_WEBHOOK_SECRET=fixture-stub', 'COORDINATOR_TELEGRAM_ID=7'];
    if (inline != null) lines.push("TRAINERS_JSON='" + inline + "'");
    writeFileSync(envFile, lines.join('\n'), { mode: 0o600 });
    const r = spawnSync(process.execPath, [script, localDirectory, '--cloudflare-env', envFile],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.doesNotMatch(r.stdout + r.stderr, /private-inline-file|fixture-bot|private-inline|778899441|hidden-sheet/u);
    return r;
  };
  const fallback = check(null);
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stdout, /Cloudflare uses its bundled example trainer directory/u);
  for (const inline of ['', ' \t ']) {
    const blank = check(inline);
    assert.equal(blank.status, 1);
    assert.match(blank.stderr, /TRAINERS_JSON must be non-empty JSON text; use \[\] for an empty directory/u);
    assert.equal(blank.stdout, '');
  }
  const emptyDirectory = check('[]');
  assert.equal(emptyDirectory.status, 0, emptyDirectory.stderr);
  assert.match(emptyDirectory.stdout, /Cloudflare TRAINERS_JSON valid: 0 trainer\(s\)/u);
  assert.doesNotMatch(emptyDirectory.stdout, /bundled example/u);
  const brokenJson = check('{"private-inline":');
  assert.equal(brokenJson.status, 1);
  assert.match(brokenJson.stderr, /TRAINERS_JSON is not valid JSON/u);
  const brokenRecord = check(JSON.stringify([{ id: 'private-inline', name: 'private-inline', telegram_id: 'bad' }]));
  assert.equal(brokenRecord.status, 1);
  assert.match(brokenRecord.stderr, /TRAINERS_JSON contains invalid trainer settings/u);
  const valid = check(JSON.stringify([{ id: 'private-inline', name: 'Hidden', telegram_id: '778899441',
    google_sheets: { '2027-01': 'hidden-sheet' } }]));
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /Cloudflare TRAINERS_JSON valid: 1 trainer\(s\)/u);
  assert.match(valid.stdout, /0 Google Sheets mapping\(s\) in the local trainer directory/u);
  assert.match(valid.stdout, /Cloudflare TRAINERS_JSON contains Google Sheets settings, but the Worker does not sync Google Sheets/u);

  const emptyMappings = check(JSON.stringify([{ id: 'private-inline', name: 'Hidden', google_sheets: {} }]));
  assert.equal(emptyMappings.status, 0, emptyMappings.stderr);
  assert.doesNotMatch(emptyMappings.stdout, /contains Google Sheets settings/u);
  assert.doesNotMatch(fallback.stdout, /contains Google Sheets settings/u);

  writeFileSync(localDirectory, JSON.stringify([{ id: 'local', name: 'Local example',
    google_sheets: { '2027-01': 'hidden-sheet' } }]));
  const localOnly = check(JSON.stringify([{ id: 'private-inline', name: 'Hidden' }]));
  assert.equal(localOnly.status, 0, localOnly.stderr);
  assert.match(localOnly.stdout, /1 Google Sheets mapping\(s\) in the local trainer directory/u);
  assert.doesNotMatch(localOnly.stdout, /contains Google Sheets settings/u);
});
