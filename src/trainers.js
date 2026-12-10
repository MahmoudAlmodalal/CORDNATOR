function identify(db, message, config) {
  const origin = message.origin_user_id;
  if (!origin || String(origin) === String(config.coordinatorId)) return null;
  const trainers = db.prepare('SELECT id FROM trainers WHERE active=1 AND telegram_id = ? LIMIT 2').all(String(origin));
  return trainers.length === 1 ? trainers[0].id : null;
}

function aliasKey(value) {
  return String(value ?? '').normalize('NFKC').trim().replace(/^#/, '')
    .replace(/[\u0610-\u061a\u0640\u064b-\u065f\u0670]/gu, '')
    .replace(/[أإآٱ]/gu, 'ا').replace(/[_\s]+/gu, ' ').trim().toLowerCase();
}

function trainerChoices(db, alias) {
  const rows = db.prepare('SELECT id, name, alias, telegram_id FROM trainers WHERE active=1 ORDER BY name, id').all();
  if (alias == null) return rows;
  const key = aliasKey(alias);
  if (!key) return [];
  return rows.filter(row => key === aliasKey(row.alias) || key === aliasKey(row.name));
}

function trainerLabel(db, id) {
  return db.prepare('SELECT name FROM trainers WHERE id = ?').get(id ?? null)?.name ?? 'غير محدد';
}

module.exports = { identify, trainerChoices, trainerLabel };
