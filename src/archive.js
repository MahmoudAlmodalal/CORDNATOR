'use strict';

function authorized(update, config) {
  const query = update?.callback_query;
  const message = query ? query.message : update?.message;
  const actor = query ? query.from : message?.from;
  return message?.chat?.type === 'private'
    && Number.isSafeInteger(actor?.id)
    && Number.isSafeInteger(message.chat.id)
    && String(actor.id) === String(config.coordinatorId)
    && String(message.chat.id) === String(config.chatId);
}

function timestamp(seconds) {
  if (!Number.isSafeInteger(seconds)) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function archive(db, message) {
  const origin = message?.forward_origin;
  const text = message?.text ?? message?.caption;
  const receivedAt = timestamp(message?.date);
  if (!origin || typeof text !== 'string' || !text.length || !receivedAt
      || !Number.isSafeInteger(message.message_id) || !Number.isSafeInteger(message.chat?.id)) {
    return undefined;
  }

  const sender = origin.type === 'user' ? origin.sender_user : undefined;
  const senderName = sender
    ? [sender.first_name, sender.last_name].filter(Boolean).join(' ')
    : origin.sender_user_name;
  const key = `${message.chat.id}:${message.message_id}`;
  db.prepare(`INSERT INTO messages
    (id, message_key, original_text, received_at, original_at, origin_user_id, origin_name)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_key) DO NOTHING`)
    .run(message.message_id, key, text, receivedAt, timestamp(origin.date),
      sender?.id == null ? null : String(sender.id), senderName || null);
  return db.prepare('SELECT * FROM messages WHERE message_key = ?').get(key);
}

module.exports = { authorized, archive };
