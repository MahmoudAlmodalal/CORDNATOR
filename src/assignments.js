'use strict';
const { isFrontedReportReply } = require('./replies');
const { kpiEntry, hasMultipleKpiScores, hasNumberedKpiHeading } = require('./trainer-sheet-data');
const { analysisText, messageBodyForIntent, politeRequest, startsWithQuestion, startsWithConditionalCompletion,
  startsWithUncertainCompletion, startsWithPlannedDelivery, startsWithInProgressDelivery,
  startsWithDeliveryReply, stripPoliteDelivery, startsWithNegatedDelivery, isAttachmentAccessFollowup, parseReportAttachmentNotice, deliveryAfterAccessUpdate } = require('./arabic-message');
const requestAction = /^(?:[اإأ]رسال|[اإأ]رسل|[اإأ]بع[تث]ي?(?:لي|لنا)?|[اإأ]رفع|[إا]عداد|تحضير|تجهيز|تقديم|تسليم|زودني)\s+/u;
const courtesyVerb = String.raw`(?:(?:تبع[تث]|ترسل|ترفع|تجهز|تحضر|تسلم|تنشر)ي?(?:لي|لنا)?|تعيد(?:ي)?\s+(?:[اإأ]رسال|تسليم|رفع))\s+(?=[\p{L}\p{N}])`;
const courtesyAction = new RegExp(String.raw`^(?:هل\s+)?(?:ممكن|فيكي?|بتقدري?|تقدري?)\s+${courtesyVerb}`, 'u');

const conditionalCourtesy = /^[إا]ذا\s+بتقدري?(?:\s*[:،,]\s*|\s+)/u;
const bareCourtesyVerb = new RegExp(`^${courtesyVerb}`, 'u');
// A prohibition can use a plural verb or attach its object directly (e.g. «لا تبعته»).
const deliveryBoundary = String.raw`(?=$|[^\p{L}\p{M}\p{N}_])`;
const negativeCourtesyAction = new RegExp(String.raw`^(?:لا|[أا]لا|[أا]ن\s+لا|ما|(?:مش|مو)\s+(?:لازم|ضروري)|ما\s+في\s+داعي)\s+(?:(?:تبع[تث]|ترسل|ترفع|تجهز|تحضر|تسلم|تنشر)(?:ي|وا)?(?:لي|لنا|ه|ها|هم)?|تعيد(?:ي|وا)?\s+(?:[اإأ]رسال|تسليم|رفع)(?:ه|ها|هم)?)${deliveryBoundary}`, 'u');
// A direct first-person negative is not a request to perform the action.
const negativeSharedDelivery = new RegExp(String.raw`^(?:ما\s+بدنا|مش\s+محتاجين)\s+(?:نبع[تث]|نرسل|نرفع|نسلم)(?:ه|ها|هم)?${deliveryBoundary}`, 'u');
const negativeNominalAction = new RegExp(String.raw`^(?:عدم\s+|لا\s+داعي\s+ل)(?:[اإأ]رسال|تسليم|رفع|نشر|تجهيز|تحضير)(?:ه|ها|هم)?${deliveryBoundary}`, 'u');
const taskCancellation = /^(?:[اإأ]لغ(?:ي|اء)?|(?:هل\s+)?ممكن\s+تلغي)\s+(?:(?:هذا|هذه|هاد|ه[اي]ي?|ذلك|تلك)\s+)?(?:(?:ال)?تكليف(?:ات)?|(?:ال)?مهم[ةه]|طلب\s+(?:[اإأ]رسال|تسليم|رفع))(?=$|[\s:،؟?])/u;
// Removing a saved date is neither new work nor permission to cancel the
// task or its reminder from a forward. It needs the existing card action.
const taskDeadlineRemoval = /^(?:[اإأ]لغ(?:ي|اء)?|[اإأ]زال[ةه]|[اإأ]زل|احذف|حذف|شيل|(?:هل\s+)?ممكن\s+(?:تلغي|تزيل|تحذف|تشيل))\s+(?:ال)?موعد\s+(?:(?:ال)?تكليف|(?:ال)?مهم[ةه]|(?:تسليم|[اإأ]رسال|رفع)\s+(?:التقرير|الملف|الفيديو|التكليف|المحاضر[ةه]|الملخص))(?=$|[^\p{L}\p{M}\p{N}_])/u;
const assignmentDeadline = String.raw`(?:موعد\s+(?:(?:ال)?تكليف|(?:ال)?مهم[ةه])|(?:موعد\s+)?(?:تسليم|[اإأ]رسال|رفع)\s+(?:التقرير|الملف|الفيديو|التكليف|المحاضر[ةه]|الملخص))(?=$|[^\p{L}\p{M}\p{N}_])`;
const taskDeadlineChange = new RegExp(String.raw`^(?:(?:تغيير|تعديل|ت[اأ]جيل|تقديم|غي[ّ]?ر[ي]?|عد[ّ]?ل[ي]?|[اإأ]ج[ّ]?ل[ي]?|قد[ّ]?م[ي]?)|(?:هل\s+)?ممكن\s+(?:تغي[ّ]?ر[ي]?|تعد[ّ]?ل[ي]?|ت[اأ]ج[ّ]?ل[ي]?|تقد[ّ]?م[ي]?))\s+${assignmentDeadline}`, 'u');

const isDeadlineRemovalRequest = text => taskDeadlineRemoval.test(messageBodyForIntent(text).replace(politeRequest, ''));

function politeDeliveryProhibition(copy, phrased = copy.replace(politeRequest, '')) {
  return phrased !== copy && (negativeCourtesyAction.test(phrased) || negativeNominalAction.test(phrased) || negativeSharedDelivery.test(phrased));
}

const isDeliveryProhibition = text => politeDeliveryProhibition(messageBodyForIntent(text));

function conditionalRequest(text) {
  const lead = conditionalCourtesy.exec(text);
  if (!lead) return null;
  const body = text.slice(lead[0].length);
  // Only a direct request after the courtesy prefix is actionable.
  const verb = bareCourtesyVerb.exec(body) ?? requestAction.exec(body);
  return verb ? body.slice(verb[0].length).replace(/[؟?]+$/u, '').trim() : null;
}

function classify(text) {
  const copy = messageBodyForIntent(text);
  if (kpiEntry(text) || hasMultipleKpiScores(text)) return 'note';
  // Read an explicit note heading after the courtesy rather than treating
  // the courtesy alone as a request. Keep formal “يرجى العلم أن” bounded.
  const phrased = copy.replace(politeRequest, '');
  if (/^(?:ملاحظة|للعلم|للتذكير)(?:$|[\s:،])/u.test(phrased) ||
      (phrased !== copy && /^العلم\s+(?:ب?[أا]ن)(?=$|[\s:،])/u.test(phrased))) return 'note';
  // A polite opener alone does not make a prohibition a new task.
  // Keep it for triage; do not infer cancellation of any existing assignment.
  if (taskCancellation.test(phrased) || taskDeadlineChange.test(phrased) || taskDeadlineRemoval.test(phrased) ||
      politeDeliveryProhibition(copy, phrased)) return 'unknown';
  if (courtesyAction.test(phrased) || conditionalRequest(phrased) != null) return 'request';
  if (startsWithQuestion(copy) || startsWithConditionalCompletion(copy) || startsWithUncertainCompletion(copy)
      || startsWithPlannedDelivery(copy) || startsWithInProgressDelivery(copy) || startsWithNegatedDelivery(phrased)
      || isAttachmentAccessFollowup(copy) || parseReportAttachmentNotice(copy)?.subject != null || deliveryAfterAccessUpdate(copy) != null) return 'reply';
  if (stripPoliteDelivery(copy) !== copy) return 'reply';
  if (politeRequest.test(copy) || requestAction.test(copy) || /^(?:[اأ]نشر|نشر)\s+/u.test(copy)) return 'request';
  if (/[؟?]/u.test(copy)) return 'reply';
  if (startsWithDeliveryReply(copy) || isFrontedReportReply(copy)) return 'reply';
  return 'unknown';
}

function ensureTask(db, message) {
  if (message.type !== 'request' || !message.trainer_id) return;
  const text = analysisText(message.original_text);
  const phrased = messageBodyForIntent(text).replace(politeRequest, '');
  const title = (conditionalRequest(phrased) ?? (courtesyAction.test(phrased)
    ? phrased.replace(courtesyAction, '').replace(/[؟?]+$/u, '').trim()
    : phrased.replace(requestAction, '').trim())) || text || 'تكليف';
  db.prepare('INSERT INTO tasks (id, trainer_id, title) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING')
    .run(message.id, message.trainer_id, title);
  db.prepare("UPDATE messages SET task_id = ?, review = 'recorded' WHERE id = ?")
    .run(message.id, message.id);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(message.id);
}

function noteReview(text, trainerId, alreadyRecorded = false) {
  return trainerId && (alreadyRecorded || (!hasMultipleKpiScores(text) && !hasNumberedKpiHeading(text))) ? 'recorded' : 'pending';
}

module.exports = { classify, ensureTask, noteReview, isDeadlineRemovalRequest, isDeliveryProhibition };
