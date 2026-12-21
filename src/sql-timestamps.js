'use strict';

// These columns store absolute ISO dates, not SQLite time keywords such as
// "now". Guard them so the expression is safe to use in an index as well.
function sqlInstant(column, { validateDay = false } = {}) {
  const instant = `unixepoch(${column}, 'subsec')`;
  const day = `substr(${column}, 1, 10)`;
  // SQLite normalizes an impossible day such as February 30. Check the
  // civil date separately from the timezone offset before using an instant.
  const parsed = validateDay ? `CASE WHEN date(${day}, '+0 days') = ${day} THEN ${instant} END` : instant;
  return `CASE WHEN ${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' THEN ${parsed} END`;
}

const sqlCalendarInstant = column => sqlInstant(column, { validateDay: true });
// A time used for scheduling must be an absolute, nonzero civil instant.
const sqlExactInstant = column => `CASE WHEN substr(${column}, 1, 5) <> '0000-'
  AND substr(${column}, 11, 6) GLOB '[T ][0-2][0-9]:[0-5][0-9]'
  AND substr(${column}, 12, 2) < '24'
  AND (substr(${column}, -1) IN ('Z','z') OR substr(${column}, -6) GLOB '[+-][0-9][0-9]:[0-5][0-9]')
  THEN ${sqlCalendarInstant(column)} END`;
const sqlDeadline = sqlExactInstant;
const instantMillis = seconds => seconds == null ? NaN : Math.round(seconds * 1000);

function confirmedAtMillis(value, asOf) {
  const match = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/u.exec(value);
  // Use civil calendar years as the archive and deadline readers do.
  if (!match || match[1].startsWith('0000-')) return null;
  const canonical = `${match[1]}.${(match[2] ?? '').padEnd(3, '0')}Z`;
  const time = Date.parse(canonical);
  // Date.parse may normalize impossible dates. Never show that result, or a
  // stored time ahead of the current clock, as a confirmed provider response.
  return Number.isFinite(time) && time <= asOf && new Date(time).toISOString() === canonical ? time : null;
}

module.exports = { sqlInstant, sqlCalendarInstant, sqlExactInstant, sqlDeadline, instantMillis, confirmedAtMillis };
