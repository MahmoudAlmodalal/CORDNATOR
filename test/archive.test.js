'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openDb } = require('../src/db');
const { authorized, archive } = require('../src/archive');

test('only the coordinator in the configured private chat may send messages or press buttons', () => {
  const config = { coordinatorId: '123', chatId: '123' };
  const privateChat = { id: 123, type: 'private' };
  const group = { id: -99, type: 'group' };
  for (const [from, chat, allowed] of [
    [123, privateChat, true],
    [321, privateChat, false],
    [123, { id: 321, type: 'private' }, false],
    [123, group, false],
    [123, { id: 123, type: 'group' }, false],
  ]) {
    assert.equal(authorized({ message: { from: { id: from }, chat, message_id: 10 } }, config), allowed);
    const callback_query = { from: { id: from }, message: { from: { id: 999 }, chat, message_id: 10 } };
    assert.equal(authorized({ callback_query }, config), allowed);
  }
  assert.equal(authorized({ callback_query: { from: { id: 123 } } }, config), false);
  assert.equal(authorized({ message: { chat: { type: 'private' } } }, {}), false);
  for (const message_id of [0, -1, 1.5, undefined]) {
    const message = { from: { id: 123 }, chat: privateChat, message_id };
    assert.equal(authorized({ message }, config), false);
    assert.equal(authorized({ callback_query: { from: { id: 123 }, message } }, config), false);
  }
});

test('forwarded notes retain verbatim captions, text and both timestamps after a restart', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'trainer-archive-'));
  const path = join(directory, 'tracker.sqlite');
  let db = openDb(path);
  t.after(() => { db.close(); rmSync(directory, { recursive: true }); });
  const message = {
    message_id: 12, chat: { id: 123, type: 'private' }, date: 172800,
    forward_origin: { type: 'user', sender_user: { id: 321, first_name: 'أحمد' }, date: 86400 },
    caption: '  ملاحظة\nعن اللقاء ٥ ',
  };
  const row = archive(db, message);
  assert.equal(row.message_key, '123:12');
  assert.equal(row.original_text, '  ملاحظة\nعن اللقاء ٥ ');
  assert.equal(row.received_at, '1970-01-03T00:00:00.000Z');
  assert.equal(row.original_at, '1970-01-02T00:00:00.000Z');
  assert.equal(row.origin_user_id, '321');
  db.close();
  db = openDb(path);
  assert.deepEqual(archive(db, message), row);
  const text = { ...message, message_id: 13, caption: undefined, text: 'ملاحظة أخرى',
    forward_origin: { type: 'hidden_user', sender_user_name: 'أحمد' } };
  const second = archive(db, text);
  assert.equal(second.original_text, 'ملاحظة أخرى');
  assert.equal(second.origin_name, 'أحمد');
  assert.equal(second.origin_user_id, null);
  assert.equal(second.original_at, null);
  assert.equal(archive(db, { ...text, message_id: 14, forward_origin: undefined }), undefined);
  assert.equal(archive(db, { ...text, message_id: 15, text: undefined }), undefined);
  assert.equal(archive(db, { ...text, message_id: 0 }), undefined);
});
