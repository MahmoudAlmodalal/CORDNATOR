'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openDb } = require('../src/db');
const { parseDue } = require('../src/dates');

test('backup integrity success can coexist with warnings but a missing table fails', t => {
  const { kpiHoldKey } = require('../src/kpi-hold-receipt');
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-results-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const healthy = join(dir, 'structure-ok.sqlite');
  const broken = join(dir, 'structure-broken.sqlite');
  const fixture = openDb(healthy);
  try {
    fixture.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(kpiHoldKey(41), '{fixture-hidden-receipt');
  } finally { fixture.close(); }
  copyFileSync(healthy, broken);
  const badFixture = new DatabaseSync(broken);
  try { badFixture.exec('DROP TABLE tasks'); } finally { badFixture.close(); }
  const runCheck = (source, ...flags) => {
    const bytes = readFileSync(source);
    const files = readdirSync(dir);
    const output = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), ...flags, source],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(source), bytes);
    assert.deepEqual(readdirSync(dir), files);
    assert.doesNotMatch(output.stdout + output.stderr, /fixture-hidden-receipt|structure-ok\.sqlite|structure-broken\.sqlite/u);
    return output;
  };
  const warned = runCheck(healthy);
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stdout, /passed its local integrity check/u);
  assert.doesNotMatch(warned.stdout, /Unreadable saved Google Sheets KPI holds/u);
  assert.match(warned.stderr, /Unreadable saved Google Sheets KPI holds: 1\./u);
  const failed = runCheck(broken);
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stdout, /passed its local integrity check/u);
  assert.match(failed.stderr, /not a CORDNATOR tracking database/u);
  const strictWarning = runCheck(healthy, '--fail-on-warning');
  assert.equal(strictWarning.status, 2, strictWarning.stderr);
  assert.equal(strictWarning.stdout, warned.stdout);
  assert.match(strictWarning.stderr, /Unreadable saved Google Sheets KPI holds: 1\./u);
  assert.match(strictWarning.stderr, /Review the backup warnings before proceeding/u);
  const strictBroken = runCheck(broken, '--fail-on-warning');
  assert.equal(strictBroken.status, 1);
  assert.doesNotMatch(strictBroken.stdout + strictBroken.stderr, /passed its local integrity check|Review the backup warnings/u);
  const clean = join(dir, 'structure-clean.sqlite');
  openDb(clean).close();
  const strictClean = runCheck(clean, '--fail-on-warning');
  assert.equal(strictClean.status, 0, strictClean.stderr);
  assert.match(strictClean.stdout, /passed its local integrity check/u);
  assert.doesNotMatch(strictClean.stderr, /Review the backup warnings|Unreadable saved Google Sheets KPI holds/u);
  const deliveryWarning = join(dir, 'telegram-warn.sqlite');
  const deliveryFixture = openDb(deliveryWarning);
  try {
    deliveryFixture.prepare('INSERT INTO settings(key,value) VALUES (?,?)')
      .run('telegram_export:7:41', '{fixture-hidden-receipt');
  } finally { deliveryFixture.close(); }
  const strictDelivery = runCheck(deliveryWarning, '--fail-on-warning');
  assert.equal(strictDelivery.status, 2, strictDelivery.stderr);
  assert.match(strictDelivery.stderr, /Unreadable saved Telegram Excel download receipts: 1\./u);
  assert.doesNotMatch(strictDelivery.stderr, /Unreadable saved Google Sheets KPI holds/u);
  const invalid = runCheck(healthy, '--unrecognized-private-option');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Usage:.*--fail-on-warning/u);
  assert.doesNotMatch(invalid.stderr, /unrecognized-private-option/u);
});

test('backup validation distinguishes missing, unreadable and future scheduled-check timestamps', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-schedule-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private-schedule.sqlite');
  openDb(file).close();
  const verify = ({ flags = [], status = 0 } = {}) => {
    const original = readFileSync(file), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), ...flags, file],
      { cwd: dir, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /private-schedule|fixture private value|4072161600000/u);
    assert.deepEqual(readFileSync(file), original);
    assert.deepEqual(readdirSync(dir), files);
    return result.stderr;
  };
  const unreadable = /The saved scheduled-check timestamp could not be read/u;
  const future = /The saved scheduled-check timestamp is in the future/u;
  const save = value => {
    const db = openDb(file);
    try {
      db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('scheduled_check_started', value);
    } finally { db.close(); }
  };
  assert.doesNotMatch(verify(), /saved scheduled-check timestamp/u);
  const orphaned = openDb(file);
  const orphanedResult = '1768478400000:ok';
  try {
    orphaned.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('scheduled_check_result', orphanedResult);
  } finally { orphaned.close(); }
  const orphanWarning = verify({ flags: ['--fail-on-warning'], status: 2 });
  assert.match(orphanWarning, /Saved scheduled check records have no scheduled trigger/u);
  assert.ok(!orphanWarning.includes(orphanedResult));
  save('fixture private value');
  assert.match(verify(), unreadable);
  save('4072161600000');
  const output = verify();
  assert.match(output, future);
  assert.doesNotMatch(output, unreadable);
  assert.match(output, /Review \/sync after the next scheduled check/u);
  save(String(Date.parse('2026-01-15T12:00:00Z')));
  assert.doesNotMatch(verify(), /saved scheduled-check timestamp|saved actual start/u);
  const db = openDb(file);
  try {
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?)')
      .run('scheduled_check_execution_started', 'fixture private value');
  } finally { db.close(); }
  assert.match(verify(), /The saved actual start of the scheduled check could not be verified/u);
  const scheduledAt = new Date('2026-01-15T12:00:00Z');
  const asOf = scheduledAt.getTime() + 60_000;
  const tracker = openDb(file);
  const { recordScheduledCheck, recordScheduledResult } = require('../src/schedule-status');
  try { recordScheduledCheck(tracker, scheduledAt, asOf); } finally { tracker.close(); }
  const invalidResult = /The saved result of the scheduled check could not be verified/u;
  assert.doesNotMatch(verify(), invalidResult);
  const invalid = openDb(file);
  try {
    invalid.prepare("UPDATE settings SET value=? WHERE key='scheduled_check_result'").run('fixture private value');
  } finally { invalid.close(); }
  assert.match(verify(), invalidResult);
  const futureResult = openDb(file);
  try {
    futureResult.prepare("UPDATE settings SET value=? WHERE key='scheduled_check_result'").run(
      `${scheduledAt.getTime()}:ok:${asOf}:${Date.parse('2099-01-01T00:00:00Z')}`);
  } finally { futureResult.close(); }
  assert.match(verify(), invalidResult);
  const contradictory = openDb(file);
  const badValue = `${scheduledAt.getTime()}:ok:${asOf}:${asOf}:2`;
  try {
    contradictory.prepare("UPDATE settings SET value=? WHERE key='scheduled_check_result'").run(badValue);
  } finally { contradictory.close(); }
  const strict = verify({ flags: ['--fail-on-warning'], status: 2 });
  assert.match(strict, invalidResult);
  assert.match(strict, /Review the backup warnings before proceeding/u);
  assert.ok(!strict.includes(badValue));
  const repaired = openDb(file);
  try {
    const attempt = recordScheduledCheck(repaired, scheduledAt, asOf + 1000);
    recordScheduledResult(repaired, attempt, true, asOf + 1000);
  } finally { repaired.close(); }
  assert.doesNotMatch(verify(), invalidResult);
});

test('backup check warns about malformed OneDrive attempt details without altering the queue', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-onedrive-attempt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-export-attempt.sqlite');
  const fixture = openDb(filename);
  fixture.exec("INSERT INTO settings(key,value) VALUES ('export_pending','3')");
  fixture.close();
  const verify = (value, receipt) => {
    const db = openDb(filename);
    try {
      if (value !== undefined) db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('export_last_issue',?)").run(value);
      if (receipt !== undefined) db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('export_archive_uploaded',?)").run(receipt);
    } finally { db.close(); }
    const original = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), filename],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /private-export|fixture private file/u);
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), files);
    return result.stderr;
  };
  const warning = /The saved OneDrive upload attempt result could not be read/u;
  assert.doesNotMatch(verify(undefined), warning);
  assert.match(verify(JSON.stringify({ generation: '3', file: 'fixture private file', status: 503 })), warning);
  assert.doesNotMatch(verify(JSON.stringify({ generation: '2', file: 'tracking', status: 503 })), warning);
  const unknown = /pending OneDrive (?:archive|tracking workbook) upload has no saved confirmation/u;
  const pendingArchive = JSON.stringify({ generation: '3', file: 'archive', status: null, unconfirmed: true });
  const currentArchive = verify(pendingArchive);
  assert.doesNotMatch(currentArchive, warning);
  assert.match(currentArchive, /pending OneDrive archive upload has no saved confirmation/u);
  assert.match(currentArchive, /file may already exist/u);
  assert.doesNotMatch(verify(JSON.stringify({ generation: '2', file: 'archive', status: null, unconfirmed: true })), unknown);
  assert.doesNotMatch(verify(pendingArchive, '3'), unknown, 'a saved confirmation for the current archive takes precedence');
  const currentTracking = verify(JSON.stringify({ generation: '3', file: 'tracking', status: null, unconfirmed: true }), '3');
  assert.match(currentTracking, /pending OneDrive tracking workbook upload has no saved confirmation/u);
  assert.doesNotMatch(currentTracking, /pending OneDrive archive upload/u);
  assert.doesNotMatch(verify(JSON.stringify({ generation: '3', file: 'archive', status: 401, stage: 'auth' })), warning);
  assert.match(verify(JSON.stringify({ generation: '3', file: 'archive', status: 401, stage: 'fixture private file' })), warning);
  assert.match(verify(JSON.stringify({ generation: '3', file: 'archive', status: null, stage: 'auth', unconfirmed: true })), warning);
});

test('backup validation warns only for an unreadable stored Telegram retry delay', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-telegram-delay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-retry.sqlite');
  openDb(filename).close();
  const check = () => {
    const before = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), filename],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), before);
    assert.deepEqual(readdirSync(dir), files);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /private-retry|private malformed|scheduled_telegram_throttle|"until"/u);
    return result.stderr;
  };
  const save = value => {
    const db = openDb(filename);
    try { db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('scheduled_telegram_throttle',?)").run(value); }
    finally { db.close(); }
  };
  const warning = /The saved Telegram retry delay could not be read/u;
  assert.doesNotMatch(check(), warning);
  for (const until of [1, Date.UTC(2099, 0, 1)]) {
    save(JSON.stringify({ until, attempts: 1 }));
    assert.doesNotMatch(check(), warning);
  }
  for (const value of ['', 'private malformed', '{"until":9000000000000000,"attempts":1}', '{"until":1000,"attempts":6}']) {
    save(value);
    assert.match(check(), warning);
  }
});

test('backup validation warns about an unreadable OneDrive retry delay only for a pending upload', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-export-delay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-export-delay.sqlite');
  const save = (key, value) => {
    const db = openDb(filename);
    try { db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)').run(key, value); }
    finally { db.close(); }
  };
  const check = () => {
    const original = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), filename],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), files);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /private-export-delay|private invalid export delay|export_throttle|"until"/u);
    return result.stderr;
  };
  const warning = /The saved OneDrive retry delay could not be read/u;
  save('export_throttle', 'private invalid export delay');
  assert.doesNotMatch(check(), warning);
  save('export_pending', '1');
  const invalid = check();
  assert.match(invalid, warning);
  assert.doesNotMatch(invalid, /saved Telegram retry delay/u);
  save('export_throttle', '');
  assert.match(check(), warning);
  for (const until of [1, Date.UTC(2099, 0, 1)]) {
    save('export_throttle', JSON.stringify({ until, attempts: 2 }));
    assert.doesNotMatch(check(), warning);
  }
});

test('backup validation warns about a bad last OneDrive success time without rejecting the archive receipt', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-export-success-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-export-success.sqlite');
  const setup = openDb(filename);
  try {
    setup.exec(`INSERT INTO settings(key,value) VALUES
      ('export_pending','3'),('export_archive_uploaded','2'),('export_archive_snapshot','2:${'a'.repeat(64)}');`);
  } finally { setup.close(); }
  const save = value => {
    const db = openDb(filename);
    try { db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('export_last_success',?)").run(value); }
    finally { db.close(); }
  };
  const check = () => {
    const original = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), filename],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /private-export-success|fixture timestamp|2099-01-01|2026-02-30|0000-01-01|export_last_success|[a-f0-9]{64}/u);
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), files);
    return result.stderr;
  };
  const warning = /The saved time of the last confirmed OneDrive upload is invalid/u;
  assert.doesNotMatch(check(), warning);
  save('2020-12-14T08:00:00Z');
  assert.doesNotMatch(check(), warning);
  for (const value of ['fixture timestamp', '2026-02-30T08:00:00Z', '2099-01-01T00:00:00Z', '0000-01-01T00:00:00Z']) {
    save(value);
    const output = check();
    assert.match(output, warning);
    assert.doesNotMatch(output, /archive receipt does not match|verify the waiting period/u);
  }
});

test('the backup check reads a staged SQLite backup, including its journal, without modifying the input', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-check-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const check = file => spawnSync(process.execPath, [script, file], { cwd: dir, env: {}, encoding: 'utf8' });
  const source = join(dir, 'source.sqlite');
  const backup = join(dir, 'private-fixture.sqlite');
  const db = openDb(source);
  try {
    db.exec("INSERT INTO trainers(id,name) VALUES ('demo','اسم خاص تجريبي')");
    // Freeze the synthetic source during this copy; the schema is still in the journal.
    copyFileSync(source, backup);
    copyFileSync(`${source}-wal`, `${backup}-wal`);
  } finally {
    db.close();
  }
  const files = readdirSync(dir);
  const backupBytes = readFileSync(backup);
  const journalBytes = readFileSync(`${backup}-wal`);
  const good = check(backup);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /passed its local integrity check/u);
  assert.doesNotMatch(good.stdout, /اسم خاص|private-fixture/u);
  assert.deepEqual(readdirSync(dir), files);
  assert.deepEqual(readFileSync(backup), backupBytes);
  assert.deepEqual(readFileSync(`${backup}-wal`), journalBytes);

  const unrelated = join(dir, 'unrelated.sqlite');
  const other = new DatabaseSync(unrelated);
  other.exec('CREATE TABLE unrelated (value TEXT)');
  other.close();
  const wrong = check(unrelated);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /not a CORDNATOR tracking database/u);

  const unreadable = join(dir, 'broken.sqlite');
  writeFileSync(unreadable, 'synthetic data not SQLite');
  const corrupt = check(unreadable);
  assert.equal(corrupt.status, 1);
  assert.match(corrupt.stderr, /Cannot read this backup as a valid SQLite database/u);
  assert.doesNotMatch(corrupt.stderr, /synthetic data|broken\.sqlite/u);
});

test('backup check warns about Sheets reconciliation without rejecting a usable backup', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-sheets-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'private-workbook-backup.sqlite');
  const db = openDb(file);
  try {
    const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    set.run('google_sheets:synthetic-unconfirmed', 'pending');
    set.run('google_sheets:synthetic-interrupted', 'pending'); // A crash can precede any status row.
    set.run('google_sheets_status:synthetic-unconfirmed', '{"issue":{"code":"write_unconfirmed"}}');
    set.run('google_sheets_status:synthetic-invalid-json', 'private fixture status');
    set.run('google_sheets_status:synthetic-invalid-date', '{"lastSuccess":"2024-02-30T12:00:00.000Z"}');
    set.run('google_sheets_status:synthetic-blocked-template', '{"issue":{"code":"plan_tab_missing"}}');
    set.run('google_sheets_status:synthetic-confirmed', '{"lastSuccess":"2024-02-29T12:00:00.000Z"}');
    set.run('google_sheets:synthetic-confirmed', 'b'.repeat(64));
    set.run('google_sheets_file_throttle:synthetic-expired', '{"until":1,"attempts":1}');
    set.run('example_integration:synthetic-ignored', 'pending');
  } finally { db.close(); }
  const before = readFileSync(file);
  const files = readdirSync(dir);
  const check = () => spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), file],
    { cwd: dir, env: {}, encoding: 'utf8' });
  const result = check();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /passed its local integrity check/u);
  assert.match(result.stderr, /Google Sheets workbooks with unconfirmed writes: 2\./u);
  assert.match(result.stderr, /Google Sheets workbooks with unreadable saved sync status: 2\./u);
  assert.match(result.stderr, /review \/sync/u);
  assert.doesNotMatch(result.stdout + result.stderr, /private|synthetic-|plan_tab_missing/u);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir), files);

  const restored = openDb(file);
  try {
    restored.exec("DELETE FROM settings WHERE key IN ('google_sheets:synthetic-unconfirmed', 'google_sheets:synthetic-interrupted', 'google_sheets_status:synthetic-unconfirmed', 'google_sheets_status:synthetic-invalid-json', 'google_sheets_status:synthetic-invalid-date')");
  } finally { restored.close(); }
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);
  assert.doesNotMatch(clean.stderr, /Google Sheets/u, 'a valid blocked template is not an integrity warning');
});

test('backup validation rejects missing runtime fields and primary keys but accepts supported older schemas', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-schema-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const script = resolve(__dirname, '../scripts/check-backup.js');
  function buildAndCheck(name, sql) {
    const filename = join(dir, name);
    const db = openDb(filename);
    try { db.exec(sql); } finally { db.close(); }
    const before = readFileSync(filename);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), before);
    assert.doesNotMatch(result.stdout + result.stderr, /private-|sample contents/u);
    return result;
  }

  const broken = buildAndCheck('private-missing-column.sqlite', `
    INSERT INTO settings(key,value) VALUES ('fixture','sample contents');
    ALTER TABLE tasks DROP COLUMN title;`);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /schema is missing required fields or keys/u);

  const noKey = buildAndCheck('private-no-key.sqlite', `
    DROP TABLE settings;
    CREATE TABLE settings (key TEXT, value TEXT NOT NULL);
    INSERT INTO settings(key,value) VALUES ('fixture','sample contents');`);
  assert.equal(noKey.status, 1);
  assert.match(noKey.stderr, /schema is missing required fields or keys/u);

  const supported = buildAndCheck('private-legacy.sqlite', `
    ALTER TABLE trainers DROP COLUMN active;
    ALTER TABLE messages DROP COLUMN card_view;
    DROP INDEX inconsistent_card_delivery_by_id;
    ALTER TABLE messages DROP COLUMN card_creation_unconfirmed;
    ALTER TABLE tasks DROP COLUMN due_cleared;`);
  assert.equal(supported.status, 0, supported.stderr);
  assert.match(supported.stdout, /passed its local integrity check/u);
});

test('backup validation requires the constraint that prevents duplicate Telegram messages', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-unique-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const expected = openDb();
  t.after(() => expected.close());
  const table = expected.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?");
  const fixture = join(dir, 'tracking.sqlite');
  const backup = new DatabaseSync(fixture);
  try {
    for (const name of ['trainers', 'messages', 'tasks', 'settings']) {
      backup.exec(table.get(name).sql.replace('message_key TEXT UNIQUE NOT NULL', 'message_key TEXT NOT NULL'));
    }
    // A partial index cannot protect every incoming message.
    backup.exec("CREATE UNIQUE INDEX partial_message_key ON messages(message_key) WHERE type='note'");
  } finally { backup.close(); }

  const script = resolve(__dirname, '../scripts/check-backup.js');
  const check = () => spawnSync(process.execPath, [script, fixture], { cwd: dir, env: {}, encoding: 'utf8' });
  const missing = check();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /schema is missing required unique constraints/u);
  assert.doesNotMatch(missing.stderr, /partial_message_key|tracking\.sqlite/u);

  const repair = new DatabaseSync(fixture);
  try { repair.exec('CREATE UNIQUE INDEX equivalent_message_key ON messages(message_key)'); }
  finally { repair.close(); }
  assert.equal(check().status, 0);
});

test('backup validation flags unreadable card state without exposing records', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-card-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'private-card-state.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('fixture','مدرب تجريبي');
      INSERT INTO messages(id,message_key,original_text,received_at,pending_view,trainer_id,type,review,task_id)
        VALUES (1,'fixture:1','synthetic message body','2026-01-15T10:00:00Z','{}','fixture','request','recorded',1);
      INSERT INTO tasks(id,trainer_id,title) VALUES (1,'fixture','تكليف تجريبي');
      INSERT INTO settings(key,value) VALUES ('export_pending','1');`);
  } finally { db.close(); }
  function edit(sql, ...params) {
    const staged = new DatabaseSync(filename);
    try { staged.prepare(sql).run(...params); } finally { staged.close(); }
  }
  function check() {
    const before = readFileSync(filename);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), before);
    assert.doesNotMatch(result.stdout + result.stderr, /private-card-state|synthetic message body|sensitive fixture/u);
    return result;
  }

  const midnight = parseDue('اليوم الساعة الثانية عشرة ليلًا', '2026-01-15T10:00:00Z').draft;
  edit('UPDATE tasks SET due_draft=? WHERE id=1', JSON.stringify(midnight));
  edit('UPDATE messages SET draft=? WHERE id=1', JSON.stringify({ type: 'note', trainer_id: 'fixture', task_id: null }));
  assert.equal(check().status, 0, 'accepts real resumable drafts and SQL NULL fields');
  const overlap = parseDue('اليوم الساعة ١:٣٠ صباحًا', '2025-10-26T09:30:00Z').draft;
  edit('UPDATE tasks SET due_draft=? WHERE id=1', JSON.stringify(overlap));
  assert.equal(check().status, 0, 'accepts the original clock-change choices');
  for (const [table, column, bad] of [
    ['messages', 'pending_view', '{"sensitive fixture'],
    ['messages', 'card_view', '["sensitive fixture"]'],
    ['messages', 'draft', 'null'],
    ['messages', 'draft', '{"type":"note","trainer_id":"sensitive fixture","task_id":1}'],
    ['messages', 'draft', '{"type":"reply","trainer_id":"fixture","task_id":1}'],
    ['tasks', 'due_draft', '"sensitive fixture"'],
    ['tasks', 'due_draft', JSON.stringify({ ...midnight, day: '2026-02-30', extra: 'sensitive fixture' })],
    ['tasks', 'due_draft', JSON.stringify({ ...midnight, hour: 5, extra: 'sensitive fixture' })],
    ['tasks', 'due_draft', JSON.stringify({ ...overlap, alternatives: [] })],
    ['tasks', 'due_draft', JSON.stringify({ ...overlap, alternatives: ['2025-11-18T08:30:00.000Z'] })],
  ]) {
    const update = `UPDATE ${table} SET ${column}=? WHERE id=1`;
    edit(update, bad);
    const result = check();
    assert.equal(result.status, 1, `${table}.${column}: ${result.stdout}`);
    if (column === 'due_draft') {
      assert.match(result.stderr, /unreadable deadline draft/u);
      assert.match(result.stderr, /\/pending مسودات موعد تالفة/u);
      assert.match(result.stderr, /create and check a fresh backup/u);
      assert.match(result.stderr, /previously verified backup/u);
      assert.doesNotMatch(result.stderr, /\/task 1|2026-02-30|2025-11-18/u);
    } else {
      assert.match(result.stderr, /unreadable card state or drafts/u);
      assert.doesNotMatch(result.stderr, /مسودات موعد تالفة/u);
    }
    edit(update, null);
  }
  edit('UPDATE tasks SET due_draft=? WHERE id=1',
    JSON.stringify({ page: '2026-01-15', day: '2026-01-15', hour: 5, minute: 0, period: null }));
  edit('ALTER TABLE messages DROP COLUMN card_view');
  assert.equal(check().status, 0, 'older supported backups may omit card_view');
});

test('backup validation rejects inconsistent confirmed reply links, not pending suggestions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-link-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'private-reply-links.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('t1','اسم خاص'),('t2','اسم آخر');
      INSERT INTO tasks(id,trainer_id,title,status,last_reply_id)
        VALUES (1,'t1','تكليف تجريبي','following',10),(2,'t2','تكليف آخر','waiting',NULL);
      INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,review,task_id,candidate_id,outcome) VALUES
      (1,'fixture:1','t1','request','synthetic private request','2026-01-15T09:00:00Z','recorded',1,NULL,NULL),
      (2,'fixture:2','t2','request','synthetic private request','2026-01-15T09:01:00Z','recorded',2,NULL,NULL),
      (10,'fixture:10','t1','reply','synthetic private reply','2026-01-15T10:00:00Z','confirmed',1,1,'followup'),
      (11,'fixture:11','t1','reply','synthetic private preview','2026-01-15T10:01:00Z','pending',NULL,555,NULL);`);
  } finally { db.close(); }
  function check() {
    const before = readFileSync(filename);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), before);
    assert.doesNotMatch(result.stdout + result.stderr, /private-reply-links|synthetic private|اسم خاص|fixture:10/u);
    return result;
  }
  assert.equal(check().status, 0);
  for (const taskId of [null, 555, 2]) {
    const staged = new DatabaseSync(filename);
    try {
      staged.prepare('UPDATE messages SET task_id=? WHERE id=10').run(taskId);
      assert.equal(staged.prepare('PRAGMA foreign_key_check').get(), undefined);
    } finally { staged.close(); }
    const result = check();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /A confirmed reply is missing its task or points to a different trainer/u);
  }
});

test('backup validation checks both sides of a recorded request and task without rejecting an unfinished request', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-request-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-request-link.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  function edit(sql) {
    const db = openDb(filename);
    try {
      db.exec(sql);
      assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    } finally { db.close(); }
  }
  edit(`INSERT INTO trainers(id,name) VALUES ('a','مدرّب خاص'),('b','مدرّب آخر');
    INSERT INTO tasks(id,trainer_id,title) VALUES (1,'a','synthetic private title'),(4,'a','تكليف آخر');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES
      (1,'fixture:1','synthetic private request','2026-01-15T10:00:00Z','a','request','recorded',1),
      (2,'fixture:2','طلب لم يُسجّل','2026-01-15T10:01:00Z','a','request','pending',NULL),
      (4,'fixture:4','طلب آخر','2026-01-15T10:03:00Z','a','request','recorded',4);`);
  function check() {
    const original = readFileSync(filename);
    const files = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), files);
    assert.doesNotMatch(result.stdout + result.stderr, /private-request-link|synthetic private|مدرّب خاص|fixture:1/u);
    return result;
  }
  const valid = check();
  assert.equal(valid.status, 0, valid.stderr);
  for (const [fault, restore] of [
    ['DELETE FROM tasks WHERE id=1', "INSERT INTO tasks(id,trainer_id,title) VALUES (1,'a','synthetic private title')"],
    ['UPDATE messages SET task_id=NULL WHERE id=1', 'UPDATE messages SET task_id=1 WHERE id=1'],
    ['UPDATE messages SET task_id=4 WHERE id=1', 'UPDATE messages SET task_id=1 WHERE id=1'],
    ["UPDATE tasks SET trainer_id='b' WHERE id=1", "UPDATE tasks SET trainer_id='a' WHERE id=1"],
  ]) {
    edit(fault);
    const invalid = check();
    assert.equal(invalid.status, 1, fault);
    assert.match(invalid.stderr, /A recorded request does not match its task and trainer/u);
    edit(restore);
  }
  const request = `INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
    VALUES (1,'fixture:1','synthetic private request','2026-01-15T10:00:00Z','a','request','recorded',1)`;
  for (const [fault, restore] of [
    ['DELETE FROM messages WHERE id=1', request],
    ["UPDATE messages SET type='note',task_id=NULL WHERE id=1", "UPDATE messages SET type='request',task_id=1 WHERE id=1"],
    ["UPDATE messages SET review='pending',task_id=NULL WHERE id=1", "UPDATE messages SET review='recorded',task_id=1 WHERE id=1"],
  ]) {
    edit(fault);
    const invalid = check();
    assert.equal(invalid.status, 1, fault);
    assert.match(invalid.stderr, /A saved task is missing its matching recorded request/u);
    edit(restore);
  }
  assert.equal(check().status, 0);
});

test('backup rejects committed links on messages that permit only a suggestion or no link', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-unexpected-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-message-link.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  function edit(sql) {
    const db = openDb(filename);
    try { db.exec(sql); } finally { db.close(); }
  }
  edit(`INSERT INTO trainers(id,name) VALUES ('a','مدرّب خاص');
    INSERT INTO tasks(id,trainer_id,title) VALUES (79101,'a','synthetic private title');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id) VALUES
      (79101,'secret:41','synthetic private request','2026-01-15T10:00:00Z','a','request','recorded',79101,NULL),
      (79102,'secret:42','synthetic private reply','2026-01-15T10:01:00Z','a','reply','pending',NULL,99999),
      (79103,'secret:43','synthetic private note','2026-01-15T10:02:00Z','a','note','recorded',NULL,NULL),
      (79104,'secret:44','synthetic pending request','2026-01-15T10:03:00Z','a','request','pending',NULL,NULL);`);
  function check() {
    const original = readFileSync(filename);
    const files = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), files);
    assert.doesNotMatch(result.stdout + result.stderr, /private-message-link|synthetic|مدرّب خاص|secret:|7910[1-4]|99999/u);
    return result;
  }
  assert.equal(check().status, 0, 'a stale suggestion is not a committed link');
  for (const id of [79102, 79103, 79104]) {
    edit(`UPDATE messages SET task_id=79101 WHERE id=${id}`);
    const invalid = check();
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /has a saved task link/u);
    edit(`UPDATE messages SET task_id=NULL WHERE id=${id}`);
  }
  assert.equal(check().status, 0);
});

test('backup validation agrees with confirmed reply outcomes and the recorded last reply', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-status-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-task-status.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  function edit(sql, ...params) {
    const db = openDb(filename);
    try { params.length ? db.prepare(sql).run(...params) : db.exec(sql); }
    finally { db.close(); }
  }
  edit(`INSERT INTO trainers(id,name) VALUES ('a','مدرّب خاص');
    INSERT INTO tasks(id,trainer_id,title,status,last_reply_id) VALUES
      (1,'a','تقرير خاص','waiting',NULL),(2,'a','تقرير آخر','done',22),(3,'a','تكليف ثالث','following',31);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id,outcome) VALUES
      (1,'fixture:1','طلب خاص','2026-01-15T10:00:00Z','a','request','recorded',1,NULL,NULL),
      (2,'fixture:2','طلب خاص','2026-01-15T10:00:00Z','a','request','recorded',2,NULL,NULL),
      (3,'fixture:3','طلب خاص','2026-01-15T10:00:00Z','a','request','recorded',3,NULL,NULL),
      (11,'fixture:11','رفعت التقرير','2026-01-15T10:30:00Z','a','reply','pending',NULL,1,'done'),
      (21,'fixture:21','يمكن رفعت التقرير','2026-01-15T10:30:00Z','a','reply','confirmed',2,2,'done'),
      (22,'fixture:22','شو المطلوب بعد هيك؟','2026-01-15T11:30:00Z','a','reply','confirmed',2,2,'followup'),
      (31,'fixture:31','رفعت التقرير','2026-01-15T10:30:00Z','a','reply','confirmed',3,3,'followup');`);
  edit(`UPDATE messages SET original_at='2026-01-15T13:30:00+03:00', received_at='2026-01-15T13:00:00Z' WHERE id=21;
    UPDATE messages SET original_at='2026-01-15T05:30:00-06:00' WHERE id=22;`);
  function check() {
    const original = readFileSync(filename);
    const files = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), files);
    assert.doesNotMatch(result.stdout + result.stderr, /private-task-status|مدرّب خاص|رفعت التقرير|fixture:/u);
    return result;
  }
  const initial = check();
  assert.equal(initial.status, 0, initial.stderr);
  const statusSql = 'UPDATE tasks SET status=? WHERE id=?';
  for (const [task, invalidStatus, correctStatus] of [
    [1, 'done', 'waiting'], [2, 'waiting', 'done'], [3, 'done', 'following'], [3, 'waiting', 'following'],
  ]) {
    edit(statusSql, invalidStatus, task);
    const invalid = check();
    assert.equal(invalid.status, 1, `incorrect status ${invalidStatus} for task ${task}`);
    assert.match(invalid.stderr, /A saved task status disagrees with its confirmed replies/u);
    edit(statusSql, correctStatus, task);
  }
  for (const bad of [null, 21, 31, 11]) {
    edit('UPDATE tasks SET last_reply_id=? WHERE id=2', bad);
    const invalid = check();
    assert.equal(invalid.status, 1, 'the task status can be correct even when its last reply is not');
    assert.match(invalid.stderr, /A saved task does not reference its latest confirmed reply/u);
  }
  edit('UPDATE tasks SET last_reply_id=22 WHERE id=2');
  edit('ALTER TABLE messages DROP COLUMN card_view');
  assert.equal(check().status, 0, 'the same stored outcomes are valid on an older supported schema');

  edit(`UPDATE tasks SET last_reply_id=21 WHERE id=2;
    DELETE FROM settings WHERE key='last_reply_same_trainer_v5';`);
  assert.equal(check().status, 0, 'a backup before the last-reply migration can still be restored');
  const restored = join(dir, 'upgraded.sqlite');
  copyFileSync(filename, restored);
  const upgraded = openDb(restored);
  try { assert.equal(upgraded.prepare('SELECT last_reply_id FROM tasks WHERE id=2').get().last_reply_id, 22); }
  finally { upgraded.close(); }
});

test('backup validation rejects a missing or invalid stored outcome only on a confirmed reply', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-outcome-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-outcome.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  function edit(callback) {
    const db = openDb(filename);
    try { callback(db); } finally { db.close(); }
  }
  edit(db => db.exec(`INSERT INTO trainers(id,name) VALUES ('a','مدرّب خاص');
    INSERT INTO tasks(id,trainer_id,title,status,last_reply_id) VALUES (1,'a','تكليف خاص','following',2);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,candidate_id,outcome) VALUES
      (1,'fixture:1','طلب خاص','2026-01-15T10:00:00Z','a','request','recorded',1,NULL,NULL),
      (2,'fixture:2','رفعت التقرير','2026-01-15T10:30:00Z','a','reply','confirmed',1,1,'followup'),
      (3,'fixture:3','ردّ خاص ينتظر المراجعة','2026-01-15T11:00:00Z','a','reply','pending',NULL,1,NULL),
      (4,'fixture:4','ردّ خاص خارج المراجعة','2026-01-15T12:00:00Z','a','reply','excluded',NULL,NULL,NULL);`));
  const setOutcome = value => edit(db => db.prepare('UPDATE messages SET outcome=? WHERE id=2').run(value));
  const check = () => {
    const bytes = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), bytes);
    assert.deepEqual(readdirSync(dir), files);
    assert.doesNotMatch(result.stdout + result.stderr, /private-outcome|مدرّب خاص|تكليف خاص|ردّ خاص|رفعت التقرير|fixture:/u);
    return result;
  };

  // The wording might be interpreted differently now; trust the valid stored outcome.
  assert.equal(check().status, 0);
  for (const bad of [null, '', 'private-outcome-value', 'Done']) {
    setOutcome(bad);
    const invalid = check();
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /A confirmed reply has a missing or invalid saved outcome/u);
  }

  edit(db => db.exec(`UPDATE messages SET outcome='done' WHERE id=2;
    UPDATE tasks SET status='done' WHERE id=1;
    ALTER TABLE messages DROP COLUMN card_view;
    DELETE FROM settings WHERE key='last_reply_same_trainer_v5';`));
  assert.equal(check().status, 0, 'a valid outcome is accepted on the older supported schema');
});

test('backup validation warns about open invalid deadlines without exposing records or rejecting the backup', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-invalid-deadline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-deadline.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const edit = sql => {
    const db = openDb(filename);
    try { db.exec(sql); } finally { db.close(); }
  };
  edit(`INSERT INTO trainers(id,name) VALUES ('a','مدرّب خاص');
    INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reply_id) VALUES
      (1,'a','تكليف خاص','waiting','2026-02-30T12:00:00Z',NULL),
      (2,'a','تكليف خاص','waiting','private malformed date',NULL),
      (3,'a','تكليف خاص','waiting',NULL,NULL),
      (4,'a','تكليف خاص','waiting','',NULL),
      (5,'a','تكليف خاص','waiting','2028-02-29T14:00:00+02:00',NULL),
      (6,'a','تكليف خاص','done','private closed date',60);
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
      SELECT id,'fixture:'||id,'طلب خاص','2026-01-15T10:00:00Z',trainer_id,'request','recorded',id FROM tasks;
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,outcome)
      VALUES (60,'fixture:60','ردّ خاص','2026-01-15T11:00:00Z','a','reply','confirmed',6,'done');`);
  const check = () => {
    const bytes = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), bytes);
    assert.deepEqual(readdirSync(dir), files);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr,
      /private-|مدرّب خاص|تكليف خاص|طلب خاص|ردّ خاص|fixture:|2026-02-30|2028-02-29/u);
    return result.stderr;
  };

  assert.doesNotMatch(check(), /unusable original timestamp|unusable forwarding timestamp/u);
  edit(`UPDATE messages SET original_at='2026-09-12' WHERE id=1;
    UPDATE messages SET received_at='2026-09-13T11:00:00' WHERE id=2;`);
  const warning = check();
  assert.match(warning, /Archived messages with an unusable original timestamp: 1\./u);
  assert.match(warning, /Archived messages with an unusable forwarding timestamp: 1\./u);
  assert.match(warning, /Archive Excel leaves those timestamp cells blank/u);
  assert.doesNotMatch(warning, /2026-09-12|2026-09-13/u);
  assert.match(warning, /Open assignments with invalid saved deadlines: 2\./u);
  assert.match(warning, /Plan assignments with an unusable saved deadline: 3 \(completed: 1\)\./u);
  assert.match(warning, /\/pending مواعيد غير صالحة/u);

  edit(`UPDATE tasks SET due_at='2026-02-28T12:00:00Z' WHERE id=1;
    UPDATE tasks SET due_at=NULL WHERE id=2;`);
  const remaining=check();
  assert.doesNotMatch(remaining, /invalid saved deadlines|\/pending مواعيد غير صالحة/u);
  assert.match(remaining,/Plan assignments with an unusable saved deadline: 1 \(completed: 1\)\./u);
  assert.match(remaining,/Plan assignments without a saved deadline or usable request timestamp: 1\./u);
});

test('backup validation rejects a saved deadline that contradicts its removal record', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-cleared-deadline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-cleared.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const edit = action => {
    const db = openDb(filename);
    try { action(db); } finally { db.close(); }
  };
  edit(db => {
    db.exec(`INSERT INTO trainers(id,name) VALUES ('a','مدرّب خاص');
      INSERT INTO tasks(id,trainer_id,title,status,due_at,due_cleared) VALUES
        (101,'a','عنوان خاص','waiting',NULL,1),
        (102,'a','عنوان خاص','waiting','',1),
        (103,'a','عنوان خاص','waiting','2026-03-01T12:00:00Z',0);
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
        SELECT id,'fixture:'||id,'طلب خاص','2026-01-15T10:00:00Z',trainer_id,'request','recorded',id FROM tasks;`);
    const { parseDue } = require('../src/dates');
    db.prepare('UPDATE tasks SET due_draft=? WHERE id=101')
      .run(JSON.stringify(parseDue('التسليم بكرا الصبح', '2026-01-15T10:00:00Z').draft));
  });
  const check = (...flags) => {
    const bytes = readFileSync(filename), contents = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, ...flags, filename], {
      cwd: dir, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8',
    });
    assert.deepEqual(readFileSync(filename), bytes);
    assert.deepEqual(readdirSync(dir), contents);
    assert.doesNotMatch(result.stdout + result.stderr, /private-cleared|2026-03-01|عنوان خاص|طلب خاص|مدرّب خاص|fixture:/u);
    return result;
  };
  const valid = check('--fail-on-warning');
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stderr, '');
  assert.match(valid.stdout, /passed its local integrity check/u);

  edit(db => db.exec("UPDATE tasks SET due_at='2026-03-01T12:00:00Z' WHERE id=101"));
  for (const flags of [[], ['--fail-on-warning']]) {
    const contradictory = check(...flags);
    assert.equal(contradictory.status, 1, contradictory.stderr);
    assert.equal(contradictory.stdout, '');
    assert.match(contradictory.stderr, /saved assignment deadline contradicts its removal record/u);
  }
  edit(db => db.exec('ALTER TABLE tasks DROP COLUMN due_cleared'));
  const legacy = check('--fail-on-warning');
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(legacy.stderr, '');
});

test('backup validation detects unreadable reminder receipts but accepts rescheduled tasks', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-reminder-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'private-reminder.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const source = openDb(filename);
  try {
    source.exec(`INSERT INTO trainers(id,name) VALUES ('a','اسم خاص خيالي');
      INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
        (1,'a','تكليف خاص','2026-01-15T12:00:00Z','2026-01-15T14:00:00+02:00'),
        (2,'a','تكليف غيّر موعده','2026-01-18T12:00:00Z','2026-01-15T12:00:00Z');
      INSERT INTO messages(id,message_key,received_at,original_text,type,trainer_id,review,task_id) VALUES
        (1,'fixture:1','2026-01-15T09:00:00Z','نص غير متاح','request','a','recorded',1),
        (2,'fixture:2','2026-01-15T09:00:00Z','نص غير متاح','request','a','recorded',2);`);
  } finally { source.close(); }
  const check = () => {
    const original = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), files);
    assert.doesNotMatch(result.stdout + result.stderr, /private-reminder|اسم خاص خيالي|نص غير متاح|2026-02-30|fictional stamp/u);
    return result;
  };
  const good = check();
  assert.equal(good.status, 0, good.stderr);
  const save = value => {
    const db = openDb(filename);
    try { db.prepare('UPDATE tasks SET last_reminder_for=? WHERE id=1').run(value); }
    finally { db.close(); }
  };
  for (const bad of ['2026-02-30T12:00:00Z', 'now', 'fictional stamp']) {
    save(bad);
    const result = check();
    assert.equal(result.status, 1, bad);
    assert.match(result.stderr, /A saved reminder receipt has an invalid deadline/u);
  }
  save(null);
  assert.equal(check().status, 0, 'a reminder that has never been sent has no receipt to check');
});

test('backup validation separately warns about current unconfirmed reminders and unusable attempts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-attempt-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-attempt.sqlite');
  const edit = sql => {
    const db = openDb(filename);
    try { db.exec(sql); } finally { db.close(); }
  };
  edit(`INSERT INTO trainers(id,name) VALUES ('a','مدرب خيالي خاص');
    INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
      (1,'a','تكليف خاص','2026-01-15T12:00:00Z',NULL),
      (2,'a','تكليف خاص','2026-01-15T12:00:00Z',NULL),
      (3,'a','تكليف خاص','2026-01-18T12:00:00Z',NULL),
      (4,'a','تكليف خاص','2026-01-15T12:00:00Z','2026-01-15T14:00:00+02:00');
    INSERT INTO messages(id,message_key,received_at,original_text,type,trainer_id,review,task_id)
      SELECT id,'fixture:'||id,'2026-01-15T09:00:00Z','نص خيالي خاص','request',trainer_id,'recorded',id FROM tasks;
    INSERT INTO reminder_unconfirmed(task_id,deadline) VALUES
      (1,'2026-01-15T14:00:00+02:00'), (2,'2026-02-30T12:00:00Z'),
      (3,'2026-01-15T12:00:00Z'), (4,'2026-01-15T12:00:00Z');`);
  const check = () => {
    const bytes = readFileSync(filename);
    const files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), filename],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), bytes);
    assert.deepEqual(readdirSync(dir), files);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /private-attempt|مدرب خيالي|نص خيالي|تكليف خاص|fixture:|2026-0[12]-/u);
    return result.stderr;
  };
  const warning = check();
  assert.match(warning, /Telegram reminders with unconfirmed delivery: 1\./u);
  assert.match(warning, /Unreadable or outdated reminder attempts: 3\./u);
  assert.match(warning, /review the private Telegram chat before resuming scheduled reminders/u);
  assert.match(warning, /\/pending محاولات التذكير/u);

  edit('DELETE FROM reminder_unconfirmed WHERE task_id=1');
  const staleOnly = check();
  assert.doesNotMatch(staleOnly, /Telegram reminders with unconfirmed delivery|\/pending محاولات التذكير/u);
  assert.match(staleOnly, /Unreadable or outdated reminder attempts: 3\./u);

  // An equivalent offset for the current deadline is still the same attempt.
  edit(`DELETE FROM reminder_unconfirmed;
    INSERT INTO reminder_unconfirmed(task_id,deadline) VALUES (1,'2026-01-15T14:00:00+02:00');`);
  const currentOnly = check();
  assert.match(currentOnly, /Telegram reminders with unconfirmed delivery: 1\./u);
  assert.match(currentOnly, /review the private Telegram chat before resuming scheduled reminders/u);
  assert.match(currentOnly, /\/pending محاولات التذكير/u);
  assert.doesNotMatch(currentOnly, /Unreadable or outdated reminder attempts/u);

  // A confirmed delivery clears the attempt and no longer needs a warning.
  edit("UPDATE tasks SET last_reminder_for='2026-01-15T12:00:00Z' WHERE id=1");
  assert.doesNotMatch(check(), /reminder attempts|reminders with unconfirmed delivery/u);
  // Earlier schema versions do not have this optional attempt table.
  edit('DROP TRIGGER clear_unconfirmed_reminder_v3; DROP TRIGGER delete_unconfirmed_reminder; DROP TABLE reminder_unconfirmed;');
  assert.doesNotMatch(check(), /reminder attempts|reminders with unconfirmed delivery/u);
});

test('backup validation distinguishes uncertain card delivery from inconsistent saved card state', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-card-warning-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-card-warning.sqlite');
  const db = openDb(filename);
  try {
    db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,pending_view,card_creation_unconfirmed) VALUES
      (101,'private:101','نص خاص تجريبي','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',1),
      (102,'private:102','نص خاص تجريبي','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',0),
      (103,'private:103','نص خاص تجريبي','2026-01-15T10:00:00Z','note','recorded',201,'{}',1),
      (104,'private:104','نص خاص تجريبي','2026-01-15T10:00:00Z','note','recorded',NULL,NULL,1),
      (105,'private:105','نص خاص تجريبي','2026-01-15T10:00:00Z','note','recorded',NULL,'{}',2),
      (106,'private:106','نص خاص تجريبي','2026-01-15T10:00:00Z','note','recorded',NULL,'{}','private-invalid'),
      (107,'private:107','نص خاص تجريبي','2026-01-15T10:00:00Z','note','recorded',0,'{}',0),
      (108,'private:108','نص خاص تجريبي','2026-01-15T10:00:00Z','note','recorded','private-invalid-id',NULL,0);`);
  } finally { db.close(); }
  const check = () => {
    const original = readFileSync(filename), entries = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), filename],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /private-card-warning|private:|نص خاص|2026-01-15|\b10[1-6]\b|\b201\b/u);
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), entries);
    return result.stderr;
  };
  const advisory = check();
  assert.match(advisory, /Inconsistent saved Telegram card delivery states: 4\./u);
  assert.match(advisory, /Saved Telegram card IDs are invalid: 2\./u);
  assert.match(advisory, /do not resume automatic card delivery until these records are verified/u);
  assert.match(advisory, /New Telegram cards with unconfirmed delivery: 1\./u);
  assert.match(advisory, /review the coordinator's Telegram chat before resuming automatic delivery/u);
  assert.match(advisory, /\/pending بطاقات بلا تأكيد/u);

  const legacy = new DatabaseSync(filename);
  try { legacy.exec('DROP INDEX inconsistent_card_delivery_by_id; ALTER TABLE messages DROP COLUMN card_creation_unconfirmed'); }
  finally { legacy.close(); }
  const legacyAdvisory = check();
  assert.doesNotMatch(legacyAdvisory, /unconfirmed delivery|Inconsistent saved Telegram card delivery states/u,
    'older backups do not claim uncertainty they did not track');
  assert.match(legacyAdvisory, /Saved Telegram card IDs are invalid: 2\./u);
});

test('backup validation detects unreadable daily summaries and preserves a resumable one', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-summary-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'private-summary.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const date = '2026-01-15';
  const pages = ['صفحة خاصة أولى', 'صفحة خاصة ثانية'];
  const now = new Date(date + 'T15:42:00Z');
  const save = raw => {
    const db = openDb(filename);
    try { db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('daily_summary',?)").run(raw); }
    finally { db.close(); }
  };
  const check = () => {
    const original = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), files);
    assert.doesNotMatch(result.stdout + result.stderr, /private-summary|صفحة خاصة|fictional summary|2026-01-15/u);
    return result;
  };
  for (const raw of ['{fictional summary',
    JSON.stringify({ date: '2026-02-30', pages, next: 1 }),
    JSON.stringify({ date, pages, next: 2 }),
    JSON.stringify({ date, next: 1 }),
    JSON.stringify({ date, recovered: 'true' }),
    JSON.stringify({ date, page: pages }),
    JSON.stringify({ date, recovered: true, pages, next: 1 }),
    JSON.stringify({ date, unconfirmed: true, confirmed: 2, total: 2 }),
    JSON.stringify({ date, unconfirmed: true, confirmed: 1, total: 2, pages }),
  ]) {
    save(raw);
    const bad = check();
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Saved daily summary delivery progress is unreadable/u);
  }
  for (const status of [{ date }, { date, recovered: true }, { date, pages, next: 1 }]) {
    save(JSON.stringify(status));
    const good = check();
    assert.equal(good.status, 0, good.stderr);
    assert.doesNotMatch(good.stderr, /Unconfirmed daily summary delivery/u);
  }
  save(JSON.stringify({ date, unconfirmed: true, confirmed: 1, total: 2 }));
  const advisory = check();
  assert.equal(advisory.status, 0, advisory.stderr);
  assert.match(advisory.stdout, /passed its local integrity check/u);
  assert.match(advisory.stderr, /Unconfirmed daily summary delivery: 1 of 2 pages confirmed\./u);
  assert.match(advisory.stderr, /will not replay automatically/u);
  assert.match(advisory.stderr, /use \/pending to see current assignments/u);

  const restored = join(dir, 'restored.sqlite');
  const { sendSummary } = require('../src/summary');
  copyFileSync(filename, restored);
  const uncertain = openDb(restored);
  try {
    await sendSummary(uncertain, now, async () => assert.fail('the unconfirmed summary must not replay after restore'));
  } finally { uncertain.close(); }

  save(JSON.stringify({ date, pages, next: 1 }));
  const original = readFileSync(filename);
  copyFileSync(filename, restored);
  const db = openDb(restored);
  const delivered = [];
  try {
    await sendSummary(db, now, async page => delivered.push(page));
    await sendSummary(db, now, async page => delivered.push(page));
  } finally { db.close(); }
  assert.deepEqual(delivered, [pages[1]]);
  assert.deepEqual(readFileSync(filename), original);
});

test('backup validation distinguishes invalid OneDrive queues from inconsistent archive receipts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-export-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'private-export.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const check = (pending, archive, snapshot = null) => {
    const db = openDb(filename);
    try {
      db.exec("DELETE FROM settings WHERE key IN ('export_pending','export_archive_uploaded','export_archive_snapshot')");
      const set = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
      if (pending !== null) set.run('export_pending', pending);
      if (archive !== null) set.run('export_archive_uploaded', archive);
      if (snapshot !== null) set.run('export_archive_snapshot', snapshot);
    } finally { db.close(); }
    const original = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), files);
    assert.doesNotMatch(result.stdout + result.stderr, /private-export|fictional pending|fictional archive|private snapshot|a{64}/u);
    return result;
  };
  for (const [pending, archive] of [['fictional pending', null], ['0', null],
    ['9999999999999999999', null], ['fictional pending', 'fictional archive']]) {
    const result = check(pending, archive);
    assert.equal(result.status, 1, JSON.stringify([pending, archive]));
    assert.match(result.stderr, /The saved OneDrive upload queue could not be read/u);
    assert.doesNotMatch(result.stderr, /saved OneDrive archive receipt/u);
  }
  for (const [pending, archive] of [[null, '1'], ['2', '3'], ['3', 'fictional archive']]) {
    const result = check(pending, archive);
    assert.equal(result.status, 1, JSON.stringify([pending, archive]));
    assert.match(result.stderr, /The saved OneDrive archive receipt does not match the pending upload/u);
    assert.doesNotMatch(result.stderr, /upload queue could not be read/u);
  }
  for (const [pending, archive] of [[null, null], ['3', null], ['3', '3'], ['4', '3']]) {
    const result = check(pending, archive);
    assert.equal(result.status, 0, result.stderr);
  }
  const hash = 'a'.repeat(64);
  for (const args of [[null, null, `3:${hash}`], ['3', null, `3:${hash}`],
    ['4', '3', `4:${hash}`], ['4', '3', `9999999999999999999:${hash}`],
    ['3', '3', 'private snapshot'], ['3', '3', '3:short']]) {
    const result = check(...args);
    assert.equal(result.status, 1, 'rejects an unpaired or malformed archive fingerprint');
    assert.match(result.stderr, /OneDrive archive fingerprint does not match the saved upload receipt/u);
  }
  for (const args of [['3', '3', `3:${hash}`], ['4', '3', `3:${hash}`]]) {
    const result = check(...args);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('backup validation catches inconsistent excluded replies without modifying the input', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-review-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'private-review.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const source = openDb(filename);
  try {
    source.exec(`INSERT INTO trainers(id,name) VALUES ('a','اسم تجريبي');
      INSERT INTO tasks(id,trainer_id,title) VALUES (1,'a','عنوان تجريبي');
      INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,review,card_view,task_id) VALUES
      (1,'ref:1','a','request','synthetic private request','2026-01-15T09:00:00Z','recorded',NULL,1),
      (2,'ref:2','a','reply','synthetic private reply','2026-01-15T10:00:00Z','excluded','{}',NULL);`);
  } finally { source.close(); }
  const check = () => {
    const before = readFileSync(filename);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.deepEqual(readFileSync(filename), before);
    assert.doesNotMatch(result.stdout + result.stderr, /private-review|synthetic private|اسم تجريبي|ref:2/u);
    return result;
  };
  assert.equal(check().status, 0);
  for (const [column, bad, good] of [
    ['type', 'note', 'reply'], ['task_id', 1, null], ['candidate_id', 1, null],
    ['draft', '{"type":"reply","trainer_id":"a","task_id":1}', null], ['outcome', 'done', null],
  ]) {
    const edit = value => {
      const db = new DatabaseSync(filename);
      try { db.prepare(`UPDATE messages SET ${column}=? WHERE id=2`).run(value); }
      finally { db.close(); }
    };
    edit(bad);
    const failure = check();
    assert.equal(failure.status, 1, column);
    assert.match(failure.stderr, /An excluded review record has an invalid type, link, draft, or outcome/u);
    edit(good);
  }
  assert.equal(check().status, 0);
});

test('backup check separates malformed global and per-workbook Sheets retry delays', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-sheets-delay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private-sheets-delay.sqlite');
  const write = entries => {
    const db = openDb(file);
    try {
      const set = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
      for (const entry of entries) set.run(...entry);
    } finally { db.close(); }
  };
  const global = 'google_sheets_throttle', filePrefix = 'google_sheets_file_throttle:';
  const valid = until => JSON.stringify({ until, attempts: 1 });
  const check = () => {
    const before = readFileSync(file), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), file],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /private-|google_sheets|attempts/u);
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(readdirSync(dir), files);
    return result.stderr;
  };
  const globalWarning = /The saved global Google Sheets retry delay could not be read/u;
  const countWarning = /Saved Google Sheets workbook retry delays that could not be read: (\d+)\./u;
  write([[filePrefix, 'private-orphan-prefix'], [filePrefix + 'private-valid', valid(Date.UTC(2099, 0, 1))],
    [filePrefix + 'private-expired', valid(1)], ['ignored:' + filePrefix, 'private-unrelated']]);
  assert.doesNotMatch(check(), /Google Sheets/u);
  write([[global, '']]);
  const blockedGlobal = check();
  assert.match(blockedGlobal, globalWarning);
  assert.doesNotMatch(blockedGlobal, countWarning);
  write([[global, valid(Date.UTC(2099, 0, 1))], [filePrefix + 'private-broken', 'private-bad-value'],
    [filePrefix + 'private-bounds', '{"until":1000,"attempts":6}']]);
  const blockedFiles = check();
  assert.doesNotMatch(blockedFiles, globalWarning);
  assert.equal(blockedFiles.match(countWarning)?.[1], '2');
  assert.match(blockedFiles, /Verify the waiting period before resuming scheduled Google Sheets sync/u);
});

test('backup check counts unreadable protected plan observations without exposing saved cells', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-plan-observation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private-plan-backup.sqlite');
  const db = openDb(file);
  try {
    const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    for (const [name, protectedPlanDeadlines, stalePlanDeadlines, protectedPlanStatuses, stalePlanStatuses] of [
      ['old', undefined],
      ['valid', { count: 4, cells: ['C6', 'C7', 'C18'] }],
      ['count', { count: 0, cells: ['C7'] }],
      ['mixed', { count: 2, cells: ['C6', 'private saved cell'] }],
      ['duplicate', { count: 2, cells: ['C6', 'C6'] }],
      ['stale-valid', undefined, { count: 4, cells: ['C42', 'C43', 'C128'], afterConfirmedInsert: true }],
      ['stale-mixed', { count: 1, cells: ['C6'] }, { count: 1, cells: ['private stale note'] }],
      ['both-unreadable', { count: 0, cells: [] }, { count: 1, cells: ['D666'] }],
      ['status-valid', undefined, undefined, { count: 1, cells: ['D88'], afterConfirmedInsert: true }],
      ['status-invalid', undefined, undefined, { count: 1, cells: ['C99'] }],
      ['status-private', undefined, undefined, { count: 1, cells: ['private status text'] }],
      ['stale-status-valid', undefined, undefined, undefined, { count: 1, cells: ['D89'] }],
      ['stale-status-invalid', undefined, undefined, undefined, { count: 1, cells: ['C98 private stale status'] }],
      ['stale-invalid-insert', undefined, { count: 1, cells: ['C99'], afterConfirmedInsert: 'private saved receipt' }],
    ]) set.run('google_sheets_status:fixture-' + name,
      JSON.stringify({ lastSuccess: '2026-01-02T09:00:00.000Z', protectedPlanDeadlines, stalePlanDeadlines, protectedPlanStatuses, stalePlanStatuses }));
  } finally { db.close(); }
  const before = readFileSync(file), files = readdirSync(dir);
  const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), file],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /passed its local integrity check/u);
  assert.match(result.stderr, /Google Sheets workbooks with unreadable saved protected plan observations: 9\./u);
  assert.equal((result.stderr.match(/let scheduled sync recheck linked workbooks and review \/sync/gu) ?? []).length, 1);
  assert.doesNotMatch(result.stderr, /unreadable saved sync status|verify those plan deadlines against their task cards/u);
  assert.doesNotMatch(result.stdout + result.stderr, /private|fixture-|C6|C7|C18|C42|C43|C128|C99|D88|D89|C98|D666|2026-01-02/u);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir), files);
});

test('backup check summarizes saved pending-report receipt problems without exposing pages or command IDs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-pending-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private-reports.sqlite');
  const db = openDb(file);
  try {
    const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    const entries = [
      '{}', '{"unconfirmed":true,"confirmed":7,"total":11}',
      '{"unconfirmed":true,"confirmed":0,"total":4}', '{"recoveryNotice":"unconfirmed"}',
      '{"recoveryNotice":"retry"}', '{"pages":["private first","private second"],"next":1,"renderedOn":"2026-01-15"}',
      '{"pages":["legacy private page"],"next":0}', '{"pages":["malformed private page"],"next":1}',
      'private broken JSON', '{"unconfirmed":true,"confirmed":2,"total":2}',
      JSON.stringify({ pages: ['compact private page'], next: 0, confirmedPrefix: 2, renderedOn: '2026-01-15' }),
      ...[
        { next: 0, confirmedPrefix: 0 },
        { next: 0, confirmedPrefix: -1 },
        { next: 0, confirmedPrefix: Number.MAX_SAFE_INTEGER },
        { next: 1, confirmedPrefix: 2 },
      ].map(progress => JSON.stringify({ pages: ['invalid private page', 'private second'], ...progress })),
    ];
    entries.forEach((value, index) => set.run('pending_report:777777:' + (888800 + index), value));
    set.run('not_pending_report:777777:888900', 'private irrelevant record');
  } finally { db.close(); }
  const before = readFileSync(file), files = readdirSync(dir);
  const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), file],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /passed its local integrity check/u);
  assert.match(result.stderr, /Saved private report records with an unconfirmed page: 2\./u);
  assert.match(result.stderr, /Saved private report recovery notices with unconfirmed delivery: 1\./u);
  assert.match(result.stderr, /Unreadable saved private report records: 7\./u);
  assert.match(result.stderr, /new \/pending command/u);
  assert.doesNotMatch(result.stdout + result.stderr, /private-reports|private (first|second|page|broken|irrelevant)|777777|8888|7 of 11|2026-01-15/u);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir), files);
});

test('backup check counts malformed plan-week decisions without printing saved choices', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-backup-plan-week-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private-plan-week.sqlite');
  const db = openDb(file);
  const valid = { binding: 'd'.repeat(64), version: 'e'.repeat(16), week: 3 };
  try {
    const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    const rows = [
      ['771001', valid],
      ['771002', { ...valid, week: null }],
      ['771003', { ...valid, version: undefined }],
      ['771004', { ...valid, week: '3' }],
      ['771005', { ...valid, binding: 'private-workbook-reference' }],
      ['771006', { ...valid, version: 'private-invalid-version' }],
      ['invalid-private-suffix', valid],
      ['9007199254740993', valid],
    ];
    for (const [id, value] of rows) set.run('sheets_plan_week:v1:' + id, JSON.stringify(value));
    set.run('sheets_plan_week:v1:771007', 'private invalid JSON');
    set.run('unrelated:771008', 'private unrelated record');
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','synthetic private trainer')");
    const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a','private title',?)");
    const request = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at,draft)
      VALUES (?,?,'a','request','recorded',?,?,'2026-01-15T12:00:00Z',?)`);
    const conflict = 'private fixture من الأسبوع ٢ إلى الأسبوع ٣';
    for (const [id, due, text, draft] of [
      [771009, null, conflict, JSON.stringify({ type: 'note', trainer_id: 'a', task_id: null })],
      [771010, null, 'الأسبوع الثالث', null],
      [771011, '2026-02-30T12:00:00Z', conflict, null],
    ]) {
      task.run(id, due);
      request.run(id, 'fixture:'+id, id, text, draft);
      set.run('sheets_plan_week:v1:'+id, JSON.stringify(valid));
    }
  } finally { db.close(); }
  const original = readFileSync(file), files = readdirSync(dir);
  const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), file],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Unreadable saved Google Sheets plan-week decisions: 7\./u);
  assert.match(result.stderr, /Saved active Google Sheets plan-week choices without an eligible archived assignment: 3\./u);
  assert.match(result.stderr, /Workbook bindings were not checked/u);
  assert.match(result.stderr, /confirm a replacement with \/planweek/u);
  assert.doesNotMatch(result.stdout + result.stderr, /private[- ]|7710|9007199254740993|d{64}|e{16}/u);
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(readdirSync(dir), files);
});

test('backup check counts invalid grouped KPI dismissals without exposing or rewriting the archive', t => {
  const { setGroupedKpiAcknowledged } = require('../src/trainer-sheet-data');
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-group-dismissal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private-grouped-kpi.sqlite');
  openDb(file).close();
  const verify = () => {
    const contents = readFileSync(file), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), file],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /private-grouped|synthetic clear text|70000[1-8]|v1:[a-f0-9]{64}|حضور خاص|درجة خاصة/u);
    assert.deepEqual(readFileSync(file), contents);
    assert.deepEqual(readdirSync(dir), files);
    return result.stderr;
  };
  assert.doesNotMatch(verify(), /Invalid saved grouped KPI dismissals/u, 'older backups have no dismissal records');
  const db = openDb(file);
  try {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','حضور خاص'),('b','درجة خاصة')");
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review)
      VALUES (?,?,?,'2026-12-16T11:30:00Z','a','note','pending')`);
    const grouped = 'تقييم جودة الشرح للأسبوع الرابع: ٨٠٪\nتقييم جودة التلاخيص للأسبوع الرابع: ٩٠٪\nsynthetic clear text';
    const get = db.prepare('SELECT * FROM messages WHERE id=?');
    for (let id = 700001; id <= 700007; id++) {
      insert.run(id, 'fixture:' + id, grouped);
      assert.equal(setGroupedKpiAcknowledged(db, get.get(id), true), true);
    }
    db.prepare('UPDATE messages SET draft=? WHERE id=700002')
      .run(JSON.stringify({ type: 'note', trainer_id: 'b', task_id: null }));
    db.exec(`UPDATE messages SET trainer_id='b' WHERE id=700003;
      UPDATE messages SET original_text=original_text||' different' WHERE id=700004;
      UPDATE messages SET review='recorded' WHERE id=700005;
      DELETE FROM messages WHERE id=700006;
      UPDATE settings SET value='synthetic clear text' WHERE key='grouped_kpi_ack:700007';`);
    const setting = db.prepare('SELECT value FROM settings WHERE key=?').get('grouped_kpi_ack:700001').value;
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('grouped_kpi_ack:0700001', setting);
  } finally { db.close(); }
  const output = verify();
  assert.match(output, /Invalid saved grouped KPI dismissals: 6\./u);
  assert.match(output, /not applied.*\/pending تقييمات مجمعة/u);
});

test('backup check separates stale active KPI holds from unreadable or cleared holds', t => {
  const { kpiHoldContext } = require('../src/trainer-sheet-data');
  const { kpiHoldKey } = require('../src/kpi-hold-receipt');
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-kpi-holds-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private-held-evaluations.sqlite');
  openDb(file).close();
  const verify = () => {
    const before = readFileSync(file), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), file],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr,
      /private-held|private-note|fixture unreadable|70030[1-7]|جودة الشرح|مدرب (?:تجريبي|بديل)|٧[٣٤]٪|[a-f0-9]{16}|sheets_kpi_hold/u);
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(readdirSync(dir), files);
    return result.stderr;
  };
  const mismatched = /Saved active Google Sheets KPI holds with a changed evaluation: 2\./u;
  const ineligible = /Saved active Google Sheets KPI holds with no eligible evaluation: 2\./u;
  const unreadable = /Unreadable saved Google Sheets KPI holds: 1\./u;
  const before = verify();
  for (const warning of [mismatched, ineligible, unreadable]) assert.doesNotMatch(before, warning);

  const db = openDb(file);
  try {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','مدرب تجريبي'), ('b','مدرب بديل')");
    const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review)
      VALUES (?,?,?,'fixture unreadable date','a','note','recorded')`);
    const save = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    for (let id = 700301; id <= 700307; id++) {
      insert.run(id, 'private-note-' + id, 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٧٣٪');
      const context = kpiHoldContext(db, id);
      assert.ok(context);
      const value = id === 700307 ? '{fixture unreadable receipt' : JSON.stringify({
        binding: context.binding, held: id !== 700306, version: 'e'.repeat(16),
      });
      save.run(kpiHoldKey(id), value);
    }
    // Keep one exact active receipt and one cleared receipt (even after
    // changing the latter's record). Neither should become a warning.
    db.exec(`UPDATE messages SET trainer_id='b' WHERE id=700302;
      UPDATE messages SET original_text=replace(original_text,'٧٣٪','٧٤٪') WHERE id IN (700303,700306);
      UPDATE messages SET received_at='2027-01-01T12:00:00Z' WHERE id=700304;
      DELETE FROM messages WHERE id=700305;`);
  } finally { db.close(); }
  const after = verify();
  for (const warning of [mismatched, ineligible, unreadable]) assert.match(after, warning);

  const { transaction } = require('../src/db');
  const { stageCorrection, commitCorrection } = require('../src/corrections');
  const withTracker = action => {
    const tracker = openDb(file);
    try { return transaction(tracker, () => action(tracker)); } finally { tracker.close(); }
  };
  const receipt = tracker => tracker.prepare('SELECT value FROM settings WHERE key=?').get(kpiHoldKey(700301)).value;
  const beforeDraft = withTracker(receipt);
  const draft = withTracker(tracker => stageCorrection(tracker, 700301, { trainer_id: 'b' }));
  assert.deepEqual(draft, { trainer_id: 'b', type: 'note', task_id: null });
  const staged = verify();
  for (const warning of [mismatched, ineligible, unreadable]) assert.match(staged, warning);
  assert.equal(withTracker(receipt), beforeDraft);

  const applied = withTracker(tracker => commitCorrection(tracker, 700301));
  assert.equal(applied.trainer_id, 'b');
  assert.equal(applied.draft, null);
  const corrected = verify();
  assert.match(corrected, /Saved active Google Sheets KPI holds with a changed evaluation: 3\./u);
  assert.match(corrected, /Stale holds are not applied; existing evaluation records remain unchanged. Review \/sync after restoring\./u);
  assert.doesNotMatch(corrected, mismatched);
  for (const warning of [ineligible, unreadable]) assert.match(corrected, warning);
  assert.equal(withTracker(receipt), beforeDraft);
  assert.match(after, /Stale holds are not applied[^\n]+Review \/sync after restoring/u);
});

test('backup validation quietly distinguishes unreadable, missing and orphan OneDrive destinations', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-destination-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-destination.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const pin = JSON.stringify({ driveId: 'private-test-drive', folderId: 'private-test-folder' });
  const check = values => {
    const db = openDb(filename);
    try {
      db.exec("DELETE FROM settings WHERE key LIKE 'export_%'");
      const save = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
      for (const [key, value] of Object.entries(values)) save.run('export_' + key, value);
    } finally { db.close(); }
    const original = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, filename], { cwd: dir, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /private-destination|private-test|private raw value/u);
    assert.deepEqual(readFileSync(filename), original, 'the backup is read-only');
    assert.deepEqual(readdirSync(dir), files);
    return result.stderr;
  };
  assert.match(check({ pending: '2', onedrive_destination: 'private raw value' }), /destination could not be read/u);
  assert.match(check({ pending: '2', archive_uploaded: '1' }), /prior OneDrive attempt has no saved destination/u);
  assert.match(check({ pending: '2', last_issue: '{"generation":"2","file":"archive","status":503}' }),
    /prior OneDrive attempt has no saved destination/u);
  assert.match(check({ onedrive_destination: pin }), /destination has no pending upload/u);
  for (const values of [{ pending: '2' }, { pending: '2', onedrive_destination: pin },
    { pending: '2', archive_uploaded: '1', onedrive_destination: pin },
    { pending: '2', last_issue: '{"generation":"2","file":"archive","status":503,"stage":"auth"}' }]) {
    assert.doesNotMatch(check(values), /OneDrive.+destination/u);
  }
});

test('strict backup validation distinguishes legacy completion, conflicting or incomplete destination history, and a valid saved target', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-last-destination-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-destination-history.sqlite');
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const pin = JSON.stringify({ driveId: 'private-drive-A', folderId: 'private-folder-A' });
  const other = JSON.stringify({ driveId: 'private-drive-B', folderId: 'private-folder-B' });
  const time = '2020-12-14T08:00:00Z';
  function check(values, expected, warning) {
    const db = openDb(filename);
    try {
      db.exec("DELETE FROM settings WHERE key LIKE 'export_%'");
      const save = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
      for (const [key, value] of Object.entries(values)) save.run('export_' + key, value);
    } finally { db.close(); }
    const original = readFileSync(filename), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [script, '--fail-on-warning', filename],
      { cwd: dir, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
    assert.equal(result.status, expected, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    if (warning) assert.match(result.stderr, warning);
    else assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout + result.stderr, /private-destination-history|private-drive|private-folder|private raw/u);
    assert.deepEqual(readFileSync(filename), original);
    assert.deepEqual(readdirSync(dir), files);
  }
  check({ last_success: time }, 2, /saved time but no saved destination/u);
  check({ last_success: time, pending: '1' }, 2, /saved time but no saved destination/u);
  check({ last_success: time, onedrive_last_destination: 'private raw value' }, 2, /destination could not be read/u);
  check({ last_success: time, onedrive_last_destination: pin, pending: '1', onedrive_destination: other },
    2, /pending OneDrive destination conflicts with the last confirmed destination/u);
  check({ onedrive_last_destination: pin }, 2, /last destination has no confirmed upload time/u);
  check({ last_success: time, onedrive_last_destination: pin }, 0);
  check({ last_success: time, onedrive_last_destination: pin, pending: '1' }, 0);
  check({ last_success: time, onedrive_last_destination: pin, pending: '1', onedrive_destination: pin }, 0);
  check({ last_success: time, pending: '1', onedrive_destination: pin }, 0);
});

test('a restored completed OneDrive backup rejects a new account while retaining the last destination and success', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-completed-destination-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.sqlite'), copy = join(dir, 'restore.sqlite');
  const { markDirty } = require('../src/db');
  const { exportPending, exportStatus } = require('../src/exports');
  const original = { driveId: 'private-drive-original', folderId: 'private-folder-original' };
  let folder = original;
  const writes = [];
  const upload = Object.assign(async (name, bytes, destination) => {
    writes.push([name, destination]);
  }, { resolveDestination: async () => folder });
  const db = openDb(source);
  try {
    markDirty(db);
    await exportPending(db, upload, () => Date.parse('2020-12-14T08:00:00Z'));
  } finally { db.close(); }
  const sourceBytes = readFileSync(source);
  const check = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), '--fail-on-warning', source],
    { cwd: dir, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.doesNotMatch(check.stdout + check.stderr, /private-drive|private-folder/u);
  copyFileSync(source, copy);
  const restored = openDb(copy);
  try {
    const get = key => restored.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    const success = get('export_last_success');
    const pin = get('export_onedrive_last_destination');
    markDirty(restored);
    const generation = get('export_pending');
    folder = { ...original, driveId: 'other-private-drive' };
    await assert.rejects(exportPending(restored, upload), /OneDrive destination changed/u);
    assert.equal(writes.length, 2);
    assert.equal(get('export_pending'), generation);
    assert.equal(get('export_last_success'), success);
    assert.equal(get('export_onedrive_last_destination'), pin);
    assert.equal(get('export_onedrive_destination'), undefined);
    folder = original;
    await exportPending(restored, upload);
    assert.equal(writes.length, 4);
    assert.ok(writes.every(([, destination]) => JSON.stringify(destination) === pin));
    assert.equal(exportStatus(restored).pending, false);
  } finally { restored.close(); }
  assert.deepEqual(readFileSync(source), sourceBytes);
});

test('a checked OneDrive backup keeps its confirmed archive tied to the same folder on restore', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-folder-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'private-destination-source.sqlite'), restoredFile = join(dir, 'restored.sqlite');
  const { markDirty } = require('../src/db');
  const { exportPending, exportStatus } = require('../src/exports');
  const { ProviderRequestError } = require('../src/provider-errors');
  const originalDestination = { driveId: 'private-test-drive', folderId: 'private-test-folder' };
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  let destination = originalDestination, rejected = true;
  const writes = [];
  const upload = Object.assign(async (name, data, resolved) => {
    writes.push([name, resolved]);
    if (rejected && name === tracking) throw new ProviderRequestError('OneDrive upload', 403);
  }, { resolveDestination: async () => destination });
  const db = openDb(filename);
  try {
    markDirty(db);
    await assert.rejects(exportPending(db, upload), /HTTP 403/u);
  } finally { db.close(); }

  const original = readFileSync(filename);
  const check = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), filename],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.doesNotMatch(check.stdout + check.stderr, /private-test|private-destination-source|OneDrive.+destination/u);
  copyFileSync(filename, restoredFile);
  const restored = openDb(restoredFile);
  try {
    rejected = false;
    destination = { ...originalDestination, driveId: 'other-private-drive' };
    await assert.rejects(exportPending(restored, upload), /OneDrive destination changed/u);
    assert.deepEqual(writes, [[archive, originalDestination], [tracking, originalDestination]]);
    assert.equal(exportStatus(restored).pending, true);
    assert.equal(exportStatus(restored).lastSuccess, null);
    destination = originalDestination;
    await exportPending(restored, upload);
    assert.deepEqual(writes, [[archive, originalDestination], [tracking, originalDestination], [tracking, originalDestination]]);
    assert.equal(exportStatus(restored).pending, false);
  } finally { restored.close(); }
  assert.deepEqual(readFileSync(filename), original);
});

test('a restored OneDrive backup retries an unconfirmed refreshed archive in the original folder', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-unconfirmed-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'private-fixture-source.sqlite'), copy = join(dir, 'restored.sqlite');
  const { markDirty } = require('../src/db');
  const { exportPending, exportStatus } = require('../src/exports');
  const { sendSyncReport } = require('../src/sync-report');
  const { MissingUploadConfirmationError, ProviderRequestError } = require('../src/provider-errors');
  const { Workbook } = require('exceljs');
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const originalFolder = { driveId: 'private-fixture-drive', folderId: 'private-fixture-folder' };
  const originalMessage = 'ملاحظة تجريبية أولى خاصة';
  const newMessage = 'رسالة تجريبية جديدة خاصة';
  const date = '2027-01-02T09:00:00Z', time = Date.parse(date);
  let destination = originalFolder, fail = 'tracking';
  const uploads = [], lookups = [];
  const upload = Object.assign(async (name, bytes, target) => {
    uploads.push({ name, bytes, target });
    if (fail === 'tracking' && name === tracking) throw new ProviderRequestError('Synthetic tracking upload', 403);
    if (fail === 'archive' && name === archive) throw new MissingUploadConfirmationError();
  }, { resolveDestination: async () => { lookups.push(destination); return destination; } });
  const db = openDb(source);
  try {
    const add = db.prepare("INSERT INTO messages(id,message_key,original_text,received_at,type,review) VALUES(?,?,?,?,'note','recorded')");
    add.run(1, 'fixture:1', originalMessage, date);
    markDirty(db);
    await assert.rejects(exportPending(db, upload, () => time), /HTTP 403/u);
    assert.equal(exportStatus(db, time).archiveUploaded, true);
    add.run(2, 'fixture:2', newMessage, '2027-01-02T09:01:00Z');
    markDirty(db);
    fail = 'archive';
    await assert.rejects(exportPending(db, upload, () => time + 60_000), MissingUploadConfirmationError);
    assert.equal(exportStatus(db, time + 60_000).archiveUploaded, false);
    assert.deepEqual(uploads.map(({ name }) => name), [archive, tracking, archive]);
  } finally { db.close(); }

  const originalBytes = readFileSync(source), originalFiles = readdirSync(dir);
  const check = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), source],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /passed its local integrity check/u);
  assert.match(check.stderr, /pending OneDrive archive upload has no saved confirmation/u);
  assert.doesNotMatch(check.stdout + check.stderr, /private-fixture|ملاحظة تجريبية|رسالة تجريبية/u);
  assert.deepEqual(readFileSync(source), originalBytes);
  assert.deepEqual(readdirSync(dir), originalFiles);

  copyFileSync(source, copy);
  const restored = openDb(copy);
  try {
    let report;
    const beforeReport = [uploads.length, lookups.length];
    await sendSyncReport(restored, [], { message_id: 11, chat: { id: 7 } }, { month: '' },
      async text => { report = text; }, () => time + 120_000);
    assert.match(report, /ينتظر تأكيد رفع الأرشيف/u);
    assert.doesNotMatch(report, /آخر رفع مؤكّد للملفّين:|private-fixture|ملاحظة تجريبية|رسالة تجريبية/u);
    assert.deepEqual([uploads.length, lookups.length], beforeReport);
    fail = null;
    destination = { ...originalFolder, folderId: 'private-fixture-other-folder' };
    await assert.rejects(exportPending(restored, upload, () => time + 120_000), /OneDrive destination changed/u);
    assert.equal(uploads.length, beforeReport[0], 'a restored backup must not upload outside its pinned folder');
    assert.equal(exportStatus(restored, time + 120_000).pending, true);
    assert.equal(exportStatus(restored, time + 120_000).lastSuccess, null);
    destination = originalFolder;
    await exportPending(restored, upload, () => time + 120_000);
    await exportPending(restored, upload, () => time + 120_000);
    assert.deepEqual(uploads.map(({ name }) => name), [archive, tracking, archive, archive, tracking]);
    assert.ok(uploads.every(({ target }) => target.driveId === originalFolder.driveId && target.folderId === originalFolder.folderId));
    const rows = async bytes => {
      const book = new Workbook();
      await book.xlsx.load(bytes);
      return book.worksheets[0].getSheetValues().filter(Boolean);
    };
    const previous = await rows(uploads[0].bytes), retried = await rows(uploads[3].bytes);
    assert.deepEqual(await rows(uploads[2].bytes), retried);
    assert.equal(retried.filter(row => row.includes(newMessage)).length, 1);
    assert.deepEqual(retried.filter(row => !row.includes(newMessage)), previous);
    assert.equal(exportStatus(restored, time + 120_000).lastSuccess, time + 120_000);
    assert.equal(exportStatus(restored, time + 120_000).pending, false);
  } finally { restored.close(); }
  assert.deepEqual(readFileSync(source), originalBytes, 'resuming the copied backup does not modify its source');
});

test('backup check reports Telegram Excel receipt counts without exposing saved values', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-backup-telegram-excel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private-telegram-export.sqlite');
  openDb(file).close();
  const verify = () => {
    const original = readFileSync(file), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), file],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr,
      /private-telegram-export|private damaged confirmation|telegram_export:|45678123|7821300|[a-f0-9]{64}/u);
    assert.deepEqual(readFileSync(file), original);
    assert.deepEqual(readdirSync(dir), files);
    return result.stderr;
  };
  const unreadable = /Unreadable saved Telegram Excel download receipts: 4\./u;
  const unknown = /Saved Telegram Excel downloads with unconfirmed delivery: 2\./u;
  assert.doesNotMatch(verify(), /Telegram Excel download/u);
  const db = openDb(file);
  try {
    const save = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    for (const [key, value] of [
      ['45678123:78213001', '1'], ['45678123:78213002', 'archive-deferred'],
      ['45678123:78213003', 'archive-rejected'], ['45678123:78213004', 'archive:' + 'a'.repeat(64)],
      ['45678123:78213005', 'archive:' + 'b'.repeat(64) + ':tracking-rejected'],
      ['45678123:78213006', 'archive-timeout'], ['45678123:78213007', 'tracking-unconfirmed'],
      ['45678123:78213008', 'private damaged confirmation'], ['45678123:78213009', 'archive:private damaged confirmation'],
      ['45678123:078213010', '1'], ['9007199254740992:78213011', '1'],
    ]) save.run('telegram_export:' + key, value);
  } finally { db.close(); }
  const output = verify();
  assert.match(output, unreadable);
  assert.match(output, unknown);
  assert.match(output, /review the private Telegram chat before requesting another copy/u);
});

test('backup preflight distinguishes undated KPI blockers from generic timestamps and active holds', t => {
  const { archivedKpiHoldContext } = require('../src/trainer-sheet-data');
  const { kpiHoldKey } = require('../src/kpi-hold-receipt');
  const dir=mkdtempSync(join(tmpdir(),'cordnator-kpi-date-preflight-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'private-kpi-date-source.sqlite');
  const db=openDb(file);
  try {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','private trainer A'),('b','private trainer B')");
    const put=db.prepare(`INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review,draft)
      VALUES (?,?,?,?,?,?,?,?,?)`);
    const implicit='تقييم جودة الشرح للأسبوع ١: ٨٧٪', explicit='تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٧-٠١: ٨٧٪';
    const add=(id,text=implicit,trainer='a',original='private bad date',received='private bad date',type='note',review='recorded',draft=null)=>
      put.run(id,'private-note-'+id,trainer,text+'\nprivate score details',original,received,type,review,draft);
    add(701001);
    add(701002,implicit,'b','2026-02-30T12:00:00Z','2027-01-01T10:00:00','note','recorded',JSON.stringify({type:'note',trainer_id:'a',task_id:null}));
    add(701003,explicit);
    add(701004,explicit); // Exact active hold, even while a correction is pending.
    add(701005,explicit); // Stale hold.
    add(701006,explicit); // Unreadable hold.
    add(701007,explicit); // Cleared hold.
    add(701008,implicit,'a','private bad date','2027-01-01T10:00:00Z');
    add(701009,explicit,'a','2027-01-01T10:00:00Z','private bad date');
    add(701010,implicit,'a','private bad date','private bad date','note','pending');
    add(701011,implicit,'a','private bad date','private bad date','reply');
    add(701012,'private unrelated note');
    add(701013,explicit.replace('٢٠٢٧-٠١','٢٠٢٧-١٣'));
    add(701014,implicit.replace('٨٧٪','١٠١٪'));
    add(701015,implicit,null);
    const save=db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    for (const [id,held] of [[701004,true],[701005,true],[701007,false]]) {
      const context=archivedKpiHoldContext(db,id);
      save.run(kpiHoldKey(id),JSON.stringify({binding:context.binding,held,version:'a'.repeat(16)}));
    }
    save.run(kpiHoldKey(701006),'private broken receipt');
    db.prepare("UPDATE messages SET original_text=replace(original_text,'٨٧٪','٨٨٪') WHERE id=701005").run();
    db.prepare("UPDATE messages SET draft=? WHERE id=701004").run(JSON.stringify({type:'note',trainer_id:'b',task_id:null}));
  } finally {db.close();}
  const verify=(...flags)=>{
    const before=readFileSync(file), files=readdirSync(dir);
    const result=spawnSync(process.execPath,[resolve(__dirname,'../scripts/check-backup.js'),...flags,file],{cwd:dir,env:{},encoding:'utf8'});
    assert.deepEqual(readFileSync(file),before);
    assert.deepEqual(readdirSync(dir),files);
    assert.doesNotMatch(result.stdout+result.stderr,/private|70100[1-9]|70101[0-5]|٨[٧٨]٪|جودة الشرح|2027-01-01T10:00:00|[a-f0-9]{16}/u);
    return result;
  };
  const result=verify();
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/passed its local integrity check/u);
  assert.match(result.stderr,/Recorded KPI evaluations with an unknown month and no usable timestamp: 2\./u);
  assert.match(result.stderr,/Recorded KPI evaluations with an explicit month, unusable timestamps and no active matching hold: 4\./u);
  assert.match(result.stderr,/may block every linked month[^\n]+\/kpiunplaced id <trainer>/u);
  assert.match(result.stderr,/may block their linked monthly workbook/u);
  const strict=verify('--fail-on-warning');
  assert.equal(strict.status,2,strict.stderr);
  assert.match(strict.stderr,/Review the backup warnings before proceeding/u);
});

test('backup plan-date warnings count only assignments the workbook writer cannot place', t => {
  const dir=mkdtempSync(join(tmpdir(),'cordnator-plan-date-preflight-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'private-plan-source.sqlite');
  const db=openDb(file);
  try {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','private trainer A'),('b','private trainer B')");
    const task=db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reply_id) VALUES (?,?,'private task',?,?,?)");
    const message=db.prepare(`INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review,task_id,outcome)
      VALUES (?,?,?,'private request',?,?,?,?,?,?)`);
    const valid='2027-01-01T10:00:00Z', invalid='2026-02-30T12:00:00Z';
    const add=(id,trainer,due,original,received,status='waiting')=>{
      task.run(id,trainer,due,status,status==='done'?id+100:null);
      message.run(id,'private-key-'+id,trainer,original,received,'request','recorded',id,null);
      if(status==='done') message.run(id+100,'private-reply-'+id,trainer,valid,valid,'reply','confirmed',id,'done');
    };
    add(702001,'a',invalid,valid,valid);
    add(702002,'b','private invalid deadline',valid,valid,'done');
    add(702003,'a',null,invalid,'private invalid receipt');
    add(702004,'b','',null,'private invalid receipt','done');
    add(702005,'a',null,invalid,valid);
    add(702006,'a',null,valid,'private invalid receipt');
    add(702007,'a',valid,invalid,'private invalid receipt');
    add(702008,'a','',invalid,valid);
    message.run(702009,'private-unrelated','a',invalid,'private invalid receipt','note','recorded',null,null);
  } finally {db.close();}
  const run=(...flags)=>{
    const bytes=readFileSync(file),files=readdirSync(dir);
    const result=spawnSync(process.execPath,[resolve(__dirname,'../scripts/check-backup.js'),...flags,file],{cwd:dir,env:{},encoding:'utf8'});
    assert.deepEqual(readFileSync(file),bytes);
    assert.deepEqual(readdirSync(dir),files);
    assert.doesNotMatch(result.stdout+result.stderr,/private|70200[1-9]|2026-02-30|2027-01-01T10:00:00/u);
    return result;
  };
  const result=run();
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/passed its local integrity check/u);
  assert.match(result.stderr,/Open assignments with invalid saved deadlines: 1\./u);
  assert.match(result.stderr,/Plan assignments with an unusable saved deadline: 2 \(completed: 1\)\./u);
  assert.match(result.stderr,/Plan assignments without a saved deadline or usable request timestamp: 2\./u);
  assert.match(result.stderr,/may block every linked month[^\n]+\/planpreview/u);
  assert.doesNotMatch(result.stderr,/Recorded KPI evaluations/u);
  assert.equal(run('--fail-on-warning').status,2);
  const restored=openDb(file);
  try {
    restored.prepare("UPDATE tasks SET due_at='2027-01-01T10:00:00Z' WHERE id IN (702001,702002,702004)").run();
    restored.prepare("UPDATE messages SET received_at='2027-01-01T10:00:00Z' WHERE id=702003").run();
  } finally {restored.close();}
  const fixed=run();
  assert.equal(fixed.status,0,fixed.stderr);
  assert.doesNotMatch(fixed.stderr,/Plan assignments with an unusable saved deadline|Plan assignments without a saved deadline|Open assignments with invalid saved deadlines/u);
  assert.match(fixed.stderr,/Archived messages with an unusable forwarding timestamp/u, 'generic archive timestamps still need review');
});

test('backup preflight counts completed assignments with genuinely uncertain delivery timing', t => {
  const { completionTimingBackupWarningCount }=require('../src/trainer-sheet-data');
  const { confirmedLink, confirmedReplyOrder }=require('../src/replies');
  const dir=mkdtempSync(join(tmpdir(),'cordnator-completion-preflight-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'private-completion-source.sqlite');
  const db=openDb(file);
  const latest=tracker=>tracker.exec(`UPDATE tasks AS t SET last_reply_id=(
    SELECT r.id FROM messages r WHERE ${confirmedLink('r','t')} ORDER BY ${confirmedReplyOrder('r')} LIMIT 1)`);
  try {
    db.exec("INSERT INTO trainers(id,name) VALUES ('a','private trainer A'),('b','private trainer B')");
    const task=db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status) VALUES (?,?,'private title',?,'done')");
    const put=db.prepare(`INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review,task_id,outcome)
      VALUES (?,?,?,'private reply text',?,?,?,?,?,?)`);
    const due='2027-01-01T10:00:00Z', early='2027-01-01T09:00:00Z', late='2027-01-01T11:00:00Z', invalid='2027-02-30T10:00:00Z';
    const add=(id,who='a',deadline=due,original=late,received=late)=>{
      task.run(id,who,deadline);
      put.run(id,'private-request-'+id,who,null,early,'request','recorded',id,null);
      put.run(id+100,'private-known-'+id,who,original,received,'reply','confirmed',id,'done');
    };
    const unknown=(id,taskId,who='a',outcome='done')=>put.run(id,'private-unknown-'+id,who,invalid,'private unusable receipt','reply','confirmed',taskId,outcome);
    add(703001); unknown(703201,703001);
    add(703002,'b',due,invalid,'private unusable receipt'); // All completion times unknown.
    add(703003,'a',due,early,late); unknown(703203,703003); // Proven timely.
    add(703004,'a',due,invalid,late); // Valid receipt; proven late.
    add(703005,'a',null,invalid,'private unusable receipt'); // No saved deadline.
    add(703006); unknown(703206,703006,'a','followup'); // Follow-up is not delivery.
    add(703007); put.run(703207,'private-pending','a',invalid,'private unusable receipt','reply','pending',null,null);
    latest(db);
    assert.equal(completionTimingBackupWarningCount(db),2);
  } finally {db.close();}
  const verify=(...flags)=>{
    const bytes=readFileSync(file),files=readdirSync(dir);
    const result=spawnSync(process.execPath,[resolve(__dirname,'../scripts/check-backup.js'),...flags,file],{cwd:dir,env:{},encoding:'utf8'});
    assert.deepEqual(readFileSync(file),bytes);
    assert.deepEqual(readdirSync(dir),files);
    assert.doesNotMatch(result.stdout+result.stderr,/private|703[012]\d{2}|2027-02-30|2027-01-01T10:00:00/u);
    return result;
  };
  const result=verify();
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/passed its local integrity check/u);
  assert.match(result.stderr,/Completed assignments with uncertain delivery timing: 2\./u);
  assert.match(result.stderr,/Completion remains recorded[^\n]+\/plantiming id <trainer>/u);
  assert.doesNotMatch(result.stderr,/Plan assignments with an unusable saved deadline|Plan assignments without a saved deadline|Recorded KPI evaluations/u);
  assert.equal(verify('--fail-on-warning').status,2);
  const restored=openDb(file);
  try {
    restored.prepare("UPDATE messages SET received_at='2027-01-01T11:00:00Z' WHERE id IN (703201,703102)").run();
    latest(restored);
    assert.equal(completionTimingBackupWarningCount(restored),0);
    assert.equal(restored.prepare("SELECT count(*) AS n FROM tasks WHERE status='done'").get().n,7);
  } finally {restored.close();}
  const fixed=verify();
  assert.equal(fixed.status,0,fixed.stderr);
  assert.doesNotMatch(fixed.stderr,/Completed assignments with uncertain delivery timing/u);
  assert.match(fixed.stderr,/Archived messages with an unusable forwarding timestamp/u);
});

test('backup check separately counts text-free read-only and decision command receipts without exposing keys or values', t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-command-report-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.sqlite');
  const prefixes = ['sync_report', 'help', 'kpi_holds_report', 'kpi_missing_report',
    'kpi_unplaced_report', 'plan_timing_report', 'plan_dates_report',
    'plan_conflicts_report', 'plan_missing_report', 'plan_preview_report', 'export_command_notice'];
  const db = openDb(file);
  try {
    const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    for (const prefix of prefixes) {
      set.run(prefix + ':777777:888801', '1');
      set.run(prefix + ':777777:888802', 'unconfirmed');
    }
    set.run('sync_report:777777:888803', 'private damaged value');
    set.run('help:private-key', '1');
    set.run('help:777777:9007199254740993', 'unconfirmed');
    set.run('plan_preview_report:777777:0', '1');
    set.run('plan_week_command:777777:888804', 'unconfirmed');
    set.run('kpi_hold_command:777777:888805', 'private damaged value');
    set.run('plan_week_command:777777:888807', '1');
    set.run('kpi_hold_command:777777:888808', 'unconfirmed');
    set.run('kpi_hold_command:private-key', '1');
    set.run('not_plan_week_command:777777:888809', 'private unrelated');
    set.run('not_sync_report:777777:888806', 'private unrelated');
  } finally { db.close(); }
  const check = (...flags) => {
    const before = readFileSync(file), files = readdirSync(dir);
    const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), ...flags, file],
      { cwd: dir, env: {}, encoding: 'utf8' });
    assert.match(result.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(result.stdout + result.stderr, /777777|88880|9007199254740993|private-key|private damaged|private unrelated/u);
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(readdirSync(dir), files);
    return result;
  };
  for (const flags of [[], ['--fail-on-warning']]) {
    const result = check(...flags);
    assert.equal(result.status, flags.length ? 2 : 0, result.stderr);
    assert.match(result.stderr, /Saved read-only command replies with unconfirmed delivery: 11\./u);
    assert.match(result.stderr, /Unreadable saved read-only command reply receipts: 4\./u);
    assert.match(result.stderr, /send a new \/sync or other relevant read-only command/u);
    assert.match(result.stderr, /Saved plan or KPI decision command replies with unconfirmed delivery: 2\./u);
    assert.match(result.stderr, /Unreadable saved plan or KPI decision command reply receipts: 2\./u);
    assert.match(result.stderr, /does not prove a decision was made.*new \/planpreview or \/kpiholds command\. Do not replay an old confirmation/u);
  }
  const clean = openDb(file);
  try {
    for (const prefix of prefixes) clean.prepare("DELETE FROM settings WHERE key GLOB ? AND (value <> '1' OR key <> ?)").run(prefix + ':*', prefix + ':777777:888801');
    clean.exec("DELETE FROM settings WHERE (key GLOB 'plan_week_command:*' OR key GLOB 'kpi_hold_command:*') AND key <> 'plan_week_command:777777:888807'");
  } finally { clean.close(); }
  const healthy = check('--fail-on-warning');
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.doesNotMatch(healthy.stderr, /read-only command repl|decision command repl/u);
});
