'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { readDirectory } = require('./db');
const { sheetTargets } = require('./trainer-sheets');
const { kpiHoldContext, kpiHoldCorrectionTrainer } = require('./trainer-sheet-data');
const { kpiHoldKey, parseKpiHold } = require('./kpi-hold-receipt');
const { sendAtomicCommandReply } = require('./command-reply');

function resolveKpiHold(db, trainers, { noteId, action, token }) {
  if (noteId == null) return 'اكتب الأمر في سطر واحد: /kpihold 42 hold لمراجعة استثناء التقييم، أو /kpihold 42 clear لمراجعة إلغائه.';
  let directory, targets;
  try { directory = readDirectory(trainers); targets = sheetTargets(trainers); }
  catch { return 'إعدادات ربط Google Sheets غير صالحة. راجع /sync قبل استثناء التقييم.'; }

  const context = kpiHoldContext(db, noteId);
  const trainer = context && directory.get(context.trainerId);
  if (!trainer) {
    const editingTrainer = context ? null : kpiHoldCorrectionTrainer(db, noteId);
    if (editingTrainer && directory.has(editingTrainer)) {
      return `لم يُحفظ التغيير؛ ملاحظة التقييم قيد التصحيح.\nمسودّات المدرّب: /pending تصحيح id ${editingTrainer}`;
    }
    return 'لا توجد بهذا الرقم ملاحظة تقييم مسجّلة ذات تاريخ غير صالح وشهر محدّد لمدرّب في الدليل. راجع /sync.';
  }
  const target = targets.find(item => item.trainer.id === trainer.id && item.month === context.month);
  const mappedFile = target?.spreadsheetId ?? null;
  const key = kpiHoldKey(noteId);
  const existing = db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const saved = parseKpiHold(existing);
  const held = Boolean(saved?.held && saved.binding === context.binding);
  const unreadable = existing !== undefined && !saved;
  const stale = Boolean(saved?.held && !held);
  const desired = action === 'hold';
  if (desired && mappedFile === null) {
    return `لم يُحفظ التغيير؛ لا يوجد ملف مرتبط بهذا الشهر.\nحالة الشهر والمدرّب: /sync ${context.month} id ${trainer.id}\nبطاقة التقييم: /kpicard ${noteId}`;
  }
  if (desired && held) return 'هذه الرسالة مستثناة بالفعل من مزامنة التقييم.';
  if (!desired && !held) {
    if (unreadable) {
      return `لم يُلغَ الاستثناء؛ تعذّرت قراءة سجلّ الاستثناء المحفوظ. لم يتغيّر السجل.\nبطاقة التقييم: /kpicard ${noteId}`;
    }
    if (stale) {
      return `لم يُلغَ الاستثناء؛ الاستثناء المحفوظ لم يعد يطابق التقييم الحالي. لم يتغيّر السجل.\nبطاقة التقييم: /kpicard ${noteId}`;
    }
    return 'لا يوجد استثناء فعّال لإلغائه لهذه الرسالة.';
  }

  const code = createHash('sha256').update(JSON.stringify([
    context.binding, context.revision, mappedFile, trainer.name, action, existing ?? null,
  ])).digest('hex').slice(0, 16);
  if (!token) {
    const name = trainer.name.replace(/\s+/gu, ' ').trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/u, '');
    const effect = desired ? 'استثناء هذه الرسالة من مزامنة التقييم فقط'
      : mappedFile === null ? 'إلغاء الاستثناء؛ لا يوجد ملف مرتبط حاليًا'
        : 'إلغاء الاستثناء؛ قد يتوقّف تحديث الملف بسبب التاريخ القديم';
    const replacement = desired && unreadable ? '\nالتأكيد سيستبدل سجلّ الاستثناء الذي تعذّرت قراءته؛ المعاينة لا تغيّره.'
      : desired && stale ? '\nالتأكيد سيستبدل سجلّ الاستثناء القديم الذي لم يعد يطابق التقييم الحالي؛ المعاينة لا تغيّره.' : '';
    return `راجع: ${effect} · التقييم #${noteId} · ${name} · ${context.month}.${replacement}\nللتأكيد أرسل: /kpihold ${noteId} ${action} ${code}\nتبقى الرسالة الأصلية في الأرشيف.`;
  }
  if (token !== code) {
    return `لم يُحفظ التغيير؛ تغيّر السجل أو الربط أو تأكيد سابق. راجع البطاقة ثم أرسل أمر المعاينة من جديد.\nبطاقة التقييم: /kpicard ${noteId}`;
  }
  db.prepare(`INSERT INTO settings(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, JSON.stringify({
    binding: context.binding, held: desired, version: randomBytes(8).toString('hex'),
  }));
  return desired
    ? `استُثني التقييم #${noteId} من المزامنة التالية. الرسالة الأصلية محفوظة، ولم تبدأ كتابة الآن.`
    : mappedFile === null
      ? `أُلغي استثناء التقييم #${noteId}. سيُفحص تاريخ الرسالة عند ربط الملف وتشغيل المزامنة.`
      : `أُلغي استثناء التقييم #${noteId}. سيُفحص تاريخ الرسالة مجدّدًا في المزامنة التالية.`;
}

function sendKpiHoldReply(db, trainers, message, request, send) {
  return sendAtomicCommandReply(db, `kpi_hold_command:${message.chat.id}:${message.message_id}`, send,
    () => resolveKpiHold(db, trainers, request), Boolean(request.token));
}

module.exports = { sendKpiHoldReply };
