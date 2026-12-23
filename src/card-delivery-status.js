'use strict';

const { brokenRequestCardLink } = require('./archive');

// A new card may have an uncertain receipt only while it is queued and
// unbound. Other marker values cannot be used to track an in-flight send.
const inconsistentCardDelivery = `typeof(card_creation_unconfirmed) <> 'integer'
  OR card_creation_unconfirmed NOT IN (0,1)
  OR (card_creation_unconfirmed=1 AND (card_id IS NOT NULL OR pending_view IS NULL))`;
const inconsistentCardCountSql = `SELECT count(*) AS total FROM messages WHERE ${inconsistentCardDelivery}`;

// Keep blocked links and inconsistent receipts in their existing review
// views. A clean update requires a usable previously recorded card ID.
const retryableNewCardSql = `m.card_id IS NULL AND m.card_creation_unconfirmed=0 AND NOT (${brokenRequestCardLink()})`;
const retryableCardUpdateSql = `typeof(m.card_id)='integer' AND m.card_id BETWEEN 1 AND 9007199254740991
  AND m.card_creation_unconfirmed=0 AND NOT (${brokenRequestCardLink()})`;

function inconsistentCardCount(db) {
  return db.prepare(inconsistentCardCountSql).get().total;
}

module.exports = { inconsistentCardDelivery, inconsistentCardCountSql, inconsistentCardCount, retryableNewCardSql, retryableCardUpdateSql };
