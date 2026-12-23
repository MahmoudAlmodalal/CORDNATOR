'use strict';

const { sqlExactInstant, sqlDeadline } = require('./sql-timestamps');
const { validCalendarDay } = require('./dates');
const { analysisText, messageBodyForIntent, startsWithQuestion, completionReport, findReportedDelivery, stripPoliteDelivery, startsWithConditionalCompletion,
  startsWithUncertainCompletion, startsWithPlannedDelivery, startsWithInProgressDelivery, colloquialFollowupReport, explicitPromiseReport,
  startsWithNegatedDelivery, passiveDeliveryHasFutureTiming, relativeTimedDelivery, attachmentAccessIssue, definiteLink, linkNoun, linkExpiry, brokenOrDeletedLink,
  sentAttachmentReference, namedReportTitle, ordinalVideo,
  startsWithAccessFailure, isAttachmentAccessFollowup, namedReportWithAccessFault, parseLinkIssueContinuation, parseLinkProblemNotice, parseReportAttachmentNotice, attachmentNotReceived,
  attachmentUploadFailure, attachmentTransferNoun, deliveryAfterAccessUpdate, accessUpdateDeliverySubject, accessUpdateTail, normalizePermissionScreenPunctuation } = require('./arabic-message');

function confirmedReplyOrder(alias) {
  const received = sqlExactInstant(`${alias}.received_at`);
  return `COALESCE(${sqlExactInstant(`${alias}.original_at`)}, ${received}) DESC, ${received} DESC, ${alias}.id DESC`;
}
const awaitingReview = (prefix = 'm.') => `${prefix}type='reply' AND ${prefix}review='pending' AND ${prefix}draft IS NULL`;
const excludedFromReview = (prefix = 'm.') => `${prefix}type='reply' AND ${prefix}review='excluded'
  AND ${prefix}task_id IS NULL AND ${prefix}draft IS NULL`;
const confirmedLink = (reply, task) => `${reply}.type='reply' AND ${reply}.review='confirmed'
  AND ${reply}.task_id=${task}.id AND ${reply}.trainer_id=${task}.trainer_id`;

const remainder = 'الباقي|المتبقي';
const finalVersion = String.raw`النسخ[ةه]\s+النهائي[ةه]`;
const deliverableEnd = String.raw`(?![\p{L}\p{M}\p{N}_])`;
// A contrast can introduce the same remainder; only split before a known subject.
const clauseConnector = String.raw`(?:و?(?:بس|لكن)\s+|[وف]\s*)`;
const deliveryClause = lead => new RegExp(String.raw`[.،,؛;!]+\s*|\s+(?=${clauseConnector}(?:${lead})${deliverableEnd})`, 'u');
const nextDeliveryClause = deliveryClause(`${remainder}|${finalVersion}`);
const namedDeliveryClause = deliveryClause(`باقي|${remainder}|${finalVersion}`);
const remainderLead = new RegExp(String.raw`^${clauseConnector}?(?:${remainder})\s+(.+)$`, 'u');
const finalVersionLead = new RegExp(String.raw`^${clauseConnector}?${finalVersion}\s+(.+)$`, 'u');
const namedRemainderLead = new RegExp(String.raw`^${clauseConnector}?(?:باقي\s+|(?:${remainder})\s+من\s+)`, 'u');
const namedFinalVersionLead = new RegExp(String.raw`^${clauseConnector}?${finalVersion}\s+من\s+`, 'u');
const negativeTransfer = String.raw`(?:لم\s+(?:ارفع|ارسل|اسلم|ابعث)|ما\s+(?:رفعت|ارسلت|سلمت|بعثت))`;
const negatedClause = deliveryClause(String.raw`(?:${negativeTransfer}\s+)?(?:باقي|${remainder}|${finalVersion})`);
const negatedTransferLead = new RegExp(String.raw`^${clauseConnector}?${negativeTransfer}\s+`, 'u');
const negatedAttachedObject = new RegExp(String.raw`\s+${clauseConnector}?${negativeTransfer}ها?(?:\s+بعد)?$`, 'u');
const bareRemainder = new RegExp(String.raw`^${clauseConnector}?(?:${remainder})$`, 'u');
const bareFinalVersion = new RegExp(String.raw`^${clauseConnector}?${finalVersion}$`, 'u');
const leadingConnector = new RegExp(String.raw`^${clauseConnector}`, 'u');
const firstPart = /^(?:(?:الجزء|النصف)\s+الاول|اول\s+(?:صفح(?:ة|تان|تين)|[0-9٠-٩۰-۹]+\s+(?:صفحات|صفح[ةه])))(?:\s|$)/u;
const untimedRemainderLead = String.raw`(?:(?:لسه|لسا|لسى)\s+)?باقي`;
const untimedRemainderClause = deliveryClause(untimedRemainderLead);
const remainingAmount = String.raw`(?:جزء|صفح[ةه]|صفحتان|صفحتين|[0-9٠-٩۰-۹]+\s+صفحات)`;
const untimedRemainder = new RegExp(String.raw`^${clauseConnector}?${untimedRemainderLead}\s+(?:(?:منه|منها)\s+${remainingAmount}|${remainingAmount}(?:\s+من\s+(.+))?)$`, 'u');
// Colloquial «نص» can also mean the text; only use it with an unfinished remainder.
const halfOf = /^نصف?\s+(?=\S)/u;
// A standalone formal half is incomplete without needing a second clause.
// Keep colloquial «نص» and replies with explicit remainder clauses separate.
// Chat line breaks are normalized to spaces; a final courtesy still has
// to match exactly and cannot swallow a later delivery clause.
const deliveryCourtesy = String.raw`(?:(?:\s*[.،,؛;!]+\s*|\s+)(?:شكرا|يعطيك\s+العافي[ةه]|بارك\s+الله\s+فيك))?`;
const formalHalfDelivery = new RegExp(String.raw`^(?:فقط\s+)?(?:نصف\s+|النصف\s+الاول\s+من\s+)(?:التقرير|${namedReportTitle}|العرض|الملف|الفيديو|${ordinalVideo}|المحاضر[ةه]|الملخص|التلاخيص|ملف\s+التلاخيص)(?:\s+فقط)?${deliveryCourtesy}\s*[.،,؛;!]*$`, 'u');
// A directly attached page exception or shortage limits this delivery.
const pagedDocument = String.raw`(?:التقرير|${namedReportTitle}|الملف)`;
const pageNumber = String.raw`[0-9٠-٩۰-۹]+`;
const positivePageCount = String.raw`(?=[0٠۰]*[1-9١-٩۱-۹])${pageNumber}`;
const qualifiedPagePair = String.raw`الصفحت(?:ان|ين)\s+ال(?:اول(?:ي|ت|يت)|اخيرت)(?:ان|ين)`;
const missingPages = String.raw`(?:${qualifiedPagePair}|(?:اول|اخر)\s+صفح[ةه]|(?:ال)?صفح[ةه](?:\s+(?:واحد[ةه]|وحد[ةه]|(?:ال)?(?:اولى|اخير[ةه])|(?:رقم\s+)?${pageNumber}))?|(?:(?:اول|اخر)\s+)?(?:صفحت(?:ين|ان)|${positivePageCount}\s+(?:صفح[ةه]|صفحات)))`;
const pageException = String.raw`(?:كامل(?:ا|[ةه])?\s+)?(?:الا|عدا|باستثناء|بدون|من\s+دون)`;
const pageShortage = String.raw`(?:(?:بس|و?لكن(?:ه)?)\s+)?(?:ناقص|ينقصه)`;
// A status after an unqualified page count still refers to the delivered
// document. An explicit "of the presentation" is not part of that count.
const pageAbsent = String.raw`(?:ناقص|مفقود)(?:[ةه]|تين|تان|ين|ان|ات)?`;
// Recognize a positive statement of pages remaining, not "ما ضل ولا صفحة".
const pageNotSent = String.raw`(?:نسيت\s+(?:ارفق|ارفاق|ارسل|ارسال|اضيف|اضاف[ةه])|ضلت?|باقي[ةه]?|بقيت?|بعد\s+في|ناقص\s+منه|بينقصه|متبقي[ةه]?|تبق[يىت])`;
const pageShortageLead = String.raw`(?:(?:كاملا?|بالكامل)(?:\s+|\s*[،,؛;]\s*))?${clauseConnector}?`;
const markedPageShortage = String.raw`${pageShortageLead}(?:${missingPages}\s+${pageAbsent}|${pageNotSent}\s+${missingPages})`;
const incompletePageBody = String.raw`(?:(?:${pageException}|${pageShortage})\s+${missingPages}|${markedPageShortage})`;
const incompletePageTail = String.raw`${incompletePageBody}${deliveryCourtesy}\s*[.،,؛;!]*$`;
const immediatePageClause = String.raw`(?:\s+|\s*[،,؛;]\s*)`;
const documentMissingPages = new RegExp(String.raw`^(?:كل\s+)?${pagedDocument}${immediatePageClause}${incompletePageTail}`, 'u');
const frontedDocument = new RegExp(String.raw`^${pagedDocument}$`, 'u');
const frontedMissingPages = new RegExp(String.raw`^(?:[،,؛;]\s*)?${incompletePageTail}`, 'u');

// A missing attachment counts only when the wording refers to this delivery.
// A later complete delivery or a different named artifact is not swallowed.
const attachmentName = String.raw`(?:المرفق|مرفقه)`;
const absentAttachment = String.raw`${clauseConnector}?(?:(?:بدون|الا|عدا|باستثناء)\s+${attachmentName}|(?:المرفق(?:\s+تبعه)?|مرفقه)\s+(?:ناقص|مفقود))`;
const incompleteAttachmentTail = String.raw`${absentAttachment}${deliveryCourtesy}\s*[.،,؛;!]*$`;
const completenessPrefix = String.raw`(?:كامل(?:ا|[ةه])?${immediatePageClause})?`;
const documentMissingAttachment = new RegExp(String.raw`^${pagedDocument}${immediatePageClause}${completenessPrefix}${incompleteAttachmentTail}`, 'u');
const frontedMissingAttachment = new RegExp(String.raw`^(?:[،,؛;]\s*)?${completenessPrefix}${incompleteAttachmentTail}`, 'u');

function reportsMissingAttachment(delivery, leadingSubject) {
  return documentMissingAttachment.test(delivery) ||
    (leadingSubject != null && frontedDocument.test(leadingSubject) && frontedMissingAttachment.test(delivery));
}

const repeatedPageShortage = new RegExp(String.raw`^(?:\s*[،,؛;]\s*)?${clauseConnector}?(${pagedDocument})\s+(?:ناقص|ينقصه)\s+${missingPages}${deliveryCourtesy}\s*[.،,؛;!]*$`, 'u');
const deliveredDocumentLead = new RegExp(String.raw`^(?:(?:كل\s+)?(${pagedDocument}))(?=\s*[،,؛;]|\s+و?(?:بس|لكن)\s+)`, 'u');

const scopedPageDocument = new RegExp(String.raw`^(?:كل\s+)?(${pagedDocument})${immediatePageClause}`, 'u');
const scopedPageStem = String.raw`${missingPages}\s+من\s+(${pagedDocument})`;
const scopedPageShortage = new RegExp(String.raw`^(?:[،,؛;]\s*)?${pageShortageLead}(?:${scopedPageStem}\s+${pageAbsent}|${pageNotSent}\s+${scopedPageStem})${deliveryCourtesy}\s*[.،,؛;!]*$`, 'u');

function mentionsMissingPagesOfDeliveredDocument(delivery, leadingSubject) {
  const initial = leadingSubject == null ? scopedPageDocument.exec(delivery) : null;
  const subject = leadingSubject ?? initial?.[1];
  if (!subject || !frontedDocument.test(subject)) return false;
  const scoped = scopedPageShortage.exec(delivery.slice(initial?.[0].length ?? 0).trim());
  return scoped != null && (scoped[1] ?? scoped[2]) === subject;
}

function missingPagesInClause(delivery, leadingSubject) {
  if (documentMissingPages.test(delivery) ||
      (leadingSubject != null && frontedDocument.test(leadingSubject) && frontedMissingPages.test(delivery)) ||
      mentionsMissingPagesOfDeliveredDocument(delivery, leadingSubject)) return true;
  const lead = deliveredDocumentLead.exec(delivery);
  const subject = lead?.[1] ?? leadingSubject;
  if (!subject || !frontedDocument.test(subject)) return false;
  const repeated = repeatedPageShortage.exec(delivery.slice(lead?.[0].length ?? 0).trim())?.[1];
  // A bare "the file" can refer to the delivered document. A different
  // named report or presentation does not describe the same delivery.
  return repeated === subject || repeated === 'الملف';
}

const draftVersion = /^(?:(?:ال)?مسود[ةه]|(?:ال)?نسخ[ةه]\s+(?:ال)?اولي[ةه])(?:\s|$)/u;
const futureRemainder = /^(?:(?:بكرا|بكرة|غدا?|بعدين|لاحقا)(?:\s|$)|بعد\s+\S)/u;
const fulfillmentDay = /^(?:اليوم|(?:يوم\s+)?(?:الاحد|الاثنين|الثلاثاء|الاربعاء|الخميس|الجمع[ةه]|السبت)(?:\s+(?:الجاي[ةه]?|القادم[ةه]?|المقبل[ةه]?))?|الاسبوع\s+(?:الجاي|القادم|المقبل))(?:\s+|$)/u;
const timeOfDay = /^(?:(?:صباحا|مساء|ظهرا|عصرا|بالليل)(?:\s|$)|(?:الساع[ةه]|قبل|بعد)\s+\S)/u;
const writtenDate = /^(?:(?:يوم|بتاريخ)\s+)?(?:(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})\/(\d{1,2})\/(\d{4}))(?:\s+|$)/u;
const writtenClock = /^(?:[01]?\d|2[0-3])\s*:\s*[0-5]\d(?:\s+(?:صباحا|مساء))?$/u;
const labeledHour = /^الساع[ةه]\s+(?=\d)/u;
const wholeHour = /^(?:[01]?\d|2[0-3])(?:\s+(?:صباحا|مساء))?$/u;

function numericTiming(words) {
  const label = labeledHour.exec(words);
  // A bare number may be a quantity, not a clock. An explicit hour label
  // can supply the context, but still does not make an invalid clock valid.
  if (!label) return writtenClock.test(words);
  const clock = words.slice(label[0].length);
  return writtenClock.test(clock) || wholeHour.test(clock);
}

function plannedDayTail(rest) {
  if (labeledHour.test(rest)) return numericTiming(rest);
  return !rest || writtenClock.test(rest) || timeOfDay.test(rest) ||
    startsWithPlannedDelivery(rest) || startsWithInProgressDelivery(rest);
}

function calendarOrClockTiming(timing) {
  const words = timing.replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));
  if (numericTiming(words)) return true;
  // A day can express a plan without implying any new stored deadline.
  const day = fulfillmentDay.exec(words);
  if (day) return plannedDayTail(words.slice(day[0].length));
  const date = writtenDate.exec(words);
  if (!date) return false;
  const [, isoYear, isoMonth, isoDay, localDay, localMonth, localYear] = date;
  const canonical = `${isoYear ?? localYear}-${(isoMonth ?? localMonth).padStart(2, '0')}-${(isoDay ?? localDay).padStart(2, '0')}`;
  return !canonical.startsWith('0000-') && validCalendarDay(canonical) && plannedDayTail(words.slice(date[0].length));
}

function unfinishedTiming(timing) {
  return !!timing && !completionReport.test(timing) &&
    (futureRemainder.test(timing) || calendarOrClockTiming(timing) ||
      startsWithPlannedDelivery(timing) || startsWithInProgressDelivery(timing));
}

function namedUnfinishedDelivery(delivery) {
  const [first = '', next = ''] = delivery.split(namedDeliveryClause, 2).map(clause => clause.trim());
  const part = firstPart.exec(first);
  const fragment = part ?? halfOf.exec(first);
  const prefix = fragment ?? draftVersion.exec(first);
  if (!prefix) return false;
  const detail = first.slice(prefix[0].length);
  if (part && !detail.startsWith('من ')) return false;
  const name = detail.replace(/^من /u, '');
  const lead = (fragment ? namedRemainderLead : namedFinalVersionLead).exec(next);
  if (!name || !lead) return false;
  const rest = next.slice(lead[0].length);
  // Only a full literal match counts, not a shared prefix or a different file.
  return rest.startsWith(`${name} `) && unfinishedTiming(rest.slice(name.length + 1));
}

function explicitlyUnsentRemainder(delivery) {
  const [first = '', next = '', later = ''] = delivery.split(negatedClause, 3).map(clause => clause.trim());
  const part = firstPart.exec(first);
  const fragment = part ?? halfOf.exec(first);
  const prefix = fragment ?? draftVersion.exec(first);
  if (!prefix || !next) return false;
  const detail = first.slice(prefix[0].length);
  const name = part && !detail.startsWith('من ') ? '' : detail.replace(/^من /u, '');
  const sameSubject = text => {
    const named = (fragment ? namedRemainderLead : namedFinalVersionLead).exec(text);
    return named ? !!name && text.slice(named[0].length) === name
      : (fragment ? bareRemainder : bareFinalVersion).test(text);
  };
  const lead = negatedTransferLead.exec(next);
  const tail = lead ? null : negatedAttachedObject.exec(next);
  const subject = lead ? next.slice(lead[0].length).replace(/\s+بعد$/u, '') : tail ? next.slice(0, tail.index) : '';
  if (!sameSubject(subject)) return false;

  // An immediate correction that says the same attachment did arrive
  // supersedes the denial. A completed upload of another file does not.
  const correction = later.replace(leadingConnector, '').replace(/^بعدين\s+/u, '');
  const confirmed = completionReport.exec(correction);
  if (!confirmed || confirmed.index !== 0) return true;
  const correctedSubject = correction.slice(confirmed[0].length).trim().replace(/\s+(?:كاملا?|كامل[ةه])$/u, '');
  return !/ها?$/u.test(confirmed[0]) && !sameSubject(correctedSubject);
}

function hasUntimedRemainder(delivery) {
  const [first = '', next = '', later = ''] = delivery.split(untimedRemainderClause, 3).map(clause => clause.trim());
  if (later) return false;
  const remaining = untimedRemainder.exec(next);
  if (!remaining) return false;
  const portion = firstPart.exec(first);
  if (portion) {
    const name = /^من\s+(\S.*)$/u.exec(first.slice(portion[0].length))?.[1];
    return !!name && (remaining[1] == null || remaining[1] === name);
  }
  // Explicit «نصف» is unambiguous with an unnamed remaining amount.
  // «نص» can mean the full text, so it still needs an exact named match here.
  const half = halfOf.exec(first);
  if (!half) return false;
  return remaining[1] == null ? half[0].trimEnd() === 'نصف' : remaining[1] === first.slice(half[0].length);
}

// Only the immediately qualified link or file can block this delivery.
const namedAccessSubject = 'التقرير|العرض|الفيديو';
const attachedToArtifact = String.raw`(?:(?:${linkNoun}|ملف)\s+|(?:${definiteLink}|الملف)\s+الخاص\s+ب)`;
// Exact report titles and video ordinals can bind a failure to the repeated
// object; they do not prove that a differently worded object is unrelated.
const distinctAccessSubject = String.raw`${namedAccessSubject}|${ordinalVideo}`;
const faultSubject = String.raw`${distinctAccessSubject}|${namedReportTitle}`;
const accessTarget = String.raw`${definiteLink}|الملف|${attachedToArtifact}(?:${faultSubject})`;
const accessClause = deliveryClause(accessTarget);
const joinedPassiveAccess = new RegExp(String.raw`^[وف]\s*(?:${accessTarget})${deliverableEnd}`, 'u');
const accessFailure = new RegExp(String.raw`^(?:${definiteLink}|الملف)(?:\s+(?:الخاص\s+ب(التقرير|الملف|الفيديو)|${sentAttachmentReference}))?\s+${attachmentAccessIssue}$`, 'u');
// Keep removal/breakage vocabulary attached to an explicit link, not a
// generic file or task. This also covers a standalone reported link failure.
const lostLink = new RegExp(String.raw`^(?:${linkNoun}\s+(${faultSubject})|${definiteLink})(?:\s+${sentAttachmentReference})?\s+${brokenOrDeletedLink}$`, 'u');
const namedAccessFailure = new RegExp(String.raw`^${attachedToArtifact}(${faultSubject})\s+${attachmentAccessIssue}$`, 'u');
const namedAccessSeparator = String.raw`(?:\s*[.،,؛;!]+\s*${clauseConnector}?|\s+[وف]\s*)`;
const separateNamedAccessComment = new RegExp(String.raw`^(${distinctAccessSubject})${namedAccessSeparator}${attachedToArtifact}(${distinctAccessSubject})\s+${attachmentAccessIssue}[.!]*$`, 'u');
const separateMissingAttachmentComment = new RegExp(String.raw`^(${distinctAccessSubject})${namedAccessSeparator}مرفق\s+(${distinctAccessSubject})\s+(?:ما\s+(?:وصلش?|انبعتش?)|لم\s+يصل)(?:\s+للمستلمين)?[.!]*$`, 'u');
const accessArtifactKind = name => name.startsWith('الفيديو') ? 'الفيديو' : name;
function attachmentFailureApplies(comment, subject) {
  const issue = lostLink.exec(comment) ?? namedAccessFailure.exec(comment) ?? accessFailure.exec(comment);
  return issue == null ? undefined : !issue[1] || subject === issue[1];
}

function undeliverableAttachment(delivery, leadingSubject) {
  const disruption = disruptedLinkFollowup(delivery, leadingSubject);
  if (disruption != null) return disruption;
  const [first = '', next = ''] = normalizePermissionScreenPunctuation(delivery).split(accessClause, 2).map(clause => clause.trim());
  const contrast = /^(?:و?(?:بس|لكن))\s+/u;
  if (leadingSubject != null && joinedPassiveAccess.test(first)) {
    const immediate = attachmentFailureApplies(first.replace(leadingConnector, ''), leadingSubject);
    if (immediate !== undefined) return immediate;
  }
  const sameClause = contrast.test(first);
  const comment = (sameClause ? first : next).replace(leadingConnector, '');
  // A passive report can put the object before its verb. Use that explicit
  // name when the post-verb text starts immediately with the access comment.
  const subject = !first || sameClause ? leadingSubject ?? first : first;
  return attachmentFailureApplies(comment, subject) === true;
}

function distinctDeliveredSubject(words) {
  const completion = findReportedDelivery(words);
  if (completion?.index !== 0) return false;
  const tail = words.slice(completion[0].length).trim();
  const comment = separateNamedAccessComment.exec(normalizePermissionScreenPunctuation(tail))
    ?? separateMissingAttachmentComment.exec(tail);
  // Different kinds are explicit. Bare or differently numbered videos
  // alone do not prove which video was delivered or completed.
  return comment && accessArtifactKind(comment[1]) !== accessArtifactKind(comment[2]) ? comment[1] : undefined;
}
function reportsDeliveryAccessFailure(text) {
  const words = messageBodyForIntent(text).replace(/[أإآ]/gu, 'ا');
  const standalone = standaloneLinkResend(words);
  if (standalone) return !standalone.replaced || replyOutcome(text) !== 'done';
  if (startsWithAccessFailure(words)) return true;
  const completion = findReportedDelivery(words);
  return completion != null && undeliverableAttachment(words.slice(completion.index + completion[0].length).trim(),
    completion.groups?.leadingSubject);
}

function unfinishedDelivery(delivery) {
  // Require an adjacent subject that refers back to the same item. A
  // standalone draft can be what was requested; a future unrelated file
  // does not undo a completed report.
  const [first = '', next = ''] = delivery.split(nextDeliveryClause, 2).map(clause => clause.trim());
  const timing = (firstPart.test(first) || halfOf.test(first) ? remainderLead.exec(next)
    : draftVersion.test(first) ? finalVersionLead.exec(next) : null)?.[1];
  return unfinishedTiming(timing) || namedUnfinishedDelivery(delivery)
    || explicitlyUnsentRemainder(delivery) || hasUntimedRemainder(delivery);
}

// Only the delivery's object or destination can invalidate it here.
const wrongDeliveryObject = /^(?:(?:على|في|الى)\s+)?(?:ال)?(?:ملف|مجلد|رابط|نسخ[ةه])\s+(?:ال)?(?:غلط|خط[اأ]|خاطئ[ةه]?)(?=\s|$)/u;
const wrongDeliveryDestination = /^(التقرير|الملف|الفيديو|النسخ[ةه])\s+(?:(?:على|في|الى)\s+(?:ال)?|بال)(ملف|مجلد|رابط)\s+(?:ال)?(?:غلط|خط[اأ]|خاطئ)(?=\s|$)/u;
const supersededDelivery = /^(?:ال)?نسخ[ةه]\s+(?:ال)?قديم[ةه]\s+بدلا?(?:\s+من)?\s+((?:ال)?نسخ[ةه]\s+(?:النهائي[ةه]|المطلوب[ةه]))(?=\s|$)/u;

const wrongVersionObject = /^(?:ال)?نسخ[ةه]\s+(?:ال)?(?:غلط|خطا|خاطئ[ةه]?)$/u;
const wrongVersionNotice = /^(?:[،,؛;]\s*)?(?:بس|لكن|ولكن)\s+(?:(?:هاي|هذي|هذه)\s+)?النسخ[ةه]\s+(?:(?:طلع[ت]?|كانت)\s+)?(?:ال)?(?:غلط|خطا|خاطئ[ةه]?)$/u;
const correctVersionObject = /^(?:ال)?نسخ[ةه]\s+(?:ال)?(?:صح|صحيح[ةه])$/u;

function reportsWrongVersion(completion, delivery) {
  const separator = attachmentFollowupSeparator.exec(delivery);
  const first = (separator ? delivery.slice(0, separator.index) : delivery).trim().replace(/[.!]+$/u, '').trim();
  const initial = completion.groups?.leadingSubject == null ? scopedPageDocument.exec(first) : null;
  const subject = completion.groups?.leadingSubject ?? initial?.[1];
  const implicit = completion.index === 0 &&
    (deliveredObjectPronoun.test(completion[0]) || passiveCompletedTransfer.test(completion[0]));
  if ((!subject && !implicit) || (subject && !frontedDocument.test(subject))) return false;
  if (!wrongVersionNotice.test(first.slice(initial?.[0].length ?? 0).trim())) return false;
  return !explicitlyCorrectedDelivery(delivery, first, true);
}

function explicitlyCorrectedDelivery(delivery, detail, wrongVersion = false) {
  // Require one adjacent, unqualified completion of the named item.
  const continuation = /^\s*[،,؛;.!]\s*(?:و\s*)?(?:بعدها|بعدين|ثم)\s+([^،,؛;.!]+)[.!]*$/u.exec(delivery.slice(detail.length));
  if (!continuation) return false;
  const clause = continuation[1].trim();
  const completion = completionReport.exec(clause);
  if (completion?.index !== 0) return false;
  const corrected = clause.slice(completion[0].length).trim();
  if (wrongVersion || wrongVersionObject.test(detail)) return correctVersionObject.test(corrected);
  const version = supersededDelivery.exec(detail);
  if (version?.[0] === detail) return corrected === version[1];
  const destination = wrongDeliveryDestination.exec(detail);
  if (destination?.[0] !== detail) return false;
  const target = /^(التقرير|الملف|الفيديو|النسخ[ةه])\s+(?:على|في|الى)\s+ال(ملف|مجلد|رابط)\s+الصحيح$/u.exec(corrected);
  return target?.[1] === destination[1] && target?.[2] === destination[2];
}

// A final, separate request to review the delivered file is not a denial.
const trailingReviewRequest = /[،,؛;.!]\s*(?:و\s*)?لا\s+تنس[ىي]?\s+(?:تراجع(?:ي)?ها?|مراجعتها?|تت[اأ]كد(?:ي)?\s+منها?)[.!]*$/u;

const localizedMissingAttachment = new RegExp(String.raw`^${clauseConnector}?(?:المرفق(?:\s+تبعه)?|مرفقه|مرفق\s+(${pagedDocument}))\s+${attachmentNotReceived}$`, 'u');
const completedAttachmentResend = /^(?:و\s*)?(?:بعدين|بعدها|ثم)\s+(?:(?:اعدت|تمت اعاده)\s+(?:ارسال|رفع)|ارسلت|بعثت|رفعت)\s+(.+)$/u;
const completedDocumentWithAttachment = new RegExp(String.raw`^(${pagedDocument})\s+كامل(?:ا)?$`, 'u');
const pageFollowupSeparator = /[،,؛;.!]+\s*(?=(?:و\s*)?(?:بعدين|بعدها|ثم)\s+)/u;
const firstPagedDocument = new RegExp(String.raw`^(?:كل\s+)?(${pagedDocument})${deliverableEnd}`, 'u');
const completedSameDocument = /^(?:و\s*)?(?:بعدين|بعدها|ثم)\s+(?:رفعته|ارسلته|بعثته)\s+كامل(?:ا)?$/u;

// A correction must supply every explicitly required feature of the same report.
const signatureName = '(?:ال)?توقيع';
const sealName = '(?:ال)?ختم';
const requiredFeatureName = name => String.raw`${name}(?:\s+تبعه)?\s+(?:ال)?مطلوب`;
const requiredSignature = requiredFeatureName(signatureName);
const requiredSeal = requiredFeatureName(sealName);
const bothOrders = (a, b) => String.raw`(?:${a}\s+و\s*${b}|${b}\s+و\s*${a})`;
const requiredPair = String.raw`(?:${bothOrders(requiredSignature, requiredSeal)}|${bothOrders(signatureName, sealName)}\s+(?:ال)?مطلوب(?:ين|ان))`;
const signed = '(?:ال)?موقع(?:ا)?';
const sealed = '(?:ال)?مختوم(?:ا)?';
const restoredPair = String.raw`${bothOrders(signed, sealed)}|ب${requiredPair}`;

const supervisorApprovalName = String.raw`موافق[ةه]\s+المشرف`;
const requiredSupervisorApproval = String.raw`${supervisorApprovalName}\s+(?:ال)?مطلوب[ةه]`;
const supervisorApproved = String.raw`(?:ال)?معتمد(?:ا)?\s+من\s+المشرف`;
const approvalRestored = String.raw`${supervisorApproved}|ب${requiredSupervisorApproval}`;

function requiredDocumentFeature(required, restored, {
  preposition = String.raw`بدون|من\s+دون|الا|باستثناء|ناقص|ينقصه`,
  absent = String.raw`ناقص|مفقود|غير\s+موجود`,
} = {}) {
  const missing = String.raw`(?:(?:${preposition})\s+${required}|${required}\s+(?:${absent}))`;
  return requiredDocumentClause(missing, restored);
}

function requiredDocumentClause(missing, restored) {
  const tail = String.raw`${completenessPrefix}${clauseConnector}?${missing}${deliveryCourtesy}\s*[.،,؛;!]*$`;
  return {
    document: new RegExp(String.raw`^(${pagedDocument})${immediatePageClause}${tail}`, 'u'),
    fronted: new RegExp(String.raw`^(?:[،,؛;]\s*)?${tail}`, 'u'),
    restored: new RegExp(String.raw`^(${pagedDocument})\s+(?:${restored})$`, 'u'),
  };
}
// Recognize an explicitly required section of this document, not a style
// preference or an optional section. Its replacement must name it again.
const conclusionSection = String.raw`(?:فقر[ةه]\s+)?الخاتم[ةه]`;
const referenceSection = String.raw`(?:قائم[ةه]\s+)?المراجع`;
const sectionQualifier = String.raw`(?:\s+(?:ال)?مطلوب[ةه])`;
const sectionReplacementLead = String.raw`(?:كاملا?\s+|بالكامل\s+)?(?:مع\s+|ب)`;
const missingSectionState = String.raw`ناقص[ةه]|مفقود[ةه]|غير\s+موجود[ةه]`;
function requiredReportSection(section) {
  return requiredDocumentFeature(section + sectionQualifier,
    String.raw`${sectionReplacementLead}${section}${sectionQualifier}?`, { absent: missingSectionState });
}
const requiredReportSectionPair = String.raw`(?:${bothOrders(conclusionSection + sectionQualifier, referenceSection + sectionQualifier)}|${bothOrders(conclusionSection, referenceSection)}\s+(?:ال)?مطلوبت(?:ين|ان))`;
const reportSectionPairReplacement = String.raw`${sectionReplacementLead}${bothOrders(conclusionSection + sectionQualifier + '?', referenceSection + sectionQualifier + '?')}`;

// Keep an exact pair of explicitly required elements attached to the
// same report. A marked copy or an added section alone cannot satisfy it.
const markedFeatureName = mark => String.raw`${mark}(?:\s+(?:ال)?مطلوب)?`;
function requiredReportMarkAndSection(mark, restoredMark, section) {
  const required = String.raw`(?:${bothOrders(requiredFeatureName(mark), section + sectionQualifier)}|${bothOrders(mark, section)}\s+(?:ال)?مطلوب(?:ين|ان))`;
  const namedSection = section + sectionQualifier + '?';
  const restored = String.raw`(?:${sectionReplacementLead}${bothOrders(markedFeatureName(mark), namedSection)}|${restoredMark}\s+(?:مع\s+|ب)${namedSection})`;
  return requiredDocumentFeature(required, restored, {
    absent: String.raw`(?:ناقص|مفقود|غير\s+موجود)(?:ين|ان)`,
  });
}

// A marked copy is not itself proof that the supervisor approved it.
function requiredReportMarkAndApproval(mark, restoredMark) {
  const namedApproval = supervisorApprovalName + sectionQualifier + '?';
  const restored = String.raw`(?:${bothOrders(restoredMark, supervisorApproved)}|${sectionReplacementLead}${bothOrders(markedFeatureName(mark), namedApproval)})`;
  return requiredDocumentFeature(bothOrders(requiredFeatureName(mark), requiredSupervisorApproval), restored, {
    absent: String.raw`(?:ناقص|مفقود|غير\s+موجود)(?:ين|ان)`,
  });
}

// The page count and the other requirement describe the same document.
function requiredPagesAndFeature(required, repaired, namedFeature = required) {
  const missing = bothOrders(incompletePageBody, String.raw`(?:بدون|من\s+دون)\s+${required}`);
  const restored = String.raw`(?:كاملا?|بالكامل)\s+(?:(?:مع\s+|ب)${namedFeature}|و\s*${repaired})`;
  return requiredDocumentClause(missing, restored);
}

function requiredPagesAndSection(section) {
  const named = section + sectionQualifier + '?';
  return requiredPagesAndFeature(section + sectionQualifier, String.raw`معه\s+${named}`, named);
}

const requiredFeatures = [
  requiredDocumentFeature(requiredReportSectionPair, reportSectionPairReplacement, {
    absent: String.raw`(?:ناقص|مفقود|غير\s+موجود)ت(?:ين|ان)`,
  }),
  requiredReportSection(conclusionSection),
  requiredReportSection(referenceSection),
  requiredPagesAndFeature(requiredSignature, signed),
  requiredPagesAndFeature(requiredSeal, sealed),
  requiredPagesAndFeature(requiredSupervisorApproval, supervisorApproved),
  requiredPagesAndSection(conclusionSection),
  requiredPagesAndSection(referenceSection),
  requiredReportMarkAndSection(signatureName, signed, conclusionSection),
  requiredReportMarkAndSection(signatureName, signed, referenceSection),
  requiredReportMarkAndSection(sealName, sealed, conclusionSection),
  requiredReportMarkAndSection(sealName, sealed, referenceSection),
  requiredReportMarkAndApproval(signatureName, signed),
  requiredReportMarkAndApproval(sealName, sealed),
  requiredDocumentFeature(requiredSignature, String.raw`${signed}|بالتوقيع\s+المطلوب|${restoredPair}`),
  requiredDocumentFeature(requiredSeal, String.raw`${sealed}|بالختم\s+المطلوب|${restoredPair}`),
  requiredDocumentFeature(requiredPair, restoredPair),
  requiredDocumentFeature(requiredSupervisorApproval, approvalRestored, {
    // Require the explicit qualifier even for colloquial waiting reports.
    preposition: String.raw`بدون|من\s+دون|الا|باستثناء|ناقص|ينقصه|بانتظار|ناطر|مستني`,
    absent: String.raw`ناقص[ةه]|مفقود[ةه]|غير\s+موجود[ةه]|قيد\s+(?:المراجع[ةه]|الانتظار)`,
  }),
];

function* reportedRequiredFeatures(delivery, leadingSubject, features) {
  const separator = attachmentFollowupSeparator.exec(delivery);
  const first = separator ? delivery.slice(0, separator.index).trim() : delivery;
  const later = separator && delivery.slice(separator.index + separator[0].length).replace(/[.!]+$/u, '').trim();
  const resent = later && completedAttachmentResend.exec(later)?.[1];
  for (const { document, fronted, restored } of features) {
    const subject = document.exec(first)?.[1] ??
      (leadingSubject && frontedDocument.test(leadingSubject) && fronted.test(first) ? leadingSubject : null);
    if (subject != null) yield { subject, missing: !resent || restored.exec(resent)?.[1] !== subject };
  }
}

function reportsMissingRequiredFeature(delivery, leadingSubject) {
  for (const feature of reportedRequiredFeatures(delivery, leadingSubject, requiredFeatures)) {
    if (feature.missing) return true;
  }
  return false;
}

// Sending a specific page or group of pages *from* a document does not
// claim delivery of the whole document. Require that explicit relationship.
const deliveredPageSubset = new RegExp(String.raw`^(?:(?:بس|فقط)\s+)?${missingPages}\s+من\s+(${pagedDocument})(?:\s+(?:بس|فقط))?${deliveryCourtesy}\s*[.،,؛;!]*$`, 'u');

function reportedPageShortage(delivery, leadingSubject) {
  // Colloquial page counts and their later resend may share a chat line
  // without punctuation. Still require an exact count clause before it.
  const separator = attachmentFollowupSeparator.exec(delivery);
  const first = separator ? delivery.slice(0, separator.index).trim() : delivery;
  const subset = leadingSubject == null ? deliveredPageSubset.exec(first)?.[1] : null;
  if (!subset && !missingPagesInClause(first, leadingSubject)) return null;
  const subject = subset ?? leadingSubject ?? firstPagedDocument.exec(first)?.[1];
  const later = separator ? delivery.slice(separator.index + separator[0].length).replace(/[.!]+$/u, '').trim() : null;
  return { subject, later };
}

function reportsIncompletePages(delivery, leadingSubject) {
  const shortage = reportedPageShortage(delivery, leadingSubject);
  if (!shortage) return false;
  const { subject, later } = shortage;
  if (!subject || !later) return true;
  // A promise or a different delivery does not supply the missing pages.
  const replacement = completedAttachmentResend.exec(later)?.[1];
  return !completedSameDocument.test(later) &&
    (replacement == null || completedDocumentWithAttachment.exec(replacement)?.[1] !== subject);
}

// An object pronoun can still be followed by an explicit shortage of this
// delivery. A named missing table is likewise more than a comment on style.
const missingAttendancePart = String.raw`(?:ال)?جدول\s+(?:الغياب|الحضور)`;
const explicitPartShortage = String.raw`(?:و?(?:بس|لكن)\s+)?ناقص\s+(?:${missingPages}|${missingAttendancePart})${deliveryCourtesy}\s*[.،,؛;!]*$`;
const pronounPartShortage = new RegExp(String.raw`^(?:[،,؛;]\s*)?${explicitPartShortage}`, 'u');
const namedPartShortage = new RegExp(String.raw`^(?:كل\s+)?(${pagedDocument})${immediatePageClause}${completenessPrefix}${explicitPartShortage}`, 'u');
const deliveredObjectPronoun = /(?:رفعته|رفعتها|ارسلته|ارسلتها|بعثته|بعثتها|سلمته|سلمتها)$/u;

function reportsExplicitMissingPart(completion, delivery) {
  const separator = attachmentFollowupSeparator.exec(delivery);
  const first = separator ? delivery.slice(0, separator.index).trim() : delivery;
  const declaredSubject = namedPartShortage.exec(first)?.[1];
  const subject = declaredSubject ?? completion.groups?.leadingSubject;
  const named = subject && frontedDocument.test(subject);
  if (!(declaredSubject ||
        ((named || deliveredObjectPronoun.test(completion[0])) && pronounPartShortage.test(first)))) return false;
  if (!separator) return true;
  const later = delivery.slice(separator.index + separator[0].length).replace(/[.!]+$/u, '').trim();
  const replacement = completedAttachmentResend.exec(later)?.[1];
  return !completedSameDocument.test(later) &&
    (!named || replacement == null || completedDocumentWithAttachment.exec(replacement)?.[1] !== subject);
}

const attachmentExceptionTail = new RegExp(String.raw`^(?:[،,؛;]\s*)?${completenessPrefix}(?:الا|باستثناء)\s+(المرفق|الملحق)${deliveryCourtesy}\s*[.،,؛;!]*$`, 'u');
const passiveCompletedTransfer = /^تم\s+(?:ال)?(?:رفع|ارسال|تسليم)$/u;

function reportsExplicitAttachmentException(completion, delivery) {
  const separator = attachmentFollowupSeparator.exec(delivery);
  const first = separator ? delivery.slice(0, separator.index).trim() : delivery;
  const lead = scopedPageDocument.exec(first);
  const subject = lead?.[1] ?? completion.groups?.leadingSubject;
  if (!subject && !(completion.index === 0 &&
      (deliveredObjectPronoun.test(completion[0]) || passiveCompletedTransfer.test(completion[0])))) return false;
  const missing = attachmentExceptionTail.exec(first.slice(lead?.[0].length ?? 0).trim())?.[1];
  if (!missing) return false;
  if (!separator) return true;
  // Only an explicit resend of the omitted item or the complete report
  // overrides an exception. A later promise or different file does not.
  const later = delivery.slice(separator.index + separator[0].length).replace(/[.!]+$/u, '').trim();
  const sent = completedAttachmentResend.exec(later)?.[1];
  return sent !== missing && !completedSameDocument.test(later) &&
    !(subject && sent && completedDocumentWithAttachment.exec(sent)?.[1] === subject);
}

// In «تقرير الحضور رفعته ...», ـه refers to the named report. Only
// admit this order for an exact shortage, not for an arbitrary tail.
const frontedActiveReportLead = new RegExp(String.raw`^(?<leadingSubject>${namedReportTitle})\s+(?:رفعته|ارسلته|بعثته|سلمته)(?=$|[^\p{L}\p{M}\p{N}_])`, 'u');

function recognizedFrontedReport(words, lead = frontedActiveReportLead.exec(words)) {
  if (!lead) return null;
  const subject = lead.groups.leadingSubject;
  const delivery = words.slice(lead[0].length).trim();
  const pages = reportedPageShortage(delivery, subject);
  if (pages?.subject === subject) return lead;
  for (const feature of reportedRequiredFeatures(delivery, subject, requiredFeatures)) {
    if (feature.subject === subject) return lead;
  }
  return null;
}

// The classifier has already normalized the body and removed one greeting.
const isFrontedReportReply = body => recognizedFrontedReport(body.replace(/[أإآ]/gu, 'ا')) != null;

// A promised, missing, failed or still-uploading attachment is not a delivery.
// Keep other files, ambiguous timing and already completed sends distinct.
const deferredAttachmentTime = String.raw`(?:بكرا|بكر[ةه]|غدا?|بعدين|لاحقا)`;
const explicitFutureAttachmentVerb = String.raw`رح\s+(?:ابعت|ابعث|ارسل|ارفع)(?:لك)?`;
const deferredAttachmentVerb = String.raw`(?:ب(?:بعت|بعث|رسل|رفع)(?:لك)?|${explicitFutureAttachmentVerb})`;
const pendingAttachmentName = String.raw`(?:${attachmentName}|مرفق\s+(${pagedDocument}))`;
const incompleteAttachmentStatus = String.raw`(?:(?:قيد|جار(?:ي)?)\s+(?:الرفع|التحميل|الارسال)|عم\s+(?:ينرفع|ينبعت|ينرسل)|ناقص|مفقود|${attachmentUploadFailure}\s+${attachmentTransferNoun}ه)`;
const incompleteAttachmentAction = String.raw`(?:(?:${attachmentUploadFailure}|جار(?:ي)?)\s+${attachmentTransferNoun}|عم\s+(?:برفع|بحمل|ببعت|ببعث|برسل))`;
const pendingAttachmentParts = [
  String.raw`${pendingAttachmentName}\s+${incompleteAttachmentStatus}`,
  String.raw`${incompleteAttachmentAction}\s+${pendingAttachmentName}`,
  String.raw`${pendingAttachmentName}\s+(?:(?:${deferredAttachmentVerb}ه\s+)?${deferredAttachmentTime}|${explicitFutureAttachmentVerb}ه)`,
  String.raw`${deferredAttachmentVerb}\s+${pendingAttachmentName}\s+${deferredAttachmentTime}`,
  String.raw`${explicitFutureAttachmentVerb}\s+${pendingAttachmentName}`,
];
const pendingAttachmentTail = new RegExp(String.raw`^(?:[،,؛;]\s*)?${pageShortageLead}(?:${pendingAttachmentParts.join('|')})${deliveryCourtesy}\s*[.،,؛;!]*$`, 'u');

// In attachment updates, a connected "وبعدين" (or "ثم") can separate
// an exact status from an exact resend even when the chat omits a comma.
const attachmentFollowupSeparator = /[،,؛;.!]+\s*(?=(?:و\s*)?(?:بعدين|بعدها|ثم)\s+)|\s+(?=(?:و\s*(?:بعدين|بعدها)|ثم)\s+)/u;
const sameAttachmentPronoun = /^(?:و\s*)?(?:بعدين|بعدها|ثم)\s+(?:رفعته|ارسلته|بعثته|بعته)$/u;

const disruptedLinkTail = new RegExp(String.raw`^(?:[،,؛;]\s*)?${clauseConnector}?(?:${definiteLink}|${linkNoun}\s+(${pagedDocument}))\s+(?:${linkExpiry}|${brokenOrDeletedLink})$`, 'u');
const renewedNamedLink = new RegExp(String.raw`^${linkNoun}\s+(${pagedDocument})\s+الجديد$`, 'u');
const renewedCurrentLink = new RegExp(String.raw`^${definiteLink}\s+الجديد$`, 'u');

function linkReplacementMatches(correction, subject, allowBareLink = false) {
  const replacement = completedAttachmentResend.exec(correction.trim().replace(/[.!]+$/u, ''))?.[1];
  return replacement != null && (replacement === subject || completedDocumentWithAttachment.exec(replacement)?.[1] === subject ||
    renewedNamedLink.exec(replacement)?.[1] === subject || (allowBareLink && renewedCurrentLink.test(replacement)));
}

function standaloneLinkResend(words) {
  const continuation = parseLinkIssueContinuation(words);
  if (!continuation) return null;
  const { subject, correction } = continuation;
  // With no earlier delivery naming the task, an unqualified link or report
  // does not identify which item was re-sent. A separator alone is no evidence.
  return { subject, replaced: subject != null && specificReportTitle.test(subject) && linkReplacementMatches(correction, subject) };
}

function disruptedLinkFollowup(delivery, leadingSubject) {
  const separator = attachmentFollowupSeparator.exec(delivery);
  // The general access rule already handles a link report without a follow-up.
  if (!separator) return null;
  const first = delivery.slice(0, separator.index).trim();
  const initial = leadingSubject == null ? scopedPageDocument.exec(first) : null;
  const subject = leadingSubject ?? initial?.[1];
  if (!subject || !frontedDocument.test(subject)) return null;
  const disrupted = disruptedLinkTail.exec(first.slice(initial?.[0].length ?? 0).trim());
  if (!disrupted) return null;
  if (disrupted[1] != null && disrupted[1] !== subject) return null;
  // A promise, a repair status, or a new link to a different report is not delivery.
  return !linkReplacementMatches(delivery.slice(separator.index + separator[0].length), subject, disrupted[1] == null);
}

function confirmsSameAttachment(correction, subject) {
  const clause = correction.replace(/\s*[.!]+$/u, '').trim();
  const sent = completedAttachmentResend.exec(clause)?.[1];
  return sameAttachmentPronoun.test(clause) || sent === 'المرفق' || sent === 'مرفقه' ||
    sent === `مرفق ${subject}` || (sent != null && completedDocumentWithAttachment.exec(sent)?.[1] === subject);
}

// An empty file is not a completed delivery. Match an exact description
// of this document or its attachment, not an unrelated named file.
const emptyDocumentArtifact = String.raw`(?:الملف|ملفه|${attachmentName}|(?:مرفق|ملف)\s+(${pagedDocument})|(${pagedDocument})(?:\s+نفسه)?)`;
const emptyDocumentTail = new RegExp(String.raw`^(?:[،,؛;]\s*)?${pageShortageLead}(${emptyDocumentArtifact})\s+(?:(?:طلع|كان)\s+)?(?:فاضي|فارغ)(?:ا)?${deliveryCourtesy}\s*[.،,؛;!]*$`, 'u');

function reportsEmptyDocument(delivery, leadingSubject, implicit = false) {
  const separator = attachmentFollowupSeparator.exec(delivery);
  const first = separator ? delivery.slice(0, separator.index).trim() : delivery;
  const initial = leadingSubject == null ? scopedPageDocument.exec(first) : null;
  const subject = leadingSubject ?? initial?.[1];
  if (subject ? !frontedDocument.test(subject) : !implicit) return false;
  const failure = emptyDocumentTail.exec(first.slice(initial?.[0].length ?? 0).trim());
  if (!failure) return false;
  const [, artifact, qualified, repeated] = failure;
  const named = qualified ?? repeated;
  if (named != null && named !== subject) return false;
  if (!separator) return true;
  const correction = delivery.slice(separator.index + separator[0].length)
    .replace(/(?:\s+من\s+جديد)?\s*[.!]*$/u, '').trim();
  const replacement = completedAttachmentResend.exec(correction)?.[1];
  // A bare "the attachment" cannot replace the whole report, nor can a
  // different named artifact close the task. A whole resend can replace either.
  const samePart = replacement === artifact ||
    (artifact.startsWith('مرفق ') && replacement === 'المرفق') ||
    (artifact === 'ملفه' && replacement === 'الملف');
  const attachment = artifact.startsWith('مرفق') || artifact === 'المرفق';
  const fullDocument = subject != null && replacement != null && completedDocumentWithAttachment.exec(replacement)?.[1] === subject;
  return !(sameAttachmentPronoun.test(correction) || samePart || (!attachment && subject != null && replacement === subject) || fullDocument);
}

function reportAttachmentReplacement({ artifact, subject, correction }) {
  if (!subject || !correction) return false;
  const replacement = completedAttachmentResend.exec(correction.replace(/(?:\s+من\s+جديد)?\s*[.!]*$/u, '').trim())?.[1];
  return replacement != null && (
    (artifact && replacement === `${artifact} ${subject}`) ||
    (artifact !== 'مرفق' && replacement === subject) ||
    completedDocumentWithAttachment.exec(replacement)?.[1] === subject
  );
}

function reportsPendingAttachment(delivery, leadingSubject) {
  const separator = attachmentFollowupSeparator.exec(delivery);
  const first = separator ? delivery.slice(0, separator.index).trim() : delivery;
  const initial = leadingSubject == null ? scopedPageDocument.exec(first) : null;
  const subject = leadingSubject ?? initial?.[1];
  if (!subject || !frontedDocument.test(subject)) return false;
  const match = pendingAttachmentTail.exec(first.slice(initial?.[0].length ?? 0).trim());
  const mentioned = match?.slice(1).find(Boolean);
  if (!match || (mentioned != null && mentioned !== subject)) return false;
  if (!separator) return true;
  return !confirmsSameAttachment(delivery.slice(separator.index + separator[0].length), subject);
}

const correctedAttachmentLead = new RegExp(String.raw`^(${pagedDocument})(?:\s*[.،,؛;!]\s*|\s+(?=${clauseConnector}))`, 'u');

function attachmentFailureInDelivery(first, fronted) {
  const direct = fronted == null ? correctedAttachmentLead.exec(first) : null;
  const subject = fronted ?? direct?.[1];
  if (!subject || !frontedDocument.test(subject)) return null;
  // The negative clause must be entirely about the attachment, even if
  // the report and the attachment update were written without a comma.
  const missing = first.slice(direct?.[0].length ?? 0).replace(/^[،,؛;.!]\s*/u, '').trim();
  const report = localizedMissingAttachment.exec(missing);
  return report ? { subject, failed: report[1] ?? null } : null;
}

function hasCorrectedMissingAttachment(words) {
  const completion = findReportedDelivery(words);
  if (completion?.index !== 0) return false;
  const delivery = words.slice(completion[0].length).trim().replace(/\s*[.!]+$/u, '');
  const [first, correction, ...more] = delivery.split(attachmentFollowupSeparator);
  if (!correction || more.length) return false;
  const failure = attachmentFailureInDelivery(first, completion.groups?.leadingSubject);
  if (!failure || (failure.failed && failure.failed !== failure.subject)) return false;
  return confirmsSameAttachment(correction, failure.subject);
}

const specificReportTitle = new RegExp(String.raw`^${namedReportTitle}$`, 'u');
function deliveredDespiteOtherAttachment(words) {
  const completion = findReportedDelivery(words);
  if (completion?.index !== 0) return null;
  const delivery = words.slice(completion[0].length).trim().replace(/\s*[.!]+$/u, '');
  const failure = attachmentFailureInDelivery(delivery, completion.groups?.leadingSubject);
  // Do not excuse a negative report about an ambiguous "file" or "report".
  // Two distinct, fully named reports are evidence of two different items.
  return failure && failure.failed && failure.failed !== failure.subject &&
    specificReportTitle.test(failure.subject) && specificReportTitle.test(failure.failed)
    ? failure.subject : null;
}

// Strip only an adjacent, bounded cause before checking the failure clause.
// The affected report and any subsequent resend are still matched separately.
const fileSizeFailureReason = /\s+بسبب\s+(?:الحجم|(?:كبر\s+)?حجم\s+(?:الملف|المرفق|التقرير))(?:\s+الكبير)?$/u;
const mailboxBounceReason = /\s+لان\s+(?:صندوق\s+الوارد\s+(?:مليان|ممتلئ)|العنوان\s+غير\s+موجود)$/u;

const failedUploadLead = /(?:^|[\s،,؛;.!])(?:رفعت(?:ه|ها)?|تم (?:ال)?رفع)$/u;
const uploadFailureSplit = /[،,؛;.!]+\s*|\s+(?=و?(?:بس|لكن)\s+(?:رفع|الرفع|التحميل|فشل|المعالج[ةه]|معالج[ةه]|فشلت\s+(?:ال)?معالج[ةه])(?![\p{L}\p{M}\p{N}_]))/u;
// Treat a stopped progress percentage as incomplete only in this transfer clause.
const failedUpload = /^(?:و?(?:بس|لكن)\s+)?(?:(?:الرفع|رفع\s+(?<failedFirst>.+?))\s+فشل|فشل\s+(?:الرفع|رفع\s+(?<failedAfter>.+))|(?:الرفع|التحميل|رفع\s+(?<stoppedSubject>.+?))\s+(?:توقف|وقف|انقطع)\s+(?:بالنص|بنصه|في\s+(?:النصف|المنتصف)|قبل\s+ما\s+يكتمل|(?<progress>عند\s+[0-9٠-٩۰-۹]{1,2}\s*[%٪]))|(?:الرفع|التحميل|رفع\s+(?<stalledSubject>.+?))\s+(?:علق|عالق))$/u;
// A progress meter measures transfer, not whether the file is ready to use.
const uploadProcessing = /^(?:و?(?:بس|لكن)\s+)?(?:الرفع|التحميل|رفع\s+(?<processingSubject>.+?))\s+(?:(?:وصل\s+(?:الى\s+)?)?[1١۱][0٠۰]{2}\s*[%٪]\s+و?\s*)?(?:لسه\s+|لسا\s+)?(?:قيد|تحت)\s+المعالج[ةه]$/u;
// An explicit processing error withdraws that upload, not another file's.
const uploadProcessingFailure = /^(?:و?(?:بس|لكن)\s+)?(?:(?:الرفع|التحميل|رفع\s+(?<transferSubject>.+?))\s+فشل\s+اثناء\s+المعالج[ةه]|(?:المعالج[ةه]|معالج[ةه]\s+(?<processingSubject>.+?))\s+فشلت|فشلت\s+(?:المعالج[ةه]|معالج[ةه]\s+(?<failedSubject>.+)))$/u;
const confirmedReupload = /^(?:و\s*)?(?:بعدين|بعدها|ثم)\s+(?:اعدت رفع|تمت اعاده رفع|رفعت)\s+(.+)$/u;

// Use the standard standalone title shape, but only for explicit reports.
function explicitUploadReportName(subject) {
  return /^(?:ال)?تقرير\s/u.test(subject) && namedDeliveryTail.test(subject);
}

function failedUploadNotice(completion, delivery) {
  if (!failedUploadLead.test(completion[0])) return null;
  const [subject, failure, retry, ...rest] = delivery.replace(/[.!]+$/u, '').split(uploadFailureSplit).map(clause => clause.trim());
  const clause = (failure ?? '').replace(fileSizeFailureReason, '');
  const match = failedUpload.exec(clause);
  const processing = match ? null : uploadProcessing.exec(clause);
  const processingFailure = match || processing ? null : uploadProcessingFailure.exec(clause);
  if (!subject || (!match && !processing && !processingFailure)) return null;
  const { failedFirst, failedAfter, stoppedSubject, stalledSubject, progress } = match?.groups ?? {};
  const failedSubject = failedFirst ?? failedAfter ?? stoppedSubject ?? stalledSubject ?? processing?.groups.processingSubject ??
    processingFailure?.groups.transferSubject ?? processingFailure?.groups.processingSubject ?? processingFailure?.groups.failedSubject;
  if (failedSubject && failedSubject !== subject) {
    // A distinct, fully named upload problem does not undo this delivery
    // or make the failed report the target. Only use the two clear clauses.
    return retry == null && explicitUploadReportName(subject) && explicitUploadReportName(failedSubject) &&
      titleWords(subject) !== titleWords(failedSubject)
      ? { subject, routeNamed: true, unresolved: false } : null;
  }
  // Only a separate, explicit successful retry of the same named upload
  // resolves this notice, not a promise or an upload of a different file.
  return { subject, routeNamed: clause !== failure || progress != null || processing != null || processingFailure != null,
    unresolved: rest.length > 0 || confirmedReupload.exec(retry ?? '')?.[1] !== subject };
}

const failedSendLead = /(?:^|[\s،,؛;.!])(?:ارسلت|بعثت|بعت|تم (?:ال)?ارسال)$/u;
const emailArtifact = String.raw`(?:الايميل|البريد(?:\s+الالكتروني)?)`;
const outboxFolder = String.raw`(?:في\s+|ب)(?:ال)?(?:صندوق|علب[ةه])\s+الصادر`;
const outboxStatus = (subject = pagedDocument) => String.raw`(?:الرسال[ةه]|${emailArtifact}|رسال[ةه]\s+${subject})\s+(?:(?:عالق[ةه]?|علقت?|ضل[ت]?|بقيت?|لسه|لسا)\s+)?${outboxFolder}`;
const heldInOutbox = new RegExp(String.raw`^${clauseConnector}?${outboxStatus(`(${pagedDocument})`)}$`, 'u');
const sendFailureSplit = new RegExp(String.raw`[،,؛;.!]+\s*|\s+(?=و?(?:بس|لكن)\s+(?:الارسال|ارسال|فشل|رجعتلي\s+رسالة|${emailArtifact}|(?:رجع|ارتد)\s+${emailArtifact}|${outboxStatus()})(?![\p{L}\p{M}\p{N}_]))|\s+(?=و\s*${emailArtifact}\s+(?:رجع(?:لي)?|ارتد)(?![\p{L}\p{M}\p{N}_]))`, 'u');
const failedSend = /^(?:و?(?:بس|لكن)\s+)?(?:(?:الارسال|ارسال\s+(.+?))\s+فشل|(?:رجعتلي\s+رسالة\s+)?فشل\s+(?:الارسال|ارسال\s+(.+)))$/u;
// A returned email is not a message from the recipient in reply.
const bouncedEmail = new RegExp(String.raw`^(?:(?:و?(?:بس|لكن)|و)\s*)?(?:${emailArtifact}\s+(?:رجع(?:لي)?|ارتد)|(?:رجع|ارتد)\s+${emailArtifact})(?:\s+(?:من السيرفر|من الخادم))?$`, 'u');
const confirmedResend = /^(?:و\s*)?(?:بعدين|بعدها|ثم)\s+(?:اعدت ارسال|تمت اعاده ارسال|ارسلت|بعثت|بعت)\s+(.+)$/u;
const unnamedSendLead = /(?:^|[\s،,؛;.!])(?:(?:ارسلت|بعثت)(ه|ها)|تم الارسال)$/u;
const unnamedResend = /^(?:و\s*)?(?:بعدين|بعدها|ثم)\s+(?:ارسلت|بعثت)(ه|ها)\s+من جديد$/u;

function matchFailedSend(raw) {
  const clause = (raw ?? '').replace(fileSizeFailureReason, '');
  const bounceClause = clause.replace(mailboxBounceReason, '');
  const bounced = bouncedEmail.exec(bounceClause);
  const outbox = heldInOutbox.exec(clause);
  const match = failedSend.exec(clause) ?? bounced ?? outbox;
  if (!match) return null;
  return { failedSubject: match[1] ?? match[2], bounced: !!bounced,
    routeNamed: !!outbox || (bounced ? bounceClause : clause) !== raw };
}

function failedSendNotice(completion, delivery) {
  const unnamed = unnamedSendLead.exec(completion[0]);
  if (!unnamed && !failedSendLead.test(completion[0])) return null;
  const parts = delivery.replace(/[.!]+$/u, '').split(sendFailureSplit).map(clause => clause.trim());
  if (unnamed) {
    // A generic failure can withdraw "I sent it"; a failure naming another
    // item cannot. Only an explicit resend with the same suffix can undo it.
    const [failure, retry, ...rest] = parts[0] ? parts : parts.slice(1);
    const match = matchFailedSend(failure);
    if (match && !match.failedSubject) {
      return { subject: null, routeNamed: false,
        unresolved: !unnamed[1] || rest.length > 0 || unnamedResend.exec(retry ?? '')?.[1] !== unnamed[1] };
    }
    if (unnamed[1]) return null;
  }
  const [subject, failure, retry, ...rest] = parts;
  const match = matchFailedSend(failure);
  if (!subject || !match || (match.failedSubject && match.failedSubject !== subject)) return null;
  const resend = confirmedResend.exec(retry ?? '')?.[1];
  const completedSubject = match.bounced ? resend?.replace(/\s+من جديد$/u, '') : resend;
  return { subject, routeNamed: match.routeNamed, unresolved: rest.length > 0 || completedSubject !== subject };
}

// An explicit wrong email destination withdraws the send claim for this
// item. A different address by agreement is not itself a delivery failure.
const emailDestination = String.raw`(?:ال)?(?:ايميل|بريد(?:\s+(?:ال)?الكتروني)?|عنوان\s+(?:البريد|الايميل))`;
const emailTransfer = /^(?:[وف]\s*)?(?:(?:ارسلت|بعثت|بعت)(?:ها?)?|تم\s+(?:ال)?ارسال|(?:\S+\s+){0,2}ا(?:نبعت|تبعت)ت?)$/u;
const wrongEmailDestination = new RegExp(String.raw`^(?:(${pagedDocument})(?:\s+|\s*[,،؛;]\s*))?\s*[,،؛;]?\s*(?:و?(?:بس|لكن)\s+)?(?:(?:على|الى)\s+${emailDestination}\s+(?:ال)?(?:غلط|خطا|خاطئ)|بالغلط\s+(?:على|الى)\s+${emailDestination}\s+(?:ثاني|تاني|اخر))(?=$|[\s،,؛;.!])`, 'u');
const correctedEmailDestination = String.raw`(?:ل(?:ل| )|(?:على|الى)\s+(?:ال)?)(?:ايميل|بريد(?:\s+(?:ال)?الكتروني)?|عنوان\s+(?:البريد|الايميل))\s+(?:ال)?(?:صح|صحيح)`;
const namedEmailResend = new RegExp(String.raw`^(${pagedDocument})\s+${correctedEmailDestination}$`, 'u');
const sameEmailResend = new RegExp(String.raw`^(?:و\s*)?(?:بعدين|بعدها|ثم)\s+(?:اعدت\s+ارسال|ارسلت|بعثت|بعت)(ه|ها)\s+${correctedEmailDestination}$`, 'u');

function wrongEmailDelivery(completion, delivery) {
  if (completion.index !== 0 || !emailTransfer.test(completion[0])) return null;
  const initial = wrongEmailDestination.exec(delivery);
  if (!initial) return null;
  const subject = completion.groups?.leadingSubject ?? initial[1];
  const suffix = /(?:ارسلت|بعثت|بعت)(ها?)$/u.exec(completion[0])?.[1];
  const rest = delivery.slice(initial[0].length).replace(/^[،,؛;.!]+\s*|[.!]+$/gu, '').trim();
  const named = namedEmailResend.exec(confirmedResend.exec(rest)?.[1] ?? '')?.[1];
  const pronoun = sameEmailResend.exec(rest)?.[1];
  // Do not count a promise, a different item, or a resend still qualified
  // by another failure. An attached pronoun can refer to the original item.
  const resent = !!((subject && named === subject) || (pronoun && pronoun === (suffix ?? (subject ? 'ه' : null))));
  return { subject, resent };
}

// Require a stated contrast with the requested file format. A simple PDF
// delivery or a format mentioned in a different clause is not a shortfall.
const reportFormatFamilies = [
  ['pdf', String.raw`pdf|بي\s+دي\s+اف`],
  ['excel', String.raw`excel|xlsx|(?:ال)?اكسل`],
  ['word', String.raw`word|docx|(?:ال)?وورد`],
];
const reportFormat = `(?:${reportFormatFamilies.map(([, pattern]) => pattern).join('|')})`;
const reportFormatMatchers = reportFormatFamilies.map(([family, pattern]) => ({ family, matches: new RegExp(`^(?:${pattern})$`, 'iu') }));
const withFormat = String.raw`(?:بصيغ[ةه]\s+)?`;
const formatReportLead = String.raw`^(?:(${pagedDocument})${immediatePageClause})?${clauseConnector}?${withFormat}(${reportFormat})`;
const formatReportEnd = String.raw`${deliveryCourtesy}\s*[.،,؛;!]*$`;
const requestedFormatNoun = String.raw`(?:(?:ب?صيغ[ةه]|ملف)\s+)?`;
const wrongReportFormat = new RegExp(String.raw`${formatReportLead}\s+بدلا?(?:\s+من)?\s+${requestedFormatNoun}(${reportFormat})\s+المطلوب[ةه]?${formatReportEnd}`, 'iu');
const alternateRequiredFormat = new RegExp(String.raw`${formatReportLead}${immediatePageClause}و?(?:بس|لكن)\s+(?:المطلوب\s+${requestedFormatNoun}|الصيغ[ةه]\s+المطلوب[ةه]?\s+)(${reportFormat})${formatReportEnd}`, 'iu');
const correctedReportFormat = new RegExp(String.raw`^(${pagedDocument})\s+${withFormat}(${reportFormat})${formatReportEnd}`, 'iu');
const correctedImplicitFormat = new RegExp(String.raw`^(?:و\s*)?(?:بعدين|بعدها|ثم)\s+(?:ارسل|بعث|رفع)ت(ه|ها)\s+${withFormat}(${reportFormat})${formatReportEnd}`, 'iu');
const joinedNamedFormatSend = new RegExp(String.raw`^(?:و\s*)?(?:ارسلت|بعثت|بعت|رفعت|اعدت\s+ارسال)\s+(${namedReportTitle})\s+${withFormat}(${reportFormat})${formatReportEnd}`, 'iu');
const joinedNamedReportStatus = new RegExp(String.raw`^و\s*(${namedReportTitle})\s+(?:شغال|جاهز)${formatReportEnd}`, 'u');
const normalizedReportFormat = value => reportFormatMatchers.find(({ matches }) => matches.test(value ?? ''))?.family ?? null;

function reportFormatMismatch(completion, delivery) {
  if (completion.index !== 0) return null;
  const separator = attachmentFollowupSeparator.exec(delivery);
  const first = (separator ? delivery.slice(0, separator.index) : delivery).replace(/[.!]+$/u, '').trim();
  const matchFormat = clause => wrongReportFormat.exec(clause) ?? alternateRequiredFormat.exec(clause);
  let match = matchFormat(first);
  let joined = null;
  if (!match && !separator) {
    // A bounded second report clause must not erase the first report's explicit mismatch.
    // Do not treat all comma-separated comments as resends or infer a title.
    for (const boundary of delivery.matchAll(/[،,؛;.!]+\s*/gu)) {
      const tail = delivery.slice(boundary.index + boundary[0].length);
      const sent = joinedNamedFormatSend.exec(tail);
      const title = sent?.[1] ?? joinedNamedReportStatus.exec(tail)?.[1];
      if (!title) continue;
      const initial = matchFormat(delivery.slice(0, boundary.index).trim());
      const initialTitle = completion.groups?.leadingSubject ?? initial?.[1];
      if (!initial || !initialTitle || !specificReportTitle.test(initialTitle)) continue;
      match = initial;
      joined = sent;
      break;
    }
  }
  if (!match) return null;
  const required = normalizedReportFormat(match[3]);
  if (normalizedReportFormat(match[2]) === required) return null;
  const subject = completion.groups?.leadingSubject ?? match[1];
  const suffix = /(?:ارسلت|بعثت|رفعت)(ها?)$/u.exec(completion[0])?.[1];
  const retry = separator ? delivery.slice(separator.index + separator[0].length).replace(/[.!]+$/u, '').trim() : '';
  const named = joined ?? correctedReportFormat.exec(completedAttachmentResend.exec(retry)?.[1] ?? '');
  const implicit = correctedImplicitFormat.exec(retry);
  const corrected = !!((subject && named?.[1] === subject && normalizedReportFormat(named[2]) === required)
    || (implicit?.[1] && implicit[1] === (suffix ?? (subject ? 'ه' : null)) && normalizedReportFormat(implicit[2]) === required));
  return { subject, corrected };
}

// A private preview can ask for verification without inspecting an attachment.
function reportsNamedFormatCorrection(text) {
  const words = messageBodyForIntent(text).replace(/[أإآ]/gu, 'ا');
  const completion = recognizedFrontedReport(words) ?? findReportedDelivery(words);
  if (completion?.index !== 0) return false;
  const format = reportFormatMismatch(completion, words.slice(completion[0].length).trim());
  return format?.corrected === true && !!format.subject && specificReportTitle.test(format.subject);
}

// A terminal self-correction can withdraw a delivery claim without a
// negation: "I uploaded it, I mean I only prepared it." Do not treat every
// correction as a withdrawal (it may identify a destination or a full resend).
const withdrawnDelivery = new RegExp(String.raw`(?:^|[،,؛;.!]\s*|\s+)(?:قصدي|اقصد|تصحيح)\s*[:：]?\s*(?:(?:بس|فقط)\s+)?(?:جهزت(?:ه|ها)|حضرت(?:ه|ها)|(?:ال)?مسود[ةه]|(?:الرفع|التسليم|الارسال)\s+(?:بكرا|بكرة|غدا|بعدين|لاحقا))(?:\s+(?:بس|فقط))?${deliveryCourtesy}\s*[.،,؛;!]*$`, 'u');

function replyOutcome(text) {
  const words = stripPoliteDelivery(messageBodyForIntent(text)).replace(/[أإآ]/gu, 'ا');
  const standaloneLink = standaloneLinkResend(words);
  const standaloneAttachment = parseReportAttachmentNotice(words);
  const correctedAttachment = hasCorrectedMissingAttachment(words);
  const separateAccessReport = accessResendDespiteOtherIssue(words);
  // A bounded "not delivered" or "still uploading" status describes the
  // first attempt, not its resend. Denials in the resend still count.
  const denialClause = standaloneAttachment ? standaloneAttachment.correction ?? '' : words;
  if ((/(?:^|[^\p{L}])(?:ما|لم|لن|مش|مو|لا|لسه|لسا|لسى|لمّا|رفعتش)(?=$|[^\p{L}])/u.test(denialClause.replace(trailingReviewRequest, ''))
       && !correctedAttachment && !separateAccessReport && !distinctDeliveredSubject(words) && !deliveredDespiteOtherAttachment(words))
      || startsWithQuestion(words) || startsWithConditionalCompletion(words)
      || startsWithUncertainCompletion(words) || startsWithPlannedDelivery(words)
      || startsWithInProgressDelivery(words) || startsWithNegatedDelivery(words)
      || passiveDeliveryHasFutureTiming(words) || /[؟?]/u.test(words)) return 'followup';
  const frontedLead = frontedActiveReportLead.exec(words);
  const fronted = recognizedFrontedReport(words, frontedLead);
  // A manually reviewed title-first message still needs reliable delivery evidence.
  if (frontedLead && !fronted) return 'followup';
  if (standaloneLink) return standaloneLink.replaced ? 'done' : 'followup';
  if (standaloneAttachment) return reportAttachmentReplacement(standaloneAttachment) ? 'done' : 'followup';
  if (isAttachmentAccessFollowup(words)) return 'followup';
  if (correctedAttachment || separateAccessReport) return 'done';
  const replacement = deliveryAfterAccessUpdate(words);
  if (replacement != null) return replacement;
  const completion = fronted ?? findReportedDelivery(words);
  if (!completion) return 'followup';
  // Check the delivery clause, not a later comment about another file.
  const delivery = words.slice(completion.index + completion[0].length).trim();
  const detail = delivery.split(/[.،,؛;!]/u, 1)[0].trim();
  if (withdrawnDelivery.test(delivery) || failedUploadNotice(completion, delivery)?.unresolved || formalHalfDelivery.test(delivery) || reportsIncompletePages(delivery, completion.groups?.leadingSubject)
      || failedSendNotice(completion, delivery)?.unresolved || wrongEmailDelivery(completion, delivery)?.resent === false
      || reportsExplicitMissingPart(completion, delivery)
      || reportsExplicitAttachmentException(completion, delivery)
      || reportsMissingAttachment(delivery, completion.groups?.leadingSubject)
      || reportsPendingAttachment(delivery, completion.groups?.leadingSubject)
      || reportsWrongVersion(completion, delivery) || reportFormatMismatch(completion, delivery)?.corrected === false
      || reportsEmptyDocument(delivery, completion.groups?.leadingSubject,
        completion.index === 0 && (deliveredObjectPronoun.test(completion[0]) || passiveCompletedTransfer.test(completion[0])))
      || reportsMissingRequiredFeature(delivery, completion.groups?.leadingSubject)
      || /^(?:فقط\s+)?جزءا?\s+(?:من|منها?)(?:\s|$)/u.test(detail)
      || /(?:^|[^\p{L}])جزئيا(?=$|[^\p{L}])/u.test(detail)
      || /^(?:ال)?نسخ[ةه]\s+غير\s+(?:كامل|مكتمل)[ةه]?(?:\s|$)/u.test(detail)
      || undeliverableAttachment(delivery, completion.groups?.leadingSubject) || unfinishedDelivery(delivery)) return 'followup';
  if ((wrongDeliveryObject.test(detail) || wrongDeliveryDestination.test(detail) || supersededDelivery.test(detail))
      && !explicitlyCorrectedDelivery(delivery, detail)) return 'followup';
  return 'done';
}

function candidates(db, trainerId) {
  // Keep open tasks first. Among them prefer known original times, since
  // forwarding an older request later does not make it a newer assignment.
  return db.prepare(`
    SELECT t.*, ${sqlExactInstant('m.original_at')} AS requested_instant,
      ${sqlExactInstant('m.received_at')} AS forwarded_instant, ${sqlDeadline('t.due_at')} AS due_instant
    FROM tasks t
    LEFT JOIN messages m ON m.id = t.id AND m.type = 'request'
    WHERE t.trainer_id = ?
    ORDER BY (t.status = 'done'), requested_instant DESC, forwarded_instant DESC, t.id DESC
  `).all(trainerId ?? null);
}

// Only compare chronology when both original timestamps are known.
function requestAfterReply(task, reply) {
  return task.requested_instant != null && reply.original_instant != null &&
    task.requested_instant > reply.original_instant;
}

// A standalone delivery can name the complete assignment title. Restrict
// this additional matching to a named artifact, not generic "تم الإرسال".
const namedDeliveryTail = /^(?:ال)?(?:تقرير|ملخص|ملف|عرض|فيديو|تسجيل)\s+[\p{L}\p{M}\p{N}]+(?:\s+[\p{L}\p{M}\p{N}]+)*$/u;
const titleDeadlineSuffix = /\s+(?:بتاريخ|يوم)\s+(?:[0-9٠-٩۰-۹]{4}-[0-9٠-٩۰-۹]{1,2}-[0-9٠-٩۰-۹]{1,2})(?:\s+(?:الساع[ةه]\s+)?[0-9٠-٩۰-۹]{1,2}(?::[0-9٠-٩۰-۹]{2})?)?$/u;
// A relative day by itself might be part of a title (e.g. "ملخص اليوم").
// Only drop it when it is directly followed by a labeled, numeric clock.
const relativeTitleDeadlineSuffix = /\s+(?:بكرا|بكر[ةه]|غدا?|اليوم|(?:يوم\s+)?(?:السبت|الاحد|الاثنين|الثلاثاء|الاربعاء|الخميس|الجمع[ةه]))\s+الساع[ةه]\s+(?:[01٠١۰۱]?[0-9٠-٩۰-۹]|[2٢۲][0-3٠-٣۰-۳])(?:\s*:\s*[0-5٠-٥۰-۵][0-9٠-٩۰-۹])?(?:\s+(?:صباحا?|مساء|ليلا?))?$/u;
const completeDeliverySuffix = /\s+(?:كاملا?|بالكامل)$/u;
const titleWords = text => analysisText(text).replace(/[أإآ]/gu, 'ا').replace(/^ال/u, '');

const standaloneTitleForms = title => [title, title.replace(titleDeadlineSuffix, ''),
  title.replace(relativeTitleDeadlineSuffix, '')];

// Task reports visit one trainer at a time. Load that trainer only when a
// proposal needs a title check, indexing exact titles once for the group.
function groupedProposalCandidates(db) {
  let active;
  return (trainerId, subject) => {
    if (!active || active.trainerId !== trainerId) {
      active = { trainerId, tasks: candidates(db, trainerId), byTitle: null };
    }
    if (!subject.standalone) return active.tasks;
    if (!active.byTitle) {
      active.byTitle = new Map();
      for (const task of active.tasks) for (const title of new Set(standaloneTitleForms(titleWords(task.title)))) {
        const matches = active.byTitle.get(title);
        if (matches) matches.push(task);
        else active.byTitle.set(title, [task]);
      }
    }
    const unique = new Map();
    for (const name of subject.names.map(titleWords)) for (const task of active.byTitle.get(name) ?? []) {
      unique.set(task.id, task);
    }
    return unique.values();
  };
}

function* matchingDeliveryTasks(options, reply, subject) {
  const names = subject.names.map(titleWords);
  const [name] = names;
  for (const task of options) {
    if (requestAfterReply(task, reply)) continue;
    const title = titleWords(task.title);
    if (subject.standalone) {
      // Do not mistake "attendance report" for "monthly attendance report".
      if (standaloneTitleForms(title).some(form => names.includes(form))) yield task;
    } else if (title.startsWith(name) && !/^[\p{L}\p{M}\p{N}_]/u.test(title.slice(name.length))) {
      yield task;
    }
  }
}

function accessResendReport(words) {
  const tail = accessUpdateTail(words);
  const transfer = tail ? findReportedDelivery(tail) : null;
  if (transfer?.index !== 0 || transfer.groups?.leadingSubject) return null;
  const sent = tail.slice(transfer[0].length).trim();
  const named = scopedPageDocument.exec(sent);
  const title = named?.[1];
  if (!title || !specificReportTitle.test(title)) return null;
  const remainder = sent.slice(named[0].length)
    .replace(/^(?:كاملا?|بالكامل)(?:\s*[،,؛;]\s*|\s+)/u, '')
    .replace(/^[،,؛;]\s*/u, '').replace(/\s*[.!]+$/u, '').trim();
  const missing = localizedMissingAttachment.exec(remainder);
  const accessClause = remainder.replace(leadingConnector, '');
  const denied = namedAccessFailure.exec(accessClause) ?? lostLink.exec(accessClause);
  return { title, sent, missing, denied };
}

function accessResendDespiteOtherIssue(words) {
  const resend = accessResendReport(words);
  const other = resend?.missing?.[1] ?? resend?.denied?.[1];
  // Do not excuse an ambiguous problem, or a problem tied to the report
  // just sent. The entire trailing clause must identify a different report.
  return other && specificReportTitle.test(other) && other !== resend.title ? resend.title : null;
}

function partialAccessResendTitle(words) {
  const resend = accessResendReport(words);
  if (!resend) return null;
  const { title, sent, missing, denied } = resend;
  if (reportsIncompletePages(sent) || reportsMissingAttachment(sent) || reportsPendingAttachment(sent) ||
      reportsEmptyDocument(sent) || denied?.[1] === title) return title;
  return missing && (missing[1] == null || missing[1] === title) ? title : null;
}

function deliverySubjectForReply(reply) {
  const words = stripPoliteDelivery(messageBodyForIntent(reply.original_text)).replace(/[أإآ]/gu, 'ا');
  const timed = relativeTimedDelivery(words);
  if (timed?.competingSubjects) return { names: [], standalone: true, requireMatch: true };
  const timedReport = timed?.subject;
  if (timedReport && specificReportTitle.test(timedReport)) {
    return { names: [timedReport], standalone: true, requireMatch: true };
  }
  const explicitReport = explicitPromiseReport(words);
  if (explicitReport !== undefined) {
    return { names: explicitReport ? [explicitReport] : [], standalone: true, requireMatch: true };
  }
  const promisedReport = colloquialFollowupReport(words);
  if (promisedReport) return { names: [promisedReport], standalone: true, requireMatch: true };
  const attachment = parseReportAttachmentNotice(words);
  if (attachment?.subject) return { names: [attachment.subject], standalone: true, requireMatch: true };
  const accessTitle = parseLinkProblemNotice(words)?.subject ?? namedReportWithAccessFault(words);
  if (accessTitle && specificReportTitle.test(accessTitle)) {
    return { names: [accessTitle], standalone: true, requireMatch: true };
  }
  // The permissions clause may name a different link. Only the exact
  // report in a completed resend can select the task for confirmation.
  const resentTitle = accessUpdateDeliverySubject(words) ?? accessResendDespiteOtherIssue(words);
  if (resentTitle && specificReportTitle.test(resentTitle) && replyOutcome(reply.original_text) === 'done') {
    return { names: [resentTitle], standalone: true, requireMatch: true };
  }
  // Recognized partial resends can name the task without counting as delivery.
  const partialTitle = partialAccessResendTitle(words);
  if (partialTitle) return { names: [partialTitle], standalone: true, requireMatch: true };
  const separate = distinctDeliveredSubject(words);
  if (separate) return { names: [separate], standalone: false };
  const deliveredReport = deliveredDespiteOtherAttachment(words);
  if (deliveredReport) return { names: [deliveredReport], standalone: true };
  const completion = recognizedFrontedReport(words) ?? findReportedDelivery(words);
  if (completion?.index !== 0) return null;
  const delivery = words.slice(completion[0].length).trim();
  const leadingSubject = completion.groups?.leadingSubject;
  const formatSubject = reportFormatMismatch(completion, delivery)?.subject;
  if (formatSubject && specificReportTitle.test(formatSubject)) {
    return { names: [formatSubject], standalone: true, requireMatch: true };
  }
  const wrongEmailSubject = wrongEmailDelivery(completion, delivery)?.subject;
  if (wrongEmailSubject && specificReportTitle.test(wrongEmailSubject)) {
    return { names: [wrongEmailSubject], standalone: true, requireMatch: true };
  }
  const uploadNotice = failedUploadNotice(completion, delivery);
  if (uploadNotice?.routeNamed && explicitUploadReportName(uploadNotice.subject)) {
    return { names: [uploadNotice.subject], standalone: true, requireMatch: true };
  }
  const failedSend = uploadNotice ? null : failedSendNotice(completion, delivery);
  if (failedSend?.routeNamed && failedSend.subject && specificReportTitle.test(failedSend.subject)) {
    return { names: [failedSend.subject], standalone: true, requireMatch: true };
  }
  // A bounded shortage already names the report. Keep that exact target
  // for a status update or a genuine resend without changing the outcome.
  const pages = reportedPageShortage(delivery, leadingSubject)?.subject;
  if (pages && specificReportTitle.test(pages)) return { names: [pages], standalone: true, requireMatch: true };
  for (const { subject } of reportedRequiredFeatures(delivery, leadingSubject, requiredFeatures)) {
    if (specificReportTitle.test(subject)) return { names: [subject], standalone: true, requireMatch: true };
  }
  if (leadingSubject) return null;
  const tail = delivery.replace(/[.!]+$/u, '').trim();
  if (!namedDeliveryTail.test(tail) || replyOutcome(reply.original_text) !== 'done') return null;
  const shortened = tail.replace(completeDeliverySuffix, '');
  // If the modifier might actually belong to a task title, keep both
  // readings. Multiple matching tasks still require the coordinator's choice.
  const names = shortened !== tail && namedDeliveryTail.test(shortened) ? [tail, shortened] : [tail];
  return { names, standalone: true };
}

// Describe a missing suggestion without creating one. For a strict,
// named report, point to a newly available match only with known chronology.
function unproposedDeliveryIssue(db, reply, getCandidates = (trainerId, _subject) => candidates(db, trainerId), strictOnly = false) {
  const subject = deliverySubjectForReply(reply);
  if (!subject || (strictOnly && !subject.requireMatch)) return null;
  const matching = matchingDeliveryTasks(getCandidates(reply.trainer_id, subject), reply, subject);
  const first = matching.next();
  if (first.done) return subject.requireMatch ? { kind: 'noMatch', taskId: null } : null;
  if (!matching.next().done) return { kind: 'ambiguous', taskId: null };
  if (!subject.requireMatch) return null;
  if (first.value.requested_instant == null || reply.original_instant == null) {
    return { kind: 'unknownOrder', taskId: null };
  }
  return { kind: 'unique', taskId: first.value.id };
}

function prioritizeDeliveryChoices(options, reply) {
  const subject = deliverySubjectForReply(reply);
  if (!subject || (!subject.requireMatch && replyOutcome(reply.original_text) !== 'done')) return options;
  const first = [...matchingDeliveryTasks(options, reply, subject)];
  if (!first.length || first.length === options.length) return options;
  const ids = new Set(first.map(task => task.id));
  // Keep the same order within both groups and keep manual alternatives.
  return [...first, ...options.filter(task => !ids.has(task.id))];
}

function deliveryProposalConflict(db, reply, getCandidates = (trainerId, _subject) => candidates(db, trainerId)) {
  const subject = deliverySubjectForReply(reply);
  if (!subject || (!subject.requireMatch && replyOutcome(reply.original_text) !== 'done')) return null;
  let firstId = null, multiple = false, includesSaved = false;
  for (const match of matchingDeliveryTasks(getCandidates(reply.trainer_id, subject), reply, subject)) {
    if (match.id === reply.candidate_id) includesSaved = true;
    if (firstId == null) firstId = match.id;
    else multiple = true;
  }
  // Older recency-based proposals are not a manual choice between tasks
  // with identical titles. Keep the existing separate-artifact behavior.
  if (firstId == null) return subject.requireMatch ? { suggestedId: null, noMatch: true } : null;
  if (includesSaved && (!subject.standalone || !multiple)) return null;
  return { suggestedId: multiple ? null : firstId };
}

function suggestTask(options, reply) {
  const subject = deliverySubjectForReply(reply);
  if (subject) {
    const matching = matchingDeliveryTasks(options, reply, subject);
    const first = matching.next();
    if (!first.done) return matching.next().done ? first.value : undefined;
    // Preserve the existing fallback for a plain report whose title is
    // not known, and the stricter behavior for two-artifact messages.
    if (!subject.standalone || subject.requireMatch) return undefined;
  }
  return options.find(task => !requestAfterReply(task, reply));
}

function prepareReply(db, message) {
  // Read through retries, including delivery of an update whose link was already confirmed.
  const reply = db.prepare(`SELECT *, ${sqlExactInstant('original_at')} AS original_instant
    FROM messages WHERE id = ? AND type = 'reply'`).get(message.id);
  if (!reply || reply.review !== 'pending') return reply;
  const options = candidates(db, reply.trainer_id);
  const candidate = options.find(task => task.id === reply.candidate_id) ?? suggestTask(options, reply);
  return db.prepare(`
    UPDATE messages SET outcome = ?, review = 'pending', candidate_id = ?
    WHERE id = ? RETURNING *
  `).get(replyOutcome(reply.original_text), candidate?.id ?? null, reply.id);
}

function recompute(db, taskId) {
  if (taskId == null) return;
  // A long reply history still needs only its latest reply and a boolean
  // for whether any confirmed delivery exists.
  const state = db.prepare(`
    SELECT (SELECT reply.id FROM messages reply
        WHERE ${confirmedLink('reply', 't')}
        ORDER BY ${confirmedReplyOrder('reply')} LIMIT 1) AS latest,
      EXISTS(SELECT 1 FROM messages reply
        WHERE ${confirmedLink('reply', 't')} AND reply.outcome='done') AS delivered
    FROM tasks t WHERE t.id=?
  `).get(taskId);
  if (!state) return;
  const status = state.delivered ? 'done' : state.latest == null ? 'waiting' : 'following';
  db.prepare('UPDATE tasks SET status = ?, last_reply_id = ? WHERE id = ?')
    .run(status, state.latest, taskId);
}

function confirmReply(db, messageId, taskId) {
  const reply = db.prepare("SELECT * FROM messages WHERE id = ? AND type = 'reply'").get(messageId);
  if (!reply || reply.review === 'excluded' || !db.prepare('SELECT id FROM tasks WHERE id = ? AND trainer_id = ?')
    .get(taskId, reply.trainer_id)) return undefined;
  const confirmed = db.prepare(`
    UPDATE messages SET review = 'confirmed', task_id = ?, candidate_id = ?, outcome = ?
    WHERE id = ? RETURNING *
  `).get(taskId, taskId, replyOutcome(reply.original_text), reply.id);
  if (reply.task_id !== taskId) recompute(db, reply.task_id);
  recompute(db, taskId);
  return confirmed;
}

module.exports = { replyOutcome, candidates, suggestTask, requestAfterReply, unproposedDeliveryIssue, prioritizeDeliveryChoices, deliveryProposalConflict, prepareReply, confirmReply, recompute,
  groupedProposalCandidates, confirmedReplyOrder, confirmedLink, awaitingReview, excludedFromReview, reportsDeliveryAccessFailure, isFrontedReportReply, reportsNamedFormatCorrection };
