'use strict';

function replyOutcome(text) {
  const words = text.normalize('NFKC').replace(/[\u064B-\u065F\u0670ـ]/gu, '')
    .replace(/[أإآ]/gu, 'ا').replace(/\s+/gu, ' ').trim();
  if (/(?:^|[^\p{L}])(?:ما|لم|لن|مش|مو|لا|لسه|لسا|لسى|لمّا)(?=$|[^\p{L}])/u.test(words)
      || /[؟?]/u.test(words)) return 'followup';
  const completion = /(?:^|[^\p{L}])(?:تم (?:ال)?(?:ارسال|تسليم|انجاز|رفع)|ارسلت|بعثت|سلمت|انجزت)(?=$|[^\p{L}])/u;
  return completion.test(words) ? 'done' : 'followup';
}

function candidates(db, trainerId) {
  return db.prepare(`
    SELECT * FROM tasks WHERE trainer_id = ?
    ORDER BY (status = 'done'), id DESC
  `).all(trainerId ?? null);
}

function prepareReply(db, message) {
  // Read through retries, including delivery of an update whose link was already confirmed.
  const reply = db.prepare("SELECT * FROM messages WHERE id = ? AND type = 'reply'").get(message.id);
  if (!reply || reply.review === 'confirmed') return reply;
  const options = candidates(db, reply.trainer_id);
  const candidate = options.find(task => task.id === reply.candidate_id) || options[0];
  return db.prepare(`
    UPDATE messages SET outcome = ?, review = 'pending', candidate_id = ?
    WHERE id = ? RETURNING *
  `).get(replyOutcome(reply.original_text), candidate?.id ?? null, reply.id);
}

function recompute(db, taskId) {
  if (taskId == null) return;
  const replies = db.prepare(`
    SELECT id, outcome FROM messages
    WHERE type = 'reply' AND review = 'confirmed' AND task_id = ?
    ORDER BY received_at DESC, id DESC
  `).all(taskId);
  let status = 'waiting';
  if (replies.length) status = replies.some(reply => reply.outcome === 'done') ? 'done' : 'following';
  db.prepare('UPDATE tasks SET status = ?, last_reply_id = ? WHERE id = ?')
    .run(status, replies[0]?.id ?? null, taskId);
}

function confirmReply(db, messageId, taskId) {
  const reply = db.prepare("SELECT * FROM messages WHERE id = ? AND type = 'reply'").get(messageId);
  if (!reply || !db.prepare('SELECT id FROM tasks WHERE id = ? AND trainer_id = ?')
    .get(taskId, reply.trainer_id)) return undefined;
  const confirmed = db.prepare(`
    UPDATE messages SET review = 'confirmed', task_id = ?, candidate_id = ?, outcome = ?
    WHERE id = ? RETURNING *
  `).get(taskId, taskId, replyOutcome(reply.original_text), reply.id);
  if (reply.task_id !== taskId) recompute(db, reply.task_id);
  recompute(db, taskId);
  return confirmed;
}

module.exports = { replyOutcome, candidates, prepareReply, confirmReply, recompute };
