'use strict';

const { validCalendarMonth } = require('./dates');
const { readDirectory } = require('./db');
const { sendCommandReply } = require('./command-reply');
const { sheetTargets } = require('./trainer-sheets');
const { unlinkedPlanTasks } = require('./trainer-sheet-data');
const { parseTrainerScope, trainersMatchingAlias } = require('./trainers');

const digits = value => value.replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 15));
const command = '/planmissing';

function parsePlanMissingRequest(message) {
  if (!Number.isSafeInteger(message?.message_id) || message.forward_origin || message.forward_date ||
      typeof message.text !== 'string') return null;
  const text = message.text.trim();
  if (!/^\/planmissing(?:\s|$)/u.test(text)) return null;
  const parts = text.slice(command.length).trim().match(/^(\S+) +(.+?)(?: +بعد +([0-9٠-٩۰-۹]+))?$/u);
  if (!parts) return {};
  const month = digits(parts[1]);
  const scope = /(?:^|\s)بعد(?=\s|$)/u.test(parts[2]) ? null : parseTrainerScope(parts[2]);
  const after = parts[3] == null ? 0 : Number(digits(parts[3]));
  return validCalendarMonth(month) && scope && Number.isSafeInteger(after) && after >= 0
    ? { month, after, ...scope } : {};
}

function planMissingCommand(month, trainerId, after = 0) {
  return `${command} ${month} id ${trainerId}${after > 0 ? ' بعد ' + after : ''}`;
}

function buildReport(db, trainers, { month, alias, localId, after }) {
  if (!month) return 'استخدم /planmissing 2026-01 id a أو /planmissing 2026-01 #أحمد لعرض تكليفات شهر ومدرّب محدّدَين.';
  let directory, targets;
  try { directory = readDirectory(trainers); targets = sheetTargets(trainers); }
  catch { return 'تعذّر التحقّق من ربط ملفات الخطة. راجع /sync.'; }
  const matches = localId ? [directory.get(localId)].filter(Boolean) : trainersMatchingAlias([...directory.values()], alias);
  if (!matches.length) return 'لم أجد مدرّبًا مطابقًا في الإعدادات.';
  if (matches.length > 1) return ['وجدت أكثر من مدرّب. اختر بالمعرّف المحلي:', ...matches.slice(0, 10)
    .map(trainer => planMissingCommand(month, trainer.id, after))].join('\n');

  const trainer = matches[0];
  const linkedMonths = new Set(targets.filter(target => target.trainer.id === trainer.id).map(target => target.month));
  if (!linkedMonths.size) return 'ليس لهذا المدرّب أي ملف خطة مرتبط. اربط ملف الشهر في دليل المدرّبين إذا كان يستخدم Google Sheets.';
  if (linkedMonths.has(month)) return 'لهذا الشهر ملف خطة مرتبط بالفعل. راجع /sync لمعرفة حالته.';
  const rows = unlinkedPlanTasks(db, trainer.id, linkedMonths, month, after, 11);
  if (!rows.length) return 'لا توجد تكليفات أخرى تنتظر ربط ملف الخطة لهذا المدرّب والشهر.';
  const name = trainer.name.replace(/\s+/gu, ' ').trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/u, '');
  const sourceLabels = { deadline: 'الموعد المحفوظ', original: 'تاريخ الطلب', receipt: 'وقت التحويل' };
  const lines = [`تكليفات محفوظة بلا ملف خطة · ${name} · ${month} (بتوقيت القدس)`,
    ...rows.slice(0, 10).map(({ id, can_open, day, source }) => {
      const reason = `${sourceLabels[source]}: ${day}`;
      const row = can_open ? `• /task ${id} · ${reason}`
        : `• #${id} · ${reason} · ربط قديم؛ راجع رقم الرسالة في الأرشيف`;
      return `${row} · /planpreview ${id}`;
    })];
  if (rows.length > 10) lines.push('التالي: ' + planMissingCommand(month, trainer.id, rows[9].id));
  return lines.join('\n');
}

function sendPlanMissingReport(db, trainers, message, request, send, runtime = 'n8n') {
  return sendCommandReply(db, `plan_missing_report:${message.chat.id}:${message.message_id}`, send,
    () => runtime === 'Cloudflare' ? 'عرض التكليفات بلا ملف خطة في Google Sheets متاح في n8n فقط.' : buildReport(db, trainers, request));
}

module.exports = { parsePlanMissingRequest, sendPlanMissingReport, planMissingCommand };
