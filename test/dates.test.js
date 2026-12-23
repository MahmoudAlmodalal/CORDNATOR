const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDue, duePrompt, clarifyDue, startDue, enterDueDate, enterDueTime, changeDueDay, readDueDraft,
  formatDeadline, formatSavedDeadline, validCalendarDay, deadlineReplyRange, deadlineReplyHasForeignZone, deadlineReplyClockOnly } = require('../src/dates');

test('calendar days reject year zero while retaining valid calendar boundaries', () => {
  assert.equal(validCalendarDay('0000-02-29'), false);
  assert.equal(validCalendarDay('0001-01-01'), true);
  assert.equal(validCalendarDay('2028-02-29'), true);
  assert.equal(validCalendarDay('2026-02-29'), false);
});

test('an approximate delivery clock keeps the day but waits for an exact time', () => {
  const anchor = '2026-12-22T22:10:00Z'; // Dec 23 in Jerusalem.
  for (const clock of ['حوالي الساعة ١٧', 'قرابة الساعة ١٧', 'الساعة ١٧ تقريبًا',
    'تقريبًا 17:00', 'حوالي 17:00', 'الساعة ١٧ إلا ربع تقريباً',
    'الساعة ٥ المسا تقريبًا', 'حوالي ٥ المسا', 'قرابة الخامسة مساءً']) {
    const result = parseDue('أرسل التقرير بكرا ' + clock, anchor);
    assert.equal(result.dueAt, null, clock);
    assert.equal(result.draft?.day, '2026-12-24', clock);
    assert.equal(result.draft?.hour, null, clock);
    assert.match(duePrompt(result.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(result.draft, 'حوالي ١٧:٠٠'), null);
    assert.equal(enterDueTime(result.draft, '١٦:٣٠')?.dueAt, '2026-12-24T14:30:00.000Z');
  }
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧ وقرابة ٥ صفحات', anchor).dueAt, '2026-12-24T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧ بالضبط', anchor).dueAt, '2026-12-24T15:00:00.000Z');
  assert.equal(parseDue('الاجتماع بكرا حوالي ١٧:٠٠؛ التسليم الخميس الساعة ١٦', anchor).dueAt, '2026-12-24T14:00:00.000Z');
});

test('approximation after the hour label is not an end-of-day deadline or a page estimate', () => {
  const anchor = '2026-12-22T10:00:00Z';
  for (const wording of ['الساعة حوالي ١٧', 'الساعة تقريباً ١٧', 'الساعة حوالي ٥ المسا',
    'الساعة قرابة الخامسة مساء', 'الساعة حوالي 17:00']) {
    const result = parseDue('أرسل التقرير بكرا ' + wording, anchor);
    assert.equal(result.dueAt, null, wording);
    assert.equal(result.draft?.day, '2026-12-23', wording);
    assert.equal(result.draft?.hour, null, wording);
    assert.equal(enterDueTime(result.draft, wording), null, wording);
    assert.equal(enterDueTime(result.draft, '١٦:٣٠')?.dueAt, '2026-12-23T14:30:00.000Z', wording);
  }
  for (const wording of ['بكرا الساعة ١٧ حوالي ٥ صفحات',
    'بكرا الساعة ١٧ قرابة ٥ أوراق', 'بكرا الساعة ٥ المسا تقريبًا ٥ صفحات']) {
    assert.equal(parseDue('أرسل التقرير ' + wording, anchor).dueAt, '2026-12-23T15:00:00.000Z', wording);
  }
  assert.equal(parseDue('الاجتماع بكرا الساعة حوالي ١٧؛ التسليم الخميس الساعة ١٦', anchor).dueAt,
    '2026-12-24T14:00:00.000Z');
});

test('tomorrow is based on the original message’s Jerusalem calendar day', () => {
  // Sunday evening UTC, already Monday in Jerusalem.
  const monday = '2025-07-06T22:20:00Z';
  assert.deepEqual(parseDue('يرجى إرسال التقرير بكرا', monday), {
    dueAt: '2025-07-08T20:59:00.000Z', draft: null,
  });
  assert.deepEqual(parseDue('يرجى إرسال تقرير الحضور', monday), {
    dueAt: null, draft: null,
  });
});

test('saved deadline drafts require a valid calendar page, clock and choice shape', () => {
  const { draft } = startDue('2025-01-06T10:00:00Z');
  assert.deepEqual(readDueDraft(JSON.stringify(draft)), draft);
  for (const broken of [null, [], { ...draft, page: '2026-02-30' }, { ...draft, page: '0000-01-01' },
    { ...draft, day: '0000-01-01' }, { ...draft, minute: 90 },
    { ...draft, day: 'not a date' }, { ...draft, period: 'invalid' }, { ...draft, alternatives: 'invalid' },
    { ...draft, alternatives: ['2026-02-30T12:00:00.000Z'] },
    { ...draft, calendarChoices: ['2026-02-30', '2026-03-01'] },
    { ...draft, calendarChoices: ['2026-12-15', '2026-12-15'] }]) {
    assert.equal(readDueDraft(JSON.stringify(broken)), null);
  }
});

test('dates are not inferred from words that only contain a day name', () => {
  const anchor = '2025-01-06T10:00:00Z';
  for (const text of [
    'يرجى إرسال التقارير اليومية',
    'يرجى مراجعة الخطة المبكرة',
    'راجع الملاحظات الأسبوعية على اجتماع الاثنينية',
  ]) {
    assert.deepEqual(parseDue(text, anchor), { dueAt: null, draft: null }, text);
  }
});

test('standalone formal and colloquial day phrases work with Arabic conjunctions', () => {
  const anchor = '2025-01-06T10:00:00Z';
  assert.equal(parseDue('أرسل التقرير غدٍ', anchor).dueAt, '2025-01-07T21:59:00.000Z');
  assert.equal(parseDue('فبعد غدٍ أرسل التقرير', anchor).dueAt, '2025-01-08T21:59:00.000Z');
  assert.equal(parseDue('واليوم، أرسل التقرير', anchor).dueAt, '2025-01-06T21:59:00.000Z');
  assert.equal(parseDue('والخميس، أرسل التقرير', anchor).dueAt, '2025-01-09T21:59:00.000Z');
});

test('a named upcoming weekday is not mistaken for today or a past reference', () => {
  // A Sunday UTC timestamp that is already Monday in Jerusalem.
  const anchor = '2026-07-05T22:35:00Z';
  assert.equal(parseDue('أرسل التقرير الاثنين الجاي الساعة ١٧', anchor).dueAt, '2026-07-13T14:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير يوم الاثنين المقبل الساعة ١٧', anchor).dueAt, '2026-07-13T14:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير الاثنين الساعة ١٧', anchor).dueAt, '2026-07-06T14:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير الخميس القادم الساعة ١٧', anchor).dueAt, '2026-07-09T14:00:00.000Z');
  assert.equal(parseDue('أرسل تقرير الخميس الماضي الساعة ١٧', anchor).dueAt, null);
  assert.equal(parseDue('أرسل تقرير الخميس اللي فات الجمعة الساعة ١٧', anchor).dueAt, '2026-07-10T14:00:00.000Z');
  assert.equal(parseDue('أرسل تقرير الخميس الماضي بكرا الساعة ١٧', anchor).dueAt, '2026-07-07T14:00:00.000Z');
});

test('opposing AM and PM alternatives on one clock do not select either time', () => {
  const anchor = '2027-01-01T08:00:00Z';
  for (const clock of ['٥:٣٠ صباحًا أو مساءً', 'الساعة الخامسة ونصف مساءً أو صباحًا',
    'الساعة ١٢ ليلاً أو ظهرًا', '٥:٣٠ صباحًا أو ٥:٣٠ مساءً']) {
    const parsed = parseDue('أرسل التقرير بكرا ' + clock, anchor);
    assert.equal(parsed.dueAt, null, clock);
    assert.deepEqual([parsed.draft?.day, parsed.draft?.hour, parsed.draft?.period], ['2027-01-02', null, null], clock);
    assert.equal(enterDueTime(parsed.draft, '١٧:٣٠').dueAt, '2027-01-02T15:30:00.000Z');
  }
  assert.equal(parseDue('أرسل التقرير بكرا ٥:٣٠ صباحًا', anchor).dueAt, '2027-01-02T03:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير بكرا ٥:٣٠ صباحًا أو فجرًا', anchor).dueAt, '2027-01-02T03:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير بكرا ٥:٣٠ صباحًا، الاجتماع مساءً', anchor).dueAt, '2027-01-02T03:30:00.000Z');
});

test('an incompatible morning or evening qualifier keeps the day but never saves the conflicting clock', () => {
  const anchor = '2027-01-01T08:00:00Z';
  for (const clock of ['الساعة ١٧ صباحًا', '١٣:٣٠ صباحًا', 'الساعة ٠٠ مساءً', 'صباحًا الساعة ١٧ مساءً']) {
    const parsed = parseDue('أرسل التقرير بكرا ' + clock, anchor);
    assert.equal(parsed.dueAt, null, clock);
    assert.deepEqual([parsed.draft?.day, parsed.draft?.hour, parsed.draft?.period], ['2027-01-02', null, null], clock);
    assert.equal(enterDueTime(parsed.draft, '١٧ صباحًا'), null);
    assert.equal(enterDueTime(parsed.draft, '٠٠ مساءً'), null);
    assert.equal(enterDueTime(parsed.draft, '١٧:٣٠').dueAt, '2027-01-02T15:30:00.000Z');
  }
  for (const [clock, expected] of [
    ['الساعة ١٧ مساءً', '2027-01-02T15:00:00.000Z'],
    ['الساعة ٠٠ صباحًا', '2027-01-01T22:00:00.000Z'],
    ['الساعة ١٧', '2027-01-02T15:00:00.000Z'],
  ]) assert.equal(parseDue('أرسل التقرير بكرا ' + clock, anchor).dueAt, expected, clock);
});

test('UTC and GMT clock suffixes request a Jerusalem date and time instead of saving the written clock', () => {
  const anchor = '2027-01-01T08:00:00Z';
  for (const clock of ['17:30 GMT+3', '١٧:٣٠ UTC', '17:30 UTC+03:00', '17:30 utc−05:00', '17:30GMT', '١٧ GMT']) {
    const parsed = parseDue('أرسل التقرير بكرا الساعة ' + clock, anchor);
    assert.equal(parsed.dueAt, null, clock);
    assert.deepEqual(parsed.draft, { page: '2027-01-01', day: null, hour: null, minute: 0, period: null, zoneReview: true });
    assert.equal(enterDueDate(parsed.draft, '٢٠٢٧-٠١-٠٣ ١٨:٣٠').dueAt, '2027-01-03T16:30:00.000Z');
  }
  for (const text of [
    'أرسل تقرير UTC بكرا الساعة ١٧:٣٠', 'أرسل تقرير GMT بكرا الساعة ١٧:٣٠',
    'أرسل التقرير بكرا الساعة ١٧:٣٠ بتوقيت القدس', 'أرسل التقرير بكرا الساعة 17:30 GMTX',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-02T15:30:00.000Z', text);
});

test('explicit calendar-day offsets are counted from the message’s Jerusalem date', () => {
  // This UTC instant is already December 31 in Jerusalem.
  const anchor = '2026-12-30T23:00:00Z';
  assert.equal(parseDue('أرسل الملف بعد يومين الساعة ١٧', anchor).dueAt, '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('الرجاء إرسال الملف فبعد ۳ أيام', anchor).dueAt, '2027-01-03T21:59:00.000Z');
  assert.equal(parseDue('أرسل الملف بعد ١ يوم من الآن ١٦:٣٠', anchor).dueAt, '2027-01-01T14:30:00.000Z');
  const alternative = parseDue('أرسل الملف بكرا أو بعد يومين الساعة ١٧', anchor);
  assert.equal(alternative.dueAt, null);
  assert.deepEqual(duePrompt(alternative.draft).options.slice(0, 2).map(o => o.value), ['2027-01-01', '2027-01-02']);
  assert.equal(clarifyDue(alternative.draft, '2027-01-02').dueAt, '2027-01-02T15:00:00.000Z');
  for (const text of ['أرسل الملف بعد يومين عمل الساعة ١٧',
    'أرسل الملف بعد ٣ أيام من اجتماع بكرا الساعة ١٧', 'أرسل الملف بعد ٧٠٠ يوم الساعة ١٧']) {
    const unknown = parseDue(text, anchor);
    assert.equal(unknown.dueAt, null, text);
    assert.equal(unknown.draft?.day, null, text);
  }
});

test('relative calendar weeks use the source Jerusalem date without borrowing the date of a meeting', () => {
  const anchor = '2026-12-31T22:10:00Z'; // January 1 in Jerusalem.
  assert.equal(parseDue('أرسل التقرير بعد أسبوع الساعة ١٧', anchor).dueAt, '2027-01-08T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير فبعد أسبوعين من الآن ١٧:٣٠', anchor).dueAt, '2027-01-15T15:30:00.000Z');
  for (const text of [
    'أرسل التقرير بعد أسبوع من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير بعد أسبوعين من بدء العمل ٢٠٢٧-٠١-٠٢ الساعة ١٧',
    'أرسل التقرير بعد أسبوع عمل الساعة ١٧',
    'أرسل التقرير خلال أسبوع من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال أسبوع الساعة ١٧',
  ]) {
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.deepEqual([result.draft?.day, result.draft?.hour], [null, null], text);
    assert.equal(enterDueDate(result.draft, '٢٠٢٧-٠١-١٠ ١٨:٠٠').dueAt, '2027-01-10T16:00:00.000Z');
  }
  const competing = parseDue('أرسل التقرير بعد أسبوع أو بكرا الساعة ١٧', anchor);
  assert.equal(competing.dueAt, null);
  assert.deepEqual(competing.draft.calendarChoices, ['2027-01-02', '2027-01-08']);
  const contradictory = parseDue('أرسل التقرير بعد أسبوع بتاريخ ٢٠٢٧-٠١-٠٧ الساعة ١٧', anchor);
  assert.equal(contradictory.dueAt, null);
  assert.equal(contradictory.draft?.day, null);
});

test('a separate meeting cannot supply the clock for a plain relative delivery instruction', () => {
  const anchor = '2026-12-31T22:10:00Z';
  for (const [text, expectedDay] of [
    ['أرسل التقرير بعد أسبوع، عندي اجتماع بكرا الساعة ١٧', '2027-01-08'],
    ['الاجتماع بكرا الساعة ١٧؛ يرجى إرسال التقرير بعد يومين', '2027-01-03'],
    ['أرسل التقرير بعد أسبوعين من الآن\nاجتماع بكرا الساعة ١٧', '2027-01-15'],
  ]) {
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.deepEqual([result.draft?.day, result.draft?.hour], [expectedDay, null], text);
  }
  assert.equal(parseDue('أرسل التقرير بعد أسبوع الساعة ١٦، الاجتماع بكرا الساعة ١٧', anchor).dueAt,
    '2027-01-08T14:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد أسبوع من الاجتماع بكرا الساعة ١٧', anchor).draft?.day, null);
  const uncertain = parseDue('أرسل التقرير بعد أسبوع أو بعد أسبوعين، الاجتماع بكرا الساعة ١٧', anchor);
  assert.equal(uncertain.dueAt, null);
  assert.equal(uncertain.draft?.day, null);
});

test('a before-event cutoff does not schedule delivery at the event start', () => {
  const anchor = '2027-01-01T08:00:00Z';
  for (const event of ['اجتماع بكرا', 'اللقاء بكرا', 'بدء العمل بكرا', 'يوم من موعد اجتماع بكرا']) {
    const result = parseDue('أرسل التقرير قبل ' + event + ' الساعة ١٧', anchor);
    assert.equal(result.dueAt, null, event);
    assert.deepEqual([result.draft?.day, result.draft?.hour], [null, null], event);
    assert.equal(enterDueDate(result.draft, '٢٠٢٧-٠١-٠٢ ١٦:٠٠').dueAt, '2027-01-02T14:00:00.000Z');
  }
  assert.equal(parseDue('أرسل تقرير الاجتماع بكرا الساعة ١٧', anchor).dueAt, '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('الاجتماع بكرا الساعة ١٧، موعد التسليم بكرا الساعة ١٦', anchor).dueAt, '2027-01-02T14:00:00.000Z');
  assert.equal(parseDue('قبل اجتماع بكرا الساعة ١٧، موعد التسليم بكرا الساعة ١٦', anchor).dueAt, '2027-01-02T14:00:00.000Z');
});

test('a duration after a meeting or work start never borrows its date and clock', () => {
  const anchor = '2027-01-01T08:00:00Z';
  for (const text of [
    'أرسل التقرير بعد ساعتين من موعد الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير بعد ساعة من اللقاء بكرا الساعة ١٧',
    'أرسل التقرير عقب موعد الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير بعد ٣ ساعات من موعد بدء العمل بكرا الساعة ١٧',
    'أرسل التقرير بعد اجتماع بكرا الساعة ١٧',
  ]) {
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.deepEqual([result.draft?.day, result.draft?.hour], [null, null], text);
    assert.equal(enterDueDate(result.draft, '٢٠٢٧-٠١-٠٢ ١٩:٠٠').dueAt, '2027-01-02T17:00:00.000Z');
  }
  assert.equal(parseDue('عقب موعد الاجتماع بكرا الساعة ١٧، موعد التسليم بكرا الساعة ١٩', anchor).dueAt,
    '2027-01-02T17:00:00.000Z');
  assert.equal(parseDue('أرسل تقرير موعد الاجتماع بكرا الساعة ١٧', anchor).dueAt, '2027-01-02T15:00:00.000Z');
});

test('a date and time inside an external reference are not borrowed as the deadline', () => {
  const anchor = '2026-12-14T10:00:00Z';
  for (const text of [
    'أرسل الملف بعد يومين من اجتماع ٢٠٢٦-١٢-١٥ الساعة ١٧',
    'أرسل الملف بعد ٣ أيام من اجتماع ١٥/١٢/٢٠٢٦ الساعة ١٦',
    'أرسل الملف بعد يومين عمل بعد اجتماع ٢٠٢٦-١٢-١٥ الساعة ١٧',
  ]) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, null, text);
    assert.equal(parsed.draft?.hour, null, text);
    assert.equal(parsed.draft?.calendarChoices, undefined, text);
    assert.equal(enterDueDate(parsed.draft, '٢٠٢٦-١٢-١٧ ١٧:٠٠').dueAt, '2026-12-17T15:00:00.000Z');
  }
  assert.equal(parseDue('أرسل الملف بعد يومين من الآن الساعة ١٧', anchor).dueAt, '2026-12-16T15:00:00.000Z');
  assert.equal(parseDue('أرسل الملف يوم ٢٠٢٦-١٢-١٥ الساعة ١٧', anchor).dueAt, '2026-12-15T15:00:00.000Z');
});

test('explicit Arabic dates and times resolve in the Jerusalem zone', () => {
  const anchor = '2025-03-27T08:00:00Z';
  assert.equal(parseDue('يوم الجمعة الساعة ١٧:٣٠', anchor).dueAt, '2025-03-28T14:30:00.000Z');
  assert.equal(parseDue('بتاريخ ٢٨/٣/٢٠٢٥ الساعة ١٢ ظهرًا', anchor).dueAt, '2025-03-28T09:00:00.000Z');
  assert.equal(parseDue('بعد بكرا 09:00 صباحا', anchor).dueAt, '2025-03-29T06:00:00.000Z');
});

test('deadlines written in another timezone ask for a Jerusalem date and clock', () => {
  const anchor = '2026-12-14T13:00:00Z';
  for (const text of [
    'أرسل التقرير بكرا الساعة ١٧ بتوقيت مكة',
    'أرسل التقرير بكرا الساعة ١٧:٣٠+٠٣:٠٠',
    'أرسل التقرير بتاريخ 2026-12-15T00:20Z',
    'أرسل التقرير يوم ٢٠٢٦-١٢-١٥ ٠٥:٠٠−٠٤٠٠',
  ]) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    const draft = readDueDraft(JSON.stringify(parsed.draft));
    assert.equal(draft?.day, null, text);
    assert.equal(draft?.hour, null, text);
    assert.match(duePrompt(draft).text, /اختر التاريخ والوقت بتوقيت القدس/u);
    assert.equal(enterDueDate(draft, '٢٠٢٦-١٢-١٥ ١٦:٣٠').dueAt, '2026-12-15T14:30:00.000Z');
  }
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧ بتوقيت القدس', anchor).dueAt, '2026-12-15T15:00:00.000Z');
  assert.equal(parseDue('أرسل تقريرًا عن اختلاف توقيت المدن', anchor).draft, null);
});

test('a workday or noon boundary does not silently schedule the end of the day', () => {
  const anchor = '2026-12-14T13:00:00Z';
  for (const text of ['أرسل التقرير بكرا قبل نهاية الدوام', 'أرسل التقرير بكرا قبل ما ينتهي الدوام',
    'أرسل التقرير بكرا قبل الظهر', 'أرسل التقرير بكرا آخر الدوام']) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, '2026-12-15', text);
    assert.equal(parsed.draft?.hour, null, text);
    assert.match(duePrompt(parsed.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(parsed.draft, '١١:٣٠').dueAt, '2026-12-15T09:30:00.000Z');
  }
  const offset = parseDue('أرسل التقرير بعد يومين قبل نهاية الدوام', anchor);
  assert.equal(offset.dueAt, null);
  assert.equal(offset.draft?.day, '2026-12-16');
  assert.equal(parseDue('أرسل التقرير بكرا آخر اليوم', anchor).dueAt, '2026-12-15T21:59:00.000Z');
  assert.equal(parseDue('أرسل التقرير بكرا قبل نهاية الدوام الساعة ١٦', anchor).dueAt, '2026-12-15T14:00:00.000Z');
});

test('an unspecified work shift needs an exact hour without discarding the due day', () => {
  const anchor = '2026-12-16T09:00:00Z';
  for (const text of [
    'أرسل التقرير بكرا بعد الدوام', 'أرسل التقرير بكرا قبل بدء الدوام',
    'أرسل التقرير بكرا خلال الدوام', 'أرسل التقرير بكرا أثناء الدوام',
    'أرسل التقرير بكرا بعد ما يخلص الدوام',
  ]) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, '2026-12-17', text);
    assert.equal(parsed.draft?.hour, null, text);
    assert.match(duePrompt(parsed.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(parsed.draft, '١٦:٣٠').dueAt, '2026-12-17T14:30:00.000Z');
  }
  assert.equal(parseDue('أرسل التقرير بعد يومين من اليوم بعد الدوام', anchor).draft?.day, '2026-12-18');
  assert.equal(parseDue('أرسل التقرير بكرا بعد نهاية الدوام الساعة ١٦', anchor).dueAt, '2026-12-17T14:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بكرا', anchor).dueAt, '2026-12-17T21:59:00.000Z');
});

test('before a named date without an exact clock asks for the actual due date', () => {
  const anchor = '2026-12-14T13:00:00Z';
  for (const text of ['أرسل التقرير قبل الجمعة', 'أرسل التقرير قبل يوم الجمعة مساءً',
    'أرسل التقرير قبل بكرا', 'أرسل الملف فقبل حلول غدٍ', 'أرسل الملف قبل تاريخ ٢٠٢٦-١٢-١٥',
    'أرسل الملف قبل ١٥/١٢/٢٠٢٦']) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, null, text);
    assert.equal(parsed.draft?.hour, null, text);
    assert.equal(parsed.draft?.page, '2026-12-14', text);
    assert.equal(enterDueDate(parsed.draft, '٢٠٢٦-١٢-١٤ ١٧:٠٠').dueAt, '2026-12-14T15:00:00.000Z', text);
  }
  assert.equal(parseDue('أرسل التقرير يوم الجمعة', anchor).dueAt, '2026-12-18T21:59:00.000Z');
  assert.equal(parseDue('أرسل التقرير قبل يوم الجمعة الساعة ١٧', anchor).dueAt, '2026-12-18T15:00:00.000Z');
});

test('spaces around a clock colon preserve the minutes and still reject malformed times', () => {
  const anchor = '2025-01-06T10:00:00Z';
  const expected = '2025-01-07T15:30:00.000Z';
  for (const text of ['بكرا الساعة ١٧ : ٣٠', 'بكرا 17:\t30', 'بكرا الساعة ۵: ۳۰ مساءً']) {
    assert.equal(parseDue(text, anchor).dueAt, expected, text);
  }
  const day = clarifyDue(startDue(anchor).draft, '2025-01-07').draft;
  assert.equal(enterDueTime(day, '١٧ : ٣٠').dueAt, expected);
  assert.equal(enterDueTime(day, '۱۷:\u202f۳۰').dueAt, expected);
  assert.equal(enterDueTime(day, '١٧ : ٣'), null);
  for (const text of ['بكرا الساعة ١٧ : ٣', 'بكرا الساعة ١٧ :', 'بكرا الساعة ١٧ : : ٣٠', 'بكرا الساعة ١٧ :\n٣٠ صفحة',
    'بكرا ١٧ : ٧٠', 'بكرا الساعة ١٧ : ٣٠ ونص']) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, '2025-01-07', text);
    assert.equal(parsed.draft?.hour, null, text);
    assert.equal(enterDueTime(parsed.draft, '١٧ : ٣٠').dueAt, expected, text);
  }
});

test('Arabic half and quarter hours retain their minutes without guessing the period', () => {
  const anchor = '2025-01-06T10:00:00Z';
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ٥ ونص مساءً', anchor).dueAt, '2025-01-07T15:30:00.000Z');
  assert.equal(parseDue('بكرا الساعة ١٧ وربع', anchor).dueAt, '2025-01-07T15:15:00.000Z');
  assert.equal(parseDue('بكرا الساعة ۷والنصف صباحًا', anchor).dueAt, '2025-01-07T05:30:00.000Z');
  const ambiguous = parseDue('بكرا الساعة ٥ والربع', anchor);
  assert.equal(ambiguous.dueAt, null);
  assert.equal(clarifyDue(ambiguous.draft, 'pm').dueAt, '2025-01-07T15:15:00.000Z');
  const conflict = parseDue('بكرا الساعة ٥:١٥ ونص مساءً', anchor);
  assert.equal(conflict.dueAt, null);
  assert.equal(conflict.draft.day, '2025-01-07');
  assert.equal(enterDueTime(conflict.draft, '١٧:٣٠').dueAt, '2025-01-07T15:30:00.000Z');
});

test('numbered Arabic minutes are kept without mistaking the next item count for a time', () => {
  const anchor = '2025-01-06T10:00:00Z';
  assert.equal(parseDue('بكرا الساعة الخامسة و٢٠ دقيقة مساءً', anchor).dueAt, '2025-01-07T15:20:00.000Z');
  assert.equal(parseDue('بكرا الساعة ١٧ و٠٥.', anchor).dueAt, '2025-01-07T15:05:00.000Z');
  const ambiguous = parseDue('أرسل الحضور بكرا الساعة ٥ و٢٠', anchor);
  assert.equal(ambiguous.dueAt, null);
  assert.equal(clarifyDue(ambiguous.draft, 'pm').dueAt, '2025-01-07T15:20:00.000Z');
  assert.equal(parseDue('بكرا الساعة ١٧ و٢٠ صفحة من الملف مطلوبة', anchor).dueAt, '2025-01-07T15:00:00.000Z');
  for (const text of ['بكرا الساعة ١٧ و٦٠ دقيقة', 'بكرا الساعة ١٧:١٠ و٢٠ دقيقة']) {
    const invalid = parseDue(text, anchor);
    assert.equal(invalid.dueAt, null, text);
    assert.equal(invalid.draft?.day, '2025-01-07');
    assert.equal(invalid.draft?.hour, null);
  }
  const day = clarifyDue(startDue(anchor).draft, '2025-01-07').draft;
  assert.equal(enterDueTime(day, '٥ و۲۰ مساءً').dueAt, '2025-01-07T15:20:00.000Z');
  assert.equal(enterDueTime(day, '٥ و٦٠ دقيقة'), null);
  assert.equal(enterDueTime(day, '٥ و٢٠ صفحة'), null);
});

test('Arabic written hours can set a deadline or ask for its missing period', () => {
  const anchor = '2025-01-06T10:00:00Z';
  assert.equal(parseDue('بكرا الساعة الخامسة والنصف مساءً', anchor).dueAt, '2025-01-07T15:30:00.000Z');
  assert.equal(parseDue('بكرا الساعة الثّانية عشرة ظهرًا', anchor).dueAt, '2025-01-07T10:00:00.000Z');
  assert.equal(parseDue('بكرا الساعة الثانية عشرة إلا ربع ظهرًا', anchor).dueAt, '2025-01-07T09:45:00.000Z');
  assert.equal(parseDue('بكرا الساعة الخامسة عشرة', anchor).dueAt, '2025-01-07T13:00:00.000Z');
  assert.equal(parseDue('بكرا الساعة الثانية عشرة ليلًا', anchor).dueAt, null);
  assert.equal(parseDue('بكرا الساعة ١٢ ليلًا', anchor).dueAt, null);
  const uncertain = parseDue('بكرا الساعة تلاتة وربع', anchor);
  assert.equal(uncertain.dueAt, null);
  assert.equal(uncertain.draft.day, '2025-01-07');
  assert.equal(clarifyDue(uncertain.draft, 'pm').dueAt, '2025-01-07T13:15:00.000Z');
  const day = clarifyDue(startDue(anchor).draft, '2025-01-07').draft;
  assert.equal(enterDueTime(day, 'السادسة إلا ربع مساءً').dueAt, '2025-01-07T15:45:00.000Z');
  assert.equal(enterDueTime(day, 'الثانية عشرة ليلًا').dueAt, null);
  assert.equal(enterDueTime(day, 'خمسة'), null, 'an ordinary reply should not replace a deadline');
  assert.equal(parseDue('بكرا أرسل تقرير الساعة الذكية', anchor).dueAt, '2025-01-07T21:59:00.000Z');
});

test('midnight wording offers both dated choices across a year boundary', () => {
  const anchor = '2026-12-31T10:00:00Z';
  const parsed = parseDue('أرسل التقرير اليوم الساعة الثانية عشرة ليلًا', anchor);
  assert.equal(parsed.dueAt, null);
  const draft = readDueDraft(JSON.stringify(parsed.draft));
  const choices = duePrompt(draft).options;
  assert.deepEqual(choices.map(choice => choice.label), [
    'بداية اليوم · 2026-12-31 00:00', 'نهاية اليوم · 2027-01-01 00:00',
  ]);
  assert.deepEqual(choices.map(choice => clarifyDue(draft, choice.value).dueAt), [
    '2026-12-30T22:00:00.000Z', '2026-12-31T22:00:00.000Z',
  ]);
  assert.equal(clarifyDue(draft, 'pm').dueAt, null, 'an earlier period option cannot set noon');
  assert.equal(enterDueTime(draft, '٠٠:٢٠').dueAt, '2026-12-30T22:20:00.000Z');
  assert.equal(readDueDraft(JSON.stringify({ ...draft, hour: 5 })), null);

  const quarterTo = parseDue('اليوم الساعة ١٢ إلا ربع ليلًا', anchor).draft;
  const end = duePrompt(quarterTo).options.at(-1);
  assert.equal(end.label, 'نهاية اليوم · 2026-12-31 23:45');
  assert.equal(clarifyDue(quarterTo, end.value).dueAt, '2026-12-31T21:45:00.000Z');
});

test('unrelated morning or evening words do not decide an ambiguous clock time', () => {
  const anchor = '2025-01-06T10:00:00Z';
  const ambiguous = parseDue('ارفع تقرير الفترة الصباحية بكرا الساعة ٥', anchor);
  assert.equal(ambiguous.dueAt, null);
  assert.equal(ambiguous.draft.day, '2025-01-07');
  assert.deepEqual(duePrompt(ambiguous.draft).options.map(o => o.value), ['am', 'pm']);
  assert.equal(parseDue('ارفع تقرير صباح بكرا الساعة ٥ مساءً', anchor).dueAt, '2025-01-07T15:00:00.000Z');
  assert.equal(parseDue('بكرا مساءً عند الساعة ٥', anchor).dueAt, '2025-01-07T15:00:00.000Z');
  const conflict = parseDue('بكرا صباحًا الساعة ٥ مساءً', anchor);
  assert.equal(conflict.dueAt, null);
  assert.deepEqual(duePrompt(conflict.draft).options.map(o => o.value), ['am', 'pm']);
});

test('competing deadline days ask for a choice without borrowing a conflicting clock time', () => {
  const anchor = '2025-01-06T10:00:00Z';
  const sameClock = parseDue('أرسل التقرير اليوم أو بكرا الساعة ١٧', anchor);
  assert.equal(sameClock.dueAt, null);
  assert.equal(sameClock.draft.day, null);
  assert.equal(sameClock.draft.hour, 17);
  assert.deepEqual(clarifyDue(sameClock.draft, '2025-01-07'), {
    dueAt: '2025-01-07T15:00:00.000Z', draft: null,
  });
  const explicit = parseDue('قبل 2025-02-03 أو ٤/٢/٢٠٢٥', anchor);
  assert.equal(explicit.dueAt, null);
  assert.equal(duePrompt(explicit.draft).options[0].value, '2025-02-03');
  const twoTimes = parseDue('الخميس الساعة ١٦ أو الجمعة الساعة ١٧', anchor);
  assert.equal(twoTimes.dueAt, null);
  assert.equal(twoTimes.draft.hour, null);
  assert.equal(clarifyDue(twoTimes.draft, '2025-01-10').dueAt, null);
  assert.equal(parseDue('أرسل التقرير أو الملف بعد بكرا الساعة ١٧', anchor).dueAt, '2025-01-08T15:00:00.000Z');
  assert.equal(parseDue('بكرا أو 2025-01-07 الساعة ١٧', anchor).dueAt, '2025-01-07T15:00:00.000Z');
});

test('two explicit dates in one message need a choice rather than taking the first deadline', () => {
  const anchor = '2026-12-13T10:00:00Z';
  const result = parseDue('الموعد ٢٠٢٦-١٢-١٥ الساعة ١٦، تصحيح الموعد ١٦/١٢/٢٠٢٦ الساعة ١٧', anchor);
  assert.equal(result.dueAt, null);
  assert.equal(result.draft.day, null);
  assert.equal(result.draft.hour, null, 'do not borrow the clock from the earlier date');
  assert.equal(duePrompt(result.draft).options[0].value, '2026-12-15');
  const selected = clarifyDue(result.draft, '2026-12-16');
  assert.equal(selected.dueAt, null);
  assert.equal(enterDueTime(selected.draft, '١٧:٠٠').dueAt, '2026-12-16T15:00:00.000Z');
  const impossible = parseDue('الموعد ٢٠٢٦-١٢-٣٢، وأيضًا ١٦/١٢/٢٠٢٦ الساعة ١٧', anchor);
  assert.equal(impossible.dueAt, null);
  assert.equal(impossible.draft.day, null);
  assert.equal(parseDue('الموعد ٢٠٢٦-١٢-١٦، ١٦/١٢/٢٠٢٦ الساعة ١٧', anchor).dueAt, '2026-12-16T15:00:00.000Z');
});

test('saved competing dates in different months are offered directly or via the calendar', () => {
  const anchor = '2026-12-13T10:00:00Z';
  const result = parseDue('الموعد ٢٠٢٦-١٢-١٥ أو ٣/٢/٢٠٢٧ الساعة ١٧', anchor);
  assert.equal(result.dueAt, null);
  const draft = readDueDraft(JSON.stringify(result.draft));
  assert.deepEqual(duePrompt(draft).options.map(({ value }) => value), ['2026-12-15', '2027-02-03', 'calendar']);
  assert.equal(clarifyDue(draft, '2027-02-03').dueAt, '2027-02-03T15:00:00.000Z');
  assert.deepEqual(clarifyDue(draft, '2026-12-21'), { dueAt: null, draft });
  assert.equal(enterDueDate(draft, '۲۰۲۷-۰۳-۰۱').dueAt, '2027-03-01T15:00:00.000Z');
  const dayChosen = clarifyDue(startDue(anchor).draft, '2026-12-14').draft;
  assert.equal(enterDueDate(dayChosen, '2027-02-03'), null, 'use change day before replacing a chosen date');
  const other = clarifyDue(draft, 'calendar');
  assert.equal(other.dueAt, null);
  assert.equal(other.draft.calendarChoices, undefined);
  assert.ok(duePrompt(other.draft).options.some(({ value }) => value === 'w2026-12-22'));
  assert.equal(clarifyDue(other.draft, '2026-12-17').dueAt, '2026-12-17T15:00:00.000Z');
});

test('alternative hours keep a known day without choosing a time', () => {
  const anchor = '2026-12-13T10:00:00Z';
  for (const input of ['بكرا الساعة ١٦ أو الساعة ١٧', 'بكرا الساعة ٥ صباحًا أو الساعة ٥ مساءً',
    'بكرا الساعة الخامسة ونص مساءً أو ١٨:٠٠']) {
    const result = parseDue(input, anchor);
    assert.equal(result.dueAt, null, input);
    assert.equal(result.draft.day, '2026-12-14', input);
    assert.equal(result.draft.hour, null, input);
    assert.equal(enterDueTime(result.draft, '١٦:٣٠').dueAt, '2026-12-14T14:30:00.000Z', input);
  }
  assert.equal(parseDue('بكرا الساعة ١٧ أو 17:00', anchor).dueAt, '2026-12-14T15:00:00.000Z');
});

test('inline corrections and slashed exact alternatives ask for the hour without changing the known day', () => {
  const anchor = '2026-12-14T13:00:00Z';
  for (const input of [
    'التسليم بكرا الساعة ١٥، قصدي الساعة ١٧',
    'التسليم بكرا الساعة الخامسة مساءً، أقصد ١٨:٣٠',
    'التسليم بكرا 15:00 / 17:00',
    'التسليم بكرا ١٥ : ٠٠/الساعة۱۷:۰۰',
    'التسليم بكرا 15:00 / 15:00 / 17:00',
  ]) {
    const { dueAt, draft } = parseDue(input, anchor);
    assert.equal(dueAt, null, input);
    assert.equal(draft.day, '2026-12-15', input);
    assert.equal(draft.hour, null, input);
    assert.equal(enterDueTime(draft, '١٧:٠٠').dueAt, '2026-12-15T15:00:00.000Z', input);
  }
  for (const input of ['التسليم بكرا الساعة ١٧ (17:00)', 'التسليم بكرا الساعة ١٧، قصدي ١٧:٠٠',
    'التسليم بكرا 17:00/17:00', 'التسليم ١٥/١٢/٢٠٢٦ الساعة ١٧', 'قصدي التقرير، التسليم بكرا الساعة ١٧']) {
    assert.equal(parseDue(input, anchor).dueAt, '2026-12-15T15:00:00.000Z', input);
  }
});

test('a separately labeled delivery date and clock do not inherit the meeting time', () => {
  const anchor = '2026-12-14T13:00:00Z';
  for (const input of [
    'عندي اجتماع اليوم الساعة ١٥، موعد التسليم بكرا الساعة ١٧',
    'عندي اجتماع بكرا الساعة ١٥، التسليم بكرا الساعة ١٧',
    'التسليم بكرا الساعة ١٧؛ عنا لقاء الساعة ١٥',
  ]) {
    assert.equal(parseDue(input, anchor).dueAt, '2026-12-15T15:00:00.000Z', input);
  }
  const hourOnly = parseDue('عندي اجتماع بكرا الساعة ١٥، التسليم الساعة ١٧', anchor);
  assert.equal(hourOnly.dueAt, null);
  assert.equal(hourOnly.draft.day, null, 'do not inherit the meeting day');
  assert.equal(hourOnly.draft.hour, 17);
  const dayOnly = parseDue('عندي اجتماع اليوم الساعة ١٥، التسليم بكرا', anchor);
  assert.equal(dayOnly.dueAt, null);
  assert.equal(dayOnly.draft.day, '2026-12-15');
  assert.equal(dayOnly.draft.hour, null, 'do not inherit the meeting hour or silently default');
  assert.equal(enterDueTime(dayOnly.draft, '١٧:٣٠').dueAt, '2026-12-15T15:30:00.000Z');
  const choices = parseDue('عندي اجتماع اليوم الساعة ١٥، التسليم بكرا الساعة ١٧ أو الساعة ١٨', anchor);
  assert.equal(choices.dueAt, null);
  assert.equal(choices.draft.day, '2026-12-15');
  assert.equal(choices.draft.hour, null, 'keep competing clocks within the delivery clause');
  const corrected = parseDue('التسليم بكرا الساعة ١٧؛ عندي اجتماع الساعة ١٥؛ قصدي الساعة ١٨', anchor);
  assert.equal(corrected.dueAt, null);
  assert.equal(corrected.draft.hour, null, 'a separate correction must not be discarded');
  const otherZone = parseDue('عندي اجتماع اليوم الساعة ١٥، موعد التسليم بكرا الساعة ١٧ بتوقيت دبي', anchor);
  assert.equal(otherZone.dueAt, null);
  assert.equal(otherZone.draft.zoneReview, true);
});

test('an explicit delivery clause does not inherit a separately labeled work start', () => {
  const anchor = '2026-12-14T10:00:00Z';
  for (const [text, deadline] of [
    ['بدء العمل بكرا الساعة ٩ صباحًا، التسليم بكرا الساعة ١٦', '2026-12-15T14:00:00.000Z'],
    ['موعد بدء العمل بكرا الساعة ٠٩:٠٠، موعد التسليم بكرا الساعة ١٦:٠٠', '2026-12-15T14:00:00.000Z'],
    ['التسليم بكرا الساعة ١٦؛ بداية العمل اليوم الساعة ٩ صباحًا', '2026-12-15T14:00:00.000Z'],
    ['يرجى إرسال التقرير: بداية العمل بكرا الساعة ١٠، التسليم بعد بكرا الساعة ١٧', '2026-12-16T15:00:00.000Z'],
  ]) assert.deepEqual(parseDue(text, anchor), { dueAt: deadline, draft: null }, text);

  const dayOnly = parseDue('بدء العمل بكرا الساعة ٩ صباحًا، التسليم بكرا', anchor);
  assert.equal(dayOnly.dueAt, null);
  assert.equal(dayOnly.draft.day, '2026-12-15');
  assert.equal(dayOnly.draft.hour, null);
  const hourOnly = parseDue('بدء العمل بكرا الساعة ٩ صباحًا، التسليم الساعة ١٦', anchor);
  assert.equal(hourOnly.dueAt, null);
  assert.equal(hourOnly.draft.day, null);
  assert.equal(hourOnly.draft.hour, 16);
  const corrected = parseDue('التسليم بكرا الساعة ١٦؛ بدء العمل الساعة ٩؛ قصدي الساعة ١٧', anchor);
  assert.equal(corrected.dueAt, null);
  assert.equal(corrected.draft.hour, null);
});

test('a work start date without a clock does not fill the deadline', () => {
  const anchor = '2026-12-14T10:00:00Z';
  const hourOnly = parseDue('بدء العمل اليوم، التسليم الساعة ١٦', anchor);
  assert.equal(hourOnly.dueAt, null);
  assert.equal(hourOnly.draft.day, null);
  assert.equal(hourOnly.draft.hour, 16);

  for (const text of ['بداية العمل الخميس، التسليم الجمعة', 'التسليم الجمعة؛ بداية العمل الخميس']) {
    const dayOnly = parseDue(text, anchor);
    assert.equal(dayOnly.dueAt, null, text);
    assert.equal(dayOnly.draft.day, '2026-12-18', text);
    assert.equal(dayOnly.draft.hour, null, text);
  }
  assert.deepEqual(parseDue('موعد بدء العمل بكرا، موعد التسليم يوم الخميس الساعة ١٧', anchor),
    { dueAt: '2026-12-17T15:00:00.000Z', draft: null });
  const corrected = parseDue('التسليم الخميس الساعة ١٦؛ بداية العمل بكرا؛ قصدي الساعة ١٧', anchor);
  assert.equal(corrected.dueAt, null);
  assert.equal(corrected.draft.hour, null);
});

test('delivery after work starts does not inherit the referenced clock or date', () => {
  const anchor = '2026-12-14T10:00:00Z';
  for (const text of [
    'بدء العمل بكرا الساعة ٩ صباحًا، التسليم بعد بدء العمل',
    'التسليم بعد بدء العمل بكرا الساعة ٩ صباحًا',
    'التسليم عقب بداية العمل بكرا الساعة ٩ صباحًا',
    'التسليم بكرا الساعة ١٦ أو بعد بدء العمل',
  ]) {
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.equal(result.draft.day, null, text);
    assert.equal(result.draft.hour, null, text);
  }
  const friday = parseDue('التسليم يوم الجمعة بعد بدء العمل الساعة ٩ صباحًا', anchor);
  assert.equal(friday.dueAt, null);
  assert.equal(friday.draft.day, '2026-12-18');
  assert.equal(friday.draft.hour, null);
  assert.deepEqual(parseDue('التسليم بكرا الساعة ١٦ بعد بدء العمل', anchor),
    { dueAt: '2026-12-15T14:00:00.000Z', draft: null });
});

test('hours from work starting require a delivery time instead of copying the start clock', () => {
  const anchor = '2026-12-14T10:00:00Z';
  for (const text of [
    'بدء العمل بكرا الساعة ٩ صباحًا، التسليم بعد ساعتين من بدء العمل',
    'التسليم بعد ساعتين من بدء العمل بكرا الساعة ٩ صباحًا',
    'التسليم بعد ساعتان من بدء العمل بكرا الساعة ٩ صباحًا',
    'التسليم بعد ساعة من بدء العمل بكرا الساعة ٩ صباحًا',
    'التسليم بعد ٣ ساعات من بداية العمل بكرا الساعة ٩ صباحًا',
    'التسليم بعد 2 ساعة من بدء العمل بكرا الساعة ١٠ صباحًا',
  ]) {
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.equal(result.draft.day, null, text);
    assert.equal(result.draft.hour, null, text);
  }
  const friday = parseDue('التسليم الجمعة بعد ٣ ساعات من بداية العمل الساعة ٩ صباحًا', anchor);
  assert.equal(friday.dueAt, null);
  assert.equal(friday.draft.day, '2026-12-18');
  assert.equal(friday.draft.hour, null);
  assert.equal(parseDue('أرسل تقرير ٣ ساعات عمل بكرا الساعة ١٦', anchor).dueAt, '2026-12-15T14:00:00.000Z');
  assert.equal(parseDue('التسليم بكرا الساعة ١٦ بعد بدء العمل', anchor).dueAt, '2026-12-15T14:00:00.000Z');
});

test('a date or clock belonging to a referenced meeting does not become a deadline', () => {
  const anchor = '2026-12-14T13:00:00Z';
  for (const input of [
    'أرسل الملف بكرا بعد الاجتماع الساعة ١٥',
    'أرسل الملف بكرا عقب اللقاء الساعة ۱۵:۳۰',
    'أرسل الملف بكرا بعد الاجتماع',
    'أرسل الملف بكرا بعد الاجتماع يوم الخميس الساعة ١٥',
  ]) {
    const { dueAt, draft } = parseDue(input, anchor);
    assert.equal(dueAt, null, input);
    assert.equal(draft.day, '2026-12-15', input);
    assert.equal(draft.hour, null, input);
    assert.equal(draft.period, null, input);
    assert.equal(enterDueTime(draft, '١٧:٠٠').dueAt, '2026-12-15T15:00:00.000Z', input);
  }
  for (const input of [
    'أرسل الملف بعد اجتماع بكرا الساعة ١٥',
    'أرسل الملف بعد الاجتماع يوم الخميس',
    'عندي اجتماع بكرا الساعة ١٥؛ أرسل الملف بعد الاجتماع الساعة ١٥',
    'أرسل الملف بعد ٣ أيام عمل بعد اجتماع بكرا الساعة ١٥',
    'أرسل الملف بعد يومين بعد الاجتماع الساعة ١٥',
  ]) {
    const { dueAt, draft } = parseDue(input, anchor);
    assert.equal(dueAt, null, input);
    assert.equal(draft.day, null, input);
    assert.equal(draft.hour, null, input);
  }
  const twoClocks = parseDue('أرسل الملف بكرا الساعة ١٧ بعد الاجتماع الساعة ١٥', anchor);
  assert.equal(twoClocks.dueAt, null);
  assert.equal(twoClocks.draft.day, '2026-12-15');
  assert.equal(twoClocks.draft.hour, null);
  const relativeDay = parseDue('أرسل الملف بعد يومين من اليوم بعد الاجتماع الساعة ١٥', anchor);
  assert.equal(relativeDay.dueAt, null);
  assert.equal(relativeDay.draft.day, '2026-12-16');
  assert.equal(relativeDay.draft.hour, null);
  const options = parseDue('أرسل الملف الخميس أو الجمعة بعد الاجتماع الساعة ١٥', anchor);
  assert.equal(options.dueAt, null);
  assert.deepEqual(options.draft.calendarChoices, ['2026-12-17', '2026-12-18']);
  assert.equal(options.draft.hour, null);
  const otherZone = parseDue('أرسل الملف بكرا بعد الاجتماع الساعة ١٥ بتوقيت دبي', anchor);
  assert.equal(otherZone.dueAt, null);
  assert.equal(otherZone.draft.zoneReview, true);
  const explicit = parseDue('أرسل الملف بعد الاجتماع الساعة ١٥، موعد التسليم بكرا الساعة ١٧', anchor);
  assert.equal(explicit.dueAt, '2026-12-15T15:00:00.000Z');
  const independent = parseDue('أرسل الملف بكرا الساعة ١٧ بعد الاجتماع', anchor);
  assert.equal(independent.dueAt, '2026-12-15T15:00:00.000Z');
});

test('training session timing does not override the deadline or a deliverable title', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const input of [
    'أرسل التقرير بكرا بعد المحاضرة الساعة ١٧',
    'أرسل التقرير بكرا بعد ما يخلص الاجتماع الساعة ١٧',
    'أرسل التقرير بكرا عقب انتهاء الورشة الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(input, anchor);
    assert.equal(dueAt, null, input);
    assert.equal(draft.day, '2027-01-01', input);
    assert.equal(draft.hour, null, input);
  }
  for (const input of [
    'أرسل التقرير قبل ورشة بكرا الساعة ١٧',
    'أرسل التقرير بعد التدريب بكرا الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(input, anchor);
    assert.equal(dueAt, null, input);
    assert.equal(draft.day, null, input);
    assert.equal(draft.hour, null, input);
  }
  for (const input of [
    'أرسل التقرير بعد التدريب بكرا الساعة ١٧، موعد التسليم السبت الساعة ١٨',
    'الورشة بكرا الساعة ١٧؛ تسليم ملخص المحاضرة السبت الساعة ١٨',
  ]) {
    assert.deepEqual(parseDue(input, anchor), { dueAt: '2027-01-02T16:00:00.000Z', draft: null }, input);
  }
  for (const input of ['أرسل ملخص المحاضرة بكرا الساعة ١٧', 'ارفع تسجيل الورشة بكرا الساعة ١٧']) {
    assert.equal(parseDue(input, anchor).dueAt, '2027-01-01T15:00:00.000Z', input);
  }
  assert.equal(parseDue('ابعتلي تسجيل المحاضرة بكرا', anchor).dueAt, '2027-01-01T21:59:00.000Z');
});

test('a meeting offered as a deadline alternative leaves the date and time open', () => {
  const anchor = '2026-12-14T13:00:00Z';
  for (const input of [
    'أرسل التقرير بكرا الساعة ١٧ أو بعد الاجتماع',
    'أرسل التقرير بكرا ۱۷:۰۰ أو عقب اللقاء',
    'أرسل التقرير بكرا أو بعد اجتماع يوم الخميس الساعة ١٥',
    'أرسل التقرير بعد الاجتماع أو بكرا الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(input, anchor);
    assert.equal(dueAt, null, input);
    assert.equal(draft.day, null, input);
    assert.equal(draft.hour, null, input);
    assert.match(duePrompt(draft).text, /في أي يوم/u, input);
    assert.equal(enterDueDate(draft, '٢٠٢٦-١٢-١٦ ١٨:٠٠').dueAt, '2026-12-16T16:00:00.000Z', input);
  }
  const choices = parseDue('أرسل التقرير الخميس أو الجمعة أو بعد الاجتماع', anchor);
  assert.equal(choices.dueAt, null);
  assert.equal(choices.draft.hour, null);
  assert.deepEqual(choices.draft.calendarChoices, ['2026-12-17', '2026-12-18']);
  assert.ok(duePrompt(choices.draft).options.some(({ value }) => value === 'calendar'));
  const otherZone = parseDue('أرسل التقرير بكرا الساعة ١٧ بتوقيت دبي أو بعد الاجتماع', anchor);
  assert.equal(otherZone.dueAt, null);
  assert.equal(otherZone.draft.zoneReview, true);
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧ بعد الاجتماع', anchor).dueAt, '2026-12-15T15:00:00.000Z');
});

test('a quarter to the hour uses the previous hour or date after the period is known', () => {
  const anchor = '2025-01-06T10:00:00Z';
  assert.equal(parseDue('بكرا الساعة ٥ إلّا ربع مساءً', anchor).dueAt, '2025-01-07T14:45:00.000Z');
  assert.equal(parseDue('بكرا الساعة ١٧ إلا ربع', anchor).dueAt, '2025-01-07T14:45:00.000Z');
  const ambiguous = parseDue('بكرا الساعة ١٢ إلا ربع', anchor);
  assert.equal(ambiguous.dueAt, null);
  const restored = JSON.parse(JSON.stringify(ambiguous.draft));
  assert.equal(clarifyDue(restored, 'am').dueAt, '2025-01-06T21:45:00.000Z');
  assert.equal(clarifyDue(restored, 'pm').dueAt, '2025-01-07T09:45:00.000Z');
  const mixed = parseDue('بكرا الساعة ٥:٣٠ إلا ربع مساءً', anchor);
  assert.equal(mixed.dueAt, null);
  assert.equal(enterDueTime(mixed.draft, '١٧:٣٠').dueAt, '2025-01-07T15:30:00.000Z');
});

test('a written clock subtracts explicit numbered minutes without dropping the suffix', () => {
  const anchor = '2026-12-31T13:00:00Z';
  for (const text of [
    'التسليم بكرا المسا الساعة ٥ إلا ١٠ دقايق',
    'التسليم بكرا الساعة ١٧ إلا ١٠ دقائق',
    'التسليم بكرا ٥ إلا ١٠ دقيقة مساءً',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-01T14:50:00.000Z', text);
  assert.equal(parseDue('التسليم بكرا الساعة ٠ إلا ١٠ دقائق', anchor).dueAt, '2026-12-31T21:50:00.000Z');
  const day = clarifyDue(startDue(anchor).draft, '2027-01-01').draft;
  assert.equal(enterDueTime(day, '٥ إلا ١٠ دقايق المسا').dueAt, '2027-01-01T14:50:00.000Z');
  assert.equal(enterDueTime(day, '١٧ إلا ٦٠ دقيقة'), null);
  const ambiguous = parseDue('التسليم بكرا الساعة ٥ إلا ١٠ دقائق', anchor);
  assert.equal(ambiguous.dueAt, null);
  assert.equal(clarifyDue(ambiguous.draft, 'pm').dueAt, '2027-01-01T14:50:00.000Z');
  for (const tail of ['إلا ٠ دقيقة', 'إلا ٦٠ دقيقة', 'إلا ١٥٠ دقيقة']) {
    const result = parseDue('التسليم بكرا الساعة ١٧ ' + tail, anchor);
    assert.equal(result.dueAt, null, tail);
    assert.equal(result.draft.day, '2027-01-01', tail);
    assert.equal(result.draft.hour, null, tail);
  }
  for (const tail of ['إلا ١٠ صفحات', '، إلا إذا اتصلت']) {
    assert.equal(parseDue('التسليم بكرا الساعة ١٧ ' + tail, anchor).dueAt, '2027-01-01T15:00:00.000Z', tail);
  }
});

test('explicit 24-hour subtraction next to a date works without the clock label', () => {
  const anchor = '2026-12-31T13:00:00Z';
  for (const text of [
    'التسليم بكرا ١٧ إلا ١٠ دقائق',
    'التسليم بكرا ١٧ إلا ١٠ دقائق مساءً',
    'التسليم ٢٠٢٧-٠١-٠١ ١٧ إلا ١٠ دقايق',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-01T14:50:00.000Z', text);
  assert.equal(parseDue('التسليم بكرا ٠٠ إلا ١٠ دقائق', anchor).dueAt, '2026-12-31T21:50:00.000Z');
  assert.equal(parseDue('التسليم بكرا ١٧ إلا ١٠ صفحات', anchor).dueAt, '2027-01-01T21:59:00.000Z');
  const invalid = parseDue('التسليم بكرا ١٧ إلا ٦٠ دقيقة', anchor);
  assert.equal(invalid.dueAt, null);
  assert.equal(invalid.draft.day, '2027-01-01');
  assert.equal(invalid.draft.hour, null);
  const foreign = parseDue('التسليم بكرا ١٧ إلا ١٠ دقائق بتوقيت دبي', anchor);
  assert.equal(foreign.dueAt, null);
  assert.equal(foreign.draft.zoneReview, true);
  for (const ending of ['أو بكرا ١٨ إلا ١٠ دقائق', 'أو ١٨ إلا ١٠ دقائق', 'بدل ١٨ إلا ٥ دقائق', 'أو ١٨:٠٠']) {
    const alternatives = parseDue('التسليم بكرا ١٧ إلا ١٠ دقائق ' + ending, anchor);
    assert.equal(alternatives.dueAt, null, ending);
    assert.equal(alternatives.draft.day, '2027-01-01', ending);
    assert.equal(alternatives.draft.hour, null, ending);
  }
});

test('written additive minutes need a minute unit and preserve the stated period', () => {
  const anchor = '2026-12-31T13:00:00Z';
  for (const [text,minute] of [
    ['الساعة ٥ وخمس دقائق مساء', '05'],
    ['الساعة الخامسة وعشر دقايق المسا', '10'],
    ['الساعة خمسة وعشرين دقيقة مساء', '20'],
    ['الساعة ٥ واربعين دقيقة مساء', '40'],
    ['٥ وخمس دقائق مساء', '05'],
    ['الساعة ١٧ وخمسين دقيقة', '50'],
  ]) assert.equal(parseDue('أرسل التقرير بكرا '+text,anchor).dueAt,'2027-01-01T15:'+minute+':00.000Z',text);
  const ambiguous = parseDue('التسليم بكرا الساعة ٥ وخمس دقائق', anchor);
  assert.equal(ambiguous.dueAt, null);
  assert.equal(clarifyDue(ambiguous.draft,'pm').dueAt,'2027-01-01T15:05:00.000Z');
  const day=clarifyDue(startDue(anchor).draft,'2027-01-01').draft;
  assert.equal(enterDueTime(day,'الساعة خمسة وخمس دقائق مساء').dueAt,'2027-01-01T15:05:00.000Z');
  for (const tail of ['وخمس صفحات','وعشرين سؤال']) {
    assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧ '+tail,anchor).dueAt,'2027-01-01T15:00:00.000Z',tail);
  }
  const alternative=parseDue('التسليم بكرا الساعة ١٧ وخمس دقائق أو الساعة ١٨ وعشر دقائق',anchor);
  assert.equal(alternative.dueAt,null);
  assert.equal(alternative.draft.hour,null);
});

test('compound and singular written minute quantities cannot collapse to an hour boundary', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const [tail,minute] of [
    ['ودقيقة واحدة','01'], ['ودقيقتين','02'], ['وإحدى عشرة دقيقة','11'],
    ['وخمس عشرة دقيقة','15'], ['وواحد وعشرين دقيقة','21'],
    ['وخمس وعشرين دقيقة','25'], ['وتسع وخمسين دقيقة','59'],
  ]) assert.equal(parseDue('أرسل التقرير بكرا الساعة ٥ '+tail+' مساء',anchor).dueAt,'2027-01-01T15:'+minute+':00.000Z',tail);
  assert.equal(parseDue('التسليم بكرا الساعة ١٧ وخمسة وعشرين دقيقة',anchor).dueAt,'2027-01-01T15:25:00.000Z');
  const pending=parseDue('التسليم بكرا الساعة ٥ وخمس وعشرين دقيقة',anchor);
  assert.equal(pending.dueAt,null);
  assert.equal(clarifyDue(pending.draft,'pm').dueAt,'2027-01-01T15:25:00.000Z');
  for (const tail of ['وستين دقيقة','وواحد وستين دقيقة']) {
    const bad=parseDue('التسليم بكرا الساعة ١٧ '+tail,anchor);
    assert.equal(bad.dueAt,null,tail);
    assert.equal(bad.draft?.hour,null,tail);
  }
  assert.equal(parseDue('التسليم بكرا الساعة ١٧ وخمس وعشرين صفحة',anchor).dueAt,'2027-01-01T15:00:00.000Z');
});

test('written minute amounts use the same subtraction and ambiguity rules as digits', () => {
  const anchor = '2026-12-31T13:00:00Z';
  for (const text of [
    'التسليم بكرا الساعة ١٧ إلا عشر دقائق',
    'التسليم بكرا الساعة الخامسة إلا عَشْر دقايق المسا',
    'التسليم بكرا ١٧ إلا عشر دقائق',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-01T14:50:00.000Z', text);
  assert.equal(parseDue('التسليم بكرا ١٧ إلا خمس دقايق', anchor).dueAt, '2027-01-01T14:55:00.000Z');
  assert.equal(parseDue('التسليم بكرا ٠٠ إلا تلات دقايق', anchor).dueAt, '2026-12-31T21:57:00.000Z');
  const day = clarifyDue(startDue(anchor).draft, '2027-01-01').draft;
  assert.equal(enterDueTime(day, '٥ إلا خمس دقايق المسا').dueAt, '2027-01-01T14:55:00.000Z');
  const ambiguous = parseDue('التسليم بكرا الساعة ٥ إلا خمس دقايق', anchor);
  assert.equal(ambiguous.dueAt, null);
  assert.equal(clarifyDue(ambiguous.draft, 'pm').dueAt, '2027-01-01T14:55:00.000Z');
  for (const text of [
    'التسليم بكرا ١٧ إلا عشر دقائق أو ١٨ إلا ٥ دقائق',
    'التسليم بكرا ١٧ إلا ١٠ دقائق أو ١٨ إلا خمس دقائق',
  ]) {
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.equal(result.draft.day, '2027-01-01', text);
    assert.equal(result.draft.hour, null, text);
  }
  for (const tail of ['إلا خمس صفحات', '، إلا إذا اتصلت']) {
    assert.equal(parseDue('التسليم بكرا الساعة ١٧ ' + tail, anchor).dueAt, '2027-01-01T15:00:00.000Z', tail);
  }
});

test('an exact clock reply replaces a pending subtraction without carrying its minutes or date', () => {
  const anchor = '2026-12-31T13:00:00Z';
  const { draft } = parseDue('التسليم بكرا الساعة ٥ إلا عشر دقائق', anchor);
  const restored = JSON.parse(JSON.stringify(draft));
  assert.match(duePrompt(restored).text, /ردّ على البطاقة بوقت دقيق/u);
  assert.equal(clarifyDue(restored, 'pm').dueAt, '2027-01-01T14:50:00.000Z');
  assert.equal(enterDueTime(restored, 'الساعة ٦ المسا').dueAt, '2027-01-01T16:00:00.000Z');
  assert.equal(enterDueTime(restored, '١٨:٠٠ بتوقيت القدس').dueAt, '2027-01-01T16:00:00.000Z');
  assert.equal(enterDueTime(restored, '٦ ونص المسا').dueAt, '2027-01-01T16:30:00.000Z');
  for (const invalid of ['٦', 'الساعة ٦', '٦ صفحات', '١٨:٠٠ بتوقيت دبي', '٠٠ إلا عشر دقائق']) {
    assert.equal(enterDueTime(restored, invalid), null, invalid);
  }
  assert.equal(enterDueDate(restored, '٢ يناير ٢٠٢٧ الساعة ٦ المسا').dueAt, '2027-01-02T16:00:00.000Z');
  assert.deepEqual(restored, draft, 'previewing a replacement does not change the original draft');
});

test('a malformed planned time is clarified instead of defaulting to the end of the day', () => {
  const anchor = '2025-01-06T10:00:00Z';
  for (const text of ['بكرا الساعة ٥:٣', 'بكرا ١٧:', 'بكرا الساعة ٢٥:٠٠', 'بكرا ١٧:٧٠', 'بكرا ٥::٣٠']) {
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.equal(result.draft?.day, '2025-01-07', text);
    assert.match(duePrompt(result.draft).text, /وقت دقيق/);
    assert.equal(enterDueTime(result.draft, '١٧:٣٠').dueAt, '2025-01-07T15:30:00.000Z');
  }
  assert.equal(parseDue('بكرا', anchor).dueAt, '2025-01-07T21:59:00.000Z');
  assert.deepEqual(parseDue('نتيجة المباراة ٢:٣', anchor), { dueAt: null, draft: null });
});

test('a reply on a chosen-day card accepts spoken times but not arbitrary text', () => {
  const draft = clarifyDue(startDue('2025-01-06T10:00:00Z').draft, '2025-01-07').draft;
  assert.equal(enterDueTime(draft, '٥ ونص مساءً').dueAt, '2025-01-07T15:30:00.000Z');
  assert.equal(enterDueTime(draft, 'الساعة ١٧ وربع').dueAt, '2025-01-07T15:15:00.000Z');
  assert.equal(enterDueTime(draft, '٥ إلا ربع مساءً').dueAt, '2025-01-07T14:45:00.000Z');
  assert.equal(enterDueTime(draft, '٥ والربع').dueAt, null);
  assert.equal(enterDueTime(draft, 'أرسلت الساعة ٥ ونص مساءً'), null);
  assert.equal(enterDueTime(draft, 'الساعة ٥:٣'), null);
});

test('DST gaps and overlapping hours present the valid alternatives', () => {
  const gap = parseDue('الساعة ٢:٣٠ صباحًا اليوم', '2025-03-28T07:00:00Z');
  assert.equal(gap.dueAt, null);
  const later = duePrompt(gap.draft).options.find(option => option.label.includes('03:30'));
  assert.equal(clarifyDue(gap.draft, later.value).dueAt, '2025-03-28T00:30:00.000Z');
  const overlap = parseDue('اليوم الساعة ١:٣٠ صباحًا', '2025-10-26T09:30:00Z');
  const options = duePrompt(overlap.draft).options;
  assert.deepEqual(options.map(option => clarifyDue(overlap.draft, option.value).dueAt), [
    '2025-10-25T22:30:00.000Z', '2025-10-25T23:30:00.000Z',
  ]);
});

test('saved deadline labels distinguish a repeated hour but leave other date labels unchanged', () => {
  const first = Date.parse('2025-10-25T22:30:00Z');
  const second = Date.parse('2025-10-26T01:30:00.500+02:00');
  assert.equal(formatDeadline(first), '2025-10-26 01:30');
  assert.equal(formatDeadline(second), '2025-10-26 01:30');
  assert.equal(formatSavedDeadline(first), '2025-10-26 01:30 (الأولى)');
  assert.equal(formatSavedDeadline(second), '2025-10-26 01:30 (الثانية)');
  const gap = parseDue('الساعة ٢:٣٠ صباحًا اليوم', '2025-03-28T07:00:00Z').draft;
  for (const option of duePrompt(gap).options) {
    const instant = Date.parse(clarifyDue(gap, option.value).dueAt);
    assert.equal(formatSavedDeadline(instant), formatDeadline(instant));
  }
  const normal = Date.parse('2025-10-27T01:30:00+02:00');
  assert.equal(formatSavedDeadline(normal), '2025-10-27 01:30');
});

test('saved clock-change options must represent the requested local time in the original order', () => {
  const overlap = parseDue('اليوم الساعة ١:٣٠ صباحًا', '2025-10-26T09:30:00Z').draft;
  const gap = parseDue('اليوم الساعة ٢:٣٠ صباحًا', '2025-03-28T07:00:00Z').draft;
  for (const draft of [overlap, gap]) {
    const [first, second] = draft.alternatives;
    assert.deepEqual(readDueDraft(JSON.stringify(draft)), draft);
    for (const broken of [
      { ...draft, alternatives: [] },
      { ...draft, alternatives: [first] },
      { ...draft, alternatives: [first, first] },
      { ...draft, alternatives: [second, first] },
      { ...draft, alternatives: [first, '2025-11-18T08:30:00.000Z'] },
      { ...draft, repeated: !draft.repeated },
      { ...draft, day: null },
      { ...draft, day: '0000-01-01', hour: 0, beforeHour: true },
    ]) assert.equal(readDueDraft(JSON.stringify(broken)), null, JSON.stringify(broken));
  }
});

test('typing an exact local date and time still asks about repeated hours', () => {
  const draft = startDue('2025-10-24T10:00:00Z').draft;
  const overlap = enterDueDate(draft, '٢٦/١٠/٢٠٢٥ ٠١ : ٣٠');
  assert.equal(overlap.dueAt, null);
  assert.deepEqual(duePrompt(overlap.draft).options.map(option => clarifyDue(overlap.draft, option.value).dueAt), [
    '2025-10-25T22:30:00.000Z', '2025-10-25T23:30:00.000Z',
  ]);
  for (const bad of ['2025-10-26 01:30Z', '2025-10-26\n01:30', '2025-10-26 25:00', '2025-02-29 17:00']) {
    assert.equal(enterDueDate(draft, bad), null, bad);
  }
});

test('changing the day discards old DST alternatives but preserves the requested time', () => {
  const overlap = parseDue('اليوم الساعة ١:٣٠ صباحًا', '2025-10-26T09:30:00Z');
  assert.equal(overlap.draft.alternatives.length, 2);
  const { draft } = changeDueDay(overlap.draft);
  assert.equal(draft.day, null);
  assert.equal(draft.alternatives, undefined);
  assert.equal(duePrompt(draft).options[0].value, '2025-10-26');
  assert.deepEqual(clarifyDue(draft, '2025-10-27'), { dueAt: '2025-10-26T23:30:00.000Z', draft: null });
});

test('a morning or evening without a clock asks for the missing hour', () => {
  const anchor = '2025-01-06T10:00:00Z';
  const tomorrow = parseDue('يرجى إرسال التقرير بكرا صباحًا', anchor);
  assert.equal(tomorrow.dueAt, null);
  const hourPrompt = duePrompt(tomorrow.draft);
  assert.match(hourPrompt.text, /ساعة/);
  const five = hourPrompt.options.find(option => option.label.includes('05:00'));
  assert.deepEqual(clarifyDue(tomorrow.draft, five.value), {
    dueAt: '2025-01-07T03:00:00.000Z', draft: null,
  });

  const evening = parseDue('يرجى إرسال التقرير مساءً', anchor);
  assert.equal(evening.dueAt, null);
  assert.match(duePrompt(evening.draft).text, /يوم/);
  const dayChosen = clarifyDue(evening.draft, '2025-01-07');
  assert.equal(dayChosen.dueAt, null);
  assert.match(duePrompt(dayChosen.draft).text, /ساعة/);
  const seventeen = duePrompt(dayChosen.draft).options.find(option => option.label.includes('17:00'));
  assert.deepEqual(clarifyDue(dayChosen.draft, seventeen.value), {
    dueAt: '2025-01-07T15:00:00.000Z', draft: null,
  });
});

test('an ambiguous time requests the missing day and period, and survives reload', () => {
  const monday = '2025-01-06T10:00:00Z';
  let result = parseDue('الساعة ٥', monday);
  assert.equal(result.dueAt, null);
  const dayPrompt = duePrompt(result.draft);
  assert.match(dayPrompt.text, /يوم/);
  const tuesday = dayPrompt.options.find(option => option.label.includes('2025-01-07'));
  result = clarifyDue(JSON.parse(JSON.stringify(result.draft)), tuesday.value);
  assert.equal(result.dueAt, null);
  const pm = duePrompt(result.draft).options.find(option => option.label.includes('مساء'));
  assert.deepEqual(clarifyDue(result.draft, pm.value), {
    dueAt: '2025-01-07T15:00:00.000Z', draft: null,
  });
  const dayKnown = parseDue('بكرا الساعة ٥', monday);
  assert.deepEqual(duePrompt(dayKnown.draft).options.map(o => o.value), ['am', 'pm']);
  const periodKnown = parseDue('الساعة ٥:٣٠ مساءً', monday);
  assert.deepEqual(clarifyDue(periodKnown.draft, tuesday.value), {
    dueAt: '2025-01-07T15:30:00.000Z', draft: null,
  });
});

test('a coordinator can set a later deadline and enter its exact time', () => {
  const blank = startDue('2025-01-06T10:00:00Z');
  assert.equal(blank.dueAt, null);
  assert.match(duePrompt(blank.draft).text, /يوم/);
  const tuesday = clarifyDue(blank.draft, '2025-01-07');
  assert.deepEqual(duePrompt(tuesday.draft).options.map(o => o.value), ['am', 'pm']);
  assert.equal(enterDueTime(tuesday.draft, '29:71'), null);
  assert.deepEqual(enterDueTime(tuesday.draft, '١٧:٣٠'), {
    dueAt: '2025-01-07T15:30:00.000Z', draft: null,
  });
  const afternoon = clarifyDue(tuesday.draft, 'pm');
  assert.match(duePrompt(afternoon.draft).text, /ساعة/);
  const hour = duePrompt(afternoon.draft).options.find(o => o.label === '17:00');
  assert.equal(clarifyDue(afternoon.draft, hour.value).dueAt, '2025-01-07T15:00:00.000Z');
});

test('the last day of this month uses the message’s Jerusalem calendar month and asks for a missing time', () => {
  const message = 'أرسل التقرير آخر يوم من هذا الشهر الساعة ١٨:٠٠';
  for (const [anchor, dueAt] of [
    ['2026-12-29T08:00:00Z', '2026-12-31T16:00:00.000Z'],
    ['2026-12-31T22:30:00Z', '2027-01-31T16:00:00.000Z'],
    ['2028-02-15T08:00:00Z', '2028-02-29T16:00:00.000Z'],
    ['2027-02-15T08:00:00Z', '2027-02-28T16:00:00.000Z'],
  ]) assert.equal(parseDue(message, anchor).dueAt, dueAt, anchor);

  const anchor = '2026-12-29T08:00:00Z';
  const missingClock = parseDue('أرسل التقرير آخر يوم من هذا الشهر', anchor);
  assert.equal(missingClock.dueAt, null);
  assert.equal(missingClock.draft?.day, '2026-12-31');
  assert.equal(missingClock.draft?.hour, null);
  assert.equal(enterDueTime(missingClock.draft, '١٨:٣٠').dueAt, '2026-12-31T16:30:00.000Z');

  const competing = parseDue('أرسل التقرير ٢٠٢٦-١٢-٣٠ أو آخر يوم من هذا الشهر الساعة ١٨:٠٠', anchor);
  assert.equal(competing.dueAt, null);
  assert.deepEqual(competing.draft?.calendarChoices, ['2026-12-30', '2026-12-31']);
  assert.equal(parseDue('أرسل التقرير ٢٠٢٦-١٢-٣٠، آخر يوم من هذا الشهر الساعة ١٨:٠٠', anchor).dueAt, null);

  for (const text of [
    'أرسل التقرير آخر يوم عمل من هذا الشهر الساعة ١٨:٠٠',
    'أرسل التقرير قبل آخر يوم من هذا الشهر الساعة ١٨:٠٠',
    'أرسل التقرير قبل نهاية الشهر الساعة ١٨:٠٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, null, text);

  const separate = parseDue('الاجتماع آخر يوم من هذا الشهر الساعة ١٨:٠٠؛ موعد التسليم بكرا الساعة ١٧:٠٠', anchor);
  assert.equal(separate.dueAt, '2026-12-30T15:00:00.000Z');
});

test('the first day of next month follows Jerusalem’s month without assuming an hour', () => {
  const message = 'أرسل التقرير أول يوم من الشهر القادم الساعة ١٨:٠٠';
  const anchor = '2026-12-29T08:00:00Z';
  assert.equal(parseDue(message, anchor).dueAt, '2027-01-01T16:00:00.000Z');
  assert.equal(parseDue(message, '2026-12-31T22:30:00Z').dueAt, '2027-02-01T16:00:00.000Z');
  assert.equal(parseDue(message, '2028-01-31T08:00:00Z').dueAt, '2028-02-01T16:00:00.000Z');
  assert.equal(parseDue(message, '9999-12-15T08:00:00Z').dueAt, null);

  const missing = parseDue('أرسل التقرير أول يوم من الشهر المقبل', anchor);
  assert.equal(missing.dueAt, null);
  assert.equal(missing.draft?.day, '2027-01-01');
  assert.equal(missing.draft?.hour, null);
  assert.equal(enterDueTime(missing.draft, '١٧:٣٠').dueAt, '2027-01-01T15:30:00.000Z');

  const alternatives = parseDue('أرسل التقرير آخر يوم من هذا الشهر أو أول يوم من الشهر القادم الساعة ١٨:٠٠', anchor);
  assert.equal(alternatives.dueAt, null);
  assert.deepEqual(alternatives.draft?.calendarChoices, ['2026-12-31', '2027-01-01']);
  const sameClause = parseDue('أرسل التقرير آخر يوم من هذا الشهر، أول يوم من الشهر القادم الساعة ١٨:٠٠', anchor);
  assert.equal(sameClause.dueAt, null);
  assert.deepEqual(sameClause.draft?.calendarChoices, ['2026-12-31', '2027-01-01']);

  for (const text of [
    'أرسل التقرير أول يوم عمل من الشهر القادم الساعة ١٨:٠٠',
    'أرسل التقرير قبل أول يوم من الشهر القادم الساعة ١٨:٠٠',
    'أرسل التقرير بعد الاجتماع أول يوم من الشهر القادم الساعة ١٨:٠٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, null, text);
  assert.equal(parseDue('الاجتماع أول يوم من الشهر القادم الساعة ١٨:٠٠؛ موعد التسليم بكرا الساعة ١٧:٠٠', anchor)
    .dueAt, '2026-12-30T15:00:00.000Z');
});

test('explicit Gregorian year boundaries use the original Jerusalem year and need a clock', () => {
  const anchor = '2026-12-29T08:00:00Z';
  const first = 'أول يوم من السنة الميلادية القادمة';
  const last = 'آخر يوم من هذه السنة الميلادية';
  assert.equal(parseDue(`أرسل التقرير ${first} الساعة ١٨:٠٠`, anchor).dueAt, '2027-01-01T16:00:00.000Z');
  assert.equal(parseDue(`أرسل التقرير ${last} الساعة ١٨:٠٠`, anchor).dueAt, '2026-12-31T16:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير آخر يوم من هذا العام الميلادي الساعة ١٨:٠٠', anchor).dueAt, '2026-12-31T16:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير أول يوم من العام الميلادي المقبل الساعة ١٨:٠٠', anchor).dueAt, '2027-01-01T16:00:00.000Z');
  assert.equal(parseDue(`أرسل التقرير ${first} الساعة ١٨:٠٠`, '2026-12-31T22:30:00Z').dueAt, '2028-01-01T16:00:00.000Z');
  assert.equal(parseDue(`أرسل التقرير ${first} الساعة ١٨:٠٠`, '9999-12-15T08:00:00Z').dueAt, null);

  for (const [wording, day] of [[first, '2027-01-01'], [last, '2026-12-31']]) {
    const missing = parseDue(`أرسل التقرير ${wording}`, anchor);
    assert.equal(missing.dueAt, null);
    assert.equal(missing.draft?.day, day);
    assert.equal(missing.draft?.hour, null);
    assert.equal(enterDueTime(missing.draft, '١٧:٣٠').dueAt, `${day}T15:30:00.000Z`);
  }
  for (const separator of [' أو ', '، ']) {
    const competing = parseDue(`أرسل التقرير ${last}${separator}${first} الساعة ١٨:٠٠`, anchor);
    assert.equal(competing.dueAt, null);
    assert.deepEqual(competing.draft?.calendarChoices, ['2026-12-31', '2027-01-01']);
  }
  for (const wording of [
    `قبل ${first}`, `قبل حلول ${last}`, `بعد الاجتماع ${first}`,
    'آخر يوم من هذه السنة الهجرية', 'أول يوم من السنة الدراسية القادمة',
    'أول يوم من السنة القادمة', 'أول يوم عمل من السنة الميلادية القادمة',
  ]) assert.equal(parseDue(`أرسل التقرير ${wording} الساعة ١٨:٠٠`, anchor).dueAt, null, wording);
  assert.equal(parseDue(`الاجتماع ${first} الساعة ١٨:٠٠؛ موعد التسليم بكرا الساعة ١٧:٠٠`, anchor).dueAt,
    '2026-12-30T15:00:00.000Z');
});

test('formal first and last day phrases are not mistaken for today', () => {
  const anchor = '2026-12-29T08:00:00Z';
  const first = 'في اليوم الأول من السنة الميلادية القادمة';
  const last = 'في اليوم الأخير من هذه السنة الميلادية';
  for (const [wording, expected] of [
    [first, '2027-01-01'],
    [last, '2026-12-31'],
    ['في اليوم الأول من الشهر القادم', '2027-01-01'],
    ['في اليوم الأخير من هذا الشهر', '2026-12-31'],
    ['اليوم', '2026-12-29'],
  ]) assert.equal(parseDue(`أرسل التقرير ${wording} الساعة ١٨:٠٠`, anchor).dueAt,
    `${expected}T16:00:00.000Z`, wording);
  const missing = parseDue(`أرسل التقرير ${first}`, anchor);
  assert.equal(missing.dueAt, null);
  assert.equal(missing.draft?.day, '2027-01-01');
  assert.equal(missing.draft?.hour, null);
  const competing = parseDue(`أرسل التقرير ${last} أو ${first} الساعة ١٨:٠٠`, anchor);
  assert.equal(competing.dueAt, null);
  assert.deepEqual(competing.draft?.calendarChoices, ['2026-12-31', '2027-01-01']);
  for (const wording of [
    'في اليوم الأول من السنة الهجرية القادمة', 'في اليوم الأخير من هذه السنة الدراسية',
    'في اليوم الأول من السنة القادمة', 'في اليوم الأول للعمل',
    'قبل اليوم الأول من السنة الميلادية القادمة',
  ]) {
    const result = parseDue(`أرسل التقرير ${wording} الساعة ١٨:٠٠`, anchor);
    assert.equal(result.dueAt, null, wording);
    assert.equal(result.draft?.day, null, wording);
  }
});

test('unsupported ordinal day phrases retain the clock without guessing today', () => {
  const anchor = '2026-12-29T08:00:00Z';
  for (const wording of [
    'اليوم الثاني من الشهر القادم', 'اليوم الخامس من السنة الهجرية',
    'اليوم الحادي عشر من هذا الشهر', 'اليوم الثالث والعشرين من الشهر القادم',
    'اليوم العشرين من هذه السنة الدراسية', 'اليوم الثلاثون من هذه السنة الدراسية',
    'اليوم التالت من التدريب',
  ]) {
    const result = parseDue(`أرسل التقرير في ${wording} الساعة ١٨:٣٠`, anchor);
    assert.equal(result.dueAt, null, wording);
    assert.equal(result.draft?.day, null, wording);
    assert.equal(result.draft?.hour, 18, wording);
    assert.equal(result.draft?.minute, 30, wording);
  }
  assert.equal(parseDue('أرسل التقرير اليوم الساعة ١٨:٣٠', anchor).dueAt, '2026-12-29T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير في اليوم الثاني من الشهر القادم، ٢٠٢٧-٠١-٠٢ الساعة ١٨:٣٠', anchor).dueAt,
    '2027-01-02T16:30:00.000Z');
});

test('a numbered day of this or next month uses the source calendar without rolling invalid dates', () => {
  const anchor = '2026-12-29T08:00:00Z';
  const next = 'في اليوم ٢ من الشهر القادم';
  for (const [wording, source, expected] of [
    [next, anchor, '2027-01-02'],
    ['في اليوم ٣١ من هذا الشهر', anchor, '2026-12-31'],
    ['في اليوم ٢٩ من الشهر المقبل', '2028-01-30T08:00:00Z', '2028-02-29'],
    [next, '2026-12-31T22:30:00Z', '2027-02-02'],
    ['اليوم', anchor, '2026-12-29'],
  ]) assert.equal(parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, source).dueAt,
    `${expected}T16:30:00.000Z`, wording);
  const noHour = parseDue(`أرسل التقرير ${next}`, anchor);
  assert.equal(noHour.dueAt, null);
  assert.equal(noHour.draft?.day, '2027-01-02');
  assert.equal(noHour.draft?.hour, null);
  assert.equal(enterDueTime(noHour.draft, '١٧:٣٠').dueAt, '2027-01-02T15:30:00.000Z');

  const alternatives = parseDue('أرسل التقرير اليوم ٣١ من هذا الشهر أو اليوم ٢ من الشهر القادم الساعة ١٨:٣٠', anchor);
  assert.equal(alternatives.dueAt, null);
  assert.deepEqual(alternatives.draft?.calendarChoices, ['2026-12-31', '2027-01-02']);
  for (const [wording, source] of [
    ['اليوم ٣٠ من الشهر القادم', '2028-01-30T08:00:00Z'],
    ['اليوم ٢٩ من الشهر القادم', '2027-01-30T08:00:00Z'],
    ['اليوم ٠ من هذا الشهر', anchor], ['اليوم ١٠٠ من هذا الشهر', anchor],
    [next, '9999-12-15T08:00:00Z'], ['اليوم ٥ من السنة الهجرية', anchor],
    ['اليوم ٢ من الشهر الهجري القادم', anchor], ['قبل اليوم ٢ من الشهر القادم', anchor],
    ['بعد الاجتماع اليوم ٢ من الشهر القادم', anchor],
  ]) {
    const result = parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, source);
    assert.equal(result.dueAt, null, wording);
    assert.equal(result.draft?.day, null, wording);
  }
  assert.equal(parseDue('الاجتماع اليوم ٢ من الشهر القادم الساعة ١٨:٣٠؛ التسليم بكرا الساعة ١٧:٠٠', anchor).dueAt,
    '2026-12-30T15:00:00.000Z');
});

test('compact numbered day choices share their calendar month and never fall back to today', () => {
  const anchor = '2026-12-29T08:00:00Z';
  for (const [month, days] of [
    ['الشهر القادم', ['2027-01-02', '2027-01-03']],
    ['هذا الشهر', ['2026-12-02', '2026-12-03']],
  ]) {
    for (const clock of ['', ' الساعة ١٨:٣٠']) {
      const result = parseDue(`أرسل التقرير اليوم ٢ أو ٣ من ${month}${clock}`, anchor);
      assert.equal(result.dueAt, null);
      assert.deepEqual(result.draft?.calendarChoices, days);
    }
  }
  const invalid = parseDue('أرسل التقرير اليوم ٢٩ أو ٣٠ من الشهر القادم الساعة ١٨:٣٠', '2028-01-29T08:00:00Z');
  assert.equal(invalid.dueAt, null);
  assert.equal(invalid.draft?.day, null, 'an invalid alternative cannot force the other date');
  const three = parseDue('أرسل التقرير اليوم ٢ أو ٣ من الشهر القادم أو بكرا الساعة ١٨:٣٠', anchor);
  assert.equal(three.dueAt, null);
  assert.deepEqual(three.draft?.calendarChoices, ['2026-12-30', '2027-01-02', '2027-01-03']);
  for (const wording of [
    'قبل اليوم ٢ أو ٣ من الشهر القادم', 'بعد الاجتماع اليوم ٢ أو ٣ من الشهر القادم',
    'اليوم ٢ أو ٣ من الشهر الهجري القادم', 'اليوم ٢ أو ٣ من السنة الدراسية',
  ]) {
    const result = parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, anchor);
    assert.equal(result.dueAt, null, wording);
    assert.equal(result.draft?.day, null, wording);
    assert.equal(result.draft?.calendarChoices, undefined, wording);
  }
  assert.equal(parseDue('الاجتماع اليوم ٢ أو ٣ من الشهر القادم الساعة ١٨:٣٠؛ موعد التسليم بكرا الساعة ١٧:٠٠', anchor).dueAt,
    '2026-12-30T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير اليوم الساعة ١٨:٣٠', anchor).dueAt, '2026-12-29T16:30:00.000Z');
});

test('comma lists and repeated day markers do not add today to numbered choices', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const [list, dates] of [
    ['٢، ٣ أو ٤', ['2027-01-02', '2027-01-03', '2027-01-04']],
    ['٢, ٣، أو ٤', ['2027-01-02', '2027-01-03', '2027-01-04']],
    ['٢ أو اليوم ٣', ['2027-01-02', '2027-01-03']],
    ['٢، اليوم ٣ أو اليوم ٤', ['2027-01-02', '2027-01-03', '2027-01-04']],
  ]) {
    const result = parseDue(`أرسل التقرير اليوم ${list} من الشهر القادم الساعة ١٨:٣٠`, anchor);
    assert.equal(result.dueAt, null, list);
    assert.deepEqual(result.draft?.calendarChoices, dates);
    assert.equal(clarifyDue(result.draft, '2027-01-03').dueAt, '2027-01-03T16:30:00.000Z');
  }
  const invalid = parseDue('أرسل التقرير اليوم ٢، ٣ أو ٣٢ من الشهر القادم الساعة ١٨:٣٠', anchor);
  assert.equal(invalid.dueAt, null);
  assert.deepEqual(invalid.draft?.calendarChoices, ['2027-01-02', '2027-01-03']);
  assert.equal(invalid.draft?.hour, null);
  for (const text of [
    'أرسل التقرير قبل اليوم ٢، ٣ أو ٤ من الشهر القادم الساعة ١٨:٣٠',
    'أرسل التقرير اليوم ٢ أو اليوم ٣ من الشهر الهجري القادم الساعة ١٨:٣٠',
    'أرسل التقرير اليوم ٢، ٣ أو ٤ من الشهر الهجري القادم الساعة ١٨:٣٠',
  ]) {
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.equal(result.draft?.calendarChoices, undefined, text);
  }
  const labeled = parseDue('الاجتماع اليوم الساعة ١٣:٠٠؛ موعد التسليم اليوم ٢، ٣ أو ٤ من الشهر القادم الساعة ١٨:٣٠', anchor);
  assert.deepEqual(labeled.draft?.calendarChoices, ['2027-01-02', '2027-01-03', '2027-01-04']);
  assert.equal(clarifyDue(labeled.draft, '2027-01-03').dueAt, '2027-01-03T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير اليوم ٢٠ صفحة الساعة ١٨:٣٠', anchor).dueAt, '2026-12-31T16:30:00.000Z');
});

test('one clock written after a clean compact date choice is kept until the date is chosen', () => {
  const anchor = '2026-12-29T08:00:00Z';
  const result = parseDue('أرسل التقرير اليوم ٢ أو ٣ من الشهر القادم الساعة ١٨:٣٠.', anchor);
  assert.equal(result.dueAt, null);
  assert.deepEqual(result.draft?.calendarChoices, ['2027-01-02', '2027-01-03']);
  assert.match(duePrompt(result.draft).text, /الوقت المكتوب: 18:30 بتوقيت القدس/u);
  assert.equal(clarifyDue(result.draft, '2027-01-03').dueAt, '2027-01-03T16:30:00.000Z');
  for (const draft of [
    { ...result.draft, beforeHour: true }, { ...result.draft, nightBoundary: true },
    { ...result.draft, period: null }, { ...result.draft, hour: 25 },
  ]) assert.doesNotMatch(duePrompt(draft).text, /الوقت المكتوب:/u);
  for (const text of [
    'أرسل التقرير اليوم ٢ أو ٣ من الشهر القادم',
    'أرسل التقرير اليوم ٢ أو ٣ من الشهر القادم الساعة ١٨:٣٠ أو الساعة ١٩:٠٠',
    'أرسل التقرير الساعة ١٧:٣٠ اليوم ٢ أو ٣ من الشهر القادم الساعة ١٨:٣٠',
    'أرسل التقرير اليوم ٢ أو ٣ من الشهر القادم أو بكرا الساعة ١٨:٣٠',
    'أرسل التقرير اليوم ٢ أو ٣ من الشهر القادم الساعة ١٨:٣٠ بتوقيت القاهرة',
  ]) {
    const ambiguous = parseDue(text, anchor);
    assert.equal(ambiguous.dueAt, null, text);
    assert.equal(ambiguous.draft?.hour, null, text);
    assert.doesNotMatch(duePrompt(ambiguous.draft).text, /الوقت المكتوب:/u);
  }
});

test('a shared morning or evening clock follows the chosen date without guessing the period or occurrence', () => {
  const anchor = '2026-12-29T08:00:00Z';
  for (const [clock, label, expected] of [
    ['٦:٣٠ مساءً', '18:30', '2027-01-03T16:30:00.000Z'],
    ['١٢:٣٠ صباحًا', '00:30', '2027-01-02T22:30:00.000Z'],
    ['١٢:٣٠ مساءً', '12:30', '2027-01-03T10:30:00.000Z'],
  ]) {
    const result = parseDue(`أرسل التقرير اليوم ٢ أو ٣ من الشهر القادم الساعة ${clock}`, anchor);
    assert.equal(result.dueAt, null);
    assert.ok(duePrompt(result.draft).text.includes(`الوقت المكتوب: ${label} بتوقيت القدس`));
    assert.equal(clarifyDue(result.draft, '2027-01-03').dueAt, expected);
  }
  for (const clock of [
    '٦:٣٠', '١٨:٣٠ صباحًا', '٦:٣٠ صباحًا أو الساعة ٦:٣٠ مساءً',
    '٦:٣٠ مساءً بتوقيت القاهرة', '٦:٣٠ صباحًا مساءً',
  ]) {
    const result = parseDue(`أرسل التقرير اليوم ٢ أو ٣ من الشهر القادم الساعة ${clock}`, anchor);
    assert.equal(result.dueAt, null);
    assert.doesNotMatch(duePrompt(result.draft).text, /الوقت المكتوب:/u);
    assert.equal(clarifyDue(result.draft, '2027-01-03').dueAt, null);
  }
  const overlap = parseDue('أرسل التقرير اليوم ٢٦ أو ٢٧ من هذا الشهر الساعة ١:٣٠ صباحًا', '2025-10-24T08:00:00Z');
  assert.equal(overlap.dueAt, null);
  assert.match(duePrompt(overlap.draft).text, /الوقت المكتوب: 01:30 بتوقيت القدس/u);
  const chosen = clarifyDue(overlap.draft, '2025-10-26');
  assert.equal(chosen.dueAt, null);
  assert.deepEqual(chosen.draft?.alternatives, ['2025-10-25T22:30:00.000Z', '2025-10-25T23:30:00.000Z']);
  assert.equal(clarifyDue(chosen.draft, 'dst1').dueAt, '2025-10-25T23:30:00.000Z');
});

test('a stated Hijri, lunar or academic month is not interpreted as Gregorian', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const wording of [
    'أول يوم من الشهر القادم الهجري', 'أول يوم من الشهر القادم الدراسي',
    'آخر يوم من هذا الشهر الهجري', 'اليوم ٢ من الشهر القادم القمري',
    'اليوم الأول من الشهر المقبل (الهجري)', 'اليوم ٢، ٣ أو ٤ من الشهر القادم القمري',
    'أول يوم من الشهر الهلالي القادم', 'آخر يوم من هذا الشهر الأكاديمي',
  ]) {
    const result = parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, anchor);
    assert.equal(result.dueAt, null, wording);
    assert.equal(result.draft?.day, null, wording);
    assert.equal(result.draft?.calendarChoices, undefined, wording);
    assert.equal(result.draft?.hour, 18, wording);
    assert.equal(result.draft?.minute, 30, wording);
    assert.equal(enterDueDate(result.draft, '٢٠٢٧-٠١-٠٧').dueAt, '2027-01-07T16:30:00.000Z', wording);
  }
  const noHour = parseDue('أرسل التقرير أول يوم من الشهر القادم الهجري', anchor);
  assert.equal(noHour.dueAt, null);
  assert.equal(noHour.draft?.day, null);
  assert.equal(noHour.draft?.hour, null);
  const alternatives = parseDue('أرسل التقرير أول يوم من الشهر القادم الهجري أو بكرا الساعة ١٨:٣٠', anchor);
  assert.equal(alternatives.dueAt, null, 'a readable alternative does not cancel the unresolved calendar');
  assert.equal(alternatives.draft?.day, null);
  for (const [wording, due] of [
    ['أول يوم من الشهر القادم', '2027-01-01T16:30:00.000Z'],
    ['آخر يوم من هذا الشهر', '2026-12-31T16:30:00.000Z'],
    ['اليوم ٢ من الشهر القادم', '2027-01-02T16:30:00.000Z'],
  ]) assert.equal(parseDue(`أرسل التقرير الدراسي ${wording} الساعة ١٨:٣٠`, anchor).dueAt, due, wording);
});

test('Arabic Gregorian month names resolve only with a valid explicit day and year', () => {
  const anchor = '2026-12-29T08:00:00Z';
  for (const [wording, expected] of [
    ['أرسل التقرير ٣١ ديسمبر ٢٠٢٦ الساعة ١٨:٠٠', '2026-12-31T16:00:00.000Z'],
    ['أرسل التقرير يوم ١ يناير ٢٠٢٧ الساعة ١٨:٠٠', '2027-01-01T16:00:00.000Z'],
    ['أرسل التقرير ٢٩ شباط ٢٠٢٨ الساعة ١٨:٠٠', '2028-02-29T16:00:00.000Z'],
    ['أرسل التقرير في ١ كانون الثاني ٢٠٢٧ الساعة ١٨:٠٠', '2027-01-01T16:00:00.000Z'],
  ]) assert.equal(parseDue(wording, anchor).dueAt, expected, wording);

  for (const text of [
    'أرسل التقرير يوم ٣١ ديسمبر الساعة ١٨:٠٠',
    'أرسل التقرير يوم ٣١ شباط ٢٠٢٧ الساعة ١٨:٠٠',
    'أرسل التقرير ٢٩ فبراير ٢٠٢٧ الساعة ١٨:٠٠',
    'أرسل التقرير ٢ رمضان ١٤٤٨ الساعة ١٨:٠٠',
    'أرسل التقرير قبل ٣١ ديسمبر ٢٠٢٦ الساعة ١٨:٠٠',
    'أرسل التقرير بعد الاجتماع يوم ٣١ ديسمبر ٢٠٢٦ الساعة ١٨:٠٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, null, text);

  const choices = parseDue('أرسل التقرير ٣١ ديسمبر ٢٠٢٦ أو ٢٠٢٧-٠١-٠١ الساعة ١٨:٠٠', anchor);
  assert.equal(choices.dueAt, null);
  assert.deepEqual(choices.draft?.calendarChoices, ['2026-12-31', '2027-01-01']);
  const distinct = parseDue('الاجتماع ٣١ ديسمبر ٢٠٢٦ الساعة ١٨:٠٠؛ موعد التسليم ١ يناير ٢٠٢٧ الساعة ١٧:٠٠', anchor);
  assert.equal(distinct.dueAt, '2027-01-01T15:00:00.000Z');
});

test('a standalone card reply accepts Arabic Gregorian dates without guessing the year or hour', () => {
  const draft = startDue('2026-12-29T08:00:00Z').draft;
  const dateOnly = enterDueDate(draft, '١ كانون الثاني ٢٠٢٧');
  assert.equal(dateOnly.dueAt, null);
  assert.equal(dateOnly.draft.day, '2027-01-01');
  assert.equal(enterDueDate(draft, '١ كانون الثاني ٢٠٢٧ ١٧ : ٠٠').dueAt, '2027-01-01T15:00:00.000Z');
  assert.equal(enterDueDate(dateOnly.draft, '٢ كانون الثاني ٢٠٢٧'), null);
  const overlap = enterDueDate(draft, '٢٦ تشرين الأول ٢٠٢٥ ٠١:٣٠');
  assert.equal(overlap.dueAt, null);
  assert.equal(overlap.draft.alternatives.length, 2);
  for (const input of [
    '٣١ شباط ٢٠٢٧ ١٧:٠٠', '١ كانون الثاني ١٧:٠٠', '١ محرم ١٤٤٩ ١٧:٠٠',
    '١ يناير ٢٠٢٧ هجري ١٧:٠٠', '١ يناير ٠٠٠٠ ١٧:٠٠', 'اجتماع ١ يناير ٢٠٢٧',
    '١ كانون\nالثاني ٢٠٢٧ ١٧:٠٠', '١ يناير ٢٠٢٧ ١٧:٠٠ أو ١٨:٠٠', '١ يناير ٢٠٢٧ ١٧:٠٠+02:00',
  ]) assert.equal(enterDueDate(draft, input), null, input);
});

test('a written weekday must agree with its adjacent Gregorian deadline', () => {
  const anchor = '2026-12-29T08:00:00Z';
  for (const input of [
    'أرسل التقرير يوم الثلاثاء ١ كانون الثاني ٢٠٢٧ الساعة ١٧:٠٠',
    'أرسل التقرير يوم الثلاثاء ١ كانون الثاني ٢٠٢٧',
    'أرسل التقرير يوم الثلاثاء الموافق ٢٠٢٧-٠١-٠١ الساعة ١٧:٠٠',
    'أرسل التقرير يوم الثلاثاء الموافق ١/١/٢٠٢٧ الساعة ١٧:٠٠',
    'أرسل التقرير الثلاثاء ١ يناير ٢٠٢٧ أو ٢ يناير ٢٠٢٧ الساعة ١٧:٠٠',
  ]) {
    const result = parseDue(input, anchor);
    assert.equal(result.dueAt, null, input);
    assert.deepEqual(result.draft, { ...startDue(anchor).draft, weekdayReview: true }, input);
  }
  for (const input of [
    'أرسل التقرير يوم الجمعة ١ كانون الثاني ٢٠٢٧ الساعة ١٧:٠٠',
    'أرسل التقرير يوم الجمعة الموافق ٢٠٢٧-٠١-٠١ الساعة ١٧:٠٠',
    'أرسل التقرير يوم الجمعة الموافق ١/١/٢٠٢٧ الساعة ١٧:٠٠',
    'الاجتماع يوم الثلاثاء ١ كانون الثاني ٢٠٢٧ الساعة ١٨:٠٠؛ موعد التسليم ١ يناير ٢٠٢٧ الساعة ١٧:٠٠',
    'أرسل تقرير الثلاثاء عن الحضور في ١ كانون الثاني ٢٠٢٧ الساعة ١٧:٠٠',
  ]) assert.equal(parseDue(input, anchor).dueAt, '2027-01-01T15:00:00.000Z', input);
});


test('a weekday also applies to a complete date immediately enclosed in parentheses', () => {
  const anchor = '2026-12-29T08:00:00Z';
  for (const input of [
    'التسليم الثلاثاء (١ كانون الثاني ٢٠٢٧) الساعة ١٧:٠٠',
    'التسليم الثلاثاء(٢٠٢٧-٠١-٠١) الساعة ١٧:٠٠',
    'التسليم يوم الثلاثاء الموافق ( ١/١/٢٠٢٧ ) الساعة ١٧:٠٠',
  ]) {
    const result = parseDue(input, anchor);
    assert.equal(result.dueAt, null, input);
    assert.equal(result.draft?.weekdayReview, true, input);
  }
  for (const input of [
    'التسليم الجمعة (١ كانون الثاني ٢٠٢٧) الساعة ١٧:٠٠',
    'الاجتماع الثلاثاء (١ كانون الثاني ٢٠٢٧) الساعة ١٦:٠٠؛ موعد التسليم ١ كانون الثاني ٢٠٢٧ الساعة ١٧:٠٠',
    'أرسل تقرير الثلاثاء (ملاحظات الحضور)، موعد التسليم ١ كانون الثاني ٢٠٢٧ الساعة ١٧:٠٠',
  ]) assert.equal(parseDue(input, anchor).dueAt, '2027-01-01T15:00:00.000Z', input);
  for (const input of [
    'التسليم الثلاثاء (١ كانون الثاني ٢٠٢٧ الساعة ١٧:٠٠',
    'التسليم الثلاثاء (١ كانون الثاني ٢٠٢٧ للنسخة النهائية) الساعة ١٧:٠٠',
    'التسليم الثلاثاء (١ كانون\nالثاني ٢٠٢٧) الساعة ١٧:٠٠',
  ]) assert.notEqual(parseDue(input, anchor).draft?.weekdayReview, true, input);
});

test('the conflicting weekday prompt survives reload and is cleared when a date is chosen', () => {
  const anchor = '2026-12-29T08:00:00Z';
  const parsed = parseDue('التسليم الثلاثاء ١ كانون الثاني ٢٠٢٧ الساعة ١٧:٠٠', anchor);
  const draft = readDueDraft(JSON.stringify(parsed.draft));
  const warning = /اسم يوم الأسبوع لا يطابق التاريخ المكتوب/u;
  assert.match(duePrompt(draft).text, warning);
  const paged = clarifyDue(draft, 'w2027-01-05').draft;
  assert.match(duePrompt(readDueDraft(JSON.stringify(paged))).text, warning);
  for (const chosen of [clarifyDue(paged, '2027-01-05'), enterDueDate(draft, '٢ كانون الثاني ٢٠٢٧')]) {
    assert.equal(chosen.dueAt, null);
    assert.equal(Object.hasOwn(chosen.draft, 'weekdayReview'), false);
    assert.doesNotMatch(duePrompt(chosen.draft).text, warning);
    assert.ok(readDueDraft(JSON.stringify(chosen.draft)));
    assert.ok(enterDueTime(chosen.draft, '١٧:٠٠').dueAt);
  }
  for (const unrelated of [
    { weekdayReview: 'true' }, { weekdayReview: false }, { day: '2027-01-01' },
    { hour: 17, period: '24h' }, { minute: 15 }, { zoneReview: true },
    { calendarChoices: ['2027-01-01', '2027-01-02'] },
  ]) assert.equal(readDueDraft(JSON.stringify({ ...draft, ...unrelated })), null);
});

test('an adjacent Gregorian date without a year does not fall back to the next named weekday', () => {
  const anchor = '2027-01-03T08:00:00Z';
  for (const input of [
    'أرسل التقرير الجمعة ١ كانون الثاني الساعة ١٧:٠٠',
    'أرسل التقرير الجمعة (١ كانون الثاني) الساعة ١٧:٠٠',
    'التسليم الجمعة الموافق ١ يناير',
    'التسليم الثلاثاء ١ كانون الثاني، ٢٠٢٧ الساعة ١٧:٠٠',
    'التسليم الجمعة (١ كانون الثاني) أو ١٥ يناير ٢٠٢٧ الساعة ١٧:٠٠',
  ]) assert.deepEqual(parseDue(input, anchor), { dueAt: null, draft: { ...startDue(anchor).draft, yearReview: true } }, input);

  for (const [input, expected] of [
    ['التسليم الجمعة ١ كانون الثاني ٢٠٢٧ الساعة ١٧:٠٠', '2027-01-01T15:00:00.000Z'],
    ['التسليم الجمعة (١ كانون الثاني ٢٠٢٧) الساعة ١٧:٠٠', '2027-01-01T15:00:00.000Z'],
    ['التسليم الجمعة ١٠ صفحات الساعة ١٧:٠٠', '2027-01-08T15:00:00.000Z'],
    ['التسليم الجمعة الساعة ١٧:٠٠', '2027-01-08T15:00:00.000Z'],
    ['الاجتماع الجمعة (١ كانون الثاني) الساعة ١٦:٠٠؛ موعد التسليم ١٥ كانون الثاني ٢٠٢٧ الساعة ١٧:٠٠', '2027-01-15T15:00:00.000Z'],
  ]) assert.equal(parseDue(input, anchor).dueAt, expected, input);
});

test('a short numeric date beside a weekday asks for a year without treating a ratio as a date', () => {
  const anchor = '2027-01-03T08:00:00Z';
  for (const input of [
    'التسليم الجمعة ١/١ الساعة ١٧:٠٠',
    'التسليم الجمعة (١/١) الساعة ١٧:٠٠',
    'التسليم الجمعة ( ٠١/٠١ ) عند الساعة ١٧',
    'التسليم الجمعة الموافق ١/١ ١٧:٠٠',
    'أرسل التقرير الجمعة ١/١.',
  ]) assert.deepEqual(parseDue(input, anchor), { dueAt: null, draft: { ...startDue(anchor).draft, yearReview: true } }, input);
  for (const [input, expected] of [
    ['أرسل الجمعة ٣/٤ الملف الساعة ١٧:٠٠', '2027-01-08T15:00:00.000Z'],
    ['أرسل الجمعة ٣/٤ صفحات التقرير الساعة ١٧:٠٠', '2027-01-08T15:00:00.000Z'],
    ['التسليم الجمعة ١/١/٢٠٢٧ الساعة ١٧:٠٠', '2027-01-01T15:00:00.000Z'],
    ['التسليم الجمعة (١/١/٢٠٢٧) الساعة ١٧:٠٠', '2027-01-01T15:00:00.000Z'],
    ['الاجتماع الجمعة (١/١) الساعة ١٦:٠٠؛ موعد التسليم ١٥/١/٢٠٢٧ الساعة ١٧:٠٠', '2027-01-15T15:00:00.000Z'],
  ]) assert.equal(parseDue(input, anchor).dueAt, expected, input);
});


test('the missing-year prompt stays on the calendar until the coordinator enters a full date', () => {
  const anchor = '2027-01-03T08:00:00Z';
  const { draft } = parseDue('التسليم الجمعة ١/١ الساعة ١٧:٠٠', anchor);
  const restored = readDueDraft(JSON.stringify(draft));
  const needsYear = /السنة غير واضحة في التاريخ المكتوب/u;
  assert.match(duePrompt(restored).text, needsYear);
  assert.equal(enterDueDate(restored, '١/١ ١٧:٠٠'), null);
  const moved = clarifyDue(restored, 'w2027-01-10').draft;
  assert.match(duePrompt(readDueDraft(JSON.stringify(moved))).text, needsYear);
  for (const chosen of [clarifyDue(moved, '2027-01-15'), enterDueDate(restored, '١٥/١/٢٠٢٧')]) {
    assert.equal(chosen.dueAt, null);
    assert.ok(readDueDraft(JSON.stringify(chosen.draft)));
    assert.equal(Object.hasOwn(chosen.draft, 'yearReview'), false);
    assert.doesNotMatch(duePrompt(chosen.draft).text, needsYear);
    assert.equal(enterDueTime(chosen.draft, '١٧:٠٠').dueAt, '2027-01-15T15:00:00.000Z');
  }
  for (const extra of [
    { yearReview: 'true' }, { yearReview: false }, { yearReview: null }, { weekdayReview: true },
    { zoneReview: true }, { day: '2027-01-15' }, { hour: 17, period: '24h' },
  ]) assert.equal(readDueDraft(JSON.stringify({ ...draft, ...extra })), null);
});

test('a prayer or iftar reference keeps the day but needs a delivery hour', () => {
  const anchor = '2026-12-16T09:00:00Z';
  for (const text of [
    'أرسل التقرير الخميس بعد صلاة العصر',
    'أرسل التقرير الخميس قبل الإفطار',
    'أرسل التقرير بكرا بعد صلاة المغرب',
  ]) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, '2026-12-17', text);
    assert.equal(parsed.draft?.hour, null, text);
    assert.match(duePrompt(parsed.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(parsed.draft, '١٧:٣٠').dueAt, '2026-12-17T15:30:00.000Z');
  }
  const explicit = parseDue('أرسل التقرير الخميس بعد صلاة العصر، موعد التسليم الساعة ١٧:٣٠', anchor);
  assert.equal(explicit.dueAt, '2026-12-17T15:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير الخميس', anchor).dueAt, '2026-12-17T21:59:00.000Z');
});

test('a day followed by an approximate time of day keeps the day and asks for an hour', () => {
  const anchor = '2026-12-16T09:00:00Z';
  for (const when of [
    'بكرا الصبح', 'بكرا المسا', 'غدًا صباحًا', 'الخميس صباحًا', 'الخميس بالليل',
    'بكرا عند الظهر', 'الخميس قبل المغرب', 'بكرا بعد المغرب', '2026-12-17 مساءً',
  ]) {
    const parsed = parseDue('أرسل التقرير ' + when, anchor);
    assert.equal(parsed.dueAt, null, when);
    assert.equal(parsed.draft?.day, '2026-12-17', when);
    assert.equal(parsed.draft?.hour, null, when);
    assert.match(duePrompt(parsed.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(parsed.draft, '١٧:٣٠').dueAt, '2026-12-17T15:30:00.000Z');
  }
  for (const text of ['أرسل التقرير بكرا', 'أرسل تقرير الفترة الصباحية بكرا', 'أرسل بكرا تقرير الصبح']) {
    assert.equal(parseDue(text, anchor).dueAt, '2026-12-17T21:59:00.000Z', text);
  }
  assert.equal(parseDue('أرسل التقرير بكرا المسا الساعة ١٨:٣٠', anchor).dueAt, '2026-12-17T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير الخميس عند الظهر، موعد التسليم الساعة ١٧:٣٠', anchor).dueAt,
    '2026-12-17T15:30:00.000Z');
});

test('relative dates keep the Jerusalem day when followed by an approximate period', () => {
  const parse = when => parseDue('أرسل التقرير ' + when, '2026-12-18T10:00:00Z');
  for (const [when, day] of [
    ['بعد يومين الصبح', '2026-12-20'],
    ['بعد يومين من اليوم الصبح', '2026-12-20'],
    ['بعد يومين عند الظهر', '2026-12-20'],
    ['بعد يومين قبل المغرب', '2026-12-20'],
    ['الخميس الجاي الصبح', '2026-12-24'],
    ['الخميس اللي جاي المسا', '2026-12-24'],
  ]) {
    const parsed = parse(when);
    assert.equal(parsed.dueAt, null, when);
    assert.equal(parsed.draft?.day, day, when);
    assert.equal(parsed.draft?.hour, null, when);
    assert.equal(enterDueTime(parsed.draft, '٠٩:٣٠').dueAt, day + 'T07:30:00.000Z', when);
  }
  assert.equal(parse('بعد يومين الساعة ١٧:٣٠').dueAt, '2026-12-20T15:30:00.000Z');
  assert.equal(parse('بعد يومين المسا الساعة ١٧:٣٠').dueAt, '2026-12-20T15:30:00.000Z');
  const meeting = parse('بعد يومين من الاجتماع الصبح');
  assert.equal(meeting.dueAt, null);
  assert.equal(meeting.draft?.day, null);
  assert.equal(parse('بعد يومين تقرير الصبح').dueAt, null);
  const choices = parse('بعد يومين الصبح أو الخميس المسا');
  assert.equal(choices.dueAt, null);
  assert.deepEqual(choices.draft?.calendarChoices, ['2026-12-20', '2026-12-24']);
});

test('a spoken third of an hour works in assignments and time replies, not in task text', () => {
  const anchor = '2026-12-18T10:00:00Z';
  const parse = text => parseDue('أرسل التقرير بكرا ' + text, anchor);
  assert.equal(parse('الساعة ١٧ إلا ثلث').dueAt, '2026-12-19T14:40:00.000Z');
  assert.equal(parse('الساعة الخامسة إلا تلت مساءً').dueAt, '2026-12-19T14:40:00.000Z');
  assert.equal(parse('الساعة ١٧ وثلث').dueAt, '2026-12-19T15:20:00.000Z');
  assert.equal(parse('الساعة ١٧ وثلث التقرير ناقص').dueAt, '2026-12-19T15:00:00.000Z');
  assert.equal(parse('الساعة ١٧ إلا ربع').dueAt, '2026-12-19T14:45:00.000Z');
  assert.equal(parse('الساعة ١٧:٣٠ إلا ثلث').dueAt, null);
  const midnight = parse('الساعة ١٢ إلا تلت ليلًا');
  assert.equal(midnight.dueAt, null);
  const midnightOptions = duePrompt(midnight.draft).options;
  assert.ok(midnightOptions.some(option => option.label.includes('2026-12-18 23:40')));
  assert.ok(midnightOptions.some(option => option.label.includes('2026-12-19 23:40')));
  const clearDay = parse('الصبح').draft;
  assert.equal(enterDueTime(clearDay, 'الساعة ٥ إلا تلت صباحًا').dueAt, '2026-12-19T02:40:00.000Z');
  assert.equal(enterDueTime(clearDay, 'الساعة ٥ وثلث التقرير'), null);
  const ambiguous = enterDueTime(clearDay, 'الساعة ٥ إلا تلت');
  assert.equal(ambiguous.dueAt, null);
  assert.equal(ambiguous.draft?.minute, 40);
  assert.equal(ambiguous.draft?.period, null);
});

test('numeric card replies accept a clock label and compatible Arabic period', () => {
  const draft = parseDue('أرسل التقرير بكرا عالظهر', '2026-12-18T09:00:00Z').draft;
  for (const [text, expected] of [
    ['١٦:٣٠', '2026-12-19T14:30:00.000Z'],
    ['الساعة ١٦:٣٠', '2026-12-19T14:30:00.000Z'],
    ['الساعة ١٦ : ٣٠', '2026-12-19T14:30:00.000Z'],
    ['الساعة ٤:٣٠ مساءً', '2026-12-19T14:30:00.000Z'],
    ['٩:٣٠ صباحًا', '2026-12-19T07:30:00.000Z'],
    ['الساعة ١٢:٣٠ صباحًا', '2026-12-18T22:30:00.000Z'],
  ]) assert.equal(enterDueTime(draft, text)?.dueAt, expected, text);
  for (const text of ['الساعة ٢٤:٠٠', 'الساعة ١٦:٦٠', 'الساعة ١٦:٣٠ صباحًا', 'الساعة ٠٠:٣٠ مساءً',
    'الساعة ١٦:٣٠ بتوقيت القاهرة', 'اجتماع الساعة ١٦:٣٠', 'الساعة ١٦:٣٠ أو ١٧:٣٠']) {
    assert.equal(enterDueTime(draft, text), null, text);
  }
  const night = enterDueTime(draft, 'الساعة ١٢:٣٠ ليلًا');
  assert.equal(night?.dueAt, null);
  assert.deepEqual(duePrompt(night.draft).options.map(({ label }) => label.match(/2026-12-\d{2} 00:30/u)?.[0]),
    ['2026-12-19 00:30', '2026-12-20 00:30']);
  assert.equal(enterDueTime(night.draft, 'الساعة ٠٠:٣٠').dueAt, '2026-12-18T22:30:00.000Z');
});

test('deadline replies permit an exact Jerusalem zone suffix without accepting other zones', () => {
  const anchor = '2026-12-18T09:00:00Z';
  const draft = parseDue('أرسل التقرير بكرا الصبح', anchor).draft;
  for (const [text, expected] of [
    ['الساعة ١٦:٣٠ بتوقيت القدس', '2026-12-19T14:30:00.000Z'],
    ['١٦:٣٠ بتوقيت Asia/Jerusalem', '2026-12-19T14:30:00.000Z'],
    ['الساعة ٤:٣٠ مساءً بتوقيت القدس', '2026-12-19T14:30:00.000Z'],
    ['الساعة ٥ إلا تلت مساءً حسب توقيت القدس', '2026-12-19T14:40:00.000Z'],
  ]) assert.equal(enterDueTime(draft, text)?.dueAt, expected, text);
  for (const text of ['١٦:٣٠ بتوقيت القاهرة', '١٦:٣٠ بتوقيت القدس والقاهرة', '١٦:٣٠ بتوقيت القدسالجديدة',
    '١٦:٣٠ بتوقيت Asia/Jerusalem-extra', '١٦:٣٠+02:00 بتوقيت القدس', 'اجتماع الساعة ١٦:٣٠ بتوقيت القدس',
    '١٦:٣٠ بتوقيت القاهرة بتوقيت القدس']) assert.equal(enterDueTime(draft, text), null, text);
  assert.ok(enterDueTime(draft, 'الساعة ١٢:٣٠ ليلًا بتوقيت القدس')?.draft?.nightBoundary);
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٦:٣٠ بتوقيت القدس', anchor).dueAt, '2026-12-19T14:30:00.000Z');
  assert.ok(parseDue('أرسل التقرير بكرا الساعة ١٦:٣٠ بتوقيت القدسالجديدة', anchor).draft?.zoneReview);
});

test('combined calendar replies accept an explicit Jerusalem zone only with a complete clock', () => {
  const anchor = '2026-12-18T09:00:00Z';
  const open = startDue(anchor).draft;
  const selected = enterDueDate(open, '2026-12-19').draft;
  for (const text of [
    '2026-12-20 16:30 بتوقيت القدس', '٢٠ كانون الأول ٢٠٢٦ ١٦:٣٠ بتوقيت القدس',
    '2026-12-20 16:30 حسب توقيت Asia/Jerusalem',
  ]) for (const draft of [open, selected]) {
    assert.equal(enterDueDate(draft, text)?.dueAt, '2026-12-20T14:30:00.000Z', text);
  }
  for (const text of [
    '2026-12-20 بتوقيت القدس', '2026-12-20 16:30 بتوقيت القاهرة',
    '2026-12-20 16:30+02:00 بتوقيت القدس', '2026-12-20 16:30 بتوقيت القدس والقاهرة',
    '2026-02-30 16:30 بتوقيت القدس', '2026-12-20 24:00 بتوقيت القدس', '2026-12-20 16:30 بتوقيت القدس للتذكير',
  ]) assert.equal(enterDueDate(open, text), null, text);
  assert.equal(enterDueDate(open, '2026-12-20').draft.day, '2026-12-20');
  assert.equal(enterDueDate(selected, '2026-12-20'), null);
  const repeated = enterDueDate(open, '2025-10-26 01:30 بتوقيت القدس');
  assert.equal(repeated?.dueAt, null);
  assert.deepEqual(repeated.draft.alternatives, ['2025-10-25T22:30:00.000Z', '2025-10-25T23:30:00.000Z']);
});

test('a combined date and time reply accepts the optional clock label without accepting prose', () => {
  const draft = startDue('2026-12-18T09:00:00Z').draft;
  const selected = enterDueDate(draft, '2026-12-19').draft;
  for (const text of [
    '2026-12-20 الساعة ١٦:٣٠ بتوقيت القدس',
    '٢٠ كانون الأول ٢٠٢٦ الساعة ١٦ : ٣٠',
    '٢٠/١٢/٢٠٢٦ الساعة ١٦:٣٠ بتوقيت Asia/Jerusalem',
  ]) {
    assert.equal(enterDueDate(draft, text)?.dueAt, '2026-12-20T14:30:00.000Z', text);
    assert.equal(enterDueDate(selected, text)?.dueAt, '2026-12-20T14:30:00.000Z', text);
  }
  for (const text of [
    '2026-12-20 الساعة', '2026-12-20 الاجتماع الساعة ١٦:٣٠', '2026-12-20 الساعة ٢٤:٠٠',
    '2026-12-20 الساعة ١٦:٣٠ بتوقيت القاهرة', '2026-12-20 الساعة ١٦:٣٠+02:00',
    '2026-12-20 الساعة\n١٦:٣٠', '2026-02-30 الساعة ١٦:٣٠',
  ]) assert.equal(enterDueDate(draft, text), null, text);
  assert.equal(enterDueDate(draft, '2026-12-20')?.draft.day, '2026-12-20');
  assert.equal(enterDueDate(selected, '2026-12-20'), null);
  const repeated = enterDueDate(draft, '2025-10-26 الساعة ١:٣٠ بتوقيت القدس');
  assert.equal(repeated?.draft.alternatives.length, 2);
});

test('colloquial noon deadlines retain the day instead of assuming end of day', () => {
  const parse = text => parseDue(text, '2026-12-18T10:00:00Z');
  for (const [when, day] of [
    ['بكرا على الظهر', '2026-12-19'],
    ['بكرا عالظهر', '2026-12-19'],
    ['بكرا ع الظهر', '2026-12-19'],
    ['بكرا وقت الظهر', '2026-12-19'],
    ['بعد يومين عالظهر', '2026-12-20'],
    ['الخميس الجاي وقت الظهر', '2026-12-24'],
  ]) {
    const parsed = parse('أرسل التقرير ' + when);
    assert.equal(parsed.dueAt, null, when);
    assert.equal(parsed.draft?.day, day, when);
    assert.equal(parsed.draft?.hour, null, when);
    assert.match(duePrompt(parsed.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(parsed.draft, '١٢:٣٠').dueAt, day + 'T10:30:00.000Z');
  }
  for (const text of ['أرسل التقرير بكرا', 'بكرا أرسل تقرير وقت الظهر', 'أرسل تقرير وقت الظهر بكرا']) {
    assert.equal(parse(text).dueAt, '2026-12-19T21:59:00.000Z', text);
  }
  assert.equal(parse('أرسل التقرير بكرا عالظهر الساعة ١٣:٠٠').dueAt, '2026-12-19T11:00:00.000Z');
  assert.equal(parse('أرسل التقرير بكرا وقت الظهر، موعد التسليم الساعة ١٦:٣٠').dueAt, '2026-12-19T14:30:00.000Z');
});

test('spoken noon, afternoon and sunset are not exact delivery hours', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const [phrase, day] of [
    ['بكرا عالضهر', '2027-01-01'],
    ['بكرا الضهر', '2027-01-01'],
    ['بكرا العصر', '2027-01-01'],
    ['بكرا قبل الغروب', '2027-01-01'],
    ['الجمعة بعد الغروب', '2027-01-01'],
    ['بعد يومين العصر', '2027-01-02'],
    ['بعد يومين من اليوم قبل الغروب', '2027-01-02'],
  ]) {
    const parsed = parseDue('أرسل التقرير ' + phrase, anchor);
    assert.equal(parsed.dueAt, null, phrase);
    assert.equal(parsed.draft?.day, day, phrase);
    assert.equal(parsed.draft?.hour, null, phrase);
    assert.match(duePrompt(parsed.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(parsed.draft, '١٧:٣٠').dueAt, day + 'T15:30:00.000Z');
  }
  for (const text of ['أرسل التقرير بكرا', 'سلّم بكرا تقرير العصر', 'سلّم بكرا تقرير الضهر',
    'أرسل تقرير الغروب بكرا']) {
    assert.equal(parseDue(text, anchor).dueAt, '2027-01-01T21:59:00.000Z', text);
  }
  assert.equal(parseDue('أرسل التقرير بكرا العصر الساعة ١٧', anchor).dueAt, '2027-01-01T15:00:00.000Z');
});

test('an explicit delivery time range requires one exact hour, not its first endpoint', () => {
  const anchor = '2026-12-16T09:00:00Z';
  for (const text of [
    'أرسل التقرير الخميس بين ١٦:٠٠ و١٧:٠٠',
    'أرسل التقرير الخميس من الساعة ١٦ إلى ١٧',
    'أرسل التقرير الخميس من ١٦:٠٠ إلى ١٧:٠٠',
    'أرسل التقرير الخميس بين الساعة ١٦ والساعة ١٧',
  ]) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, '2026-12-17', text);
    assert.equal(parsed.draft?.hour, null, text);
    assert.match(duePrompt(parsed.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(parsed.draft, '١٦:٣٠').dueAt, '2026-12-17T14:30:00.000Z');
  }
  for (const text of [
    'أرسل التقرير الخميس الساعة ١٦:٣٠',
    'راجع الصفحات من ١٦ إلى ١٧ وسلّم الخميس الساعة ١٦:٣٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2026-12-17T14:30:00.000Z', text);
});

test('delivery ranges with spoken fractions do not select the first endpoint', () => {
  const anchor = '2026-12-18T10:00:00Z';
  for (const text of [
    'بين الساعة ١٧ إلا ثلث والساعة ١٨',
    'من الساعة ١٧ وثلث إلى الساعة ١٨',
    'بين الساعة ١٧ وربع والساعة ١٨',
    'بين ٥ إلا تلت والـ٦ مساءً',
    'من الساعة الخامسة إلا تلت مساءً إلى ١٨:٠٠',
    'بين الساعة ١٧ والساعة ١٨ إلا تلت',
    'من ١٧:٠٠ إلى الساعة ١٨ ونص',
  ]) {
    const parsed = parseDue('أرسل التقرير بكرا ' + text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, '2026-12-19', text);
    assert.equal(parsed.draft?.hour, null, text);
    assert.match(duePrompt(parsed.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(parsed.draft, '١٧:٣٠').dueAt, '2026-12-19T15:30:00.000Z');
  }
  for (const [text, expected] of [
    ['أرسل التقرير بكرا الساعة ١٧ إلا ثلث', '2026-12-19T14:40:00.000Z'],
    ['أرسل ٢٠ صفحة وثلث التقرير بكرا الساعة ١٧', '2026-12-19T15:00:00.000Z'],
    ['أرسل بين ٥ و٦ صفحات بكرا الساعة ١٧', '2026-12-19T15:00:00.000Z'],
    ['الاجتماع بكرا بين الساعة ١٧ إلا ثلث والساعة ١٨، موعد التسليم بكرا الساعة ١٧:٣٠', '2026-12-19T15:30:00.000Z'],
  ]) assert.equal(parseDue(text, anchor).dueAt, expected, text);
});

test('dash ranges and period-marked ranges ask for a single delivery time', () => {
  const anchor = '2026-12-16T09:00:00Z';
  for (const text of [
    'أرسل التقرير الخميس ١٦:٠٠–١٧:٠٠',
    'أرسل التقرير الخميس ١٦:٠٠ - ١٧:٠٠',
    'أرسل التقرير الخميس من الساعة ٤ مساءً إلى الساعة ٥ مساءً',
    'أرسل التقرير الخميس بين الساعة ٩ صباحًا والساعة ١١ صباحًا',
  ]) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, '2026-12-17', text);
    assert.equal(parsed.draft?.hour, null, text);
  }
  for (const text of [
    'أرسل التقرير ٢٠٢٦-١٢-١٧ الساعة ١٦:٣٠',
    'راجع الصفحات ١٦–١٧ وأرسل الخميس الساعة ١٦:٣٠',
    'الاجتماع الخميس ١٥:٠٠–١٦:٠٠، موعد التسليم الخميس الساعة ١٦:٣٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2026-12-17T14:30:00.000Z', text);
});

test('colloquial from-till delivery windows keep the Jerusalem day but choose neither clock', () => {
  const anchor = '2026-12-31T21:50:00Z';
  for (const range of [
    'من الساعة ١٤ للساعة ١٦',
    'من الساعة ١٤ لحد الساعة ١٦',
    'من الساعة ١٤ لغاية الساعة ١٦',
    'من الساعة ١٤ حتى الساعة ١٦',
    'من 14:00 لحد 16:00',
    'من ١٤:٠٠ للساعة ١٦',
    'من الساعة ٢ مساءً للساعة ٤ مساءً',
    'من الساعة ١٤ إلى الساعة ١٦',
  ]) {
    const parsed = parseDue('أرسل التقرير بكرا ' + range, anchor);
    assert.equal(parsed.dueAt, null, range);
    assert.equal(parsed.draft?.day, '2027-01-01', range);
    assert.equal(parsed.draft?.hour, null, range);
    assert.match(duePrompt(parsed.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(parsed.draft, '١٥:٠٠')?.dueAt, '2027-01-01T13:00:00.000Z');
  }
  for (const text of [
    'أرسل التقرير بكرا الساعة ١٥:٠٠',
    'راجع من ١٤ لحد ١٦ صفحة وأرسل التقرير بكرا الساعة ١٥:٠٠',
    'راجع من ١٤ لغاية ١٦ صفحة، أرسل التقرير بكرا الساعة ١٥:٠٠',
    'الاجتماع بكرا من الساعة ١٤ للساعة ١٦، موعد التسليم بكرا الساعة ١٥:٠٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-01T13:00:00.000Z', text);
});

test('a compact clock choice keeps the delivery day without confusing quantities for choices', () => {
  const anchor = '2026-12-31T21:50:00Z';
  for (const text of [
    'أرسل التقرير بكرا الساعة ١٧ أو ١٨',
    'أرسل التقرير بكرا 17:30 أو 18',
    'أرسل التقرير بكرا الساعة ٥ أو ٦',
    'أرسل التقرير بكرا الساعة ١٧ أو ١٧ أو ١٨',
    'أرسل التقرير بكرا الساعة ٥ أو ٦ مساءً.',
    'أرسل التقرير بكرا الساعة ١٧ أو الساعة ١٨',
  ]) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, '2027-01-01', text);
    assert.equal(parsed.draft?.hour, null, text);
    assert.equal(enterDueTime(parsed.draft, '١٧:٣٠')?.dueAt, '2027-01-01T15:30:00.000Z', text);
  }
  for (const text of [
    'أرسل التقرير بكرا الساعة ١٧ أو ١٧',
    'أرسل التقرير بكرا الساعة ١٧ أو ٥ مساءً',
    'أرسل التقرير بكرا الساعة ٥ مساءً أو ٥',
    'أرسل التقرير بكرا الساعة ١٧ أو ١٨ صفحة',
    'أرسل التقرير بكرا الساعة ١٧ أو ١٨ دقيقة',
    'أرسل التقرير بكرا الساعة ١٧ أو ١٨٠',
    'الاجتماع بكرا الساعة ١٦ أو ١٨، موعد التسليم بكرا الساعة ١٧',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-01T15:00:00.000Z', text);
});

test('a colloquial delivery window can mark just one endpoint as a clock', () => {
  const anchor = '2026-12-31T21:50:00Z';
  for (const range of [
    'من الساعة ١٤ لحد ١٦',
    'من الساعة ١٤ لغاية ١٦',
    'من 14:00 حتى 16',
    'من ١٤ للساعة ١٦',
    'من ١٤ لحد الساعة ١٦',
    'من الساعة ٢ مساءً لحد ٤ مساءً',
  ]) {
    const parsed = parseDue('أرسل التقرير بكرا ' + range, anchor);
    assert.equal(parsed.dueAt, null, range);
    assert.equal(parsed.draft?.day, '2027-01-01', range);
    assert.equal(parsed.draft?.hour, null, range);
    assert.equal(enterDueTime(parsed.draft, '١٥:٠٠')?.dueAt, '2027-01-01T13:00:00.000Z');
  }
  for (const text of [
    'راجع من ١٤ لحد ١٦ صفحة وأرسل التقرير بكرا الساعة ١٤',
    'أرسل التقرير بكرا من الساعة ١٤ حتى ١٦ صفحة',
    'أرسل التقرير بكرا من الساعة ١٤ لحد ١٦.٥ صفحة',
    'راجع من ١٤ لحد ١٦ في الدليل وأرسل بكرا الساعة ١٤',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-01T12:00:00.000Z', text);
});

test('written-out hours form delivery windows only when they are marked as clocks', () => {
  const anchor = '2026-12-31T21:50:00Z';
  for (const range of [
    'من الساعة الرابعة مساءً إلى الساعة الخامسة مساءً',
    'من الساعة الرابعة مساءً للساعة الخامسة مساءً',
    'من الساعة الرابعة لحد الساعة الخامسة',
    'من الساعة الرابعة لحد ٥',
    'من ١٦:٠٠ لغاية الساعة الخامسة مساءً',
    'بين الساعة الرابعة والساعة الخامسة مساءً',
    'من الساعة الرابعة إلا تلت إلى الساعة الخامسة مساءً',
  ]) {
    const parsed = parseDue('أرسل التقرير بكرا ' + range, anchor);
    assert.equal(parsed.dueAt, null, range);
    assert.equal(parsed.draft?.day, '2027-01-01', range);
    assert.equal(parsed.draft?.hour, null, range);
    assert.equal(enterDueTime(parsed.draft, '١٦:٣٠')?.dueAt, '2027-01-01T14:30:00.000Z', range);
  }
  for (const text of [
    'أرسل التقرير بكرا الساعة الخامسة مساءً',
    'راجع من الصفحة الرابعة لحد الخامسة، وأرسل التقرير بكرا الساعة الخامسة مساءً',
    'الاجتماع بكرا من الساعة الثالثة إلى الساعة الرابعة، موعد التسليم بكرا الساعة الخامسة مساءً',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-01T15:00:00.000Z', text);
});

test('written-out compact clock alternatives wait for a time, not merely an AM or PM choice', () => {
  const anchor = '2026-12-31T21:50:00Z';
  for (const text of [
    'أرسل التقرير بكرا الساعة الخامسة أو السادسة مساءً',
    'أرسل التقرير بكرا الساعة الخامسة مساءً أو السادسة',
    'أرسل التقرير بكرا الساعة ٥ أو السادسة',
    'أرسل التقرير بكرا الساعة الخامسة أو ٦',
    'أرسل التقرير بكرا 17:30 أو السادسة مساءً',
    'أرسل التقرير بكرا الساعة الخامسة أو الخامسة أو السادسة مساءً',
  ]) {
    const parsed = parseDue(text, anchor);
    assert.equal(parsed.dueAt, null, text);
    assert.equal(parsed.draft?.day, '2027-01-01', text);
    assert.equal(parsed.draft?.hour, null, text);
    assert.match(duePrompt(parsed.draft).text, /وقت دقيق/u);
    assert.equal(enterDueTime(parsed.draft, '١٧:٣٠')?.dueAt, '2027-01-01T15:30:00.000Z');
  }
  for (const text of [
    'أرسل التقرير بكرا الساعة الخامسة مساءً أو الخامسة',
    'أرسل التقرير بكرا الساعة الخامسة مساءً أو ٥',
    'أرسل التقرير بكرا الساعة ١٧ أو الصفحة السادسة',
    'أرسل التقرير بكرا الساعة ١٧ أو السادسة صفحة',
    'الاجتماع بكرا الساعة الخامسة أو السادسة، موعد التسليم بكرا الساعة ١٧',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-01T15:00:00.000Z', text);
});

const rangeDue = anchor => ({ dueAt: null, draft: { ...startDue(anchor).draft, rangeReview: true } });

test('shared-month day ranges and conjunctions require one exact deadline', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const wording of [
    'اليوم ٢ إلى ٣ من الشهر القادم',
    'من اليوم ٢ إلى اليوم ٣ من الشهر القادم',
    'بين اليوم ٢ واليوم ٣ من الشهر القادم',
    'اليوم ٢ و٣ من الشهر القادم',
    'اليوم ٢ و اليوم ٣ من الشهر القادم',
    'اليوم ٢–٣ من الشهر القادم',
    'من ٢ حتى ٣ من الشهر القادم',
    'اليوم ٢ و٣ من هذا الشهر',
    'اليوم ٢ و٣ من الشهر القادم الهجري',
    'اليوم ٢ إلى ٣ من الشهر القادم أو بكرا',
  ]) {
    const text = `أرسل التقرير ${wording} الساعة ١٨:٣٠`;
    assert.deepEqual(parseDue(text, anchor), rangeDue(anchor), text);
  }
  assert.deepEqual(parseDue('أرسل التقرير من اليوم ٢ إلى ٣ من الشهر القادم', anchor), rangeDue(anchor));
  assert.equal(parseDue('أرسل التقرير اليوم ٢ و٣ صفحات الساعة ١٨:٣٠', anchor).dueAt,
    '2026-12-31T16:30:00.000Z');
  assert.equal(parseDue('الاجتماع من اليوم ٢ إلى ٣ من الشهر القادم الساعة ١٨:٣٠؛ موعد التسليم بكرا الساعة ١٧:٠٠', anchor).dueAt,
    '2027-01-01T15:00:00.000Z');
  const alternative = parseDue('أرسل التقرير اليوم ٢ أو ٣ من الشهر القادم الساعة ١٨:٣٠', anchor);
  assert.deepEqual(alternative.draft?.calendarChoices, ['2027-01-02', '2027-01-03']);
  assert.equal(clarifyDue(alternative.draft, '2027-01-03').dueAt, '2027-01-03T16:30:00.000Z');
});

test('named month and year day spans never inherit an endpoint clock', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const wording of [
    'اليوم ٢ إلى ٣ من يناير الساعة ١٨:٣٠',
    'من ٢ إلى ٣ يناير الساعة ١٨:٣٠',
    'من اليوم ٢ إلى اليوم ٣ من يناير ٢٠٢٧ الساعة ١٨:٣٠',
    'بين ٢ و٣ كانون الثاني الساعة ١٨:٣٠',
    'اليوم ٢ و٣ من السنة القادمة الساعة ١٨:٣٠',
    'من اليوم ٢ الساعة ١٧:٠٠ إلى اليوم ٣ من الشهر القادم الساعة ١٨:٣٠',
    'من اليوم ٢ الساعة ١٧:٠٠ إلى اليوم ٣ الساعة ١٨:٣٠ من الشهر القادم',
  ]) {
    const text = `تسليم التقرير ${wording}`;
    assert.deepEqual(parseDue(text, anchor), rangeDue(anchor), text);
  }
  assert.equal(parseDue('تسليم التقرير ٣ يناير ٢٠٢٧ الساعة ١٨:٣٠', anchor).dueAt, '2027-01-03T16:30:00.000Z');
  assert.equal(parseDue('تسليم التقرير اليوم، المطلوب من ٢ إلى ٣ صفحات الساعة ١٨:٣٠', anchor).dueAt,
    '2026-12-31T16:30:00.000Z');
  const selected = enterDueDate(parseDue('تسليم التقرير من ٢ إلى ٣ يناير الساعة ١٨:٣٠', anchor).draft, '٣ يناير ٢٠٢٧');
  assert.equal(selected.dueAt, null);
  assert.equal(enterDueTime(selected.draft, '١٩:١٥').dueAt, '2027-01-03T17:15:00.000Z');
});

test('fully written calendar ranges never present endpoints as alternative deadlines', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const range of [
    'من ٢ يناير ٢٠٢٧ إلى ٣ فبراير ٢٠٢٧',
    'من يوم ٢ يناير ٢٠٢٧ حتى يوم ٣ يناير ٢٠٢٧',
    'من ٢٠٢٧-٠١-٠٢ إلى ٢٠٢٧-٠١-٠٣',
    'بين ٢/١/٢٠٢٧ و٣/١/٢٠٢٧',
    '٢٠٢٧-٠١-٠٢–٢٠٢٧-٠١-٠٣',
    '٢ يناير ٢٠٢٧ لحد ٣ يناير ٢٠٢٧',
    'من ٢ يناير ٢٠٢٧ الساعة ١٧:٠٠ إلى ٣ يناير ٢٠٢٧',
  ]) {
    const text = `أرسل التقرير ${range} الساعة ١٨:٣٠`;
    assert.deepEqual(parseDue(text, anchor), rangeDue(anchor), text);
  }
  assert.equal(parseDue('الاجتماع من ٢ يناير ٢٠٢٧ حتى ٣ يناير ٢٠٢٧ الساعة ١٨:٣٠؛ التسليم بكرا الساعة ١٧:٠٠', anchor).dueAt,
    '2027-01-01T15:00:00.000Z');
  const choice = parseDue('أرسل التقرير ٢ يناير ٢٠٢٧ أو ٣ فبراير ٢٠٢٧ الساعة ١٨:٣٠', anchor);
  assert.deepEqual(choice.draft?.calendarChoices, ['2027-01-02', '2027-02-03']);
});

test('relative and weekday delivery windows do not save an endpoint', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const range of [
    'من اليوم إلى بكرا', 'من بكرا إلى بعد بكرا', 'بين الجمعة والسبت',
    'من الجمعة للسبت', 'من يوم الجمعة إلى الاثنين',
    'من الجمعة إلى ٣ يناير ٢٠٢٧', 'من ٢ يناير ٢٠٢٧ إلى الاثنين',
    'من بكرا الساعة ١٧:٠٠ إلى بعد بكرا', 'من اليوم لبكرا',
    'من اليوم للجمعة الجاية', 'من الجمعة الجاي لغايه يوم الاثنين',
  ]) {
    const text = `أرسل التقرير ${range} الساعة ١٨:٣٠`;
    assert.deepEqual(parseDue(text, anchor), rangeDue(anchor), text);
  }
  assert.deepEqual(parseDue('أرسل التقرير من اليوم لبكرا', anchor), rangeDue(anchor));
  assert.deepEqual(parseDue('أرسل التقرير من اليوم لبكرا الساعة ١٨:٣٠ بتوقيت القاهرة', anchor).draft,
    { ...startDue(anchor).draft, zoneReview: true });
  for (const [text, dueAt] of [
    ['أرسل ٢ إلى ٣ صفحات اليوم الساعة ١٨:٣٠', '2026-12-31T16:30:00.000Z'],
    ['أرسل من صفحتين إلى ثلاث صفحات يوم الجمعة الساعة ١٨:٣٠', '2027-01-01T16:30:00.000Z'],
    ['أرسل التقرير يوم الجمعة الساعة ١٨:٣٠', '2027-01-01T16:30:00.000Z'],
    ['أرسل التقرير بعد بكرا الساعة ١٨:٣٠', '2027-01-02T16:30:00.000Z'],
    ['الاجتماع من اليوم لبكرا الساعة ١٨:٣٠؛ موعد التسليم يوم الجمعة الساعة ١٧:٠٠', '2027-01-01T15:00:00.000Z'],
  ]) assert.equal(parseDue(text, anchor).dueAt, dueAt, text);
  assert.deepEqual(parseDue('أرسل التقرير اليوم أو بكرا الساعة ١٨:٣٠', anchor).draft?.calendarChoices,
    ['2026-12-31', '2027-01-01']);
});

test('compact and boundary date ranges still require one independent deadline', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const range of [
    'الجمعة للسبت', 'اليوم لبكرا', 'اليوم إلى بكرا', 'الجمعة–السبت',
    'من بكرا إلى بعد أسبوع', 'من بعد يومين إلى بعد ٣ أيام',
    'بين بعد يومين وبعد أسبوع', 'من بعد يومين إلى بكرا',
    'من اليوم إلى نهاية الأسبوع', 'من اليوم إلى أول يوم من الشهر القادم',
    'آخر يوم من هذا الشهر إلى أول يوم من الشهر القادم',
  ]) {
    const text = `أرسل التقرير ${range} الساعة ١٨:٣٠`;
    assert.deepEqual(parseDue(text, anchor), rangeDue(anchor), text);
  }
  assert.equal(parseDue('أرسل من ٢ إلى ٣ صفحات اليوم الساعة ١٨:٣٠', anchor).dueAt, '2026-12-31T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد يومين الساعة ١٨:٣٠', anchor).dueAt, '2027-01-02T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير أول يوم من الشهر القادم الساعة ١٨:٣٠', anchor).dueAt, '2027-01-01T16:30:00.000Z');
  assert.equal(parseDue('الاجتماع الجمعة للسبت الساعة ١٨:٣٠؛ موعد التسليم يوم الجمعة الساعة ١٧:٠٠', anchor).dueAt,
    '2027-01-01T15:00:00.000Z');
  const alternatives = parseDue('أرسل التقرير الجمعة أو السبت الساعة ١٨:٣٠', anchor);
  assert.deepEqual(alternatives.draft?.calendarChoices, ['2027-01-01', '2027-01-02']);
});

test('a range explanation survives draft navigation and clears after choosing an exact date', () => {
  const anchor = '2026-12-31T14:00:00Z';
  const draft = parseDue('أرسل التقرير الجمعة للسبت الساعة ١٨:٣٠', anchor).draft;
  assert.match(duePrompt(draft).text, /المذكور نطاق تواريخ.*يومًا وساعة محدّدين/u);
  assert.deepEqual(readDueDraft(JSON.stringify(draft)), draft);
  const next = duePrompt(draft).options.find(option => option.label === 'الأسبوع التالي');
  const paged = clarifyDue(draft, next.value).draft;
  assert.equal(paged.rangeReview, true);
  assert.match(duePrompt(readDueDraft(JSON.stringify(paged))).text, /نطاق تواريخ/u);
  const chosen = clarifyDue(paged, paged.page).draft;
  assert.equal(Object.hasOwn(chosen, 'rangeReview'), false);
  assert.equal(chosen.day, paged.page);
  const dateOnly = enterDueDate(draft, '٣ يناير ٢٠٢٧');
  assert.equal(dateOnly.dueAt, null);
  assert.equal(Object.hasOwn(dateOnly.draft, 'rangeReview'), false);
  assert.equal(enterDueDate(draft, '٣ يناير ٢٠٢٧ ١٩:١٥').dueAt, '2027-01-03T17:15:00.000Z');
  for (const invalid of [
    { rangeReview: false }, { rangeReview: null }, { rangeReview: 'true' },
    { day: '2027-01-01' }, { hour: 18 }, { minute: 30 }, { period: 'pm' },
    { calendarChoices: ['2027-01-01', '2027-01-02'] },
    { zoneReview: true }, { weekdayReview: true }, { yearReview: true },
  ]) assert.equal(readDueDraft(JSON.stringify({ ...draft, ...invalid })), null);
  assert.deepEqual(readDueDraft(JSON.stringify(startDue(anchor).draft)), startDue(anchor).draft);
});

test('time ranges without a leading from never turn their first hour into a deadline', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const range of [
    '١٧:٠٠ إلى ١٨:٠٠', '١٧:٠٠ لحد ١٨:٠٠', '١٧:٠٠ حتى ١٨:٠٠',
    '٤ مساءً إلى ٥ مساءً', 'الساعة الرابعة إلى الخامسة مساءً', 'الساعة ٤ للساعة ٥ مساءً',
    'الساعة ١٧:٠٠–الساعة ١٨:٠٠',
  ]) {
    const text = `أرسل التقرير بكرا ${range}`;
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.equal(result.draft?.day, '2027-01-01', text);
    assert.equal(result.draft?.hour, null, text);
    assert.equal(result.draft?.period, null, text);
    assert.equal(deadlineReplyRange(range), 'clock', range);
    assert.equal(enterDueTime(result.draft, '١٨:٣٠').dueAt, '2027-01-01T16:30:00.000Z');
  }
  for (const text of ['٤ إلى ٥ صفحات', 'بكرا ٤ إلى ٥ صفحات', 'الساعة ٤ إلى ٥ صفحات', '١٧:٠٠ أو ١٨:٠٠']) {
    assert.equal(deadlineReplyRange(text), null, text);
  }
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧:٠٠ بعد قراءة ٤ إلى ٥ صفحات', anchor).dueAt,
    '2027-01-01T15:00:00.000Z');
  assert.equal(parseDue('الاجتماع بكرا ١٧:٠٠ إلى ١٨:٠٠؛ موعد التسليم بكرا الساعة ١٩:٠٠', anchor).dueAt,
    '2027-01-01T17:00:00.000Z');
});

test('one bare endpoint can complete a marked clock range but not a quantity', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const range of [
    '١٧:٠٠ إلى ١٨', '١٧ إلى ١٨:٠٠', '١٧:٠٠ لحد ١٨', 'الساعة ٤ إلى ٥',
    '٤ إلى ٥ مساءً', 'الساعة الرابعة إلى ٥', '١٧:٠٠ لغاية ١٨ بتوقيت القدس',
  ]) {
    const text = `أرسل التقرير بكرا ${range}`;
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.equal(result.draft?.day, '2027-01-01', text);
    assert.equal(result.draft?.hour, null, text);
    assert.equal(result.draft?.period, null, text);
    assert.equal(deadlineReplyRange(range), 'clock', range);
    assert.equal(enterDueTime(result.draft, '١٨:٣٠').dueAt, '2027-01-01T16:30:00.000Z');
  }
  for (const text of [
    '٤ إلى ٥ صفحات', '٤ إلى ٥', '١٧:٠٠ إلى ١٨ صفحة', '١٧:٠٠ إلى ١٨.٥',
    'راجع الصفحات ٤ إلى ٥', '١٧:٠٠ أو ١٨',
  ]) assert.equal(deadlineReplyRange(text), null, text);
  for (const text of [
    'أرسل التقرير بكرا ١٧:٠٠ إلى ١٨ صفحة',
    'أرسل التقرير بكرا الساعة ١٧:٠٠ بعد قراءة ٤ إلى ٥ صفحات',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-01T15:00:00.000Z', text);
  assert.equal(parseDue('أرسل التقرير بكرا ١٧:٠٠ إلى ١٨ بتوقيت القاهرة', anchor).draft?.zoneReview, true);
});

test('a clock window keeps its explanation until the coordinator starts choosing a time', () => {
  const anchor = '2026-12-31T14:00:00Z';
  const known = parseDue('أرسل التقرير بكرا ١٧:٠٠ إلى ١٨', anchor).draft;
  assert.deepEqual(known, { ...startDue(anchor).draft, day: '2027-01-01', clockRangeReview: true });
  assert.match(duePrompt(known).text, /نطاق ساعات.*وقت دقيق واحد/u);
  assert.deepEqual(readDueDraft(JSON.stringify(known)), known);
  const period = clarifyDue(known, 'pm').draft;
  assert.equal(period.clockRangeReview, undefined);
  assert.deepEqual(readDueDraft(JSON.stringify(period)), period);
  assert.equal(clarifyDue(period, 'h18').dueAt, '2027-01-01T16:00:00.000Z');
  assert.equal(enterDueTime(known, '١٨:٣٠').dueAt, '2027-01-01T16:30:00.000Z');
  assert.equal(enterDueTime(known, 'الساعة ٦').draft.clockRangeReview, undefined);
  const unknown = parseDue('أرسل التقرير ١٧:٠٠ إلى ١٨', anchor).draft;
  assert.equal(unknown.day, null);
  assert.match(duePrompt(unknown).text, /نطاق ساعات.*اختر يومًا/u);
  assert.match(duePrompt(clarifyDue(unknown, '2027-01-01').draft).text, /نطاق ساعات/u);
  assert.equal(enterDueDate(unknown, '٣ يناير ٢٠٢٧').draft.clockRangeReview, true);
  assert.equal(enterDueDate(unknown, '٣ يناير ٢٠٢٧ ١٩:١٥').dueAt, '2027-01-03T17:15:00.000Z');
  const repeated = parseDue('أرسل التقرير اليوم من ٠١:٠٠ إلى ٠٢:٠٠', '2025-10-26T01:00:00Z').draft;
  const dst = enterDueTime(repeated, '٠١:٣٠').draft;
  assert.equal(dst.clockRangeReview, undefined);
  assert.equal(dst.alternatives.length, 2);
  assert.deepEqual(readDueDraft(JSON.stringify(dst)), dst);
  for (const invalid of [
    { clockRangeReview: false }, { clockRangeReview: null }, { clockRangeReview: 'true' },
    { hour: 18 }, { period: 'pm' }, { minute: 1 }, { alternatives: [] },
    { zoneReview: true }, { rangeReview: true }, { yearReview: true }, { beforeHour: false },
  ]) assert.equal(readDueDraft(JSON.stringify({ ...known, ...invalid })), null);
});

test('a separately labeled meeting without a clock does not set the delivery day', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const [text, dueAt] of [
    ['الاجتماع بكرا؛ التسليم السبت الساعة ١٧:٠٠', '2027-01-02T15:00:00.000Z'],
    ['موعد الفريق: الاجتماع بكرا؛ التسليم السبت الساعة ١٧:٠٠', '2027-01-02T15:00:00.000Z'],
    ['عندي اجتماع يوم السبت؛ موعد التسليم بكرا الساعة ١٧:٠٠', '2027-01-01T15:00:00.000Z'],
    ['الاجتماع من الجمعة للسبت؛ موعد التسليم بكرا الساعة ١٧:٠٠', '2027-01-01T15:00:00.000Z'],
    ['اللقاء من ٢ إلى ٣ يناير؛ التسليم بكرا الساعة ١٧:٠٠', '2027-01-01T15:00:00.000Z'],
    ['التسليم ٣ يناير ٢٠٢٧ الساعة ١٧:٠٠؛ الاجتماع السبت', '2027-01-03T15:00:00.000Z'],
  ]) assert.equal(parseDue(text, anchor).dueAt, dueAt, text);
  const noClock = parseDue('الاجتماع من الجمعة للسبت؛ موعد التسليم السبت', anchor);
  assert.equal(noClock.dueAt, null);
  assert.equal(noClock.draft?.day, '2027-01-02');
  assert.equal(noClock.draft?.hour, null);
  const noDay = parseDue('الاجتماع بكرا؛ التسليم الساعة ١٧:٠٠', anchor);
  assert.equal(noDay.dueAt, null);
  assert.equal(noDay.draft?.day, null);
  assert.equal(noDay.draft?.hour, 17);
  for (const text of [
    'الاجتماع من الجمعة للسبت؛ التسليم قبل الاجتماع',
    'الاجتماع من الجمعة للسبت؛ التسليم بعد الاجتماع',
    'الاجتماع من الجمعة للسبت؛ موعد التسليم السبت الساعة ١٧:٠٠؛ أو الأحد',
  ]) assert.equal(parseDue(text, anchor).dueAt, null, text);
});

test('a different time zone on a separately labeled meeting does not change a Jerusalem deadline', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const text of [
    'الاجتماع الجمعة الساعة ١٨:٠٠ بتوقيت القاهرة؛ التسليم السبت الساعة ١٧:٠٠ بتوقيت القدس',
    'الاجتماع الجمعة الساعة ١٨:٠٠ بتوقيت القاهرة؛ التسليم السبت الساعة ١٧:٠٠',
    'الاجتماع الجمعة الساعة ١٨:٠٠+03:00؛ التسليم السبت الساعة ١٧:٠٠ بتوقيت القدس',
    'الاجتماع الجمعة الساعة ١٨:٠٠ UTC؛ التسليم السبت الساعة ١٧:٠٠',
    'التسليم السبت الساعة ١٧:٠٠ بتوقيت القدس؛ الاجتماع الجمعة بتوقيت القاهرة',
    'بداية العمل الجمعة الساعة ١٨:٠٠ بتوقيت القاهرة؛ موعد التسليم السبت الساعة ١٧:٠٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-02T15:00:00.000Z', text);
  const noClock = parseDue('الاجتماع الجمعة بتوقيت القاهرة؛ التسليم السبت', anchor);
  assert.equal(noClock.dueAt, null);
  assert.equal(noClock.draft?.day, '2027-01-02');
  assert.equal(noClock.draft?.hour, null);
  assert.equal(noClock.draft?.zoneReview, undefined);
  for (const text of [
    'الاجتماع الجمعة بتوقيت القدس؛ التسليم السبت الساعة ١٧:٠٠ بتوقيت القاهرة',
    'الاجتماع الجمعة بتوقيت القدس؛ التسليم السبت الساعة ١٧:٠٠+02:00',
    'الاجتماع الجمعة بتوقيت القاهرة؛ التسليم السبت الساعة ١٧:٠٠؛ بتوقيت الرياض',
    'التسليم بعد الاجتماع الجمعة الساعة ١٨:٠٠ بتوقيت القاهرة',
  ]) {
    const result = parseDue(text, anchor);
    assert.equal(result.dueAt, null, text);
    assert.equal(result.draft?.zoneReview, true, text);
  }
});

test('explicit final-delivery labels keep a separate meeting out of the deadline', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const label of [
    'آخر موعد للتسليم', 'آخر موعد تسليم', 'آخر وقت للتسليم',
    'الموعد النهائي للتسليم', 'الموعد النهائي لتسليم الملخص', 'موعد التسليم',
  ]) {
    const delivery = `${label} السبت الساعة ١٧:٠٠ بتوقيت القدس`;
    assert.equal(parseDue(`الاجتماع بكرا بتوقيت القاهرة؛ ${delivery}`, anchor).dueAt, '2027-01-02T15:00:00.000Z', label);
    assert.equal(parseDue(`${delivery}؛ الاجتماع بكرا`, anchor).dueAt, '2027-01-02T15:00:00.000Z', label);
  }
  const missingTime = parseDue('الاجتماع بكرا؛ آخر موعد للتسليم السبت', anchor);
  assert.equal(missingTime.dueAt, null);
  assert.equal(missingTime.draft?.day, '2027-01-02');
  assert.equal(missingTime.draft?.hour, null);
  const missingDay = parseDue('اجتماع بكرا؛ الموعد النهائي للتسليم الساعة ١٧:٠٠', anchor);
  assert.equal(missingDay.draft?.day, null);
  assert.equal(missingDay.draft?.hour, 17);
  const generic = parseDue('الاجتماع ١ يناير ٢٠٢٧؛ آخر موعد ٢ يناير ٢٠٢٧ الساعة ١٧:٠٠', anchor);
  assert.equal(generic.dueAt, null);
  assert.equal(generic.draft?.day, null);
  for (const text of [
    'الاجتماع بكرا؛ آخر موعد للتسليم قبل الاجتماع الساعة ١٧:٠٠',
    'الاجتماع بكرا؛ الموعد النهائي للتسليم بعد الاجتماع الساعة ١٧:٠٠',
    'الاجتماع الجمعة للسبت؛ آخر موعد للتسليم السبت الساعة ١٧:٠٠؛ أو الأحد',
  ]) assert.equal(parseDue(text, anchor).dueAt, null, text);
});

test('extra clauses cannot silently borrow the meeting day for a labeled delivery', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const text of [
    'الاجتماع بكرا؛ موعد التسليم السبت الساعة ١٧:٠٠؛ قصدي الأحد',
    'الاجتماع بكرا؛ آخر موعد للتسليم السبت الساعة ١٧:٠٠؛ المرفق PDF بس قصدي الأحد',
    'ملاحظة: للتنسيق؛ موعد التسليم السبت الساعة ١٧:٠٠؛ الاجتماع بكرا',
    'الاجتماع بكرا؛ التسليم السبت الساعة ١٧:٠٠؛ أو الأحد',
  ]) assert.deepEqual(parseDue(text, anchor), startDue(anchor), text);
  const conflicting = parseDue('الاجتماع بكرا؛ التسليم السبت الساعة ١٧:٠٠؛ التسليم الأحد الساعة ١٨:٠٠', anchor);
  assert.deepEqual(conflicting, { dueAt: null, draft: { ...startDue(anchor).draft, deliveryConflictReview: true } });
  const foreign = parseDue('الاجتماع بكرا؛ التسليم السبت الساعة ١٧:٠٠؛ بتوقيت القاهرة', anchor);
  assert.equal(foreign.dueAt, null);
  assert.equal(foreign.draft?.zoneReview, true);
  assert.equal(parseDue('الاجتماع بكرا؛ موعد التسليم السبت الساعة ١٧:٠٠', anchor).dueAt, '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير السبت الساعة ١٧:٠٠؛ المرفق PDF', anchor).dueAt, '2027-01-02T15:00:00.000Z');
});

test('a standalone file-format note does not interfere with a separate delivery clause', () => {
  const anchor = '2026-12-31T14:00:00Z';
  const other = 'الاجتماع بكرا بتوقيت القاهرة';
  const deadline = 'آخر موعد للتسليم السبت الساعة ١٧:٠٠ بتوقيت القدس';
  for (const format of ['المرفق PDF', 'صيغة الملف: pdf.', 'صيغة المرفق: .DOCX', 'المرفق: XLSX']) {
    assert.equal(parseDue(`${other}؛ ${deadline}؛ ${format}`, anchor).dueAt, '2027-01-02T15:00:00.000Z', format);
    assert.equal(parseDue(`${format}\n${deadline}\n${other}`, anchor).dueAt, '2027-01-02T15:00:00.000Z', format);
  }
  for (const note of ['المرفق PDF قصدي الأحد', 'المرفق PDF أو الأحد', 'صيغة الملف: الملخص ١٧:٣٠', 'ملاحظة: راجع الأحد',
    'المرفق PDF؛ قصدي الأحد', 'المرفق PDF؛ تسليم الأحد الساعة ١٨:٠٠']) {
    assert.equal(parseDue(`الاجتماع بكرا؛ ${deadline}؛ ${note}`, anchor).dueAt, null, note);
  }
  assert.equal(parseDue(`الاجتماع بكرا؛ ${deadline}؛ المرفق PDF؛ بتوقيت القاهرة`, anchor).draft?.zoneReview, true);
  const timeMissing = parseDue('الاجتماع بكرا؛ التسليم السبت؛ صيغة الملف: PDF', anchor);
  assert.equal(timeMissing.draft?.day, '2027-01-02');
  assert.equal(timeMissing.draft?.hour, null);
});

test('compact written Gregorian months apply to every alternative date', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const [phrase, days] of [
    ['اليوم ٢ أو ٣ من يناير ٢٠٢٧', ['2027-01-02', '2027-01-03']],
    ['٢ أو ٣ يناير ٢٠٢٧', ['2027-01-02', '2027-01-03']],
    ['٢، ٣ أو ٤ كانون الثاني ٢٠٢٧', ['2027-01-02', '2027-01-03', '2027-01-04']],
    ['اليوم ٢ أو اليوم ٣ من يناير ٢٠٢٧', ['2027-01-02', '2027-01-03']],
  ]) {
    const result = parseDue(`أرسل التقرير ${phrase} الساعة ١٨:٣٠`, anchor);
    assert.equal(result.dueAt, null, phrase);
    assert.deepEqual(result.draft.calendarChoices, days, phrase);
    assert.equal(result.draft.hour, 18, phrase);
    assert.equal(clarifyDue(result.draft, '2027-01-03').dueAt, '2027-01-03T16:30:00.000Z');
  }
  const invalid = parseDue('أرسل التقرير ٢٩ أو ٣٠ فبراير ٢٠٢٨ الساعة ١٨:٣٠', anchor);
  assert.equal(invalid.dueAt, null);
  assert.equal(invalid.draft.day, null);
  assert.equal(invalid.draft.hour, null);
  for (const phrase of ['اليوم ٢ أو ٣ يناير', '٢ أو ٣ من يناير', 'قبل ٢ أو ٣ يناير ٢٠٢٧']) {
    const result = parseDue(`أرسل التقرير ${phrase} الساعة ١٨:٣٠`, anchor);
    assert.equal(result.dueAt, null);
    assert.equal(result.draft.day, null);
    assert.equal(result.draft.hour, null);
    if (!phrase.includes('٢٠٢٧')) assert.equal(result.draft.yearReview, true);
  }
  assert.equal(parseDue('أرسل التقرير اليوم ٢ أو ٣ صفحات الساعة ١٨:٣٠', anchor).dueAt, '2026-12-31T16:30:00.000Z');
  assert.deepEqual(parseDue('أرسل التقرير ٢ يناير ٢٠٢٧ أو ٣ فبراير ٢٠٢٧ الساعة ١٨:٣٠', anchor).draft.calendarChoices,
    ['2027-01-02', '2027-02-03']);
});

test('an attached weekday qualifies the first named date without inventing another choice', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const phrase of ['الجمعة ٢ أو ٣ يناير ٢٠٢٧', 'الجمعة الموافق ٢ أو ٣ يناير ٢٠٢٧', 'الجمعة (٢ أو ٣ يناير ٢٠٢٧)']) {
    const result = parseDue(`أرسل التقرير ${phrase} الساعة ١٨:٣٠`, anchor);
    assert.deepEqual(result, { dueAt: null, draft: { ...startDue(anchor).draft, weekdayReview: true } }, phrase);
  }
  for (const phrase of ['السبت ٢ أو ٣ يناير ٢٠٢٧', 'السبت (٢ أو ٣ يناير ٢٠٢٧)', 'السبت الموافق ٢، ٣ أو ٤ يناير ٢٠٢٧']) {
    const result = parseDue(`أرسل التقرير ${phrase} الساعة ١٨:٣٠`, anchor);
    assert.equal(result.dueAt, null);
    assert.equal(result.draft.weekdayReview, undefined);
    assert.deepEqual(result.draft.calendarChoices, phrase.includes('٤') ? ['2027-01-02', '2027-01-03', '2027-01-04'] : ['2027-01-02', '2027-01-03']);
    assert.equal(result.draft.hour, 18);
  }
  const distinct = parseDue('أرسل التقرير ٢ أو ٣ يناير ٢٠٢٧ أو الجمعة الساعة ١٨:٣٠', anchor);
  assert.deepEqual(distinct.draft.calendarChoices, ['2027-01-01', '2027-01-02', '2027-01-03']);
  assert.equal(parseDue('أرسل التقرير الجمعة ٢ أو ٣ يناير الساعة ١٨:٣٠', anchor).draft.yearReview, true);
  assert.deepEqual(parseDue('أرسل التقرير قبل السبت (٢ أو ٣ يناير ٢٠٢٧) الساعة ١٨:٣٠', anchor), startDue(anchor));
});

test('an attached weekday is checked against a numbered day of the current or next month', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const phrase of [
    'الجمعة اليوم ٢ أو ٣ من الشهر القادم', 'الجمعة (اليوم ٢ أو ٣ من الشهر القادم)',
    'الجمعة اليوم ٢ من الشهر القادم', 'الجمعة الموافق اليوم ٣١ من هذا الشهر',
  ]) assert.deepEqual(parseDue(`أرسل التقرير ${phrase} الساعة ١٨:٣٠`, anchor),
    { dueAt: null, draft: { ...startDue(anchor).draft, weekdayReview: true } }, phrase);
  for (const phrase of ['السبت اليوم ٢ أو ٣ من الشهر القادم', 'السبت (اليوم ٢ أو ٣ من الشهر القادم)']) {
    const result = parseDue(`أرسل التقرير ${phrase} الساعة ١٨:٣٠`, anchor);
    assert.equal(result.dueAt, null);
    assert.deepEqual(result.draft.calendarChoices, ['2027-01-02', '2027-01-03']);
    assert.equal(result.draft.hour, 18);
  }
  assert.equal(parseDue('أرسل التقرير السبت اليوم ٢ من الشهر القادم الساعة ١٨:٣٠', anchor).dueAt, '2027-01-02T16:30:00.000Z');
  assert.deepEqual(parseDue('أرسل التقرير اليوم ٢ أو ٣ من الشهر القادم أو الجمعة الساعة ١٨:٣٠', anchor).draft.calendarChoices,
    ['2027-01-01', '2027-01-02', '2027-01-03']);
  assert.deepEqual(parseDue('أرسل التقرير قبل السبت (اليوم ٢ أو ٣ من الشهر القادم) الساعة ١٨:٣٠', anchor), startDue(anchor));
  assert.equal(parseDue('أرسل التقرير الجمعة اليوم ٢ من الشهر القادم الساعة ١٨:٣٠ بتوقيت القاهرة', anchor).draft.zoneReview, true);
});

test('a weekday attached to a month or Gregorian year boundary is a consistency check', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const phrase of [
    'السبت أول يوم من الشهر القادم', 'السبت (أول يوم من الشهر القادم)',
    'الجمعة آخر يوم من هذا الشهر', 'السبت أول يوم من السنة الميلادية القادمة',
    'الجمعة آخر يوم من هذه السنة الميلادية',
  ]) assert.deepEqual(parseDue(`أرسل التقرير ${phrase} الساعة ١٨:٣٠`, anchor),
    { dueAt: null, draft: { ...startDue(anchor).draft, weekdayReview: true } }, phrase);
  assert.equal(parseDue('أرسل التقرير الجمعة أول يوم من الشهر القادم الساعة ١٨:٣٠', anchor).dueAt, '2027-01-01T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير الخميس آخر يوم من هذا الشهر الساعة ١٨:٣٠', anchor).dueAt, '2026-12-31T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير الجمعة أول يوم من العام الميلادي القادم', anchor).draft?.day, '2027-01-01');
  assert.deepEqual(parseDue('أرسل التقرير آخر يوم من هذا الشهر أو الجمعة الساعة ١٨:٣٠', anchor).draft.calendarChoices,
    ['2026-12-31', '2027-01-01']);
  assert.deepEqual(parseDue('أرسل التقرير قبل الجمعة (أول يوم من الشهر القادم) الساعة ١٨:٣٠', anchor), startDue(anchor));
  assert.equal(parseDue('أرسل التقرير السبت أول يوم من الشهر القادم الهجري الساعة ١٨:٣٠', anchor).dueAt, null);
});

test('the last day of next month uses the original Jerusalem month and its actual length', () => {
  for (const [anchor, wording, expected] of [
    ['2028-01-31T14:00:00Z', 'آخر يوم من الشهر القادم', '2028-02-29T16:30:00.000Z'],
    ['2027-01-31T14:00:00Z', 'اليوم الأخير من الشهر المقبل', '2027-02-28T16:30:00.000Z'],
    ['2026-12-31T15:00:00Z', 'آخر يوم من الشهر القادم', '2027-01-31T16:30:00.000Z'],
    ['2028-01-31T22:10:00Z', 'آخر يوم من الشهر القادم', '2028-03-31T15:30:00.000Z'],
    ['2028-01-31T14:00:00Z', 'الثلاثاء آخر يوم من الشهر القادم', '2028-02-29T16:30:00.000Z'],
  ]) assert.equal(parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, anchor).dueAt, expected, wording);
  const anchor = '2028-01-31T14:00:00Z';
  const missingTime = parseDue('أرسل التقرير آخر يوم من الشهر القادم', anchor);
  assert.equal(missingTime.dueAt, null);
  assert.equal(missingTime.draft?.day, '2028-02-29');
  assert.equal(missingTime.draft?.hour, null);
  assert.equal(parseDue('أرسل التقرير الجمعة آخر يوم من الشهر القادم الساعة ١٨:٣٠', anchor).draft?.weekdayReview, true);
  for (const text of [
    'أرسل التقرير قبل آخر يوم من الشهر القادم الساعة ١٨:٣٠',
    'أرسل التقرير الجمعة آخر يوم من الشهر القادم الهجري الساعة ١٨:٣٠',
    'أرسل التقرير آخر يوم من الشهر القادم الدراسي الساعة ١٨:٣٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, null, text);
});

test('the first day of this month or Gregorian year means day one, not the next weekday', () => {
  const anchor = '2027-01-03T13:00:00Z';
  for (const phrase of [
    'أول يوم من هذا الشهر', 'الجمعة اليوم الأول من هذا الشهر',
    'أول يوم من هذه السنة الميلادية', 'الجمعة (أول يوم من هذا العام الميلادي)',
  ]) assert.equal(parseDue(`أرسل التقرير ${phrase} الساعة ١٨:٣٠`, anchor).dueAt, '2027-01-01T16:30:00.000Z', phrase);
  assert.equal(parseDue('أرسل التقرير أول يوم من هذا الشهر الساعة ١٨:٣٠', '2027-01-31T22:10:00Z').dueAt, '2027-02-01T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير أول يوم من هذه السنة الميلادية الساعة ١٨:٣٠', '2027-12-31T22:10:00Z').dueAt, '2028-01-01T16:30:00.000Z');
  for (const phrase of ['السبت أول يوم من هذا الشهر', 'السبت اليوم الأول من هذا العام الميلادي']) {
    const result = parseDue(`أرسل التقرير ${phrase} الساعة ١٨:٣٠`, anchor);
    assert.equal(result.dueAt, null);
    assert.equal(result.draft?.weekdayReview, true);
  }
  const draft = parseDue('أرسل التقرير أول يوم من هذا الشهر', anchor).draft;
  assert.equal(draft?.day, '2027-01-01');
  assert.equal(draft?.hour, null);
  for (const text of [
    'أرسل التقرير قبل الجمعة (أول يوم من هذا الشهر) الساعة ١٨:٣٠',
    'أرسل التقرير السبت أول يوم من هذا الشهر الهجري الساعة ١٨:٣٠',
    'أرسل التقرير السبت أول يوم من هذه السنة الدراسية الساعة ١٨:٣٠',
    'أرسل التقرير السبت أول يوم من هذا العام الهجري الساعة ١٨:٣٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, null, text);
});

test('short month-edge phrases resolve the intended Gregorian date without making a cutoff a deadline', () => {
  const anchor = '2028-01-31T14:00:00Z';
  for (const [wording, expected] of [
    ['نهاية الشهر القادم', '2028-02-29T16:30:00.000Z'], ['آخر الشهر القادم', '2028-02-29T16:30:00.000Z'],
    ['بداية الشهر القادم', '2028-02-01T16:30:00.000Z'], ['أول الشهر القادم', '2028-02-01T16:30:00.000Z'],
    ['نهاية هذا الشهر', '2028-01-31T16:30:00.000Z'], ['أول هذا الشهر', '2028-01-01T16:30:00.000Z'],
    ['الثلاثاء نهاية الشهر القادم', '2028-02-29T16:30:00.000Z'],
  ]) assert.equal(parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, anchor).dueAt, expected, wording);
  assert.equal(parseDue('أرسل التقرير الجمعة نهاية الشهر القادم الساعة ١٨:٣٠', anchor).draft?.weekdayReview, true);
  const noClock = parseDue('أرسل التقرير نهاية الشهر القادم', anchor);
  assert.equal(noClock.draft?.day, '2028-02-29');
  assert.equal(noClock.draft?.hour, null);
  for (const wording of ['قبل بداية الشهر القادم', 'الجمعة بنهاية الشهر القادم', 'مع نهاية الشهر القادم',
    'الجمعة نهاية الشهر القادم الهجري', 'بداية هذا الشهر الدراسي']) {
    assert.equal(parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, anchor).dueAt, null, wording);
  }
});

test('short Gregorian year boundaries do not substitute a weekday or use a cutoff as the deadline', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const [wording, dueAt] of [
    ['بداية السنة الميلادية القادمة','2027-01-01T16:30:00.000Z'],
    ['الجمعة أول العام الميلادي المقبل','2027-01-01T16:30:00.000Z'],
    ['نهاية هذه السنة الميلادية','2026-12-31T16:30:00.000Z'],
    ['آخر هذا العام الميلادي','2026-12-31T16:30:00.000Z'],
    ['بداية هذا العام الميلادي','2026-01-01T16:30:00.000Z'],
  ]) assert.equal(parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, anchor).dueAt, dueAt, wording);
  for (const wording of ['السبت بداية السنة الميلادية القادمة','الجمعة نهاية هذا العام الميلادي']) {
    const parsed = parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, anchor);
    assert.equal(parsed.dueAt, null);
    assert.equal(parsed.draft?.weekdayReview, true);
  }
  assert.equal(parseDue('أرسل التقرير بداية السنة الميلادية القادمة', anchor).draft?.day, '2027-01-01');
  for (const wording of ['قبل بداية السنة الميلادية القادمة','مع نهاية هذا العام الميلادي',
    'الجمعة بنهاية هذه السنة الميلادية','الجمعة بداية السنة الهجرية القادمة',
    'الجمعة نهاية هذه السنة الدراسية']) {
    assert.equal(parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, anchor).dueAt, null, wording);
  }
});

test('the end of next Gregorian year is December 31 of the year after the Jerusalem source date', () => {
  const anchor = '2026-12-31T21:59:00Z';
  for (const wording of ['نهاية العام الميلادي القادم', 'آخر يوم من السنة الميلادية المقبلة', 'الجمعة نهاية العام الميلادي القادم']) {
    assert.equal(parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, anchor).dueAt, '2027-12-31T16:30:00.000Z', wording);
  }
  assert.equal(parseDue('أرسل التقرير نهاية العام الميلادي القادم الساعة ١٨:٣٠', '2026-12-31T22:01:00Z').dueAt,
    '2028-12-31T16:30:00.000Z');
  const noClock = parseDue('أرسل التقرير نهاية العام الميلادي القادم', anchor);
  assert.equal(noClock.dueAt, null);
  assert.equal(noClock.draft?.day, '2027-12-31');
  assert.equal(noClock.draft?.hour, null);
  const conflict = parseDue('أرسل التقرير السبت نهاية العام الميلادي القادم الساعة ١٨:٣٠', anchor);
  assert.equal(conflict.dueAt, null);
  assert.equal(conflict.draft?.weekdayReview, true);
  for (const wording of ['قبل نهاية العام الميلادي القادم', 'الجمعة بنهاية العام الميلادي القادم',
    'الجمعة نهاية العام الهجري القادم','الجمعة نهاية السنة الدراسية القادمة']) {
    assert.equal(parseDue(`أرسل التقرير ${wording} الساعة ١٨:٣٠`, anchor).dueAt, null, wording);
  }
});

test('an unspecified annual boundary cannot borrow a nearby weekday', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const phrase of ['الجمعة نهاية السنة', 'الجمعة نهاية العام القادم', 'الجمعة نهاية السنة المالية القادمة',
    'الجمعة بنهاية السنة المالية القادمة', 'الجمعة أول يوم من هذا العام الهجري',
    'الجمعة نهاية السنة الدراسية القادمة', 'آخر هذه السنة', 'نهاية العام الميلادي']) {
    const result = parseDue(`أرسل التقرير ${phrase} الساعة ١٨:٣٠`, anchor);
    assert.deepEqual(result, { dueAt: null, draft: { ...startDue(anchor).draft, calendarReview: true } }, phrase);
    assert.match(duePrompt(result.draft).text, /لم يتحدّد يوم بداية السنة أو نهايتها/u);
    assert.equal(enterDueDate(result.draft, '٣ يناير ٢٠٢٧ ١٩:١٥').dueAt, '2027-01-03T17:15:00.000Z');
    assert.deepEqual(readDueDraft(JSON.stringify(result.draft)), result.draft);
    assert.equal(clarifyDue(result.draft, '2027-01-03').draft.calendarReview, undefined);
    assert.equal(readDueDraft(JSON.stringify({ ...result.draft, day: '2027-01-01' })), null);
  }
  assert.equal(parseDue('أرسل التقرير الجمعة الساعة ١٨:٣٠', anchor).dueAt, '2027-01-01T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير الجمعة نهاية العام الميلادي القادم الساعة ١٨:٣٠', anchor).dueAt, '2027-12-31T16:30:00.000Z');
  assert.equal(parseDue('الاجتماع نهاية السنة المالية القادمة؛ التسليم السبت الساعة ١٨:٣٠', anchor).dueAt,
    '2027-01-02T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير نهاية السنة الساعة ١٨:٣٠ بتوقيت القاهرة', anchor).draft?.zoneReview, true);
});

test('a plain year-end report title does not obscure an independently marked delivery date', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const text of [
    'أرسل تقرير نهاية السنة بتاريخ ٢ يناير ٢٠٢٧ الساعة ١٧:٠٠',
    'ارفع ملخص نهاية السنة المالية؛ موعد التسليم السبت الساعة ١٧:٠٠',
    'أرسل تقرير نهاية العام الميلادي القادم بتاريخ ٢٠٢٧-٠١-٠٢ الساعة ١٧:٠٠',
    'ارفع ملخص نهاية السنة المالية؛ موعد التسليم السبت الساعة ١٧:٠٠؛ المرفق PDF',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-02T15:00:00.000Z', text);
  const noClock = parseDue('أرسل تقرير نهاية السنة بتاريخ ٢ يناير ٢٠٢٧', anchor);
  assert.equal(noClock.draft?.day, '2027-01-02');
  assert.equal(noClock.draft?.hour, null);
  assert.equal(parseDue('أرسل تقرير نهاية السنة بتاريخ ٢ يناير ٢٠٢٧ الساعة ١٧:٠٠ بتوقيت القاهرة', anchor).draft?.zoneReview, true);
  for (const text of [
    'أرسل التقرير الجمعة نهاية السنة الساعة ١٧:٠٠',
    'أرسل تقرير نهاية السنة الجمعة الساعة ١٧:٠٠',
    'ارفع ملخص نهاية السنة المالية؛ موعد التسليم السبت الساعة ١٧:٠٠؛ قصدي الأحد',
    'أرسل تقرير نهاية السنة قبل ٢ يناير ٢٠٢٧ الساعة ١٧:٠٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, null, text);
});

test('a colon separates a verified year-end report title from an explicit delivery label', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const text of [
    'أرسل تقرير نهاية السنة: موعد التسليم السبت الساعة ١٧:٠٠',
    'ارفع ملخص نهاية السنة المالية : آخر موعد للتسليم السبت الساعة ١٧:٠٠',
    'أرسل تقرير نهاية العام الميلادي القادم: التسليم السبت الساعة ١٧:٠٠؛ صيغة الملف: PDF',
  ]) assert.equal(parseDue(text, anchor).dueAt, '2027-01-02T15:00:00.000Z', text);
  const noClock = parseDue('أرسل تقرير نهاية السنة: موعد التسليم السبت', anchor);
  assert.equal(noClock.dueAt, null);
  assert.equal(noClock.draft?.day, '2027-01-02');
  assert.equal(parseDue('أرسل تقرير نهاية السنة: موعد التسليم السبت الساعة ١٧:٠٠ بتوقيت القاهرة', anchor).draft?.zoneReview, true);
  for (const text of [
    'أرسل تقرير نهاية السنة: السبت الساعة ١٧:٠٠',
    'أرسل تقرير نهاية السنة: موعد التسليم السبت الساعة ١٧:٠٠؛ قصدي الأحد',
    'أرسل تقرير نهاية العام الميلادي القادم: موعد التسليم السبت الساعة ١٧:٠٠؛ أو الأحد',
    'أرسل تقرير نهاية السنة: موعد التسليم بعد الاجتماع السبت الساعة ١٧:٠٠',
  ]) assert.equal(parseDue(text, anchor).dueAt, null, text);
  assert.equal(parseDue('أرسل التقرير السبت الساعة ١٧:٣٠', anchor).dueAt, '2027-01-02T15:30:00.000Z');
});

test('an inline correction to a different date cannot borrow either clock', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const text of [
    'أرسل تقرير نهاية السنة: موعد التسليم السبت الساعة ١٧:٠٠ (قصدي الأحد)',
    'أرسل تقرير نهاية السنة: موعد التسليم السبت الساعة ١٧:٠٠ قصدي الأحد',
    'أرسل التقرير السبت الساعة ١٧:٠٠ (أقصد الأحد الساعة ١٨:٠٠)',
    'أرسل التقرير السبت الساعة ١٧:٠٠، أقصد ٣ يناير ٢٠٢٧',
    'أرسل التقرير ٢ يناير ٢٠٢٧ الساعة ١٧:٠٠ (قصدي الأحد بتوقيت القدس)',
  ]) {
    const { dueAt, draft } = parseDue(text, anchor);
    assert.equal(dueAt, null, text);
    assert.deepEqual(draft.calendarChoices, ['2027-01-02', '2027-01-03'], text);
    assert.equal(draft.hour, null, text);
    assert.doesNotMatch(duePrompt(draft).text, /الوقت المكتوب/u, text);
    const chosen = enterDueDate(draft, '٢٠٢٧-٠١-٠٣');
    assert.equal(chosen.dueAt, null, text);
    assert.equal(enterDueTime(chosen.draft, '١٨:٠٠').dueAt, '2027-01-03T16:00:00.000Z', text);
  }
  for (const text of [
    'أرسل التقرير السبت الساعة ١٧:٠٠ (قصدي السبت)',
    'أرسل التقرير السبت الساعة ١٧:٠٠ (PDF)',
    'أرسل التقرير السبت الساعة ١٧:٠٠ أو الأحد',
  ]) {
    const result = parseDue(text, anchor);
    if (text.includes(' أو ')) assert.equal(result.draft.hour, 17, text);
    else assert.equal(result.dueAt, '2027-01-02T15:00:00.000Z', text);
  }
  assert.equal(parseDue('أرسل التقرير السبت الساعة ١٧:٠٠ (قصدي الأحد بتوقيت القاهرة)', anchor).draft.zoneReview, true);
});

test('a labeled or approximate correction to another day still requests an exact time', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const wording of [
    'أقصد موعد التسليم الأحد',
    'أقصد موعد التسليم: الأحد مساءً',
    'قصدي الأحد مساءً',
    'قصدي الأحد عند المغرب',
    'أقصد آخر موعد للتسليم يوم الأحد الصبح',
  ]) {
    const result = parseDue(`أرسل تقرير نهاية السنة: موعد التسليم السبت الساعة ١٧:٠٠ (${wording})`, anchor);
    assert.equal(result.dueAt, null, wording);
    assert.deepEqual(result.draft.calendarChoices, ['2027-01-02', '2027-01-03'], wording);
    assert.equal(result.draft.hour, null, wording);
    assert.doesNotMatch(duePrompt(result.draft).text, /الوقت المكتوب/u, wording);
  }
  assert.equal(parseDue('أرسل التقرير السبت الساعة ١٧:٠٠ (أقصد موعد التسليم السبت)', anchor).dueAt,
    '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير السبت الساعة ١٧:٠٠ (أقصد التقرير بصيغة PDF)', anchor).dueAt,
    '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير السبت الساعة ١٧:٠٠ (أقصد موعد التسليم الأحد مساءً بتوقيت القاهرة)', anchor)
    .draft.zoneReview, true);
});

test('stacked delivery-day corrections keep only complete date choices and never reuse a clock', () => {
  const anchor = '2026-12-31T14:00:00Z';
  for (const wording of [
    'قصدي الأحد قصدي الاثنين',
    '(قصدي الأحد، أقصد الاثنين)',
    '(قصدي الأحد) (قصدي الاثنين الساعة ١٨:٣٠)',
    '(قصدي الأحد صباحًا، أقصد موعد التسليم الاثنين مساءً)',
    '(قصدي الأحد، أقصد الاثنين، أقصد الأحد)',
  ]) {
    const result = parseDue(`أرسل التقرير السبت الساعة ١٧:٠٠ ${wording}`, anchor);
    assert.equal(result.dueAt, null, wording);
    assert.deepEqual(result.draft.calendarChoices, ['2027-01-02', '2027-01-03', '2027-01-04'], wording);
    assert.equal(result.draft.hour, null, wording);
  }
  for (const wording of [
    'قصدي الأحد أقصد الساعة ١٨:٠٠',
    'قصدي الأحد قصدي الاثنين قصدي الثلاثاء قصدي الأربعاء قصدي الخميس قصدي الجمعة',
  ]) {
    const result = parseDue(`أرسل التقرير السبت الساعة ١٧:٠٠ ${wording}`, anchor);
    assert.equal(result.dueAt, null, wording);
    assert.equal(result.draft.calendarChoices, undefined, wording);
    assert.equal(result.draft.hour, null, wording);
  }
  assert.equal(parseDue('أرسل التقرير السبت الساعة ١٧:٠٠ (قصدي السبت) (أقصد السبت)', anchor).dueAt,
    '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير السبت الساعة ١٧:٠٠ قصدي الأحد قصدي الاثنين بتوقيت القاهرة', anchor)
    .draft.zoneReview, true);
});

test('only a format-only parenthesis is ignored after a written delivery-day correction', () => {
  const anchor = '2026-12-31T14:00:00Z';
  const base = 'أرسل التقرير السبت الساعة ١٧:٠٠ (قصدي الأحد)';
  for (const note of ['(PDF)', '(.docx)', '(المرفق: XLSX)', '(صيغة الملف: PPTX).']) {
    const parsed = parseDue(`${base} ${note}`, anchor);
    assert.equal(parsed.dueAt, null, note);
    assert.deepEqual(parsed.draft.calendarChoices, ['2027-01-02', '2027-01-03'], note);
    assert.equal(parsed.draft.hour, null, note);
  }
  const clock = parseDue(`${base} (PDF ١٨:٠٠)`, anchor);
  assert.equal(clock.dueAt, null);
  assert.equal(clock.draft.hour, null);
  assert.equal(clock.draft.calendarChoices, undefined, 'clock-bearing annotation is not stripped');
  assert.equal(parseDue(`${base} (PDF بتوقيت القاهرة)`, anchor).draft.zoneReview, true);
  assert.equal(parseDue('أرسل التقرير السبت الساعة ١٧:٠٠ (PDF)', anchor).dueAt, '2027-01-02T15:00:00.000Z');
  const title = parseDue('أرسل تقرير نهاية السنة: موعد التسليم السبت الساعة ١٧:٠٠ (قصدي الأحد مساءً) (صيغة الملف: PDF)', anchor);
  assert.deepEqual(title.draft.calendarChoices, ['2027-01-02', '2027-01-03']);
  assert.equal(title.draft.hour, null);
});

test('a file format in a verified annual report title is not part of the explicit deadline', () => {
  const anchor = '2026-12-31T14:00:00Z';
  const title = 'أرسل تقرير نهاية السنة المالية';
  for (const note of ['(PDF)', '(صيغة الملف: DOCX)', '(المرفق: xlsx)']) {
    assert.equal(parseDue(`${title} ${note}: موعد التسليم السبت الساعة ١٧:٠٠`, anchor).dueAt,
      '2027-01-02T15:00:00.000Z', note);
  }
  for (const note of ['(قصدي الأحد)', '(PDF ١٨:٠٠)', '(PDF بتوقيت القاهرة)']) {
    assert.equal(parseDue(`${title} ${note}: موعد التسليم السبت الساعة ١٧:٠٠`, anchor).dueAt, null, note);
  }
  assert.equal(parseDue(`${title} (PDF): السبت الساعة ١٧:٠٠`, anchor).dueAt, null);
  assert.equal(parseDue(`${title} (PDF): موعد التسليم السبت الساعة ١٧:٠٠؛ قصدي الأحد`, anchor).dueAt, null);
  assert.equal(parseDue(`${title} (PDF): موعد التسليم السبت الساعة ١٧:٠٠ بتوقيت القاهرة`, anchor).draft.zoneReview, true);
  assert.equal(parseDue(`${title} (PDF): موعد التسليم السبت`, anchor).draft.hour, null);
});

test('commas between date corrections inside one report delivery clause keep the written choices', () => {
  const anchor = '2026-12-31T14:00:00Z';
  const base = 'أرسل تقرير نهاية السنة المالية (PDF): موعد التسليم السبت الساعة ١٧:٠٠';
  for (const group of ['(قصدي الأحد، أقصد الاثنين)', '(أقصد الأحد مساءً, قصدي الاثنين الساعة ١٨:٠٠)']) {
    const parsed = parseDue(`${base} ${group}`, anchor);
    assert.equal(parsed.dueAt, null);
    assert.deepEqual(parsed.draft.calendarChoices, ['2027-01-02', '2027-01-03', '2027-01-04']);
    assert.equal(parsed.draft.hour, null);
  }
  for (const extra of ['؛ قصدي الأحد', '(قصدي الأحد، أقصد الاجتماع الاثنين)', '(موعد آخر الأحد، قصدي الاثنين)']) {
    const parsed = parseDue(`${base} ${extra}`, anchor);
    assert.equal(parsed.dueAt, null);
    assert.equal(parsed.draft?.calendarChoices, undefined);
  }
});

test('negative calendar and time phrases do not authorize a reminder at the rejected deadline', () => {
  const at = '2026-12-13T10:00:00.000Z';
  for (const wording of [
    'التسليم مش بكرا الساعة ١٧',
    'التسليم مو الخميس الساعة ١٧',
    'التسليم ليس يوم الجمعة الساعة ١٧',
    'أرسل التقرير الجمعة الساعة ١٧ مش الخميس',
    'التسليم الثلاثاء الساعة ١٧ لا الإثنين',
    'التسليم مش بكرا الساعة ١٧، بعد بكرا الساعة ١٦',
    'التسليم الثلاثاء مش الساعة ١٧',
  ]) {
    const result = parseDue(wording, at);
    assert.equal(result.dueAt, null, wording);
    assert.ok(result.draft, wording);
    assert.equal(result.draft.hour, null, wording);
    assert.equal(result.draft.calendarChoices, undefined, wording);
  }
  for (const wording of ['أرسل التقرير بكرا الساعة ١٧ بدون المرفق', 'التسليم بكرا الساعة ١٧، لا تنس المرفق']) {
    assert.equal(parseDue(wording, at).dueAt, '2026-12-14T15:00:00.000Z', wording);
  }
});

test('a rejected deadline retains its clarification reason across navigation and discards it once a positive date is supplied', () => {
  const at = '2026-12-13T10:00:00.000Z';
  const parsed = parseDue('أرسل التقرير مش بكرا الساعة ١٧', at);
  assert.equal(parsed.dueAt, null);
  const stored = readDueDraft(JSON.stringify(parsed.draft));
  assert.equal(stored.negatedReview, true);
  assert.match(duePrompt(stored).text, /ورد موعد منفي/u);
  assert.equal(stored.hour, null);
  assert.equal(stored.day, null);
  assert.equal(stored.calendarChoices, undefined);
  const moved = clarifyDue(stored, 'w2026-12-20').draft;
  assert.equal(readDueDraft(JSON.stringify(moved)).negatedReview, true);
  assert.match(duePrompt(moved).text, /ورد موعد منفي/u);
  assert.equal(readDueDraft(JSON.stringify({ ...stored, negatedReview: 'synthetic-private-note' })), null);
  assert.equal(readDueDraft(JSON.stringify({ ...stored, day: '2026-12-14' })), null);
  const chosen = clarifyDue(stored, '2026-12-15');
  assert.equal(chosen.dueAt, null);
  assert.equal(chosen.draft.negatedReview, undefined);
  assert.doesNotMatch(duePrompt(chosen.draft).text, /ورد موعد منفي/u);
  assert.equal(enterDueDate(stored, '١٥ ديسمبر ٢٠٢٦ ١٦:٣٠').dueAt, '2026-12-15T14:30:00.000Z');
});

test('a date introduced by a short qualifier still cannot override explicit negation', () => {
  const at = '2026-12-13T10:00:00.000Z';
  for (const wording of [
    'التسليم مش بتاريخ ٢٠٢٦-١٢-١٤ الساعة ١٧',
    'التسليم ليس في ١٤ ديسمبر ٢٠٢٦ الساعة ١٧',
    'التسليم مش يوم بكرا الساعة ١٧',
    'التسليم مو في يوم الخميس الساعة ١٧',
    'التسليم مش قبل الخميس الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.equal(draft.negatedReview, true, wording);
    assert.equal(draft.day, null, wording);
    assert.equal(draft.hour, null, wording);
  }
  for (const [wording, dueAt] of [
    ['قبل موعد التسليم: الاجتماع مش بكرا الساعة ١٧، التسليم الخميس الساعة ١٦', '2026-12-17T14:00:00.000Z'],
    ['أرسل التقرير لا النسخة القديمة بكرا الساعة ١٧', '2026-12-14T15:00:00.000Z'],
    ['التسليم في يوم الخميس الساعة ١٧', '2026-12-17T15:00:00.000Z'],
  ]) assert.equal(parseDue(wording, at).dueAt, dueAt, wording);
});

test('an elapsed-hour deadline never borrows a date or clock from its reference', () => {
  const at = '2026-12-13T10:00:00.000Z';
  for (const wording of [
    'أرسل التقرير خلال ساعتين بكرا الساعة ١٧',
    'التسليم خلال ٣ ساعات من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير بعد ساعتين بكرا الساعة ١٧',
    'أرسل التقرير خلال ٣ ساعات',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
    assert.equal(enterDueDate(draft, '١٥ ديسمبر ٢٠٢٦ ١٦:٣٠').dueAt, '2026-12-15T14:30:00.000Z', wording);
  }
  for (const wording of [
    'التسليم بكرا الساعة ١٧ (فيديو مدته ساعتين)',
    'أرسل تقرير الساعات الإضافية بكرا الساعة ١٧',
  ]) assert.equal(parseDue(wording, at).dueAt, '2026-12-14T15:00:00.000Z', wording);
  assert.equal(parseDue('خلال ساعتين من بدء العمل بكرا الساعة ١٧، موعد التسليم الخميس الساعة ١٦', at).dueAt,
    '2026-12-17T14:00:00.000Z');
});

test('minute and fractional-hour durations do not supply a deadline clock', () => {
  const at = '2026-12-13T10:00:00.000Z';
  for (const wording of [
    'أرسل التقرير خلال نصف ساعة من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال ٣٠ دقيقة من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير بعد ربع ساعة بكرا الساعة ١٧',
    'أرسل التقرير خلال عشر دقائق بكرا الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
  }
  for (const wording of [
    'أرسل تقرير الاجتماع ومدته ٣٠ دقيقة بكرا الساعة ١٧',
    'تسليم التقرير بكرا الساعة ١٧ (فيديو مدته نصف ساعة)',
  ]) assert.equal(parseDue(wording, at).dueAt, '2026-12-14T15:00:00.000Z', wording);
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ٥ ونص مساء', at).dueAt, '2026-12-14T15:30:00.000Z');
  assert.equal(parseDue('خلال ٣٠ دقيقة من بدء العمل بكرا الساعة ١٧، موعد التسليم الخميس الساعة ١٦', at).dueAt,
    '2026-12-17T14:00:00.000Z');
});

test('a deadline before an event does not borrow its clock for a minute or fractional-hour offset', () => {
  const at = '2026-12-13T10:00:00.000Z';
  for (const wording of [
    'أرسل التقرير قبل نص ساعة من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير قبل ٣٠ دقيقة من بدء العمل بكرا الساعة ١٧',
    'أرسل التقرير قبل دقيقة بكرا الساعة ١٧',
    'أرسل التقرير قبل ٣ ساعات من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير قبل ٠ ساعات من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير قبل ٣\nساعات من الاجتماع بكرا الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
    assert.equal(enterDueDate(draft, '١٥ ديسمبر ٢٠٢٦ ١٦:٣٠').dueAt, '2026-12-15T14:30:00.000Z', wording);
  }
  assert.equal(parseDue('قبل ٣٠ دقيقة من الاجتماع بكرا الساعة ١٧، موعد التسليم الخميس الساعة ١٦', at).dueAt,
    '2026-12-17T14:00:00.000Z');
  assert.equal(parseDue('أرسل تقرير الاجتماع ومدته ٣٠ دقيقة بكرا الساعة ١٧', at).dueAt, '2026-12-14T15:00:00.000Z');
});

test('elapsed-time clarification explains the missing deadline without exposing the source text', () => {
  const at = '2026-12-13T10:00:00.000Z';
  for (const wording of [
    'أرسل التقرير التجريبي الخاص خلال ٣٠ دقيقة من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير التجريبي الخاص قبل نص ساعة من الاجتماع بكرا الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null);
    const stored = readDueDraft(JSON.stringify(draft));
    assert.equal(stored.elapsedReview, true);
    assert.match(duePrompt(stored).text, /المذكور مدة/u);
    assert.doesNotMatch(duePrompt(stored).text, /التجريبي الخاص|الاجتماع/u);
    const nextWeek = duePrompt(stored).options.find(option => option.label === 'الأسبوع التالي').value;
    assert.equal(readDueDraft(JSON.stringify(clarifyDue(stored, nextWeek).draft)).elapsedReview, true);
    assert.equal(clarifyDue(stored, '2026-12-14').draft.elapsedReview, undefined);
    assert.equal(enterDueDate(stored, '١٥ ديسمبر ٢٠٢٦').draft.elapsedReview, undefined);
    assert.equal(enterDueDate(stored, '١٥ ديسمبر ٢٠٢٦ ١٦:٣٠').dueAt, '2026-12-15T14:30:00.000Z');
    for (const invalid of [
      { elapsedReview: 'fake private note' }, { elapsedReview: false }, { negatedReview: true },
      { day: '2026-12-14' }, { hour: 14 },
    ]) assert.equal(readDueDraft(JSON.stringify({ ...stored, ...invalid })), null);
  }
  assert.equal(parseDue('أرسل التقرير قبل الاجتماع بكرا الساعة ١٧', at).draft?.elapsedReview, undefined);
});

test('hours written as words do not make the referenced event a delivery deadline', () => {
  const at = '2026-12-13T10:00:00.000Z';
  for (const wording of [
    'أرسل التقرير بعد ثلاث ساعات من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال تلات ساعات بكرا الساعة ١٧',
    'أرسل التقرير قبل خمس ساعات من بدء العمل بكرا الساعة ١٧',
    'أرسل التقرير قبل ستة ساعات من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال عشر ساعات بكرا الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour, draft?.elapsedReview], [null, null, true], wording);
  }
  const statedDay = parseDue('أرسل التقرير بكرا بعد ثلاث ساعات من الاجتماع الساعة ١٧', at);
  assert.deepEqual([statedDay.draft?.day, statedDay.draft?.hour, statedDay.draft?.elapsedReview], ['2026-12-14', null, undefined]);
  assert.equal(parseDue('قبل ثلاث ساعات من الاجتماع بكرا الساعة ١٧، موعد التسليم الخميس الساعة ١٦', at).dueAt,
    '2026-12-17T14:00:00.000Z');
  for (const wording of [
    'أرسل تقرير الاجتماع ومدته ثلاث ساعات بكرا الساعة ١٧',
    'أرسل التقرير خلال ثلاث صفحات من التقرير بكرا الساعة ١٧',
  ]) assert.equal(parseDue(wording, at).dueAt, '2026-12-14T15:00:00.000Z', wording);
});

test('a within-days window does not take the meeting clock as a deadline', () => {
  const at = '2026-12-13T10:00:00.000Z';
  for (const wording of [
    'أرسل التقرير خلال يومين من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال ٣ أيام من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال ثلاث أيام من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال يومين بكرا الساعة ١٧',
    'أرسل التقرير خلال ٣ أيام',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
    assert.equal(enterDueDate(draft, '١٥ ديسمبر ٢٠٢٦ ١٦:٣٠').dueAt, '2026-12-15T14:30:00.000Z', wording);
  }
  assert.equal(parseDue('خلال يومين من الاجتماع بكرا الساعة ١٧، موعد التسليم الخميس الساعة ١٦', at).dueAt,
    '2026-12-17T14:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد يومين الساعة ١٧', at).dueAt, '2026-12-15T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير خلال ثلاث صفحات من التقرير بكرا الساعة ١٧', at).dueAt, '2026-12-14T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير خلال يوم الخميس الساعة ١٧', at).dueAt, '2026-12-17T15:00:00.000Z');
});

test('written calendar-day counts use the source date but not a meeting or workday clock', () => {
  const at = '2026-12-31T22:10:00Z'; // Jan 1 in Jerusalem.
  assert.equal(parseDue('أرسل التقرير بعد ثلاثة أيام الساعة ١٧', at).dueAt, '2027-01-04T15:00:00.000Z');
  assert.equal(parseDue('ارفع التقرير بعد خمس أيام من الآن الساعة ١٧', at).dueAt, '2027-01-06T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد ثلاث صفحات بكرا الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
  for (const wording of [
    'أرسل التقرير بعد تلات أيام من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير بعد ثلاث أيام عمل الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
  }
  const choices = parseDue('أرسل التقرير بعد ثلاثة أيام أو بكرا الساعة ١٧', at);
  assert.equal(choices.dueAt, null);
  assert.deepEqual(choices.draft?.calendarChoices, ['2027-01-02', '2027-01-04']);
});

test('a civil day offset cannot be silently replaced by a conflicting written date', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const wording of [
    'أرسل التقرير بعد ثلاثة أيام بتاريخ ٢٠٢٧-٠١-٠٣ الساعة ١٧',
    'أرسل التقرير بعد يومين بتاريخ ٢٠٢٧-٠١-٠٢ الساعة ١٧',
    'أرسل التقرير بعد ٣ أيام من الاجتماع بتاريخ ٢٠٢٧-٠١-٠٢ الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
    assert.equal(enterDueDate(draft, '٤ يناير ٢٠٢٧ ١٦:٣٠').dueAt, '2027-01-04T14:30:00.000Z', wording);
  }
  assert.equal(parseDue('أرسل التقرير بعد ٣ أيام بتاريخ ٢٠٢٧-٠١-٠٤ الساعة ١٧', at).dueAt, '2027-01-04T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بتاريخ ٢٠٢٧-٠١-٠٣ الساعة ١٧', at).dueAt, '2027-01-03T15:00:00.000Z');
  assert.deepEqual(parseDue('أرسل التقرير بعد ثلاثة أيام أو ٢٠٢٧-٠١-٠٣ الساعة ١٧', at).draft?.calendarChoices,
    ['2027-01-03', '2027-01-04']);
});

test('a written date followed by an explicitly linked day offset must agree', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const wording of [
    'أرسل التقرير بتاريخ ٢٠٢٧-٠١-٠٣ يعني بعد ثلاثة أيام الساعة ١٧',
    'التسليم ٣ يناير ٢٠٢٧ أي بعد ثلاثة أيام الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
    assert.equal(enterDueDate(draft, '٤ يناير ٢٠٢٧ ١٦:٣٠').dueAt, '2027-01-04T14:30:00.000Z', wording);
  }
  assert.equal(parseDue('التسليم ٤ يناير ٢٠٢٧ أي بعد ثلاثة أيام الساعة ١٧', at).dueAt, '2027-01-04T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بتاريخ ٢٠٢٧-٠١-٠٣ الساعة ١٧؛ الاجتماع بعد ثلاثة أيام', at).dueAt, '2027-01-03T15:00:00.000Z');
});

test('contradictory calendar offsets retain the reason only until an explicit date is selected', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const wording of [
    'أرسل التقرير التجريبي الخاص بعد ثلاثة أيام بتاريخ ٢٠٢٧-٠١-٠٣ الساعة ١٧',
    'أرسل التقرير التجريبي الخاص بتاريخ ٢٠٢٧-٠١-٠٣ يعني بعد ثلاثة أيام الساعة ١٧',
  ]) {
    const parsed = parseDue(wording, at);
    assert.equal(parsed.dueAt, null);
    const stored = readDueDraft(JSON.stringify(parsed.draft));
    assert.equal(stored.offsetConflictReview, true);
    assert.match(duePrompt(stored).text, /التاريخ المكتوب لا يطابق المدة/u);
    assert.doesNotMatch(duePrompt(stored).text, /التجريبي الخاص/u);
    const nextWeek = duePrompt(stored).options.find(option => option.label === 'الأسبوع التالي').value;
    assert.equal(readDueDraft(JSON.stringify(clarifyDue(stored, nextWeek).draft)).offsetConflictReview, true);
    assert.equal(clarifyDue(stored, '2027-01-04').draft.offsetConflictReview, undefined);
    assert.equal(enterDueDate(stored, '٤ يناير ٢٠٢٧').draft.offsetConflictReview, undefined);
    assert.equal(enterDueDate(stored, '٤ يناير ٢٠٢٧ ١٦:٣٠').dueAt, '2027-01-04T14:30:00.000Z');
    for (const invalid of [{ offsetConflictReview: 'note' }, { elapsedReview: true }, { day: '2027-01-04' }]) {
      assert.equal(readDueDraft(JSON.stringify({ ...stored, ...invalid })), null);
    }
  }
});

test('a month duration never borrows a meeting day or clock', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const wording of [
    'أرسل التقرير خلال شهر من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير بعد شهر من بدء العمل بكرا الساعة ١٧',
    'أرسل التقرير خلال شهرين بكرا الساعة ١٧',
    'أرسل التقرير خلال ثلاثة أشهر من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير قبل شهر من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال شهر',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
  }
  const named = parseDue('أرسل التقرير خلال شهر يناير الساعة ١٧', at);
  assert.deepEqual([named.draft?.day, named.draft?.hour], [null, 17]);
  assert.equal(parseDue('أرسل تقرير شهر يناير بكرا الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('خلال شهر من الاجتماع بكرا الساعة ١٧، موعد التسليم الخميس الساعة ١٦', at).dueAt,
    '2027-01-07T14:00:00.000Z');
});

test('one day written as words follows the source date, not a meeting clock', () => {
  const at = '2026-12-31T22:10:00Z';
  assert.equal(parseDue('أرسل التقرير بعد يوم واحد الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد يوم واحد من الآن الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
  for (const wording of [
    'أرسل التقرير بعد يوم واحد من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال يوم واحد من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال يوم واحد',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
  }
  assert.equal(parseDue('أرسل التقرير خلال يوم الخميس الساعة ١٧', at).dueAt, '2027-01-07T15:00:00.000Z');
  assert.equal(parseDue('أرسل تقرير يوم واحد بكرا الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
});

test('an explicitly written business-day duration needs an actual delivery date and clock', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const wording of [
    'أرسل التقرير خلال يومي عمل من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير بعد يومي عمل من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال يومي عمل',
    'أرسل التقرير بعد يومي عمل الساعة ١٧',
    'أرسل التقرير خلال يوم عمل واحد الساعة ١٧',
    'أرسل التقرير بعد يومين عمل بكرا الساعة ١٧',
    'أرسل التقرير خلال ٣ أيام عمل من الاجتماع بكرا الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
  }
  assert.equal(parseDue('أرسل تقرير يومي عمل بكرا الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('خلال يومي عمل من الاجتماع بكرا الساعة ١٧، موعد التسليم الخميس الساعة ١٦', at).dueAt,
    '2027-01-07T14:00:00.000Z');
});

test('explicit calendar days use the source date without using a meeting or working calendar', () => {
  const at = '2026-12-31T22:10:00Z';
  assert.equal(parseDue('أرسل التقرير بعد يومين تقويميين الساعة ١٧', at).dueAt, '2027-01-03T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد ثلاثة أيام تقويمية من الآن الساعة ١٧', at).dueAt, '2027-01-04T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد يوم واحد تقويمي الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
  for (const text of [
    'أرسل التقرير بعد يومين تقويميين من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير بعد ثلاثة أيام تقويمية بتاريخ ٢٠٢٧-٠١-٠٣ الساعة ١٧',
    'أرسل التقرير بعد يومين عمل الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(text, at);
    assert.equal(dueAt, null, text);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], text);
  }
});

test('weekly windows neither borrow a meeting clock nor hide a separate marked deadline', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const text of [
    'أرسل التقرير خلال ثلاثة أسابيع من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال ٣ أسابيع من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير خلال أسبوع الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(text, at);
    assert.equal(dueAt, null, text);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], text);
  }
  assert.equal(parseDue('خلال أسبوعين من بدء العمل بكرا الساعة ١٧، موعد التسليم الخميس الساعة ١٦', at).dueAt,
    '2027-01-07T14:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد أسبوع الساعة ١٧', at).dueAt, '2027-01-08T15:00:00.000Z');
  assert.equal(parseDue('أرسل تقرير أسبوع العمل بكرا الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
  const alternative = parseDue('أرسل التقرير خلال أسبوع أو بكرا الساعة ١٧', at);
  assert.equal(alternative.dueAt, null);
  assert.equal(alternative.draft?.day, null);
});

test('counted calendar weeks use the message date and reject a borrowed meeting clock', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const s of ['أرسل التقرير بعد ثلاثة أسابيع الساعة ١٧', 'أرسل التقرير بعد ٣ أسابيع من الآن الساعة ١٧']) {
    assert.equal(parseDue(s, at).dueAt, '2027-01-22T15:00:00.000Z', s);
  }
  for (const s of [
    'أرسل التقرير بعد ثلاثة أسابيع من الاجتماع بكرا الساعة ١٧',
    'أرسل التقرير بعد ثلاثة أسابيع عمل الساعة ١٧',
    'أرسل التقرير خلال ثلاثة أسابيع من الاجتماع بكرا الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(s, at);
    assert.equal(dueAt, null, s);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], s);
  }
  for (const s of ['بعد ٠ أسابيع الساعة ١٧', 'بعد ٥٣ أسبوعًا الساعة ١٧',
    'بعد ثلاثة أسابيع بتاريخ ٢٠٢٧-٠١-٢١ الساعة ١٧']) assert.equal(parseDue(s, at).dueAt, null, s);
  assert.deepEqual(parseDue('أرسل التقرير بعد ثلاثة أسابيع أو بكرا الساعة ١٧', at).draft?.calendarChoices,
    ['2027-01-02', '2027-01-22']);
  assert.equal(parseDue('أرسل تقرير الأسبوع الثالث بكرا الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
});

test('explicit weekly offsets and written dates agree or need a fresh exact deadline', () => {
  const at = '2026-12-31T22:10:00Z';
  assert.equal(parseDue('أرسل التقرير بعد أسبوع بتاريخ ٢٠٢٧-٠١-٠٨ الساعة ١٧', at).dueAt, '2027-01-08T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد ثلاثة أسابيع بتاريخ ٢٠٢٧-٠١-٢٢ الساعة ١٧', at).dueAt, '2027-01-22T15:00:00.000Z');
  for (const s of [
    'أرسل التقرير بعد ثلاثة أسابيع بتاريخ ٢٠٢٧-٠١-٢١ الساعة ١٧',
    'التسليم ٢١ يناير ٢٠٢٧ يعني بعد ثلاثة أسابيع الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(s, at);
    assert.equal(dueAt, null, s);
    assert.deepEqual([draft?.day, draft?.hour, draft?.offsetConflictReview], [null, null, true], s);
  }
  const reference = parseDue('أرسل التقرير بعد ثلاثة أسابيع من الاجتماع بتاريخ ٢٠٢٧-٠١-٢٢ الساعة ١٧', at);
  assert.deepEqual([reference.dueAt, reference.draft?.day, reference.draft?.hour], [null, null, null]);
});

test('an apology introducing a corrected date does not leave the first reminder scheduled', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const s of ['التسليم بكرا الساعة ١٧، عفواً الأحد الساعة ١٦', 'التسليم بكرا الساعة ١٧ عفواً الأحد الساعة ١٦',
    'التسليم بكرا الساعة ١٧، عفوًا، الأحد الساعة ١٦']) {
    const { dueAt, draft } = parseDue(s, at);
    assert.equal(dueAt, null, s);
    assert.deepEqual(draft?.calendarChoices, ['2027-01-02', '2027-01-03'], s);
    assert.equal(draft?.hour, null, s);
  }
  const time = parseDue('التسليم بكرا الساعة ١٧، عفوًا الساعة ١٦', at);
  assert.equal(time.dueAt, null);
  assert.equal(time.draft?.hour, null);
  const weeks = parseDue('أرسل التقرير بعد أسبوعين، عفواً بعد ثلاثة أسابيع الساعة ١٧', at);
  assert.equal(weeks.dueAt, null);
  assert.deepEqual(weeks.draft?.calendarChoices, ['2027-01-15', '2027-01-22']);
  for (const s of ['عفواً أرسل التقرير بكرا الساعة ١٧', 'التسليم بكرا، عفواً على الإزعاج، الساعة ١٧']) {
    assert.equal(parseDue(s, at).dueAt, '2027-01-02T15:00:00.000Z', s);
  }
});

test('a dated delivery label immediately after an apology is a correction, not a separate clock to ignore', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const s of [
    'التسليم بكرا الساعة ١٧، عفوًا موعد التسليم الأحد الساعة ١٦',
    'التسليم بكرا الساعة ١٧، عفوًا، التسليم الأحد الساعة ١٦',
    'التسليم بكرا الساعة ١٧، عفوًا، موعد التسليم: الأحد الساعة ١٦',
    'أرسل التقرير بكرا الساعة ١٧؛ آسف آخر موعد للتسليم الأحد الساعة ١٦',
  ]) {
    const { dueAt, draft } = parseDue(s, at);
    assert.equal(dueAt, null, s);
    assert.deepEqual(draft?.calendarChoices, ['2027-01-02', '2027-01-03'], s);
    assert.equal(draft?.hour, null, s);
  }
  assert.equal(parseDue('عفوًا، موعد التسليم الأحد الساعة ١٦', at).dueAt, '2027-01-03T14:00:00.000Z');
  assert.equal(parseDue('التسليم بكرا، عفوًا على الإزعاج، الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
});

test('a calendar-day replacement does not schedule the rejected day or borrow its clock', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const wording of [
    'أرسل التقرير الأحد بدل بكرا الساعة ١٧',
    'التسليم الأحد بدلًا من بكرا الساعة ١٧',
    'أرسل التقرير ٣ يناير ٢٠٢٧ الساعة ١٦ بدل ٢ يناير ٢٠٢٧',
  ]) {
    const { dueAt, draft } = parseDue(wording, at);
    assert.equal(dueAt, null, wording);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], wording);
    assert.equal(enterDueDate(draft, '٣ يناير ٢٠٢٧ ١٦:٣٠').dueAt, '2027-01-03T14:30:00.000Z', wording);
  }
  assert.equal(parseDue('أرسل التقرير بدل الملخص بكرا الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
});

test('a replacement between written clocks cannot schedule the discarded clock', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const s of [
    'التسليم بكرا 16:00 بدل الساعة ١٧',
    'التسليم بكرا الساعة ١٦ بدل 17:00',
    'التسليم بكرا الساعة ١٦ بدلًا من الساعة ١٧',
  ]) {
    const { dueAt, draft } = parseDue(s, at);
    assert.equal(dueAt, null, s);
    assert.deepEqual([draft?.day, draft?.hour], ['2027-01-02', null], s);
    assert.equal(enterDueTime(draft, '١٦:٣٠').dueAt, '2027-01-02T14:30:00.000Z', s);
  }
  assert.equal(parseDue('أرسل التقرير بدل الملخص بكرا الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
  const zone = parseDue('التسليم بكرا 16:00 بدل الساعة ١٧ بتوقيت القاهرة', at);
  assert.equal(zone.draft?.zoneReview, true);
  assert.equal(zone.draft?.day, null);
});

test('a replacement draft explains which part of the deadline needs confirmation', () => {
  const at = '2026-12-31T22:10:00Z';
  const date = parseDue('أرسل التقرير التجريبي الخاص الأحد بدل بكرا الساعة ١٧', at);
  const clock = parseDue('التسليم بكرا 16:00 بدل الساعة ١٧', at);
  const savedDate = readDueDraft(JSON.stringify(date.draft));
  const savedClock = readDueDraft(JSON.stringify(clock.draft));
  assert.match(duePrompt(savedDate).text, /استبدال لليوم/u);
  assert.match(duePrompt(savedClock).text, /استبدال للساعة/u);
  assert.doesNotMatch(duePrompt(savedDate).text, /التجريبي الخاص/u);
  assert.deepEqual([savedDate.day, savedClock.day, savedClock.hour], [null, '2027-01-02', null]);
  assert.equal(enterDueDate(savedDate, '٣ يناير ٢٠٢٧ ١٦:٣٠').dueAt, '2027-01-03T14:30:00.000Z');
  assert.equal(enterDueTime(savedClock, '١٦:٣٠').dueAt, '2027-01-02T14:30:00.000Z');
  assert.equal(enterDueDate(savedDate, '٣ يناير ٢٠٢٧').draft.replacedDayReview, undefined);
  assert.equal(clarifyDue(savedClock, 'pm').draft.replacedClockReview, undefined);
  assert.equal(readDueDraft(JSON.stringify({ ...savedDate, day: '2027-01-03' })), null);
  assert.equal(readDueDraft(JSON.stringify({ ...savedClock, replacedClockReview: 'fake note' })), null);
  assert.equal(readDueDraft(JSON.stringify({ ...savedClock, negatedReview: true })), null);
});

test('a comma beside instead does not authorize the replaced date or time', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const [s, day] of [
    ['التسليم الأحد، بدل بكرا الساعة ١٧', null],
    ['التسليم الأحد بدل، بكرا الساعة ١٧', null],
    ['التسليم بكرا 16:00، بدل الساعة ١٧', '2027-01-02'],
    ['التسليم بكرا 16:00 بدل، الساعة ١٧', '2027-01-02'],
    ['التسليم بكرا 16:00, بدلًا من الساعة ١٧', '2027-01-02'],
    ['التسليم الأحد،بدل،بكرا الساعة ١٧', null],
  ]) {
    const { dueAt, draft } = parseDue(s, at);
    assert.equal(dueAt, null, s);
    assert.deepEqual([draft?.day, draft?.hour], [day, null], s);
  }
  assert.equal(parseDue('التسليم الأحد، بدل الملخص بكرا الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('التسليم الأحد؛ بدل الملخص بكرا الساعة ١٧', at).dueAt, '2027-01-02T15:00:00.000Z');
});

test('an apology followed by an invalid marked clock cannot reuse the original clock', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const s of [
    'التسليم بكرا ١٧:٣٠، عفوًا ١٧:٩٩',
    'التسليم بكرا الساعة ١٧، عفوًا الساعة ٢٤:٠٠',
    'التسليم بكرا الساعة ١٧، عفوًا، موعد التسليم: الساعة ٢٤:٠٠',
  ]) {
    const { dueAt, draft } = parseDue(s, at);
    assert.equal(dueAt, null, s);
    assert.deepEqual([draft?.day, draft?.hour], ['2027-01-02', null], s);
  }
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧، عفوًا على الإزعاج', at).dueAt, '2027-01-02T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧، عفوًا ١٢ صفحة', at).dueAt, '2027-01-02T15:00:00.000Z');
});

test('a date correction without a year never carries over either old deadline field', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const text of [
    'التسليم بكرا الساعة ١٧، عفوًا ١ فبراير الساعة ١٦',
    'التسليم بكرا الساعة ١٧، عفوًا ١/٢ الساعة ١٦',
    'التسليم بكرا الساعة ١٧، قصدي ١ فبراير',
    'التسليم بكرا الساعة ١٧، قصدي ١ فبراير الساعة ١٦',
  ]) {
    const { dueAt, draft } = parseDue(text, at);
    assert.equal(dueAt, null, text);
    assert.deepEqual([draft?.day, draft?.hour, draft?.yearReview], [null, null, true], text);
  }
  for (const text of [
    'أرسل التقرير بكرا الساعة ١٧، عفوًا ١/٢ التقرير',
    'أرسل التقرير بكرا الساعة ١٧، قصدي تقرير ٣١ يناير',
  ]) assert.equal(parseDue(text, at).dueAt, '2027-01-02T15:00:00.000Z', text);
});

test('impossible complete date corrections discard the first deadline clock', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const s of [
    'التسليم بكرا الساعة ١٧، عفوًا ٢٠٢٧-٠٢-٣١',
    'التسليم بكرا الساعة ١٧، قصدي ٣١ فبراير ٢٠٢٧',
    'التسليم بكرا الساعة ١٧، عفوًا ٢٩ فبراير ٢٠٢٧ الساعة ١٦',
  ]) {
    const { dueAt, draft } = parseDue(s, at);
    assert.equal(dueAt, null, s);
    assert.deepEqual([draft?.day, draft?.hour], [null, null], s);
    assert.match(duePrompt(draft).text, /التاريخ المكتوب غير صالح/u, s);
    assert.equal(readDueDraft(JSON.stringify(draft)).invalidCorrectionDateReview, true);
    assert.equal(enterDueDate(draft, '٢٨ فبراير ٢٠٢٧ ١٦:٣٠').dueAt, '2027-02-28T14:30:00.000Z');
    assert.equal(readDueDraft(JSON.stringify({ ...draft, hour: 17 })), null);
  }
  const validLeap = parseDue('التسليم بكرا الساعة ١٧، عفوًا ٢٩ فبراير ٢٠٢٨ الساعة ١٦', at);
  assert.deepEqual(validLeap.draft?.calendarChoices, ['2027-01-02', '2028-02-29']);
});

test('invalid corrected clocks explain why a clear delivery day still has no time', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const s of [
    'التسليم بكرا الساعة ١٧، عفوًا ١٧:٩٩',
    'التسليم بكرا الساعة ١٧، قصدي الساعة ٢٤:٠٠',
    'التسليم بكرا الساعة ١٧، عفوًا موعد التسليم: ١٧:٧٠',
  ]) {
    const { dueAt, draft } = parseDue(s, at);
    assert.equal(dueAt, null, s);
    const restored = readDueDraft(JSON.stringify(draft));
    assert.deepEqual([restored?.day, restored?.hour], ['2027-01-02', null], s);
    assert.match(duePrompt(restored).text, /الساعة المصححة غير صالحة/u, s);
    assert.equal(restored.invalidCorrectionClockReview, true);
    assert.equal(clarifyDue(restored, 'pm').draft.invalidCorrectionClockReview, undefined);
    assert.equal(readDueDraft(JSON.stringify({ ...restored, invalidCorrectionClockReview: 'text' })), null);
    assert.equal(readDueDraft(JSON.stringify({ ...restored, hour: 17 })), null);
    assert.equal(enterDueTime(restored, '١٦:٣٠').dueAt, '2027-01-02T14:30:00.000Z', s);
  }
  const valid = parseDue('التسليم بكرا الساعة ١٧، عفوًا الساعة ١٦', at);
  assert.doesNotMatch(duePrompt(valid.draft).text, /الساعة المصححة غير صالحة/u);
});

test('an invalid clock beside instead cannot authorize a rejected time', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const s of [
    'التسليم بكرا ١٧:٩٩ بدل الساعة ١٦',
    'التسليم بكرا ٢٤:٠٠ بدل الساعة ١٧',
    'التسليم بكرا الساعة ١٦ بدل ١٧:٩٩',
    'التسليم بكرا ١٧:٩٩، بدل الساعة ١٦',
  ]) {
    const { dueAt, draft } = parseDue(s, at);
    assert.equal(dueAt, null, s);
    assert.deepEqual([draft?.day, draft?.hour], ['2027-01-02', null], s);
    assert.equal(draft?.replacedClockReview, true, s);
  }
  for (const s of ['التسليم بكرا الساعة ١٦ بدل ١٢ صفحة', 'التسليم بكرا الساعة ١٦ بدل ما نأجل']) {
    assert.equal(parseDue(s, at).dueAt, '2027-01-02T14:00:00.000Z', s);
  }
});

test('an explicitly written clock after noon is PM without guessing a time for afternoon alone', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const s of ['التسليم بكرا الساعة ٥ بعد الظهر', 'التسليم بكرا الساعة الخامسة بعد الضهر']) {
    assert.equal(parseDue(s, at).dueAt, '2027-01-02T15:00:00.000Z', s);
  }
  const separate = parseDue('التسليم بكرا الساعة ٥\nبعد الظهر اجتماع', at);
  assert.deepEqual([separate.dueAt, separate.draft?.period], [null, null]);
  const approximate = parseDue('التسليم بكرا بعد الظهر', at);
  assert.deepEqual([approximate.dueAt, approximate.draft?.day, approximate.draft?.hour], [null, '2027-01-02', null]);
  const zone = parseDue('التسليم بكرا الساعة ٥ بعد الظهر بتوقيت القاهرة', at);
  assert.equal(zone.draft?.zoneReview, true);
  assert.equal(zone.dueAt, null);
  assert.equal(parseDue('التسليم بكرا الساعة ١٧ صباحًا', at).dueAt, null);
  assert.equal(enterDueTime(approximate.draft, 'الساعة الخامسة بعد الظهر').dueAt, '2027-01-02T15:00:00.000Z');
  const range = parseDue('التسليم بكرا من الساعة ٤ بعد الظهر للساعة ٥ بعد الظهر', at);
  assert.deepEqual([range.dueAt, range.draft?.day, range.draft?.hour], [null, '2027-01-02', null]);
});

test('explicit clocks honor colloquial morning, evening and night qualifiers', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const [s, dueAt] of [
    ['التسليم بكرا الساعة ٥ المسا', '2027-01-02T15:00:00.000Z'],
    ['التسليم بكرا الساعة ٥ العصر', '2027-01-02T15:00:00.000Z'],
    ['التسليم بكرا الساعة ٩ الصبح', '2027-01-02T07:00:00.000Z'],
    ['التسليم بكرا الساعة ٩ بالليل', '2027-01-02T19:00:00.000Z'],
    ['أرسل تقرير الصبح بكرا الساعة ١٧', '2027-01-02T15:00:00.000Z'],
  ]) assert.equal(parseDue(s, at).dueAt, dueAt, s);
  for (const s of ['التسليم بكرا المسا', 'التسليم بكرا الصبح', 'التسليم بكرا بالليل', 'التسليم بكرا الساعة ١٧ الصبح']) {
    assert.equal(parseDue(s, at).dueAt, null, s);
  }
  const separated = parseDue('التسليم بكرا الساعة ٥\nالصبح اجتماع', at);
  assert.deepEqual([separated.dueAt, separated.draft?.period], [null, null]);
  const foreign = parseDue('التسليم بكرا الساعة ٩ الصبح بتوقيت القاهرة', at);
  assert.equal(foreign.draft?.zoneReview, true);
  const missing = parseDue('التسليم بكرا بالليل', at);
  assert.equal(enterDueTime(missing.draft, '٩ بالليل').dueAt, '2027-01-02T19:00:00.000Z');
  const midnight = parseDue('التسليم بكرا الساعة ١٢ بالليل', at);
  assert.equal(midnight.dueAt, null);
  assert.equal(midnight.draft?.nightBoundary, true);
});

test('a bare numeric hour between a day and a colloquial period does not default to midnight', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const [s, dueAt] of [
    ['التسليم بكرا ٥ المسا', '2027-01-02T15:00:00.000Z'],
    ['التسليم الأحد ٩ الصبح', '2027-01-03T07:00:00.000Z'],
    ['التسليم بكرا ٩ صباحًا', '2027-01-02T07:00:00.000Z'],
    ['التسليم 2027-01-02 ٥ المسا', '2027-01-02T15:00:00.000Z'],
    ['التسليم بكرا\n٥ المسا', '2027-01-02T21:59:00.000Z'],
    ['أرسل التقرير بكرا ٥ صفحات المسا', '2027-01-02T21:59:00.000Z'],
    ['أرسل تقرير ٥ الصبح بكرا الساعة ١٧', '2027-01-02T15:00:00.000Z'],
  ]) assert.equal(parseDue(s, at).dueAt, dueAt, s);
  const midnight = parseDue('التسليم بكرا ١٢ بالليل', at);
  assert.equal(midnight.dueAt, null);
  assert.equal(midnight.draft?.nightBoundary, true);
  for (const phrase of ['التسليم بكرا ٥ المسا بتوقيت القاهرة', 'التسليم بكرا ٥ المسا UTC']) {
    const zone = parseDue(phrase, at);
    assert.equal(zone.dueAt, null);
    assert.equal(zone.draft?.zoneReview, true);
  }
  for (const phrase of [
    'التسليم بكرا ٥ الصبح أو المسا', 'التسليم بكرا ٥ المسا أو ٦ المسا',
    'التسليم بكرا ٢٩ المسا', 'التسليم قبل بكرا ٥ المسا', 'أرسل التقرير بعد الاجتماع بكرا ٥ المسا',
  ]) assert.equal(parseDue(phrase, at).dueAt, null, phrase);
  const replacement = parseDue('التسليم بكرا ٥ المسا بدل ٤ المسا', at);
  assert.equal(replacement.dueAt, null);
  assert.equal(replacement.draft?.replacedClockReview, true);
});

test('an unlabelled hour with a spoken fraction and a period stays tied to its day', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const [text, expected] of [
    ['التسليم بكرا ٥ ونص المسا', '2027-01-02T15:30:00.000Z'],
    ['التسليم الأحد ٩ إلا ربع الصبح', '2027-01-03T06:45:00.000Z'],
    ['التسليم 2027-01-02 ٥ وثلث المسا', '2027-01-02T15:20:00.000Z'],
    ['التسليم بكرا ٥ و٢٠ دقيقة المسا', '2027-01-02T15:20:00.000Z'],
    ['التسليم بكرا ٥ و٢٠ صفحة المسا', '2027-01-02T21:59:00.000Z'],
    ['التسليم بكرا ٥ ونص صفحات المسا', '2027-01-02T21:59:00.000Z'],
    ['التسليم بكرا ٥\nونص المسا', '2027-01-02T21:59:00.000Z'],
    ['التسليم بكرا ٥ ونص\nالمسا', '2027-01-02T21:59:00.000Z'],
  ]) assert.equal(parseDue(text, at).dueAt, expected, text);
  for (const text of [
    'التسليم بكرا ٥ ونص المسا أو ٦ وربع المسا',
    'التسليم بكرا ٥ ونص المسا حتى ٦ وربع المسا',
    'التسليم بكرا ٥ ونص المسا بدل ٦ وربع المسا',
    'التسليم قبل بكرا ٥ ونص المسا',
  ]) assert.equal(parseDue(text, at).dueAt, null, text);
  for (const suffix of ['بتوقيت القاهرة', 'UTC']) {
    const zone = parseDue('التسليم بكرا ٥ ونص المسا ' + suffix, at);
    assert.equal(zone.dueAt, null);
    assert.equal(zone.draft?.zoneReview, true);
  }
  const midnight = parseDue('التسليم بكرا ١٢ إلا ربع بالليل', at);
  assert.equal(midnight.dueAt, null);
  assert.equal(midnight.draft?.nightBoundary, true);
  assert.equal(midnight.draft?.minute, 45);
});

test('replacing a clock keeps its date but never selects between marked and colloquial times', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const phrase of [
    'التسليم بكرا الساعة ٥ المسا بدل ٦ المسا',
    'التسليم بكرا ٥ المسا بدل الساعة ٦ المسا',
    'التسليم بكرا الساعة ٥ ونص المسا، بدل ٦ وربع المسا',
    'التسليم بكرا ٥ ونص المسا، بدل الساعة ٦ وربع المسا',
  ]) {
    const result = parseDue(phrase, at);
    assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour, result.draft?.replacedClockReview],
      [null, '2027-01-02', null, true], phrase);
  }
  for (const phrase of [
    'التسليم بكرا الساعة ٥ ونص المسا بدل ٦ صفحات',
    'أرسل التقرير بدل الملخص بكرا ٥ ونص المسا',
  ]) assert.equal(parseDue(phrase, at).dueAt, '2027-01-02T15:30:00.000Z', phrase);
});

test('explicit spoken clock corrections do not make an earlier or later clock the default', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const phrase of [
    'التسليم بكرا الساعة ٥ المسا، عفواً ٦ وربع المسا',
    'التسليم بكرا ٥ المسا، عفواً الساعة ٦ المسا',
    'التسليم بكرا ٥ ونص المسا، عفواً ٦ ونص المسا',
    'التسليم بكرا الساعة ٥ المسا، قصدي ٦ المسا',
    'التسليم بكرا الساعة ٥ المسا، عفواً، موعد التسليم: ٦ المسا',
  ]) {
    const r = parseDue(phrase, at);
    assert.deepEqual([r.dueAt, r.draft?.day, r.draft?.hour], [null, '2027-01-02', null], phrase);
  }
  for (const phrase of [
    'التسليم بكرا الساعة ٥ المسا، عفوا ٦ صفحات',
    'التسليم بكرا الساعة ٥ المسا، عفواً ٥ المسا',
    'التسليم بكرا ٥ المسا، عفواً الساعة ١٧',
    'التسليم بكرا ٥ المسا، عفواً ٥ المسا',
  ]) assert.equal(parseDue(phrase, at).dueAt, '2027-01-02T15:00:00.000Z', phrase);
  for (const suffix of ['بتوقيت القاهرة', 'GMT']) {
    const r = parseDue('التسليم بكرا الساعة ٥ المسا، قصدي ٦ المسا ' + suffix, at);
    assert.equal(r.dueAt, null);
    assert.equal(r.draft?.zoneReview, true);
  }
});

test('written hours without a label need a day and a period on the same line', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const [phrase, expected] of [
    ['التسليم بكرا الخامسة المسا', '2027-01-02T15:00:00.000Z'],
    ['التسليم الأحد التاسعة الصبح', '2027-01-03T07:00:00.000Z'],
    ['التسليم بكرا خمسة ونص المسا', '2027-01-02T15:30:00.000Z'],
    ['التسليم بكرا الخامسة إلا ربع المسا', '2027-01-02T14:45:00.000Z'],
    ['التسليم بكرا السادسة مساءً', '2027-01-02T16:00:00.000Z'],
    ['التسليم بكرا الحادية عشرة الصبح', '2027-01-02T09:00:00.000Z'],
    ['التسليم بكرا الخامسة المسا، عفواً الساعة ١٧', '2027-01-02T15:00:00.000Z'],
    ['المطلوب خمسة صفحات بكرا', '2027-01-02T21:59:00.000Z'],
    ['أرسل التقرير بكرا الخامسة نسخة', '2027-01-02T21:59:00.000Z'],
    ['التسليم بكرا الحادية\nعشرة الصبح', '2027-01-02T21:59:00.000Z'],
  ]) assert.equal(parseDue(phrase, at).dueAt, expected, phrase);
  for (const phrase of [
    'التسليم بكرا الخامسة المسا أو السادسة المسا',
    'التسليم بكرا الخامسة المسا، عفواً السادسة المسا',
    'التسليم بكرا الخامسة المسا حتى السادسة المسا',
  ]) {
    const r = parseDue(phrase, at);
    assert.deepEqual([r.dueAt, r.draft?.day, r.draft?.hour], [null, '2027-01-02', null], phrase);
  }
  const midnight = parseDue('التسليم بكرا تناش بالليل', at);
  assert.equal(midnight.dueAt, null);
  assert.equal(midnight.draft?.nightBoundary, true);
  const foreign = parseDue('التسليم بكرا الخامسة المسا بتوقيت القاهرة', at);
  assert.equal(foreign.dueAt, null);
  assert.equal(foreign.draft?.zoneReview, true);
});

test('a colloquial period immediately before an explicit clock qualifies that clock', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const [text, expected] of [
    ['التسليم بكرا المسا الساعة ٥', '2027-01-02T15:00:00.000Z'],
    ['التسليم الأحد الصبح الساعة ٩', '2027-01-03T07:00:00.000Z'],
    ['التسليم بكرا بعد الظهر الساعة ٥ ونص', '2027-01-02T15:30:00.000Z'],
    ['التسليم بكرا المسا عند الساعة ٥', '2027-01-02T15:00:00.000Z'],
    ['التسليم بكرا المسا ٥:٣٠', '2027-01-02T15:30:00.000Z'],
    ['التسليم بكرا صباحا الساعة ٩', '2027-01-02T07:00:00.000Z'],
  ]) assert.equal(parseDue(text, at).dueAt, expected, text);
  for (const text of [
    'التسليم بكرا المسا الساعة ٩ الصبح', 'التسليم بكرا الصبح الساعة ١٨',
    'التسليم بكرا المسا\nالساعة ٥', 'أرسل تقرير الصبح بكرا الساعة ٩',
    'التسليم بكرا بالليل الساعة ١٢ صباحًا',
  ]) {
    const result = parseDue(text, at);
    assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.period], [null, '2027-01-02', null], text);
  }
  const midnight = parseDue('التسليم بكرا بالليل الساعة ١٢', at);
  assert.equal(midnight.dueAt, null);
  assert.equal(midnight.draft?.nightBoundary, true);
  assert.equal(parseDue('التسليم بكرا بالليل الساعة ١٢ صباحًا', at).draft?.nightBoundary, undefined);
  const zone = parseDue('التسليم بكرا المسا الساعة ٥ بتوقيت القاهرة', at);
  assert.equal(zone.dueAt, null);
  assert.equal(zone.draft?.zoneReview, true);
});

test('a coordinator can reply to a deadline card with the period before a clock', () => {
  const at = '2026-12-31T22:10:00Z';
  const draft = parseDue('التسليم بكرا الصبح', at).draft;
  for (const [phrase, expected] of [
    ['المسا الساعة ٥', '2027-01-02T15:00:00.000Z'],
    ['بعد الظهر الساعة ٥ ونص', '2027-01-02T15:30:00.000Z'],
    ['الصبح الساعة ٩', '2027-01-02T07:00:00.000Z'],
    ['المسا الساعة ٥ بتوقيت القدس', '2027-01-02T15:00:00.000Z'],
    ['المسا ٥:٣٠', '2027-01-02T15:30:00.000Z'],
    ['المسا الساعة ٥ المسا', '2027-01-02T15:00:00.000Z'],
    ['الساعة ٥ المسا', '2027-01-02T15:00:00.000Z'],
  ]) assert.equal(enterDueTime(draft, phrase)?.dueAt, expected, phrase);
  for (const phrase of [
    'المسا الساعة ٩ الصبح', 'الصبح ١٧:٣٠', 'المسا\nالساعة ٥',
    'المسا الساعة\n٥', 'المسا الساعة ٥ صفحات', 'المسا الساعة ٥ بتوقيت القاهرة',
    'بالليل الساعة ١٢ صباحًا',
  ]) assert.equal(enterDueTime(draft, phrase), null, phrase);
  assert.equal(deadlineReplyHasForeignZone(draft, 'المسا الساعة ٥ بتوقيت القاهرة'), true);
  assert.equal(deadlineReplyHasForeignZone(draft, 'المسا الساعة ٥ بتوقيت القدس'), false);
  const midnight = enterDueTime(draft, 'بالليل الساعة ١٢');
  assert.equal(midnight?.dueAt, null);
  assert.equal(midnight?.draft.nightBoundary, true);
  assert.equal(midnight?.draft.day, '2027-01-02');
  assert.equal(enterDueTime({ ...draft, hour: 9 }, 'المسا الساعة ٥'), null);
});

test('an exact Arabic clock can accompany a complete date in a deadline card reply', () => {
  const at = '2026-12-31T22:10:00Z';
  const empty = startDue(at).draft;
  const selected = parseDue('التسليم الأحد الصبح', at).draft;
  const snapshot = structuredClone(selected);
  for (const draft of [empty, selected, { ...selected, hour: 9, period: 'am' }]) {
    for (const [phrase, instant] of [
      ['2027-01-02 المسا الساعة ٥', '2027-01-02T15:00:00.000Z'],
      ['٢ يناير ٢٠٢٧ بعد الظهر الساعة ٥ ونص', '2027-01-02T15:30:00.000Z'],
      ['2027-01-02 الساعة ٥ المسا', '2027-01-02T15:00:00.000Z'],
      ['2027-01-02 المسا الساعة ٥ بتوقيت القدس', '2027-01-02T15:00:00.000Z'],
      ['2027-01-02 الساعة ١٧:٣٠', '2027-01-02T15:30:00.000Z'],
    ]) assert.equal(enterDueDate(draft, phrase)?.dueAt, instant, phrase);
    for (const phrase of [
      '2027-01-02 الساعة ٥', '2027-01-02 ٥ صفحات', '2027-01-02 بالليل الساعة ١٢',
      '2027-01-02 المسا الساعة ٩ الصبح', '2027-01-02\nالمسا الساعة ٥',
      '2027-01-02 المسا الساعة ٥ بتوقيت القاهرة', '2027-02-30 المسا الساعة ٥',
      '2027-01-02 المسا الساعة ٥ بتوقيت القدس بتوقيت القدس',
    ]) assert.equal(enterDueDate(draft, phrase), null, phrase);
  }
  assert.deepEqual(selected, snapshot);
  assert.equal(enterDueDate(empty, '2027-01-02')?.draft.day, '2027-01-02');
  assert.equal(deadlineReplyHasForeignZone(empty, '2027-01-02 بتوقيت القاهرة'), false);
  assert.equal(deadlineReplyHasForeignZone(selected, '2027-01-02 المسا الساعة ٥ بتوقيت القاهرة'), true);
  const overlap = enterDueDate(empty, '2025-10-26 الصبح الساعة ١ ونص');
  assert.equal(overlap?.dueAt, null);
  assert.deepEqual(overlap?.draft.alternatives, ['2025-10-25T22:30:00.000Z', '2025-10-25T23:30:00.000Z']);
  assert.equal(readDueDraft(JSON.stringify(overlap.draft))?.repeated, true);
});

test('UTC, GMT offsets and numeric offsets on deadline replies trigger a warning without saving', () => {
  const at = '2026-12-31T22:10:00Z';
  const draft = parseDue('التسليم بكرا قبل الغروب', at).draft;
  for (const phrase of [
    'المسا الساعة ٥ UTC', 'بعد الظهر الساعة ٥ ونص GMT', 'المسا الساعة ٥ +03:00',
    '2027-01-02 المسا الساعة ٥ UTC', '٢ يناير ٢٠٢٧ بعد الظهر الساعة ٥ ونص GMT+3',
    '2027-01-02 17:00GMT+3', '2027-01-02 17:00 UTC−03:30',
    '١٧:٠٠ UTC', '١٧:٠٠Z', '2027-01-02 17:00+03:00',
    'المسا الساعة ٥ بتوقيت القاهرة',
  ]) {
    assert.equal(enterDueDate(draft, phrase) ?? enterDueTime(draft, phrase), null, phrase);
    assert.equal(deadlineReplyHasForeignZone(draft, phrase), true, phrase);
  }
  for (const phrase of [
    '٥ صفحات UTC', '2027-01-02 UTC', '2027-01-02 بكره GMT', 'المسا الساعة ٢٩ GMT',
    'المسا الساعة ٥ GMT+٣١', 'المسا الساعة ٥ +٠٣:٩٠', 'المسا الساعة ٥\nUTC',
    '2027-01-02 المسا الساعة ٥ بتوقيت القدس',
  ]) assert.equal(deadlineReplyHasForeignZone(draft, phrase), false, phrase);
  assert.equal(enterDueTime(draft, 'المسا الساعة ٥ بتوقيت القدس')?.dueAt, '2027-01-02T15:00:00.000Z');
});

test('a forwarded deadline does not adopt a foreign zone after a spoken clock', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const phrase of [
    'التسليم بكرا بعد الظهر الساعة ٥ ونص GMT+3',
    'التسليم بكرا الساعة ٥ ونص المسا UTC',
    'التسليم بكرا ٥ ونص المسا GMT+3',
    'التسليم بكرا الخامسة المسا +03:00',
    'التسليم بكرا الساعة ٥ ونص المسا UTC−03:30، وباقي الملف لاحقًا',
    'التسليم بكرا ١٧:٣٠ UTC+3',
  ]) {
    const result = parseDue(phrase, at);
    assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour, result.draft?.zoneReview],
      [null, null, null, true], phrase);
  }
  for (const [phrase, expected] of [
    ['أرسل التقرير بكرا الساعة ٥ ونص المسا بتوقيت القدس', '2027-01-02T15:30:00.000Z'],
    ['أرسل ٥ صفحات UTC بكرا الساعة ١٧', '2027-01-02T15:00:00.000Z'],
    ['أرسل التقرير بكرا الساعة ٥ ونص المسا\nGMT+3', '2027-01-02T15:30:00.000Z'],
  ]) assert.equal(parseDue(phrase, at).dueAt, expected, phrase);
});

test('a forwarded deadline checks zones before a clock and on later same-hour alternatives', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const phrase of [
    'التسليم بكرا GMT+3 الساعة ٥ ونص المسا',
    'التسليم بكرا GMT+03:00 الساعة ٥ ونص المسا',
    'التسليم بكرا +03:00 الساعة ٥ ونص المسا',
    'التسليم بكرا UTC الساعة ١٧:٣٠',
    'التسليم بكرا GMT+3 عند الساعة ٥ المسا',
    'التسليم بكرا GMT+03:00 ١٧:٣٠',
    'التسليم بكرا الساعة ٥ ونص المسا، عفواً الساعة ٥ ونص المسا GMT+3',
    'التسليم بكرا الساعة ٥ ونص المسا أو الساعة ٥ ونص المسا GMT+3',
  ]) {
    const result = parseDue(phrase, at);
    assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour, result.draft?.zoneReview],
      [null, null, null, true], phrase);
  }
  for (const phrase of [
    'أرسل تقرير UTC بكرا الساعة ٥ ونص المسا',
    'التسليم بكرا UTC\nالساعة ٥ ونص المسا',
    'التسليم بكرا NOTUTC الساعة ٥ ونص المسا',
    'التسليم بكرا الساعة ٥ ونص المسا أو الساعة ٥ ونص المسا',
  ]) assert.equal(parseDue(phrase, at).dueAt, '2027-01-02T15:30:00.000Z', phrase);
});

test('a foreign zone before an exact card reply clock is reported but never applied', () => {
  const at = '2026-12-31T22:10:00Z';
  const draft = parseDue('التسليم بكرا قبل الظهر', at).draft;
  for (const phrase of [
    'GMT+3 الساعة ٥ المسا',
    'UTC الساعة ٥ المسا',
    '+03:00 المسا الساعة ٥',
    '2027-01-02 GMT+03:00 الساعة ٥ المسا',
    '٢ يناير ٢٠٢٧ UTC بعد الظهر الساعة ٥ ونص',
    'بتوقيت القاهرة المسا الساعة ٥',
    '٢ يناير ٢٠٢٧ بتوقيت القاهرة بعد الظهر الساعة ٥ ونص',
    'GMT+3 الساعة ٥ المسا بتوقيت القدس',
  ]) {
    assert.equal(enterDueDate(draft, phrase) ?? enterDueTime(draft, phrase), null, phrase);
    assert.equal(deadlineReplyHasForeignZone(draft, phrase), true, phrase);
  }
  for (const phrase of [
    'GMT+3 ٥ صفحات', 'GMT+3 الساعة ٥', 'UTC\nالمسا الساعة ٥',
    '2027-01-02 UTC', '2027-02-30 UTC الساعة ٥ المسا', 'UTC الساعة ١٨ الصبح',
    'المسا الساعة ٥ بتوقيت القدس', 'بتوقيت القدس المسا الساعة ٥',
  ]) assert.equal(deadlineReplyHasForeignZone(draft, phrase), false, phrase);
  assert.equal(enterDueTime(draft, 'المسا الساعة ٥ بتوقيت القدس')?.dueAt, '2027-01-02T15:00:00.000Z');
});

test('a foreign deadline keeps the Jerusalem prompt until an exact local clock is chosen', () => {
  const initial = parseDue('التسليم بكرا ١:٣٠ UTC', '2025-10-25T09:00:00Z').draft;
  const chosenDay = clarifyDue(initial, '2025-10-26');
  assert.equal(chosenDay.dueAt, null);
  assert.equal(chosenDay.draft.zoneReview, true);
  assert.match(duePrompt(chosenDay.draft).text, /بتوقيت القدس/u);
  const morning = clarifyDue(chosenDay.draft, 'am');
  assert.equal(morning.dueAt, null);
  assert.equal(morning.draft.zoneReview, true);
  assert.match(duePrompt(morning.draft).text, /بتوقيت القدس/u);
  assert.equal(enterDueTime(morning.draft, '١:٣٠ UTC'), null);

  const repeated = enterDueTime(morning.draft, 'الصبح الساعة ١ ونص بتوقيت القدس');
  assert.equal(repeated.dueAt, null);
  assert.equal(repeated.draft.zoneReview, undefined);
  assert.equal(repeated.draft.repeated, true);
  assert.deepEqual(repeated.draft.alternatives, ['2025-10-25T22:30:00.000Z', '2025-10-25T23:30:00.000Z']);
  const legacy = readDueDraft(JSON.stringify({ ...repeated.draft, zoneReview: true }));
  assert.deepEqual(legacy, repeated.draft);
  assert.equal(clarifyDue(legacy, 'dst1').dueAt, '2025-10-25T23:30:00.000Z');
  assert.equal(readDueDraft(JSON.stringify({ ...legacy, alternatives: [...legacy.alternatives].reverse() })), null);
});

test('an exact local reply can replace a clock-change choice without guessing an occurrence', () => {
  const spring = parseDue('التسليم اليوم الساعة ٢:٣٠ صباحًا', '2025-03-28T07:00:00Z').draft;
  const autumn = parseDue('التسليم اليوم الساعة ١:٣٠ صباحًا', '2025-10-26T09:30:00Z').draft;
  assert.match(duePrompt(spring).text, /ردّ بوقت دقيق بتوقيت القدس لليوم نفسه/u);
  assert.equal(enterDueTime(spring, '٠٤:٠٠')?.dueAt, '2025-03-28T01:00:00.000Z');
  assert.equal(enterDueTime(autumn, 'الصبح الساعة ٤ بتوقيت القدس')?.dueAt, '2025-10-26T02:00:00.000Z');
  for (const phrase of ['٤', 'الساعة ٤', '٤ صفحات', '٠٤:٠٠ بتوقيت القاهرة', 'الساعة ١٢ إلا ربع صباحًا']) {
    assert.equal(enterDueTime(autumn, phrase), null, phrase);
  }
  assert.equal(deadlineReplyHasForeignZone(autumn, '٠٤:٠٠ بتوقيت القاهرة'), true);
  const repeated = enterDueTime(autumn, 'الصبح الساعة ١ و٤٥ دقيقة');
  assert.equal(repeated?.dueAt, null);
  assert.deepEqual(repeated?.draft.alternatives, ['2025-10-25T22:45:00.000Z', '2025-10-25T23:45:00.000Z']);
  assert.equal(readDueDraft(JSON.stringify(repeated.draft))?.repeated, true);
  assert.equal(clarifyDue(repeated.draft, 'dst1').dueAt, '2025-10-25T23:45:00.000Z');
  assert.equal(enterDueTime({ ...autumn, alternatives: [...autumn.alternatives].reverse() }, '٠٤:٠٠'), null);
  assert.equal(enterDueDate(autumn, '2025-10-27'), null);
});

test('a full date and exact hour can replace a pending clock-change choice', () => {
  const autumn = parseDue('التسليم اليوم الساعة ١:٣٠ صباحًا', '2025-10-26T09:30:00Z').draft;
  const base = structuredClone(autumn);
  const date = enterDueDate(autumn, '2025-10-27 04:00');
  assert.deepEqual(date, { dueAt: '2025-10-27T02:00:00.000Z', draft: null });
  assert.equal(enterDueDate(autumn, '٢٧ أكتوبر ٢٠٢٥ الصبح الساعة ٤ بتوقيت القدس')?.dueAt, date.dueAt);
  for (const phrase of [
    '2025-10-27', '2025-10-27 الساعة ٤', '2025-10-27 ٤ صفحات',
    '2025-10-27 04:00 بتوقيت القاهرة', '2025-10-27 الساعة ١٢ إلا ربع صباحًا',
  ]) assert.equal(enterDueDate(autumn, phrase), null, phrase);
  assert.equal(deadlineReplyHasForeignZone(autumn, '2025-10-27 04:00 بتوقيت القاهرة'), true);
  assert.equal(enterDueDate({ ...autumn, alternatives: [...autumn.alternatives].reverse() }, '2025-10-27 04:00'), null);
  const gap = enterDueDate(autumn, '2025-03-28 الصبح الساعة ٢ ونص');
  assert.equal(gap?.dueAt, null);
  assert.equal(gap?.draft.day, '2025-03-28');
  assert.equal(gap?.draft.repeated, false);
  assert.deepEqual(gap?.draft.alternatives, ['2025-03-27T23:30:00.000Z', '2025-03-28T00:30:00.000Z']);
  assert.deepEqual(readDueDraft(JSON.stringify(gap.draft)), gap.draft);
  assert.deepEqual(autumn, base);
  assert.match(duePrompt(autumn).text, /تاريخًا كاملًا ووقتًا دقيقًا/u);
});

test('a midnight-choice draft accepts an exact spoken replacement on the chosen day', () => {
  const draft = parseDue('التسليم بكرا الساعة ١٢ بالليل', '2026-01-15T12:00:00Z').draft;
  assert.equal(draft.nightBoundary, true);
  assert.match(duePrompt(draft).text, /ردّ بوقت دقيق بتوقيت القدس/u);
  for (const phrase of ['٠٤:٠٠', 'الصبح الساعة ٤', '٤ فجرًا', 'الصبح الساعة ٤ بتوقيت القدس']) {
    assert.deepEqual(enterDueTime(draft, phrase), { dueAt: '2026-01-16T02:00:00.000Z', draft: null }, phrase);
  }
  assert.equal(enterDueTime(draft, 'الساعة ١٧')?.dueAt, '2026-01-16T15:00:00.000Z');
  assert.equal(enterDueTime(draft, '٠٠:٠٠')?.dueAt, '2026-01-15T22:00:00.000Z');
  for (const phrase of ['بالليل الساعة ١٢', 'الساعة ١٢', 'الساعة ٠ إلا ربع', '٤ صفحات', 'الصبح الساعة ٤ بتوقيت القاهرة']) {
    assert.equal(enterDueTime(draft, phrase), null, phrase);
  }
  assert.equal(deadlineReplyHasForeignZone(draft, 'الصبح الساعة ٤ بتوقيت القاهرة'), true);
  assert.equal(enterDueTime({ ...draft, hour: 11 }, 'الصبح الساعة ٤'), null);
  assert.equal(clarifyDue(draft, 'midEnd').dueAt, '2026-01-16T22:00:00.000Z');
  assert.equal(enterDueDate(draft, '١٧ يناير ٢٠٢٦ الصبح الساعة ٤')?.dueAt, '2026-01-17T02:00:00.000Z');
});

test('dawn, morning and evening variants qualify a neighboring clock without guessing an hour', () => {
  const at = '2026-12-31T22:10:00Z';
  for (const [phrase, expected] of [
    ['التسليم بكرا الساعة ٤ الفجر', '2027-01-02T02:00:00.000Z'],
    ['التسليم بكرا الفجر الساعة ٤', '2027-01-02T02:00:00.000Z'],
    ['التسليم بكرا ٤ الصباح', '2027-01-02T02:00:00.000Z'],
    ['التسليم بكرا الساعة ٩ بالصبح', '2027-01-02T07:00:00.000Z'],
    ['التسليم بكرا ٥ بالمسا', '2027-01-02T15:00:00.000Z'],
    ['التسليم بكرا الساعة ٥ بالمساء', '2027-01-02T15:00:00.000Z'],
    ['أرسل بكرا ٤ صفحات الفجر', '2027-01-02T21:59:00.000Z'],
  ]) assert.equal(parseDue(phrase, at).dueAt, expected, phrase);
  for (const phrase of ['التسليم بكرا الفجر', 'التسليم بكرا بالمسا', 'التسليم بكرا قبل صلاة الفجر']) {
    const result = parseDue(phrase, at);
    assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour], [null, '2027-01-02', null], phrase);
  }
  for (const phrase of ['أرسل تقرير الفجر بكرا الساعة ٤', 'التسليم بكرا بالمسا الساعة ٤ الفجر', 'التسليم بكرا الساعة ٤\nالفجر']) {
    const result = parseDue(phrase, at);
    assert.deepEqual([result.dueAt, result.draft?.period], [null, null], phrase);
  }
  const foreign = parseDue('التسليم بكرا ٤ الفجر بتوقيت القاهرة', at);
  assert.equal(foreign.dueAt, null);
  assert.equal(foreign.draft?.zoneReview, true);
  const draft = parseDue('التسليم بكرا الفجر', at).draft;
  assert.equal(enterDueTime(draft, '٤ الفجر')?.dueAt, '2027-01-02T02:00:00.000Z');
  assert.equal(enterDueTime(draft, 'بالصبح الساعة ٩')?.dueAt, '2027-01-02T07:00:00.000Z');
  assert.equal(enterDueTime(draft, '٥ بالمساء')?.dueAt, '2027-01-02T15:00:00.000Z');
});

test('a complete parenthesized offset next to a clock keeps foreign deadlines unscheduled', () => {
  const at = '2026-12-31T14:00:00Z';
  for (const phrase of [
    'أرسل التقرير بكرا الساعة ١٧:٠٠ (UTC+3)',
    'أرسل التقرير بكرا الساعة ١٧:٠٠ (+03:00)',
    'أرسل التقرير بكرا الساعة ٥ ونص المسا (GMT+3)',
    'أرسل التقرير بكرا ٥ ونص المسا ( GMT+3 )',
    'أرسل التقرير بكرا الساعة ١٧:٠٠ بتوقيت القدس (+03:00)',
    'أرسل التقرير بكرا (UTC+3) الساعة ١٧:٠٠',
  ]) {
    const r = parseDue(phrase, at);
    assert.deepEqual([r.dueAt, r.draft?.day, r.draft?.hour, r.draft?.zoneReview], [null, null, null, true], phrase);
  }
  for (const phrase of [
    'أرسل التقرير بكرا الساعة ١٧:٠٠ (PDF)',
    'أرسل التقرير بكرا الساعة ١٧:٠٠ بتوقيت القدس',
    'أرسل التقرير بكرا الساعة ١٧:٠٠\n(UTC+3)',
    'أرسل التقرير بكرا الساعة ١٧:٠٠ (مثال UTC+3)',
  ]) assert.equal(parseDue(phrase, at).dueAt, '2027-01-01T15:00:00.000Z', phrase);
  const draft = parseDue('التسليم بكرا قبل الغروب', at).draft;
  for (const phrase of [
    'الساعة ١٧:٠٠ (UTC+3)', '٥ ونص المسا (+03:00)',
    '٣ يناير ٢٠٢٧ ٥ ونص المسا (GMT+3)', '(UTC+3) الساعة ١٧:٠٠',
    'الساعة ١٧:٠٠ بتوقيت القدس (+03:00)',
  ]) {
    assert.equal(enterDueDate(draft, phrase) ?? enterDueTime(draft, phrase), null, phrase);
    assert.equal(deadlineReplyHasForeignZone(draft, phrase), true, phrase);
  }
  for (const phrase of ['الساعة ١٧:٠٠ (PDF)', 'الساعة ١٧:٠٠\n(UTC+3)', '٣ يناير ٢٠٢٧ (UTC+3)']) {
    assert.equal(deadlineReplyHasForeignZone(draft, phrase), false, phrase);
  }
});

test('a clock after an explicit lower bound is not a delivery time', () => {
  const at = '2026-12-31T14:00:00Z';
  for (const phrase of [
    'أرسل التقرير بكرا بعد الساعة ١٧', 'أرسل التقرير بكرا بعد ١٧:٠٠',
    'أرسل التقرير بكرا بعد الساعة ٥ المسا', 'أرسل التقرير بكرا بعد ٥ المسا',
    'أرسل التقرير بكرا الساعة ١٧ أو بعد الساعة ١٧',
  ]) {
    const result = parseDue(phrase, at);
    assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour, result.draft?.period],
      [null, '2027-01-01', null, null], phrase);
    assert.equal(enterDueTime(result.draft, '١٨:٣٠')?.dueAt, '2027-01-01T16:30:00.000Z');
  }
  const withoutDay = parseDue('أرسل التقرير بعد الساعة ١٧', at);
  assert.deepEqual([withoutDay.dueAt, withoutDay.draft?.day, withoutDay.draft?.hour], [null, null, null]);
  for (const [phrase, expected] of [
    ['أرسل التقرير بعد يومين الساعة ١٧', '2027-01-02T15:00:00.000Z'],
    ['أرسل التقرير بكرا الساعة ٥ بعد الظهر', '2027-01-01T15:00:00.000Z'],
    ['أرسل التقرير بكرا الساعة ١٧ كحد أقصى', '2027-01-01T15:00:00.000Z'],
    ['أرسل التقرير بكرا بعد ٥ صفحات المسا', '2027-01-01T21:59:00.000Z'],
    ['أرسل تقرير ما بعد التدقيق بكرا الساعة ١٧', '2027-01-01T15:00:00.000Z'],
  ]) assert.equal(parseDue(phrase, at).dueAt, expected, phrase);
  const foreign = parseDue('أرسل التقرير بكرا بعد الساعة ١٧ (UTC+3)', at);
  assert.equal(foreign.dueAt, null);
  assert.equal(foreign.draft?.zoneReview, true);
});

test('a strict before-clock cutoff does not become the exact delivery deadline', () => {
  const at = '2026-12-31T14:00:00Z';
  for (const phrase of [
    'التسليم بكرا قبل الساعة ١٧',
    'التسليم بكرا قبل ١٧:٠٠',
    'التسليم بكرا قبل الساعة ٥ المسا',
    'التسليم بكرا قبل ٥ المسا',
    'التسليم بكرا قبل الخامسة المسا',
  ]) {
    const result = parseDue(phrase, at);
    assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour, result.draft?.period],
      [null, '2027-01-01', null, null], phrase);
    assert.equal(enterDueTime(result.draft, '١٦:٣٠')?.dueAt, '2027-01-01T14:30:00.000Z');
  }
  const noDay = parseDue('التسليم قبل الساعة ١٧', at);
  assert.deepEqual([noDay.dueAt, noDay.draft?.day, noDay.draft?.hour], [null, null, null]);
  for (const phrase of [
    'التسليم بكرا الساعة ١٧ كحد أقصى', 'التسليم بكرا الساعة ١٧ أو قبلها', 'التسليم بكرا الساعة ٥ المسا',
  ]) assert.equal(parseDue(phrase, at).dueAt, '2027-01-01T15:00:00.000Z', phrase);
  assert.equal(parseDue('أرسل بكرا قبل ٥ صفحات المسا', at).dueAt, '2027-01-01T21:59:00.000Z');
  assert.equal(parseDue('التسليم بكرا قبل صلاة الفجر', at).draft?.hour, null);
  assert.equal(parseDue('التسليم بكرا قبل الساعة ١٧ بتوقيت القاهرة', at).draft?.zoneReview, true);
});

test('a clock bound keeps its clarification reason without saving the cutoff', () => {
  const at = '2026-12-31T14:00:00Z';
  for (const phrase of ['أرسل التقرير بكرا قبل الساعة ١٧', 'أرسل التقرير بعد الساعة ١٧']) {
    const initial = parseDue(phrase, at);
    assert.equal(initial.dueAt, null);
    assert.equal(initial.draft?.clockBoundReview, true);
    assert.match(duePrompt(initial.draft).text, /حدّ للوقت/u);
    const day = initial.draft.day ? initial : clarifyDue(initial.draft, '2027-01-01');
    const partial = clarifyDue(day.draft, 'pm');
    const reloaded = readDueDraft(JSON.stringify(partial.draft));
    assert.equal(reloaded.clockBoundReview, true);
    assert.equal(reloaded.hour, null);
    assert.match(duePrompt(reloaded).text, /حدّ للوقت/u);
    assert.equal(enterDueTime(reloaded, '١٦:٣٠')?.dueAt, '2027-01-01T14:30:00.000Z');
    assert.equal(readDueDraft(JSON.stringify({ ...reloaded, zoneReview: true })), null);
    assert.equal(readDueDraft(JSON.stringify({ ...reloaded, hour: 16 })), null);
    assert.equal(readDueDraft(JSON.stringify({ ...reloaded, clockBoundReview: 'true' })), null);
  }
  const autumn = parseDue('أرسل التقرير اليوم بعد الساعة ١', '2025-10-26T09:30:00Z').draft;
  const repeated = enterDueTime(autumn, 'الصبح الساعة ١ ونص');
  assert.equal(repeated.dueAt, null);
  assert.equal(repeated.draft.repeated, true);
  assert.equal(repeated.draft.clockBoundReview, undefined);
  assert.equal(clarifyDue(repeated.draft, 'dst1').dueAt, '2025-10-25T23:30:00.000Z');
});

test('an independent first-person availability clause cannot supply the delivery day or time', () => {
  const at = '2026-12-31T14:00:00Z';
  for (const phrase of [
    'أرسل التقرير: أنا متاح بكرا بعد الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠',
    'أرسل التقرير: بتلاقيني بكرا بعد الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠',
    'موعد التسليم السبت الساعة ١٨:٣٠؛ أنا متواجد بكرا بعد الساعة ٥ المسا',
    'أرسل التقرير: أنا متاح بكرا الساعة ١٧ بتوقيت القاهرة؛ موعد التسليم السبت الساعة ١٨:٣٠',
    'أرسل التقرير: الاجتماع بكرا بعد الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠',
  ]) assert.equal(parseDue(phrase, at).dueAt, '2027-01-02T16:30:00.000Z', phrase);
  const foreign = parseDue('أرسل التقرير: أنا متاح بكرا بعد الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠ بتوقيت القاهرة', at);
  assert.equal(foreign.dueAt, null);
  assert.equal(foreign.draft?.zoneReview, true);
  for (const phrase of [
    'أرسل التقرير بكرا بعد الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠',
    'أنا متاح بكرا بعد الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠؛ موعد التسليم الأحد الساعة ١٧',
    'أرسل التقرير بكرا بعد الساعة ١٧: أنا متاح اليوم؛ موعد التسليم السبت الساعة ١٨:٣٠',
  ]) assert.equal(parseDue(phrase, at).dueAt, null, phrase);
});

test('colloquial availability alone never sets a delivery reminder', () => {
  const at = '2026-12-31T14:00:00Z';
  const exact = 'موعد التسليم السبت الساعة ١٨:٣٠';
  for (const availability of [
    'أنا متاح بكرا الساعة ١٧',
    'أنا موجود بكرا الساعة ١٧',
    'أنا موجودة بكرا الساعة ١٧ بتوقيت القاهرة',
    'أنا متفرغ بكرا بعد الساعة ١٧',
    'أنا فاضية بكرا الساعة ٥ المسا',
  ]) {
    for (const phrase of [availability, `أرسل التقرير: ${availability}`]) {
      const result = parseDue(phrase, at);
      assert.deepEqual(result, startDue(at), phrase);
      assert.equal(enterDueTime(result.draft, '١٧:٠٠')?.dueAt ?? null, null);
      assert.equal(enterDueDate(result.draft, '2027-01-02 18:30')?.dueAt, '2027-01-02T16:30:00.000Z');
    }
    assert.equal(parseDue(`أرسل التقرير: ${availability}؛ ${exact}`, at).dueAt, '2027-01-02T16:30:00.000Z');
  }
  const foreign = parseDue(`أنا موجود بكرا الساعة ١٧؛ ${exact} بتوقيت القاهرة`, at);
  assert.deepEqual([foreign.dueAt, foreign.draft?.zoneReview], [null, true]);
  for (const phrase of [
    `أرسل التقرير بكرا الساعة ١٧: أنا موجود؛ ${exact}`,
    `أرسل التقرير: أنا موجود بكرا الساعة ١٧ وبسلم التقرير؛ ${exact}`,
    `أنا موجود بكرا الساعة ١٧؛ موعد التسليم بكرا الساعة ١٩؛ ${exact}`,
  ]) {
    const result = parseDue(phrase, at);
    assert.deepEqual([result.dueAt, result.draft?.deliveryConflictReview], [null, true], phrase);
  }
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧', at).dueAt, '2027-01-01T15:00:00.000Z');
});

test('punctuation between a neutral request and availability cannot create a deadline', () => {
  const at = '2026-12-31T14:00:00Z';
  const availability = 'أنا موجود بكرا الساعة ١٧:٣٠ بتوقيت القاهرة';
  const deadline = 'موعد التسليم السبت الساعة ١٨:٣٠';
  for (const separator of ['، ', ', ', '؛ ', '; ', '\n']) {
    const request = 'أرسل التقرير' + separator + availability;
    assert.deepEqual(parseDue(request, at), startDue(at), request);
    assert.equal(parseDue(request + separator + deadline, at).dueAt, '2027-01-02T16:30:00.000Z', request);
    const foreign = parseDue(request + separator + deadline + ' بتوقيت القاهرة', at);
    assert.deepEqual([foreign.dueAt, foreign.draft?.zoneReview], [null, true], request);
  }
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧؛ أنا موجود السبت الساعة ١٨:٣٠', at).dueAt,
    '2027-01-01T15:00:00.000Z');
  const competing = parseDue('أرسل التقرير بكرا الساعة ١٧؛ أنا موجود السبت؛ موعد التسليم السبت الساعة ١٨:٣٠', at);
  assert.deepEqual([competing.dueAt, competing.draft?.deliveryConflictReview], [null, true]);
});

test('tonight offered as an alternative never silently becomes tomorrow at New Year', () => {
  const at = '2026-12-31T10:00:00Z';
  for (const text of [
    'ابعث التقرير الليلة أو بكرا الساعة ٢٠:٠٠',
    'ابعث التقرير بكرا أو الليلة الساعة ٨ مساءً',
    'التسليم الليلة أو غداً الساعة ٢٠:٠٠',
    'أرسل التقرير هالليلة الساعة ٢٠:٠٠ أو بكرا الساعة ١٧',
  ]) {
    const result = parseDue(text, at);
    assert.equal(result.dueAt, null, text);
    assert.deepEqual(result.draft, { page: '2026-12-31', day: null, hour: null, minute: 0,
      period: null, deliveryConflictReview: true }, text);
  }
  const dawn = parseDue('ابعث التقرير الليلة الساعة ٢ صباحاً', at);
  assert.equal(dawn.dueAt, null);
  assert.equal(dawn.draft.day, null, 'the night may cross midnight');
  for (const text of ['أرسل التقرير بكرا الساعة ٢٠:٠٠',
    'أرسل تقرير الليلة أو التقرير الشهري بكرا الساعة ٢٠:٠٠',
    'أرسل التقرير الليلي أو التقرير الشهري بكرا الساعة ٢٠:٠٠']) {
    assert.equal(parseDue(text, at).dueAt, '2027-01-01T18:00:00.000Z', text);
  }
});

test('date introducers after tonight do not silently settle a competing deadline', () => {
  const at = '2026-12-31T10:00:00Z';
  for (const option of [
    'مساء غداً الساعة ٨ مساءً',
    'صباح بكرا الساعة ٨',
    'يوم بكرا الساعة ٢٠:٠٠',
    'في ٢٠٢٧-٠١-٠١ الساعة ٢٠:٠٠',
    'بتاريخ ٢٠٢٧-٠١-٠١ الساعة ٢٠:٠٠',
  ]) {
    const { dueAt, draft } = parseDue('أرسل التقرير الليلة أو ' + option, at);
    assert.equal(dueAt, null, option);
    assert.deepEqual(draft, { page: '2026-12-31', day: null, hour: null, minute: 0,
      period: null, deliveryConflictReview: true }, option);
  }
  for (const text of [
    'أرسل التقرير مساء غداً الساعة ٨ مساءً',
    'أرسل تقرير الليلة أو تقرير يوم التدريب بكرا الساعة ٢٠:٠٠',
    'أرسل التقرير مساء غداً الساعة ٨ مساءً؛ المدرب موجود الليلة',
  ]) assert.equal(parseDue(text, at).dueAt, '2027-01-01T18:00:00.000Z', text);
});

test('separate competing delivery clauses require a fresh date and time', () => {
  const at = '2026-12-31T14:00:00Z';
  for (const phrase of [
    'أرسل التقرير بكرا الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠',
    'موعد التسليم بكرا الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠',
    'أرسل التقرير بكرا بعد الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠',
    'موعد التسليم بكرا الساعة ١٧\nموعد التسليم بكرا الساعة ١٨',
    'أرسل التقرير بكرا الساعة ١٧؛ موعد التسليم بكرا',
    'أنا متاح اليوم الساعة ١٦؛ موعد التسليم بكرا الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠',
  ]) {
    const result = parseDue(phrase, at);
    assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour], [null, null, null], phrase);
    assert.equal(enterDueTime(result.draft, '١٦:٣٠')?.dueAt ?? null, null, phrase);
    assert.equal(enterDueDate(result.draft, '2027-01-02 18:30')?.dueAt, '2027-01-02T16:30:00.000Z', phrase);
  }
  for (const phrase of [
    'أرسل التقرير بكرا الساعة ١٧؛ موعد التسليم بكرا الساعة ١٧',
    'أرسل التقرير بكرا الساعة ٥ المسا؛ موعد التسليم الجمعة الساعة ١٧',
  ]) assert.equal(parseDue(phrase, at).dueAt, '2027-01-01T15:00:00.000Z', phrase);
  assert.equal(parseDue('أرسل التقرير ٥؛ موعد التسليم السبت الساعة ١٨:٣٠', at).dueAt, '2027-01-02T16:30:00.000Z');
  const foreign = parseDue('أرسل التقرير بكرا الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠ بتوقيت القاهرة', at);
  assert.deepEqual([foreign.dueAt, foreign.draft?.day, foreign.draft?.zoneReview], [null, null, true]);
});

test('a promise embedded in availability competes with an independently labeled delivery deadline', () => {
  const at = '2026-12-31T14:00:00Z';
  const label = 'موعد التسليم السبت الساعة ١٨:٣٠';
  for (const separator of ['، ', '؛ ', '\n']) {
    for (const promise of ['وبسلم التقرير', 'ورح ارفع التقرير']) {
      const request = `أرسل التقرير${separator}أنا موجود بكرا الساعة ١٧ ${promise}${separator}${label}`;
      const result = parseDue(request, at);
      assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour, result.draft?.deliveryConflictReview],
        [null, null, null, true], request);
      const restored = readDueDraft(JSON.stringify(result.draft));
      assert.match(duePrompt(restored).text, /ورد أكثر من موعد للتسليم/u);
      assert.equal(enterDueTime(restored, '١٨:٣٠')?.dueAt ?? null, null);
      assert.equal(enterDueDate(restored, '2027-01-02 18:30')?.dueAt, '2027-01-02T16:30:00.000Z');
    }
  }
  assert.equal(parseDue('أرسل التقرير؛ أنا موجود بكرا الساعة ١٧ وبسلم التقرير؛ موعد التسليم الجمعة الساعة ١٧', at).dueAt,
    '2027-01-01T15:00:00.000Z');
  assert.equal(parseDue(`أرسل التقرير؛ أنا موجود بكرا الساعة ١٧؛ ${label}`, at).dueAt, '2027-01-02T16:30:00.000Z');
  const foreign = parseDue(`أرسل التقرير؛ أنا موجود بكرا الساعة ١٧ وبسلم التقرير؛ ${label} بتوقيت القاهرة`, at);
  assert.deepEqual([foreign.dueAt, foreign.draft?.zoneReview], [null, true]);
});

test('the delivery deadline conflict reason survives reload until a new day is chosen', () => {
  const at = '2026-12-31T14:00:00Z';
  const result = parseDue('أرسل التقرير بكرا الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠', at);
  const reloaded = readDueDraft(JSON.stringify(result.draft));
  assert.equal(reloaded?.deliveryConflictReview, true);
  assert.match(duePrompt(reloaded).text, /ورد أكثر من موعد للتسليم/u);
  const moved = clarifyDue(reloaded, 'w2027-01-07');
  assert.match(duePrompt(moved.draft).text, /ورد أكثر من موعد للتسليم/u);
  for (const invalid of [{ deliveryConflictReview: false }, { zoneReview: true }, { rangeReview: true },
    { day: '2027-01-02' }, { hour: 18 }, { calendarChoices: ['2027-01-01', '2027-01-02'] }]) {
    assert.equal(readDueDraft(JSON.stringify({ ...reloaded, ...invalid })), null);
  }
  for (const chosen of [enterDueDate(reloaded, '2027-01-02'), clarifyDue(reloaded, '2027-01-02')]) {
    assert.equal(chosen.dueAt, null);
    assert.equal(chosen.draft.deliveryConflictReview, undefined);
    assert.equal(chosen.draft.hour, null);
    assert.equal(enterDueTime(chosen.draft, '١٨:٣٠').dueAt, '2027-01-02T16:30:00.000Z');
  }
  assert.equal(enterDueDate(reloaded, '2027-01-02 18:30').dueAt, '2027-01-02T16:30:00.000Z');
  assert.deepEqual(readDueDraft(JSON.stringify(startDue(at).draft)), startDue(at).draft);
});

test('a comma before an independent delivery label also holds conflicting deadlines', () => {
  const at = '2026-12-31T14:00:00Z';
  for (const separator of ['، ', ', ', '،']) {
    for (const first of ['أرسل التقرير بكرا الساعة ١٧', 'موعد التسليم بكرا الساعة ١٧']) {
      const result = parseDue(first + separator + 'موعد التسليم السبت الساعة ١٨:٣٠', at);
      assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour, result.draft?.deliveryConflictReview],
        [null, null, null, true]);
    }
  }
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ٥ المسا، موعد التسليم الجمعة الساعة ١٧', at).dueAt,
    '2027-01-01T15:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير، موعد التسليم السبت الساعة ١٨:٣٠', at).dueAt, '2027-01-02T16:30:00.000Z');
  assert.equal(parseDue('الاجتماع بكرا الساعة ١٧ بتوقيت القاهرة، موعد التسليم السبت الساعة ١٨:٣٠', at).dueAt,
    '2027-01-02T16:30:00.000Z');
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧، موعد التسليم السبت الساعة ١٨:٣٠ بتوقيت القاهرة', at).draft?.zoneReview, true);
  for (const phrase of [
    'أرسل التقرير بكرا الساعة ١٧، قصدي السبت الساعة ١٨:٣٠',
    'أرسل التقرير بكرا الساعة ١٧ (عنوان النموذج، موعد التسليم السبت الساعة ١٨:٣٠)',
  ]) assert.equal(parseDue(phrase, at).draft?.deliveryConflictReview, undefined, phrase);
});

test('missing-date hints recognize valid standalone numeric and spoken local clocks', () => {
  for (const reply of ['١٨:٣٠', '8:03', '١٨:٣٠ بتوقيت القدس', '٠٠:٠٠',
    'الساعة خمسة ونص المسا', 'الصبح الساعة ٨', 'الساعة ٥', 'خمسة ونص المسا بتوقيت القدس']) {
    assert.equal(deadlineReplyClockOnly(reply), true, reply);
  }
  for (const reply of ['٢٤:٠٠', '١٨:٩٩', '١٨:٣٠ بتوقيت القاهرة', '18:30 GMT+2',
    'تمام، الساعة ١٨:٣٠', '2027-01-02 18:30', '١٨:٣٠ أو ١٩:٠٠', '١٨:٣٠\nبكرا', '18\n:30', '17', 'خمسة ونص', 'الساعة ٢٤',
    'الساعة ٥ ونص بتوقيت القاهرة', 'الصبح الساعة ٥ المسا', 'الساعة ٥ أو ٦', 'بكرا الساعة ٥ ونص',
    'تمام، الساعة خمسة ونص المسا', 'الساعة خمسة ونص\nالمسا', 'خمسة ونص صفحة']) {
    assert.equal(deadlineReplyClockOnly(reply), false, reply);
  }
});

test('availability after a labeled delivery cannot supply its day or clock', () => {
  const at = '2026-12-31T14:00:00Z';
  for (const separator of [': ', '، ', '؛ ', '\n']) {
    const parse = timing => parseDue('أرسل التقرير' + separator + 'موعد التسليم ' + timing +
      '؛ أنا موجود بكرا الساعة ١٧ بتوقيت القاهرة', at);
    assert.equal(parse('السبت الساعة ١٨:٣٠').dueAt, '2027-01-02T16:30:00.000Z', separator);
    const clockOnly = parse('الساعة ١٨:٣٠');
    assert.deepEqual([clockOnly.dueAt, clockOnly.draft?.day, clockOnly.draft?.hour, clockOnly.draft?.minute],
      [null, null, 18, 30], separator);
    const dayOnly = parse('السبت');
    assert.deepEqual([dayOnly.dueAt, dayOnly.draft?.day, dayOnly.draft?.hour], [null, '2027-01-02', null], separator);
    const foreign = parse('السبت الساعة ١٨:٣٠ بتوقيت القاهرة');
    assert.deepEqual([foreign.dueAt, foreign.draft?.zoneReview], [null, true], separator);
  }
  const competing = parseDue('أرسل التقرير بكرا الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠؛ أنا موجود اليوم الساعة ١٦', at);
  assert.deepEqual([competing.dueAt, competing.draft?.deliveryConflictReview], [null, true]);
});

test('a later meeting or lecture cannot determine a separately labeled delivery deadline', () => {
  const at = '2026-12-31T14:00:00Z';
  for (const event of ['الاجتماع بكرا الساعة ١٧ بتوقيت القاهرة', 'عندي محاضرة بكرا الساعة ١٧']) {
    for (const start of ['أرسل التقرير: ', 'أرسل التقرير، ', 'أرسل التقرير؛ ', 'أرسل التقرير\n']) {
      const parse = timing => parseDue(start + 'موعد التسليم ' + timing + '؛ ' + event, at);
      assert.equal(parse('السبت الساعة ١٨:٣٠').dueAt, '2027-01-02T16:30:00.000Z');
      const day = parse('السبت');
      assert.deepEqual([day.dueAt, day.draft?.day, day.draft?.hour], [null, '2027-01-02', null]);
      const clock = parse('الساعة ١٨:٣٠');
      assert.deepEqual([clock.dueAt, clock.draft?.day, clock.draft?.hour], [null, null, 18]);
      const foreign = parse('السبت الساعة ١٨:٣٠ بتوقيت القاهرة');
      assert.deepEqual([foreign.dueAt, foreign.draft?.zoneReview], [null, true]);
    }
  }
  const competing = parseDue('أرسل التقرير؛ موعد التسليم السبت الساعة ١٨:٣٠؛ موعد التسليم الأحد الساعة ١٧؛ الاجتماع بكرا الساعة ١٧', at);
  assert.deepEqual([competing.dueAt, competing.draft?.deliveryConflictReview], [null, true]);
});

test('all trailing context clauses must be independent before isolating a delivery deadline', () => {
  const at = '2026-12-31T14:00:00Z';
  const availability = 'أنا موجودة بكرا الساعة ١٧ بتوقيت القاهرة';
  const meeting = 'الاجتماع الأحد الساعة ١٦';
  const lecture = 'عندي محاضرة الاثنين الساعة ١٠';
  for (const context of [[availability, meeting], [meeting, availability, lecture]]) {
    const parse = timing => parseDue('أرسل التقرير: موعد التسليم ' + timing + '؛ ' + context.join('؛ '), at);
    assert.equal(parse('السبت الساعة ١٨:٣٠').dueAt, '2027-01-02T16:30:00.000Z');
    const day = parse('السبت');
    assert.deepEqual([day.dueAt, day.draft?.day, day.draft?.hour], [null, '2027-01-02', null]);
    const clock = parse('الساعة ١٨:٣٠');
    assert.deepEqual([clock.dueAt, clock.draft?.day, clock.draft?.hour], [null, null, 18]);
    const foreign = parse('السبت الساعة ١٨:٣٠ بتوقيت القاهرة');
    assert.deepEqual([foreign.dueAt, foreign.draft?.zoneReview], [null, true]);
  }
  const competing = parseDue('أرسل التقرير؛ موعد التسليم السبت الساعة ١٨:٣٠؛ الاجتماع الأحد الساعة ١٦؛ موعد التسليم الاثنين الساعة ١٧', at);
  assert.deepEqual([competing.dueAt, competing.draft?.deliveryConflictReview], [null, true]);
});

test('a promise after the labeled deadline cannot lend its availability date or clock', () => {
  const at = '2026-12-31T14:00:00Z';
  for (const separator of [': ', '، ', '؛ ', '\n']) {
    for (const context of ['أنا موجود بكرا الساعة ١٦ وبسلم التقرير',
      'الاجتماع الأحد الساعة ١٠؛ أنا فاضية بكرا الساعة ٥ المسا ورح أرفع التقرير']) {
      const parse = timing => parseDue('أرسل التقرير' + separator + 'موعد التسليم ' + timing + '؛ ' + context, at);
      for (const timing of ['السبت الساعة ١٨:٣٠', 'السبت', 'الساعة ١٨:٣٠']) {
        const result = parse(timing);
        assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour, result.draft?.deliveryConflictReview],
          [null, null, null, true], separator + context + timing);
        assert.equal(enterDueTime(result.draft, '١٨:٣٠')?.dueAt ?? null, null);
        assert.equal(enterDueDate(result.draft, '2027-01-02 18:30')?.dueAt, '2027-01-02T16:30:00.000Z');
      }
      const foreign = parse('السبت الساعة ١٨:٣٠ بتوقيت القاهرة');
      assert.deepEqual([foreign.dueAt, foreign.draft?.zoneReview], [null, true]);
    }
  }
  assert.equal(parseDue('أرسل التقرير: موعد التسليم السبت الساعة ١٨:٣٠؛ أنا موجود بكرا الساعة ١٦', at).dueAt,
    '2027-01-02T16:30:00.000Z');
});

test('repeated labeled delivery deadlines agree across intervening independent context', () => {
  const at = '2026-12-31T14:00:00Z';
  const intro = 'أرسل التقرير: موعد التسليم السبت الساعة ١٨:٣٠؛ الاجتماع بكرا الساعة ١٦ بتوقيت القاهرة؛ ';
  assert.equal(parseDue(intro + 'موعد التسليم السبت الساعة ١٨:٣٠', at).dueAt, '2027-01-02T16:30:00.000Z');
  assert.equal(parseDue(intro + 'أنا موجود بكرا الساعة ١٧؛ موعد التسليم السبت الساعة ٦ ونص المسا', at).dueAt,
    '2027-01-02T16:30:00.000Z');
  for (const alternate of ['موعد التسليم الأحد الساعة ١٨:٣٠', 'موعد التسليم السبت الساعة ١٧', 'موعد التسليم السبت']) {
    const result = parseDue(intro + alternate, at);
    assert.deepEqual([result.dueAt, result.draft?.day, result.draft?.hour, result.draft?.deliveryConflictReview],
      [null, null, null, true], alternate);
  }
  const foreign = parseDue(intro + 'موعد التسليم السبت الساعة ١٨:٣٠ بتوقيت القاهرة', at);
  assert.deepEqual([foreign.dueAt, foreign.draft?.zoneReview], [null, true]);
  const correction = parseDue(intro + 'موعد التسليم السبت الساعة ١٨:٣٠؛ قصدي الأحد الساعة ١٧', at);
  assert.notEqual(correction.dueAt, '2027-01-02T16:30:00.000Z');
});


test('compound written subtraction preserves the hour boundary, period and alternative choices', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const [tail,minute] of [
    ['إلا دقيقة واحدة','59'], ['إلا دقيقتين','58'], ['إلا إحدى عشرة دقيقة','49'],
    ['إلا عشرين دقيقة','40'], ['إلا خمس وعشرين دقيقة','35'], ['إلا تسع وخمسين دقيقة','01'],
  ]) {
    assert.equal(parseDue('التسليم بكرا الساعة ١٧ '+tail,anchor).dueAt,'2027-01-01T14:'+minute+':00.000Z',tail);
    assert.equal(parseDue('التسليم بكرا ١٧ '+tail,anchor).dueAt,'2027-01-01T14:'+minute+':00.000Z',tail);
  }
  const day=clarifyDue(startDue(anchor).draft,'2027-01-01').draft;
  assert.equal(enterDueTime(day,'٥ إلا عشرين دقيقة مساء').dueAt,'2027-01-01T14:40:00.000Z');
  const pending=parseDue('التسليم بكرا الساعة ٥ إلا خمس وعشرين دقيقة',anchor);
  assert.equal(pending.dueAt,null);
  assert.equal(clarifyDue(pending.draft,'pm').dueAt,'2027-01-01T14:35:00.000Z');
  assert.equal(parseDue('التسليم بكرا ٠٠ إلا دقيقتين',anchor).dueAt,'2026-12-31T21:58:00.000Z');
  for (const tail of ['إلا ستين دقيقة','إلا واحد وستين دقيقة']) {
    const bad=parseDue('التسليم بكرا الساعة ١٧ '+tail,anchor);
    assert.equal(bad.dueAt,null,tail);
    assert.equal(bad.draft?.hour,null,tail);
    assert.equal(enterDueTime(day,'١٧ '+tail),null,tail);
  }
  for (const tail of ['إلا خمس وعشرين صفحة','، إلا إذا اتصلت']) {
    assert.equal(parseDue('التسليم بكرا الساعة ١٧ '+tail,anchor).dueAt,'2027-01-01T15:00:00.000Z',tail);
  }
  for (const ending of ['أو ١٨ إلا دقيقتين','أو الساعة ١٨:٠٠','بدل ١٨ إلا خمس وعشرين دقيقة']) {
    const alternative=parseDue('التسليم بكرا ١٧ إلا خمس وعشرين دقيقة '+ending,anchor);
    assert.equal(alternative.dueAt,null,ending);
    assert.equal(alternative.draft?.hour,null,ending);
  }
});


test('unmarked date-adjacent 24-hour clocks require an explicit minute unit', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const [clock,expected] of [
    ['١٧ وخمس وعشرين دقيقة','2027-01-01T15:25:00.000Z'],
    ['١٧ و٢٥ دقيقة','2027-01-01T15:25:00.000Z'],
    ['١٧ ودقيقتين','2027-01-01T15:02:00.000Z'],
    ['٠٠ ودقيقة','2026-12-31T22:01:00.000Z'],
    ['٢٣ وتسع وخمسين دقيقة','2027-01-01T21:59:00.000Z'],
  ]) {
    for (const date of ['بكرا','٢٠٢٧-٠١-٠١']) {
      assert.equal(parseDue('التسليم '+date+' '+clock,anchor).dueAt,expected,clock);
    }
  }
  for (const suffix of ['وخمس وعشرين صفحة','و٢٥ صفحة','و٢٥']) {
    assert.equal(parseDue('التسليم بكرا ١٧ '+suffix,anchor).dueAt,'2027-01-01T21:59:00.000Z',suffix);
  }
  for (const suffix of ['وستين دقيقة','و٦٠ دقيقة','وواحد وستين دقيقة']) {
    const bad=parseDue('التسليم بكرا ١٧ '+suffix,anchor);
    assert.equal(bad.dueAt,null,suffix);
    assert.equal(bad.draft?.day,'2027-01-01',suffix);
    assert.equal(bad.draft?.hour,null,suffix);
  }
  assert.equal(parseDue('التسليم بكرا ١٧ وخمس وعشرين دقيقة بتوقيت دبي',anchor).draft?.zoneReview,true);
  for (const [first,ending] of [
    ['١٧ وخمس وعشرين دقيقة','أو ١٨ ودقيقتين'],
    ['١٧ وخمس وعشرين دقيقة','أو ١٨ إلا دقيقتين'],
    ['١٧ إلا دقيقتين','أو ١٨ وخمس وعشرين دقيقة'],
    ['١٧ وخمس وعشرين دقيقة','أو الساعة ١٨:٠٠'],
    ['١٧ وخمس وعشرين دقيقة','أو بكرا ١٨ و٣٠ دقيقة'],
  ]) {
    const choice=parseDue('التسليم بكرا '+first+' '+ending,anchor);
    assert.equal(choice.dueAt,null,first+' '+ending);
    assert.equal(choice.draft?.hour,null,ending);
  }
});


test('a marked first clock cannot hide an unmarked explicit-minute alternative', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const phrase of [
    'الساعة ١٧ وخمس وعشرين دقيقة أو ١٨ ودقيقتين',
    '١٧:٢٥ أو ١٨ ودقيقتين',
    'الساعة ١٧:٢٥ أو ١٨ إلا دقيقتين',
    'الساعة ٥ وخمس وعشرين دقيقة مساء أو ١٨ ودقيقتين',
    '١٧:٢٥ أو ١٨ و٢٥ دقيقة',
    '١٧:٢٥ أو ١٨ ودقيقتين بتوقيت القدس',
    '١٧:٢٥ / ١٨ إلا خمس وعشرين دقيقة',
    '١٧:٢٥ بدل ١٨ ودقيقتين',
  ]) {
    const result=parseDue('أرسل التقرير بكرا '+phrase,anchor);
    assert.equal(result.dueAt,null,phrase);
    assert.equal(result.draft?.day,'2027-01-01',phrase);
    assert.equal(result.draft?.hour,null,phrase);
    assert.equal(enterDueTime(result.draft,'١٨:٠٢').dueAt,'2027-01-01T16:02:00.000Z',phrase);
  }
  for (const suffix of ['أو ١٨ و٣٠ صفحة','أو ١٨ و٢٥','أو ١٨ إلا خمس صفحات']) {
    assert.equal(parseDue('التسليم بكرا الساعة ١٧:٢٥ '+suffix,anchor).dueAt,'2027-01-01T15:25:00.000Z',suffix);
  }
  const foreign=parseDue('التسليم بكرا الساعة ١٧:٢٥ أو ١٨ ودقيقتين بتوقيت دبي',anchor);
  assert.equal(foreign.dueAt,null);
  assert.equal(foreign.draft?.zoneReview,true);
});


test('unmarked twelve-hour clocks with explicit minutes wait for a period instead of defaulting to end of day', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const [clock,am,pm] of [
    ['٥ وخمس دقائق','2027-01-01T03:05:00.000Z','2027-01-01T15:05:00.000Z'],
    ['خمسة وخمس دقائق','2027-01-01T03:05:00.000Z','2027-01-01T15:05:00.000Z'],
    ['٥ إلا دقيقتين','2027-01-01T02:58:00.000Z','2027-01-01T14:58:00.000Z'],
    ['١٢ ودقيقتين','2026-12-31T22:02:00.000Z','2027-01-01T10:02:00.000Z'],
  ]) {
    const result=parseDue('التسليم بكرا '+clock,anchor);
    assert.equal(result.dueAt,null,clock);
    assert.equal(result.draft?.day,'2027-01-01',clock);
    assert.equal(clarifyDue(result.draft,'am').dueAt,am,clock);
    assert.equal(clarifyDue(result.draft,'pm').dueAt,pm,clock);
  }
  assert.equal(parseDue('التسليم بكرا خمسة وخمس دقائق مساء',anchor).dueAt,'2027-01-01T15:05:00.000Z');
  for (const clock of ['٥ و٢٥ صفحة','خمسة وخمس صفحات','٥ و٢٥']) {
    assert.equal(parseDue('التسليم بكرا '+clock,anchor).dueAt,'2027-01-01T21:59:00.000Z',clock);
  }
  const invalid=parseDue('التسليم بكرا خمسة وستين دقيقة',anchor);
  assert.equal(invalid.dueAt,null);
  assert.equal(invalid.draft?.hour,null);
  for (const clock of [
    '١٧ وخمس وعشرين دقيقة أو ٥ وخمس دقائق',
    'الساعة ١٧:٢٥ أو خمسة وخمس دقائق',
    'خمسة وخمس دقائق أو ١٧ وخمس وعشرين دقيقة',
    'خمسة إلا دقيقتين أو الساعة ١٨:٠٠',
  ]) {
    const choice=parseDue('التسليم بكرا '+clock,anchor);
    assert.equal(choice.dueAt,null,clock);
    assert.equal(choice.draft?.hour,null,clock);
  }
  const foreign=parseDue('التسليم بكرا خمسة وخمس دقائق بتوقيت دبي',anchor);
  assert.equal(foreign.dueAt,null);
  assert.equal(foreign.draft?.zoneReview,true);
});


test('unmarked explicit-minute bounds and approximate clocks retain the date but need an exact time', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const date of ['بكرا','٢٠٢٧-٠١-٠١']) {
    for (const clause of ['قبل ١٧ وخمس دقائق','بعد ١٧ ودقيقتين','قبل خمسة إلا دقيقتين','بعد ١٧ و٢٥ دقيقة']) {
      const result=parseDue('التسليم '+date+' '+clause,anchor);
      assert.equal(result.dueAt,null,clause);
      assert.equal(result.draft?.day,'2027-01-01',clause);
      assert.equal(result.draft?.hour,null,clause);
      assert.equal(result.draft?.clockBoundReview,true,clause);
      assert.equal(enterDueTime(result.draft,'١٦:٥٥').dueAt,'2027-01-01T14:55:00.000Z');
    }
    for (const clause of ['حوالي ١٧ وخمس دقائق','تقريباً ١٧ وخمس دقائق','قرابة خمسة ودقيقتين','١٧ وخمس دقائق تقريباً']) {
      const result=parseDue('التسليم '+date+' '+clause,anchor);
      assert.equal(result.dueAt,null,clause);
      assert.equal(result.draft?.day,'2027-01-01',clause);
      assert.equal(result.draft?.hour,null,clause);
    }
  }
  for (const clause of ['حوالي ١٧ صفحة','حوالي ١٧ وخمس صفحات','قبل ١٧ وخمس صفحات']) {
    assert.equal(parseDue('التسليم بكرا '+clause,anchor).dueAt,'2027-01-01T21:59:00.000Z',clause);
  }
  assert.equal(parseDue('التسليم بكرا ١٧ وخمس دقائق',anchor).dueAt,'2027-01-01T15:05:00.000Z');
});


test('explicit written-minute delivery windows keep the known day and ask for one exact clock', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const range of [
    'بين ١٧ وخمس دقائق و١٨ ودقيقتين',
    'من ١٧ وخمس دقائق إلى ١٨ ودقيقتين',
    'بين الساعة ١٧ وخمس دقائق والساعة ١٨ ودقيقتين',
    'بين 17:05 و١٨ ودقيقتين',
    'من الساعة ١٧ إلا دقيقتين إلى 18:02',
    '١٧ وخمس دقائق لحد ١٨ ودقيقتين',
    'الساعة خمسة وخمس دقائق مساء إلى ١٨ ودقيقتين',
  ]) {
    const result=parseDue('أرسل التقرير بكرا '+range,anchor);
    assert.equal(result.dueAt,null,range);
    assert.equal(result.draft?.day,'2027-01-01',range);
    assert.equal(result.draft?.hour,null,range);
    assert.equal(result.draft?.clockRangeReview,true,range);
    assert.equal(deadlineReplyRange(range),'clock',range);
    assert.equal(enterDueTime(result.draft,'١٨:٠٢').dueAt,'2027-01-01T16:02:00.000Z');
  }
  for (const wording of ['بين ١٧ وخمس صفحات و١٨ وصفحتين','من ١٧ وخمس دقائق إلى ١٨ صفحة','١٧ وخمس دقائق أو ١٨ ودقيقتين']) {
    assert.equal(deadlineReplyRange(wording),null,wording);
  }
  assert.equal(parseDue('أرسل التقرير بكرا ١٧ وخمس دقائق',anchor).dueAt,'2027-01-01T15:05:00.000Z');
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧:٠٠ بعد قراءة ٤ إلى ٥ صفحات',anchor).dueAt,'2027-01-01T15:00:00.000Z');
});


test('a separate later meeting cannot replace a date-adjacent written delivery clock', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const context of ['وبعدها اجتماع الساعة ١٨','ثم لقاء الساعة ١٨','اجتماع الساعة ١٨','وبعدها اجتماع الساعة ١٨ بتوقيت دبي']) {
    const text='أرسل التقرير بكرا ١٧ وخمس دقائق، '+context;
    assert.equal(parseDue(text,anchor).dueAt,'2027-01-01T15:05:00.000Z',text);
  }
  const pending=parseDue('أرسل التقرير بكرا خمسة وخمس دقائق، وبعدها اجتماع الساعة ٦',anchor);
  assert.equal(pending.dueAt,null);
  assert.equal(pending.draft?.hour,5);
  assert.equal(pending.draft?.minute,5);
  assert.equal(clarifyDue(pending.draft,'pm').dueAt,'2027-01-01T15:05:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد الاجتماع بكرا ١٧ وخمس دقائق',anchor).dueAt,null);
  assert.equal(parseDue('أرسل التقرير بكرا الساعة ١٧ وخمس دقائق، وبعدها اجتماع الساعة ١٨',anchor).dueAt,'2027-01-01T15:05:00.000Z');
  assert.equal(parseDue('اجتماع بكرا ١٨ ودقيقتين؛ موعد التسليم بكرا ١٧ وخمس دقائق',anchor).dueAt,'2027-01-01T15:05:00.000Z');
});


test('independent meeting hours cannot fill a missing delivery time or resolve an embedded delivery claim', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const phrase of ['وبعدها اجتماع الساعة ١٨','اجتماع الساعة ١٨','ثم لقاء الساعة ١٨ بتوقيت دبي']) {
    const result=parseDue('أرسل التقرير بكرا، '+phrase,anchor);
    assert.equal(result.dueAt,null,phrase);
    assert.equal(result.draft?.day,'2027-01-01',phrase);
    assert.equal(result.draft?.hour,null,phrase);
    assert.equal(enterDueTime(result.draft,'١٧:٠٥').dueAt,'2027-01-01T15:05:00.000Z');
  }
  for (const phrase of ['وبعدها اجتماع الساعة ١٨ وموعد التسليم الساعة ١٩','وبعدها اجتماع الساعة ١٨ بس التسليم الساعة ١٩']) {
    const result=parseDue('أرسل التقرير بكرا ١٧ وخمس دقائق، '+phrase,anchor);
    assert.equal(result.dueAt,null,phrase);
    assert.equal(result.draft?.deliveryConflictReview,true,phrase);
    assert.equal(result.draft?.hour,null,phrase);
  }
  assert.equal(parseDue('أرسل تقرير الاجتماع بكرا الساعة ١٨',anchor).dueAt,'2027-01-01T16:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بكرا ١٧ وخمس دقائق، وبعدها اجتماع الساعة ١٨',anchor).dueAt,'2027-01-01T15:05:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد الاجتماع بكرا ١٧ وخمس دقائق',anchor).dueAt,null);
});


test('an independent meeting cannot supply the missing delivery date', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const context of ['وبعدها اجتماع بكرا الساعة ١٨','اجتماع بكرا الساعة ١٨','ثم لقاء بكرا الساعة ١٨ بتوقيت دبي']) {
    const result=parseDue('أرسل التقرير، '+context,anchor);
    assert.equal(result.dueAt,null,context);
    assert.equal(result.draft?.day,null,context);
    assert.equal(result.draft?.hour,null,context);
    const clock=parseDue('أرسل التقرير الساعة ١٧، '+context,anchor);
    assert.equal(clock.dueAt,null,context);
    assert.equal(clock.draft?.day,null,context);
    assert.equal(clock.draft?.hour,17,context);
    assert.equal(clock.draft?.period,'24h',context);
    assert.equal(enterDueDate(clock.draft,'٢٠٢٧-٠١-٠٢ ١٧:٠٠').dueAt,'2027-01-02T15:00:00.000Z');
  }
  const conflicting=parseDue('أرسل التقرير، وبعدها اجتماع بكرا الساعة ١٨ وموعد التسليم الساعة ١٩',anchor);
  assert.equal(conflicting.dueAt,null);
  assert.equal(conflicting.draft?.deliveryConflictReview,true);
  assert.equal(parseDue('أرسل تقرير الاجتماع بكرا الساعة ١٨',anchor).dueAt,'2027-01-01T16:00:00.000Z');
  assert.equal(parseDue('أرسل التقرير بعد الاجتماع بكرا ١٧ وخمس دقائق',anchor).dueAt,null);
  assert.equal(parseDue('أرسل التقرير بكرا ١٧ وخمس دقائق، وبعدها اجتماع الساعة ١٨',anchor).dueAt,'2027-01-01T15:05:00.000Z');
});


test('a meeting mentioned first cannot supply an ordinary later delivery instruction with timing', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const context of ['اجتماع بكرا الساعة ١٨','عندي اجتماع بكرا الساعة ١٨','لقاء بكرا الساعة ١٨ بتوقيت دبي']) {
    const withoutDate=parseDue(context+'؛ أرسل التقرير الساعة ١٧',anchor);
    assert.equal(withoutDate.dueAt,null,context);
    assert.equal(withoutDate.draft?.day,null,context);
    assert.equal(withoutDate.draft?.hour,17,context);
    const withoutClock=parseDue(context+'؛ أرسل التقرير بكرا',anchor);
    assert.equal(withoutClock.dueAt,null,context);
    assert.equal(withoutClock.draft?.day,'2027-01-01',context);
    assert.equal(withoutClock.draft?.hour,null,context);
    const neither=parseDue(context+'؛ أرسل التقرير',anchor);
    assert.equal(neither.dueAt,null,context);
    assert.equal(neither.draft?.day,null,context);
    assert.equal(neither.draft?.hour,null,context);
    assert.equal(parseDue(context+'؛ أرسل التقرير بكرا ١٧ وخمس دقائق',anchor).dueAt,'2027-01-01T15:05:00.000Z');
    assert.equal(parseDue(context+'؛ أرسل التقرير بكرا الساعة ١٧',anchor).dueAt,'2027-01-01T15:00:00.000Z');
  }
  assert.equal(parseDue('اجتماع بكرا الساعة ١٨؛ أرسل التقرير بعد الاجتماع',anchor).dueAt,null);
  assert.equal(parseDue('أرسل التقرير بكرا ١٧ وخمس دقائق، وبعدها اجتماع الساعة ١٨',anchor).dueAt,'2027-01-01T15:05:00.000Z');
  const conflict=parseDue('اجتماع بكرا الساعة ١٨ وموعد التسليم الساعة ١٩؛ أرسل التقرير بكرا الساعة ١٧',anchor);
  assert.equal(conflict.dueAt,null);
  assert.equal(conflict.draft?.deliveryConflictReview,true);
});


test('a meeting report title is not an event reference that suppresses a written delivery clock', () => {
  const anchor='2026-12-31T13:00:00Z';
  for (const title of ['تقرير الاجتماع','ملخص اللقاء','ملخص الاجتماع','تقرير اللقاء']) {
    assert.equal(parseDue('أرسل '+title+' بكرا ١٧ وخمس دقائق',anchor).dueAt,'2027-01-01T15:05:00.000Z',title);
    const pending=parseDue('أرسل '+title+' بكرا خمسة وخمس دقائق',anchor);
    assert.equal(pending.dueAt,null,title);
    assert.equal(pending.draft?.hour,5,title);
    assert.equal(clarifyDue(pending.draft,'pm').dueAt,'2027-01-01T15:05:00.000Z',title);
    assert.equal(parseDue('اجتماع بكرا الساعة ١٨؛ أرسل '+title+' بكرا ١٧ وخمس دقائق',anchor).dueAt,'2027-01-01T15:05:00.000Z',title);
  }
  assert.equal(parseDue('أرسل تقرير الاجتماع بكرا الساعة ١٨',anchor).dueAt,'2027-01-01T16:00:00.000Z');
  assert.equal(parseDue('أرسل تقرير الاجتماع بعد الاجتماع بكرا ١٧ وخمس دقائق',anchor).dueAt,null);
  assert.equal(parseDue('أرسل تقرير الاجتماع قبل الاجتماع بكرا ١٧ وخمس دقائق',anchor).dueAt,null);
  const missing=parseDue('اجتماع بكرا الساعة ١٨؛ أرسل تقرير الاجتماع الساعة ١٧',anchor);
  assert.equal(missing.dueAt,null);
  assert.equal(missing.draft?.day,null);
  assert.equal(missing.draft?.hour,17);
  const conflict=parseDue('أرسل تقرير الاجتماع بكرا ١٧ وخمس دقائق؛ موعد التسليم بكرا الساعة ١٨',anchor);
  assert.equal(conflict.dueAt,null);
});


test('Arabic quick-reference deadline examples agree with actual parser and clarification states', () => {
  const { readFileSync }=require('node:fs');
  const { join }=require('node:path');
  const doc=readFileSync(join(__dirname,'../docs/deadlines-quick-ar.md'),'utf8');
  const section=doc.split('## أمثلة على قراءة الساعة المكتوبة\n')[1].split('\n## ')[0];
  const examples=[...section.matchAll(/^\| `([^`]+)` \| ([^|]+) \|$/gmu)];
  assert.equal(examples.length,14);
  const anchor='2026-12-31T13:00:00Z';
  for (const [,text,expectation] of examples) {
    const parsed=parseDue(text,anchor);
    const exact=/^`(2027-01-01 \d\d:\d\d)`$/u.exec(expectation);
    if (exact) {
      assert.ok(parsed.dueAt,text);
      assert.equal(formatSavedDeadline(Date.parse(parsed.dueAt)),exact[1],text);
      continue;
    }
    assert.equal(parsed.dueAt,null,text);
    assert.ok(parsed.draft,text);
    if (expectation.startsWith('اختيار صباحًا')) {
      assert.equal(formatSavedDeadline(Date.parse(clarifyDue(parsed.draft,'am').dueAt)),'2027-01-01 05:05',text);
      assert.equal(formatSavedDeadline(Date.parse(clarifyDue(parsed.draft,'pm').dueAt)),'2027-01-01 17:05',text);
    } else if (expectation.startsWith('الساعة 17:00')) {
      assert.equal(parsed.draft.day,null,text);
      assert.equal(parsed.draft.hour,17,text);
    } else if (expectation.startsWith('حدّد يوم التسليم')) {
      assert.equal(parsed.draft.day,null,text);
      assert.equal(parsed.draft.hour,null,text);
    } else {
      assert.equal(parsed.draft.day,'2027-01-01',text);
      assert.equal(parsed.draft.hour,null,text);
      if (expectation.startsWith('حدّ للوقت')) assert.equal(parsed.draft.clockBoundReview,true,text);
      if (expectation.startsWith('نطاق ساعات')) assert.equal(parsed.draft.clockRangeReview,true,text);
      assert.ok(enterDueTime(parsed.draft,'١٦:٣٠').dueAt,text);
    }
  }
});
