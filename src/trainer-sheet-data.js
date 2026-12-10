'use strict';

const localDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem',
  year: 'numeric', month: '2-digit', day: '2-digit' });
const localTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function sheetText(value) {
  return String(value ?? '').normalize('NFKC').replace(/[\u064b-\u065f\u0670ـ]/gu, '')
    .replace(/[أإآٱ]/gu, 'ا').replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15))
    .replace(/\s+/gu, ' ').trim();
}

const weekWords = ['الاول', 'الثاني', 'الثالث', 'الرابع'];
const weekPattern = /(?:^|\s)(?:ل?لاسبوع|الاسبوع)\s+(الاول|الثاني|الثالث|الرابع|[1-4])(?=$|[\s،:])/u;

function sheetWeek(text) {
  const value = sheetText(text).match(weekPattern)?.[1];
  return Number(value) || weekWords.indexOf(value) + 1;
}

const kpiCriteria = [
  'الالتزام بالخطة ومواعيد تسليم المحاضرات', 'التعديل على ملاحظات الفيديو', 'جودة الشرح',
  'جودة التلاخيص', 'خطة الأسبوع من خطة النشر', 'متابعة الأفكار الإبداعية',
  'مشرف الإنتاجية', 'مشرف ضبط الجودة', 'مشرف التسويق الأكاديمي والنمو',
].map(sheetText);

function kpiEntry(text) {
  const pieces = String(text ?? '').trim().split(/\r?\n/u);
  const firstLine = pieces.shift();
  const title = sheetText(firstLine);
  const score = title.match(/^(?:تقييم|KPI)\s+(.+?)\s*[:=]?\s*(\d{1,3}(?:[.,٫]\d+)?)\s*[%٪]$/iu);
  const comment = firstLine.match(/^(خطة|ملاحظة)\s+([^:]+):\s*(.*)$/u);
  const reference = score?.[1] ?? comment?.[2];
  if (!reference) return null;
  const name = sheetText(reference).replace(weekPattern, '').trim().replace(/\s*[:=]$/u, '');
  const criterion = kpiCriteria.indexOf(name);
  if (criterion < 0) return null;
  const entry = { criterion, week: sheetWeek(reference) };
  if (score) {
    const value = Number(score[2].replace(/[,٫]/u, '.'));
    if (value > 100) return null;
    const notes = pieces.join('\n').trim();
    return { ...entry, score: value / 100, ...(notes ? { notes } : {}) };
  }
  const body = [comment[3], ...pieces].join('\n').trim();
  return body ? { ...entry, [comment[1] === 'خطة' ? 'plan' : 'notes']: body } : null;
}

function kpiRow(label) {
  const text = sheetText(label);
  // Supervisor names also occur in the section headers and the video criterion.
  if (text.startsWith('الالتزام بالتوجيهات والسلوك المهني مع ')) {
    return kpiCriteria.indexOf(text.slice('الالتزام بالتوجيهات والسلوك المهني مع '.length));
  }
  return kpiCriteria.slice(0, 6).findIndex(criterion => text.includes(criterion));
}

function period(date, week) {
  const day = localDay.format(new Date(date));
  return { month: day.slice(0, 7), week: week || Math.min(4, Math.ceil(Number(day.slice(-2)) / 7)) };
}

function taskType(title) {
  if (/كويز|اختبار تفاعلي/u.test(title)) return 'كويز تفاعلي';
  if (/ملخص|تلخيص/u.test(title)) return 'ملخصات';
  if (/محاضر[ةات]|(?:شرح|تسجيل).{0,24}(?:ش[اب]بتر|شابتر|فصل)/u.test(title)) return 'شرح شباتر';
  if (/مراجع[ةه]/u.test(title)) return 'مراجعة';
  return 'أخرى';
}

function taskStatus(task, now) {
  if (task.status === 'done') {
    if (!task.due_at || !task.completed_at) return null;
    return task.completed_at <= task.due_at ? 'تم التسليم قبل الموعد' : 'تم التسليم متأخر';
  }
  if (task.due_at && task.due_at < now.toISOString()) return 'متأخر';
  return task.status === 'following' ? 'قيد التنفيذ' : 'لم يبدأ';
}

function sheetRecords(db, trainerId, month, now) {
  const plans = [];
  const evaluations = [];
  const tasks = db.prepare(`
    SELECT t.id, t.title, t.due_at, t.status, m.original_text,
      COALESCE(m.original_at,m.received_at) AS requested_at,
      reply.original_text AS last_reply, (
        SELECT MIN(COALESCE(done.original_at,done.received_at)) FROM messages done
        WHERE done.type='reply' AND done.review='confirmed' AND done.outcome='done' AND done.task_id=t.id
      ) AS completed_at
    FROM tasks t JOIN messages m ON m.id=t.id
    LEFT JOIN messages reply ON reply.id=t.last_reply_id
    WHERE t.trainer_id=? ORDER BY requested_at,t.id
  `).all(trainerId);
  for (const task of tasks) {
    const date = task.due_at || task.requested_at;
    const destination = period(date, sheetWeek(task.original_text));
    if (destination.month !== month) continue;
    const type = taskType(sheetText(task.title));
    const notes = task.last_reply ? `آخر رد مؤكّد: ${task.last_reply}` : null;
    const due = task.due_at ? `${localDay.format(new Date(task.due_at))} ${localTime.format(new Date(task.due_at))}` : null;
    const criterion = /(?:نشر|منشور)/u.test(task.original_text) ? 4 : type === 'شرح شباتر' ? 0 : null;
    plans.push({ id: task.id, week: destination.week, criterion,
      values: [type, task.title, due, taskStatus(task, now), notes] });
  }
  const messages = db.prepare(`SELECT id, original_text, COALESCE(original_at,received_at) AS sent_at
    FROM messages WHERE type='note' AND review='recorded' AND trainer_id=? ORDER BY sent_at,id`).all(trainerId);
  for (const message of messages) {
    const evaluation = kpiEntry(message.original_text);
    if (!evaluation) continue;
    const destination = period(message.sent_at, evaluation.week);
    if (destination.month === month) evaluations.push({ ...evaluation, week: destination.week });
  }
  return { plans, evaluations };
}

module.exports = { kpiEntry, kpiRow, sheetRecords, sheetText, sheetWeek };
