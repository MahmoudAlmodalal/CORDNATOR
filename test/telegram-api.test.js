'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { telegramApi } = require('../nodes/TrainerTracking.node');

function telegram(reply) {
  const requests = [];
  const helpers = { async httpRequest(request) {
    requests.push(request);
    return reply(requests.length);
  } };
  return { requests, api: telegramApi({ helpers }, { accessToken: 'fixture' }, '123') };
}

test('a deleted card is sent again in the private chat with its current inline buttons', async () => {
  const { requests, api } = telegram(n => n === 1
    ? { statusCode: 400, body: { description: 'Bad Request: message to edit not found' } }
    : { statusCode: 200, body: { ok: true, result: { message_id: 91 } } });
  const card = { text: 'تكليف', reply_markup: { inline_keyboard: [[{ text: 'تعديل', callback_data: '2:0:types:' }]] } };
  assert.equal(await api.card(83, card), 91);
  assert.deepEqual(requests.map(r => r.url.split('/').pop()), ['editMessageText', 'sendMessage']);
  assert.deepEqual(requests[1].body, { chat_id: '123', ...card });
});

test('an unchanged card retains its ID without sending a new message', async () => {
  const { requests, api } = telegram(() => ({
    statusCode: 400, body: { description: 'Bad Request: message is not modified' },
  }));
  assert.equal(await api.card(83, { text: 'ملاحظة' }), 83);
  assert.equal(requests.length, 1);
});

test('a lost connection leaves delivery retryable without sending a replacement', async () => {
  const { requests, api } = telegram(() => { throw new Error('connection reset'); });
  await assert.rejects(api.card(83, { text: 'ملاحظة' }), /connection failed/);
  assert.equal(requests.length, 1);
});
