'use strict';

const { TrainerDirectoryError } = require('./db');
const defaultTrainers = require('../config/trainers.example.json');

function cloudflareTrainerDirectory(env) {
  if (!env.TRAINERS_JSON) return { source: 'example', trainers: defaultTrainers };
  try { return { source: 'inline', trainers: JSON.parse(env.TRAINERS_JSON) }; }
  catch { throw new TrainerDirectoryError('TRAINERS_JSON is not valid JSON'); }
}

module.exports = { cloudflareTrainerDirectory };
