'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { selectDeliveryScenarios } = require('../scripts/worker-delivery-fixtures');

test('the two delivery shards partition the full smoke fixture list exactly once', () => {
  const all = selectDeliveryScenarios();
  const one = selectDeliveryScenarios('1/2');
  const two = selectDeliveryScenarios('2/2');
  const names = items => items.map(({ name }) => name);
  assert.ok(one.length > 0 && two.length > 0);
  assert.ok(Math.abs(one.length - two.length) <= 1);
  assert.equal(new Set(names(all)).size, all.length);
  assert.deepEqual(names(one), names(all.filter((_, i) => i % 2 === 0)));
  assert.deepEqual(names(two), names(all.filter((_, i) => i % 2 === 1)));
  assert.deepEqual(names([...one, ...two]).sort(), names(all).sort());
  assert.deepEqual(selectDeliveryScenarios('all'), all);
  for (const invalid of ['', '0/2', '3/2', '1/3', '1/02']) {
    assert.throws(() => selectDeliveryScenarios(invalid), /Delivery shard must be/u);
  }
});

test('the complete Worker smoke script parses before any focused probe is selected', () => {
  const { Script } = require('node:vm');
  const { readFileSync } = require('node:fs');
  const filename = require('node:path').resolve(__dirname, '../scripts/check-worker-runtime.js');
  assert.doesNotThrow(() => new Script(readFileSync(filename, 'utf8'), { filename }));
});
