#!/usr/bin/env node
/* Fajr Montage — offline checks for the Premiere template pack.
   Run: node tools/test-templates.mjs   (Node >= 20, built-ins only)

   Validates library/templates/fajr_templates.prproj (gzip XML), the sequences.json
   index the ExtendScript host feeds to app.project.importSequences(), and the
   bundled export preset, without launching Premiere. */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const abs = (rel) => path.join(ROOT, rel);
const REL = {
  proj: 'library/templates/fajr_templates.prproj',
  index: 'library/templates/sequences.json',
  preset: 'library/presets/default.epr',
  presetReadme: 'library/presets/README.md',
  docs: 'docs/TEMPLATES.md',
  builder: 'tools/build-templates.py',
};

const TEMPLATE_NAMES = [
  '_FM_TPL_تفسير', '_FM_TPL_حديث', '_FM_TPL_فقه', '_FM_TPL_مصطلح', '_FM_TPL_تصوف', '_FM_TPL_نحو', '_FM_TPL_أصول',
];
const BIN_NAME = 'Fajr Templates';
const LESSON_TOKENS = ['20261025', '20261021', '20260531'];
const PATH_LEAK_TOKENS = ['D:\\', 'D:/', 'Downloads', 'alrifaee'];
const VIDEO_FPS_TICKS = '8467200000';
const AUDIO_FPS_TICKS = '5292000';
const FRAME_RECT = '0,0,1920,1080';
const PRESET_MIN_BYTES = 20 * 1024;
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// ---------------------------------------------------------------------------
// Minimal XML parser (elements, attributes, text, entities). No DTD/CDATA in
// PremiereData; a CDATA section is handled anyway so the scanner cannot hang.
// ---------------------------------------------------------------------------
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (m, e) => {
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'amp') return '&';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    if (e[1] === 'x' || e[1] === 'X') return String.fromCodePoint(parseInt(e.slice(2), 16));
    return String.fromCodePoint(parseInt(e.slice(1), 10));
  });
}

function parseXml(src) {
  const nodes = [];
  const stack = [];
  let i = 0;
  const n = src.length;
  const top = { tag: '#document', attrs: {}, children: nodes, text: '' };
  stack.push(top);
  let sawDecl = false;
  let elementCount = 0;
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      const tail = src.slice(i).trim();
      if (tail) throw new Error(`stray text at end of document: ${JSON.stringify(tail.slice(0, 40))}`);
      break;
    }
    if (lt > i) {
      const txt = src.slice(i, lt);
      const cur = stack[stack.length - 1];
      if (cur !== top && txt.trim()) cur.text += decodeEntities(txt);
      else if (cur === top && txt.trim()) throw new Error(`text outside root element: ${JSON.stringify(txt.trim().slice(0, 40))}`);
    }
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end < 0) throw new Error('unterminated processing instruction');
      if (lt === 0) sawDecl = true;
      i = end + 2;
      continue;
    }
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end < 0) throw new Error('unterminated comment');
      i = end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end < 0) throw new Error('unterminated CDATA');
      stack[stack.length - 1].text += src.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    if (src.startsWith('<!', lt)) throw new Error(`unsupported declaration at offset ${lt}`);
    // Element tag: scan to the closing '>' outside quoted attribute values.
    let j = lt + 1;
    let quote = null;
    while (j < n) {
      const c = src[j];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      j += 1;
    }
    if (j >= n) throw new Error(`unterminated tag at offset ${lt}`);
    const raw = src.slice(lt + 1, j);
    i = j + 1;
    if (raw[0] === '/') {
      const name = raw.slice(1).trim();
      const open = stack.pop();
      if (!open || open.tag !== name) throw new Error(`mismatched closing tag </${name}> (open: ${open ? open.tag : 'none'})`);
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const body = selfClosing ? raw.slice(0, -1) : raw;
    const nameMatch = /^([^\s/>]+)([\s\S]*)$/.exec(body);
    if (!nameMatch) throw new Error(`bad tag at offset ${lt}: ${raw.slice(0, 40)}`);
    const tag = nameMatch[1];
    const attrs = {};
    const attrRe = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let m;
    let consumed = 0;
    while ((m = attrRe.exec(nameMatch[2])) !== null) {
      attrs[m[1]] = decodeEntities(m[3] !== undefined ? m[3] : m[4]);
      consumed += m[0].length;
    }
    const rest = nameMatch[2].replace(attrRe, '').trim();
    if (rest) throw new Error(`unparsed attributes in <${tag}>: ${JSON.stringify(rest.slice(0, 40))}`);
    if (consumed === 0 && /[^\s]/.test(nameMatch[2]) && Object.keys(attrs).length === 0) {
      throw new Error(`malformed attributes in <${tag}>`);
    }
    const el = { tag, attrs, children: [], text: '', parent: stack[stack.length - 1] };
    stack[stack.length - 1].children.push(el);
    elementCount += 1;
    if (!selfClosing) stack.push(el);
  }
  if (stack.length !== 1) throw new Error(`unclosed element <${stack[stack.length - 1].tag}>`);
  if (nodes.length !== 1) throw new Error(`expected exactly 1 root element, found ${nodes.length}`);
  return { root: nodes[0], sawDecl, elementCount };
}

const children = (el, tag) => (el ? el.children.filter((c) => c.tag === tag) : []);
const child = (el, tag) => (el ? el.children.find((c) => c.tag === tag) : undefined);
const textOf = (el) => (el ? el.text.trim() : '');
const pathText = (el, ...tags) => {
  let cur = el;
  for (const t of tags) cur = child(cur, t);
  return textOf(cur);
};
function walk(el, fn) {
  const stack = [el];
  while (stack.length) {
    const cur = stack.pop();
    fn(cur);
    for (const c of cur.children) stack.push(c);
  }
}

// ---------------------------------------------------------------------------
// Check runner
// ---------------------------------------------------------------------------
const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ ok: true, name, detail: typeof detail === 'string' ? detail : '' });
  } catch (err) {
    results.push({ ok: false, name, detail: err && err.message ? err.message : String(err) });
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// ---------------------------------------------------------------------------
// Load inputs
// ---------------------------------------------------------------------------
let projGz;
let xml;
let doc;
let top = [];
let ids = new Map(); // global ObjectID -> element (Project itself is ObjectID 1)
let uids = new Map(); // ObjectUID -> element
let projectEl;
let localIds;
const closures = new Map();
const uidOfSeq = new Map(); // sequence element -> its name

function refsResolverEl(el) {
  // Resolve ObjectRef/ObjectURef attributes in an arbitrary top-level element
  // (non-Project elements have no nested ObjectID definitions).
  const missing = [];
  const refs = [];
  walk(el, (s) => {
    if (s.attrs.ObjectRef !== undefined) {
      refs.push(['I', s.attrs.ObjectRef, s.tag]);
      if (!ids.has(s.attrs.ObjectRef)) missing.push(`<${s.tag} ObjectRef="${s.attrs.ObjectRef}">`);
    }
    if (s.attrs.ObjectURef !== undefined) {
      refs.push(['U', s.attrs.ObjectURef, s.tag]);
      if (!uids.has(s.attrs.ObjectURef)) missing.push(`<${s.tag} ObjectURef="${s.attrs.ObjectURef}">`);
    }
  });
  return { missing, refs };
}
function elForRef(kind, id) {
  return kind === 'I' ? ids.get(id) : uids.get(id);
}
function resolveRefs(s) {
  const out = [];
  walk(s, (node) => {
    if (node.attrs.ObjectRef !== undefined) out.push(['I', node.attrs.ObjectRef]);
    if (node.attrs.ObjectURef !== undefined) out.push(['U', node.attrs.ObjectURef]);
  });
  return out;
}
function closureOf(startEl) {
  if (closures.has(startEl)) return closures.get(startEl);
  const seen = new Set();
  const stack = [startEl];
  while (stack.length) {
    const el = stack.pop();
    if (seen.has(el)) continue;
    seen.add(el);
    for (const [kind, id] of resolveRefs(el)) {
      const target = elForRef(kind, id);
      if (target && !seen.has(target)) stack.push(target);
    }
  }
  closures.set(startEl, seen);
  return seen;
}

// ---------------------------------------------------------------------------
// 1. Files, gzip, XML well-formedness
// ---------------------------------------------------------------------------
check('files: template project, index, preset, preset README, docs exist', () => {
  for (const rel of [REL.proj, REL.index, REL.preset, REL.presetReadme, REL.docs, REL.builder]) {
    assert(fs.existsSync(abs(rel)), `missing ${rel}`);
  }
  return 'all present';
});

check('gzip: valid gzip stream with deterministic header (mtime=0, no name)', () => {
  projGz = fs.readFileSync(abs(REL.proj));
  assert(projGz.length > 4096, `project too small (${projGz.length} bytes)`);
  assert(projGz[0] === 0x1f && projGz[1] === 0x8b, 'not a gzip stream (magic bytes)');
  assert(projGz[2] === 8, 'gzip method is not deflate');
  const mtime = projGz.readUInt32LE(4);
  assert(mtime === 0, `gzip mtime is ${mtime}, expected 0 for deterministic output`);
  const flags = projGz[3];
  assert((flags & 0x08) === 0, 'gzip FNAME flag set (output depends on file name)');
  assert((flags & 0x01) === 0, 'gzip FTEXT flag set');
  xml = zlib.gunzipSync(projGz).toString('utf8');
  assert(xml.length > 100000, `decompressed XML suspiciously small (${xml.length} chars)`);
  return `${projGz.length} bytes gzip -> ${xml.length} chars XML`;
});

check('xml: well-formed with declaration, root PremiereData Version="3"', () => {
  assert(xml.startsWith('<?xml version="1.0" encoding="UTF-8" ?>'), 'missing/odd XML declaration');
  const parsed = parseXml(xml);
  assert(parsed.sawDecl, 'declaration not at start of document');
  doc = parsed.root;
  assert(doc.tag === 'PremiereData', `root is <${doc.tag}>, expected <PremiereData>`);
  assert(doc.attrs.Version === '3', `PremiereData Version=${doc.attrs.Version}, expected 3`);
  assert(doc.text === '', 'unexpected text directly under <PremiereData>');
  top = doc.children;
  return `${parsed.elementCount} elements parsed, ${top.length} top-level objects`;
});

// ---------------------------------------------------------------------------
// 2. Object tables, duplicates, references
// ---------------------------------------------------------------------------
check('ids: no duplicate ObjectID / ObjectUID definitions (Project local IDs separate)', () => {
  const dupIds = [];
  const dupUids = [];
  projectEl = undefined;
  for (const el of top) {
    if (el.tag === 'Project' && el.attrs.ObjectID !== undefined) {
      assert(!projectEl, 'more than one top-level Project definition');
      projectEl = el;
      ids.set(el.attrs.ObjectID, el);
      continue;
    }
    if (el.attrs.ObjectID !== undefined) {
      if (ids.has(el.attrs.ObjectID)) dupIds.push(el.attrs.ObjectID);
      ids.set(el.attrs.ObjectID, el);
    }
    if (el.attrs.ObjectUID !== undefined) {
      if (uids.has(el.attrs.ObjectUID)) dupUids.push(el.attrs.ObjectUID);
      assert(GUID_RE.test(el.attrs.ObjectUID), `ObjectUID ${el.attrs.ObjectUID} on <${el.tag}> is not a GUID`);
      uids.set(el.attrs.ObjectUID, el);
    }
  }
  assert(projectEl, 'no top-level Project definition found');
  const projRef = top.find((el) => el.tag === 'Project' && el.attrs.ObjectRef !== undefined);
  assert(projRef && projRef.attrs.ObjectRef === projectEl.attrs.ObjectID, 'top-level <Project ObjectRef> does not point at the Project definition');
  assert(dupIds.length === 0, `duplicate ObjectID: ${dupIds.slice(0, 5).join(', ')}`);
  assert(dupUids.length === 0, `duplicate ObjectUID: ${dupUids.slice(0, 5).join(', ')}`);
  // Object definitions must not hide nested ObjectIDs outside the Project node graph.
  const nested = [];
  for (const el of top) {
    if (el === projectEl) continue;
    walk(el, (s) => {
      if (s !== el && s.attrs.ObjectID !== undefined) nested.push(`<${s.tag}> in <${el.tag}>`);
    });
  }
  assert(nested.length === 0, `nested ObjectID definitions outside Project: ${nested.slice(0, 3).join('; ')}`);
  localIds = new Set();
  walk(projectEl, (s) => {
    if (s !== projectEl && s.attrs.ObjectID !== undefined) localIds.add(s.attrs.ObjectID);
  });
  return `${ids.size} ObjectIDs (1..${Math.max(...[...ids.keys()].map(Number))}, gaps allowed), ${uids.size} ObjectUIDs, ${localIds.size} Project-local IDs`;
});

check('refs: every ObjectRef / ObjectURef resolves', () => {
  let total = 0;
  const missing = [];
  for (const el of top) {
    if (el === projectEl) continue;
    if (el.tag === 'Project' && el.attrs.ObjectRef !== undefined) {
      total += 1;
      if (!ids.has(el.attrs.ObjectRef)) missing.push(`top-level Project -> ${el.attrs.ObjectRef}`);
      continue;
    }
    const r = refsResolverEl(el);
    total += r.refs.length;
    for (const m of r.missing) missing.push(`<${el.tag}>: ${m}`);
  }
  // Project subtree: numeric refs resolve in its local ID space or globally;
  // URefs resolve globally.
  let projRefs = 0;
  walk(projectEl, (s) => {
    if (s === projectEl) return;
    if (s.attrs.ObjectRef !== undefined) {
      projRefs += 1;
      if (!localIds.has(s.attrs.ObjectRef) && !ids.has(s.attrs.ObjectRef)) missing.push(`Project/<${s.tag}> ObjectRef=${s.attrs.ObjectRef}`);
    }
    if (s.attrs.ObjectURef !== undefined) {
      projRefs += 1;
      if (!uids.has(s.attrs.ObjectURef)) missing.push(`Project/<${s.tag}> ObjectURef=${s.attrs.ObjectURef}`);
    }
  });
  assert(total > 300, `suspiciously few references checked (${total})`);
  assert(missing.length === 0, `${missing.length} unresolved reference(s): ${missing.slice(0, 5).join(' | ')}`);
  return `${total} top-level refs + ${projRefs} Project refs resolved, 0 dangling`;
});

// ---------------------------------------------------------------------------
// 3. Template sequences
// ---------------------------------------------------------------------------
check('sequences: exactly 7 Sequence objects with the 7 _FM_TPL_ names', () => {
  const seqs = top.filter((el) => el.tag === 'Sequence');
  assert(seqs.length === 7, `found ${seqs.length} Sequence objects, expected 7`);
  const names = seqs.map((s) => pathText(s, 'Name'));
  for (const s of seqs) uidOfSeq.set(s, pathText(s, 'Name'));
  assert(new Set(names).size === 7, `duplicate sequence names: ${names.join(', ')}`);
  for (const want of TEMPLATE_NAMES) assert(names.includes(want), `missing template sequence ${want}`);
  assert(TEMPLATE_NAMES.every((w) => names.includes(w)) && names.length === TEMPLATE_NAMES.length, `unexpected names: ${names.join(', ')}`);
  return names.join(' | ');
});

check('sequences: nothing lesson-related leaks (names, clip items, D:\\ or Downloads paths)', () => {
  for (const tok of LESSON_TOKENS) assert(!xml.includes(tok), `lesson marker ${tok} appears in the project`);
  for (const tok of PATH_LEAK_TOKENS) assert(!xml.includes(tok), `stale path fragment ${tok} appears in the project`);
  const mediaPathTags = new Set(['FilePath', 'ActualMediaFilePath', 'RelativePath', 'MediaPath', 'OutPath']);
  const leaky = [];
  let filePaths = 0;
  for (const el of top) {
    if (el === projectEl) continue;
    walk(el, (s) => {
      if (mediaPathTags.has(s.tag)) {
        const v = s.text.trim();
        if (v) filePaths += 1;
        if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(v) || /Downloads/i.test(v)) leaky.push(`<${s.tag}>${v.slice(0, 60)}`);
      }
    });
  }
  for (const m of xml.matchAll(/"OutPath":"((?:[^"\\]|\\.)*)"/g)) {
    if (m[1]) leaky.push(`OutPath=${m[1].slice(0, 60)}`);
  }
  assert(leaky.length === 0, `media paths present: ${leaky.slice(0, 3).join(' | ')}`);
  return `0 lesson markers, 0 stale paths, ${filePaths} non-empty path elements`;
});

check('sequences: each template graph is empty (no *TrackItem, no clips, no media, no transitions)', () => {
  const offenders = [];
  const seenSeq = new Set();
  for (const [seq, name] of uidOfSeq) {
    if (seenSeq.has(seq)) continue;
    seenSeq.add(seq);
    const g = closureOf(seq);
    for (const el of g) {
      if (el.tag.endsWith('TrackItem')) offenders.push(`${name}: <${el.tag}>`);
      if (['Media', 'VideoMediaSource', 'AudioMediaSource', 'VideoFilterComponent', 'SecondaryContent', 'MasterClip', 'VideoClip', 'AudioClip'].includes(el.tag)) {
        offenders.push(`${name}: <${el.tag}>`);
      }
      if (el.tag === 'ClipTrack') {
        for (const holder of ['ClipItems', 'TransitionItems']) {
          const h = child(el, holder);
          if (h && h.children.length > 0) offenders.push(`${name}: ${holder} has ${h.children.length} item(s)`);
        }
      }
    }
  }
  assert(offenders.length === 0, `template graphs not empty: ${offenders.slice(0, 5).join(' | ')}`);
  return '7 graphs closed over own objects only; 0 TrackItem / clip / media / transition objects';
});

check('sequences: 4 video + 4 audio tracks, 1920x1080, 30 fps', () => {
  const notes = [];
  for (const [seq, name] of uidOfSeq) {
    const g = closureOf(seq);
    const vgs = [...g].filter((el) => el.tag === 'VideoTrackGroup');
    const ags = [...g].filter((el) => el.tag === 'AudioTrackGroup');
    const dgs = [...g].filter((el) => el.tag === 'DataTrackGroup');
    assert(vgs.length === 1, `${name}: ${vgs.length} VideoTrackGroup(s)`);
    assert(ags.length === 1, `${name}: ${ags.length} AudioTrackGroup(s)`);
    assert(dgs.length === 1, `${name}: ${dgs.length} DataTrackGroup(s)`);
    const vg = vgs[0];
    const ag = ags[0];
    const vt = child(child(vg, 'TrackGroup'), 'Tracks').children.filter((c) => c.tag === 'Track');
    const at = child(child(ag, 'TrackGroup'), 'Tracks').children.filter((c) => c.tag === 'Track');
    assert(vt.length === 4, `${name}: ${vt.length} video tracks, expected 4`);
    assert(at.length === 4, `${name}: ${at.length} audio tracks, expected 4`);
    vt.forEach((t, i) => {
      assert(t.attrs.Index === String(i), `${name}: video track index ${t.attrs.Index} at position ${i}`);
      const target = uids.get(t.attrs.ObjectURef);
      assert(target && target.tag === 'VideoClipTrack', `${name}: video track ${i} -> ${target ? target.tag : 'missing'}`);
      assert(g.has(target), `${name}: video track ${i} is not part of the sequence graph`);
    });
    at.forEach((t, i) => {
      assert(t.attrs.Index === String(i), `${name}: audio track index ${t.attrs.Index} at position ${i}`);
      const target = uids.get(t.attrs.ObjectURef);
      assert(target && target.tag === 'AudioClipTrack', `${name}: audio track ${i} -> ${target ? target.tag : 'missing'}`);
      assert(g.has(target), `${name}: audio track ${i} is not part of the sequence graph`);
    });
    const vNext = textOf(child(child(vg, 'TrackGroup'), 'NextTrackID'));
    const aNext = textOf(child(child(ag, 'TrackGroup'), 'NextTrackID'));
    assert(vNext === '5', `${name}: video NextTrackID=${vNext}, expected 5`);
    assert(aNext === '6', `${name}: audio NextTrackID=${aNext}, expected 6 (4 tracks + master mix track)`);
    assert(textOf(child(vg, 'FrameRect')) === FRAME_RECT, `${name}: FrameRect=${textOf(child(vg, 'FrameRect'))}`);
    assert(textOf(child(child(vg, 'TrackGroup'), 'FrameRate')) === VIDEO_FPS_TICKS, `${name}: video FrameRate is not 30 fps`);
    assert(textOf(child(child(ag, 'TrackGroup'), 'FrameRate')) === AUDIO_FPS_TICKS, `${name}: audio FrameRate is not 48 kHz`);
    const pvW = pathText(seq, 'Node', 'Properties', 'MZ.Sequence.PreviewFrameSizeWidth');
    const pvH = pathText(seq, 'Node', 'Properties', 'MZ.Sequence.PreviewFrameSizeHeight');
    assert(pvW === '1920' && pvH === '1080', `${name}: sequence preview frame ${pvW}x${pvH}`);
    notes.push(name);
  }
  return `7 templates: 4 video (NextTrackID 5) + 4 audio (NextTrackID 6), FrameRect ${FRAME_RECT}, video ${VIDEO_FPS_TICKS} ticks/s = 30 fps, audio ${AUDIO_FPS_TICKS} ticks/s = 48 kHz`;
});

check('sequences: the 7 template graphs are pairwise disjoint (independent clones)', () => {
  const used = new Map();
  for (const [seq, name] of uidOfSeq) {
    for (const el of closureOf(seq)) {
      if (used.has(el)) throw new Error(`${name} shares <${el.tag}> ${el.attrs.ObjectUID || el.attrs.ObjectID || ''} with ${used.get(el)}`);
      used.set(el, name);
    }
  }
  return `${used.size} objects, all exclusively owned`;
});

// ---------------------------------------------------------------------------
// 4. Project panel: RootProjectItem -> bin -> 7 items -> sequences
// ---------------------------------------------------------------------------
check('project panel: RootProjectItem -> "Fajr Templates" bin -> 7 ClipProjectItems -> linked sequences', () => {
  const rpi = top.find((el) => el.tag === 'RootProjectItem');
  assert(rpi, 'no RootProjectItem');
  assert(projectEl.children.some((c) => c.tag === 'RootProjectItem' && c.attrs.ObjectURef === rpi.attrs.ObjectUID), 'Project does not point at RootProjectItem');
  const rContainer = child(rpi, 'ProjectItemContainer');
  const rList = child(rContainer, 'Items');
  assert(rList && rList.children.length === 1, `RootProjectItem has ${rList ? rList.children.length : 0} items, expected 1 (the bin)`);
  const bin = uids.get(rList.children[0].attrs.ObjectURef);
  assert(bin && bin.tag === 'BinProjectItem', `Root item is <${bin ? bin.tag : 'missing'}>, expected BinProjectItem`);
  assert(pathText(bin, 'ProjectItem', 'Name') === BIN_NAME, `bin name is ${pathText(bin, 'ProjectItem', 'Name')}`);
  const binItems = child(child(bin, 'ProjectItemContainer'), 'Items').children;
  assert(binItems.length === 7, `bin has ${binItems.length} items, expected 7`);
  const linked = [];
  for (const it of binItems) {
    const item = uids.get(it.attrs.ObjectURef);
    assert(item && item.tag === 'ClipProjectItem', `bin item -> <${item ? item.tag : 'missing'}>`);
    const name = pathText(item, 'ProjectItem', 'Name');
    const mc = uids.get((child(item, 'MasterClip') || { attrs: {} }).attrs.ObjectURef);
    assert(mc && mc.tag === 'MasterClip', `${name}: item MasterClip link does not resolve`);
    assert(textOf(child(mc, 'Name')) === name, `${name}: MasterClip name ${textOf(child(mc, 'Name'))}`);
    const seqUids = new Set();
    for (const clipRef of child(mc, 'Clips').children) {
      const clip = ids.get(clipRef.attrs.ObjectRef);
      assert(clip && (clip.tag === 'VideoClip' || clip.tag === 'AudioClip'), `${name}: clip ref -> ${clip ? clip.tag : 'missing'}`);
      const src = ids.get((child(child(clip, 'Clip'), 'Source') || { attrs: {} }).attrs.ObjectRef);
      assert(src && /SequenceSource$/.test(src.tag), `${name}: clip source -> ${src ? src.tag : 'missing'}`);
      const seqRef = child(child(src, 'SequenceSource'), 'Sequence');
      assert(seqRef && seqRef.attrs.ObjectURef, `${name}: sequence source has no Sequence URef`);
      seqUids.add(seqRef.attrs.ObjectURef);
    }
    assert(seqUids.size === 1, `${name}: audio/video sources point at ${seqUids.size} sequences`);
    const seqUid = [...seqUids][0];
    const seq = uids.get(seqUid);
    assert(seq && seq.tag === 'Sequence', `${name}: linked sequence ${seqUid} does not resolve`);
    assert(uidOfSeq.get(seq) === name, `${name}: linked sequence is named ${uidOfSeq.get(seq)}`);
    linked.push(name);
  }
  assert(new Set(linked).size === 7 && TEMPLATE_NAMES.every((w) => linked.includes(w)), `linked names mismatch: ${linked.join(', ')}`);
  return `1 bin "${BIN_NAME}" with 7 items; all 14 sequence sources (audio+video per item) resolve to the 7 named sequences`;
});

check('project: no sample bins/lesson items left; settings present; open-sequence lists empty', () => {
  const bins = top.filter((el) => el.tag === 'BinProjectItem').map((b) => pathText(b, 'ProjectItem', 'Name'));
  assert(bins.length === 1 && bins[0] === BIN_NAME, `BinProjectItems: ${bins.join(', ')}`);
  const clips = top.filter((el) => el.tag === 'ClipProjectItem');
  assert(clips.length === 7, `${clips.length} ClipProjectItem objects, expected 7`);
  // Objects a clean template pack legitimately keeps: one bin, 7 sequence
  // wrappers (ClipProjectItem + MasterClip + one Audio/VideoClip each).
  const expectedCounts = { BinProjectItem: 1, ClipProjectItem: 7, MasterClip: 7, VideoClip: 7, AudioClip: 7 };
  for (const [tag, count] of Object.entries(expectedCounts)) {
    const n = top.filter((el) => el.tag === tag).length;
    assert(n === count, `${n} <${tag}> object(s), expected ${count}`);
  }
  // Objects a template pack must not contain at all: media, timeline clips,
  // transitions, effect components. (The 7 VideoComponentChain objects are the
  // empty `<Components>` chain every VideoTrackGroup owns; they reference
  // nothing and are part of the sample's empty-sequence structure.)
  for (const tag of ['Media', 'VideoClipTrackItem', 'AudioClipTrackItem', 'VideoTransitionTrackItem', 'AudioTransitionTrackItem', 'VideoMediaSource', 'AudioMediaSource', 'VideoFilterComponent', 'ArbVideoComponentParam']) {
    const n = top.filter((el) => el.tag === tag).length;
    assert(n === 0, `${n} <${tag}> object(s) present`);
  }
  assert(top.some((el) => el.tag === 'ProjectSettings' && el.attrs.ObjectID === '3'), 'ProjectSettings (ObjectID 3) missing');
  assert(top.some((el) => el.tag === 'ProjectSettings'), 'ProjectSettings missing');
  for (const key of ['MZ.PrefixKey.OpenSequenceGuidList.1', 'MZ.PrefixKey.OpenSequenceGuidList.2', 'MZ.PrefixKey.OpenSequenceGuidList.3']) {
    const found = projectEl.children[0].children.flatMap((c) => c.children).filter((c) => c.tag === key);
    assert(found.length === 1, `Project property ${key} found ${found.length} times`);
    assert(found[0].children.length === 0 && !found[0].text, `${key} is not empty`);
  }
  return 'only the 7 sequence wrappers remain; 0 media/track-item/effect objects; open-sequence lists empty';
});

// ---------------------------------------------------------------------------
// 5. sequences.json index
// ---------------------------------------------------------------------------
check('sequences.json: UTF-8, 7 entries, names and ids match the Sequence ObjectUIDs', () => {
  const buf = fs.readFileSync(abs(REL.index));
  assert(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), 'sequences.json starts with a UTF-8 BOM');
  const txt = buf.toString('utf8');
  const data = JSON.parse(txt);
  assert(data && Array.isArray(data.sequences), 'missing "sequences" array');
  assert(Object.keys(data).length === 1, `unexpected top-level keys: ${Object.keys(data).join(', ')}`);
  assert(data.sequences.length === 7, `${data.sequences.length} entries, expected 7`);
  const seqOrder = top.filter((el) => el.tag === 'Sequence');
  data.sequences.forEach((e, i) => {
    assert(Object.keys(e).sort().join(',') === 'id,name', `entry ${i} keys: ${Object.keys(e).join(', ')}`);
    assert(e.name === TEMPLATE_NAMES[i], `entry ${i} name ${e.name}, expected ${TEMPLATE_NAMES[i]}`);
    assert(GUID_RE.test(e.id), `entry ${i} id ${e.id} is not a GUID`);
    const seq = seqOrder[i];
    assert(seq, `no Sequence at index ${i}`);
    assert(seq.attrs.ObjectUID === e.id, `entry ${i} id ${e.id} != Sequence ObjectUID ${seq.attrs.ObjectUID}`);
    assert(pathText(seq, 'Name') === e.name, `entry ${i} name != Sequence <Name> ${pathText(seq, 'Name')}`);
  });
  assert(new Set(data.sequences.map((e) => e.id)).size === 7, 'duplicate ids in sequences.json');
  assert(data.sequences.map((e) => e.name).join('|') === TEMPLATE_NAMES.join('|'), 'entry order differs from the canonical 7-list');
  return '7/7 names + ids identical to Sequence ObjectUIDs, order = canonical list';
});

// ---------------------------------------------------------------------------
// 6. Preset bundle
// ---------------------------------------------------------------------------
check('preset: library/presets/default.epr >= 20 KB, Premiere .epr header, README cites source', () => {
  const buf = fs.readFileSync(abs(REL.preset));
  assert(buf.length >= PRESET_MIN_BYTES, `preset is ${buf.length} bytes, expected >= ${PRESET_MIN_BYTES}`);
  const isMz = buf[0] === 0x4d && buf[1] === 0x5a && buf[2] === 0x90 && buf[3] === 0x00;
  const isXml = buf.toString('utf8', 0, 200).trimStart().startsWith('<?xml') || buf.toString('utf8', 0, 200).includes('<PremiereData');
  assert(isMz || isXml, `preset header ${buf.subarray(0, 8).toString('hex')} is neither MZ nor XML`);
  const readme = fs.readFileSync(abs(REL.presetReadme), 'utf8');
  assert(readme.includes('01 - Match Source - High bitrate.epr'), 'presets README does not name the source preset');
  assert(readme.includes('4E49434B_48323634'), 'presets README does not cite the source folder');
  assert(readme.includes('default.epr'), 'presets README does not describe default.epr');
  return `${buf.length} bytes, header ${isMz ? 'MZ' : 'xml'}, README cites source`;
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
const pad = (s, n) => (s + ' '.repeat(n)).slice(0, n);
console.log('\nFajr template pack — offline checks\n' + '='.repeat(78));
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${pad(r.name, 72)}`);
  if (r.detail) console.log(`      ${r.detail}`);
}
const failed = results.filter((r) => !r.ok);
console.log('='.repeat(78));
console.log(`${results.length - failed.length}/${results.length} checks passed` + (failed.length ? `, ${failed.length} FAILED` : ''));
if (failed.length) {
  console.log('\nFailures:');
  for (const f of failed) console.log(` - ${f.name}: ${f.detail}`);
  process.exit(1);
}
console.log('Template pack OK (offline validation only — not opened in Premiere).');
