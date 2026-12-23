'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { readDirectory, transaction } = require('./db');
const { sheetTargets } = require('./trainer-sheets');
const { planWeekConflictContext, planPlacementPreview, unresolvedPlanWeeks } = require('./trainer-sheet-data');
const { planWeekDecisionKey, inspectPlanWeekDecision } = require('./plan-week-receipt');
const { planConflictsCommand, planMissingCommand, planSyncCommand, planDatesCommand } = require('./plan-missing-report');
const { sendCommandReply } = require('./command-reply');

function confirmationCode(context, choice, current) {
  return createHash('sha256').update(JSON.stringify([
    context.binding, context.revision, choice, current ?? null,
  ])).digest('hex').slice(0, 16);
}

function unavailablePlanWeek(db, targets, taskId) {
  const local = planPlacementPreview(db, targets, taskId);
  const preview = `لمعاينة الحالة: /planpreview ${taskId}`;
  const unchanged = 'لم يُحفظ الاختيار.';
  if (!local) return `${unchanged} لا يوجد طلب محفوظ برابط مطابق. ${preview}`;
  if (!('mapped' in local)) {
    const reason = local.problem === 'deadline' ? 'الموعد المحفوظ غير صالح' : 'تاريخ الطلب ووقت التحويل غير صالحين';
    const correction = local.hasDraft
      ? ` توجد مسودّة تصحيح؛ راجع /pending تصحيح id ${local.trainerId} قبل اختيار الأسبوع.` : '';
    const next = targets.some(target => target.trainer.id === local.trainerId)
      ? `\nتكليفات هذا المدرّب مجهولة شهر الخطة: ${planDatesCommand(local.trainerId)}` : '';
    return `${unchanged} ${reason} لتحديد شهر الخطة.${correction} ${preview}${next}`;
  }
  if (local.hasDraft) {
    return `${unchanged} توجد مسودّة تصحيح لهذا التكليف. راجع /pending تصحيح id ${local.trainerId} قبل اختيار الأسبوع. ${preview}`;
  }
  if (!local.mapped) {
    const reason = `لا يوجد ملف خطة مرتبط لشهر ${local.month} لهذا المدرّب.`;
    const next = targets.some(target => target.trainer.id === local.trainerId)
      ? `\nتكليفات تنتظر ربط الملف: ${planMissingCommand(local.month, local.trainerId)}` : '';
    return `${unchanged} ${reason} ${preview}${next}`;
  }
  return `${unchanged} أسبوع الخطة الحالي محدّد محليًا ولا يحتاج إلى اختيار. ${preview}`;
}

function resolvePlanWeekCommand(db, trainers, { taskId, choice, token }) {
  if (taskId == null) return 'اكتب الأمر في سطر واحد: /planweek 42 3 لمراجعة اختيار الأسبوع الثالث، أو /planweek 42 clear لمراجعة إلغائه.';
  let targets;
  try { readDirectory(trainers); targets = sheetTargets(trainers); }
  catch { return 'إعدادات ربط Google Sheets غير صالحة. راجع /sync قبل اختيار الأسبوع.'; }
  const context = planWeekConflictContext(db, targets, taskId);
  if (!context) return unavailablePlanWeek(db, targets, taskId);
  const key = planWeekDecisionKey(taskId);
  const existing = db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const { week: current, problem } = inspectPlanWeekDecision(existing, context.binding);
  const selected = choice === 'clear' ? null : Number(choice);
  if (selected === null ? current == null : current === selected) {
    if (selected === null && problem) {
      const reason = problem === 'stale' ? 'الاختيار المحفوظ لا يطابق ربط الملف الحالي' : 'تعذّر قراءة اختيار الأسبوع المحفوظ';
      return `${reason}؛ لم يُلغَ شيء. راجع /planpreview ${taskId} قبل اختيار أسبوع للربط الحالي.`;
    }
    return selected === null ? 'لا يوجد اختيار أسبوع محفوظ لإلغائه.' : `الأسبوع ${selected} محفوظ بالفعل لهذا التكليف والشهر.`;
  }
  const code = confirmationCode(context, choice, existing);
  if (!token) {
    const name = context.trainerName.replace(/\s+/gu, ' ').trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/u, '');
    const action = selected == null ? 'إلغاء اختيار الأسبوع وإعادة تعليق الملف' : `اختيار الأسبوع ${selected}`;
    const pendingDeadline = context.hasDueDraft
      ? '\nتعديل الموعد لم يُحفظ بعد؛ هذا الاختيار يخصّ شهر الخطة المحفوظ حاليًا.' : '';
    const replacement = selected == null ? '' : problem === 'stale'
      ? '\nبعد التأكيد سيحلّ الاختيار الجديد محلّ اختيار محلي لا يطابق الربط الحالي؛ لن يغيّر الملف السابق من هذا الأمر.'
      : problem === 'unreadable'
        ? '\nبعد التأكيد سيحلّ الاختيار الجديد محلّ اختيار محلي غير قابل للقراءة؛ لن يغيّر أي ملف الآن.' : '';
    return `راجع: ${action} لخطة التكليف #${taskId} · ${name} · ${context.month}.${pendingDeadline}${replacement}\nللتأكيد أرسل: /planweek ${taskId} ${choice} ${code}\nلا يتغيّر موعد التسليم أو التذكير.`;
  }
  if (token !== code) return `لم يُحفظ الاختيار؛ انتهت صلاحية التأكيد أو تغيّر التكليف. لمراجعة وضعه الحالي: /planpreview ${taskId}`;
  // Retain a new revision even when clearing; a previously issued
  // confirmation may otherwise become valid again after an undo.
  db.prepare(`INSERT INTO settings(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, JSON.stringify({
    binding: context.binding, week: selected, version: randomBytes(8).toString('hex'),
  }));
  if (selected == null) {
    const review = planConflictsCommand(context.month, context.target.trainer.id);
    return `أُلغي اختيار أسبوع الخطة للتكليف #${taskId}. عاد التعارض للمراجعة الآن عبر ${review}؛ لم تبدأ أي كتابة في الملف.`;
  }
  const remaining = unresolvedPlanWeeks(db, context.target, 0, 1).length > 0;
  const message = `حُفظ الأسبوع ${selected} لخطة التكليف #${taskId} في شهر ${context.month} دون تغيير الموعد أو التذكير.`;
  return remaining
    ? `${message}\nبقي تعارض آخر في أسابيع هذا الملف. راجع ${planConflictsCommand(context.month, context.target.trainer.id)}.`
    : `${message}\nلا توجد تعارضات أسابيع أخرى محليًا لهذا الملف؛ الفحص المجدول يتحقّق من بقية الشروط قبل الكتابة.` +
      '\nلعرض آخر حالة محفوظة دون بدء المزامنة (قد تسبق هذا الاختيار):' +
      `\n${planSyncCommand(context.month, context.target.trainer.id)}`;
}

function sendPlanWeekReply(db, trainers, message, request, send) {
  return sendCommandReply(db, `plan_week_command:${message.chat.id}:${message.message_id}`, send,
    () => transaction(db, () => resolvePlanWeekCommand(db, trainers, request)));
}

module.exports = { sendPlanWeekReply };
