'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, dirname, join, resolve } = require('node:path');

const { openDb } = require('../src/db');
const { DatabaseSync } = require('node:sqlite');

const gnuTar = spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout?.includes('GNU tar');

test('n8n backup never clobbers a prior archive or exposes a partial one',
  { skip: !gnuTar && 'Docker Compose server backup requires GNU tar' }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'trainer-save-n8n-test-'));
    t.after(() => rmSync(dir, { recursive: true }));
    const payload = join(dir, 'payload');
    mkdirSync(payload);
    const largeDb = openDb(join(payload, 'database.sqlite'));
    try { largeDb.exec('CREATE TABLE synthetic_pages(body BLOB); INSERT INTO synthetic_pages VALUES (zeroblob(5242880))'); }
    finally { largeDb.close(); }
    assert.ok(statSync(join(payload, 'database.sqlite')).size > 4 * 1024 * 1024);
    openDb(join(payload, 'trainer-tracking.sqlite')).close();
    writeFileSync(join(payload, 'other'), 'synthetic only');
    const good = join(dir, 'good.fixture');
    const missingDb = join(dir, 'missing.fixture');
    const n8nOnly = join(dir, 'n8n-only.fixture');
    const duplicate = join(dir, 'duplicate.fixture');
    for (const [file, members] of [[good, ['.']], [missingDb, ['other']], [n8nOnly, ['database.sqlite']],
      [duplicate, ['database.sqlite', 'trainer-tracking.sqlite', './trainer-tracking.sqlite']]]) {
      const tar = spawnSync('tar', ['-C', payload, '-czf', file, ...members]);
      assert.equal(tar.status, 0);
    }

    const log = join(dir, 'commands');
    writeFileSync(join(dir, 'docker'), '#!/usr/bin/env node\n' + [
      "const fs = require('node:fs');",
      "const assert = require('node:assert/strict');",
      "const args = process.argv.slice(2);",
      "const mode = process.env.MODE;",
      "const id = 'a'.repeat(64);",
      "const image = 'sha256:' + 'b'.repeat(64);",
      "const previous = fs.readFileSync(process.env.CALLS, 'utf8');",
      "fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + '\\n');",
      "if (args[0] === 'compose') {",
      "  assert.deepEqual(args.slice(1), ['ps','--all','--quiet','n8n']);",
      "  console.log(mode === 'replaced' && previous.includes('\"run\"') ? 'c'.repeat(64) : id);",
      "} else if (args[0] === 'inspect') {",
      "  assert.equal(args.at(-1), id);",
      "  if (args[2].includes('State.Status')) {",
      "    const status = mode === 'running' ? 'running' : 'exited';",
      "    const lateRestart = mode === 'restarted-late' && (previous.match(/State.Status/g) ?? []).length === 2;",
      "    const finish = lateRestart || (mode === 'restarted' && previous.includes('State.Status')) ? 'finish-later' : 'finish';",
      "    console.log(status, 'start', finish);",
      "  } else { console.log(image, 'restore_n8n_data'); }",
      "} else if (args[0] === 'run') {",
      "  assert.deepEqual(args.slice(1), ['--rm','--network','none','--mount',",
      "    'type=volume,source=restore_n8n_data,target=/home/node/.n8n,readonly,volume-nocopy',",
      "    '--entrypoint','tar',image,'-C','/home/node/.n8n','-czf','-','.']);",
      "  process.stderr.write('synthetic private Docker diagnostic');",
      "  if (mode === 'race') fs.writeFileSync(process.env.OUT, 'second writer', { flag: 'wx' });",
      "  if (mode === 'partial' || mode === 'corrupt') {",
      "    fs.writeSync(1, fs.readFileSync(process.env.GOOD).subarray(0, 12));",
      "    if (mode === 'partial') process.exitCode = 9;",
      "  } else fs.writeSync(1, fs.readFileSync({ 'missing-db': process.env.MISSING, 'n8n-only': process.env.ONLY,",
      "    duplicate: process.env.DUPLICATE }[mode] ?? process.env.GOOD));",
      "} else process.exit(97);",
    ].join('\n'), { mode: 0o700 });

    const script = resolve(__dirname, '../scripts/save-tracker-backup.js');
    const check = (mode, output, flags = [], source = good) => {
      writeFileSync(log, '');
      const result = spawnSync(process.execPath, [script, ...flags, output], {
        cwd: dir, encoding: 'utf8', timeout: 15_000,
        env: { PATH: dir + delimiter + dirname(process.execPath) + delimiter + '/usr/bin',
          HOME: dir, MODE: mode, OUT: output, GOOD: source, MISSING: missingDb, CALLS: log, ONLY: n8nOnly,
          DUPLICATE: duplicate, TAR_OPTIONS: '--invalid-option-deliberate-fixture' },
      });
      assert.ok(!result.error);
      assert.doesNotMatch(result.stdout + result.stderr, /synthetic|private Docker/u);
      assert.ok(!readdirSync(dir).some(name => name.startsWith('.cordnator-backup-')));
      return result;
    };

    const saved = join(dir, 'saved.tar.gz');
    assert.equal(check('okay', saved).status, 0);
    const bytes = readFileSync(good);
    assert.deepEqual(readFileSync(saved), bytes);
    assert.equal(statSync(saved).mode & 0o777, 0o600);
    assert.equal(check('partial', saved).status, 1, 'an existing archive is rejected before Docker can run');
    assert.equal(readFileSync(log, 'utf8'), '');
    assert.deepEqual(readFileSync(saved), bytes);

    const archive = join(dir, 'new.tar.gz');
    for (const [mode, message] of [
      ['running', /Stop n8n/u], ['restarted', /changed state/u], ['restarted-late', /changed state/u],
      ['replaced', /Compose replaced the n8n container/u], ['partial', /Could not archive/u],
      ['corrupt', /compressed backup is unreadable/u], ['missing-db', /missing the n8n database/u],
      ['n8n-only', /missing the tracker database/u], ['duplicate', /duplicate database entries/u],
    ]) {
      const result = check(mode, archive);
      assert.equal(result.status, 1);
      assert.match(result.stderr, message);
      assert.ok(!readdirSync(dir).includes('new.tar.gz'));
      assert.deepEqual(readFileSync(saved), bytes);
      if (mode === 'running') assert.doesNotMatch(readFileSync(log, 'utf8'), /"run"/u);
      if (mode === 'replaced' || mode === 'restarted-late') {
        const commands = readFileSync(log, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
        assert.equal(commands.filter(args => args[0] === 'compose').length, 2);
        assert.equal(commands.filter(args => args[0] === 'run').length, 1);
      }
    }
    assert.equal(check('race', archive).status, 1);
    assert.equal(readFileSync(archive, 'utf8'), 'second writer');
    assert.deepEqual(readFileSync(saved), bytes);

    const intentional = join(dir, 'initial-n8n-only.tar.gz');
    const allowed = check('n8n-only', intentional, ['--allow-no-tracker']);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.match(allowed.stderr, /does not contain the CORDNATOR tracker or assignment history/u);
    assert.deepEqual(readFileSync(intentional), readFileSync(n8nOnly));
    const disallowed = check('duplicate', join(dir, 'duplicate.tar.gz'), ['--allow-no-tracker']);
    assert.equal(disallowed.status, 1);
    assert.match(disallowed.stderr, /duplicate database entries/u);
    assert.deepEqual(readFileSync(saved), bytes);

    await t.test('empty or non-SQLite database files are rejected but an empty tracker journal is allowed', () => {
      const snapshot = join(dir, 'empty-member-payload');
      mkdirSync(snapshot);
      const validDb = readFileSync(join(payload, 'database.sqlite'));
      const makeArchive = (label, n8nBytes, trackerBytes) => {
        writeFileSync(join(snapshot, 'database.sqlite'), n8nBytes);
        writeFileSync(join(snapshot, 'trainer-tracking.sqlite'), trackerBytes);
        writeFileSync(join(snapshot, 'trainer-tracking.sqlite-wal'), '');
        const source = join(dir, label + '.fixture');
        const tar = spawnSync('tar', ['-C', snapshot, '-czf', source, './trainer-tracking.sqlite-wal',
          'trainer-tracking.sqlite', './database.sqlite'], { encoding: 'utf8' });
        assert.equal(tar.status, 0, tar.stderr);
        return source;
      };
      const badPageSize = Buffer.from(validDb);
      badPageSize.writeUInt16BE(513, 16);
      const largePageFile = join(dir, 'large-page.sqlite');
      const largePageDb = new DatabaseSync(largePageFile);
      try { largePageDb.exec('PRAGMA page_size=65536; CREATE TABLE demo(value TEXT);'); }
      finally { largePageDb.close(); }
      const largePage = readFileSync(largePageFile);
      assert.equal(largePage.readUInt16BE(16), 1);
      const emptyN8n = makeArchive('empty-n8n', Buffer.alloc(0), validDb);
      const emptyTracker = makeArchive('empty-tracker', validDb, Buffer.alloc(0));
      const output = join(dir, 'empty-member.tar.gz');
      for (const [source, flags, error] of [
        [emptyN8n, [], /n8n database is empty/u],
        [emptyTracker, [], /tracker database is empty/u],
        [emptyTracker, ['--allow-no-tracker'], /tracker database is empty/u],
        [makeArchive('wrong-n8n', Buffer.alloc(4096, 65), validDb), [], /n8n database does not have a valid SQLite header/u],
        [makeArchive('wrong-tracker', validDb, Buffer.alloc(4096, 65)), ['--allow-no-tracker'], /tracker database does not have a valid SQLite header/u],
        [makeArchive('truncated-tracker', validDb, validDb.subarray(0, 16)), [], /tracker database does not have a valid SQLite header/u],
        [makeArchive('invalid-page-size', validDb, badPageSize), [], /tracker database does not have a valid SQLite header/u],
        [makeArchive('partial-n8n-page', validDb.subarray(0, -1), validDb), [], /n8n database has an incomplete SQLite page/u],
        [makeArchive('partial-tracker-page', validDb, largePage.subarray(0, -1)), ['--allow-no-tracker'], /tracker database has an incomplete SQLite page/u],
      ]) {
        const result = check('okay', output, flags, source);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, error);
        assert.ok(!readdirSync(dir).includes('empty-member.tar.gz'));
        assert.deepEqual(readFileSync(saved), bytes);
      }
      const emptyJournal = makeArchive('empty-journal', validDb, largePage);
      const created = check('okay', output, [], emptyJournal);
      assert.equal(created.status, 0, created.stderr);
      assert.deepEqual(readFileSync(output), readFileSync(emptyJournal));
    });

    await t.test('a saved archive preserves committed tracker journal changes for strict inspection', () => {
      const snapshot = join(dir, 'journal-payload');
      mkdirSync(snapshot);
      openDb(join(snapshot, 'database.sqlite')).close();
      const tracker = join(snapshot, 'trainer-tracking.sqlite');
      openDb(tracker).close();
      const base = readFileSync(tracker);
      const source = join(dir, 'journal.fixture');
      const db = openDb(tracker);
      try {
        db.exec('PRAGMA wal_autocheckpoint=0');
        db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('daily_summary',
          JSON.stringify({ date: '2026-01-15', unconfirmed: true, confirmed: 0, total: 2 }));
        assert.deepEqual(readFileSync(tracker), base, 'the summary receipt is only in the journal');
        assert.ok(readFileSync(tracker + '-wal').length > 32);
        const tar = spawnSync('tar', ['-C', snapshot, '-czf', source, '.'], { encoding: 'utf8' });
        assert.equal(tar.status, 0, tar.stderr);
      } finally { db.close(); }

      const output = join(dir, 'journal-backup.tar.gz');
      const created = check('okay', output, [], source);
      assert.equal(created.status, 0, created.stderr);
      assert.equal(statSync(output).mode & 0o777, 0o600);
      const bytes = readFileSync(output);
      assert.deepEqual(bytes, readFileSync(source));

      const inspect = spawnSync(process.execPath,
        [resolve(__dirname, '../scripts/check-backup.js'), '--fail-on-warning', output],
        { cwd: dir, encoding: 'utf8', timeout: 15_000,
          env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1' } });
      assert.ok(!inspect.error);
      assert.equal(inspect.status, 2, inspect.stderr);
      assert.match(inspect.stdout, /Tracking database passed its local integrity check/u);
      assert.match(inspect.stderr, /Unconfirmed daily summary delivery: 0 of 2 pages confirmed/u);
      assert.match(inspect.stderr, /Review the backup warnings before proceeding/u);
      assert.doesNotMatch(inspect.stdout + inspect.stderr, /2026-01-15|synthetic|journal-backup|database\.sqlite/u);
      assert.deepEqual(readFileSync(output), bytes, 'inspection leaves the saved archive unchanged');
    });
  });
