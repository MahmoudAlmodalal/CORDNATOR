'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { run } = require('../src/runtime');
const { handleUpdate } = require('../src/bot');
const { openDb } = require('../src/db');
const { kpiHoldKey } = require('../src/kpi-hold-receipt');
const { sheetTargets, syncTrainerSheets } = require('../src/trainer-sheets');

async function legacyReview({ filename, cards, command, press, uploads }) {
  const withDb = action => {
    const db = openDb(filename);
    try { return action(db); } finally { db.close(); }
  };
  // Artificial pre-upgrade state, never copied from an existing tracker.
  withDb(db => db.exec(`
    INSERT INTO trainers(id,name) VALUES('demo','مدرّب تجريبي');
    INSERT INTO tasks(id,trainer_id,title,status,due_at,last_reply_id)
      VALUES(10,'demo','تقرير الحضور','done','2026-12-13T15:30:00.000Z',42);
    INSERT INTO messages(id,message_key,original_text,original_at,received_at,trainer_id,type,review,task_id,card_id,outcome) VALUES
      (10,'demo:10','أرسل تقرير الحضور','2026-12-13T14:00:00Z','2026-12-13T14:01:00Z','demo','request','recorded',10,1010,NULL),
      (42,'demo:42','رفعت التقرير إلا الصفحتين الأخيرتين','2026-12-13T14:10:00Z','2026-12-13T14:11:00Z','demo','reply','confirmed',10,1042,'done');
    INSERT INTO settings(key,value) VALUES('export_pending','41');
  `));
  const snapshot = () => withDb(db => ({
    task: { ...db.prepare('SELECT status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=10').get() },
    reply: { ...db.prepare('SELECT review,outcome,task_id FROM messages WHERE id=42').get() },
    pending: db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value,
  }));
  const before = snapshot();
  const audit = await command(51, '/pending اختلاف التصنيف');
  assert.match(audit, /#42 · المحفوظ: تسليم · الحالي: متابعة · \/reply 42/u);
  assert.doesNotMatch(audit, /الصفحتين/u);
  await command(52, '/task ١٠');
  const beforeTask = cards.get(1010).text;
  assert.match(beforeTask, /أبلغ بالإنجاز/u);
  await command(53, '/reply ٤٢');
  const originalReply = cards.get(1042).text;
  assert.match(originalReply, /المحفوظ «تسليم»، والتصنيف الحالي «متابعة»/u);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(uploads, []);

  const preview = async turn => {
    await press(1042, 'اختيار تكليف آخر', `legacy-${turn}-menu`);
    await press(1042, label => label.startsWith('#10 '), `legacy-${turn}-task`);
    const text = cards.get(1042).text;
    assert.match(text, /التصنيف المقترح بعد تأكيد التعديل: متابعة/u);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(uploads, []);
    return text;
  };
  const proposed = await preview(1);
  await press(1042, 'إلغاء', 'legacy-cancel');
  const afterCancel = cards.get(1042).text;
  assert.match(afterCancel, /المحفوظ «تسليم»/u);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(uploads, []);

  await preview(2);
  await press(1042, 'تأكيد الربط والتعديل', 'legacy-apply');
  const after = snapshot();
  assert.deepEqual(after.task, { ...before.task, status: 'following' });
  assert.deepEqual(after.reply, { ...before.reply, outcome: 'followup' });
  assert.equal(after.pending, undefined);
  assert.deepEqual(uploads, ['أرشيف الرسائل.xlsx', 'متابعة التكليفات.xlsx']);
  await command(54, '/task ١٠');
  const afterTask = cards.get(1010).text;
  assert.match(afterTask, /قيد المتابعة/u);
  assert.match(afterTask, /الموعد: 2026-12-13 17:30/u);
  const afterAudit = await command(55, '/pending اختلاف التصنيف');
  assert.match(afterAudit, /لا يوجد اختلاف/u);

  return [
    'تجربة CORDNATOR | مراجعة ردّ مؤكّد قديم | بيانات تجريبية فقط',
    'هذه قاعدة اختبار وهمية. لا اتصال بـTelegram أو Google Sheets أو OneDrive.',
    'جميع الأوقات بتوقيت القدس. كان الردّ #42 محفوظًا كتسليم للتكليف #10.',
    '',
    '١. البحث عن الاختلاف دون عرض نصّ الردّ: /pending اختلاف التصنيف',
    audit,
    '',
    '٢. فتح التكليف والردّ المؤكّد: /task ١٠ ثم /reply ٤٢',
    beforeTask,
    originalReply,
    '',
    '٣. المعاينة: «اختيار تكليف آخر» ثم نفس التكليف #10',
    proposed,
    '',
    '٤. بعد «إلغاء»',
    afterCancel,
    'بقي التكليف منجَزًا وبقي موعده كما هو. لم يبدأ تصدير Excel المعلّق.',
    '',
    '٥. بعد اختيار #10 من جديد والضغط على «تأكيد الربط والتعديل»',
    afterTask,
    'تغيّر التصنيف إلى «متابعة» على نفس التكليف، دون تغيير الموعد.',
    afterAudit,
    'ملفّا Excel المرفقان محليّان ويعرضان الحالة بعد تأكيد التصحيح فقط.',
  ];
}

async function reportReview({ cards, forward, update, press, command, tick, messages, originalSecond }) {
  const missing = 'تقرير الحضور رفعته كامل إلا صفحتين وبدون الختم المطلوب';
  const partial = missing + ' وبعدين أرسلت تقرير الحضور المختوم';
  const complete = missing + ' وبعدين أرسلت تقرير الحضور كامل ومختوم';
  await update(forward(1, 'أرسل تقرير الحضور اليوم الساعة ١٧:٣٠', originalSecond));
  await update(forward(2, 'أرسل تقرير المتابعة اليوم الساعة ١٧:٣٠', originalSecond + 1));
  await update(forward(3, partial, originalSecond + 2));
  const [attendanceCard, followupCard, partialCard] = cards.keys();
  const proposedCommand = '/pending رد مقترح id demo';
  const openProposal = async (listId, replyId, status, replyText) => {
    const list = await command(listId, proposedCommand);
    assert.doesNotMatch(list, /تقرير المتابعة/u);
    assert.ok(!list.includes(replyText), 'the task list does not expose the forwarded reply');
    const [row] = list.split('\n').filter(line => line.startsWith('• '));
    assert.ok(row?.includes('تقرير الحضور') && row.includes(status));
    const shortcut = row.match(/(\/review \d+) · #1$/u)?.[1];
    assert.equal(shortcut, `/review ${replyId}`);
    const opened = await command(listId + 1, shortcut);
    assert.equal(opened, `بطاقة الردّ #${replyId}`);
    await command(listId + 2, '/task ١');
    assert.ok(cards.get(attendanceCard).text.includes(status), 'opening the reply must not update the task');
    return { list, shortcut };
  };

  const pending = await command(50, '/pending مراجعة متابعة');
  assert.match(pending, /رسالة #3.+التكليف المقترح #1/u);
  const first = await openProposal(51, 3, 'بانتظار الرد', partial);
  const partialPreview = cards.get(partialCard).text;
  assert.ok(partialPreview.includes(partial));
  await press(partialCard, 'تأكيد الربط', 'report-demo-partial');
  await command(54, '/task ١');
  const partialTask = cards.get(attendanceCard).text;
  assert.match(partialTask, /قيد المتابعة/u);
  assert.match(partialTask, /الموعد: 2026-12-13 17:30/u);

  await update(forward(4, complete, originalSecond + 3));
  const fullCard = [...cards.keys()].at(-1);
  const fullPending = await command(55, '/pending مراجعة تسليم');
  assert.match(fullPending, /رسالة #4.+التكليف المقترح #1/u);
  const second = await openProposal(56, 4, 'قيد المتابعة', complete);
  const completePreview = cards.get(fullCard).text;
  assert.ok(completePreview.includes(complete));
  await press(fullCard, 'تأكيد الربط', 'report-demo-complete');
  await command(59, '/task ١');
  await command(60, '/task ٢');
  const done = cards.get(attendanceCard).text;
  const untouched = cards.get(followupCard).text;
  assert.match(done, /أبلغ بالإنجاز/u);
  assert.match(untouched, /بانتظار الرد/u);
  const firstNewMessage = messages.length;
  await tick('2026-12-13T15:30:00Z');
  const reminders = messages.slice(firstNewMessage).filter(text => /حان موعد تكليف/u.test(text));
  assert.equal(reminders.length, 1);
  assert.match(reminders[0], /تقرير المتابعة/u);
  assert.doesNotMatch(reminders[0], /تقرير الحضور/u);

  return [
    'تجربة CORDNATOR | مراجعة تقرير ناقص | بيانات تجريبية فقط',
    'تقرير الحضور #1 وتقرير المتابعة #2 للمدرّب نفسه. الأوقات بتوقيت القدس.',
    'يقرأ البوت وصف المدرّب. لا يفتح الملف ولا يتحقّق من صفحاته أو ختمه.',
    '',
    '١. قبل تأكيد الربط: ' + proposedCommand,
    first.list,
    `لفتح الردّ #3، انسخ ${first.shortcut}. أمّا #1 فهو رقم التكليف.`,
    pending,
    partialPreview,
    '',
    '٢. بعد تأكيد ربط النسخة المختومة غير الكاملة: /task ١',
    partialTask,
    '',
    '٣. بعد وصول النسخة الكاملة المختومة وقبل تأكيد ربطها: ' + proposedCommand,
    second.list,
    `افتح الردّ الجديد بالأمر ${second.shortcut}؛ رقم التكليف ما زال #1.`,
    fullPending,
    completePreview,
    'لم يتغيّر التكليف قبل تأكيد الربط.',
    '',
    '٤. بعد تأكيد الربط، حلّ موعد التكليفين',
    done,
    untouched,
    reminders[0],
    'صدر تذكير واحد لتقرير المتابعة وحده. ملفّا Excel محليّان وتظهر فيهما النتيجة بعد التأكيد.',
  ];
}

async function oneDriveRetry({ options, forward, update, command, tick, workbooks, originalSecond }) {
  const { oneDriveUpload } = require('../nodes/TrainerTracking.node');
  const archive = 'أرشيف الرسائل.xlsx', tracking = 'متابعة التكليفات.xlsx';
  const originalDrive = 'demo-drive-original', alternateDrive = 'demo-drive-other', folder = 'demo-folder';
  let drive = originalDrive, rejectTracking = true, lookups = 0;
  const puts = [];
  // The real n8n adapter talks only to this fake helper. No credentials,
  // network client, or live tracker database are used by the demonstration.
  options.api.upload = oneDriveUpload({ helpers: { async httpRequestWithAuthentication(credential, request) {
    assert.equal(credential, 'microsoftOAuth2Api');
    const url = new URL(request.url);
    assert.equal(url.hostname, 'graph.microsoft.com');
    const path = decodeURIComponent(url.pathname);
    if (request.method === 'GET') {
      lookups++;
      assert.equal(path, '/v1.0/me/drive/root:/متابعة المدربين');
      return { statusCode: 200, body: { id: folder, parentReference: { driveId: drive }, folder: {} } };
    }
    assert.equal(request.method, 'PUT');
    assert.equal(drive, originalDrive, 'no upload may reach the alternate destination');
    assert.ok(path.startsWith(`/v1.0/drives/${originalDrive}/items/${folder}:/`));
    const name = path.split('/').at(-2).replace(/:$/u, '');
    assert.ok(name === archive || name === tracking);
    puts.push(name);
    if (name === tracking && rejectTracking) throw { statusCode: 403 };
    workbooks.set(name, request.body);
    return { statusCode: 201, body: { id: 'demo-item', name, size: request.body.byteLength, parentReference: { driveId: drive, id: folder } } };
  } } });
  const status = async id => {
    const beforeLookups = lookups, beforePuts = puts.length;
    const report = await command(id, '/sync');
    assert.equal(lookups, beforeLookups);
    assert.equal(puts.length, beforePuts);
    return report.split('\n\n')[0];
  };

  await assert.rejects(update(forward(1, 'يرجى إرسال تقرير الحضور التجريبي بتاريخ ٢٠٢٦-١٢-١٤ الساعة ١٧:٣٠', originalSecond)),
    /OneDrive upload: HTTP 403/u);
  assert.deepEqual(puts, [archive, tracking]);
  assert.deepEqual([...workbooks.keys()], [archive]);
  const partial = await status(2);
  assert.match(partial, /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);

  const withDb = action => {
    const db = openDb(options.filename);
    try { return action(db); } finally { db.close(); }
  };
  const exportSettings = () => withDb(db =>
    db.prepare("SELECT key,value FROM settings WHERE key GLOB 'export_*' ORDER BY key").all());
  const beforeHold = exportSettings();
  const badDelay = 'fixture-unreadable-onedrive-delay';
  withDb(db => db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('export_throttle',?)").run(badDelay));
  let delayHold;
  try {
    const duringHold = exportSettings();
    const beforeLookups = lookups;
    delayHold = await status(3);
    assert.match(delayHold, /تعذّر قراءة مهلة إعادة الرفع المحفوظة في OneDrive؛ أُوقف الرفع التلقائي/u);
    assert.match(delayHold, /رُفع الأرشيف؛ ملف المتابعة بانتظار الرفع/u);
    assert.ok(!delayHold.includes(badDelay));
    await assert.rejects(tick('2026-12-13T14:56:00Z'), /Unreadable saved OneDrive retry delay/u);
    assert.equal(lookups, beforeLookups, 'the scheduler must not check the folder while the retry delay is unreadable');
    assert.deepEqual(puts, [archive, tracking]);
    assert.deepEqual(exportSettings(), duringHold);
  } finally {
    // Reset only the deliberately injected value in this disposable example.
    const priorDelay = beforeHold.find(row => row.key === 'export_throttle');
    withDb(db => {
      if (priorDelay) db.prepare('UPDATE settings SET value=? WHERE key=?').run(priorDelay.value, priorDelay.key);
      else db.prepare("DELETE FROM settings WHERE key='export_throttle'").run();
    });
  }
  assert.deepEqual(exportSettings(), beforeHold);

  drive = alternateDrive;
  await assert.rejects(tick('2026-12-13T14:57:00Z'), /OneDrive destination changed/u);
  assert.deepEqual(puts, [archive, tracking]);
  const held = await status(4);
  assert.match(held, /تغيّر حساب OneDrive أو مجلد الرفع/u);

  drive = originalDrive;
  rejectTracking = false;
  await tick('2026-12-13T14:58:00Z');
  assert.deepEqual(puts, [archive, tracking, tracking]);
  assert.deepEqual([...workbooks.keys()], [archive, tracking]);
  const done = await status(5);
  assert.match(done, /آخر رفع مؤكّد للملفّين:/u);

  return [
    'تجربة CORDNATOR | استئناف رفع OneDrive | بيانات تجريبية فقط',
    'هذه محاكاة محلية: لا اتصال بـOneDrive أو Telegram أو Google Sheets. الأوقات بتوقيت القدس.',
    '',
    '١. استلمت الوجهة التجريبية الأرشيف ورفضت ملف المتابعة:',
    partial,
    '',
    '٢. توقّف الرفع لأن مهلة إعادة المحاولة التجريبية لم تُقرأ:',
    delayHold,
    'لم يفحص البوت المجلد ولم يرسل ملفًا، وبقي طلب الرفع وتأكيد الأرشيف كما هما.',
    'أعدنا حالة المهلة في قاعدة التجربة وحدها لمتابعة المثال؛ لا تحذف سجلّات التشغيل الفعلية لتجاوز التحذير.',
    '',
    '٣. أُعيد الربط بوجهة مختلفة. لم يُرسل أي ملف إلى الوجهة البديلة:',
    held,
    '',
    '٤. بعد الرجوع للوجهة الأصلية، أعيد رفع ملف المتابعة وحده:',
    done,
    '',
    'ملفّا Excel نموذجان محليّان من هذه التجربة فقط. إذا ظهر التحذير في تشغيل فعلي، راجع الوجهة الأصلية قبل استئناف الرفع.',
  ];
}

async function planWeekReview({ options, cards, update, message, press, command }) {
  const month = '2026-01';
  const trainers = [{ ...options.trainers[0], google_sheets: { [month]: 'fixture-plan-file' } }];
  options.trainers = trainers;
  let providerCalls = 0;
  const rejectProvider = async () => {
    providerCalls++;
    assert.fail('the plan-week demo must not access a provider');
  };
  options.api.sheets = { read: rejectProvider, write: rejectProvider };
  options.api.upload = rejectProvider;
  const db = openDb(options.filename);
  try {
    db.exec(`
      INSERT INTO trainers(id,name) VALUES('demo','مدرّب تجريبي');
      INSERT INTO tasks(id,trainer_id,title,due_at)
        VALUES(42,'demo','تقرير تجريبي','2026-01-15T13:00:00Z');
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,task_id)
        VALUES(42,'fixture:plan-42','أرسل تقرير التدريب للأسبوع الثاني أو الثالث','2026-01-15T10:00:00Z','demo','request','recorded',42);
    `);
    const now = new Date(options.clock());
    // Local preflight records the conflict without attempting a workbook read.
    await assert.rejects(syncTrainerSheets(db, sheetTargets(trainers), options.api.sheets, now, options.clock),
      /Conflicting plan weeks for task #42/u);
  } finally { db.close(); }

  const list = await command(51, '/planconflicts 2026-01 id demo');
  assert.match(list, /أسابيع متعارضة في الطلب[^\n]+\/planpreview 42/u);
  const preview = await command(52, '/planpreview 42');
  assert.match(preview, /لم يُحدَّد الأسبوع: تعارض في أسابيع الطلب/u);

  await update({ message: message(60, '/task 42') });
  const [cardId] = cards.keys();
  assert.ok(cardId);
  // Mutating card updates rerun the local preflight after saving the draft.
  // Its known conflict is expected until a week is resolved.
  const expectConflict = action => assert.rejects(action, /Conflicting plan weeks for task #42/u);
  await expectConflict(press(cardId, 'تعديل الموعد', 'plan-draft-start'));
  await expectConflict(update({ message: { ...message(61, '٢٠٢٦-٠٢-٠١'), reply_to_message: { message_id: cardId } } }));
  assert.match(cards.get(cardId).text, /اليوم المختار \(لم يُحفظ\): 2026-02-01/u);
  const draftPreview = await command(62, '/planpreview 42');
  const draftStatus = await command(63, '/sync');
  assert.match(draftPreview, /معاينة خطة التكليف #42 · 2026-01[^]*تعديل الموعد لم يُحفظ بعد/u);
  assert.match(draftStatus, /اختيار الموعد لم يُحفظ بعد؛ التعارض يخصّ الشهر المحفوظ/u);
  assert.doesNotMatch(draftPreview + draftStatus, /2026-02/u);
  await expectConflict(press(cardId, 'إلغاء تعديل الموعد', 'plan-draft-cancel'));
  const restored = await command(64, '/planpreview 42');
  assert.equal(restored, preview, 'cancelling the draft must leave the saved plan intact');

  const confirmation = (reply, action) => {
    const line = reply.split('\n').find(line => line.startsWith('للتأكيد أرسل: '));
    assert.ok(line);
    const request = line.slice('للتأكيد أرسل: '.length);
    assert.ok(request.startsWith('/planweek 42 ' + action + ' '));
    return request;
  };
  const saved = await command(54, confirmation(await command(53, '/planweek 42 3'), '3'));
  assert.match(saved, /حُفظ الأسبوع 3/u);
  // Exercise the exact command the coordinator copies, rather than a parallel example.
  const followSync = saved.split('\n').filter(line => line.startsWith('/sync '));
  assert.deepEqual(followSync, [`/sync ${month} id demo`]);
  const status = await command(55, followSync[0]);
  assert.match(status, /اختيار الأسبوع 3 محفوظ محليًا[^\n]+لم يتأكّد تحديث الملف[^\n]+\/planpreview 42/u);
  const after = await command(56, '/planpreview 42');
  assert.match(after, /اختيار محفوظ للربط الحالي/u);
  const undo = after.match(/لمعاينة إلغاء اختيار الأسبوع: (\/planweek 42 clear)$/mu)?.[1];
  assert.ok(undo);
  const cleared = await command(58, confirmation(await command(57, undo), 'clear'));
  assert.match(cleared, /أُلغي اختيار أسبوع الخطة/u);
  const reopened = await command(59, '/planconflicts 2026-01 id demo');
  assert.equal(reopened, list);

  await expectConflict(press(cardId, 'تعديل الموعد', 'plan-move-start'));
  await expectConflict(update({ message: { ...message(65, '٢٠٢٦-٠٢-٠١'), reply_to_message: { message_id: cardId } } }));
  // Exercise the actual coordinator reply handler, but do not run the
  // separate provider-write stage after changing the recorded deadline.
  const localDb = openDb(options.filename);
  try {
    await handleUpdate(localDb, { message: { ...message(66, '١٥:٣٠'), reply_to_message: { message_id: cardId } } },
      options.config, options.api, new Date(options.clock()));
    const task = localDb.prepare('SELECT due_at,due_draft FROM tasks WHERE id=42').get();
    assert.equal(task.due_at, '2026-02-01T13:30:00.000Z');
    assert.equal(task.due_draft, null);
  } finally { localDb.close(); }
  const moved = await command(67, '/planpreview 42');
  const oldFile = await command(69, '/sync 2026-01 id demo');
  const destination = oldFile.match(/تكليفات تنتظر ربط ملف الشهر: (\/planmissing 2026-02 id demo)/u)?.[1];
  assert.ok(destination);
  const missing = await command(68, destination);
  assert.match(moved, /معاينة خطة التكليف #42 · 2026-02[^]*لا يوجد ملف خطة مرتبط[^\n]+\/planmissing 2026-02 id demo/u);
  assert.match(missing, /تكليفات محفوظة بلا ملف خطة[^]*\/task 42[^\n]+الموعد المحفوظ: 2026-02-01/u);
  assert.match(oldFile, /لم يعد ضمن نطاق الملف[^\n]+لم يتأكّد تحديث الملف/u);
  assert.doesNotMatch(oldFile, /\/planweek\b|\/planpreview 42/u);
  assert.equal(providerCalls, 0);
  return [
    'تجربة أسبوع الخطة: بيانات تجريبية فقط. لم يُستخدم Telegram أو Google Sheets أو OneDrive.',
    '', '١. ظهور التعارض في الفحص المحلي قبل أي اتصال بالملف', list, preview,
    '', '٢. يوم في الشهر التالي بانتظار اختيار الساعة: المعاينة تخصّ يناير المحفوظ', draftPreview, draftStatus,
    'أُلغيت مسودّة الموعد قبل متابعة التجربة؛ لم يتغيّر الموعد المحفوظ.',
    '', '٣. بعد تأكيد اختيار الأسبوع الثالث', saved,
    'نُسخ أمر حالة الملف من ردّ التأكيد. هذا ردّ من السجلّ المحلي، دون بدء المزامنة:', status,
    '', '٤. معاينة الإلغاء، ثم العودة إلى التعارض بعد تأكيد الإلغاء', after, cleared, reopened,
    '', '٥. بعد حفظ موعد في شباط: التكليف ينتظر ملف خطة الشهر الجديد',
    'حُفظ الموعد من ردّ المنسّق، ونعرض التشخيص المحلي قبل أي مزامنة.', moved, oldFile,
    'نُسخ أمر مراجعة الشهر الجديد من تقرير الشهر القديم:', destination, missing,
    '', 'حفظ الاختيار أو إلغاؤه لا يؤكّد تحديث الملف. تُنشئ الأوامر رموزًا للتجربة فقط ولا يضمّنها هذا النص.',
  ];
}

function checkSyntheticKpiHoldBackup(filename) {
  // All connections to the disposable demo are closed before the copy.
  const directory = dirname(filename);
  const copy = join(directory, 'synthetic-hold-backup.sqlite');
  const original = readFileSync(filename);
  copyFileSync(filename, copy);
  const fixture = openDb(copy);
  try {
    fixture.exec(`
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review)
        VALUES(42,'backup-fixture-note','تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٧٨٪','training-date-unreadable','demo','note','recorded');
    `);
    // Add the unreadable value only to the separate fixture copy.
    fixture.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(kpiHoldKey(42), '{unreadable-training-value');
  } finally { fixture.close(); }
  const beforeCheck = readFileSync(copy);
  const result = spawnSync(process.execPath, [join(__dirname, 'check-backup.js'), copy], {
    cwd: directory, env: {}, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(result.status, 0, 'the synthetic backup should pass its structural integrity check');
  assert.match(result.stdout, /passed its local integrity check/u);
  assert.match(result.stderr, /^Unreadable saved Google Sheets KPI holds: 1\.$/mu);
  assert.match(result.stderr, /^Saved active Google Sheets KPI holds with a changed evaluation: 1\.$/mu);
  assert.deepEqual(readFileSync(copy), beforeCheck);
  assert.deepEqual(readFileSync(filename), original);
  return [
    '٥. فحص نسخة احتياطية تجريبية قبل الاستعادة',
    'نجح فحص سلامة الملف ووجد تحذيرين: سجلّ استثناء واحد غير قابل للقراءة، واستثناء قديم واحد لم يعد يطابق التقييم.',
    'ظهر عدد السجلات فقط؛ لم يتغيّر أي بايت من النسخة التجريبية أو سجلّ التدريب الأصلي. لم تُستعد نسخة ولم يبدأ تزامن.',
    'في حالة حقيقية، افحص نسخة احتياطية منفصلة باستخدام npm run check:backup -- <ملف-النسخة> قبل اتخاذ قرار الاستعادة.',
  ];
}

async function kpiHoldReview({ options, command }) {
  const month = '2026-12';
  const unlinkedTrainers = options.trainers;
  const trainers = [{ ...unlinkedTrainers[0], google_sheets: { [month]: 'fixture-kpi-workbook' } }];
  let providerCalls = 0;
  const rejectProvider = async () => {
    providerCalls++;
    assert.fail('the KPI hold demo must not access a provider');
  };
  options.api.sheets = { read: rejectProvider, write: rejectProvider };
  options.api.upload = rejectProvider;
  options.api.card = rejectProvider;
  const db = openDb(options.filename);
  try {
    db.exec(`
      INSERT INTO trainers(id,name) VALUES('demo','مدرّب تجريبي');
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review)
        VALUES(41,'fixture:kpi-hold-41','تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٧٦٪','invalid fixture date','demo','note','recorded');
    `);
  } finally { db.close(); }

  let missingWorkbook, draftReview;
  const phaseDb = openDb(options.filename);
  const setDraft = phaseDb.prepare('UPDATE messages SET draft=? WHERE id=41');
  try {
    setDraft.run(JSON.stringify({ type: 'note', trainer_id: 'demo', task_id: null, fixture: 'private training draft' }));
    const readNote = phaseDb.prepare('SELECT * FROM messages WHERE id=41');
    const saved = readNote.get();
    missingWorkbook = await command(48, `/sync ${month} id demo`);
    assert.match(missingWorkbook, /مدخلات تقييم بلا ملف شهر مرتبط[^]*تواريخ محفوظة تحتاج مراجعة: 1/u);
    assert.doesNotMatch(missingWorkbook, /\/kpicard 41|\/kpihold 41/u);
    const review = missingWorkbook.match(/لمراجعة مسودّات هذا المدرّب: (\/pending تصحيح id demo)$/mu)?.[1];
    assert.ok(review);
    draftReview = await command(49, review);
    assert.match(draftReview, /\/correction 41\b/u);
    assert.deepEqual(readNote.get(), saved);
    assert.equal(providerCalls, 0);
  } finally {
    setDraft.run(null);
    phaseDb.close();
    options.trainers = trainers;
  }
  const linkedDb = openDb(options.filename);
  try {
    await assert.rejects(syncTrainerSheets(linkedDb, sheetTargets(trainers), options.api.sheets,
      new Date(options.clock()), options.clock), /Invalid date in recorded KPI note/u);
  } finally { linkedDb.close(); }

  const splitPreview = reply => {
    const lines = reply.split('\n');
    const instructions = lines.filter(line => line.startsWith('للتأكيد أرسل: '));
    assert.equal(instructions.length, 1);
    return { safeText: lines.filter(line => !instructions.includes(line)).join('\n'),
      confirm: instructions[0].slice('للتأكيد أرسل: '.length) };
  };
  const report = await command(51, '/sync 2026-12 id demo');
  assert.match(report, /ملاحظة تقييم #41[^\n]+\/kpihold 41 hold/u);
  const hold = splitPreview(await command(52, '/kpihold 41 hold'));
  assert.match(await command(53, '/kpiholds 2026-12 id demo'), /لا توجد استثناءات تقييم فعّالة/u);
  const confirmed = await command(54, hold.confirm);
  assert.match(confirmed, /استُثني التقييم #41[^\n]+لم تبدأ كتابة الآن/u);
  const listed = await command(55, '/kpiholds 2026-12 id demo');
  const undo = listed.match(/(\/kpihold 41 clear)$/mu)?.[1];
  assert.ok(undo);
  const clear = splitPreview(await command(56, undo));
  assert.equal(await command(57, '/kpiholds 2026-12 id demo'), listed);
  const cleared = await command(58, clear.confirm);
  assert.match(cleared, /أُلغي استثناء التقييم #41/u);
  const reopened = await command(59, '/sync 2026-12 id demo');
  assert.match(reopened, /ملاحظة تقييم #41[^\n]+\/kpihold 41 hold/u);

  // Use a new hold, then simulate a change to this disposable archived note.
  // The existing decision must not automatically apply to the changed note.
  await command(61, splitPreview(await command(60, '/kpihold 41 hold')).confirm);
  const trainingDb = openDb(options.filename);
  let staleClear, replacement, absentHold;
  try {
    const getReceipt = trainingDb.prepare('SELECT value FROM settings WHERE key=?');
    const key = kpiHoldKey(41);
    const saved = getReceipt.get(key).value;
    assert.equal(JSON.parse(saved).held, true);
    const newText = 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٧٧٪';
    trainingDb.prepare('UPDATE messages SET original_text=? WHERE id=41').run(newText);
    staleClear = await command(62, '/kpihold 41 clear');
    assert.match(staleClear, /الاستثناء المحفوظ لم يعد يطابق التقييم الحالي[^]*لم يتغيّر السجل/u);
    assert.doesNotMatch(staleClear, /للتأكيد أرسل/u);
    replacement = splitPreview(await command(63, '/kpihold 41 hold')).safeText;
    assert.match(replacement, /التأكيد سيستبدل سجلّ الاستثناء القديم[^]*المعاينة لا تغيّره/u);
    absentHold = await command(64, '/kpiholds 2026-12 id demo');
    assert.match(absentHold, /لا توجد استثناءات تقييم فعّالة/u);
    assert.equal(getReceipt.get(key).value, saved);
    assert.equal(trainingDb.prepare('SELECT original_text FROM messages WHERE id=41').get().original_text, newText);
  } finally { trainingDb.close(); }
  assert.equal(providerCalls, 0);
  const transcript = [
    'تجربة استثناء تقييم: بيانات تجريبية فقط. لم يُستخدم Telegram أو Google Sheets أو OneDrive.',
    '', '٠. مراجعة مسودّة قبل ربط ملف الشهر', missingWorkbook, draftReview,
    'نُسخ الاختصار من التقرير. القائمة تعرض مسودّات المدرّب دون تغيير التقييم أو بدء المزامنة.',
    '', '١. تاريخ غير قابل للقراءة في الفحص المحلي', report, hold.safeText,
    'المعاينة لم تحفظ استثناءً. في التشغيل الفعلي، انسخ أمر التأكيد الذي يظهر في ردّ البوت نفسه.',
    '', '٢. بعد تأكيد الاستثناء', confirmed, listed,
    '', '٣. معاينة الإلغاء ثم تأكيده', clear.safeText, cleared, reopened,
    '', '٤. استثناء قديم بعد تغيير التقييم التجريبي',
    'في حالة منفصلة، حُفظ استثناء جديد ثم تغيّر التقييم التجريبي في الأرشيف.',
    staleClear, replacement, absentHold, 'لم نؤكّد البديل في التجربة؛ بقي السجل القديم محفوظًا دون تطبيقه.',
    '', ...checkSyntheticKpiHoldBackup(options.filename),
    '', 'يحفظ البوت الاستثناء أو إلغاءه محليًا فقط. لا يفيد أيّ منهما بأن الملف تحدّث.',
  ];
  assert.doesNotMatch(transcript.join('\n'), /[a-f0-9]{16}|٧[٦٧٨]٪|fixture-kpi-workbook|invalid fixture date|unreadable-training-value|private training draft/u);
  return transcript;
}

async function deadlineConflictReview({ cards, messages, forward, update, message, command, tick, workbooks }) {
  const tracker = 'متابعة التكليفات.xlsx';
  const beforeName = 'متابعة التكليفات قبل تأكيد الموعد.xlsx';
  const original = Date.parse('2026-01-15T10:59:00Z') / 1000;
  const request = 'أرسل تقرير الحضور بكرا الساعة ١٤، موعد التسليم السبت الساعة ١٥';
  await update(forward(1, request, original));
  const [card] = cards.keys();
  const undecided = cards.get(card).text;
  assert.match(undecided, /^الموعد: غير محدد$/mu);
  assert.match(undecided, /ورد أكثر من موعد للتسليم/u);
  const review = await command(2, '/pending توضيح الموعد تضارب');
  assert.match(review, /تكليف #1[^\n]+\/task 1/u);
  assert.doesNotMatch(review, /أرسل تقرير الحضور/u);

  const beforeClock = messages.length;
  await update({ message: { ...message(3, 'الساعة ١٤'), reply_to_message: { message_id: card } } });
  assert.equal(messages.length, beforeClock + 1);
  const clockReply = messages.at(-1);
  assert.match(clockReply, /ما انحفظ الموعد.*تاريخ التسليم كامل مع الساعة بتوقيت القدس/u);
  assert.equal(cards.get(card).text, undecided);
  const reminders = () => messages.filter(text => /الموعد:.*بتوقيت القدس/u.test(text));
  await tick('2026-01-15T11:30:00Z');
  assert.deepEqual(reminders(), []);
  const unconfirmedExport = workbooks.get(tracker);
  assert.ok(unconfirmedExport, 'the unresolved task should already appear in the tracking workbook');
  const beforeWorkbook = Buffer.from(unconfirmedExport);

  const selected = '١٦ يناير ٢٠٢٦ ١٤:٠٠';
  await update({ message: { ...message(4, selected), reply_to_message: { message_id: card } } });
  const confirmed = cards.get(card).text;
  assert.match(confirmed, /^الموعد: 2026-01-16 14:00$/mu);
  const afterReview = await command(5, '/pending توضيح الموعد تضارب');
  assert.match(afterReview, /لا توجد مواعيد تسليم متضاربة/u);
  await tick('2026-01-16T11:59:00Z');
  assert.deepEqual(reminders(), []);
  await tick('2026-01-16T12:00:00Z');
  await tick('2026-01-16T12:00:00Z');
  const delivered = reminders();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /الموعد: 2026-01-16 14:00 بتوقيت القدس/u);
  const afterWorkbook = workbooks.get(tracker);
  assert.ok(afterWorkbook && !Buffer.from(afterWorkbook).equals(beforeWorkbook));
  workbooks.set(beforeName, beforeWorkbook);

  return [
    'تجربة الموعد المتعارض: بيانات تجريبية فقط. لم يُستخدم Telegram أو Google Sheets أو OneDrive.',
    '', '١. قبل تحديد الموعد', 'الطلب المحوّل: ' + request, undecided,
    '', '٢. مراجعة المواعيد المتعارضة', '/pending توضيح الموعد تضارب', review,
    '', '٣. الساعة وحدها لا تكفي', 'ردّ المنسّق: الساعة ١٤', clockReply,
    'لم يُرسل تذكير قبل تحديد التاريخ والساعة.',
    '', '٤. بعد اختيار التاريخ والساعة', 'ردّ المنسّق: ' + selected, confirmed, afterReview,
    '', '٥. عند حلول الموعد', delivered[0], 'تكرار الفحص لم يرسل تذكيرًا ثانيًا.',
    '', '٦. مقارنة ملفَّي المتابعة في Excel',
    beforeName + ': خانة «الموعد (القدس)» فارغة قبل الحفظ.',
    tracker + ': يظهر فيها الموعد المؤكّد 2026-01-16 14:00:00 بتوقيت القدس.',
    'بقي رقم التكليف وحالته كما هما؛ تأكيد الموعد لا يعني تسليم التقرير.',
  ];
}

const occupiedOutput = 'مسار الإخراج موجود بالفعل. اختر اسمًا جديدًا؛ لم يُستبدل أي ملف.';

function writeExample(output, lines, workbooks) {
  // Recheck atomically in case another process created the path during generation.
  try { mkdirSync(output); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(occupiedOutput);
    throw error;
  }
  writeFileSync(join(output, 'اقرأني.txt'), lines.join('\n') + '\n', { flag: 'wx' });
  for (const [name, bytes] of workbooks) writeFileSync(join(output, name), bytes, { flag: 'wx' });
}

async function demo(output, mode) {
  // lstat counts dangling links as existing without following them.
  if (lstatSync(output, { throwIfNoEntry: false })) throw new Error(occupiedOutput);
  const work = mkdtempSync(join(tmpdir(), 'cordnator-local-demo-'));
  try {
    const chat = { id: 11, type: 'private' };
    const from = { id: 11 };
    const cards = new Map(), messages = [], workbooks = new Map(), uploads = [];
    let wall = Date.parse('2026-12-13T14:55:00Z');
    const options = {
      filename: join(work, 'demo.sqlite'),
      trainers: [{ id: 'demo', name: 'مدرّب تجريبي', telegram_id: 42 }],
      config: { chatId: 11, coordinatorId: 11 },
      clock: () => wall,
      api: {
        async card(id, payload) {
          const key = id ?? 1000 + cards.size;
          cards.set(key, payload);
          return key;
        },
        async answer() {},
        async send(text) { messages.push(text); },
        async upload(name, bytes) { uploads.push(name); workbooks.set(name, bytes); },
      },
    };
    const tick = iso => { wall = Date.parse(iso); return run(options); };
    const update = event => run({ ...options, update: event });
    const message = (id, text) => ({ message_id: id, chat, from, text, date: wall / 1000 });
    const forward = (id, text, originalSecond) => ({ message: {
      ...message(id, text), forward_origin: { type: 'user', sender_user: { id: 42 }, date: originalSecond },
    } });
    const command = async (id, text) => {
      const start = messages.length;
      await update({ message: message(id, text) });
      assert.equal(messages.length, start + 1);
      return messages[start];
    };
    const press = (id, label, queryId) => {
      const matches = typeof label === 'function' ? label : text => text === label;
      const button = cards.get(id).reply_markup.inline_keyboard.flat().find(entry => matches(entry.text));
      assert.ok(button, 'expected card button: ' + label);
      return update({ callback_query: { id: queryId, from, data: button.callback_data,
        message: { message_id: id, chat } } });
    };

    if (mode === '--deadline-conflict') {
      wall = Date.parse('2026-01-15T11:00:00Z');
      const transcript = await deadlineConflictReview({ cards, messages, forward, update, message, command, tick, workbooks });
      writeExample(output, transcript, workbooks);
      return;
    }
    if (mode === '--kpi-hold') {
      const transcript = await kpiHoldReview({ options, command });
      writeExample(output, transcript, workbooks);
      return;
    }
    if (mode === '--plan-week') {
      wall = Date.parse('2026-01-15T11:00:00Z');
      const transcript = await planWeekReview({ options, cards, update, message, press, command });
      writeExample(output, transcript, workbooks);
      return;
    }
    if (mode === '--onedrive-retry') {
      const transcript = await oneDriveRetry({ options, forward, update, command, tick, workbooks,
        originalSecond: wall / 1000 - 60 });
      writeExample(output, transcript, workbooks);
      return;
    }
    if (mode === '--legacy-review') {
      const transcript = await legacyReview({ filename: options.filename, cards, command, press, uploads });
      writeExample(output, transcript, workbooks);
      return;
    }
    if (mode === '--report-review') {
      const transcript = await reportReview({ cards, forward, update, press, command, tick, messages,
        originalSecond: wall / 1000 - 60 });
      writeExample(output, transcript, workbooks);
      return;
    }
    await update(forward(1, 'يرجى إرسال تقرير الحضور اليوم الساعة ٥ ونص', wall / 1000 - 60));
    const [taskCardId] = cards.keys();
    const undecidedTask = cards.get(taskCardId).text;
    assert.match(undecidedTask, /الموعد: غير محدد/u);
    const beforeTimeCheck = messages.length;
    await tick('2026-12-13T14:55:00Z');
    assert.equal(messages.length, beforeTimeCheck, 'an unconfirmed 05:30 must not send a reminder');
    wall = Date.parse('2026-12-13T14:56:00Z');
    await press(taskCardId, 'مساءً', 'demo-period');
    const scheduledTask = cards.get(taskCardId).text;
    assert.match(scheduledTask, /الموعد: 2026-12-13 17:30/u);

    wall = Date.parse('2026-12-13T14:58:00Z');
    const reply = forward(2, 'رفعت نصف تقرير الحضور ولسه باقي صفحتين', wall / 1000 - 60);
    await update(reply);
    await update(reply);
    const [, replyCardId] = cards.keys();
    const pendingCard = cards.get(replyCardId);
    const beforeReview = await command(3, '/pending مراجعة');
    assert.match(beforeReview, /الردود بانتظار تأكيد الربط: 1/u);
    await tick('2026-12-13T15:00:00Z');
    const digest = messages.at(-1);
    assert.match(digest, /ردّ مقترح بانتظار التأكيد/u);
    wall = Date.parse('2026-12-13T15:05:00Z');
    await press(replyCardId, 'تأكيد الربط', 'demo-partial');
    const partialTask = cards.get(taskCardId).text;
    assert.match(partialTask, /قيد المتابعة/u);
    assert.match(partialTask, /الموعد: 2026-12-13 17:30/u);
    const afterPartial = await command(4, '/pending');
    assert.match(afterPartial, /قيد المتابعة/u);
    const beforeDeadline = messages.length;
    await tick('2026-12-13T15:30:00Z');
    assert.equal(messages.length, beforeDeadline + 1, 'a confirmed partial delivery still needs its reminder');
    const reminder = messages.at(-1);
    assert.match(reminder, /حان موعد تكليف/u);
    assert.match(reminder, /تقرير الحضور/u);

    wall = Date.parse('2026-12-13T15:32:00Z');
    await update(forward(5, 'رفعت تقرير الحضور كاملًا', wall / 1000 - 60));
    const [, , finalCardId] = cards.keys();
    const beforeFinal = await command(6, '/pending');
    assert.match(beforeFinal, /ردّ مقترح بانتظار التأكيد/u);
    assert.match(beforeFinal, /قيد المتابعة/u);
    wall = Date.parse('2026-12-13T15:33:00Z');
    await press(finalCardId, 'تأكيد الربط', 'demo-final');
    const updatedTask = cards.get(taskCardId).text;
    assert.match(updatedTask, /أبلغ بالإنجاز/u);
    const afterReview = await command(7, '/pending مراجعة');
    const afterOpen = await command(8, '/pending');
    assert.match(afterReview, /لا توجد ردود بانتظار تأكيد الربط/u);
    assert.match(afterOpen, /لا توجد تكليفات مفتوحة/u);
    const beforeFinalCheck = messages.length;
    await tick('2026-12-13T15:34:00Z');
    assert.equal(messages.length, beforeFinalCheck, 'the completed task should not repeat the reminder');
    assert.equal(workbooks.size, 2);

    const transcript = [
      'تجربة CORDNATOR | بيانات تجريبية فقط',
      'هذه نتيجة تشغيل معالجات المشروع محليًا، وليست تشغيلًا في Telegram أو n8n أو OneDrive.',
      'المدرّب والرسائل للتوضيح فقط. جميع الأوقات بتوقيت القدس.',
      '',
      'قبل اختيار فترة الموعد (16:55)',
      'كتب صاحب التكليف «اليوم الساعة ٥ ونص» دون تحديد الفترة. هذه بطاقة التكليف:',
      undecidedTask,
      'فحص 16:55: لم يصدر تذكير؛ «٥ ونص» لم تُحفظ على أنها 05:30.',
      '',
      'بعد اختيار «مساءً» (16:56)',
      scheduledTask,
      '',
      'قبل التأكيد (17:00)',
      'بطاقة ردّ التسليم الجزئي بعد إعادة معالجة حدث التحويل نفسه:',
      pendingCard.text,
      'نتيجة /pending مراجعة:',
      beforeReview,
      'رسالة الملخّص اليومي:',
      digest,
      '',
      'بعد تأكيد التسليم الجزئي (17:05)',
      'أكّد المنسّق ربط الردّ الجزئي. بقي التكليف مفتوحًا وبقي موعده كما هو:',
      partialTask,
      'نتيجة /pending بعد الربط الجزئي:',
      afterPartial,
      'تذكير الموعد (17:30):',
      reminder,
      'التكليف بعد تحويل ردّ التسليم الكامل وقبل تأكيده (17:32):',
      beforeFinal,
      '',
      'بعد تأكيد التسليم الكامل (17:33)',
      'أكّد المنسّق ربط الردّ الكامل. هذه بطاقة التكليف بعدها:',
      updatedTask,
      'نتيجة /pending مراجعة:',
      afterReview,
      'نتيجة /pending:',
      afterOpen,
      '',
      'فحص 17:34: لم يتكرّر التذكير بعد تأكيد إنجاز التكليف.',
      'ملفّا Excel المرفقان يمثّلان حالة الأرشيف والمتابعة بعد التأكيد.',
    ];
    writeExample(output, transcript, workbooks);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const examples = new Map([
  ['--legacy-review', 'مراجعة ردّ قديم وتصحيح ربطه دون تغيير الموعد.'],
  ['--report-review', 'مراجعة تقرير مختوم ناقص صفحات إلى جانب تكليف آخر.'],
  ['--onedrive-retry', 'عرض حالة رفع OneDrive المؤجّل وكيفية استئنافه.'],
  ['--plan-week', 'معاينة تعارض أسبوع خطة Google Sheets واختيار الأسبوع.'],
  ['--kpi-hold', 'استثناء ملاحظة تقييم من المزامنة ثم إلغاء الاستثناء.'],
  ['--deadline-conflict', 'حسم موعدَي تسليم متضاربين من بطاقة التكليف.'],
]);
const usage = 'الاستخدام: npm run demo:local -- [خيار التجربة] <مجلد-جديد>';
const args = process.argv.slice(2);
const mode = examples.has(args[0]) ? args[0] : undefined;
const [target] = mode ? args.slice(1) : args;
if (args.length === 1 && target === '--help') {
  console.log([
    usage,
    'اختر مجلدًا جديدًا. التجارب تعمل دون الاتصال بالخدمات وتستخدم بيانات تجريبية فقط.',
    'بلا خيار: متابعة تكليف من اختيار الموعد إلى تأكيد التسليم.',
    ...Array.from(examples, ([flag, description]) => `${flag}: ${description}`),
  ].join('\n'));
} else if (!target || target.startsWith('--') || args.length !== (mode ? 2 : 1)) {
  console.error(usage + '\nلعرض التجارب المتاحة: npm run demo:local -- --help');
  process.exitCode = 1;
} else {
  const output = resolve(target);
  demo(output, mode).then(
    () => console.log('تم إنشاء تجربة محلية ببيانات تجريبية في: ' + output),
    error => { console.error(error.message); process.exitCode = 1; },
  );
}
