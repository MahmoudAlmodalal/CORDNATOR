'use strict';

function parsePlanWeekCommand(message) {
  if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0
      || message.forward_origin || message.forward_date || typeof message.text !== 'string') return null;
  const input = message.text.trim().replace(/[٠-٩۰-۹]/gu, n => String(n.charCodeAt(0) & 15));
  if (!/^\/planweek(?:\s|$)/u.test(input)) return null;
  const match = /^\/planweek\s+#?([1-9]\d*)\s+([1-4]|clear)(?:\s+([a-f0-9]{16}))?$/u.exec(input);
  const taskId = Number(match?.[1]);
  return Number.isSafeInteger(taskId) ? { taskId, choice: match[2], token: match[3] } : { taskId: null };
}

module.exports = { parsePlanWeekCommand };
