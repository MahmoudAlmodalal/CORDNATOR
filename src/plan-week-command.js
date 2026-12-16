'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { readDirectory, transaction } = require('./db');
const { sheetTargets } = require('./trainer-sheets');
const { planWeekConflictContext, planWeekDecisionKey, readPlanWeekDecision } = require('./trainer-sheet-data');
const { sendCommandReply } = require('./command-reply');

function parsePlanWeekCommand(message) {
  if (!Number.isSafeInteger(message?.message_id) || message.forward_origin || typeof message.text !== 'string') return null;
  const input = message.text.trim().replace(/[٠-٩۰-۹]/gu, n => String(n.charCodeAt(0) & 15));
  if (!/^\/planweek(?:\s|$)/u.test(input)) return null;
  const match = /^\/planweek\s+#?([1-9]\d*)\s+([1-4]|clear)(?:\s+([a-f0-9]{16}))?$/u.exec(input);
  const taskId = Number(match?.[1]);
  return Number.isSafeInteger(taskId) ? { taskId, choice: match[2], token: match[3] } : { taskId: null };
}

function confirmationCode(context, choice, current) {
  return createHash('sha256').update(JSON.stringify([
    context.binding, context.revision, choice, current ?? null,
  ])).digest('hex').slice(0, 16);
}

function resolvePlanWeekCommand(db, trainers, { taskId, choice, token }) {
  if (taskId == null) return 'أرسل /planweek 42 3 لمراجعة اختيار الأسبوع الثالث، أو /planweek 42 clear لمراجعة إلغائه.';
  let targets;
  try { readDirectory(trainers); targets = sheetTargets(trainers); }
  catch { return 'إعدادات ربط Google Sheets غير صالحة. راجع /sync قبل اختيار الأسبوع.'; }
  const context = planWeekConflictContext(db, targets, taskId);
  if (!context) return 'لا يوجد تكليف متعارض مربوط بملف شهر صالح لهذا الرقم. راجع /task مع رقم التكليف.';
  const key = planWeekDecisionKey(taskId);
  const existing = db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const current = readPlanWeekDecision(existing, context.binding);
  const selected = choice === 'clear' ? null : Number(choice);
  if (selected === null ? current == null : current === selected) {
    return selected === null ? 'لا يوجد اختيار أسبوع محفوظ لإلغائه.' : `الأسبوع ${selected} محفوظ بالفعل لهذا التكليف والشهر.`;
  }
  const code = confirmationCode(context, choice, existing);
  if (!token) {
    const name = context.trainerName.replace(/\s+/gu, ' ').trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/u, '');
    const action = selected == null ? 'إلغاء اختيار الأسبوع وإعادة تعليق الملف' : `اختيار الأسبوع ${selected}`;
    return `راجع: ${action} لخطة التكليف #${taskId} · ${name} · ${context.month}.\nللتأكيد أرسل: /planweek ${taskId} ${choice} ${code}\nلا يتغيّر موعد التسليم أو التذكير.`;
  }
  if (token !== code) return 'لم يُحفظ الاختيار؛ انتهت صلاحية التأكيد أو تغيّر التكليف. أرسل أمر الاختيار من جديد للمراجعة.';
  // Retain a new revision even when clearing; a previously issued
  // confirmation may otherwise become valid again after an undo.
  db.prepare(`INSERT INTO settings(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, JSON.stringify({
    binding: context.binding, week: selected, version: randomBytes(8).toString('hex'),
  }));
  if (selected == null) return 'أُلغي اختيار أسبوع الخطة؛ يعود التعارض إلى تقرير المزامنة عند الفحص التالي.';
  return `حُفظ الأسبوع ${selected} لخطة التكليف #${taskId} في شهر ${context.month}. سيُستخدم في المزامنة التالية دون تغيير الموعد أو التذكير.`;
}

function sendPlanWeekReply(db, trainers, message, request, send) {
  return sendCommandReply(db, `plan_week_command:${message.chat.id}:${message.message_id}`, send,
    () => transaction(db, () => resolvePlanWeekCommand(db, trainers, request)));
}

module.exports = { parsePlanWeekCommand, sendPlanWeekReply };
