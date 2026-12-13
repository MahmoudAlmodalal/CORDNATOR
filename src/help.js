'use strict';

const { sendCommandReply } = require('./command-reply');

const guide = [
  'أوامر المنسّق في المحادثة الخاصة',
  '',
  'متابعة التكليفات',
  '/pending: عرض التكليفات المفتوحة الآن.',
  '/pending اليوم: عرض التكليفات المفتوحة التي موعدها اليوم بتوقيت القدس.',
  '/pending بكرا: عرض التكليفات المفتوحة التي موعدها غدًا بتوقيت القدس. أضف #أحمد لمدرّب واحد.',
  '/pending ٧ أيام: عرض التكليفات المفتوحة من اليوم حتى ستة أيام بعده، بتوقيت القدس.',
  '/pending ٢٠٢٦-٠١-١٥: عرض التكليفات المفتوحة المستحقّة في تاريخ محدّد بتوقيت القدس.',
  '/pending متأخر: عرض التكليفات التي فات موعدها.',
  '/pending بلا موعد: عرض التكليفات التي تحتاج إلى تحديد موعد أو تصحيحه.',
  '/pending توضيح الموعد: عرض المواعيد التي تنتظر اختيارك، حتى لو كان لها موعد سابق فعّال. ضيّقها بوسم مثل #أحمد.',
  '/pending رد مقترح: عرض التكليفات المفتوحة التي لها ردّ بانتظار تأكيد الربط. أضف وسم المدرّب لتضييق القائمة.',
  '/pending مراجعة: عرض الردود التي تنتظر تأكيد الربط. يظهر أمر المتابعة إذا بقيت ردود أخرى.',
  '/pending مراجعة #أحمد: عرض الردود المنتظرة لمدرّب واحد.',
  '/pending فرز: عرض الرسائل المحوّلة التي تنتظر اختيار النوع أو المدرب، دون عرض نصّها. يظهر أمر المتابعة إذا بقيت رسائل أخرى.',
  '/intake ٤٢: فتح بطاقة رسالة من قائمة الفرز دون تصنيفها أو إنشاء تكليف.',
  '/pending تصحيح: عرض مسودّات تصحيح البطاقات. استخدم /correction ٤٢ لفتح المسودّة دون تطبيقها.',
  '/pending خارج المراجعة: العثور على الردود المحفوظة دون ربط.',
  '/review ٤٢: فتح بطاقة ردّ من قائمة المراجعة من دون تأكيد الربط.',
  '/pending #أحمد: عرض تكليفات مدرّب واحد. إذا تشابهت الوسوم، اختر المعرّف المحلي الذي يظهر في الرد.',
  '/pending متأخر #أحمد: عرض المتأخّر لمدرّب واحد. يمكنك استخدام «بلا موعد» بدل «متأخر».',
  '/task ٤٢: فتح بطاقة التكليف بهذا الرقم أو استعادتها إن حُذفت.',
  '',
  'المزامنة والرفع',
];
const n8nGuide = [
  ...guide,
  '/sync: عرض حالة Google Sheets وOneDrive وأي إرسال مؤجّل في Telegram دون إعادة المزامنة.',
  '/sync ٢٠٢٦-١٢: عرض ملفات Google Sheets لشهرٍ معين مع بقاء حالة OneDrive.',
  '/sync ٢٠٢٦-١٢ #أحمد: عرض ملفات Google Sheets لشهرٍ ومدرّب محدّدَين.',
].join('\n');
const cloudflareGuide = [
  ...guide,
  '/sync: عرض حالة OneDrive والجدولة وأي إرسال مؤجّل في Telegram. لا تزامن نسخة Cloudflare مع Google Sheets.',
  '/export: طلب نسخة من ملفَّي Excel في محادثة المنسّق دون إلغاء رفع OneDrive.',
].join('\n');

function isHelpRequest(message) {
  return Number.isSafeInteger(message?.message_id) && !message.forward_origin &&
    typeof message.text === 'string' && message.text.trim() === '/help';
}

function sendHelp(db, message, send, runtime = 'n8n') {
  const key = `help:${message.chat.id}:${message.message_id}`;
  return sendCommandReply(db, key, send, () => runtime === 'Cloudflare' ? cloudflareGuide : n8nGuide);
}

module.exports = { isHelpRequest, sendHelp };
