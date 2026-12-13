'use strict';
const { kpiEntry } = require('./trainer-sheet-data');

// Keep normalization local to analysis so the archived Telegram text stays intact.
function analysisText(text) {
  return (text ?? '').normalize('NFKC').replace(/[\u064b-\u065f\u0670\u0640]/gu, '')
    .replace(/\s+/gu, ' ').trim();
}

const politeRequest = /^(?:يرجى|الرجاء|برجاء|نرجو|من فضلك|لو سمحت)(?:\s*[:،,]\s*|\s+)/u;
const requestAction = /^(?:[اإأ]رسال|[اإأ]رسل|ابعث|[اإأ]رفع|[إا]عداد|تحضير|تجهيز|تقديم|تسليم|زودني)\s+/u;
const courtesyAction = /^(?:ممكن|فيكي?|بتقدري?|تقدري?)\s+(?:تبعت|ترسل|ترفع|تجهز|تحضر|تسلم|تنشر)(?:ي|لي|لنا)?\s+(?=[\p{L}\p{N}])/u;
const questionLead = /^(?:أي|اي|هل|متى|كيف|ماذا|شو|وين|(?:ممكن|فيكي?)\s+(?:[أا]عرف|[أا]ت[أا]كد|[أا]س[أا]ل))(?=\s|[؟?]|$)/u;

function classify(text) {
  const copy = analysisText(text);
  if (kpiEntry(text)) return 'note';
  if (/^(?:ملاحظة|للعلم|للتذكير)(?:$|[\s:،])/u.test(copy)) return 'note';
  // The verb after a courtesy phrase distinguishes a request from a status question.
  const phrased = copy.replace(politeRequest, '');
  if (courtesyAction.test(phrased)) return 'request';
  if (questionLead.test(phrased)) return 'reply';
  if (politeRequest.test(copy) || requestAction.test(copy) || /^(?:[اأ]نشر|نشر)\s+/u.test(copy)) return 'request';
  if (/[؟?]/u.test(copy)) return 'reply';
  if (/^(?:(?:ما|لم|(?:لسه|لسا|لسى) ما)\s+)?(?:تم|يتم|[أا]رسلت|بعثت|رفعتش?|[أا]نجزت|سلمت)(?:\s|$|[.!،])/u.test(copy)) return 'reply';
  return 'unknown';
}

function ensureTask(db, message) {
  if (message.type !== 'request' || !message.trainer_id) return;
  const text = analysisText(message.original_text);
  const phrased = text.replace(politeRequest, '');
  const title = (courtesyAction.test(phrased)
    ? phrased.replace(courtesyAction, '').replace(/[؟?]+$/u, '').trim()
    : phrased.replace(requestAction, '').trim()) || text || 'تكليف';
  db.prepare('INSERT INTO tasks (id, trainer_id, title) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING')
    .run(message.id, message.trainer_id, title);
  db.prepare("UPDATE messages SET task_id = ?, review = 'recorded' WHERE id = ?")
    .run(message.id, message.id);
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(message.id);
}

module.exports = { classify, ensureTask };
