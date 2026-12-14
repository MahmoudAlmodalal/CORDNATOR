'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

function checkRegistration(nodes, expectTracker) {
  // A parsed inventory with a built-in node rules out a partial/empty file.
  assert.ok(Array.isArray(nodes) && nodes.some(node => node?.name === 'n8n-nodes-base.manualTrigger'),
    'n8n did not generate the loaded node inventory');
  const matches = nodes.filter(node => node?.name === 'CUSTOM.trainerTracking');
  assert.equal(matches.length, expectTracker ? 1 : 0, 'unexpected CUSTOM.trainerTracking registration count');
  if (!expectTracker) return;
  const [node] = matches;
  const versions = Array.isArray(node.version) ? node.version : [node.version];
  assert.ok(versions.includes(1), 'CUSTOM.trainerTracking version 1 did not load');
  const operation = node.properties?.find(property => property?.name === 'operation' && property.type === 'options');
  const values = operation?.options?.map(option => option?.value);
  assert.ok(values?.includes('update') && values.includes('tick'), 'CUSTOM.trainerTracking must offer update and tick');
}

// Node's stdin entry has no require.main; Docker supplies this file that way.
if (require.main === module || process.argv[1] === '-') {
  const mode = process.argv[2];
  try {
    assert.ok(mode === 'present' || mode === 'absent', 'select present or absent');
    const filename = join(homedir(), '.cache/n8n/public/types/nodes.json');
    checkRegistration(JSON.parse(readFileSync(filename, 'utf8')), mode === 'present');
    console.log(mode === 'present'
      ? 'n8n registered CUSTOM.trainerTracking v1 with update and tick.'
      : 'n8n started without CUSTOM.trainerTracking in the empty-extension control.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { checkRegistration };
