'use strict';

const { readFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { after, before, mock, test } = require('node:test');

const workerUrl = pathToFileURL(resolve(__dirname, '../cloudflare/worker.js')).href;
const fixtureModules = new Map([
  ['cloudflare:workers', 'data:text/javascript,export class DurableObject {}'],
  ['../config/trainers.example.json', 'data:text/javascript,export default []'],
]);
let worker;
before(async () => {
  mock.method(globalThis, 'fetch', () => assert.fail('Worker tests must not contact external services'));
  // Load the real routing code, substituting only the Cloudflare base class
  // and the trainer fixture. No Worker host or external service is used.
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const url = context.parentURL === workerUrl ? fixtureModules.get(specifier) : undefined;
      return url ? { url, shortCircuit: true } : next(specifier, context);
    },
    load(url, context, next) {
      return url === workerUrl
        ? { format: 'module', source: readFileSync(new URL(url)), shortCircuit: true }
        : next(url, context);
    },
  });
  try { worker = (await import(workerUrl)).default; } finally { hooks.deregister(); }
});
after(() => mock.restoreAll());

const secret = 'synthetic-webhook-fixture';
const ready = { TELEGRAM_WEBHOOK_SECRET: secret, TELEGRAM_BOT_TOKEN: 'fixture', COORDINATOR_TELEGRAM_ID: '1' };
const paths = ['/webhook', '/tick', '/reset-db', '/setup-webhook'];
const request = (path, headers, body) => new Request('https://worker.invalid' + path, { method: 'POST', headers, body });

test('Worker rejects protected requests before loading storage when the runtime secret is not configured', async () => {
  for (const value of [undefined, '', ' ', 'wrong format', 'valid-looking\n', 'a'.repeat(257)]) {
    const env = {
      ...ready, TELEGRAM_WEBHOOK_SECRET: value,
      get TRACKER() { assert.fail('storage should not be used'); },
    };
    for (const path of paths) {
      const response = await worker.fetch(request(path), env);
      assert.equal(response.status, 503);
    }
    const health = await worker.fetch(new Request('https://worker.invalid/health'), env);
    assert.equal((await health.json()).configured, false);
  }
  const notFound = await worker.fetch(request('/unknown'), {});
  assert.equal(notFound.status, 404);
});

test('Worker enforces the authentication for each route even with storage configured', async () => {
  const env = { ...ready, get TRACKER() { assert.fail('storage should not be used'); } };
  const health = await worker.fetch(new Request('https://worker.invalid/health'), env);
  assert.equal((await health.json()).configured, true);
  for (const path of paths) {
    const denied = await worker.fetch(request(path), env);
    assert.equal(denied.status, 401);
  }
  const wrong = await worker.fetch(request('/webhook', { 'X-Telegram-Bot-Api-Secret-Token': 'different-fixture' }), env);
  assert.equal(wrong.status, 401);
});

test('configured authenticated requests and internal scheduled checks still reach the stub', async () => {
  const calls = [];
  const env = {
    ...ready,
    TRACKER: {
      idFromName: name => name,
      get: () => ({
        fetch: async (url, options) => {
          calls.push({ path: new URL(url).pathname, body: JSON.parse(options.body) });
          return Response.json({ ok: true });
        },
      }),
    },
  };
  const update = { update_id: 42 };
  const received = await worker.fetch(request('/webhook', { 'X-Telegram-Bot-Api-Secret-Token': secret }, JSON.stringify(update)), env);
  assert.equal(received.status, 200);
  assert.deepEqual(calls[0], { path: '/update', body: update });
  const checked = await worker.fetch(request('/tick', { Authorization: `Bearer ${secret}` }), env);
  assert.equal(checked.status, 200);
  assert.equal(calls[1].path, '/tick');
  let scheduled;
  await worker.scheduled({ scheduledTime: 12345 }, { TRACKER: env.TRACKER }, { waitUntil(p) { scheduled = p; } });
  await scheduled;
  assert.deepEqual(calls[2], { path: '/tick', body: { scheduledTime: 12345 } });
});
