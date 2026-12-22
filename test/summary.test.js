'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { openDb } = require('../src/db');
const { sendSummary, sendOpenTasks, parsePendingRequest, summaryDeliveryStatus, deadlineDecisionStatus } = require('../src/summary');
const { confirmReply } = require('../src/replies');
const { stageCorrection, commitCorrection } = require('../src/corrections');

test('sends once at five in Jerusalem in winter and summer, including an empty summary', async t => {
  const db = openDb();
  t.after(() => db.close());
  const inbox = [];
  const tick = iso => sendSummary(db, new Date(iso), async text => inbox.push(text));
  await tick('2026-01-15T14:59:00Z');
  assert.equal(inbox.length, 0);
  await tick('2026-01-15T15:00:00Z');
  await tick('2026-01-15T15:00:50Z');
  assert.equal(inbox.length, 1);
  assert.match(inbox[0], /لا توجد تكليفات مفتوحة/);
  assert.match(inbox[0], /وقت إعداد القائمة: 2026-01-15 17:00 بتوقيت القدس/u);
  await tick('2026-07-15T13:59:00Z');
  assert.equal(inbox.length, 1);
  await tick('2026-07-15T14:00:00Z');
  await tick('2026-07-15T15:00:00Z');
  assert.equal(inbox.length, 2);
  assert.match(inbox[1], /وقت إعداد القائمة: 2026-07-15 17:00 بتوقيت القدس/u);
});

test('pending and daily rows distinguish the repeated hour without changing filters or overdue order', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO trainers(id,name) VALUES('a','مدرّب تجريبي');
    INSERT INTO tasks(id,trainer_id,title,due_at) VALUES
      (2,'a','التكليف الثاني','2025-10-26T01:30:00+02:00'),
      (8,'a','التكليف الأول','2025-10-26T01:30:00+03:00'),
      (9,'a','اليوم التالي','2025-10-27T01:30:00+02:00');`);
  const saved = () => db.prepare('SELECT id,due_at,status,last_reminder_for FROM tasks ORDER BY id').all();
  const before = saved();
  const rows = page => page.split('\n').filter(line => line.startsWith('• '));
  const between = new Date('2025-10-25T23:00:00Z');
  const message = { chat: { id: 7, type: 'private' }, from: { id: 7 }, message_id: 1, text: '/pending ٢٠٢٥-١٠-٢٦' };
  const dateFilter = parsePendingRequest(message);
  assert.ok(dateFilter);
  const pending = [];
  const reply = async page => pending.push(page);
  await sendOpenTasks(db, between, message, dateFilter, reply);
  await sendOpenTasks(db, between, message, dateFilter, reply);
  assert.equal(pending.length, 1);
  const view = rows(pending[0]);
  assert.equal(view.length, 2);
  assert.match(view[0], /2025-10-26 01:30 \(الأولى\) \(متأخر\) · #8 · رابط الطلب غير صالح$/u);
  assert.match(view[1], /2025-10-26 01:30 \(الثانية\) · #2 · رابط الطلب غير صالح$/u);
  assert.doesNotMatch(pending[0], /اليوم التالي/u);

  const daily = [];
  const tick = async () => sendSummary(db, new Date('2025-10-26T15:00:00Z'), async page => daily.push(page));
  await tick();
  await tick();
  assert.equal(daily.length, 1);
  assert.match(daily[0], /وقت إعداد القائمة: 2025-10-26 17:00 بتوقيت القدس/u);
  const overview = rows(daily[0]);
  assert.equal(overview.length, 3);
  assert.match(overview[0], /2025-10-26 01:30 \(الأولى\) \(متأخر\) · #8$/u);
  assert.match(overview[1], /2025-10-26 01:30 \(الثانية\) \(متأخر\) · #2$/u);
  assert.match(overview[2], /2025-10-27 01:30 · #9$/u);
  assert.deepEqual(saved(), before);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='export_pending'").get(), undefined);
});

test('catches up once the same day if the five o’clock tick is missed', async t => {
  const db = openDb();
  t.after(() => db.close());
  const inbox = [];
  const tick = iso => sendSummary(db, new Date(iso), async text => inbox.push(text));
  await tick('2026-01-15T14:59:00Z');
  assert.equal(inbox.length, 0);
  await tick('2026-01-15T15:04:00Z');
  await tick('2026-01-15T15:05:00Z');
  await tick('2026-01-16T08:00:00Z');
  assert.equal(inbox.length, 1);
  assert.match(inbox[0], /ملخص التكليفات المفتوحة/);
  await tick('2026-01-16T15:00:00Z');
  assert.equal(inbox.length, 2);
});

test('replaying an older scheduled tick cannot resend or reset a newer daily summary', async t => {
  const db = openDb();
  t.after(() => db.close());
  const inbox = [];
  const tick = iso => sendSummary(db, new Date(iso), async text => inbox.push(text));
  const progress = () => JSON.parse(db.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value);
  await tick('2026-01-16T15:01:00Z');
  assert.equal(inbox.length, 1);
  await tick('2026-01-15T15:03:00Z');
  assert.deepEqual(progress(), { date: '2026-01-16' });
  await tick('2026-01-16T15:04:00Z');
  assert.equal(inbox.length, 1);
  await tick('2026-01-17T15:00:00Z');
  assert.equal(inbox.length, 2);
  assert.deepEqual(progress(), { date: '2026-01-17' });
});

test('unreadable summary progress avoids a same-day duplicate and resumes the next day', async t => {
  const db = openDb();
  t.after(() => db.close());
  const saved = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('daily_summary',?)");
  const current = () => JSON.parse(db.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value);
  const inbox = [];
  const tick = iso => sendSummary(db, new Date(iso), async text => inbox.push(text));
  saved.run('{synthetic-unreadable');
  await tick('2026-01-15T15:01:00Z');
  await tick('2026-01-15T15:02:00Z');
  assert.deepEqual(inbox, []);
  assert.deepEqual(current(), { date: '2026-01-15', recovered: true });
  await tick('2026-01-16T15:01:00Z');
  await tick('2026-01-16T15:02:00Z');
  assert.equal(inbox.length, 1);
  assert.deepEqual(current(), { date: '2026-01-16' });

  saved.run(JSON.stringify({ date: '2026-01-16', pages: ['not a live Telegram message'], next: -1 }));
  await tick('2026-01-16T15:03:00Z');
  assert.equal(inbox.length, 1, 'invalid progress never sends a page from the damaged snapshot');
  await tick('2026-01-17T15:01:00Z');
  assert.equal(inbox.length, 2);
});

test('an ambiguous summary record is neither sent nor considered delivered', async t => {
  const db = openDb();
  t.after(() => db.close());
  const date = '2026-01-15', now = new Date(date + 'T15:04:00Z');
  const save = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('daily_summary',?)");
  const sent = [];
  for (const state of [{ date, recovered: 'true' }, { date, page: ['صفحة تجريبية خاصة'] },
    { date, recovered: true, pages: ['صفحة تجريبية خاصة'], next: 0 }]) {
    save.run(JSON.stringify(state));
    assert.deepEqual(summaryDeliveryStatus(db, now), { kind: 'unreadable' });
    await sendSummary(db, now, async text => sent.push(text));
    assert.deepEqual(sent, [], 'damaged state must not replay saved text');
    assert.deepEqual(summaryDeliveryStatus(db, now), { kind: 'unreadable' });
  }
  const tomorrow = new Date('2026-01-16T15:00:00Z');
  await sendSummary(db, tomorrow, async text => sent.push(text));
  await sendSummary(db, tomorrow, async text => sent.push(text));
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /صفحة تجريبية خاصة/u);
});

test('the daily summary shows Jerusalem deadlines in order and flags only overdue tasks', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO trainers (id,name) VALUES ('a','أحمد');
    INSERT INTO tasks (id,trainer_id,title,due_at,status) VALUES
      (1,'a','تكليف بلا تاريخ',NULL,'following'),
      (2,'a','تكليف قريب','2026-01-15T16:00:00.000Z','waiting'),
      (3,'a','تكليف قديم','2026-01-15T14:00:00.000Z','following'),
      (4,'a','تكليف مستحق الآن','2026-01-15T15:00:00.000Z','waiting'),
      (5,'a','تكليف مكتمل','2026-01-15T13:00:00.000Z','done');`);
  const inbox = [];
  await sendSummary(db, new Date('2026-01-15T15:00:00Z'), async text => inbox.push(text));
  const entries = inbox[0].split('\n').filter(line => line.startsWith('•'));
  assert.deepEqual(entries.map(line => line.split(' — ')[0]), [
    '• تكليف قديم', '• تكليف مستحق الآن', '• تكليف قريب', '• تكليف بلا تاريخ',
  ]);
  assert.match(entries[0], /2026-01-15 16:00.*متأخر/);
  assert.match(entries[1], /2026-01-15 17:00/);
  assert.match(entries[2], /2026-01-15 18:00/);
  assert.match(entries[3], /بلا موعد/);
  assert.ok(entries.slice(1).every(line => !line.includes('متأخر')));
  assert.deepEqual(entries.map(line => line.match(/#\d+$/u)?.[0]), ['#3', '#4', '#2', '#1']);
});

test('new daily and pending pages keep saved task titles readable without changing them', async t => {
  const db = openDb();
  t.after(() => db.close());
  const rawName = 'أحمد\u202E\n سالم', rawTitle = 'تقرير\u2066\u0001الحضور 👩‍🏫\u2069', emptyTitle = '\u202E\u0001';
  db.prepare("INSERT INTO trainers(id,name) VALUES ('a',?)").run(rawName);
  const task = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at,status) VALUES (?,'a',?,'2026-01-15T14:00:00Z','waiting')");
  task.run(1, rawTitle);
  task.run(2, emptyTitle);
  db.exec(`INSERT INTO messages(id,message_key,original_text,received_at,type,review,trainer_id,task_id)
    VALUES (1,'7:1','synthetic archive','2026-01-15T10:00:00Z','request','recorded','a',1),
      (2,'7:2','synthetic archive','2026-01-15T10:00:00Z','request','recorded','a',2);`);
  const now = new Date('2026-01-15T15:00:00Z'), daily = [], pending = [];
  await sendSummary(db, now, async text => daily.push(text));
  const request = { chat: { id: 7 }, message_id: 3, text: '/pending تذكيرات id a' };
  await sendOpenTasks(db, now, request, parsePendingRequest(request), async text => pending.push(text));
  assert.equal(daily.length, 1);
  assert.equal(pending.length, 1);
  for (const report of [daily[0], pending[0]]) {
    assert.match(report, /أحمد سالم/u);
    assert.match(report, /تقرير الحضور 👩‍🏫[^\n]*2026-01-15 16:00/u);
    assert.match(report, /تكليف #2[^\n]*2026-01-15 16:00/u);
    assert.doesNotMatch(report, /\p{Bidi_Control}|\u0001|synthetic archive/u);
  }
  assert.match(daily[0], /2026-01-15 16:00[^\n]*#1$/mu);
  assert.match(pending[0], /2026-01-15 16:00[^\n]*\/task 1$/mu);
  assert.equal(db.prepare("SELECT name FROM trainers WHERE id='a'").get().name, rawName);
  assert.deepEqual(db.prepare('SELECT title FROM tasks ORDER BY id').all().map(row => row.title), [rawTitle, emptyTitle]);
});

test('an interrupted sender leaves durable evidence instead of repeating a daily summary page', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trainer-summary-interrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tracker.sqlite');
  const date = '2026-01-15';
  const pages = ['Synthetic acknowledged page', 'Synthetic page with no acknowledgement', 'Synthetic unopened page'];
  const db = openDb(file);
  try {
    db.prepare("INSERT INTO settings(key,value) VALUES('daily_summary',?)")
      .run(JSON.stringify({ date, pages, next: 0 }));
  } finally { db.close(); }

  const code = `
    const { openDb } = require(${JSON.stringify(resolve(__dirname, '../src/db'))});
    const { sendSummary } = require(${JSON.stringify(resolve(__dirname, '../src/summary'))});
    const db = openDb(process.argv[1]);
    let seen = 0;
    sendSummary(db, new Date('2026-01-15T15:03:00Z'), async () => {
      // The synthetic provider saw a second request; stop before returning its receipt.
      if (++seen === 2) process.exit(23);
    }).then(() => process.exit(1), () => process.exit(2));
  `;
  const child = spawnSync(process.execPath, ['-e', code, file], { cwd: dir, env: {}, timeout: 5_000, encoding: 'utf8' });
  assert.equal(child.status, 23, child.stderr);
  const restored = openDb(file);
  t.after(() => restored.close());
  const stillToday = new Date('2026-01-15T15:04:00Z');
  const stored = restored.prepare("SELECT value FROM settings WHERE key='daily_summary'").get().value;
  assert.deepEqual(JSON.parse(stored), { date, unconfirmed: true, confirmed: 1, total: 3 });
  assert.deepEqual(summaryDeliveryStatus(restored, stillToday), { kind: 'unconfirmed', confirmed: 1, total: 3 });
  const sent = [];
  const tick = when => sendSummary(restored, when, async text => sent.push(text));
  await tick(stillToday);
  await tick(new Date('2026-01-16T14:59:00Z'));
  assert.deepEqual(sent, []);
  const tomorrow = new Date('2026-01-16T15:00:00Z');
  await tick(tomorrow);
  await tick(tomorrow);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /2026-01-16 17:00/u);
  assert.doesNotMatch(sent[0], /Synthetic/u);
});

test('a resumed daily summary preserves its evaluation time and original pages', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec("INSERT INTO trainers(id,name) VALUES ('a', 'أحمد')");
  const insert = db.prepare("INSERT INTO tasks(id,trainer_id,title) VALUES (?, 'a', ?)");
  for (let id = 1; id <= 80; id++) insert.run(id, `تكليف ${id} ` + 'تقرير '.repeat(20));
  const inbox = [];
  let failedPage;
  await assert.rejects(sendSummary(db, new Date('2026-01-15T15:04Z'), async text => {
    if (inbox.length) {
      failedPage = text;
      throw new Error('temporary failure');
    }
    inbox.push(text);
  }), /temporary failure/);
  const completed = Number(failedPage.match(/ #(\d+)/u)?.[1]);
  assert.ok(Number.isSafeInteger(completed));
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(completed);
  const retry = new Date('2026-01-15T15:44Z');
  await sendSummary(db, retry, async text => inbox.push(text));
  const pageCount = inbox.length;
  await sendSummary(db, retry, async text => inbox.push(text));
  assert.equal(inbox.length, pageCount);
  assert.equal(inbox[1], failedPage, 'resume the original page, not a current view');
  assert.ok(inbox.every(page => page.length <= 4096 &&
    page.includes('وقت إعداد القائمة: 2026-01-15 17:04 بتوقيت القدس')));
  assert.equal(inbox.join('').match(/تكليف 1 /g).length, 1);
  assert.match(inbox.at(-1), /تكليف 80 /);

  const current = [];
  await sendOpenTasks(db, retry, { chat: { id: 1 }, message_id: 5 }, { filter: 'all' },
    async page => current.push(page));
  const listed = current.join('\n').split('\n').flatMap(line => {
    const id = line.match(/ #(\d+)$/u)?.[1];
    return id ? [Number(id)] : [];
  });
  assert.equal(listed.length, 79);
  assert.ok(!listed.includes(completed));
});

test('every summary page keeps the trainer, and an oversized title keeps its own deadline and number', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد'), ('b','بلال');
    INSERT INTO tasks(id,trainer_id,title) VALUES (2,'a','التكليف القصير'), (3,'b','تقرير بلال');`);
  const longTitle = 'تقرير طويل 📌\n' + '📌'.repeat(2200);
  db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (1,'a',?,?)")
    .run(longTitle, '2026-01-15T14:00:00.000Z');
  const inbox = [];
  await sendSummary(db, new Date('2026-01-15T15:00Z'), async text => inbox.push(text));
  assert.equal(inbox.length, 2);
  assert.ok(inbox.every(page => page.length <= 4096 && page.isWellFormed()));
  assert.match(inbox[0], /^ملخص التكليفات المفتوحة\nوقت إعداد القائمة: 2026-01-15 17:00 بتوقيت القدس\n\nأحمد\n• تقرير طويل [^\n]+… — بانتظار الرد · 2026-01-15 16:00 \(متأخر\) · #1$/u);
  assert.match(inbox[1], /^ملخص التكليفات المفتوحة \(متابعة\)\nوقت إعداد القائمة: 2026-01-15 17:00 بتوقيت القدس\n\nأحمد\n• التكليف القصير[^\n]+#2\n\nبلال\n• تقرير بلال[^\n]+#3$/u);
  assert.equal(db.prepare('SELECT title FROM tasks WHERE id=1').get().title, longTitle);
});

test('unfinished summary pages from an earlier version resume unchanged', async t => {
  const db = openDb();
  t.after(() => db.close());
  const pages = ['ملخص التكليفات المفتوحة', 'ملخص التكليفات المفتوحة (متابعة)\nتكليف تجريبي'];
  db.prepare("INSERT INTO settings(key,value) VALUES('daily_summary',?)")
    .run(JSON.stringify({ date: '2026-01-15', pages, next: 1 }));
  const sent = [];
  const now = new Date('2026-01-15T15:45Z');
  const send = async page => sent.push(page);
  await sendSummary(db, now, send);
  await sendSummary(db, now, send);
  assert.deepEqual(sent, [pages[1]]);
});

test('lists open assignments under their trainer and includes reopened assignments next day', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`
    INSERT INTO trainers(id,name) VALUES ('a','أحمد'), ('b','بلال');
    INSERT INTO tasks(id,trainer_id,title,status) VALUES
      (1,'a','تقرير الحضور','waiting'), (2,'a','صور الأسبوع','following'),
      (3,'b','جدول التدريب','waiting'), (4,'b','طلب مغلق','waiting');
    INSERT INTO messages(id, message_key, trainer_id, type, original_text, received_at, candidate_id)
      VALUES (5,'11:5','b','reply','تم الإرسال','2026-01-14T14:00:00Z',4);
  `);
  confirmReply(db, 5, 4);
  const inbox = [];
  const tick = day => sendSummary(db, new Date(day + 'T15:00:00Z'), async text => inbox.push(text));
  await tick('2026-01-15');
  assert.match(inbox[0], /أحمد[\s\S]+تقرير الحضور[^\n]*بانتظار الرد[\s\S]+صور الأسبوع[^\n]*قيد المتابعة[\s\S]+بلال[\s\S]+جدول التدريب/);
  assert.doesNotMatch(inbox[0], /طلب مغلق/);
  stageCorrection(db, 5, { task_id: 3 });
  commitCorrection(db, 5);
  await tick('2026-01-16');
  assert.match(inbox[1], /طلب مغلق/);
  assert.doesNotMatch(inbox[1], /جدول التدريب/);
});

test('deadline diagnostics stream drafts while keeping counts and recovery links identical', async t => {
  const db = openDb();
  t.after(() => db.close());
  const { startDue, parseDue } = require('../src/dates');
  const { sendSyncReport } = require('../src/sync-report');
  const now = '2026-01-15T15:00:00.000Z';
  const raw = JSON.stringify(startDue(now).draft);
  db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد');
    WITH RECURSIVE fixture(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM fixture WHERE id<2000)
    INSERT INTO tasks(id,trainer_id,title,due_draft)
    SELECT id,'a','تكليف تجريبي خاص','synthetic raw draft '||id FROM fixture;
    INSERT INTO tasks(id,trainer_id,title,status,due_draft) VALUES
      (2001,'a','تكليف مغلق','done','synthetic closed draft'),
      (2002,'a','تصحيح معلّق','waiting','synthetic locked draft');
    INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id,draft)
    VALUES (2002,'fixture:locked','a','request','محتوى تجريبي خاص','2026-01-15T10:00:00Z',2002,'synthetic correction');`);
  db.exec(`INSERT INTO messages(id,message_key,trainer_id,type,original_text,received_at,task_id,review)
    SELECT id, 'fixture:'||id, 'a', 'request', 'محتوى تجريبي خاص', '2026-01-15T10:00:00Z', id,
      CASE WHEN id=1 THEN 'pending' ELSE 'recorded' END
    FROM tasks WHERE id IN (1,3,5,7,9)`);
  db.prepare('UPDATE tasks SET due_draft=? WHERE id<=2000 AND id%2=0').run(raw);
  const zone = parseDue('التسليم بكرا الساعة ١٧:٣٠ UTC', now).draft;
  db.prepare('UPDATE tasks SET due_draft=? WHERE id<=2000 AND id%4=0').run(JSON.stringify(zone));
  const conflict = parseDue('أرسل التقرير بكرا الساعة ١٧؛ موعد التسليم السبت الساعة ١٨:٣٠', now).draft;
  db.prepare('UPDATE tasks SET due_draft=? WHERE (id<=2000 AND id%8=2) OR id IN (2001,2002)').run(JSON.stringify(conflict));
  const counts = { streamed: 0, bulk: 0 };
  const adapter = streaming => ({ prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.startsWith('SELECT tasks.id, tasks.due_draft,')) return statement;
    return {
      all() {
        const rows = statement.all();
        if (streaming) counts.bulk += rows.length;
        return rows;
      },
      ...(streaming ? { *iterate() {
        for (const row of statement.iterate()) { counts.streamed++; yield row; }
      } } : {}),
    };
  } });
  const expected = { actionable: 1000, unreadable: 1000, recoveryCards: [3,5,7], timezone: 500, deliveryConflicts: 250, deliveryConflictsWithoutCard: 250 };
  assert.deepEqual(deadlineDecisionStatus(adapter(false)), expected);
  assert.deepEqual(deadlineDecisionStatus(adapter(true)), expected);
  assert.deepEqual(counts, { streamed: 2000, bulk: 0 });
  let reply;
  await sendSyncReport(db, [], { message_id: 205, chat: { id: 7 } }, { month: '' },
    async text => { reply = text; }, () => Date.parse(now));
  assert.match(reply, /مواعيد بانتظار الاختيار: 1000/u);
  assert.match(reply, /منها تحتاج تأكيد التوقيت: 500 · \/pending توضيح الموعد توقيت/u);
  assert.match(reply, /منها مواعيد تسليم متضاربة: 250 · \/pending توضيح الموعد تضارب/u);
  assert.match(reply, /مسودّات موعد غير قابلة للقراءة: 1000 · \/task 3، \/task 5، \/task 7/u);
  assert.doesNotMatch(reply, /synthetic|تجريبي خاص|\/task [19]\b|\/task 200[12]/u);
  assert.equal(db.prepare('SELECT due_draft FROM tasks WHERE id=1').get().due_draft, 'synthetic raw draft 1');
});

test('long assignment lists stream raw rows without changing page text or order', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','بلال');
    WITH RECURSIVE fixture(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM fixture WHERE id<2000)
    INSERT INTO tasks(id,trainer_id,title,status,due_at)
    SELECT id, CASE id%2 WHEN 0 THEN 'a' ELSE 'b' END,
      printf('تكليف اصطناعي %04d بنص تجريبي',id),
      CASE WHEN id%3=0 THEN 'following' ELSE 'waiting' END,
      CASE WHEN id%4=0 THEN NULL ELSE '2026-01-15T14:30:00Z' END FROM fixture;`);
  const counts = { streamed: 0, bulk: 0 };
  const adapter = streaming => ({ prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes('AS review_pending')) return statement;
    return {
      all(...args) {
        const rows = statement.all(...args);
        if (streaming) counts.bulk += rows.length;
        return rows;
      },
      ...(streaming ? { *iterate(...args) {
        for (const row of statement.iterate(...args)) { counts.streamed++; yield row; }
      } } : {}),
    };
  } });
  const now = new Date('2026-01-15T15:00:00Z');
  async function render(database, message_id) {
    const pages = [];
    const message = { message_id, chat: { id: 7, type: 'private' }, text: '/pending' };
    await sendOpenTasks(database, now, message, parsePendingRequest(message), async page => pages.push(page));
    return pages;
  }
  const fallback = await render(adapter(false), 203);
  const streamed = await render(adapter(true), 204);
  assert.ok(streamed.length > 10);
  assert.deepEqual(streamed, fallback);
  assert.deepEqual(counts, { streamed: 2000, bulk: 0 });
  assert.ok(streamed.every(page => page.length <= 4096));
  assert.match(streamed[0], /أحمد[\s\S]*0002/u);
  assert.match(streamed.at(-1), /بلال/u);
});

test('the overdue list retrieves only the matching past deadlines from SQLite', async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,due_at,status) VALUES
    (1,'a','موعد فات للتو','2026-01-15T16:59:59.999+02:00','waiting'),
    (2,'a','موعد الآن','2026-01-15T15:00:00Z','waiting'),
    (3,'a','موعد تالف','2026-02-30T10:00:00Z','waiting'),
    (4,'a','مهمة بلا وقت',NULL,'waiting'),
    (5,'b','تكليف مدرّب آخر','2026-01-15T14:59:59Z','following'),
    (6,'a','تكليف منجَز','2026-01-15T14:59:59Z','done');
    WITH RECURSIVE fixtures(id) AS (VALUES(100) UNION ALL SELECT id+1 FROM fixtures WHERE id<5099)
    INSERT INTO tasks(id,trainer_id,title,due_at)
    SELECT id,'a','تكليف مستقبلي','2026-01-17T10:00:00Z' FROM fixtures;`);
  const now = new Date('2026-01-15T15:00:00.000Z');
  const rowsRead = [];
  const counted = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes('AS review_pending')) return statement;
    return { all(...args) {
      const rows = statement.all(...args);
      rowsRead.push({ count: rows.length, sample: rows.slice(0, 3).map(row => row.id) });
      return rows;
    } };
  } };
  const pages = [];
  const message = { chat: { type: 'private', id: 7 }, message_id: 201, text: '/pending متأخر id a' };
  await sendOpenTasks(counted, now, message, parsePendingRequest(message), async page => { pages.push(page); });
  assert.deepEqual(rowsRead, [{ count: 1, sample: [1] }]);
  assert.match(pages.join('\n'), /موعد فات للتو/u);
  assert.doesNotMatch(pages.join('\n'), /موعد الآن|تالف|بلا وقت|مدرّب آخر|منجَز|مستقبلي/u);
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks').get().n, 5006);
});

test('the undated list retrieves only tasks without a usable deadline and keeps the distinct labels', async t => {
  const db = openDb();
  t.after(() => db.close());
  const { startDue } = require('../src/dates');
  const now = new Date('2026-01-15T15:00:00.000Z');
  db.exec(`INSERT INTO trainers(id,name) VALUES ('a','أحمد'),('b','سارة');
    INSERT INTO tasks(id,trainer_id,title,due_at,status) VALUES
    (1,'a','الخانة الفارغة','','waiting'),
    (2,'a','التاريخ غير الممكن','2026-02-30T10:00:00Z','waiting'),
    (3,'a','موعد جديد لم يُحفظ',NULL,'following'),
    (4,'a','موعد نشط قيد التعديل','2026-01-17T12:00:00Z','waiting'),
    (5,'b','تكليف مدرّب آخر',NULL,'following'),
    (6,'a','تكليف منجَز',NULL,'done'),
    (7,'a','التكليف غير المؤرّخ',NULL,'waiting');
    WITH RECURSIVE fixtures(id) AS (VALUES(100) UNION ALL SELECT id+1 FROM fixtures WHERE id<3099)
    INSERT INTO tasks(id,trainer_id,title,due_at) SELECT id,'a','تكليف مؤرّخ','2026-01-17T10:00:00Z' FROM fixtures;`);
  db.prepare('UPDATE tasks SET due_draft=? WHERE id IN (3,4)').run(JSON.stringify(startDue(now.toISOString()).draft));
  const before = db.prepare('SELECT id,due_at,due_draft,status FROM tasks WHERE id<=7 ORDER BY id').all();
  const rowsRead = [];
  const counted = { prepare(sql) {
    const statement = db.prepare(sql);
    if (!sql.includes('AS review_pending')) return statement;
    return { all(...args) {
      const rows = statement.all(...args);
      rowsRead.push({ count: rows.length, sample: rows.slice(0, 5).map(row => row.id) });
      return rows;
    } };
  } };
  const pages = [];
  const message = { chat: { type: 'private', id: 7 }, message_id: 202, text: '/pending بلا موعد id a' };
  await sendOpenTasks(counted, now, message, parsePendingRequest(message), async page => { pages.push(page); });
  assert.deepEqual(rowsRead, [{ count: 4, sample: [1, 2, 3, 7] }]);
  const report = pages.join('\n');
  assert.match(report, /الخانة الفارغة[^\n]+بلا موعد/u);
  assert.match(report, /التاريخ غير الممكن[^\n]+موعد غير صالح/u);
  assert.match(report, /موعد جديد لم يُحفظ[^\n]+موعد بانتظار التحديد/u);
  assert.match(report, /التكليف غير المؤرّخ[^\n]+بلا موعد/u);
  assert.doesNotMatch(report, /موعد نشط|مدرّب آخر|تكليف منجَز|تكليف مؤرّخ/u);
  assert.deepEqual(db.prepare('SELECT id,due_at,due_draft,status FROM tasks WHERE id<=7 ORDER BY id').all(), before);
});

for (const filter of ['متأخر', 'تذكيرات']) test(`the ${filter} report labels its original evaluation time on a delayed continuation`, async t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec("INSERT INTO trainers(id,name) VALUES ('a','أحمد')");
  const insert = db.prepare("INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (?,'a',?,?)");
  insert.run(1, 'التكليف الأول ' + '📌'.repeat(2150), '2026-01-15T14:57:00Z');
  insert.run(2, 'التكليف الثاني ' + '📌'.repeat(2150), '2026-01-15T14:58:00Z');
  insert.run(3, 'تكليف استحق لاحقًا', '2026-01-15T15:01:00Z');
  if (filter === 'متأخر') {
    insert.run(4, 'موعد على الحدّ', '2026-01-15T15:00:00Z');
    db.exec("INSERT INTO trainers(id,name) VALUES ('b','سارة'); "
      + "INSERT INTO tasks(id,trainer_id,title,due_at) VALUES (5,'b','متأخر خارج الفلتر','2026-01-15T14:59:00Z');");
  }
  const saved = () => db.prepare('SELECT id,due_at,status,last_reminder_for FROM tasks ORDER BY id').all();
  const before = saved();
  const oldTime = new Date('2026-01-15T15:00:00Z');
  const newTime = new Date('2026-01-15T15:05:00Z');
  const oldLabel = /وقت إعداد القائمة: 2026-01-15 17:00 بتوقيت القدس/u;
  const newLabel = /وقت إعداد القائمة: 2026-01-15 17:05 بتوقيت القدس/u;
  const seen = [];
  let reject = true;
  const send = async page => {
    if (reject && page.includes('(متابعة)')) throw new Error('synthetic failed page');
    seen.push(page);
  };
  const request = (message_id, now) => {
    const message = { message_id, chat: { type: 'private', id: 7 }, text: '/pending ' + filter + ' id a' };
    return sendOpenTasks(db, now, message, parsePendingRequest(message), send);
  };
  await assert.rejects(request(210, oldTime), /synthetic failed page/u);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^الصفحة 1 من 2\nعدد التكليفات المطابقة: 2$/mu);
  assert.match(seen[0].split('\n').slice(0, 2).join('\n'), oldLabel);
  reject = false;
  await request(210, newTime);
  await request(210, newTime);
  assert.equal(seen.length, 2);
  assert.match(seen[1], /^الصفحة 2 من 2$/mu);
  assert.doesNotMatch(seen[1], /عدد التكليفات المطابقة/u);
  assert.match(seen[1].split('\n').slice(0, 2).join('\n'), oldLabel);
  assert.doesNotMatch(seen.join('\n'), /تكليف استحق لاحقًا/u);
  assert.doesNotMatch(seen.join('\n'), /موعد على الحدّ|متأخر خارج الفلتر/u);
  await request(211, newTime);
  assert.match(seen[2], filter === 'متأخر' ? /^عدد التكليفات المطابقة: 4$/mu : /^عدد التكليفات المطابقة: 3$/mu);
  assert.doesNotMatch(seen.slice(2).join('\n'), /متأخر خارج الفلتر/u);
  assert.ok(seen.slice(2).every(page => newLabel.test(page) && page.length <= 4096));
  assert.match(seen.slice(2).join('\n'), /تكليف استحق لاحقًا/u);
  assert.deepEqual(saved(), before);
});
