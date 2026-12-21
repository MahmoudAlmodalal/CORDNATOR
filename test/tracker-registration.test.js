'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const test = require('node:test');
const { checkRegistration } = require('../scripts/check-tracker-registration');

test('the n8n boot probe requires loaded node metadata, version and operations', () => {
  const base = { name: 'n8n-nodes-base.manualTrigger' };
  const tracker = { name: 'CUSTOM.trainerTracking', version: 1,
    properties: [{ name: 'operation', type: 'options', options: [{ value: 'update' }, { value: 'tick' }] }] };
  assert.doesNotThrow(() => checkRegistration([base, tracker], true));
  assert.doesNotThrow(() => checkRegistration([base], false));
  assert.throws(() => checkRegistration([], false), /did not generate/u);
  assert.throws(() => checkRegistration([base], true), /registration count/u);
  assert.throws(() => checkRegistration([base, tracker], false), /registration count/u);
  assert.throws(() => checkRegistration([base, { ...tracker, version: 2 }], true), /version 1/u);
  assert.throws(() => checkRegistration([base, { ...tracker,
    properties: [{ name: 'operation', type: 'options', options: [{ value: 'update' }] }] }], true), /update and tick/u);
});

test('the n8n probe runs when Docker passes it to Node through stdin', t => {
  const home = mkdtempSync(join(tmpdir(), 'tracker-registration-probe-'));
  t.after(() => rmSync(home, { recursive: true }));
  const inventory = join(home, '.cache/n8n/public/types');
  mkdirSync(inventory, { recursive: true });
  const input = readFileSync(resolve(__dirname, '../scripts/check-tracker-registration.js'));
  const probe = mode => spawnSync(process.execPath, ['--input-type=commonjs', '-', mode], {
    input, env: { HOME: home, USERPROFILE: home }, encoding: 'utf8',
  });
  const base = { name: 'n8n-nodes-base.manualTrigger' };
  const tracker = { name: 'CUSTOM.trainerTracking', version: 1,
    properties: [{ name: 'operation', type: 'options', options: [{ value: 'update' }, { value: 'tick' }] }] };
  const save = nodes => writeFileSync(join(inventory, 'nodes.json'), JSON.stringify(nodes));
  save([base]);
  const missing = probe('present');
  assert.equal(missing.status, 1, 'stdin must fail if the tracker is missing');
  assert.match(missing.stderr, /registration count/u);
  const control = probe('absent');
  assert.equal(control.status, 0, control.stderr);
  assert.match(control.stdout, /empty-extension control/u);
  save([base, tracker]);
  const loaded = probe('present');
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.match(loaded.stdout, /v1 with update and tick/u);
});

test('the n8n import probe rejects activation, changed operations and credential references', () => {
  const { checkInactiveTracker } = require('../scripts/check-tracker-import');
  const template = require('../workflows/trainer-tracking.json');
  assert.doesNotThrow(() => checkInactiveTracker(structuredClone(template)));
  assert.throws(() => checkInactiveTracker({ ...template, active: true }), /remain inactive/u);
  assert.throws(() => checkInactiveTracker({ ...template, activeVersionId: 'synthetic-published-version' }), /remain inactive/u);
  const changed = structuredClone(template);
  changed.nodes.find(node => node.type === 'CUSTOM.trainerTracking').parameters.operation = 'other';
  assert.throws(() => checkInactiveTracker(changed), /operations or versions/u);
  const connected = structuredClone(template);
  connected.nodes[0].credentials = { telegramApi: { id: 'synthetic-account' } };
  assert.throws(() => checkInactiveTracker(connected), /credential references/u);
  assert.throws(() => checkInactiveTracker({ ...template,
    settings: { ...template.settings, saveExecutionProgress: true } }), /retention changed/u);
});

test('local workflow preflight rejects ambiguous or swapped routes, pinned samples, and a changed timezone', t => {
  const home = mkdtempSync(join(tmpdir(), 'tracker-workflow-preflight-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const template = require('../workflows/trainer-tracking.json');
  const file = join(home, 'workflow.json');
  const run = workflow => {
    writeFileSync(file, JSON.stringify(workflow));
    return spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-tracker-import.js'), '--check-only', file],
      { cwd: home, env: { HOME: home }, encoding: 'utf8' });
  };
  const safe = run(template);
  assert.equal(safe.status, 0, safe.stderr);
  assert.match(safe.stdout, /passed the local preflight/u);

  const swapped = structuredClone(template);
  swapped.connections.Telegram.main[0][0].node = 'Send reminders and retry exports';
  const wrongRoute = run(swapped);
  assert.equal(wrongRoute.status, 1);
  assert.match(wrongRoute.stderr, /incorrect trigger route for update/u);
  const ambiguous = structuredClone(template);
  const [update, tick] = ambiguous.nodes.filter(node => node.type === 'CUSTOM.trainerTracking');
  const updateRoute = ambiguous.connections.Telegram.main[0][0];
  const tickRoute = ambiguous.connections['Every minute'].main[0][0];
  assert.equal(update.parameters.operation, 'update');
  assert.equal(tick.parameters.operation, 'tick');
  update.name = 'Synthetic private node name';
  updateRoute.node = update.name;
  tick.name = update.name;
  tickRoute.node = update.name;
  const duplicate = run(ambiguous);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /workflow node names must be unique for unambiguous trigger routes/u);
  assert.doesNotMatch(duplicate.stdout + duplicate.stderr, /Synthetic private node name/u);
  tick.name = 'Renamed scheduler operation';
  tickRoute.node = tick.name;
  assert.equal(run(ambiguous).status, 0, 'distinct names are allowed when the routes match');
  for (const name of [undefined, null, 42, '', ' \t ']) {
    const unnamed = structuredClone(template);
    unnamed.nodes[0].name = name;
    const invalidName = run(unnamed);
    assert.equal(invalidName.status, 1);
    assert.match(invalidName.stderr, /each workflow node must have a non-blank name/u);
  }
  const sample = run({ ...template, pinData: { Telegram: [{ json: { text: 'synthetic private message' } }] } });
  assert.equal(sample.status, 1);
  assert.match(sample.stderr, /pinned execution data/u);
  assert.doesNotMatch(sample.stdout + sample.stderr, /synthetic private message/u);
  const zone = run({ ...template, settings: { ...template.settings, timezone: 'UTC' } });
  assert.equal(zone.status, 1);
  assert.match(zone.stderr, /Jerusalem time/u);
});

test('local workflow preflight reports unreadable and invalid JSON without echoing the file path or content', t => {
  const home = mkdtempSync(join(tmpdir(), 'tracker-workflow-read-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const script = resolve(__dirname, '../scripts/check-tracker-import.js');
  const filename = join(home, 'SYNTHETIC_PRIVATE_FILENAME.json');
  const run = () => spawnSync(process.execPath, [script, '--check-only', filename],
    { cwd: home, env: { HOME: home }, encoding: 'utf8' });
  const unreadable = run();
  assert.equal(unreadable.status, 1);
  assert.equal(unreadable.stderr.trim(), 'Cannot read the workflow JSON file.');
  assert.equal(unreadable.stdout, '');
  // Starts with non-JSON text so the native error would quote this marker.
  writeFileSync(filename, 'SYNTHETIC_PRIVATE_CONTENT is not JSON');
  const invalid = run();
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stderr.trim(), 'The workflow file is not valid JSON.');
  assert.equal(invalid.stdout, '');
});

test('npm workflow preflight checks the requested file instead of silently checking the default', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-workflow-alternate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const template = require('../workflows/trainer-tracking.json');
  const alternate = join(dir, 'synthetic alternate draft.json');
  const cwd = resolve(__dirname, '..');
  const args = ['--silent', 'run', 'check:workflow'];
  const run = (...files) => {
    const npm = process.env.npm_execpath;
    const tail = files.length ? [...args, '--', ...files] : args;
    return npm ? spawnSync(process.execPath, [npm, ...tail], { cwd, encoding: 'utf8' })
      : spawnSync('npm', tail, { cwd, encoding: 'utf8' });
  };
  const defaultTemplate = run();
  assert.equal(defaultTemplate.status, 0, defaultTemplate.stderr);
  assert.match(defaultTemplate.stdout, /passed the local preflight/u);
  writeFileSync(alternate, JSON.stringify({ ...template, active: true }));
  const active = run(alternate);
  assert.equal(active.status, 1);
  assert.match(active.stderr, /tracker workflow must remain inactive/u);
  assert.equal(active.stdout, '');
  writeFileSync(alternate, JSON.stringify(template));
  const valid = run(alternate);
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /passed the local preflight/u);
  for (const files of [[alternate, 'synthetic-ignored-path.json'], ['']]) {
    const unexpected = run(...files);
    assert.equal(unexpected.status, 1);
    assert.equal(unexpected.stderr.trim(), 'Usage: npm run check:workflow -- [workflow.json]');
    assert.equal(unexpected.stdout, '');
  }
});

test('workflow preflight preserves the one-minute timer and Telegram button callbacks', () => {
  const { checkInactiveTracker } = require('../scripts/check-tracker-import');
  const template = require('../workflows/trainer-tracking.json');
  const change = (type, update) => {
    const copy = structuredClone(template);
    update(copy.nodes.find(node => node.type === `n8n-nodes-base.${type}`).parameters);
    return copy;
  };
  const withoutButtons = change('telegramTrigger', params => { params.updates = ['message']; });
  assert.throws(() => checkInactiveTracker(withoutButtons), /messages and button callbacks/u);
  const reversed = change('telegramTrigger', params => params.updates.reverse());
  assert.doesNotThrow(() => checkInactiveTracker(reversed));
  const longDelay = change('scheduleTrigger', params => { params.rule.interval[0].minutesInterval = 5; });
  assert.throws(() => checkInactiveTracker(longDelay), /one-minute timer/u);
  const duplicateTimer = change('scheduleTrigger', params => params.rule.interval.push({ field: 'minutes', minutesInterval: 1 }));
  assert.throws(() => checkInactiveTracker(duplicateTimer), /one-minute timer/u);
});

test('the n8n public address probe rejects an internal port or incorrect webhook endpoint', () => {
  const { checkPublicUrls } = require('../scripts/check-tracker-import');
  const origin = 'https://n8n-smoke.example.test';
  const correct = { urlBaseEditor: origin, urlBaseWebhook: origin + '/', endpointWebhook: 'webhook' };
  assert.doesNotThrow(() => checkPublicUrls(correct, origin));
  assert.throws(() => checkPublicUrls({ ...correct, urlBaseWebhook: origin + ':5678/' }, origin), /webhook base URL/u);
  assert.throws(() => checkPublicUrls({ ...correct, urlBaseEditor: origin.replace('https:', 'http:') }, origin), /editor URL/u);
  assert.throws(() => checkPublicUrls({ ...correct, endpointWebhook: 'webhook-test' }, origin), /production webhook endpoint/u);
});
