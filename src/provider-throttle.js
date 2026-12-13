'use strict';

function readThrottle(raw) {
  if (!raw) return null;
  try {
    const state = JSON.parse(raw);
    return Number.isSafeInteger(state?.until) && state.until > 0 && state.until < 8e15 &&
      Number.isInteger(state.attempts) && state.attempts >= 1 && state.attempts <= 5 ? state : null;
  } catch { return null; }
}

function nextThrottle(previous, retryAfterSeconds, asOf, retryAfterAt = null) {
  const attempts = Math.min((previous?.attempts ?? 0) + 1, 5);
  const seconds = retryAfterSeconds ?? Math.min(60 * 2 ** (attempts - 1), 900);
  return { until: retryAfterAt > asOf ? retryAfterAt : asOf + seconds * 1000, attempts };
}

module.exports = { readThrottle, nextThrottle };
