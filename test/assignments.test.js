const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { classify, ensureTask } = require('../src/assignments');

test('Arabic notes, replies and ambiguous forwards stay distinguishable from requests', () => {
  assert.equal(classify('ملاحظة: الاجتماع الساعة ٥'), 'note');
  assert.equal(classify('تم الإرسال'), 'reply');
  assert.equal(classify('ما تم إرسال التقرير'), 'reply');
  assert.equal(classify('أي فترة بدك بالتقرير؟'), 'reply');
  assert.equal(classify('تقرير الحضور'), 'unknown');
  assert.equal(classify('يرجى تحضير كشف الحضور'), 'request');
});

test('courteous Arabic requests are not mistaken for questions about task status', () => {
  for (const text of ['ممكن تبعت التقرير؟', 'فيك ترفعي كشف الحضور؟',
    'بتقدر ترسللنا الملف بكرا؟', 'لو سمحت، ممكن تجهز تقرير الحضور؟']) {
    assert.equal(classify(text), 'request', text);
  }
  for (const text of ['ممكن أعرف إذا وصل التقرير؟', 'لو سمحت ممكن أتأكد إذا وصل التقرير؟',
    'لو سمحت متى موعد التقرير؟', 'ممكن رفعت التقرير؟']) {
    assert.equal(classify(text), 'reply', text);
  }
});

test('an explicit note stays a note after a polite opener', () => {
  for (const text of ['لو سمحت ملاحظة: الرابط للتجربة', 'من فضلك، للعلم فقط: الموعد لم يتغير',
    'يرجى العلم أن الملف نسخة تجريبية', 'الرجاء العلم بأن الرابط للتجربة', 'ملاحظة: الرابط للتجربة']) {
    assert.equal(classify(text), 'note', text);
  }
  for (const text of ['لو سمحت للتوضيح، ابعت تقرير الحضور بكرا', 'لو سمحت أرسل ملاحظة الاجتماع',
    'الرجاء إرسال التقرير للعلم']) assert.equal(classify(text), 'request', text);
  assert.equal(classify('لو سمحت، هل ممكن أعرف إذا وصل التقرير؟'), 'reply');
});

test('polite instructions not to send do not turn into assignments', () => {
  for (const text of ['لو سمحت لا تبعتلي التقرير', 'من فضلك، ما ترفعي الملف هسا',
    'لو سمحت ما في داعي تبعتلي التقرير', 'لو سمحت مش لازم ترسللنا النسخة القديمة',
    'لو سمحت مش ضروري تبعت التقرير', 'من فضلك مو ضروري ترفعيه اليوم',
    'الرجاء مش ضروري تعيدوا إرسال الملف', 'لو سمحت ما بدنا نرفع الملف',
    'لو سمحت مش محتاجين نبعث التقرير', 'من فضلك ما بدنا نرسله الآن', 'يرجى عدم إرسال التقرير', 'الرجاء عدم تسليم النسخة القديمة', 'لا تبعتلي التقرير هسا']) {
    assert.equal(classify(text), 'unknown', text);
  }
  for (const text of ['لو سمحت ابعتلي التقرير بدون المرفق', 'يرجى إرسال التقرير وليس المسودة',
    'لو سمحت لا تتأخر بإرسال التقرير',
    'لو سمحت ما في داعي للصور، ابعت التقرير', 'لو سمحت ابعت التقرير، مش ضروري تبعت الصور',
    'لو سمحت ما بدنا تأخير، ارفع الملف', 'لو سمحت ما بدنا نتأخر في رفع الملف']) {
    assert.equal(classify(text), 'request', text);
  }
  assert.equal(classify('لو سمحت، ما رفعت التقرير بعد'), 'reply');
});

test('explicit cancellation of a task is intake, not a request to do new work', () => {
  for (const text of ['لو سمحت ألغي تكليف تقرير الحضور', 'الرجاء إلغاء طلب إرسال التقرير',
    'يرجى إلغاء التكليف السابق', 'ممكن تلغي هاد التكليف؟', 'من فضلك الغِ المهمة رقم ١']) {
    assert.equal(classify(text), 'unknown', text);
  }
  for (const text of ['لو سمحت ابعتلي إشعار إلغاء التكليف', 'لو سمحت احذف كلمة إلغاء من الملف',
    'يرجى إلغاء الاجتماع']) {
    assert.equal(classify(text), 'request', text);
  }
  assert.equal(classify('هل ألغيت التكليف السابق؟'), 'reply');
});

test('requests to move a saved assignment deadline stay in manual intake', () => {
  for (const text of ['الرجاء تغيير موعد التكليف إلى يوم الخميس', 'لو سمحت عدّل موعد تسليم التقرير',
    'ممكن تأجل موعد التكليف للسبت؟', 'يرجى تأجيل تسليم التقرير لبكرا',
    'من فضلك قدّم موعد المهمة إلى ١٦:٠٠',
    'الرجاء تغيير موعد تسليم المحاضرة إلى بكرا الساعة ٣ مساءً',
    'يرجى تأجيل تسليم الملخص لبكرا الساعة ٣ مساءً',
    'يرجى تقديم موعد تسليم الملخّص']) {
    assert.equal(classify(text), 'unknown', text);
  }
  for (const text of ['يرجى إعادة جدولة الاجتماع', 'يرجى إرسال التقرير الخميس',
    'لو سمحت ابعتلي موعد التكليف', 'يرجى تعديل محتوى التقرير',
    'الرجاء إرسال الملخص بكرا الساعة ٣ مساءً', 'الرجاء تقديم ملخص المحاضرة بكرا الساعة ٣ مساءً']) {
    assert.equal(classify(text), 'request', text);
  }
  assert.equal(classify('هل تغير موعد التكليف؟'), 'reply');
});

test('requests to remove a saved deadline stay in intake rather than becoming new assignments', () => {
  for (const text of [
    'الرجاء إلغاء موعد تسليم المحاضرة', 'لو سمحت الغي موعد تسليم الملخص',
    'الرجاء إلغاء موعد التكليف', 'لو سمحت ممكن تلغي موعد تسليم الملخص؟',
    'الرجاء إزالة موعد تسليم المحاضرة', 'ممكن تشيل موعد تسليم الملف؟',
    'السلام عليكم، يرجى حذف موعد إرسال التقرير',
  ]) assert.equal(classify(text), 'unknown', text);
  for (const text of [
    'الرجاء تسليم المحاضرة بكرا الساعة ٣ مساءً', 'الرجاء تسليم المحاضرة بلا موعد محدد',
    'لو سمحت ابعتلي إشعار إلغاء موعد التكليف', 'الرجاء إزالة مرفق المحاضرة',
  ]) assert.equal(classify(text), 'request', text);
  assert.equal(classify('هل ألغيت موعد التكليف؟'), 'reply');
});

test('the colloquial sent and not-yet-sent replies are distinct from the send request', () => {
  assert.equal(classify('بعثت التقرير'), 'reply');
  assert.equal(classify('ما بعثت التقرير'), 'reply');
  assert.equal(classify('لسا ما بعثت التقرير'), 'reply');
  assert.equal(classify('لسّى ما أرسلت التقرير'), 'reply');
  assert.equal(classify('ابعث التقرير'), 'request');
});

test('a courtesy before explicit completed delivery does not turn it into a request', () => {
  for (const text of ['لو سمحت رفعت التقرير', 'لو سمحت بعثت تقرير الحضور', 'من فضلك أرسلت التقرير',
    'لو سمحت بعثتلك التقرير', 'لو سمحت تم إرسال التقرير', 'لو سمحت رفعت التقرير؟']) {
    assert.equal(classify(text), 'reply', text);
  }
  for (const text of ['لو سمحت أرسل التقرير', 'لو سمحت ارفع التقرير', 'من فضلك ابعت التقرير']) {
    assert.equal(classify(text), 'request', text);
  }
});

test('a polite promise with leading time or still-uploading wording is a reply', () => {
  for (const text of ['لو سمحت بكرا برفع التقرير', 'من فضلك لسه برفع التقرير',
    'لو سمحت الخميس ببعتلك تقرير الحضور', 'لو سمحت أنا بكرا برسل الملف', 'لو سمحت بكرا بسلم الملخص',
    'لو سمحت رح أبعث التقرير', 'ببعتلك التقرير بكرا']) {
    assert.equal(classify(text), 'reply', text);
  }
  for (const text of ['لو سمحت إذا بتقدر ارفع التقرير', 'لو سمحت ممكن ترفع التقرير بكرا',
    'لو سمحت ابعت التقرير بكرا', 'يرجى رفع التقرير الخميس']) {
    assert.equal(classify(text), 'request', text);
  }
});

test('upload requests, confirmations and colloquial negatives are distinct', () => {
  assert.equal(classify('ارفع التقرير'), 'request');
  assert.equal(classify('رَفعت الملف'), 'reply');
  assert.equal(classify('لسّا ما رفعت التقرير'), 'reply');
  assert.equal(classify('ما رفعتش التقرير'), 'reply');
  assert.equal(classify('رفعتش التقرير بعد'), 'reply');
  assert.equal(classify('رفعت التقرير؟'), 'reply');
  assert.equal(classify('ملاحظة: رفعت جودة الشرح'), 'note');
  assert.equal(classify('رفعنا الميزانية'), 'unknown');
});

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY, original_text TEXT, trainer_id TEXT, type TEXT,
      task_id INTEGER, review TEXT
    );
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY, trainer_id TEXT, title TEXT,
      due_at TEXT, status TEXT DEFAULT 'waiting'
    );
  `);
  return db;
}

test('a forwarded Arabic request becomes a titled assignment without a due date', t => {
  const db = setup(t);
  const text = '  يُرجى  إرسال تقرير الحضور  ';
  const type = classify(text);
  assert.equal(type, 'request');
  db.prepare('INSERT INTO messages (id, original_text, trainer_id, type) VALUES (1, ?, ?, ?)')
    .run(text, 'ahmad', type);
  const message = db.prepare('SELECT * FROM messages WHERE id = 1').get();
  const task = ensureTask(db, message);
  assert.equal(task.title, 'تقرير الحضور');
  assert.equal(task.trainer_id, 'ahmad');
  assert.equal(task.status, 'waiting');
  assert.equal(task.due_at, null);
  const archived = db.prepare('SELECT * FROM messages WHERE id = 1').get();
  assert.equal(archived.original_text, text);
  assert.equal(archived.task_id, task.id);
  assert.equal(archived.review, 'recorded');
});

test('classification and trainer review can finish before a request is recorded', t => {
  const db = setup(t);
  const message = { id: 2, original_text: 'تقرير الحضور', type: 'unknown', trainer_id: 'ahmad' };
  assert.equal(ensureTask(db, message), undefined);
  assert.equal(ensureTask(db, { ...message, type: 'note' }), undefined);
  assert.equal(ensureTask(db, { ...message, type: 'request', trainer_id: null }), undefined);
  assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 0);
});

test('reprocessing after the task write restores the archive link and preserves the task', t => {
  const db = setup(t);
  db.exec(`
    INSERT INTO messages (id, original_text, trainer_id, type)
      VALUES (42, 'يرجى إرسال تقرير الحضور', 'ahmad', 'request');
    INSERT INTO tasks (id, trainer_id, title, status, due_at)
      VALUES (42, 'ahmad', 'تقرير الحضور', 'followup', '2026-12-15T07:00:00.000Z');
  `);
  const request = db.prepare('SELECT * FROM messages WHERE id = 42').get();
  const recovered = ensureTask(db, request);
  assert.equal(ensureTask(db, request).id, recovered.id);
  assert.equal(recovered.status, 'followup');
  assert.equal(recovered.due_at, '2026-12-15T07:00:00.000Z');
  assert.equal(db.prepare('SELECT task_id FROM messages WHERE id = 42').get().task_id, 42);
  assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 1);
});
