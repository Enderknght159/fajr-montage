#!/usr/bin/env python3
"""Builder + validator for the Fajr Montage Premiere template pack.

Source of truth: `project sample/fajr_templates_22.prproj`, authored and saved
inside Premiere Pro 2022 (22.2.0) so the pack opens on Premiere 2022-2025
(Project Version 40, NOT a file re-saved by a newer Premiere).

The authored source contains the 7 empty template sequences inside the
"Fajr Templates" bin. This script normalizes the capture for distribution
without touching the original file:

  * sequence frame rate 24.000 fps (10584000000 ticks/s) -> 30.000 fps
    (8467200000 ticks/s);
  * project-panel item names copied from their MasterClip names (the Project
    panel still showed the stale default name "21-6-2026 (1)");
  * removes the machine-specific `project.settings.lastknowngoodprojectpath`
    and empties the `OpenSequenceGuidList.*` entries;
  * writes a deterministic gzip stream (mtime=0, no file name);
  * writes `library/templates/sequences.json` in the canonical subject order;
  * bundles the default export preset (copied from Premiere 2022, untouched).

Stdlib only. Deterministic: same input -> byte-identical outputs.

Usage:
    python tools/build-templates.py
"""

from __future__ import annotations

import gzip
import io
import json
import os
import re
import shutil
import sys
import uuid
import xml.etree.ElementTree as ET

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SAMPLE = os.path.join(ROOT, "project sample", "fajr_templates_22.prproj")
OUT_DIR = os.path.join(ROOT, "library", "templates")
OUT_PROJ = os.path.join(OUT_DIR, "fajr_templates.prproj")
OUT_SEQ = os.path.join(OUT_DIR, "sequences.json")
PRESET_DIR = os.path.join(ROOT, "library", "presets")
PRESET_OUT = os.path.join(PRESET_DIR, "default.epr")

TEMPLATE_NAMES = [
    "_FM_TPL_تفسير",
    "_FM_TPL_حديث",
    "_FM_TPL_فقه",
    "_FM_TPL_مصطلح",
    "_FM_TPL_تصوف",
    "_FM_TPL_نحو",
    "_FM_TPL_أصول",
]
BIN_NAME = "Fajr Templates"

# Premiere 22.2 (the installed target) writes Project Version 40.
# Version 45 = Premiere 26 and is rejected by Premiere 2022-2025.
SOURCE_PROJECT_VERSION = "40"
MAX_PROJECT_VERSION = 40

WANT_MIN_VIDEO_TRACKS = 4
WANT_MIN_AUDIO_TRACKS = 4
VIDEO_FPS_TICKS_30 = "8467200000"  # 254016000000 / 30
VIDEO_FPS_TICKS_24 = "10584000000"  # 254016000000 / 24 (fixup from the manual capture)
AUDIO_FPS_TICKS = "5292000"  # 254016000000 / 48000
FRAME_RECT = "0,0,1920,1080"
PREVIEW_W = "1920"
PREVIEW_H = "1080"

PRESET_CANDIDATES = [
    os.path.join(
        r"C:\Program Files\Adobe\Adobe Premiere Pro 2022\MediaIO\systempresets\4E49434B_48323634",
        "01 - Match Source - High bitrate.epr",
    ),
    os.path.join(
        r"C:\Program Files\Adobe\Adobe Premiere Pro 2022\MediaIO\systempresets\4E49434B_48323634",
        "00 - Match Source - High bitrate.epr",
    ),
    os.path.join(
        r"C:\Program Files\Adobe\Adobe Premiere Pro 2022\MediaIO\systempresets\4E49434B_48323634",
        "YouTube 1080p HD.epr",
    ),
]
PRESET_MIN_BYTES = 20 * 1024

# Lesson markers and machine-specific fragments that must never leak into the pack.
FORBIDDEN_TOKENS = [
    "20261025", "20261021", "20260531", "D:\\", "D:/", "Downloads", "alrifaee",
    "C:\\Users", "C:/Users", "AppData", "author22", "HADI", "fajr_templates_22",
]
STALE_ITEM_NAME = "21-6-2026 (1)"


class BuildError(RuntimeError):
    pass


def gzip_deterministic(data: bytes) -> bytes:
    buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=buf, compresslevel=9, mtime=0) as gz:
        gz.write(data)
    return buf.getvalue()


def read_source() -> str:
    if not os.path.isfile(SAMPLE):
        raise BuildError(f"authored Premiere 22 project not found: {SAMPLE}")
    with gzip.open(SAMPLE, "rb") as fh:
        raw = fh.read()
    return raw.decode("utf-8")


# --------------------------------------------------------------------------
# Text normalization (keeps every other byte of the authored project intact)
# --------------------------------------------------------------------------


def normalize_fps(text: str) -> tuple[str, int]:
    before = text.count(VIDEO_FPS_TICKS_24)
    text = text.replace(VIDEO_FPS_TICKS_24, VIDEO_FPS_TICKS_30)
    return text, before


def normalize_item_names(text: str) -> tuple[str, int, int]:
    """Copy each MasterClip name onto its ClipProjectItem's ProjectItem/Name."""
    masters = {}
    for m in re.finditer(r'(?s)<MasterClip ObjectUID="([0-9a-fA-F-]{36})"[^>]*>(.*?)</MasterClip>', text):
        nm = re.search(r"<Name>([^<]*)</Name>", m.group(2))
        if nm:
            masters[m.group(1)] = nm.group(1)

    changed = 0
    total = 0
    item_re = re.compile(r'(?s)<ClipProjectItem ObjectUID="([0-9a-fA-F-]{36})"[^>]*>.*?</ClipProjectItem>')

    def fix(m):
        nonlocal changed, total
        total += 1
        block = m.group(0)
        mc = re.search(r'<MasterClip ObjectURef="([0-9a-fA-F-]{36})"/>', block)
        if not mc or mc.group(1) not in masters:
            raise BuildError(f"ClipProjectItem {m.group(1)} has no resolvable MasterClip")
        want = masters[mc.group(1)]
        nm = re.search(r"<Name>([^<]*)</Name>", block)
        if not nm:
            raise BuildError(f"ClipProjectItem {m.group(1)} has no Name")
        if nm.group(1) != want:
            block = block[: nm.start(1)] + want + block[nm.end(1):]
            changed += 1
        return block

    text = item_re.sub(fix, text)
    return text, total, changed


def normalize_project_prefs(text: str) -> tuple[str, int]:
    """Drop the machine path pref and empty the open-sequence tab list."""
    text, n = re.subn(
        r"\n\t+<project\.settings\.lastknowngoodprojectpath>.*?</project\.settings\.lastknowngoodprojectpath>",
        "",
        text,
        count=1,
    )
    if n != 1:
        raise BuildError("project.settings.lastknowngoodprojectpath not found exactly once")
    text, n2 = re.subn(
        r"<MZ\.PrefixKey\.OpenSequenceGuidList\.(\d+)>([^<]*)</MZ\.PrefixKey\.OpenSequenceGuidList\.\1>",
        lambda m: f"<MZ.PrefixKey.OpenSequenceGuidList.{m.group(1)}/>"
        if re.fullmatch(r"[0-9a-fA-F-]{36}", m.group(2).strip())
        else m.group(0),
        text,
    )
    if n2 < 1:
        raise BuildError("OpenSequenceGuidList entries not found")
    leftover = re.findall(r"<MZ\.PrefixKey\.OpenSequenceGuidList\.\d+>([^<]+)</", text)
    if leftover:
        raise BuildError(f"OpenSequenceGuidList still references {leftover}")
    return text, n2


# --------------------------------------------------------------------------
# Structural validation
# --------------------------------------------------------------------------


class Graph:
    def __init__(self, text: str):
        self.root = ET.fromstring(text)
        self.top = [el for el in self.root if not (el.tag == "Project" and "ObjectID" not in el.attrib and el.attrib.get("ObjectRef"))]
        self.byid = {}
        self.byuid = {}
        for el in self.root:
            if el.tag == "Project":
                continue  # nested local ID space
            if "ObjectID" in el.attrib:
                if el.attrib["ObjectID"] in self.byid:
                    raise BuildError(f"duplicate ObjectID {el.attrib['ObjectID']}")
                self.byid[el.attrib["ObjectID"]] = el
            if "ObjectUID" in el.attrib:
                if el.attrib["ObjectUID"] in self.byuid:
                    raise BuildError(f"duplicate ObjectUID {el.attrib['ObjectUID']}")
                self.byuid[el.attrib["ObjectUID"]] = el

    def refs(self, el):
        out = []
        for s in el.iter():
            r = s.attrib.get("ObjectRef")
            if r is not None:
                if r not in self.byid:
                    raise BuildError(f"unresolved ObjectRef {r} in <{el.tag}>")
                out.append(("I", r))
            u = s.attrib.get("ObjectURef")
            if u is not None:
                if u not in self.byuid:
                    raise BuildError(f"unresolved ObjectURef {u} in <{el.tag}>")
                out.append(("U", u))
        return out

    def target(self, k):
        return self.byid[k[1]] if k[0] == "I" else self.byuid[k[1]]

    def closure(self, seed):
        seen = set()
        stack = [seed]
        while stack:
            k = stack.pop()
            if k in seen:
                continue
            seen.add(k)
            stack.extend(self.refs(self.target(k)))
        return seen


def validate(text: str, graph: Graph) -> dict:
    root = graph.root
    if root.tag != "PremiereData" or root.attrib.get("Version") != "3":
        raise BuildError("root is not PremiereData Version 3")

    proj_defs = [el for el in root if el.tag == "Project" and el.attrib.get("ObjectID") == "1"]
    if len(proj_defs) != 1:
        raise BuildError("missing Project ObjectID=1 definition")
    proj = proj_defs[0]
    version = proj.attrib.get("Version")
    if version is None or not version.isdigit():
        raise BuildError("Project has no numeric Version")
    if int(version) > MAX_PROJECT_VERSION:
        raise BuildError(
            f"source project Version={version} is newer than Premiere 2022 ({SOURCE_PROJECT_VERSION}); "
            "re-save it in Premiere 2022"
        )
    if version != SOURCE_PROJECT_VERSION:
        raise BuildError(f"source project Version={version}, expected {SOURCE_PROJECT_VERSION}")

    # Top-level Project reference must point to the definition.
    proj_refs = [el for el in root if el.tag == "Project" and el.attrib.get("ObjectRef") == "1"]
    if len(proj_refs) != 1:
        raise BuildError("top-level Project ObjectRef=1 reference missing")

    # Project block: prefs cleaned, refs resolve.
    for s in proj.iter():
        r = s.attrib.get("ObjectRef")
        u = s.attrib.get("ObjectURef")
        if r is not None and r not in graph.byid and r not in {x.attrib.get("ObjectID") for x in proj.iter()}:
            raise BuildError(f"Project ref {r} does not resolve")
        if u is not None and u not in graph.byuid:
            raise BuildError(f"Project URef {u} does not resolve")
    if "lastknowngoodprojectpath" in text:
        raise BuildError("machine path pref leaked")
    for m in re.finditer(r"<MZ\.PrefixKey\.OpenSequenceGuidList\.\d+>([^<]*)</MZ\.PrefixKey\.OpenSequenceGuidList\.\d+>", text):
        if m.group(1).strip():
            raise BuildError("open-sequence list is not empty")

    seqs = [el for el in root if el.tag == "Sequence"]
    if len(seqs) != len(TEMPLATE_NAMES):
        raise BuildError(f"expected {len(TEMPLATE_NAMES)} Sequence objects, found {len(seqs)}")
    names = [(el.findtext("Name") or "").strip() for el in seqs]
    if sorted(names) != sorted(TEMPLATE_NAMES):
        raise BuildError(f"sequence names mismatch: {names}")
    if len(set(names)) != len(names):
        raise BuildError("duplicate sequence names")

    entry_by_name = {}
    for seq, name in zip(seqs, names):
        uid = seq.attrib.get("ObjectUID")
        if not uid or not re.fullmatch(r"[0-9a-fA-F-]{36}", uid):
            raise BuildError(f"{name}: bad Sequence ObjectUID")
        entry_by_name[name] = uid
        g = graph.closure(("U", uid))
        for k in g:
            el = graph.target(k)
            if el.tag.endswith("TrackItem"):
                raise BuildError(f"{name}: graph contains <{el.tag}>")
            if el.tag in ("Media", "VideoMediaSource", "AudioMediaSource", "VideoFilterComponent", "SecondaryContent"):
                raise BuildError(f"{name}: graph contains <{el.tag}>")

        groups = {}
        for k in g:
            el = graph.target(k)
            if el.tag in ("VideoTrackGroup", "AudioTrackGroup", "DataTrackGroup"):
                groups.setdefault(el.tag, []).append(el)
        for tag in ("VideoTrackGroup", "AudioTrackGroup", "DataTrackGroup"):
            if len(groups.get(tag, [])) != 1:
                raise BuildError(f"{name}: expected 1 {tag}, found {len(groups.get(tag, []))}")

        vg = groups["VideoTrackGroup"][0]
        ag = groups["AudioTrackGroup"][0]
        dg = groups["DataTrackGroup"][0]

        def track_refs(group):
            tracks = group.find("TrackGroup/Tracks")
            return [] if tracks is None else list(tracks.findall("Track"))

        def check_group(group, label, min_tracks, expected_kind):
            trs = track_refs(group)
            if len(trs) < min_tracks:
                raise BuildError(f"{name}: {label} track count {len(trs)} < {min_tracks}")
            for i, t in enumerate(trs):
                if t.attrib.get("Index") != str(i):
                    raise BuildError(f"{name}: {label} track index {t.attrib.get('Index')} at position {i}")
                uref = t.attrib.get("ObjectURef")
                target = graph.byuid.get(uref)
                if target is None or target.tag != expected_kind:
                    raise BuildError(f"{name}: {label} track {i} -> {target.tag if target is not None else 'missing'}")
                if ("U", uref) not in g:
                    raise BuildError(f"{name}: {label} track {i} is outside the sequence graph")
                for k in graph.closure(("U", uref)):
                    if graph.target(k).tag.endswith("TrackItem"):
                        raise BuildError(f"{name}: {label} track {i} contains a TrackItem")
            return len(trs)

        vn = check_group(vg, "video", WANT_MIN_VIDEO_TRACKS, "VideoClipTrack")
        an = check_group(ag, "audio", WANT_MIN_AUDIO_TRACKS, "AudioClipTrack")
        if (vg.findtext("FrameRect") or "").strip() != FRAME_RECT:
            raise BuildError(f"{name}: FrameRect {(vg.findtext('FrameRect') or '').strip()!r}")
        if (vg.findtext("TrackGroup/FrameRate") or "").strip() != VIDEO_FPS_TICKS_30:
            raise BuildError(f"{name}: video FrameRate {(vg.findtext('TrackGroup/FrameRate') or '').strip()!r} is not 30 fps")
        if (vg.findtext("TrackGroup/NextTrackID") or "").strip() != str(vn + 1):
            raise BuildError(f"{name}: video NextTrackID is not tracks+1")
        if (ag.findtext("TrackGroup/FrameRate") or "").strip() != AUDIO_FPS_TICKS:
            raise BuildError(f"{name}: audio FrameRate is not 48 kHz ticks")
        if (ag.findtext("TrackGroup/NextTrackID") or "").strip() != str(an + 2):
            raise BuildError(f"{name}: audio NextTrackID is not tracks+2 (tracks + master)")
        if (dg.findtext("TrackGroup/FrameRate") or "").strip() != VIDEO_FPS_TICKS_30:
            raise BuildError(f"{name}: data FrameRate is not 30 fps")
        node_props = seq.find("Node/Properties")
        pw = (node_props.findtext("MZ.Sequence.PreviewFrameSizeWidth") or "").strip() if node_props is not None else ""
        ph = (node_props.findtext("MZ.Sequence.PreviewFrameSizeHeight") or "").strip() if node_props is not None else ""
        if pw != PREVIEW_W or ph != PREVIEW_H:
            raise BuildError(f"{name}: preview frame {pw}x{ph}")

    # Project panel: RootProjectItem -> single bin "Fajr Templates" -> 7 items.
    rpi = [el for el in root if el.tag == "RootProjectItem"]
    if len(rpi) != 1:
        raise BuildError("RootProjectItem missing or duplicated")
    rpi = rpi[0]
    rpi_refs = rpi.findall("ProjectItemContainer/Items/Item")
    if len(rpi_refs) != 1:
        raise BuildError(f"RootProjectItem holds {len(rpi_refs)} items, expected 1 bin")
    bin_el = graph.byuid.get(rpi_refs[0].attrib.get("ObjectURef"))
    if bin_el is None or bin_el.tag != "BinProjectItem":
        raise BuildError("root item is not a BinProjectItem")
    if (bin_el.findtext("ProjectItem/Name") or "").strip() != BIN_NAME:
        raise BuildError(f"bin name {(bin_el.findtext('ProjectItem/Name') or '').strip()!r} != {BIN_NAME!r}")
    item_refs = bin_el.findall("ProjectItemContainer/Items/Item")
    if len(item_refs) != len(TEMPLATE_NAMES):
        raise BuildError(f"bin holds {len(item_refs)} items, expected {len(TEMPLATE_NAMES)}")

    masters = [el for el in root if el.tag == "MasterClip" and "ObjectUID" in el.attrib]
    master_by_uid = {el.attrib["ObjectUID"]: el for el in masters}
    linked = []
    for it in item_refs:
        item = graph.byuid.get(it.attrib.get("ObjectURef"))
        if item is None or item.tag != "ClipProjectItem":
            raise BuildError("bin item is not a ClipProjectItem")
        iname = (item.findtext("ProjectItem/Name") or "").strip()
        if iname not in TEMPLATE_NAMES:
            raise BuildError(f"project item name {iname!r} is not a template name")
        mc_ref = item.find("MasterClip")
        mc = master_by_uid.get(mc_ref.attrib.get("ObjectURef")) if mc_ref is not None else None
        if mc is None:
            raise BuildError(f"{iname}: ClipProjectItem has no resolvable MasterClip")
        if (mc.findtext("Name") or "").strip() != iname:
            raise BuildError(f"{iname}: MasterClip name differs from project item name")
        seq_uids = set()
        for clip_ref in (mc.find("Clips") if mc.find("Clips") is not None else []):
            clip = graph.target(("I", clip_ref.attrib["ObjectRef"])) if clip_ref.attrib.get("ObjectRef") in graph.byid else None
            if clip is None:
                raise BuildError(f"{iname}: MasterClip clip ref does not resolve")
            src = clip.find("Clip/Source")
            src_el = graph.byid.get(src.attrib.get("ObjectRef")) if src is not None else None
            if src_el is None or not src_el.tag.endswith("SequenceSource"):
                raise BuildError(f"{iname}: clip source is not a SequenceSource")
            seq_ref = src_el.find("SequenceSource/Sequence")
            if seq_ref is None or not seq_ref.attrib.get("ObjectURef"):
                raise BuildError(f"{iname}: SequenceSource has no Sequence ref")
            seq_uid = seq_ref.attrib["ObjectURef"]
            seq_el = graph.byuid.get(seq_uid)
            if seq_el is None or seq_el.tag != "Sequence":
                raise BuildError(f"{iname}: SequenceSource points at a missing Sequence")
            if (seq_el.findtext("Name") or "").strip() != iname:
                raise BuildError(f"{iname}: linked Sequence is named {(seq_el.findtext('Name') or '').strip()!r}")
            seq_uids.add(seq_uid)
        if len(seq_uids) != 1:
            raise BuildError(f"{iname}: audio/video sources point at {len(seq_uids)} sequences")
        linked.append(iname)
    if sorted(linked) != sorted(TEMPLATE_NAMES):
        raise BuildError(f"linked template names mismatch: {linked}")

    # Nothing but the 7 sequence wrappers + one bin may remain.
    expected = {
        "BinProjectItem": 1, "ClipProjectItem": 7, "MasterClip": 7,
        "VideoClip": 7, "AudioClip": 7, "Sequence": 7,
    }
    for tag, count in expected.items():
        n = len([el for el in root if el.tag == tag])
        if n != count:
            raise BuildError(f"{n} <{tag}> object(s), expected {count}")
    for tag in (
        "Media", "VideoClipTrackItem", "AudioClipTrackItem", "VideoTransitionTrackItem",
        "AudioTransitionTrackItem", "VideoMediaSource", "AudioMediaSource",
        "VideoFilterComponent", "ArbVideoComponentParam", "AudioFilterComponent",
    ):
        if any(el.tag == tag for el in root):
            raise BuildError(f"forbidden top-level <{tag}> present")

    for tok in FORBIDDEN_TOKENS:
        if tok in text:
            raise BuildError(f"forbidden token {tok!r} leaked into output")
    if STALE_ITEM_NAME in text:
        raise BuildError(f"stale project item name {STALE_ITEM_NAME!r} is still present")

    return {"version": version, "entry_by_name": entry_by_name}


# --------------------------------------------------------------------------
# Preset bundle
# --------------------------------------------------------------------------


def copy_preset() -> dict:
    os.makedirs(PRESET_DIR, exist_ok=True)
    for src in PRESET_CANDIDATES:
        if os.path.isfile(src) and os.path.getsize(src) >= PRESET_MIN_BYTES:
            shutil.copyfile(src, PRESET_OUT)
            size = os.path.getsize(PRESET_OUT)
            with open(PRESET_OUT, "rb") as fh:
                head = fh.read(16)
            if head[:4] != b"MZ\x90\x00" and not head.startswith(b"<?xml"):
                raise BuildError(f"preset {src} has an unexpected header {head!r}")
            return {"source": src, "bytes": size}
    if os.path.isfile(PRESET_OUT) and os.path.getsize(PRESET_OUT) >= PRESET_MIN_BYTES:
        return {"source": "(existing bundled preset kept)", "bytes": os.path.getsize(PRESET_OUT)}
    raise BuildError(
        "no Premiere export preset found; looked for: " + "; ".join(PRESET_CANDIDATES)
    )


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        src_text = read_source()
        text, fps_fixed = normalize_fps(src_text)
        text, item_total, item_fixed = normalize_item_names(text)
        if item_total != len(TEMPLATE_NAMES):
            raise BuildError(f"expected {len(TEMPLATE_NAMES)} ClipProjectItems, found {item_total}")
        text, open_fixed = normalize_project_prefs(text)

        graph = Graph(text)
        meta = validate(text, graph)

        entries = [{"name": name, "id": meta["entry_by_name"][name]} for name in TEMPLATE_NAMES]
        gz = gzip_deterministic(text.encode("utf-8"))

        os.makedirs(OUT_DIR, exist_ok=True)
        with open(OUT_PROJ, "wb") as fh:
            fh.write(gz)
        seq_json = json.dumps({"sequences": entries}, ensure_ascii=False, indent=2) + "\n"
        with open(OUT_SEQ, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(seq_json)
        preset = copy_preset()
    except BuildError as exc:
        print(f"BUILD FAILED: {exc}", file=sys.stderr)
        return 1

    print("Fajr template pack built from a Premiere 22.2-authored project")
    print(f"  source    : {os.path.relpath(SAMPLE, ROOT)}  (Project Version {meta['version']})")
    print(f"  project   : {os.path.relpath(OUT_PROJ, ROOT)}  ({len(gz)} bytes gzip, {len(text.encode('utf-8'))} bytes XML)")
    print(f"  normalize : fps ticks fixed {fps_fixed}, item names fixed {item_fixed}/{item_total}, open-list entries emptied {open_fixed}")
    print(f"  sequences : {len(entries)} empty templates, 5 video + 5 audio tracks each, 1920x1080 @ 30.00 fps")
    for e in entries:
        print(f"    - {e['name']}  {e['id']}")
    print(f"  bin       : {BIN_NAME}")
    print(f"  index     : {os.path.relpath(OUT_SEQ, ROOT)}")
    print(f"  preset    : {os.path.relpath(PRESET_OUT, ROOT)}  ({preset['bytes']} bytes) <- {preset['source']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
