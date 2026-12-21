'use strict';

const { telegramShouldDefer } = require('./provider-errors');
const { readThrottle, nextThrottle } = require('./provider-throttle');

const key = 'scheduled_telegram_throttle';

const savedTelegramThrottle = db => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
const telegramThrottle = db => readThrottle(savedTelegramThrottle(db));

function telegramRetryDelayUnreadable(db) {
  const saved = savedTelegramThrottle(db);
  return saved != null && readThrottle(saved) == null;
}

function telegramRetryAt(db, asOf) {
  const until = telegramThrottle(db)?.until;
  return until > asOf ? until : null;
}

function telegramDelivery(db, api, clock) {
  const saved = savedTelegramThrottle(db);
  const previous = readThrottle(saved);
  // An unreadable delay is not proof that the provider's wait has expired.
  // Manual commands can still return diagnostics while background work waits.
  const unreadable = saved != null && previous == null;
  let deferred = null;
  async function call(action) {
    try { return await action(); } catch (error) {
      if (telegramShouldDefer(error)) {
        const next = nextThrottle(previous, error.retryAfterSeconds, clock(), error.retryAfterAt);
        // A button acknowledgement and its card edit may fail concurrently.
        // A later, shorter delay must not let background retries resume early.
        deferred = { ...next, until: Math.max(next.until, previous?.until ?? 0, deferred?.until ?? 0) };
        db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(key, JSON.stringify(deferred));
      }
      throw error;
    }
  }
  return {
    send: (text, replyTo) => call(() => api.send(text, replyTo)),
    card: (id, payload, beforeReplacement, source) => call(() => api.card(id, payload, beforeReplacement, source)),
    answer: (id, text) => call(() => api.answer(id, text)),
    ...(typeof api.sendDocument === 'function'
      ? { sendDocument: (filename, buffer) => call(() => api.sendDocument(filename, buffer)) } : {}),
    ready: () => !unreadable && !deferred && !(previous?.until > clock()),
    finish() {
      if (!deferred && previous && previous.until <= clock()) {
        db.prepare('DELETE FROM settings WHERE key=?').run(key);
      }
    },
  };
}

module.exports = { telegramDelivery, telegramRetryAt, telegramRetryDelayUnreadable };
