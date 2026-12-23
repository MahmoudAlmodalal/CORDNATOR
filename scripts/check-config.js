'use strict';

const { readFileSync } = require('node:fs');
const { parseArgs, parseEnv } = require('node:util');
const { resolve } = require('node:path');
const { openDb, loadTrainers } = require('../src/db');
const { sheetTargets } = require('../src/trainer-sheets');
const { coordinatorConfig } = require('../src/coordinator-config');
const { cloudflareTrainerDirectory } = require('../src/cloudflare-trainers');
const { cloudflareTelegramConfig, webhookSecret } = require('../src/cloudflare-telegram-config');
const { oneDriveConfigStatus } = require('../src/onedrive-config');
const { expectedDestination } = require('../src/onedrive-destination');
const { ambiguousTrainerSelectorCount } = require('../src/trainers');

const usage = 'Usage: npm run check:config -- [trainers.json] [--coordinator-env .env] [--cloudflare-env .dev.vars] [--onedrive-env .dev.vars]';
const help = [
  usage,
  'Checks local configuration only; does not contact Telegram, Microsoft or Google.',
  '  trainers.json       Local trainer directory; defaults to config/trainers.json.',
  '  --coordinator-env   Check the n8n coordinator and chat IDs and optional expected OneDrive destination.',
  '  --cloudflare-env    Check Worker Telegram settings, trainer directory and optional expected OneDrive destination.',
  '  --onedrive-env      Check OneDrive credential fields and the optional expected destination.',
  'Use each file option at most once. You can check the same file with different options.',
  'Example: npm run check:config -- config/trainers.example.json --cloudflare-env .dev.vars --onedrive-env .dev.vars',
].join('\n');

function readEnv(filename, label) {
  let contents;
  try { contents = readFileSync(filename, 'utf8'); } catch { throw Error(`Cannot read the ${label}.`); }
  try { return parseEnv(contents); } catch { throw Error(`Cannot parse the ${label}.`); }
}

function checkConfig(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(help);
    return;
  }
  const fileOptions = ['coordinator-env', 'cloudflare-env', 'onedrive-env'];
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true,
      options: Object.fromEntries(fileOptions.map(name => [name, { type: 'string', multiple: true }])),
    });
  }
  catch { throw Error(usage); }
  const [filename = 'config/trainers.json', ...remaining] = parsed.positionals;
  for (const name of fileOptions) {
    if ((parsed.values[name]?.length ?? 0) > 1) throw Error('Use --' + name + ' at most once.');
  }
  const envFilename = parsed.values['coordinator-env']?.[0];
  const cloudflareFilename = parsed.values['cloudflare-env']?.[0];
  const oneDriveFilename = parsed.values['onedrive-env']?.[0];
  if (remaining.length || envFilename === '' || cloudflareFilename === '' || oneDriveFilename === '') throw Error(usage);
  let input;
  try { input = readFileSync(filename, 'utf8'); } catch { throw Error('Cannot read the trainer directory file.'); }
  let trainers;
  try { trainers = JSON.parse(input); } catch { throw Error('The trainer directory file is not valid JSON.'); }

  // Match the runtime validations without reading the on-disk archive.
  const db = openDb();
  try {
    loadTrainers(db, trainers);
    const targets = sheetTargets(trainers);
    const checks = [];
    const checkedExpectedFiles = new Set();
    const checkExpected = (env, filename, label) => {
      const path = resolve(filename);
      // The destination syntax applies to each environment regardless of
      // which provider credentials are used by that runtime.
      if (checkedExpectedFiles.has(path)) return;
      checkedExpectedFiles.add(path);
      const destination = expectedDestination(env);
      if (destination === null) {
        throw Error(label + ': set both ONEDRIVE_EXPECTED_DRIVE_ID and ONEDRIVE_EXPECTED_FOLDER_ID to valid identifiers, or leave both empty.');
      }
      if (destination) checks.push(label + ': expected OneDrive destination fields valid locally; identity and connection were not checked.');
    };
    const warnAmbiguous = (label, directory) => {
      const count = ambiguousTrainerSelectorCount(directory);
      if (count) checks.push(`${label}: ${count} ambiguous trainer selector(s). Use exact local trainer IDs to disambiguate.`);
    };
    warnAmbiguous('Local trainer directory', trainers);
    if (envFilename != null) {
      const env = readEnv(envFilename, 'environment file');
      coordinatorConfig(env);
      checks.push('Coordinator IDs valid.');
      checkExpected(env, envFilename, 'n8n environment');
    }
    if (cloudflareFilename != null) {
      const env = readEnv(cloudflareFilename, 'Cloudflare environment file');
      cloudflareTelegramConfig(env);
      if (webhookSecret(env) === null) {
        throw Error('Set TELEGRAM_WEBHOOK_SECRET to 1–256 letters, digits, underscores or hyphens.');
      }
      checks.push('Cloudflare Telegram settings valid locally; connection was not checked.');
      checkExpected(env, cloudflareFilename, 'Cloudflare environment');
      if (oneDriveFilename == null || resolve(oneDriveFilename) !== resolve(cloudflareFilename)) {
        const oneDrive = oneDriveConfigStatus(env);
        if (oneDrive.configured || oneDrive.incomplete) {
          checks.push(oneDriveFilename == null
            ? 'OneDrive fields in the Cloudflare environment were not checked; add --onedrive-env to check them locally.'
            : 'OneDrive fields in the Cloudflare environment were not checked; --onedrive-env selected a different file.');
        }
      }
      const { source, trainers: workerTrainers } = cloudflareTrainerDirectory(env);
      const workerDb = openDb();
      try { loadTrainers(workerDb, workerTrainers); }
      catch {
        // The environment can contain private trainer details. Do not print a
        // validation diagnostic that names a record or includes its contents.
        throw Error(source === 'inline' ? 'TRAINERS_JSON contains invalid trainer settings.'
          : 'The bundled Cloudflare trainer directory is invalid.');
      } finally { workerDb.close(); }
      checks.push(source === 'inline' ? `Cloudflare TRAINERS_JSON valid: ${workerTrainers.length} trainer(s).`
        : 'Cloudflare uses its bundled example trainer directory (TRAINERS_JSON is unset).');
      if (source === 'inline') {
        warnAmbiguous('Cloudflare TRAINERS_JSON', workerTrainers);
        const hasInlineSheets = workerTrainers.some(({ google_sheets: sheets }) =>
          sheets != null && (typeof sheets !== 'object' || Object.keys(sheets).length > 0));
        if (hasInlineSheets) {
          checks.push('Cloudflare TRAINERS_JSON contains Google Sheets settings, but the Worker does not sync Google Sheets. Use the n8n trainer directory for Sheets mappings.');
        }
      }
    }
    if (oneDriveFilename != null) {
      const env = readEnv(oneDriveFilename, 'OneDrive environment file');
      checkExpected(env, oneDriveFilename, 'OneDrive environment');
      const oneDrive = oneDriveConfigStatus(env);
      if (oneDrive.incomplete) throw Error(`OneDrive setup incomplete: ${oneDrive.missing.join(', ')}.`);
      checks.push(oneDrive.configured ? 'OneDrive fields are present locally; connection was not checked.'
        : 'OneDrive not configured (optional).');
    }
    const summary = `Configuration valid: ${trainers.length} trainer(s), ${targets.length} Google Sheets mapping(s) in the local trainer directory.`;
    console.log([summary, ...checks].join(' '));
  } finally {
    db.close();
  }
}

try {
  checkConfig(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
