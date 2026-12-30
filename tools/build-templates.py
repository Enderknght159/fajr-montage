#!/usr/bin/env python3
"""Offline builder for the Fajr Montage Premiere template pack.

Transforms the valid sample project (`project sample/مونتاج دروس الفجر.prproj`,
gzip XML, PremiereData Version 3) into a clean project holding only 7 empty
template sequences under a "Fajr Templates" bin, bundles the default export
preset, and writes library/templates/sequences.json for the ExtendScript host.

Stdlib only. Deterministic: same input -> byte-identical outputs.

Usage:
    python tools/build-templates.py
"""

from __future__ import annotations

import gzip
import json
import os
import re
import shutil
import sys
import uuid
import xml.etree.ElementTree as ET

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SAMPLE = os.path.join(ROOT, "project sample", "مونتاج دروس الفجر.prproj")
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

WANT_VIDEO_TRACKS = 4
WANT_AUDIO_TRACKS = 4
VIDEO_FPS_TICKS = "8467200000"  # 254016000000 / 30
AUDIO_FPS_TICKS = "5292000"  # 254016000000 / 48000
FRAME_RECT = "0,0,1920,1080"

# Media-type / renderer constants that look like GUIDs but are not object UIDs
# and must survive cloning unchanged.
FIXED_GUIDS = {
    "228cda18-3625-4d2d-951e-348879e4ed93",  # video media type
    "80b8e3d5-6dca-4195-aefb-cb5f407ab009",  # audio media type
    "d8143ffe-eec4-4d2a-a909-d5f7bf094dc5",  # data media type
    "9678af98-a7b7-4bdb-b477-7ac9c8df4a4e",  # editing mode
    "fc3cd4d9-d839-8259-9276-05c5000000ea",  # preview format identifier
}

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

GUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
NS = uuid.uuid5(uuid.NAMESPACE_URL, "https://fajr-montage.local/premiere-templates")

# Lesson markers and machine-specific paths that must never leak into the pack.
FORBIDDEN_TOKENS = ["20261025", "20261021", "20260531", "D:\\", "D:/", "Downloads", "alrifaee", "Desktop"]


class BuildError(RuntimeError):
    pass


def new_uid(*parts: str) -> str:
    return str(uuid.uuid5(NS, "/".join(parts)))


def read_sample() -> bytes:
    if not os.path.isfile(SAMPLE):
        raise BuildError(f"sample project not found: {SAMPLE}")
    with gzip.open(SAMPLE, "rb") as fh:
        return fh.read()


def gzip_deterministic(data: bytes) -> bytes:
    import io

    buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=buf, compresslevel=9, mtime=0) as gz:
        gz.write(data)
    return buf.getvalue()


# --------------------------------------------------------------------------
# Raw block splitter: every top-level element of <PremiereData> is kept as its
# original text slice so untouched objects stay byte-identical.
# --------------------------------------------------------------------------


def parse_blocks(lines: list[str], root: ET.Element) -> list[dict]:
    blocks: list[dict] = []
    i = 2  # lines[0] = declaration, lines[1] = <PremiereData>
    n = len(lines)
    while i < n:
        line = lines[i]
        if line in ("", "</PremiereData>"):
            i += 1
            continue
        m = re.match(r"^\t<([A-Za-z_][A-Za-z0-9_.]*)[ >/]", line)
        if not m:
            raise BuildError(f"unexpected line {i}: {line[:70]!r}")
        tag = m.group(1)
        if line.rstrip().endswith("/>"):
            j = i
        else:
            j = i + 1
            while j < n and lines[j] != "\t</" + tag + ">":
                j += 1
            if j >= n:
                raise BuildError(f"unterminated top-level <{tag}> at line {i}")
        head = line
        oid = re.search(r'ObjectID="(\d+)"', head)
        uid = re.search(r'ObjectUID="([0-9a-fA-F-]{36})"', head)
        blocks.append(
            {
                "tag": tag,
                "oid": oid.group(1) if oid else None,
                "uid": uid.group(1) if uid else None,
                "text": "\n".join(lines[i : j + 1]),
                "first_line": i,
                "last_line": j,
            }
        )
        i = j + 1

    children = list(root)
    if len(blocks) != len(children):
        raise BuildError(f"block count {len(blocks)} != XML children {len(children)}")
    for b, el in zip(blocks, children):
        if b["tag"] != el.tag:
            raise BuildError(f"block/XML tag mismatch at {b['first_line']}: {b['tag']} vs {el.tag}")
        if (b["oid"] or None) != el.attrib.get("ObjectID") or (b["uid"] or None) != el.attrib.get("ObjectUID"):
            raise BuildError(f"block/XML id mismatch at {b['first_line']}: {b['tag']}")
    return blocks


# --------------------------------------------------------------------------
# Object graph helpers (top-level elements only; the Project subtree is kept
# untouched and never traversed for remapping).
# --------------------------------------------------------------------------


def element_refs(el: ET.Element, byid: dict, byuid: dict) -> set[tuple[str, str]]:
    out: set[tuple[str, str]] = set()
    for s in el.iter():
        r = s.attrib.get("ObjectRef")
        if r is not None and r in byid:
            out.add(("I", r))
        u = s.attrib.get("ObjectURef")
        if u is not None and u in byuid:
            out.add(("U", u))
    return out


def closure(seeds, byid: dict, byuid: dict) -> set[tuple[str, str]]:
    seen: set[tuple[str, str]] = set()
    stack = list(seeds)
    while stack:
        k = stack.pop()
        if k in seen:
            continue
        seen.add(k)
        el = byid[k[1]] if k[0] == "I" else byuid[k[1]]
        for r in element_refs(el, byid, byuid):
            if r not in seen:
                stack.append(r)
    return seen


def tag_of(k, byid, byuid) -> str:
    return (byid[k[1]] if k[0] == "I" else byuid[k[1]]).tag


def texts_in(el: ET.Element):
    for s in el.iter():
        if s.text:
            yield s.tag, s.text


def analyse(root: ET.Element):
    byid = {el.attrib["ObjectID"]: el for el in root if "ObjectID" in el.attrib}
    byuid = {el.attrib["ObjectUID"]: el for el in root if "ObjectUID" in el.attrib}
    top = list(root)

    # 1. The empty sequence: a Sequence whose reachable graph (tracks, track
    #    items, components) holds no *TrackItem object. Track items live as
    #    top-level objects referenced from track ClipItems, not inline.
    empty_sequences = []
    for el in top:
        if el.tag != "Sequence":
            continue
        graph = closure([("U", el.attrib["ObjectUID"])], byid, byuid)
        if not any(tag_of(k, byid, byuid).endswith("TrackItem") for k in graph):
            empty_sequences.append(el)
    if len(empty_sequences) != 1:
        raise BuildError(f"expected exactly 1 empty Sequence, found {len(empty_sequences)}")
    seq = empty_sequences[0]
    seq_uid = seq.attrib["ObjectUID"]

    # 2. The ClipProjectItem that links to it:
    #    ClipProjectItem -> MasterClip -> Clip -> Source(SequenceSource) -> Sequence.
    items = []
    for item in top:
        if item.tag != "ClipProjectItem":
            continue
        mc = item.find("MasterClip")
        mc_el = byuid.get(mc.attrib.get("ObjectURef")) if mc is not None else None
        if mc_el is None:
            continue
        found = False
        for clip_ref in mc_el.findall("Clips/Clip"):
            clip = byid.get(clip_ref.attrib.get("ObjectRef"))
            if clip is None:
                continue
            src = clip.find("Clip/Source")
            src_el = byid.get(src.attrib.get("ObjectRef")) if src is not None else None
            if src_el is None:
                continue
            for s in src_el.iter():
                if s.tag == "Sequence" and s.attrib.get("ObjectURef") == seq_uid:
                    found = True
        if found:
            items.append(item)
    if len(items) != 1:
        raise BuildError(f"expected exactly 1 ClipProjectItem for empty sequence, found {len(items)}")
    item = items[0]
    item_key = ("U", item.attrib["ObjectUID"])

    # 3. Closed subgraph: item + sequence + tracks + sequence-source wrapper.
    sub = closure([item_key], byid, byuid)
    if ("U", seq_uid) not in sub:
        raise BuildError("subgraph does not contain the empty sequence")

    # 4. Nothing kept outside the subgraph may point into it except the bin.
    incoming = []
    item_set = set(sub)
    for el in top:
        if el.tag == "Project":
            continue  # kept untouched; verified separately by the test suite
        k = ("I", el.attrib["ObjectID"]) if "ObjectID" in el.attrib else ("U", el.attrib["ObjectUID"])
        if k in item_set:
            continue
        for r in element_refs(el, byid, byuid):
            if r in item_set:
                incoming.append((el.tag, k, r))
    for tag, src, dst in incoming:
        if tag != "BinProjectItem":
            raise BuildError(f"unexpected incoming reference from {tag} {src} -> {dst}")

    # 5. Structural checks on the empty sequence.
    for s in seq.iter():
        if s.tag.endswith("TrackItem"):
            raise BuildError("empty sequence unexpectedly contains a TrackItem")

    video_groups = [byid[k[1]] for k in sub if k[0] == "I" and byid[k[1]].tag == "VideoTrackGroup"]
    audio_groups = [byid[k[1]] for k in sub if k[0] == "I" and byid[k[1]].tag == "AudioTrackGroup"]
    if len(video_groups) != 1 or len(audio_groups) != 1:
        raise BuildError("subgraph must contain exactly one VideoTrackGroup and one AudioTrackGroup")
    vg, ag = video_groups[0], audio_groups[0]

    def track_refs(group):
        tracks = group.find("TrackGroup/Tracks")
        return [] if tracks is None else list(tracks.findall("Track"))

    vtracks, atracks = track_refs(vg), track_refs(ag)
    if len(vtracks) < WANT_VIDEO_TRACKS:
        raise BuildError(f"video track count {len(vtracks)} < {WANT_VIDEO_TRACKS}")
    if len(atracks) != WANT_AUDIO_TRACKS:
        raise BuildError(f"audio track count {len(atracks)} != {WANT_AUDIO_TRACKS}")

    fr = (vg.findtext("FrameRect") or "").strip()
    if fr != FRAME_RECT:
        raise BuildError(f"unexpected FrameRect {fr!r}")
    vrate = (vg.findtext("TrackGroup/FrameRate") or "").strip()
    arate = (ag.findtext("TrackGroup/FrameRate") or "").strip()
    if vrate != VIDEO_FPS_TICKS:
        raise BuildError(f"video FrameRate {vrate!r} is not 30 fps ticks")
    if arate != AUDIO_FPS_TICKS:
        raise BuildError(f"audio FrameRate {arate!r} is not 48 kHz ticks")

    # Tracks beyond the wanted 4 are dropped (the sample's empty sequence has 5
    # empty video tracks; the 5th, index 4, carries no clips).
    dropped_track_uids = [t.attrib["ObjectURef"] for t in vtracks[WANT_VIDEO_TRACKS:]]
    if not dropped_track_uids:
        raise BuildError("expected the sample empty sequence to have more than 4 video tracks")
    for uid in dropped_track_uids:
        if ("U", uid) not in sub:
            raise BuildError(f"dropped track {uid} is not part of the subgraph")
        t = byuid[uid]
        if t.tag != "VideoClipTrack":
            raise BuildError(f"dropped track {uid} is {t.tag}, not VideoClipTrack")
        incoming_track = [
            (el.tag, r)
            for el in top
            if el.tag != "Project"
            for r in element_refs(el, byid, byuid)
            if r == ("U", uid)
        ]
        if len(incoming_track) != 1:
            raise BuildError(f"dropped track {uid} has unexpected references: {incoming_track}")

    # 6. Names embedded in the subgraph that must be rewritten per clone.
    old_seq_name = (seq.findtext("Name") or "").strip()
    old_item_name = (item.findtext("ProjectItem/Name") or "").strip()
    if not old_seq_name or not old_item_name:
        raise BuildError("empty sequence/item name in sample")

    # 7. GUIDs that are internal identifiers (not object UIDs, not media-type
    #    constants): regenerate per clone so no two sequences share them.
    preset_tag = "ExportSettings.ExportedPreset.SaveAsFile"
    internal: set[str] = set()
    for k in sub:
        el = byid[k[1]] if k[0] == "I" else byuid[k[1]]
        for s in el.iter():
            if s.tag == preset_tag:
                continue
            vals = [s.text or ""] + [v for ak, v in s.attrib.items() if ak not in ("ObjectUID", "ObjectURef", "ClassID")]
            for v in vals:
                for g in GUID_RE.findall(v):
                    if ("U", g) in sub or g in FIXED_GUIDS:
                        continue
                    internal.add(g)
            for g in GUID_RE.findall(s.text or ""):
                if g not in internal and ("U", g) not in sub and g not in FIXED_GUIDS:
                    internal.add(g)
    if internal & set(FIXED_GUIDS):
        raise BuildError(f"internal GUID set overlaps fixed constants: {internal & FIXED_GUIDS}")

    # 8. Subgraph objects that are dropped from every clone (the extra tracks).
    dropped_keys = {("U", u) for u in dropped_track_uids}
    sub_keep = sorted(sub - dropped_keys, key=lambda k: (0 if k[0] == "I" else 1, int(k[1]) if k[0] == "I" else k[1]))
    return {
        "byid": byid,
        "byuid": byuid,
        "seq_uid": seq_uid,
        "item_key": item_key,
        "sub": sub,
        "sub_keep": sub_keep,
        "dropped_keys": dropped_keys,
        "dropped_track_uids": dropped_track_uids,
        "vg_oid": vg.attrib["ObjectID"],
        "ag_oid": ag.attrib["ObjectID"],
        "old_seq_name": old_seq_name,
        "old_item_name": old_item_name,
        "internal_guids": sorted(internal),
    }


# --------------------------------------------------------------------------
# Clone assembly
# --------------------------------------------------------------------------


def remap_text(text: str, id_map: dict[str, str], guid_map: dict[str, str]) -> str:
    text = re.sub(
        r'(Object(?:ID|Ref)=")(\d+)(")',
        lambda m: m.group(1) + id_map.get(m.group(2), m.group(2)) + m.group(3),
        text,
    )
    text = GUID_RE.sub(lambda m: guid_map.get(m.group(0), m.group(0)), text)
    return text


def strip_outpath(text: str) -> str:
    # Export-panel memory JSON embeds stale absolute output paths (some point
    # at lesson folders on D:\ or the editor's desktop); blank them out.
    return re.sub(r'"OutPath":"(?:[^"\\]|\\.)*"', '"OutPath":""', text)


def sanitize_project_block(text: str, dropped_uids: set[str]) -> str:
    # The only edits to the Project object:
    #  - blank stale OutPath values inside its ExportSettings.Info.* JSON memory
    #    strings (lesson folders on D:\ and desktop files);
    #  - drop the "last known good project path" pref, which points at the
    #    sample file on the original editor's machine;
    #  - empty the OpenSequenceGuidList.* entries, which held the UIDs of the
    #    removed lesson sequences (dangling open-tab state).
    # IDs, nested view state and every other character stay untouched.
    text = strip_outpath(text)
    text, n = re.subn(
        r"\n\t+<project\.settings\.lastknowngoodprojectpath>.*?</project\.settings\.lastknowngoodprojectpath>",
        "",
        text,
        count=1,
    )
    if n != 1:
        raise BuildError("lastknowngoodprojectpath pref not found exactly once")
    text, n = re.subn(
        r"<MZ\.PrefixKey\.OpenSequenceGuidList\.(\d+)>([^<]*)</MZ\.PrefixKey\.OpenSequenceGuidList\.\1>",
        lambda m: f"<MZ.PrefixKey.OpenSequenceGuidList.{m.group(1)}/>"
        if GUID_RE.fullmatch(m.group(2).strip()) and m.group(2).strip() in dropped_uids
        else m.group(0),
        text,
    )
    if n < 1:
        raise BuildError("OpenSequenceGuidList entries not found in Project block")
    # Any remaining OpenSequenceGuidList entry must be empty now (or point at
    # something kept, which cannot happen for this sample).
    leftover = re.findall(r"<MZ\.PrefixKey\.OpenSequenceGuidList\.\d+>([^<]+)</", text)
    if leftover:
        raise BuildError(f"OpenSequenceGuidList still references {leftover}")
    return text


def trim_video_group(raw: str, dropped_uids_new: list[str], remaining: int) -> str:
    out_lines = []
    for line in raw.split("\n"):
        if any(
            re.match(r'^\s*<Track Index="\d+" ObjectURef="' + re.escape(u) + r'"/>$', line)
            for u in dropped_uids_new
        ):
            continue
        out_lines.append(line)
    text = "\n".join(out_lines)
    text, n = re.subn(
        r"(<NextTrackID>)\d+(</NextTrackID>)",
        lambda m: m.group(1) + str(remaining + 1) + m.group(2),
        text,
        count=1,
    )
    if n != 1:
        raise BuildError("could not rewrite NextTrackID in VideoTrackGroup")
    return text


def build_bin_block(bin_uid: str, item_uids: list[str]) -> str:
    lines = [
        f'\t<BinProjectItem ObjectUID="{bin_uid}" ClassID="dbfd6653-24da-480e-a35e-ba45e9504e4b" Version="1">',
        '\t\t<ProjectItem Version="1">',
        '\t\t\t<Node Version="1">',
        '\t\t\t\t<Properties Version="1">',
        '\t\t\t\t\t<Column.PropertyText.Label>BE.Prefs.LabelColors.7</Column.PropertyText.Label>',
        "\t\t\t\t</Properties>",
        "\t\t\t</Node>",
        f"\t\t\t<Name>{BIN_NAME}</Name>",
        "\t\t</ProjectItem>",
        '\t\t<ProjectItemContainer Version="1">',
        '\t\t\t<Items Version="1">',
    ]
    for idx, uid in enumerate(item_uids):
        lines.append(f'\t\t\t\t<Item Index="{idx}" ObjectURef="{uid}"/>')
    lines += [
        "\t\t\t</Items>",
        "\t\t</ProjectItemContainer>",
        "\t</BinProjectItem>",
    ]
    return "\n".join(lines)


def rewrite_root_item(raw: str, bin_uid: str) -> str:
    pattern = re.compile(r"(<Items Version=\"1\">)(.*?)(\n\t\t\t</Items>)", re.DOTALL)
    m = pattern.search(raw)
    if not m or raw.count("<Items ") != 1:
        raise BuildError("RootProjectItem Items block not found exactly once")
    body = f'\n\t\t\t\t<Item Index="0" ObjectURef="{bin_uid}"/>'
    return raw[: m.start(2)] + body + raw[m.end(2) :]


def build_project_text(src_text: str) -> tuple[str, dict]:
    lines = src_text.split("\n")
    root = ET.fromstring(src_text)
    blocks = parse_blocks(lines, root)
    info = analyse(root)
    byid, byuid = info["byid"], info["byuid"]
    sub = info["sub"]

    # Project object (top-level ObjectID=1) and the settings closure it pulls
    # in (ProjectSettings 3..WorkspaceSettings 11 and everything they reference).
    proj_el = byid["1"]
    if proj_el.tag != "Project":
        raise BuildError("top-level ObjectID=1 is not Project")
    settings_seeds = set()
    for c in proj_el:
        r = c.attrib.get("ObjectRef")
        if r is not None and r in byid:
            settings_seeds.add(("I", r))
    settings_closure = closure(settings_seeds, byid, byuid)
    if settings_closure & sub:
        raise BuildError("settings closure overlaps the template subgraph")

    rpi_uid = (proj_el.find("RootProjectItem").attrib["ObjectURef"])
    if rpi_uid != info["item_key"][0] and rpi_uid not in byuid:
        raise BuildError("RootProjectItem reference from Project does not resolve")
    rpi_key = ("U", rpi_uid)

    # Fresh identifiers.
    bin_uid = new_uid("bin", BIN_NAME)
    next_id = max(int(k) for k in byid) + 1
    seq_entries = []

    templates = []
    for t_idx, name in enumerate(TEMPLATE_NAMES):
        guid_map: dict[str, str] = {}
        for k in sub:
            if k[0] == "U":
                guid_map[k[1]] = new_uid("seq", name, k[1])
        for g in info["internal_guids"]:
            guid_map[g] = new_uid("internal", name, g)
        if set(guid_map) & FIXED_GUIDS:
            raise BuildError("guid map overlaps fixed GUID constants")

        id_map: dict[str, str] = {}
        for k in info["sub_keep"]:
            if k[0] == "I":
                id_map[k[1]] = str(next_id)
                next_id += 1

        out_blocks = []
        for b in _ordered_blocks(blocks, info):
            text = strip_outpath(b["text"])
            if b["oid"] == info["vg_oid"]:
                # Trim before remapping: the Track lines still carry the old
                # UIDs here; the dropped track blocks themselves are excluded
                # via info["sub_keep"], so the remap never sees them.
                try:
                    text = trim_video_group(text, info["dropped_track_uids"], WANT_VIDEO_TRACKS)
                except BuildError as exc:
                    raise BuildError(f"{name}: {exc}")
            text = remap_text(text, id_map, guid_map)
            text = text.replace(info["old_seq_name"], name)
            if info["old_item_name"] != info["old_seq_name"]:
                text = text.replace(info["old_item_name"], name)
            out_blocks.append(text)

        new_seq_uid = guid_map[info["seq_uid"]]
        new_item_uid = guid_map[info["item_key"][1]]
        seq_entries.append({"name": name, "id": new_seq_uid})
        templates.append(
            {
                "name": name,
                "seq_uid": new_seq_uid,
                "item_uid": new_item_uid,
                "blocks": out_blocks,
                "index": t_idx,
            }
        )

    # Assemble output blocks in a stable order:
    # Project ref, Project, RootProjectItem, settings, bin, then 7 x clone.
    head: list[str] = []
    kept_settings: list[str] = []
    root_item_raw = None
    for b in blocks:
        if b["tag"] == "Project" and b["uid"] is None and b["oid"] is None:
            if not re.fullmatch(r'\t<Project ObjectRef="1"\s*/>', b["text"]):
                raise BuildError("unexpected first Project element")
            head.append(b["text"])
        elif b["tag"] == "Project" and b["oid"] == "1":
            dropped_uids = set(byuid) - {rpi_uid}
            head.append(sanitize_project_block(b["text"], dropped_uids))
        elif b["tag"] == "RootProjectItem" and b["uid"] == rpi_uid:
            root_item_raw = b["text"]
        elif b["oid"] is not None and ("I", b["oid"]) in settings_closure:
            kept_settings.append(b["text"])
    if root_item_raw is None or len(head) != 2:
        raise BuildError("failed to locate Project / RootProjectItem blocks")

    out = list(head)
    out.append(rewrite_root_item(root_item_raw, bin_uid))
    out.extend(kept_settings)
    out.append(build_bin_block(bin_uid, [t["item_uid"] for t in templates]))
    for t in templates:
        out.extend(t["blocks"])

    out_text = lines[0] + "\n" + lines[1] + "\n" + "\n".join(out) + "\n</PremiereData>\n\n"
    # No sample ObjectUID other than the kept RootProjectItem may survive as a
    # dangling text reference (open-sequence lists, view state, ...).
    leaked = sorted(u for u in byuid if u != rpi_uid and u in out_text)
    if leaked:
        raise BuildError(f"dropped sample UIDs still referenced in output: {leaked}")
    meta = {
        "seq_entries": seq_entries,
        "settings_count": len(kept_settings),
        "block_count": len(out),
        "next_id": next_id,
        "rpi_uid": rpi_uid,
        "bin_uid": bin_uid,
    }
    return out_text, meta


def _ordered_blocks(blocks: list[dict], info: dict) -> list[dict]:
    """Subgraph blocks (minus dropped tracks) in their original file order."""
    keep = set(info["sub_keep"])
    out = []
    for b in blocks:
        if b["oid"] is not None and ("I", b["oid"]) in keep:
            out.append(b)
        elif b["uid"] is not None and ("U", b["uid"]) in keep:
            out.append(b)
    if len(out) != len(keep):
        raise BuildError(f"ordered subgraph blocks {len(out)} != {len(keep)}")
    return out


# --------------------------------------------------------------------------
# Self-verification before writing anything
# --------------------------------------------------------------------------


def self_verify(out_text: str, seq_entries: list[dict]) -> None:
    root = ET.fromstring(out_text)
    byid: dict[str, ET.Element] = {}
    byuid: dict[str, ET.Element] = {}
    for el in root:
        if el.tag == "Project":
            continue  # its nested Node graph has its own local ID space
        if "ObjectID" in el.attrib:
            if el.attrib["ObjectID"] in byid:
                raise BuildError(f"duplicate ObjectID {el.attrib['ObjectID']}")
            byid[el.attrib["ObjectID"]] = el
        if "ObjectUID" in el.attrib:
            if el.attrib["ObjectUID"] in byuid:
                raise BuildError(f"duplicate ObjectUID {el.attrib['ObjectUID']}")
            byuid[el.attrib["ObjectUID"]] = el
    # Project's own references (settings + RootProjectItem) must resolve.
    proj = root[1]
    for s in proj.iter():
        r = s.attrib.get("ObjectRef")
        u = s.attrib.get("ObjectURef")
        local_ids = {x.attrib["ObjectID"] for x in proj.iter() if "ObjectID" in x.attrib}
        if r is not None and r not in local_ids and r not in byid:
            raise BuildError(f"Project ref {r} does not resolve")
        if u is not None and u not in byuid:
            raise BuildError(f"Project URef {u} does not resolve")

    for el in root:
        if el.tag == "Project":
            continue
        for s in el.iter():
            r = s.attrib.get("ObjectRef")
            if r is not None and r not in byid:
                raise BuildError(f"unresolved ObjectRef {r} in {el.tag}")
            u = s.attrib.get("ObjectURef")
            if u is not None and u not in byuid:
                raise BuildError(f"unresolved ObjectURef {u} in {el.tag}")

    seqs = [el for el in root if el.tag == "Sequence"]
    if len(seqs) != len(seq_entries):
        raise BuildError(f"expected {len(seq_entries)} sequences, found {len(seqs)}")
    names = [(el.findtext("Name") or "").strip() for el in seqs]
    uids = [el.attrib["ObjectUID"] for el in seqs]
    want = [e["name"] for e in seq_entries]
    if sorted(names) != sorted(want):
        raise BuildError(f"sequence names mismatch: {names}")
    if [e["id"] for e in seq_entries] != uids:
        raise BuildError("sequences.json ids do not match Sequence ObjectUIDs in order")
    for el in seqs:
        for s in el.iter():
            if s.tag.endswith("TrackItem"):
                raise BuildError(f"sequence {el.attrib['ObjectUID']} contains a TrackItem")
    # Track counts via every VideoTrackGroup / AudioTrackGroup reachable.
    vgroups = [el for el in root if el.tag == "VideoTrackGroup"]
    agroups = [el for el in root if el.tag == "AudioTrackGroup"]
    if len(vgroups) != len(seq_entries) or len(agroups) != len(seq_entries):
        raise BuildError("track group count does not match sequence count")
    for g in vgroups:
        n = len(g.findall("TrackGroup/Tracks/Track"))
        if n != WANT_VIDEO_TRACKS:
            raise BuildError(f"VideoTrackGroup has {n} tracks")
        if (g.findtext("FrameRect") or "").strip() != FRAME_RECT:
            raise BuildError("bad FrameRect")
    for g in agroups:
        n = len(g.findall("TrackGroup/Tracks/Track"))
        if n != WANT_AUDIO_TRACKS:
            raise BuildError(f"AudioTrackGroup has {n} tracks")
    for forbidden_tag in ("Media", "VideoClipTrackItem", "AudioClipTrackItem", "VideoTransitionTrackItem", "MasterClip", "VideoClip", "AudioClip", "VideoMediaSource", "AudioMediaSource"):
        hits = [el for el in root if el.tag == forbidden_tag]
        # MasterClip/VideoClip/AudioClip are allowed only as the sequence-link
        # wrappers inside each ClipProjectItem, never as media carriers.
        if forbidden_tag in ("MasterClip", "VideoClip", "AudioClip"):
            if len(hits) != len(seq_entries):
                raise BuildError(f"{forbidden_tag}: expected {len(seq_entries)} sequence wrappers, found {len(hits)}")
            continue
        if hits:
            raise BuildError(f"forbidden object <{forbidden_tag}> present ({len(hits)})")
    for tok in FORBIDDEN_TOKENS:
        if tok in out_text:
            raise BuildError(f"forbidden token {tok!r} leaked into output")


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
    raise BuildError(
        "no Premiere export preset found; looked for: " + "; ".join(PRESET_CANDIDATES)
    )


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        raw = read_sample()
        src_text = raw.decode("utf-8")
        out_text, meta = build_project_text(src_text)
        self_verify(out_text, meta["seq_entries"])

        os.makedirs(OUT_DIR, exist_ok=True)
        gz = gzip_deterministic(out_text.encode("utf-8"))
        with open(OUT_PROJ, "wb") as fh:
            fh.write(gz)
        seq_json = json.dumps({"sequences": meta["seq_entries"]}, ensure_ascii=False, indent=2) + "\n"
        with open(OUT_SEQ, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(seq_json)
        preset = copy_preset()
    except BuildError as exc:
        print(f"BUILD FAILED: {exc}", file=sys.stderr)
        return 1

    print("Fajr template pack built")
    print(f"  project   : {os.path.relpath(OUT_PROJ, ROOT)}  ({len(gz)} bytes gzip, {len(out_text.encode('utf-8'))} bytes XML)")
    print(f"  blocks    : {meta['block_count']} top-level objects (Project, RootProjectItem, {meta['settings_count']} settings, bin, 7 x 63 template objects)")
    print(f"  sequences : {len(meta['seq_entries'])} empty templates, {WANT_VIDEO_TRACKS} video + {WANT_AUDIO_TRACKS} audio tracks each, 1920x1080 @ 30 fps")
    for e in meta["seq_entries"]:
        print(f"    - {e['name']}  {e['id']}")
    print(f"  bin       : {BIN_NAME} ({meta['bin_uid']})")
    print(f"  index     : {os.path.relpath(OUT_SEQ, ROOT)}")
    print(f"  preset    : {os.path.relpath(PRESET_OUT, ROOT)}  ({preset['bytes']} bytes) <- {preset['source']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
