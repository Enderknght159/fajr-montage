# CONTRACT — Fajr Montage panel (CEP shell · controller · host bridge)

Single source of truth for the runtime wiring of the Premiere Pro panel
«مونتاج دروس الفجر — جامع الرفاعي». Files covered: `extension/CSXS/manifest.xml`,
`extension/js/cep.js`, `extension/js/controller.js`, `extension/host/fajr_host.jsx`,
`library/library.json`. Verified by `node tools/test-core.mjs` (14 tests, all passing) against a
mocked host/generator; live Premiere behaviour is still a separate deferred test (see `HOST.md`).

## 1. Manifest (`extension/CSXS/manifest.xml`)

| Field | Value |
|---|---|
| `ExtensionManifest Version` | `7.0` |
| Bundle / Extension id | `com.fajrmontage.panel` / `com.fajrmontage.panel.panel` |
| Host | `PPRO` `[22.0,99.9]` (Premiere Pro 2022 v22 and newer) |
| Runtime | `CSXS` `11.0` (loads on CEP 11 = 2022/23 and CEP 12 = 2024/25) |
| Main path | `./index.html` (classic `<script>` tags only, no ES modules) |
| CEF | `--enable-nodejs`, `--mixed-context` |
| UI | `Panel`, menu «مونتاج دروس الفجر — جامع الرفاعي», size 420×760, min 360×560 |

Script load order in `index.html`: `js/vendor/fajr-thumbnails.js` → `js/cep.js` →
`js/generator.js` → `js/controller.js` → `js/ui.js`.

## 2. `window.Fajr.cep` (`extension/js/cep.js`)

| Member | Behaviour |
|---|---|
| `nodeRequire(id)` | Node `require` via `window.cep_node.require`, then `window.require`, then bare `require`. If none: Arabic error «Node.js غير متاح داخل Premiere Pro…». |
| `fs()`, `path()`, `os()`, `process()` | Node modules / process object. |
| `sha1(text)`, `randomHex(bytes)` | Hex SHA-1 / random bytes (Node `crypto`). |
| `paths` | `{extensionRoot, appData, cache, state, temp, libraryDir, installedLibraryDir, devLibraryDir, hostScriptPath, snapshot}`. `appData = %LOCALAPPDATA%\FajrMontage`; `cache/state/temp` are its subfolders; `libraryDir` = installed `Documents\Fajr Montage\Library` when it has `library.json`, else dev `<root>\library`; `hostScriptPath = <extensionRoot>\host\fajr_host.jsx`; `snapshot = <extensionRoot>\data\hub-data.snapshot.json`. |
| `readJson(file, fallback)` | Parsed JSON (BOM stripped) or `fallback` when missing/corrupt. |
| `writeJson(file, value)` | Creates folders, writes UTF-8 JSON (no BOM) to a temp sibling then renames over the target (copy+unlink fallback). |
| `readText`, `writeText`, `mkdirp`, `exists`, `isDir`, `unlink`, `copy`/`copyFile` | Plain Node fs wrappers. |
| `move(src, dest, overwrite)` | Move; existing dest → error unless `overwrite` (then `replaceFile`). Cross-device falls back to copy+delete. |
| `replaceFile(src, dest)` | Moves an existing `dest` to `dest.bak-<ts>-<hex>`, moves `src` in, restores the backup on failure, deletes the backup on success. |
| `toFileUrl(absPath)` | `file:///C:/…` with `encodeURI` (for `<img src>`). |
| `asciiTempDir()` | `paths.temp` when it is pure ASCII, else `os.tmpdir()/FajrMontage` (or `C:\Temp\FajrMontage`). Used for every path handed to ExtendScript. |
| `chooseFolder({initialDir,title})` | Native Windows `FolderBrowserDialog` via `powershell.exe -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -EncodedCommand <utf16le base64>`, output forced to UTF-8. Resolves the chosen path or `null` on cancel; rejects with Arabic error. Read-only. |
| `openFolder(dir)` | `explorer.exe <dir>` detached; `false` when the folder is missing. |
| `fetchJson(url, timeoutMs=12000, options)` | Node `https`/`http` GET, follows up to 5 redirects (`new URL(location, target)`), 48 MB cap, `Accept: application/json`, rejects on timeout/non-2xx/bad JSON. |
| `evalHost(code, timeoutMs=30000)` | Promisified `__adobe_cep__.evalScript(code, cb)`; `timeoutMs > 0` sets a timer. |
| `loadHostScript(force)` | Reads `paths.hostScriptPath` via `fs.readFileSync` and evaluates it through `evalHost`; rejects if missing/failed. |
| `callHost(action, payload, options)` | See §4. |
| `configure({nodeRequire, cep, extensionRoot, paths})`, `applyPaths(overrides)` | Test hooks only (inject Node require / `__adobe_cep__` / temp folders). |

## 3. `window.Fajr.controller` (`extension/js/controller.js`)

Classic script; `module.exports = controller` and `.createController(windowLike)` in Node
(`createController` builds a fresh instance against an injected window-like object).

### 3.1 Public API (exactly these 13 methods)

| Method | Behaviour |
|---|---|
| `init()` | Idempotent. Busy «جارٍ تجهيز اللوحة…»: load config → library → hub data (online/cache/snapshot) → ping + listSequences. Host failure never rejects `init`; it is recorded in `host.error`. Resolves the snapshot. |
| `refresh()` | Same as init but always re-fetches hub data and re-lists sequences; on host failure keeps current snapshot with `host.connected=false` + `host.error`. |
| `setDate(dateISO)` | Validates a real calendar date `YYYY-MM-DD` (else throws «صيغة التاريخ غير صحيحة…»); sets `date`; recomputes rows without refetching. |
| `addManualLesson({subjectKey,lessonNo,title,bookTitle})` | For `state.date`. Known subject only; `lessonNo` integer > 0 (Arabic-Indic digits normalised); duplicate (auto or manual) rejected «مضاف بالفعل». Persists to `config.json`. |
| `removeManualLesson(key)` | Only keys ending `|m`; removes the matching manual entry for that date, clears its row error, persists. |
| `prepareLesson(key)` | Generate thumbnail (if missing) → `createSequence` (if sequence absent) → re-list → snapshot. |
| `arrangeLesson(key)` | Ensure thumbnail + sequence → `arrangeSequence` → state `applied[seq]={arranged:true,arrangedAt}` → re-list. Re-running re-sends `arrangeSequence` (idempotent host algorithm), never re-creates the sequence. |
| `exportLesson(key)` | Requires export root + preset → arranges first if `!arranged || !sequenceExists` → verifies sequence in fresh list → `mkdirp` export dir → `exportSequence` to ASCII temp → check size > 0 → `replaceFile` to the Arabic final path → state `exported[seq]={exportedAt,outputPath}`. On any failure the old destination is untouched and the temp file is deleted. |
| `chooseExportRoot()` | `cep.chooseFolder`; `null` (cancel) changes nothing; stores normalized `exportRoot`; when `exportPreset` is empty and the library preset exists, stores it too. |
| `setContentTrack(index)` | Integer 0–15 (0 = V1); persists `contentTrack`. |
| `openExportFolder()` | Opens `<exportRoot>\<YYYYMMDD>` if it exists, else `<exportRoot>`; error when no root/missing folder. |
| `getSnapshot()` | Pure read; builds rows live (never throws for cep/row issues; falls back to `rows: []`). |
| `onChange(cb)` | Registers a listener called with the snapshot on every emit (busy start, label changes, busy end, mutations). Returns an unsubscribe function. Listener exceptions are swallowed. |

Async methods reject (not throw synchronously) with Arabic `Error`s; `exportLesson` etc. also stamp
the message on the row (`row.error`, `status: 'error'`) until the next action for that key.
`setDate`, `addManualLesson`, `removeManualLesson`, `setContentTrack`, `openExportFolder` are
`async` too, so `await`/`.catch` works uniformly.

### 3.2 Concurrency guard

One operation at a time. Every guarded action (init, refresh, prepare, arrange, export,
chooseExportRoot) runs inside `withBusy(key, label, fn)`: if `state.busy` it rejects with
«هناك عملية جارية الآن (…). انتظر حتى تنتهي…»; otherwise sets `busy=true`, `busyKey`, `busyLabel`,
emits, and in `finally` clears them and emits again. The instant methods above reject with the same
error while busy. `init()` while init is in flight returns the same promise.

### 3.3 Snapshot

```json
{
  "date": "2026-12-30",
  "dateCompact": "20261230",
  "source": { "status": "online | cache | snapshot | error", "message": "…Arabic…" },
  "host": { "connected": true, "error": "", "appVersion": "24.0.0", "projectName": "…", "projectPath": "C:\\…\\x.prproj" },
  "exportRoot": "D:\\Fajr",
  "presetPath": "…\\library\\presets\\default.epr",
  "activeSequence": { "name": "20261230 تفسير 180" },
  "contentTrack": 0,
  "busy": false,
  "busyKey": null,
  "busyLabel": "",
  "rows": [ /* see 3.4 */ ],
  "subjects": [ { "key": "tafsir", "label": "التفسير" } ],
  "library": { "version": "1.0.0", "missing": false },
  "canExport": true
}
```

* `source.status`: `online` = fetched (also writes `cache/hub-data.json`); `cache` = cached copy;
  `snapshot` = bundled `extension/data/hub-data.snapshot.json`; `error` = nothing loadable (rows
  empty, init still resolves).
* `presetPath` = `config.exportPreset` when set, else the library preset if that file exists, else `''`.
* `canExport` = `!!exportRoot && host.connected` (preset existence is checked by `exportLesson`).
* `library.missing` = `true` when no `library.json` was found and the built-in 7-subject fallback
  mapping is in use (`version` then `''`).
* `host.error` is set whenever ping/listSequences fail; `connected:false` clears sequences.

### 3.4 Row

```json
{
  "key": "2026-12-30|tafsir|180|a",
  "date": "2026-12-30", "subjectKey": "tafsir", "subjectLabel": "التفسير", "lessonNo": 180,
  "title": "…", "bookTitle": "…", "reciter": "…",
  "sequenceName": "20261230 تفسير 180",
  "thumbFilename": "التفسير_30-12-2026.png",
  "thumbUrl": "file:///C:/…/cache/thumbs/2026-12-30/…png",
  "thumbPath": "C:\\…\\cache\\thumbs\\2026-12-30\\التفسير_30-12-2026.png",
  "exportDir": "D:\\Fajr\\20261230",
  "exportPath": "D:\\Fajr\\20261230\\20261230 تفسير 180.mp4",
  "status": "new | sequence | arranged | exported | error",
  "sequenceExists": false, "arranged": false, "exported": false, "isActive": false,
  "manual": false, "error": ""
}
```

* Rows = hub `day.lessons` (only entries with `subject` and `no > 0`) + `config.manualLessons[date]`
  not already present (dedupe on `subjectKey|lessonNo`, auto wins). If the day has no lessons only
  manual rows appear. Sorted by library subject order, then `lessonNo`, auto before manual.
  Fields from a lesson: `subject`, `no`, `topic`/`title`, `book`, `reciter`.
* `key = <date>|<subjectKey>|<lessonNo>|a` (auto) or `…|m` (manual).
* `arranged = hostSeq.arranged || hostSeq.hasManagedIntro || state.applied[seq].arranged`.
* `sequenceExists = seq` present in last `listSequences`.
* `exported = fileExists(exportPath) || (state.exported[seq] && arranged)`.
* `status` precedence: `error` (row.error non-empty) → `exported` → `arranged` → `sequence` → `new`.
* `thumbUrl` is `''` until the PNG exists in the cache; `thumbPath` is always
  `cache/thumbs/<date>/<thumbFilename>`.
* Project state is kept when the host drops mid-session (only a session that never saw a project
  path uses the `no-project` state file).

### 3.5 Naming and paths

| Item | Rule | Example |
|---|---|---|
| `sequenceName` | `YYYYMMDD` + `' '` + `sequenceLabel` + `' '` + `String(lessonNo)` (zero-trimmed Latin digits) | `20261230 تفسير 180` |
| `thumbFilename` | `window.FajrThumbnails.filenameFor({subjectKey: generatorSubjectKey, dateISO})`; fallback `Fajr.generator.filenameFor`; last resort a local copy of the same mapping (subject `label`/`hubName`, `<d>-<m>-<yyyy>.png`, `sanitizeFileName`) | `التفسير_30-12-2026.png`, `مصطلح الحديث_30-12-2026.png` |
| `exportDir` | `<exportRoot>\<YYYYMMDD>`, `''` when no root | `D:\Fajr\20261230` |
| `exportPath` | `<exportDir>\<sequenceName>.mp4`, `''` when no root | `D:\Fajr\20261230\20261230 تفسير 180.mp4` |
| thumbnail cache | `<appData>\cache\thumbs\<YYYY-MM-DD>\<thumbFilename>` | |
| host temp files | `<asciiTempDir>\fm_req_<hex>.json`, `fm_res_<hex>.json`, `fm_export_<sha1(seq)[0..12]>_<ts>.mp4` | |

### 3.6 Storage

| File | Content |
|---|---|
| `<appData>\config.json` | `{ "exportRoot": "", "exportPreset": "", "contentTrack": 0, "manualLessons": { "YYYY-MM-DD": [ { "subjectKey": "tafsir", "lessonNo": 180, "title": "", "bookTitle": "" } ] }, "schema": 1 }`. Manual lessons live here so they survive project changes. |
| `<appData>\state\<sha1(projectPath||'no-project')>.json` | `{ "applied": { "<sequenceName>": { "arranged": true, "arrangedAt": "ISO" } }, "exported": { "<sequenceName>": { "exportedAt": "ISO", "outputPath": "D:\\…mp4" } } }` |
| `<appData>\cache\hub-data.json` | Last successfully fetched hub `app-data.json`. |
| `<appData>\cache\thumbs\<date>\<file>.png` | Generated lesson thumbnails. |

`appData = %LOCALAPPDATA%\FajrMontage`. `sha1` is lowercase hex (UTF-8 input).

## 4. Host bridge — `extension/host/fajr_host.jsx`

Transport (unchanged from the original brief): the panel writes UTF-8 JSON (no BOM) to an ASCII
temp path and calls `FajrHost.handle("<reqPath>")` through `evalScript`. The host reads the request,
dispatches, writes the response JSON (UTF-8) to `request.responsePath`, and returns
`"OK" | "ERR_READ" | "ERR_PARSE" | "ERR_BAD_REQUEST" | "ERR_WRITE"`.

Request: `{ "action": "<name>", "payload": { … }, "responsePath": "<ascii temp path>" }`.

Response envelope (verified against the host source):

```json
{ "ok": true,  "action": "ping", "hostVersion": "1.0.0", "data": { … } }
{ "ok": false, "action": "ping", "hostVersion": "1.0.0", "error": { "code": "…", "message": "…", "details": { … } } }
```

`Fajr.cep.callHost(action, payload, {timeoutMs})`:
1. writes the request, calls `evalScript('FajrHost.handle("<escaped reqPath>")')` with
   `timeoutMs > 0 ? timeoutMs + 5000 : 0` (0 = no timers; used for export);
2. if no response file appeared, loads the JSX once via `loadHostScript(true)` and retries once
   (`hostLoaded` is reset by `configure`);
3. parses the response; `ok !== true` → throws `Error(message)` with `.code = error.code || 'HOST_ERROR'`,
   `.details = error.details`, `.action`; `ok:true` → resolves the full parsed response;
4. always deletes the temp request/response files.

Tolerance in the controller: `hostData(res)` returns `res.data` when it is an object, otherwise the
response itself, so a flat `{ok:true, appVersion:…}` would also work. The real host always uses
`data`.

### 4.1 Actions, payloads and timeouts used by the controller

| Action | Payload sent | `timeoutMs` | Host `data` consumed |
|---|---|---|---|
| `ping` | `{}` | 15000 | `appVersion`, `projectName`, `projectPath` (host returns them possibly `null`; no `connected` field — explicit `connected:false` or a thrown error means disconnected). |
| `listSequences` | `{}` | 30000 | `activeSequenceName`, `sequences[]` (`name`, `id`, `isActive`, `arranged`, `hasManagedIntro`, `endSeconds`). |
| `createSequence` | `{name, templatePath, templateName}` (+ optional `bins` only if the library defines it) | 90000 | Success is confirmed by re-listing and finding `name`; ~2 list attempts. |
| `arrangeSequence` | see below | 240000 | `{summary, warnings}` (ignored beyond `ok`). |
| `exportSequence` | `{sequenceName, outputPath: <ascii temp .mp4>, presetPath, workAreaType: 0}` | 0 (no timeout) | Host accepts `true`/`1`/`"No Error"` (Premiere 22.2 string success)/`undefined` as non-failure, then requires the temp file to exist with size > 0; returns `{sequenceName, outputPath, elapsedSeconds, workAreaType}`. Panel re-checks size > 0 before moving it to the final path. |

`arrangeSequence` payload (all keys verified against the host's `actionArrangeSequence`):

```json
{
  "sequenceName": "20261230 تفسير 180",
  "subject": "tafsir",
  "assets": {
    "introPath": "<lib>\\media\\intro\\intro.mp4",
    "outroPath": "<lib>\\media\\outro\\outro.mp4",
    "overlayPath": "<lib>\\assets\\overlays\\tafsir.png",
    "cardStartPath": "<appData>\\cache\\thumbs\\2026-12-30\\التفسير_30-12-2026.png",
    "cardEndPath": "<appData>\\cache\\thumbs\\2026-12-30\\التفسير_30-12-2026.png",
    "logoPath": "<lib>\\assets\\logos\\tafsir.png",
    "baseThumbPath": ""
  },
  "timing": { "introFrames": 317, "frontCardFrames": 510, "frontGapFrames": 45, "endGapFrames": 45,
              "endCardFrames": 180, "outroFrames": 256, "introSourceInFrames": 0, "outroSourceInFrames": 30, "fps": 30 },
  "contentTrack": 0, "titleTrack": 3, "overlayTrack": 2,
  "bins": { …only if library.json defines bins… },
  "subjectLabel": "التفسير", "sequenceLabel": "تفسير", "lessonNo": 180,
  "title": "…", "bookTitle": "…", "dateISO": "2026-12-30", "dateCompact": "20261230"
}
```

* `introPath`, `outroPath`, `overlayPath`, `cardStartPath`, `cardEndPath` are required by the host
  (`reqString` on each) and must be existing absolute paths; controller throws a clear Arabic error
  before calling the host when intro/outro/overlay are missing from the library or the thumbnail PNG
  is absent. `cardStartPath` and `cardEndPath` are both the generated lesson thumbnail (the library
  ships no separate card images; the host imports each path into the assets bin as `FM_CARD_START` /
  `FM_CARD_END`).
* `logoPath` / `baseThumbPath` and the trailing context fields (`subjectLabel`, `sequenceLabel`,
  `lessonNo`, `title`, `bookTitle`, `dateISO`, `dateCompact`) are extras sent by the controller; the
  current host ignores them. `logoPath`/`baseThumbPath` are `''` when absent.
* `bins` is omitted unless `library.json` (subject entry or top level) defines it; the host then
  uses its own `DEFAULT_BINS`.
* `timing` values come from the library subject entry (frame counts directly on the entry, `fps`
  from `defaults.fps`, `frontGapFrames`/`endGapFrames` default 45 when absent, handle offsets
  from `defaults`); `fps <= 0` is rejected before calling the host. When the host returns
  `CONTENT_TOO_SHORT` the controller replaces the message with a clear Arabic error stating the
  content length, the 28-second minimum and that nothing changed.
* `contentTrack` comes from `config.contentTrack`; `titleTrack` is always 3, `overlayTrack` always 2
  (the host rejects sequences without those video tracks or when tracks collide).

`createSequence` host data: `{sequence:{name,id}, existed, method, template:{…}, bin, warnings}`.
`arrangeSequence` host data: `{summary:{…}, warnings:[…]}`. `getSequenceSummary` exists in the host
but the controller does not call it. `createSequence` is idempotent on the host (existing name →
returned), so the controller's re-prepare does not create duplicates.

## 5. Library (`library/library.json`)

Controller resolution: first candidate with an existing `library.json` among
`cep.paths.libraryDir`, `devLibraryDir`, `installedLibraryDir`, `<extensionRoot>\..\library`.
If none: built-in fallback (see §3.3/§3.4), `library.missing = true`.

Shape read (v1.0.0, `library\library.json`):

```json
{
  "version": "1.0.0",
  "defaults": { "fps": 30, "introFrames": 317, "outroFrames": 256, "frontCardFrames": 510,
                "frontGapFrames": 45, "endGapFrames": 45, "endCardFrames": 180,
                "handleFrames": 30, "introSourceInFrames": 0, "outroSourceInFrames": 30 },
  "exportPreset": { "path": "library/presets/default.epr", "status": "ready" },
  "subjects": [ {
    "subjectKey": "tafsir", "generatorSubjectKey": "tafsir", "sequenceLabel": "تفسير",
    "hubName": "التفسير", "book": "كتاب تفسير آيات الأحكام",
    "overlay": "library/assets/overlays/tafsir.png", "logo": "library/assets/logos/tafsir.png",
    "baseThumb": "library/assets/thumbs/tafsir.png",
    "intro": "library/media/intro/intro.mp4", "outro": "library/media/outro/outro.mp4",
    "introFrames": 317, "outroFrames": 256, "frontCardFrames": 510,
    "frontGapFrames": 45, "endGapFrames": 45, "endCardFrames": 180
  } ]
}
```

* Asset paths are project-root-relative with `/`; the controller strips a leading `library/` and
  resolves against the selected library folder (`<lib>\media\intro\intro.mp4`, …); absolute paths
  pass through. `null` stays `null` (e.g. `baseThumb` for sufi/nahw/usul).
* `sequenceLabel` → sequence name part; `hubName` (→ `label`) → `subjectLabel` and `subjects[].label`;
  `generatorSubjectKey` → `FajrThumbnails.filenameFor` and `generator.ensureThumbnail`.
* Template pack: `<libraryDir>\templates\fajr_templates.prproj` (or `templates.path` if given).
  Template sequence name passed to the host: `_FM_TPL_` + `sequenceLabel`
  (`_FM_TPL_تفسير`, `_FM_TPL_حديث`, `_FM_TPL_فقه`, `_FM_TPL_مصطلح`, `_FM_TPL_تصوف`, `_FM_TPL_نحو`,
  `_FM_TPL_أصول`). The host reads `sequences.json` next to the pack itself; the controller does not
  send `templateSequenceIds`.
* Export preset: `exportPreset.path` resolved the same way (default
  `<libraryDir>\presets\default.epr`), absent from the repo until the preset worker adds it — the
  export flow only needs it at export time (tests use a temp library with a fake `.epr`).
* Normalisation also tolerates object-map `subjects`, nested `assets`/`media` objects, path
  aliases (`overlayPath`, `introPath`, …) and nested `timing`; the canonical shape above is what
  ships.

## 6. Generator API (as actually exposed)

`window.FajrThumbnails` (vendored classic build of the Hub engine): `SUBJECTS` (7 × `{key,name,book,hasPlate}`),
`filenameFor({subjectKey,dateISO})`, `preload()`, `renderThumb(canvas, {subjectKey,lessonNo,dateISO,bookTitle,scale})`,
`renderToBlob(opts)`.

`window.Fajr.generator` (`extension/js/generator.js`): **`preload()`, `preview(args)`,
`ensureThumbnail(args)` only — there is no `filenameFor`, and failures are thrown/rejected, not
returned as `{ok:false}`.** `ensureThumbnail({subjectKey, lessonNo, dateISO, bookTitle, cacheDir})`
renders 1920×1080 via Canvas, writes `<cacheDir>\<FajrThumbnails.filenameFor(...)>` with Node fs,
and returns `{ok: true, filename, path, dataUrl}` (`path` is absolute; `path: null` when no
`cacheDir`). It validates `subjectKey` against `FajrThumbnails.SUBJECTS` keys
(`tafsir,hadith,fikh,term,sufi,nahw,usul`).

Controller usage: `ensureThumbnail({subjectKey: generatorSubjectKey, lessonNo, dateISO: date,
bookTitle: row.bookTitle || subject.book, cacheDir: <appData>\cache\thumbs\<date>})`; called only
when the cache PNG is missing. `row.bookTitle || subject.book` is passed so a lesson without its own
book draws the subject's prebuilt plate, and a different real book switches to the generic plate.
The controller still tolerates a `{ok:false}` result, a missing `res.path` file (error) and a
different returned path (copied to the canonical cache path); generator rejections are surfaced
with their Arabic message.

## 7. Tests and known limits

* `node tools/test-core.mjs` — Node built-in runner, no dependencies, no external network:
  14 tests covering manifest fields/well-formedness, `cep.js` (sha1, JSON round-trip, atomic
  write, file ops, `fetchJson` redirects/404/timeout against a local HTTP server, real
  `evalScript` bridge auto-load + ASCII temp files + `ok:false` errors, `chooseFolder` failure),
  controller API surface, naming/rows/statuses/dates from the bundled snapshot, manual lessons
  (add/dedupe/persist/remove), source fallback chain, missing-library fallback, the full
  prepare → arrange → export flow (including overwrite, failed export, busy guard, content track,
  open folder, host loss, flat responses, per-project state, thumbnail-name sources).
  Result: **14 tests, 14 pass, 0 fail**; `node --check` clean on `cep.js` and `controller.js`.
* Not covered live: anything requiring a running Premiere Pro (see `HOST.md` live-test checklist):
  real `createSequence`/`arrangeSequence`/`exportSequence`, real folder dialog cancel/selection,
  `explorer.exe`, and the real `generator.ensureThumbnail` Canvas render inside CEP's Chromium.
* `library/presets/default.epr` is bundled (`status: "ready"`). With a library whose preset is
  missing, `presetPath` is `''` and `exportLesson` stops with a clear Arabic error until the preset
  is shipped or `config.exportPreset` is set.
* `canExport` ignores preset existence; the export action is where a missing preset is reported.
