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
    const press = (id, label, queryId) => {
      const button = cards.get(id).reply_markup.inline_keyboard.flat().find(entry => entry.text === label);
      assert.ok(button, 'expected card button: ' + label);
      return update({ callback_query: { id: queryId, from, data: button.callback_data,
        message: { message_id: id, chat } } });
    };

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
