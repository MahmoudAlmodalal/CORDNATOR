'use strict';

const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

class RestoreCheckError extends Error {}

function inactiveWorkflowCount() {
  const dir = mkdtempSync(join(tmpdir(), 'check-n8n-restore-'));
  try {
    const file = join(dir, 'workflows.json');
    // Only inspect saved publication state. Do not start a server or run a
    // workflow. Do not forward any output from the n8n CLI.
    const result = spawnSync('n8n', ['export:workflow', '--all', '--output=' + file], {
      stdio: 'ignore', timeout: 45_000,
    });
    if (result.status !== 0) throw new RestoreCheckError('Cannot export restored n8n workflow state.');
    const workflows = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(workflows) || !workflows.length ||
        workflows.some(workflow => workflow?.active !== false || workflow.activeVersionId !== null)) {
      throw new RestoreCheckError('Could not confirm all restored workflows are inactive.');
    }
    return workflows.length;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

try {
  console.log('Restored workflows are inactive: ' + inactiveWorkflowCount());
} catch (error) {
  console.error(error instanceof RestoreCheckError ? error.message : 'Cannot read restored n8n workflow state.');
  process.exitCode = 1;
}
