'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

function checkInactiveTracker(workflow) {
  assert.ok(workflow?.active === false && workflow.activeVersionId == null, 'the tracker workflow must remain inactive');
  assert.ok(Array.isArray(workflow.nodes), 'the tracker workflow has no node list');
  const trackerNodes = workflow.nodes.filter(node => node.type === 'CUSTOM.trainerTracking');
  assert.equal(trackerNodes.length, 2, 'the workflow must contain both tracker nodes');
  assert.deepEqual(trackerNodes.map(node => [node.typeVersion, node.parameters?.operation]).sort(),
    [[1, 'tick'], [1, 'update']], 'tracker operations or versions changed');
  assert.ok(workflow.nodes.every(node => Object.keys(node.credentials ?? {}).length === 0),
    'the workflow must not contain credential references');
  for (const [key, expected] of Object.entries({
    saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none',
    saveManualExecutions: false, saveExecutionProgress: false,
  })) {
    assert.equal(workflow.settings?.[key], expected, `workflow execution retention changed: ${key}`);
  }
}

function cli(...args) {
  const result = spawnSync('n8n', args, { encoding: 'utf8', timeout: 45_000 });
  assert.equal(result.status, 0, `n8n ${args[0]} did not complete successfully`);
  return result.stdout;
}

async function smoke(input) {
  checkInactiveTracker(JSON.parse(readFileSync(input, 'utf8')));
  // The workflow import command needs an owner/project. Create a throwaway
  // local owner only in the disposable, network-disabled CI container.
  const owner = await fetch('http://127.0.0.1:5678/rest/owner/setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'cordnator-smoke@example.com', firstName: 'Smoke', lastName: 'Test',
      password: `TestA1!${randomBytes(16).toString('hex')}` }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.ok(owner.ok, `disposable n8n owner setup failed (HTTP ${owner.status})`);
  const dir = mkdtempSync(join(tmpdir(), 'tracker-import-'));
  try {
    const exported = join(dir, 'exported.json');
    assert.match(cli('import:workflow', `--input=${input}`, '--activeState=false'), /Successfully imported 1 workflow\./u);
    cli('export:workflow', '--all', `--output=${exported}`);
    const workflows = JSON.parse(readFileSync(exported, 'utf8'));
    assert.ok(Array.isArray(workflows) && workflows.length === 1, 'expected one imported workflow in the disposable instance');
    checkInactiveTracker(workflows[0]);
    console.log('n8n imported and exported the inactive tracker workflow with both operations and no credentials.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  assert.equal(process.argv[2], '--disposable', 'import probe is only for a disposable n8n container');
  await smoke(process.argv[3]);
}

if (require.main === module || process.argv[1] === '-') {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { checkInactiveTracker };
