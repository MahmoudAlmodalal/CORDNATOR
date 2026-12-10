'use strict';
const { statuses } = require('./labels');
const localClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function summaryPages(db) {
  const rows = db.prepare(`
    SELECT tasks.trainer_id, trainers.name, tasks.title, tasks.status
    FROM tasks JOIN trainers ON trainers.id = tasks.trainer_id
    WHERE tasks.status IN ('waiting', 'following')
    ORDER BY trainers.name, tasks.trainer_id, tasks.id
  `).all();
  let body = 'ملخص التكليفات المفتوحة';
  let trainerId;
  for (const row of rows) {
    if (trainerId !== row.trainer_id) {
      body += '\n\n' + row.name;
      trainerId = row.trainer_id;
    }
    body += `\n• ${row.title} — ${statuses[row.status]}`;
  }
  if (rows.length === 0) body += '\nلا توجد تكليفات مفتوحة.';
  const pages = [];
  const limit = 4096;
  while (body.length > limit) {
    let cut = body.lastIndexOf('\n', limit);
    if (cut <= 0) {
      cut = limit;
      if (/[\uD800-\uDBFF]/u.test(body.charAt(cut - 1))) cut--;
    }
    pages.push(body.slice(0, cut));
    body = body.slice(cut).replace(/^\n/, '');
  }
  if (body) pages.push(body);
  return pages;
}

async function sendSummary(db, now, send) {
  const local = Object.fromEntries(localClock.formatToParts(now).map(({ type, value }) => [type, value]));
  const date = [local.year, local.month, local.day].join('-');
  const previous = db.prepare("SELECT value FROM settings WHERE key = 'daily_summary'").get();
  let progress = previous ? JSON.parse(previous.value) : null;
  const save = db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('daily_summary', ?)");
  if (progress?.date !== date) {
    if (local.hour !== '17' || local.minute !== '00') return;
    progress = { date, pages: summaryPages(db), next: 0 };
    save.run(JSON.stringify(progress));
  }
  if (!progress.pages) return;
  while (progress.next < progress.pages.length) {
    await send(progress.pages[progress.next]);
    progress.next++;
    const complete = progress.next === progress.pages.length;
    save.run(JSON.stringify(complete ? { date } : progress));
  }
}

module.exports = { sendSummary };
