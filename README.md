# CORDNATOR

يتابع المنسّق تكليفات المدربين من محادثة Telegram خاصة. يحفظ n8n الرسائل والردود، ويرسل تذكيرات وملخّصًا يوميًا، ويصدّر سجل المتابعة وأرشيف الرسائل إلى OneDrive الشخصي.

- [دليل التثبيت والاستخدام](docs/setup-ar.md)
- [مسار العمل للاستيراد في n8n](workflows/trainer-tracking.json)
- [مواصفات المشروع](docs/spec-ar.md)

لتجربة مسار التكليف والردّ ببيانات تجريبية دون إعداد Telegram أو OneDrive أو n8n، ثبّت الاعتماديات ثم شغّل:

```sh
npm ci
npm run demo:local -- ./cordnator-demo
```

اختر اسم مجلد جديد. ستجد فيه سجلًا عربيًا للبطاقات والملخّص قبل تأكيد الردّ وبعده، وملفَّي Excel يعرضان حالة الأرشيف والمتابعة النهائية. تُنشأ النتائج محليًا ولا تتصل التجربة بأي خدمة أو تستخدم بيانات مدرّبين حقيقية. لا تستبدل اختبار التكامل الفعلي داخل n8n.

لتشغيل الاختبارات محليًا، استخدم Node.js 22.16 أو أحدث.

```sh
npm ci
npm test
npm run typecheck
```

يمكن تشغيل `npm run test:package` في نسخة منفصلة بعد `npm ci --omit=dev --ignore-scripts`. يتحقّق من تحميل عقدة CORDNATOR ومطابقة مرجعَيها في ملف سير العمل غير النشط، دون تشغيل n8n أو استخدام أي اعتماد. لا يغني هذا الفحص عن تجربة اكتشاف العقدة واستيراد سير العمل في الحاوية قبل النشر.

يشغّل [فحص فرع التطوير في GitHub](.github/workflows/cordnator-dev-checks.yml) الاختبارات وفحص الأنواع عند الرفع إلى `dot/improve-cordnator` فقط. ثم يعيد تثبيت اعتماديات التشغيل وحدها ويختبر الحزمة بنفس خيارات التثبيت المستخدمة في Docker. لا يتصل بخدمات Telegram أو Google Sheets أو OneDrive، ولا يشغّل حاوية n8n أو ينشر التطبيق أو يغيّر `main`.

### إعداد الحماية لنسخة Cloudflare

تحتاج نسخة Worker إلى `TELEGRAM_WEBHOOK_SECRET` ضمن [أسرار Cloudflare Worker](https://developers.cloudflare.com/workers/configuration/secrets/). يجب أن يطابق السرّ [صيغة Telegram](https://core.telegram.org/bots/api#setwebhook)، وألّا يوضع في المستودع. هذا الإعداد يحمي الطلبات التي تصل إلى Worker، وهو منفصل عن مفتاح النشر في GitHub. عند غيابه أو عدم صلاحية صيغته، تُرفض الطلبات المحمية وتظهر القيمة `configured: false` في فحص الصحة. تعمل اختبارات المسارات بمخزن وهمي ولا تشغّل نسخة Cloudflare فعلية.
