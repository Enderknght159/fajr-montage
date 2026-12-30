# Fajr Montage host layer (`extension/host/fajr_host.jsx`)

The host layer is a classic ExtendScript (ES3) file that runs inside Premiere Pro's scripting
engine. The CEP panel (Node enabled) drives it through `evalScript`. It performs sequence
creation, arranging and export, and never touches the filesystem except to read the request /
template json and write the response json.

| File | Purpose |
| --- | --- |
| `extension/host/fajr_host.jsx` | The whole host (single file, pure ASCII, ES3 syntax). |
| `tools/test-host.mjs` | Offline syntax gate + mocked Premiere API tests (`node tools/test-host.mjs`). |
| `docs/HOST.md` | This document. |

## Protocol

1. The panel writes a UTF-8 JSON request to an **ASCII temp path**, e.g.
   `C:\Users\<user>\AppData\Local\Temp\fajr-montage\host-request.json`.
2. The panel loads the JSX source (once per panel load, or again if the host changed) with
   `window.__adobe_cep__.evalScript('$.evalFile("<ascii path to fajr_host.jsx>")', cb)` or by
   `evalScript`-ing the source text. This defines the global `FajrHost`.
3. The panel calls `FajrHost.handle("<ascii request path>")` via `evalScript`.
4. `FajrHost.handle(reqPath)`:
   - reads `reqPath` with `File.encoding = "UTF-8"` (BOM tolerated), parses the JSON;
   - chooses the response path: `request.responsePath` → `request.payload.responsePath` →
     `<reqPath>.response.json`;
   - dispatches the action and writes a UTF-8, **pure-ASCII** JSON response (every character
     above U+007E is written as `\uXXXX`, so transport encoding can never corrupt Arabic text);
   - returns `"OK"` when the response file was written (even if the action itself failed — the
     envelope carries `ok:false`), or a transport error code:
     `"ERR_READ"` (request missing/unreadable), `"ERR_PARSE"` (invalid JSON),
     `"ERR_BAD_REQUEST"` (not a JSON object, or `reqPath` empty), `"ERR_WRITE"`
     (response file could not be written). For `ERR_READ` / `ERR_PARSE` / `ERR_BAD_REQUEST` the
     host writes an error envelope to `<reqPath>.response.json` when it can.

Request:

```json
{ "action": "arrangeSequence", "payload": { }, "responsePath": "C:/Temp/fajr-montage/host-response.json" }
```

Response envelope (always exactly one of these two shapes):

```json
{ "ok": true,  "action": "ping", "hostVersion": "1.0.0", "data": { } }
{ "ok": false, "action": "ping", "hostVersion": "1.0.0", "error": { "code": "SEQUENCE_NOT_FOUND", "message": "human readable", "details": { } } }
```

`error.message` is English (the JSX source is ASCII-only); the panel should localise by
`error.code`. `error.details` is present unless there is nothing to add.

Notes:
- All Arabic strings (sequence names, subject, paths, messages to the user) stay in the JSON
  files. The JSX itself contains no Arabic and no hard-coded paths.
- `JSON` is used when the engine provides it (Premiere Pro 22+ does); a compact ES3
  parse/stringify fallback is built in (`FajrHost.internals.FajrJson`) and the host works
  without the builtin.
- Payload keys: the panel must not put `responsePath` inside `payload` for any other purpose;
  it is picked up only as a fallback response destination.

## Actions

All payloads and `data` objects are plain JSON. `sequenceName` is matched exactly, then
case-insensitively.

### `ping`
Payload: none. `data`: `{ appVersion, appBuild, projectPath, projectName, hostVersion, nativeJSON,
hasSequenceClone, hasTrackMove, hasSetOutPoint, capabilities: { hasSequenceClone, hasTrackMove,
hasSetOutPoint, hasImportSequences, hasImportFiles, hasOverwriteClip, hasExportDirect } }`.
Never fails when no project is open (project fields are `null`). The capability flags are
best-effort probes (instance methods on existing sequences/clips/items, then global
constructors if the engine exposes them) and may read `false` in an empty project; actions
always attempt the call anyway and report a structured error if it is unsupported.

### `listSequences`
Payload: `{ titleTrack?: 3 }`. `data`: `{ activeSequenceName, activeSequenceId, sequences:
[{ name, id, endSeconds, isActive, hasManagedIntro, arranged }] }`.
`endSeconds` comes from `Sequence.end` (documented as ticks-string; a small number is treated as
seconds), with a clip scan as fallback. `arranged` and `hasManagedIntro` are both true when a
clip whose name is the managed tag `FM_INTRO` sits on the title track (video track index
`titleTrack`, default 3 = V4).

### `createSequence`
Payload: `{ name, templatePath, templateName, templateSequenceIds?: string[] | string }`.

1. If a sequence named `name` already exists it is returned (`data.existed = true`,
   `data.method = "existing"`). `name === templateName` is rejected with
   `NAME_CONFLICT_TEMPLATE`.
2. Template lookup (`ensureTemplate`): the template sequence is considered already present if a
   sequence is named `templateName`, or has a known template id (`sequenceID`), or (without
   name/ids) is the only sequence in the `Fajr Montage Templates` bin.
3. Otherwise the pack is imported **once**: template ids come from `payload.templateSequenceIds`,
   else from the sibling `sequences.json` next to the template pack. With ids,
   `app.project.importSequences(templatePath, [ids for all templates])` is called once; new
   sequences are detected by comparing `sequenceID`s before/after and the one named
   `templateName` is the template. Fallback when no ids are known or the call yields nothing:
   `app.project.importFiles([templatePath], true, templatesBin, false)` and the same detection.
   The template is moved into `Fajr Montage Templates` (payload `bins.templates` overrides).
4. The clone: `templateSequence.clone()`; the new sequence is the one with a new `sequenceID`
   (clone naming is ignored). If `clone` is missing, returns false or throws, the fallback is
   `importSequences(templatePath, [templateSequenceID])` — the imported copy becomes the new
   sequence. If both fail: `UNSUPPORTED_CREATE` (details list what was tried).
5. Rename: `sequence.name = name`, else `sequence.projectItem.name = name`; verified. On
   failure the clone is deleted (`deleteSequence`) and `RENAME_FAILED` is returned.
6. `projectItem.moveBin(bin)` into the `Fajr Montage` bin (payload `bins.clips`); failure is a
   `BIN_MOVE_FAILED` warning. `project.openSequence(newId)` is attempted (non-fatal).

`data`: `{ sequence: { name, id }, existed, method: "existing"|"clone"|"importSequences",
template: { name, id, imported, importMode: "importSequences"|"importFiles"|null } | null, bin,
warnings }`. The template sequence itself is never renamed or modified.

#### Template id file: sibling `sequences.json`
Placed next to the template pack (`library/templates/sequences.json` beside
`fajr_templates.prproj`). Read as UTF-8. Tolerated shapes (any one):

```json
{ "FAJR_TEMPLATE_30": "aaaaaaaa-....", "FAJR_TEMPLATE_25": { "id": "bbbb..." } }
{ "sequences": [ { "name": "FAJR_TEMPLATE_30", "id": "aaaa..." } ] }
[ { "name": "FAJR_TEMPLATE_30", "id": "aaaa..." } ]      /   [ "aaaa...", "bbbb..." ]
{ "name": "FAJR_TEMPLATE_30", "id": "aaaa..." }
```

The ids are Premiere sequence GUIDs (taken from the template `.prproj`, e.g. by gunzipping the
file and reading the `Sequence` object `ObjectUID`/id values on the Node side). Keys named
`generatedAt`, `version` and `path` are ignored in the mapped shape.

### `arrangeSequence`
Payload:

```json
{
  "sequenceName": "...", "subject": "...",
  "assets": { "introPath": "...", "outroPath": "...", "overlayPath": "...", "cardStartPath": "...", "cardEndPath": "..." },
  "timing": { "introFrames": 30, "frontCardFrames": 15, "endCardFrames": 20, "outroFrames": 30, "fps": 30 },
  "contentTrack": 0, "titleTrack": 3, "overlayTrack": 2,
  "bins": { "assets": "Fajr Montage Assets", "clips": "Fajr Montage", "templates": "Fajr Montage Templates" }
}
```

`data`: `{ summary: { sequenceName, subject, prefixSeconds, contentStartSeconds,
contentEndSeconds, totalSeconds, frontCardStart, endCardStart, outroStart, contentClipCount,
removedManaged, movedClips, fps, frameTicks, prefixTicks, contentSpanTicks, totalTicks,
overlayTicks, introTicks, frontCardTicks, endCardTicks, outroTicks, oldPrefixTicks, deltaTicks,
introClamped, outroClamped }, warnings: [ { code, message, details? } ] }`.

#### Managed clip tags
A clip is *managed* when its `TrackItem.name` is exactly one of these tags, or starts with the
tag followed by one of the separators `space | - :`. The host always names managed clips with the
bare tag:

| Tag | Track (default) | Track name | Position (ticks) |
| --- | --- | --- | --- |
| `FM_INTRO` | title | V4 (index 3) | `0 .. introTicks` |
| `FM_CARD_START` | title | V4 (index 3) | `introTicks .. prefixTicks` |
| `FM_CARD_END` | title | V4 (index 3) | `prefixTicks + contentSpan .. + endCardTicks` |
| `FM_OUTRO` | title | V4 (index 3) | after the end card .. `totalTicks` |
| `FM_OVERLAY` | overlay | V3 (index 2) | `prefixTicks .. totalTicks - 1 frame` |

`prefix = intro + frontCard`; `total = prefix + contentSpan + endCard + outro`.
A block with zero frames is not placed; if the overlay span is `<= 0` no overlay is placed
(`OVERLAY_SKIPPED`).

#### Algorithm (idempotent, preserves manual edits and effects)
All layout math is integer ticks (`Time` base 254016000000 ticks/s). `frameTicks` =
`Number(sequence.timebase)` when that is sane (0.5..240 fps), else `254016000000 / timing.fps`
(default 30). Tolerances: any position is accepted within **one frame** (`frameTicks`).

1. **Validate before mutating**: payload, sequence exists, track indices integers, in range and
   pairwise distinct (`INVALID_TRACKS`); `Track.overwriteClip` available on the title/overlay
   tracks (`UNSUPPORTED_OVERWRITE`).
2. **Scan** every video and audio track: managed clips, non-managed clips on the content track
   (S = min start, E = max end, span = E - S), and non-managed clips on the title/overlay
   tracks (`TRACK_OCCUPIED`, nothing is removed in that case). No content clips on the content
   track → `EMPTY_CONTENT`. `oldPrefixTicks` = summed duration of the managed `FM_INTRO` and
   `FM_CARD_START` found on the title track.
3. **Assets** (`assets.introPath … cardEndPath`): existing project items are reused by
   normalised, case-insensitive media path. Otherwise `getOrImportMedia` tries, in order:
   (a) `project.importFiles([path], true, assetsBin, false)` into `bins.assets`; (b) the same
   file into `project.rootItem`, then `item.moveBin(assetsBin)`; (c) a forward-slash path
   variant into the root. After **each** attempt it polls for the project item (20 tries ×
   200 ms via `$.sleep`) and does not trust `importFiles`' boolean alone (true may be
   premature, false/undefined may still complete). `ASSET_MISSING` when the file does not
   exist; `ASSET_IMPORT_FAILED` otherwise, with `details.reason` =
   `import-failed` | `import-exception` | `imported-item-not-found`, `details.attempts[]`,
   `details.lastReturn` and `details.message`, and the panel message names the reason.
4. **Prepare source in/out points** (project panel only, sequence still untouched):
   - stills (`cardStart`, `cardEnd`): `clearIn/OutPoint` to read the natural duration; if longer
     than requested: `setInPoint(0, 4)` then `setOutPoint` to the requested ticks; if the still
     is not longer, it is used as-is. Failure → `SET_OUTPOINT_FAILED` (sequence untouched).
     This pass is only a pre-validation: the same `prepareStill` call is repeated for each card
     immediately before that card is placed (step 9), because the panel passes the **same still
     file** for `cardStartPath` and `cardEndPath` (one shared project item), and the out point
     of the later card must not leak into the earlier one.
   - `intro` / `outro` clips: natural duration read; if the media is shorter than requested
     (beyond one frame) the block is clamped to `floor(natural / frameTicks) * frameTicks` and
     `INTRO_CLAMPED` / `OUTRO_CLAMPED` is warned; if longer, the source is trimmed with
     `setOutPoint`; if equal, in/out are cleared so the full media is used.
   - `setOutPoint(seconds, mediaType)` units are inconsistent in Adobe's docs (parameter named
     `seconds`, description says ticks), so the helper tries, in order: ticks as Number, ticks
     as String, seconds as Number, seconds with mediaType 1 — verifying `getOutPoint()` after
     every attempt. `setInPoint(0, 4)` is unambiguous (0 seconds == 0 ticks).
5. **Pre-check move capability** if any shift will be needed: every non-managed clip must expose
   `move()` (`UNSUPPORTED_MOVE`, nothing mutated).
6. **Remove managed clips** without ripple: `TrackItem.remove(false, false)`; removal is
   verified by a re-scan (`REMOVE_FAILED`).
7. **Shift back**: every remaining clip with `start >= oldPrefixTicks - frameTicks/2` is moved
   left by `oldPrefixTicks`.
8. **Shift to the prefix**: `delta = prefixTicks - S` (S recomputed after step 7); every
   non-managed clip on **all** video and audio tracks is moved by `delta`, preserving inner gaps
   and A/V sync.
   - `moveClipTo(item, newStartTicks, frameTicks)`: tries the absolute interpretation
     `item.move(Time(desiredTicks))`, verifies `item.start`; if that did not land, moves by
     `Time(desiredTicks - currentStart)` (the delta interpretation, which also corrects an
     over-shot from the first attempt) and verifies again; otherwise fails.
   - Targets are absolute ticks, so a clip that Premiere already moved because it is linked to
     its partner simply verifies as "at target" and is not moved twice.
   - Order: moving right processes right-most clips first, moving left processes left-most
     clips first, to avoid transient collisions. Any failure stops the phase and returns
     `MOVE_FAILED` with `details.phase`, `failures` (name, track, from/to ticks, actual start,
     reason). Running `arrangeSequence` again recovers from the actual clip positions.
9. **Place** with `track.overwriteClip(projectItem, String(startTicks))` on the exact ticks:
   `FM_INTRO` at 0, `FM_CARD_START` at `introTicks`, `FM_CARD_END` at `prefix + contentSpan`,
   `FM_OUTRO` after the end card. Immediately before placing `FM_CARD_START` the host re-applies
   the card-start out point (`prepareStill("FM_CARD_START", frontCardTicks, …)`) and immediately
   before placing `FM_CARD_END` it re-applies the card-end out point
   (`prepareStill("FM_CARD_END", endCardTicks, …)`); this yields the same layout whether the
   two card paths are different files or the same file. Immediately before placing `FM_OVERLAY`,
   the shared overlay item gets `setInPoint(0, 4)` and `setOutPoint(overlayTicks)`; if that out
   point cannot be set the host warns `OVERLAY_OUTPOINT_NOT_SET` and places anyway (length
   mismatch then only warns `OVERLAY_DURATION_MISMATCH`). Each placed clip is found by new `nodeId`, renamed to its
   tag (must stick, else `PLACEMENT_FAILED` `name-not-set`), and its `start`/`end` are verified
   within one frame (`PLACEMENT_FAILED` with expected/actual ticks otherwise).
10. **Final verification scan**: each expected tag on its track, within one frame of the
    expected start/end; content starts/ends at the expected ticks; title/overlay tracks carry no
    non-managed clips. Any problem → `PLACEMENT_VERIFICATION_FAILED` with `details.problems`.
11. Summary is computed from the verified layout.

**Idempotence**: on a second call the managed clips are removed (5), every clip from the old
prefix onward is shifted back by `oldPrefixTicks` (which restores the pre-arrange coordinates
because `oldPrefix == prefix`), the content bounds are recomputed and the same layout is
produced again. Manual edits are preserved: extra/replaced content clips, inner gaps, clips on
other tracks and audio all move with the content delta; effects on user clips are never touched.
If `FM_INTRO` or `FM_CARD_START` was deleted manually, `oldPrefixTicks` is whatever managed
prefix duration is still present and the remaining offset is absorbed by `delta`.

### `exportSequence`
Payload: `{ sequenceName, outputPath, presetPath, workAreaType?: 0 }` (`outputPath` and
`presetPath` must be ASCII; the panel Node layer moves the result to any Arabic final path).
Calls `sequence.exportAsMediaDirect(outputPath, presetPath, workAreaType)` synchronously,
measures wall time, and returns `data: { sequenceName, outputPath, elapsedSeconds,
workAreaType }`. Errors: `SEQUENCE_NOT_FOUND`, `UNSUPPORTED_EXPORT`, `PRESET_NOT_FOUND`,
`OUTPUT_DIR_MISSING`, `EXPORT_FAILED` (threw or returned false), `EXPORT_NO_OUTPUT` (returned
true but the file does not exist), `INVALID_PAYLOAD`.

### `getSequenceSummary`
Payload: `{ sequenceName, contentTrack?: 0, titleTrack?: 3, overlayTrack?: 2 }`.
`data`: `{ sequence: { name, id, endSeconds, timebase, fps, videoTrackCount, audioTrackCount },
arranged, hasManagedIntro, clips: [ { name, track: "V1"|"A1", trackType: "video"|"audio",
trackIndex, startSeconds, endSeconds, durationSeconds, startTicks, endTicks, managedTag,
isManaged, nodeId } ], tracks: [ { name, trackType, trackIndex, clipCount, trackName } ] }`.

## Error codes
`NO_PROJECT`, `BAD_REQUEST`, `UNKNOWN_ACTION`, `REQUEST_READ_FAILED`, `INVALID_PAYLOAD`,
`INVALID_TICKS`, `INVALID_TRACKS`, `INVALID_TIMING`, `SEQUENCE_NOT_FOUND`, `TEMPLATE_NOT_FOUND`,
`TEMPLATE_IMPORT_FAILED`, `TEMPLATE_IMPORT_AMBIGUOUS`, `TEMPLATE_AMBIGUOUS`,
`NAME_CONFLICT_TEMPLATE`, `UNSUPPORTED_CREATE`, `RENAME_FAILED`, `BIN_FAILED`,
`UNSUPPORTED_OVERWRITE`, `UNSUPPORTED_MOVE`, `EMPTY_CONTENT`, `TRACK_OCCUPIED`, `SCAN_FAILED`,
`ASSET_MISSING`, `ASSET_IMPORT_FAILED`, `SET_OUTPOINT_FAILED`, `MEDIA_TOO_SHORT`,
`REMOVE_FAILED`, `MOVE_FAILED`, `PLACEMENT_FAILED`, `PLACEMENT_VERIFICATION_FAILED`,
`UNSUPPORTED_EXPORT`, `PRESET_NOT_FOUND`, `OUTPUT_DIR_MISSING`, `EXPORT_FAILED`,
`EXPORT_NO_OUTPUT`, `INTERNAL`. Warnings: `INTRO_CLAMPED`, `OUTRO_CLAMPED`,
`INTRO_DURATION_UNKNOWN`, `OUTRO_DURATION_UNKNOWN`, `OVERLAY_OUTPOINT_NOT_SET`,
`OVERLAY_DURATION_MISMATCH`, `OVERLAY_POSITION_OFF`, `OVERLAY_SKIPPED`, `BIN_MOVE_FAILED`,
`TEMPLATE_BIN_MOVE_FAILED`, `TEMPLATE_NAME_MISMATCH`, `REMOVE_EXCEPTION`.

## Open risks / limitations (verify live)
- No live Premiere session was available while writing this host: everything below is from the
  documented API plus mocked tests. `tools/test-host.mjs` covers the logic, not Premiere.
- `TrackItem.move()` semantics (absolute target vs signed delta) and its tolerance for negative
  offsets are undocumented/ambiguous; `moveClipTo` handles both and fails cleanly otherwise.
- Linked clips: the host assumes moving a clip may also move its linked partner (handled: the
  partner then verifies as "at target"). If a build moves the partner by a different amount,
  the closed-loop still lands every clip on its absolute target.
- `setOutPoint` units (ticks vs seconds) and clamping behaviour are build-dependent; the helper
  tries both and verifies. A build that silently clamps can still land within one frame.
- `Track.overwriteClip(projectItem, ticksString)` places only that track's media type: intro,
  outro, overlay and cards are placed on **video** tracks only, so audio that belongs to the
  intro/outro mp4 is not added to audio tracks by this host.
- `Sequence.clone()` destination bin is unspecified; the host detects the clone by new
  `sequenceID` and moves it. Clones may be named automatically ("… copy"), which is ignored.
- `importSequences(path, ids)` needs real sequence GUIDs from the template project. The pack's
  `sequences.json` (or `payload.templateSequenceIds`) must be produced by the panel/pack build;
  `importFiles([templatePath], …)` as a `.prproj` import is unverified and treated as best-effort.
- Template detection is by `templateName` first; keep template names unique across the project.
- `Sequence.end` is documented as a ticks string; a value below 1e6 is treated as seconds.
- Arabic/non-ASCII asset paths are passed straight to `importFiles`/overwrite; ExtendScript path
  handling on Windows should be checked with a real Unicode path (asset paths are usually ASCII
  in the temp dir; only sequence names and subject are Arabic in practice).

## Live-test checklist (Premiere Pro 2022 v22.2, then 23/24/25)
Setup: install the panel, set `PlayerDebugMode=1`, open a scratch project (copy of a lesson
project), open the CEP panel with "Enable Node" and the host request dir
`%TEMP%\fajr-montage`. Run each step and record pass/fail + response JSON.

1. **Bridge**: `evalScript('$.evalFile(".../fajr_host.jsx")')` then
   `evalScript('FajrHost.handle(".../host-request.json")')` → `"OK"`, response file has
   `ok:true, action:"ping"`. Check `data.hasSequenceClone/hasTrackMove/hasSetOutPoint` against
   what the version really supports; `projectPath`, `projectName`.
2. **listSequences**: sequences, `endSeconds` (compare with the timeline duration), `isActive`
   for the open sequence, `arranged:false` before arranging.
3. **Template import (fresh project)**: place `fajr_templates.prproj` + `sequences.json` in an
   ASCII temp dir. `createSequence {name:"test 1", templatePath, templateName}` → template
   appears once in bin `Fajr Montage Templates`, `data.template.imported:true`,
   `importMode:"importSequences"`. Repeat with another name → `imported:false`, no duplicate
   template. Repeat with the same name → `existed:true`, same id. Confirm the template
   sequence itself is unchanged. If `importSequences` returns 0 but nothing appears, check
   `TEMPLATE_IMPORT_FAILED.details.attempts` and try `importFiles`.
4. **Clone**: new sequence in bin `Fajr Montage`, renamed to the requested (Arabic) name, opened
   in the timeline; template still pristine. If `clone()` misbehaves, check `method`.
5. **Move semantics**: in the new sequence put one clip on V1, one on V2, one audio on A1, then
   call `arrangeSequence` and compare the returned summary and the timeline positions with the
   expected layout. Re-run `arrangeSequence` twice → identical positions, `removedManaged:5`,
   `movedClips` > 0. Verify audio stayed in sync with linked video (not double-shifted) and that
   clip effects/markers on user clips survived.
6. **overwriteClip**: confirm `FM_INTRO` / `FM_CARD_START` / `FM_CARD_END` / `FM_OUTRO` sit on
   V4 at the exact frames, `FM_OVERLAY` on V3 from prefix to total − 1 frame; no "start-mismatch"
   / "end-mismatch" errors. Check whether `overwriteClip` uses ticks (expected) on v22 vs v25.
7. **setOutPoint units**: after arranging, open the card PNG project items: source out point must
   equal the requested frames (not the default still length). Check `FajrHost` warnings; on a
   build where ticks fail you should still get the exact layout (seconds fallback). Check the
   overlay PNG now has out point = overlay span (it is shared: re-arrange another sequence and
   confirm its overlay still looks right).
8. **TRACK_OCCUPIED**: drop a title clip on V4 of an arranged sequence, re-run → `ok:false`,
   `TRACK_OCCUPIED`, nothing removed/moved. Remove the clip, re-run → ok.
9. **Content edits**: add/replace a clip on V1 (extend the content span), re-run → new end card /
   outro position, `contentClipCount` updated. Delete `FM_OVERLAY` (or `FM_INTRO`) in the
   timeline and re-run → layout restored.
10. **Failures**: rename a content clip out of V1 so V1 is empty → `EMPTY_CONTENT`; pass a missing
    asset path → `ASSET_MISSING`; tiny content (span < 0) → overlay warning.
11. **Export**: `exportSequence` with an `.epr` preset and an ASCII output path → returns after
    the encode, `outputPath` exists and plays; `workAreaType` 0/1/2 honoured; then move the file
    to the Arabic final name from Node.
12. **Non-ASCII round trip**: sequence name and `subject` in Arabic → response JSON parses in
    Node and Arabic text is intact (`\uXXXX` escapes are fine). Use a request with a UTF-8 BOM
    once. Optionally test with ExtendScript's native `JSON` removed (not possible in PPro; the
    fallback is covered by `tools/test-host.mjs`).
