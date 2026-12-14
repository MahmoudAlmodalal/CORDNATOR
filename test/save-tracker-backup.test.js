'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, dirname, join, resolve } = require('node:path');

const gnuTar = spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout?.includes('GNU tar');

test('n8n backup never clobbers a prior archive or exposes a partial one',
  { skip: !gnuTar && 'Docker Compose server backup requires GNU tar' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'trainer-save-n8n-test-'));
    t.after(() => rmSync(dir, { recursive: true }));
    const payload = join(dir, 'payload');
    mkdirSync(payload);
    writeFileSync(join(payload, 'database.sqlite'), 'synthetic private test database');
    writeFileSync(join(payload, 'trainer-tracking.sqlite'), 'synthetic private tracker database');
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
      "  assert.deepEqual(args.slice(1), ['ps','--all','--quiet','n8n']); console.log(id);",
      "} else if (args[0] === 'inspect') {",
      "  assert.equal(args.at(-1), id);",
      "  if (args[2].includes('State.Status')) {",
      "    const status = mode === 'running' ? 'running' : 'exited';",
      "    const finish = mode === 'restarted' && previous.includes('State.Status') ? 'finish-later' : 'finish';",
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
    const check = (mode, output, flags = []) => {
      writeFileSync(log, '');
      const result = spawnSync(process.execPath, [script, ...flags, output], {
        cwd: dir, encoding: 'utf8', timeout: 15_000,
        env: { PATH: dir + delimiter + dirname(process.execPath) + delimiter + '/usr/bin',
          HOME: dir, MODE: mode, OUT: output, GOOD: good, MISSING: missingDb, CALLS: log, ONLY: n8nOnly,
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
      ['running', /Stop n8n/u], ['restarted', /changed state/u], ['partial', /Could not archive/u],
      ['corrupt', /compressed backup is unreadable/u], ['missing-db', /missing the n8n database/u],
      ['n8n-only', /missing the tracker database/u], ['duplicate', /duplicate database entries/u],
    ]) {
      const result = check(mode, archive);
      assert.equal(result.status, 1);
      assert.match(result.stderr, message);
      assert.ok(!readdirSync(dir).includes('new.tar.gz'));
      assert.deepEqual(readFileSync(saved), bytes);
      if (mode === 'running') assert.doesNotMatch(readFileSync(log, 'utf8'), /"run"/u);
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
  });
