const jerusalem = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const DAY = 86_400_000;
const maxCalendarChoices = 6;

const formatDeadline = timestamp => jerusalem.format(timestamp);
const labelOccurrence = (time, index) => `${time} (${index === 0 ? 'الأولى' : 'الثانية'})`;

function formatSavedDeadline(timestamp) {
  const label = formatDeadline(timestamp);
  const wall = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})$/u.exec(label);
  if (!wall) return label;
  const [, day, hour, minute] = wall;
  const dates = instants(day, Number(hour), Number(minute));
  if (dates.length !== 2) return label;
  // Identify the choice from the saved instant, not from its source offset
  // spelling. The displayed minute can have stored seconds or milliseconds.
  const absoluteMinute = Math.floor(Number(timestamp) / 60_000) * 60_000;
  const index = dates.findIndex(iso => Date.parse(iso) === absoluteMinute);
  return index < 0 ? label : labelOccurrence(label, index);
}

function validCalendarMonth(value) {
  return typeof value === 'string' && /^(?!0000-)\d{4}-(?:0[1-9]|1[0-2])$/u.test(value);
}

function validCalendarDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || !validCalendarMonth(value.slice(0, 7))) return false;
  const timestamp = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function readDueDraft(raw) {
  if (!raw) return null;
  let draft;
  try { draft = JSON.parse(raw); } catch { return null; }
  if (!draft || !validCalendarDay(draft.page) || (draft.day != null && !validCalendarDay(draft.day)) ||
      (draft.hour !== null && (!Number.isInteger(draft.hour) || draft.hour < 0 || draft.hour > 23)) ||
      !Number.isInteger(draft.minute) || draft.minute < 0 || draft.minute > 59 ||
      (draft.beforeHour != null && typeof draft.beforeHour !== 'boolean') ||
      ![null, 'am', 'pm', '24h'].includes(draft.period)) return null;
  if (draft.zoneReview != null && draft.zoneReview !== true) return null;
  // These reasons require a fresh clock choice. Only a clock range may retain a calendar day.
  const reviews = ['weekdayReview', 'yearReview', 'rangeReview', 'clockRangeReview', 'calendarReview', 'negatedReview', 'elapsedReview', 'offsetConflictReview', 'deliveryConflictReview', 'replacedDayReview', 'replacedClockReview', 'invalidCorrectionDateReview', 'invalidCorrectionClockReview']
    .filter(key => Object.hasOwn(draft, key));
  if (reviews.length > 1 || (reviews.length === 1 && (draft[reviews[0]] !== true ||
      (!['clockRangeReview', 'replacedClockReview', 'invalidCorrectionClockReview'].includes(reviews[0]) && (draft.day != null || draft.calendarChoices != null)) ||
      draft.hour !== null || draft.minute !== 0 || draft.period !== null ||
      draft.zoneReview != null || draft.alternatives != null ||
      draft.repeated != null || draft.beforeHour != null || draft.nightBoundary != null))) return null;
  // A before/after bound may still need either the day, period or hour.
  if (Object.hasOwn(draft, 'clockBoundReview') && (draft.clockBoundReview !== true ||
      draft.zoneReview != null || reviews.length || draft.alternatives != null ||
      draft.repeated != null || draft.nightBoundary != null || draft.period === '24h' ||
      (draft.hour !== null && draft.period !== null) ||
      (draft.hour === null && (draft.minute !== 0 || draft.beforeHour != null)))) return null;
  if (draft.nightBoundary != null && (draft.nightBoundary !== true || draft.hour !== 12 ||
      draft.period !== null || draft.alternatives != null)) return null;
  if (draft.alternatives != null) {
    const { alternatives, repeated, ...requested } = draft;
    if (!requested.day || requested.day.startsWith('0000-') || !Array.isArray(alternatives) || !alternatives.length) return null;
    // Clock-change buttons store indexes. Reordering valid instants or inserting
    // one from another day would change what a previously rendered button saves.
    const expected = finish(requested).draft;
    if (!expected?.alternatives || expected.repeated !== repeated || expected.alternatives.length !== alternatives.length ||
        expected.alternatives.some((value, i) => alternatives[i] !== value)) return null;
    // A legacy choice may still carry the old foreign-zone flag after an
    // exact local clock was chosen. The validated DST alternatives are now
    // the only decision. Leave the stored draft untouched until the next edit.
    if (draft.zoneReview) {
      const { zoneReview, ...resolved } = draft;
      draft = resolved;
    }
  }
  if (draft.calendarChoices != null && (draft.day != null || draft.alternatives != null ||
      !Array.isArray(draft.calendarChoices) || draft.calendarChoices.length < 2 ||
      draft.calendarChoices.length > maxCalendarChoices ||
      new Set(draft.calendarChoices).size !== draft.calendarChoices.length ||
      !draft.calendarChoices.every(validCalendarDay))) return null;
  return draft;
}

function shiftDay(day, offset) {
  return new Date(Date.parse(day + 'T00:00:00Z') + offset * DAY).toISOString().slice(0, 10);
}

// Test both sides of a clock change. A local minute can occur zero, one, or two times.
function instants(day, hour, minute) {
  const local = day + 'T' + String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
  const wall = Date.parse(local + ':00Z');
  const matches = new Set();
  for (const sample of [wall - DAY, wall + DAY]) {
    const asLocal = jerusalem.format(sample).replace(' ', 'T');
    const offset = Date.parse(asLocal + ':00Z') - sample;
    const candidate = wall - offset;
    if (Number.isFinite(candidate) && jerusalem.format(candidate).replace(' ', 'T') === local) {
      matches.add(new Date(candidate).toISOString());
    }
  }
  return [...matches].sort();
}

function calendarMidnight(day) {
  if (!validCalendarDay(day)) return null;
  const start = instants(day, 0, 0)[0];
  return start ? Date.parse(start) / 1000 : null;
}

function normalize(text) {
  return text.replace(/[٠-٩]/g, n => String(n.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, n => String(n.charCodeAt(0) - 0x6f0))
    .replace(/[\u064b-\u065f\u0670ـ]/g, '').replace(/[أإآ]/g, 'ا')
    // Normalize clock spacing without borrowing minutes from the next line.
    .replace(/(\d)[^\S\r\n]+:/gu, '$1:')
    .replace(/(\d:)[^\S\r\n]+(?=[\d:])/gu, '$1');
}

// JavaScript's \b does not recognize Arabic letters as word characters.
// Allow attached conjunctions, but not fragments of words such as اليومية.
function dayPhrase(pattern, flags = 'u') {
  return new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])[وف]?(?:${pattern})(?![\p{L}\p{M}\p{N}_])`, flags);
}

const tomorrowWords = 'بكرا|بكرة|غدا?';
const afterTomorrow = dayPhrase(String.raw`بعد\s+(?:${tomorrowWords})`);
const tomorrow = dayPhrase(tomorrowWords);
// "The second day" and compound ordinals qualify a day, not "today".
const ordinalDayWord = 'الاول|الاخير|الثاني|التاني|الثالث|التالت|الرابع|الخامس|السادس|السابع|الثامن|التامن|التاسع|العاشر|الحادي|العشرون|العشرين|الثلاثون|الثلاثين';
const inlineSpace = String.raw`[^\S\r\n\u2028\u2029]+`;
const comma = String.raw`[^\S\r\n\u2028\u2029]*[،,][^\S\r\n\u2028\u2029]*`;
const nextListDay = String.raw`(?:اليوم${inlineSpace})?\d+`;
const orNumberedDay = String.raw`(?:(?:${inlineSpace}|${comma})او${inlineSpace}${nextListDay})`;
const additionalNumberedDays = String.raw`(?:${orNumberedDay}+|(?:${comma}${nextListDay})+${orNumberedDay})`;
const numberedDayChoices = String.raw`\d+${additionalNumberedDays}?`;
const calendarUnit = String.raw`(?:(?:هذا|هذه)\s+)?(?:الشهر|السن[ةه]|العام)`;
const numberedCalendarQualifier = String.raw`${numberedDayChoices}\s+من\s+${calendarUnit}`;
const compactNumberedCalendarDays = dayPhrase(String.raw`اليوم${inlineSpace}\d+${additionalNumberedDays}\s+من\s+${calendarUnit}`, 'gu');
const today = dayPhrase(String.raw`اليوم(?!\s+(?:${ordinalDayWord}|${numberedCalendarQualifier})(?![\p{L}\p{M}\p{N}_]))`);
const firstCalendarDay = String.raw`(?:اول\s+يوم|اليوم\s+الاول)`;
const lastCalendarDay = String.raw`(?:اخر\s+يوم|اليوم\s+الاخير)`;
const thisMonth = String.raw`هذا\s+الشهر`;
const nextMonth = String.raw`الشهر\s+(?:القادم|المقبل)`;
const nonCivilCalendar = '(?:الهجري|القمري|الهلالي|الدراسي|الاكاديمي)';
const nonCivilMonthSuffix = String.raw`(?:${inlineSpace}${nonCivilCalendar}(?![\p{L}\p{M}\p{N}_])|[^\S\r\n\u2028\u2029]*\(\s*${nonCivilCalendar}\s*\))`;
const shortCalendarStart = String.raw`(?:اول|بداي[ةه])`;
const shortCalendarEnd = String.raw`(?:اخر|نهاي[ةه])`;
const currentCivilYear = String.raw`(?:هذه\s+السن[ةه]\s+الميلادي[ةه]|هذا\s+العام\s+الميلادي)`;
const nextCivilYear = String.raw`(?:السن[ةه]\s+الميلادي[ةه]\s+(?:القادم[ةه]|المقبل[ةه])|العام\s+الميلادي\s+(?:القادم|المقبل))`;
const civilEdgePeriod = String.raw`(?:${thisMonth}|${nextMonth}|${currentCivilYear}|${nextCivilYear})`;
const shortCalendarEdge = String.raw`(?:${shortCalendarStart}|${shortCalendarEnd})\s+${civilEdgePeriod}`;
const qualifiedCalendarLimit = dayPhrase(
  String.raw`(?:(?:قبل|بعد|مع|بحلول)\s+${shortCalendarEdge}|ب(?:بداي[ةه]|نهاي[ةه])\s+${civilEdgePeriod})`);
const nonCivilMonthDay = dayPhrase(
  String.raw`(?:(?:${firstCalendarDay}|${lastCalendarDay}|اليوم\s+${numberedDayChoices})\s+من|${shortCalendarStart}|${shortCalendarEnd})\s+` +
  String.raw`(?:(?:${thisMonth}|${nextMonth})${nonCivilMonthSuffix}|(?:هذا\s+)?الشهر\s+${nonCivilCalendar})`);
// A generic, fiscal, or other year boundary is not a specific civil date.
const unresolvedAnnualBoundary = dayPhrase(
  String.raw`(?:(?:${firstCalendarDay}|${lastCalendarDay})\s+من|${shortCalendarStart}|${shortCalendarEnd}|ب(?:بداي[ةه]|نهاي[ةه]))\s+(?!(?:${currentCivilYear}|${nextCivilYear})(?!${nonCivilMonthSuffix}|[\p{L}\p{M}\p{N}_]))(?:(?:هذه\s+)?السن[ةه]|(?:هذا\s+)?العام)`);
const periodEdgePhrase = (long, short, period) => String.raw`(?:${long}\s+من|${short})\s+${period}(?!${nonCivilMonthSuffix})`;
const currentMonthFirstDay = periodEdgePhrase(firstCalendarDay, shortCalendarStart, thisMonth);
const currentMonthLastDay = periodEdgePhrase(lastCalendarDay, shortCalendarEnd, thisMonth);
const nextMonthFirstDay = periodEdgePhrase(firstCalendarDay, shortCalendarStart, nextMonth);
const nextMonthLastDay = periodEdgePhrase(lastCalendarDay, shortCalendarEnd, nextMonth);
const currentYearFirstDay = periodEdgePhrase(firstCalendarDay, shortCalendarStart, currentCivilYear);
const currentYearLastDay = periodEdgePhrase(lastCalendarDay, shortCalendarEnd, currentCivilYear);
const nextYearFirstDay = periodEdgePhrase(firstCalendarDay, shortCalendarStart, nextCivilYear);
const nextYearLastDay = periodEdgePhrase(lastCalendarDay, shortCalendarEnd, nextCivilYear);
const followingCalendarYear = anchor => String(Number(anchor.slice(0, 4)) + 1).padStart(4, '0');
const civilBoundaryRules = [
  { phrase: currentMonthFirstDay, resolve: anchor => civilMonthEdge(anchor, 0, 1) },
  { phrase: currentMonthLastDay, resolve: anchor => civilMonthEdge(anchor, 1, 0) },
  { phrase: nextMonthFirstDay, resolve: anchor => civilMonthEdge(anchor, 1, 1) },
  { phrase: nextMonthLastDay, resolve: anchor => civilMonthEdge(anchor, 2, 0) },
  { phrase: currentYearFirstDay, resolve: anchor => `${anchor.slice(0, 4)}-01-01` },
  { phrase: currentYearLastDay, resolve: anchor => `${anchor.slice(0, 4)}-12-31` },
  { phrase: nextYearFirstDay, resolve: anchor => `${followingCalendarYear(anchor)}-01-01` },
  { phrase: nextYearLastDay, resolve: anchor => `${followingCalendarYear(anchor)}-12-31` },
];
const civilBoundaries = civilBoundaryRules.map(({ phrase, resolve }) => ({ pattern: dayPhrase(phrase, 'gu'), resolve }));
const numberedMonthDayPhrase = String.raw`اليوم\s+(${numberedDayChoices})\s+من\s+(?:${thisMonth}|(${nextMonth}))(?!${nonCivilMonthSuffix})`;
const numberedMonthDay = dayPhrase(numberedMonthDayPhrase, 'gu');
const calendarBoundaryPhrase = [...civilBoundaryRules.map(({ phrase }) => phrase), numberedMonthDayPhrase].join('|');
const calendarBoundaryDay = dayPhrase(calendarBoundaryPhrase);
const beforeCalendarBoundaryDay = dayPhrase(String.raw`قبل\s+(?:(?:حلول|بداي[ةه])\s+)?(?:${calendarBoundaryPhrase})`);
const weekdayNames = ['الاحد', 'الاثنين', 'الثلاثاء', 'الاربعاء', 'الخميس', 'الجمعة', 'السبت'];
const weekdays = weekdayNames.map(day => dayPhrase(day, 'gu'));
const gregorianMonths = new Map([
  'يناير|كانون الثاني', 'فبراير|شباط', 'مارس|اذار', 'ابريل|نيسان',
  'مايو|ايار', 'يونيو|حزيران', 'يوليو|تموز', 'اغسطس|اب',
  'سبتمبر|ايلول', 'اكتوبر|تشرين الاول', 'نوفمبر|تشرين الثاني', 'ديسمبر|كانون الاول',
].flatMap((names, index) => names.split('|').map(name => [name, String(index + 1)])));
const namedCalendarMonths = space => [...gregorianMonths.keys()].map(name => name.replace(' ', space)).join('|');
const compactNamedDayPhrase = String.raw`(?<![\d:/-])(?:اليوم${inlineSpace})?(\d{1,2}${additionalNumberedDays})${inlineSpace}(?:من${inlineSpace})?(${namedCalendarMonths(inlineSpace)})(?:${inlineSpace}(\d{4})(?![\p{L}\p{M}\p{N}_]))?`;
const compactNamedCalendarDays = dayPhrase(compactNamedDayPhrase, 'gu');
const cutoffBeforeCompactDate = dayPhrase(String.raw`قبل\s+(?:(?:حلول|بداي[ةه]|يوم|تاريخ)\s+)?$`);
const dayMonthPattern = space => String.raw`(\d{1,2})${space}(${namedCalendarMonths(space)})`;
const namedDatePattern = space => String.raw`${dayMonthPattern(space)}${space}(\d{4})`;
const namedDate = namedDatePattern(String.raw`\s+`);
const numericDate = String.raw`\d{4}-\d{1,2}-\d{1,2}|\d{1,2}/\d{1,2}/\d{4}`;
const standaloneDate = String.raw`(?:${numericDate}|${namedDatePattern(inlineSpace)})`;
const typedCalendarReply = new RegExp(String.raw`^(?<date>${standaloneDate})(?:${inlineSpace}(?:الساع[ةه]${inlineSpace})?(?<hour>[01]?\d|2[0-3]):(?<minute>[0-5]\d))?$`, 'u');
const typedCalendarSpokenReply = new RegExp(String.raw`^(?<date>${standaloneDate})${inlineSpace}(?<spoken>[^\r\n\u2028\u2029]+)$`, 'u');
const weekdayDateSeparator = String.raw`${inlineSpace}(?:الموافق${inlineSpace})?`;
// Parentheses must wrap exactly one date, not an unrelated note.
const wrappedDatePattern = date => String.raw`(?:${weekdayDateSeparator})?\((?:${inlineSpace})?${date}(?:${inlineSpace})?\)`;
const weekdayAlternation = weekdayNames.join('|');
const weekdayBeforeCompactDate = dayPhrase(
  String.raw`(?<weekday>${weekdayAlternation})(?:${weekdayDateSeparator}|(?:${weekdayDateSeparator})?(?<opening>\()(?:${inlineSpace})?)$`);
const compactDateClosing = new RegExp(String.raw`^(?:${inlineSpace})?\)`, 'u');
const weekdayWithDate = dayPhrase(String.raw`(?<weekday>${weekdayAlternation})(?:${weekdayDateSeparator}(?<plain>${standaloneDate})|${wrappedDatePattern(String.raw`(?<wrapped>${standaloneDate})`)})`, 'gu');
const yearlessDayMonth = dayMonthPattern(inlineSpace);
const weekdayWithYearlessDate = dayPhrase(String.raw`(?:${weekdayAlternation})(?:${weekdayDateSeparator}${yearlessDayMonth}(?!\s+\d{4}(?![\p{L}\p{M}\p{N}_]))|${wrappedDatePattern(yearlessDayMonth)})`);
const explicitNamedDate = dayPhrase(namedDate, 'gu');
const beforeNamedDate = dayPhrase(String.raw`قبل\s+(?:(?:حلول|بداي[ةه])\s+)?(?:(?:يوم|تاريخ)\s+)?${namedDate}`);
const beforeDate = dayPhrase(String.raw`قبل\s+(?:(?:حلول|بداي[ةه])\s+)?(?:(?:يوم|تاريخ)\s+)?(?:${tomorrowWords}|اليوم|${weekdayNames.join('|')}|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}/\d{1,2}/\d{4})`);
const nextWeekdayWords = String.raw`(?:(?:اللي|الي)\s+)?(?:الجاي|جاي|القادم|المقبل)`;
const nextWeekday = new RegExp(String.raw`^\s+${nextWeekdayWords}(?![\p{L}\p{M}\p{N}_])`, 'u');
const pastWeekday = /^\s+(?:(?:اللي|الي)\s+)?(?:الماضي|السابق|فات)(?![\p{L}\p{M}\p{N}_])/u;
const morningWords = 'صباحا?|فجرا?';
const eveningWords = 'مساء|عصرا?|ظهرا?|ليلا?';
const periodWords = `${morningWords}|${eveningWords}`;
// A literal clock can be qualified as afternoon. The standalone phrase
// still describes a part of the day, not a clock.
const afternoonClockWords = String.raw`بعد${inlineSpace}ال[ظض]هر`;
const localMorningWords = 'ب?ال(?:صبح|صباح|فجر)';
const localEveningWords = 'العصر|ب?المسا(?:ء)?|بالليل';
const localDaypartWords = `${localMorningWords}|${localEveningWords}`;
const localClockQualifiers = `${afternoonClockWords}|${localDaypartWords}`;
const clockQualifierWords = `${periodWords}|${localClockQualifiers}`;
const workHoursBoundary = String.raw`(?:(?:قبل\s+(?:(?:بدء|بداي[ةه])\s+)?|بعد\s+(?:(?:نهاي[ةه]|انتهاء|ما\s+(?:يخلص|ينتهي))\s+)?|خلال\s+|اثناء\s+)(?:الدوام|دوام))`;
const prayerOrIftarBoundary = String.raw`(?:قبل|بعد)\s+(?:صلا[ةه]\s+(?:الفجر|الظهر|العصر|المغرب|العشاء|الجمع[ةه])|الافطار)`;
const deadlineBoundary = String.raw`قبل\s+(?:الظهر|وقت\s+الظهر|ما\s+ينتهي\s+الدوام)|(?:قبل\s+)?ب?(?:نهاي[ةه]|انتهاء|اخر)\s+(?:الدوام|دوام)|${workHoursBoundary}|${prayerOrIftarBoundary}`;
const boundaryWithoutClock = dayPhrase(deadlineBoundary);
// Match a day followed immediately by a time-of-day phrase, not a task
// subject like "تقرير الصبح" mentioning a period elsewhere in the request.
const approximateHourWords = String.raw`(?:عند|قبل|بعد)\s+(?:الفجر|ال[ظض]هر|العصر|المغرب|العشاء)|(?:(?:على|وقت)\s+|ع\s*)?ال[ظض]هر|(?:قبل|بعد)\s+الغروب|${localDaypartWords}`;
const dayWithApproximateHour = dayPhrase(String.raw`(?:${tomorrowWords}|اليوم|(?:${weekdayAlternation})(?:\s+${nextWeekdayWords})?|${standaloneDate})\s+(?:${approximateHourWords})`);
const writtenCountStems = new Map([
  ['ثلاث', 3], ['تلات', 3], ['اربع', 4], ['خمس', 5], ['ست', 6], ['سبع', 7],
  ['ثمان', 8], ['ثماني', 8], ['تمان', 8], ['تماني', 8], ['تسع', 9], ['عشر', 10],
]);
const writtenCount = String.raw`(?:${[...writtenCountStems.keys()].join('|')})(?:[ةه])?`;
const oneCalendarDay = String.raw`يوم${inlineSpace}واحد(?:ا)?`;
// An explicit calendar qualifier does not authorize a workday calculation
// or change the reference: the existing tail checks still apply after it.
const civilDayQualifier = String.raw`(?:${inlineSpace}تقويمي(?:ين|ان|[ةه]|ا)?)?`;
const calendarOffsetPhrase = String.raw`بعد\s+(?:يومين${civilDayQualifier}|(\d+|${writtenCount})\s+(?:ايام|يوما?)${civilDayQualifier}|(اسبوع(?:ين)?)|(${oneCalendarDay})${civilDayQualifier}|(\d+|${writtenCount})${inlineSpace}(?:اسابيع|اسبوعا?))`;
const calendarOffset = dayPhrase(calendarOffsetPhrase);
const weekWindowAmount = String.raw`(?:اسبوع(?:ين)?|(?:0*[1-9]\d*|${writtenCount})${inlineSpace}(?:اسابيع|اسبوعا?))`;
const withinCalendarWeeks = dayPhrase(String.raw`خلال${inlineSpace}${weekWindowAmount}`);
const offsetAnchorPrefix = String.raw`^(?:\s+من\s+(?:الان|اليوم)(?![\p{L}\p{M}\p{N}_]))?[\s،,.;؛!?؟]*`;
const approximateOffsetTail = new RegExp(String.raw`${offsetAnchorPrefix}(?:${approximateHourWords})(?![\p{L}\p{M}\p{N}_])`, 'u');
const calendarOffsetTail = new RegExp(String.raw`${offsetAnchorPrefix}(?:$|(?:عند\s+)?الساع[ةه](?![\p{L}\p{M}\p{N}_])|\d{1,2}:|(?:${periodWords}|${deadlineBoundary}|${approximateHourWords})(?![\p{L}\p{M}\p{N}_]))`, 'u');

const writtenHours = new Map([
  'الواحدة|واحدة|واحد', 'الثانية|اثنين|ثنتين|تنتين', 'الثالثة|ثلاثة|تلاتة',
  'الرابعة|اربعة', 'الخامسة|خمسة', 'السادسة|ستة', 'السابعة|سبعة',
  'الثامنة|ثمانية|تمانية', 'التاسعة|تسعة', 'العاشرة|عشرة',
  'الحادية عشرة|حداش', 'الثانية عشرة|تناش', 'الثالثة عشرة', 'الرابعة عشرة',
  'الخامسة عشرة', 'السادسة عشرة', 'السابعة عشرة', 'الثامنة عشرة', 'التاسعة عشرة',
  'العشرون', 'الحادية والعشرون', 'الثانية والعشرون', 'الثالثة والعشرون',
].flatMap((names, i) => names.split('|').map(name => [name, i + 1])));
// Prefer compound hours over their prefixes, and don't accept a partial word.
const hourWords = [...writtenHours.keys()].sort((a, b) => b.length - a.length)
  .map(name => name.replaceAll(' ', '\\s+')).join('|');
const namedHour = String.raw`(?:${hourWords})(?![\p{L}\p{M}\p{N}_])`;
// A bare number after "and" is a minute only when the time phrase ends there.
// "17 and 20 pages" must not quietly move a 17:00 deadline to 17:20.
// Written quantities must have an explicit minute unit. Reuse the
// small count vocabulary without broadening calendar-day parsing.
const writtenMinuteTens = new Map([['عشرين',20],['عشرون',20],['ثلاثين',30],['تلاتين',30],['ثلاثون',30],
  ['اربعين',40],['اربعون',40],['خمسين',50],['خمسون',50],['ستين',60],['ستون',60],
  ['سبعين',70],['سبعون',70],['ثمانين',80],['ثمانون',80],['تسعين',90],['تسعون',90]]);
const minuteUnits = new Map([['واحد',1],['واحدة',1],['احد',1],['احدى',1],['اثنين',2],['اثنتين',2],
  ['اثنتا',2],['اثنا',2],['اثني',2],['اثنتي',2],['ثنتين',2],['تنتين',2]]);
for (const [stem, value] of writtenCountStems) {
  if (value < 10) for (const suffix of ['', 'ة', 'ه']) minuteUnits.set(stem + suffix, value);
}
const minuteUnitWords = [...minuteUnits.keys()].sort((a,b)=>b.length-a.length).join('|');
const minuteTensWords = [...writtenMinuteTens.keys()].join('|');
const minuteJoin = String.raw`[^\S\r\n\u2028\u2029]*و[^\S\r\n\u2028\u2029]*`;
const minuteCompound = String.raw`(?:${minuteUnitWords})${minuteJoin}(?:${minuteTensWords})`;
const minuteTeen = String.raw`(?:${minuteUnitWords})${inlineSpace}عشر[ةه]?`;
const writtenMinuteAmount = String.raw`(?:${minuteCompound}|${minuteTeen}|${writtenCount}|${minuteUnitWords}|${minuteTensWords})`;
const minuteAfterAnd = String.raw`و[^\S\r\n\u2028\u2029]*`;
const minuteUnit = String.raw`(?:دقيق[ةه]|دقائق|دقايق)`;
const singleOrDualMinutes = String.raw`(?:دقيق[ةه](?:${inlineSpace}واحد[ةه]?)?|دقيقت(?:ين|ان))`;
const writtenMinuteSuffix = String.raw`${minuteAfterAnd}(?:${writtenMinuteAmount}${inlineSpace}${minuteUnit}|${singleOrDualMinutes})(?![\p{L}\p{M}\p{N}_])`;
const numberedMinutes = String.raw`و\s*\d+(?:\s*(?:دقيق[ةه]|دقائق|دقايق)(?![\p{L}\p{M}\p{N}_])|(?=\s*(?:(?:${clockQualifierWords})(?![\p{L}\p{M}\p{N}_])|[.،,؛!?؟)]|$)))`;
// A third can describe part of a report. Accept it only where a clock can end.
const clockPhraseEnd = String.raw`(?=\s*(?:(?:${clockQualifierWords}|بتوقيت)(?![\p{L}\p{M}\p{N}_])|[.،,؛!?؟)]|$))`;
const thirdHourWords = String.raw`(?:و\s*|الا\s+)(?:ثلث|تلت)`;
const otherClockFractions = String.raw`و\s*(?:ال)?(?:نصف?|ربع)|الا\s+ربع`;
// Subtraction must name minutes, not pages or a condition.
const subtractionAmount = String.raw`(?:\d+|${writtenMinuteAmount})`;
const subtractionPrefix = String.raw`الا${inlineSpace}`;
const subtractMinutes = String.raw`${subtractionPrefix}(?:${subtractionAmount}${inlineSpace}${minuteUnit}|${singleOrDualMinutes})(?![\p{L}\p{M}\p{N}_])`;
const subtractionCount = new RegExp(String.raw`^${subtractionPrefix}(?:(${subtractionAmount})${inlineSpace}${minuteUnit}|(${singleOrDualMinutes}))$`, 'u');
const clockFraction = String.raw`${otherClockFractions}|${thirdHourWords}${clockPhraseEnd}|${subtractMinutes}|${writtenMinuteSuffix}|${numberedMinutes}`;
const writtenMinuteCount = new RegExp(String.raw`^${minuteAfterAnd}(${writtenMinuteAmount})${inlineSpace}${minuteUnit}$`, 'u');
const writtenSingleOrDual = new RegExp(String.raw`^${minuteAfterAnd}(${singleOrDualMinutes})$`, 'u');
const writtenCompoundCount = new RegExp(String.raw`^(${minuteUnitWords})${minuteJoin}(${minuteTensWords})$`, 'u');
const writtenTeenCount = new RegExp(String.raw`^(${minuteUnitWords})${inlineSpace}عشر[ةه]?$`, 'u');
function minuteWordValue(words) {
  const compound = writtenCompoundCount.exec(words);
  if (compound) return minuteUnits.get(compound[1]) + writtenMinuteTens.get(compound[2]);
  const teen = writtenTeenCount.exec(words);
  if (teen) return 10 + minuteUnits.get(teen[1]);
  return writtenMinuteTens.get(words) ?? minuteUnits.get(words) ??
    writtenCountStems.get(words.replace(/[ةه]$/u,'')) ?? 60;
}
const hourName = word => writtenHours.get(word?.replace(/\s+/gu, ' '));
const labeledClock = new RegExp(String.raw`الساع[ةه]\s*(\d[\d:]*|${namedHour})(?:\s*(${clockFraction})(?![\p{L}\p{M}\p{N}_]))?`, 'u');
const standaloneClock = new RegExp(String.raw`^(?:(الساع[ةه])\s*)?(\d{1,2}|${namedHour})(?:\s*(${clockFraction}))?(?:\s*(${clockQualifierWords}))?$`, 'u');
const standaloneNumericClock = new RegExp(String.raw`^(?:الساع[ةه]\s*)?([01]?\d|2[0-3]):([0-5]\d)(?:\s*(${clockQualifierWords}))?$`, 'u');
const standaloneClockPrefix = new RegExp(String.raw`^(${clockQualifierWords})${inlineSpace}(?:عند${inlineSpace})?`, 'u');
const clockPeriodBefore = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])(${periodWords})\s+(?:عند\s+)?$`, 'u');
const localClockPeriodBefore = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])(${localClockQualifiers})${inlineSpace}(?:عند${inlineSpace})?$`, 'u');
const clockPeriodAfter = new RegExp(String.raw`^\s*(${periodWords})(?![\p{L}\p{M}\p{N}_])`, 'u');
const localQualifierOnSameLine = new RegExp(String.raw`^${inlineSpace}((?:${localClockQualifiers}))(?![\p{L}\p{M}\p{N}_])`, 'u');
const adjacentClockQualifier = tail => clockPeriodAfter.exec(tail) ?? localQualifierOnSameLine.exec(tail);
const morningPhrase = dayPhrase(morningWords);
const eveningPhrase = dayPhrase(eveningWords);
const morningClockQualifier = new RegExp(`^(?:${morningWords}|${localMorningWords})$`, 'u');
const periodOf = word => !word ? null : morningClockQualifier.test(word) ? 'am' : 'pm';
const isNightBoundary = (word, hour) => hour === 12 && /^(?:ليل|بالليل)/u.test(word ?? '');

const incompatiblePeriod = (hour, period) => (hour === 0 && period === 'pm') || (hour > 12 && period === 'am');

function clockPeriod(text, match, hour) {
  const prefix = text.slice(0, match.index);
  const localBefore = !/[\r\n\u2028\u2029]/u.test(match[0]) && localClockPeriodBefore.exec(prefix)?.[1];
  const beforeWord = prefix.match(clockPeriodBefore)?.[1] ?? (localBefore || null);
  const tail = text.slice(match.index + match[0].length);
  const suffixPeriod = adjacentClockQualifier(tail);
  const afterWord = suffixPeriod?.[1];
  // In «٥:٣٠ صباحًا أو مساءً», both periods qualify the same clock.
  const alternative = suffixPeriod && /^[^\S\r\n]+او(?=[^\S\r\n]+)/u.exec(tail.slice(suffixPeriod[0].length));
  const second = alternative && adjacentClockQualifier(tail.slice(suffixPeriod[0].length + alternative[0].length))?.[1];
  if (second && (periodOf(afterWord) !== periodOf(second) ||
      isNightBoundary(afterWord, hour) !== isNightBoundary(second, hour))) return { period: null, conflictingPeriod: true };
  return clockQualifierPair(beforeWord, afterWord, hour);
}

function clockQualifierPair(beforeWord, afterWord, hour) {
  const before = periodOf(beforeWord);
  const after = periodOf(afterWord);
  const nightBefore = isNightBoundary(beforeWord, hour);
  const nightAfter = isNightBoundary(afterWord, hour);
  // Competing qualifiers next to the clock need clarification, including
  // "12 at night" versus a noon or morning qualifier.
  const period = after ?? before;
  if ((before != null && after != null && (before !== after || nightBefore !== nightAfter)) ||
      incompatiblePeriod(hour, period)) return { period: null, conflictingPeriod: true };
  // "12 at night" may refer to either end of the named date, never noon.
  if (nightBefore || nightAfter) return { period: null, nightBoundary: true };
  return { period, conflictingPeriod: false };
}

function civilOffsetDays(offset) {
  if (offset[3]) return 1;
  if (offset[2]) return offset[2] === 'اسبوعين' ? 14 : 7;
  const count = offset[4] ?? offset[1];
  const amount = writtenCountStems.get(count?.replace(/[ةه]$/u, '')) ?? Number(count ?? 2);
  return offset[4] === undefined ? amount : 7 * amount;
}

// Only compare a complete date explicitly attached to a calendar-day offset
// in its own clause, not a date belonging to a reference event or alternative.
const dateAttachedToOffset = new RegExp(String.raw`^${inlineSpace}(?:من${inlineSpace}(?:الان|اليوم)${inlineSpace})?(?:بتاريخ${inlineSpace}|الموافق${inlineSpace})?(${standaloneDate})(?![\p{L}\p{M}\p{N}_-])`, 'u');
const dateExplainedByOffset = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_/-])(${standaloneDate})${inlineSpace}(?:يعني|اي)${inlineSpace}$`, 'u');
function pairedOffsetDates(text, offset, anchor) {
  const attached = dateAttachedToOffset.exec(text.slice(offset.index + offset[0].length));
  const explained = dateExplainedByOffset.exec(text.slice(0, offset.index));
  return [attached, explained].filter(Boolean)
    .map(match => ordinaryCalendarCandidates(match[1], anchor)[0]).filter(Boolean);
}
function civilOffsetDateConflict(text, anchor) {
  const offset = calendarOffset.exec(text);
  if (!offset) return false;
  const days = civilOffsetDays(offset);
  if (!Number.isSafeInteger(days) || days < 1 || days > 366) return false;
  const expected = shiftDay(anchor, days);
  return pairedOffsetDates(text, offset, anchor).some(date => date !== expected);
}

function needsOffsetAnchor(text) {
  if (withinCalendarWeeks.test(text)) return true;
  const offset = calendarOffset.exec(text);
  if (!offset) return false;
  const tail = text.slice(offset.index + offset[0].length);
  return /^\s*(?:[,،]\s*)?(?:من|عمل|دوام|شغل)(?![\p{L}\p{M}\p{N}_])/u.test(tail)
    && !calendarOffsetTail.test(tail);
}

function compactDateBounds(text, match) {
  const end = match.index + match[0].length;
  const prefix = weekdayBeforeCompactDate.exec(text.slice(0, match.index));
  const closing = prefix?.groups.opening ? compactDateClosing.exec(text.slice(end)) : null;
  if (!prefix || (prefix.groups.opening && !closing)) return { start: match.index, end };
  return { start: prefix.index, end: end + (closing?.[0].length ?? 0), weekday: prefix.groups.weekday };
}

function numberedRelativeMonthDates([, days, next], anchor) {
  // Choose the month first; validating the written day avoids rollover.
  const month = new Date(anchor + 'T00:00:00Z');
  month.setUTCMonth(month.getUTCMonth() + (next ? 1 : 0), 1);
  return days.match(/\d+/gu).map(day => {
    const resolved = `${month.toISOString().slice(0, 7)}-${day.padStart(2, '0')}`;
    return validCalendarDay(resolved) ? resolved : null;
  });
}

function civilMonthEdge(anchor, monthsAhead, day) {
  // Day zero is the last day of the preceding month, including leap February.
  const month = new Date(anchor + 'T00:00:00Z');
  month.setUTCMonth(month.getUTCMonth() + monthsAhead, day);
  return month.toISOString().slice(0, 10);
}

function civilBoundaryMatches(text, anchor) {
  return civilBoundaries.flatMap(({ pattern, resolve }) => {
    const matches = [...text.matchAll(pattern)];
    if (!matches.length) return [];
    const date = resolve(anchor);
    return matches.map(match => ({ match, date: validCalendarDay(date) ? date : null }));
  });
}

function calendarCandidates(text, anchor) {
  const compactNamed = [...text.matchAll(compactNamedCalendarDays)];
  const numbered = [...text.matchAll(numberedMonthDay)];
  const boundaries = civilBoundaryMatches(text, anchor);
  // Don't reinterpret the attached weekday, "today", or the last date as another option.
  let outside = text;
  const obscured = [
    ...compactNamed.map(match => compactDateBounds(text, match)),
    ...numbered.map(match => compactDateBounds(text, match)).filter(bounds => bounds.weekday),
    ...boundaries.map(({ match }) => compactDateBounds(text, match)).filter(bounds => bounds.weekday),
  ].sort((a, b) => b.start - a.start);
  for (const { start, end } of obscured) {
    outside = outside.slice(0, start) + ' ' + outside.slice(end);
  }
  const candidates = ordinaryCalendarCandidates(outside, anchor);
  for (const match of compactNamed) {
    const [, days, name, year] = match;
    const suffix = text.slice(match.index + match[0].length);
    if (!year || cutoffBeforeCompactDate.test(text.slice(0, compactDateBounds(text, match).start)) || hasOtherEventMention(text) ||
        /^\s+(?:ه|هجري)(?![\p{L}\p{M}\p{N}_])/u.test(suffix)) {
      candidates.push(null);
      continue;
    }
    const month = gregorianMonths.get(name.replace(/\s+/gu, ' ')).padStart(2, '0');
    for (const day of days.match(/\d+/gu)) {
      const resolved = `${year}-${month}-${day.padStart(2, '0')}`;
      candidates.push(validCalendarDay(resolved) ? resolved : null);
    }
  }
  // A different calendar is an unresolved date, not a Gregorian fallback.
  if (nonCivilMonthDay.test(text) || unresolvedAnnualBoundary.test(text)) candidates.push(null);
  if (!boundaries.length && !numbered.length) return candidates;
  // A cutoff or another event's date is not a delivery date.
  if (beforeCalendarBoundaryDay.test(text) || hasOtherEventMention(text)) return [...candidates, null];
  for (const { date } of boundaries) candidates.push(date);
  for (const match of numbered) candidates.push(...numberedRelativeMonthDates(match, anchor));
  return candidates;
}

function ordinaryCalendarCandidates(text, anchor) {
  const explicit = [
    ...[...text.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/gu)].map(([, year, month, day]) => [year, month, day]),
    ...[...text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/gu)].map(([, day, month, year]) => [year, month, day]),
    ...[...text.matchAll(explicitNamedDate)].map(match => {
      const [, day, month, year] = match;
      const suffix = text.slice(match.index + match[0].length);
      if (beforeNamedDate.test(text) || hasOtherEventMention(text) || /^\s+(?:ه|هجري)(?![\p{L}\p{M}\p{N}_])/u.test(suffix)) {
        return null;
      }
      return [year, gregorianMonths.get(month.replace(/\s+/gu, ' ')), day];
    }),
  ];
  const offset = calendarOffset.exec(text);
  // A relative week and a written date may disagree. Accept only one
  // complete, explicitly paired date that matches the civil offset.
  if (explicit.length && (offset?.[2] || offset?.[4] !== undefined)) {
    const days = civilOffsetDays(offset);
    const paired = pairedOffsetDates(text, offset, anchor);
    if (!Number.isSafeInteger(days) || days < 1 || days > 366 || explicit.length !== 1 ||
        paired.length !== 1 || paired[0] !== shiftDay(anchor, days)) return [null];
  }
  if (explicit.length) return explicit.map(candidate => {
    if (!candidate) return null;
    const [year, month, day] = candidate;
    const value = year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0');
    return validCalendarDay(value) ? value : null;
  });
  if (offset) {
    // Apply only calendar days from the message. Don't guess another event's
    // date or interpret working days as calendar days.
    const days = civilOffsetDays(offset);
    if (!Number.isSafeInteger(days) || days < 1 || days > 366
        || !calendarOffsetTail.test(text.slice(offset.index + offset[0].length))) return [null];
    const day = shiftDay(anchor, days);
    return [validCalendarDay(day) ? day : null];
  }
  if (afterTomorrow.test(text)) return [shiftDay(anchor, 2)];
  if (tomorrow.test(text)) return [shiftDay(anchor, 1)];
  if (today.test(text)) return [anchor];
  const currentDay = new Date(anchor + 'T00:00:00Z').getUTCDay();
  let mentionedPast = false;
  for (const [weekday, pattern] of weekdays.entries()) {
    for (const match of text.matchAll(pattern)) {
      const suffix = text.slice(match.index + match[0].length);
      // An old weekday can describe a report, not schedule a new deadline.
      if (pastWeekday.test(suffix)) { mentionedPast = true; continue; }
      const nearest = (weekday + 7 - currentDay) % 7;
      return [shiftDay(anchor, nearest === 0 && nextWeekday.test(suffix) ? 7 : nearest)];
    }
  }
  return mentionedPast ? [null] : [];
}

const hourIn24 = (hour, period) => period === 'am' ? hour % 12 : period === 'pm' ? hour % 12 + 12 : hour;

function finish(draft) {
  if (draft.clockBoundReview && (draft.nightBoundary || (draft.day && draft.period && draft.hour !== null))) {
    const { clockBoundReview, ...resolved } = draft;
    draft = resolved;
  }
  if ((draft.clockRangeReview || draft.replacedClockReview || draft.invalidCorrectionClockReview) && (draft.hour !== null || draft.period !== null)) {
    // Once a new hour or period is selected, don't carry the old ambiguity into the new draft.
    const { clockRangeReview, replacedClockReview, invalidCorrectionClockReview, ...chosen } = draft;
    draft = chosen;
  }
  if (draft.day && draft.period && draft.hour !== null) {
    if (draft.zoneReview) {
      const { zoneReview, ...resolved } = draft;
      draft = resolved;
    }
    let day = draft.day;
    let hour = hourIn24(draft.hour, draft.period);
    if (draft.beforeHour) {
      // A quarter to midnight belongs to the preceding local date.
      if (hour === 0) day = shiftDay(day, -1);
      hour = (hour + 23) % 24;
    }
    const matches = instants(day, hour, draft.minute);
    if (matches.length === 1) return { dueAt: matches[0], draft: null };
    // A repeated local hour needs an explicit choice. For a skipped hour,
    // offer the same minute in the adjacent valid hours.
    const alternatives = matches.length ? matches : [
      ...instants(day, hour - 1, draft.minute),
      ...instants(day, hour + 1, draft.minute),
    ];
    return { dueAt: null, draft: { ...draft, alternatives, repeated: matches.length > 1 } };
  }
  return { dueAt: null, draft };
}

function startDue(anchorIso) {
  const anchor = Date.parse(anchorIso);
  if (!Number.isFinite(anchor)) return { dueAt: null, draft: null };
  const page = jerusalem.format(anchor).slice(0, 10);
  return { dueAt: null, draft: { page, day: null, hour: null, minute: 0, period: null } };
}

function spokenMinutes(tail) {
  const beforeHour = tail?.startsWith('الا');
  const subtracted = subtractionCount.exec(tail ?? '');
  if (subtracted) {
    const [, count, singleOrDual] = subtracted;
    const subtraction = count != null ? (/^\d+$/u.test(count) ? Number(count) : minuteWordValue(count))
      : singleOrDual.startsWith('دقيقت') ? 2 : 1;
    // 60 is the invalid-minute sentinel used by both clock entry paths.
    return { beforeHour: true, minute: subtraction > 0 && subtraction < 60 ? 60 - subtraction : 60 };
  }
  const written = writtenMinuteCount.exec(tail ?? '')?.[1];
  if (written != null) return { beforeHour: false, minute: minuteWordValue(written) };
  const singleOrDual = writtenSingleOrDual.exec(tail ?? '')?.[1];
  if (singleOrDual != null) return { beforeHour: false, minute: singleOrDual.startsWith('دقيقت') ? 2 : 1 };
  const digits = tail?.match(/^و\s*(\d+)/u)?.[1];
  const third = /(?:ثلث|تلت)$/u.test(tail ?? '');
  const minute = digits != null ? Number(digits) : third ? (beforeHour ? 40 : 20)
    : beforeHour ? 45 : tail?.endsWith('ربع') ? 15 : tail ? 30 : 0;
  return { beforeHour, minute };
}

function finishExactClock(draft, hour, minute) {
  const { beforeHour, nightBoundary, ...base } = draft;
  return finish({ ...base, hour: Number(hour), minute: Number(minute), period: '24h' });
}

function freshClockDraft(draft) {
  const checked = (draft.alternatives || draft.nightBoundary) ? readDueDraft(JSON.stringify(draft)) : draft;
  if (!checked) return null;
  const { alternatives, repeated, beforeHour, nightBoundary, zoneReview, ...rest } = checked;
  return { ...rest, hour: null, minute: 0, period: null };
}

function preciseClockResult(parsed, day) {
  const candidates = parsed?.dueAt ? [parsed.dueAt] : parsed?.draft?.alternatives;
  return candidates?.length && (!day || candidates.every(iso => formatDeadline(Date.parse(iso)).slice(0, 10) === day))
    ? parsed : null;
}

function enterDueDate(draft, text) {
  if (!draft || typeof text !== 'string') return null;
  const replacingClockChange = !!draft.alternatives;
  if (replacingClockChange) {
    draft = freshClockDraft(draft);
    if (!draft) return null;
  }
  const normalized = normalize(text.trim());
  const withoutZone = normalized.replace(localReplyZone, '');
  // A Jerusalem suffix is valid only when paired with an exact local clock.
  const choice = withoutZone.match(typedCalendarReply) ?? withoutZone.match(typedCalendarSpokenReply);
  if (!choice?.groups) return null;
  const { date, hour, minute, spoken } = choice.groups;
  // A chosen day needs an explicit replacement clock as well as a new date.
  if (hour == null && spoken == null && (draft.day || withoutZone !== normalized)) return null;
  const [day] = calendarCandidates(date, draft.page);
  if (!day || day.startsWith('0000-')) return null;
  const { calendarChoices, weekdayReview, yearReview, rangeReview, calendarReview, negatedReview, elapsedReview, offsetConflictReview, deliveryConflictReview, replacedDayReview, invalidCorrectionDateReview, ...base } = draft;
  const dated = { ...base, day };
  if (spoken == null) return hour == null ? finish(dated) : finishExactClock(dated, hour, minute);
  // When replying with a date and time together, the clock cannot borrow
  // an old hour or period. Only a complete new time (or DST choice) may apply.
  const parsed = enterNormalizedDueTime(freshClockDraft(dated), spoken);
  return preciseClockResult(parsed, replacingClockChange ? day : undefined);
}

function enterDueTime(draft, text) {
  if (!draft?.day || typeof text !== 'string') return null;
  const normalized = normalize(text.trim()).replace(localReplyZone, '');
  if (draft.alternatives || draft.nightBoundary || draft.beforeHour) {
    // Replacing the clock must not inherit the old period or subtraction,
    // or silently move to a different day.
    const fresh = freshClockDraft(draft);
    return fresh ? preciseClockResult(enterNormalizedDueTime(fresh, normalized), fresh.day) : null;
  }
  if (draft.hour !== null) return null;
  return enterNormalizedDueTime(draft, normalized);
}

function enterNormalizedDueTime(draft, normalized) {
  const prefix = standaloneClockPrefix.exec(normalized);
  // The whole reply must still be a clock, not a sentence or a second line.
  if (prefix && /[\r\n\u2028\u2029]/u.test(normalized)) return null;
  const standalone = prefix ? normalized.slice(prefix[0].length) : normalized;
  const before = prefix?.[1];
  const clock = standalone.match(standaloneNumericClock);
  if (clock) {
    const [, rawHour, rawMinute, qualifier] = clock;
    if (!before && !qualifier) return finishExactClock(draft, rawHour, rawMinute);
    const hour = Number(rawHour), minute = Number(rawMinute);
    const { period, conflictingPeriod, nightBoundary } = clockQualifierPair(before, qualifier, hour);
    if (conflictingPeriod) return null;
    if (nightBoundary) {
      const { beforeHour, ...base } = draft;
      return finish({ ...base, hour, minute, period: null, nightBoundary: true });
    }
    const wallHour = hour === 0 || hour > 12 ? hour : hour % 12 + (period === 'pm' ? 12 : 0);
    return finishExactClock(draft, wallHour, minute);
  }
  // Accept only a standalone time in a reply; don't treat other messages as a deadline.
  const spoken = standalone.match(standaloneClock);
  if (!spoken) return null;
  const [, label, rawHour, fraction, qualifier] = spoken;
  if (!label && !fraction && !before && !qualifier && !draft.period) return null;
  const hour = hourName(rawHour) ?? Number(rawHour);
  const { beforeHour, minute } = spokenMinutes(fraction);
  const { period: qualifiedPeriod, conflictingPeriod, nightBoundary } = clockQualifierPair(before, qualifier, hour);
  if (hour > 23 || minute > 59 || conflictingPeriod) return null;
  const period = hour === 0 || hour > 12 ? '24h' : nightBoundary ? null : qualifiedPeriod ?? draft.period;
  return finish({ ...draft, hour, minute, period, ...(beforeHour ? { beforeHour } : {}),
    ...(nightBoundary ? { nightBoundary: true } : {}) });
}

function findClock(text) {
  // Read the whole clock token before validating it, so a typo cannot look
  // like a day-only deadline or a valid substring of the time.
  return text.match(labeledClock)
    ?? text.match(/(?<!:)\b(\d{1,2}:[\d:]*)(?![\w:])/);
}

function readClock(text, match) {
  const clockText = match?.[1];
  const clock = clockText?.match(/^(\d{1,2})(?::(\d{2}))?$/);
  const hour = hourName(clockText) ?? Number(clock?.[1]);
  const fraction = match?.[2];
  const { beforeHour, minute: spokenMinute } = spokenMinutes(fraction);
  const minute = clock?.[2] == null ? spokenMinute : Number(clock[2]);
  const conflictingMinutes = clock?.[2] != null && fraction != null;
  const choice = match ? clockPeriod(text, match, hour)
    : { period: morningPhrase.test(text) ? 'am' : eveningPhrase.test(text) ? 'pm' : null, nightBoundary: false };
  return { clockText, hour, beforeHour, minute, conflictingMinutes, ...choice };
}

function clockKey({ hour, beforeHour, minute, period, conflictingMinutes, conflictingPeriod, nightBoundary }) {
  const qualifier = hour === 0 || hour > 12 ? '24h' : period;
  const wallHour = qualifier === 'am' ? hour % 12 : qualifier === 'pm' ? hour % 12 + 12 : hour;
  return JSON.stringify([wallHour, minute, !!qualifier, !!beforeHour, conflictingMinutes, !!conflictingPeriod, !!nightBoundary]);
}

const jerusalemIanaName = 'Asia/Jerusalem';
const jerusalemZoneNames = `القدس|${jerusalemIanaName}`;
const statedZonePrefix = String.raw`(?:بتوقيت|بالتوقيت|حسب\s+توقيت)\s+`;
const statedZone = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])${statedZonePrefix}(${jerusalemIanaName}|[\p{L}\p{M}]+)`, 'giu');
const localReplyZone = new RegExp(String.raw`[^\S\r\n]+${statedZonePrefix}(?:${jerusalemZoneNames})$`, 'iu');
const isJerusalemZone = new RegExp(String.raw`^(?:${jerusalemZoneNames})$`, 'iu');
const replyNamedZone = new RegExp(String.raw`[^\S\r\n]+${statedZonePrefix}([\p{L}\p{M}]+(?:/[\p{L}\p{M}_]+)?)$`, 'iu');
// ISO-style suffixes may touch HH:MM. A spoken clock needs a space;
// require a signed offset, not a bare number that could be part of the date.
const replyOffsetMinutes = String.raw`[+−-](?:0\d|1[0-4]):?[0-5]\d`;
const replyNamedOffset = String.raw`(?:UTC|GMT)(?:${replyOffsetMinutes}|[+−-](?:0?\d|1[0-4]))?`;
const clockOffsetToken = String.raw`(?:Z|${replyNamedOffset}|${replyOffsetMinutes})`;
const clockOffsetSpace = String.raw`[^\S\r\n\u2028\u2029]*`;
// Treat only a complete offset annotation as a zone, not arbitrary notes
// in parentheses such as a file format or a quoted example.
const wrappedClockOffset = String.raw`\(${clockOffsetSpace}${clockOffsetToken}${clockOffsetSpace}\)`;
const replyZoneOffset = new RegExp(String.raw`(?:(?<=\d:\d{2})${clockOffsetSpace}|${inlineSpace})(?:${clockOffsetToken}|${wrappedClockOffset})$`, 'iu');

const replyZoneBeforeTime = new RegExp(String.raw`^(?:(?:${replyNamedOffset}|${replyOffsetMinutes}|${wrappedClockOffset})|(?:بتوقيت|بالتوقيت|حسب${inlineSpace}توقيت)${inlineSpace}(?<zoneName>[\p{L}\p{M}]+(?:/[\p{L}\p{M}_]+)?))${inlineSpace}(?:عند${inlineSpace})?`, 'iu');
function hasForeignReplyPrefix(draft, normalized) {
  const full = typedCalendarSpokenReply.exec(normalized)?.groups;
  const time = full?.spoken ?? normalized;
  const zone = replyZoneBeforeTime.exec(time);
  if (!zone || isJerusalemZone.test(zone.groups.zoneName ?? '')) return false;
  const clock = time.slice(zone[0].length);
  if (/[\r\n\u2028\u2029]/u.test(clock)) return false;
  const exact = full ? enterDueDate(draft, full.date + ' ' + clock) : enterDueTime(draft, clock);
  return Boolean(exact?.dueAt || exact?.draft?.alternatives);
}

// Only diagnose an otherwise valid deadline reply; never use the stripped
// value to save a time whose original timezone was different or ambiguous.
function deadlineReplyHasForeignZone(draft, text) {
  const normalized = normalize(text.trim());
  if (hasForeignReplyPrefix(draft, normalized)) return true;
  const named = replyNamedZone.exec(normalized);
  if (named && isJerusalemZone.test(named[1])) return false;
  const zone = named ?? replyZoneOffset.exec(normalized);
  if (!zone) return false;
  const localLookingText = normalized.slice(0, zone.index);
  if (typedCalendarReply.exec(localLookingText)?.groups?.hour != null || typedCalendarSpokenReply.test(localLookingText)) {
    return Boolean(enterDueDate(draft, localLookingText));
  }
  return Boolean(enterDueTime(draft, localLookingText));
}
const clockWithOffset = /(?<![\d:])\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?[^\S\r\n]*(?:Z|[+−-]\d{2}:?\d{2})(?![\p{L}\p{M}\p{N}_])/iu;
// A standalone zone abbreviation only qualifies a neighboring written clock.
const clockWithZoneName = /(?:(?<![\d:])\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?|(?<![\p{L}\p{M}\p{N}_])الساع[ةه][^\S\r\n]*\d{1,2})[^\S\r\n]*(?:UTC|GMT)(?![\p{L}\p{M}\p{N}_])/iu;
// Only treat a slash as a separator between explicit clocks, never inside
// a numeric date or alongside ordinary fractions in an assignment.
const exactClock = String.raw`(?:[01]?\d|2[0-3]):[0-5]\d`;
const exactClockOnly = new RegExp(`^${exactClock}$`, 'u');
function deadlineReplyClockOnly(text) {
  if (typeof text !== 'string' || /[\r\n\u2028\u2029]/u.test(text.trim())) return false;
  const local = normalize(text.trim()).replace(localReplyZone, '');
  if (exactClockOnly.test(local)) return true;
  const prefix = standaloneClockPrefix.exec(local);
  const spoken = standaloneClock.exec(prefix ? local.slice(prefix[0].length) : local);
  if (!spoken || (!prefix && !spoken[1] && !spoken[4])) return false;
  // Recognize a clock only. With a null day the parser cannot create an instant.
  const parsed = enterNormalizedDueTime({ page: '2000-01-01', day: null, hour: null, minute: 0, period: null }, local);
  return parsed?.draft?.hour != null;
}
// A delivery window isn't a choice of either endpoint. Bare numbers only
// count as times here when at least one endpoint has an explicit clock label.
const clockPeriodSuffix = String.raw`(?:(?:\s+(?:${periodWords})|${inlineSpace}(?:${localClockQualifiers}))(?![\p{L}\p{M}\p{N}_]))?`;
const rangeHour = String.raw`(?:${exactClock}|[01]?\d|2[0-3])${clockPeriodSuffix}`;
const rangeExactClock = String.raw`${exactClock}${clockPeriodSuffix}`;
const clockLabel = String.raw`الساع[ةه]\s*`;
// Accept a written-out hour only after a label, not a standalone ordinal.
const markedHourValue = String.raw`(?:${exactClock}|[01]?\d|2[0-3]|${namedHour})${clockPeriodSuffix}`;
const labeledRangeClock = String.raw`${clockLabel}${markedHourValue}`;
const clockRange = separator => String.raw`(?:(?:${clockLabel})?${rangeExactClock}${separator}(?:${clockLabel})?${rangeExactClock}|${labeledRangeClock}${separator}(?:${labeledRangeClock}|${rangeHour})|${rangeExactClock}${separator}${labeledRangeClock})`;
// The range separator itself can end a fraction. Require a marked clock
// at the other endpoint, so fractions of a report don't become time ranges.
const rangeSpokenClock = String.raw`(?:[01]?\d|2[0-3]|${namedHour})\s*(?:${otherClockFractions}|${thirdHourWords})(?![\p{L}\p{M}\p{N}_])${clockPeriodSuffix}`;
const fractionalClockRange = separator => String.raw`(?:(?:${clockLabel})?${rangeSpokenClock}${separator}(?:${labeledRangeClock}|${rangeExactClock}|(?:ال)?(?:[01]?\d|2[0-3])${clockPeriodSuffix}${clockPhraseEnd})|(?:${labeledRangeClock}|${rangeExactClock})${separator}(?:${clockLabel})?${rangeSpokenClock}${clockPhraseEnd})`;
const betweenClockSeparator = String.raw`\s*و\s*`;
const fromClockSeparator = String.raw`\s+الى\s+`;
// Trust one unmarked endpoint only next to a written clock and an
// explicit range connector. A unit or decimal is not a closing hour.
const markedRangeClock = String.raw`(?:${labeledRangeClock}|${rangeExactClock})`;
const rangeWordConnector = String.raw`${inlineSpace}(?:الى|حتى|لحد|لغاي[ةه])${inlineSpace}`;
const dateRangeConnector = String.raw`(?:${rangeWordConnector}|[^\S\r\n\u2028\u2029]*[-–—][^\S\r\n\u2028\u2029]*)`;
const numberedDaySpanSeparator = String.raw`(?:${inlineSpace}و[^\S\r\n\u2028\u2029]*|${dateRangeConnector})`;
const dayEndpointClock = String.raw`(?:${inlineSpace}${markedRangeClock})?`;
const daySpanQualifier = String.raw`(?:من${inlineSpace}${calendarUnit}|(?:من${inlineSpace})?(?:${namedCalendarMonths(inlineSpace)}))`;
// A calendar-qualified range or conjunction isn't a list of selectable
// deadlines. Only a written clock may sit between an endpoint and its qualifier.
const numberedCalendarDaySpan = dayPhrase(
  String.raw`(?:اليوم${inlineSpace}\d+|(?:من|بين)${inlineSpace}${nextListDay})${dayEndpointClock}${numberedDaySpanSeparator}${nextListDay}${dayEndpointClock}${inlineSpace}${daySpanQualifier}`);
const fullDateEndpoint = String.raw`(?:يوم${inlineSpace})?${standaloneDate}`;
const weekdayEndpointSuffix = String.raw`(?:${inlineSpace}(?:${nextWeekdayWords})[ةه]?)?`;
const relativeDayEndpoint = String.raw`(?:اليوم|(?:بعد${inlineSpace})?(?:${tomorrowWords})|(?:يوم${inlineSpace})?(?:${weekdayAlternation})${weekdayEndpointSuffix})`;
// A number or named hour and optional fraction need a day and period
// on the same line. Reuse the clock grammar rather than treating counts as minutes.
const inlineClockFraction = clockFraction.replaceAll(String.raw`\s`, String.raw`[^\S\r\n\u2028\u2029]`);
const inlineClockFractionGap = String.raw`[^\S\r\n\u2028\u2029]*`;
const inlineNamedHour = namedHour.replaceAll(String.raw`\s`, String.raw`[^\S\r\n\u2028\u2029]`);
const bareClockAtom = String.raw`(?<clock>(?<hour>\d{1,2}|${inlineNamedHour})(?:${inlineClockFractionGap}(?<fraction>${inlineClockFraction}))?)`;
const adjacentClockPeriod = String.raw`${inlineSpace}(?:${clockQualifierWords})(?![\p{L}\p{M}\p{N}_])`;
const dateAdjacentClock = dayPhrase(String.raw`(?:${fullDateEndpoint}|${relativeDayEndpoint})${inlineSpace}${bareClockAtom}(?=${adjacentClockPeriod})`, 'gu');
// An explicit minute unit identifies a clock even without «الساعة».
// Unqualified hours 1–12 still require a period; counts without the unit do not.
const unmarkedMinuteHour = String.raw`(?:[01]?\d|2[0-3]|${inlineNamedHour})`;
const explicitMinuteFraction = String.raw`(?:${subtractMinutes}|${writtenMinuteSuffix}|${minuteAfterAnd}\d+${inlineClockFractionGap}${minuteUnit}(?![\p{L}\p{M}\p{N}_]))`;
const explicitMinuteClock = new RegExp(String.raw`^${explicitMinuteFraction}$`, 'u');
const explicitMinuteAtom = String.raw`(?:${unmarkedMinuteHour}${inlineSpace}${explicitMinuteFraction})`;
const alternateExplicitMinuteClock = new RegExp(String.raw`^${inlineClockFractionGap}[،,]?${inlineClockFractionGap}(?:او|بدل(?:ا${inlineSpace}من)?|/)\s*${explicitMinuteAtom}`, 'u');
const dateAdjacentExplicitMinutes = dayPhrase(String.raw`(?:${fullDateEndpoint}|${relativeDayEndpoint})${inlineSpace}(?<clock>(?<hour>${unmarkedMinuteHour})${inlineSpace}(?<fraction>${explicitMinuteFraction}))`, 'gu');
function bareClockMatch(match) {
  const { clock, hour, fraction } = match.groups;
  return Object.assign([clock, hour, fraction], { index: match.index + match[0].length - clock.length });
}
function dateAdjacentClocks(text) {
  const clocks = new Map();
  for (const pattern of [dateAdjacentExplicitMinutes, dateAdjacentClock]) {
    for (const match of text.matchAll(pattern)) {
      if (/[\r\n\u2028\u2029]/u.test(match[0])) continue;
      const clock = bareClockMatch(match);
      // A clock with a qualifier can match both patterns.
      clocks.set(clock.index, clock);
    }
  }
  return [...clocks.values()].sort((a, b) => a.index - b.index);
}

// Inspect only the text immediately after a recognized clock. The period
// may come after its minutes, before the explicit timezone abbreviation.
const sameLineJerusalem = String.raw`(?:بتوقيت|بالتوقيت|حسب${inlineSpace}توقيت)${inlineSpace}(?:${jerusalemZoneNames})(?![\p{L}\p{M}\p{N}_])`;
const spokenClockZoneTail = new RegExp(String.raw`^(?:${adjacentClockPeriod})?(?:${inlineSpace}${clockOffsetToken}(?![\p{L}\p{M}\p{N}_:+−-])|(?:${inlineSpace}${sameLineJerusalem})?${clockOffsetSpace}${wrappedClockOffset})`, 'iu');
const clockHasZoneTail = (text, match) => spokenClockZoneTail.test(text.slice(match.index + match[0].length));
const zoneBeforeClock = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_:+−-])(?:${replyNamedOffset}|${replyOffsetMinutes}|${wrappedClockOffset})${inlineSpace}(?:(?:${clockQualifierWords})${inlineSpace})?(?:عند${inlineSpace})?$`, 'iu');
const allLabeledClocks = new RegExp(labeledClock.source, 'gu');
// An offset with a colon is not itself a clock for the adjacency check.
const allUnlabelledExactClocks = /(?<![\d:+−-])(?:[01]?\d|2[0-3]):[0-5]\d(?![\w:])/gu;
const clockBoundPrefix = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])(?:قبل|بعد)${inlineSpace}$`, 'u');
const dateAdjacentBareClockBound = dayPhrase(String.raw`(?:${fullDateEndpoint}|${relativeDayEndpoint})${inlineSpace}(?:قبل|بعد)${inlineSpace}(?:${explicitMinuteAtom}|${bareClockAtom}(?=${adjacentClockPeriod}))`, 'gu');
function hasClockBound(text, day) {
  const isBound = match => !/[\r\n\u2028\u2029]/u.test(match[0]) && clockBoundPrefix.test(text.slice(0, match.index));
  for (const matches of [text.matchAll(allLabeledClocks), text.matchAll(allUnlabelledExactClocks)]) {
    for (const match of matches) if (isBound(match)) return true;
  }
  if (day) {
    for (const match of text.matchAll(dateAdjacentBareClockBound)) {
      if (!/[\r\n\u2028\u2029]/u.test(match[0])) return true;
    }
  }
  return false;
}

// An approximate hour may identify the right day but cannot set a reminder.
const approximateClockWord = String.raw`(?:حوالي|حوالى|قراب[ةه]|تقريبا)`;
const approximateClockPrefix = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])${approximateClockWord}${inlineSpace}$`, 'u');
const approximateClockSuffix = new RegExp(String.raw`^(?:${adjacentClockPeriod})?${inlineSpace}${approximateClockWord}(?![\p{L}\p{M}\p{N}_])`, 'u');
const approximateBareClock = dayPhrase(String.raw`(?:${fullDateEndpoint}|${relativeDayEndpoint})${inlineSpace}${approximateClockWord}${inlineSpace}(?:${explicitMinuteAtom}|${bareClockAtom}(?=${adjacentClockPeriod}))`);
const approximateLabeledClock = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])الساع[ةه]${inlineSpace}${approximateClockWord}${inlineSpace}(?:${exactClock}|${bareClockAtom})(?![\p{L}\p{M}\p{N}_:])`, 'u');
const approximatePageCountSuffix = new RegExp(String.raw`^(?:${adjacentClockPeriod})?${inlineSpace}${approximateClockWord}${inlineSpace}\d+${inlineSpace}(?:صفح[ةه]|صفحات|ورق[ةه]|اوراق)(?![\p{L}\p{M}\p{N}_])`, 'u');
function isApproximateDeliveryClock(text, clock, day) {
  if (!clock) return !hasOtherEventMention(text) &&
    (approximateLabeledClock.test(text) || (day != null && approximateBareClock.test(text)));
  const tail = text.slice(clock.index + clock[0].length);
  return !/[\r\n\u2028\u2029]/u.test(clock[0]) && (
    approximateClockPrefix.test(text.slice(0, clock.index)) ||
    (approximateClockSuffix.test(tail) && !approximatePageCountSuffix.test(tail))
  );
}

function someClockHasZone(text, bareClocks) {
  const groups = [text.matchAll(allLabeledClocks), text.matchAll(allUnlabelledExactClocks), bareClocks];
  for (const clocks of groups) {
    for (const match of clocks) {
      if (clockHasZoneTail(text, match) ||
          (!/[\r\n\u2028\u2029]/u.test(match[0]) && zoneBeforeClock.test(text.slice(0, match.index)))) return true;
    }
  }
  return false;
}
const weekEnd = String.raw`(?:نهاي[ةه]|اخر)${inlineSpace}الاسبوع`;
const mixedDateEndpoint = String.raw`(?:${fullDateEndpoint}|${calendarBoundaryPhrase}|${calendarOffsetPhrase}|${weekEnd}|${relativeDayEndpoint})`;
// A direct negation of a day or written clock cannot authorize a reminder.
// Allow short timing qualifiers before the rejected date or clock, but
// never skip arbitrary words (e.g. "لا تنس المرفق") or a line break.
const negatedDateQualifier = String.raw`(?:(?:بتاريخ|في|قبل)${inlineSpace})?(?:يوم${inlineSpace})?`;
const negatedDeadline = dayPhrase(String.raw`(?:مش|مو|ليس(?:ت)?|لا)${inlineSpace}${negatedDateQualifier}(?:${mixedDateEndpoint}|${markedRangeClock})`);
const weekdayStems = weekdayNames.map(name => name.slice(2)).join('|');
const colloquialDaySpanEnd = String.raw`ل(?:[^\S\r\n\u2028\u2029]*${mixedDateEndpoint}|ل(?:${weekdayStems})${weekdayEndpointSuffix})`;
const firstDateEndpoint = String.raw`${mixedDateEndpoint}${dayEndpointClock}`;
// A clock beside either of two replaced days might belong to the rejected
// option. Only recognize the connector between explicit calendar endpoints.
// A comma is a pause within this correction, not a license to join
// independently written sentences or different lines.
const replacementSeam = String.raw`(?:${inlineSpace}|[^\S\r\n\u2028\u2029]*[،,][^\S\r\n\u2028\u2029]*)`;
const replacementConnector = String.raw`${replacementSeam}بدلا?(?:${inlineSpace}من)?${replacementSeam}`;
const replacedCalendarDay = dayPhrase(String.raw`${firstDateEndpoint}${replacementConnector}${mixedDateEndpoint}`);
// Recognize the intent to correct even an invalid clock. Clock parsing
// still validates the ranges; a bare number without a label is not a clock.
const clockShapedCorrection = String.raw`(?:(?:الساع[ةه]${inlineSpace})?\d{1,2}:\d{1,2}|الساع[ةه]${inlineSpace}\d{1,2})(?![\p{L}\p{M}\p{N}_:])`;
// A malformed endpoint still invalidates the assumption that the other
// written clock is authorized. Leave the final time to the coordinator.
const replacementClockEndpoint = String.raw`(?:${markedRangeClock}|${clockShapedCorrection})`;
const replacedDeliveryClock = dayPhrase(String.raw`${replacementClockEndpoint}${replacementConnector}${replacementClockEndpoint}`);
// An explicit connector can join two days without a leading "from".
// "And" alone needs the opener, so independent clauses stay independent.
const calendarDaySpan = dayPhrase(
  String.raw`(?:(?:من|بين)${inlineSpace}${firstDateEndpoint}${numberedDaySpanSeparator}${mixedDateEndpoint}|${firstDateEndpoint}(?:${dateRangeConnector}${mixedDateEndpoint}|${inlineSpace}${colloquialDaySpanEnd}))`);
const bareRangeHour = String.raw`(?:[01]?\d|2[0-3])${clockPeriodSuffix}`;
const colloquialTill = String.raw`\s+(?:لحد|لغاي[ةه]|حتى)\s+`;
const markedTillClock = String.raw`(?:${colloquialTill}${markedRangeClock}|\s+للساع[ةه]\s*${markedHourValue})`;
const compactRangeEnd = String.raw`(?=\s*(?:\.(?!\d)|[،,؛;!?؟)]|$))`;
const colloquialFromClockRange = String.raw`(?:${markedRangeClock}${markedTillClock}${clockPhraseEnd}|${bareRangeHour}${markedTillClock}${compactRangeEnd}|${markedRangeClock}${colloquialTill}${bareRangeHour}${compactRangeEnd})`;
const periodMarkedHour = String.raw`(?:[01]?\d|2[0-3]|${namedHour})(?:${inlineClockFractionGap}(?:${inlineClockFraction}))?${inlineSpace}(?:${clockQualifierWords})`;
const writtenRangeEndpoint = String.raw`(?:${markedRangeClock}|${periodMarkedHour})`;
const replacedBareClock = dayPhrase(String.raw`${periodMarkedHour}${replacementConnector}${periodMarkedHour}`);
// Both clocks do not need a label, but the unlabelled endpoint must have
// a period. Keep amounts such as "instead of six pages" outside the pair.
const markedReplacementClock = String.raw`(?:${clockLabel}${periodMarkedHour}|${replacementClockEndpoint})`
  .replaceAll(String.raw`\s`, String.raw`[^\S\r\n\u2028\u2029]`);
const replacedMixedClock = dayPhrase(String.raw`(?:${markedReplacementClock}${replacementConnector}${periodMarkedHour}|${periodMarkedHour}${replacementConnector}${markedReplacementClock})`);
// Two marked clocks can appear in prose. One unmarked hour needs a word
// separator and a closed phrase, so units and decimals aren't stripped.
const compactDeliveryClockRange = String.raw`${writtenRangeEndpoint}(?:${dateRangeConnector}${writtenRangeEndpoint}|${inlineSpace}للساع[ةه]\s*${markedHourValue})`;
const bareEndpointEnd = String.raw`(?:${compactRangeEnd}|(?=${inlineSpace}بتوقيت(?![\p{L}\p{M}\p{N}_])))`;
const abbreviatedClockRange = String.raw`(?:${writtenRangeEndpoint}${rangeWordConnector}${bareRangeHour}|${bareRangeHour}${rangeWordConnector}${writtenRangeEndpoint})${bareEndpointEnd}`;
// Written minute endpoints have their own unit, so a label or period is
// optional. Still require another recognizable clock, never a page count.
const explicitMinuteRangeEndpoint = String.raw`(?:${clockLabel})?${explicitMinuteAtom}${clockPeriodSuffix}`;
const explicitMinuteRange = separator => String.raw`(?:${explicitMinuteRangeEndpoint}${separator}(?:${explicitMinuteRangeEndpoint}|${writtenRangeEndpoint})|${writtenRangeEndpoint}${separator}${explicitMinuteRangeEndpoint})`;
const deliveryClockRange = dayPhrase(String.raw`(?:بين\s+(?:${explicitMinuteRange(betweenClockSeparator)}|${clockRange(betweenClockSeparator)}|${fractionalClockRange(betweenClockSeparator)})|من\s+(?:${explicitMinuteRange(rangeWordConnector)}|${clockRange(fromClockSeparator)}|${fractionalClockRange(fromClockSeparator)}|${colloquialFromClockRange})|${explicitMinuteRange(dateRangeConnector)}|${compactDeliveryClockRange}|${abbreviatedClockRange})`);
const rangeReplyEnd = String.raw`[^\S\r\n\u2028\u2029]*[.!؟?]*$`;
const dateRangeReply = new RegExp(String.raw`^(?:${calendarDaySpan.source}|${numberedCalendarDaySpan.source}(?:${inlineSpace}(?:القادم[ةه]?|المقبل[ةه]?|\d{4}))?)${dayEndpointClock}${rangeReplyEnd}`, 'u');
const clockRangeReply = new RegExp(String.raw`^${deliveryClockRange.source}${rangeReplyEnd}`, 'u');
function deadlineReplyRange(text) {
  const normalized = normalize(text.trim()).replace(localReplyZone, '');
  // Explain standalone deadline replies only, not prose that mentions a range.
  return dateRangeReply.test(normalized) ? 'date' : clockRangeReply.test(normalized) ? 'clock' : null;
}
const replyApproximatePrefix = new RegExp(String.raw`^(?:الساع[ةه]${inlineSpace})?${approximateClockWord}${inlineSpace}`, 'u');
const replyApproximateSuffix = new RegExp(String.raw`${inlineSpace}${approximateClockWord}$`, 'u');
function deadlineReplyApproximateTime(text) {
  const normalized = normalize(text.trim()).replace(localReplyZone, '').replace(/[.!؟?]+$/u, '').trim();
  if (/[\r\n\u2028\u2029]/u.test(normalized)) return false;
  const exact = normalized.replace(replyApproximatePrefix, '').replace(replyApproximateSuffix, '');
  if (exact === normalized) return false;
  const spoken = standaloneClock.exec(exact);
  return standaloneNumericClock.test(exact) || (!!spoken && (hourName(spoken[2]) ?? Number(spoken[2])) <= 23);
}
// An adjacent d/m can be a fraction. Without parentheses, require a deadline clock or the end of the text.
const shortNumericDate = String.raw`(?:0?[1-9]|[12]\d|3[01])/(?:0?[1-9]|1[0-2])`;
const shortDateTail = String.raw`(?=${inlineSpace}(?:(?:عند${inlineSpace})?الساع[ةه](?![\p{L}\p{M}\p{N}_])|${exactClock}(?![\p{L}\p{M}\p{N}_:]))|[\s،,.;؛!?؟]*$)`;
const weekdayWithShortDate = dayPhrase(String.raw`(?:${weekdayAlternation})(?:${weekdayDateSeparator}${shortNumericDate}${shortDateTail}|${wrappedDatePattern(shortNumericDate)})`);
const clockSlash = String.raw`(?<=(?<![\d:])${exactClock})[^\S\r\n]*/[^\S\r\n]*(?=(?:الساع[ةه][^\S\r\n]*)?${exactClock}(?![\p{L}\p{M}\p{N}_:]))`;
const alternativeDays = /(?<![\p{L}\p{M}\p{N}_])او(?![\p{L}\p{M}\p{N}_])/u;
const tonightOption = dayPhrase(String.raw`(?:الليل[ةه]|هالليل[ةه])(?=$|${inlineSpace}(?:الساع[ةه](?![\p{L}\p{M}\p{N}_])|\d{1,2}:))`);
// Skip only a written date/period introducer, not arbitrary prose from a title
// or an availability clause that happens to mention a date later on.
const dateOptionAtStart = new RegExp(String.raw`^[وف]?(?:(?:صباحا?|مساء|يوم|في|بتاريخ)${inlineSpace})?(?:${mixedDateEndpoint})(?![\p{L}\p{M}\p{N}_])`, 'u');
function splitOutsideNumberedCalendarDays(text, splitOn, keepSeparator) {
  const compact = [...text.matchAll(compactNumberedCalendarDays), ...text.matchAll(compactNamedCalendarDays)]
    .sort((a, b) => a.index - b.index);
  if (!compact.length && !keepSeparator) return text.split(splitOn);
  // Keep the shared qualifier and any preceding cutoff with the whole list.
  const clauses = [];
  let start = 0, index = 0;
  for (const separator of text.matchAll(new RegExp(splitOn.source, splitOn.flags + 'g'))) {
    while (compact[index] && compact[index].index + compact[index][0].length <= separator.index) index++;
    if (compact[index]?.index < separator.index || keepSeparator?.(separator)) continue;
    clauses.push(text.slice(start, separator.index));
    start = separator.index + separator[0].length;
  }
  clauses.push(text.slice(start));
  return clauses;
}

const sharedNumberedDayClock = new RegExp(
  String.raw`^${inlineSpace}الساع[ةه]${inlineSpace}${exactClock}(?:${inlineSpace}(?:صباحا?|مساء))?\s*[.!؟?]*\s*$`, 'u');
function hasSharedNumberedDayClock(text, dates) {
  if (dates.includes(null)) return false;
  const [list, extra] = [...text.matchAll(numberedMonthDay), ...text.matchAll(compactNamedCalendarDays)];
  if (!list || extra || list[1].match(/\d+/gu)?.length !== dates.length) return false;
  // Only a single written clock immediately after the complete list is shared.
  const bounds = compactDateBounds(text, list);
  return sharedNumberedDayClock.test(text.slice(bounds.end)) && !findClock(text.slice(0, bounds.start));
}
const inlineCorrection = String.raw`(?<![\p{L}\p{M}\p{N}_])(?:قصدي|اقصد)(?![\p{L}\p{M}\p{N}_])`;
const deliveryLabelBody = String.raw`[وف]?(?:(?:موعد\s+)?(?:ال)?تسليم|(?:اخر\s+(?:موعد|وقت)|(?:الموعد|الوقت)\s+النهائي)\s+(?:لل|ل|ال)?تسليم)(?![\p{L}\p{M}\p{N}_])`;
// An apology alone is not a correction. Normalize only one that directly
// introduces recognizable date/time wording, leaving the archived text intact.
// A named day/month must end the correction or introduce a marked clock.
// A slash date needs that clock to distinguish it from a fraction.
const yearlessCorrectionShape = String.raw`(?:${yearlessDayMonth}(?:${inlineSpace}${markedRangeClock}|(?=[^\S\r\n]*[.!؟?)]*$))|${shortNumericDate}${inlineSpace}${markedRangeClock})`;
const apologyWithTiming = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])(?:عفوا|اسف)(?:${inlineSpace}|[^\S\r\n]*[،,][^\S\r\n]*)(?=(?:${deliveryLabelBody}(?:${inlineSpace}|[^\S\r\n]*:[^\S\r\n]*))?(?:${mixedDateEndpoint}|${markedRangeClock}|${clockShapedCorrection}|${periodMarkedHour}|${yearlessCorrectionShape})(?![\p{L}\p{M}\p{N}_]))`, 'gu');
const inlineDayCorrection = new RegExp(inlineCorrection, 'u');
const yearlessCorrection = new RegExp(String.raw`^[^\S\r\n]*(?:${deliveryLabelBody}(?:${inlineSpace}|[^\S\r\n]*:[^\S\r\n]*))?${yearlessCorrectionShape}(?![\p{L}\p{M}\p{N}_:/])`, 'u');
const inlineClockChoices = new RegExp(String.raw`${inlineCorrection}|${clockSlash}`, 'u');
const numericCorrectionPrefix = new RegExp(String.raw`^[^\S\r\n]*(?:${deliveryLabelBody}(?:${inlineSpace}|[^\S\r\n]*:[^\S\r\n]*))?`, 'u');
const numericCorrectionClock = new RegExp(String.raw`^(?:الساع[ةه]${inlineSpace})?(\d{1,2}):(\d{1,2})(?![\p{L}\p{M}\p{N}_:])|^(?:الساع[ةه]${inlineSpace})(\d{1,2})(?![\p{L}\p{M}\p{N}_:])`, 'u');
const correctedBareClock = new RegExp(String.raw`^${bareClockAtom}(?=${adjacentClockPeriod}(?:${inlineSpace}(?:بتوقيت|UTC|GMT)(?![\p{L}\p{M}\p{N}_])|${inlineSpace}او${inlineSpace}|[.,،؛!?؟)]|[^\S\r\n\u2028\u2029]*$))`, 'iu');
// A complete, period-qualified clock directly after a correction may
// borrow the written day, not the original clock. Compare both before saving.
function colloquialCorrectionClocks(text) {
  const parts = text.split(inlineDayCorrection);
  if (parts.length < 2) return { clocks: [], foreign: false };
  let bare = false, foreign = false;
  const clocks = parts.flatMap((part, i) => {
    const clause = i ? part.replace(numericCorrectionPrefix, '') : part;
    const corrected = i ? correctedBareClock.exec(clause) : null;
    const adjacent = corrected ? bareClockMatch(corrected) : dateAdjacentClocks(clause)[0];
    const marked = findClock(clause);
    if (marked) return [readClock(clause, marked)];
    if (!adjacent) return [];
    bare = true;
    foreign ||= clockHasZoneTail(clause, adjacent);
    return [readClock(clause, adjacent)];
  });
  return { clocks: bare ? clocks : [], foreign };
}
function hasInvalidCorrectionClock(text) {
  return text.split(inlineDayCorrection).slice(1).some(clause => {
    const match = numericCorrectionClock.exec(clause.replace(numericCorrectionPrefix, ''));
    if (!match) return false;
    const [, hour, minute, labeledHour] = match;
    return hour === undefined ? Number(labeledHour) > 23
      : Number(hour) > 23 || Number(minute) > 59 || minute.length !== 2;
  });
}
// Only a complete Gregorian date directly attached to a correction can
// trigger this reason; dates in titles and incidental prose are not edits.
const completeCorrectionDate = new RegExp(String.raw`^[^\S\r\n]*(?:${deliveryLabelBody}(?:${inlineSpace}|[^\S\r\n]*:[^\S\r\n]*))?(${standaloneDate})(?:${dayEndpointClock})[^\S\r\n]*[،.!؟?)]*$`, 'u');
function hasInvalidCorrectionDate(text, anchor) {
  return text.split(inlineDayCorrection).slice(1).some(clause => {
    const match = completeCorrectionDate.exec(clause);
    return Boolean(match && !ordinaryCalendarCandidates(match[1], anchor).some(Boolean));
  });
}
// A period without a clock still identifies the corrected day, but cannot
// supply a reminder time. Keep the whole correction anchored.
const approximatePeriodSuffix = String.raw`${inlineSpace}(?:${periodWords}|${approximateHourWords})`;
const correctedDayPhrase = new RegExp(
  String.raw`^${mixedDateEndpoint}(?:${dayEndpointClock}|${approximatePeriodSuffix})${rangeReplyEnd}`, 'u');

function conflictDayChoices(text, anchor) {
  const [original, ...corrections] = text.split(inlineDayCorrection);
  if (!corrections.length || hasOtherEventMention(text)) return null;
  const onlyDay = phrase => {
    const days = [...new Set(calendarCandidates(phrase, anchor))];
    return days.length === 1 ? days[0] ?? null : null;
  };
  const correctedDays = corrections.map((correction, i) => {
    // A following correction can have its own opening parenthesis. Remove
    // only its seam, not any other annotation attached to this clause.
    const segment = i < corrections.length - 1 ? correction.replace(/[\s(،,؛;]+$/u, '') : correction;
    // Strip only a verified format note from this correction. The original
    // wording has already been checked for timezone and deadline conflicts.
    const withoutFormat = segment.trim().replace(trailingFormatNote, (note, content) =>
      bareFileFormat.test(content.trim()) || fileFormatOnly.test(content.trim()) ? '' : note);
    const phrase = withoutFormat.replace(/\)\s*([.!؟?]*)$/u, '$1').trim()
      .replace(localReplyZone, '').trim();
    const label = deliveryLabel.exec(phrase);
    const corrected = label ? phrase.slice(label[0].length).replace(/^\s*:\s*/u, '').trim() : phrase;
    // A correction to the report title or a bare clock isn't a second day.
    return correctedDayPhrase.test(corrected) ? onlyDay(corrected) : null;
  });
  const parts = [onlyDay(original), ...correctedDays];
  const choices = [...new Set(parts.filter(Boolean))].sort();
  if (choices.length < 2) return null;
  // Without a complete, short list, ask for an exact date and time rather
  // than imply the subset we parsed exhausts the corrections.
  return parts.includes(null) || choices.length > maxCalendarChoices ? [] : choices;
}
const meetingWords = '(?:ال)?(?:اجتماع|لقاء)';
const trainingEventWords = String.raw`(?:ال)?(?:محاضر[ةه]|ورش[ةه](?:\s+عمل)?|تدريب)`;
const sessionWords = String.raw`(?:${meetingWords}|${trainingEventWords})`;
const separateSession = new RegExp(String.raw`(?:^|:\s*)(?:(?:عندي|عندنا|لدينا|عنا|فيه)\s+)?${sessionWords}(?![\p{L}\p{M}\p{N}_])`, 'u');
const workStartWords = String.raw`(?:بدء|بداي[ةه])\s+العمل`;
const separateWorkStart = new RegExp(String.raw`(?:^|:\s*)(?:موعد\s+)?${workStartWords}(?![\p{L}\p{M}\p{N}_])`, 'u');
// A final deadline is independently labeled only when it explicitly says delivery.
const deliveryLabel = new RegExp('^' + deliveryLabelBody, 'u');
// Recognize an independently phrased delivery instruction, not every mention of an offset.
const deliveryInstruction = /^(?:(?:يرجى|الرجاء|برجاء|نرجو|من فضلك|لو سمحت)\s+)?(?:ارسل|ارسال|ابعت(?:لي|لنا)?|ابعث(?:لي|لنا)?|ارفع|رفع|سلم|تسليم)\s+/u;
const meetingOrWorkMention = dayPhrase(String.raw`(?:${meetingWords}|${workStartWords})`);
// A written count is timing only next to an explicit hour or minute unit.
const elapsedCount = String.raw`(?:0*[1-9]\d*|${writtenCount})`;
const elapsedHourAmount = String.raw`(?:(?:(?:نصف?|ربع|ثلث|تلت)${inlineSpace})?ساع[ةه]|ساعت(?:ين|ان)|${elapsedCount}${inlineSpace}ساع(?:[ةه]|ات))`;
const elapsedMinuteAmount = String.raw`(?:دقيق[ةه]|دقيقت(?:ين|ان)|${elapsedCount}${inlineSpace}(?:دقيق[ةه]|دقائق|دقايق))`;
const elapsedAmount = String.raw`(?:${elapsedHourAmount}|${elapsedMinuteAmount})`;
const eventElapsedOffset = String.raw`${elapsedAmount}\s+من\s+`;
const elapsedDeadline = dayPhrase(String.raw`(?:خلال|بعد|عقب|قبل)${inlineSpace}${elapsedAmount}`);
// A window in days is distinct from both "after two days" and the named
// day in "during Thursday". Require a count, which can be the dual noun.
const dayWindowAmount = String.raw`(?:يومين|${oneCalendarDay}|${elapsedCount}${inlineSpace}(?:ايام|يوما?))`;
const withinDayWindow = dayPhrase(String.raw`خلال${inlineSpace}${dayWindowAmount}`);
// Business days depend on the working calendar. The construct "يومي عمل"
// and the separated count "يوم عمل واحد" are not civil-day offsets.
const businessDayUnit = String.raw`(?:عمل|دوام|شغل)`;
const businessDayAmount = String.raw`(?:يومي${inlineSpace}${businessDayUnit}|يوم${inlineSpace}${businessDayUnit}(?:${inlineSpace}واحد(?:ا)?)?|${dayWindowAmount}${inlineSpace}${businessDayUnit})`;
const businessDayDuration = dayPhrase(String.raw`(?:خلال|قبل|بعد|عقب)${inlineSpace}${businessDayAmount}`);
const businessDayEvent = new RegExp(String.raw`^(?:خلال|قبل|بعد|عقب)${inlineSpace}${businessDayAmount}${inlineSpace}من${inlineSpace}(?:موعد${inlineSpace})?(?:${sessionWords}|${workStartWords})(?![\p{L}\p{M}\p{N}_])`, 'u');
// Month arithmetic needs a calendar policy. Do not infer it, or read a
// named calendar month (e.g. "شهر يناير") as a generic month duration.
const monthDurationAmount = String.raw`(?:شهرين|شهر(?!${inlineSpace}(?:${namedCalendarMonths(inlineSpace)})(?![\p{L}\p{M}\p{N}_]))|${elapsedCount}${inlineSpace}(?:اشهر|شهور|شهرا?))`;
const monthDuration = dayPhrase(String.raw`(?:خلال|قبل|بعد|عقب)${inlineSpace}${monthDurationAmount}`);
const monthDurationEvent = new RegExp(String.raw`^(?:خلال|قبل|بعد|عقب)${inlineSpace}${monthDurationAmount}${inlineSpace}من${inlineSpace}(?:موعد${inlineSpace})?(?:${sessionWords}|${workStartWords})(?![\p{L}\p{M}\p{N}_])`, 'u');
const withinTimedEvent = new RegExp(String.raw`^خلال${inlineSpace}(?:${eventElapsedOffset}|(?:${dayWindowAmount}|${weekWindowAmount})${inlineSpace}من${inlineSpace})(?:موعد\s+)?(?:${sessionWords}|${workStartWords})(?![\p{L}\p{M}\p{N}_])`, 'u');
const sessionEnding = String.raw`(?:ما\s+)?(?:يخلص|تخلص|ينتهي|تنتهي|انتهاء|نهاي[ةه])\s+`;
const relativeSession = dayPhrase(String.raw`(?:بعد|عقب)\s+(?:${eventElapsedOffset})?(?:${sessionEnding}|موعد\s+)?${sessionWords}`);
const relativeWorkStart = dayPhrase(String.raw`(?:بعد|عقب)\s+(?:${eventElapsedOffset})?(?:موعد\s+)?${workStartWords}`);
// Keep existing numeric hour cutoffs recognized, even when the written
// amount is zero or wraps a line: neither case authorizes the event clock.
const legacyBeforeOffset = String.raw`(?:يوم(?:ين)?|${oneCalendarDay}|اسبوع(?:ين)?|\d+\s+(?:ايام|يوما?|ساعات|ساع[ةه]))\s+من\s+`;
const beforeEvent = dayPhrase(String.raw`قبل\s+(?:${eventElapsedOffset}|${legacyBeforeOffset})?(?:موعد\s+)?(?:${sessionWords}|${workStartWords})`);
// Event names can also be part of a deliverable title. Only a reference
// such as "after the lecture" makes the training event part of the timing.
function hasOtherEventMention(text) {
  return meetingOrWorkMention.test(text) || relativeSession.test(text) || beforeEvent.test(text);
}
const clauseBreak = /[،,؛;\r\n]+/u;
const fileFormatToken = String.raw`\.?(?:pdf|docx|xlsx|pptx)\.?`;
const bareFileFormat = new RegExp(String.raw`^${fileFormatToken}$`, 'iu');
const fileFormatOnly = new RegExp(String.raw`^(?:المرفق|صيغ[ةه]\s+(?:الملف|المرفق))(?:\s*:\s*|\s+)${fileFormatToken}$`, 'iu');
const trailingFormatNote = /[^\S\r\n]*\(([^()\r\n]+)\)(?=[^\S\r\n]*[.!؟?]*$)/u;
const compactClockPunctuation = String.raw`\s*[.،,؛;!?؟)]*\s*$`;
const compactAlternativeEnding = String.raw`${clockPeriodSuffix}${compactClockPunctuation}`;
const compactClockTail = new RegExp('^' + compactAlternativeEnding, 'u');
const compactRightHour = new RegExp(String.raw`^\s*(?:${periodMarkedHour}${compactClockPunctuation}|(?:[01]?\d|2[0-3]|${namedHour})${compactAlternativeEnding})`, 'u');

function compactClockAlternatives(clauses, findWritten = findClock) {
  // Allow a bare hour only immediately after an explicit clock followed by
  // "or". A number with a unit, a date, or unrelated prose isn't a clock.
  let previous = null;
  const clocks = [];
  for (const clause of clauses) {
    const written = findWritten(clause);
    const bare = !written && previous ? compactRightHour.exec(clause) : null;
    if (bare) {
      const labeled = 'الساعه ' + clause.trim();
      const clock = readClock(labeled, findClock(labeled));
      if (!clock.period && !clock.nightBoundary && clock.hour >= 1 && clock.hour <= 12) {
        clock.period = previous.period;
      }
      clocks.push(clock);
      previous = clock;
    } else {
      previous = written && compactClockTail.test(clause.slice(written.index + written[0].length))
        ? readClock(clause, written) : null;
    }
  }
  return clocks;
}

const annualReportTitle = /^((?:تقرير|ملخص)\s+(?:بداي[ةه]|نهاي[ةه])\s+(?:(?:هذه\s+)?السن[ةه]|(?:هذا\s+)?العام)(?:\s+(?:الميلادي|المالي|الهجري|الدراسي|الاكاديمي)[ةه]?)?(?:\s+(?:القادم|المقبل)[ةه]?)?)(?![\p{L}\p{M}\p{N}_])/u;
const markedReportDate = new RegExp(
  String.raw`^بتاريخ${inlineSpace}${standaloneDate}(?:${inlineSpace}(?:الساع[ةه]${inlineSpace})?${exactClock}${clockPeriodSuffix})?${rangeReplyEnd}`, 'u');

function afterAnnualReportTitle(clause) {
  const request = deliveryInstruction.exec(clause);
  if (!request) return null;
  const text = clause.slice(request[0].length);
  const title = annualReportTitle.exec(text);
  return title ? text.slice(title[0].length).trim() : null;
}

// A fixed report title names the deliverable, not a timed meeting.
// Only separate it when the next words actually introduce delivery timing.
const meetingDeliverableTitle = new RegExp(String.raw`^(?:تقرير|ملخص)${inlineSpace}(?:الاجتماع|اللقاء)${inlineSpace}`, 'u');
const meetingDeliverableTiming = new RegExp(String.raw`^(?:(?:بتاريخ${inlineSpace})?(?:${fullDateEndpoint}|${relativeDayEndpoint})|${markedRangeClock})(?![\p{L}\p{M}\p{N}_])`, 'u');
function afterMeetingDeliverableTitle(clause) {
  const request = deliveryInstruction.exec(clause);
  if (!request) return null;
  const text = clause.slice(request[0].length);
  const title = meetingDeliverableTitle.exec(text);
  if (!title) return null;
  const timing = text.slice(title[0].length).trim();
  return meetingDeliverableTiming.test(timing) && !clauseBreak.test(timing) &&
    !hasOtherEventMention(timing) ? timing : null;
}

function isSeparateEvent(clause, anchor) {
  if (separateWorkStart.test(clause)) return true;
  const session = separateSession.exec(clause);
  if ((session || relativeSession.test(clause) || beforeEvent.exec(clause)?.index === 0 ||
      withinTimedEvent.test(clause) || monthDurationEvent.test(clause) || businessDayEvent.test(clause)) && findClock(clause)) return true;
  if (!session) return false;
  const details = clause.slice(session.index + session[0].length);
  return numberedCalendarDaySpan.test(details) || calendarDaySpan.test(details) || unresolvedAnnualBoundary.test(details)
    || calendarCandidates(details, anchor).some(Boolean);
}

const availabilityStart = new RegExp(String.raw`^[وف]?(?:انا${inlineSpace}(?:متاح[ةه]?|متواجد[ةه]?|موجود[ةه]?|متفرغ[ةه]?|فاضي[ةه]?)|بتلاقيني)${inlineSpace}`, 'u');
const embeddedDelivery = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_])(?:${deliveryLabelBody}|${deliveryInstruction.source.slice(1)})`, 'u');
const embeddedDeliveryPromise = /(?<![\p{L}\p{M}\p{N}_])[وف]?(?:ب(?:سلم|ارفع|رفع|ارسل|رسل|بعت|ابعث)|(?:سوف|رح)\s+(?:اسلم|ارفع|ارسل|ابعت|ابعث))(?=\s|$)/u;
function isNeutralRequestTitle(title, anchor) {
  return deliveryInstruction.test(title) && !findClock(title) && !calendarCandidates(title, anchor).some(Boolean);
}

function isSeparateAvailability(clause, anchor) {
  // A neutral request title before a colon is not delivery timing.
  const colon = clause.indexOf(':');
  const title = colon < 0 ? '' : clause.slice(0, colon);
  const eligibleTitle = isNeutralRequestTitle(title, anchor);
  const availability = eligibleTitle ? clause.slice(colon + 1).trim() : clause;
  const opening = availabilityStart.exec(availability);
  if (!opening) return false;
  const details = availability.slice(opening[0].length);
  // Don't discard an additional request or correction in the same clause.
  return !embeddedDelivery.test(details) && !embeddedDeliveryPromise.test(details) && !inlineDayCorrection.test(details) &&
    (Boolean(findClock(details)) || calendarCandidates(details, anchor).some(Boolean));
}

function labeledDeliveryBeforeContext(text, anchor) {
  // Only isolate a labeled deadline if every trailing clause is recognized
  // context. Preserve grouped text, competing claims and corrections.
  const trimmed = text.trim();
  if (/[()«»"“”]/u.test(trimmed)) return null;
  const head = /^([^:،,؛;\r\n]+)(?::|[،,؛;\r\n]+)\s*/u.exec(trimmed);
  if (!head) return null;
  const title = head[1].trim();
  const [delivery, ...contexts] = trimmed.slice(head[0].length).split(clauseBreak).map(clause => clause.trim());
  if (!contexts.length || !deliveryLabel.test(delivery) || hasOtherEventMention(delivery) ||
      !isNeutralRequestTitle(title, anchor) || beforeEvent.test(title) || hasOtherEventMention(title) ||
      inlineDayCorrection.test(title) || embeddedDeliveryPromise.test(title)) return null;
  const independentContext = context => {
    if (availabilityStart.test(context) && isSeparateAvailability(context, anchor)) return true;
    const session = separateSession.exec(context);
    const details = session?.index === 0 ? context.slice(session[0].length) : '';
    return Boolean(details && !embeddedDelivery.test(details) && !embeddedDeliveryPromise.test(details) &&
      !inlineDayCorrection.test(details) && isSeparateEvent(context, anchor));
  };
  if (contexts.every(independentContext)) return { text: delivery };
  const isDeliveryClaim = clause => deliveryLabel.test(clause) && !hasOtherEventMention(clause) &&
    !inlineDayCorrection.test(clause) && !embeddedDeliveryPromise.test(clause);
  const repeated = contexts.filter(isDeliveryClaim);
  if (repeated.length && contexts.some(independentContext) && contexts.every(clause => isDeliveryClaim(clause) || independentContext(clause))) {
    return { text: delivery, repeatedClaims: [delivery, ...repeated] };
  }
  const mixedPromise = context => {
    const opening = availabilityStart.exec(context);
    if (!opening) return false;
    const details = context.slice(opening[0].length);
    return embeddedDeliveryPromise.test(details) && !inlineDayCorrection.test(details) &&
      (Boolean(findClock(details)) || calendarCandidates(details, anchor).some(Boolean));
  };
  // A clock before a promise may describe availability rather than delivery.
  // Ask for the actual deadline instead of borrowing any part of that clock.
  if (contexts.some(mixedPromise) && contexts.every(context => independentContext(context) || mixedPromise(context))) {
    return { text: delivery, mixedPromise: true };
  }
  return null;
}

function normalizeAvailabilitySeparator(text, anchor) {
  const boundary = clauseBreak.exec(text);
  if (!boundary) return text;
  const title = text.slice(0, boundary.index).trim();
  if (!isNeutralRequestTitle(title, anchor) || /[:()«»"“”]/u.test(title) ||
      beforeEvent.test(title) || hasOtherEventMention(title) || inlineDayCorrection.test(title)) return text;
  const tail = text.slice(boundary.index + boundary[0].length).trim();
  const nextBoundary = clauseBreak.exec(tail);
  const availability = nextBoundary ? tail.slice(0, nextBoundary.index).trim() : tail;
  const rest = nextBoundary ? tail.slice(nextBoundary.index + nextBoundary[0].length).trim() : '';
  // Leave grouped text or a following correction to the ordinary parser.
  if (/[:()«»"“”]/u.test(availability.replace(/\d:\d/gu, '')) ||
      (rest && !deliveryLabel.test(rest))) return text;
  const opening = availabilityStart.exec(availability);
  if (!opening) return text;
  const details = availability.slice(opening[0].length);
  const hasTiming = Boolean(findClock(details)) || calendarCandidates(details, anchor).some(Boolean);
  // Keep a compact delivery promise in the first claim when another delivery
  // is explicitly labeled. Neither claim may silently replace the other.
  const competingPromise = rest && hasTiming && embeddedDeliveryPromise.test(details) && !inlineDayCorrection.test(details);
  return competingPromise || isSeparateAvailability(availability, anchor) ? title + ': ' + tail : text;
}

function separateDeliveryClause(normalized, anchor) {
  // Do not strip references inside a deadline or discard an extra clause
  // that might correct it. Only a complete format label has no timing content.
  const trimmed = normalized.trim();
  const titleTail = afterAnnualReportTitle(trimmed);
  const annotation = titleTail && /^\(([^()\r\n]+)\)\s*(?=:)/u.exec(titleTail);
  const format = annotation?.[1].trim();
  const tail = format && (bareFileFormat.test(format) || fileFormatOnly.test(format))
    ? titleTail.slice(annotation[0].length) : titleTail;
  // Split only at the title boundary before an explicit delivery label.
  // A verified format note (even one with a colon) carries no timing.
  let clausesText = normalized;
  if (tail?.startsWith(':') && deliveryLabel.test(tail.slice(1).trim())) {
    const delivery = tail.slice(1).replace(/\(([^()\r\n]+)\)/gu, (wrapper, content) => {
      // A comma followed by another date correction within the same closed
      // group is not an independent delivery clause.
      const parts = content.split(inlineDayCorrection);
      if (parts.length < 3 || parts[0].trim() ||
          parts.slice(1).some(part => !correctedDayPhrase.test(part.trim().replace(/[،,]$/u, '').trim()))) return wrapper;
      return wrapper.replace(new RegExp(String.raw`[،,](?=\s*${inlineCorrection})`, 'gu'), ' ');
    });
    clausesText = trimmed.slice(0, trimmed.length - titleTail.length) + '؛' + delivery;
  }
  const clauses = splitOutsideNumberedCalendarDays(clausesText, clauseBreak)
    .map(clause => clause.trim()).filter(clause => clause && !fileFormatOnly.test(clause));
  if (clauses.length < 2) return null;
  if (clauses.length > 2) {
    const explicitDelivery = clauses.some(clause => deliveryLabel.test(clause) && !hasOtherEventMention(clause));
    const separateContext = explicitDelivery && clauses.some(clause => !deliveryLabel.test(clause) &&
      (isSeparateEvent(clause, anchor) || isSeparateAvailability(clause, anchor) || afterAnnualReportTitle(clause) === ''));
    return separateContext ? { competingClauses: true } : null;
  }
  // Separate an independent meeting from an ordinary delivery instruction
  // in either order. Don't borrow the meeting's date or marked clock.
  // Do not discard a competing delivery claim.
  const deliveryFirst = deliveryInstruction.test(clauses[0]);
  const [first, second] = deliveryFirst ? clauses : [clauses[1], clauses[0]];
  const event = second.replace(/^(?:و?بعدها|ثم)[^\S\r\n]+/u, '');
  const session = separateSession.exec(event);
  const details = session?.index === 0 ? event.slice(session[0].length) : '';
  const firstTiming = afterMeetingDeliverableTitle(first) ?? first;
  if (deliveryInstruction.test(first) && !hasOtherEventMention(firstTiming) &&
      !inlineDayCorrection.test(first) && !alternativeDays.test(first) &&
      details && isSeparateEvent(event, anchor)) {
    const days = calendarCandidates(firstTiming, anchor);
    if (new Set(days).size <= 1) {
      // A later delivery claim inside the meeting clause prevents us from
      // treating it as mere context. Do not borrow the meeting clock.
      if (embeddedDelivery.test(details) || embeddedDeliveryPromise.test(details) || inlineDayCorrection.test(details)) {
        return { deliveryConflict: true };
      }
      const clocks = dateAdjacentClocks(firstTiming);
      if (!deliveryFirst || !days[0] || clocks.some(clock => explicitMinuteClock.test(clock[2] ?? '')) || (!findClock(firstTiming) && !clocks.length)) {
        return { text: firstTiming };
      }
    }
  }
  const delivery = clauses.filter(clause => {
    if (deliveryLabel.test(clause)) return true;
    const offset = deliveryInstruction.test(clause) && calendarOffset.exec(clause);
    // Only split an unqualified duration. If it refers to the event, let
    // the existing ambiguity checks keep the deadline unassigned.
    return Boolean(offset && !alternativeDays.test(clause) &&
      calendarOffsetTail.test(clause.slice(offset.index + offset[0].length)));
  });
  if (delivery.length !== 1 || hasOtherEventMention(delivery[0])) return null;
  const other = clauses.find(clause => clause !== delivery[0]);
  const reportTail = afterAnnualReportTitle(other);
  return isSeparateEvent(other, anchor) || (deliveryLabel.test(delivery[0]) &&
    (reportTail === '' || isSeparateAvailability(other, anchor)))
    ? { text: delivery[0] } : null;
}

const deliveryClaimBreak = new RegExp(String.raw`[؛;\r\n]+|[،,](?=[^\S\r\n]*${deliveryLabelBody})`, 'u');
function splitDeliveryClaims(text) {
  if (!/[،,]/u.test(text)) return splitOutsideNumberedCalendarDays(text, /[؛;\r\n]+/u);
  // A comma only starts a new claim directly before a delivery label.
  // Even a label inside parentheses is part of the surrounding clause.
  let cursor = 0, depth = 0, start = 0;
  return splitOutsideNumberedCalendarDays(text, deliveryClaimBreak, separator => {
    if (/[،,]/u.test(separator[0])) {
      for (; cursor < separator.index; cursor++) {
        if (text[cursor] === '(') depth++;
        else if (text[cursor] === ')' && depth) depth--;
      }
      const previous = text.slice(start, separator.index).trim();
      // A bare weekday can be part of the report title, and a day or
      // approximate period can belong with the labeled clock after the comma.
      if (depth > 0 || (!deliveryLabel.test(previous) && !findClock(previous))) return true;
    }
    start = separator.index + separator[0].length;
    return false;
  });
}

function hasWeekdayDateConflict(text, anchor) {
  // Only compare a weekday directly attached to a complete civil date.
  // UTC here computes the weekday of that local calendar day, not its deadline instant.
  for (const match of text.matchAll(weekdayWithDate)) {
    const { weekday, plain, wrapped } = match.groups;
    const [day] = calendarCandidates(plain ?? wrapped, anchor);
    if (day && new Date(day + 'T00:00:00Z').getUTCDay() !== weekdayNames.indexOf(weekday)) return true;
  }
  for (const list of text.matchAll(compactNamedCalendarDays)) {
    const { weekday } = compactDateBounds(text, list);
    const [, days, name, year] = list;
    if (!weekday || !year) continue;
    // A leading weekday qualifies the first choice, not the entire list.
    const first = days.match(/\d+/u)[0].padStart(2, '0');
    const month = gregorianMonths.get(name.replace(/\s+/gu, ' ')).padStart(2, '0');
    const firstDate = `${year}-${month}-${first}`;
    if (validCalendarDay(firstDate) && new Date(firstDate + 'T00:00:00Z').getUTCDay() !== weekdayNames.indexOf(weekday)) return true;
  }
  for (const list of text.matchAll(numberedMonthDay)) {
    const { weekday } = compactDateBounds(text, list);
    const firstDate = weekday && numberedRelativeMonthDates(list, anchor)[0];
    if (firstDate && new Date(firstDate + 'T00:00:00Z').getUTCDay() !== weekdayNames.indexOf(weekday)) return true;
  }
  for (const { match, date } of civilBoundaryMatches(text, anchor)) {
    const { weekday } = compactDateBounds(text, match);
    if (weekday && date && new Date(date + 'T00:00:00Z').getUTCDay() !== weekdayNames.indexOf(weekday)) return true;
  }
  return false;
}

function compareDeliveryClaims(normalized, anchorIso, anchor, claims) {
  let dueAt;
  let agree = true;
  for (const claim of claims) {
    const timing = parseDueWording(normalized, anchorIso, anchor, { text: claim });
    if (timing.draft?.zoneReview) return timing;
    if (!timing.dueAt || (dueAt && timing.dueAt !== dueAt)) agree = false;
    dueAt ||= timing.dueAt;
  }
  return agree ? { dueAt, draft: null }
    : finish({ page: anchor, day: null, hour: null, minute: 0, period: null, deliveryConflictReview: true });
}

function parseDue(text, anchorIso) {
  const anchorTime = Date.parse(anchorIso);
  if (!Number.isFinite(anchorTime)) return { dueAt: null, draft: null };
  const anchor = jerusalem.format(anchorTime).slice(0, 10);
  const normalized = normalizeAvailabilitySeparator(normalize(text).replace(apologyWithTiming, 'قصدي '), anchor);
  const leadingDelivery = labeledDeliveryBeforeContext(normalized, anchor);
  if (leadingDelivery) {
    if (leadingDelivery.repeatedClaims) {
      return compareDeliveryClaims(normalized, anchorIso, anchor, leadingDelivery.repeatedClaims);
    }
    const parsed = parseDueWording(normalized, anchorIso, anchor, leadingDelivery);
    if (!leadingDelivery.mixedPromise || parsed.draft?.zoneReview) return parsed;
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, deliveryConflictReview: true });
  }
  const deliveryClauses = splitDeliveryClaims(normalized)
    .map(clause => clause.trim()).filter(Boolean);
  if (deliveryClauses.length === 1 && isSeparateAvailability(deliveryClauses[0], anchor)) {
    return startDue(anchorIso);
  }
  const claims = deliveryClauses.length > 1 && deliveryClauses.some(clause => deliveryLabel.test(clause))
    ? deliveryClauses.filter(clause => (deliveryLabel.test(clause) || deliveryInstruction.test(clause)) &&
      !isSeparateAvailability(clause, anchor) && !isSeparateEvent(clause, anchor) &&
      (Boolean(findClock(clause)) || calendarCandidates(clause, anchor).some(Boolean)))
    : [];
  if (claims.length > 1 && claims.some(clause => deliveryLabel.test(clause))) {
    // Interpret each claim independently: date extraction over the whole
    // message can silently prefer the first date and borrow its clock.
    const compared = compareDeliveryClaims(normalized, anchorIso, anchor, claims);
    // Still read the full message if another clause could correct either claim.
    if (!compared.dueAt || claims.length === deliveryClauses.length) return compared;
  }
  const reportDate = afterAnnualReportTitle(normalized.trim());
  const meetingTitleTiming = afterMeetingDeliverableTitle(normalized.trim());
  const delivery = reportDate && markedReportDate.test(reportDate.replace(localReplyZone, ''))
    ? { text: reportDate } : meetingTitleTiming ? { text: meetingTitleTiming } : separateDeliveryClause(normalized, anchor);
  if (delivery?.deliveryConflict) return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, deliveryConflictReview: true });
  return parseDueWording(normalized, anchorIso, anchor, delivery);
}

function parseDueWording(normalized, anchorIso, anchor, delivery) {
  const labeledDelivery = delivery?.text;
  const wording = labeledDelivery ?? normalized;
  const elapsedClarification = () =>
    finish({ page: anchor, day: null, hour: null, minute: 0, period: null, elapsedReview: true });
  // An event start is a cutoff, not a time at which to remind about delivery.
  const cutoff = beforeEvent.exec(wording);
  if (cutoff) return elapsedDeadline.test(cutoff[0]) ? elapsedClarification() : startDue(anchorIso);
  const reference = [relativeSession.exec(wording), relativeWorkStart.exec(wording)]
    .filter(Boolean).sort((a, b) => a.index - b.index)[0];
  // A clock or date after a relative event can belong to that event. Keep
  // only independent delivery details in the same clause before it.
  const deadlineText = reference
    ? splitOutsideNumberedCalendarDays(wording.slice(0, reference.index), clauseBreak).at(-1)?.trim() ?? '' : wording;
  // Mixed negated and positive alternatives can otherwise borrow a day
  // or hour from the rejected option. Ask for a fresh exact deadline.
  if (negatedDeadline.test(deadlineText)) {
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, negatedReview: true });
  }
  // An elapsed-time window or offset is not a civil deadline. Keep both
  // fields unset rather than treating the time of an event as delivery.
  if (elapsedDeadline.test(deadlineText) || withinDayWindow.test(deadlineText) || monthDuration.test(deadlineText) ||
      businessDayDuration.test(deadlineText) ||
      (withinCalendarWeeks.test(deadlineText) && !alternativeDays.test(deadlineText))) {
    return elapsedClarification();
  }
  if (replacedCalendarDay.test(deadlineText)) {
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, replacedDayReview: true });
  }
  const clauses = splitOutsideNumberedCalendarDays(deadlineText, alternativeDays);
  // A date or time attached to a duration's reference may be the start of
  // the duration, not the deadline (e.g. "two days after a dated meeting").
  const missingAnchor = clauses.map((clause, i) => {
    // A trailing "or" before the event reference introduces a separate
    // alternative with no known date, not an exact time for the first option.
    if (reference && i > 0 && i === clauses.length - 1 && !clause.trim()) return true;
    if (needsOffsetAnchor(clause)) return true;
    const offset = reference && calendarOffset.exec(clause);
    // A duration next to an event might count from that event, rather than
    // from the forwarded message. Require an explicit "from now/today".
    return !!offset && !/^\s+من\s+(?:الان|اليوم)(?![\p{L}\p{M}\p{N}_])/u
      .test(clause.slice(offset.index + offset[0].length));
  });
  if (clauses.some((clause, i) => !missingAnchor[i] && civilOffsetDateConflict(clause, anchor))) {
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, offsetConflictReview: true });
  }
  const candidates = clauses.map((clause, i) => missingAnchor[i] ? [null] : calendarCandidates(clause, anchor));
  const dates = candidates.flat();
  const alternatives = [...new Set(dates.filter(Boolean))].sort();
  const ambiguousDay = alternatives.length > 1 || (alternatives.length > 0 && dates.includes(null));
  const day = ambiguousDay ? null : alternatives[0] ?? null;
  const page = ambiguousDay ? alternatives[0] : anchor;
  const dateDraft = { page, day, ...(alternatives.length > 1
    ? { calendarChoices: alternatives.slice(0, maxCalendarChoices) } : {}) };
  const markedClock = findClock(deadlineText);
  const bareClocks = day && !hasOtherEventMention(deadlineText) && !beforeDate.test(deadlineText) &&
    !beforeNamedDate.test(deadlineText) ? dateAdjacentClocks(deadlineText) : [];
  const adjacentClocks = markedClock ? [] : bareClocks;
  const clockMatch = markedClock ?? adjacentClocks[0];
  const colloquialCorrections = day && !hasOtherEventMention(deadlineText) && !beforeDate.test(deadlineText) &&
    !beforeNamedDate.test(deadlineText) ? colloquialCorrectionClocks(deadlineText) : { clocks: [], foreign: false };
  // A safely separated meeting can have its own clock and zone. When the
  // clauses aren't independent, keep checking the entire original wording.
  const otherZone = [...wording.matchAll(statedZone)]
    .some(([, name]) => !isJerusalemZone.test(name));
  // An offset can look like a clock, and a later alternative can carry
  // a different zone even when its hour matches the first clock.
  const adjacentZone = someClockHasZone(deadlineText, bareClocks);
  if (clockWithOffset.test(wording) || clockWithZoneName.test(wording) || adjacentZone ||
      colloquialCorrections.foreign || (otherZone && (findClock(wording) || dates.length))) {
    // A non-local clock can cross midnight during conversion. Ask for both
    // fields instead of applying the configured zone to the written date.
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, zoneReview: true });
  }
  if (unresolvedAnnualBoundary.test(deadlineText)) {
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, calendarReview: true });
  }
  // Neither a meeting with a possible correction nor a calendar cutoff supplies a deadline.
  if (delivery?.competingClauses || qualifiedCalendarLimit.test(deadlineText) ||
    [...deadlineText.matchAll(compactNamedCalendarDays), ...deadlineText.matchAll(numberedMonthDay),
    ...civilBoundaryMatches(deadlineText, anchor).map(({ match }) => match)]
    .some(match => cutoffBeforeCompactDate.test(deadlineText.slice(0, compactDateBounds(deadlineText, match).start)))) {
    return startDue(anchorIso);
  }
  // Neither endpoint nor a clock that may belong to one is a single deadline.
  if (numberedCalendarDaySpan.test(deadlineText) || calendarDaySpan.test(deadlineText)) {
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, rangeReview: true });
  }
  // "Tonight" can span midnight. A recognizable date in another explicitly
  // offered delivery option must not win just because it has a civil date.
  if (clauses.some((clause, i) => {
    const option = clause.trim();
    const night = tonightOption.exec(option);
    if (!night || candidates[i].some(Boolean)) return false;
    const bareOption = night.index === 0;
    return (bareOption && candidates[i - 1]?.some(Boolean)) ||
      ((bareOption || deliveryInstruction.test(option) || deliveryLabel.test(option)) &&
        candidates[i + 1]?.some(Boolean) && dateOptionAtStart.test(clauses[i + 1].trim()));
  })) {
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, deliveryConflictReview: true });
  }
  if (hasWeekdayDateConflict(deadlineText, anchor)) {
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, weekdayReview: true });
  }
  if (hasInvalidCorrectionDate(deadlineText, anchor)) {
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, invalidCorrectionDateReview: true });
  }
  // Don't pick the next Friday when the message also specifies a day and month without a year.
  if (deadlineText.split(inlineDayCorrection).slice(1).some(clause => yearlessCorrection.test(clause)) ||
      weekdayWithYearlessDate.test(deadlineText) || weekdayWithShortDate.test(deadlineText) ||
      [...deadlineText.matchAll(compactNamedCalendarDays)].some(match => !match[3])) {
    return finish({ page: anchor, day: null, hour: null, minute: 0, period: null, yearReview: true });
  }
  if (!clockMatch && !ambiguousDay && (beforeDate.test(deadlineText) || beforeNamedDate.test(deadlineText))) {
    // A date introduced by "before" is a cutoff, not the day of delivery.
    // Choose both fields instead of setting the deadline at 23:59 on that date.
    return startDue(anchorIso);
  }
  if (reference && (!clockMatch || findClock(wording.slice(reference.index + reference[0].length)))) {
    if (!day && !alternatives.length && elapsedDeadline.test(reference[0])) return elapsedClarification();
    return finish({ ...dateDraft, hour: null, minute: 0, period: null });
  }
  // Date extraction can prefer one weekday or date spelling over another.
  // Compare each side of a written correction before reusing either clock.
  const correctedDays = conflictDayChoices(deadlineText, anchor);
  if (correctedDays) return correctedDays.length
    ? finish({ page: correctedDays[0], day: null, calendarChoices: correctedDays, hour: null, minute: 0, period: null })
    : startDue(anchorIso);
  if (hasInvalidCorrectionClock(deadlineText)) {
    return finish({ ...dateDraft, hour: null, minute: 0, period: null, invalidCorrectionClockReview: true });
  }
  const offset = !clockMatch && calendarOffset.exec(deadlineText);
  if (!clockMatch && (labeledDelivery || boundaryWithoutClock.test(deadlineText) || dayWithApproximateHour.test(deadlineText)
      || (offset && approximateOffsetTail.test(deadlineText.slice(offset.index + offset[0].length)))
      || calendarBoundaryDay.test(deadlineText) || nonCivilMonthDay.test(deadlineText))) {
    // Another event's time cannot fill an unspecified delivery hour. A
    // workday or noon cutoff likewise is not the end of the calendar day.
    return finish({ ...dateDraft, hour: null, minute: 0, period: null });
  }
  // Preserve an independently identified date, but do not reuse either
  // clock when "instead" explicitly connects two written times.
  if (replacedDeliveryClock.test(deadlineText) || (markedClock && replacedMixedClock.test(deadlineText)) ||
      (adjacentClocks.length && replacedBareClock.test(deadlineText))) {
    return finish({ ...dateDraft, hour: null, minute: 0, period: null, replacedClockReview: true });
  }
  if (deliveryClockRange.test(deadlineText)) {
    return finish({ ...dateDraft, hour: null, minute: 0, period: null, clockRangeReview: true });
  }
  if (isApproximateDeliveryClock(deadlineText, clockMatch, day)) {
    return finish({ ...dateDraft, hour: null, minute: 0, period: null });
  }
  // "Before/after 17:00" gives a bound, not an exact delivery time.
  if (hasClockBound(deadlineText, day)) {
    return finish({ ...dateDraft, hour: null, minute: 0, period: null, clockBoundReview: true });
  }
  // Inline corrections and slash choices change how we compare clocks,
  // not how day anchors and duration references are interpreted.
  const findClauseClock = clause => findClock(clause) ?? (adjacentClocks.length ? dateAdjacentClocks(clause)[0] : null);
  const clockClauses = clauses.flatMap(clause => clause.split(inlineClockChoices));
  const clauseClocks = clockClauses.length > 1 ? clockClauses.flatMap(clause => {
    const match = findClauseClock(clause);
    return match ? [readClock(clause, match)] : [];
  }) : [];
  const compactClocks = clauses.length > 1 ? compactClockAlternatives(clauses, findClauseClock) : [];
  const ambiguousClock = new Set([...clauseClocks, ...compactClocks, ...colloquialCorrections.clocks].map(clockKey)).size > 1;
  const sameClauseDates = candidates.some(days => new Set(days).size > 1);
  const sharedClock = sameClauseDates && clauses.length === 1 && hasSharedNumberedDayClock(deadlineText, dates);
  // A second clock can share the first clock's date in either order.
  // A period immediately following the first clock is part of that clock.
  const hasExplicitMinuteAlternative = clock => {
    const tail = deadlineText.slice(clock.index + clock[0].length);
    const qualifier = adjacentClockQualifier(tail);
    return alternateExplicitMinuteClock.test(qualifier ? tail.slice(qualifier[0].length) : tail);
  };
  const competingExplicitMinutes = (markedClock && hasExplicitMinuteAlternative(markedClock)) ||
    bareClocks.some(clock => explicitMinuteClock.test(clock[2] ?? '') &&
      (markedClock || hasExplicitMinuteAlternative(clock)));
  if (missingAnchor.includes(true) || adjacentClocks.length > 1 || competingExplicitMinutes || ambiguousClock || (ambiguousDay && (!clockMatch || clauseClocks.length > 1
      || (sameClauseDates && !sharedClock)))) {
    // Keep a known day without taking one of its competing clocks. For
    // competing dates, don't borrow a clock from the unchosen date either.
    return finish({ ...dateDraft, hour: null, minute: 0, period: null });
  }
  const { clockText, hour, beforeHour, minute, conflictingMinutes, conflictingPeriod, nightBoundary, period: writtenPeriod } =
    readClock(deadlineText, clockMatch);
  if (conflictingPeriod) return finish({ ...dateDraft, hour: null, minute: 0, period: null });
  let period = writtenPeriod;
  if (!Number.isInteger(hour) || hour > 23 || minute > 59 || conflictingMinutes) {
    if (period || (clockText && (day || ambiguousDay))) return finish({ ...dateDraft, hour: null, minute: 0, period });
    if (day) return finish({ page, day, hour: 23, minute: 59, period: '24h' });
    return { dueAt: null, draft: null };
  }
  if (hour === 0 || hour > 12) period = '24h';
  return finish({ ...dateDraft, hour, minute, period, ...(beforeHour ? { beforeHour } : {}),
    ...(nightBoundary ? { nightBoundary: true } : {}) });
}

function duePrompt(draft) {
  if (!draft) return { text: '', options: [] };
  if (draft.alternatives) {
    const options = draft.alternatives.map((iso, i) => {
      const label = formatDeadline(new Date(iso));
      return { label: draft.repeated ? labelOccurrence(label, i) : label, value: 'dst' + i };
    });
    return { text: 'تتغير الساعة في هذا اليوم. اختر التوقيت المقصود أو ردّ بوقت دقيق بتوقيت القدس لليوم نفسه. لتغيير اليوم، اكتب تاريخًا كاملًا ووقتًا دقيقًا معًا.', options };
  }
  if (!draft.day) {
    const typedDate = 'أو ردّ على البطاقة بتاريخ مثل 2027-02-03، ويمكنك إضافة الوقت: 2027-02-03 17:30 أو ٣ شباط ٢٠٢٧ ١٧:٣٠.';
    if (draft.calendarChoices) {
      const options = draft.calendarChoices.map(day => ({ label: day, value: day }));
      options.push({ label: 'اختيار تاريخ آخر من التقويم', value: 'calendar' });
      const { hour, minute, period, beforeHour, nightBoundary } = draft;
      const knownHour = Number.isInteger(hour) && (period === '24h' ? hour >= 0 && hour <= 23
        : (period === 'am' || period === 'pm') && hour >= 1 && hour <= 12);
      const exact = knownHour && !beforeHour && !nightBoundary && Number.isInteger(minute) && minute >= 0 && minute <= 59;
      const clock = exact
        ? `\nالوقت المكتوب: ${String(hourIn24(hour, period)).padStart(2, '0')}:${String(minute).padStart(2, '0')} بتوقيت القدس.` : '';
      const range = draft.invalidCorrectionClockReview ? ' الساعة المصححة غير صالحة؛ بعد اختيار اليوم حدّد وقتًا صالحًا.'
        : draft.replacedClockReview ? ' ورد استبدال للساعة؛ بعد اختيار اليوم حدّد وقت التسليم.'
        : draft.clockRangeReview ? ' المذكور نطاق ساعات؛ بعد اختيار اليوم حدّد وقتًا دقيقًا واحدًا.'
          : draft.clockBoundReview ? ' المذكور حدّ للوقت؛ بعد اختيار اليوم حدّد ساعة التسليم.' : '';
      return { text: `وجدت أكثر من تاريخ. اختر الموعد المقصود أو افتح التقويم، ${typedDate}${clock}${range}`, options };
    }
    const options = Array.from({ length: 7 }, (_, i) => {
      const day = shiftDay(draft.page, i);
      return { label: day, value: day };
    });
    options.push({ label: 'الأسبوع السابق', value: 'w' + shiftDay(draft.page, -7) },
      { label: 'الأسبوع التالي', value: 'w' + shiftDay(draft.page, 7) });
    const reason = draft.zoneReview ? 'الموعد مكتوب بتوقيت آخر. اختر التاريخ والوقت بتوقيت القدس.'
      : draft.invalidCorrectionDateReview ? 'التاريخ المكتوب غير صالح. اختر تاريخًا صالحًا ووقت التسليم.'
      : draft.invalidCorrectionClockReview ? 'الساعة المصححة غير صالحة. اختر التاريخ والوقت المقصودين.'
      : draft.replacedDayReview ? 'ورد استبدال لليوم. اختر التاريخ والوقت المقصودين.'
      : draft.replacedClockReview ? 'ورد استبدال للساعة. اختر التاريخ والوقت المقصودين.'
      : draft.offsetConflictReview ? 'التاريخ المكتوب لا يطابق المدة من يوم الرسالة. اختر تاريخ التسليم ووقته.'
      : draft.deliveryConflictReview ? 'ورد أكثر من موعد للتسليم. اختر التاريخ والوقت المقصودين بتوقيت القدس.'
      : draft.elapsedReview ? 'المذكور مدة، وليس موعد تسليم محددًا. اختر التاريخ والوقت بتوقيت القدس.'
      : draft.negatedReview ? 'ورد موعد منفيّ. اختر التاريخ والوقت المقصودين.'
        : draft.weekdayReview ? 'اسم يوم الأسبوع لا يطابق التاريخ المكتوب. اختر التاريخ والوقت المقصودين.'
        : draft.yearReview ? 'السنة غير واضحة في التاريخ المكتوب. اختر التاريخ الكامل والوقت.'
          : draft.rangeReview ? 'المذكور نطاق تواريخ. اختر يومًا وساعة محدّدين بتوقيت القدس.'
            : draft.clockRangeReview ? 'المذكور نطاق ساعات. اختر يومًا ووقتًا دقيقًا واحدًا بتوقيت القدس.'
              : draft.clockBoundReview ? 'المذكور حدّ للوقت، وليس موعدًا دقيقًا. اختر اليوم والساعة بتوقيت القدس.'
              : draft.calendarReview ? 'لم يتحدّد يوم بداية السنة أو نهايتها. اختر التاريخ والوقت بتوقيت القدس.'
                : 'في أي يوم يحين الموعد؟ اختر يومًا';
    return { text: `${reason} ${typedDate}`, options };
  }
  const timeHint = draft.zoneReview ? 'حدّد الساعة بتوقيت القدس. '
    : draft.clockBoundReview ? 'المذكور حدّ للوقت، وليس ساعة تسليم دقيقة. ' : '';
  if (draft.nightBoundary) {
    const date = offset => shiftDay(draft.day, offset - (draft.beforeHour ? 1 : 0));
    const time = (draft.beforeHour ? '23:' : '00:') + String(draft.minute).padStart(2, '0');
    return {
      text: timeHint + 'أيّ منتصف ليل تقصد؟ اختر التاريخ والوقت، أو ردّ بوقت دقيق بتوقيت القدس لليوم المحدّد.',
      options: [
        { label: 'بداية اليوم · ' + date(0) + ' ' + time, value: 'midStart' },
        { label: 'نهاية اليوم · ' + date(1) + ' ' + time, value: 'midEnd' },
      ],
    };
  }
  const typedReplacement = ' لتغيير اليوم، اكتب التاريخ والوقت معًا مثل 2027-02-03 17:30 أو ٣ شباط ٢٠٢٧ ١٧:٣٠.';
  if (draft.hour === null && draft.period) {
    const options = Array.from({ length: 12 }, (_, i) => {
      const hour = draft.period === 'pm' ? i + 12 : i;
      return { label: String(hour).padStart(2, '0') + ':00', value: 'h' + hour };
    });
    return { text: timeHint + 'في أي ساعة يحين الموعد؟ ردّ بوقت دقيق مثل 17:30 أو ٥ ونص مساءً.' + typedReplacement, options };
  }
  return {
    text: timeHint + (draft.invalidCorrectionClockReview ? 'الساعة المصححة غير صالحة. ردّ بوقت دقيق مثل 17:30، أو اختر الفترة ثم الساعة.'
      : draft.replacedClockReview ? 'ورد استبدال للساعة. ردّ بوقت دقيق مثل 17:30، أو اختر الفترة ثم الساعة.'
      : draft.clockRangeReview ? 'المذكور نطاق ساعات. ردّ بوقت دقيق واحد مثل 17:30، أو اختر الفترة ثم الساعة.'
      : (draft.hour === null || draft.beforeHour) ? 'اختر الفترة أو ردّ على البطاقة بوقت دقيق مثل 17:30 أو ٥ ونص مساءً.'
        : 'في أي فترة يحين الموعد؟') + typedReplacement,
    options: [{ label: 'صباحًا', value: 'am' }, { label: 'مساءً', value: 'pm' }],
  };
}

function clarifyDue(draft, value) {
  if (!draft || !duePrompt(draft).options.some(option => option.value === value)) {
    return { dueAt: null, draft };
  }
  if (draft.alternatives) return { dueAt: draft.alternatives[Number(value.slice(3))], draft: null };
  if (value.startsWith('w')) return { dueAt: null, draft: { ...draft, page: value.slice(1) } };
  if (!draft.day) {
    const { calendarChoices, weekdayReview, yearReview, rangeReview, calendarReview, negatedReview, elapsedReview, offsetConflictReview, deliveryConflictReview, replacedDayReview, invalidCorrectionDateReview, ...base } = draft;
    return value === 'calendar' ? { dueAt: null, draft: base } : finish({ ...base, day: value });
  }
  if (draft.nightBoundary) {
    const { nightBoundary, ...base } = draft;
    return finish({ ...base, day: value === 'midEnd' ? shiftDay(base.day, 1) : base.day, period: 'am' });
  }
  if (value.startsWith('h')) return finish({ ...draft, hour: Number(value.slice(1)), period: '24h' });
  return finish({ ...draft, period: value });
}

function changeDueDay(draft) {
  if (!draft?.day) return { dueAt: null, draft };
  // Clock-change alternatives apply only to the old day, not the requested time.
  const { day, alternatives, repeated, ...fields } = draft;
  return { dueAt: null, draft: { ...fields, page: day, day: null } };
}

module.exports = { parseDue, duePrompt, clarifyDue, startDue, enterDueDate, enterDueTime, deadlineReplyHasForeignZone, deadlineReplyRange, deadlineReplyApproximateTime, deadlineReplyClockOnly, changeDueDay, formatDeadline, formatSavedDeadline, readDueDraft, shiftDay,
  validCalendarMonth, validCalendarDay, calendarMidnight };
