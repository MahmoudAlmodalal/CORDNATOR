'use strict';

const { spawnSync } = require('node:child_process');
const { closeSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, rmSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

class BackupError extends Error {}

function run(command, args, failure, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'], ...options });
  if (result.status !== 0) throw new BackupError(failure);
  return result.stdout?.trim();
}

function stoppedState(container) {
  const state = run('docker', ['inspect', '--format', '{{.State.Status}} {{.State.StartedAt}} {{.State.FinishedAt}}', container],
    'Cannot inspect the n8n container state.');
  if (!state?.startsWith('exited ')) throw new BackupError('Stop n8n before creating a backup.');
  return state;
}

function saveBackup(args) {
  if (args.length !== 1 || !args[0].endsWith('.tar.gz')) {
    throw new BackupError('Usage: node scripts/save-tracker-backup.js <new-backup.tar.gz>');
  }
  const output = resolve(args[0]);
  if (lstatSync(output, { throwIfNoEntry: false })) throw new BackupError('Choose a new backup filename; it already exists.');

  const container = run('docker', ['compose', 'ps', '--all', '--quiet', 'n8n'], 'Cannot find the n8n Compose service.');
  if (!/^[a-f0-9]{12,64}$/u.test(container ?? '')) throw new BackupError('Expected one n8n Compose container.');
  const state = stoppedState(container);
  const inspect = '{{.Image}} {{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/home/node/.n8n")}}{{.Name}}{{end}}{{end}}';
  const mounted = run('docker', ['inspect', '--format', inspect, container], 'Cannot inspect the n8n data volume.');
  const match = /^(sha256:[a-f0-9]{64}) ([a-zA-Z0-9][a-zA-Z0-9_.-]*)$/u.exec(mounted ?? '');
  if (!match) throw new BackupError('Expected an n8n image and a Docker volume at /home/node/.n8n.');
  const [, image, volume] = match;

  // Stage beside the destination so linking a fully checked archive into
  // place is atomic and cannot overwrite an existing file, even on a race.
  const dir = mkdtempSync(join(dirname(output), '.cordnator-backup-'));
  const staged = join(dir, 'archive.tar.gz');
  try {
    const file = openSync(staged, 'wx', 0o600);
    try {
      run('docker', ['run', '--rm', '--network', 'none',
        '--mount', 'type=volume,source=' + volume + ',target=/home/node/.n8n,readonly,volume-nocopy',
        '--entrypoint', 'tar', image, '-C', '/home/node/.n8n', '-czf', '-', '.'],
      'Could not archive the stopped n8n volume; no new backup was saved.',
      { stdio: ['ignore', file, 'ignore'] });
      fsyncSync(file);
    } finally { closeSync(file); }
    if (stoppedState(container) !== state) {
      throw new BackupError('n8n changed state during the backup; no new backup was saved.');
    }
    run('gzip', ['-t', '--', staged], 'The compressed backup is unreadable; no new backup was saved.');
    const entries = run('tar', ['-tzf', staged], 'The backup archive is unreadable; no new backup was saved.');
    if (!entries?.split(/\r?\n/u).some(entry => entry === './database.sqlite' || entry === 'database.sqlite')) {
      throw new BackupError('The backup archive is missing the n8n database; no new backup was saved.');
    }
    try { linkSync(staged, output); } catch (error) {
      if (error.code === 'EEXIST') throw new BackupError('Choose a new backup filename; it already exists.');
      throw error;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

try {
  saveBackup(process.argv.slice(2));
  console.log('Saved a new n8n backup archive.');
} catch (error) {
  console.error(error instanceof BackupError ? error.message : 'Could not save a new n8n backup archive.');
  process.exitCode = 1;
}
