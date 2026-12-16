'use strict';

const prefix = 'sheets_plan_week:v1:';
const planWeekDecisionKey = taskId => prefix + taskId;

function parsePlanWeekDecision(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) || Object.keys(saved).length !== 3) return null;
    return typeof saved.binding === 'string' && /^[a-f0-9]{64}$/u.test(saved.binding)
      && typeof saved.version === 'string' && /^[a-f0-9]{16}$/u.test(saved.version)
      && (saved.week === null || [1, 2, 3, 4].includes(saved.week)) ? saved : null;
  } catch { return null; }
}

function readPlanWeekDecision(raw, binding) {
  const saved = parsePlanWeekDecision(raw);
  return saved && saved.binding === binding ? saved.week : null;
}

function unreadablePlanWeekDecisionCount(db) {
  let count = 0;
  for (const { key, value } of db.prepare('SELECT key, value FROM settings WHERE key GLOB ?').iterate(prefix + '*')) {
    const id = key.slice(prefix.length);
    if (!/^[1-9]\d*$/u.test(id) || !Number.isSafeInteger(Number(id)) || !parsePlanWeekDecision(value)) count++;
  }
  return count;
}

module.exports = { planWeekDecisionKey, readPlanWeekDecision, unreadablePlanWeekDecisionCount };
