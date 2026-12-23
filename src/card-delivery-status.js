'use strict';

const { brokenRequestCardLink } = require('./archive');

// A new card may have an uncertain receipt only while it is queued and
// unbound. Other marker values cannot be used to track an in-flight send.
const inconsistentCardDeliverySql = (alias = '') => {
  const prefix = alias ? alias + '.' : '';
  return `typeof(${prefix}card_creation_unconfirmed) <> 'integer'
  OR ${prefix}card_creation_unconfirmed NOT IN (0,1)
  OR (${prefix}card_creation_unconfirmed=1 AND (${prefix}card_id IS NOT NULL OR ${prefix}pending_view IS NULL))`;
};
const inconsistentCardDelivery = inconsistentCardDeliverySql();
const inconsistentCardCountSql = `SELECT count(*) AS total FROM messages WHERE ${inconsistentCardDelivery}`;

// Keep blocked links and inconsistent receipts in their existing review
// views. A clean update requires a usable previously recorded card ID.
const retryableNewCardSql = `m.card_id IS NULL AND m.card_creation_unconfirmed=0 AND NOT (${brokenRequestCardLink()})`;
const usableSavedCardIdSql = (column = 'card_id') => `typeof(${column})='integer' AND ${column} BETWEEN 1 AND 9007199254740991`;
const invalidSavedCardIdSql = (column = 'card_id') => `${column} IS NOT NULL AND NOT (${usableSavedCardIdSql(column)})`;
const invalidSavedCardIdCount = db => db.prepare(`SELECT count(*) AS total FROM messages WHERE ${invalidSavedCardIdSql()}`).get().total;
const retryableCardUpdateSql = `${usableSavedCardIdSql('m.card_id')}
  AND m.card_creation_unconfirmed=0 AND NOT (${brokenRequestCardLink()})`;

const heldCardSql = (alias = 'm') => `(${brokenRequestCardLink(alias)}) OR (${invalidSavedCardIdSql(alias + '.card_id')})
  OR (${inconsistentCardDeliverySql(alias)})`;

function inconsistentCardCount(db) {
  return db.prepare(inconsistentCardCountSql).get().total;
}

module.exports = { heldCardSql, inconsistentCardDelivery, inconsistentCardDeliverySql, inconsistentCardCountSql, inconsistentCardCount, retryableNewCardSql, retryableCardUpdateSql, usableSavedCardIdSql, invalidSavedCardIdSql, invalidSavedCardIdCount };
