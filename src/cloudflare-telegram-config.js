'use strict';

const { coordinatorConfig } = require('./coordinator-config');

function webhookSecret(env) {
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  // Use the same format Telegram accepts when registering the webhook.
  return typeof secret === 'string' && /^[A-Za-z0-9_-]{1,256}$/u.test(secret) ? secret : null;
}

function cloudflareTelegramConfig(env) {
  const coordinatorId = String(env.COORDINATOR_TELEGRAM_ID || '').trim();
  const chatId = String(env.COORDINATOR_CHAT_ID || coordinatorId).trim();
  const token = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) throw new Error('Missing TELEGRAM_BOT_TOKEN secret');
  return { ...coordinatorConfig({ COORDINATOR_TELEGRAM_ID: coordinatorId, COORDINATOR_CHAT_ID: chatId }), token };
}

module.exports = { cloudflareTelegramConfig, webhookSecret };
