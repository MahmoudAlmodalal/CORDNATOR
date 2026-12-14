'use strict';

const assert = require('node:assert/strict');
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
