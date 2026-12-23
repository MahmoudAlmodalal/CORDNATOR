'use strict';
const { archive, authorized, awaitingIntake, usableMessageId, isForwarded, brokenRequestCardLink } = require('./archive');
const { trainerChoices, identify, formerTrainerReplySelection, canSelectTrainer, isTrainerTag } = require('./trainers');
const { classify, ensureTask, noteReview } = require('./assignments');
const { kpiEntry, groupedKpiCandidate, hasMultipleKpiScores, setGroupedKpiAcknowledged, invalidateGroupedKpiAcknowledgement } = require('./trainer-sheet-data');
const { parseDue, clarifyDue, startDue, enterDueDate, enterDueTime, deadlineReplyHasForeignZone, deadlineReplyRange, deadlineReplyApproximateTime, deadlineReplyClockOnly, changeDueDay, readDueDraft } = require('./dates');
const { renderCardDelivery } = require('./cards');
const { confirmReply, prepareReply, replyOutcome, deliveryProposalConflict, awaitingReview, excludedFromReview, confirmedLink } = require('./replies');
const { stageCorrection, commitCorrection, readCorrectionDraft, awaitingCorrection } = require('./corrections');
const { transaction, markDirty } = require('./db');
const { isRateLimit, telegramDefinitelyNotDelivered, ProviderRequestError,
  TelegramCredentialUnavailableError, TelegramSendUnconfirmedError } = require('./provider-errors');
const { sqlExactInstant, sqlDeadline, instantMillis } = require('./sql-timestamps');
const { invalidSavedCardIdSql, inconsistentCardDelivery } = require('./card-delivery-status');
const { unconfirmedCardCommand, brokenRequestReviewCommand } = require('./summary');

const passiveCardUpdate = Symbol('passiveCardUpdate');
class PassiveCardDeliveryFailure {
  constructor(error) { this.error = error; }
}
const unchangedCorrection = Symbol('unchangedCorrection');
const passivePreviewActions = new Set(['text', 'trainers', 'tasks', 'types', 'trainersPage', 'tasksPage', 'target', 'cancel']);
const notifyStaleDeadline = Symbol('notifyStaleDeadline');
const staleDeadlineReceipt = 'stale-deadline';
const notifyForeignDeadlineZone = Symbol('notifyForeignDeadlineZone');
const foreignDeadlineZoneReceipt = 'foreign-deadline-zone';
const foreignDeadlineZoneNotice = 'ما انحفظ الموعد لأنه مكتوب بتوقيت مختلف. ابعت التاريخ والساعة بتوقيت القدس.';
const notifyDeadlineRange = Symbol('notifyDeadlineRange');
const deadlineRangeReceipt = 'deadline-range';
const notifyApproximateDeadline = Symbol('notifyApproximateDeadline');
const approximateDeadlineReceipt = 'approximate-deadline';
const notifyDeadlineDateNeeded = Symbol('notifyDeadlineDateNeeded');
const deadlineDateNeededReceipt = 'deadline-date-needed';
const notifyBrokenRequest = Symbol('notifyBrokenRequest');
const brokenRequestReceipt = 'broken-request';
const staleDeadlineNotice = 'ردّك انبعت قبل فتح تعديل الموعد الحالي. ما انحفظ الموعد؛ ابعته من جديد على البطاقة.';
const reviewDeliveryTarget = 'ما انحفظ الربط. الردّ يشير إلى عمل غير المقترح. اضغط «اختيار تكليف آخر» وراجع الاختيار.';
const useLatestCard = 'ما انحفظ اختيارك. افتح أحدث بطاقة وحاول من جديد.';
const directoryHeldTap = 'ما انحفظ اختيارك بسبب دليل المدرّبين. راجع /sync واضغط من جديد بعد ما ينصلح.';
const brokenRequestCardNotice = 'تعذّر فتح البطاقة: رابط الطلب المحفوظ للتكليف غير صالح.';
const invalidCardIdNotice = 'ما انرسلت البطاقة: رقمها المحفوظ غير صالح. راجع المحادثة الخاصة والنسخة الاحتياطية.';
const inconsistentCardNotice = 'ما انرسلت البطاقة: سجلّ تأكيد وصولها غير متّسق. راجع المحادثة الخاصة والنسخة الاحتياطية.';
const brokenRequestEditReason = 'ما انحفظ التعديل. رابط الطلب المحفوظ غير صالح.';
const oldBrokenRequestTapNotice = 'ما انحفظ التعديل. رابط الطلب المحفوظ كان غير صالح وقت المحاولة. بعد تصحيح الرابط، افتح البطاقة من جديد.';
const requestLinkNotice = (db, id, reason) => {
  const command = brokenRequestReviewCommand(db, id);
  return reason + (command ? ` للمراجعة، أرسل:\n${command}` : ' راجع الأرشيف.');
};
const requestCardLinkIsBroken = (db, id) => db.prepare(`SELECT 1 FROM messages m
  WHERE m.id=? AND (${brokenRequestCardLink()})`).get(id) != null;
const directoryHeldDeadline = 'ما انحفظ الموعد بسبب دليل المدرّبين. راجع /sync وابعت الموعد من جديد بعد ما ينصلح.';

const byId = (db, id) => db.prepare(`SELECT *, ${sqlExactInstant('original_at')} AS original_instant
  FROM messages WHERE id=?`).get(id);
const dueState = (db, id) => db.prepare(`SELECT ${sqlDeadline('due_at')} AS due_instant,due_draft
  FROM tasks WHERE id=?`).get(id);

function readCardView(raw) {
  // An unreadable menu/page can be reset. The task and edit drafts are
  // separate records and must not be reset with the display state.
  if (raw) {
    try {
      const saved = JSON.parse(raw);
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        const view = {};
        if (['trainers', 'tasks', 'types', 'clearDue'].includes(saved.menu)) view.menu = saved.menu;
        for (const key of ['page', 'textPage']) {
          if (Number.isSafeInteger(saved[key]) && saved[key] >= 0) view[key] = saved[key];
        }
        for (const key of ['alias', 'notice']) {
          if (typeof saved[key] === 'string') view[key] = saved[key];
        }
        return view;
      }
    } catch { /* Rebuild the default view below. */ }
  }
  return {};
}

function saveDue(db, taskId, result) {
  if (result.draft) {
    db.prepare('UPDATE tasks SET due_draft=? WHERE id=?').run(JSON.stringify(result.draft), taskId);
  } else {
    // Re-adding an explicitly removed deadline also re-arms reminders for
    // records cleared before the reminder marker was reset on removal.
    db.prepare(`UPDATE tasks SET due_at=?, due_draft=NULL, due_cleared=0,
      last_reminder_for=CASE WHEN due_cleared=1 THEN NULL ELSE last_reminder_for END
      WHERE id=?`).run(result.dueAt, taskId);
  }
}

function saveDueEdit(db, taskId, previousInstant, result) {
  saveDue(db, taskId, result);
  // An offset spelling and its UTC spelling are the same exported deadline.
  if (result.dueAt && Date.parse(result.dueAt) !== instantMillis(previousInstant)) markDirty(db);
}

function resolve(db, m, alreadyRecordedNote = false) {
  if (m.type === 'reply') prepareReply(db, m);
  if (m.type === 'note') db.prepare("UPDATE messages SET review=? WHERE id=?").run(noteReview(m.original_text, m.trainer_id, alreadyRecordedNote), m.id);
  if (m.type === 'request' && m.trainer_id) {
    ensureTask(db, m);
    const task = db.prepare(`SELECT t.due_at,t.due_draft,t.due_cleared,
      COALESCE(${sqlExactInstant('m.original_at')}, ${sqlExactInstant('m.received_at')}) AS anchor_instant
      FROM tasks t JOIN messages m ON m.id=t.id WHERE t.id=?`).get(m.id);
    if (!task.due_at && !task.due_draft && !task.due_cleared && task.anchor_instant != null) {
      const anchor = new Date(instantMillis(task.anchor_instant)).toISOString();
      saveDue(db, m.id, parseDue(m.original_text, anchor));
    }
  }
}

function isIntakeScore(m) {
  return m.type === 'unknown' && m.review === 'pending' && kpiEntry(m.original_text)?.score != null
    && !hasMultipleKpiScores(m.original_text);
}

function change(db, m, field, value) {
  // A score discovered in an existing intake card needs a review before it
  // can become eligible for Sheets, unlike an ordinary intake label.
  if ((field === 'type' && value === 'note' && isIntakeScore(m)) ||
      m.draft || m.task_id != null || (m.type === 'reply' && m.candidate_id != null)) {
    stageCorrection(db, m.id, { [field]: value });
    return passiveCardUpdate;
  }
  const column = field === 'type' ? 'type' : 'trainer_id';
  if (m[column] === value) return passiveCardUpdate;
  if (m.type === 'note') invalidateGroupedKpiAcknowledgement(db, m.id);
  db.prepare(`UPDATE messages SET ${column}=? WHERE id=?`).run(value, m.id);
  resolve(db, byId(db, m.id), m.type === 'note' && m.review === 'recorded');
  markDirty(db);
}

function act(db, m, action, value, now) {
  const view = readCardView(m.card_view);
  const canEditDue = m.type === 'request' && m.task_id === m.id && !m.draft;
  if (action === 'text') return { ...view, textPage: Number(value) || 0 };
  if (m.type === 'reply' && m.review === 'excluded') {
    if (action === 'restoreReview' && db.prepare(`UPDATE messages SET review='pending'
        WHERE id=? AND ${excludedFromReview('')}`).run(m.id).changes) {
      prepareReply(db, m);
      markDirty(db);
    }
    return {};
  }
  if (m.draft != null && !readCorrectionDraft(m.draft, m.id) && action !== 'cancel') return {};
  if (action === 'trainersPage' || action === 'tasksPage') return { ...view, page: Number(value) || 0 };
  if (['trainers', 'tasks', 'types'].includes(action)) return { menu: action, page: Number(value) || 0 };
  switch (action) {
    case 'person':
      return !canSelectTrainer(db, m, value) || change(db, m, 'trainer_id', value) === passiveCardUpdate
        ? passiveCardUpdate : {};

    case 'type':
      if (value === 'request' && m.type !== 'request' && m.trainer_id != null
          && !canSelectTrainer(db, m, m.trainer_id)) {
        return { notice: 'لا يمكن إنشاء تكليف جديد لمدرّب سابق. اختر مدرّبًا نشطًا أولًا.' };
      }
      return !['request', 'reply', 'note'].includes(value) || change(db, m, 'type', value) === passiveCardUpdate
        ? passiveCardUpdate : {};
    case 'target':
      stageCorrection(db, m.id, { task_id: Number(value) });
      break;
    case 'apply': {
      const pending = readCorrectionDraft(m.draft, m.id);
      if (pending?.type === 'note' && !pending.trainer_id && isIntakeScore(m)) break;
      const corrected = m.draft && commitCorrection(db, m.id);
      if (corrected?.unchanged) return unchangedCorrection;
      if (corrected && !corrected.draft) {
        resolve(db, corrected);
        markDirty(db);
      }
      break;
    }
    case 'cancel': {
      if (m.draft == null) break;
      // Saved drafts bypass the pending-outcome upgrade. On leaving a draft,
      // refresh only the proposal; preserve the original target and link.
      const pending = m.type === 'reply' && m.review === 'pending' && m.task_id == null;
      if (pending) db.prepare('UPDATE messages SET draft=NULL, outcome=? WHERE id=?')
        .run(replyOutcome(m.original_text), m.id);
      else db.prepare('UPDATE messages SET draft=NULL WHERE id=?').run(m.id);
      break;
    }
    case 'excludeReview':
      if (db.prepare(`UPDATE messages SET review='excluded',candidate_id=NULL,outcome=NULL
          WHERE id=? AND type='reply' AND review='pending' AND task_id IS NULL AND draft IS NULL`).run(m.id).changes) markDirty(db);
      break;
    case 'confirm':
      if (!m.draft && m.review === 'pending' && m.candidate_id === Number(value) && confirmReply(db, m.id, Number(value))) {
        markDirty(db);
      }
      break;
    case 'startDue':
      if (canEditDue) {
        const task = dueState(db, m.id);
        if (task && !readDueDraft(task.due_draft)) {
          const anchor = task.due_instant == null ? now.toISOString() : new Date(instantMillis(task.due_instant)).toISOString();
          const edit = startDue(anchor);
          if (edit.draft) edit.draft.openedAtSecond = Math.floor(now.getTime() / 1000);
          saveDue(db, m.id, edit);
        }
      }
      return {};
    case 'cancelDue':
      if (canEditDue) db.prepare('UPDATE tasks SET due_draft=NULL WHERE id=?').run(m.id);
      return {};
    case 'skipDue':
      if (canEditDue) db.prepare(`UPDATE tasks SET due_draft=NULL, due_cleared=1
        WHERE id=? AND due_at IS NULL AND due_draft IS NOT NULL`).run(m.id);
      return {};
    case 'clearDue': {
      const task = canEditDue ? db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=?').get(m.id) : null;
      return task?.due_at && !task.due_draft ? { menu: 'clearDue' } : {};
    }
    case 'confirmClearDue':
      if (canEditDue && view.menu === 'clearDue') {
        const cleared = db.prepare(`UPDATE tasks SET due_at=NULL,due_cleared=1,last_reminder_for=NULL
          WHERE id=? AND due_at IS NOT NULL AND due_draft IS NULL`).run(m.id);
        if (cleared.changes) markDirty(db);
      }
      return {};
    case 'changeDueDay':
    case 'due': {
      const task = canEditDue ? dueState(db, m.id) : null;
      const dueDraft = readDueDraft(task?.due_draft);
      if (dueDraft) {
        const result = action === 'changeDueDay' ? changeDueDay(dueDraft) : clarifyDue(dueDraft, value);
        saveDueEdit(db, m.id, task.due_instant, result);
      }
      return {};
    }
    default: return {};
  }
  return {};
}

function queueCard(db, id, view = {}) {
  db.prepare('UPDATE messages SET revision=revision+1, pending_view=? WHERE id=?').run(JSON.stringify(view), id);
  return id;
}

async function showCard(db, api, message, { kind, id }) {
  // A manual lookup also uses Telegram's card API. Leave a deferred card
  // queued and do not mark the command handled before delivery is possible.
  if (api.ready?.() === false) return;
  const review = kind === 'review';
  const confirmedReply = kind === 'reply';
  const intake = kind === 'intake';
  const correction = kind === 'correction';
  const queued = kind === 'card';
  const grouped = kind === 'kpigroup';
  const evaluation = kind === 'kpicard';
  const key = `${kind}_lookup:${message.chat.id}:${message.message_id}`;
  const markHandled = db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'1')");
  const result = transaction(db, () => {
    if (db.prepare('SELECT 1 FROM settings WHERE key=?').get(key)) return;
    if (!Number.isSafeInteger(id) || id <= 0) return {
      notice: review || confirmedReply ? `اكتب الأمر ورقم الردّ في سطر واحد، مثل /${kind} 42.`
        : intake || correction || queued || grouped || evaluation ? `اكتب الأمر ورقم الرسالة في سطر واحد، مثل /${kind} 42.`
          : 'اكتب الأمر ورقم التكليف في سطر واحد، مثل /task 42.',
    };
    const isTask = kind === 'task';
    const row = db.prepare(review ? `SELECT m.id FROM messages m WHERE m.id=?
      AND ((${awaitingReview()}) OR (${excludedFromReview()}))`
      : confirmedReply ? `SELECT m.id FROM messages m
        JOIN tasks t ON ${confirmedLink('m', 't')}
        JOIN messages r ON r.id=t.id AND r.type='request' AND r.review='recorded'
          AND r.task_id=t.id AND r.trainer_id=t.trainer_id
        WHERE m.id=? AND m.outcome IN ('done','followup')`
      : intake ? `SELECT m.id FROM messages m WHERE m.id=? AND ${awaitingIntake()}`
      : correction ? `SELECT m.id FROM messages m WHERE m.id=? AND ${awaitingCorrection()}`
      : grouped ? `SELECT m.id,m.original_text FROM messages m WHERE m.id=? AND ${groupedKpiCandidate()}`
      : evaluation ? `SELECT id,original_text FROM messages WHERE id=? AND type='note' AND review='recorded'
        AND trainer_id IS NOT NULL AND draft IS NULL`
      : queued ? 'SELECT id FROM messages WHERE id=? AND pending_view IS NOT NULL'
      : `SELECT m.id
      FROM tasks t JOIN messages m ON m.id=t.id AND m.type='request' AND m.review='recorded' AND m.task_id=t.id AND m.trainer_id=t.trainer_id
      WHERE t.id=?`).get(id);
    if ((!row && isTask && db.prepare('SELECT 1 FROM tasks WHERE id=?').get(id)) ||
        (row && !isTask && requestCardLinkIsBroken(db, row.id))) {
      return { notice: requestLinkNotice(db, id, brokenRequestCardNotice) };
    }
    if (!row || (grouped && !hasMultipleKpiScores(row.original_text)) || (evaluation && !kpiEntry(row.original_text))) return { notice: review ? 'لم أجد ردًّا بهذا الرقم بانتظار المراجعة.'
      : confirmedReply ? 'لم أجد ردًّا مؤكّدًا مرتبطًا بتكليف بهذا الرقم. للردود المنتظرة استخدم /review.'
      : intake ? 'لم أجد رسالة بهذا الرقم بانتظار الفرز.'
      : correction ? 'لم أجد مسودّة تصحيح لهذا الرقم.'
      : grouped ? 'لم أجد رسالة تقييمات مجمّعة بهذا الرقم.'
      : evaluation ? 'لم أجد ملاحظة تقييم مسجّلة متاحة بهذا الرقم.'
      : queued ? 'لا توجد بطاقة معلّقة بهذا الرقم. استخدم /pending بطاقات لعرض القائمة الحالية.'
      : 'لم أجد تكليفًا بهذا الرقم.' };
    // Resolve eligibility before testing the binding; do not decode an
    // unsafe SQLite integer or silently reinterpret it as an unbound card.
    const binding = db.prepare(`SELECT card_id FROM messages WHERE id=? AND NOT (${invalidSavedCardIdSql()})`).get(row.id);
    if (!binding) return { notice: invalidCardIdNotice };
    if (db.prepare(`SELECT 1 FROM messages WHERE id=? AND (${inconsistentCardDelivery})`).get(row.id)) {
      return { notice: inconsistentCardNotice };
    }
    // A lookup does not change the card, so its displayed buttons stay valid
    // even if Telegram is temporarily unreachable.
    db.prepare("UPDATE messages SET pending_view=COALESCE(pending_view, card_view, '{}') WHERE id=?").run(row.id);
    return { row: { ...row, card_id: binding.card_id } };
  });
  if (!result) return;
  const { row, notice } = result;
  const cardId = row && await deliverCard(db, api, row.id);
  // Retry the edit if it failed, but do not replay a one-off notice if its
  // send may already have reached Telegram before a connection error.
  if (!markHandled.run(key).changes) return;
  try {
    if (notice) await api.send(notice);
    else if (cardId != null && cardId === row.card_id) {
      const title = review || confirmedReply ? 'الردّ' : evaluation ? 'التقييم' : intake || correction || queued || grouped ? 'الرسالة' : 'التكليف';
      await api.send(`بطاقة ${title} #${row.id}`, cardId);
    }
  } catch (error) {
    // A rate-limit response explicitly rejected this send; a timeout didn't.
    if (isRateLimit(error)) db.prepare('DELETE FROM settings WHERE key=?').run(key);
    throw error;
  }
}

function isGroupedKpiCardAction(update) {
  return /^\d+:\d+:(?:groupAcknowledge|groupRestore):$/u.test(update?.callback_query?.data ?? '');
}

function routeCallback(db, query, now) {
  const heldKey = typeof query.id === 'string' && query.id ? `broken_request_tap:${query.id}` : null;
  if (heldKey && db.prepare('SELECT 1 FROM settings WHERE key=?').get(heldKey)) {
    return { notice: oldBrokenRequestTapNotice };
  }
  const card = db.prepare(`SELECT *, ${sqlExactInstant('original_at')} AS original_instant
    FROM messages WHERE card_id=?`).get(query.message.message_id);
  const [id, rev, action, value] = String(query.data).split(':');
  if (card && String(card.id) === id && String(card.revision) === rev) {
    if (card.type === 'request' && requestCardLinkIsBroken(db, card.id)) {
      // This exact tap must not apply later when the archive has been repaired.
      if (heldKey) db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES (?,'1')").run(heldKey);
      return { notice: requestLinkNotice(db, card.id, brokenRequestEditReason) };
    }
    if (action === 'groupAcknowledge' || action === 'groupRestore') {
      if (!isGroupedKpiCardAction({ callback_query: query }) ||
          !setGroupedKpiAcknowledged(db, card, action === 'groupAcknowledge')) return { notice: useLatestCard };
      return { id: queueCard(db, card.id, readCardView(card.card_view)), passive: true };
    }
    if (action === 'confirm' && card.type === 'reply' && card.review === 'pending' && card.task_id == null &&
        !card.draft && String(card.candidate_id) === value && deliveryProposalConflict(db, card) != null) {
      // Refresh older cards without accepting their direct confirmation.
      return { id: queueCard(db, card.id, readCardView(card.card_view)), notice: reviewDeliveryTarget };
    }
    const view = act(db, card, action, value, now);
    if (view === unchangedCorrection) return {
      id: queueCard(db, card.id), passive: true,
      notice: 'البيانات المؤكّدة كما هي. لم يُطلب رفع ملفات جديدة.',
    };
    // Browsing or staging the displayed card is not a request to flush
    // other queued cards or provider writes from an earlier update.
    if (view === passiveCardUpdate) return { id: queueCard(db, card.id), passive: true };
    return { id: queueCard(db, card.id, view), passive: passivePreviewActions.has(action) };
  }
  // Keep the existing binding check: the following lookup is only for a
  // private acknowledgement. Never attach or apply a button to a lost card.
  const recordId = Number(id), revision = Number(rev);
  if (!action || !Number.isSafeInteger(recordId) || recordId <= 0 || String(recordId) !== id
      || !Number.isSafeInteger(revision) || revision < 0 || String(revision) !== rev) return {};
  if (card) return String(card.id) === id && revision < card.revision ? { notice: useLatestCard } : {};
  const saved = db.prepare(`SELECT card_id,revision,pending_view,card_creation_unconfirmed
    FROM messages WHERE id=?`).get(recordId);
  if (!saved || revision > saved.revision) return {};
  if (saved.card_id == null && saved.pending_view != null && saved.card_creation_unconfirmed === 1) {
    return { notice: `ما انحفظ اختيارك. وصول البطاقة مش مؤكّد. راجع ${unconfirmedCardCommand}.` };
  }
  return saved.card_id > 0 ? { notice: useLatestCard } : {};
}

function route(db, update, config, now) {
  const message = update.message;
  if (!isForwarded(message) && typeof message.text === 'string' && message.reply_to_message) {
    const hashtag = isTrainerTag(message.text);
    const prefix = hashtag ? 'hashtag:' : 'card_reply:';
    const receipt = db.prepare('SELECT value FROM settings WHERE key=?');
    const suffix = `${message.chat.id}:${message.message_id}`;
    const key = prefix + suffix;
    // A copied tag previously routed as a clock reply is not a new edit.
    if (hashtag && !message.text.startsWith('#') && receipt.get('card_reply:' + suffix)) return passiveCardUpdate;
    const prior = receipt.get(key)?.value;
    if (prior === brokenRequestReceipt || (!hashtag && (prior === staleDeadlineReceipt ||
        prior === foreignDeadlineZoneReceipt || prior === deadlineRangeReceipt || prior === approximateDeadlineReceipt || prior === deadlineDateNeededReceipt))) return passiveCardUpdate;
    const m = db.prepare('SELECT * FROM messages WHERE card_id=?').get(message.reply_to_message.message_id);
    if (!m) return;
    if (m.type === 'request' && requestCardLinkIsBroken(db, m.id)) {
      const held = db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)').run(key, brokenRequestReceipt);
      return held.changes ? { kind: notifyBrokenRequest, text: requestLinkNotice(db, m.id, brokenRequestEditReason) }
        : passiveCardUpdate;
    }
    if (m.review === 'excluded') return;
    const taskCard = m.type === 'request' && m.task_id === m.id;
    if (hashtag ? m.draft != null && !readCorrectionDraft(m.draft, m.id) : !taskCard) return;
    // Remember the delivery even if a task-card reply cannot be used now.
    // A replay must not apply old text to a deadline edit opened afterward.
    const seen = db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'1')").run(key);
    if (!seen.changes) return;
    if (!hashtag) {
      if (m.draft != null) return;
      const task = dueState(db, m.id);
      const dueDraft = readDueDraft(task?.due_draft);
      if (!dueDraft) return;
      const due = enterDueDate(dueDraft, message.text) ?? enterDueTime(dueDraft, message.text);
      const foreignZone = !due && deadlineReplyHasForeignZone(dueDraft, message.text);
      const range = !due && !foreignZone && deadlineReplyRange(message.text);
      const approximate = !due && !foreignZone && !range && deadlineReplyApproximateTime(message.text);
      const missingDate = !due && !foreignZone && !range && !approximate && dueDraft.deliveryConflictReview && !dueDraft.day &&
        deadlineReplyClockOnly(message.text);
      if (!due && !foreignZone && !range && !approximate && !missingDate) return;
      const opened = dueDraft.openedAtSecond, sent = message.date;
      // Telegram timestamps only have second precision. A matching second,
      // legacy draft, or missing sent time is not proof that the reply is old.
      if (Number.isSafeInteger(opened) && opened > 0 && opened <= Math.floor(now.getTime() / 1000) &&
          Number.isSafeInteger(sent) && sent > 0 && sent < opened) {
        // Save before requesting the one-off notice, including when the receipt is lost.
        db.prepare('UPDATE settings SET value=? WHERE key=?').run(staleDeadlineReceipt, key);
        return notifyStaleDeadline;
      }
      if (foreignZone) {
        db.prepare('UPDATE settings SET value=? WHERE key=?').run(foreignDeadlineZoneReceipt, key);
        return notifyForeignDeadlineZone;
      }
      if (range) {
        db.prepare('UPDATE settings SET value=? WHERE key=?').run(deadlineRangeReceipt, key);
        const type = range === 'date' ? 'تواريخ' : 'ساعات';
        const next = range === 'clock' && dueDraft.day ? 'ساعة واحدة' : 'تاريخًا واحدًا وساعة محدّدة';
        return { kind: notifyDeadlineRange, text: `ما انحفظ الموعد لأنه نطاق ${type}. ابعت ${next} بتوقيت القدس.` };
      }
      if (approximate) {
        db.prepare('UPDATE settings SET value=? WHERE key=?').run(approximateDeadlineReceipt, key);
        const example = dueDraft.day ? 'ساعة محدّدة مثل 17:30' : 'تاريخًا وساعة محدّدين مثل 2027-01-15 17:30';
        return { kind: notifyApproximateDeadline, text: `ما انحفظ الموعد لأن الساعة تقريبية. ابعت ${example} بتوقيت القدس.` };
      }
      if (missingDate) {
        db.prepare('UPDATE settings SET value=? WHERE key=?').run(deadlineDateNeededReceipt, key);
        return { kind: notifyDeadlineDateNeeded, text: 'ما انحفظ الموعد. ابعت تاريخ التسليم كامل مع الساعة بتوقيت القدس.' };
      }
      saveDueEdit(db, m.id, task.due_instant, due);
      return queueCard(db, m.id);
    }
    const matches = trainerChoices(db, message.text, { includeInactiveWithOpenTasks: formerTrainerReplySelection(m) });
    if (matches.length !== 1) return queueCard(db, m.id, { menu: 'trainers', alias: message.text });
    change(db, m, 'trainer_id', matches[0].id);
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
  // Filter in SQLite before loading the row: decoding a corrupt binding
  // may throw and treating it as null could create a duplicate card.
  const m = db.prepare(`SELECT *, ${sqlExactInstant('original_at')} AS original_instant
    FROM messages WHERE id=? AND NOT (${invalidSavedCardIdSql()}) AND NOT (${inconsistentCardDelivery})`).get(id);
  // Leave a broken request visible in the queue but do not send it or
  // mark it delivered. Other queued cards can still be delivered.
  if (m?.pending_view == null || (m.type === 'request' && requestCardLinkIsBroken(db, id))) return;
  const view = readCardView(m.pending_view);
  const { card, replyToForward } = renderCardDelivery(db, m, view);
  // Creation and editing differ: a lost receipt can hide a second copy only
  // when a new Telegram message is sent. Keep any older uncertainty on retry.
  let startedHere = m.card_id == null && db.prepare(`UPDATE messages SET card_creation_unconfirmed=1
    WHERE id=? AND revision=? AND card_id IS NULL AND card_creation_unconfirmed=0`).run(id, m.revision).changes > 0;
  const beforeReplacement = () => {
    // The adapter has a definite not-found response for this exact edit.
    // Retire the old binding and mark the new attempt before sending again.
    const replaced = db.prepare(`UPDATE messages SET card_id=NULL, card_creation_unconfirmed=1
      WHERE id=? AND revision=? AND card_id=? AND pending_view IS NOT NULL`).run(id, m.revision, m.card_id);
    if (!replaced.changes) throw new Error('The saved card changed before replacement.');
    startedHere = true;
  };
  let cardId;
  try {
    const source = replyToForward ? { id: m.id, key: m.message_key } : undefined;
    cardId = await api.card(m.card_id, card, beforeReplacement, source);
  } catch (error) {
    if (startedHere && telegramDefinitelyNotDelivered(error)) {
      db.prepare(`UPDATE messages SET card_creation_unconfirmed=0
        WHERE id=? AND revision=? AND card_id IS NULL`).run(id, m.revision);
    }
    throw error;
  }
  db.prepare(`UPDATE messages SET card_id=?, card_view=?, pending_view=NULL, card_creation_unconfirmed=0
    WHERE id=? AND revision=?`)
    .run(cardId, JSON.stringify(view), id, m.revision);
  return cardId;
}

function cardLookupInput(message) {
  const input = Number.isSafeInteger(message?.message_id) && !isForwarded(message) && typeof message.text === 'string'
    ? message.text.trim() : '';
  const match = input.match(/^\/(task|review|reply|intake|correction|card|kpigroup|kpicard)(?=[\s\u0085]|$)/u);
  if (!match) return null;
  const argument = input.slice(match[0].length).replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));
  return { kind: match[1], id: Number(argument.match(/^[\t\p{Zs}]+#?(\d+)$/u)?.[1]) };
}

async function acknowledgeDirectoryHeldTap(db, query, api, record) {
  if (typeof query.id !== 'string' || !query.id) return false;
  const key = `directory_held_card_tap:${query.id}`;
  // Record that this exact tap did not apply before waiting on Telegram.
  // If its response is lost, a replay after directory repair is still read-only.
  if (record) db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'1')").run(key);
  else if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get(key)) return false;
  await api.answer(query.id, directoryHeldTap);
  return true;
}

async function acknowledgeDirectoryHeldUpdate(db, update, config, api, { record = false } = {}) {
  const query = update?.callback_query;
  const message = update?.message;
  if (!query && (!usableMessageId(message?.reply_to_message?.message_id) || isForwarded(message) ||
      typeof message.text !== 'string' || isTrainerTag(message.text))) return false;
  if (!authorized(update, config)) return false;
  if (query) return acknowledgeDirectoryHeldTap(db, query, api, record);

  const suffix = `${message.chat.id}:${message.message_id}`;
  const key = `directory_held_deadline:${suffix}`;
  const has = db.prepare('SELECT 1 FROM settings WHERE key=?');
  if (has.get(key)) return true;
  if (!record) return false;
  // Do not say an earlier reply was rejected if the normal route has seen it.
  if (has.get(`card_reply:${suffix}`)) return true;
  const task = db.prepare(`SELECT t.due_draft FROM tasks t JOIN messages m ON m.id=t.id
    WHERE m.card_id=? AND m.type='request' AND m.task_id=t.id AND m.review<>'excluded' AND m.draft IS NULL`)
    .get(message.reply_to_message.message_id);
  const draft = readDueDraft(task?.due_draft);
  if (!draft || !(enterDueDate(draft, message.text) ?? enterDueTime(draft, message.text))) return false;

  // Keep only the handled ID, not the text or draft. A lost notice receipt
  // must not cause either a second notice or a late change to the deadline.
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'1')").run(key);
  if (api.ready?.() !== false) await api.send(directoryHeldDeadline, message.message_id);
  return true;
}

async function settleUpdate(db, update, config, api, now = new Date()) {
  if (!authorized(update, config)) return false;
  const input = cardLookupInput(update.message);
  if (input) {
    await showCard(db, api, update.message, input);
    return true;
  }
  const query = update.callback_query;
  const { id, notice, passive } = transaction(db, () => query
    ? routeCallback(db, query, now) : { id: route(db, update, config, now) });
  if (id === passiveCardUpdate) return passiveCardUpdate;
  const storedNotice = id?.kind === notifyBrokenRequest || id?.kind === notifyDeadlineRange ||
    id?.kind === notifyApproximateDeadline || id?.kind === notifyDeadlineDateNeeded;
  if (id === notifyStaleDeadline || storedNotice || id === notifyForeignDeadlineZone) {
    if (api.ready?.() !== false) {
      const text = storedNotice ? id.text
        : id === notifyForeignDeadlineZone ? foreignDeadlineZoneNotice : staleDeadlineNotice;
      try { await api.send(text, update.message.message_id); } catch (error) {
        // The change was already rejected. A failed notice must not start unrelated retries.
        if (!(error instanceof ProviderRequestError || error instanceof TelegramSendUnconfirmedError ||
            error instanceof TelegramCredentialUnavailableError)) throw error;
      }
    }
    return passiveCardUpdate;
  }
  // Acknowledging the button press and displaying the committed state are
  // independent. A timeout from one Telegram request must not block the other.
  const requests = [];
  if (query) requests.push((async () => api.answer(query.id, notice))());
  if (id != null) requests.push(deliverCard(db, api, id));
  const results = await Promise.allSettled(requests);
  const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  const isolated = Boolean(notice || passive);
  if (errors.length) {
    const error = errors.length === 1 ? errors[0]
      : new AggregateError(errors, 'Telegram acknowledgement and card delivery failed');
    // The runtime still surfaces the Telegram error, but must not flush the
    // unrelated provider queues just because this view could not be shown.
    if (isolated) return new PassiveCardDeliveryFailure(error);
    throw error;
  }
  return isolated ? passiveCardUpdate : true;
}

async function handleUpdate(...args) {
  const result = await settleUpdate(...args);
  if (result instanceof PassiveCardDeliveryFailure) throw result.error;
  return result;
}

module.exports = { handleUpdate, settleUpdate, deliverCard, cardLookupInput, isGroupedKpiCardAction, passiveCardUpdate,
  PassiveCardDeliveryFailure, acknowledgeDirectoryHeldUpdate };
