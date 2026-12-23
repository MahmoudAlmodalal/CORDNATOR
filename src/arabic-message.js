'use strict';

const arabicMarks = /[\u064b-\u065f\u0670\u0640]/gu;

// Normalize for interpretation only: the archived text remains untouched.
function analysisText(text) {
  return (text ?? '').normalize('NFKC').replace(arabicMarks, '')
    .replace(/\s+/gu, ' ').trim();
}

// Remove one conventional opener only while interpreting a message.
const greetingWords = ['السلام عليكم ورحمة الله وبركاته', 'السلام عليكم ورحمة الله', 'السلام عليكم', 'صباح الخير', 'مساء الخير'];
// Match marks in the opener, not in the body. Longest forms come first.
const greetingPattern = greetingWords.map(phrase => [...phrase].map(letter =>
  letter === ' ' ? String.raw`\s+` : letter + arabicMarks.source + '*').join('')).join('|');
const greeting = new RegExp(String.raw`^${arabicMarks.source}*(?:${greetingPattern})(?:$|\s*[,،:؛;.!]+\s*|\s+)`, 'u');
// Keep the original line boundaries and body for structured notes.
const stripOpeningGreeting = text => String(text ?? '').trimStart().replace(greeting, '');
const messageBodyForIntent = text => stripOpeningGreeting(analysisText(text));

const politeRequest = /^(?:يرجى|الرجاء|برجاء|نرجو|من فضلك|لو سمحت)(?:\s*[:،,]\s*|\s+)/u;
const questionLead = /^(?:أي|اي|هل|متى|كيف|ماذا|شو|وين|(?:ممكن|فيكي?)\s+(?:[أا]عرف|[أا]ت[أا]كد|[أا]س[أا]ل))(?=\s|[؟?]|$)/u;
const deliveryObject = String.raw`(?:ها?|هم|هن|لكم?)?`;
const deliveredVerb = String.raw`(?:[اأإآ]رسلت|بعثت|رفعت|سلمت|[اأإآ]نجزت)${deliveryObject}`;
const repeatDelivery = String.raw`(?:[اأإآ]رسال|تسليم|رفع)${deliveryObject}`;
const resendPhrase = String.raw`(?:(?:تمت?\s+[اإ]عاد[ةه]|[اأإ]عدت)\s+${repeatDelivery})`;
const completionPhrase = String.raw`(?:تم (?:ال)?(?:[اأإآ]رسال|تسليم|[اأإآ]نجاز|رفع)|${deliveredVerb}|${resendPhrase})`;
const completionReport = new RegExp(String.raw`(?:^|[^\p{L}])${completionPhrase}(?=$|[^\p{L}])`, 'u');
// Only a leading و/ف attached to a complete phrase counts; don't change interior matching.
const joinedCompletion = new RegExp(String.raw`^[وف]\s*${completionPhrase}(?=$|[^\p{L}\p{M}\p{N}_])`, 'u');
// Colloquial passive verbs are evidence only at the start of a report.
const passiveDeliveryVerb = String.raw`[اإ](?:نبعت|تبعت|نرفع|ترفع|نسلم|تسلم)ت?`;
// Do not treat fronted parts, drafts or arbitrary subjects as a full delivery.
const namedReportTitle = String.raw`تقرير\s+(?:الحضور|المتابع[ةه])`;
const namedDeliverySubject = String.raw`(?:التقرير|${namedReportTitle}|الملف|الفيديو|النسخ[ةه]\s+(?:النهائي[ةه]|المطلوب[ةه]))`;
const passiveDeliveryLead = new RegExp(String.raw`^(?:[وف]\s*)?(?:(?<leadingSubject>${namedDeliverySubject})\s+)?${passiveDeliveryVerb}(?=$|[^\p{L}\p{M}\p{N}_])`, 'u');
// Keep a directly stated delivery time separate from a report *for* tomorrow's meeting.
const passiveFutureTiming = new RegExp(String.raw`^(?:${namedDeliverySubject}\s+)?(?:بعد\s+)?(?:بكرا|بكرة|غدا)(?=\s|$)`, 'u');
const formalDeliveryLead = /^(?:[وف]\s*)?تم\s+(?:ال)?(?:[اأإآ]رسال|تسليم|رفع|[اأإآ]نجاز)(?=$|[^\p{L}\p{M}\p{N}_])/u;
// Without an explicit past reference, an isolated "after an hour" is
// ambiguous. Keep it pending. "Within an hour" needs an explicit "from now".
const deliveryInterval = String.raw`(?:شوي[ةه]?|(?:نصف|نص)\s+ساع[ةه]|دقيق(?:[ةه]|تين)|ساع(?:[ةه]|تين)|[0-9٠-٩۰-۹]{1,3}\s+(?:دقيق[ةه]|دقائق|دقايق|ساع[ةه]|ساعات))`;
const fromNow = String.raw`من\s+(?:ال[اآ]ن|هسه|هلا)`;
const ambiguousDeliveryTime = String.raw`(?:بعد\s+${deliveryInterval}(?:\s+${fromNow})?|خلال\s+${deliveryInterval}\s+${fromNow})`;
// A completed delivery can report an elapsed interval. Keep only the
// exact attached title; do not fall back to another report or a longer title.
const elapsedDeliveryTime = String.raw`(?:(?:قبل|من)\s+${deliveryInterval}|(?:بعد|خلال)\s+${deliveryInterval}\s+من\s+(?:استلام|تسلم)(?:ها|ه))`;
const relativeDeliveryTiming = new RegExp(String.raw`^(?:(?<subject>${namedDeliverySubject})\s+)?(?:(?<unconfirmed>${ambiguousDeliveryTime})|${elapsedDeliveryTime})[.،,؛;!]*$`, 'u');
function relativeTimedDelivery(normalized, report = passiveDeliveryLead.exec(normalized) ?? formalDeliveryLead.exec(normalized)) {
  if (!report) return null;
  const timing = relativeDeliveryTiming.exec(normalized.slice(report[0].length).trim());
  if (!timing) return null;
  const leading = report.groups?.leadingSubject;
  const trailing = timing.groups.subject;
  const competingSubjects = leading != null && trailing != null;
  return { subject: competingSubjects ? undefined : leading ?? trailing, competingSubjects,
    unconfirmed: timing.groups.unconfirmed != null };
}
function passiveDeliveryHasFutureTiming(normalized) {
  const report = passiveDeliveryLead.exec(normalized) ?? formalDeliveryLead.exec(normalized);
  if (!report) return false;
  const clause = normalized.slice(report[0].length).split(/[.،,؛;!]/u, 1)[0].trim();
  return passiveFutureTiming.test(clause) || relativeTimedDelivery(normalized, report)?.unconfirmed === true;
}
const findReportedDelivery = normalized =>
  passiveDeliveryLead.exec(normalized) ?? joinedCompletion.exec(normalized) ?? completionReport.exec(normalized);
// Strip a courtesy only when the remaining text starts with an explicit
// completed-delivery form, not a request, future plan, or generic opener.
function stripPoliteDelivery(normalized) {
  if (!politeRequest.test(normalized)) return normalized;
  const body = normalized.replace(politeRequest, '');
  return findReportedDelivery(body)?.index === 0 ? body : normalized;
}
const deliveryReplyLead = new RegExp(String.raw`^(?:(?:ما|لم|(?:لسه|لسا|لسى) ما)\s+)?(?:تم|يتم|رفعتش|${deliveredVerb}|${resendPhrase})(?=$|[\s.!،])`, 'u');
const startsWithDeliveryReply = normalized =>
  deliveryReplyLead.test(normalized) || joinedCompletion.test(normalized) || passiveDeliveryLead.test(normalized);
const leadingConjunction = String.raw`(?:[وف]\s*)?`;
// Only a leading denial decides the reply. «رفعت التقرير ولم أرفع العرض»
// still affirms the first delivery; «وما رفعت التقرير» does not.
const negativeDeliveryLead = new RegExp(String.raw`^(?:(?:تمام|حاضر)(?:\s*[،,:]\s*|\s+))?${leadingConjunction}(?:(?:ما|لا)\s+(?:${deliveredVerb}|${resendPhrase}|${passiveDeliveryVerb})|(?:لم|لن)\s+(?:[اأإآ](?:رسل|بع[تث]|رفع|سلم|نجز)${deliveryObject}|[اأإ](?:عد|عيد)\s+${repeatDelivery}))(?=$|[^\p{L}\p{M}\p{N}_])`, 'u');
const startsWithNegatedDelivery = normalized => negativeDeliveryLead.test(normalized);
const cannotOpenAttachment = String.raw`(?:(?:ما|لا)\s+(?:ب?يفتحش?|ب?يشتغلش?|يعمل)|مش\s+(?:راضي\s+يفتح|شغال)|ب?يفتحش)`;
// A recipient-side qualifier does not change the fault, but a sender-only
// observation or a longer ambiguous continuation is not the same evidence.
const recipientAccessScope = String.raw`\s+(?:عند|لدى)\s+المستلمين`;
const accessPermission = String.raw`صلاحية(?:\s+(?:ال)?(?:دخول|وصول))?`;
const missingAttachmentPermission = String.raw`(?:بده|يحتاج|يتطلب|يطلب|بيطلب|بطلب)\s+(?:${accessPermission}|[اإ]ذن\s+الوصول)`;
// Fold case for these exact ASCII screen strings, not the surrounding reply.
const englishPermissionScreens = ['access denied', 'you need access', 'request access',
  'you do not have permission', "you don't have permission", 'you don’t have permission']
  .map(prompt => prompt.replace(/[a-z]/gu, letter => `[${letter}${letter.toUpperCase()}]`)).join('|');
const arabicPermissionRequest = String.raw`(?:طلب\s+(?:وصول|الوصول|[اإ]ذن\s+الوصول)|[اأ]طلب\s+(?:الوصول|[اإ]ذن\s+الوصول))`;
const arabicPermissionDenied = String.raw`(?:الوصول\s+مرفوض|ما\s+عندك\s+${accessPermission}|تحتاج\s+(?:[اإ]لى\s+)?[اإ]ذن\s+الوصول|ليس\s+لديك\s+[اإ]ذن\s+الوصول)`;
const permissionScreenText = String.raw`(?:${arabicPermissionRequest}|${arabicPermissionDenied}|${englishPermissionScreens})`;
// Only the complete known screen text can be wrapped in a matching pair.
const quotedPermissionScreen = String.raw`\s*${permissionScreenText}\s*`;
const permissionAppearanceLead = String.raw`(?:بيطلع|بطلع|بيظهر|يظهر)(?:\s*:\s*|\s+)`;
const permissionQuotePairs = [['"', '"'], ['«', '»'], ['“', '”']];
const quotedPermissionAlternatives = permissionQuotePairs.map(([open, close]) => open + quotedPermissionScreen + close).join('|');
const attachmentPermissionPrompt = String.raw`${permissionAppearanceLead}(?:${permissionScreenText}|${quotedPermissionAlternatives})`;
const punctuatedPermissionScreens = permissionQuotePairs.map(([open, close]) =>
  new RegExp(String.raw`(^|[^\p{L}\p{M}\p{N}_])(${permissionAppearanceLead}${open}\s*${permissionScreenText})[.!](\s*${close})`, 'gu'));
function normalizePermissionScreenPunctuation(words) {
  // Only skip one terminal mark inside an exact, matched access-screen quote.
  if (!/[.!]\s*["»”]/u.test(words)) return words;
  return punctuatedPermissionScreens.reduce((copy, pattern) => copy.replace(pattern, '$1$2$3'), words);
}
const linkNoun = String.raw`(?:رابط|لينك)`;
const definiteLink = String.raw`ال${linkNoun}`;
const linkExpiry = String.raw`(?:منتهي(?:\s+الصلاحية)?|انتهت\s+صلاحيته)`;
const brokenOrDeletedLink = String.raw`(?:مكسور|محذوف|انحذف|اتحذف|تم\s+حذفه)`;
const attachmentFault = String.raw`(?:${cannotOpenAttachment}|خربان|معطل|تالف|مقفول|${linkExpiry}|${missingAttachmentPermission}|${attachmentPermissionPrompt})`;
const recipientPermissionDenial = String.raw`(?:ما\s+عند\s+المستلمين|المستلمين\s+ما\s+عندهم)\s+${accessPermission}`;
const attachmentAccessIssue = String.raw`(?:${attachmentFault}(?:${recipientAccessScope})?|غير\s+متاح${recipientAccessScope}|${recipientPermissionDenial})`;
const sentAttachmentReference = String.raw`(?:اللي|الذي)\s+(?:بعثته|[اأإ]رسلته|رفعته)`;
const ordinalVideo = String.raw`الفيديو\s+(?:ال[اأ]ول|الثاني)`;
const linkOwner = String.raw`(?:${namedDeliverySubject}|${ordinalVideo})`;
const namedAttachmentObject = String.raw`(?:${linkNoun}|ملف)\s+${linkOwner}`;
const attachmentReferenceTail = String.raw`(?:\s+${sentAttachmentReference})?\s*(?:[,،]\s*|\s+)`;
const attachmentReference = String.raw`(?:${definiteLink}|الملف|${namedAttachmentObject})${attachmentReferenceTail}`;
const linkReference = String.raw`(?:${definiteLink}|${linkNoun}\s+${linkOwner})${attachmentReferenceTail}`;
const standaloneAccessReport = new RegExp(String.raw`^${leadingConjunction}(?:${attachmentReference}${attachmentAccessIssue}|${linkReference}${brokenOrDeletedLink})(?=$|[.!،,؛;؟?])`, 'u');
// Expose only the exact title of a standalone access fault for routing.
const namedReportAccessFault = new RegExp(String.raw`^${leadingConjunction}(?:${linkNoun}|ملف)\s+(${namedReportTitle})${attachmentReferenceTail}${attachmentAccessIssue}(?=$|[.!،,؛;؟?])`, 'u');
const namedReportWithAccessFault = words => namedReportAccessFault.exec(normalizePermissionScreenPunctuation(words))?.[1];
const restoredAccess = String.raw`${attachmentReference}(?:(?:صار|[اأ]صبح)\s+(?:يفتح|بيفتح|شغال|متاح)|اشتغل|عاد\s+يعمل)`;
const standaloneAccessRepair = new RegExp(String.raw`^${leadingConjunction}${restoredAccess}[.!؟?]*$`, 'u');
const permissionUpdateAction = String.raw`(?:عدلت|فعلت|فتحت|رجعت|تم\s+تعديل)\s+`;
const permissionUpdateTarget = String.raw`(?:(?:(?:[اإ]لى\s+)?ال|لل)(?:رابط|ملف)|(?:(?:[اإ]لى\s+)|ل)?${namedAttachmentObject})`;
const permissionUpdateObject = String.raw`صلاحي[ةه](?:\s+(?:الوصول|الدخول))?\s+${permissionUpdateTarget}(?:\s+(?:${sentAttachmentReference}|للمستلمين))?`;
const standalonePermissionUpdate = new RegExp(String.raw`^${leadingConjunction}${permissionUpdateAction}${permissionUpdateObject}[.!؟?]*$`, 'u');
// Bare «بعدين/بعدها/ثم» can start the next clause, but only after the
// exact permission update or restored-access phrase at the start.
const accessSequence = String.raw`(?:(?:ثم|بعدين|بعدها)\s+)`;
const accessThen = new RegExp(String.raw`^${leadingConjunction}(?:${permissionUpdateAction}(?:${permissionUpdateObject}|الصلاحي[ةه])|${restoredAccess})(?:(?:\s*[،,؛;.]\s*${leadingConjunction}|\s+[وف]\s*)${accessSequence}?|\s+${accessSequence})(.+)$`, 'u');
// Completeness can qualify a supported named report, but is not part of
// its title. Extra text (including an exception or a wrong link) is not evidence.
const explicitReplacementDelivery = new RegExp(String.raw`^${completionPhrase}\s+(?:(${namedReportTitle})\s+(?:كاملا?|بالكامل)|(${namedDeliverySubject}|${ordinalVideo}))[.!]*$`, 'u');
const accessUpdateTail = normalized => accessThen.exec(normalized)?.[1].trim();
function replacementAfterAccess(tail) {
  const delivery = explicitReplacementDelivery.exec(tail);
  return delivery?.[1] ?? delivery?.[2];
}
function deliveryAfterAccessUpdate(normalized) {
  const tail = accessUpdateTail(normalized);
  if (!tail) return null;
  // Only a complete, adjacent resend of the named file counts here.
  return replacementAfterAccess(tail) != null ? 'done' : 'followup';
}
function accessUpdateDeliverySubject(normalized) {
  const tail = accessUpdateTail(normalized);
  return tail ? replacementAfterAccess(tail) : undefined;
}
// Anchor the separator to an exact opening link problem. A bare
// «بعدين» elsewhere in a delivery is not necessarily a correction.
const linkProblemNotice = new RegExp(String.raw`^(?:و?(?:بس|لكن)\s+|${leadingConjunction})(?:${definiteLink}|${linkNoun}\s+(${linkOwner}))(?:\s+${sentAttachmentReference})?\s+(?:${linkExpiry}|${brokenOrDeletedLink})(?:(?:\s*[،,؛;.!]+\s*|\s+)((?:و\s*)?(?:بعدين|بعدها|ثم)\s+\S.*))?\s*[.،,؛;!]*$`, 'u');
function parseLinkProblemNotice(words) {
  const match = linkProblemNotice.exec(words);
  return match == null ? null : { subject: match[1], correction: match[2] };
}
function parseLinkIssueContinuation(words) {
  const notice = parseLinkProblemNotice(words);
  return notice?.correction == null ? null : notice;
}
// These exact opening statuses describe the named file, rather than a
// later unrelated delivery. Avoid treating other occurrences as instructions.
const attachmentNotReceived = String.raw`(?:ما\s+(?:وصلش?|انبعتش?|انرفعش?|ترفعش?)|لم\s+(?:يصل|يرفع|يتم\s+رفعه))(?:\s+للمستلمين)?`;
const attachmentUploadFailure = String.raw`(?:فشل|انقطع|توقف|وقف)`;
const attachmentTransferNoun = String.raw`(?:رفع|تحميل|[اأإ]رسال)`;
const reportedAttachmentProblem = String.raw`(?:${attachmentNotReceived}|${attachmentUploadFailure}\s+${attachmentTransferNoun}ه|(?:(?:طلع|كان)\s+)?(?:فاضي|فارغ)ا?|(?:ناقص|مفقود)|(?:(?:لسه|لسا|لسى)\s+)?(?:(?:قيد|جار(?:ي)?)\s+(?:الرفع|التحميل|ال[اأإ]رسال|رفعه|تحميله|[اأإ]رساله)|عم\s+(?:ينرفع|ينبعت|ينرسل)))`;
const reportAttachmentObject = String.raw`(?:(?:(ملف|مرفق)\s+)?(${namedReportTitle})|الملف|المرفق|التقرير)`;
const reportAttachmentSequel = String.raw`(?:(?:\s*[،,؛;.!]+\s*|\s+)((?:و\s*)?(?:بعدين|بعدها|ثم)\s+\S.*))?\s*[.،,؛;!]*$`;
const reportAttachmentNotice = new RegExp(String.raw`^${leadingConjunction}${reportAttachmentObject}\s+${reportedAttachmentProblem}${reportAttachmentSequel}`, 'u');
const reportTransferFailure = new RegExp(String.raw`^${leadingConjunction}${attachmentUploadFailure}\s+${attachmentTransferNoun}\s+${reportAttachmentObject}${reportAttachmentSequel}`, 'u');
function parseReportAttachmentNotice(words) {
  const match = reportAttachmentNotice.exec(words) ?? reportTransferFailure.exec(words);
  return match == null ? null : { artifact: match[1], subject: match[2], correction: match[3] };
}
const startsWithAccessFailure = normalized => standaloneAccessReport.test(normalizePermissionScreenPunctuation(normalized)) ||
  parseLinkIssueContinuation(normalized) != null;
// A report about access (even a repair) is not a new delivery.
const isAttachmentAccessFollowup = normalized =>
  startsWithAccessFailure(normalized) || standalonePermissionUpdate.test(normalized) || standaloneAccessRepair.test(normalized);
// Skip the subject, auxiliary and emphasis in phrases such as «لو كنت فعلاً قد بعثت».
// The completion still has to start immediately after this conditional lead.
const conditionalLead = new RegExp(String.raw`^(?:(?:تمام|حاضر)(?:\s*[،,:]\s*|\s+))?${leadingConjunction}(?:[اإ]ذا|لو|في حال)\s+(?:(?:[أإا]نا|[أإا]نت|[أإا]حنا)\s+)?(?:(?:كنت|كان|كانت|كنا)\s+)?(?:(?:قد(?:\s+فعلا)?|فعلا(?:\s+قد)?)\s+)?`, 'u');
const hopePhrases = String.raw`[اإ]ن\s*شاء\s+الله|[اإ]نشالله|يا\s*رب|[اأ]تمنى`;
const uncertainPhrases = String.raw`${hopePhrases}|يمكن|ممكن|غالبا|على ال[أا]غلب|بظن|[أا]ظن|بعتقد|[أا]عتقد|كنت\s+(?:مفكر|فاكر|معتقد|حاسب)ة?|حسبت|فكرت|ظنيت|ظننت|ليتني|(?:يا\s*)?ريتني`;
const uncertainLead = new RegExp(String.raw`^(?:(?:تمام|حاضر|معلش|عفوا)(?:\s*[،,:]\s*|\s+))?${leadingConjunction}(?:[أا]نا\s+)?(?:${uncertainPhrases})(?:\s*[:،,]\s*|\s+)(?:(?:[أإا]ن(?:ني|ي|ك|ه|ها)?|[تي]كون)\s+)*(?:قد\s+)?`, 'u');

const plannedDelivery = new RegExp(String.raw`^(?:(?:تمام|حاضر|[إا]ن شاء الله)(?:\s*[،,:]\s*|\s+))?${leadingConjunction}(?:[أا]نا\s+)?(?:(?:رح|راح|سوف)\s+|س)(?:[أا](?:رسل|بع[تث]|رفع|سلم|نجز)(?:ها?|هم|لكم?)?|[أا]عيد\s+${repeatDelivery})(?=$|[^\p{L}])`, 'u');
const explicitFuture = String.raw`(?:(?:رح|راح|سوف)\s+|س)`;
const plannedPassiveDelivery = new RegExp(String.raw`^${leadingConjunction}(?:(?:${namedDeliverySubject}\s+)?${explicitFuture}[يت](?:نبعت|تبعت|نرفع|ترفع|نسلم|تسلم)|${namedDeliverySubject}\s+${explicitFuture}[يت]رفع)(?=$|[^\p{L}\p{M}\p{N}_])`, 'u');
// Palestinian first-person promises can omit «رح». Require both a
// named deliverable and an explicit future cue; a bare verb is ambiguous.
const colloquialDeliveryVerb = String.raw`(?:ببع[تث](?:لكم?)?|برفع(?:لكم?)?|بسلم(?:لكم?)?|برسل(?:لكم?)?)`;
const colloquialDeliveryObject = String.raw`(?:${namedDeliverySubject}|العرض|المحاضر[ةه]|الملخص)`;
const colloquialDeliveryTime = String.raw`(?:بكرا|بكرة|غدا?|بعدين|لاحقا?|(?:يوم\s+)?(?:ال[أا]حد|الاثنين|الثلاثاء|ال[أا]ربعاء|الخميس|الجمع[ةه]|السبت))`;
const colloquialDeliveryLead = String.raw`^(?:(?:تمام|حاضر)(?:\s*[،,:]\s*|\s+))?${leadingConjunction}(?:[أا]نا\s+)?`;
const datedColloquialDelivery = new RegExp(String.raw`${colloquialDeliveryLead}(?:${colloquialDeliveryVerb}\s+(?<beforeTime>${colloquialDeliveryObject})\s+${colloquialDeliveryTime}|${colloquialDeliveryTime}\s+${colloquialDeliveryVerb}\s+(?<afterTime>${colloquialDeliveryObject}))(?![\p{L}\p{M}\p{N}_])`, 'u');
const ongoingColloquialDelivery = new RegExp(String.raw`${colloquialDeliveryLead}(?:لسه|لسا|لسى)\s+${colloquialDeliveryVerb}\s+(?<ongoing>${colloquialDeliveryObject})(?![\p{L}\p{M}\p{N}_])`, 'u');
// For custom titles, require a complete, single-clause first-person
// promise. Match full words, not a prefix of a known report name.
const reportTitleWords = String.raw`(?:ال)?تقرير[ \t]+[\p{L}\p{M}\p{N}]+(?:[ \t]+[\p{L}\p{M}\p{N}]+){0,7}`;
const reportPromiseEnd = String.raw`[ \t.،,؛;!]*$`;
const customPromiseBeforeTime = new RegExp(String.raw`${colloquialDeliveryLead}${colloquialDeliveryVerb}[ \t]+(${reportTitleWords})[ \t]+${colloquialDeliveryTime}${reportPromiseEnd}`, 'u');
const customPromiseAfterTime = new RegExp(String.raw`${colloquialDeliveryLead}${colloquialDeliveryTime}[ \t]+${colloquialDeliveryVerb}[ \t]+(${reportTitleWords})${reportPromiseEnd}`, 'u');
const customOngoingPromise = new RegExp(String.raw`${colloquialDeliveryLead}(?:لسه|لسا|لسى)[ \t]+${colloquialDeliveryVerb}[ \t]+(${reportTitleWords})${reportPromiseEnd}`, 'u');
function customDatedPromise(words) {
  return customPromiseBeforeTime.exec(words) ?? customPromiseAfterTime.exec(words);
}
// Explicit future language establishes follow-up, not completion. Known
// report names can stand alone; custom titles need a clear timing suffix.
// Mixed or unclear subjects need manual selection, not a recency guess.
const explicitPromiseTiming = String.raw`(?:${colloquialDeliveryTime}|اليوم|الليل[ةه]|بعد\s+${deliveryInterval})`;
const explicitPromiseTail = new RegExp(String.raw`^(?:\s+${explicitPromiseTiming})?${reportPromiseEnd}`, 'u');
const promiseReportLead = /^تقرير(?=\s|$)/u;
const customExplicitTimedReport = new RegExp(String.raw`^(${reportTitleWords})\s+${explicitPromiseTiming}${reportPromiseEnd}`, 'u');
const promiseTitleHasAnotherClause = /(?:^|\s)(?:و?(?:ثم|بعدين|بعدها|بس|لكن)|[وف](?:ال)?تقرير|التقرير|تقرير)(?=\s|$)/u;
const promiseTitleHasTrailingTime = new RegExp(String.raw`\s+${explicitPromiseTiming}$`, 'u');
const promiseReportName = new RegExp(String.raw`^(${namedReportTitle})(?=$|[\s.،,؛;!])`, 'u');
const frontedPromiseReport = new RegExp(String.raw`^${leadingConjunction}(${namedReportTitle})(?=\s)`, 'u');
function explicitPromiseReport(normalized) {
  const words = normalized.replace(politeRequest, '');
  const promise = plannedDelivery.exec(words) ?? plannedPassiveDelivery.exec(words);
  if (!promise) return undefined;
  const rest = words.slice(promise[0].length);
  const fronted = frontedPromiseReport.exec(promise[0])?.[1];
  if (fronted) return explicitPromiseTail.test(rest) ? fronted : null;
  const object = rest.trimStart();
  if (!promiseReportLead.test(object)) return undefined;
  const report = promiseReportName.exec(object);
  if (report && explicitPromiseTail.test(object.slice(report[0].length))) return report[1];
  const customTitle = customExplicitTimedReport.exec(object)?.[1];
  if (!customTitle || promiseTitleHasAnotherClause.test(customTitle.replace(promiseReportLead, '').trim()) ||
      promiseTitleHasTrailingTime.test(customTitle)) return null;
  return customTitle;
}
const exactFollowupReport = new RegExp(String.raw`^${namedReportTitle}$`, 'u');
function colloquialFollowupReport(normalized) {
  const words = normalized.replace(politeRequest, '');
  const custom = !/[\r\n\u2028\u2029]/u.test(words) && (customDatedPromise(words) ?? customOngoingPromise.exec(words));
  if (custom) return custom[1];
  const match = datedColloquialDelivery.exec(words) ?? ongoingColloquialDelivery.exec(words);
  // Don't shorten a longer title or treat a second clause as part of the promise.
  if (!match || !/^[\s.،,؛;!]*$/u.test(words.slice(match[0].length))) return null;
  const subject = match.groups.beforeTime ?? match.groups.afterTime ?? match.groups.ongoing;
  return exactFollowupReport.test(subject) ? subject : null;
}
const startsWithPlannedDelivery = normalized => {
  const words = normalized.replace(politeRequest, '');
  return plannedDelivery.test(words) || plannedPassiveDelivery.test(words) || datedColloquialDelivery.test(words) ||
    (!/[\r\n\u2028\u2029]/u.test(words) && customDatedPromise(words) != null);
};
const deliveryNoun = String.raw`(?:[اأإآ]رسال|تسليم|رفع)`;
// A delivery noun can take a definite article or an attached pronoun, not both.
const inProgressNoun = String.raw`(?:جاري?|قيد)\s+(?:ال${deliveryNoun}|${deliveryNoun}(?:ها?|هما?|هن)?|[اإ]عاد[ةه]\s+${repeatDelivery})`;
const inProgressDelivery = new RegExp(String.raw`^(?:(?:تمام|حاضر)(?:\s*[،,:]\s*|\s+))?${leadingConjunction}(?:${inProgressNoun}|(?:[أا]نا\s+)?عم\s+(?:[أا]|ب[أا]?)(?:رسل|بع[تث]|رفع|سلم)(?:ها?|هم|هن|لكم?)?)(?=$|[^\p{L}])`, 'u');
const startsWithInProgressDelivery = normalized => {
  const words = normalized.replace(politeRequest, '');
  return inProgressDelivery.test(words) || ongoingColloquialDelivery.test(words) ||
    (!/[\r\n\u2028\u2029]/u.test(words) && customOngoingPromise.test(words));
};

// This is independent of punctuation so classification and reply outcome agree.
const startsWithQuestion = normalized => questionLead.test(normalized.replace(politeRequest, ''));

function completionAfterLead(normalized, pattern) {
  const lead = pattern.exec(normalized.replace(politeRequest, ''));
  if (lead == null) return false;
  const rest = lead.input.slice(lead[0].length);
  return passiveDeliveryLead.test(rest) || completionReport.exec(rest)?.index === 0;
}

// A condition or uncertainty about a later detail does not undo a prior assertion.
const startsWithConditionalCompletion = normalized => completionAfterLead(normalized, conditionalLead);
const startsWithUncertainCompletion = normalized => completionAfterLead(normalized, uncertainLead);

module.exports = { analysisText, messageBodyForIntent, stripOpeningGreeting, politeRequest, startsWithQuestion, completionReport, findReportedDelivery, stripPoliteDelivery,
  startsWithConditionalCompletion, startsWithUncertainCompletion, startsWithPlannedDelivery,
  startsWithInProgressDelivery, colloquialFollowupReport, explicitPromiseReport, startsWithDeliveryReply, startsWithNegatedDelivery, passiveDeliveryHasFutureTiming, relativeTimedDelivery,
  attachmentAccessIssue, definiteLink, linkNoun, linkExpiry, brokenOrDeletedLink, sentAttachmentReference, namedReportTitle, ordinalVideo,
  startsWithAccessFailure, isAttachmentAccessFollowup, namedReportWithAccessFault, parseLinkIssueContinuation, parseLinkProblemNotice, parseReportAttachmentNotice, attachmentNotReceived, attachmentUploadFailure, attachmentTransferNoun,
  deliveryAfterAccessUpdate, accessUpdateDeliverySubject, accessUpdateTail, normalizePermissionScreenPunctuation };
