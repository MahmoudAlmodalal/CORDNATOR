'use strict';

const { spawnSync } = require('node:child_process');
const { closeSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, rmSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

class BackupError extends Error {}

function run(command, args, failure, { trim = true, ...options } = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'], ...options });
  if (result.status !== 0) throw new BackupError(failure);
  return trim ? result.stdout?.trim() : result.stdout;
}

function composeContainer() {
  const container = run('docker', ['compose', 'ps', '--all', '--quiet', 'n8n'], 'Cannot find the n8n Compose service.');
  if (!/^[a-f0-9]{12,64}$/u.test(container ?? '')) throw new BackupError('Expected one n8n Compose container.');
  return container;
}

function stoppedState(container) {
  const state = run('docker', ['inspect', '--format', '{{.State.Status}} {{.State.StartedAt}} {{.State.FinishedAt}}', container],
    'Cannot inspect the n8n container state.');
  if (!state?.startsWith('exited ')) throw new BackupError('Stop n8n before creating a backup.');
  return state;
}

function checkArchive(staged, allowNoTracker) {
  const env = { PATH: process.env.PATH, LC_ALL: 'C' };
  const unavailable = 'The backup archive is unreadable; no new backup was saved.';
  run('gzip', ['-t', '--', staged], 'The compressed backup is unreadable; no new backup was saved.', { env });
  const base = ['--force-local', '--gzip', '--file', staged, '--quoting-style=escape'];
  const listed = run('tar', [...base, '--list'], unavailable, { env, trim: false }).split('\n');
  const atRoot = name => listed.filter(member => member === name || member === './' + name);
  const n8n = atRoot('database.sqlite');
  const tracker = atRoot('trainer-tracking.sqlite');
  const journal = atRoot('trainer-tracking.sqlite-wal');
  if (!n8n.length) throw new BackupError('The backup archive is missing the n8n database; no new backup was saved.');
  if (n8n.length > 1 || tracker.length > 1 || journal.length > 1) {
    throw new BackupError('The backup archive has duplicate database entries; no new backup was saved.');
  }
  if (!tracker.length && (!allowNoTracker || journal.length)) {
    throw new BackupError('The backup archive is missing the tracker database; no new backup was saved.');
  }
  const members = [...n8n, ...tracker, ...journal];
  const details = run('tar', [...base, '--list', '--verbose', '--numeric-owner', '--no-recursion', '--no-wildcards', '--anchored',
    '--', ...members], unavailable, { env }).split('\n');
  if (details.length !== members.length || details.some(line => !line.startsWith('-'))) {
    throw new BackupError('The backup database entries must be regular files; no new backup was saved.');
  }
  // GNU tar lists entries in archive order, not the order of the requested names.
  // A zero-length WAL can be valid, but an empty database is not a saved database.
  const sizes = new Map();
  for (const line of details) {
    const entry = /^-\S+\s+\d+\/\d+\s+(\d+)\s+\S+\s+\S+\s+(\S+)$/u.exec(line);
    if (!entry || !members.includes(entry[2]) || sizes.has(entry[2])) throw new BackupError(unavailable);
    sizes.set(entry[2], entry[1]);
  }
  if (/^0+$/u.test(sizes.get(n8n[0]))) {
    throw new BackupError('The n8n database is empty; no new backup was saved.');
  }
  if (tracker.length && /^0+$/u.test(sizes.get(tracker[0]))) {
    throw new BackupError('The tracker database is empty; no new backup was saved.');
  }
  // Read just the SQLite signature and page-size field; drain the rest of
  // the member without buffering or extracting its contents.
  // https://www.sqlite.org/fileformat.html#page_size
  const readLayout = 'header=$(head -c 18 | od -An -v -tx1 | tr -d " \\n") && ' +
    'cat >/dev/null && printf "%s" "$header"';
  for (const [member, label] of [[n8n[0], 'n8n'], [tracker[0], 'tracker']]) {
    if (!member) continue;
    const invalid = `The ${label} database does not have a valid SQLite header; no new backup was saved.`;
    const bytes = BigInt(sizes.get(member));
    if (bytes < 100n) throw new BackupError(invalid);
    const layout = run('tar', [...base, '--extract', '--no-recursion', '--no-wildcards', '--anchored',
      '--to-command', readLayout, '--', member], invalid, { env });
    const pageHex = /^53514c69746520666f726d6174203300([0-9a-f]{4})$/u.exec(layout ?? '')?.[1];
    if (!pageHex) throw new BackupError(invalid);
    const rawPage = parseInt(pageHex, 16);
    const page = rawPage === 1 ? 65536 : rawPage;
    if (page < 512 || page > 65536 || (page & (page - 1))) throw new BackupError(invalid);
    if (bytes < BigInt(page) || bytes % BigInt(page) !== 0n) {
      throw new BackupError(`The ${label} database has an incomplete SQLite page; no new backup was saved.`);
    }
  }
  return tracker.length === 1;
}

function saveBackup(args) {
  const allowNoTracker = args[0] === '--allow-no-tracker';
  const filenames = allowNoTracker ? args.slice(1) : args;
  if (filenames.length !== 1 || filenames[0].startsWith('--') || !filenames[0].endsWith('.tar.gz')) {
    throw new BackupError('Usage: node scripts/save-tracker-backup.js [--allow-no-tracker] <new-backup.tar.gz>');
  }
  const output = resolve(filenames[0]);
  if (lstatSync(output, { throwIfNoEntry: false })) throw new BackupError('Choose a new backup filename; it already exists.');

  const container = composeContainer();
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
    const hasTracker = checkArchive(staged, allowNoTracker);
    // A Compose replacement can leave the original container stopped. Check
    // the selected identity again after archive validation, before publication.
    if (composeContainer() !== container) {
      throw new BackupError('Compose replaced the n8n container during the backup; no new backup was saved.');
    }
    if (stoppedState(container) !== state) {
      throw new BackupError('n8n changed state during the backup; no new backup was saved.');
    }
    try { linkSync(staged, output); } catch (error) {
      if (error.code === 'EEXIST') throw new BackupError('Choose a new backup filename; it already exists.');
      throw error;
    }
    return hasTracker;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

try {
  if (!saveBackup(process.argv.slice(2))) {
    console.warn('This n8n-only backup does not contain the CORDNATOR tracker or assignment history.');
  }
  console.log('Saved a new n8n backup archive.');
} catch (error) {
  console.error(error instanceof BackupError ? error.message : 'Could not save a new n8n backup archive.');
  process.exitCode = 1;
}
