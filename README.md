# مونتاج دروس الفجر — جامع الرفاعي

إضافة Adobe Premiere Pro (CEP) لتنظيم مونتاج دروس «جامع الرفاعي» اليومية: اختيار اليوم، تجهيز السيكوينس، وضع تسجيل الدرس وقطعه على مسار المحتوى (V1–V4)، ترتيب المقدمة وبطاقات الدروس والنهاية، ثم تصدير الملف إلى مجلد الصادرات.

تعمل الإضافة دون اتصال بالإنترنت، وتعتمد على مكتبة محلية (مقدمة ونهاية، شعارات وطبقات، مولّد الصور المصغرة، وبيانات الأيام والدروس) تُنسخ مع الإضافة.

> **حالة التحقق:** تم التحقق آليًا من هذه النسخة (تحليل سكربتات PowerShell، تصريف المُثبّت، فحوصات Node). **التحقق الحي داخل Adobe Premiere Pro خطوة اختبار منفصلة ومخطط لها ولم تُنفَّذ بعد**؛ راجع `docs/TROUBLESHOOTING.md` عند أول تشغيل.

## بنية المجلدات

```
extension/      مصدر الإضافة: CSXS/manifest.xml، index.html، js/، css/، host/ (fajr_host.jsx)،
                assets/ (مولّد الصور المصغرة)، data/ (بيانات الأيام والدروس المدمجة)
library/        مكتبة الوسائط: media/ (intro/outro)، assets/ (شعارات، طبقات، صور مصغرة)،
                hub-data/app-data.json، library.json
installer/      سكربت Inno Setup 6: fajr-montage.iss
tools/          install-dev.ps1، uninstall-dev.ps1، build.ps1، build-library.mjs، sync-hub.mjs، test-*.mjs
docs/           INSTALL.md، USER-GUIDE.md، TROUBLESHOOTING.md
project sample/ مشروع Premiere مرجعي (نموذج)
dist/           ناتج البناء: FajrMontage-Setup-<version>.exe (يُنشأ عند البناء، غير متعقَّب في git)
```

## أين تُثبَّت الإضافة؟

| العنصر | المسار |
|---|---|
| الإضافة (CEP extension) | `%APPDATA%\Adobe\CEP\extensions\com.fajrmontage.panel` |
| مكتبة الوسائط | `Documents\Fajr Montage\Library` (أي `{userdocs}\Fajr Montage\Library`) |
| التوثيق المنسوخ | `%APPDATA%\Fajr Montage\docs` |
| تمكين CEP غير الموقّعة | `HKCU\Software\Adobe\CSXS.9` .. `CSXS.12` ← `PlayerDebugMode = "1"` |

`PlayerDebugMode = "1"` لازم لأن الإضافة غير موقّعة رقميًا، وهو **مقايضة أمنية**: ما دام مفعّلًا يقبل Premiere تحميل إضافات CEP غير موقّعة من مجلدات المستخدم. التفاصيل والبديل المُدار من المسؤول في `docs/INSTALL.md`.

## المتطلبات

- Windows 10/11 (64-بت)، مع PowerShell 5.1 (مدمج).
- Adobe Premiere Pro 2022–2025 (CEP 9–12) للتشغيل.
- Node.js 18 أو أحدث — للاختبارات وبناء المكتبة والبناء.
- Inno Setup 6 (`ISCC.exe`) — لتصريف المُثبّت فقط: <https://jrsoftware.org/isdl.php>.
- لإعادة بناء المكتبة من المصدر فقط: `ffmpeg`/`ffprobe` ومجلدا المصدر (`FAJR_ASSETS`، `FAJR_HUB`)؛ بدون ذلك استخدم `-SkipLibrary`.

## البدء السريع (للمطوّر)

```powershell
# تثبيت مطوّر قابل للتكرار: ينسخ extension/ و library/ ويكتب PlayerDebugMode للمستخدم الحالي
powershell -ExecutionPolicy Bypass -File tools\install-dev.ps1

# ثم أغلق Premiere تمامًا وأعد تشغيله:
#   Window > Extensions (Legacy) > «مونتاج دروس الفجر — جامع الرفاعي»

# خيارات: -SkipLibrary لنسخ كود الإضافة فقط دون إعادة نسخ مكتبة الوسائط
powershell -ExecutionPolicy Bypass -File tools\install-dev.ps1 -SkipLibrary

# إزالة التثبيت المطوّر (تُبقي المكتبة و PlayerDebugMode)
powershell -ExecutionPolicy Bypass -File tools\uninstall-dev.ps1

# إزالة كاملة: المكتبة + قيم PlayerDebugMode من CSXS.9 .. CSXS.12 (لا يلمس الصادرات أو المشاريع)
powershell -ExecutionPolicy Bypass -File tools\uninstall-dev.ps1 -RemoveLibrary -RemoveDebugMode
```

## بناء المُثبّت

```powershell
powershell -ExecutionPolicy Bypass -File tools\build.ps1
# أو: تخطي الاختبارات وإعادة بناء المكتبة (مفيد على جهاز بلا مجلدات المصدر)
powershell -ExecutionPolicy Bypass -File tools\build.ps1 -SkipTests -SkipLibrary
```

خطوات `tools\build.ps1` بالترتيب:

1. **المتطلبات:** `node`، `extension\CSXS\manifest.xml` (يجب أن يحمل `Extension Id = com.fajrmontage.panel.panel` و `Bundle Id = com.fajrmontage.panel`)، `extension\index.html`، `extension\host\fajr_host.jsx`، لقطة البيانات `extension\data\*`، `library\library.json`، ملفات `docs\` الثلاثة، `installer\fajr-montage.iss`، `README.md`.
2. **الاختبارات:** تشغيل كل `tools\test-*.mjs` إن وُجدت (يُتخطى مع `-SkipTests`).
3. **المكتبة:** تشغيل `node tools\build-library.mjs` إن وُجد (يُتخطى مع `-SkipLibrary`؛ يتطلب مجلدات المصدر و `ffmpeg`/`ffprobe`).
4. **المُثبّت:** تصريف `installer\fajr-montage.iss` بـ `ISCC.exe` → `dist\FajrMontage-Setup-1.0.0.exe`.

أكواد الخروج: `0` نجاح، `1` متطلب مفقود أو manifest غير صالح، `2` فشل اختبار، `3` فشل بناء المكتبة، `4` `ISCC.exe` غير مثبت (تُذكر الخطوة الناقصة بوضوح)، `5` فشل تصريف المُثبّت.

**ناتج التغليف النظيف:** لا يُعبَّأ في المُثبّت شيء من `project sample/` أو `tools/` أو `installer/` أو `dist/` أو `build/`؛ فقط `extension/` → `%APPDATA%\Adobe\CEP\extensions\com.fajrmontage.panel`، و `library/` → `Documents\Fajr Montage\Library`، و `docs/` + `README.md` → `%APPDATA%\Fajr Montage\`. للحصول على نسخة مصدر نظيفة: استبعد `dist/` و `build/` و `logs/` والمجلدات المؤقتة (منصوص عليها في `.gitignore`) ثم أعد تشغيل `tools\build.ps1`. السكربت لا يحذف شيئًا خارج `dist\` و `build\`.

## التوثيق

- [docs/INSTALL.md](docs/INSTALL.md) — تثبيت المُثبّت للمستخدم النهائي، أول تشغيل، شرح `PlayerDebugMode` وبديله المُدار من المسؤول، التحديث والإزالة.
- [docs/USER-GUIDE.md](docs/USER-GUIDE.md) — سير العمل داخل Premiere خطوة بخطوة.
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — اللوحة لا تظهر، الوسائط غير متصلة، الصور المصغرة، فشل التصدير، إصدارات Premiere.
