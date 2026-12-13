'use strict';

function coordinatorConfig(env) {
  const { COORDINATOR_TELEGRAM_ID: coordinatorId, COORDINATOR_CHAT_ID: chatId } = env;
  if (typeof coordinatorId !== 'string' || !/^[1-9]\d*$/u.test(coordinatorId) ||
      !Number.isSafeInteger(Number(coordinatorId)) || chatId !== coordinatorId) {
    throw new Error('Set both coordinator IDs to the same positive private Telegram ID');
  }
  return { coordinatorId, chatId };
}

module.exports = { coordinatorConfig };
