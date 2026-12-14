'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, dirname, join, resolve } = require('node:path');

test('offline restore check verifies exported state, rejects uncertainty and keeps workflow details private',
  { skip: process.platform === 'win32' ? 'n8n Docker restore uses a Linux executable' : false }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'trainer-restore-workflows-test-'));
    t.after(() => rmSync(dir, { recursive: true }));
    const privateTmp = join(dir, 'private-state');
    mkdirSync(privateTmp);
    writeFileSync(join(dir, 'n8n'), '#!/usr/bin/env node\n' +
      "const fs = require('node:fs');\n" +
      "const [command, selection, out] = process.argv.slice(2);\n" +
      "if (command !== 'export:workflow' || selection !== '--all' || !out?.startsWith('--output=')) process.exit(41);\n" +
      "console.log('synthetic private CLI output');\n" +
      "console.error('synthetic private CLI diagnostic');\n" +
      "if (process.env.CASE === 'fail') process.exit(27);\n" +
      "if (process.env.CASE !== 'missing') fs.writeFileSync(out.slice('--output='.length), process.env.WORKFLOWS);\n",
    { mode: 0o700 });
    const script = readFileSync(resolve(__dirname, '../scripts/check-restored-workflows.js'), 'utf8');
    const check = (workflows, scenario = 'normal') => {
      const result = spawnSync(process.execPath, ['--input-type=commonjs', '-'], {
        input: script, encoding: 'utf8', cwd: dir, timeout: 10_000,
        env: { PATH: dir + delimiter + dirname(process.execPath) + delimiter + '/usr/bin', HOME: dir,
          TMPDIR: privateTmp, CASE: scenario, WORKFLOWS: workflows },
      });
      assert.ok(!result.error, 'the check must finish');
      assert.deepEqual(readdirSync(privateTmp), [], 'temporary export must be removed');
      assert.doesNotMatch(result.stdout + result.stderr, /private|synthetic/u);
      return result;
    };
    const inactive = { id: 'synthetic-workflow', active: false, activeVersionId: null, name: 'private title' };
    const ok = check(JSON.stringify([inactive, { ...inactive, id: 'synthetic-second' }]));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.trim(), 'Restored workflows are inactive: 2');
    assert.equal(ok.stderr, '');

    for (const workflows of [[], [null], [inactive, { ...inactive, active: true }],
      [{ ...inactive, activeVersionId: 'private-version' }], [{ ...inactive, activeVersionId: undefined }],
      [{ ...inactive, active: undefined }], { workflows: [inactive] }]) {
      const result = check(JSON.stringify(workflows));
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Could not confirm all restored workflows are inactive/u);
    }
    for (const [data, scenario, expected] of [
      ['private invalid JSON', 'normal', /Cannot read restored n8n workflow state/u],
      [JSON.stringify([inactive]), 'missing', /Cannot read restored n8n workflow state/u],
      [JSON.stringify([inactive]), 'fail', /Cannot export restored n8n workflow state/u],
    ]) {
      const result = check(data, scenario);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, expected);
    }
  });
