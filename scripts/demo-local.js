'use strict';

const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { run } = require('../src/runtime');

async function demo(output) {
  const work = mkdtempSync(join(tmpdir(), 'cordnator-local-demo-'));
  try {
    const chat = { id: 11, type: 'private' };
    const from = { id: 11 };
    const cards = new Map(), messages = [], workbooks = new Map();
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
        async upload(name, bytes) { workbooks.set(name, bytes); },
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

    await update(forward(1, 'يرجى إرسال تقرير الحضور اليوم الساعة ١٧:٣٠', wall / 1000 - 60));
    wall = Date.parse('2026-12-13T14:58:00Z');
    const reply = forward(2, 'تم الإرسال', wall / 1000 - 60);
    await update(reply);
    await update(reply);
    const [taskCardId, replyCardId] = cards.keys();
    const pendingCard = cards.get(replyCardId);
    assert.match(cards.get(taskCardId).text, /2026-12-13 17:30/u);
    const beforeReview = await command(3, '/pending مراجعة');
    assert.match(beforeReview, /الردود بانتظار تأكيد الربط: 1/u);
    await tick('2026-12-13T15:00:00Z');
    const digest = messages.at(-1);
    assert.match(digest, /ردّ مقترح بانتظار التأكيد/u);
    const confirm = pendingCard.reply_markup.inline_keyboard.flat().find(button => button.text === 'تأكيد الربط');
    assert.ok(confirm, 'expected a manual confirmation button');

    wall = Date.parse('2026-12-13T15:05:00Z');
    await update({ callback_query: { id: 'demo-confirm', from, data: confirm.callback_data,
      message: { message_id: replyCardId, chat } } });
    const updatedTask = cards.get(taskCardId).text;
    assert.match(updatedTask, /أبلغ بالإنجاز/u);
    const afterReview = await command(4, '/pending مراجعة');
    const afterOpen = await command(5, '/pending');
    assert.match(afterReview, /لا توجد ردود بانتظار تأكيد الربط/u);
    assert.match(afterOpen, /لا توجد تكليفات مفتوحة/u);
    const beforeDeadlineCheck = messages.length;
    await tick('2026-12-13T15:31:00Z');
    assert.equal(messages.length, beforeDeadlineCheck, 'the completed task should not send a reminder');
    assert.equal(workbooks.size, 2);

    const transcript = [
      'تجربة CORDNATOR | بيانات تجريبية فقط',
      'هذه نتيجة تشغيل معالجات المشروع محليًا، وليست تشغيلًا في Telegram أو n8n أو OneDrive.',
      'المدرّب والرسائل للتوضيح فقط. جميع الأوقات بتوقيت القدس.',
      '',
      'قبل التأكيد (17:00)',
      'بطاقة الرد «تم الإرسال» بعد إعادة معالجة حدث التحويل نفسه:',
      pendingCard.text,
      'نتيجة /pending مراجعة:',
      beforeReview,
      'رسالة الملخّص اليومي:',
      digest,
      '',
      'بعد التأكيد (17:05)',
      'اختار المنسّق «تأكيد الربط». هذه بطاقة التكليف بعدها:',
      updatedTask,
      'نتيجة /pending مراجعة:',
      afterReview,
      'نتيجة /pending:',
      afterOpen,
      '',
      'فحص 17:31: لم يصدر تذكير للتكليف بعد تأكيد إنجازه.',
      'ملفّا Excel المرفقان يمثّلان حالة الأرشيف والمتابعة بعد التأكيد.',
    ].join('\n') + '\n';
    mkdirSync(output); // Require a fresh directory; never overwrite existing sample files.
    writeFileSync(join(output, 'اقرأني.txt'), transcript, { flag: 'wx' });
    for (const [name, bytes] of workbooks) writeFileSync(join(output, name), bytes, { flag: 'wx' });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv.length !== 3) {
  console.error('الاستخدام: npm run demo:local -- <مجلد-جديد>');
  process.exitCode = 1;
} else {
  const output = resolve(process.argv[2]);
  demo(output).then(
    () => console.log('تم إنشاء تجربة محلية ببيانات تجريبية في: ' + output),
    error => { console.error(error.message); process.exitCode = 1; },
  );
}
