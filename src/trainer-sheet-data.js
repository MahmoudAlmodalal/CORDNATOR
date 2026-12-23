'use strict';

const { createHash } = require('node:crypto');

const { sqlExactInstant, sqlDeadline } = require('./sql-timestamps');
const { confirmedLink } = require('./replies');
const { stripOpeningGreeting } = require('./arabic-message');
const { validCalendarMonth, calendarMidnight } = require('./dates');
const { planWeekDecisionKey, inspectPlanWeekDecision, activePlanWeekChoiceIds } = require('./plan-week-receipt');
const { kpiHoldKey, parseKpiHold, kpiHoldRecordStatus, activeKpiHoldReceipts } = require('./kpi-hold-receipt');

function messageInstant(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  const read = column => sqlExactInstant(prefix + column);
  return `COALESCE(${read('original_at')}, ${read('received_at')})`;
}

const planRequestInstant = `COALESCE(${sqlExactInstant('m.original_at')}, ${sqlExactInstant('m.received_at')})`;

const localDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem',
  year: 'numeric', month: '2-digit', day: '2-digit' });
const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function sheetText(value) {
  return String(value ?? '').normalize('NFKC').replace(/[\u064b-\u065f\u0670ـ]/gu, '')
    .replace(/[أإآٱ]/gu, 'ا').replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15))
    .replace(/\s+/gu, ' ').trim();
}

const weekWords = ['الاول', 'الثاني', 'الثالث', 'الرابع'];
const weekLabelWord = String.raw`(?:ل?لاسبوع|الاسبوع)`;
const weekLabel = weekLabelWord + String.raw`\s+`;
const weekPhrase = weekLabel + String.raw`(الاول|الثاني|الثالث|الرابع|[1-4])`;
const weekReference = String.raw`(?:^|\s)` + weekPhrase;
const weekPattern = new RegExp(weekReference + String.raw`(?=$|[\s،:])`, 'u');
const monthWord = /(?:^|[\s،,])شهر(?=$|[\s،,:])/u;
// NFKC folds a nonbreaking hyphen to U+2010. Also accept the en dash copied from reports.
const kpiWeek = weekLabelWord + String.raw`(?:\s*:\s*|\s+)(?<week>${weekWords.join('|')}|[1-4])`;
const kpiMonth = String.raw`شهر(?:\s*:\s*|\s+)(?<year>\d{4})[-\u2010\u2013](?<month>\d{2})`;
const periodSeparator = String.raw`(?:\s*[,،]\s*|\s+)`;
const weekThenMonth = new RegExp(String.raw`^(?<name>.+?)\s+${kpiWeek}${periodSeparator}(?:من\s+)?${kpiMonth}$`, 'u');
const monthThenWeek = new RegExp(String.raw`^(?<name>.+?)\s+${kpiMonth}${periodSeparator}${kpiWeek}$`, 'u');
const exactKpiPeriod = value => (weekThenMonth.exec(value) ?? monthThenWeek.exec(value))?.groups;
const colonWeekOnly = new RegExp(String.raw`^(?<name>.+?)\s+${weekLabelWord}\s*:\s*(?<week>${weekWords.join('|')}|[1-4])$`, 'u');
const weekNumber = value => Number(value) || weekWords.indexOf(value) + 1;

function sheetWeek(text) {
  return weekNumber(sheetText(text).match(weekPattern)?.[1]);
}

// Plan text is often punctuated prose. A separator followed immediately by
// another digit is not a week boundary (e.g. a decimal or a clock).
const planWeekToken = '(الاول|الثاني|الثالث|الرابع|الخامس|[0-9]{1,2})';
const planWeekLabel = weekLabelWord + String.raw`(?:\s*:\s*|\s+)`;
const planWeekMentions = new RegExp(String.raw`(?:^|[\s(«"“])` + planWeekLabel + planWeekToken +
  String.raw`(?!\s*[:.٫]\s*\d)(?=$|[\s)»"”]|[،,:؛;.!؟?](?!\d))`, 'gu');
// A shortened alternative must end its clause: a page count, decimal, or
// clock following the explicit week is not itself a second week.
const shortWeekEnd = planWeekToken + String.raw`(?=\s*(?:$|[)»"”]|[،,؛;.!؟?](?!\s*\d)))`;
const shortWeekAlternative = new RegExp(String.raw`[\s،,)»"”]*او\s+[\s(«"“]*` + shortWeekEnd, 'uy');
const shortWeekRange = new RegExp(String.raw`\s+ال[ىي]\s+` + shortWeekEnd, 'uy');

const unsupportedPlanWeek = week => week < 1 || week > 4;
const planWeekProblem = alternate => unsupportedPlanWeek(alternate) ? 'unsupported' : null;

function planWeek(text) {
  const normalized = sheetText(text);
  let week = 0, previous = null;
  for (const match of normalized.matchAll(planWeekMentions)) {
    const current = weekNumber(match[1]);
    if (!week && unsupportedPlanWeek(current)) return 'unsupported';
    const between = previous ? normalized.slice(previous.end, match.index).replace(/[()«»"“”]/gu, '') : '';
    if (previous && previous.week !== current && (
      /^[\s،,]*او\s*$/u.test(between) || (previous.rangeStart && /^\s+ال[ىي]\s*$/u.test(between))
    )) return planWeekProblem(current);
    const end = match.index + match[0].length;
    shortWeekAlternative.lastIndex = end;
    const alternative = shortWeekAlternative.exec(normalized);
    const alternateWeek = alternative && weekNumber(alternative[1]);
    if (alternateWeek !== null && alternateWeek !== current) return planWeekProblem(alternateWeek);
    // A range after an already named plan week may just describe reference material.
    const rangeStart = !week && /(?:^|[\s(«"“])من[\s(«"“]*$/u.test(normalized.slice(0, match.index));
    if (rangeStart) {
      shortWeekRange.lastIndex = end;
      const rangeEnd = shortWeekRange.exec(normalized);
      const endWeek = rangeEnd && weekNumber(rangeEnd[1]);
      if (endWeek !== null && endWeek !== current) return planWeekProblem(endWeek);
    }
    week ||= current;
    previous = { week: current, end, rangeStart };
  }
  return week;
}

const kpiLabels = [
  'الالتزام بالخطة ومواعيد تسليم المحاضرات', 'التعديل على ملاحظات الفيديو', 'جودة الشرح',
  'جودة التلاخيص', 'خطة الأسبوع من خطة النشر', 'متابعة الأفكار الإبداعية',
  'مشرف الإنتاجية', 'مشرف ضبط الجودة', 'مشرف التسويق الأكاديمي والنمو',
];
const kpiCriteria = kpiLabels.map(sheetText);
const supervisorPrefix = 'الالتزام بالتوجيهات والسلوك المهني مع ';
const criterionNames = new Map(kpiCriteria.map((name, index) => [name, index]));
// Accept the template's full labels as well as the short names used in chat.
// Keep the match exact so a similar phrase cannot write to the wrong KPI.
const fullCriteria = [
  kpiCriteria[0], 'التعديل على ملاحظات الفيديو والتلاخيص ومحتوى المراجعة',
  'جودة الشرح، بما فيها الصوت والفيديو وأسلوب التدريب وتوصيل المعلومة',
  'جودة التلاخيص وملحقات المراجعة عند وجودها', 'الالتزام بخطة الأسبوع من خطة النشر',
  'متابعة الأفكار الإبداعية المعتمدة', ...kpiCriteria.slice(6).map(name => supervisorPrefix + name),
];
fullCriteria.forEach((label, index) => criterionNames.set(sheetText(label), index));

const kpiAmount = String.raw`([-−]?\d{1,9}(?:[.,٫]\d+)?)`;
// Accept only the directional marks that may accompany a copied score,
// not format controls inside a number, the criterion, or the month.
const kpiScoreSpacing = String.raw`[\s\u061c\u200e\u200f]*`;
const kpiScoreEnd = String.raw`${kpiScoreSpacing}(?:[.۔]${kpiScoreSpacing})?$`;
const trailingPercentScore = new RegExp(String.raw`^(?:تقييم|KPI)\s+(.+?)\s*[:=]?${kpiScoreSpacing}${kpiAmount}${kpiScoreSpacing}[%٪]${kpiScoreEnd}`, 'iu');
// Some RTL editors put the Arabic percent sign first. Require an explicit score delimiter.
const leadingPercentScore = new RegExp(String.raw`^(?:تقييم|KPI)\s+(.+?[^\s:=])\s*[:=]${kpiScoreSpacing}٪${kpiScoreSpacing}${kpiAmount}${kpiScoreEnd}`, 'iu');

// A complete score may use the spoken delimiter “بنسبة” instead of a colon.
const phrasedPercentScore = new RegExp(String.raw`^(?:تقييم|KPI)\s+(.+?[^\s:=])\s+بنسبة\s+${kpiScoreSpacing}${kpiAmount}${kpiScoreSpacing}[%٪]${kpiScoreEnd}`, 'iu');

const phrasedLeadingPercentScore = new RegExp(String.raw`^(?:تقييم|KPI)\s+(.+?[^\s:=])\s+بنسبة\s+${kpiScoreSpacing}٪${kpiScoreSpacing}${kpiAmount}${kpiScoreEnd}`, 'iu');
const scoreBeforePercentagePhrase = title => trailingPercentScore.exec(title) ?? leadingPercentScore.exec(title);
const kpiScoreMatch = title => phrasedPercentScore.exec(title) ?? phrasedLeadingPercentScore.exec(title)
  ?? scoreBeforePercentagePhrase(title);

const commentLabel = /^(خطة|ملاحظة)\s+(.+)$/u;
const unfinishedCommentLabel = new RegExp(String.raw`(?:^|[\s،,])(?:شهر|${weekLabelWord})$`, 'u');

function splitKpiComment(line) {
  let first = null, separators = 0;
  // The week and month labels can each contain one colon. Advance
  // only to a boundary that completes a recognized heading.
  for (const delimiter of line.matchAll(/[:：]/gu)) {
    if (++separators > 3) break;
    const label = sheetText(line.slice(0, delimiter.index)).match(commentLabel);
    if (!label) break;
    const result = { kind: label[1], reference: label[2], body: line.slice(delimiter.index + 1) };
    first ??= result;
    if (exactKpiPeriod(result.reference)) return result;
    const implicit = colonWeekOnly.exec(result.reference)?.groups;
    // Keep “2:30” (including a clock before an explicit month) out
    // of the implicit-week syntax. Ordinary prose remains untouched.
    const bodyLabel = sheetText(result.body);
    const looksLikeClock = /^\d{2}(?!\d)/u.test(bodyLabel) &&
      (!/^\s/u.test(result.body) || /^\d{2}(?:\s*(?:[:：]|$)|\s+شهر(?=$|[\s:،,]))/u.test(bodyLabel));
    if (implicit && criterionNames.has(implicit.name) && !looksLikeClock) return result;
    if (!unfinishedCommentLabel.test(result.reference)) break;
  }
  return first;
}

function readKpi(text, eligibilityOnly = false, targetMonths = null, includeImplicit = false) {
  const input = stripOpeningGreeting(text).trim();
  const newline = input.indexOf('\n');
  const firstLine = newline < 0 ? input : input.slice(0, input[newline - 1] === '\r' ? newline - 1 : newline);
  const title = sheetText(firstLine);
  const score = kpiScoreMatch(title);
  // Only the heading is normalized; preserve the original comment body.
  const comment = score ? null : splitKpiComment(firstLine);
  const reference = score?.[1] ?? comment?.reference;
  if (!reference) return null;
  const normalized = sheetText(reference);
  const explicit = monthWord.test(normalized);
  const selected = explicit ? exactKpiPeriod(normalized.replace(/\s*[:=]$/u, '')) : null;
  const month = selected ? selected.year + '-' + selected.month : null;
  // An explicit period must be unambiguous; never fall back to the message date.
  if (explicit && (!selected || !validCalendarMonth(month) ||
      monthWord.test(selected.name) || weekPattern.test(selected.name))) return { invalidKpiPeriod: true };
  if (eligibilityOnly && !selected && !includeImplicit) return null;
  // An explicit month never falls back to the saved timestamp. Out-of-scope
  // notes cannot contribute to these workbooks, even with an unreadable date.
  if (selected && targetMonths && !targetMonths.has(month)) return null;
  const implicit = !explicit ? colonWeekOnly.exec(normalized.replace(/\s*[:=]$/u, ''))?.groups : null;
  const name = selected?.name ?? implicit?.name ?? normalized.replace(weekPattern, '').trim().replace(/\s*[:=]$/u, '');
  const criterion = criterionNames.get(name);
  if (criterion == null) return null;
  const entry = selected ? { criterion, week: weekNumber(selected.week), month }
    : { criterion, week: implicit ? weekNumber(implicit.week) : sheetWeek(reference) };
  if (score) {
    const value = Number(score[2].replace(/[,٫]/u, '.').replace('−', '-'));
    if (value < 0 || value > 100) return { invalidKpiScore: true };
    if (eligibilityOnly) return { entry };
    const notes = newline < 0 ? '' : input.slice(newline + 1).replace(/\r\n/gu, '\n').trim();
    return { entry: { ...entry, score: value / 100, ...(notes ? { notes } : {}) } };
  }
  // The status report counts only valid comments; do not rebuild their text.
  if (eligibilityOnly) return /\S/u.test(comment.body) || (newline >= 0 && /\S/u.test(input.slice(newline + 1)))
    ? { entry } : null;
  const body = (newline < 0 ? comment.body
    : comment.body + '\n' + input.slice(newline + 1).replace(/\r\n/gu, '\n')).trim();
  return body ? { entry: { ...entry, [comment.kind === 'خطة' ? 'plan' : 'notes']: body } } : null;
}

const inspectKpi = text => readKpi(text);
const kpiEntry = text => inspectKpi(text)?.entry ?? null;
const explicitKpiMonth = text => readKpi(text, true)?.entry?.month;

function recognizedScoreDeclaration(line, match = kpiScoreMatch) {
  const score = match(sheetText(line));
  if (!score) return false;
  const reference = sheetText(score[1]).replace(/\s*[:=]$/u, '');
  // This is only an intake guard, not permission to write. An exact
  // criterion with an impossible month or score is still a declaration.
  const name = monthWord.test(reference) ? exactKpiPeriod(reference)?.name
    : colonWeekOnly.exec(reference)?.groups?.name ?? reference.replace(weekPattern, '').trim();
  return criterionNames.has(name);
}

// Intake cannot send two independent ratings to one cell or treat one as prose.
// Leave existing recorded notes and their sync behavior unchanged.
const withoutKpiListMarker = line => line.replace(/^[0-9٠-٩۰-۹]{1,3}[.)][^\S\r\n]+/u, '');

function hasNumberedKpiHeading(text) {
  const [first] = stripOpeningGreeting(text).trim().split(/\r?\n/u, 1);
  const declaration = withoutKpiListMarker(first);
  return declaration !== first && kpiEntry(declaration)?.score != null;
}

function* groupedKpiScoreLines(text, recoverUnclosedFence = true, recognizes = recognizedScoreDeclaration) {
  const lines = stripOpeningGreeting(text).trim().split(/\r?\n/u);
  if (lines.length < 2) return;
  const first = withoutKpiListMarker(lines[0]);
  // A numbered first score can anchor a bundle, but only a second score
  // makes it actionable. The regular sync parser never strips numbering.
  if (!readKpi(text, true, null, true)?.entry && (first === lines[0] || kpiEntry(first)?.score == null)) return;
  if (recognizes(first)) yield first;
  let possibleQuote = null, seekFence = true;
  const marker = /^(`{3,}|~{3,})(.*)$/u;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const match = marker.exec(trimmed);
    if (match) {
      if (possibleQuote) yield* possibleQuote;
      possibleQuote = null;
      if (!seekFence) continue;
      const open = match[1];
      let end = i + 1;
      for (; end < lines.length; end++) {
        const close = marker.exec(lines[end].trim());
        if (close && !close[2] && close[1][0] === open[0] && close[1].length >= open.length) break;
      }
      if (end < lines.length) i = end;
      // A dangling opener is not an example. Review the tail as ordinary
      // text, ignoring fence markers; don't repeatedly search that suffix.
      else if (!recoverUnclosedFence) return;
      else seekFence = false;
      continue;
    }
    // Only paired, standalone guillemets delimit a quoted example. Buffer
    // declarations until closing; a lone opening quote cannot suppress a score.
    if (trimmed === '«') {
      if (possibleQuote) yield* possibleQuote;
      possibleQuote = [];
    } else if (trimmed === '»') {
      possibleQuote = null;
    } else {
      // Numbering on a later heading does not turn a second rating into prose.
      // Strip only an ordered-list marker for detection, never in the archive.
      const declaration = withoutKpiListMarker(trimmed);
      if (!recognizes(declaration)) continue;
      if (possibleQuote) possibleQuote.push(declaration);
      else yield declaration;
    }
  }
  if (possibleQuote) yield* possibleQuote;
}

function hasMultipleKpiScores(text) {
  let scores = 0;
  for (const _line of groupedKpiScoreLines(text)) if (++scores >= 2) return true;
  return false;
}

function hasLegacyFenceHiddenKpi(text) {
  if (!hasMultipleKpiScores(text)) return false;
  let oldCount = 0;
  for (const _line of groupedKpiScoreLines(text, false)) if (++oldCount >= 2) return false;
  return true;
}

function legacyRecordedKpiReason(text) {
  if (!kpiEntry(text)) return null;
  if (hasLegacyFenceHiddenKpi(text)) return 'fence';
  if (!sheetText(text).includes('بنسبة') || !hasMultipleKpiScores(text)) return null;
  const [first] = stripOpeningGreeting(text).trim().split(/\r?\n/u, 1);
  const recognizedBefore = line => recognizedScoreDeclaration(line, scoreBeforePercentagePhrase);
  // Limit review to notes whose first rating could have been synced already.
  // Ignore quoted examples and messages already recognized as groups before.
  if (!recognizedBefore(first)) return null;
  let oldCount = 0;
  for (const _line of groupedKpiScoreLines(text, true, recognizedBefore)) if (++oldCount >= 2) return null;
  return 'percentage_phrase';
}

function* legacyRecordedKpiRows(db, trainerId, after) {
  if (!trainerId) return;
  // Every recognized score needs a percent sign. Keep its NFKC variants in
  // the prefilter; decide the reason only after the shared text normalization.
  const rows = db.prepare(`SELECT id,original_text FROM messages
    WHERE trainer_id=? AND id>? AND type='note' AND review='recorded' AND draft IS NULL AND instr(original_text,char(10))>0
    AND original_text GLOB '*[%٪﹪％]*' ORDER BY id`).iterate(trainerId, after);
  for (const row of rows) {
    const reason = legacyRecordedKpiReason(row.original_text);
    if (reason) yield { id: row.id, reason };
  }
}

function inspectKpiGroup(text) {
  let scores = 0, invalidPeriod = false, invalidScore = false;
  for (const line of groupedKpiScoreLines(text)) {
    scores++;
    const result = readKpi(line, true, null, true);
    invalidPeriod ||= result?.invalidKpiPeriod === true;
    invalidScore ||= result?.invalidKpiScore === true;
  }
  return scores >= 2 ? { invalidPeriod, invalidScore } : null;
}

const groupedKpiCandidate = (prefix = 'm.') => `${prefix}type='note' AND ${prefix}review='pending'
  AND ${prefix}draft IS NULL AND ${prefix}task_id IS NULL AND instr(${prefix}original_text,char(10))>0`;

const groupedKpiAckPrefix = 'grouped_kpi_ack:';
const groupedKpiAckKey = id => groupedKpiAckPrefix + id;

function groupedKpiAckValue(message) {
  // Dismiss only this archive identity and trainer, not a revised note.
  return 'v1:' + createHash('sha256').update(JSON.stringify([
    message.id, message.message_key, message.trainer_id, message.original_text,
  ])).digest('hex');
}

function groupedKpiAcknowledged(db, message) {
  return db.prepare('SELECT value FROM settings WHERE key=?').get(groupedKpiAckKey(message.id))?.value
    === groupedKpiAckValue(message);
}

function invalidateGroupedKpiAcknowledgement(db, messageId) {
  db.prepare('DELETE FROM settings WHERE key=?').run(groupedKpiAckKey(messageId));
}

function setGroupedKpiAcknowledged(db, message, acknowledged) {
  if (message.type !== 'note' || message.review !== 'pending' || message.draft != null
      || message.task_id != null || !hasMultipleKpiScores(message.original_text)) return false;
  const key = groupedKpiAckKey(message.id);
  if (acknowledged) {
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, groupedKpiAckValue(message));
  } else {
    db.prepare('DELETE FROM settings WHERE key=? AND value=?').run(key, groupedKpiAckValue(message));
  }
  return true;
}

function* groupedKpiIds(db, after = 0, trainerId = null) {
  const query = db.prepare(`SELECT m.id,m.message_key,m.trainer_id,m.original_text,ack.value AS acknowledgement
    FROM messages m LEFT JOIN settings ack ON ack.key=? || m.id WHERE ${groupedKpiCandidate()}
    AND m.id>? ${trainerId == null ? '' : 'AND m.trainer_id=?'} ORDER BY m.id`);
  // Read only pending candidates; callers can stop once they have enough IDs.
  for (const row of query.iterate(groupedKpiAckPrefix, after, ...(trainerId == null ? [] : [trainerId]))) {
    if (row.acknowledgement && row.acknowledgement === groupedKpiAckValue(row)) continue;
    if (hasMultipleKpiScores(row.original_text)) yield row.id;
  }
}

function invalidGroupedKpiAcknowledgementCount(db) {
  let count = 0;
  const read = db.prepare('SELECT id,message_key,trainer_id,original_text,type,review,task_id FROM messages WHERE id=?');
  for (const { key, value } of db.prepare('SELECT key,value FROM settings WHERE key GLOB ?').iterate(groupedKpiAckPrefix + '*')) {
    const suffix = key.slice(groupedKpiAckPrefix.length), id = Number(suffix);
    if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== suffix ||
        typeof value !== 'string' || !/^v1:[0-9a-f]{64}$/u.test(value)) {
      count++;
      continue;
    }
    const row = read.get(id);
    // In-progress edits are not corruption; check the saved archive identity.
    if (!row || row.type !== 'note' || row.review !== 'pending' || row.task_id != null ||
        value !== groupedKpiAckValue(row) || !hasMultipleKpiScores(row.original_text)) count++;
  }
  return count;
}

function kpiHoldBinding(message, month) {
  return createHash('sha256').update(JSON.stringify([
    message.id, message.message_key, message.trainer_id, message.original_text,
    message.original_at, message.received_at, month,
  ])).digest('hex');
}

function readKpiHoldCandidate(db, id) {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const message = db.prepare(`SELECT id,message_key,trainer_id,original_text,original_at,received_at,revision,
    draft IS NOT NULL AS editing, ${messageInstant()} AS sent_instant
    FROM messages WHERE id=? AND type='note' AND review='recorded' AND trainer_id IS NOT NULL`).get(id);
  if (!message || message.sent_instant != null) return null;
  const month = explicitKpiMonth(message.original_text);
  return month ? { message, month } : null;
}

function archivedKpiHoldContext(db, id) {
  const candidate = readKpiHoldCandidate(db, id);
  if (!candidate) return null;
  const { message, month } = candidate;
  return { month, trainerId: message.trainer_id, revision: message.revision, editing: Boolean(message.editing),
    binding: kpiHoldBinding(message, month) };
}

function kpiHoldContext(db, id) {
  const context = archivedKpiHoldContext(db, id);
  // Drafts must not authorize a new hold or clear an existing one.
  return context && !context.editing ? context : null;
}

function kpiHoldCorrectionTrainer(db, id) {
  const candidate = readKpiHoldCandidate(db, id);
  return candidate?.message.editing ? candidate.message.trainer_id : null;
}


function currentKpiDate(db, trainerId, month, noteId) {
  const message = db.prepare(`SELECT id,message_key,trainer_id,original_text,original_at,received_at,
    draft IS NOT NULL AS editing, ${messageInstant()} AS sent_instant
    FROM messages WHERE id=? AND trainer_id=? AND type='note' AND review='recorded'`).get(noteId, trainerId);
  const entry = message && readKpi(message.original_text, true, null, true)?.entry;
  if (!entry) return { status: 'out_of_scope' };
  const usableDate = message.sent_instant != null;
  const destination = entry.month ?? (usableDate ? period(message.sent_instant, entry.week).month : null);
  if (destination && destination !== month) {
    return usableDate && !message.editing ? { status: 'moved', month: destination } : { status: 'out_of_scope' };
  }
  if (usableDate) return { status: 'valid', editing: Boolean(message.editing),
    cardAvailable: !message.editing && Boolean(kpiEntry(message.original_text)) };
  if (!destination) return { status: 'no_period', editing: Boolean(message.editing),
    cardAvailable: !message.editing && Boolean(kpiEntry(message.original_text)) };
  return { status: message.editing ? 'editing' : 'invalid', binding: kpiHoldBinding(message, month) };
}

function* unplacedKpiRows(db, trainerId, after = 0, candidateLimit = null, alreadyShown = null) {
  // Only recorded notes with neither a valid original nor receipt timestamp.
  // No explicit month can be inferred from these notes. The writer refuses
  // to update the trainer's workbooks until that ambiguity is resolved.
  const notes = db.prepare(`SELECT id,original_text,draft IS NOT NULL AS editing
    FROM messages WHERE trainer_id=? AND type='note' AND review='recorded'
    AND (${messageInstant()}) IS NULL${after > 0 ? ' AND id>?' : ''} ORDER BY id${candidateLimit == null ? '' : ' LIMIT ?'}`);
  const args = [trainerId, ...(after > 0 ? [after] : []), ...(candidateLimit == null ? [] : [candidateLimit])];
  for (const note of notes.iterate(...args)) {
    if (alreadyShown?.has(note.id)) continue;
    const entry = readKpi(note.original_text, true, null, true)?.entry;
    if (!entry || entry.month) continue;
    // Return only card metadata; the parser's eligibility-only path never
    // reconstructs the score/comment body for the report.
    yield { id: note.id, editing: Boolean(note.editing) };
  }
}

function unplacedKpiReviewSample(db, trainerId, alreadyShown) {
  const sample = [];
  // Bound the scan of ambiguous archived dates as well as the visible list.
  // This is a sample, not a count of all blockers.
  for (const row of unplacedKpiRows(db, trainerId, 0, 128, alreadyShown)) {
    sample.push(row);
    if (sample.length === 3) break;
  }
  return sample;
}

function unplacedKpiPage(db, trainerId, after = 0, limit = 11) {
  const rows = [];
  const stats = after === 0 ? { count: 0, corrections: 0 } : null;
  for (const row of unplacedKpiRows(db, trainerId, after)) {
    if (stats) {
      stats.count++;
      if (row.editing) stats.corrections++;
    }
    if (rows.length < limit) rows.push(row);
    if (!stats && rows.length >= limit) break;
  }
  return { rows, stats };
}

// Restore preflight has no workbook mapping or credentials. Count only
// locally recorded evaluation notes which could block a mapped workbook;
// do not infer a destination for an ordinary note or expose its contents.
function kpiDateBackupWarnings(db) {
  const counts = { unplaced: 0, explicit: 0 };
  const notes = db.prepare(`SELECT id,message_key,trainer_id,original_text,original_at,received_at
    FROM messages WHERE trainer_id IS NOT NULL AND type='note' AND review='recorded'
    AND (${messageInstant()}) IS NULL`);
  let readHold;
  for (const note of notes.iterate()) {
    const entry = readKpi(note.original_text, true, null, true)?.entry;
    if (!entry) continue;
    if (!entry.month) {
      counts.unplaced++;
      continue;
    }
    if (Number.isSafeInteger(note.id) && note.id > 0) {
      readHold ??= db.prepare('SELECT value FROM settings WHERE key=?');
      const hold = parseKpiHold(readHold.get(kpiHoldKey(note.id))?.value);
      if (hold?.held && hold.binding === kpiHoldBinding(note, entry.month)) continue;
    }
    counts.explicit++;
  }
  return counts;
}

function staleKpiHoldCounts(db) {
  const counts = { changed: 0, ineligible: 0 };
  for (const { id, binding } of activeKpiHoldReceipts(db)) {
    const context = archivedKpiHoldContext(db, id);
    if (!context) counts.ineligible++;
    else if (context.binding !== binding) counts.changed++;
  }
  return counts;
}

function explicitKpiArchiveDateStatus(db, id) {
  const context = kpiHoldContext(db, id);
  if (!context) return null;
  const status = kpiHoldRecordStatus(db, id, context.binding);
  return status === 'none' ? 'invalid' : status;
}

function kpiRow(label) {
  const text = sheetText(label);
  const criterion = criterionNames.get(text);
  // Descriptive headers and notes can contain a criterion name. Match a
  // known label exactly, and require the full label for supervisor rows.
  return criterion != null && (criterion < 6 || text.startsWith(supervisorPrefix)) ? criterion : -1;
}

function localDate(seconds) {
  return Math.round(seconds * 1000);
}

function period(seconds, week) {
  const day = localDay.format(localDate(seconds));
  return { month: day.slice(0, 7), week: week || Math.min(4, Math.ceil(Number(day.slice(-2)) / 7)) };
}

function implicitKpiPeriod(db, messageId, week) {
  // Use the same validated source/receipt fallback and Jerusalem calendar
  // as the workbook writer, not the time at which the card is opened.
  const row = db.prepare(`SELECT ${messageInstant()} AS sent_instant,
    ${sqlExactInstant('original_at')} AS original_instant
    FROM messages WHERE id=?`).get(messageId);
  return row?.sent_instant == null ? null
    : { ...period(row.sent_instant, week), viaReceipt: row.original_instant == null };
}

function unlinkedKpiNoteQuery(db, after) {
  return db.prepare(`SELECT id,message_key,trainer_id,original_text,original_at,received_at,
    draft IS NOT NULL AS editing, ${messageInstant()} AS sent_instant
    FROM messages WHERE trainer_id=? AND type='note' AND review='recorded'
    ${after == null ? '' : 'AND id>?'} ORDER BY id`);
}

// Produce only local message IDs and review flags, never scores or note bodies.
// Both the group totals and a paged review must apply exactly the same rules.
function* unlinkedKpiRows(db, trainerId, linkedMonths, month, after = null, notes = null) {
  if (month && linkedMonths?.has(month)) return;
  // Without any mapping, keep explicit-month notices but do not infer
  // that the trainer's ordinary evaluations are intended for Sheets.
  const includeImplicit = Boolean(linkedMonths?.size);
  notes ??= unlinkedKpiNoteQuery(db, after);
  let readHold;
  for (const note of notes.iterate(trainerId, ...(after == null ? [] : [after]))) {
    const { id, original_text: text, editing, sent_instant: sent } = note;
    const evaluation = readKpi(text, true, null, includeImplicit)?.entry;
    if (!evaluation) continue;
    const destination = evaluation.month ?? (sent == null ? null : period(sent, 0).month);
    if (!destination || (month && month !== destination) || linkedMonths?.has(destination)) continue;
    if (evaluation.month && sent == null && Number.isSafeInteger(id) && id > 0) {
      // A hold belongs to the archived note, not the workbook mapping.
      // Read only the matching receipt, including when a correction is pending.
      readHold ??= db.prepare('SELECT value FROM settings WHERE key=?');
      const hold = parseKpiHold(readHold.get(kpiHoldKey(id))?.value);
      if (hold?.held && hold.binding === kpiHoldBinding(note, evaluation.month)) continue;
    }
    yield { id, month: destination, badDate: sent == null, editing: Boolean(editing) };
  }
}

function unlinkedKpiPage(db, trainerId, linkedMonths, month, after = 0, limit = 11) {
  const rows = [];
  // First page counts the entire matching month; continuation stops at
  // its extra look-ahead row without recalculating the totals.
  const stats = after === 0 ? { count: 0, badDates: 0, corrections: 0 } : null;
  for (const row of unlinkedKpiRows(db, trainerId, linkedMonths, month, after === 0 ? null : after)) {
    if (stats) {
      stats.count++;
      if (row.badDate) stats.badDates++;
      if (row.editing) stats.corrections++;
    }
    if (rows.length < limit) rows.push(row);
    if (!stats && rows.length >= limit) break;
  }
  return { rows, stats };
}

function* unlinkedKpiGroups(db, trainers, targets, month, includeDateCards = false) {
  const linkedMonths = new Map();
  for (const { trainer, month } of targets) {
    if (!linkedMonths.has(trainer.id)) linkedMonths.set(trainer.id, new Set());
    linkedMonths.get(trainer.id).add(month);
  }
  let notes;
  for (const trainer of trainers) {
    const linked = linkedMonths.get(trainer.id);
    if (month && linked?.has(month)) continue;
    notes ??= unlinkedKpiNoteQuery(db, null);
    const missing = new Map();
    for (const { id, month: destination, badDate, editing } of unlinkedKpiRows(db, trainer.id, linked, month, null, notes)) {
      const counts = missing.get(destination) ?? { count: 0, badDates: 0, dateCardIds: [] };
      counts.count++;
      if (badDate) {
        counts.badDates++;
        if (includeDateCards && editing) counts.hasDateCorrection = true;
        // The shared iterator orders by local ID.
        if (includeDateCards && !editing && Number.isSafeInteger(id) && id > 0 && counts.dateCardIds.length < 2) {
          counts.dateCardIds.push(id);
        }
      }
      missing.set(destination, counts);
    }
    for (const [month, counts] of missing) yield { trainer, month, ...counts };
  }
}

class RecordDateError extends Error {
  constructor(taskId = null, noteId = null, monthUnknown = false) {
    super(taskId == null ? 'Invalid date in recorded KPI note' : `Invalid date for task #${taskId}`);
    this.issue = { code: 'record_date', taskId, ...(noteId == null ? {} : { noteId }),
      ...(monthUnknown ? { monthUnknown: true } : {}) };
  }
}

class RecordLinkError extends Error {
  constructor(taskId) {
    super(`Invalid archived request link for task #${taskId}`);
    this.issue = { code: 'record_link', taskId };
  }
}

class PlanWeekConflictError extends Error {
  constructor(taskId, decisionProblem, unsupportedWeek) {
    super(`Conflicting plan weeks for task #${taskId}`);
    this.issue = { code: 'plan_week_conflict', taskId, ...(decisionProblem ? { decisionProblem } : {}),
      ...(unsupportedWeek ? { unsupportedWeek: true } : {}) };
  }
}

function taskType(title) {
  if (/كويز|اختبار تفاعلي/u.test(title)) return 'كويز تفاعلي';
  if (/ملخص|تلخيص/u.test(title)) return 'ملخصات';
  if (/محاضر[ةات]|(?:شرح|تسجيل).{0,24}(?:ش[اب]بتر|شابتر|فصل)/u.test(title)) return 'شرح شباتر';
  if (/مراجع[ةه]/u.test(title)) return 'مراجعة';
  return 'أخرى';
}

function taskStatus(task, now, completedInstant) {
  if (task.status === 'done') {
    if (task.due_instant == null || completedInstant == null) return null;
    return completedInstant <= task.due_instant ? 'تم التسليم قبل الموعد' : 'تم التسليم متأخر';
  }
  if (task.due_instant != null && task.due_instant < now.getTime() / 1000) return 'متأخر';
  return task.status === 'following' ? 'قيد التنفيذ' : 'لم يبدأ';
}

const planRequestJoin = `JOIN messages m ON m.id=t.id AND m.type='request' AND m.trainer_id=t.trainer_id
  AND (m.task_id=t.id OR m.task_id IS NULL)`;
// A request accepted for local plan reporting isn't necessarily openable by /task.
const planTaskCardLink = "(m.task_id IS t.id AND m.review IS 'recorded')";
const planInstant = task => task.due_at ? task.due_instant : task.requested_at;

const planWeekBinding = (task, target) => createHash('sha256').update(JSON.stringify([
  task.id, task.request_key, task.original_text, target.trainer.id, target.trainer.name, target.month, target.spreadsheetId,
])).digest('hex');

function resolvedPlanWeek(task, destination, target, readDecision) {
  const parsed = planWeek(task.original_text);
  if (parsed !== null && parsed !== 'unsupported') return {
    week: parsed || destination.week, source: parsed ? 'explicit' : 'calendar',
  };
  const decision = target ? inspectPlanWeekDecision(readDecision(task.id), planWeekBinding(task, target)) : null;
  if (decision?.week != null) return { week: decision.week, source: 'saved' };
  return { week: null, problem: decision?.problem ?? (parsed === 'unsupported' ? 'unsupported' : 'conflict'),
    decisionProblem: decision?.problem, unsupported: parsed === 'unsupported' };
}

// A known timely delivery is conclusive; a late result requires complete
// timestamps for every confirmed matching delivery. Zero deliveries are
// not a date ambiguity (the saved completion link is a separate concern).
const completionTimingKnown = delivered => `MIN(${delivered})<=${sqlDeadline('t.due_at')} OR COUNT(*)=COUNT(${delivered})`;
const completionTimingUncertain = `(SELECT CASE WHEN ${completionTimingKnown(messageInstant('done'))} THEN 0 ELSE 1 END
  FROM messages done WHERE ${confirmedLink('done', 't')} AND done.outcome='done')`;

// Backup preflight has no active workbook mapping. Count completed
// assignments with a saved deadline and genuinely uncertain delivery
// timing without reading reply bodies or treating them as unfinished.
function completionTimingBackupWarningCount(db) {
  return db.prepare(`SELECT COUNT(*) AS count FROM tasks t ${planRequestJoin}
    WHERE t.status='done' AND (${sqlDeadline('t.due_at')}) IS NOT NULL AND ${completionTimingUncertain}`).get().count;
}

function completionTimingUncertaintyPage(db, trainerId, months, after = 0, limit = 11) {
  const first = after === 0;
  const unique = [...new Set(months)];
  if (!unique.length) return { count: first ? 0 : null, ids: [] };
  const bounds = unique.map(planMonthBounds);
  const filter = `FROM tasks t ${planRequestJoin} WHERE t.trainer_id=? AND t.status='done'
    AND (${sqlDeadline('t.due_at')}) IS NOT NULL${first ? '' : ' AND t.id>?'}`;
  if (bounds.every(Boolean)) {
    const ranges = bounds.map(() => '(?,?)').join(',');
    // Count and sample from the same snapshot and matching rows. Only safe
    // local IDs leave SQLite; no reply text or timestamp is returned.
    const rows = db.prepare(`WITH bounds(start,end) AS (VALUES ${ranges})
      SELECT t.id${first ? ' ,COUNT(*) OVER() AS count' : ''} ${filter} AND EXISTS (
        SELECT 1 FROM bounds WHERE (${sqlDeadline('t.due_at')})>=start AND (${sqlDeadline('t.due_at')})<end
      ) AND ${completionTimingUncertain} ORDER BY t.id LIMIT ?`).all(...bounds.flat(), trainerId, ...(first ? [] : [after]), Math.max(1, limit));
    return { count: first ? rows[0]?.count ?? 0 : null, ids: rows.slice(0, limit).map(row => row.id).filter(id => Number.isSafeInteger(id) && id > 0) };
  }
  // Unusual calendar boundaries use the same exact Jerusalem period resolver.
  const wanted = new Set(unique), ids = [];
  let count = 0;
  for (const row of db.prepare(`SELECT t.id,${sqlDeadline('t.due_at')} AS instant ${filter} AND ${completionTimingUncertain} ORDER BY t.id`).iterate(trainerId, ...(first ? [] : [after]))) {
    if (!wanted.has(period(row.instant, 0).month)) continue;
    count++;
    if (ids.length < limit && Number.isSafeInteger(row.id) && row.id > 0) ids.push(row.id);
    if (!first && ids.length >= limit) break;
  }
  return { count: first ? count : null, ids };
}

function completionTimingUncertaintySummary(db, trainerId, months, limit = 3) {
  return completionTimingUncertaintyPage(db, trainerId, months, 0, limit);
}

function completionTimingUncertaintyCount(db, trainerId, months) {
  return completionTimingUncertaintySummary(db, trainerId, months, 0).count;
}

function planPlacementPreview(db, targets, taskId) {
  if (!Number.isSafeInteger(taskId) || taskId <= 0) return null;
  const task = db.prepare(`SELECT t.id,t.trainer_id,t.due_at,t.status,m.original_text,m.message_key AS request_key,m.draft,
    t.due_draft IS NOT NULL AS has_due_draft,${planTaskCardLink} AS has_task_card,
    ${planMonthInstant} AS instant,${planDateSource} AS date_source,
    CASE WHEN t.status='done' AND (${sqlDeadline('t.due_at')}) IS NOT NULL THEN ${completionTimingUncertain} ELSE 0 END AS timing_uncertain
    FROM tasks t ${planRequestJoin} WHERE t.id=?`).get(taskId);
  if (!task) return null;
  const deadlineEdit = { hasDueDraft: Boolean(task.has_due_draft), hasTaskCard: Boolean(task.has_task_card) };
  if (task.instant == null) return { ...deadlineEdit, trainerId: task.trainer_id, hasDraft: task.draft != null,
    completed: task.status === 'done', problem: task.due_at ? 'deadline' : 'request_date' };
  const destination = period(task.instant, 0);
  const target = targets.find(entry => entry.trainer.id === task.trainer_id && entry.month === destination.month);
  const local = resolvedPlanWeek(task, destination, target,
    id => db.prepare('SELECT value FROM settings WHERE key=?').get(planWeekDecisionKey(id))?.value);
  return { ...local, ...deadlineEdit, month: destination.month, day: localDay.format(localDate(task.instant)),
    dateSource: task.date_source, mapped: Boolean(target), trainerId: task.trainer_id, hasDraft: task.draft != null, timingUncertain: Boolean(task.timing_uncertain) };
}

function planWeekConflictContext(db, targets, taskId) {
  if (!Number.isSafeInteger(taskId) || taskId <= 0) return null;
  const task = db.prepare(`SELECT t.id, t.trainer_id, t.due_at, m.message_key AS request_key, m.original_text,
    m.revision, m.draft, t.due_draft IS NOT NULL AS has_due_draft, ${sqlDeadline('t.due_at')} AS due_instant, ${planRequestInstant} AS requested_at
    FROM tasks t ${planRequestJoin} WHERE t.id=?`).get(taskId);
  if (!task || task.draft != null) return null;
  const parsedWeek = planWeek(task.original_text);
  if (parsedWeek !== null && parsedWeek !== 'unsupported') return null;
  const date = planInstant(task);
  if (date == null) return null;
  const { month } = period(date, 0);
  const target = targets.find(item => item.trainer.id === task.trainer_id && item.month === month);
  return target ? { month, target, trainerName: target.trainer.name, revision: task.revision, hasDueDraft: Boolean(task.has_due_draft), binding: planWeekBinding(task, target) } : null;
}

const planDue = sqlDeadline('t.due_at'), planRequested = planRequestInstant;
const planMonthInstant = `CASE WHEN t.due_at IS NULL OR t.due_at='' THEN ${planRequested} ELSE ${planDue} END`;
const planOriginal = sqlExactInstant('m.original_at');
const planDateSource = `CASE WHEN t.due_at IS NOT NULL AND t.due_at<>'' THEN 'deadline'
  WHEN ${planOriginal} IS NOT NULL THEN 'original' ELSE 'receipt' END`;

// A valid plan request can still block every mapped month when its date
// cannot be placed. The backup has no workbook mappings; count potential
// blockers across all statuses, including completed assignments.
function planDateStats(db, trainerId = null) {
  return { ...db.prepare(`SELECT
    COUNT(*) AS count,
    COUNT(*) FILTER (WHERE t.due_at IS NOT NULL AND t.due_at<>'') AS deadlines,
    COUNT(*) FILTER (WHERE t.due_at IS NOT NULL AND t.due_at<>'' AND t.status='done') AS completedDeadlines,
    COUNT(*) FILTER (WHERE t.status='done') AS completed,
    COUNT(*) FILTER (WHERE t.due_at IS NULL OR t.due_at='') AS requests,
    COUNT(*) FILTER (WHERE m.draft IS NOT NULL) AS corrections,
    COUNT(*) FILTER (WHERE t.due_draft IS NOT NULL) AS deadlineDrafts
    FROM tasks t ${planRequestJoin} WHERE (${planMonthInstant}) IS NULL${trainerId == null ? '' : ' AND t.trainer_id=?'}`)
    .get(...(trainerId == null ? [] : [trainerId])) };
}

function planDateBackupWarnings(db) {
  const { deadlines, completedDeadlines, requests } = planDateStats(db);
  return { deadlines, completed: completedDeadlines, requests };
}

function planDatePage(db, trainerId, after = 0, limit = 11) {
  // Read only card metadata, not titles, text or the unusable timestamps.
  const rows = db.prepare(`SELECT t.id, t.status='done' AS completed,
    CASE WHEN t.due_at IS NULL OR t.due_at='' THEN 'request_date' ELSE 'deadline' END AS reason,
    ${planTaskCardLink} AS can_open, m.draft IS NOT NULL AS has_draft, t.due_draft IS NOT NULL AS has_due_draft
    FROM tasks t ${planRequestJoin} WHERE t.trainer_id=? AND t.id>? AND (${planMonthInstant}) IS NULL
    ORDER BY t.id LIMIT ?`).all(trainerId, after, limit).map(row => ({
    id: row.id, reason: row.reason, completed: Boolean(row.completed), canOpen: Boolean(row.can_open),
    hasDraft: Boolean(row.has_draft), hasDueDraft: Boolean(row.has_due_draft),
  }));
  return { rows, stats: after === 0 ? planDateStats(db, trainerId) : null };
}

function ineligiblePlanWeekChoiceCount(db) {
  const read = db.prepare(`SELECT m.original_text,${planMonthInstant} AS instant
    FROM tasks t ${planRequestJoin} WHERE t.id=?`);
  let count = 0;
  for (const id of activePlanWeekChoiceIds(db)) {
    const task = read.get(id);
    // The writer uses the confirmed request even during a correction draft.
    // A backup cannot verify bindings against external workbook configuration.
    if (task?.instant == null) { count++; continue; }
    const parsed = planWeek(task.original_text);
    if (parsed !== null && parsed !== 'unsupported') count++;
  }
  return count;
}

// Read only the saved projection date and link. Do not inspect request text
// or week choices when diagnosing a previous date failure.
function currentPlanDate(db, trainerId, taskId) {
  const row = db.prepare(`SELECT t.status, m.id IS NOT NULL AS linked, m.task_id IS t.id AS backlink,
    ${planTaskCardLink} AS card_linked,
    ${planMonthInstant} AS instant
    FROM tasks t LEFT JOIN messages m ON m.id=t.id AND m.type='request' AND m.trainer_id=t.trainer_id
      AND (m.task_id=t.id OR m.task_id IS NULL)
    WHERE t.id=? AND t.trainer_id=?`).get(taskId, trainerId);
  if (!row) return { problem: 'out_of_scope' };
  const month = row.instant == null ? null : period(row.instant, 0).month;
  // The plan accepts a legacy request with no backlink. Even with a backlink,
  // a request must be recorded before /task can open its card.
  const problem = !row.backlink ? 'broken_link' : month == null ? 'invalid_date' : null;
  return { problem, month, linked: Boolean(row.linked), cardLinked: Boolean(row.card_linked), taskStatus: row.status };
}

function planMonthBounds(month) {
  if (!validCalendarMonth(month) || month < '1970-01') return null;
  const firstDay = month + '-01';
  const next = new Date(firstDay + 'T00:00:00Z');
  next.setUTCMonth(next.getUTCMonth() + 1);
  const first = calendarMidnight(firstDay), end = calendarMidnight(next.toISOString().slice(0, 10));
  return first !== null && end !== null && first < end ? [first, end] : null;
}

// First-page totals and bounded existence probes share the same resolver.
function unresolvedPlanWeekPage(db, target, after, limit, countAll = false, reason = null) {
  const { month, trainer } = target;
  const match = `SELECT t.id,m.original_text,m.message_key AS request_key,m.draft IS NOT NULL AS has_draft,
    t.due_draft IS NOT NULL AS has_due_draft,${planMonthInstant} AS instant FROM tasks t ${planRequestJoin}
    WHERE t.trainer_id=? AND t.id>?`;
  const bounds = planMonthBounds(month);
  const matchingRows = bounds
    ? db.prepare(`SELECT * FROM (${match}) WHERE instant>=? AND instant<? ORDER BY id`).iterate(trainer.id, after, ...bounds)
    : db.prepare(match + ' ORDER BY t.id').iterate(trainer.id, after);
  let readDecision;
  const rows = [];
  let total = 0;
  const reasons = countAll ? new Map() : null;
  const draftCounts = countAll ? { corrections: 0, deadlines: 0 } : null;
  for (const task of matchingRows) {
    if (task.instant == null) continue;
    const destination = period(task.instant, 0);
    if (destination.month !== month) continue;
    const decision = resolvedPlanWeek(task, destination, target, id => {
      readDecision ??= db.prepare('SELECT value FROM settings WHERE key=?');
      return readDecision.get(planWeekDecisionKey(id))?.value;
    });
    if (decision.week !== null || (reason && decision.problem !== reason)) continue;
    total++;
    if (reasons) reasons.set(decision.problem, (reasons.get(decision.problem) ?? 0) + 1);
    // Independent indicators: a task may have both kinds of draft.
    if (draftCounts) {
      draftCounts.corrections += Number(Boolean(task.has_draft));
      draftCounts.deadlines += Number(Boolean(task.has_due_draft));
    }
    if (rows.length < limit) rows.push({ id: task.id, problem: decision.problem, hasDraft: Boolean(task.has_draft), hasDueDraft: Boolean(task.has_due_draft) });
    if (!countAll && rows.length >= limit) break;
  }
  return { rows, total: countAll ? total : null, reasons, draftCounts };
}

function unresolvedPlanWeeks(db, target, after, limit) {
  return unresolvedPlanWeekPage(db, target, after, limit).rows;
}

// Only these fixed SQL predicates may narrow the local missing-plan list.
const missingPlanDraftCondition = filter => filter === 'correction' ? ' AND m.draft IS NOT NULL'
  : filter === 'deadline' ? ' AND t.due_draft IS NOT NULL' : filter == null ? '' : null;

function unlinkedPlanTasks(db, trainerId, linked, month, after, limit, draftFilter = null) {
  const draftCondition = missingPlanDraftCondition(draftFilter);
  if (!validCalendarMonth(month) || !linked.size || linked.has(month) || draftCondition == null) return [];
  // A malformed saved deadline must not fall back to the request date.
  const match = `SELECT t.id,${planTaskCardLink} AS can_open,m.review IS NOT 'recorded' AS unrecorded,
    ${planMonthInstant} AS instant,t.due_at,m.original_at,t.due_draft IS NOT NULL AS has_due_draft,
    m.draft IS NOT NULL AS has_draft
    FROM tasks t ${planRequestJoin} WHERE t.trainer_id=? AND t.id>?${draftCondition}`;
  // Only classify the source for returned rows, not the whole trainer history.
  const source = `CASE WHEN due_at IS NOT NULL AND due_at<>'' THEN 'deadline'
    WHEN ${sqlExactInstant('original_at')} IS NOT NULL THEN 'original' ELSE 'receipt' END`;
  const display = ({ id, can_open, unrecorded, instant, source, has_due_draft, has_draft }) =>
    ({ id, can_open, unrecorded, day: localDay.format(localDate(instant)), source, hasDueDraft: Boolean(has_due_draft), hasDraft: Boolean(has_draft) });
  const bounds = planMonthBounds(month);
  if (bounds) return db.prepare(`SELECT id,can_open,unrecorded,instant,has_due_draft,has_draft,${source} AS source FROM (
    SELECT * FROM (${match}) WHERE instant>=? AND instant<? ORDER BY id LIMIT ?
  ) ORDER BY id`).all(trainerId, after, ...bounds, limit).map(display);
  const rows = [];
  for (const row of db.prepare(`SELECT *,${source} AS source FROM (${match}) ORDER BY id`).iterate(trainerId, after)) {
    if (row.instant == null || period(row.instant, 0).month !== month) continue;
    rows.push(display(row));
    if (rows.length >= limit) break;
  }
  return rows;
}

// The scoped count and optional draft totals use the same saved instant;
// only presence flags are read, never the contents of either draft.
function unlinkedPlanMonthStats(db, trainerId, linked, month, includeDrafts = true, draftFilter = null) {
  const result = { count: 0, corrections: 0, deadlines: 0 };
  const draftCondition = missingPlanDraftCondition(draftFilter);
  if (!validCalendarMonth(month) || linked.has(month) || draftCondition == null) return result;
  const bounds = planMonthBounds(month);
  const flags = includeDrafts ? ',m.draft IS NOT NULL AS has_draft,t.due_draft IS NOT NULL AS has_due_draft' : '';
  if (bounds) {
    const sums = includeDrafts ? ',COUNT(CASE WHEN has_draft THEN 1 END) AS corrections,COUNT(CASE WHEN has_due_draft THEN 1 END) AS deadlines' : '';
    return { ...result, ...db.prepare(`SELECT COUNT(*) AS count${sums} FROM (
      SELECT ${planMonthInstant} AS instant${flags} FROM tasks t ${planRequestJoin} WHERE t.trainer_id=?${draftCondition}
    ) WHERE instant >= ? AND instant < ?`).get(trainerId, ...bounds) };
  }
  // Same exact Jerusalem month fallback as the report's row selection.
  for (const row of db.prepare(`SELECT ${planMonthInstant} AS instant${flags}
    FROM tasks t ${planRequestJoin} WHERE t.trainer_id=?${draftCondition}`).iterate(trainerId)) {
    if (row.instant == null || period(row.instant, 0).month !== month) continue;
    result.count++;
    if (includeDrafts) {
      result.corrections += Number(Boolean(row.has_draft));
      result.deadlines += Number(Boolean(row.has_due_draft));
    }
  }
  return result;
}

function unlinkedPlanMonths(db, trainerId, linked, onlyMonth) {
  const missing = new Map();
  if (onlyMonth) {
    const { count } = unlinkedPlanMonthStats(db, trainerId, linked, onlyMonth, false);
    if (count) missing.set(onlyMonth, count);
    return missing;
  }
  // Retain exact local-date matching for unusual or unavailable boundaries.
  // A status check needs only timestamps from valid request links, not titles
  // or replies. Use the same Jerusalem month and fallback as the plan writer.
  const tasks = db.prepare(`SELECT t.due_at, ${planDue} AS due_instant,
    ${planRequested} AS requested_at
    FROM tasks t ${planRequestJoin} WHERE t.trainer_id=?`).iterate(trainerId);
  for (const task of tasks) {
    const instant = planInstant(task);
    if (instant == null) continue;
    const { month } = period(instant, 0);
    if ((onlyMonth && month !== onlyMonth) || linked.has(month)) continue;
    missing.set(month, (missing.get(month) ?? 0) + 1);
  }
  return missing;
}

function sheetRecordsByMonth(db, trainerId, months, now, targetsByMonth = new Map()) {
  /** @type {Map<string, { plans: object[], evaluations: object[], error?: RecordDateError | RecordLinkError | PlanWeekConflictError }> } */
  const byMonth = new Map(months.map(month => [month, { plans: [], evaluations: [] }]));
  const tasks = db.prepare(`
    SELECT t.id, t.title, t.due_at, t.status, t.last_reply_id, m.id AS request_id, m.message_key AS request_key, m.original_text,
      ${sqlDeadline('t.due_at')} AS due_instant,
      ${planRequestInstant} AS requested_at
    FROM tasks t
    LEFT ${planRequestJoin}
    WHERE t.trainer_id=? ORDER BY requested_at,t.id
  `).iterate(trainerId);
  const delivered = messageInstant('done');
  let findReplyDetails, readDecision;
  for (const task of tasks) {
    // Never use a mismatched request's words or timestamps to choose a
    // workbook. A valid saved deadline can still identify the affected month.
    if (task.request_id == null) {
      const error = new RecordLinkError(task.id);
      if (task.due_instant == null) throw error;
      const records = byMonth.get(period(task.due_instant, 0).month);
      if (records) records.error ??= error;
      continue;
    }
    const date = planInstant(task);
    if (date == null) throw new RecordDateError(task.id);
    const destination = period(date, 0);
    const records = byMonth.get(destination.month);
    if (!records) continue;
    const { week, decisionProblem, unsupported } = resolvedPlanWeek(task, destination, targetsByMonth.get(destination.month), id => {
      readDecision ??= db.prepare('SELECT value FROM settings WHERE key=?');
      return readDecision.get(planWeekDecisionKey(id))?.value;
    });
    if (week === null) {
      // Holding this workbook preserves any prior plan row; omitting the
      // task would instead make the writer clear its previous cells.
      records.error ??= new PlanWeekConflictError(task.id, decisionProblem, unsupported);
      continue;
    }
    const type = taskType(sheetText(task.title));
    const due = task.due_instant == null ? null
      : `${localDay.format(localDate(task.due_instant))} ${localTime.format(localDate(task.due_instant))}`;
    const criterion = /(?:نشر|منشور)/u.test(task.original_text) ? 4 : type === 'شرح شباتر' ? 0 : null;
    const needsCompletion = task.status === 'done' && task.due_instant != null;
    let details;
    if (needsCompletion || task.last_reply_id != null) {
      // Read reply text only in scope. The last confirmed reply can differ
      // from the earliest delivery needed to compare a finished task's deadline.
      // An undated confirmed delivery could have preceded a known late
      // delivery. A known timely delivery proves non-lateness, but a late
      // result needs every matching confirmed delivery to have a usable time.
      findReplyDetails ??= db.prepare(`SELECT CASE WHEN ? THEN (
          SELECT CASE WHEN ${completionTimingKnown(delivered)} THEN MIN(${delivered}) END
          FROM messages done WHERE ${confirmedLink('done', 't')} AND done.outcome='done'
        ) END AS completed_instant, reply.original_text AS last_reply
        FROM tasks t
        LEFT JOIN messages reply ON reply.id=t.last_reply_id AND ${confirmedLink('reply', 't')}
        WHERE t.id=?`);
      details = findReplyDetails.get(Number(needsCompletion), task.id);
    }
    const notes = details?.last_reply ? `آخر رد مؤكّد: ${details.last_reply}` : null;
    records.plans.push({ id: task.id, week, criterion,
      values: [type, task.title, due, taskStatus(task, now, details?.completed_instant), notes] });
  }
  const messages = db.prepare(`SELECT id, message_key, trainer_id, original_text, original_at, received_at,
    COALESCE(original_at,received_at) AS sent_at,
    ${messageInstant()} AS sent_instant
    FROM messages WHERE type='note' AND review='recorded' AND trainer_id=? ORDER BY sent_at,id`).iterate(trainerId);
  const evaluations = [];
  let readHold;
  for (const message of messages) {
    const entry = readKpi(message.original_text, false, byMonth)?.entry;
    if (!entry) continue;
    if (message.sent_instant == null) {
      // A named month still needs a valid timestamp to order its evaluations,
      // but an unreadable timestamp cannot affect the other workbooks.
      if (!entry.month) throw new RecordDateError(null, message.id, true);
      const records = byMonth.get(entry.month);
      if (records) {
        // An unapplied correction never changes the archived note used here.
        readHold ??= db.prepare('SELECT value FROM settings WHERE key=?');
        const hold = parseKpiHold(readHold.get(kpiHoldKey(message.id))?.value);
        if (hold?.held && hold.binding === kpiHoldBinding(message, entry.month)) continue;
      }
      if (records) records.error ??= new RecordDateError(null, message.id);
      continue;
    }
    const destination = entry.month ? entry : period(message.sent_instant, entry.week);
    const records = byMonth.get(destination.month);
    if (records) evaluations.push({ entry, sent: message.sent_instant, id: message.id, week: destination.week, records });
  }
  evaluations.sort((a, b) => a.sent - b.sent || a.id - b.id);
  for (const { entry, week, records } of evaluations) {
    records.evaluations.push({ ...entry, week });
  }
  return byMonth;
}

module.exports = { RecordDateError, RecordLinkError, PlanWeekConflictError, kpiEntry, inspectKpi, explicitKpiMonth, inspectKpiGroup, hasMultipleKpiScores, legacyRecordedKpiReason, legacyRecordedKpiRows, hasNumberedKpiHeading, groupedKpiCandidate, groupedKpiIds, groupedKpiAcknowledged, setGroupedKpiAcknowledged, invalidateGroupedKpiAcknowledgement, invalidGroupedKpiAcknowledgementCount, staleKpiHoldCounts, kpiLabels, kpiRow, explicitKpiArchiveDateStatus, implicitKpiPeriod, sheetRecordsByMonth,
  sheetText, sheetWeek, unlinkedPlanMonths, unlinkedPlanMonthStats, unlinkedPlanTasks, unresolvedPlanWeeks, unresolvedPlanWeekPage, unlinkedKpiGroups, unlinkedKpiPage, planPlacementPreview, currentPlanDate, currentKpiDate, unplacedKpiReviewSample, unplacedKpiPage, kpiDateBackupWarnings, planDateBackupWarnings, planDateStats, planDatePage, completionTimingUncertaintyCount, completionTimingUncertaintySummary, completionTimingUncertaintyPage, completionTimingBackupWarningCount, ineligiblePlanWeekChoiceCount, planWeekConflictContext, kpiHoldContext, kpiHoldCorrectionTrainer, archivedKpiHoldContext };
