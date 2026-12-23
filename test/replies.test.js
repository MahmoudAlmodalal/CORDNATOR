'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classify } = require('../src/assignments');
const { openDb, initSchema, pendingOutcomeMigrationKey } = require('../src/db');
const { candidates, prepareReply, confirmReply, replyOutcome } = require('../src/replies');

function fixture(t) {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`
    INSERT INTO trainers (id, name) VALUES ('a', 'أحمد'), ('b', 'سامي');
    INSERT INTO tasks (id, trainer_id, title) VALUES (1, 'a', 'تقرير الحضور');
  `);
  const incoming = (id, text, trainer = 'a', original = null, received = '2026-05-10T08:00:00.000Z') => db.prepare(`
    INSERT INTO messages (id, message_key, trainer_id, type, original_text, original_at, received_at)
    VALUES (?, ?, ?, 'reply', ?, ?, ?) RETURNING *
  `).get(id, `test:${id}`, trainer, text, original, received);
  return { db, incoming };
}

test('a delivered report missing a page or attendance table is still a follow-up', () => {
  for (const text of ['رفعته بس ناقص صفحة', 'رفعتها لكن ناقص صفحتين',
    'رفعت تقرير الحضور، بس ناقص جدول الغياب', 'رفعت التقرير بس ناقص جدول الحضور',
    'رفعته بس ناقص صفحة، وبعدين رح أرفعها',
    'رفعت التقرير بس ناقص جدول الغياب، وبعدها رفعت العرض كامل']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of ['رفعته كامل', 'رفعته بس ناقص صفحة، وبعدها رفعته كامل',
    'رفعت تقرير الحضور، بس ناقص جدول الغياب، وبعدها رفعت تقرير الحضور كامل',
    'أرسلت التقرير كامل، بس ناقصني صفحة من العرض', 'رفعت التقرير، والملف الثاني ناقص صفحة']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
});

test('an explicit appendix or attachment exception does not count as full delivery', () => {
  for (const text of ['تم الرفع باستثناء الملحق', 'رفعته إلا المرفق',
    'تم إرسال التقرير باستثناء الملحق', 'أرسلت تقرير الحضور كامل إلا الملحق',
    'رفعته إلا المرفق، وبعدين رح أرسل المرفق', 'تم الرفع باستثناء الملحق، وبعدها رفعت العرض كامل']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of ['تم الرفع بالكامل', 'رفعته إلا المرفق، وبعدها أرسلت المرفق',
    'تم الرفع باستثناء الملحق، وبعدها أرسلت الملحق',
    'رفعت تقرير الحضور باستثناء الملحق، وبعدها رفعت تقرير الحضور كامل',
    'رفعت التقرير، والملف الثاني دون الملحق']) assert.equal(replyOutcome(text), 'done', text);
});

test('a conventional opening greeting does not hide intent or turn a question into delivery', () => {
  for (const text of [
    'مساء الخير، رفعت التقرير',
    'السلام عليكم ورحمة الله وبركاته. تم إرسال التقرير',
    'صباح الخير\nانرفع التقرير',
    'السلام عليكم، بعثت التقرير، بس مرفق العرض ما وصل',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of [
    'مساء الخير، ما رفعت التقرير',
    'السلام عليكم، هل رفعت التقرير؟',
    'صباح الخير، لو كنت رفعت التقرير بخبرك',
    'مساء الخير، رح أرسل التقرير',
    'مساء الخير، بعثت التقرير، بس المرفق تبعه ناقص',
    'صباح الخير، رابط التقرير ما بيفتح',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  assert.equal(classify('السلام عليكم، ابعتلي التقرير'), 'request');
  for (const text of ['مساء الخير', 'صباح الخير، لو سمحت لا تبعتلي التقرير', 'رسالة صباح الخير فيها مرفق'])
    assert.equal(classify(text), 'unknown', text);
  assert.equal(classify('السلام عليكم، تقييم جودة الشرح للأسبوع ٤: ٨٠٪'), 'note');
  assert.equal(classify('تقييم جودة الشرح للأسبوع ٤: ٨٠٪'), 'note');
});

test('a single matching task remains open until the coordinator confirms the reply', t => {
  const { db, incoming } = fixture(t);
  const reply = prepareReply(db, incoming(2, 'تم الإرسال'));
  assert.equal(reply.review, 'pending');
  assert.equal(reply.task_id, null);
  assert.equal(reply.candidate_id, 1);
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  assert.equal(confirmReply(db, 2, 1).review, 'confirmed');
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(candidates(db, 'a')[0].last_reply_id, 2);
});

test('only confirmed replies determine status and the last reply, even after redelivery', t => {
  const { db, incoming } = fixture(t);
  const task = () => candidates(db, 'a')[0];
  prepareReply(db, incoming(2, 'ما تم إرسال التقرير'));
  confirmReply(db, 2, 1);
  assert.equal(task().status, 'following');
  const completion = incoming(3, 'تم إرسال التقرير على الإيميل');
  prepareReply(db, completion);
  assert.equal(task().last_reply_id, 2);
  prepareReply(db, incoming(4, 'أي فترة بدك بالتقرير؟'));
  confirmReply(db, 4, 1);
  assert.equal(task().status, 'following');
  confirmReply(db, 3, 1);
  assert.equal(task().status, 'done');
  assert.equal(task().last_reply_id, 4);
  assert.equal(prepareReply(db, completion).review, 'confirmed');
  confirmReply(db, 3, 1);
  assert.equal(task().last_reply_id, 4);
});

test('confirming an unpunctuated status question does not close the task', t => {
  const { db, incoming } = fixture(t);
  const questions = ['هل تم إرسال التقرير', 'لو سمحت، ممكن أتأكد إذا رفعت التقرير', 'متى أرسلت التقرير'];
  for (const [index, text] of questions.entries()) {
    const id = index + 2;
    const proposed = prepareReply(db, incoming(id, text));
    assert.equal(proposed.outcome, 'followup', text);
    assert.equal(confirmReply(db, id, 1).outcome, 'followup', text);
    assert.equal(candidates(db, 'a')[0].status, 'following', text);
  }
  const completion = incoming(5, 'تم إرسال التقرير');
  assert.equal(prepareReply(db, completion).outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(confirmReply(db, 5, 1).outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('a manually linked conditional statement is still not a completion', t => {
  const { db, incoming } = fixture(t);
  for (const [i, text] of ['في حال سلّمت التقرير بخبرك', 'لو كنت قد بعثت التقرير خبرني'].entries()) {
    const reply = incoming(i + 2, text);
    assert.equal(prepareReply(db, reply).outcome, 'followup');
    assert.equal(confirmReply(db, reply.id, 1).outcome, 'followup');
    assert.equal(candidates(db, 'a')[0].status, 'following');
  }
  assert.equal(classify('لو كنت بحاجة للملف خبرني'), 'unknown');
});

test('uncertain Arabic completion reports stay in follow-up even after the coordinator links them', t => {
  const { db, incoming } = fixture(t);
  db.exec("UPDATE tasks SET due_at='2026-05-10T09:00:00.000Z' WHERE id=1");
  const uncertain = ['يمكن رفعت التقرير', 'ممكن تكون أرسلت التقرير', 'أظنّ أنّني سلّمت التقرير',
    'على الأغلب تم رفع التقرير', 'تمام، بعتقد إني بعثت التقرير', 'غالبًا رفعت التقرير',
    'كنت مفكّر إنّي رفعت التقرير', 'لو سمحت، أنا كنت مفكّرة إنّي سلّمت التقرير',
    'حسبت إنه تم إرسال التقرير', 'ظننت أنني قد أرسلت التقرير'];
  for (const [index, text] of uncertain.entries()) {
    assert.equal(classify(text), 'reply', text);
    const reply = prepareReply(db, incoming(index + 2, text));
    assert.equal(reply.candidate_id, 1, text);
    assert.equal(reply.outcome, 'followup', text);
    assert.equal(confirmReply(db, reply.id, 1).outcome, 'followup', text);
    assert.equal(candidates(db, 'a')[0].status, 'following', text);
    assert.equal(candidates(db, 'a')[0].due_at, '2026-05-10T09:00:00.000Z');
    assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=?').get(reply.id).original_text, text);
  }
  assert.equal(classify('ممكن تبعت التقرير'), 'request');
  assert.equal(classify('يمكن بكرا اجتماع الفريق'), 'unknown');
  assert.equal(classify('كنت مفكّر الاجتماع بكرا'), 'unknown');
  const separate = prepareReply(db, incoming(19, 'حسبت الدرجات، رفعت التقرير'));
  assert.equal(separate.outcome, 'done', 'counting grades is not uncertainty about a later, positive delivery statement');
  const definite = prepareReply(db, incoming(20, 'رفعت التقرير، ويمكن تحتاج نسخة ثانية'));
  assert.equal(definite.outcome, 'done', 'uncertainty about a later detail is not uncertainty about reporting completion');
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(confirmReply(db, definite.id, 1).outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('future Arabic delivery promises are replies but never close a linked task', t => {
  const { db, incoming } = fixture(t);
  const promised = ['رح أبعته بكرا', 'أنا راح أرفع التقرير اليوم', 'سأرسل التقرير مساءً',
    'إن شاء الله، سوف أُسلّم التقرير اليوم', 'حاضر، رح أرفع التقرير بكرا، رفعت الفيديو اليوم'];
  for (const [index, text] of promised.entries()) {
    const id = index + 2;
    assert.equal(classify(text), 'reply', text);
    const reply = prepareReply(db, incoming(id, text));
    assert.equal(reply.candidate_id, 1, text);
    assert.equal(reply.outcome, 'followup', text);
    assert.equal(confirmReply(db, id, 1).outcome, 'followup', text);
    assert.equal(candidates(db, 'a')[0].status, 'following', text);
  }
  assert.equal(classify('راح الملف من المجلد'), 'unknown');
  assert.equal(classify('ممكن تبعت التقرير بكرا'), 'request');
  const done = 'رفعت التقرير، ورح أبعت الرابط بكرا';
  assert.equal(classify(done), 'reply');
  assert.equal(prepareReply(db, incoming(8, done)).outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(confirmReply(db, 8, 1).outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('Arabic delivery with an attached object pronoun still needs an affirmative reply and confirmation', t => {
  const { db, incoming } = fixture(t);
  const followups = ['لسّا ما بعثته', 'إذا رفعته بخبرك', 'يمكن سلّمتها', 'أرسلته؟'];
  for (const [i, text] of followups.entries()) {
    assert.equal(classify(text), 'reply', text);
    const reply = prepareReply(db, incoming(i + 2, text));
    assert.equal(reply.outcome, 'followup', text);
    assert.equal(confirmReply(db, reply.id, 1).outcome, 'followup');
    assert.equal(candidates(db, 'a')[0].status, 'following');
  }
  for (const [i, text] of ['بعثته', 'رفعتها على المجلد', 'أرسلته لكم، شكرًا'].entries()) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(prepareReply(db, incoming(i + 6, text)).outcome, 'done', text);
    assert.equal(candidates(db, 'a')[0].status, 'following');
  }
  assert.equal(confirmReply(db, 6, 1).outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(classify('ابعتلي التقرير'), 'request');
});

test('upload or delivery in progress is a follow-up, not a completed delivery', t => {
  const { db, incoming } = fixture(t);
  const progress = ['جارٍ إرسال التقرير', 'جاري رفع التقرير', 'قيد الإرسال', 'عم برفعه',
    'حاضر، أنا عم أبعته', 'جاري إرسال التقرير النهائي؛ رفعت النسخة الأولية'];
  for (const [i, text] of progress.entries()) {
    assert.equal(classify(text), 'reply', text);
    const reply = prepareReply(db, incoming(i + 2, text));
    assert.equal(reply.candidate_id, 1, text);
    assert.equal(reply.outcome, 'followup', text);
    assert.equal(confirmReply(db, reply.id, 1).outcome, 'followup', text);
    assert.equal(candidates(db, 'a')[0].status, 'following', text);
  }
  assert.equal(classify('جاري العمل على جدول جديد'), 'unknown');
  assert.equal(classify('عم براجع الجدول'), 'unknown');
  assert.equal(classify('ممكن ترفع التقرير؟'), 'request');
  const done = prepareReply(db, incoming(8, 'رفعت التقرير، وجاري رفع الفيديو'));
  assert.equal(done.outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'following');
  confirmReply(db, done.id, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('delivery in progress still counts as a follow-up when the item is an attached pronoun', () => {
  for (const text of [
    'جاري رفعها', 'حاضر، جارٍ إرساله', 'قيد تسليمهم', 'قيد تسليمهما', 'جاري إرسالهن',
    'رفعت مسودة التقرير، والنسخة النهائية من التقرير جاري رفعها',
    'رفعت أول صفحتين من تقرير الحضور وباقي تقرير الحضور قيد إرساله',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of ['جاري رفعهادف', 'قيد تسليمات الأسبوع', 'جاري العمل على التقرير', 'قيد الإرسالها']) {
    assert.equal(classify(text), 'unknown', text);
  }
  for (const text of [
    'رفعت التقرير، والفيديو جاري رفعه',
    'رفعت مسودة التقرير، والنسخة النهائية من الفيديو جاري رفعها',
    'رفعتها كاملة',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
});

test('a partial delivery is not complete when its own remainder or final version is still due', () => {
  for (const text of [
    'رفعت النصف الأول من التقرير، والباقي بكرا',
    'رفعت أول صفحتين من التقرير والباقي بعد الاجتماع',
    'تم رفع أول ٣ صفحات من التقرير، والمتبقي غدًا',
    'رفعت مسودة التقرير، والنسخة النهائية بكرا',
    'بعثت النسخة الأولية والنسخة النهائية رح أرفعها بكرا',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت التقرير كامل، وبكرا برفع العرض',
    'تم رفع نسخة كاملة من التقرير',
    'رفعت مسودة التقرير',
    'رفعت مسودة التقرير، والنسخة النهائية للفيديو بكرا',
    'رفعت مسودة التقرير، والنسخة النهائية رفعتها كمان',
    'رفعت النصف الأول من التقرير والباقي رفعته من قبل',
    'رفعت النصف الأول من التقرير، والباقي بعد الاجتماع رفعته',
    'رفعت أول صفحتين من التقرير والباقي موجود على المجلد',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
});

test('a repeated deliverable name ties the unfinished remainder or final version to the same delivery', () => {
  for (const text of [
    'رفعت مسودة التقرير، والنسخة النهائية من التقرير بكرا',
    'رفعت مسودة تقرير الحُضور والنسخة النهائية من تقرير   الحضور غدًا',
    'أرسلت نسخة أولية من تقرير الحضور، النسخة النهائية من تقرير الحضور عم برفعها',
    'رفعت أول صفحتين من التقرير وباقي التقرير بعد الاجتماع',
    'رفعت النصف الأول من تقرير الحضور، وباقي تقرير الحضور رح أرفعه بكرا',
    'تم رفع أول ٣ صفحات من التقرير، والمتبقي من التقرير غدًا',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت مسودة التقرير، والنسخة النهائية من الفيديو بكرا',
    'رفعت النصف الأول من التقرير، وباقي العرض بكرا',
    'رفعت مسودة تقرير الحضور، والنسخة النهائية من تقرير الحضور الشهري بكرا',
    'رفعت أول صفحتين من التقرير، وباقي التقريرات بكرا',
    'رفعت أول صفحتين من التقرير وباقي التقرير بعد الاجتماع رفعته',
    'رفعت مسودة التقرير، والنسخة النهائية من التقرير رفعتها كمان',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
});

test('a report or file explicitly missing pages is a follow-up', () => {
  for (const text of [
    'رفعت كل التقرير عدا الصفحة الأخيرة',
    'رفعت التقرير إلا صفحتين',
    'رفعت التقرير كامل إلا صفحة وحدة',
    'تم رفع تقرير الحضور باستثناء صفحة رقم ٣.',
    'الملف انبعت إلا ٣ صفحات',
    'أرسلت الملف إلا صفحة واحدة، شكرًا!',
  ]) assert.equal(replyOutcome(text), 'followup', text);

  for (const text of [
    'رفعت كل التقرير',
    'رفعت التقرير، عدا موضوع العرض',
    'أرسلت التقرير إلا صفحتين، وبعدها رفعت التقرير كامل',
    'رفعت التقرير وفيه صفحتين بس',
    'أرسلت النسخة النهائية من التقرير',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('direct missing-page reports apply only to the delivered document', () => {
  for (const text of [
    'رفعت التقرير، بس ناقص صفحتين',
    'رفعت التقرير، لكنه ناقص صفحة',
    'تم رفع التقرير ولكن ينقصه صفحتان',
    'رفعت التقرير ناقص صفحة واحدة',
    'تقرير الحضور انرفع، لكنه ناقص ٣ صفحات',
    'بعثت الملف، بس ناقص صفحة رقم ٥، شكرًا!',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت التقرير، بس العرض ناقص صفحتين',
    'رفعت التقرير، بعدها راجعت الملف وهو ناقص صفحتين',
    'رفعت التقرير، بس ناقص ٠ صفحات',
    'رفعت التقرير ناقص صفحة، وبعدها رفعته كامل',
    'رفعت التقرير، بس ناقص توقيع العرض',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('an explicitly required signature missing from the delivery keeps it open', () => {
  for (const text of [
    'رفعت التقرير بس التوقيع المطلوب ناقص',
    'رفعت التقرير بدون التوقيع المطلوب',
    'رفعت تقرير الحضور ناقص التوقيع المطلوب',
    'التقرير انرفع، بس التوقيع المطلوب مفقود، شكرًا!',
    'رفعت التقرير والتوقيع المطلوب لسه ما انضاف',
    'رفعت التقرير بدون التوقيع المطلوب، وبعدها رح أبعث التقرير الموقّع',
    'رفعت التقرير بدون التوقيع المطلوب، وبعدها بعثت الملف الموقّع',
    'رفعت التقرير بدون التوقيع المطلوب، وبعدها بعثت التقرير كامل',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت التقرير، بس ناقص توقيع العرض', 'بعثت التقرير الموقّع', 'تم إرسال التقرير بالتوقيع المطلوب',
    'رفعت التقرير والتوقيع المطلوب موجود',
    'رفعت التقرير بدون التوقيع المطلوب، وبعدها بعثت التقرير الموقّع',
    'رفعت التقرير بدون التوقيع المطلوب، وبعدها بعثت التقرير بالتوقيع المطلوب',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('a required seal is tracked separately from a signature on the same report', () => {
  for (const text of [
    'رفعت التقرير بدون الختم المطلوب',
    'رفعت تقرير الحضور بس الختم المطلوب ناقص',
    'التقرير انرفع، لكن الختم المطلوب مفقود',
    'رفعت التقرير بدون الختم المطلوب، وبعدها بعثت التقرير الموقّع',
    'رفعت التقرير بدون التوقيع المطلوب، وبعدها بعثت التقرير المختوم',
    'رفعت التقرير بدون الختم المطلوب، وبعدها بعثت الملف المختوم',
    'رفعت التقرير بدون الختم المطلوب، وبعدها رح أبعث التقرير المختوم',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت التقرير، بس ختم العرض المطلوب ناقص',
    'بعثت التقرير المختوم',
    'رفعت التقرير بدون الختم المطلوب، وبعدها بعثت التقرير المختوم',
    'رفعت التقرير بدون الختم المطلوب، وبعدها بعثت التقرير بالختم المطلوب',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('a delivery missing both required marks needs a resend with both on the same document', () => {
  for (const text of [
    'رفعت التقرير بدون التوقيع والختم المطلوبين',
    'رفعت التقرير بدون التوقيع المطلوب والختم المطلوب',
    'بعثت الملف بدون الختم والتوقيع المطلوبين',
    'رفعت التقرير بدون الختم والتوقيع المطلوبين، وبعدها بعثت التقرير الموقّع',
    'رفعت التقرير بدون التوقيع والختم المطلوبين، وبعدها بعثت التقرير المختوم',
    'رفعت التقرير بدون التوقيع والختم المطلوبين، وبعدها بعثت الملف الموقّع والمختوم',
    'رفعت التقرير بدون التوقيع والختم المطلوبين، وبعدها بعثت التقرير كامل',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت التقرير بدون التوقيع والختم المطلوبين، وبعدها بعثت التقرير الموقّع والمختوم',
    'رفعت التقرير بدون الختم المطلوب والتوقيع المطلوب، وبعدها بعثت التقرير المختوم والموقّع',
    'رفعت التقرير بدون الختم المطلوب، وبعدها بعثت التقرير الموقّع والمختوم',
    'رفعت التقرير، بس توقيع العرض وختمه ناقصين',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('explicitly missing required supervisor approval keeps the delivered report open', () => {
  for (const text of [
    'رفعت التقرير بس موافقة المشرف المطلوبة ناقصة',
    'رفعت التقرير بدون موافقة المشرف المطلوبة',
    'رفعت تقرير الحضور ناقص موافقة المشرف المطلوبة',
    'التقرير انرفع، لكن موافقة المشرف المطلوبة غير موجودة، شكرًا!',
    'رفعت التقرير بس موافقة المشرف المطلوبة لسه ما وصلت',
    'رفعت التقرير بدون موافقة المشرف المطلوبة، وبعدها رح أبعث التقرير المعتمد من المشرف',
    'رفعت التقرير بدون موافقة المشرف المطلوبة، وبعدها بعثت الملف المعتمد من المشرف',
    'رفعت التقرير بدون موافقة المشرف المطلوبة، وبعدها بعثت التقرير الموقّع والمختوم',
    'رفعت التقرير بدون موافقة المشرف المطلوبة، وبعدها بعثت التقرير المعتمد من المدير',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت التقرير بس موافقة المشرف على العرض ناقصة',
    'رفعت التقرير بس موافقة المشرف المطلوبة موجودة',
    'بعثت التقرير المعتمد من المشرف',
    'رفعت التقرير بدون موافقة المشرف المطلوبة، وبعدها بعثت التقرير المعتمد من المشرف',
    'رفعت التقرير بدون موافقة المشرف المطلوبة، وبعدها بعثت التقرير بموافقة المشرف المطلوبة',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('explicitly pending supervisor approval does not certify the report or a future resend', () => {
  for (const text of [
    'رفعت التقرير وموافقة المشرف المطلوبة قيد المراجعة',
    'رفعت التقرير، بس موافقة المشرف المطلوبة قيد الانتظار',
    'رفعت التقرير بس ناطر موافقة المشرف المطلوبة',
    'التقرير انرفع، لكن بانتظار موافقة المشرف المطلوبة',
    'رفعت تقرير الحضور، بس مستني موافقة المشرف المطلوبة، شكرًا!',
    'رفعت التقرير بس ناطر موافقة المشرف المطلوبة، وبعدها رح أبعث التقرير المعتمد من المشرف',
    'رفعت التقرير وموافقة المشرف المطلوبة قيد المراجعة، وبعدها بعثت الملف المعتمد من المشرف',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت التقرير وموافقة المشرف على العرض قيد المراجعة',
    'رفعت التقرير وموافقة المشرف المطلوبة محفوظة',
    'رفعت التقرير، بس بانتظار اعتماد المشرف على العرض',
    'رفعت التقرير وموافقة المشرف المطلوبة قيد المراجعة، وبعدها بعثت التقرير المعتمد من المشرف',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('a missing attachment of the delivered report keeps it open, unlike an unrelated attachment', () => {
  for (const text of [
    'رفعت التقرير، بس المرفق تبعه ناقص',
    'رفعت التقرير بدون مرفقه',
    'رفعت التقرير، والمرفق مفقود',
    'انرفع تقرير الحضور، بس المرفق تبعه ناقص',
    'بعثت الملف بدون المرفق، شكرًا!',
    'رفعت التقرير كامل بس بدون المرفق',
    'رفعت التقرير كاملاً إلا المرفق',
    'انرفع التقرير كامل باستثناء المرفق',
    'بعثت تقرير الحضور كامل، ولكن مرفقه مفقود، شكرًا!',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت التقرير، بس مرفق العرض ناقص',
    'رفعت التقرير، والمرفق مفقود، وبعدين أرسلت التقرير كامل',
    'رفعت التقرير، والمرفق جاهز',
    'رفعت التقرير كامل بس بدون مرفق العرض',
    'رفعت التقرير كامل إلا المرفق، وبعدين بعثته كامل',
    'رفعت التقرير كامل مرفق معه كل الملفات',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('a missing attachment clause scopes negation only to a clearly different artifact', () => {
  for (const text of [
    'بعثت التقرير، بس مرفق العرض ما وصل',
    'رفعت العرض ومرفق التقرير ما انبعتش',
    'رفعت التقرير؛ لكن مرفق الفيديو الثاني لم يصل للمستلمين.',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of [
    'رفعت التقرير، مرفق التقرير ما وصل',
    'رفعت التقرير، المرفق تبعه ما وصلش',
    'رفعت الفيديو الأول، بس مرفق الفيديو الثاني ما وصل',
    'رفعت تقرير الحضور، بس مرفق العرض ما وصل',
    'ما رفعت التقرير، بس مرفق العرض ما وصل',
    'بعثت التقرير، بس مرفق العرض ما وصل ومرفق التقرير ما وصل',
    'بعثت التقرير، بس مرفق العرض ما وصل؟',
  ]) assert.equal(replyOutcome(text), 'followup', text);
});

test('only an explicit resend of the same missing attachment completes the delivery report', () => {
  for (const text of [
    'بعثت التقرير، بس المرفق ما وصل، وبعدين أعدت إرسال المرفق',
    'رفعت التقرير، بس المرفق ما وصل، وبعدين أرسلت التقرير كامل',
    'تم إرسال التقرير، لكن مرفق التقرير لم يصل؛ ثم أعدت إرسال مرفق التقرير.',
    'تقرير الحضور انرفع، بس مرفقه ما وصلش، بعدها بعثت مرفق تقرير الحضور',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of [
    'بعثت التقرير، بس المرفق ما وصل، وبعدين أعدت إرسال مرفق العرض',
    'بعثت التقرير، بس المرفق ما وصل، وبعدين رح أبعث المرفق',
    'بعثت التقرير، بس المرفق ما وصل، وبعدين أعدت إرسال المرفق؟',
    'بعثت التقرير، بس المرفق ما وصل، وإذا أعدت إرسال المرفق بخبرك',
    'بعثت التقرير، بس المرفق ما وصل، وبعدين أعدت إرسال المرفق بس ما وصل',
    'بعثت التقرير، بس المرفق ما وصل، وبعدين أعدت إرسال المرفق، لكن الرابط ما بيفتح',
    'ما بعثت التقرير، بس المرفق ما وصل، وبعدين أعدت إرسال المرفق',
    'بعثت جزء من التقرير، بس المرفق ما وصل، وبعدين أعدت إرسال المرفق',
  ]) assert.equal(replyOutcome(text), 'followup', text);
});

test('a standalone formal half-delivery reports progress, not full delivery', () => {
  for (const text of [
    'رفعت نصف التقرير.',
    'أرسلت نصف تقرير الحضور',
    'أرسلت النصف الأول من التقرير',
    'سلّمت النصف الأول من العرض فقط',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت نص التقرير كامل',
    'أرسلت التقرير بعد نصف ساعة',
    'أرسلت التقرير كامل',
    'رفعت نصف التقرير، وباقي التقرير رفعته قبل الاجتماع',
    'رفعت النصف الأول من التقرير والباقي رفعته من قبل',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('formal half-deliveries of lectures and summaries stay open', () => {
  for (const text of [
    'أرسلت نصف المحاضرة',
    'رفعت النصف الأول من المحاضرة',
    'رفعت نصف ملف التلاخيص',
    'أرسلت النصف الأول من الملخص، شكرًا',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'أرسلت المحاضرة بعد نصف ساعة',
    'أرسلت نصف المحاضرة، وباقي المحاضرة رفعته قبل الاجتماع',
    'أرسلت ملف التلاخيص كامل',
    'رفعت نص الملخص كامل',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('a final courtesy does not turn a half-delivery into a completed report', () => {
  for (const text of [
    'أرسلت نصف التقرير، شكرًا!',
    'أرسلت نصف التقرير\nشكرًا!',
    'رفعت نصف تقرير الحضور\r\nيعطيك العافية',
    'أرسلت النصف الأول من العرض بارك الله فيك',
    'رفعت نصف تقرير الحضور. يعطيك العافية',
    'أرسلت النصف الأول من العرض فقط؛ بارك الله فيك.',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'أرسلت التقرير كامل، شكرًا',
    'أرسلت التقرير كامل\nشكرًا',
    'أرسلت نصف التقرير\nشكرًا\nوأرسلت باقي التقرير',
    'رفعت نص التقرير كامل، يعطيك العافية',
    'رفعت التقرير بعد نصف ساعة، بارك الله فيك',
    'رفعت نصف التقرير، وباقي التقرير رفعته قبل الاجتماع. شكرًا',
    'أرسلت نصف التقرير، شكرًا، وبعدها أرسلت التقرير كامل',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('colloquial and formal half deliveries keep only the same unfinished report open', () => {
  for (const text of [
    'رفعت نص التقرير، والباقي بكرا',
    'رفعت نصف التقرير والباقي بعد الاجتماع',
    'رفعت نصّ تقرير الحضور وباقي تقرير الحضور بكرا',
    'أرسلت نصف تقرير الحضور، والمتبقي من تقرير الحضور جاري رفعه',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت نص التقرير',
    'رفعت نص التقرير كامل، وباقي المرفقات بكرا',
    'رفعت نص التقرير، وباقي العرض بكرا',
    'رفعت نص تقرير الحضور، وباقي تقرير الحضور الشهري بكرا',
    'رفعت نص التقرير والباقي رفعته قبل الاجتماع',
    'رفعت نصف التقرير، وباقي التقرير رفعته قبل الاجتماع',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
});

test('a contrast before the same unfinished report does not turn partial delivery into completion', () => {
  for (const text of [
    'رفعت مسودة التقرير بس النسخة النهائية بكرا',
    'رفعت مسودة التقرير، بس النسخة النهائية من التقرير بكرا',
    'رفعت مسودة تقرير الحضور لكن النسخة النهائية من تقرير الحضور غدًا',
    'رفعت نص تقرير الحضور ولكن باقي تقرير الحضور بعد الاجتماع',
    'رفعت النصف الأول من التقرير ولكن الباقي جاري رفعه',
    'رفعت أول صفحتين من التقرير، لكن المتبقي من التقرير رح أرفعه بكرا',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت بس المسودة',
    'رفعت مسودة التقرير، لكن النسخة النهائية من الفيديو بكرا',
    'رفعت التقرير كامل بس باقي العرض بكرا',
    'رفعت نص التقرير بس الباقي بعد الاجتماع رفعته',
    'رفعت مسودة التقرير بسّ النسخة النهائية من التقرير الكامل بكرا',
    'رفعت مسودة التقرير لكن جدول التدريب مكتوب بشكل مختلف',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
});

test('a named future day for the same report is not a completed delivery', () => {
  for (const text of [
    'رفعت نص التقرير والباقي الجمعة',
    'رفعت مسودة تقرير الحضور لكن النسخة النهائية من تقرير الحضور يوم الأحد',
    'رفعت نصف التقرير، والباقي اليوم بعد الظهر',
    'رفعت مسودة التقرير، والنسخة النهائية الأسبوع الجاي',
    'رفعت نصف تقرير الحضور، وباقي تقرير الحضور الأربعاء القادم الساعة ١٧',
    'رفعت مسودة التقرير والنسخة النهائية يوم الاربعاء صباحا',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت نص التقرير والباقي الجمعة الماضية',
    'رفعت نص التقرير والباقي الجمعة الماضية رفعته',
    'رفعت نصف التقرير والباقي اليوم بعد الظهر رفعته',
    'رفعت التقرير كامل وباقي العرض يوم الجمعة',
    'رفعت مسودة التقرير لكن النسخة النهائية من الفيديو يوم الأحد',
    'رفعت نصف التقرير والباقي يوم الحضور',
    'رفعت نصف التقرير والباقي الأحدية',
    'رفعت مسودة التقرير، والنسخة النهائية الأسبوع الماضي',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
});

test('only a valid written time or date for the same remainder keeps a partial reply open', () => {
  for (const text of [
    'رفعت نص التقرير والباقي الخميس ١٧:٣٠',
    'رفعت أول صفحتين من التقرير والباقي 17 : 30',
    'رفعت نصف التقرير والباقي ۱۷:۳۰',
    'رفعت مسودة التقرير لكن النسخة النهائية من التقرير يوم ٢٠٢٦-١٢-٢٠',
    'رفعت نص التقرير والباقي بتاريخ ٢٩/٢/٢٠٢٨ الساعة ١٧',
    'رفعت نص التقرير والباقي 2026-12-20 17:30',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت نص التقرير والباقي يوم ٢٠٢٦-٠٢-٣٠',
    'رفعت نصف التقرير والباقي بتاريخ ٢٩/٢/٢٠٢٧',
    'رفعت نصف التقرير والباقي ٢٠٢٦-١٢-٢٠-٣',
    'رفعت نصف التقرير والباقي الخميس الساعة ١٧:٩٠',
    'رفعت نصف التقرير والباقي ٢٤:٠٠',
    'رفعت نصف التقرير والباقي ١٧:٣',
    'رفعت نصف التقرير والباقي الساعة ٩٩',
    'رفعت التقرير كامل وباقي العرض الأحد 17:30',
    'رفعت نص التقرير والباقي ٢٠ صفحة',
    'رفعت النص والباقي ٥٠٪',
    'رفعت نصف التقرير والباقي ١٧:٣٠ رفعته',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
});

test('a linked denial of upload keeps only the same unfinished delivery open', () => {
  for (const text of [
    'رفعت مسودة التقرير، ولم أرفع النسخة النهائية',
    'رفعت مسودة تقرير الحضور وما رفعت النسخة النهائية من تقرير الحضور',
    'رفعت نصف التقرير، ولم أرفع باقي التقرير بعد',
    'رفعت نص تقرير الحضور، وما رفعت المتبقي من تقرير الحضور',
    'رفعت مسودة التقرير، والنسخة النهائية من التقرير وما رفعتها',
    'رفعت مسودة التقرير، وما رفعت النسخة النهائية، بس رفعت الفيديو',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت مسودة التقرير، ولم أرفع النسخة النهائية من الفيديو',
    'رفعت نصف التقرير، وما رفعت باقي العرض',
    'رفعت مسودة تقرير الحضور، وما رفعت النسخة النهائية من تقرير الحضور الشهري',
    'رفعت التقرير كاملًا ولم أرفع العرض',
    'رفعت مسودة التقرير، ولم أرفع النسخة النهائية، بس رفعتها بعد الاجتماع',
    'رفعت نصف التقرير، وما رفعت باقي التقرير، وبعدين رفعت باقي التقرير كاملًا',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
});

test('a stated untimed remainder after a partial delivery keeps the same report open', () => {
  for (const text of [
    'رفعت أول صفحتين من التقرير ولسه باقي صفحتين',
    'رفعت الجزء الأول من التقرير وباقي منه جزء',
    'رفعت أول صفحتين من التقرير، وباقي ٣ صفحات.',
    'ورفعت أول صفحتين من التقرير ولسا باقي صفحة',
  ]) {
    assert.equal(classify(text), 'reply');
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت التقرير من صفحتين',
    'رفعت التقرير كامل ولسه باقي صفحتين من العرض',
    'رفعت أول صفحتين من التقرير وباقي صفحتين من العرض',
    'رفعت أول صفحتين من التقرير ولسه باقي صفحتين، وبعدين رفعت باقي التقرير كاملًا',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('a named untimed remainder applies only to the exact same report', () => {
  for (const text of [
    'رفعت أول صفحتين من التقرير ولسه باقي صفحتين من التقرير',
    'رفعت الجزء الأول من تقرير الحضور وباقي جزء من تقرير الحضور',
  ]) {
    assert.equal(classify(text), 'reply');
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت أول صفحتين من التقرير وباقي صفحتين من العرض',
    'رفعت الجزء الأول من تقرير الحضور وباقي جزء من تقرير الحضور الشهري',
    'رفعت أول صفحتين من التقرير وباقي صفحتين من التقرير، ورفعت بقية التقرير بعدها',
    'رفعت التقرير كامل وباقي صفحتين من العرض',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('a named outstanding amount disambiguates colloquial half from report text', () => {
  for (const text of [
    'رفعت نص تقرير الحضور ولسه باقي صفحتين من تقرير الحضور',
    'رفعت نصف تقرير الحضور وباقي جزء من تقرير الحضور',
  ]) {
    assert.equal(classify(text), 'reply');
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت نص تقرير الحضور',
    'رفعت نص تقرير الحضور ولسه باقي صفحتين',
    'رفعت نص تقرير الحضور وباقي صفحتين من العرض',
    'رفعت نص تقرير الحضور وباقي صفحتين من تقرير الحضور الشهري',
    'رفعت نص تقرير الحضور وباقي صفحتين من تقرير الحضور، وبعدين رفعت النسخة الكاملة',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('an explicit half of a report can leave an unnamed remainder without implying delivery', () => {
  for (const text of [
    'رفعت نصف التقرير ولسه باقي صفحتين',
    'رفعت نصف تقرير الحضور وباقي منه جزء',
  ]) {
    assert.equal(classify(text), 'reply');
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'رفعت نص التقرير ولسه باقي صفحتين',
    'رفعت نصف التقرير وباقي صفحتين من العرض',
    'رفعت نصف التقرير وباقي صفحتين، وبعدين رفعت التقرير كامل',
  ]) assert.equal(replyOutcome(text), 'done', text);
});

test('a leading joined negative delivery is a reply, never proof of delivery', () => {
  for (const text of [
    'وما بعثته', 'فما رفعت التقرير', 'حاضر، وما سلّمتها', 'ولم أرفع التقرير',
    'تمام، ولم أرسل تقرير الحضور', 'ولن أرفع التقرير اليوم', 'ولم أرسلها',
    'وما رفعت التقرير، بس رفعت الفيديو',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  assert.equal(classify('وما براجع الجدول'), 'unknown');
  assert.equal(classify('ولم أرفعيات التقرير'), 'unknown');
  assert.equal(classify('أرسل التقرير اليوم'), 'request');
  assert.equal(classify('ممكن تبعثلي التقرير اليوم'), 'request');
  assert.equal(replyOutcome('رفعت التقرير ولم أرفع العرض'), 'done');
  assert.equal(replyOutcome('أرسلت التقرير وما رفعت الفيديو'), 'done');
});

test('joined conditional statements and delivery promises are follow-ups, not receipts', () => {
  for (const text of [
    'وإذا رفعت التقرير بخبرك', 'تمام، فإذا كنت رفعت التقرير خبرني',
    'حاضر، و لو كنت قد بعثته بخبرك', 'وفي حال كان قد تم إرسال التقرير خبرني',
    'ورح أرفع التقرير بكرا', 'فراح أبعثه بكرا', 'إن شاء الله، و سأرسل التقرير اليوم',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  assert.equal(classify('ممكن تبعت التقرير اليوم؟'), 'request');
  assert.equal(classify('وفريقنا جاهز'), 'unknown');
  assert.equal(replyOutcome('رفعت التقرير وإذا احتجت الفيديو خبرني'), 'done');
  assert.equal(replyOutcome('رفعت التقرير ورح أرفع العرض بكرا'), 'done');
});

test('a joined affirmative delivery is recognized without treating a question or partial upload as done', () => {
  for (const text of ['وبعثته', 'ورفعت تقرير الحضور', 'فأرسلت الملف', 'وتم تسليم التقرير', 'و رفعت التقرير']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of ['وبعثته؟', 'وما بعثته', 'وإذا بعثته خبرتك', 'ورفعت مسودة التقرير، والنسخة النهائية بكرا']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of ['وفريقنا جاهز', 'ورفعتان مختلفتان', 'ورفعتش التقرير', 'ورفعت٢ التقرير']) {
    assert.equal(classify(text), 'unknown', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  assert.equal(classify('أرسل التقرير اليوم'), 'request');
});

test('emphasis within a leading condition does not affirm delivery', () => {
  for (const text of [
    'إذا فعلاً رفعت التقرير بخبرك', 'لو كنت فعلاً رفعت التقرير بخبرك',
    'وإذا فعلًا بعثته بخبرك', 'في حال كنت قد فعلا بعثته خبرني',
    'لو فعلا قد تم إرسال التقرير خبرني',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  assert.equal(classify('إذا فعلاً بدك نسخة ثانية بخبرك'), 'unknown');
  assert.equal(replyOutcome('فعلاً رفعت التقرير'), 'done');
  assert.equal(replyOutcome('رفعت التقرير، إذا فعلاً بدك نسخة ثانية بخبرك'), 'done');
});

test('joined uncertainty and uploads still in progress are follow-up replies', () => {
  for (const text of [
    'ويمكن رفعت التقرير', 'وكنت مفكّر إنّي رفعت التقرير',
    'تمام، وفكّرت إني بعثته', 'فبعتقد تم إرسال التقرير',
    'وجاري رفع التقرير', 'وقيد إرساله', 'حاضر، وعم برفعه',
    'وجاري رفع النسخة النهائية؛ رفعت المسودة',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  assert.equal(classify('وجاري العمل على التقرير'), 'unknown');
  assert.equal(classify('ويمكن بكرا'), 'unknown');
  assert.equal(classify('ممكن ترفع التقرير؟'), 'request');
  assert.equal(replyOutcome('رفعت التقرير ويمكن أبعت الفيديو بكرا'), 'done');
  assert.equal(replyOutcome('رفعت التقرير وجاري رفع العرض'), 'done');
});

test('a reply forwarded later does not replace a more recent original reply', t => {
  const { db, incoming } = fixture(t);
  const task = () => candidates(db, 'a')[0];
  incoming(2, 'تم إرسال النسخة المحدّثة', 'a', '2026-05-10T09:00:00.000Z', '2026-05-10T10:00:00.000Z');
  incoming(3, 'لسه ما أرسلت النسخة', 'a', '2026-05-10T08:00:00.000Z', '2026-05-10T11:00:00.000Z');
  confirmReply(db, 2, 1);
  confirmReply(db, 3, 1);
  assert.equal(task().last_reply_id, 2);
  assert.equal(task().status, 'done');
  incoming(4, 'تم إرسال نسخة أخرى', 'a', null, '2026-05-10T12:00:00.000Z');
  confirmReply(db, 4, 1);
  assert.equal(task().last_reply_id, 4, 'forwarding time is used if the original timestamp is unavailable');
});

test('an older database refreshes stale last-reply pointers once without changing status', t => {
  const { db, incoming } = fixture(t);
  incoming(2, 'تم إرسال النسخة المحدّثة', 'a', '2026-05-10T08:00:00-03:00', '2026-05-10T12:00:00.000Z');
  incoming(3, 'لسه ما أرسلت النسخة', 'a', '2026-05-10T12:00:00+03:00', '2026-05-10T11:00:00.000Z');
  db.exec(`UPDATE messages SET task_id=1, review='confirmed';
    UPDATE tasks SET status='done', last_reply_id=3 WHERE id=1;
    INSERT OR REPLACE INTO settings(key,value) VALUES('last_reply_original_time_v1','1');
    DELETE FROM settings WHERE key='last_reply_same_trainer_v5';`);
  const pending = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
  initSchema(db);
  assert.equal(candidates(db, 'a')[0].last_reply_id, 2);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(pending(), '1');
  initSchema(db);
  assert.equal(pending(), '1');
});

test('a malformed original reply date falls back to forwarding time instead of becoming newest', t => {
  const { db, incoming } = fixture(t);
  incoming(2, 'تم إرسال التقرير', 'a', '2026-05-10T09:00:00Z', '2026-05-10T12:00:00Z');
  incoming(3, 'سؤال أقدم', 'a', 'invalid-original', '2026-05-10T08:00:00Z');
  confirmReply(db, 2, 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].last_reply_id, 2);
});

test('impossible reply dates use valid forwarding times both on confirmation and upgrade', t => {
  const { db, incoming } = fixture(t);
  incoming(2, 'تم إرسال التقرير', 'a', '2026-02-28T08:00:00Z', '2026-02-28T10:00:00Z');
  incoming(3, 'سؤال قديم', 'a', '2026-02-30T11:00:00+02:00', '2026-02-27T08:00:00Z');
  incoming(4, 'سؤال آخر', 'a', '2026-02-28T08:00:00Z', '2026-02-30T12:00:00Z');
  for (const id of [2, 3, 4]) confirmReply(db, id, 1);
  const current = () => candidates(db, 'a')[0];
  assert.equal(current().last_reply_id, 2);
  assert.equal(current().status, 'done');

  db.exec(`UPDATE tasks SET last_reply_id=3 WHERE id=1;
    INSERT OR REPLACE INTO settings(key,value) VALUES('last_reply_absolute_time_v2','1');
    DELETE FROM settings WHERE key='last_reply_same_trainer_v5';`);
  initSchema(db);
  assert.equal(current().last_reply_id, 2);
  assert.equal(current().status, 'done');
  assert.deepEqual(db.prepare("SELECT task_id FROM messages WHERE review='confirmed' ORDER BY id").all().map(row => row.task_id),
    [1, 1, 1]);
  const pending = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
  assert.equal(pending(), '1');
  initSchema(db);
  assert.equal(pending(), '1');
});

test('reply suggestions compare original times before choosing a task across timezones', t => {
  const { db, incoming } = fixture(t);
  db.exec(`INSERT INTO tasks(id,trainer_id,title) VALUES (2,'a','تكليف وصل بعد الرد');
    INSERT INTO messages(id,message_key,trainer_id,type,original_text,original_at,received_at) VALUES
    (1,'req:1','a','request','الحضور','2026-05-10T07:00:00Z','2026-05-10T12:00:00Z'),
    (2,'req:2','a','request','تكليف آخر','2026-05-10T08:30:00-03:00','2026-05-10T12:00:00Z');`);
  const reply = prepareReply(db, incoming(3, 'تم الإرسال', 'a', '2026-05-10T10:00:00+02:00'));
  assert.equal(reply.candidate_id, 1);
});

test('a wrong-trainer confirmation never completes a task or repopulates its last reply', t => {
  const { db, incoming } = fixture(t);
  incoming(2, 'تم الإرسال', 'b', '2026-05-10T10:00:00Z');
  db.exec("UPDATE messages SET review='confirmed',task_id=1,outcome='done' WHERE id=2");
  incoming(3, 'متى بدك التقرير؟', 'a', '2026-05-10T09:00:00Z');
  confirmReply(db, 3, 1);
  const task = () => candidates(db, 'a')[0];
  assert.equal(task().status, 'following');
  assert.equal(task().last_reply_id, 3);
  db.exec(`UPDATE tasks SET last_reply_id=2 WHERE id=1;
    INSERT OR REPLACE INTO settings(key,value) VALUES('last_reply_calendar_time_v3','1');
    DELETE FROM settings WHERE key='last_reply_same_trainer_v5';`);
  initSchema(db);
  assert.equal(task().last_reply_id, 3);
  assert.equal(task().status, 'following');
  assert.deepEqual({ ...db.prepare('SELECT review, task_id FROM messages WHERE id=2').get() },
    { review: 'confirmed', task_id: 1 }, 'upgrade repairs the display pointer, not archived links');
});

test('a late forward of an older request cannot outrank a newer eligible request', t => {
  const { db, incoming } = fixture(t);
  db.exec(`INSERT INTO tasks(id,trainer_id,title,status) VALUES
    (2,'a','قديم حُوّل لاحقًا','waiting'),(3,'a','بلا وقت أصلي','waiting'),
    (4,'a','صدر بعد الرد','waiting'),(5,'a','تكليف مكتمل','done');
    INSERT INTO messages(id,message_key,trainer_id,type,original_text,original_at,received_at) VALUES
    (1,'req:1','a','request','الحضور','2026-05-10T07:50:00Z','2026-05-10T09:00:00Z'),
    (2,'req:2','a','request','قديم','2026-05-10T09:10:00+02:00','2026-05-10T10:00:00Z'),
    (3,'req:3','a','request','غير معروف',NULL,'2026-05-10T11:00:00Z'),
    (4,'req:4','a','request','لاحق','2026-05-10T11:05:00+03:00','2026-05-10T12:00:00Z'),
    (5,'req:5','a','request','مكتمل','2026-05-10T07:59:00Z','2026-05-10T12:15:00Z');`);
  const reply = prepareReply(db, incoming(6, 'تم الإرسال', 'a', '2026-05-10T08:00:00Z'));
  assert.equal(reply.candidate_id, 1);
  assert.equal(reply.task_id, null);
  assert.equal(reply.review, 'pending');
  assert.deepEqual(candidates(db, 'a').map(task => task.id), [4, 1, 2, 3, 5]);
});

test('a separate missing attachment never makes its task the proposed delivery', t => {
  const { db, incoming } = fixture(t);
  db.exec(`INSERT INTO tasks(id,trainer_id,title) VALUES
    (2,'a','العرض التجريبي'),(3,'a','تقرير آخر صدر بعد الرد'),(4,'b','التقرير');
    INSERT INTO messages(id,message_key,trainer_id,type,original_text,original_at,received_at) VALUES
    (1,'req:1','a','request','تقرير الحضور','2026-05-10T07:00:00Z','2026-05-10T07:00:00Z'),
    (2,'req:2','a','request','العرض التجريبي','2026-05-10T07:30:00Z','2026-05-10T07:30:00Z'),
    (3,'req:3','a','request','تقرير آخر','2026-05-10T08:30:00Z','2026-05-10T08:30:00Z');`);
  const complete = 'بعثت التقرير، بس مرفق العرض ما وصل';
  const at = '2026-05-10T08:00:00Z';
  assert.equal(prepareReply(db, incoming(10, complete, 'a', at)).candidate_id, 1);
  assert.equal(prepareReply(db, incoming(11, 'بعثت التقرير، بس رابط العرض ما بيفتح', 'a', at)).candidate_id, 1);
  assert.equal(prepareReply(db, incoming(12, 'تم الإرسال', 'a', at)).candidate_id, 2, 'ordinary replies keep the existing order');
  db.exec("INSERT INTO tasks(id,trainer_id,title) VALUES(5,'a','تقرير الموازنة')");
  assert.equal(prepareReply(db, incoming(13, complete, 'a', at)).candidate_id, null, 'two plausible reports require a manual choice');
  assert.equal(prepareReply(db, incoming(14, 'رفعت الفيديو الثاني، بس مرفق العرض ما وصل', 'a', at)).candidate_id, null);
  db.exec("INSERT INTO tasks(id,trainer_id,title) VALUES(6,'a','فيديو الأول'),(7,'a','الفيديو الثاني التدريبي')");
  assert.equal(prepareReply(db, incoming(15, 'رفعت الفيديو الثاني، بس مرفق العرض ما وصل', 'a', at)).candidate_id, 7);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tasks WHERE status<>'waiting'").get().n, 0);
});

test('a reply can target another matching task, but never a different trainer', t => {
  const { db, incoming } = fixture(t);
  db.exec("INSERT INTO tasks (id, trainer_id, title) VALUES (2, 'a', 'قائمة الدوام')");
  const reply = prepareReply(db, incoming(3, 'تم الإرسال'));
  assert.equal(reply.candidate_id, 2);
  assert.equal(confirmReply(db, 3, 1).task_id, 1);
  assert.equal(candidates(db, 'a').find(row => row.id === 2).status, 'waiting');
  const other = prepareReply(db, incoming(4, 'تم الإرسال', 'b'));
  assert.equal(other.candidate_id, null);
  assert.equal(other.review, 'pending');
  assert.equal(confirmReply(db, 4, 1), undefined);
});

test('a wish or mistaken assumption about sending is not a delivery confirmation', t => {
  const { db, incoming } = fixture(t);
  const task = () => candidates(db, 'a')[0];
  for (const [index, text] of [
    'يا ريتني رفعت التقرير',
    'وياريتني بعثته',
    'ليتني قد أرسلت التقرير',
    'معلش حسبت إني رفعت التقرير',
    'عفوًا، ظنيت إني بعثته',
  ].entries()) {
    const id = index + 2;
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(prepareReply(db, incoming(id, text)).candidate_id, 1);
    confirmReply(db, id, 1);
    assert.equal(task().status, 'following', text);
  }
  assert.equal(replyOutcome('رفعت التقرير، يا ريتني أرسلت العرض كمان'), 'done');
  const actualDelivery = 'معلش، رفعت التقرير هسا';
  assert.equal(replyOutcome(actualDelivery), 'done');
  prepareReply(db, incoming(7, actualDelivery));
  assert.equal(task().status, 'following');
  confirmReply(db, 7, 1);
  assert.equal(task().status, 'done');
});

test('an explicitly wrong delivery is a follow-up, not a completed task', t => {
  const { db, incoming } = fixture(t);
  const task = () => candidates(db, 'a')[0];
  for (const [index, text] of [
    'للأسف رفعته على الملف الغلط',
    'أرسلت الملف الخطأ',
    'بعثت التقرير في المجلد الخطأ',
    'رفعت نسخة قديمة بدل النسخة النهائية',
    'تم إرسال النسخة القديمة بدلًا من النسخة المطلوبة',
  ].entries()) {
    assert.equal(replyOutcome(text), 'followup', text);
    const id = index + 2;
    prepareReply(db, incoming(id, text));
    confirmReply(db, id, 1);
    assert.equal(task().status, 'following', text);
  }
  for (const text of [
    'رفعت التقرير، وبعدين راجعت الملف الغلط',
    'رفعت تقريرًا عن الملف الغلط',
    'رفعت نسخة قديمة للأرشيف',
    'بعثت التقرير على المجلد الصحيح',
  ]) assert.equal(replyOutcome(text), 'done', text);
  prepareReply(db, incoming(7, 'رفعت النسخة النهائية في المجلد الصحيح'));
  confirmReply(db, 7, 1);
  assert.equal(task().status, 'done');
});

test('a same-message correction must explicitly deliver the same requested version or file', t => {
  const { db, incoming } = fixture(t);
  const task = () => candidates(db, 'a')[0];
  const corrected = [
    'رفعت النسخة القديمة بدل النسخة النهائية، وبعدها رفعت النسخة النهائية',
    'رفعت التقرير على المجلد الغلط، وبعدين رفعت التقرير على المجلد الصحيح.',
    'بعثت النسخة القديمة بدل النسخة المطلوبة؛ ثم تم إرسال النسخة المطلوبة',
  ];
  for (const text of corrected) assert.equal(replyOutcome(text), 'done', text);
  for (const text of [
    'بعثت التقرير على المجلد الغلط، وبعدها بعثت العرض',
    'رفعت التقرير في المجلد الغلط، وبعدين رفعت التقرير في الملف الصحيح',
    'رفعت التقرير على المجلد الغلط، وبعدها رفعت التقرير على المجلد الغلط',
    'رفعت النسخة القديمة بدل النسخة النهائية، وبعدين رح أرفع النسخة النهائية',
    'رفعت النسخة القديمة بدل النسخة النهائية، وبعدها إذا رفعت النسخة النهائية بخبرك',
    'رفعت النسخة القديمة بدل النسخة النهائية، وبعدها رفعت جزء من النسخة النهائية',
    'رفعت النسخة القديمة بدل النسخة النهائية، وبعدها رفعت النسخة النهائية جزئياً',
    'رفعت النسخة القديمة بدل النسخة النهائية، وبعدها رفعت النسخة النهائية، بس طلع الملف الغلط',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  prepareReply(db, incoming(2, corrected[0]));
  assert.equal(task().status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(task().status, 'done');
});

test('Arabic resend reports count only when the second send is complete', t => {
  const { db, incoming } = fixture(t);
  const done = ['تمت إعادة إرسال التقرير', 'تم إعادة إرسال النسخة الصحيحة',
    'أعدت إرسال التقرير', 'وأعدت إرساله', 'وأعدتُ رفع التقرير'];
  for (const text of done) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of ['تمت إعادة إرسال التقرير؟', 'هل تمت إعادة إرسال التقرير',
    'لم أعد إرسال التقرير', 'ولا أعدت إرسال التقرير', 'ما أعدت إرسال التقرير', 'إذا أعدت إرساله بخبرك',
    'حسبت إني أعدت إرسال التقرير', 'جاري إعادة إرسال التقرير', 'سأعيد إرسال التقرير',
    'تمت إعادة إرسال التقرير جزئياً']) {
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of ['جاري إعادة إرسال التقرير', 'قيد إعادة رفع التقرير', 'لم أعد إرسال التقرير', 'سأعيد إرسال التقرير']) {
    assert.equal(classify(text), 'reply', text);
  }
  assert.equal(classify('يرجى إعادة إرسال التقرير'), 'request');
  assert.equal(classify('ممكن تعيد إرسال التقرير؟'), 'request');
  prepareReply(db, incoming(2, 'أعدت إرسال التقرير'));
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('leading colloquial passive delivery reports count without guessing from embedded text', t => {
  const { db, incoming } = fixture(t);
  for (const text of ['انبعت التقرير', 'وانرفع الملف', 'اتسلّم التقرير', 'ف اتبعت النسخة الصحيحة']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of [
    'انبعت التقرير؟', 'هل انرفع الملف', 'إن شاء الله انبعت التقرير', 'انشالله انبعت التقرير',
    'إذا انبعت التقرير بخبرك', 'لسه ما انبعت التقرير', 'وانرفع الملف جزئياً',
    'انبعت التقرير للمجلد؟', 'انبعت التقرير في المجلد الغلط',
    'المدرب حكى عن احتمال انبعت التقرير', 'انبعت٢ التقرير', 'انبعتان مثالان',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  assert.equal(classify('وما انبعت التقرير'), 'reply');
  prepareReply(db, incoming(2, 'اتسلّم التقرير'));
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('subject-first colloquial delivery reports require a whole, named item', t => {
  const { db, incoming } = fixture(t);
  const delivered = ['التقرير انبعت', 'تقرير الحضور اتبعت', 'والملف انرفع', 'النسخة النهائية اتسلّمت'];
  for (const text of delivered) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of [
    'نص التقرير انبعت', 'مسودة التقرير انبعت', 'أول صفحتين من التقرير انبعتوا',
    'التقرير انبعت على المجلد الغلط', 'التقرير انبعت جزئياً', 'التقرير انبعت جزء منه',
    'التقرير انبعت؟', 'ممكن التقرير انبعت', 'إذا التقرير انبعت بخبرك',
    'التقرير ما انبعت', 'التقرير انبعت٢', 'خبرني إذا التقرير انبعت',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  assert.equal(classify('ممكن التقرير انبعت'), 'reply');
  const text = 'تقرير الحضور اتبعت';
  const id = 2;
  assert.equal(prepareReply(db, incoming(id, text)).candidate_id, 1);
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, id, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=?').get(id).original_text, text);
});

test('tomorrow in the passive delivery clause is not a report of completed work', t => {
  const { db, incoming } = fixture(t);
  for (const text of ['التقرير انبعت بكرا', 'انبعت التقرير غدًا', 'اتسلّم تقرير الحضور بعد بُكرا',
    'الملف انرفع بكرا الصبح', 'انبعت بكرا']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of ['الملف انرفع أمس', 'انبعت التقرير، والعرض بكرا',
    'انبعت التقرير لاجتماع بكرا', 'انبعت التقرير عن اجتماع بكرا']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(2, 'التقرير انبعت بكرا'));
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  prepareReply(db, incoming(3, 'التقرير انبعت أمس'));
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('ambiguous relative delivery times stay open, without reinterpreting past elapsed time', t => {
  const { db, incoming } = fixture(t);
  const due = '2026-05-12T08:00:00.000Z';
  db.prepare('UPDATE tasks SET due_at=?, last_reminder_for=? WHERE id=1').run(due, due);
  db.exec("INSERT INTO tasks (id, trainer_id, title) VALUES (2, 'a', 'تقرير المتابعة')");
  for (const text of ['تم رفع التقرير بعد ساعة', 'الملف انرفع بعد ساعتين',
    'تقرير الحضور انبعت بعد ٥ دقايق', 'اتسلّم تقرير الحضور بعد شوي',
    'تم رفع التقرير بعد نص ساعة', 'تم رفع التقرير خلال ٢٠ دقيقة من الآن',
    'تم رفع تقرير الحضور بعد ساعة من هسه']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of ['تم رفع التقرير قبل ساعة', 'تم رفع التقرير من ساعة',
    'تم رفع التقرير بعد ساعة من استلامه', 'تم رفع التقرير خلال ٢٠ دقيقة',
    'انبعت التقرير لاجتماع بعد ساعة', 'انبعت التقرير، والعرض بعد ساعة']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  const pending = prepareReply(db, incoming(3, 'تم رفع تقرير الحضور بعد ساعة'));
  assert.equal(pending.candidate_id, 1);
  assert.equal(pending.outcome, 'followup');
  const saved = () => db.prepare('SELECT status, due_at, last_reminder_for FROM tasks WHERE id=1').get();
  assert.equal(saved().status, 'waiting');
  confirmReply(db, 3, 1);
  assert.deepEqual({ ...saved() }, { status: 'following', due_at: due, last_reminder_for: due });
  const done = prepareReply(db, incoming(4, 'تم رفع تقرير الحضور بعد ساعة من استلامه'));
  assert.equal(done.outcome, 'done');
  assert.equal(done.candidate_id, 1);
  assert.equal(saved().status, 'following');
  confirmReply(db, 4, 1);
  assert.equal(saved().status, 'done');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=2').get().status, 'waiting');
  db.exec('DELETE FROM tasks WHERE id=2');
  assert.equal(prepareReply(db, incoming(5, 'تقرير المتابعة انبعت بعد ساعة')).candidate_id, null);
});

test('elapsed delivery timing keeps an exact named target or leaves it unproposed', t => {
  const { db, incoming } = fixture(t);
  db.exec("INSERT INTO tasks (id, trainer_id, title) VALUES (2, 'a', 'تقرير المتابعة')");
  for (const [idx, text] of ['تقرير الحضور انبعت بعد ساعة من استلامه',
    'تم رفع تقرير الحضور قبل ساعة', 'تم رفع تقرير الحضور من ساعة',
    'تم رفع تقرير الحضور خلال ٢٠ دقيقة من استلامه'].entries()) {
    assert.equal(classify(text), 'reply', text);
    const row = prepareReply(db, incoming(11 + idx, text));
    assert.equal(row.outcome, 'done', text);
    assert.equal(row.candidate_id, 1, text);
  }
  const conflict = incoming(20, 'تقرير الحضور انبعت تقرير المتابعة بعد ساعة من استلامه');
  assert.equal(prepareReply(db, conflict).candidate_id, null);
  const text = 'تم رفع تقرير المتابعة بعد ساعة من استلامه';
  db.exec('DELETE FROM tasks WHERE id=2');
  assert.equal(prepareReply(db, incoming(21, text)).candidate_id, null);
  db.exec("INSERT INTO tasks (id, trainer_id, title) VALUES (3, 'a', 'تقرير الحضور')");
  assert.equal(prepareReply(db, incoming(22, 'تم رفع تقرير الحضور بعد ساعة من استلامه')).candidate_id, null);
  assert.ok(candidates(db, 'a').every(task => task.status === 'waiting'));
});

test('explicit future promises route the named report, not the newest task', t => {
  const { db, incoming } = fixture(t);
  const due = '2026-05-12T08:00:00.000Z';
  db.prepare('UPDATE tasks SET due_at=?, last_reminder_for=? WHERE id=1').run(due, due);
  db.exec("INSERT INTO tasks (id, trainer_id, title) VALUES (2, 'a', 'تقرير المتابعة')");
  const replies = ['رح أرفع تقرير الحضور بكرا', 'راح أبعث تقرير الحضور بعد ساعة',
    'تقرير الحضور رح ينبعت بكرا', 'سوف أسلّم تقرير الحضور غدًا',
    'رح ينبعت تقرير الحضور اليوم', 'سأرفع تقرير الحضور', 'حاضر، رح أرفع تقرير الحضور الليلة'];
  for (const [idx, text] of replies.entries()) {
    assert.equal(classify(text), 'reply', text);
    const row = prepareReply(db, incoming(10 + idx, text));
    assert.equal(row.candidate_id, 1, text);
    assert.equal(row.outcome, 'followup', text);
  }
  const unclear = ['رح أرفع تقرير الحضور الشهري بكرا', 'رح أرفع تقرير الحضور، وبعدين تقرير المتابعة',
    'تقرير الحضور رح ينبعت بكرا وبعده تقرير المتابعة'];
  for (const [idx, text] of unclear.entries()) {
    const row = prepareReply(db, incoming(20 + idx, text));
    assert.equal(row.candidate_id, null, text);
    assert.equal(row.outcome, 'followup', text);
  }
  const generic = prepareReply(db, incoming(24, 'رح أرفع التقرير بكرا'));
  assert.equal(generic.candidate_id, 2);
  confirmReply(db, 10, 1);
  const task = db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get();
  assert.deepEqual({ ...task }, { status: 'following', due_at: due, last_reminder_for: due });
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=2').get().status, 'waiting');
  db.exec("INSERT INTO tasks (id, trainer_id, title) VALUES (3, 'a', 'تقرير الحضور')");
  assert.equal(prepareReply(db, incoming(25, replies[0])).candidate_id, null);
  db.exec('DELETE FROM tasks WHERE id=2');
  assert.equal(prepareReply(db, incoming(26, 'رح أرفع تقرير المتابعة بكرا')).candidate_id, null);
});

test('an explicit timed promise matches a complete custom title, not its shorter neighbor', t => {
  const { db, incoming } = fixture(t);
  db.prepare("UPDATE tasks SET title='تقرير السلامة الميدانية' WHERE id=1").run();
  db.exec("INSERT INTO tasks (id, trainer_id, title) VALUES (2, 'a', 'تقرير السلامة')");
  const valid = [
    ['رح أرفع تقرير السلامة الميدانية بكرا', 1],
    ['راح أبعث تقرير السلامة الميدانية بعد ساعة', 1],
    ['سأرسل تقرير السلامة الميدانية اليوم', 1],
    ['رح ينبعت تقرير السلامة الميدانية بعد ٥ دقايق', 1],
    ['رح أرفع تقرير السلامة بكرا', 2],
  ];
  for (const [i, [text, candidate]] of valid.entries()) {
    assert.equal(classify(text), 'reply', text);
    const row = prepareReply(db, incoming(30 + i, text));
    assert.equal(row.candidate_id, candidate, text);
    assert.equal(row.outcome, 'followup', text);
  }
  db.exec("INSERT INTO tasks (id, trainer_id, title) VALUES (3, 'a', 'تقرير السلامة وتقرير المتابعة'), (4, 'a', 'تقرير السلامة بعد ساعة'), (5, 'a', 'تقرير السلامة الميدانية لكن مش النهائي')");
  for (const [i, text] of ['رح أرفع تقرير السلامة الميدانية', 'رح أرفع تقرير السلامة الميدانية الجزئي بكرا',
    'رح أرفع تقرير السلامة وتقرير المتابعة بكرا', 'رح أرفع تقرير السلامة بعد ساعة بكرا',
    'رح أرفع تقرير السلامة الميدانية لكن مش النهائي بكرا',
    'رح أرفع تقرير السلامة الميدانية بكرا، وبعدين تقرير المتابعة'].entries()) {
    const row = prepareReply(db, incoming(40 + i, text));
    assert.equal(row.candidate_id, null, text);
    assert.equal(row.outcome, 'followup', text);
  }
  db.exec("INSERT INTO tasks (id, trainer_id, title) VALUES (6, 'a', 'تقرير السلامة الميدانية')");
  assert.equal(prepareReply(db, incoming(50, valid[0][0])).candidate_id, null);
});

test('explicit passive delivery plans can be linked without closing or rescheduling the task', t => {
  const { db, incoming } = fixture(t);
  const due = '2026-12-15T14:00:00.000Z';
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run(due);
  for (const [index, text] of ['التقرير رح ينبعت بكرا', 'الملف راح ينرفع اليوم',
    'رح ينبعت التقرير', 'والنسخة النهائية رح تتسلّم بكرا', 'تقرير الحضور سوف يُرفع غدًا'].entries()) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    const id = index + 2;
    prepareReply(db, incoming(id, text));
    confirmReply(db, id, 1);
    assert.equal(candidates(db, 'a')[0].status, 'following');
    assert.equal(candidates(db, 'a')[0].due_at, due);
  }
  for (const text of ['رح ينفتح الاجتماع', 'التقرير بينرفع عند الحاجة', 'رح ينبعتان تقريران']) {
    assert.equal(classify(text), 'unknown', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  assert.equal(classify('ممكن تبعت التقرير بكرا؟'), 'request');
  assert.equal(replyOutcome('الملف انرفع أمس'), 'done');
  assert.equal(replyOutcome('انبعت التقرير، والعرض رح ينبعت بكرا'), 'done');
});

test('هل with a polite transfer verb makes a request, not a status question', () => {
  for (const text of [
    'هل ممكن تبعتلي التقرير؟',
    'هل بتقدر ترفع التقرير اليوم؟',
    'هل فيكي تبعتيلنا ملف الحضور؟',
    'هل ممكن تعيد إرسال التقرير؟',
    'لو سمحت، هل ممكن تبعتلي التقرير بكرا؟',
    'إذا بتقدر تبعتلي التقرير بكرا',
    'إذا بتقدري ترفعي التقرير اليوم',
    'إذا بتقدر، ابعتلي التقرير بكرا؟',
    'إذا بتقدري: ابعتيلي التقرير اليوم',
    'إذا بتقدر، تبعتلي التقرير بكرا؟',
    'إذا بتقدر، تعيد إرسال التقرير اليوم؟',
  ]) assert.equal(classify(text), 'request', text);
  for (const text of [
    'هل ممكن أعرف إذا وصل التقرير؟',
    'هل قدرت تبعتلي التقرير؟',
    'هل تم رفع التقرير؟',
    'هل بتقدر تأكد إذا انرفع التقرير؟',
    'لو سمحت، هل ممكن أعرف إذا وصل التقرير؟',
    'إذا رفعت التقرير بخبرك',
    'إذا بتقدر، هل وصل التقرير؟',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
});

test('a leading expression of hope does not confirm delivery', t => {
  const { db, incoming } = fixture(t);
  for (const [i, text] of [
    'إن شاء الله رفعت التقرير', 'انشالله بعثته', 'يا رب رفعت التقرير',
    'إن شاء الله تم رفع التقرير', 'أتمنى إني رفعت النسخة الصح', 'اتمنى التقرير انبعت',
    'وإن شاء الله، أعدت إرسال التقرير', 'إن شاء الله رح أرفع التقرير',
  ].entries()) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    const id = i + 2;
    prepareReply(db, incoming(id, text));
    confirmReply(db, id, 1);
    assert.equal(candidates(db, 'a')[0].status, 'following', text);
  }
  for (const text of ['إن شاء الله بالتوفيق', 'يا رب خير', 'أتمنى لكم يومًا طيبًا']) {
    assert.equal(classify(text), 'unknown', text);
  }
  const confirmed = 'رفعت التقرير إن شاء الله يعجبكم';
  assert.equal(replyOutcome(confirmed), 'done');
  prepareReply(db, incoming(10, confirmed));
  confirmReply(db, 10, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('a separate request to review a delivered file is not a denial of delivery', t => {
  const { db, incoming } = fixture(t);
  for (const text of ['رفعت التقرير، لا تنسى تراجعه', 'تم إرسال التقرير. ولا تنسَ مراجعته.',
    'انبعت التقرير؛ لا تنسي تتأكدي منه', 'أرسلت النسخة النهائية، لا تنسى تراجعيها']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of ['ما رفعت التقرير، لا تنسى تراجعه', 'رفعت التقرير، لا لسه باقي صفحتين',
    'رفعت التقرير، لا تنسى إنّي رفعت جزء منه', 'رفعت جزء من التقرير، لا تنسى تراجعه',
    'رفعت التقرير بالمجلد الغلط، لا تنسى تراجعه', 'إن شاء الله رفعت التقرير، لا تنسى تراجعه']) {
    assert.equal(replyOutcome(text), 'followup', text);
  }
  const text = 'رفعت التقرير، لا تنسى تراجعه';
  prepareReply(db, incoming(2, text));
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=2').get().original_text, text);
});

test('an explicit access failure for the delivered file leaves the task open', t => {
  const { db, incoming } = fixture(t);
  for (const [i, text] of [
    'رفعت التقرير بس الرابط خربان',
    'رفعت التقرير، بس الرابط منتهي',
    'رفعت التقرير بس الملف تالف',
    'رفعته بس الرابط معطّل',
    'تم رفع التقرير لكن الرابط الخاص بالتقرير معطّل',
    'انبعت التقرير؛ ولكن الرابط منتهي الصلاحية',
  ].entries()) {
    assert.equal(replyOutcome(text), 'followup', text);
    prepareReply(db, incoming(i + 2, text));
    confirmReply(db, i + 2, 1);
    assert.equal(candidates(db, 'a')[0].status, 'following', text);
  }
  for (const text of [
    'رفعت التقرير، والرابط الثاني خربان',
    'رفعت التقرير والرابط شغّال',
    'رفعت التقرير، وراجعت العرض، بس الرابط خربان',
    'رفعت التقرير عن الرابط المعطّل',
    'رفعت التقرير، لكن رابط العرض خربان',
  ]) assert.equal(replyOutcome(text), 'done', text);
  prepareReply(db, incoming(8, 'أعدت إرسال التقرير والرابط شغّال'));
  assert.equal(candidates(db, 'a')[0].status, 'following');
  confirmReply(db, 8, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('an empty file described after an unnamed upload does not complete the task', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run('2026-05-10T07:00:00Z');
  const now = new Date('2026-05-10T10:00:00Z');
  const failures = [
    'رفعته بس الملف طلع فاضي', 'رفعتها لكن الملف فارغ', 'أرسلته، المرفق طلع فاضي',
    'تم الرفع بس الملف كان فارغ', 'رفعته بس الملف طلع فاضي، وبعدين رح أرفعه من جديد',
    'رفعته بس الملف طلع فاضي، وبعدين أرسلت العرض',
  ];
  for (const [index, text] of failures.entries()) {
    assert.equal(replyOutcome(text), 'followup', text);
    prepareReply(db, incoming(index + 2, text));
    confirmReply(db, index + 2, 1);
    assert.equal(candidates(db, 'a')[0].status, 'following', text);
    assert.equal(dueReminderCount(db, now), 1);
  }
  for (const text of ['رفعته بس النموذج طلع فاضي', 'رفعته بس ملف العرض طلع فاضي',
    'رفعته والتقرير عن الملف الفارغ', 'رفعته بس الملف طلع فاضي، وبعدين رفعته من جديد']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(20, 'رفعته بس الملف طلع فاضي، وبعدين رفعته من جديد'));
  assert.equal(dueReminderCount(db, now), 1);
  confirmReply(db, 20, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, now), 0);
});

test('a specific transfer failure cause keeps the named report open, not a nearby task', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.exec(`
    UPDATE tasks SET due_at='2026-05-10T07:00:00Z' WHERE id=1;
    INSERT INTO tasks(id,trainer_id,title) VALUES (50,'a','تقرير المتابعة');
    INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,original_at,received_at,task_id) VALUES
      (1,'test:request:1','a','request','recorded','أرسل تقرير الحضور','2026-05-10T06:00:00Z','2026-05-10T06:01:00Z',1),
      (50,'test:request:50','a','request','recorded','أرسل تقرير المتابعة','2026-05-10T06:05:00Z','2026-05-10T06:06:00Z',50);
  `);
  const now = new Date('2026-05-10T10:00:00Z'), original = '2026-05-10T07:30:00Z';
  const failed = 'أرسلت تقرير الحضور لكن الإرسال فشل بسبب حجم الملف';
  const bounced = 'أرسلت تقرير الحضور، البريد ارتد لأن العنوان غير موجود';
  const uploaded = 'رفعت تقرير الحضور بس الرفع فشل بسبب حجم الملف';
  for (const [i, text] of [failed, bounced, uploaded, failed + '، وبعدها رح أرسله',
    failed + '، وبعدها أرسلت تقرير المتابعة'].entries()) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    const id = i + 2;
    prepareReply(db, incoming(id, text, 'a', original));
    assert.deepEqual({ ...db.prepare('SELECT outcome,candidate_id FROM messages WHERE id=?').get(id) },
      { outcome: 'followup', candidate_id: 1 });
    assert.ok(confirmReply(db, id, 1));
    assert.equal(dueReminderCount(db, now), 1);
  }
  for (const text of ['بعثته بس الإرسال فشل بسبب حجم المرفق', 'بعثته بس البريد ارتد لأن صندوق الوارد مليان']) {
    assert.equal(replyOutcome(text), 'followup', text);
  }
  const complete = failed + '، وبعدها أعدت إرسال تقرير الحضور';
  for (const text of [complete, uploaded + '، وبعدها أعدت رفع تقرير الحضور',
    bounced + '، وبعدين أرسلت تقرير الحضور من جديد',
    'بعثت تقرير الحضور، لكن إرسال تقرير المتابعة فشل بسبب الحجم',
    'رفعت تقرير الحضور لكن رفع تقرير المتابعة فشل بسبب حجم الملف', 'بعثته بس الإيميل رجعلي رد عليه']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(8, complete, 'a', original));
  assert.deepEqual({ ...db.prepare('SELECT outcome,candidate_id FROM messages WHERE id=8').get() },
    { outcome: 'done', candidate_id: 1 });
  assert.equal(dueReminderCount(db, now), 1);
  assert.ok(confirmReply(db, 8, 1));
  assert.equal(dueReminderCount(db, now), 0);
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status), ['done', 'waiting']);
});

test('an explicit PDF and Excel mismatch keeps the named report open until its corrected resend is confirmed', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.exec(`
    UPDATE tasks SET due_at='2026-05-10T07:00:00Z' WHERE id=1;
    INSERT INTO tasks(id,trainer_id,title) VALUES (50,'a','تقرير المتابعة');
    INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,original_at,received_at,task_id) VALUES
      (1,'test:request:1','a','request','recorded','أرسل تقرير الحضور','2026-05-10T06:00:00Z','2026-05-10T06:01:00Z',1),
      (50,'test:request:50','a','request','recorded','أرسل تقرير المتابعة','2026-05-10T06:05:00Z','2026-05-10T06:06:00Z',50);
  `);
  const now = new Date('2026-05-10T10:00:00Z'), original = '2026-05-10T07:30:00Z';
  const wrong = 'أرسلت تقرير الحضور بصيغة PDF بدل Excel المطلوب';
  const colloquial = 'بعثت تقرير الحضور PDF بس المطلوب Excel';
  for (const [i, text] of [wrong, 'رفعت تقرير الحضور PDF بدل الإكسل المطلوب', colloquial,
    'أرسلت تقرير الحضور بصيغة PDF، لكن المطلوب صيغة Excel',
    colloquial + '، وبعدها أرسلت تقرير المتابعة بصيغة Excel',
    wrong + '، وبعدها رح أرسل تقرير الحضور بصيغة Excel', wrong + '، وبعدها أرسلت تقرير المتابعة بصيغة Excel',
    wrong + '، وبعدها أرسلت تقرير الحضور بصيغة PDF'].entries()) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    const id = i + 2;
    prepareReply(db, incoming(id, text, 'a', original));
    assert.deepEqual({ ...db.prepare('SELECT outcome,candidate_id FROM messages WHERE id=?').get(id) },
      { outcome: 'followup', candidate_id: 1 });
    assert.ok(confirmReply(db, id, 1));
    assert.equal(dueReminderCount(db, now), 1);
  }
  assert.equal(replyOutcome('رفعت التقرير بصيغة Excel بدل PDF المطلوب'), 'followup');
  assert.equal(replyOutcome('رفعت تقرير الحضور Excel بس المطلوب PDF'), 'followup');
  assert.equal(replyOutcome('بعثت التقرير بس بصيغة PDF بدل Excel المطلوب'), 'followup');
  const corrected = colloquial + '، وبعدها أعدت إرسال تقرير الحضور بصيغة XLSX';
  for (const text of [corrected, 'بعثته بصيغة PDF بدل Excel المطلوب، وبعدين بعثته بصيغة Excel',
    'أرسلت التقرير بصيغة PDF', 'أرسلت التقرير بصيغة XLSX بدل Excel المطلوب',
    'أرسلت التقرير بصيغة PDF لكن المطلوب مراجعة جدول الإكسل',
    'أرسلت تقرير الحضور بصيغة PDF، لكن صيغة تقرير المتابعة المطلوبة Excel',
    'أرسلت تقرير الحضور بصيغة Excel، بس تقرير المتابعة بصيغة PDF بدل Excel المطلوب']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(20, corrected, 'a', original));
  assert.deepEqual({ ...db.prepare('SELECT outcome,candidate_id FROM messages WHERE id=20').get() },
    { outcome: 'done', candidate_id: 1 });
  assert.equal(dueReminderCount(db, now), 1);
  assert.ok(confirmReply(db, 20, 1));
  assert.equal(dueReminderCount(db, now), 0);
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status), ['done', 'waiting']);
});

test('a mismatched Word requirement needs the same report in DOCX before it can be completed', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run('2026-05-10T07:00:00Z');
  const now = new Date('2026-05-10T10:00:00Z');
  const wrong = 'بعثت التقرير PDF بس المطلوب Word';
  for (const text of [wrong, 'أرسلت التقرير DOCX بدل PDF المطلوب', 'أرسلت التقرير Excel بدل وورد المطلوب',
    wrong + '، وبعدها أعدت إرسال التقرير بصيغة XLSX', wrong + '، وبعدها رح أرسل التقرير بصيغة DOCX',
    wrong + '، وبعدها أرسلت تقرير المتابعة بصيغة DOCX']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  const corrected = wrong + '، وبعدها أعدت إرسال التقرير بصيغة DOCX';
  for (const text of [corrected, 'أرسلت التقرير بصيغة Word', 'بعثت التقرير DOCX بس المطلوب Word',
    'أرسلت التقرير وورد بدل DOCX المطلوب', 'أرسلت التقرير PDF لكن صيغة تقرير المتابعة المطلوبة Word']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(2, wrong));
  assert.ok(confirmReply(db, 2, 1));
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, now), 1);
  prepareReply(db, incoming(3, corrected));
  assert.equal(dueReminderCount(db, now), 1);
  assert.ok(confirmReply(db, 3, 1));
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, now), 0);
});

test('closing courtesies do not hide a wrong report format or a matching resend', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run('2026-05-10T07:00:00Z');
  const now = new Date('2026-05-10T10:00:00Z');
  const wrong = 'بعثت التقرير PDF بس المطلوب Word';
  const wrongWithCourtesy = wrong + '، يعطيك العافية';
  const corrected = 'بعثت التقرير PDF، بس المطلوب Word. بعدين أعدت إرسال التقرير بصيغة DOCX. شكراً';
  for (const text of [wrongWithCourtesy, wrong + ' شكرا', 'بعثت التقرير PDF بدل Word المطلوب، شكراً',
    wrong + '، وبعدها رح أرسل التقرير بصيغة DOCX، شكرا', wrong + '، وبعدها أرسلت تقرير المتابعة بصيغة DOCX، شكرا',
    wrong + '، وبعدها أرسلت التقرير بصيغة XLSX، شكرا']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [corrected, wrong + ' شكرا، وبعدها بعثته DOCX، بارك الله فيك',
    'بعثت التقرير بصيغة PDF، شكرا', wrong + ' للتقرير الثاني، يعطيك العافية',
    'بعثت التقرير DOCX بس المطلوب Word، يعطيك العافية']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(2, wrongWithCourtesy));
  assert.ok(confirmReply(db, 2, 1));
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, now), 1);
  prepareReply(db, incoming(3, corrected));
  assert.equal(dueReminderCount(db, now), 1);
  assert.ok(confirmReply(db, 3, 1));
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, now), 0);
});

test('explicit required-format variants stay scoped to the same named report', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run('2026-05-10T07:00:00Z');
  const now = new Date('2026-05-10T10:00:00Z');
  const wrong = 'بعثت التقرير PDF بس الصيغة المطلوبة Word';
  const corrected = wrong + '، وبعدها أعدت إرسال التقرير بصيغة DOCX';
  for (const text of [wrong, 'بعثت التقرير PDF بدل صيغة Word المطلوبة',
    'بعثت التقرير بصيغة PDF بدل ملف Word المطلوب', 'بعثت التقرير PDF بس المطلوب ملف Word',
    'بعثت التقرير بصيغة PDF لكن الصيغة المطلوبة إكسل، شكرًا',
    wrong + '، وبعدها رح أرسل التقرير بصيغة DOCX', wrong + '، وبعدها أرسلت تقرير المتابعة بصيغة DOCX']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [corrected, 'بعثت التقرير DOCX بس الصيغة المطلوبة Word',
    'أرسلت تقرير الحضور PDF لكن صيغة تقرير المتابعة المطلوبة Word',
    'أرسلت تقرير الحضور PDF لكن الصيغة المطلوبة لتقرير المتابعة Word',
    'بعثت التقرير PDF بس الصيغة المطلوبة Word للتقرير الثاني', 'بعثت التقرير بصيغة PDF']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(2, wrong));
  assert.ok(confirmReply(db, 2, 1));
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, now), 1);
  prepareReply(db, incoming(3, corrected));
  assert.equal(dueReminderCount(db, now), 1);
  assert.ok(confirmReply(db, 3, 1));
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, now), 0);
});

test('a joined delivery of another named report does not fix a wrong format', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run('2026-05-10T07:00:00Z');
  const now = new Date('2026-05-10T10:00:00Z');
  const wrong = 'أرسلت تقرير الحضور PDF بدل صيغة Word المطلوبة';
  const differentReport = wrong + '، وبعت تقرير المتابعة DOCX';
  const corrected = wrong + '، وأعدت إرسال تقرير الحضور بصيغة DOCX';
  for (const text of [differentReport, wrong + '؛ وأرسلت تقرير المتابعة بصيغة Word، شكرًا',
    wrong + '، وتقرير المتابعة شغال', wrong + '، وبعت تقرير الحضور PDF',
    wrong + '، وبعدها رح أرسل تقرير الحضور بصيغة DOCX']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [corrected, wrong + '، وبعدها أعدت إرسال تقرير الحضور بصيغة DOCX',
    'أرسلت تقرير الحضور PDF لكن صيغة تقرير المتابعة المطلوبة Word',
    'أرسلت تقرير الحضور PDF، وبعت تقرير المتابعة DOCX']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(2, differentReport));
  assert.deepEqual({ ...db.prepare('SELECT outcome,candidate_id FROM messages WHERE id=2').get() },
    { outcome: 'followup', candidate_id: 1 });
  assert.ok(confirmReply(db, 2, 1));
  assert.equal(dueReminderCount(db, now), 1);
  prepareReply(db, incoming(3, corrected));
  assert.equal(dueReminderCount(db, now), 1);
  assert.ok(confirmReply(db, 3, 1));
  assert.equal(dueReminderCount(db, now), 0);
});

test('format classifier upgrade refreshes waiting proposals without rewriting confirmed delivery', t => {
  const { db, incoming } = fixture(t);
  const wrong = 'أرسلت تقرير الحضور PDF بدل صيغة Word المطلوبة، وبعت تقرير المتابعة DOCX';
  const corrected = 'بعثت التقرير PDF، بس المطلوب Word. بعدين أعدت إرسال التقرير بصيغة DOCX. شكراً';
  incoming(2, wrong);
  incoming(3, wrong);
  incoming(4, corrected);
  db.exec(`
    UPDATE messages SET review='pending', outcome='done', candidate_id=1 WHERE id=2;
    UPDATE messages SET review='confirmed', outcome='done', task_id=1, candidate_id=1 WHERE id=3;
    UPDATE messages SET review='pending', outcome='followup', candidate_id=1 WHERE id=4;
    UPDATE tasks SET status='done',last_reply_id=3 WHERE id=1;
    DELETE FROM settings WHERE key='${pendingOutcomeMigrationKey}';
    INSERT OR IGNORE INTO settings(key,value) VALUES ('pending_reply_outcome_v32','1');
  `);
  initSchema(db);
  initSchema(db);
  assert.deepEqual(db.prepare('SELECT review,outcome,task_id,candidate_id FROM messages ORDER BY id').all()
    .map(row => ({ ...row })), [
    { review: 'pending', outcome: 'followup', task_id: null, candidate_id: 1 },
    { review: 'confirmed', outcome: 'done', task_id: 1, candidate_id: 1 },
    { review: 'pending', outcome: 'done', task_id: null, candidate_id: 1 },
  ]);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').get(pendingOutcomeMigrationKey).value, '1');
});

test('an explicitly wrong uploaded version stays open until the correct version is confirmed', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run('2026-05-10T07:00:00Z');
  const now = new Date('2026-05-10T10:00:00Z');
  const failures = ['رفعته بس النسخة غلط', 'رفعت التقرير، بس هاي النسخة الغلط',
    'رفعته بس النسخة طلعت غلط', 'رفعته بس النسخة غلط، وبعدين رح أرفع النسخة الصح',
    'رفعته بس النسخة غلط، وبعدين أرسلت العرض', 'رفعته بس النسخة غلط، وبعدين رفعت النسخة الصح بس الإرسال فشل'];
  for (const [index, text] of failures.entries()) {
    assert.equal(replyOutcome(text), 'followup', text);
    const id = index + 2;
    prepareReply(db, incoming(id, text));
    confirmReply(db, id, 1);
    assert.equal(candidates(db, 'a')[0].status, 'following', text);
    assert.equal(dueReminderCount(db, now), 1);
  }
  for (const text of ['رفعت التقرير بس نسخة العرض غلط', 'رفعت التقرير بس النسخة فيها شرح الغلط',
    'رفعت النسخة الغلط، وبعدها رفعت النسخة الصحيحة', 'رفعته بس النسخة غلط، وبعدين رفعت النسخة الصح']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(20, 'رفعته بس النسخة غلط، وبعدين رفعت النسخة الصح'));
  assert.equal(dueReminderCount(db, now), 1);
  confirmReply(db, 20, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, now), 0);
});

test('a bounced email stays in follow-up until a completed resend is confirmed', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run('2026-05-10T07:00:00Z');
  const now = new Date('2026-05-10T10:00:00Z');
  for (const [index, text] of ['بعثته بس الإيميل رجع', 'بعثت التقرير بس الإيميل رجع',
    'أرسلت التقرير لكن البريد ارتد', 'أرسلت التقرير لكن رجع الإيميل',
    'أرسلت التقرير، والإيميل رجعلي من السيرفر', 'بعثت التقرير والإيميل رجعلي من السيرفر',
    'بعثته بس الإيميل رجع، وبعدين رح أبعثه من جديد',
    'بعثت التقرير، البريد ارتد، وبعدين أرسلت العرض'].entries()) {
    assert.equal(replyOutcome(text), 'followup', text);
    const id = index + 2;
    prepareReply(db, incoming(id, text));
    confirmReply(db, id, 1);
    assert.equal(candidates(db, 'a')[0].status, 'following', text);
    assert.equal(dueReminderCount(db, now), 1);
  }
  for (const text of ['بعثته بس الإيميل رجعلي رد عليه', 'بعثت التقرير لكن بريد العرض ارتد',
    'بعثته بس الإيميل رجع، وبعدين بعثته من جديد', 'أرسلت التقرير، البريد ارتد، وبعدها أرسلت التقرير من جديد']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(20, 'بعثته بس الإيميل رجع، وبعدين بعثته من جديد'));
  assert.equal(dueReminderCount(db, now), 1);
  confirmReply(db, 20, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, now), 0);
});

test('mail held in the outbox stays in follow-up until an explicit resend of the same report', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.exec(`
    UPDATE tasks SET due_at='2026-05-10T07:00:00Z' WHERE id=1;
    INSERT INTO tasks(id,trainer_id,title) VALUES (50,'a','تقرير المتابعة');
    INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,original_at,received_at,task_id) VALUES
      (1,'test:request:1','a','request','recorded','أرسل تقرير الحضور','2026-05-10T06:00:00Z','2026-05-10T06:01:00Z',1),
      (50,'test:request:50','a','request','recorded','أرسل تقرير المتابعة','2026-05-10T06:05:00Z','2026-05-10T06:06:00Z',50);
  `);
  const now = new Date('2026-05-10T10:00:00Z'), original = '2026-05-10T07:30:00Z';
  const stuck = 'بعثت تقرير الحضور بس الإيميل علق بالصندوق الصادر';
  for (const [i, text] of [stuck, 'أرسلت تقرير الحضور لكن الرسالة في صندوق الصادر',
    'أرسلت تقرير الحضور لكن رسالة تقرير الحضور عالقة في صندوق الصادر',
    stuck + '، وبعدها رح أبعثه من جديد', stuck + '، وبعدها أرسلت تقرير المتابعة'].entries()) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    const id = i + 2;
    prepareReply(db, incoming(id, text, 'a', original));
    assert.deepEqual({ ...db.prepare('SELECT outcome,candidate_id FROM messages WHERE id=?').get(id) },
      { outcome: 'followup', candidate_id: 1 });
    assert.ok(confirmReply(db, id, 1));
    assert.equal(dueReminderCount(db, now), 1);
  }
  assert.equal(replyOutcome('بعثته بس الإيميل علق بالصندوق الصادر'), 'followup');
  const resent = stuck + '، وبعدها أعدت إرسال تقرير الحضور';
  for (const text of [resent, 'بعثته بس الإيميل علق بالصندوق الصادر، وبعدين بعثته من جديد',
    'أرسلت تقرير الحضور من صندوق الصادر', 'أرسلت تقرير الحضور والرسالة في صندوق الوارد',
    'أرسلت تقرير الحضور، لكن رسالة تقرير المتابعة عالقة في صندوق الصادر']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(8, resent, 'a', original));
  assert.deepEqual({ ...db.prepare('SELECT outcome,candidate_id FROM messages WHERE id=8').get() },
    { outcome: 'done', candidate_id: 1 });
  assert.equal(dueReminderCount(db, now), 1);
  assert.ok(confirmReply(db, 8, 1));
  assert.equal(dueReminderCount(db, now), 0);
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status), ['done', 'waiting']);
});

test('an explicit wrong email destination is follow-up until the same report is resent and confirmed', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  db.exec(`
    UPDATE tasks SET due_at='2026-05-10T07:00:00Z' WHERE id=1;
    INSERT INTO tasks(id,trainer_id,title) VALUES (50,'a','تقرير المتابعة');
    INSERT INTO messages(id,message_key,trainer_id,type,review,original_text,original_at,received_at,task_id) VALUES
      (1,'test:request:1','a','request','recorded','أرسل تقرير الحضور','2026-05-10T06:00:00Z','2026-05-10T06:01:00Z',1),
      (50,'test:request:50','a','request','recorded','أرسل تقرير المتابعة','2026-05-10T06:05:00Z','2026-05-10T06:06:00Z',50);
  `);
  const now = new Date('2026-05-10T10:00:00Z');
  const original = '2026-05-10T07:30:00Z';
  const wrong = 'بعثت تقرير الحضور بس على إيميل غلط';
  for (const text of ['التقرير اتبعت بالغلط على إيميل ثاني', 'بعثته، بس على إيميل غلط', wrong,
    'أرسلت تقرير الحضور إلى البريد الإلكتروني الخاطئ',
    wrong + '، ورح أعيد إرساله للإيميل الصحيح',
    wrong + '، وبعدين بعثت تقرير المتابعة للإيميل الصحيح',
    wrong + '، وبعدين أعدت إرساله للإيميل الصحيح بس الإرسال فشل']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  const resend = 'أعدت إرسال تقرير الحضور إلى البريد الإلكتروني الصحيح';
  for (const text of ['بعثت التقرير على إيميل ثاني حسب طلبك', 'بعثت التقرير للإيميل الصحيح',
    'بعثت التقرير على الإيميل الصحيح، لكن بريد العرض ارتد',
    wrong + '، وبعدها ' + resend, wrong + ' وبعدين أعدت إرساله للإيميل الصحيح']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  const replyState = id => db.prepare('SELECT outcome,candidate_id FROM messages WHERE id=?').get(id);
  for (const [id, text] of [[2, wrong], [3, wrong + '، وبعدين بعثت تقرير المتابعة للإيميل الصحيح']]) {
    prepareReply(db, incoming(id, text, 'a', original));
    assert.deepEqual({ ...replyState(id) }, { outcome: 'followup', candidate_id: 1 });
    assert.ok(confirmReply(db, id, 1));
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'following');
    assert.equal(dueReminderCount(db, now), 1);
  }
  prepareReply(db, incoming(4, wrong + '، وبعدها ' + resend, 'a', original));
  assert.deepEqual({ ...replyState(4) }, { outcome: 'done', candidate_id: 1 });
  assert.equal(dueReminderCount(db, now), 1);
  assert.ok(confirmReply(db, 4, 1));
  assert.equal(dueReminderCount(db, now), 0);
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status), ['done', 'waiting']);
});

test('missing access to the delivered link is a follow-up without treating protection as failure', t => {
  const { db, incoming } = fixture(t);
  for (const [i, text] of [
    'رفعت التقرير بس الرابط بده صلاحية',
    'رفعت التقرير، بس الرابط مقفول',
    'تم رفع التقرير؛ لكن الرابط الخاص بالتقرير يتطلب إذن الوصول',
    'رفعته لكن الملف يحتاج صلاحية وصول',
  ].entries()) {
    assert.equal(replyOutcome(text), 'followup', text);
    prepareReply(db, incoming(i + 2, text));
    confirmReply(db, i + 2, 1);
    assert.equal(candidates(db, 'a')[0].status, 'following', text);
  }
  for (const text of [
    'رفعت التقرير، لكن صلاحيات الرابط الثاني ناقصة',
    'رفعت التقرير، لكن الرابط الخاص بالفيديو بده صلاحية',
    'رفعت التقرير، الملف محمي بكلمة سر وبعثت كلمة السر',
    'رفعت التقرير، والرابط متاح للمستلمين',
  ]) assert.equal(replyOutcome(text), 'done', text);
  prepareReply(db, incoming(6, 'أعدت إرسال التقرير والرابط متاح للمستلمين'));
  assert.equal(candidates(db, 'a')[0].status, 'following');
  confirmReply(db, 6, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('a standalone broken-link report stays a follow-up even if it mentions sending', t => {
  const { db, incoming } = fixture(t);
  for (const [index, text] of ['الرابط خربان', 'الرابط بدّه صلاحية', 'الملف تالف',
    'الرابط اللي بعثته خربان', 'والرابط اللي أرسلته يتطلّب إذن الوصول!',
    'الملف الذي رفعته مقفول'].entries()) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    const id = index + 2;
    prepareReply(db, incoming(id, text));
    confirmReply(db, id, 1);
    assert.equal(candidates(db, 'a')[0].status, 'following');
  }
  assert.equal(classify('الرابط شغّال'), 'unknown');
  assert.equal(replyOutcome('الرابط شغّال'), 'followup');
  assert.equal(classify('يرجى إرسال رابط بديل'), 'request');
  assert.equal(replyOutcome('رفعت التقرير، والرابط الثاني خربان'), 'done');
  assert.equal(replyOutcome('أعدت إرسال التقرير والرابط متاح للمستلمين'), 'done');
});

test('a standalone change to file access is not a new confirmed delivery', t => {
  const { db, incoming } = fixture(t);
  const due = '2026-12-15T14:00:00.000Z';
  db.prepare('UPDATE tasks SET due_at=? WHERE id=1').run(due);
  for (const [i, text] of ['عدّلت صلاحية الرابط', 'فعّلت صلاحية الوصول للرابط',
    'فتحت صلاحية الملف للمستلمين', 'وعدّلت صلاحية الرابط اللي بعثته',
    'تم تعديل صلاحية الدخول إلى الرابط'].entries()) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    prepareReply(db, incoming(i + 2, text));
    confirmReply(db, i + 2, 1);
    const task = candidates(db, 'a')[0];
    assert.equal(task.status, 'following');
    assert.equal(task.due_at, due);
  }
  assert.equal(classify('يرجى تعديل صلاحية الرابط'), 'request');
  assert.equal(classify('عدّل صلاحية الرابط'), 'unknown');
  assert.equal(classify('عدلت صلاحية الحساب'), 'unknown');
  assert.equal(replyOutcome('أعدت إرسال التقرير والرابط متاح للمستلمين'), 'done');
  prepareReply(db, incoming(7, 'أعدت إرسال التقرير والرابط متاح للمستلمين'));
  confirmReply(db, 7, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('a permission update followed by an explicit resend can be confirmed as delivery', t => {
  const { db, incoming } = fixture(t);
  const completed = [
    'عدّلت صلاحية الرابط، وأعدت إرسال التقرير',
    'عدّلت صلاحية الرابط وأرسلت التقرير',
    'عدّلت صلاحية الرابط، وبعدين أعدت إرسال التقرير',
    'عدّلت الصلاحية وأعدت إرسال تقرير الحضور',
  ];
  for (const text of completed) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of [
    'عدّلت صلاحية الرابط اللي بعثته',
    'عدّلت صلاحية الرابط، وأرسلت كلمة السر',
    'عدّلت صلاحية الرابط، وبعدين رح أرسل التقرير',
    'عدّلت صلاحية الرابط، وما أعدت إرسال التقرير',
    'عدّلت صلاحية الرابط، وبعدين أرسلت جزء من التقرير',
    'عدّلت صلاحية الرابط، وبعدين أعدت إرسال التقرير بس الرابط خربان',
    'عدّلت صلاحية الرابط، وبعدين أرسلت التقرير جزئياً',
    'عدّلت صلاحية الرابط، وبعدها ممكن أرسل التقرير؟',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  prepareReply(db, incoming(2, completed[0]));
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('a failed later batch of the pending classifier upgrade rolls back before a successful reopen', t => {
  const { mkdtempSync, rmSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'tracker-pending-migration-'));
  const filename = join(dir, 'tracker.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migration = pendingOutcomeMigrationKey;
  const snapshot = db => ({
    unrelatedReplies: db.prepare('SELECT * FROM messages WHERE id <= 3 ORDER BY id').all(),
    task: db.prepare('SELECT * FROM tasks WHERE id=1').get(),
    saved: db.prepare('SELECT * FROM settings WHERE key IN (?,?) ORDER BY key')
      .all('export_pending', 'scheduled_telegram_throttle'),
  });
  const seed = openDb(filename);
  let original;
  try {
    seed.exec(`
      DELETE FROM settings WHERE key='${migration}';
      INSERT INTO settings(key,value) VALUES ('export_pending','7'),('scheduled_telegram_throttle','{"until":1797350400000,"attempts":2}');
      INSERT INTO trainers(id,name) VALUES('a','أحمد');
      INSERT INTO tasks(id,trainer_id,title,due_at,status,last_reply_id,last_reminder_for)
        VALUES(1,'a','تقرير','2026-12-15T14:00:00Z','done',2,'2026-12-15T14:00:00Z');
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome,candidate_id,task_id,draft)
        VALUES
        (2,'legacy:2','رفعت التقرير بس الرابط خربان','2026-12-15T12:00:00Z','a','reply','confirmed','done',1,1,NULL),
        (3,'legacy:3','تمت إعادة إرسال التقرير','2026-12-15T13:00:00Z','a','reply','pending','followup',1,NULL,'{}');
      WITH RECURSIVE ids(id) AS (VALUES(10) UNION ALL SELECT id+1 FROM ids WHERE id<211)
      INSERT INTO messages(id,message_key,original_text,received_at,trainer_id,type,review,outcome,candidate_id)
      SELECT id,'legacy:'||id,'تمت إعادة إرسال التقرير','2026-12-15T13:00:00Z','a','reply','pending','followup',1 FROM ids;
      CREATE TRIGGER interrupt_pending_upgrade BEFORE UPDATE OF outcome ON messages WHEN NEW.id=210
      BEGIN
        SELECT CASE WHEN (SELECT COUNT(*) FROM messages WHERE id BETWEEN 10 AND 209 AND outcome='done')=200
          THEN RAISE(ABORT,'synthetic interruption after first batch')
          ELSE RAISE(ABORT,'first batch not applied') END;
      END;
    `);
    original = snapshot(seed);
  } finally { seed.close(); }

  const attempt = new DatabaseSync(filename);
  try {
    assert.throws(() => initSchema(attempt), /synthetic interruption after first batch/u);
    assert.equal(attempt.prepare('SELECT COUNT(*) AS n FROM messages WHERE id>=10 AND outcome=?').get('followup').n, 202);
    assert.equal(attempt.prepare('SELECT value FROM settings WHERE key=?').get(migration), undefined);
    assert.deepEqual(snapshot(attempt), original);
    attempt.exec('DROP TRIGGER interrupt_pending_upgrade');
  } finally { attempt.close(); }

  const reopened = openDb(filename);
  try {
    assert.equal(reopened.prepare('SELECT COUNT(*) AS n FROM messages WHERE id>=10 AND outcome=? AND candidate_id=1')
      .get('done').n, 202);
    assert.equal(reopened.prepare('SELECT value FROM settings WHERE key=?').get(migration).value, '1');
    assert.deepEqual(snapshot(reopened), original);
  } finally { reopened.close(); }
});

test('restored attachment access is a follow-up unless a distinct delivery is reported', () => {
  for (const text of [
    'الرابط اللي بعثته صار شغال',
    'الرابط اللي رفعته صار يفتح',
    'الملف اللي أرسلته صار يفتح',
    'رجّعت صلاحية الرابط اللي بعثته',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    'الرابط اللي بعثته صار شغال، وبعدين أعدت إرسال التقرير',
    'رفعت التقرير والرابط شغال',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  const passwordOnly = 'الرابط اللي بعثته صار شغال، وبعدين أرسلت كلمة السر';
  assert.equal(classify(passwordOnly), 'reply');
  assert.equal(replyOutcome(passwordOnly), 'followup');
});

test('colloquial reports of a link that will not open are access failures, not deliveries', () => {
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  for (const text of [
    'الرابط اللي بعثته ما بيفتح',
    'الملف اللي أرسلته مش راضي يفتح',
    'الرابط اللي رفعته ما بيفتحش',
    'رفعت التقرير بس الرابط لا يعمل',
    'رفعت التقرير، بس الرابط بيفتحش',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of ['رفعت التقرير، الرابط الثاني بيفتحش', 'رفعت التقرير والرابط شغال']) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(reportsDeliveryAccessFailure('الرابط اللي بعثته صار يفتح'), false);
});

test('an explicitly separate broken link does not negate delivery of the named report', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  for (const text of [
    'رفعت التقرير، رابط العرض ما بيفتح',
    'رفعت التقرير؛ لكن الرابط الخاص بالفيديو لا يعمل.',
    'أرسلت العرض، وملف التقرير مش راضي يفتح',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  for (const text of [
    'رفعت التقرير، رابط التقرير ما بيفتح',
    'رفعت العرض بس ملف العرض مش راضي يفتح',
    'رفعت التقرير؛ لكن الرابط الخاص بالتقرير لا يعمل.',
  ]) {
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، الرابط الثاني ما بيفتح',
    'رفعته، رابط العرض ما بيفتح',
    'رفعت التقرير، رابط الملف ما بيفتح',
    'رفعت التقرير، رابط العرض ما بيفتح، وما رفعت التقرير كامل',
    'ما رفعت التقرير، رابط العرض ما بيفتح',
    'لو رفعت التقرير، رابط العرض ما بيفتح',
    'رفعت جزء من التقرير، رابط العرض ما بيفتح',
    'رفعت التقرير، رابط العرض ما بيفتح؟',
  ]) assert.equal(replyOutcome(text), 'followup', text);

  const reply = prepareReply(db, incoming(2, 'رفعت التقرير، رابط العرض ما بيفتح'));
  assert.equal(reply.outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('a broken just-sent link qualifies the delivery only in the adjacent access clause', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  for (const text of [
    'رفعت التقرير، الرابط اللي بعثته خربان',
    'رفعت التقرير بس الرابط اللي بعثته خربان',
    'رفعت التقرير، الرابط اللي بعثته ما بيفتح',
    'أعدت إرسال التقرير ولكن الملف الذي أرسلته مش راضي يفتح!',
    'تم رفع الفيديو؛ والملف اللي رفعته بده صلاحية',
    'الرابط اللي بعثته خربان',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، الرابط اللي بعثته للعرض خربان',
    'رفعت التقرير، راجعت العرض، الرابط اللي بعثته خربان',
    'رفعت التقرير، الرابط اللي بعثته صار شغال',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  const reply = prepareReply(db, incoming(2, 'رفعت التقرير، الرابط اللي بعثته خربان'));
  assert.equal(reply.outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
});

test('a same-attachment failure at recipients keeps a reminder due until confirmed redelivery', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const now = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  for (const text of [
    'رفعت التقرير، بس الملف تالف عند المستلمين',
    'رفعت التقرير؛ رابط التقرير ما بيفتح لدى المستلمين!',
    'رفعت التقرير، الملف اللي بعثته مقفول عند المستلمين',
    'الملف تالف عند المستلمين',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، رابط الفيديو ما بيفتح عند المستلمين',
    'رفعت التقرير، الرابط شغّال عند المستلمين',
    'رفعت التقرير، الرابط خربان عندي بس شغّال عند المستلمين',
    'رفعت التقرير، راجعت العرض، بس الملف تالف عند المستلمين',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  const failure = 'رفعت التقرير، بس الملف تالف عند المستلمين';
  assert.equal(prepareReply(db, incoming(2, failure)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  assert.equal(dueReminderCount(db, now), 1);
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, now), 1);
  prepareReply(db, incoming(3, 'أعدت إرسال التقرير والرابط شغال عند المستلمين'));
  assert.equal(dueReminderCount(db, now), 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, now), 0);
  prepareReply(db, incoming(4, failure));
  confirmReply(db, 4, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, now), 0);
});

test('the exact repeated report title binds an adjacent access failure to its delivery', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const sample = 'رفعت تقرير الحضور، والرابط الخاص بتقرير الحضور خربان';
  for (const text of [
    sample,
    'رفعت تقرير الحضور ورابط تقرير الحضور تالف عند المستلمين',
    'أرسلت تقرير المتابعة بس ملف تقرير المتابعة مقفول',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت تقرير الحضور، ورابط تقرير المتابعة خربان',
    'رفعت تقرير الحضور، ورابط التقرير خربان',
    'رفعت تقرير الحضور، ورابط تقرير الحضور الشهري خربان',
    'رفعت تقرير الحضور الشهري، ورابط تقرير الحضور خربان',
    'رفعت تقرير الحضور، وراجعت العرض، ورابط تقرير الحضور خربان',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  for (const text of [
    'رفعت تقرير الحضور، ورابط تقرير المتابعة ما بيفتح',
    'رفعت تقرير الحضور، ورابط التقرير ما بيفتح',
  ]) {
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
});

test('a report named before the passive verb still owns its adjacent broken link', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const failure = 'تقرير الحضور انبعت، والرابط الخاص بتقرير الحضور خربان';
  for (const text of [
    failure,
    'تقرير المتابعة انرفع بس ملف تقرير المتابعة تالف عند المستلمين',
    'التقرير انبعت، والرابط الخاص بالتقرير خربان',
    'الفيديو انرفع؛ لكن رابط الفيديو ما بيفتح لدى المستلمين',
    'انبعت تقرير الحضور، والرابط الخاص بتقرير الحضور خربان',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'تقرير الحضور انبعت، والرابط الخاص بتقرير المتابعة خربان',
    'تقرير الحضور انبعت، والرابط الخاص بالتقرير خربان',
    'تقرير الحضور انبعت، وراجعت العرض، ورابط تقرير الحضور خربان',
    'تقرير الحضور انبعت، ورابط تقرير الحضور شغال',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(replyOutcome('تقرير الحضور انبعت بكرا'), 'followup');
  assert.equal(prepareReply(db, incoming(2, failure)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
});

test('a passive report can connect its immediate access fault without a comma', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const sample = 'تقرير الحضور انبعت ورابط تقرير الحضور خربان';
  for (const text of [
    sample,
    'الفيديو انرفع والرابط خربان',
    'تقرير المتابعة انرفع فالملف تالف عند المستلمين',
    'التقرير انبعت و الملف اللي بعثته مش راضي يفتح',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'تقرير الحضور انبعت ورابط تقرير المتابعة خربان',
    'تقرير الحضور انبعت والرابط الثاني خربان',
    'تقرير الحضور انبعت والرابط شغال',
    'تقرير الحضور انبعت وراجعت العرض ورابط تقرير الحضور خربان',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  const future = 'تقرير الحضور انبعت بكرا ورابط تقرير الحضور خربان';
  assert.equal(replyOutcome(future), 'followup');
  assert.equal(reportsDeliveryAccessFailure(future), false);
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  assert.equal(confirmReply(db, 2, 1).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'following');
});

test('a conjunction without a comma can introduce a fault for a different named artifact', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const sample = 'رفعت التقرير ورابط الفيديو ما بيفتح';
  for (const text of [
    sample,
    'أرسلت العرض و الرابط الخاص بالتقرير لا يعمل عند المستلمين',
    'أرسلت الفيديو فملف العرض مش راضي يفتح',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  const same = 'رفعت التقرير ورابط التقرير ما بيفتح';
  assert.equal(reportsDeliveryAccessFailure(same), true);
  for (const text of [
    same, 'رفعت التقرير والرابط الثاني ما بيفتح',
    'رفعت التقرير رابط الفيديو ما بيفتح',
    'رفعت تقرير الحضور ورابط تقرير المتابعة ما بيفتح',
    'رفعت جزء من التقرير ورابط الفيديو ما بيفتح',
    'ما رفعت التقرير ورابط الفيديو ما بيفتح',
    'لو رفعت التقرير ورابط الفيديو ما بيفتح',
    'انبعت التقرير بكرا ورابط الفيديو ما بيفتح',
    'رفعت التقرير ورابط الفيديو ما بيفتح، وما رفعت التقرير كامل',
    'رفعت التقرير ورابط الفيديو ما بيفتح؟',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  assert.equal(confirmReply(db, 2, 1).outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('an explicit permission prompt is an access failure, not a completed delivery', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const prompt = 'رفعت التقرير، بس الرابط بيطلب صلاحية';
  for (const text of [
    prompt,
    'رفعت التقرير، بس الرابط بطلب صلاحية الدخول',
    'تم رفع التقرير؛ لكن الرابط الخاص بالتقرير يطلب صلاحية الوصول',
    'الملف اللي بعثته بيطلب إذن الوصول عند المستلمين',
    'الرابط بيطلب صلاحية',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، بس رابط الفيديو بيطلب صلاحية',
    'رفعت التقرير، الرابط يطلب إدخال الاسم',
    'رفعت التقرير، الرابط بيطلب كلمة السر وبعثتها',
    'رفعت التقرير، الرابط بطلب تسجيل الدخول',
    'أعدت إرسال التقرير والرابط شغال عند المستلمين',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(classify('الرابط بيطلب الاسم'), 'unknown');
  assert.equal(prepareReply(db, incoming(2, prompt)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  prepareReply(db, incoming(3, 'أعدت إرسال التقرير والرابط شغال عند المستلمين'));
  assert.equal(dueReminderCount(db, when), 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('a repeated video ordinal identifies the same adjacent access fault', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const sample = 'رفعت الفيديو الثاني، بس رابط الفيديو الثاني تالف';
  for (const text of [
    sample,
    'رفعت الفيديو الأول، بس رابط الفيديو الأول بيطلب صلاحية',
    'بعثت الفيديو الثاني وملف الفيديو الثاني تالف عند المستلمين',
    'تم رفع الفيديو الأول، لكن الرابط الخاص بالفيديو الأول لا يعمل',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const [text, outcome] of [
    ['رفعت الفيديو الأول، بس رابط الفيديو الثاني تالف', 'done'],
    ['رفعت الفيديو الثاني، بس رابط الفيديو الأول ما بيفتح', 'followup'],
    ['رفعت الفيديو، بس رابط الفيديو الثاني ما بيفتح', 'followup'],
    ['رفعت الفيديو الثاني، بس رابط الفيديو ما بيفتح', 'followup'],
    ['رفعت الفيديو الثاني، بس رابط الفيديو الثاني عشر تالف', 'done'],
    ['رفعت الفيديو الثاني عشر، بس رابط الفيديو الثاني تالف', 'done'],
    ['رفعت الفيديو الثاني، وراجعت العرض، ورابط الفيديو الثاني تالف', 'done'],
    ['رفعت جزء من الفيديو الثاني، ورابط الفيديو الثاني تالف', 'followup'],
  ]) {
    assert.equal(replyOutcome(text), outcome, text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  assert.equal(confirmReply(db, 2, 1).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'following');
});

test('an explicitly numbered video fault is separate from an exact report or slide delivery', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const sample = 'رفعت التقرير، بس رابط الفيديو الثاني ما بيفتح';
  for (const text of [
    sample,
    'رفعت التقرير ورابط الفيديو الثاني ما بيفتح',
    'رفعت الفيديو الثاني ورابط التقرير لا يعمل',
    'أرسلت العرض؛ لكن رابط الفيديو الأول ما بيفتح لدى المستلمين',
    'بعثت الفيديو الأول وملف العرض مش شغال',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  for (const text of [
    'رفعت الفيديو، بس رابط الفيديو الثاني ما بيفتح',
    'رفعت الفيديو الثاني، بس رابط الفيديو الأول ما بيفتح',
    'رفعت الفيديو الثاني، بس رابط الفيديو ما بيفتح',
    'رفعت الفيديو الثاني، بس رابط الفيديو الثاني ما بيفتح',
    'رفعت التقرير، بس رابط الفيديو الثاني عشر ما بيفتح',
    'رفعت التقرير، بس رابط الفيديو الثالث ما بيفتح',
    'رفعت تقرير الحضور، بس رابط الفيديو الثاني ما بيفتح',
    'ما رفعت التقرير ورابط الفيديو الثاني ما بيفتح',
    'رفعت جزء من التقرير ورابط الفيديو الثاني ما بيفتح',
    'انبعت التقرير بكرا ورابط الفيديو الثاني ما بيفتح',
    'رفعت التقرير، بس رابط الفيديو الثاني ما بيفتح، والرابط تبع التقرير ما بيفتح',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  assert.equal(reportsDeliveryAccessFailure('رفعت الفيديو الثاني، بس رابط الفيديو الثاني ما بيفتح'), true);
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  assert.equal(confirmReply(db, 2, 1).outcome, 'done');
  assert.equal(candidates(db, 'a')[0].status, 'done');
});

test('a visible request-access prompt qualifies only the adjacent file or link', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const sample = 'رفعت التقرير، بس الرابط بيطلع طلب وصول';
  for (const text of [
    sample,
    'الرابط بيطلع طلب وصول',
    'الملف اللي بعثته بطلع طلب وصول عند المستلمين',
    'رفعت التقرير، بس الرابط بيظهر طلب إذن الوصول',
    'تم رفع التقرير؛ لكن الرابط الخاص بالتقرير يظهر طلب إذن الوصول',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، بس رابط الفيديو الثاني بيطلع طلب وصول',
    'رفعت التقرير، بس الرابط بيطلع طلب تسجيل الدخول',
    'رفعت التقرير، الرابط بيظهر طلب كلمة السر',
    'رفعت التقرير، الرابط بيظهر طلب إدخال الاسم',
    'رفعت التقرير، الرابط بيظهر طلب وصول للتقرير السابق',
    'رفعت التقرير، راجعت العرض، والرابط بيطلع طلب وصول',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(classify('الرابط بيطلع طلب تسجيل الدخول'), 'unknown');
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  prepareReply(db, incoming(3, 'أعدت إرسال التقرير والرابط شغال عند المستلمين'));
  assert.equal(dueReminderCount(db, when), 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('an explicit access-denied screen remains a follow-up for the same attachment', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const sample = 'رفعت التقرير، بس الرابط بيطلع الوصول مرفوض';
  for (const text of [
    sample,
    'الرابط بيظهر الوصول مرفوض',
    'الملف اللي بعثته بطلع الوصول مرفوض عند المستلمين',
    'رفعت التقرير، بس الرابط بيظهر ما عندك صلاحية',
    'أرسلت التقرير والرابط الخاص بالتقرير يظهر ما عندك صلاحية الوصول',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، بس رابط الفيديو الثاني بيظهر الوصول مرفوض',
    'رفعت التقرير، بس رابط الفيديو الثاني بيظهر ما عندك صلاحية',
    'رفعت التقرير، الرابط بيظهر خطأ',
    'رفعت التقرير، الرابط بيطلع صفحة تسجيل الدخول',
    'رفعت التقرير، الرابط بيظهر الوصول مرفوض للملف القديم',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(classify('الرابط بيظهر خطأ'), 'unknown');
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  prepareReply(db, incoming(3, 'أعدت إرسال التقرير والرابط صار شغال'));
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('matched quotation pairs preserve an exact access screen without widening its meaning', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const sample = 'رفعت التقرير، بس الرابط بيظهر "الوصول مرفوض"';
  for (const text of [
    sample,
    'الرابط بيظهر «الوصول مرفوض»',
    'رفعت التقرير، الرابط بيطلع « طلب وصول »',
    'الملف اللي بعثته يظهر “ما عندك صلاحية الوصول” لدى المستلمين',
    'بعثت الفيديو الثاني لكن ملف الفيديو الثاني بيظهر “الوصول مرفوض”',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، بس رابط الفيديو الثاني بيظهر «الوصول مرفوض»',
    'رفعت التقرير، الرابط بيظهر «خطأ»',
    'رفعت التقرير، الرابط بيظهر «طلب تسجيل الدخول»',
    'رفعت التقرير، الرابط بيظهر «الوصول مرفوض"',
    'رفعت التقرير، الرابط بيظهر "الوصول مرفوض',
    'رفعت التقرير، الرابط بيظهر «الوصول مرفوض للملف القديم»',
    'رفعت التقرير، راجعت العرض، والرابط بيظهر «الوصول مرفوض»',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(classify('الرابط بيظهر «خطأ»'), 'unknown');
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  assert.equal(confirmReply(db, 2, 1).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'following');
});

test('a colon can introduce an exact permission screen without changing attachment scope', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const sample = 'رفعت التقرير، الرابط بيظهر: «الوصول مرفوض»';
  for (const text of [
    sample,
    'الرابط بيظهر: "طلب وصول"',
    'رفعت التقرير والرابط بيظهر:طلب وصول',
    'الملف الذي أرسلته يظهر : “ما عندك صلاحية” عند المستلمين',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، بس رابط الفيديو الثاني بيظهر: «الوصول مرفوض»',
    'رفعت التقرير، الرابط بيظهر: «خطأ»',
    'رفعت التقرير، الرابط بيظهر: «طلب تسجيل الدخول»',
    'رفعت التقرير، الرابط بيظهر: «الوصول مرفوض"',
    'رفعت التقرير، الرابط بيظهر:: طلب وصول',
    'رفعت التقرير، الرابط بيظهر: «الوصول مرفوض للملف القديم»',
    'رفعت التقرير، راجعت العرض، والرابط بيظهر: «الوصول مرفوض»',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  assert.equal(confirmReply(db, 2, 1).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'following');
});

test('exact English permission screens are follow-ups when quoted or reported in Arabic', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const sample = 'رفعت التقرير، بس الرابط بيطلع “Access denied”';
  for (const text of [
    sample,
    'الرابط بيطلع “Access denied”',
    'رفعت التقرير، الرابط بيظهر: “You need access”',
    'رفعت التقرير، الرابط بيظهر "Request access"',
    'الملف اللي بعثته بيظهر: «ACCESS DENIED» عند المستلمين',
    'الفيديو انرفع والملف بيظهر Request Access',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، بس رابط الفيديو الثاني بيظهر “Access denied”',
    'رفعت التقرير، الرابط بيظهر “Sign in”',
    'رفعت التقرير، الرابط بيظهر “Error”',
    'رفعت التقرير، الرابط بيظهر “Request access to the old file”',
    'رفعت التقرير، الرابط بيظهر “You need accessibility”',
    'رفعت التقرير، الرابط بيظهر “Access denied"',
    'رفعت التقرير، راجعت الفيديو، والرابط بيظهر “Access denied”',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(classify('Access denied'), 'unknown');
  assert.equal(classify('الرابط بيظهر “Sign in”'), 'unknown');
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  prepareReply(db, incoming(3, 'أعدت إرسال التقرير والرابط شغال'));
  assert.equal(dueReminderCount(db, when), 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('permission repairs to a named link do not complete a future resend', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const future = 'عدلت صلاحية رابط التقرير وبعدين أعدت إرسال التقرير بكرا';
  const past = 'عدلت صلاحية رابط التقرير، وبعدها أعدت إرسال التقرير';
  for (const text of [
    future,
    'عدّلت صلاحية رابط التقرير وبرسله بكرا',
    'عدلت صلاحية رابط التقرير',
    'عدلت صلاحية ملف الفيديو وبعدين رح أبعث الفيديو',
    'عدلت صلاحية رابط التقرير، وبعدين أرسلت كلمة السر',
    'عدلت صلاحية رابط الملف، وبعدين رفعت جزء من التقرير',
    'عدّلت صلاحية رابط التقرير وبعدين أعدت إرسال التقرير إذا طلبت',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [past, 'فعّلت صلاحية الوصول لملف الفيديو؛ وبعدها أعدت إرسال الفيديو']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  assert.equal(classify('يرجى تعديل صلاحية رابط التقرير'), 'request');
  assert.equal(classify('عدلت صلاحية رابط التقرير القديم'), 'unknown');
  assert.equal(prepareReply(db, incoming(2, future)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  assert.equal(prepareReply(db, incoming(3, past)).outcome, 'done');
  assert.equal(dueReminderCount(db, when), 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('a named link working again is not itself a resend', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const fixed = 'رابط التقرير اللي بعثته صار شغّال';
  const tomorrow = 'رابط التقرير اللي بعثته صار شغال، وبعدين أعدت إرسال التقرير بكرا';
  for (const text of [
    fixed,
    tomorrow,
    'رابط التقرير صار شغال',
    'ملف الفيديو اللي رفعته صار يفتح وبعدين أعدت إرسال الفيديو بكرا',
    'رابط تقرير الحضور عاد يعمل، وبعدين أرسلت كلمة السر',
    'رابط التقرير صار شغال، وبعدين رفعت جزء من التقرير',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  const past = 'رابط التقرير صار شغال، وبعدها أعدت إرسال التقرير';
  assert.equal(classify(past), 'reply');
  assert.equal(replyOutcome(past), 'done');
  assert.equal(classify('رابط التقرير القديم صار شغال'), 'unknown');
  assert.equal(classify('يرجى فتح رابط التقرير'), 'request');
  assert.equal(prepareReply(db, incoming(2, fixed)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(prepareReply(db, incoming(3, tomorrow)).outcome, 'followup');
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  assert.equal(prepareReply(db, incoming(4, past)).outcome, 'done');
  assert.equal(dueReminderCount(db, when), 1);
  confirmReply(db, 4, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('a standalone fault on a named link or file goes to reply review', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const sample = 'ملف الفيديو اللي رفعته تالف';
  for (const text of [
    sample,
    'رابط التقرير خربان',
    'رابط التقرير اللي بعثته ما بيفتح',
    'رابط تقرير الحضور بيظهر: “Access denied”',
    'وملف التقرير الذي أرسلته بيطلب صلاحية عند المستلمين',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رابط التقرير القديم خربان',
    'رابط التقرير بيظهر “Sign in”',
    'رابط التقرير بيطلب إدخال الاسم',
    'ملف الفيديو بيظهر طلب كلمة السر',
  ]) {
    assert.equal(classify(text), 'unknown', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(classify('يرجى إرسال رابط التقرير'), 'request');
  assert.equal(reportsDeliveryAccessFailure('رابط التقرير صار شغال'), false);
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  prepareReply(db, incoming(3, 'أعدت إرسال الفيديو والرابط شغّال'));
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  prepareReply(db, incoming(4, sample));
  confirmReply(db, 4, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('terminal punctuation stays inside an exact quoted permission-screen message', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const sample = 'رفعت التقرير، الرابط بيظهر «الوصول مرفوض.»';
  for (const text of [
    sample,
    'رابط التقرير بيظهر “Access denied!”',
    'رفعت التقرير، الرابط بيظهر: «طلب وصول!»',
    'أرسلت الفيديو والرابط بيظهر "You need access." عند المستلمين',
    'رفعت التقرير، الرابط بيظهر «الوصول مرفوض».',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، الرابط بيظهر «خطأ!»',
    'رفعت التقرير، الرابط بيظهر «الوصول مرفوض للملف القديم!»',
    'رفعت التقرير، الرابط بيظهر «الوصول مرفوض!"',
    'رفعت التقرير، الرابط بيظهر «الوصول مرفوض!!»',
    'رفعت التقرير، راجعت العرض، والرابط بيظهر «الوصول مرفوض.»',
    'رفعت التقرير، بس رابط الفيديو الثاني بيظهر «ما عندك صلاحية!»',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  const question = 'رفعت التقرير، الرابط بيظهر «الوصول مرفوض؟»';
  assert.equal(replyOutcome(question), 'followup');
  assert.equal(reportsDeliveryAccessFailure(question), false);
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  assert.equal(confirmReply(db, 2, 1).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=2').get().original_text, sample);
});

test('standalone faults and restorations preserve the exact first or second video label', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const sample = 'ملف الفيديو الأول اللي رفعته تالف';
  for (const text of [
    sample, 'رابط الفيديو الثاني بيظهر: “Access denied.”', 'رابط الفيديو الأول خربان عند المستلمين',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رابط الفيديو الثاني صار شغال',
    'رابط الفيديو الأول اللي بعثته صار شغال، وبعدين أعدت إرسال الفيديو الأول بكرا',
    'ملف الفيديو الثاني صار يفتح، وبعدين أرسلت كلمة السر',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  for (const text of [
    'رابط الفيديو الثالث خربان', 'رابط الفيديو الثاني عشر تالف', 'رابط الفيديو الثاني بيظهر “Sign in”',
  ]) {
    assert.equal(classify(text), 'unknown', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(classify('يرجى إرسال رابط الفيديو الثاني'), 'request');
  assert.equal(replyOutcome('رفعت الفيديو، بس رابط الفيديو الثاني ما بيفتح'), 'followup');
  const past = 'رابط الفيديو الأول صار شغال، وبعدها أعدت إرسال الفيديو الأول';
  assert.equal(classify(past), 'reply');
  assert.equal(replyOutcome(past), 'done');
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(dueReminderCount(db, when), 1);
  prepareReply(db, incoming(3, past));
  assert.equal(dueReminderCount(db, when), 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  prepareReply(db, incoming(4, sample));
  confirmReply(db, 4, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('numbered video permission updates leave promised resends in follow-up', t => {
  const { db, incoming } = fixture(t);
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const future = 'عدلت صلاحية رابط الفيديو الثاني وبعدين أعدت إرسال الفيديو الثاني بكرا';
  const past = 'فعّلت صلاحية الوصول لملف الفيديو الأول؛ وبعدها أعدت إرسال الفيديو الأول';
  for (const text of [
    future,
    'عدلت صلاحية رابط الفيديو الأول',
    'عدلت صلاحية رابط الفيديو الثاني وبرسله بكرا',
    'عدلت صلاحية ملف الفيديو الأول وبعدين أرسلت كلمة السر',
    'عدلت صلاحية رابط الفيديو الثاني وبعدها رفعت جزء من الفيديو الثاني',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  assert.equal(classify(past), 'reply');
  assert.equal(replyOutcome(past), 'done');
  assert.equal(classify('يرجى تعديل صلاحية رابط الفيديو الثاني'), 'request');
  assert.equal(classify('عدلت صلاحية رابط الفيديو الثاني عشر'), 'unknown');
  assert.equal(prepareReply(db, incoming(2, future)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  const resent = 'عدلت صلاحية رابط الفيديو الثاني، وبعدها أعدت إرسال الفيديو الثاني';
  assert.equal(prepareReply(db, incoming(3, resent)).outcome, 'done');
  assert.equal(dueReminderCount(db, when), 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('explicit recipient unavailability prevents a delivery proposal for the same file', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const sample = 'رفعت التقرير، بس الرابط غير متاح عند المستلمين';
  for (const text of [
    sample,
    'رابط التقرير غير متاح عند المستلمين',
    'رفعت التقرير، لكن رابط التقرير غير متاح لدى المستلمين',
    'ملف الفيديو الثاني اللي رفعته غير متاح عند المستلمين',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير ورابط الفيديو الثاني غير متاح عند المستلمين',
    'رفعت التقرير، الرابط غير متاح عندي بس شغال عند المستلمين',
    'رفعت التقرير، الرابط كان غير متاح وصار شغال',
    'رفعت التقرير، الرابط غير متاح',
    'رفعت التقرير، الرابط متاح عند المستلمين',
    'رفعت التقرير، راجعت العرض، ورابط العرض غير متاح عند المستلمين',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(classify('غير متاح عند المستلمين'), 'unknown');
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  prepareReply(db, incoming(3, 'أعدت إرسال التقرير والرابط صار شغال'));
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  prepareReply(db, incoming(4, sample));
  confirmReply(db, 4, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('lack of recipient permission warns for the named attachment, not another file', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const sample = 'رفعت التقرير، بس الرابط المستلمين ما عندهم صلاحية';
  for (const text of [
    sample,
    'رابط التقرير ما عند المستلمين صلاحية',
    'رفعت التقرير، بس رابط التقرير ما عند المستلمين صلاحية الوصول',
    'ملف الفيديو الأول المستلمين ما عندهم صلاحية الدخول',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، بس رابط الفيديو الثاني ما عند المستلمين صلاحية',
    'رفعت التقرير ورابط العرض المستلمين ما عندهم صلاحية',
    'رفعت التقرير، الرابط المستلمين عندهم صلاحية',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  for (const text of [
    'رفعت التقرير، الرابط ما عندي صلاحية',
    'رفعت التقرير، الرابط ما عند المستلمين صلاحية للملف القديم',
    'رفعت التقرير، الرابط كان ما عند المستلمين صلاحية وهسا شغال',
  ]) assert.equal(reportsDeliveryAccessFailure(text), false, text);
  assert.equal(classify('المستلمين ما عندهم صلاحية'), 'unknown');
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(dueReminderCount(db, when), 1);
  prepareReply(db, incoming(3, 'أعدت إرسال التقرير والرابط شغّال عند المستلمين'));
  assert.equal(dueReminderCount(db, when), 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('explicit English no-permission text is an access fault only for its attachment', t => {
  const { db, incoming } = fixture(t);
  const { reportsDeliveryAccessFailure } = require('../src/replies');
  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  const sample = 'رفعت التقرير، بس الرابط بيظهر “You do not have permission”';
  for (const text of [
    sample,
    'رابط التقرير بيظهر: “You do not have permission”',
    'رفعت التقرير، الرابط بيظهر: "You don\'t have permission."',
    'ملف الفيديو الثاني بيظهر: «YOU DON’T HAVE PERMISSION!»',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت التقرير، بس رابط الفيديو الثاني بيظهر “You do not have permission”',
    'رفعت التقرير، الرابط بيظهر “You have permission”',
    'رفعت التقرير، الرابط بيظهر “Sign in”',
    'رفعت التقرير، الرابط بيظهر “You do not have permission to delete this file”',
    'رفعت التقرير، الرابط بيظهر “You don’t have permission to edit”',
    'رفعت التقرير، الرابط بيظهر “You do not have permission"',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(classify('You do not have permission'), 'unknown');
  assert.equal(prepareReply(db, incoming(2, sample)).outcome, 'followup');
  assert.equal(candidates(db, 'a')[0].status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  prepareReply(db, incoming(3, 'أعدت إرسال التقرير والرابط شغال'));
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});


test('an upload that stopped halfway is a follow-up until the same file is reuploaded', t => {
  const { db, incoming } = fixture(t);
  for (const text of [
    'خلصت التسجيل بس لسه ما رفعت الملف',
    'رفعت الملف بس التحميل وقف بالنص',
    'رفعت التقرير، بس الرفع توقف في المنتصف',
    'تم رفع التقرير لكن رفع التقرير انقطع قبل ما يكتمل',
    'رفعت التقرير، الرفع وقف بالنص، وبعدين أعدت رفع العرض',
    'رفعت التقرير، الرفع وقف بالنص، وبعدين رح أعيد رفع التقرير',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت الملف',
    'رفعت التقرير لكن رفع العرض وقف بالنص',
    'رفعت التقرير، الرفع وقف بالنص، وبعدين أعدت رفع التقرير',
  ]) assert.equal(replyOutcome(text), 'done', text);

  const interrupted = prepareReply(db, incoming(2, 'رفعت التقرير لكن الرفع وقف بالنص'));
  assert.equal(interrupted.candidate_id, 1);
  confirmReply(db, 2, 1);
  const status = () => db.prepare('SELECT status FROM tasks WHERE id=1').get().status;
  assert.equal(status(), 'following');
  const retry = prepareReply(db, incoming(3, 'رفعت التقرير، الرفع وقف بالنص، وبعدين أعدت رفع التقرير'));
  assert.equal(retry.candidate_id, 1);
  assert.equal(status(), 'following');
  confirmReply(db, 3, 1);
  assert.equal(status(), 'done');
});

test('an explicit send failure keeps the task open until the same report is resent and confirmed', t => {
  const { db, incoming } = fixture(t);
  const failed = 'أرسلت التقرير بس الإرسال فشل';
  for (const text of [
    failed,
    'تم إرسال تقرير الحضور لكن فشل إرسال تقرير الحضور',
    'بعثت التقرير بس رجعتلي رسالة فشل الإرسال',
    'أرسلت التقرير، الإرسال فشل، وبعدين أعدت إرسال العرض',
    'أرسلت التقرير، الإرسال فشل، وبعدين رح أعيد إرسال التقرير',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'أرسلت التقرير',
    'أرسلت تقرير الحضور لكن فشل إرسال تقرير التقييم',
    'أرسلت التقرير، الإرسال فشل، وبعدين أعدت إرسال التقرير',
  ]) assert.equal(replyOutcome(text), 'done', text);

  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  assert.equal(prepareReply(db, incoming(2, failed)).candidate_id, 1);
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(dueReminderCount(db, when), 1);
  assert.equal(prepareReply(db, incoming(3, 'أعدت إرسال التقرير')).candidate_id, 1);
  assert.equal(dueReminderCount(db, when), 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('a failed send without a report name remains open until an explicit resend is confirmed', t => {
  const { db, incoming } = fixture(t);
  const failed = 'أرسلته بس الإرسال فشل';
  const resent = 'أرسلته، الإرسال فشل، وبعدين أرسلته من جديد';
  for (const text of [
    failed, 'بعثتها لكن الإرسال فشل', 'التقرير أرسلته بس الإرسال فشل', 'تم الإرسال بس الإرسال فشل',
    'أرسلته، الإرسال فشل، وبعدين رح أرسله من جديد',
    'أرسلته، الإرسال فشل، وبعدين أرسلت العرض',
    'أرسلته، الإرسال فشل، وبعدين أرسلتها من جديد',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'أرسلته', 'أرسلته بس فشل إرسال العرض', resent, 'بعثتها، الإرسال فشل، وبعدها بعثتها من جديد',
  ]) assert.equal(replyOutcome(text), 'done', text);

  const { dueReminderCount } = require('../src/reminders');
  const when = new Date('2026-05-10T09:00:00.000Z');
  db.exec("UPDATE tasks SET due_at='2026-05-10T08:59:00.000Z' WHERE id=1");
  assert.equal(prepareReply(db, incoming(2, failed)).outcome, 'followup');
  confirmReply(db, 2, 1);
  assert.equal(candidates(db, 'a')[0].status, 'following');
  assert.equal(prepareReply(db, incoming(3, resent)).outcome, 'done');
  assert.equal(dueReminderCount(db, when), 1);
  confirmReply(db, 3, 1);
  assert.equal(candidates(db, 'a')[0].status, 'done');
  assert.equal(dueReminderCount(db, when), 0);
});

test('a self-correction that withdraws delivery is follow-up, not completion', t => {
  const { db, incoming } = fixture(t);
  for (const text of [
    'رفعت التقرير، قصدي جهزته بس',
    'رفعت التقرير، تصحيح: الرفع بكرا',
    'رفعت التقرير، قصدي المسودة بس',
    'أرسلت الملف، أقصد حضرته فقط',
    'رفعته، قصدي بس جهزته',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  assert.equal(replyOutcome('خلصت تجهيز التقرير، وببعتلك إياه بكرا'), 'followup');
  for (const text of ['رفعت التقرير', 'رفعت التقرير، قصدي رفعته على المجلد الصحيح',
    'رفعت التقرير، قصدي جهزت العرض فقط', 'رفعت التقرير، قصدي جهزته بس، وبعدها أعدت رفع التقرير']) {
    assert.equal(replyOutcome(text), 'done', text);
  }
  prepareReply(db, incoming(2, 'رفعت التقرير، قصدي جهزته بس'));
  confirmReply(db, 2, 1);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'following');
  prepareReply(db, incoming(3, 'رفعت التقرير'));
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'following');
  confirmReply(db, 3, 1);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'done');
});

test('a dated Palestinian delivery promise stays a follow-up and not a new request', t => {
  const { db, incoming } = fixture(t);
  const promises = ['ببعتلك التقرير بكرا', 'برفع التقرير الخميس', 'بسلم الملف يوم الجمعة',
    'تمام، وببعتلك تقرير الحضور بكرا', 'أنا برفع العرض السبت'];
  for (const text of promises) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of ['برفع التقرير', 'برفع التقرير يوميًا', 'ببعتلك رابط الاجتماع بكرا']) {
    assert.equal(classify(text), 'unknown', text);
  }
  assert.equal(classify('ابعتلي التقرير بكرا'), 'request');
  assert.equal(classify('بعثت التقرير'), 'reply');
  assert.equal(replyOutcome('بعثت التقرير'), 'done');
  const reply = prepareReply(db, incoming(2, promises[0]));
  assert.equal(reply.candidate_id, 1);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'waiting');
  confirmReply(db, 2, 1);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'following');
});

test('last confirmed reply uses forwarding time when the original has no clock or zone', t => {
  const { db, incoming } = fixture(t);
  incoming(2, 'تم إرسال التقرير', 'a', '2026-05-10T09:00:00Z', '2026-05-10T10:00:00Z');
  incoming(3, 'سؤال قديم', 'a', '2026-05-10T18:00:00', '2026-05-10T08:00:00Z');
  incoming(4, 'أرسلت المرفق أيضًا', 'a', '2026-05-10', '2026-05-10T12:00:00Z');
  for (const id of [2, 3, 4]) confirmReply(db, id, 1);
  const task = () => db.prepare('SELECT last_reply_id,status FROM tasks WHERE id=1').get();
  assert.deepEqual({ ...task() }, { last_reply_id: 4, status: 'done' });
  db.exec(`UPDATE tasks SET last_reply_id=3 WHERE id=1;
    INSERT OR REPLACE INTO settings(key,value) VALUES('last_reply_same_trainer_v4','1');
    DELETE FROM settings WHERE key IN ('last_reply_same_trainer_v5','export_pending');`);
  const read = () => db.prepare("SELECT task_id,review FROM messages WHERE id IN (2,3,4) ORDER BY id").all();
  const before = read();
  initSchema(db);
  assert.deepEqual({ ...task() }, { last_reply_id: 4, status: 'done' });
  assert.deepEqual(read(), before);
  const pending = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
  assert.equal(pending(), '1');
  initSchema(db);
  assert.equal(pending(), '1');
});

test('confirming a reply reads one task summary rather than materializing its confirmed history', t => {
  const { db, incoming } = fixture(t);
  db.exec(`WITH RECURSIVE history(id) AS (VALUES(10) UNION ALL SELECT id+1 FROM history WHERE id < 3010)
    INSERT INTO messages(id,message_key,trainer_id,original_text,received_at,type,review,task_id,outcome)
    SELECT id,'history:'||id,'a','متابعة تجريبية','2026-05-09T10:00:00Z','reply','confirmed',1,'followup' FROM history;
    INSERT INTO messages(id,message_key,trainer_id,original_text,received_at,type,review,task_id,outcome)
    VALUES(3011,'wrong-trainer','b','تم التسليم','2026-05-11T10:00:00Z','reply','confirmed',1,'done');`);
  incoming(2, 'لسه ما أرسلت التقرير', 'a', '2026-05-10T09:00:00Z');
  incoming(3, 'تم إرسال التقرير', 'a', '2026-05-08T09:00:00Z');
  let summaries = 0;
  const bounded = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes('ORDER BY') || !sql.includes('reply.id')) return statement;
    return {
      all() { assert.fail('must not collect every confirmed reply'); },
      get(...parameters) { summaries++; return statement.get(...parameters); },
    };
  } };
  const state = () => ({ ...db.prepare('SELECT status,last_reply_id FROM tasks WHERE id=1').get() });
  confirmReply(bounded, 2, 1);
  assert.deepEqual(state(), { status: 'following', last_reply_id: 2 });
  confirmReply(bounded, 3, 1);
  assert.deepEqual(state(), { status: 'done', last_reply_id: 2 });
  assert.equal(summaries, 2);
});
