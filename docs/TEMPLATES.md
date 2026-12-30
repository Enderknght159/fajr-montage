# Premiere template pack (authored in Premiere 2022)

The pack gives every Fajr Montage lesson a ready-made, empty Premiere sequence
(1920x1080, 30.00 fps, 5 video + 5 audio tracks) plus the default export preset.
It is authored **inside Premiere Pro 2022 (22.2.0)** and saved by that version
(`Project Version="40"`), so Premiere 2022-2025 can open and import it.

| Artifact | Purpose |
|---|---|
| `project sample/fajr_templates_22.prproj` | Raw capture saved by Premiere 22.2: bin **Fajr Templates** with the 7 empty template sequences, nothing else |
| `library/templates/fajr_templates.prproj` | Normalized, deterministic gzip copy of that capture (the file bundled in the installer) |
| `library/templates/sequences.json` | `{"sequences":[{"name":"_FM_TPL_تفسير","id":"<Sequence ObjectUID>"}, …]}` — read by the ExtendScript host for `app.project.importSequences(path, ids)` |
| `library/presets/default.epr` | H.264 preset `01 - Match Source - High bitrate.epr` copied from the local Premiere Pro 2022 install (see `library/presets/README.md`) |
| `tools/build-templates.py` | Builder/validator (Python stdlib only: `gzip`, `xml.etree.ElementTree`) |
| `tools/test-templates.mjs` | Offline validator (Node built-ins only) |

## Why a 22.2-authored capture instead of the old offline build

The first pack was built offline by cloning an empty sequence out of the older
sample `project sample/مونتاج دروس الفجر.prproj`. That sample had been saved by
**Premiere 26.0.2**: its `Project Version` was **45** (with newer per-class
versions such as `Sequence v12`, `ProjectSettings v21`, `VideoTrackGroup v13`).
Premiere 22.2 refused to import it — the panel showed
`The template project could not be imported into the current project`
(`TEMPLATE_IMPORT_FAILED`). The project container is the same gzip XML
(`PremiereData Version="3"`) in both versions; the incompatibility is the
version number and the newer fields, not a different file format.

The fix is a real capture: `project sample/fajr_templates_22.prproj` was created
and saved manually in the installed Premiere 22.2 (Project Version 40). Each of
its 7 sequences is an empty `1920x1080` sequence inside the `Fajr Templates`
bin. The installer ships only the normalized copy in `library/templates/`.

## What the builder does

1. **Reads** `project sample/fajr_templates_22.prproj`, decompresses it and
   applies three text-level normalizations (everything else stays byte-identical):
   - **Frame rate 24 -> 30.00 fps.** The manual capture was created at 24.000 fps
     (tick rate `10584000000`); all 14 occurrences (7 `VideoTrackGroup` + 7
     `DataTrackGroup`) are rewritten to `8467200000` ticks/s
     (`254016000000 / 30`). Audio stays at `5292000` ticks/s (48 kHz).
   - **Project-panel item names.** The 7 `ClipProjectItem/ProjectItem/Name`
     values still held the stale default name `21-6-2026 (1)`; each is replaced
     by the name of its `MasterClip` (`_FM_TPL_…`).
   - **Machine state.** `project.settings.lastknowngoodprojectpath` (the temp
     path of the capture) is removed and the 2 non-empty
     `MZ.PrefixKey.OpenSequenceGuidList.N` entries are emptied.
2. **Validates the structure** with ElementTree: `PremiereData Version="3"`,
   `Project Version="40"` (anything newer is rejected as incompatible with
   Premiere 2022), exactly the 7 template names, one bin `Fajr Templates` with
   7 `ClipProjectItem`s whose `MasterClip` -> `Clip` -> `SequenceSource` refs
   resolve to the matching named `Sequence`.
3. **Checks every template graph** (reference closure of each `Sequence`):
   - no `*TrackItem`, `Media`, `*MediaSource`, `VideoFilterComponent` or
     `SecondaryContent`; track `ClipItems`/`TransitionItems` hold no items;
   - exactly one `VideoTrackGroup`, `AudioTrackGroup`, `DataTrackGroup`;
   - at least 4 video tracks and 4 audio tracks (the capture has 5 + 5), all
     indices sequential, each pointing at a `VideoClipTrack` / `AudioClipTrack`
     inside the graph; `NextTrackID = tracks+1` (video) and `tracks+2` (audio,
     counting the master mix track);
   - `FrameRect 0,0,1920,1080`, video/data `FrameRate 8467200000` (30.00 fps),
     audio `FrameRate 5292000` (48 kHz), sequence preview 1920x1080.
4. **Rejects leaks**: lesson markers (`20261025`, `20261021`, `20260531`),
   machine paths (`C:\Users`, `AppData`, `HADI`, the capture's temp name,
   `D:\`, `Downloads`), stale item name `21-6-2026`, non-empty open-sequence
   lists, absolute media paths. (The ordinary ingest preset path under
   `C:\Program Files\Adobe\Adobe Premiere Pro 2022\...` is a Premiere default
   and stays.)
5. **Writes** the normalized XML as deterministic gzip (`mtime=0`, no file name,
   no extra flags), `sequences.json` in canonical subject order (UTF-8, no BOM,
   LF), and copies the preset. A failing validation aborts with exit code 1
   before anything is written.

## Output shape

About 538 top-level objects: `<Project ObjectRef="1"/>`, `Project`, settings
(`ProjectSettings`, `VideoSettings`, `AudioSettings`, compile/capture settings,
`IngestSettings`, `ScratchDiskSettings`, `WorkspaceSettings`,
`DefaultSequenceSettings`), `RootProjectItem`, 1 `BinProjectItem`
(`Fajr Templates`), and 7 sequence subgraphs. Each subgraph holds the
`Sequence`, `VideoTrackGroup` + 5 `VideoClipTrack`, `AudioTrackGroup` +
5 `AudioClipTrack` + `AudioMixTrack` + `AudioTrackInlet` + pan processors +
meter/fader chains, `DataTrackGroup`, and the project-item wrapper
(`ClipProjectItem`, `MasterClip`, `ClipLoggingInfo`, `VideoClip`, `AudioClip`,
`VideoSequenceSource`, `AudioSequenceSource`, serializers, secondary content).
There are no `Media`, `*TrackItem`, transition or filter objects, and no
non-empty media `FilePath` values. The `VideoClip`/`AudioClip` objects exist
only as the 7+7 sequence-link wrappers.

`sequences.json` ids are the `Sequence` `ObjectUID`s of the 22.2 capture.

## Validation

```
python tools/build-templates.py
node tools/test-templates.mjs
```

`tools/test-templates.mjs` runs 14 offline checks: files present; gzip valid
with `mtime=0`/no name; XML well-formed with `PremiereData Version="3"` and
`Project Version="40"`; no duplicate IDs/UIDs and every ref resolves; exactly
7 `_FM_TPL_` sequences; no leak tokens, machine path pref, stale item name,
non-empty open-sequence entry or absolute media path; every template graph
empty; `>=4` video/audio tracks (5/5 here) with correct `NextTrackID`, frame
rect, 30.00 fps video/data, 48 kHz audio and 1920x1080 preview; graphs pairwise
disjoint; `RootProjectItem -> "Fajr Templates" bin -> 7 ClipProjectItems ->
MasterClip -> sequence sources -> matching Sequence`; only the 7 wrappers and
the bin remain; the source capture is gzip XML with `Project Version="40"`;
`sequences.json` has 7 entries in canonical order whose names/ids match the
`Sequence` names/`ObjectUID`s; `default.epr` is >= 20 KB with an `.epr` header
and its source is cited in `library/presets/README.md`.

Determinism: two consecutive builds produce identical bytes.

## Version compatibility

- **Target:** Premiere Pro 2022 (22.2.0, build 128) installed on this machine.
  Its saved projects use `Project Version="40"`; the pack inherits that.
- **Older pack (archived in git history up to `37b2bbe`):** built from the
  26.0.2 sample (`Project Version="45"`); Premiere 22.2 refuses to import it.
  The 26.0.2 sample `project sample/مونتاج دروس الفجر.prproj` is kept only as a
  historical reference and is no longer read by the builder.
- Premiere 2023-2025 open Version 40 projects (forward compatible). A Version
  40 project never opens in a *newer-format-requiring* older build than 22.0.

## Live checklist (Premiere 22.2 + MCP bridge)

1. Open `library/templates/fajr_templates.prproj` in Premiere 22.2 — expect no
   "saved by a newer version" / repair dialog; `Project Version` stays 40.
2. Project panel shows bin **Fajr Templates** with 7 items named
   `_FM_TPL_تفسير … _FM_TPL_أصول`; no offline-media warnings.
3. Sequence settings show 1920x1080, **30.00 fps**; timeline shows V1–V5 and
   A1–A5, empty.
4. From a lesson project, run `app.project.importSequences(fajr_templates.prproj,
   ids)` with ids from `sequences.json`, then clone + rename via the host's
   `createSequence`, arrange and export.

Status (this build): offline checks pass 14/14. The source capture was opened
and saved by Premiere 22.2, but the normalized bundle itself has not yet been
re-opened live (the MCP Bridge panel was closed when the Premiere session
ended). The 30.00 fps tick normalization and the item-name fix are byte-level
edits of the 22.2 capture and must be confirmed by opening
`library/templates/fajr_templates.prproj` in Premiere 22.2 (steps 1–4).
