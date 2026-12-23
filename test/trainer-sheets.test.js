'use strict';
const oneDriveFolder = { id: 'synthetic-folder', folder: {}, parentReference: { driveId: 'synthetic-drive' } };

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFileSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { openDb, loadTrainers, markDirty } = require('../src/db');
const { handleUpdate } = require('../src/bot');
const { classify } = require('../src/assignments');
const { prepareReply, confirmReply } = require('../src/replies');
const { run } = require('../src/runtime');
const { dueReminderCount, sendReminders } = require('../src/reminders');
const { ProviderRequestError, MissingUploadConfirmationError } = require('../src/provider-errors');
const { sheetTargets, syncTrainerSheets, sheetSyncStatus } = require('../src/trainer-sheets');
const { explicitKpiMonth, kpiEntry, hasMultipleKpiScores, sheetRecordsByMonth, unlinkedPlanMonths, kpiHoldContext } = require('../src/trainer-sheet-data');
const { kpiHoldKey } = require('../src/kpi-hold-receipt');
const { parseSyncRequest, sendSyncReport } = require('../src/sync-report');
const { parsePendingRequest, sendOpenTasks } = require('../src/summary');
const { googleSheetsApi, oneDriveUpload, telegramApi } = require('../nodes/TrainerTracking.node');

test('explicit KPI month inspection preserves eligibility without assembling note bodies', () => {
  const period = 'جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢';
  const note = 'سطر تجريبي بلا بيانات شخصية.\r\n'.repeat(80);
  const cases = [
    [`  تقييم ${period}: ٨٠٪\r\n${note}`, '2026-12'],
    ['KPI جَوْدَة الشرح للأسبوع ۴ شهر ２０２６-１２: １００%', '2026-12'],
    [`\nملاحظة ${period}：\r\n${note}`, '2026-12'],
    [`خطة ${period}: مراجعة\nتفصيل تجريبي`, '2026-12'],
    [`ملاحظة ${period}:   \r\n\t `, undefined],
    [`تقييم ${period}: ١٠١٪`, undefined],
    [`تقييم ${period}: -١٪`, undefined],
    ['تقييم جودة الشرح للأسبوع ٤: ٨٠٪', undefined],
    ['تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٣: ٨٠٪', undefined],
    ['تقييم جودة الشرح العام للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪', undefined],
    ['تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢ شهر ٢٠٢٧-٠١: ٨٠٪', undefined],
    [`نص عادي\nتقييم ${period}: ٨٠٪`, undefined],
  ];
  for (const [text, expected] of cases) {
    assert.equal(kpiEntry(text)?.month, expected, text.split('\n')[0]);
    assert.equal(explicitKpiMonth(text), expected, text.split('\n')[0]);
  }
  assert.equal(kpiEntry(`ملاحظة ${period}: أول\r\nثانٍ`).notes, 'أول\nثانٍ');
});

test('an explicitly separated Arabic percent sign may precede one valid KPI score', () => {
  const period = 'جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢';
  for (const [suffix, score] of [[': ٪٨٠', 0.8], ['＝ ٪ ٨٠٫٥.', 0.805], [': ٪٠', 0]]) {
    const text = 'تقييم ' + period + suffix + '\r\nملاحظة تجريبية';
    assert.equal(classify(text), 'note', text);
    assert.deepEqual(kpiEntry(text), { criterion: 2, week: 4, month: '2026-12', score, notes: 'ملاحظة تجريبية' });
    assert.equal(explicitKpiMonth(text), '2026-12');
  }
  for (const text of [
    'تقييم ' + period + ' ٪٨٠',
    'تقييم ' + period + ':: ٪٨٠',
    'تقييم ' + period + ': ٪-١',
    'تقييم ' + period + ': ٪١٠١',
    'تقييم ' + period + ': ٪٨٠٪',
    'تقييم ' + period + ': ٪٨٠ أو ٪٩٠',
    'تقييم ' + period + ': ٪٨٠؟',
    'تقييم جودة الشرح العام للأسبوع ٤ شهر ٢٠٢٦-١٢: ٪٨٠',
    'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٣: ٪٨٠',
    'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢ شهر ٢٠٢٧-٠١: ٪٨٠',
  ]) {
    assert.equal(kpiEntry(text), null, text);
    assert.equal(explicitKpiMonth(text), undefined, text);
  }
});

test('an exact Arabic percentage phrase preserves KPI boundaries and grouped review', () => {
  const base = 'تقييم جودة الشرح للأسبوع الرابع';
  const december = base + '، شهر ٢٠٢٦-١٢';
  const note = 'تفصيل تجريبي:  كما ورد';
  assert.deepEqual(kpiEntry(base + ' بنسبة ٨٠٪'), { criterion: 2, week: 4, score: 0.8 });
  assert.deepEqual(kpiEntry(december + ' بنسبة ٨٠٫٥%\r\n' + note),
    { criterion: 2, week: 4, month: '2026-12', score: 0.805, notes: note });
  assert.equal(classify(december + ' بنسبة ٨٠٪'), 'note');
  assert.equal(explicitKpiMonth(december + ' بنسبة ٨٠٪'), '2026-12');
  assert.deepEqual(kpiEntry(december + ' بنسبة \u061c٪\u200f٨٠٫٥\u200e\r\n' + note),
    { criterion: 2, week: 4, month: '2026-12', score: 0.805, notes: note });
  const conventional = 'تقييم جودة التلاخيص للأسبوع الرابع: ٦٠٪';
  for (const phrased of [base + ' بنسبة ٨٠٪', december + ' بنسبة ٪٨٠']) {
    assert.equal(hasMultipleKpiScores(phrased + '\n' + conventional), true);
    assert.equal(hasMultipleKpiScores(conventional + '\n' + phrased), true);
  }

  for (const text of [
    base + ' بنسبة ٨٠', base + 'بنسبة ٨٠٪', base + ' بنسبة٨٠٪', base + ' بنسبة بنسبة ٨٠٪',
    base + ' بنسبة تقريبًا ٨٠٪', base + ' بنسبة ٨٠٪ أو ٩٠٪', base + ' بنسبة ١٠١٪', base + ' بنسبة -١٪',
    base + ' ٪٨٠', base + ' بنسبة٪٨٠', base + ' بنسبة %٨٠', base + ' بنسبة ٪٨٠٪', base + ' بنسبة ٪١٠١',
    base + ' بنسبة ٪-١', base + ' بنسبة ٪٨٠ أو ٪٩٠', base + ' بنسبة ٪٨\u200f٠',
    base + ' شهر ٢٠٢٦-١٣ بنسبة ٪٨٠',
    'تقييم جودة الشرح العام للأسبوع الرابع بنسبة ٨٠٪',
    base + ' شهر ٢٠٢٦-١٣ بنسبة ٨٠٪', december + ' شهر ٢٠٢٧-٠١ بنسبة ٨٠٪',
    december + ' للأسبوع الأول بنسبة ٨٠٪',
  ]) assert.equal(kpiEntry(text), null, text);
});

test('a copied dash in a named KPI month preserves canonical routing', () => {
  const header = 'جودة الشرح للأسبوع ٤، شهر ';
  for (const separator of ['-', '‐', '‑', '–']) {
    const period = header + '٢٠٢٦' + separator + '١٢';
    const note = 'مقارنة ٢٠٢٦–١١ مع ٢٠٢٦‑١٢';
    const score = `تقييم ${period}: ٪٨٧٫٥\n${note}`;
    assert.deepEqual(kpiEntry(score), { criterion: 2, week: 4, month: '2026-12', score: 0.875, notes: note });
    assert.equal(explicitKpiMonth(score), '2026-12');
    assert.deepEqual(kpiEntry(`ملاحظة ${period}: ${note}`), { criterion: 2, week: 4, month: '2026-12', notes: note });
  }
  for (const month of ['٢٠٢٦–١٣', '٠٠٠٠–١٢', '٢٠٢٦–٠٠', '٢٠٢٦–١٢–٣١', '٢٠٢٦–١٢ شهر ٢٠٢٧-٠١', '٢٠٢٦/١٢']) {
    const text = 'تقييم ' + header + month + ': ٩٥٪';
    assert.equal(kpiEntry(text), null, text);
    assert.equal(explicitKpiMonth(text), undefined, text);
  }
});

test('a colon after the month label does not change KPI routing or split note text', () => {
  const note = 'سبب:  تأخّر  الشرح\r\nمثال: ١٢';
  for (const period of ['للأسبوع ٤، شهر: ٢٠٢٦-١٢', 'للأسبوع الرابع شهر：٢٠٢٦–١٢']) {
    const quality = 'جودة الشرح ' + period;
    assert.deepEqual(kpiEntry(`تقييم ${quality}: ٪٧٥`),
      { criterion: 2, week: 4, month: '2026-12', score: 0.75 });
    assert.deepEqual(kpiEntry(`ملاحظة ${quality}: ${note}`),
      { criterion: 2, week: 4, month: '2026-12', notes: note.replace('\r\n', '\n') });
    assert.deepEqual(kpiEntry(`خطة ${quality}：مراجعة:  أضف مثالًا`),
      { criterion: 2, week: 4, month: '2026-12', plan: 'مراجعة:  أضف مثالًا' });
    assert.equal(explicitKpiMonth(`ملاحظة ${quality}:   `), undefined);
  }
  for (const month of ['شهر: ٢٠٢٦-١٣', 'شهر: ٢٠٢٦-١٢ شهر: ٢٠٢٧-٠١', 'شهر:: ٢٠٢٦-١٢', 'شهر: ٢٠٢٦-١٢-٣١']) {
    for (const prefix of ['تقييم', 'ملاحظة']) {
      const text = `${prefix} جودة الشرح للأسبوع ٤ ${month}: ٨٠٪`;
      assert.equal(kpiEntry(text), null, text);
      assert.equal(explicitKpiMonth(text), undefined, text);
    }
  }
  assert.deepEqual(kpiEntry('ملاحظة جودة الشرح للأسبوع ٤: المقارنة مع شهر: ٢٠٢٦-١٢'),
    { criterion: 2, week: 4, notes: 'المقارنة مع شهر: ٢٠٢٦-١٢' });
});

test('copied direction marks around KPI percentages do not change the score or note text', () => {
  const label = 'تقييم جودة الشرح للأسبوع ٤ شهر: ٢٠٢٦-١٢';
  const note = 'مثال: \u200f٨٠٪';
  for (const written of ['٨٠\u200f٪', '٪\u061c٨٠', '\u200e٨٠٪\u200f.', '\u200f٪\u200e ٨٠\u061c', '٨٠%\u061c']) {
    const text = `${label}: ${written}\n${note}`;
    assert.deepEqual(kpiEntry(text), { criterion: 2, week: 4, month: '2026-12', score: 0.8, notes: note }, JSON.stringify(text));
    assert.equal(explicitKpiMonth(text), '2026-12');
  }
  for (const written of ['٨\u200f٠٪', '٨٠\u202e٪', '٪\u2067٨٠', '٪\u061c٨٠٪', '٨٠\u200f٪ أو ٩٠٪', '٪\u061c١٠١', '٪\u061c-١', '٨٠\u200f٪؟']) {
    assert.equal(kpiEntry(`${label}: ${written}`), null, JSON.stringify(written));
  }
});

test('a KPI can name one week of an explicit month using natural Arabic wording', () => {
  for (const period of ['للأسبوع الرابع من شهر ٢٠٢٦-١٢', 'للأسبوع ٤، من شهر: ٢٠٢٦–١٢']) {
    const label = 'جودة الشرح ' + period;
    const score = `تقييم ${label}: ٨٠٪`;
    assert.deepEqual(kpiEntry(score), { criterion: 2, week: 4, month: '2026-12', score: 0.8 });
    assert.equal(explicitKpiMonth(score), '2026-12');
    assert.deepEqual(kpiEntry(`ملاحظة ${label}: توضيح:  مراجعة`),
      { criterion: 2, week: 4, month: '2026-12', notes: 'توضيح:  مراجعة' });
  }
  for (const period of [
    'للأسبوع الرابع من شهر ٢٠٢٦-١٣',
    'للأسبوع الرابع من شهر ٢٠٢٦-١٢ أو شهر ٢٠٢٧-٠١',
    'للأسبوع الرابع من شهر ٢٠٢٦-١٢ إلى شهر ٢٠٢٧-٠١',
    'للأسبوع الثالث أو الرابع من شهر ٢٠٢٦-١٢',
    'للأسبوع الخامس من شهر ٢٠٢٦-١٢',
    'من شهر ٢٠٢٦-١٢',
  ]) {
    const text = `تقييم جودة الشرح ${period}: ٩٠٪`;
    assert.equal(kpiEntry(text), null, text);
    assert.equal(explicitKpiMonth(text), undefined, text);
  }
});

test('an explicit KPI month may precede one week without changing routing or note delimiters', () => {
  for (const period of ['شهر ٢٠٢٦-١٢، للأسبوع الرابع', 'شهر：٢٠٢٦–١٢ للأسبوع ٤']) {
    const title = `جودة الشرح ${period}`;
    const text = `تقييم ${title}: ٨٠٪`;
    assert.deepEqual(kpiEntry(text), { criterion: 2, week: 4, month: '2026-12', score: 0.8 });
    assert.equal(explicitKpiMonth(text), '2026-12');
    assert.deepEqual(kpiEntry(`ملاحظة ${title}: مثال:  دون تعديل`),
      { criterion: 2, week: 4, month: '2026-12', notes: 'مثال:  دون تعديل' });
  }
  for (const period of [
    'شهر ٢٠٢٦-١٣ للأسبوع الرابع', 'شهر ٢٠٢٦-١٢ أو شهر ٢٠٢٧-٠١ للأسبوع الرابع',
    'شهر ٢٠٢٦-١٢ للأسبوع الثالث أو الرابع', 'شهر ٢٠٢٦-١٢ للأسبوع الثاني للأسبوع الرابع',
    'للأسبوع الثالث شهر ٢٠٢٦-١٢ للأسبوع الرابع', 'شهر ٢٠٢٦-١٢ للأسبوع الخامس',
  ]) {
    const text = `تقييم جودة الشرح ${period}: ٨٠٪`;
    assert.equal(kpiEntry(text), null, text);
    assert.equal(explicitKpiMonth(text), undefined, text);
  }
});

test('a colon after an explicit KPI week label does not change its month or note body', () => {
  const heading = 'جودة الشرح للأسبوع: ٢ من شهر: ٢٠٢٦-١٢';
  const reversed = 'جودة الشرح شهر：٢٠٢٦–١٢، الأسبوع：الثاني';
  for (const label of [heading, reversed]) {
    const score = `تقييم ${label}: ٨٠٪`;
    const notes = 'مثال:  نص تجريبي\r\nثانٍ: مهم';
    assert.deepEqual(kpiEntry(score), { criterion: 2, week: 2, month: '2026-12', score: 0.8 });
    assert.equal(explicitKpiMonth(score), '2026-12');
    assert.deepEqual(kpiEntry(`ملاحظة ${label}：${notes}`), { criterion: 2, week: 2, month: '2026-12', notes: notes.replace('\r\n', '\n') });
    assert.equal(explicitKpiMonth(`ملاحظة ${label}:   `), undefined);
  }
  for (const bad of [
    'للأسبوع: ٢:٣٠ شهر: ٢٠٢٦-١٢', 'للأسبوع: ٢ : ٣٠ شهر: ٢٠٢٦-١٢', 'للأسبوع: ٢٫٥ شهر ٢٠٢٦-١٢',
    'للأسبوع: ٢ أو الأسبوع: ٣ شهر ٢٠٢٦-١٢', 'للأسبوع: ٥ شهر: ٢٠٢٦-١٢',
    'للأسبوع: ٢ شهر: ٢٠٢٦-١٣', 'للأسبوع: ٢ شهر: ٢٠٢٦-١٢ أو شهر: ٢٠٢٧-٠١',
  ]) {
    assert.equal(kpiEntry(`تقييم جودة الشرح ${bad}: ٨٠٪`), null, bad);
    assert.equal(kpiEntry(`ملاحظة جودة الشرح ${bad}: مثال`), null, bad);
  }
  assert.equal(kpiEntry('ملاحظة جودة الشرح للأسبوع ٢: المثال يذكر أسبوعًا: ٤').notes, 'المثال يذكر أسبوعًا: ٤');
});

test('a colon after the week label also works with an implicit KPI month', () => {
  for (const week of ['للأسبوع: ٢', 'الأسبوع：الثاني']) {
    const score = `تقييم جودة الشرح ${week}: ٨٠٪`;
    assert.deepEqual(kpiEntry(score), { criterion: 2, week: 2, score: 0.8 });
    assert.equal(explicitKpiMonth(score), undefined);
    assert.deepEqual(kpiEntry(`ملاحظة جودة الشرح ${week}: سبب:  مثال`),
      { criterion: 2, week: 2, notes: 'سبب:  مثال' });
  }
  for (const week of ['للأسبوع: ٢:٣٠', 'للأسبوع: ٢٫٥', 'للأسبوع: ٢ أو ٣', 'للأسبوع: ٥', 'للأسبوع: ٢ شهر: ٢٠٢٦-١٣']) {
    assert.equal(kpiEntry(`تقييم جودة الشرح ${week}: ٨٠٪`), null, week);
    assert.equal(kpiEntry(`ملاحظة جودة الشرح ${week}: مثال`), null, week);
  }
  assert.equal(kpiEntry('ملاحظة جودة الشرح للأسبوع: ٢: ٣٠'), null, 'a bare clock does not become note text');
});

const criteria = [
  'الالتزام بالخطة ومواعيد تسليم المحاضرات', 'التعديل على ملاحظات الفيديو', 'جودة الشرح',
  'جودة التلاخيص', 'خطة الأسبوع من خطة النشر', 'متابعة الأفكار الإبداعية',
  ...['مشرف الإنتاجية', 'مشرف ضبط الجودة', 'مشرف التسويق الأكاديمي والنمو']
    .map(name => `الالتزام بالتوجيهات والسلوك المهني مع ${name}`),
];

test('monthly plans compare deadlines and confirmed completion by instant, not timestamp text', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  const taskMessage = db.prepare(`INSERT INTO messages(id,message_key,received_at,original_text,type,trainer_id)
    VALUES(?,?,'2026-01-15T08:00:00Z','أرسل التقرير','request','a')`);
  const task = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at,status) VALUES(?,\'a\',?,?,?)');
  for (const [id, deadline, status] of [
    [1, '2026-01-15T12:00:00.000Z', 'done'], [2, '2026-01-15T12:00:00.000Z', 'done'],
    [3, '2026-01-15T12:00:00.000Z', 'done'], [4, '2026-01-15T09:00:00-03:00', 'waiting'],
    [5, '2026-01-15T14:00:00+03:00', 'following'], [6, '2026-01-15T12:00:00.000Z', 'done'],
  ]) {
    taskMessage.run(id, `task:${id}`);
    task.run(id, `تقرير ${id}`, deadline, status);
  }
  const reply = db.prepare(`INSERT INTO messages(message_key,received_at,original_at,original_text,type,trainer_id,review,outcome,task_id)
    VALUES(?,?,?,'تم الإرسال','reply','a','confirmed','done',?)`);
  reply.run('reply:1', '2026-01-15T15:00:00Z', '2026-01-15T14:00:00+02:00', 1);
  reply.run('reply:2', '2026-01-15T15:00:00Z', '2026-01-15T07:00:00-06:00', 2);
  reply.run('reply:3', '2026-01-15T11:30:00Z', '2026-02-30T11:30:00Z', 3);
  reply.run('reply:4', '2026-01-15T13:30:00Z', '2026-01-15T08:00:00-05:00', 3);
  reply.run('reply:5', 'invalid-received-date', 'invalid-original-date', 6);
  const plans = sheetRecordsByMonth(db, 'a', ['2026-01'], new Date('2026-01-15T12:00:00Z')).get('2026-01').plans;
  assert.deepEqual(plans.map(plan => plan.values[3]), [
    'تم التسليم قبل الموعد', 'تم التسليم متأخر', 'تم التسليم قبل الموعد', 'لم يبدأ', 'متأخر', null,
  ]);
});

test('monthly plans read only in-scope confirmed replies and needed completion times', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'سارة' }]);
  const request = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,received_at,task_id,original_text)
    VALUES (?,?,'a','request',?,?,'أرسل التقرير')`);
  const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reply_id) VALUES (?,'a','تقرير تجريبي',?,?,?)");
  const reply = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,received_at,task_id,outcome,original_text)
    VALUES (?,?,?,'reply',?,?,?,?,?)`);
  for (let i = 1; i <= 33; i++) {
    const day = i <= 30 ? '2026-12-03' : '2027-01-02';
    request.run(i, `request:${i}`, `${day}T08:00:00Z`, i);
    task.run(i, i === 33 ? null : `${day}T12:00:00Z`, i === 32 ? 'following' : 'done', 1000 + i);
    reply.run(1000 + i, `reply:${i}`, 'a', 'confirmed', `${day}T13:00:00Z`, i, 'done', 'آخر رد تجريبي');
  }
  for (const [id, trainer, review, time, outcome] of [
    [1100, 'b', 'confirmed', '2027-01-02T09:00:00Z', 'done'],
    [1101, 'a', 'pending', '2027-01-02T09:00:00Z', 'done'],
    [1102, 'a', 'confirmed', '2027-01-02T09:00:00Z', 'following'],
    [1103, 'a', 'confirmed', '2027-02-30T09:00:00Z', 'done'],
  ]) reply.run(id, `extra:${id}`, trainer, review, time, 31, outcome, 'رد لا يثبت التسليم');
  const visited = [], bodies = [];
  db.function('fixture_completion', (id, instant) => { visited.push(id); return instant; });
  db.function('fixture_body', (id, body) => { if (body != null) bodies.push(id); return body; });
  const traced = { prepare(sql) {
    return db.prepare(sql.replace(/SELECT CASE WHEN MIN\(([\s\S]+?)\)<=/u,
      'SELECT CASE WHEN MIN(fixture_completion(done.task_id, $1))<=')
      .replace(/reply\.original_text AS last_reply/u, 'fixture_body(reply.task_id, reply.original_text) AS last_reply'));
  } };
  const records = sheetRecordsByMonth(traced, 'a', ['2027-01'], new Date('2027-01-02T10:00:00Z')).get('2027-01');
  assert.deepEqual(visited, [31, 31]);
  assert.deepEqual(bodies, [31, 32, 33]);
  assert.deepEqual(records.plans.map(({ values }) => values.slice(3)), [
    [null, 'آخر رد مؤكّد: آخر رد تجريبي'],
    ['قيد التنفيذ', 'آخر رد مؤكّد: آخر رد تجريبي'],
    [null, 'آخر رد مؤكّد: آخر رد تجريبي'],
  ]);
});

test('monthly plans use forwarding time for malformed original dates and keep KPI order', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review) VALUES
    (1,'1:1','أرسل الحضور','legacy-invalid','2025-12-31T22:00:00Z','a','request','recorded'),
    (2,'1:2','تقييم جودة الشرح للأسبوع ١: ٨٠٪','now','2025-12-31T22:10:00Z','a','note','recorded'),
    (3,'1:3','تقييم جودة الشرح للأسبوع ١: ٦٠٪','2026-01-01T00:20:00+02:00','2026-01-01T08:00:00Z','a','note','recorded');
    INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review,task_id) VALUES
    (4,'1:4','أرسل التقرير','2025-12-31','2025-12-31T22:10:00Z','a','request','recorded',4),
    (5,'1:5','أرسل المستند','2025-12-31T18:00:00','2025-12-31T22:20:00Z','a','request','recorded',5);
    INSERT INTO tasks(id,trainer_id,title) VALUES (1,'a','الحضور'),(4,'a','التقرير'),(5,'a','المستند');`);
  const records = sheetRecordsByMonth(db, 'a', ['2025-12', '2026-01'], new Date('2026-01-02T12:00:00Z'));
  assert.equal(records.get('2025-12').plans.length, 0);
  assert.deepEqual(records.get('2026-01').plans.map(plan => plan.id), [1, 4, 5]);
  assert.deepEqual(records.get('2026-01').evaluations.map(entry => entry.score), [0.8, 0.6]);
  const { currentPlanDate, unlinkedPlanTasks } = require('../src/trainer-sheet-data');
  assert.equal(currentPlanDate(db, 'a', 4).month, '2026-01');
  const unlinked = unlinkedPlanTasks(db, 'a', new Set(['2025-12']), '2026-01', 3, 20);
  assert.deepEqual(unlinked.map(({ id, source }) => [id, source]), [[4, 'receipt'], [5, 'receipt']]);
});

test('monthly Sheets plans stream tasks and preserve explicit and Jerusalem fallback weeks', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,task_id,original_text,received_at)
    VALUES(1,'fixture:1','a','request',1,'أرسل المحاضرة للأسبوع ٣','2026-12-30T08:00:00Z'),
          (2,'fixture:2','a','request',2,'أرسل التقرير','2026-12-31T22:30:00Z'),
          (3,'fixture:3','a','request',3,'أرسل الملف للأسبوع ٤','2026-12-10T08:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at)
    VALUES(1,'a','محاضرة تجريبية','2027-01-04T16:00:00Z'),(2,'a','تقرير تجريبي',NULL),
          (3,'a','ملف سابق','2026-12-12T16:00:00Z'),(4,'a','طلب ناقص','2026-12-14T16:00:00Z');`);
  let inspected = 0;
  const streaming = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes('ORDER BY requested_at,t.id')) return statement;
    return {
      all() { assert.fail('Archived task history must not be materialized up front'); },
      *iterate(id) { for (const task of statement.iterate(id)) { inspected++; yield task; } },
    };
  } };
  const read = months => sheetRecordsByMonth(streaming, 'a', months, new Date('2027-01-02T09:00:00Z'));
  const january = read(['2027-01']).get('2027-01');
  assert.deepEqual(january.plans.map(({ id, week }) => [id, week]), [[1, 3], [2, 1]]);
  assert.equal(january.error, undefined);
  assert.equal(inspected, 4);
  const both = read(['2026-12', '2027-01']);
  assert.deepEqual(both.get('2027-01'), january);
  assert.deepEqual(both.get('2026-12').plans.map(({ id, week }) => [id, week]), [[3, 4]]);
  assert.equal(both.get('2026-12').error?.issue.taskId, 4);
  db.exec('UPDATE tasks SET due_at=NULL WHERE id=4');
  assert.throws(() => read(['2027-01']), /Invalid archived request link for task #4/u);
});

test('monthly Sheets sync streams KPI history and preserves targeted order and date errors', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  const note = db.prepare(`INSERT INTO messages(message_key,trainer_id,type,review,original_text,received_at)
    VALUES (?,'a','note','recorded',?,?)`);
  for (let i = 0; i < 80; i++) note.run(`old:${i}`, 'تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٦-١١: ٧٠٪', '2026-11-02T09:00:00Z');
  note.run('tied:1', 'تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٧-٠١: ٨٠٪', '2027-01-01T00:30:00+02:00');
  note.run('tied:2', 'تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٧-٠١: ٩٠٪', '2026-12-31T22:30:00Z');
  note.run('implicit', 'تقييم جودة الشرح للأسبوع ١: ٦٠٪', '2026-12-31T22:15:00Z');
  note.run('bad:named', 'تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٦-١١: ١٠٪', 'fixture invalid date');
  let inspected = 0;
  const streaming = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes("FROM messages WHERE type='note'")) return statement;
    return {
      all() { assert.fail('KPI note history must not be materialized up front'); },
      *iterate(id) { for (const message of statement.iterate(id)) { inspected++; yield message; } },
    };
  } };
  const read = months => sheetRecordsByMonth(streaming, 'a', months, new Date('2027-01-02T09:00:00Z'));
  const january = read(['2027-01']).get('2027-01');
  assert.deepEqual(january.evaluations.map(({ score }) => score), [0.6, 0.8, 0.9]);
  assert.equal(january.error, undefined);
  assert.equal(inspected, 84, 'notes still need inspection because their text can name another month');
  const both = read(['2026-11', '2027-01']);
  assert.equal(both.get('2026-11').error?.issue.code, 'record_date');
  assert.deepEqual(both.get('2027-01'), january);
  note.run('bad:implicit', 'تقييم جودة الشرح للأسبوع ١: ١٠٪', 'fixture invalid date');
  assert.throws(() => read(['2027-01']), /Invalid date in recorded KPI note/u);
});

test('monthly plans ignore a wrong-trainer completion and stale last-reply text', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'سارة' }]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,outcome,task_id,original_text,received_at) VALUES
      (1,'task:1','a','request','recorded',NULL,1,'أرسل الحضور','2026-01-15T08:00:00Z'),
      (2,'task:2','a','request','recorded',NULL,2,'أرسل الموازنة','2026-01-15T08:00:00Z'),
      (3,'reply:3','b','reply','confirmed','done',1,'ردّ يخص مدرّبًا آخر','2026-01-15T09:00:00Z'),
      (4,'reply:4','a','reply','confirmed','done',2,'ردّ صحيح','2026-01-15T13:00:00Z'),
      (5,'reply:5','b','reply','confirmed','done',2,'ردّ قبل الموعد من مدرّب آخر','2026-01-15T09:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reply_id) VALUES
      (1,'a','الحضور','done','2026-01-15T12:00:00Z',3),
      (2,'a','الموازنة','done','2026-01-15T12:00:00Z',4);`);
  const sheet = sheetRecordsByMonth(db, 'a', ['2026-01'], new Date('2026-01-15T15:00:00Z')).get('2026-01');
  assert.deepEqual(sheet.plans.map(({ values }) => values.slice(3)), [[null, null], ['تم التسليم متأخر', 'آخر رد مؤكّد: ردّ صحيح']]);
});

test('impossible archive dates cannot move a task or KPI note into another month', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review) VALUES
    (1,'1:1','أرسل الحضور','2026-02-30T10:00:00Z','2026-02-28T21:00:00Z','a','request','recorded'),
    (2,'1:2','تقييم جودة الشرح للأسبوع ١: ٨٠٪','2026-02-30T11:00:00Z','2026-02-28T21:10:00Z','a','note','recorded');
    INSERT INTO tasks(id,trainer_id,title) VALUES (1,'a','الحضور');`);
  const records = () => sheetRecordsByMonth(db, 'a', ['2026-02', '2026-03'], new Date('2026-03-03T10:00:00Z'));
  const byMonth = records();
  assert.deepEqual(byMonth.get('2026-02').plans.map(plan => plan.id), [1]);
  assert.deepEqual(byMonth.get('2026-02').evaluations.map(entry => entry.score), [0.8]);
  assert.deepEqual(byMonth.get('2026-03'), { plans: [], evaluations: [] });
  db.prepare("UPDATE messages SET received_at='2026-02-31T21:10:00Z' WHERE id=2").run();
  assert.throws(records, /Invalid date in recorded KPI note/u);
});

test('/sync routes a corrected December task to the same trainer’s January plan without writing', async t => {
  const db = openDb();
  t.after(() => db.close());
  const december = { id: 'a', name: 'أحمد', google_sheets: { '2026-12': 'fixture-december' } };
  const other = { id: 'b', name: 'سارة', google_sheets: { '2027-01': 'fixture-other-january' } };
  loadTrainers(db, [december, other]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at,status) VALUES
      (1,'a','عنوان تجريبي خاص','2026-12-32T13:00:00Z','waiting');
    INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES
      (1,'7:1','محتوى تجريبي خاص','2026-12-21T10:00:00Z','a','request','recorded',1);`);
  const now = new Date('2026-12-22T10:00:00Z');
  const calls = [];
  const provider = { async read() { calls.push('read'); }, async write() { calls.push('write'); } };
  await assert.rejects(syncTrainerSheets(db, sheetTargets([december]), provider, now, () => now.getTime()), /Invalid date for task #1/u);
  const statusKey = 'google_sheets_status:fixture-december';
  const state = () => db.prepare('SELECT value FROM settings WHERE key=?').get(statusKey).value;
  const before = state();
  // Still December in UTC, but January for the plan in Jerusalem.
  db.exec("UPDATE tasks SET due_at='2026-12-31T22:15:00Z' WHERE id=1");
  const originalTask = db.prepare('SELECT * FROM tasks WHERE id=1').get();
  const report = async (trainer, message_id) => {
    let reply;
    await sendSyncReport(db, [trainer, other], { chat: { id: 7 }, message_id }, { month: '2026-12', localId: 'a' },
      async text => { reply = text; }, () => now.getTime());
    return reply;
  };
  const missing = await report(december, 81);
  assert.match(missing, /شهر 2027-01 محليًا[^\n]+لم يتأكّد تحديث الملف[^\n]+\/planmissing 2027-01 id a/u);
  assert.doesNotMatch(missing, /\/sync 2027-01|fixture-|22:15|تجريبي خاص/u);
  const january = { ...december, google_sheets: { ...december.google_sheets, '2027-01': 'fixture-january' } };
  const linked = await report(january, 82);
  assert.match(linked, /شهر 2027-01 محليًا[^\n]+لم يتأكّد تحديث الملف[^\n]+\/sync 2027-01 id a/u);
  assert.doesNotMatch(linked, /\/planmissing 2027-01|id b|fixture-|تجريبي خاص/u);
  assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE id=1').get(), originalTask);
  assert.equal(state(), before);
  assert.deepEqual(calls, []);
});

test('an unusable deadline holds only its trainer’s Sheets and /sync points to the task', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-bad-date-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainers = [
    { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'fake-january-a' } },
    { id: 'b', name: 'سارة', google_sheets: { '2026-01': 'fake-january-b' } },
  ];
  const db = openDb(filename);
  try {
    loadTrainers(db, trainers);
    db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review) VALUES
      (1,'1:1','أرسل الحضور','2026-01-15T10:00:00Z','a','request','recorded'),
      (2,'1:2','أرسل المراجعة','2026-01-15T10:00:00Z','b','request','recorded');
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (1,'a','الحضور','2026-02-30T13:00:00Z'),(2,'b','المراجعة','2026-01-15T13:00:00Z');
      UPDATE messages SET task_id=id;`);
  } finally { db.close(); }
  const reads = [], writes = [], messages = [];
  let card;
  const books = new Map(trainers.map(trainer => [trainer.google_sheets['2026-01'], fakeWorkbook(trainer.name, 1, 2026).workbook]));
  const now = new Date('2026-01-15T12:00:00Z');
  const options = { filename, trainers, config: { chatId: 7, coordinatorId: 7 }, now, clock: () => now.getTime(), api: {
    async send(text) { messages.push(text); },
    async card(id, payload) { card = payload; return id ?? 101; },
    async answer() {},
    async upload() {},
    sheets: {
      async read(id) { reads.push(id); return structuredClone(books.get(id)); },
      async write(id, changes) { writes.push(id); applyCellChanges(books.get(id), changes); },
    },
  } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  await assert.rejects(run(options), /Invalid date for task #1/u);
  assert.deepEqual(reads, ['fake-january-b']);
  assert.deepEqual(writes, ['fake-january-b']);
  await report(1);
  assert.match(messages[0], /أحمد.+تاريخ غير صالح.+\/task 1/u);
  assert.doesNotMatch(messages[0], /2026-02-30|2026-03-02|fake-january/u);

  const updateDate = due => {
    const local = openDb(filename);
    try { local.prepare('UPDATE tasks SET due_at=? WHERE id=1').run(due); }
    finally { local.close(); }
  };
  const savedIssue = () => {
    const local = openDb(filename);
    try { return local.prepare("SELECT value FROM settings WHERE key='google_sheets_status:fake-january-a'").get().value; }
    finally { local.close(); }
  };
  const priorIssue = savedIssue();
  updateDate('2026-01-16T14:40:00Z');
  await report(88);
  assert.match(messages.at(-1), /آخر فحص وجد تاريخًا غير صالح[^\n]+التاريخ صالح الآن محليًا[^\n]+لم يتأكّد تحديث الملف[^\n]+\/planpreview 1/u);
  assert.match(messages.at(-1), /بها مشكلة: 1/u);
  assert.doesNotMatch(messages.at(-1), /14:40|16:40|أرسل الحضور|راجع البطاقة عبر \/task 1/u);
  const followPlan = messages.at(-1).match(/معاينة الخطة: (\/planpreview 1)\b/u)?.[1];
  assert.ok(followPlan);
  await run({ ...options, update: { message: {
    message_id: 100, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: followPlan,
  } } });
  assert.match(messages.at(-1), /معاينة خطة التكليف #1 · 2026-01[^]*الموعد المحفوظ: 2026-01-16/u);
  assert.match(messages.at(-1), /ليست تأكيدًا للكتابة في Google Sheets/u);
  assert.equal(savedIssue(), priorIssue);
  assert.deepEqual(reads, ['fake-january-b']);
  assert.deepEqual(writes, ['fake-january-b']);
  updateDate('2026-01-31T22:30:00Z'); // February in Jerusalem, January in UTC.
  await report(89);
  assert.match(messages.at(-1), /أصبح التكليف ضمن خطة شهر 2026-02 محليًا[^\n]+لم يتأكّد تحديث الملف/u);
  assert.doesNotMatch(messages.at(-1), /22:30|00:30|راجع البطاقة عبر \/task 1|\/planpreview 1/u);
  assert.equal(savedIssue(), priorIssue, 'read-only diagnostics do not change the saved workbook failure');
  updateDate('2026-02-30T13:00:00Z');

  const changeReview = review => {
    const local = openDb(filename);
    try { local.prepare('UPDATE messages SET review=? WHERE id=1').run(review); }
    finally { local.close(); }
  };
  changeReview('pending');
  await report(90);
  assert.match(messages.at(-1), /تاريخ غير صالح للتكليف #1؛ الطلب غير مسجّل، راجع الأرشيف/u);
  assert.doesNotMatch(messages.at(-1), /\/(?:task|planpreview) 1\b|أرسل الحضور|fake-january/u);
  const followReview = async (pattern, message_id, expected) => {
    const command = messages.at(-1).match(pattern)?.[1];
    assert.ok(command);
    await run({ ...options, update: { message: {
      message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: command,
    } } });
    assert.match(messages.at(-1), expected);
    assert.doesNotMatch(messages.at(-1), /أرسل الحضور|fake-january/u);
  };
  await followReview(/قائمة المراجعة: (\/pending روابط الطلبات id a)/u, 94, /#1 · الطلب غير مسجّل/u);
  const setCardQueue = (status, pending) => {
    const local = openDb(filename);
    try {
      local.prepare('UPDATE tasks SET status=? WHERE id=1').run(status);
      local.prepare('UPDATE messages SET pending_view=? WHERE id=1').run(pending);
    } finally { local.close(); }
  };
  setCardQueue('done', '{}');
  await report(95);
  await followReview(/قائمة المراجعة: (\/pending بطاقات موقوفة)/u, 96, /رسالة #1[^\n]+الطلب غير مسجّل/u);
  setCardQueue('done', null);
  await report(97);
  assert.match(messages.at(-1), /الطلب غير مسجّل، راجع الأرشيف/u);
  assert.doesNotMatch(messages.at(-1), /قائمة المراجعة:|\/task 1\b/u);
  setCardQueue('waiting', null);
  updateDate('2026-01-16T14:40:00Z');
  await report(93);
  assert.match(messages.at(-1), /التاريخ صالح الآن محليًا[^\n]+لم يتأكّد تحديث الملف/u);
  assert.doesNotMatch(messages.at(-1), /قائمة المراجعة:|\/task 1\b|\/planpreview 1|14:40|fake-january/u);
  assert.equal(savedIssue(), priorIssue);
  changeReview('recorded');
  updateDate('2026-02-30T13:00:00Z');

  // The saved sync failure can outlive the archive relationship.
  const changeLink = (trainer, task) => {
    const repair = openDb(filename);
    try { repair.prepare('UPDATE messages SET trainer_id=?,task_id=? WHERE id=1').run(trainer, task); }
    finally { repair.close(); }
  };
  for (const [i, [trainer, task]] of [['b',1], ['a',null]].entries()) {
    changeLink(trainer, task);
    await report(91 + i);
    assert.match(messages.at(-1), /تاريخ غير صالح للتكليف #1؛ رابط الطلب غير صالح/u);
    assert.doesNotMatch(messages.at(-1), /\/(?:task|planpreview) 1\b|أرسل الحضور|fake-january/u);
    await followReview(/قائمة المراجعة: (\/pending روابط الطلبات id a)/u, 98 + i,
      i === 0 ? /#1 · المدرّب في الأرشيف لا يطابق التكليف/u : /#1 · الطلب القديم بلا رقم تكليف مرتبط/u);
  }
  changeLink('a', 1);
  assert.deepEqual(reads, ['fake-january-b']);
  assert.deepEqual(writes, ['fake-january-b']);

  const chat = { id: 7, type: 'private' };
  const from = { id: 7 };
  await run({ ...options, update: { message: { message_id: 2, chat, from, text: '/task 1' } } });
  assert.match(card.text, /الموعد: تاريخ غير صالح/u);
  const click = label => {
    const button = card.reply_markup.inline_keyboard.flat().find(option => option.text === label);
    assert.ok(button, label);
    return run({ ...options, update: { callback_query: {
      id: 'fixture', data: button.callback_data, from, message: { message_id: 101, chat },
    } } });
  };
  await assert.rejects(click('تعديل الموعد'), /Invalid date for task #1/u);
  await assert.rejects(click('2026-01-15'), /Invalid date for task #1/u);
  await run({ ...options, update: { message: { message_id: 3, chat, from, text: '١٧:٠٠',
    reply_to_message: { message_id: 101 } } } });
  assert.match(card.text, /الموعد: 2026-01-15 17:00/u);
  await run(options);
  assert.deepEqual(reads, ['fake-january-b', 'fake-january-a']);
  assert.deepEqual(writes, ['fake-january-b', 'fake-january-a']);
  await report(4);
  assert.match(messages.at(-1), /بها مشكلة: 0/u);
  assert.doesNotMatch(messages.at(-1), /التاريخ صالح الآن محليًا|لم يتأكّد تحديث الملف/u);
});
const cell = value => ({ userEnteredValue: typeof value === 'number'
  ? { numberValue: value } : { stringValue: value } });
const row = (...values) => ({ values });
const sheet = (sheetId, title, rowData) => ({
  properties: { sheetId, title, gridProperties: { rowCount: 100, columnCount: 20 } }, data: [{ rowData }],
});

function fakeWorkbook(trainerName, month, year) {
  const plan = [row(), row({}, cell(trainerName)), row()];
  for (let week = 1; week <= 4; week += 1) {
    plan.push(row(cell(`الأسبوع ${week}`)), row(cell('نوع المهمة'), cell('المطلوب بالتحديد')),
      row(), row(), row(), row());
  }
  const formula = { userEnteredValue: { formulaValue: '=B8*D8' } };
  const manual = { ...cell('ملاحظة كتبها المشرف'), note: 'مدخل يدوي' };
  const weeks = Array.from({ length: 4 }, (_, index) => {
    const rows = [row(), row(), row(), row(), row({}, cell(`${month} - ${year}`))];
    criteria.forEach((criterion, index) => rows.push(row(cell(criterion), cell(index === 2 ? 15 : 5), {}, {},
      index === 2 ? { ...formula } : { userEnteredValue: { formulaValue: `=B${index + 6}*D${index + 6}` } },
      index === 2 ? { ...manual } : {})));
    return sheet(index + 1, `الأسبوع ${index + 1}`, rows);
  });
  const workbook = { sheets: [sheet(0, `خطة المهام - شهر ${month}`, plan), ...weeks] };
  return { workbook, weeks, formula, manual };
}

function applyCellChanges(workbook, requests) {
  for (const request of requests) {
    assert.ok(request.updateCells, 'unexpected structural edit');
    const { start, rows, fields } = request.updateCells;
    const target = workbook.sheets.find(candidate => candidate.properties.sheetId === start.sheetId);
    const values = target.data[0].rowData[start.rowIndex].values;
    const current = values[start.columnIndex] ??= {};
    const next = rows[0].values[0];
    for (const field of fields.split(',')) {
      if (Object.hasOwn(next, field)) current[field] = next[field];
      else delete current[field];
    }
  }
}

test('an unmarked manual plan row is not claimed by another task with the same title', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2025-12': 'fake-plan-december' } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تقرير المحاضرات','2025-12-04T16:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id) VALUES
      (1,'test:1','a','request','أرسل تقرير المحاضرات','2025-12-03T07:00:00Z',1),
      (2,'test:2','a','reply','تم الإرسال','2025-12-04T09:00:00Z',NULL);`);
  const { workbook } = fakeWorkbook(trainer.name, 12, 2025);
  const rows = workbook.sheets[0].data[0].rowData;
  rows[5] = row({}, cell('تقرير المحاضرات'), cell('2025-12-02 18:00'), {}, cell('مهمة أخرى كتبها المشرف'));
  const manual = structuredClone(rows[5]);
  const writes = [];
  const api = { async read() { return structuredClone(workbook); },
    async write(id, requests) { writes.push(id); applyCellChanges(workbook, requests); } };
  const now = new Date('2025-12-03T14:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  const ownedRows = () => rows.filter(r => r.values?.some(value => value?.note?.includes('|plan:1|')));
  await sync();
  assert.deepEqual(rows[5], manual);
  assert.equal(ownedRows().length, 1);
  assert.equal(ownedRows()[0].values[1].userEnteredValue.stringValue, 'تقرير المحاضرات');
  assert.equal(ownedRows()[0].values[2].userEnteredValue.stringValue, '2025-12-04 18:00');

  confirmReply(db, 2, 1);
  await sync();
  await sync();
  assert.deepEqual(rows[5], manual);
  assert.equal(ownedRows().length, 1);
  assert.equal(ownedRows()[0].values[3].userEnteredValue.stringValue, 'تم التسليم قبل الموعد');
  assert.deepEqual(writes, ['fake-plan-december', 'fake-plan-december']);
});

test('a new plan task does not claim rows with manual notes or formulas outside its columns', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2025-12': 'fake-plan-december' } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تقرير الحضور','2025-12-04T16:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id)
      VALUES (1,'test:1','a','request','أرسل تقرير الحضور','2025-12-03T07:00:00Z',1);`);
  const { workbook } = fakeWorkbook(trainer.name, 12, 2025);
  const rows = workbook.sheets[0].data[0].rowData;
  rows[5] = row({}, {}, {}, {}, {}, { note: 'ملاحظة جانبية يدوية' });
  rows[6] = row({}, {}, {}, {}, {}, {}, { userEnteredValue: { formulaValue: '=1+1' } });
  const reserved = structuredClone(rows.slice(5, 7));
  const api = { async read() { return structuredClone(workbook); },
    async write(id, requests) { applyCellChanges(workbook, requests); } };
  const sync = iso => {
    const now = new Date(iso);
    return syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  };

  await sync('2025-12-03T14:00:00Z');
  assert.deepEqual(rows.slice(5, 7), reserved);
  assert.match(rows[7].values[1].note, /\|plan:1\|/u);
  assert.equal(rows[7].values[1].userEnteredValue.stringValue, 'تقرير الحضور');
  const besideTask = { note: 'ملاحظة خاصة بهذا التكليف' };
  rows[7].values[5] = besideTask;

  await sync('2025-12-04T17:00:00Z');
  assert.deepEqual(rows.slice(5, 7), reserved);
  assert.deepEqual(rows[7].values[5], besideTask);
  assert.equal(rows[7].values[3].userEnteredValue.stringValue, 'متأخر');
  assert.equal(rows.filter(r => r.values[1]?.note?.includes('|plan:1|')).length, 1);
});

test('a task marker moved to a plan separator or side column must not create a duplicate task', async t => {
  const db = openDb(); t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-private-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-private-second' } },
  ];
  loadTrainers(db, trainers);
  const books = trainers.map(trainer => fakeWorkbook(trainer.name, 1, 2026));
  const [first, second] = books, ids = trainers.map(t => t.google_sheets['2026-01']);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture task','2026-01-02T10:00:00Z'),(2,'b','private fixture other task','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:plan:1','a','request','recorded',1,'يرجى إرسال تقرير الحضور','2026-01-01T10:00:00Z'),
    (2,'fixture:plan:2','b','request','recorded',2,'يرجى إرسال تقرير الحضور','2026-01-01T10:00:00Z');`);
  const rows = first.workbook.sheets[0].data[0].rowData;
  const otherRows = second.workbook.sheets[0].data[0].rowData;
  let writes = [], now = Date.parse('2026-01-01T12:00:00Z');
  const api = {
    async read(id) { return structuredClone(books[ids.indexOf(id)].workbook); },
    async write(id, requests) { writes.push(id); applyCellChanges(books[ids.indexOf(id)].workbook, requests); },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(now), () => now);
  const status = () => sheetSyncStatus(db, ids[0], now);
  const marked = (rows, id) => rows.flatMap((r,i) =>
    r.values?.some(c => c?.note?.includes('|plan:' + id + '|')) ? [i] : []);
  const report = async message_id => {
    const m = { message_id, text: '/sync 2026-01', chat: { id: 7, type: 'private' } };
    const out = [];
    await sendSyncReport(db, trainers, m, parseSyncRequest(m), async text => out.push(text), () => now);
    const text = out.join('\n');
    assert.doesNotMatch(text, /synthetic-private|private fixture|\|plan:|[a-f0-9]{64}/u);
    return text;
  };

  await sync();
  assert.deepEqual(marked(rows, 1), [5]);
  assert.deepEqual(marked(otherRows, 2), [5]);
  const success = status().lastSuccess;
  assert.ok(success);
  // Coordinator moves the complete marked row to the gap before week 2.
  rows[8] = rows[5];
  rows[5] = row();
  const moved = structuredClone(rows);
  now += 60_000;
  db.exec("UPDATE tasks SET due_at='2026-01-03T10:00:00Z'");
  writes = [];
  await assert.rejects(sync(), /Plan task marker is outside expected task slots/u);
  assert.deepEqual(writes, [ids[1]], 'other workbook still receives its changed deadline');
  assert.deepEqual(rows, moved, 'no duplicate row or mutation to the misplaced row');
  assert.equal(status().issue.code, 'plan_marker_outside_section');
  assert.equal(status().lastSuccess, success);
  assert.match(await report(1), /ارتباط تكليف محفوظ خارج صفوف الخطة المتوقعة[^\n]+B9[^\n]+لم تُكتب تغييرات/u);

  // Move it back without deleting its linked notes and keep the manual separator.
  rows[5] = rows[8];
  rows[8] = row({ note: 'ملاحظة يدوية بين الأسبوعين' });
  now += 60_000;
  await sync();
  assert.deepEqual(writes, [ids[1], ids[0]]);
  assert.deepEqual(marked(rows, 1), [5]);
  assert.equal(rows[5].values[2].userEnteredValue.stringValue, '2026-01-03 12:00');
  assert.equal(rows[8].values[0].note, 'ملاحظة يدوية بين الأسبوعين');
  assert.equal(status().issue, undefined);

  const repairedSuccess = status().lastSuccess;
  db.exec("UPDATE tasks SET due_at='2026-01-04T10:00:00Z' WHERE id=1");
  now += 60_000;
  writes = [];
  // A copied bot marker outside columns A:E or on a header must also be reviewed.
  for (const [rowIndex, col] of [[5,5],[3,5]]) {
    const original = structuredClone(rows[rowIndex]);
    rows[rowIndex].values[col] = structuredClone(rows[5].values[1]);
    const before = structuredClone(rows);
    await assert.rejects(sync(), /Plan task marker is outside expected task slots/u);
    assert.deepEqual(writes, []);
    assert.deepEqual(rows, before);
    assert.equal(status().lastSuccess, repairedSuccess);
    rows[rowIndex] = original;
  }
  now += 60_000;
  await sync();
  assert.deepEqual(writes, [ids[0]]);
  assert.deepEqual(marked(rows, 1), [5]);
  assert.equal(rows[5].values[2].userEnteredValue.stringValue, '2026-01-04 12:00');
  assert.equal(rows[8].values[0].note, 'ملاحظة يدوية بين الأسبوعين');
});

test('weekly KPI plans keep ordered unique task titles unless the supervisor supplied a plan', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2027-01': 'fixture-kpi-plan' } };
  loadTrainers(db, [trainer]);
  const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a',?,?)");
  const request = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id)
    VALUES (?,?,'a','request',?,?,?)`);
  for (const [index, [title, text, day]] of [
    ['محاضرة ب', 'أرسل المحاضرة', '02'], ['محاضرة أ', 'أرسل المحاضرة', '02'],
    ['محاضرة ب', 'أرسل المحاضرة', '02'], ['محاضرة ثانية', 'أرسل المحاضرة', '09'],
    ['منشور الأسبوع الثاني', 'أرسل المنشور للنشر', '09'],
  ].entries()) {
    const id = index + 1;
    task.run(id, title, `2027-01-${day}T16:00:00Z`);
    request.run(id, `fixture:${id}`, text, `2027-01-${day}T08:00:00Z`, id);
  }
  const note = db.prepare(`INSERT INTO messages(message_key,trainer_id,type,review,original_text,received_at)
    VALUES (?,'a','note','recorded',?,'2027-01-09T10:00:00Z')`);
  note.run('fixture:plan', 'خطة الالتزام بالخطة ومواعيد تسليم المحاضرات للأسبوع ٢: خطة المشرف للأسبوع الثاني');
  note.run('fixture:score', 'تقييم جودة الشرح للأسبوع ١: ٨٠٪');
  const { workbook, weeks } = fakeWorkbook(trainer.name, 1, 2027);
  const first = weeks[0].data[0].rowData, second = weeks[1].data[0].rowData;
  const manual = { ...cell(0.7), note: 'درجة يدوية' };
  first[7].values[3] = structuredClone(manual);
  const now = new Date('2027-01-09T12:00:00Z');
  const api = { async read() { return structuredClone(workbook); },
    async write(_id, changes) { applyCellChanges(workbook, changes); } };
  await syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  const planAt = (rows, criterion) => rows[criterion + 5].values[2].userEnteredValue?.stringValue;
  assert.equal(planAt(first, 0), 'محاضرة ب\nمحاضرة أ');
  assert.equal(planAt(first, 4), undefined);
  assert.equal(planAt(second, 0), 'خطة المشرف للأسبوع الثاني');
  assert.equal(planAt(second, 4), 'منشور الأسبوع الثاني');
  assert.deepEqual(first[7].values[3], manual);
  assert.deepEqual(sheetSyncStatus(db, 'fixture-kpi-plan', now.getTime()).protectedScores, [{ week: 1, cell: 'D8' }]);
});

test('plan rows prefer an existing task, then the first empty row, then overflow', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2025-12': 'fixture-plan' } };
  loadTrainers(db, [trainer]);
  const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a',?,'2025-12-04T16:00:00Z')");
  const request = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id)
    VALUES (?,?,'a','request','أرسل التقرير','2025-12-03T07:00:00Z',?)`);
  const add = id => { task.run(id, `تكليف ${id}`); request.run(id, `fixture:${id}`, id); };
  add(1);
  const { workbook } = fakeWorkbook(trainer.name, 12, 2025);
  const rows = workbook.sheets[0].data[0].rowData;
  rows[5] = row(cell('صف مؤقت'));
  rows[6] = row({}, {}, {}, {}, {}, { note: 'ملاحظة يدوية محفوظة' }, { userEnteredValue: { formulaValue: '=1+1' } });
  const manual = structuredClone(rows[6]);
  const batches = [];
  const api = {
    async read() { return structuredClone(workbook); },
    async write(_id, changes) {
      batches.push(changes);
      for (const change of changes) {
        if (change.insertDimension) {
          const { startIndex, endIndex } = change.insertDimension.range;
          rows.splice(startIndex, 0, ...Array.from({ length: endIndex - startIndex }, () => row()));
        } else if (!change.copyPaste) applyCellChanges(workbook, [change]);
      }
    },
  };
  const now = new Date('2025-12-03T14:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  await sync();
  const owned = structuredClone(rows[7]);
  assert.match(owned.values[1].note, /\|plan:1\|/u);
  rows[5] = row();
  add(2);
  add(3);
  await sync();
  assert.equal(rows[5].values[1].userEnteredValue.stringValue, 'تكليف 2');
  assert.deepEqual(rows[6], manual);
  assert.equal(rows[7].values[1].userEnteredValue.stringValue, 'تكليف 3');
  assert.deepEqual(rows[8], owned);
  assert.deepEqual(batches[1].flatMap(change => change.insertDimension ? [change.insertDimension.range] : []),
    [{ sheetId: 0, dimension: 'ROWS', startIndex: 7, endIndex: 8 }]);
  await sync();
  assert.equal(batches.length, 2);
});

test('a collapsed weekly plan section never inserts tasks before its own heading', async t => {
  const db = openDb(); t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-private-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-private-second' } },
  ];
  loadTrainers(db, trainers);
  const books = trainers.map(trainer => fakeWorkbook(trainer.name, 1, 2026));
  const [first, second] = books, ids = trainers.map(t => t.google_sheets['2026-01']);
  const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,?,'private fixture task',?)");
  const request = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
    VALUES (?,?,?,'request','recorded',?,'يرجى إرسال تقرير الحضور','2026-01-01T10:00:00Z')`);
  const add = (id, trainer) => {
    task.run(id, trainer, '2026-01-02T10:00:00Z');
    request.run(id, 'fixture:plan:' + id, trainer, id);
  };
  add(1,'a'); add(2,'b');
  const plan = first.workbook.sheets[0].data[0].rowData;
  const otherPlan = second.workbook.sheets[0].data[0].rowData;
  let writes = [], inserted = [], now = Date.parse('2026-01-01T12:00:00Z');
  const api = {
    async read(id) { return structuredClone(books[ids.indexOf(id)].workbook); },
    async write(id, requests) {
      writes.push(id);
      const workbook = books[ids.indexOf(id)].workbook;
      for (const change of requests) {
        if (change.insertDimension) {
          const { sheetId, startIndex, endIndex } = change.insertDimension.range;
          const rows = workbook.sheets.find(sheet => sheet.properties.sheetId === sheetId).data[0].rowData;
          inserted.push({ id, startIndex, endIndex });
          rows.splice(startIndex, 0, ...Array.from({ length: endIndex-startIndex }, () => row()));
        } else if (!change.copyPaste) applyCellChanges(workbook, [change]);
      }
    },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(now), () => now);
  const status = () => sheetSyncStatus(db, ids[0], now);
  const marked = (rows, id) => rows.flatMap((r,i) => r.values?.some(c => c?.note?.includes('|plan:' + id + '|')) ? [i] : []);
  const heading = (week) => plan.findIndex(r => r.values?.[0]?.userEnteredValue?.stringValue === 'الأسبوع ' + week);
  const report = async message_id => {
    const m = { message_id, text: '/sync 2026-01', chat: { id: 7, type: 'private' } };
    const out = [];
    await sendSyncReport(db, trainers, m, parseSyncRequest(m), async text => out.push(text), () => now);
    const text = out.join('\n');
    assert.doesNotMatch(text, /private fixture|synthetic-private|\|plan:/u);
    return text;
  };
  // All four task-area rows deleted; week 2 follows headers immediately.
  const original = structuredClone(plan);
  plan.splice(5,4);
  await assert.rejects(sync(), /Plan week has no valid task slot/u);
  assert.equal(heading(1), 3); assert.equal(heading(2), 5);
  assert.deepEqual(writes, [ids[1]]);
  assert.deepEqual(inserted, []);
  assert.equal(status().lastSuccess, undefined);
  assert.equal(status().issue.code, 'plan_section_space');
  assert.match(await report(1), /لا يوجد صف صالح للتكليفات في قسم الخطة «الأسبوع 1»؛ لم تُكتب تغييرات/u);
  assert.deepEqual(marked(otherPlan, 2), [5]);

  // After a correct read, another manual deletion cannot erase evidence of
  // the old success or start an insertion outside the weekly slot.
  plan.splice(0, plan.length, ...structuredClone(original));
  now += 60_000;
  await sync();
  const success = status().lastSuccess;
  assert.ok(success);
  assert.deepEqual(marked(plan, 1), [5]);
  now += 60_000;
  db.exec("UPDATE tasks SET due_at='2026-01-03T10:00:00Z'");
  writes = []; inserted = [];
  const savedPlan = structuredClone(plan);
  plan.splice(5,3); // One separator remains, but there are zero task slots.
  const collapsed = structuredClone(plan);
  assert.equal(heading(2), 6);
  await assert.rejects(sync(), /Plan week has no valid task slot/u);
  assert.deepEqual(writes, [ids[1]]);
  assert.deepEqual(inserted, []);
  assert.deepEqual(plan, collapsed);
  assert.equal(status().lastSuccess, success);
  assert.equal(status().issue.code, 'plan_section_space');

  // A compact but structurally valid week (one task slot + separator)
  // still supports overflow, after its own headers.
  plan.splice(0, plan.length, ...savedPlan);
  plan.splice(6,2);
  assert.equal(heading(1), 3); assert.equal(heading(2), 7);
  plan[6] = row({ note: 'ملاحظة يدوية في الفاصل' });
  add(3,'a');
  now += 60_000;
  await sync();
  assert.deepEqual(writes, [ids[1],ids[0]]);
  assert.deepEqual(inserted, [{ id: ids[0], startIndex: 5, endIndex: 6 }]);
  assert.equal(heading(1),3); assert.equal(heading(2),8);
  assert.deepEqual(marked(plan,1),[6]);
  assert.deepEqual(marked(plan,3),[5]);
  assert.equal(plan[6].values[2].userEnteredValue.stringValue,'2026-01-03 12:00');
  assert.equal(plan[7].values[0].note,'ملاحظة يدوية في الفاصل');
  assert.equal(status().issue,undefined);
});

test('copied or mixed task markers block writes only in the ambiguous workbook', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-copied-row-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const a = { id: 'a', name: 'مدرّب أول', google_sheets: { '2025-12': 'fake-plan-copied' } };
  const b = { id: 'b', name: 'مدرّب ثان', google_sheets: { '2025-12': 'fake-plan-normal' } };
  const books = new Map([['fake-plan-copied', fakeWorkbook(a.name, 12, 2025).workbook],
    ['fake-plan-normal', fakeWorkbook(b.name, 12, 2025).workbook]]);
  const rows = books.get('fake-plan-copied').sheets[0].data[0].rowData;
  const writes = [], messages = [];
  const api = { async send(text) { messages.push(text); }, async upload() { assert.fail('unexpected OneDrive upload'); },
    sheets: { async read(id) { return structuredClone(books.get(id)); },
      async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); } } };
  const now = new Date('2025-12-03T14:00:00Z');
  const clock = () => now.getTime();
  const db = openDb(filename);
  try {
    loadTrainers(db, [a, b]);
    db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (1,'a','تقرير المحاضرات','2025-12-04T14:00:00Z'),(2,'b','تقرير الحضور','2025-12-04T14:00:00Z');
      INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id) VALUES
      (1,'req:1','a','request','أرسل تقرير المحاضرات','2025-12-03T07:00:00Z',1),
      (2,'req:2','b','request','أرسل تقرير الحضور','2025-12-03T07:00:00Z',2);`);
    await syncTrainerSheets(db, sheetTargets([a]), api.sheets, now, clock);
    db.exec("UPDATE tasks SET due_at='2025-12-05T14:00:00Z' WHERE id=1");
  } finally { db.close(); }
  assert.deepEqual(writes, ['fake-plan-copied']);
  rows[11] = structuredClone(rows[5]);
  const copied = structuredClone(rows);
  const options = { filename, trainers: [a, b], config: { chatId: 7, coordinatorId: 7 }, api, now, clock };
  await assert.rejects(run(options), /same task in B6 and B12/u);
  assert.deepEqual(writes, ['fake-plan-copied', 'fake-plan-normal']);
  assert.deepEqual(rows, copied);

  const report = message_id => run({ ...options, update: { message: {
    chat: { id: 7, type: 'private' }, from: { id: 7 }, message_id, text: '/sync',
  } } });
  await report(10);
  assert.match(messages[0], /صفّين[^\n]+B6[^\n]+B12/u);
  assert.doesNotMatch(messages[0], /fake-plan-copied|تقرير المحاضرات/u);

  const mixed = rows[11].values[0];
  mixed.note = mixed.note.replace('|plan:1|', '|plan:9|');
  await assert.rejects(run(options), /multiple tasks in B12/u);
  await report(11);
  assert.match(messages[1], /أكثر من تكليف[^\n]+B12/u);
  assert.equal(writes.length, 2);

  // The copied row can be retained as a manual row, without its copied notes.
  for (const value of rows[11].values) delete value.note;
  const manual = structuredClone(rows[11]);
  await run(options);
  await run(options);
  await report(12);
  assert.deepEqual(writes, ['fake-plan-copied', 'fake-plan-normal', 'fake-plan-copied']);
  assert.deepEqual(rows[11], manual);
  assert.equal(rows[5].values[2].userEnteredValue.stringValue, '2025-12-05 16:00');
  assert.doesNotMatch(messages[2], /B6|B12/u);
});

test('moving a confirmed reply between months writes only after confirmation and retries only the failed workbook', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-move-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const trainer = { id: 'demo', name: 'مدرب تجريبي', telegram_id: '22',
    google_sheets: { '2025-12': 'fake-december', '2026-01': 'fake-january' } };
  const books = new Map([
    ['fake-december', fakeWorkbook(trainer.name, 12, 2025).workbook],
    ['fake-january', fakeWorkbook(trainer.name, 1, 2026).workbook],
  ]);
  const cards = new Map();
  const attempts = [];
  const reads = [];
  let failJanuary = false;
  const now = new Date('2026-01-02T10:00Z');
  const chat = { id: 7, type: 'private' };
  const from = { id: 7 };
  const options = { filename: join(dir, 'tracker.sqlite'), trainers: [trainer], now,
    clock: () => now.getTime(), config: { chatId: 7, coordinatorId: 7 },
    api: {
      async card(id, view) { const key = id ?? cards.size + 101; cards.set(key, view); return key; },
      async answer() {}, async send() {}, async upload() {},
      sheets: {
        async read(id) { reads.push(id); return structuredClone(books.get(id)); },
        async write(id, requests) {
          attempts.push(id);
          if (failJanuary && id === 'fake-january') throw Error('fixture January upload failed');
          applyCellChanges(books.get(id), requests);
        },
      },
    },
  };
  const deliver = update => run({ ...options, update });
  const forward = (message_id, text, original) => deliver({ message: { chat, from, message_id, text,
    date: now.getTime() / 1000, forward_origin: { type: 'user', sender_user: { id: 22 }, date: Date.parse(original) / 1000 },
  } });
  const press = label => {
    const button = cards.get(103).reply_markup.inline_keyboard.flat().find(btn => btn.text.includes(label));
    assert.ok(button, label);
    return deliver({ callback_query: { from, id: 'click', data: button.callback_data, message: { chat, message_id: 103 } } });
  };
  const select = async id => { await press('اختيار تكليف آخر'); await press(`#${id}`); };
  const plan = (key, title) => {
    const matches = books.get(`fake-${key}`).sheets[0].data[0].rowData.filter(entry =>
      entry.values[1]?.userEnteredValue?.stringValue?.includes(title));
    assert.equal(matches.length, 1, `one plan row for ${title}`);
    return [3, 4].map(index => matches[0].values[index]?.userEnteredValue?.stringValue);
  };

  await forward(1, 'يرجى إرسال تقرير الحضور بتاريخ 2025-12-31 الساعة ١٤', '2025-12-29T10:00Z');
  await forward(2, 'يرجى إرسال تقرير الموازنة بتاريخ 2026-01-05 الساعة ١٤', '2026-01-01T10:00Z');
  await forward(3, 'تم الإرسال', '2026-01-02T09:00Z');
  await select(1);
  await press('تأكيد الربط والتعديل');
  assert.deepEqual(plan('december', 'تقرير الحضور'), ['تم التسليم متأخر', 'آخر رد مؤكّد: تم الإرسال']);
  assert.deepEqual(plan('january', 'تقرير الموازنة'), ['لم يبدأ', undefined]);

  attempts.length = 0;
  reads.length = 0;
  await select(2);
  await press('إلغاء');
  await select(2);
  assert.deepEqual(attempts, []);
  assert.deepEqual(reads, []);
  failJanuary = true;
  await assert.rejects(press('تأكيد الربط والتعديل'), /fixture January upload failed/);
  assert.deepEqual(plan('december', 'تقرير الحضور'), ['متأخر', undefined]);
  assert.deepEqual(plan('january', 'تقرير الموازنة'), ['لم يبدأ', undefined]);
  failJanuary = false;
  await run({ ...options, now: new Date('2026-01-02T10:01Z') });
  assert.deepEqual(attempts, ['fake-december', 'fake-january', 'fake-january']);
  assert.deepEqual(reads, attempts);
  assert.deepEqual(plan('december', 'تقرير الحضور'), ['متأخر', undefined]);
  assert.deepEqual(plan('january', 'تقرير الموازنة'), ['تم التسليم قبل الموعد', 'آخر رد مؤكّد: تم الإرسال']);

  // Replaying a tick from before the December deadline must not undo "overdue".
  await run({ ...options, now: new Date('2025-12-30T10:00Z') });
  assert.deepEqual(plan('december', 'تقرير الحضور'), ['متأخر', undefined]);
  assert.deepEqual(attempts, ['fake-december', 'fake-january', 'fake-january']);
  assert.deepEqual(reads, attempts);
});

function fixture(t) {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'trainer', name: 'مدرب تجريبي', google_sheets: { '2025-12': 'fake-sheet-01' } };
  const targets = sheetTargets([trainer]);
  loadTrainers(db, [trainer]);
  const date = '2025-12-03T10:00:00.000Z';
  db.prepare(`INSERT INTO messages (message_key, original_text, received_at, trainer_id, type, review)
    VALUES (?, ?, ?, ?, 'note', 'recorded')`).run(
    'test:1', 'تقييم جودة الشرح للأسبوع 2: ٨٠٪\nملاحظة من الرسالة', date, trainer.id,
  );
  const { workbook, weeks, formula, manual } = fakeWorkbook(trainer.name, 12, 2025);
  const calls = { reads: 0, batches: [] };
  let loseNextResponse = false;
  let failNextRead = false;
  const api = {
    async read(id) {
      assert.equal(id, 'fake-sheet-01');
      calls.reads += 1;
      if (failNextRead) {
        failNextRead = false;
        throw Error('fixture sheet read unavailable');
      }
      return structuredClone(workbook);
    },
    async write(id, requests) {
      assert.equal(id, 'fake-sheet-01');
      calls.batches.push(structuredClone(requests));
      applyCellChanges(workbook, requests);
      if (loseNextResponse) {
        loseNextResponse = false;
        throw Error('response lost after applying writes');
      }
    },
  };
  return {
    calls, weeks, formula, manual, db, workbook, api, targets,
    sync: () => syncTrainerSheets(db, targets, api, new Date(date), () => Date.parse(date)),
    loseNextResponse: () => { loseNextResponse = true; },
    failNextRead: () => { failNextRead = true; },
  };
}

test('a KPI marker moved outside its criterion must not duplicate a saved evaluation', async t => {
  const db = openDb(); t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-private-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-private-second' } },
  ];
  loadTrainers(db, trainers);
  const books = trainers.map(trainer => fakeWorkbook(trainer.name, 1, 2026));
  const [first, second] = books, ids = trainers.map(t => t.google_sheets['2026-01']);
  const rows = first.weeks[1].data[0].rowData;
  const otherRows = second.weeks[1].data[0].rowData;
  const note = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,'note','recorded')`);
  let now = Date.parse('2026-01-15T12:00:00Z'), writes = [];
  const add = (key, score, trainer) => note.run(key, 'تقييم جودة الشرح للأسبوع ٢: ' + score + '٪', new Date(now).toISOString(), trainer);
  add('fixture:a:1','٨٠','a');
  add('fixture:b:1','٨٠','b');
  const api = {
    async read(id) { return structuredClone(books[ids.indexOf(id)].workbook); },
    async write(id, requests) { writes.push(id); applyCellChanges(books[ids.indexOf(id)].workbook, requests); },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(now), () => now);
  const status = () => sheetSyncStatus(db, ids[0], now);
  const marked = () => rows.flatMap((r,i) => r.values?.some(c => c?.note?.includes('|kpi:2|')) ? [i] : []);
  const score = source => source[7].values[3].userEnteredValue?.numberValue;
  const report = async message_id => {
    const m = { message_id, text: '/sync 2026-01', chat: { id: 7, type: 'private' } };
    const out = [];
    await sendSyncReport(db, trainers, m, parseSyncRequest(m), async text => out.push(text), () => now);
    const text = out.join('\n');
    assert.doesNotMatch(text, /synthetic-private|٨٠٪|٦٠٪|\|kpi:|[a-f0-9]{64}/u);
    return text;
  };

  await sync();
  assert.deepEqual(marked(), [7]);
  assert.equal(score(rows), 0.8);
  const success = status().lastSuccess;
  assert.ok(success);
  // Moving the managed score down to a non-criterion row must not cause
  // a replacement score to appear while the old managed cell remains.
  rows.push(row({}, {}, {}, rows[7].values[3]));
  rows[7].values[3] = {};
  assert.deepEqual(marked(), [14]);
  const moved = structuredClone(rows);
  now += 60_000;
  add('fixture:a:2','٦٠','a');
  add('fixture:b:2','٦٠','b');
  writes = [];
  await assert.rejects(sync(), /KPI marker is outside expected criterion cells/u);
  assert.deepEqual(writes, [ids[1]]);
  assert.equal(score(otherRows), 0.6);
  assert.deepEqual(rows, moved);
  assert.equal(status().lastSuccess, success);
  assert.equal(status().issue.code, 'kpi_marker_outside_criterion');
  assert.match(await report(1), /علامة ربط محفوظة خارج خلايا معيار التقييم المتوقعة[^\n]+الأسبوع 2[^\n]+D15[^\n]+لم تُكتب تغييرات/u);

  // Repair by moving the marked cell back, not deleting the note.
  rows[7].values[3] = rows[14].values[3];
  rows[14].values[3] = { note: 'ملاحظة يدوية خارج المعايير' };
  now += 60_000;
  await sync();
  assert.deepEqual(writes, [ids[1], ids[0]]);
  assert.deepEqual(marked(), [7]);
  assert.equal(score(rows), 0.6);
  assert.equal(rows[14].values[3].note, 'ملاحظة يدوية خارج المعايير');

  const repairedSuccess = status().lastSuccess;
  now += 60_000;
  add('fixture:a:3','٧٠','a');
  writes = [];
  for (const [rowIndex,col] of [[7,1],[7,4],[4,5],[7,6]]) {
    const original = structuredClone(rows[rowIndex]);
    rows[rowIndex].values[col] = structuredClone(rows[7].values[3]);
    const before = structuredClone(rows);
    await assert.rejects(sync(), /KPI marker is outside expected criterion cells/u);
    assert.deepEqual(writes, []);
    assert.deepEqual(rows, before);
    assert.equal(status().lastSuccess, repairedSuccess);
    rows[rowIndex] = original;
  }
  now += 60_000;
  await sync();
  assert.deepEqual(writes, [ids[0]]);
  assert.deepEqual(marked(), [7]);
  assert.equal(score(rows), 0.7);
  assert.deepEqual(rows[7].values[4], first.formula);
  assert.deepEqual(rows[7].values[5], first.manual);
  assert.equal(rows[14].values[3].note, 'ملاحظة يدوية خارج المعايير');
  assert.equal(status().issue, undefined);
});

test('a KPI marker moved into the active plan tab must not duplicate a saved score across tabs', async t => {
  const db = openDb(); t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-private-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-private-second' } },
  ];
  loadTrainers(db, trainers);
  const books = trainers.map(trainer => fakeWorkbook(trainer.name, 1, 2026));
  const [first, second] = books, ids = trainers.map(t => t.google_sheets['2026-01']);
  const plan = first.workbook.sheets[0].data[0].rowData;
  const week = first.weeks[1].data[0].rowData;
  const otherWeek = second.weeks[1].data[0].rowData;
  const note = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,'note','recorded')`);
  let now = Date.parse('2026-01-15T12:00:00Z'), writes = [];
  const add = (key, score, trainer) => note.run(key, 'تقييم جودة الشرح للأسبوع ٢: ' + score + '٪', new Date(now).toISOString(), trainer);
  add('fixture:a:1','٨٠','a');
  add('fixture:b:1','٨٠','b');
  const api = {
    async read(id) { return structuredClone(books[ids.indexOf(id)].workbook); },
    async write(id, requests) { writes.push(id); applyCellChanges(books[ids.indexOf(id)].workbook, requests); },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(now), () => now);
  const status = () => sheetSyncStatus(db, ids[0], now);
  const marked = rows => rows.flatMap((r,i) => r.values?.some(c => c?.note?.includes('|kpi:2|')) ? [i] : []);
  const score = rows => rows[7].values[3].userEnteredValue?.numberValue;
  const report = async message_id => {
    const m = { message_id, text: '/sync 2026-01', chat: { id: 7, type: 'private' } };
    const out = [];
    await sendSyncReport(db, trainers, m, parseSyncRequest(m), async text => out.push(text), () => now);
    const text = out.join('\n');
    assert.doesNotMatch(text, /synthetic-private|٨٠٪|٦٠٪|\|kpi:|[a-f0-9]{64}/u);
    return text;
  };

  await sync();
  assert.deepEqual(marked(week), [7]);
  assert.equal(score(week), 0.8);
  const success = status().lastSuccess;
  assert.ok(success);
  // Cut/paste the marked score into the separator on the active plan.
  plan[8] = row({}, {}, {}, week[7].values[3]);
  week[7].values[3] = {};
  assert.deepEqual(marked(plan), [8]);
  const moved = structuredClone(first.workbook);
  now += 60_000;
  add('fixture:a:2','٦٠','a');
  add('fixture:b:2','٦٠','b');
  writes = [];
  await assert.rejects(sync(), /KPI marker is on the active plan tab/u);
  assert.deepEqual(writes, [ids[1]]);
  assert.equal(score(otherWeek), 0.6);
  assert.deepEqual(first.workbook, moved);
  assert.equal(status().lastSuccess, success);
  assert.equal(status().issue.code, 'plan_kpi_marker');
  assert.match(await report(1), /علامة تقييم محفوظة في تبويب خطة المهام[^\n]+B9[^\n]+لم تُكتب تغييرات/u);

  // Repair only the misplaced cell, leaving a manual number and note.
  // A deliberate archive copy of the old KPI tab is not a live target.
  const archive = structuredClone(first.weeks[1]);
  archive.properties = { ...archive.properties, sheetId: 20, title: 'أرشيف الأسبوع الثاني' };
  archive.data[0].rowData[7].values[3] = structuredClone(plan[8].values[3]);
  first.workbook.sheets.push(archive);
  const archiveBefore = structuredClone(archive);
  week[7].values[3] = plan[8].values[3];
  const manual = { ...cell(42), note: 'ملاحظة يدوية في الفاصل' };
  plan[8].values[3] = manual;
  now += 60_000;
  await sync();
  assert.deepEqual(writes, [ids[1], ids[0]]);
  assert.deepEqual(marked(week), [7]);
  assert.deepEqual(marked(plan), []);
  assert.equal(score(week), 0.6);
  assert.deepEqual(plan[8].values[3], manual);
  assert.deepEqual(archive, archiveBefore);
  assert.equal(status().issue, undefined);

  const repairedSuccess = status().lastSuccess;
  now += 60_000;
  add('fixture:a:3','٧٠','a');
  writes = [];
  for (const [index,col] of [[5,3],[5,6]]) {
    const original = structuredClone(plan[index]);
    plan[index].values[col] = structuredClone(week[7].values[3]);
    const before = structuredClone(first.workbook);
    await assert.rejects(sync(), /KPI marker is on the active plan tab/u);
    assert.deepEqual(writes, []);
    assert.deepEqual(first.workbook, before);
    assert.equal(status().lastSuccess, repairedSuccess);
    plan[index] = original;
  }
  now += 60_000;
  await sync();
  assert.deepEqual(writes, [ids[0]]);
  assert.equal(score(week), 0.7);
  assert.deepEqual(marked(plan), []);
  assert.deepEqual(marked(week), [7]);
  assert.deepEqual(week[7].values[4], first.formula);
  assert.deepEqual(week[7].values[5], first.manual);
  assert.deepEqual(plan[8].values[3], manual);
  assert.deepEqual(archive, archiveBefore);
  assert.equal(status().issue, undefined);
});

test('the Arabic KPI message fills only the correct score, preserving formula and manual notes', async t => {
  const { sync, calls, weeks, formula, manual } = fixture(t);
  await sync();
  assert.equal(calls.batches.length, 1);
  assert.equal(calls.batches[0].length, 1);
  const { start } = calls.batches[0][0].updateCells;
  assert.deepEqual(start, { sheetId: 2, rowIndex: 7, columnIndex: 3 });
  const values = weeks[1].data[0].rowData[7].values;
  assert.deepEqual(values[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(values[4], formula);
  assert.deepEqual(values[5], manual);
  assert.equal(values[1].userEnteredValue.numberValue * values[3].userEnteredValue.numberValue, 12);
  assert.deepEqual(weeks[0].data[0].rowData[7].values[3], {});
});

test('KPI reconciliation preserves manual note lines and edited scores', async t => {
  const { db, sync, weeks, formula, manual } = fixture(t);
  const status = () => sheetSyncStatus(db, 'fake-sheet-01').protectedScores;
  const add = (key, week, score) => db.prepare(`INSERT INTO messages
    (message_key, original_text, received_at, trainer_id, type, review)
    VALUES (?,?,'2025-12-03T10:00:00Z','trainer','note','recorded')`)
    .run(key, `تقييم جودة الشرح للأسبوع ${week}: ${score}٪`);
  const set = (key, week, score) => db.prepare('UPDATE messages SET original_text=? WHERE message_key=?')
    .run(`تقييم جودة الشرح للأسبوع ${week}: ${score}٪`, key);
  add('fixture:kpi:manual', 3, 60);
  await sync();

  const values = weeks[1].data[0].rowData[7].values;
  const managed = values[3];
  const edited = weeks[2].data[0].rowData[7].values[3];
  const managedNote = 'ملاحظة تجريبية | للمتابعة\nالسطر الثاني';
  const editedNote = 'توضيح الدرجة اليدوية';
  managed.note += '\n' + managedNote;
  edited.note += '\r\n' + editedNote;
  edited.userEnteredValue = { numberValue: 0.55 };
  const manualCell = structuredClone(edited);
  set('test:1', 2, 90);
  set('fixture:kpi:manual', 3, 75);
  await sync();
  assert.deepEqual(managed.userEnteredValue, { numberValue: 0.9 });
  assert.match(managed.note, /^متابعة المدربين\|kpi:\d+\|[a-f0-9]{64}\n/u);
  assert.equal(managed.note.slice(managed.note.indexOf('\n') + 1), managedNote);
  assert.deepEqual(edited, manualCell);
  assert.deepEqual(status(), [{ week: 3, cell: 'D8' }]);

  db.prepare('DELETE FROM messages WHERE message_key IN (?,?)').run('test:1', 'fixture:kpi:manual');
  await sync();
  assert.deepEqual(managed, { note: managedNote });
  assert.deepEqual(edited, { userEnteredValue: { numberValue: 0.55 }, note: editedNote });
  assert.equal(status(), undefined);

  add('fixture:kpi:new', 2, 85);
  await sync();
  assert.deepEqual(managed, { note: managedNote }, 'standalone manual notes protect their cell');
  assert.deepEqual(status(), [{ week: 2, cell: 'D8', nonNumeric: true }]);
  assert.deepEqual(values[4], formula);
  assert.deepEqual(values[5], manual);
});

test('an unrecognized suffix on a KPI marker prevents cleanup of that cell only', async t => {
  const { db, sync, weeks, targets, api, calls } = fixture(t);
  const add = (key, week) => db.prepare(`INSERT INTO messages
    (message_key, original_text, received_at, trainer_id, type, review)
    VALUES (?,?,'2025-12-03T10:00:00Z','trainer','note','recorded')`)
    .run(key, `تقييم جودة الشرح للأسبوع ${week}: ٦٠٪`);
  add('fixture:kpi:pipe', 3);
  add('fixture:kpi:clean', 4);
  await sync();
  const score = week => weeks[week - 1].data[0].rowData[7].values[3];
  score(2).note += ' ملاحظة تجريبية في السطر نفسه';
  score(3).note += '|نص تجريبي بعد الفاصل';
  const originals = [2, 3].map(week => structuredClone(score(week)));

  db.prepare('UPDATE messages SET original_text=? WHERE message_key=?')
    .run('تقييم جودة الشرح للأسبوع 3: ٧٠٪', 'fixture:kpi:pipe');
  await sync();
  assert.deepEqual(score(3), originals[1]);
  assert.deepEqual(sheetSyncStatus(db, 'fake-sheet-01').protectedScores, [{ week: 3, cell: 'D8' }]);

  db.prepare('DELETE FROM messages WHERE message_key IN (?,?,?)')
    .run('test:1', 'fixture:kpi:pipe', 'fixture:kpi:clean');
  await sync();
  assert.deepEqual([2, 3].map(score), originals);
  assert.deepEqual(score(4), {}, 'cleanup still removes a value with a valid, unchanged marker');
  assert.deepEqual(sheetSyncStatus(db, 'fake-sheet-01').protectedScores, [2, 3]
    .map(week => ({ week, cell: 'D8', staleMalformed: true })));
  const report = async message_id => {
    let reply;
    await sendSyncReport(db, targets.map(target => target.trainer), { message_id, chat: { id: 7, type: 'private' } },
      { month: '' }, async text => { reply = text; }, () => Date.parse('2025-12-03T11:00:00Z'));
    return reply;
  };
  const beforeReport = calls.reads;
  const reply = await report(301);
  assert.match(reply, /درجات قديمة بقيت للمراجعة بسبب ملاحظة ربط غير واضحة[^\n]+D8 \(الأسبوع 2\)[^\n]+D8 \(الأسبوع 3\)/u);
  assert.doesNotMatch(reply, /ملاحظة تجريبية|نص تجريبي|fake-sheet-01|0\.8|0\.6|أُبقيت درجات يدوية/u);
  assert.equal(calls.reads, beforeReport, '/sync does not read the workbook');

  score(2).note = 'توضيح يدوي فقط'; // Supervisor removes the malformed bot line.
  delete score(3).userEnteredValue;
  const now = new Date('2025-12-03T11:00:00Z');
  const check = () => syncTrainerSheets(db, targets, api, now, () => now.getTime(), { recheckProtectedCells: true });
  const beforeRecheck = calls.batches.length;
  await check();
  assert.equal(calls.reads, beforeReport + 1);
  assert.equal(calls.batches.length, beforeRecheck, 'repair is observed without rewriting either standalone cell');
  assert.equal(sheetSyncStatus(db, 'fake-sheet-01').protectedScores, undefined);
  assert.doesNotMatch(await report(302), /درجات قديمة بقيت للمراجعة/u);
});

test('a KPI report written in January can name December without touching the January workbook', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي',
    google_sheets: { '2026-12': 'fake-december', '2027-01': 'fake-january' } };
  loadTrainers(db, [trainer]);
  const december = fakeWorkbook(trainer.name, 12, 2026);
  const january = fakeWorkbook(trainer.name, 1, 2027);
  const books = new Map([['fake-december', december.workbook], ['fake-january', january.workbook]]);
  const received = '2026-12-31T22:10:00Z'; // 00:10 on January 1 in Jerusalem.
  const now = new Date(received);
  const targets = sheetTargets([trainer]);
  const reads = [], writes = [];
  const api = {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  };
  const sync = (scope = targets) => syncTrainerSheets(db, scope, api, now, () => now.getTime());
  let counter = 0;
  const insert = db.prepare(`INSERT INTO messages(message_key,original_text,original_at,received_at,trainer_id,type,review)
    VALUES(?,?,?,?,'a','note','recorded')`);
  const archive = (text, authored = received) => insert.run(`kpi:${++counter}`, text, authored, received);
  const text = 'تقييم جودة الشرح للأسبوع ٤، شهر: ٢٠٢٦–١٢ بنسبة ٨٠٫٥٪.';
  assert.equal(classify(text), 'note');
  assert.equal(explicitKpiMonth(text), '2026-12');
  archive(text);
  archive('تقييم جودة التلاخيص للأسبوع 4,شهر 2026‑12: 60٪۔\nتفصيل تجريبي للتقييم');
  const plan = 'خُطّة جودة التلاخيص شهر：٢٠٢٦-١٢، للأسبوع：٣： أضِف  مثالًا إلى الملخّص';
  assert.equal(classify(plan), 'note');
  archive(plan);
  for (const bad of [
    'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٣: ١٠٪',
    'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢ شهر ٢٠٢٧-٠١: ٢٠٪',
    'تقييم جودة الشرح شهر ٢٠٢٦-١٢: ٣٠٪',
    'تقييم جودة الشرح للأسبوع ٤ للأسبوع ١ شهر ٢٠٢٦-١٢: ٤٠٪',
    'تقييم جودة الشرح للأسبوع ٤، شهر ٢٠٢٦-١٣: ٤٥٪.',
    'تقييم جودة الشرح للأسبوع ٤، شهر ٢٠٢٦-١٢، شهر ٢٠٢٧-٠١: ٥٠٪.',
    'تقييم جودة الشرح للأسبوع ٤,٥ شهر ٢٠٢٦-١٢: ٥٥٪.',
    'تقييم جودة الشرح للأسبوع ٤، للأسبوع ١، شهر ٢٠٢٦-١٢: ٥٩٪.',
    'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٩٠٪؟',
    'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٩٥٪. أو ١٠٠٪.',
    'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ١٠١٪.',
    'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: -٨٠٪.',
    'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٥٪. مسودة',
  ]) {
    assert.notEqual(classify(bad), 'note', bad);
    assert.equal(explicitKpiMonth(bad), undefined, bad);
    archive(bad); // Even a manual reclassification must not send it to a workbook.
  }
  const untouchedJanuary = structuredClone(january.workbook);
  await sync(targets.filter(target => target.month === '2027-01'));
  assert.deepEqual(writes, [], 'no fallback when December is not connected');
  await sync();
  assert.deepEqual(reads, ['fake-december']);
  assert.deepEqual(writes, ['fake-december']);
  assert.deepEqual(january.workbook, untouchedJanuary);
  const row = (book, week, index) => book.weeks[week - 1].data[0].rowData[index].values;
  assert.deepEqual(row(december, 4, 7)[3].userEnteredValue, { numberValue: 0.805 });
  assert.deepEqual(row(december, 4, 8)[3].userEnteredValue, { numberValue: 0.6 });
  assert.deepEqual(row(december, 4, 8)[5].userEnteredValue, { stringValue: 'تفصيل تجريبي للتقييم' });
  assert.deepEqual(row(december, 3, 8)[2].userEnteredValue, { stringValue: 'أضِف  مثالًا إلى الملخّص' });
  assert.deepEqual(row(december, 4, 7)[4], december.formula);
  assert.deepEqual(row(december, 4, 7)[5], december.manual);
  assert.equal(db.prepare("SELECT original_text FROM messages WHERE message_key='kpi:1'").get().original_text, text);

  archive('تقييم جودة الشرح للأسبوع: ٣: ٧٠٪', '2026-12-31T21:59:00Z');
  archive('ملاحظة جودة التلاخيص للأسبوع: ٢: يشمل مقارنة مع شهر ٢٠٢٦-١٢');
  await sync();
  assert.deepEqual(row(december, 3, 7)[3].userEnteredValue, { numberValue: 0.7 });
  assert.deepEqual(row(january, 2, 8)[5].userEnteredValue, { stringValue: 'يشمل مقارنة مع شهر ٢٠٢٦-١٢' });
  assert.deepEqual(row(january, 4, 7)[3], {});
});

for (const hidden of [false, true]) test(
  `a forwarded KPI uses the named workbook after trainer selection (hidden sender=${hidden})`, async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرب تجريبي', telegram_id: 42,
    google_sheets: { '2026-12': 'fixture-december', '2027-01': 'fixture-january' } };
  loadTrainers(db, [trainer]);
  const now = new Date('2026-12-31T22:10:00Z'); // January in Jerusalem.
  const date = now.getTime() / 1000;
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const text = hidden ? 'تقييم جودة التلاخيص شهر ٢٠٢٦-١٢، للأسبوع: الرابع: ٪\u061c٨٥.'
    : 'تقييم جودة التلاخيص للأسبوع الرابع، شهر ٢٠٢٦-١٢: ٨٥٪.';
  const origin = hidden ? { type: 'hidden_user', sender_user_name: trainer.name, date }
    : { type: 'user', sender_user: { id: 42 }, date };
  let card;
  const bot = { async card(_id, value) { card = value; return 101; }, async answer() {} };
  const deliver = update => handleUpdate(db, update, { chatId: 7, coordinatorId: 7 }, bot, now);
  const archive = () => ({ ...db.prepare('SELECT type, review, trainer_id, original_text FROM messages').get() });
  const { workbook, weeks, manual, formula } = fakeWorkbook(trainer.name, 12, 2026);
  const reads = [], writes = [];
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), {
    async read(id) { reads.push(id); assert.equal(id, 'fixture-december'); return structuredClone(workbook); },
    async write(id, requests) { writes.push(id); applyCellChanges(workbook, requests); },
  }, now, () => now.getTime());

  await deliver({ message: { message_id: 1, chat, from, date, text, forward_origin: origin } });
  assert.match(card.text, /فترة التقييم المحدّدة: 2026-12 · الأسبوع 4/u);
  if (hidden) {
    const pending = { type: 'note', review: 'pending', trainer_id: null, original_text: text };
    assert.deepEqual(archive(), pending, 'a hidden sender display name does not identify a trainer');
    const choice = card.reply_markup.inline_keyboard.flat().find(button => button.text.includes('(a)'));
    assert.ok(choice, 'the coordinator can choose the trainer on the card');
    const press = (id, from, chat) => deliver({ callback_query: {
      id, from, data: choice.callback_data, message: { chat, message_id: 101 },
    } });
    await press('wrong-sender', { id: 8 }, chat);
    await press('group', from, { id: 7, type: 'group' });
    assert.deepEqual(archive(), pending);
    await sync();
    assert.deepEqual([reads, writes], [[], []], 'unassigned scores do not start workbook reads or writes');
    await press('confirmed', from, chat);
    assert.match(card.text, /فترة التقييم المحدّدة: 2026-12 · الأسبوع 4/u);
  }
  assert.deepEqual(archive(), { type: 'note', review: 'recorded', trainer_id: 'a', original_text: text });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tasks').get().count, 0);
  await sync();
  await sync();
  assert.deepEqual([reads, writes], [['fixture-december'], ['fixture-december']]);
  const quality = weeks[3].data[0].rowData[7].values;
  assert.deepEqual(quality[4], formula);
  assert.deepEqual(quality[5], manual);
  assert.deepEqual(weeks[3].data[0].rowData[8].values[3].userEnteredValue, { numberValue: 0.85 });
});

test('duplicate workbook mappings identify both trainer and month pairs without showing the workbook ID', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainers = [
    { id: 'north', name: 'أحمد', google_sheets: { '2026-01': 'fixture-workbook-private-id' } },
    { id: 'south', name: 'سارة', google_sheets: { '2026-02': 'fixture-workbook-private-id' } },
  ];
  loadTrainers(db, trainers);
  assert.throws(() => sheetTargets(trainers), error => {
    assert.match(error.message, /north.*2026-01.*south.*2026-02/u);
    assert.doesNotMatch(error.message, /fixture-workbook-private-id/u);
    return true;
  });
  const replies = [];
  await sendSyncReport(db, trainers, { chat: { id: 7 }, message_id: 9 }, { month: '' },
    async text => { replies.push(text); }, () => Date.parse('2026-02-01T12:00:00Z'));
  assert.match(replies[0], /نفس ملف Google Sheets مربوط.*north.*2026-01.*south.*2026-02/u);
  assert.doesNotMatch(replies[0], /fixture-workbook-private-id/u);

  trainers[1].google_sheets['2026-02'] = 'fixture-other-workbook';
  assert.equal(sheetTargets(trainers).length, 2);
});

test('a scoped status explains that an unrelated duplicate stops the entire scheduled Sheets sync', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-duplicate-hold-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const trainers = [
    { id: 'selected', name: 'مدرّب تجريبي', google_sheets: { '2026-01': 'fixture-valid-january' } },
    { id: 'north', name: 'أحمد', google_sheets: { '2026-03': 'fixture-duplicate-private' } },
    { id: 'south', name: 'سارة', google_sheets: { '2026-04': 'fixture-duplicate-private' } },
  ];
  const replies = [];
  const noSheetsCall = () => assert.fail('duplicate mappings must stop Sheets before provider access');
  const options = {
    filename: join(dir, 'tracker.sqlite'), trainers,
    config: { chatId: '7', coordinatorId: '7' }, clock: () => Date.parse('2026-02-01T09:00:00Z'),
    api: { async send(text) { replies.push(text); }, sheets: { read: noSheetsCall, write: noSheetsCall } },
  };
  await assert.rejects(run(options), /Duplicate Google Sheets mapping for north.*south/u);
  const ask = (message_id, text) => run({ ...options, update: { message: {
    message_id, text, chat: { id: 7, type: 'private' }, from: { id: 7 },
  } } });
  await ask(9, '/sync ٢٠٢٦-٠١ id selected');
  await ask(10, '/sync');
  for (const report of replies.slice(-2)) {
    assert.match(report, /توقّفت المزامنة المجدولة لكل ملفات Google Sheets حتى تصحيح الربط/u);
    assert.match(report, /نفس ملف Google Sheets مربوط.*north.*2026-03.*south.*2026-04/u);
    assert.doesNotMatch(report, /fixture-|آخر نجاح مؤكّد/u);
  }
  assert.equal(replies.slice(-2).length, 2);
});

test('unsupported subject routing identifies the affected trainer and month in a scoped status', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-subject-hold-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const trainers = [
    { id: 'selected', name: 'مدرّب تجريبي', google_sheets: { '2026-01': 'fixture-valid-january' } },
    { id: 'other', name: 'مدرّب آخر', google_sheets: { '2026-03': { 'private-subject': 'private-workbook' } } },
  ];
  const replies = [];
  const noSheetsCall = () => assert.fail('invalid mapping must not reach Google Sheets');
  const options = {
    filename: join(dir, 'tracker.sqlite'), trainers,
    config: { chatId: '7', coordinatorId: '7' }, clock: () => Date.parse('2026-02-01T09:00:00Z'),
    api: { async send(text) { replies.push(text); }, sheets: { read: noSheetsCall, write: noSheetsCall } },
  };
  await assert.rejects(run(options), /subject routing is not supported/u);
  for (const [message_id, text] of [[9, '/sync ٢٠٢٦-٠١ id selected'], [10, '/sync']]) {
    await run({ ...options, update: { message: { message_id, text, chat: { id: 7, type: 'private' }, from: { id: 7 } } } });
    const report = replies.at(-1);
    assert.match(report, /ربط حسب المادة غير مدعوم[^\n]+id other[^\n]+2026-03/u);
    assert.match(report, /توقّفت المزامنة المجدولة لكل ملفات Google Sheets حتى تصحيح الربط/u);
    assert.doesNotMatch(report, /private-subject|private-workbook|fixture-valid-january|لا توجد ملفات Google Sheets مرتبطة/u);
  }

  const seeded = openDb(options.filename);
  try {
    seeded.exec(`INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review,task_id) VALUES
      (11,'fixture:11','2026-01-12T10:00:00Z','أرسل التقرير التجريبي','selected','request','recorded',11),
      (12,'fixture:12','2026-03-12T10:00:00Z','أرسل الملف غير المرتبط','other','request','recorded',12);
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (11,'selected','التقرير التجريبي','2026-01-12T12:00:00Z'),
      (12,'other','الملف غير المرتبط','2026-03-12T12:00:00Z');`);
  } finally { seeded.close(); }
  const workbook = fakeWorkbook(trainers[0].name, 1, 2026).workbook;
  const plan = workbook.sheets[0].data[0].rowData;
  const manual = plan.find(row => row.values[0]?.userEnteredValue?.stringValue === 'الأسبوع 2');
  manual.values[5] = { note: 'fixture manual note' };
  const calls = [];
  const repaired = [trainers[0], { ...trainers[1], google_sheets: {} }];
  await run({ ...options, trainers: repaired, api: {
    async send() {},
    sheets: {
      async read(id) { calls.push(['read', id]); return structuredClone(workbook); },
      async write(id, requests) { calls.push(['write', id]); applyCellChanges(workbook, requests); },
    },
  } });
  assert.deepEqual(calls, [['read', 'fixture-valid-january'], ['write', 'fixture-valid-january']]);
  assert.ok(plan.some(row => row.values[1]?.note?.includes('plan:11')));
  assert.ok(plan.every(row => !row.values[1]?.note?.includes('plan:12')));
  assert.equal(manual.values[5].note, 'fixture manual note');
  const checked = openDb(options.filename);
  try {
    assert.equal(checked.prepare('SELECT due_at FROM tasks WHERE id=12').get().due_at, '2026-03-12T12:00:00Z');
    assert.equal(checked.prepare('SELECT task_id FROM messages WHERE id=12').get().task_id, 12);
  } finally { checked.close(); }
});

test('Sheets status identifies invalid mapping fields without exposing their raw values', async t => {
  const db = openDb();
  t.after(() => db.close());
  const prefix = /إعدادات ربط Google Sheets غير صالحة للمدرّب id fixture/u;
  const cases = [
    ['private-malformed-shape', /قائمة ملفات شهرية/u, false],
    [{ 'private-invalid-month': 'fixture-otherwise-valid' }, /صيغة شهر غير صالحة[^\n]+YYYY-MM/u, false],
    [{ '2026-04': 'private workbook value' }, /معرّف الملف غير صالح لشهر 2026-04/u, true],
  ];
  let message_id = 42;
  for (const [google_sheets, detail, validMonth] of cases) {
    const trainers = [{ id: 'fixture', name: 'مدرب خاص', google_sheets }];
    let report;
    await sendSyncReport(db, trainers, { chat: { id: 7 }, message_id: message_id++ },
      { month: '2026-01', localId: 'fixture' }, async text => { report = text; }, () => Date.parse('2026-02-01T09:00:00Z'));
    assert.match(report, prefix);
    assert.match(report, detail);
    assert.match(report, /توقّفت المزامنة المجدولة لكل ملفات Google Sheets/u);
    assert.doesNotMatch(report, /private-|private workbook value|fixture-otherwise-valid|مدرب خاص/u);
    if (!validMonth) assert.doesNotMatch(report, /2026-04/u);
  }
});

test('plan review leads to a safe mapping diagnosis and works after the bad entry is removed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-plan-mapping-recovery-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainer = { id: 'fixture', name: 'مدرّب تجريبي', google_sheets: { '2026-03': 'fixture-valid-march' } };
  const bad = { ...trainer, google_sheets: { ...trainer.google_sheets, '2026-04': 'private workbook value' } };
  const db = openDb(filename);
  t.after(() => db.close());
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review,task_id) VALUES
    (1,'fixture:1','2026-03-30T10:00:00Z','طلب تجريبي مخفي','fixture','request','recorded',1);
    INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
    (1,'fixture','عنوان تجريبي مخفي','2026-04-01T12:00:00Z','2026-04-01T12:00:00Z');`);
  const saved = () => [db.prepare('SELECT * FROM tasks').all(), db.prepare('SELECT * FROM messages').all()];
  const before = saved(), replies = [];
  const config = { chatId: 7, coordinatorId: 7 };
  const clock = () => Date.parse('2026-04-01T10:00:00Z');
  const command = async (message_id, text, current = bad) => {
    await run({ filename, trainers: [current], clock, now: new Date(clock()), config,
      update: { message: { message_id, text, chat: { id: 7, type: 'private' }, from: { id: 7 } } },
      api: {
        async send(text) { replies.push(text); },
        async card() { assert.fail('a report must not reopen a card'); },
        async upload() { assert.fail('a report must not start an upload'); },
        get sheets() { assert.fail('a report must not access Sheets'); },
      },
    });
    const reply = replies.at(-1);
    assert.doesNotMatch(reply, /private workbook value|fixture-valid-march|طلب تجريبي مخفي|عنوان تجريبي مخفي/u);
    return reply;
  };
  const preview = '/planpreview ١', missing = '/planmissing ٢٠٢٦-٠٤ id fixture';
  for (const [index, text] of [preview, missing].entries()) {
    assert.match(await command(11 + index, text), /تعذّر التحقّق من ربط ملفات الخطة[^\n]+\/sync/u);
  }
  assert.match(await command(13, '/sync ٢٠٢٦-٠٤ id fixture'), /id fixture[^\n]+معرّف الملف غير صالح لشهر 2026-04/u);
  assert.match(await command(14, preview, trainer), /2026-04[^]*\/planmissing 2026-04 id fixture/u);
  assert.match(await command(15, missing, trainer), /\/task 1[^\n]+\/planpreview 1/u);
  assert.deepEqual(saved(), before);
});

test('a reused workbook never reports the old mapping success as the new month', async t => {
  const db = openDb();
  t.after(() => db.close());
  const id = 'fixture-moved-workbook';
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2026-12': id } };
  loadTrainers(db, [trainer]);
  const put = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,?,'a','note','recorded')`);
  put.run('december', 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪', '2026-12-30T09:00:00Z');
  put.run('january', 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٧-٠١: ٧٠٪', '2027-01-02T09:00:00Z');
  let wall = Date.parse('2027-01-02T11:00:00Z');
  let workbook = fakeWorkbook(trainer.name, 12, 2026).workbook;
  const writes = [], reads = [];
  let loseNextWrite = false;
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), {
    async read() { reads.push(id); return structuredClone(workbook); },
    async write(spreadsheetId, changes) {
      writes.push(spreadsheetId);
      applyCellChanges(workbook, changes);
      if (loseNextWrite) {
        loseNextWrite = false;
        throw Error('fixture December write response lost');
      }
    },
  }, new Date(wall), () => wall);
  const status = async (message_id, month) => {
    let saved;
    await sendSyncReport(db, [trainer], { message_id, chat: { id: 7 } }, { month }, async text => { saved = text; }, () => wall);
    assert.doesNotMatch(saved, /fixture-moved-workbook/u);
    return saved;
  };
  await sync();
  assert.match(await status(11, '2026-12'), /آخر نجاح مؤكّد: 2027-01-02 13:00/u);
  const settings = db.prepare('SELECT value FROM settings WHERE key=?');
  const statusKey = `google_sheets_status:${id}`, progressKey = `google_sheets:${id}`;
  const confirmed = JSON.parse(settings.get(statusKey).value);
  const { mapping, ...legacy } = confirmed;
  const progress = settings.get(progressKey).value;
  db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify(legacy), statusKey);
  const qualifier = /لا يشمل الكتابة غير المؤكّدة/u;
  const switchProgress = db.prepare('UPDATE settings SET value=? WHERE key=?');
  switchProgress.run('pending', progressKey);
  const unbound = await status(15, '2026-12');
  assert.match(unbound, /آخر نجاح سابق: 2027-01-02 13:00؛ لم يُتحقّق من مطابقته للربط الحالي/u);
  assert.match(unbound, /آخر كتابة بلا تأكيد محفوظ/u);
  assert.doesNotMatch(unbound, /آخر نجاح مؤكّد/u);
  assert.doesNotMatch(unbound, qualifier);
  assert.equal(settings.get(progressKey).value, 'pending');
  switchProgress.run(progress, progressKey);
  assert.deepEqual(JSON.parse(settings.get(statusKey).value), legacy, 'the report stays read-only');
  await sync();
  assert.deepEqual(JSON.parse(settings.get(statusKey).value), { ...legacy, mapping });
  assert.equal(settings.get(progressKey).value, progress);
  assert.deepEqual(reads, [id], 'binding an unchanged legacy result requires no new read');
  assert.deepEqual(writes, [id], 'binding an unchanged legacy result requires no new write');
  put.run('december-change', 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٩٠٪', '2026-12-31T09:00:00Z');
  loseNextWrite = true;
  await assert.rejects(sync(), /fixture December write response lost/u);
  assert.equal(settings.get(progressKey).value, 'pending');
  const decemberPending = await status(16, '2026-12');
  assert.match(decemberPending, /آخر نجاح مؤكّد: 2027-01-02 13:00/u);
  assert.match(decemberPending, qualifier);
  assert.doesNotMatch(decemberPending, /٩٠٪|fixture December/u);
  trainer.google_sheets = { '2027-01': id };
  wall += 60_000;
  const held = await status(12, '2027-01');
  assert.match(held, /تغيّر ربط الملف؛ لم يُؤكّد نجاح المزامنة للربط الحالي/u);
  assert.doesNotMatch(held, /آخر نجاح مؤكّد|2027-01-02 13:00|٩٠٪/u);
  assert.doesNotMatch(held, qualifier);
  assert.match(held, /في هذا الملف كتابة سابقة بلا تأكيد محفوظ؛ لم يُتحقّق منها بعد/u);
  assert.equal(settings.get(progressKey).value, 'pending', 'the report must not consume an unconfirmed write');
  assert.deepEqual(reads, [id, id], 'neither report reads Google Sheets');
  assert.deepEqual(writes, [id, id]);
  await assert.rejects(sync());
  const failed = await status(13, '2027-01');
  assert.doesNotMatch(failed, /آخر نجاح مؤكّد/u);
  assert.doesNotMatch(failed, qualifier);
  assert.deepEqual(writes, [id, id]);
  workbook = fakeWorkbook(trainer.name, 1, 2027).workbook;
  wall += 60_000;
  await sync();
  const verified = await status(14, '2027-01');
  assert.match(verified, /آخر نجاح مؤكّد: 2027-01-02 13:02/u);
  assert.doesNotMatch(verified, /بلا تأكيد محفوظ/u);
  assert.doesNotMatch(verified, qualifier);
  assert.deepEqual(writes, [id, id, id]);
});

test('a failed check cannot promote a legacy Sheets success to the current mapping', async t => {
  const { db, targets, calls, sync, failNextRead } = fixture(t);
  const { trainer, spreadsheetId, month } = targets[0];
  const key = 'google_sheets_status:' + spreadsheetId;
  const get = db.prepare('SELECT value FROM settings WHERE key=?');
  await sync();
  const { mapping, ...legacy } = JSON.parse(get.get(key).value);
  db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({ ...legacy, protectedPlanDeadlines: { count: 1, cells: ["C77"] },
    protectedScores: [{ week: 3, cell: "D77" }] }), key);
  db.exec(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES ('legacy:next','تقييم جودة الشرح للأسبوع ٣: ٦٠٪','2025-12-03T10:01:00Z','trainer','note','recorded');`);
  const report = async message_id => {
    let text;
    await sendSyncReport(db, [trainer], { message_id, chat: { id: 7 } }, { month, localId: trainer.id },
      async output => { text = output; }, () => Date.parse('2025-12-03T10:05:00Z'));
    assert.doesNotMatch(text, /fake-sheet|fixture sheet read|٦٠٪/u);
    return text;
  };
  const before = await report(121);
  assert.match(before, /لم يُتحقّق من مطابقته للربط الحالي/u);
  assert.match(before, /مواقع خلايا محمية قديمة لم يُتحقّق من ربطها الحالي/u);
  assert.doesNotMatch(before, /C77|D77/u);
  assert.deepEqual([calls.reads, calls.batches.length], [1, 1]);
  failNextRead();
  await assert.rejects(sync(), /fixture sheet read unavailable/u);
  const failed = await report(122);
  assert.match(failed, /تعذّرت المزامنة[^\n]+لا يوجد نجاح مؤكّد بعد/u);
  assert.doesNotMatch(failed, /آخر نجاح مؤكّد:/u);
  assert.doesNotMatch(failed, /C77|D77/u);
  const afterFailure = JSON.parse(get.get(key).value);
  assert.equal(afterFailure.lastSuccess, undefined);
  assert.equal(afterFailure.protectedScores, undefined);
  assert.equal(afterFailure.protectedPlanDeadlines, undefined);
  assert.deepEqual([calls.reads, calls.batches.length], [2, 1]);
  await sync();
  assert.match(await report(123), /آخر نجاح مؤكّد:/u);
  assert.equal(JSON.parse(get.get(key).value).mapping, mapping);
  assert.deepEqual([calls.reads, calls.batches.length], [3, 2]);
});

test('an exact confirmed legacy Sheets snapshot restores protected coordinates without polling', async t => {
  const { db, targets, calls, sync, workbook, weeks } = fixture(t);
  const { trainer, spreadsheetId, month } = targets[0];
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
    VALUES(42,'legacy:assignment','trainer','request','recorded',42,'أرسل التقرير التجريبي','2025-12-03T08:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (42,'trainer','تقرير تجريبي','2025-12-03T13:00:00Z');`);
  await sync();

  const deadline = workbook.sheets[0].data[0].rowData[5].values[2];
  const score = weeks[1].data[0].rowData[7].values[3];
  deadline.userEnteredValue = { stringValue: '2025-12-03 18:40' };
  score.userEnteredValue = { numberValue: 0.73 };
  db.exec(`UPDATE tasks SET due_at='2025-12-03T14:00:00Z', title='تقرير تجريبي معدّل' WHERE id=42;
    UPDATE messages SET original_text='تقييم جودة الشرح للأسبوع ٢: ٦١٪' WHERE message_key='test:1';`);
  await sync();
  assert.deepEqual([calls.reads, calls.batches.length], [2, 2]);

  const statusKey = 'google_sheets_status:' + spreadsheetId;
  const progressKey = 'google_sheets:' + spreadsheetId;
  const get = db.prepare('SELECT value FROM settings WHERE key=?');
  const { mapping, ...legacy } = JSON.parse(get.get(statusKey).value);
  assert.match(mapping, /^[a-f0-9]{64}$/u);
  assert.deepEqual(legacy.protectedPlanDeadlines, { count: 1, cells: ['C6'] });
  assert.deepEqual(legacy.protectedScores, [{ week: 2, cell: 'D8' }]);
  const progress = get.get(progressKey).value;
  const savedCells = structuredClone([deadline, score]);
  db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify(legacy), statusKey);
  const report = async message_id => {
    let text;
    await sendSyncReport(db, [trainer], { message_id, chat: { id: 7 } }, { month, localId: trainer.id },
      async output => { text = output; }, () => Date.parse('2025-12-03T10:05:00Z'));
    assert.doesNotMatch(text, /fake-sheet|18:40|0[.]73|٦١٪|تقرير تجريبي معدّل/u);
    return text;
  };
  const unbound = await report(151);
  assert.match(unbound, /مواقع خلايا محمية قديمة لم يُتحقّق من ربطها الحالي/u);
  assert.doesNotMatch(unbound, /C6|D8|آخر نجاح مؤكّد/u);
  assert.deepEqual(JSON.parse(get.get(statusKey).value), legacy, 'the report cannot rebind observations');

  await sync();
  const rebound = await report(152);
  assert.match(rebound, /آخر نجاح مؤكّد: 2025-12-03 12:00/u);
  assert.match(rebound, /C6/u);
  assert.match(rebound, /D8/u);
  assert.doesNotMatch(rebound, /مواقع خلايا محمية قديمة/u);
  assert.deepEqual(JSON.parse(get.get(statusKey).value), { ...legacy, mapping });
  assert.equal(get.get(progressKey).value, progress);
  assert.deepEqual([deadline, score], savedCells);
  assert.deepEqual([calls.reads, calls.batches.length], [2, 2]);
});

test('an invalid archived request link holds only the known affected Sheets month', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'fake-january-a', '2026-02': 'fake-february-a' } };
  const other = { id: 'b', name: 'سارة', google_sheets: { '2026-01': 'fake-january-b' } };
  loadTrainers(db, [trainer, other]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
      (31,'fixture:31','b','request','recorded',31,'طلب خاص بمدرّب آخر للأسبوع ٣','2026-01-15T08:00:00Z'),
      (2,'fixture:2','a','request','recorded',2,'أرسل الجدول','2026-01-17T08:00:00Z'),
      (3,'fixture:3','b','request','recorded',3,'أرسل الخطة','2026-01-15T10:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (31,'a','تقرير تجريبي','2026-01-15T15:00:00Z'),
      (2,'a','جدول الشهر القادم','2026-02-10T13:00:00Z'),
      (3,'b','خطة الشهر','2026-01-15T13:00:00Z');`);
  const books = new Map([
    ['fake-january-a', fakeWorkbook(trainer.name, 1, 2026).workbook],
    ['fake-february-a', fakeWorkbook(trainer.name, 2, 2026).workbook],
    ['fake-january-b', fakeWorkbook(other.name, 1, 2026).workbook],
  ]);
  const janBefore = structuredClone(books.get('fake-january-a'));
  const reads = [], writes = [];
  const api = {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  };
  const now = new Date('2026-01-15T12:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer, other]), api, now, () => now.getTime());
  for (const mutation of ['', "UPDATE messages SET trainer_id='a', task_id=2 WHERE id=31",
    "DELETE FROM messages WHERE id=31"]) {
    if (mutation) db.exec(mutation);
    await assert.rejects(sync(), /Invalid archived request link for task #31/u);
    assert.deepEqual(books.get('fake-january-a'), janBefore);
    assert.equal(sheetSyncStatus(db, 'fake-january-a', now.getTime()).issue?.code, 'record_link');
  }
  assert.deepEqual(reads, ['fake-february-a', 'fake-january-b']);
  assert.deepEqual(writes, ['fake-february-a', 'fake-january-b']);
  const reports = [];
  const report = async message_id => {
    await sendSyncReport(db, [trainer, other], { message_id, chat: { id: 7 } }, { month: '2026-01' },
      async text => { reports.push(text); }, () => now.getTime());
    return reports.at(-1);
  };
  const review = async (text, message_id) => {
    const message = { text, message_id, chat: { id: 7 } };
    const pages = [];
    await sendOpenTasks(db, now, message, parsePendingRequest(message), async page => pages.push(page));
    assert.equal(pages.length, 1);
    return pages[0];
  };
  db.exec(`WITH RECURSIVE ids(id) AS (VALUES(4) UNION ALL SELECT id+1 FROM ids WHERE id<28)
    INSERT INTO tasks(id,trainer_id,title) SELECT id,'a','تكليف تجريبي' FROM ids;`);
  assert.doesNotMatch(await review('/pending روابط الطلبات id a', 51), /#31\b/u);
  await report(7);
  assert.match(reports[0], /أحمد.+رابط رسالة التكليف #31 غير صالح/u);
  const openShortcut = reports[0].match(/قائمة المراجعة: (\/pending روابط الطلبات بعد 30 id a)/u)?.[1];
  assert.ok(openShortcut);
  assert.match(await review(openShortcut, 52), /^• #31 · الطلب الأصلي غير موجود$/mu);
  assert.doesNotMatch(reports[0], /طلب خاص|تقرير تجريبي|fake-january/u);
  db.exec(`DELETE FROM tasks WHERE id BETWEEN 4 AND 28;
    UPDATE tasks SET status='done' WHERE id=31;
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at,pending_view)
    VALUES (31,'fixture:blocked','b','request','recorded',31,'طلب خاص','2026-01-15T08:00:00Z','{}');`);
  const queued = await report(13);
  const cardShortcut = queued.match(/قائمة المراجعة: (\/pending بطاقات موقوفة بعد 30)/u)?.[1];
  assert.ok(cardShortcut);
  assert.match(await review(cardShortcut, 53), /رسالة #31[^\n]+مدرّب الطلب لا يطابق التكليف/u);
  assert.equal(db.prepare('SELECT pending_view FROM messages WHERE id=31').get().pending_view, '{}');
  db.exec('UPDATE messages SET pending_view=NULL WHERE id=31');
  assert.doesNotMatch(await report(14), /قائمة المراجعة:/u);
  db.exec("DELETE FROM messages WHERE id=31; UPDATE tasks SET status='waiting' WHERE id=31");
  const deadline = db.prepare('UPDATE tasks SET due_at=? WHERE id=31');
  deadline.run('2026-02-10T13:00:00Z');
  const moved = await report(8);
  assert.match(moved, /آخر فحص[^\n]+لم يعد التكليف ضمن نطاق الملف/u);
  assert.match(moved, /تكليفات مفتوحة بروابط طلبات غير صالحة: 1 · \/pending روابط الطلبات\n/u);
  assert.match(moved, /تاريخ الخطة المحلي في شهر 2026-02[^\n]+رابط الطلب لا يزال غير صالح/u);
  assert.match(moved, /قائمة المراجعة: \/pending روابط الطلبات بعد 30 id a/u);
  assert.doesNotMatch(moved, /أصبح التكليف ضمن خطة|\/(?:task|planpreview) 31|\/(?:sync|planmissing) 2026-02|2026-02-10/u);
  deadline.run('2026-01-15T15:00:00Z');

  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (31,'fixture:restored','a','request','recorded',31,'أرسل التقرير','2026-01-15T08:00:00Z')`);
  const statusKey = 'google_sheets_status:fake-january-a';
  const failure = db.prepare('SELECT value FROM settings WHERE key=?').get(statusKey).value;
  const repaired = await report(15);
  assert.match(repaired, /آخر فحص[^\n]+رابط الطلب مطابق الآن[^\n]+لم يتأكّد تحديث الملف[^\n]+\/planpreview 31/u);
  assert.doesNotMatch(repaired, /أرسل التقرير|fake-january|قائمة المراجعة:/u);
  deadline.run('2026-02-30T13:00:00Z');
  const repairedWithBadDate = await report(16);
  assert.match(repairedWithBadDate, /رابط الطلب مطابق الآن[^\n]+تاريخ الخطة الحالي غير صالح/u);
  assert.doesNotMatch(repairedWithBadDate, /\/planpreview 31|2026-02-30/u);
  deadline.run('2026-01-15T15:00:00Z');
  db.exec("UPDATE messages SET review='pending' WHERE id=31");
  assert.doesNotMatch(await report(17), /\/planpreview 31/u);
  db.exec("UPDATE messages SET review='recorded' WHERE id=31");
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(statusKey).value, failure);
  assert.deepEqual(reads, ['fake-february-a', 'fake-january-b']);
  assert.deepEqual(writes, ['fake-february-a', 'fake-january-b']);
  // A legacy NULL back-reference is acceptable to the plan writer but is
  // not a verified card link. Keep the local warning, not the Sheets-specific shortcut.
  db.exec('UPDATE messages SET task_id=NULL WHERE id=31');
  const restored = await report(9);
  assert.match(restored, /آخر فحص[^\n]+رابط الطلب مطابق الآن[^\n]+لم يتأكّد تحديث الملف/u);
  assert.match(restored, /تكليفات مفتوحة بروابط طلبات غير صالحة: 1 · \/pending روابط الطلبات\n/u);
  assert.doesNotMatch(restored, /قائمة المراجعة:|\/(?:task|planpreview) 31/u);

  const timestamps = db.prepare('UPDATE messages SET original_at=?,received_at=? WHERE id=31');
  deadline.run(null);
  timestamps.run('2026-01-31T20:30:00Z', '2026-01-31T22:30:00Z');
  const dated = await report(10);
  assert.match(dated, /رابط الطلب مطابق الآن في الأرشيف/u, 'a valid original date takes precedence over later forwarding');
  timestamps.run('2026-01-32T09:00:00Z', '2026-01-31T22:30:00Z');
  const byReceipt = await report(11);
  assert.match(byReceipt, /آخر فحص[^\n]+أصبح التكليف ضمن خطة شهر 2026-02 محليًا[^\n]+لم يتأكّد تحديث الملف[^\n]+\/sync 2026-02 id a/u);
  assert.doesNotMatch(byReceipt, /رابط الطلب مطابق الآن|قائمة المراجعة:|\/(?:task|planpreview) 31|22:30|00:30|أرسل التقرير/u);
  deadline.run('2026-02-30T13:00:00Z');
  assert.match(await report(12), /رابط الطلب مطابق الآن[^\n]+تاريخ الخطة الحالي غير صالح/u);
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(statusKey).value, failure);
  assert.deepEqual(reads, ['fake-february-a', 'fake-january-b']);
  timestamps.run(null, '2026-01-15T08:00:00Z');
  deadline.run('2026-01-15T15:00:00Z');
  assert.deepEqual(writes, ['fake-february-a', 'fake-january-b']);
  await sync();
  assert.deepEqual(writes, ['fake-february-a', 'fake-january-b', 'fake-january-a']);
  assert.equal(sheetSyncStatus(db, 'fake-january-a', now.getTime()).issue, undefined);
});

test('the plan week label can have a colon without consuming a decimal or clock', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'مدرّب تجريبي' }]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تقرير','2026-01-24T12:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
      VALUES(1,'fixture:week','a','request','recorded',1,'أرسل التقرير','2026-01-17T08:00:00Z');`);
  const set = db.prepare('UPDATE messages SET original_text=? WHERE id=1');
  const now = new Date('2026-01-18T00:00:00Z');
  for (const [text, week] of [
    ['أرسل التقرير للأسبوع: ٢', 2],
    ['أرسل التقرير (الأسبوع：الثاني)', 2],
    ['أرسل التقرير للأسبوع : الثاني الساعة ١٧:٣٠', 2],
    ['أرسل التقرير للأسبوع: ٢.٥', 4],
    ['أرسل التقرير للأسبوع: ٢٫٥', 4],
    ['أرسل التقرير للأسبوع: ٢:٣٠', 4],
    ['أرسل التقرير للأسبوع: ٢ : ٣٠', 4],
  ]) {
    set.run(text);
    assert.equal(sheetRecordsByMonth(db, 'a', ['2026-01'], now).get('2026-01').plans[0].week, week, text);
  }
});

test('competing explicit plan weeks hold only the affected workbook without changing its existing row', async t => {
  const db = openDb();
  t.after(() => db.close());
  const janId = 'fake-january-week', febId = 'fake-february-week';
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': janId, '2026-02': febId } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
      (1,'fixture:1','a','request','recorded',1,'طلب تجريبي خاص للأسبوع ٢ أو الأسبوع الثاني','2026-01-15T08:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (1,'a','تقرير العنوان الخاص','2026-01-24T15:00:00Z');`);
  const books = new Map([
    [janId, fakeWorkbook(trainer.name, 1, 2026).workbook],
    [febId, fakeWorkbook(trainer.name, 2, 2026).workbook],
  ]);
  const reads = [], writes = [];
  const api = {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  };
  const now = new Date('2026-01-15T12:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  assert.equal(sheetRecordsByMonth(db, 'a', ['2026-01'], now).get('2026-01').plans[0].week, 2);
  await sync();
  assert.deepEqual(writes, [janId], 'the same repeated week is valid');
  const setText = db.prepare('UPDATE messages SET original_text=? WHERE id=1');
  const rows = books.get(janId).sheets[0].data[0].rowData;
  for (const text of [
    'طلب تجريبي خاص للأسبوع الثالث.', 'طلب تجريبي خاص للأسبوع ٣؛ مع الملخص',
    'طلب تجريبي خاص (للأسبوع الثالث).', 'طلب تجريبي خاص «للأسبوع ٣»',
    'طلب تجريبي خاص للأسبوع: الثالث.', 'طلب تجريبي خاص «الأسبوع：٣»',
    'طلب تجريبي خاص للأسبوع الثالث)', 'طلب تجريبي خاص "للأسبوع ٣"',
  ]) {
    setText.run(text);
    assert.equal(sheetRecordsByMonth(db, 'a', ['2026-01'], now).get('2026-01').plans[0].week, 3, text);
    await sync();
    assert.equal(rows[17].values[1].userEnteredValue?.stringValue, 'تقرير العنوان الخاص');
    assert.equal(rows[23].values[1]?.userEnteredValue, undefined, 'do not fall back to week 4');
  }
  assert.deepEqual(writes, [janId, janId]);
  const janBefore = structuredClone(books.get(janId));

  db.exec(`UPDATE messages SET original_text='طلب تجريبي خاص للأسبوع ٢ أو الأسبوع ٣' WHERE id=1;
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
      (2,'fixture:2','a','request','recorded',2,'أرسل خطة الشهر للأسبوع ٢، بناء على عمل الأسبوع ١','2026-01-17T08:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (2,'a','جدول الشهر القادم','2026-02-10T13:00:00Z');`);
  assert.equal(sheetRecordsByMonth(db, 'a', ['2026-02'], now).get('2026-02').plans[0].week, 2);
  for (const text of [
    'طلب تجريبي خاص للأسبوع ٢ أو الأسبوع ٣.',
    'طلب تجريبي خاص للأسبوع ٢ أو الأسبوع ٣، مع الملخص',
    'طلب تجريبي خاص من الأسبوع ٢ إلى الأسبوع ٣.',
    'طلب تجريبي خاص («الأسبوع ٢» أو «الأسبوع ٣»).',
    'طلب تجريبي خاص (الأسبوع ٢ أو ٣) مع الملخص.',
    'طلب تجريبي خاص (من الأسبوع الثاني إلى الثالث) مع الملخص.',
    'طلب تجريبي خاص من الأسبوع الثاني إلى الثالث.',
    'طلب تجريبي خاص للأسبوع ٢ أو الأسبوع ٣',
    'طلب تجريبي خاص للأسبوع ٢ أو ٣',
    'طلب تجريبي خاص للأسبوع الثاني أو الثالث.',
    'طلب تجريبي خاص للأسبوع: ٢ أو الأسبوع: ٣.',
  ]) {
    setText.run(text);
    await assert.rejects(sync(), /Conflicting plan weeks for task #1/u, text);
    assert.deepEqual(books.get(janId), janBefore);
    assert.deepEqual(reads, [janId, janId, febId]);
    assert.deepEqual(writes, [janId, janId, febId]);
  }
  assert.equal(sheetSyncStatus(db, janId, now.getTime()).issue?.code, 'plan_week_conflict');
  const reports = [];
  await sendSyncReport(db, [trainer], { message_id: 30, chat: { id: 7 } }, { month: '2026-01' },
    async text => { reports.push(text); }, () => now.getTime());
  assert.match(reports[0], /تعارض في أسبوع خطة التكليف #1/u);
  assert.match(reports[0], /\/task 1/u);
  assert.doesNotMatch(reports[0], /طلب تجريبي خاص|العنوان الخاص|fake-january-week/u);
  assert.deepEqual(reads, [janId, janId, febId], 'status does not contact Sheets');

  const archive = db.prepare('UPDATE messages SET type=?,review=? WHERE id=1');
  const previousIssue = sheetSyncStatus(db, janId, now.getTime()).issue;
  const globalReport = async message_id => {
    await sendSyncReport(db, [trainer], { message_id, chat: { id: 7 } }, {},
      async text => { reports.push(text); }, () => now.getTime());
    return reports.at(-1);
  };
  archive.run('request', 'pending');
  const unrecorded = await globalReport(51);
  assert.match(unrecorded, /أسابيع الطلب متعارضة للتكليف #1[^\n]+\/planpreview 1[^\n]+\/planweek 1/u);
  assert.doesNotMatch(unrecorded, /\/task 1\b|طلب تجريبي خاص|العنوان الخاص|fake-january-week/u);
  archive.run('note', 'recorded');
  const unlinked = await globalReport(52);
  assert.match(unlinked, /لا يوجد الآن رابط طلب مطابق للتكليف[^\n]+لم يتأكّد تحديث الملف/u);
  assert.doesNotMatch(unlinked, /\/(?:task|planpreview|planweek) 1\b|طلب تجريبي خاص|fake-january-week/u);
  assert.deepEqual(sheetSyncStatus(db, janId, now.getTime()).issue, previousIssue);
  assert.deepEqual(reads, [janId, janId, febId]);
  assert.deepEqual(writes, [janId, janId, febId]);
  archive.run('request', 'recorded');

  for (const text of [
    'طلب تجريبي خاص للأسبوع ٥.', 'طلب تجريبي خاص (للأسبوع الخامس).',
    'طلب تجريبي خاص للأسبوع: ٥.',
    'طلب تجريبي خاص للأسبوع الثالث أو الخامس.', 'طلب تجريبي خاص (للأسبوع ٣ أو ٥).',
    'طلب تجريبي خاص من الأسبوع الثالث إلى ٥.',
    'طلب تجريبي خاص للأسبوع ٣ أو الأسبوع الخامس.',
    'طلب تجريبي خاص من الأسبوع الثالث إلى الأسبوع الخامس.',
  ]) {
    setText.run(text);
    await assert.rejects(sync(), /Conflicting plan weeks for task #1/u, text);
    assert.deepEqual(books.get(janId), janBefore);
    assert.deepEqual(writes, [janId, janId, febId]);
    await sendSyncReport(db, [trainer], { message_id: 30 + reports.length, chat: { id: 7 } }, { month: '2026-01' },
      async value => { reports.push(value); }, () => now.getTime());
    assert.match(reports.at(-1), /أسبوع خطة التكليف #1 خارج نطاق القالب[^\n]+\/planweek/u);
    assert.doesNotMatch(reports.at(-1), /طلب تجريبي خاص|العنوان الخاص|fake-january-week/u);
  }
  assert.deepEqual(reads, [janId, janId, febId]);
});

for (const outside of [false, true]) test(
  `a coordinator can confirm or clear a plan week for the same task, month and workbook (out of range=${outside})`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-plan-week-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'synthetic-jan-workbook' } };
  const fixed = new Date('2026-01-15T12:00:00Z');
  const clock = () => fixed.getTime();
  const seed = openDb(filename);
  try {
    loadTrainers(seed, [trainer]);
    seed.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at,revision) VALUES
      (1,'fixture:1','a','request','recorded',1,?,'2026-01-15T08:00:00Z',8)`)
      .run(outside ? 'طلب خاص للأسبوع الثالث أو الخامس.' : 'طلب خاص من الأسبوع ٢ إلى الأسبوع ٣.');
    seed.exec(`INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
      (1,'a','عنوان خاص','2026-01-15T15:00:00Z','2026-01-15T15:00:00Z');`);
  } finally { seed.close(); }
  const inbox = [];
  const api = {
    async send(value) { inbox.push(value); },
    async card() { assert.fail('week selection must not send or update cards'); },
    async upload() { assert.fail('week selection must not start an export'); },
    sheets: {
      async read() { assert.fail('week selection must not read a workbook'); },
      async write() { assert.fail('week selection must not write a workbook'); },
    },
  };
  const command = (id, text, { from = 7, type = 'private', trainers = [trainer] } = {}) => run({
    filename, trainers, config: { chatId: 7, coordinatorId: 7 }, api, clock, now: fixed,
    update: { message: { message_id: id, text, from: { id: from }, chat: { id: 7, type } } },
  });
  const inspect = action => { const db = openDb(filename); try { return action(db); } finally { db.close(); } };
  const decision = () => inspect(db => db.prepare("SELECT value FROM settings WHERE key='sheets_plan_week:v1:1'").get()?.value);
  const saved = () => inspect(db => ({
    task: db.prepare('SELECT * FROM tasks WHERE id=1').get(),
    request: db.prepare('SELECT original_text,revision,task_id FROM messages WHERE id=1').get(),
  }));
  const before = saved();
  const confirmation = () => inbox.at(-1).match(/للتأكيد أرسل: (\/planweek [^\n]+)/u)?.[1];

  await command(30, '/planweek 1 3', { from: 8 });
  await command(30, '/planweek 1 3', { type: 'group' });
  assert.deepEqual(inbox, []);
  await command(29, '/planweek 1 clear');
  assert.match(inbox.at(-1), /لا يوجد اختيار أسبوع محفوظ لإلغائه/u);
  assert.equal(confirmation(), undefined);
  await command(30, '/planweek ١ ٣');
  assert.match(inbox.at(-1), /اختيار الأسبوع 3.*#1.*2026-01/u);
  assert.doesNotMatch(inbox.at(-1), /سيحلّ الاختيار الجديد/u);
  const confirm = confirmation();
  assert.ok(confirm);
  assert.equal(decision(), undefined);
  await command(146, confirm.replace(/ (?=[a-f0-9]{16}$)/u, '\n'));
  assert.match(inbox.at(-1), /سطر واحد/u);
  assert.equal(decision(), undefined);
  assert.deepEqual(saved(), before);
  const changed = { ...trainer, google_sheets: { '2026-01': 'synthetic-other-workbook' } };
  await command(31, confirm, { trainers: [changed] });
  assert.match(inbox.at(-1), /لم يُحفظ الاختيار/u);
  assert.equal(decision(), undefined);

  await command(32, confirm);
  assert.match(inbox.at(-1), /حُفظ الأسبوع 3.*2026-01/u);
  const row = JSON.parse(decision());
  assert.equal(row.week, 3);
  assert.match(row.binding, /^[a-f0-9]{64}$/u);
  await command(136, '/planpreview 1');
  assert.match(inbox.at(-1), /خطة التكليف #1 · 2026-01 · الأسبوع 3/u);
  assert.match(inbox.at(-1), /اختيار محفوظ للربط الحالي/u);
  const undoFromPreview = inbox.at(-1).match(/لمعاينة إلغاء اختيار الأسبوع: (\/planweek 1 clear)$/mu)?.[1];
  assert.ok(undoFromPreview);
  assert.match(inbox.at(-1), /مشكلة الأسبوع للمراجعة فقط بعد تأكيد الإلغاء/u);
  assert.doesNotMatch(inbox.at(-1), /[a-f0-9]{16}/u);
  assert.deepEqual(JSON.parse(decision()), row);
  assert.deepEqual(saved(), before);
  await command(137, '/planpreview 1', { trainers: [changed] });
  assert.match(inbox.at(-1), /لم يُحدَّد الأسبوع: اختيار الأسبوع المحفوظ لا يطابق الربط الحالي/u);
  assert.doesNotMatch(inbox.at(-1), /الأسبوع 3|\/planweek 1 clear/u);
  const unlinked = { ...trainer, google_sheets: {} };
  await command(147, '/planpreview 1', { trainers: [unlinked] });
  assert.match(inbox.at(-1), /لا يوجد ملف خطة مرتبط/u);
  assert.doesNotMatch(inbox.at(-1), /اختيار محفوظ للربط الحالي|\/planweek 1 clear/u);
  assert.deepEqual(JSON.parse(decision()), row, 'preview does not change the saved selection');
  await command(141, '/planweek 1 clear', { trainers: [changed] });
  assert.match(inbox.at(-1), /الاختيار المحفوظ لا يطابق ربط الملف الحالي[^\n]+\/planpreview 1/u);
  assert.equal(confirmation(), undefined);
  assert.deepEqual(JSON.parse(decision()), row);
  assert.deepEqual(saved(), before);
  await command(143, '/planweek 1 2', { trainers: [changed] });
  assert.match(inbox.at(-1), /سيحلّ الاختيار الجديد محلّ اختيار محلي لا يطابق الربط الحالي؛ لن يغيّر الملف السابق/u);
  assert.doesNotMatch(inbox.at(-1), /synthetic-other-workbook|synthetic-jan-workbook/u);
  const replaceOld = confirmation();
  assert.ok(replaceOld);
  assert.deepEqual(JSON.parse(decision()), row);
  await command(144, replaceOld);
  assert.match(inbox.at(-1), /لم يُحفظ الاختيار/u);
  assert.deepEqual(JSON.parse(decision()), row, 'the replacement must not cross workbook bindings');

  const draft = JSON.stringify({ type: 'note', trainer_id: 'a', task_id: null, fixture: 'private draft' });
  inspect(db => db.prepare('UPDATE messages SET draft=? WHERE id=1').run(draft));
  await command(138, '/planpreview 1', { trainers: [changed] });
  assert.match(inbox.at(-1), /معاينة من البيانات المحفوظة[^\n]+مسودّات تصحيح هذا المدرّب[^\n]+\/pending تصحيح id a/u);
  assert.doesNotMatch(inbox.at(-1), /\/planweek|private draft/u);
  assert.deepEqual(JSON.parse(decision()), row);
  assert.equal(inspect(db => db.prepare('SELECT draft FROM messages WHERE id=1').get().draft), draft);
  assert.deepEqual(saved(), before);
  await command(139, '/planpreview 1');
  assert.match(inbox.at(-1), /2026-01 · الأسبوع 3/u);
  assert.match(inbox.at(-1), /معاينة من البيانات المحفوظة[^\n]+مسودّات تصحيح هذا المدرّب[^\n]+\/pending تصحيح id a/u);
  assert.doesNotMatch(inbox.at(-1), /\/planweek 1 clear/u);
  inspect(db => db.prepare('UPDATE messages SET draft=NULL WHERE id=1').run());
  await command(140, '/planpreview 1', { trainers: [changed] });
  assert.match(inbox.at(-1), /\/planweek 1/u);
  assert.doesNotMatch(inbox.at(-1), /مسودّة تصحيح/u);
  const sent = inbox.length;
  await command(32, confirm);
  assert.equal(inbox.length, sent);
  assert.deepEqual(saved(), before);
  assert.ok(inbox.every(text => !/synthetic-jan-workbook|synthetic-other-workbook|طلب خاص|عنوان خاص/u.test(text)));

  const book = fakeWorkbook(trainer.name, 1, 2026).workbook;
  const plan = book.sheets[0].data[0].rowData;
  // A human-entered note in the intended week makes this row unavailable.
  const manualIndex = plan.findIndex(r => r.values[0]?.userEnteredValue?.stringValue === 'الأسبوع 3') + 2;
  plan[manualIndex].values[5] = { note: 'manual note' };
  const reads = [], writes = [];
  const db = openDb(filename);
  try {
    const sync = targets => syncTrainerSheets(db, sheetTargets(targets), {
      async read(id) { reads.push(id); return structuredClone(book); },
      async write(id, changes) { writes.push(id); applyCellChanges(book, changes); },
    }, fixed, clock);
    let reportId = 700;
    const report = async (mapping, filters = { month: '2026-01' }) => {
      let value;
      await sendSyncReport(db, [mapping], { message_id: reportId++, chat: { id: 7 } }, filters,
        async text => { value = text; }, clock);
      assert.ok(value.length <= 4096);
      assert.doesNotMatch(value, /synthetic-jan-workbook|synthetic-other-workbook|طلب خاص|عنوان خاص|[a-f0-9]{64}/u);
      return value;
    };
    await assert.rejects(sync([changed]), /Conflicting plan weeks/u);
    for (const filters of [undefined, {}]) {
      assert.match(await report(changed, filters), /اختيار الأسبوع المحفوظ للتكليف #1 لا يطابق الربط الحالي[^\n]+\/planweek/u);
    }
    const reportScoped = async mapping => {
      const message = { message_id: reportId++, chat: { id: 7 } };
      let value;
      await sendSyncReport(db, [mapping], message, { month: '2026-01', localId: 'a' },
        async reply => { value = reply; }, clock);
      assert.ok(value.length <= 4096);
      assert.doesNotMatch(value, /synthetic-jan-workbook|synthetic-other-workbook|طلب خاص|عنوان خاص|[a-f0-9]{64}/u);
      return value;
    };
    assert.match(await reportScoped(changed), /لا يطابق الربط الحالي[^\n]+\/planpreview 1\b[^\n]+\/planconflicts 2026-01 id a/u);
    const setDueDraft = db.prepare('UPDATE tasks SET due_draft=? WHERE id=1');
    const dueDraft = JSON.stringify({ page: '2026-02-22', day: '2026-02-22', hour: null, minute: 0, period: null });
    setDueDraft.run(dueDraft);
    await command(148, '/planpreview 1');
    assert.match(inbox.at(-1), /2026-01 · الأسبوع 3[^]*تعديل الموعد لم يُحفظ بعد[^]*\/planweek 1 clear/u);
    assert.doesNotMatch(inbox.at(-1), /2026-02-22/u);
    assert.deepEqual(JSON.parse(decision()), row);
    const draftIssue = /اختيار الموعد لم يُحفظ بعد؛ التعارض يخصّ الشهر المحفوظ/u;
    for (const waitingForDate of [await reportScoped(changed), await report(changed), await report(changed, {})]) {
      assert.match(waitingForDate, draftIssue);
      assert.match(waitingForDate, /للاختيار استخدم \/planweek 1/u);
      assert.doesNotMatch(waitingForDate, /2026-02-22/u);
    }
    assert.equal(db.prepare('SELECT due_draft FROM tasks WHERE id=1').get().due_draft, dueDraft);
    const setDraft = db.prepare('UPDATE messages SET draft=? WHERE id=1');
    const pendingDraft = JSON.stringify({ type: 'note', trainer_id: 'a', task_id: null, fixture: 'private draft' });
    setDraft.run(pendingDraft);
    for (const value of [await report(changed), await report(changed, {}), await reportScoped(changed)]) {
      assert.match(value, /لا يطابق الربط الحالي[^\n]+\/planpreview 1[^\n]+راجع مسودّة التصحيح في \/pending تصحيح id a قبل اختيار الأسبوع/u);
      assert.doesNotMatch(value, /\/planweek|private draft/u);
      assert.match(value, draftIssue);
    }
    assert.equal(db.prepare('SELECT draft FROM messages WHERE id=1').get().draft, pendingDraft);
    assert.deepEqual(JSON.parse(decision()), row);
    setDraft.run(null);
    assert.match(await reportScoped(changed), /\/planweek 1/u);
    const moveForPreview = db.prepare('UPDATE tasks SET due_at=? WHERE id=1');
    moveForPreview.run('2026-02-13T15:00:00Z');
    for (const movedReport of [await reportScoped(changed), await report(changed), await report(changed, {})]) {
      const oldFile = movedReport.match(/آخر فحص[^\n]+التكليف لم يعد ضمن نطاق الملف[^\n]+لم يتأكّد تحديث الملف[^\n]*/u)?.[0];
      assert.ok(oldFile);
      assert.match(oldFile, /شهر الخطة المحفوظ الآن: 2026-02[^\n]+\/planmissing 2026-02 id a/u);
      assert.doesNotMatch(oldFile, /\/(?:planpreview|planweek|task)\b/u);
      assert.doesNotMatch(movedReport, draftIssue);
    }
    const februaryLinked = { ...changed, google_sheets: { ...changed.google_sheets, '2026-02': 'synthetic-plan-february' } };
    const linkedMovedReport = await reportScoped(februaryLinked);
    assert.match(linkedMovedReport, /شهر الخطة المحفوظ الآن: 2026-02[^\n]+\/sync 2026-02 id a/u);
    assert.doesNotMatch(linkedMovedReport, /\/(?:planpreview|planweek|task|planmissing)\b|synthetic-plan-february/u);
    assert.deepEqual(JSON.parse(decision()), row);
    moveForPreview.run('2026-02-30T15:00:00Z');
    for (const invalidNewDate of [await reportScoped(changed), await report(changed, {})]) {
      assert.match(invalidNewDate, /آخر فحص[^\n]+تاريخ التكليف الحالي غير صالح/u);
      assert.doesNotMatch(invalidNewDate, /\/(?:planpreview|planweek|task)\b|2026-02-30/u);
    }
    moveForPreview.run(before.task.due_at);
    setDueDraft.run(null);
    for (const value of [await report(changed), await report(changed, {}), await reportScoped(changed)]) {
      assert.doesNotMatch(value, draftIssue);
      assert.match(value, /\/planweek\b/u);
    }
    const link = db.prepare('UPDATE messages SET task_id=? WHERE id=1');
    link.run(999);
    const broken = await reportScoped(changed);
    assert.match(broken, /آخر فحص[^\n]+لا يوجد الآن رابط طلب مطابق/u);
    assert.doesNotMatch(broken, /\/(?:planpreview|planweek|task)\b|999/u);
    link.run(1);
    const editOriginal = db.prepare('UPDATE messages SET original_text=? WHERE id=1');
    editOriginal.run('طلب خاص للأسبوع الثاني.');
    const corrected = await reportScoped(changed);
    assert.match(corrected, /آخر فحص[^\n]+الأسبوع الحالي محدّد محليًا من الطلب: 2[^\n]+لم يتأكّد تحديث الملف[^\n]+\/planpreview 1/u);
    assert.doesNotMatch(corrected, /\/(?:planweek|task)\b/u);
    await command(149, '/planpreview 1');
    assert.match(inbox.at(-1), /الأسبوع مذكور في الطلب/u);
    assert.doesNotMatch(inbox.at(-1), /\/planweek 1 clear/u);
    editOriginal.run(before.request.original_text);
    assert.deepEqual(reads, []);
    const overwrite = db.prepare("UPDATE settings SET value=? WHERE key='sheets_plan_week:v1:1'");
    overwrite.run(JSON.stringify({ binding: row.binding, week: row.week }));
    const damagedChoice = decision();
    await command(150, '/planpreview 1');
    assert.match(inbox.at(-1), /اختيار الأسبوع المحفوظ غير قابل للقراءة/u);
    assert.doesNotMatch(inbox.at(-1), /\/planweek 1 clear/u);
    await command(142, '/planweek 1 clear');
    assert.match(inbox.at(-1), /تعذّر قراءة اختيار الأسبوع المحفوظ[^\n]+\/planpreview 1/u);
    assert.equal(confirmation(), undefined);
    assert.equal(decision(), damagedChoice);
    assert.deepEqual(saved(), before);
    await command(145, '/planweek 1 2');
    assert.match(inbox.at(-1), /سيحلّ الاختيار الجديد محلّ اختيار محلي غير قابل للقراءة؛ لن يغيّر أي ملف الآن/u);
    assert.ok(confirmation());
    assert.equal(decision(), damagedChoice);
    await assert.rejects(sync([trainer]), /Conflicting plan weeks/u, 'a damaged matching choice must not unlock a workbook');
    assert.match(await report(trainer), /اختيار الأسبوع المحفوظ للتكليف #1 غير قابل للقراءة[^\n]+\/planweek/u);
    assert.match(await reportScoped(trainer), /غير قابل للقراءة[^\n]+\/planpreview 1\b/u);
    overwrite.run(JSON.stringify({ ...row, week: null }));
    await assert.rejects(sync([trainer]), /Conflicting plan weeks/u);
    const cleared = await report(trainer);
    assert.match(cleared, outside
      ? /أسبوع خطة التكليف #1 خارج نطاق القالب/u
      : /تعارض في أسبوع خطة التكليف #1/u);
    assert.doesNotMatch(cleared, /غير قابل للقراءة|لا يطابق الربط الحالي/u);
    assert.deepEqual(reads, []);
    assert.deepEqual(writes, []);
    overwrite.run(JSON.stringify(row));
    for (const choice of [await reportScoped(trainer), await report(trainer), await report(trainer, {})]) {
      assert.match(choice, /آخر فحص[^\n]+اختيار الأسبوع 3 محفوظ محليًا[^\n]+لم يتأكّد تحديث الملف[^\n]+\/planpreview 1/u);
      assert.match(choice, /الملفات: 1 · بها مشكلة: 1/u);
      assert.doesNotMatch(choice, /\/(?:planweek|task)\b|آخر نجاح مؤكّد|تعديل الموعد لم يُحفظ/u);
    }
    setDueDraft.run(dueDraft);
    setDraft.run(pendingDraft);
    const choiceDuringEdits = await reportScoped(trainer);
    assert.match(choiceDuringEdits, /اختيار الأسبوع 3 محفوظ محليًا[^\n]+لم يتأكّد تحديث الملف[^\n]+\/planpreview 1[^\n]+المعاينة تخصّ الشهر المحفوظ[^\n]+\/pending تصحيح id a/u);
    assert.doesNotMatch(choiceDuringEdits, /\/(?:planweek|task)\b|2026-02-22|private draft|آخر نجاح مؤكّد/u);
    assert.equal(db.prepare('SELECT draft FROM messages WHERE id=1').get().draft, pendingDraft);
    assert.equal(db.prepare('SELECT due_draft FROM tasks WHERE id=1').get().due_draft, dueDraft);
    assert.deepEqual(JSON.parse(decision()), row);
    setDueDraft.run(null);
    setDraft.run(null);
    assert.deepEqual(saved(), before);
    assert.equal(sheetSyncStatus(db, 'synthetic-jan-workbook', fixed.getTime()).issue?.code, 'plan_week_conflict');
    assert.deepEqual(reads, []);
    assert.deepEqual(writes, []);
    await sync([trainer]);
    assert.deepEqual(writes, ['synthetic-jan-workbook']);
    assert.equal(plan[manualIndex].values[5].note, 'manual note');
    assert.match(plan[manualIndex + 1].values[1].note, /plan:1/u);
    const originalDeadline = before.task.due_at;
    const setDue = db.prepare('UPDATE tasks SET due_at=? WHERE id=1');
    setDue.run('2026-02-13T15:00:00Z');
    const moved = { ...trainer, google_sheets: { '2026-02': 'synthetic-jan-workbook' } };
    await assert.rejects(sync([moved]), /Conflicting plan weeks/u);
    setDue.run(originalDeadline);
    db.prepare("UPDATE messages SET message_key='fixture:other' WHERE id=1").run();
    await assert.rejects(sync([trainer]), /Conflicting plan weeks/u);
    db.prepare("UPDATE messages SET message_key='fixture:1' WHERE id=1").run();
    assert.deepEqual(reads, ['synthetic-jan-workbook'], 'the previous decision cannot follow a changed month or original request');
  } finally { db.close(); }

  await command(33, undoFromPreview);
  const clear = confirmation();
  assert.ok(clear);
  assert.equal(JSON.parse(decision()).week, 3, 'preview must not clear the choice');
  await command(34, clear);
  assert.equal(JSON.parse(decision()).week, null);
  assert.match(inbox.at(-1), /أُلغي اختيار أسبوع الخطة/u);
  await command(35, confirm);
  assert.match(inbox.at(-1), /لم يُحفظ الاختيار/u, 'old confirmation must not recreate a cleared choice');
  assert.equal(JSON.parse(decision()).week, null);
  assert.deepEqual(saved(), before);
});

test('short plan week alternatives are not confused with quantities or clock times', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
    VALUES(1,'fixture:1','a','request','recorded',1,'أرسل التقرير','2026-01-15T08:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تقرير','2026-01-15T15:00:00Z');`);
  const setText = db.prepare('UPDATE messages SET original_text=? WHERE id=1');
  const plan = text => {
    setText.run(text);
    return sheetRecordsByMonth(db, 'a', ['2026-01'], new Date('2026-01-15T12:00:00Z')).get('2026-01');
  };
  for (const text of ['الأسبوع ٢ أو ٣.', 'للأسبوع الثاني أو الثالث؛ للتقرير', 'للأسبوع ٢، أو ٣']) {
    const result = plan(text);
    assert.equal(result.error?.issue.code, 'plan_week_conflict', text);
    assert.deepEqual(result.plans, [], text);
  }
  db.exec("UPDATE tasks SET due_at='2026-01-24T15:00:00Z' WHERE id=1");
  for (const plain of ['للأسبوع ٣.٥ صفحة', 'للأسبوع ٣,٥ ساعة', 'للأسبوع ٣:٠٠']) {
    const result = plan(plain);
    assert.equal(result.error, undefined, plain);
    assert.equal(result.plans[0].week, 4, plain);
  }
  for (const text of ['للأسبوع ٢ أو الثاني', 'للأسبوع ٢ أو ٣ صفحات', 'للأسبوع ٢ أو ٣,٥ صفحات',
    'للأسبوع ٢ أو ٣:٠٠', 'للأسبوع ٢ بناء على خطة الأسبوع ١',
    'للأسبوع ٢ بناء على مواد من الأسبوع ١ إلى الأسبوع ٣.',
    'للأسبوع ٢ (بالرجوع للأسبوع ٣).', 'للأسبوع ٢ بالرجوع إلى ملفات الأسبوع الخامس.', 'للأسبوع ٢، بالرجوع إلى «ملفات الأسبوع ٣».',
    'من الأسبوع ٢ إلى الأسبوع الثاني.', 'من الأسبوع ٢ إلى ٢',
    'للأسبوع ٢ أو ٥ صفحات', 'للأسبوع ٢ أو ٥.٢ صفحات', 'للأسبوع ٢ أو ٥:٠٠',
    'من الأسبوع ٢ إلى ٥ صفحات', 'من الأسبوع ٢ إلى ٥.٢ صفحات', 'من الأسبوع ٢ إلى ٥:٠٠',
    'من الأسبوع ٢ إلى ٣ صفحات', 'من الأسبوع ٢ إلى ٣:٠٠']) {
    const result = plan(text);
    assert.equal(result.error, undefined, text);
    assert.equal(result.plans[0].week, 2, text);
  }
});

test('marked and elongated KPI greetings leave the original heading and note body intact', () => {
  const { inspectKpi, hasMultipleKpiScores, hasNumberedKpiHeading } = require('../src/trainer-sheet-data');
  const { stripOpeningGreeting } = require('../src/arabic-message');
  const heading = 'تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٦-٠١: ٨٠٪';
  const body = 'تَوْضيحٌ تجريبيّ ــ\r\n\r\n«\r\nتقييم جودة التلاخيص للأسبوع ٢: ٣٠٪\r\n»';
  for (const greeting of ['السَّلامُ عليكُم ورحمةُ اللهِ وبركاتهُ\r\n', 'مَسَــاءُ الخَيْرِ، ']) {
    const text = greeting + heading + '\r\n' + body;
    assert.equal(stripOpeningGreeting(text), heading + '\r\n' + body);
    assert.deepEqual(inspectKpi(text).entry, { criterion: 2, week: 1, month: '2026-01', score: 0.8,
      notes: body.replace(/\r\n/gu, '\n') });
    assert.equal(hasMultipleKpiScores(text), false);
    assert.equal(hasMultipleKpiScores(greeting + heading + '\nتقييم جودة التلاخيص للأسبوع ٢: ٣٠٪'), true);
    assert.equal(hasNumberedKpiHeading(greeting + '١. ' + heading), true);
    assert.equal(inspectKpi(greeting + '«\n' + heading + '\n»'), null);
  }
  const similar = 'السَّلامُ عليكمات، ' + heading;
  assert.equal(stripOpeningGreeting(similar), similar);
  assert.equal(inspectKpi(similar), null);
});

test('a greeted KPI heading syncs its exact period and keeps examples and body separate', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي', telegram_id: 42,
    google_sheets: { '2026-01': 'fixture-january', '2026-02': 'fixture-february' } };
  loadTrainers(db, [trainer]);
  const { inspectKpi } = require('../src/trainer-sheet-data');
  const now = new Date('2026-02-01T10:00:00Z');
  const date = now.getTime() / 1000;
  const chat = { type: 'private', id: 7 }, from = { id: 7 };
  const cards = [];
  const telegram = { async card(_id, card) { cards.push(card); return 100 + cards.length; }, async answer() {} };
  const forward = (message_id, text) => handleUpdate(db, { message: {
    message_id, chat, from, text, date, forward_origin: { type: 'user', sender_user: { id: 42 }, date },
  } }, { chatId: 7, coordinatorId: 7 }, telegram, now);
  const heading = 'تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٦-٠١: ٨٠٪';
  const other = 'تقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٦-٠٢: ٦٠٪';
  const note = 'هذا نصّ تجريبي.\n\n«\n' + other + '\n»';
  const valid = 'السَّلامُ عليكم ورحمةُ اللهِ\r\n' + heading + '\r\n' + note.replace(/\n/gu, '\r\n');
  const grouped = 'مساء الخير\n' + heading + '\n' + other;
  const quotedOnly = 'صباح الخير\n```\n' + other + '\n```';
  const invalid = 'مساء الخير، تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٦-١٣: ٨٥٪';
  assert.equal(inspectKpi(valid).entry.notes, note);
  assert.equal(inspectKpi(invalid).invalidKpiPeriod, true);
  assert.equal(kpiEntry(quotedOnly), null);
  for (const [i, text] of [valid, grouped, quotedOnly, invalid].entries()) await forward(i + 1, text);
  assert.match(cards[0].text, /فترة التقييم المحدّدة: 2026-01 · الأسبوع 1/u);
  assert.match(cards[1].text, /حوّل كل تقييم في رسالة منفصلة/u);
  const saved = () => db.prepare('SELECT original_text,type,review FROM messages ORDER BY id').all();
  const before = saved();
  assert.deepEqual(before.map(row => [row.original_text, row.type, row.review]), [
    [valid, 'note', 'recorded'], [grouped, 'note', 'pending'], [quotedOnly, 'unknown', 'pending'], [invalid, 'unknown', 'pending'],
  ]);
  const jan = fakeWorkbook(trainer.name, 1, 2026), feb = fakeWorkbook(trainer.name, 2, 2026);
  const writes = [];
  await syncTrainerSheets(db, sheetTargets([trainer]), {
    async read(id) { assert.equal(id, 'fixture-january'); return structuredClone(jan.workbook); },
    async write(id, requests) { writes.push(id); applyCellChanges(jan.workbook, requests); },
  }, now, () => now.getTime());
  assert.deepEqual(writes, ['fixture-january']);
  const grade = jan.weeks[0].data[0].rowData[7].values;
  assert.deepEqual(grade[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(grade[5], jan.manual);
  assert.deepEqual(grade[4], jan.formula);
  assert.deepEqual(feb.weeks[0].data[0].rowData[8].values[3], {});
  assert.deepEqual(saved(), before);
});

test('a greeted KPI already in intake syncs only after its existing card is confirmed as a note', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'أحمد', telegram_id: 42, google_sheets: { '2026-01': 'fixture-january' } };
  loadTrainers(db, [trainer]);
  const heading = 'تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٦-٠١: ٨٠٪';
  const second = 'تقييم جودة التلاخيص للأسبوع ٢ شهر ٢٠٢٦-٠١: ٦٠٪';
  const text = 'السَّلامُ عليكم، ' + heading;
  const oldBundle = 'مساء الخير\n' + heading + '\n' + second;
  const quoted = 'صباح الخير\n«\n' + second + '\n»';
  const add = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,card_id,revision)
    VALUES (?,?,?,'2026-02-01T08:00:00Z','unknown','pending',?,1)`);
  for (const [i, body] of [text, oldBundle, quoted].entries()) add.run(i + 1, 'legacy:' + i, body, 101 + i);
  const now = new Date('2026-02-01T10:00:00Z');
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const cards = new Map(), notices = [];
  const bot = { async card(id, card) { cards.set(id, card); return id; }, async answer() {},
    async send(text) { notices.push(text); } };
  const update = event => handleUpdate(db, event, { chatId: 7, coordinatorId: 7 }, bot, now);
  const open = (id, message_id) => update({ message: { chat, from, message_id, text: '/intake ' + id } });
  const choose = (id, label) => {
    const button = cards.get(id).reply_markup.inline_keyboard.flat().find(option => option.text === label);
    assert.ok(button, label);
    return update({ callback_query: { id: 'fixture', data: button.callback_data, from, message: { chat, message_id: id } } });
  };
  const records = () => db.prepare('SELECT id,original_text,type,trainer_id,review FROM messages ORDER BY id').all();
  const before = records();
  const jan = fakeWorkbook(trainer.name, 1, 2026);
  const writes = [];
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), {
    async read() { return structuredClone(jan.workbook); },
    async write(id, requests) { writes.push(id); applyCellChanges(jan.workbook, requests); },
  }, now, () => now.getTime());

  await open(1, 91);
  await open(2, 92);
  await open(3, 93);
  assert.match(cards.get(101).text, /لم يُسجّل هذا التقييم بعد.*حدّد المدرّب أولًا.*«ملاحظة»/u);
  assert.match(cards.get(102).text, /حوّل كل تقييم في رسالة منفصلة/u);
  assert.doesNotMatch(cards.get(102).text, /اختر نوع «ملاحظة»/u);
  assert.doesNotMatch(cards.get(103).text, /لم يُسجّل هذا التقييم|فترة التقييم/u);
  assert.equal(notices.length, 3);
  assert.deepEqual(records(), before);
  await sync();
  assert.deepEqual(writes, []);

  await choose(101, 'تعديل النوع');
  await choose(101, 'ملاحظة');
  assert.match(cards.get(101).text, /حدّد المدرّب قبل تأكيد تسجيل التقييم/u);
  assert.ok(!cards.get(101).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد التعديل'));
  const revision = db.prepare('SELECT revision FROM messages WHERE id=1').get().revision;
  await update({ callback_query: { id: 'early', data: `1:${revision}:apply:`, from, message: { chat, message_id: 101 } } });
  assert.deepEqual(records(), before);
  await choose(101, 'أحمد (a)');
  assert.match(cards.get(101).text, /راجِع التعديل ثم أكّده/u);
  assert.deepEqual(records(), before);
  await sync();
  assert.deepEqual(writes, []);
  await choose(101, 'تأكيد التعديل');
  const [first, ...untouched] = records();
  assert.deepEqual({ ...first }, { id: 1, original_text: text, type: 'note', trainer_id: 'a', review: 'recorded' });
  assert.deepEqual(untouched, before.slice(1));
  await sync();
  await sync();
  assert.deepEqual(writes, ['fixture-january']);
  assert.equal(jan.weeks[0].data[0].rowData[7].values[3].userEnteredValue.numberValue, 0.8);
  assert.deepEqual(jan.weeks[1].data[0].rowData[8].values[3], {});
});

test('near-match KPI row labels are not treated as the official criteria', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'fake-january', '2026-02': 'fake-february' } };
  loadTrainers(db, [trainer]);
  const january = fakeWorkbook(trainer.name, 1, 2026);
  const february = fakeWorkbook(trainer.name, 2, 2026);
  const janRow = january.weeks[0].data[0].rowData[7].values;
  janRow[0].userEnteredValue.stringValue = 'ملاحظات عامة عن جودة الشرح';
  const before = structuredClone(january.workbook);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,received_at) VALUES
      (1,'fixture:1','a','note','recorded','تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٦-٠١: ٨٠٪','2026-02-01T10:00:00Z'),
      (2,'fixture:2','a','note','recorded','تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٦-٠٢: ٦٠٪','2026-02-01T10:00:00Z')`);
  const books = new Map([['fake-january', january.workbook], ['fake-february', february.workbook]]);
  const written = [];
  const api = { async read(id) { return structuredClone(books.get(id)); },
    async write(id, requests) { written.push(id); applyCellChanges(books.get(id), requests); } };
  const now = new Date('2026-02-01T12:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  await assert.rejects(sync(), /KPI week 1: expected nine criteria in column A, found 8/u);
  assert.deepEqual(written, ['fake-february']);
  assert.deepEqual(january.workbook, before);
  assert.equal(sheetSyncStatus(db, 'fake-january', now.getTime()).issue?.code, 'criteria_count');
  assert.deepEqual(sheetSyncStatus(db, 'fake-january', now.getTime()).issue?.missingCriteria, [2]);
  const reported = [];
  await sendSyncReport(db, [trainer], { chat: { id: 7 }, message_id: 9 }, { month: '2026-01' },
    async text => { reported.push(text); }, () => now.getTime());
  assert.match(reported[0], /تحقّق من وجود المعايير التسعة في العمود A/u);
  assert.match(reported[0], /الأسبوع 1[^]*المعايير الناقصة: «جودة الشرح»/u);
  assert.doesNotMatch(reported[0], /ملاحظات عامة|٨٠٪/u);

  janRow[0].userEnteredValue.stringValue = 'جودة الشرح، بما فيها الصوت والفيديو وأسلوب التدريب وتوصيل المعلومة';
  const formula = structuredClone(janRow[4]);
  await sync();
  assert.deepEqual(written, ['fake-february', 'fake-january']);
  const changed = january.weeks[0].data[0].rowData[7].values;
  assert.deepEqual(changed[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(changed[4], formula);
  assert.equal(sheetSyncStatus(db, 'fake-january', now.getTime()).issue, undefined);
});

test('sync holds KPI writes if a previously written score sits under a different criterion', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'fake-january', '2026-02': 'fake-february' } };
  loadTrainers(db, [trainer]);
  const jan = fakeWorkbook(trainer.name, 1, 2026);
  const feb = fakeWorkbook(trainer.name, 2, 2026);
  const books = new Map([['fake-january', jan.workbook], ['fake-february', feb.workbook]]);
  const add = (id, text) => db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,received_at)
    VALUES (?,?,'a','note','recorded',?,'2026-02-01T10:00:00Z')`).run(id, `fixture:${id}`, text);
  const writes = [];
  const api = { async read(id) { return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); } };
  const now = new Date('2026-02-01T12:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  add(1, 'تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٦-٠١: ٨٠٪');
  await sync();
  assert.deepEqual(writes, ['fake-january']);
  const janQuality = jan.weeks[0].data[0].rowData[7].values;
  const janSummaries = jan.weeks[0].data[0].rowData[8].values;
  assert.match(janQuality[3].note, /\|kpi:2\|/u);
  const first = janQuality[0].userEnteredValue, second = janSummaries[0].userEnteredValue;
  janQuality[0].userEnteredValue = second;
  janSummaries[0].userEnteredValue = first;
  const unchanged = structuredClone(jan.workbook);
  add(2, 'تقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٦-٠١: ٦٠٪');
  add(3, 'تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٦-٠٢: ٧٠٪');
  await assert.rejects(sync(), /KPI week 1: mismatched criterion marker in D8/u);
  assert.deepEqual(writes, ['fake-january', 'fake-february']);
  assert.deepEqual(jan.workbook, unchanged);
  const issue = sheetSyncStatus(db, 'fake-january', now.getTime()).issue;
  assert.equal(issue?.code, 'kpi_row_link');
  const replies = [];
  await sendSyncReport(db, [trainer], { chat: { id: 7 }, message_id: 9 }, { month: '2026-01' },
    async text => { replies.push(text); }, () => now.getTime());
  assert.match(replies[0], /خلية مرتبطة بمعيار مختلف في D8، تبويب «الأسبوع 1»/u);
  assert.doesNotMatch(replies[0], /٨٠٪|٦٠٪|kpi:2/u);

  janQuality[0].userEnteredValue = first;
  janSummaries[0].userEnteredValue = second;
  await sync();
  assert.deepEqual(writes, ['fake-january', 'fake-february', 'fake-january']);
  assert.equal(janQuality[3].userEnteredValue.numberValue, 0.8);
  assert.equal(janSummaries[3].userEnteredValue.numberValue, 0.6);
  assert.deepEqual(janQuality[4], jan.formula);
});

test('sync reports score cells protected by a formula or note without revealing their contents', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'fake-january' } };
  loadTrainers(db, [trainer]);
  const jan = fakeWorkbook(trainer.name, 1, 2026);
  const rows = jan.weeks[0].data[0].rowData;
  const formula = { userEnteredValue: { formulaValue: '=SUM(19, 24)' } };
  const note = { note: 'ملاحظة خاصة لا تظهر' };
  rows[7].values[3] = structuredClone(formula);
  rows[8].values[3] = structuredClone(note);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,received_at) VALUES
    (1,'fixture:1','a','note','recorded','تقييم جودة الشرح للأسبوع ١: ٨٠٪','2026-01-15T10:00:00Z'),
    (2,'fixture:2','a','note','recorded','تقييم جودة التلاخيص للأسبوع ١: ٦٠٪','2026-01-15T10:00:00Z'),
    (3,'fixture:3','a','note','recorded','تقييم خطة الأسبوع من خطة النشر للأسبوع ١: ٧٠٪','2026-01-15T10:00:00Z')`);
  const now = new Date('2026-01-15T12:00:00Z');
  await syncTrainerSheets(db, sheetTargets([trainer]), {
    async read() { return structuredClone(jan.workbook); },
    async write(id, requests) { applyCellChanges(jan.workbook, requests); },
  }, now, () => now.getTime());
  assert.deepEqual(rows[7].values[3], formula);
  assert.deepEqual(rows[8].values[3], note);
  assert.equal(rows[9].values[3].userEnteredValue.numberValue, 0.7);
  assert.deepEqual(sheetSyncStatus(db, 'fake-january', now.getTime()).protectedScores,
    [{ week: 1, cell: 'D8', nonNumeric: true }, { week: 1, cell: 'D9', nonNumeric: true }]);
  const replies = [];
  await sendSyncReport(db, [trainer], { chat: { id: 7 }, message_id: 11 }, { month: '2026-01' },
    async text => { replies.push(text); }, () => now.getTime());
  assert.match(replies[0], /أُبقيت خانات تقييم محمية عند آخر فحص: D8.+D9/u);
  assert.doesNotMatch(replies[0], /SUM|ملاحظة خاصة|٨٠٪|٦٠٪/u);
});

test('sync shows only known missing criteria and keeps older diagnostics readable', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'fake-january' } };
  const now = Date.parse('2026-01-15T12:00:00Z');
  const seen = [];
  const update = issue => db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('google_sheets_status:fake-january',?)")
    .run(JSON.stringify({ issue }));
  const report = message_id => sendSyncReport(db, [trainer], { chat: { id: 7 }, message_id },
    { month: '2026-01' }, async text => { seen.push(text); }, () => now);
  update({ code: 'criteria_count', week: 1, missingCriteria: ['synthetic private label', -1, 99, '1', 2, 2, 3, 4, 5] });
  await report(1);
  assert.match(seen[0], /المعايير الناقصة: «جودة الشرح»، «جودة التلاخيص»، «خطة الأسبوع من خطة النشر» و1 أخرى/u);
  assert.doesNotMatch(seen[0], /synthetic private label|التعديل على ملاحظات الفيديو/u);

  update({ code: 'criteria_count', week: 2 });
  await report(2);
  assert.match(seen[1], /تحقّق من وجود المعايير التسعة في العمود A، تبويب «الأسبوع 2»/u);
  assert.doesNotMatch(seen[1], /المعايير الناقصة/u);
});

test('an unreadable KPI timestamp blocks only its explicitly named workbook', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي',
    google_sheets: { '2026-12': 'fake-december', '2027-01': 'fake-january' } };
  loadTrainers(db, [trainer]);
  const december = fakeWorkbook(trainer.name, 12, 2026);
  const january = fakeWorkbook(trainer.name, 1, 2027);
  const books = new Map([['fake-december', december.workbook], ['fake-january', january.workbook]]);
  const put = db.prepare(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review)
    VALUES(?,?,?,'2026-02-30T10:00:00Z',?,'a','note','recorded')`);
  put.run(41, 'synthetic-source-98765', 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪', '2026-13-01T10:00:00Z');
  put.run(2, 'date:2', 'تقييم جودة الشرح للأسبوع ١: ٦٠٪', '2027-01-01T10:00:00Z');
  put.run(3, 'date:3', 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-١١: ٥٠٪', 'unavailable');
  put.run(4, 'date:4', 'تقييم جودة التلاخيص للأسبوع ٤ شهر ٢٠٢٦-١٢: ٥٥٪', '2027-01-01T10:00:00Z');
  const now = new Date('2027-01-01T11:00:00Z');
  const reads = [], writes = [];
  const api = {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  await assert.rejects(sync(), error => {
    assert.equal(error.errors.length, 1);
    assert.match(error.errors[0].message, /\(2026-12\): Invalid date in recorded KPI note/u);
    return true;
  });
  assert.deepEqual(reads, ['fake-january']);
  assert.deepEqual(writes, ['fake-january']);
  assert.deepEqual(sheetSyncStatus(db, 'fake-december', now.getTime()).issue,
    { code: 'record_date', taskId: null, noteId: 41 });
  assert.equal(sheetSyncStatus(db, 'fake-january', now.getTime()).issue, undefined);
  const replies = [];
  const report = message_id => sendSyncReport(db, [trainer], { message_id, chat: { id: 7 } }, { month: '2026-12' },
    async text => { replies.push(text); }, () => now.getTime());
  await report(8);
  assert.match(replies[0], /2026-12: تاريخ غير صالح في ملاحظة تقييم #41[^\n]+رقم الرسالة في البوت[^\n]+إعادة التحويل لا تصلح تاريخ الرسالة القديمة/u);
  assert.doesNotMatch(replies[0], /2026-13|2026-02-30|٨٠٪|جودة الشرح|synthetic-source|98765|fake-december/u);
  assert.match(replies[0], /البطاقة: \/kpicard 41؛ للمعاينة: \/kpihold 41 hold/u);
  const key = 'google_sheets_status:fake-december';
  const originalStatus = db.prepare('SELECT value FROM settings WHERE key=?').get(key).value;
  const restoreStatus = db.prepare('UPDATE settings SET value=? WHERE key=?');
  for (const [index, noteId] of [undefined, 'synthetic private #55', -1, 1.5].entries()) {
    const old = JSON.parse(originalStatus);
    old.issue.noteId = noteId;
    restoreStatus.run(JSON.stringify(old), key);
    await report(9 + index);
    assert.match(replies.at(-1), /تاريخ غير صالح في ملاحظة تقييم؛ راجع أرشيف المدرب/u);
    assert.doesNotMatch(replies.at(-1), /#41|#55|synthetic private|#-1|#1\.5|\/kpicard|\/kpihold/u);
  }
  restoreStatus.run(originalStatus, key);
  assert.deepEqual(reads, ['fake-january'], 'diagnostics do not read either workbook');
  const score = (book, week) => book.weeks[week - 1].data[0].rowData[7].values[3];
  assert.deepEqual(score(january, 1).userEnteredValue, { numberValue: 0.6 });
  assert.deepEqual(score(december, 4), {});

  const original = db.prepare('SELECT original_text,original_at,received_at FROM messages WHERE id=41').get();
  put.run(42, 'synthetic-corrected-copy', 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٢٪.', '2027-01-01T10:20:00Z');
  await assert.rejects(sync(), /Invalid date in recorded KPI note/u);
  assert.deepEqual(writes, ['fake-january'], 'a new forward does not clear the original invalid timestamp');
  assert.deepEqual(score(december, 4), {});
  assert.deepEqual(db.prepare('SELECT original_text,original_at,received_at FROM messages WHERE id=41').get(), original);
  await report(14);
  assert.match(replies.at(-1), /في ملاحظة تقييم #41/u);
  assert.match(replies.at(-1), /\/kpihold 41 hold/u);
  const restoreOriginal = db.prepare('UPDATE messages SET original_text=? WHERE id=41');
  for (const [index, wrongScope] of [
    'تقييم جودة الشرح للأسبوع ٤: ٨٠٪',
    'تقييم جودة الشرح للأسبوع ٤، شهر ٢٠٢٦-١١: ٨٠٪',
  ].entries()) {
    restoreOriginal.run(wrongScope);
    await report(15 + index);
    assert.doesNotMatch(replies.at(-1), /\/kpihold/u, 'do not suggest a workbook-specific action outside its scope');
    if (index === 0) {
      assert.match(replies.at(-1), /لا يمكن تحديد الشهر[^\n]+بطاقة المراجعة: \/kpicard 41/u);
    } else {
      assert.doesNotMatch(replies.at(-1), /\/kpicard/u);
      assert.match(replies.at(-1), /التقييم لم يعد ضمن نطاق الملف[^\n]+لم يتأكّد تحديث الملف/u);
      assert.doesNotMatch(replies.at(-1), /#41|2026-11 · مدرّب|رقم الرسالة في البوت/u);
    }
  }
  const restoreReceipt = db.prepare('UPDATE messages SET received_at=? WHERE id=41');
  restoreOriginal.run('تقييم جودة الشرح للأسبوع ٤: ٨٠٪');
  restoreReceipt.run('2026-12-31T22:15:00Z'); // January in Jerusalem, December in UTC.
  const correctedRow = db.prepare('SELECT * FROM messages WHERE id=41').get();
  await report(882);
  const moved = replies.at(-1);
  assert.match(moved, /شهر التقييم المحفوظ الآن: 2027-01[^\n]+لم يتأكّد تحديث الملف[^\n]+\/sync 2027-01 id a/u);
  assert.doesNotMatch(moved, /\/kpicard|\/kpihold|٨٠٪|22:15|fake-january|synthetic-source/u);
  assert.deepEqual(db.prepare('SELECT * FROM messages WHERE id=41').get(), correctedRow);
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(key).value, originalStatus);
  db.exec(`UPDATE messages SET draft='{"type":"note","trainer_id":"a","task_id":null}' WHERE id=41;`);
  await report(883);
  assert.match(replies.at(-1), /التقييم لم يعد ضمن نطاق الملف/u);
  assert.doesNotMatch(replies.at(-1), /\/sync 2027-01 id a|\/kpicard|\/kpihold/u);
  db.exec('UPDATE messages SET draft=NULL WHERE id=41');
  restoreReceipt.run(original.received_at);
  restoreOriginal.run(original.original_text);
  const { parsePendingRequest, sendOpenTasks } = require('../src/summary');
  const updateDraft = db.prepare('UPDATE messages SET draft=? WHERE id=41');
  updateDraft.run('{"type":"note","trainer_id":"a","task_id":null}');
  loadTrainers(db, [trainer, { id: 'b', name: 'مدرّب آخر' }]);
  db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,received_at,draft)
    VALUES (43,'other-kpi-fixture','b','note','recorded','تقييم تجريبي خاص ٩٩٪','2027-01-01T10:30:00Z',?)`)
    .run('{"type":"note","trainer_id":"b","task_id":null}');
  const draftState = () => db.prepare('SELECT * FROM messages WHERE id IN (41,43) ORDER BY id').all();
  const beforeDraftReview = draftState();
  await report(18);
  const editing = replies.at(-1);
  const correction = editing.match(/راجع مسودّة التصحيح قبل معاينة الاستثناء: (\/pending تصحيح id a)(?=\. |$)/mu)?.[1];
  assert.ok(correction, editing);
  assert.doesNotMatch(editing, /\/kpihold|\/kpicard|trainer_id|#42|٨٢٪|synthetic-corrected-copy|٩٩٪/u);
  const command = { message_id: 180, chat: { id: 7 }, text: correction };
  let correctionList;
  await sendOpenTasks(db, now, command, parsePendingRequest(command), async body => { correctionList = body; }, () => now.getTime());
  assert.match(correctionList, /\/correction 41\b/u);
  assert.doesNotMatch(correctionList, /\/correction 43|مدرّب آخر|٩٩٪|٨٠٪|تقييم تجريبي خاص/u);
  assert.deepEqual(draftState(), beforeDraftReview);
  assert.deepEqual(reads, ['fake-january']);
  assert.deepEqual(writes, ['fake-january']);
  restoreOriginal.run('تقييم جودة الشرح للأسبوع ٤، شهر ٢٠٢٦-١١: ٨٠٪');
  await report(181);
  assert.match(replies.at(-1), /التقييم لم يعد ضمن نطاق الملف/u);
  assert.doesNotMatch(replies.at(-1), /\/pending تصحيح id a|\/kpihold|\/kpicard/u);
  restoreOriginal.run(original.original_text);
  updateDraft.run(null);
  db.prepare('DELETE FROM messages WHERE id=43').run();
  loadTrainers(db, [trainer]);

  const context = kpiHoldContext(db, 41);
  assert.deepEqual({ month: context.month, trainer: context.trainerId }, { month: '2026-12', trainer: 'a' });
  assert.equal(kpiHoldContext(db, 42), null, 'a usable evaluation is not eligible for a hold');
  const receipt = { binding: context.binding, held: true, version: '1'.repeat(16) };
  const saveHold = candidate => db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)')
    .run(kpiHoldKey(41), JSON.stringify(candidate));
  const { renderCard } = require('../src/cards');
  const noteCard = () => renderCard(db, db.prepare('SELECT * FROM messages WHERE id=41').get()).text;
  const invalidReceipt = /سجلّ الاستثناء المحفوظ غير قابل للقراءة ولم يُطبّق/u;
  const staleReceipt = /الاستثناء المحفوظ لا يطابق ملاحظة التقييم الحالية ولم يُطبّق/u;
  const heldNotice = /استُثني هذا التقييم من Google Sheets/u;
  const readReceipt = () => db.prepare('SELECT value FROM settings WHERE key=?').get(kpiHoldKey(41))?.value;
  assert.doesNotMatch(noteCard(), /سجلّ الاستثناء المحفوظ|الاستثناء المحفوظ لا يطابق/u);
  for (const [i, [bad, reason]] of [
    [{ ...receipt, binding: 'a'.repeat(64) }, staleReceipt],
    [{ ...receipt, version: 'private invalid receipt' }, invalidReceipt],
    [{ ...receipt, held: 'true' }, invalidReceipt],
  ].entries()) {
    saveHold(bad);
    const saved = readReceipt();
    await assert.rejects(sync(), /Invalid date in recorded KPI note/u);
    await report(30 + i);
    const line = replies.at(-1);
    assert.match(line, reason);
    assert.match(line, /\/kpihold 41 hold/u);
    assert.match(noteCard(), reason);
    assert.doesNotMatch(noteCard(), heldNotice);
    for (const text of [line, noteCard()]) assert.doesNotMatch(text, /private invalid receipt|fake-december|[a-f0-9]{16}/u);
    assert.equal(readReceipt(), saved, 'viewing does not replace or clear a bad receipt');
    assert.deepEqual(writes, ['fake-january']);
  }
  const { backup, backupBytes, validation } = restoreVerifiedSheetsCopy(t, db);
  assert.match(validation.stderr, /Unreadable saved Google Sheets KPI holds: 1\./u);
  assert.doesNotMatch(validation.stderr, /sheets_kpi_hold|private invalid receipt|synthetic-source/u);

  saveHold(receipt);
  await report(17);
  assert.match(noteCard(), heldNotice);
  assert.doesNotMatch(replies.at(-1), invalidReceipt);
  assert.doesNotMatch(replies.at(-1), staleReceipt);
  assert.match(replies.at(-1), /البطاقة: \/kpicard 41؛ الاستثناء محفوظ وسيُراجع عند الفحص المجدول/u);
  assert.doesNotMatch(replies.at(-1), /\/kpihold 41 hold/u);
  await sync();
  assert.deepEqual(writes, ['fake-january', 'fake-december']);
  assert.deepEqual(score(december, 4).userEnteredValue, { numberValue: 0.82 });
  assert.deepEqual(db.prepare('SELECT original_text,original_at,received_at FROM messages WHERE id=41').get(), original);
  saveHold({ ...receipt, held: false, version: '2'.repeat(16) });
  await assert.rejects(sync(), /Invalid date in recorded KPI note/u, 'undo resumes the original guard without erasing the score');
  assert.deepEqual(writes, ['fake-january', 'fake-december']);
  await report(33);
  assert.doesNotMatch(replies.at(-1), invalidReceipt);
  assert.doesNotMatch(replies.at(-1), staleReceipt);
  assert.doesNotMatch(noteCard(), invalidReceipt);
  assert.doesNotMatch(noteCard(), staleReceipt);
  assert.deepEqual(readFileSync(backup), backupBytes);

  // Simulate a verified repair of the fixture record, not a bot command.
  saveHold(receipt); // Even a previously valid hold cannot suppress a now readable evaluation.
  const lastFailure = db.prepare('SELECT value FROM settings WHERE key=?').get(key).value;
  db.prepare("UPDATE messages SET received_at='2027-01-01T10:12:00Z' WHERE id=41").run();
  const providerCounts = [reads.length, writes.length];
  const receiptKey = kpiHoldKey(41);
  const savedReceipt = () => db.prepare('SELECT value FROM settings WHERE key=?').get(receiptKey).value;
  const holdBeforeReport = savedReceipt();
  await report(34);
  assert.match(replies.at(-1), /تاريخ التقييم صالح الآن محليًا[^\n]+لم يتأكّد تحديث الملف[^\n]+\/kpicard 41/u);
  assert.match(replies.at(-1), /بها مشكلة: 1/u);
  assert.doesNotMatch(replies.at(-1), /10:12|12:12|٨٠٪|synthetic-source|\/kpihold|رقم الرسالة في البوت/u);
  const realDraft = '{"type":"note","trainer_id":"a","task_id":null,"fixture":"private-repair-draft"}';
  updateDraft.run(realDraft);
  const repairedDraftState = draftState();
  await report(182);
  assert.match(replies.at(-1), /تاريخ التقييم صالح الآن محليًا[^\n]+لم يتأكّد تحديث الملف[^\n]+\/pending تصحيح id a/u);
  assert.doesNotMatch(replies.at(-1), /\/kpicard|\/kpihold|private-repair-draft|٨٠٪/u);
  assert.deepEqual(draftState(), repairedDraftState);
  restoreOriginal.run('تقييم جودة الشرح للأسبوع ٤، شهر ٢٠٢٦-١١: ٨٠٪');
  await report(183);
  assert.match(replies.at(-1), /التقييم لم يعد ضمن نطاق الملف/u);
  assert.doesNotMatch(replies.at(-1), /\/kpicard|\/kpihold|\/pending تصحيح id a/u);
  restoreOriginal.run(original.original_text);
  updateDraft.run(null);
  assert.deepEqual([reads.length, writes.length], providerCounts);
  assert.equal(savedReceipt(), holdBeforeReport);
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(key).value, lastFailure);
  await sync();
  assert.deepEqual(writes, ['fake-january', 'fake-december']);
  assert.deepEqual(score(december, 4).userEnteredValue, { numberValue: 0.82 });
  assert.equal(sheetSyncStatus(db, 'fake-december', now.getTime()).issue, undefined);
  assert.equal(kpiHoldContext(db, 41), null);
  await report(35);
  assert.doesNotMatch(replies.at(-1), /تاريخ التقييم صالح الآن محليًا|لم يتأكّد تحديث الملف/u);
  assert.doesNotMatch(noteCard(), heldNotice);
  assert.doesNotMatch(noteCard(), /تاريخه المحفوظ غير صالح/u);
  assert.ok(sheetRecordsByMonth(db, 'a', ['2026-12'], now).get('2026-12').evaluations
    .some(entry => entry.score === 0.8), 'the original note is usable again even with the old hold receipt');
});

test('a different explicit KPI score reports the protected cell while ordinary writes continue', async t => {
  const { db, sync, calls, weeks } = fixture(t);
  const values = week => weeks[week - 1].data[0].rowData[7].values;
  const protectedCell = (week, score) => { values(week)[3] = { ...cell(score), note: 'private-manual-fixture' }; };
  const add = (id, week, score, criterion = 'جودة الشرح') => db.prepare(`INSERT INTO messages
    (message_key, original_text, received_at, trainer_id, type, review)
    VALUES (?,?,'2025-12-03T10:00:00Z','trainer','note','recorded')`)
    .run(`score:${id}`, `تقييم ${criterion} للأسبوع ${week}: ${score}٪`);
  add(1, 1, 0);
  add(2, 3, 0);
  add(3, 4, 60);
  protectedCell(1, 0);
  protectedCell(2, 0.75);
  protectedCell(3, 0.35);
  const originals = [1, 2, 3].map(week => structuredClone(values(week).slice(3)));
  const status = () => sheetSyncStatus(db, 'fake-sheet-01');
  const messages = [];
  const report = message_id => sendSyncReport(db, [{ id: 'trainer', name: 'مدرب تجريبي',
    google_sheets: { '2025-12': 'fake-sheet-01' } }], { message_id, chat: { id: 7 } }, { month: '' },
  async text => { messages.push(text); }, () => Date.parse('2025-12-03T10:00:00Z'));

  await sync();
  await report(10);
  assert.deepEqual(status().protectedScores, [{ week: 2, cell: 'D8' }, { week: 3, cell: 'D8' }]);
  assert.equal(status().issue, undefined);
  assert.match(messages[0], /أُبقيت درجات يدوية عند آخر فحص[^\n]+D8[^\n]+الأسبوع 2[^\n]+D8[^\n]+الأسبوع 3/u);
  assert.doesNotMatch(messages[0], /الأسبوع 1|fake-sheet-01|private-manual-fixture|0\.75/u);
  assert.deepEqual([1, 2, 3].map(week => values(week).slice(3)), originals);
  assert.equal(values(4)[3].userEnteredValue.numberValue, 0.6);
  await sync();
  assert.deepEqual([calls.reads, calls.batches.length], [1, 1]);

  protectedCell(2, 0.8);
  protectedCell(3, 0);
  values(4)[3].userEnteredValue = cell(0.55).userEnteredValue; // A bot-owned cell manually edited in Sheets.
  const edited = structuredClone(values(4)[3]);
  add(4, 4, 65, 'جودة التلاخيص');
  await sync();
  assert.deepEqual(status().protectedScores, [{ week: 4, cell: 'D8' }]);
  assert.deepEqual(values(4)[3], edited);
  assert.equal(weeks[3].data[0].rowData[8].values[3].userEnteredValue.numberValue, 0.65);

  values(4)[3].userEnteredValue = cell(0.6).userEnteredValue;
  add(5, 1, 90, 'جودة التلاخيص');
  await sync();
  await report(11);
  assert.equal(status().protectedScores, undefined);
  assert.doesNotMatch(messages[1], /أُبقيت درجات يدوية/u);
  assert.deepEqual([calls.reads, calls.batches.length], [3, 3]);
});

test('scheduled Sheets rechecks fill cleared scores without rewriting protected or healthy cells', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-score-recheck-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const review = 'fixture-score-review', healthy = 'fixture-score-healthy';
  const trainers = [
    { id: 'review', name: 'مدرب تجريبي أول', google_sheets: { '2025-12': review } },
    { id: 'healthy', name: 'مدرب تجريبي ثان', google_sheets: { '2025-12': healthy } },
  ];
  const db = openDb(filename);
  try {
    loadTrainers(db, trainers);
    const note = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
      VALUES(?,?,'2025-12-03T10:00:00Z',?,'note','recorded')`);
    [80, 80, 75, 65].forEach((score, i) =>
      note.run(`recheck:${i}`, `تقييم جودة الشرح للأسبوع ${i + 1}: ${score}٪`, 'review'));
    note.run('recheck:healthy', 'تقييم جودة الشرح للأسبوع ١: ٧٠٪', 'healthy');
  } finally { db.close(); }

  const { workbook, weeks } = fakeWorkbook(trainers[0].name, 12, 2025);
  const books = new Map([[review, workbook], [healthy, fakeWorkbook(trainers[1].name, 12, 2025).workbook]]);
  const row = index => weeks[index].data[0].rowData[7].values;
  row(0)[3] = { note: 'synthetic blocker' };
  row(1)[3] = { ...cell(0.7), note: 'synthetic manual score' };
  row(2)[3] = { ...cell(0.4), note: 'synthetic conflicting score' };
  row(3)[3] = { userEnteredValue: { formulaValue: '=0.4' }, note: 'synthetic formula' };
  const preserved = [2, 3].map(i => structuredClone(row(i)[3]));
  const reads = [], writes = [], messages = [];
  const options = { filename, trainers, config: { chatId: 7, coordinatorId: 7 },
    api: { async send(text) { messages.push(text); }, async upload() { assert.fail('must not upload'); },
      sheets: {
        async read(id) { reads.push(id); return structuredClone(books.get(id)); },
        async write(id, changes) { writes.push([id, structuredClone(changes)]); applyCellChanges(books.get(id), changes); },
      } } };
  const at = date => ({ ...options, now: new Date(date), clock: () => Date.parse(date) });
  const check = date => run(at(date));
  const report = (date, message_id) => run({ ...at(date), update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync id review',
  } } });

  await check('2025-12-03T10:00:00Z');
  assert.deepEqual(reads, [review, healthy]);
  assert.deepEqual(writes.map(([id]) => id), [healthy]);
  delete row(0)[3].note;
  row(1)[3].userEnteredValue.numberValue = 0.8;
  const matching = structuredClone(row(1)[3]);
  await check('2025-12-03T10:59:59Z');
  await report('2025-12-03T11:00:00Z', 63);
  assert.match(messages.at(-1), /D8 \(الأسبوع 1\)/u);
  assert.deepEqual(reads, [review, healthy], '/sync does not re-read an eligible workbook');

  await check('2025-12-03T11:00:00Z');
  await check('2025-12-03T11:01:00Z');
  await report('2025-12-03T11:01:00Z', 64);
  assert.deepEqual(reads, [review, healthy, review]);
  assert.deepEqual(writes.map(([id]) => id), [healthy, review]);
  assert.equal(writes[1][1].length, 1);
  assert.deepEqual(row(0)[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(row(1)[3], matching, 'matching manual score needs no write');
  assert.deepEqual([2, 3].map(i => row(i)[3]), preserved);
  assert.doesNotMatch(messages.at(-1), /D8 \(الأسبوع [12]\)|fixture-score/u);
  assert.match(messages.at(-1), /D8 \(الأسبوع 3\)[^\n]+D8 \(الأسبوع 4\)/u);

  await check('2025-12-03T11:59:59Z');
  assert.deepEqual(reads, [review, healthy, review]);
  await check('2025-12-03T12:00:00Z');
  assert.deepEqual(reads, [review, healthy, review, review]);
  assert.equal(writes.length, 2, 'persistent manual protection does not trigger extra writes');
});

test('protected-score rechecks respect both account and per-file retry delays', async t => {
  for (const code of [429, 503]) await t.test(`HTTP ${code}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'trainer-score-recheck-delay-'));
    t.after(() => rmSync(dir, { recursive: true }));
    const filename = join(dir, 'tracker.sqlite');
    const [first, second] = ['fixture-recheck-first', 'fixture-recheck-second'];
    const trainers = [
      { id: 'first', name: 'مدرب تجريبي أول', google_sheets: { '2025-12': first } },
      { id: 'second', name: 'مدرب تجريبي ثان', google_sheets: { '2025-12': second } },
    ];
    const db = openDb(filename);
    try {
      loadTrainers(db, trainers);
      const save = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
        VALUES(?,'تقييم جودة الشرح للأسبوع ١: ٨٠٪','2025-12-03T10:00:00Z',?,'note','recorded')`);
      trainers.forEach(trainer => save.run(`recheck:${trainer.id}`, trainer.id));
    } finally { db.close(); }
    const books = new Map(trainers.map(trainer => [trainer.google_sheets['2025-12'], fakeWorkbook(trainer.name, 12, 2025)]));
    const row = id => books.get(id).weeks[0].data[0].rowData[7].values;
    for (const id of books.keys()) row(id)[3] = { note: 'synthetic blocker' };
    const reads = [], writes = [], messages = [];
    let failFirst = false;
    const options = { filename, trainers, config: { chatId: 7, coordinatorId: 7 },
      api: { async send(text) { messages.push(text); }, async upload() { assert.fail('must not upload'); },
        sheets: {
          async read(id) {
            reads.push(id);
            if (failFirst && id === first) throw new ProviderRequestError('Google Sheets read', code, '95');
            return structuredClone(books.get(id).workbook);
          },
          async write(id, changes) { writes.push(id); applyCellChanges(books.get(id).workbook, changes); },
        } } };
    const at = (time, update) => {
      const now = new Date(`2025-12-03T${time}Z`);
      return run({ ...options, now, clock: () => now.getTime(), update });
    };
    const report = (time, message_id) => at(time, { message: {
      message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync id first',
    } });

    await at('10:00:00');
    assert.deepEqual(reads, [first, second]);
    assert.deepEqual(writes, []);
    for (const id of books.keys()) delete row(id)[3].note;
    failFirst = true;
    await assert.rejects(at('11:00:00'), new RegExp(`Google Sheets read: HTTP ${code}`, 'u'));
    const accountLimited = code === 429;
    const waitingReads = [first, second, first, ...(accountLimited ? [] : [second])];
    const waitingWrites = accountLimited ? [] : [second];
    assert.deepEqual(reads, waitingReads);
    assert.deepEqual(writes, waitingWrites);
    await report('11:00:01', 65);
    assert.match(messages.at(-1), /D8 \(الأسبوع 1\)/u);
    assert.match(messages.at(-1), /2025-12-03 13:02/u);
    assert.doesNotMatch(messages.at(-1), /fixture-recheck|٨٠٪/u);
    if (accountLimited) assert.match(messages.at(-1), /مزامنة Google Sheets مؤجّلة/u);
    else assert.match(messages.at(-1), /HTTP 503[^\n]+مؤجّل/u);

    failFirst = false;
    await at('11:01:34.999');
    assert.deepEqual(reads, waitingReads, 'no reads before the provider deadline');
    assert.deepEqual(writes, waitingWrites);
    await at('11:01:35');
    assert.deepEqual(reads, [...waitingReads, first, ...(accountLimited ? [second] : [])]);
    assert.deepEqual(writes, accountLimited ? [first, second] : [second, first]);
    for (const id of books.keys()) assert.equal(row(id)[3].userEnteredValue.numberValue, 0.8);
    await report('11:01:36', 66);
    assert.doesNotMatch(messages.at(-1), /مؤجّل|D8|HTTP 4|HTTP 5/u);
  });
});

test('two tabs with the same normalized name are not treated as a unique destination', async t => {
  const { db, sync, calls, weeks, workbook } = fixture(t);
  const weeklyCopy = structuredClone(weeks[1]);
  weeklyCopy.properties = { ...weeklyCopy.properties, title: 'الاسبوع ٢', sheetId: 45 };
  const planCopy = structuredClone(workbook.sheets[0]);
  planCopy.properties = { ...planCopy.properties, title: 'خُطّة المهام - شهر ١٢', sheetId: 46 };
  const messages = [];
  const report = message_id => sendSyncReport(db, [{ id: 'trainer', name: 'مدرب تجريبي',
    google_sheets: { '2025-12': 'fake-sheet-01' } }], { message_id, chat: { id: 7 } }, { month: '' },
  async text => { messages.push(text); }, () => Date.parse('2025-12-03T10:00:00Z'));

  workbook.sheets.push(weeklyCopy);
  await assert.rejects(sync(), /multiple tabs match KPI week 2/u);
  assert.equal(calls.batches.length, 0);
  await report(20);
  assert.match(messages[0], /أكثر من تبويب يطابق «الأسبوع 2»/u);
  assert.doesNotMatch(messages[0], /fake-sheet-01|الاسبوع ٢/u);

  weeklyCopy.properties.title = 'أرشيف الأسبوع الثاني';
  workbook.sheets.push(planCopy);
  await assert.rejects(sync(), /multiple tabs match the plan/u);
  await report(21);
  assert.match(messages[1], /أكثر من تبويب يطابق خطة المهام/u);
  assert.equal(calls.batches.length, 0);

  planCopy.properties.title = 'أرشيف الخطة';
  await sync();
  await sync();
  assert.deepEqual(calls.batches.map(batch => batch[0].updateCells.start.sheetId), [2]);
  assert.equal(calls.reads, 3);
  assert.deepEqual(weeklyCopy.data[0].rowData[7].values[3], {});
  assert.equal(weeks[1].data[0].rowData[7].values[3].userEnteredValue.numberValue, 0.8);
});

test('ambiguous or invalid numeric tab identities cannot route a Sheets write to the wrong week', async t => {
  const db = openDb(); t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-private-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-private-second' } },
  ];
  loadTrainers(db, trainers);
  const books = trainers.map(trainer => fakeWorkbook(trainer.name, 1, 2026));
  const [first, second] = books;
  const ids = trainers.map(trainer => trainer.google_sheets['2026-01']);
  let now = Date.parse('2026-01-15T12:00:00Z');
  const note = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,'note','recorded')`);
  note.run('fixture:first', 'تقييم جودة الشرح للأسبوع ٢: ٨٠٪', new Date(now).toISOString(), 'a');
  note.run('fixture:second', 'تقييم جودة الشرح للأسبوع ٢: ٨٠٪', new Date(now).toISOString(), 'b');
  let writes = [], reads = [];
  const api = googleSheetsApi({ helpers: { async httpRequestWithAuthentication(_, options) {
    const id = decodeURIComponent(new URL(options.url).pathname.split('/').at(-1).replace(/:batchUpdate$/u, ''));
    const { workbook } = books[ids.indexOf(id)];
    if (options.method === 'GET') {
      reads.push(id);
      return { statusCode: 200, body: { ...structuredClone(workbook), spreadsheetId: id } };
    }
    writes.push({ id, requests: structuredClone(options.body.requests) });
    applyCellChanges(workbook, options.body.requests);
    return { statusCode: 200, body: { spreadsheetId: id, replies: options.body.requests.map(() => ({})) } };
  } } });
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(now), () => now);
  const score = (book, week) => book.weeks[week - 1].data[0].rowData[7].values[3].userEnteredValue?.numberValue;
  const status = () => sheetSyncStatus(db, ids[0], now);
  const report = async message_id => {
    const m = { message_id, text: '/sync 2026-01', chat: { id: 7, type: 'private' } };
    const out = [];
    await sendSyncReport(db, trainers, m, parseSyncRequest(m), async text => out.push(text), () => now);
    assert.doesNotMatch(out.join('\n'), /synthetic-private|private-archive|private-id|٦٠٪|٨٠٪/u);
    return out.join('\n');
  };

  // Week 2 and week 1 look like separate correct titles, but share an ID.
  first.weeks[1].properties.sheetId = 1;
  await assert.rejects(sync(), /duplicate tab identity/u);
  assert.deepEqual(writes.map(item => item.id), [ids[1]], 'healthy workbook is not blocked');
  assert.equal(score(first, 1), undefined);
  assert.equal(score(first, 2), undefined);
  assert.equal(score(second, 2), 0.8);
  assert.deepEqual(status().issue.code, 'sheet_id_duplicate');
  assert.equal(status().lastSuccess, undefined);
  assert.match(await report(1), /معرّف تبويب مكرّر في قراءة الملف؛ لم تُكتب تغييرات/u);

  first.weeks[1].properties.sheetId = 2;
  now += 60000;
  await sync();
  assert.equal(score(first, 2), 0.8);
  assert.equal(score(first, 1), undefined);
  assert.deepEqual(writes.at(-1).requests.map(r => r.updateCells.start.sheetId), [2]);
  const success = status().lastSuccess;
  assert.ok(success);
  now += 60000;
  note.run('fixture:updated', 'تقييم جودة الشرح للأسبوع ٢: ٦٠٪', new Date(now).toISOString(), 'a');
  writes = []; reads = [];
  for (const id of [0, -1, '2', 2.5, undefined, Number.MAX_SAFE_INTEGER + 1, 'private-id']) {
    first.weeks[1].properties.sheetId = id;
    const duplicate = id === 0; // Plan's ID 0 is valid, but not twice.
    await assert.rejects(sync(), duplicate ? /duplicate tab identity/u : /invalid tab identity/u);
    assert.equal(status().issue.code, duplicate ? 'sheet_id_duplicate' : 'sheet_id_invalid');
    assert.equal(status().lastSuccess, success, 'preserve the earlier confirmed time');
    assert.equal(score(first, 2), 0.8);
    assert.deepEqual(writes, []);
  }
  assert.match(await report(2), /معرّف تبويب غير صالح في قراءة الملف؛ لم تُكتب تغييرات/u);
  first.weeks[1].properties.sheetId = 2;
  first.workbook.sheets.push(sheet(2, 'private-archive', []));
  await assert.rejects(sync(), /duplicate tab identity/u);
  assert.deepEqual(writes, [], 'even an unrelated archive tab cannot alias a write target');
  first.workbook.sheets.at(-1).properties.sheetId = 20;
  now += 60000;
  await sync();
  assert.equal(score(first, 1), undefined);
  assert.equal(score(first, 2), 0.6);
  assert.deepEqual(writes.map(item => item.id), [ids[0]]);
  assert.deepEqual(writes[0].requests.map(r => r.updateCells.start.sheetId), [2]);
  assert.deepEqual(first.weeks[1].data[0].rowData[7].values[4], first.formula);
  assert.deepEqual(first.weeks[1].data[0].rowData[7].values[5], first.manual);
  assert.equal(status().issue, undefined);
  assert.notEqual(status().lastSuccess, success);
  assert.ok(reads.every(id => id === ids[0]));
});

test('offset or segmented grid data cannot shift a plan or KPI write to neighboring cells', async t => {
  const db = openDb(); t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-private-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-private-second' } },
  ];
  loadTrainers(db, trainers);
  const books = trainers.map(trainer => fakeWorkbook(trainer.name, 1, 2026));
  const [first, second] = books, ids = trainers.map(t => t.google_sheets['2026-01']);
  let instant = Date.parse('2026-01-15T12:00:00Z');
  const note = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,'note','recorded')`);
  note.run('fixture:first', 'تقييم جودة الشرح للأسبوع ٢: ٨٠٪', new Date(instant).toISOString(), 'a');
  note.run('fixture:second', 'تقييم جودة الشرح للأسبوع ٢: ٨٠٪', new Date(instant).toISOString(), 'b');
  const firstGrid = first.weeks[1].data[0], planGrid = first.workbook.sheets[0].data[0];
  let writes = [];
  const api = googleSheetsApi({ helpers: { async httpRequestWithAuthentication(_, options) {
    const id = decodeURIComponent(new URL(options.url).pathname.split('/').at(-1).replace(/:batchUpdate$/u, ''));
    const { workbook } = books[ids.indexOf(id)];
    if (options.method === 'GET') {
      assert.match(options.qs.fields, /data\(startRow,startColumn,rowData\(/u);
      return { statusCode: 200, body: { ...structuredClone(workbook), spreadsheetId: id } };
    }
    writes.push({ id, requests: structuredClone(options.body.requests) });
    applyCellChanges(workbook, options.body.requests);
    return { statusCode: 200, body: { spreadsheetId: id, replies: options.body.requests.map(() => ({})) } };
  } } });
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(instant), () => instant);
  const status = () => sheetSyncStatus(db, ids[0], instant);
  const score = book => book.weeks[1].data[0].rowData[7].values[3].userEnteredValue?.numberValue;
  const report = async id => {
    const message = { message_id: id, text: '/sync 2026-01', chat: { id: 7, type: 'private' } };
    const replies = [];
    await sendSyncReport(db, trainers, message, parseSyncRequest(message), async text => replies.push(text), () => instant);
    const text = replies.join('\n');
    assert.doesNotMatch(text, /synthetic-private|private-grid|٨٠٪|٦٠٪/u);
    return text;
  };
  firstGrid.startRow = 1;
  firstGrid.startColumn = 1;
  await assert.rejects(sync(), /grid does not have a verified A1 origin/u);
  assert.deepEqual(writes.map(item => item.id), [ids[1]]);
  assert.equal(score(second), 0.8);
  assert.equal(score(first), undefined);
  assert.equal(status().lastSuccess, undefined);
  assert.equal(status().issue.code, 'sheet_grid_origin');
  assert.match(await report(1), /بداية بيانات تبويب «الأسبوع 2» من A1؛ لم تُكتب تغييرات/u);

  firstGrid.startRow = 0;
  firstGrid.startColumn = 0;
  instant += 60_000;
  await sync();
  assert.equal(score(first), 0.8);
  assert.deepEqual(writes.at(-1).requests.map(r => r.updateCells.start), [{ sheetId: 2, rowIndex: 7, columnIndex: 3 }]);
  const success = status().lastSuccess;
  assert.ok(success);
  instant += 60_000;
  note.run('fixture:updated', 'تقييم جودة الشرح للأسبوع ٢: ٦٠٪', new Date(instant).toISOString(), 'a');
  writes = [];
  const week = first.weeks[1], plan = first.workbook.sheets[0];
  const badCases = [
    [week, [{ ...firstGrid, startRow: 1 }]],
    [week, [{ ...firstGrid, startColumn: -1 }]],
    [week, [{ ...firstGrid, startRow: '0' }]],
    [week, [{ ...firstGrid, startColumn: null }]],
    [week, [firstGrid, { startRow: 1, rowData: [] }]],
    [week, [{ ...firstGrid, rowData: 'private-grid' }]],
    [plan, [{ ...planGrid, startColumn: 1 }]],
  ];
  for (const [tab, malformed] of badCases) {
    const original = tab.data;
    tab.data = malformed;
    await assert.rejects(sync(), /grid does not have a verified A1 origin/u);
    assert.equal(status().issue.code, 'sheet_grid_origin');
    assert.equal(status().lastSuccess, success);
    assert.deepEqual(writes, []);
    tab.data = original;
    assert.equal(score(first), 0.8);
  }
  assert.match(await report(2), /بداية بيانات تبويب خطة المهام من A1؛ لم تُكتب تغييرات/u);
  // Omitted zero offsets and an unrelated archive with no grid are valid.
  delete firstGrid.startRow; delete firstGrid.startColumn;
  first.workbook.sheets.push({ properties: { sheetId: 20, title: 'أرشيف' } });
  instant += 60_000;
  await sync();
  assert.equal(score(first), 0.6);
  assert.deepEqual(writes.map(item => item.id), [ids[0]]);
  assert.deepEqual(writes[0].requests.map(r => r.updateCells.start), [{ sheetId: 2, rowIndex: 7, columnIndex: 3 }]);
  assert.deepEqual(first.weeks[1].data[0].rowData[7].values[4], first.formula);
  assert.deepEqual(first.weeks[1].data[0].rowData[7].values[5], first.manual);
  assert.equal(status().issue, undefined);
  assert.notEqual(status().lastSuccess, success);
});

test('malformed cell and row shapes must not be interpreted as empty writable cells', async t => {
  const db = openDb(); t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-private-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-private-second' } },
  ];
  loadTrainers(db, trainers);
  const books = trainers.map(trainer => fakeWorkbook(trainer.name, 1, 2026));
  const [first, second] = books, ids = trainers.map(t => t.google_sheets['2026-01']);
  let instant = Date.parse('2026-01-15T12:00:00Z');
  const note = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,'note','recorded')`);
  note.run('fixture:first', 'تقييم جودة الشرح للأسبوع ٢: ٨٠٪', new Date(instant).toISOString(), 'a');
  note.run('fixture:second', 'تقييم جودة الشرح للأسبوع ٢: ٨٠٪', new Date(instant).toISOString(), 'b');
  let writes = [];
  const api = googleSheetsApi({ helpers: { async httpRequestWithAuthentication(_, options) {
    const id = decodeURIComponent(new URL(options.url).pathname.split('/').at(-1).replace(/:batchUpdate$/u, ''));
    const { workbook } = books[ids.indexOf(id)];
    if (options.method === 'GET') return { statusCode: 200, body: { ...structuredClone(workbook), spreadsheetId: id } };
    writes.push({ id, requests: structuredClone(options.body.requests) });
    applyCellChanges(workbook, options.body.requests);
    return { statusCode: 200, body: { spreadsheetId: id, replies: options.body.requests.map(() => ({})) } };
  } } });
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(instant), () => instant);
  const status = () => sheetSyncStatus(db, ids[0], instant);
  const weekRows = first.weeks[1].data[0].rowData, planRows = first.workbook.sheets[0].data[0].rowData;
  const cells = weekRows[7].values;
  const report = async id => {
    const m = { message_id: id, text: '/sync 2026-01', chat: { id: 7, type: 'private' } };
    const out = [];
    await sendSyncReport(db, trainers, m, parseSyncRequest(m), async text => out.push(text), () => instant);
    assert.doesNotMatch(out.join('\n'), /synthetic-private|private malformed|٨٠٪|٦٠٪/u);
    return out.join('\n');
  };
  cells[3] = 'private malformed existing cell';
  await assert.rejects(sync(), error => {
    assert.match(error.message, /invalid row or cell data/u);
    assert.doesNotMatch(error.stack, /private malformed/u);
    return true;
  });
  assert.deepEqual(writes.map(item => item.id), [ids[1]]);
  assert.equal(second.weeks[1].data[0].rowData[7].values[3].userEnteredValue.numberValue, 0.8);
  assert.equal(cells[3], 'private malformed existing cell');
  assert.equal(status().issue.code, 'sheet_grid_shape');
  assert.equal(status().lastSuccess, undefined);
  assert.match(await report(1), /بنية الصفوف أو الخلايا في تبويب «الأسبوع 2»؛ لم تُكتب تغييرات/u);
  cells[3] = {};
  // Google may omit values for an empty row and omit trailing cells.
  planRows[5] = {};
  planRows[6].values[5] = { note: 'ملاحظة جانبية' }; // Sparse preceding cells remain empty.
  instant += 60_000;
  await sync();
  assert.equal(cells[3].userEnteredValue.numberValue, 0.8);
  const success = status().lastSuccess, confirmedCell = structuredClone(cells[3]);
  instant += 60_000;
  note.run('fixture:updated', 'تقييم جودة الشرح للأسبوع ٢: ٦٠٪', new Date(instant).toISOString(), 'a');
  writes = [];
  const malformed = [
    [cells, 3, []], [cells, 3, null], [cells, 3, { userEnteredValue: 'private malformed value' }],
    [cells, 3, { note: ['private malformed note'] }], [cells, 3, { dataValidation: 'private malformed rule' }],
    [weekRows[7], 'values', { 0: cells[0] }], [weekRows, 7, 'private malformed row'],
    [planRows, 5, { values: ['private malformed plan cell'] }],
  ];
  for (const [parent, key, value] of malformed) {
    const original = parent[key];
    parent[key] = value;
    await assert.rejects(sync(), /invalid row or cell data/u);
    assert.equal(status().issue.code, 'sheet_grid_shape');
    assert.equal(status().lastSuccess, success);
    assert.deepEqual(writes, []);
    parent[key] = original;
    assert.deepEqual(cells[3], confirmedCell);
  }
  assert.match(await report(2), /بنية الصفوف أو الخلايا في تبويب خطة المهام؛ لم تُكتب تغييرات/u);
  instant += 60_000;
  await sync();
  assert.equal(cells[3].userEnteredValue.numberValue, 0.6);
  assert.deepEqual(writes.map(item => item.id), [ids[0]]);
  assert.deepEqual(writes[0].requests.map(r => r.updateCells.start), [{ sheetId: 2, rowIndex: 7, columnIndex: 3 }]);
  assert.deepEqual(cells[4], first.formula);
  assert.deepEqual(cells[5], first.manual);
  assert.equal(status().issue, undefined);
  assert.notEqual(status().lastSuccess, success);
});

test('inconsistent or undersized grid dimensions cannot authorize a Sheets write', async t => {
  const db = openDb(); t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-private-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-private-second' } },
  ];
  loadTrainers(db, trainers);
  const books = trainers.map(trainer => fakeWorkbook(trainer.name, 1, 2026));
  const [first, second] = books, ids = trainers.map(t => t.google_sheets['2026-01']);
  const note = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,'note','recorded')`);
  let now = Date.parse('2026-01-15T12:00:00Z'), writes = [];
  const add = (key, score, trainer) => note.run(key, 'تقييم جودة الشرح للأسبوع ٢: ' + score + '٪', new Date(now).toISOString(), trainer);
  add('fixture:a:1','٨٠','a');
  add('fixture:b:1','٨٠','b');
  const api = googleSheetsApi({ helpers: { async httpRequestWithAuthentication(_, options) {
    const id = decodeURIComponent(new URL(options.url).pathname.split('/').at(-1).replace(/:batchUpdate$/u, ''));
    const { workbook } = books[ids.indexOf(id)];
    if (options.method === 'GET') {
      assert.match(options.qs.fields,/gridProperties\(rowCount,columnCount\)/u);
      return { statusCode: 200, body: { ...structuredClone(workbook), spreadsheetId: id } };
    }
    writes.push({ id, requests: structuredClone(options.body.requests) });
    applyCellChanges(workbook, options.body.requests);
    return { statusCode: 200, body: { spreadsheetId: id, replies: options.body.requests.map(() => ({})) } };
  } } });
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(now), () => now);
  const status = () => sheetSyncStatus(db, ids[0], now);
  const week = first.weeks[1], plan = first.workbook.sheets[0];
  const score = book => book.weeks[1].data[0].rowData[7].values[3].userEnteredValue?.numberValue;
  const report = async message_id => {
    const m = { message_id, text: '/sync 2026-01', chat: { id: 7, type: 'private' } };
    const out = [];
    await sendSyncReport(db, trainers, m, parseSyncRequest(m), async text => out.push(text), () => now);
    const text = out.join('\n');
    assert.doesNotMatch(text, /synthetic-private|private-grid|٨٠٪|٦٠٪/u);
    return text;
  };
  week.properties.gridProperties = { rowCount: 7, columnCount: 3 };
  await assert.rejects(sync(), /invalid or inconsistent grid dimensions/u);
  assert.deepEqual(writes.map(item => item.id), [ids[1]]);
  assert.equal(score(first), undefined);
  assert.equal(score(second), 0.8);
  assert.equal(status().lastSuccess, undefined);
  assert.equal(status().issue.code, 'sheet_grid_dimensions');
  assert.match(await report(1), /أبعاد تبويب «الأسبوع 2» غير صالحة أو لا تطابق البيانات المقروءة؛ لم تُكتب تغييرات/u);
  week.properties.gridProperties = { rowCount: 100, columnCount: 6 };
  now += 60_000;
  await sync();
  assert.equal(score(first), 0.8);
  const success = status().lastSuccess;
  now += 60_000;
  add('fixture:a:2','٦٠','a');
  writes = [];
  for (const [sheet, dimensions] of [
    [week, { rowCount: 100, columnCount: 5 }],
    [week, { rowCount: 13, columnCount: 6 }],
    [week, { rowCount: 100 }],
    [week, { rowCount: 'private-grid', columnCount: 6 }],
    [plan, { rowCount: -1, columnCount: 20 }],
    [plan, { rowCount: 100, columnCount: 4 }],
  ]) {
    const original = sheet.properties.gridProperties;
    sheet.properties.gridProperties = dimensions;
    await assert.rejects(sync(), /invalid or inconsistent grid dimensions/u);
    assert.equal(status().lastSuccess, success);
    assert.deepEqual(writes, []);
    assert.equal(score(first), 0.8);
    sheet.properties.gridProperties = original;
  }
  assert.match(await report(2), /أبعاد تبويب خطة المهام غير صالحة أو لا تطابق البيانات المقروءة/u);
  // Even hidden trailing data beyond the advertised width is contradictory.
  week.data[0].rowData[7].values.push({ note: 'private-grid' });
  await assert.rejects(sync(), /invalid or inconsistent grid dimensions/u);
  week.data[0].rowData[7].values.pop();
  // Valid repaired read targets exactly D8, with formula and manual notes intact.
  now += 60_000;
  await sync();
  assert.equal(score(first), 0.6);
  assert.deepEqual(writes.map(item => item.id), [ids[0]]);
  assert.deepEqual(writes[0].requests.map(r => r.updateCells.start), [{ sheetId: 2, rowIndex: 7, columnIndex: 3 }]);
  assert.deepEqual(week.data[0].rowData[7].values[4], first.formula);
  assert.deepEqual(week.data[0].rowData[7].values[5], first.manual);
  assert.equal(status().issue, undefined);
});

test('a truncated last plan section uses actual grid capacity before inserting overflow', async t => {
  const db = openDb();t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'fixture-grid-book' } };
  loadTrainers(db, [trainer]);
  for (const id of [1,2]) {
    db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a','private title','2026-01-25T10:00:00Z')").run(id);
    db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
      VALUES (?,?,'a','request','recorded',?,'يرجى إرسال التقرير','2026-01-23T10:00:00Z')`).run(id,'fixture:'+id,id);
  }
  const { workbook } = fakeWorkbook(trainer.name,1,2026);
  const sheet = workbook.sheets[0], rows = sheet.data[0].rowData;
  const heading = rows.findIndex(row => row.values[0]?.userEnteredValue?.stringValue === 'الأسبوع 4');
  const start = heading + 2;
  rows.splice(start); // Google can omit all trailing blank rows.
  sheet.properties.gridProperties = { rowCount: start + 1, columnCount: 5 };
  const writes = [], now = new Date('2026-01-23T12:00:00Z');
  const api = { async read() { return workbook; }, async write(_id, requests) { writes.push(...requests); } };
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  await sync();
  const changes = writes.filter(r => r.updateCells && r.updateCells.start.sheetId === 0);
  const insert = writes.find(r => r.insertDimension)?.insertDimension.range;
  assert.deepEqual(insert, { sheetId: 0, dimension: 'ROWS', startIndex: start, endIndex: start + 1 });
  assert.ok(changes.length > 0 && changes.every(r => r.updateCells.start.rowIndex === start));
  assert.ok(changes.every(r => r.updateCells.start.columnIndex < 5));
  // With no in-grid task row, never generate an out-of-grid direct update.
  sheet.properties.gridProperties.rowCount = start;
  db.prepare("UPDATE tasks SET due_at='2026-01-26T10:00:00Z' WHERE id=1").run();
  writes.length = 0;
  await assert.rejects(sync(), /Plan week has no valid task slot/u);
  assert.deepEqual(writes, []);
});

test('merged writable cells and row insertion boundaries hold only the affected workbook', async t => {
  const db = openDb(); t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-private-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-private-second' } },
  ];
  loadTrainers(db, trainers);
  const books = trainers.map(trainer => fakeWorkbook(trainer.name, 1, 2026));
  const [first, second] = books, ids = trainers.map(t => t.google_sheets['2026-01']);
  const note = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,'note','recorded')`);
  let now = Date.parse('2026-01-01T12:00:00Z'), writes = [];
  const add = (key, score, trainer) => note.run(key, 'تقييم جودة الشرح للأسبوع ٢: ' + score + '٪', new Date(now).toISOString(), trainer);
  add('fixture:a:1','٨٠','a'); add('fixture:b:1','٨٠','b');
  const api = googleSheetsApi({ helpers: { async httpRequestWithAuthentication(_, options) {
    const id = decodeURIComponent(new URL(options.url).pathname.split('/').at(-1).replace(/:batchUpdate$/u, ''));
    const { workbook } = books[ids.indexOf(id)];
    if (options.method === 'GET') {
      assert.match(options.qs.fields,/merges\(sheetId,startRowIndex,endRowIndex,startColumnIndex,endColumnIndex\)/u);
      return { statusCode: 200, body: { ...structuredClone(workbook), spreadsheetId: id } };
    }
    writes.push({ id, requests: structuredClone(options.body.requests) });
    // No valid fixture below requires structural edits; the last one must
    // be blocked before the insert can touch a side-column merge.
    applyCellChanges(workbook, options.body.requests);
    return { statusCode: 200, body: { spreadsheetId: id, replies: options.body.requests.map(() => ({})) } };
  } } });
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(now), () => now);
  const status = () => sheetSyncStatus(db, ids[0], now);
  const week = first.weeks[1], plan = first.workbook.sheets[0];
  const score = book => book.weeks[1].data[0].rowData[7].values[3].userEnteredValue?.numberValue;
  const merge = (sheetId,startRowIndex,endRowIndex,startColumnIndex,endColumnIndex) =>
    ({sheetId,startRowIndex,endRowIndex,startColumnIndex,endColumnIndex});
  const report = async message_id => {
    const m = { message_id, text: '/sync 2026-01', chat: { id: 7, type: 'private' } };
    const out = [];
    await sendSyncReport(db, trainers, m, parseSyncRequest(m), async text => out.push(text), () => now);
    const text = out.join('\n');
    assert.doesNotMatch(text, /synthetic-private|private-range|٨٠٪|٦٠٪/u);
    return text;
  };
  week.merges = [merge(2,7,8,2,4)]; // C8:D8, includes the intended score cell.
  await assert.rejects(sync(), /KPI criterion cells intersect a merged range/u);
  assert.deepEqual(writes.map(item => item.id), [ids[1]]);
  assert.equal(score(first), undefined);
  assert.equal(score(second), 0.8);
  assert.equal(status().lastSuccess, undefined);
  assert.match(await report(1), /دمج خلايا يتعارض[^\n]+الأسبوع 2[^\n]+C8[^\n]+لم تُكتب تغييرات/u);

  // Header mergers outside both write areas remain harmless.
  week.merges = [merge(2,0,1,0,2)];
  plan.merges = [{endRowIndex:1,endColumnIndex:2}]; // Sheet 0/starts 0 omitted.
  const headerMerges = structuredClone([week.merges, plan.merges]);
  now += 60_000;
  await sync();
  assert.equal(score(first), 0.8);
  assert.deepEqual([week.merges,plan.merges],headerMerges);
  const success = status().lastSuccess;
  now += 60_000;
  add('fixture:a:2','٦٠','a');
  writes = [];
  const invalid = [
    [week,[merge(2,7,7,2,4)]],
    [week,[merge(2,7,8,2,21)]],
    [week,[merge(1,7,8,2,4)]],
    [week,[merge(2,7,8,'private-range',4)]],
    [week,{}],
  ];
  for (const [sheet,ranges] of invalid) {
    const prior = sheet.merges;
    sheet.merges = ranges;
    await assert.rejects(sync(), /invalid merged range metadata/u);
    assert.equal(status().lastSuccess,success);
    assert.deepEqual(writes,[]);
    sheet.merges = prior;
  }
  assert.match(await report(2), /تعذّر التحقّق من بيانات الخلايا المدمجة[^\n]+الأسبوع 2/u);
  plan.merges = [merge(0,5,6,1,3)];
  await assert.rejects(sync(), /Plan task cells intersect a merged range/u);
  assert.equal(status().lastSuccess,success);
  assert.match(await report(3), /دمج خلايا يتعارض[^\n]+خطة المهام[^\n]+B6/u);
  assert.deepEqual(writes,[]);
  plan.merges = headerMerges[1];
  now += 60_000;
  await sync();
  assert.equal(score(first),0.6);
  assert.deepEqual(writes.map(item=>item.id),[ids[0]]);
  assert.deepEqual(week.data[0].rowData[7].values[4],first.formula);
  assert.deepEqual(week.data[0].rowData[7].values[5],first.manual);

  // A merge wholly outside A:E is fine until an overflow insertion would
  // split it. Do not insert a row through a supervisor's side-column merge.
  const planRows = plan.data[0].rowData;
  for (let i=5; i<=7; i++) planRows[i] = row(cell('مدخل يدوي'),cell('ملاحظة جانبية'));
  plan.merges = [merge(0,6,8,5,6)];
  db.exec("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(42,'a','fixture task','2026-01-02T10:00:00Z'); INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES(42,'fixture:plan','a','request','recorded',42,'يرجى إرسال التقرير','2026-01-01T10:00:00Z')");
  const before = structuredClone(first.workbook);
  writes = []; now += 60_000;
  await assert.rejects(sync(), /Plan insertion would split a merged range/u);
  assert.deepEqual(writes,[]);
  assert.deepEqual(first.workbook,before);
});

test('Sheets does not plan or write changes using a different workbook response', async t => {
  const { db, workbook, weeks } = fixture(t);
  const spreadsheetId = 'fake-sheet-01', instant = Date.parse('2025-12-03T10:00:00Z');
  const trainers = [{ id: 'trainer', name: 'مدرب تجريبي', google_sheets: { '2025-12': spreadsheetId } }];
  let returnedId = 'synthetic-wrong-workbook', readStatus = 200, responseError = null;
  const calls = [];
  const api = googleSheetsApi({ helpers: { async httpRequestWithAuthentication(_credential, options) {
    calls.push(options.method);
    if (options.method === 'GET') return { statusCode: readStatus, body: { ...structuredClone(workbook), spreadsheetId: returnedId, error: responseError } };
    assert.equal(returnedId, spreadsheetId, 'must not write based on a different file');
    applyCellChanges(workbook, options.body.requests);
    return { statusCode: 200, body: { spreadsheetId, replies: options.body.requests.map(() => ({})), error: null } };
  } } });
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(instant), () => instant);
  await assert.rejects(sync(), /Google Sheets read: spreadsheet identity could not be verified/u);
  assert.deepEqual(calls, ['GET']);
  assert.deepEqual(weeks[1].data[0].rowData[7].values[3], {});
  const report = [];
  await sendSyncReport(db, trainers, { message_id: 30, chat: { id: 7 } }, { month: '' },
    async text => { report.push(text); }, () => instant);
  assert.match(report[0], /تعذّر التحقّق من هوية الملف المقروء[^\n]+لم تُكتب تغييرات/u);
  assert.doesNotMatch(report[0], /synthetic-wrong-workbook|fake-sheet-01/u);

  returnedId = spreadsheetId;
  readStatus = 206;
  await assert.rejects(sync(), /spreadsheet identity could not be verified/u);
  assert.deepEqual(calls, ['GET', 'GET']);
  assert.deepEqual(weeks[1].data[0].rowData[7].values[3], {});
  readStatus = 200;
  responseError = { code: 403, message: 'synthetic-private-error' };
  await assert.rejects(sync(), error => {
    assert.match(error.message, /spreadsheet identity could not be verified/u);
    assert.doesNotMatch(error.stack, /synthetic-private-error/u);
    return true;
  });
  assert.deepEqual(calls, ['GET', 'GET', 'GET']);
  assert.deepEqual(weeks[1].data[0].rowData[7].values[3], {});
  responseError = null;
  await sync();
  assert.deepEqual(calls, ['GET', 'GET', 'GET', 'GET', 'POST']);
  assert.equal(weeks[1].data[0].rowData[7].values[3].userEnteredValue.numberValue, 0.8);
  assert.deepEqual(sheetSyncStatus(db, spreadsheetId, instant), { lastSuccess: new Date(instant).toISOString() });
});

for (const { previousSuccess, applied, label, responseStatus, contradictory = false } of [
  { previousSuccess: false, applied: true, label: 'first write', responseStatus: 200 },
  { previousSuccess: true, applied: true, label: 'after confirmed sync', responseStatus: 202 },
  { previousSuccess: true, applied: false, label: 'new values were not applied', responseStatus: 200 },
  { previousSuccess: true, applied: true, label: 'HTTP 200 with an explicit error after applying changes', responseStatus: 200, contradictory: true },
  { previousSuccess: true, applied: false, label: 'HTTP 200 with an explicit error without applying changes', responseStatus: 200, contradictory: true },
]) {
  test(`Sheets re-reads after an incomplete receipt and only writes missing changes (${label})`, async t => {
    const { db, workbook, weeks } = fixture(t);
    const spreadsheetId = 'fake-sheet-01';
    const start = Date.parse('2025-12-03T10:00:00Z');
    let instant = start;
    const trainers = [{ id: 'trainer', name: 'مدرب تجريبي', google_sheets: { '2025-12': spreadsheetId } }];
    const calls = [];
    let incomplete = !previousSuccess;
    let committedBatches = 0;
    const api = googleSheetsApi({ helpers: { async httpRequestWithAuthentication(_credential, options) {
      calls.push(options.method);
      if (options.method === 'GET') return { statusCode: 200, body: { ...structuredClone(workbook), spreadsheetId } };
      assert.equal(options.method, 'POST');
      if (!incomplete || applied) {
        applyCellChanges(workbook, options.body.requests);
        committedBatches++;
      }
      return { statusCode: incomplete ? responseStatus : 200, body: incomplete
        ? { spreadsheetId, replies: responseStatus === 202 || contradictory ? options.body.requests.map(() => ({})) : [],
          ...(contradictory ? { error: { code: 403, message: 'synthetic-private-receipt' } } : {}), untrusted: 'synthetic-private-receipt' }
        : { spreadsheetId, replies: options.body.requests.map(() => ({})), error: null } };
    } } });
    const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(instant), () => instant);
    const status = () => sheetSyncStatus(db, spreadsheetId, instant);
    if (previousSuccess) {
      await sync();
      assert.deepEqual(status(), { lastSuccess: new Date(start).toISOString() });
      instant += 60_000;
      db.exec(`INSERT INTO messages (message_key, original_text, received_at, trainer_id, type, review)
        VALUES ('receipt:second','تقييم جودة الشرح للأسبوع ٢: ٦٠٪','2025-12-03T10:01:00Z','trainer','note','recorded');`);
      incomplete = true;
    }
    const score = () => weeks[1].data[0].rowData[7].values[3].userEnteredValue.numberValue;
    await assert.rejects(sync(), error => {
      assert.match(error.message, /Google Sheets write: missing or invalid confirmation/u);
      assert.doesNotMatch(error.message, /synthetic-private-receipt/u);
      return true;
    });
    assert.equal(score(), previousSuccess && applied ? 0.6 : 0.8);
    assert.deepEqual(status(), {
      ...(previousSuccess ? { lastSuccess: new Date(start).toISOString() } : {}),
      pendingWrite: true, issue: { code: 'write_unconfirmed' },
    });

    const report = async message_id => {
      const message = { message_id, chat: { id: 7, type: 'private' }, text: '/sync 2025-12 id trainer' };
      let reply;
      await sendSyncReport(db, trainers, message, parseSyncRequest(message), async text => { reply = text; }, () => instant);
      assert.doesNotMatch(reply, /synthetic-private-receipt|fake-sheet-01|آخر كتابة بلا تأكيد محفوظ|٦٠٪/u);
      return reply;
    };
    const pending = await report(31);
    const qualifier = /لا يشمل الكتابة غير المؤكّدة/u;
    if (previousSuccess) {
      assert.match(pending, /لم يصل تأكيد الكتابة[^\n]+آخر نجاح مؤكّد: 2025-12-03 12:00؛ لا يشمل الكتابة غير المؤكّدة/u);
    } else {
      assert.match(pending, /لم يصل تأكيد الكتابة[^\n]+لا يوجد نجاح مؤكّد بعد/u);
      assert.doesNotMatch(pending, qualifier);
    }
    const beforeVerify = previousSuccess ? ['GET', 'POST', 'GET', 'POST'] : ['GET', 'POST'];
    assert.deepEqual(calls, beforeVerify, '/sync does not request the workbook');

    incomplete = false;
    instant = start + 120_000;
    await sync();
    await sync();
    assert.deepEqual(status(), { lastSuccess: new Date(instant).toISOString() });
    const recovered = await report(32);
    assert.match(recovered, /آخر نجاح مؤكّد: 2025-12-03 12:02/u);
    assert.doesNotMatch(recovered, /لم يصل تأكيد الكتابة|لا يشمل الكتابة غير المؤكّدة/u);
    assert.deepEqual(calls, [...beforeVerify, 'GET', ...(applied ? [] : ['POST'])],
      'verification reads first, then sends only writes that did not reach the workbook');
    assert.equal(committedBatches, previousSuccess ? 2 : 1);
    assert.equal(score(), previousSuccess ? 0.6 : 0.8);
  });
}

test('redirected or incomplete Sheets requests affect only the selected workbook and retry by reading', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-second' } },
  ];
  loadTrainers(db, trainers);
  db.exec(`INSERT INTO messages(message_key, original_text, received_at, trainer_id, type, review) VALUES
    ('fixture:a','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-10T08:00:00Z','a','note','recorded'),
    ('fixture:b','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-10T08:00:00Z','b','note','recorded');`);
  const books = Object.fromEntries(trainers.map(trainer => [
    trainer.google_sheets['2026-01'], fakeWorkbook(trainer.name, 1, 2026),
  ]));
  const score = id => books[id].weeks[1].data[0].rowData[7].values[3].userEnteredValue?.numberValue;
  const calls = [];
  let firstReadStatus = 307, firstWriteStatus = 307;
  const api = googleSheetsApi({ helpers: { async httpRequestWithAuthentication(credential, options) {
    assert.equal(credential, 'googleSheetsOAuth2Api');
    assert.equal(options.disableFollowRedirect, true);
    assert.equal(options.returnFullResponse, true);
    const url = new URL(options.url);
    assert.equal(url.hostname, 'sheets.googleapis.com');
    const id = url.pathname.split('/').at(-1).replace(/:batchUpdate$/u, '');
    calls.push([id, options.method]);
    assert.ok(books[id]);
    if (options.method === 'GET') {
      return { statusCode: id === 'synthetic-first' ? firstReadStatus : 200,
        body: { ...structuredClone(books[id].workbook), spreadsheetId: id },
        headers: { location: 'https://synthetic-private-redirect.invalid/never' } };
    }
    const statusCode = id === 'synthetic-first' ? firstWriteStatus : 200;
    if (statusCode === 200) applyCellChanges(books[id].workbook, options.body.requests);
    return { statusCode, body: { spreadsheetId: id, replies: options.body.requests.map(() => ({})) } };
  } } });
  let now = Date.parse('2026-01-10T08:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(now), () => now);
  await assert.rejects(sync(), /spreadsheet identity could not be verified/u);
  assert.equal(score('synthetic-first'), undefined);
  assert.equal(score('synthetic-second'), 0.8);
  const confirmedSecond = sheetSyncStatus(db, 'synthetic-second', now).lastSuccess;
  firstReadStatus = 200;
  now += 60_000;
  await assert.rejects(sync(), /Google Sheets write: missing or invalid confirmation/u);
  assert.equal(score('synthetic-first'), undefined);
  assert.equal(sheetSyncStatus(db, 'synthetic-first', now).pendingWrite, true);
  assert.equal(sheetSyncStatus(db, 'synthetic-second', now).lastSuccess, confirmedSecond);
  let report;
  await sendSyncReport(db, trainers, { message_id: 38, chat: { id: 7 } }, { month: '' },
    async text => { report = text; }, () => now);
  assert.match(report, /لم يصل تأكيد الكتابة/u);
  assert.doesNotMatch(report, /synthetic-first|synthetic-second|synthetic-private-redirect/u);
  firstWriteStatus = 200;
  now += 60_000;
  await sync();
  assert.equal(score('synthetic-first'), 0.8);
  assert.deepEqual(calls, [['synthetic-first','GET'], ['synthetic-second','GET'], ['synthetic-second','POST'],
    ['synthetic-first','GET'], ['synthetic-first','POST'], ['synthetic-first','GET'], ['synthetic-first','POST']]);
  assert.equal(sheetSyncStatus(db, 'synthetic-first', now).pendingWrite, undefined);
});

test('/sync identifies a Sheets write permission failure after a successful read', async t => {
  const { db, api, targets, calls, weeks } = fixture(t);
  const date = new Date('2025-12-03T10:00:00Z');
  const clock = () => date.getTime();
  const { trainer, spreadsheetId } = targets[0];
  const score = weeks[1].data[0].rowData[7].values;
  let denied = true;
  const sync = () => syncTrainerSheets(db, targets, {
    read: api.read,
    async write(id, changes) {
      if (denied) throw new ProviderRequestError('Google Sheets write', 403);
      return api.write(id, changes);
    },
  }, date, clock);
  const report = async message_id => {
    let text;
    await sendSyncReport(db, [trainer], { message_id, chat: { id: 7 } }, { month: '' },
      async message => { text = message; }, clock);
    return text;
  };

  await assert.rejects(sync(), /Google Sheets write: HTTP 403/u);
  assert.deepEqual([calls.reads, calls.batches.length], [1, 0]);
  assert.equal(score[3].userEnteredValue, undefined);
  const blocked = await report(42);
  assert.match(blocked, /تعذّرت الكتابة بعد قراءة الملف[^\n]+صلاحية تعديل الملف[^\n]+HTTP 403/u);
  assert.doesNotMatch(blocked, /أعد ربط اعتماد|fake-sheet-01|٨٠٪/u);
  const key = `google_sheets_status:${spreadsheetId}`;
  db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({ issue: { code: 'access', status: 403 } }), key);
  assert.match(await report(43), /راجع اعتماد Google وصلاحية تعديل الملف/u, 'older saved errors still have a usable hint');
  denied = false;
  await sync();
  assert.deepEqual([calls.reads, calls.batches.length], [2, 1]);
  assert.deepEqual(score[3].userEnteredValue, { numberValue: 0.8 });
  assert.doesNotMatch(await report(44), /HTTP 403|صلاحية تعديل|بلا تأكيد محفوظ/u);
});

test('a verified manual-score observation survives failed writes and unavailable reads', async t => {
  const { db, sync, calls, weeks, loseNextResponse, failNextRead } = fixture(t);
  const row = weeks[1].data[0].rowData[7].values;
  row[3] = { ...cell(0.75), note: 'manual fixture' };
  db.exec(`INSERT INTO messages (message_key, original_text, received_at, trainer_id, type, review)
    VALUES ('test:score','تقييم جودة الشرح للأسبوع ٤: ٦٠٪','2025-12-03T10:00:00Z','trainer','note','recorded');`);
  const status = () => sheetSyncStatus(db, 'fake-sheet-01');
  loseNextResponse();
  await assert.rejects(sync(), /response lost after applying writes/u);
  assert.deepEqual(status(), { pendingWrite: true, protectedScores: [{ week: 2, cell: 'D8' }], issue: { code: 'unavailable' } });
  assert.deepEqual(row[3], { ...cell(0.75), note: 'manual fixture' });
  assert.equal(weeks[3].data[0].rowData[7].values[3].userEnteredValue.numberValue, 0.6);

  row[3] = { ...cell(0.8), note: 'manual fixture' };
  failNextRead();
  await assert.rejects(sync(), /fixture sheet read unavailable/u);
  assert.deepEqual(status().protectedScores, [{ week: 2, cell: 'D8' }], 'a failed read cannot clear the saved observation');
  await sync();
  assert.deepEqual(status(), { lastSuccess: '2025-12-03T10:00:00.000Z' });
  assert.deepEqual([calls.reads, calls.batches.length], [3, 1], 'the lost response is reconciled, not repeated');
});

test('full template criterion names write an explicit zero and a decimal into their correct rows', async t => {
  const { db, sync, weeks, calls } = fixture(t);
  const entries = [
    'تقييم الالتزام بخطة الأسبوع من خطة النشر للأسبوع ٢: ٠٪',
    'تقييم الالتزام بالتوجيهات والسلوك المهني مع مشرف الإنتاجية للأسبوع ٣: ٦٢٫٥٪',
  ];
  const archive = db.prepare(`INSERT INTO messages (message_key, original_text, received_at, trainer_id, type, review)
    VALUES (?, ?, '2025-12-03T10:00:00.000Z', 'trainer', ?, 'recorded')`);
  for (const [index, text] of entries.entries()) {
    const type = classify(text);
    assert.equal(type, 'note');
    archive.run(`full-kpi:${index}`, text, type);
  }
  assert.equal(classify('تقييم كلام إضافي عن جودة الشرح للأسبوع ٢: ٥٠٪'), 'unknown');
  await sync();
  assert.equal(calls.batches.length, 1);
  assert.deepEqual(weeks[1].data[0].rowData[9].values[3].userEnteredValue, { numberValue: 0 });
  assert.deepEqual(weeks[2].data[0].rowData[11].values[3].userEnteredValue, { numberValue: 0.625 });
  assert.deepEqual(weeks[1].data[0].rowData[11].values[3], {});
});

test('Arabic KPI plan and note headers may use diacritics and a wide colon without changing their body', async t => {
  const { db, sync, weeks, calls } = fixture(t);
  const plan = 'اكتُب  مُلخّصًا： للفصل ٣';
  const notes = 'تحسّن  ترتيبُ الشَّرح\nاترك رقم المَقطع ٤ كما هو.';
  const entries = [`خُطّة جودة التلاخيص للأسبوع ٣： ${plan}`,
    `مُلاحَظة جودة التلاخيص للأسبوع ٣： ${notes}`];
  const insert = db.prepare(`INSERT INTO messages (message_key, original_text, received_at, trainer_id, type, review)
    VALUES (?, ?, '2025-12-03T12:00:00Z', 'trainer', ?, 'recorded')`);
  for (const [index, text] of entries.entries()) {
    assert.equal(classify(text), 'note');
    insert.run(`wide-kpi:${index}`, text, classify(text));
  }
  assert.equal(classify('خُطّة تفاصيل عن جودة التلاخيص للأسبوع ٣： لا تكتبها'), 'unknown');
  const row = week => weeks[week - 1].data[0].rowData[8].values;
  const formula = structuredClone(row(3)[4]);
  await sync();
  assert.deepEqual(row(3)[2].userEnteredValue, { stringValue: plan });
  assert.deepEqual(row(3)[3], {}, 'a plan and note must not assign a score');
  assert.deepEqual(row(3)[4], formula);
  assert.deepEqual(row(3)[5].userEnteredValue, { stringValue: notes });
  assert.deepEqual(row(1)[2], {});
  assert.deepEqual(row(2)[5], {});
  assert.deepEqual(db.prepare("SELECT original_text FROM messages WHERE message_key LIKE 'wide-kpi:%' ORDER BY id").all()
    .map(record => record.original_text), entries);
  await sync();
  assert.equal(calls.batches.length, 1, 'unchanged text does not get written again');
});

test('out-of-range scores do not overwrite the last valid evaluation even if archived as notes', async t => {
  const { db, sync, weeks, calls } = fixture(t);
  await sync();
  const archive = db.prepare(`INSERT INTO messages (message_key, original_text, received_at, trainer_id, type, review)
    VALUES (?, ?, '2025-12-04T10:00:00.000Z', 'trainer', 'note', 'recorded')`);
  archive.run('invalid:1', 'تقييم جودة الشرح للأسبوع ٢: ١٠٥٪');
  archive.run('invalid:2', 'تقييم جودة الشرح للأسبوع ٢: −٢٫٥٪');
  await sync();
  assert.equal(calls.batches.length, 1);
  assert.deepEqual(weeks[1].data[0].rowData[7].values[3].userEnteredValue, { numberValue: 0.8 });
});

test('a lost Sheets response is reconciled without repeating an applied batch', async t => {
  const { sync, db, calls, loseNextResponse } = fixture(t);
  const checkpoint = () => db.prepare('SELECT value FROM settings WHERE key=?').get('google_sheets:fake-sheet-01')?.value;
  loseNextResponse();
  await assert.rejects(sync(), /response lost after applying writes/);
  assert.equal(checkpoint(), 'pending');
  assert.deepEqual(sheetSyncStatus(db, 'fake-sheet-01'), { pendingWrite: true, issue: { code: 'unavailable' } });
  await sync();
  assert.match(checkpoint(), /^[a-f0-9]{64}$/u);
  assert.deepEqual(sheetSyncStatus(db, 'fake-sheet-01'), { lastSuccess: '2025-12-03T10:00:00.000Z' });
  await sync();
  assert.equal(calls.reads, 2);
  assert.equal(calls.batches.length, 1);
});

test('/sync shows an interrupted Sheets write beside the older confirmed success', async t => {
  const { sync, db, calls, weeks, targets, api, loseNextResponse, failNextRead } = fixture(t);
  const spreadsheetId = 'fake-sheet-01';
  const trainers = [{ id: 'trainer', name: 'مدرب تجريبي', google_sheets: { '2025-12': spreadsheetId } }];
  const instant = Date.parse('2025-12-03T10:02:00Z');
  const statusKey = `google_sheets_status:${spreadsheetId}`;
  const get = db.prepare('SELECT value FROM settings WHERE key=?');
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  await sync();
  const earlier = get.get(statusKey).value;
  db.exec(`INSERT INTO messages (message_key, original_text, received_at, trainer_id, type, review)
    VALUES ('interrupted:second','تقييم جودة الشرح للأسبوع ٣: ٦٠٪','2025-12-03T10:01:00Z','trainer','note','recorded');`);
  loseNextResponse();
  await assert.rejects(sync(), /response lost after applying writes/u);
  assert.equal(get.get(`google_sheets:${spreadsheetId}`).value, 'pending');
  assert.equal(weeks[2].data[0].rowData[7].values[3].userEnteredValue.numberValue, 0.6);
  // Simulate termination before the error handler committed its new status.
  save.run(statusKey, earlier);
  const report = async (message_id, month = '2025-12') => {
    let output;
    const message = { message_id, chat: { id: 7, type: 'private' }, text: '/sync ' + month + ' id trainer' };
    await sendSyncReport(db, trainers, message, parseSyncRequest(message),
      async text => { output = text; }, () => instant);
    return output;
  };

  const qualifier = /لا يشمل الكتابة غير المؤكّدة/u;
  const interrupted = await report(41);
  assert.match(interrupted, /الملفات: 1 · بها مشكلة: 1/u);
  assert.match(interrupted, /آخر كتابة بلا تأكيد محفوظ[^\n]+آخر نجاح مؤكّد: 2025-12-03 12:00؛ لا يشمل الكتابة غير المؤكّدة/u);
  assert.doesNotMatch(interrupted, /٦٠٪|fake-sheet-01/u);
  assert.doesNotMatch(await report(44, '2025-11'), qualifier);
  assert.equal(get.get(statusKey).value, earlier);
  assert.deepEqual([calls.reads, calls.batches.length], [2, 2]);

  failNextRead();
  await assert.rejects(sync(), /fixture sheet read unavailable/u);
  const blocked = await report(42);
  assert.match(blocked, /الملفات: 1 · بها مشكلة: 1/u);
  assert.match(blocked, /تعذّرت المزامنة[^\n]+آخر كتابة بلا تأكيد محفوظ[^\n]+آخر نجاح مؤكّد/u);
  assert.match(blocked, qualifier);
  assert.doesNotMatch(blocked, /fixture sheet read unavailable|٦٠٪|fake-sheet-01/u);
  assert.deepEqual([calls.reads, calls.batches.length], [3, 2]);

  const recover = () => syncTrainerSheets(db, targets, api, new Date(instant), () => instant);
  await recover();
  await recover();
  const recovered = await report(43);
  assert.match(recovered, /بها مشكلة: 0/u);
  assert.match(recovered, /آخر نجاح مؤكّد: 2025-12-03 12:02/u);
  assert.doesNotMatch(recovered, qualifier);
  assert.doesNotMatch(recovered, /بلا تأكيد محفوظ/u);
  assert.deepEqual([calls.reads, calls.batches.length], [4, 2], 'recovery reads rather than resending the applied batch');
});

test('/sync and backup checks flag unreadable Sheets progress until a confirmed recheck', async t => {
  const { db, targets, sync, calls, failNextRead } = fixture(t);
  const { trainer, spreadsheetId } = targets[0];
  const instant = Date.parse('2025-12-03T10:02:00Z');
  const progressKey = `google_sheets:${spreadsheetId}`;
  const stored = () => db.prepare('SELECT value FROM settings WHERE key=?').get(progressKey).value;
  await sync();
  const fingerprint = stored();
  const damaged = 'fixture private damaged checkpoint';
  db.prepare('UPDATE settings SET value=? WHERE key=?').run(damaged, progressKey);
  const report = async (id, month = '2025-12') => {
    let output;
    await sendSyncReport(db, [trainer], { message_id: id, chat: { id: 7 } }, { month },
      async text => { output = text; }, () => instant);
    assert.doesNotMatch(output, /fixture private damaged checkpoint|fake-sheet-01|بلا تأكيد محفوظ/u);
    return output;
  };
  const warning = /تعذّر قراءة سجلّ تقدّم المزامنة المحفوظ/u;
  const first = await report(201);
  assert.match(first, /الملفات: 1 · بها مشكلة: 1/u);
  assert.match(first, warning);
  assert.match(first, /آخر نجاح مؤكّد: 2025-12-03 12:00/u);
  assert.doesNotMatch(await report(202, '2026-01'), warning);
  assert.equal(stored(), damaged);
  assert.deepEqual([calls.reads, calls.batches.length], [1, 1], 'status must remain read-only');

  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-progress-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const backup = join(dir, 'fixture-progress.sqlite');
  db.prepare('VACUUM INTO ?').run(backup);
  const bytes = readFileSync(backup);
  const validation = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), backup],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(validation.status, 0, validation.stderr);
  assert.match(validation.stderr, /Google Sheets workbooks with unreadable saved sync progress: 1\./u);
  assert.doesNotMatch(validation.stdout + validation.stderr, /fixture private damaged checkpoint|fake-sheet-01/u);

  failNextRead();
  await assert.rejects(sync(), /fixture sheet read unavailable/u);
  const failed = await report(203);
  assert.match(failed, /تعذّرت المزامنة/u);
  assert.match(failed, warning);
  assert.equal(stored(), damaged);

  await sync();
  await sync();
  const recovered = await report(204);
  assert.match(recovered, /الملفات: 1 · بها مشكلة: 0/u);
  assert.doesNotMatch(recovered, warning);
  assert.equal(stored(), fingerprint);
  assert.deepEqual([calls.reads, calls.batches.length], [3, 1], 'recheck does not repeat an already applied write');
  assert.deepEqual(readFileSync(backup), bytes);
});

function restoreVerifiedSheetsCopy(t, db) {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-restore-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const backup = join(dir, 'synthetic-sheet-backup.sqlite');
  const restored = join(dir, 'restored.sqlite');
  db.prepare('VACUUM INTO ?').run(backup);
  const backupBytes = readFileSync(backup);
  const validation = spawnSync(process.execPath, [resolve(__dirname, '../scripts/check-backup.js'), backup],
    { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(validation.status, 0, validation.stderr);
  assert.match(validation.stdout, /passed its local integrity check/u);
  assert.doesNotMatch(validation.stdout + validation.stderr, /synthetic-sheet-backup|fake-sheet-01/u);
  copyFileSync(backup, restored);
  return { backup, restored, backupBytes, validation };
}

test('damaged KPI protection is visible until the scheduled read rebuilds its observations', async t => {
  const { db, targets, api, calls, weeks, sync, failNextRead } = fixture(t);
  const { trainer, spreadsheetId } = targets[0];
  await sync();
  const manual = weeks[1].data[0].rowData[7].values[3];
  manual.userEnteredValue = { numberValue: 0.7 };
  const savedManual = structuredClone(manual);
  const statusKey = `google_sheets_status:${spreadsheetId}`;
  const saved = db.prepare('SELECT value FROM settings WHERE key=?').get(statusKey).value;
  db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({ ...JSON.parse(saved),
    protectedScores: [
      { week: 2, cell: 'D8', staleMalformed: 'fixture private malformed reason' },
      { week: 2, cell: 'D9', staleMalformed: true, nonNumeric: true },
      { week: 2, cell: 'D10', nonNumeric: false },
      { week: 4, cell: 'D11' }, // A valid legacy observation.
    ],
  }), statusKey);
  let instant = Date.parse('2025-12-03T10:59:59Z');
  const scheduled = () => syncTrainerSheets(db, targets, api, new Date(instant), () => instant, { recheckProtectedCells: true });
  const report = async message_id => {
    let output;
    await sendSyncReport(db, [trainer], { message_id, chat: { id: 7 } }, { month: '2025-12' },
      async text => { output = text; }, () => instant);
    assert.doesNotMatch(output, /fixture private malformed reason|fake-sheet-01|0\.7/u);
    return output;
  };
  const warning = /تعذّر قراءة سجلّ درجات التقييم المحمية/u;
  const before = await report(601);
  assert.match(before, warning);
  assert.match(before, /آخر نجاح مؤكّد: 2025-12-03 12:00/u);
  assert.match(before, /أُبقيت درجات يدوية[^\n]+D11 \(الأسبوع 4\)/u);
  assert.doesNotMatch(before, /D8|D9|D10|درجات قديمة بقيت للمراجعة/u);
  const { backup, backupBytes, validation } = restoreVerifiedSheetsCopy(t, db);
  assert.match(validation.stderr, /workbooks with unreadable saved protected score observations: 1\./u);
  assert.doesNotMatch(validation.stdout + validation.stderr, /fixture private malformed reason/u);
  await scheduled();
  assert.deepEqual([calls.reads, calls.batches.length], [1, 1]);

  instant += 1000;
  failNextRead();
  await assert.rejects(scheduled(), /fixture sheet read unavailable/u);
  assert.match(await report(602), warning);
  await scheduled();
  const after = await report(603);
  assert.doesNotMatch(after, /D11|تعذّر قراءة سجلّ درجات التقييم المحمية/u);
  assert.match(after, /أُبقيت درجات يدوية[^\n]+D8 \(الأسبوع 2\)/u);
  assert.deepEqual(manual, savedManual);
  assert.deepEqual([calls.reads, calls.batches.length], [3, 1]);
  assert.deepEqual(readFileSync(backup), backupBytes);
});

test('restoring a SQLite backup keeps an unconfirmed Sheets write until the workbook is re-read', async t => {
  const { db, sync, calls, weeks, api, targets, loseNextResponse } = fixture(t);
  const { trainer, spreadsheetId } = targets[0];
  const score = weeks[1].data[0].rowData[7].values;
  const manual = structuredClone(score[5]);

  loseNextResponse();
  await assert.rejects(sync(), /response lost after applying writes/u);
  assert.equal(sheetSyncStatus(db, spreadsheetId).pendingWrite, true);
  assert.deepEqual(score[3].userEnteredValue, { numberValue: 0.8 });
  const { backup, restored, backupBytes } = restoreVerifiedSheetsCopy(t, db);

  const messages = [];
  const instant = Date.parse('2025-12-03T10:05:00Z');
  const options = { filename: restored, trainers: [trainer], config: { chatId: 7, coordinatorId: 7 },
    now: new Date(instant), clock: () => instant,
    api: { sheets: api, async send(text) { messages.push(text); },
      async upload() { assert.fail('must not upload synthetic backup'); } } };
  const status = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync ٢٠٢٥-١٢',
  } } });
  await status(51);
  assert.match(messages[0], /آخر كتابة بلا تأكيد محفوظ[^\n]+لا يوجد نجاح مؤكّد بعد/u);
  assert.deepEqual([calls.reads, calls.batches.length], [1, 1], '/sync reads local state only');

  await run(options);
  await run(options);
  await status(52);
  assert.match(messages[1], /آخر نجاح مؤكّد: 2025-12-03 12:05/u);
  assert.doesNotMatch(messages[1], /بلا تأكيد محفوظ/u);
  assert.deepEqual([calls.reads, calls.batches.length], [2, 1], 'a single re-read recovers without rewriting');
  assert.deepEqual(score[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(score[5], manual);
  assert.equal(sheetSyncStatus(db, spreadsheetId).pendingWrite, true, 'restoring does not change the source');
  assert.deepEqual(readFileSync(backup), backupBytes, 'validation and recovery do not modify the backup');
});

async function checkRestoredSheetsRetry(t, applied) {
  const { db, calls, api, targets, weeks } = fixture(t);
  const { trainer, spreadsheetId } = targets[0];
  const now = new Date('2025-12-03T10:05:00Z');
  let wall = now.getTime();
  const retryAt = wall + 120_000;
  const cells = weeks[1].data[0].rowData[7].values;
  const oldScore = structuredClone(cells[3]);
  const manual = structuredClone(cells[5]);
  const interruptedApi = {
    read: api.read,
    async write(id, requests) {
      if (applied) await api.write(id, requests);
      throw new ProviderRequestError('Google Sheets write', 503, new Date(retryAt).toUTCString());
    },
  };
  await assert.rejects(syncTrainerSheets(db, targets, interruptedApi, now, () => wall), /HTTP 503/u);
  assert.equal(sheetSyncStatus(db, spreadsheetId).pendingWrite, true);
  if (applied) assert.deepEqual(cells[3].userEnteredValue, { numberValue: 0.8 });
  else assert.deepEqual(cells[3], oldScore);
  const { backup, restored, backupBytes } = restoreVerifiedSheetsCopy(t, db);

  const messages = [];
  const options = { filename: restored, trainers: [trainer], config: { chatId: 7, coordinatorId: 7 },
    now, clock: () => wall,
    api: { sheets: api, async send(text) { messages.push(text); },
      async upload() { assert.fail('must not upload synthetic backup'); } } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync ٢٠٢٥-١٢',
  } } });

  wall = retryAt - 1;
  await run(options);
  await report(71);
  assert.match(messages[0], /بلا تأكيد محفوظ[^\n]+مؤجّل حتى نحو 2025-12-03 12:07/u);
  assert.deepEqual([calls.reads, calls.batches.length], [1, Number(applied)], 'restart and status make no Sheets calls during the saved pause');

  wall = retryAt;
  await run(options);
  await run(options);
  await report(72);
  assert.match(messages[1], /آخر نجاح مؤكّد: 2025-12-03 12:07/u);
  assert.doesNotMatch(messages[1], /بلا تأكيد محفوظ|مؤجّل/u);
  assert.deepEqual([calls.reads, calls.batches.length], [2, 1],
    applied ? 'recovery does not replay the applied write' : 'recovery applies the missing write exactly once');
  assert.deepEqual(cells[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(cells[5], manual, 'reconciliation preserves the manual cell');
  assert.equal(sheetSyncStatus(db, spreadsheetId).pendingWrite, true, 'the original database remains unchanged');
  assert.deepEqual(readFileSync(backup), backupBytes, 'recovery leaves the verified backup untouched');
}

test('a restored Sheets workbook waits for its retry before reconciling an applied but unconfirmed write',
  t => checkRestoredSheetsRetry(t, true));
test('a restored Sheets workbook applies a previously rejected write once after its saved retry',
  t => checkRestoredSheetsRetry(t, false));

test('a restored Sheets backup keeps the weekly template error and syncs once after repair', async t => {
  const { db, sync, calls, weeks, api, targets } = fixture(t);
  const { trainer, spreadsheetId } = targets[0];
  const week = weeks[1];
  const title = week.properties.title;
  const period = week.data[0].rowData[4].values;
  const savedPeriod = structuredClone(period[1]);
  const score = week.data[0].rowData[7].values;
  const untouchedNote = structuredClone(score[5]);
  week.properties.title = 'اسم تبويب خاص تجريبي';
  await assert.rejects(sync(), /missing KPI week 2 tab/u);
  const status = () => sheetSyncStatus(db, spreadsheetId);
  assert.deepEqual(status(), { issue: { code: 'kpi_tab_missing', week: 2, cell: null } });
  assert.equal(score[3].userEnteredValue, undefined);

  const { backup, restored, backupBytes } = restoreVerifiedSheetsCopy(t, db);
  const messages = [];
  let instant = Date.parse('2025-12-03T10:01:00Z');
  const options = { filename: restored, trainers: [trainer], config: { chatId: 7, coordinatorId: 7 },
    clock: () => instant, api: {
      sheets: api, async send(text) { messages.push(text); },
      async upload() { assert.fail('must not upload synthetic backup'); },
    } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync ٢٠٢٥-١٢',
  } } });
  await report(53);
  assert.match(messages.at(-1), /تبويب «الأسبوع 2» غير موجود/u);
  assert.doesNotMatch(messages.at(-1), /B5|اسم تبويب خاص|fake-sheet-01/u);
  assert.deepEqual([calls.reads, calls.batches.length], [1, 0]);

  week.properties.title = title;
  period[1] = cell('11 - 2025');
  await assert.rejects(run(options), /KPI week 2 does not match 2025-12/u);
  await report(54);
  assert.match(messages.at(-1), /الفترة في B5 لا تطابق[^\n]+الأسبوع 2/u);
  assert.doesNotMatch(messages.at(-1), /11 - 2025|غير موجود/u);
  assert.deepEqual([calls.reads, calls.batches.length], [2, 0]);

  period[1] = savedPeriod;
  instant += 60_000;
  await run(options);
  await run(options);
  await report(55);
  assert.match(messages.at(-1), /آخر نجاح مؤكّد: 2025-12-03 12:02/u);
  assert.doesNotMatch(messages.at(-1), /B5|غير موجود/u);
  assert.deepEqual([calls.reads, calls.batches.length], [3, 1]);
  assert.deepEqual(score[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(score[5], untouchedNote);
  assert.deepEqual(status(), { issue: { code: 'kpi_tab_missing', week: 2, cell: null } });
  assert.deepEqual(readFileSync(backup), backupBytes);
});

test('a pending first Sheets write is not treated as an untouched workbook', t => {
  const db = openDb();
  t.after(() => db.close());
  const spreadsheetId = 'fake-first-write';
  const save = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
  assert.deepEqual(sheetSyncStatus(db, spreadsheetId), {});
  save.run(`google_sheets:${spreadsheetId}`, 'pending');
  assert.deepEqual(sheetSyncStatus(db, spreadsheetId), { pendingWrite: true });
});

test('a broken KPI formula points to its cell and the corrected template syncs once', async t => {
  const { sync, db, calls, weeks, manual } = fixture(t);
  const score = weeks[1].data[0].rowData[7].values;
  const broken = weeks[3].data[0].rowData[7].values;
  const formula = broken[4];
  broken[4] = cell('استُبدلت الصيغة بنص');

  await assert.rejects(sync(), /Google Sheets for trainer trainer \(2025-12\): KPI week 4: missing formula in E8/u);
  assert.deepEqual(calls.batches, [], 'the workbook is not partly updated even though week 2 was valid');
  assert.deepEqual(score[3], {});
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get('google_sheets:fake-sheet-01'), undefined);
  assert.deepEqual(sheetSyncStatus(db, 'fake-sheet-01'), { issue: { code: 'missing_formula', week: 4, cell: 'E8' } });

  broken[4] = formula;
  await sync();
  await sync();
  assert.equal(calls.reads, 2);
  assert.equal(calls.batches.length, 1);
  assert.deepEqual(sheetSyncStatus(db, 'fake-sheet-01'), { lastSuccess: '2025-12-03T10:00:00.000Z' });
  assert.deepEqual(score[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(score[5], manual);
  assert.deepEqual(broken[4], formula);
});

test('a private /sync reports a broken template and recovery without making extra provider calls', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-status-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainer = { id: 'demo', name: 'مدرب تجريبي', google_sheets: {
    '2025-12': 'fake-private-sheet', '2026-01': 'fake-private-empty',
  } };
  const db = openDb(filename);
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages (message_key, original_text, received_at, trainer_id, type, review)
    VALUES ('demo:1','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2025-12-03T10:00:00.000Z','demo','note','recorded');`);
  db.close();
  const { workbook, weeks } = fakeWorkbook(trainer.name, 12, 2025);
  const damaged = weeks[3].data[0].rowData[7].values;
  const formula = damaged[4];
  damaged[4] = cell('fake-private-value');
  const texts = [];
  let reads = 0;
  let writes = 0;
  let wall = Date.parse('2025-12-03T10:00Z');
  const options = {
    filename, trainers: [trainer], config: { chatId: '7', coordinatorId: '7' }, now: new Date('2025-12-03T10:00Z'),
    clock: () => wall,
    api: {
      async send(text) { texts.push(text); },
      async upload() { assert.fail('unexpected OneDrive upload'); },
      sheets: {
        async read(id) {
          assert.equal(id, 'fake-private-sheet', 'empty month does not require reading the workbook');
          reads++;
          return structuredClone(workbook);
        },
        async write(id, requests) {
          assert.equal(id, 'fake-private-sheet');
          writes++;
          applyCellChanges(workbook, requests);
          wall += 2 * 60_000;
        },
      },
    },
  };
  const status = (id, actor = 7, type = 'private', text = '/sync') => run({ ...options, update: { message: {
    message_id: id, chat: { id: 7, type }, from: { id: actor }, text,
  } } });
  await status(1, 99);
  await status(1, 7, 'group');
  assert.deepEqual(texts, []);
  await status(2);
  assert.match(texts[0], /الملفات: 2 · بها مشكلة: 0 · بلا نتيجة مسجّلة: 2/u);
  assert.match(texts[0], /2025-12: لا توجد نتيجة مزامنة مسجّلة/u);
  assert.equal(reads, 0);

  await assert.rejects(run(options), /missing formula in E8/);
  await status(3);
  await status(3);
  assert.equal(texts.length, 2);
  assert.match(texts[1], /الملفات: 2 · بها مشكلة: 1 · بلا نتيجة مسجّلة: 1/u);
  assert.match(texts[1], /مدرب تجريبي.*2025-12.*صيغة.*E8.*الأسبوع 4.*لا يوجد نجاح مؤكّد بعد/u);
  assert.match(texts[1], /2026-01: لا توجد نتيجة مزامنة مسجّلة/u);
  assert.doesNotMatch(texts[1], /fake-private|٨٠٪|missing formula/u);
  assert.deepEqual([reads, writes], [1, 0]);

  damaged[4] = formula;
  await run(options);
  await status(4);
  assert.match(texts[2], /آخر نجاح مؤكّد: 2025-12-03 12:02/u);
  assert.match(texts[2], /الملفات: 2 · بها مشكلة: 0 · بلا نتيجة مسجّلة: 1/u);
  assert.doesNotMatch(texts[2], /E8/u);
  await status(5, 7, 'private', '/sync ٢٠٢٦-٠١ id demo');
  assert.match(texts[3], /الملفات: 1 · بها مشكلة: 0 · بلا نتيجة مسجّلة: 1/u);
  assert.doesNotMatch(texts[3], /· 2025-12:|آخر نجاح مؤكّد|fake-private/u);
  assert.deepEqual([reads, writes], [2, 1]);
});

test('/sync distinguishes a missing plan tab from a wrong trainer in B2', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-plan-identity-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const [first, second] = ['fixture-plan-wrong', 'fixture-plan-healthy'];
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': first } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': second } },
  ];
  const db = openDb(filename);
  try {
    loadTrainers(db, trainers);
    const insert = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
      VALUES(?,'تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-15T08:00:00Z',?,'note','recorded')`);
    insert.run('fixture:plan-a', 'a');
    insert.run('fixture:plan-b', 'b');
    db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (42,'a','عنوان تكليف خاص تجريبي','2026-01-20T14:00:00.000Z');
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES
      (42,'fixture:request-42','أرسل تقريرًا خاصًا','2026-01-15T08:00:00Z','a','request','recorded',42);`);
  } finally { db.close(); }

  const { workbook, weeks } = fakeWorkbook(trainers[0].name, 1, 2026);
  const plan = workbook.sheets[0];
  const title = plan.properties.title;
  const trainerCell = plan.data[0].rowData[1].values;
  const name = trainerCell[1];
  plan.properties.title = 'عنوان تبويب خاص تجريبي';
  const books = new Map([[first, workbook], [second, fakeWorkbook(trainers[1].name, 1, 2026).workbook]]);
  const reads = [], writes = [], messages = [];
  const now = new Date('2026-01-15T10:00:00Z');
  const options = { filename, trainers, config: { chatId: 7, coordinatorId: 7 }, now, clock: () => now.getTime(),
    api: { async send(text) { messages.push(text); }, async upload() { assert.fail('must not upload'); },
      sheets: { async read(id) { reads.push(id); return structuredClone(books.get(id)); },
        async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); } } } };
  const report = async (message_id, text = '/sync ٢٠٢٦-٠١ id a') => {
    await run({ ...options, update: { message: { message_id, text,
      chat: { id: 7, type: 'private' }, from: { id: 7 } } } });
    return messages.at(-1);
  };

  await assert.rejects(run(options), /missing plan tab/u);
  const missing = await report(86);
  assert.match(missing, /تبويب خطة المهام غير موجود لهذا الشهر/u);
  assert.doesNotMatch(missing, /B2|خاص تجريبي|fixture-plan|٨٠٪/u);
  assert.deepEqual(writes, [second]);

  plan.properties.title = title;
  trainerCell[1] = cell('مدرب خاص تجريبي آخر');
  await assert.rejects(run(options), /trainer name in B2 does not match/u);
  const mismatch = await report(87);
  assert.match(mismatch, /اسم المدرب في B2 لا يطابق دليل المدربين/u);
  assert.doesNotMatch(mismatch, /غير موجود لهذا الشهر|خاص تجريبي|fixture-plan|٨٠٪/u);
  assert.deepEqual(writes, [second]);
  assert.equal(weeks[1].data[0].rowData[7].values[3].userEnteredValue, undefined);
  const readCount = reads.length;
  const preview = await report(89, '/planpreview ٤٢');
  assert.match(preview, /ملف الخطة مرتبط في الإعدادات[^\n]+\/sync 2026-01 id a/u);
  assert.match(preview, /ليست تأكيدًا للكتابة/u);
  assert.doesNotMatch(preview, /آخر نجاح مؤكّد|fixture-plan|عنوان تكليف|تقريرًا خاصًا|خاص تجريبي/u);
  assert.doesNotMatch(mismatch, /آخر نجاح مؤكّد|عنوان تكليف|تقريرًا خاصًا/u);
  assert.equal(reads.length, readCount, 'preview is local even after the workbook is rejected');
  assert.deepEqual(writes, [second]);
  const local = openDb(filename);
  try {
    const task = local.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=42').get();
    assert.deepEqual({ ...task }, { status: 'waiting', due_at: '2026-01-20T14:00:00.000Z', last_reminder_for: null });
    assert.equal(dueReminderCount(local, new Date(task.due_at)), 1, 'the local deadline still applies');
  } finally { local.close(); }


  trainerCell[1] = name;
  await run(options);
  await run(options);
  const repaired = await report(88);
  assert.match(repaired, /آخر نجاح مؤكّد: 2026-01-15 12:00/u);
  assert.doesNotMatch(repaired, /B2|غير موجود لهذا الشهر/u);
  assert.deepEqual(writes, [second, first]);
  assert.deepEqual(weeks[1].data[0].rowData[7].values[3].userEnteredValue, { numberValue: 0.8 });
});

test('/sync distinguishes a missing KPI tab from a mixed-year period without blocking other workbooks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-mixed-period-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'fake-sheet-mixed' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'fake-sheet-valid' } },
  ];
  const db = openDb(filename);
  loadTrainers(db, trainers);
  db.exec(`INSERT INTO messages (message_key, original_text, received_at, trainer_id, type, review) VALUES
    ('demo:1','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-10T08:00:00Z','a','note','recorded'),
    ('demo:2','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-10T08:00:00Z','b','note','recorded');`);
  db.close();
  const mixed = fakeWorkbook(trainers[0].name, 1, 2026);
  const copiedWeek = mixed.weeks[1];
  const title = copiedWeek.properties.title;
  copiedWeek.properties.title = 'تبويب خاص تجريبي';
  const badHeader = copiedWeek.data[0].rowData[4].values;
  badHeader[1] = cell('1 - 2025 / 2026');
  const books = new Map([['fake-sheet-mixed', mixed.workbook],
    ['fake-sheet-valid', fakeWorkbook(trainers[1].name, 1, 2026).workbook]]);
  const reads = [], writes = [], messages = [];
  const now = new Date('2026-01-10T08:00:00Z');
  const options = { filename, trainers, config: { chatId: 7, coordinatorId: 7 }, now, clock: () => now.getTime(),
    api: { async send(text) { messages.push(text); }, async upload() { assert.fail('unexpected OneDrive upload'); },
      sheets: {
        async read(id) { reads.push(id); return structuredClone(books.get(id)); },
        async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
      } } };
  const report = message_id => run({ ...options, update: { message: { message_id,
    chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync #مدرب أول' } } });
  await assert.rejects(run(options), /missing KPI week 2 tab/u);
  assert.deepEqual(writes, ['fake-sheet-valid']);
  await report(1);
  assert.match(messages[0], /تبويب «الأسبوع 2» غير موجود/u);
  assert.doesNotMatch(messages[0], /B5|خاص تجريبي|fake-sheet|٨٠٪/u);

  copiedWeek.properties.title = title;
  await assert.rejects(run(options), /KPI week 2 does not match 2026-01/u);
  assert.deepEqual(writes, ['fake-sheet-valid']);
  await report(2);
  assert.match(messages[1], /الفترة في B5[^\n]+الأسبوع 2/u);
  assert.doesNotMatch(messages[1], /غير موجود|2025 \/ 2026|fake-sheet|٨٠٪/u);
  assert.deepEqual(reads, ['fake-sheet-mixed', 'fake-sheet-valid', 'fake-sheet-mixed']);

  badHeader[1] = cell('٠١ – ۲۰۲۶');
  await run(options);
  await run(options);
  await report(3);
  assert.doesNotMatch(messages[2], /الفترة في B5|غير موجود/u);
  assert.deepEqual(writes, ['fake-sheet-valid', 'fake-sheet-mixed']);
  assert.deepEqual(reads, ['fake-sheet-mixed', 'fake-sheet-valid', 'fake-sheet-mixed', 'fake-sheet-mixed']);
});

test('/sync works without any configured Google Sheets', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-disabled-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const messages = [];
  await run({ filename: join(dir, 'tracker.sqlite'), trainers: [], config: { chatId: '7', coordinatorId: '7' },
    update: { message: { message_id: 1, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync' } },
    api: { async send(text) { messages.push(text); } },
  });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /لا توجد ملفات Google Sheets مرتبطة\.$/u);
});

test('an unreadable Sheets status repairs itself without rewriting a current file or blocking another', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-status-repair-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const first = 'status-test-first';
  const second = 'status-test-second';
  const trainers = [
    { id: 'a', name: 'أحمد', google_sheets: { '2026-01': first } },
    { id: 'b', name: 'سارة', google_sheets: { '2026-01': second } },
  ];
  const writeLocal = fn => { const db = openDb(filename); try { fn(db); } finally { db.close(); } };
  const addNote = (db, msg, trainer, score, at) => db.prepare(`INSERT INTO messages(message_key, original_text, received_at,
    trainer_id, type, review) VALUES(?,?,?,?,'note','recorded')`)
    .run(msg, `تقييم جودة الشرح للأسبوع ٢: ${score}٪`, at, trainer);
  writeLocal(db => {
    loadTrainers(db, trainers);
    addNote(db, 'a:1', 'a', 80, '2026-01-15T10:00:00Z');
    addNote(db, 'b:1', 'b', 75, '2026-01-15T10:00:00Z');
  });
  const books = new Map(trainers.map(trainer => [trainer.google_sheets['2026-01'], fakeWorkbook(trainer.name, 1, 2026).workbook]));
  const reads = [], writes = [], messages = [];
  const options = { filename, trainers, config: { chatId: 7, coordinatorId: 7 }, now: new Date('2026-01-15T12:00:00Z'), api: {
    async send(text) { messages.push(text); },
    sheets: {
      async read(id) { reads.push(id); return structuredClone(books.get(id)); },
      async write(id, changes) { writes.push(id); applyCellChanges(books.get(id), changes); },
    },
  } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  await run(options);
  assert.deepEqual(writes, [first, second]);
  reads.length = 0;
  writes.length = 0;
  writeLocal(db => {
    db.prepare('UPDATE settings SET value=? WHERE key=?').run('{broken-private-fixture', `google_sheets_status:${first}`);
    addNote(db, 'b:2', 'b', 95, '2026-01-15T11:00:00Z');
  });
  await report(1);
  assert.match(messages[0], /أحمد.+حالة المزامنة المحفوظة غير قابلة للقراءة/u);
  assert.match(messages[0], /سارة.+آخر نجاح مؤكّد/u);
  assert.doesNotMatch(messages[0], /broken-private-fixture|status-test-first/u);
  assert.deepEqual(reads, []);

  await run(options);
  assert.deepEqual(reads, [first, second]);
  assert.deepEqual(writes, [second]);
  await report(2);
  assert.match(messages.at(-1), /بها مشكلة: 0/u);
});

test('invalid status shapes are treated as unreadable without discarding a valid last success', t => {
  const db = openDb();
  t.after(() => db.close());
  const save = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('google_sheets_status:fixture',?)");
  for (const input of ['null', '[]', '{"lastSuccess":"not a date"}']) {
    save.run(input);
    assert.deepEqual(sheetSyncStatus(db, 'fixture'), { issue: { code: 'status_unreadable' } });
  }
  const lastSuccess = '2026-01-15T12:00:00.000Z';
  save.run(JSON.stringify({ lastSuccess, issue: 'invalid' }));
  assert.deepEqual(sheetSyncStatus(db, 'fixture'), { lastSuccess, issue: { code: 'status_unreadable' } });
  save.run(JSON.stringify({ lastSuccess, protectedScores: [null, { week: 5, cell: 'D8' },
    { week: 1, cell: 'private fixture' }, { week: 1, cell: 'D8', score: 0.8 }, { week: 1, cell: 'D8' }] }));
  assert.deepEqual(sheetSyncStatus(db, 'fixture'), { lastSuccess, unreadableScoreObservation: true,
    protectedScores: [{ week: 1, cell: 'D8' }] });
});

async function checkSheetsQuotaIsolation(t, restore) {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-throttle-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const first = 'sheet-test-first';
  const second = 'sheet-test-second';
  const trainers = [
    { id: 'a', name: 'أحمد', google_sheets: { '2026-01': first } },
    { id: 'b', name: 'سارة', google_sheets: { '2026-01': second } },
  ];
  const now = new Date('2026-01-15T12:00:00Z');
  let wall = now.getTime();
  let reject = true;
  const workbooks = new Map(trainers.map(trainer => [trainer.google_sheets['2026-01'], fakeWorkbook(trainer.name, 1, 2026).workbook]));
  const manualCells = [...workbooks.values()].map(book => book.sheets[2].data[0].rowData[7].values[5]);
  const originalManual = structuredClone(manualCells);
  const reads = [], writes = [], uploads = [], messages = [];
  const options = { filename, trainers, now, clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) { messages.push(text); },
    async upload(name) { uploads.push(name); },
    sheets: {
      async read(id) { reads.push(id); return structuredClone(workbooks.get(id)); },
      async write(id, requests) {
        writes.push(id);
        if (reject) throw new ProviderRequestError('Google Sheets write', 429, '90');
        applyCellChanges(workbooks.get(id), requests);
      },
    },
  } };
  const db = openDb(filename);
  try {
    loadTrainers(db, trainers);
    const add = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
      VALUES(?,'تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-15T11:00:00Z',?,'note','recorded')`);
    add.run('a:1', 'a');
    add.run('b:1', 'b');
  } finally { db.close(); }

  await assert.rejects(run(options), /Google Sheets write: HTTP 429/u);
  assert.deepEqual(reads, [first]);
  assert.deepEqual(writes, [first]);
  let backup;
  if (restore) {
    const source = openDb(filename);
    try { backup = restoreVerifiedSheetsCopy(t, source); } finally { source.close(); }
    options.filename = backup.restored;
  }
  const staged = openDb(options.filename);
  try {
    staged.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
      VALUES('fixture:new', 'رسالة جديدة أثناء الانتظار','2026-01-15T12:00:30Z','b','note','recorded')`).run();
    markDirty(staged);
  } finally { staged.close(); }
  wall += 89_999;
  reject = false;
  await run(options);
  assert.deepEqual(reads, [first]);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);

  const sync = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  await sync(1);
  assert.match(messages[0], /مزامنة Google Sheets مؤجّلة حتى نحو 2026-01-15 14:02/u);
  assert.doesNotMatch(messages[0], /sheet-test-first|sheet-test-second/u);
  wall++;
  await run(options);
  assert.deepEqual(reads, [first, first, second]);
  assert.deepEqual(writes, [first, first, second]);
  await run(options);
  assert.deepEqual(reads, [first, first, second]);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx'], 'the same export is not uploaded again');
  assert.deepEqual([...workbooks.values()].map(book => book.sheets[2].data[0].rowData[7].values[5]), originalManual);
  if (backup) assert.deepEqual(readFileSync(backup.backup), backup.backupBytes);
  await sync(2);
  assert.match(messages.at(-1), /بها مشكلة: 0/u);
  assert.doesNotMatch(messages[1], /مؤجّلة|HTTP 429/u);
}

test('a Google quota error pauses remaining spreadsheets but not OneDrive, then both sheets catch up',
  t => checkSheetsQuotaIsolation(t, false));
test('restoring a saved Google Sheets quota pause lets OneDrive continue until both sheets can resume',
  t => checkSheetsQuotaIsolation(t, true));

test('a rejected Sheets credential does not block confirmed reminders or OneDrive exports', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-credential-isolation-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const spreadsheetId = 'fixture-credential-book';
  const trainers = [{ id: 'a', name: 'مدرب تجريبي', google_sheets: { '2026-01': spreadsheetId } }];
  const reminderDeadline = '2026-01-15T11:55:00Z';
  const db = openDb(filename);
  try {
    loadTrainers(db, trainers);
    db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تقرير تجريبي',?)").run(reminderDeadline);
    db.exec(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES
      ('fixture:request','أرسل التقرير','2026-01-15T11:00:00Z','a','request','recorded',1),
      ('fixture:score','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-15T11:00:00Z','a','note','recorded',NULL);`);
    markDirty(db);
  } finally { db.close(); }
  const { workbook, weeks } = fakeWorkbook(trainers[0].name, 1, 2026);
  const score = weeks[1].data[0].rowData[7].values;
  const uploads = [], messages = [], sheetsRequests = [];
  let rejected = true;
  const context = { helpers: {
    async httpRequest({ url, body }) {
      assert.equal(url.split('/').at(-1), 'sendMessage');
      messages.push(body.text);
      return { statusCode: 200, body: { ok: true, result: { message_id: messages.length, chat: { id: 7 } } } };
    },
    async httpRequestWithAuthentication(credential, { method, url, body }) {
      if (credential === 'microsoftOAuth2Api') {
        if (method === 'GET') return { statusCode: 200, body: oneDriveFolder };
        assert.equal(method, 'PUT');
        uploads.push(decodeURIComponent(url.split('/').at(-2).replace(/:$/u, '')));
        return { statusCode: 200, body: { id: `synthetic-file-${uploads.length}` } };
      }
      assert.equal(credential, 'googleSheetsOAuth2Api');
      sheetsRequests.push(method);
      if (rejected) throw Object.assign(new Error('synthetic private credential payload'), { response: { status: 401 } });
      if (method === 'GET') return { statusCode: 200, body: { ...structuredClone(workbook), spreadsheetId } };
      assert.equal(method, 'POST');
      applyCellChanges(workbook, body.requests);
      return { statusCode: 200, body: { spreadsheetId, replies: body.requests.map(() => ({})) } };
    },
  } };
  let wall = Date.parse('2026-01-15T12:00:00Z');
  const options = { filename, trainers, config: { chatId: 7, coordinatorId: 7 }, clock: () => wall,
    api: { ...telegramApi(context, { accessToken: 'synthetic-token' }, '7'),
      upload: oneDriveUpload(context), sheets: googleSheetsApi(context) } };
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });

  await assert.rejects(run(options), /Google Sheets read: HTTP 401/u);
  assert.deepEqual(sheetsRequests, ['GET']);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /فات موعد[^\n]+#1/u);
  assert.equal(score[3].userEnteredValue, undefined);
  await report(91);
  assert.match(messages.at(-1), /آخر رفع مؤكّد للملفّين: 2026-01-15 14:00/u);
  assert.match(messages.at(-1), /أعد ربط اعتماد Google Sheets OAuth2[^\n]+HTTP 401/u);
  assert.doesNotMatch(messages.at(-1), /synthetic private|fixture-credential-book/u);

  wall += 60_000;
  rejected = false;
  await run(options);
  await run(options);
  assert.deepEqual(sheetsRequests, ['GET', 'GET', 'POST']);
  assert.deepEqual(score[3].userEnteredValue, { numberValue: 0.8 });
  assert.equal(messages.length, 2, 'do not repeat the confirmed reminder during Sheets recovery');
  assert.equal(uploads.length, 2, 'do not repeat the confirmed exports during Sheets recovery');
  await report(92);
  assert.match(messages.at(-1), /آخر نجاح مؤكّد: 2026-01-15 14:01/u);
  assert.doesNotMatch(messages.at(-1), /HTTP 401/u);
});

test('/sync attributes distinct service failures to the latest n8n check', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-scheduled-services-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const spreadsheetId = 'fixture-failing-workbook';
  const trainers = [{ id: 'a', name: 'مدرب تجريبي', google_sheets: { '2026-01': spreadsheetId } }];
  const db = openDb(filename);
  try {
    loadTrainers(db, trainers);
    db.exec(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
      VALUES ('failure:score','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-15T11:00:00Z','a','note','recorded');`);
    markDirty(db);
  } finally { db.close(); }

  let uploadBlocked = true, sheetsBlocked = true;
  let wall = Date.parse('2026-01-15T12:00:00Z');
  const { workbook } = fakeWorkbook(trainers[0].name, 1, 2026);
  const outputs = [], uploads = [];
  const options = { filename, trainers, config: { chatId: 7, coordinatorId: 7 }, clock: () => wall,
    api: {
      async send(text) { outputs.push(text); },
      async upload(name) {
        uploads.push(name);
        if (uploadBlocked && name.startsWith('متابعة')) throw Error('synthetic private upload failure');
      },
      sheets: {
        async read() {
          if (sheetsBlocked) throw new ProviderRequestError('Google Sheets read', 401);
          return structuredClone(workbook);
        },
        async write(_id, requests) { applyCellChanges(workbook, requests); },
      },
    } };
  const report = async (message_id, text) => {
    await run({ ...options, update: { message: { message_id, text, chat: { id: 7, type: 'private' }, from: { id: 7 } } } });
    return outputs.at(-1);
  };
  await assert.rejects(run(options), /synthetic private upload failure/u);
  const both = await report(71, '/sync');
  assert.match(both, /الخدمات التي تعثّرت في هذا الفحص: OneDrive، Google Sheets\./u);
  assert.match(both, /ملف المتابعة بانتظار الرفع/u);
  assert.match(both, /HTTP 401/u);
  assert.doesNotMatch(both, /synthetic private|fixture-failing-workbook/u);

  wall += 60_000;
  uploadBlocked = false;
  await assert.rejects(run(options), /Google Sheets read: HTTP 401/u);
  const onlySheets = await report(72, '/sync ٢٠٢٦-٠١ id a');
  assert.match(onlySheets, /الخدمات التي تعثّرت في هذا الفحص: Google Sheets\./u);
  assert.match(onlySheets, /آخر رفع مؤكّد للملفّين: 2026-01-15 14:01/u);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx', 'متابعة التكليفات.xlsx']);

  wall += 60_000;
  sheetsBlocked = false;
  await run(options);
  const healthy = await report(73, '/sync');
  assert.match(healthy, /انتهى الفحص دون أخطاء مسجّلة/u);
  assert.doesNotMatch(healthy, /الخدمات التي تعثّرت|HTTP 401/u);
});

for (const change of ['none', 'deadline', 'deadline and archive', 'archive receipt lost']) test(
  `Sheets recovers during the OneDrive tracking delay (change: ${change})`, async t => {
  const loseArchiveReceipt = change === 'archive receipt lost';
  const moveDeadline = change !== 'none', archiveChanged = change === 'deadline and archive' || loseArchiveReceipt;
  const dir = mkdtempSync(join(tmpdir(), 'trainer-services-recover-independently-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2027-01': 'fixture-recovering-sheet' } };
  const db = openDb(filename);
  try {
    loadTrainers(db, [trainer]);
    db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id) VALUES
      (1,'fixture:task','أرسل تقرير تجربة خاص','2027-01-02T08:00:00Z','a','request','recorded',1),
      (2,'fixture:score','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2027-01-02T08:01:00Z','a','note','recorded',NULL);
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تقرير تجربة خاص','2027-01-02T08:30:00Z');`);
    markDirty(db);
  } finally { db.close(); }
  const { workbook } = fakeWorkbook(trainer.name, 1, 2027);
  let wall = Date.parse('2027-01-02T10:00:00Z');
  let firstTracking = true, sheetsUnavailable = true;
  const sends = [], uploads = [], archiveBuffers = [], trackingBuffers = [], reads = [], writes = [];
  const newNote = 'ملاحظة تجريبية جديدة أثناء مهلة رفع الأرشيف';
  let taskCard, nextCardId = 300;
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const options = { filename, trainers: [trainer], config: { chatId: 7, coordinatorId: 7 }, clock: () => wall,
    api: {
      async send(text) { sends.push(text); },
      async card(id, card) {
        const target = id ?? nextCardId++;
        if (target === 300) taskCard = card;
        return target;
      },
      async answer() {},
      async upload(name, bytes) {
        uploads.push(name);
        if (name === tracking) trackingBuffers.push(bytes);
        if (name === archive) {
          archiveBuffers.push(bytes);
          if (loseArchiveReceipt && archiveBuffers.length === 2) throw new MissingUploadConfirmationError();
        }
        if (firstTracking && name === tracking) {
          firstTracking = false;
          throw new ProviderRequestError('Synthetic private OneDrive write', 503, '180');
        }
      },
      sheets: {
        async read(id) {
          reads.push(id);
          if (sheetsUnavailable) throw new ProviderRequestError('Synthetic private Sheets read', 401);
          return structuredClone(workbook);
        },
        async write(id, changes) { writes.push(id); applyCellChanges(workbook, changes); },
      },
    },
  };
  const report = async message_id => {
    const before = [uploads.length, reads.length, writes.length];
    await run({ ...options, update: { message: { message_id, text: '/sync ٢٠٢٧-٠١ id a',
      chat: { id: 7, type: 'private' }, from: { id: 7 } } } });
    const result = sends.at(-1);
    assert.doesNotMatch(result, /Synthetic private|fixture-recovering-sheet|تقرير تجربة خاص|ملاحظة تجريبية جديدة/u);
    assert.deepEqual([uploads.length, reads.length, writes.length], before);
    return result;
  };
  await assert.rejects(run(options), /Synthetic private OneDrive write/u);
  assert.deepEqual(uploads, [archive, tracking]);
  assert.deepEqual(writes, []);
  const both = await report(90);
  assert.match(both, /الخدمات التي تعثّرت في هذا الفحص: OneDrive، Google Sheets\./u);
  assert.match(both, /ملف المتابعة بانتظار الرفع/u);
  assert.doesNotMatch(both, /آخر رفع مؤكّد للملفّين/u);

  sheetsUnavailable = false;
  wall += 60_000;
  await run(options);
  assert.deepEqual(writes, ['fixture-recovering-sheet']);
  assert.deepEqual(uploads, [archive, tracking]);
  const partial = await report(91);
  assert.match(partial, /آخر نجاح مؤكّد: 2027-01-02 12:01/u);
  assert.match(partial, /ملف المتابعة بانتظار الرفع/u);
  assert.match(partial, /2027-01-02 12:03/u);
  assert.doesNotMatch(partial, /HTTP 401|آخر رفع مؤكّد للملفّين/u);

  if (moveDeadline) {
    const chat = { id: 7, type: 'private' }, from = { id: 7 }, date = wall / 1000;
    const update = input => run({ ...options, update: input });
    await update({ message: { chat, from, date, message_id: 94, text: '/task 1' } });
    const edit = taskCard.reply_markup.inline_keyboard.flat().find(button => button.text === 'تعديل الموعد');
    assert.ok(edit);
    await update({ callback_query: { id: 'fixture-edit', from, data: edit.callback_data, message: { chat, message_id: 300 } } });
    await update({ message: { chat, from, date, message_id: 95, text: '٢٠٢٧-٠١-٠٢ ١٥:٣٠',
      reply_to_message: { message_id: 300 } } });
    assert.match(taskCard.text, /الموعد: 2027-01-02 15:30/u);
    assert.deepEqual(uploads, [archive, tracking], 'a deadline edit does not bypass the OneDrive pause');
    const planRow = workbook.sheets[0].data[0].rowData.find(row => row.values?.[2]?.note?.includes('|plan:1|'));
    assert.equal(planRow.values[2].userEnteredValue.stringValue, '2027-01-02 15:30');
    assert.match(await report(96), /الأرشيف المرفوع مطابق؛ ملف المتابعة بانتظار الرفع/u);
  }

  if (archiveChanged) {
    const message = { message_id: 97, chat: { id: 7, type: 'private' }, from: { id: 7 }, date: wall / 1000,
      text: newNote, forward_origin: { type: 'user', sender_user: { id: 7 }, date: wall / 1000 } };
    await run({ ...options, update: { message } });
    await run({ ...options, update: { message } });
    assert.deepEqual(uploads, [archive, tracking], 'a new forward does not bypass the saved retry delay');
    const changed = await report(98);
    assert.match(changed, /تغيّر الأرشيف المحلي بعد آخر رفع مؤكّد للأرشيف/u);
    assert.doesNotMatch(changed, /الأرشيف المرفوع مطابق|آخر رفع مؤكّد للملفّين/u);
  }

  wall += 119_999;
  await run(options);
  assert.deepEqual(uploads, [archive, tracking]);
  assert.equal(writes.length, moveDeadline ? 2 : 1);
  wall++;
  if (loseArchiveReceipt) {
    await assert.rejects(run(options), MissingUploadConfirmationError);
    assert.deepEqual(uploads, [archive, tracking, archive], 'tracking waits until the new archive is confirmed');
    const unconfirmed = await report(99);
    assert.match(unconfirmed, /الخدمات التي تعثّرت في هذا الفحص: OneDrive\./u);
    assert.match(unconfirmed, /ملف الأرشيف: لم يصل تأكيد الرفع/u);
    assert.match(unconfirmed, /لم يبدأ رفع ملف المتابعة في هذه المحاولة؛ ينتظر تأكيد رفع الأرشيف/u);
    assert.match(unconfirmed, /ملفّا الأرشيف والمتابعة بانتظار الرفع/u);
    assert.match(unconfirmed, /آخر نجاح مؤكّد: 2027-01-02 12:01/u);
    assert.doesNotMatch(unconfirmed, /الأرشيف المرفوع مطابق|آخر رفع مؤكّد للملفّين|ملف المتابعة: لم يصل تأكيد/u);
    wall += 60_000;
  }
  await run(options);
  await run(options);
  assert.deepEqual(uploads, loseArchiveReceipt ? [archive, tracking, archive, archive, tracking]
    : archiveChanged ? [archive, tracking, archive, tracking] : [archive, tracking, tracking]);
  assert.equal(reads.length, moveDeadline ? 3 : 2);
  assert.equal(writes.length, moveDeadline ? 2 : 1);
  assert.equal(sends.filter(text => /^(?:فات|حان) موعد تكليف/u.test(text)).length, 1);
  const { Workbook } = require('exceljs');
  const xlsxRows = async bytes => {
    const exported = new Workbook();
    await exported.xlsx.load(bytes);
    return exported.worksheets[0].getSheetValues().filter(Boolean);
  };
  const trackingDeadline = async bytes => (await xlsxRows(bytes))[1].filter(value => /^2027-01-02 /.test(String(value)));
  assert.equal(archiveBuffers.length, loseArchiveReceipt ? 3 : archiveChanged ? 2 : 1);
  if (archiveChanged) {
    const previous = await xlsxRows(archiveBuffers[0]);
    const renewed = await xlsxRows(archiveBuffers.at(-1));
    if (loseArchiveReceipt) assert.deepEqual(await xlsxRows(archiveBuffers[1]), renewed);
    assert.equal(previous.filter(row => row.includes(newNote)).length, 0);
    assert.equal(renewed.filter(row => row.includes(newNote)).length, 1);
    assert.deepEqual(renewed.filter(row => !row.includes(newNote)), previous, 'the rest of the archive is preserved');
  }
  assert.equal(trackingBuffers.length, 2);
  assert.deepEqual(await trackingDeadline(trackingBuffers[0]), ['2027-01-02 10:30:00']);
  assert.deepEqual(await trackingDeadline(trackingBuffers[1]), [moveDeadline ? '2027-01-02 15:30:00' : '2027-01-02 10:30:00']);
  const healthy = await report(92);
  assert.match(healthy, loseArchiveReceipt
    ? /آخر رفع مؤكّد للملفّين: 2027-01-02 12:04/u : /آخر رفع مؤكّد للملفّين: 2027-01-02 12:03/u);
  assert.match(healthy, /آخر نجاح مؤكّد: 2027-01-02 12:01/u);
  assert.doesNotMatch(healthy, /ملف المتابعة بانتظار الرفع|الخدمات التي تعثّرت/u);
});

test('an unavailable Sheets file backs off without pausing other files or OneDrive', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-503-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const first = 'fixture-unavailable', second = 'fixture-available';
  const trainers = [
    { id: 'a', name: 'أحمد', google_sheets: { '2026-01': first } },
    { id: 'b', name: 'سارة', google_sheets: { '2026-01': second } },
  ];
  let wall = Date.parse('2026-01-15T12:00:00Z');
  const retryAt = wall + 95_000;
  let blocked = true;
  const books = new Map(trainers.map(trainer => [trainer.google_sheets['2026-01'], fakeWorkbook(trainer.name, 1, 2026).workbook]));
  const reads = [], writes = [], uploads = [], messages = [];
  const options = { filename, trainers, clock: () => wall, config: { chatId: 7, coordinatorId: 7 }, api: {
    async send(text) { messages.push(text); }, async upload(name) { uploads.push(name); },
    sheets: {
      async read(id) { reads.push(id); return structuredClone(books.get(id)); },
      async write(id, changes) {
        writes.push(id);
        if (blocked && id === first) throw new ProviderRequestError('Google Sheets write', 503, new Date(retryAt).toUTCString());
        applyCellChanges(books.get(id), changes);
      },
    },
  } };
  const db = openDb(filename);
  try {
    loadTrainers(db, trainers);
    const add = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
      VALUES(?,'تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-15T11:00:00Z',?,'note','recorded')`);
    add.run('a:1', 'a');
    add.run('b:1', 'b');
    markDirty(db);
  } finally { db.close(); }
  await assert.rejects(run(options), /Google Sheets write: HTTP 503/u);
  assert.deepEqual(reads, [first, second]);
  assert.deepEqual(writes, [first, second]);
  assert.equal(uploads.length, 2);
  blocked = false;
  wall = retryAt - 1;
  await run(options);
  assert.deepEqual(reads, [first, second]);
  const report = message_id => run({ ...options, update: { message: {
    message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync',
  } } });
  await report(1);
  assert.match(messages[0], /أحمد[^\n]+HTTP 503[^\n]+مؤجّل حتى نحو 2026-01-15 14:02/u);
  assert.match(messages[0], /سارة[^\n]+آخر نجاح مؤكّد/u);
  assert.doesNotMatch(messages[0], /fixture-|مزامنة Google Sheets مؤجّلة/u);
  wall = retryAt;
  await run(options);
  assert.deepEqual(reads, [first, second, first]);
  assert.deepEqual(writes, reads);
  await report(2);
  assert.doesNotMatch(messages[1], /HTTP 503|مؤجّل/u);
});

test('/sync can filter one month with Arabic or Western digits without syncing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-filter-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const messages = [];
  const options = { filename: join(dir, 'tracker.sqlite'), config: { chatId: '7', coordinatorId: '7' },
    trainers: [{ id: 'demo', name: 'مدرب تجريبي', google_sheets: {
      '2025-12': 'fake-december', '2026-01': 'fake-january',
    } }],
    api: { async send(text) { messages.push(text); } },
  };
  const request = (id, text) => run({ ...options, update: { message: {
    message_id: id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text,
  } } });
  await request(1, '/sync ٢٠٢٥-١٢');
  assert.match(messages[0], /مدرب تجريبي · 2025-12/u);
  assert.doesNotMatch(messages[0], /2026-01/u);
  assert.match(messages[0], /OneDrive/u);
  await request(2, '/sync 2026-01');
  assert.match(messages[1], /مدرب تجريبي · 2026-01/u);
  assert.doesNotMatch(messages[1], /2025-12/u);
  await request(3, '/sync 2026-02');
  assert.match(messages[2], /لا توجد ملفات Google Sheets مرتبطة لشهر 2026-02/u);
  await request(4, '/sync 2026-13');
  assert.match(messages[3], /صيغة السنة-الشهر/u);
});

test('/sync explains unsupported subject mappings without guessing or publishing a workbook', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-subject-mapping-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const filename = join(dir, 'tracker.sqlite');
  const messages = [];
  await run({ filename, config: { chatId: 7, coordinatorId: 7 }, trainers: [{ id: 'a', name: 'مدرّب تجريبي',
    google_sheets: { '2026-01': { 'مادة خاصة': 'private-sheet-id' } } }], api: {
    async send(text) { messages.push(text); },
    async upload() { assert.fail('status should not upload'); },
    sheets: { async read() { assert.fail('status should not read a remote sheet'); } },
  }, update: { message: { message_id: 1, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/sync' } } });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /ملفًا واحدًا لكل مدرّب وشهر/u);
  assert.match(messages[0], /اترك الشهر دون ربط/u);
  assert.match(messages[0], /OneDrive/u);
  assert.doesNotMatch(messages[0], /مادة خاصة|private-sheet-id/u);
});

test('/sync explains which explicit evaluation months have no linked workbook', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-unlinked-kpi-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainers = [
    { id: 'a', name: 'أحمد', google_sheets: { '2027-01': 'sample-january' } },
    { id: 'b', name: 'سارة', google_sheets: {} },
  ];
  const db = openDb(filename);
  try {
    loadTrainers(db, trainers);
    const save = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
      VALUES (?,?,'2026-12-31T22:10:00Z',?,?,?)`);
    save.run('kpi:1', 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٧٦٪\nخصوصي تجريبي', 'a', 'note', 'recorded');
    save.run('kpi:2', 'ملاحظة جودة الشرح للأسبوع ٤ شَهْر ٢٠٢٦-١٢: خصوصي آخر', 'a', 'note', 'recorded');
    save.run('kpi:3', 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٧-٠١: ٥٠٪', 'a', 'note', 'recorded');
    save.run('kpi:4', 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-١١: ٦٠٪', 'b', 'note', 'recorded');
    save.run('kpi:5', 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-١٠: ٦٠٪', 'b', 'note', 'pending');
    save.run('kpi:6', 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-٠٩: ٦٠٪', 'a', 'reply', 'recorded');
    save.run('kpi:7', 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-١٣: ٦٠٪', 'a', 'note', 'recorded');
    markDirty(db);
  } finally { db.close(); }
  const sent = [];
  const api = { async send(text) { sent.push(text); }, async upload() { assert.fail('must not upload'); },
    async card() { assert.fail('must not refresh cards'); },
    sheets: { async read() { assert.fail('must not read Sheets'); }, async write() { assert.fail('must not write Sheets'); } } };
  const command = (message_id, text, directory = trainers) => run({ filename, trainers: directory,
    config: { chatId: 7, coordinatorId: 7 }, api, clock: () => Date.parse('2027-01-02T09:00:00Z'),
    update: { message: { message_id, text, from: { id: 7 }, chat: { id: 7, type: 'private' } } } });
  await command(1, '/sync');
  assert.match(sent[0], /مدخلات تقييم بلا ملف شهر مرتبط/u);
  assert.match(sent[0], /أحمد · 2026-12: 2/u);
  assert.match(sent[0], /سارة · 2026-11: 1/u);
  assert.doesNotMatch(sent[0], /خصوصي|٧٦٪|sample-january|2026-(?:09|10|13)/u);
  await command(2, '/sync ٢٠٢٦-١٢ id a');
  assert.match(sent[1], /أحمد · 2026-12: 2/u);
  assert.doesNotMatch(sent[1], /سارة|2026-11/u);
  const shortcut = sent[1].match(/^عرض بطاقات التقييم المطابقة: (\/kpimissing [^\n]+)$/mu)?.[1];
  assert.equal(shortcut, '/kpimissing 2026-12 id a');
  assert.doesNotMatch(sent[0], /\/kpimissing/u, 'broad reports retain scoped sync drill-downs');
  await command(101, shortcut);
  const list = sent.pop();
  assert.match(list, /إجمالي مدخلات التقييم المطابقة محليًا: 2/u);
  assert.deepEqual([...list.matchAll(/\/kpicard (\d+)/gu)].map(m=>Number(m[1])),[1,2]);
  assert.doesNotMatch(list, /خصوصي|٧٦٪|sample-january|سارة/u);

  await command(3, '/sync ٢٠٢٧-٠١');
  assert.doesNotMatch(sent[2], /مدخلات تقييم بلا ملف شهر مرتبط/u);
  await command(4, '/sync', [{ ...trainers[0], google_sheets: { ...trainers[0].google_sheets,
    '2026-12': 'sample-december' } }, trainers[1]]);
  assert.doesNotMatch(sent[3], /أحمد · 2026-12: 2/u);
  assert.match(sent[3], /سارة · 2026-11: 1/u);
  const linked = [{ ...trainers[0], google_sheets: { ...trainers[0].google_sheets,
    '2026-12': 'sample-december' } }, trainers[1]];
  await command(102, '/sync 2026-12 id a', linked);
  assert.doesNotMatch(sent.pop(), /مدخلات تقييم بلا ملف شهر مرتبط|\/kpimissing/u);
  await command(103, shortcut, linked);
  assert.match(sent.pop(), /ملف تقييم مرتبط بالفعل[^\n]+\/sync 2026-12 id a/u);

  const saved = openDb(filename);
  try {
    assert.equal(saved.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
    assert.equal(saved.prepare('SELECT count(*) AS total FROM messages').get().total, 7);
    const add = saved.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
      VALUES (?,?,'2026-12-31T22:10:00Z','a','note','recorded')`);
    for (const month of ['01', '02', '03', '04', '05']) {
      add.run(`extra:${month}`, `تقييم جودة الشرح للأسبوع ٤ شهر 2026-${month}: ٧٦٪`);
    }
  } finally { saved.close(); }
  await command(5, '/sync');
  const section = sent[4].split('\n\n').find(block => block.startsWith('مدخلات تقييم'));
  assert.equal(section.split('\n').filter(line => line.startsWith('• ')).length, 4);
  assert.match(section, /و3 فترات أخرى/u);
});

test('/sync filters the Sheets status by trainer without hiding OneDrive or changing state', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-scope-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const messages = [];
  const trainers = [
    { id: 'a', name: 'أحمد حسن', alias: 'أحمد', google_sheets: { '2026-01': 'fixture-a-january', '2026-02': 'fixture-a-february' } },
    { id: 'b', name: 'أحمد علي', alias: 'احمد', google_sheets: { '2026-01': 'fixture-b-january' } },
    { id: 'c', name: 'هند' },
  ];
  const otherId = index => 'other-trainer-fixture-' + String(index).padStart(2, '0');
  for (let i = 0; i < 30; i++) trainers.push({ id: otherId(i), alias: 'مشترك', name: `مدرب آخر ${i} ${'تجريبي '.repeat(16)}`,
    google_sheets: { '2026-01': `fixture-other-${i}` } });
  const filename = join(dir, 'tracker.sqlite');
  const options = { filename, trainers, config: { chatId: '7', coordinatorId: '7' }, api: {
    async send(text, replyTo) { messages.push([text, replyTo]); },
    async upload() { assert.fail('status must not upload'); },
    sheets: { async read() { assert.fail('status must not read remote sheets'); } },
  } };
  const request = (id, text, actor = 7) => run({ ...options, update: { message: {
    message_id: id, chat: { id: 7, type: 'private' }, from: { id: actor }, text,
  } } });
  await request(20, '/sync ٢٠٢٦-٠١ #أَحْمَد', 99);
  await request(20, '/sync ٢٠٢٦-٠١ #أَحْمَد');
  assert.match(messages[0][0], /\/sync 2026-01 id a/u);
  assert.match(messages[0][0], /\/sync 2026-01 id b/u);
  assert.equal(messages[0][1], 20);
  await request(21, '/sync 2026-01 id b');
  assert.match(messages[1][0], /أحمد علي · 2026-01/u);
  assert.doesNotMatch(messages[1][0], /أحمد حسن|مدرب آخر|2026-02|fixture-/u);
  assert.match(messages[1][0], /OneDrive/u);
  await request(22, '/sync #أحمد حسن');
  assert.match(messages[2][0], /أحمد حسن · 2026-01/u);
  assert.match(messages[2][0], /أحمد حسن · 2026-02/u);
  await request(23, '/sync #هند');
  assert.match(messages[3][0], /لا توجد ملفات Google Sheets مرتبطة للمدرّب هند/u);
  await request(24, '/sync 2026-01');
  const monthReport = messages[4][0];
  const shown = monthReport.split('\n').filter(line => line.startsWith('• ')).length;
  const hidden = shown - 2; // The first two rows are the named January trainers.
  assert.ok(hidden > 0 && hidden < 30);
  const shortcut = monthReport.match(/^\/sync 2026-01 id other-trainer-fixture-\d{2}$/mu)?.[0];
  assert.equal(otherId(hidden).length, 24);
  assert.equal(shortcut, `/sync 2026-01 id ${otherId(hidden)}`);
  await request(25, shortcut);
  const [focused] = messages[5];
  const [focusedRow] = focused.split('\n').filter(line => line.startsWith('• '));
  assert.ok(focusedRow.startsWith(`• مدرب آخر ${hidden} `));
  assert.match(focused, /الملفات: 1 · بها مشكلة: 0/u);
  assert.doesNotMatch(focused, /fixture-|أحمد حسن|أحمد علي|2026-02|يطابق أكثر من مدرّب/u);
  assert.equal(focused.split('\n').filter(line => line.startsWith('• ')).length, 1);
  assert.doesNotMatch(focused, /لعرض حالة أول ملف لم يظهر/u);
  await request(26, '/sync 2026-01 #مشترك');
  assert.match(messages[6][0], /وجدت أكثر من مدرّب/u);
  assert.doesNotMatch(messages[6][0], /آخر حالة مسجّلة لمزامنة Google Sheets/u);
  assert.ok(messages.every(([text]) => text.length <= 4096));
  const db = openDb(filename);
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM trainers').get().n, 0); }
  finally { db.close(); }
});
function stackedSyncFixture(t) {
  const db = openDb();
  t.after(() => db.close());
  const { startDue } = require('../src/dates');
  const { recordScheduledCheck, recordScheduledResult } = require('../src/schedule-status');
  const now = Date.parse('2026-01-15T16:30:00Z');
  const directory = Array.from({ length: 14 }, (_, index) => ({
    id: `trainer-fixture-0000${index}`, alias: 'مشترك',
    name: `مدرب ${index} ${'تجريبي 🌟 '.repeat(24)}`,
  }));
  loadTrainers(db, directory);
  const trainer = directory[0].id;
  const put = db.prepare(`INSERT INTO tasks(id,trainer_id,title,due_at,due_draft,last_reminder_for)
    VALUES (?,?,'عنوان خاص تجريبي',?,?,?)`);
  for (let id = 1; id <= 4; id++) put.run(id, trainer, '2026-01-15T10:00:00Z', '{private draft', id === 1 ? 'private receipt' : null);
  put.run(5, trainer, '2026-02-30T10:00:00Z', null, null);
  put.run(6, trainer, null, JSON.stringify(startDue(new Date(now).toISOString()).draft), null);
  db.prepare('INSERT INTO reminder_unconfirmed(task_id,deadline) VALUES(?,?)').run(1, '2026-01-15T10:00:00.000Z');
  const add = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,draft,pending_view,card_creation_unconfirmed)
    VALUES (?,?, 'نص خاص تجريبي','2026-01-15T10:00:00Z',?,?,'pending',?,?,?)`);
  add.run(51, 'fixture:intake', null, 'unknown', null, '{}', 1);
  add.run(52, 'fixture:review', trainer, 'reply', null, null, 0);
  add.run(53, 'fixture:correction', trainer, 'note', '{}', null, 0);
  const save = db.prepare('INSERT INTO settings(key,value) VALUES(?,?)');
  for (const [key,value] of [['daily_summary','{"date":"2026-01-14","unconfirmed":true,"confirmed":1,"total":2}'],
    ['export_pending','2'],['export_archive_uploaded','2'],['export_archive_snapshot','broken'],
    ['export_last_success','broken'],['export_throttle','broken'],['scheduled_telegram_throttle','broken']]) save.run(key,value);
  const began = recordScheduledCheck(db, new Date(now - 700_000), now - 600_000);
  recordScheduledResult(db, began, false, now - 599_000, new Set(['telegram','onedrive','sheets']));
  return { db, directory, now };
}

test('a collision between long trainer names leaves /sync within the Telegram limit', async t => {
  const { db, directory, now } = stackedSyncFixture(t);
  const savedName = 'مدرب 0\n\u202Eمميّز\u0001 👩‍🏫 ' + directory[0].name;
  directory[0].name = savedName;
  directory[0].google_sheets = { '2026-01': 'synthetic-january-zero', '2026-02': 'synthetic-february-zero' };
  directory[1].google_sheets = { '2026-01': 'synthetic-january-one' };
  const message = { message_id: 93, text: '/sync ٢٠٢٦-٠١ #مشترك', chat: { id: 7, type: 'private' } };
  const replies = [];
  const report = () => sendSyncReport(db, directory, message, parseSyncRequest(message), async text => {
    assert.ok(text.length <= 4096, `Telegram message contains ${text.length} UTF-16 code units`);
    replies.push(text);
  }, () => now);
  await report();
  await report();
  assert.equal(replies.length, 1);
  const [text] = replies;
  assert.match(text, /أُوقف الرفع التلقائي/u);
  assert.match(text, /محاولات تذكير بلا تأكيد وصول/u);
  assert.match(text, /مسودّات موعد غير قابلة للقراءة: 4/u);
  assert.match(text, /تأخّر الفحص المجدول/u);
  assert.match(text, /^• مدرب 0 مميّز 👩‍🏫 مدرب 0 /mu);
  assert.match(text, /^\/sync 2026-01 id trainer-fixture-00000$/mu);
  const shown = [...text.matchAll(/^(\/sync 2026-01 id trainer-fixture-\d+)$/gmu)].map(([, command]) => command);
  assert.ok(shown.length > 0 && shown.length <= 12);
  assert.ok(text.includes(`عُرض ${shown.length} من 14 مدرّبًا`));
  assert.doesNotMatch(text, /\p{Bidi_Control}|\u0001/u);
  const copied = { ...message, message_id: 94, text: shown[0] };
  let scoped;
  await sendSyncReport(db, directory, copied, parseSyncRequest(copied), async value => { scoped = value; }, () => now);
  assert.match(scoped, /آخر حالة مسجّلة لمزامنة Google Sheets[^\n]+2026-01[^\n]+مدرب 0 مميّز 👩‍🏫/u);
  assert.match(scoped, /^• مدرب 0 مميّز 👩‍🏫[^\n]+ · 2026-01:/mu);
  assert.match(scoped, /الملفات: 1/u);
  assert.doesNotMatch(scoped, /وجدت أكثر من مدرّب|2026-02|synthetic-january-one/u);
  const allFiles = { ...message, message_id: 95, text: '/sync 2026-01' };
  let unscoped;
  await sendSyncReport(db, directory, allFiles, parseSyncRequest(allFiles), async value => { unscoped = value; }, () => now);
  assert.match(unscoped, /الملفات: 2/u);
  assert.match(unscoped, /^• مدرب 0 مميّز 👩‍🏫[^\n]+ · 2026-01:/mu);
  for (const reply of [text, scoped, unscoped]) {
    assert.ok(reply.length <= 4096 && reply.isWellFormed());
    assert.doesNotMatch(reply, /\p{Bidi_Control}|\u0001|private draft|private receipt|نص خاص تجريبي/u);
  }
  assert.equal(directory[0].name, savedName);
  assert.match(text, /الاسم الكامل لتضييق البحث/u);
});

test('monthly workbook gaps and service warnings share a bounded sync report', async t => {
  const { db, directory, now } = stackedSyncFixture(t);
  const trainer = directory[0];
  const put = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,?,'عنوان خاص للمتابعة',?)");
  const add = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
    VALUES (?,?,?,'2026-01-15T10:00:00Z',?,?,'recorded',?)`);
  for (let index = 2; index <= 9; index++) {
    const month = `2026-0${index}`, id = index + 100;
    put.run(id, trainer.id, month + '-01T10:00:00Z');
    add.run(id, `fixture:plan:${id}`, 'يرجى إرسال تقرير الحضور', trainer.id, 'request', id);
    add.run(id + 100, `fixture:kpi:${id}`, `تقييم جودة الشرح للأسبوع ٢ شهر ${month}: ٨٠٪`, trainer.id, 'note', null);
  }
  for (const [index, person] of directory.entries()) person.google_sheets = { '2026-01': `fixture-budget-${index}` };
  db.prepare("INSERT INTO settings(key,value) VALUES('google_sheets_throttle','broken')").run();
  for (const [index, input] of ['/sync', `/sync id ${trainer.id}`, '/sync 2026-02',
    `/sync 2026-02 id ${trainer.id}`].entries()) {
    const message = { message_id: 94 + index, text: input, chat: { id: 7, type: 'private' } };
    const pages = [];
    await sendSyncReport(db, directory, message, parseSyncRequest(message), async reply => { pages.push(reply); }, () => now);
    assert.ok(pages.length <= 2 && pages.every(page => page.length <= 4096), `${input}: each page fits Telegram`);
    const text = pages.map(page => page.replace(/^تقرير \/sync · الصفحة [^\n]+\n\n/u, '')).join('');
    assert.match(text, /أُوقف الرفع التلقائي/u);
    assert.match(text, /محاولات تذكير بلا تأكيد وصول/u);
    assert.match(text, /تكليفات محفوظة بلا ملف خطة للشهر/u);
    assert.match(text, /مدخلات تقييم بلا ملف شهر مرتبط/u);
    assert.doesNotMatch(text, /fixture-budget|عنوان خاص للمتابعة|[\uD800-\uDFFF]/u);
    if (index < 2) {
      assert.match(text, /و4 فترات أخرى/u);
      assert.match(text, /الملفات: \d+/u);
      if (index === 1) {
        assert.equal((text.match(/^• 2026-02: 1(?: · \/(?:planmissing|sync) 2026-02 id [\w-]+)?$/gmu) ?? []).length, 2, 'both gap sections keep the earliest month');
        assert.match(text, /آخر حالة مسجّلة لمزامنة Google Sheets \(بتوقيت القدس\) · مدرب 0/u);
      }
    } else {
      assert.match(text, /لا توجد ملفات Google Sheets مرتبطة لشهر 2026-02/u);
      if (index === 3) assert.ok(text.includes('عرض بطاقات التقييم المطابقة: /kpimissing 2026-02 id ' + trainer.id));
      else assert.doesNotMatch(text,/\/kpimissing/u);
    }
  }
});

test('stacked service and workbook warnings paginate /sync without dropping warnings or repeating confirmed pages', async t => {
  const { db, directory, now } = stackedSyncFixture(t);
  const trainer = directory[0];
  const put = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,?,'عنوان خاص للمتابعة',?)");
  const add = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
    VALUES (?,?,?,'2026-01-15T10:00:00Z',?,?,'recorded',?)`);
  for (let index = 2; index <= 9; index++) {
    const month = `2026-0${index}`, id = index + 100;
    put.run(id, trainer.id, month + '-01T10:00:00Z');
    add.run(id, `fixture:plan:${id}`, 'يرجى إرسال تقرير الحضور', trainer.id, 'request', id);
    add.run(id + 100, `fixture:kpi:${id}`, `تقييم جودة الشرح للأسبوع ٢ شهر ${month}: ٨٠٪`, trainer.id, 'note', null);
  }
  for (const [index, person] of directory.entries()) person.google_sheets = { '2026-01': `fixture-budget-${index}` };
  db.prepare("INSERT INTO settings(key,value) VALUES('google_sheets_throttle','broken')").run();
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  save.run('export_onedrive_destination', JSON.stringify({ driveId: 'synthetic-private-B', folderId: 'folder' }));
  save.run('export_onedrive_last_destination', JSON.stringify({ driveId: 'synthetic-private-A', folderId: 'folder' }));
  db.exec("DELETE FROM settings WHERE key='export_last_success'");
  save.run('google_sheets_status:fixture-budget-0', JSON.stringify({ issue: { code: 'plan_trainer_name' } }));
  const make = (message_id, text = '/sync') => ({ message_id, text, chat: { id: 7, type: 'private' } });
  const report = (id, send, text) => sendSyncReport(db, directory, make(id, text), parseSyncRequest(make(id, text)), send,
    () => now, { oneDriveExpected: null });
  const before = db.prepare("SELECT key,value FROM settings WHERE key NOT GLOB 'sync_report:*' ORDER BY key").all();
  const pages = [];
  await report(17001, async text => { pages.push(text); });
  assert.equal(pages.length, 2, 'mandatory warnings exceed a single Telegram message');
  for (const [index, text] of pages.entries()) {
    assert.ok(text.length <= 4096);
    assert.match(text, new RegExp('^تقرير /sync · الصفحة ' + (index + 1) + ' من 2'));
    assert.doesNotMatch(text, /synthetic-private|fixture-budget|عنوان خاص للمتابعة|[\uD800-\uDFFF]/u);
  }
  const combined = pages.map(text => text.replace(/^تقرير \/sync · الصفحة [^\n]+\n\n/u, '')).join('');
  assert.ok(combined.length > 4096);
  for (const warning of [/تتعارض مع وجهة آخر رفع/u, /إعداد وجهة OneDrive المتوقّعة غير مكتمل/u,
    /محاولات تذكير بلا تأكيد وصول/u, /تكليفات محفوظة بلا ملف خطة للشهر/u, /مدخلات تقييم بلا ملف شهر مرتبط/u]) {
    assert.match(combined, warning);
  }
  // The previous one-message cap hid all 14 workbook rows, even the
  // single problem, and provided no usable command for the next workbook.
  assert.match(combined, /الملفات: 14 · بها مشكلة: 1/u);
  assert.match(combined, /^• مدرب 0[^\n]+ · 2026-01: اسم المدرب في B2/mu);
  assert.match(combined, /^\/sync 2026-01 id trainer-fixture-00000$/mu);
  assert.match(combined, /و13 ملفات أخرى/u);
  assert.match(combined, /لعرض حالة أول ملف لم يظهر:\n\/sync 2026-01 id trainer-fixture-00001/u);
  const focused = [];
  await report(17005, async text => focused.push(text), '/sync 2026-01 id trainer-fixture-00000');
  assert.ok(focused.every(text => text.length <= 4096));
  assert.match(focused.join('\n'), /الملفات: 1 · بها مشكلة: 1/u);
  assert.match(focused.join('\n'), /^• مدرب 0[^\n]+ · 2026-01: اسم المدرب في B2/mu);
  assert.doesNotMatch(focused.join('\n'), /ملفات أخرى|fixture-budget/u);
  await report(17001, async () => assert.fail('confirmed pages must not repeat'));
  const get = id => db.prepare('SELECT value FROM settings WHERE key=?').get('sync_report:7:' + id)?.value;
  assert.equal(get(17001), '1');
  for (const [id, uncertain] of [[17002,false],[17003,true]]) {
    let attempts = 0;
    const { TelegramSendUnconfirmedError } = require('../src/provider-errors');
    await assert.rejects(report(id, async () => {
      if (++attempts === 2) throw uncertain ? new TelegramSendUnconfirmedError('fixture') : new ProviderRequestError('Telegram sendMessage', 403);
    }));
    assert.equal(attempts, 2);
    assert.equal(get(id), 'unconfirmed');
    await report(id, async () => assert.fail('a previous confirmed page must not repeat'));
  }
  let firstAttempt = 0;
  await assert.rejects(report(17004, async () => { firstAttempt++; throw new ProviderRequestError('Telegram sendMessage', 403); }));
  assert.equal(firstAttempt, 1);
  assert.equal(get(17004), undefined);
  await report(17004, async () => {});
  assert.equal(get(17004), '1');
  const after = db.prepare("SELECT key,value FROM settings WHERE key NOT GLOB 'sync_report:*' ORDER BY key").all();
  assert.deepEqual(after, before);
});

test('long global sync keeps a complete review command for every displayed missing month', async t => {
  const { db, directory, now } = stackedSyncFixture(t);
  const { parsePlanMissingRequest, sendPlanMissingReport } = require('../src/plan-missing-report');
  // Two same-named trainers: each visible period must be actionable by ID.
  directory[1].name = directory[0].name;
  const put = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,?,'private title',?)");
  const add = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
    VALUES (?,?,?,'2026-01-15T10:00:00Z',?,?,'recorded',?)`);
  for (let index = 2; index <= 9; index++) {
    const month = '2026-0' + index, id = index + 100, trainer = directory[index % 2];
    put.run(id, trainer.id, month + '-01T10:00:00Z');
    add.run(id, 'fixture:plan:' + id, 'يرجى إرسال تقرير الحضور', trainer.id, 'request', id);
    add.run(id + 100, 'fixture:kpi:' + id, `تقييم جودة الشرح للأسبوع ٢ شهر ${month}: ٨٠٪`, trainer.id, 'note', null);
  }
  for (const [index, person] of directory.entries()) person.google_sheets = { '2026-01': 'fixture-budget-' + index };
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  save.run('export_onedrive_destination', JSON.stringify({ driveId: 'synthetic-private-B', folderId: 'folder' }));
  save.run('export_onedrive_last_destination', JSON.stringify({ driveId: 'synthetic-private-A', folderId: 'folder' }));
  db.exec("DELETE FROM settings WHERE key='export_last_success'");
  save.run('google_sheets_throttle', 'broken');
  const snapshot = () => [
    db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare('SELECT * FROM messages ORDER BY id').all(),
    db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'sync_report:*' AND key NOT GLOB 'plan_missing_report:*' ORDER BY key").all(),
  ];
  const before = snapshot();
  const message = (message_id, text) => ({ message_id, text, chat: { id: 7, type: 'private' } });
  const global = message(17006, '/sync'), pages = [];
  const report = (m, send) => sendSyncReport(db, directory, m, parseSyncRequest(m), send, () => now, { oneDriveExpected: null });
  await report(global, async text => pages.push(text));
  assert.equal(pages.length, 2);
  assert.ok(pages.every(page => page.length <= 4096 && page.isWellFormed()));
  const text = pages.map(page => page.replace(/^تقرير \/sync · الصفحة [^\n]+\n\n/u, '')).join('');
  const [planGaps, kpiGaps] = text.split('تكليفات محفوظة بلا ملف خطة للشهر')[1].split('مدخلات تقييم بلا ملف شهر مرتبط');
  const kpiSection = kpiGaps.split('آخر حالة مسجّلة')[0];
  const expected = Array.from({ length: 4 }, (_, i) => {
    const index = i + 2;
    return '2026-0' + index + ' id ' + directory[index % 2].id;
  });
  assert.deepEqual([...planGaps.matchAll(/\/planmissing (\d{4}-\d{2} id [\w-]+)$/gmu)].map(m => m[1]), expected);
  assert.deepEqual([...kpiSection.matchAll(/\/sync (\d{4}-\d{2} id [\w-]+)$/gmu)].map(m => m[1]), expected);
  assert.equal((text.match(/و4 فترات أخرى/gu) ?? []).length, 2);
  assert.doesNotMatch(text, /private title|٨٠٪|fixture-budget|synthetic-private/u);
  await report(global, async () => assert.fail('old status command must not replay'));

  const plan = message(17007, '/planmissing ' + expected[0]), planReplies = [];
  await sendPlanMissingReport(db, directory, plan, parsePlanMissingRequest(plan), async text => planReplies.push(text));
  assert.equal(planReplies.length, 1);
  assert.match(planReplies[0], /\/planpreview 102/u);
  assert.doesNotMatch(planReplies[0], /\/planpreview 103/u);
  const kpi = message(17008, '/sync ' + expected[1]), kpiReplies = [];
  await report(kpi, async text => kpiReplies.push(text));
  const scoped = kpiReplies.join('\n');
  assert.match(scoped, /\/kpimissing 2026-03 id trainer-fixture-00001/u);
  assert.doesNotMatch(scoped, /\/kpimissing 2026-02/u);
  assert.deepEqual(snapshot(), before);
});

test('long exact-month sync retains both missing-workbook review commands alongside active holds', async t => {
  const { db, directory, now } = stackedSyncFixture(t);
  const { parseKpiMissingRequest, sendKpiMissingReport, parsePlanMissingRequest, sendPlanMissingReport } = require('../src/plan-missing-report');
  const trainer = directory[0];
  trainer.google_sheets = { '2026-01': 'fixture-scope' };
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  save.run('export_onedrive_destination', JSON.stringify({ driveId: 'synthetic-private-B', folderId: 'folder' }));
  save.run('export_onedrive_last_destination', JSON.stringify({ driveId: 'synthetic-private-A', folderId: 'folder' }));
  db.exec("DELETE FROM settings WHERE key='export_last_success'");
  db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (100,?,'private title','2026-02-15T10:00:00Z')").run(trainer.id);
  const add = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,draft)
    VALUES (?,?,?,'invalid',?,?,'recorded',?,?)`);
  add.run(100,'fixture-plan','يرجى إرسال التقرير',trainer.id,'request',100,null);
  for (let id = 101; id <= 108; id++) {
    add.run(id, 'fixture-kpi-' + id, 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-٠٢: ٨٠٪', trainer.id, 'note', null,
      id === 108 ? '{}' : null);
    if (id <= 105) save.run(kpiHoldKey(id), JSON.stringify({ held: true, binding: kpiHoldContext(db, id).binding, version: 'a'.repeat(16) }));
  }
  const snapshot = () => [
    db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare('SELECT * FROM messages ORDER BY id').all(),
    db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'sync_report:*' AND key NOT GLOB 'plan_missing_report:*' AND key NOT GLOB 'kpi_missing_report:*' ORDER BY key").all(),
  ];
  const before = snapshot();
  const message = (message_id, text) => ({ message_id, text, chat: { id: 7, type: 'private' } });
  const scoped = message(17010, '/sync 2026-02 id ' + trainer.id);
  const pages = [];
  const report = send => sendSyncReport(db, directory, scoped, parseSyncRequest(scoped), send, () => now, { oneDriveExpected: null });
  await report(async text => pages.push(text));
  assert.equal(pages.length, 2);
  assert.ok(pages.every(page => page.length <= 4096 && page.isWellFormed()));
  const text = pages.map(page => page.replace(/^تقرير \/sync · الصفحة [^\n]+\n\n/u, '')).join('');
  assert.match(text, /تكليفات محفوظة بلا ملف خطة للشهر/u);
  assert.match(text, /مدخلات تقييم بلا ملف شهر مرتبط/u);
  assert.match(text, /استثناءات تقييم فعّالة: 5/u);
  assert.match(text, /لا توجد ملفات Google Sheets مرتبطة لشهر 2026-02/u);
  const plan = text.match(/\/planmissing 2026-02 id [\w-]+/u)?.[0];
  const kpi = text.match(/\/kpimissing 2026-02 id [\w-]+/u)?.[0];
  assert.equal(plan, '/planmissing 2026-02 id ' + trainer.id);
  assert.equal(kpi, '/kpimissing 2026-02 id ' + trainer.id);
  assert.doesNotMatch(text, /private title|٨٠٪|fixture-scope|synthetic-private/u);
  await report(async () => assert.fail('old status request must not replay'));
  const planRequest = message(17011, plan), kpiRequest = message(17012, kpi);
  const result = [];
  await sendPlanMissingReport(db, directory, planRequest, parsePlanMissingRequest(planRequest), async text => result.push(text));
  await sendKpiMissingReport(db, directory, kpiRequest, parseKpiMissingRequest(kpiRequest), async text => result.push(text));
  assert.equal(result.length, 2);
  assert.match(result[0], /\/planpreview 100/u);
  assert.match(result[1], /\/kpicard 106/u);
  assert.match(result[1], /\/kpicard 107/u);
  assert.match(result[1], /\/correction 108/u);
  assert.doesNotMatch(result[1], /\/kpicard 10[1-5]\b|٨٠٪|private title|fixture-scope|synthetic-private/u);
  assert.ok(result.every(page => page.length <= 4096));
  assert.deepEqual(snapshot(), before);
});

test('scoped sync warns about unknown date blockers before linking a new month', async t => {
  const db = openDb(); t.after(() => db.close());
  const { parsePlanDatesRequest, sendPlanDatesReport, parseKpiUnplacedRequest, sendKpiUnplacedReport } = require('../src/plan-missing-report');
  const trainers = [
    { id: 'a', name: 'Synthetic A', google_sheets: { '2026-01': 'fixture-january-a' } },
    { id: 'b', name: 'Synthetic B', google_sheets: { '2026-01': 'fixture-january-b' } },
    { id: 'c', name: 'Synthetic C' },
  ];
  loadTrainers(db, trainers);
  const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,?,'private title',?)");
  const note = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
    VALUES (?,?,?,'invalid',?,?,'recorded',?)`);
  for (const [id, trainer] of [[100,'a'],[200,'b'],[300,'c']]) {
    task.run(id, trainer, 'invalid');
    note.run(id, 'fixture-plan-' + id, 'private request', trainer, 'request', id);
    note.run(id + 1, 'fixture-kpi-' + id, 'تقييم جودة الشرح للأسبوع ٢: ٨٠٪', trainer, 'note', null);
  }
  // A distinct explicit February gap must remain independently reviewable.
  task.run(104, 'a', '2026-02-15T10:00:00Z');
  note.run(104, 'fixture-known-plan', 'private request', 'a', 'request', 104);
  note.run(105, 'fixture-known-kpi', 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-٠٢: ٨٠٪', 'a', 'note', null);
  const snapshot = () => [db.prepare('SELECT * FROM tasks ORDER BY id').all(),
    db.prepare('SELECT * FROM messages ORDER BY id').all(),
    db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'sync_report:*' AND key NOT GLOB 'plan_dates_report:*' AND key NOT GLOB 'kpi_unplaced_report:*' ORDER BY key").all()];
  const before = snapshot(), now = () => Date.parse('2026-01-15T16:30:00Z');
  const message = (message_id, text) => ({ message_id, text, chat: { id: 7, type: 'private' } });
  const report = async (id, input) => {
    const m = message(id, input), pages = [];
    await sendSyncReport(db, trainers, m, parseSyncRequest(m), async text => pages.push(text), now);
    assert.ok(pages.every(page => page.length <= 4096));
    const text = pages.join('\n');
    assert.doesNotMatch(text, /private title|private request|٨٠٪|fixture-january|Synthetic B|id b\b/u);
    return text;
  };
  const fresh = await report(17030, '/sync 2026-02 id a');
  assert.match(fresh, /لا توجد ملفات Google Sheets مرتبطة لشهر 2026-02/u);
  assert.match(fresh, /مراجعة قبل ربط ملف الشهر: هذه الحالات تخصّ كل أشهر المدرّب؛ لا تُنسب إلى الشهر المحدّد/u);
  assert.match(fresh, /تكليفات محفوظة لا يمكن تحديد شهر خطتها حاليًا: 1/u);
  assert.match(fresh, /تقييمات محفوظة لم يُحدَّد شهرها حاليًا: 1/u);
  assert.match(fresh, /\/planmissing 2026-02 id a/u);
  assert.match(fresh, /\/kpimissing 2026-02 id a/u);
  assert.doesNotMatch(fresh, /آخر نجاح مؤكّد|الملفات: 1|توقيت تسليمها غير محسوم/u);
  for (const [id, input] of [[17031,'/sync 2026-01 id a'],[17032,'/sync id a']]) {
    const scoped = await report(id, input);
    assert.match(scoped, /تكليفات محفوظة لا يمكن تحديد شهر خطتها حاليًا: 1/u);
    assert.match(scoped, /تقييمات محفوظة لم يُحدَّد شهرها حاليًا: 1/u);
    assert.doesNotMatch(scoped, /مراجعة قبل ربط ملف الشهر/u);
  }
  const unmapped = await report(17033, '/sync 2026-02 id c');
  assert.doesNotMatch(unmapped, /مراجعة قبل ربط ملف الشهر|\/plandates|\/kpiunplaced/u);
  assert.equal(await report(17030, '/sync 2026-02 id a'), '', 'old command is not sent again');
  const plan = message(17034, fresh.match(/\/plandates id a/u)?.[0]);
  const kpi = message(17035, fresh.match(/\/kpiunplaced id a/u)?.[0]);
  const results = [];
  await sendPlanDatesReport(db, trainers, plan, parsePlanDatesRequest(plan), async text => results.push(text));
  await sendKpiUnplacedReport(db, trainers, kpi, parseKpiUnplacedRequest(kpi), async text => results.push(text));
  assert.equal(results.length, 2);
  assert.match(results[0], /\/planpreview 100/u);
  assert.match(results[1], /\/kpicard 101/u);
  assert.doesNotMatch(results.join('\n'), /\/(?:planpreview|kpicard) (?:10[45]|20[01]|30[01])\b|private request|٨٠٪/u);
  assert.deepEqual(snapshot(), before);
});

test('long scoped sync retains all local date blockers and their review commands', async t => {
  const { db, directory, now } = stackedSyncFixture(t);
  const { createHash } = require('node:crypto');
  const { planDateStats, unplacedKpiPage, completionTimingUncertaintyCount } = require('../src/trainer-sheet-data');
  const trainer = directory[0];
  trainer.google_sheets = Object.fromEntries(Array.from({ length: 12 }, (_, i) =>
    ['2026-' + String(i + 1).padStart(2, '0'), 'fixture-scope-' + i]));
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  save.run('export_onedrive_destination', JSON.stringify({ driveId: 'synthetic-private-B', folderId: 'folder' }));
  save.run('export_onedrive_last_destination', JSON.stringify({ driveId: 'synthetic-private-A', folderId: 'folder' }));
  db.exec("DELETE FROM settings WHERE key='export_last_success'");
  save.run('google_sheets_throttle', 'broken');
  const mapping = createHash('sha256').update(JSON.stringify([trainer.id, trainer.name, '2026-01'])).digest('hex');
  save.run('google_sheets_status:fixture-scope-0', JSON.stringify({
    mapping, issue: { code: 'plan_trainer_name' },
    unreadableScoreObservation: true, unreadablePlanObservation: true,
    protectedPlanDeadlines: { count: 20, cells: ['C123','C124','C125'] },
    stalePlanDeadlines: { count: 20, cells: ['C223','C224','C225'] },
    protectedScores: ['D8','D9','D10','D11','D12','D13'].map((cell, i) =>
      ({ week: i % 3 + 1, cell, ...(i > 2 ? { staleMalformed: true } : {}) })),
  }));
  save.run('google_sheets:fixture-scope-0', 'pending');
  save.run('google_sheets_file_throttle:fixture-scope-0', 'broken');
  db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (100,?,'private title','invalid')").run(trainer.id);
  db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reply_id) VALUES (102,?,'private title','2026-01-15T10:00:00Z','done',103)").run(trainer.id);
  const msg = db.prepare(`INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id,outcome)
    VALUES (?,?,?,'invalid',?,?,?,?,?)`);
  msg.run(100,'fixture-plan','يرجى إرسال التقرير',trainer.id,'request','recorded',100,null);
  msg.run(101,'fixture-kpi','تقييم جودة الشرح للأسبوع ٢: ٨٠٪',trainer.id,'note','recorded',null,null);
  msg.run(102,'fixture-timing','private request',trainer.id,'request','recorded',102,null);
  msg.run(103,'fixture-delivery','private reply',trainer.id,'reply','confirmed',102,'done');
  assert.equal(planDateStats(db, trainer.id).count, 1);
  assert.equal(unplacedKpiPage(db, trainer.id, 0, 0).stats.count, 1);
  assert.equal(completionTimingUncertaintyCount(db, trainer.id, ['2026-01']), 1);
  const snapshot = () => [
    db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare('SELECT * FROM messages ORDER BY id').all(),
    db.prepare("SELECT * FROM settings WHERE key NOT GLOB 'sync_report:*' ORDER BY key").all(),
  ];
  const before = snapshot();
  for (const [id, filter] of [[17020, '2026-01 '], [17021, '']]) {
    const message = { message_id: id, text: `/sync ${filter}id ${trainer.id}`, chat: { id: 7, type: 'private' } };
    const pages = [];
    const report = send => sendSyncReport(db, directory, message, parseSyncRequest(message), send, () => now, { oneDriveExpected: null });
    await report(async text => pages.push(text));
    assert.equal(pages.length, 2);
    assert.ok(pages.every(page => page.length <= 4096 && page.isWellFormed()));
    const text = pages.map(page => page.replace(/^تقرير \/sync · الصفحة [^\n]+\n\n/u, '')).join('');
    assert.match(text, /اسم المدرب في B2/u);
    assert.match(text, /تكليفات محفوظة لا يمكن تحديد شهر خطتها حاليًا: 1/u);
    assert.ok(text.includes('/plandates id ' + trainer.id));
    assert.match(text, /تقييمات محفوظة لم يُحدَّد شهرها حاليًا: 1/u);
    assert.ok(text.includes('/kpiunplaced id ' + trainer.id));
    assert.match(text, /تكليفات مكتملة توقيت تسليمها غير محسوم محليًا: 1/u);
    assert.ok(text.includes(`/plantiming ${filter}id ${trainer.id}`));
    if (filter) assert.doesNotMatch(text, /ملفات أخرى/u);
    else assert.match(text, /لعرض حالة أول ملف لم يظهر:/u);
    assert.doesNotMatch(text, /private title|private request|private reply|٨٠٪|fixture-scope|synthetic-private/u);
    await report(async () => assert.fail('old report must not repeat'));
  }
  assert.deepEqual(snapshot(), before);
});

test('sync pagination preserves long Unicode text and command lines without cutting a surrogate pair', () => {
  const { syncReplyPages } = require('../src/sync-report');
  const simple = 'الحالة'; // Ordinary report remains unchanged.
  assert.deepEqual(syncReplyPages(simple), [simple]);
  const raw = 'أ'.repeat(4050) + '🌟' + 'أ'.repeat(120) + '\n/sync 2026-01 id a\n' + 'ب'.repeat(7000);
  const pages = syncReplyPages(raw);
  assert.ok(pages.length > 2 && pages.every(page => page.length <= 4096));
  const reconstructed = pages.map(page => page.replace(/^تقرير \/sync · الصفحة [^\n]+\n\n/u, '')).join('');
  assert.equal(reconstructed, raw);
  assert.ok(pages.some(page => page.includes('/sync 2026-01 id a')));
  assert.ok(pages.every(page => !/[\uD800-\uDFFF]/u.test(page)));
});


test('a trainer with several monthly files needs one local read per record type', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'trainer', name: 'مدرب تجريبي', google_sheets: { '2025-12': 'fake-december', '2026-01': 'fake-january' } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages (message_key, original_text, received_at, original_at, trainer_id, type, review) VALUES
    ('first','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','2026-01-02T10:00:00.000Z','2025-12-15T10:00:00.000Z','trainer','note','recorded'),
    ('second','تقييم جودة الشرح للأسبوع ٢: ٦٠٪','2026-01-02T10:01:00.000Z','2025-12-31T22:15:00.000Z','trainer','note','recorded');`);
  const books = new Map([['fake-december', fakeWorkbook(trainer.name, 12, 2025)], ['fake-january', fakeWorkbook(trainer.name, 1, 2026)]]);
  const reads = { tasks: 0, notes: 0 };
  const counted = {
    exec(sql) { db.exec(sql); },
    prepare(sql) {
      if (sql.includes('AS requested_at')) reads.tasks++;
      if (sql.includes('AS sent_at')) reads.notes++;
      return db.prepare(sql);
    },
  };
  const writes = [];
  await syncTrainerSheets(counted, sheetTargets([trainer]), {
    async read(id) { return structuredClone(books.get(id).workbook); },
    async write(id, changes) { writes.push(id); applyCellChanges(books.get(id).workbook, changes); },
  }, new Date('2026-01-02T10:15:00.000Z'));
  assert.deepEqual(reads, { tasks: 1, notes: 1 });
  assert.deepEqual(writes, ['fake-december', 'fake-january']);
  assert.deepEqual(writes.map(id => books.get(id).weeks[1].data[0].rowData[7].values[3].userEnteredValue),
    [{ numberValue: 0.8 }, { numberValue: 0.6 }]);
});

test('full plan sections get new rows without overwriting manual entries or dropping dropdowns', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'trainer', name: 'مدرب تجريبي', google_sheets: { '2025-12': 'fake-plan-01' } };
  loadTrainers(db, [trainer]);
  const tasks = [
    [1, 'ملخص الحضور للأسبوع الأول', '2025-12-03T10:00:00.000Z'],
    [2, 'ملخص التدريب للأسبوع الثاني', '2025-12-10T10:00:00.000Z'],
  ];
  for (const [id, title, time] of tasks) {
    db.prepare(`INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review)
      VALUES(?,?,?,?,'trainer','request','recorded')`).run(id, `test:${id}`, time, title);
    db.prepare("INSERT INTO tasks(id,trainer_id,title) VALUES(?,'trainer',?)").run(id, title);
  }
  const { workbook } = fakeWorkbook(trainer.name, 12, 2025);
  const plan = workbook.sheets[0].data[0].rowData;
  const choices = value => ({ condition: { type: 'ONE_OF_LIST', values: [{ userEnteredValue: value }] }, strict: true });
  const typeRule = choices('ملخصات');
  const statusRule = choices('لم يبدأ');
  const manualRows = [5, 6, 7, 11, 12, 13].map(index => {
    const entry = row({ ...cell('مهمة يدوية'), dataValidation: typeRule }, cell(`مدخل يدوي ${index}`),
      {}, { dataValidation: statusRule });
    plan[index] = entry;
    return structuredClone(entry);
  });
  const inserted = [];
  const formats = [];
  const api = {
    async read() { return structuredClone(workbook); },
    async write(id, requests) {
      assert.equal(id, 'fake-plan-01');
      for (const request of requests) {
        if (request.insertDimension) {
          const { startIndex, endIndex } = request.insertDimension.range;
          assert.equal(endIndex - startIndex, 1);
          inserted.push(startIndex);
          plan.splice(startIndex, 0, row({}, {}, {}, {}, {}));
        } else if (request.copyPaste) {
          assert.equal(request.copyPaste.pasteType, 'PASTE_FORMAT');
          formats.push(request.copyPaste.destination.startRowIndex);
        } else if (request.setDataValidation) {
          const { range, rule } = request.setDataValidation;
          plan[range.startRowIndex].values[range.startColumnIndex].dataValidation = rule;
        } else {
          assert.ok(request.updateCells);
          const { start, rows } = request.updateCells;
          assert.equal(start.sheetId, 0);
          Object.assign(plan[start.rowIndex].values[start.columnIndex], rows[0].values[0]);
        }
      }
    },
  };
  await syncTrainerSheets(db, sheetTargets([trainer]), api, new Date('2025-12-01T10:00:00.000Z'));
  assert.deepEqual(inserted, [13, 7], 'the lower section is expanded first');
  assert.deepEqual(formats, inserted);
  const at = index => plan[index].values.map(entry => entry.userEnteredValue?.stringValue);
  assert.deepEqual(at(7).slice(0, 4), ['ملخصات', tasks[0][1], undefined, 'لم يبدأ']);
  assert.deepEqual(at(14).slice(0, 4), ['ملخصات', tasks[1][1], undefined, 'لم يبدأ']);
  for (const index of [7, 14]) {
    assert.deepEqual(plan[index].values[0].dataValidation, typeRule);
    assert.deepEqual(plan[index].values[3].dataValidation, statusRule);
  }
  assert.deepEqual(plan.filter(entry => entry.values[1]?.userEnteredValue?.stringValue?.startsWith('مدخل يدوي')), manualRows);
});

test('cancelling a deadline draft keeps the written plan week but saving a new month invalidates its confirmation', async t => {
  const db = openDb();
  t.after(() => db.close());
  const { parsePlanWeekCommand } = require('../src/plan-week-input');
  const { sendPlanWeekReply } = require('../src/plan-week-command');
  const { planPlacementPreview } = require('../src/trainer-sheet-data');
  const trainer = { id: 'a', name: 'مدرّب تجريبي', telegram_id: 42,
    google_sheets: { '2025-12': 'fixture-december-file', '2026-01': 'fixture-january-file' } };
  loadTrainers(db, [trainer]);
  const now = new Date('2025-12-28T10:00:00Z');
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  let card;
  const api = { async card(_id, value) { card = value; return 300; }, async answer() {} };
  const config = { coordinatorId: 7, chatId: 7 };
  const update = event => handleUpdate(db, event, config, api, now);
  const date = now.getTime() / 1000;
  await update({ message: { chat, from, date, message_id: 1,
    text: 'يرجى إرسال تقرير الحضور من الأسبوع ٢ إلى الأسبوع ٣ بتاريخ 2025-12-30 الساعة ١٧:٠٠',
    forward_origin: { type: 'user', date, sender_user: { id: 42 } } } });
  const press = async text => {
    const button = card.reply_markup.inline_keyboard.flat().find(option => option.text === text);
    assert.ok(button, text);
    await update({ callback_query: { id: 'fixture', data: button.callback_data, from, message: { chat, message_id: 300 } } });
  };
  const task = () => db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get();
  const decision = () => db.prepare("SELECT value FROM settings WHERE key='sheets_plan_week:v1:1'").get()?.value;
  let id = 180;
  const command = async text => {
    const message = { message_id: id++, text, chat, from };
    let response;
    await sendPlanWeekReply(db, [trainer], message, parsePlanWeekCommand(message), async value => { response = value; });
    assert.doesNotMatch(response, /fixture-december-file|fixture-january-file|تقرير الحضور/u);
    return response;
  };
  const confirm = text => /للتأكيد أرسل: (\/planweek [^\n]+)/u.exec(text)?.[1];
  await press('تعديل الموعد');
  await press('2026-01-01');
  const draft = task();
  assert.equal(draft.due_at, '2025-12-30T15:00:00.000Z');
  assert.equal(JSON.parse(draft.due_draft).day, '2026-01-01');
  const preview = await command('/planweek 1 3');
  assert.match(preview, /اختيار الأسبوع 3[^\n]+2025-12/u);
  assert.match(preview, /تعديل الموعد لم يُحفظ بعد؛ هذا الاختيار يخصّ شهر الخطة المحفوظ حاليًا/u);
  assert.doesNotMatch(preview, /2026-01/u);
  const savedDecember = await command(confirm(preview));
  assert.match(savedDecember, /حُفظ الأسبوع 3[^\n]+2025-12/u);
  assert.match(savedDecember, /^\/sync 2025-12 id a$/mu);
  assert.doesNotMatch(savedDecember, /\/sync 2026-01/u);
  const december = decision();
  assert.equal(JSON.parse(december).week, 3);
  assert.deepEqual(task(), draft);

  const { workbook: decBook } = fakeWorkbook(trainer.name, 12, 2025);
  const { workbook: janBook } = fakeWorkbook(trainer.name, 1, 2026);
  const books = new Map([['fixture-december-file', decBook], ['fixture-january-file', janBook]]);
  const reads = [], writes = [];
  const sheets = {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), sheets, now, () => now.getTime(),
    { recheckProtectedCells: true });
  await sync();
  assert.deepEqual(writes, ['fixture-december-file']);
  const decRows = decBook.sheets[0].data[0].rowData;
  assert.equal(decRows[17].values[2].userEnteredValue.stringValue, '2025-12-30 17:00');
  decRows[17].values[5] = { note: 'ملاحظة يدوية على خطة ديسمبر' };
  decRows[17].values[6] = { userEnteredValue: { formulaValue: '=2+2' } };
  janBook.sheets[0].data[0].rowData[5] = row({}, cell('تقرير الحضور'), {}, {}, { note: 'صف يناير اليدوي' });
  const written = structuredClone([decBook, janBook]);

  await press('إلغاء تعديل الموعد');
  assert.deepEqual({ ...task() }, { ...draft, due_draft: null });
  assert.equal(decision(), december);
  const cancelled = await command('/planweek 1 4');
  assert.match(cancelled, /اختيار الأسبوع 4[^\n]+2025-12/u);
  assert.doesNotMatch(cancelled, /تعديل الموعد لم يُحفظ بعد|2026-01/u);
  await sync();
  assert.deepEqual(reads, ['fixture-december-file'], 'cancelling a draft does not read the provisional month');
  assert.deepEqual(writes, ['fixture-december-file'], 'cancelling a draft does not rewrite the saved month');
  assert.deepEqual([decBook, janBook], written, 'both written plans and manual cells stay intact');

  await press('تعديل الموعد');
  await press('2026-01-01');
  const oldConfirmation = confirm(await command('/planweek 1 4'));
  assert.ok(oldConfirmation);
  await update({ message: { chat, from, message_id: 2, date, text: '٠٠:١٥', reply_to_message: { message_id: 300 } } });
  const saved = task();
  assert.deepEqual({ ...saved }, { due_at: '2025-12-31T22:15:00.000Z', due_draft: null, last_reminder_for: null });
  assert.match(await command(oldConfirmation), /لم يُحفظ الاختيار/u);
  assert.equal(decision(), december);
  const placement = () => planPlacementPreview(db, sheetTargets([trainer]), 1);
  const move = async (message_id, text) => {
    await press('تعديل الموعد');
    await update({ message: { chat, from, message_id, date, text, reply_to_message: { message_id: 300 } } });
  };
  assert.equal(placement().month, '2026-01');
  assert.equal(placement().week, null, 'the December choice never applies to January');

  await move(3, '٢٠٢٥-١٢-٣٠ ١٧:٠٠');
  assert.deepEqual({ ...task() }, { ...draft, due_draft: null });
  assert.equal(placement().month, '2025-12');
  assert.equal(placement().week, 3, 'returning to the same file restores the already confirmed December choice');
  assert.equal(placement().source, 'saved');
  assert.match(await command(oldConfirmation), /لم يُحفظ الاختيار/u);
  assert.equal(decision(), december);
  await sync();
  assert.deepEqual(writes, ['fixture-december-file']);
  assert.deepEqual([decBook, janBook], written);

  await move(4, '٢٠٢٦-٠١-٠١ ٠٠:١٥');
  assert.deepEqual(task(), saved);
  const janRows = janBook.sheets[0].data[0].rowData;
  const janManual = structuredClone(janRows[5]);
  const decManual = structuredClone(decRows[17].values.slice(5));
  const owned = rows => rows.filter(row => row.values?.some(value => value?.note?.includes('|plan:1|')));
  const dates = rows => owned(rows).map(row => row.values[2].userEnteredValue.stringValue);
  const cleanWrites = writes.length;
  await assert.rejects(sync(), /\(2026-01\): Conflicting plan weeks for task #1/u);
  assert.deepEqual(writes.slice(cleanWrites), ['fixture-december-file']);
  assert.deepEqual(dates(decRows), [], 'the old bot-owned assignment is removed even while January needs review');
  assert.deepEqual(janBook, written[1], 'the destination is untouched until its week is chosen');
  assert.deepEqual(decRows[17].values.slice(5), decManual);

  const januaryPreview = await command('/planweek 1 1');
  assert.match(januaryPreview, /اختيار الأسبوع 1[^\n]+2026-01/u);
  assert.doesNotMatch(januaryPreview, /تعديل الموعد لم يُحفظ بعد/u);
  assert.match(await command(confirm(januaryPreview)), /حُفظ الأسبوع 1[^\n]+2026-01/u);
  const january = JSON.parse(decision());
  assert.equal(january.week, 1);
  assert.notEqual(january.binding, JSON.parse(december).binding);
  assert.deepEqual(task(), saved);

  await sync();
  assert.deepEqual(writes.slice(cleanWrites), ['fixture-december-file', 'fixture-january-file']);
  assert.deepEqual(dates(janRows), ['2026-01-01 00:15']);
  assert.deepEqual(dates(decRows), []);
  assert.deepEqual(janRows[5], janManual, 'the manual row with the same title was not claimed');
  const janOwned = owned(janRows)[0];
  janOwned.values[5] = { note: 'ملاحظة يدوية على مهمة يناير' };
  janOwned.values[6] = { userEnteredValue: { formulaValue: '=1+1' } };
  const janSide = structuredClone(janOwned.values.slice(5));

  await move(5, '٢٠٢٥-١٢-٣٠ ١٧:٠٠');
  assert.equal(placement().month, '2025-12');
  assert.equal(placement().week, null, 'a newer January choice replaces the old December decision');
  assert.equal(placement().problem, 'stale');
  assert.match(await command(oldConfirmation), /لم يُحفظ الاختيار/u);
  await assert.rejects(sync(), /\(2025-12\): Conflicting plan weeks for task #1/u);
  assert.deepEqual(writes.slice(cleanWrites), ['fixture-december-file', 'fixture-january-file', 'fixture-january-file']);
  assert.deepEqual(dates(janRows), [], 'January no longer lists a bot-owned copy after the return');
  assert.deepEqual(dates(decRows), [], 'December stays on hold until an explicit choice');
  assert.deepEqual(janOwned.values.slice(5), janSide);

  const fresh = await command('/planweek 1 3');
  assert.match(fresh, /اختيار الأسبوع 3[^\n]+2025-12/u);
  assert.match(await command(confirm(fresh)), /حُفظ الأسبوع 3[^\n]+2025-12/u);
  assert.deepEqual({ ...task() }, { ...draft, due_draft: null });
  await sync();
  await sync();
  assert.deepEqual(writes.slice(cleanWrites),
    ['fixture-december-file', 'fixture-january-file', 'fixture-january-file', 'fixture-december-file']);
  assert.deepEqual(dates(decRows), ['2025-12-30 17:00']);
  assert.ok(decRows.slice(17, 21).includes(owned(decRows)[0]), "the return uses the newly confirmed third week");
  assert.deepEqual(dates(janRows), []);
  assert.deepEqual(decRows[17].values.slice(5), decManual);
  assert.deepEqual(janRows[5], janManual);
  assert.deepEqual(janOwned.values.slice(5), janSide);
});

for (const mode of ['warm rejection', 'restored rejection', 'restored lost receipt']) test(
  `previous-month cleanup preserves the confirmed destination (${mode})`, async t => {
  const coldRestore = mode !== 'warm rejection';
  const appliedBeforeError = mode === 'restored lost receipt';
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-prior-month-cleanup-'));
  const source = join(dir, 'source.sqlite');
  let db = openDb(source);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const dec = 'fixture-prior-month', jan = 'fixture-next-month';
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2025-12': dec, '2026-01': jan } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
    VALUES(1,'fixture:1','a','request','recorded',1,'أرسل تقرير افتراضي','2025-12-28T10:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تقرير افتراضي','2025-12-30T15:00:00Z');`);
  const december = fakeWorkbook(trainer.name, 12, 2025).workbook;
  const january = fakeWorkbook(trainer.name, 1, 2026).workbook;
  const books = new Map([[dec, december], [jan, january]]);
  const decRows = december.sheets[0].data[0].rowData;
  const janRows = january.sheets[0].data[0].rowData;
  janRows[5] = row({}, cell('تقرير افتراضي'), {}, {}, { note: 'صف يناير اليدوي' });
  const manualJanuary = structuredClone(janRows[5]);
  const owned = rows => rows.filter(row => row.values?.some(value => value?.note?.includes('|plan:1|')));
  let wall = Date.parse('2025-12-28T10:00:00Z'), rejectCleanup = false;
  const reads = [], attempts = [];
  const api = {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) {
      attempts.push(id);
      if (id === dec && rejectCleanup) {
        if (appliedBeforeError) applyCellChanges(books.get(id), requests);
        throw new ProviderRequestError('Synthetic Sheets write', 503, '120');
      }
      applyCellChanges(books.get(id), requests);
    },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, new Date(wall), () => wall,
    { recheckProtectedCells: true });
  let messageId = 10;
  const report = async text => {
    const message = { message_id: messageId++, text, chat: { id: 7, type: 'private' } };
    let response;
    await sendSyncReport(db, [trainer], message, parseSyncRequest(message), async value => { response = value; }, () => wall);
    assert.doesNotMatch(response, /fixture-prior-month|fixture-next-month|تقرير افتراضي|صف يناير اليدوي/u);
    return response;
  };

  await sync();
  assert.deepEqual(attempts, [dec]);
  const original = owned(decRows)[0];
  assert.equal(original.values[2].userEnteredValue.stringValue, '2025-12-30 17:00');
  original.values[5] = { note: 'ملاحظة ديسمبر اليدوية' };
  original.values[6] = { userEnteredValue: { formulaValue: '=2+2' } };
  const manualDecember = structuredClone(original.values.slice(5));

  wall += 60_000;
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run('2025-12-31T22:15:00Z');
  rejectCleanup = true;
  await assert.rejects(sync(), /\(2025-12\): Synthetic Sheets write: HTTP 503/u);
  assert.deepEqual(attempts, [dec, dec, jan]);
  assert.equal(owned(decRows).length, appliedBeforeError ? 0 : 1,
    'the fake provider may have applied the cleanup before failing to confirm it');
  const priorMonthAfterError = structuredClone(december);
  assert.deepEqual(original.values.slice(5), manualDecember);
  assert.equal(owned(janRows)[0].values[2].userEnteredValue.stringValue, '2026-01-01 00:15');
  const writtenJanuary = structuredClone(january);
  let cold;
  if (coldRestore) {
    cold = restoreVerifiedSheetsCopy(t, db);
    assert.match(cold.validation.stderr, /Google Sheets workbooks with unconfirmed writes: 1\./u);
    assert.doesNotMatch(cold.validation.stdout + cold.validation.stderr,
      /fixture-(?:prior|next)-month|ملاحظة ديسمبر اليدوية|صف يناير اليدوي/u);
    db.close();
    cold.sourceBytes = readFileSync(source);
    db = openDb(cold.restored);
  }
  const failed = await report('/sync id a');
  assert.match(failed, /الملفات: 2 · بها مشكلة: 1/u);
  assert.match(failed, /2025-12[^\n]+الملف غير متاح مؤقّتًا[^\n]+مؤجّل حتى نحو 2025-12-28 12:03/u);
  assert.match(failed, /2026-01[^\n]+آخر نجاح مؤكّد: 2025-12-28 12:01/u);
  assert.match(await report('/sync 2025-12 id a'), /آخر كتابة بلا تأكيد محفوظ/u);
  assert.doesNotMatch(await report('/sync 2026-01 id a'), /غير متاح مؤقّتًا|2025-12 ·|بلا تأكيد محفوظ/u);

  rejectCleanup = false;
  const attemptsBeforeRetry = [...attempts], readsBeforeRetry = [...reads];
  wall += 119_999;
  await sync();
  assert.deepEqual(attempts, attemptsBeforeRetry);
  assert.deepEqual(reads, readsBeforeRetry);
  wall++;
  await sync();
  await sync();
  assert.deepEqual(attempts, appliedBeforeError ? attemptsBeforeRetry : [...attemptsBeforeRetry, dec]);
  if (appliedBeforeError) assert.deepEqual(december, priorMonthAfterError, 're-reading verifies the cleanup without rewriting');
  assert.deepEqual(reads, [...readsBeforeRetry, dec]);
  assert.deepEqual(owned(decRows), []);
  assert.deepEqual(original.values.slice(5), manualDecember);
  assert.deepEqual(january, writtenJanuary);
  assert.deepEqual(janRows[5], manualJanuary);
  const recovered = await report('/sync id a');
  assert.match(recovered, /الملفات: 2 · بها مشكلة: 0/u);
  assert.match(recovered, /2025-12[^\n]+آخر نجاح مؤكّد: 2025-12-28 12:03/u);
  assert.match(recovered, /2026-01[^\n]+آخر نجاح مؤكّد: 2025-12-28 12:01/u);
  assert.doesNotMatch(recovered, /غير متاح مؤقّتًا|مؤجّل حتى نحو|بلا تأكيد محفوظ/u);
  if (cold) {
    assert.deepEqual(readFileSync(source), cold.sourceBytes);
    assert.deepEqual(readFileSync(cold.backup), cold.backupBytes);
  }
});

for (const coldRestore of [false, true]) test(coldRestore
  ? 'a cold restore keeps the January plan retry and protects the prior December deadline'
  : 'scheduled runs recover from a January plan read outage without touching the protected December deadline', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-year-end-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sourceFile = join(dir, 'tracker.sqlite');
  let filename = sourceFile;
  const withTracker = action => {
    const db = openDb(filename);
    try { return action(db); } finally { db.close(); }
  };
  const dec = 'fixture-december-plan', jan = 'fixture-january-plan';
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2026-12': dec, '2027-01': jan } };
  withTracker(db => {
    loadTrainers(db, [trainer]);
    db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
    VALUES(1,'fixture:1','a','request','recorded',1,'أرسل تقرير تجريبي خاص','2026-12-28T10:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تقرير تجريبي خاص','2026-12-30T15:00:00Z');`);
  });
  const december = fakeWorkbook(trainer.name, 12, 2026).workbook;
  const january = fakeWorkbook(trainer.name, 1, 2027).workbook;
  const books = new Map([[dec, december], [jan, january]]);
  const decRows = december.sheets[0].data[0].rowData;
  const janRows = january.sheets[0].data[0].rowData;
  janRows[5] = row({}, cell('تقرير تجريبي خاص'), {}, {}, { note: 'صف يناير اليدوي' });
  const manualJanuary = structuredClone(janRows[5]);
  const owned = rows => rows.find(row => row.values?.[2]?.note?.includes('|plan:1|'));
  const reads = [], writes = [];
  let wall = Date.parse('2026-12-30T10:00:00Z'), unavailable = false;
  const sheets = {
    async read(id) {
      reads.push(id);
      if (id === jan && unavailable) throw new ProviderRequestError('Synthetic Sheets read', 503, '120');
      return structuredClone(books.get(id));
    },
    async write(id, requests) {
      writes.push(id);
      applyCellChanges(books.get(id), requests);
    },
  };
  const execute = (api, update) => run({
    filename, trainers: [trainer], api, update, now: new Date(wall), clock: () => wall,
    config: { chatId: 7, coordinatorId: 7 },
  });
  // Each invocation opens and closes the tracker just as a separate scheduled run does.
  const sync = () => execute({
    sheets,
    async send() { assert.fail('unexpected Telegram message'); },
    async upload() { assert.fail('unexpected OneDrive upload'); },
  });
  const task = () => withTracker(db => ({ ...db.prepare(
    'SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() }));
  let messageId = 50;
  const report = async text => {
    const message = { message_id: messageId++, text, chat: { id: 7, type: 'private' }, from: { id: 7 } };
    let response;
    await execute({
      sheets,
      async send(value) { response = value; },
      async upload() { assert.fail('a status check must not upload'); },
    }, { message });
    assert.doesNotMatch(response, /fixture-(?:december|january)-plan|تقرير تجريبي خاص|ملاحظة ديسمبر الخاصة|صف يناير اليدوي/u);
    return response;
  };

  await sync();
  assert.deepEqual(writes, [dec]);
  assert.doesNotMatch(await report('/planpreview ١'), /المزامنة مؤجّلة|تعذّر قراءة مهلة المزامنة/u);
  const original = owned(decRows);
  original.values[2].note += '|ملاحظة ديسمبر الخاصة';
  original.values[5] = { userEnteredValue: { formulaValue: '=2+2' } };
  const retained = structuredClone(original.values[2]);
  const decemberFormula = structuredClone(original.values[5]);

  wall += 60_000;
  withTracker(db => db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run('2026-12-31T22:15:00Z'));
  const movedTask = task();
  assert.deepEqual(movedTask, { status: 'waiting', due_at: '2026-12-31T22:15:00Z', last_reminder_for: null });
  unavailable = true;
  await assert.rejects(sync(), /\(2027-01\): Synthetic Sheets read: HTTP 503/u);
  assert.deepEqual(writes, [dec, dec]);
  assert.deepEqual(original.values[2], retained);
  assert.deepEqual(original.values[5], decemberFormula);
  assert.deepEqual(janRows[5], manualJanuary);
  assert.equal(owned(janRows), undefined);
  let cold;
  if (coldRestore) {
    const sourceBytes = readFileSync(sourceFile);
    cold = { ...withTracker(db => restoreVerifiedSheetsCopy(t, db)), sourceBytes };
    assert.doesNotMatch(cold.validation.stdout + cold.validation.stderr,
      /fixture-(?:december|january)-plan|ملاحظة ديسمبر الخاصة|صف يناير اليدوي/u);
    assert.deepEqual(readFileSync(sourceFile), sourceBytes);
    filename = cold.restored;
    assert.deepEqual(task(), movedTask);
  }
  const snapshot = [reads.length, writes.length];
  const current = await report('/sync ٢٠٢٧-٠١ id a');
  assert.match(current, /2027-01[^\n]+الملف غير متاح مؤقّتًا[^\n]+مؤجّل حتى نحو 2026-12-30 12:03/u);
  assert.doesNotMatch(current, /مواعيد قديمة بقيت للمراجعة|بلا ملف خطة للشهر/u);
  const preview = await report('/planpreview ١');
  assert.match(preview, /معاينة خطة التكليف #1 · 2027-01 · الأسبوع 1/u);
  assert.match(preview, /المزامنة مؤجّلة لهذا الملف حتى نحو 2026-12-30 12:03 بتوقيت القدس، بحسب المهلة المحفوظة/u);
  assert.match(preview, /ليست تأكيدًا للكتابة في Google Sheets/u);
  const old = await report('/sync ٢٠٢٦-١٢ id a');
  assert.match(old, /2026-12[^\n]+مواعيد قديمة بقيت للمراجعة/u);
  assert.doesNotMatch(old, /الملف غير متاح مؤقّتًا|2027-01/u);
  assert.deepEqual([reads.length, writes.length], snapshot, 'reading either report must not start a sync');

  unavailable = false;
  wall += 119_999;
  const earlyReads = reads.length;
  await sync();
  assert.ok(!reads.slice(earlyReads).includes(jan), 'a fresh invocation must honor the saved retry time');
  assert.equal(owned(janRows), undefined);
  assert.deepEqual(task(), movedTask);
  const beforeRetry = [...reads];
  const decemberBeforeRetry = structuredClone(december);
  wall++;
  assert.doesNotMatch(await report('/planpreview ١'), /المزامنة مؤجّلة|تعذّر قراءة مهلة المزامنة/u,
    'the saved delay is no longer active at its exact boundary');
  assert.deepEqual(reads, beforeRetry, 'preview at the boundary still does not start a sync');
  await sync();
  assert.equal(owned(janRows).values[2].userEnteredValue.stringValue, '2027-01-01 00:15');
  assert.deepEqual(writes, [dec, dec, jan]);
  assert.equal(reads.slice(beforeRetry.length).filter(id => id === jan).length, 1);
  assert.deepEqual(december, decemberBeforeRetry);
  assert.deepEqual(janRows[5], manualJanuary);
  assert.deepEqual(task(), movedTask);
  const afterRetry = writes.length;
  wall += 1_000;
  await sync();
  assert.equal(writes.length, afterRetry, 'the next scheduled invocation does not repeat the recovered write');
  const after = await report('/sync ٢٠٢٧-٠١ id a');
  assert.match(after, /آخر نجاح مؤكّد: 2026-12-30 12:03/u);
  assert.doesNotMatch(after, /الملف غير متاح مؤقّتًا|مؤجّل حتى نحو/u);
  assert.match(await report('/sync ٢٠٢٦-١٢ id a'), /2026-12[^\n]+مواعيد قديمة بقيت للمراجعة/u);
  if (cold) {
    assert.deepEqual(readFileSync(sourceFile), cold.sourceBytes);
    assert.deepEqual(readFileSync(cold.backup), cold.backupBytes);
  }
  const writeRetry = (id, value) => withTracker(db => db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES(?,?)')
    .run('google_sheets_file_throttle:' + id, value));
  writeRetry(dec, '{fixture-private-malformed');
  assert.doesNotMatch(await report('/planpreview ١'), /تعذّر قراءة مهلة المزامنة/u,
    'a different month does not affect the preview');
  writeRetry(jan, '{fixture-private-malformed');
  const malformed = await report('/planpreview ١');
  assert.match(malformed, /تعذّر قراءة مهلة المزامنة المحفوظة لهذا الملف/u);
  assert.doesNotMatch(malformed, /fixture-private-malformed|المزامنة مؤجّلة لهذا الملف/u);
});

test('plan preview distinguishes an account-wide retry from a workbook retry without opening Sheets', async t => {
  const db = openDb();
  t.after(() => db.close());
  const { parsePlanPreviewRequest, sendPlanPreviewReply } = require('../src/plan-preview-command');
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2027-01': 'fixture-mapped-january' } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
    VALUES(1,'fixture:1','a','request','recorded',1,'طلب تجريبي خاص','2026-12-30T10:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','عنوان تجريبي خاص','2026-12-31T22:15:00Z');`);
  const initialTask = db.prepare('SELECT * FROM tasks WHERE id=1').get();
  const account = 'google_sheets_throttle', file = 'google_sheets_file_throttle:fixture-mapped-january';
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  let clock = Date.parse('2026-12-31T21:59:30Z');
  const time = clock;
  const until = ms => JSON.stringify({ until: time + ms, attempts: 1 });
  let id = 10;
  const report = async (runtime = 'n8n', trainers = [trainer]) => {
    const message = { message_id: id++, text: '/planpreview ١', chat: { id: 7, type: 'private' } };
    let response;
    await sendPlanPreviewReply(db, trainers, message, parsePlanPreviewRequest(message),
      async value => { response = value; }, runtime, () => clock);
    assert.doesNotMatch(response, /fixture-mapped-january|عنوان تجريبي خاص|طلب تجريبي خاص|fixture-private-delay/u);
    return response;
  };
  save.run(account, until(60_000));
  const onlyGlobal = await report();
  assert.match(onlyGlobal, /مزامنة جميع ملفات Google Sheets مؤجّلة حتى نحو 2027-01-01 00:01 بتوقيت القدس/u);
  assert.doesNotMatch(onlyGlobal, /المزامنة مؤجّلة لهذا الملف/u);
  save.run(file, until(120_000));
  const fileLater = await report();
  assert.match(fileLater, /مزامنة جميع ملفات Google Sheets مؤجّلة حتى نحو 2027-01-01 00:01/u);
  assert.match(fileLater, /المزامنة مؤجّلة لهذا الملف حتى نحو 2027-01-01 00:02/u);
  save.run(account, until(180_000));
  const globalLater = await report();
  assert.match(globalLater, /مزامنة جميع ملفات Google Sheets مؤجّلة حتى نحو 2027-01-01 00:03/u);
  assert.match(globalLater, /المزامنة مؤجّلة لهذا الملف حتى نحو 2027-01-01 00:02/u);
  assert.match(globalLater, /ليست تأكيدًا للكتابة في Google Sheets/u);
  clock = time + 120_000;
  const fileExpired = await report();
  assert.match(fileExpired, /مزامنة جميع ملفات Google Sheets مؤجّلة حتى نحو 2027-01-01 00:03/u);
  assert.doesNotMatch(fileExpired, /المزامنة مؤجّلة لهذا الملف/u);
  clock = time + 180_000;
  assert.doesNotMatch(await report(), /مؤجّلة/u);
  save.run(account, 'fixture-private-delay');
  save.run(file, until(240_000));
  const unreadableGlobal = await report();
  assert.match(unreadableGlobal, /تعذّر قراءة المهلة العامة المحفوظة/u);
  assert.match(unreadableGlobal, /المزامنة مؤجّلة لهذا الملف حتى نحو 2027-01-01 00:04/u);
  save.run(account, until(300_000));
  save.run(file, 'fixture-private-delay');
  const unreadableFile = await report();
  assert.match(unreadableFile, /مزامنة جميع ملفات Google Sheets مؤجّلة حتى نحو 2027-01-01 00:05/u);
  assert.match(unreadableFile, /تعذّر قراءة مهلة المزامنة المحفوظة لهذا الملف/u);
  assert.doesNotMatch(await report('n8n', [{ ...trainer, google_sheets: {} }]), /مؤجّلة|تعذّر قراءة المهلة/u);
  assert.equal(await report('Cloudflare'), 'معاينة خطة Google Sheets متاحة في n8n فقط.');
  assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE id=1').get(), initialTask);
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(account).value, until(300_000));
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(file).value, 'fixture-private-delay');
});

test('plan preview reports a lost workbook write receipt without attributing a write to the task', async t => {
  const db = openDb();
  t.after(() => db.close());
  const { parsePlanPreviewRequest, sendPlanPreviewReply } = require('../src/plan-preview-command');
  const dec = 'fixture-pending-december', jan = 'fixture-clean-january';
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2026-12': dec, '2027-01': jan } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'طلب تجريبي خاص','2026-12-28T10:00:00Z'),
    (2,'fixture:2','a','request','recorded',2,'طلب تجريبي خاص','2026-12-28T10:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','عنوان تجريبي خاص','2026-12-30T15:00:00Z'),
    (2,'a','عنوان تجريبي خاص','2027-01-03T16:00:00Z');`);
  const books = new Map([[dec, fakeWorkbook(trainer.name, 12, 2026).workbook],
    [jan, fakeWorkbook(trainer.name, 1, 2027).workbook]]);
  const reads = [], writes = [];
  const wall = Date.parse('2026-12-29T10:00:00Z');
  const api = {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) {
      writes.push(id);
      applyCellChanges(books.get(id), requests);
      if (id === dec) throw Error('fixture-private-write-receipt');
    },
  };
  await assert.rejects(syncTrainerSheets(db, sheetTargets([trainer]), api, new Date(wall), () => wall),
    /fixture-private-write-receipt/u);
  assert.deepEqual(writes, [dec, jan]);
  const originalTasks = db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const before = [reads.length, writes.length];
  let id = 90;
  const preview = async (taskId, trainers = [trainer], runtime = 'n8n') => {
    const message = { message_id: id++, text: '/planpreview ' + taskId, chat: { id: 7, type: 'private' } };
    let result;
    await sendPlanPreviewReply(db, trainers, message, parsePlanPreviewRequest(message),
      async text => { result = text; }, runtime, () => wall);
    assert.doesNotMatch(result, /fixture-pending-december|fixture-clean-january|fixture-private|عنوان تجريبي/u);
    return result;
  };

  const pending = await preview(1);
  assert.match(pending, /لهذا الملف كتابة سابقة بلا تأكيد محفوظ\. لا يثبت ذلك كتابة هذا التكليف/u);
  assert.match(pending, /ليست تأكيدًا للكتابة في Google Sheets/u);
  assert.doesNotMatch(await preview(2), /كتابة سابقة|تعذّر قراءة تقدّم المزامنة/u);
  const changed = await preview(2, [{ ...trainer, google_sheets: { '2027-01': dec } }]);
  assert.match(changed, /لهذا الملف كتابة سابقة غير مؤكّدة؛ لا تُنسب إلى ربط الشهر الحالي/u);
  assert.doesNotMatch(changed, /آخر نجاح مؤكّد|لا يثبت ذلك كتابة هذا التكليف/u);
  const progress = db.prepare('SELECT value FROM settings WHERE key=?');
  assert.equal(progress.get('google_sheets:' + dec).value, 'pending');
  db.prepare('UPDATE settings SET value=? WHERE key=?').run('fixture-private-progress', 'google_sheets:' + dec);
  const damagedProgress = await preview(1);
  assert.match(damagedProgress, /لهذا الملف كتابة سابقة بلا تأكيد محفوظ/u);
  assert.match(damagedProgress, /تعذّر قراءة تقدّم المزامنة المحفوظ لهذا الملف؛ لا يمكن تأكيد الكتابة/u);
  assert.doesNotMatch(await preview(1, [{ ...trainer, google_sheets: { '2027-01': jan } }]), /كتابة سابقة|تعذّر قراءة تقدّم المزامنة/u);
  assert.equal(await preview(1, [trainer], 'Cloudflare'), 'معاينة خطة Google Sheets متاحة في n8n فقط.');
  assert.equal(progress.get('google_sheets:' + dec).value, 'fixture-private-progress');
  assert.deepEqual([reads.length, writes.length], before);
  assert.deepEqual(db.prepare('SELECT * FROM tasks ORDER BY id').all(), originalTasks);
});

test('a scheduled tick backfills a cross-year assignment after its destination sheet is added', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-rollover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainer = { id: 'trainer', name: 'مدرب تجريبي', google_sheets: { '2026-12': 'fake-december' } };
  const db = openDb(filename);
  try {
    loadTrainers(db, [trainer]);
    db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review)
      VALUES(1,'1:1','2026-12-28T10:00:00Z','يرجى إرسال تقرير الحضور','trainer','request','recorded');
      INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'trainer','تقرير الحضور','2026-12-31T23:30:00.000Z');`);
  } finally { db.close(); }
  const previews = [];
  const preview = (message_id, trainers = [trainer], text = '/planpreview ١') => run({
    filename, trainers, api: {
      async send(text) { previews.push(text); },
      async upload() { assert.fail('preview must not export'); },
      async card() { assert.fail('preview must not open a card'); },
      sheets: {
        async read() { assert.fail('preview must not read a workbook'); },
        async write() { assert.fail('preview must not change a workbook'); },
      },
    },
    config: { chatId: 7, coordinatorId: 7 },
    now: new Date('2026-12-28T10:00:00Z'),
    update: { message: { message_id, text, chat: { id: 7, type: 'private' }, from: { id: 7 } } },
  });
  await preview(10);
  assert.match(previews[0], /خطة التكليف #1 · 2027-01 · الأسبوع 1/u);
  assert.match(previews[0], /الموعد المحفوظ: 2027-01-01.*بتوقيت القدس/u);
  assert.match(previews[0], /لا يوجد ملف خطة مرتبط[^\n]+\/planmissing 2027-01 id trainer/u);
  assert.doesNotMatch(previews[0], /fake-december|تقرير الحضور|2026-12/u);
  await preview(11, [{ ...trainer, google_sheets: {} }]);
  assert.match(previews[1], /لا يوجد ملف خطة مرتبط/u);
  assert.doesNotMatch(previews[1], /\/planmissing/u);
  const saved = () => {
    const instance = openDb(filename);
    try {
      return [instance.prepare('SELECT * FROM messages ORDER BY id').all(),
        instance.prepare('SELECT * FROM tasks ORDER BY id').all()];
    } finally { instance.close(); }
  };
  const beforePreview = saved();
  for (const [index, separator] of ['\n', '\r\n', '\v', '\f', '\u0085', '\u2028', '\u2029'].entries()) {
    await preview(30 + index, [trainer], '/planpreview' + separator + '١');
    assert.match(previews.at(-1), /سطر واحد: \/planpreview 42/u);
    assert.doesNotMatch(previews.at(-1), /2027-01|تقرير الحضور|fake-december/u);
  }
  await preview(37, [trainer], '/planpreview ١ extra');
  assert.match(previews.at(-1), /سطر واحد: \/planpreview 42/u);
  await preview(38, [trainer], '/planpreview\t\u00a0#۱');
  assert.equal(previews.at(-1), previews[0], 'copied horizontal spacing and Persian digits are accepted');
  assert.deepEqual(saved(), beforePreview, 'neither kind of preview modifies the archived task or request');

  const reads = [];
  const writes = [];
  const api = {
    async send() { assert.fail('unexpected Telegram message'); },
    async upload() { assert.fail('unexpected OneDrive upload'); },
    sheets: {
      async read(id) {
        reads.push(id);
        assert.equal(id, 'fake-january');
        return fakeWorkbook(trainer.name, 1, 2027).workbook;
      },
      async write(id, requests) { writes.push({ id, requests }); },
    },
  };
  const tick = minute => run({ filename, trainers: [trainer], api, now: new Date(`2026-12-28T10:${minute}:00Z`) });
  await tick('00');
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);

  // This UTC timestamp is January 1 at 01:30 in Jerusalem.
  trainer.google_sheets['2027-01'] = 'fake-january';
  await preview(12);
  assert.match(previews.at(-1), /خطة التكليف #1 · 2027-01 · الأسبوع 1/u);
  assert.doesNotMatch(previews.at(-1), /لا يوجد ملف خطة مرتبط|\/planmissing|fake-january/u);
  await tick('01');
  await tick('02');
  assert.deepEqual(reads, ['fake-january']);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, 'fake-january');
  const changes = writes[0].requests.map(request => request.updateCells);
  assert.ok(changes.every(change => change.start.sheetId === 0 && change.start.rowIndex === 5));
  const column = index => changes.filter(change => change.start.columnIndex === index)
    .map(change => change.rows[0].values[0].userEnteredValue.stringValue);
  assert.deepEqual(column(1), ['تقرير الحضور']);
  assert.deepEqual(column(2), ['2027-01-01 01:30']);
});

test('moving a deadline to an unlinked month reports the missing plan until the file is linked', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'trainer', name: 'مدرب تجريبي', telegram_id: 42,
    google_sheets: { '2025-12': 'fake-december' } };
  loadTrainers(db, [trainer]);
  const december = fakeWorkbook(trainer.name, 12, 2025).workbook;
  const january = fakeWorkbook(trainer.name, 1, 2026).workbook;
  const januaryPlan = january.sheets[0].data[0].rowData;
  januaryPlan[5] = row({}, cell('تقرير الحضور'), {}, {},
    { note: 'ملاحظة يناير اليدوية' }, { userEnteredValue: { formulaValue: '=SUM(1,2)' } });
  const januaryManual = structuredClone(januaryPlan[5]);
  const books = new Map([['fake-december', december], ['fake-january', january]]);
  const batches = [], reads = [];
  const api = {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { batches.push(id); applyCellChanges(books.get(id), requests); },
  };
  const now = new Date('2025-12-28T10:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now);
  const { parsePlanMissingRequest, sendPlanMissingReport } = require('../src/plan-missing-report');
  const { parsePlanPreviewRequest, sendPlanPreviewReply } = require('../src/plan-preview-command');
  let card;
  const chat = { type: 'private', id: 11 };
  const from = { id: 11 };
  const report = async (message_id, text) => {
    const message = { message_id, chat, from, text };
    let result;
    const send = async reply => { result = reply; };
    const missing = parsePlanMissingRequest(message);
    const preview = parsePlanPreviewRequest(message);
    if (missing) await sendPlanMissingReport(db, [trainer], message, missing, send);
    else if (preview) await sendPlanPreviewReply(db, [trainer], message, preview, send);
    else await sendSyncReport(db, [trainer], message, parseSyncRequest(message), send, () => now.getTime());
    return result;
  };
  const bot = { async card(_id, next) { card = next; return 300; }, async answer() {} };
  const update = data => handleUpdate(db, data, { chatId: '11', coordinatorId: '11' }, bot, now);
  const press = text => {
    const button = card.reply_markup.inline_keyboard.flat().find(candidate => candidate.text === text);
    assert.ok(button, `missing ${text}`);
    return update({ callback_query: { id: 'test', from, data: button.callback_data, message: { chat, message_id: 300 } } });
  };
  const date = now.getTime() / 1000;
  await update({ message: { chat, from, message_id: 1, date, text: 'يرجى إرسال تقرير الحضور بتاريخ 2025-12-30 الساعة ١٧:٠٠',
    forward_origin: { type: 'user', sender_user: { id: 42 }, date } } });
  await sync();
  assert.deepEqual(batches, ['fake-december']);
  const old = december.sheets[0].data[0].rowData[23].values;
  const originalTitle = old[1].userEnteredValue.stringValue;
  assert.equal(old[2].userEnteredValue.stringValue, '2025-12-30 17:00');
  old[1].userEnteredValue = cell('عنوان حرّره المنسّق يدويًا').userEnteredValue;
  old[5] = { note: 'ملاحظة ديسمبر اليدوية' };
  old[6] = { userEnteredValue: { formulaValue: '=2+2' } };
  const decemberManual = structuredClone(old.slice(5));

  await press('تعديل الموعد');
  await press('2026-01-01');
  const provisional = () => db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get();
  const beforePreview = provisional();
  assert.equal(beforePreview.due_at, '2025-12-30T15:00:00.000Z');
  assert.equal(JSON.parse(beforePreview.due_draft).day, '2026-01-01');
  const whileEditing = await report(87, '/planpreview ١');
  assert.match(whileEditing, /معاينة خطة التكليف #1 · 2025-12 · الأسبوع 4/u);
  assert.match(whileEditing, /تعديل الموعد لم يُحفظ بعد[^\n]+\/task 1/u);
  assert.doesNotMatch(whileEditing, /2026-01|fake-|تقرير الحضور/u);
  assert.deepEqual(provisional(), beforePreview);
  assert.deepEqual(batches, ['fake-december']);
  assert.deepEqual(reads, ['fake-december']);
  await update({ message: { chat, from, message_id: 2, text: '٠٠:١٥', reply_to_message: { message_id: 300 } } });
  await sync();
  assert.deepEqual(batches, ['fake-december', 'fake-december']);
  assert.deepEqual(old[1], cell('عنوان حرّره المنسّق يدويًا'));
  assert.deepEqual(old[2], {});
  assert.deepEqual({ ...db.prepare('SELECT id,due_at FROM tasks').get() }, { id: 1, due_at: '2025-12-31T22:15:00.000Z' });
  const savedPreview = await report(88, '/planpreview ١');
  assert.match(savedPreview, /معاينة خطة التكليف #1 · 2026-01 · الأسبوع 1/u);
  assert.doesNotMatch(savedPreview, /تعديل الموعد لم يُحفظ بعد|مرتبط في الإعدادات/u);
  assert.match(savedPreview, /لا يوجد ملف خطة مرتبط لهذا المدرّب والشهر/u);
  const readCount = reads.length;
  const waiting = await report(90, '/sync ٢٠٢٦-٠١ id trainer');
  assert.match(waiting, /تكليفات محفوظة بلا ملف خطة للشهر[\s\S]+مدرب تجريبي · 2026-01: 1/u);
  assert.doesNotMatch(waiting, /تقرير الحضور|fake-december|fake-january/u);
  assert.doesNotMatch(await report(91, '/sync ٢٠٢٥-١٢'), /تكليفات محفوظة بلا ملف خطة للشهر/u);
  const missing = await report(92, '/planmissing ٢٠٢٦-٠١ id trainer');
  assert.match(missing, /\/task 1 · الموعد المحفوظ: 2026-01-01 · \/planpreview 1/u);
  assert.doesNotMatch(missing, /fake-|تقرير الحضور|اليدوية/u);
  await press('تعديل الموعد');
  await update({ message: { chat, from, message_id: 3, text: '٢٠٢٦-٠٢-٠٣', reply_to_message: { message_id: 300 } } });
  const beforePlanMissing = provisional();
  assert.equal(JSON.parse(beforePlanMissing.due_draft).day, '2026-02-03');
  const whileUnlinkedEditing = await report(96, '/planmissing ٢٠٢٦-٠١ id trainer');
  assert.match(whileUnlinkedEditing, /\/task 1 · الموعد المحفوظ: 2026-01-01 · \/planpreview 1 · اختيار الموعد لم يُحفظ بعد/u);
  assert.doesNotMatch(whileUnlinkedEditing, /2026-02|fake-|تقرير الحضور/u);
  assert.doesNotMatch(await report(97, '/planmissing ٢٠٢٦-٠٢ id trainer'), /\/task 1|\/planpreview 1/u);
  assert.deepEqual(provisional(), beforePlanMissing);
  await press('إلغاء تعديل الموعد');
  assert.equal(provisional().due_draft, null);
  assert.equal(await report(98, '/planmissing ٢٠٢٦-٠١ id trainer'), missing);
  assert.equal(reads.length, readCount);
  assert.equal(batches.length, 2);
  assert.ok(!reads.includes('fake-january'), 'an unlinked month is never read');
  assert.deepEqual(old.slice(5), decemberManual);
  assert.deepEqual(januaryPlan[5], januaryManual);

  // The missing plan file affects export only, not the saved local reminder.
  const reminders = [];
  const nextDue = '2025-12-31T22:15:00.000Z';
  const tick = instant => sendReminders(db, new Date(instant), async (text, replyTo) => reminders.push({ text, replyTo }));
  await tick('2025-12-30T15:00:00.000Z');
  await tick('2025-12-31T22:14:59.999Z');
  assert.deepEqual(reminders, [], 'the original time no longer applies');
  await tick(nextDue);
  await tick(nextDue);
  assert.deepEqual(reminders.map(reminder => reminder.replyTo), [300]);
  assert.match(reminders[0].text, /الموعد: 2026-01-01 00:15 بتوقيت القدس/u);
  assert.equal(provisional().last_reminder_for, nextDue);
  assert.equal(reads.length, readCount);
  assert.deepEqual(batches, ['fake-december', 'fake-december']);

  trainer.google_sheets['2026-01'] = 'fake-january';
  const linkedPreview = await report(95, '/planpreview ١');
  assert.match(linkedPreview, /ملف الخطة مرتبط في الإعدادات[^\n]+\/sync 2026-01 id trainer/u);
  assert.match(linkedPreview, /ليست تأكيدًا للكتابة/u);
  assert.doesNotMatch(linkedPreview, /لا يوجد ملف خطة|fake-|تقرير الحضور/u);
  assert.equal(reads.length, readCount, 'preview does not verify or sync a newly configured workbook');
  assert.equal(batches.length, 2);
  await sync();
  await sync();
  assert.deepEqual(batches, ['fake-december', 'fake-december', 'fake-january']);
  assert.deepEqual(old[1], cell('عنوان حرّره المنسّق يدويًا'));
  assert.deepEqual(old[2], {});
  assert.deepEqual(old.slice(5), decemberManual);
  assert.deepEqual(januaryPlan[5], januaryManual);
  await tick(nextDue);
  assert.equal(reminders.length, 1, 'linking the workbook does not repeat the local reminder');
  assert.equal(provisional().last_reminder_for, nextDue);
  const moved = januaryPlan[6].values;
  assert.equal(moved[1].userEnteredValue.stringValue, originalTitle);
  assert.equal(moved[2].userEnteredValue.stringValue, '2026-01-01 00:15');
  const readsAfterLink = [...reads];
  assert.doesNotMatch(await report(93, '/sync ٢٠٢٦-٠١ id trainer'), /تكليفات محفوظة بلا ملف خطة للشهر/u);
  assert.match(await report(94, '/planmissing ٢٠٢٦-٠١ id trainer'), /لهذا الشهر ملف خطة مرتبط بالفعل/u);
  assert.deepEqual(reads, readsAfterLink);
  assert.equal(batches.length, 3);
  assert.deepEqual(db.prepare('SELECT id,status,due_at FROM tasks').all().map(task => ({ ...task })),
    [{ id: 1, status: 'waiting', due_at: '2025-12-31T22:15:00.000Z' }]);

  // Confirming removal changes the date basis, not the request itself.
  // A preview cannot move either workbook row or clear the local reminder.
  moved[5] = { note: 'ملاحظة على تكليف يناير' };
  moved[6] = { userEnteredValue: { formulaValue: '=1+2' } };
  const movedManual = structuredClone(moved.slice(5));
  await press('إزالة الموعد');
  const removalPreview = await report(99, '/planpreview ١');
  assert.match(removalPreview, /معاينة خطة التكليف #1 · 2026-01 · الأسبوع 1/u);
  assert.doesNotMatch(removalPreview, /لا يوجد موعد تسليم محفوظ|لا يفعّل تذكيرًا/u);
  assert.equal(provisional().due_at, nextDue);
  assert.deepEqual(reads, readsAfterLink);
  assert.equal(batches.length, 3);
  assert.equal(moved[2].userEnteredValue.stringValue, '2026-01-01 00:15');

  await press('تأكيد إزالة الموعد');
  assert.deepEqual({ ...db.prepare('SELECT status,due_at,due_cleared,last_reminder_for FROM tasks WHERE id=1').get() },
    { status: 'waiting', due_at: null, due_cleared: 1, last_reminder_for: null });
  const clearedPreview = await report(100, '/planpreview ١');
  assert.match(clearedPreview, /معاينة خطة التكليف #1 · 2025-12 · الأسبوع 4/u);
  assert.match(clearedPreview, /بحسب تاريخ الطلب: 2025-12-28/u);
  assert.match(clearedPreview, /لا يوجد موعد تسليم محفوظ\. هذا التاريخ لتحديد مكان التكليف في الخطة فقط ولا يفعّل تذكيرًا/u);
  assert.doesNotMatch(clearedPreview, /fake-|تقرير الحضور/u);
  assert.deepEqual(reads, readsAfterLink);
  assert.equal(batches.length, 3);
  await sync();

  const decPlan = december.sheets[0].data[0].rowData;
  const restoredRows = decPlan.filter(candidate => candidate.values?.[1]?.userEnteredValue?.stringValue === originalTitle);
  assert.equal(restoredRows.length, 1);
  assert.ok(!restoredRows[0].values[2]?.userEnteredValue, 'the original date selects the week but does not become a deadline');
  assert.deepEqual(moved[2], {}, 'the January deadline cell no longer belongs to this assignment');
  assert.deepEqual(moved.slice(5), movedManual);
  assert.deepEqual(old[1], cell('عنوان حرّره المنسّق يدويًا'));
  assert.deepEqual(old.slice(5), decemberManual);
  assert.deepEqual(januaryPlan[5], januaryManual);
  const afterRemoval = [...batches];
  await sync();
  assert.deepEqual(batches, afterRemoval);
  await tick(nextDue);
  assert.equal(reminders.length, 1, 'clearing and syncing the date does not replay its reminder');

  // Without an original send timestamp, the forwarding date is a plan
  // fallback too; it likewise must not be presented as a deadline.
  db.exec("UPDATE messages SET original_at=NULL, received_at='2025-12-29T09:00:00Z' WHERE id=1");
  const readsBeforeReceiptPreview = [...reads];
  const receiptPreview = await report(101, '/planpreview ١');
  assert.match(receiptPreview, /بحسب وقت التحويل: 2025-12-29/u);
  assert.match(receiptPreview, /لا يوجد موعد تسليم محفوظ[^\n]+لا يفعّل تذكيرًا/u);
  assert.doesNotMatch(receiptPreview, /fake-|تقرير الحضور/u);
  assert.deepEqual(reads, readsBeforeReceiptPreview);
  assert.deepEqual(batches, afterRemoval);
});

test('clearing a January deadline waits for the December plan link and never revives the reminder', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'trainer', name: 'مدرب تجريبي', telegram_id: 42,
    google_sheets: { '2026-01': 'fake-january' } };
  loadTrainers(db, [trainer]);
  const january = fakeWorkbook(trainer.name, 1, 2026).workbook;
  const plan = january.sheets[0].data[0].rowData;
  const december = fakeWorkbook(trainer.name, 12, 2025).workbook;
  const decemberPlan = december.sheets[0].data[0].rowData;
  decemberPlan[23] = row({}, cell('تكليف يدوي لشهر ديسمبر'), {}, {},
    { note: 'ملاحظة ديسمبر' }, { userEnteredValue: { formulaValue: '=2+2' } });
  const decemberManual = structuredClone(decemberPlan[23]);
  const books = new Map([['fake-january', january], ['fake-december', december]]);
  const reads = [], writes = [];
  const api = {
    async read(id) {
      assert.ok(Object.values(trainer.google_sheets).includes(id), 'never read a workbook for an unlinked month');
      reads.push(id);
      return structuredClone(books.get(id));
    },
    async write(id, requests) {
      assert.ok(Object.values(trainer.google_sheets).includes(id));
      writes.push(id);
      applyCellChanges(books.get(id), requests);
    },
  };
  const { parsePlanMissingRequest, sendPlanMissingReport } = require('../src/plan-missing-report');
  const { parsePlanPreviewRequest, sendPlanPreviewReply } = require('../src/plan-preview-command');
  const now = new Date('2025-12-28T10:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now);
  const chat = { type: 'private', id: 11 }, from = { id: 11 };
  let card;
  const bot = { async card(_id, next) { card = next; return 300; }, async answer() {} };
  const update = data => handleUpdate(db, data, { chatId: '11', coordinatorId: '11' }, bot, now);
  const press = text => {
    const button = card.reply_markup.inline_keyboard.flat().find(candidate => candidate.text === text);
    assert.ok(button);
    return update({ callback_query: { id: 'test', from, data: button.callback_data, message: { chat, message_id: 300 } } });
  };
  const report = async (message_id, text) => {
    const message = { message_id, chat, from, text };
    let reply;
    const send = async result => { reply = result; };
    const missing = parsePlanMissingRequest(message);
    if (missing) await sendPlanMissingReport(db, [trainer], message, missing, send);
    else await sendPlanPreviewReply(db, [trainer], message, parsePlanPreviewRequest(message), send);
    return reply;
  };
  const date = now.getTime() / 1000;
  await update({ message: { chat, from, message_id: 1, date,
    text: 'يرجى إرسال تقرير الحضور بتاريخ 2026-01-01 الساعة ٠٠:١٥',
    forward_origin: { type: 'user', sender_user: { id: 42 }, date } } });
  await sync();
  assert.deepEqual(writes, ['fake-january']);
  const moved = plan[5].values;
  const title = moved[1].userEnteredValue.stringValue;
  assert.match(title, /تقرير الحضور/u);
  assert.equal(moved[2].userEnteredValue.stringValue, '2026-01-01 00:15');
  moved[5] = { note: 'ملاحظة يدوية تجريبية' };
  moved[6] = { userEnteredValue: { formulaValue: '=1+2' } };
  const manual = structuredClone(moved.slice(5));
  const before = reads.length;
  const task = () => ({ ...db.prepare('SELECT status,due_at,due_cleared,last_reminder_for FROM tasks WHERE id=1').get() });

  await press('إزالة الموعد');
  const due = '2025-12-31T22:15:00.000Z';
  assert.equal(task().due_at, due);
  assert.match(await report(2, '/planpreview ١'), /#1 · 2026-01 · الأسبوع 1/u);
  assert.doesNotMatch(await report(3, '/planmissing ٢٠٢٥-١٢ id trainer'), /\/task 1/u);
  assert.equal(moved[2].userEnteredValue.stringValue, '2026-01-01 00:15');

  await press('تأكيد إزالة الموعد');
  const cleared = { status: 'waiting', due_at: null, due_cleared: 1, last_reminder_for: null };
  assert.deepEqual(task(), cleared);
  const preview = await report(4, '/planpreview ١');
  assert.match(preview, /#1 · 2025-12 · الأسبوع 4/u);
  assert.match(preview, /بحسب تاريخ الطلب: 2025-12-28/u);
  assert.match(preview, /لا يوجد ملف خطة مرتبط لهذا المدرّب والشهر/u);
  assert.match(preview, /لا يفعّل تذكيرًا/u);
  const missing = await report(5, '/planmissing ٢٠٢٥-١٢ id trainer');
  assert.match(missing, /\/task 1 · تاريخ الطلب: 2025-12-28 · \/planpreview 1/u);
  assert.doesNotMatch(preview + missing, /fake-|تقرير الحضور|ملاحظة يدوية/u);
  assert.equal(reads.length, before, 'both reports are local and read-only');
  assert.deepEqual(writes, ['fake-january']);

  await sync();
  await sync();
  assert.deepEqual(writes, ['fake-january', 'fake-january']);
  assert.deepEqual(moved[1], {});
  assert.deepEqual(moved[2], {});
  assert.deepEqual(moved.slice(5), manual);
  const reminders = [];
  await sendReminders(db, new Date(due), async text => reminders.push(text));
  assert.deepEqual(reminders, []);
  assert.deepEqual(task(), cleared);

  const beforeLink = reads.length;
  trainer.google_sheets['2025-12'] = 'fake-december';
  const linked = await report(6, '/planpreview ١');
  assert.match(linked, /#1 · 2025-12 · الأسبوع 4/u);
  assert.match(linked, /ملف الخطة مرتبط في الإعدادات[^\n]+\/sync 2025-12 id trainer/u);
  assert.match(linked, /لا يفعّل تذكيرًا/u);
  assert.doesNotMatch(await report(7, '/planmissing ٢٠٢٥-١٢ id trainer'), /\/task 1/u);
  assert.equal(reads.length, beforeLink, 'configuring a workbook does not cause the reports to fetch it');
  assert.deepEqual(writes, ['fake-january', 'fake-january']);

  await sync();
  await sync();
  assert.deepEqual(writes, ['fake-january', 'fake-january', 'fake-december']);
  const restored = decemberPlan.flatMap((candidate, index) =>
    candidate.values?.[1]?.userEnteredValue?.stringValue === title ? [{ index, values: candidate.values }] : []);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].index, 24, 'uses the next free row in week four');
  assert.ok(!restored[0].values[2]?.userEnteredValue, 'a placement date is not a deadline');
  assert.deepEqual(decemberPlan[23], decemberManual);
  assert.deepEqual(moved[1], {});
  assert.deepEqual(moved[2], {});
  assert.deepEqual(moved.slice(5), manual);
  await sendReminders(db, new Date(due), async text => reminders.push(text));
  assert.deepEqual(reminders, []);
  assert.deepEqual(task(), cleared);
});

test('/sync only counts valid plan destinations for trainers using Sheets and honors scope', async t => {
  const db = openDb();
  t.after(() => db.close());
  const directory = [
    { id: 'a', name: 'أحمد', google_sheets: { '2025-12': 'demo-december' } },
    { id: 'b', name: 'بلال' },
    { id: 'c', name: 'سارة', google_sheets: { '2026-02': 'demo-february' } },
  ];
  loadTrainers(db, directory);
  const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,?,'عنوان خاص تجريبي',?)");
  const source = db.prepare(`INSERT INTO messages(id,message_key,received_at,original_text,type,review,trainer_id,task_id)
    VALUES (?,?,'2025-12-31T22:15:00Z','نص خاص تجريبي','request','recorded',?,?)`);
  for (const [id, trainer, author, due] of [
    [1, 'a', 'a', null], [2, 'a', 'b', '2026-01-03T13:00:00Z'],
    [3, 'a', 'a', '2026-02-30T11:00:00Z'], [4, 'b', 'b', '2026-01-05T12:00:00Z'],
    [5, 'c', 'c', '2026-01-06T12:00:00Z'],
  ]) {
    task.run(id, trainer, due);
    source.run(id, 'plan-fixture:' + id, author, id);
  }
  const report = async (id, text) => {
    const message = { message_id: id, text, chat: { id: 7, type: 'private' } };
    let result;
    await sendSyncReport(db, directory, message, parseSyncRequest(message), async reply => { result = reply; },
      () => Date.parse('2026-01-06T13:00:00Z'));
    return result;
  };
  const everyTrainer = await report(1, '/sync');
  assert.match(everyTrainer, /أحمد · 2026-01: 1/u);
  assert.match(everyTrainer, /سارة · 2026-01: 1/u);
  assert.doesNotMatch(everyTrainer, /بلال|أحمد · 2026-0[23]:|خاص تجريبي|demo-december/u);
  const scoped = await report(2, '/sync ٢٠٢٦-٠١ id a');
  assert.match(scoped, /أحمد · 2026-01: 1/u);
  assert.doesNotMatch(scoped, /سارة/u);
  assert.doesNotMatch(await report(3, '/sync id b'), /تكليفات محفوظة بلا ملف خطة للشهر/u);
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 5);
});

test('month-scoped Sheets evaluations keep original notes, order and date errors in scope', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'مدرب تجريبي' }]);
  const insert = db.prepare(`INSERT INTO messages(message_key,original_text,original_at,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,'a','note','recorded')`);
  const jan = '2027-01-02T09:00:00Z';
  const dec = '2026-12-30T09:00:00Z';
  const long = 'سطر تجريبي بلا بيانات شخصية.\r\n'.repeat(80).trim();
  for (let i = 0; i < 400; i++) {
    insert.run(`old:${i}`, `ملاحظة جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢:\r\n${long}`, jan, jan);
  }
  insert.run('old:damaged', 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٧٠٪', 'invalid', 'invalid');
  insert.run('january:legacy', 'تقييم جودة الشرح للأسبوع ١: ٨٠٪\r\nتقييم تجريبي', 'invalid', jan);
  insert.run('january:named', 'ملاحظة جودة الشرح للأسبوع ٢ شهر ٢٠٢٧-٠١: أول\r\nثانٍ', dec, jan);
  insert.run('january:tie', 'ملاحظة جودة الشرح للأسبوع ٢ شهر ٢٠٢٧-٠١: نفس اللحظة', '2026-12-30T08:00:00-01:00', jan);
  insert.run('january:blank', 'ملاحظة جودة الشرح للأسبوع ٢ شهر ٢٠٢٧-٠١: \r\n  ', 'invalid', 'invalid');
  const now = new Date(jan);
  const scoped = sheetRecordsByMonth(db, 'a', ['2027-01'], now);
  const broader = sheetRecordsByMonth(db, 'a', ['2026-12', '2027-01'], now);
  assert.deepEqual(scoped.get('2027-01'), broader.get('2027-01'));
  assert.deepEqual(scoped.get('2027-01').evaluations, [
    { criterion: 2, week: 2, month: '2027-01', notes: 'أول\nثانٍ' },
    { criterion: 2, week: 2, month: '2027-01', notes: 'نفس اللحظة' },
    { criterion: 2, week: 1, score: 0.8, notes: 'تقييم تجريبي' },
  ]);
  assert.equal(scoped.get('2027-01').error, undefined);
  assert.equal(broader.get('2026-12').evaluations.length, 400);
  assert.equal(broader.get('2026-12').evaluations[0].notes, long.replace(/\r\n/gu, '\n'));
  assert.ok(broader.get('2026-12').error instanceof Error);
});

test('/sync for one month skips evaluation history for trainers already linked that month', async t => {
  const db = openDb();
  t.after(() => db.close());
  const directory = [
    { id: 'a', name: 'أحمد', google_sheets: { '2027-01': 'fixture-january-a' } },
    { id: 'b', name: 'سارة', google_sheets: { '2026-12': 'fixture-december-b' } },
  ];
  loadTrainers(db, directory);
  const put = db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,'2026-12-31T22:10:00Z',?,'note','recorded')`);
  db.exec('BEGIN');
  for (let i = 0; i < 5000; i++) {
    put.run(`old:${i}`, 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٧٠٪\nنص خاص تجريبي', 'a');
  }
  put.run('available:1', 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٧-٠١: ٥٥٪', 'a');
  put.run('missing:1', 'تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٧-٠١: ٦٠٪', 'b');
  put.run('closed:1', 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٧٥٪', 'b');
  db.exec('COMMIT');

  let read = [];
  let prepared = 0;
  let rowsRead = 0;
  const traced = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!/SELECT id,[^\n]+original_text,[\s\S]+ AS sent_instant\s+FROM messages WHERE trainer_id=\? AND type='note'/u.test(sql)) return statement;
    prepared++;
    return { *iterate(trainer) {
      read.push(trainer);
      for (const row of statement.iterate(trainer)) {
        rowsRead++;
        yield row;
      }
    } };
  } };
  const report = async (message_id, text) => {
    read = [];
    prepared = 0;
    rowsRead = 0;
    let answer;
    const message = { message_id, text, chat: { id: 7, type: 'private' } };
    await sendSyncReport(traced, directory, message, parseSyncRequest(message), async reply => { answer = reply; },
      () => Date.parse('2027-01-02T09:00:00Z'));
    assert.doesNotMatch(answer, /نص خاص تجريبي|٦٠٪|fixture-january-a/u);
    return answer;
  };
  const selected = await report(1, '/sync ٢٠٢٧-٠١');
  assert.deepEqual(read, ['b']);
  assert.equal(prepared, 1);
  assert.equal(rowsRead, 2);
  assert.match(selected, /سارة · 2027-01: 1/u);
  assert.doesNotMatch(selected, /أحمد · 2027-01: 1|2026-12: 5000/u);
  assert.doesNotMatch(await report(2, '/sync ٢٠٢٧-٠١ id a'), /مدخلات تقييم بلا ملف شهر مرتبط/u);
  assert.deepEqual(read, []);
  assert.equal(prepared, 0);
  assert.equal(rowsRead, 0);
  const all = await report(3, '/sync');
  assert.deepEqual(read, ['a', 'b']);
  assert.equal(prepared, 1);
  assert.equal(rowsRead, 5003);
  assert.match(all, /أحمد · 2026-12: 5000/u);
  assert.match(all, /سارة · 2027-01: 1/u);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 5003);
});

test('Sheets reconciliation reads each workbook progress setting once', async t => {
  const db = openDb();
  t.after(() => db.close());
  const now = new Date('2027-01-02T09:00:00Z');
  const directory = Array.from({ length: 24 }, (_, index) => ({
    id: `t${index}`, name: `مدرب ${index}`,
    google_sheets: { '2027-01': `fixture-january-${index}` },
  }));
  loadTrainers(db, directory);
  const targets = sheetTargets(directory);
  assert.equal(targets.length, 24);
  const progressReads = [];
  const traced = { prepare(sql) {
    const statement = db.prepare(sql);
    if (sql !== 'SELECT value FROM settings WHERE key=?') return statement;
    return { get(key) {
      if (key.startsWith('google_sheets:')) progressReads.push(key);
      return statement.get(key);
    } };
  } };
  const noProviderCall = () => assert.fail('An empty workbook must not contact Google Sheets');
  await syncTrainerSheets(traced, targets, { read: noProviderCall, write: noProviderCall }, now, () => now.getTime());
  assert.equal(progressReads.length, targets.length);
  assert.deepEqual(progressReads, targets.map(({ spreadsheetId }) => `google_sheets:${spreadsheetId}`));
});

test('/sync reuses one targeted SQLite lookup for visible sheet statuses and delays', async t => {
  const db = openDb();
  t.after(() => db.close());
  const asOf = Date.parse('2027-01-02T09:00:00Z');
  const directory = Array.from({ length: 24 }, (_, index) => ({
    id: `t${index}`, name: `مدرب ${index}`,
    google_sheets: { '2027-01': `fixture-january-${index}`, '2027-02': `fixture-offscope-${index}` },
  }));
  loadTrainers(db, directory);
  const save = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
  const recent = new Date(asOf - 60_000).toISOString();
  save.run('google_sheets_status:fixture-january-0', JSON.stringify({ lastSuccess: recent,
    protectedScores: [{ week: 2, cell: 'D14' }],
    protectedPlanDeadlines: { count: 1, cells: ['C12'] } }));
  save.run('google_sheets:fixture-january-0', 'pending');
  save.run('google_sheets_file_throttle:fixture-january-1', 'private malformed fixture');
  save.run('google_sheets_file_throttle:fixture-january-0', JSON.stringify({ until: asOf + 180_000, attempts: 1 }));
  save.run('google_sheets_throttle', JSON.stringify({ until: asOf + 60_000, attempts: 1 }));
  save.run('google_sheets_status:fixture-offscope-0', JSON.stringify({ issue: { code: 'access' } }));
  let groups = [];
  const traced = { prepare(sql) {
    const statement = db.prepare(sql);
    if (sql !== 'SELECT value FROM settings WHERE key=?') return statement;
    const keys = [];
    groups.push(keys);
    return { get(key) { keys.push(key); return statement.get(key); } };
  } };
  const report = async (message_id, text) => {
    groups = [];
    let answer;
    const message = { message_id, text, chat: { id: 7, type: 'private' } };
    await sendSyncReport(traced, directory, message, parseSyncRequest(message), async reply => { answer = reply; }, () => asOf);
    const lookups = groups.filter(keys => keys.some(key => key.startsWith('google_sheets')));
    assert.equal(lookups.length, 1);
    assert.doesNotMatch(answer, /fixture-|private malformed/u);
    return { answer, keys: lookups.flat() };
  };
  const month = await report(1, '/sync ٢٠٢٧-٠١');
  assert.equal(month.keys.length, 73);
  assert.equal(new Set(month.keys).size, 73);
  assert.ok(month.keys.every(key => !key.includes('offscope')));
  assert.match(month.answer, /الملفات: 24 · بها مشكلة: 2/u);
  assert.match(month.answer, /آخر كتابة بلا تأكيد محفوظ/u);
  assert.match(month.answer, /تعذّر قراءة مهلة هذا الملف المحفوظة/u);
  assert.doesNotMatch(month.answer, /D14|C12/u);
  assert.match(month.answer, /مواقع خلايا محمية قديمة لم يُتحقّق من ربطها الحالي/u);
  const scoped = await report(2, '/sync ٢٠٢٧-٠١ id t0');
  assert.deepEqual(scoped.keys, ['google_sheets_status:fixture-january-0', 'google_sheets:fixture-january-0',
    'google_sheets_file_throttle:fixture-january-0', 'google_sheets_throttle']);
  assert.match(scoped.answer, /الملفات: 1 · بها مشكلة: 1/u);
  assert.doesNotMatch(scoped.answer, /تعذّر قراءة مهلة هذا الملف المحفوظة/u);
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get('google_sheets:fixture-january-0').value, 'pending');
});

test('/sync lists the closest missing plan and KPI months before older backlog across trainers', async t => {
  const db = openDb();
  t.after(() => db.close());
  const directory = [
    { id: 'a', name: 'أحمد', alias: 'الفريق', google_sheets: { '2026-08': 'fixture-august' } },
    { id: 'b', name: 'سارة', alias: 'الفريق', google_sheets: { '2026-07': 'fixture-july' } },
  ];
  loadTrainers(db, directory);
  const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,?,'عنوان خاص تجريبي',?)");
  const message = db.prepare(`INSERT INTO messages(id,message_key,received_at,original_text,type,review,trainer_id,task_id)
    VALUES (?,?,'2026-12-31T22:01:00Z',?,?,'recorded',?,?)`);
  for (const [index, [trainer, month]] of [
    ['a', '2031-01'], ['a', '2026-09'], ['a', '2026-10'], ['a', '2026-11'], ['a', '2026-12'], ['a', '2027-02'],
    ['b', '2027-01'], ['b', '2027-02'], ['b', '2027-02'],
  ].entries()) {
    const id = index + 1;
    task.run(id, trainer, `${month}-05T12:00:00Z`);
    message.run(id, `plan:${id}`, 'نص خاص تجريبي', 'request', trainer, id);
    message.run(id + 100, `kpi:${id}`, `تقييم جودة الشرح للأسبوع ١ شهر ${month}: ٧٦٪`, 'note', trainer, null);
  }
  const report = async (id, text, trainers = directory) => {
    const command = { message_id: id, text, chat: { id: 7, type: 'private' } };
    let answer;
    await sendSyncReport(db, trainers, command, parseSyncRequest(command), async reply => { answer = reply; },
      () => Date.parse('2026-12-31T22:04:00Z'));
    return answer;
  };
  const notices = text => text.split('\n\n').filter(block =>
    /^(?:تكليفات محفوظة بلا ملف خطة للشهر|مدخلات تقييم بلا ملف شهر مرتبط)/u.test(block));
  const whole = await report(1, '/sync');
  const sections = notices(whole);
  assert.equal(sections.length, 2);
  const visibleRows = section => section.split('\n').filter(line => line.startsWith('• '));
  const visible = [
    ['• سارة · 2027-01: 1', '2027-01 id b'], ['• سارة · 2027-02: 2', '2027-02 id b'],
    ['• أحمد · 2027-02: 1', '2027-02 id a'], ['• أحمد · 2026-12: 1', '2026-12 id a'],
  ];
  assert.deepEqual(visibleRows(sections[0]), visible.map(([row, filter]) => row + ' · /planmissing ' + filter));
  assert.deepEqual(visibleRows(sections[1]), visible.map(([row, filter]) => row + ' · /sync ' + filter));
  assert.ok(whole.length <= 4096);
  assert.ok(sections.every(section => /و4 فترات أخرى/u.test(section)));
  const { parsePlanMissingRequest, sendPlanMissingReport } = require('../src/plan-missing-report');
  const shortcut = visibleRows(sections[0])[0].match(/\/planmissing [^\n]+$/u)?.[0];
  assert.ok(shortcut);
  const shortcutMessage = { message_id: 4, chat: { id: 7, type: 'private' }, text: shortcut };
  const request = parsePlanMissingRequest(shortcutMessage);
  assert.deepEqual(request, { month: '2027-01', localId: 'b', after: 0 });
  let missingPage;
  await sendPlanMissingReport(db, directory, shortcutMessage, request, async text => { missingPage = text; });
  assert.match(missingPage, /سارة · 2027-01[^]*\/task 7/u);
  assert.doesNotMatch(missingPage, /أحمد|اسم خاص|fixture-/u);
  const kpiShortcut = visibleRows(sections[1])[0].match(/\/sync [^\n]+$/u)?.[0];
  assert.equal(kpiShortcut, '/sync 2027-01 id b');
  const kpiScoped = notices(await report(5, kpiShortcut))[1];
  assert.match(kpiScoped, /سارة · 2027-01: 1/u);
  assert.doesNotMatch(kpiScoped, /\/sync 2027-01 id b|أحمد|٧٦٪|fixture-/u);
  assert.deepEqual(notices(await report(2, '/sync', [...directory].reverse())), sections);
  const scoped = await report(3, '/sync ٢٠٢٦-١١ id a');
  assert.match(scoped, /أحمد · 2026-11: 1 · \/planmissing 2026-11 id a/u);
  assert.doesNotMatch(scoped, /سارة|2031-01|فترات أخرى|خاص تجريبي|٧٦٪/u);
  assert.doesNotMatch(whole, /خاص تجريبي|٧٦٪|2031-01|fixture-august/u);
});

test('/sync keeps an older unconfirmed Sheets write visible in a crowded report', async t => {
  const db = openDb();
  t.after(() => db.close());
  const months = Array.from({ length: 48 }, (_, index) =>
    `${2023 + Math.floor(index / 12)}-${String(1 + index % 12).padStart(2, '0')}`);
  const mappings = months.map(month => [month, 'fixture-budget-' + month]);
  const trainer = { id: 'a', name: 'أحمد التجريبي', google_sheets: Object.fromEntries(mappings) };
  const other = { id: 'b', name: 'سارة التجريبية', google_sheets: { '2026-12': 'fixture-budget-other' } };
  const directory = [trainer, other];
  loadTrainers(db, directory);
  const save = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
  for (const [month, id] of mappings) {
    if (month === '2023-01') save.run('google_sheets:' + id, 'pending');
    else save.run('google_sheets_status:' + id, JSON.stringify({ issue: { code: 'plan_trainer_name' } }));
  }
  save.run('google_sheets:fixture-budget-other', 'pending');
  const settings = () => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'google_sheets*' ORDER BY key").all();
  const before = settings();
  const status = async (message_id, input) => {
    const message = { message_id, text: input, chat: { id: 7, type: 'private' } };
    let answer;
    await sendSyncReport(db, directory, message, parseSyncRequest(message), async reply => { answer = reply; },
      () => Date.parse('2026-12-15T12:00:00Z'));
    assert.ok(answer.length <= 4096);
    assert.doesNotMatch(answer, /fixture-budget/u);
    return answer;
  };

  const full = await status(1, '/sync id a');
  assert.match(full, /الملفات: 48 · بها مشكلة: 48 · كتابة غير مؤكّدة: 1(?:\n|$)/u);
  const rows = full.split('\n').filter(line => line.startsWith('• '));
  assert.match(rows[0], /2023-01: آخر كتابة بلا تأكيد محفوظ/u);
  assert.match(rows[1], /2026-12: اسم المدرب في B2/u);
  assert.match(rows[2], /2026-11: اسم المدرب في B2/u);
  assert.match(full, new RegExp(`و${48 - rows.length} ملفات أخرى`));
  assert.ok(rows.length < 48, 'this fixture must exercise the report cap');
  const nextMonth = [...months.slice(1)].reverse()[rows.length - 1];
  const copy = answer => answer.match(/^[/]sync \d{4}-\d{2} id [\w-]+$/mu)?.[0];
  const copied = copy(full);
  assert.equal(copied, `/sync ${nextMonth} id a`);
  const omitted = await status(7, copied);
  assert.match(omitted, /الملفات: 1 · بها مشكلة: 1/u);
  assert.deepEqual(omitted.split('\n').filter(line => line.startsWith('• ')), [
    `• أحمد التجريبي · ${nextMonth}: اسم المدرب في B2 لا يطابق دليل المدربين؛ راجع خلية الاسم في تبويب الخطة. لا يوجد نجاح مؤكّد بعد`,
  ]);
  assert.equal(copy(omitted), undefined);
  const scoped = await status(2, '/sync 2026-12 id a');
  assert.match(scoped, /الملفات: 1 · بها مشكلة: 1/u);
  assert.doesNotMatch(scoped, /2023-01|بلا تأكيد محفوظ|كتابة غير مؤكّدة:/u);
  assert.match(await status(3, '/sync 2026-12'), /الملفات: 2 · بها مشكلة: 2 · كتابة غير مؤكّدة: 1(?:\n|$)/u);
  assert.deepEqual(settings(), before);
  for (const [, id] of mappings.slice(1, 46)) save.run('google_sheets:' + id, 'pending');
  const beforeCrowded = settings();
  const crowded = await status(4, '/sync id a');
  assert.match(crowded, /الملفات: 48 · بها مشكلة: 48 · كتابة غير مؤكّدة: 46(?:\n|$)/u);
  const visibleWrites = crowded.split('\n').filter(line => /^• .*آخر كتابة بلا تأكيد محفوظ/u.test(line)).length;
  assert.ok(visibleWrites > 0 && visibleWrites < 46, 'the total includes unconfirmed rows beyond the reply limit');
  const allCrowded = await status(5, '/sync');
  assert.match(allCrowded, /الملفات: 49 · بها مشكلة: 49 · كتابة غير مؤكّدة: 47(?:\n|$)/u);
  const allVisible = allCrowded.split('\n').filter(line => line.startsWith('• '));
  const firstHidden = [...months.slice(0, 46)].reverse()[allVisible.length - 1];
  assert.equal(copy(allCrowded), `/sync ${firstHidden} id a`);
  const focused = await status(8, copy(allCrowded));
  assert.match(focused, /الملفات: 1 · بها مشكلة: 1 · كتابة غير مؤكّدة: 1(?:\n|$)/u);
  const focusedRow = focused.split('\n').find(line => line.startsWith(`• أحمد التجريبي · ${firstHidden}: `));
  assert.match(focusedRow, /آخر كتابة بلا تأكيد محفوظ/u);
  assert.doesNotMatch(focused, /سارة التجريبية/u);
  assert.match(await status(6, '/sync 2026-12 id b'), /الملفات: 1 · بها مشكلة: 1 · كتابة غير مؤكّدة: 1(?:\n|$)/u);
  assert.deepEqual(settings(), beforeCrowded);
});

test('/sync distinguishes unreadable Sheets retry times and respects the selected file scope', async t => {
  const db = openDb();
  t.after(() => db.close());
  const directory = [
    { id: 'a', name: 'أحمد', google_sheets: { '2026-12': 'fixture-dec-a', '2027-01': 'fixture-jan-a' } },
    { id: 'b', name: 'سارة', google_sheets: { '2026-12': 'fixture-dec-b' } },
  ];
  loadTrainers(db, directory);
  const now = Date.parse('2026-12-15T12:00:00Z');
  const snapshot = () => db.prepare("SELECT key,value FROM settings WHERE key GLOB 'google_sheets*throttle*' ORDER BY key").all();
  const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  const global = 'google_sheets_throttle';
  const decA = 'google_sheets_file_throttle:fixture-dec-a';
  const decB = 'google_sheets_file_throttle:fixture-dec-b';
  save.run(global, 'private-fixture-retry');
  save.run(decA, '');
  save.run(decB, JSON.stringify({ until: now + 180_000, attempts: 1 }));
  save.run('google_sheets_file_throttle:fixture-jan-a', JSON.stringify({ until: now - 60_000, attempts: 1 }));
  let message_id = 0;
  const report = async (text, deployment = {}) => {
    const before = snapshot();
    const message = { message_id: ++message_id, text, chat: { id: 7, type: 'private' } };
    let answer;
    await sendSyncReport(db, directory, message, parseSyncRequest(message), async reply => { answer = reply; },
      () => now, deployment);
    assert.deepEqual(snapshot(), before);
    assert.doesNotMatch(answer, /fixture-|google_sheets|attempts/u);
    return answer;
  };
  const general = /تعذّر قراءة المهلة العامة المحفوظة لمزامنة Google Sheets/u;
  const file = /تعذّر قراءة مهلة هذا الملف المحفوظة/u;
  const december = await report('/sync ٢٠٢٦-١٢');
  assert.match(december, general);
  assert.match(december, /بها مشكلة: 1/u);
  assert.match(december, /أحمد · 2026-12: تعذّر قراءة مهلة هذا الملف المحفوظة/u);
  assert.match(december, /سارة · 2026-12:.*مؤجّل حتى نحو 2026-12-15 14:03/u);
  for (const command of ['/sync ٢٠٢٦-١٢ id b', '/sync ٢٠٢٧-٠١ id a']) {
    const scoped = await report(command);
    assert.match(scoped, general);
    assert.doesNotMatch(scoped, file);
    assert.match(scoped, /بها مشكلة: 0/u);
  }
  save.run(global, JSON.stringify({ until: now + 240_000, attempts: 1 }));
  const paused = await report('/sync ٢٠٢٦-١٢');
  assert.doesNotMatch(paused, general);
  assert.match(paused, /مزامنة Google Sheets مؤجّلة حتى نحو 2026-12-15 14:04/u);
  assert.match(paused, file);
  assert.doesNotMatch(paused, /14:03/u);
  const worker = await report('/sync ٢٠٢٦-١٢', { runtime: 'Cloudflare' });
  assert.match(worker, /غير متاحة في نسخة Cloudflare/u);
  assert.doesNotMatch(worker, general);
  assert.doesNotMatch(worker, file);
});

test('a successful Sheets reconciliation clears the stale unreadable global retry delay', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'fixture-workbook' } };
  loadTrainers(db, [trainer]);
  const targets = sheetTargets([trainer]);
  const now = new Date('2026-01-15T12:00:00Z');
  let wall = now.getTime();
  const save = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('google_sheets_throttle',?)");
  const pause = () => db.prepare("SELECT value FROM settings WHERE key='google_sheets_throttle'").get()?.value;
  const workbook = fakeWorkbook(trainer.name, 1, 2026).workbook;
  let reads = 0, writes = 0, status = null;
  const api = {
    async read() {
      reads++;
      if (status) throw new ProviderRequestError('Google Sheets read', status, '90');
      return workbook;
    },
    async write(_id, requests) { writes++; applyCellChanges(workbook, requests); },
  };
  const sync = () => syncTrainerSheets(db, targets, api, now, () => wall);
  save.run('invalid saved pause');
  await sync();
  assert.equal(reads, 0);
  assert.equal(pause(), 'invalid saved pause');
  db.prepare(`INSERT INTO messages(message_key,received_at,original_text,type,trainer_id,review)
    VALUES('fixture:1','2026-01-15T11:00:00Z','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','note','a','recorded')`).run();
  status = 403;
  await assert.rejects(sync(), /HTTP 403/u);
  assert.equal(pause(), 'invalid saved pause');
  status = null;
  await sync();
  assert.equal(writes, 1);
  assert.equal(pause(), undefined);

  db.prepare("UPDATE messages SET original_text='تقييم جودة الشرح للأسبوع ٢: ٩٠٪'").run();
  save.run('');
  status = 429;
  await assert.rejects(sync(), /HTTP 429/u);
  assert.deepEqual(JSON.parse(pause()), { until: wall + 90_000, attempts: 1 });
  status = null;
  await sync();
  assert.equal(reads, 3);
  wall += 90_000;
  await sync();
  assert.equal(writes, 2);
  assert.equal(pause(), undefined);
});

test('a malformed Sheets file delay remains visible until that workbook is reconciled', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'fixture-a-delay' } };
  loadTrainers(db, [trainer]);
  const now = new Date('2026-01-15T12:00:00Z');
  let wall = now.getTime();
  const set = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  const key = 'google_sheets_file_throttle:fixture-a-delay';
  const pause = () => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const workbook = fakeWorkbook(trainer.name, 1, 2026).workbook;
  let reads = 0, error = null;
  const api = {
    async read() {
      reads++;
      if (error) throw new ProviderRequestError('Google Sheets read', error, '90');
      return workbook;
    },
    async write(_id, requests) { applyCellChanges(workbook, requests); },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => wall);
  set.run(key, 'malformed fixture pause');
  await sync();
  assert.equal(reads, 0);
  assert.equal(pause(), 'malformed fixture pause');
  db.prepare(`INSERT INTO messages(message_key,received_at,original_text,type,trainer_id,review)
    VALUES('fixture:delay','2026-01-15T11:00:00Z','تقييم جودة الشرح للأسبوع ٢: ٨٠٪','note','a','recorded')`).run();
  await sync();
  assert.equal(reads, 1);
  assert.equal(pause(), undefined);

  set.run(key, '');
  await sync();
  assert.equal(reads, 1);
  assert.equal(pause(), '');
  db.prepare("UPDATE messages SET original_text='تقييم جودة الشرح للأسبوع ٢: ٩٠٪'").run();
  error = 403;
  await assert.rejects(sync(), /HTTP 403/u);
  assert.equal(pause(), '');
  error = 503;
  await assert.rejects(sync(), /HTTP 503/u);
  assert.deepEqual(JSON.parse(pause()), { until: wall + 90_000, attempts: 1 });
  error = null;
  await sync();
  assert.equal(reads, 3);
  wall += 90_000;
  await sync();
  assert.equal(reads, 4);
  assert.equal(pause(), undefined);
});

test('monthly Sheets plans measure the confirmed replacement, not the earlier broken link or forwarding time', t => {
  for (const [replacementAt, expected] of [
    ['2026-12-15T15:57:00+02:00', 'تم التسليم قبل الموعد'],
    ['2026-12-15T16:10:00+02:00', 'تم التسليم متأخر'],
  ]) {
    const db = openDb();
    t.after(() => db.close());
    loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
    db.exec(`INSERT INTO messages(id,message_key,received_at,original_text,type,trainer_id)
      VALUES(1,'fixture:1','2026-12-15T11:00:00Z','أرسل تقرير الحضور','request','a');
      INSERT INTO tasks(id,trainer_id,title,due_at)
      VALUES(1,'a','تقرير الحضور','2026-12-15T14:00:00Z');`);
    const reply = (id, text, originalAt) => prepareReply(db, db.prepare(`INSERT INTO messages
      (id,message_key,received_at,original_at,original_text,type,trainer_id)
      VALUES(?,?,'2026-12-15T14:30:00Z',?,?,'reply','a') RETURNING *`)
      .get(id, `fixture:${id}`, originalAt, text));
    const plan = time => sheetRecordsByMonth(db, 'a', ['2026-12'], new Date(time)).get('2026-12').plans[0].values;
    const broken = 'رفعت التقرير بس الرابط خربان';
    const replacement = 'أعدت إرسال التقرير والرابط شغّال';
    assert.equal(reply(2, broken, '2026-12-15T13:55:00Z').outcome, 'followup');
    confirmReply(db, 2, 1);
    assert.equal(plan('2026-12-15T13:59:00Z')[3], 'قيد التنفيذ');
    const overdue = plan('2026-12-15T14:31:00Z');
    assert.equal(overdue[3], 'متأخر');
    assert.equal(overdue[4], `آخر رد مؤكّد: ${broken}`);
    assert.equal(reply(3, replacement, replacementAt).outcome, 'done');
    assert.deepEqual(plan('2026-12-15T14:31:00Z'), overdue, 'a proposed replacement is not yet delivery');
    confirmReply(db, 3, 1);
    const closed = plan('2026-12-15T14:31:00Z');
    assert.equal(closed[2], overdue[2]);
    assert.equal(closed[3], expected);
    assert.equal(closed[4], `آخر رد مؤكّد: ${replacement}`);
  }
});

test('later broken-link reports do not undo an earlier confirmed delivery in the plan', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  const deadline = '2026-12-15T14:00:00Z';
  const now = new Date('2026-12-15T15:00:00Z');
  const add = db.prepare(`INSERT INTO messages(id,message_key,received_at,original_at,original_text,type,trainer_id)
    VALUES(?,?,'2026-12-15T14:40:00Z',?,?,?,'a') RETURNING *`);
  add.get(1, 'fixture:1', '2026-12-15T11:00:00Z', 'أرسل تقرير الحضور', 'request');
  db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a','تقرير الحضور',?)").run(deadline);
  const task = db.prepare('SELECT status,due_at,last_reply_id FROM tasks WHERE id=1');
  assert.equal(dueReminderCount(db, now), 1);
  for (const [id, sentAt, text, outcome] of [
    [2, '13:50', 'رفعت التقرير', 'done'],
    [3, '14:01', 'متى بدك تراجع التقرير؟', 'followup'],
    [4, '14:02', 'الرابط اللي بعثته خربان', 'followup'],
    [5, '14:10', 'أعدت إرسال التقرير والرابط شغّال', 'done'],
  ]) {
    const row = add.get(id, `fixture:${id}`, `2026-12-15T${sentAt}:00Z`, text, 'reply');
    assert.equal(prepareReply(db, row).outcome, outcome);
    confirmReply(db, id, 1);
    assert.deepEqual({ ...task.get() }, { status: 'done', due_at: deadline, last_reply_id: id });
    assert.equal(dueReminderCount(db, now), 0);
    const plan = sheetRecordsByMonth(db, 'a', ['2026-12'], now).get('2026-12').plans[0].values;
    assert.equal(plan[3], 'تم التسليم قبل الموعد');
    assert.equal(plan[4], `آخر رد مؤكّد: ${text}`);
  }
});

test('month-scoped missing plans return a single SQLite count at Jerusalem month boundaries', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }, { id: 'b', name: 'بلال' }]);
  const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a','تكليف تجريبي',?)");
  const request = db.prepare(`INSERT INTO messages(id,message_key,received_at,original_at,original_text,type,review,trainer_id,task_id)
    VALUES (?,?,?,?,'نص خاص تجريبي','request','recorded',?,?)`);
  const put = (id, due, received, original = null, trainer = 'a') => {
    task.run(id, due);
    request.run(id, 'sample:' + id, received, original, trainer, id);
  };
  const january = '2025-12-31T22:00:00.000Z';
  for (const [i, args] of [
    ['2025-12-31T21:59:59.999Z', january],
    [january, '2025-12-15T12:00:00Z'],
    ['', january, '2025-12-31T21:59:59.999Z'],
    [null, january, '2025-12-32T19:00:00Z'],
    ['2026-01-31T22:00:00.000Z', january],
    ['2026-01-31T23:59:59.999+02:00', january],
    ['2026-02-30T00:00:00Z', january],
    [null, january, null, 'b'],
    ['2026-02-28T22:00:00.000Z', january],
    [null, '2026-03-31T20:59:59.999Z'],
    ['2026-03-31T21:00:00.000Z', january],
  ].entries()) put(i + 1, ...args);
  for (let id = 100; id < 5100; id++) put(id, '2028-05-03T12:00:00Z', january);

  let counted = 0;
  const countOnly = { prepare(sql) {
    assert.match(sql, /COUNT\(\*\)/iu);
    const statement = db.prepare(sql);
    return { get(...params) { counted++; return statement.get(...params); } };
  } };
  assert.deepEqual([...unlinkedPlanMonths(countOnly, 'a', new Set(['2025-12']), '2026-01')], [['2026-01', 3]]);
  assert.deepEqual([...unlinkedPlanMonths(countOnly, 'a', new Set(['2025-12']), '2026-03')], [['2026-03', 2]]);
  assert.deepEqual([...unlinkedPlanMonths(countOnly, 'a', new Set(['2026-01']), '2026-01')], []);
  assert.equal(counted, 2, 'a linked month needs no query');
  const { unlinkedPlanMonthStats } = require('../src/trainer-sheet-data');
  db.prepare('UPDATE messages SET draft=? WHERE id IN (2,4,5)').run('{"private":"draft"}');
  db.prepare('UPDATE tasks SET due_draft=? WHERE id IN (4,6,7)').run('{}');
  assert.deepEqual(unlinkedPlanMonthStats(countOnly, 'a', new Set(['2025-12']), '2026-01'), {
    count: 3, corrections: 2, deadlines: 2,
  });
  assert.deepEqual(unlinkedPlanMonthStats(countOnly, 'a', new Set(['2026-01']), '2026-01'), {
    count: 0, corrections: 0, deadlines: 0,
  });
  assert.equal(counted, 3, 'draft totals use one scoped count without reading rows');
  assert.deepEqual(unlinkedPlanMonthStats(countOnly, 'a', new Set(['2025-12']), '2026-01', true, 'correction'), {
    count: 2, corrections: 2, deadlines: 1,
  });
  assert.deepEqual(unlinkedPlanMonthStats(countOnly, 'a', new Set(['2025-12']), '2026-01', true, 'deadline'), {
    count: 2, corrections: 1, deadlines: 2,
  });
  assert.equal(counted, 5, 'each draft filter still uses one scoped count');


  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 5011);
});

test('/sync reports a protected plan deadline without exposing either value or writing the sheet', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-protected-plan-'));
  const filename = join(dir, 'tracker.sqlite');
  let db = openDb(filename);
  t.after(() => { db?.close(); rmSync(dir, { recursive: true, force: true }); });
  const trainer = { id: 'a', name: 'أحمد التجريبي', google_sheets: { '2026-01': 'fake-protected-plan' } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
    VALUES(42,'sample:42','a','request','recorded',42,'أرسل التقرير التجريبي','2026-01-02T08:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (42,'a','تقرير تجريبي','2026-01-02T12:00:00Z');`);
  const { workbook } = fakeWorkbook(trainer.name, 1, 2026);
  const plan = workbook.sheets[0].data[0].rowData;
  let reads = 0, writes = 0, failRead = false, now = new Date('2026-01-02T09:00:00Z');
  let lastChanges;
  const api = {
    async read() { reads++; if (failRead) throw new Error('synthetic read failure'); return structuredClone(workbook); },
    async write(_id, requests) { writes++; lastChanges = requests; applyCellChanges(workbook, requests); },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime(), { recheckProtectedCells: true });
  await sync();
  assert.equal(plan[5].values[2].userEnteredValue.stringValue, '2026-01-02 14:00');
  const owned = plan[5].values[2].note;
  plan[5].values[2].userEnteredValue = { stringValue: '2026-01-02 16:00' };
  db.exec("UPDATE tasks SET due_at='2026-01-02T13:00:00Z',title='عنوان تجريبي جديد' WHERE id=42");
  await sync();
  assert.equal(plan[5].values[2].userEnteredValue.stringValue, '2026-01-02 16:00');
  assert.equal(plan[5].values[2].note, owned);
  assert.equal(plan[5].values[1].userEnteredValue.stringValue, 'عنوان تجريبي جديد');
  assert.deepEqual([reads, writes], [2, 2]);
  const report = async (id, text = '/sync ٢٠٢٦-٠١ id a') => {
    const message = { message_id: id, text, chat: { id: 7, type: 'private' } };
    let answer;
    await sendSyncReport(db, [trainer], message, parseSyncRequest(message), async reply => { answer = reply; }, () => now.getTime());
    return answer;
  };
  const warning = /مواعيد في الخطة لم تُحدَّث حفاظًا على تعديل يدوي عند آخر قراءة: 1 \(C6\)/u;
  const result = await report(501);
  assert.match(result, warning);
  assert.doesNotMatch(result, /14:00|15:00|16:00|عنوان تجريبي جديد|fake-protected-plan/u);
  assert.doesNotMatch(await report(502, '/sync ٢٠٢٦-٠٢ id a'), warning);
  assert.deepEqual([reads, writes], [2, 2]);

  now = new Date('2026-01-02T09:55:00Z');
  await sync();
  assert.deepEqual([reads, writes], [2, 2], 'the diagnostic does not poll the file ahead of its recheck');
  db.exec("UPDATE tasks SET title='تعديل تجريبي آخر' WHERE id=42");
  failRead = true;
  await assert.rejects(sync(), /synthetic read failure/u);
  assert.match(await report(503), warning, 'a failed read cannot clear the previous observation');
  assert.deepEqual([reads, writes], [3, 2]);

  db.close();
  db = undefined;
  db = openDb(filename);
  assert.match(await report(504), warning, 'the saved observation remains visible after restart');
  plan[5].values[2].userEnteredValue = { stringValue: '2026-01-02 15:00' };
  assert.match(await report(505), warning, 'the report reflects the last read rather than re-reading Sheets');
  failRead = false;
  await sync();
  assert.deepEqual([reads, writes], [4, 3]);
  assert.equal(plan[5].values[1].userEnteredValue.stringValue, 'تعديل تجريبي آخر');
  assert.equal(plan[5].values[2].userEnteredValue.stringValue, '2026-01-02 15:00');
  assert.equal(plan[5].values[2].note, owned, 'matching the deadline must not reclaim ownership');
  assert.ok(!lastChanges.some(({ updateCells }) => updateCells?.start.rowIndex === 5 &&
    updateCells.start.columnIndex === 2));
  assert.doesNotMatch(await report(506), warning);
  now = new Date('2026-01-02T12:05:00Z');
  await sync();
  assert.deepEqual([reads, writes], [4, 3]);

  // A numeric date-like value or formula stays protected. The planner only
  // compares the entered text and does not infer the display formatting.
  const serial = (Date.UTC(2026, 0, 2, 15) - Date.UTC(1899, 11, 30)) / 86400000;
  for (const [index, value] of [
    { numberValue: serial }, { formulaValue: '=DATE(2026,1,2)+TIME(15,0,0)' },
    { stringValue: '2026-01-02 15:00' },
  ].entries()) {
    plan[5].values[2].userEnteredValue = value;
    db.prepare('UPDATE tasks SET title=? WHERE id=42').run(`عنوان للمراجعة ${index}`);
    await sync();
    const summary = await report(507 + index);
    if (index < 2) assert.match(summary, warning);
    else assert.doesNotMatch(summary, warning);
    assert.doesNotMatch(summary, /DATE\(|15:00|عنوان للمراجعة/u);
    assert.deepEqual(plan[5].values[2].userEnteredValue, value);
    assert.equal(plan[5].values[2].note, owned);
    assert.ok(!lastChanges.some(({ updateCells }) => updateCells?.start.rowIndex === 5 &&
      updateCells.start.columnIndex === 2));
  }
});

test('scheduled checks re-read only the workbook with a protected plan deadline after an hour', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب تجريبي', google_sheets: { '2027-01': 'fixture-protected-plan' } },
    { id: 'b', name: 'مدربة تجريبية', google_sheets: { '2027-01': 'fixture-healthy-plan' } },
  ];
  loadTrainers(db, trainers);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id) VALUES
    (1,'fixture:1','a','request','أرسل التقرير','2027-01-02T08:00:00Z',1),
    (2,'fixture:2','b','request','أرسلي العرض','2027-01-02T08:00:00Z',2);
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','تقرير تجريبي','2027-01-02T16:00:00Z'),(2,'b','عرض تجريبي','2027-01-02T16:00:00Z');`);
  const targets = sheetTargets(trainers);
  const affected = targets[0].spreadsheetId;
  const books = new Map(targets.map(({ trainer, spreadsheetId }) => [spreadsheetId, fakeWorkbook(trainer.name, 1, 2027).workbook]));
  const reads = [], writes = [];
  let now = new Date('2027-01-02T09:00:00Z');
  const api = {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  };
  const sync = (scheduled = true) => syncTrainerSheets(db, targets, api, now, () => now.getTime(),
    { recheckProtectedCells: scheduled });
  const observation = () => sheetSyncStatus(db, affected, now.getTime()).protectedPlanDeadlines;
  await sync();
  const deadline = books.get(affected).sheets[0].data[0].rowData[5].values[2];
  deadline.userEnteredValue = { stringValue: 'fixture manual deadline' };
  db.exec("UPDATE tasks SET due_at='2027-01-02T17:00:00Z' WHERE id=1");
  await sync();
  assert.deepEqual(observation(), { count: 1, cells: ['C6'] });

  now = new Date('2027-01-02T09:59:59Z');
  await sync();
  assert.equal(reads.length, 3);
  now = new Date('2027-01-02T10:00:00Z');
  await sync(false);
  assert.equal(reads.length, 3, 'ordinary runs do not poll an unchanged file');
  await sync();
  assert.deepEqual(reads.slice(3), [affected]);
  assert.deepEqual(observation(), { count: 1, cells: ['C6'] });
  const marker = deadline.note;
  assert.equal(deadline.userEnteredValue.stringValue, 'fixture manual deadline');

  deadline.userEnteredValue = { stringValue: '2027-01-02 19:00' };
  now = new Date('2027-01-02T11:00:00Z');
  await sync();
  assert.equal(observation(), undefined);
  assert.equal(deadline.note, marker, 'the repaired cell remains manually owned');
  now = new Date('2027-01-02T12:00:00Z');
  await sync();
  assert.deepEqual(reads.slice(3), [affected, affected]);
  assert.deepEqual(writes, targets.map(target => target.spreadsheetId));
});

test('/sync names the first three protected plan cells and counts the rest', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'أحمد التجريبي', google_sheets: { '2026-01': 'sample-many-plan-cells' } };
  loadTrainers(db, [trainer]);
  const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a','تكليف خاص تجريبي',?)");
  const request = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
    VALUES (?,?,'a','request','recorded',?,'أرسل التقرير','2026-01-02T08:00:00Z')`);
  for (const [id, day] of ['02', '03', '16', '17'].entries()) {
    task.run(id + 1, `2026-01-${day}T12:00:00Z`);
    request.run(id + 1, `fixture:${id}`, id + 1);
  }
  const now = new Date('2026-01-02T09:00:00Z');
  const { workbook } = fakeWorkbook(trainer.name, 1, 2026);
  const rows = workbook.sheets[0].data[0].rowData;
  let writes = 0;
  const api = {
    async read() { return structuredClone(workbook); },
    async write(_id, changes) { writes++; applyCellChanges(workbook, changes); },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  await sync();
  const deadlines = [5, 6, 17, 18].map(index => rows[index].values[2]);
  for (const deadline of deadlines) {
    assert.ok(deadline.note);
    deadline.userEnteredValue = { stringValue: 'موعد يدوي خاص تجريبي' };
  }
  const before = structuredClone(deadlines);
  db.exec("UPDATE tasks SET due_at=replace(due_at, 'T12:', 'T13:')");
  await sync();
  assert.equal(writes, 1);
  assert.deepEqual([5, 6, 17, 18].map(index => rows[index].values[2]), before);
  assert.deepEqual(sheetSyncStatus(db, 'sample-many-plan-cells', now.getTime()).protectedPlanDeadlines,
    { count: 4, cells: ['C6', 'C7', 'C18'] });

  const message = { message_id: 101, text: '/sync 2026-01 id a', chat: { id: 7, type: 'private' } };
  let report;
  await sendSyncReport(db, [trainer], message, parseSyncRequest(message), async reply => { report = reply; }, () => now.getTime());
  assert.match(report, /عند آخر قراءة: 4 \(C6، C7، C18، و1 أخرى\)/u);
  assert.doesNotMatch(report, /C19|خاص تجريبي|15:00|sample-many-plan-cells/u);
});

for (const damagedStale of [false, true]) test(
  `/sync keeps unreadable plan observations until a successful scheduled recheck (old deadline=${damagedStale})`, async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'أحمد التجريبي', google_sheets: { '2026-01': 'sample-invalid-observation' } },
    { id: 'b', name: 'سارة التجريبية', google_sheets: { '2026-01': 'sample-healthy-observation' } },
  ];
  loadTrainers(db, trainers);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
    VALUES(1,'sample:1','a','request','recorded',1,'أرسل التقرير','2026-01-02T08:00:00Z'),
          (2,'sample:2','b','request','recorded',2,'أرسل العرض','2026-01-02T08:00:00Z');
    INSERT INTO tasks(id,trainer_id,title,due_at)
    VALUES(1,'a','تقرير تجريبي','2026-01-02T12:00:00Z'),(2,'b','عرض تجريبي','2026-01-02T12:00:00Z');`);
  let now = new Date('2026-01-02T09:00:00Z');
  const targets = sheetTargets(trainers);
  const books = new Map(targets.map(({ spreadsheetId, trainer }) => [spreadsheetId, fakeWorkbook(trainer.name, 1, 2026).workbook]));
  const reads = [], writes = [];
  const affected = targets[0].spreadsheetId;
  let fail = false;
  const api = {
    async read(id) {
      reads.push(id);
      if (fail && id === affected) throw new ProviderRequestError('Synthetic Sheets read', 503, 60);
      return structuredClone(books.get(id));
    },
    async write(id, changes) { writes.push(id); applyCellChanges(books.get(id), changes); },
  };
  const sync = () => syncTrainerSheets(db, targets, api, now, () => now.getTime(), { recheckProtectedCells: true });
  await sync();
  const key = 'google_sheets_status:' + affected;
  const status = () => db.prepare('SELECT value FROM settings WHERE key=?').get(key).value;
  const damaged = { count: 1, cells: ['C6'], afterConfirmedInsert: 'private fixture receipt' };
  const valid = { count: 1, cells: ['C77'], afterConfirmedInsert: true };
  db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({
    ...JSON.parse(status()),
    lastSuccess: now.toISOString(),
    protectedPlanDeadlines: damagedStale ? valid : damaged,
    stalePlanDeadlines: damagedStale ? damaged : valid,
  }), key);
  const corrupt = status();
  let id = 100;
  const report = async text => {
    const message = { message_id: ++id, text, chat: { id: 7, type: 'private' } };
    let answer;
    await sendSyncReport(db, trainers, message, parseSyncRequest(message), async reply => { answer = reply; }, () => now.getTime());
    return answer;
  };
  const warning = /تعذّر قراءة سجلّ المواعيد المحمية/u;
  const all = await report('/sync 2026-01');
  assert.match(all, /أحمد التجريبي · 2026-01:[^\n]+آخر نجاح مؤكّد[^\n]+تعذّر قراءة سجلّ المواعيد المحمية/u);
  assert.match(all, /سارة التجريبية · 2026-01:[^\n]+آخر نجاح مؤكّد/u);
  assert.doesNotMatch(all, /private fixture|sample-invalid|C6/u);
  assert.match(all, /بعد إدراج الصفوف المؤكّد: 1 \(C77\)/u);
  assert.ok(all.includes(damagedStale ? 'مواعيد في الخطة لم تُحدَّث' : 'مواعيد قديمة بقيت للمراجعة'));
  assert.doesNotMatch(await report('/sync 2026-01 id b'), warning);
  assert.doesNotMatch(await report('/sync 2026-02 id a'), warning);
  now = new Date('2026-01-02T09:59:59Z');
  await sync();
  assert.equal(status(), corrupt, 'status and early checks leave the unreadable observation alone');
  assert.deepEqual([reads.length, writes.length], [2, 2]);
  now = new Date('2026-01-02T10:00:00Z');
  fail = true;
  await assert.rejects(sync(), /HTTP 503/u);
  assert.match(await report('/sync 2026-01 id a'), warning);
  assert.doesNotMatch(status(), /private fixture|C6/u);
  assert.match(await report('/sync 2026-01 id a'), /C77/u);

  fail = false;
  now = new Date('2026-01-02T10:00:59Z');
  await sync();
  assert.deepEqual(reads.slice(2), [affected]);
  assert.match(await report('/sync 2026-01 id a'), warning);
  now = new Date('2026-01-02T10:01:00Z');
  await sync();
  now = new Date('2026-01-02T11:02:00Z');
  await sync();
  assert.doesNotMatch(await report('/sync 2026-01 id a'), /تعذّر قراءة سجلّ المواعيد المحمية|C77/u);
  assert.deepEqual(reads.slice(2), [affected, affected]);
  assert.equal(writes.length, 2, 'reconstruct the observation without repeating the original writes');
});

for (const stale of [false, true]) for (const loseReceipt of [false, true]) test(
  `/sync positions track confirmed plan row insertions (old deadline=${stale}, lost receipt=${loseReceipt})`, async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرب تجريبي', google_sheets: { '2026-01': 'fake-shifted-plan' } };
  loadTrainers(db, [trainer]);
  const insert = (id, day, deadline) => {
    db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
      VALUES (?,?,'a','request','recorded',?,'أرسل التقرير',?)`).run(id, `task:${id}`, id, `2026-01-${day}T08:00:00Z`);
    db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a','تقرير تجريبي',?)").run(id, deadline);
  };
  insert(1, '10', '2026-01-10T12:00:00Z');
  const now = new Date('2026-01-02T09:00:00Z');
  const { workbook } = fakeWorkbook(trainer.name, 1, 2026);
  const rows = workbook.sheets[0].data[0].rowData;
  for (const index of [5, 6, 7]) rows[index] = row({}, cell('صف يدوي'));
  let lose = false;
  const inserts = [];
  const api = {
    async read() { return structuredClone(workbook); },
    async write(_id, requests) {
      for (const request of requests) {
        if (request.insertDimension) {
          const { startIndex, endIndex, sheetId, dimension } = request.insertDimension.range;
          assert.equal(sheetId, 0);
          assert.equal(dimension, 'ROWS');
          inserts.push(startIndex);
          rows.splice(startIndex, 0, ...Array.from({ length: endIndex - startIndex }, () => row()));
        } else if (request.copyPaste) assert.equal(request.copyPaste.pasteType, 'PASTE_FORMAT');
        else applyCellChanges(workbook, [request]);
      }
      if (lose) {
        lose = false;
        throw new Error('synthetic response lost after applying writes');
      }
    },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  await sync();
  assert.equal(rows[11].values[2].userEnteredValue.stringValue, '2026-01-10 14:00');
  if (stale) rows[11].values[2].note += '|تعديل يدوي خاص تجريبي';
  else rows[11].values[2].userEnteredValue = { stringValue: 'تعديل يدوي خاص تجريبي' };
  const protectedCell = structuredClone(rows[11].values[2]);
  if (stale) rows[11].values[3].note += '|تعديل يدوي خاص تجريبي';
  else rows[11].values[3].userEnteredValue = { formulaValue: '=1+1' };
  const protectedStatus = structuredClone(rows[11].values[3]);
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1')
    .run(stale ? '2026-02-10T13:00:00Z' : '2026-01-10T13:00:00Z');
  insert(2, '03', '2026-01-03T15:00:00Z');
  lose = loseReceipt;
  if (loseReceipt) await assert.rejects(sync(), /synthetic response lost/u);
  else await sync();
  assert.deepEqual(inserts, [7]);
  assert.deepEqual(rows[12].values[2], protectedCell);
  assert.deepEqual(rows[12].values[3], protectedStatus);

  const read = () => sheetSyncStatus(db, 'fake-shifted-plan', now.getTime());
  const observation = () => read()[stale ? 'stalePlanDeadlines' : 'protectedPlanDeadlines'];
  const label = stale ? 'مواعيد قديمة بقيت للمراجعة' : 'مواعيد في الخطة لم تُحدَّث';
  let id = 100;
  const report = async () => {
    const message = { message_id: ++id, text: '/sync 2026-01 id a', chat: { id: 7, type: 'private' } };
    let text;
    await sendSyncReport(db, [trainer], message, parseSyncRequest(message), async reply => { text = reply; }, () => now.getTime());
    return text;
  };
  if (loseReceipt) {
    assert.equal(read().pendingWrite, true);
    assert.deepEqual(observation(), { count: 1, cells: ['C12'] });
    assert.deepEqual(read()[stale ? 'stalePlanStatuses' : 'protectedPlanStatuses'], { count: 1, cells: ['D12'] });
    const pending = await report();
    assert.ok(pending.includes(label));
    assert.match(pending, /C12[^\n]+المواقع من آخر فحص قبل الكتابة غير المؤكّدة/u);
    assert.doesNotMatch(pending, /C13/u);
    await sync();
    assert.deepEqual(inserts, [7], 'a fresh read confirms the row without another insertion');
  }
  assert.deepEqual(observation(), {
    count: 1, cells: ['C13'], ...(!loseReceipt ? { afterConfirmedInsert: true } : {}),
  });
  assert.deepEqual(read()[stale ? 'stalePlanStatuses' : 'protectedPlanStatuses'], { count: 1, cells: ['D13'], ...(!loseReceipt ? { afterConfirmedInsert: true } : {}) });
  const verified = await report();
  assert.ok(verified.includes(label));
  assert.match(verified, /C13/u);
  assert.match(verified, stale ? /حالات تسليم قديمة بقيت للمراجعة[^\n]+D13/u : /حالات تسليم في الخطة تختلف[^\n]+D13/u);
  assert.doesNotMatch(verified, /C12|خاص تجريبي|2026-01-10|fake-shifted-plan|المواقع من آخر فحص/u);
});

test('plan reconciliation preserves manual note lines when updating and moving a managed task', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرب تجريبي', google_sheets: {
    '2027-01': 'fixture-plan-january', '2027-02': 'fixture-plan-february',
  } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id)
    VALUES(1,'fixture:annotated-plan','a','request','أرسل التقرير','2027-01-02T08:00:00Z',1);
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','تقرير تجريبي','2027-01-03T15:00:00Z');`);
  const targets = sheetTargets([trainer]);
  const books = new Map(targets.map(({ spreadsheetId, month }) =>
    [spreadsheetId, fakeWorkbook(trainer.name, Number(month.slice(-2)), 2027).workbook]));
  const planRows = id => books.get(id).sheets[0].data[0].rowData;
  const writes = [];
  const sync = () => syncTrainerSheets(db, targets, {
    async read(id) { return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  }, new Date('2027-01-02T09:00:00Z'));

  await sync();
  const original = planRows('fixture-plan-january').find(row => row.values[2]?.note?.includes('|plan:1|'));
  assert.ok(original);
  const [, title, deadline, status] = original.values;
  status.note += '|توضيح تجريبي في سطر الربط';
  const protectedStatus = structuredClone(status);
  const annotation = 'ملاحظة تجريبية | للسجل\nالسطر الثاني';
  const manualValue = { formulaValue: '=1+1' };
  const manualTitleNote = 'ملاحظة على الخلية المعدّلة';
  deadline.note += '\r\n' + annotation;
  title.note += '\n' + manualTitleNote;
  title.userEnteredValue = manualValue;

  db.exec("UPDATE tasks SET due_at='2027-01-03T16:00:00Z' WHERE id=1");
  await sync();
  assert.equal(deadline.userEnteredValue.stringValue, '2027-01-03 18:00');
  assert.match(deadline.note, /^متابعة المدربين\|plan:1\|[a-f0-9]{64}\r\n/u);
  assert.equal(deadline.note.split('\r\n')[1], annotation);
  assert.deepEqual(title.userEnteredValue, manualValue);

  db.exec("UPDATE tasks SET due_at='2027-02-03T16:00:00Z' WHERE id=1");
  await sync();
  assert.deepEqual(deadline, { note: annotation }, 'only the bot-managed value and marker are cleared');
  assert.deepEqual(title, { userEnteredValue: manualValue, note: manualTitleNote });
  assert.deepEqual(status, protectedStatus, 'ambiguous status marker is not changed');
  const moved = planRows('fixture-plan-february').find(row => row.values[2]?.note?.includes('|plan:1|'));
  assert.equal(moved?.values[2].userEnteredValue.stringValue, '2027-02-03 18:00');
  assert.doesNotMatch(moved.values[2].note, /ملاحظة/u, 'the annotation belongs to its original cell');
  const lastWrites = writes.length;
  await sync();
  assert.equal(writes.length, lastWrites, 'the detached manual notes are not rewritten');
});

test('sync reports a deadline retained in the old month without exposing its value', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرب تجريبي', google_sheets: {
    '2027-01': 'fixture-old-plan', '2027-02': 'fixture-new-plan',
  } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id)
    VALUES(1,'fixture:old-plan','a','request','نص تكليف تجريبي','2027-01-02T08:00:00Z',1);
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','عنوان تجريبي خاص','2027-01-03T15:00:00Z');`);
  const targets = sheetTargets([trainer]);
  const books = new Map(targets.map(({ spreadsheetId, month }) =>
    [spreadsheetId, fakeWorkbook(trainer.name, Number(month.slice(-2)), 2027).workbook]));
  const rows = id => books.get(id).sheets[0].data[0].rowData;
  let now = new Date('2027-01-02T09:00:00Z');
  const reads = [], writes = [];
  const sync = () => syncTrainerSheets(db, targets, {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  }, now, () => now.getTime(), { recheckProtectedCells: true });
  await sync();
  const original = rows('fixture-old-plan')[5].values;
  original[2].note += '|ملاحظة تجريبية خاصة';
  const retained = structuredClone(original[2]);
  db.exec("UPDATE tasks SET due_at='2027-02-03T16:00:00Z' WHERE id=1");
  await sync();

  assert.deepEqual(original[2], retained);
  assert.deepEqual(original[1], {});
  assert.equal(rows('fixture-new-plan')[5].values[2].userEnteredValue.stringValue, '2027-02-03 18:00');
  assert.deepEqual(sheetSyncStatus(db, 'fixture-old-plan', now.getTime()).stalePlanDeadlines, { count: 1, cells: ['C6'] });
  assert.equal(sheetSyncStatus(db, 'fixture-new-plan', now.getTime()).stalePlanDeadlines, undefined);
  const report = async (message_id, text = '/sync 2027-01 id a') => {
    let reply;
    const message = { message_id, chat: { id: 7, type: 'private' }, text };
    await sendSyncReport(db, [trainer], message, parseSyncRequest(message),
      async text => { reply = text; }, () => now.getTime());
    return reply;
  };
  const before = reads.length;
  const reply = await report(901);
  assert.match(reply, /مواعيد قديمة بقيت للمراجعة بسبب ملاحظة ربط غير واضحة[^\n]+C6/u);
  assert.doesNotMatch(reply, /ملاحظة تجريبية خاصة|عنوان تجريبي خاص|2027-01-03|fixture-old-plan/u);
  const both = await report(903, '/sync id a');
  assert.match(both, /الملفات: 2 · بها مشكلة: 0/u);
  assert.match(both, /2027-01[^\n]+آخر نجاح مؤكّد[^\n]+مواعيد قديمة بقيت للمراجعة[^\n]+C6/u);
  assert.match(both, /2027-02[^\n]+آخر نجاح مؤكّد/u);
  const current = await report(904, '/sync 2027-02 id a');
  assert.doesNotMatch(current, /مواعيد قديمة بقيت للمراجعة|C6/u);
  assert.equal(db.prepare('SELECT due_at FROM tasks WHERE id=1').get().due_at, '2027-02-03T16:00:00Z');
  assert.equal(reads.length, before);

  original[2].note = 'ملاحظة تجريبية بعد إزالة الربط';
  now = new Date('2027-01-02T10:00:00Z');
  const beforeWrites = writes.length;
  await sync();
  assert.deepEqual(reads.slice(before), ['fixture-old-plan']);
  assert.equal(writes.length, beforeWrites);
  assert.doesNotMatch(await report(902), /مواعيد قديمة بقيت للمراجعة/u);
});

test('/sync counts implicit KPI months using the same Jerusalem timestamp as reconciliation', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'أحمد التجريبي', google_sheets: { '2026-12': 'fixture-linked-december' } };
  const offline = { id: 'b', name: 'سارة التجريبية' };
  loadTrainers(db, [trainer, offline]);
  const insert = db.prepare(`INSERT INTO messages
    (message_key,original_text,original_at,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,?,'note',?)`);
  const december = '2026-12-31T21:59:59.000Z';
  const january = '2026-12-31T22:00:00.000Z';
  const badDate = '2026-02-30T12:00:00.000Z';
  const score = 'تقييم جودة الشرح للأسبوع ٢: ٧٧٪.\nملاحظة تجريبية خاصة';
  insert.run('kpi:jan', score, january, january, 'a', 'recorded');
  insert.run('kpi:dec', score, december, january, 'a', 'recorded');
  insert.run('kpi:fallback', score, badDate, january, 'a', 'recorded');
  insert.run('kpi:invalid-time', score, badDate, badDate, 'a', 'recorded');
  insert.run('kpi:pending', score, january, january, 'a', 'pending');
  insert.run('kpi:offline', score, january, january, 'b', 'recorded');
  insert.run('kpi:invalid-month', 'تقييم جودة الشرح للأسبوع ٢، شهر ٢٠٢٦-١٣: ٨٨٪.', january, january, 'a', 'recorded');
  const now = new Date('2026-12-31T22:10:00.000Z');
  const report = async (message_id, text, trainers = [trainer, offline]) => {
    const message = { message_id, text, chat: { id: 7, type: 'private' } };
    let output;
    await sendSyncReport(db, trainers, message, parseSyncRequest(message), async value => { output = value; },
      () => now.getTime());
    assert.doesNotMatch(output, /ملاحظة تجريبية خاصة|٧٧٪|٨٨٪|fixture-linked/u);
    return output;
  };

  const januaryReport = await report(301, '/sync ٢٠٢٧-٠١ id a');
  assert.match(januaryReport, /مدخلات تقييم بلا ملف شهر مرتبط[^\n]*\n• أحمد التجريبي · 2027-01: 2/u);
  assert.doesNotMatch(await report(302, '/sync ٢٠٢٦-١٢'), /مدخلات تقييم بلا ملف شهر مرتبط/u);
  assert.doesNotMatch(await report(303, '/sync id b'), /مدخلات تقييم بلا ملف شهر مرتبط/u);
  assert.doesNotMatch(await report(304, '/sync ٢٠٢٧-٠١', [{ ...trainer,
    google_sheets: { ...trainer.google_sheets, '2027-01': 'fixture-linked-january' } }, offline]),
  /مدخلات تقييم بلا ملف شهر مرتبط/u);
  assert.equal(db.prepare('SELECT count(*) AS count FROM messages').get().count, 7);
});

for (const malformed of [false, true]) test(
  `repairing a cross-month KPI timestamp preserves the manually edited score formula (malformed marker: ${malformed})`, async t => {
  const db = openDb();
  t.after(() => db.close());
  const old = 'fixture-kpi-fallback-january', target = 'fixture-kpi-source-december';
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2026-12': target, '2027-01': old } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,original_at,received_at) VALUES
    (1,'synthetic:score','a','note','recorded','تقييم جودة الشرح للأسبوع ٤: ٨٢٪','2026-12-32T21:59:00Z','2026-12-31T22:10:00Z');`);
  const jan = fakeWorkbook(trainer.name, 1, 2027), dec = fakeWorkbook(trainer.name, 12, 2026);
  const books = new Map([[old, jan], [target, dec]]);
  const values = book => book.weeks[3].data[0].rowData[7].values;
  const reads = [], writes = [];
  let wall = Date.parse('2026-12-31T22:15:00Z');
  const api = {
    async read(id) { reads.push(id); return structuredClone(books.get(id).workbook); },
    async write(id, changes) { writes.push(id); applyCellChanges(books.get(id).workbook, changes); },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, new Date(wall), () => wall,
    { recheckProtectedCells: true });
  let messageId = 20;
  const report = async text => {
    const message = { message_id: messageId++, text, chat: { id: 7, type: 'private' } };
    let result;
    await sendSyncReport(db, [trainer], message, parseSyncRequest(message), async value => { result = value; }, () => wall);
    assert.doesNotMatch(result, /fixture-kpi|٨٢٪|SUM|ملاحظة خاصة|synthetic broken marker/u);
    return result;
  };

  await sync();
  assert.deepEqual(writes, [old]);
  const prior = values(jan)[3];
  assert.equal(prior.userEnteredValue.numberValue, 0.82);
  assert.deepEqual(values(dec)[3], {});
  const manual = { userEnteredValue: { formulaValue: '=SUM(0.4,0.5)' }, note: 'ملاحظة خاصة أضافها المشرف' };
  prior.userEnteredValue = manual.userEnteredValue;
  prior.note += '\n' + manual.note;
  // A scheduled recheck is driven by an observation, not polling every
  // healthy workbook. An independent valid note changes January's inputs.
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,received_at)
    VALUES(2,'synthetic:later','a','note','recorded','تقييم جودة التلاخيص للأسبوع ٤: ٧٠٪','2026-12-31T22:20:00Z')`);
  wall += 5 * 60_000;
  await sync();
  assert.deepEqual(writes, [old, old]);
  assert.match(await report('/sync 2027-01 id a'), /أُبقيت خانات تقييم محمية[^\n]+D8/u);
  assert.ok(prior.note.startsWith('متابعة المدربين|'), 'the formula is protected while the evaluation still belongs here');

  if (malformed) prior.note = prior.note.replace(/^(متابعة المدربين\|kpi:\d+\|)[a-f0-9]{64}/u,
    '$1synthetic broken marker');
  const beforeMove = structuredClone(prior);
  // Simulate a verified archive repair, not a rewrite of the original note.
  const beforeRepair = db.prepare('SELECT original_text,received_at FROM messages WHERE id=1').get();
  db.prepare('UPDATE messages SET original_at=? WHERE id=1').run('2026-12-31T21:59:59Z');
  wall += 60_000;
  await sync();
  assert.deepEqual(writes.slice(2).sort(), malformed ? [target] : [old, target].sort());
  assert.deepEqual(prior, malformed ? beforeMove : manual, 'an unreadable marker is kept, but a valid one is detached');
  assert.equal(values(dec)[3].userEnteredValue.numberValue, 0.82);
  assert.equal(jan.weeks[3].data[0].rowData[8].values[3].userEnteredValue.numberValue, 0.7);
  assert.deepEqual(values(dec)[4], dec.formula);
  assert.deepEqual(values(jan)[4], jan.formula);
  assert.deepEqual(db.prepare('SELECT original_text,received_at FROM messages WHERE id=1').get(), beforeRepair);
  const reportAfter = await report('/sync id a');
  assert.match(reportAfter, /الملفات: 2 · بها مشكلة: 0/u);
  const stale = /درجات قديمة بقيت للمراجعة بسبب ملاحظة ربط غير واضحة[^\n]+D8 \(الأسبوع 4\)/u;
  if (malformed) {
    assert.match(reportAfter, /2027-01[^\n]+درجات قديمة بقيت للمراجعة/u);
    assert.match(reportAfter, stale);
    assert.doesNotMatch(reportAfter, /أُبقيت خانات تقييم محمية/u);
    assert.doesNotMatch(await report('/sync 2026-12 id a'), /درجات قديمة بقيت للمراجعة|D8/u);
    assert.deepEqual(sheetSyncStatus(db, old, wall).protectedScores, [{ week: 4, cell: 'D8', staleMalformed: true }]);
    prior.note = manual.note;
    assert.match(await report('/sync 2027-01 id a'), stale, 'the report waits for a scheduled read');
    const beforeCheck = [reads.length, writes.length];
    wall += 60 * 60_000;
    await sync();
    assert.deepEqual(reads.slice(beforeCheck[0]), [old], 'only the workbook with the saved warning is re-read');
    assert.equal(writes.length, beforeCheck[1], 'confirming the manual repair does not write either workbook');
    assert.deepEqual(prior, manual);
    assert.doesNotMatch(await report('/sync id a'), /درجات قديمة بقيت للمراجعة|D8/u);
  } else {
    assert.doesNotMatch(reportAfter, /خانات تقييم محمية|درجات قديمة بقيت للمراجعة|D8/u);
  }
  const beforeNext = [reads.length, writes.length];
  await sync();
  assert.deepEqual([reads.length, writes.length], beforeNext);
});

test('linking the missing KPI month recovers saved evaluations after a failed first read', async t => {
  const db = openDb();
  t.after(() => db.close());
  const oldId = 'fixture-old-december', newId = 'fixture-new-january';
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2026-12': oldId } };
  loadTrainers(db, [trainer]);
  const insert = db.prepare(`INSERT INTO messages(message_key,original_text,original_at,received_at,trainer_id,type,review)
    VALUES (?,?,?,'2026-12-31T22:10:00Z','a','note','recorded')`);
  insert.run('synthetic:old', 'تقييم جودة الشرح للأسبوع ٤: ٧٦٪', '2026-12-31T21:59:59Z');
  insert.run('synthetic:new', 'تقييم جودة الشرح للأسبوع ١: ٨١٪\nتفصيل تجريبي خاص', '2026-12-31T22:00:00Z');
  insert.run('synthetic:fallback', 'تقييم جودة التلاخيص للأسبوع ٢: ٨٥٪', '2026-02-30T10:00:00Z');
  const archived = () => db.prepare('SELECT message_key,original_text,original_at,received_at,review FROM messages ORDER BY id').all();
  const originalRecords = archived();
  const oldBook = fakeWorkbook(trainer.name, 12, 2026), newBook = fakeWorkbook(trainer.name, 1, 2027);
  const books = new Map([[oldId, oldBook], [newId, newBook]]);
  const workbookCell = (book, week, row) => book.weeks[week - 1].data[0].rowData[row].values;
  const manualScore = { ...cell(0.91), note: 'إدخال يدوي تجريبي' };
  workbookCell(newBook, 1, 8)[3] = structuredClone(manualScore);
  let now = new Date('2026-12-31T22:11:00Z');
  let failNew = true;
  const reads = [], writes = [];
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), {
    async read(id) {
      reads.push(id);
      if (id === newId && failNew) throw new ProviderRequestError('Synthetic workbook rejection', 403);
      return structuredClone(books.get(id).workbook);
    },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id).workbook, requests); },
  }, now, () => now.getTime());
  const report = async (message_id, month) => {
    const message = { message_id, text: '/sync ' + month, chat: { id: 7, type: 'private' } };
    let output;
    await sendSyncReport(db, [trainer], message, parseSyncRequest(message), async reply => { output = reply; },
      () => now.getTime());
    assert.doesNotMatch(output, /تفصيل تجريبي خاص|إدخال يدوي تجريبي|fixture-old|fixture-new|٨١٪|٨٥٪/u);
    return output;
  };

  assert.match(await report(810, '2027-01'), /مدخلات تقييم بلا ملف شهر مرتبط[^\n]*\n• مدرّب تجريبي · 2027-01: 2/u);
  await sync();
  assert.deepEqual([reads, writes], [[oldId], [oldId]]);
  assert.deepEqual(workbookCell(oldBook, 4, 7)[3].userEnteredValue, { numberValue: 0.76 });
  const oldSnapshot = structuredClone(oldBook.workbook);
  const emptyJanuary = structuredClone(newBook.workbook);

  trainer.google_sheets['2027-01'] = newId;
  assert.match(await report(811, '2027-01'), /بلا نتيجة مسجّلة: 1/u);
  await assert.rejects(sync(), /403/u);
  assert.deepEqual(reads, [oldId, newId]);
  assert.deepEqual(writes, [oldId]);
  assert.deepEqual(newBook.workbook, emptyJanuary);
  const failed = await report(812, '2027-01');
  assert.match(failed, /تعذّرت قراءة الملف[^\n]+لا يوجد نجاح مؤكّد بعد/u);
  assert.doesNotMatch(failed, /مدخلات تقييم بلا ملف شهر مرتبط|آخر نجاح مؤكّد/u);
  assert.deepEqual(archived(), originalRecords);

  failNew = false;
  now = new Date('2026-12-31T22:12:00Z');
  await sync();
  await sync();
  assert.deepEqual(reads, [oldId, newId, newId]);
  assert.deepEqual(writes, [oldId, newId]);
  assert.deepEqual(oldBook.workbook, oldSnapshot);
  assert.deepEqual(workbookCell(newBook, 1, 7)[3].userEnteredValue, { numberValue: 0.81 });
  assert.deepEqual(workbookCell(newBook, 2, 8)[3].userEnteredValue, { numberValue: 0.85 });
  assert.deepEqual(workbookCell(newBook, 1, 7)[4], newBook.formula);
  assert.deepEqual(workbookCell(newBook, 1, 7)[5], newBook.manual);
  assert.deepEqual(workbookCell(newBook, 1, 8)[3], manualScore);
  const restored = await report(813, '2027-01');
  assert.match(restored, /آخر نجاح مؤكّد: 2027-01-01 00:12/u);
  assert.doesNotMatch(restored, /مدخلات تقييم بلا ملف شهر مرتبط|تعذّرت قراءة الملف/u);
  assert.deepEqual(archived(), originalRecords);
});

test('an explicit KPI month without a workbook reports archive dates that also need review', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-unlinked-kpi-draft-'));
  const filename = join(dir,'tracker.sqlite');
  const db = openDb(filename);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const trainers = [{ id: 'a', name: 'أحمد التجريبي' }, { id: 'b', name: 'سارة التجريبية' }];
  loadTrainers(db, trainers);
  const put = db.prepare(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review)
    VALUES(?,?,?,?,?,?,'note','recorded')`);
  const note = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٦٪';
  put.run(1, 'fixture:1', note, '2026-02-30T10:00:00Z', '2026-02-30T10:00:00Z', 'a');
  put.run(2, 'fixture:2', note, '2026-02-30T10:00:00Z', '2026-12-20T10:00:00Z', 'a');
  put.run(3, 'fixture:3', note, null, '2026-02-30T10:00:00Z', 'b');
  const before = db.prepare('SELECT * FROM messages ORDER BY id').all();
  let message_id = 150;
  const report = async (month, localId) => {
    let output;
    await sendSyncReport(db, trainers, { message_id: message_id++, chat: { id: 7 } }, { month, localId },
      async text => { output = text; }, () => Date.parse('2027-01-02T09:00:00Z'));
    return output;
  };
  const result = await report('2026-12', 'a');
  assert.match(result, /أحمد التجريبي · 2026-12: 2 · تواريخ محفوظة تحتاج مراجعة: 1/u);
  assert.match(result, /ربط الملف وحده لا يكفي/u);
  assert.match(result, /\/kpicard 1\b/u);
  assert.doesNotMatch(result, /\/kpicard [23]\b/u);
  assert.doesNotMatch(await report('2026-12', undefined), /\/kpicard/u);
  const setDraft = db.prepare('UPDATE messages SET draft=? WHERE id=?');
  const draft = id => JSON.stringify({ type: 'note', trainer_id: id, task_id: null, fixture: 'private draft text' });
  setDraft.run(draft('a'), 2);
  assert.doesNotMatch(await report('2026-12', 'a'), /لمراجعة مسودّات هذا المدرّب/u, 'a valid archive date needs no shortcut');
  setDraft.run(null, 2);
  setDraft.run(draft('a'), 1);
  setDraft.run(draft('b'), 3);
  const savedDrafts = db.prepare('SELECT * FROM messages ORDER BY id').all();
  const withDraft = await report('2026-12', 'a');
  assert.match(withDraft, /تواريخ محفوظة تحتاج مراجعة: 1/u);
  assert.doesNotMatch(withDraft, /\/kpicard/u);
  const follows = withDraft.match(/لمراجعة مسودّات هذا المدرّب: (\/pending تصحيح id a)(?:\n|$)/u)?.[1];
  assert.ok(follows);
  assert.doesNotMatch(withDraft, /سارة|٨٦٪|2026-02-30|private draft text/u);
  assert.doesNotMatch(await report('2026-12', undefined), /لمراجعة مسودّات هذا المدرّب/u);
  assert.doesNotMatch(await report(undefined, 'a'), /لمراجعة مسودّات هذا المدرّب/u);
  const review = [];
  const now = new Date('2027-01-02T09:00:00Z');
  await run({ filename, trainers, now, clock: () => now.getTime(), config: { chatId: 7, coordinatorId: 7 },
    update: { message: { message_id: 199, text: follows, from: { id: 7 }, chat: { id: 7, type: 'private' } } },
    api: {
      async send(text) { review.push(text); },
      async card() { assert.fail('review must only send the list'); },
      async upload() { assert.fail('review must not export'); },
      get sheets() { assert.fail('review must not read a workbook'); },
    },
  });
  assert.equal(review.length, 1);
  assert.match(review[0], /\/correction 1\b/u);
  assert.doesNotMatch(review[0], /\/correction 3\b|سارة|٨٦٪|private draft text/u);
  assert.deepEqual(db.prepare('SELECT * FROM messages ORDER BY id').all(), savedDrafts);
  setDraft.run(null, 1);
  setDraft.run(null, 3);
  assert.doesNotMatch(result, /سارة|٨٦٪|2026-02-30|جودة الشرح/u);
  assert.doesNotMatch(await report('2026-11', 'a'), /تواريخ محفوظة تحتاج مراجعة/u);
  assert.deepEqual(db.prepare('SELECT * FROM messages ORDER BY id').all(), before);

  for (const id of [8, 6, 4]) put.run(id, 'fixture:' + id, note, null, '2026-02-30T10:00:00Z', 'a');
  const capped = await report('2026-12', 'a');
  assert.match(capped, /تواريخ محفوظة تحتاج مراجعة: 4/u);
  const links = Array.from(capped.matchAll(/\/kpicard (\d+)/gu), match => match[0]);
  assert.deepEqual(links, ['/kpicard 1', '/kpicard 4']);
  assert.doesNotMatch(capped, /٨٦٪|2026-02-30|جودة الشرح/u);
  const opened = [];
  const api = { async card(_, card) { opened.push(card.text); return 401; } };
  const command = (message_id, from, type) => handleUpdate(db, { message: {
    message_id, text: links[1], from: { id: from }, chat: { id: 7, type },
  } }, { chatId: 7, coordinatorId: 7 }, api, new Date('2027-01-02T09:00:00Z'));
  await command(201, 8, 'private');
  await command(202, 7, 'group');
  assert.deepEqual(opened, []);
  await command(203, 7, 'private');
  await command(203, 7, 'private');
  assert.equal(opened.length, 1);
  assert.match(opened[0], /رسالة #4[^]*تاريخه المحفوظ غير صالح/u);
  assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=4').get().original_text, note);
});

test('a private coordinator can preview, confirm and undo a hold for one invalid KPI timestamp', async t => {
  const { renderCard } = require('../src/cards');
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-kpi-hold-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainer = { id: 'a', name: 'مدرب تجريبي', google_sheets: { '2026-12': 'fixture-kpi-month' } };
  const db = openDb(filename);
  t.after(() => db.close());
  loadTrainers(db, [trainer]);
  const put = db.prepare(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review)
    VALUES(?,?,?,?,'2026-02-30T10:00:00Z','a','note','recorded')`);
  put.run(41, 'fixture-old', 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪', 'bad date');
  put.run(42, 'fixture-corrected', 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٢٪', '2027-01-01T10:00:00Z');
  const now = new Date('2027-01-01T11:00:00Z');
  const messages = [], events = [];
  const api = {
    async send(text) { messages.push(text); },
    async card() { events.push('card'); assert.fail('hold must not refresh cards'); },
    async upload() { events.push('upload'); assert.fail('hold must not start an export'); },
    sheets: {
      async read() { events.push('read'); assert.fail('hold must not start a workbook read'); },
      async write() { events.push('write'); assert.fail('hold must not start a workbook write'); },
    },
  };
  const command = (message_id, text, options = {}) => run({
    filename, api, trainers: options.trainers ?? [trainer], now, clock: () => now.getTime(),
    config: { chatId: 7, coordinatorId: 7 },
    update: { message: { message_id, text, from: { id: options.actor ?? 7 },
      chat: { id: 7, type: options.type ?? 'private' }, ...options.extra } },
  });
  const receipt = () => db.prepare('SELECT value FROM settings WHERE key=?').get(kpiHoldKey(41))?.value;
  const archive = () => db.prepare('SELECT * FROM messages ORDER BY id').all();
  const original = archive();
  const card = id => renderCard(db, db.prepare('SELECT * FROM messages WHERE id=?').get(id)).text;
  const issue = /تعذّر ترتيب هذا التقييم لأن تاريخه المحفوظ غير صالح/u;
  const heldCard = /استُثني هذا التقييم من Google Sheets دون تعديل الرسالة الأصلية/u;
  assert.match(card(41), /فترة التقييم المحدّدة: 2026-12 · الأسبوع 4/u);
  assert.match(card(41), issue);
  assert.match(card(41), /إعادة التحويل لا تصلح تاريخ الرسالة الأصلية/u);
  assert.doesNotMatch(card(42), issue);
  await command(10, '/kpihold 41 hold', { actor: 8 });
  await command(11, '/kpihold 41 hold', { type: 'group' });
  assert.deepEqual(messages, []);
  assert.deepEqual(events, []);

  await command(12, '/kpihold 42 hold');
  assert.match(messages.at(-1), /لا توجد بهذا الرقم/u);
  await command(65, '/kpihold 41 clear');
  assert.match(messages.at(-1), /لا يوجد استثناء فعّال/u);
  assert.equal(receipt(), undefined);
  await command(13, '/kpihold ٤١ hold');
  const hold = messages.at(-1).match(/\/kpihold 41 hold [a-f0-9]{16}/u)?.[0];
  assert.ok(hold);
  assert.match(messages.at(-1), /التقييم #41 · مدرب تجريبي · 2026-12/u);
  assert.doesNotMatch(messages.at(-1), /سيستبدل/u);
  assert.equal(receipt(), undefined);
  await command(64, hold.replace(/ (?=[a-f0-9]{16}$)/u, '\n'));
  assert.match(messages.at(-1), /سطر واحد/u);
  assert.equal(receipt(), undefined);
  assert.deepEqual(events, []);
  assert.deepEqual(archive(), original);
  assert.ok(messages.every(text => !/٨٠٪|٨٢٪|fixture-kpi-month|bad date/u.test(text)));

  const detached = { ...trainer, google_sheets: {} };
  const another = { id: 'b', name: 'مدرّب آخر', google_sheets: { '2026-12': 'fixture-other-month' } };
  await command(54, hold, { trainers: [detached, another] });
  const unavailable = messages.at(-1);
  assert.match(unavailable, /لم يُحفظ التغيير؛ لا يوجد ملف مرتبط بهذا الشهر/u);
  assert.match(unavailable, /بطاقة التقييم: \/kpicard 41$/u);
  assert.doesNotMatch(unavailable, /٨٠٪|٨٢٪|fixture-|[a-f0-9]{16}|\/kpihold/u);
  const toSync = unavailable.match(/حالة الشهر والمدرّب: (\/sync 2026-12 id a)$/mu)?.[1];
  assert.ok(toSync);
  await command(55, toSync, { trainers: [detached, another] });
  assert.match(messages.at(-1), /لا توجد ملفات Google Sheets مرتبطة لشهر 2026-12 للمدرّب مدرب تجريبي/u);
  assert.doesNotMatch(messages.at(-1), /مدرّب آخر|٨٠٪|٨٢٪|fixture-/u);
  assert.equal(receipt(), undefined);
  assert.deepEqual(archive(), original);
  assert.deepEqual(events, []);
  const remapped = { ...trainer, google_sheets: { '2026-12': 'fixture-remap' } };
  await command(14, hold, { trainers: [remapped] });
  assert.match(messages.at(-1), /لم يُحفظ التغيير[^]*بطاقة التقييم: \/kpicard 41$/u);
  assert.doesNotMatch(messages.at(-1), /٨٠٪|٨٢٪|fixture-|[a-f0-9]{16}/u);
  assert.equal(receipt(), undefined);
  const editNote = db.prepare('UPDATE messages SET draft=? WHERE id=?');
  const correction = '{"type":"note","trainer_id":"a","task_id":null,"fixture":"private edit"}';
  editNote.run(correction, 41);
  editNote.run(correction, 42); // A valid date still cannot qualify for this hint.
  const duringDraft = archive();
  for (const [id, text] of [[56, hold], [57, '/kpihold 41 clear']]) {
    await command(id, text);
    assert.match(messages.at(-1), /لم يُحفظ التغيير؛ ملاحظة التقييم قيد التصحيح[^]*\/pending تصحيح id a$/u);
    assert.doesNotMatch(messages.at(-1), /\/kpihold|\/kpicard|٨٠٪|private edit|[a-f0-9]{16}|fixture-/u);
    assert.equal(receipt(), undefined);
  }
  await command(58, '/kpihold 42 hold');
  assert.match(messages.at(-1), /لا توجد بهذا الرقم/u);
  assert.doesNotMatch(messages.at(-1), /\/pending تصحيح/u);
  await command(59, hold, { trainers: [] });
  assert.match(messages.at(-1), /لا توجد بهذا الرقم/u);
  assert.doesNotMatch(messages.at(-1), /\/pending تصحيح/u);
  assert.deepEqual(archive(), duringDraft);
  await command(60, '/pending تصحيح id a');
  assert.match(messages.at(-1), /\/correction 41\b/u);
  assert.doesNotMatch(messages.at(-1), /٨٠٪|private edit/u);
  assert.deepEqual(archive(), duringDraft);
  editNote.run(null, 41);
  editNote.run(null, 42);
  await command(61, '/kpihold 41 hold');
  const returned = messages.at(-1).match(/\/kpihold 41 hold [a-f0-9]{16}/u)?.[0];
  assert.ok(returned);
  await command(15, returned);
  assert.match(messages.at(-1), /استُثني التقييم #41/u);
  const saved = receipt();
  assert.equal(JSON.parse(saved).held, true);
  assert.match(card(41), heldCard);
  assert.doesNotMatch(card(41), issue);
  assert.doesNotMatch(card(41), /fixture-kpi-month|bad date|[a-f0-9]{64}/u);
  const sent = messages.length;
  await command(15, hold);
  assert.equal(messages.length, sent);
  assert.equal(receipt(), saved);
  assert.deepEqual(events, []);
  assert.deepEqual(archive(), original);

  const { workbook, weeks } = fakeWorkbook(trainer.name, 12, 2026);
  const writes = [];
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), {
    async read() { return structuredClone(workbook); },
    async write(id, requests) { writes.push(id); applyCellChanges(workbook, requests); },
  }, now, () => now.getTime());
  await sync();
  assert.deepEqual(writes, ['fixture-kpi-month']);
  assert.deepEqual(weeks[3].data[0].rowData[7].values[3].userEnteredValue, { numberValue: 0.82 });
  editNote.run(correction, 41);
  const heldDraft = archive();
  await sync();
  assert.equal(receipt(), saved, 'an unconfirmed draft does not override a matching archived hold');
  assert.deepEqual(archive(), heldDraft);
  assert.deepEqual(writes, ['fixture-kpi-month']);
  const { staleKpiHoldCounts } = require('../src/trainer-sheet-data');
  assert.deepEqual(staleKpiHoldCounts(db), { changed: 0, ineligible: 0 });
  await command(62, '/kpiholds 2026-12 id a');
  assert.match(messages.at(-1), /استثناءات تقييم فعّالة:[^]*قيد التصحيح[^\n]+\/pending تصحيح id a/u);
  assert.doesNotMatch(messages.at(-1), /\/kpihold 41 clear|٨٠٪|private edit/u);
  await command(63, '/sync 2026-12 id a', { trainers: [{ ...trainer, google_sheets: {} }] });
  assert.match(messages.at(-1), /استثناءات تقييم فعّالة: 1[^]*قيد التصحيح/u);
  assert.doesNotMatch(messages.at(-1), /تواريخ محفوظة تحتاج مراجعة|\/kpihold 41 clear/u);
  const setText = db.prepare('UPDATE messages SET original_text=? WHERE id=41');
  setText.run('تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٧٩٪');
  await assert.rejects(sync(), /Invalid date in recorded KPI note/u);
  assert.deepEqual(writes, ['fixture-kpi-month'], 'a changed archive cannot reuse the old hold');
  assert.equal(receipt(), saved, 'the mismatch is not an implicit deletion');
  assert.deepEqual(staleKpiHoldCounts(db), { changed: 1, ineligible: 0 });
  editNote.run(null, 41);
  await command(66, '/kpihold 41 clear');
  assert.match(messages.at(-1), /لم يعد يطابق التقييم الحالي[^]*لم يتغيّر السجل[^]*بطاقة التقييم: \/kpicard 41$/u);
  assert.doesNotMatch(messages.at(-1), /٧٩٪|٨٠٪|fixture-|[a-f0-9]{16}|\/kpihold/u);
  assert.equal(receipt(), saved, 'an old hold is preserved without offering a confirmation');
  const changedArchive = archive();
  await command(70, '/kpihold 41 hold');
  assert.match(messages.at(-1), /التأكيد سيستبدل سجلّ الاستثناء القديم الذي لم يعد يطابق التقييم الحالي؛ المعاينة لا تغيّره/u);
  assert.doesNotMatch(messages.at(-1), /٧٩٪|٨٠٪|fixture-|[a-f0-9]{64}/u);
  const stalePreview = messages.at(-1).match(/\/kpihold 41 hold [a-f0-9]{16}/u)?.[0];
  assert.ok(stalePreview);
  assert.equal(receipt(), saved);
  assert.deepEqual(archive(), changedArchive);
  assert.deepEqual(events, []);
  setText.run(original.find(row => row.id === 41).original_text);
  await sync();
  assert.equal(receipt(), saved);
  await command(71, stalePreview);
  assert.match(messages.at(-1), /هذه الرسالة مستثناة بالفعل/u);
  assert.equal(receipt(), saved, 'returning to the original note preserves the active hold');
  await command(23, '/sync 2026-12 id a');
  assert.match(messages.at(-1), /استثناءات تقييم فعّالة[^\n]*\n[^\n]+\/kpicard 41 · \/kpihold 41 clear/u);
  assert.doesNotMatch(messages.at(-1), /٨٠٪|٨٢٪|fixture-kpi-month/u);
  await command(24, '/sync 2027-01 id a');
  assert.doesNotMatch(messages.at(-1), /استثناءات تقييم فعّالة|\/kpicard 41|\/kpihold 41 clear/u);

  assert.match(card(41), heldCard);
  await command(29, '/sync 2026-12 id a', { trainers: [detached] });
  assert.match(messages.at(-1), /2026-12: 1(?:\n|$)/u);
  assert.match(messages.at(-1), /استثناءات تقييم فعّالة: 1[^]*الملف غير مرتبط/u);
  assert.doesNotMatch(messages.at(-1), /تواريخ محفوظة تحتاج مراجعة|٨٠٪|٨٢٪/u);
  assert.equal(receipt(), saved);
  await command(26, '/kpihold 41 hold', { trainers: [detached] });
  assert.match(messages.at(-1), /لا يوجد ملف مرتبط[^]*\/sync 2026-12 id a[^]*\/kpicard 41/u);
  assert.equal(receipt(), saved);
  await command(16, '/kpihold 41 clear', { trainers: [detached] });
  assert.match(messages.at(-1), /لا يوجد ملف مرتبط حاليًا/u);
  const undo = messages.at(-1).match(/\/kpihold 41 clear [a-f0-9]{16}/u)?.[0];
  assert.ok(undo);
  assert.equal(receipt(), saved);
  await command(27, undo);
  assert.match(messages.at(-1), /لم يُحفظ التغيير/u);
  assert.equal(receipt(), saved, 'relinking invalidates the detached preview');
  await command(28, undo, { trainers: [] });
  assert.match(messages.at(-1), /لا توجد بهذا الرقم/u);
  assert.equal(receipt(), saved, 'a removed trainer is not a valid scope for undo');
  await command(17, undo, { trainers: [detached] });
  assert.match(messages.at(-1), /أُلغي استثناء التقييم #41[^\n]+عند ربط الملف/u);
  const cleared = receipt();
  assert.equal(JSON.parse(cleared).held, false);
  await command(30, '/sync 2026-12 id a', { trainers: [detached] });
  assert.match(messages.at(-1), /2026-12: 2 · تواريخ محفوظة تحتاج مراجعة: 1/u);
  assert.doesNotMatch(messages.at(-1), /استثناءات تقييم فعّالة|٨٠٪|٨٢٪/u);
  assert.equal(receipt(), cleared);
  await command(18, hold);
  assert.match(messages.at(-1), /لم يُحفظ التغيير/u);
  assert.equal(receipt(), cleared);
  await assert.rejects(sync(), /Invalid date in recorded KPI note/u);
  assert.deepEqual(writes, ['fixture-kpi-month'], 'undo does not overwrite the confirmed workbook');
  await command(25, '/sync 2026-12 id a');
  assert.doesNotMatch(messages.at(-1), /استثناءات تقييم فعّالة|\/kpihold 41 clear/u);
  assert.match(messages.at(-1), /للمعاينة: \/kpihold 41 hold/u);
  assert.deepEqual(events, []);
  assert.deepEqual(archive(), original);

  await command(67, '/kpihold 41 clear');
  assert.match(messages.at(-1), /لا يوجد استثناء فعّال/u);
  await command(72, '/kpihold 41 hold');
  assert.match(messages.at(-1), /للتأكيد أرسل: \/kpihold 41 hold [a-f0-9]{16}/u);
  assert.doesNotMatch(messages.at(-1), /سيستبدل/u);
  assert.equal(receipt(), cleared);
  const damaged = '{fixture private malformed receipt';
  db.prepare('UPDATE settings SET value=? WHERE key=?').run(damaged, kpiHoldKey(41));
  for (const [id, text] of [[68, '/kpihold 41 clear'], [69, undo]]) {
    await command(id, text);
    assert.match(messages.at(-1), /تعذّرت قراءة سجلّ الاستثناء المحفوظ[^]*لم يتغيّر السجل[^]*بطاقة التقييم: \/kpicard 41$/u);
    assert.doesNotMatch(messages.at(-1), /٨٠٪|fixture|[a-f0-9]{16}|\/kpihold/u);
    assert.equal(receipt(), damaged);
  }
  assert.deepEqual(events, []);
  assert.deepEqual(archive(), original);
  await command(51, '/kpihold 41 hold');
  const replace = messages.at(-1).match(/\/kpihold 41 hold [a-f0-9]{16}/u)?.[0];
  assert.ok(replace);
  assert.match(messages.at(-1), /التأكيد سيستبدل سجلّ الاستثناء الذي تعذّرت قراءته؛ المعاينة لا تغيّره/u);
  assert.doesNotMatch(messages.at(-1), /٨٠٪|fixture|[a-f0-9]{64}/u);
  assert.equal(receipt(), damaged, 'preview leaves the malformed receipt unchanged');
  await command(52, hold); // A token issued against the original empty receipt.
  assert.match(messages.at(-1), /لم يُحفظ التغيير/u);
  assert.equal(receipt(), damaged);
  await command(53, replace);
  assert.match(messages.at(-1), /استُثني التقييم #41/u);
  assert.equal(JSON.parse(receipt()).held, true);
  assert.match(card(41), heldCard);
  assert.deepEqual(events, []);
  assert.deepEqual(archive(), original);
});

test('hold commands reject forwarded text, unsafe IDs and unsupported actions', () => {
  const { parseKpiHoldCommand } = require('../src/kpi-hold-input');
  assert.deepEqual(parseKpiHoldCommand({ message_id: 1, text: '/kpihold #٤١ hold' }),
    { noteId: 41, action: 'hold', token: undefined });
  assert.deepEqual(parseKpiHoldCommand({ message_id: 1, text: '/kpihold\t#٤١\u00a0hold' }),
    { noteId: 41, action: 'hold', token: undefined });
  for (const text of ['/kpihold -1 hold', '/kpihold 9007199254740992 hold', '/kpihold 41 delete',
    '/kpihold 41 clear ffff', '/kpihold 41 hold 1234567890abcdef extra', '/kpihold\n41 hold', '/kpihold 41\u2028hold']) {
    assert.deepEqual(parseKpiHoldCommand({ message_id: 1, text }), { noteId: null }, text);
  }
  assert.equal(parseKpiHoldCommand({ message_id: 1, text: '/kpihold 41 hold', forward_origin: {} }), null);
  assert.equal(parseKpiHoldCommand({ message_id: 1, text: '/kpihold 41 hold', forward_date: 1 }), null);
});

test('/sync lists only scoped active KPI holds and caps undo previews', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'أحمد التجريبي', google_sheets: { '2026-12': 'fixture-private-december' } },
    { id: 'b', name: 'سارة التجريبية', google_sheets: { '2027-01': 'fixture-private-january' } },
  ];
  loadTrainers(db, trainers);
  const insert = db.prepare(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review)
    VALUES(?,?,?,'bad date','bad date',?,'note','recorded')`);
  const storeHold = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
  for (const [id, trainer, month, mode] of [
    [71, 'a', '2026-12', 'active'], [72, 'a', '2026-12', 'active'],
    [73, 'b', '2027-01', 'active'], [74, 'b', '2027-01', 'active'], [75, 'b', '2027-01', 'active'],
    [76, 'a', '2026-12', 'clear'], [77, 'a', '2026-12', 'stale'],
    [78, 'b', '2027-01', 'invalid'], [79, 'a', '2026-11', 'active'],
    [80, 'a', '2026-11', 'stale'], [81, 'a', '2026-11', 'active'],
  ]) {
    insert.run(id, 'fixture-private-' + id, `تقييم جودة الشرح للأسبوع ٢ شهر ${month}: ٧٦٪\nملاحظة تجريبية خاصة`, trainer);
    const context = kpiHoldContext(db, id);
    assert.ok(context);
    storeHold.run(kpiHoldKey(id), JSON.stringify({
      binding: mode === 'stale' ? 'f'.repeat(64) : context.binding,
      held: mode === 'invalid' ? 'private malformed hold' : mode !== 'clear',
      version: 'a'.repeat(16),
    }));
  }
  db.prepare("UPDATE messages SET received_at='2026-11-30T10:00:00Z' WHERE id=81").run();
  const saved = () => db.prepare("SELECT key,value FROM settings WHERE key NOT GLOB 'sync_report:*' ORDER BY key").all();
  const before = saved();
  let id = 100;
  const report = async text => {
    const message = { message_id: ++id, text, chat: { id: 7, type: 'private' } };
    let output;
    await sendSyncReport(db, trainers, message, parseSyncRequest(message), async reply => { output = reply; },
      () => Date.parse('2027-01-02T09:00:00Z'));
    assert.doesNotMatch(output, /fixture-private|private malformed hold|ملاحظة تجريبية خاصة|٧٦٪|bad date|\/(?:kpicard|kpihold) (?:76|77|78|81)\b/u);
    return output;
  };

  const all = await report('/sync');
  assert.match(all, /استثناءات تقييم فعّالة: 6/u);
  assert.deepEqual([...all.matchAll(/\/kpihold (\d+) clear/gu)].map(match => Number(match[1])), [79, 75, 74, 73]);
  assert.deepEqual([...all.matchAll(/\/kpicard (\d+)/gu)].map(match => Number(match[1])), [79, 75, 74, 73]);
  assert.match(all, /و2 أخرى؛ اعرضها عبر \/kpiholds قبل 73/u);
  const scoped = await report('/sync ٢٠٢٦-١٢ id a');
  assert.match(scoped, /استثناءات تقييم فعّالة: 2/u);
  assert.match(scoped, /\/kpicard 71 · \/kpihold 71 clear/u);
  assert.doesNotMatch(scoped, /سارة|\/(?:kpicard|kpihold) (?:73|74|75)\b/u);
  const detached = await report('/sync ٢٠٢٦-١١ id a');
  assert.match(detached, /مدخلات تقييم بلا ملف شهر مرتبط[^\n]*\n• أحمد التجريبي · 2026-11: 2/u);
  assert.match(detached, /تواريخ محفوظة تحتاج مراجعة: 1[^\n]+\/kpicard 80/u);
  assert.match(detached, /استثناءات تقييم فعّالة: 1[^\n]*\n[^\n]+الملف غير مرتبط[^\n]+\/kpicard 79 · \/kpihold 79 clear/u);
  assert.deepEqual(saved(), before);
});

test('two standalone KPI scores are detected after a note or plan heading, not inside quotes', () => {
  const a = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٠٪';
  const b = 'تقييم جودة التلاخيص للأسبوع الأول شهر ٢٠٢٧-٠١: ٩٠٪';
  for (const head of ['ملاحظة جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢:', 'خطة جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: مقدّمة']) {
    assert.equal(hasMultipleKpiScores([head, a, b].join('\r\n')), true);
    assert.equal(hasMultipleKpiScores([head, '> ' + a, b].join('\n')), false);
    assert.equal(hasMultipleKpiScores([head, '~~~text', a, '~~~', b].join('\n')), false);
    assert.equal(hasMultipleKpiScores([head, 'مثال: ' + a, b].join('\n')), false);
  }
});

test('a balanced standalone Arabic quote can contain an example without hiding an unquoted score', () => {
  const a = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
  const b = 'تقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١: ٩٠٪';
  const example = ['للتوضيح فقط:', ' « ', b, ' » '].join('\n');
  assert.equal(hasMultipleKpiScores(a + '\n' + example), false);
  assert.equal(kpiEntry(a + '\n' + example).notes, example.trim());
  assert.equal(hasMultipleKpiScores([a, example, b].join('\n')), true);
  assert.equal(hasMultipleKpiScores([a, '«', b].join('\n')), true, 'unclosed quotes do not swallow a new score');
  assert.equal(hasMultipleKpiScores([a, '»', b].join('\n')), true, 'a closing quote alone does not swallow a score');
  assert.equal(hasMultipleKpiScores([a, '```', '«', '```', b, '»'].join('\n')), true,
    'a quote opened only inside a fence does not swallow a later score');
});

test('only a closed Markdown fence can hide a second archived KPI', () => {
  const first = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
  const second = 'تقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١: ٩٠٪';
  const grouped = (...lines) => hasMultipleKpiScores([first, ...lines].join('\r\n'));
  const ticks = String.fromCharCode(96);
  assert.equal(grouped(ticks.repeat(3), second), true);
  assert.equal(grouped('~~~~text', second, '~~~'), true, 'a shorter fence cannot close the example');
  assert.equal(grouped('~~~', second, ticks.repeat(3)), true, 'a different marker cannot close the example');
  assert.equal(grouped('~~~', second, '~~~ text'), true, 'a closing line cannot have a suffix');
  assert.equal(grouped('~~~~text', second, '~~~~~'), false);
  assert.equal(grouped('~~~', '«', '~~~', second), true);
  assert.equal(grouped('~~~', '«', second, '»'), false, 'balanced Arabic quote still marks an example');
  assert.equal(grouped('~~~', '«', second), true, 'an unmatched quote inside a dangling fence does not hide a score');
});

test('an invalid but recognizable second KPI declaration cannot silently become a note', () => {
  const first = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
  for (const tail of [
    'تقييم جودة التلاخيص للأسبوع ٤ شهر ٢٠٢٦-١٣: ٩٠٪',
    'تقييم جودة التلاخيص شهر ٢٠٢٦-١٢ للأسبوع الرابع: ٪١٠١',
    'تقييم جودة التلاخيص للأسبوع ٤: ٪-١',
  ]) {
    assert.equal(kpiEntry(tail), null, tail);
    assert.equal(hasMultipleKpiScores(first + '\n' + tail), true, tail);
    assert.equal(hasMultipleKpiScores(first + '\n> ' + tail), false, tail);
  }
  for (const tail of [
    'تقييم ملاحظات عامة للأسبوع ٤ شهر ٢٠٢٦-١٣: ٩٠٪',
    'مثال: تقييم جودة التلاخيص للأسبوع ٤ شهر ٢٠٢٦-١٣: ٩٠٪',
    'تقييم جودة التلاخيص للأسبوع ٤ شهر ٢٠٢٦-١٣: ٩٠٪؟',
    'ملاحظة جودة التلاخيص للأسبوع ٤ شهر ٢٠٢٦-١٣: ٩٠٪',
  ]) assert.equal(hasMultipleKpiScores(first + '\n' + tail), false, tail);
});

test('a numbered score declaration can count as a second KPI without reinterpreting prose', () => {
  const first = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
  const score = 'تقييم جودة التلاخيص للأسبوع ٤ شهر ٢٠٢٦-١٢: ٩٠٪';
  for (const marker of ['2. ', '٢. ', '۲) ']) {
    const numbered = marker + score;
    assert.equal(hasMultipleKpiScores(first + '\n' + numbered), true, numbered);
    assert.equal(kpiEntry(first + '\n' + numbered).notes, numbered, 'historical parsing stays unchanged');
    assert.equal(hasMultipleKpiScores([first, '«', numbered, '»'].join('\n')), false);
    assert.equal(hasMultipleKpiScores(first + '\n> ' + numbered), false);
  }
  for (const prefix of ['٢. مثال: ', '٢/٣ ', '٩٠٪ ', '٢.']) {
    assert.equal(hasMultipleKpiScores(first + '\n' + prefix + score), false, prefix);
  }
});

test('an entirely numbered KPI list is a held bundle, not an individual score', () => {
  const a = '١. تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
  const b = '٢) تقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١: ٩٠٪';
  const grouped = a + '\n' + b;
  assert.equal(kpiEntry(grouped), null, 'the historic score reader is not changed');
  assert.equal(classify(grouped), 'note');
  assert.equal(hasMultipleKpiScores(grouped), true);
  assert.equal(hasMultipleKpiScores(a), false);
  assert.equal(kpiEntry(a), null);
  assert.equal(classify(a), 'unknown');
  assert.equal(hasMultipleKpiScores([a, '«', b, '»'].join('\n')), false);
  assert.equal(hasMultipleKpiScores(['١. ملاحظة عادية', b, b].join('\n')), false);
});

for (const mode of ['colons', 'trailing phrase first', 'leading phrase second']) test(
  `grouped evaluations stay archived without partially syncing (${mode})`, async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرب تجريبي', telegram_id: 42,
    google_sheets: { '2026-12': 'fixture-december', '2027-01': 'fixture-january' } };
  loadTrainers(db, [trainer]);
  const now = new Date('2026-12-31T22:10:00Z');
  const date = now.getTime() / 1000;
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const december = fakeWorkbook(trainer.name, 12, 2026);
  const january = fakeWorkbook(trainer.name, 1, 2027);
  const books = new Map([['fixture-december', december.workbook], ['fixture-january', january.workbook]]);
  const reads = [], writes = [], cards = new Map();
  const bot = { async card(id, value) {
    const cardId = id ?? 100 + cards.size;
    cards.set(cardId, value);
    return cardId;
  }, async answer() {} };
  const deliver = update => handleUpdate(db, update, { chatId: 7, coordinatorId: 7 }, bot, now);
  const forward = (message_id, text, origin = { type: 'user', sender_user: { id: 42 }, date }) =>
    deliver({ message: { message_id, chat, from, date, text, forward_origin: origin } });
  const scoreA = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢' + (mode === 'trailing phrase first' ? ' بنسبة ' : ': ') + '٨٠٪';
  const scoreB = 'تقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١' +
    (mode === 'leading phrase second' ? ' بنسبة ٪٩٠' : ': ٩٠٪');
  const outOfRangeB = scoreB.replace('٩٠', '١٠١');
  const combined = scoreA + '\n' + scoreB;
  assert.equal(kpiEntry(combined).notes, scoreB, 'legacy record parsing is unchanged');
  const conflicting = scoreA + '\n' + scoreA.replace('٨٠٪', '٩٠٪');
  const saved = id => db.prepare('SELECT original_text,type,review,trainer_id FROM messages WHERE id=?').get(id);
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  }, now, () => now.getTime());
  const warning = /حوّل كل تقييم في رسالة منفصلة/u;
  const invalidPeriod = /صحّح فترة أحد التقييمات/u;
  const invalidScore = /صحّح النسبة في أحد التقييمات/u;
  await forward(1, combined);
  await forward(2, conflicting, { type: 'hidden_user', sender_user_name: trainer.name, date });
  assert.deepEqual({ ...saved(1) }, { original_text: combined, type: 'note', review: 'pending', trainer_id: 'a' });
  assert.match(cards.get(100).text, warning);
  assert.doesNotMatch(cards.get(100).text, invalidPeriod);
  assert.doesNotMatch(cards.get(100).text, invalidScore);
  assert.doesNotMatch(cards.get(100).text, /فترة التقييم المحدّدة/u);
  assert.match(cards.get(101).text, warning);
  const select = cards.get(101).reply_markup.inline_keyboard.flat().find(button => button.text.includes('(a)'));
  await deliver({ callback_query: { id: 'trainer-choice', from, data: select.callback_data, message: { chat, message_id: 101 } } });
  assert.deepEqual({ ...saved(2) }, { original_text: conflicting, type: 'note', review: 'pending', trainer_id: 'a' });
  assert.match(cards.get(101).text, warning);
  const noteWithScores = 'ملاحظة جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: مراجعة\n' + combined;
  const planWithScores = 'خطة جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢:\n' + combined;
  await forward(3, noteWithScores);
  await forward(4, planWithScores);
  assert.deepEqual({ ...saved(3) }, { original_text: noteWithScores, type: 'note', review: 'pending', trainer_id: 'a' });
  assert.deepEqual({ ...saved(4) }, { original_text: planWithScores, type: 'note', review: 'pending', trainer_id: 'a' });
  assert.match(cards.get(102).text, warning);
  assert.match(cards.get(103).text, warning);
  for (const [messageId, invalid] of [[7, scoreB.replace('٢٠٢٧-٠١', '٢٠٢٧-١٣')], [8, outOfRangeB]]) {
    const archived = scoreA + '\n' + invalid;
    await forward(messageId, archived);
    assert.deepEqual({ ...saved(messageId) }, { original_text: archived, type: 'note', review: 'pending', trainer_id: 'a' });
    const cardText = cards.get(104 + messageId - 7).text;
    assert.match(cardText, warning);
    assert.match(cardText, messageId === 7 ? invalidPeriod : invalidScore);
    assert.doesNotMatch(cardText, messageId === 7 ? invalidScore : invalidPeriod);
  }
  const both = [scoreA, '٢. ' + scoreB, '٣) ' + scoreB.replace('٢٠٢٧-٠١', '٢٠٢٧-١٣'), '٤. ' + outOfRangeB].join('\n');
  await forward(9, both);
  assert.deepEqual({ ...saved(9) }, { original_text: both, type: 'note', review: 'pending', trainer_id: 'a' });
  assert.match(cards.get(106).text, invalidPeriod);
  assert.match(cards.get(106).text, invalidScore);
  const numbered = '١. ' + scoreA + '\n٢. ' + scoreB;
  await forward(10, numbered);
  assert.deepEqual({ ...saved(10) }, { original_text: numbered, type: 'note', review: 'pending', trainer_id: 'a' });
  assert.match(cards.get(107).text, warning);
  assert.doesNotMatch(cards.get(107).text, /فترة التقييم المحدّدة/u);
  const danglingFence = [scoreA, String.fromCharCode(96).repeat(3), scoreB].join('\n');
  await forward(11, danglingFence);
  assert.deepEqual({ ...saved(11) }, { original_text: danglingFence, type: 'note', review: 'pending', trainer_id: 'a' });
  assert.match(cards.get(108).text, warning);
  const reviews = [];
  const request = { message_id: 77, chat, from, text: '/pending تقييمات مجمعة' };
  await sendOpenTasks(db, now, request, parsePendingRequest(request), async page => reviews.push(page), () => now.getTime());
  assert.equal(reviews.length, 1);
  assert.match(reviews[0], /\/kpigroup 1\b/u);
  assert.doesNotMatch(reviews[0], /جودة الشرح|جودة التلاخيص|٨٠٪|٩٠٪|١٠١٪|fixture-december|fixture-january/u);
  await sync();
  assert.deepEqual([reads, writes], [[], []]);
  assert.equal(december.weeks[3].data[0].rowData[7].values[3].userEnteredValue, undefined);
  assert.equal(january.weeks[0].data[0].rowData[8].values[3].userEnteredValue, undefined);

  const note = 'ملاحظة عادية\n> ' + scoreB + '\n```text\n' + scoreB + '\n```\n«\n' + scoreB + '\n»';
  await forward(5, scoreA + '\n' + note);
  await forward(6, scoreB);
  assert.equal(saved(5).review, 'recorded');
  assert.equal(saved(6).review, 'recorded');
  await sync();
  assert.deepEqual(writes.sort(), ['fixture-december', 'fixture-january']);
  const a = december.weeks[3].data[0].rowData[7].values;
  const b = january.weeks[0].data[0].rowData[8].values;
  assert.deepEqual(a[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(b[3].userEnteredValue, { numberValue: 0.9 });
  assert.deepEqual(a[5], december.manual, 'preserve the manually entered note');
});

test('the card asks to remove a lone list number without syncing or changing the original KPI', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرب تجريبي', telegram_id: 42,
    google_sheets: { '2026-12': 'fixture-december', '2027-01': 'fixture-january' } };
  loadTrainers(db, [trainer]);
  const now = new Date('2026-12-31T22:10:00Z'), date = now.getTime() / 1000;
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const score = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
  const numbered = '١. ' + score;
  const { workbook, weeks } = fakeWorkbook(trainer.name, 12, 2026);
  const cards = new Map(), reads = [], writes = [];
  const bot = { async card(id, value) {
    const cardId = id ?? 100 + cards.size;
    cards.set(cardId, value);
    return cardId;
  }, async answer() {} };
  const deliver = update => handleUpdate(db, update, { chatId: 7, coordinatorId: 7 }, bot, now);
  const forward = (message_id, text) => deliver({ message: { message_id, chat, from, date, text,
    forward_origin: { type: 'user', sender_user: { id: 42 }, date } } });
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), {
    async read(id) { reads.push(id); assert.equal(id, 'fixture-december'); return structuredClone(workbook); },
    async write(id, requests) { writes.push(id); applyCellChanges(workbook, requests); },
  }, now, () => now.getTime());
  const click = async (id, matcher) => {
    const button = cards.get(100).reply_markup.inline_keyboard.flat().find(item => matcher.test(item.callback_data));
    assert.ok(button);
    await deliver({ callback_query: { id, from, data: button.callback_data, message: { chat, message_id: 100 } } });
  };
  const guidance = /من دون رقم البند/u;
  await forward(1, numbered);
  assert.match(cards.get(100).text, guidance);
  assert.doesNotMatch(cards.get(100).text, /حوّل كل تقييم في رسالة منفصلة/u);
  await click('type', /:type:note$/u);
  assert.match(cards.get(100).text, guidance);
  const saved = () => db.prepare('SELECT type,review,original_text FROM messages WHERE id=1').get();
  assert.deepEqual({ ...saved() }, { type: 'note', review: 'pending', original_text: numbered });
  await forward(2, '١. أحداث من اجتماع الفريق');
  assert.doesNotMatch(cards.get(101).text, guidance);
  await sync();
  assert.deepEqual([reads, writes], [[], []]);

  await forward(3, score);
  assert.match(cards.get(102).text, /فترة التقييم المحدّدة: 2026-12/u);
  assert.doesNotMatch(cards.get(102).text, guidance);
  await sync();
  assert.deepEqual([reads, writes], [['fixture-december'], ['fixture-december']]);
  assert.deepEqual(weeks[3].data[0].rowData[7].values[3].userEnteredValue, { numberValue: 0.8 });
  assert.equal(saved().original_text, numbered);
});

test('implicit KPI card routing matches the validated archive date before any Sheets write', async t => {
  const { renderCard } = require('../src/cards');
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرب تجريبي', telegram_id: 42,
    google_sheets: { '2026-12': 'fixture-december', '2027-01': 'fixture-january' } };
  loadTrainers(db, [trainer]);
  const december = fakeWorkbook(trainer.name, 12, 2026);
  const january = fakeWorkbook(trainer.name, 1, 2027);
  const books = new Map([['fixture-december', december.workbook], ['fixture-january', january.workbook]]);
  const now = new Date('2026-12-31T22:10:00Z'), received = now.getTime() / 1000;
  const chat = { id: 7, type: 'private' }, from = { id: 7 };
  const reads = [], writes = [], cards = [];
  const api = { async card(_id, value) { cards.push(value); return 100 + cards.length; }, async answer() {} };
  const forward = (message_id, text, authored) => handleUpdate(db, {
    message: { message_id, date: received, text, chat, from,
      forward_origin: { type: 'user', sender_user: { id: 42 }, date: authored } },
  }, { chatId: 7, coordinatorId: 7 }, api, now);
  await forward(1, 'تقييم جودة الشرح للأسبوع: ٢: ٨٠٪', Date.parse('2026-12-31T21:59:00Z') / 1000);
  assert.match(cards.at(-1).text, /فترة التقييم بحسب تاريخ الرسالة: 2026-12 · الأسبوع 2 \(بتوقيت القدس\)/u);
  await forward(2, 'تقييم جودة التلاخيص: ٩٠٪', 0.5); // The unusable source timestamp falls back to receipt.
  assert.match(cards.at(-1).text, /فترة التقييم بحسب وقت التحويل: 2027-01 · الأسبوع 1 \(بتوقيت القدس\)/u);
  assert.doesNotMatch(cards[0].text + cards[1].text, /تمت المزامنة|كُتبت الدرجة/u);
  assert.deepEqual([reads, writes], [[], []]);
  await syncTrainerSheets(db, sheetTargets([trainer]), {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  }, now, () => now.getTime());
  assert.deepEqual(writes.sort(), ['fixture-december', 'fixture-january']);
  assert.deepEqual(december.weeks[1].data[0].rowData[7].values[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(january.weeks[0].data[0].rowData[8].values[3].userEnteredValue, { numberValue: 0.9 });
  db.prepare("UPDATE messages SET original_at='now', received_at='2026-02-30T12:00:00Z' WHERE id=1").run();
  const original = db.prepare('SELECT * FROM messages WHERE id=1').get();
  const unclear = renderCard(db, original).text;
  assert.match(unclear, /تعذّر تحديد فترة التقييم من التاريخ المحفوظ/u);
  assert.doesNotMatch(unclear, /فترة التقييم بحسب|2026-02|2026-03|2027-01/u);
});

test('confirming each plan week shows remaining conflicts without touching the workbook', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-next-week-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'tracker.sqlite');
  const trainer = { id: 'a', name: 'أحمد', google_sheets: { '2026-01': 'synthetic-january' } };
  const now = new Date('2026-01-15T12:00:00Z');
  const clock = () => now.getTime();
  const db = openDb(filename);
  t.after(() => db.close());
  loadTrainers(db, [trainer]);
  const insert = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at)
    VALUES (?,?,'a','request','recorded',?,?, '2026-01-01T11:00:00Z')`);
  for (const id of [61,62]) {
    insert.run(id, 'fixture:' + id, id, 'طلب تجريبي من الأسبوع ٢ إلى الأسبوع ٣');
    db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES (?,'a',?,'2026-01-15T15:00:00Z','2026-01-15T15:00:00Z')")
      .run(id, 'عنوان خاص ' + id);
  }
  const tasks = () => db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const original = tasks(), replies = [], writes = [], reads = [];
  const cmd = (message_id, text, trainers = [trainer]) => run({
    filename, trainers, now, clock, config: { chatId: 7, coordinatorId: 7 },
    update: { message: { message_id, text, from: { id: 7 }, chat: { id: 7, type: 'private' } } },
    api: {
      async send(text) { replies.push(text); },
      async upload() { assert.fail('selection must not export'); },
      get sheets() { assert.fail('selection must not open a workbook'); },
    },
  });
  const book = fakeWorkbook(trainer.name, 1, 2026).workbook;
  const plan = book.sheets[0].data[0].rowData;
  const manualIndex = plan.findIndex(row => row.values[0]?.userEnteredValue?.stringValue === 'الأسبوع 2') + 2;
  plan[manualIndex].values[5] = { note: 'fixture manual note' };
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), {
    async read(id) { reads.push(id); return structuredClone(book); },
    async write(id, changes) { writes.push(id); applyCellChanges(book, changes); },
  }, now, clock);
  const draft = JSON.stringify({ type: 'note', trainer_id: 'a', task_id: null, fixture: 'private correction' });
  const setDraft = db.prepare('UPDATE messages SET draft=? WHERE id=62');
  setDraft.run(draft);
  const other = { id: 'b', name: 'مدرّب آخر' };
  loadTrainers(db, [trainer, other]);
  db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,received_at,draft)
    VALUES (63,'other-fixture','b','note','recorded','نص تجريبي خاص لمدرّب آخر','2026-01-01T12:00:00Z',?)`)
    .run(JSON.stringify({ type: 'note', trainer_id: 'b', task_id: null, fixture: 'other private correction' }));
  await cmd(790, '/planpreview 62', [trainer, other]);
  const blockedPreview = replies.at(-1);
  const previewCorrection = blockedPreview.match(/: (\/pending تصحيح id a)$/mu)?.[1];
  assert.ok(previewCorrection);
  assert.doesNotMatch(blockedPreview, /\/planweek|private correction|عنوان خاص|مدرّب آخر/u);
  await cmd(789, previewCorrection, [trainer, other]);
  assert.match(replies.at(-1), /\/correction 62/u);
  assert.doesNotMatch(replies.at(-1), /\/correction (?:61|63)\b|مدرّب آخر|other private correction/u);
  await cmd(791, '/planconflicts 2026-01 id a');
  const draftReport = replies.at(-1);
  assert.match(draftReport, /\/planpreview 61[^\n]+\/planweek 61/u);
  assert.match(draftReport, /\/planpreview 62[^\n]+مسودّة التصحيح/u);
  const correction = draftReport.match(/\/pending تصحيح id a/u)?.[0];
  assert.ok(correction);
  assert.doesNotMatch(draftReport, /\/planweek 62|private correction|عنوان خاص/u);
  await cmd(792, correction);
  assert.match(replies.at(-1), /\/correction 62/u);
  assert.doesNotMatch(replies.at(-1), /\/correction 61|private correction|عنوان خاص/u);
  assert.equal(db.prepare('SELECT draft FROM messages WHERE id=62').get().draft, draft);
  assert.deepEqual(tasks(), original);
  assert.deepEqual([reads,writes], [[],[]]);
  setDraft.run(null);
  await cmd(794, '/planpreview 62');
  assert.match(replies.at(-1), /لاختيار أسبوع[^\n]+\/planweek 62/u);
  assert.deepEqual([...replies.at(-1).matchAll(/\/sync[^.\n]*/gu)].map(x => x[0]), ['/sync 2026-01 id a']);
  assert.doesNotMatch(replies.at(-1), /\/pending تصحيح/u);
  await cmd(793, '/planconflicts 2026-01 id a');
  assert.match(replies.at(-1), /\/planweek 62/u);
  assert.doesNotMatch(replies.at(-1), /\/pending تصحيح/u);
  await assert.rejects(sync(), /Conflicting plan weeks for task #61/u);
  await cmd(801, '/planweek 61 2');
  assert.doesNotMatch(replies.at(-1), /\/sync/u);
  assert.doesNotMatch(replies.at(-1), /\/planconflicts/u);
  const first = replies.at(-1).match(/\/planweek 61 2 [a-f0-9]{16}/u)?.[0];
  assert.ok(first);
  await cmd(802, first, [{ ...trainer, google_sheets: { '2026-01': 'other-fixture' } }]);
  assert.doesNotMatch(replies.at(-1), /\/sync/u);
  assert.match(replies.at(-1), /لم يُحفظ الاختيار/u);
  await cmd(803, first);
  assert.match(replies.at(-1), /حُفظ الأسبوع 2[^\n]+#61[\s\S]+تعارض آخر[^\n]+\/planconflicts 2026-01 id a/u);
  const count = replies.length;
  assert.doesNotMatch(replies.at(-1), /\/sync/u);
  await cmd(803, first);
  assert.equal(replies.length, count);
  const decisions = () => db.prepare("SELECT key,value FROM settings WHERE key LIKE 'sheets_plan_week:%' ORDER BY key").all();
  const firstSaved = decisions();
  await cmd(811, '/sync 2026-01 id a');
  const withRemaining = replies.at(-1);
  const follow = withRemaining.match(/بقي تعارض أسبوع آخر محليًا: (\/planconflicts 2026-01 id a)/u)?.[1];
  assert.ok(follow);
  assert.match(withRemaining, /اختيار الأسبوع 2 محفوظ محليًا[^\n]+لم يتأكّد تحديث الملف[^\n]+\/planpreview 61/u);
  assert.doesNotMatch(withRemaining, /synthetic-january|عنوان خاص/u);
  await cmd(812, follow);
  assert.deepEqual([...replies.at(-1).matchAll(/\/planpreview (\d+)/gu)].map(x => Number(x[1])), [62]);
  for (const [id, command] of [[813, '/sync'], [814, '/sync 2026-01'], [815, '/sync id a']]) {
    await cmd(id, command);
    assert.doesNotMatch(replies.at(-1), /بقي تعارض أسبوع آخر محليًا|\/planconflicts/u);
  }
  assert.deepEqual(decisions(), firstSaved);
  assert.deepEqual(tasks(), original);
  assert.deepEqual([reads,writes], [[],[]]);
  await assert.rejects(sync(), /Conflicting plan weeks/u);
  assert.deepEqual([reads,writes], [[],[]]);

  await cmd(804, '/planweek 62 3');
  const second = replies.at(-1).match(/\/planweek 62 3 [a-f0-9]{16}/u)?.[0];
  assert.ok(second);
  await cmd(805, second);
  assert.match(replies.at(-1), /لا توجد تعارضات أسابيع أخرى محليًا[^\n]+الفحص المجدول/u);
  assert.doesNotMatch(replies.at(-1), /\/planconflicts|نجحت المزامنة|synthetic-january|عنوان خاص/u);
  const statusCommand = replies.at(-1).match(/^\/sync 2026-01 id a$/mu)?.[0];
  assert.ok(statusCommand, 'the last confirmation includes a copyable query for this month and trainer');
  assert.match(replies.at(-1), /آخر حالة محفوظة دون بدء المزامنة \(قد تسبق هذا الاختيار\)/u);
  await cmd(810, statusCommand, [trainer, { ...other, google_sheets: { '2026-01': 'synthetic-other' } }]);
  assert.match(replies.at(-1), /أحمد[^\n]+2026-01|2026-01[^\n]+أحمد/u);
  assert.doesNotMatch(replies.at(-1), /مدرّب آخر|synthetic-other|synthetic-january|بقي تعارض أسبوع آخر محليًا|\/planconflicts/u);
  assert.deepEqual([reads,writes], [[],[]]);
  await sync();
  assert.deepEqual(reads, ['synthetic-january']);
  assert.deepEqual(writes, ['synthetic-january']);
  assert.equal(plan[manualIndex].values[5].note, 'fixture manual note');
  assert.ok(plan.some(row => row.values[1]?.note?.includes('plan:61')));
  assert.ok(plan.some(row => row.values[1]?.note?.includes('plan:62')));
  const writtenPlan = structuredClone(plan);
  await cmd(806, '/planweek 61 clear');
  assert.doesNotMatch(replies.at(-1), /\/planconflicts/u);
  const clear = replies.at(-1).match(/\/planweek 61 clear [a-f0-9]{16}/u)?.[0];
  assert.ok(clear);
  await cmd(807, clear);
  assert.doesNotMatch(replies.at(-1), /\/sync/u);
  const review = replies.at(-1).match(/\/planconflicts 2026-01 id a/u)?.[0];
  assert.ok(review, 'confirming an undo gives a direct link back to the reopened conflict');
  await cmd(808, review);
  assert.deepEqual([...replies.at(-1).matchAll(/\/planpreview (\d+)/gu)].map(x => Number(x[1])), [61]);
  await cmd(809, first);
  assert.match(replies.at(-1), /لم يُحفظ الاختيار/u);
  await assert.rejects(sync(), /Conflicting plan weeks/u);
  assert.deepEqual(reads, ['synthetic-january']);
  assert.deepEqual(writes, ['synthetic-january']);
  assert.deepEqual(plan, writtenPlan);
  assert.deepEqual(tasks(), original);
});

test('a recorded KPI card warns about legacy scores without reclassifying the archive', async t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  const first = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
  const second = 'تقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١: ٩٠٪';
  const fence = String.fromCharCode(96).repeat(3);
  const broken = [first, fence, second].join('\n');
  const balanced = [first, fence, second, fence].join('\n');
  const put = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,original_text,type,review,received_at,revision,card_id)
    VALUES (?,?,'a',?,'note','recorded','2027-01-01T12:00:00Z',4,?)`);
  put.run(241, 'fixture:broken', broken, 501);
  put.run(242, 'fixture:balanced', balanced, 502);
  put.run(243, 'fixture:legacy', [first, second].join('\n'), 503);
  put.run(244, 'fixture:vocalized', [first, second.replace(': ٩٠٪', ' بِنِسْبَة ٪٩٠')].join('\n'), 504);
  const rows = () => db.prepare('SELECT original_text,review,revision FROM messages ORDER BY id').all();
  const now = new Date('2027-01-01T14:00:00Z');
  const plan = () => [...sheetRecordsByMonth(db, 'a', ['2026-12', '2027-01'], now)];
  const before = rows(), originalPlan = plan(), cards = [];
  const api = { async card(id, card) { cards.push(card); return id; }, async send() {} };
  for (const [i, id] of [241,242,243,244].entries()) await handleUpdate(db, {
    message: { message_id: 71 + i, chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/kpicard ' + id },
  }, { chatId: 7, coordinatorId: 7 }, api, now);
  const warning = /مراجعة تقييم قديم: توجد أكثر من درجة في رسالة محفوظة بعلامة كود غير مغلقة/u;
  assert.match(cards[0].text, warning);
  assert.match(cards[0].text, /لم يغيّر فتح البطاقة طريقة مزامنة السجل القديم/u);
  assert.doesNotMatch(cards[0].text, /لم تُسجّل أي درجة للمزامنة/u);
  assert.doesNotMatch(cards[1].text, warning);
  assert.doesNotMatch(cards[2].text, warning);
  assert.match(cards[3].text, /قد تكون الدرجة الأولى تزامنت بالفعل/u);
  assert.doesNotMatch(cards[3].text, warning);
  assert.doesNotMatch(cards[3].text, /لم تُسجّل أي درجة للمزامنة/u);
  assert.deepEqual(rows(), before);
  assert.deepEqual(plan(), originalPlan);
  assert.equal(originalPlan[1][1].evaluations.length, 0);
});

for (const occupied of [false, true]) test(
  `re-forwarding a missed legacy KPI leaves December unchanged (${occupied ? 'manual January score' : 'empty January score'})`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-legacy-kpi-'));
  const filename = join(dir, 'tracker.sqlite');
  const db = openDb(filename);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const trainer = { id: 'a', name: 'أحمد', alias: 'أحمد', telegram_id: 42,
    google_sheets: { '2026-12': 'fixture-december', '2027-01': 'fixture-january' } };
  loadTrainers(db, [trainer]);
  const now = new Date('2027-01-01T14:00:00Z'), date = now.getTime() / 1000;
  const first = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪';
  const missed = 'تقييم جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١ بِنِسْبَة ٪٩٠';
  db.prepare(`INSERT INTO messages(id,message_key,trainer_id,original_text,type,review,received_at,revision,card_id)
    VALUES (244,'fixture:legacy-bundle','a',?,'note','recorded',?,4,504)`).run(first + '\n' + missed, now.toISOString());
  const oldRecord = () => db.prepare('SELECT id,original_text,review,revision,card_id FROM messages WHERE id=244').get();
  const archived = oldRecord();
  const december = fakeWorkbook(trainer.name, 12, 2026);
  const january = fakeWorkbook(trainer.name, 1, 2027);
  const books = new Map([['fixture-december', december.workbook], ['fixture-january', january.workbook]]);
  const decemberScore = december.weeks[3].data[0].rowData[7].values;
  const januaryScore = january.weeks[0].data[0].rowData[8].values;
  januaryScore[5] = structuredClone(january.manual);
  if (occupied) Object.assign(januaryScore[3], {
    userEnteredValue: { numberValue: 0.73 }, note: 'تعليق تجريبي خاص بالدرجة',
  });
  const untouchedJanuary = structuredClone(january.workbook);
  const januaryFormula = structuredClone(januaryScore[4]);
  const reads = [], writes = [], cards = [], reports = [];
  const sync = (store = db) => syncTrainerSheets(store, sheetTargets([trainer]), {
    async read(id) { reads.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  }, now, () => now.getTime());

  await sync();
  assert.deepEqual([reads, writes], [['fixture-december'], ['fixture-december']]);
  assert.deepEqual(decemberScore[3].userEnteredValue, { numberValue: 0.8 });
  assert.deepEqual(january.workbook, untouchedJanuary);
  const confirmedDecember = structuredClone(december.workbook);

  const reply = { async card(id, view) { cards.push({ id, view }); return id ?? 505; },
    async send(text) { reports.push(text); },
    async upload() { assert.fail('review must not export'); },
    get sheets() { assert.fail('review must not request Sheets'); } };
  const config = { chatId: 7, coordinatorId: 7 };
  const update = (message_id, text, forwarded = {}) => ({
    message: { message_id, chat: { id: 7, type: 'private' }, from: { id: 7 }, text, date, ...forwarded },
  });
  const review = (id, text) => run({ filename, trainers: [trainer], config, now, clock: () => now.getTime(),
    api: reply, update: update(id, text) });
  await review(245, '/pending تقييمات قديمة #أحمد');
  assert.match(reports.at(-1), /\/kpicard 244 · صيغة نسبة/u);
  assert.doesNotMatch(reports.at(-1), /٨٠|٩٠|جودة الشرح|جودة التلاخيص/u);
  await review(246, '/kpicard 244');
  assert.equal(cards.at(-1).id, 504);
  assert.match(cards.at(-1).view.text, /قد تكون الدرجة الأولى تزامنت بالفعل/u);
  assert.deepEqual([reads, writes], [['fixture-december'], ['fixture-december']]);
  assert.deepEqual(oldRecord(), archived);

  const forwarded = update(247, missed, { forward_origin: { type: 'user', sender_user: { id: 42 }, date } });
  await handleUpdate(db, forwarded, config, reply, now);
  assert.equal(db.prepare('SELECT review FROM messages WHERE id=247').get()?.review, 'recorded');
  const reopened = openDb(filename);
  try { await sync(reopened); } finally { reopened.close(); }
  const expectedWrites = occupied ? ['fixture-december'] : ['fixture-december', 'fixture-january'];
  assert.deepEqual(writes, expectedWrites);
  assert.deepEqual(december.workbook, confirmedDecember);
  if (occupied) {
    assert.deepEqual(january.workbook, untouchedJanuary);
    assert.deepEqual(sheetSyncStatus(db, 'fixture-january').protectedScores, [{ week: 1, cell: 'D9' }]);
    const readsBeforeReport = reads.slice();
    await review(248, '/sync ٢٠٢٧-٠١ id a');
    assert.match(reports.at(-1), /أُبقيت درجات يدوية[^\n]+D9 \(الأسبوع 1\)/u);
    assert.doesNotMatch(reports.at(-1), /0[.]73|0[.]9|٧٣|٩٠|تعليق تجريبي|fixture-january|2026-12/u);
    assert.deepEqual(reads, readsBeforeReport);
    assert.deepEqual(writes, expectedWrites);
  } else {
    assert.deepEqual(januaryScore[3].userEnteredValue, { numberValue: 0.9 });
    assert.deepEqual(januaryScore[4], januaryFormula);
    assert.deepEqual(januaryScore[5], january.manual);
  }
  await sync();
  assert.deepEqual(writes, expectedWrites);
  assert.deepEqual(oldRecord(), archived);
});

test('local plan reports accept copied horizontal spacing without merging lines or changing scope', () => {
  const { parsePlanMissingRequest, parsePlanConflictsRequest } = require('../src/plan-missing-report');
  for (const [command, parse] of [['/planmissing', parsePlanMissingRequest], ['/planconflicts', parsePlanConflictsRequest]]) {
    const request = (args, extra) => parse({ message_id: 1, text: command + args, ...extra });
    assert.deepEqual(request('\t٢٠٢٧-٠١\u00a0#أحمد\u202fعلي'), { month: '2027-01', alias: '#أحمد علي', after: 0 });
    assert.deepEqual(request(' ۲۰۲۷-۰۱\u2009id\ttrainer_7\u00a0بعد\u202f١٢'), { month: '2027-01', localId: 'trainer_7', after: 12 });
    assert.deepEqual(request(' 2027-01 #أحمد بعد 0'), { month: '2027-01', alias: '#أحمد', after: 0 });
    for (const args of ['\n2027-01 #أحمد', ' 2027-01\n#أحمد', ' 2027-01 #أحمد\u2028بعد 1', '\u00852027-01 id a']) {
      assert.deepEqual(request(args), { splitLine: true }, args);
    }
    for (const args of [
      ' 2027-13\t#أحمد',
      ' 2027-01\tid trainer extra', ' 2027-01 #أحمد\u00a0بعد -1', ' 2027-01 #أحمد بعد 9007199254740992',
      ' 2027-01 #أحمد بعد 1 بعد 2', ' 2027-01',
    ]) assert.deepEqual(request(args), {}, args);
    assert.equal(request(' 2027-01 #أحمد', { forward_origin: { type: 'user' } }), null);
    assert.equal(request(' 2027-01 #أحمد', { forward_date: 1 }), null);
    assert.equal(request('extra 2027-01 #أحمد'), null);
  }
});

test('copied plan report continuations stay on the same trainer and month without opening workbooks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-plan-report-pages-'));
  const filename = join(dir, 'tracker.sqlite');
  const db = openDb(filename);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const trainers = [
    { id: 'a', name: 'أحمد علي', google_sheets: { '2027-01': 'synthetic-plan-a' } },
    { id: 'b', name: 'مدرب آخر', google_sheets: { '2027-01': 'synthetic-plan-b' } },
  ];
  loadTrainers(db, trainers);
  const message = db.prepare("INSERT INTO messages(id,message_key,received_at,original_text,trainer_id,type,review,task_id) VALUES (?, ?, ?, ?, ?, 'request', 'recorded', ?)");
  const task = db.prepare('INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?, ?, ?, ?)');
  const add = (id, trainer, month) => {
    const due = month + '-15T15:00:00Z';
    message.run(id, 'pagination-fixture:' + id, due, 'طلب خاص تجريبي من الأسبوع ٢ إلى الأسبوع ٣', trainer, id);
    task.run(id, trainer, 'عنوان خاص تجريبي ' + id, due);
  };
  const ids = Array.from({ length: 13 }, (_, n) => n + 101);
  for (const id of ids) {
    add(id, 'a', '2027-01'); // Linked, but has conflicting weeks.
    add(id + 100, 'a', '2027-02'); // No linked February plan.
  }
  add(116, 'b', '2027-01');
  add(216, 'b', '2027-02');
  add(301, 'a', '2027-03');
  const boundary = ids[9];
  db.prepare('UPDATE tasks SET last_reminder_for=due_at WHERE id=?').run(boundary);
  const snapshot = () => [db.prepare('SELECT * FROM tasks ORDER BY id').all(), db.prepare('SELECT * FROM messages ORDER BY id').all()];
  const before = snapshot();
  const now = new Date('2027-02-15T16:00:00Z');
  let messageId = 500;
  const command = async text => {
    const replies = [];
    await run({ filename, trainers, now, clock: () => now.getTime(), config: { chatId: 7, coordinatorId: 7 },
      update: { message: { message_id: ++messageId, text, chat: { id: 7, type: 'private' }, from: { id: 7 } } },
      api: {
        async send(reply) { replies.push(reply); },
        async card() { assert.fail('a listing must not open a task card'); },
        async upload() { assert.fail('a listing must not start an upload'); },
        get sheets() { assert.fail('a listing must not open a workbook'); },
      } });
    assert.equal(replies.length, 1);
    assert.doesNotMatch(replies[0], /مدرب آخر|عنوان خاص|طلب خاص|synthetic-plan/u);
    return replies[0];
  };
  const arabic = value => String(value).replace(/[0-9]/gu, digit => '٠١٢٣٤٥٦٧٨٩'[digit]);
  const listed = page => [...page.matchAll(/\/planpreview (\d+)\b/gu)].map(([, id]) => Number(id));
  const copyCursor = cursor => arabic(cursor).replaceAll(' ', '\u00a0');
  let conflictCursor;
  for (const [prefix, month, expected] of [
    ['/planconflicts', '2027-01', ids], ['/planmissing', '2027-02', ids.map(id => id + 100)],
  ]) {
    const first = await command(prefix + '\t' + arabic(month) + '\u00a0#أحمد\u202fعلي');
    assert.match(first, new RegExp('أحمد علي · ' + month, 'u'));
    assert.deepEqual(listed(first), expected.slice(0, 10));
    const cursor = first.match(/^التالي: (\/[^\n]+)/mu)?.[1];
    assert.equal(cursor, prefix + ' ' + month + ' id a بعد ' + expected[9]);
    if (prefix === '/planconflicts') conflictCursor = cursor;
    const second = await command(copyCursor(cursor));
    assert.match(second, new RegExp('أحمد علي · ' + month, 'u'));
    assert.deepEqual(listed(second), expected.slice(10));
    assert.doesNotMatch(second, /^التالي:/mu);
  }
  assert.deepEqual(snapshot(), before);

  const proposal = await command('/planweek ' + boundary + ' 2');
  const confirmation = proposal.match(new RegExp('/planweek ' + boundary + ' 2 [a-f0-9]{16}', 'u'))?.[0];
  assert.ok(confirmation);
  assert.match(await command(confirmation), new RegExp('حُفظ الأسبوع 2[^\\n]+#' + boundary, 'u'));

  const continued = await command(copyCursor(conflictCursor));
  assert.deepEqual(listed(continued), ids.slice(10), 'the old cursor does not require its boundary task to remain a conflict');
  assert.doesNotMatch(continued, /^التالي:/mu);
  const fresh = await command('/planconflicts 2027-01 id a');
  assert.deepEqual(listed(fresh), [...ids.slice(0, 9), ids[10]]);
  assert.match(fresh, new RegExp('التالي: /planconflicts 2027-01 id a بعد ' + ids[10], 'u'));
  assert.deepEqual(snapshot(), before, 'the confirmed week is separate from the task, deadline and reminder records');
});

for (const withIndependentTrainer of [false, true]) test(withIndependentTrainer
  ? 'a stale restored plan-week choice holds only the replacement workbook'
  : 'a restored plan-week choice cannot write to a replacement workbook without fresh confirmation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-sheets-week-rebind-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.sqlite');
  const month = '2026-01', oldId = 'fixture-old-plan-book', newId = 'fixture-new-plan-book';
  const oldTrainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { [month]: oldId } };
  const newTrainer = { ...oldTrainer, google_sheets: { [month]: newId } };
  const independentId = 'fixture-independent-plan-book';
  const other = { id: 'b', name: 'مدرّب تجريبي آخر', google_sheets: { [month]: independentId } };
  const restoredTrainers = withIndependentTrainer ? [newTrainer, other] : [newTrainer];
  const db = openDb(source);
  t.after(() => db.close());
  loadTrainers(db, withIndependentTrainer ? [oldTrainer, other] : [oldTrainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (21,'a','عنوان تكليف تجريبي','2026-01-22T16:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
      (21,'fixture:week-rebind','a','request','recorded',21,'أرسل تقرير الحضور من الأسبوع ٢ إلى الأسبوع ٣','2026-01-01T11:00:00Z')`);
  if (withIndependentTrainer) db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (22,'b','تكليف مستقل تجريبي','2026-01-22T16:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
      (22,'fixture:independent','b','request','recorded',22,'أرسل الخطة للأسبوع الثاني','2026-01-01T11:05:00Z')`);
  const task = db.prepare('SELECT * FROM tasks WHERE id=21').get();
  const [oldBook, newBook] = [fakeWorkbook(oldTrainer.name, 1, 2026).workbook, fakeWorkbook(newTrainer.name, 1, 2026).workbook];
  const plan = newBook.sheets[0].data[0].rowData;
  plan[11].values[5] = { note: 'ملاحظة يدوية تجريبية', userEnteredValue: { formulaValue: '=1+1' } };
  const manual = structuredClone(plan[11].values[5]);
  const books = new Map([[oldId, oldBook], [newId, newBook]]);
  const independentBook = fakeWorkbook(other.name, 1, 2026);
  books.set(independentId, independentBook.workbook);
  const independentManual = independentBook.weeks[0].data[0].rowData[7].values[5];
  const independentManualBefore = structuredClone(independentManual);
  const reads = [], writes = [], replies = [];
  const api = {
    async send(text) { replies.push(text); },
    async card() { assert.fail('a week command must not open a card'); },
    async upload() { assert.fail('this fixture has no pending export'); },
    sheets: {
      async read(id) { reads.push(id); return structuredClone(books.get(id)); },
      async write(id, changes) { writes.push(id); applyCellChanges(books.get(id), changes); },
    },
  };
  const now = new Date('2026-01-15T12:00:00Z');
  const runFor = (filename, trainers, message_id, text) => run({
    filename, trainers, api, now, clock: () => now.getTime(), config: { chatId: 7, coordinatorId: 7 },
    update: message_id == null ? undefined : { message: { message_id, text, from: { id: 7 }, chat: { id: 7, type: 'private' } } },
  });
  let nextMessage = 50;
  const cmd = async (filename, trainers, text) => {
    await runFor(filename, trainers, nextMessage++, text);
    const reply = replies.at(-1);
    assert.doesNotMatch(reply, /fixture-(?:old|new|independent)-plan-book|عنوان تكليف تجريبي|تكليف مستقل تجريبي|ملاحظة يدوية تجريبية/u);
    return reply;
  };
  const confirm = reply => {
    const action = reply.match(/للتأكيد أرسل: (\/planweek [^\n]+)/u)?.[1];
    assert.ok(action);
    return action;
  };
  const first = confirm(await cmd(source, [oldTrainer], '/planweek 21 2'));
  assert.match(await cmd(source, [oldTrainer], first), /حُفظ الأسبوع 2/u);
  const tokenForOldBinding = confirm(await cmd(source, [oldTrainer], '/planweek 21 3'));
  assert.deepEqual([reads, writes], [[], []]);
  await runFor(source, [oldTrainer]);
  assert.deepEqual(writes, [oldId]);
  assert.equal(oldBook.sheets[0].data[0].rowData[11].values[1].userEnteredValue.stringValue, 'عنوان تكليف تجريبي');
  const savedOld = structuredClone(oldBook), untouchedNew = structuredClone(newBook);
  const { backup, restored, backupBytes, validation } = restoreVerifiedSheetsCopy(t, db);
  assert.doesNotMatch(validation.stderr, /Unreadable saved Google Sheets plan-week decisions|without an eligible archived assignment/u);

  assert.match(await cmd(restored, restoredTrainers, '/planpreview 21'), /اختيار الأسبوع المحفوظ لا يطابق الربط الحالي/u);
  assert.match(await cmd(restored, restoredTrainers, '/planconflicts 2026-01 id a'),
    /اختيار الأسبوع المحفوظ لا يطابق الربط الحالي[^\n]+\/planpreview 21/u);
  assert.match(await cmd(restored, restoredTrainers, tokenForOldBinding), /لم يُحفظ الاختيار/u);
  assert.deepEqual([reads, writes], [[oldId], [oldId]], 'review and stale confirmation never access a workbook');
  await assert.rejects(runFor(restored, restoredTrainers), /Conflicting plan weeks/u);
  const beforeReapproval = withIndependentTrainer ? [oldId, independentId] : [oldId];
  assert.deepEqual(writes, beforeReapproval);
  assert.deepEqual(newBook, untouchedNew);
  if (withIndependentTrainer) {
    assert.equal(independentBook.workbook.sheets[0].data[0].rowData[11].values[1].userEnteredValue.stringValue,
      'تكليف مستقل تجريبي');
    const beforeReports = [reads.length, writes.length];
    const held = await cmd(restored, restoredTrainers, '/sync 2026-01 id a');
    assert.match(held, /لا يطابق الربط الحالي[^\n]+\/planpreview 21/u);
    assert.doesNotMatch(held, /مدرّب تجريبي آخر|#22/u);
    const healthy = await cmd(restored, restoredTrainers, '/sync 2026-01 id b');
    assert.match(healthy, /آخر نجاح مؤكّد: 2026-01-15 14:00/u);
    assert.doesNotMatch(healthy, /لا يطابق الربط الحالي|\/planpreview 21/u);
    assert.deepEqual([reads.length, writes.length], beforeReports);
  }
  const independentAfterFirstTick = structuredClone(independentBook.workbook);

  const newPreview = await cmd(restored, restoredTrainers, '/planweek 21 3');
  assert.match(newPreview, /لا يطابق الربط الحالي/u);
  const action = confirm(newPreview);
  assert.notEqual(action, tokenForOldBinding);
  assert.match(await cmd(restored, restoredTrainers, action), /حُفظ الأسبوع 3/u);
  assert.deepEqual(writes, beforeReapproval, 'fresh confirmation changes local choice only');
  await runFor(restored, restoredTrainers);
  await runFor(restored, restoredTrainers);
  assert.deepEqual(writes, [...beforeReapproval, newId]);
  assert.deepEqual(independentBook.workbook, independentAfterFirstTick);
  assert.deepEqual(independentBook.weeks[0].data[0].rowData[7].values[5], independentManualBefore);
  assert.equal(reads.filter(id => id === oldId).length, 1);
  assert.deepEqual(oldBook, savedOld);
  assert.equal(plan[17].values[1].userEnteredValue.stringValue, 'عنوان تكليف تجريبي');
  assert.equal(plan[11].values[1]?.userEnteredValue, undefined);
  assert.deepEqual(plan[11].values[5], manual);
  const restoredDb = openDb(restored);
  try { assert.deepEqual(restoredDb.prepare('SELECT * FROM tasks WHERE id=21').get(), task); }
  finally { restoredDb.close(); }
  assert.deepEqual(readFileSync(backup), backupBytes);
});

test('a stale plan-week confirmation points to the exact current issue without applying changes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cordnator-stale-week-help-'));
  const filename = join(dir, 'tracker.sqlite'), db = openDb(filename);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const trainers = [{ id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2026-01': 'synthetic-plan-a' } }];
  loadTrainers(db, trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at,last_reminder_for) VALUES
     (21,'a','عنوان خاص تجريبي','2026-01-15T16:00:00Z','2026-01-15T16:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
     (21,'fixture-key','a','request','recorded',NULL,'طلب خاص من الأسبوع ٢ إلى الأسبوع ٣','2026-01-01T11:00:00Z')`);
  let message_id = 700;
  const now = new Date('2026-01-15T16:01:00Z');
  const send = async (text, directory = trainers) => {
    const replies = [];
    await run({ filename, trainers: directory, now, clock: () => now.getTime(),
      config: { chatId: 7, coordinatorId: 7 },
      update: { message: { message_id: ++message_id, text, from: { id: 7 }, chat: { id: 7, type: 'private' } } },
      api: {
        async send(text) { replies.push(text); },
        async card() { assert.fail('the hint must not open a card'); },
        async upload() { assert.fail('the hint must not start an export'); },
        get sheets() { assert.fail('the hint must not open a workbook'); },
      },
    });
    assert.equal(replies.length, 1);
    assert.doesNotMatch(replies[0], /عنوان خاص|طلب خاص|fixture-key|synthetic-plan|private correction/u);
    return replies[0];
  };
  const action = response => response.match(/للتأكيد أرسل: (\/planweek [^\n]+)/u)?.[1];
  const original = action(await send('/planweek 21 2'));
  assert.ok(original);
  assert.match(await send(original), /حُفظ الأسبوع 2/u);
  const confirm = action(await send('/planweek 21 3'));
  assert.ok(confirm);
  const snapshot = () => [
    db.prepare('SELECT * FROM tasks WHERE id=21').get(),
    db.prepare('SELECT * FROM messages WHERE id=21').get(),
    db.prepare("SELECT value FROM settings WHERE key='sheets_plan_week:v1:21'").get(),
  ];
  const verify = async (expected, excluded, directory) => {
    const before = snapshot();
    const reply = await send(confirm, directory);
    assert.match(reply, /لم يُحفظ الاختيار/u);
    assert.match(reply, expected);
    assert.match(reply, /\/planpreview 21\b/u);
    assert.doesNotMatch(reply, /[a-f0-9]{16}|\/task\b|للتأكيد أرسل/u);
    if (excluded) assert.doesNotMatch(reply, excluded);
    assert.deepEqual(snapshot(), before);
  };
  db.prepare('UPDATE messages SET draft=? WHERE id=21').run('{"fixture":"private correction"}');
  await verify(/مسودّة تصحيح[^\n]+\/pending تصحيح id a/u);
  db.exec("UPDATE messages SET draft=NULL WHERE id=21; UPDATE tasks SET due_at='2026-02-15T16:00:00Z' WHERE id=21");
  await verify(/لا يوجد ملف خطة مرتبط لشهر 2026-02[^]*\/planmissing 2026-02 id a$/u);
  await verify(/لا يوجد ملف خطة مرتبط لشهر 2026-02/u, /\/planmissing/u, [{ id: 'a', name: 'مدرّب تجريبي' }]);
  db.exec("UPDATE tasks SET due_at='2026-02-30T16:00:00Z' WHERE id=21");
  await verify(/الموعد المحفوظ غير صالح/u, /2026-02-30|\/planmissing/u);
  db.exec("UPDATE tasks SET due_at='2026-01-15T16:00:00Z' WHERE id=21; UPDATE messages SET original_text='طلب خاص للأسبوع الثاني' WHERE id=21");
  await verify(/أسبوع الخطة الحالي محدّد محليًا/u);
  db.exec("UPDATE messages SET task_id=999 WHERE id=21");
  await verify(/لا يوجد طلب محفوظ برابط مطابق/u, /999/u);
});

test('confirming a trainer correction does not transfer an archived KPI hold to the new workbook', async t => {
  const db = openDb();
  t.after(() => db.close());
  const { stageCorrection, commitCorrection } = require('../src/corrections');
  const { transaction } = require('../src/db');
  const { sendKpiHoldReply } = require('../src/kpi-hold-command');
  const { staleKpiHoldCounts } = require('../src/trainer-sheet-data');
  const trainers = [
    { id: 'a', name: 'أحمد', google_sheets: { '2026-12': 'fixture-book-a' } },
    { id: 'b', name: 'سارة', google_sheets: { '2026-12': 'fixture-book-b' } },
  ];
  loadTrainers(db, trainers);
  const targets = sheetTargets(trainers);
  const bookA = fakeWorkbook(trainers[0].name, 12, 2026);
  const bookB = fakeWorkbook(trainers[1].name, 12, 2026);
  const books = new Map([['fixture-book-a', bookA.workbook], ['fixture-book-b', bookB.workbook]]);
  const archive = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,original_at,received_at)
    VALUES (?,?,?,'note','recorded',?,?,?)`);
  const note = score => 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ' + score + '٪';
  archive.run(41, 'fixture-hold-source', 'a', note('٩٩'), 'unreadable', '2026-12-32T10:00:00Z');
  archive.run(42, 'fixture-score-a', 'a', note('٦٢'), null, '2026-12-29T12:00:00Z');
  archive.run(43, 'fixture-score-b', 'b', note('٧٣'), null, '2026-12-29T12:00:00Z');
  const now = new Date('2027-01-01T11:00:00Z'), read = [], writes = [];
  const replies = [];
  const reply = async text => { replies.push(text); };
  const chat = { id: 7 };
  const hold = (id, token) => sendKpiHoldReply(db, trainers, { message_id: id, chat }, { noteId: 41, action: 'hold', token }, reply);
  const savedHold = () => db.prepare('SELECT value FROM settings WHERE key=?').get(kpiHoldKey(41))?.value;
  const storedNote = () => db.prepare('SELECT trainer_id,original_text,draft,review FROM messages WHERE id=41').get();
  const score = book => book.weeks[3].data[0].rowData[7].values[3]?.userEnteredValue?.numberValue;
  const sync = () => syncTrainerSheets(db, targets, {
    async read(id) { read.push(id); return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); },
  }, now, () => now.getTime());
  await hold(50);
  const token = replies.at(-1).match(/\/kpihold 41 hold ([a-f0-9]{16})/u)?.[1];
  assert.ok(token);
  await hold(51, token);
  assert.match(replies.at(-1), /استُثني التقييم #41/u);
  const originalReceipt = savedHold();
  const originalNote = storedNote();
  assert.equal(JSON.parse(originalReceipt).held, true);

  transaction(db, () => stageCorrection(db, 41, { trainer_id: 'b' }));
  const draft = storedNote();
  assert.equal(JSON.parse(draft.draft).trainer_id, 'b');
  assert.deepEqual({ ...draft, draft: null }, { ...originalNote });
  await hold(52, token);
  assert.match(replies.at(-1), /لم يُحفظ التغيير[^]*\/pending تصحيح id a$/u);
  assert.equal(savedHold(), originalReceipt);
  await sync();
  assert.deepEqual(writes.sort(), ['fixture-book-a', 'fixture-book-b']);
  assert.deepEqual([score(bookA), score(bookB)], [0.62, 0.73]);
  assert.deepEqual(storedNote(), draft);
  const preservedB = structuredClone(bookB.workbook);

  transaction(db, () => commitCorrection(db, 41));
  assert.deepEqual({ ...storedNote() }, { ...originalNote, trainer_id: 'b' });
  assert.equal(savedHold(), originalReceipt);
  assert.deepEqual(staleKpiHoldCounts(db), { changed: 1, ineligible: 0 });
  await hold(53, token);
  assert.match(replies.at(-1), /لم يُحفظ التغيير[^]*\/kpicard 41$/u);
  assert.equal(savedHold(), originalReceipt);

  archive.run(44, 'fixture-new-score-a', 'a', note('٨٤'), null, '2026-12-30T12:00:00Z');
  read.length = writes.length = 0;
  await assert.rejects(sync(), error => {
    assert.equal(error.errors.length, 1);
    assert.match(error.errors[0].message, /trainer b \(2026-12\): Invalid date in recorded KPI note/u);
    return true;
  });
  assert.deepEqual(read, ['fixture-book-a']);
  assert.deepEqual(writes, ['fixture-book-a']);
  assert.deepEqual([score(bookA), score(bookB)], [0.84, 0.73]);
  assert.deepEqual(bookB.workbook, preservedB);
  await sendSyncReport(db, trainers, { message_id: 54, chat }, { month: '2026-12', localId: 'b' }, reply, () => now.getTime());
  assert.match(replies.at(-1), /سارة[^\n]+ملاحظة تقييم #41[^\n]+الاستثناء المحفوظ لا يطابق[^\n]+\/kpihold 41 hold/u);
  assert.doesNotMatch(replies.at(-1), /أحمد|استثناءات تقييم فعّالة|٩٩٪|fixture-/u);
  assert.equal(savedHold(), originalReceipt);
  assert.deepEqual(read, ['fixture-book-a']);
  assert.deepEqual(writes, ['fixture-book-a']);

  const { parseKpiHoldCommand } = require('../src/kpi-hold-input');
  const fromReport = replies.at(-1).match(/للمعاينة: (\/kpihold 41 hold)(?=\.|؛|\s|$)/u)?.[1];
  assert.ok(fromReport);
  const issuePreview = { message_id: 55, chat, text: fromReport };
  const savedAfterTransfer = storedNote();
  await sendKpiHoldReply(db, trainers, issuePreview, parseKpiHoldCommand(issuePreview), reply);
  assert.match(replies.at(-1), /التقييم #41 · سارة · 2026-12/u);
  const forB = replies.at(-1).match(/للتأكيد أرسل: (\/kpihold 41 hold [a-f0-9]{16})/u)?.[1];
  assert.ok(forB);
  assert.notEqual(forB.split(' ').at(-1), token);
  await hold(56, token);
  assert.match(replies.at(-1), /لم يُحفظ التغيير/u);
  assert.equal(savedHold(), originalReceipt);
  const confirmB = { message_id: 57, chat, text: forB };
  await sendKpiHoldReply(db, trainers, confirmB, parseKpiHoldCommand(confirmB), reply);
  assert.match(replies.at(-1), /استُثني التقييم #41[^\n]+ولم تبدأ كتابة الآن/u);
  const replacement = JSON.parse(savedHold());
  assert.equal(replacement.held, true);
  assert.equal(replacement.binding, kpiHoldContext(db, 41).binding);
  assert.notEqual(replacement.binding, JSON.parse(originalReceipt).binding);
  assert.deepEqual(staleKpiHoldCounts(db), { changed: 0, ineligible: 0 });
  assert.deepEqual(storedNote(), savedAfterTransfer);
  assert.deepEqual(read, ['fixture-book-a']);
  assert.deepEqual(writes, ['fixture-book-a']);
  assert.deepEqual(bookB.workbook, preservedB);

  archive.run(45, 'fixture-new-score-b', 'b', note('٨١'), null, '2026-12-30T14:00:00Z');
  const aBeforeResume = structuredClone(bookA.workbook);
  const protectedCells = () => bookB.weeks[3].data[0].rowData[7].values.slice(4, 6);
  const manualBeforeResume = structuredClone(protectedCells());
  read.length = writes.length = 0;
  await sync();
  assert.deepEqual(writes, ['fixture-book-b']);
  assert.deepEqual(bookA.workbook, aBeforeResume);
  assert.deepEqual(protectedCells(), manualBeforeResume);
  assert.deepEqual([score(bookA), score(bookB)], [0.84, 0.81], 'only the valid new score reaches the correct workbook');
  assert.deepEqual(storedNote(), savedAfterTransfer);
  const beforeReports = [...read], reports = async (message_id, localId) => {
    await sendSyncReport(db, trainers, { message_id, chat }, { month: '2026-12', localId }, reply, () => now.getTime());
    return replies.at(-1);
  };
  const reportB = await reports(58, 'b');
  assert.match(reportB, /استثناءات تقييم فعّالة: 1[^]*سارة · 2026-12[^\n]+\/kpicard 41/u);
  assert.doesNotMatch(reportB, /أحمد|غير صالح|٩٩٪|٨١٪|fixture-/u);
  assert.doesNotMatch(await reports(59, 'a'), /استثناءات تقييم فعّالة|\/kpicard 41|سارة|٨٤٪|fixture-/u);
  assert.deepEqual(read, beforeReports);
  assert.deepEqual(writes, ['fixture-book-b']);
});

test('the Sheets writer puts an incomplete original in the forwarding month without touching December', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي',
    google_sheets: { '2025-12': 'fake-december', '2026-01': 'fake-january' } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title) VALUES(1,'a','تقرير عابر للسنة');
    INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,original_at,received_at,task_id,card_id)
    VALUES(1,'fixture:1','a','request','recorded','أرسل تقرير عابر للسنة','2025-12-31','2025-12-31T22:30:00Z',1,101);`);
  const december = fakeWorkbook(trainer.name, 12, 2025).workbook;
  const january = fakeWorkbook(trainer.name, 1, 2026).workbook;
  const planRows = workbook => workbook.sheets[0].data[0].rowData;
  planRows(december)[5] = row({}, cell('تقرير عابر للسنة'), {}, {}, cell('خانة ديسمبر اليدوية'));
  const originalDecember = structuredClone(december);
  const manualJan = planRows(january)[5] = row({}, {}, {}, {}, {}, { note: 'ملاحظة يناير اليدوية' });
  const originalManualJan = structuredClone(manualJan);
  const books = new Map([['fake-december', december], ['fake-january', january]]);
  const writes = [];
  const api = { async read(id) { return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); } };
  const now = new Date('2026-01-02T14:00:00Z');
  const targets = sheetTargets([trainer]);
  const { planPlacementPreview } = require('../src/trainer-sheet-data');
  const placement = planPlacementPreview(db, targets, 1);
  assert.equal(placement.month, '2026-01');
  assert.equal(placement.dateSource, 'receipt');
  for (let i = 0; i < 2; i++) await syncTrainerSheets(db, targets, api, now, () => now.getTime());
  assert.deepEqual(writes, ['fake-january']);
  assert.deepEqual(december, originalDecember);
  assert.deepEqual(planRows(january)[5], originalManualJan);
  const ownedRows = planRows(january).filter(r => r.values?.some(value => value?.note?.includes('|plan:1|')));
  assert.equal(ownedRows.length, 1);
  assert.equal(ownedRows[0].values[1].userEnteredValue.stringValue, 'تقرير عابر للسنة');
  assert.equal(db.prepare('SELECT original_at FROM messages WHERE id=1').get().original_at, '2025-12-31');
});

test('monthly plans do not infer delivery timing from incomplete confirmed reply timestamps', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reply_id) VALUES
    (1,'a','تقرير أول','2026-12-15T14:00:00Z','done',11),
    (2,'a','تقرير ثان','2026-12-15T14:00:00Z','done',12);
    INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review,task_id,outcome) VALUES
    (1,'fixture:1','أرسل التقرير الأول',NULL,'2026-12-15T08:00:00Z','a','request','recorded',1,NULL),
    (2,'fixture:2','أرسل التقرير الثاني',NULL,'2026-12-15T08:00:00Z','a','request','recorded',2,NULL),
    (11,'fixture:11','رفعت الأول','2026-12-15','2026-12-15T14:30:00Z','a','reply','confirmed',1,'done'),
    (12,'fixture:12','رفعت الثاني','2026-12-15T13:00:00','2026-12-15','a','reply','confirmed',2,'done');`);
  const plan = sheetRecordsByMonth(db, 'a', ['2026-12'], new Date('2026-12-15T16:00:00Z')).get('2026-12').plans;
  assert.deepEqual(plan.map(item => item.values.slice(3)), [
    ['تم التسليم متأخر', 'آخر رد مؤكّد: رفعت الأول'],
    [null, 'آخر رد مؤكّد: رفعت الثاني'],
  ]);
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(r => r.status), ['done', 'done']);
});

test('Sheets clears only the stale generated delivery timing if the confirmed timestamps are unusable', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي', google_sheets: { '2026-12': 'fake-december' } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reply_id)
    VALUES(1,'a','تقرير الشهر','2026-12-15T14:00:00Z','done',11);
    INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review,task_id,outcome) VALUES
    (1,'fixture:1','أرسل التقرير',NULL,'2026-12-15T08:00:00Z','a','request','recorded',1,NULL),
    (11,'fixture:11','تم رفع التقرير','2026-12-15T13:00:00Z','2026-12-15T14:30:00Z','a','reply','confirmed',1,'done');`);
  const { workbook } = fakeWorkbook(trainer.name, 12, 2026);
  const plan = workbook.sheets[0].data[0].rowData;
  const writes = [];
  const api = { async read() { return structuredClone(workbook); },
    async write(id, requests) { writes.push(requests); applyCellChanges(workbook, requests); } };
  const now = new Date('2026-12-15T16:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  await sync();
  const owned = plan.find(r => r.values?.some(value => value?.note?.includes('|plan:1|')));
  assert.equal(owned.values[3].userEnteredValue.stringValue, 'تم التسليم قبل الموعد');
  const notes = structuredClone(owned.values[4]);
  assert.equal(notes.userEnteredValue.stringValue, 'آخر رد مؤكّد: تم رفع التقرير');
  owned.values[6] = { note: 'تعليق يدوي خاص', userEnteredValue: { formulaValue: '=1+1' } };
  const manual = structuredClone(owned.values[6]);
  db.exec(`UPDATE messages SET original_at='2026-12-15',received_at='2026-12-15T14:30:00' WHERE id=11`);
  markDirty(db);
  await sync();
  assert.equal(owned.values[3].userEnteredValue, undefined);
  assert.deepEqual(owned.values[4], notes);
  assert.deepEqual(owned.values[6], manual);
  assert.deepEqual({ ...db.prepare('SELECT status,last_reply_id FROM tasks WHERE id=1').get() },
    { status: 'done', last_reply_id: 11 });
  await sync();
  assert.equal(writes.length, 2);
});

test('KPI notes at year-end use exact timestamps and retain explicit reporting months', t => {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد' }]);
  db.exec(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review) VALUES
    (1,'fixture:1','تقييم جودة الشرح للأسبوع ١: ٨٠٪','2026-12-31','2026-12-31T22:10:00Z','a','note','recorded'),
    (2,'fixture:2','تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-١٢: ٦٠٪','2026-12-31T19:00:00','2026-12-31T22:20:00Z','a','note','recorded');`);
  const now = new Date('2027-01-02T12:00:00Z');
  const get = () => sheetRecordsByMonth(db, 'a', ['2026-12', '2027-01'], now);
  let records = get();
  assert.deepEqual(records.get('2026-12').evaluations.map(e => [e.week, e.score]), [[2, 0.6]]);
  assert.deepEqual(records.get('2027-01').evaluations.map(e => [e.week, e.score]), [[1, 0.8]]);
  db.exec("UPDATE messages SET received_at='2027-01-01' WHERE id=2");
  records = get();
  assert.equal(records.get('2026-12').error?.issue.noteId, 2);
  assert.deepEqual(records.get('2026-12').evaluations, []);
  assert.equal(records.get('2027-01').error, undefined);
  assert.deepEqual(records.get('2027-01').evaluations.map(e => e.score), [0.8]);
  assert.equal(db.prepare('SELECT original_at FROM messages WHERE id=1').get().original_at, '2026-12-31');
});

test('year-end KPI writer keeps the named month and holds only its workbook if time becomes unusable', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي',
    google_sheets: { '2026-12': 'fake-december', '2027-01': 'fake-january' } };
  loadTrainers(db, [trainer]);
  db.exec(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review) VALUES
    (1,'fixture:1','تقييم جودة الشرح للأسبوع ١: ٨٠٪','2026-12-31','2026-12-31T22:10:00Z','a','note','recorded'),
    (2,'fixture:2','تقييم جودة الشرح للأسبوع ٢ شهر ٢٠٢٦-١٢: ٦٠٪','2026-12-31T19:00:00','2026-12-31T22:20:00Z','a','note','recorded');`);
  const dec = fakeWorkbook(trainer.name, 12, 2026), jan = fakeWorkbook(trainer.name, 1, 2027);
  const books = new Map([['fake-december', dec.workbook], ['fake-january', jan.workbook]]);
  const scoreRow = (book, index) => book.weeks[index].data[0].rowData[7].values;
  const writes = [];
  const api = { async read(id) { return structuredClone(books.get(id)); },
    async write(id, requests) { writes.push(id); applyCellChanges(books.get(id), requests); } };
  const now = new Date('2027-01-02T12:00:00Z');
  const sync = () => syncTrainerSheets(db, sheetTargets([trainer]), api, now, () => now.getTime());
  await sync();
  assert.deepEqual(writes.sort(), ['fake-december', 'fake-january']);
  assert.equal(scoreRow(dec, 1)[3].userEnteredValue.numberValue, 0.6);
  assert.equal(scoreRow(jan, 0)[3].userEnteredValue.numberValue, 0.8);
  assert.equal(scoreRow(dec, 0)[3].userEnteredValue, undefined);
  assert.equal(scoreRow(jan, 1)[3].userEnteredValue, undefined);
  const decemberBefore = structuredClone(dec.workbook);
  writes.length = 0;
  db.exec(`UPDATE messages SET received_at='2027-01-01' WHERE id=2;
    UPDATE messages SET original_text='تقييم جودة الشرح للأسبوع ١: ٩٠٪' WHERE id=1;`);
  markDirty(db);
  await assert.rejects(sync(), error => {
    assert.equal(error.errors.length, 1);
    assert.match(error.errors[0].message, /\(2026-12\): Invalid date in recorded KPI note/u);
    return true;
  });
  assert.deepEqual(writes, ['fake-january']);
  assert.deepEqual(dec.workbook, decemberBefore);
  const januaryScore = scoreRow(jan, 0);
  assert.equal(januaryScore[3].userEnteredValue.numberValue, 0.9);
  assert.deepEqual(januaryScore[4], jan.formula);
  assert.deepEqual(januaryScore[5], jan.manual);
});

test('/sync explains a genuinely unplaced KPI note without suggesting a workbook-specific hold', async t => {
  const db = openDb();
  t.after(() => db.close());
  const trainer = { id: 'a', name: 'مدرّب تجريبي', alias: 'الفريق',
    google_sheets: { '2026-12': 'fake-december', '2027-01': 'fake-january' } };
  const other = { id: 'b', name: 'مدرّب آخر', alias: 'الفريق', google_sheets: { '2027-01': 'fake-other-january' } };
  const directory = [trainer, other];
  loadTrainers(db, directory);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review)
    VALUES (41,'synthetic-private-kpi','a','تقييم جودة الشرح للأسبوع ١: ٨٧٪','2026-12-15','2026-12-16T10:00:00','note','recorded'),
      (42,'fixture:healthy-kpi','b','تقييم جودة الشرح للأسبوع ١: ٧٠٪','2027-01-01T10:00:00Z','2027-01-01T11:00:00Z','note','recorded');`);
  const now = new Date('2027-01-02T12:00:00Z');
  const look = () => db.prepare('SELECT * FROM messages WHERE id=41').get();
  const before = look();
  const healthy = fakeWorkbook(other.name, 1, 2027);
  const writes = [];
  const api = {
    async read(id) {
      assert.equal(id, 'fake-other-january', 'unknown month must not read either affected workbook');
      return structuredClone(healthy.workbook);
    },
    async write(id, changes) {
      assert.equal(id, 'fake-other-january');
      writes.push(id);
      applyCellChanges(healthy.workbook, changes);
    },
  };
  await assert.rejects(syncTrainerSheets(db, sheetTargets(directory), api, now, () => now.getTime()),
    /Invalid date in recorded KPI note/u);
  assert.deepEqual(writes, ['fake-other-january']);
  const score = healthy.weeks[0].data[0].rowData[7].values;
  assert.equal(score[3].userEnteredValue.numberValue, 0.7);
  assert.deepEqual(score[4], healthy.formula);
  assert.deepEqual(score[5], healthy.manual);
  assert.equal(sheetSyncStatus(db, 'fake-other-january', now.getTime()).issue, undefined);
  for (const [index, month] of ['2026-12', '2027-01'].entries()) {
    const out = [];
    await sendSyncReport(db, directory, { message_id: 910 + index, chat: { id: 7 } }, { month },
      async text => out.push(text), () => now.getTime());
    assert.match(out.join('\n'), /تعذّر تحديد شهر ملاحظة التقييم #41؛ أُوقف تحديث ملفات هذا المدرّب[^\n]+بطاقة المراجعة: \/kpicard 41/u);
    assert.ok(out[0].includes('لمراجعة تقييمات هذا المدرّب التي لم يُحدَّد شهرها: /sync ' + month + ' id a'));
    assert.doesNotMatch(out[0], /لم يُحدَّد شهرها: \/sync [^\n]+id b/u);
    assert.doesNotMatch(out.join('\n'), /٨٧٪|synthetic-private-kpi|2026-12-15|2026-12-16|\/kpihold/u);
  }
  assert.deepEqual(look(), before);
  const cards = [];
  const message = { message_id: 912, text: '/kpicard 41', chat: { id: 7, type: 'private' }, from: { id: 7 } };
  await handleUpdate(db, { message }, { chatId: 7, coordinatorId: 7 }, {
    async card(_id, payload) { cards.push(payload.text); return 501; },
    async send() {},
    async upload() { assert.fail('opening a KPI card must not export'); },
  }, now);
  assert.equal(cards.length, 1);
  assert.match(cards[0], /تعذّر تحديد فترة التقييم من التاريخ المحفوظ[^\n]+إعادة التحويل لا تصلح تاريخ الرسالة الأصلية/u);
  assert.doesNotMatch(cards[0], /حوّل التقييم من جديد|\/kpihold|تمت مزامنة/u);
  const { card_id: afterCard, card_view: _view, card_rev: _rev, ...after } = look();
  const { card_id: _oldCard, card_view: _oldView, card_rev: _oldRev, ...beforeCard } = before;
  assert.equal(afterCard, 501);
  assert.deepEqual(after, beforeCard);
  const draft = '{"type":"note","trainer_id":"a","task_id":null}';
  db.prepare('UPDATE messages SET draft=? WHERE id=41').run(draft);
  const drafts = [];
  await sendSyncReport(db, directory, { message_id: 913, chat: { id: 7 } }, { month: '2027-01', localId: 'a' },
    async text => drafts.push(text), () => now.getTime());
  assert.match(drafts[0], /مسودّة التصحيح: \/correction 41/u);
  assert.doesNotMatch(drafts[0], /\/kpicard|\/kpihold|٨٧٪|synthetic-private-kpi/u);
  assert.equal(look().draft, draft);
  const add = db.prepare(`INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review,draft)
    VALUES (?,?,?,?,'bad',?,'note','recorded',?)`);
  for (const [id, trainerId, monthText, received, draftState] of [
    [43, 'a', '', 'bad', null], [44, 'a', '', 'bad', draft],
    [45, 'a', ' شهر ٢٠٢٧-٠١', 'bad', null], [46, 'b', '', 'bad', null],
    [47, 'a', '', '2027-01-01T10:00:00Z', null],
    [48, 'a', '', 'bad', null], [49, 'a', '', 'bad', null],
  ]) add.run(id, 'fixture-sample:' + id, trainerId, `تقييم جودة الشرح للأسبوع ١${monthText}: ٨٧٪`, received, draftState);
  const snapshot = () => db.prepare('SELECT * FROM messages ORDER BY id').all();
  const originalRows = snapshot();
  const scoped = [];
  await sendSyncReport(db, directory, { message_id: 914, chat: { id: 7 } }, { month: '', localId: 'a' },
    async text => scoped.push(text), () => now.getTime());
  assert.equal(scoped[0].match(/ملاحظات أخرى لهذا المدرّب/g)?.length, 1);
  assert.match(scoped[0], /ملاحظات أخرى لهذا المدرّب[^\n]+\/kpicard 43، \/correction 44، \/kpicard 48/u);
  assert.match(scoped[0], /تقييمات محفوظة لم يُحدَّد شهرها حاليًا: 5 · منها مسودّات تصحيح غير مطبّقة: 2/u);
  assert.doesNotMatch(scoped[0], /\/(?:kpicard|correction) (?:45|46|47|49)\b|٨٧٪|fixture-sample/u);
  assert.ok(scoped[0].length <= 4096);
  const broad = [];
  await sendSyncReport(db, directory, { message_id: 915, chat: { id: 7 } }, { month: '' },
    async text => broad.push(text), () => now.getTime());
  assert.doesNotMatch(broad[0], /ملاحظات أخرى لهذا المدرّب|\/kpicard 43/u);
  assert.deepEqual(broad[0].match(/لم يُحدَّد شهرها: \/sync id [ab]/gmu), ['لم يُحدَّد شهرها: /sync id a']);
  const follow = { message_id: 916, chat: { id: 7 }, text: '/sync id a' };
  const followed = [];
  await sendSyncReport(db, directory, follow, parseSyncRequest(follow), async text => followed.push(text), () => now.getTime());
  assert.match(followed[0], /ملاحظات أخرى لهذا المدرّب[^\n]+\/kpicard 43، \/correction 44، \/kpicard 48/u);
  assert.doesNotMatch(followed[0], /لم يُحدَّد شهرها: \/sync id a|\/kpicard 46|مدرّب آخر|٨٧٪/u);
  db.prepare('UPDATE messages SET received_at=? WHERE id=41').run('2027-01-01T10:00:00Z');
  const stale = [];
  await sendSyncReport(db, directory, { message_id: 917, chat: { id: 7 } }, { month: '' },
    async text => stale.push(text), () => now.getTime());
  assert.doesNotMatch(stale[0], /لم يُحدَّد شهرها: \/sync id a/u);
  const stillBlocked = [];
  await sendSyncReport(db, directory, { message_id: 918, chat: { id: 7 } }, { month: '', localId: 'a' },
    async text => stillBlocked.push(text), () => now.getTime());
  assert.match(stillBlocked[0], /تقييمات محفوظة لم يُحدَّد شهرها حاليًا: 4 · منها مسودّات تصحيح غير مطبّقة: 1/u);
  assert.doesNotMatch(stillBlocked[0], /مدرّب آخر|٨٧٪|fixture-sample/u);
  db.prepare('UPDATE messages SET received_at=? WHERE id=41').run(before.received_at);
  assert.deepEqual(snapshot(), originalRows);
  assert.deepEqual(writes, ['fake-other-january']);
});

test('unlinked KPI pages and sync totals use the same archived eligibility and hold rules', t => {
  const { unlinkedKpiPage, unlinkedKpiGroups, archivedKpiHoldContext } = require('../src/trainer-sheet-data');
  const db = openDb();
  t.after(() => db.close());
  const trainers = [
    {id:'a',name:'أحمد',google_sheets:{'2026-12':'fixture-dec'}},
    {id:'b',name:'سارة'},
  ];
  loadTrainers(db,trainers);
  const put = db.prepare(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review,draft)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const implicit='تقييم جودة الشرح للأسبوع ١: ٨٠٪';
  const explicit='تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٧-٠١: ٨٠٪';
  const midnight='2026-12-31T22:00:00Z', before='2026-12-31T21:59:59Z';
  const add = (id,text=implicit,original=midnight,received=midnight,trainer='a',type='note',review='recorded',draft=null) =>
    put.run(id,'private-fixture-'+id,text+'\nprivate-body',original,received,trainer,type,review,draft);
  add(1,implicit,before);
  add(2);
  add(3,implicit,'2026-02-30T12:00:00Z');
  add(4,explicit,before,before,'a','note','recorded','{}');
  add(5,explicit,'bad','bad');
  add(6,explicit,'bad','bad','a','note','recorded','{}');
  add(7,explicit,'bad','bad'); // Matching hold, even after the mapping is detached.
  add(8,explicit,'bad','bad'); // Stale hold.
  add(9,explicit,'bad','bad'); // Corrupt hold.
  add(10,implicit,'bad','bad'); // Cannot infer a month.
  add(11,explicit,midnight,midnight,'b');
  add(12,implicit,midnight,midnight,'b'); // No mapping and no explicit month.
  add(13,explicit,midnight,midnight,'a','note','pending');
  add(14,explicit,midnight,midnight,'a','reply');
  add(15,explicit.replace('٢٠٢٧-٠١','٢٠٢٧-١٣'));
  add(16,explicit.replace('٨٠٪','١٠١٪'));
  add(17,'ملاحظة جودة التلاخيص للأسبوع ١ شهر ٢٠٢٧-٠١: تفاصيل خاصة');
  add(18,explicit,'bad','bad');
  const hold = db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
  hold.run(kpiHoldKey(7),JSON.stringify({binding:archivedKpiHoldContext(db,7).binding,held:true,version:'a'.repeat(16)}));
  hold.run(kpiHoldKey(8),JSON.stringify({binding:'b'.repeat(64),held:true,version:'a'.repeat(16)}));
  hold.run(kpiHoldKey(9),'private-malformed');
  db.prepare("UPDATE messages SET draft='{}' WHERE id=7").run();
  const snapshot=()=>[db.prepare('SELECT * FROM messages ORDER BY id').all(),db.prepare('SELECT * FROM settings ORDER BY key').all()];
  const saved=snapshot(), linked=new Set(['2026-12']), month='2027-01';
  const first=unlinkedKpiPage(db,'a',linked,month,0,3);
  assert.deepEqual(first,{rows:[
    {id:2,month,badDate:false,editing:false},
    {id:3,month,badDate:false,editing:false},
    {id:4,month,badDate:false,editing:true},
  ],stats:{count:9,badDates:5,corrections:2}});
  const next=unlinkedKpiPage(db,'a',linked,month,4,3);
  assert.deepEqual(next,{rows:[
    {id:5,month,badDate:true,editing:false},
    {id:6,month,badDate:true,editing:true},
    {id:8,month,badDate:true,editing:false},
  ],stats:null});
  assert.deepEqual(unlinkedKpiPage(db,'a',linked,month,8,3).rows.map(r=>r.id),[9,17,18]);
  assert.deepEqual(unlinkedKpiPage(db,'a',linked,month,18,3),{rows:[],stats:null});
  const [group]=[...unlinkedKpiGroups(db,[trainers[0]],sheetTargets(trainers),month,true)];
  assert.equal(group.count,first.stats.count);
  assert.equal(group.badDates,first.stats.badDates);
  assert.deepEqual(group.dateCardIds,[5,8]);
  assert.equal(group.hasDateCorrection,true);
  assert.deepEqual(unlinkedKpiPage(db,'b',new Set(),month).rows.map(r=>r.id),[11]);
  assert.deepEqual(unlinkedKpiPage(db,'a',new Set(),month).rows.map(r=>r.id),[4,5,6,8,9,17,18]);
  assert.deepEqual(unlinkedKpiPage(db,'a',new Set(['2026-12',month]),month),{rows:[],stats:{count:0,badDates:0,corrections:0}});
  assert.deepEqual(snapshot(),saved);
  assert.doesNotMatch(JSON.stringify([first,next]),/private|٨٠|جودة|bad"/u);
});

test('unplaced KPI review pages find all implicit date blockers beyond the bounded diagnostic sample', async t => {
  const { unplacedKpiPage, unplacedKpiReviewSample } = require('../src/trainer-sheet-data');
  const db=openDb();
  t.after(()=>db.close());
  const trainers=[{id:'a',name:'Synthetic A',google_sheets:{'2026-12':'fixture-dec','2027-01':'fixture-jan'}},
    {id:'b',name:'Synthetic B',google_sheets:{'2027-01':'fixture-other'}}];
  loadTrainers(db,trainers);
  const put=db.prepare(`INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review,draft)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const implicit='تقييم جودة الشرح للأسبوع ١: ٨٧٪';
  const explicit='تقييم جودة الشرح للأسبوع ١ شهر ٢٠٢٧-٠١: ٨٧٪';
  const add=(id,text=implicit,trainer='a',original='bad',received='bad',type='note',review='recorded',draft=null)=>
    put.run(id,'private-fixture:'+id,trainer,text,original,received,type,review,draft);
  db.exec('BEGIN');
  for(let id=1;id<=128;id++) add(id,'non-evaluation private note');
  for(let id=129;id<=141;id++) add(id,implicit,'a','2026-02-30T12:00:00Z','2027-01-01T10:00:00', 'note','recorded',id===140?'{}':null);
  add(142,explicit);
  add(143,implicit,'b');
  add(144,implicit,'a','bad','2027-01-01T10:00:00Z');
  add(145,implicit,'a','2027-01-01T10:00:00Z','bad');
  add(146,implicit,'a','bad','bad','reply');
  add(147,implicit,'a','bad','bad','note','pending');
  add(148,implicit.replace('٨٧٪','١٠١٪'));
  add(149,'ملاحظة جودة التلاخيص للأسبوع ١: private comment');
  add(150,'ملاحظة جودة التلاخيص للأسبوع ١:   ');
  db.exec('COMMIT');
  const snapshot=()=>db.prepare('SELECT * FROM messages ORDER BY id').all();
  const before=snapshot();
  assert.deepEqual(unplacedKpiReviewSample(db,'a',new Set()),[], 'old diagnostic deliberately scans only the first 128 candidates');
  const first=unplacedKpiPage(db,'a');
  assert.deepEqual(first.stats,{count:14,corrections:1});
  assert.deepEqual(first.rows.map(r=>r.id),Array.from({length:11},(_,i)=>129+i));
  const next=unplacedKpiPage(db,'a',138);
  assert.deepEqual(next,{rows:[
    {id:139,editing:false},{id:140,editing:true},{id:141,editing:false},{id:149,editing:false},
  ],stats:null});
  assert.deepEqual(unplacedKpiPage(db,'b').rows,[{id:143,editing:false}]);
  assert.deepEqual(unplacedKpiPage(db,'a',149),{rows:[],stats:null});
  assert.doesNotMatch(JSON.stringify([first,next]),/private|٨٧|جودة|bad/u);
  let preflight;
  const message={message_id:12345,chat:{id:7},text:'/sync id a'};
  await sendSyncReport(db,trainers,message,parseSyncRequest(message),async text=>{preflight=text;},
    ()=>Date.parse('2027-01-02T10:00:00Z'));
  assert.match(preflight,/تقييمات محفوظة لم يُحدَّد شهرها حاليًا: 14 · منها مسودّات تصحيح غير مطبّقة: 1/u);
  assert.match(preflight,/بلا نتيجة مسجّلة: 2/u);
  assert.doesNotMatch(preflight,/Synthetic B|private|٨٧|جودة|bad/u);
  assert.ok(preflight.length<=4096);

  assert.throws(()=>sheetRecordsByMonth(db,'a',['2026-12','2027-01'],new Date('2027-01-02T10:00:00Z')),
    error=>error.issue?.noteId===129 && error.issue.monthUnknown===true);
  // Repair only the first recorded date; other genuine blockers stay discoverable.
  db.prepare("UPDATE messages SET received_at='2027-01-01T10:00:00Z' WHERE id=129").run();
  assert.equal(unplacedKpiPage(db,'a').stats.count,13);
  assert.equal(unplacedKpiPage(db,'a').rows[0].id,130);
  assert.throws(()=>sheetRecordsByMonth(db,'a',['2026-12','2027-01'],new Date('2027-01-02T10:00:00Z')),
    error=>error.issue?.noteId===130 && error.issue.monthUnknown===true);
  db.prepare("UPDATE messages SET received_at='2027-01-01T10:00:00' WHERE id=129").run();
  assert.deepEqual(snapshot(),before);
});

test('current plan date counts show closed and undated blockers before sync and after a local repair', async t => {
  const { planDateStats, planDatePage, planDateBackupWarnings }=require('../src/trainer-sheet-data');
  const db=openDb();t.after(()=>db.close());
  const trainers=[{id:'a',name:'Synthetic A',google_sheets:{'2027-01':'fixture-a-jan','2026-12':'fixture-a-dec'}},
    {id:'b',name:'Synthetic B',google_sheets:{'2027-01':'fixture-b-jan'}}];
  loadTrainers(db,trainers);
  const task=db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status,due_draft) VALUES (?,?,'private title',?,?,?)");
  const msg=db.prepare("INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review,task_id,draft) VALUES (?,?,?,'private text',?,?,'request',?,?,?)");
  const valid='2027-01-01T10:00:00Z', invalid='2026-02-30T12:00:00Z';
  const add=(id,who,due,original,received,status='waiting',link=id,review='recorded',draft=null,dueDraft=null)=>{
    task.run(id,who,due,status,dueDraft);
    msg.run(id,'private-fixture-'+id,who,original,received,review,link,draft);
  };
  add(1,'a',invalid,valid,valid,'done');
  add(2,'a',null,invalid,'bad');
  add(3,'a','',null,'bad','done');
  add(4,'a','bad',valid,valid,'waiting',4,'recorded','{}','{}');
  add(5,'a',null,invalid,valid);
  add(6,'a',valid,invalid,'bad');
  add(7,'b',null,invalid,'bad');
  add(8,'a',null,invalid,'bad','waiting',null); // Accepted legacy link, not a task card.
  const snapshot=()=>[db.prepare('SELECT * FROM tasks ORDER BY id').all(),db.prepare('SELECT * FROM messages ORDER BY id').all()];
  const saved=snapshot();
  const first=planDatePage(db,'a',0,3);
  assert.deepEqual(first.stats,{count:5,deadlines:2,completedDeadlines:1,completed:2,requests:3,corrections:1,deadlineDrafts:1});
  assert.deepEqual(first.rows,[
    {id:1,reason:'deadline',completed:true,canOpen:true,hasDraft:false,hasDueDraft:false},
    {id:2,reason:'request_date',completed:false,canOpen:true,hasDraft:false,hasDueDraft:false},
    {id:3,reason:'request_date',completed:true,canOpen:true,hasDraft:false,hasDueDraft:false},
  ]);
  assert.deepEqual(planDatePage(db,'a',3),{rows:[
    {id:4,reason:'deadline',completed:false,canOpen:true,hasDraft:true,hasDueDraft:true},
    {id:8,reason:'request_date',completed:false,canOpen:false,hasDraft:false,hasDueDraft:false},
  ],stats:null});
  assert.deepEqual(planDateBackupWarnings(db),{deadlines:2,completed:1,requests:4});
  assert.equal(planDateStats(db,'b').count,1);
  assert.throws(()=>sheetRecordsByMonth(db,'a',['2026-12','2027-01'],new Date(valid)),/Invalid date for task/u);
  let messageId=1200;
  const report=async text=>{
    const message={message_id:messageId++,chat:{id:7},text};let answer;
    await sendSyncReport(db,trainers,message,parseSyncRequest(message),async out=>{answer=out;},()=>Date.parse(valid));
    assert.doesNotMatch(answer,/private title|private text|private-fixture|2026-02-30|bad/u);
    assert.ok(answer.length<=4096);
    return answer;
  };
  const before=await report('/sync id a');
  assert.match(before,/تكليفات محفوظة لا يمكن تحديد شهر خطتها حاليًا: 5 · منها مكتملة: 2/u);
  assert.match(before,/مواعيد محفوظة غير صالحة: 2 · بلا موعد أو تاريخ طلب صالح: 3/u);
  assert.match(before,/بلا نتيجة مسجّلة: 2/u);
  assert.doesNotMatch(before,/Synthetic B/u);
  assert.doesNotMatch(await report('/sync'),/تكليفات محفوظة لا يمكن تحديد شهر خطتها حاليًا/u);
  assert.match(await report('/sync id b'),/تكليفات محفوظة لا يمكن تحديد شهر خطتها حاليًا: 1 · منها مكتملة: 0/u);
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run(valid);
  const fixed=await report('/sync 2027-01 id a');
  assert.match(fixed,/تكليفات محفوظة لا يمكن تحديد شهر خطتها حاليًا: 4 · منها مكتملة: 1/u);
  assert.match(fixed,/مواعيد محفوظة غير صالحة: 1 · بلا موعد أو تاريخ طلب صالح: 3/u);
  assert.equal(planDatePage(db,'a').rows[0].id,2);
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run(invalid);
  assert.deepEqual(snapshot(),saved);
});

test('a confirmed undated delivery cannot turn a known late reply into a definite late classification', t => {
  const db=openDb();t.after(()=>db.close());
  loadTrainers(db,[{id:'a',name:'أحمد'},{id:'b',name:'سارة'}]);
  const due='2026-12-15T14:00:00Z', early='2026-12-15T13:00:00Z', late='2026-12-15T14:30:00Z', invalid='2026-12-15';
  const task=db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reply_id) VALUES (?,'a','fixture',?,'done',?)");
  const message=db.prepare(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review,task_id,outcome)
    VALUES (?,?,?, ?,?,?,?,?,?,?)`);
  const reply=(id,taskId,original,received,who='a',review='confirmed',outcome='done')=>
    message.run(id,'fixture:'+id,'رد تجريبي',original,received,who,'reply',review,taskId,outcome);
  for (let id=1;id<=5;id++){
    task.run(id,due,10+id);
    message.run(id,'fixture:'+id,'طلب تجريبي',null,early,'a','request','recorded',id,null);
    reply(10+id,id,id===2?early:id===3?invalid:late,id===3?invalid:late);
  }
  reply(21,1,invalid,invalid); // Known late + unknown => not proven late.
  reply(22,2,invalid,invalid); // Known timely + unknown => proven timely.
  reply(23,3,invalid,invalid); // No known completion time.
  reply(24,4,invalid,invalid,'b'); // Wrong trainer: doesn't poison timing.
  reply(25,4,invalid,invalid,'a','pending'); // Unconfirmed: ignored.
  reply(26,4,invalid,invalid,'a','confirmed','followup'); // Not a delivery.
  reply(27,5,invalid,late); // Valid receipt fallback means late remains proven.
  const snapshot=()=>[db.prepare('SELECT * FROM tasks ORDER BY id').all(),db.prepare('SELECT * FROM messages ORDER BY id').all()];
  const before=snapshot();
  const result=()=>Object.fromEntries(sheetRecordsByMonth(db,'a',['2026-12'],new Date(late)).get('2026-12').plans.map(p=>[p.id,p.values[3]]));
  assert.deepEqual(result(),{1:null,2:'تم التسليم قبل الموعد',3:null,4:'تم التسليم متأخر',5:'تم التسليم متأخر'});
  assert.deepEqual(snapshot(),before);
  db.prepare('UPDATE messages SET received_at=? WHERE id=21').run(late);
  assert.equal(result()[1],'تم التسليم متأخر');
  db.prepare('UPDATE messages SET original_at=? WHERE id=21').run(due);
  assert.equal(result()[1],'تم التسليم قبل الموعد');
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(r=>r.status),Array(5).fill('done'));
});

test('Sheets removes only an unproven late classification and restores it when all delivery times are known', async t => {
  const db=openDb();t.after(()=>db.close());
  const trainer={id:'a',name:'مدرّب تجريبي',google_sheets:{'2026-12':'fake-december'}};
  loadTrainers(db,[trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reply_id)
    VALUES(1,'a','تقرير الشهر','2026-12-15T14:00:00Z','done',11);
    INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review,task_id,outcome) VALUES
    (1,'fixture:1','أرسل التقرير',NULL,'2026-12-15T08:00:00Z','a','request','recorded',1,NULL),
    (11,'fixture:11','تم رفع التقرير','2026-12-15T14:30:00Z','2026-12-15T14:35:00Z','a','reply','confirmed',1,'done');`);
  const {workbook}=fakeWorkbook(trainer.name,12,2026);
  const plan=workbook.sheets[0].data[0].rowData,writes=[];
  const api={async read(){return structuredClone(workbook);},async write(id,requests){writes.push(requests);applyCellChanges(workbook,requests);}};
  const now=new Date('2026-12-15T16:00:00Z'),sync=()=>syncTrainerSheets(db,sheetTargets([trainer]),api,now,()=>now.getTime());
  await sync();
  const owned=plan.find(r=>r.values?.some(value=>value?.note?.includes('|plan:1|')));
  assert.equal(owned.values[3].userEnteredValue.stringValue,'تم التسليم متأخر');
  const notes=structuredClone(owned.values[4]), task=()=>db.prepare('SELECT * FROM tasks WHERE id=1').get(), before=task();
  owned.values[6]={note:'تعليق يدوي خاص',userEnteredValue:{formulaValue:'=1+1'}};
  const manual=structuredClone(owned.values[6]);
  db.exec(`INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review,task_id,outcome)
    VALUES(12,'fixture:12','رد تسليم محفوظ','2026-12-15','2026-12-15T13:00:00','a','reply','confirmed',1,'done');`);
  markDirty(db);
  await sync();
  assert.equal(owned.values[3].userEnteredValue,undefined);
  assert.deepEqual(owned.values[4],notes);
  assert.deepEqual(owned.values[6],manual);
  assert.deepEqual(task(),before);
  await sync();
  assert.equal(writes.length,2);
  db.prepare("UPDATE messages SET received_at='2026-12-15T14:10:00Z' WHERE id=12").run();
  markDirty(db);await sync();
  assert.equal(owned.values[3].userEnteredValue.stringValue,'تم التسليم متأخر');
  db.prepare("UPDATE messages SET original_at='2026-12-15T13:59:59Z' WHERE id=12").run();
  markDirty(db);await sync();
  assert.equal(owned.values[3].userEnteredValue.stringValue,'تم التسليم قبل الموعد');
  await sync();
  assert.equal(writes.length,4);
  assert.deepEqual(owned.values[4],notes);
  assert.deepEqual(owned.values[6],manual);
  assert.deepEqual(task(),before);
});

test('plan preview and scoped sync explain uncertain completion timing without reporting a false late delivery', async t => {
  const { completionTimingUncertaintyCount, completionTimingUncertaintySummary }=require('../src/trainer-sheet-data');
  const { sendPlanPreviewReply }=require('../src/plan-preview-command');
  const db=openDb();t.after(()=>db.close());
  const trainers=[{id:'a',name:'Synthetic A',google_sheets:{'2027-01':'private-jan','2026-12':'private-dec'}},
    {id:'b',name:'Synthetic B',google_sheets:{'2027-01':'private-other'}}];
  loadTrainers(db,trainers);
  const task=db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reply_id) VALUES (?,?,'private title',?,'done',?)");
  const put=db.prepare(`INSERT INTO messages(id,message_key,trainer_id,original_text,original_at,received_at,type,review,task_id,outcome)
    VALUES (?,?,?,'private text',?,?,?,?,?,?)`);
  const due='2026-12-31T22:00:00Z',early='2026-12-31T21:59:59Z',late='2027-01-01T00:00:00Z',dec='2026-12-30T14:00:00Z';
  const add=(id,who,deadline,delivery)=>{
    task.run(id,who,deadline,id+100);
    put.run(id,'private-fixture-'+id,who,null,early,'request','recorded',id,null);
    put.run(id+100,'private-known-'+id,who,delivery,delivery,'reply','confirmed',id,'done');
  };
  const unknown=(id,taskId,who='a',review='confirmed',outcome='done')=>
    put.run(id,'private-unknown-'+id,who,'bad original','bad receipt','reply',review,taskId,outcome);
  add(1,'a',due,late); unknown(201,1);
  add(2,'a',due,early); unknown(202,2);
  add(3,'a',due,late); unknown(203,3,'a','pending'); unknown(204,3,'b'); unknown(205,3,'a','confirmed','followup');
  add(4,'a',dec,'bad original'); unknown(206,4);
  add(5,'a',null,'bad original'); unknown(207,5);
  add(6,'b',due,late); unknown(208,6,'b');
  add(7,'a','2027-02-01T10:00:00Z','bad original'); unknown(209,7); // Unlinked month.
  const snapshot=()=>[db.prepare('SELECT * FROM tasks ORDER BY id').all(),db.prepare('SELECT * FROM messages ORDER BY id').all()];
  const before=snapshot(), targets=sheetTargets(trainers);
  assert.equal(completionTimingUncertaintyCount(db,'a',['2027-01']),1);
  assert.equal(completionTimingUncertaintyCount(db,'a',['2026-12','2027-01']),2);
  assert.equal(completionTimingUncertaintyCount(db,'a',['2027-02']),1);
  assert.equal(completionTimingUncertaintyCount(db,'b',['2027-01']),1);
  assert.equal(completionTimingUncertaintyCount(db,'a',[]),0);
  let messageId=2000;
  const now=()=>Date.parse(late);
  const verifyPrivate=text=>{assert.ok(text.length<=4096);assert.doesNotMatch(text,/private|bad original|bad receipt|2026-12-31T21:59:59/u);};
  const preview=async id=>{
    let output;await sendPlanPreviewReply(db,trainers,{message_id:messageId++,chat:{id:7}},{taskId:id},async text=>{output=text;},'n8n',now);
    verifyPrivate(output);return output;
  };
  const report=async text=>{
    const message={message_id:messageId++,chat:{id:7},text};let output;
    await sendSyncReport(db,trainers,message,parseSyncRequest(message),async answer=>{output=answer;},now);
    verifyPrivate(output);return output;
  };
  const uncertain=await preview(1);
  assert.match(uncertain,/توقيت التسليم غير محسوم[^\n]+تبقى حالة التكليف مكتملًا[^\n]+لا يعتبره متأخرًا/u);
  for(const id of [2,3,5]) assert.doesNotMatch(await preview(id),/توقيت التسليم غير محسوم/u);
  assert.match(await preview(4),/توقيت التسليم غير محسوم/u);
  const monthReport=await report('/sync 2027-01 id a');
  assert.match(monthReport,/تكليفات مكتملة توقيت تسليمها غير محسوم محليًا: 1/u);
  assert.deepEqual([...monthReport.matchAll(/\/planpreview (\d+)/gu)].map(m=>Number(m[1])),[1]);
  assert.match(monthReport,/معاينات التكليفات: \/planpreview 1$/mu);
  const trainerReport=await report('/sync id a');
  assert.match(trainerReport,/تكليفات مكتملة توقيت تسليمها غير محسوم محليًا: 2/u);
  assert.match(trainerReport,/معاينات التكليفات: \/planpreview 1، \/planpreview 4$/mu);
  assert.doesNotMatch(await report('/sync'),/تكليفات مكتملة توقيت تسليمها غير محسوم/u);
  const plans=sheetRecordsByMonth(db,'a',['2027-01','2026-12'],new Date(late));
  const jan=Object.fromEntries(plans.get('2027-01').plans.map(p=>[p.id,p.values[3]]));
  assert.deepEqual(jan,{1:null,2:'تم التسليم قبل الموعد',3:'تم التسليم متأخر'});
  assert.deepEqual(snapshot(),before);
  db.prepare('UPDATE messages SET received_at=? WHERE id=201').run(late);
  assert.equal(completionTimingUncertaintyCount(db,'a',['2027-01']),0);
  assert.doesNotMatch(await preview(1),/توقيت التسليم غير محسوم/u);
  assert.doesNotMatch(await report('/sync 2027-01 id a'),/تكليفات مكتملة توقيت تسليمها غير محسوم/u);
  const repairedReport=await report('/sync id a');
  assert.match(repairedReport,/تكليفات مكتملة توقيت تسليمها غير محسوم محليًا: 1/u);
  assert.match(repairedReport,/معاينات التكليفات: \/planpreview 4$/mu);
  assert.doesNotMatch(repairedReport,/\/planpreview 1\b/u);
  assert.equal(sheetRecordsByMonth(db,'a',['2027-01'],new Date(late)).get('2027-01').plans[0].values[3],'تم التسليم متأخر');
  db.prepare("UPDATE messages SET received_at='bad receipt' WHERE id=201").run();
  assert.deepEqual(snapshot(),before);
  for(let id=8;id<=11;id++){
    add(id,'a',due,'bad original'); unknown(210+id,id);
  }
  const expanded=snapshot();
  assert.deepEqual(completionTimingUncertaintySummary(db,'a',['2027-01']),{count:5,ids:[1,8,9]});
  assert.deepEqual(completionTimingUncertaintySummary(db,'a',['2027-01'],0),{count:5,ids:[]});
  const sampleReport=await report('/sync 2027-01 id a');
  assert.match(sampleReport,/تكليفات مكتملة توقيت تسليمها غير محسوم محليًا: 5/u);
  const samples=sampleReport.match(/^أمثلة للمعاينة: ([^\n]+)$/mu)?.[1];
  assert.equal(samples,'/planpreview 1، /planpreview 8، /planpreview 9');
  for(const id of [1,8,9]) assert.match(await preview(id),/توقيت التسليم غير محسوم/u);
  assert.doesNotMatch(sampleReport,/\/planpreview (?:2|3|4|5|6|7|10|11)\b/u);
  assert.deepEqual(snapshot(),expanded);
});

test('invalid reserved ownership keys never duplicate or clear linked tasks or evaluations', async t => {
  const db = openDb(); t.after(() => db.close());
  const trainers = [
    { id: 'a', name: 'مدرب أول', google_sheets: { '2026-01': 'synthetic-private-first' } },
    { id: 'b', name: 'مدرب ثان', google_sheets: { '2026-01': 'synthetic-private-second' } },
  ];
  loadTrainers(db, trainers);
  const books = trainers.map(trainer => fakeWorkbook(trainer.name, 1, 2026));
  const [first, second] = books, ids = trainers.map(t => t.google_sheets['2026-01']);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture task','2026-01-02T10:00:00Z'),(2,'b','private fixture other task','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:plan:1','a','request','recorded',1,'يرجى إرسال تقرير الحضور','2026-01-01T10:00:00Z'),
    (2,'fixture:plan:2','b','request','recorded',2,'يرجى إرسال تقرير الحضور','2026-01-01T10:00:00Z');`);
  const plan = first.workbook.sheets[0].data[0].rowData;
  const week = first.weeks[1].data[0].rowData;
  let now = Date.parse('2026-01-01T12:00:00Z'), writes = [];
  const add = (key, score, who) => db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,'note','recorded')`).run(key, 'تقييم جودة الشرح للأسبوع ٢: '+score+'٪', new Date(now).toISOString(), who);
  add('fixture:a:1','٨٠','a'); add('fixture:b:1','٨٠','b');
  const api = {
    async read(id) { return structuredClone(books[ids.indexOf(id)].workbook); },
    async write(id, requests) { writes.push(id); applyCellChanges(books[ids.indexOf(id)].workbook, requests); },
  };
  const sync = () => syncTrainerSheets(db, sheetTargets(trainers), api, new Date(now), () => now);
  const status = () => sheetSyncStatus(db, ids[0], now);
  const report = async message_id => {
    const m = {message_id,text:'/sync 2026-01',chat:{id:7,type:'private'}}, out=[];
    await sendSyncReport(db, trainers, m, parseSyncRequest(m), async text=>out.push(text), ()=>now);
    const text=out.join('\n');
    assert.doesNotMatch(text,/synthetic-private|private fixture|private-broken|\|plan:|\|kpi:|[a-f0-9]{64}|٨٠٪|٦٠٪/u);
    return text;
  };
  await sync();
  const success = status().lastSuccess;
  const originalRow = structuredClone(plan[5]);
  const markers = originalRow.values.filter(c=>c?.note?.includes('|plan:1|'));
  assert.ok(markers.length >= 2);
  assert.equal(week[7].values[3].userEnteredValue.numberValue,0.8);
  const originalScore = structuredClone(week[7].values[3]);
  const archive = structuredClone(first.weeks[1]);
  archive.properties = {...archive.properties,sheetId:20,title:'أرشيف الأسبوع الثاني'};
  archive.data[0].rowData[7].values[3].note = 'متابعة المدربين|kpi:99|private-broken';
  first.workbook.sheets.push(archive);
  const archiveBefore = structuredClone(archive);
  const manual = {note:'ملاحظة يدوية تتضمن متابعة المدربين|private-broken',userEnteredValue:{formulaValue:'=1+1'}};
  plan[8] = row(manual);
  now += 60_000;
  db.exec("UPDATE tasks SET due_at='2026-01-03T10:00:00Z'");
  add('fixture:a:2','٦٠','a'); add('fixture:b:2','٦٠','b');
  writes = [];
  for (const key of ['plan:private-broken','plan:0','plan:01','plan:9007199254740992','plan:1\n','', 'task:1']) {
    plan[5] = structuredClone(originalRow);
    for (const c of plan[5].values) {
      if (c?.note?.includes('|plan:1|')) c.note = c.note.replace('|plan:1|','|'+key+'|');
    }
    const before=structuredClone(first.workbook);
    await assert.rejects(sync(), /invalid ownership marker key/u);
    assert.deepEqual(first.workbook,before);
    assert.deepEqual(writes,[ids[1]]);
    assert.equal(status().issue.code,'sheet_marker_key_invalid');
    assert.equal(status().lastSuccess,success);
  }
  assert.equal(second.weeks[1].data[0].rowData[7].values[3].userEnteredValue.numberValue,0.6);
  assert.match(await report(1),/مفتاح علامة ربط غير صالح[^\n]+خطة المهام[^\n]+[A-E]6[^\n]+لم تُكتب تغييرات/u);
  plan[5] = originalRow;
  for (const key of ['kpi:99','kpi:02','kpi:-1','kpi:2\n','private-broken']) {
    week[7].values[3] = {...originalScore,note:originalScore.note.replace('|kpi:2|','|'+key+'|')};
    const before=structuredClone(first.workbook);
    await assert.rejects(sync(), /invalid ownership marker key/u);
    assert.deepEqual(first.workbook,before);
    assert.deepEqual(writes,[ids[1]]);
    assert.equal(status().lastSuccess,success);
  }
  assert.match(await report(2),/مفتاح علامة ربط غير صالح[^\n]+الأسبوع 2[^\n]+D8[^\n]+لم تُكتب تغييرات/u);
  week[7].values[3] = originalScore;
  now += 60_000;
  await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.deepEqual(plan.flatMap((r,i)=>r.values?.some(c=>c?.note?.includes('|plan:1|'))?[i]:[]),[5]);
  assert.equal(plan[5].values[2].userEnteredValue.stringValue,'2026-01-03 12:00');
  assert.equal(week[7].values[3].userEnteredValue.numberValue,0.6);
  assert.deepEqual(week[7].values[4],first.formula);
  assert.deepEqual(week[7].values[5],first.manual);
  assert.deepEqual(plan[8].values[0],manual);
  assert.deepEqual(archive,archiveBefore);
  assert.equal(status().issue,undefined);
  await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
});

test('a same-workbook plan move cannot leave a protected original marker and create a duplicate', async t => {
  const db=openDb(); t.after(()=>db.close());
  const trainers=[
    {id:'a',name:'مدرب أول',google_sheets:{'2026-01':'synthetic-private-first'}},
    {id:'b',name:'مدرب ثان',google_sheets:{'2026-01':'synthetic-private-second'}},
  ];
  loadTrainers(db,trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture task','2026-01-02T10:00:00Z'),
    (2,'b','private fixture other task','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','b','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const books=trainers.map(x=>fakeWorkbook(x.name,1,2026)),ids=trainers.map(x=>x.google_sheets['2026-01']);
  const [first,second]=books, rows=first.workbook.sheets[0].data[0].rowData, other=second.workbook.sheets[0].data[0].rowData;
  let now=Date.parse('2026-01-01T12:00:00Z'), writes=[];
  const api={
    async read(id){return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  };
  const sync=()=>syncTrainerSheets(db,sheetTargets(trainers),api,new Date(now),()=>now);
  const status=()=>sheetSyncStatus(db,ids[0],now);
  const marked=()=>rows.flatMap((r,i)=>r.values?.some(c=>c?.note?.includes('|plan:1|'))?[i]:[]);
  const report=async message_id=>{
    const m={message_id,text:'/sync 2026-01',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,trainers,m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');
    assert.doesNotMatch(text,/synthetic-private|private fixture|fixture damaged|\|plan:|[a-f0-9]{64}|2026-01-02 12:00/u);
    return text;
  };
  await sync();
  assert.deepEqual(marked(),[5]);
  const success=status().lastSuccess;
  const source=rows[5].values, original=structuredClone(source[2]);
  const originalTitle=structuredClone(source[1]);
  source[1].userEnteredValue={formulaValue:'=1+1'};
  source[1].note+='\nملاحظة يدوية محمية';
  const manualValue=structuredClone(source[1].userEnteredValue);
  source[2].note+='|fixture damaged checksum';
  const damaged=structuredClone(first.workbook);
  now+=60_000;
  db.exec("UPDATE tasks SET due_at='2026-01-10T10:00:00Z'");
  writes=[];
  for(let attempt=0;attempt<2;attempt++){
    await assert.rejects(sync(),/Plan move has a protected source marker/u);
    assert.deepEqual(writes,[ids[1]]);
    assert.deepEqual(first.workbook,damaged);
    assert.deepEqual(marked(),[5]);
    assert.equal(status().lastSuccess,success);
    assert.equal(status().issue.code,'plan_move_protected_marker');
  }
  assert.equal(other[11].values[2].userEnteredValue.stringValue,'2026-01-10 12:00');
  assert.match(await report(1),/تعذّر نقل تكليف بين أسابيع خطة المهام[^\n]+الأسبوع 1[^\n]+C6[^\n]+لم تُكتب تغييرات/u);
  source[2].note=original.note;
  now+=60_000;
  await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.deepEqual(marked(),[11]);
  assert.deepEqual(source[1],{userEnteredValue:manualValue,note:'ملاحظة يدوية محمية'});
  assert.deepEqual(source[2],{});
  assert.equal(rows[11].values[1].userEnteredValue.stringValue,originalTitle.userEnteredValue.stringValue);
  assert.equal(rows[11].values[2].userEnteredValue.stringValue,'2026-01-10 12:00');
  assert.equal(status().issue,undefined);
  await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  now+=60_000;
  db.exec("UPDATE tasks SET due_at='2026-01-11T10:00:00Z' WHERE id=1");
  await sync();
  assert.deepEqual(marked(),[11]);
  assert.equal(rows[11].values[2].userEnteredValue.stringValue,'2026-01-11 12:00');
  assert.deepEqual(writes,[ids[1],ids[0],ids[0]]);
});

test('protected plan status differences are reported without overwriting manual status or changing local completion', async t => {
  const db=openDb();t.after(()=>db.close());
  const trainers=[
    {id:'a',name:'مدرب أول',google_sheets:{'2026-01':'synthetic-private-first'}},
    {id:'b',name:'مدرب ثان',google_sheets:{'2026-01':'synthetic-private-second'}},
  ];
  loadTrainers(db,trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture task','2026-01-02T10:00:00Z'),
    (2,'b','private fixture other task','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','b','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const books=trainers.map(trainer=>fakeWorkbook(trainer.name,1,2026)),ids=trainers.map(x=>x.google_sheets['2026-01']);
  const rows=books[0].workbook.sheets[0].data[0].rowData,other=books[1].workbook.sheets[0].data[0].rowData;
  let now=Date.parse('2026-01-02T09:00:00Z'), reads=[],writes=[],fail=false;
  const sync=()=>syncTrainerSheets(db,sheetTargets(trainers),{
    async read(id){reads.push(id);if(fail&&id===ids[0])throw Error('synthetic read failure');return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now,{recheckProtectedCells:true});
  const status=()=>sheetSyncStatus(db,ids[0],now);
  const report=async(message_id,text='/sync 2026-01')=>{
    const m={message_id,text,chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,trainers,m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const result=out.join('\n');
    assert.doesNotMatch(result,/synthetic-private|private fixture|private manual|\|plan:|[a-f0-9]{64}|=1\+1/u);
    return result;
  };
  await sync();
  const cell=rows[5].values[3];
  assert.equal(cell.userEnteredValue.stringValue,'لم يبدأ');
  cell.userEnteredValue={formulaValue:'=1+1'};
  cell.note+='\nprivate manual note';
  const manual=structuredClone(cell);
  now+=60_000;
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,original_at,received_at,outcome) VALUES
    (11,'fixture:reply1','a','reply','confirmed',1,'تم إرسال التقرير','2026-01-02T09:01:00Z','2026-01-02T09:01:00Z','done'),
    (12,'fixture:reply2','b','reply','confirmed',2,'تم إرسال التقرير','2026-01-02T09:01:00Z','2026-01-02T09:01:00Z','done');
    UPDATE tasks SET status='done',last_reply_id=id+10;`);
  const local=()=>db.prepare('SELECT * FROM tasks ORDER BY id').all(),before=local();
  await sync();
  assert.deepEqual(cell,manual);
  assert.equal(other[5].values[3].userEnteredValue.stringValue,'تم التسليم قبل الموعد');
  assert.deepEqual(status().protectedPlanStatuses,{count:1,cells:['D6']});
  const success=status().lastSuccess;
  assert.match(await report(1),/حالات تسليم في الخطة تختلف عن السجل المحلي وبقيت محمية[^\n]+1 \(D6\)/u);
  assert.doesNotMatch(await report(2,'/sync 2026-01 id b'),/حالات تسليم في الخطة تختلف/u);
  assert.deepEqual(local(),before);
  reads=[];writes=[];
  await sync();
  assert.deepEqual(reads,[]);
  now+=3600000; fail=true;
  await assert.rejects(sync(),/synthetic read failure/u);
  assert.deepEqual(status().protectedPlanStatuses,{count:1,cells:['D6']});
  assert.equal(status().lastSuccess,success);
  assert.deepEqual(writes,[]);
  fail=false;
  // A coordinator resolves the discrepancy manually. The bot verifies
  // agreement on a fresh read, without touching the manual value or note.
  cell.userEnteredValue={stringValue:'تم التسليم قبل الموعد'};
  const resolved=structuredClone(cell);
  now+=60000;
  await sync();
  assert.deepEqual(cell,resolved);
  assert.equal(status().protectedPlanStatuses,undefined);
  assert.doesNotMatch(await report(3),/حالات تسليم في الخطة تختلف/u);
  assert.deepEqual(writes,[]);
  assert.deepEqual(local(),before);
  // If a confirmed delivery's time becomes unreadable, a manually
  // retained classification is still not evidence of timely completion.
  db.exec("UPDATE messages SET original_at='invalid',received_at='invalid' WHERE id=11");
  now+=60000;
  await sync();
  assert.deepEqual(cell,{userEnteredValue:resolved.userEnteredValue,note:'private manual note'});
  assert.deepEqual(status().protectedPlanStatuses,{count:1,cells:['D6']});
  assert.match(await report(4),/حالات تسليم في الخطة تختلف[^\n]+D6/u);
  assert.deepEqual(local(),before);
  // Fail closed on corrupted observations; only safe D coordinates may
  // appear in the report. A scheduled read rebuilds the observation.
  const key='google_sheets_status:'+ids[0];
  const get=()=>JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key).value);
  const saved=get();
  db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({...saved,protectedPlanStatuses:{count:1,cells:['C99 private manual']}}),key);
  assert.equal(status().protectedPlanStatuses,undefined);
  assert.equal(status().unreadablePlanObservation,true);
  assert.match(await report(5),/تعذّر قراءة سجلّ المواعيد المحمية أو حالات التسليم المحمية/u);
  now+=3600000;
  await sync();
  assert.deepEqual(status().protectedPlanStatuses,{count:1,cells:['D6']});
  assert.equal(status().unreadablePlanObservation,undefined);
  assert.deepEqual(local(),before);
});

test('old protected status after a cross-month move is reported in the source workbook only',async t=>{
  const db=openDb();t.after(()=>db.close());
  const trainer={id:'a',name:'مدرب تجريبي',google_sheets:{'2026-01':'synthetic-private-jan','2026-02':'synthetic-private-feb'}};
  loadTrainers(db,[trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture first','2026-01-02T10:00:00Z'),(2,'a','private fixture second','2026-01-02T11:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','a','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const ids=Object.values(trainer.google_sheets),books=[fakeWorkbook(trainer.name,1,2026),fakeWorkbook(trainer.name,2,2026)];
  const [oldRows,newRows]=books.map(x=>x.workbook.sheets[0].data[0].rowData);
  let now=Date.parse('2026-01-01T12:00:00Z'),reads=[],writes=[],fail=false;
  const sync=()=>syncTrainerSheets(db,sheetTargets([trainer]),{
    async read(id){reads.push(id);if(fail&&id===ids[0])throw Error('synthetic read failure');return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now,{recheckProtectedCells:true});
  const status=id=>sheetSyncStatus(db,id,now);
  const report=async(message_id,month)=>{
    const m={message_id,text:'/sync '+month+' id a',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,[trainer],m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|private manual|private damaged|\|plan:|[a-f0-9]{64}|=1\+1/u);
    return text;
  };
  await sync();
  const old=oldRows[5].values[3],manual=oldRows[6].values[3];
  const original=structuredClone(old);
  old.note+='|private damaged marker';
  const damaged=structuredClone(old);
  manual.userEnteredValue={formulaValue:'=1+1'};
  manual.note+='\nprivate manual note';
  db.exec("UPDATE tasks SET due_at=CASE id WHEN 1 THEN '2026-02-02T10:00:00Z' ELSE '2026-02-02T11:00:00Z' END");
  now+=60000;reads=[];writes=[];
  const local=()=>db.prepare('SELECT * FROM tasks ORDER BY id').all(),before=local();
  await sync();
  assert.deepEqual(writes,ids);
  assert.deepEqual(old,damaged);
  assert.deepEqual(oldRows[5].values[1],{});
  assert.deepEqual(manual,{userEnteredValue:{formulaValue:'=1+1'},note:'private manual note'});
  assert.equal(newRows[5].values[3].userEnteredValue.stringValue,'لم يبدأ');
  assert.equal(newRows[6].values[3].userEnteredValue.stringValue,'لم يبدأ');
  assert.deepEqual(status(ids[0]).stalePlanStatuses,{count:1,cells:['D6']});
  assert.equal(status(ids[0]).protectedPlanStatuses,undefined);
  assert.equal(status(ids[1]).stalePlanStatuses,undefined);
  const success=status(ids[0]).lastSuccess;
  const staleLabel=/حالات تسليم قديمة بقيت للمراجعة بسبب ملاحظة ربط غير واضحة[^\n]+D6/u;
  assert.match(await report(1,'2026-01'),staleLabel);
  assert.doesNotMatch(await report(2,'2026-02'),/حالات تسليم قديمة بقيت للمراجعة/u);
  assert.deepEqual(local(),before);
  reads=[];writes=[];
  await sync();
  assert.deepEqual(reads,[]);
  now+=3600000;fail=true;
  await assert.rejects(sync(),/synthetic read failure/u);
  assert.deepEqual(status(ids[0]).stalePlanStatuses,{count:1,cells:['D6']});
  assert.equal(status(ids[0]).lastSuccess,success);
  assert.deepEqual(writes,[]);
  fail=false;now+=60000;
  old.note=original.note;
  await sync();
  assert.deepEqual(old,{});
  assert.deepEqual(writes,[ids[0]]);
  assert.equal(status(ids[0]).stalePlanStatuses,undefined);
  assert.doesNotMatch(await report(3,'2026-01'),/حالات تسليم قديمة بقيت للمراجعة/u);
  assert.deepEqual(manual,{userEnteredValue:{formulaValue:'=1+1'},note:'private manual note'});
  assert.deepEqual(local(),before);
  await sync();
  assert.deepEqual(writes,[ids[0]]);
  assert.equal(newRows.filter(r=>r.values?.some(c=>c?.note?.includes('|plan:1|'))).length,1);
});

test('recognized plan headings in the wrong columns prevent writing under swapped labels',async t=>{
  const db=openDb();t.after(()=>db.close());
  const trainers=[
    {id:'a',name:'مدرب أول',google_sheets:{'2026-01':'synthetic-private-first'}},
    {id:'b',name:'مدرب ثان',google_sheets:{'2026-01':'synthetic-private-second'}},
  ];
  loadTrainers(db,trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture first','2026-01-02T10:00:00Z'),(2,'b','private fixture second','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','b','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const books=trainers.map(trainer=>fakeWorkbook(trainer.name,1,2026)),ids=trainers.map(x=>x.google_sheets['2026-01']);
  const [first,second]=books,rows=first.workbook.sheets[0].data[0].rowData,other=second.workbook.sheets[0].data[0].rowData;
  const headers=rows[4].values;
  headers[2]=cell('الحالة');headers[3]=cell('آخِر موعد للتسليم');headers[4]=cell('ملاحظات المشرف');
  let now=Date.parse('2026-01-01T12:00:00Z'),writes=[];
  const sync=()=>syncTrainerSheets(db,sheetTargets(trainers),{
    async read(id){return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now);
  const status=()=>sheetSyncStatus(db,ids[0],now);
  const report=async message_id=>{
    const m={message_id,text:'/sync 2026-01',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,trainers,m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|\|plan:|[a-f0-9]{64}/u);return text;
  };
  const swapped=structuredClone(first.workbook);
  await assert.rejects(sync(),/Plan heading is in the wrong column/u);
  assert.deepEqual(first.workbook,swapped);
  assert.deepEqual(writes,[ids[1]]);
  assert.equal(status().lastSuccess,undefined);
  assert.match(await report(1),/عنوان عمود معروف في غير موضعه[^\n]+الأسبوع 1[^\n]+C5[^\n]+لم تُكتب تغييرات/u);
  [headers[2],headers[3]]=[headers[3],headers[2]];
  // Unknown/manual and omitted headings remain compatible.
  rows[10].values[2]=cell('عنوان داخلي تجريبي');
  now+=60000;await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.equal(rows[5].values[2].userEnteredValue.stringValue,'2026-01-02 12:00');
  assert.equal(rows[5].values[3].userEnteredValue.stringValue,'لم يبدأ');
  const success=status().lastSuccess;
  now+=60000;db.exec("UPDATE tasks SET due_at='2026-01-03T10:00:00Z'");
  writes=[];
  for(const [column,label] of [[2,'حَالَة التسليم'],[3,'ملاحظات المشرف'],[4,'موعد التسليم'],[4,'نوع المهمة']]){
    const original=headers[column];headers[column]=cell(label);
    const before=structuredClone(first.workbook);
    await assert.rejects(sync(),/Plan heading is in the wrong column/u);
    assert.deepEqual(writes,[ids[1]]);
    assert.deepEqual(first.workbook,before);
    assert.equal(status().lastSuccess,success);
    assert.equal(status().issue.cell,String.fromCharCode(65+column)+'5');
    headers[column]=original;
  }
  assert.equal(other[5].values[2].userEnteredValue.stringValue,'2026-01-03 12:00');
  now+=60000;await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.equal(rows[5].values[2].userEnteredValue.stringValue,'2026-01-03 12:00');
  assert.equal(rows[5].values[3].userEnteredValue.stringValue,'لم يبدأ');
  assert.deepEqual(rows[10].values[2],cell('عنوان داخلي تجريبي'));
  assert.equal(status().issue,undefined);
  await sync();assert.deepEqual(writes,[ids[1],ids[0]]);
});

test('calculated-only cells are occupied and cannot be written or cleared by Sheets sync',async t=>{
  const db=openDb();t.after(()=>db.close());
  const trainers=[
    {id:'a',name:'مدرب أول',google_sheets:{'2026-01':'synthetic-private-first'}},
    {id:'b',name:'مدرب ثان',google_sheets:{'2026-01':'synthetic-private-second'}},
  ];
  loadTrainers(db,trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture first','2026-01-02T10:00:00Z'),(2,'b','private fixture second','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','b','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  let now=Date.parse('2026-01-01T12:00:00Z'),writes=[],reads=[];
  const add=(id,score,who)=>db.prepare(`INSERT INTO messages(message_key,original_text,received_at,trainer_id,type,review)
    VALUES (?,?,?,?,'note','recorded')`).run(id,'تقييم جودة الشرح للأسبوع ٢: '+score+'٪',new Date(now).toISOString(),who);
  add('fixture:a:1','٨٠','a');add('fixture:b:1','٨٠','b');
  const books=trainers.map(trainer=>fakeWorkbook(trainer.name,1,2026)),ids=trainers.map(x=>x.google_sheets['2026-01']);
  const [first,second]=books,rows=first.workbook.sheets[0].data[0].rowData;
  const week=first.weeks[1].data[0].rowData,other=second.weeks[1].data[0].rowData;
  const sideZero={effectiveValue:{numberValue:0}},sideBlank={effectiveValue:{stringValue:''}};
  rows[5].values[7]=sideZero;rows[6].values[7]=sideBlank;
  week[7].values[3]={effectiveValue:{numberValue:0.75}};
  const api=googleSheetsApi({helpers:{async httpRequestWithAuthentication(_,options){
    const id=decodeURIComponent(new URL(options.url).pathname.split('/').at(-1).replace(/:batchUpdate$/u,''));
    const {workbook}=books[ids.indexOf(id)];
    if(options.method==='GET'){
      reads.push(id);assert.match(options.qs.fields,/values\(userEnteredValue,effectiveValue,note,dataValidation\)/u);
      return {statusCode:200,body:{...structuredClone(workbook),spreadsheetId:id}};
    }
    writes.push(id);applyCellChanges(workbook,options.body.requests);
    return {statusCode:200,body:{spreadsheetId:id,replies:options.body.requests.map(()=>({}))}};
  }}});
  const sync=()=>syncTrainerSheets(db,sheetTargets(trainers),api,new Date(now),()=>now,{recheckProtectedCells:true});
  const status=()=>sheetSyncStatus(db,ids[0],now);
  const report=async message_id=>{
    const m={message_id,text:'/sync 2026-01',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,trainers,m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|0\.75|٨٠٪|٦٠٪|\|plan:|[a-f0-9]{64}/u);return text;
  };
  await sync();
  assert.deepEqual(writes,ids);
  assert.deepEqual(rows[5].values[7],sideZero);assert.deepEqual(rows[6].values[7],sideBlank);
  assert.equal(rows[5].values[1],undefined);assert.equal(rows[6].values[1],undefined);
  assert.match(rows[7].values[1].note,/\|plan:1\|/u);
  assert.deepEqual(week[7].values[3],{effectiveValue:{numberValue:0.75}});
  assert.equal(other[7].values[3].userEnteredValue.numberValue,0.8);
  assert.deepEqual(status().protectedScores,[{week:2,cell:'D8',nonNumeric:true}]);
  assert.match(await report(1),/أُبقيت خانات تقييم محمية[^\n]+D8/u);
  const before=structuredClone(first.workbook),success=status().lastSuccess;
  now+=60000;add('fixture:a:2','٦٠','a');add('fixture:b:2','٦٠','b');writes=[];
  week[7].values[3].effectiveValue='private malformed calculated value';
  const malformed=structuredClone(first.workbook);
  await assert.rejects(sync(),/invalid row or cell data/u);
  assert.deepEqual(first.workbook,malformed);assert.deepEqual(writes,[ids[1]]);
  assert.equal(status().lastSuccess,success);assert.equal(other[7].values[3].userEnteredValue.numberValue,0.6);
  week[7].values[3]=before.sheets[2].data[0].rowData[7].values[3];
  for(const value of [{numberValue:0},{stringValue:''},{errorValue:{type:'REF',message:'private fixture error'}}]){
    week[7].values[3]={effectiveValue:value};now+=3600000;await sync();
    assert.deepEqual(week[7].values[3],{effectiveValue:value});
    assert.deepEqual(status().protectedScores,[{week:2,cell:'D8',nonNumeric:true}]);
    assert.deepEqual(writes,[ids[1]]);
  }
  week[7].values[3]={};now+=3600000;await sync();
  assert.equal(week[7].values[3].userEnteredValue.numberValue,0.6);
  assert.equal(status().protectedScores,undefined);
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.deepEqual(week[7].values[4],first.formula);assert.deepEqual(week[7].values[5],first.manual);
  // A surviving ownership note on a calculated-only source is not permission
  // to remove it and create another link in a different week.
  const deadline=rows[7].values[2],original=structuredClone(deadline);
  delete deadline.userEnteredValue;deadline.effectiveValue={stringValue:'2026-01-02 12:00'};
  now+=60000;db.exec("UPDATE tasks SET due_at='2026-01-10T10:00:00Z' WHERE id=1");
  const frozen=structuredClone(first.workbook);writes=[];
  await assert.rejects(sync(),/Plan move has a protected source marker/u);
  assert.deepEqual(writes,[]);assert.deepEqual(first.workbook,frozen);
  rows[7].values[2]=original;now+=60000;await sync();
  assert.deepEqual(writes,[ids[0]]);
  assert.deepEqual(rows.flatMap((r,i)=>r.values?.some(c=>c?.note?.includes('|plan:1|'))?[i]:[]),[11]);
  assert.equal(rows[11].values[2].userEnteredValue.stringValue,'2026-01-10 12:00');
});

test('stale calculated-only plan and score cells retain links and warn only in their previous month',async t=>{
  const db=openDb();t.after(()=>db.close());
  const trainer={id:'a',name:'مدرب تجريبي',google_sheets:{'2026-01':'synthetic-private-jan','2026-02':'synthetic-private-feb'}};
  loadTrainers(db,[trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','private fixture task','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,original_at,received_at) VALUES
    (2,'fixture:kpi','a','note','recorded','تقييم جودة الشرح للأسبوع ٢: ٨٢٪','2026-01-32T21:59:00Z','2026-01-15T10:00:00Z');`);
  const ids=Object.values(trainer.google_sheets),books=[fakeWorkbook(trainer.name,1,2026),fakeWorkbook(trainer.name,2,2026)];
  const [oldRows,newRows]=books.map(x=>x.workbook.sheets[0].data[0].rowData);
  const [oldKpi,newKpi]=books.map(x=>x.weeks[1].data[0].rowData);
  let now=Date.parse('2026-02-03T12:00:00Z'),reads=[],writes=[],fail=false;
  const sync=()=>syncTrainerSheets(db,sheetTargets([trainer]),{
    async read(id){reads.push(id);if(fail&&id===ids[0])throw Error('synthetic read failure');return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now,{recheckProtectedCells:true});
  const status=id=>sheetSyncStatus(db,id,now);
  const report=async(message_id,month)=>{
    const m={message_id,text:'/sync '+month+' id a',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,[trainer],m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|0\.82|٨٢٪|\|plan:|\|kpi:|[a-f0-9]{64}/u);return text;
  };
  await sync();
  assert.deepEqual(writes,[ids[0]]);
  const linked=[oldRows[5].values[2],oldRows[5].values[3],oldKpi[7].values[3]];
  const originals=structuredClone(linked);
  assert.equal(originals[2].userEnteredValue.numberValue,0.82);
  for(const x of linked){x.effectiveValue=structuredClone(x.userEnteredValue);delete x.userEnteredValue;}
  const calculated=structuredClone(linked);
  // Manual calculated values without bot links are never stale bot records.
  oldKpi[8].values[3]={effectiveValue:{numberValue:0}};
  oldRows[5].values[4]={effectiveValue:{stringValue:'private fixture manual'}};
  const manual=structuredClone([oldKpi[8].values[3],oldRows[5].values[4]]);
  now+=60000;writes=[];reads=[];
  db.exec("UPDATE tasks SET due_at='2026-02-02T10:00:00Z' WHERE id=1; UPDATE messages SET original_at='2026-02-02T10:00:00Z' WHERE id=2");
  const snapshot=()=>[db.prepare('SELECT * FROM tasks ORDER BY id').all(),db.prepare('SELECT * FROM messages ORDER BY id').all()];
  const before=snapshot();
  await sync();
  assert.deepEqual(writes,ids);
  assert.deepEqual(linked,calculated);
  assert.deepEqual(oldRows[5].values[1],{});
  assert.equal(newRows[5].values[2].userEnteredValue.stringValue,'2026-02-02 12:00');
  assert.equal(newKpi[7].values[3].userEnteredValue.numberValue,0.82);
  assert.deepEqual(status(ids[0]).stalePlanDeadlines,{count:1,cells:['C6']});
  assert.deepEqual(status(ids[0]).stalePlanStatuses,{count:1,cells:['D6']});
  assert.deepEqual(status(ids[0]).protectedScores,[{week:2,cell:'D8',staleMalformed:true}]);
  assert.equal(status(ids[0]).protectedPlanStatuses,undefined);
  assert.equal(status(ids[1]).stalePlanStatuses,undefined);
  const oldReport=await report(1,'2026-01');
  assert.match(oldReport,/مواعيد قديمة بقيت للمراجعة[^\n]+نتيجة محسوبة محمية[^\n]+C6/u);
  assert.match(oldReport,/حالات تسليم قديمة بقيت للمراجعة[^\n]+نتيجة محسوبة محمية[^\n]+D6/u);
  assert.match(oldReport,/درجات قديمة بقيت للمراجعة[^\n]+نتيجة محسوبة محمية[^\n]+D8/u);
  assert.doesNotMatch(oldReport,/D9/u);
  assert.doesNotMatch(await report(2,'2026-02'),/قديمة بقيت للمراجعة/u);
  assert.deepEqual(snapshot(),before);
  const success=status(ids[0]).lastSuccess;
  reads=[];writes=[];now+=3600000;fail=true;
  await assert.rejects(sync(),/synthetic read failure/u);
  assert.deepEqual(reads,[ids[0]]);assert.deepEqual(writes,[]);
  assert.equal(status(ids[0]).lastSuccess,success);
  assert.deepEqual(status(ids[0]).stalePlanStatuses,{count:1,cells:['D6']});
  assert.deepEqual(status(ids[0]).protectedScores,[{week:2,cell:'D8',staleMalformed:true}]);
  fail=false;now+=60000;
  for(let i=0;i<linked.length;i++){delete linked[i].effectiveValue;linked[i].userEnteredValue=originals[i].userEnteredValue;}
  await sync();
  assert.deepEqual(linked,[{},{},{}]);
  assert.deepEqual(writes,[ids[0]]);
  assert.deepEqual([oldKpi[8].values[3],oldRows[5].values[4]],manual);
  assert.deepEqual(oldKpi[7].values[4],books[0].formula);
  assert.equal(status(ids[0]).stalePlanStatuses,undefined);
  assert.equal(status(ids[0]).stalePlanDeadlines,undefined);
  assert.equal(status(ids[0]).protectedScores,undefined);
  assert.doesNotMatch(await report(3,'2026-01'),/قديمة بقيت للمراجعة/u);
  assert.deepEqual(snapshot(),before);
  await sync();assert.deepEqual(writes,[ids[0]]);
});

test('a missing progress fingerprint on a verified former workbook prompts reconciliation even when now empty',async t=>{
  const {sheetSyncBackupWarnings}=require('../src/trainer-sheets');
  const db=openDb();t.after(()=>db.close());
  const trainer={id:'a',name:'مدرب تجريبي',google_sheets:{'2026-01':'synthetic-private-jan','2026-02':'synthetic-private-feb'}};
  loadTrainers(db,[trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','private fixture task','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const ids=Object.values(trainer.google_sheets),books=[fakeWorkbook(trainer.name,1,2026),fakeWorkbook(trainer.name,2,2026)];
  const [oldRows,newRows]=books.map(x=>x.workbook.sheets[0].data[0].rowData);
  let now=Date.parse('2026-01-01T12:00:00Z'),reads=[],writes=[],fail=false;
  const sync=()=>syncTrainerSheets(db,sheetTargets([trainer]),{
    async read(id){reads.push(id);if(fail&&id===ids[0])throw Error('synthetic read failure');assert.ok(ids.includes(id));return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now);
  const status=id=>sheetSyncStatus(db,id,now),key='google_sheets:'+ids[0];
  const stored=()=>db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const report=async(message_id,month)=>{
    const m={message_id,text:'/sync '+month+' id a',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,[trainer],m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|\|plan:|[a-f0-9]{64}/u);return text;
  };
  await sync();
  assert.deepEqual(reads,[ids[0]]);assert.deepEqual(writes,[ids[0]]);
  assert.match(stored(),/^[a-f0-9]{64}$/u);
  const success=status(ids[0]).lastSuccess;
  const oldCell=oldRows[5].values[2];
  oldCell.note+='\nملاحظة يدوية محفوظة';
  const manual={effectiveValue:{numberValue:0}};
  oldRows[5].values[7]=manual;
  const before=structuredClone(books[0].workbook);
  db.prepare('DELETE FROM settings WHERE key=?').run(key);
  db.exec("UPDATE tasks SET due_at='2026-02-02T10:00:00Z' WHERE id=1");
  assert.equal(stored(),undefined);assert.equal(status(ids[0]).unreadableProgress,true);
  assert.equal(sheetSyncBackupWarnings(db,now).unreadableProgress,1);
  const warning=/تعذّر قراءة سجلّ تقدّم المزامنة المحفوظ/u;
  assert.match(await report(1,'2026-01'),warning);
  assert.doesNotMatch(await report(2,'2026-02'),warning);
  assert.deepEqual(reads,[ids[0]],'report is read-only');
  now+=60000;reads=[];writes=[];fail=true;
  await assert.rejects(sync(),/synthetic read failure/u);
  assert.deepEqual(reads,ids);assert.deepEqual(writes,[ids[1]]);
  assert.deepEqual(books[0].workbook,before);
  assert.equal(status(ids[0]).lastSuccess,success);
  assert.equal(status(ids[0]).unreadableProgress,true);
  assert.equal(newRows[5].values[2].userEnteredValue.stringValue,'2026-02-02 12:00');
  assert.match(await report(3,'2026-01'),warning);
  fail=false;now+=60000;reads=[];writes=[];
  await sync();
  assert.deepEqual(reads,[ids[0]]);assert.deepEqual(writes,[ids[0]]);
  assert.deepEqual(oldRows[5].values[1],{});
  assert.deepEqual(oldCell,{note:'ملاحظة يدوية محفوظة'});
  assert.deepEqual(oldRows[5].values[7],manual);
  assert.match(stored(),/^[a-f0-9]{64}$/u);
  assert.equal(status(ids[0]).unreadableProgress,undefined);
  assert.equal(sheetSyncBackupWarnings(db,now).unreadableProgress,0);
  assert.doesNotMatch(await report(4,'2026-01'),warning);
  assert.equal(newRows.filter(r=>r.values?.some(c=>c?.note?.includes('|plan:1|'))).length,1);
  // Empty virgin, unbound legacy and mismatched mapping files cannot
  // authorize cleanup (no provider calls, even if a previous success exists).
  const save=db.prepare('INSERT INTO settings(key,value) VALUES (?,?)');
  trainer.google_sheets['2026-03']='synthetic-private-legacy';
  trainer.google_sheets['2026-04']='synthetic-private-other';
  trainer.google_sheets['2026-05']='synthetic-private-new';
  save.run('google_sheets_status:synthetic-private-legacy',JSON.stringify({lastSuccess:success}));
  save.run('google_sheets_status:synthetic-private-other',JSON.stringify({lastSuccess:success,mapping:'a'.repeat(64)}));
  reads=[];writes=[];
  await sync();
  assert.deepEqual(reads,[]);assert.deepEqual(writes,[]);
  assert.doesNotMatch(await report(5,'2026-03'),warning);
  assert.doesNotMatch(await report(6,'2026-04'),warning);
  assert.match(await report(6+1,'2026-04'),/تغيّر ربط الملف/u);
});

for(const legacy of [false,true]) test(`lost first Sheets write stays pending if progress disappears (legacy=${legacy})`,async t=>{
  const {sheetSyncBackupWarnings}=require('../src/trainer-sheets');
  const {MissingSheetsConfirmationError}=require('../src/provider-errors');
  const db=openDb();t.after(()=>db.close());
  const trainer={id:'a',name:'مدرب تجريبي',google_sheets:{'2026-01':'synthetic-private-jan','2026-02':'synthetic-private-feb'}};
  loadTrainers(db,[trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','private fixture task','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const ids=Object.values(trainer.google_sheets),books=[fakeWorkbook(trainer.name,1,2026),fakeWorkbook(trainer.name,2,2026)];
  const [oldRows,newRows]=books.map(x=>x.workbook.sheets[0].data[0].rowData);
  const key='google_sheets:'+ids[0],statusKey='google_sheets_status:'+ids[0],get=db.prepare('SELECT value FROM settings WHERE key=?');
  const raw=id=>JSON.parse(get.get('google_sheets_status:'+id).value);
  let now=Date.parse('2026-01-01T12:00:00Z'),reads=[],writes=[],fail=false,lose=true;
  const sync=()=>syncTrainerSheets(db,sheetTargets([trainer]),{
    async read(id){reads.push(id);if(fail&&id===ids[0])throw Error('synthetic read failure');return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){
      // The durable evidence is already visible before the provider call.
      assert.equal(get.get('google_sheets:'+id).value,'pending');assert.equal(raw(id).writeAttemptPending,true);
      assert.match(raw(id).mapping,/^[a-f0-9]{64}$/u);
      writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);
      if(lose&&id===ids[0]){lose=false;throw new MissingSheetsConfirmationError();}
    },
  },new Date(now),()=>now);
  const status=()=>sheetSyncStatus(db,ids[0],now);
  const report=async(message_id,month)=>{
    const m={message_id,text:'/sync '+month+' id a',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,[trainer],m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|\|plan:|[a-f0-9]{64}/u);return text;
  };
  await assert.rejects(sync(),/missing or invalid confirmation/u);
  assert.deepEqual(writes,[ids[0]]);assert.equal(status().pendingWrite,true);assert.equal(status().lastSuccess,undefined);
  assert.equal(raw(ids[0]).writeAttemptPending,true);
  assert.equal(sheetSyncBackupWarnings(db,now).pendingWrites,1,'one pending attempt, not two');
  if(legacy){
    const {writeAttemptPending,...old}=raw(ids[0]);
    db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify(old),statusKey);
  }
  db.prepare('DELETE FROM settings WHERE key=?').run(key);
  assert.equal(status().pendingWrite,true);assert.equal(status().unreadableProgress,true);
  assert.equal(sheetSyncBackupWarnings(db,now).pendingWrites,1);
  assert.equal(sheetSyncBackupWarnings(db,now).unreadableProgress,1);
  assert.match(await report(1,'2026-01'),/لم يصل تأكيد الكتابة/u);
  assert.doesNotMatch(await report(2,'2026-02'),/لم يصل تأكيد الكتابة/u);
  oldRows[5].values[2].note+='\nملاحظة يدوية محمية';
  const manual={effectiveValue:{numberValue:0}};
  oldRows[5].values[7]=manual;
  const before=structuredClone(books[0].workbook);
  db.exec("UPDATE tasks SET due_at='2026-02-02T10:00:00Z' WHERE id=1");
  now+=60000;reads=[];writes=[];fail=true;
  for(let attempt=0;attempt<2;attempt++){
    await assert.rejects(sync(),/synthetic read failure/u);
    assert.equal(status().pendingWrite,true);
    assert.equal(raw(ids[0]).writeAttemptPending,true,'read failures cannot erase legacy pending evidence');
    assert.equal(status().lastSuccess,undefined);
    assert.deepEqual(books[0].workbook,before);
  }
  assert.deepEqual(writes,[ids[1]]);
  assert.match(await report(3,'2026-01'),/آخر كتابة بلا تأكيد محفوظ/u);
  assert.equal(sheetSyncBackupWarnings(db,now).pendingWrites,1);
  fail=false;now+=60000;reads=[];writes=[];
  await sync();
  assert.deepEqual(reads,[ids[0]]);assert.deepEqual(writes,[ids[0]]);
  assert.deepEqual(oldRows[5].values[1],{});
  assert.deepEqual(oldRows[5].values[2],{note:'ملاحظة يدوية محمية'});
  assert.deepEqual(oldRows[5].values[7],manual);
  assert.equal(newRows[5].values[2].userEnteredValue.stringValue,'2026-02-02 12:00');
  assert.equal(newRows.filter(r=>r.values?.some(c=>c?.note?.includes('|plan:1|'))).length,1);
  assert.equal(status().pendingWrite,undefined);assert.equal(status().unreadableProgress,undefined);
  assert.equal(raw(ids[0]).writeAttemptPending,undefined);assert.match(get.get(key).value,/^[a-f0-9]{64}$/u);
  assert.equal(sheetSyncBackupWarnings(db,now).pendingWrites,0);
  assert.doesNotMatch(await report(4,'2026-01'),/بلا تأكيد محفوظ|لم يصل تأكيد الكتابة/u);
  // A valid fingerprint alongside a surviving redundant pending marker
  // cannot prove completion; a new verified read resolves it without writing.
  db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({...raw(ids[0]),writeAttemptPending:true}),statusKey);
  reads=[];writes=[];now+=60000;
  await sync();assert.deepEqual(reads,[ids[0]]);assert.deepEqual(writes,[]);
  assert.equal(status().pendingWrite,undefined);
  await sync();assert.deepEqual(reads,[ids[0]]);
});

test('a damaged redundant attempt marker stays visible without authorizing cleanup of an empty former workbook',async t=>{
  const {sheetSyncBackupWarnings}=require('../src/trainer-sheets');
  const {MissingSheetsConfirmationError}=require('../src/provider-errors');
  const db=openDb();t.after(()=>db.close());
  const trainer={id:'a',name:'مدرب تجريبي',google_sheets:{'2026-01':'synthetic-private-jan','2026-02':'synthetic-private-feb'}};
  loadTrainers(db,[trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','private fixture task','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const ids=Object.values(trainer.google_sheets),books=[fakeWorkbook(trainer.name,1,2026),fakeWorkbook(trainer.name,2,2026)];
  const [oldRows,newRows]=books.map(x=>x.workbook.sheets[0].data[0].rowData);
  const key='google_sheets:'+ids[0],statusKey='google_sheets_status:'+ids[0];
  const get=db.prepare('SELECT value FROM settings WHERE key=?'),set=db.prepare('UPDATE settings SET value=? WHERE key=?');
  let now=Date.parse('2026-01-01T12:00:00Z'),reads=[],writes=[],lose=true,fail=false;
  const sync=()=>syncTrainerSheets(db,sheetTargets([trainer]),{
    async read(id){reads.push(id);if(fail&&id===ids[0])throw Error('synthetic read failure');return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);
      if(lose&&id===ids[0]){lose=false;throw new MissingSheetsConfirmationError();}},
  },new Date(now),()=>now);
  const status=()=>sheetSyncStatus(db,ids[0],now);
  const report=async(message_id,month)=>{
    const m={message_id,text:'/sync '+month+' id a',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,[trainer],m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|private corrupt|[a-f0-9]{64}/u);return text;
  };
  await assert.rejects(sync(),/missing or invalid confirmation/u);
  const {mapping}=JSON.parse(get.get(statusKey).value);
  const old=structuredClone(books[0].workbook);
  db.prepare('DELETE FROM settings WHERE key=?').run(key);
  db.exec("UPDATE tasks SET due_at='2026-02-02T10:00:00Z' WHERE id=1");
  now+=60000;reads=[];writes=[];
  let messageId=1;
  const warning=/علامة محاولة الكتابة المحفوظة غير قابلة للقراءة/u;
  for(const marker of ['true',false,null,{value:'private corrupt marker'}]){
    // Simulate interruption before saving an issue, then status corruption.
    const saved=JSON.stringify({mapping,writeAttemptPending:marker});
    set.run(saved,statusKey);
    assert.equal(status().issue.code,'pending_marker_unreadable');
    assert.equal(status().pendingWrite,undefined);
    assert.equal(sheetSyncBackupWarnings(db,now).pendingWrites,0);
    assert.equal(sheetSyncBackupWarnings(db,now).unreadableStatuses,1);
    assert.match(await report(messageId++,'2026-01'),warning);
    assert.doesNotMatch(await report(messageId++,'2026-02'),warning);
    await sync();
    assert.deepEqual(reads,[ids[1]],'the unknown marker does not authorize source reads or cleanup');
    assert.deepEqual(writes,[ids[1]]);
    assert.deepEqual(books[0].workbook,old);
    assert.equal(get.get(statusKey).value,saved,'do not erase the unreadable evidence');
  }
  assert.equal(newRows[5].values[2].userEnteredValue.stringValue,'2026-02-02 12:00');
  // After review, restore the verified original marker; old owned cells
  // may now reconcile from a fresh read.
  set.run(JSON.stringify({mapping,writeAttemptPending:true}),statusKey);
  now+=60000;reads=[];writes=[];
  await sync();
  assert.deepEqual(reads,[ids[0]]);assert.deepEqual(writes,[ids[0]]);
  assert.deepEqual(oldRows[5].values[1],{});
  const good=get.get(statusKey).value;
  assert.match(get.get(key).value,/^[a-f0-9]{64}$/u);
  assert.equal(status().issue,undefined);assert.doesNotMatch(await report(messageId++,'2026-01'),warning);
  // Independent confirmed progress allows a fresh read of a damaged
  // attempt marker. If that read fails, retain the evidence, not raw data in chat.
  const damaged=JSON.stringify({...JSON.parse(good),writeAttemptPending:'private corrupt marker'});
  set.run(damaged,statusKey);fail=true;now+=60000;reads=[];writes=[];
  await assert.rejects(sync(),/synthetic read failure/u);
  assert.equal(get.get(statusKey).value,damaged);
  assert.match(await report(messageId++,'2026-01'),warning);
  assert.deepEqual(writes,[]);
  fail=false;now+=60000;
  await sync();assert.deepEqual(reads,[ids[0],ids[0]]);assert.deepEqual(writes,[]);
  assert.equal(status().issue,undefined);assert.doesNotMatch(await report(messageId++,'2026-01'),warning);
  assert.equal(sheetSyncBackupWarnings(db,now).unreadableStatuses,0);
  assert.equal(newRows.filter(r=>r.values?.some(c=>c?.note?.includes('|plan:1|'))).length,1);
});

test('unreadable Sheets status survives an empty-workbook skip and failed verification',async t=>{
  const {sheetSyncBackupWarnings}=require('../src/trainer-sheets');
  const {MissingSheetsConfirmationError}=require('../src/provider-errors');
  const db=openDb();t.after(()=>db.close());
  const trainer={id:'a',name:'مدرب تجريبي',google_sheets:{'2026-01':'synthetic-private-jan','2026-02':'synthetic-private-feb'}};
  loadTrainers(db,[trainer]);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES(1,'a','private fixture task','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const ids=Object.values(trainer.google_sheets),books=[fakeWorkbook(trainer.name,1,2026),fakeWorkbook(trainer.name,2,2026)];
  const [oldRows,newRows]=books.map(x=>x.workbook.sheets[0].data[0].rowData);
  const key='google_sheets:'+ids[0],statusKey='google_sheets_status:'+ids[0],get=db.prepare('SELECT value FROM settings WHERE key=?');
  const set=db.prepare('UPDATE settings SET value=? WHERE key=?');
  let now=Date.parse('2026-01-01T12:00:00Z'),reads=[],writes=[],lose=true,fail=false;
  const sync=()=>syncTrainerSheets(db,sheetTargets([trainer]),{
    async read(id){reads.push(id);if(fail&&id===ids[0])throw Error('synthetic read failure');return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);
      if(lose&&id===ids[0]){lose=false;throw new MissingSheetsConfirmationError();}},
  },new Date(now),()=>now);
  let messageId=100;
  const report=async month=>{
    const m={message_id:messageId++,text:'/sync '+month+' id a',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,[trainer],m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|private corrupt|[a-f0-9]{64}/u);return text;
  };
  const status=()=>sheetSyncStatus(db,ids[0],now),warning=/حالة المزامنة المحفوظة غير قابلة للقراءة/u;
  await assert.rejects(sync(),/missing or invalid confirmation/u);
  const authentic=get.get(statusKey).value;
  const originalProgress=get.get(key).value;
  oldRows[5].values[2].note+='\nملاحظة يدوية محمية';
  const manual={effectiveValue:{numberValue:0}};
  oldRows[5].values[7]=manual;
  const before=structuredClone(books[0].workbook);
  db.prepare('DELETE FROM settings WHERE key=?').run(key);
  db.exec("UPDATE tasks SET due_at='2026-02-02T10:00:00Z' WHERE id=1");
  now+=60000;reads=[];writes=[];
  const legacySuccess='2026-01-01T10:00:00.000Z';
  for(const raw of ['{private fixture truncated','null','[]','{"mapping":"private corrupt"}',
    JSON.stringify({lastSuccess:legacySuccess,issue:'private corrupt issue'})]){
    set.run(raw,statusKey);
    assert.equal(status().issue.code,'status_unreadable');
    assert.equal(sheetSyncBackupWarnings(db,now).unreadableStatuses,1);
    const beforeReport=await report('2026-01');
    assert.match(beforeReport,warning);
    if(raw.includes('lastSuccess')){
      assert.match(beforeReport,/آخر نجاح سابق[^\n]+لم يُتحقّق من مطابقته للربط الحالي/u);
      assert.doesNotMatch(beforeReport,/آخر نجاح مؤكّد/u);
    }
    await sync();await sync();
    assert.deepEqual(reads,[ids[1]]);assert.deepEqual(writes,[ids[1]]);
    assert.deepEqual(books[0].workbook,before);
    assert.equal(get.get(statusKey).value,raw);
    assert.match(await report('2026-01'),warning);
    assert.doesNotMatch(await report('2026-02'),warning);
  }
  // Restored authentic independent progress permits a re-read. A failed
  // verification preserves the damaged record until a successful attempt.
  const corrupt='{private fixture truncated';
  set.run(corrupt,statusKey);
  db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(key,originalProgress);
  now+=60000;reads=[];writes=[];fail=true;
  await assert.rejects(sync(),/synthetic read failure/u);
  assert.deepEqual(reads,[ids[0]]);assert.deepEqual(writes,[]);
  assert.equal(get.get(statusKey).value,corrupt);
  assert.equal(status().pendingWrite,true);
  assert.match(await report('2026-01'),warning);
  // Coordinator repairs the status from an authentic prior record.
  set.run(authentic,statusKey);
  fail=false;now+=60000;
  await sync();
  assert.deepEqual(writes,[ids[0]]);
  assert.deepEqual(oldRows[5].values[1],{});
  assert.deepEqual(oldRows[5].values[2],{note:'ملاحظة يدوية محمية'});
  assert.deepEqual(oldRows[5].values[7],manual);
  assert.equal(newRows[5].values[2].userEnteredValue.stringValue,'2026-02-02 12:00');
  assert.equal(status().issue,undefined);assert.equal(status().pendingWrite,undefined);
  assert.equal(sheetSyncBackupWarnings(db,now).unreadableStatuses,0);
  assert.doesNotMatch(await report('2026-01'),warning);
  assert.equal(newRows.filter(r=>r.values?.some(c=>c?.note?.includes('|plan:1|'))).length,1);
});

test('plan previews show only the associated workbook status and mapping warnings without starting sync',async t=>{
  const {parsePlanPreviewRequest,sendPlanPreviewReply}=require('../src/plan-preview-command');
  const db=openDb();t.after(()=>db.close());
  const trainers=[
    {id:'a',name:'مدرب أول',google_sheets:{'2026-01':'synthetic-private-a-jan','2026-02':'synthetic-private-a-feb'}},
    {id:'b',name:'مدرب ثان',google_sheets:{'2026-01':'synthetic-private-b-jan'}},
  ];
  loadTrainers(db,trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture first','2026-01-02T10:00:00Z'),
    (2,'a','private fixture second','2026-02-02T10:00:00Z'),
    (3,'b','private fixture third','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','a','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (3,'fixture:3','b','request','recorded',3,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const targets=sheetTargets(trainers),ids=targets.map(x=>x.spreadsheetId),books=targets.map(x=>fakeWorkbook(x.trainer.name,Number(x.month.slice(-2)),2026));
  let now=Date.parse('2026-01-01T12:00:00Z'),reads=[],writes=[];
  const sync=()=>syncTrainerSheets(db,targets,{
    async read(id){reads.push(id);return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now);
  await sync();
  assert.deepEqual(writes,ids);
  const target=ids[0],key='google_sheets_status:'+target,progressKey='google_sheets:'+target;
  const get=db.prepare('SELECT value FROM settings WHERE key=?'),set=db.prepare('UPDATE settings SET value=? WHERE key=?');
  const original=JSON.parse(get.get(key).value),fingerprint=get.get(progressKey).value;
  const capture=()=>[db.prepare('SELECT * FROM tasks ORDER BY id').all(),db.prepare('SELECT * FROM messages ORDER BY id').all(),
    db.prepare("SELECT key,value FROM settings WHERE key GLOB 'google_sheets*' ORDER BY key").all(),structuredClone(books)];
  let nextId=10;
  const preview=async(taskId,id=nextId++,runtime='n8n')=>{
    const m={message_id:id,text:'/planpreview '+taskId,chat:{id:7,type:'private'}},out=[];
    await sendPlanPreviewReply(db,trainers,m,parsePlanPreviewRequest(m),async text=>out.push(text),runtime,()=>now);
    const text=out.join('\n');assert.ok(text.length<=4096);
    assert.doesNotMatch(text,/synthetic-private|private fixture|private corrupt|[a-f0-9]{64}/u);return text;
  };
  const warnings=/حالة المزامنة المحفوظة لهذا الملف غير قابلة للقراءة|علامة محاولة الكتابة المحفوظة لهذا الملف غير قابلة للقراءة|تغيّر ربط هذا الملف|نجاح سابق للملف لم يُتحقّق/u;
  reads=[];writes=[];
  for(const [raw,pattern] of [
    ['{private corrupt fixture',/حالة المزامنة المحفوظة لهذا الملف غير قابلة للقراءة/u],
    [JSON.stringify({...original,writeAttemptPending:'private corrupt'}),/علامة محاولة الكتابة المحفوظة لهذا الملف غير قابلة للقراءة/u],
    [JSON.stringify({...original,mapping:'a'.repeat(64)}),/تغيّر ربط هذا الملف؛ لم يُؤكّد نجاح المزامنة للربط الحالي/u],
    [JSON.stringify({lastSuccess:original.lastSuccess}),/نجاح سابق للملف لم يُتحقّق من مطابقته للربط الحالي/u],
  ]){
    set.run(raw,key);
    const before=capture(),id=nextId++;
    const text=await preview(1,id);
    assert.match(text,pattern);assert.match(text,/\/sync 2026-01 id a/u);
    assert.match(text,/ليست تأكيدًا للكتابة في Google Sheets/u);
    assert.doesNotMatch(await preview(2),warnings);assert.doesNotMatch(await preview(3),warnings);
    assert.equal(await preview(1,id),'','replaying the same command does not send another preview');
    assert.deepEqual(capture(),before);
    assert.deepEqual(reads,[]);assert.deepEqual(writes,[]);
  }
  // A mapped but damaged attempt can coexist with independent progress
  // corruption; both warnings survive without attributing it to a task.
  set.run(JSON.stringify({...original,writeAttemptPending:null}),key);
  set.run('private corrupt progress',progressKey);
  const text=await preview(1);
  assert.match(text,/علامة محاولة الكتابة المحفوظة لهذا الملف غير قابلة للقراءة/u);
  assert.match(text,/تعذّر قراءة تقدّم المزامنة المحفوظ لهذا الملف/u);
  // Preserve the existing distinct warning for a pending *different* mapping.
  set.run(JSON.stringify({...original,mapping:'a'.repeat(64)}),key);
  set.run('pending',progressKey);
  const pending=await preview(1);
  assert.match(pending,/كتابة سابقة غير مؤكّدة؛ لا تُنسب إلى ربط الشهر الحالي/u);
  assert.doesNotMatch(pending,/تغيّر ربط هذا الملف/u);
  assert.equal(await preview(1,nextId++,'Cloudflare'),'معاينة خطة Google Sheets متاحة في n8n فقط.');
  assert.deepEqual(reads,[]);assert.deepEqual(writes,[]);
  // A fresh verified read resolves an unreadable status, not the preview.
  set.run('{private corrupt fixture',key);set.run(fingerprint,progressKey);
  now+=60000;
  await sync();
  assert.deepEqual(reads,[target]);assert.deepEqual(writes,[]);
  assert.doesNotMatch(await preview(1),warnings);
});

test('a plan preview warns about the last workbook issue or protected cells without attributing them to the task',async t=>{
  const {parsePlanPreviewRequest,sendPlanPreviewReply}=require('../src/plan-preview-command');
  const db=openDb();t.after(()=>db.close());
  const trainers=[
    {id:'a',name:'مدرب أول',google_sheets:{'2026-01':'synthetic-private-first'}},
    {id:'b',name:'مدرب ثان',google_sheets:{'2026-01':'synthetic-private-second'}},
  ];
  loadTrainers(db,trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture task one','2026-01-02T10:00:00Z'),
    (2,'a','private fixture task two','2026-01-02T11:00:00Z'),
    (3,'b','private fixture task three','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','a','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (3,'fixture:3','b','request','recorded',3,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const ids=trainers.map(x=>x.google_sheets['2026-01']),books=trainers.map(x=>fakeWorkbook(x.name,1,2026));
  const rows=books[0].workbook.sheets[0].data[0].rowData;
  let now=Date.parse('2026-01-01T12:00:00Z'),reads=[],writes=[];
  const sync=()=>syncTrainerSheets(db,sheetTargets(trainers),{
    async read(id){reads.push(id);return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now,{recheckProtectedCells:true});
  let nextId=10;
  const preview=async(taskId)=>{
    const m={message_id:nextId++,text:'/planpreview '+taskId,chat:{id:7,type:'private'}},out=[];
    const snapshot=()=>[db.prepare('SELECT * FROM tasks ORDER BY id').all(),db.prepare('SELECT * FROM messages ORDER BY id').all(),db.prepare("SELECT key,value FROM settings WHERE key GLOB 'google_sheets*' ORDER BY key").all(),structuredClone(books),reads.slice(),writes.slice()];
    const before=snapshot();
    await sendPlanPreviewReply(db,trainers,m,parsePlanPreviewRequest(m),async text=>out.push(text),'n8n',()=>now);
    assert.deepEqual(snapshot(),before);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|private manual|C5|C7|[a-f0-9]{64}/u);return text;
  };
  const failed=/آخر فحص لهذا الملف لم يؤكّد تحديثه/u;
  const protectedLabel=/توجد ملاحظات حماية خلايا في آخر سجلّ لهذا الملف/u;
  await sync();
  assert.doesNotMatch(await preview(1),failed);
  // This is a real workbook preflight error, not a fabricated issue record.
  rows[4].values[2]=cell('الحالة');
  now+=60000;db.exec("UPDATE tasks SET due_at='2026-01-03T11:00:00Z' WHERE id=2");
  reads=[];writes=[];
  await assert.rejects(sync(),/Plan heading is in the wrong column/u);
  assert.deepEqual(reads,[ids[0]]);assert.deepEqual(writes,[]);
  const result=await preview(1);
  assert.match(result,failed);assert.match(result,/لا يعني ذلك أن التكليف نفسه فشل/u);
  assert.match(result,/\/sync 2026-01 id a/u);
  assert.doesNotMatch(await preview(3),failed);
  // Local correction of the header cannot clear the old saved warning
  // before the next actual verified read.
  rows[4].values[2]=cell('موعد التسليم');
  assert.match(await preview(1),failed);
  const deadline=rows[6].values[2],original=structuredClone(deadline);
  deadline.userEnteredValue={formulaValue:'=1+1'};
  deadline.note+='\nprivate manual formula';
  const manual=structuredClone(deadline);
  now+=60000;await sync();
  assert.deepEqual(deadline,manual);
  assert.doesNotMatch(await preview(1),failed);
  const protection=await preview(1);
  assert.match(protection,protectedLabel);
  assert.match(protection,/لا تُنسب إلى هذا التكليف بعينه/u);
  assert.doesNotMatch(await preview(3),protectedLabel);
  assert.deepEqual(sheetSyncStatus(db,ids[0],now).protectedPlanDeadlines,{count:1,cells:['C7']});
  // Coordinator restores the old entered value/marker; the scheduled
  // recheck may then update the currently desired deadline once.
  rows[6].values[2]=original;now+=3600000;
  await sync();
  assert.equal(rows[6].values[2].userEnteredValue.stringValue,'2026-01-03 13:00');
  assert.doesNotMatch(await preview(1),protectedLabel);
  assert.doesNotMatch(await preview(1),failed);
});

test('a standalone week heading without valid headers is never silently treated as another week',async t=>{
  const db=openDb();t.after(()=>db.close());
  const trainers=[
    {id:'a',name:'مدرب أول',google_sheets:{'2026-01':'synthetic-private-first'}},
    {id:'b',name:'مدرب ثان',google_sheets:{'2026-01':'synthetic-private-second'}},
  ];
  loadTrainers(db,trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture first','2026-01-02T10:00:00Z'),(2,'b','private fixture second','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','b','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const ids=trainers.map(x=>x.google_sheets['2026-01']),books=trainers.map(x=>fakeWorkbook(x.name,1,2026));
  const plan=books[0].workbook.sheets[0].data[0].rowData,other=books[1].workbook.sheets[0].data[0].rowData;
  let now=Date.parse('2026-01-01T12:00:00Z'),writes=[];
  const sync=()=>syncTrainerSheets(db,sheetTargets(trainers),{
    async read(id){return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now);
  const status=()=>sheetSyncStatus(db,ids[0],now);
  const report=async message_id=>{
    const m={message_id,text:'/sync 2026-01',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,trainers,m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|عنوان يدوي خاص|[a-f0-9]{64}/u);return text;
  };
  const manual=row(cell('عنوان يدوي خاص'));
  plan[6]=manual;
  for(const heading of ['الأسبوع 2','الأُسْبُوع الثاني','الأسبوع: ٢','الأسبوع ۲']){
    plan[5]=row(cell(heading));
    const before=structuredClone(books[0].workbook);
    await assert.rejects(sync(),/Plan week heading has invalid following headers/u);
    assert.deepEqual(books[0].workbook,before);assert.deepEqual(writes,[ids[1]]);
    assert.equal(status().issue.code,'plan_section_heading_invalid');
    assert.equal(status().issue.week,2);assert.equal(status().issue.cell,'A6');
    assert.equal(status().lastSuccess,undefined);
  }
  assert.match(await report(1),/عنوان أسبوع في خطة المهام دون رؤوس أعمدة صحيحة[^\n]+الأسبوع 2[^\n]+A6[^\n]+لم تُكتب تغييرات/u);
  assert.equal(other[5].values[2].userEnteredValue.stringValue,'2026-01-02 12:00');
  // A longer incidental note is not a standalone heading. The coordinator
  // removes the stray boundary and normal task slots become available.
  plan[5]=row(cell('الأسبوع الثاني ملاحظة عادية وليست عنوانًا'));
  const incidental=structuredClone(plan[5]);
  now+=60000;await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.deepEqual(plan[5],incidental);assert.deepEqual(plan[6],manual);
  assert.match(plan[7].values[1].note,/\|plan:1\|/u);
  assert.equal(plan[7].values[2].userEnteredValue.stringValue,'2026-01-02 12:00');
  assert.equal(status().issue,undefined);
  const success=status().lastSuccess;
  // A malformed main heading is likewise a blocker, not a missing
  // section whose writable range can be absorbed by another week.
  const header=structuredClone(plan[10]);plan[10]=row(cell('عنوان يدوي خاص'));
  now+=60000;writes=[];
  db.exec("UPDATE tasks SET due_at='2026-01-03T10:00:00Z'");
  await assert.rejects(sync(),/Plan week heading has invalid following headers/u);
  assert.equal(status().issue.cell,'A10');assert.equal(status().lastSuccess,success);
  assert.deepEqual(writes,[ids[1]]);
  plan[10]=header;
  // Colon + Arabic ordinal is a valid standalone title with the right headers.
  plan[9].values[0]=cell('الأسبوع: الثاني');
  now+=60000;await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.equal(plan[7].values[2].userEnteredValue.stringValue,'2026-01-03 12:00');
  assert.equal(plan.filter(r=>r.values?.some(c=>c?.note?.includes('|plan:1|'))).length,1);
  assert.equal(status().issue,undefined);
});

test('a fifth or unsupported standalone week cannot be absorbed by the fourth plan section',async t=>{
  const db=openDb();t.after(()=>db.close());
  const trainers=[
    {id:'a',name:'مدرب أول',google_sheets:{'2026-01':'synthetic-private-first'}},
    {id:'b',name:'مدرب ثان',google_sheets:{'2026-01':'synthetic-private-second'}},
  ];
  loadTrainers(db,trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture first','2026-01-28T10:00:00Z'),(2,'b','private fixture second','2026-01-28T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','b','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const ids=trainers.map(x=>x.google_sheets['2026-01']),books=trainers.map(x=>fakeWorkbook(x.name,1,2026));
  const plan=books[0].workbook.sheets[0].data[0].rowData,other=books[1].workbook.sheets[0].data[0].rowData;
  const initial=structuredClone(plan);
  for(let i=23;i<=26;i++)plan[i]=row(cell('صف يدوي'));
  plan[28]=row(cell('نوع المهمة'),cell('المطلوب بالتحديد'));plan[29]=row();
  let now=Date.parse('2026-01-01T12:00:00Z'),writes=[];
  const sync=()=>syncTrainerSheets(db,sheetTargets(trainers),{
    async read(id){return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now);
  const status=()=>sheetSyncStatus(db,ids[0],now);
  const report=async message_id=>{
    const m={message_id,text:'/sync 2026-01',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,trainers,m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|[a-f0-9]{64}/u);return text;
  };
  for(const heading of ['الأسبوع الخامس','الأسبوع ٥','الأسبوع: ۵','الأسبوع 0','الأسبوع 12','الأسبوع 05','الأسبوع السادس']){
    plan[27]=row(cell(heading));
    const before=structuredClone(books[0].workbook);
    await assert.rejects(sync(),/Plan heading names an unsupported week/u);
    assert.deepEqual(books[0].workbook,before);
    assert.deepEqual(writes,[ids[1]],'healthy workbook continues, no insertion in the affected workbook');
    assert.deepEqual(status().issue,{code:'plan_section_week_unsupported',week:null,cell:'A28'});
    assert.equal(status().lastSuccess,undefined);
  }
  assert.match(await report(1),/عنوان أسبوع خارج نطاق أو صيغة قالب الخطة \(1–4\)[^\n]+A28[^\n]+لم تُكتب تغييرات/u);
  assert.match(other[23].values[1].note,/\|plan:2\|/u);
  // A standalone unsupported title inside an earlier section also blocks.
  plan[5]=row(cell('الأسبوع: ٥'));plan.length=initial.length;plan[27]=initial[27]??row();
  const before=structuredClone(books[0].workbook);
  await assert.rejects(sync(),/Plan heading names an unsupported week/u);
  assert.deepEqual(books[0].workbook,before);assert.equal(status().issue.cell,'A6');
  // Review the extra section manually and restore a fourth-week slot.
  const incidental=row(cell('الأسبوع الخامس ملاحظة عادية'));
  plan[5]=incidental;plan.length=initial.length;plan[23]=row();
  const manual=structuredClone(plan.slice(24,27));
  now+=60000;await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.match(plan[23].values[1].note,/\|plan:1\|/u);
  assert.equal(plan[23].values[2].userEnteredValue.stringValue,'2026-01-28 12:00');
  assert.deepEqual(plan[5],incidental);assert.deepEqual(plan.slice(24,27),manual);
  assert.equal(status().issue,undefined);
  assert.equal(plan.filter(r=>r.values?.some(c=>c?.note?.includes('|plan:1|'))).length,1);
  await sync();assert.deepEqual(writes,[ids[1],ids[0]]);
});

test('calculated or mismatched displayed week headings cannot hide an ambiguous plan boundary',async t=>{
  const db=openDb();t.after(()=>db.close());
  const trainers=[
    {id:'a',name:'مدرب أول',google_sheets:{'2026-01':'synthetic-private-first'}},
    {id:'b',name:'مدرب ثان',google_sheets:{'2026-01':'synthetic-private-second'}},
  ];
  loadTrainers(db,trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture first','2026-01-02T10:00:00Z'),(2,'b','private fixture second','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','b','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const ids=trainers.map(x=>x.google_sheets['2026-01']),books=trainers.map(x=>fakeWorkbook(x.name,1,2026));
  const plan=books[0].workbook.sheets[0].data[0].rowData,other=books[1].workbook.sheets[0].data[0].rowData;
  const initial=structuredClone(plan);
  let now=Date.parse('2026-01-01T12:00:00Z'),writes=[];
  const sync=()=>syncTrainerSheets(db,sheetTargets(trainers),{
    async read(id){return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now);
  const status=()=>sheetSyncStatus(db,ids[0],now);
  const report=async message_id=>{
    const m={message_id,text:'/sync 2026-01',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,trainers,m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|private formula|[a-f0-9]{64}/u);return text;
  };
  const manual=row(cell('صف يدوي'));
  plan[6]=manual;
  for(const cell of [
    {effectiveValue:{stringValue:'الأسبوع ٢'}},
    {userEnteredValue:{formulaValue:'=private formula'},effectiveValue:{stringValue:'الأسبوع الثاني'}},
    {userEnteredValue:{stringValue:'ملاحظة أخرى'},effectiveValue:{stringValue:'الأسبوع: ۵'}},
    {userEnteredValue:{stringValue:'الأسبوع الثاني'},effectiveValue:{stringValue:'الأسبوع الثالث'}},
  ]){
    plan[5]=row(cell);
    const before=structuredClone(books[0].workbook);
    await assert.rejects(sync(),/Plan week heading is calculated or inconsistent/u);
    assert.deepEqual(books[0].workbook,before);assert.deepEqual(writes,[ids[1]]);
    assert.equal(status().issue.code,'plan_section_heading_calculated');assert.equal(status().issue.cell,'A6');
  }
  assert.match(await report(1),/عنوان أسبوع محسوب أو غير متّسق[^\n]+A6[^\n]+لم تُكتب تغييرات/u);
  assert.match(other[5].values[1].note,/\|plan:2\|/u);
  // A calculated fifth week at the bottom also cannot be absorbed.
  plan[5]=initial[5];plan[27]=row({effectiveValue:{stringValue:'الأسبوع الخامس'}});
  plan[28]=row(cell('نوع المهمة'),cell('المطلوب بالتحديد'));plan[29]=row();
  let before=structuredClone(books[0].workbook);
  await assert.rejects(sync(),/Plan week heading is calculated or inconsistent/u);
  assert.deepEqual(books[0].workbook,before);assert.equal(status().issue.cell,'A28');
  // A calculated title with a suffix and genuine column headers is
  // likewise evidence of an ambiguous boundary, not ordinary prose.
  plan.length=initial.length;
  plan[5]=row({userEnteredValue:{formulaValue:'=private formula'},effectiveValue:{stringValue:'الأسبوع ٢ - تدريب'}});
  plan[6]=row(cell('نوع المهمة'),cell('المطلوب بالتحديد'));
  before=structuredClone(books[0].workbook);
  await assert.rejects(sync(),/Plan week heading is calculated or inconsistent/u);
  assert.deepEqual(books[0].workbook,before);assert.equal(status().issue.cell,'A6');
  // Real literal headings with consistent effective text are supported.
  // An incidental calculated note is protected, not misread as a boundary.
  plan[3].values[0].effectiveValue={stringValue:'الأسبوع ١'};
  const incidental=row({effectiveValue:{stringValue:'الأسبوع الثاني ملاحظة عادية'}});
  plan[5]=incidental;plan[6]=manual;
  now+=60000;await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.match(plan[7].values[1].note,/\|plan:1\|/u);
  assert.equal(plan[7].values[2].userEnteredValue.stringValue,'2026-01-02 12:00');
  assert.deepEqual(plan[5],incidental);assert.deepEqual(plan[6],manual);
  assert.equal(status().issue,undefined);
  await sync();assert.deepEqual(writes,[ids[1],ids[0]]);
});

test('known calculated column headings in the wrong plan column block writes without changing formulas',async t=>{
  const db=openDb();t.after(()=>db.close());
  const trainers=[
    {id:'a',name:'مدرب أول',google_sheets:{'2026-01':'synthetic-private-first'}},
    {id:'b',name:'مدرب ثان',google_sheets:{'2026-01':'synthetic-private-second'}},
  ];
  loadTrainers(db,trainers);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
    (1,'a','private fixture first','2026-01-02T10:00:00Z'),(2,'b','private fixture second','2026-01-02T10:00:00Z');
    INSERT INTO messages(id,message_key,trainer_id,type,review,task_id,original_text,received_at) VALUES
    (1,'fixture:1','a','request','recorded',1,'يرجى إرسال التقرير','2026-01-01T10:00:00Z'),
    (2,'fixture:2','b','request','recorded',2,'يرجى إرسال التقرير','2026-01-01T10:00:00Z');`);
  const books=trainers.map(x=>fakeWorkbook(x.name,1,2026)),ids=trainers.map(x=>x.google_sheets['2026-01']);
  const rows=books[0].workbook.sheets[0].data[0].rowData,other=books[1].workbook.sheets[0].data[0].rowData;
  const headers=rows[4].values;
  const formula=label=>({userEnteredValue:{formulaValue:'=private fixture formula'},effectiveValue:{stringValue:label}});
  const calculated=label=>({effectiveValue:{stringValue:label}});
  const both=(entered,visible)=>({userEnteredValue:{stringValue:entered},effectiveValue:{stringValue:visible}});
  headers[2]=formula('الحالة');headers[3]=calculated('آخر موعد للتسليم');headers[4]=cell('ملاحظات المشرف');
  let now=Date.parse('2026-01-01T12:00:00Z'),writes=[];
  const sync=()=>syncTrainerSheets(db,sheetTargets(trainers),{
    async read(id){return structuredClone(books[ids.indexOf(id)].workbook);},
    async write(id,requests){writes.push(id);applyCellChanges(books[ids.indexOf(id)].workbook,requests);},
  },new Date(now),()=>now);
  const status=()=>sheetSyncStatus(db,ids[0],now);
  const report=async message_id=>{
    const m={message_id,text:'/sync 2026-01',chat:{id:7,type:'private'}},out=[];
    await sendSyncReport(db,trainers,m,parseSyncRequest(m),async text=>out.push(text),()=>now);
    const text=out.join('\n');assert.doesNotMatch(text,/synthetic-private|private fixture|[a-f0-9]{64}/u);return text;
  };
  const before=structuredClone(books[0].workbook);
  await assert.rejects(sync(),/Plan heading is in the wrong column/u);
  assert.deepEqual(writes,[ids[1]]);assert.deepEqual(books[0].workbook,before);
  assert.equal(status().issue.cell,'C5');assert.equal(status().lastSuccess,undefined);
  assert.match(await report(1),/عنوان عمود معروف في غير موضعه[^\n]+الأسبوع 1[^\n]+C5[^\n]+لم تُكتب تغييرات/u);
  // Correct known calculated labels preserve manual formulas and permit
  // fixed-coordinate writes; ordinary literal/visible pairs also agree.
  headers[2]=formula('آخِر موعد للتسليم');headers[3]=calculated('حالة التسليم');
  headers[4]=both('ملاحظات المشرف','ملاحظات المشرف');
  const correct=structuredClone(headers);
  now+=60000;await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.deepEqual(headers,correct);
  assert.equal(rows[5].values[2].userEnteredValue.stringValue,'2026-01-02 12:00');
  assert.equal(rows[5].values[3].userEnteredValue.stringValue,'لم يبدأ');
  const success=status().lastSuccess;
  now+=60000;writes=[];db.exec("UPDATE tasks SET due_at='2026-01-03T10:00:00Z'");
  for(const [column,label] of [
    [3,calculated('موعد التسليم')],[4,formula('الحالة')],[2,both('موعد التسليم','حالة التسليم')],
    [3,both('موعد التسليم','الحالة')],
  ]){
    const prior=headers[column];headers[column]=label;
    const frozen=structuredClone(books[0].workbook);
    await assert.rejects(sync(),/Plan heading is in the wrong column/u);
    assert.deepEqual(writes,[ids[1]]);assert.deepEqual(books[0].workbook,frozen);
    assert.equal(status().lastSuccess,success);
    assert.equal(status().issue.cell,String.fromCharCode(65+column)+'5');
    headers[column]=prior;
  }
  assert.equal(other[5].values[2].userEnteredValue.stringValue,'2026-01-03 12:00');
  now+=60000;await sync();
  assert.deepEqual(writes,[ids[1],ids[0]]);
  assert.deepEqual(headers,correct);
  assert.equal(rows[5].values[2].userEnteredValue.stringValue,'2026-01-03 12:00');
  assert.equal(rows[5].values[3].userEnteredValue.stringValue,'لم يبدأ');
  assert.equal(status().issue,undefined);
  await sync();assert.deepEqual(writes,[ids[1],ids[0]]);
});
