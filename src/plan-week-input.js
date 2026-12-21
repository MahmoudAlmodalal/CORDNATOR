'use strict';

function parsePlanWeekCommand(message) {
  if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0
      || message.forward_origin || message.forward_date || typeof message.text !== 'string') return null;
  const input = message.text.trim().replace(/[٠-٩۰-۹]/gu, n => String(n.charCodeAt(0) & 15));
  if (!/^\/planweek(?=[\s\u0085]|$)/u.test(input)) return null;
  const match = /^\/planweek[\t\p{Zs}]+#?([1-9]\d*)[\t\p{Zs}]+([1-4]|clear)(?:[\t\p{Zs}]+([a-f0-9]{16}))?$/u.exec(input);
  const taskId = Number(match?.[1]);
  return Number.isSafeInteger(taskId) ? { taskId, choice: match[2], token: match[3] } : { taskId: null };
}

module.exports = { parsePlanWeekCommand };
