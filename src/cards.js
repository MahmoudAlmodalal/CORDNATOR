'use strict';
const { trainerChoices, trainerLabel } = require('./trainers');
const { candidates } = require('./replies');
const { duePrompt } = require('./dates');

const { statuses, types } = require('./labels');
const local = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short',
});

function renderCard(db, m, view = {}) {
  const draft = m.draft ? JSON.parse(m.draft) : null;
  const trainer = draft ? draft.trainer_id : m.trainer_id;
  const type = draft ? draft.type : m.type;
  const link = draft ? draft.task_id : (m.task_id ?? m.candidate_id);
  const task = link == null ? null : db.prepare('SELECT * FROM tasks WHERE id=?').get(link);
  const pages = m.original_text.match(/[\s\S]{1,1500}/gu) || [''];
  const textPage = Math.min(Math.max(view.textPage || 0, 0), pages.length - 1);
  const lines = [`رسالة #${m.id} · ${types[type]}`, pages[textPage],
    'المدرب: ' + trainerLabel(db, trainer)];
  const rows = [];
  const button = (label, action, value = '') => ({
    text: label, callback_data: [m.id, m.revision, action, value].join(':'),
  });
  if (pages.length > 1) {
    lines.push(`النص · صفحة ${textPage + 1} من ${pages.length}`);
    const nav = [];
    if (textPage > 0) nav.push(button('النص السابق', 'text', String(textPage - 1)));
    if (textPage + 1 < pages.length) nav.push(button('بقية النص', 'text', String(textPage + 1)));
    rows.push(nav);
  }
  if (!trainer) {
    if (m.origin_name && !m.origin_user_id) lines.push('اسم المصدر المقترح: ' + m.origin_name);
    lines.push('حدّد المدرب المعني، أو ردّ على هذه البطاقة بوسم المدرب.');
  }
  if (task) {
    lines.push(`التكليف #${task.id}: ${task.title.slice(0, 300)}`, statuses[task.status],
      'الموعد: ' + (task.due_at ? local.format(new Date(task.due_at)) : 'غير محدد'));
    if (task.last_reply_id != null) {
      const reply = db.prepare('SELECT original_text FROM messages WHERE id=?').get(task.last_reply_id);
      if (reply) lines.push('آخر ردّ مؤكّد: ' + reply.original_text.slice(0, 300));
    }
  }
  if (draft) lines.push('راجِع التعديل ثم أكّده لتطبيقه.');
  else if (type === 'reply') lines.push(m.review === 'confirmed' ? 'تم تأكيد الربط' : 'بانتظار التأكيد');
  if (type === 'reply' && !task) lines.push('لا يوجد تكليف محدد للربط.');
  if (view.notice) lines.push(view.notice);

  const menu = view.menu || (!trainer ? 'trainers' : type === 'unknown' ? 'types' : '');
  if (menu === 'trainers' || menu === 'tasks') {
    const people = menu === 'trainers';
    const choices = people ? trainerChoices(db, view.alias) : candidates(db, trainer).filter(t => t.id !== m.id);
    const page = Math.max(0, Math.min(view.page || 0, Math.ceil(choices.length / 8) - 1));
    for (const item of choices.slice(page * 8, page * 8 + 8)) {
      rows.push([button(people ? `${item.name} (${item.id})` : `#${item.id} ${item.title.slice(0, 45)}`,
        people ? 'person' : 'target', item.id)]);
    }
    if (!choices.length) lines.push(people ? 'لم يُعثر على مدرب مطابق.' : 'لا توجد تكليفات لهذا المدرب.');
    const nav = [];
    if (page) nav.push(button('السابق', menu + 'Page', String(page - 1)));
    if ((page + 1) * 8 < choices.length) nav.push(button('التالي', menu + 'Page', String(page + 1)));
    if (nav.length) rows.push(nav);
  }
  if (menu === 'types') rows.push(['request', 'reply', 'note'].map(key => button(types[key], 'type', key)));
  if (draft) {
    if (m.type === 'request' && (type !== m.type || trainer !== m.trainer_id)) {
      lines.push('ستحتاج ردود هذا التكليف إلى تأكيد ربط جديد.');
    }
    rows.push([button(type === 'reply' && task ? 'تأكيد الربط والتعديل' : 'تأكيد التعديل', 'apply'), button('إلغاء', 'cancel')]);
  } else if (type === 'reply' && m.review !== 'confirmed' && task) {
    rows.push([button('تأكيد الربط', 'confirm', task.id)]);
  }
  if (type === 'reply' && trainer) rows.push([button('اختيار تكليف آخر', 'tasks')]);
  if (task?.due_draft && type === 'request' && !draft) {
    const prompt = duePrompt(JSON.parse(task.due_draft));
    lines.push(prompt.text);
    for (const option of prompt.options) rows.push([button(option.label, 'due', option.value)]);
  } else if (task && !task.due_at && type === 'request' && !draft) {
    rows.push([button('تحديد الموعد', 'startDue')]);
  }
  rows.push([button('تعديل المدرب', 'trainers'), button('تعديل النوع', 'types')]);
  return { text: lines.join('\n').slice(0, 4096), reply_markup: { inline_keyboard: rows } };
}

module.exports = { renderCard };
