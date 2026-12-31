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
   name/ids) is the only sequence in the `Templates` sub-bin of the single managed root bin
   `Fajr Montage` (legacy root-level `Fajr Montage Templates` / `Fajr Montage Assets` bins are
   migrated into `Fajr Montage/{Templates,Assets}` and deleted when empty).
3. Otherwise the pack is imported **once**: template ids come from `payload.templateSequenceIds`,
   else from the sibling `sequences.json` next to the template pack. With ids,
   `app.project.importSequences(templatePath, [ids for all templates])` is called once; new
   sequences are detected by comparing `sequenceID`s before/after and the one named
   `templateName` is the template. Fallback when no ids are known or the call yields nothing:
   `app.project.importFiles([templatePath], true, templatesBin, false)` and the same detection.
   The template is moved into `Fajr Montage/Templates` (payload `bins.root` / `bins.templates` override).
4. The clone: `templateSequence.clone()`; the new sequence is the one with a new `sequenceID`
   (clone naming is ignored). If `clone` is missing, returns false or throws, the fallback is
   `importSequences(templatePath, [templateSequenceID])` — the imported copy becomes the new
   sequence. If both fail: `UNSUPPORTED_CREATE` (details list what was tried).
5. Rename: `sequence.name = name`, else `sequence.projectItem.name = name`; verified. On
   failure the clone is deleted (`deleteSequence`) and `RENAME_FAILED` is returned.
6. `projectItem.moveBin(bin)` into the `Fajr Montage/Sequences` sub-bin (payload `bins.root` /
   `bins.clips`); failure is a `BIN_MOVE_FAILED` warning. `project.openSequence(newId)` is
   attempted (non-fatal).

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
  "timing": { "introFrames": 317, "frontCardFrames": 510, "frontGapFrames": 45, "endGapFrames": 45,
              "endCardFrames": 180, "outroFrames": 256,
              "introSourceInFrames": 0, "outroSourceInFrames": 30, "fps": 30, "transitionFrames": 30 },
  "contentTrack": 0, "titleTrack": 3, "overlayTrack": 2,
  "bins": { "root": "Fajr Montage", "clips": "Sequences", "assets": "Assets", "templates": "Templates" }
}
```

`frontCardFrames` = full length of `FM_CARD_START` (it starts at S, underneath the intro);
`frontGapFrames` / `endGapFrames` = content-only gaps between the start card, the overlay and
the end card; `endCardFrames` = lead of `FM_CARD_END` before the content ends; the whole outro
block (`outroFrames + outroSourceInFrames`) extends the end card after E.
`transitionFrames` is optional (default `round(fps * 1.0)` = 30 frames at 30 fps = 1 s;
`0` disables transitions).

`data`: `{ summary: { sequenceName, subject, prefixSeconds, contentStartSeconds,
contentEndSeconds, totalSeconds, frontCardStart, endCardStart, outroStart, introStart,
overlayStartSeconds, contentClipCount, removedManaged, movedClips (always 0), transitionFrames,
transitions: [ { label, tag, trackIndex, atEnd, frames, applied, error? } ], layoutMode
("overlay-content"), fps, frameTicks, prefixTicks, contentSpanTicks, totalTicks, overlayTicks,
introTicks, frontCardTicks, frontGapTicks, endGapTicks, endCardLeadTicks, endCardTicks,
outroTicks, outroHandleTicks, minimumContentFrames, oldPrefixTicks, deltaTicks (0),
introClamped, outroClamped }, warnings: [ { code, message, details? } ] }`.

#### Layout (overlay-content, approved timeline) and managed clip tags
Content is **never moved**: the recording keeps its position `[S, E]` on the content track.
V4 carries only the intro and the outro; V3 carries the whole start card → overlay → end card
strip. A clip is *managed* when its `TrackItem.name` is exactly one of these tags, or starts
with the tag followed by one of the separators `space | - :`. The host always names managed
clips with the bare tag:

| Tag | Track (default) | Track name | Position (ticks) |
| --- | --- | --- | --- |
| `FM_INTRO` | title | V4 (index 3) | `S .. S + introTicks` |
| `FM_OUTRO` | title | V4 (index 3) | `E .. E + outroBlockTicks` — the **whole** outro block (head handle + real frames), starting at the content end |
| `FM_CARD_START` | overlay | V3 (index 2) | `S .. S + frontCardTicks` (under the intro; stays visible after the intro ends) |
| `FM_OVERLAY` | overlay | V3 (index 2) | `S + frontCardTicks + frontGapTicks .. E - endCardFrames - endGapTicks` (auto-stretched) |
| `FM_CARD_END` | overlay | V3 (index 2) | `E - endCardFrames .. E + outroBlockTicks` (lead before E + under the whole outro) |

`prefix = frontCardTicks + frontGapTicks`; `overlayTicks = (E - S) - (frontCard + frontGap +
endGap + endCardLead)`; `endCardTicks = endCardLead + outroBlockTicks`; `total = E + outroBlockTicks`.
With the library defaults (510 / 45 / 45 / 180 and outro 256 + 30 = 286) the fixed overhead is
780 frames and the overlay needs at least `2 * transitionFrames` (60 frames) so its head and tail
transitions never overlap → the content must span at least **840 frames (28.00 s)**.
Shorter content is refused **before any mutation** with `CONTENT_TOO_SHORT` (details include
`contentFrames`, `minimumContentFrames`, `overlayFrames`, `fixedOverheadFrames`, seconds and the
timing fields); the panel shows an Arabic message. Zero-frame blocks are not placed.

#### Algorithm (idempotent, preserves manual edits and effects)
All layout math is integer ticks (`Time` base 254016000000 ticks/s). `frameTicks` =
`Number(sequence.timebase)` when that is sane (0.5..240 fps), else `254016000000 / timing.fps`
(default 30). Tolerances: any position is accepted within **one frame** (`frameTicks`).

1. **Validate before mutating**: payload, sequence exists, track indices integers, in range and
   pairwise distinct (`INVALID_TRACKS`); `Track.overwriteClip` available on the title/overlay
   tracks (`UNSUPPORTED_OVERWRITE`); `timing.transitionFrames` integer >= 0 when present
   (`INVALID_TIMING`).
2. **Scan** every video and audio track: managed clips, non-managed clips on the content track
   (S = min start, E = max end), and non-managed clips on the title/overlay tracks
   (`TRACK_OCCUPIED`, nothing removed in that case). No content clips on the content track →
   `EMPTY_CONTENT`. `CONTENT_TOO_SHORT` is thrown here when `E - S` is below
   `frontCard + frontGap + endGap + endCardLead + 2 * transitionFrames`, so the sequence is still
   untouched. `oldPrefixTicks` (legacy diagnostic) = summed duration of the managed
   `FM_INTRO` / `FM_CARD_START` found on the title track (now only `FM_INTRO`, normally 0 after a
   layout); it is no longer used for shifting.
3. **Assets** (`assets.introPath … cardEndPath`): existing project items are reused by
   normalised, case-insensitive media path. Otherwise `getOrImportMedia` tries, in order:
   (a) `project.importFiles([path], true, assetsBin, false)` into `bins.assets`; (b) the same
   file into `project.rootItem`, then `item.moveBin(assetsBin)`; (c) a forward-slash path
   variant into the root. After **each** attempt it polls for the project item (20 tries ×
   200 ms via `$.sleep`) and does not trust `importFiles`' boolean alone. `ASSET_MISSING` when
   the file does not exist; `ASSET_IMPORT_FAILED` otherwise, with `details.reason` =
   `import-failed` | `import-exception` | `imported-item-not-found`, `details.attempts[]`,
   `details.lastReturn`, `details.message`; the panel message names the reason.
4. **Prepare source in/out points** (project panel only, sequence still untouched):
   - stills (`cardStart`, `cardEnd`): always `setInPoint(0, 4)` then `setOutPoint` to the requested
     ticks (stills can be stretched beyond the default still length; `cardStart` needs 510 frames
     and `cardEnd` 466 frames); failure → `SET_OUTPOINT_FAILED` (sequence untouched). The same
     call is re-applied immediately before each card is placed because the panel passes the
     **same still file** for `cardStartPath` and `cardEndPath` (one shared project item).
   - `intro` clip: source trimmed to `[introSourceInFrames, + introFrames]` → `intro.mp4`
     uses InPoint 0, OutPoint 317 of its 347 frames (the 30 cloned tail frames stay unused
     outside the clip). `outro` clip: the **whole block** `[0, outroFrames +
     outroSourceInFrames]` is placed (286 of 286 frames: 30 cloned head handle + 256 real): the
     head handle is part of the clip and carries the incoming fade-in Cross Dissolve over the end
     card underneath. Setting a non-zero intro in point uses the same unit-adaptive helper as
     `setOutPoint` (`SET_INPOINT_FAILED` on failure, before anything is mutated). Shorter than
     requested → clamped to `floor(available / frameTicks) * frameTicks` with `INTRO_CLAMPED` /
     `OUTRO_CLAMPED`; equal with baseIn 0 → in/out cleared.
   - `setOutPoint(seconds, mediaType)` unit quirks are handled by trying ticks as Number, ticks
     as String, seconds as Number and seconds with mediaType 1, verifying `getOutPoint()`.
5. **Remove managed clips** without ripple: `TrackItem.remove(false, false)`; removal verified
   by re-scan (`REMOVE_FAILED`). Transitions attached to removed clips in the previous pass go
   with them. Then recompute content bounds S/E. No user clip is moved (`movedClips = 0`; the
   old `TrackItem.move` / `MOVE_FAILED` / `UNSUPPORTED_MOVE` path was removed with the shift).
6. **Place** with `track.overwriteClip(projectItem, String(startTicks))` on the exact ticks at
   the positions in the table above. Each placed clip is found by new `nodeId`, renamed to its
   tag (must stick, else `PLACEMENT_FAILED` `name-not-set`), and its `start`/`end` verified
   within one frame (`PLACEMENT_FAILED` with expected/actual ticks otherwise). The overlay
   source gets `setInPoint(0, 4)` + `setOutPoint(overlayTicks)`; failure warns
   `OVERLAY_OUTPOINT_NOT_SET` and the lenient placement may warn `OVERLAY_DURATION_MISMATCH`.
7. **Final verification scan** (before transitions): each expected tag on its track within one
   frame of the expected start/end; the content still starts at S and ends at E; title/overlay
   tracks carry no non-managed clips. Any problem → `PLACEMENT_VERIFICATION_FAILED`.
8. **Transitions** (Cross Dissolve, `transitionFrames` each) through the QE DOM
   (`app.enableQE()`, `qe.project.getVideoTransitionByName("Cross Dissolve")`,
   `qeSeq.getVideoTrackAt(index)`, matching the QE clip by DOM start ticks,
   `qClip.addTransition(transition, atHead, String(frames), "0", 0.5, true, true)`):
   - `FM_INTRO` **tail** (V4, `intro-out`: fades the intro out over the start card beneath),
   - `FM_CARD_START` **tail** (V3, `cardStart-out`: fades the start card to the content),
   - `FM_OVERLAY` **head** (`overlay-in`) and **tail** (`overlay-out`) on V3,
   - `FM_CARD_END` **head** (V3, `cardEnd-in`: fades the end card in over the content),
   - `FM_OUTRO` **head** (V4, `outro-in`: fades the outro in over the end card beneath).
   **Important QE detail (verified live on Premiere 22.2):** the second argument of
   `QClip.addTransition` selects the clip **head** (`true` = start of the clip, `false` = end),
   the opposite of what its usual `atEnd` name suggests. The host therefore passes
   `!spec.atEnd` (`false` for the tail fades on `FM_INTRO`/`FM_CARD_START`/`FM_OVERLAY`, `true`
   for the head fades on `FM_OVERLAY`/`FM_CARD_END`/`FM_OUTRO`); otherwise the four outer fades
   landed on the outer edges of the clips (intro fade-in, outro fade-out, cardStart fade-in,
   cardEnd fade-out). `summary.transitions[].atEnd` still reports the intended side.
   Nothing is added on the head of `FM_INTRO`/`FM_CARD_START`, on the tail of `FM_CARD_END`/
   `FM_OUTRO`, or on the content. These are **one-sided** Cross Dissolves (the Dom clip has only
   an outgoing or only an incoming side because the opposite layer lives on the other track or
   across a gap), matching the approved timeline: tail transitions span `[clipEnd - frames,
   clipEnd]` (XML Alignment = +duration), head transitions span `[clipStart, clipStart + frames]`
   (Alignment = 0). Each spot is conditional on the participating blocks existing and
   `transitionFrames > 0`.
   Missing QE/transition → warning `TRANSITIONS_UNAVAILABLE` / `TRANSITION_UNAVAILABLE`; an
   `addTransition` failure → warning `TRANSITION_FAILED`; every spot is reported in
   `summary.transitions[]`. Transition failures never abort the layout.
9. **Summary** is computed from the verified layout and the transition results.

**Idempotence**: a second call removes the managed clips (5), leaves every user clip exactly
where it was, recomputes S/E, and places the same title/overlay blocks and transitions again.
Manual edits are preserved: extra/replaced content clips, inner gaps, clips on other tracks
and audio are never touched; effects on user clips are never touched.

### `exportSequence`
Payload: `{ sequenceName, outputPath, presetPath, workAreaType?: 0 }` (`outputPath` and
`presetPath` must be ASCII; the panel Node layer moves the result to any Arabic final path).
Calls `sequence.exportAsMediaDirect(outputPath, presetPath, workAreaType)` synchronously,
measures wall time, and returns `data: { sequenceName, outputPath, elapsedSeconds,
workAreaType }`. Errors: `SEQUENCE_NOT_FOUND`, `UNSUPPORTED_EXPORT`, `PRESET_NOT_FOUND`,
`OUTPUT_DIR_MISSING`, `EXPORT_FAILED` (threw or returned an explicit failure value such as
`false`, `0`, or an error string), `EXPORT_NO_OUTPUT` (returned success/no value but the output
file is missing or empty), `INVALID_PAYLOAD`.
Live Premiere 22.2 returns the string `"No Error"` on success (not `true`); the host accepts
`true`, `1`, `"No Error"` (trimmed/case-insensitive), or `undefined`/`null`, and confirms the
export by requiring the output file to exist with size > 0.

### `getSequenceSummary`
Payload: `{ sequenceName, contentTrack?: 0, titleTrack?: 3, overlayTrack?: 2 }`.
`data`: `{ sequence: { name, id, endSeconds, timebase, fps, videoTrackCount, audioTrackCount },
arranged, hasManagedIntro, clips: [ { name, track: "V1"|"A1", trackType: "video"|"audio",
trackIndex, startSeconds, endSeconds, durationSeconds, startTicks, endTicks, managedTag,
isManaged, nodeId } ], tracks: [ { name, trackType, trackIndex, clipCount, trackName } ] }`.

### `resetProject`
Payload: `{ sequenceNames?: string[], titleTrack?: 3, bins?: { root, clips, assets, templates } }`.
Deletes the sequences listed in `sequenceNames`, every sequence inside the managed root bin
(lesson sequences and template sequences), and arranged sequences carrying the managed
`FM_INTRO` marker when no list is supplied. Never deletes template-named `_FM_TPL_*` sequences
listed explicitly. After the sequences are removed the managed root bin and its remaining
media/items are deleted with `deleteBin()`.
`data`: `{ deletedSequences, skippedSequences: [{ name, reason }], deletedBins,
remainingSequences, warnings }` (`SEQUENCE_DELETE_FAILED` / `BIN_DELETE_FAILED` warnings when a
delete is refused). Exported MP4 files are outside the host's scope and are never touched.

## Error codes
`NO_PROJECT`, `BAD_REQUEST`, `UNKNOWN_ACTION`, `REQUEST_READ_FAILED`, `INVALID_PAYLOAD`,
`INVALID_TICKS`, `INVALID_TRACKS`, `INVALID_TIMING`, `SEQUENCE_NOT_FOUND`, `TEMPLATE_NOT_FOUND`,
`TEMPLATE_IMPORT_FAILED`, `TEMPLATE_IMPORT_AMBIGUOUS`, `TEMPLATE_AMBIGUOUS`,
`NAME_CONFLICT_TEMPLATE`, `UNSUPPORTED_CREATE`, `RENAME_FAILED`, `BIN_FAILED`,
`UNSUPPORTED_OVERWRITE`, `UNSUPPORTED_MOVE` (legacy comment only), `EMPTY_CONTENT`,
`CONTENT_TOO_SHORT`, `TRACK_OCCUPIED`, `SCAN_FAILED`, `ASSET_MISSING`, `ASSET_IMPORT_FAILED`,
`SET_INPOINT_FAILED`, `SET_OUTPOINT_FAILED`, `MEDIA_TOO_SHORT`, `REMOVE_FAILED`, `MOVE_FAILED`,
`PLACEMENT_FAILED`, `PLACEMENT_VERIFICATION_FAILED`, `UNSUPPORTED_EXPORT`, `PRESET_NOT_FOUND`,
`OUTPUT_DIR_MISSING`, `EXPORT_FAILED`, `EXPORT_NO_OUTPUT`, `INTERNAL`. Warnings:
`INTRO_CLAMPED`, `OUTRO_CLAMPED`, `INTRO_DURATION_UNKNOWN`, `OUTRO_DURATION_UNKNOWN`,
`OVERLAY_OUTPOINT_NOT_SET`, `OVERLAY_DURATION_MISMATCH`, `OVERLAY_POSITION_OFF`, `BIN_MOVE_FAILED`,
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
5. **Layout**: in the new sequence put the recording on V1 (at least 28 s), one clip on V2, one
   audio on A1, then call `arrangeSequence` and compare the summary/timeline with the expected
   layout: V4 = `FM_INTRO` (317f from the content start) + `FM_OUTRO` (286f from the content end);
   V3 = `FM_CARD_START` (510f from the content start) → 45f gap → `FM_OVERLAY` (stretched to
   `E − 225f`) → 45f gap → `FM_CARD_END` (from `E − 180f` to `E + 286f`). Re-run `arrangeSequence`
   → identical positions, `removedManaged:5`, `movedClips:0`. Verify audio stayed in sync and
   clip effects/markers on user clips survived.
6. **overwriteClip**: confirm those exact frames on V4/V3 and the six Cross Dissolves at the
   clip edges (intro tail, cardStart tail, overlay head+tail, cardEnd head, outro head), each
   30f, one-sided; no "start-mismatch"/"end-mismatch" errors. Check whether `overwriteClip` uses
   ticks (expected) on v22 vs v25.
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
    asset path → `ASSET_MISSING`; content shorter than 28 s (840f at 30 fps) → `CONTENT_TOO_SHORT`
    before anything is changed (panel shows an Arabic message).
11. **Export**: `exportSequence` with an `.epr` preset and an ASCII output path → returns after
    the encode, `outputPath` exists and plays; `workAreaType` 0/1/2 honoured; then move the file
    to the Arabic final name from Node.
12. **Non-ASCII round trip**: sequence name and `subject` in Arabic → response JSON parses in
    Node and Arabic text is intact (`\uXXXX` escapes are fine). Use a request with a UTF-8 BOM
    once. Optionally test with ExtendScript's native `JSON` removed (not possible in PPro; the
    fallback is covered by `tools/test-host.mjs`).
