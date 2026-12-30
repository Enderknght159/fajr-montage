# UI notes: مونتاج دروس الفجر (CEP panel)

## Hallmark stamp (first lines of `css/app.css`)

```
/* Hallmark · shape: app screen · genre: editorial · theme: custom · brand: fajr-hub
 * paper: cream #f2ecdf and paper #fffdf8 · accent: emerald #008053, deep #006843, gold #c9ab5f · display: Hacen Algeria HD · body: Hacen Algeria
 * chrome: none; single top bar holding emblem, title, subtitle, date, export folder and a settings disclosure · signature: five-part lesson timeline strip · states: loading, empty, error, full, busy
 * axes: light/display-heavy/cool · posture: restrained · contrast: pass · v2.0.0 */
/* Hallmark · pre-emit critique: P5 H4 E5 S5 R4 V3 · weakest: V, a single-purpose docked panel for one mosque; led with the lesson timeline strip as the signature instead of a card grid */
```

## Screen

- Scope: app screen (`--scope app`). No hero, no marketing sections, no sidebar. One top bar: emblem, «مونتاج دروس الفجر», «جامع الشيخ عبد الكريم الرفاعي», then a toolbar with date input + «اليوم», export folder value + «اختيار المجلد», and a compact `<details>` «إعدادات السيكوينس» holding the V1..V4 content-track select and the preset path.
- One container: `.app` capped at 720px and centred on cream; full width from 320px to 720px (docked panel range). Two-column toolbar at 620px and up.
- Worklist: rows grouped by subject under a tinted subject band (h3) with a count, hairline-separated rows (no cards): 16:9 thumb, title, status label, subject + lesson, reciter/book, sequence name, export path with «نسخ», timeline strip, error line when present, actions. The active row gets gold tint and an emerald inset stripe.
- Signature: the five-part lesson timeline strip (RTL order: مقدمة، ثمبنيل أول، المقطع، ثمبنيل أخير، أوترو).
  - `new`: all five segments dashed and muted; content grows to 76%.
  - `sequence`: thumbs solid gold-soft, content solid green tint (68%), intro/outro still dashed (not arranged yet, 9% each).
  - `arranged` and `exported`: intro/outro solid emerald-deep (11%), thumbs solid gold (7%), content 60%.
  - Only «المقطع» is printed inside its segment; the other segment names are carried by `title` and the strip's `aria-label` («شريط الدرس: مقدمة، ثمبنيل أول، المقطع، ثمبنيل أخير، أوترو») because the labels cannot fit at 320 to 720px.
- Status is text only, no dots: جديد، السيكوينس جاهز، مرتّب، تم التصدير، خطأ.
- Thumb: real 16:9 `<img>` when `thumbUrl` exists; otherwise a 16:9 text placeholder «الثمبنيل يُولَّد عند التجهيز» (no drawn illustration).

## Controller contract and actions

- `window.Fajr.ui = { mount(root, { mock }) }`; auto-mounts the first `[data-fajr-app]` on load. Uses `window.Fajr.controller` when present; falls back to the built-in mock when the controller is absent, `window.FAJR_MOCK` is true, or the URL has `?mock=1`.
- Methods called: `init`, `refresh`, `setDate`, `addManualLesson({subjectKey, lessonNo, title, bookTitle})`, `removeManualLesson`, `prepareLesson`, `arrangeLesson`, `exportLesson`, `chooseExportRoot`, `setContentTrack`, `openExportFolder` (only if present), `getSnapshot`, `onChange`.
- Row actions: new -> «جهّز السيكوينس» (primary); sequence -> «رتّب المقدمة والنهاية» (primary); arranged -> «تصدير» (primary) + «إعادة الترتيب»; exported -> «تم التصدير» label + «تصدير مرة أخرى» + «فتح مجلد التصدير» (labelled as a folder action because `openExportFolder` is global, not per row); manual rows add quiet «حذف الدرس اليدوي».
- While busy every control is disabled and the running control shows its own label: «جارٍ تجهيز السيكوينس…», «جارٍ ترتيب المقدمة والنهاية…», «جارٍ التصدير…», «جارٍ حذف الدرس…», «جارٍ اختيار المجلد…», «جارٍ التحديث…», «جارٍ فتح المجلد…», «جارٍ إضافة الدرس…», «جارٍ التحميل…».
- Focus returns to the same control (or the row's first enabled action) after each re-render. Copy uses `navigator.clipboard` with an `execCommand('copy')` fallback.

## Scripts

- `index.html`: `js/vendor/fajr-thumbnails.js`, `js/cep.js`, `js/generator.js`, `js/controller.js`, `js/ui.js` (classic scripts, no modules, no external requests, local CSS and brand assets only).
- `mock.html`: CSS + `js/ui.js` only, sets `window.FAJR_MOCK = true`; works before the other scripts exist.

## States and how to see them

| State | Mock URL | Shows |
| --- | --- | --- |
| full | `mock.html` | 5 rows (exported, error, active arranged, sequence, new) + manual row added at runtime; sessions for today, 2 rows for yesterday, empty for any other date |
| empty | `mock.html?state=empty` | empty title + explanation + open «إضافة درس يدوي» disclosure |
| error | `mock.html?state=error` | source-failed banner with «إعادة المحاولة» (retry calls `refresh`) + empty block + manual add form |
| loading | `mock.html?state=loading` | three skeleton rows in the table shape, pulsing, static under reduced motion |
| cache | `mock.html?state=cache` | full rows + quiet «معروضة نسخة محفوظة» note |

The add form validates on submit (subject + positive integer lesson number), sets `aria-invalid`, shows the error line and focuses the lesson number; a valid submit calls `addManualLesson` and the new row is the only success signal (no toast). Typed values survive busy re-renders; changing the date resets the draft.

## Verification

- `node --check extension/js/ui.js` -> exit 0.
- `node C:\Users\HADI\.config\opencode\skills\hallmark\scripts\sloplint.mjs extension\index.html --scope app --render --url http://127.0.0.1:8765/mock.html` -> `sloplint: clean. 0 FAIL, 0 REFLEX, 0 WARN across 1 file(s) and 1 URL(s).` Render tier produced 10 screenshots (1280x800, 1440x900, 1920x1080, 1440 full, 375 full for the file and the URL); the local server was stopped afterwards. No waivers needed.
- One earlier run reported a single FAIL (24a `margin-top: -2px` on `.select-wrap::after`); fixed with `calc(-1 * var(--space-3xs))`.
- Headless Chrome checks on `mock.html` at 375px and 720px: all five states render with zero page errors, zero failed requests and no horizontal scroll (`scrollWidth == innerWidth`), and all three Hacen faces load. Interaction run at 720px: prepare -> busy label + strip `sequence` -> «السيكوينس جاهز»; arrange -> «مرتّب» + «تصدير»/«إعادة الترتيب»; export -> «تم التصدير» + «تصدير مرة أخرى»/«فتح مجلد التصدير»; focus lands on `export:<key>`; settings disclosure + track select work; date change to an empty day; invalid add focuses `fajr-add-no`; valid add creates `manual-<date>-<subject>-<n>`; remove deletes it; «اليوم» restores today's 5 rows.
- Real controller: when `index.html` was rendered via `file://` after `js/controller.js` landed, its `init()` failed outside Premiere (missing `window.cep_node.require`) and the UI showed the error banner with that message, «إعادة المحاولة», the subject list from `getSnapshot()` and the manual-add form. Inside Premiere the same path should fill with real rows.

## Limits and notes

- Classic Chromium safe: no ES modules, no frameworks, no `:has`, container queries, CSS nesting or `color-mix`, no external network assets or libraries, inline SVG only as mock thumbnail data URIs.
- Brand assets copied from fajr-hub into `assets/brand/`: `emblem.png`, `HacenAlgeriaHD.ttf`, `HacenAlgeria.ttf`, `HacenAlgeria-Bold.ttf`. Palette, radii and fonts follow `fajr-hub/assets/css/app.css`; muted ink and the focus gold were darkened to clear 4.5:1 / 3:1 contrast.
- `sloplint --render` writes screenshots to `extension/.hallmark/shots/`; that folder is generated output and was removed after the run (listed in the root `.gitignore`).
- Mock rows (subjects, lesson titles, paths under `D:\Fajr\Exports`, dates) are placeholders for the demo only.
