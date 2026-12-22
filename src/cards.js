'use strict';
const { trainerChoices, trainerIdentity, formerTrainerReplySelection } = require('./trainers');
const { candidates, requestAfterReply, unproposedDeliveryIssue, prioritizeDeliveryChoices, deliveryProposalConflict, confirmedLink, replyOutcome, reportsDeliveryAccessFailure, isFrontedReportReply, reportsNamedFormatCorrection } = require('./replies');
const { duePrompt, formatDeadline, formatSavedDeadline, readDueDraft } = require('./dates');
const { kpiHoldRecordWarning } = require('./kpi-hold-receipt');
const { inspectKpi, inspectKpiGroup, legacyRecordedKpiReason, hasNumberedKpiHeading, groupedKpiAcknowledged, explicitKpiArchiveDateStatus, implicitKpiPeriod } = require('./trainer-sheet-data');
const { sqlExactInstant, sqlDeadline, instantMillis } = require('./sql-timestamps');
const { readCorrectionDraft, correctionTrainerUnavailable } = require('./corrections');

const { statuses, types } = require('./labels');
const { isDeadlineRemovalRequest, isDeliveryProhibition } = require('./assignments');
const { messageBodyForIntent } = require('./arabic-message');

function clipText(text, limit) {
  if (text.length <= limit) return text;
  // Keep the UTF-16 length limit without emitting half of a surrogate pair.
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

function displayName(name, limit) {
  const line = name.replace(/\s+/gu, ' ').trim();
  return line.length <= limit ? line : clipText(line, limit - 1) + '…';
}

function taskOptionLabel(task) {
  const day = instant => formatDeadline(instantMillis(instant)).slice(0, 10);
  const hint = task.due_instant != null ? `موعد ${day(task.due_instant)}`
    : task.due_at ? 'موعد غير صالح'
    : task.requested_instant != null ? `أُرسل ${day(task.requested_instant)}`
    : task.forwarded_instant != null ? `حُوّل ${day(task.forwarded_instant)}` : 'بلا موعد';
  const prefix = `#${task.id} ${hint} · `;
  // Keep the date and task number visible on the button even for long titles.
  return prefix + displayName(task.title, 64 - prefix.length);
}

const replyOutcomeLabel = outcome => outcome === 'done' ? 'تسليم' : 'متابعة';

function confirmedOutcomeWarning(id, text, saved) {
  if (typeof text !== 'string' || (saved !== 'done' && saved !== 'followup')) return null;
  const current = replyOutcome(text);
  if (current === saved) return null;
  return `مراجعة الردّ #${id}: المحفوظ «${replyOutcomeLabel(saved)}»، والتصنيف الحالي «${replyOutcomeLabel(current)}». لم تتغيّر حالة التكليف.`;
}

function renderCardDelivery(db, m, view = {}) {
  const draft = readCorrectionDraft(m.draft, m.id);
  const damagedDraft = m.draft != null && !draft;
  const unavailableTrainer = draft && correctionTrainerUnavailable(db, m, draft);
  const trainer = draft ? draft.trainer_id : m.trainer_id;
  const type = draft ? draft.type : m.type;
  const link = draft ? draft.task_id : (m.task_id ?? m.candidate_id);
  // A stale suggestion must not display another trainer's task or invite confirmation.
  const task = link == null ? null : db.prepare(`SELECT t.*, ${sqlExactInstant('m.original_at')} AS requested_instant,
    ${sqlDeadline('t.due_at')} AS due_instant, reply.original_text AS last_reply_text,
    reply.outcome AS last_reply_outcome FROM tasks t
    LEFT JOIN messages m ON m.id=t.id AND m.type='request'
    LEFT JOIN messages reply ON reply.id=t.last_reply_id AND ${confirmedLink('reply', 't')}
    WHERE t.id=? AND t.trainer_id=?`).get(link, trainer);
  const deadline = instantMillis(task?.due_instant);
  const pages = m.original_text.match(/[\s\S]{1,1500}/gu) || [''];
  const textPage = Math.min(Math.max(view.textPage || 0, 0), pages.length - 1);
  const person = trainerIdentity(db, trainer);
  const retiredIntake = !draft && !damagedDraft && type === 'unknown' && m.review === 'pending'
    && m.task_id == null && person?.active === 0;
  const trainerBadge = (retiredIntake || (type === 'reply' && person?.active === 0)) ? ' · سابق' : '';
  const lines = [`رسالة #${m.id} · ${types[type]}`, m.original_text.trim() ? pages[textPage] : 'لا يوجد نصّ أو تعليق محفوظ لهذه الرسالة.',
    'المدرب: ' + displayName(person?.name ?? 'غير محدد', 160 - trainerBadge.length) + trainerBadge];
  const rows = [];
  let replyToForward = m.original_text === '' && m.type === 'unknown' && m.review === 'pending'
    && m.task_id == null && m.draft == null;
  const finish = () => ({
    card: { text: clipText(lines.join('\n'), 4096), reply_markup: { inline_keyboard: rows } },
    replyToForward,
  });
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
  if (m.type === 'reply' && m.review === 'excluded') {
    lines.push('محفوظ في الأرشيف دون ربط بتكليف. أُخرج من قائمة المراجعة.');
    rows.push([button('إرجاع إلى المراجعة', 'restoreReview')]);
    return finish();
  }
  if (!trainer) {
    if (m.origin_name && !m.origin_user_id) lines.push('اسم المصدر المقترح: ' + displayName(m.origin_name, 160));
    if (!damagedDraft) lines.push('حدّد المدرب المعني، أو ردّ على هذه البطاقة بوسم المدرب.');
  }
  if (task) {
    lines.push(`التكليف #${task.id}: ${clipText(task.title, 300)}`, statuses[task.status],
      'الموعد: ' + (Number.isFinite(deadline) ? formatSavedDeadline(deadline)
        : task.due_at ? 'تاريخ غير صالح؛ عدّل الموعد أو أزله.' : 'غير محدد'));
    if (type === 'reply' && (draft || m.review !== 'confirmed') && requestAfterReply(task, m)) {
      lines.push('تنبيه: هذا التكليف أُرسل بعد هذا الرد. تأكّد من الاختيار قبل الربط.');
    }
    if (task.last_reply_text != null) lines.push('آخر ردّ مؤكّد: ' + clipText(task.last_reply_text, 300));
    if (!draft && !damagedDraft && type === 'request' && m.id === task.id) {
      // Inspect only the already-joined latest reply; never rewrite a prior decision on view.
      const warning = confirmedOutcomeWarning(task.last_reply_id, task.last_reply_text, task.last_reply_outcome);
      if (warning) lines.push(warning, `لفتح بطاقة الردّ: /reply ${task.last_reply_id}`);
    }
    if (!draft && !damagedDraft && type === 'request' && m.id === task.id && task.status === 'done'
        && task.last_reply_outcome === 'followup' && task.last_reply_text != null
        && reportsDeliveryAccessFailure(task.last_reply_text)) {
      lines.push('آخر ردّ مؤكّد يبلّغ عن مشكلة وصول؛ يبقى التكليف منجَزًا ولا يُعاد تشغيل تذكيره.');
    }
  }
  if (damagedDraft) {
    lines.push('تعذّر قراءة مسودّة التصحيح؛ لم تتغيّر البيانات المؤكّدة.');
    rows.push([button('إلغاء مسودّة التصحيح', 'cancel')]);
    return finish();
  }
  if (unavailableTrainer) lines.push('المدرب المختار لم يعد نشطًا؛ اختر مدربًا آخر أو ألغِ المسودّة. لم تتغيّر البيانات المؤكّدة.');
  else if (draft) lines.push('راجِع التعديل ثم أكّده لتطبيقه.');
  else if (type === 'reply') lines.push(m.review === 'confirmed' ? 'تم تأكيد الربط' : 'بانتظار التأكيد');
  const pendingReply = !draft && type === 'reply' && m.review === 'pending' && m.task_id == null;
  // An upgrade can change the classifier without changing saved proposals.
  // Render the same outcome confirmation will use, without updating the queue.
  const previewOutcome = type === 'reply' && (pendingReply || (draft && !unavailableTrainer))
    ? replyOutcome(m.original_text) : null;
  if (pendingReply && previewOutcome !== m.outcome) {
    lines.push('التصنيف الحالي قبل التأكيد: ' + replyOutcomeLabel(previewOutcome));
  }
  if (type === 'reply' && m.review === 'confirmed' && task) {
    if (!draft && m.task_id === task.id) {
      const warning = confirmedOutcomeWarning(m.id, m.original_text, m.outcome);
      if (warning) lines.push(warning);
    } else if (draft && previewOutcome != null && previewOutcome !== m.outcome) {
      lines.push('التصنيف المقترح بعد تأكيد التعديل: ' + replyOutcomeLabel(previewOutcome));
    }
  }
  const deliveryConflict = pendingReply && task ? deliveryProposalConflict(db, m) : null;
  if (pendingReply && task && !deliveryConflict && previewOutcome === 'done'
      && reportsNamedFormatCorrection(m.original_text)) {
    replyToForward = true;
    lines.push('الاقتراح مبني على وصف إعادة الإرسال؛ تحقّق من الملف في الرسالة المحوّلة قبل التأكيد.');
  }
  if (deliveryConflict) {
    const { suggestedId, noMatch } = deliveryConflict;
    lines.push(noMatch
      ? 'لا يوجد تكليف مطابق لاسم التقرير. لم يُطبَّق الاقتراح المحفوظ. راجع «اختيار تكليف آخر» إذا كنت تعرف التكليف الصحيح.'
      : suggestedId == null
        ? 'الاقتراح المحفوظ قد يشير إلى العمل الآخر، وهناك أكثر من تكليف يطابق التسليم. اضغط «اختيار تكليف آخر» وراجع الاختيار قبل التأكيد.'
        : `الاقتراح المحفوظ قد يشير إلى العمل الآخر. يبدو أن الردّ يخصّ التكليف #${suggestedId}؛ راجع «اختيار تكليف آخر» قبل التأكيد.`);
  }
  if (type === 'reply' && task?.status === 'done' && !unavailableTrainer
      && reportsDeliveryAccessFailure(m.original_text)) {
    if (!draft && m.review === 'confirmed' && m.outcome === 'followup' && m.task_id === task.id) {
      lines.push('هذا البلاغ لا يعيد فتح التكليف ولا يشغّل التذكير؛ يبقى التسليم السابق مؤكّدًا.');
    } else if (previewOutcome === 'followup' && (draft || m.candidate_id === task.id)) {
      lines.push('إذا أكّدت الربط، لن يُفتح التكليف من جديد ولن يُشغّل تذكيره.');
    }
  }
  if (type === 'reply' && !task) {
    const issue = pendingReply && trainer ? unproposedDeliveryIssue(db, m) : null;
    lines.push(issue?.kind === 'noMatch'
      ? 'لا يوجد تكليف مطابق لاسم التقرير وقت هذا الردّ. راجع «اختيار تكليف» إذا كنت تعرف التكليف الصحيح.'
      : issue?.kind === 'ambiguous'
        ? 'أكثر من تكليف يطابق العمل المسلَّم المذكور في الردّ. اضغط «اختيار تكليف»، ثم راجع الاختيار وأكّده.'
        : issue?.kind === 'unique'
          ? `التكليف المطابق الآن #${issue.taskId}. لم يُربط الردّ؛ اضغط «اختيار تكليف» وراجعه قبل التأكيد.`
          : issue?.kind === 'unknownOrder'
            ? 'تعذّر التحقّق من ترتيب الطلب والردّ لأن التاريخ الأصلي لأحدهما غير متاح أو غير صالح. لم يُقترح تكليف؛ راجع الطلب قبل الاختيار.'
            : 'لا يوجد تكليف محدد للربط.');
  }
  const kpiCard = type === 'unknown' || type === 'note';
  const kpi = kpiCard ? inspectKpi(m.original_text) : null;
  const alreadyRecordedNote = m.type === 'note' && m.review === 'recorded';
  const grouped = kpiCard && !alreadyRecordedNote ? inspectKpiGroup(m.original_text) : null;
  const intakeScore = m.type === 'unknown' && m.review === 'pending' && kpi?.entry?.score != null && !grouped;
  const needsScoreTrainer = intakeScore && draft?.type === 'note' && !trainer;
  if (intakeScore && !draft) {
    const pickTrainer = trainer ? '' : 'حدّد المدرّب أولًا. ';
    lines.push(`لم يُسجّل هذا التقييم بعد. ${pickTrainer}اختر نوع «ملاحظة»، ثم اضغط «تأكيد التعديل».`);
  }
  const legacyKpiReason = alreadyRecordedNote && !draft && kpi?.entry ? legacyRecordedKpiReason(m.original_text) : null;
  if (legacyKpiReason === 'fence') {
    lines.push('مراجعة تقييم قديم: توجد أكثر من درجة في رسالة محفوظة بعلامة كود غير مغلقة. راجع الدرجات قبل الاعتماد عليها؛ لم يغيّر فتح البطاقة طريقة مزامنة السجل القديم.');
  } else if (legacyKpiReason === 'percentage_phrase') {
    lines.push('مراجعة تقييم قديم: تضمّ الرسالة درجة أخرى بصيغة نسبة تعرّف عليها البوت لاحقًا. قد تكون الدرجة الأولى تزامنت بالفعل؛ راجع الملف قبل إعادة التحويل. لم يغيّر فتح البطاقة المزامنة.');
  }
  if (grouped) {
    lines.push('حُفظ النص في الأرشيف، ولم تُسجّل أي درجة للمزامنة. حوّل كل تقييم في رسالة منفصلة.');
    if (grouped.invalidPeriod) lines.push('صحّح فترة أحد التقييمات: اكتب أسبوعًا واحدًا وشهرًا صالحًا.');
    if (grouped.invalidScore) lines.push('صحّح النسبة في أحد التقييمات: اكتب نسبة بين ٠٪ و١٠٠٪.');
    if (!draft && m.type === 'note' && m.review === 'pending' && m.task_id == null) {
      if (groupedKpiAcknowledged(db, m)) {
        lines.push('أُخرجت من القائمة دون مزامنة الرسالة الأصلية.');
        rows.push([button('إرجاع إلى قائمة التقييمات المجمّعة', 'groupRestore')]);
      } else {
        lines.push('بعد فصل التقييمات، يمكنك إخراج الرسالة من القائمة دون حذفها.');
        rows.push([button('تم فصل التقييمات', 'groupAcknowledge')]);
      }
    }
  } else if (kpiCard && hasNumberedKpiHeading(m.original_text)) {
    lines.push('حُفظ النص في الأرشيف ولم تُسجّل الدرجة. حوّل التقييم نفسه من دون رقم البند في بداية السطر.');
  } else if (kpi?.invalidKpiPeriod) {
    lines.push('لم تُحدّد فترة التقييم: اكتب أسبوعًا واحدًا وشهرًا واحدًا، مثل «للأسبوع ٤ شهر ٢٠٢٦-١٢»، ثم حوّل الرسالة المصحّحة.');
  } else if (kpi?.invalidKpiScore) {
    lines.push('لم تُسجّل الدرجة: اكتب نسبة بين ٠٪ و١٠٠٪، ثم حوّل الرسالة المصحّحة.');
  } else if (kpi?.entry?.month) {
    lines.push(`فترة التقييم المحدّدة: ${kpi.entry.month} · الأسبوع ${kpi.entry.week}`);
    if (alreadyRecordedNote && !draft) {
      const dateStatus = explicitKpiArchiveDateStatus(db, m.id);
      if (dateStatus === 'held') {
        lines.push('استُثني هذا التقييم من Google Sheets دون تعديل الرسالة الأصلية. راجع /sync لمراجعة الاستثناء.');
      } else if (dateStatus) {
        lines.push('تعذّر ترتيب هذا التقييم لأن تاريخه المحفوظ غير صالح. راجع /sync. إعادة التحويل لا تصلح تاريخ الرسالة الأصلية.');
        const holdWarning = kpiHoldRecordWarning(dateStatus);
        if (holdWarning) lines.push(holdWarning + '.');
      }
    }
  } else if (kpi?.entry) {
    const suggested = implicitKpiPeriod(db, m.id, kpi.entry.week);
    if (suggested) {
      const source = suggested.viaReceipt ? 'وقت التحويل' : 'تاريخ الرسالة';
      lines.push(`فترة التقييم بحسب ${source}: ${suggested.month} · الأسبوع ${suggested.week} (بتوقيت القدس)`);
    } else {
      lines.push(alreadyRecordedNote
        ? 'تعذّر تحديد فترة التقييم من التاريخ المحفوظ. راجع الرسالة الأصلية في الأرشيف قبل تحديد الشهر؛ إعادة التحويل لا تصلح تاريخ الرسالة الأصلية.'
        : 'تعذّر تحديد فترة التقييم من التاريخ المحفوظ. حوّل التقييم من جديد مع أسبوع وشهر واضحين.');
    }
  }
  if (!draft && !damagedDraft && m.type === 'unknown' && m.review === 'pending') {
    if (isDeadlineRemovalRequest(m.original_text)) {
      lines.push('هذا طلب لإزالة موعد، ولم يتغيّر أي تكليف. افتح بطاقة التكليف الأصلي واختر «إزالة الموعد»، ثم أكّد. يبقى التكليف مفتوحًا.');
    } else if (isDeliveryProhibition(m.original_text)) {
      lines.push('هذه رسالة تطلب عدم الإرسال وهي بانتظار المراجعة. لم يُنشأ تكليف جديد، ولم تتغيّر التكليفات أو التذكيرات القائمة.');
    } else if (m.task_id == null && isFrontedReportReply(messageBodyForIntent(m.original_text))) {
      const proposal = replyOutcomeLabel(replyOutcome(m.original_text));
      const trainerPrompt = trainer ? '' : 'حدّد المدرّب أولًا. ';
      lines.push(`النوع المقترح: ردّ · ${proposal}. ${trainerPrompt}اختر «رد» ثم راجع التكليف وأكّد الربط بشكل منفصل.`);
    }
  }
  if (view.notice) lines.push(view.notice);
  if (retiredIntake) lines.push('المدرّب المحفوظ غير نشط. لإنشاء تكليف جديد، اختر مدرّبًا نشطًا من «تعديل المدرب».');

  const menu = view.menu || (!trainer ? 'trainers' : type === 'unknown' ? 'types' : '');
  if (menu === 'trainers' || menu === 'tasks') {
    const people = menu === 'trainers';
    const available = people ? trainerChoices(db, view.alias, { includeInactiveWithOpenTasks: formerTrainerReplySelection(m) })
      : candidates(db, trainer).filter(t => t.id !== m.id);
    const choices = !people && pendingReply ? prioritizeDeliveryChoices(available, m) : available;
    if (choices !== available && choices[0] !== available[0]) {
      lines.push('تظهر التكليفات الأقرب لما سُلّم أولًا؛ باقي الخيارات متاحة في القائمة.');
    }
    const page = Math.max(0, Math.min(view.page || 0, Math.ceil(choices.length / 8) - 1));
    for (const item of choices.slice(page * 8, page * 8 + 8)) {
      const former = people && item.active === 0;
      rows.push([button(people ? `${displayName(item.name, former ? 24 : 45)} (${item.id})${former ? ' · سابق' : ''}` : taskOptionLabel(item),
        people ? 'person' : 'target', item.id)]);
    }
    if (!choices.length) lines.push(people ? 'لم يُعثر على مدرب مطابق.' : 'لا توجد تكليفات لهذا المدرب.');
    const nav = [];
    if (page) nav.push(button('السابق', menu + 'Page', String(page - 1)));
    if ((page + 1) * 8 < choices.length) nav.push(button('التالي', menu + 'Page', String(page + 1)));
    if (nav.length) rows.push(nav);
  }
  if (menu === 'types') {
    const choices = retiredIntake ? ['reply', 'note'] : ['request', 'reply', 'note'];
    rows.push(choices.map(key => button(types[key], 'type', key)));
  }
  if (draft) {
    if (m.type === 'request' && (type !== m.type || trainer !== m.trainer_id)) {
      lines.push('ستحتاج ردود هذا التكليف إلى تأكيد ربط جديد.');
    }
    const cancel = button('إلغاء', 'cancel');
    if (needsScoreTrainer) lines.push('حدّد المدرّب قبل تأكيد تسجيل التقييم.');
    rows.push(unavailableTrainer || needsScoreTrainer ? [cancel]
      : [button(type === 'reply' && task ? 'تأكيد الربط والتعديل' : 'تأكيد التعديل', 'apply'), cancel]);
  } else if (type === 'reply' && m.review === 'pending' && task && !deliveryConflict) {
    rows.push([button('تأكيد الربط', 'confirm', task.id)]);
  }
  if (type === 'reply' && trainer) rows.push([button(task ? 'اختيار تكليف آخر' : 'اختيار تكليف', 'tasks')]);
  if (type === 'reply' && m.review === 'pending' && !draft && m.task_id == null) {
    rows.push([button('إخراج من قائمة المراجعة', 'excludeReview')]);
  }
  const dueDraft = type === 'request' && !draft ? readDueDraft(task?.due_draft) : null;
  const dismissDue = task?.due_at == null ? button('ترك التكليف بلا موعد', 'skipDue')
    : button('إلغاء تعديل الموعد', 'cancelDue');
  if (dueDraft) {
    const prompt = duePrompt(dueDraft);
    if (Number.isFinite(deadline)) lines.push('يبقى الموعد الحالي قائمًا حتى تختار موعدًا جديدًا.');
    // The clock reply uses this day even when the edit is reopened much later.
    if (dueDraft.day) lines.push(`اليوم المختار (لم يُحفظ): ${dueDraft.day} بتوقيت القدس`);
    lines.push(prompt.text);
    for (const option of prompt.options) rows.push([button(option.label, 'due', option.value)]);
    if (dueDraft.day) rows.push([button('تغيير اليوم', 'changeDueDay')]);
    rows.push([dismissDue]);
  } else if (task && type === 'request' && !draft) {
    if (task.due_draft != null) {
      lines.push('تعذّر قراءة مسودّة الموعد. أعد اختيار الموعد أو ألغِ المسودّة.');
      rows.push([button('إعادة اختيار الموعد', 'startDue'), dismissDue]);
    } else if (task.due_at && view.menu === 'clearDue') {
      lines.push('إزالة الموعد توقف التذكير، وتبقى حالة التكليف كما هي.');
      rows.push([button('تأكيد إزالة الموعد', 'confirmClearDue'), button('الاحتفاظ بالموعد', 'cancelClearDue')]);
    } else {
      rows.push(task.due_at ? [button('تعديل الموعد', 'startDue'), button('إزالة الموعد', 'clearDue')]
        : [button('تحديد الموعد', 'startDue')]);
    }
  }
  rows.push([button('تعديل المدرب', 'trainers'), button('تعديل النوع', 'types')]);
  return finish();
}

const renderCard = (db, message, view) => renderCardDelivery(db, message, view).card;

module.exports = { renderCard, renderCardDelivery };
