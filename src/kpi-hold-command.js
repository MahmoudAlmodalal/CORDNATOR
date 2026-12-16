'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { readDirectory, transaction } = require('./db');
const { sheetTargets } = require('./trainer-sheets');
const { kpiHoldContext } = require('./trainer-sheet-data');
const { kpiHoldKey, parseKpiHold } = require('./kpi-hold-receipt');
const { sendCommandReply } = require('./command-reply');

function resolveKpiHold(db, trainers, { noteId, action, token }) {
  if (noteId == null) return 'أرسل /kpihold 42 hold لمراجعة استثناء التقييم، أو /kpihold 42 clear لمراجعة إلغائه.';
  let targets;
  try { readDirectory(trainers); targets = sheetTargets(trainers); }
  catch { return 'إعدادات ربط Google Sheets غير صالحة. راجع /sync قبل استثناء التقييم.'; }

  const context = kpiHoldContext(db, noteId);
  const target = context && targets.find(item => item.trainer.id === context.trainerId && item.month === context.month);
  if (!target) return 'لا توجد بهذا الرقم ملاحظة تقييم مسجّلة ذات تاريخ غير صالح وشهر محدّد له ملف مرتبط. راجع /sync.';
  const key = kpiHoldKey(noteId);
  const existing = db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const saved = parseKpiHold(existing);
  const held = Boolean(saved?.held && saved.binding === context.binding);
  const desired = action === 'hold';
  if (desired === held) return held ? 'هذه الرسالة مستثناة بالفعل من مزامنة التقييم.' : 'لا يوجد استثناء فعّال لإلغائه لهذه الرسالة.';

  const code = createHash('sha256').update(JSON.stringify([
    context.binding, context.revision, target.spreadsheetId, target.trainer.name, action, existing ?? null,
  ])).digest('hex').slice(0, 16);
  if (!token) {
    const name = target.trainer.name.replace(/\s+/gu, ' ').trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/u, '');
    const effect = desired ? 'استثناء هذه الرسالة من مزامنة التقييم فقط' : 'إلغاء الاستثناء؛ قد يتوقّف تحديث الملف بسبب التاريخ القديم';
    return `راجع: ${effect} · التقييم #${noteId} · ${name} · ${context.month}.\nللتأكيد أرسل: /kpihold ${noteId} ${action} ${code}\nتبقى الرسالة الأصلية في الأرشيف.`;
  }
  if (token !== code) return 'لم يُحفظ التغيير؛ تغيّر السجل أو الربط أو تأكيد سابق. أرسل الأمر من جديد للمراجعة.';
  db.prepare(`INSERT INTO settings(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, JSON.stringify({
    binding: context.binding, held: desired, version: randomBytes(8).toString('hex'),
  }));
  return desired
    ? `استُثني التقييم #${noteId} من المزامنة التالية. الرسالة الأصلية محفوظة، ولم تبدأ كتابة الآن.`
    : `أُلغي استثناء التقييم #${noteId}. سيُفحص تاريخ الرسالة مجدّدًا في المزامنة التالية.`;
}

function sendKpiHoldReply(db, trainers, message, request, send) {
  return sendCommandReply(db, `kpi_hold_command:${message.chat.id}:${message.message_id}`, send,
    () => transaction(db, () => resolveKpiHold(db, trainers, request)));
}

module.exports = { sendKpiHoldReply };
