'use strict';

const { validCalendarMonth } = require('./dates');
const { isForwarded, usableMessageId } = require('./archive');
const { readDirectory } = require('./db');
const { sendCommandReply } = require('./command-reply');
const { sheetTargets } = require('./trainer-sheets');
const { unlinkedPlanMonthStats, unlinkedPlanTasks, unresolvedPlanWeekPage, unlinkedKpiPage, unplacedKpiPage, planDatePage, completionTimingUncertaintyPage } = require('./trainer-sheet-data');
const { parseTrainerScope, trainersMatchingAlias, oneLineTrainerName } = require('./trainers');

const digits = value => value.replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));
const command = '/planmissing';
const conflictsCommand = '/planconflicts';
const kpiCommand = '/kpimissing';
const unplacedCommand = '/kpiunplaced';
const planDatesPrefix = '/plandates';
const timingPrefix = '/plantiming';
const reasonTokens = { تعارض: 'conflict', قالب: 'unsupported', تالف: 'unreadable', قديم: 'stale' };
const reasonToken = reason => Object.keys(reasonTokens).find(token => reasonTokens[token] === reason);
const draftTokens = { تصحيح: 'correction', موعد: 'deadline' };
const draftToken = filter => Object.keys(draftTokens).find(token => draftTokens[token] === filter);

const parsePlanMissingRequest = message => parsePlanMonthRequest(message, command);
const parsePlanConflictsRequest = message => parsePlanMonthRequest(message, conflictsCommand);
const parseKpiMissingRequest = message => parsePlanMonthRequest(message, kpiCommand);

function parsePlanMonthRequest(message, prefix) {
  if (!usableMessageId(message?.message_id) || isForwarded(message) ||
      typeof message.text !== 'string') return null;
  const text = message.text.trim();
  if (!text.startsWith(prefix) || (text.length > prefix.length && !/[\s\u0085]/u.test(text[prefix.length]))) return null;
  // Normalize copied horizontal separators without treating separate lines as one command.
  if (/[\r\n\v\f\u0085\u2028\u2029]/u.test(text)) return { splitLine: true };
  const argumentsText = text.slice(prefix.length).trim().replace(/[\t\p{Zs}]+/gu, ' ');
  const parts = argumentsText.match(/^(\S+) +(.+?)(?: +بعد +([0-9٠-٩۰-۹]+))?$/u);
  if (!parts) return {};
  const month = digits(parts[1]);
  let argument = parts[2], reason, draftFilter;
  if (prefix === conflictsCommand) {
    const filter = argument.match(/ +سبب +([^ ]+)$/u);
    if (filter) {
      if (!Object.hasOwn(reasonTokens, filter[1])) return {};
      reason = reasonTokens[filter[1]];
      argument = argument.slice(0, filter.index);
    }
    if (/(?:^| )سبب(?= |$)/u.test(argument)) return {};
  } else if (prefix === command) {
    const filter = argument.match(/ +مسود[ةه] +([^ ]+)$/u);
    if (filter) {
      if (!Object.hasOwn(draftTokens, filter[1])) return {};
      draftFilter = draftTokens[filter[1]];
      argument = argument.slice(0, filter.index);
    }
    if (/(?:^| )مسود[ةه](?= |$)/u.test(argument)) return {};
  }
  const scope = /(?:^|\s)بعد(?=\s|$)/u.test(argument) ? null : parseTrainerScope(argument);
  const after = parts[3] == null ? 0 : Number(digits(parts[3]));
  return validCalendarMonth(month) && scope && Number.isSafeInteger(after) && after >= 0
    ? { month, after, ...scope, ...(reason ? { reason } : {}), ...(draftFilter ? { draftFilter } : {}) } : {};
}

const parseKpiUnplacedRequest = message => parseTrainerDateRequest(message, unplacedCommand);
const parsePlanDatesRequest = message => parseTrainerDateRequest(message, planDatesPrefix);
function parsePlanTimingRequest(message) {
  const trainer = parseTrainerDateRequest(message, timingPrefix);
  if (trainer == null || trainer.splitLine || 'after' in trainer) return trainer;
  return parsePlanMonthRequest(message, timingPrefix);
}

function parseTrainerDateRequest(message, prefix) {
  if (!usableMessageId(message?.message_id) || isForwarded(message) ||
      typeof message.text !== 'string') return null;
  const text = message.text.trim();
  if (!text.startsWith(prefix) || (text.length > prefix.length && !/[\s\u0085]/u.test(text[prefix.length]))) return null;
  if (/[\r\n\v\f\u0085\u2028\u2029]/u.test(text)) return { splitLine: true };
  const argument = text.slice(prefix.length).trim().replace(/[\t\p{Zs}]+/gu, ' ');
  const parts = argument.match(/^(.+?)(?: +بعد +([0-9٠-٩۰-۹]+))?$/u);
  if (!parts || /(?:^| )بعد(?= |$)/u.test(parts[1])) return {};
  const scope = parseTrainerScope(parts[1]);
  const after = parts[2] == null ? 0 : Number(digits(parts[2]));
  return scope && Number.isSafeInteger(after) && after >= 0 ? { ...scope, after } : {};
}

const trainerDateCommand = (prefix, trainerId, after = 0) => `${prefix} id ${trainerId}${after > 0 ? ' بعد ' + after : ''}`;
const kpiUnplacedCommand = (trainerId, after = 0) => trainerDateCommand(unplacedCommand, trainerId, after);
const planDatesCommand = (trainerId, after = 0) => trainerDateCommand(planDatesPrefix, trainerId, after);
const planTimingCommand = (month, trainerId, after = 0) => month ? reportCommand(timingPrefix, month, trainerId, after) : trainerDateCommand(timingPrefix, trainerId, after);

const planMissingCommand = (month, trainerId, after = 0, draftFilter = null) => reportCommand(command, month, trainerId, after, draftFilter);
const planConflictsCommand = (month, trainerId, after = 0, reason = null) => reportCommand(conflictsCommand, month, trainerId, after, reason);

const kpiMissingCommand = (month, trainerId, after = 0) => reportCommand(kpiCommand, month, trainerId, after);

const planSyncCommand = (month, trainerId) => reportCommand('/sync', month, trainerId, 0);

function reportCommand(prefix, month, trainerId, after, filter = null) {
  const suffix = !filter ? '' : prefix === conflictsCommand ? ' سبب ' + reasonToken(filter) : ' مسودة ' + draftToken(filter);
  return `${prefix} ${month} id ${trainerId}${suffix}${after > 0 ? ' بعد ' + after : ''}`;
}

function foreignCursorNotice(db, prefix, month, trainerId, after, reason = null) {
  // Allow free numeric cutoffs and old positions on the same trainer's list.
  // A known task from another trainer must not hide this trainer's earlier rows.
  const table = prefix === kpiCommand ? 'messages' : 'tasks';
  if (after > 0 && db.prepare(`SELECT 1 FROM ${table} WHERE id=? AND trainer_id<>?`).get(after, trainerId)) {
    return 'رقم المتابعة لا يخصّ المدرّب المحدّد. لعرض القائمة من البداية:\n' + reportCommand(prefix, month, trainerId, 0, reason);
  }
  return null;
}

function displayTrainerName(trainer) {
  const name = oneLineTrainerName(trainer.name);
  return name.length > 100 ? name.slice(0, 99).replace(/[\uD800-\uDBFF]$/u, '') + '…' : name;
}

function buildReport(db, trainers, { month, alias, localId, after, splitLine, reason, draftFilter }, prefix = command) {
  const conflicts = prefix === conflictsCommand, kpi = prefix === kpiCommand;
  const pageCommand = kpi ? kpiMissingCommand : conflicts ? (month, trainer, after = 0) => planConflictsCommand(month, trainer, after, reason) : (month, trainer, after = 0) => planMissingCommand(month, trainer, after, draftFilter);
  if (splitLine) return `اكتب الأمر في سطر واحد، مثل ${prefix} 2026-01 id a.`;
  if (!month && kpi) return 'استخدم /kpimissing 2026-01 id a أو /kpimissing 2026-01 #أحمد لعرض تقييمات شهر ومدرّب محدّدَين.';
  if (!month) return `استخدم ${prefix} 2026-01 id a أو ${prefix} 2026-01 #أحمد لعرض تكليفات شهر ومدرّب محدّدَين.` +
    (conflicts ? '\nللتصفية أضف سبب تعارض أو سبب قالب أو سبب تالف أو سبب قديم.' : '\nللتصفية أضف مسودة تصحيح أو مسودة موعد.');
  let directory, targets;
  try { directory = readDirectory(trainers); targets = sheetTargets(trainers); }
  catch { return kpi ? 'تعذّر التحقّق من ربط ملفات التقييم. راجع /sync.' : 'تعذّر التحقّق من ربط ملفات الخطة. راجع /sync.'; }
  const matches = localId ? [directory.get(localId)].filter(Boolean) : trainersMatchingAlias([...directory.values()], alias);
  if (!matches.length) return 'لم أجد مدرّبًا مطابقًا في الإعدادات.';
  if (matches.length > 1) {
    // A cursor cannot identify the trainer's report until their scope is resolved.
    const heading = after > 0 ? 'وجدت أكثر من مدرّب. اختر بالمعرّف المحلي لعرض قائمته من البداية:'
      : 'وجدت أكثر من مدرّب. اختر بالمعرّف المحلي:';
    const choices = matches.slice(0, 10);
    const lines = [heading];
    for (const trainer of choices) {
      lines.push(`• ${displayTrainerName(trainer)} · id ${trainer.id}`, pageCommand(month, trainer.id));
    }
    if (matches.length > choices.length) lines.push(`عُرض أول ${choices.length} مدرّبين. استخدم الاسم الكامل أو المعرّف المحلي لتضييق النتائج.`);
    return lines.join('\n');
  }

  const trainer = matches[0];
  if (conflicts) return buildConflicts(db, targets, trainer, month, after, reason);
  const linkedMonths = new Set(targets.filter(target => target.trainer.id === trainer.id).map(target => target.month));
  if (kpi) return buildKpiMissing(db, trainer, linkedMonths, month, after);
  if (!linkedMonths.size) return 'ليس لهذا المدرّب أي ملف خطة مرتبط. اربط ملف الشهر في دليل المدرّبين إذا كان يستخدم Google Sheets.';
  if (linkedMonths.has(month)) return `لهذا الشهر ملف خطة مرتبط بالفعل. لمعرفة حالته: ${planSyncCommand(month, trainer.id)}`;
  const notice = foreignCursorNotice(db, command, month, trainer.id, after, draftFilter);
  if (notice) return notice;
  const rows = unlinkedPlanTasks(db, trainer.id, linkedMonths, month, after, 11, draftFilter);
  // Count the whole matching month only at the start of the list, using
  // exactly the same saved-date and request-link rules as /sync.
  const stats = after === 0 ? unlinkedPlanMonthStats(db, trainer.id, linkedMonths, month, true, draftFilter) : null;
  const total = stats?.count ?? null;
  const filterLabel = draftFilter ? 'المسودّة المحدّدة: ' + (draftFilter === 'correction' ? 'تصحيح' : 'موعد لم يُحفظ') : null;
  const allDrafts = 'كل التكليفات: ' + planMissingCommand(month, trainer.id);
  const restart = after > 0 ? 'بداية القائمة: ' + pageCommand(month, trainer.id) : null;
  if (!rows.length) return ['لا توجد تكليفات أخرى تنتظر ربط ملف الخطة لهذا المدرّب والشهر.',
    ...(filterLabel ? [filterLabel] : []), ...(total == null ? [] : [`إجمالي التكليفات المطابقة محليًا: ${total}`]),
    ...(restart ? [restart] : []), ...(draftFilter ? [allDrafts] : [])].join('\n');
  const name = displayTrainerName(trainer);
  const sourceLabels = { deadline: 'الموعد المحفوظ', original: 'تاريخ الطلب', receipt: 'وقت التحويل' };
  const page = rows.slice(0, 10);
  const lines = [`تكليفات محفوظة بلا ملف خطة · ${name} · ${month} (بتوقيت القدس)`,
    ...(filterLabel ? [filterLabel] : []),
    ...(total == null ? [] : [`إجمالي التكليفات المطابقة محليًا: ${total}`]),
    ...(stats?.corrections ? [`تحتاج مراجعة مسودّة تصحيح قبل ربط الملف: ${stats.corrections}`] : []),
    ...(stats?.deadlines ? [`اختيارات موعد لم تُحفظ بعد (الشهر المحفوظ): ${stats.deadlines}`] : []),
    ...(stats?.corrections && stats?.deadlines ? ['قد يشمل العددان التكليف نفسه.'] : []),
    `عدد التكليفات في هذه الصفحة: ${page.length}`,
    ...page.map(({ id, can_open, unrecorded, day, source, hasDueDraft, hasDraft }) => {
      const reason = `${sourceLabels[source]}: ${day}`;
      const row = can_open ? `• /task ${id} · ${reason}`
        : `• #${id} · ${reason} · ${unrecorded ? 'الطلب غير مسجّل' : 'ربط قديم'}؛ راجع رقم الرسالة في الأرشيف`;
      return `${row} · /planpreview ${id}` + (hasDraft ? ' · راجع مسودّة التصحيح قبل ربط الملف' : '') + (hasDueDraft ? ' · اختيار الموعد لم يُحفظ بعد' : '');
    })];
  if (stats?.corrections || page.some(row => row.hasDraft)) lines.push(`مسودّات هذا المدرّب: /pending تصحيح id ${trainer.id}`);
  if (rows.length > 10) lines.push('التالي: ' + planMissingCommand(month, trainer.id, rows[9].id, draftFilter));
  if (restart) lines.push(restart);
  if (draftFilter) lines.push(allDrafts);
  else if (stats) {
    if (stats.corrections) lines.push('عرض مسودّات التصحيح: ' + planMissingCommand(month, trainer.id, 0, 'correction'));
    if (stats.deadlines) lines.push('عرض اختيارات الموعد: ' + planMissingCommand(month, trainer.id, 0, 'deadline'));
  }
  return lines.join('\n');
}

function buildConflicts(db, targets, trainer, month, after, reason = null) {
  const trainerTargets = targets.filter(entry => entry.trainer.id === trainer.id);
  const target = trainerTargets.find(entry => entry.month === month);
  const sync = planSyncCommand(month, trainer.id);
  if (!target) {
    const lines = ['لا يوجد ملف خطة مرتبط لهذا المدرّب والشهر.'];
    // A cursor on a different list could skip unrelated missing-plan rows.
    if (trainerTargets.length) lines.push(`تكليفات تنتظر ربط الملف: ${planMissingCommand(month, trainer.id)}`);
    lines.push(`آخر حالة مسجّلة: ${sync}`);
    return lines.join('\n');
  }
  const notice = foreignCursorNotice(db, conflictsCommand, month, trainer.id, after, reason);
  if (notice) return notice;
  const { rows, total, reasons, draftCounts } = unresolvedPlanWeekPage(db, target, after, 11, after === 0, reason);
  const name = displayTrainerName(trainer);
  const labels = { conflict: 'أسابيع متعارضة في الطلب', unsupported: 'الأسبوع خارج نطاق القالب',
    unreadable: 'اختيار الأسبوع المحفوظ غير قابل للقراءة', stale: 'اختيار الأسبوع المحفوظ لا يطابق الربط الحالي' };
  const page = rows.slice(0, 10);
  const countLine = [ ...(reason ? [`السبب المحدّد: ${labels[reason]}`] : []),
    ...(total == null ? [] : [`إجمالي تعارضات الأسابيع محليًا: ${total}`]) ];
  // Summarize only the full first-page scan, not a partial continuation.
  const reasonSummary = reasons ? Object.entries(labels)
    .filter(([key]) => reasons.has(key))
    .map(([key, label]) => `${label}: ${reasons.get(key)}`).join(' · ') : '';
  if (reasonSummary) countLine.push('حسب السبب: ' + reasonSummary);
  if (draftCounts?.corrections) countLine.push(`تحتاج مراجعة مسودّة تصحيح قبل اختيار الأسبوع: ${draftCounts.corrections}`);
  if (draftCounts?.deadlines) countLine.push(`اختيارات موعد لم تُحفظ بعد (الشهر المحفوظ): ${draftCounts.deadlines}`);
  if (draftCounts?.corrections && draftCounts?.deadlines) countLine.push('قد يشمل العددان التكليف نفسه.');
  const lines = page.length ? [`تعارضات أسابيع الخطة · ${name} · ${month} (بتوقيت القدس)`,
    ...countLine, `عدد التعارضات في هذه الصفحة: ${page.length}`,
    ...page.map(({ id, problem, hasDraft, hasDueDraft }) => `• ${labels[problem]} · /planpreview ${id}` +
      (hasDraft ? ' · راجع مسودّة التصحيح قبل اختيار الأسبوع' : ` · للاختيار: /planweek ${id} مع رقم الأسبوع`) +
      (hasDueDraft ? ' · اختيار الموعد لم يُحفظ بعد؛ القائمة تخصّ الشهر المحفوظ' : ''))]
    : ['لا توجد تعارضات أسابيع أخرى ضمن هذا العرض.', ...countLine];
  if (draftCounts?.corrections || page.some(row => row.hasDraft)) lines.push(`مسودّات هذا المدرّب: /pending تصحيح id ${trainer.id}`);
  if (rows.length > 10) lines.push('التالي: ' + planConflictsCommand(month, trainer.id, rows[9].id, reason));
  if (after > 0) lines.push('بداية القائمة: ' + planConflictsCommand(month, trainer.id, 0, reason));
  // Commands are based on the resolved local ID and start a fresh list,
  // never carry a cursor from a different reason.
  if (reason) {
    lines.push('كل الأسباب: ' + planConflictsCommand(month, trainer.id));
  } else if (reasons?.size) {
    lines.push('للتصفية حسب السبب:');
    for (const [key, label] of Object.entries(labels)) {
      if (reasons.has(key)) lines.push(`${label}: ${planConflictsCommand(month, trainer.id, 0, key)}`);
    }
  }
  lines.push(`هذه قائمة محلية لتعارضات الأسابيع فقط. حالة الملف وأي مشكلة أخرى: ${sync}`);
  return lines.join('\n');
}

function buildKpiMissing(db, trainer, linkedMonths, month, after) {
  const sync = planSyncCommand(month, trainer.id);
  if (linkedMonths.has(month)) return `لهذا الشهر ملف تقييم مرتبط بالفعل. لمعرفة حالته: ${sync}`;
  const notice = foreignCursorNotice(db, kpiCommand, month, trainer.id, after);
  if (notice) return notice;
  const { rows, stats } = unlinkedKpiPage(db, trainer.id, linkedMonths, month, after);
  const page = rows.slice(0, 10);
  const lines = [`تقييمات محفوظة بلا ملف شهر مرتبط · ${displayTrainerName(trainer)} · ${month} (بتوقيت القدس)`];
  if (stats) {
    lines.push(`إجمالي مدخلات التقييم المطابقة محليًا: ${stats.count}`);
    if (stats.badDates) lines.push(`تواريخ محفوظة تحتاج مراجعة: ${stats.badDates}`);
    if (stats.corrections) lines.push(`مسودّات تصحيح لم تُطبّق بعد: ${stats.corrections}`);
  }
  if (page.length) {
    lines.push(`عدد المدخلات في هذه الصفحة: ${page.length}`);
    for (const { id, badDate, editing } of page) {
      const card = !Number.isSafeInteger(id) || id <= 0 ? 'رقم رسالة غير صالح؛ راجع الأرشيف'
        : editing ? `/correction ${id} · مسودّة تصحيح لم تُطبّق` : `/kpicard ${id}`;
      lines.push('• ' + card + (badDate ? ' · تاريخ محفوظ يحتاج مراجعة' : ''));
    }
  } else lines.push('لا توجد مدخلات تقييم أخرى ضمن هذا العرض.');
  if (stats?.corrections || page.some(row => row.editing)) lines.push(`مسودّات هذا المدرّب: /pending تصحيح id ${trainer.id}`);
  if (rows.length > 10 && Number.isSafeInteger(page.at(-1).id) && page.at(-1).id > 0) lines.push('التالي: ' + kpiMissingCommand(month, trainer.id, page.at(-1).id));
  if (after > 0) lines.push('بداية القائمة: ' + kpiMissingCommand(month, trainer.id));
  lines.push(`هذه قائمة محلية فقط ولا تؤكّد كتابة تقييم. الربط وحالته: ${sync}`);
  return lines.join('\n');
}

function buildTrainerDateReport(db, trainers, { month, alias, localId, after, splitLine }, prefix = unplacedCommand) {
  const timing = prefix === timingPrefix, plan = prefix === planDatesPrefix || timing;
  const pageCommand = timing ? (id, cursor = 0) => planTimingCommand(month, id, cursor) : plan ? planDatesCommand : kpiUnplacedCommand;
  if (splitLine) return `اكتب الأمر في سطر واحد، مثل ${prefix} id a.`;
  if (!localId && !alias) return `استخدم ${prefix} id a أو ${prefix} #أحمد لعرض ${timing ? 'تكليفات مكتملة توقيت تسليمها غير محسوم.' : plan ? 'تكليفات مدرّب محدّد لم يُحدَّد شهر خطتها.' : 'تقييمات مدرّب محدّد لم يُحدَّد شهرها.'}`;
  let directory, targets;
  try { directory = readDirectory(trainers); targets = sheetTargets(trainers); }
  catch { return plan ? 'تعذّر التحقّق من ربط ملفات الخطة. راجع /sync.' : 'تعذّر التحقّق من ربط ملفات التقييم. راجع /sync.'; }
  const matches = localId ? [directory.get(localId)].filter(Boolean) : trainersMatchingAlias([...directory.values()], alias);
  if (!matches.length) return 'لم أجد مدرّبًا مطابقًا في الإعدادات.';
  if (matches.length > 1) {
    const lines = ['وجدت أكثر من مدرّب. اختر بالمعرّف المحلي لعرض قائمته من البداية:'];
    for (const trainer of matches.slice(0, 10)) lines.push(`• ${displayTrainerName(trainer)} · id ${trainer.id}`, pageCommand(trainer.id));
    if (matches.length > 10) lines.push('عُرض أول 10 مدرّبين. استخدم الاسم الكامل أو المعرّف المحلي لتضييق النتائج.');
    return lines.join('\n');
  }
  const trainer = matches[0], sync = `/sync id ${trainer.id}`;
  if (!targets.some(target => target.trainer.id === trainer.id)) {
    return `ليس لهذا المدرّب أي ملف Google Sheets مرتبط؛ لا نفترض أن ${plan ? 'تكليفاته' : 'تقييماته'} مخصّصة للمزامنة. حالة الربط: ${sync}`;
  }
  const table = plan ? 'tasks' : 'messages';
  if (after > 0 && db.prepare(`SELECT 1 FROM ${table} WHERE id=? AND trainer_id<>?`).get(after, trainer.id)) {
    return 'رقم المتابعة لا يخصّ المدرّب المحدّد. لعرض القائمة من البداية:\n' + pageCommand(trainer.id);
  }
  if (timing) return buildPlanTimingPage(db, trainer, targets, month, after);
  if (plan) return buildPlanDatePage(db, trainer, after, sync);
  const { rows, stats } = unplacedKpiPage(db, trainer.id, after);
  const page = rows.slice(0, 10);
  const lines = [`تقييمات محفوظة لم يُحدَّد شهرها · ${displayTrainerName(trainer)}`];
  if (stats) {
    lines.push(`إجمالي التقييمات المطابقة محليًا: ${stats.count}`);
    if (stats.corrections) lines.push(`مسودّات تصحيح غير مطبّقة: ${stats.corrections}`);
  }
  if (page.length) {
    lines.push(`عدد التقييمات في هذه الصفحة: ${page.length}`);
    for (const { id, editing } of page) {
      const card = !Number.isSafeInteger(id) || id <= 0 ? 'رقم رسالة غير صالح؛ راجع الأرشيف'
        : editing ? `/correction ${id} · مسودّة تصحيح لم تُطبّق` : `/kpicard ${id}`;
      lines.push('• ' + card + ' · تعذّر تحديد الشهر من التاريخ المحفوظ');
    }
  } else lines.push('لا توجد تقييمات أخرى ضمن هذا العرض.');
  if (stats?.corrections || page.some(row => row.editing)) lines.push(`مسودّات هذا المدرّب: /pending تصحيح id ${trainer.id}`);
  if (rows.length > 10 && Number.isSafeInteger(page.at(-1).id) && page.at(-1).id > 0) lines.push('التالي: ' + pageCommand(trainer.id, page.at(-1).id));
  if (after > 0) lines.push('بداية القائمة: ' + pageCommand(trainer.id));
  lines.push(`راجع التاريخ في الأرشيف دون تخمين الشهر. هذا عرض محلي لا يبدأ المزامنة؛ آخر حالة: ${sync}`);
  return lines.join('\n');
}

function sendKpiUnplacedReport(db, trainers, message, request, send, runtime = 'n8n') {
  return sendCommandReply(db, `kpi_unplaced_report:${message.chat.id}:${message.message_id}`, send,
    () => runtime === 'Cloudflare' ? 'عرض تقييمات Google Sheets التي لم يُحدَّد شهرها متاح في n8n فقط.'
      : buildTrainerDateReport(db, trainers, request));
}

function buildPlanDatePage(db, trainer, after, sync) {
  const { rows, stats } = planDatePage(db, trainer.id, after);
  const page = rows.slice(0, 10);
  const lines = [`تكليفات محفوظة لا يمكن تحديد شهر خطتها · ${displayTrainerName(trainer)}`];
  if (stats) {
    lines.push(`إجمالي التكليفات المطابقة محليًا: ${stats.count} · منها مكتملة: ${stats.completed}`);
    lines.push(`مواعيد محفوظة غير صالحة: ${stats.deadlines} · بلا موعد أو تاريخ طلب صالح: ${stats.requests}`);
    if (stats.corrections) lines.push(`مسودّات تصحيح غير مطبّقة: ${stats.corrections}`);
    if (stats.deadlineDrafts) lines.push(`اختيارات موعد لم تُحفظ: ${stats.deadlineDrafts}`);
  }
  if (page.length) {
    lines.push(`عدد التكليفات في هذه الصفحة: ${page.length}`);
    for (const row of page) {
      const { id, reason, completed, canOpen, hasDraft, hasDueDraft } = row;
      const card = !Number.isSafeInteger(id) || id <= 0 ? 'رقم تكليف غير صالح؛ راجع الأرشيف'
        : `/planpreview ${id}` + (canOpen ? ` · /task ${id}` : ' · الطلب لا يملك بطاقة تكليف قابلة للفتح؛ راجع الأرشيف');
      lines.push('• ' + card + (completed ? ' · مكتمل' : '') +
        (reason === 'deadline' ? ' · موعد محفوظ غير صالح' : ' · بلا موعد أو تاريخ طلب صالح') +
        (hasDraft ? ' · مسودّة تصحيح لم تُطبّق' : '') + (hasDueDraft ? ' · اختيار موعد لم يُحفظ' : ''));
    }
  } else lines.push('لا توجد تكليفات أخرى ضمن هذا العرض.');
  if (stats?.corrections || page.some(row => row.hasDraft)) lines.push(`مسودّات هذا المدرّب: /pending تصحيح id ${trainer.id}`);
  if (rows.length > 10 && Number.isSafeInteger(page.at(-1).id) && page.at(-1).id > 0) lines.push('التالي: ' + planDatesCommand(trainer.id, page.at(-1).id));
  if (after > 0) lines.push('بداية القائمة: ' + planDatesCommand(trainer.id));
  lines.push(`راجع تاريخ الطلب والموعد في الأرشيف دون تخمينهما. هذا عرض محلي لا يغيّر موعدًا ولا يبدأ المزامنة؛ آخر حالة: ${sync}`);
  return lines.join('\n');
}

function buildPlanTimingPage(db, trainer, targets, month, after) {
  const sync = month ? planSyncCommand(month, trainer.id) : `/sync id ${trainer.id}`;
  const months = targets.filter(target => target.trainer.id === trainer.id && (!month || target.month === month)).map(target => target.month);
  if (!months.length) return `لا يوجد ملف خطة مرتبط لهذا المدرّب والشهر. حالة الربط: ${sync}`;
  const { count, ids } = completionTimingUncertaintyPage(db, trainer.id, months, after);
  const page = ids.slice(0, 10);
  const lines = [`تكليفات مكتملة توقيت تسليمها غير محسوم · ${displayTrainerName(trainer)} · ${month || 'كل الأشهر المرتبطة'}`];
  if (count != null) lines.push(`إجمالي التكليفات المطابقة محليًا: ${count}`);
  if (page.length) {
    lines.push(`عدد التكليفات في هذه الصفحة: ${page.length}`);
    lines.push(...page.map(id => `• /planpreview ${id}`));
  } else lines.push('لا توجد تكليفات أخرى ضمن هذا العرض.');
  if (ids.length > 10) lines.push('التالي: ' + planTimingCommand(month, trainer.id, page.at(-1)));
  if (after > 0) lines.push('بداية القائمة: ' + planTimingCommand(month, trainer.id));
  lines.push(`التكليفات مكتملة؛ لا نعتبرها متأخرة دون دليل. هذه معاينة محلية لا تبدأ المزامنة؛ آخر حالة: ${sync}`);
  return lines.join('\n');
}

function sendPlanTimingReport(db, trainers, message, request, send, runtime = 'n8n') {
  return sendCommandReply(db, `plan_timing_report:${message.chat.id}:${message.message_id}`, send,
    () => runtime === 'Cloudflare' ? 'عرض توقيت تسليم تكليفات خطة Google Sheets متاح في n8n فقط.'
      : buildTrainerDateReport(db, trainers, request, timingPrefix));
}

function sendPlanDatesReport(db, trainers, message, request, send, runtime = 'n8n') {
  return sendCommandReply(db, `plan_dates_report:${message.chat.id}:${message.message_id}`, send,
    () => runtime === 'Cloudflare' ? 'عرض تكليفات خطة Google Sheets التي لم يُحدَّد شهرها متاح في n8n فقط.'
      : buildTrainerDateReport(db, trainers, request, planDatesPrefix));
}

function sendKpiMissingReport(db, trainers, message, request, send, runtime = 'n8n') {
  return sendCommandReply(db, `kpi_missing_report:${message.chat.id}:${message.message_id}`, send,
    () => runtime === 'Cloudflare' ? 'عرض التقييمات بلا ملف شهر في Google Sheets متاح في n8n فقط.'
      : buildReport(db, trainers, request, kpiCommand));
}

function sendPlanConflictsReport(db, trainers, message, request, send, runtime = 'n8n') {
  return sendCommandReply(db, `plan_conflicts_report:${message.chat.id}:${message.message_id}`, send,
    () => runtime === 'Cloudflare' ? 'عرض تعارضات أسابيع خطة Google Sheets متاح في n8n فقط.'
      : buildReport(db, trainers, request, conflictsCommand));
}

function sendPlanMissingReport(db, trainers, message, request, send, runtime = 'n8n') {
  return sendCommandReply(db, `plan_missing_report:${message.chat.id}:${message.message_id}`, send,
    () => runtime === 'Cloudflare' ? 'عرض التكليفات بلا ملف خطة في Google Sheets متاح في n8n فقط.' : buildReport(db, trainers, request));
}

module.exports = { parsePlanTimingRequest, sendPlanTimingReport, planTimingCommand, parsePlanDatesRequest, sendPlanDatesReport, planDatesCommand, parseKpiUnplacedRequest, sendKpiUnplacedReport, kpiUnplacedCommand, parseKpiMissingRequest, sendKpiMissingReport, kpiMissingCommand, parsePlanMissingRequest, sendPlanMissingReport, planMissingCommand, parsePlanConflictsRequest, sendPlanConflictsReport, planConflictsCommand, planSyncCommand };
