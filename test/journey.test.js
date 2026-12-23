'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openDb, loadTrainers } = require('../src/db');
const { handleUpdate, deliverCard } = require('../src/bot');
const { dueReminderCount, sendReminders } = require('../src/reminders');
const { parsePendingRequest, sendOpenTasks, sendSummary } = require('../src/summary');
const { sheetRecordsByMonth } = require('../src/trainer-sheet-data');

function fixture(t, now) {
  const db = openDb();
  t.after(() => db.close());
  loadTrainers(db, [{ id: 'a', name: 'أحمد', telegram_id: 42 }, { id: 'b', name: 'سامي', telegram_id: 43 }]);
  const cards = new Map();
  const chat = { type: 'private', id: 11 };
  const config = { chatId: '11', coordinatorId: '11' };
  const api = {
    async card(id, card) {
      const key = id || 1000 + cards.size;
      cards.set(key, card);
      return key;
    },
    async answer() {},
  };
  const update = u => handleUpdate(db, u, config, api, now);
  const forward = (id, text, author = 11, originalDate = 1736157600) => update({ message: {
    chat, from: { id: 11 }, message_id: id, date: 1736334000, text,
    forward_origin: { type: 'user', sender_user: { id: author }, date: originalDate },
  } });
  const press = (key, label) => {
    const btn = cards.get(key).reply_markup.inline_keyboard.flat().find(b => b.text.includes(label));
    assert.ok(btn, 'missing button ' + label);
    return update({ callback_query: { id: 'q', from: { id: 11 }, data: btn.callback_data, message: { message_id: key, chat } } });
  };
  return { db, cards, forward, press, update, chat, api };
}

test('an older card records its own trainer, due date and confirmed reply', async t => {
  const { cards, forward, press, update, chat } = fixture(t);
  await forward(1, 'يرجى إرسال تقرير الحضور بكرا الساعة ٥');
  await forward(2, 'ملاحظة للاجتماع', 43);
  await update({ message: { chat, from: { id: 11 }, message_id: 3, text: '#أحمد', reply_to_message: { message_id: 1000 } } });
  assert.match(cards.get(1000).text, /أحمد/);
  assert.match(cards.get(1001).text, /سامي/);
  await press(1000, 'مساء');
  assert.match(cards.get(1000).text, /2025-01-07 17:00/);
  await forward(4, 'تم الإرسال', 42);
  assert.match(cards.get(1002).text, /بانتظار التأكيد/);
  await press(1002, 'تأكيد الربط');
  assert.match(cards.get(1002).text, /أبلغ بالإنجاز/);
  await forward(4, 'تم الإرسال', 42);
  assert.equal(cards.size, 3);
});

test('a midnight task only starts reminders after choosing the date on its card', async t => {
  const now = new Date('2024-12-31T12:00:00Z');
  const { db, cards, forward, press } = fixture(t, now);
  await forward(1, 'يرجى إرسال تقرير الحضور اليوم الساعة الثانية عشرة ليلًا', 42, now.getTime() / 1000);
  assert.match(cards.get(1000).text, /أيّ منتصف ليل تقصد/u);
  assert.equal(db.prepare('SELECT due_at FROM tasks WHERE id=1').get().due_at, null);
  const sent = [];
  const remind = iso => sendReminders(db, new Date(iso), async (text, replyTo) => { sent.push({ text, replyTo }); });
  await remind('2024-12-31T21:59:00Z');
  assert.equal(sent.length, 0);

  await press(1000, 'نهاية اليوم · 2025-01-01 00:00');
  assert.match(cards.get(1000).text, /الموعد: 2025-01-01 00:00/u);
  await remind('2024-12-31T21:59:59Z');
  assert.equal(sent.length, 0);
  await remind('2024-12-31T22:00:00Z');
  await remind('2024-12-31T22:01:00Z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1000);
  assert.match(sent[0].text, /الموعد: 2025-01-01 00:00 بتوقيت القدس/u);
});

test('an unfinished deadline move across Jerusalem New Year keeps the saved deadline active', async t => {
  const now = new Date('2026-12-31T20:00:00Z');
  const { db, forward, press, update, chat } = fixture(t, now);
  const state = () => db.prepare('SELECT due_at,due_draft,last_reminder_for,status FROM tasks WHERE id=1').get();
  const reply = (message_id, text) => update({ message: { chat, from: { id: 11 }, message_id, text,
    reply_to_message: { message_id: 1000 } } });
  const original = '2026-12-31T21:59:00.000Z';
  const replacement = '2027-01-01T16:00:00.000Z';
  await forward(1, 'أرسل تقرير الحضور يوم ٢٠٢٦-١٢-٣١ الساعة ٢٣:٥٩', 42, now.getTime() / 1000);
  await press(1000, 'تعديل الموعد');
  await press(1000, '2027-01-01');
  const pending = state();
  assert.equal(pending.due_at, original);
  assert.equal(JSON.parse(pending.due_draft).day, '2027-01-01');

  const summaries = [], reminders = [];
  const summary = iso => sendSummary(db, new Date(iso), async page => summaries.push(page));
  const remind = iso => sendReminders(db, new Date(iso), async (text, replyTo) => reminders.push({ text, replyTo }));
  await summary('2026-12-31T21:59:59Z');
  await summary('2026-12-31T22:00:00Z');
  assert.equal(summaries.length, 1, 'midnight does not resend the previous summary or start the new one early');
  assert.equal(dueReminderCount(db, new Date('2026-12-31T22:00:00Z')), 1);
  await remind('2026-12-31T22:00:00Z');
  await remind('2026-12-31T22:01:00Z');
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].replyTo, 1000);
  assert.match(reminders[0].text, /الموعد: 2026-12-31 23:59 بتوقيت القدس/u);
  assert.doesNotMatch(reminders[0].text, /2027-01-01/u);

  await summary('2027-01-01T15:00:00Z');
  assert.equal(summaries.length, 2);
  for (const page of summaries) {
    const rows = page.split('\n').filter(line => line.startsWith('• '));
    assert.equal(rows.length, 1);
    assert.match(rows[0], /2026-12-31 23:59 \(متأخر\) · تعديل الموعد بانتظار الاختيار · #1$/u);
    assert.doesNotMatch(rows[0], /2027-01-01/u);
  }
  assert.deepEqual({ ...state() }, { ...pending, last_reminder_for: original });

  now.setTime(Date.parse('2027-01-01T15:05:00Z'));
  await reply(2, '١٨:٠٠');
  assert.deepEqual({ ...state() }, {
    due_at: replacement, due_draft: null, last_reminder_for: original, status: 'waiting',
  });
  await summary('2027-01-01T15:06:00Z');
  assert.equal(summaries.length, 2, 'saving the new date does not resend the daily summary');
  await remind('2027-01-01T15:59:59Z');
  assert.equal(reminders.length, 1);
  await remind(replacement);
  await remind('2027-01-01T16:01:00Z');
  assert.equal(reminders.length, 2);
  assert.equal(reminders[1].replyTo, 1000);
  assert.match(reminders[1].text, /الموعد: 2027-01-01 18:00 بتوقيت القدس/u);
  assert.equal(state().last_reminder_for, replacement);
});

test('a reopened deadline edit distinguishes a past draft day from the saved deadline', async t => {
  const now = new Date('2026-12-30T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const task = () => db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get();
  const original = '2026-12-30T15:00:00.000Z';
  await forward(1, 'أرسل تقرير الحضور يوم ٢٠٢٦-١٢-٣٠ الساعة ١٧:٠٠', 42, now.getTime() / 1000);
  await press(1000, 'تعديل الموعد');
  await press(1000, '2026-12-31');
  const pending = task();
  assert.equal(pending.due_at, original);
  assert.equal(JSON.parse(pending.due_draft).day, '2026-12-31');

  now.setTime(Date.parse('2027-01-01T08:00:00Z'));
  api.send = async () => {};
  const report = [];
  const message = { chat, from: { id: 11 }, message_id: 2, text: '/pending توضيح الموعد' };
  await sendOpenTasks(db, now, message, parsePendingRequest(message), async page => report.push(page));
  assert.equal(report.length, 1);
  assert.match(report[0], /2026-12-30 17:00 \(متأخر\).*\/task 1/u);
  assert.doesNotMatch(report[0], /2026-12-31/u);

  await update({ message: { ...message, message_id: 3, text: '/task 1' } });
  assert.match(cards.get(1000).text, /^الموعد: 2026-12-30 17:00$/mu);
  assert.match(cards.get(1000).text, /^اليوم المختار \(لم يُحفظ\): 2026-12-31 بتوقيت القدس$/mu);
  assert.deepEqual(task(), pending);
  assert.equal(dueReminderCount(db, now), 1);

  await press(1000, 'تغيير اليوم');
  assert.doesNotMatch(cards.get(1000).text, /اليوم المختار/u);
  await press(1000, '2027-01-01');
  assert.match(cards.get(1000).text, /^اليوم المختار \(لم يُحفظ\): 2027-01-01 بتوقيت القدس$/mu);
  assert.equal(task().due_at, original);
  await update({ message: { chat, from: { id: 11 }, message_id: 4, text: '١٧:٣٠',
    date: now.getTime() / 1000, reply_to_message: { message_id: 1000 } } });
  assert.match(cards.get(1000).text, /^الموعد: 2027-01-01 17:30$/mu);
  assert.doesNotMatch(cards.get(1000).text, /اليوم المختار/u);
  assert.deepEqual({ ...task() }, { due_at: '2027-01-01T15:30:00.000Z', due_draft: null, last_reminder_for: null });
  assert.equal(dueReminderCount(db, now), 0);
});

test('the coordinator can opt out of the first deadline and set one later', async t => {
  const now = new Date('2025-01-08T10:00:00Z');
  const { db, cards, forward, press, update, chat } = fixture(t, now);
  const task = () => ({ ...db.prepare('SELECT due_at,due_draft,due_cleared,status FROM tasks WHERE id=1').get() });
  const title = 'يرجى إرسال تقرير الحضور اليوم الساعة الثانية عشرة ليلًا';
  await forward(1, title, 42, now.getTime() / 1000);
  const oldChoice = cards.get(1000).reply_markup.inline_keyboard.flat().find(button => button.text.startsWith('نهاية اليوم'));
  assert.ok(oldChoice);
  assert.ok(task().due_draft);
  db.prepare("DELETE FROM settings WHERE key='export_pending'").run();
  await press(1000, 'ترك التكليف بلا موعد');
  assert.deepEqual(task(), { due_at: null, due_draft: null, due_cleared: 1, status: 'waiting' });
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get(), undefined);

  await update({ callback_query: { id: 'stale', from: { id: 11 }, data: oldChoice.callback_data,
    message: { message_id: 1000, chat } } });
  await forward(1, title, 42, now.getTime() / 1000);
  await press(1000, 'تعديل المدرب');
  await press(1000, 'سامي');
  await press(1000, 'تأكيد التعديل');
  assert.deepEqual(task(), { due_at: null, due_draft: null, due_cleared: 1, status: 'waiting' });
  assert.match(cards.get(1000).text, /المدرب: سامي/u);

  await press(1000, 'تحديد الموعد');
  await press(1000, '2025-01-09');
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٦:٣٠',
    reply_to_message: { message_id: 1000 } } });
  assert.deepEqual(task(), { due_at: '2025-01-09T14:30:00.000Z', due_draft: null, due_cleared: 0, status: 'waiting' });
});

test('a task card does not show a stale last-reply pointer belonging to another trainer or task', async t => {
  const { db, cards, forward, press, api } = fixture(t);
  await forward(1, 'يرجى إرسال تقرير الحضور', 42);
  await forward(2, 'تم الإرسال', 42);
  await press(1001, 'تأكيد الربط');
  await deliverCard(db, api, 1);
  assert.match(cards.get(1000).text, /آخر ردّ مؤكّد: تم الإرسال/u);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,original_text,type,review,task_id,received_at) VALUES
    (3,'test:3','b','محتوى خاص لمدرب آخر','reply','confirmed',1,'2025-01-08T10:00:00Z'),
    (4,'test:4','a','رد على تكليف آخر','reply','confirmed',99,'2025-01-08T10:00:00Z'),
    (5,'test:5','a','رد غير مؤكد','reply','pending',1,'2025-01-08T10:00:00Z');`);
  for (const id of [3, 4, 5]) {
    db.prepare('UPDATE tasks SET last_reply_id=? WHERE id=1').run(id);
    await deliverCard(db, api, 1);
    assert.doesNotMatch(cards.get(1000).text, /آخر ردّ مؤكّد|محتوى خاص|رد على تكليف آخر|رد غير مؤكد/u);
    assert.equal(db.prepare('SELECT last_reply_id FROM tasks WHERE id=1').get().last_reply_id, id);
  }
});

test('channel and chat forwards show a source hint without identifying a trainer', async t => {
  const { db, cards, update, chat } = fixture(t);
  const forwarded = [
    { type: 'channel', chat: { id: -1001, title: 'قناة التدريب' }, message_id: 781 },
    { type: 'chat', sender_chat: { id: -1002, title: 'أحمد' } },
  ];
  for (const [i, origin] of forwarded.entries()) {
    const source = (origin.chat ?? origin.sender_chat).title;
    const caption = '  يرجى إرسال تقرير الحضور\nمن المصدر الأصلي ';
    await update({ message: { chat, from: { id: 11 }, message_id: i + 1, date: 1736334000, caption,
      forward_origin: { ...origin, date: 1736157600, author_signature: 'توقيع خاص تجريبي' },
    } });
    const card = cards.get(1000 + i).text;
    assert.ok(card.includes('اسم المصدر المقترح: ' + source));
    assert.match(card, /المدرب: غير محدد/u);
    assert.doesNotMatch(card, /توقيع خاص تجريبي/u);
    const saved = db.prepare('SELECT origin_name,origin_user_id,trainer_id,original_text,original_at FROM messages WHERE id=?')
      .get(i + 1);
    assert.equal(saved.origin_name, source);
    assert.equal(saved.origin_user_id, null);
    assert.equal(saved.trainer_id, null);
    assert.equal(saved.original_text, caption);
    assert.equal(saved.original_at, new Date(1736157600000).toISOString());
  }
  assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 0);
});

test('a damaged card view can be rebuilt without changing the task or its deadline draft', async t => {
  const { db, cards, forward, press, api } = fixture(t, new Date('2025-01-06T10:00:00Z'));
  await forward(1, 'يرجى إرسال تقرير الحضور بتاريخ 2025-01-09 الساعة ١٧', 42);
  await press(1000, 'تعديل الموعد');
  const task = () => db.prepare('SELECT status,trainer_id,due_at,due_draft FROM tasks WHERE id=1').get();
  const original = task();
  assert.ok(original.due_at && original.due_draft);
  const savedView = () => db.prepare('SELECT card_id,card_view,pending_view,revision FROM messages WHERE id=1').get();
  db.prepare("UPDATE messages SET pending_view='null', card_view='{' WHERE id=1").run();
  const damaged = savedView();
  await assert.rejects(deliverCard(db, { async card() { throw Error('fixture delivery unavailable'); } }, 1),
    /fixture delivery unavailable/u);
  assert.deepEqual(savedView(), damaged);
  await deliverCard(db, api, 1);
  assert.deepEqual(task(), original);
  assert.deepEqual({ ...savedView() }, { ...damaged, card_view: '{}', pending_view: null });
  assert.match(cards.get(1000).text, /يبقى الموعد الحالي قائمًا/u);
  db.prepare("UPDATE messages SET card_view='[' WHERE id=1").run();
  await press(1000, 'إلغاء تعديل الموعد');
  assert.deepEqual({ ...task() }, { ...original, due_draft: null });
});

test('a card with invalid saved page numbers restores text and navigation while keeping its deadline draft', async t => {
  const { db, cards, forward, press, api } = fixture(t, new Date('2025-01-06T10:00:00Z'));
  await forward(1, 'يرجى إرسال تقرير الحضور بتاريخ 2025-01-09 الساعة ١٧\n' + 'س'.repeat(1510) + ' نهاية النص', 42);
  await press(1000, 'تعديل الموعد');
  const task = () => db.prepare('SELECT * FROM tasks WHERE id=1').get();
  const original = task();
  assert.ok(original.due_at && original.due_draft);
  db.prepare('UPDATE messages SET pending_view=? WHERE id=1').run(JSON.stringify({
    menu: 'trainers', page: 1.25, textPage: 'غير صالح', alias: 26, notice: ['synthetic draft mention'],
  }));
  await deliverCard(db, api, 1);
  const first = cards.get(1000);
  assert.match(first.text.split('\n')[1], /^يرجى إرسال تقرير الحضور/u);
  assert.match(first.text, /النص · صفحة 1 من 2/u);
  assert.doesNotMatch(first.text, /NaN|synthetic draft mention/u);
  const buttons = first.reply_markup.inline_keyboard.flat().map(button => button.text);
  assert.ok(buttons.includes('أحمد (a)') && buttons.includes('سامي (b)'));
  assert.deepEqual(JSON.parse(db.prepare('SELECT card_view FROM messages WHERE id=1').get().card_view), { menu: 'trainers' });
  await press(1000, 'بقية النص');
  const second = cards.get(1000);
  assert.match(second.text, /نهاية النص/u);
  assert.match(second.text, /النص · صفحة 2 من 2/u);
  assert.deepEqual(task(), original);
});

test('an unreadable deadline draft can be restarted without erasing the confirmed deadline', async t => {
  const { db, cards, forward, press, api, update, chat } = fixture(t, new Date('2025-01-06T10:00:00Z'));
  await forward(1, 'يرجى إرسال تقرير الحضور بتاريخ 2025-01-09 الساعة ١٧', 42);
  const task = () => ({ ...db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get() });
  const original = task().due_at;
  db.prepare('UPDATE tasks SET due_draft=? WHERE id=1').run('{synthetic private draft');
  db.prepare("UPDATE messages SET pending_view='{}' WHERE id=1").run();
  await deliverCard(db, api, 1);
  assert.match(cards.get(1000).text, /تعذّر قراءة مسودّة الموعد/u);
  assert.doesNotMatch(cards.get(1000).text, /synthetic private/u);
  const enter = (message_id, text) => update({ message: {
    chat, from: { id: 11 }, message_id, text, reply_to_message: { message_id: 1000 },
  } });
  await enter(2, '١٦:٠٠');
  assert.deepEqual(task(), { due_at: original, due_draft: '{synthetic private draft' });
  await press(1000, 'إعادة اختيار الموعد');
  assert.equal(task().due_at, original);
  assert.equal(JSON.parse(task().due_draft).page, '2025-01-09');
  await press(1000, '2025-01-10');
  assert.equal(task().due_at, original);
  await enter(3, '١٦:٠٠');
  assert.deepEqual(task(), { due_at: '2025-01-10T14:00:00.000Z', due_draft: null });
});

test('a rendered clock-change button cannot apply a replaced saved choice', async t => {
  const now = new Date('2025-10-24T10:00:00Z');
  const { db, cards, forward, press, update, chat } = fixture(t, now);
  const task = () => ({ ...db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل التقرير يوم ٢٠٢٥-١٠-٢٥ الساعة ١٧', 42, now.getTime() / 1000);
  const old = task().due_at;
  await press(1000, 'تعديل الموعد');
  const enter = (message_id, text) => update({ message: { chat, from: { id: 11 }, message_id, text,
    reply_to_message: { message_id: 1000 } } });
  await enter(2, '٢٠٢٥-١٠-٢٦ ٠١:٣٠');
  const draft = JSON.parse(task().due_draft);
  assert.equal(draft.alternatives.length, 2);
  const bad = JSON.stringify({ ...draft, alternatives: ['2025-11-18T08:30:00.000Z', draft.alternatives[1]] });
  db.prepare('UPDATE tasks SET due_draft=? WHERE id=1').run(bad);

  await press(1000, '01:30 (الأولى)');
  assert.deepEqual(task(), { due_at: old, due_draft: bad });
  assert.match(cards.get(1000).text, /تعذّر قراءة مسودّة الموعد/u);
  assert.doesNotMatch(cards.get(1000).text, /2025-11-18/u);
  await press(1000, 'إعادة اختيار الموعد');
  assert.equal(task().due_at, old);
  await enter(3, '٢٠٢٥-١٠-٢٦ ١٦:٠٠');
  assert.deepEqual(task(), { due_at: '2025-10-26T14:00:00.000Z', due_draft: null });
});

for (const [kind, damaged] of [
  ['invalid JSON', '{synthetic private correction'],
  ['self-link', '{"type":"reply","trainer_id":"a","task_id":1}'],
]) test(`a corrupt correction draft cannot apply an old preview or change confirmed links (${kind})`, async t => {
  const { db, cards, forward, press, update, chat, api } = fixture(t);
  await forward(1, 'يرجى إرسال تقرير الحضور بكرا الساعة ١٧:٠٠', 42);
  await forward(2, 'تم الإرسال', 42);
  await press(1001, 'تأكيد الربط');
  await deliverCard(db, api, 1);
  await press(1000, 'تعديل المدرب');
  await press(1000, 'سامي');
  const apply = cards.get(1000).reply_markup.inline_keyboard.flat().find(button => button.text === 'تأكيد التعديل');
  assert.ok(apply);
  const savedTask = () => db.prepare('SELECT trainer_id,status,last_reply_id,due_at FROM tasks WHERE id=1').get();
  const savedReply = () => db.prepare('SELECT task_id,review FROM messages WHERE id=2').get();
  const originalTask = savedTask(), originalReply = savedReply();
  const draft = () => db.prepare('SELECT draft FROM messages WHERE id=1').get().draft;
  db.prepare('UPDATE messages SET draft=? WHERE id=1').run(damaged);
  await update({ callback_query: { id: 'fixture', from: { id: 11 }, data: apply.callback_data,
    message: { message_id: 1000, chat } } });
  assert.deepEqual(savedTask(), originalTask);
  assert.deepEqual(savedReply(), originalReply);
  assert.equal(draft(), damaged);
  assert.match(cards.get(1000).text, /تعذّر قراءة مسودّة التصحيح/u);
  assert.match(cards.get(1000).text, /المدرب: أحمد/u);
  assert.doesNotMatch(cards.get(1000).text, /synthetic private correction/u);
  assert.ok(!cards.get(1000).reply_markup.inline_keyboard.flat().some(button => button.text.includes('تأكيد التعديل')));
  await press(1000, 'إلغاء مسودّة التصحيح');
  assert.equal(draft(), null);
  assert.deepEqual(savedTask(), originalTask);
  assert.deepEqual(savedReply(), originalReply);
});

test('a coordinator can select a retired trainer for an existing reply but not a new task', async t => {
  const { db, forward, press, cards, update, chat } = fixture(t);
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  loadTrainers(db, [{ id: 'b', name: 'سامي', telegram_id: 43 }]);
  assert.equal(db.prepare("SELECT active FROM trainers WHERE id='a'").get().active, 0);
  await forward(2, 'رفعت تقرير الحضور', 42);
  const row = () => ({ ...db.prepare('SELECT type,trainer_id,candidate_id,task_id,review FROM messages WHERE id=2').get() });
  assert.deepEqual(row(), { type: 'reply', trainer_id: null, candidate_id: null, task_id: null, review: 'pending' });
  assert.match(cards.get(1001).reply_markup.inline_keyboard.flat().map(b => b.text).join(' '), /أحمد.*سابق/u);
  await press(1001, 'أحمد');
  assert.deepEqual(row(), { type: 'reply', trainer_id: 'a', candidate_id: 1, task_id: null, review: 'pending' });
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'waiting');
  assert.match(cards.get(1001).text, /^المدرب: أحمد · سابق$/mu);
  const type = cards.get(1001).reply_markup.inline_keyboard.flat().find(b => b.text.includes('تعديل النوع'));
  assert.ok(type);
  await press(1001, 'تعديل النوع');
  const request = cards.get(1001).reply_markup.inline_keyboard.flat().find(b => b.callback_data.endsWith(':type:request'));
  if (request) await update({ callback_query: { id: 'retired-request', from: { id: 11 }, data: request.callback_data,
    message: { message_id: 1001, chat } } });
  assert.equal(row().type, 'reply');
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
  await press(1001, 'تأكيد الربط');
  assert.equal(row().task_id, 1);
  assert.match(cards.get(1001).text, /^المدرب: أحمد · سابق$/mu);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'done');
  await forward(3, 'ارفع تقرير جديد', 42);
  assert.doesNotMatch(cards.get(1002).reply_markup.inline_keyboard.flat().map(b => b.text).join(' '), /أحمد/u);
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
});

test('a reopened intake card explains a retired trainer before offering any new assignment', async t => {
  const { db, forward, press, cards, update, chat, api } = fixture(t);
  const notices = [];
  api.send = async text => notices.push(text);
  await forward(1, 'ارفع تقرير الحضور بتاريخ 2026-12-15 الساعة ١٦', 42);
  await forward(2, 'تقرير التدريب التجريبي', 42);
  const options = () => cards.get(1001).reply_markup.inline_keyboard.flat();
  const oldChoice = options().find(button => button.callback_data.endsWith(':type:request'));
  assert.ok(oldChoice);
  const previousTask = () => db.prepare('SELECT * FROM tasks WHERE id=1').get();
  const previous = previousTask();
  const saved = () => ({ ...db.prepare('SELECT trainer_id,type,review,task_id FROM messages WHERE id=2').get() });
  loadTrainers(db, [{ id: 'b', name: 'سامي', telegram_id: 43 }]);
  await update({ message: { chat, from: { id: 11 }, message_id: 3, text: '/intake ٢' } });
  assert.match(notices.at(-1), /بطاقة الرسالة #2/u);
  assert.match(cards.get(1001).text, /^المدرب: أحمد · سابق$/mu);
  assert.match(cards.get(1001).text, /المدرّب المحفوظ غير نشط[^\n]+تعديل المدرب/u);
  assert.ok(!options().some(button => button.callback_data.endsWith(':type:request')));
  await update({ callback_query: { id: 'old-request', from: { id: 11 }, data: oldChoice.callback_data,
    message: { message_id: 1001, chat } } });
  assert.deepEqual(saved(), { trainer_id: 'a', type: 'unknown', review: 'pending', task_id: null });
  assert.deepEqual(previousTask(), previous);
  await press(1001, 'تعديل المدرب');
  assert.ok(!options().some(button => button.callback_data.endsWith(':person:a')));
  await press(1001, 'سامي');
  assert.deepEqual(saved(), { trainer_id: 'b', type: 'unknown', review: 'pending', task_id: null });
  assert.doesNotMatch(cards.get(1001).text, /المدرّب المحفوظ غير نشط/u);
  await press(1001, 'تكليف');
  assert.deepEqual(saved(), { trainer_id: 'b', type: 'request', review: 'recorded', task_id: 2 });
  assert.deepEqual(previousTask(), previous);
});

test('a former trainer tag can select an open task but an old choice cannot act after it closes', async t => {
  const { db, forward, press, update, chat, cards } = fixture(t);
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  loadTrainers(db, [{ id: 'b', name: 'سامي', telegram_id: 43 }]);
  await forward(2, 'أرسلت نصف التقرير', 42);
  await forward(3, 'رفعت تقرير الحضور كامل', 42);
  const reply = id => ({ ...db.prepare('SELECT trainer_id,candidate_id,task_id,review FROM messages WHERE id=?').get(id) });
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reply_id FROM tasks WHERE id=1').get() });
  const initial = task();
  const former = cards.get(1001).reply_markup.inline_keyboard.flat().find(b => b.text.includes('أحمد'));
  assert.match(former?.text ?? '', /سابق/u);
  await update({ message: { chat, from: { id: 11 }, message_id: 4, text: '#أحمد', reply_to_message: { message_id: 1002 } } });
  assert.deepEqual(reply(3), { trainer_id: 'a', candidate_id: 1, task_id: null, review: 'pending' });
  assert.deepEqual(task(), initial);
  await press(1002, 'تأكيد الربط');
  const resolved = task();
  assert.deepEqual(resolved, { ...initial, status: 'done', last_reply_id: 3 });
  await update({ callback_query: { id: 'former-no-longer-eligible', from: { id: 11 }, data: former.callback_data,
    message: { message_id: 1001, chat } } });
  assert.deepEqual(reply(2), { trainer_id: null, candidate_id: null, task_id: null, review: 'pending' });
  assert.deepEqual(task(), resolved);
  assert.doesNotMatch(cards.get(1001).reply_markup.inline_keyboard.flat().map(b => b.text).join(' '), /أحمد/u);
});

test('a reused Telegram ID identifies only its current trainer and cannot link to the former task by itself', async t => {
  const { db, forward, cards } = fixture(t);
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  loadTrainers(db, [{ id: 'b', name: 'سامي', telegram_id: 42 }]);
  await forward(2, 'رفعت تقرير الحضور', 42);
  const reply = db.prepare('SELECT trainer_id,candidate_id,task_id,review FROM messages WHERE id=2').get();
  assert.deepEqual({ ...reply }, { trainer_id: 'b', candidate_id: null, task_id: null, review: 'pending' });
  assert.match(cards.get(1001).text, /^المدرب: سامي$/mu);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'waiting');
});

test('a correction targeting a retired trainer stays saved until a new trainer is confirmed', async t => {
  const { db, cards, forward, press, update, chat, api } = fixture(t);
  await forward(1, 'يرجى إرسال تقرير الحضور بكرا الساعة ١٧:٠٠', 42);
  await forward(2, 'تم الإرسال', 42);
  await press(1001, 'تأكيد الربط');
  await deliverCard(db, api, 1);
  await press(1000, 'تعديل المدرب');
  await press(1000, 'سامي');
  const buttons = () => cards.get(1000).reply_markup.inline_keyboard.flat();
  const apply = buttons().find(button => button.text === 'تأكيد التعديل');
  assert.ok(apply);
  const draft = () => db.prepare('SELECT draft FROM messages WHERE id=1').get().draft;
  const snapshot = () => [
    db.prepare('SELECT trainer_id,due_at,status,last_reply_id FROM tasks WHERE id=1').get(),
    db.prepare('SELECT task_id,review FROM messages WHERE id=2').get(),
    db.prepare("SELECT value FROM settings WHERE key='export_pending'").get(),
  ];
  const original = snapshot(), staged = draft();
  loadTrainers(db, [{ id: 'a', name: 'أحمد', telegram_id: 42 }, { id: 'c', name: 'نور' }]);
  await update({ callback_query: { id: 'retired', from: { id: 11 }, data: apply.callback_data,
    message: { message_id: 1000, chat } } });
  assert.equal(draft(), staged);
  assert.deepEqual(snapshot(), original);
  assert.match(cards.get(1000).text, /المدرب المختار لم يعد نشطًا/u);
  assert.ok(!buttons().some(button => button.callback_data.includes(':apply:')));

  await press(1000, 'تعديل المدرب');
  assert.ok(!buttons().some(button => button.text.includes('سامي')));
  await press(1000, 'نور');
  assert.deepEqual(snapshot(), original);
  await press(1000, 'تأكيد التعديل');
  assert.equal(draft(), null);
  const [task, reply, pending] = snapshot();
  assert.deepEqual({ ...task }, { ...original[0], trainer_id: 'c', status: 'waiting', last_reply_id: null });
  assert.deepEqual({ ...reply }, { task_id: null, review: 'pending' });
  assert.notEqual(pending.value, original[2].value);
});

test('a staged conversion to a new task cannot be confirmed after the same trainer retires', async t => {
  const { db, cards, forward, press, update, chat } = fixture(t);
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  await forward(2, 'أرسلت نصف التقرير', 42);
  await press(1001, 'تأكيد الربط');
  const buttons = () => cards.get(1001).reply_markup.inline_keyboard.flat();
  const task = () => ({ ...db.prepare('SELECT trainer_id,status,due_at,last_reply_id FROM tasks WHERE id=1').get() });
  const reply = () => ({ ...db.prepare('SELECT trainer_id,type,task_id,review,outcome,draft FROM messages WHERE id=2').get() });
  const take = (button, id) => update({ callback_query: {
    id, from: { id: 11 }, data: button.callback_data, message: { message_id: 1001, chat },
  } });
  const original = task();
  const confirmed = reply();
  assert.equal(original.status, 'following');
  assert.equal(confirmed.review, 'confirmed');
  await press(1001, 'تعديل النوع');
  await take(buttons().find(b => b.callback_data.endsWith(':type:request')), 'stage-request-before-retirement');
  const apply = buttons().find(b => b.callback_data.includes(':apply:'));
  const staged = reply();
  assert.ok(apply);
  assert.deepEqual(JSON.parse(staged.draft), { trainer_id: 'a', type: 'request', task_id: null });
  loadTrainers(db, [{ id: 'b', name: 'سامي', telegram_id: 43 }]);

  await take(apply, 'apply-request-after-retirement');
  assert.deepEqual(reply(), staged);
  assert.deepEqual(task(), original);
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
  assert.match(cards.get(1001).text, /المدرب المختار لم يعد نشطًا/u);
  assert.ok(!buttons().some(b => b.callback_data.includes(':apply:')));

  await press(1001, 'إلغاء');
  assert.deepEqual(reply(), confirmed);
  assert.deepEqual(task(), original);
  const reminders = [];
  await sendReminders(db, new Date(original.due_at), async text => reminders.push(text));
  assert.equal(reminders.length, 1);
  assert.match(reminders[0], /تقرير الحضور/u);
});

test('colloquial send replies require confirmation and a negated reply leaves the task open', async t => {
  const { db, forward, press } = fixture(t);
  const task = () => db.prepare('SELECT status FROM tasks WHERE id=1').get().status;
  await forward(1, 'ابعث تقرير الحضور', 42);
  await forward(2, 'لسا ما بعثت التقرير', 42);
  assert.equal(task(), 'waiting');
  await press(1001, 'تأكيد الربط');
  assert.equal(task(), 'following');
  await forward(3, 'بعثت التقرير', 42);
  assert.equal(task(), 'following');
  await press(1002, 'تأكيد الربط');
  assert.equal(task(), 'done');
});

test('Palestinian send requests with attached pronouns create tasks without keeping the command in the title', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, forward } = fixture(t, now);
  for (const [index, form] of ['ابعتلي', 'ابعتيلي', 'ابعثلنا', 'ممكن تبعتيلنا'].entries()) {
    const id = index + 1;
    const text = `${form} تقرير الحضور بكرا الساعة ١٧${index === 3 ? '؟' : ''}`;
    await forward(id, text, 42, now.getTime() / 1000);
    const row = db.prepare('SELECT title,trainer_id,due_at,status FROM tasks WHERE id=?').get(id);
    assert.deepEqual({ ...row }, { title: 'تقرير الحضور بكرا الساعة ١٧', trainer_id: 'a',
      due_at: '2026-12-15T15:00:00.000Z', status: 'waiting' }, form);
    assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=?').get(id).original_text, text);
  }
  await forward(5, 'رح أبعته بكرا', 42, now.getTime() / 1000);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM tasks').get().total, 4);
  assert.deepEqual({ ...db.prepare('SELECT type,outcome FROM messages WHERE id=5').get() },
    { type: 'reply', outcome: 'followup' });
});

test('a courteous request keeps its deadline and a status question creates no second task', async t => {
  const now = new Date('2025-01-06T10:00:00Z');
  const { db, cards, forward, press } = fixture(t, now);
  const text = 'لو سمحت، إذا بتقدر، ابعتلي تقرير الحضور بكرا الساعة الخامسة و٢٠ دقيقة مساءً؟';
  await forward(1, text, 42, now.getTime() / 1000);
  const saved = db.prepare('SELECT title,due_at,status FROM tasks WHERE id=1').get();
  assert.match(saved.title, /^تقرير الحضور/u);
  assert.doesNotMatch(saved.title, /إذا|بتقدر|ابعتلي|ممكن|[؟?]$/u);
  assert.equal(saved.due_at, '2025-01-07T15:20:00.000Z');
  assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=1').get().original_text, text);
  assert.match(cards.get(1000).text, /2025-01-07 17:20/u);
  await forward(2, 'لو سمحت هل ممكن أعرف إذا تم إرسال التقرير', 42, now.getTime() / 1000 + 60);
  assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 1);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual({ ...db.prepare('SELECT title,due_at,status FROM tasks WHERE id=1').get() },
    { ...saved, status: 'following' });
});

test('a polite negative request stays in intake without changing an existing task', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, forward } = fixture(t, now);
  await forward(1, 'ابعتلي تقرير الحضور بدون المرفق بكرا الساعة ١٧', 42, now.getTime() / 1000);
  const task = () => db.prepare('SELECT id,title,due_at,status FROM tasks ORDER BY id').all();
  const before = task();
  assert.deepEqual(before.map(({ id, status, due_at }) => ({ id, status, due_at })), [
    { id: 1, status: 'waiting', due_at: '2026-12-15T15:00:00.000Z' },
  ]);
  const messages = [
    'لو سمحت، لا تبعتلي التقرير هسا', 'يرجى عدم إرسال تقرير الحضور',
    'يرجى ألّا ترسل التقرير بكرا', 'يرجى عدم إرساله مجددًا', 'يرجى عدم تسليمه اليوم',
    'الرجاء عدم رفعه الآن', 'الرجاء لا ترسلوا التقرير', 'لو سمحت لا تبعته اليوم',
    'صباح الخير، يرجى أن لا تعيدوا إرسالها غدًا',
    'لو سمحت مش ضروري تبعت التقرير', 'من فضلك مو ضروري ترفعيه اليوم',
    'لو سمحت ما بدنا نرفع الملف', 'لو سمحت مش محتاجين نبعث التقرير',
  ];
  for (const [index, text] of messages.entries()) {
    await forward(index + 2, text, 42, now.getTime() / 1000 + index + 1);
    const archived = db.prepare('SELECT original_text,type,review,task_id FROM messages WHERE id=?').get(index + 2);
    assert.deepEqual({ ...archived }, { original_text: text, type: 'unknown', review: 'pending', task_id: null });
  }
  assert.deepEqual(task(), before);
  const due = new Date('2026-12-15T15:01:00Z');
  assert.equal(dueReminderCount(db, due), 1);
  const sent = [];
  await sendReminders(db, due, async (text, replyTo) => sent.push({ text, replyTo }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1000);

  const { classify } = require('../src/assignments');
  assert.equal(classify('يرجى إرسال التقرير بكرا'), 'request');
  assert.equal(classify('الرجاء لا تتأخر في تسليم التقرير'), 'request');
  assert.equal(classify('ما رفعتش التقرير'), 'reply');
});

test('a courteous informational note is archived without altering a task or reminder', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward } = fixture(t, now);
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل تقرير الحضور بتاريخ 2027-01-02 الساعة ١٧', 42, at);
  const tasks = () => db.prepare('SELECT id,status,due_at,last_reminder_for FROM tasks ORDER BY id').all();
  const before = tasks();
  const texts = ['لو سمحت ملاحظة: الرابط للتجربة', 'يرجى العلم أن الملف نسخة تجريبية'];
  for (const [i, text] of texts.entries()) {
    const id = i + 2;
    await forward(id, text, 42, at + id);
    await forward(id, text, 42, at + id);
    assert.deepEqual({ ...db.prepare('SELECT original_text,type,review,task_id FROM messages WHERE id=?').get(id) },
      { original_text: text, type: 'note', review: 'recorded', task_id: null });
  }
  assert.deepEqual(tasks(), before);
  const due = new Date('2027-01-02T15:00:00Z');
  const sent = [];
  assert.equal(dueReminderCount(db, due), 1);
  await sendReminders(db, due, async (_text, card) => sent.push(card));
  assert.deepEqual(sent, [1000]);
});

test('forwarded task cancellation never changes the saved task or its reminders', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, forward } = fixture(t, now);
  await forward(1, 'ابعتلي تقرير الحضور بكرا الساعة ١٧', 42, now.getTime() / 1000);
  const tasks = () => db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const before = tasks();
  assert.equal(before.length, 1);
  assert.equal(before[0].due_at, '2026-12-15T15:00:00.000Z');
  const messages = ['لو سمحت ألغي تكليف تقرير الحضور', 'الرجاء إلغاء طلب إرسال التقرير'];
  for (const [index, text] of messages.entries()) {
    const id = index + 2;
    await forward(id, text, 42, now.getTime() / 1000 + id);
    const archived = db.prepare('SELECT original_text,type,review,task_id FROM messages WHERE id=?').get(id);
    assert.deepEqual({ ...archived }, { original_text: text, type: 'unknown', review: 'pending', task_id: null });
  }
  assert.deepEqual(tasks(), before);
  const sent = [];
  await sendReminders(db, new Date(before[0].due_at), async text => sent.push(text));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /تقرير الحضور/u);
});

test('a forwarded deadline change waits in intake and the original reminder stays due', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, forward } = fixture(t, now);
  const original = '2026-12-15T15:00:00.000Z';
  await forward(1, 'ابعتلي تقرير الحضور بكرا الساعة ١٧', 42, now.getTime() / 1000);
  const tasks = () => db.prepare('SELECT id,status,due_at,last_reminder_for FROM tasks ORDER BY id').all();
  assert.deepEqual(tasks().map(value => ({ ...value })), [
    { id: 1, status: 'waiting', due_at: original, last_reminder_for: null },
  ]);
  const change = 'الرجاء تغيير موعد التكليف إلى الخميس الساعة ١٨';
  await forward(2, change, 42, now.getTime() / 1000 + 10);
  const archive = db.prepare('SELECT original_text,type,review,task_id FROM messages WHERE id=2').get();
  assert.deepEqual({ ...archive }, { original_text: change, type: 'unknown', review: 'pending', task_id: null });

  const sent = [];
  const deliver = async text => sent.push(text);
  await sendReminders(db, new Date(original), deliver);
  await sendReminders(db, new Date(Date.parse(original) + 60_000), deliver);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /تقرير الحضور/u);
  assert.deepEqual(tasks().map(value => ({ ...value })), [
    { id: 1, status: 'waiting', due_at: original, last_reminder_for: original },
  ]);
});

test('moving a lecture or summary deadline does not add a second course assignment', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, forward } = fixture(t, now);
  const original = '2026-12-15T15:00:00.000Z';
  await forward(1, 'يرجى تسليم المحاضرة بكرا الساعة ١٧', 42, now.getTime() / 1000);
  const tasks = () => db.prepare('SELECT id,status,due_at,last_reminder_for FROM tasks ORDER BY id').all().map(row => ({ ...row }));
  const before = tasks();
  assert.deepEqual(before, [{ id: 1, status: 'waiting', due_at: original, last_reminder_for: null }]);
  const changes = ['الرجاء تغيير موعد تسليم المحاضرة إلى بكرا الساعة ٣ مساءً',
    'يرجى تأجيل تسليم الملخص لبكرا الساعة ٣ مساءً'];
  for (const [index, text] of changes.entries()) {
    const id = index + 2;
    await forward(id, text, 42, now.getTime() / 1000 + index);
    const archived = db.prepare('SELECT original_text,type,trainer_id,review,task_id FROM messages WHERE id=?').get(id);
    assert.deepEqual({ ...archived }, { original_text: text, type: 'unknown', trainer_id: 'a', review: 'pending', task_id: null });
  }
  assert.deepEqual(tasks(), before);
  const sent = [];
  const deliver = async text => sent.push(text);
  await sendReminders(db, new Date('2026-12-15T13:00:00.000Z'), deliver);
  assert.equal(sent.length, 0);
  await sendReminders(db, new Date(original), deliver);
  await sendReminders(db, new Date(Date.parse(original) + 60_000), deliver);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /المحاضرة/u);
});

test('a forwarded deadline removal changes neither course plan nor reminder until the existing card is confirmed', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, forward, press, chat } = fixture(t, now);
  const inbox = [];
  const date = now.getTime() / 1000;
  await forward(1, 'يرجى تسليم المحاضرة بكرا الساعة ١٧', 42, date);
  await forward(2, 'يرجى تسليم الملخص بكرا الساعة ١٧', 42, date + 1);
  const tasks = () => db.prepare('SELECT id,status,due_at,last_reminder_for FROM tasks ORDER BY id').all().map(row => ({ ...row }));
  const before = tasks();
  const plans = () => sheetRecordsByMonth(db, 'a', ['2026-12'], now).get('2026-12').plans.map(row => row.id);
  assert.deepEqual(plans(), [1, 2]);
  for (const [i, text] of ['الرجاء إلغاء موعد تسليم المحاضرة', 'لو سمحت ممكن تلغي موعد تسليم الملخص؟'].entries()) {
    await forward(3 + i, text, 42, date + 2 + i);
    const saved = db.prepare('SELECT original_text,type,trainer_id,review,task_id FROM messages WHERE id=?').get(3 + i);
    assert.deepEqual({ ...saved }, { original_text: text, type: 'unknown', trainer_id: 'a', review: 'pending', task_id: null });
  }
  const report = { chat, from: { id: 11 }, message_id: 5, text: '/pending فرز #أحمد' };
  await sendOpenTasks(db, now, report, parsePendingRequest(report), async text => inbox.push(text));
  assert.match(inbox.at(-1), /رسالة #3/u);
  assert.match(inbox.at(-1), /رسالة #4/u);
  assert.deepEqual(tasks(), before);
  assert.deepEqual(plans(), [1, 2]);

  const due = new Date('2026-12-15T15:00:00.000Z');
  assert.equal(dueReminderCount(db, due), 2);
  await press(1000, 'إزالة الموعد');
  assert.deepEqual(tasks(), before);
  await press(1000, 'تأكيد إزالة الموعد');
  assert.deepEqual(tasks(), [{ ...before[0], due_at: null }, before[1]]);
  assert.deepEqual(plans(), [1, 2], 'removing the deadline is not cancelling the assignment');
  const sent = [];
  await sendReminders(db, due, async (text, replyTo) => sent.push({ text, replyTo }));
  await sendReminders(db, new Date(due.getTime() + 60_000), async (text, replyTo) => sent.push({ text, replyTo }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1001);
  assert.match(sent[0].text, /الملخص/u);
});

test('deadline removal intake cards explain the original-card action without guessing a task', async t => {
  const { db, cards, forward, update, chat, api } = fixture(t, new Date('2026-12-14T10:00:00Z'));
  api.send = async () => {};
  const removal = 'مساء الخير، الرجاء إلغاء موعد تسليم المحاضرة';
  const hint = /هذا طلب لإزالة موعد، ولم يتغيّر أي تكليف[^\n]+بطاقة التكليف الأصلي[^\n]+«إزالة الموعد»/u;
  await forward(1, 'أرسل المحاضرة بكرا الساعة ١٧', 42);
  assert.doesNotMatch(cards.get(1000).text, /هذا طلب لإزالة موعد/u);
  const task = () => db.prepare('SELECT id,trainer_id,status,due_at,last_reminder_for FROM tasks').all();
  const before = task();
  await forward(2, removal, 42);
  await forward(3, removal, 77);
  assert.match(cards.get(1001).text, hint);
  assert.match(cards.get(1002).text, hint);
  assert.match(cards.get(1002).text, /المدرب: غير محدد/u);
  for (const id of [1001, 1002]) {
    assert.ok(!cards.get(id).reply_markup.inline_keyboard.flat().some(button => button.text === 'إزالة الموعد'));
    assert.doesNotMatch(cards.get(id).text, /التكليف #1/u);
  }

  loadTrainers(db, [{ id: 'b', name: 'سامي', telegram_id: 43 }]);
  await update({ message: { chat, from: { id: 11 }, message_id: 4, text: '/intake ٢' } });
  assert.match(cards.get(1001).text, hint);
  assert.match(cards.get(1001).text, /المدرّب المحفوظ غير نشط/u);
  assert.deepEqual(task(), before);
  assert.deepEqual(db.prepare('SELECT trainer_id,task_id,review FROM messages WHERE id IN (2,3) ORDER BY id')
    .all().map(row => ({ ...row })), [
    { trainer_id: 'a', task_id: null, review: 'pending' }, { trainer_id: null, task_id: null, review: 'pending' },
  ]);
});

test('an intake card for a delivery prohibition explains that no task or reminder changed', async t => {
  const { db, cards, forward, update, chat, api } = fixture(t, new Date('2026-12-14T10:00:00Z'));
  api.send = async () => {};
  const readTasks = () => db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const hint = /تطلب عدم الإرسال[^\n]+لم يُنشأ تكليف جديد[^\n]+لم تتغيّر التكليفات أو التذكيرات القائمة/u;
  const prohibition = 'صباح الخير، يرجى ألّا ترسل التقرير بكرا';
  await forward(1, 'أرسل التقرير بكرا الساعة ١٧', 42);
  const before = readTasks();
  assert.equal(before.length, 1);
  await forward(2, prohibition, 42);
  await forward(3, prohibition, 77);
  for (const id of [1001, 1002]) {
    assert.match(cards.get(id).text, hint);
    assert.doesNotMatch(cards.get(id).text, /التكليف #1|بطاقة التكليف الأصلي/u);
  }
  assert.match(cards.get(1002).text, /المدرب: غير محدد/u);
  await forward(4, 'ما رفعتش التقرير', 42);
  for (const id of [1000, 1003]) assert.doesNotMatch(cards.get(id).text, hint);
  assert.match(cards.get(1003).text, /رد|متابعة/u);

  await update({ message: { chat, from: { id: 11 }, message_id: 5, text: '/intake ٢' } });
  assert.match(cards.get(1001).text, hint);
  assert.deepEqual(readTasks(), before);
  const readMessage = db.prepare('SELECT original_text,trainer_id,type,review,task_id FROM messages WHERE id=?');
  for (const [id, trainer] of [[2, 'a'], [3, null]]) {
    assert.deepEqual({ ...readMessage.get(id) },
      { original_text: prohibition, trainer_id: trainer, type: 'unknown', review: 'pending', task_id: null });
  }
});

test('an upload request is completed only by a confirmed positive upload reply', async t => {
  const { db, forward, press } = fixture(t);
  const task = () => db.prepare('SELECT title,status FROM tasks WHERE id=1').get();
  await forward(1, 'ارفع تقرير الحضور', 42);
  assert.equal(task().title, 'تقرير الحضور');
  for (const [id, reply] of [[2, 'ما رفعتش التقرير'], [3, 'رفعت التقرير؟'],
    [4, 'رفعتش التقرير بس رفعت الفيديو'], [5, 'رَفعت التقرير']]) {
    const before = task().status;
    await forward(id, reply, 42);
    assert.equal(task().status, before);
    await press(999 + id, 'تأكيد الربط');
    assert.equal(task().status, id === 5 ? 'done' : 'following');
  }
  assert.deepEqual(db.prepare('SELECT original_text FROM messages WHERE type=\'reply\' ORDER BY id').all().map(x => x.original_text),
    ['ما رفعتش التقرير', 'رفعت التقرير؟', 'رفعتش التقرير بس رفعت الفيديو', 'رَفعت التقرير']);
});

test('a named delivery proposes the matching title rather than the newest assignment', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press, cards, update, chat } = fixture(t, now);
  const at = now.getTime() / 1000;
  const get = id => ({ ...db.prepare('SELECT candidate_id,task_id,review FROM messages WHERE id=?').get(id) });
  const statuses = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status);
  await forward(1, 'أرسل تقرير الحضور بتاريخ 2027-01-02 الساعة ١٧', 42, at);
  await forward(2, 'أرسل ملخص الورشة بتاريخ 2027-01-02 الساعة ١٨', 42, at + 120);
  await forward(3, 'أرسل تقرير الحضور الشهري', 42, at + 240);
  await forward(4, 'أرسل تقرير الحضور', 43, at + 300);
  await forward(5, 'رفعت تقرير الحضور', 42, at + 360);
  assert.deepEqual(get(5), { candidate_id: 1, task_id: null, review: 'pending' });
  assert.match(cards.get(1004).text, /التكليف #1: تقرير الحضور/u);
  assert.deepEqual(statuses(), ['waiting', 'waiting', 'waiting', 'waiting']);

  // An older card may have offered the wrong recency-based destination.
  const button = cards.get(1004).reply_markup.inline_keyboard.flat().find(b => b.text === 'تأكيد الربط');
  db.prepare('UPDATE messages SET candidate_id=2 WHERE id=5').run();
  await update({ callback_query: { id: 'legacy-named-delivery', from: { id: 11 },
    data: button.callback_data.replace(/:1$/u, ':2'), message: { chat, message_id: 1004 } } });
  assert.deepEqual(get(5), { candidate_id: 2, task_id: null, review: 'pending' });
  assert.deepEqual(statuses(), ['waiting', 'waiting', 'waiting', 'waiting']);
  assert.match(cards.get(1004).text, /يخصّ التكليف #1/u);
  assert.ok(!cards.get(1004).reply_markup.inline_keyboard.flat().some(b => b.text === 'تأكيد الربط'));
  await press(1004, 'اختيار تكليف آخر');
  await press(1004, '#1');
  assert.deepEqual(statuses(), ['waiting', 'waiting', 'waiting', 'waiting']);
  await press(1004, 'تأكيد الربط والتعديل');
  assert.deepEqual(get(5), { candidate_id: 1, task_id: 1, review: 'confirmed' });
  assert.deepEqual(statuses(), ['done', 'waiting', 'waiting', 'waiting']);
  await forward(6, 'تم الإرسال', 42, at + 420);
  assert.deepEqual(get(6), { candidate_id: 3, task_id: null, review: 'pending' });
});

test('a labeled relative deadline is not part of the title used to suggest a delivery', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press, cards } = fixture(t, now);
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير الحضور الشهري بكرا الساعة ١٨', 42, at + 120);
  await forward(3, 'أرسل تقرير الحضور اليوم', 42, at + 180);
  const before = () => db.prepare('SELECT title,due_at,status FROM tasks ORDER BY id').all().map(row => ({ ...row }));
  const tasks = before();
  assert.equal(tasks[0].due_at, '2027-01-02T15:00:00.000Z');
  // Neither a longer title nor one ending in a bare relative day is
  // another exact match for the short title.
  await forward(4, 'رفعت تقرير الحضور', 42, at + 240);
  await forward(5, 'رفعت تقرير الحضور اليوم', 42, at + 300);
  assert.match(cards.get(1003).text, /التكليف #1: تقرير الحضور بكرا الساعة ١٧/u);
  assert.match(cards.get(1004).text, /التكليف #3: تقرير الحضور اليوم/u);
  assert.deepEqual(db.prepare('SELECT candidate_id,task_id FROM messages WHERE id IN (4,5) ORDER BY id').all()
    .map(row => ({ ...row })), [{ candidate_id: 1, task_id: null }, { candidate_id: 3, task_id: null }]);
  assert.deepEqual(before(), tasks);
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(before(), [{ ...tasks[0], status: 'done' }, tasks[1], tasks[2]]);
});

test('full delivery modifiers preserve the named title and do not apply to partial deliveries', async t => {
  const { db, forward, cards, press } = fixture(t);
  const at = 1736157600;
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل ملخص الورشة بكرا الساعة ١٨', 42, at + 60);
  const reply = id => ({ ...db.prepare('SELECT candidate_id,task_id,review,outcome FROM messages WHERE id=?').get(id) });
  for (const [id, text] of [
    [3, 'رفعت تقرير الحضور كاملاً'], [4, 'رفعت تقرير الحضور بالكامل'], [5, 'رفعت تقرير الحضور كامل'],
  ]) {
    await forward(id, text, 42, at + id * 60);
    assert.deepEqual(reply(id), { candidate_id: 1, task_id: null, review: 'pending', outcome: 'done' });
  }
  await forward(6, 'رفعت تقرير الحضور بالكامل بس مرفق التقرير ما وصل', 42, at + 360);
  assert.equal(reply(6).outcome, 'followup');
  assert.equal(reply(6).task_id, null);
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status), ['waiting', 'waiting']);
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status), ['done', 'waiting']);
  assert.match(cards.get(1003).text, /تم تأكيد الربط/u);
});

test('a completion modifier that could be part of a title does not break a tie', async t => {
  const { db, forward, cards } = fixture(t);
  const at = 1736157600;
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير الحضور كامل بكرا الساعة ١٨', 42, at + 60);
  await forward(3, 'رفعت تقرير الحضور كامل', 42, at + 120);
  assert.deepEqual({ ...db.prepare('SELECT candidate_id,task_id,review FROM messages WHERE id=3').get() },
    { candidate_id: null, task_id: null, review: 'pending' });
  assert.match(cards.get(1002).text, /أكثر من تكليف يطابق/u);
  assert.ok(!cards.get(1002).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
});

test('an identical named delivery across two assignments requires choosing a task', async t => {
  const { db, forward, cards, update, chat } = fixture(t);
  const at = 1736157600;
  await forward(1, 'أرسل تقرير الحضور', 42, at);
  await forward(2, 'أرسل تقرير الحضور', 42, at + 120);
  await forward(3, 'رفعت تقرير الحضور', 42, at + 180);
  const get = () => ({ ...db.prepare('SELECT candidate_id,task_id,review FROM messages WHERE id=3').get() });
  assert.deepEqual(get(), { candidate_id: null, task_id: null, review: 'pending' });
  assert.match(cards.get(1002).text, /أكثر من تكليف يطابق/u);
  assert.ok(!cards.get(1002).reply_markup.inline_keyboard.flat().some(b => b.text === 'تأكيد الربط'));

  const saved = db.prepare('UPDATE messages SET candidate_id=2 WHERE id=3 RETURNING revision').get();
  await update({ callback_query: { id: 'legacy-ambiguous-named-delivery', from: { id: 11 },
    data: '3:' + saved.revision + ':confirm:2', message: { chat, message_id: 1002 } } });
  assert.deepEqual(get(), { candidate_id: 2, task_id: null, review: 'pending' });
  assert.ok(!cards.get(1002).reply_markup.inline_keyboard.flat().some(b => b.text === 'تأكيد الربط'));
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status), ['waiting', 'waiting']);
});

test('moving a confirmed delivery refreshes both task states and only reopens the original reminder', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, update, cards, press, chat, api } = fixture(t, now);
  const at = now.getTime() / 1000;
  const tasks = () => db.prepare('SELECT id,status,last_reply_id,due_at,last_reminder_for FROM tasks ORDER BY id')
    .all().map(row => ({ ...row }));
  const delivery = () => ({ ...db.prepare('SELECT review,task_id,draft,outcome FROM messages WHERE id=4').get() });
  const exportVersion = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
  const firstFollowup = 'لسه ما أرسلت تقرير الحضور';
  const laterFollowup = 'لسه ما أرسلت ملخص الورشة';

  await forward(1, 'أرسل تقرير الحضور بتاريخ 2027-01-02 الساعة ١٧', 42, at);
  await forward(2, firstFollowup, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  await forward(3, 'أرسل ملخص الورشة بتاريخ 2027-01-02 الساعة ١٨', 42, at + 120);
  await forward(4, 'رفعت تقرير الحضور', 42, at + 180);
  await press(1003, 'اختيار تكليف');
  await press(1003, '#1');
  await press(1003, 'تأكيد الربط والتعديل');
  await forward(5, laterFollowup, 42, at + 240);
  await press(1004, 'اختيار تكليف');
  await press(1004, '#3');
  await press(1004, 'تأكيد الربط والتعديل');
  const firstDue = '2027-01-02T15:00:00.000Z';
  const secondDue = '2027-01-02T16:00:00.000Z';
  const before = [
    { id: 1, status: 'done', last_reply_id: 4, due_at: firstDue, last_reminder_for: null },
    { id: 3, status: 'following', last_reply_id: 5, due_at: secondDue, last_reminder_for: null },
  ];
  assert.deepEqual(tasks(), before);
  const version = exportVersion();

  const stage = async () => {
    await press(1003, 'اختيار تكليف آخر');
    await press(1003, '#3');
    assert.match(cards.get(1003).text, /راجِع التعديل ثم أكّده/u);
    assert.equal(JSON.parse(delivery().draft).task_id, 3);
    assert.equal(delivery().task_id, 1);
    assert.deepEqual(tasks(), before);
    assert.equal(exportVersion(), version);
  };
  await stage();
  await press(1003, 'إلغاء');
  assert.deepEqual(delivery(), { review: 'confirmed', task_id: 1, draft: null, outcome: 'done' });
  assert.deepEqual(tasks(), before);
  assert.equal(exportVersion(), version);
  await stage();
  await press(1003, 'تأكيد الربط والتعديل');
  assert.deepEqual(delivery(), { review: 'confirmed', task_id: 3, draft: null, outcome: 'done' });
  const moved = [{ ...before[0], status: 'following', last_reply_id: 2 }, { ...before[1], status: 'done' }];
  assert.deepEqual(tasks(), moved);
  assert.notEqual(exportVersion(), version);

  const lookups = [];
  api.send = async (text, replyTo) => lookups.push({ text, replyTo });
  for (const [record, message_id] of [[1, 6], [3, 7]]) {
    await update({ message: { chat, from: { id: 11 }, message_id, text: '/task ' + record } });
  }
  assert.deepEqual(lookups.map(result => result.replyTo), [1000, 1002]);
  assert.ok(cards.get(1000).text.includes('آخر ردّ مؤكّد: ' + firstFollowup));
  assert.ok(cards.get(1002).text.includes('آخر ردّ مؤكّد: ' + laterFollowup));
  const alerts = [];
  for (const due of ['2027-01-02T14:59:59.000Z', firstDue, secondDue]) {
    await sendReminders(db, new Date(due), async (text, replyTo) => alerts.push({ text, replyTo }));
  }
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].replyTo, 1000);
  assert.match(alerts[0].text, /2027-01-02 17:00/u);
  assert.deepEqual(tasks(), [{ ...moved[0], last_reminder_for: firstDue }, moved[1]]);
});

test('a repeated missing-page report keeps the linked assignment and reminder open', async t => {
  const { replyOutcome } = require('../src/replies');
  for (const reply of ['أرسلت التقرير بس التقرير ناقص صفحتين', 'أرسلت التقرير بس الملف ناقص صفحتين',
    'رفعت تقرير الحضور، لكن تقرير الحضور ناقص ٣ صفحات', 'التقرير انبعت، بس التقرير ناقص صفحة رقم ٣']) {
    assert.equal(replyOutcome(reply), 'followup', reply);
  }
  for (const reply of ['أرسلت التقرير بس العرض ناقص صفحتين',
    'رفعت تقرير الحضور، لكن تقرير المتابعة ناقص ٣ صفحات', 'أرسلت التقرير بس الملف ناقص ٠ صفحات']) {
    assert.equal(replyOutcome(reply), 'done', reply);
  }

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  await forward(1, 'أرسل التقرير بتاريخ 2027-01-02 الساعة ١٧', 42, now.getTime() / 1000);
  await forward(2, 'أرسلت التقرير بس التقرير ناقص صفحتين', 42, now.getTime() / 1000 + 1);
  await press(1001, 'تأكيد الربط');
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  const due = '2027-01-02T15:00:00.000Z';
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: null });
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  await sendReminders(db, new Date('2027-01-02T15:01:00Z'), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent, [1000]);
  assert.equal(task().last_reminder_for, due);
});

test('pages named before their shortage keep the document open until a complete resend is confirmed', async t => {
  const { replyOutcome } = require('../src/replies');
  for (const text of [
    'رفعت تقرير الحضور لكن أول صفحتين ناقصين',
    'رفعت تقرير الحضور بالكامل لكن أول صفحتين ناقصين',
    'أرسلت تقرير الحضور كاملًا، بس آخر ٣ صفحات مفقودة. شكرًا',
    'تقرير الحضور انرفع، أول صفحتين ناقصين',
    'رفعت تقرير الحضور لكن أول صفحتين ناقصين، وبعدين رح أرسل التقرير كامل',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  const complete = 'رفعت تقرير الحضور لكن أول صفحتين ناقصين، وبعدين أرسلت تقرير الحضور كامل';
  for (const text of [
    'رفعت تقرير الحضور، بس أول صفحتين من العرض ناقصين',
    'رفعت تقرير الحضور بالكامل بس أول صفحتين من العرض ناقصين',
    'رفعت تقرير الحضور، بس ٠ صفحات ناقصة',
    complete,
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  const due = '2027-01-02T15:00:00.000Z';
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'رفعت تقرير الحضور لكن أول صفحتين ناقصين', 42, at + 60);
  await press(1001, 'تأكيد الربط');
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: null });
  const alerts = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => alerts.push(replyTo));
  assert.deepEqual(alerts, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  await sendReminders(db, new Date('2027-01-02T15:01:00Z'), async (_text, replyTo) => alerts.push(replyTo));
  assert.deepEqual(task(), { status: 'done', due_at: due, last_reminder_for: due });
  assert.deepEqual(alerts, [1000]);
});

test('forgetting to attach a report page keeps the task open until a complete resend', async t => {
  const { replyOutcome } = require('../src/replies');
  const omitted = 'رفعت تقرير الحضور، بس نسيت أرفق الصفحة الأخيرة';
  const complete = omitted + '، وبعدين أرسلت تقرير الحضور كامل';
  for (const text of [
    omitted, 'رفعت التقرير ونسيت أرفق الصفحة الأخيرة',
    'رفعت التقرير بالكامل، بس نسيت إرسال أول صفحتين',
    'تقرير الحضور انرفع، بس نسيت أضيف صفحة رقم ٢',
    omitted + '، وبعدين رح أرسل تقرير الحضور كامل',
    omitted + '، وبعدين أرسلت تقرير المتابعة كامل',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [complete, 'رفعت التقرير ونسيت أرفق العرض',
    'رفعت تقرير الحضور، بس نسيت أرفق الصفحة الأخيرة من العرض']) {
    assert.equal(replyOutcome(text), 'done', text);
  }

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, omitted, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: null });
  const alerts = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => alerts.push(replyTo));
  assert.deepEqual(alerts, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('a repeated document name binds missing pages to that document, not another report', async t => {
  const { replyOutcome } = require('../src/replies');
  const shortage = 'رفعت تقرير الحضور بس أول صفحتين من تقرير الحضور ناقصين';
  const omitted = 'رفعت تقرير الحضور بس نسيت أرفق آخر صفحة من تقرير الحضور';
  const resend = omitted + '، وبعدين أرسلت تقرير الحضور كامل';
  for (const text of [shortage, omitted, 'تقرير الحضور انرفع، أول صفحتين من تقرير الحضور ناقصين',
    'رفعت تقرير الحضور بالكامل، بس نسيت أرفق آخر صفحة من تقرير الحضور',
    shortage + '، وبعدين أرسلت تقرير المتابعة كامل']) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت تقرير الحضور بس نسيت أرفق آخر صفحة من تقرير المتابعة',
    'رفعت تقرير الحضور بس أول صفحتين من تقرير المتابعة ناقصين',
    'رفعت تقرير الحضور بس أول صفحتين من العرض ناقصين', resend,
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  const state = () => ({ ...db.prepare('SELECT status,due_at,last_reply_id FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, shortage, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  const due = '2027-01-02T15:00:00.000Z';
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reply_id: 2 });
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1000]);
  await forward(3, resend, 42, at + 120);
  assert.equal(state().status, 'following');
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'done', due_at: due, last_reply_id: 3 });
});

test('an affirmative statement of pages remaining keeps only that report open', async t => {
  const { replyOutcome } = require('../src/replies');
  const remainder = 'رفعت تقرير الحضور بس ضلّ آخر صفحتين';
  const complete = remainder + '، وبعدين أرسلت تقرير الحضور كامل';
  for (const text of [
    remainder, 'رفعت التقرير بس باقي صفحتين', 'رفعت التقرير وباقي صفحتين من التقرير',
    'رفعت تقرير الحضور بس ضل صفحتين من تقرير الحضور',
    'رفعت تقرير الحضور بالكامل؛ بس ضلت الصفحة الأخيرة',
    'التقرير انرفع، بس تبقّت صفحة', remainder + '، وبعدين رح أرسل تقرير الحضور كامل',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت التقرير وضل صفحتين من العرض', 'رفعت تقرير الحضور بس باقي صفحتين من تقرير المتابعة',
    'رفعت التقرير بس ضل ٠ صفحات', 'أرسلت التقرير وما ضل ولا صفحة', complete,
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, remainder, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  const state = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: null });
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('deferring this report attachment does not deliver the report until a confirmed resend', async t => {
  const { replyOutcome } = require('../src/replies');
  const pending = 'رفعت التقرير بس المرفق بكرا';
  const complete = pending + '، وبعدين أرسلت المرفق';
  for (const text of [pending, 'رفعت تقرير الحضور والمرفق ببعته بكرا',
    'رفعت التقرير بس ببعثلك المرفق بعدين', 'رفعت التقرير والمرفق بعدين',
    'التقرير انرفع، بس رح أبعث المرفق بكرا',
    pending + '، وبعدين رح أبعث المرفق بكرا', pending + '، وبعدين أرسلت العرض']) {
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of ['رفعت التقرير بس مرفق العرض بكرا', 'رفعت التقرير والمرفق وصل اليوم', complete,
    pending + '، وبعدين أرسلت التقرير كامل']) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const state = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل التقرير بكرا الساعة ١٧', 42, at);
  await forward(2, pending, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: null });
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('a planned attachment is scoped to the exact named report', async t => {
  const { replyOutcome } = require('../src/replies');
  const pending = 'رفعت تقرير الحضور بس مرفق تقرير الحضور بكرا';
  const complete = pending + '، وبعدين أرسلت مرفق تقرير الحضور';
  for (const text of [
    pending, 'رفعت تقرير الحضور بالكامل، بس مرفق تقرير الحضور بكرا',
    'رفعت تقرير الحضور بس مرفق تقرير الحضور رح أبعثه',
    'رفعت تقرير الحضور والمرفق رح أرفعه',
    'رفعت تقرير الحضور لكن رح أبعث مرفق تقرير الحضور',
    'تقرير الحضور انرفع، بس رح أبعث مرفق تقرير الحضور بكرا',
    pending + '، وبعدين أرسلت مرفق تقرير المتابعة',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت تقرير الحضور بس مرفق تقرير المتابعة بكرا',
    'رفعت تقرير الحضور لكن رح أبعث مرفق تقرير المتابعة',
    'رفعت تقرير الحضور ومرفق تقرير الحضور الساعة ١٧', complete,
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const state = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, pending, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: null });
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('an attachment still uploading does not complete its report', async t => {
  const { replyOutcome } = require('../src/replies');
  const pending = 'رفعت تقرير الحضور والمرفق قيد الرفع';
  const complete = pending + '، وبعدين أرسلت مرفق تقرير الحضور';
  for (const text of [
    pending, 'رفعت التقرير بس المرفق عم ينرفع', 'رفعت التقرير والمرفق جاري الرفع',
    'تقرير الحضور انرفع، بس مرفق تقرير الحضور قيد التحميل',
    'رفعت تقرير الحضور، ومرفق تقرير الحضور مفقود',
    pending + '، وبعدين أرسلت مرفق تقرير المتابعة',
    pending + '، وبعدين رح أبعث المرفق',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت تقرير الحضور بس ملف العرض قيد الرفع',
    'رفعت تقرير الحضور بس مرفق تقرير المتابعة عم ينرفع', complete,
    'رفعت تقرير الحضور والمرفق انرفع',
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const state = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, pending, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: null });
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('a failed upload of the same report attachment requires a successful resend', async t => {
  const { replyOutcome } = require('../src/replies');
  const failed = 'رفعت تقرير الحضور بس فشل رفع مرفق تقرير الحضور';
  const complete = failed + '، وبعدين أرسلت مرفق تقرير الحضور';
  for (const text of [
    failed, 'رفعت التقرير بس فشل رفع المرفق', 'رفعت التقرير بس انقطع رفع المرفق',
    'رفعت التقرير بس المرفق توقف رفعه', 'رفعت التقرير بس جاري رفع المرفق',
    'رفعت تقرير الحضور وعم برفع مرفق تقرير الحضور', 'التقرير انرفع، بس فشل رفع المرفق',
    failed + '، وبعدين رح أرفع المرفق', failed + '، وبعدين أرسلت مرفق تقرير المتابعة',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت التقرير بس فشل رفع مرفق العرض', 'رفعت تقرير الحضور بس انقطع رفع مرفق تقرير المتابعة',
    'رفعت تقرير الحضور بس جاري رفع مرفق تقرير المتابعة', complete,
    'رفعت التقرير بس فشل رفع المرفق، وبعدين أرسلت التقرير كامل',
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const state = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, failed, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: null });
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('an empty report file or attachment stays open until a confirmed replacement', async t => {
  const { replyOutcome } = require('../src/replies');
  const empty = 'رفعت تقرير الحضور بس مرفق تقرير الحضور طلع فاضي';
  const complete = empty + ' وبعدين أرسلت مرفق تقرير الحضور';
  for (const text of [
    empty, 'رفعت التقرير بس الملف طلع فاضي', 'رفعت التقرير بس المرفق فاضي',
    'رفعت التقرير بس ملف التقرير فارغ', 'رفعت التقرير بس التقرير نفسه فاضي',
    'تقرير الحضور انرفع، بس ملف تقرير الحضور كان فارغًا',
    empty + ' وبعدين رح أرفع المرفق', empty + ' وبعدين أرسلت مرفق تقرير المتابعة',
    empty + ' وبعدين أرسلت تقرير الحضور', 'رفعت التقرير بس التقرير فاضي وبعدين أرسلت المرفق',
    'رفعت التقرير بس الملف طلع فاضي وبعدين أرسلت الملف الثاني',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت تقرير الحضور بس مرفق تقرير المتابعة طلع فاضي',
    'رفعت تقرير الحضور بس ملف تقرير المتابعة فارغ', 'رفعت التقرير بس ملف العرض فاضي',
    'رفعت التقرير وملفه مليان',
    'رفعت التقرير بس الملف طلع فاضي وبعدين رفعت الملف من جديد',
    empty + ' وبعدين أرسلت تقرير الحضور كامل', complete,
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const state = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  const reminders = [];
  const remind = () => sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, empty, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: null });
  await remind();
  assert.deepEqual(reminders, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  await remind();
  assert.deepEqual(reminders, [1000]);
  assert.deepEqual(state(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('an explicit same-attachment resend supersedes a prior no-upload or no-arrival report', async t => {
  const { replyOutcome } = require('../src/replies');
  const missing = 'رفعت تقرير الحضور، ومرفق تقرير الحضور ما انرفع';
  const complete = missing + '، وبعدين رفعت مرفق تقرير الحضور';
  for (const text of [
    complete, 'رفعت التقرير بس المرفق ما انرفع، وبعدين رفعته',
    'رفعت التقرير والمرفق ما وصل، وبعدين رفعت المرفق',
    'التقرير انرفع، بس المرفق ما انرفع، وبعدين أرسلته',
    'رفعت التقرير، المرفق لم يتم رفعه، ثم رفعت المرفق',
  ]) assert.equal(replyOutcome(text), 'done', text);
  for (const text of [
    missing, missing + '، وبعدين رفعت مرفق تقرير المتابعة',
    missing + '، وبعدين رح أرفعه', missing + '، وبعدين رفعته بس ناقص صفحة',
    missing + '، وبعدين رفعته، بس ما وصل', 'رفعت تقرير الحضور، ومرفق تقرير المتابعة ما انرفع، وبعدين رفعته',
    'ما رفعت التقرير، المرفق ما انرفع، وبعدين رفعت المرفق',
  ]) assert.equal(replyOutcome(text), 'followup', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const state = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, missing, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: null });
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('an attachment retry needs no comma but still requires a completed resend', async t => {
  const { replyOutcome } = require('../src/replies');
  const failed = 'رفعت التقرير بس المرفق ما انرفع';
  const resent = failed + ' وبعدين رفعته';
  for (const text of [
    resent, 'رفعت التقرير والمرفق ما وصل وبعدين بعثته',
    'رفعت تقرير الحضور بس مرفق تقرير الحضور ما انرفع وبعدها رفعت مرفق تقرير الحضور',
    'رفعت التقرير بس المرفق قيد الرفع ثم أرسلت المرفق',
    'رفعت التقرير بس المرفق بعدين وبعدين أرسلت المرفق',
    'رفعت التقرير بس فشل رفع المرفق وبعدين رفعته',
  ]) assert.equal(replyOutcome(text), 'done', text);
  for (const text of [
    failed + ' وبعدين رح أرفعه', failed + ' وبعدين رفعت العرض',
    failed + ' وبعدين رفعته بس ما وصل',
    'رفعت التقرير بس المرفق قيد الرفع وبعدين رح أرسله',
    'رفعت التقرير بس فشل رفع المرفق وبعدين أرسلت مرفق العرض',
    'رفعت التقرير بس فشل رفع المرفق وبعدين ما زبط الإرسال',
    'رفعت التقرير بس المرفق بعدين وبعدين رح أبعثه',
  ]) assert.equal(replyOutcome(text), 'followup', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const state = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل التقرير بكرا الساعة ١٧', 42, at);
  await forward(2, failed + ' وبعدين رح أرفعه', 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: null });
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent, [1000]);
  await forward(3, resent, 42, at + 120);
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('a failed attachment from another named report does not block the delivered report', async t => {
  const { replyOutcome } = require('../src/replies');
  const separate = 'رفعت تقرير الحضور ومرفق تقرير المتابعة ما انرفع';
  for (const text of [
    separate, 'رفعت تقرير الحضور، بس مرفق تقرير المتابعة ما وصل',
    'تقرير المتابعة انرفع، ومرفق تقرير الحضور ما انرفع',
  ]) assert.equal(replyOutcome(text), 'done', text);
  for (const text of [
    'رفعت تقرير الحضور ومرفق تقرير الحضور ما انرفع',
    'رفعت تقرير الحضور والمرفق ما انرفع',
    'رفعت التقرير ومرفق تقرير المتابعة ما انرفع',
    'ما رفعت تقرير الحضور ومرفق تقرير المتابعة ما انرفع',
    separate + '، بس التقرير الأول ما وصل', 'رفعت تقرير الحضور ومرفق تقرير المتابعة ما انرفع؟',
  ]) assert.equal(replyOutcome(text), 'followup', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٨', 42, at + 60);
  await forward(3, separate, 42, at + 120);
  const statuses = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status);
  const link = () => ({ ...db.prepare('SELECT candidate_id,task_id,outcome FROM messages WHERE id=3').get() });
  assert.deepEqual(link(), { candidate_id: 1, task_id: null, outcome: 'done' });
  assert.match(cards.get(1002).text, /التكليف #1: تقرير الحضور/u);
  assert.deepEqual(statuses(), ['waiting', 'waiting']);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(link(), { candidate_id: 1, task_id: 1, outcome: 'done' });
  assert.deepEqual(statuses(), ['done', 'waiting']);
  const alerts = [];
  await sendReminders(db, new Date('2027-01-02T16:00:00Z'), async (_text, replyTo) => alerts.push(replyTo));
  assert.deepEqual(alerts, [1001]);
});

test('a legacy confirmed outcome is shown beside the current interpretation without rewriting the task', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  api.send = async () => {};
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل التقرير بكرا الساعة ١٧', 42, at);
  await forward(2, 'رفعت التقرير إلا الصفحتين الأخيرتين', 42, at + 60);
  await press(1001, 'تأكيد الربط');
  // Emulate the confirmed decision from an earlier version without
  // changing the message text or linking it to a different task.
  db.exec("UPDATE messages SET outcome='done' WHERE id=2; UPDATE tasks SET status='done' WHERE id=1");
  const snapshot = () => ({
    task: { ...db.prepare('SELECT status,last_reply_id,due_at,last_reminder_for FROM tasks WHERE id=1').get() },
    reply: { ...db.prepare('SELECT review,outcome,task_id FROM messages WHERE id=2').get() },
    exportVersion: db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value,
  });
  const prior = snapshot();
  const due = '2027-01-02T15:00:00.000Z';
  assert.deepEqual(prior.task, { status: 'done', last_reply_id: 2, due_at: due, last_reminder_for: null });
  const open = message_id => update({ message: { chat, from: { id: 11 }, message_id, text: '/task 1' } });
  const warning = /مراجعة الردّ #2: المحفوظ «تسليم»، والتصنيف الحالي «متابعة»\. لم تتغيّر حالة التكليف\./u;
  await open(3);
  assert.match(cards.get(1000).text, warning);
  assert.deepEqual(snapshot(), prior);

  const alerts = [];
  const tick = () => sendReminders(db, new Date(due), async (_text, replyTo) => alerts.push(replyTo));
  await tick();
  assert.deepEqual(alerts, []);
  await press(1001, 'اختيار تكليف آخر');
  assert.match(cards.get(1001).text, warning);
  await press(1001, '#1');
  assert.match(cards.get(1001).text, /التصنيف المقترح بعد تأكيد التعديل: متابعة/u);
  assert.deepEqual(snapshot(), prior);
  await press(1001, 'إلغاء');
  assert.deepEqual(snapshot(), prior);
  await tick();
  assert.deepEqual(alerts, []);
  await press(1001, 'اختيار تكليف آخر');
  await press(1001, '#1');
  assert.match(cards.get(1001).text, /التصنيف المقترح بعد تأكيد التعديل: متابعة/u);
  await press(1001, 'تأكيد الربط والتعديل');
  assert.deepEqual(snapshot().task, { ...prior.task, status: 'following' });
  assert.deepEqual(snapshot().reply, { ...prior.reply, outcome: 'followup' });
  assert.notEqual(snapshot().exportVersion, prior.exportVersion);
  await open(4);
  assert.doesNotMatch(cards.get(1000).text, warning);
  await tick();
  await tick();
  assert.deepEqual(alerts, [1000]);
});

test('confirming an unchanged reply correction clears only the draft and does not queue Excel', async t => {
  const { passiveCardUpdate } = require('../src/bot');
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, api } = fixture(t, now);
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل التقرير بكرا الساعة ١٧', 42, at);
  await forward(2, 'رفعت التقرير', 42, at + 60);
  await press(1001, 'تأكيد الربط');
  const notices = [];
  api.answer = async (_id, notice) => notices.push(notice);
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for,last_reply_id FROM tasks WHERE id=1').get() });
  const reply = () => ({ ...db.prepare('SELECT task_id,candidate_id,review,outcome,draft FROM messages WHERE id=2').get() });
  const pending = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
  const priorTask = task(), priorReply = reply();
  for (const version of [undefined, '41']) {
    db.prepare("DELETE FROM settings WHERE key='export_pending'").run();
    if (version != null) db.prepare("INSERT INTO settings(key,value) VALUES('export_pending',?)").run(version);
    await press(1001, 'اختيار تكليف آخر');
    await press(1001, '#1');
    assert.ok(reply().draft);
    assert.equal(await press(1001, 'تأكيد الربط والتعديل'), passiveCardUpdate);
    assert.deepEqual(task(), priorTask);
    assert.deepEqual(reply(), priorReply);
    assert.equal(pending(), version);
    assert.match(notices.at(-1), /لم يُطلب رفع ملفات جديدة/u);
    assert.match(cards.get(1001).text, /تم تأكيد الربط/u);
  }
});

test('reconfirming the original trainer leaves a stable task and its already-sent reminder unchanged', async t => {
  const { passiveCardUpdate } = require('../src/bot');
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press, api, chat, update } = fixture(t, now);
  const at = now.getTime() / 1000;
  const due = '2027-01-02T15:00:00.000Z';
  await forward(1, 'أرسل التقرير بكرا الساعة ١٧', 42, at);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1000]);
  await forward(2, 'رفعت التقرير', 42, at + 60);
  await press(1001, 'تأكيد الربط');
  api.send = async () => {};
  await update({ message: { chat, from: { id: 11 }, message_id: 3, text: '/task 1' } });
  const task = () => ({ ...db.prepare('SELECT trainer_id,status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=1').get() });
  const reply = () => ({ ...db.prepare('SELECT trainer_id,review,task_id,outcome FROM messages WHERE id=2').get() });
  const dirty = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
  const notices = [];
  api.answer = async (_id, notice) => notices.push(notice);
  const prior = task(), linked = reply();
  assert.deepEqual(prior, { trainer_id: 'a', status: 'done', due_at: due, last_reply_id: 2, last_reminder_for: due });
  for (const version of [undefined, '41']) {
    db.prepare("DELETE FROM settings WHERE key='export_pending'").run();
    if (version != null) db.prepare("INSERT INTO settings(key,value) VALUES('export_pending',?)").run(version);
    await press(1000, 'تعديل المدرب');
    await press(1000, 'أحمد');
    assert.equal(await press(1000, 'تأكيد التعديل'), passiveCardUpdate);
    assert.deepEqual(task(), prior);
    assert.deepEqual(reply(), linked);
    assert.equal(dirty(), version);
    assert.match(notices.at(-1), /لم يُطلب رفع ملفات جديدة/u);
  }
  await press(1000, 'تعديل المدرب');
  await press(1000, 'سامي');
  await press(1000, 'تأكيد التعديل');
  assert.deepEqual(task(), { ...prior, trainer_id: 'b', status: 'waiting', last_reply_id: null });
  assert.deepEqual(reply(), { ...linked, review: 'pending', task_id: null });
  assert.equal(dirty(), '42');
});

test('the same trainer can repair a legacy deadline but does not restore an intentionally cleared one', async t => {
  const { db, forward, press } = fixture(t);
  const { passiveCardUpdate } = require('../src/bot');
  await forward(1, 'أرسل التقرير بكرا الساعة ١٧', 42);
  db.exec("UPDATE tasks SET due_at=NULL,due_draft=NULL,due_cleared=0 WHERE id=1; DELETE FROM settings WHERE key='export_pending';");
  await press(1000, 'تعديل المدرب');
  await press(1000, 'أحمد');
  await press(1000, 'تأكيد التعديل');
  assert.equal(db.prepare('SELECT due_at FROM tasks WHERE id=1').get().due_at, '2025-01-07T15:00:00.000Z');
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value, '1');
  await press(1000, 'إزالة الموعد');
  await press(1000, 'تأكيد إزالة الموعد');
  db.prepare("DELETE FROM settings WHERE key='export_pending'").run();
  await press(1000, 'تعديل المدرب');
  await press(1000, 'أحمد');
  assert.equal(await press(1000, 'تأكيد التعديل'), passiveCardUpdate);
  assert.deepEqual({ ...db.prepare('SELECT due_at,due_cleared FROM tasks WHERE id=1').get() }, { due_at: null, due_cleared: 1 });
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get(), undefined);
});

test('sending numbered pages from a report is a follow-up until the full report is confirmed', async t => {
  const { replyOutcome } = require('../src/replies');
  const partial = 'رفعت أول صفحتين من تقرير الحضور';
  const full = 'رفعت أول صفحتين من تقرير الحضور، وبعدين أرسلت تقرير الحضور كامل';
  for (const text of [
    partial, 'رفعت آخر صفحتين من التقرير', 'رفعت صفحة رقم ٢ من التقرير', 'رفعت أول صفحتين من التقرير بس',
    'رفعت أول صفحتين من التقرير. شكرًا', partial + '، وبعدين رح أرسل تقرير الحضور كامل',
    partial + '، وبعدين أرسلت تقرير المتابعة كامل',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [full, 'رفعت أول صفحتين من التقرير، وبعدين رفعته كامل',
    'رفعت تقرير الحضور من صفحتين', 'بعثت تقرير الحضور رقم ٢', 'رفعت تقرير الحضور المكوّن من صفحتين']) {
    assert.equal(replyOutcome(text), 'done', text);
  }

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  const due = '2027-01-02T15:00:00.000Z';
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, partial, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: null });
  const alerts = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => alerts.push(replyTo));
  assert.deepEqual(alerts, [1000]);
  await forward(3, full, 42, at + 120);
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('excepting the last two pages or sending the first two is not a complete report', async t => {
  const { replyOutcome } = require('../src/replies');
  const exception = 'رفعت التقرير إلا الصفحتين الأخيرتين';
  const complete = exception + '، وبعدين أرسلت التقرير كامل';
  for (const text of [exception, 'أرسلت الصفحتين الأوليين من تقرير الحضور فقط',
    'أرسلت الصفحتين الأولتين من التقرير فقط', 'رفعت التقرير لكن الصفحتان الأخيرتان ناقصتان',
    'رفعت التقرير لكن آخر صفحتين ناقصات', 'رفعت تقرير الحضور، الصفحتان الأخيرتان من تقرير الحضور مفقودتان',
    exception + '، وبعدين رح أرسل التقرير كامل']) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of ['أرسلت التقرير من صفحتين', 'رفعت تقرير الحضور رقم ٢',
    'رفعت تقرير الحضور، الصفحتان الأخيرتان من التقرير الآخر ناقصتان', complete]) {
    assert.equal(replyOutcome(text), 'done', text);
  }

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل التقرير بكرا الساعة ١٧', 42, at);
  await forward(2, exception, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: null });
  const alerts = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => alerts.push(replyTo));
  assert.deepEqual(alerts, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('explicitly leaving out the first or last pages does not complete a document', async t => {
  const { replyOutcome } = require('../src/replies');
  for (const reply of ['أرسلت التقرير بدون أول صفحتين', 'رفعت تقرير الحضور عدا آخر صفحتين',
    'التقرير انبعت من دون آخر ٣ صفحات', 'أرسلت الملف باستثناء أول ۲ صفحة', 'أرسلت التقرير بدون صفحة رقم ٣']) {
    assert.equal(replyOutcome(reply), 'followup', reply);
  }
  for (const reply of ['أرسلت التقرير بدون أول ٠ صفحات', 'أرسلت التقرير، بس العرض بدون أول صفحتين',
    'أرسلت التقرير بدون ملاحظات إضافية', 'أرسلت التقرير كاملًا']) {
    assert.equal(replyOutcome(reply), 'done', reply);
  }
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const due = '2027-01-02T15:00:00.000Z';
  await forward(1, 'أرسل التقرير بتاريخ 2027-01-02 الساعة ١٧', 42, now.getTime() / 1000);
  await forward(2, 'أرسلت التقرير بدون أول صفحتين', 42, now.getTime() / 1000 + 1);
  await press(1001, 'تأكيد الربط');
  const task = db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get();
  assert.deepEqual({ ...task }, { status: 'following', due_at: due, last_reminder_for: null });
  assert.equal(dueReminderCount(db, new Date(due)), 1);
});

test('a promise or unrelated delivery does not complete a document with missing pages', async t => {
  const { replyOutcome } = require('../src/replies');
  for (const reply of ['أرسلت التقرير بدون أول صفحتين، وبعدين رح أرسلهم',
    'أرسلت التقرير بدون أول صفحتين، وبعدين أرسلت العرض',
    'أرسلت التقرير بس التقرير ناقص صفحتين، ثم أرسلت العرض كامل',
    'أرسلت التقرير بدون أول صفحتين، وبعدين أرسلت تقرير الحضور كامل']) {
    assert.equal(replyOutcome(reply), 'followup', reply);
  }
  for (const reply of ['أرسلت التقرير بدون أول صفحتين، وبعدين أرسلت التقرير كامل',
    'رفعت التقرير ناقص صفحة، وبعدها رفعته كامل',
    'أرسلت التقرير كامل، وبعدين أرسلت العرض']) {
    assert.equal(replyOutcome(reply), 'done', reply);
  }
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  await forward(1, 'أرسل التقرير بتاريخ 2027-01-02 الساعة ١٧', 42, now.getTime() / 1000);
  const state = () => db.prepare('SELECT status FROM tasks WHERE id=1').get().status;
  const due = new Date('2027-01-02T15:00:00Z');
  await forward(2, 'أرسلت التقرير بدون أول صفحتين، وبعدين رح أرسلهم', 42, now.getTime() / 1000 + 1);
  await press(1001, 'تأكيد الربط');
  assert.equal(state(), 'following');
  assert.equal(dueReminderCount(db, due), 1);
  await forward(3, 'أرسلت التقرير بدون أول صفحتين، وبعدين أرسلت التقرير كامل', 42, now.getTime() / 1000 + 2);
  assert.equal(state(), 'following');
  await press(1002, 'تأكيد الربط');
  assert.equal(state(), 'done');
  assert.equal(dueReminderCount(db, due), 0);
});

for (const [kind, uploadReply] of [
  ['failed', 'رفعت التقرير بس الرفع فشل'], ['stalled', 'رفعت التقرير بس التحميل علق'],
  ['stopped at 90%', 'رفعت التقرير بس الرفع وقف عند ٩٠٪'],
]) test(`a ${kind} upload leaves the task open after linking and keeps its reminder`, async t => {
  const { replyOutcome } = require('../src/replies');
  for (const reply of ['رفعت التقرير بس الرفع فشل', 'رفعت التقرير، لكن فشل رفع التقرير',
    'رفعت التقرير بس الرفع فشل، وبعدين رفعت الفيديو', 'رفعت التقرير بس الرفع فشل، وبعدين رح أعيد رفع التقرير',
    'رفعت التقرير بس التحميل علق', 'رفعت التقرير، لكن الرفع عالق', 'رفعت التقرير بس رفع التقرير علّق',
    'رفعت التقرير بس التحميل علق، وبعدين رفعت الفيديو',
    'رفعت التقرير بس التحميل علق، وبعدين رح أعيد رفع التقرير',
    'رفعت التقرير بس الرفع وقف عند ٩٠٪', 'رفعت التقرير بس التحميل توقف عند 90%',
    'رفعت تقرير الحضور، لكن رفع تقرير الحضور انقطع عند ۹۰٪',
    'رفعت التقرير بس الرفع وقف عند ٩٠٪، وبعدين رفعت الفيديو',
    'رفعت التقرير بس الرفع وقف عند ٩٠٪، وبعدين رح أعيد رفع التقرير']) {
    assert.equal(replyOutcome(reply), 'followup', reply);
  }
  for (const reply of ['رفعت التقرير', 'رفعت التقرير بس رفع الفيديو فشل',
    'رفعت التقرير بس الرفع فشل، وبعدين أعدت رفع التقرير',
    'رفعت التقرير بس رفع الفيديو علق', 'رفعت التقرير، بس المشرف علّق على التقرير',
    'رفعت التقرير بس التحميل علق، وبعدين أعدت رفع التقرير',
    'رفعت التقرير بس رفع الفيديو وقف عند ٩٠٪', 'رفعت التقرير وكان التقييم ٩٠٪',
    'رفعت التقرير بس الرفع وقف عند ٩٠٪، وبعدين أعدت رفع التقرير']) {
    assert.equal(replyOutcome(reply), 'done', reply);
  }
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  await forward(1, 'ارفع التقرير بتاريخ 2027-01-02 الساعة ١٧', 42, now.getTime() / 1000);
  await forward(2, uploadReply, 42, now.getTime() / 1000 + 1);
  await press(1001, 'تأكيد الربط');
  const task = () => db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get();
  const due = '2027-01-02T15:00:00.000Z';
  assert.deepEqual({ ...task() }, { status: 'following', due_at: due, last_reminder_for: null });
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  await sendReminders(db, new Date('2027-01-02T15:01:00Z'), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent, [1000]);
});

test('stopped upload and its resend propose the named report rather than a newer task', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل تقرير الحضور بتاريخ 2027-01-02 الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة', 42, at + 10);
  const task = id => db.prepare('SELECT status,last_reply_id FROM tasks WHERE id=?').get(id);
  const reply = id => db.prepare('SELECT candidate_id,review FROM messages WHERE id=?').get(id);
  const untouched = task(2);
  await forward(3, 'رفعت تقرير الحضور بس الرفع وقف عند ٩٠٪', 42, at + 20);
  assert.equal(reply(3).candidate_id, 1);
  await press(1002, 'تأكيد الربط');
  assert.equal(task(1).status, 'following');
  await forward(4, 'رفعت تقرير الحضور، الرفع وقف عند ٩٠٪، وبعدين أعدت رفع تقرير الحضور', 42, at + 30);
  assert.equal(reply(4).candidate_id, 1);
  assert.equal(task(1).status, 'following');
  assert.deepEqual(task(2), untouched);
  await press(1003, 'تأكيد الربط');
  assert.deepEqual({ ...task(1) }, { status: 'done', last_reply_id: 4 });
  assert.deepEqual(task(2), untouched);
});

test('a file still processing at 100% keeps the named task open until a confirmed resend', async t => {
  const { replyOutcome } = require('../src/replies');
  for (const reply of ['رفعت التقرير بس الرفع قيد المعالجة',
    'رفعت التقرير لكن التحميل وصل إلى 100% وتحت المعالجة',
    'رفعت تقرير الحضور، لكن رفع تقرير الحضور وصل ۱۰۰٪ وقيد المعالجة',
    'رفعت التقرير بس الرفع ١٠٠٪ ولسه قيد المعالجة',
    'رفعت التقرير بس الرفع وصل ١٠٠٪ وقيد المعالجة، وبعدين رفعت الفيديو',
    'رفعت التقرير بس الرفع وصل ١٠٠٪ وقيد المعالجة، وبعدين رح أعيد رفع التقرير']) {
    assert.equal(replyOutcome(reply), 'followup', reply);
  }
  for (const reply of ['رفعت التقرير وكان التحميل ١٠٠٪',
    'رفعت التقرير، ورفع الفيديو قيد المعالجة',
    'رفعت التقرير لكن رفع الفيديو وصل ١٠٠٪ وقيد المعالجة',
    'رفعت التقرير والمشرف قيد المراجعة',
    'رفعت تقرير الحضور بس الرفع ١٠٠٪ ولسه قيد المعالجة، وبعدها أعدت رفع تقرير الحضور']) {
    assert.equal(replyOutcome(reply), 'done', reply);
  }
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل تقرير الحضور بتاريخ 2027-01-02 الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة', 42, at + 10);
  const task = id => db.prepare('SELECT status,last_reply_id FROM tasks WHERE id=?').get(id);
  const reply = id => db.prepare('SELECT candidate_id,outcome FROM messages WHERE id=?').get(id);
  const untouched = task(2);
  const due = new Date('2027-01-02T15:00:00Z');
  await forward(3, 'رفعت تقرير الحضور بس الرفع وصل ١٠٠٪ وقيد المعالجة', 42, at + 20);
  assert.deepEqual({ ...reply(3) }, { candidate_id: 1, outcome: 'followup' });
  await press(1002, 'تأكيد الربط');
  assert.equal(task(1).status, 'following');
  assert.equal(dueReminderCount(db, due), 1);
  await forward(4, 'رفعت تقرير الحضور، رفع تقرير الحضور ١٠٠٪ ولسه قيد المعالجة، وبعدها أعدت رفع تقرير الحضور', 42, at + 30);
  assert.deepEqual({ ...reply(4) }, { candidate_id: 1, outcome: 'done' });
  assert.equal(task(1).status, 'following');
  assert.equal(dueReminderCount(db, due), 1);
  await press(1003, 'تأكيد الربط');
  assert.deepEqual({ ...task(1) }, { status: 'done', last_reply_id: 4 });
  assert.equal(dueReminderCount(db, due), 0);
  assert.deepEqual(task(2), untouched);
});

test('failed processing withdraws only the affected report until that report is reuploaded', () => {
  const { replyOutcome } = require('../src/replies');
  for (const reply of ['رفعت تقرير الحضور بس المعالجة فشلت',
    'رفعت تقرير الحضور، لكن التحميل فشل أثناء المعالجة',
    'رفعت تقرير الحضور بس رفع تقرير الحضور فشل أثناء المعالجة',
    'رفعت تقرير الحضور بس معالجة تقرير الحضور فشلت',
    'رفعت تقرير الحضور بس فشلت معالجة تقرير الحضور',
    'رفعت تقرير الحضور بس المعالجة فشلت، وبعدين رفعت تقرير المتابعة',
    'رفعت تقرير الحضور بس المعالجة فشلت، وبعدين رح أعيد رفع تقرير الحضور']) {
    assert.equal(replyOutcome(reply), 'followup', reply);
  }
  for (const reply of ['رفعت تقرير الحضور، لكن رفع تقرير المتابعة فشل أثناء المعالجة',
    'رفعت تقرير الحضور بس معالجة تقرير المتابعة فشلت',
    'رفعت تقرير الحضور بس فشلت معالجة تقرير المتابعة',
    'رفعت تقرير الحضور بس معالجة البيانات فشلت',
    'رفعت تقرير الحضور، المعالجة فشلت، وبعدين أعدت رفع تقرير الحضور']) {
    assert.equal(replyOutcome(reply), 'done', reply);
  }
});

test('a named delivery with another upload problem proposes only its exact task', async t => {
  const { candidates, suggestTask } = require('../src/replies');
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  const separate = [
    'رفعت تقرير الحضور، لكن رفع تقرير المتابعة فشل أثناء المعالجة',
    'رفعت تقرير الحضور، لكن معالجة تقرير المتابعة فشلت',
    'رفعت تقرير الحضور، لكن رفع تقرير المتابعة قيد المعالجة',
    'رفعت تقرير الحضور، لكن رفع تقرير المتابعة وقف عند ٩٠٪',
  ];
  await forward(1, 'أرسل تقرير الحضور بتاريخ 2027-01-02 الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بتاريخ 2027-01-02 الساعة ١٧', 42, at + 1);
  const task = id => db.prepare('SELECT status,last_reply_id FROM tasks WHERE id=?').get(id);
  const reply = id => db.prepare('SELECT candidate_id,outcome FROM messages WHERE id=?').get(id);
  const untouched = task(2);
  for (const [i, text] of separate.entries()) {
    const id = i + 3;
    await forward(id, text, 42, at + id);
    assert.deepEqual({ ...reply(id) }, { candidate_id: 1, outcome: 'done' }, text);
    assert.equal(task(1).status, 'waiting');
    assert.deepEqual(task(2), untouched);
  }
  const due = new Date('2027-01-02T15:00:00Z');
  assert.equal(dueReminderCount(db, due), 2);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual({ ...task(1) }, { status: 'done', last_reply_id: 3 });
  assert.deepEqual(task(2), untouched);
  const reminders = [];
  await sendReminders(db, due, async (_text, card) => reminders.push(card));
  assert.deepEqual(reminders, [1001]);

  // Even with open alternatives, a missing exact report doesn't nominate one.
  const onlyOther = candidates(db, 'a').filter(({ id }) => id === 2);
  assert.equal(onlyOther.length, 1);
  assert.equal(suggestTask(onlyOther, { original_text: separate[2] }), undefined);

  await forward(8, 'أرسل تقرير الحضور', 42, at + 8);
  await forward(9, 'أرسل تقرير الحضور', 42, at + 9);
  await forward(10, separate[0], 42, at + 10);
  assert.deepEqual({ ...reply(10) }, { candidate_id: null, outcome: 'done' });
  assert.equal(task(8).status, 'waiting');
  assert.equal(task(9).status, 'waiting');
});

test('a custom report name matches exactly in a reply about two uploads', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  const status = id => db.prepare('SELECT status FROM tasks WHERE id=?').get(id).status;
  const reply = id => ({ ...db.prepare('SELECT candidate_id,outcome FROM messages WHERE id=?').get(id) });
  const mixed = 'رفعت تقرير السلامة، لكن رفع تقرير المتابعة قيد المعالجة';
  await forward(1, 'أرسل تقرير المتابعة', 42, at);
  await forward(2, 'أرسل تقرير السلامة الأسبوعي', 42, at + 1);
  await forward(3, mixed, 42, at + 2);
  assert.deepEqual(reply(3), { candidate_id: null, outcome: 'done' });
  await forward(4, 'أرسل تقرير السلامة بتاريخ 2027-01-02 الساعة ١٧', 42, at + 3);
  await forward(5, 'أرسل تقرير المتابعة', 42, at + 4);
  await forward(6, 'رفعت تقرير السلامة بس فشلت معالجة تقرير السلامة', 42, at + 5);
  assert.deepEqual(reply(6), { candidate_id: 4, outcome: 'followup' });
  await press(1005, 'تأكيد الربط');
  assert.equal(status(4), 'following');
  assert.equal(dueReminderCount(db, new Date('2027-01-02T15:00:00Z')), 1);
  await forward(7, 'رفعت تقرير السلامة، المعالجة فشلت، وبعدين أعدت رفع تقرير السلامة', 42, at + 6);
  assert.deepEqual(reply(7), { candidate_id: 4, outcome: 'done' });
  await forward(8, mixed, 42, at + 7);
  assert.deepEqual(reply(8), { candidate_id: 4, outcome: 'done' });
  assert.equal(status(4), 'following');
  await press(1007, 'تأكيد الربط');
  assert.equal(status(4), 'done');
  for (const id of [1, 2, 5]) assert.equal(status(id), 'waiting');
});

test('a polite completed delivery waits for confirmation on the named task', async t => {
  const { replyOutcome } = require('../src/replies');
  assert.equal(replyOutcome('لو سمحت تم إرسال التقرير بكرا'), 'followup');
  assert.equal(replyOutcome('تم إرسال تقرير الحضور بكرا'), 'followup');
  assert.equal(replyOutcome('لو سمحت تم إرسال التقرير لاجتماع بكرا'), 'done');
  assert.equal(replyOutcome('لو سمحت رفعت التقرير؟'), 'followup');
  assert.equal(replyOutcome('لو سمحت رفعت التقرير بس الرفع فشل'), 'followup');
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل تقرير الحضور بتاريخ 2027-01-02 الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بتاريخ 2027-01-02 الساعة ١٧', 42, at + 1);
  const text = 'لو سمحت رفعت تقرير الحضور';
  await forward(3, text, 42, at + 2);
  await forward(3, text, 42, at + 2);
  const state = () => db.prepare('SELECT id,status,last_reply_id FROM tasks ORDER BY id').all().map(row => ({ ...row }));
  assert.deepEqual(state(), [{ id: 1, status: 'waiting', last_reply_id: null }, { id: 2, status: 'waiting', last_reply_id: null }]);
  assert.deepEqual({ ...db.prepare('SELECT original_text,type,review,outcome,candidate_id FROM messages WHERE id=3').get() },
    { original_text: text, type: 'reply', review: 'pending', outcome: 'done', candidate_id: 1 });
  const due = new Date('2027-01-02T15:00:00Z');
  assert.equal(dueReminderCount(db, due), 2);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), [{ id: 1, status: 'done', last_reply_id: 3 }, { id: 2, status: 'waiting', last_reply_id: null }]);
  const sent = [];
  await sendReminders(db, due, async (_text, card) => sent.push(card));
  assert.deepEqual(sent, [1001]);
});

test('linking a polite promise does not create or close a task or suppress its reminder', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل التقرير بتاريخ 2027-01-02 الساعة ١٧', 42, at);
  for (const [i, text] of ['لو سمحت بكرا برفع التقرير', 'من فضلك لسه برفع التقرير'].entries()) {
    const id = i + 2;
    await forward(id, text, 42, at + id);
    assert.deepEqual({ ...db.prepare('SELECT original_text,type,review,outcome,candidate_id FROM messages WHERE id=?').get(id) },
      { original_text: text, type: 'reply', review: 'pending', outcome: 'followup', candidate_id: 1 });
    await press(999 + id, 'تأكيد الربط');
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'following');
  }
  assert.equal(db.prepare('SELECT count(*) AS total FROM tasks').get().total, 1);
  const due = new Date('2027-01-02T15:00:00Z');
  assert.equal(dueReminderCount(db, due), 1);
  const sent = [];
  await sendReminders(db, due, async (_text, card) => sent.push(card));
  await sendReminders(db, new Date('2027-01-02T15:01:00Z'), async (_text, card) => sent.push(card));
  assert.deepEqual(sent, [1000]);
});

test('a promise naming an exact report does not propose a newer or missing task', async t => {
  const { suggestTask } = require('../src/replies');
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل تقرير الحضور بتاريخ 2027-01-02 الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بتاريخ 2027-01-02 الساعة ١٧', 42, at + 1);
  const task = id => ({ ...db.prepare('SELECT status,last_reply_id FROM tasks WHERE id=?').get(id) });
  const untouched = task(2);
  const replies = ['لو سمحت بكرا برفع تقرير الحضور', 'من فضلك لسه برفع تقرير الحضور', 'لو سمحت برفع تقرير الحضور بكرا'];
  for (const [i, text] of replies.entries()) {
    const id = i + 3;
    await forward(id, text, 42, at + id);
    assert.deepEqual({ ...db.prepare('SELECT outcome,candidate_id,review FROM messages WHERE id=?').get(id) },
      { outcome: 'followup', candidate_id: 1, review: 'pending' }, text);
  }
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(task(1), { status: 'following', last_reply_id: 3 });
  assert.deepEqual(task(2), untouched);
  const due = new Date('2027-01-02T15:00:00Z');
  assert.equal(dueReminderCount(db, due), 2);
  const older = { id: 1, title: 'تقرير الحضور', requested_instant: 10 };
  const newer = { id: 2, title: 'تقرير المتابعة', requested_instant: 20 };
  const reply = { original_text: replies[0], original_instant: 30 };
  assert.equal(suggestTask([newer], reply), undefined);
  assert.equal(suggestTask([newer, older, { ...older, id: 9 }], reply), undefined);
  assert.equal(suggestTask([newer, { ...older, requested_instant: 40 }], reply), undefined);
  assert.equal(suggestTask([newer, older], { ...reply, original_text: 'بكرا برفع التقرير' })?.id, 2);
});

test('custom report promises require the whole name before suggesting a task', async t => {
  const { classify } = require('../src/assignments');
  const { suggestTask } = require('../src/replies');
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000;
  await forward(1, 'أرسل تقرير السلامة الميدانية بتاريخ 2027-01-02 الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير السلامة بتاريخ 2027-01-02 الساعة ١٧', 42, at + 1);
  const texts = ['لو سمحت بكرا برفع تقرير السلامة الميدانية', 'من فضلك لسه برفع تقرير السلامة الميدانية',
    'لو سمحت برفع تقرير السلامة الميدانية بكرا'];
  for (const [i, text] of texts.entries()) {
    const id = i + 3;
    await forward(id, text, 42, at + id);
    assert.deepEqual({ ...db.prepare('SELECT type,outcome,candidate_id,review FROM messages WHERE id=?').get(id) },
      { type: 'reply', outcome: 'followup', candidate_id: 1, review: 'pending' }, text);
  }
  assert.equal(classify('لو سمحت بكرا ارفع تقرير السلامة الميدانية'), 'request');
  const short = { id: 2, title: 'تقرير السلامة', requested_instant: 20 };
  const long = { id: 1, title: 'تقرير السلامة الميدانية', requested_instant: 10 };
  const reply = { original_text: texts[0], original_instant: 30 };
  assert.equal(suggestTask([short], reply), undefined);
  assert.equal(suggestTask([short, long, { ...long, id: 9 }], reply), undefined);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(db.prepare('SELECT id,status,last_reply_id FROM tasks ORDER BY id').all().map(row => ({ ...row })), [
    { id: 1, status: 'following', last_reply_id: 3 }, { id: 2, status: 'waiting', last_reply_id: null },
  ]);
  assert.equal(dueReminderCount(db, new Date('2027-01-02T15:00:00Z')), 2);
});

test('confirming a conditional completion reply leaves the task open', async t => {
  const { db, forward, press } = fixture(t);
  const status = () => db.prepare('SELECT status FROM tasks WHERE id=1').get().status;
  await forward(1, 'ارفع تقرير الحضور', 42);
  const replies = ['إذا رفعت التقرير بخبرك', 'تمام، لو تم إرسال التقرير بخبرك',
    'إذا كنت رفعت التقرير خبرني', 'لو أنت كنت قد بعثت الملف ابعثلي الرابط',
    'في حال كان قد تم إرسال التقرير خلّيني أعرف',
    'رفعت التقرير، إذا بدك نسخة ثانية خبرني'];
  for (const [index, text] of replies.entries()) {
    const id = index + 2;
    await forward(id, text, 42);
    const saved = db.prepare('SELECT type, original_text, outcome FROM messages WHERE id=?').get(id);
    const done = index === replies.length - 1;
    assert.equal(saved.type, 'reply', text);
    assert.equal(saved.original_text, text);
    assert.equal(saved.outcome, done ? 'done' : 'followup', text);
    assert.equal(status(), index === 0 ? 'waiting' : 'following');
    await press(999 + id, 'تأكيد الربط');
    assert.equal(status(), done ? 'done' : 'following', text);
  }
});

test('joined conditions and promises enter review without closing a task or stopping its reminder', async t => {
  const { db, forward, press } = fixture(t, new Date('2026-12-14T12:00:00Z'));
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  const due = '2026-12-15T14:00:00.000Z';
  const current = () => ({ ...db.prepare('SELECT status,due_at,last_reply_id FROM tasks WHERE id=1').get() });
  for (const [id, text] of [[2, 'وإذا رفعت تقرير الحضور بخبرك'], [3, 'حاضر، ورح أرفع تقرير الحضور بكرا']]) {
    await forward(id, text, 42);
    const reply = db.prepare('SELECT type,review,outcome,candidate_id,original_text FROM messages WHERE id=?').get(id);
    assert.deepEqual({ ...reply }, { type: 'reply', review: 'pending', outcome: 'followup', candidate_id: 1, original_text: text });
    assert.deepEqual(current(), { status: id === 2 ? 'waiting' : 'following', due_at: due, last_reply_id: id === 2 ? null : 2 });
    await press(999 + id, 'تأكيد الربط');
    assert.deepEqual(current(), { status: 'following', due_at: due, last_reply_id: id });
  }
  const reminders = [];
  await sendReminders(db, new Date(due), async (text, replyTo) => reminders.push({ text, replyTo }));
  assert.equal(reminders.length, 1);
  assert.match(reminders[0].text, /تقرير الحضور/u);
  assert.equal(reminders[0].replyTo, 1000);
  await forward(4, 'رفعت تقرير الحضور ورح أرفع العرض بكرا', 42);
  assert.equal(current().status, 'following');
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(current(), { status: 'done', due_at: due, last_reply_id: 4 });
});

test('joined delivery reports close only after coordinator confirmation and never for a draft with a pending final', async t => {
  const { db, forward, press } = fixture(t, new Date('2026-12-14T12:00:00Z'));
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  const due = '2026-12-15T14:00:00.000Z';
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reply_id FROM tasks WHERE id=1').get() });
  const reply = id => ({ ...db.prepare('SELECT type,review,outcome,candidate_id,original_text FROM messages WHERE id=?').get(id) });

  const partial = 'ورفعت مسودة تقرير الحضور، والنسخة النهائية بكرا';
  await forward(2, partial, 42);
  assert.deepEqual(reply(2), { type: 'reply', review: 'pending', outcome: 'followup', candidate_id: 1, original_text: partial });
  assert.deepEqual(task(), { status: 'waiting', due_at: due, last_reply_id: null });
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reply_id: 2 });

  const finished = 'ورفعت تقرير الحضور النهائي';
  await forward(3, finished, 42);
  assert.deepEqual(reply(3), { type: 'reply', review: 'pending', outcome: 'done', candidate_id: 1, original_text: finished });
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reply_id: 2 });
  const reminders = [];
  await sendReminders(db, new Date(due), async (text, replyTo) => reminders.push({ text, replyTo }));
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].replyTo, 1000);
  assert.match(reminders[0].text, /تقرير الحضور/u);
  await press(1002, 'تأكيد الربط');
  assert.equal(reply(3).review, 'confirmed');
  assert.deepEqual(task(), { status: 'done', due_at: due, last_reply_id: 3 });
});

test('confirming an emphasized condition leaves the reminder active until actual delivery', async t => {
  const { db, forward, press } = fixture(t, new Date('2026-12-14T12:00:00Z'));
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  const due = '2026-12-15T14:00:00.000Z';
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reply_id FROM tasks WHERE id=1').get() });
  const readReply = id => ({ ...db.prepare('SELECT type,review,outcome,candidate_id,original_text FROM messages WHERE id=?').get(id) });

  const conditional = 'لو كنت فعلاً رفعت تقرير الحضور بخبرك';
  await forward(2, conditional, 42);
  assert.deepEqual(readReply(2), { type: 'reply', review: 'pending', outcome: 'followup', candidate_id: 1, original_text: conditional });
  assert.deepEqual(task(), { status: 'waiting', due_at: due, last_reply_id: null });
  await press(1001, 'تأكيد الربط');
  assert.equal(readReply(2).review, 'confirmed');
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reply_id: 2 });

  const reminders = [];
  await sendReminders(db, new Date(due), async (text, replyTo) => reminders.push({ text, replyTo }));
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].replyTo, 1000);
  assert.match(reminders[0].text, /تقرير الحضور/u);

  await forward(3, 'رفعت تقرير الحضور، إذا فعلاً بدك نسخة ثانية بخبرك', 42);
  assert.equal(readReply(3).outcome, 'done');
  assert.equal(task().status, 'following');
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'done', due_at: due, last_reply_id: 3 });
});

test('a leading negative delivery reply is offered for confirmation and keeps the reminder active', async t => {
  const { db, forward, press } = fixture(t, new Date('2026-12-14T12:00:00Z'));
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  const due = '2026-12-15T14:00:00.000Z';
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reply_id FROM tasks WHERE id=1').get() });
  const reply = id => ({ ...db.prepare('SELECT type,review,outcome,candidate_id,original_text FROM messages WHERE id=?').get(id) });
  for (const [id, text] of [[2, 'وما بعثته'], [3, 'حاضر، ولم أرفع تقرير الحضور']]) {
    await forward(id, text, 42);
    assert.deepEqual(reply(id), { type: 'reply', review: 'pending', outcome: 'followup', candidate_id: 1, original_text: text });
    assert.deepEqual(task(), { status: id === 2 ? 'waiting' : 'following', due_at: due, last_reply_id: id === 2 ? null : 2 });
    await press(999 + id, 'تأكيد الربط');
    assert.equal(reply(id).review, 'confirmed');
    assert.deepEqual(task(), { status: 'following', due_at: due, last_reply_id: id });
  }
  const reminders = [];
  await sendReminders(db, new Date(due), async (text, replyTo) => reminders.push({ text, replyTo }));
  assert.equal(reminders.length, 1);
  assert.match(reminders[0].text, /تقرير الحضور/u);
  assert.equal(reminders[0].replyTo, 1000);
});

test('confirmed half-deliveries keep lecture and summary reminders active', async t => {
  for (const [subject, reply] of [
    ['المحاضرة', 'أرسلت نصف المحاضرة'],
    ['ملف التلاخيص', 'رفعت نصف ملف التلاخيص'],
  ]) {
    const { db, forward, press } = fixture(t);
    await forward(1, `ارفع ${subject} يوم ٢٠٢٦-١٢-١٥ الساعة ١٦`, 42);
    await forward(2, reply, 42);
    assert.equal(db.prepare('SELECT outcome FROM messages WHERE id=2').get().outcome, 'followup');
    await press(1001, 'تأكيد الربط');
    const task = db.prepare('SELECT status,due_at,last_reply_id FROM tasks WHERE id=1').get();
    assert.deepEqual({ ...task }, { status: 'following', due_at: '2026-12-15T14:00:00.000Z', last_reply_id: 2 });
    const sent = [];
    await sendReminders(db, new Date(task.due_at), async text => { sent.push(text); });
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes(subject));
  }
});

test('confirmed partial deliveries leave the task open and its reminder active', async t => {
  const { db, forward, press } = fixture(t);
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  const task = () => db.prepare('SELECT status,due_at FROM tasks WHERE id=1').get();
  const due = task().due_at;
  assert.equal(due, '2026-12-15T14:00:00.000Z');
  const partial = ['رفعت جزءًا من التقرير', 'تم إرسال التقرير جزئيًا', 'رفعت نصف التقرير',
    'أرسلت النصف الأول من التقرير', 'أرسلت نصف التقرير، شكرًا!',
    'أرسلت نصف التقرير\nشكرًا!',
    'أرسلت نسخة غير مكتملة من التقرير', 'بعثت فقط جزء من التقرير',
    'رفعت النصف الأول من التقرير، والباقي بكرا', 'رفعت أول صفحتين من التقرير والباقي بعد الاجتماع',
    'رفعت مسودة التقرير، والنسخة النهائية بكرا',
    'رفعت أول صفحتين من تقرير الحضور وباقي تقرير الحضور بعد الاجتماع',
    'رفعت مسودة تقرير الحضور، والنسخة النهائية من تقرير الحضور بكرا',
    'رفعت نصّ تقرير الحضور وباقي تقرير الحضور بكرا',
    'رفعت نصف تقرير الحضور والباقي بعد الاجتماع',
    'رفعت مسودة تقرير الحضور بس النسخة النهائية من تقرير الحضور بكرا',
    'رفعت نص تقرير الحضور ولكن باقي تقرير الحضور بعد الاجتماع',
    'رفعت نص تقرير الحضور والباقي الجمعة',
    'رفعت مسودة تقرير الحضور لكن النسخة النهائية من تقرير الحضور يوم الأحد',
    'رفعت نص تقرير الحضور والباقي الخميس ١٧:٣٠',
    'رفعت مسودة تقرير الحضور لكن النسخة النهائية من تقرير الحضور يوم ٢٠٢٦-١٢-٢٠',
    'رفعت مسودة تقرير الحضور وما رفعت النسخة النهائية من تقرير الحضور',
    'رفعت نصف تقرير الحضور، ولم أرفع باقي تقرير الحضور بعد',
    'رفعت أول صفحتين من تقرير الحضور ولسه باقي صفحتين',
    'رفعت الجزء الأول من تقرير الحضور وباقي منه جزء',
    'رفعت أول صفحتين من تقرير الحضور ولسه باقي صفحتين من تقرير الحضور',
    'رفعت الجزء الأول من تقرير الحضور وباقي جزء من تقرير الحضور',
    'رفعت نص تقرير الحضور ولسه باقي صفحتين من تقرير الحضور',
    'رفعت نصف تقرير الحضور وباقي جزء من تقرير الحضور',
    'رفعت نصف تقرير الحضور ولسه باقي صفحتين',
    'رفعت نصف تقرير الحضور وباقي منه جزء',
    'رفعت تقرير الحضور كامل إلا صفحة وحدة',
    'رفعته بس ناقص صفحة', 'رفعت تقرير الحضور بس ناقص جدول الغياب',
    'تم الرفع باستثناء الملحق', 'رفعته إلا المرفق',
    'رفعت تقرير الحضور، بس ناقص صفحتين', 'رفعت تقرير الحضور، بس المرفق تبعه ناقص', 'رفعت تقرير الحضور كامل إلا المرفق',
    'رفعت تقرير الحضور بدون التوقيع المطلوب', 'رفعت تقرير الحضور بس التوقيع المطلوب ناقص',
    'رفعت تقرير الحضور بدون الختم المطلوب', 'رفعت تقرير الحضور بس الختم المطلوب ناقص',
    'رفعت التقرير بدون التوقيع والختم المطلوبين، وبعدها بعثت التقرير الموقّع'];
  for (const [index, text] of partial.entries()) {
    const id = index + 2;
    await forward(id, text, 42);
    assert.deepEqual({ ...db.prepare('SELECT type,original_text,outcome FROM messages WHERE id=?').get(id) },
      { type: 'reply', original_text: text, outcome: 'followup' });
    await press(999 + id, 'تأكيد الربط');
    assert.deepEqual({ ...task() }, { status: 'following', due_at: due });
    assert.equal(db.prepare('SELECT last_reply_id FROM tasks WHERE id=1').get().last_reply_id, id);
  }
  const reminders = [];
  await sendReminders(db, new Date('2026-12-15T14:01:00Z'), async text => { reminders.push(text); });
  assert.equal(reminders.length, 1);
  assert.match(reminders[0], /تقرير الحضور/u);

  const finalId = partial.length + 2;
  await forward(finalId, 'سلّمت التقرير الموقّع والمختوم، والملف الثاني غير مكتمل', 42);
  assert.equal(task().status, 'following');
  await press(999 + finalId, 'تأكيد الربط');
  assert.deepEqual({ ...task() }, { status: 'done', due_at: due });
});

test('uncertainty and an upload still in progress keep the reminder until delivery is confirmed', async t => {
  const { db, cards, forward, press } = fixture(t);
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  const task = () => db.prepare('SELECT status,due_at FROM tasks WHERE id=1').get();
  const deadline = task().due_at;
  const progress = ['جاري رفع التقرير النهائي؛ رفعت النسخة الأولية',
    'رفعت مسودة تقرير الحضور، والنسخة النهائية من تقرير الحضور جاري رفعها', 'جاري رفعها',
    'وكنت مفكّر إنّي رفعت تقرير الحضور', 'وجاري رفع النسخة النهائية؛ رفعت المسودة'];
  for (const [index, text] of progress.entries()) {
    const id = index + 2;
    await forward(id, text, 42);
    assert.deepEqual({ ...db.prepare('SELECT type,outcome,original_text FROM messages WHERE id=?').get(id) },
      { type: 'reply', outcome: 'followup', original_text: text });
    assert.equal(task().status, id === 2 ? 'waiting' : 'following');
    assert.match(cards.get(999 + id).text, /بانتظار التأكيد/u);
    await press(999 + id, 'تأكيد الربط');
    assert.deepEqual({ ...task() }, { status: 'following', due_at: deadline });
  }
  const reminders = [];
  await sendReminders(db, new Date(deadline), async (text, replyTo) => reminders.push({ text, replyTo }));
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].replyTo, 1000);
  assert.match(reminders[0].text, /تقرير الحضور/u);

  const finalId = progress.length + 2;
  await forward(finalId, 'رفعت التقرير النهائي', 42);
  assert.equal(task().status, 'following');
  await press(999 + finalId, 'تأكيد الربط');
  assert.deepEqual({ ...task() }, { status: 'done', due_at: deadline });
});

test('a competing corrected date stays unscheduled until the coordinator picks day and time', async t => {
  const { db, forward, press, update, chat } = fixture(t);
  await forward(1, 'أرسل التقرير يوم ٢٠٢٦-١٢-١٥ الساعة ١٦، تصحيح الموعد ٣/٢/٢٠٢٧ الساعة ١٧', 42);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  const reminders = [];
  const tick = iso => sendReminders(db, new Date(iso), async (...args) => { reminders.push(args); });
  assert.equal(task().due_at, null);
  await tick('2026-12-15T16:00:00Z');
  assert.deepEqual(reminders, []);
  await press(1000, '2027-02-03');
  assert.equal(task().due_at, null);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٧:٠٠',
    reply_to_message: { message_id: 1000 } } });
  assert.deepEqual({ ...task() }, { due_at: '2027-02-03T15:00:00.000Z', due_draft: null });
  await tick('2027-02-03T15:00:00Z');
  assert.equal(reminders.length, 1);
  assert.match(reminders[0][0], /2027-02-03 17:00/u);
  assert.equal(reminders[0][1], 1000);
});

for (const [style, wording] of [
  ['explicit choice', 'الساعة ١٦ أو الساعة ١٧'],
  ['inline correction', 'الساعة ١٦، قصدي الساعة ١٧'],
  ['slash choice', '١٦:٠٠ / ١٧:٠٠'],
]) test(`a card with ${style} accepts an exact time without choosing the day again`, async t => {
  const { db, forward, update, chat } = fixture(t);
  await forward(1, 'أرسل التقرير بكرا ' + wording, 42);
  const alerts = [];
  const tick = iso => sendReminders(db, new Date(iso), async (...args) => { alerts.push(args); });
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, '2025-01-07');
  await tick('2025-01-07T15:00:00Z');
  assert.deepEqual(alerts, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٧:٣٠',
    reply_to_message: { message_id: 1000 } } });
  assert.deepEqual({ ...task() }, { due_at: '2025-01-07T15:30:00.000Z', due_draft: null });
  await tick('2025-01-07T15:30:00Z');
  await tick('2025-01-07T15:31:00Z');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][0], /2025-01-07 17:30/u);
  assert.equal(alerts[0][1], 1000);
});

test('reminders use the labeled delivery clock, not a separate meeting clock', async t => {
  const { db, forward } = fixture(t);
  await forward(1, 'يرجى إرسال التقرير: عندي اجتماع بكرا الساعة ١٥، موعد التسليم بكرا الساعة ١٧', 42);
  const task = db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.deepEqual({ ...task }, { due_at: '2025-01-07T15:00:00.000Z', due_draft: null });
  const alerts = [];
  const tick = iso => sendReminders(db, new Date(iso), async (...args) => { alerts.push(args); });
  await tick('2025-01-07T13:00:00Z');
  assert.deepEqual(alerts, []);
  await tick('2025-01-07T15:00:00Z');
  await tick('2025-01-07T15:01:00Z');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][0], /2025-01-07 17:00/u);
  assert.equal(alerts[0][1], 1000);
});

test('the reminder fires at the labeled delivery time, not the separately labeled work start', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, cards, forward } = fixture(t, now);
  await forward(1, 'يرجى إرسال التقرير: بدء العمل بكرا الساعة ٩ صباحًا، موعد التسليم بكرا الساعة ١٦', 42, now.getTime() / 1000);
  assert.equal(db.prepare('SELECT due_at FROM tasks WHERE id=1').get().due_at, '2026-12-15T14:00:00.000Z');
  assert.match(cards.get(1000).text, /الموعد: 2026-12-15 16:00/u);
  const sent = [];
  const remind = instant => sendReminders(db, new Date(instant), async (text, card) => sent.push({ text, card }));
  await remind('2026-12-15T07:00:00Z');
  await remind('2026-12-15T13:59:00Z');
  assert.equal(sent.length, 0);
  await remind('2026-12-15T14:00:00Z');
  await remind('2026-12-15T14:01:00Z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].card, 1000);
  assert.match(sent[0].text, /الموعد: 2026-12-15 16:00 بتوقيت القدس/u);
});

test('a work start date is not used when the delivery has only an hour', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  await forward(1, 'يرجى إرسال التقرير: بدء العمل اليوم، التسليم الساعة ١٦', 42, now.getTime() / 1000);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, null);
  assert.match(cards.get(1000).text, /اختر يوم/u);
  const sent = [];
  const remind = text => sendReminders(db, new Date(text), async message => sent.push(message));
  await remind('2026-12-14T14:00:00Z');
  assert.equal(sent.length, 0);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, date: now.getTime() / 1000 + 60,
    text: '٢٠٢٦-١٢-١٧', reply_to_message: { message_id: 1000 } } });
  assert.equal(task().due_at, '2026-12-17T14:00:00.000Z');
  await remind('2026-12-17T14:00:00Z');
  assert.equal(sent.length, 1);
});

for (const reference of ['بعد بدء العمل', 'بعد ساعتين من بدء العمل']) {
  test(`a delivery clock is required before reminding when the text says ${reference}`, async t => {
    const now = new Date('2026-12-14T10:00:00Z');
    const { db, cards, forward, update, chat } = fixture(t, now);
    await forward(1, `يرجى إرسال التقرير يوم الجمعة ${reference} الساعة ٩ صباحًا`, 42, now.getTime() / 1000);
    const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
    assert.equal(task().due_at, null);
    assert.equal(JSON.parse(task().due_draft).day, '2026-12-18');
    assert.match(cards.get(1000).text, /الساعة|الوقت/u);
    const sent = [];
    const remind = instant => sendReminders(db, new Date(instant), async message => sent.push(message));
    await remind('2026-12-18T07:00:00Z');
    assert.equal(sent.length, 0);
    await update({ message: { chat, from: { id: 11 }, message_id: 2, date: now.getTime() / 1000 + 60,
      text: '١٦:٠٠', reply_to_message: { message_id: 1000 } } });
    assert.equal(task().due_at, '2026-12-18T14:00:00.000Z');
    await remind('2026-12-18T14:00:00Z');
    assert.equal(sent.length, 1);
  });

}

test('a time attached to a referenced meeting cannot trigger a reminder', async t => {
  const { db, forward, update, chat } = fixture(t);
  await forward(1, 'يرجى إرسال التقرير بكرا بعد الاجتماع الساعة ١٥', 42);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, '2025-01-07');
  assert.equal(JSON.parse(task().due_draft).hour, null);
  const alerts = [];
  const tick = iso => sendReminders(db, new Date(iso), async (...args) => { alerts.push(args); });
  await tick('2025-01-07T13:00:00Z');
  assert.deepEqual(alerts, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٧:٠٠',
    reply_to_message: { message_id: 1000 } } });
  assert.deepEqual({ ...task() }, { due_at: '2025-01-07T15:00:00.000Z', due_draft: null });
  await tick('2025-01-07T14:59:00Z');
  assert.deepEqual(alerts, []);
  await tick('2025-01-07T15:00:00Z');
  await tick('2025-01-07T15:01:00Z');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][0], /2025-01-07 17:00/u);
  assert.equal(alerts[0][1], 1000);
});

test('a lecture time cannot trigger the assignment reminder but a confirmed delivery hour can', async t => {
  const { db, forward, update, chat } = fixture(t);
  await forward(1, 'أرسل التقرير بكرا بعد المحاضرة الساعة ١٧', 42);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, '2025-01-07');
  const alerts = [];
  const tick = iso => sendReminders(db, new Date(iso), async (...args) => { alerts.push(args); });
  await tick('2025-01-07T15:00:00Z');
  assert.deepEqual(alerts, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٨:٣٠',
    reply_to_message: { message_id: 1000 } } });
  assert.deepEqual({ ...task() }, { due_at: '2025-01-07T16:30:00.000Z', due_draft: null });
  await tick('2025-01-07T16:29:00Z');
  assert.deepEqual(alerts, []);
  await tick('2025-01-07T16:30:00Z');
  await tick('2025-01-07T16:31:00Z');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][0], /2025-01-07 18:30/u);
  assert.equal(alerts[0][1], 1000);
});

test('offering after the meeting as an alternative does not schedule the first deadline', async t => {
  const { db, cards, forward, update, chat } = fixture(t);
  await forward(1, 'يرجى إرسال التقرير بكرا الساعة ١٧ أو بعد الاجتماع', 42);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, null);
  assert.equal(JSON.parse(task().due_draft).hour, null);
  assert.match(cards.get(1000).text, /في أي يوم/u);
  const alerts = [];
  const tick = iso => sendReminders(db, new Date(iso), async (...args) => { alerts.push(args); });
  await tick('2025-01-07T15:00:00Z');
  assert.deepEqual(alerts, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '٢٠٢٥-٠١-٠٨ ١٨:٠٠',
    reply_to_message: { message_id: 1000 } } });
  assert.deepEqual({ ...task() }, { due_at: '2025-01-08T16:00:00.000Z', due_draft: null });
  await tick('2025-01-08T15:59:00Z');
  assert.deepEqual(alerts, []);
  await tick('2025-01-08T16:00:00Z');
  await tick('2025-01-08T16:01:00Z');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][0], /2025-01-08 18:00/u);
  assert.equal(alerts[0][1], 1000);
});

test('relative week task reminders use the source date or wait for the coordinator on the original card', async t => {
  const now = new Date('2027-01-02T10:00:00Z');
  const originalDate = Date.parse('2026-12-31T22:10:00Z') / 1000; // January 1 in Jerusalem.
  const { db, cards, update, chat } = fixture(t, now);
  const incoming = (message_id, text) => ({ message: {
    chat, from: { id: 11 }, message_id, text, date: now.getTime() / 1000,
    forward_origin: { type: 'user', sender_user: { id: 42 }, date: originalDate },
  } });
  const readTask = id => ({ ...db.prepare('SELECT status,due_at,due_draft,last_reminder_for FROM tasks WHERE id=?').get(id) });
  const plainWeek = '2027-01-08T15:00:00.000Z', chosen = '2027-01-10T16:00:00.000Z';
  await update(incoming(1, 'أرسل الملخص بعد أسبوع الساعة ١٧'));
  const relative = incoming(2, 'أرسل التقرير بعد أسبوع من الاجتماع بكرا الساعة ١٧');
  await update(relative);
  assert.match(cards.get(1000).text, /الموعد: 2027-01-08 17:00/u);
  assert.equal(readTask(1).due_at, plainWeek);
  const unresolved = readTask(2);
  assert.equal(unresolved.status, 'waiting');
  assert.equal(unresolved.due_at, null);
  assert.deepEqual(JSON.parse(unresolved.due_draft),
    { page: '2027-01-01', day: null, hour: null, minute: 0, period: null });
  assert.match(cards.get(1001).text, /الموعد: غير محدد/u);
  const draftCard = cards.get(1001);
  await update(relative);
  assert.deepEqual(readTask(2), unresolved);
  assert.equal(cards.get(1001), draftCard);

  const sent = [];
  const check = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await check('2027-01-02T15:00:00Z');
  await check('2027-01-08T14:59:59Z');
  assert.equal(sent.length, 0, 'neither the meeting nor an unfinished deadline can trigger a reminder');
  await check(plainWeek);
  assert.deepEqual(sent.map(reminder => reminder.replyTo), [1000]);
  assert.equal(readTask(2).last_reminder_for, null);

  await update({ message: { chat, from: { id: 11 }, message_id: 3, date: now.getTime() / 1000 + 1,
    reply_to_message: { message_id: 1001 }, text: '٢٠٢٧-٠١-١٠ ١٨:٠٠' } });
  assert.match(cards.get(1001).text, /الموعد: 2027-01-10 18:00/u);
  assert.deepEqual(readTask(2), { status: 'waiting', due_at: chosen, due_draft: null, last_reminder_for: null });
  await check('2027-01-10T15:59:59Z');
  assert.equal(sent.length, 1);
  await check(chosen);
  await check('2027-01-10T16:01:00Z');
  assert.deepEqual(sent.map(reminder => reminder.replyTo), [1000, 1001]);
  assert.match(sent[1].text, /الموعد: 2027-01-10 18:00 بتوقيت القدس/u);
  assert.equal(readTask(1).last_reminder_for, plainWeek);
  assert.equal(readTask(2).last_reminder_for, chosen);
});

test('a time-only reply keeps the calculated delivery day without borrowing a separate meeting clock', async t => {
  const now = new Date('2027-01-01T08:00:00Z');
  const { db, cards, update, chat } = fixture(t, now);
  const originalDate = Date.parse('2026-12-31T22:10:00Z') / 1000;
  const actualDate = now.getTime() / 1000;
  const forward = (message_id, text) => update({ message: { chat, from: { id: 11 }, message_id, text, date: actualDate,
    forward_origin: { type: 'user', sender_user: { id: 42 }, date: originalDate } } });
  const state = id => ({ ...db.prepare('SELECT status,due_at,due_draft,last_reminder_for FROM tasks WHERE id=?').get(id) });

  await forward(1, 'أرسل التقرير بعد أسبوع، عندي اجتماع بكرا الساعة ١٧');
  const draft = state(1);
  assert.equal(draft.due_at, null);
  const { day, hour } = JSON.parse(draft.due_draft);
  assert.equal(day, '2027-01-08');
  assert.equal(hour, null);
  assert.match(cards.get(1000).text, /اليوم المختار \(لم يُحفظ\): 2027-01-08 بتوقيت القدس/u);

  await forward(2, 'أرسل الملخص بعد أسبوع الساعة ١٦، الاجتماع بكرا الساعة ١٧');
  const written = '2027-01-08T14:00:00.000Z';
  assert.deepEqual(state(2), { status: 'waiting', due_at: written, due_draft: null, last_reminder_for: null });
  assert.match(cards.get(1001).text, /^الموعد: 2027-01-08 16:00$/mu);

  const reminders = [];
  const send = iso => sendReminders(db, new Date(iso), async (text, replyTo) => reminders.push({ text, replyTo }));
  await send('2027-01-02T15:00:00Z'); // The unrelated meeting.
  assert.equal(reminders.length, 0);
  await send('2027-01-08T15:00:00Z'); // Neither task should use this meeting clock on the delivery day.
  assert.deepEqual(reminders.map(entry => entry.replyTo), [1001]);
  assert.deepEqual(state(1), draft);

  await update({ message: { chat, from: { id: 11 }, message_id: 3, date: actualDate + 1,
    reply_to_message: { message_id: 1000 }, text: '١٨:٣٠' } });
  const chosen = '2027-01-08T16:30:00.000Z';
  assert.deepEqual(state(1), { status: 'waiting', due_at: chosen, due_draft: null, last_reminder_for: null });
  assert.match(cards.get(1000).text, /^الموعد: 2027-01-08 18:30$/mu);
  await send('2027-01-08T16:29:59Z');
  assert.equal(reminders.length, 1);
  await send(chosen);
  await send('2027-01-08T16:31:00Z');
  assert.deepEqual(reminders.map(entry => entry.replyTo), [1001, 1000]);
  assert.equal(state(2).last_reminder_for, written);
  assert.equal(state(1).last_reminder_for, chosen);
});

test('fixing a conflicting delivery clock on the card preserves the day and schedules one reminder', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  const date = now.getTime() / 1000;
  const state = () => ({ ...db.prepare('SELECT status,due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get() });
  const reply = (message_id, text) => update({ message: { chat, from: { id: 11 }, message_id,
    date: date + message_id, text, reply_to_message: { message_id: 1000 } } });
  await forward(1, 'أرسل التقرير بكرا الساعة ١٧ صباحًا', 42, date);
  const pending = state();
  assert.equal(pending.due_at, null);
  assert.deepEqual(JSON.parse(pending.due_draft), { page: '2027-01-01', day: '2027-01-02', hour: null, minute: 0, period: null });
  assert.match(cards.get(1000).text, /اليوم المختار \(لم يُحفظ\): 2027-01-02 بتوقيت القدس/u);

  const attempts = [];
  const check = iso => sendReminders(db, new Date(iso), async (text, replyTo) => attempts.push({ text, replyTo }));
  await reply(2, '١٧ صباحًا');
  assert.deepEqual(state(), pending);
  await check('2027-01-02T15:00:00Z');
  assert.deepEqual(attempts, []);

  await reply(3, '١٨:٣٠');
  const due = '2027-01-02T16:30:00.000Z';
  assert.deepEqual(state(), { status: 'waiting', due_at: due, due_draft: null, last_reminder_for: null });
  assert.match(cards.get(1000).text, /^الموعد: 2027-01-02 18:30$/mu);
  await check('2027-01-02T16:29:59Z');
  assert.deepEqual(attempts, []);
  await check(due);
  await reply(3, '١٨:٣٠');
  await check('2027-01-02T16:31:00Z');
  assert.deepEqual(attempts.map(entry => entry.replyTo), [1000]);
  assert.match(attempts[0].text, /الموعد: 2027-01-02 18:30 بتوقيت القدس/u);
  assert.equal(state().last_reminder_for, due);
});

test('a before- or after-event reference leaves the reminder unscheduled until an exact delivery deadline is saved', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  const date = now.getTime() / 1000;
  const task = id => ({ ...db.prepare('SELECT status,due_at,due_draft,last_reminder_for FROM tasks WHERE id=?').get(id) });
  await forward(1, 'أرسل التقرير قبل اجتماع بكرا الساعة ١٧', 42, date);
  assert.match(cards.get(1000).text, /^الموعد: غير محدد$/mu);
  assert.equal(task(1).due_at, null);
  const draft = JSON.parse(task(1).due_draft);
  assert.deepEqual([draft.day, draft.hour], [null, null]);
  await forward(3, 'أرسل الخطة بعد ساعتين من موعد الاجتماع بكرا الساعة ١٧', 42, date);
  assert.match(cards.get(1001).text, /^الموعد: غير محدد$/mu);
  assert.equal(task(3).due_at, null);
  const afterDraft = JSON.parse(task(3).due_draft);
  assert.deepEqual([afterDraft.day, afterDraft.hour], [null, null]);
  assert.equal(dueReminderCount(db, new Date('2027-01-02T15:00:00Z')), 0, 'event start is not a saved deadline');
  assert.equal(dueReminderCount(db, new Date('2027-01-02T17:00:00Z')), 0, 'an inferred offset cannot trigger a reminder');

  await forward(2, 'أرسل الملخص: الاجتماع بكرا الساعة ١٧، موعد التسليم بكرا الساعة ١٥:٣٠', 42, date);
  assert.equal(task(2).due_at, '2027-01-02T13:30:00.000Z');
  assert.match(cards.get(1002).text, /^الموعد: 2027-01-02 15:30$/mu);
  const selected = '2027-01-02T14:00:00.000Z';
  await update({ message: { chat, from: { id: 11 }, message_id: 4, date: date + 1,
    reply_to_message: { message_id: 1000 }, text: '٢٠٢٧-٠١-٠٢ ١٦:٠٠' } });
  assert.deepEqual(task(1), { status: 'waiting', due_at: selected, due_draft: null, last_reminder_for: null });
  assert.match(cards.get(1000).text, /^الموعد: 2027-01-02 16:00$/mu);
  const reminders = [];
  const check = iso => sendReminders(db, new Date(iso), async (text, replyTo) => reminders.push({ text, replyTo }));
  await check('2027-01-02T13:59:59Z');
  assert.deepEqual(reminders.map(r => r.replyTo), [1002]);
  await check(selected);
  await check('2027-01-02T15:00:00Z');
  assert.deepEqual(reminders.map(r => r.replyTo), [1002, 1000]);
  assert.match(reminders[1].text, /الموعد: 2027-01-02 16:00 بتوقيت القدس/u);
  assert.equal(task(3).last_reminder_for, null);
  await update({ message: { chat, from: { id: 11 }, message_id: 5, date: date + 2,
    reply_to_message: { message_id: 1001 }, text: '٢٠٢٧-٠١-٠٢ ١٩:٣٠' } });
  const afterSelected = '2027-01-02T17:30:00.000Z';
  assert.deepEqual(task(3), { status: 'waiting', due_at: afterSelected, due_draft: null, last_reminder_for: null });
  await check('2027-01-02T17:00:00Z');
  assert.deepEqual(reminders.map(r => r.replyTo), [1002, 1000]);
  await check(afterSelected);
  await check('2027-01-02T17:31:00Z');
  assert.deepEqual(reminders.map(r => r.replyTo), [1002, 1000, 1001]);
  assert.equal(task(3).last_reminder_for, afterSelected);
});

test('a UTC delivery clock waits for an exact Jerusalem deadline before reminding', async t => {
  const now = new Date('2026-12-31T22:10:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  const original = now.getTime() / 1000;
  await forward(1, 'أرسل التقرير بكرا الساعة ٢٣:٣٠ UTC', 42, original);
  assert.match(cards.get(1000).text, /الموعد مكتوب بتوقيت آخر.+التاريخ والوقت بتوقيت القدس/u);
  const task = id => db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=?').get(id);
  assert.equal(task(1).due_at, null);
  assert.equal(JSON.parse(task(1).due_draft).zoneReview, true);

  await forward(2, 'أرسل تقرير UTC بكرا الساعة ١٧:٣٠', 42, original);
  assert.equal(task(2).due_at, '2027-01-02T15:30:00.000Z');
  const reminders = [];
  const check = iso => sendReminders(db, new Date(iso), async (text, replyTo) => reminders.push({ text, replyTo }));
  await check('2027-01-02T15:30:00Z');
  await check('2027-01-02T21:30:00Z'); // The original clock misread as Jerusalem time.
  assert.deepEqual(reminders.map(r => r.replyTo), [1001]);
  assert.equal(task(1).last_reminder_for, null);

  await update({ message: { chat, from: { id: 11 }, message_id: 3, date: original + 1,
    reply_to_message: { message_id: 1000 }, text: '٢٠٢٧-٠١-٠٣ ٠١:٣٠' } });
  const approved = '2027-01-02T23:30:00.000Z';
  assert.equal(task(1).due_at, approved);
  assert.equal(task(1).due_draft, null);
  assert.match(cards.get(1000).text, /^الموعد: 2027-01-03 01:30$/mu);
  await check('2027-01-02T23:29:59Z');
  assert.equal(reminders.length, 1);
  await check(approved);
  await check('2027-01-02T23:31:00Z');
  assert.deepEqual(reminders.map(r => r.replyTo), [1001, 1000]);
  assert.equal(task(1).last_reminder_for, approved);
});

test('relative deadlines use the valid forwarding date when original archive dates are unusable', async t => {
  const { db, forward, press } = fixture(t);
  await forward(1, 'يرجى إرسال تقرير الحضور بكرا الساعة ١٧');
  await forward(2, 'يرجى إرسال تقرير الغياب بكرا الساعة ١٧');
  db.exec(`UPDATE messages SET original_at='2025-02-30T10:00:00Z',received_at='2025-01-08T22:30:00Z' WHERE id=1;
    UPDATE messages SET original_at='invalid original date',received_at='invalid forwarding date' WHERE id=2;`);
  await forward(3, 'يرجى إرسال تقرير الحضور بكرا الساعة ١٧');
  await forward(4, 'يرجى إرسال تقرير الغياب بكرا الساعة ١٧');
  db.exec(`UPDATE messages SET original_at='2025-01-08',received_at='2025-01-08T22:30:00Z' WHERE id=3;
    UPDATE messages SET original_at='2025-01-08T19:00:00',received_at='2025-01-09' WHERE id=4;`);
  for (const id of [1000, 1001, 1002, 1003]) await press(id, 'أحمد');
  const get = id => ({ ...db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=?').get(id) });
  assert.deepEqual(get(1), { due_at: '2025-01-10T15:00:00.000Z', due_draft: null });
  assert.deepEqual(get(2), { due_at: null, due_draft: null });
  assert.deepEqual(get(3), { due_at: '2025-01-10T15:00:00.000Z', due_draft: null });
  assert.deepEqual(get(4), { due_at: null, due_draft: null });
  assert.equal(db.prepare('SELECT original_at FROM messages WHERE id=1').get().original_at, '2025-02-30T10:00:00Z');
  assert.equal(db.prepare('SELECT original_at FROM messages WHERE id=3').get().original_at, '2025-01-08');
});

test('an older forwarded reply does not preselect a request sent after it', async t => {
  const { db, cards, forward, press } = fixture(t);
  const at = 1736157600;
  await forward(1, 'يرجى إرسال تقرير الحضور', 42, at);
  await forward(2, 'يرجى إرسال الموازنة', 42, at + 1200);
  await forward(3, 'تم الإرسال', 42, at + 600);
  assert.match(cards.get(1002).text, /تكليف #1: تقرير الحضور/u);
  assert.doesNotMatch(cards.get(1002).text, /أُرسل بعد هذا الرد/u);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'waiting');

  await forward(4, 'تم الإرسال', 42, at - 600);
  assert.match(cards.get(1003).text, /لا يوجد تكليف محدد للربط/u);
  const buttons = cards.get(1003).reply_markup.inline_keyboard.flat();
  assert.ok(!buttons.some(btn => btn.text.includes('تأكيد الربط')));
  await press(1003, 'اختيار تكليف');
  await press(1003, '#2');
  assert.match(cards.get(1003).text, /هذا التكليف أُرسل بعد هذا الرد/u);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=2').get().status, 'waiting');
  await press(1003, 'تأكيد الربط والتعديل');
  assert.doesNotMatch(cards.get(1003).text, /أُرسل بعد هذا الرد/u);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=2').get().status, 'done');
});

test('an impossible assignment date is not proof it was sent after a reply', async t => {
  const { db, cards, forward, press } = fixture(t);
  const at = Date.parse('2025-02-28T10:00:00Z') / 1000;
  await forward(1, 'يرجى إرسال تقرير الحضور', 42, at);
  await forward(2, 'يرجى إرسال الموازنة', 42, at + 1200);
  db.exec("UPDATE messages SET original_at='2025-02-30T10:00:00Z' WHERE id=2");
  await forward(3, 'تم الإرسال', 42, at + 1800);
  assert.match(cards.get(1002).text, /التكليف #1/u, 'a valid original time ranks ahead of an unknown one');
  await press(1002, 'اختيار تكليف');
  await press(1002, '#2');
  assert.match(cards.get(1002).text, /التكليف #2/u);
  assert.doesNotMatch(cards.get(1002).text, /أُرسل بعد هذا الرد/u);
  assert.match(cards.get(1002).text, /راجِع التعديل ثم أكّده/u);
});

test('unlinked replies can leave and return to review without changing tasks, reminders or KPI', async t => {
  const now = new Date('2025-01-08T10:00:00Z');
  const { db, cards, forward, press, update, chat } = fixture(t, now);
  await forward(1, 'يرجى إرسال تقرير الحضور', 42);
  await forward(2, 'تم الإرسال', 42);
  await forward(3, 'سؤال من مدرّب آخر؟', 43);
  // An archived reply with KPI-like text must stay a reply, not a recorded note.
  db.exec("UPDATE messages SET original_text='تقييم جودة الشرح للأسبوع ١: ٨٠٪' WHERE id=2");
  db.exec("UPDATE tasks SET due_at='2025-01-08T07:00:00Z',last_reminder_for='2025-01-08T07:00:00Z' WHERE id=1");
  const task = () => db.prepare('SELECT * FROM tasks WHERE id=1').get();
  const state = id => db.prepare('SELECT type,review,task_id,candidate_id FROM messages WHERE id=?').get(id);
  const sheets = () => sheetRecordsByMonth(db, 'a', ['2025-01'], now).get('2025-01');
  const report = async (id, filter) => {
    const lines = [];
    await sendOpenTasks(db, now, { chat, message_id: id }, { filter }, async text => { lines.push(text); });
    return lines.join('\n');
  };
  const before = task();
  const beforeSheets = sheets();
  assert.match(await report(20, 'all'), /ردّ مقترح بانتظار التأكيد/u);
  await press(1001, 'اختيار تكليف آخر');
  await press(1001, '#1');
  assert.ok(cards.get(1001).reply_markup.inline_keyboard.flat().every(b => b.text !== 'إخراج من قائمة المراجعة'));
  await press(1001, 'إلغاء');
  const preExclusionConfirm = cards.get(1001).reply_markup.inline_keyboard.flat().find(b => b.text === 'تأكيد الربط');
  assert.ok(preExclusionConfirm);
  await press(1001, 'إخراج من قائمة المراجعة');
  await press(1002, 'إخراج من قائمة المراجعة');
  assert.match(cards.get(1001).text, /محفوظ في الأرشيف دون ربط/u);
  for (const id of [2, 3]) assert.deepEqual({ ...state(id) }, { type: 'reply', review: 'excluded', task_id: null, candidate_id: null });
  assert.match(await report(21, 'review'), /لا توجد ردود بانتظار تأكيد الربط/u);
  assert.doesNotMatch(await report(22, 'all'), /ردّ مقترح بانتظار التأكيد/u);
  const staleConfirm = () => update({ callback_query: { id: 'old', from: { id: 11 }, data: preExclusionConfirm.callback_data,
    message: { message_id: 1001, chat } } });
  await staleConfirm();
  assert.equal(state(2).review, 'excluded');

  db.exec('UPDATE messages SET card_id=NULL WHERE id=2');
  await update({ message: { chat, from: { id: 11 }, message_id: 23, text: '/review ٢' } });
  await press(1003, 'إرجاع إلى المراجعة');
  assert.equal(state(2).review, 'pending');
  assert.equal(state(2).task_id, null);
  assert.match(await report(24, 'review'), /رسالة #2/u);
  assert.deepEqual(task(), before);
  assert.deepEqual(sheets(), beforeSheets);
});

test('the coordinator sees why out-of-range KPI scores cannot be synced', async t => {
  const { db, cards, forward } = fixture(t);
  const prefix = 'تقييم جودة الشرح للأسبوع ٢: ';
  const rejected = /لم تُسجّل الدرجة: اكتب نسبة بين ٠٪ و١٠٠٪/u;
  await forward(1, prefix + '١٠٥٪', 42);
  await forward(2, prefix + '−٢٫٥٪', 42);
  await forward(3, prefix + '٠٪', 42);
  assert.match(cards.get(1000).text, rejected);
  assert.match(cards.get(1001).text, rejected);
  assert.doesNotMatch(cards.get(1002).text, rejected);
  assert.equal(db.prepare('SELECT review FROM messages WHERE id=3').get().review, 'recorded');
  assert.equal(db.prepare('SELECT count(*) AS count FROM tasks').get().count, 0);
});

test('a KPI card names the explicit period or asks for a corrected one', async t => {
  const { db, cards, forward } = fixture(t);
  await forward(1, 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٢: ٨٠٪', 42);
  await forward(2, 'تقييم جودة الشرح للأسبوع ٤ شهر ٢٠٢٦-١٣: ٨٠٪', 42);
  assert.match(cards.get(1000).text, /فترة التقييم المحدّدة: 2026-12 · الأسبوع 4/u);
  assert.match(cards.get(1001).text, /لم تُحدّد فترة التقييم/u);
  assert.deepEqual(db.prepare('SELECT type,review FROM messages ORDER BY id').all().map(row => ({ ...row })),
    [{ type: 'note', review: 'recorded' }, { type: 'unknown', review: 'pending' }]);
});

test('a long reply remains readable beside its proposed assignment before confirmation', async t => {
  const { cards, forward, press } = fixture(t);
  await forward(5, 'يرجى إرسال تقرير الحضور', 42);
  await forward(6, 'تم الإرسال ' + 'تفاصيل '.repeat(250) + 'مع استثناء شهر حزيران', 42);
  assert.match(cards.get(1001).text, /صفحة 1/);
  await press(1001, 'بقية النص');
  const card = cards.get(1001);
  assert.match(card.text, /مع استثناء شهر حزيران/);
  assert.match(card.text, /تقرير الحضور/);
  assert.match(card.text, /بانتظار التأكيد/);
});

test('task previews and selection buttons never contain half an emoji', async t => {
  const { cards, forward, press } = fixture(t);
  await forward(1, 'يرجى إرسال ' + 'س'.repeat(299) + '📌 نهاية العنوان', 42);
  const preview = cards.get(1000).text;
  assert.ok(preview.includes('📌 نهاية العنوان'), 'the original message is unchanged');
  assert.ok(preview.isWellFormed(), 'the shortened task title is well-formed');

  await forward(2, 'يرجى إرسال ' + 'ص'.repeat(44) + '📎 بقية العنوان', 42);
  await forward(3, 'بعثت التقرير', 42);
  await press(1002, 'اختيار تكليف آخر');
  const button = cards.get(1002).reply_markup.inline_keyboard.flat().find(item => item.text.startsWith('#2 '));
  assert.ok(button);
  assert.ok(button.text.isWellFormed(), 'the shortened button label is well-formed');
});

test('a long trainer name cannot hide the task deadline or its selection identifier', async t => {
  const { db, cards, forward, press } = fixture(t);
  const name = 'أحمد\nاسم إضافي ' + '📌'.repeat(2200);
  const original = 'يرجى إرسال تقرير الحضور بتاريخ 2025-01-09 الساعة ١٧ ' + '📎'.repeat(1600) + ' نهاية النص';
  db.prepare('UPDATE trainers SET name=? WHERE id=?').run(name, 'a');
  await forward(1, original, 42);
  let card = cards.get(1000);
  assert.ok(card.text.includes('الموعد: 2025-01-09 17:00'), 'the first page keeps the deadline');
  assert.ok(card.text.includes('المدرب: أحمد اسم إضافي'), 'the name is kept on one line');
  assert.ok(card.text.isWellFormed() && card.text.length <= 4096);
  await press(1000, 'بقية النص');
  card = cards.get(1000);
  assert.match(card.text, /نهاية النص/u);
  assert.match(card.text, /الموعد: 2025-01-09 17:00/u);
  await press(1000, 'تعديل المدرب');
  const option = cards.get(1000).reply_markup.inline_keyboard.flat().find(b => b.text.startsWith('أحمد'));
  assert.ok(option.text.endsWith(' (a)') && option.text.length < 80 && option.text.isWellFormed());
  assert.equal(db.prepare("SELECT name FROM trainers WHERE id='a'").get().name, name);
  assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=1').get().original_text, original);
});

test('task selection distinguishes recurring titles by local dates without linking the reply', async t => {
  const { db, cards, forward, press } = fixture(t);
  const title = 'يرجى إرسال تقرير المحاضرات';
  for (const id of [1, 2, 3, 4, 5]) await forward(id, title, 42);
  await forward(6, title, 43);
  await forward(7, title + ' ' + '📎'.repeat(80), 42);
  db.exec(`UPDATE tasks SET due_at='2025-01-09T22:30:00Z',last_reminder_for='2025-01-09T22:30:00Z' WHERE id=1;
    UPDATE tasks SET due_at='2025-01-16T22:30:00Z' WHERE id=2;
    UPDATE messages SET original_at='2025-02-30T10:00:00Z' WHERE id IN (4,5);
    UPDATE messages SET received_at='invalid' WHERE id=5;`);
  await forward(8, 'تم الإرسال', 42);
  const tasks = () => db.prepare('SELECT id,status,due_at,last_reminder_for FROM tasks ORDER BY id').all();
  const generation = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value;
  const previousTasks = tasks();
  const previousGen = generation();
  await press(1007, 'اختيار تكليف آخر');
  const options = cards.get(1007).reply_markup.inline_keyboard.flat().filter(item => item.callback_data.includes(':target:'));
  const option = id => options.find(o => o.text.startsWith(`#${id} `));
  assert.match(option(1).text, /موعد 2025-01-10 · تقرير المحاضرات/u);
  assert.match(option(2).text, /موعد 2025-01-17 · تقرير المحاضرات/u);
  assert.match(option(3).text, /أُرسل 2025-01-06/u);
  assert.match(option(4).text, /حُوّل 2025-01-08/u);
  assert.match(option(5).text, /بلا موعد/u);
  assert.equal(option(6), undefined);
  assert.ok(option(7).text.length <= 64 && option(7).text.isWellFormed());
  assert.match(option(2).callback_data, /^8:\d+:target:2$/u);

  await press(1007, '#2');
  assert.match(cards.get(1007).text, /راجِع التعديل ثم أكّده/u);
  assert.deepEqual(tasks(), previousTasks);
  assert.equal(generation(), previousGen);
  await press(1007, 'إلغاء');
  assert.deepEqual(tasks(), previousTasks);
  assert.equal(generation(), previousGen);
  await press(1007, 'اختيار تكليف آخر');
  await press(1007, '#2');
  await press(1007, 'تأكيد الربط والتعديل');
  assert.deepEqual(tasks().filter(task => task.status === 'done').map(task => task.id), [2]);
});

test('an exact date and clock can replace the chosen day in an active deadline edit', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  await forward(1, 'أرسل تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42, now.getTime() / 1000);
  const old = task().due_at;
  assert.equal(old, '2026-12-15T14:00:00.000Z');
  await press(1000, 'تعديل الموعد');
  await press(1000, '2026-12-15');
  const draft = task().due_draft;
  assert.equal(JSON.parse(draft).day, '2026-12-15');
  const reply = (message_id, text) => update({ message: { chat, from: { id: 11 }, message_id, text,
    reply_to_message: { message_id: 1000 } } });
  const notices = [];
  api.send = async (text, id) => notices.push({ text, id });
  await reply(2, '٢٠٢٦-١٢-١٧');
  await reply(3, '٢٠٢٦-٠٢-٣٠ ١٤:٣٠');
  await reply(4, '٢٠٢٦-١٢-١٧ ١٤:٣٠+٠٢:٠٠');
  assert.deepEqual(notices.map(({ id }) => id), [4]);
  assert.match(notices[0].text, /بتوقيت القدس/u);
  assert.deepEqual({ ...task() }, { due_at: old, due_draft: draft });
  await reply(5, '٢٠٢٦-١٢-١٧ ١٤:٣٠');
  await reply(5, '٢٠٢٦-١٢-١٧ ١٤:٣٠');
  assert.deepEqual({ ...task() }, { due_at: '2026-12-17T12:30:00.000Z', due_draft: null });
  assert.match(cards.get(1000).text, /الموعد: 2026-12-17 14:30/u);

  const reminded = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => reminded.push({ text, replyTo }));
  await tick('2026-12-15T14:00:00Z');
  assert.deepEqual(reminded, []);
  await tick('2026-12-17T12:30:00Z');
  await tick('2026-12-17T12:31:00Z');
  assert.equal(reminded.length, 1);
  assert.equal(reminded[0].replyTo, 1000);
  assert.match(reminded[0].text, /2026-12-17 14:30/u);
});

test('a before-date cutoff waits for the chosen deadline before enabling a reminder', async t => {
  const now = new Date('2026-12-14T13:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور قبل الجمعة', 42, now.getTime() / 1000);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.match(cards.get(1000).text, /في أي يوم يحين الموعد/u);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2026-12-14T13:01:00Z');
  assert.deepEqual(sent, []);

  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '٢٠٢٦-١٢-١٧ ١٧:٠٠',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(task().due_at, '2026-12-17T15:00:00.000Z');
  assert.equal(task().due_draft, null);
  await tick('2026-12-17T14:59:00Z');
  assert.deepEqual(sent, []);
  await tick('2026-12-17T15:00:00Z');
  await tick('2026-12-17T15:01:00Z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1000);
  assert.match(sent[0].text, /2026-12-17 17:00/u);
});

test('a date reply ignored before editing cannot apply when that same message is replayed later', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, cards, forward, press, update, chat } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42, now.getTime() / 1000);
  const task = () => ({ ...db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get() });
  const old = task();
  const reply = message_id => update({ message: { chat, from: { id: 11 }, message_id, text: '٢٠٢٦-١٢-١٧ ١٤:٣٠',
    reply_to_message: { message_id: 1000 } } });
  await reply(2);
  assert.deepEqual(task(), old);
  await press(1000, 'تعديل الموعد');
  const editing = task();
  assert.ok(editing.due_draft);
  const card = cards.get(1000);
  await reply(2);
  assert.deepEqual(task(), editing, 'an old ignored delivery must not update the newly opened draft');
  assert.equal(cards.get(1000), card, 'a duplicate does not edit or resend the card');
  await reply(3);
  assert.deepEqual(task(), { due_at: '2026-12-17T12:30:00.000Z', due_draft: null });
});

test('a typed time sets a deadline later on the original undated assignment', async t => {
  const { cards, forward, press, update, chat } = fixture(t);
  await forward(1, 'يرجى إرسال تقرير الحضور', 42);
  await forward(2, 'يرجى إرسال الموازنة', 43);
  await press(1000, 'تحديد الموعد');
  const day = cards.get(1000).reply_markup.inline_keyboard.flat()[0].text;
  await press(1000, day);
  await update({ message: { chat, from: { id: 11 }, message_id: 3, text: '١٧:٣٠', reply_to_message: { message_id: 1000 } } });
  assert.match(cards.get(1000).text, /17:30/);
  assert.match(cards.get(1001).text, /الموعد: غير محدد/);
});

test('a coordinator can change the day before committing a new deadline', async t => {
  const { db, cards, forward, press, update, chat } = fixture(t, new Date('2025-01-06T10:00:00Z'));
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  await forward(1, 'يرجى إرسال تقرير الحضور', 42);
  await press(1000, 'تحديد الموعد');
  await press(1000, '2025-01-07');
  await press(1000, 'تغيير اليوم');
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, null);
  await press(1000, '2025-01-08');
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٧:٣٠', reply_to_message: { message_id: 1000 } } });
  assert.match(cards.get(1000).text, /الموعد: 2025-01-08 17:30/);
});

test('editing a saved deadline keeps it active until a replacement is complete', async t => {
  const { db, cards, forward, press, update, chat } = fixture(t, new Date('2025-01-06T10:00:00Z'));
  const task = () => db.prepare('SELECT due_at, due_draft FROM tasks WHERE id=1').get();
  const generation = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value;
  const original = '2025-01-07T15:00:00.000Z';
  await forward(1, 'يرجى إرسال التقرير بكرا الساعة ١٧:٠٠', 42);
  assert.equal(task().due_at, original);
  const before = generation();

  await press(1000, 'تعديل الموعد');
  await press(1000, '2025-01-08');
  assert.match(cards.get(1000).text, /الموعد: 2025-01-07 17:00/);
  assert.ok(task().due_draft);
  assert.equal(task().due_at, original);
  assert.equal(generation(), before);
  await press(1000, 'إلغاء تعديل الموعد');
  assert.deepEqual({ ...task() }, { due_at: original, due_draft: null });
  assert.equal(generation(), before);

  await press(1000, 'تعديل الموعد');
  await press(1000, '2025-01-08');
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٨:٣٠', reply_to_message: { message_id: 1000 } } });
  assert.match(cards.get(1000).text, /الموعد: 2025-01-08 18:30/);
  assert.deepEqual({ ...task() }, { due_at: '2025-01-08T16:30:00.000Z', due_draft: null });
  assert.equal(Number(generation()), Number(before) + 1);
  const messages = [];
  const send = async text => messages.push(text);
  await sendReminders(db, new Date(original), send);
  assert.deepEqual(messages, []);
  await sendReminders(db, new Date(task().due_at), send);
  assert.equal(messages.length, 1);
});

test('a first-seen deadline reply sent before a reopened edit cannot replace the saved deadline', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const replies = [];
  api.send = async (text, replyTo) => replies.push({ text, replyTo });
  await forward(1, 'أرسل تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42, now.getTime() / 1000);
  await press(1000, 'تعديل الموعد');
  await press(1000, 'إلغاء تعديل الموعد');
  now.setTime(Date.parse('2026-12-14T10:05:00.750Z'));
  await press(1000, 'تعديل الموعد');
  const reply = (message_id, date, text) => update({ message: {
    chat, from: { id: 11 }, message_id, date, text, reply_to_message: { message_id: 1000 },
  } });
  // A calendar step must not lose the original opening time.
  await press(1000, '2026-12-15');
  const task = () => ({ ...db.prepare('SELECT due_at,due_draft,status,last_reply_id FROM tasks WHERE id=1').get() });
  const generation = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
  const before = task(), beforeGeneration = generation(), beforeCard = cards.get(1000);
  assert.equal(before.due_at, '2026-12-15T14:00:00.000Z');
  assert.equal(JSON.parse(before.due_draft).day, '2026-12-15');
  now.setTime(Date.parse('2026-12-14T10:06:00Z'));
  const oldDate = Date.parse('2026-12-14T10:00:00Z') / 1000;
  const old = () => reply(2, oldDate, '١٧:٣٠');
  await reply(4, oldDate, 'بنلتقي بعد الاجتماع');
  assert.deepEqual(replies, []);
  await old();
  await old();
  assert.equal(replies.length, 1);
  assert.equal(replies[0].replyTo, 2);
  assert.match(replies[0].text, /قبل فتح تعديل الموعد الحالي.*ما انحفظ الموعد/u);
  assert.doesNotMatch(replies[0].text, /١٧:٣٠|تقرير الحضور/u);
  assert.deepEqual(task(), before);
  assert.equal(generation(), beforeGeneration);
  assert.equal(cards.get(1000), beforeCard);
  assert.ok(db.prepare("SELECT 1 FROM settings WHERE key='card_reply:11:2'").get());
  const notices = [];
  await sendReminders(db, new Date('2026-12-15T14:00:00Z'), async text => notices.push(text));
  assert.equal(notices.length, 1);

  await reply(3, Date.parse('2026-12-14T10:06:00Z') / 1000, '١٨:٠٠');
  assert.deepEqual(task(), { ...before, due_at: '2026-12-15T16:00:00.000Z', due_draft: null });
});

test('deadline replies keep legacy and same-second compatibility without inferring a missing timestamp', async t => {
  const opens = new Date('2026-12-14T10:05:00.750Z');
  const second = Math.floor(opens.getTime() / 1000);
  for (const [name, date, legacy] of [['same second', second, false], ['missing timestamp', undefined, false],
    ['malformed timestamp', String(second - 900), false], ['legacy draft', second - 900, true]]) {
    await t.test(name, async st => {
      const { db, forward, press, update, chat } = fixture(st, opens);
      await forward(1, 'أرسل تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
      await press(1000, 'تعديل الموعد');
      if (legacy) db.exec("UPDATE tasks SET due_draft=json_remove(due_draft, '$.openedAtSecond') WHERE id=1");
      await update({ message: { chat, from: { id: 11 }, message_id: 2, date, text: '٢٠٢٦-١٢-١٦ ١٧:٣٠',
        reply_to_message: { message_id: 1000 },
      } });
      assert.deepEqual({ ...db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get() },
        { due_at: '2026-12-16T15:30:00.000Z', due_draft: null });
    });
  }
});

test('a coordinator can type a distant date while keeping the old deadline until a new time is known', async t => {
  const { db, cards, forward, press, update, chat } = fixture(t);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42);
  const state = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  const original = state().due_at;
  await press(1000, 'تعديل الموعد');
  const input = (message_id, text) => update({ message: { chat, from: { id: 11 }, message_id, text,
    reply_to_message: { message_id: 1000 } } });
  const draft = state().due_draft;
  for (const [id, text] of [[2, '٢٠٢٧-٠٢-٢٩'], [3, 'بنلتقي بتاريخ ٢٩/٢/٢٠٢٨'], [4, '٢٠٢٨-٠٢-٢٩ أو ٢٠٢٨-٠٣-٠١']]) {
    await input(id, text);
    assert.equal(state().due_draft, draft);
    assert.equal(state().due_at, original);
  }
  assert.match(cards.get(1000).text, /ردّ على البطاقة بتاريخ مثل/u);
  await input(5, '٢٩/٢/٢٠٢٨');
  assert.equal(JSON.parse(state().due_draft).day, '2028-02-29');
  assert.equal(state().due_at, original);
  await input(5, '٢٩/٢/٢٠٢٨');
  await input(6, '١٦:٤٥');
  assert.deepEqual({ ...state() }, { due_at: '2028-02-29T14:45:00.000Z', due_draft: null });
  await input(5, '٢٩/٢/٢٠٢٨');
  assert.deepEqual({ ...state() }, { due_at: '2028-02-29T14:45:00.000Z', due_draft: null });
  assert.equal(db.prepare('SELECT count(*) AS total FROM messages').get().total, 1);
});

test('one exact date and time reply replaces the deadline without a second message', async t => {
  const { db, cards, forward, press, update, chat } = fixture(t);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  const original = task().due_at;
  await press(1000, 'تعديل الموعد');
  const input = { message: { chat, from: { id: 11 }, message_id: 2, text: '٢٠٢٨-٠٢-٢٩ ١٦:٤٥',
    reply_to_message: { message_id: 1000 } } };
  await update({ message: { ...input.message, from: { id: 12 } } });
  assert.equal(task().due_at, original);
  await update(input);
  assert.deepEqual({ ...task() }, { due_at: '2028-02-29T14:45:00.000Z', due_draft: null });
  assert.match(cards.get(1000).text, /الموعد: 2028-02-29 16:45/u);
  const marker = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get().value;
  const after = marker();
  await update(input);
  assert.equal(marker(), after);
});

test('the edit calendar opens on the saved date and can move back across the year boundary', async t => {
  const { cards, forward, press, update, chat } = fixture(t, new Date('2025-12-16T10:00:00Z'));
  await forward(1, 'يرجى إرسال التقرير بتاريخ 2026-01-02 الساعة ١٧:٠٠', 42);
  await press(1000, 'تعديل الموعد');
  assert.ok(cards.get(1000).reply_markup.inline_keyboard.flat().some(button => button.text === '2026-01-02'));
  await press(1000, 'الأسبوع السابق');
  await press(1000, 'الأسبوع التالي');
  assert.ok(cards.get(1000).reply_markup.inline_keyboard.flat().some(button => button.text === '2026-01-02'));
  await press(1000, 'الأسبوع السابق');
  await press(1000, '2025-12-31');
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٧:٠٠', reply_to_message: { message_id: 1000 } } });
  assert.match(cards.get(1000).text, /الموعد: 2025-12-31 17:00/);
});

test('keeping an overdue deadline invalidates its old removal confirmation and preserves one reminder', async t => {
  const now = new Date('2025-01-07T16:00:00Z');
  const original = '2025-01-07T15:00:00.000Z';
  const { db, cards, forward, press, update, chat } = fixture(t, now);
  const task = () => ({ ...db.prepare('SELECT due_at,status,last_reminder_for FROM tasks WHERE id=1').get() });
  const button = label => cards.get(1000).reply_markup.inline_keyboard.flat().find(b => b.text === label);
  await forward(1, 'يرجى إرسال التقرير بتاريخ 2025-01-07 الساعة ١٧:٠٠', 42);
  const saved = { due_at: original, status: 'waiting', last_reminder_for: null };
  assert.deepEqual(task(), saved);

  await press(1000, 'إزالة الموعد');
  const oldConfirmation = button('تأكيد إزالة الموعد').callback_data;
  await press(1000, 'الاحتفاظ بالموعد');
  const tapOld = id => update({ callback_query: { id, from: { id: 11 }, data: oldConfirmation,
    message: { message_id: 1000, chat } } });
  await tapOld('cancelled-removal');
  assert.deepEqual(task(), saved);
  assert.equal(button('تأكيد إزالة الموعد'), undefined);

  // Even if the coordinator opens a new removal preview, only its own button is valid.
  await press(1000, 'إزالة الموعد');
  const currentConfirmation = button('تأكيد إزالة الموعد').callback_data;
  assert.notEqual(currentConfirmation, oldConfirmation);
  await tapOld('earlier-removal');
  assert.deepEqual(task(), saved);
  assert.equal(button('تأكيد إزالة الموعد').callback_data, currentConfirmation);
  await press(1000, 'الاحتفاظ بالموعد');

  assert.equal(dueReminderCount(db, now), 1);
  const reminders = [];
  const send = async (text, replyTo) => reminders.push({ text, replyTo });
  await sendReminders(db, now, send);
  await sendReminders(db, new Date(now.getTime() + 60_000), send);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].replyTo, 1000);
  assert.match(reminders[0].text, /الموعد: 2025-01-07 17:00 بتوقيت القدس/u);
  assert.deepEqual(task(), { ...saved, last_reminder_for: original });
});

test('a failed card edit after keeping a deadline does not reactivate the visible removal button', async t => {
  const now = new Date('2025-01-07T16:00:00Z');
  const due = '2025-01-07T15:00:00.000Z';
  const { api, cards, db, forward, press, update, chat } = fixture(t, now);
  const cardState = () => ({ ...db.prepare('SELECT revision,card_id,card_view,pending_view FROM messages WHERE id=1').get() });
  const taskState = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'يرجى إرسال التقرير بتاريخ 2025-01-07 الساعة ١٧:٠٠', 42);
  await press(1000, 'إزالة الموعد');
  const visible = cards.get(1000);
  const oldConfirmation = visible.reply_markup.inline_keyboard.flat().find(b => b.text === 'تأكيد إزالة الموعد').callback_data;
  const preview = cardState();
  const originalTask = { status: 'waiting', due_at: due, last_reminder_for: null };
  assert.deepEqual(taskState(), originalTask);

  const deliver = api.card;
  const error = new Error('synthetic Telegram edit failure');
  const attemptedEdits = [];
  const answers = [];
  api.card = async (id, card) => {
    attemptedEdits.push(id);
    if (attemptedEdits.length === 1) throw error;
    return deliver(id, card);
  };
  api.answer = async (id, text) => answers.push({ id, text });
  await assert.rejects(press(1000, 'الاحتفاظ بالموعد'), received => received === error);
  assert.equal(cards.get(1000), visible, 'Telegram still shows the earlier preview');
  const pending = cardState();
  assert.deepEqual(pending, { ...preview, revision: preview.revision + 1, pending_view: '{}' });

  await update({ callback_query: { id: 'old-confirmation-after-failed-refresh', from: { id: 11 },
    message: { message_id: 1000, chat }, data: oldConfirmation } });
  assert.match(answers.at(-1).text, /افتح أحدث بطاقة/u);
  assert.deepEqual(attemptedEdits, [1000]);
  assert.deepEqual(cardState(), pending);
  assert.deepEqual(taskState(), originalTask);

  const lookupReplies = [];
  api.send = async text => lookupReplies.push(text);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '/task 1' } });
  assert.equal(lookupReplies.length, 1);
  assert.deepEqual(attemptedEdits, [1000, 1000], 'recovery edits the original card');
  assert.equal(cards.size, 1);
  assert.match(cards.get(1000).text, /الموعد: 2025-01-07 17:00/u);
  assert.ok(!cards.get(1000).reply_markup.inline_keyboard.flat().some(b => b.text === 'تأكيد إزالة الموعد'));
  const refreshed = cardState();
  assert.deepEqual(refreshed, { ...pending, card_view: '{}', pending_view: null });

  const reminders = [];
  const send = async (text, replyTo) => reminders.push({ text, replyTo });
  await sendReminders(db, now, send);
  await sendReminders(db, new Date(now.getTime() + 60_000), send);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].replyTo, 1000);
  assert.match(reminders[0].text, /الموعد: 2025-01-07 17:00 بتوقيت القدس/u);
  assert.deepEqual(taskState(), { ...originalTask, last_reminder_for: due });
});

test('a confirmed deadline removal keeps the assignment open and survives a trainer correction', async t => {
  const { db, cards, forward, press, update, chat } = fixture(t, new Date('2025-01-06T10:00:00Z'));
  const task = () => db.prepare('SELECT * FROM tasks WHERE id=1').get();
  const original = '2025-01-07T15:00:00.000Z';
  await forward(1, 'يرجى إرسال التقرير بكرا الساعة ١٧:٠٠', 42);

  await press(1000, 'إزالة الموعد');
  assert.equal(task().due_at, original);
  await press(1000, 'الاحتفاظ بالموعد');
  assert.equal(task().due_at, original);
  await press(1000, 'إزالة الموعد');
  await press(1000, 'تأكيد إزالة الموعد');
  assert.match(cards.get(1000).text, /الموعد: غير محدد/);
  assert.equal(task().due_at, null);
  assert.equal(task().status, 'waiting');

  await press(1000, 'تعديل المدرب');
  await press(1000, 'سامي');
  await press(1000, 'تأكيد التعديل');
  assert.equal(task().trainer_id, 'b');
  assert.equal(task().due_at, null, 'the earlier deadline is not inferred again from the message');
  const reminders = [];
  const send = async text => reminders.push(text);
  await sendReminders(db, new Date(original), send);
  assert.deepEqual(reminders, []);

  await press(1000, 'تحديد الموعد');
  await press(1000, '2025-01-08');
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٨:٣٠', reply_to_message: { message_id: 1000 } } });
  assert.equal(task().due_at, '2025-01-08T16:30:00.000Z');
  await sendReminders(db, new Date(task().due_at), send);
  assert.equal(reminders.length, 1);
});

test('task number lookup links to the private card and ignores duplicate or unauthorized updates', async t => {
  const { api, db, forward, update, chat } = fixture(t);
  const sent = [];
  api.send = async (text, replyTo) => sent.push({ text, replyTo });
  await forward(1, 'يرجى إرسال تقرير الحضور', 42);
  const command = (id, text, actor = 11) => update({ message: { chat, from: { id: actor }, message_id: id, text } });
  await command(2, '/task 1', 42);
  assert.deepEqual(sent, []);
  await command(3, '/task 1');
  await command(3, '/task 1');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1000);
  await command(4, '/task 999');
  assert.match(sent[1].text, /لم أجد تكليفًا/);
  assert.equal(sent[1].replyTo, undefined);
  await command(5, '/task #١');
  await command(6, '/task ۱');
  assert.deepEqual(sent.slice(2).map(message => message.replyTo), [1000, 1000]);
  assert.equal(db.prepare('SELECT count(*) AS count FROM messages').get().count, 1);
});

test('removing and restoring a deadline rearms its reminder, but saving it unchanged does not', async t => {
  const { db, forward, press, update, chat } = fixture(t, new Date('2025-01-06T10:00:00Z'));
  const inbox = [];
  const tick = time => sendReminders(db, new Date(time), async text => inbox.push(text));
  const setSameTime = async id => {
    await press(1000, '2025-01-07');
    await update({ message: { chat, from: { id: 11 }, message_id: id, text: '١٧:٠٠',
      reply_to_message: { message_id: 1000 } } });
  };
  await forward(1, 'يرجى إرسال التقرير بكرا الساعة ١٧:٠٠', 42);
  await tick('2025-01-07T15:00Z');
  assert.equal(inbox.length, 1);

  await press(1000, 'تعديل الموعد');
  await setSameTime(2);
  await tick('2025-01-07T15:01Z');
  assert.equal(inbox.length, 1, 'saving the same active date does not duplicate the reminder');

  await press(1000, 'إزالة الموعد');
  await press(1000, 'تأكيد إزالة الموعد');
  await tick('2025-01-07T15:02Z');
  assert.equal(inbox.length, 1);
  await press(1000, 'تحديد الموعد');
  await setSameTime(3);
  await tick('2025-01-07T15:03Z');
  await tick('2025-01-07T15:04Z');
  assert.equal(inbox.length, 2, 'restoring a removed date starts one new reminder');
});

test('task number lookup restores a missing card without replacing its deadline draft', async t => {
  const { api, db, cards, forward, press, update, chat } = fixture(t, new Date('2025-01-06T10:00:00Z'));
  const task = () => ({ ...db.prepare('SELECT * FROM tasks WHERE id=1').get() });
  await forward(1, 'يرجى إرسال تقرير الحضور', 42);
  await press(1000, 'تحديد الموعد');
  await press(1000, '2025-01-08');
  const before = task();
  const sent = [];
  const attempts = [];
  api.send = async (text, replyTo) => sent.push({ text, replyTo });
  cards.delete(1000);
  api.card = async (id, card) => {
    attempts.push(id);
    const found = cards.has(id) ? id : 2000;
    cards.set(found, card);
    return found;
  };
  const command = id => update({ message: { chat, from: { id: 11 }, message_id: id, text: '/task 1' } });
  await command(2);
  await command(2);
  assert.deepEqual(attempts, [1000]);
  assert.equal(cards.size, 1);
  assert.match(cards.get(2000).text, /وقت دقيق/);
  assert.deepEqual(sent, []);
  assert.deepEqual(task(), before);
  await command(3);
  assert.deepEqual(attempts, [1000, 2000]);
  assert.equal(sent[0].replyTo, 2000);
});

test('a daily-report assignment stays undated when no deadline is given', async t => {
  const { cards, forward } = fixture(t);
  await forward(1, 'يرجى إرسال التقارير اليومية', 42);
  assert.match(cards.get(1000).text, /الموعد: غير محدد/);
});

test('a coordinator can correct an incomplete time without reselecting its day', async t => {
  const { cards, forward, update, chat } = fixture(t);
  await forward(1, 'يرجى إرسال تقرير الحضور بكرا الساعة ٥:٣', 42);
  assert.match(cards.get(1000).text, /الموعد: غير محدد/);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٧:٣٠', reply_to_message: { message_id: 1000 } } });
  assert.match(cards.get(1000).text, /الموعد: 2025-01-07 17:30/);
});

test('a failed callback acknowledgement does not leave the saved change off the card', async t => {
  const { api, cards, db, forward, press } = fixture(t);
  await forward(1, 'يرجى إرسال تقرير الحضور بكرا الساعة ٥', 42);
  const answerError = new Error('Telegram callback acknowledgement timed out');
  api.answer = async () => { throw answerError; };
  await assert.rejects(press(1000, 'مساء'), error => error === answerError);
  assert.match(cards.get(1000).text, /2025-01-07 17:00/);
  assert.equal(db.prepare('SELECT pending_view FROM messages WHERE id=1').get().pending_view, null);
});

test('when both Telegram requests fail, both errors are reported and the card stays queued', async t => {
  const { api, db, forward, press } = fixture(t);
  await forward(1, 'يرجى إرسال تقرير الحضور بكرا الساعة ٥', 42);
  const answerError = new Error('acknowledgement unavailable');
  const cardError = new Error('edit unavailable');
  api.answer = async () => { throw answerError; };
  api.card = async () => { throw cardError; };
  const errorsMatch = error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [answerError, cardError]);
    return true;
  };
  await assert.rejects(press(1000, 'مساء'), errorsMatch);
  assert.notEqual(db.prepare('SELECT pending_view FROM messages WHERE id=1').get().pending_view, null);
});

test('a shared hashtag stays filtered when paging through more than eight matching trainers', async t => {
  const { db, cards, forward, press, update, chat } = fixture(t);
  const matching = Array.from({length: 10}, (_, index) => ({ id: 'p' + index, name: 'مدرب ' + index, alias: 'مشترك' }));
  const others = Array.from({length: 10}, (_, index) => ({ id: 'q' + index, name: 'زميل ' + index }));
  loadTrainers(db, [...matching, ...others]);
  await forward(1, 'ملاحظة');
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '#مشترك', reply_to_message: { message_id: 1000 } } });
  await press(1000, 'التالي');
  const names = cards.get(1000).reply_markup.inline_keyboard.flat().map(b => b.text);
  assert.ok(names.includes('مدرب 9 (p9)'));
  assert.ok(!names.some(name => name.includes('زميل')));
});

test('a copied trainer tag stages a fresh card reply without reinterpreting a legacy receipt', async t => {
  const { db, cards, forward, press, update, chat } = fixture(t);
  loadTrainers(db, [{ id: 'a', name: 'أحمد', alias: 'مشترك', telegram_id: 42 },
    { id: 'b', name: 'سامي', alias: 'مشترك', telegram_id: 43 }]);
  await forward(1, 'ارفع التقرير يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  const row = () => db.prepare('SELECT trainer_id,draft,original_text,revision FROM messages WHERE id=1').get();
  const task = () => db.prepare('SELECT trainer_id,due_at,last_reminder_for FROM tasks WHERE id=1').get();
  const before = row(), original = task();
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const reply = (id, text, params = {}) => update({ message: {
    chat, from: { id: 11 }, message_id: id, text, reply_to_message: { message_id: 1000 }, ...params,
  } });
  const unique = '\u200f#سامي\u200e';
  db.prepare("INSERT INTO settings(key,value) VALUES('card_reply:11:2','1')").run();
  await reply(2, unique);
  assert.deepEqual(row(), before);
  assert.equal(get('hashtag:11:2'), undefined);
  await reply(3, unique, { from: { id: 42 } });
  await reply(3, unique, { chat: { ...chat, type: 'group' } });
  assert.deepEqual(row(), before);

  await reply(4, '\u061c#مشترك');
  assert.deepEqual(task(), original);
  assert.equal(row().draft, null);
  const choices = cards.get(1000).reply_markup.inline_keyboard.flat().map(button => button.text);
  assert.ok(choices.some(text => text.includes('أحمد')));
  assert.ok(choices.some(text => text.includes('سامي')));
  await reply(3, unique);
  const staged = row();
  assert.equal(staged.trainer_id, 'a');
  assert.equal(JSON.parse(staged.draft).trainer_id, 'b');
  assert.deepEqual(task(), original);
  assert.equal(get('hashtag:11:3'), '1');
  assert.equal(get('card_reply:11:3'), undefined);
  await reply(3, unique);
  assert.deepEqual(row(), staged);
  await press(1000, 'تأكيد التعديل');
  assert.deepEqual({ ...task() }, { ...original, trainer_id: 'b' });
  assert.equal(row().draft, null);
  assert.equal(row().original_text, before.original_text);
});

test('replaying a hashtag after a later trainer correction preserves the correction', async t => {
  const { cards, forward, press, update, chat } = fixture(t);
  await forward(1, 'ملاحظة');
  const hashtag = { message: { chat, from: { id: 11 }, message_id: 2, text: '#أحمد', reply_to_message: { message_id: 1000 } } };
  await update(hashtag);
  await press(1000, 'تعديل المدرب');
  await press(1000, 'سامي');
  await update(hashtag);
  assert.match(cards.get(1000).text, /المدرب: سامي/);
});

test('a corrected delivery cancels the due reminder only after the coordinator confirms its card', async t => {
  const { db, cards, forward, press } = fixture(t);
  await forward(1, 'ارفع التقرير يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  const task = () => db.prepare('SELECT status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=1').get();
  const deadline = task().due_at;
  assert.equal(deadline, '2026-12-15T14:00:00.000Z');
  const checkTime = new Date(deadline);

  await forward(2, 'رفعت التقرير على المجلد الغلط، وبعدها رفعت العرض', 42);
  assert.match(cards.get(1001).text, /بانتظار التأكيد/u);
  await press(1001, 'تأكيد الربط');
  assert.equal(task().status, 'following');
  assert.equal(task().last_reply_id, 2);
  assert.equal(dueReminderCount(db, checkTime), 1);

  const corrected = 'رفعت التقرير على المجلد الغلط، وبعدين رفعت التقرير على المجلد الصحيح';
  await forward(3, corrected, 42);
  assert.match(cards.get(1002).text, /بانتظار التأكيد/u);
  assert.equal(task().status, 'following');
  assert.equal(task().last_reply_id, 2);
  assert.equal(dueReminderCount(db, checkTime), 1);
  await press(1002, 'تأكيد الربط');
  assert.match(cards.get(1002).text, /أبلغ بالإنجاز/u);
  assert.deepEqual({ ...task() }, { status: 'done', due_at: deadline, last_reply_id: 3, last_reminder_for: null });
  assert.equal(dueReminderCount(db, checkTime), 0);
  await sendReminders(db, checkTime, async () => assert.fail('must not remind for a confirmed delivery'));
  assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=3').get().original_text, corrected);
});

test('pending lists keep a permission repair open until the corrected resend is confirmed', async t => {
  const now = new Date('2026-12-15T14:01:00Z');
  const { db, chat, forward, press } = fixture(t, now);
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  await forward(2, 'أرسل ملخص الورشة', 43);
  const access = 'عدّلت صلاحية الرابط اللي بعثته';
  const delivery = 'عدّلت صلاحية الرابط، وأعدت إرسال تقرير الحضور';
  let message_id = 100;
  const list = async text => {
    const message = { chat, message_id: ++message_id, text };
    const pages = [];
    await sendOpenTasks(db, now, message, parsePendingRequest(message), async page => { pages.push(page); });
    return pages.join('\n');
  };
  await forward(3, access, 42);
  await press(1002, 'تأكيد الربط');
  const following = await list('/pending');
  assert.match(following, /تقرير الحضور[^\n]+قيد المتابعة/u);
  assert.match(following, /ملخص الورشة/u);
  assert.doesNotMatch(following, /ردّ مقترح بانتظار التأكيد|عدّلت صلاحية/u);

  await forward(4, delivery, 42);
  const pending = await list('/pending رد مقترح');
  assert.match(pending, /تقرير الحضور[^\n]+ردّ مقترح بانتظار التأكيد/u);
  assert.doesNotMatch(pending, /ملخص الورشة|عدّلت صلاحية|أعدت إرسال/u);
  const review = await list('/pending مراجعة');
  assert.match(review, /رسالة #4/u);
  assert.doesNotMatch(review, /عدّلت صلاحية|أعدت إرسال/u);
  assert.equal(dueReminderCount(db, now), 1);

  await press(1003, 'تأكيد الربط');
  const closed = await list('/pending');
  assert.doesNotMatch(closed, /تقرير الحضور/u);
  assert.match(closed, /ملخص الورشة/u);
  assert.match(await list('/pending رد مقترح'), /لا توجد تكليفات مفتوحة لها ردّ مقترح/u);
  assert.match(await list('/pending مراجعة'), /لا توجد ردود بانتظار تأكيد الربط/u);
  assert.equal(dueReminderCount(db, now), 0);
});

test('a confirmed access problem on a completed task shows a private card hint without reopening it', async t => {
  const { db, cards, forward, press } = fixture(t);
  const warning = /هذا البلاغ لا يعيد فتح التكليف ولا يشغّل التذكير/u;
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  await forward(2, 'رفعت التقرير', 42);
  await press(1001, 'تأكيد الربط');

  await forward(3, 'الرابط اللي بعثته خربان', 42);
  assert.doesNotMatch(cards.get(1002).text, warning);
  await press(1002, 'تأكيد الربط');
  assert.match(cards.get(1002).text, warning);
  assert.match(cards.get(1002).text, /أبلغ بالإنجاز/u);
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  const original = { status: 'done', due_at: '2026-12-15T14:00:00.000Z', last_reminder_for: null };
  assert.deepEqual(task(), original);

  await forward(4, 'متى بدك تراجع التقرير؟', 42);
  await press(1003, 'تأكيد الربط');
  assert.doesNotMatch(cards.get(1003).text, warning);
  await forward(5, 'رفعت التقرير بس الرابط بده صلاحية', 42);
  await press(1004, 'تأكيد الربط');
  assert.match(cards.get(1004).text, warning);
  assert.deepEqual(task(), original);
  assert.equal(dueReminderCount(db, new Date('2026-12-15T14:01:00Z')), 0);

  await forward(6, 'أرسل ملخص الورشة', 43);
  await forward(7, 'الملف تالف', 43);
  await press(1006, 'تأكيد الربط');
  assert.doesNotMatch(cards.get(1006).text, warning);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=6').get().status, 'following');
});

test('the access-report preview follows the selected task without changing a confirmed link', async t => {
  const { db, cards, forward, press } = fixture(t);
  const preview = /إذا أكّدت الربط، لن يُفتح التكليف من جديد ولن يُشغّل تذكيره/u;
  const confirmed = /هذا البلاغ لا يعيد فتح التكليف ولا يشغّل التذكير/u;
  await forward(1, 'ارفع التقرير يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  await forward(2, 'رفعت التقرير', 42);
  await press(1001, 'تأكيد الربط');
  await forward(3, 'الرابط اللي بعثته خربان', 42);
  assert.match(cards.get(1002).text, preview);
  assert.doesNotMatch(cards.get(1002).text, confirmed);
  const reply = () => ({ ...db.prepare('SELECT review,task_id,candidate_id FROM messages WHERE id=3').get() });
  assert.deepEqual(reply(), { review: 'pending', task_id: null, candidate_id: 1 });

  await press(1002, 'تأكيد الربط');
  assert.match(cards.get(1002).text, confirmed);
  assert.doesNotMatch(cards.get(1002).text, preview);
  await forward(4, 'أرسل ملخص الورشة', 42);
  const before = reply();
  await press(1002, 'اختيار تكليف آخر');
  await press(1002, '#4');
  assert.doesNotMatch(cards.get(1002).text, preview);
  assert.doesNotMatch(cards.get(1002).text, confirmed);
  assert.deepEqual(reply(), before);
  await press(1002, 'اختيار تكليف آخر');
  await press(1002, '#1');
  assert.match(cards.get(1002).text, preview);
  assert.doesNotMatch(cards.get(1002).text, confirmed);
  assert.deepEqual(reply(), before);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'done');
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=4').get().status, 'waiting');
});

test('the original task card explains only the latest matching confirmed access report', async t => {
  const now = new Date('2026-12-15T14:01:00Z');
  const { db, cards, forward, press, update, api, chat } = fixture(t, now);
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=1').get() });
  const warning = /آخر ردّ مؤكّد يبلّغ عن مشكلة وصول؛ يبقى التكليف منجَزًا ولا يُعاد تشغيل تذكيره/u;
  let command = 100;
  const sent = [];
  api.send = async (text, replyTo) => sent.push(replyTo);
  const lookup = async () => {
    const before = task();
    await update({ message: { chat, from: { id: 11 }, message_id: ++command, text: '/task 1' } });
    assert.equal(sent.at(-1), 1000);
    assert.deepEqual(task(), before);
    return cards.get(1000).text;
  };
  await forward(1, 'ارفع التقرير يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  await forward(2, 'رفعت التقرير', 42);
  await press(1001, 'تأكيد الربط');
  await forward(3, 'الرابط اللي بعثته خربان', 42);
  assert.doesNotMatch(await lookup(), warning);

  await press(1002, 'تأكيد الربط');
  const confirmed = await lookup();
  assert.match(confirmed, warning);
  assert.match(confirmed, /آخر ردّ مؤكّد: الرابط اللي بعثته خربان/u);
  assert.equal(task().status, 'done');

  db.prepare("UPDATE messages SET trainer_id='b' WHERE id=3").run();
  assert.doesNotMatch(await lookup(), /آخر ردّ مؤكّد|مشكلة وصول|الرابط اللي بعثته/u);
  db.prepare("UPDATE messages SET trainer_id='a' WHERE id=3").run();

  await forward(4, 'أعدت إرسال التقرير', 42);
  assert.match(await lookup(), warning);
  await press(1003, 'تأكيد الربط');
  const replaced = await lookup();
  assert.doesNotMatch(replaced, warning);
  assert.match(replaced, /آخر ردّ مؤكّد: أعدت إرسال التقرير/u);
  assert.deepEqual(task(), {
    status: 'done', due_at: '2026-12-15T14:00:00.000Z', last_reply_id: 4, last_reminder_for: null,
  });
  await sendReminders(db, now, async () => assert.fail('must not remind for a confirmed delivery'));
});

test('a legacy pending reply card previews the classification used at confirmation', async t => {
  const { db, cards, api, chat, update, forward, press } = fixture(t);
  api.send = async () => {};
  await forward(1, 'ارفع التقرير يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  await forward(2, 'رفعت التقرير', 42);
  await press(1001, 'تأكيد الربط');
  await forward(3, 'رفعت التقرير بس الرابط خربان', 42);
  await forward(4, 'تمت إعادة إرسال التقرير', 42);
  db.exec("UPDATE messages SET outcome='done' WHERE id=3; UPDATE messages SET outcome='followup' WHERE id=4;");
  const replies = () => db.prepare('SELECT id,review,outcome,task_id,candidate_id FROM messages WHERE id IN (3,4) ORDER BY id').all();
  const task = () => db.prepare('SELECT status,last_reply_id,due_at,last_reminder_for FROM tasks WHERE id=1').get();
  const before = replies();
  const original = task();
  const preview = /إذا أكّدت الربط، لن يُفتح التكليف من جديد ولن يُشغّل تذكيره/u;
  const open = (id, message_id) => update({ message: { chat, from: { id: 11 }, message_id, text: '/review ' + id } });
  await open(3, 100);
  assert.match(cards.get(1002).text, /التصنيف الحالي قبل التأكيد: متابعة/u);
  assert.match(cards.get(1002).text, preview);
  await open(4, 101);
  assert.match(cards.get(1003).text, /التصنيف الحالي قبل التأكيد: تسليم/u);
  assert.doesNotMatch(cards.get(1003).text, preview);
  assert.deepEqual(replies(), before);
  assert.deepEqual(task(), original);

  await press(1002, 'تأكيد الربط');
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(replies().map(({ review, outcome }) => [review, outcome]), [
    ['confirmed', 'followup'], ['confirmed', 'done'],
  ]);
  assert.doesNotMatch(cards.get(1002).text, /التصنيف الحالي قبل التأكيد/u);
  assert.match(cards.get(1002).text, /هذا البلاغ لا يعيد فتح التكليف/u);
  assert.equal(task().status, 'done');
  assert.equal(task().due_at, original.due_at);
  assert.equal(task().last_reminder_for, original.last_reminder_for);
});

for (const corrected of [false, true]) test(
  `a missing attachment keeps the assignment open until a qualifying reply is confirmed (corrected: ${corrected})`, async t => {
  const now = new Date('2026-12-15T14:01:00Z');
  const { db, cards, forward, press } = fixture(t, now);
  const task = () => db.prepare('SELECT status,due_at,last_reply_id,last_reminder_for FROM tasks WHERE id=1').get();
  await forward(1, 'أرسل التقرير يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  const original = task();
  await forward(2, 'بعثت التقرير، بس مرفق التقرير ما وصل للمستلمين', 42);
  assert.equal(task().status, 'waiting');
  await press(1001, 'تأكيد الربط');
  assert.deepEqual({ ...task() }, { ...original, status: 'following', last_reply_id: 2 });
  assert.equal(dueReminderCount(db, now), 1);

  await forward(3, corrected
    ? 'بعثت التقرير، بس مرفق التقرير ما وصل، وبعدين أعدت إرسال مرفق التقرير'
    : 'بعثت التقرير، بس مرفق العرض ما وصل للمستلمين', 42);
  assert.match(cards.get(1002).text, /بانتظار التأكيد/u);
  assert.equal(task().status, 'following');
  await press(1002, 'تأكيد الربط');
  assert.deepEqual({ ...task() }, { ...original, status: 'done', last_reply_id: 3 });
  assert.equal(dueReminderCount(db, now), 0);
});

test('greeted Telegram messages preserve the archive and still require confirmation', async t => {
  const { db, cards, forward, press } = fixture(t);
  const request = 'السلام عليكم، ابعتلي تقرير الحضور';
  const question = 'مساء الخير، هل رفعت التقرير؟';
  const completion = 'مساء الخير، رفعت التقرير';
  await forward(1, request, 42);
  await forward(2, question, 42);
  await press(1001, 'تأكيد الربط');
  const status = () => db.prepare('SELECT status FROM tasks WHERE id=1').get().status;
  assert.equal(status(), 'following');
  await forward(3, completion, 42);
  assert.match(cards.get(1002).text, /مساء الخير، رفعت التقرير/u);
  assert.equal(db.prepare('SELECT title FROM tasks WHERE id=1').get().title, 'تقرير الحضور');
  assert.deepEqual(db.prepare('SELECT original_text FROM messages ORDER BY id').all().map(row => row.original_text),
    [request, question, completion]);
  assert.equal(status(), 'following');
  await press(1002, 'تأكيد الربط');
  assert.equal(status(), 'done');
});

test('the completed report is proposed instead of the newer presentation mentioned in the same reply', async t => {
  const { db, cards, forward, press } = fixture(t);
  await forward(1, 'ابعتلي تقرير الحضور', 42, 1736157600);
  await forward(2, 'أرسل العرض', 42, 1736157660);
  await forward(3, 'بعثت التقرير، بس مرفق العرض ما وصل', 42, 1736157720);
  const saved = () => db.prepare('SELECT id,status FROM tasks ORDER BY id').all().map(row => ({ ...row }));
  assert.match(cards.get(1002).text, /التكليف #1: تقرير الحضور/u);
  assert.deepEqual(saved(), [{ id: 1, status: 'waiting' }, { id: 2, status: 'waiting' }]);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(saved(), [{ id: 1, status: 'done' }, { id: 2, status: 'waiting' }]);
});

test('a private reply card explains ambiguous reports before manual selection', async t => {
  const { db, cards, forward, press, update, chat, api } = fixture(t);
  api.send = async () => {};
  await forward(1, 'أرسل الفيديو الأول', 42, 1736157600);
  await forward(2, 'رفعت الفيديو الأول', 42, 1736157660);
  await press(1001, 'تأكيد الربط');
  await forward(3, 'ابعتلي تقرير الحضور', 42, 1736157720);
  await forward(4, 'أرسل تقرير الميزانية', 42, 1736157780);
  await forward(5, 'أرسل العرض', 42, 1736157840);
  await forward(6, 'بعثت التقرير، بس مرفق العرض ما وصل', 42, 1736157900);
  const statuses = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const reply = () => db.prepare('SELECT candidate_id,task_id,review FROM messages WHERE id=6').get();
  assert.match(cards.get(1005).text, /أكثر من تكليف يطابق العمل المسلَّم.*اختيار تكليف/u);
  assert.ok(!cards.get(1005).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
  assert.deepEqual({ ...reply() }, { candidate_id: null, task_id: null, review: 'pending' });
  const before = statuses();
  await update({ message: { chat, from: { id: 11 }, message_id: 7, text: '/review ٦' } });
  assert.match(cards.get(1005).text, /أكثر من تكليف يطابق/u);
  await press(1005, 'اختيار تكليف');
  await press(1005, '#3');
  assert.match(cards.get(1005).text, /التكليف #3: تقرير الحضور/u);
  assert.doesNotMatch(cards.get(1005).text, /أكثر من تكليف يطابق/u);
  assert.deepEqual(statuses(), before);
  assert.equal(reply().task_id, null);
  await press(1005, 'تأكيد الربط والتعديل');
  assert.deepEqual(statuses(), ['done', 'done', 'waiting', 'waiting']);
  assert.equal(reply().task_id, 3);
  assert.deepEqual({ ...db.prepare('SELECT review,outcome,task_id FROM messages WHERE id=2').get() },
    { review: 'confirmed', outcome: 'done', task_id: 1 });
});

test('the manual delivery list brings matching reports to the first page without dropping alternatives', async t => {
  const { db, cards, forward, press } = fixture(t);
  await forward(1, 'أرسل تقرير الحضور', 42, 1736157600);
  await forward(2, 'أرسل تقرير الميزانية', 42, 1736157660);
  for (let id = 3; id <= 10; id++) await forward(id, 'أرسل العرض ' + id, 42, 1736157700 + id * 10);
  await forward(11, 'بعثت التقرير، بس مرفق العرض ما وصل', 42, 1736157900);
  const reply = () => db.prepare('SELECT candidate_id,task_id,draft FROM messages WHERE id=11').get();
  const statuses = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const saved = reply(), original = statuses();
  assert.equal(saved.candidate_id, null);
  const buttons = () => cards.get(1010).reply_markup.inline_keyboard.flat().filter(button => /^#\d+ /u.test(button.text));
  const ids = () => buttons().map(button => Number(/^#(\d+)/u.exec(button.text)[1]));
  await press(1010, 'اختيار تكليف');
  assert.match(cards.get(1010).text, /تظهر التكليفات الأقرب[^\n]+باقي الخيارات/u);
  assert.deepEqual(ids(), [2, 1, 10, 9, 8, 7, 6, 5]);
  assert.match(buttons()[0].text, /^#2 أُرسل 2025-01-06 · تقرير الميزانية$/u);
  await press(1010, 'التالي');
  assert.deepEqual(ids(), [4, 3]);
  await press(1010, 'السابق');
  assert.deepEqual(ids(), [2, 1, 10, 9, 8, 7, 6, 5]);
  assert.deepEqual(reply(), saved);
  assert.deepEqual(statuses(), original);
  await press(1010, '#2 ');
  assert.match(cards.get(1010).text, /التكليف #2: تقرير الميزانية/u);
  assert.deepEqual(statuses(), original);
  await press(1010, 'تأكيد الربط والتعديل');
  assert.equal(reply().task_id, 2);
  assert.deepEqual(statuses(), original.map((status, i) => i === 1 ? 'done' : status));
});

for (const ambiguous of [false, true]) test(
  `an old direct confirmation cannot apply a mismatched saved proposal (ambiguous: ${ambiguous})`, async t => {
  const { db, cards, forward, press, update, chat, api } = fixture(t);
  api.send = async () => {};
  const answers = [];
  api.answer = async (_id, notice) => answers.push(notice);
  await forward(1, 'أرسل تقرير الحضور', 42, 1736157600);
  await forward(2, 'أرسل العرض', 42, 1736157660);
  await forward(3, 'بعثت التقرير، بس مرفق العرض ما وصل', 42, 1736157720);
  const reply = () => ({ ...db.prepare('SELECT candidate_id,task_id,outcome,review,draft FROM messages WHERE id=3').get() });
  const tasks = () => db.prepare('SELECT id,status,last_reply_id FROM tasks ORDER BY id').all();
  assert.equal(reply().candidate_id, 1);
  assert.doesNotMatch(cards.get(1002).text, /الاقتراح المحفوظ قد يشير/u);
  const originalButton = cards.get(1002).reply_markup.inline_keyboard.flat().find(button => button.text === 'تأكيد الربط');
  assert.ok(originalButton);
  const oldCallback = { callback_query: { id: 'old-direct', from: { id: 11 },
    data: originalButton.callback_data.replace(/:confirm:1$/u, ':confirm:2'),
    message: { chat, message_id: 1002 } } };
  if (ambiguous) await forward(8, 'أرسل تقرير الميزانية', 42, 1736157630);
  db.prepare("UPDATE messages SET candidate_id=2,outcome='followup' WHERE id=3").run();
  const saved = reply(), before = tasks();
  await update(oldCallback);
  assert.match(answers.at(-1), /ما انحفظ الربط.*اختيار تكليف آخر/u);
  assert.deepEqual(reply(), saved);
  assert.deepEqual(tasks(), before);
  assert.ok(!cards.get(1002).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
  await update(oldCallback);
  assert.match(answers.at(-1), /أحدث بطاقة/u);
  await update({ message: { chat, from: { id: 11 }, message_id: 4, text: '/review ٣' } });
  assert.match(cards.get(1002).text, /التكليف #2: العرض/u);
  assert.match(cards.get(1002).text, ambiguous
    ? /الاقتراح المحفوظ قد يشير[^\n]+أكثر من تكليف يطابق التسليم[^\n]+اختيار تكليف آخر/u
    : /الاقتراح المحفوظ قد يشير[^\n]+التكليف #1[^\n]+اختيار تكليف آخر/u);
  assert.deepEqual(reply(), saved);
  assert.deepEqual(tasks(), before);

  await press(1002, 'اختيار تكليف آخر');
  await press(1002, '#1');
  assert.match(cards.get(1002).text, /التكليف #1: تقرير الحضور/u);
  assert.doesNotMatch(cards.get(1002).text, /الاقتراح المحفوظ قد يشير/u);
  assert.equal(reply().candidate_id, saved.candidate_id);
  assert.equal(reply().task_id, null);
  assert.deepEqual(tasks(), before);
  await press(1002, 'تأكيد الربط والتعديل');
  assert.deepEqual(reply(), { candidate_id: 1, task_id: 1, outcome: 'done', review: 'confirmed', draft: null });
  assert.deepEqual(tasks().map(task => ({ ...task })), [
    { id: 1, status: 'done', last_reply_id: 3 }, { id: 2, status: 'waiting', last_reply_id: null },
    ...(ambiguous ? [{ id: 8, status: 'waiting', last_reply_id: null }] : []),
  ]);
});

test('a stored matching report can still be confirmed when another report is later discovered', async t => {
  const { db, cards, forward, press } = fixture(t);
  await forward(1, 'أرسل تقرير الحضور', 42, 1736157600);
  await forward(2, 'أرسل العرض', 42, 1736157660);
  await forward(3, 'بعثت التقرير، بس مرفق العرض ما وصل', 42, 1736157720);
  await forward(4, 'أرسل تقرير الميزانية', 42, 1736157630);
  await press(1002, 'تأكيد الربط');
  assert.doesNotMatch(cards.get(1002).text, /الاقتراح المحفوظ قد يشير/u);
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status),
    ['done', 'waiting', 'waiting']);
});

test('an older reply missing its attachment previews follow-up before the coordinator confirms it', async t => {
  const { db, cards, api, chat, forward, press, update } = fixture(t);
  api.send = async () => {};
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  await forward(2, 'أرسل الملف يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 43);
  await forward(3, 'بعثت الملف', 43);
  await press(1002, 'تأكيد الربط');
  await forward(4, 'رفعت تقرير الحضور، بس المرفق تبعه ناقص', 42);
  db.prepare("UPDATE messages SET outcome='done' WHERE id=4 AND review='pending'").run();
  const records = () => db.prepare('SELECT id,review,outcome,task_id,candidate_id FROM messages WHERE id IN (3,4) ORDER BY id').all();
  const tasks = () => db.prepare('SELECT id,status,due_at,last_reply_id,last_reminder_for FROM tasks ORDER BY id').all();
  const oldReplies = records(), oldTasks = tasks();
  assert.equal(oldReplies[1].review, 'pending');
  assert.equal(oldTasks[0].status, 'waiting');
  assert.equal(oldTasks[1].status, 'done');
  await update({ message: { chat, from: { id: 11 }, message_id: 100, text: '/review ٤' } });
  assert.match(cards.get(1003).text, /التصنيف الحالي قبل التأكيد: متابعة/u);
  assert.deepEqual(records(), oldReplies);
  assert.deepEqual(tasks(), oldTasks);
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(records()[0], oldReplies[0]);
  assert.equal(records()[1].outcome, 'followup');
  assert.deepEqual({ ...tasks()[0] }, { ...oldTasks[0], status: 'following', last_reply_id: 4 });
  assert.deepEqual(tasks()[1], oldTasks[1]);
  const reminders = [];
  await sendReminders(db, new Date('2026-12-15T14:01:00Z'), async (text, replyTo) => { reminders.push({ text, replyTo }); });
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].replyTo, 1000);
  assert.match(reminders[0].text, /تقرير الحضور/u);
});

for (const damaged of [false, true]) test(`canceling a preserved legacy reply draft refreshes only its pending proposal (damaged=${damaged})`, async t => {
  const now = new Date('2026-12-15T14:01:00Z');
  const { db, cards, api, chat, update, forward, press } = fixture(t, now);
  api.send = async () => {};
  await forward(1, 'ارفع التقرير يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  await forward(2, 'رفعت التقرير', 42);
  await press(1001, 'تأكيد الربط');
  await forward(3, 'رفعت التقرير بس الرابط خربان', 42);
  await forward(4, 'أرسل ملخص الورشة', 42);
  await press(1002, 'اختيار تكليف آخر');
  await press(1002, '#4');
  db.prepare("UPDATE messages SET outcome='done' WHERE id=3").run();
  if (damaged) db.prepare('UPDATE messages SET draft=? WHERE id=3').run('{synthetic');
  await update({ message: { chat, from: { id: 11 }, message_id: 100, text: '/correction 3' } });
  const reply = () => ({ ...db.prepare('SELECT review,outcome,candidate_id,task_id,draft FROM messages WHERE id=3').get() });
  assert.ok(reply().draft);
  assert.equal(reply().candidate_id, 1);
  const candidate = reply().candidate_id;
  const tasks = () => db.prepare('SELECT * FROM tasks ORDER BY id').all();
  const before = tasks();
  const confirmed = () => db.prepare('SELECT review,outcome,candidate_id,task_id FROM messages WHERE id=2').get();
  const beforeConfirmed = confirmed();
  db.exec("DELETE FROM settings WHERE key='export_pending'");
  let reportId = 100;
  const report = async text => {
    const message = { chat, message_id: ++reportId, text };
    const pages = [];
    await sendOpenTasks(db, now, message, parsePendingRequest(message), async page => { pages.push(page); });
    return pages.join('\n');
  };
  assert.doesNotMatch(await report('/pending مراجعة متابعة'), /رسالة #3/u);

  await press(1002, damaged ? 'إلغاء مسودّة التصحيح' : 'إلغاء');
  assert.deepEqual(reply(), { review: 'pending', outcome: 'followup', candidate_id: candidate, task_id: null, draft: null });
  assert.match(cards.get(1002).text, /إذا أكّدت الربط، لن يُفتح التكليف من جديد/u);
  assert.match(await report('/pending مراجعة متابعة'), /رسالة #3[^\n]+اقتراح: متابعة/u);
  assert.doesNotMatch(await report('/pending مراجعة تسليم'), /رسالة #3/u);
  assert.deepEqual(tasks(), before);
  assert.deepEqual(confirmed(), beforeConfirmed);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get(), undefined);
});

test('an expired link for this report stays in follow-up until its replacement is confirmed', async t => {
  const { replyOutcome, reportsDeliveryAccessFailure } = require('../src/replies');
  const expired = 'رفعت تقرير الحضور بس رابط تقرير الحضور انتهت صلاحيته';
  const replacement = expired + ' وبعدين أرسلت رابط تقرير الحضور الجديد';
  for (const text of [
    expired, 'رفعت التقرير بس الرابط انتهت صلاحيته', 'رفعت التقرير بس اللينك منتهي الصلاحية',
    'تقرير الحضور انرفع واللينك انتهت صلاحيته', 'اللينك انتهت صلاحيته',
    expired + ' وبعدين رح أرسل رابط تقرير الحضور الجديد',
    expired + '، وبعدين أرسلت رابط تقرير المتابعة الجديد',
  ]) {
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت تقرير الحضور بس رابط تقرير المتابعة انتهت صلاحيته',
    'رفعت تقرير الحضور بس لينك تقرير المتابعة منتهي الصلاحية', replacement,
    expired + '، وبعدين أعدت إرسال تقرير الحضور',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(replyOutcome('اللينك صار شغال'), 'followup');
  assert.equal(replyOutcome('الرابط صار شغال'), 'followup');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const state = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, expired, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: null });
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1000]);
  await forward(3, replacement, 42, at + 120);
  assert.deepEqual(state(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), { status: 'done', due_at: due, last_reminder_for: due });
});

test('a broken or deleted link only blocks delivery of the affected report', async t => {
  const { replyOutcome, reportsDeliveryAccessFailure } = require('../src/replies');
  const broken = 'رفعت تقرير الحضور بس لينك تقرير الحضور مكسور';
  const deleted = 'رفعت التقرير بس الرابط انحذف';
  const reShared = broken + ' وبعدين أرسلت رابط تقرير الحضور الجديد';
  for (const text of [
    broken, deleted, 'رفعت التقرير بس الرابط اتحذف', 'رفعت التقرير بس الرابط محذوف',
    'رفعت التقرير بس اللينك مكسور وبعدين رح أبدّله', 'اللينك انحذف',
    broken + '، وبعدين أرسلت رابط تقرير المتابعة الجديد',
    deleted + '، وبعدها الرابط صار شغال',
  ]) {
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت تقرير الحضور بس رابط تقرير المتابعة مكسور',
    'رفعت تقرير الحضور ولينك تقرير المتابعة انحذف', 'رفعت التقرير بس الملف انحذف',
    reShared, deleted + '، وبعدها أعدت إرسال التقرير',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }

  const now = new Date('2026-12-15T14:01:00Z');
  const { db, cards, forward, press } = fixture(t, now);
  await forward(1, 'ارفع تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  await forward(2, 'رفعت تقرير الحضور', 42);
  await press(1001, 'تأكيد الربط');
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for,last_reply_id FROM tasks WHERE id=1').get() });
  const completed = task();
  assert.equal(completed.status, 'done');
  await forward(3, 'اللينك اللي بعثته انحذف', 42);
  assert.match(cards.get(1002).text, /إذا أكّدت الربط، لن يُفتح التكليف من جديد/u);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(task(), { ...completed, last_reply_id: 3 });
  assert.equal(db.prepare('SELECT outcome FROM messages WHERE id=3').get().outcome, 'followup');
  assert.equal(dueReminderCount(db, now), 0);
});

test('a standalone link failure and resend are matched by report title with or without a comma', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome, reportsDeliveryAccessFailure } = require('../src/replies');
  for (const mark of [', ', '، ', ' ']) {
    const deleted = 'رابط تقرير الحضور انحذف' + mark;
    const expired = 'لينك تقرير الحضور انتهت صلاحيته' + mark;
    for (const text of [
      deleted + 'وبعدين أرسلت رابط تقرير الحضور الجديد',
      expired + 'وبعدين أعدت إرسال تقرير الحضور',
    ]) {
      assert.equal(classify(text), 'reply', text);
      assert.equal(replyOutcome(text), 'done', text);
      assert.equal(reportsDeliveryAccessFailure(text), false, text);
    }
    for (const text of [
      deleted + 'وبعدين أرسلت رابط تقرير المتابعة الجديد',
      expired + 'وبعدين أعدت إرسال تقرير المتابعة',
      deleted + 'وبعدين رح أرسل رابط تقرير الحضور الجديد',
      deleted + 'وبعدين الرابط صار شغال',
      deleted + 'وبعدين أرسلت الرابط الجديد',
      deleted + 'وبعدين أرسلت رابط تقرير الحضور الجديد؟',
      'اللينك انحذف' + mark + 'وبعدين أرسلت رابط تقرير الحضور الجديد',
    ]) {
      if (!text.endsWith('؟')) assert.equal(classify(text), 'reply', text);
      assert.equal(replyOutcome(text), 'followup', text);
      assert.equal(reportsDeliveryAccessFailure(text), true, text);
    }
  }

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  await forward(3, 'رابط تقرير الحضور انحذف، وبعدين أرسلت رابط تقرير الحضور الجديد', 42, at + 120);
  const state = () => db.prepare('SELECT id,status,due_at FROM tasks ORDER BY id').all().map(row => ({ ...row }));
  assert.deepEqual(state(), [{ id: 1, status: 'waiting', due_at: due }, { id: 2, status: 'waiting', due_at: due }]);
  assert.equal(db.prepare('SELECT candidate_id FROM messages WHERE id=3').get().candidate_id, 1);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(state(), [{ id: 1, status: 'done', due_at: due }, { id: 2, status: 'waiting', due_at: due }]);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1001]);
});

test('a bare Arabic then keeps the named link fault and its replacement in the same reply', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome, reportsDeliveryAccessFailure } = require('../src/replies');
  const original = 'رابط تقرير الحضور انحذف بعدين ';
  const expired = 'لينك تقرير الحضور انتهت صلاحيته بعدها ';
  for (const text of [
    original + 'أرسلت رابط تقرير المتابعة الجديد', expired + 'أعدت إرسال تقرير المتابعة',
    original + 'رح أرسل رابط تقرير الحضور الجديد', expired + 'الرابط صار شغال',
    original + 'أرسلت رابط تقرير الحضور الجديد بس الرابط ما بيفتح',
    'اللينك انحذف بعدين أرسلت رابط تقرير الحضور الجديد',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [original + 'أرسلت رابط تقرير الحضور الجديد', expired + 'أعدت إرسال تقرير الحضور كامل']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  const ordinary = 'أرسلت تقرير الحضور كامل بعدين براجعه مع المدرب';
  assert.equal(replyOutcome(ordinary), 'done');
  assert.equal(reportsDeliveryAccessFailure(ordinary), false);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const status = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, original + 'أرسلت رابط تقرير المتابعة الجديد', 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(status(), ['following']);
  const reminders = [];
  const remind = () => sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  await remind();
  assert.deepEqual(reminders, [1000]);
  await forward(3, original + 'أرسلت رابط تقرير الحضور الجديد', 42, at + 120);
  assert.deepEqual(status(), ['following']);
  await press(1002, 'تأكيد الربط');
  await remind();
  assert.deepEqual(status(), ['done']);
  assert.deepEqual(reminders, [1000]);
});

test('an empty named report enters reply review and only a replacement of that report can complete it', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome } = require('../src/replies');
  const empty = 'ملف تقرير الحضور طلع فاضي';
  const attachment = 'مرفق تقرير الحضور فارغ';
  for (const text of [
    empty, attachment, empty + ' بعدين أرسلت تقرير المتابعة',
    attachment + ' وبعدين أرسلت مرفق تقرير المتابعة',
    empty + ' وبعدها أرسلت مرفق تقرير الحضور',
    attachment + ' وبعدها رح أرسل مرفق تقرير الحضور',
    attachment + '، وبعدها أرسلت المرفق',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    empty + ' بعدها أعدت إرسال تقرير الحضور كامل',
    empty + '، وبعدين أرسلت ملف تقرير الحضور من جديد',
    attachment + ' وبعدين أرسلت مرفق تقرير الحضور',
    attachment + ' بعدين أرسلت تقرير الحضور كامل',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  assert.equal(classify('الملف طلع فاضي'), 'unknown');
  assert.equal(classify('ملف العرض طلع فاضي'), 'unknown');
  assert.equal(replyOutcome('الملف طلع فاضي بعدين أرسلت تقرير المتابعة'), 'followup');
  assert.equal(replyOutcome('أرسلت تقرير الحضور ومرفق تقرير المتابعة فاضي'), 'done');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const states = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status);
  const candidate = id => db.prepare('SELECT candidate_id FROM messages WHERE id=?').get(id).candidate_id;
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, empty, 42, at + 60);
  assert.equal(candidate(2), null, 'do not suggest a different report when the named report has no task');
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, empty + ' بعدين أرسلت تقرير المتابعة', 42, at + 180);
  assert.equal(candidate(4), 3);
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(states(), ['waiting', 'following']);
  await forward(5, empty + ' بعدها أعدت إرسال تقرير الحضور كامل', 42, at + 240);
  assert.equal(candidate(5), 3);
  assert.deepEqual(states(), ['waiting', 'following']);
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(states(), ['waiting', 'done']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1000]);
});

test('standalone missing and uploading attachments stay with their named report', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome } = require('../src/replies');
  const missing = 'مرفق تقرير الحضور مفقود';
  const uploading = 'مرفق تقرير الحضور لسه قيد الرفع';
  for (const text of [
    missing, uploading, 'ملف تقرير الحضور جاري تحميله', 'مرفق تقرير الحضور عم ينرفع',
    missing + ' بعدين أرسلت مرفق تقرير المتابعة',
    uploading + ' وبعدين أرسلت مرفق تقرير المتابعة',
    uploading + ' وبعدين رح أرسل مرفق تقرير الحضور',
    missing + '، وبعدين أرسلت المرفق',
    missing + ' بعدها أرسلت مرفق تقرير الحضور بس ما وصل',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    missing + ' بعدين أرسلت مرفق تقرير الحضور',
    uploading + ' بعدها أرسلت مرفق تقرير الحضور من جديد',
    'ملف تقرير الحضور قيد التحميل، وبعدها أرسلت تقرير الحضور كامل',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  assert.equal(classify('المرفق مفقود'), 'unknown');
  assert.equal(replyOutcome('المرفق مفقود بعدين أرسلت مرفق تقرير المتابعة'), 'followup');
  assert.equal(replyOutcome('أرسلت تقرير الحضور ومرفق تقرير المتابعة قيد الرفع'), 'done');
  assert.equal(replyOutcome('ما أرسلت تقرير الحضور ومرفق تقرير المتابعة قيد الرفع'), 'followup');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const taskStatus = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  await forward(3, missing + ' بعدين أرسلت مرفق تقرير المتابعة', 42, at + 120);
  assert.equal(db.prepare('SELECT candidate_id FROM messages WHERE id=3').get().candidate_id, 1);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(taskStatus(), ['following', 'waiting']);
  const reminders = [];
  const remind = () => sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  await remind();
  assert.deepEqual(reminders.sort(), [1000, 1001]);
  await forward(4, uploading + ' بعدها أرسلت مرفق تقرير الحضور من جديد', 42, at + 180);
  assert.deepEqual(taskStatus(), ['following', 'waiting']);
  await press(1003, 'تأكيد الربط');
  await remind();
  assert.deepEqual(taskStatus(), ['done', 'waiting']);
  assert.deepEqual(reminders, [1000, 1001]);
});

test('a standalone attachment that did not arrive requires an actual same-report resend', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome } = require('../src/replies');
  const missing = 'مرفق تقرير الحضور ما وصل';
  const resent = missing + ' بعدين أرسلت مرفق تقرير الحضور';
  for (const text of [
    missing, 'ملف تقرير الحضور ما انرفع', 'مرفق تقرير الحضور لم يصل للمستلمين',
    missing + ' بعدين أرسلت مرفق تقرير المتابعة',
    missing + ' وبعدين رح أرسل مرفق تقرير الحضور',
    resent + ' بس ما وصل', missing + ' وبعدين ما أرسلت مرفق تقرير الحضور',
    'مرفق تقرير الحضور لم يصل، وبعدها أرسلت التقرير كامل',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    resent, 'ملف تقرير الحضور ما انرفع، وبعدين أعدت إرسال تقرير الحضور',
    'مرفق تقرير الحضور لم يصل للمستلمين وبعدها أرسلت تقرير الحضور كامل',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  assert.equal(classify('المرفق ما وصل'), 'unknown');
  assert.equal(replyOutcome('المرفق ما وصل وبعدين أرسلت مرفق تقرير الحضور'), 'followup');
  assert.equal(replyOutcome('ما أرسلت تقرير الحضور، ومرفق تقرير المتابعة ما وصل بعدين أرسلت مرفق تقرير المتابعة'), 'followup');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const state = () => db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get();
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  await forward(3, resent + ' بس ما وصل', 42, at + 120);
  assert.equal(db.prepare('SELECT candidate_id FROM messages WHERE id=3').get().candidate_id, 1);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual({ ...state() }, { status: 'following', due_at: due, last_reminder_for: null });
  const reminders = [];
  const remind = () => sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  await remind();
  assert.deepEqual(reminders.sort(), [1000, 1001]);
  await forward(4, resent, 42, at + 180);
  assert.equal(state().status, 'following');
  await press(1003, 'تأكيد الربط');
  assert.deepEqual({ ...state() }, { status: 'done', due_at: due, last_reminder_for: due });
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=2').get().status, 'waiting');
  await remind();
  assert.deepEqual(reminders, [1000, 1001]);
});

test('named link notices never fall back to a different report or confirm a stale proposal', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const named = 'رابط تقرير الحضور انحذف';
  const resent = named + ' بعدين أرسلت رابط تقرير الحضور الجديد';
  const reply = id => ({ ...db.prepare('SELECT candidate_id,task_id,review,revision FROM messages WHERE id=?').get(id) });
  const state = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status);
  const answers = [];
  api.answer = async (_id, notice) => answers.push(notice);
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, resent, 42, at + 60);
  assert.equal(reply(2).candidate_id, null);
  assert.ok(!cards.get(1001).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));

  // Emulate the suggestion and visible button saved by an older version.
  db.prepare('UPDATE messages SET candidate_id=1 WHERE id=2').run();
  const saved = reply(2);
  await update({ callback_query: { id: 'old-link-choice', from: { id: 11 }, data: `2:${saved.revision}:confirm:1`,
    message: { chat, message_id: 1001 } } });
  assert.match(answers.at(-1), /ما انحفظ الربط/u);
  assert.equal(reply(2).task_id, null);
  assert.equal(reply(2).review, 'pending');
  assert.deepEqual(state(), ['waiting']);
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق/u);
  assert.ok(!cards.get(1001).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));

  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);
  for (const [index, text] of [named, named + ' بعدين رح أرسل الرابط الجديد',
    named + ' بعدين أرسلت رابط تقرير المتابعة الجديد', resent].entries()) {
    await forward(5 + index, text, 42, at + 240 + index * 60);
    assert.equal(reply(5 + index).candidate_id, 3);
  }
  await press(1007, 'تأكيد الربط');
  assert.deepEqual(state(), ['waiting', 'done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders.sort(), [1000, 1003]);

  await forward(9, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 540);
  await forward(10, resent, 42, at + 600);
  assert.equal(reply(10).candidate_id, null, 'identical eligible titles require a manual choice');
  await forward(11, 'اللينك انحذف', 42, at + 660);
  assert.equal(reply(11).candidate_id, 9, 'unnamed notices retain recency fallback');
});

test('an explicit standalone upload failure only allows a confirmed resend of its named document', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome } = require('../src/replies');
  const failed = 'فشل رفع مرفق تقرير الحضور';
  const interrupted = 'انقطع تحميل ملف تقرير الحضور';
  const resent = failed + ' بعدين أعدت إرسال مرفق تقرير الحضور';
  for (const text of [
    failed, interrupted, 'مرفق تقرير الحضور فشل رفعه', 'ملف تقرير الحضور توقّف تحميله',
    failed + ' بعدها أرسلت مرفق تقرير المتابعة',
    interrupted + ' وبعدين أرسلت تقرير المتابعة',
    failed + ' بعدين رح أرسل مرفق تقرير الحضور',
    failed + '، وبعدين أرسلت المرفق',
    resent + ' بس ما وصل',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [
    resent, interrupted + '، وبعدين أرسلت تقرير الحضور',
    'مرفق تقرير الحضور فشل إرساله وبعدين أرسلت تقرير الحضور كامل',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  assert.equal(classify('فشل رفع الملف'), 'unknown');
  assert.equal(replyOutcome('فشل رفع الملف بعدين أرسلت تقرير الحضور'), 'followup');
  assert.equal(replyOutcome('أرسلت تقرير الحضور بس فشل رفع مرفق تقرير المتابعة'), 'done');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const states = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const proposal = id => db.prepare('SELECT candidate_id FROM messages WHERE id=?').get(id).candidate_id;
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, failed, 42, at + 60);
  assert.equal(proposal(2), null);
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, failed + ' بعدها أرسلت مرفق تقرير المتابعة', 42, at + 180);
  assert.equal(proposal(4), 3);
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(states(), ['waiting', 'following']);
  const reminders = [];
  const remind = () => sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  await remind();
  assert.deepEqual(reminders.sort(), [1000, 1002]);
  await forward(5, resent, 42, at + 240);
  assert.deepEqual(states(), ['waiting', 'following']);
  await press(1004, 'تأكيد الربط');
  await remind();
  assert.deepEqual(states(), ['waiting', 'done']);
  assert.deepEqual(reminders, [1000, 1002]);
});

test('named access faults prefer the exact report and refuse fallback or stale confirmation', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const { replyOutcome, reportsDeliveryAccessFailure } = require('../src/replies');
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const notices = [];
  api.answer = async (_id, notice) => notices.push(notice);
  const row = id => ({ ...db.prepare('SELECT candidate_id,task_id,review,revision FROM messages WHERE id=?').get(id) });
  const tasks = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const problem = 'رابط تقرير الحضور ما بيفتح';
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, problem, 42, at + 60);
  assert.equal(row(2).candidate_id, null);
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);

  // An exact title whose original request is later than the reply does
  // not make a formerly invalid proposal into a valid one.
  db.prepare('UPDATE messages SET candidate_id=1 WHERE id=2').run();
  await update({ callback_query: { id: 'old-access-choice', from: { id: 11 },
    data: `2:${row(2).revision}:confirm:1`, message: { chat, message_id: 1001 } } });
  assert.match(notices.at(-1), /ما انحفظ الربط/u);
  assert.equal(row(2).task_id, null);
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق/u);
  assert.deepEqual(tasks(), ['waiting', 'waiting', 'waiting']);

  for (const [index, text] of [
    problem, 'لينك تقرير الحضور بيطلب صلاحية', 'ملف تقرير الحضور تالف',
    'رابط تقرير الحضور معطل، وبعدين أصلحت الصلاحية', 'رابط تقرير الحضور بيظهر «طلب وصول.»',
  ].entries()) {
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
    await forward(5 + index, text, 42, at + 240 + index * 60);
    assert.equal(row(5 + index).candidate_id, 3);
    assert.equal(row(5 + index).task_id, null);
  }
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(tasks(), ['waiting', 'following', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders.sort(), [1000, 1002, 1003]);
  await forward(10, 'الرابط ما بيفتح', 42, at + 600);
  assert.equal(row(10).candidate_id, 4);
  await forward(11, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 660);
  await forward(12, problem, 42, at + 720);
  assert.equal(row(12).candidate_id, null, 'identical eligible titles still require manual review');
});

test('Arabic access screen labels block delivery only for the affected report', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome, reportsDeliveryAccessFailure } = require('../src/replies');
  const box = 'رابط تقرير الحضور بيظهر «طلب الوصول.»';
  const stalled = 'رفعت تقرير الحضور بس الرابط بيظهر «طلب الوصول.»';
  for (const text of [
    box, stalled, 'رفعت تقرير الحضور بس الرابط بيظهر «طلب وصول.»',
    'رفعت التقرير واللينك بيظهر «اطلب الوصول»',
    'رفعت التقرير بس الرابط يظهر تحتاج إلى إذن الوصول',
    'رفعت التقرير بس الرابط بيظهر: “ليس لديك إذن الوصول!”',
    'رفعت التقرير بس الرابط بطلع "اطلب إذن الوصول."',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
    assert.equal(reportsDeliveryAccessFailure(text), true, text);
  }
  for (const text of [
    'رفعت تقرير الحضور بس رابط تقرير المتابعة يظهر «طلب الوصول.»',
    'رفعت تقرير الحضور بس الرابط بيظهر «تفاصيل طلب الوصول العام.»',
    'رفعت تقرير الحضور بس الرابط بيظهر «اطلب الوصول عبر صفحة الدعم.»',
    'رفعت تقرير الحضور بس الرابط بيظهر «أسماء الحضور.»',
  ]) {
    assert.equal(replyOutcome(text), 'done', text);
    assert.equal(reportsDeliveryAccessFailure(text), false, text);
  }
  assert.equal(replyOutcome('عدلت صلاحية الرابط'), 'followup');
  assert.equal(replyOutcome('عدلت صلاحية الرابط، وبعدين أعدت إرسال تقرير الحضور'), 'done');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  await forward(3, box, 42, at + 120);
  assert.equal(db.prepare('SELECT candidate_id FROM messages WHERE id=3').get().candidate_id, 1);
  await press(1002, 'تأكيد الربط');
  const statuses = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status);
  assert.deepEqual(statuses(), ['following', 'waiting']);
  const remind = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => remind.push(replyTo));
  assert.deepEqual(remind.sort(), [1000, 1001]);
  await forward(4, 'عدلت صلاحية الرابط، وبعدين أعدت إرسال تقرير الحضور', 42, at + 180);
  assert.deepEqual(statuses(), ['following', 'waiting']);
  assert.equal(db.prepare('SELECT candidate_id FROM messages WHERE id=4').get().candidate_id, 1);
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(statuses(), ['done', 'waiting']);
});

test('an exact resend after restoring access suggests the delivered report, not the newest task', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const { replyOutcome } = require('../src/replies');
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const resent = 'عدلت صلاحية الرابط، وبعدين أعدت إرسال تقرير الحضور';
  const get = id => ({ ...db.prepare('SELECT candidate_id,task_id,revision,outcome FROM messages WHERE id=?').get(id) });
  const states = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const notices = [];
  api.answer = async (_id, notice) => notices.push(notice);
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, resent, 42, at + 60);
  assert.equal(get(2).outcome, 'done');
  assert.equal(get(2).candidate_id, null);
  db.prepare('UPDATE messages SET candidate_id=1 WHERE id=2').run();
  await update({ callback_query: { id: 'old-permission-resend', from: { id: 11 },
    data: `2:${get(2).revision}:confirm:1`, message: { chat, message_id: 1001 } } });
  assert.match(notices.at(-1), /ما انحفظ الربط/u);
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق/u);
  assert.deepEqual(states(), ['waiting']);

  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);
  for (const [i, text] of [
    resent, 'الرابط صار يفتح وبعدين أرسلت تقرير الحضور',
    'عدلت صلاحية رابط تقرير المتابعة، ثم أعدت إرسال تقرير الحضور',
  ].entries()) {
    await forward(5 + i, text, 42, at + 240 + i * 60);
    assert.equal(get(5 + i).candidate_id, 3);
    assert.equal(get(5 + i).task_id, null);
  }
  assert.equal(replyOutcome('عدلت صلاحية الرابط'), 'followup');
  assert.equal(replyOutcome('عدلت صلاحية الرابط، وبعدين رح أرسل تقرير الحضور'), 'followup');
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(states(), ['waiting', 'done', 'waiting']);
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent.sort(), [1000, 1003]);
  await forward(8, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 540);
  await forward(9, resent, 42, at + 600);
  assert.equal(get(9).candidate_id, null, 'two matching titles require a manual choice');
});

test('permission update and resend stay in the reply flow without a conjunction or comma', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome } = require('../src/replies');
  const bare = 'عدلت صلاحية الرابط بعدين أعدت إرسال تقرير الحضور';
  for (const text of [
    bare, 'الرابط صار يفتح بعدها أرسلت تقرير الحضور',
    'عدلت صلاحية رابط تقرير المتابعة ثم أعدت إرسال تقرير الحضور',
    'عدلت صلاحية الرابط، وبعدين أعدت إرسال تقرير الحضور',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of [
    'عدلت صلاحية الرابط بعدين رح أرسل تقرير الحضور',
    'عدلت صلاحية الرابط بعدها ما أرسلت تقرير الحضور',
    bare + ' بس الرابط ما بيفتح',
    'الرابط صار يفتح بعدها',
    'الرابط صار يفتح',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  assert.equal(classify('عدلت صلاحية الرابط بعدين رح أرسل تقرير الحضور'), 'reply');
  assert.equal(replyOutcome('أرسلت تقرير الحضور بعدين براجعه'), 'done');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const proposal = id => ({ ...db.prepare('SELECT type,review,candidate_id,task_id FROM messages WHERE id=?').get(id) });
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, bare, 42, at + 60);
  assert.deepEqual(proposal(2), { type: 'reply', review: 'pending', candidate_id: null, task_id: null });
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);
  await forward(5, 'الرابط صار يفتح بعدها أرسلت تقرير الحضور', 42, at + 240);
  assert.deepEqual(proposal(5), { type: 'reply', review: 'pending', candidate_id: 3, task_id: null });
  const states = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status);
  assert.deepEqual(states(), ['waiting', 'waiting', 'waiting']);
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(states(), ['waiting', 'done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders.sort(), [1000, 1003]);
});

test('a fully resent named report after a permission repair is not confused with a partial resend', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome } = require('../src/replies');
  const after = 'عدلت صلاحية الرابط بعدين أرسلت تقرير الحضور ';
  const full = after + 'كامل';
  for (const text of [
    full, after + 'بالكامل', 'عدلت صلاحية الرابط، وبعدين أرسلت تقرير الحضور كاملاً.',
    'الرابط صار يفتح بعدها أعدت إرسال تقرير المتابعة بالكامل',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of [
    after + 'كامل إلا صفحتين', after + 'ناقص صفحتين',
    after + 'بالكامل على الرابط الغلط', after + 'بالكامل بس ما وصل',
    'عدلت صلاحية الرابط بعدين رح أرسل تقرير الحضور كامل',
    'عدلت صلاحية الرابط بعدين ما أرسلت تقرير الحضور كامل',
    'عدلت صلاحية الرابط بعدين أرسلت التقرير كامل',
  ]) assert.equal(replyOutcome(text), 'followup', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const candidate = id => db.prepare('SELECT candidate_id FROM messages WHERE id=?').get(id).candidate_id;
  const states = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status);
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, full, 42, at + 60);
  assert.equal(candidate(2), null, 'do not fall back to a different task');
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);
  await forward(5, full, 42, at + 240);
  assert.equal(candidate(5), 3);
  assert.deepEqual(states(), ['waiting', 'waiting', 'waiting']);
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(states(), ['waiting', 'done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders.sort(), [1000, 1003]);
});

test('a partial resend after an access fix suggests its named report without changing completion', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const { replyOutcome } = require('../src/replies');
  const start = 'عدلت صلاحية رابط تقرير المتابعة بعدين أرسلت تقرير الحضور ';
  const partial = start + 'كامل إلا صفحتين';
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const get = id => ({ ...db.prepare('SELECT candidate_id,task_id,revision,outcome FROM messages WHERE id=?').get(id) });
  const states = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const notices = [];
  api.answer = async (_id, notice) => notices.push(notice);
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, partial, 42, at + 60);
  assert.equal(get(2).outcome, 'followup');
  assert.equal(get(2).candidate_id, null);
  db.prepare('UPDATE messages SET candidate_id=1 WHERE id=2').run();
  await update({ callback_query: { id: 'old-partial-resend', from: { id: 11 },
    data: `2:${get(2).revision}:confirm:1`, message: { chat, message_id: 1001 } } });
  assert.match(notices.at(-1), /ما انحفظ الربط/u);
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق/u);
  assert.deepEqual(states(), ['waiting']);

  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);
  for (const [i, text] of [partial, start + 'ناقص صفحتين', start + 'بالكامل بس المرفق ما وصل'].entries()) {
    assert.equal(replyOutcome(text), 'followup');
    await forward(5 + i, text, 42, at + 240 + i * 60);
    assert.equal(get(5 + i).candidate_id, 3);
    assert.equal(get(5 + i).task_id, null);
  }
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(states(), ['waiting', 'following', 'waiting']);
  const sent = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => sent.push(replyTo));
  assert.deepEqual(sent.sort(), [1000, 1002, 1003]);
  await forward(8, start + 'بالكامل بس مرفق تقرير المتابعة ما وصل', 42, at + 510);
  assert.equal(get(8).outcome, 'done');
  assert.equal(get(8).candidate_id, 3, 'a separate named attachment does not invalidate the delivered report');
  await forward(9, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 540);
  await forward(10, partial, 42, at + 600);
  assert.equal(get(10).candidate_id, null, 'identical titles require manual selection');
});

test('a named report resend is not invalidated by a second named report’s attachment problem', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const { replyOutcome } = require('../src/replies');
  const start = 'عدلت صلاحية الرابط بعدين أرسلت تقرير الحضور';
  const distinct = start + ' بالكامل بس مرفق تقرير المتابعة ما وصل';
  for (const text of [
    start + ' بس مرفق تقرير المتابعة ما وصل', distinct,
    start + ' كامل، بس رابط تقرير المتابعة معطل',
  ]) assert.equal(replyOutcome(text), 'done', text);
  for (const text of [
    start + ' بالكامل بس المرفق ما وصل',
    start + ' بالكامل بس مرفق تقرير الحضور ما وصل',
    start + ' كامل، بس رابط تقرير الحضور معطل',
    start + ' كامل إلا صفحتين بس مرفق تقرير المتابعة ما وصل',
    distinct + '، بس الحضور ما وصل',
    distinct + '؟',
    'عدلت صلاحية الرابط بعدين رح أرسل تقرير الحضور بس مرفق تقرير المتابعة ما وصل',
  ]) assert.equal(replyOutcome(text), 'followup', text);

  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const row = id => ({ ...db.prepare('SELECT outcome,candidate_id,task_id FROM messages WHERE id=?').get(id) });
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, distinct, 42, at + 60);
  assert.deepEqual(row(2), { outcome: 'done', candidate_id: null, task_id: null });
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, start + ' كامل، بس رابط تقرير الحضور معطل', 42, at + 180);
  assert.deepEqual(row(4), { outcome: 'followup', candidate_id: 3, task_id: null });
  await forward(5, distinct, 42, at + 240);
  assert.deepEqual(row(5), { outcome: 'done', candidate_id: 3, task_id: null });
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(db.prepare('SELECT status FROM tasks ORDER BY id').all().map(row => row.status), ['waiting', 'done']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1000]);
});

test('colloquial remaining-page counts keep the same report open until an exact resend', async t => {
  const { replyOutcome } = require('../src/replies');
  const partial = 'رفعت تقرير الحضور بس ناقص منه صفحتين';
  const complete = partial + ' وبعدين أرسلت تقرير الحضور كامل';
  for (const text of [
    partial, 'رفعت التقرير بس ناقص منه صفحتين', 'رفعت تقرير الحضور بس بقيت صفحتين',
    'رفعت التقرير بس بعد في صفحتين', 'رفعت تقرير الحضور بس بينقصه صفحتين من تقرير الحضور',
    'التقرير انرفع، بس بعد في آخر صفحتين', 'رفعت التقرير بس باقي صفحتين',
    partial + ' وبعدين رح أرسل تقرير الحضور كامل', partial + '، وبعدين أرسلت تقرير المتابعة كامل',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    'رفعت التقرير بس بعد في صفحتين من العرض',
    'رفعت تقرير الحضور بس بقيت صفحتين من تقرير المتابعة',
    'رفعت التقرير، كل الصفحات موجودة', 'رفعت التقرير بس بعد في ٠ صفحات',
    complete, 'رفعت التقرير بس بعد في صفحتين، وبعدين أرسلت التقرير كامل',
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const status = () => db.prepare('SELECT status FROM tasks WHERE id=1').get().status;
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, partial, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.equal(status(), 'following');
  const reminders = [];
  const remind = () => sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  await remind();
  assert.deepEqual(reminders, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.equal(status(), 'following');
  await press(1002, 'تأكيد الربط');
  assert.equal(status(), 'done');
  await remind();
  assert.deepEqual(reminders, [1000]);
});

test('missing an explicitly required conclusion or bibliography keeps the report open', async t => {
  const { replyOutcome } = require('../src/replies');
  const missing = 'أرسلت تقرير الحضور بدون الخاتمة المطلوبة';
  const complete = missing + ' وبعدين أعدت إرسال تقرير الحضور كامل مع الخاتمة';
  const references = 'رفعت التقرير بدون قائمة المراجع المطلوبة';
  for (const text of [
    missing, references, 'رفعت التقرير والخاتمة المطلوبة مفقودة',
    'رفعت التقرير كامل باستثناء فقرة الخاتمة المطلوبة',
    'تقرير الحضور انرفع بس قائمة المراجع المطلوبة مفقودة',
    missing + ' وبعدها أرسلت تقرير الحضور مع المراجع',
    missing + '، وبعدين أرسلت تقرير الحضور كامل',
    missing + '، وبعدين أرسلت تقرير المتابعة مع الخاتمة',
    missing + '، وبعدين رح أرسل تقرير الحضور مع الخاتمة',
    references + '، وبعدين أرسلت التقرير مع الخاتمة',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    complete, references + '، وبعدين أرسلت التقرير كامل مع قائمة المراجع',
    'رفعت تقرير الحضور بدون الخاتمة المطلوبة لتقرير المتابعة',
    'رفعت تقرير الحضور بدون المراجع الاختيارية',
    'رفعت التقرير بدون خاتمة', 'رفعت التقرير وراجعت المراجع',
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, missing, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: null });
  const reminders = [];
  const remind = () => sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  await remind();
  assert.deepEqual(reminders, [1000]);
  await forward(3, complete, 42, at + 120);
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: due });
  await press(1002, 'تأكيد الربط');
  await remind();
  assert.deepEqual(task(), { status: 'done', due_at: due, last_reminder_for: due });
  assert.deepEqual(reminders, [1000]);
});

test('a resend must supply both required sections when the conclusion and references are missing', async t => {
  const { replyOutcome } = require('../src/replies');
  const incomplete = 'رفعت تقرير الحضور بدون الخاتمة المطلوبة وقائمة المراجع المطلوبة';
  const reversed = 'رفعت تقرير الحضور بدون قائمة المراجع المطلوبة وفقرة الخاتمة المطلوبة';
  const complete = incomplete + ' وبعدين أرسلت تقرير الحضور كامل مع الخاتمة وقائمة المراجع';
  for (const text of [
    incomplete, reversed, 'رفعت التقرير بدون الخاتمة والمراجع المطلوبتين',
    'رفعت التقرير والخاتمة والمراجع المطلوبتان مفقودتان',
    incomplete + '، وبعدين أرسلت تقرير الحضور كامل مع الخاتمة',
    reversed + '، وبعدين أرسلت تقرير الحضور كامل مع المراجع',
    incomplete + '، وبعدين أرسلت تقرير المتابعة مع الخاتمة والمراجع',
    incomplete + '، وبعدين رح أرسل تقرير الحضور مع الخاتمة والمراجع',
    complete + ' بس المراجع لسه ناقصة',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    complete, reversed + '، وبعدها أرسلت تقرير الحضور مع المراجع وفقرة الخاتمة',
    'رفعت التقرير بدون الخاتمة والمراجع المطلوبتين ثم أرسلت التقرير كاملاً مع الخاتمة والمراجع',
    'رفعت تقرير الحضور بدون الخاتمة الاختيارية والمراجع الاختيارية',
    'رفعت تقرير الحضور بدون خاتمة تقرير المتابعة ومراجعه',
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, incomplete, 42, at + 60);
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'following', due_at: due, last_reminder_for: null });
  await forward(3, incomplete + '، وبعدين أرسلت تقرير الحضور كامل مع الخاتمة', 42, at + 120);
  await press(1002, 'تأكيد الربط');
  assert.equal(task().status, 'following');
  const reminders = [];
  const remind = () => sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  await remind();
  assert.deepEqual(reminders, [1000]);
  await forward(4, complete, 42, at + 180);
  assert.equal(task().status, 'following');
  await press(1003, 'تأكيد الربط');
  await remind();
  assert.deepEqual(task(), { status: 'done', due_at: due, last_reminder_for: due });
  assert.deepEqual(reminders, [1000]);
});

test('required section notices and resends only suggest the exact eligible report', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const incomplete = 'رفعت تقرير الحضور بدون الخاتمة المطلوبة وقائمة المراجع المطلوبة';
  const complete = incomplete + ' وبعدين أرسلت تقرير الحضور كامل مع الخاتمة والمراجع';
  const row = id => ({ ...db.prepare('SELECT candidate_id,task_id,revision FROM messages WHERE id=?').get(id) });
  const statuses = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const notices = [];
  api.answer = async (_id, notice) => notices.push(notice);
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, complete, 42, at + 60);
  assert.equal(row(2).candidate_id, null);
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);
  db.prepare('UPDATE messages SET candidate_id=1 WHERE id=2').run();
  await update({ callback_query: { id: 'stale-required-section', from: { id: 11 },
    data: `2:${row(2).revision}:confirm:1`, message: { chat, message_id: 1001 } } });
  assert.match(notices.at(-1), /ما انحفظ الربط/u);
  assert.equal(row(2).task_id, null);
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق/u);
  assert.deepEqual(statuses(), ['waiting', 'waiting', 'waiting']);

  for (const [index, reply] of [incomplete,
    incomplete + '، وبعدين أرسلت تقرير الحضور كامل مع الخاتمة',
    'رفعت تقرير الحضور بدون قائمة المراجع المطلوبة',
    'أرسلت تقرير الحضور بدون فقرة الخاتمة المطلوبة',
    complete,
  ].entries()) {
    const id = 5 + index;
    await forward(id, reply, 42, at + 240 + index * 60);
    assert.equal(row(id).candidate_id, 3, reply);
    assert.equal(row(id).task_id, null);
  }
  await press(1005, 'تأكيد الربط');
  assert.deepEqual(statuses(), ['waiting', 'following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 3);
  await press(1008, 'تأكيد الربط');
  assert.deepEqual(statuses(), ['waiting', 'done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders.sort(), [1000, 1003]);
  await forward(10, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 600);
  await forward(11, incomplete, 42, at + 660);
  assert.equal(row(11).candidate_id, null, 'two eligible titles require manual choice');
});

test('partial pages and their full resend only suggest the exact named report', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const { replyOutcome } = require('../src/replies');
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const shortage = 'رفعت تقرير الحضور كامل إلا صفحتين';
  const resend = shortage + ' وبعدين أرسلت تقرير الحضور كامل';
  const row = id => ({ ...db.prepare('SELECT candidate_id,task_id,revision FROM messages WHERE id=?').get(id) });
  const tasks = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const notices = [];
  api.answer = async (_id, notice) => notices.push(notice);
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, resend, 42, at + 60);
  assert.equal(row(2).candidate_id, null, 'do not fall back to the other report');
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);
  db.prepare('UPDATE messages SET candidate_id=1 WHERE id=2').run();
  await update({ callback_query: { id: 'stale-page-resend', from: { id: 11 },
    data: `2:${row(2).revision}:confirm:1`, message: { chat, message_id: 1001 } } });
  assert.match(notices.at(-1), /ما انحفظ الربط/u);
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق/u);
  assert.equal(row(2).task_id, null);
  assert.deepEqual(tasks(), ['waiting', 'waiting', 'waiting']);

  const replies = [
    [shortage, 'followup'],
    ['رفعت تقرير الحضور بس ناقص منه صفحتين', 'followup'],
    ['أرسلت صفحتين من تقرير الحضور', 'followup'],
    ['تقرير الحضور انرفع بس ناقص منه صفحتين', 'followup'],
    [shortage + ' وبعدين أرسلت تقرير المتابعة كامل', 'followup'],
    [resend, 'done'],
  ];
  for (const [index, [reply, outcome]] of replies.entries()) {
    const id = 5 + index;
    assert.equal(replyOutcome(reply), outcome, reply);
    await forward(id, reply, 42, at + 240 + index * 60);
    assert.equal(row(id).candidate_id, 3, reply);
    assert.equal(row(id).task_id, null);
  }
  await press(1006, 'تأكيد الربط');
  assert.deepEqual(tasks(), ['waiting', 'following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 3);
  await press(1009, 'تأكيد الربط');
  assert.deepEqual(tasks(), ['waiting', 'done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders.sort(), [1000, 1003]);
  await forward(11, 'رفعت التقرير بس ناقص منه صفحتين', 42, at + 600);
  assert.equal(row(11).candidate_id, 4, 'generic page counts keep the normal suggestion');
  await forward(12, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 660);
  await forward(13, shortage, 42, at + 720);
  assert.equal(row(13).candidate_id, null, 'identical eligible titles require manual choice');
});

test('a named report before an active verb stays in review until its required section or pages are resent', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome } = require('../src/replies');
  const missing = 'تقرير الحضور رفعته بدون الخاتمة المطلوبة';
  const pages = 'تقرير الحضور بعثته بس ناقص منه صفحتين';
  const full = missing + ' وبعدين أرسلت تقرير الحضور كامل مع الخاتمة';
  for (const text of [
    missing, pages, 'تقرير الحضور أرسلته بدون قائمة المراجع المطلوبة',
    'تقرير الحضور انرفع بدون الخاتمة المطلوبة',
    missing + '، وبعدين رح أرسل تقرير الحضور مع الخاتمة',
    missing + '، وبعدين أرسلت تقرير المتابعة كامل مع الخاتمة',
  ]) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'followup', text);
  }
  for (const text of [full, pages + ' وبعدين رفعته كامل']) {
    assert.equal(classify(text), 'reply', text);
    assert.equal(replyOutcome(text), 'done', text);
  }
  for (const text of [
    'تقرير الحضور رفعته بدون الخاتمة الاختيارية',
    'تقرير الحضور رفعته بدون الخاتمة المطلوبة بكرا',
    'تقرير الحضور رح أرفعه بدون الخاتمة المطلوبة',
    'تقرير الحضور رفعت العرض بدون الخاتمة المطلوبة',
    'السلام عليكم السلام عليكم ' + missing,
  ]) assert.equal(classify(text), 'unknown', text);
  assert.equal(classify('السلام عليكم، ' + missing), 'reply');
  assert.equal(replyOutcome('تقرير الحضور رفعته بدون الخاتمة الاختيارية'), 'followup');
  assert.equal(replyOutcome('تقرير الحضور رفعته بدون الخاتمة المطلوبة بكرا'), 'followup');
  assert.equal(replyOutcome(missing + '؟'), 'followup');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const row = id => ({ ...db.prepare('SELECT candidate_id,task_id,revision FROM messages WHERE id=?').get(id) });
  const states = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const notices = [];
  api.answer = async (_id, notice) => notices.push(notice);
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, full, 42, at + 60);
  assert.equal(row(2).candidate_id, null);
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);
  db.prepare('UPDATE messages SET candidate_id=1 WHERE id=2').run();
  await update({ callback_query: { id: 'stale-fronted-resend', from: { id: 11 },
    data: `2:${row(2).revision}:confirm:1`, message: { chat, message_id: 1001 } } });
  assert.match(notices.at(-1), /ما انحفظ الربط/u);
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق/u);
  assert.equal(row(2).task_id, null);

  for (const [index, reply] of [missing, pages, full].entries()) {
    await forward(5 + index, reply, 42, at + 240 + index * 60);
    assert.equal(row(5 + index).candidate_id, 3, reply);
    assert.equal(row(5 + index).task_id, null);
  }
  await press(1004, 'تأكيد الربط');
  await press(1005, 'تأكيد الربط');
  assert.deepEqual(states(), ['waiting', 'following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 3);
  await press(1006, 'تأكيد الربط');
  assert.deepEqual(states(), ['waiting', 'done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders.sort(), [1000, 1003]);

  await forward(8, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 420);
  await forward(9, missing, 42, at + 480);
  assert.equal(row(9).candidate_id, null, 'identical eligible titles require manual choice');
});

test('mandatory signature, seal and approval followups never name an unrelated task', async t => {
  const { replyOutcome } = require('../src/replies');
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const signature = 'رفعت تقرير الحضور بدون التوقيع المطلوب';
  const seal = 'رفعت تقرير الحضور بدون الختم المطلوب';
  const pair = 'رفعت تقرير الحضور بدون التوقيع والختم المطلوبين';
  const approval = 'رفعت تقرير الحضور بدون موافقة المشرف المطلوبة';
  const done = approval + ' وبعدين أرسلت تقرير الحضور المعتمد من المشرف';
  const row = id => ({ ...db.prepare('SELECT candidate_id,task_id,revision FROM messages WHERE id=?').get(id) });
  const status = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const notices = [];
  api.answer = async (_id, notice) => notices.push(notice);
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, done, 42, at + 60);
  assert.equal(row(2).candidate_id, null);
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);
  db.prepare('UPDATE messages SET candidate_id=1 WHERE id=2').run();
  await update({ callback_query: { id: 'stale-approved-report', from: { id: 11 },
    data: `2:${row(2).revision}:confirm:1`, message: { chat, message_id: 1001 } } });
  assert.match(notices.at(-1), /ما انحفظ الربط/u);
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق/u);
  assert.equal(row(2).task_id, null);

  const cases = [
    [signature, 'followup'], [seal, 'followup'], [pair, 'followup'], [approval, 'followup'],
    [pair + ' وبعدين أرسلت تقرير الحضور الموقّع', 'followup'],
    [signature + ' وبعدين أرسلت تقرير المتابعة الموقّع', 'followup'],
    [signature + ' وبعدين أرسلت تقرير الحضور الموقّع', 'done'],
    [seal + ' وبعدين أرسلت تقرير الحضور المختوم', 'done'],
    [pair + ' وبعدين أرسلت تقرير الحضور الموقّع والمختوم', 'done'],
    [done, 'done'],
  ];
  for (const [index, [reply, outcome]] of cases.entries()) {
    const id = 5 + index;
    assert.equal(replyOutcome(reply), outcome, reply);
    await forward(id, reply, 42, at + 240 + index * 60);
    assert.equal(row(id).candidate_id, 3, reply);
    assert.equal(row(id).task_id, null);
  }
  await press(1008, 'تأكيد الربط');
  assert.deepEqual(status(), ['waiting', 'following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 3);
  await press(1013, 'تأكيد الربط');
  assert.deepEqual(status(), ['waiting', 'done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders.sort(), [1000, 1003]);
  await forward(15, 'رفعت التقرير بدون التوقيع المطلوب', 42, at + 840);
  assert.equal(row(15).candidate_id, 4);
  assert.equal(replyOutcome('رفعت تقرير الحضور بدون توقيع اختياري'), 'done');
  await forward(16, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 900);
  await forward(17, pair, 42, at + 960);
  assert.equal(row(17).candidate_id, null, 'identical eligible titles require manual choice');
});

test('a report missing a required signature and conclusion must be resent with both', async t => {
  const { replyOutcome } = require('../src/replies');
  const missing = 'رفعت تقرير الحضور بدون التوقيع المطلوب والخاتمة المطلوبة';
  const reversed = 'رفعت تقرير الحضور بدون فقرة الخاتمة المطلوبة والتوقيع المطلوب';
  const dual = 'رفعت تقرير الحضور بدون التوقيع والخاتمة المطلوبين';
  const signatureOnly = missing + ' وبعدين أرسلت تقرير الحضور الموقّع';
  const conclusionOnly = reversed + '، وبعدين أرسلت تقرير الحضور كامل مع الخاتمة';
  const complete = missing + ' وبعدين أرسلت تقرير الحضور الموقّع مع الخاتمة';
  for (const text of [
    missing, reversed, dual, signatureOnly, conclusionOnly,
    missing + ' وبعدين أرسلت تقرير المتابعة الموقّع مع الخاتمة',
    missing + ' وبعدين رح أرسل تقرير الحضور الموقّع مع الخاتمة',
    complete + ' بس الخاتمة لسه ناقصة',
  ]) assert.equal(replyOutcome(text), 'followup', text);
  for (const text of [
    complete, reversed + ' ثم أرسلت تقرير الحضور كامل مع الخاتمة والتوقيع',
    dual + '، وبعدها أرسلت تقرير الحضور بالتوقيع المطلوب وفقرة الخاتمة المطلوبة',
    'رفعت تقرير الحضور بدون توقيع اختياري وخاتمة اختيارية',
    'رفعت تقرير الحضور بدون التوقيع المطلوب والخاتمة المطلوبة لتقرير المتابعة',
  ]) assert.equal(replyOutcome(text), 'done', text);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const row = id => ({ ...db.prepare('SELECT candidate_id,task_id FROM messages WHERE id=?').get(id) });
  const status = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  for (const [index, reply] of [signatureOnly, conclusionOnly, complete].entries()) {
    const id = 3 + index;
    await forward(id, reply, 42, at + 120 + index * 60);
    assert.deepEqual(row(id), { candidate_id: 1, task_id: null });
  }
  await press(1002, 'تأكيد الربط');
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(status(), ['following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 2);
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(status(), ['done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1001]);
});

test('a required mark and a required section both have to be restored in the same report', async t => {
  const { replyOutcome } = require('../src/replies');
  const marks = [['التوقيع', 'الموقّع'], ['الختم', 'المختوم']];
  const sections = [['الخاتمة', 'الخاتمة'], ['قائمة المراجع', 'المراجع']];
  for (const [mark, restored] of marks) for (const [section, plainSection] of sections) {
    const incomplete = `رفعت تقرير الحضور بدون ${mark} المطلوب و${section} المطلوبة`;
    const reverse = `رفعت تقرير الحضور بدون ${section} المطلوبة و${mark} المطلوب`;
    const dual = `رفعت تقرير الحضور بدون ${mark} و${section} المطلوبين`;
    const resend = incomplete + ' وبعدين أرسلت تقرير الحضور ';
    for (const text of [
      incomplete, reverse, dual, resend + restored, resend + 'كامل مع ' + plainSection,
      incomplete + ' وبعدين أرسلت تقرير المتابعة ' + restored + ' مع ' + plainSection,
      incomplete + ' وبعدين رح أرسل تقرير الحضور ' + restored + ' مع ' + plainSection,
    ]) assert.equal(replyOutcome(text), 'followup', text);
    for (const text of [
      resend + restored + ' مع ' + plainSection,
      reverse + ` ثم أرسلت تقرير الحضور كامل مع ${plainSection} و${mark}`,
      `رفعت تقرير الحضور بدون ${mark} الاختياري و${section} الاختيارية`,
      `رفعت تقرير الحضور بدون ${mark} المطلوب و${section} المطلوبة لتقرير المتابعة`,
    ]) assert.equal(replyOutcome(text), 'done', text);
  }

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const open = 'رفعت تقرير الحضور بدون الختم المطلوب وقائمة المراجع المطلوبة';
  const complete = open + ' وبعدين أرسلت تقرير الحضور المختوم مع المراجع';
  const taskStatus = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  for (const [index, reply] of [
    open,
    open + ' وبعدين أرسلت تقرير الحضور المختوم',
    open + ' وبعدين أرسلت تقرير الحضور كامل مع المراجع',
    complete,
  ].entries()) {
    const id = 3 + index;
    await forward(id, reply, 42, at + 120 + index * 60);
    const msg = db.prepare('SELECT candidate_id,task_id FROM messages WHERE id=?').get(id);
    assert.deepEqual({ ...msg }, { candidate_id: 1, task_id: null }, reply);
  }
  await press(1003, 'تأكيد الربط');
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(taskStatus(), ['following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 2);
  await press(1005, 'تأكيد الربط');
  assert.deepEqual(taskStatus(), ['done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1001]);
});

test('supervisor approval and a required mark must coexist in the confirmed resend', async t => {
  const { replyOutcome } = require('../src/replies');
  for (const [mark, marked] of [['التوقيع', 'الموقّع'], ['الختم', 'المختوم']]) {
    const absent = `رفعت تقرير الحضور بدون ${mark} المطلوب وموافقة المشرف المطلوبة`;
    const reverse = `رفعت تقرير الحضور بدون موافقة المشرف المطلوبة و${mark} المطلوب`;
    for (const reply of [
      absent, reverse,
      absent + ' وبعدين أرسلت تقرير الحضور ' + marked,
      reverse + ' وبعدين أرسلت تقرير الحضور المعتمد من المشرف',
      absent + ' وبعدين أرسلت تقرير المتابعة ' + marked + ' والمعتمد من المشرف',
      absent + ' وبعدين رح أرسل تقرير الحضور ' + marked + ' والمعتمد من المشرف',
      absent + ' وبعدين أرسلت تقرير الحضور ' + marked + ' والمعتمد من المدرّب',
    ]) assert.equal(replyOutcome(reply), 'followup', reply);
    for (const reply of [
      absent + ' وبعدين أرسلت تقرير الحضور ' + marked + ' والمعتمد من المشرف',
      reverse + ' ثم أرسلت تقرير الحضور المعتمد من المشرف و' + marked,
      absent + `، وبعدها أرسلت تقرير الحضور كامل مع ${mark} وموافقة المشرف`,
    ]) assert.equal(replyOutcome(reply), 'done', reply);
  }
  assert.equal(replyOutcome('رفعت تقرير الحضور بدون توقيع اختياري وموافقة استشارية'), 'done');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const absent = 'رفعت تقرير الحضور بدون التوقيع المطلوب وموافقة المشرف المطلوبة';
  const status = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  for (const [index, reply] of [
    absent + ' وبعدين أرسلت تقرير الحضور الموقّع',
    absent + ' وبعدين أرسلت تقرير الحضور المعتمد من المشرف',
    absent + ' وبعدين أرسلت تقرير الحضور الموقّع والمعتمد من المشرف',
  ].entries()) {
    const id = 3 + index;
    await forward(id, reply, 42, at + 120 + index * 60);
    assert.deepEqual({ ...db.prepare('SELECT candidate_id,task_id FROM messages WHERE id=?').get(id) },
      { candidate_id: 1, task_id: null });
  }
  await press(1002, 'تأكيد الربط');
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(status(), ['following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 2);
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(status(), ['done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1001]);
});

test('a report missing pages and a required signature needs a complete signed resend', async t => {
  const { replyOutcome } = require('../src/replies');
  const absent = 'رفعت تقرير الحضور كامل إلا صفحتين وبدون التوقيع المطلوب';
  const reverse = 'رفعت تقرير الحضور بدون التوقيع المطلوب وناقص منه صفحتين';
  const onlySigned = absent + ' وبعدين أرسلت تقرير الحضور الموقّع';
  const onlyPages = reverse + ' وبعدين أرسلت تقرير الحضور كامل';
  const full = absent + ' وبعدين أرسلت تقرير الحضور كامل مع التوقيع المطلوب';
  for (const reply of [
    absent, reverse, onlySigned, onlyPages,
    absent + '، وبعدين أرسلت تقرير الحضور الموقّع بالكامل',
    absent + ' وبعدين رفعته كامل',
    absent + ' وبعدين أرسلت تقرير المتابعة كامل مع التوقيع المطلوب',
    absent + ' وبعدين رح أرسل تقرير الحضور كامل وموقّع',
    full + ' بس بعد في صفحتين',
  ]) assert.equal(replyOutcome(reply), 'followup', reply);
  for (const reply of [
    full, reverse + ' ثم أرسلت تقرير الحضور كامل وموقّع',
    'رفعت التقرير بدون التوقيع المطلوب وناقص منه آخر صفحتين وبعدها أرسلت التقرير بالكامل بالتوقيع المطلوب',
    'رفعت تقرير الحضور كامل والتوقيع اختياري وصفحتين ناقصات من تقرير المتابعة',
  ]) assert.equal(replyOutcome(reply), 'done', reply);

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const status = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  for (const [index, reply] of [onlySigned, onlyPages, full].entries()) {
    const id = 3 + index;
    await forward(id, reply, 42, at + 120 + index * 60);
    assert.deepEqual({ ...db.prepare('SELECT candidate_id,task_id FROM messages WHERE id=?').get(id) },
      { candidate_id: 1, task_id: null }, reply);
  }
  await press(1002, 'تأكيد الربط');
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(status(), ['following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 2);
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(status(), ['done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1001]);
});

test('a full resend must restore pages and the required seal or supervisor approval', async t => {
  const { replyOutcome } = require('../src/replies');
  for (const [requirement, restored] of [
    ['الختم المطلوب', 'مختوم'], ['موافقة المشرف المطلوبة', 'معتمد من المشرف'],
  ]) {
    const absent = `رفعت تقرير الحضور كامل إلا صفحتين وبدون ${requirement}`;
    const reverse = `رفعت تقرير الحضور بدون ${requirement} وناقص منه صفحتين`;
    for (const reply of [
      absent, reverse,
      absent + ' وبعدين أرسلت تقرير الحضور ' + restored + ' بالكامل',
      reverse + ' وبعدين أرسلت تقرير الحضور كامل',
      absent + ' وبعدين أرسلت تقرير المتابعة كامل و' + restored,
      absent + ' وبعدين رح أرسل تقرير الحضور كامل و' + restored,
    ]) assert.equal(replyOutcome(reply), 'followup', reply);
    for (const reply of [
      absent + ' وبعدين أرسلت تقرير الحضور كامل و' + restored,
      reverse + '، وبعدها أرسلت تقرير الحضور كامل مع ' + requirement,
    ]) assert.equal(replyOutcome(reply), 'done', reply);
  }
  const approval = 'رفعت تقرير الحضور كامل إلا صفحتين وبدون موافقة المشرف المطلوبة';
  assert.equal(replyOutcome(approval + ' وبعدين أرسلت تقرير الحضور كامل ومعتمد من المدرّب'), 'followup');
  assert.equal(replyOutcome('رفعت تقرير الحضور كامل والختم اختياري والصفحتين من تقرير المتابعة'), 'done');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const status = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  for (const [index, reply] of [
    approval + ' وبعدين أرسلت تقرير الحضور المعتمد من المشرف',
    approval + ' وبعدين أرسلت تقرير الحضور كامل',
    approval + ' وبعدين أرسلت تقرير الحضور كامل ومعتمد من المشرف',
  ].entries()) {
    const id = 3 + index;
    await forward(id, reply, 42, at + 120 + index * 60);
    assert.deepEqual({ ...db.prepare('SELECT candidate_id,task_id FROM messages WHERE id=?').get(id) },
      { candidate_id: 1, task_id: null }, reply);
  }
  await press(1002, 'تأكيد الربط');
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(status(), ['following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 2);
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(status(), ['done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1001]);
});

test('a complete resend restores both the missing pages and the required report section', async t => {
  const { replyOutcome } = require('../src/replies');
  for (const [required, section] of [
    ['الخاتمة المطلوبة', 'الخاتمة'], ['قائمة المراجع المطلوبة', 'المراجع'],
  ]) {
    const absent = `رفعت تقرير الحضور كامل إلا صفحتين وبدون ${required}`;
    const reverse = `رفعت تقرير الحضور بدون ${required} وناقص منه صفحتين`;
    for (const reply of [
      absent, reverse,
      absent + ' وبعدين أرسلت تقرير الحضور مع ' + section,
      reverse + ' وبعدين أرسلت تقرير الحضور كامل',
      absent + ' وبعدين أرسلت تقرير المتابعة كامل مع ' + section,
      absent + ' وبعدين رح أرسل تقرير الحضور كامل مع ' + section,
    ]) assert.equal(replyOutcome(reply), 'followup', reply);
    for (const reply of [
      absent + ' وبعدين أرسلت تقرير الحضور كامل مع ' + section,
      reverse + '، وبعدها أرسلت تقرير الحضور كامل ومعه ' + required,
    ]) assert.equal(replyOutcome(reply), 'done', reply);
  }
  assert.equal(replyOutcome('رفعت تقرير الحضور كامل مع المراجع والصفحتين الناقصات من تقرير المتابعة'), 'done');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const absent = 'رفعت تقرير الحضور بدون قائمة المراجع المطلوبة وناقص منه صفحتين';
  const status = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  for (const [index, reply] of [
    absent + ' وبعدين أرسلت تقرير الحضور مع المراجع',
    absent + ' وبعدين أرسلت تقرير الحضور كامل',
    absent + ' وبعدين أرسلت تقرير الحضور كامل مع المراجع',
  ].entries()) {
    const id = 3 + index;
    await forward(id, reply, 42, at + 120 + index * 60);
    assert.deepEqual({ ...db.prepare('SELECT candidate_id,task_id FROM messages WHERE id=?').get(id) },
      { candidate_id: 1, task_id: null }, reply);
  }
  await press(1002, 'تأكيد الربط');
  await press(1003, 'تأكيد الربط');
  assert.deepEqual(status(), ['following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 2);
  await press(1004, 'تأكيد الربط');
  assert.deepEqual(status(), ['done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders, [1001]);
});

test('title-first requirements enter review without weakening completion or exact report matching', async t => {
  const { classify } = require('../src/assignments');
  const { replyOutcome } = require('../src/replies');
  const approval = 'تقرير الحضور رفعته بدون التوقيع المطلوب وموافقة المشرف المطلوبة';
  const pageSection = 'تقرير الحضور رفعته كامل إلا صفحتين وبدون الخاتمة المطلوبة';
  const partial = approval + ' وبعدين أرسلت تقرير الحضور الموقّع';
  const complete = approval + ' وبعدين أرسلت تقرير الحضور الموقّع والمعتمد من المشرف';
  for (const reply of [
    'تقرير الحضور رفعته بدون التوقيع المطلوب',
    'تقرير الحضور أرسلته بدون الختم المطلوب',
    'تقرير الحضور بعثته بدون موافقة المشرف المطلوبة',
    approval, pageSection, partial,
    approval + ' وبعدين أرسلت تقرير المتابعة الموقّع والمعتمد من المشرف',
    approval + ' وبعدين رح أرسل تقرير الحضور الموقّع والمعتمد من المشرف',
  ]) {
    assert.equal(classify(reply), 'reply', reply);
    assert.equal(replyOutcome(reply), 'followup', reply);
  }
  for (const reply of [complete, pageSection + ' وبعدين أرسلت تقرير الحضور كامل مع الخاتمة']) {
    assert.equal(classify(reply), 'reply', reply);
    assert.equal(replyOutcome(reply), 'done', reply);
  }
  for (const reply of [
    'تقرير الحضور رفعته بدون الختم الاختياري',
    'تقرير الحضور رفعته بدون الختم المطلوب بكرا',
    'تقرير الحضور رفعت العرض بدون الختم المطلوب',
  ]) assert.equal(classify(reply), 'unknown', reply);
  assert.equal(replyOutcome(approval + '؟'), 'followup');
  assert.equal(replyOutcome('تقرير الحضور ما رفعته بدون الختم المطلوب'), 'followup');

  const now = new Date('2027-01-01T10:00:00Z');
  const { db, forward, press, update, chat, api } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const row = id => ({ ...db.prepare('SELECT candidate_id,task_id,revision FROM messages WHERE id=?').get(id) });
  const status = () => db.prepare('SELECT status FROM tasks ORDER BY id').all().map(task => task.status);
  const notices = [];
  api.answer = async (_id, notice) => notices.push(notice);
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, complete, 42, at + 60);
  assert.equal(row(2).candidate_id, null);
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await forward(4, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 180);
  db.prepare('UPDATE messages SET candidate_id=1 WHERE id=2').run();
  await update({ callback_query: { id: 'stale-fronted-approved', from: { id: 11 },
    data: `2:${row(2).revision}:confirm:1`, message: { chat, message_id: 1001 } } });
  assert.match(notices.at(-1), /ما انحفظ الربط/u);
  assert.equal(row(2).task_id, null);
  for (const [index, reply] of [pageSection, partial, complete].entries()) {
    const id = 5 + index;
    await forward(id, reply, 42, at + 240 + index * 60);
    assert.equal(row(id).candidate_id, 3, reply);
    assert.equal(row(id).task_id, null);
  }
  await press(1005, 'تأكيد الربط');
  assert.deepEqual(status(), ['waiting', 'following', 'waiting']);
  assert.equal(dueReminderCount(db, new Date(due)), 3);
  await press(1006, 'تأكيد الربط');
  assert.deepEqual(status(), ['waiting', 'done', 'waiting']);
  const reminders = [];
  await sendReminders(db, new Date(due), async (_text, replyTo) => reminders.push(replyTo));
  assert.deepEqual(reminders.sort(), [1000, 1003]);
  await forward(8, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 420);
  await forward(9, approval, 42, at + 480);
  assert.equal(row(9).candidate_id, null);
});

test('old untyped report replies show a manual intake hint without changing their record', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  api.send = async () => {};
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const absent = 'تقرير الحضور رفعته بدون الختم المطلوب';
  const full = absent + ' وبعدين أرسلت تقرير الحضور المختوم';
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at);
  await forward(2, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at + 60);
  await forward(3, 'نص تجريبي في الفرز', 42, at + 120);
  await forward(4, 'تقرير الحضور رفعته بدون الختم الاختياري', 42, at + 180);
  await forward(5, 'نص تجريبي محفوظ دون مدرب', 988, at + 240);
  db.prepare('UPDATE messages SET original_text=? WHERE id=3').run(absent);
  db.prepare('UPDATE messages SET original_text=? WHERE id=5').run(full);
  const rows = () => db.prepare('SELECT id,type,review,outcome,task_id,candidate_id,trainer_id,draft FROM messages ORDER BY id').all();
  const tasks = () => db.prepare('SELECT id,status,due_at,last_reminder_for FROM tasks ORDER BY id').all();
  const generation = () => db.prepare("SELECT value FROM settings WHERE key='export_pending'").get()?.value;
  const snapshot = () => ({ rows: rows(), tasks: tasks(), generation: generation() });
  const before = snapshot();
  const open = (message_id, target) => update({ message: { message_id, chat, from: { id: 11 }, text: `/intake ${target}` } });
  await open(50, 3);
  await open(51, 4);
  await open(52, 5);
  assert.match(cards.get(1002).text, /رسالة #3 · غير محدد[\s\S]+النوع المقترح: ردّ · متابعة/u);
  assert.match(cards.get(1002).text, /اختر «رد» ثم راجع التكليف وأكّد الربط بشكل منفصل/u);
  assert.doesNotMatch(cards.get(1003).text, /النوع المقترح/u);
  assert.match(cards.get(1004).text, /النوع المقترح: ردّ · تسليم[\s\S]+حدّد المدرّب أولًا/u);
  assert.deepEqual(snapshot(), before);

  await press(1002, 'رد');
  assert.deepEqual(tasks(), before.tasks);
  assert.deepEqual({ ...rows().find(row => row.id === 3) },
    { id: 3, type: 'reply', review: 'pending', outcome: 'followup', task_id: null, candidate_id: 1, trainer_id: 'a', draft: null });
  assert.doesNotMatch(cards.get(1002).text, /النوع المقترح/u);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(tasks().map(task => [task.status, task.due_at, task.last_reminder_for]),
    [['following', due, null], ['waiting', due, null]]);
  assert.equal(dueReminderCount(db, new Date(due)), 2);
});

test('a pending named report explains why its card and review row have no proposal', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, update, chat, api } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const missing = 'تقرير الحضور رفعته بدون الختم المطلوب';
  api.send = async () => {};
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, missing, 42, at + 60);
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق لاسم التقرير/u);
  assert.ok(!cards.get(1001).reply_markup.inline_keyboard.flat().some(b => b.text === 'تأكيد الربط'));

  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 120);
  await update({ message: { message_id: 60, chat, from: { id: 11 }, text: '/review ٢' } });
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق لاسم التقرير/u, 'the exact title postdates this reply');
  await forward(4, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 180);
  await forward(5, missing, 42, at + 240);
  assert.match(cards.get(1004).text, /أكثر من تكليف يطابق العمل المسلَّم/u);
  assert.ok(!cards.get(1004).reply_markup.inline_keyboard.flat().some(b => b.text === 'تأكيد الربط'));

  await forward(6, 'رفعت التقرير إلا صفحتين', 43, at + 300);
  assert.match(cards.get(1005).text, /لا يوجد تكليف محدد للربط/u);
  const saved = () => db.prepare('SELECT id,candidate_id,task_id,outcome,review FROM messages ORDER BY id').all();
  const before = saved();
  const report = async (text, message_id) => {
    const message = { text, message_id, chat, from: { id: 11 } };
    let received;
    await sendOpenTasks(db, now, message, parsePendingRequest(message), async text => { received = text; });
    return received;
  };
  const general = await report('/pending مراجعة متابعة', 61);
  assert.match(general, /رسالة #2.+لا يوجد تكليف مطابق/u);
  assert.match(general, /رسالة #5.+أكثر من تكليف مطابق/u);
  assert.match(general, /رسالة #6.+يحتاج اختيار تكليف/u);
  assert.doesNotMatch(general, /الختم المطلوب|إلا صفحتين/u);
  const scoped = await report('/pending مراجعة متابعة id a', 62);
  assert.match(scoped, /رسالة #2.+لا يوجد تكليف مطابق/u);
  assert.match(scoped, /رسالة #5.+أكثر من تكليف مطابق/u);
  assert.doesNotMatch(scoped, /رسالة #6/u);
  assert.deepEqual(saved(), before);
  assert.equal(dueReminderCount(db, new Date(due)), 3);
});

test('a late-forwarded exact request is shown as a choice without writing a proposal', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const reply = 'تقرير الحضور رفعته بدون الختم المطلوب';
  api.send = async () => {};
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, reply, 42, at + 60);
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 43, at + 30);
  await forward(4, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 90);
  const open = message_id => update({ message: { message_id, chat, from: { id: 11 }, text: '/review ٢' } });
  await open(50);
  assert.match(cards.get(1001).text, /لا يوجد تكليف مطابق/u);
  assert.doesNotMatch(cards.get(1001).text, /التكليف #(?:3|4)/u);

  // This forward arrived later, but its request was originally sent first.
  await forward(5, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 15);
  const row = () => ({ ...db.prepare('SELECT candidate_id,task_id,review,outcome FROM messages WHERE id=2').get() });
  const tasks = () => db.prepare('SELECT id,status,due_at,last_reminder_for FROM tasks ORDER BY id').all();
  const states = tasks(), original = row();
  assert.deepEqual(original, { candidate_id: null, task_id: null, review: 'pending', outcome: 'followup' });
  await open(51);
  assert.match(cards.get(1001).text, /التكليف المطابق الآن #5/);
  assert.ok(!cards.get(1001).reply_markup.inline_keyboard.flat().some(button => button.text === 'تأكيد الربط'));
  assert.deepEqual(row(), original);
  const listMessage = { message_id: 52, chat, text: '/pending مراجعة متابعة id a' };
  let list;
  await sendOpenTasks(db, now, listMessage, parsePendingRequest(listMessage), async text => { list = text; });
  assert.match(list, /رسالة #2.+التكليف المطابق الآن #5/u);
  assert.doesNotMatch(list, /الختم المطلوب|تقرير الحضور|تكليف #(?:3|4)/u);
  assert.deepEqual(tasks(), states);

  await press(1001, 'اختيار تكليف');
  await press(1001, '#5 ');
  assert.deepEqual(row(), original);
  await press(1001, 'تأكيد الربط والتعديل');
  assert.deepEqual(row(), { candidate_id: 5, task_id: 5, review: 'confirmed', outcome: 'followup' });
  const afterwards = tasks();
  assert.deepEqual(afterwards.filter(row => row.id !== 5), states.filter(row => row.id !== 5));
  assert.equal(afterwards.find(row => row.id === 5).status, 'following');
  assert.equal(dueReminderCount(db, new Date(due)), 4);
});

test('a named reply without a proposal explains when original dates cannot establish order', async t => {
  const now = new Date('2027-01-01T10:00:00Z');
  const { db, cards, forward, update, chat, api } = fixture(t, now);
  const at = now.getTime() / 1000, due = '2027-01-02T15:00:00.000Z';
  const message = 'تقرير الحضور رفعته بدون الختم المطلوب';
  const invalid = '2027-02-31T10:00:00Z';
  api.send = async () => {};
  await forward(1, 'أرسل تقرير المتابعة بكرا الساعة ١٧', 42, at);
  await forward(2, message, 42, at + 120);
  await forward(3, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 60);
  const row = id => ({ ...db.prepare('SELECT original_at,candidate_id,task_id,review FROM messages WHERE id=?').get(id) });
  const storedTasks = () => db.prepare('SELECT status,due_at,last_reminder_for FROM tasks ORDER BY id').all();
  const beforeTasks = storedTasks(), times = [row(2).original_at, row(3).original_at];
  const open = message_id => update({ message: { message_id, chat, from: { id: 11 }, text: '/review ٢' } });
  const list = async message_id => {
    const message = { message_id, chat, text: '/pending مراجعة متابعة id a' };
    let body;
    await sendOpenTasks(db, now, message, parsePendingRequest(message), async text => { body = text; });
    return body;
  };
  const replaceDate = db.prepare('UPDATE messages SET original_at=? WHERE id=?');
  for (const [index, [id, broken]] of [[2, invalid], [3, null], [3, invalid], [2, null]].entries()) {
    replaceDate.run(broken, id);
    const before = [row(2), row(3)];
    await open(60 + 2 * index);
    const card = cards.get(1001);
    assert.match(card.text, /تعذّر التحقّق من ترتيب الطلب والردّ/u);
    assert.doesNotMatch(card.text, /التكليف المطابق الآن|#3|2027-02-31/u);
    assert.ok(!card.reply_markup.inline_keyboard.flat().some(b => b.text === 'تأكيد الربط'));
    const report = await list(61 + 2 * index);
    assert.match(report, /رسالة #2.+ترتيب الطلب والردّ غير مؤكّد/u);
    assert.doesNotMatch(report, /الختم المطلوب|تقرير الحضور|#3|2027-02-31/u);
    assert.deepEqual([row(2), row(3)], before);
    replaceDate.run(times[id - 2], id);
  }
  await open(72);
  assert.match(cards.get(1001).text, /التكليف المطابق الآن #3/u);
  await forward(4, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, at + 180);
  await open(73);
  assert.match(cards.get(1001).text, /التكليف المطابق الآن #3/u, 'a known later match does not hide a verified earlier one');
  assert.deepEqual(storedTasks().slice(0, 2), beforeTasks);
  assert.equal(row(2).candidate_id, null);
  assert.equal(row(2).task_id, null);
  assert.equal(dueReminderCount(db, new Date(due)), 3);
});

test('a restored link leaves a task and reminder open until an explicit resend is confirmed', async t => {
  const now = new Date('2026-12-15T14:01:00Z');
  const { db, cards, forward, press } = fixture(t, now);
  const task = () => ({ ...db.prepare('SELECT status,due_at,last_reply_id FROM tasks WHERE id=1').get() });
  await forward(1, 'ارفع التقرير يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  const deadline = task().due_at;
  await forward(2, 'الرابط اللي بعثته صار شغال', 42);
  assert.match(cards.get(1001).text, /بانتظار التأكيد/u);
  assert.equal(task().status, 'waiting');
  await press(1001, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'following', due_at: deadline, last_reply_id: 2 });
  assert.doesNotMatch(cards.get(1001).text, /بلاغ لا يعيد فتح التكليف/u);
  assert.equal(dueReminderCount(db, now), 1);
  await forward(3, 'أعدت إرسال التقرير', 42);
  assert.equal(dueReminderCount(db, now), 1);
  await press(1002, 'تأكيد الربط');
  assert.deepEqual(task(), { status: 'done', due_at: deadline, last_reply_id: 3 });
  assert.equal(dueReminderCount(db, now), 0);
});

test('a colloquial inaccessible-link report warns before confirmation without reopening a completed task', async t => {
  const now = new Date('2026-12-15T14:01:00Z');
  const { db, cards, forward, press } = fixture(t, now);
  await forward(1, 'ارفع التقرير يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42);
  await forward(2, 'رفعت التقرير', 42);
  await press(1001, 'تأكيد الربط');
  const task = () => db.prepare('SELECT status,due_at,last_reminder_for FROM tasks WHERE id=1').get();
  const before = task();
  await forward(3, 'الرابط اللي بعثته ما بيفتح', 42);
  assert.match(cards.get(1002).text, /إذا أكّدت الربط، لن يُفتح التكليف من جديد/u);
  await press(1002, 'تأكيد الربط');
  assert.match(cards.get(1002).text, /هذا البلاغ لا يعيد فتح التكليف/u);
  assert.deepEqual(task(), before);
  assert.equal(dueReminderCount(db, now), 0);
});

test('a last-day-of-month assignment waits for the coordinator to enter the hour before reminding', async t => {
  const now = new Date('2028-02-28T21:30:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور آخر يوم من هذا الشهر', 42, now.getTime() / 1000);
  const saved = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(saved().due_at, null);
  assert.equal(JSON.parse(saved().due_draft).day, '2028-02-29');
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2028-02-29T06:00:00Z');
  assert.deepEqual(sent, []);

  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٨:٣٠',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(saved().due_at, '2028-02-29T16:30:00.000Z');
  assert.match(cards.get(1000).text, /2028-02-29 18:30/u);
  await tick('2028-02-29T16:29:59Z');
  assert.deepEqual(sent, []);
  await tick('2028-02-29T16:30:00Z');
  await tick('2028-02-29T16:31:00Z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1000);
});

test('a first-day-next-month task uses the December source date even when forwarded in January', async t => {
  const now = new Date('2027-01-01T07:00:00Z');
  const { db, cards, update, chat } = fixture(t, now);
  await update({ message: { chat, from: { id: 11 }, message_id: 1, date: now.getTime() / 1000,
    text: 'أرسل تقرير الحضور أول يوم من الشهر القادم الساعة ١٨:٠٠',
    forward_origin: { type: 'user', sender_user: { id: 42 }, date: Date.parse('2026-12-31T21:59:00Z') / 1000 },
  } });
  const task = db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task.due_at, '2027-01-01T16:00:00.000Z');
  assert.equal(task.due_draft, null);
  assert.match(cards.get(1000).text, /2027-01-01 18:00/u);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-01-01T15:59:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-01T16:00:00Z');
  await tick('2027-01-01T16:01:00Z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1000);
});

test('a Gregorian New Year deadline stays on the source year across forwarding, restart and replay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-year-boundary-'));
  const filename = join(dir, 'tracker.sqlite');
  let db = openDb(filename);
  t.after(() => { db?.close(); rmSync(dir, { recursive: true, force: true }); });
  loadTrainers(db, [{ id: 'a', name: 'أحمد', telegram_id: 42 }]);
  const reopen = () => { db.close(); db = undefined; db = openDb(filename); };
  const now = new Date('2027-01-01T07:00:00Z');
  const chat = { type: 'private', id: 11 }, config = { chatId: '11', coordinatorId: '11' };
  const cards = [], reminders = [];
  const api = { async card(id, card) { cards.push({ id, card }); return id ?? 1000; } };
  const request = { message: { chat, from: { id: 11 }, message_id: 1, date: now.getTime() / 1000,
    text: 'أرسل تقرير الحضور أول يوم من السنة الميلادية القادمة',
    forward_origin: { type: 'user', sender_user: { id: 42 }, date: Date.parse('2026-12-31T21:50:00Z') / 1000 },
  } };
  const reply = { message: { chat, from: { id: 11 }, message_id: 2, date: now.getTime() / 1000 + 30,
    text: '١٧:٣٠', reply_to_message: { message_id: 1000 },
  } };
  const update = message => handleUpdate(db, message, config, api, now);
  const tick = instant => sendReminders(db, new Date(instant), async (text, replyTo) => reminders.push({ text, replyTo }));
  const task = () => db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get();
  const due = '2027-01-01T15:30:00.000Z';

  await update(request);
  const draft = task();
  assert.equal(draft.due_at, null);
  assert.equal(JSON.parse(draft.due_draft).day, '2027-01-01');
  assert.equal(JSON.parse(draft.due_draft).hour, null);
  assert.match(cards[0].card.text, /وقت دقيق/u);
  reopen();
  await update(request);
  assert.deepEqual(task(), draft);
  assert.equal(cards.length, 1);
  await tick('2027-01-01T07:01:00Z');
  assert.deepEqual(reminders, []);

  await update(reply);
  assert.equal(task().due_at, due);
  assert.equal(task().due_draft, null);
  assert.equal(cards.at(-1).id, 1000);
  assert.match(cards.at(-1).card.text, /2027-01-01 17:30/u);
  await tick('2027-01-01T15:29:59Z');
  assert.deepEqual(reminders, []);
  await tick(due);
  assert.equal(task().last_reminder_for, due);
  reopen();
  await update(reply);
  await tick('2027-01-01T15:31:00Z');
  assert.equal(cards.length, 2);
  assert.deepEqual(reminders.map(reminder => reminder.replyTo), [1000]);
  assert.match(reminders[0].text, /17:30 بتوقيت القدس/u);
});

test('an unsupported ordinal day does not create a reminder until the coordinator supplies the date', async t => {
  const now = new Date('2026-12-29T08:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور في اليوم الخامس من الشهر القادم الساعة ١٨:٣٠', 42, now.getTime() / 1000);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, null);
  assert.match(cards.get(1000).text, /في أي يوم يحين الموعد/u);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2026-12-29T16:30:00Z');
  assert.deepEqual(sent, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, date: now.getTime() / 1000 + 300,
    text: '٢٠٢٧-٠١-٠٥', reply_to_message: { message_id: 1000 } } });
  assert.equal(task().due_at, '2027-01-05T16:30:00.000Z');
  assert.match(cards.get(1000).text, /2027-01-05 18:30/u);
  await tick('2027-01-05T16:29:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-05T16:30:00Z');
  await tick('2027-01-05T16:31:00Z');
  assert.deepEqual(sent.map(reminder => reminder.replyTo), [1000]);
});

test('choosing from a comma-separated date list keeps its shared hour and starts one reminder', async t => {
  const now = new Date('2026-12-31T14:00:00Z');
  const { db, cards, forward, press } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور اليوم ٢، ٣ أو ٤ من الشهر القادم الساعة ١٨:٣٠', 42, now.getTime() / 1000);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.deepEqual(JSON.parse(task().due_draft).calendarChoices, ['2027-01-02', '2027-01-03', '2027-01-04']);
  assert.match(cards.get(1000).text, /الوقت المكتوب: 18:30 بتوقيت القدس/u);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2026-12-31T16:30:00Z');
  await tick('2027-01-02T16:30:00Z');
  assert.deepEqual(sent, []);
  await press(1000, '2027-01-03');
  assert.equal(task().due_at, '2027-01-03T16:30:00.000Z');
  assert.equal(task().due_draft, null);
  assert.match(cards.get(1000).text, /2027-01-03 18:30/u);
  await tick('2027-01-03T16:29:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-03T16:30:00Z');
  await tick('2027-01-03T16:31:00Z');
  assert.deepEqual(sent.map(reminder => reminder.replyTo), [1000]);
});

test('a shared morning hour still requires the coordinator to choose its occurrence if repeated', async t => {
  const now = new Date('2025-10-24T08:00:00Z');
  const { db, cards, forward, press } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور اليوم ٢٦ أو ٢٧ من هذا الشهر الساعة ١:٣٠ صباحًا', 42, now.getTime() / 1000);
  assert.match(cards.get(1000).text, /الوقت المكتوب: 01:30 بتوقيت القدس/u);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  await press(1000, '2025-10-26');
  assert.equal(task().due_at, null);
  assert.match(cards.get(1000).text, /اختر التوقيت المقصود/u);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2025-10-25T22:30:00Z');
  assert.deepEqual(sent, []);
  await press(1000, '(الثانية)');
  assert.equal(task().due_at, '2025-10-25T23:30:00.000Z');
  assert.match(cards.get(1000).text, /01:30 \(الثانية\)/u);
  await tick('2025-10-25T23:29:59Z');
  assert.deepEqual(sent, []);
  await tick('2025-10-25T23:30:00Z');
  await tick('2025-10-25T23:31:00Z');
  assert.deepEqual(sent.map(reminder => reminder.replyTo), [1000]);
});

test('a date with a spelled Gregorian month saves and reminds on the stated Jerusalem day', async t => {
  const now = new Date('2026-12-29T08:00:00Z');
  const { db, cards, forward } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور يوم ١ كانون الثاني ٢٠٢٧ الساعة ١٧:٠٠', 42, now.getTime() / 1000);
  const task = db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task.due_at, '2027-01-01T15:00:00.000Z');
  assert.equal(task.due_draft, null);
  assert.match(cards.get(1000).text, /2027-01-01 17:00/u);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-01-01T14:59:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-01T15:00:00Z');
  await tick('2027-01-01T15:01:00Z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1000);
});

test('a named Gregorian date reply replaces an existing deadline only after a new day and time are set', async t => {
  const now = new Date('2026-12-29T08:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور بكرا الساعة ١٧', 42, now.getTime() / 1000);
  await press(1000, 'تعديل الموعد');
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  const original = task().due_at;
  const reply = (message_id, text, id = 11) => update({ message: { chat, from: { id }, message_id, text,
    reply_to_message: { message_id: 1000 } } });

  await reply(2, '١ كانون الثاني ٢٠٢٧ ١٨:٠٠', 12);
  await reply(3, '٣١ شباط ٢٠٢٧ ١٨:٠٠');
  assert.equal(task().due_at, original);
  await reply(4, '١ كانون الثاني ٢٠٢٧');
  assert.equal(JSON.parse(task().due_draft).day, '2027-01-01');
  assert.equal(task().due_at, original);
  const notices = [];
  api.send = async (text, id) => notices.push({ text, id });
  const before = task();
  await reply(5, '١ كانون الثاني ٢٠٢٧ ١٨:٠٠ بتوقيت القاهرة');
  await reply(5, '١ كانون الثاني ٢٠٢٧ ١٨:٠٠ بتوقيت القاهرة');
  await reply(7, 'الاجتماع الساعة ١٨:٠٠ بتوقيت القاهرة');
  await reply(8, '٣١ شباط ٢٠٢٧ ١٨:٠٠ بتوقيت القاهرة');
  await reply(9, '١٩:٠٠ بتوقيت القاهرة', 12);
  assert.deepEqual(notices.map(({ id }) => id), [5]);
  assert.match(notices[0].text, /ما انحفظ الموعد[^\n]+بتوقيت القدس/u);
  assert.doesNotMatch(notices[0].text, /القاهرة|١٨:٠٠|٢٠٢٧/u);
  await reply(10, '١٨:٠٠+02:00');
  await reply(10, '١٨:٠٠+02:00');
  assert.deepEqual(notices.map(({ id }) => id), [5, 10]);
  assert.deepEqual(task(), before);
  await reply(6, '١ كانون الثاني ٢٠٢٧ الساعة ١٨:٠٠ بتوقيت القدس');
  assert.equal(task().due_at, '2027-01-01T16:00:00.000Z');
  assert.equal(task().due_draft, null);
  assert.match(cards.get(1000).text, /2027-01-01 18:00/u);

  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick(original);
  await tick('2027-01-01T15:59:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-01T16:00:00Z');
  await tick('2027-01-01T16:01:00Z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1000);
});

test('a conflicting weekday cannot trigger a reminder before the coordinator resolves it', async t => {
  const now = new Date('2026-12-29T08:00:00Z');
  const { db, cards, forward, press, update, chat } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور الثلاثاء (١ كانون الثاني ٢٠٢٧) الساعة ١٧:٠٠', 42, now.getTime() / 1000);
  const saved = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(saved().due_at, null);
  assert.equal(JSON.parse(saved().due_draft).day, null);
  assert.match(cards.get(1000).text, /اسم يوم الأسبوع لا يطابق التاريخ المكتوب/u);
  await press(1000, 'الأسبوع التالي');
  assert.match(cards.get(1000).text, /اسم يوم الأسبوع لا يطابق التاريخ المكتوب/u);

  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2026-12-29T15:00:00Z');
  await tick('2027-01-01T15:00:00Z');
  assert.deepEqual(sent, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '٢ كانون الثاني ٢٠٢٧ ١٨:٠٠',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(saved().due_at, '2027-01-02T16:00:00.000Z');
  assert.equal(saved().due_draft, null);
  assert.doesNotMatch(cards.get(1000).text, /اسم يوم الأسبوع لا يطابق التاريخ المكتوب/u);
  await tick('2027-01-02T15:59:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-02T16:00:00Z');
  await tick('2027-01-02T16:01:00Z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1000);
});

test('a forwarded date without its year cannot schedule a reminder for the next Friday', async t => {
  const now = new Date('2027-01-03T08:00:00Z');
  const { db, cards, forward, press, update, chat } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور الجمعة ١/١ الساعة ١٧:٠٠', 42, now.getTime() / 1000);
  const saved = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(saved().due_at, null);
  assert.equal(JSON.parse(saved().due_draft).day, null);
  assert.match(cards.get(1000).text, /السنة غير واضحة في التاريخ المكتوب/u);
  await press(1000, 'الأسبوع التالي');
  assert.match(cards.get(1000).text, /السنة غير واضحة في التاريخ المكتوب/u);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-01-08T15:00:00Z');
  assert.deepEqual(sent, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٥ كانون الثاني ٢٠٢٧ ١٧:٠٠',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(saved().due_at, '2027-01-15T15:00:00.000Z');
  assert.equal(saved().due_draft, null);
  assert.doesNotMatch(cards.get(1000).text, /السنة غير واضحة في التاريخ المكتوب/u);
  await tick('2027-01-15T14:59:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-15T15:00:00Z');
  await tick('2027-01-15T15:01:00Z');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 1000);
});

for (const [label, text, selectedText = '١٦:٣٠'] of [
  ['work shift', 'أرسل التقرير بكرا بعد الدوام'],
  ['before-iftar', 'أرسل التقرير الخميس قبل الإفطار'],
  ['approximate morning', 'أرسل التقرير بكرا الصبح'],
  ['colloquial noon', 'أرسل التقرير بكرا عالظهر', 'الساعة ٤:٣٠ مساءً'],
  ['Jerusalem-labeled time', 'أرسل التقرير بكرا عالظهر', '١٦:٣٠ بتوقيت القدس'],
  ['time range', 'أرسل التقرير الخميس بين ١٦:٠٠ و١٧:٠٠'],
  ['compact time range', 'أرسل التقرير الخميس ١٦:٠٠ إلى ١٧:٠٠'],
  ['evening range', 'أرسل التقرير الخميس من الساعة ٤ مساءً إلى الساعة ٥ مساءً'],
  ['fractional time range', 'أرسل التقرير الخميس بين الساعة ١٧ إلا ثلث والساعة ١٨'],
]) {
  test(`a ${label} deadline sends one reminder on the original card at the selected time`, async t => {
    const now = new Date('2026-12-16T10:00:00Z');
    const { db, cards, forward, update, chat } = fixture(t, now);
    const date = now.getTime() / 1000;
    const task = () => db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get();
    const reminders = [];
    const tick = instant => sendReminders(db, new Date(instant), async (text, replyTo) => reminders.push({ text, replyTo }));
    await forward(1, text, 42, date);
    assert.equal(task().due_at, null);
    assert.equal(JSON.parse(task().due_draft).day, '2026-12-17');
    assert.match(cards.get(1000).text, /وقت دقيق/u);
    if (label === 'compact time range') {
      assert.match(cards.get(1000).text, /اليوم المختار \(لم يُحفظ\): 2026-12-17 بتوقيت القدس/u);
      assert.match(cards.get(1000).text, /المذكور نطاق ساعات/u);
    }
    assert.equal(dueReminderCount(db, new Date('2026-12-17T21:59:00Z')), 0, 'a draft is not a 23:59 deadline');
    await tick('2026-12-17T14:00:00Z');
    assert.deepEqual(reminders, []);

    const choice = { message: { chat, from: { id: 11 }, message_id: 2, date: date + 60,
      reply_to_message: { message_id: 1000 }, text: selectedText } };
    const selected = '2026-12-17T14:30:00.000Z';
    await update(choice);
    await forward(1, text, 42, date);
    assert.deepEqual({ ...task() }, { due_at: selected, due_draft: null, last_reminder_for: null });
    assert.match(cards.get(1000).text, /^الموعد: 2026-12-17 16:30$/mu);
    await tick('2026-12-17T14:29:59Z');
    assert.deepEqual(reminders, []);
    await tick(selected);
    await update(choice);
    await tick(selected);
    await tick('2026-12-17T21:59:00Z');
    assert.deepEqual(reminders.map(reminder => reminder.replyTo), [1000]);
    assert.match(reminders[0].text, /الموعد: 2026-12-17 16:30 بتوقيت القدس/u);
    assert.deepEqual({ ...task() }, { due_at: selected, due_draft: null, last_reminder_for: selected });
  });
}

test('a colloquial third-hour reply schedules one reminder at the corrected minute', async t => {
  const now = new Date('2026-12-16T10:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  const due = '2026-12-17T14:40:00.000Z';
  await forward(1, 'أرسل التقرير بكرا المسا', 42, now.getTime() / 1000);
  const reply = { message: { chat, from: { id: 11 }, message_id: 2, text: 'الساعة ٥ إلا تلت مساءً',
    reply_to_message: { message_id: 1000 } } };
  await update(reply);
  assert.match(cards.get(1000).text, /^الموعد: 2026-12-17 16:40$/mu);
  const sent = [];
  const tick = date => sendReminders(db, new Date(date), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2026-12-17T14:39:59Z');
  assert.equal(sent.length, 0);
  await tick(due);
  await update(reply);
  await tick('2026-12-17T15:00:00Z');
  assert.deepEqual(sent.map(item => item.replyTo), [1000]);
  assert.match(sent[0].text, /الموعد: 2026-12-17 16:40 بتوقيت القدس/u);
  assert.equal(db.prepare('SELECT last_reminder_for FROM tasks WHERE id=1').get().last_reminder_for, due);
});

for (const kind of ['document', 'voice', 'audio']) test(
  'forwarded ' + kind + ' without a caption stays in intake and never infers delivery from the filename', async t => {
  const { db, cards, forward, press, update, chat, api } = fixture(t);
  await forward(1, 'أرسل تقرير الحضور بتاريخ 2025-01-10 الساعة ١٦', 42);
  const base = { chat, from: { id: 11 }, date: 1736334000,
    [kind]: { file_id: 'synthetic-file-id',
      ...(kind === 'voice' ? { duration: 17 } : { file_name: 'تم إرسال التقرير.' + (kind === 'audio' ? 'ogg' : 'pdf') }) },
    forward_origin: { type: 'user', sender_user: { id: 42 }, date: 1736157600 } };
  const message = { ...base, message_id: 2 };
  await update({ message });
  await update({ message });
  assert.equal(cards.size, 2);
  assert.match(cards.get(1001).text, /لا يوجد نصّ أو تعليق محفوظ/u);
  assert.doesNotMatch(cards.get(1001).text, /synthetic-file-id|تم إرسال التقرير\.(?:pdf|ogg)|تأكيد الربط/u);
  const stored = db.prepare('SELECT original_text,type,review,task_id,candidate_id FROM messages WHERE id=2').get();
  assert.deepEqual({ ...stored }, { original_text: '', type: 'unknown', review: 'pending', task_id: null, candidate_id: null });

  const notices = [];
  api.send = async text => notices.push(text);
  const command = async (message_id, text) => update({ message: { chat, from: { id: 11 }, message_id, text } });
  const intakeList = { chat, message_id: 3, text: '/pending فرز' };
  await sendOpenTasks(db, new Date('2025-01-08T10:00:00Z'), intakeList, parsePendingRequest(intakeList), api.send);
  assert.match(notices.join('\n'), /\/intake 2/u);
  await command(4, '/intake 2');
  assert.match(cards.get(1001).text, /لا يوجد نصّ أو تعليق محفوظ/u);

  const status = () => db.prepare('SELECT status FROM tasks WHERE id=1').get().status;
  assert.equal(status(), 'waiting');
  await update({ message: { ...base, message_id: 5, caption: 'تم إرسال التقرير' } });
  assert.match(cards.get(1002).text, /بانتظار التأكيد/u);
  assert.equal(status(), 'waiting');
  await press(1002, 'تأكيد الربط');
  assert.equal(status(), 'done');
});

test('forwarded document format metadata does not verify a caption or confirm a delivery', async t => {
  const { db, cards, forward, press, update, chat, api } = fixture(t);
  await forward(1, 'أرسل تقرير الحضور بتاريخ 2025-01-10 الساعة ١٦', 42);
  const caption = 'أرسلت تقرير الحضور PDF بدل صيغة Word المطلوبة، وبعدها أعدت إرسال تقرير الحضور بصيغة DOCX';
  const pdf = { file_name: 'synthetic-private-name.pdf', mime_type: 'application/pdf' };
  const docx = { file_name: 'synthetic-private-name.docx',
    mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  const prompt = /تحقّق من الملف في الرسالة المحوّلة قبل التأكيد/u;
  const cases = [
    { metadata: pdf, caption },
    { metadata: docx, caption },
    { metadata: {}, caption },
    { metadata: pdf },
    { metadata: docx, caption: 'أرسلت تقرير الحضور PDF بدل Word المطلوب، وبعت تقرير المتابعة DOCX', followup: true },
    { metadata: docx, caption: 'أرسلت تقرير الحضور بصيغة DOCX', plain: true },
  ];
  const providerCalls = [];
  api.send = async () => {};
  for (const method of ['getFile', 'download', 'sendDocument']) api[method] = async () => providerCalls.push(method);
  for (const [index, input] of cases.entries()) {
    const message_id = index + 2;
    await update({ message: {
      chat, from: { id: 11 }, message_id, date: 1736334000 + index,
      forward_origin: { type: 'user', sender_user: { id: 42 }, date: 1736157660 + index },
      document: { file_id: 'synthetic-file-' + index, ...input.metadata },
      ...(input.caption ? { caption: input.caption } : {}),
    } });
    const card = cards.get(1001 + index);
    assert.ok(card);
    assert.doesNotMatch(card.text, /synthetic-file-|synthetic-private-name|application\//u);
    const row = db.prepare('SELECT * FROM messages WHERE id=?').get(message_id);
    assert.equal(row.original_text, input.caption ?? '');
    assert.doesNotMatch(JSON.stringify(row), /synthetic-file-|synthetic-private-name|application\//u);
    assert.equal(row.review, 'pending');
    assert.equal(row.task_id, null);
    if (input.caption) {
      assert.equal(row.type, 'reply');
      assert.equal(row.outcome, input.followup ? 'followup' : 'done');
      assert.equal(row.candidate_id, 1);
      assert.match(card.text, /بانتظار التأكيد/u);
      if (input.followup || input.plain) assert.doesNotMatch(card.text, prompt);
      else assert.match(card.text, prompt);
    } else {
      assert.equal(row.type, 'unknown');
      assert.equal(row.outcome, null);
      assert.equal(row.candidate_id, null);
      assert.match(card.text, /لا يوجد نصّ أو تعليق محفوظ/u);
      assert.doesNotMatch(card.text, prompt);
    }
  }
  assert.deepEqual(providerCalls, []);
  assert.deepEqual({ ...db.prepare('SELECT status,last_reply_id,last_reminder_for FROM tasks WHERE id=1').get() },
    { status: 'waiting', last_reply_id: null, last_reminder_for: null });
  await update({ message: { chat, from: { id: 11 }, message_id: 10, text: '/review 2' } });
  assert.match(cards.get(1001).text, prompt);
  await press(1001, 'تأكيد الربط');
  assert.doesNotMatch(cards.get(1001).text, prompt);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=1').get().status, 'done');
});

test('a range typed during a deadline edit does not replace the saved hour', async t => {
  const now = new Date('2026-12-16T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const notices = [];
  api.send = async (text, replyTo) => notices.push({ text, replyTo });
  const date = now.getTime() / 1000;
  const old = '2026-12-17T13:00:00.000Z';
  await forward(1, 'أرسل التقرير الخميس الساعة ١٥:٠٠', 42, date);
  await press(1000, 'تعديل الموعد');
  await press(1000, '2026-12-17');
  const state = () => ({ ...db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get() });
  const edited = state();
  assert.equal(edited.due_at, old);
  assert.equal(JSON.parse(edited.due_draft).day, '2026-12-17');
  const reply = (message_id, text) => update({ message: { chat, from: { id: 11 }, message_id, date: date + message_id,
    reply_to_message: { message_id: 1000 }, text } });
  await reply(2, 'من الساعة ٤ مساءً إلى الساعة ٥ مساءً');
  await reply(2, 'من الساعة ٤ مساءً إلى الساعة ٥ مساءً');
  assert.deepEqual(state(), edited);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].replyTo, 2);
  assert.match(notices[0].text, /نطاق ساعات.*ساعة واحدة بتوقيت القدس/u);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick(old);
  assert.equal(sent.length, 1);
  await reply(3, '١٦:٣٠');
  assert.match(cards.get(1000).text, /^الموعد: 2026-12-17 16:30$/mu);
  await tick('2026-12-17T14:00:00Z');
  assert.equal(sent.length, 1);
  await tick('2026-12-17T14:30:00Z');
  await tick('2026-12-17T15:00:00Z');
  assert.deepEqual(sent.map(reminder => reminder.replyTo), [1000, 1000]);
  assert.match(sent[1].text, /16:30 بتوقيت القدس/u);
});

test('an approximate clock reply explains the rejection once and leaves the saved reminder active', async t => {
  const now = new Date('2026-12-16T10:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const notices = [];
  api.send = async (text, replyTo) => notices.push({ text, replyTo });
  const at = now.getTime() / 1000;
  const old = '2026-12-17T13:00:00.000Z';
  const reply = (message_id, text) => update({ message: { chat, from: { id: 11 }, message_id, date: at + message_id,
    reply_to_message: { message_id: 1000 }, text } });
  const state = () => ({ ...db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get() });
  await forward(1, 'أرسل التقرير الخميس الساعة ١٥:٠٠', 42, at);
  await press(1000, 'تعديل الموعد');
  await press(1000, '2026-12-17');
  const before = state();
  assert.equal(before.due_at, old);
  await reply(2, 'حوالي ٥ صفحات');
  await reply(3, 'ناقشنا التقرير حوالي الساعة ١٧');
  assert.deepEqual(notices, []);
  await reply(4, 'الساعة حوالي ١٧');
  await reply(4, 'الساعة حوالي ١٧');
  assert.deepEqual(state(), before);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].replyTo, 4);
  assert.match(notices[0].text, /الساعة تقريبية.*17:30.*بتوقيت القدس/u);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (_text, card) => sent.push(card));
  await tick(old);
  assert.deepEqual(sent, [1000]);
  await reply(5, '١٦:٣٠');
  assert.match(cards.get(1000).text, /^الموعد: 2026-12-17 16:30$/mu);
  await tick('2026-12-17T14:30:00Z');
  await tick('2026-12-17T15:00:00Z');
  assert.deepEqual(sent, [1000, 1000]);
  await reply(4, 'الساعة حوالي ١٧');
  assert.equal(notices.length, 1);
});

test('a date range reply prompts once without changing the saved deadline or draft', async t => {
  const now = new Date('2026-12-31T14:00:00Z');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const notices = [];
  api.send = async (text, replyTo) => notices.push({ text, replyTo });
  const date = now.getTime() / 1000;
  const range = 'من ٢ يناير ٢٠٢٧ إلى ٣ يناير ٢٠٢٧ الساعة ١٨:٣٠';
  const reply = (id, text, extra = {}) => update({ message: { chat, from: { id: 11 }, message_id: id, date: date + id,
    text, reply_to_message: { message_id: 1000 }, ...extra } });
  await forward(1, 'أرسل التقرير بكرا الساعة ١٥:٠٠', 42, date);
  await reply(2, range);
  await press(1000, 'تعديل الموعد');
  const saved = () => ({ ...db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get() });
  const before = saved();
  await reply(2, range);
  await reply(3, range, { from: { id: 12 } });
  await reply(4, 'ناقشنا من الجمعة للسبت في الاجتماع');
  await reply(5, range, { forward_origin: { type: 'user', sender_user: { id: 11 }, date } });
  assert.deepEqual(notices, []);
  await reply(6, range);
  await reply(6, range);
  assert.deepEqual(saved(), before);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].replyTo, 6);
  assert.match(notices[0].text, /نطاق تواريخ.*تاريخًا واحدًا وساعة محدّدة بتوقيت القدس/u);
  assert.doesNotMatch(notices[0].text, /يناير|١٨:٣٠/u);
  await reply(7, '٣ يناير ٢٠٢٧ ١٩:١٥');
  assert.equal(saved().due_at, '2027-01-03T17:15:00.000Z');
  assert.match(cards.get(1000).text, /^الموعد: 2027-01-03 19:15$/mu);
  await reply(6, range);
  assert.equal(notices.length, 1);
});

test('direct task lookup declines unrecorded request links without changing the deadline', async t => {
  const now = new Date('2026-12-16T10:00:00Z');
  const { db, cards, forward, update, chat, api } = fixture(t, now);
  const date = now.getTime() / 1000;
  const due = '2026-12-17T14:00:00.000Z';
  await forward(1, 'أرسل تقريرًا خاصًا الخميس الساعة ١٦:٠٠', 42, date);
  const oldCard = cards.get(1000);
  const snapshot = () => [
    db.prepare('SELECT * FROM tasks WHERE id=1').get(),
    db.prepare('SELECT * FROM messages WHERE id=1').get(),
  ];
  const messages = [];
  api.send = async text => messages.push(text);
  const taskCommand = message_id => update({ message: { chat, from: { id: 11 }, message_id, text: '/task ١' } });
  const reviewState = db.prepare('UPDATE messages SET review=? WHERE id=1');
  for (const [id, review] of [[10, 'pending'], [11, 'excluded']]) {
    reviewState.run(review);
    const before = snapshot();
    assert.equal(before[0].due_at, due);
    await taskCommand(id);
    assert.match(messages.at(-1), /رابط الطلب المحفوظ للتكليف غير صالح/u);
    assert.doesNotMatch(messages.at(-1), /تقريرًا خاصًا/u);
    assert.deepEqual(snapshot(), before);
    assert.equal(cards.size, 1);
    assert.equal(cards.get(1000), oldCard);
    assert.equal(dueReminderCount(db, new Date(due)), 1);
  }
  reviewState.run('recorded');
  await taskCommand(12);
  assert.match(messages.at(-1), /بطاقة التكليف #1/u);
  assert.match(cards.get(1000).text, /^الموعد: 2026-12-17 16:00$/mu);
  assert.equal(cards.size, 1);
});

test('an outdated request card cannot change a deadline before the archive link is repaired', async t => {
  const now = new Date('2026-12-16T10:00:00Z');
  const { db, cards, forward, update, chat, api } = fixture(t, now);
  await forward(1, 'أرسل التقرير الخميس الساعة ١٦:٠٠', 42, now.getTime() / 1000);
  const editStart = cards.get(1000).reply_markup.inline_keyboard.flat().find(button =>
    button.callback_data.includes(':startDue:'));
  assert.ok(editStart);
  const tap = (id, button) => ({ callback_query: { id, from: { id: 11 },
    message: { chat, message_id: 1000 }, data: button.callback_data } });
  await update(tap('open-edit', editStart));
  const day = cards.get(1000).reply_markup.inline_keyboard.flat().find(button => button.text.includes('2026-12-17'));
  assert.ok(day);
  await update(tap('pick-day', day));
  const existing = cards.get(1000);
  const cancel = existing.reply_markup.inline_keyboard.flat().find(button => button.callback_data.includes(':cancelDue:'));
  assert.ok(cancel);
  const task = () => db.prepare('SELECT * FROM tasks WHERE id=1').get();
  assert.ok(task().due_draft);
  const notice = /ما انحفظ التعديل[^\n]+رابط الطلب المحفوظ غير صالح/u;
  const sent = [], answers = [];
  api.send = async (text, replyTo) => sent.push({ text, replyTo });
  api.answer = async (_id, text) => answers.push(text);
  const snapshot = () => [
    task(),
    db.prepare('SELECT * FROM messages WHERE id=1').get(),
    db.prepare("SELECT value FROM settings WHERE key='export_pending'").get(),
  ];
  const reply = message_id => ({ message: { chat, from: { id: 11 }, message_id,
    date: now.getTime() / 1000 + 30, text: '١٧:٠٠', reply_to_message: { message_id: 1000 } } });
  const heldTap = tap('cancel-before-repair', cancel), heldReply = reply(10);
  const setReview = db.prepare('UPDATE messages SET review=? WHERE id=1');
  setReview.run('pending');
  const before = snapshot();
  await update(heldTap);
  await update(heldReply);
  await update(heldReply);
  assert.match(answers[0], notice);
  assert.equal(answers[0].split('\n').at(-1), '/pending روابط الطلبات');
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, notice);
  assert.equal(sent[0].text.split('\n').at(-1), '/pending روابط الطلبات');
  assert.equal(sent[0].replyTo, 10);
  assert.deepEqual(snapshot(), before);
  assert.equal(cards.get(1000), existing);

  db.exec("UPDATE messages SET pending_view='{}' WHERE id=1");
  const queued = snapshot();
  const queuedTap = tap('cancel-queued-before-repair', cancel);
  await update(queuedTap);
  assert.match(answers.at(-1), notice);
  assert.equal(answers.at(-1).split('\n').at(-1), '/pending بطاقات موقوفة');
  assert.equal(sent.length, 1, 'a button uses its existing acknowledgement only');
  await update(reply(12));
  assert.match(sent.at(-1).text, notice);
  assert.equal(sent.at(-1).text.split('\n').at(-1), '/pending بطاقات موقوفة');
  assert.equal(sent.at(-1).replyTo, 12);
  assert.deepEqual(snapshot(), queued);
  assert.equal(cards.get(1000), existing);

  db.prepare('UPDATE messages SET pending_view=NULL WHERE id=1').run();
  setReview.run('recorded');
  const repaired = snapshot();
  await update(heldTap);
  await update(queuedTap);
  await update(heldReply);
  await update(reply(12));
  for (const answer of answers.slice(2)) {
    assert.match(answer, /رابط الطلب المحفوظ كان غير صالح وقت المحاولة[^\n]+افتح البطاقة من جديد/u);
    assert.doesNotMatch(answer, /\/pending/u);
  }
  assert.equal(answers.length, 4);
  assert.ok(answers.every(text => text.length <= 200));
  assert.equal(sent.length, 2);
  assert.deepEqual(snapshot(), repaired);
  assert.equal(cards.get(1000), existing);
  await update(reply(11));
  assert.equal(task().due_at, '2026-12-17T15:00:00.000Z');
  assert.equal(task().due_draft, null);
  assert.match(cards.get(1000).text, /^الموعد: 2026-12-17 17:00$/mu);
});

test('a typed reply on a closed broken card does not point to an unrelated review queue', async t => {
  const { db, forward, update, api, chat, cards } = fixture(t, new Date('2026-12-16T10:00:00Z'));
  await forward(2, 'أرسل تقريرًا خاصًا', 42);
  const previousCard = cards.get(1000);
  db.exec(`UPDATE tasks SET status='done' WHERE id=2;
    UPDATE messages SET pending_view=NULL,review='pending' WHERE id=2;`);
  const state = () => ['messages', 'tasks'].map(table => db.prepare(`SELECT * FROM ${table} WHERE id=2`).get());
  const before = state(), notices = [];
  api.send = async (text, replyTo) => notices.push({ text, replyTo });
  const message = { chat, from: { id: 11 }, message_id: 13, text: '١٧:٠٠', reply_to_message: { message_id: 1000 } };
  await update({ message });
  await update({ message });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].replyTo, 13);
  assert.match(notices[0].text, /رابط الطلب المحفوظ غير صالح[^\n]+راجع الأرشيف/u);
  assert.doesNotMatch(notices[0].text, /\/pending|تقريرًا خاصًا/u);
  assert.deepEqual(state(), before);
  assert.equal(cards.get(1000), previousCard);
});

test('a linked but unrecorded queued request waits without blocking valid cards or intake', async t => {
  const { db, forward, api } = fixture(t);
  await forward(1, 'أرسل تقريرًا تجريبيًا', 42);
  await forward(2, 'أرسل ملخصًا تجريبيًا', 42);
  db.exec(`UPDATE messages SET pending_view='{}', review='pending' WHERE id=1;
    UPDATE messages SET pending_view='{}' WHERE id=2;
    INSERT INTO messages(id,message_key,original_text,received_at,type,review,pending_view) VALUES
      (3,'fixture:3','أرسل خطة تجريبية','2026-01-15T10:00:00Z','request','pending','{}');`);
  const taskBefore = db.prepare('SELECT * FROM tasks WHERE id=1').get();
  const blockedBefore = db.prepare('SELECT * FROM messages WHERE id=1').get();
  const pages = [];
  const now = new Date('2026-01-15T11:00:00Z');
  const filter = { message_id: 4, chat: { id: 11 }, text: '/pending بطاقات موقوفة' };
  await sendOpenTasks(db, now, filter, parsePendingRequest(filter), async text => pages.push(text));
  assert.match(pages.join('\n'), /رسالة #1[^\n]+الطلب غير مسجّل/u);
  assert.doesNotMatch(pages.join('\n'), /رسالة #[23]|تقريرًا تجريبيًا/u);
  const delivered = [];
  const send = { ...api, async card(id, card) { delivered.push(card.text); return id ?? 1005; } };
  for (const id of [1, 2, 3]) await deliverCard(db, send, id);
  assert.deepEqual(delivered.map(card => Number(card.match(/رسالة #(\d+)/u)[1])), [2, 3]);
  assert.deepEqual(db.prepare('SELECT * FROM messages WHERE id=1').get(), blockedBefore);
  assert.deepEqual(db.prepare('SELECT * FROM tasks WHERE id=1').get(), taskBefore);
  assert.equal(db.prepare('SELECT count(*) AS total FROM tasks WHERE id=3').get().total, 0);
});

test('a forwarded clock or trainer tag cannot change a task card', async t => {
  const now = new Date('2026-12-14T10:00:00Z');
  const epoch = now.getTime() / 1000;
  const { acknowledgeDirectoryHeldUpdate } = require('../src/bot');
  const { db, cards, forward, press, update, chat, api } = fixture(t, now);
  const sent = [];
  api.send = async (text, replyTo) => { sent.push({ text, replyTo }); };
  await forward(1, 'أرسل تقرير الحضور يوم ٢٠٢٦-١٢-١٥ الساعة ١٦', 42, epoch);
  await press(1000, 'تعديل الموعد');
  await press(1000, '2026-12-15');
  const snapshot = () => [
    db.prepare('SELECT * FROM tasks WHERE id=1').get(),
    db.prepare('SELECT * FROM messages WHERE id=1').get(),
    db.prepare('SELECT * FROM settings ORDER BY key').all(),
  ];
  const saved = snapshot(), card = cards.get(1000);
  const reply = (message_id, text, extra = {}) => ({ message: {
    message_id, text, date: epoch, from: { id: 11 }, chat,
    reply_to_message: { message_id: 1000 }, ...extra,
  } });
  const forwardedTime = reply(2, '١٨:٣٠', { forward_date: epoch - 60 });
  await update(forwardedTime);
  await update(reply(3, '#سامي', { forward_date: epoch - 60 }));
  assert.deepEqual(snapshot(), saved, 'a forward cannot consume the saved edit or change the trainer');
  assert.equal(cards.get(1000), card);
  assert.deepEqual(sent, []);

  const config = { chatId: 11, coordinatorId: 11 };
  assert.equal(await acknowledgeDirectoryHeldUpdate(db, forwardedTime, config, api, { record: true }), false);
  assert.deepEqual(snapshot(), saved, 'a legacy forward does not create a held-deadline receipt');
  assert.deepEqual(sent, []);

  const delivery = [];
  await sendReminders(db, new Date(saved[0].due_at), async (text, replyTo) => { delivery.push({ text, replyTo }); });
  assert.equal(delivery.length, 1);
  assert.equal(delivery[0].replyTo, 1000);
  assert.match(delivery[0].text, /الموعد: 2026-12-15 16:00 بتوقيت القدس/u);

  await update(reply(4, '١٨:٣٠'));
  await update(reply(5, '١٩:٠٠', { forward_origin: { type: 'user', sender_user: { id: 43 }, date: epoch - 30 } }));
  const [task] = snapshot();
  assert.equal(task.due_at, '2026-12-15T16:30:00.000Z');
  assert.equal(task.due_draft, null);
  assert.equal(task.trainer_id, 'a');
  assert.equal(db.prepare('SELECT original_text FROM messages WHERE id=5').get()?.original_text, '١٩:٠٠');
  await sendReminders(db, new Date(task.due_at), async (text, replyTo) => { delivery.push({ text, replyTo }); });
  assert.equal(delivery.length, 2);
  assert.match(delivery[1].text, /الموعد: 2026-12-15 18:30 بتوقيت القدس/u);
});

test('a spoken delivery window at New Year starts no reminder until a precise hour is saved', async t => {
  const now = new Date('2026-12-31T21:50:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  const state = () => db.prepare('SELECT due_at,due_draft,last_reminder_for FROM tasks WHERE id=1').get();
  await forward(1, 'أرسل التقرير بكرا من الساعة ١٤ للساعة ١٦', 42, now.getTime() / 1000);
  assert.equal(state().due_at, null);
  assert.equal(JSON.parse(state().due_draft).day, '2027-01-01');
  assert.match(cards.get(1000).text, /وقت دقيق/u);
  const reminders = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => { reminders.push({ text, replyTo }); });
  await tick('2027-01-01T12:00:00Z');
  assert.deepEqual(reminders, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٥:٠٠',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(state().due_at, '2027-01-01T13:00:00.000Z');
  assert.equal(state().due_draft, null);
  await tick('2027-01-01T12:59:59Z');
  assert.deepEqual(reminders, []);
  await tick('2027-01-01T13:00:00Z');
  await tick('2027-01-01T14:00:00Z');
  assert.deepEqual(reminders.map(row => row.replyTo), [1000]);
  assert.match(reminders[0].text, /2027-01-01 15:00 بتوقيت القدس/u);
});

test('a compact pair of hours leaves the card unscheduled until the coordinator chooses', async t => {
  const now = new Date('2026-12-31T21:50:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  await forward(1, 'أرسل التقرير بكرا الساعة ١٧ أو ١٨', 42, now.getTime() / 1000);
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, '2027-01-01');
  assert.match(cards.get(1000).text, /وقت دقيق/u);
  const reminders = [];
  const tick = at => sendReminders(db, new Date(at), async (text, replyTo) => { reminders.push({ text, replyTo }); });
  await tick('2027-01-01T15:00:00Z');
  assert.deepEqual(reminders, []);
  const answer = { message_id: 2, text: '١٧:٣٠', chat, from: { id: 11 }, reply_to_message: { message_id: 1000 } };
  await update({ message: answer });
  await update({ message: answer });
  assert.deepEqual({ ...task() }, { due_at: '2027-01-01T15:30:00.000Z', due_draft: null });
  await tick('2027-01-01T15:30:00Z');
  await tick('2027-01-01T16:00:00Z');
  assert.deepEqual(reminders.map(row => row.replyTo), [1000]);
  assert.match(reminders[0].text, /2027-01-01 17:30 بتوقيت القدس/u);
});

test('a fully written date range waits for one exact coordinator deadline before reminders', async t => {
  const now = new Date('2026-12-31T14:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور من ٢ يناير ٢٠٢٧ الساعة ١٧:٠٠ إلى ٣ يناير ٢٠٢٧ الساعة ١٨:٣٠', 42, now.getTime() / 1000);
  const read = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(read().due_at, null);
  const draft = JSON.parse(read().due_draft);
  assert.equal(draft.calendarChoices, undefined);
  assert.equal(draft.hour, null);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-01-02T15:00:00Z');
  await tick('2027-01-03T16:30:00Z');
  assert.deepEqual(sent, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '٣ يناير ٢٠٢٧ ١٩:١٥',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(read().due_at, '2027-01-03T17:15:00.000Z');
  assert.match(cards.get(1000).text, /2027-01-03 19:15/u);
  await tick('2027-01-03T17:14:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-03T17:15:00Z');
  await tick('2027-01-03T17:16:00Z');
  assert.deepEqual(sent.map(item => item.replyTo), [1000]);
});

test('a meeting on Friday does not move the clearly labeled Saturday delivery reminder', async t => {
  const now = new Date('2026-12-31T14:00:00Z');
  const { db, cards, forward } = fixture(t, now);
  await forward(1, 'أرسل الملخص: الاجتماع بكرا؛ موعد التسليم السبت الساعة ١٧:٠٠', 42, now.getTime() / 1000);
  const stored = db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.deepEqual({ ...stored }, { due_at: '2027-01-02T15:00:00.000Z', due_draft: null });
  assert.match(cards.get(1000).text, /^الموعد: 2027-01-02 17:00$/mu);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-01-01T15:00:00Z');
  await tick('2027-01-02T14:59:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-02T15:00:00Z');
  await tick('2027-01-02T15:01:00Z');
  assert.deepEqual(sent.map(item => item.replyTo), [1000]);
});

test('a Cairo meeting does not suppress the independently labeled final Jerusalem delivery reminder', async t => {
  const now = new Date('2026-12-31T14:00:00Z');
  const { db, cards, forward } = fixture(t, now);
  await forward(1, 'أرسل الملخص: الاجتماع الجمعة الساعة ١٨:٠٠ بتوقيت القاهرة؛ آخر موعد للتسليم السبت الساعة ١٧:٠٠ بتوقيت القدس',
    42, now.getTime() / 1000);
  const task = db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task.due_at, '2027-01-02T15:00:00.000Z');
  assert.equal(task.due_draft, null);
  assert.match(cards.get(1000).text, /^الموعد: 2027-01-02 17:00$/mu);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-01-01T17:00:00Z');
  await tick('2027-01-02T14:59:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-02T15:00:00Z');
  await tick('2027-01-02T15:00:01Z');
  assert.deepEqual(sent.map(item => item.replyTo), [1000]);
  assert.match(sent[0].text, /17:00 بتوقيت القدس/u);
});

test('a third delivery clause waits for a coordinator deadline rather than the meeting date', async t => {
  const now = new Date('2026-12-31T14:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  await forward(1, 'أرسل الملخص: الاجتماع بكرا؛ آخر موعد للتسليم السبت الساعة ١٧:٠٠؛ قصدي الأحد', 42, now.getTime() / 1000);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, null);
  assert.equal(JSON.parse(task().due_draft).hour, null);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-01-01T15:00:00Z');
  await tick('2027-01-02T15:00:00Z');
  assert.deepEqual(sent, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '٣ يناير ٢٠٢٧ ١٩:١٥',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(task().due_at, '2027-01-03T17:15:00.000Z');
  assert.match(cards.get(1000).text, /^الموعد: 2027-01-03 19:15$/mu);
  await tick('2027-01-03T17:15:00Z');
  await tick('2027-01-03T17:16:00Z');
  assert.deepEqual(sent.map(item => item.replyTo), [1000]);
});

test('the leap day delivery card waits for an exact hour and reminds only on February 29', async t => {
  const now = new Date('2028-01-31T14:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  await forward(1, 'أرسل تقرير الحضور آخر يوم من الشهر القادم', 42, now.getTime() / 1000);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, '2028-02-29');
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2028-02-28T16:30:00Z');
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٨:٣٠',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(task().due_at, '2028-02-29T16:30:00.000Z');
  assert.match(cards.get(1000).text, /^الموعد: 2028-02-29 18:30$/mu);
  await tick('2028-02-29T16:29:59Z');
  assert.deepEqual(sent, []);
  await tick('2028-02-29T16:30:00Z');
  await tick('2028-02-29T16:31:00Z');
  assert.deepEqual(sent.map(item => item.replyTo), [1000]);
});

test('a forwarded next-year end schedules one reminder only after an exact hour', async t => {
  const now = new Date('2027-01-02T10:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  const original = Date.parse('2026-12-31T21:59:00Z') / 1000;
  await forward(1, 'أرسل التقرير نهاية العام الميلادي القادم', 42, original);
  const task = () => db.prepare('SELECT due_at,due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, '2027-12-31');
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-12-31T16:29:00Z');
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '١٨:٣٠',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(task().due_at, '2027-12-31T16:30:00.000Z');
  assert.match(cards.get(1000).text, /^الموعد: 2027-12-31 18:30$/mu);
  await tick('2027-12-31T16:29:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-12-31T16:30:00Z');
  await tick('2027-12-31T16:31:00Z');
  assert.deepEqual(sent.map(item => item.replyTo), [1000]);
});

test('a deadline after a year-end report title and colon schedules one reminder', async t => {
  const now = new Date('2026-12-31T14:00:00Z');
  const { db, cards, forward } = fixture(t, now);
  const request = 'أرسل تقرير نهاية السنة المالية (صيغة الملف: PDF): موعد التسليم السبت الساعة ١٧:٠٠';
  await forward(1, request, 42, now.getTime() / 1000);
  await forward(1, request, 42, now.getTime() / 1000);
  assert.equal(cards.size, 1);
  assert.match(cards.get(1000).text, /^الموعد: 2027-01-02 17:00$/mu);
  const saved = db.prepare('SELECT due_at, due_draft FROM tasks WHERE id=1').get();
  assert.deepEqual({ ...saved }, { due_at: '2027-01-02T15:00:00.000Z', due_draft: null });
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-01-01T15:00:00Z');
  await tick('2027-01-02T14:59:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-02T15:00:00Z');
  await tick('2027-01-02T15:01:00Z');
  assert.deepEqual(sent.map(item => item.replyTo), [1000]);
});

test('an inline correction to a later day waits for a coordinator-set clock before one reminder', async t => {
  const now = new Date('2026-12-31T14:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  const archived = 'أرسل تقرير نهاية السنة: موعد التسليم السبت الساعة ١٧:٠٠ (أقصد موعد التسليم: الأحد مساءً)';
  await forward(1, archived, 42, now.getTime() / 1000);
  const task = () => db.prepare('SELECT due_at, due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.match(cards.get(1000).text, /وجدت أكثر من تاريخ/u);
  assert.doesNotMatch(cards.get(1000).text, /الوقت المكتوب/u);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-01-02T15:00:00Z');
  await update({ message: { chat, from: { id: 11 }, message_id: 2, text: '٢٠٢٧-٠١-٠٣',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(task().due_at, null);
  assert.equal(JSON.parse(task().due_draft).day, '2027-01-03');
  await tick('2027-01-03T15:00:00Z');
  assert.deepEqual(sent, []);
  await update({ message: { chat, from: { id: 11 }, message_id: 3, text: '١٨:٠٠',
    reply_to_message: { message_id: 1000 } } });
  assert.equal(task().due_at, '2027-01-03T16:00:00.000Z');
  await tick('2027-01-03T15:59:59Z');
  assert.deepEqual(sent, []);
  await tick('2027-01-03T16:00:00Z');
  await tick('2027-01-03T16:01:00Z');
  assert.deepEqual(sent.map(item => item.replyTo), [1000]);
});

test('stacked day corrections do not schedule until the coordinator chooses a date and time', async t => {
  const now = new Date('2026-12-31T14:00:00Z');
  const { db, cards, forward, update, chat } = fixture(t, now);
  await forward(1, 'أرسل التقرير السبت الساعة ١٧:٠٠ (قصدي الأحد، أقصد الاثنين الساعة ١٨:٣٠) (PDF)', 42, now.getTime() / 1000);
  const task = () => db.prepare('SELECT due_at, due_draft FROM tasks WHERE id=1').get();
  assert.equal(task().due_at, null);
  assert.deepEqual(JSON.parse(task().due_draft).calendarChoices, ['2027-01-02', '2027-01-03', '2027-01-04']);
  assert.match(cards.get(1000).text, /وجدت أكثر من تاريخ/u);
  assert.doesNotMatch(cards.get(1000).text, /الوقت المكتوب/u);
  const reply = (message_id, text) => update({ message: { chat, from: { id: 11 }, message_id, text,
    reply_to_message: { message_id: 1000 } } });
  await reply(2, '٢٠٢٧-٠١-٠٤');
  assert.equal(task().due_at, null);
  const sent = [];
  const tick = iso => sendReminders(db, new Date(iso), async (text, replyTo) => sent.push({ text, replyTo }));
  await tick('2027-01-04T16:30:00Z');
  assert.deepEqual(sent, []);
  await reply(3, '١٩:٠٠');
  assert.equal(task().due_at, '2027-01-04T17:00:00.000Z');
  await tick('2027-01-04T17:00:00Z');
  await tick('2027-01-04T17:01:00Z');
  assert.deepEqual(sent.map(item => item.replyTo), [1000]);
});

test('an incomplete request timestamp cannot outrank an exact original or prove a reply is older', async t => {
  const { db, cards, forward, press } = fixture(t);
  const at = Date.parse('2025-02-28T10:00:00Z') / 1000;
  await forward(1, 'يرجى إرسال تقرير الحضور', 42, at);
  await forward(2, 'يرجى إرسال الموازنة', 42, at + 1200);
  // This archive date alone says nothing about when the request was sent.
  db.exec("UPDATE messages SET original_at='2025-03-01' WHERE id=2");
  await forward(3, 'تم الإرسال', 42, at + 1800);
  assert.match(cards.get(1002).text, /التكليف #1/u);
  await press(1002, 'اختيار تكليف');
  await press(1002, '#2');
  assert.match(cards.get(1002).text, /التكليف #2/u);
  assert.doesNotMatch(cards.get(1002).text, /أُرسل بعد هذا الرد/u);
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id=2').get().status, 'waiting');
});
