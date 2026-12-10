const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDue, duePrompt, clarifyDue, startDue, enterDueTime } = require('../src/dates');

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

test('explicit Arabic dates and times resolve in the Jerusalem zone', () => {
  const anchor = '2025-03-27T08:00:00Z';
  assert.equal(parseDue('يوم الجمعة الساعة ١٧:٣٠', anchor).dueAt, '2025-03-28T14:30:00.000Z');
  assert.equal(parseDue('بتاريخ ٢٨/٣/٢٠٢٥ الساعة ١٢ ظهرًا', anchor).dueAt, '2025-03-28T09:00:00.000Z');
  assert.equal(parseDue('بعد بكرا 09:00 صباحا', anchor).dueAt, '2025-03-29T06:00:00.000Z');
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
  let result = parseDue('قبل الساعة ٥', monday);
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
