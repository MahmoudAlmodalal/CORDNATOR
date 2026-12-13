'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

async function check(bundle, tooling) {
  assert.ok(bundle && tooling, 'Expected a bundled Worker file and Wrangler tool directory');
  const { Miniflare } = require(resolve(tooling, 'node_modules/miniflare'));
  const { unstable_readConfig } = require(resolve(tooling, 'node_modules/wrangler'));
  const config = unstable_readConfig({ config: 'wrangler.jsonc' });
  const contents = readFileSync(bundle, 'utf8');
  const dataDir = mkdtempSync(join(tmpdir(), 'cordnator-worker-state-'));
  const name = 'local-tracker';
  const token = 'synthetic-smoke-fixture';
  const sends = [];
  const bindings = Object.fromEntries(Object.entries({
    TELEGRAM_BOT_TOKEN: 'synthetic',
    TELEGRAM_WEBHOOK_SECRET: token,
    COORDINATOR_TELEGRAM_ID: '7',
    TRAINERS_JSON: JSON.stringify([{ id: 'a', name: 'أحمد', alias: 'أحمد', telegram_id: '22' }]),
  }).map(([key, value]) => [key, { type: 'json', value }]));
  let runtime;
  try {
    runtime = new Miniflare({
      host: '127.0.0.1', port: 0, cf: false, enableDevRegistry: false,
      telemetry: { enabled: false }, resourcePersistencePath: dataDir,
      workers: [{
        config: {
          name,
          compatibilityDate: config.compatibility_date,
          compatibilityFlags: config.compatibility_flags,
          manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents } } },
          exports: { TrainerTrackerDO: { type: 'durable-object', storage: 'sqlite', state: 'created' } },
          env: { ...bindings, TRACKER: { type: 'durable-object', worker: name, exportName: 'TrainerTrackerDO' } },
        },
        dev: { outboundService: { type: 'fetcher', async handler(request) {
          // Never pass an outbound request through to a provider.
          const url = new URL(request.url);
          assert.equal(url.hostname, 'api.telegram.org');
          assert.equal(url.pathname, '/botsynthetic/sendMessage');
          const message = await request.json();
          assert.equal(String(message.chat_id), '7');
          sends.push(message);
          return Response.json({ ok: true, result: { message_id: 100 + sends.length, chat: { id: 7 } } });
        } } },
      }],
    });
    const health = await runtime.dispatchFetch('https://worker.invalid/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).configured, true);
    const forward = {
      message_id: 1, text: 'يرجى إرسال تقرير الحضور بتاريخ 2027-01-15 الساعة ١٧',
      date: 1797163200, forward_origin: { type: 'user', date: 1797163200, sender_user: { id: 22 } },
    };
    const webhook = async message => {
      const response = await runtime.dispatchFetch('https://worker.invalid/webhook', {
        method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': token },
        body: JSON.stringify({ message: { chat: { id: 7, type: 'private' }, from: { id: 7 }, ...message } }),
      });
      const body = await response.text();
      assert.equal(response.status, 200, body.slice(0, 500));
      assert.deepEqual(JSON.parse(body), { ok: true });
    };
    await webhook(forward);
    await webhook({ message_id: 2, text: '/pending ٢٠٢٧-٠١-١٥ #أحمد' });
    assert.equal(sends.length, 2);
    assert.match(sends[1].text, /تقرير الحضور[^\n]+#1/u);
    assert.equal(sends[1].reply_parameters?.message_id, 2);
    await webhook({ message_id: 3, text: '/sync' });
    assert.equal(sends.length, 3);
    assert.match(sends[2].text, /الرفع إلى OneDrive غير مفعّل.*\/export/u);
    assert.doesNotMatch(sends[2].text, /بانتظار الرفع/u);
    console.log('Local workerd boot, durable SQLite, and private task and sync reports verified.');
  } finally {
    try { await runtime?.dispose(); } finally { rmSync(dataDir, { recursive: true, force: true }); }
  }
}

check(process.argv[2], process.argv[3]).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
