# Fajr Montage — Asset Library & Thumbnail Generator

Everything the extension needs at runtime lives inside this project; nothing is imported from
`fajr-hub` or from the user's assets folder at runtime. `library/library.json` is the single
manifest that maps the 7 Hub subjects to their library files and timing defaults.

## Layout

```
library/
  library.json                  manifest (version, defaults, media, generator, subjects)   6.9 KB
  media/
    intro_outro.mp4             original master, 23.976 fps, 499 frames, 20.81 s        25.54 MB
    intro/intro.mp4             intro: 317 real + 30 tail handle frames (347 f, 11.57 s)  3.57 MB
    outro/outro.mp4             outro: 30 head handle + 256 real frames (286 f, 9.53 s)  2.75 MB
  assets/
    overlays/<key>.png          7 transparent overlays (1920x1080)                    46–51 KB each
    logos/<key>.png             7 lesson logos (PNG, ~513–853 x 337)                 119–126 KB each
    thumbs/<key>.png            4 base thumbnails (1920x1080): tafsir, hadith, fikh, term  ~1.9 MB each
    branding/jamia-logo.png     "شعار الجامع" (625x625), extra brand mark, not a subject 41 KB
  hub-data/app-data.json        snapshot of fajr-hub/data/app-data.json              732 KB

extension/
  js/vendor/fajr-thumbnails.js  GENERATED classic-script (IIFE) build of fajr-hub/assets/js/thumbnails.js
  js/generator.js               CEP bridge: window.Fajr.generator (preload / preview / ensureThumbnail)
  assets/generator/
    fonts/HacenAlgeriaHD.ttf, HacenAlgeria.ttf, HacenAlgeria-Bold.ttf
    thumbs/tafsir.webp, hadith.webp, fikh.webp, term.webp, sufi.webp, nahw.webp   (~1.1 MB each)
    img/bg.webp                   background for the generic (non-plate) card
```

Totals: `library/` **40.62 MB** (42,593,071 bytes, 24 files) · `extension/assets/generator/` **7.82 MB**.

Deliberately **not** bundled (forbidden inside `library/`): `ثمبينلات دروس الفجر.psd` (461 MB),
`ترقيم دروس الفجر.xlsx`, all `.drp` project files, the `.lnk` shortcut and `desktop.ini`.
The build aborts if any of these extensions or names appear under `library/`.

### Subject map (Hub keys are kept identical)

| key | sequenceLabel | Hub display name | overlay | logo | baseThumb | generatorSubjectKey |
|---|---|---|---|---|---|---|
| tafsir | تفسير | التفسير | overlays/tafsir.png | logos/tafsir.png | thumbs/tafsir.png | tafsir |
| hadith | حديث | الحديث | overlays/hadith.png | logos/hadith.png | thumbs/hadith.png | hadith |
| fikh | فقه | الفقه | overlays/fikh.png | logos/fikh.png | thumbs/fikh.png | fikh |
| term | مصطلح | مصطلح الحديث | overlays/term.png | logos/term.png | thumbs/term.png | term |
| sufi | تصوف | التصوف | overlays/sufi.png | logos/sufi.png | — (none shipped) | sufi |
| nahw | نحو | النحو | overlays/nahw.png | logos/nahw.png | — (none shipped) | nahw |
| usul | أصول | أصول الفقه | overlays/usul.png | logos/usul.png | — (none shipped) | usul |

Source names in `عناصر درس الفجر`: `عناصر <مادة>.png`, `شعار درس <مادة>.png`,
`ثمبنيل <مادة>.png` (only التفسير, الحديث, الفقه, المصطلح exist), plus `intro_outro.mp4`
and `شعار الجامع.png`. In the library they are stored under ASCII names (`<key>.png`).

## Video timing defaults

All subjects use the same sequence (`library.json` → `defaults`, also repeated per subject):

| value | frames @ 30 fps | seconds |
|---|---|---|
| `introFrames` | 317 | 10.566667 | usable intro frames placed at the content start (tail handle unused) |
| `outroFrames` | 256 | 8.533333 | real outro frames; the placed outro block is `outroFrames + outroSourceInFrames` = 286 |
| `frontCardFrames` | 510 | 17.0 | **total** start-card length (starts under the intro) |
| `frontGapFrames` | 45 | 1.5 | content-only gap after the start card before the overlay |
| `endGapFrames` | 45 | 1.5 | content-only gap after the overlay before the end card |
| `endCardFrames` | 180 | 6.0 | end-card lead BEFORE the content ends; the outro block (286) is added after it → total 466 |

Approved layout: V4 = intro `[S, S+317]` + outro block `[E, E+286]`; V3 = cardStart
`[S, S+510]` → 45f gap → overlay `[S+555, E−225]` → 45f gap → cardEnd `[E−180, E+286]`.
Minimum content = 780 fixed overhead + 60 overlay (two 30f transitions) = **840 frames (28 s)**;
shorter content is refused with `CONTENT_TOO_SHORT` before any change.

Output format: 1920x1080, 30 fps CFR, H.264 High yuv420p, AAC 48 kHz stereo.

### intro_outro.mp4 split

The master is 1920x1080, 23.976 fps (`24000/1001`), 499 frames, 20.812 s, H.264 + AAC.
It fades in, holds the green dome emblem, then reverses out — there is no hard visual cut, so
the split uses the sample project's timings (`project sample/مونتاج دروس الفجر.prproj`, 30 fps
sequence; 254016000000 ticks/s):

* **intro.mp4** — source 0.000000 s → 10.566667 s (sample clip InPoint `0`, OutPoint `2684102400000`
  = 317 frames), re-encoded to 30 fps → **317 frames**, 10.566667 s. Starts blank/fading in, ends on the full emblem.
* **outro.mp4** — source 12.266667 s → 20.800000 s (sample clip InPoint `3115929600000`,
  OutPoint `5283532800000` = 256 frames), re-encoded to 30 fps → **256 frames**, 8.533333 s.
  Starts on the full emblem, fades out to blank.

Both were re-encoded with `ffmpeg -i intro_outro.mp4 -ss <in> -t <dur> -vf fps=30,scale=1920:1080
-c:v libx264 -preset medium -crf 18 -c:a aac -b:a 192k -ar 48000 -ac 2 -movflags +faststart`.
The original `intro_outro.mp4` is kept untouched under `library/media/`.
If `ffmpeg` is missing, the build keeps the original, writes `media.intro/outro` as `pending`
with the default frame counts and points subjects at the original; `docs`/build log record it.

## Rebuild / sync commands

Run from the project root (Node >= 20; ffmpeg/ffprobe required only for the video split).

```powershell
# Generator only: fonts, 6 plates, bg.webp, hub data snapshot, and the vendored IIFE engine
node tools/sync-hub.mjs [--hub <fajr-hub path>]

# Full library: copy overlays/logos/thumbs, keep original video, split intro/outro, sync hub,
# then write library/library.json. Idempotent — unchanged files are left alone.
node tools/build-library.mjs [--assets <asset dir>] [--hub <fajr-hub path>] [--force]

# Self-checks (library.json, assets, forbidden files, vendor purity, generator syntax, ffprobe)
node tools/test-library.mjs
```

* `--assets` defaults to `%FAJR_ASSETS%` or `C:/Users/HADI/Work/Al-Refa3i/مونتاج دروس الفجر/عناصر درس الفجر`.
* `--hub` defaults to `%FAJR_HUB%` or `C:/Users/HADI/Work/Al-Refa3i/fajr-hub`.
* `--force` re-encodes intro/outro and re-copies the original video.
* `build-library.mjs` calls `syncHub()` from `tools/sync-hub.mjs`, so both stay in step.
* `tools/sync-hub.mjs` regenerates `extension/js/vendor/fajr-thumbnails.js` from the Hub's
  `assets/js/thumbnails.js`: it strips `export`, swaps `ASSET_BASE` to
  `../../assets/generator/` (resolved from `document.currentScript.src`, `__dirname` in Node, or
  `location.href`), wraps in an IIFE and appends the `window.FajrThumbnails` / `module.exports`
  footer. Rendering code, coordinates, `LAYOUT`/`PLATE` and colours are copied verbatim. If the
  Hub source shape changes, the transform throws instead of silently drifting. **Do not edit the
  vendor file by hand.**

## library.json summary

* `version` `1.0.0`, `generatorVersion` `1.0.0`.
* `defaults` — fps/width/height, the timing frame counts (`introFrames`, `outroFrames`, `frontCardFrames`, `frontGapFrames`, `endGapFrames`, `endCardFrames`), handle offsets, and `introSource` / `outroSource` ranges.
* `media.original|intro|outro` — path, source range, usable `frames` (317 / 256), fps,
  duration, codecs, audio, `sizeBytes`, plus handle metadata: `totalFrames` (347 / 286),
  `handleFrames` (30), `handleHeadFrames`/`handleTailFrames`, `sourceInFrames` (0 for intro,
  30 for outro), `fileDurationSec`. The file `intro.mp4` = 317 real frames + 30 cloned tail
  handle frames; `outro.mp4` = 30 cloned head handle frames + 256 real frames. `defaults`
  carries `handleFrames`, `introSourceInFrames: 0`, `outroSourceInFrames: 30`; the panel sends
  the two offsets to the host. The host trims the intro to `[0, 317]` (the 30 tail handle
  frames stay unused) and places the **whole outro block** `[0, 286]` starting at the content
  end: its 30 head handle frames are the first second of the placed clip and carry the
  incoming fade-in Cross Dissolve over the end card underneath. The end card starts 180 frames
  before the content ends and stretches under the whole outro to `E + 286`.
* `generator` — `name`, `version`, `source` (hub path), `vendor`, `api`, `assetsBase`,
  `fonts[]`, `plates{}` (6 keys, no usul), `baseImage`, `output` (1920x1080 `image/png`).
* `hubData` — `path`, `generatedAt`, `counts` (days 325, active_days 247, lessons 748, sermons 62, fatwas 160).
* `exportPreset` — `{ "path": "library/presets/default.epr", "status": "ready" }`. The `.epr` is
  bundled by `tools/build-templates.py`; `build-library.mjs` never creates or overwrites it.
* `subjects[]` — 7 entries: `subjectKey`, `generatorSubjectKey`, `sequenceLabel`, `hubName`,
  `book`, `overlay`, `logo`, `baseThumb` (or `null`), `intro`, `outro`, and the six timing frame counts.

Paths in `library.json` are project-root-relative with forward slashes.

## Generator API (CEP / Chromium)

Load order in the extension page (classic `<script>` tags, no bundler, no ESM):

```html
<script src="js/vendor/fajr-thumbnails.js"></script>
<script src="js/generator.js"></script>
```

### `window.FajrThumbnails` (vendor)

Hub-compatible pure engine: `SUBJECTS` (7 entries: `key`, `name`, `book`, `hasPlate`),
`filenameFor({subjectKey, dateISO})`, `preload()`, `renderThumb(canvas, {subjectKey, lessonNo,
dateISO, bookTitle, scale})`, `renderToBlob(opts)`. In Node, `require(vendor)` returns the same
object. `filenameFor` uses the Hub display name: `tafsir` + `2026-12-30` → `التفسير_30-12-2026.png`;
`term` → `مصطلح الحديث_30-12-2026.png`; `usul` → `أصول الفقه_30-12-2026.png` (unknown key →
`ثمبنيل_<date>.png`). Subject keys: `tafsir, hadith, fikh, term, sufi, nahw, usul`.

### `window.Fajr.generator` (`extension/js/generator.js`)

| member | signature | behaviour |
|---|---|---|
| `preload` | `preload() -> Promise<void>` | Injects `@font-face` for the 3 Hacen Algeria fonts (from `extension/assets/generator/fonts/`) and loads the 6 plate WebPs + `img/bg.webp` once; later calls reuse the promise. Rejects with a bilingual error; the cached promise resets on failure so a retry is possible. |
| `preview` | `preview({subjectKey, lessonNo, dateISO, bookTitle?}) -> Promise<string>` | Renders at `scale: 1` (1920x1080 canvas), returns the PNG as a `data:image/png;base64,…` URL. Never touches the disk. |
| `ensureThumbnail` | `ensureThumbnail({subjectKey, lessonNo, dateISO, bookTitle?, cacheDir?}) -> Promise<{ok, filename, path, dataUrl}>` | Renders, then — when `cacheDir` is given — writes `<cacheDir>/<filename>` with Node `fs` using `FajrThumbnails.filenameFor`, creating `cacheDir` if needed, and returns the absolute `path`. Without `cacheDir` it skips writing and returns `path: null`. |

`bookTitle` is optional: when omitted (or equal to the subject's default book after Hub
normalisation) the subject's prebuilt plate is drawn; any other title switches to the generic
plate on `img/bg.webp` (usul always uses the generic plate — it has no plate image).

Node access: `window.cep_node.require` is preferred, then `window.require`, then a bare `require`.
If none exists, `ensureThumbnail` with a `cacheDir` rejects with a readable message
(`Node.js غير متاح … / Node.js is unavailable …`) instead of silently skipping the file.

Error messages are bilingual Arabic/English and thrown as rejected promises: engine not loaded
(`محرّك الثمبنيلات غير محمّل`), unknown subject (`مادة غير معروفة`), bad date
(`صيغة التاريخ غير صحيحة`, expects `YYYY-MM-DD`), missing `lessonNo`
(`رقم الدرس (lessonNo) مطلوب`), preload failure (`تعذّر تحميل خطوط أو صور…`), render/encode
failure (`تعذّر رسم الثمبنيل`, `بيانات PNG غير صالحة`), save failure (`تعذّر حفظ الثمبنيل في …`).

Example (inside the CEP panel, after both scripts have loaded):

```js
const res = await window.Fajr.generator.ensureThumbnail({
  subjectKey: 'tafsir',
  lessonNo: 12,
  dateISO: '2026-12-30',
  cacheDir: 'C:/Users/HADI/AppData/Local/Temp/fajr-thumbs',
});
// res = { ok: true, filename: 'التفسير_30-12-2026.png', path: '...\\التفسير_30-12-2026.png', dataUrl: 'data:image/png;base64,...' }
```

## Verification

`node tools/test-library.mjs` (Node built-in test runner) checks: metadata/defaults,
all 7 subjects mapped, every referenced asset present and binary-valid (PNG/WebP/TTF),
no forbidden files and total size < 80 MB, vendor is a classic script equal to the Hub
transform, pure exports (`SUBJECTS` length 7, `filenameFor` samples), `generator.js` compiles
and exposes the namespace and validation errors, generator fonts/plates/bg exist, and (when
`ffprobe` is installed) intro/outro files are 347 / 286 frames (317 / 256 usable + 30 handle frames each), 30 fps, 1920x1080, H.264/AAC 48 kHz.
