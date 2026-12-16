'use strict';

// A new card may have an uncertain receipt only while it is queued and
// unbound. Other marker values cannot be used to track an in-flight send.
const inconsistentCardDelivery = `typeof(card_creation_unconfirmed) <> 'integer'
  OR card_creation_unconfirmed NOT IN (0,1)
  OR (card_creation_unconfirmed=1 AND (card_id IS NOT NULL OR pending_view IS NULL))`;
const inconsistentCardCountSql = `SELECT count(*) AS total FROM messages WHERE ${inconsistentCardDelivery}`;

function inconsistentCardCount(db) {
  return db.prepare(inconsistentCardCountSql).get().total;
}

module.exports = { inconsistentCardDelivery, inconsistentCardCountSql, inconsistentCardCount };
