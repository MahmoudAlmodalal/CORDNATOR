'use strict';

const { formatDeadline, validCalendarMonth } = require('./dates');
const { sheetTargets, sheetDiagnosticsReader, UnsupportedSubjectRoutingError, DuplicateSheetMappingError, InvalidSheetMappingError } = require('./trainer-sheets');
const { exportStatus } = require('./exports');
const { readDestinationBinding, expectedDestinationStatus } = require('./onedrive-destination');
const { readTelegramArchiveReceipt } = require('./export-receipts');
const { inconsistentCardCount, invalidSavedCardIdCount } = require('./card-delivery-status');
const { sendCommandReply } = require('./command-reply');
const { telegramRetryAt, telegramRetryDelayUnreadable } = require('./telegram-delivery');
const { dueReminderCount, unreadableReminderReceiptCount, unconfirmedReminderCount } = require('./reminders');
const { summaryDeliveryStatus, deadlineDecisionStatus, pendingCardCounts, newCardView, updateCardView, invalidCardView, inconsistentCardView, heldCardView, blockedCardCommand, blockedCardHeading, unconfirmedCardCommand, unassignedCardCommand, groupedKpiCommand,
  reminderReceiptCommand, unconfirmedReminderCommand, needsDeadlineCount, needsDeadlineCommand, invalidDeadlineCount, invalidDeadlineCommand, damagedDraftCommand,
  brokenRequestLinksCommand, brokenRequestLinkCount, brokenRequestReviewCommand, unassignedIntakeCommand, blockedCorrectionCommand, zoneDecisionCommand, deliveryConflictCommand } = require('./summary');
const { scheduledCheckTimestamp, scheduledExecutionStart, scheduledResult } = require('./schedule-status');
const { readDirectory, TrainerDisplayNameError } = require('./db');
const { parseTrainerScope, trainersMatchingAlias, oneLineTrainerName } = require('./trainers');
const { awaitingIntake, isForwarded, brokenRequestCardLink } = require('./archive');
const { awaitingReview } = require('./replies');
const { awaitingCorrection } = require('./corrections');
const { kpiLabels, unlinkedKpiGroups, unlinkedPlanMonths, unresolvedPlanWeeks, planPlacementPreview, currentPlanDate, currentKpiDate, unplacedKpiReviewSample, unplacedKpiPage, planDateStats, completionTimingUncertaintySummary, archivedKpiHoldContext, groupedKpiIds } = require('./trainer-sheet-data');
const { planMissingCommand, planConflictsCommand, kpiMissingCommand, kpiUnplacedCommand, planDatesCommand, planTimingCommand } = require('./plan-missing-report');
const { kpiHoldRecordStatus, kpiHoldRecordWarning, activeKpiHoldReceipts } = require('./kpi-hold-receipt');

function parseSyncRequest(message) {
  if (!Number.isSafeInteger(message?.message_id) || isForwarded(message) || typeof message.text !== 'string') return null;
  const input = message.text.trim();
  if (input === '/sync') return { month: '' };
  if (/^\/sync(?=[\s\u0085])/u.test(input) && /[\r\n\v\f\u0085\u2028\u2029]/u.test(input)) {
    return { month: null, splitLine: true };
  }
  const argument = input.match(/^\/sync\s+([\s\S]+)$/u)?.[1];
  if (argument == null) return null;
  return parseReportScope(argument);
}

function parseReportScope(argument) {
  if (!argument) return { month: '' };
  const scope = parseTrainerScope(argument);
  if (scope) return { month: '', ...scope };
  const [, monthPart, filter] = argument.match(/^(\S+)(?:\s+([\s\S]+))?$/u) ?? [];
  const month = monthPart?.replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));
  const scoped = filter == null ? null : parseTrainerScope(filter);
  return validCalendarMonth(month) && (filter == null || scoped)
    ? { month, ...scoped } : { month: null };
}

function parseKpiHoldsRequest(message) {
  if (!Number.isSafeInteger(message?.message_id) || isForwarded(message) || typeof message.text !== 'string') return null;
  const input = message.text.trim();
  if (!/^\/kpiholds(?=[\s\u0085]|$)/u.test(input)) return null;
  if (/[\r\n\v\f\u0085\u2028\u2029]/u.test(input)) return { month: null, splitLine: true };
  const argument = input.slice('/kpiholds'.length).trim();
  const position = argument.match(/(?:^|\s)قبل\s+([0-9٠-٩۰-۹]+)$/u);
  if (!position && /(?:^|\s)قبل(?=\s|$)/u.test(argument)) return { month: null };
  const before = position ? Number(position[1].replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15))) : null;
  const scope = position ? argument.slice(0, position.index).trim() : argument;
  if ((position && (!Number.isSafeInteger(before) || before <= 0)) || /(?:^|\s)قبل(?=\s|$)/u.test(scope)) return { month: null };
  return { ...parseReportScope(scope), before };
}

function describeIssue(issue) {
  const week = [1, 2, 3, 4].includes(issue.week) ? `، تبويب «الأسبوع ${issue.week}»` : '';
  const cell = typeof issue.cell === 'string' && /^[A-F][1-9]\d{0,6}$/u.test(issue.cell) ? ` في ${issue.cell}` : '';
  const other = typeof issue.otherCell === 'string' && /^B[1-9]\d{0,6}$/u.test(issue.otherCell) ? ` و${issue.otherCell}` : '';
  const status = Number.isInteger(issue.status) && issue.status >= 400 && issue.status <= 599 ? ` (HTTP ${issue.status})` : '';
  switch (issue.code) {
    case 'missing_formula': return `صيغة مفقودة${cell}${week}`;
    case 'kpi_marker_outside_criterion': return `علامة ربط محفوظة خارج خلايا معيار التقييم المتوقعة${week}${cell ? '؛ راجع الصف عند' + cell : ''}. لم تُكتب تغييرات؛ راجع موضع الخلية دون حذف الملاحظات`;
    case 'kpi_row_link': return `خلية مرتبطة بمعيار مختلف${cell}${week}؛ راجع عنوان الصف وموقع الخلية`;
    case 'duplicate_criterion': return `معيار مكرّر${cell}${week}`;
    case 'criteria_count': {
      const ids = Array.isArray(issue.missingCriteria) ? issue.missingCriteria.slice(0, kpiLabels.length) : [];
      const labels = [...new Set(ids.filter(Number.isInteger).map(id => kpiLabels[id]).filter(Boolean))];
      const missing = labels.slice(0, 3).map(label => `«${label}»`).join('، ');
      const more = labels.length > 3 ? ` و${labels.length - 3} أخرى` : '';
      return `تحقّق من وجود المعايير التسعة في العمود A${week}${missing ? `؛ المعايير الناقصة: ${missing}${more}` : ''}`;
    }
    case 'sheet_merge_invalid': return `تعذّر التحقّق من بيانات الخلايا المدمجة في ${week ? `تبويب «الأسبوع ${issue.week}»` : 'تبويب خطة المهام'}؛ لم تُكتب تغييرات`;
    case 'sheet_merge_conflict': return `دمج خلايا يتعارض مع منطقة الكتابة أو إدراج الصفوف في ${week ? `تبويب «الأسبوع ${issue.week}»` : 'تبويب خطة المهام'}${cell}؛ لم تُكتب تغييرات. راجع الدمج دون حذف المحتوى`;
    case 'sheet_grid_dimensions': return `أبعاد ${week ? `تبويب «الأسبوع ${issue.week}»` : 'تبويب خطة المهام'} غير صالحة أو لا تطابق البيانات المقروءة؛ لم تُكتب تغييرات. تحقّق من عدد الصفوف والأعمدة`;
    case 'sheet_marker_key_invalid': return `مفتاح علامة ربط غير صالح في ${week ? `تبويب «الأسبوع ${issue.week}»` : 'تبويب خطة المهام'}${cell ? '؛ راجع الصف عند' + cell : ''}. لم تُكتب تغييرات؛ راجع الربط دون حذف الملاحظات`;
    case 'sheet_grid_shape': return `تعذّر قراءة بنية الصفوف أو الخلايا في ${week ? `تبويب «الأسبوع ${issue.week}»` : 'تبويب خطة المهام'}؛ لم تُكتب تغييرات. أعد التحقّق من قراءة الملف كاملة`;
    case 'sheet_grid_origin': return `تعذّر التحقّق من بداية بيانات ${week ? `تبويب «الأسبوع ${issue.week}»` : 'تبويب خطة المهام'} من A1؛ لم تُكتب تغييرات. أعد التحقّق من قراءة الملف كاملة`;
    case 'sheet_id_invalid': return 'معرّف تبويب غير صالح في قراءة الملف؛ لم تُكتب تغييرات. تحقّق من سلامة قراءة Google Sheets';
    case 'sheet_id_duplicate': return 'معرّف تبويب مكرّر في قراءة الملف؛ لم تُكتب تغييرات. تحقّق من سلامة قراءة Google Sheets';
    case 'duplicate_sheet_tab': return `أكثر من تبويب يطابق ${week ? `«الأسبوع ${issue.week}»` : 'خطة المهام'}؛ أعد تسمية التبويب الزائد إن كان نسخة أرشيفية`;
    case 'kpi_tab_missing': return week ? `تبويب «الأسبوع ${issue.week}» غير موجود؛ راجع اسم تبويب التقييم`
      : 'تبويب تقييم أسبوعي غير موجود؛ راجع أسماء تبويبات التقييم';
    case 'kpi_period_mismatch': return `الفترة في B5 لا تطابق الشهر المرتبط${week}؛ اكتب «الشهر - السنة»`;
    case 'kpi_period': return `راجع اسم تبويب التقييم والفترة في B5 بصيغة «الشهر - السنة»${week}`;
    case 'plan_tab_missing': return 'تبويب خطة المهام غير موجود لهذا الشهر؛ راجع اسم التبويب ورقم الشهر';
    case 'plan_trainer_name': return 'اسم المدرب في B2 لا يطابق دليل المدربين؛ راجع خلية الاسم في تبويب الخطة';
    case 'plan_header': return 'راجع اسم تبويب الخطة واسم المدرب في B2';
    case 'plan_section_space': return `لا يوجد صف صالح للتكليفات في قسم الخطة${week ? ` «الأسبوع ${issue.week}»` : ''}؛ لم تُكتب تغييرات. استعد صفوف التكليفات والفاصل قبل الإدراج`;
    case 'plan_header_column_mismatch': return `عنوان عمود معروف في غير موضعه في خطة المهام${[1,2,3,4].includes(issue.week) ? `، قسم «الأسبوع ${issue.week}»` : ''}${cell}؛ لم تُكتب تغييرات. راجع ترتيب C للموعد وD للحالة وE لملاحظات المشرف`;
    case 'plan_section_heading_calculated': return `عنوان أسبوع محسوب أو غير متّسق في خطة المهام${cell}؛ لم تُكتب تغييرات. راجع حدود القسم دون حذف المعادلات أو تخمين الأسبوع`;
    case 'plan_section_week_unsupported': return `عنوان أسبوع خارج نطاق أو صيغة قالب الخطة (1–4)${cell}؛ لم تُكتب تغييرات. راجع القسم الإضافي دون حذف المحتوى أو تخمين الأسبوع`;
    case 'plan_section_heading_invalid': return `عنوان أسبوع في خطة المهام دون رؤوس أعمدة صحيحة${[1,2,3,4].includes(issue.week) ? ` «الأسبوع ${issue.week}»` : ''}${cell}؛ لم تُكتب تغييرات. راجع العنوان والصف التالي: A لنوع المهمة وB للمطلوب بالتحديد`;
    case 'plan_sections': return 'راجع ترتيب أقسام الأسابيع الأربعة وعناوينها في الخطة';
    case 'plan_kpi_marker': return `علامة تقييم محفوظة في تبويب خطة المهام${cell ? '؛ راجع الصف عند' + cell : ''}. لم تُكتب تغييرات؛ راجع موضع الخلية في تبويب التقييم دون حذف الملاحظات`;
    case 'plan_marker_outside_section': return `ارتباط تكليف محفوظ خارج صفوف الخطة المتوقعة${cell ? '؛ راجع الصف عند' + cell : ''}. لم تُكتب تغييرات؛ راجع موضع الصف دون حذف الملاحظات`;
    case 'plan_move_protected_marker': return `تعذّر نقل تكليف بين أسابيع خطة المهام؛ علامة الربط القديمة محمية${[1,2,3,4].includes(issue.week) ? ` في قسم «الأسبوع ${issue.week}»` : ''}${cell}. لم تُكتب تغييرات؛ راجع الربط الأصلي دون حذف الملاحظات`;
    case 'plan_row_duplicate': return `نفس التكليف مرتبط بصفّين في خطة المهام${cell}${other}؛ راجع ملاحظات الربط`;
    case 'plan_row_mixed': return `أكثر من تكليف مرتبط بصف واحد في خطة المهام${cell}؛ راجع ملاحظات الربط`;
    case 'record_link': return Number.isSafeInteger(issue.taskId) && issue.taskId > 0
      ? `رابط رسالة التكليف #${issue.taskId} غير صالح؛ راجع الطلب الأصلي قبل إعادة المزامنة`
      : 'رابط طلب محفوظ غير صالح؛ راجع سجل التكليفات قبل إعادة المزامنة';
    case 'plan_week_conflict': {
      if (!Number.isSafeInteger(issue.taskId) || issue.taskId <= 0) return 'تعارض في أسابيع خطة المهام؛ لم يُحدَّث الملف';
      const task = `#${issue.taskId}`;
      const problem = issue.decisionProblem === 'unreadable' ? 'غير قابل للقراءة'
        : issue.decisionProblem === 'stale' ? 'لا يطابق الربط الحالي' : '';
      return problem
        ? `اختيار الأسبوع المحفوظ للتكليف ${task} ${problem}؛ لم يُحدَّث الملف. راجع البطاقة عبر /task ${issue.taskId} ثم اختر الأسبوع عبر /planweek`
        : issue.unsupportedWeek === true
          ? `أسبوع خطة التكليف ${task} خارج نطاق القالب (1–4)؛ لم يُحدَّث الملف. راجع /task ${issue.taskId} واختر الأسبوع عبر /planweek`
          : `تعارض في أسبوع خطة التكليف ${task}؛ لم يُحدَّث الملف. راجع البطاقة عبر /task ${issue.taskId}`;
    }
    case 'record_date': return Number.isSafeInteger(issue.taskId) && issue.taskId > 0
      ? 'تاريخ غير صالح للتكليف'
      : Number.isSafeInteger(issue.noteId) && issue.noteId > 0
        ? `تاريخ غير صالح في ملاحظة تقييم #${issue.noteId}؛ راجع عمود «رقم الرسالة في البوت» في أرشيف المدرب؛ إعادة التحويل لا تصلح تاريخ الرسالة القديمة`
        : 'تاريخ غير صالح في ملاحظة تقييم؛ راجع أرشيف المدرب';
    case 'mapping_changed': return 'تغيّر ربط الملف؛ لم يُؤكّد نجاح المزامنة للربط الحالي';
    case 'pending_marker_unreadable': return 'علامة محاولة الكتابة المحفوظة غير قابلة للقراءة؛ لا تثبت نجاحًا أو عدم إرسال. راجع النسخة الاحتياطية والملف قبل الاعتماد على النتيجة؛ لا تُحذف صفوف بلا دليل مستقل';
    case 'status_unreadable': return 'حالة المزامنة المحفوظة غير قابلة للقراءة؛ راجع النسخة الاحتياطية والملف إذا فُقد التقدّم. يبقى التنبيه حتى تحقّق مستقل';
    case 'access':
      if (issue.status === 401) return `رفض Google الاعتماد؛ أعد ربط اعتماد Google Sheets OAuth2 في عقدتَي n8n${status}`;
      if (issue.operation === 'read') return `تعذّرت قراءة الملف؛ راجع مشاركة الملف مع حساب Google المتصل${status}`;
      if (issue.operation === 'write') return `تعذّرت الكتابة بعد قراءة الملف؛ راجع صلاحية تعديل الملف لحساب Google المتصل${status}`;
      return `راجع اعتماد Google وصلاحية تعديل الملف${status}`;
    case 'not_found': return `راجع معرّف ملف Google Sheets وصلاحية الوصول إليه${status}`;
    case 'write_unconfirmed': return 'لم يصل تأكيد الكتابة؛ سيُعاد التحقّق من الملف قبل تكرارها';
    case 'read_identity_unverified': return 'تعذّر التحقّق من هوية الملف المقروء؛ لم تُكتب تغييرات';
    case 'rate_limit': return `بلغت المزامنة حدّ الطلبات، وستُعاد المحاولة ضمن الجدولة${status}`;
    default: return issue.status === 503 ? `الملف غير متاح مؤقّتًا${status}`
      : `تعذّرت المزامنة${status}. راجع الاتصال إن استمر العطل`;
  }
}

function telegramExcelDownloadHint(db, asOf) {
  const wait = telegramRetryAt(db, asOf) ? ' بعد انتهاء مهلة Telegram'
    : telegramRetryDelayUnreadable(db) ? ' بعد التحقّق من حالة الإرسال في Telegram' : '';
  return `لطلب ملفّي Excel الحاليّين في محادثة Telegram الخاصة${wait}: /export`;
}

function oneDriveStatusText(db, asOf, configured, telegramExportAvailable, missing, expected) {
  const { pending, pendingUnreadable, archiveUploaded, archiveMatchesEarlier, archiveNeedsRefresh, archiveReceiptUnreadable,
    lastSuccess, lastSuccessUnreadable, issue, issueUnreadable, destinationIssue, destinationLookupStatus,
    destinationBindingUnreadable, destinationBindingConflict, destinationBindingOrphaned, destinationBindingLegacy, lastDestinationTimeMissing, legacySuccessUnbound, retryAt, retryDelayUnreadable } = exportStatus(db, asOf);
  const waiting = configured && pending && !pendingUnreadable ? '؛ لا يشمل الرفع المعلّق' : '';
  const lines = ['OneDrive (بتوقيت القدس)', lastSuccess != null
    ? `آخر رفع مؤكّد للملفّين: ${formatDeadline(lastSuccess)}${waiting}`
    : lastSuccessUnreadable ? 'وقت آخر رفع محفوظ غير صالح؛ سيظهر الوقت بعد رفع ناجح.' : 'لا يوجد رفع مؤكّد للملفّين بعد'];
  if (destinationBindingConflict) {
    lines.push('وجهة رفع OneDrive المعلّقة تتعارض مع وجهة آخر رفع مؤكّد. أُوقف الرفع؛ راجع الوجهة الأصلية.');
  } else if (destinationBindingUnreadable) {
    lines.push('تعذّر قراءة وجهة الرفع المحفوظة في OneDrive. لن يُستأنف الرفع قبل مراجعة الوجهة الأصلية.');
  } else if (destinationBindingLegacy) {
    lines.push(archiveReceiptUnreadable
      ? 'وجهة محاولة الرفع السابقة غير محفوظة؛ أُوقف الرفع.'
      : 'وجهة محاولة الرفع السابقة غير محفوظة. أُوقف رفع الملفّين إلى حين مراجعة المجلد والمحاولة السابقة؛ لا يكفي ربط الحساب الحالي أو إعداد الوجهة المتوقّعة.');
  } else if (destinationBindingOrphaned) {
    lines.push('يوجد سجلّ وجهة OneDrive محفوظ دون رفع معلّق. راجع المجلد الأصلي قبل محاولة رفع جديدة.');
  }
  if (lastDestinationTimeMissing) {
    lines.push('وجهة آخر رفع في OneDrive محفوظة لكن وقت تأكيد الرفع غير موجود. تبقى الوجهة مثبتة؛ راجع وقت المحاولة السابقة.');
  }
  const expectedStatus = expectedDestinationStatus(readDestinationBinding(db.prepare('SELECT value FROM settings WHERE key=?')), expected);
  if (legacySuccessUnbound) {
    lines.push(expectedStatus === 'awaiting'
      ? 'وقت آخر رفع قديم لا يثبت هوية وجهة OneDrive. الإعداد محدّد؛ ينتظر التحقّق من المجلد عبر OneDrive قبل الرفع.'
      : 'وقت آخر رفع قديم لا يثبت هوية وجهة OneDrive. قبل الرفع، تحقّق من الحساب والمجلد الأصلي واضبط ONEDRIVE_EXPECTED_DRIVE_ID وONEDRIVE_EXPECTED_FOLDER_ID.');
  }
  if (expectedStatus === 'invalid') {
    lines.push('إعداد وجهة OneDrive المتوقّعة غير مكتمل أو غير صالح؛ لن يبدأ الرفع. راجع ONEDRIVE_EXPECTED_DRIVE_ID وONEDRIVE_EXPECTED_FOLDER_ID.');
  } else if (expectedStatus === 'mismatch') {
    lines.push('إعداد وجهة OneDrive المتوقّعة يتعارض مع الوجهة المحفوظة؛ لن يبدأ الرفع. راجع الحساب والمجلد الأصلي.');
  } else if (expectedStatus === 'matched') {
    lines.push('إعداد الوجهة المتوقّعة يطابق الوجهة المحفوظة محليًا؛ لا يثبت ذلك اتصال الحساب الحالي بـOneDrive.');
  } else if (expectedStatus === 'awaiting' && !legacySuccessUnbound) {
    lines.push('إعداد وجهة OneDrive المتوقّعة محدّد؛ لم تُحفظ وجهة مؤكّدة بعد. سيُتحقّق من الحساب والمجلد قبل الرفع.');
  }
  if (!configured) {
    const disabled = 'الرفع إلى OneDrive غير مفعّل في نسخة Cloudflare.';
    lines.push(telegramExportAvailable ? `${disabled} ${telegramExcelDownloadHint(db, asOf)}.` : disabled);
    if (missing.length) lines.push(`إعداد OneDrive غير مكتمل. راجع الحقول الناقصة: ${missing.join('، ')}.`);
    // Do not show a routine local queue as a previously started transfer.
    if (pendingUnreadable) {
      lines.push('تعذّر قراءة سجلّ انتظار الرفع؛ تفعيل OneDrive لا يصلح السجلّ. راجع سجلّ التشغيل أو نسخة احتياطية موثوقة.');
    } else if (archiveUploaded || archiveNeedsRefresh) {
      lines.push('تأكّد رفع الأرشيف في محاولة سابقة. الرفع المعلّق لن يُستأنف ما دام OneDrive غير مفعّل.');
    } else if (pending) {
      lines.push('يوجد رفع محفوظ محليًا؛ لن يبدأ ما دام OneDrive غير مفعّل.');
    }
    if (pending && !pendingUnreadable) {
      if (archiveReceiptUnreadable) lines.push('تأكيد رفع الأرشيف المحفوظ غير صالح؛ لا يُعتمد عليه لتخطّي رفع الأرشيف.');
      if (issueUnreadable) lines.push('تعذّر قراءة نتيجة محاولة الرفع المحفوظة في OneDrive. الطلب ما زال معلّقًا؛ راجع السجلّ قبل تفعيل الرفع.');
      if (retryDelayUnreadable) {
        lines.push('تعذّر قراءة مهلة إعادة الرفع؛ سيبقى الرفع متوقّفًا بعد تفعيل OneDrive ما دامت المهلة غير مقروءة.');
      }
    }
    return lines.join('\n');
  }
  if (pendingUnreadable) lines.push('تعذّر قراءة سجلّ انتظار الرفع في OneDrive؛ أُوقف الرفع التلقائي. راجع سجلّ التشغيل والنسخة الاحتياطية.');
  else if (pending) {
    const legacyHold = destinationBindingLegacy ? '؛ التأكيد يخصّ محاولة بلا وجهة محفوظة، فلا يمكن استئناف الرفع تلقائيًا.' : '';
    if (archiveUploaded && destinationIssue === 'changed') {
      lines.push('تأكيد الأرشيف يخصّ الوجهة الأصلية فقط؛ ملف المتابعة معلّق.');
    } else if (archiveUploaded && destinationBindingUnreadable) {
      lines.push('تأكيد الأرشيف يخصّ محاولة سابقة؛ ملف المتابعة معلّق.');
    } else if (archiveMatchesEarlier) lines.push('الأرشيف المرفوع مطابق؛ ملف المتابعة بانتظار الرفع' + (legacyHold || '.'));
    else if (archiveUploaded) lines.push('رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع' + (legacyHold || '.'));
    else {
      lines.push('ملفّا الأرشيف والمتابعة بانتظار الرفع.');
      if (archiveNeedsRefresh) lines.push('تغيّر الأرشيف المحلي بعد آخر رفع مؤكّد للأرشيف.');
    }
  }
  if (archiveReceiptUnreadable) lines.push('تأكيد رفع الأرشيف المحفوظ غير صالح؛ لا يُعتمد عليه لتخطّي رفع الأرشيف.');
  if (issueUnreadable) lines.push('تعذّر قراءة نتيجة محاولة الرفع المحفوظة في OneDrive. الطلب ما زال بانتظار الرفع؛ راجع الحالة بعد الفحص التالي.');
  if (destinationIssue && (!destinationBindingUnreadable || destinationIssue === 'changed')) {
    if (destinationIssue === 'changed') lines.push('تغيّر حساب OneDrive أو مجلد الرفع منذ محاولة سابقة. أُوقف رفع الملفّين؛ أعد ربط الوجهة الأصلية لمتابعة المحاولة.');
    else if (destinationIssue === 'legacy' && !destinationBindingLegacy) lines.push('في المحاولة السابقة: وجهة محاولة الرفع السابقة غير محفوظة. أُوقف رفع الملفّين إلى حين مراجعة المجلد والمحاولة السابقة.');
    else if (destinationIssue === 'legacy') { /* Current local warning is already shown. */ }
    else if (destinationIssue === 'legacy_success' && expectedStatus !== 'awaiting') lines.push('أُوقف الرفع في المحاولة السابقة حتى تُحدَّد وجهة الرفع القديمة صراحةً.');
    else if (destinationIssue === 'legacy_success') { /* Current configuration awaits verification. */ }
    else if (destinationIssue === 'expected_invalid' && expectedStatus !== 'invalid') lines.push('إعداد وجهة OneDrive المتوقّعة لم يكن صالحًا في المحاولة السابقة. سيُعاد التحقّق قبل الرفع.');
    else if (destinationIssue === 'expected_invalid') { /* Current warning is already shown. */ }
    else if (destinationIssue === 'expected_mismatch' && expectedStatus !== 'mismatch') lines.push('في المحاولة السابقة: وجهة OneDrive المتوقّعة لا تطابق الوجهة المقروءة أو المحفوظة. لم يبدأ رفع أي ملف؛ راجع الحساب والمجلد الأصلي.');
    else if (destinationIssue === 'expected_mismatch') { /* Current warning is already shown. */ }
    else if (destinationLookupStatus === 429 || destinationLookupStatus === 503) {
      const detail = destinationLookupStatus === 429 ? 'بلغ حدّ الطلبات' : 'تعذّر مؤقّتًا';
      lines.push(`فحص مجلد OneDrive ${detail}؛ لم يبدأ رفع أي ملف (HTTP ${destinationLookupStatus}).`);
    } else if (destinationLookupStatus === 401 || destinationLookupStatus === 403) {
      lines.push(`تعذّر فحص مجلد OneDrive؛ لم يبدأ رفع أي ملف. راجع صلاحية الحساب لقراءة المجلد (HTTP ${destinationLookupStatus}).`);
    } else if (destinationLookupStatus === 404) {
      lines.push('لم يُعثر على مجلد «متابعة المدربين» في OneDrive؛ لم يبدأ رفع أي ملف (HTTP 404).');
    } else lines.push('تعذّر التحقّق من وجهة OneDrive. لم يُرفع أي ملف في هذه المحاولة؛ راجع ربط الحساب ومجلد «متابعة المدربين».');
  }
  if (issue && !destinationIssue && !destinationBindingUnreadable) {
    const file = issue.file === 'tracking' ? 'ملف المتابعة' : 'ملف الأرشيف';
    const { status } = issue;
    const code = status ? ` (HTTP ${status})` : '';
    let detail = 'تعذّر الرفع. راجع الاتصال إذا استمر العطل';
    if (issue.stage === 'auth') {
      detail = status === 429 || status === 503
        ? `تعذّر تجديد اتصال Microsoft مؤقّتًا قبل بدء رفع الملف${retryDelayUnreadable ? '' : '؛ ستُعاد المحاولة بعد المهلة'}`
        : 'تعذّر تجديد اتصال Microsoft قبل بدء رفع الملف؛ راجع ربط حساب Microsoft';
    } else {
      if (issue.unconfirmed) detail = retryDelayUnreadable ? 'لم يصل تأكيد الرفع'
        : 'لم يصل تأكيد الرفع؛ بقي الملف بانتظار المحاولة التالية';
      if (status === 401 || status === 403) detail = 'راجع صلاحية حساب Microsoft للكتابة في مجلد «متابعة المدربين»';
      if (status === 404) detail = 'تحقّق من وجود مجلد «متابعة المدربين» في OneDrive للحساب المتصل';
      if (status === 429) detail = `بلغ الرفع حدّ الطلبات${retryDelayUnreadable ? '' : '، وستُعاد المحاولة ضمن الجدولة'}`;
      if (status === 503) detail = `OneDrive غير متاح مؤقّتًا${retryDelayUnreadable ? '' : '، وستُعاد المحاولة بعد المهلة'}`;
    }
    lines.push(`${file}: ${detail}${code}.`);
    if (pending && !pendingUnreadable && !archiveUploaded && !archiveReceiptUnreadable &&
        issue.file === 'archive' && issue.unconfirmed && issue.stage !== 'auth') {
      lines.push('لم يبدأ رفع ملف المتابعة في هذه المحاولة؛ ينتظر تأكيد رفع الأرشيف.');
    }
  }
  if (retryAt) lines.push(`${pendingUnreadable || destinationBindingUnreadable ? 'مهلة الرفع المحفوظة حتى نحو' : 'الرفع مؤجّل حتى نحو'} ${formatDeadline(Math.ceil(retryAt / 60_000) * 60_000)}.`);
  if (retryDelayUnreadable) lines.push('تعذّر قراءة مهلة إعادة الرفع المحفوظة في OneDrive؛ أُوقف الرفع التلقائي حتى يمكن التحقّق من المهلة. راجع سجلّ التشغيل.');
  // Telegram downloads do not depend on OneDrive. Offer them for a
  // current failure as well as a paused queue, never for a stale attempt.
  if (telegramExportAvailable && pending && (issue || issueUnreadable || archiveReceiptUnreadable ||
    destinationIssue || expectedStatus === 'invalid' || expectedStatus === 'mismatch' || legacySuccessUnbound || destinationBindingLegacy || destinationBindingUnreadable || pendingUnreadable || retryDelayUnreadable || retryAt)) {
    lines.push(`${telegramExcelDownloadHint(db, asOf)} (لا يغيّر حالة رفع OneDrive).`);
  }
  return lines.join('\n');
}

function telegramStatusText(db, asOf) {
  const { total: cards, unconfirmed: unconfirmedCards, blocked: blockedCards, held: heldCards, unassigned: unassignedCards, newCards, updates, invalidPending, inconsistentPending } = pendingCardCounts(db, true);
  const retryableCards = cards - heldCards;
  const inconsistentCards = inconsistentCardCount(db);
  const invalidCardIds = invalidSavedCardIdCount(db);
  const reminders = dueReminderCount(db, new Date(asOf));
  const unreadableReminders = unreadableReminderReceiptCount(db);
  const unconfirmedReminders = unconfirmedReminderCount(db);
  const retryAt = telegramRetryAt(db, asOf);
  const unreadableRetry = telegramRetryDelayUnreadable(db);
  const summary = summaryDeliveryStatus(db, asOf);
  if (!cards && !inconsistentCards && !invalidCardIds && !reminders && !unreadableReminders && !unconfirmedReminders && !retryAt && !unreadableRetry && !summary) return '';
  const uncertain = unreadableReminders || unconfirmedReminders;
  const reminderLabel = uncertain ? 'تذكيرات مستحقة غير مؤكّدة الإرسال' : 'تذكيرات مستحقة لم تُرسل';
  const lines = ['Telegram (بتوقيت القدس)', `بطاقات بانتظار الإرسال: ${retryableCards} · ${reminderLabel}: ${reminders}`];
  if (retryableCards) lines.push('لعرض البطاقات بانتظار الإرسال أو التحديث: /pending بطاقات');
  if (heldCards) lines.push(`${heldCardView.heading}: ${heldCards} (قد تتداخل أسباب الإيقاف أدناه). للمراجعة: ${heldCardView.command}`);
  if (blockedCards) lines.push(
    `${blockedCardHeading}: ${blockedCards}. راجع ${blockedCardCommand}.`);
  if (unconfirmedCards) lines.push(
    `بطاقات جديدة بلا تأكيد وصول: ${unconfirmedCards}. لعرضها: ${unconfirmedCardCommand}`);
  if (newCards) lines.push(`${newCardView.heading}: ${newCards}. لعرضها: ${newCardView.command}`);
  if (updates) lines.push(`${updateCardView.heading}: ${updates}. لعرضها: ${updateCardView.command}`);
  if (unassignedCards) lines.push(`بطاقات معلّقة بلا مدرّب: ${unassignedCards}. لعرضها: ${unassignedCardCommand}`);
  if (invalidPending) lines.push(`${invalidCardView.heading}: ${invalidPending}. للمراجعة: ${invalidCardView.command}`);
  if (invalidCardIds) lines.push(
    `سجلّات فيها رقم بطاقة غير صالح: ${invalidCardIds}. راجع المحادثة الخاصة والنسخة الاحتياطية قبل إعادة الإرسال.`);
  if (inconsistentPending) lines.push(`${inconsistentCardView.heading}: ${inconsistentPending}. للمراجعة: ${inconsistentCardView.command}`);
  if (inconsistentCards) lines.push(
    `سجلّات إرسال بطاقات غير متّسقة: ${inconsistentCards}. تتوقف محاولة إرسال هذه البطاقات فقط. راجع المحادثة الخاصة والنسخة الاحتياطية قبل إعادة الإرسال.`);
  if (unreadableReminders) lines.push(
    `تعذّر قراءة تأكيد تذكير محفوظ: ${unreadableReminders}. قد يتكرّر تذكير سبق وصوله؛ راجع المحادثة قبل إعادة الإرسال يدويًا.`,
    `لعرض التكليفات المعنيّة: ${reminderReceiptCommand}`);
  if (unconfirmedReminders) lines.push(
    `محاولات تذكير بلا تأكيد وصول: ${unconfirmedReminders}. قد تكون وصلت؛ تُعاد المحاولة ضمن الجدولة المعتادة.`,
    `لعرض التكليفات المعنيّة: ${unconfirmedReminderCommand}`);
  if (reminders) lines.push(uncertain
    ? 'لعرض قائمة التذكيرات المستحقة: /pending تذكيرات'
    : 'لعرض التذكيرات المستحقة غير المرسلة: /pending تذكيرات');
  if (retryAt) lines.push(`الإرسال التلقائي مؤجّل حتى نحو ${formatDeadline(Math.ceil(retryAt / 60_000) * 60_000)}.`);
  if (unreadableRetry) lines.push('تعذّر قراءة مهلة إعادة الإرسال المحفوظة في Telegram؛ أُوقف الإرسال التلقائي. راجع سجلّ التشغيل أو نسخة موثوقة قبل الاستئناف.');
  if (summary?.kind === 'unreadable') lines.push('تعذّر تأكيد إرسال ملخّص اليوم؛ استخدم /pending لعرض التكليفات المفتوحة.');
  else if (summary?.kind === 'future') lines.push(
    `تاريخ الملخّص المحفوظ (${summary.date}) لاحق لليوم؛ راجع ساعة التشغيل أو النسخة المستعادة. استخدم /pending لعرض التكليفات المفتوحة.`);
  else if (summary?.kind === 'not_recorded') lines.push('لم يُسجّل إرسال ملخّص اليوم بعد. استخدم /pending لعرض التكليفات المفتوحة.');
  else if (summary?.kind === 'pending') lines.push(
    `ملخّص اليوم: الرسائل المؤكّد إرسالها ${summary.confirmed} من أصل ${summary.total}. استخدم /pending لعرض التكليفات المفتوحة.`);
  else if (summary?.kind === 'unconfirmed') lines.push(
    `ملخّص اليوم: أُكّد إرسال ${summary.confirmed} من ${summary.total}. تعذّر تأكيد وصول الصفحة التالية؛ لن يُستأنف الإرسال تلقائيًا اليوم. استخدم /pending لعرض التكليفات المفتوحة.`);
  else if (summary?.kind === 'expired' || summary?.kind === 'expired_unreadable' || summary?.kind === 'expired_unconfirmed') {
    if (summary.kind === 'expired_unconfirmed') lines.push(
      `ملخّص ${summary.date}: أُكّد إرسال ${summary.confirmed} من ${summary.total}. تعذّر تأكيد وصول الصفحة التالية؛ لن تُرسل بقية صفحاته بعد تبدّل اليوم.`);
    else if (summary.kind === 'expired') lines.push(
      `ملخّص ${summary.date} لم يكتمل: أُكّد إرسال ${summary.confirmed} من ${summary.total}. لن تُرسل الصفحات المتبقّية بعد تبدّل اليوم.`);
    else lines.push(`تعذّر تأكيد إرسال ملخّص ${summary.date}. لن تُرسل صفحاته بعد تبدّل اليوم.`);
    if ('todayDue' in summary && summary.todayDue) lines.push('لم يُسجّل إرسال ملخّص اليوم بعد.');
    lines.push('استخدم /pending لعرض التكليفات المفتوحة الآن.');
  }
  return lines.join('\n');
}

function previousPartialExcelText(previous) {
  const receipt = readTelegramArchiveReceipt(previous?.value);
  const unconfirmed = previous?.value === 'tracking-timeout' || previous?.value === 'tracking-unconfirmed';
  if (!receipt && !unconfirmed) return '';
  const detail = receipt?.trackingRejected ? 'تأكّد إرسال الأرشيف؛ رفض Telegram إرسال ملف المتابعة.'
    : unconfirmed ? 'تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة. راجع المحادثة.'
      : 'تأكّد إرسال الأرشيف فقط؛ لم يتأكّد إرسال ملف المتابعة.';
  return `\nطلب Excel السابق (#${previous.command_id}): ${detail}`;
}

function telegramExcelText(db, chatId, asOf, canDownload) {
  if (!Number.isSafeInteger(chatId) || chatId <= 0) return '';
  const prefix = `telegram_export:${chatId}:`;
  // Request IDs order the commands, not the order in which retries arrive.
  // These are recorded delivery outcomes, not a queue of all requests.
  const [latest, previous] = db.prepare(`SELECT command_id, value FROM (
    SELECT substr(key, ?) AS command_id, value FROM settings WHERE key GLOB ?
  ) WHERE command_id NOT GLOB '*[^0-9]*' AND CAST(command_id AS INTEGER) <= 9007199254740991
    ORDER BY CAST(command_id AS INTEGER) DESC LIMIT 2`).all(prefix.length + 1, prefix + '[1-9]*');
  if (!latest) return '';
  const label = `آخر طلب Excel مسجّل في Telegram (#${latest.command_id}): `;
  if (latest.value === '1') return label + 'تأكّد إرسال الملفّين.';
  if (latest.value === 'archive-deferred') {
    const retryAt = telegramRetryAt(db, asOf);
    const state = label + 'تأجّل الطلب قبل إرسال الأرشيف؛ لم يتأكّد إرسال أي ملف.';
    const next = !canDownload ? '' : retryAt == null ? ' إذا لزمك الملفّان، أرسل /export كرسالة جديدة.'
      : ` انتظر حتى نحو ${formatDeadline(Math.ceil(retryAt / 60_000) * 60_000)} بتوقيت القدس قبل طلب الملفّين.`;
    // Don't bury the outcome of a partially delivered request just
    // because the immediately following request hasn't started.
    return state + next + previousPartialExcelText(previous);
  }
  if (latest.value === 'archive-rejected') {
    return label + 'رفض Telegram إرسال ملف الأرشيف؛ لم تُجرَ محاولة إرسال ملف المتابعة.';
  }
  if (['archive-timeout', 'tracking-timeout', 'archive-unconfirmed', 'tracking-unconfirmed'].includes(latest.value)) {
    const part = latest.value.startsWith('archive-') ? 'تعذّر تأكيد وصول ملف الأرشيف'
      : 'تأكّد إرسال الأرشيف؛ تعذّر تأكيد وصول ملف المتابعة';
    const detail = latest.value.endsWith('-timeout') ? ' بعد انتهاء المهلة' : '';
    const nextFile = latest.value.startsWith('archive-') ? ' لم تبدأ محاولة إرسال ملف المتابعة.' : '';
    return `${label}${part}${detail}.${nextFile} هذا الطلب لن يُعاد تلقائيًا. راجع المحادثة، وإذا احتجت الملفّين أرسل /export كرسالة جديدة.`;
  }
  const receipt = readTelegramArchiveReceipt(latest.value);
  if (receipt) {
    if (receipt.trackingRejected) return label + 'تأكّد إرسال الأرشيف؛ رفض Telegram إرسال ملف المتابعة.';
    const retryAt = telegramRetryAt(db, asOf);
    const delay = retryAt == null ? ''
      : ` طلبات Excel مؤجّلة حتى نحو ${formatDeadline(Math.ceil(retryAt / 60_000) * 60_000)} بتوقيت القدس.`
        + ' إذا أعاد Telegram تسليم الطلب نفسه بعد المهلة، يُستأنف إرسال ملف المتابعة ما دام الأرشيف لم يتغيّر.';
    return label + 'تأكّد إرسال الأرشيف فقط؛ لم يتأكّد إرسال ملف المتابعة.' + delay;
  }
  return label + 'تعذّر قراءة تأكيد الإرسال. لن يُعاد إرسال الملفّين من هذا الطلب. راجع المحادثة.'
    + (canDownload ? ' إذا بقيت بحاجة إليهما، أرسل /export كرسالة جديدة.' : '');
}

const scheduledServiceLabels = { telegram: 'Telegram', onedrive: 'OneDrive', sheets: 'Google Sheets' };

function scheduleStatusText(db, asOf, runtime) {
  const check = scheduledCheckTimestamp(db, asOf);
  const lines = ['الفحص الدوري (بتوقيت القدس)'];
  if (check.status === 'missing') lines.push('لم يُسجّل فحص مجدول بعد.');
  else if (check.status === 'orphaned') lines.push('وُجد سجلّ فحص محفوظ دون وقت التفعيل المجدول؛ راجع التقرير بعد الفحص التالي.');
  else if (check.status === 'unreadable') lines.push('تعذّر قراءة وقت الفحص المجدول المحفوظ؛ راجع التقرير بعد الفحص التالي.');
  else if (check.status === 'future') lines.push('وقت الفحص المجدول المحفوظ يقع في المستقبل؛ تحقّق من ساعة النظام وراجع التقرير بعد الفحص التالي.');
  else {
    const last = check.stamp;
    const start = scheduledExecutionStart(db, last, asOf);
    const trigger = formatDeadline(last);
    if (start.status === 'unreadable') {
      lines.push(`موعد التفعيل المجدول: ${trigger}`);
      lines.push('تعذّر قراءة سجل بدء الفحص الفعلي؛ راجع التقرير بعد الفحص التالي.');
      return lines.join('\n');
    }
    const began = start.stamp;
    if (start.status === 'missing') {
      lines.push(`موعد التفعيل المجدول: ${trigger}`);
      lines.push('لم يُحفظ وقت بدء الفحص الفعلي.');
    } else {
      const actual = formatDeadline(began);
      lines.push(`آخر فحص مجدول بدأ: ${actual}`);
      if (trigger !== actual) lines.push(`موعد التفعيل المجدول: ${trigger}`);
    }
    const result = scheduledResult(db, last, began, asOf);
    if (result.status === 'valid') {
      if (result.outcome === 'ok') lines.push('انتهى الفحص دون أخطاء مسجّلة؛ راجع حالة كل خدمة في التقرير.');
      else lines.push(`انتهى الفحص مع مشكلة؛ راجع حالة الخدمات وإعدادات ${runtime}.`);
      if (result.failedServices?.length) {
        const services = result.failedServices.map(service => scheduledServiceLabels[service]);
        lines.push(`الخدمات التي تعثّرت في هذا الفحص: ${services.join('، ')}.`);
      }
      if (result.endedAt != null) lines.push(`وقت انتهاء الفحص: ${formatDeadline(result.endedAt)}`);
    } else if (result.status === 'unreadable') {
      lines.push('تعذّر التحقّق من نتيجة الفحص المحفوظة؛ راجع التقرير بعد الفحص التالي.');
    } else lines.push('لم تُسجّل نتيجة لهذا الفحص.');
    if (start.status === 'valid' && asOf - began > 5 * 60_000) lines.push(`تأخّر الفحص المجدول لأكثر من ٥ دقائق؛ راجع الجدولة في ${runtime}.`);
  }
  return lines.join('\n');
}

function coordinatorQueueText(db, scoped) {
  const { intake, unassigned } = db.prepare(`SELECT count(*) AS intake,
    count(*) FILTER (WHERE m.trainer_id IS NULL) AS unassigned FROM messages m WHERE ${awaitingIntake()}`).get();
  const { review, correction, blockedCorrection } = db.prepare(`SELECT
    (SELECT count(*) FROM messages m WHERE ${awaitingReview()}) AS review,
    count(*) AS correction, count(*) FILTER (WHERE ${brokenRequestCardLink()}) AS blockedCorrection
    FROM messages m WHERE ${awaitingCorrection()}`).get();
  const { actionable, unreadable, recoveryCards, timezone, deliveryConflicts, deliveryConflictsWithoutCard } = deadlineDecisionStatus(db);
  const noDeadline = needsDeadlineCount(db);
  const invalidDeadlines = invalidDeadlineCount(db);
  const brokenLinks = brokenRequestLinkCount(db);
  if (!intake && !review && !correction && !noDeadline && !actionable && !unreadable && !invalidDeadlines && !brokenLinks) return '';
  const lines = [scoped ? 'بانتظار قرار المنسّق (كلّ المدرّبين)' : 'بانتظار قرار المنسّق'];
  if (intake) lines.push(`رسائل بانتظار الفرز: ${intake} · /pending فرز`);
  if (unassigned) lines.push(`منها بلا مدرّب: ${unassigned} · ${unassignedIntakeCommand}`);
  if (review) lines.push(`ردود بانتظار تأكيد الربط: ${review} · /pending مراجعة`);
  if (correction) lines.push(`مسودّات تصحيح معلّقة: ${correction} · /pending تصحيح`);
  if (blockedCorrection) lines.push(`منها مسودّات موقوفة بسبب رابط الطلب: ${blockedCorrection} · ${blockedCorrectionCommand}`);
  if (noDeadline) lines.push(`تكليفات تحتاج تحديد موعد: ${noDeadline} · ${needsDeadlineCommand}`);
  if (actionable) lines.push(`مواعيد بانتظار الاختيار: ${actionable} · /pending توضيح الموعد`);
  if (timezone) lines.push(`منها تحتاج تأكيد التوقيت: ${timezone} · ${zoneDecisionCommand}`);
  if (deliveryConflicts) lines.push(`منها مواعيد تسليم متضاربة: ${deliveryConflicts} · ${deliveryConflictCommand}`);
  if (deliveryConflictsWithoutCard) {
    lines.push(`مواعيد تسليم متضاربة تحتاج إصلاح رابط الطلب أولًا: ${deliveryConflictsWithoutCard} · ${brokenRequestLinksCommand()}`);
  }
  if (invalidDeadlines) {
    lines.push(`مواعيد محفوظة غير صالحة لكلّ المدرّبين: ${invalidDeadlines} · ${invalidDeadlineCommand}`);
    lines.push('لا تُرسل تذكيرات لهذه المواعيد. افتح بطاقة التكليف من القائمة وحدّد موعدًا كاملًا بتوقيت القدس.');
  }
  if (brokenLinks) lines.push(`تكليفات مفتوحة بروابط طلبات غير صالحة: ${brokenLinks} · ${brokenRequestLinksCommand()}`);
  if (unreadable) {
    const shortcuts = recoveryCards.length ? ' · ' + recoveryCards.map(id => '/task ' + id).join('، ') : '';
    lines.push(`مسودّات موعد غير قابلة للقراءة: ${unreadable}${shortcuts}`);
    if (recoveryCards.length) lines.push('افتح البطاقة واختر «إعادة اختيار الموعد». يبقى الموعد المحفوظ كما هو حتى تختار موعدًا بديلًا.');
    if (unreadable > recoveryCards.length) lines.push(`للمزيد من البطاقات التي تحتاج إلى مراجعة، استخدم ${damagedDraftCommand}.`);
  }
  return lines.join('\n');
}

const trainerName = (name, limit = 160) =>
  oneLineTrainerName(name).slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '') || 'اسم غير متاح';
const monthIndex = month => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));

function withBrokenRequestReview(db, trainerId, taskId, detail) {
  const review = brokenRequestReviewCommand(db, taskId, trainerId);
  return review ? `${detail}؛ قائمة المراجعة: ${review}` : detail;
}

function planDestinationHint(linkedPlanMonths, month, trainerId) {
  return linkedPlanMonths.has(`${trainerId}:${month}`)
    ? `؛ حالة ملف الشهر الجديد: /sync ${month} id ${trainerId}`
    : `؛ تكليفات تنتظر ربط ملف الشهر: ${planMissingCommand(month, trainerId)}`;
}

function archivedRequestIssueText(db, target, issue, linkedPlanMonths) {
  const taskId = issue.taskId;
  if (!Number.isSafeInteger(taskId) || taskId <= 0) return describeIssue(issue);
  const current = currentPlanDate(db, target.trainer.id, taskId);
  const prior = 'آخر فحص وجد رابط طلب غير صالح';
  const pending = 'لم يتأكّد تحديث الملف';
  if (current.problem === 'out_of_scope') return `${prior}؛ لم يعد التكليف ضمن نطاق الملف، و${pending}`;
  if (current.month != null && current.month !== target.month) {
    if (!current.linked) return withBrokenRequestReview(db, target.trainer.id, taskId,
      `${prior}؛ لم يعد التكليف ضمن نطاق الملف؛ تاريخ الخطة المحلي في شهر ${current.month}، لكن رابط الطلب لا يزال غير صالح. ${pending}`);
    return `${prior}؛ لم يعد التكليف ضمن نطاق الملف، وأصبح التكليف ضمن خطة شهر ${current.month} محليًا. ${pending}${planDestinationHint(linkedPlanMonths, current.month, target.trainer.id)}`;
  }
  if (current.linked) {
    const date = current.month == null ? ' لكن تاريخ الخطة الحالي غير صالح، و' : ' لكن ';
    const preview = current.cardLinked && current.month === target.month ? `؛ معاينة الخطة: /planpreview ${taskId}` : '';
    return `${prior}؛ رابط الطلب مطابق الآن في الأرشيف،${date}${pending}${preview}`;
  }
  return withBrokenRequestReview(db, target.trainer.id, taskId, describeIssue(issue));
}

function taskDateIssueText(db, target, taskId, linkedPlanMonths) {
  const current = currentPlanDate(db, target.trainer.id, taskId);
  const history = 'آخر فحص وجد تاريخًا غير صالح';
  const pending = 'لم يتأكّد تحديث الملف في فحص جديد';
  if (current.problem === 'out_of_scope') return `${history}؛ التكليف لم يعد ضمن نطاق الملف. ${pending}`;
  if (current.problem === 'broken_link') return withBrokenRequestReview(db, target.trainer.id, taskId,
    `آخر فحص: تاريخ غير صالح للتكليف #${taskId}؛ رابط الطلب غير صالح الآن، راجع الأرشيف`);
  if (current.problem === 'invalid_date') {
    const detail = `تاريخ غير صالح للتكليف #${taskId}`;
    return current.cardLinked ? `${detail}؛ راجع البطاقة عبر /task ${taskId}`
      : withBrokenRequestReview(db, target.trainer.id, taskId, `${detail}؛ الطلب غير مسجّل، راجع الأرشيف`);
  }
  const sameMonth = current.month === target.month;
  const detail = sameMonth ? 'التاريخ صالح الآن محليًا'
    : `أصبح التكليف ضمن خطة شهر ${current.month} محليًا`;
  const next = sameMonth ? (current.cardLinked ? `؛ معاينة الخطة: /planpreview ${taskId}` : '')
    : planDestinationHint(linkedPlanMonths, current.month, target.trainer.id);
  return `${history}؛ ${detail}. ${pending}${next}`;
}

function kpiDateIssueText(db, target, issue, observeUnplaced) {
  const { noteId } = issue;
  if (!Number.isSafeInteger(noteId) || noteId <= 0) return describeIssue(issue);
  const current = currentKpiDate(db, target.trainer.id, target.month, noteId);
  const history = 'آخر فحص وجد تاريخًا غير صالح في ملاحظة تقييم';
  const pending = 'لم يتأكّد تحديث الملف في فحص جديد';
  if (current.status === 'out_of_scope') return `${history}؛ التقييم لم يعد ضمن نطاق الملف. ${pending}`;
  if (current.status === 'moved') {
    return `${history}؛ شهر التقييم المحفوظ الآن: ${current.month}. ${pending}؛ لمراجعة الشهر: /sync ${current.month} id ${target.trainer.id}`;
  }
  if (current.status === 'valid') {
    const next = current.editing ? `؛ مسودّة تصحيح قيد المراجعة: /pending تصحيح id ${target.trainer.id}`
      : current.cardAvailable ? `؛ البطاقة: /kpicard ${noteId}` : '';
    return `${history}؛ تاريخ التقييم صالح الآن محليًا. ${pending}${next}`;
  }
  if (current.status === 'no_period') {
    const review = current.editing ? `؛ مسودّة التصحيح: /correction ${noteId}`
      : current.cardAvailable ? `؛ بطاقة المراجعة: /kpicard ${noteId}` : '';
    if (issue.monthUnknown === true) {
      if (review) observeUnplaced?.();
      return `تعذّر تحديد شهر ملاحظة التقييم #${noteId}؛ أُوقف تحديث ملفات هذا المدرّب حتى تُراجع الملاحظة بدل تخمين شهرها. راجع عمود «رقم الرسالة في البوت» في الأرشيف${review}`;
    }
    return `${history}؛ لا يمكن تحديد الشهر من تاريخ الملاحظة الحالي. راجع أرشيف المدرب${review}`;
  }
  const holdStatus = kpiHoldRecordStatus(db, noteId, current.binding);
  if (current.status === 'editing') {
    const state = holdStatus === 'held' ? '؛ الاستثناء المحفوظ ما زال فعّالًا' : '';
    return `${history}${state}؛ راجع مسودّة التصحيح قبل معاينة الاستثناء: /pending تصحيح id ${target.trainer.id}`;
  }
  const warning = kpiHoldRecordWarning(holdStatus);
  const hold = holdStatus === 'held' ? 'الاستثناء محفوظ وسيُراجع عند الفحص المجدول' : `للمعاينة: /kpihold ${noteId} hold`;
  return `${describeIssue(issue)}؛ البطاقة: /kpicard ${noteId}؛ ${warning ? warning + '؛ ' : ''}${hold}`;
}

function currentPlanConflictText(db, current, target, issue, scoped, linkedPlanMonths) {
  const history = 'آخر فحص أوقف تحديث الملف بسبب تعارض في أسبوع الخطة';
  const pending = 'لم يتأكّد تحديث الملف في فحص جديد';
  if (!current) return `${history}؛ لا يوجد الآن رابط طلب مطابق للتكليف. ${pending}`;
  if (current.trainerId !== target.trainer.id) {
    return `${history}؛ التكليف لم يعد ضمن نطاق الملف. ${pending}`;
  }
  if (!('mapped' in current)) {
    return `${history}؛ تاريخ التكليف الحالي غير صالح لتحديد شهر الخطة. ${pending}`;
  }
  if (!current.mapped) {
    // The preview was scoped to the old workbook. A valid different month
    // gets a read-only handoff, never the old workbook's week action.
    const destination = current.month !== target.month
      ? `؛ شهر الخطة المحفوظ الآن: ${current.month}${planDestinationHint(linkedPlanMonths, current.month, target.trainer.id)}` : '';
    return `${history}؛ التكليف لم يعد ضمن نطاق الملف. ${pending}${destination}`;
  }
  if (current.week !== null) {
    const currentWeek = current.source === 'saved' ? `اختيار الأسبوع ${current.week} محفوظ محليًا`
      : current.source === 'explicit' ? `الأسبوع الحالي محدّد محليًا من الطلب: ${current.week}`
        : `الأسبوع الحالي محسوب محليًا من التاريخ: ${current.week}`;
    const preview = `؛ معاينة الخطة: /planpreview ${issue.taskId}`;
    const deadlineDraft = current.hasDueDraft ? '؛ تعديل الموعد لم يُحفظ بعد؛ المعاينة تخصّ الشهر المحفوظ' : '';
    const correction = current.hasDraft ? `؛ مسودّة تصحيح قيد المراجعة: /pending تصحيح id ${target.trainer.id}` : '';
    // Check the rest of the saved plan only for an explicit, single-file request.
    const remaining = scoped && unresolvedPlanWeeks(db, target, 0, 1).length
      ? `؛ بقي تعارض أسبوع آخر محليًا: ${planConflictsCommand(target.month, target.trainer.id)}` : '';
    return `${history}؛ ${currentWeek}. ${pending}${preview}${deadlineDraft}${correction}${remaining}`;
  }
  const why = current.problem === 'unreadable' ? 'اختيار الأسبوع المحفوظ غير قابل للقراءة'
    : current.problem === 'stale' ? 'اختيار الأسبوع المحفوظ لا يطابق الربط الحالي'
      : current.problem === 'unsupported' ? 'الأسبوع خارج نطاق القالب' : 'أسابيع الطلب متعارضة';
  const action = current.hasDraft ? `؛ راجع مسودّة التصحيح في /pending تصحيح id ${target.trainer.id} قبل اختيار الأسبوع`
    : `؛ للاختيار استخدم /planweek ${issue.taskId} مع رقم الأسبوع`;
  const deadlineDraft = current.hasDueDraft ? '؛ اختيار الموعد لم يُحفظ بعد؛ التعارض يخصّ الشهر المحفوظ' : '';
  return `${history}؛ ${why} للتكليف #${issue.taskId}؛ معاينة الخطة: /planpreview ${issue.taskId}${action}${deadlineDraft}؛ للتعارضات الأخرى: ${planConflictsCommand(target.month, target.trainer.id)}`;
}

function missingMonthsSection(groups, currentMonth, heading, action, scopedTrainer = false, rowAction = null) {
  const top = [];
  let omitted = 0;
  const current = monthIndex(currentMonth);
  for (const group of groups) {
    top.push({ ...group, gap: monthIndex(group.month) - current });
    // Keep the nearest four across all trainers. An upcoming month wins a
    // tie with a past one, then the larger queue wins within the same month.
    top.sort((a, b) => Math.abs(a.gap) - Math.abs(b.gap) || b.gap - a.gap ||
      b.count - a.count || a.trainer.id.localeCompare(b.trainer.id));
    if (top.length > 4) { top.pop(); omitted++; }
  }
  if (!top.length) return '';
  // The enclosing report already names the selected trainer. Avoid
  // repeating a long name across several months of the same trainer.
  const showTrainer = !scopedTrainer || top.length === 1;
  const lines = top.map(({ trainer, month, count, badDates, dateCardIds, hasDateCorrection }) =>
    `• ${showTrainer ? trainerName(trainer.name) + ' · ' : ''}${month}: ${count}`
    + (badDates ? ` · تواريخ محفوظة تحتاج مراجعة: ${badDates}` : '')
    + (dateCardIds?.length ? ' · بطاقات للمراجعة: ' + dateCardIds.map(id => '/kpicard ' + id).join('، ') : '')
    + (hasDateCorrection ? ` · في بعضها مسودّات تصحيح؛ لمراجعة مسودّات هذا المدرّب: /pending تصحيح id ${trainer.id}` : '')
    // All displayed rows are bounded to four. Keep the complete trainer
    // and period command with each row even if the report needs another page.
    + (rowAction ? ' · ' + rowAction(month, trainer.id) : ''));
  if (top.some(group => group.badDates)) lines.push('ربط الملف وحده لا يكفي لهذه التقييمات؛ راجع التاريخ في أرشيف المدرّب.');
  if (omitted) lines.push(`و${omitted} فترات أخرى؛ ضيّق العرض بذكر الشهر أو المدرّب.`);
  return [heading, ...lines, action].join('\n');
}

function activeKpiHoldsPage(db, trainers, targets, month, before, limit) {
  const scoped = new Map(Array.from(trainers, trainer => [trainer.id, trainer]));
  const linked = targets && new Set(targets.map(target => `${target.trainer.id}:${target.month}`));
  const rows = [];
  let count = 0;
  if (scoped.size) {
    const trainerId = scoped.size === 1 ? scoped.keys().next().value : null;
    for (const { id, binding } of activeKpiHoldReceipts(db, trainerId, before)) {
      if (before != null && id >= before) continue;
      const context = archivedKpiHoldContext(db, id);
      if (context?.binding !== binding) continue;
      const trainer = scoped.get(context.trainerId);
      if (!trainer || (month && month !== context.month)) continue;
      count++;
      const detached = linked != null && !linked.has(`${trainer.id}:${context.month}`);
      rows.push({ id, trainer, month: context.month, detached, editing: context.editing });
      rows.sort((a, b) => b.id - a.id);
      if (rows.length > limit) rows.pop();
    }
  }
  return { rows, count };
}

function formatKpiHoldRow({ id, trainer, month, detached, editing }) {
  const name = trainerName(trainer.name, 70);
  const action = editing ? `التقييم قيد التصحيح · /pending تصحيح id ${trainer.id}` : `/kpicard ${id} · /kpihold ${id} clear`;
  return `• ${name} · ${month}${detached ? ' · الملف غير مرتبط' : ''} · ${action}`;
}

function kpiHoldsCommand(month, localId, before) {
  return `/kpiholds${month ? ' ' + month : ''}${localId ? ' id ' + localId : ''}${before != null ? ' قبل ' + before : ''}`;
}

function activeKpiHoldsText(db, trainers, targets, month, localId) {
  const { rows, count } = activeKpiHoldsPage(db, trainers, targets, month, null, 4);
  if (!count) return '';
  const lines = rows.map(formatKpiHoldRow);
  if (count > rows.length) lines.push(`و${count - rows.length} أخرى؛ اعرضها عبر ${kpiHoldsCommand(month, localId, rows.at(-1).id)}`);
  return [`استثناءات تقييم فعّالة: ${count} (فتح البطاقة ومعاينة الإلغاء)`, ...lines].join('\n');
}

function buildKpiHoldsReport(db, trainers, { month, alias, localId, before, splitLine }) {
  if (splitLine) return 'اكتب أمر /kpiholds وفلاتره في سطر واحد، مثل /kpiholds 2026-12 id a. للمتابعة انسخ سطر «قبل» كاملًا.';
  if (month == null) return 'استخدم /kpiholds أو /kpiholds 2026-12 #أحمد. للمتابعة استخدم أمر «قبل» الظاهر أسفل القائمة.';
  let directory;
  try { directory = readDirectory(trainers); } catch {
    return 'تعذّر قراءة دليل المدرّبين. راجع /sync قبل عرض استثناءات التقييم.';
  }
  const matches = localId ? [directory.get(localId)].filter(Boolean) : trainersMatchingAlias([...directory.values()], alias);
  if ((alias || localId) && !matches.length) return 'لم أجد مدرّبًا مطابقًا في الإعدادات. جرّب الوسم أو المعرّف المحلي.';
  if (alias && matches.length > 1) {
    const heading = before == null ? 'وجدت أكثر من مدرّب. اختر بالمعرّف المحلي:'
      : 'وجدت أكثر من مدرّب. اختر بالمعرّف المحلي لعرض قائمته من البداية:';
    const choices = matches.slice(0, 8);
    const lines = [heading];
    for (const trainer of choices) {
      const name = trainerName(trainer.name, 70);
      lines.push(`• ${name} · id ${trainer.id}`, kpiHoldsCommand(month, trainer.id));
    }
    if (matches.length > choices.length) {
      lines.push(`عُرض أول ${choices.length} مدرّبين من ${matches.length}. استخدم الاسم الكامل لتضييق البحث أو اكتب المعرّف المحلي مباشرةً.`);
    }
    return lines.join('\n');
  }
  const scopedTrainerId = alias || localId ? matches[0].id : undefined;
  // A copied cursor from a different trainer could otherwise hide this
  // trainer's newer exclusions. Keep free numeric cutoffs and global pages.
  if (scopedTrainerId && before != null &&
      db.prepare('SELECT 1 FROM messages WHERE id=? AND trainer_id<>?').get(before, scopedTrainerId)) {
    return 'رقم المتابعة لا يخصّ المدرّب المحدّد. لعرض القائمة من البداية:\n' +
      kpiHoldsCommand(month, scopedTrainerId);
  }
  let targets = null;
  try { targets = sheetTargets(trainers); } catch {
    // A stored hold can still be reviewed if the mapping is broken. Do not
    // call a workbook detached when its configuration could not be read.
  }
  const { rows, count } = activeKpiHoldsPage(db, matches, targets, month, before, 10);
  const lines = rows.length ? ['استثناءات تقييم فعّالة:', ...rows.map(formatKpiHoldRow)]
    : ['لا توجد استثناءات تقييم فعّالة ضمن هذا العرض.'];
  if (targets == null) lines.push('تعذّر التحقّق من ربط الملفات. راجع /sync.');
  if (count > rows.length) lines.push('الأقدم: ' + kpiHoldsCommand(month, scopedTrainerId, rows.at(-1).id));
  if (before != null) lines.push('بداية القائمة: ' + kpiHoldsCommand(month, scopedTrainerId));
  return lines.join('\n');
}

function sendKpiHoldsReport(db, trainers, message, request, send, runtime = 'n8n') {
  const key = `kpi_holds_report:${message.chat.id}:${message.message_id}`;
  return sendCommandReply(db, key, send, () => runtime === 'Cloudflare'
    ? 'قائمة استثناءات Google Sheets متاحة في n8n فقط. لم يتغيّر أي سجل.'
    : buildKpiHoldsReport(db, trainers, request));
}

function* unlinkedPlanGroups(db, targets, month) {
  const configured = new Map();
  for (const target of targets) {
    const group = configured.get(target.trainer.id) ?? { trainer: target.trainer, months: new Set() };
    group.months.add(target.month);
    configured.set(target.trainer.id, group);
  }
  for (const { trainer, months } of configured.values()) {
    for (const [period, count] of unlinkedPlanMonths(db, trainer.id, months, month)) yield { trainer, month: period, count };
  }
}

function protectedScoreText(protectedScores) {
  if (!protectedScores?.length) return '';
  const describe = (items, label) => {
    if (!items.length) return '';
    const cells = items.slice(0, 3).map(({ week, cell }) => `${cell} (الأسبوع ${week})`).join('، ');
    const more = items.length > 3 ? `، و${items.length - 3} أخرى` : '';
    return `؛ ${label} عند آخر فحص: ${cells}${more}`;
  };
  const current = protectedScores.filter(cell => !cell.staleMalformed);
  const label = current.some(cell => cell.nonNumeric)
    ? 'أُبقيت خانات تقييم محمية' : 'أُبقيت درجات يدوية';
  return describe(current, label) + describe(protectedScores.filter(cell => cell.staleMalformed),
    'درجات قديمة بقيت للمراجعة بسبب ملاحظة ربط غير واضحة أو نتيجة محسوبة محمية');
}

function protectedPlanText(observation, pendingWrite,
  label = 'مواعيد في الخطة لم تُحدَّث حفاظًا على تعديل يدوي') {
  if (!observation) return '';
  const { count, cells } = observation;
  const more = count > cells.length ? `، و${count - cells.length} أخرى` : '';
  const when = observation.afterConfirmedInsert ? 'بعد إدراج الصفوف المؤكّد' : 'عند آخر قراءة';
  const uncertain = pendingWrite ? '؛ المواقع من آخر فحص قبل الكتابة غير المؤكّدة' : '';
  return `؛ ${label} ${when}: ${count} (${cells.join('، ')}${more})${uncertain}`;
}

function groupedKpiStatusText(db, trainerId) {
  for (const _id of groupedKpiIds(db, 0, trainerId)) {
    return `رسائل تقييم مجمّعة لم تُزامَن كرسالة واحدة · ${groupedKpiCommand(undefined, trainerId)}`;
  }
  return '';
}

function trainerDirectoryHint(error) {
  return error instanceof TrainerDisplayNameError
    ? '\nأحد أسماء المدرّبين لا يحتوي على حرف أو رمز ظاهر. صحّح حقل name في الدليل، ثم أعد الفحص.'
    : '';
}

function trainerDateWarnings(db, trainerId) {
  let text = '';
  const planDates = planDateStats(db, trainerId);
  if (planDates.count) {
    const local = `\nتكليفات محفوظة لا يمكن تحديد شهر خطتها حاليًا: ${planDates.count} · منها مكتملة: ${planDates.completed}`
      + `\nمواعيد محفوظة غير صالحة: ${planDates.deadlines} · بلا موعد أو تاريخ طلب صالح: ${planDates.requests}`
      + '؛ قد تمنع تحديث ملفات المدرّب. راجع الأرشيف دون تخمين الموعد.';
    const shortcut = `\nعرض تكليفات الخطة مجهولة الشهر: ${planDatesCommand(trainerId)}`;
    text += local + shortcut;
  }
  const { stats } = unplacedKpiPage(db, trainerId, 0, 0);
  if (stats.count) {
    const local = `\nتقييمات محفوظة لم يُحدَّد شهرها حاليًا: ${stats.count}`
      + (stats.corrections ? ` · منها مسودّات تصحيح غير مطبّقة: ${stats.corrections}` : '')
      + '؛ قد تمنع تحديث ملفات المدرّب. راجع الأرشيف قبل المزامنة.';
    const shortcut = `\nعرض بطاقات التقييم مجهولة الشهر: ${kpiUnplacedCommand(trainerId)}`;
    text += local + shortcut;
  }
  return text;
}

function buildReport(db, trainers, { month, alias, localId, splitLine }, asOf, { runtime = 'n8n', oneDriveConfigured = true, oneDriveMissing = [], oneDriveExpected = undefined, chatId }) {
  if (splitLine) return 'اكتب أمر /sync واختياراته في سطر واحد، مثل /sync 2026-01 id a.';
  if (month === null) return runtime === 'Cloudflare'
    ? 'خيارات أمر /sync غير صالحة. لعرض حالة Cloudflare العامة، أرسل /sync دون إضافات.'
    : 'اكتب الشهر بصيغة السنة-الشهر مثل /sync 2026-01، أو اختر مدرّبًا مثل /sync #أحمد. استخدم /sync لعرض الكل.';
  let directoryIssue = '';
  if (runtime === 'Cloudflare') {
    try { readDirectory(trainers); } catch (error) {
      directoryIssue = '\n\nدليل المدربين في Cloudflare غير صالح أو تعذّر قراءته. افحص إعداد TRAINERS_JSON قبل استئناف المعالجة أو التصدير.' +
        trainerDirectoryHint(error) + '\nيمكنك عرض القوائم وفتح البطاقات المحفوظة، وتظلّ تذكيرات المواعيد متاحة في المحادثة الخاصة.';
    }
  }
  const status = [oneDriveStatusText(db, asOf, oneDriveConfigured, runtime === 'Cloudflare' && !directoryIssue, oneDriveMissing, oneDriveExpected), telegramStatusText(db, asOf),
    runtime === 'Cloudflare' ? telegramExcelText(db, chatId, asOf, !directoryIssue) : '',
    coordinatorQueueText(db, Boolean(month || alias || localId)), !month && month !== null && !alias && !localId ? groupedKpiStatusText(db) : '',
    scheduleStatusText(db, asOf, runtime)]
    .filter(Boolean).join('\n\n');
  if (runtime === 'Cloudflare') {
    const scopeNotice = month || alias || localId
      ? 'هذه حالة عامة لكلّ المدرّبين. لم يُطبّق فلتر الشهر أو المدرّب؛ فلترة Google Sheets متاحة في n8n فقط.\n\n' : '';
    return `${scopeNotice}${status}${directoryIssue}\n\nمزامنة Google Sheets غير متاحة في نسخة Cloudflare.`;
  }
  let directory;
  try { directory = readDirectory(trainers); } catch (error) {
    const scopeNotice = month || alias || localId
      ? 'هذه حالة عامة؛ تعذّر تطبيق فلتر الشهر أو المدرّب على Google Sheets.\n\n' : '';
    return `${scopeNotice}${status}\n\nتعذّر قراءة دليل المدربين أو أن بياناته غير صالحة. افحص ملف trainers.json قبل استئناف المعالجة.${trainerDirectoryHint(error)}\nاستخدم /pending لعرض التكليفات المحفوظة. تستمرّ تذكيرات المواعيد المحفوظة في المحادثة الخاصة، بينما تتوقّف معالجة الرسائل الجديدة والرفع والمزامنة حتى تصحيح الدليل.`;
  }
  let targets;
  try { targets = sheetTargets(trainers); } catch (error) {
    if (error instanceof DuplicateSheetMappingError) {
      const { first, second } = error;
      return `${status}

نفس ملف Google Sheets مربوط بـ id ${first.id} لشهر ${first.month} وid ${second.id} لشهر ${second.month}. اربط كل شهر بملفه الصحيح في دليل المدربين.
توقّفت المزامنة المجدولة لكل ملفات Google Sheets حتى تصحيح الربط، حتى إذا اخترت مدرّبًا أو شهرًا آخر في هذا التقرير.`;
    }
    if (error instanceof UnsupportedSubjectRoutingError) {
      return `${status}\n\nيدعم CORDNATOR حاليًا ملفًا واحدًا لكل مدرّب وشهر في Google Sheets، ولا يختار الملف حسب المادة. إذا كانت الملفات منفصلة حسب المادة، اترك الشهر دون ربط لتجنب الكتابة في ملف غير مقصود.\nربط حسب المادة غير مدعوم للمدرّب id ${error.trainerId} لشهر ${error.month}.\nتوقّفت المزامنة المجدولة لكل ملفات Google Sheets حتى تصحيح الربط.`;
    }
    if (error instanceof InvalidSheetMappingError) {
      const detail = error.kind === 'month' ? 'صيغة شهر غير صالحة؛ استخدم YYYY-MM.'
        : error.kind === 'id' ? `معرّف الملف غير صالح لشهر ${error.month}.`
          : 'يجب أن تكون الإعدادات قائمة ملفات شهرية، بمعرّف ملف واحد لكل شهر.';
      return `${status}\n\nإعدادات ربط Google Sheets غير صالحة للمدرّب id ${error.trainerId}: ${detail}\nتوقّفت المزامنة المجدولة لكل ملفات Google Sheets حتى تصحيح الربط.`;
    }
    return `${status}\n\nإعدادات ربط Google Sheets غير صالحة. راجع دليل المدربين.`;
  }
  let trainer;
  if (alias || localId) {
    const matches = alias ? trainersMatchingAlias([...directory.values()], alias) : [directory.get(localId)].filter(Boolean);
    if (!matches.length) return `${status}\n\nلم أجد مدرّبًا مطابقًا في الإعدادات. جرّب وسمه أو معرّفه المحلي.`;
    if (matches.length > 1) {
      let reply = `${status}\n\nوجدت أكثر من مدرّب. اختر بالمعرّف المحلي:`;
      const hint = shown => `\nعُرض ${shown} من ${matches.length} مدرّبًا. استخدم الاسم الكامل لتضييق البحث أو اكتب المعرّف المحلي.`;
      if (reply.length + hint(0).length > 4096) {
        const fallback = '\n\nالوسم يطابق أكثر من مدرّب؛ استخدم الاسم الكامل أو المعرّف المحلي.';
        return status.length + fallback.length <= 4096 ? status + fallback : status;
      }
      let shown = 0;
      for (const match of matches.slice(0, 12)) {
        const name = trainerName(match.name);
        const option = `\n• ${name}\n/sync${month ? ` ${month}` : ''} id ${match.id}`;
        // Keep the service status and complete commands within one message.
        const reserved = shown + 1 < matches.length ? hint(shown + 1).length : 0;
        if (reply.length + option.length + reserved > 4096) break;
        reply += option;
        shown++;
      }
      return shown < matches.length ? reply + hint(shown) : reply;
    }
    trainer = matches[0];
    targets = targets.filter(target => target.trainer.id === trainer.id);
  }
  const currentMonth = formatDeadline(asOf).slice(0, 7);
  const beforeGaps = [status, !month && trainer ? groupedKpiStatusText(db, trainer.id) : ''];
  const scoped = Boolean(month && trainer);
  const plans = missingMonthsSection(unlinkedPlanGroups(db, targets, month), currentMonth, 'تكليفات محفوظة بلا ملف خطة للشهر',
    'التكليفات محفوظة محليًا. اربط ملف الشهر لتظهر في الخطة عند المزامنة التالية.', Boolean(trainer), planMissingCommand);
  const baseKpi = missingMonthsSection(
    unlinkedKpiGroups(db, trainer ? [trainer] : directory.values(), targets, month, scoped), currentMonth,
    'مدخلات تقييم بلا ملف شهر مرتبط', 'اربط ملف الشهر في دليل المدرّبين قبل المزامنة.', Boolean(trainer),
    scoped ? null : (period, id) => `/sync ${period} id ${id}`);
  const kpiShortcut = scoped && baseKpi ? `\nعرض بطاقات التقييم المطابقة: ${kpiMissingCommand(month, trainer.id)}` : '';
  const holds = activeKpiHoldsText(db, trainer ? [trainer] : directory.values(), targets, month, trainer?.id);
  const notices = [...beforeGaps, plans, baseKpi + kpiShortcut, holds].filter(Boolean).join('\n\n');
  if (!targets.length && !trainer) return `${notices}\n\nلا توجد ملفات Google Sheets مرتبطة.`;
  const linkedPlanMonths = new Set(targets.map(target => `${target.trainer.id}:${target.month}`));
  const trainerHasLinkedMonths = Boolean(trainer && targets.length);
  if (month) targets = targets.filter(target => target.month === month);
  if (!targets.length) {
    const noFiles = `${notices}\n\nلا توجد ملفات Google Sheets مرتبطة${month ? ` لشهر ${month}` : ''}${trainer ? ` للمدرّب ${trainerName(trainer.name)}` : ''}.`;
    // A trainer with other linked months can already have date blockers.
    // Show them before the next workbook is linked; do not assign unknown
    // records to the selected unlinked month or imply a write took place.
    const dates = trainerHasLinkedMonths ? trainerDateWarnings(db, trainer.id) : '';
    return noFiles + (dates ? '\n\nمراجعة قبل ربط ملف الشهر: هذه الحالات تخصّ كل أشهر المدرّب؛ لا تُنسب إلى الشهر المحدّد.' + dates : '');
  }
  const reader = sheetDiagnosticsReader(db, asOf);
  const states = targets.map(target => {
    const state = reader.status(target.spreadsheetId, target.trainer, target.month);
    const delay = reader.retry(target.spreadsheetId);
    return { ...target, state, delay,
      hasProblem: Boolean(state.issue || state.pendingWrite || state.unreadableProgress || delay.unreadable) };
  });
  const failures = states.filter(({ hasProblem }) => hasProblem).length;
  const pendingWrites = states.filter(({ state }) => state.pendingWrite).length;
  const withoutResult = states.filter(({ hasProblem, state }) => !hasProblem && !state.lastSuccess).length;
  const unboundSuccesses = states.filter(({ state }) => state.legacyMapping && state.lastSuccess).length;
  const hasProtectionNotice = state => Boolean(state.protectedScores?.length || state.protectedPlanDeadlines || state.stalePlanDeadlines || state.protectedPlanStatuses || state.stalePlanStatuses ||
    state.unreadablePlanObservation || state.unreadableScoreObservation);
  // Keep unconfirmed writes visible ahead of other issues when the reply is capped.
  states.sort((a, b) => Number(Boolean(b.state.pendingWrite)) - Number(Boolean(a.state.pendingWrite)) ||
    Number(b.hasProblem) - Number(a.hasProblem) ||
    Number(hasProtectionNotice(b.state)) - Number(hasProtectionNotice(a.state)) || b.month.localeCompare(a.month));
  const period = (month ? ` · ${month}` : '') + (trainer ? ` · ${trainerName(trainer.name)}` : '');
  const { retryAt, unreadable } = reader.retry();
  let text = `${notices}\n\nآخر حالة مسجّلة لمزامنة Google Sheets (بتوقيت القدس)${period}\nالملفات: ${states.length} · بها مشكلة: ${failures}`;
  if (pendingWrites) text += ` · كتابة غير مؤكّدة: ${pendingWrites}`;
  if (withoutResult) text += ` · بلا نتيجة مسجّلة: ${withoutResult}`;
  if (unboundSuccesses) text += ` · نجاح سابق غير مرتبط بالإعداد الحالي: ${unboundSuccesses}`;
  if (unreadable) text += `\nتعذّر قراءة المهلة العامة المحفوظة لمزامنة Google Sheets؛ وقت الاستئناف غير معروف.`;
  if (retryAt) text += `\nمزامنة Google Sheets مؤجّلة حتى نحو ${formatDeadline(Math.ceil(retryAt / 60_000) * 60_000)}.`;
  const unplacedTrainers = new Set();
  for (const [index, target] of states.entries()) {
    const { trainer: targetTrainer, month: fileMonth, state, delay, hasProblem } = target;
    const name = trainerName(targetTrainer.name);
    const success = Date.parse(state.lastSuccess);
    const result = state.legacyMapping && Number.isFinite(success)
      ? `آخر نجاح سابق: ${formatDeadline(success)}؛ لم يُتحقّق من مطابقته للربط الحالي`
      : Number.isFinite(success) ? `آخر نجاح مؤكّد: ${formatDeadline(success)}${state.pendingWrite ? '؛ لا يشمل الكتابة غير المؤكّدة' : ''}`
      : hasProblem ? 'لا يوجد نجاح مؤكّد بعد' : 'لا توجد نتيجة مزامنة مسجّلة';
    const taskDateIssue = state.issue?.code === 'record_date' &&
      Number.isSafeInteger(state.issue.taskId) && state.issue.taskId > 0;
    const planPreview = state.issue?.code === 'plan_week_conflict'
      ? planPlacementPreview(db, [target], state.issue.taskId) : null;
    // A historical conflict remains visible until the next sync, but any
    // action it suggests must still make sense for the current saved plan.
    const showCurrentPlan = state.issue?.code === 'plan_week_conflict' &&
      ((month && trainer) || !planPreview?.hasTaskCard || !('mapped' in planPreview) || !planPreview.mapped ||
        planPreview.trainerId !== targetTrainer.id || planPreview.hasDraft || planPreview.hasDueDraft || planPreview.week != null);
    let unplaced = false;
    const issue = !state.issue ? '' : showCurrentPlan
      ? `${currentPlanConflictText(db, planPreview, target, state.issue, Boolean(month && trainer), linkedPlanMonths)}. `
      : state.issue.code === 'record_link' ? `${archivedRequestIssueText(db, target, state.issue, linkedPlanMonths)}. `
      : taskDateIssue ? `${taskDateIssueText(db, target, state.issue.taskId, linkedPlanMonths)}. `
      : state.issue.code === 'record_date' && state.issue.taskId == null ? `${kpiDateIssueText(db, target, state.issue, () => { unplaced = true; })}. `
      : `${describeIssue(state.issue)}. `;
    let pending = '';
    if (state.pendingWrite && state.issue?.code !== 'write_unconfirmed') {
      pending = state.issue?.code === 'mapping_changed'
        ? 'في هذا الملف كتابة سابقة بلا تأكيد محفوظ؛ لم يُتحقّق منها بعد. '
        : 'آخر كتابة بلا تأكيد محفوظ؛ سيُعاد التحقّق من الملف قبل تكرارها. ';
    }
    const progressWarning = state.unreadableProgress
      ? 'تعذّر قراءة سجلّ تقدّم المزامنة المحفوظ؛ راجع الحالة بعد الفحص المجدول. ' : '';
    const { retryAt: fileRetryAt } = delay;
    const pauseWarning = delay.unreadable ? 'تعذّر قراءة مهلة هذا الملف المحفوظة. ' : '';
    const retry = fileRetryAt != null && fileRetryAt > (retryAt ?? 0)
      ? `؛ مؤجّل حتى نحو ${formatDeadline(Math.ceil(fileRetryAt / 60_000) * 60_000)}` : '';
    const planNotice = protectedPlanText(state.legacyMapping ? undefined : state.protectedPlanDeadlines, state.pendingWrite) + (state.unreadablePlanObservation
      ? '؛ تعذّر قراءة سجلّ المواعيد المحمية أو حالات التسليم المحمية بالكامل؛ راجع الحالة بعد الفحص المجدول' : '');
    const stalePlanNotice = protectedPlanText(state.legacyMapping ? undefined : state.stalePlanDeadlines, state.pendingWrite,
      'مواعيد قديمة بقيت للمراجعة بسبب ملاحظة ربط غير واضحة أو نتيجة محسوبة محمية');
    const planStatusNotice = protectedPlanText(state.legacyMapping ? undefined : state.protectedPlanStatuses, state.pendingWrite,
      'حالات تسليم في الخطة تختلف عن السجل المحلي وبقيت محمية');
    const staleStatusNotice = protectedPlanText(state.legacyMapping ? undefined : state.stalePlanStatuses, state.pendingWrite,
      'حالات تسليم قديمة بقيت للمراجعة بسبب ملاحظة ربط غير واضحة أو نتيجة محسوبة محمية');
    const scoreNotice = protectedScoreText(state.legacyMapping ? undefined : state.protectedScores) + (state.unreadableScoreObservation
      ? '؛ تعذّر قراءة سجلّ درجات التقييم المحمية بالكامل؛ راجع الحالة بعد الفحص المجدول' : '');
    const historicalCells = state.legacyMapping && (state.protectedPlanDeadlines || state.stalePlanDeadlines || state.protectedPlanStatuses || state.stalePlanStatuses || state.protectedScores?.length)
      ? '؛ مواقع خلايا محمية قديمة لم يُتحقّق من ربطها الحالي' : '';
    const line = `\n• ${name} · ${fileMonth}: ${pauseWarning}${issue}${pending}${progressWarning}${result}${retry}${scoreNotice}${planNotice}${stalePlanNotice}${planStatusNotice}${staleStatusNotice}${historicalCells}`;
    const overBudget = text.length + line.length > 3980;
    // Keep the ordinary report bounded, but never hide every workbook
    // behind the service notices. Pagination can carry the first row and
    // its next command even when the legacy single-message budget is full.
    if (index > 0 && overBudget) {
      text += `\nو${states.length - index} ملفات أخرى.` +
        `\nلعرض حالة أول ملف لم يظهر:\n/sync ${fileMonth} id ${targetTrainer.id}`;
      // A bounded workbook sample must not suppress trainer-wide blockers.
      if (!trainer) return text;
      break;
    }
    text += line;
    if (index === 0 && overBudget && !(month && trainer)) {
      text += `\nلمراجعة هذا الملف على حدة:\n/sync ${fileMonth} id ${targetTrainer.id}`;
    }
    if (!trainer && unplaced) unplacedTrainers.add(targetTrainer.id);
  }
  if (!trainer && unplacedTrainers.size) {
    for (const id of unplacedTrainers) {
      const command = month ? `/sync ${month} id ${id}` : `/sync id ${id}`;
      const shortcut = `\nلمراجعة تقييمات هذا المدرّب التي لم يُحدَّد شهرها: ${command}`;
      if (text.length + shortcut.length > 4096) break;
      text += shortcut;
    }
  }
  if (trainer) {
    // A previous issue identifies only one note. The scoped local count
    // can surface other blockers even before a scheduled check has seen them.
    text += trainerDateWarnings(db, trainer.id);
    const { count: uncertain, ids } = completionTimingUncertaintySummary(db, trainer.id, targets.map(target => target.month));
    if (uncertain) {
      text += `\nتكليفات مكتملة توقيت تسليمها غير محسوم محليًا: ${uncertain}؛ لا تُصنّف متأخرة لمجرّد وجود ردّ متأخر. راجع أرشيف الردود؛ هذا ليس تأكيدًا لكتابة الخلايا.`;
      // The count and a way to review it are essential; sample links
      // can stay bounded to the old budget when pagination is necessary.
      const examples = ids.length ? '\n' + (ids.length === uncertain ? 'معاينات التكليفات: ' : 'أمثلة للمعاينة: ')
        + ids.map(id => '/planpreview ' + id).join('، ') : '';
      const includeExamples = Boolean(examples && text.length + examples.length <= 4096);
      if (includeExamples) text += examples;
      if (!includeExamples || uncertain > ids.length) {
        text += `\nعرض كل حالات توقيت التسليم غير المحسوم: ${planTimingCommand(month, trainer.id)}`;
      }
    }
    const historical = new Set(states.map(({ state: { issue } }) =>
      issue?.code === 'record_date' && 'monthUnknown' in issue && issue.monthUnknown === true
        ? issue.noteId : null).filter(Number.isSafeInteger));
    if (historical.size) {
      const reviews = unplacedKpiReviewSample(db, trainer.id, historical);
      if (reviews.length) {
        const sample = '\nملاحظات أخرى لهذا المدرّب لم يُحدَّد شهرها (أمثلة للمراجعة): '
          + reviews.map(({ id, editing }) => (editing ? '/correction ' : '/kpicard ') + id).join('، ');
        if (text.length + sample.length <= 4096) text += sample;
      }
    }
  }
  return text;
}

// Telegram limits a text message to 4096 characters; use the conservative
// UTF-16 length already used by the report builder. Only split when necessary.
// Keep complete lines (including command shortcuts) whenever they fit.
function syncReplyPages(text) {
  const limit = 4096;
  if (text.length <= limit) return [text];
  const label = (page, total) => `تقرير /sync · الصفحة ${page} من ${total}\n\n`;
  const room = limit - label(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER).length;
  const pages = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + room, text.length);
    if (end < text.length) {
      const newline = text.lastIndexOf('\n', end - 1);
      if (newline >= start) end = newline + 1;
      else {
        // If an unusually long individual line cannot fit, prefer a word
        // boundary, but never split a Unicode surrogate pair.
        const space = text.lastIndexOf(' ', end - 1);
        if (space > start) end = space + 1;
        else if (/[\uD800-\uDBFF]/u.test(text[end - 1]) && /[\uDC00-\uDFFF]/u.test(text[end])) end--;
      }
    }
    pages.push(text.slice(start, end));
    start = end;
  }
  return pages.map((page, index) => label(index + 1, pages.length) + page);
}

function sendSyncReport(db, trainers, message, request, send, clock = Date.now, deployment = {}) {
  const key = `sync_report:${message.chat.id}:${message.message_id}`;
  return sendCommandReply(db, key, send, () => syncReplyPages(buildReport(db, trainers, request, clock(), { ...deployment, chatId: message.chat.id })));
}

module.exports = { parseSyncRequest, sendSyncReport, syncReplyPages, parseKpiHoldsRequest, sendKpiHoldsReport };
