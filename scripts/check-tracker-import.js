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
  assert.equal(Object.keys(workflow.pinData ?? {}).length, 0, 'the workflow must not contain pinned execution data');
  assert.equal(workflow.nodes.length, 4, 'the tracker workflow must contain only its two triggers and two operations');
  assert.ok(workflow.nodes.every(node => node.disabled !== true), 'a tracker node or trigger is disabled');
  const expectedSources = [];
  for (const [type, operation] of [
    ['n8n-nodes-base.telegramTrigger', 'update'], ['n8n-nodes-base.scheduleTrigger', 'tick'],
  ]) {
    const candidates = workflow.nodes.filter(node => node.type === type);
    assert.equal(candidates.length, 1, `expected one ${type}`);
    const [trigger] = candidates;
    if (operation === 'update') {
      const updates = trigger.parameters?.updates;
      assert.ok(Array.isArray(updates) && updates.length === 2 &&
        updates.includes('message') && updates.includes('callback_query'),
      'the Telegram trigger must receive messages and button callbacks');
    } else {
      const intervals = trigger.parameters?.rule?.interval;
      assert.ok(Array.isArray(intervals) && intervals.length === 1 &&
        intervals[0]?.field === 'minutes' && intervals[0].minutesInterval === 1,
      'the scheduled trigger must use one one-minute timer');
    }
    const target = trackerNodes.find(node => node.parameters.operation === operation);
    const links = workflow.connections?.[trigger.name]?.main;
    const edge = links?.[0]?.[0];
    assert.ok(Array.isArray(links) && links.length === 1 && Array.isArray(links[0]) && links[0].length === 1 &&
      edge?.node === target.name && edge.type === 'main' && edge.index === 0, `incorrect trigger route for ${operation}`);
    expectedSources.push(trigger.name);
  }
  assert.deepEqual(Object.keys(workflow.connections ?? {}).sort(), expectedSources.sort(), 'unexpected workflow connection');
  assert.equal(workflow.settings?.timezone, 'Asia/Jerusalem', 'the tracker workflow must use Jerusalem time');
  for (const [key, expected] of Object.entries({
    saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none',
    saveManualExecutions: false, saveExecutionProgress: false,
  })) {
    assert.equal(workflow.settings?.[key], expected, `workflow execution retention changed: ${key}`);
  }
}

function checkPublicUrls(settings, publicOrigin) {
  assert.equal(settings?.urlBaseEditor, publicOrigin, 'n8n editor URL does not match the public origin');
  assert.equal(settings?.urlBaseWebhook, publicOrigin + '/', 'n8n webhook base URL does not match the public origin');
  assert.equal(settings?.endpointWebhook, 'webhook', 'n8n production webhook endpoint changed');
}

function cli(...args) {
  const result = spawnSync('n8n', args, { encoding: 'utf8', timeout: 45_000 });
  assert.equal(result.status, 0, `n8n ${args[0]} did not complete successfully`);
  return result.stdout;
}

async function smoke(input, publicOrigin) {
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
  const cookie = owner.headers.getSetCookie().map(value => value.split(';', 1)[0]).find(value => value.startsWith('n8n-auth='));
  assert.ok(cookie, 'disposable n8n did not issue an owner session');
  const settings = await fetch('http://127.0.0.1:5678/rest/settings', {
    headers: { Cookie: cookie }, signal: AbortSignal.timeout(10_000),
  });
  assert.ok(settings.ok, `disposable n8n settings request failed (HTTP ${settings.status})`);
  checkPublicUrls((await settings.json()).data, publicOrigin);
  console.log('n8n reports the expected public HTTPS editor and webhook URLs.');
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
  const [mode, file, publicOrigin] = process.argv.slice(2);
  if (mode === '--check-only') {
    checkInactiveTracker(JSON.parse(readFileSync(file, 'utf8')));
    console.log('Inactive tracker workflow passed the local preflight.');
    return;
  }
  assert.equal(mode, '--disposable', 'import probe is only for a disposable n8n container');
  assert.equal(publicOrigin, 'https://n8n-smoke.example.test', 'expected the isolated test origin');
  await smoke(file, publicOrigin);
}

if (require.main === module || process.argv[1] === '-') {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { checkInactiveTracker, checkPublicUrls };
