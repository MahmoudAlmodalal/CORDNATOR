const { awaitingReview, excludedFromReview } = require('./replies');
const { awaitingIntake, brokenRequestCardLink } = require('./archive');
const { awaitingCorrection } = require('./corrections');
const { retryableNewCardSql, retryableCardUpdateSql, invalidSavedCardIdSql, inconsistentCardDeliverySql, heldCardSql } = require('./card-delivery-status');

function identify(db, message, config) {
  const origin = message.origin_user_id;
  if (!origin || String(origin) === String(config.coordinatorId)) return null;
  const trainers = db.prepare('SELECT id FROM trainers WHERE active=1 AND telegram_id = ? LIMIT 2').all(String(origin));
  return trainers.length === 1 ? trainers[0].id : null;
}

function aliasKey(value) {
  // Disregard direction marks that accompany copied Arabic tags, not
  // the visible tag or the exact local ID used to resolve collisions.
  return String(value ?? '').normalize('NFKC').replace(/[\u061c\u200e\u200f]/gu, '').trim().replace(/^#/, '')
    .replace(/[\u0610-\u061a\u0640\u064b-\u065f\u0670]/gu, '')
    .replace(/[أإآٱ]/gu, 'ا').replace(/[_\s]+/gu, ' ').trim().toLowerCase();
}

// The copied direction marks may precede the visible hash as well.
const trainerTagStart = String.raw`[\u061c\u200e\u200f]*#\S`;
const trainerTag = new RegExp('^' + trainerTagStart, 'u');
const isTrainerTag = text => typeof text === 'string' && trainerTag.test(text);
function parseTrainerScope(argument) {
  if (isTrainerTag(argument)) return { alias: argument };
  const localId = argument.match(/^id\s+([\w-]{1,24})$/iu)?.[1];
  return localId ? { localId } : null;
}

function trainersMatchingAlias(rows, alias) {
  if (alias == null) return rows;
  const key = aliasKey(alias);
  if (!key) return [];
  return rows.filter(row => key === aliasKey(row.alias) || key === aliasKey(row.name));
}

// Preflight uses exactly the same key as live trainer selection. The
// same trainer providing a name and alias with the same key isn't ambiguous.
function ambiguousTrainerSelectorCount(trainers) {
  const seen = new Set(), shared = new Set();
  for (const trainer of trainers) {
    for (const key of new Set([aliasKey(trainer.name), aliasKey(trainer.alias)])) {
      if (!key) continue;
      if (seen.has(key)) shared.add(key);
      else seen.add(key);
    }
  }
  return shared.size;
}

// Keep former trainers selectable only for an attributable, unlinked reply.
function formerTrainerReplySelection(message) {
  return message.type === 'reply' && message.review === 'pending' && message.trainer_id == null
    && message.task_id == null && message.candidate_id == null && message.draft == null;
}

const openHistory = `EXISTS (SELECT 1 FROM tasks
  WHERE trainer_id=trainers.id AND status IN ('waiting','following'))`;

function canSelectTrainer(db, message, id) {
  return Boolean(db.prepare(`SELECT 1 FROM trainers WHERE id=?
    AND (active=1 OR (? AND ${openHistory}))`).get(id, Number(formerTrainerReplySelection(message))));
}

/**
 * @param {any} db
 * @param {string | null | undefined} alias
 * @param {{
 *   includeInactiveWithOpenTasks?: boolean,
 *   includeInactiveWithReplyState?: 'review' | 'excluded' | null,
 *   includeInactiveWithCorrection?: boolean | 'blocked',
 *   includeInactiveWithIntake?: boolean,
 *   includeInactiveWithPendingCards?: 'card_queue' | 'unconfirmed_card_queue' | 'blocked_card_queue' | 'new_card_queue' | 'update_card_queue' | 'invalid_card_queue' | 'inconsistent_card_queue' | 'held_card_queue' | null,
 *   includeInactiveForArchive?: boolean
 * }} [options]
 */
function trainerChoices(db, alias, {
  includeInactiveWithOpenTasks = false, includeInactiveWithReplyState = null, includeInactiveWithCorrection = false, includeInactiveWithIntake = false, includeInactiveWithPendingCards = null, includeInactiveForArchive = false,
} = {}) {
  const openScope = includeInactiveWithOpenTasks ? `OR ${openHistory}` : '';
  const replyFilter = includeInactiveWithReplyState === 'review' ? awaitingReview()
    : includeInactiveWithReplyState === 'excluded' ? excludedFromReview() : null;
  const replyHistory = replyFilter ? `OR EXISTS (
    SELECT 1 FROM messages m WHERE m.trainer_id=trainers.id AND ${replyFilter}
  )` : '';
  const blockedCorrectionScope = includeInactiveWithCorrection === 'blocked' ? `AND (${brokenRequestCardLink()})` : '';
  const correctionHistory = includeInactiveWithCorrection ? `OR EXISTS (
    SELECT 1 FROM messages m WHERE m.trainer_id=trainers.id AND ${awaitingCorrection()} ${blockedCorrectionScope}
  )` : '';
  const intakeHistory = includeInactiveWithIntake ? `OR EXISTS (
    SELECT 1 FROM messages m WHERE m.trainer_id=trainers.id AND ${awaitingIntake()}
  )` : '';
  const cardFilter = includeInactiveWithPendingCards === 'unconfirmed_card_queue'
    ? 'AND m.card_id IS NULL AND m.card_creation_unconfirmed=1'
    : includeInactiveWithPendingCards === 'blocked_card_queue' ? `AND (${brokenRequestCardLink()})`
    : includeInactiveWithPendingCards === 'new_card_queue' ? `AND (${retryableNewCardSql})`
    : includeInactiveWithPendingCards === 'update_card_queue' ? `AND (${retryableCardUpdateSql})`
    : includeInactiveWithPendingCards === 'invalid_card_queue' ? `AND (${invalidSavedCardIdSql('m.card_id')})`
    : includeInactiveWithPendingCards === 'inconsistent_card_queue' ? `AND (${inconsistentCardDeliverySql('m')})`
    : includeInactiveWithPendingCards === 'held_card_queue' ? `AND (${heldCardSql()})` : '';
  const cardHistory = includeInactiveWithPendingCards ? `OR EXISTS (
    SELECT 1 FROM messages m WHERE m.trainer_id=trainers.id AND m.pending_view IS NOT NULL ${cardFilter}
  )` : '';
  const rows = db.prepare(`SELECT id, name, alias, telegram_id, active FROM trainers
    WHERE ${includeInactiveForArchive ? "1" : "active=1"} ${openScope} ${replyHistory} ${correctionHistory} ${intakeHistory} ${cardHistory} ORDER BY name, id`).all();
  return trainersMatchingAlias(rows, alias);
}

function oneLineDisplayText(text) {
  return text.replace(/\p{Bidi_Control}/gu, '').replace(/[\s\p{Cc}]+/gu, ' ').trim();
}

function trainerIdentity(db, id) {
  return id == null ? null : db.prepare('SELECT name, active FROM trainers WHERE id=?').get(id);
}

function trainerLabel(db, id) {
  return trainerIdentity(db, id)?.name ?? 'غير محدد';
}

module.exports = { identify, trainerChoices, formerTrainerReplySelection, canSelectTrainer, trainerIdentity, trainerLabel,
  parseTrainerScope, trainerTagStart, isTrainerTag, trainersMatchingAlias, ambiguousTrainerSelectorCount, oneLineDisplayText, oneLineTrainerName: oneLineDisplayText };
