'use strict';

// Telegram can report message_id=0 before an ephemeral message is usable.
const usableMessageId = value => Number.isSafeInteger(value) && value > 0;
function forwardedCopyReply(chatId, source) {
  if (!usableMessageId(source?.id) || source.key !== `${chatId}:${source.id}`) return {};
  // Reply to the coordinator's copy, not a sender's original post. A
  // deleted forward must not prevent the coordinator from receiving a card.
  return { reply_parameters: { message_id: source.id, allow_sending_without_reply: true } };
}
// Legacy forward metadata is sufficient to reject control input, but not
// enough to infer the sender or archive it as a modern forwarded message.
const isForwarded = message => message?.forward_origin != null || message?.forward_date != null;

function authorized(update, config) {
  const query = update?.callback_query;
  const message = query ? query.message : update?.message;
  const actor = query ? query.from : message?.from;
  return message?.chat?.type === 'private'
    && usableMessageId(message.message_id)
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
  // Keep captionless files, photos, videos, and audio discoverable for manual
  // intake without treating any filenames or file IDs as message content.
  const hasFile = file => typeof file?.file_id === 'string' && file.file_id.trim().length > 0;
  const hasMedia = hasFile(message?.document) || hasFile(message?.video) || hasFile(message?.video_note)
    || hasFile(message?.voice) || hasFile(message?.audio) || hasFile(message?.animation)
    || (Array.isArray(message?.photo) && message.photo.some(hasFile));
  const text = message?.text ?? message?.caption ?? (hasMedia ? '' : undefined);
  const receivedAt = timestamp(message?.date);
  if (!origin || typeof text !== 'string' || (!text.length && !hasMedia) || !receivedAt
      || !usableMessageId(message.message_id) || !Number.isSafeInteger(message.chat?.id)) {
    return undefined;
  }

  const sender = origin.type === 'user' ? origin.sender_user : undefined;
  const sourceChat = origin.type === 'channel' ? origin.chat : origin.type === 'chat' ? origin.sender_chat : null;
  // A channel or group title is only a coordinator hint, never a trainer ID.
  const senderName = sender
    ? [sender.first_name, sender.last_name].filter(Boolean).join(' ')
    : sourceChat?.title ?? origin.sender_user_name;
  const key = `${message.chat.id}:${message.message_id}`;
  db.prepare(`INSERT INTO messages
    (id, message_key, original_text, received_at, original_at, origin_user_id, origin_name)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_key) DO NOTHING`)
    .run(message.message_id, key, text, receivedAt, timestamp(origin.date),
      sender?.id == null ? null : String(sender.id), typeof senderName === 'string' && senderName.trim() ? senderName : null);
  return db.prepare('SELECT * FROM messages WHERE message_key = ?').get(key);
}

const awaitingIntake = (prefix = 'm.') => `${prefix}review='pending' AND ${prefix}task_id IS NULL
  AND ${prefix}draft IS NULL AND (${prefix}type='unknown'
    OR (${prefix}type IN ('request','note') AND ${prefix}trainer_id IS NULL))`;

// A forwarded request can be queued before a trainer is chosen. Once
// recorded or linked, it must point back to its own task and trainer.
const brokenRequestCardLink = (alias = 'm') => `${alias}.type='request'
  AND (${alias}.review='recorded' OR ${alias}.task_id IS NOT NULL
    OR EXISTS (SELECT 1 FROM tasks t WHERE t.id=${alias}.id))
  AND NOT EXISTS (SELECT 1 FROM tasks t WHERE ${alias}.review='recorded' AND t.id=${alias}.id AND t.id=${alias}.task_id
    AND t.trainer_id=${alias}.trainer_id)`;

module.exports = { authorized, archive, usableMessageId, forwardedCopyReply, isForwarded, awaitingIntake, brokenRequestCardLink };
