# استكشاف الأخطاء وإصلاحها — مونتاج دروس الفجر — جامع الرفاعي

> **ملاحظة صدق:** ما في هذا المستند مبني على بنية الإضافة والمسارات التي يستخدمها المُثبّت وسكربتات التطوير. **التحقق الحي داخل Premiere Pro تجربة مؤجَّلة إلى خطوة اختبار منفصلة.** عند مواجهة رسالة غير مذكورة هنا، اجمع المعلومات في القسم الأخير وأرفقها بتقرير المشكلة.

## 1. اللوحة لا تظهر في Premiere Pro

اتبع الترتيب:

1. **أعد تشغيل Premiere كاملًا** (أغلقه وأعد فتحه). لا يكتشف CEP الإضافات الجديدة إلا عند الإقلاع.
2. في Premiere 2022 وما بعده يكون مكان الإضافات: **Window > Extensions (Legacy)** (وليس Window > Extensions). ابحث بينها عن **«مونتاج دروس الفجر — جامع الرفاعي»**.
3. تحقق من وجود ملف الإضافة:
   ```powershell
   Test-Path "$env:APPDATA\Adobe\CEP\extensions\com.fajrmontage.panel\CSXS\manifest.xml"
   ```
   يجب أن يكون `True`. إن كان `False` فأعد التثبيت (المُثبّت أو `tools\install-dev.ps1`). لاحظ أن المجلد يجب أن يحتوي `CSXS` مباشرة، لا مجلدًا متداخلًا مثل `com.fajrmontage.panel\com.fajrmontage.panel\CSXS`.
4. تحقق من مفاتيح تمكين CEP (القسم 2 أدناه).
5. أعد فحص إصدار Premiere (القسم 6): هذا الإصدار يستهدف Premiere 2022–2025 (CEP 9–12).
6. راجع سجلات CEP إن وُجدت: ملفات مثل `csxs9.log` .. `csxs12.log` في `%TEMP%` (تُكتب إذا كان التسجيل `LogLevel` مفعّلًا في manifest). ابحث فيها عن `com.fajrmontage.panel` وعن كلمة `error`.
7. جرّب إعادة التثبيت المطوّر:
   ```powershell
   powershell -ExecutionPolicy Bypass -File tools\install-dev.ps1
   ```
   ثم أعد تشغيل Premiere.

## 2. تمكين CEP: `PlayerDebugMode`

الإضافة غير موقّعة رقميًا؛ لذلك لا يحمّلها Premiere ما لم يكن `PlayerDebugMode = "1"` (نص) تحت `HKCU\Software\Adobe\CSXS.9` .. `CSXS.12`.

فحص القيم:

```powershell
foreach ($v in 9..12) {
    $k = "HKCU:\Software\Adobe\CSXS.$v"
    $p = Get-ItemProperty -Path $k -Name PlayerDebugMode -ErrorAction SilentlyContinue
    if ($p) { "$k = " + $p.PlayerDebugMode } else { "$k = (غير موجود)" }
}
```

كتابة القيم يدويًا (نفس ما يفعله المُثبّت و `install-dev.ps1`):

```powershell
foreach ($v in 9..12) {
    $k = "HKCU:\Software\Adobe\CSXS.$v"
    New-Item -Path $k -Force | Out-Null
    New-ItemProperty -Path $k -Name PlayerDebugMode -Value '1' -PropertyType String -Force | Out-Null
}
```

**المقايضة الأمنية:** ما دامت القيمة `"1"` مفعّلة يقبل Premiere تحميل أي إضافة CEP غير موقّعة في مجلدات المستخدم، وليس فقط هذه الإضافة. لا تتركها مفعّلة على جهاز لا تثق بمحتوى مجلد الإضافات فيه. للحذف: احذف القيمة `PlayerDebugMode` من المفاتيح أعلاه، أو شغّل `tools\uninstall-dev.ps1 -RemoveDebugMode`. مُثبّت الإضافة يحذفها تلقائيًا عند إزالة التثبيت. التفاصيل والبديل المُدار من المسؤول في `INSTALL.md` (القسم 5).

## 3. الوسائط غير متصلة (Media Offline) / مسار المكتبة

المسار المتوقع للمكتبة: `Documents\Fajr Montage\Library` (أي `{userdocs}\Fajr Montage\Library`).

```powershell
$lib = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Fajr Montage\Library'
Test-Path (Join-Path $lib 'library.json')
Test-Path (Join-Path $lib 'media\intro\intro.mp4')
Test-Path (Join-Path $lib 'media\outro\outro.mp4')
```

- إن كان أي منها `False`: أعد تشغيل المُثبّت أو `tools\install-dev.ps1` (بدون `-SkipLibrary`). لا تحذف مكتبتك يدويًا قبل ذلك.
- **نسخ Documents إلى OneDrive:** `Documents` في Windows هو المجلد الفعلي (وقد يكون داخل OneDrive). إن كان لديك مجلد `Fajr Montage` في مكان آخر فلا تنقل `Library` إليه؛ ثبّت الإضافة من جديد.
- **لا تُعِد تسمية أو نقل** ملفات المكتبة (`intro.mp4`، `outro.mp4`، مجلدات `assets`، `hub-data`، `library.json`). الإضافة تعتمد على هذه الأسماء.
- إن ظهرت **Media Offline** داخل Premiere لمشروع قديم: غالبًا نُقلت ملفات المكتبة بعد إنشاء المشروع. أعد المكتبة إلى مسارها، أو استخدم **Link Media** في Premiere لإعادة ربطها. المشاريع التي أنشأتها أنت لا يحذفها شيء.
- رسالة «لا توجد بيانات/أيام»: تحقق من وجود `Library\hub-data\app-data.json` (يأتي ضمن المكتبة).

## 4. توليد الصور المصغرة (Thumbnails)

مولّد الصور المصغرة محلي بالكامل (لا يحتاج إنترنت): خطوط Hacen Algeria وطبقات المواد وصورة الخلفية تُقرأ من مكتبة الإضافة نفسها.

- تحقق من وجود ملفات المولّد داخل مجلد الإضافة:
  ```powershell
  $ext = "$env:APPDATA\Adobe\CEP\extensions\com.fajrmontage.panel"
  Test-Path "$ext\js\vendor\fajr-thumbnails.js"
  Test-Path "$ext\assets\generator\fonts\HacenAlgeriaHD.ttf"
  Test-Path "$ext\assets\generator\img\bg.webp"
  ```
  إن كان أحدها `False` فنسخة الإضافة ناقصة: أعد التثبيت.
- إن خرج النص العربي في الصورة بأحرف غير موصولة أو مربعات: غالبًا ملفات الخطوط ناقصة/تالفة → أعد التثبيت.
- التوليد يتم بـ Canvas/Promise محليًا؛ الصورة الواحدة بحجم 1920×1080 قد تحتاج لحظة. احفظ المشروع، أغلق اللوحة وأعد فتحها، ثم أعد المحاولة.
- بعض المواد (مثل «أصول» و«نحو» و«تصوف») تعتمد على طبقة/خلفية عامة بحسب ما توفره المكتبة؛ لا تعدّل ملفات `assets\generator` يدويًا.
- إن استمر الفشل فالتفاصيل في سجل اللوحة (Console) أو سجلات CEP؛ أرفق نص الخطأ في تقريرك.

## 5. فشل التصدير

- **تأكد من مجلد التصدير:** هل المجلد المختار موجود ويمكن الكتابة فيه؟ جرّب `Test-Path "<المسار>"`. في أول تصدير تُطلب منك اللوحة اختيار المجلد.
- **هل التسجيل موجود فعلًا على مسار المحتوى المختار (V1–V4)؟** لا تصدّر سيكوينس فارغًا أو بمسار محتوى مختلف عن الخيار المحدد في اللوحة.
- **المساحة والمسار:** تأكد من وجود مساحة كافية على القرص، وأن المسار ليس طويلًا جدًا (احتفظ بمجلدات التصدير على قرص محلي، لا داخل مجلدات OneDrive متزامنة أثناء الكتابة إن أمكن).
- **الملف مقفل:** أغلق أي مشغّل فيديو أو نافذة معاينة تفتح الملف الهدف من التصدير.
- **قبل إعادة التصدير:** إن كان الملف الناتج موجودًا من محاولة سابقة فانسخه جانبًا إن أردت الاحتفاظ به؛ إعادة التصدير إلى نفس الاسم قد تستبدله.
- **إعداد التصدير:** إشارة مكتبة الصادرات في `Library\library.json` هي `library\presets\default.epr`؛ إن لم يكن ملف الإعداد موجودًا في مكتبتك فحدّث التثبيت (أو أبلغ عن ذلك). تحقق:
  ```powershell
  Test-Path (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Fajr Montage\Library\presets\default.epr')
  ```
- **اعزل المشكلة عن اللوحة:** صدّر السيكوينس يدويًا من Premiere (Ctrl+M أو Adobe Media Encoder). إن نجح التصدير اليدوي فالخطأ في اللوحة أو إعدادها؛ إن فشل فهو في Premiere/التسلسل/الترميز.
- **وسائط غير متصلة أثناء التصدير:** راجع القسم 3 أولًا.
- **الاستعادة:** احفظ المشروع كنسخة (Save As) قبل إعادة المحاولة، واستخدم Ctrl+Z لإلغاء أي ترتيب غير مرغوب.

## 6. إصدارات Premiere Pro

هذا الإصدار يستهدف **Premiere Pro 2022–2025 (22.x–25.x، أي CEP 9–12)**، ويكتب المُثبّت مفاتيح `PlayerDebugMode` للمفاتيح `CSXS.9` حتى `CSXS.12` لتغطية كل منها.

| الإصدار | سنة | الحالة في هذا الإصدار |
|---|---|---|
| Premiere Pro 22.x | 2022 | مستهدف (CEP من ضمن 9–12) |
| Premiere Pro 23.x | 2023 | مستهدف |
| Premiere Pro 24.x | 2024 | مستهدف |
| Premiere Pro 25.x | 2025 | مستهدف |
| إصدارات 2021 أو أقدم | ≤ 21 | غير مستهدفة |
| Beta | — | غير مستهدفة؛ قد تستخدم رقم CSXS أحدث من 12، وعندها يلزم تفعيل `PlayerDebugMode` إضافي من الإصدار الأعلى (غير مغطى هنا) |

> الأسماء/الأرقام أعلاه تغطية مقصودة، وليست ادعاءً باختبار كل إصدار على حدة؛ الاختبار الحي لكل إصدار بند اختبار منفصل.

## 7. PowerShell والتشفير

- شغّل السكربتات بالصيغة المعتادة: `powershell -ExecutionPolicy Bypass -File tools\install-dev.ps1` (لا تحتاج تغيير سياسة التنفيذ الدائم).
- السكربتات وملف `installer\fajr-montage.iss` محفوظة بترميز UTF-8 مع BOM حتى تظهر النصوص العربية صحيحة في PowerShell 5.1 وفي Inno Setup 6.
- إن ظهرت العربية في نافذة PowerShell كرموز غريبة فالمشكلة في خط/ترميز الطرفية: استخدم Windows Terminal أو PowerShell مع خط يدعم العربية. التثبيت نفسه لا يتأثر.

## 8. ماذا تُرفق في تقرير المشكلة؟

- إصدار Premiere Pro (Help > About) ونظام Windows.
- خرج فحص المسارات في القسمين 1 و3 والقيم في القسم 2.
- الخطوة التي فشلت والنص الحرفي للرسالة (أو الصورة).
- أحدث ملف `csxs*.log` من `%TEMP%` إن وُجد، وأي خطأ من Console اللوحة.
- هل نجح التصدير اليدوي من Premiere؟

## 9. حالة التحقق

لم يُنفَّذ بعد: تشغيل حقيقي للوحة داخل Premiere 2022–2025، التصدير الفعلي، توليد الصور المصغرة داخل Premiere، وتشغيل المُثبّت دون مراقبة. المنفَّذ آليًا: تحليل سكربتات PowerShell، تصريف `installer\fajr-montage.iss` بـ ISCC 6، وفحوصات Node على المكتبة.
