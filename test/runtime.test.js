'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const ExcelJS = require('exceljs');
const { run } = require('../src/runtime');

test('a moved completion reopens the original task across restarts and a failed OneDrive upload', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-runtime-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const cards = new Map();
  const files = new Map();
  const notifications = [];
  const chat = { id: 7, type: 'private' };
  let offline = false;
  const options = {
    filename: join(dir, 'tracker.sqlite'), config: { coordinatorId: '7', chatId: '7' },
    trainers: [{ id: 'a', name: 'أحمد', telegram_id: '22' }],
    api: {
      async card(id, body) { id ??= cards.size + 101; cards.set(id, body); return id; },
      async answer() {},
      async send(text) { notifications.push(text); },
      async upload(name, data) {
        if (offline && name.startsWith('متابعة')) throw Error('OneDrive offline');
        files.set(name, data);
      },
    },
  };
  const deliver = update => run({ ...options, update });
  const forward = (id, text) => deliver({ message: {
    message_id: id, chat, from: { id: 7 }, text, date: 1736208000,
    forward_origin: { type: 'user', sender_user: { id: 22 }, date: 1736208000 },
  } });
  const callback = (id, label, from = 7) => {
    const button = cards.get(id).reply_markup.inline_keyboard.flat().find(b => b.text.includes(label));
    assert.ok(button, label);
    return { callback_query: { data: button.callback_data, from: { id: from }, message: { message_id: id, chat }, id: 'click' } };
  };
  const rows = async name => {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(files.get(name + '.xlsx'));
    return book.worksheets[0].getSheetValues().filter(Boolean).map(row => row.slice(1));
  };
  await Promise.all([forward(1, 'يرجى إرسال الحضور اليوم الساعة ١٦:٠٠'), forward(2, 'يرجى إرسال الموازنة')]);
  await forward(3, 'تم الإرسال');
  const forbidden = callback(103, 'تأكيد الربط', 99);
  await deliver(forbidden);
  assert.ok((await rows('متابعة التكليفات')).slice(1).every(row => row.includes('بانتظار الرد')));
  await deliver(callback(103, 'اختيار تكليف آخر'));
  await deliver(callback(103, '#1'));
  await deliver(callback(103, 'تأكيد الربط'));
  await run({ ...options, now: new Date('2025-01-07T15:00Z') });
  assert.equal(notifications.length, 1);
  assert.match(notifications[0], /الموازنة/);
  assert.doesNotMatch(notifications[0], /الحضور/);
  await deliver(callback(103, 'اختيار تكليف آخر'));
  await deliver(callback(103, '#2'));
  let tracking = await rows('متابعة التكليفات');
  assert.ok(tracking[1].includes('أبلغ بالإنجاز'));
  const move = callback(103, 'تأكيد الربط');
  offline = true;
  await assert.rejects(deliver(move), /offline/);
  offline = false;
  await run({ ...options, now: new Date('2025-01-08T15:00Z') });
  assert.ok(notifications.some(text => text.includes('حان موعد') && text.includes('الحضور')));
  assert.ok(notifications.some(text => text.includes('ملخص') && text.includes('الحضور') && !text.includes('الموازنة')));
  await deliver(move);
  tracking = await rows('متابعة التكليفات');
  assert.ok(tracking[1].includes('بانتظار الرد'));
  assert.ok(!tracking[1].includes('تم الإرسال'));
  assert.ok(tracking[2].includes('أبلغ بالإنجاز') && tracking[2].includes('تم الإرسال'));
  assert.equal((await rows('أرشيف الرسائل')).filter(row => row.includes('تم الإرسال')).length, 1);
});

test('a failed card delivery is retried by the next minute tick', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-retry-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const sent = [];
  const options = {
    filename: join(dir, 'tracker.sqlite'), trainers: [], config: { chatId: 7, coordinatorId: 7 },
    api: { async card() { throw Error('offline'); }, async upload() {}, async send() {} },
    now: new Date('2025-01-01T00:00Z'),
  };
  await assert.rejects(run({ ...options, update: { message: {
    message_id: 5, chat: { type: 'private', id: 7 }, from: { id: 7 }, text: 'ملاحظة', date: 1736208000,
    forward_origin: { type: 'hidden_user', sender_user_name: 'أحمد' },
  } } }), /offline/);
  const api = { ...options.api, async card(id, card) { sent.push(card.text); return 6; } };
  await run({ ...options, api });
  await run({ ...options, api });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /ملاحظة/);
});
