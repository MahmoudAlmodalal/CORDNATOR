'use strict';

const { candidates, suggestTask, confirmReply, prepareReply, recompute, replyOutcome } = require('./replies');
const { ensureTask, noteReview } = require('./assignments');
const { invalidateGroupedKpiAcknowledgement } = require('./trainer-sheet-data');
const { sqlExactInstant, sqlDeadline } = require('./sql-timestamps');

function getMessage(db, id) {
  return db.prepare(`SELECT *, ${sqlExactInstant('original_at')} AS original_instant FROM messages WHERE id = ?`).get(id);
}

function readCorrectionDraft(raw, messageId) {
  if (!raw) return null;
  let draft;
  try { draft = JSON.parse(raw); } catch { return null; }
  if (!draft || !['request', 'reply', 'note', 'unknown'].includes(draft.type) ||
      !(draft.trainer_id === null || typeof draft.trainer_id === 'string') ||
      !(draft.task_id === null || (draft.type === 'reply' && Number.isSafeInteger(draft.task_id) && draft.task_id > 0
        && draft.task_id !== messageId))) {
    return null;
  }
  return draft;
}

function stageCorrection(db, messageId, changes) {
  const message = getMessage(db, messageId);
  if (!message || message.review === 'excluded') return;
  const draft = message.draft != null ? readCorrectionDraft(message.draft, message.id) : {
    trainer_id: message.trainer_id,
    type: message.type,
    task_id: message.type === 'reply' ? (message.task_id ?? message.candidate_id) : null,
  };
  if (!draft) return;
  if ('trainer_id' in changes) {
    if (!db.prepare('SELECT id FROM trainers WHERE id = ? AND active=1').get(changes.trainer_id)) return;
    draft.trainer_id = changes.trainer_id;
  }
  if ('type' in changes) {
    if (!['request', 'reply', 'note'].includes(changes.type)) return;
    draft.type = changes.type;
  }
  if (draft.type === 'reply') {
    // A request being converted into a reply cannot be attached to the task it will remove.
    const choices = candidates(db, draft.trainer_id).filter(task => task.id !== messageId);
    if ('task_id' in changes) {
      if (!choices.some(task => task.id === changes.task_id)) return;
      draft.task_id = changes.task_id;
    } else if (!choices.some(task => task.id === draft.task_id)) {
      draft.task_id = suggestTask(choices, message)?.id ?? null;
    }
  } else {
    draft.task_id = null;
  }
  db.prepare('UPDATE messages SET draft = ? WHERE id = ?').run(JSON.stringify(draft), messageId);
  return draft;
}

function correctionTrainerUnavailable(db, message, draft) {
  const createsRequest = draft.type === 'request' && message.type !== 'request';
  return (draft.trainer_id !== message.trainer_id || createsRequest) && draft.trainer_id != null &&
    !db.prepare('SELECT 1 FROM trainers WHERE id=? AND active=1').get(draft.trainer_id);
}

function closeUnchangedCorrection(db, message) {
  db.prepare('UPDATE messages SET draft=NULL WHERE id=?').run(message.id);
  return { ...message, draft: null, unchanged: true };
}

// The caller wraps this transition and its dependent row updates in one transaction.
function commitCorrection(db, messageId) {
  const message = getMessage(db, messageId);
  // Converting a request to a reply deletes its own task. A stored draft
  // pointing at that task must not begin the transition.
  const draft = readCorrectionDraft(message?.draft, messageId);
  if (!draft) return message;
  // A button sent before the directory changed must not apply or erase the draft.
  if (correctionTrainerUnavailable(db, message, draft)) return message;
  if (draft.task_id != null) {
    const target = db.prepare('SELECT trainer_id FROM tasks WHERE id = ?').get(draft.task_id);
    if (!target || target.trainer_id !== draft.trainer_id) {
      // An intervening correction invalidated the displayed target. Show a new preview.
      stageCorrection(db, messageId, {});
      return getMessage(db, messageId);
    }
  }
  // Reconfirming the same valid reply, task and outcome only dismisses
  // the preview. Do not recompute task state or queue identical workbooks.
  if (message.type === 'reply' && message.review === 'confirmed' && draft.type === 'reply' &&
      draft.trainer_id === message.trainer_id && draft.task_id != null &&
      draft.task_id === message.task_id && message.candidate_id === message.task_id &&
      replyOutcome(message.original_text) === message.outcome &&
      db.prepare(`SELECT 1 FROM messages WHERE id=? AND type='request' AND review='recorded'
        AND task_id=id AND trainer_id=?`).get(draft.task_id, draft.trainer_id)) {
    return closeUnchangedCorrection(db, message);
  }
  // A saved or intentionally cleared deadline needs no recovery. Leave
  // the normal resolution path in place for incomplete legacy requests.
  if (message.type === 'request' && message.review === 'recorded' && message.task_id === message.id &&
      draft.type === 'request' && draft.task_id == null && draft.trainer_id === message.trainer_id &&
      db.prepare(`SELECT 1 FROM tasks WHERE id=? AND trainer_id=?
        AND (${sqlDeadline('due_at')} IS NOT NULL OR (due_at IS NULL AND due_cleared=1))`)
        .get(message.id, message.trainer_id)) {
    return closeUnchangedCorrection(db, message);
  }
  if (message.type === 'request' && (draft.type !== 'request' || draft.trainer_id !== message.trainer_id)) {
    db.prepare(`UPDATE messages SET task_id = NULL, review = 'pending'
      WHERE type = 'reply' AND task_id = ?`).run(messageId);
    db.prepare('UPDATE messages SET candidate_id = NULL WHERE candidate_id = ?').run(messageId);
    if (draft.type === 'request') {
      db.prepare('UPDATE tasks SET trainer_id = ? WHERE id = ?').run(draft.trainer_id, messageId);
      recompute(db, messageId);
    } else {
      db.prepare('DELETE FROM tasks WHERE id = ?').run(messageId);
    }
  }
  if (message.type === 'note' && (draft.type !== message.type || draft.trainer_id !== message.trainer_id)) {
    invalidateGroupedKpiAcknowledgement(db, messageId);
  }
  db.prepare('UPDATE messages SET trainer_id = ?, type = ?, candidate_id = ?, draft = NULL WHERE id = ?')
    .run(draft.trainer_id, draft.type, draft.task_id, messageId);
  if (draft.type === 'reply' && draft.task_id != null) {
    return confirmReply(db, messageId, draft.task_id);
  }
  const alreadyRecordedNote = message.type === 'note' && message.review === 'recorded';
  const review = draft.type === 'note' ? noteReview(message.original_text, draft.trainer_id, alreadyRecordedNote) : 'pending';
  db.prepare('UPDATE messages SET task_id = NULL, outcome = NULL, review = ? WHERE id = ?')
    .run(review, messageId);
  if (message.type === 'reply' && message.task_id != null) recompute(db, message.task_id);
  if (draft.type === 'request') ensureTask(db, getMessage(db, messageId));
  if (draft.type === 'reply') return prepareReply(db, getMessage(db, messageId));
  return getMessage(db, messageId);
}

const awaitingCorrection = (prefix = 'm.') => `${prefix}draft IS NOT NULL AND ${prefix}review<>'excluded'`;

module.exports = { stageCorrection, commitCorrection, readCorrectionDraft, correctionTrainerUnavailable, awaitingCorrection };
