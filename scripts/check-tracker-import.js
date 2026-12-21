'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

function readWorkflowJson(file) {
  let contents;
  try { contents = readFileSync(file, 'utf8'); }
  catch { throw new Error('Cannot read the workflow JSON file.'); }
  try { return JSON.parse(contents); }
  catch {
    // Native parse errors can quote the input; read errors can expose its path.
    throw new Error('The workflow file is not valid JSON.');
  }
}

function checkInactiveTracker(workflow) {
  assert.ok(workflow?.active === false && workflow.activeVersionId == null, 'the tracker workflow must remain inactive');
  assert.ok(Array.isArray(workflow.nodes), 'the tracker workflow has no node list');
  const names = workflow.nodes.map(node => node?.name);
  assert.ok(names.every(name => typeof name === 'string' && name.trim()),
    'each workflow node must have a non-blank name');
  // n8n connection endpoints refer to names, not node IDs.
  assert.ok(new Set(names).size === names.length, 'workflow node names must be unique for unambiguous trigger routes');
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

const restoreProbeId = 'cordnatorRestore';
const restoredTrackerPath = '/home/node/.n8n/trainer-tracking.sqlite';
const fixtureTitle = 'Disposable restore assignment';
const confirmedReminderFor = '2026-01-01T08:00:00.000Z';
const attemptedReminderFor = '2026-01-01T09:00:00.000Z';

async function seedTrackingFixture() {
  const { openDb } = require('/opt/trainer-tracking/src/db');
  const { sendReminders, unconfirmedReminderCount } = require('/opt/trainer-tracking/src/reminders');
  const { TelegramSendUnconfirmedError } = require('/opt/trainer-tracking/src/provider-errors');
  const db = openDb(restoredTrackerPath);
  try {
    db.exec("INSERT INTO trainers (id,name) VALUES ('restore-demo','Synthetic trainer')");
    const request = db.prepare("INSERT INTO messages (id,message_key,original_text,received_at,trainer_id,type,review,task_id) " +
      "VALUES (?,?,?,'2026-01-01T07:00:00Z','restore-demo','request','recorded',?)");
    const task = db.prepare("INSERT INTO tasks (id,trainer_id,title,due_at,last_reminder_for) VALUES (?,'restore-demo',?,?,?)");
    for (const [id, title, due, receipt] of [
      [41, fixtureTitle, '2026-01-01T10:00:00+02:00', confirmedReminderFor],
      [42, 'Disposable pending reminder', attemptedReminderFor, null],
      [43, 'Disposable rescheduled reminder', '2026-01-01T10:00:00.000Z', '2026-01-01T07:30:00.000Z'],
    ]) {
      request.run(id, 'restore:' + id, title, id);
      task.run(id, title, due, receipt);
    }
    const attempted = [];
    await assert.rejects(sendReminders(db, new Date(attemptedReminderFor), async text => {
      attempted.push(/\(#(\d+)\)/u.exec(text)?.[1]);
      throw new TelegramSendUnconfirmedError('synthetic response lost before backup');
    }), error => error instanceof AggregateError && error.errors.length === 1 &&
      error.errors[0] instanceof TelegramSendUnconfirmedError);
    assert.deepEqual(attempted, ['42'], 'only the intended unconfirmed fixture should be attempted before backup');
    assert.equal(unconfirmedReminderCount(db), 1);
  } finally { db.close(); }
}

async function checkRestoredTrackingFixture() {
  const { DatabaseSync } = require('node:sqlite');
  const { dueReminderCount, sendReminders, unconfirmedReminderCount } = require('/opt/trainer-tracking/src/reminders');
  // This is only the isolated restored copy, never the archived source.
  const db = new DatabaseSync(restoredTrackerPath, { readOnly: false });
  try {
    const record = db.prepare("SELECT task.title, task.status, request.review FROM tasks AS task " +
      "JOIN messages AS request ON request.task_id=task.id AND request.id=task.id AND request.trainer_id=task.trainer_id " +
      "WHERE task.id=41 AND request.type='request'").get();
    assert.deepEqual(record && [record.title, record.status, record.review], [fixtureTitle, 'waiting', 'recorded'],
      'the restored tracker must retain the synthetic assignment and its original request');
    const receiptFor = db.prepare('SELECT last_reminder_for FROM tasks WHERE id=?');
    assert.equal(receiptFor.get(41)?.last_reminder_for, confirmedReminderFor);
    assert.equal(receiptFor.get(42)?.last_reminder_for, null);
    assert.equal(receiptFor.get(43)?.last_reminder_for, '2026-01-01T07:30:00.000Z');
    const uncertainty = db.prepare('SELECT task_id,deadline FROM reminder_unconfirmed').all()
      .map(({ task_id, deadline }) => [task_id, deadline]);
    assert.deepEqual(uncertainty, [[42, attemptedReminderFor]], 'the exact uncertain attempt must survive the archive');
    assert.equal(unconfirmedReminderCount(db), 1, 'a restored attempt still lacks confirmation');
    const now = new Date('2026-01-01T12:00:00.000Z');
    const delivered = [];
    const localSend = async text => {
      const id = /\(#(\d+)\)/u.exec(text)?.[1];
      assert.ok(id, 'the synthetic reminder must identify its task');
      delivered.push(Number(id));
    };
    assert.equal(dueReminderCount(db, now), 2);
    await sendReminders(db, now, localSend);
    assert.deepEqual(delivered, [42, 43], 'do not replay the confirmed deadline or lose due reminders');
    assert.equal(receiptFor.get(41)?.last_reminder_for, confirmedReminderFor);
    assert.equal(receiptFor.get(42)?.last_reminder_for, attemptedReminderFor);
    assert.equal(receiptFor.get(43)?.last_reminder_for, '2026-01-01T10:00:00.000Z');
    assert.equal(unconfirmedReminderCount(db), 0, 'only confirmed delivery clears the restored uncertainty');
    assert.equal(db.prepare('SELECT count(*) AS total FROM reminder_unconfirmed').get().total, 0);
    await sendReminders(db, new Date(now.getTime() + 60_000), localSend);
    assert.equal(dueReminderCount(db, now), 0);
    assert.deepEqual(delivered, [42, 43], 'the next scheduled check must not repeat the reminders');
  } finally { db.close(); }
  console.log('The restored tracker kept the synthetic assignment and original request.');
  console.log('The restored tracker skipped the confirmed reminder and delivered only pending and rescheduled reminders to the local stub.');
  console.log('The archive preserved the unconfirmed reminder, and its confirmed retry cleared the attempt.');
}

function addRestoreProbe(dir) {
  // This workflow cannot contact a provider even if the server loaded it.
  // Publish a harmless fixture, not the credential-free tracker template.
  const file = join(dir, 'restore-probe.json');
  writeFileSync(file, JSON.stringify({
    id: restoreProbeId,
    name: 'Disposable restore probe',
    active: false,
    versionId: randomUUID(),
    nodes: [{
      id: randomUUID(), name: 'Manual Trigger', type: 'n8n-nodes-base.manualTrigger',
      typeVersion: 1, parameters: {}, position: [0, 0],
    }],
    connections: {},
    settings: {},
  }));
  assert.match(cli('import:workflow', `--input=${file}`, '--activeState=false'), /Successfully imported 1 workflow\./u);
  cli('publish:workflow', `--id=${restoreProbeId}`);
}

async function checkRestoredState(state) {
  assert.ok(state === 'published' || state === 'inactive', 'choose a restore state to verify');
  const dir = mkdtempSync(join(tmpdir(), 'tracker-restored-'));
  try {
    const output = join(dir, 'restored.json');
    cli('export:workflow', '--all', `--output=${output}`);
    const workflows = readWorkflowJson(output);
    assert.ok(Array.isArray(workflows) && workflows.length === 2, 'both synthetic workflows must survive restore');
    const probe = workflows.find(workflow => workflow.id === restoreProbeId);
    checkInactiveTracker(workflows.find(workflow => workflow.id !== restoreProbeId));
    assert.deepEqual(probe?.nodes?.map(node => node.type), ['n8n-nodes-base.manualTrigger'],
      'the restored fixture must contain only the manual trigger');
    if (state === 'published') {
      assert.equal(probe.active, true, 'missing positive control: the restored probe was not published');
      assert.ok(typeof probe.activeVersionId === 'string' && probe.activeVersionId,
        'missing positive control: the restored probe had no published version');
      console.log('The archived n8n fixture restored with a published workflow.');
    } else {
      assert.equal(probe.active, false, 'the restored probe is still active after unpublishing');
      assert.equal(probe.activeVersionId, null, 'the restored probe still has a published version');
      console.log('The restored n8n workflows are inactive after offline unpublish.');
      await checkRestoredTrackingFixture();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function smoke(input, publicOrigin) {
  checkInactiveTracker(readWorkflowJson(input));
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
    const workflows = readWorkflowJson(exported);
    assert.ok(Array.isArray(workflows) && workflows.length === 1, 'expected one imported workflow in the disposable instance');
    checkInactiveTracker(workflows[0]);
    console.log('n8n imported and exported the inactive tracker workflow with both operations and no credentials.');
    addRestoreProbe(dir);
    await seedTrackingFixture();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const [mode, file, publicOrigin] = process.argv.slice(2);
  if (mode === '--check-only') {
    assert.ok(publicOrigin === undefined && (file === undefined || file.trim()),
      'Usage: npm run check:workflow -- [workflow.json]');
    const input = file ?? join(__dirname, '..', 'workflows', 'trainer-tracking.json');
    checkInactiveTracker(readWorkflowJson(input));
    console.log('Inactive tracker workflow passed the local preflight.');
    return;
  }
  if (mode === '--check-disposable-restore') {
    await checkRestoredState(file);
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
