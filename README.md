# CORDNATOR

يتابع المنسّق تكليفات المدربين من محادثة Telegram خاصة. يحفظ n8n الرسائل والردود، ويرسل تذكيرات وملخّصًا يوميًا، ويصدّر سجل المتابعة وأرشيف الرسائل إلى OneDrive الشخصي.

- [دليل التثبيت والاستخدام](docs/setup-ar.md)
- [مسار العمل للاستيراد في n8n](workflows/trainer-tracking.json)
- [مواصفات المشروع](docs/spec-ar.md)

لتشغيل الاختبارات محليًا، استخدم Node.js 22.16 أو أحدث.

```sh
npm ci
npm test
npm run typecheck
```
