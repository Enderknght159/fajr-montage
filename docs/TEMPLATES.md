# Premiere template pack (offline build)

The pack gives every Fajr Montage lesson a ready-made, empty Premiere sequence
(1920x1080, 30 fps, 4 video + 4 audio tracks) plus the default export preset.

| Artifact | Purpose |
|---|---|
| `library/templates/fajr_templates.prproj` | Clean Premiere project: bin **Fajr Templates** with 7 empty sequences, nothing else |
| `library/templates/sequences.json` | `{"sequences":[{"name":"_FM_TPL_تفسير","id":"<Sequence ObjectUID>"}, …]}` — read by the ExtendScript host for `app.project.importSequences(path, ids)` |
| `library/presets/default.epr` | H.264 preset `01 - Match Source - High bitrate.epr` copied from the local Premiere Pro 2022 install (see `library/presets/README.md`) |
| `tools/build-templates.py` | Deterministic builder (Python stdlib only: `gzip`, `xml.etree.ElementTree`, `uuid`) |
| `tools/test-templates.mjs` | Offline validator (Node built-ins only) |

## Why offline

The `premiere-pro` MCP bridge was not available while this pack was built, so
nothing here was created or saved by Premiere itself. Instead the builder
transforms the valid sample project `project sample/مونتاج دروس الفجر.prproj`
(gzip-compressed XML, `PremiereData Version="3"`, 882 top-level objects, 4
sequences of which `20261025 فقه 134` is empty) by structurally cloning the
empty sequence and rewriting every identifier. No binary or opaque blob is
invented; every object in the output is a byte-level descendant of one that
Premiere wrote.

## What the builder does

1. **Reads the sample** as raw text and as an ElementTree. Top-level elements
   are kept as original text slices, so untouched objects stay byte-identical
   (LF endings, tab indentation, declaration `<?xml version="1.0" encoding="UTF-8" ?>`).
2. **Finds the empty sequence generically**: the one `Sequence` whose reachable
   graph contains no `*TrackItem` object (track items are top-level objects
   referenced from track `ClipItems`, not inline). It then finds the
   `ClipProjectItem` that links to it through
   `ClipProjectItem → MasterClip → AudioClip/VideoClip → Source
   (Audio/VideoSequenceSource) → Sequence`. That closed subgraph is 64 objects
   (the sequence's 50 + the item wrapper's 14). The item's display name in the
   sample (`20260531 تفسير 104`) differs from the sequence name; both are
   rewritten per template.
3. **Keeps** the `Project` object (with its nested view-state ID space
   untouched), `RootProjectItem`, and the settings closure the Project pulls in
   (ObjectIDs 3–39: ProjectSettings, compile/preview settings, scratch disks,
   ingest, workspace, `DefaultSequenceSettings`). Everything else — the three
   lesson sequences, all bins, media, master clips, clip items, tracks, effects —
   is dropped.
4. **Clones the subgraph 7 times**, one per name in
   `_FM_TPL_تفسير, _FM_TPL_حديث, _FM_TPL_فقه, _FM_TPL_مصطلح, _FM_TPL_تصوف,
   _FM_TPL_نحو, _FM_TPL_أصول`:
   - All 11 object GUIDs per clone (`Sequence`, `ClipProjectItem`,
     `MasterClip`, 4 `VideoClipTrack`, 4 `AudioClipTrack`) get fresh UUIDs from
     `uuid5(NS, "seq/<name>/<old>")` — deterministic, never random.
   - The 9 internal GUIDs (audio track / mix track `<ID>`, `ClipID`s,
     `Seq.ExportID`) get fresh `uuid5` values per clone as well. Media-type and
     renderer constants (`228cda18…` video, `80b8e3d5…` audio, `d8143ffe…` data,
     `9678af98…` editing mode, `fc3cd4d9…` preview format) are never remapped.
     No text GUID inside the subgraph equals an object UID, so reference
     remapping is purely attribute-driven (`ObjectRef`, `ObjectURef`,
     `ObjectID`, `ObjectUID`) plus the internal-ID list.
   - The 52 numeric `ObjectID`s per clone are allocated sequentially from 795
     (sample max was 794); the Project's `NextID` (1000051) stays untouched and
     is far above the highest allocated ID (1158).
   - `Sequence/Name`, `MasterClip/Name`, `ClipLoggingInfo/ClipName` and
     `ClipProjectItem/ProjectItem/Name` are all set to the template name.
   - `"OutPath":"…"` inside the sequence's `ExportSettings.Info.*` JSON memory
     strings is blanked (it pointed at lesson folders on `D:\` and the desktop).
5. **Trims the video tracks to 4.** The sample's empty `VideoTrackGroup` has 5
   empty `VideoClipTrack`s (indices 0–4, `<ID>` 1–5, `NextTrackID` 6). The
   clone drops the last one (`Track Index="4"`, sample UID
   `a4340682-896a-4f98-9427-39afee0f31e5`, referenced only from that Tracks
   list), rewrites `NextTrackID` to 5 and removes the track object; the
   `AudioTrackGroup` already has 4 `AudioClipTrack`s (`NextTrackID` 6 counts
   the master mix track). Frame data is kept: `FrameRect 0,0,1920,1080`, video
   `FrameRate` 8467200000 ticks/s (= 254016000000 / 30, i.e. 30 fps), audio
   `FrameRate` 5292000 ticks/s (48 kHz), sequence preview size 1920x1080.
6. **Adds the bin.** `RootProjectItem/ProjectItemContainer/Items` is rewritten
   to hold exactly one item: a new `BinProjectItem` named `Fajr Templates`
   (UID `uuid5(NS, "bin/Fajr Templates")`) whose `Items` list the 7 cloned
   `ClipProjectItem`s in canonical order. The bin is modelled on the sample's
   own bin objects.
7. **Edits to the Project object** (kept otherwise byte-identical):
   - the 8 `ExportSettings.Info.*` JSON strings inside its Node properties have
     their stale `"OutPath"` values blanked (they pointed at a lesson folder on
     `D:\` and at desktop `.x` files named after a lesson);
   - the `project.settings.lastknowngoodprojectpath` pref (sample path on the
     original editor's machine) is removed;
   - `MZ.PrefixKey.OpenSequenceGuidList.1/2/3`, which held the UIDs of three
     removed lesson sequences (dangling open-tab state), are emptied to
     `<MZ.PrefixKey.OpenSequenceGuidList.N/>`.
   `MZ.NextSequenceIndex` stays 2 (cosmetic counter only). The builder also
   refuses to finish if any sample `ObjectUID` other than the kept
   `RootProjectItem` still appears anywhere in the output text, so no dangling
   text reference to dropped lesson objects can survive.
8. **Writes** XML with declaration, gzip with `mtime=0`, no file name and no
   extra flags (byte-identical across runs), then `sequences.json`
   (UTF-8, no BOM, LF, `ensure_ascii=False`) and copies the preset.

Self-verification runs **before** anything is written: the builder re-parses
its own output, resolves every reference, rejects duplicate IDs/UIDs, checks
the 7 names, track counts, emptiness and forbidden tokens. A failing check
aborts with exit code 1 and leaves the previous outputs untouched.

## Output shape

482 top-level objects: the `<Project ObjectRef="1"/>` link, `Project` (1),
`RootProjectItem`, 37 settings objects, 1 `BinProjectItem`, and 7 × 63
template objects. Phases per template: `Sequence` (1), `VideoTrackGroup` +
4 `VideoClipTrack` (5), `AudioTrackGroup` + 4 `AudioClipTrack` + `AudioMixTrack`
+ `AudioTrackInlet` + 4 `StereoToStereoPanProcessor` + `DefaultPanProcessor` +
audio chains/faders/meters/params (28), `DataTrackGroup` + `VideoComponentChain`
(2), the item wrapper: `ClipProjectItem`, `MasterClip`, `ClipLoggingInfo`,
`VideoClip`, `AudioClip`, `AudioSequenceSource`, `VideoSequenceSource`,
2 `SecondaryContent`, channel-group/vector/channel serializers, wrapper audio
chain (14), plus the per-track audio component chains/params. There are no
`Media`, `*MediaSource`, `*TrackItem`, `VideoFilterComponent` or media `FilePath`
objects anywhere; `VideoClip`/`AudioClip` exist only as the 7+7 sequence-link
wrappers, one pair per item, exactly as in the sample's empty-sequence item.

`sequences.json` ids are the `Sequence` `ObjectUID`s, in canonical order, so
`app.project.importSequences(<abs path to fajr_templates.prproj>, ids)` can pull
any subset of the templates into a lesson project.

## Validation

```
python tools/build-templates.py
node tools/test-templates.mjs
python -c "import gzip,xml.etree.ElementTree as ET; ET.parse(gzip.open(r'library/templates/fajr_templates.prproj','rb'))"
```

`tools/test-templates.mjs` (14 checks, all offline) asserts: files present;
gzip valid with `mtime=0`/no name; XML well-formed with declaration and
`PremiereData Version="3"`; no duplicate `ObjectID`/`ObjectUID`; every
`ObjectRef` resolves to an `ObjectID` and every `ObjectURef` to an `ObjectUID`
(Project's nested local ID space handled separately); exactly 7 `Sequence`
objects with the 7 `_FM_TPL_` names; no lesson markers (`20261025`, `20261021`,
`20260531`) and no stale path fragments (`D:\`, `D:/`, `Downloads`,
`alrifaee`) anywhere; every template graph is empty (no `*TrackItem`, clips,
media, transitions, components); 4 video + 4 audio tracks with `NextTrackID`
5 / 6, `FrameRect 0,0,1920,1080`, 30 fps and 48 kHz tick rates and preview size
1920x1080; template graphs pairwise disjoint; RootProjectItem → `Fajr
Templates` bin → 7 `ClipProjectItem`s → `MasterClip` → clips → sequence
sources → the matching named `Sequence`; only one bin and only the 7 sequence
wrappers remain; open-sequence lists empty; `sequences.json` (no BOM) has 7
entries whose names and ids equal the `Sequence` names / `ObjectUID`s in order;
`default.epr` ≥ 20 KB with an `.epr` header and its source cited in
`library/presets/README.md`. It prints a PASS/FAIL line and detail per check and
exits non-zero on any failure.

Determinism: two consecutive builds produce identical bytes.

Final build verified on 2026-12-30 (`python tools/build-templates.py` exit 0,
`node tools/test-templates.mjs` exit 0, **14/14 checks passed**):

| Artifact | Size | SHA-256 |
|---|---|---|
| `library/templates/fajr_templates.prproj` | 68,976 bytes gzip (683,725 bytes UTF-8 XML, 482 top-level objects) | `e713b3eef0289be508070af0f87320d8ff96f9257fab734320c07ac8dbdd31e2` |
| `library/templates/sequences.json` | 710 bytes | `aeb46664d7294922628cbab5240c3565ccb4a6dcaa3e94e7c82829ecf67c2dc3` |
| `library/presets/default.epr` | 80,131 bytes | `ff8a22fdae0c67e0e42c26c1dd9503eae3757b9842c4664b49dd34c1bf637dfc` |

The gzip header is `1f 8b 08 00` with `mtime = 0` and flags `0`; Python's
`gzip` + `xml.etree.ElementTree` parse the file as `PremiereData Version="3"`
with 482 top-level children. The three open-sequence entries read back as
`<MZ.PrefixKey.OpenSequenceGuidList.1/>`, `.3/`, `.2/`.

Two bugs found and fixed while getting to 14/14, recorded for anyone editing
the builder: the sample's empty-sequence detection has to follow references
(track items are top-level objects, not inline); and the first fully-built
pack still failed the open-sequence check because the `Project` block carried
the UIDs of the removed lesson sequences — the builder now empties those
entries and rejects leftover sample UIDs.

## Version compatibility (discovered while inspecting the sample)

- The sample's Project Node records `MZ.BuildVersion.Created = "26.0.2x2 -
  18/06/2026"` (Modified `30/12/2026`); it has `Project Version="45"` and
  `PremiereData Version="3"`, and its object ClassIDs/GUIDs come from that
  26.x line. The sample was therefore written by **Premiere Pro 26.0.2**, not
  by Premiere Pro 2022.
- The Premiere installed on this machine is **Premiere Pro 2022 (22.2)**
  (that is also where `library/presets/default.epr` was copied from). The
  output inherits the sample's `Version="45"` objects, 26.x-era properties
  (`ProjectViewState.List Version="3"`, `MZ.Sequence.*`, `ExportSettings.Info.*`)
  and therefore the same compatibility risk as the sample: a 22.2 build may
  refuse, upgrade or mis-read a Version 45 project.
- This has **not** been tested: whether Premiere 2022 opens the pack, and
  whether it opens the original sample either, is unknown until someone opens
  it. If 22.2 rejects it, either open the pack in a Premiere that already opens
  the sample, or re-save the sample once in the installed Premiere and re-run
  `python tools/build-templates.py` (the builder discovers the empty sequence
  and its project item by structure, not by hard-coded IDs, so a re-saved
  sample works as input as long as it still has one empty sequence with the
  4+4/+1 track layout).

## Honest limitations

- **Not opened, not smoke-tested in Premiere.** The MCP bridge was unavailable,
  so no live open/save/export of `fajr_templates.prproj` happened. Validation is
  structural (XML, gzip, reference graph, counts) — 14/14 offline checks pass,
  but they cannot prove that Premiere accepts the grafted project, the new bin,
  the regenerated track IDs, or the 26.0.2-era `Version="45"` objects (see the
  version note above: the installed Premiere is 2022 / 22.2).
- The empty sequences' `VideoClipTrack` `<ID>`s are the sample's 1–4; the
  dropped 5th track took `<ID>5` with it, so video track numbering matches
  `NextTrackID 5`. Live check needed that Premiere shows V1–V4 and A1–A4 and
  keeps track targeting.
- Regenerated GUIDs are `uuid5` (version-5 UUIDs) instead of random v4. They
  are syntactically valid GUIDs; no known Premiere rule requires v4, but this
  is untested live.
- `MZ.NextSequenceIndex` (2), `NextID` (1000051) and the Project's view state
  are carried over unchanged from the sample; they are counters/UI state and
  are not referenced by any object.
- The bundled preset is copied from the local Premiere 2022 installation; it is
  Adobe's system preset, bundled for use with the installed Premiere.

## Rebuilding and live checklist

```
python tools/build-templates.py      # rewrites library/templates/* and library/presets/default.epr
node tools/test-templates.mjs        # must print 14/14 checks passed
```

When a live Premiere (or the MCP bridge) is available, check in this order:

1. Open `library/templates/fajr_templates.prproj` directly — expect no repair
   or "created by a newer version" dialog; if 22.2 refuses, record the exact
   message (see version note above).
2. Project panel shows bin **Fajr Templates** with exactly 7 items named
   `_FM_TPL_تفسير … _FM_TPL_أصول`, no offline-media warnings, no missing media.
3. Open each sequence: settings show 1920x1080, 30 fps; timeline shows V1–V4
   and A1–A4, empty, no clips; track targeting sane.
4. From a lesson project, run the host's
   `app.project.importSequences(fajr_templates.prproj, ids)` with ids from
   `sequences.json` — expect 7 sequences (or a subset) imported under a new bin.
5. Apply `library/presets/default.epr` to an export of an imported template and
   confirm H.264 "Match Source – High bitrate" appears and a short test render
   completes.
6. If anything fails, note which step, re-check the sample in the same
   Premiere version, and adjust `tools/build-templates.py` before changing the
   sample-derived structure.
