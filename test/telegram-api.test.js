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
    : { statusCode: 200, body: { ok: true, result: { message_id: 91, chat: { id: 123 } } } });
  const card = { text: 'تكليف', reply_markup: { inline_keyboard: [[{ text: 'تعديل', callback_data: '2:0:types:' }]] } };
  assert.equal(await api.card(83, card), 91);
  assert.deepEqual(requests.map(r => r.url.split('/').pop()), ['editMessageText', 'sendMessage']);
  assert.deepEqual(requests[1].body, { chat_id: '123', ...card });
});

test('a new or replacement intake card replies only to a forward in the configured chat', async () => {
  const ok = { statusCode: 200, body: { ok: true, result: { message_id: 91, chat: { id: 123 } } } };
  const card = { text: 'بطاقة فرز' };
  const forward = { id: 32, key: '123:32' };
  const expected = { message_id: 32, allow_sending_without_reply: true };
  const fresh = telegram(() => ok);
  assert.equal(await fresh.api.card(null, card, undefined, forward), 91);
  assert.deepEqual(fresh.requests[0].body.reply_parameters, expected);
  const replacement = telegram(n => n === 1
    ? { statusCode: 400, body: { ok: false, description: 'Bad Request: message to edit not found' } }
    : ok);
  let prepared = false;
  assert.equal(await replacement.api.card(83, card, () => { prepared = true; }, forward), 91);
  assert.equal(prepared, true);
  assert.equal(replacement.requests[0].body.reply_parameters, undefined);
  assert.deepEqual(replacement.requests[1].body.reply_parameters, expected);
  for (const source of [{ id: 32, key: '321:32' }, { id: 32, key: '123:33' }, { id: 0, key: '123:0' }, undefined]) {
    const plain = telegram(() => ok);
    assert.equal(await plain.api.card(null, card, undefined, source), 91);
    assert.equal(plain.requests[0].body.reply_parameters, undefined);
  }
});

test('an unchanged card retains its ID without sending a new message', async () => {
  const { requests, api } = telegram(() => ({
    statusCode: 400, body: { description: 'Bad Request: message is not modified' },
  }));
  assert.equal(await api.card(83, { text: 'ملاحظة' }), 83);
  assert.equal(requests.length, 1);
});

test('Telegram adapter refuses redirects without following them or accepting their bodies', async () => {
  for (const statusCode of [302, '307', 308]) {
    const { requests, api } = telegram(n => ({
      statusCode, headers: { location: 'https://synthetic-redirect.invalid/private-location' },
      body: n === 3 ? { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }
        : { ok: true, result: { message_id: 91, chat: { id: 123 } } },
    }));
    let replacement = false;
    const safe = error => /redirect response without confirmation/u.test(error.message) &&
      !/private-location|synthetic-redirect|\/botfixture/u.test(error.stack);
    await assert.rejects(api.send('تذكير'), safe);
    await assert.rejects(api.card(null, { text: 'بطاقة' }), safe);
    await assert.rejects(api.card(83, { text: 'بطاقة' }, () => { replacement = true; }), safe);
    await assert.rejects(api.answer('fixture-query'), safe);
    assert.equal(replacement, false);
    assert.deepEqual(requests.map(request => [request.url.split('/').at(-1), request.disableFollowRedirect]),
      [['sendMessage', true], ['sendMessage', true], ['editMessageText', true], ['answerCallbackQuery', true]]);
    assert.ok(requests.every(request => new URL(request.url).hostname === 'api.telegram.org'));
  }
});

test('Telegram adapter requires HTTP 200 for final message, card and callback responses', async () => {
  for (const statusCode of [201, '202', 204, 206]) {
    const { requests, api } = telegram(n => ({
      statusCode,
      body: n === 3 ? { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }
        : { ok: true, result: { message_id: 91, chat: { id: 123 } } },
    }));
    let replacement = false;
    const incomplete = /incomplete response without confirmation/u;
    await assert.rejects(api.send('تذكير'), incomplete);
    await assert.rejects(api.card(null, { text: 'بطاقة' }), incomplete);
    await assert.rejects(api.card(83, { text: 'بطاقة' }, () => { replacement = true; }), incomplete);
    await assert.rejects(api.answer('fixture-query'), incomplete);
    assert.equal(replacement, false);
    assert.equal(requests.length, 4);
  }
  const { api } = telegram(() => ({ statusCode: '200', body: { ok: true, result: { message_id: 91, chat: { id: 123 } } } }));
  assert.equal(await api.card(null, { text: 'بطاقة' }), 91);
});

test('a lost connection leaves delivery retryable without sending a replacement', async () => {
  const { requests, api } = telegram(() => { throw new Error('connection reset'); });
  await assert.rejects(api.card(83, { text: 'ملاحظة' }), /connection failed/);
  assert.equal(requests.length, 1);
});

test('an optional reminder reply still allows delivery when the original card is missing', async () => {
  const { requests, api } = telegram(() => ({
    statusCode: 200, body: { ok: true, result: { message_id: 91, chat: { id: 123 } } },
  }));
  await api.send('تذكير', 83);
  await api.send('الملخص اليومي');
  assert.deepEqual(requests.map(request => request.body), [
    { chat_id: '123', text: 'تذكير', reply_parameters: { message_id: 83, allow_sending_without_reply: true } },
    { chat_id: '123', text: 'الملخص اليومي' },
  ]);
});

test('a send response without a usable message ID is not treated as delivery', async () => {
  for (const result of [undefined, {}, { message_id: 0 }, { message_id: '91' }, { message_id: -2 }]) {
    const { requests, api } = telegram(() => ({ statusCode: 200, body: { ok: true, result, diagnostic: 'private fixture' } }));
    const error = /Telegram sendMessage: missing or invalid message ID/u;
    await assert.rejects(api.send('تذكير'), error);
    await assert.rejects(api.card(null, { text: 'بطاقة' }), error);
    assert.equal(requests.length, 2);
  }
});

test('new messages require a confirmation from the intended chat', async () => {
  for (const chat of [undefined, { id: 321 }, { id: [123] }]) {
    const { requests, api } = telegram(() => ({
      statusCode: 200, body: { ok: true, result: { message_id: 91, chat } },
    }));
    const error = /^Error: Telegram sendMessage: missing or mismatched chat confirmation$/u;
    await assert.rejects(api.send('تذكير'), error);
    await assert.rejects(api.card(null, { text: 'بطاقة' }), error);
    assert.equal(requests.length, 2, 'no automatic fallback request');
  }
});

test('a private-card edit requires confirmation for the same message and chat', async () => {
  for (const result of [undefined, true, { message_id: 83 },
    { message_id: 91, chat: { id: 123 } }, { message_id: 83, chat: { id: 321 } }]) {
    const { requests, api } = telegram(() => ({ statusCode: 200, body: { ok: true, result } }));
    await assert.rejects(api.card(83, { text: 'بطاقة' }), /Telegram editMessageText: missing or mismatched card confirmation/u);
    assert.deepEqual(requests.map(r => r.url.split('/').pop()), ['editMessageText']);
  }
  const { api } = telegram(() => ({
    statusCode: 200, body: { ok: true, result: { message_id: 83, chat: { id: 123 } } },
  }));
  assert.equal(await api.card(83, { text: 'بطاقة' }), 83);
});

test('card recovery understands Telegram errors wrapped in another HTTP status or represented as strings', async () => {
  for (const response of [
    { statusCode: '400', body: { ok: false, description: 'Bad Request: message to edit not found' } },
    { statusCode: 200, body: { ok: false, error_code: '400', description: 'Bad Request: message to edit not found' } },
  ]) {
    const { api, requests } = telegram(n => n === 1 ? response
      : { statusCode: 200, body: { ok: true, result: { message_id: 91, chat: { id: 123 } } } });
    assert.equal(await api.card(83, { text: 'بطاقة' }), 91);
    assert.deepEqual(requests.map(r => r.url.split('/').pop()), ['editMessageText', 'sendMessage']);
  }
  const { api, requests } = telegram(() => ({ statusCode: 200,
    body: { ok: false, error_code: 400, description: 'Bad Request: message is not modified' } }));
  assert.equal(await api.card(83, { text: 'بطاقة' }), 83);
  assert.equal(requests.length, 1);
});

test('a wrapped Telegram error preserves a safe status and rate-limit delay without raw provider text', async () => {
  const limited = telegram(() => ({ statusCode: 200, body: { ok: false, error_code: '429', parameters: { retry_after: 120 } } }));
  await assert.rejects(limited.api.send('تذكير'), error => error.status === 429 && error.retryAfterSeconds === 120);
  const rejected = telegram(() => ({ statusCode: 200, body: { ok: false, error_code: 403, description: 'private fixture' } }));
  await assert.rejects(rejected.api.send('تذكير'), error => {
    assert.equal(error.message, 'Telegram sendMessage: HTTP 403');
    assert.doesNotMatch(error.stack, /private fixture/u);
    return true;
  });
});

test('a wrapped timeout or service error leaves Telegram text delivery unconfirmed', async () => {
  const { telegramDefinitelyNotDelivered, telegramDeliveryUncertain } = require('../src/provider-errors');
  for (const [statusCode, error_code, expected, uncertain] of [
    [400, 408, 408, true], [403, '503', 503, true], [502, 400, 502, true], [408, 503, 408, true],
    [400, 429, 429, false], [429, 503, 429, false], [400, 400, 400, false],
  ]) {
    const { api } = telegram(() => ({ statusCode, body: { ok: false, error_code, description: 'private fixture' } }));
    await assert.rejects(api.send('تذكير'), error => {
      assert.equal(error.status, expected);
      assert.equal(telegramDeliveryUncertain(error), uncertain);
      assert.equal(telegramDefinitelyNotDelivered(error), !uncertain);
      assert.doesNotMatch(error.stack, /private fixture/u);
      return true;
    });
  }
});

test('the Telegram adapter uses a valid Retry-After header if the body lacks a valid delay', async () => {
  const date = new Date('2026-12-14T12:05:00Z').toUTCString();
  for (const [header, bodyDelay, seconds, at] of [
    ['95', undefined, 95, null],
    [date, undefined, null, Date.parse(date)],
    [date, 90, 90, null],
    [date, 0, 0, null],
    [date, 'bad delay', null, Date.parse(date)],
    ['95', -1, 95, null],
    ['95', '2147483648', 95, null],
    ['not-a-date', undefined, null, null],
    ['not-a-date', 'bad delay', null, null],
  ]) {
    const { api } = telegram(() => ({ statusCode: 429, headers: { 'Retry-After': header },
      body: { ok: false, parameters: { retry_after: bodyDelay } } }));
    await assert.rejects(api.send('تذكير'), error => error.status === 429 &&
      error.retryAfterSeconds === seconds && error.retryAfterAt === at);
  }
});

test('an HTTP or Telegram error cannot confirm sending or editing a card even with a success-shaped receipt', async () => {
  for (const [statusCode, error_code, status] of [[429, undefined, 429], [503, undefined, 503], [200, 429, 429]]) {
    const { requests, api } = telegram(() => ({
      statusCode, body: { ok: true, result: { message_id: 91, chat: { id: 123 } },
        error_code, parameters: { retry_after: 90 }, description: 'private fixture' },
    }));
    const rejected = error => error.status === status && error.retryAfterSeconds === 90 &&
      !error.message.includes('private fixture');
    await assert.rejects(api.send('تذكير'), rejected);
    await assert.rejects(api.card(91, { text: 'بطاقة' }), rejected);
    assert.deepEqual(requests.map(request => request.url.split('/').pop()), ['sendMessage', 'editMessageText']);
  }
});
