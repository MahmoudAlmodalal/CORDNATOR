'use strict';
const { statuses } = require('./labels');
const { formatDeadline, formatSavedDeadline, readDueDraft, shiftDay, validCalendarMonth, validCalendarDay, calendarMidnight } = require('./dates');
const { trainerChoices, parseTrainerScope, trainerTagStart, oneLineTrainerName, oneLineDisplayText } = require('./trainers');
const { sqlExactInstant, sqlDeadline, instantMillis } = require('./sql-timestamps');
const { reminderQueue, reminderAttemptMatches, unreadableReminderReceipt, unreadableReminderReceiptCountSql, unreadableReminderReceiptPageSql,
  unconfirmedReminderCountSql, unconfirmedReminderPageSql } = require('./reminder-query');
const { awaitingReview, excludedFromReview, confirmedLink, replyOutcome, deliveryProposalConflict, unproposedDeliveryIssue, groupedProposalCandidates } = require('./replies');
const { awaitingIntake, brokenRequestCardLink, isForwarded, usableMessageId } = require('./archive');
const { groupedKpiIds, legacyRecordedKpiRows } = require('./trainer-sheet-data');
const { awaitingCorrection, readCorrectionDraft } = require('./corrections');
const { telegramRetryAt, telegramRetryDelayUnreadable } = require('./telegram-delivery');
const { retryableNewCardSql, retryableCardUpdateSql, invalidSavedCardIdSql, inconsistentCardDeliverySql, heldCardSql } = require('./card-delivery-status');
const { telegramDeliveryUncertain } = require('./provider-errors');
const timeZone = 'Asia/Jerusalem';
const localClock = new Intl.DateTimeFormat('en-CA', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23',
});
const limit = 4096;
const relativeDayFilters = new Set(['today', 'tomorrow', 'next_week']);
// Use the same bounded SQLite projection for every read-only card list.
// Never decode an out-of-range integer or mistake a damaged binding for null.
const safeCardListColumns = alias => {
  const invalid = invalidSavedCardIdSql(alias + '.card_id');
  const inconsistent = inconsistentCardDeliverySql(alias);
  return `CASE WHEN ${invalid} THEN NULL ELSE ${alias}.card_id END AS card_id,
    (${invalid}) AS invalid_card_id, (${inconsistent}) AS inconsistent_receipt,
    CASE WHEN ${inconsistent} THEN NULL ELSE ${alias}.card_creation_unconfirmed END AS card_creation_unconfirmed`;
};
const cardHasHeldBinding = row => Boolean(row.invalid_card_id || row.inconsistent_receipt);

const taskSources = `tasks JOIN trainers ON trainers.id=tasks.trainer_id
  LEFT JOIN messages request ON request.id=tasks.id AND request.type='request' AND request.task_id=tasks.id AND request.trainer_id=tasks.trainer_id`;
// The source join also inspects correction drafts. Keep card eligibility separate.
const taskCardAvailable = "(request.id IS NOT NULL AND request.review IS 'recorded')";
const openTask = "tasks.status IN ('waiting', 'following')";
const needsDeadlineLabel = 'يحتاج موعد';
const needsDeadlineCommand = `/pending ${needsDeadlineLabel}`;
const undatedByChoiceLabel = 'بلا موعد باختيار';
const undatedByChoiceCommand = `/pending ${undatedByChoiceLabel}`;
const unsetDeadlineTask = "(tasks.due_at IS NULL OR tasks.due_at='') AND tasks.due_draft IS NULL";
const needsDeadlineTask = `${unsetDeadlineTask} AND tasks.due_cleared=0`;
const undatedByChoiceTask = `${unsetDeadlineTask} AND tasks.due_cleared=1`;
function needsDeadlineCount(db) {
  return db.prepare(`SELECT count(*) AS total FROM tasks
    JOIN trainers ON trainers.id=tasks.trainer_id WHERE ${openTask} AND ${needsDeadlineTask}`).get().total;
}
const invalidDeadlineLabel = 'مواعيد غير صالحة';
const invalidDeadlineCommand = `/pending ${invalidDeadlineLabel}`;
const zoneDecisionLabel = 'توضيح الموعد توقيت';
const zoneDecisionCommand = `/pending ${zoneDecisionLabel}`;
const deliveryConflictLabel = 'توضيح الموعد تضارب';
const deliveryConflictCommand = `/pending ${deliveryConflictLabel}`;
const damagedDraftLabel = 'مسودات موعد تالفة';
const damagedDraftCommand = `/pending ${damagedDraftLabel}`;
// Legacy blank values, like NULL, mean no saved deadline rather than a corrupt date.
const invalidSavedDeadline = `tasks.due_at <> '' AND ${sqlDeadline('tasks.due_at')} IS NULL`;
// A correction preview disables deadline choices until the coordinator resolves it.
const unlockedDeadlineDraft = 'tasks.due_draft IS NOT NULL AND request.draft IS NULL';
const readRows = (query, ...params) => typeof query.iterate === 'function' ? query.iterate(...params) : query.all(...params);

function invalidDeadlineCount(db) {
  return db.prepare(`SELECT count(*) AS total FROM tasks WHERE ${openTask} AND ${invalidSavedDeadline}`).get().total;
}

function deadlineDecisionStatus(db) {
  let actionable = 0, unreadable = 0, timezone = 0, deliveryConflicts = 0, deliveryConflictsWithoutCard = 0;
  const recoveryCards = [];
  const query = db.prepare(`SELECT tasks.id, tasks.due_draft, ${taskCardAvailable} AS has_task_card FROM ${taskSources}
    WHERE ${openTask} AND ${unlockedDeadlineDraft} ORDER BY tasks.id`);
  for (const { id, due_draft: raw, has_task_card } of readRows(query)) {
    const draft = readDueDraft(raw);
    if (draft) {
      actionable++;
      if (draft.zoneReview) timezone++;
      if (draft.deliveryConflictReview) {
        deliveryConflicts++;
        if (!has_task_card) deliveryConflictsWithoutCard++;
      }
    } else {
      unreadable++;
      if (has_task_card && recoveryCards.length < 3) recoveryCards.push(id);
    }
  }
  return { actionable, unreadable, recoveryCards, timezone, deliveryConflicts, deliveryConflictsWithoutCard };
}

function summarySchedule(now) {
  const local = Object.fromEntries(localClock.formatToParts(now).map(({ type, value }) => [type, value]));
  return { date: [local.year, local.month, local.day].join('-'), due: Number(local.hour) >= 17 };
}

function preview(text, max) {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length <= max ? line : line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';
}

function trainerNamePreview(name, max) {
  return preview(oneLineTrainerName(name) || 'اسم غير متاح', max);
}

const evaluationLabel = now => `\nوقت إعداد القائمة: ${formatDeadline(now)} بتوقيت القدس`;
const unreadableTelegramPause = 'الإرسال التلقائي متوقّف لأن مهلة Telegram غير قابلة للقراءة.';

function dueReminderWaitLabel(db, now) {
  const retryAt = telegramRetryAt(db, now.getTime());
  if (retryAt) return `\nالإرسال التلقائي مؤجّل حتى نحو ${formatDeadline(Math.ceil(retryAt / 60_000) * 60_000)} بتوقيت القدس.`;
  return telegramRetryDelayUnreadable(db) ? '\n' + unreadableTelegramPause : '';
}

function summaryPages(db, now, {
  heading = 'ملخص التكليفات المفتوحة', empty = 'لا توجد تكليفات مفتوحة.', filter = 'all', onlyTrainer = null, dayRange = null, asOfLabel = '',
} = {}) {
  const firstHeading = heading + asOfLabel;
  const continuation = `${heading} (متابعة)${asOfLabel}`;
  const zoneChoices = filter === 'deadline_zone_draft';
  const deliveryConflicts = filter === 'deadline_delivery_conflict';
  const deadlineChoices = zoneChoices || deliveryConflicts || filter === 'deadline_draft';
  const damagedDrafts = filter === 'damaged_deadline_draft';
  const invalidDeadlines = filter === 'invalid_deadline';
  const proposedReplies = filter === 'proposed_reply';
  const dueReminders = filter === 'due_reminders';
  const needsDeadline = filter === 'needs_deadline';
  const undatedByChoice = filter === 'undated_by_choice';
  const overdue = filter === 'overdue';
  const numberPages = needsDeadline || undatedByChoice || proposedReplies || dueReminders || overdue || dayRange != null;
  const pageLabel = (page, total) => `\nالصفحة ${page} من ${total}`;
  const countLabel = count => `\nعدد التكليفات المطابقة: ${count}`;
  // Reserve labels before laying out rows so numbering and the scoped count
  // fit without truncating task shortcuts and stay stable on a retry.
  const maxCount = Number.MAX_SAFE_INTEGER;
  const pageLimit = numberPages ? limit - pageLabel(maxCount, maxCount).length - countLabel(maxCount).length : limit;
  const offersCard = deadlineChoices || damagedDrafts || invalidDeadlines || dueReminders || needsDeadline || undatedByChoice || overdue || dayRange != null;
  const linkHint = offersCard ? `\n\nلمراجعة روابط الطلبات: ${brokenRequestLinksCommand(undefined, onlyTrainer ?? undefined)}` : '';
  const undated = filter === 'undated';
  const asOf = now.getTime();
  const hasProposedReply = `EXISTS (SELECT 1 FROM messages m WHERE ${awaitingReview()}
    AND m.candidate_id=tasks.id AND m.trainer_id=tasks.trainer_id)`;
  const { due: dueInstant, unsent: reminderUnsent } = reminderQueue('tasks');
  const first = dayRange ? calendarMidnight(dayRange.first) : null;
  const afterLast = dayRange ? calendarMidnight(shiftDay(dayRange.last, 1)) : null;
  // Fall back to matching local dates below if a midnight has no instant.
  const bounded = first !== null && afterLast !== null && first < afterLast;
  const query = db.prepare(`
    SELECT tasks.id, tasks.trainer_id, trainers.name, tasks.title, tasks.status, tasks.due_at, tasks.due_draft, tasks.due_cleared,
      ${dueInstant} AS due_instant,
      ${dueReminders ? `EXISTS (SELECT 1 FROM reminder_unconfirmed attempt
        WHERE ${reminderAttemptMatches('tasks', 'attempt', dueInstant)}) AS reminder_unconfirmed,
        (${unreadableReminderReceipt('tasks')}) AS unreadable_reminder_receipt,` : ''}
      request.draft IS NOT NULL AS correction_pending,
      ${taskCardAvailable} AS has_task_card,
      ${proposedReplies ? '1' : hasProposedReply} AS review_pending
    FROM ${taskSources}
    WHERE ${openTask} ${onlyTrainer == null ? '' : 'AND tasks.trainer_id = ?'}
      ${deadlineChoices || damagedDrafts ? `AND ${unlockedDeadlineDraft}` : ''}
      ${invalidDeadlines ? `AND ${invalidSavedDeadline}` : ''}
      ${proposedReplies ? `AND ${hasProposedReply}` : ''}
      ${dueReminders ? `AND ${reminderUnsent} AND ${dueInstant} <= ?` : ''}
      ${overdue ? `AND ${dueInstant} < ?` : ''}
      ${undated ? `AND ${dueInstant} IS NULL` : ''}
      ${needsDeadline ? `AND ${needsDeadlineTask}` : ''}
      ${undatedByChoice ? `AND ${undatedByChoiceTask}` : ''}
      ${bounded ? `AND ${dueInstant} >= ? AND ${dueInstant} < ?` : ''}
    ORDER BY trainers.name, tasks.trainer_id, due_instant IS NULL, due_instant, tasks.id
  `);
  const params = [...(onlyTrainer == null ? [] : [onlyTrainer]), ...(dueReminders || overdue ? [asOf / 1000] : []),
    ...(bounded ? [first, afterLast] : [])];
  // Finish the snapshot synchronously before sending, but do not retain a
  // second copy of the raw rows alongside the rendered pages.
  const rows = readRows(query, ...params);

  // SQL first limits this to tasks with a pending candidate. The indexed
  // lookup stops at the first actionable reply. Only the dedicated list
  // needs a stable reply number that the coordinator can open with /review.
  const proposalRows = deadlineChoices ? null : db.prepare(`
    SELECT ${proposedReplies ? 'm.id,' + safeCardListColumns('m') + ',' : ''}m.trainer_id,m.candidate_id,m.original_text,${sqlExactInstant('m.original_at')} AS original_instant
    FROM messages m WHERE ${awaitingReview()} AND m.candidate_id=? AND m.trainer_id=?
    ${proposedReplies ? 'ORDER BY m.id' : ''}
  `);
  const proposalCandidates = groupedProposalCandidates(db);
  function actionableProposal(row) {
    if (!row.review_pending || !proposalRows) return null;
    let fallback = null;
    for (const reply of readRows(proposalRows, row.id, row.trainer_id)) {
      if (deliveryProposalConflict(db, reply, proposalCandidates)) continue;
      if (!proposedReplies || (usableMessageId(reply.id) && !cardHasHeldBinding(reply))) return reply;
      // A held card or unusable legacy ID must not hide the pending task.
      fallback ??= reply;
    }
    return fallback;
  }

  const pages = [];
  let body = firstHeading;
  let trainerId, pageHasBroken = false, matched = 0;
  const finishPage = () => pages.push(body + (pageHasBroken ? linkHint : ''));
  for (const row of rows) {
    const dated = row.due_instant != null;
    const due = dated ? Math.round(row.due_instant * 1000) : NaN;
    const localDeadline = dated ? formatSavedDeadline(due) : null;
    const localDay = localDeadline?.slice(0, 10);
    if (dayRange && (!localDay || localDay < dayRange.first || localDay > dayRange.last)) continue;
    const draft = readDueDraft(row.due_draft);
    if ((deadlineChoices && !draft) || (damagedDrafts && draft) || (zoneChoices && !draft?.zoneReview)) continue;
    if (deliveryConflicts && !draft?.deliveryConflictReview) continue;
    let when = dated ? localDeadline + (due < asOf ? ' (متأخر)' : '')
      : row.due_at ? 'موعد غير صالح' : 'بلا موعد';
    if ((undated || undatedByChoice) && !row.due_at && row.due_draft == null && row.due_cleared === 1) {
      when = 'بلا موعد باختيار المنسّق';
    }
    // Keep the saved date (and its overdue status) authoritative during edits.
    if (row.due_draft != null) {
      if (!draft) when += ' · مسودّة الموعد بحاجة إلى مراجعة';
      else if (row.due_at) when += ' · تعديل الموعد بانتظار الاختيار';
      else when = 'موعد بانتظار التحديد';
      if (deadlineChoices && draft?.zoneReview) when += ' · توقيت مختلف؛ حدّد الموعد بتوقيت القدس';
      else if (deadlineChoices && draft?.negatedReview) when += ' · ورد موعد منفيّ';
      else if (deadlineChoices && draft?.elapsedReview) when += ' · مدة تحتاج موعدًا محددًا';
      else if (deadlineChoices && draft?.offsetConflictReview) when += ' · التاريخ لا يطابق المدة';
      else if (deadlineChoices && draft?.deliveryConflictReview) when += ' · أكثر من موعد للتسليم';
      else if (deadlineChoices && draft?.invalidCorrectionClockReview) when += ' · الساعة المصححة غير صالحة';
      else if (deadlineChoices && draft?.invalidCorrectionDateReview) when += ' · تاريخ التصحيح غير صالح';
      else if (deadlineChoices && draft?.replacedDayReview) when += ' · ورد استبدال لليوم';
      else if (deadlineChoices && draft?.replacedClockReview) when += ' · ورد استبدال للساعة';
      else if (deadlineChoices && draft?.weekdayReview) when += ' · اسم اليوم لا يطابق التاريخ';
      else if (deadlineChoices && draft?.yearReview) when += ' · السنة غير واضحة';
      else if (deadlineChoices && draft?.rangeReview) when += ' · نطاق تواريخ يحتاج موعدًا محددًا';
      else if (deadlineChoices && draft?.calendarReview) when += ' · بداية السنة أو نهايتها تحتاج موعدًا محددًا';
      else if (deadlineChoices && draft?.clockRangeReview) when += ' · نطاق ساعات يحتاج وقتًا محددًا';
      else if (deadlineChoices && draft?.clockBoundReview) when += ' · حدّ للوقت يحتاج ساعة تسليم دقيقة';
      else if (deadlineChoices && draft?.nightBoundary) when += ' · اختر بداية اليوم أو نهايته';
      else if (deadlineChoices && draft?.alternatives) when += draft.repeated
        ? ' · ساعة مكرّرة؛ اختر المرة المقصودة' : ' · ساعة غير موجودة بسبب تغيير التوقيت';
      if (row.correction_pending) when += ' · راجع تصحيح البطاقة أولًا';
    }
    const trainer = `\n\n${trainerNamePreview(row.name, 250)}`;
    const prefix = '\n• ';
    const proposal = actionableProposal(row);
    if (proposedReplies && !proposal) continue;
    const review = proposal ? ' · ردّ مقترح بانتظار التأكيد' : '';
    const reviewLink = proposedReplies && usableMessageId(proposal?.id)
      ? `${missingCardHint(proposal, true)}${cardHasHeldBinding(proposal) ? '' : ' · /review ' + proposal.id}` : '';
    const reminderState = (row.reminder_unconfirmed ? ' · قد يكون التذكير وصل بلا تأكيد' : '')
      + (row.unreadable_reminder_receipt ? ' · تأكيد تذكير غير مقروء' : '');
    const reference = (offersCard && row.has_task_card ? '/task ' : '#') + row.id
      + (offersCard && !row.has_task_card ? ' · رابط الطلب غير صالح' : '');
    const suffix = ` — ${statuses[row.status]} · ${when}${reminderState}${review}${reviewLink} · ${reference}`;
    // Reserve room for the trainer and deadline even when one title fills a page.
    const maxTitle = pageLimit - continuation.length - trainer.length - prefix.length - suffix.length - linkHint.length;
    // Task titles are copied from the request and can include the timing being reviewed.
    // Use the task number for this review instead of repeating that text.
    const fallbackTitle = 'تكليف #' + row.id;
    const title = deadlineChoices && (draft?.zoneReview || draft?.clockBoundReview || draft?.deliveryConflictReview)
      ? fallbackTitle : oneLineDisplayText(row.title);
    const item = prefix + preview(title || fallbackTitle, maxTitle) + suffix;
    let group = trainerId === row.trainer_id ? '' : trainer;
    const broken = offersCard && !row.has_task_card;
    if (body.length + group.length + item.length + (pageHasBroken || broken ? linkHint.length : 0) > pageLimit) {
      finishPage();
      body = continuation;
      group = trainer;
      pageHasBroken = false;
    }
    body += group + item;
    matched++;
    pageHasBroken ||= broken;
    trainerId = row.trainer_id;
  }
  if (trainerId === undefined) pages.push(`${firstHeading}\n${empty}`);
  else finishPage();
  if (!numberPages || matched === 0) return pages;
  return pages.map((page, index) => {
    const pageNumber = pages.length > 1 ? pageLabel(index + 1, pages.length) : '';
    const scopedCount = index === 0 ? countLabel(matched) : '';
    const headerLength = index === 0 ? firstHeading.length : continuation.length;
    return page.slice(0, headerLength) + pageNumber + scopedCount + page.slice(headerLength);
  });
}

async function deliverPages(progress, send, save, canSend = () => true, confirmedPrefix = 0) {
  if (!progress.pages) return;
  while (progress.next < progress.pages.length && canSend()) {
    // Store only the counts while the request is in flight. If the process
    // stops or the response is lost, the same request must not replay a page.
    save({ unconfirmed: true, confirmed: confirmedPrefix + progress.next, total: confirmedPrefix + progress.pages.length });
    try {
      await send(progress.pages[progress.next]);
    } catch (error) {
      // A definite rejection or known local failure can resume the snapshot.
      if (!telegramDeliveryUncertain(error)) save(progress);
      throw error;
    }
    progress.next++;
    save(progress.next === progress.pages.length ? null : progress);
  }
}

function validPageProgress(saved) {
  const { pages, next } = saved ?? {};
  return Array.isArray(pages) && Number.isSafeInteger(next) && next >= 0 && next < pages.length &&
    pages.every(page => typeof page === 'string' && page.length > 0 && page.length <= limit);
}

function validUnconfirmedPageCount(saved) {
  return saved?.unconfirmed === true && Number.isSafeInteger(saved.confirmed) &&
    Number.isSafeInteger(saved.total) && saved.confirmed >= 0 && saved.confirmed < saved.total;
}

function dailySummaryProgress(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'daily_summary'").get();
  if (!row) return null;
  let saved;
  try { saved = JSON.parse(row.value); } catch { return { unreadable: true }; }
  const date = saved?.date;
  const midnight = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(date) ? Date.parse(`${date}T00:00:00Z`) : NaN;
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return { unreadable: true };
  // A final receipt, a recovery marker, and a resumable snapshot are distinct.
  // Do not mistake missing page fields or a mixture of both states for success.
  const fields = Object.keys(saved).length;
  if (fields === 1) return { date, recovered: false };
  if (fields === 2 && saved.recovered === true) return { date, recovered: true };
  if (fields === 4 && validUnconfirmedPageCount(saved)) {
    return { date, unconfirmed: true, confirmed: saved.confirmed, total: saved.total };
  }
  const { pages, next } = saved;
  if (fields !== 3 || !validPageProgress(saved)) return { date, unreadable: true };
  return { date, pages, next };
}

function summaryDeliveryStatus(db, asOf) {
  const state = dailySummaryProgress(db);
  const { date, due } = summarySchedule(asOf);
  if (state?.unreadable && (!state.date || state.date === date)) return { kind: 'unreadable' };
  if (state?.date > date) return { kind: 'future', date: state.date };
  if (state?.date < date) {
    // Older pages won't be sent on a new local day. Keep their last known
    // status visible without inventing counts for an unreadable record.
    const previous = { date: state.date, todayDue: due };
    if (state.unreadable || state.recovered) return { kind: 'expired_unreadable', ...previous };
    if (state.unconfirmed) {
      return { kind: 'expired_unconfirmed', ...previous, confirmed: state.confirmed, total: state.total };
    }
    if (state.pages) return { kind: 'expired', ...previous, confirmed: state.next, total: state.pages.length };
  }
  if (state?.date !== date) return due ? { kind: 'not_recorded' } : null;
  if (state.recovered) return { kind: 'unreadable' };
  if (state.unconfirmed) return { kind: 'unconfirmed', confirmed: state.confirmed, total: state.total };
  return state.pages ? { kind: 'pending', confirmed: state.next, total: state.pages.length } : null;
}

async function sendSummary(db, now, send, clock = () => now.getTime()) {
  const { date, due } = summarySchedule(now);
  let progress = dailySummaryProgress(db);
  // A replayed n8n execution can carry yesterday's timestamp. Never replace
  // the saved state for a newer day with a stale summary.
  if (progress?.date > date) return;
  const save = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('daily_summary', ?)");
  if (progress?.unreadable && (!progress.date || progress.date === date)) {
    // We cannot tell which pages reached Telegram. Let the coordinator use
    // /pending today, then resume with tomorrow's fresh summary.
    save.run(JSON.stringify({ date, recovered: true }));
    return;
  }
  if (progress?.date !== date) {
    // A delayed or missed tick can still deliver today's summary once.
    if (!due) return;
    // Save the evaluation time with the rendered pages, not the retry time.
    progress = { date, pages: summaryPages(db, now, { asOfLabel: evaluationLabel(now) }), next: 0 };
    save.run(JSON.stringify(progress));
  }
  // Keep the rendered snapshot and confirmed pages, but another page
  // cannot start after the local day changes while a send is in flight.
  const sameDay = () => summarySchedule(clock()).date === date;
  await deliverPages(progress, send, state => save.run(JSON.stringify({ date, ...state })), sameDay);
}

const filterLabel = argument => argument.replace(/[\u064B-\u065F\u0670ـ]/gu, '').replace(/[أإآ]/gu, 'ا')
  .trim().replace(/\s+/gu, ' ').toLowerCase();
const westernDigits = text => text.replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));

function readCursorNumber(text) {
  if (text === undefined) return undefined;
  const digits = westernDigits(text);
  return /^\d+$/u.test(digits) ? Number(digits) : NaN;
}

function parseTaskFilter(argument) {
  const label = westernDigits(filterLabel(argument));
  if (label === 'overdue' || label === 'متاخر') return 'overdue';
  if (label === 'undated' || label === 'بلا موعد') return 'undated';
  if (label === 'needs deadline' || label === needsDeadlineLabel) return 'needs_deadline';
  if (label === undatedByChoiceLabel || label === undatedByChoiceLabel + ' المنسق') return 'undated_by_choice';
  if (label === invalidDeadlineLabel) return 'invalid_deadline';
  if (label === damagedDraftLabel) return 'damaged_deadline_draft';
  if (label === 'today' || label === 'اليوم') return 'today';
  if (['tomorrow', 'بكرا', 'بكرة', 'غدا', 'الغد'].includes(label)) return 'tomorrow';
  if (['7 ايام', '7 days', 'سبعة ايام', 'سبع ايام'].includes(label)) return 'next_week';
  if (label === 'deadline choices' || label === 'توضيح الموعد') return 'deadline_draft';
  if (label === 'deadline zone' || label === zoneDecisionLabel) return 'deadline_zone_draft';
  if (label === 'deadline conflict' || label === deliveryConflictLabel) return 'deadline_delivery_conflict';
  if (label === 'proposed reply' || label === 'رد مقترح') return 'proposed_reply';
  if (label === 'reminders' || label === 'تذكيرات') return 'due_reminders';
  return null;
}

function parsePendingRequest(message) {
  if (!Number.isSafeInteger(message?.message_id) || isForwarded(message) || typeof message.text !== 'string') return null;
  const input = message.text.trim();
  if (input === '/pending') return { filter: 'all' };
  if (/^\/pending(?=[\s\u0085])/u.test(input) && /[\r\n\v\f\u0085\u2028\u2029]/u.test(input)) {
    return { filter: 'split_line' };
  }
  const argument = input.match(/^\/pending\s+([\s\S]+)$/u)?.[1];
  if (argument == null) return null;
  const scope = parseTrainerScope(argument);
  if (scope) return { filter: 'all', ...scope };
  // Put the filter before the selector so a trainer's multiword name is unambiguous.
  const split = argument.search(new RegExp(String.raw`\s(?=${trainerTagStart}|id\s)`, 'iu'));
  const filterText = split === -1 ? argument : argument.slice(0, split);
  const scoped = split === -1 ? null : parseTrainerScope(argument.slice(split + 1));
  if (split !== -1 && !scoped) return { filter: 'invalid' };
  const cards = filterLabel(filterText).match(/^(?:بطاقات|cards)(?: (بلا تاكيد|unconfirmed|موقوفة كلها|all held|موقوفة|blocked|تحديث|updates|جديدة|new|ارقام تالفة|invalid ids|تاكيد تالف|inconsistent receipts))?(?: (بلا مدرب|unassigned))?(?: (?:بعد|after) (.+))?$/u);
  if (cards) {
    const blocked = ['موقوفة', 'blocked'].includes(cards[1]);
    const filter = ['موقوفة كلها', 'all held'].includes(cards[1]) ? 'held_card_queue' : blocked ? 'blocked_card_queue' : ['جديدة', 'new'].includes(cards[1]) ? 'new_card_queue'
      : ['تحديث', 'updates'].includes(cards[1]) ? 'update_card_queue'
      : ['ارقام تالفة', 'invalid ids'].includes(cards[1]) ? 'invalid_card_queue'
      : ['تاكيد تالف', 'inconsistent receipts'].includes(cards[1]) ? 'inconsistent_card_queue' : cards[1] ? 'unconfirmed_card_queue' : 'card_queue';
    return cards[2] && scoped ? { filter: 'invalid_unassigned_cards', cardFilter: filter }
      : { filter, after: readCursorNumber(cards[3]), ...(cards[2] ? { unassignedCards: true } : scoped) };
  }
  const groupedKpi = filterLabel(filterText).match(/^(?:تقييمات مجمعة|grouped kpi)(?: (?:بعد|after) (.+))?$/u);
  if (groupedKpi) return { filter: 'grouped_kpi', after: readCursorNumber(groupedKpi[1]), ...scoped };
  const legacy = filterLabel(filterText).match(/^(?:تقييمات قديمة|legacy kpi)(?: (?:بعد|after) (.+))?$/u);
  if (legacy) return message.forward_date ? null : { filter: 'legacy_kpi', after: readCursorNumber(legacy[1]), ...scoped };
  const brokenLinks = filterLabel(filterText).match(/^(?:روابط الطلبات|request links)(?: (?:بعد|after) (.+))?$/u);
  if (brokenLinks) return message.forward_date ? null : { filter: 'broken_request_links', after: readCursorNumber(brokenLinks[1]), ...scoped };
  const unassignedIntake = filterLabel(filterText).match(/^(?:فرز بلا مدرب|intake unassigned)(?: (?:بعد|after) (.+))?$/u);
  if (unassignedIntake) return message.forward_date ? null : scoped ? { filter: 'invalid_unassigned_intake' }
    : { filter: 'unassigned_intake', after: readCursorNumber(unassignedIntake[1]) };
  const intake = filterLabel(filterText).match(/^(?:فرز|intake)(?: (?:بعد|after) (.+))?$/u);
  if (intake) return { filter: 'intake', after: readCursorNumber(intake[1]), ...scoped };
  const blockedCorrection = filterLabel(filterText).match(/^(?:تصحيح موقوفة|correction blocked)(?: (?:بعد|after) (.+))?$/u);
  if (blockedCorrection) return { filter: 'blocked_correction', after: readCursorNumber(blockedCorrection[1]), ...scoped };
  const correction = filterLabel(filterText).match(/^(?:تصحيح|correction)(?: (?:بعد|after) (.+))?$/u);
  if (correction) return { filter: 'correction', after: readCursorNumber(correction[1]), ...scoped };
  const day = westernDigits(filterText.trim());
  if (/^\d{4}-\d{1,2}$/u.test(day)) {
    return validCalendarMonth(day)
      ? { filter: 'month', month: day, ...scoped } : { filter: 'invalid_month' };
  }
  if (/^\d{4}-\d{1,2}-\d{1,2}$/u.test(day)) {
    return validCalendarDay(day) ? { filter: 'date', day, ...scoped } : { filter: 'invalid_date' };
  }
  const reminderReceipts = filterLabel(filterText).match(/^(?:تاكيد التذكيرات|reminder receipts)(?: (?:بعد|after) (.+))?$/u);
  if (reminderReceipts) return { filter: 'reminder_receipts', after: readCursorNumber(reminderReceipts[1]), ...scoped };
  const reminderAttempts = filterLabel(filterText).match(/^(?:محاولات التذكير|reminder attempts)(?: (?:بعد|after) (.+))?$/u);
  if (reminderAttempts) return { filter: 'reminder_attempts', after: readCursorNumber(reminderAttempts[1]), ...scoped };
  const audit = filterLabel(filterText).match(/^(?:اختلاف التصنيف|classification changes)(?: (?:بعد|after) (.+))?$/u);
  if (audit) return { filter: 'reply_classification_audit', after: readCursorNumber(audit[1]), ...scoped };
  const review = filterLabel(filterText).match(/^(مراجعة|review|خارج المراجعة|excluded)(?: (تسليم|متابعة))?(?: (?:بعد|after) (.+))?$/u);
  if (review) {
    const excluded = ['خارج المراجعة', 'excluded'].includes(review[1]);
    if (excluded && review[2]) return { filter: 'invalid' };
    return { filter: excluded ? 'excluded' : 'review', reviewKind: review[2], after: readCursorNumber(review[3]), ...scoped };
  }
  const filter = parseTaskFilter(filterText);
  if (filter && split === -1) return { filter };
  return filter && scoped ? { filter, ...scoped } : { filter: 'invalid' };
}

const pendingViews = {
  all: { heading: 'التكليفات المفتوحة الآن', empty: 'لا توجد تكليفات مفتوحة', prefix: '' },
  overdue: { heading: 'التكليفات المتأخّرة', empty: 'لا توجد تكليفات متأخّرة', prefix: 'متأخر ' },
  undated: { heading: 'التكليفات بلا موعد', empty: 'لا توجد تكليفات بلا موعد', prefix: 'بلا موعد ' },
  needs_deadline: { heading: 'تكليفات تحتاج تحديد موعد', empty: 'لا توجد تكليفات تحتاج تحديد موعد', prefix: `${needsDeadlineLabel} ` },
  undated_by_choice: { heading: 'تكليفات تُركت بلا موعد باختيار المنسّق',
    empty: 'لا توجد تكليفات تُركت بلا موعد باختيار المنسّق', prefix: `${undatedByChoiceLabel} ` },
  invalid_deadline: { heading: 'التكليفات المفتوحة بمواعيد غير صالحة', empty: 'لا توجد تكليفات مفتوحة بمواعيد غير صالحة', prefix: `${invalidDeadlineLabel} ` },
  today: { heading: 'تكليفات اليوم (بتوقيت القدس)', empty: 'لا توجد تكليفات تستحق اليوم', prefix: 'اليوم ' },
  tomorrow: { heading: 'تكليفات بكرا (بتوقيت القدس)', empty: 'لا توجد تكليفات تستحق بكرا', prefix: 'بكرا ' },
  next_week: { heading: 'تكليفات الأيام السبعة القادمة (بتوقيت القدس)', empty: 'لا توجد تكليفات تستحق في هذه الفترة', prefix: '٧ أيام ' },
  date: { heading: 'تكليفات التاريخ المحدّد (بتوقيت القدس)', empty: 'لا توجد تكليفات تستحق في هذا التاريخ', prefix: '' },
  month: { heading: 'تكليفات الشهر المحدّد (بتوقيت القدس)', empty: 'لا توجد تكليفات تستحق في هذا الشهر', prefix: '' },
  deadline_draft: { heading: 'مواعيد بانتظار اختيار المنسّق (بتوقيت القدس)', empty: 'لا توجد مواعيد تنتظر اختيارًا', prefix: 'توضيح الموعد ' },
  deadline_zone_draft: { heading: 'مواعيد تحتاج تأكيد التوقيت (بتوقيت القدس)', empty: 'لا توجد مواعيد تحتاج تأكيد التوقيت', prefix: `${zoneDecisionLabel} ` },
  deadline_delivery_conflict: { heading: 'مواعيد تسليم متضاربة (بتوقيت القدس)',
    empty: 'لا توجد مواعيد تسليم متضاربة', prefix: `${deliveryConflictLabel} ` },
  damaged_deadline_draft: { heading: 'مسودّات مواعيد تحتاج إلى مراجعة (بتوقيت القدس)',
    empty: 'لا توجد مسودّات مواعيد غير قابلة للقراءة', prefix: `${damagedDraftLabel} ` },
  due_reminders: { heading: 'تذكيرات مستحقة لم يُؤكّد إرسالها (بتوقيت القدس)', empty: 'لا توجد تذكيرات مستحقة غير مؤكّدة', prefix: 'تذكيرات ' },
  proposed_reply: { heading: 'تكليفات لها ردّ مقترح بانتظار التأكيد', empty: 'لا توجد تكليفات مفتوحة لها ردّ مقترح بانتظار التأكيد', prefix: 'رد مقترح ' },
};

const replyViews = {
  review: { name: 'مراجعة', label: 'بانتظار تأكيد الربط', predicate: awaitingReview },
  excluded: { name: 'خارج المراجعة', label: 'خارج المراجعة', predicate: excludedFromReview },
};

function reviewCommand(view, after, trainerId, kind) {
  return `/pending ${view.name}${kind ? ` ${kind}` : ''}${after === undefined ? '' : ` بعد ${after}`}${trainerId == null ? '' : ` id ${trainerId}`}`;
}

function receivedCursor(db, received, after, trainerId) {
  if (after === undefined) return { sql: '', params: [] };
  // A classified or confirmed message can still anchor its chronological page.
  // In a trainer-scoped queue, a different trainer's anchor could skip entries.
  const scoped = trainerId !== undefined;
  const anchor = db.prepare(`SELECT ${received} AS received FROM messages m WHERE m.id=?${scoped ? ' AND m.trainer_id=?' : ''}`)
    .get(...(scoped ? [after, trainerId] : [after]));
  if (!anchor) return null;
  return anchor.received == null ? { sql: `AND ${received} IS NULL AND m.id > ?`, params: [after] }
    : { sql: `AND (${received} IS NULL OR (${received}, m.id) > (?, ?))`, params: [anchor.received, after] };
}

const cardMayHaveArrived = row => !cardHasHeldBinding(row) && !(row.card_id > 0) && row.card_creation_unconfirmed === 1;

function missingCardHint(row, explainBeforeOpening = false) {
  if (cardHasHeldBinding(row)) return ' · البطاقة موقوفة بسبب سجلّ وصول أو رقم غير صالح';
  if (row.card_id > 0) return '';
  if (!cardMayHaveArrived(row)) return ' · لم تُرسل البطاقة بعد';
  return ' · لم يتأكّد وصول البطاقة'
    + (explainBeforeOpening ? '؛ راجع المحادثة قبل فتحها من جديد' : '');
}

function reviewTrainerLabel(name, active, max) {
  const badge = active === 0 ? ' · سابق' : '';
  return preview(name ?? 'مدرّب غير محدد', max - badge.length) + badge;
}

function openCardLines(command, id, multiple) {
  const lines = ['لفتح البطاقة، انسخ الأمر كما هو:', `/${command} ${id}`];
  if (multiple) lines.push('لبطاقة أخرى متاحة في الصفحة، استبدل الرقم برقم رسالتها.');
  return lines;
}

function reviewReport(db, view, after, trainer, kind) {
  const received = sqlExactInstant('m.received_at');
  const restart = reviewCommand(view, undefined, trainer?.id, kind);
  const cursor = receivedCursor(db, received, after, trainer?.id);
  if (!cursor) return `رقم المتابعة غير متاح. ابدأ من جديد بالأمر ${restart}.`;
  const outcomeFilter = kind === 'تسليم' ? 'done' : kind === 'متابعة' ? 'followup' : null;
  const scope = [trainer ? 'AND m.trainer_id=?' : '', outcomeFilter ? 'AND m.outcome=?' : ''].join(' ');
  const scopeParams = [...(trainer ? [trainer.id] : []), ...(outcomeFilter ? [outcomeFilter] : [])];
  const label = kind ? `${view.label} · اقتراح: ${kind}` : view.label;
  const predicate = view.predicate();
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM messages m WHERE ${predicate} ${scope}`).get(...scopeParams);
  const trainerName = trainer ? reviewTrainerLabel(trainer.name, trainer.active, 100) : '';
  const heading = `الردود ${label}: ${total}${trainerName ? ` · ${trainerName}` : ''}`;
  if (!total) return `لا توجد ردود ${label}${trainerName ? ` لهذا المدرّب: ${trainerName}` : ''}.`;
  const maxRows = 20;
  const nextRows = db.prepare(`
    SELECT m.id, ${safeCardListColumns('m')}, tr.name, tr.active, t.id AS candidate_id, m.outcome,
      m.original_text, m.trainer_id, m.draft, ${sqlExactInstant('m.original_at')} AS original_instant,
      ${received} AS received
    FROM messages m
    LEFT JOIN trainers tr ON tr.id=m.trainer_id
    LEFT JOIN tasks t ON t.id=m.candidate_id AND t.trainer_id=m.trainer_id
    WHERE ${predicate} ${scope} ${cursor.sql}
    ORDER BY received IS NULL, received, m.id LIMIT ?
  `).all(...scopeParams, ...cursor.params, maxRows + 1);
  if (!nextRows.length) return `لا توجد ردود أخرى بعد هذا الرقم. للعودة إلى البداية، أرسل ${restart}.\n${heading}`;
  // Reuse the card's read-only rule. Load task candidates lazily at most
  // once per trainer on the visible page, never for look-ahead/excluded rows.
  const candidatesByTrainer = new Map();
  function pageCandidates(trainerId, subject) {
    if (!candidatesByTrainer.has(trainerId)) candidatesByTrainer.set(trainerId, groupedProposalCandidates(db));
    return candidatesByTrainer.get(trainerId)(trainerId, subject);
  }
  const rows = nextRows.slice(0, maxRows).map(row => {
    const trainerName = reviewTrainerLabel(row.name, row.active, 60);
    const time = row.received == null ? 'وقت التحويل غير متاح' : formatDeadline(instantMillis(row.received));
    const conflict = view === replyViews.review && row.candidate_id != null && row.draft == null
      ? deliveryProposalConflict(db, row, pageCandidates) : null;
    const missing = view === replyViews.review && row.candidate_id == null && row.trainer_id && row.draft == null
      ? unproposedDeliveryIssue(db, row, pageCandidates, true) : null;
    const candidate = view === replyViews.excluded ? 'محفوظ دون ربط'
      : conflict?.noMatch || missing?.kind === 'noMatch' ? 'لا يوجد تكليف مطابق؛ راجع الردّ'
        : missing?.kind === 'ambiguous' ? 'أكثر من تكليف مطابق؛ اختر التكليف'
          : missing?.kind === 'unique' ? `التكليف المطابق الآن #${missing.taskId}؛ لم يُربط`
            : missing?.kind === 'unknownOrder' ? 'ترتيب الطلب والردّ غير مؤكّد؛ راجع التاريخ'
              : row.candidate_id == null ? 'يحتاج اختيار تكليف'
                : conflict ? 'الاقتراح المحفوظ يحتاج مراجعة' : `التكليف المقترح #${row.candidate_id}`;
    const outcome = view === replyViews.review && (row.outcome === 'done' ? 'تسليم'
      : row.outcome === 'followup' ? 'متابعة' : '');
    const proposal = outcome ? ` · اقتراح: ${outcome}` : '';
    const card = missingCardHint(row);
    return `• رسالة #${row.id} · ${trainerName} · ${time} · ${candidate}${proposal}${card}`;
  });
  const render = count => {
    const hasMore = nextRows.length > count;
    const lines = [heading];
    if (after === undefined && hasMore) lines.push(`عرض أقدم ${count} ردًّا.`);
    lines.push(...rows.slice(0, count), 'أوقات التحويل بتوقيت القدس.');
    const available = nextRows.slice(0, count).filter(row => !cardHasHeldBinding(row));
    const firstReply = available[0];
    if (firstReply && cardMayHaveArrived(firstReply)) {
      lines.push(`قد تكون بطاقة الردّ #${firstReply.id} وصلت؛ راجع المحادثة قبل استخدام الأمر التالي.`);
    }
    if (firstReply) lines.push(...openCardLines('review', firstReply.id, available.length > 1));
    if (available.length < count) lines.push('البطاقات الموقوفة لا تُرسل قبل التحقّق من سجلّها.');
    if (hasMore) lines.push('لبقية الردود، انسخ الأمر:', reviewCommand(view, nextRows[count - 1].id, trainer?.id, kind));
    return lines.join('\n');
  };
  // Reserve room for navigation by measuring the whole message. The cursor
  // must point at the last visible reply, not the last row SQLite returned.
  let count = rows.length;
  let page = render(count);
  while (page.length > limit && count > 1) page = render(--count);
  return page;
}

function reportDayRange(now, { filter, day, month }) {
  if (day) return { first: day, last: day };
  if (month) {
    const first = month + '-01';
    const end = new Date(first + 'T00:00:00Z');
    // Day zero of the next month is the last day of this calendar month.
    end.setUTCMonth(end.getUTCMonth() + 1, 0);
    return { first, last: end.toISOString().slice(0, 10) };
  }
  if (!relativeDayFilters.has(filter)) return null;
  const today = formatDeadline(now).slice(0, 10);
  // Advance the calendar, not the clock by a multiple of 24 hours.
  const first = filter === 'tomorrow' ? shiftDay(today, 1) : today;
  const last = filter === 'next_week' ? shiftDay(today, 6) : first;
  return { first, last };
}

const unassignedIntakeCommand = '/pending فرز بلا مدرب';
const blockedCorrectionCommand = '/pending تصحيح موقوفة';

function unresolvedCommand(correction, after, trainerId, unassigned = false, blockedOnly = false) {
  const prefix = blockedOnly ? blockedCorrectionCommand : unassigned ? unassignedIntakeCommand : `/pending ${correction ? 'تصحيح' : 'فرز'}`;
  return `${prefix}${after === undefined ? '' : ` بعد ${after}`}${trainerId == null ? '' : ` id ${trainerId}`}`;
}

function unresolvedMessageReport(db, after, correction, trainer, unassigned = false, blockedOnly = false) {
  const restart = unresolvedCommand(correction, undefined, trainer?.id, unassigned, blockedOnly);
  if (after !== undefined && (!Number.isSafeInteger(after) || after <= 0)) {
    return `رقم المتابعة غير صالح. ابدأ من جديد بالأمر ${restart}.`;
  }
  const received = sqlExactInstant('m.received_at');
  const cursor = receivedCursor(db, received, after, trainer?.id);
  if (!cursor) return `رقم المتابعة غير متاح. ابدأ من جديد بالأمر ${restart}.`;
  const predicate = blockedOnly ? `${awaitingCorrection()} AND (${brokenRequestCardLink()})`
    : correction ? awaitingCorrection() : awaitingIntake();
  const scope = unassigned ? 'AND m.trainer_id IS NULL' : trainer ? 'AND m.trainer_id=?' : '';
  const params = trainer ? [trainer.id] : [];
  const savedTrainer = unassigned ? ' · بلا مدرّب' : trainer ? ` · المدرب المحفوظ: ${trainerNamePreview(trainer.name, 100)}` : '';
  const { total } = db.prepare(`SELECT count(*) AS total FROM messages m WHERE ${predicate} ${scope}`).get(...params);
  const unassignedHint = !correction && trainer ? `\nلعرض الرسائل غير المسندة، استخدم ${unassignedIntakeCommand}.` : '';
  if (!total) return correction ? `لا توجد مسودّات تصحيح ${blockedOnly ? 'موقوفة' : 'معلّقة'}${savedTrainer}.`
    : `لا توجد رسائل بانتظار الفرز${savedTrainer}.${unassignedHint}`;
  const max = 20;
  // Inspect only the page of drafts or intake rows, not their message bodies.
  const detail = correction ? `, m.draft, CASE WHEN (${brokenRequestCardLink()}) THEN ${blockedCardReasonSql} END AS blocked_reason`
    : `, m.original_text='' AS no_saved_text${unassigned ? '' : ', (SELECT active FROM trainers WHERE id=m.trainer_id) AS trainer_active'}`;
  const nextRows = db.prepare(`SELECT m.id, m.type, m.trainer_id, ${safeCardListColumns('m')}, ${received} AS received${detail}
    FROM messages m WHERE ${predicate} ${scope} ${cursor.sql}
    ORDER BY received IS NULL, received, m.id LIMIT ?`).all(...params, ...cursor.params, max + 1);
  const rows = nextRows.slice(0, max);
  const heading = blockedOnly ? 'مسودّات التصحيح الموقوفة'
    : correction ? 'مسودّات التصحيح المعلّقة' : 'الرسائل بانتظار الفرز';
  const lines = [`${heading}: ${total}${savedTrainer}`];
  if (!rows.length) return `لا توجد رسائل أخرى بعد هذا الرقم. للعودة إلى البداية، أرسل ${restart}.\n${lines[0]}${unassignedHint}`;
  if (after === undefined && nextRows.length > max) lines.push(`عرض أقدم ${max} رسالة.`);
  for (const row of rows) {
    const time = row.received == null ? 'وقت التحويل غير متاح' : formatDeadline(instantMillis(row.received));
    const needs = correction ? row.blocked_reason ? `مسودّة موقوفة: رابط الطلب غير صالح؛ ${blockedCardReasons[row.blocked_reason]}`
      : readCorrectionDraft(row.draft, row.id) ? 'تصحيح بانتظار المراجعة' : 'مسودّة غير قابلة للقراءة؛ ألغِها من البطاقة'
      : row.type === 'unknown' ? row.trainer_id == null ? 'تحديد النوع والمدرب' : 'تحديد النوع' : 'تحديد المدرب';
    const inactive = row.trainer_active === 0 ? ' · المدرّب المحفوظ غير نشط' : '';
    const missing = row.blocked_reason ? '' : missingCardHint(row);
    const noSavedText = row.no_saved_text === 1 ? ' · بلا نصّ أو تعليق محفوظ' : '';
    lines.push(`• رسالة #${row.id} · ${time} · ${needs}${inactive}${noSavedText}${missing}`);
  }
  const available = rows.filter(row => !row.blocked_reason && !cardHasHeldBinding(row));
  lines.push('أوقات التحويل بتوقيت القدس.');
  if (available.length) lines.push(...openCardLines(correction ? 'correction' : 'intake', available[0].id, available.length > 1));
  const blockedRows = correction ? rows.filter(row => row.blocked_reason) : [];
  if (blockedRows.length) {
    lines.push('للمسودّات الموقوفة، راجع الطلب المؤرشف.');
    for (const { id } of blockedRows) {
      const review = brokenRequestReviewCommand(db, id);
      if (!review) continue;
      lines.push(`لمراجعة سبب إيقاف #${id}، أرسل:`, review);
      break;
    }
  }
  if (unassignedHint) lines.push(unassignedHint.trim());
  if (nextRows.length > max) lines.push('لبقية الرسائل، انسخ الأمر:', unresolvedCommand(correction, rows.at(-1).id, trainer?.id, unassigned, blockedOnly));
  return lines.join('\n');
}

const blockedCardCommand = '/pending بطاقات موقوفة';
const blockedCardHeading = 'بطاقات موقوفة بسبب رابط طلب غير صالح';
// Use this only after the shared delivery guard has identified a broken link.
const blockedCardReasonSql = `CASE
  WHEN NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=m.id) THEN 'missing_task'
  WHEN m.task_id IS NULL THEN 'missing_reference'
  WHEN m.task_id IS NOT m.id THEN 'wrong_task'
  WHEN m.review IS NOT 'recorded' THEN 'unrecorded_request'
  ELSE 'wrong_trainer' END`;
const blockedCardReasons = {
  unrecorded_request: 'الطلب غير مسجّل',
  missing_task: 'سجلّ التكليف مفقود',
  missing_reference: 'الطلب بلا رقم تكليف مرتبط',
  wrong_task: 'الطلب مرتبط بتكليف آخر',
  wrong_trainer: 'مدرّب الطلب لا يطابق التكليف',
};
const unconfirmedCardCommand = '/pending بطاقات بلا تأكيد';
const pendingCardsCommand = '/pending بطاقات';
const unassignedCardCommand = pendingCardsCommand + ' بلا مدرب';
const unconfirmedCardSql = 'card_id IS NULL AND card_creation_unconfirmed=1';

const newCardView = { command: pendingCardsCommand + ' جديدة', filterSql: retryableNewCardSql, heading: 'بطاقات جديدة لم تُرسل بعد' };
const updateCardView = { command: pendingCardsCommand + ' تحديث', filterSql: retryableCardUpdateSql, heading: 'بطاقات موجودة بانتظار التحديث' };
const invalidCardView = { command: pendingCardsCommand + ' أرقام تالفة', filterSql: invalidSavedCardIdSql('m.card_id'), heading: 'بطاقات معلّقة بأرقام غير صالحة' };
const inconsistentCardView = { command: pendingCardsCommand + ' تأكيد تالف', filterSql: inconsistentCardDeliverySql('m'), heading: 'بطاقات معلّقة بسجلّ وصول غير متّسق' };
const heldCardView = { command: pendingCardsCommand + ' موقوفة كلها', filterSql: heldCardSql(), heading: 'إجمالي البطاقات المعلّقة الموقوفة', onlyHeld: true };
const pendingCardViews = {
  card_queue: { command: pendingCardsCommand },
  new_card_queue: newCardView,
  update_card_queue: updateCardView,
  invalid_card_queue: invalidCardView,
  inconsistent_card_queue: inconsistentCardView,
  held_card_queue: heldCardView,
  unconfirmed_card_queue: { command: unconfirmedCardCommand, onlyUnconfirmed: true },
  blocked_card_queue: { command: blockedCardCommand, onlyBlocked: true },
};

function pendingCardCommand(view, after, trainerId) {
  const base = trainerId === null
    ? view.command === pendingCardsCommand ? unassignedCardCommand : view.command + ' بلا مدرب'
    : view.command;
  return `${base}${after === undefined ? '' : ` بعد ${after}`}${trainerId != null ? ` id ${trainerId}` : ''}`;
}

// An omitted trainer means all cards; null means only messages that have
// no assigned trainer. Never infer the trainer from a broken task link.
const cardTrainerPredicate = trainerId => trainerId === undefined ? '' : ' AND m.trainer_id IS ?';
const cardTrainerParams = trainerId => trainerId === undefined ? [] : [trainerId];

function pendingCardCounts(db, includeBlocked = false, trainerId) {
  // A single held card may match several diagnostic categories. Count
  // their union once, while retaining each reason for its own review list.
  const blocked = includeBlocked ? `, count(*) FILTER (WHERE ${brokenRequestCardLink()}) AS blocked,
    count(*) FILTER (WHERE ${heldCardView.filterSql}) AS held` : '';
  return db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE m.trainer_id IS NULL) AS unassigned,
    count(*) FILTER (WHERE ${newCardView.filterSql}) AS newCards,
    count(*) FILTER (WHERE ${updateCardView.filterSql}) AS updates,
    count(*) FILTER (WHERE ${invalidCardView.filterSql}) AS invalidPending,
    count(*) FILTER (WHERE ${inconsistentCardView.filterSql}) AS inconsistentPending,
    count(*) FILTER (WHERE ${unconfirmedCardSql}) AS unconfirmed${blocked}
    FROM messages m WHERE m.pending_view IS NOT NULL${cardTrainerPredicate(trainerId)}`)
    .get(...cardTrainerParams(trainerId));
}

function pendingCardReport(db, now, after, view, trainer, unassigned) {
  const { onlyUnconfirmed, onlyBlocked, onlyHeld } = view;
  const trainerId = unassigned ? null : trainer?.id;
  const command = pendingCardCommand(view, undefined, trainerId);
  if (trainerId !== undefined && after !== undefined) {
    const anchor = db.prepare('SELECT trainer_id FROM messages WHERE id=?').get(after);
    if (anchor && anchor.trainer_id !== trainerId) {
      return `رقم المتابعة غير متاح. ابدأ من جديد بالأمر ${command}.`;
    }
  }
  const cardFilter = view.filterSql ?? (onlyBlocked ? brokenRequestCardLink() : onlyUnconfirmed ? unconfirmedCardSql : '1');
  const { total } = db.prepare(`SELECT count(*) AS total FROM messages m
    WHERE m.pending_view IS NOT NULL AND (${cardFilter})${cardTrainerPredicate(trainerId)}`)
    .get(...cardTrainerParams(trainerId));
  const heading = view.heading ?? (onlyBlocked ? blockedCardHeading
    : onlyUnconfirmed ? 'بطاقات جديدة بلا تأكيد وصول' : 'بطاقات بانتظار الإرسال أو التحديث');
  const scope = unassigned ? ' · بلا مدرب' : trainer ? ` لهذا المدرب: ${trainerNamePreview(trainer.name, 100)}` : '';
  if (!total) return `لا توجد ${heading}${scope}.`;
  // Explain only rows already matched by the same predicate used to stop delivery.
  const reasonSql = onlyBlocked ? blockedCardReasonSql : onlyHeld ? `CASE WHEN ${brokenRequestCardLink()} THEN ${blockedCardReasonSql} END` : 'NULL';
  const max = 20;
  const rows = db.prepare(`SELECT m.id, ${safeCardListColumns('m')}, ${reasonSql} AS reason, CASE
      WHEN ${onlyBlocked ? '1' : brokenRequestCardLink()} THEN 'broken_request'
      WHEN ${awaitingCorrection()} THEN 'correction'
      WHEN m.type='request' AND m.task_id=m.id AND EXISTS (SELECT 1 FROM tasks WHERE id=m.id) THEN 'task'
      WHEN (${awaitingReview()}) OR (${excludedFromReview()}) THEN 'review'
      WHEN ${awaitingIntake()} THEN 'intake'
      ELSE 'card'
    END AS lookup
    FROM messages m WHERE m.pending_view IS NOT NULL AND (${cardFilter})
      ${cardTrainerPredicate(trainerId)} AND m.id>? ORDER BY m.id LIMIT ?`)
    .all(...cardTrainerParams(trainerId), after ?? 0, max + 1);
  const lines = [`${heading}: ${total}${scope}`];
  if (!rows.length) return `لا توجد بطاقات أخرى بعد هذا الرقم. للعودة إلى البداية، أرسل ${command}.\n${lines[0]}`;
  let uncertain = false, uncertainRetryable = false, invalid = false, inconsistent = false, blocked = 0, retryable = 0;
  for (const { id, card_id, invalid_card_id, inconsistent_receipt, card_creation_unconfirmed, lookup, reason } of rows.slice(0, max)) {
    const mayHaveArrived = !invalid_card_id && !inconsistent_receipt && card_id == null && card_creation_unconfirmed === 1;
    const state = invalid_card_id ? 'رقم البطاقة غير صالح' : inconsistent_receipt ? 'سجلّ الوصول غير متّسق' : card_id > 0 ? 'تحديث معلّق' : mayHaveArrived ? 'لم يتأكّد وصول البطاقة' : 'لم تُرسل بعد';
    const detail = reason ? `: ${blockedCardReasons[reason]}` : '';
    const recovery = lookup === 'broken_request' ? 'رابط الطلب غير صالح' + detail
      : invalid_card_id || inconsistent_receipt ? 'راجع المحادثة الخاصة' : `/${lookup} ${id}`;
    if (onlyHeld) {
      const reasons = [];
      if (lookup === 'broken_request') reasons.push('رابط الطلب غير صالح' + detail);
      if (invalid_card_id) reasons.push('رقم البطاقة غير صالح');
      if (inconsistent_receipt) reasons.push('سجلّ الوصول غير متّسق');
      lines.push(`• رسالة #${id} · ${reasons.join('؛ ')}`);
    } else lines.push(`• رسالة #${id} · ${state} · ${recovery}`);
    uncertain ||= mayHaveArrived;
    invalid ||= Boolean(invalid_card_id);
    inconsistent ||= Boolean(inconsistent_receipt);
    if (lookup === 'broken_request') blocked++;
    else if (!invalid_card_id && !inconsistent_receipt) {
      retryable++;
      uncertainRetryable ||= mayHaveArrived;
    }
  }
  if (uncertain) lines.push(uncertainRetryable ? 'قد تكون البطاقة وصلت؛ راجع المحادثة قبل إعادة المحاولة يدويًا.'
    : 'قد تكون بطاقة بلا تأكيد ظهرت سابقًا؛ راجع المحادثة الخاصة.');
  if (inconsistent) lines.push('إرسال البطاقة ذات سجلّ الوصول غير المتّسق متوقّف. راجع المحادثة الخاصة والنسخة الاحتياطية.');
  if (invalid) lines.push('رقم البطاقة غير الصالح لا يثبت أنها جديدة. راجع المحادثة الخاصة قبل إعادة الإرسال.');
  if (onlyHeld) lines.push('للمراجعة فقط؛ لا تُرسل هذه البطاقات قبل التحقّق من أسباب إيقافها.');
  else if (onlyBlocked) lines.push('للمراجعة فقط؛ لا تُرسل هذه البطاقات قبل تصحيح رابط الطلب.');
  else {
    if (blocked) lines.push(`البطاقات الموقوفة لا تُرسل قبل تصحيح رابط الطلب. للمراجعة: ${pendingCardCommand(pendingCardViews.blocked_card_queue, undefined, trainerId)}`);
    if (retryable) {
      const unreadable = telegramRetryDelayUnreadable(db);
      lines.push(unreadable ? 'هذه القائمة لا تعيد الإرسال.' : 'هذه القائمة لا تعيد الإرسال؛ تحاول الجدولة تسليم البطاقات القابلة للإرسال.');
      const retryAt = telegramRetryAt(db, now.getTime());
      if (retryAt) lines.push(`إعادة محاولة البطاقات${blocked ? ' القابلة للإرسال' : ''} مؤجّلة حتى نحو ${formatDeadline(Math.ceil(retryAt / 60_000) * 60_000)} بتوقيت القدس.`);
      else if (unreadable) lines.push('تعذّر قراءة مهلة Telegram؛ أُوقف الإرسال التلقائي للبطاقات القابلة للإرسال.');
    }
  }
  if (rows.length > max) lines.push(`لبقية البطاقات: ${pendingCardCommand(view, rows[max - 1].id, trainerId)}`);
  return lines.join('\n');
}

const reminderReceiptCommand = '/pending تأكيد التذكيرات';
const unconfirmedReminderCommand = '/pending محاولات التذكير';
const reminderReviewViews = {
  reminder_receipts: {
    command: reminderReceiptCommand, heading: 'تكليفات تحتاج مراجعة تأكيد التذكير',
    empty: 'لا توجد تكليفات تحتاج مراجعة تأكيد التذكير.',
    count: unreadableReminderReceiptCountSql, page: unreadableReminderReceiptPageSql,
  },
  reminder_attempts: {
    command: unconfirmedReminderCommand, heading: 'تكليفات لها محاولة تذكير بلا تأكيد وصول',
    empty: 'لا توجد تكليفات لها محاولة تذكير بلا تأكيد وصول.',
    count: unconfirmedReminderCountSql, page: unconfirmedReminderPageSql, showRetry: true,
  },
};

function reminderReviewCommand(view, after, trainerId) {
  return `${view.command}${after === undefined ? '' : ` بعد ${after}`}${trainerId == null ? '' : ` id ${trainerId}`}`;
}

function reminderReviewReport(db, now, view, after, trainer) {
  if (trainer && after !== undefined) {
    // Keep numeric cutoffs for deleted tasks, but do not silently use a
    // known task from a different trainer's list to skip current entries.
    const anchor = db.prepare('SELECT trainer_id FROM tasks WHERE id=?').get(after);
    if (anchor && anchor.trainer_id !== trainer.id) {
      return `رقم المتابعة غير متاح. ابدأ من جديد بالأمر ${reminderReviewCommand(view, undefined, trainer.id)}.`;
    }
  }
  const scoped = trainer != null;
  const params = trainer ? [trainer.id] : [];
  const { total } = db.prepare(view.count(scoped)).get(...params);
  if (!total) return view.empty;
  const max = 20;
  const next = db.prepare(view.page(scoped)).all(...params, after ?? 0, max + 1);
  const lines = [`${view.heading}: ${total} (بتوقيت القدس)`];
  if (!next.length) return `${lines[0]}\nلا توجد تكليفات أخرى بعد هذا الرقم. للعودة: ${reminderReviewCommand(view, undefined, trainer?.id)}`;
  const visible = next.slice(0, max);
  for (const row of visible) {
    const link = row.has_task_card ? `/task ${row.id}` : `#${row.id} · رابط الطلب غير صالح`;
    lines.push(`• ${link} · ${trainerNamePreview(row.name, 80)} · ${formatSavedDeadline(instantMillis(row.due_instant))}`);
  }
  lines.push('راجع المحادثة للتأكد من الإرسال السابق. عرض هذه القائمة لا يعيد إرسال أي تذكير.');
  if (view.showRetry) {
    const retryAt = telegramRetryAt(db, now.getTime());
    if (retryAt) lines.push(`وقت إعداد القائمة، كانت مهلة Telegram حتى نحو ${formatDeadline(Math.ceil(retryAt / 60_000) * 60_000)} بتوقيت القدس.`);
    else if (telegramRetryDelayUnreadable(db)) lines.push(unreadableTelegramPause);
  }
  if (visible.some(row => !row.has_task_card)) {
    lines.push(`لمراجعة روابط الطلبات: ${brokenRequestLinksCommand(undefined, trainer?.id)}`);
  }
  if (next.length > max) lines.push(`للمتابعة: ${reminderReviewCommand(view, next[max - 1].id, trainer?.id)}`);
  return lines.join('\n');
}

function groupedKpiCommand(after, trainerId) {
  return '/pending تقييمات مجمعة' + (after == null ? '' : ` بعد ${after}`) + (trainerId == null ? '' : ` id ${trainerId}`);
}

function groupedKpiReport(db, after, trainer) {
  const rows = [];
  for (const id of groupedKpiIds(db, after ?? 0, trainer?.id)) {
    rows.push(id);
    if (rows.length > 20) break;
  }
  if (!rows.length) return after == null ? 'لا توجد تقييمات مجمّعة لم تُزامَن كرسالة واحدة.'
    : `لا توجد تقييمات مجمّعة أخرى بعد هذا الرقم. للعودة: ${groupedKpiCommand(undefined, trainer?.id)}.`;
  const lines = ['رسائل تقييم مجمّعة لم تُزامَن كرسالة واحدة:', ...rows.slice(0, 20).map(id => `• /kpigroup ${id}`)];
  lines.push('لفتح البطاقة استخدم رقم الرسالة أعلاه. إذا فصلت التقييمات من قبل، لا تعِد تحويلها.');
  if (rows.length > 20) lines.push(`للمتابعة: ${groupedKpiCommand(rows[19], trainer?.id)}`);
  return lines.join('\n');
}

function legacyKpiCommand(after, trainerId) {
  return '/pending تقييمات قديمة' + (after == null ? '' : ` بعد ${after}`) + (trainerId == null ? '' : ` id ${trainerId}`);
}

function legacyKpiReport(db, after, trainer) {
  if (!trainer) return 'حدّد المدرّب لعرض بطاقات التقييم القديمة، مثل /pending تقييمات قديمة #أحمد.';
  const rows = [];
  for (const row of legacyRecordedKpiRows(db, trainer.id, after ?? 0)) {
    rows.push(row);
    if (rows.length === 21) break;
  }
  if (!rows.length) return 'لا توجد بطاقات تقييم قديمة أخرى بحاجة إلى المراجعة.';
  const lines = ['بطاقات تقييم قديمة بحاجة إلى مراجعة:', ...rows.slice(0,20).map(({ id, reason }) =>
    `• /kpicard ${id} · ${reason === 'fence' ? 'علامة كود غير مغلقة' : 'صيغة نسبة تعرّف عليها البوت لاحقًا'}`),
    'قد تكون الدرجة الأولى وصلت بالفعل. راجع الملف قبل إعادة تحويل أي تقييم؛ لم يتغيّر السجل أو تبدأ المزامنة.'];
  if (rows.length > 20) lines.push(`للمتابعة: ${legacyKpiCommand(rows[19].id, trainer.id)}`);
  return lines.join('\n');
}

function brokenRequestLinksCommand(after, trainerId) {
  return '/pending روابط الطلبات' + (after == null ? '' : ` بعد ${after}`) + (trainerId == null ? '' : ` id ${trainerId}`);
}

const brokenRequestLinksSource = `FROM tasks LEFT JOIN messages request ON request.id=tasks.id
  WHERE ${openTask} AND (request.id IS NULL OR request.type IS NOT 'request' OR request.trainer_id IS NOT tasks.trainer_id
    OR request.task_id IS NOT tasks.id OR request.review IS NOT 'recorded')`;

function brokenRequestLinkCount(db) {
  return db.prepare(`SELECT count(*) AS total ${brokenRequestLinksSource} AND tasks.id>0`).get().total;
}

function brokenRequestReviewCommand(db, id, trainerId) {
  // Start just before this item so it stays visible even in a long queue.
  const after = id > 1 ? id - 1 : undefined;
  if (db.prepare(`SELECT 1 FROM messages m WHERE m.id=? AND m.pending_view IS NOT NULL
    AND (${brokenRequestCardLink()})`).get(id)) {
    return blockedCardCommand + (after == null ? '' : ` بعد ${after}`);
  }
  const scope = trainerId == null ? '' : ' AND tasks.trainer_id=?';
  if (db.prepare(`SELECT 1 ${brokenRequestLinksSource} AND tasks.id=?${scope}`)
    .get(id, ...(trainerId == null ? [] : [trainerId]))) {
    return brokenRequestLinksCommand(after, trainerId);
  }
  return null;
}

function brokenRequestLinksReport(db, after, trainer) {
  const rows = db.prepare(`SELECT tasks.id, CASE
      WHEN request.id IS NULL THEN 'missing'
      WHEN request.type IS NOT 'request' THEN 'type'
      WHEN request.trainer_id IS NOT tasks.trainer_id THEN 'trainer'
      WHEN request.task_id IS NULL THEN 'legacy'
      WHEN request.task_id IS NOT tasks.id THEN 'task'
      WHEN request.review IS NOT 'recorded' THEN 'review'
      ELSE NULL END AS issue
    ${brokenRequestLinksSource} AND tasks.id>? ${trainer ? 'AND tasks.trainer_id=?' : ''}
    ORDER BY tasks.id LIMIT 21`).all(after ?? 0, ...(trainer ? [trainer.id] : []));
  if (!rows.length) return 'لا توجد روابط طلبات أخرى تحتاج إلى مراجعة ضمن هذا العرض.';
  const labels = { missing: 'الطلب الأصلي غير موجود', type: 'السجل ليس طلبًا',
    trainer: 'المدرّب في الأرشيف لا يطابق التكليف', legacy: 'الطلب القديم بلا رقم تكليف مرتبط',
    task: 'الطلب مرتبط برقم تكليف مختلف', review: 'الطلب غير مسجّل' };
  const lines = ['تكليفات مفتوحة لا يمكن فتح بطاقاتها من رابط الطلب:',
    ...rows.slice(0, 20).map(({ id, issue }) => `• #${id} · ${labels[issue]}`),
    'هذه القائمة للمراجعة فقط؛ لم يتغيّر أي تكليف أو تذكير.'];
  if (rows.length > 20) lines.push(`للمتابعة: ${brokenRequestLinksCommand(rows[19].id, trainer?.id)}`);
  return lines.join('\n');
}

const replyClassificationAuditCommand = (after, trainerId) =>
  `/pending اختلاف التصنيف${after === undefined ? '' : ` بعد ${after}`}${trainerId == null ? '' : ` id ${trainerId}`}`;

function replyClassificationAudit(db, after, trainer) {
  // Only evaluate a bounded slice of valid confirmed links. Fetch a single
  // look-ahead row, but never emit the message text or mutate original decisions.
  const scanLimit = 60, displayLimit = 15;
  const rows = db.prepare(`SELECT m.id,m.outcome,m.original_text
    FROM messages m
    JOIN tasks t ON ${confirmedLink('m', 't')}
    JOIN messages r ON r.id=t.id AND r.type='request' AND r.review='recorded'
      AND r.task_id=t.id AND r.trainer_id=t.trainer_id
    WHERE m.id>? AND m.type='reply' AND m.review='confirmed' AND m.outcome IN ('done','followup')
      ${trainer ? 'AND m.trainer_id=?' : ''}
    ORDER BY m.id LIMIT ?`).all(after ?? 0, ...(trainer ? [trainer.id] : []), scanLimit + 1);
  const lines = ['ردود مؤكّدة اختلف تصنيفها الحالي عن المحفوظ'];
  const label = outcome => outcome === 'done' ? 'تسليم' : 'متابعة';
  let scanned = 0, found = 0;
  while (scanned < rows.length && scanned < scanLimit && found < displayLimit) {
    const row = rows[scanned++];
    const current = replyOutcome(row.original_text);
    if (current === row.outcome) continue;
    lines.push(`• الردّ #${row.id} · المحفوظ: ${label(row.outcome)} · الحالي: ${label(current)} · /reply ${row.id}`);
    found++;
  }
  if (!found) lines.push('لا يوجد اختلاف في هذه الدفعة من الردود.');
  lines.push('للمراجعة فقط؛ لم يتغيّر الربط أو التذكير.');
  if (scanned < rows.length) lines.push(`للمتابعة: ${replyClassificationAuditCommand(rows[scanned - 1].id, trainer?.id)}`);
  return lines.join('\n');
}

function pendingPages(db, now, { filter, alias, localId, after, day, month, reviewKind, unassignedCards, cardFilter }) {
  if (filter === 'split_line') return ['اكتب أمر /pending واختياراته في سطر واحد، مثل /pending اليوم id a.'];
  if (filter === 'unassigned_intake') return [unresolvedMessageReport(db, after, false, null, true)];
  if (filter === 'invalid_unassigned_intake') {
    return [`لا تجمع فلتر «بلا مدرّب» مع وسم أو معرّف مدرّب. استخدم ${unassignedIntakeCommand} وحده.`];
  }
  if (filter === 'invalid_unassigned_cards') {
    return [`لا تجمع فلتر «بلا مدرّب» مع وسم أو معرّف مدرّب. استخدم ${pendingCardCommand(pendingCardViews[cardFilter], undefined, null)} وحده.`];
  }
  const cardView = Object.hasOwn(pendingCardViews, filter) ? pendingCardViews[filter] : null;
  const blockedCorrection = filter === 'blocked_correction';
  const correction = filter === 'correction' || blockedCorrection;
  const intake = filter === 'intake';
  const reminderView = reminderReviewViews[filter];
  const replyView = replyViews[filter];
  const queueCommand = filter === 'reply_classification_audit' ? replyClassificationAuditCommand
    : filter === 'broken_request_links' ? brokenRequestLinksCommand
    : filter === 'legacy_kpi' ? legacyKpiCommand
    : filter === 'grouped_kpi' ? groupedKpiCommand
    : correction || intake ? (cursor, id) => unresolvedCommand(correction, cursor, id, false, blockedCorrection)
    : replyView ? (cursor, id) => reviewCommand(replyView, cursor, id, reviewKind)
    : reminderView ? (cursor, id) => reminderReviewCommand(reminderView, cursor, id)
    : cardView ? (cursor, id) => pendingCardCommand(cardView, cursor, unassignedCards ? null : id) : null;
  if (filter === 'invalid_month') return ['الشهر غير صالح. اكتب السنة بأربعة أرقام والشهر برقمين مثل /pending 2027-01.'];
  if (filter === 'invalid_date') return ['التاريخ غير صالح. اكتب تاريخًا موجودًا بصيغة السنة-الشهر-اليوم. مثال: /pending 2026-01-15.'];
  if (filter === 'invalid') return [`استخدم /pending لعرض الكل، أو /pending اليوم، أو /pending بكرا، أو /pending ٧ أيام، أو /pending 2026-01-15، أو /pending 2027-01، أو /pending متأخر، أو /pending بلا موعد، أو ${needsDeadlineCommand}، أو ${undatedByChoiceCommand}، أو ${invalidDeadlineCommand} للمواعيد التي تحتاج إلى تصحيح، أو /pending توضيح الموعد لاختيارات المواعيد، أو ${damagedDraftCommand} لمسودّات المواعيد غير المقروءة، أو /pending رد مقترح للتكليفات التي لها ردّ ينتظر التأكيد، أو /pending مراجعة لقائمة الردود، أو /pending تذكيرات للتذكيرات المستحقة غير المرسلة، أو /pending تأكيد التذكيرات لمراجعة سجلات التذكير غير المقروءة، أو /pending محاولات التذكير للمحاولات التي لم يصل تأكيدها. مثال لتصفية التكليفات: /pending اليوم #أحمد.`];
  const view = pendingViews[filter];
  let trainer;
  if (alias || localId) {
    const matches = alias ? trainerChoices(db, alias, {
      includeInactiveWithOpenTasks: !queueCommand || Boolean(reminderView) || filter === 'broken_request_links', includeInactiveWithReplyState: replyView ? filter : null,
      includeInactiveWithCorrection: blockedCorrection ? 'blocked' : correction,
      includeInactiveWithIntake: intake, includeInactiveWithPendingCards: cardView ? filter : null, includeInactiveForArchive: filter === 'legacy_kpi' || filter === 'reply_classification_audit',
    }).filter(option => filter !== 'legacy_kpi' || option.active || !legacyRecordedKpiRows(db, option.id, 0).next().done)
      : db.prepare('SELECT id,name,active FROM trainers WHERE id=?').all(localId);
    if (!matches.length) return ['لم أجد مدربًا مطابقًا. جرّب وسم المدرب أو معرّفه المحلي.'];
    if (matches.length > 1) {
      // Choosing a trainer starts a different queue view; the old cursor
      // can skip entries that were never shown in this trainer's list.
      const restart = queueCommand && after !== undefined;
      const choices = matches.slice(0, 12).map(option => {
        const retired = option.active === 0 ? ' (غير نشط)' : '';
        const period = day ?? month;
        const prefix = period ? `${period} ` : view?.prefix;
        const command = queueCommand ? queueCommand(undefined, option.id) : `/pending ${prefix}id ${option.id}`;
        const name = oneLineTrainerName(option.name) || 'اسم غير متاح';
        return `${preview(name, 100)}${retired}: ${command}`;
      });
      if (matches.length > choices.length) {
        choices.push(`عُرض أول ${choices.length} من ${matches.length} مدرّبًا. استخدم الاسم الكامل أو المعرّف المحلي لتضييق البحث.`);
      }
      const heading = restart ? 'وجدت أكثر من مدرب. اختر بالمعرّف المحلي لعرض قائمته من البداية:'
        : 'وجدت أكثر من مدرب. اختر بالمعرّف المحلي:';
      return [`${heading}\n${choices.join('\n')}`];
    }
    trainer = matches[0];
  }
  // Resolve the trainer first so restarting a malformed continuation cannot
  // silently widen an alias-scoped queue to all trainers.
  if (queueCommand && !intake && after !== undefined && (!Number.isSafeInteger(after) || after <= 0)) {
    return [`رقم المتابعة غير صالح. ابدأ من جديد بالأمر ${queueCommand(undefined, trainer?.id)}.`];
  }
  if (filter === 'reply_classification_audit') return [replyClassificationAudit(db, after, trainer)];
  if (filter === 'broken_request_links') return [brokenRequestLinksReport(db, after, trainer)];
  if (filter === 'legacy_kpi') return [legacyKpiReport(db, after, trainer)];
  if (filter === 'grouped_kpi') return [groupedKpiReport(db, after, trainer)];
  if (correction || intake) return [unresolvedMessageReport(db, after, correction, trainer, false, blockedCorrection)];
  if (replyView) return [reviewReport(db, replyView, after, trainer, reviewKind)];
  if (cardView) return [pendingCardReport(db, now, after, cardView, trainer, unassignedCards)];
  if (reminderView) return [reminderReviewReport(db, now, reminderView, after, trainer)];
  const scopeText = trainer ? ` لهذا المدرب: ${trainerNamePreview(trainer.name, 100)}` : '';
  const dayRange = reportDayRange(now, { filter, day, month });
  const span = dayRange && (dayRange.first === dayRange.last ? dayRange.first : `${dayRange.first} إلى ${dayRange.last}`);
  const heading = span ? `${view.heading} · ${span}` : view.heading;
  return summaryPages(db, now, {
    filter, heading, dayRange, onlyTrainer: trainer?.id, empty: `${view.empty}${scopeText}.`,
    asOfLabel: filter === 'due_reminders' ? evaluationLabel(now) + dueReminderWaitLabel(db, now)
      : filter === 'overdue' ? evaluationLabel(now) : '',
  });
}

function readPendingReport(value) {
  let progress;
  try { progress = JSON.parse(value); } catch { return { kind: 'unreadable' }; }
  const fields = progress && typeof progress === 'object' && !Array.isArray(progress)
    ? Object.keys(progress).length : -1;
  if (fields === 0) return { kind: 'complete' };
  if (fields === 3 && validUnconfirmedPageCount(progress)) return { kind: 'unconfirmed_page' };
  if (fields === 1 && progress.recoveryNotice === 'unconfirmed') return { kind: 'unconfirmed_notice' };
  if (fields === 1 && progress.recoveryNotice === 'retry') return { kind: 'retry_notice' };
  if (validPageProgress(progress)) {
    const { confirmedPrefix, pages, next } = progress;
    if (!Object.hasOwn(progress, 'confirmedPrefix') ||
        (Number.isSafeInteger(confirmedPrefix) && confirmedPrefix > 0 && next === 0 &&
          Number.isSafeInteger(confirmedPrefix + pages.length))) return { kind: 'pages', progress };
  }
  return { kind: 'unreadable' };
}

function pendingReportBackupWarnings(db) {
  const counts = { unconfirmedPages: 0, unconfirmedNotices: 0, unreadable: 0 };
  for (const { value } of db.prepare("SELECT value FROM settings WHERE key GLOB 'pending_report:*'").iterate()) {
    switch (readPendingReport(value).kind) {
      case 'unconfirmed_page': counts.unconfirmedPages++; break;
      case 'unconfirmed_notice': counts.unconfirmedNotices++; break;
      case 'unreadable': counts.unreadable++; break;
    }
  }
  return counts;
}

async function sendOpenTasks(db, now, message, request, send, clock = () => now.getTime()) {
  const key = `pending_report:${message.chat.id}:${message.message_id}`;
  const relative = relativeDayFilters.has(request.filter);
  let renderedOn = null;
  const saved = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  const write = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
  const save = state => {
    if (state?.pages) {
      // Only the unsent suffix is needed for a retry. Keep the count, not
      // the accepted page bodies, and retain the original calendar cutoff.
      const confirmedPrefix = (state.confirmedPrefix ?? 0) + state.next;
      return write.run(key, JSON.stringify({ pages: state.pages.slice(state.next), next: 0,
        ...(confirmedPrefix ? { confirmedPrefix } : {}), ...(renderedOn ? { renderedOn } : {}) }));
    }
    return write.run(key, JSON.stringify(state ?? {}));
  };
  let progress;
  if (saved) {
    const state = readPendingReport(saved.value);
    // A fresh command gets a new message ID and a live report; replaying this
    // ID cannot repeat a possibly delivered page or silently skip ahead.
    if (state.kind === 'complete' || state.kind === 'unconfirmed_page' || state.kind === 'unconfirmed_notice') return;
    if (!('progress' in state)) {
      // Retire the damaged snapshot before sending. Retrying a definite
      // rejection needs only the cue, never the previous report bodies.
      save({ recoveryNotice: 'unconfirmed' });
      try {
        await send('تعذّر استئناف هذا التقرير. أرسل الأمر نفسه كرسالة جديدة لعرض القائمة الحالية.');
      } catch (error) {
        if (!telegramDeliveryUncertain(error)) save({ recoveryNotice: 'retry' });
        throw error;
      }
      save(null);
      return;
    }
    progress = state.progress;
    // Old snapshots did not record their render date. The original message
    // timestamp does not tell us when its relative dates were evaluated.
    if (relative && validCalendarDay(progress.renderedOn)) renderedOn = progress.renderedOn;
  } else {
    if (relative) renderedOn = summarySchedule(now).date;
    progress = { pages: pendingPages(db, now, request), next: 0 };
    save(progress);
  }
  let expired = false;
  const canSend = () => {
    if (!relative || renderedOn === summarySchedule(clock()).date) return true;
    expired = true;
    return false;
  };
  await deliverPages(progress, send, save, canSend, progress.confirmedPrefix ?? 0);
  if (expired) {
    // Retire old page bodies before sending any notice, so a lost notice
    // acknowledgement cannot trigger another one for the same command.
    save(null);
    await send('القائمة المحفوظة لم تعد صالحة لهذا اليوم. أرسل الأمر من جديد لعرض التكليفات الحالية.');
  }
}

module.exports = { sendSummary, dailySummaryProgress, summaryDeliveryStatus, deadlineDecisionStatus,
  parsePendingRequest, sendOpenTasks, groupedKpiCommand, pendingReportBackupWarnings, pendingCardCounts, newCardView, updateCardView, invalidCardView, inconsistentCardView, heldCardView, blockedCardCommand, blockedCardHeading, unconfirmedCardCommand, unassignedCardCommand, reminderReceiptCommand, unconfirmedReminderCommand,
  needsDeadlineCount, needsDeadlineCommand, invalidDeadlineCount, invalidDeadlineCommand, damagedDraftCommand, brokenRequestLinksCommand, brokenRequestLinkCount,
  brokenRequestReviewCommand, unassignedIntakeCommand, blockedCorrectionCommand, zoneDecisionCommand, deliveryConflictCommand };
