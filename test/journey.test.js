'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, loadTrainers } = require('../src/db');
const { handleUpdate } = require('../src/bot');

function fixture(t) {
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
  const update = u => handleUpdate(db, u, config, api);
  const forward = (id, text, author = 11) => update({ message: {
    chat, from: { id: 11 }, message_id: id, date: 1736334000, text,
    forward_origin: { type: 'user', sender_user: { id: author }, date: 1736157600 },
  } });
  const press = (key, label) => {
    const btn = cards.get(key).reply_markup.inline_keyboard.flat().find(b => b.text.includes(label));
    assert.ok(btn, 'missing button ' + label);
    return update({ callback_query: { id: 'q', from: { id: 11 }, data: btn.callback_data, message: { message_id: key, chat } } });
  };
  return { db, cards, forward, press, update, chat };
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
