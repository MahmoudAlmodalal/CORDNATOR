'use strict';

const { readFileSync } = require('node:fs');
const { parseArgs, parseEnv } = require('node:util');
const { openDb, loadTrainers } = require('../src/db');
const { sheetTargets } = require('../src/trainer-sheets');
const { coordinatorConfig } = require('../src/coordinator-config');

const usage = 'Usage: npm run check:config -- [trainers.json] [--coordinator-env .env]';

function checkConfig(args) {
  let parsed;
  try { parsed = parseArgs({ args, allowPositionals: true, options: { 'coordinator-env': { type: 'string' } } }); }
  catch { throw Error(usage); }
  const [filename = 'config/trainers.json', ...remaining] = parsed.positionals;
  const envFilename = parsed.values['coordinator-env'];
  if (remaining.length || envFilename === '') throw Error(usage);
  let input;
  try { input = readFileSync(filename, 'utf8'); } catch { throw Error('Cannot read the trainer directory file.'); }
  let trainers;
  try { trainers = JSON.parse(input); } catch { throw Error('The trainer directory file is not valid JSON.'); }

  // Match the runtime validations without reading the on-disk archive.
  const db = openDb();
  try {
    loadTrainers(db, trainers);
    const targets = sheetTargets(trainers);
    let coordinatorStatus = '';
    if (envFilename != null) {
      let contents;
      try { contents = readFileSync(envFilename, 'utf8'); } catch { throw Error('Cannot read the environment file.'); }
      let env;
      try { env = parseEnv(contents); } catch { throw Error('Cannot parse the environment file.'); }
      coordinatorConfig(env);
      coordinatorStatus = ' Coordinator IDs valid.';
    }
    console.log(`Configuration valid: ${trainers.length} trainer(s), ${targets.length} Google Sheets mapping(s).${coordinatorStatus}`);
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
