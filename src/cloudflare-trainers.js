'use strict';

const { TrainerDirectoryError } = require('./db');
const defaultTrainers = require('../config/trainers.example.json');

function cloudflareTrainerDirectory(env) {
  const configured = env.TRAINERS_JSON;
  if (configured === undefined) return { source: 'example', trainers: defaultTrainers };
  if (typeof configured !== 'string' || !configured.trim()) {
    throw new TrainerDirectoryError('TRAINERS_JSON must be non-empty JSON text; use [] for an empty directory');
  }
  try { return { source: 'inline', trainers: JSON.parse(configured) }; }
  catch { throw new TrainerDirectoryError('TRAINERS_JSON is not valid JSON'); }
}

module.exports = { cloudflareTrainerDirectory };
