'use strict';

const { readDirectory } = require('./db');
const { isForwarded, usableMessageId } = require('./archive');
const { sendCommandReply } = require('./command-reply');
const { sheetTargets, sheetDiagnosticsReader } = require('./trainer-sheets');
const { formatDeadline } = require('./dates');
const { planPlacementPreview } = require('./trainer-sheet-data');
const { planMissingCommand, planDatesCommand } = require('./plan-missing-report');

function parsePlanPreviewRequest(message) {
  if (!usableMessageId(message?.message_id) || isForwarded(message) ||
      typeof message.text !== 'string') return null;
  const text = message.text.trim();
  if (!/^\/planpreview(?=[\s\u0085]|$)/u.test(text)) return null;
  const normalized = text.replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));
  const id = Number(normalized.match(/^\/planpreview[\t\p{Zs}]+#?([1-9]\d*)$/u)?.[1]);
  return { taskId: Number.isSafeInteger(id) ? id : null };
}

function buildPreview(db, trainers, taskId, asOf) {
  if (taskId == null) return 'اكتب الأمر في سطر واحد: /planpreview 42 لمعاينة شهر وأسبوع الخطة.';
  let targets;
  try { readDirectory(trainers); targets = sheetTargets(trainers); }
  catch { return 'تعذّر التحقّق من ربط ملفات الخطة. راجع /sync.'; }
  const info = planPlacementPreview(db, targets, taskId);
  if (!info) return 'لم أجد تكليفًا محفوظًا برابط طلب مطابق لهذا الرقم.';
  const pendingDeadline = info.hasDueDraft
    ? 'تعديل الموعد لم يُحفظ بعد؛ لا تُستخدم المسودّة لتحديد شهر الخطة.' +
      (info.hasTaskCard ? ` لمتابعة التعديل: /task ${taskId}.` : ' راجع رابط الطلب في الأرشيف.') : '';
  if (!('month' in info)) {
    const lines = [`معاينة خطة التكليف #${taskId} · شهر غير محدّد`, info.problem === 'deadline'
      ? 'الموعد المحفوظ غير صالح؛ لا يمكن تحديد شهر الخطة من تاريخ الطلب بدلًا منه.'
      : 'تاريخ الطلب ووقت التحويل غير صالحين؛ لا يمكن تحديد شهر الخطة.'];
    if (info.completed) lines.push('التكليف مكتمل؛ تبقى حالة الإنجاز محفوظة ولا يُعاد تشغيل التذكير من هذه المعاينة.');
    if (info.hasDraft) {
      lines.push('مسودّة التصحيح لم تُطبّق؛ المعاينة تعتمد السجل المحفوظ فقط.');
      lines.push(info.hasTaskCard ? `راجع مسودّة التكليف: /correction ${taskId}.`
        : `راجع مسودّات هذا المدرّب: /pending تصحيح id ${info.trainerId}.`);
    }
    if (info.hasDueDraft) lines.push('تعديل الموعد لم يُحفظ بعد؛ لا تُستخدم المسودّة لتحديد شهر الخطة.');
    if (!info.hasTaskCard) lines.push('راجع رابط الطلب في الأرشيف.');
    else if (!info.hasDraft) lines.push(`راجع البطاقة عبر /task ${taskId}.`);
    if (targets.some(target => target.trainer.id === info.trainerId)) {
      lines.push(`تكليفات هذا المدرّب مجهولة شهر الخطة: ${planDatesCommand(info.trainerId)}`);
    }
    lines.push('راجع التاريخ الأصلي دون تخمين موعد. هذه معاينة محلية لا تبدأ المزامنة.');
    return lines.join('\n');
  }
  const dates = { deadline: 'الموعد المحفوظ', original: 'تاريخ الطلب', receipt: 'وقت التحويل' };
  const sources = { explicit: 'الأسبوع مذكور في الطلب', calendar: 'الأسبوع محسوب من التاريخ', saved: 'اختيار محفوظ للربط الحالي' };
  const problems = { conflict: 'تعارض في أسابيع الطلب', unsupported: 'الأسبوع المطلوب خارج نطاق القالب',
    unreadable: 'اختيار الأسبوع المحفوظ غير قابل للقراءة', stale: 'اختيار الأسبوع المحفوظ لا يطابق الربط الحالي' };
  const basis = `بحسب ${dates[info.dateSource]}: ${info.day} (بتوقيت القدس).`;
  const lines = [info.week == null ? `معاينة خطة التكليف #${taskId} · ${info.month}`
    : `معاينة خطة التكليف #${taskId} · ${info.month} · الأسبوع ${info.week}`, basis];
  if (info.dateSource !== 'deadline') {
    lines.push('لا يوجد موعد تسليم محفوظ. هذا التاريخ لتحديد مكان التكليف في الخطة فقط ولا يفعّل تذكيرًا.');
  }
  if (info.timingUncertain) {
    lines.push('توقيت التسليم غير محسوم: يوجد ردّ تسليم مؤكّد بلا تاريخ صالح، ولم يثبت تسليم في الموعد أو قبله. تبقى حالة التكليف مكتملًا؛ يترك البوت خانة توقيت التسليم فارغة عند تحديث الخطة، ولا يعتبره متأخرًا.');
  }
  if (info.week == null) {
    lines.push(`لم يُحدَّد الأسبوع: ${problems[info.problem]}.`);
    if (info.mapped && !info.hasDraft) lines.push(`لاختيار أسبوع، أضف رقمه بعد /planweek ${taskId}.`);
  } else lines.push(sources[info.source] + '.');
  if (info.hasDraft) {
    lines.push(`المعاينة من البيانات المحفوظة فقط. راجع مسودّات تصحيح هذا المدرّب قبل اختيار أسبوع: /pending تصحيح id ${info.trainerId}`);
  }
  if (pendingDeadline) lines.push(pendingDeadline);
  if (info.source === 'saved' && info.mapped && !info.hasDraft) {
    lines.push(`لمعاينة إلغاء اختيار الأسبوع: /planweek ${taskId} clear`);
    lines.push('تعود مشكلة الأسبوع للمراجعة فقط بعد تأكيد الإلغاء.');
  }
  if (!info.mapped) {
    const otherMonthMapped = targets.some(target => target.trainer.id === info.trainerId);
    const next = otherMonthMapped
      ? ` لعرض التكليفات التي تنتظر ربط هذا الشهر: ${planMissingCommand(info.month, info.trainerId)}` : '';
    lines.push('لا يوجد ملف خطة مرتبط لهذا المدرّب والشهر.' + next);
  } else {
    lines.push(`ملف الخطة مرتبط في الإعدادات. لمعرفة نتيجة آخر مزامنة لهذا المدرّب والشهر: /sync ${info.month} id ${info.trainerId}.`);
    const target = targets.find(item => item.trainer.id === info.trainerId && item.month === info.month);
    if (target) {
      const diagnostics = sheetDiagnosticsReader(db, asOf);
      const state = diagnostics.status(target.spreadsheetId, target.trainer, target.month);
      if (state.pendingWrite) {
        lines.push(state.issue?.code === 'mapping_changed'
          ? 'لهذا الملف كتابة سابقة غير مؤكّدة؛ لا تُنسب إلى ربط الشهر الحالي.'
          : 'لهذا الملف كتابة سابقة بلا تأكيد محفوظ. لا يثبت ذلك كتابة هذا التكليف.');
      }
      if (state.issue?.code === 'status_unreadable') {
        lines.push('حالة المزامنة المحفوظة لهذا الملف غير قابلة للقراءة؛ راجع /sync والنسخة الاحتياطية قبل الاعتماد على النتيجة.');
      } else if (state.issue?.code === 'pending_marker_unreadable') {
        lines.push('علامة محاولة الكتابة المحفوظة لهذا الملف غير قابلة للقراءة؛ لا تثبت نجاحًا أو عدم إرسال. راجع /sync.');
      } else if (state.issue?.code === 'mapping_changed') {
        if (!state.pendingWrite) lines.push('تغيّر ربط هذا الملف؛ لم يُؤكّد نجاح المزامنة للربط الحالي. راجع /sync.');
      } else if (state.issue && !(state.issue.code === 'write_unconfirmed' && state.pendingWrite)) {
        lines.push('آخر فحص لهذا الملف لم يؤكّد تحديثه؛ راجع /sync للتفاصيل. لا يعني ذلك أن التكليف نفسه فشل.');
      }
      // Protection observations describe a workbook, not this particular
      // task. Keep coordinates and other task details in the scoped report.
      const protectedCells = state.protectedScores?.length || state.protectedPlanDeadlines ||
        state.stalePlanDeadlines || state.protectedPlanStatuses || state.stalePlanStatuses;
      if (protectedCells || state.unreadablePlanObservation || state.unreadableScoreObservation) {
        lines.push(state.legacyMapping
          ? 'توجد ملاحظات حماية خلايا قديمة لم يُتحقّق من ربطها الحالي؛ راجع /sync.'
          : 'توجد ملاحظات حماية خلايا في آخر سجلّ لهذا الملف؛ راجع /sync لمواقعها وحالتها. لا تُنسب إلى هذا التكليف بعينه.');
      }
      if (state.legacyMapping && state.lastSuccess) {
        lines.push('هناك نجاح سابق للملف لم يُتحقّق من مطابقته للربط الحالي؛ لا يُعدّ تأكيدًا لكتابة هذا التكليف.');
      }
      if (state.unreadableProgress) {
        lines.push('تعذّر قراءة تقدّم المزامنة المحفوظ لهذا الملف؛ لا يمكن تأكيد الكتابة.');
      }
      const file = diagnostics.retry(target.spreadsheetId), account = diagnostics.retry();
      const time = instant => formatDeadline(Math.ceil(instant / 60_000) * 60_000);
      if (account.unreadable) lines.push('تعذّر قراءة المهلة العامة المحفوظة لمزامنة Google Sheets.');
      else if (account.retryAt != null) lines.push(`مزامنة جميع ملفات Google Sheets مؤجّلة حتى نحو ${time(account.retryAt)} بتوقيت القدس، بحسب المهلة العامة المحفوظة.`);
      if (file.unreadable) lines.push('تعذّر قراءة مهلة المزامنة المحفوظة لهذا الملف.');
      else if (file.retryAt != null) lines.push(`المزامنة مؤجّلة لهذا الملف حتى نحو ${time(file.retryAt)} بتوقيت القدس، بحسب المهلة المحفوظة.`);
    }
  }
  lines.push('هذه معاينة من السجل المحلي، وليست تأكيدًا للكتابة في Google Sheets.');
  return lines.join('\n');
}

function sendPlanPreviewReply(db, trainers, message, request, send, runtime = 'n8n', clock = Date.now) {
  const key = `plan_preview_report:${message.chat.id}:${message.message_id}`;
  return sendCommandReply(db, key, send, () => runtime === 'Cloudflare'
    ? 'معاينة خطة Google Sheets متاحة في n8n فقط.'
    : buildPreview(db, trainers, request.taskId, clock()));
}

module.exports = { parsePlanPreviewRequest, sendPlanPreviewReply };
