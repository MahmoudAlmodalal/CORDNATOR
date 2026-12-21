'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { openDb } = require('../src/db');

const gnuTar = spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout?.includes('GNU tar');

test('check:backup reads only the tracker database and its journal from a compressed archive',
  { skip: !gnuTar && 'n8n archive inspection requires GNU tar' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'tracker-check-archive-'));
    t.after(() => rmSync(dir, { recursive: true }));
    const data = join(dir, 'fixture');
    const tmp = join(dir, 'scratch');
    mkdirSync(data);
    mkdirSync(tmp);
    const script = resolve(__dirname, '../scripts/check-backup.js');
    const tracker = 'trainer-tracking.sqlite';
    const wal = tracker + '-wal';
    writeFileSync(join(data, 'database.sqlite'), 'synthetic private n8n contents');
    writeFileSync(join(data, 'private-config'), 'synthetic private configuration');
    const build = (name, members, source = data) => {
      const file = join(dir, name + '.tar.gz');
      const result = spawnSync('tar', ['-czf', file, '-C', source, '--', ...members], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return file;
    };
    const verify = (file, ...flags) => {
      const bytes = readFileSync(file);
      const work = readdirSync(dir);
      const result = spawnSync(process.execPath, [script, ...flags, file], { cwd: dir, encoding: 'utf8',
        env: { HOME: dir, PATH: process.env.PATH, TMPDIR: tmp, TAR_OPTIONS: '--invalid-option-deliberate-fixture' } });
      const output = (result.stdout + result.stderr).replace('private coordinator chat', 'coordinator chat');
      assert.doesNotMatch(output, /private|synthetic|2026-01-15/u);
      assert.deepEqual(readFileSync(file), bytes);
      assert.deepEqual(readdirSync(dir), work);
      assert.deepEqual(readdirSync(tmp), []);
      return result;
    };
    const db = openDb(join(data, tracker));
    let withWal, lostWal, duplicate, duplicateWal, damagedDraft;
    try {
      // Schema and diagnostic are still in the journal until the connection closes.
      db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('google_sheets:synthetic-id', 'pending');
      db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('daily_summary',
        JSON.stringify({ date: '2026-01-15', unconfirmed: true, confirmed: 0, total: 2 }));
      db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,original_at,type,review,pending_view,card_creation_unconfirmed)
        VALUES(77,'synthetic-card:77','synthetic private card body','2026-01-15T08:00:00','2026-01-15','note','recorded','{}',1)`);
      withWal = build('private-full', ['./' + tracker, './' + wal, './database.sqlite', './private-config']);
      lostWal = build('private-no-journal', [tracker, 'database.sqlite']);
      duplicate = build('private-two-databases', [tracker, './' + tracker, wal]);
      duplicateWal = build('private-two-journals', [tracker, wal, './' + wal]);
      // The damaged draft exists only in the committed journal of this snapshot.
      db.exec(`INSERT INTO trainers(id,name) VALUES ('fixture-draft','synthetic private trainer');
        INSERT INTO tasks(id,trainer_id,title,due_at,due_draft) VALUES
          (9921,'fixture-draft','synthetic private title','2026-02-15T10:00:00Z','{synthetic private draft');`);
      damagedDraft = build('private-damaged-draft', [tracker, wal, 'database.sqlite', 'private-config']);
      db.exec("DELETE FROM tasks WHERE id=9921; DELETE FROM trainers WHERE id='fixture-draft';");
    } finally { db.close(); }

    const good = verify(withWal);
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /passed its local integrity check/u);
    assert.match(good.stderr, /Google Sheets workbooks with unconfirmed writes: 1/u);
    assert.match(good.stderr, /Unconfirmed daily summary delivery: 0 of 2 pages confirmed/u);
    assert.match(good.stderr, /New Telegram cards with unconfirmed delivery: 1/u);
    assert.match(good.stderr, /Archived messages with an unusable original timestamp: 1/u);
    assert.match(good.stderr, /Archived messages with an unusable forwarding timestamp: 1/u);
    assert.match(good.stderr, /Archive Excel leaves those timestamp cells blank/u);
    const strictJournal = verify(withWal, '--fail-on-warning');
    assert.equal(strictJournal.status, 2, strictJournal.stderr);
    assert.equal(strictJournal.stdout, good.stdout);
    assert.match(strictJournal.stderr, /Google Sheets workbooks with unconfirmed writes: 1/u);
    assert.match(strictJournal.stderr, /Unconfirmed daily summary delivery: 0 of 2 pages confirmed/u);
    assert.match(strictJournal.stderr, /Review the backup warnings before proceeding/u);
    assert.equal(verify(lostWal).status, 1, 'schema should not pass when its journal is missing');
    const strictLostJournal = verify(lostWal, '--fail-on-warning');
    assert.equal(strictLostJournal.status, 1);
    assert.doesNotMatch(strictLostJournal.stdout + strictLostJournal.stderr, /passed its local integrity check|Review the backup warnings before proceeding/u);

    const draftFailure = verify(damagedDraft);
    assert.equal(draftFailure.status, 1);
    assert.equal(draftFailure.stdout, '');
    assert.match(draftFailure.stderr, /unreadable deadline draft/u);
    assert.match(draftFailure.stderr, /\/pending مسودات موعد تالفة/u);
    assert.match(draftFailure.stderr, /previously verified backup/u);
    assert.doesNotMatch(draftFailure.stderr, /9921|2026-02-15|fixture-draft/u);

    const noTracker = build('private-n8n-only', ['database.sqlite', 'private-config']);
    const alias = join(dir, 'fixture-link');
    mkdirSync(alias);
    copyFileSync(join(data, tracker), join(alias, 'real.sqlite'));
    symlinkSync('real.sqlite', join(alias, tracker));
    const linked = build('private-linked', [tracker, 'real.sqlite'], alias);
    const corrupt = join(dir, 'private-corrupt.tar.gz');
    writeFileSync(corrupt, readFileSync(withWal).subarray(0, 60));
    for (const [file, expected] of [
      [noTracker, /no tracking database at its root/u],
      [duplicate, /multiple tracking databases or SQLite journals/u],
      [duplicateWal, /multiple tracking databases or SQLite journals/u],
      [linked, /must be regular archive files/u],
      [corrupt, /Cannot read the compressed backup archive/u],
    ]) {
      const result = verify(file);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, expected);
    }

    const checkpointArchive = build('private-checkpoint', [tracker, 'private-config']);
    const checkpointed = verify(checkpointArchive);
    assert.equal(checkpointed.status, 0, checkpointed.stderr);
    assert.match(checkpointed.stderr, /Google Sheets workbooks with unconfirmed writes: 1/u);
    const strictCheckpoint = verify(checkpointArchive, '--fail-on-warning');
    assert.equal(strictCheckpoint.status, 2);
    assert.equal(strictCheckpoint.stdout, checkpointed.stdout);
    assert.match(strictCheckpoint.stderr, /Google Sheets workbooks with unconfirmed writes: 1/u);
    assert.match(strictCheckpoint.stderr, /Review the backup warnings before proceeding/u);
    for (const unusable of [duplicate, duplicateWal, linked, corrupt]) {
      const strictFailure = verify(unusable, '--fail-on-warning');
      assert.equal(strictFailure.status, 1);
      assert.doesNotMatch(strictFailure.stdout + strictFailure.stderr, /passed its local integrity check|Review the backup warnings before proceeding/u);
    }
    const empty = join(dir, 'clean-fixture');
    mkdirSync(empty);
    openDb(join(empty, tracker)).close();
    const strictClean = verify(build('private-clean', [tracker], empty), '--fail-on-warning');
    assert.equal(strictClean.status, 0, strictClean.stderr);
    assert.match(strictClean.stdout, /passed its local integrity check/u);
    assert.doesNotMatch(strictClean.stderr, /Review the backup warnings before proceeding/u);
  });

test('check:backup identifies an empty tracker without modifying the backup', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-check-empty-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const staged = join(dir, 'scratch');
  mkdirSync(staged);
  const tracker = 'trainer-tracking.sqlite';
  const base = join(dir, tracker);
  const wal = base + '-wal';
  writeFileSync(base, '');
  writeFileSync(wal, 'synthetic journal data');

  const files = [base];
  if (gnuTar) {
    const archive = join(dir, 'private-empty-tracker.tar.gz');
    const tar = spawnSync('tar', ['-C', dir, '-czf', archive, '--', './' + tracker, './' + tracker + '-wal'],
      { encoding: 'utf8' });
    assert.equal(tar.status, 0, tar.stderr);
    files.push(archive);
  }
  const before = files.map(file => readFileSync(file));
  const contents = readdirSync(dir);
  for (const file of files) {
    for (const flags of [[], ['--fail-on-warning']]) {
      const result = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), ...flags, file],
        { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: staged, NODE_NO_WARNINGS: '1' } });
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr.trim(), 'The backup contains an empty tracking database. Choose a different backup.');
      assert.deepEqual(readdirSync(staged), []);
      assert.deepEqual(readdirSync(dir), contents);
      assert.deepEqual(files.map(path => readFileSync(path)), before);
      assert.equal(readFileSync(wal, 'utf8'), 'synthetic journal data');
    }
  }
});

test('check:backup warns when a readable tracker has a truncated journal header', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-check-short-journal-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const tracker = 'trainer-tracking.sqlite';
  const sqlite = join(dir, tracker);
  const journal = sqlite + '-wal';
  openDb(sqlite).close();
  const original = readFileSync(sqlite);
  const db = openDb(sqlite);
  let truncated;
  try {
    db.exec('PRAGMA wal_autocheckpoint=0');
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('daily_summary',
      JSON.stringify({ date: '2026-01-15', unconfirmed: true, confirmed: 0, total: 2 }));
    const full = readFileSync(journal);
    assert.ok(full.length > 32);
    truncated = Buffer.from(full.subarray(0, 31));
  } finally { db.close(); }
  // Simulate an interrupted copy: the main file is the prior checkpoint,
  // and only part of the journal header made it to the backup.
  writeFileSync(sqlite, original);
  const verify = (file, ...flags) => spawnSync(process.execPath, [script, ...flags, file], {
    cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1' },
  });
  const headline = /The tracker SQLite journal has an incomplete header/u;
  const assertDiagnostic = file => {
    const before = readFileSync(file);
    const normal = verify(file);
    const strict = verify(file, '--fail-on-warning');
    assert.equal(normal.status, 0, normal.stderr);
    assert.equal(strict.status, 2, strict.stderr);
    assert.match(strict.stdout, /passed its local integrity check/u);
    assert.equal(normal.stdout, strict.stdout);
    assert.match(normal.stderr, headline);
    assert.match(strict.stderr, headline);
    assert.match(strict.stderr, /Review the backup warnings before proceeding/u);
    assert.doesNotMatch(strict.stdout + strict.stderr, /2026-01-15|journal-backup|trainer-tracking\.sqlite/u);
    assert.deepEqual(readFileSync(file), before);
  };
  for (const journalBytes of [null, Buffer.alloc(0), truncated]) {
    if (journalBytes) writeFileSync(journal, journalBytes);
    if (journalBytes === truncated) {
      assertDiagnostic(sqlite);
    } else {
      const clean = verify(sqlite, '--fail-on-warning');
      assert.equal(clean.status, 0, clean.stderr);
      assert.equal(clean.stderr, '');
    }
  }
  if (gnuTar) {
    const archive = join(dir, 'journal-backup.tar.gz');
    const tar = spawnSync('tar', ['-C', dir, '-czf', archive, '--', tracker, tracker + '-wal'], { encoding: 'utf8' });
    assert.equal(tar.status, 0, tar.stderr);
    assertDiagnostic(archive);
  }
  assert.deepEqual(readFileSync(sqlite), original);
  assert.deepEqual(readFileSync(journal), truncated);
});

test('check:backup warns about an incomplete final journal frame while keeping earlier committed records', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-check-short-frame-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const script = resolve(__dirname, '../scripts/check-backup.js');
  const tracker = 'trainer-tracking.sqlite';
  const sqlite = join(dir, tracker), journal = sqlite + '-wal';
  openDb(sqlite).close();
  const original = readFileSync(sqlite);
  const db = openDb(sqlite);
  let full, truncated;
  try {
    db.exec('PRAGMA wal_autocheckpoint=0');
    const put = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
    put.run('daily_summary', JSON.stringify({ date: '2026-01-15', unconfirmed: true, confirmed: 0, total: 2 }));
    const priorSize = readFileSync(journal).length;
    put.run('google_sheets:synthetic-last-workbook', 'pending');
    full = readFileSync(journal);
    assert.ok(full.length > priorSize);
    truncated = Buffer.from(full.subarray(0, -1));
  } finally { db.close(); }
  writeFileSync(sqlite, original);
  const verify = (file, ...flags) => spawnSync(process.execPath, [script, ...flags, file], {
    cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1' },
  });
  writeFileSync(journal, full);
  const complete = verify(sqlite);
  assert.equal(complete.status, 0, complete.stderr);
  assert.match(complete.stderr, /Google Sheets workbooks with unconfirmed writes: 1/u);
  assert.doesNotMatch(complete.stderr, /incomplete frame/u);
  writeFileSync(journal, truncated);
  const sources = [sqlite];
  if (gnuTar) {
    const archive = join(dir, 'partial-frame.tar.gz');
    const tar = spawnSync('tar', ['-C', dir, '-czf', archive, '--', tracker, tracker + '-wal'], { encoding: 'utf8' });
    assert.equal(tar.status, 0, tar.stderr);
    sources.push(archive);
  }
  for (const source of sources) {
    const before = readFileSync(source);
    for (const flags of [[], ['--fail-on-warning']]) {
      const result = verify(source, ...flags);
      assert.equal(result.status, flags.length ? 2 : 0, result.stderr);
      assert.match(result.stdout, /passed its local integrity check/u);
      assert.match(result.stderr, /journal ends with an incomplete frame/u);
      assert.match(result.stderr, /Unconfirmed daily summary delivery: 0 of 2 pages confirmed/u);
      assert.doesNotMatch(result.stderr, /incomplete header|Google Sheets workbooks with unconfirmed writes|synthetic-last-workbook|2026-01-15/u);
    }
    assert.deepEqual(readFileSync(source), before);
  }
  assert.deepEqual(readFileSync(journal), truncated);
});

test('check:backup warns about an unrecognized tracker journal without exposing or changing it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-check-unknown-journal-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const tracker = 'trainer-tracking.sqlite', sqlite = join(dir, tracker), wal = sqlite + '-wal';
  const script = resolve(__dirname, '../scripts/check-backup.js');
  openDb(sqlite).close();
  const unrecognized = Buffer.from('synthetic unreadable journal record with nonempty bytes');
  writeFileSync(wal, unrecognized);
  const sources = [sqlite];
  if (gnuTar) {
    const archive = join(dir, 'unknown-journal.tar.gz');
    const tar = spawnSync('tar', ['-C', dir, '-czf', archive, '--', tracker, tracker + '-wal'], { encoding: 'utf8' });
    assert.equal(tar.status, 0, tar.stderr);
    sources.push(archive);
  }
  for (const file of sources) {
    const original = readFileSync(file);
    for (const flags of [[], ['--fail-on-warning']]) {
      const checked = spawnSync(process.execPath, [script, ...flags, file], {
        cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1' },
      });
      assert.equal(checked.status, flags.length ? 2 : 0, checked.stderr);
      assert.match(checked.stdout, /passed its local integrity check/u);
      assert.match(checked.stderr, /tracker SQLite journal header is not recognized/u);
      assert.doesNotMatch(checked.stdout + checked.stderr, /synthetic|unreadable journal record|incomplete frame|incomplete header|unknown-journal.tar.gz/u);
    }
    assert.deepEqual(readFileSync(file), original);
  }
  assert.deepEqual(readFileSync(wal), unrecognized);
});

test('check:backup refuses a raw SQLite pair that changes while being copied', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-check-changing-source-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const sqlite = join(dir, 'synthetic-raw-tracker.sqlite'), wal = sqlite + '-wal';
  const preload = join(dir, 'inject-snapshot-change.cjs'), scratch = join(dir, 'scratch');
  mkdirSync(scratch);
  const script = resolve(__dirname, '../scripts/check-backup.js');
  openDb(sqlite).close();
  const original = readFileSync(sqlite);
  writeFileSync(preload, [
    "const fs = require('node:fs');",
    "const copy = fs.copyFileSync;",
    "fs.copyFileSync = (source, target, ...args) => {",
    "  copy(source, target, ...args);",
    "  if (source !== process.env.FIXTURE_SOURCE) return;",
    "  const wal = source + '-wal';",
    "  if (process.env.MODE === 'changed-main') fs.appendFileSync(source, 'changed synthetic data');",
    "  if (process.env.MODE === 'appeared') fs.writeFileSync(wal, 'created synthetic journal');",
    "  if (process.env.MODE === 'removed') fs.unlinkSync(wal);",
    "  if (process.env.MODE === 'replaced') { fs.writeFileSync(wal + '.new', ''); fs.renameSync(wal + '.new', wal); }",
    "};",
  ].join('\n'));
  const verify = mode => spawnSync(process.execPath, ['--require', preload, script, '--fail-on-warning', sqlite], {
    cwd: dir, encoding: 'utf8',
    env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', TMPDIR: scratch, MODE: mode, FIXTURE_SOURCE: sqlite },
  });
  for (const mode of ['stable', 'changed-main', 'appeared', 'removed', 'replaced']) {
    writeFileSync(sqlite, original);
    rmSync(wal, { force: true });
    if (['removed', 'replaced'].includes(mode)) writeFileSync(wal, '');
    const checked = verify(mode);
    assert.equal(checked.status, mode === 'stable' ? 0 : 1, checked.stderr);
    if (mode === 'stable') {
      assert.match(checked.stdout, /passed its local integrity check/u);
      assert.equal(checked.stderr, '');
      assert.deepEqual(readFileSync(sqlite), original);
    } else {
      assert.equal(checked.stdout, '');
      assert.match(checked.stderr, /source database or its SQLite journal changed while copying/u);
      assert.doesNotMatch(checked.stderr, /synthetic|ENOENT|passed/u);
    }
    assert.deepEqual(readdirSync(scratch), []);
  }
});

test('check:backup refuses a compressed archive replaced between reads',
  { skip: !gnuTar && 'n8n archive inspection requires GNU tar' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'tracker-check-changing-archive-'));
    t.after(() => rmSync(dir, { recursive: true }));
    const tracker = 'trainer-tracking.sqlite', scratch = join(dir, 'scratch');
    mkdirSync(scratch);
    openDb(join(dir, tracker)).close();
    const originalArchive = join(dir, 'synthetic-source.tar.gz');
    const tar = spawnSync('tar', ['-C', dir, '-czf', originalArchive, '--', tracker], { encoding: 'utf8' });
    assert.equal(tar.status, 0, tar.stderr);
    const preload = join(dir, 'inject-archive-change.cjs');
    writeFileSync(preload, [
      "const fs = require('node:fs');",
      "const cp = require('node:child_process');",
      "const spawn = cp.spawnSync;",
      "let changed = false;",
      "cp.spawnSync = (cmd, args, opts) => {",
      "  const result = spawn(cmd, args, opts);",
      "  if (changed || cmd !== 'tar' || !args.includes('--list')) return result;",
      "  const archive = process.env.FIXTURE_SOURCE;",
      "  if (!args.includes(archive)) return result;",
      "  changed = true;",
      "  if (process.env.MODE === 'replace') fs.renameSync(archive + '.next', archive);",
      "  if (process.env.MODE === 'truncate') fs.truncateSync(archive, 12);",
      "  return result;",
      "};",
    ].join('\n'));
    const original = readFileSync(originalArchive);
    for (const mode of ['stable', 'replace', 'truncate']) {
      copyFileSync(originalArchive, originalArchive + '.next');
      writeFileSync(originalArchive, original);
      const checked = spawnSync(process.execPath, ['--require', preload, resolve(__dirname, '../scripts/check-backup.js'),
        '--fail-on-warning', originalArchive], {
        cwd: dir, encoding: 'utf8',
        env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', TMPDIR: scratch, MODE: mode, FIXTURE_SOURCE: originalArchive },
      });
      assert.equal(checked.status, mode === 'stable' ? 0 : 1, checked.stderr);
      if (mode === 'stable') {
        assert.match(checked.stdout, /passed its local integrity check/u);
        assert.equal(checked.stderr, '');
      } else {
        assert.equal(checked.stdout, '');
        assert.match(checked.stderr, /compressed backup archive changed while reading it/u);
        assert.doesNotMatch(checked.stderr, /synthetic|Cannot read|unexpected end of file/u);
      }
      assert.deepEqual(readFileSync(originalArchive), mode === 'truncate' ? original.subarray(0, 12) : original);
      assert.deepEqual(readdirSync(scratch), []);
    }
  });
