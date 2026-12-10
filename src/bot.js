'use strict';
const { archive, authorized } = require('./archive');
const { trainerChoices, identify } = require('./trainers');
const { classify, ensureTask } = require('./assignments');
const { parseDue, clarifyDue, startDue, enterDueTime } = require('./dates');
const { renderCard } = require('./cards');
const { confirmReply, prepareReply } = require('./replies');
const { stageCorrection, commitCorrection } = require('./corrections');
const { transaction } = require('./db');
const { markDirty } = require('./exports');

const byId = (db, id) => db.prepare('SELECT * FROM messages WHERE id=?').get(id);

function saveDue(db, taskId, result) {
  db.prepare('UPDATE tasks SET due_at=?, due_draft=? WHERE id=?').run(result.dueAt,
    result.draft ? JSON.stringify(result.draft) : null, taskId);
}

function resolve(db, m) {
  if (m.type === 'reply') prepareReply(db, m);
  if (m.type === 'note') db.prepare("UPDATE messages SET review=? WHERE id=?").run(m.trainer_id ? 'recorded' : 'pending', m.id);
  if (m.type === 'request' && m.trainer_id) {
    ensureTask(db, m);
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(m.id);
    if (!task.due_at && !task.due_draft) saveDue(db, m.id, parseDue(m.original_text, m.original_at || m.received_at));
  }
}

function change(db, m, field, value) {
  if (m.draft || m.task_id != null || (m.type === 'reply' && m.candidate_id != null)) {
    stageCorrection(db, m.id, { [field]: value });
  } else {
    const column = field === 'type' ? 'type' : 'trainer_id';
    db.prepare(`UPDATE messages SET ${column}=? WHERE id=?`).run(value, m.id);
    resolve(db, byId(db, m.id));
  }
}

function act(db, m, action, value, now) {
  const view = m.card_view ? JSON.parse(m.card_view) : {};
  if (action === 'text') return { ...view, textPage: Number(value) || 0 };
  if (action === 'trainersPage' || action === 'tasksPage') return { ...view, page: Number(value) || 0 };
  if (['trainers', 'tasks', 'types'].includes(action)) return { menu: action, page: Number(value) || 0 };
  switch (action) {
    case 'person':
      if (db.prepare('SELECT 1 FROM trainers WHERE id=? AND active=1').get(value)) change(db, m, 'trainer_id', value);
      break;
    case 'type':
      if (['request', 'reply', 'note'].includes(value)) change(db, m, 'type', value);
      break;
    case 'target':
      stageCorrection(db, m.id, { task_id: Number(value) });
      break;
    case 'apply':
      if (m.draft) resolve(db, commitCorrection(db, m.id));
      break;
    case 'cancel':
      db.prepare('UPDATE messages SET draft=NULL WHERE id=?').run(m.id);
      break;
    case 'confirm':
      if (!m.draft && m.review !== 'confirmed' && m.candidate_id === Number(value)) confirmReply(db, m.id, Number(value));
      break;
    case 'startDue':
      if (m.type === 'request' && m.task_id === m.id && !m.draft) {
        const task = db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=?').get(m.id);
        if (task && !task.due_at && !task.due_draft) saveDue(db, m.id, startDue(now.toISOString()));
      }
      break;
    case 'due': {
      const task = db.prepare('SELECT due_draft FROM tasks WHERE id=?').get(m.id);
      if (m.type === 'request' && !m.draft && task?.due_draft) saveDue(db, m.id, clarifyDue(JSON.parse(task.due_draft), value));
      break;
    }
    default: return {};
  }
  markDirty(db);
  return {};
}

function queueCard(db, id, view = {}) {
  db.prepare('UPDATE messages SET revision=revision+1, pending_view=? WHERE id=?').run(JSON.stringify(view), id);
  return id;
}

function route(db, update, config, now) {
  const query = update.callback_query;
  if (query) {
    const m = db.prepare('SELECT * FROM messages WHERE card_id=?').get(query.message.message_id);
    const [id, rev, action, value] = String(query.data).split(':');
    if (!m || String(m.id) !== id || String(m.revision) !== rev) return;
    return queueCard(db, m.id, act(db, m, action, value, now));
  }
  const message = update.message;
  if (!message.forward_origin && typeof message.text === 'string' && message.reply_to_message) {
    const m = db.prepare('SELECT * FROM messages WHERE card_id=?').get(message.reply_to_message.message_id);
    if (!m) return;
    const hashtag = /^#\S/u.test(message.text);
    let due;
    if (!hashtag && m.type === 'request' && !m.draft) {
      const task = db.prepare('SELECT due_draft FROM tasks WHERE id=?').get(m.id);
      if (task?.due_draft) due = enterDueTime(JSON.parse(task.due_draft), message.text);
    }
    if (!due && !hashtag) return;
    const prefix = hashtag ? 'hashtag:' : 'card_reply:';
    const applied = db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'1')")
      .run(prefix + message.chat.id + ':' + message.message_id);
    if (!applied.changes) return;
    if (due) {
      saveDue(db, m.id, due);
      markDirty(db);
      return queueCard(db, m.id);
    }
    const matches = trainerChoices(db, message.text);
    if (matches.length !== 1) return queueCard(db, m.id, { menu: 'trainers', alias: message.text });
    change(db, m, 'trainer_id', matches[0].id);
    markDirty(db);
    return queueCard(db, m.id);
  }
  const m = archive(db, message);
  if (!m) return;
  if (m.revision > 0) return m.pending_view != null ? m.id : undefined;
  db.prepare('UPDATE messages SET type=?, trainer_id=? WHERE id=?')
    .run(classify(m.original_text), identify(db, m, config), m.id);
  resolve(db, byId(db, m.id));
  markDirty(db);
  return queueCard(db, m.id);
}

async function deliverCard(db, api, id) {
  const m = byId(db, id);
  if (m.pending_view == null) return;
  const card = renderCard(db, m, JSON.parse(m.pending_view));
  const cardId = await api.card(m.card_id, card);
  db.prepare('UPDATE messages SET card_id=?, card_view=pending_view, pending_view=NULL WHERE id=? AND revision=?')
    .run(cardId, id, m.revision);
}

async function handleUpdate(db, update, config, api, now = new Date()) {
  if (!authorized(update, config)) return false;
  const id = transaction(db, () => route(db, update, config, now));
  if (update.callback_query) await api.answer(update.callback_query.id);
  if (id != null) await deliverCard(db, api, id);
  return true;
}

module.exports = { handleUpdate, deliverCard };
