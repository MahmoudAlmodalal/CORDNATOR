'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const ExcelJS = require('exceljs');

test('offline demo help lists its scenarios without generating any files', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'cordnator-demo-help-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = resolve(__dirname, '../scripts/demo-local.js');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    cwd, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8',
  });
  const help = run('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /مجلد-جديد[^]*دون الاتصال بالخدمات[^]*بيانات تجريبية فقط/u);
  assert.deepEqual([...help.stdout.matchAll(/^([-\w]+): .+$/gmu)].map(match => match[1]),
    ['--legacy-review', '--report-review', '--onedrive-retry', '--plan-week', '--kpi-hold', '--deadline-conflict']);
  for (const args of [['--unknown', 'demo'], ['--help', 'demo'], []]) {
    const invalid = run(...args);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /لعرض التجارب المتاحة: npm run demo:local -- --help/u);
  }
  assert.deepEqual(readdirSync(cwd), []);
});

test('the offline demo rejects files, directories and dangling links before preparing temporary output', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'cordnator-demo-occupied-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = resolve(__dirname, '../scripts/demo-local.js');
  const directory = join(cwd, 'synthetic-existing-directory');
  const file = join(cwd, 'synthetic-existing-file');
  const link = join(cwd, 'synthetic-dangling-link');
  const missing = join(cwd, 'synthetic-missing-target');
  mkdirSync(directory);
  writeFileSync(join(directory, 'keep.txt'), 'keep this directory content');
  writeFileSync(file, 'keep this file content');
  symlinkSync(missing, link, 'dir');
  for (const target of [directory, file, link]) {
    const result = spawnSync(process.execPath, [script, '--deadline-conflict', target], {
      cwd, env: { TMPDIR: missing, NODE_NO_WARNINGS: '1' }, encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^مسار الإخراج موجود بالفعل\. اختر اسمًا جديدًا/u);
    assert.doesNotMatch(result.stderr, /synthetic-|EEXIST|ENOENT/u);
  }
  assert.equal(readFileSync(file, 'utf8'), 'keep this file content');
  assert.equal(readFileSync(join(directory, 'keep.txt'), 'utf8'), 'keep this directory content');
  assert.deepEqual(readdirSync(directory), ['keep.txt']);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.deepEqual(readdirSync(cwd).sort(), ['synthetic-dangling-link', 'synthetic-existing-directory', 'synthetic-existing-file']);
});

test('the offline demo produces a before-and-after transcript and real synthetic exports', async t => {
  const work = mkdtempSync(join(tmpdir(), 'cordnator-demo-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = join(work, 'example');
  const run = () => spawnSync(process.execPath, [resolve(__dirname, '../scripts/demo-local.js'), output], {
    cwd: work, env: {}, encoding: 'utf8',
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(output).sort(), ['أرشيف الرسائل.xlsx', 'اقرأني.txt', 'متابعة التكليفات.xlsx'].sort());
  const transcript = readFileSync(join(output, 'اقرأني.txt'), 'utf8');
  const [before, partial, after] = transcript.split(/بعد تأكيد التسليم الجزئي \(17:05\)|بعد تأكيد التسليم الكامل \(17:33\)/u);
  assert.match(before, /بيانات تجريبية فقط/u);
  const [deadline, review] = before.split('قبل التأكيد (17:00)');
  const [undecided, chosen] = deadline.split('بعد اختيار «مساءً» (16:56)');
  assert.match(undecided, /الموعد: غير محدد/u);
  assert.match(undecided, /في أي فترة يحين الموعد/u);
  assert.match(undecided, /16:55: لم يصدر تذكير/u);
  assert.match(chosen, /الموعد: 2026-12-13 17:30/u);
  assert.match(review, /بطاقة ردّ التسليم الجزئي/u);
  assert.match(before, /الردود بانتظار تأكيد الربط: 1/u);
  assert.match(before, /بانتظار الرد/u);
  assert.match(partial, /قيد المتابعة/u);
  assert.match(partial, /آخر ردّ مؤكّد: رفعت نصف تقرير الحضور ولسه باقي صفحتين/u);
  assert.match(partial, /حان موعد تكليف/u);
  assert.match(partial, /ردّ مقترح بانتظار التأكيد/u);
  assert.doesNotMatch(partial, /أبلغ بالإنجاز/u);
  assert.match(after, /آخر ردّ مؤكّد: رفعت تقرير الحضور كاملًا/u);
  assert.match(after, /لا توجد تكليفات مفتوحة/u);
  assert.match(after, /17:34: لم يتكرّر التذكير/u);

  async function sheet(name) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(join(output, name + '.xlsx'));
    const first = workbook.getWorksheet(name);
    assert.ok(first);
    return first;
  }
  const archive = await sheet('أرشيف الرسائل');
  assert.equal(archive.rowCount, 4, 'both real replies appear once, even with the replay');
  assert.equal(archive.getCell('B3').value, 'رفعت نصف تقرير الحضور ولسه باقي صفحتين');
  assert.equal(archive.getCell('G3').value, 'مؤكد');
  assert.equal(archive.getCell('H3').value, 1);
  assert.equal(archive.getCell('B4').value, 'رفعت تقرير الحضور كاملًا');
  assert.equal(archive.getCell('G4').value, 'مؤكد');
  assert.equal(archive.getCell('H4').value, 1);
  const tracker = await sheet('متابعة التكليفات');
  assert.equal(tracker.rowCount, 2);
  assert.equal(tracker.getCell('A2').value, 1);
  assert.equal(tracker.getCell('D2').value, '2026-12-13 17:30:00');
  assert.equal(tracker.getCell('E2').value, 'أبلغ بالإنجاز');
  assert.equal(tracker.getCell('F2').value, 'رفعت تقرير الحضور كاملًا');
  assert.equal(run().status, 1, 'an existing output directory must not be overwritten');
  assert.equal(readFileSync(join(output, 'اقرأني.txt'), 'utf8'), transcript);
});

test('the offline legacy review demo separates cancellation from a confirmed correction', async t => {
  const work = mkdtempSync(join(tmpdir(), 'cordnator-legacy-demo-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = join(work, 'review');
  const run = () => spawnSync(process.execPath, [resolve(__dirname, '../scripts/demo-local.js'), '--legacy-review', output], {
    cwd: work, env: {}, encoding: 'utf8',
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(output).sort(), ['أرشيف الرسائل.xlsx', 'اقرأني.txt', 'متابعة التكليفات.xlsx'].sort());
  const transcript = readFileSync(join(output, 'اقرأني.txt'), 'utf8');
  const [audit, open, preview, cancel, confirm] = transcript.split(/^\s*[٢٣٤٥]\. /mu);
  assert.match(audit, /بيانات تجريبية فقط/u);
  assert.match(audit, /#42 · المحفوظ: تسليم · الحالي: متابعة · \/reply 42/u);
  assert.doesNotMatch(audit, /الصفحتين/u);
  assert.match(open, /المحفوظ «تسليم»، والتصنيف الحالي «متابعة»/u);
  assert.match(preview, /التصنيف المقترح بعد تأكيد التعديل: متابعة/u);
  assert.match(cancel, /أبلغ بالإنجاز[\s\S]*الموعد: 2026-12-13 17:30/u);
  assert.match(cancel, /لم يبدأ تصدير Excel المعلّق/u);
  assert.match(confirm, /قيد المتابعة[\s\S]*الموعد: 2026-12-13 17:30/u);
  assert.match(confirm, /لا يوجد اختلاف/u);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(join(output, 'متابعة التكليفات.xlsx'));
  const tracker = workbook.getWorksheet('متابعة التكليفات');
  assert.equal(tracker.rowCount, 2);
  assert.equal(tracker.getCell('A2').value, 10);
  assert.equal(tracker.getCell('D2').value, '2026-12-13 17:30:00');
  assert.equal(tracker.getCell('E2').value, 'قيد المتابعة');
  assert.equal(tracker.getCell('F2').value, 'رفعت التقرير إلا الصفحتين الأخيرتين');
  await workbook.xlsx.readFile(join(output, 'أرشيف الرسائل.xlsx'));
  const archive = workbook.getWorksheet('أرشيف الرسائل');
  assert.equal(archive.rowCount, 3);
  assert.equal(archive.getCell('G3').value, 'مؤكد');
  assert.equal(archive.getCell('H3').value, 10);
  assert.equal(run().status, 1, 'an existing output directory must not be overwritten');
  assert.equal(readFileSync(join(output, 'اقرأني.txt'), 'utf8'), transcript);
});

test('the report review demo only completes the correct report and reminds for the other one', async t => {
  const work = mkdtempSync(join(tmpdir(), 'cordnator-report-demo-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = join(work, 'review');
  const run = () => spawnSync(process.execPath, [resolve(__dirname, '../scripts/demo-local.js'), '--report-review', output], {
    cwd: work, env: {}, encoding: 'utf8',
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(output).sort(), ['أرشيف الرسائل.xlsx', 'اقرأني.txt', 'متابعة التكليفات.xlsx'].sort());
  const transcript = readFileSync(join(output, 'اقرأني.txt'), 'utf8');
  const [first, partial, awaiting, confirmed] = transcript.split(/^\s*[٢٣٤]\. /mu);
  assert.match(first, /بيانات تجريبية فقط/u);
  assert.match(first, /\/pending رد مقترح id demo/u);
  assert.match(first, /^• تقرير الحضور[^\n]+\/review 3 · #1$/mu);
  assert.match(first, /لفتح الردّ #3، انسخ \/review 3\. أمّا #1 فهو رقم التكليف/u);
  assert.doesNotMatch(first.match(/^• تقرير الحضور[^\n]*$/mu)[0], /رفعته|صفحتين|الختم/u);
  assert.match(first, /رسالة #3.+التكليف المقترح #1.+اقتراح: متابعة/u);
  assert.match(partial, /\/task ١[\s\S]+قيد المتابعة[\s\S]+الموعد: 2026-12-13 17:30/u);
  assert.match(awaiting, /^• تقرير الحضور[^\n]+قيد المتابعة[^\n]+\/review 4 · #1$/mu);
  assert.match(awaiting, /رسالة #4.+التكليف المقترح #1.+اقتراح: تسليم/u);
  assert.match(awaiting, /لم يتغيّر التكليف قبل تأكيد الربط/u);
  assert.match(confirmed, /تقرير الحضور[\s\S]+أبلغ بالإنجاز[\s\S]+تقرير المتابعة[\s\S]+بانتظار الرد/u);
  assert.match(confirmed, /حان موعد تكليف[\s\S]+تقرير المتابعة/u);
  assert.equal((confirmed.match(/حان موعد تكليف/gu) ?? []).length, 1);

  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(join(output, 'متابعة التكليفات.xlsx'));
  const sheet = book.getWorksheet('متابعة التكليفات');
  assert.equal(sheet.rowCount, 3);
  const rows = new Map([2, 3].map(index => [sheet.getCell('A' + index).value, sheet.getCell('E' + index).value]));
  assert.equal(rows.get(1), 'أبلغ بالإنجاز');
  assert.equal(rows.get(2), 'بانتظار الرد');
  assert.equal(run().status, 1);
  assert.equal(readFileSync(join(output, 'اقرأني.txt'), 'utf8'), transcript);
});

test('the offline OneDrive demo holds a changed destination and resumes only the missing workbook', async t => {
  const work = mkdtempSync(join(tmpdir(), 'cordnator-drive-demo-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = join(work, 'onedrive');
  const run = () => spawnSync(process.execPath, [resolve(__dirname, '../scripts/demo-local.js'), '--onedrive-retry', output], {
    cwd: work, env: {}, encoding: 'utf8',
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(output).sort(), ['أرشيف الرسائل.xlsx', 'اقرأني.txt', 'متابعة التكليفات.xlsx'].sort());
  const transcript = readFileSync(join(output, 'اقرأني.txt'), 'utf8');
  assert.match(transcript, /بيانات تجريبية فقط/u);
  assert.match(transcript, /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
  assert.match(transcript, /تعذّر قراءة مهلة إعادة الرفع المحفوظة في OneDrive؛ أُوقف الرفع التلقائي/u);
  assert.match(transcript, /لم يفحص البوت المجلد ولم يرسل ملفًا، وبقي طلب الرفع وتأكيد الأرشيف كما هما/u);
  assert.match(transcript, /لا تحذف سجلّات التشغيل الفعلية لتجاوز التحذير/u);
  assert.match(transcript, /تغيّر حساب OneDrive أو مجلد الرفع/u);
  assert.match(transcript, /لم يُرسل أي ملف إلى الوجهة البديلة/u);
  assert.match(transcript, /أعيد رفع ملف المتابعة وحده/u);
  assert.match(transcript, /آخر رفع مؤكّد للملفّين:/u);
  assert.doesNotMatch(transcript, /fixture-|demo-drive|access_token/u);
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(join(output, 'متابعة التكليفات.xlsx'));
  const tracking = book.getWorksheet('متابعة التكليفات');
  assert.equal(tracking.rowCount, 2);
  assert.equal(tracking.getCell('B2').value, 'تقرير الحضور التجريبي بتاريخ ٢٠٢٦-١٢-١٤ الساعة ١٧:٣٠');
  assert.equal(tracking.getCell('D2').value, '2026-12-14 17:30:00');
  await book.xlsx.readFile(join(output, 'أرشيف الرسائل.xlsx'));
  const archive = book.getWorksheet('أرشيف الرسائل');
  assert.equal(archive.rowCount, 2);
  assert.match(archive.getRow(2).values.join(' '), /تقرير الحضور التجريبي/u);
  assert.equal(run().status, 1, 'an existing output directory must not be overwritten');
  assert.equal(readFileSync(join(output, 'اقرأني.txt'), 'utf8'), transcript);
});

test('the offline plan-week demo distinguishes saving a choice from confirming a workbook update', t => {
  const work = mkdtempSync(join(tmpdir(), 'cordnator-plan-demo-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = join(work, 'plan');
  const run = () => spawnSync(process.execPath, [resolve(__dirname, '../scripts/demo-local.js'), '--plan-week', output], {
    cwd: work, env: {}, encoding: 'utf8',
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(output), ['اقرأني.txt']);
  const outputFile = join(output, 'اقرأني.txt');
  const transcript = readFileSync(outputFile, 'utf8');
  assert.match(transcript, /بيانات تجريبية فقط/u);
  assert.match(transcript, /لم يُحدَّد الأسبوع: تعارض في أسابيع الطلب[^]*حُفظ الأسبوع 3[^]*لم يتأكّد تحديث الملف/u);
  assert.match(transcript, /المعاينة تخصّ يناير المحفوظ[^]*تعديل الموعد لم يُحفظ بعد[^]*التعارض يخصّ الشهر المحفوظ[^]*أُلغيت مسودّة الموعد/u);
  const savedStage = transcript.split('٣. بعد تأكيد اختيار الأسبوع الثالث')[1]?.split('٤. معاينة الإلغاء')[0];
  assert.ok(savedStage);
  assert.deepEqual(savedStage.split('\n').filter(line => line.startsWith('/sync ')), ['/sync 2026-01 id demo']);
  assert.match(savedStage, /نُسخ أمر حالة الملف من ردّ التأكيد[^]*دون بدء المزامنة:[^]*لم يتأكّد تحديث الملف/u);
  const [beforeMove, afterMove] = transcript.split('٥. بعد حفظ موعد في شباط');
  assert.doesNotMatch(beforeMove, /2026-02-01/u);
  assert.match(afterMove, /معاينة خطة التكليف #42 · 2026-02[^]*\/planmissing 2026-02 id demo[^]*تكليفات محفوظة بلا ملف خطة/u);
  const oldFile = afterMove.match(/2026-01: آخر فحص[^\n]+/u)?.[0];
  assert.match(oldFile, /لم يعد ضمن نطاق الملف[^]*لم يتأكّد تحديث الملف[^]*\/planmissing 2026-02 id demo/u);
  assert.match(afterMove, /نُسخ أمر مراجعة الشهر الجديد من تقرير الشهر القديم:\n\/planmissing 2026-02 id demo\nتكليفات محفوظة بلا ملف خطة/u);
  assert.doesNotMatch(oldFile, /\/planweek|\/planpreview/u);
  assert.match(transcript, /لمعاينة إلغاء اختيار الأسبوع: \/planweek 42 clear[^]*أُلغي اختيار أسبوع الخطة[^]*أسابيع متعارضة في الطلب/u);
  assert.doesNotMatch(transcript, /[a-f0-9]{16}|fixture-plan-file|للتأكيد أرسل/u);
  assert.equal(run().status, 1, 'an existing output directory must not be overwritten');
  assert.equal(readFileSync(outputFile, 'utf8'), transcript);
});

test('the local KPI hold demo confirms and cancels an exception without storing demo credentials or exporting', t => {
  const work = mkdtempSync(join(tmpdir(), 'cordnator-kpi-hold-demo-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = join(work, 'hold');
  const run = () => spawnSync(process.execPath, [resolve(__dirname, '../scripts/demo-local.js'), '--kpi-hold', output], {
    cwd: work, env: {}, encoding: 'utf8',
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(output), ['اقرأني.txt']);
  const filename = join(output, 'اقرأني.txt');
  const transcript = readFileSync(filename, 'utf8');
  assert.match(transcript, /بيانات تجريبية فقط/u);
  const beforeLink = transcript.split('٠. مراجعة مسودّة قبل ربط ملف الشهر')[1]?.split('١. تاريخ غير قابل للقراءة')[0];
  assert.ok(beforeLink);
  assert.match(beforeLink, /تواريخ محفوظة تحتاج مراجعة: 1[^]*\/pending تصحيح id demo[^]*\/correction 41/u);
  assert.match(beforeLink, /دون تغيير التقييم أو بدء المزامنة/u);
  assert.match(beforeLink, /^\/correction 41$/mu);
  assert.doesNotMatch(beforeLink, /\/kpicard 41|\/kpihold 41|private training draft/u);
  assert.match(transcript, /تاريخ غير صالح[^]*المعاينة لم تحفظ استثناءً[^]*استُثني التقييم #41[^]*لم تبدأ كتابة الآن/u);
  assert.match(transcript, /\/kpihold 41 clear[^]*أُلغي استثناء التقييم #41[^]*تاريخ غير صالح[^]*\/kpihold 41 hold/u);
  assert.match(transcript, /استثناء قديم بعد تغيير التقييم التجريبي[^]*لم يعد يطابق التقييم الحالي[^]*المعاينة لا تغيّره[^]*لا توجد استثناءات تقييم فعّالة[^]*بقي السجل القديم محفوظًا دون تطبيقه/u);
  assert.match(transcript, /فحص نسخة احتياطية تجريبية[^]*سجلّ استثناء واحد غير قابل للقراءة[^]*استثناء قديم واحد لم يعد يطابق التقييم[^]*لم يتغيّر أي بايت/u);
  assert.doesNotMatch(transcript, /[a-f0-9]{16}|للتأكيد أرسل|fixture-kpi-workbook|invalid fixture date|٧[٦٧٨]٪|unreadable-training-value|synthetic-hold-backup\.sqlite/u);
  assert.equal(run().status, 1);
  assert.equal(readFileSync(filename, 'utf8'), transcript);
});

test('the offline deadline conflict demo shows clarification, a saved date and one reminder', async t => {
  const work = mkdtempSync(join(tmpdir(), 'cordnator-demo-deadline-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const output = join(work, 'example');
  const run = () => spawnSync(process.execPath, [resolve(__dirname, '../scripts/demo-local.js'), '--deadline-conflict', output], {
    cwd: work, env: {}, encoding: 'utf8',
  });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const beforeName = 'متابعة التكليفات قبل تأكيد الموعد.xlsx';
  const afterName = 'متابعة التكليفات.xlsx';
  assert.deepEqual(readdirSync(output).sort(), ['أرشيف الرسائل.xlsx', 'اقرأني.txt', beforeName, afterName].sort());
  const filename = join(output, 'اقرأني.txt');
  const transcript = readFileSync(filename, 'utf8');
  const [before, review, clockOnly, selected, reminder, comparison] = transcript.split(/^[٢٣٤٥٦]\. /mu);
  assert.match(before, /بيانات تجريبية فقط/u);
  assert.match(before, /الموعد: غير محدد[\s\S]+ورد أكثر من موعد للتسليم/u);
  assert.match(review, /مواعيد تسليم متضاربة[\s\S]+تكليف #1[^\n]+\/task 1/u);
  assert.doesNotMatch(review, /أرسل تقرير الحضور/u);
  assert.match(clockOnly, /ما انحفظ الموعد.*تاريخ التسليم كامل مع الساعة بتوقيت القدس/u);
  assert.doesNotMatch(clockOnly, /حان موعد تكليف/u);
  assert.match(selected, /الموعد: 2026-01-16 14:00[\s\S]+لا توجد مواعيد تسليم متضاربة/u);
  assert.match(reminder, /الموعد: 2026-01-16 14:00 بتوقيت القدس/u);
  assert.equal((transcript.match(/حان موعد تكليف/gu) ?? []).length, 1);

  assert.ok(comparison.includes(beforeName) && comparison.includes(afterName));
  assert.match(comparison, /خانة «الموعد \(القدس\)» فارغة/u);
  async function loadSheet(name) {
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(join(output, name));
    const sheet = book.getWorksheet('متابعة التكليفات');
    assert.equal(sheet.rowCount, 2);
    return sheet;
  }
  const oldSheet = await loadSheet(beforeName);
  const newSheet = await loadSheet(afterName);
  assert.equal(oldSheet.getCell('D2').value, null);
  assert.equal(newSheet.getCell('D2').value, '2026-01-16 14:00:00');
  assert.equal(newSheet.getCell('E2').value, 'بانتظار الرد');
  for (const cell of ['A2', 'B2', 'C2', 'E2', 'F2']) assert.equal(oldSheet.getCell(cell).value, newSheet.getCell(cell).value);
  const staged = join(work, 'download');
  mkdirSync(staged);
  for (const name of ['اقرأني.txt', beforeName, afterName]) {
    writeFileSync(join(staged, name), readFileSync(join(output, name)));
  }
  const revision = '1'.repeat(40);
  writeFileSync(join(staged, 'revision.txt'), 'Source revision: ' + revision + '\n');
  const check = (expected = revision) => spawnSync(process.execPath,
    [resolve(__dirname, '../scripts/check-deadline-download.js'), staged, expected],
    { cwd: work, env: { NODE_NO_WARNINGS: '1' }, encoding: 'utf8' });
  const checked = check();
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /Verified the exact staged synthetic download files/u);
  const wrongRevision = check('0'.repeat(40));
  assert.equal(wrongRevision.status, 1);
  assert.match(wrongRevision.stderr, /source revision does not match/u);
  writeFileSync(join(staged, afterName), readFileSync(join(output, beforeName)));
  const wrongWorkbook = check();
  assert.equal(wrongWorkbook.status, 1);
  assert.match(wrongWorkbook.stderr, /Unexpected deadline/u);
  writeFileSync(join(staged, 'synthetic-extra.txt'), 'not part of the download');
  const extra = check();
  assert.equal(extra.status, 1);
  assert.match(extra.stderr, /Unexpected files/u);
  const beforeBytes = readFileSync(join(output, beforeName)), afterBytes = readFileSync(join(output, afterName));
  assert.equal(run().status, 1, 'existing examples are not overwritten');
  assert.equal(readFileSync(filename, 'utf8'), transcript);
  assert.deepEqual(readFileSync(join(output, beforeName)), beforeBytes);
  assert.deepEqual(readFileSync(join(output, afterName)), afterBytes);
});
