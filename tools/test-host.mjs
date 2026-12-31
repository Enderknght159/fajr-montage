/*
 * tools/test-host.mjs
 * Offline checks for extension/host/fajr_host.jsx (no Premiere Pro required).
 *
 *  1. Syntax gate: `node --check` on a copy, plus an ES3/ES5-only scan (no let/const/arrow/
 *     template literals/class/for..of/spread/trailing commas) and an ASCII-only source check.
 *  2. Static assertions that every action name, managed tag, response field and error code exists.
 *  3. Functional tests: the JSX is executed inside a Node vm sandbox with mocked ExtendScript
 *     globals (app / Time / File and a fake project, sequences, tracks, clips, bins) that emulate
 *     the documented Premiere Pro ExtendScript API closely enough to exercise the real algorithm:
 *     layout, idempotence, linked clips, units of setOutPoint, absolute vs delta TrackItem.move,
 *     template import via importSequences / sequences.json / importFiles, exports, transport.
 *
 * Run: node tools/test-host.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const JSX_PATH = path.join(ROOT, "extension", "host", "fajr_host.jsx");
const DOCS_PATH = path.join(ROOT, "docs", "HOST.md");
const HOST_SOURCE = fs.readFileSync(JSX_PATH, "utf8");

const TICKS = 254016000000;
const F30 = TICKS / 30; /* ticks per frame at 30 fps */
const F = (frames) => Math.round(frames * F30);

let passed = 0;
let failed = 0;
const failureLines = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  ok    " + name);
  } catch (e) {
    failed++;
    const msg = e && e.stack ? e.stack.split("\n").slice(0, 5).join("\n          ") : String(e);
    failureLines.push(name + " -> " + msg);
    console.log("  FAIL  " + name + "\n          " + msg);
  }
}
function assert(cond, msg) { if (!cond) { throw new Error(msg || "assertion failed"); } }
function eq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error((msg || "eq") + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
  }
}
function near(actual, expected, eps, msg) {
  if (typeof actual !== "number" || Math.abs(actual - expected) > eps) {
    throw new Error((msg || "near") + ": expected ~" + expected + " (" + eps + "), got " + actual);
  }
}
function deepEq(a, b, msg) {
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  if (sa !== sb) { throw new Error((msg || "deepEq") + ":\n  actual   " + sa + "\n  expected " + sb); }
}
function chk(cond, msg) { if (!cond) { throw new Error(msg || "chk failed"); } }

/* ================================================================== *
 * 1. STATIC CHECKS                                                    *
 * ================================================================== */

function stripCommentsAndStrings(code) {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i];
    const d = code[i + 1];
    if (c === "/" && d === "/") { while (i < n && code[i] !== "\n") { i++; } out += " "; continue; }
    if (c === "/" && d === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) { if (code[i] === "\n") { out += "\n"; } i++; }
      i += 2; out += " "; continue;
    }
    if (c === "\"" || c === "'") {
      const q = c;
      i++;
      while (i < n && code[i] !== q) {
        if (code[i] === "\\") { i += 2; continue; }
        i++;
      }
      i++;
      out += q + q;
      continue;
    }
    if (c === "/") {
      /* regex literal heuristic: a "/" after one of ( , = : [ ! & | ? { ; return starts a regex */
      let j = out.length - 1;
      while (j >= 0 && /\s/.test(out[j])) { j--; }
      const prev = j >= 0 ? out[j] : "";
      const prevWord = out.slice(Math.max(0, j - 5), j + 1);
      if ("(,=:[!&|?{};".includes(prev) || prevWord.endsWith("return")) {
        let k = i + 1;
        let inClass = false;
        while (k < n) {
          if (code[k] === "\\") { k += 2; continue; }
          if (code[k] === "[") { inClass = true; k++; continue; }
          if (code[k] === "]") { inClass = false; k++; continue; }
          if (code[k] === "/" && !inClass) { k++; break; }
          if (code[k] === "\n") { throw new Error("unterminated regex literal near offset " + i); }
          k++;
        }
        out += "/regex/";
        i = k;
        continue;
      }
    }
    out += c; i++;
  }
  return out;
}

console.log("\n[1] Static checks");

test("JSX source exists and is pure ASCII", () => {
  assert(HOST_SOURCE.length > 1000, "source suspiciously short");
  for (let i = 0; i < HOST_SOURCE.length; i++) {
    if (HOST_SOURCE.charCodeAt(i) > 126) { throw new Error("non-ASCII char at offset " + i + ": " + HOST_SOURCE.charCodeAt(i)); }
  }
});

test("JSX parses with node --check (copy as .js)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fajr-syntax-"));
  const copy = path.join(dir, "fajr_host_copy.js");
  fs.writeFileSync(copy, HOST_SOURCE, "utf8");
  const r = spawnSync(process.execPath, ["--check", copy], { encoding: "utf8" });
  if (r.status !== 0) { throw new Error("node --check failed: " + (r.stderr || r.stdout)); }
});

test("JSX contains no modern syntax (ES3/ES5-only scan)", () => {
  const stripped = stripCommentsAndStrings(HOST_SOURCE);
  const forbidden = [
    [/\blet\s+[A-Za-z_$]/, "let declaration"],
    [/\bconst\s+[A-Za-z_$]/, "const declaration"],
    [/=>/, "arrow function"],
    [/`/, "template literal / backtick"],
    [/\bclass\s+[A-Za-z_$]/, "class"],
    [/\bimport\s+[A-Za-z_${*"']/, "import"],
    [/\bexport\s+(default|const|function|class|\{)/, "export"],
    [/\basync\s+function\b/, "async function"],
    [/\bawait\s+/, "await"],
    [/\bfor\s*\([^)]*\bof\b/, "for..of"],
    [/\.\.\./, "spread/rest"],
    [/\?\?/, "nullish coalescing"],
    [/\?\./, "optional chaining"],
    [/\*\*/, "exponent operator"],
    [/,\s*[}\]]/, "trailing comma"],
    [/\bSymbol\b/, "Symbol"],
    [/\bPromise\b/, "Promise"],
    [/\bWeakMap\b|\bWeakSet\b|\bProxy\b|\bReflect\b/, "modern builtin"],
    [/\b__proto__\b/, "__proto__"],
  ];
  const hits = [];
  for (const [re, label] of forbidden) {
    const m = re.exec(stripped);
    if (m) { hits.push(label + " (near offset " + m.index + ": ..." + stripped.slice(Math.max(0, m.index - 30), m.index + 30).replace(/\s+/g, " ") + "...)"); }
  }
  if (hits.length) { throw new Error("modern syntax found: " + hits.join("; ")); }
});

test("JSX defines the bridge entry point and envelope", () => {
  chk(/var\s+FajrHost\s*=\s*\(function\s*\(\)\s*\{/.test(HOST_SOURCE), "FajrHost IIFE missing");
  chk(/handle:\s*handle/.test(HOST_SOURCE), "handle not exported");
  chk(/ok:\s*true,\s*action:\s*action,\s*hostVersion:\s*HOST_VERSION,\s*data:/.test(HOST_SOURCE), "success envelope {ok:true,action,data} missing");
  chk(/ok:\s*false,\s*action:\s*action,\s*hostVersion:\s*HOST_VERSION,\s*error:/.test(HOST_SOURCE), "error envelope {ok:false,error} missing");
  chk(/return\s+"OK";/.test(HOST_SOURCE), "handle must return \"OK\"");
  chk(/f\.encoding\s*=\s*"UTF-8"/.test(HOST_SOURCE), "UTF-8 encoding must be set on File");
});

test("JSX declares every action and managed tag", () => {
  for (const a of ["ping", "listSequences", "createSequence", "arrangeSequence", "exportSequence", "getSequenceSummary", "resetProject"]) {
    chk(HOST_SOURCE.includes(a + ": action" + a.charAt(0).toUpperCase() + a.slice(1)), "action binding missing: " + a);
  }
  for (const tag of ["FM_INTRO", "FM_CARD_START", "FM_OVERLAY", "FM_CARD_END", "FM_OUTRO"]) {
    chk(HOST_SOURCE.includes("\"" + tag + "\""), "managed tag missing: " + tag);
  }
});

test("JSX mentions every required field and error code", () => {
  const required = [
    "appVersion", "projectPath", "projectName",
    "hasSequenceClone", "hasTrackMove", "hasSetOutPoint",
    "activeSequenceName", "endSeconds", "isActive", "arranged", "hasManagedIntro",
    "prefixSeconds", "contentStartSeconds", "contentEndSeconds", "totalSeconds", "frontCardStart",
    "endCardStart", "outroStart", "contentClipCount", "removedManaged", "movedClips", "warnings",
    "elapsedSeconds", "outputPath", "workAreaType", "presetPath", "sequenceName",
    "templateSequenceIds", "sequences.json", "Fajr Montage Templates", "Fajr Montage Assets", "Fajr Montage",
    "importSequences", "importFiles", "overwriteClip", "exportAsMediaDirect", "getOutPoint", "setOutPoint",
    "clearOutPoint", "moveBin", "createBin", "clone",
    "UNSUPPORTED_CREATE", "UNSUPPORTED_MOVE", "UNSUPPORTED_OVERWRITE", "UNSUPPORTED_EXPORT",
    "EMPTY_CONTENT", "TRACK_OCCUPIED", "SEQUENCE_NOT_FOUND", "TEMPLATE_NOT_FOUND", "TEMPLATE_IMPORT_FAILED",
    "TEMPLATE_IMPORT_AMBIGUOUS", "TEMPLATE_AMBIGUOUS", "TEMPLATE_NAME_MISMATCH",
    "NO_PROJECT", "UNKNOWN_ACTION", "BAD_REQUEST", "INVALID_PAYLOAD", "INVALID_TRACKS", "INVALID_TIMING",
    "ASSET_MISSING", "ASSET_IMPORT_FAILED", "SET_OUTPOINT_FAILED", "PLACEMENT_FAILED", "PLACEMENT_VERIFICATION_FAILED",
    "MOVE_FAILED", "REMOVE_FAILED", "SCAN_FAILED", "RENAME_FAILED", "NAME_CONFLICT_TEMPLATE",
    "PRESET_NOT_FOUND", "OUTPUT_DIR_MISSING", "EXPORT_FAILED", "EXPORT_NO_OUTPUT",
    "INTRO_CLAMPED", "OUTRO_CLAMPED", "OVERLAY_OUTPOINT_NOT_SET", "OVERLAY_DURATION_MISMATCH", "CONTENT_TOO_SHORT",
    "SET_INPOINT_FAILED", "frontGapFrames", "endGapFrames",
    "BIN_MOVE_FAILED", "REQUEST_READ_FAILED", "ERR_READ", "ERR_PARSE", "ERR_BAD_REQUEST", "ERR_WRITE",
  ];
  const missing = required.filter((k) => !HOST_SOURCE.includes(k));
  if (missing.length) { throw new Error("missing identifiers: " + missing.join(", ")); }
});

test("docs/HOST.md exists and documents the protocol, algorithm and live-test checklist", () => {
  assert(fs.existsSync(DOCS_PATH), "docs/HOST.md missing");
  const doc = fs.readFileSync(DOCS_PATH, "utf8");
  for (const k of ["FajrHost.handle", "responsePath", "sequences.json", "ping", "listSequences", "createSequence", "arrangeSequence", "exportSequence", "getSequenceSummary", "FM_INTRO", "FM_CARD_START", "FM_OVERLAY", "FM_CARD_END", "FM_OUTRO", "TRACK_OCCUPIED", "Live-test checklist"]) {
    chk(doc.includes(k), "docs/HOST.md missing section/keyword: " + k);
  }
});

/* ================================================================== *
 * 2. MOCK EXTENDSCRIPT ENVIRONMENT                                    *
 * ================================================================== */

function makeEnv(cfg = {}) {
  const env = {
    cfg, seqCounter: 0, mediaDurations: {}, pack: { byId: {}, sequences: [] },
    pendingImports: [],
    calls: { importSequences: [], importFiles: [], exportDirect: [], overwriteClip: 0, move: 0, setOutPoint: [] },
  };

  class MTime {
    constructor() { this._t = 0; }
    get ticks() { return String(this._t); }
    set ticks(v) { const n = Number(v); if (!isNaN(n)) { this._t = Math.round(n); } }
    get seconds() { return this._t / TICKS; }
    set seconds(v) { const n = Number(v); if (!isNaN(n)) { this._t = Math.round(n * TICKS); } }
  }
  class MFile {
    constructor(p) { this.path = String(p); this.encoding = ""; this._content = null; this._mode = null; }
    get exists() { return fs.existsSync(this.path); }
    get length() { try { return fs.statSync(this.path).size; } catch (e) { return 0; } }
    get parent() { const d = path.dirname(this.path); return { exists: fs.existsSync(d) }; }
    open(mode) {
      this._mode = mode;
      if (mode === "r") {
        if (!fs.existsSync(this.path) || fs.statSync(this.path).isDirectory()) { return false; }
        this._content = fs.readFileSync(this.path, "utf8");
        return true;
      }
      if (mode === "w") { this._content = ""; return true; }
      return false;
    }
    read() { return this._content; }
    write(s) { this._content += String(s); }
    close() { if (this._mode === "w") { fs.writeFileSync(this.path, this._content, "utf8"); } this._mode = null; return true; }
  }
  env.Time = MTime;
  env.File = MFile;

  const coll = (arr, countProp) => {
    const o = {};
    for (let i = 0; i < arr.length; i++) { o[i] = arr[i]; }
    o[countProp] = arr.length;
    return o;
  };
  const addChild = (bin, item) => {
    if (!bin._children) { bin._children = []; }
    bin._children.push(item);
    item._parent = bin;
  };

  class Item {
    constructor(opts) {
      this._name = opts.name;
      this.type = opts.type || "CLIP";
      this._children = opts.children || null;
      this.mediaPath = opts.mediaPath || null;
      this.naturalTicks = (opts.naturalTicks === undefined) ? null : opts.naturalTicks;
      this.seq = opts.seq || null;
      this.nodeId = "item-" + (++env.seqCounter);
      this._srcIn = 0;
      this._srcOut = null;
      this._parent = null;
    }
    get children() {
      /* Simulates Premiere exposing an imported item only a few tree walks after importFiles returned. */
      if (env.pendingImports && env.pendingImports.length) {
        for (let i = env.pendingImports.length - 1; i >= 0; i--) {
          const p = env.pendingImports[i];
          p.wait -= 1;
          if (p.wait <= 0) { addChild(p.bin || env.project.rootItem, p.item); env.pendingImports.splice(i, 1); }
        }
      }
      return coll(this._children || [], "numItems");
    }
    get name() { return this._name; }
    set name(v) {
      if (this.seq) {
        if (env.cfg.renameBlocked || env.cfg.sequenceNameReadOnly) { return; }
        this._name = v; this.seq._name = v; return;
      }
      if (env.cfg.renameBlocked) { return; }
      this._name = v;
    }
    isSequence() { return !!this.seq; }
    getMediaPath() { return this.mediaPath || ""; }
    createBin(name) {
      if (this.type !== "BIN" && this.type !== "ROOT") { return null; }
      const b = new Item({ name, type: "BIN", children: [] });
      addChild(this, b);
      return b;
    }
    deleteBin() {
      if (env.cfg.deleteBinUnsupported) { return false; }
      if (this.type !== "BIN") { return false; }
      /* Like Premiere: deletes the bin and all of its contents. */
      const drop = (node) => {
        for (const c of (node._children || [])) {
          if (c.seq && env.project) {
            const si = env.project._sequences.indexOf(c.seq);
            if (si >= 0) { env.project._sequences.splice(si, 1); }
          }
          if (c._children) { drop(c); }
        }
        node._children = [];
      };
      drop(this);
      if (this._parent && this._parent._children) {
        const i = this._parent._children.indexOf(this);
        if (i >= 0) { this._parent._children.splice(i, 1); }
        this._parent = null;
      }
      return true;
    }
    moveBin(bin) {
      if (env.cfg.moveBinResult !== undefined) { return env.cfg.moveBinResult; }
      if (this._parent && this._parent._children) {
        const i = this._parent._children.indexOf(this);
        if (i >= 0) { this._parent._children.splice(i, 1); }
      }
      addChild(bin, this);
      return 0;
    }
    clearInPoint() { this._srcIn = 0; }
    clearOutPoint() { this._srcOut = null; }
    getInPoint() { const t = new MTime(); t.ticks = String(this._srcIn || 0); return t; }
    getOutPoint() {
      const t = new MTime();
      const o = (this._srcOut === null) ? this.naturalTicks : this._srcOut;
      if (o !== null && o !== undefined) { t.ticks = String(o); }
      return t;
    }
    setInPoint(v, mediaType) {
      if (env.cfg.inPointThrows) { throw new Error("setInPoint not supported"); }
      if (env.cfg.inPointNoop) { return 0; }
      let n = Number(v);
      if (!isFinite(n)) { return 0; }
      if (env.cfg.inPointUnits === "seconds") { n = Math.round(n * TICKS); }
      this._srcIn = Math.round(n);
      return 0;
    }
    setOutPoint(v, mediaType) {
      env.calls.setOutPoint.push({ item: this._name, v, mediaType });
      if (env.cfg.outPointNoop) { return 0; }
      if (env.cfg.outPointReject && env.cfg.outPointReject.indexOf(this._name) >= 0) { throw new Error("setOutPoint rejected: " + this._name); }
      if (env.cfg.outPointThrows) { throw new Error("setOutPoint not supported"); }
      let ticks;
      if (env.cfg.outPointUnits === "seconds") {
        ticks = Math.round(Number(v) * TICKS);
      } else if (env.cfg.outPointStringOnly) {
        if (typeof v !== "string") { return 0; }
        ticks = Math.round(Number(v));
      } else {
        if (typeof v === "string" && env.cfg.outPointNumberOnly) { return 0; }
        ticks = Math.round(Number(v));
      }
      if (isNaN(ticks) || ticks < 0) { return 0; }
      const nat = this.naturalTicks;
      if (nat !== null && ticks > nat) { ticks = nat; }
      this._srcOut = ticks;
      return 0;
    }
    sourceDurationTicks() {
      const out = (this._srcOut === null) ? this.naturalTicks : this._srcOut;
      const o = (out === null || out === undefined) ? 0 : out;
      const i = this._srcIn || 0;
      return { in: i, out: o, dur: Math.max(0, o - i) };
    }
  }

  class TrackItem {
    constructor(opts) {
      this.item = opts.item || null;
      this._name = opts.name || (this.item ? this.item.name : "clip");
      this._start = opts.startTicks;
      this._end = opts.endTicks;
      this.nodeId = "clip-" + (++env.seqCounter);
      this.track = null;
      this.linked = opts.linked || null;
    }
    get name() { return this._name; }
    set name(v) { if (env.cfg.clipRenameBlocked) { return; } this._name = v; }
    get start() { const t = new MTime(); t.ticks = String(this._start); return t; }
    get end() { const t = new MTime(); t.ticks = String(this._end); return t; }
    get duration() { const t = new MTime(); t.ticks = String(this._end - this._start); return t; }
    get inPoint() { const t = new MTime(); t.ticks = String(this._start); return t; }
    get outPoint() { const t = new MTime(); t.ticks = String(this._end); return t; }
    remove(ripple, align) {
      const arr = this.track._clips;
      const i = arr.indexOf(this);
      if (i >= 0) { arr.splice(i, 1); }
      if (ripple) {
        const dur = this._end - this._start;
        for (const c of arr) { if (c._start >= this._start) { c._start -= dur; c._end -= dur; } }
      }
      return 0;
    }
    move(t) {
      env.calls.move++;
      if (env.cfg.moveMode === "none") { return 1; }
      if (env.cfg.moveThrows) { throw new Error("move failed in mock"); }
      const req = Math.round(Number(t && t.ticks !== undefined ? t.ticks : t));
      const dur = this._end - this._start;
      if (env.cfg.moveMode === "delta") {
        this._start = this._start + req; this._end = this._start + dur;
      } else {
        this._start = req; this._end = this._start + dur;
      }
      const l = this.linked;
      if (l && env.cfg.linkedMoves !== false) {
        const ldur = l._end - l._start;
        if (env.cfg.moveMode === "delta") { l._start = l._start + req; l._end = l._start + ldur; }
        else { l._start = req; l._end = l._start + ldur; }
      }
      return 0;
    }
  }

  class Track {
    constructor(type) {
      this.mediaType = (type === "audio") ? 2 : 1;
      this._clips = [];
      this.name = "";
      this.id = "tr-" + (++env.seqCounter);
    }
    get clips() { return coll(this._clips.slice(0), "numItems"); }
    addClip(c) { c.track = this; this._clips.push(c); return c; }
    overwriteClip(item, timeStr) {
      env.calls.overwriteClip++;
      if (env.cfg.overwriteNoop) { return false; }
      if (env.cfg.overwriteThrows) { throw new Error("overwriteClip failed in mock"); }
      const start = Math.round(Number(timeStr));
      if (isNaN(start)) { return false; }
      const sd = item.sourceDurationTicks();
      const dur = sd.dur;
      if (!(dur > 0)) { return false; }
      const end = start + dur;
      const kept = [];
      for (const c of this._clips) {
        const cs = c._start;
        const ce = c._end;
        if (ce <= start || cs >= end) { kept.push(c); continue; }
        if (cs < start) { c._end = start; kept.push(c); }
        if (ce > end) {
          const right = new TrackItem({ item: c.item, name: c.name, startTicks: end, endTicks: ce });
          right.track = this;
          kept.push(right);
        }
      }
      const clip = new TrackItem({ item, startTicks: start, endTicks: end, name: item.name });
      clip.track = this;
      kept.push(clip);
      kept.sort((a, b) => a._start - b._start);
      this._clips = kept;
      return true;
    }
  }

  class Sequence {
    constructor(opts) {
      this._name = opts.name;
      this.sequenceID = opts.sequenceID || ("seq-" + (++env.seqCounter));
      this.timebase = (opts.timebase === undefined) ? String(F30) : String(opts.timebase);
      this._vt = opts.videoTracks || [];
      this._at = opts.audioTracks || [];
      this._projectItem = null;
      for (const t of this._vt.concat(this._at)) { for (const c of t._clips) { c.track = t; } }
    }
    get name() { return this._name; }
    set name(v) {
      if (env.cfg.sequenceNameReadOnly || env.cfg.renameBlocked) { return; }
      this._name = v;
      if (this._projectItem) { this._projectItem._name = v; }
    }
    get videoTracks() { return coll(this._vt, "numTracks"); }
    get audioTracks() { return coll(this._at, "numTracks"); }
    get projectItem() { return this._projectItem; }
    get end() {
      let m = 0;
      for (const tr of this._vt.concat(this._at)) { for (const c of tr._clips) { if (c._end > m) { m = c._end; } } }
      return String(m);
    }
    clone() {
      if (env.cfg.cloneThrows) { throw new Error("clone unsupported in mock"); }
      if (env.cfg.cloneResult === false) { return false; }
      const copyTracks = (tracks) => tracks.map((t) => {
        const nt = new Track(t.mediaType === 2 ? "audio" : "video");
        nt._clips = t._clips.map((c) => {
          const nc = new TrackItem({ item: c.item, name: c.name, startTicks: c._start, endTicks: c._end });
          nc.track = nt;
          return nc;
        });
        return nt;
      });
      const copy = new Sequence({
        name: "copy of " + this._name, timebase: this.timebase,
        videoTracks: copyTracks(this._vt), audioTracks: copyTracks(this._at),
        sequenceID: "clone-" + (++env.seqCounter),
      });
      env.project.registerSequence(copy, env.cfg.cloneTargetBin || env.project.rootItem);
      return true;
    }
    exportAsMediaDirect(outputPath, presetPath, workAreaType) {
      env.calls.exportDirect.push({ outputPath, presetPath, workAreaType });
      if (env.cfg.exportThrows) { throw new Error("export crashed in mock"); }
      if (env.cfg.exportResult !== undefined) {
        /* Explicit return override; writes the output file unless exportNoFile is set. */
        if (!env.cfg.exportNoFile) { fs.writeFileSync(outputPath, "fake-media"); }
        return env.cfg.exportResult;
      }
      if (env.cfg.exportReturnsUndefined) { return undefined; }
      if (env.cfg.exportNoFile) { return true; }
      fs.writeFileSync(outputPath, "fake-media");
      return true;
    }
  }

  class Project {
    constructor() {
      this.rootItem = new Item({ name: "Root Bin", type: "ROOT", children: [] });
      this._sequences = [];
      this.activeSequence = null;
      this.path = env.cfg.projectPath || "C:/fake/fajr-test.prproj";
      this.name = env.cfg.projectName || "fajr-test.prproj";
    }
    get sequences() { return coll(this._sequences.slice(0), "numSequences"); }
    registerSequence(seq, parentBin) {
      const it = new Item({ name: seq._name, type: "CLIP", seq });
      addChild(parentBin || this.rootItem, it);
      seq._projectItem = it;
      this._sequences.push(seq);
      return it;
    }
    importFiles(paths, suppressUI, targetBin, numbered) {
      env.calls.importFiles.push({ paths: paths.slice(0), targetBinName: targetBin ? targetBin.name : null });
      if (env.cfg.importFilesFails) { return false; }
      if (env.cfg.importFilesThrows) { throw new Error("simulated importFiles exception"); }
      if (env.cfg.importFilesFailsInBin && targetBin && targetBin !== this.rootItem) { return false; }
      if (env.cfg.importFilesLies) { return true; }
      for (const p of paths) {
        if (/\.prproj$/i.test(p)) {
          if (env.cfg.importFilesImportsTemplate && env.pack) {
            for (const t of env.pack.sequences) { env.addTemplateSequence(t, targetBin || this.rootItem, true); }
          }
          continue;
        }
        const nat = (env.mediaDurations[p] !== undefined) ? env.mediaDurations[p] : (env.cfg.defaultNaturalTicks === undefined ? 150 * F30 : env.cfg.defaultNaturalTicks);
        const it = new Item({ name: path.basename(p), mediaPath: p, naturalTicks: nat, type: "CLIP" });
        if (env.cfg.importFilesDelayedPolls) {
          env.pendingImports.push({ item: it, bin: targetBin || this.rootItem, wait: env.cfg.importFilesDelayedPolls });
        } else {
          addChild(targetBin || this.rootItem, it);
        }
      }
      return env.cfg.importFilesReturnsUndefined ? undefined : true;
    }
    importSequences(p, ids) {
      env.calls.importSequences.push({ path: p, ids: ids ? ids.slice(0) : ids });
      if (env.cfg.importSequencesUnsupported) { return 1; }
      let added = 0;
      for (const id of (ids || [])) {
        const t = env.pack.byId[id];
        if (t) { env.addTemplateSequence(t, env.cfg.templateImportBin || this.rootItem, true); added++; }
      }
      return added > 0 ? 0 : 1;
    }
    openSequence(id) { const s = this._sequences.find((x) => x.sequenceID === id); if (s) { this.activeSequence = s; } return true; }
    deleteSequence(seq) {
      const i = this._sequences.indexOf(seq);
      if (i < 0) { return false; }
      this._sequences.splice(i, 1);
      const pi = seq._projectItem;
      if (pi && pi._parent && pi._parent._children) {
        const j = pi._parent._children.indexOf(pi);
        if (j >= 0) { pi._parent._children.splice(j, 1); }
      }
      return true;
    }
  }

  env.MTime = MTime;
  env.Item = Item;
  env.TrackItem = TrackItem;
  env.Track = Track;
  env.Sequence = Sequence;
  env.Project = Project;

  env.addPackTemplate = (t) => { env.pack.byId[t.id] = t; env.pack.sequences.push(t); };

  /* Like Premiere, an imported sequence keeps its sequenceID from the template project. */
  env.addTemplateSequence = (t, bin) => {
    const vt = [new Track("video"), new Track("video"), new Track("video"), new Track("video")];
    const at = [new Track("audio"), new Track("audio")];
    const seq = new Sequence({ name: t.name, sequenceID: t.id, timebase: F30, videoTracks: vt, audioTracks: at });
    env.project.registerSequence(seq, bin || env.project.rootItem);
    return seq;
  };

  /* spec: { name, id?, clips: [{name, start, end}] (seconds, V1 + linked A1), v2: [{name, start, end}] } */
  env.makeContentSequence = (spec) => {
    const vt = [new Track("video"), new Track("video"), new Track("video"), new Track("video")];
    const at = [new Track("audio"), new Track("audio")];
    const seq = new Sequence({ name: spec.name || "content", sequenceID: spec.id || ("seq-target-" + (++env.seqCounter)), timebase: F30, videoTracks: vt, audioTracks: at });
    for (const c of (spec.clips || [])) {
      const itemV = new Item({ name: (c.name || "content") + ".mp4", mediaPath: "C:/media/" + (c.name || "content") + ".mp4", naturalTicks: 3600 * F30, type: "CLIP" });
      const itemA = new Item({ name: (c.name || "content") + "_audio.wav", mediaPath: "C:/media/" + (c.name || "content") + "_audio.wav", naturalTicks: 3600 * F30, type: "CLIP" });
      const cv = new TrackItem({ item: itemV, name: (c.name || "content") + ".mp4", startTicks: Math.round(c.start * TICKS), endTicks: Math.round(c.end * TICKS) });
      const ca = new TrackItem({ item: itemA, name: (c.name || "content") + "_audio.wav", startTicks: Math.round(c.start * TICKS), endTicks: Math.round(c.end * TICKS) });
      if (env.cfg.linkedMoves !== false) { cv.linked = ca; ca.linked = cv; }
      vt[0].addClip(cv);
      at[0].addClip(ca);
    }
    for (const c of (spec.v2 || [])) {
      const item = new Item({ name: c.name || "broll.mp4", mediaPath: "C:/media/" + (c.name || "broll") + ".mp4", naturalTicks: 3600 * F30, type: "CLIP" });
      vt[1].addClip(new TrackItem({ item, name: c.name || "broll.mp4", startTicks: Math.round(c.start * TICKS), endTicks: Math.round(c.end * TICKS) }));
    }
    env.project.registerSequence(seq, env.project.rootItem);
    return seq;
  };

  return env;
}

function loadHost(env, withJson = true) {
  const sandbox = { app: env.app, Time: env.Time, File: env.File, module: { exports: {} }, console };
  if (env.qe) { sandbox.qe = env.qe; }
  if (withJson) { sandbox.JSON = JSON; }
  vm.createContext(sandbox);
  vm.runInContext(HOST_SOURCE + "\n;", sandbox, { filename: "fajr_host.jsx" });
  return sandbox.module.exports;
}

function makeFixture(o = {}) {
  /* Linked A/V pairs move independently unless a test opts into "linkedMoves: true". */
  const env = makeEnv(Object.assign({ linkedMoves: false }, o.cfg || {}));
  env.transitions = [];
  const project = new env.Project(env);
  env.project = project;
  env.app = o.noProject ? { version: "25.0.0", project: null } : { project, version: o.appVersion || "22.2.0", build: "22.2.0 (Build 1)" };

  /* Mock of the Premiere QE DOM (video transition add). */
  const qeWrapSequence = (seq) => ({
    guid: seq.sequenceID,
    name: seq.name,
    getVideoTrackAt: (trackIndex) => {
      const track = seq.videoTracks[trackIndex];
      if (!track) { return null; }
      return {
        get numItems() { return track.clips.numItems; },
        getItemAt: (k) => {
          const c = track.clips[k];
          if (!c) { return null; }
          return {
            type: "Clip",
            start: { ticks: String(c.start.ticks) },
            addTransition: (trans, rawArg, frames, alignment, midpoint, a, b) => {
              if (env.cfg.transitionThrows) { throw new Error("simulated addTransition failure"); }
              /* Live Premiere 22.2: the second argument selects the clip HEAD (true = start,
                 false = end), so the side where Premiere actually places the dissolve is the
                 inverse of the raw argument. */
              const atEnd = !rawArg;
              env.transitions.push({
                sequence: seq.name, trackIndex, clipName: c.name, clipStartTicks: String(c.start.ticks),
                atEnd, rawArg: !!rawArg, frames: Number(frames), transitionName: trans && trans.name,
                args: [frames, alignment, midpoint, a, b]
              });
            }
          };
        }
      };
    }
  });
  if (env.cfg.qeUnavailable !== true) {
    env.qe = {
      project: {
        get numSequences() { return project._sequences.length; },
        getSequenceAt: (i) => (project._sequences[i] ? qeWrapSequence(project._sequences[i]) : null),
        getActiveSequence: () => (project.activeSequence ? qeWrapSequence(project.activeSequence) : null),
        getVideoTransitionByName: (name) => (name === "Cross Dissolve" && !env.cfg.qeNoTransition ? { name: "Cross Dissolve" } : null),
        getVideoTransitionList: () => (env.cfg.qeNoTransition ? [] : ["Cross Dissolve"])
      }
    };
  }
  if (!o.noProject) { env.app.enableQE = () => {}; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fajr-host-"));
  env.dir = dir;
  const A = (name, content = "x") => { const p = path.join(dir, name); fs.writeFileSync(p, content); return p; };
  env.paths = {
    intro: A("intro.mp4"), outro: A("outro.mp4"), overlay: A("overlay.png"), cardStart: A("card_start.png"),
    cardEnd: A("card_end.png"), template: A("fajr_templates.prproj"), preset: A("h264_1080.epr"), output: path.join(dir, "out.mp4"),
  };
  env.mediaDurations[env.paths.intro] = 45 * F30;
  env.mediaDurations[env.paths.outro] = 30 * F30;
  env.mediaDurations[env.paths.overlay] = 600 * F30;
  env.mediaDurations[env.paths.cardStart] = 150 * F30;
  env.mediaDurations[env.paths.cardEnd] = 150 * F30;

  if (o.withPack !== false) { env.addPackTemplate({ id: "tpl-uid-0001", name: "FAJR_TEMPLATE_30" }); }
  if (o.withTemplate !== false) {
    const bin = project.rootItem.createBin("Fajr Montage Templates");
    env.addTemplateSequence(env.pack.byId["tpl-uid-0001"], bin, false);
  }
  if (o.withExistingMedia !== false) {
    project.rootItem._children.push(new env.Item({ name: "existing.mp4", mediaPath: "C:/media/existing.mp4", naturalTicks: 3600 * F30, type: "CLIP" }));
  }
  if (o.withTarget !== false) {
    env.target = env.makeContentSequence(o.target || { name: "درس 1", clips: [{ name: "lecture", start: 2, end: 12 }], v2: [{ name: "broll.mp4", start: 2, end: 4 }] });
  }
  if (!o.noHost) { env.host = loadHost(env, o.json !== false); }
  return env;
}

function callHost(env, action, payload = {}, opts = {}) {
  const reqPath = path.join(env.dir, opts.reqName || "host-request.json");
  const useDefaultResponse = !!opts.defaultResponse;
  const resPath = useDefaultResponse ? null : path.join(env.dir, opts.resName || "host-response.json");
  const req = { action, payload };
  if (resPath) { req.responsePath = resPath; }
  const rawReq = (opts.rawRequest !== undefined) ? opts.rawRequest : JSON.stringify(req);
  fs.writeFileSync(reqPath, rawReq, "utf8");
  const ret = env.host.handle(reqPath);
  const target = resPath || (reqPath + ".response.json");
  const raw = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
  let resp = null;
  try { resp = raw === null ? null : JSON.parse(raw); } catch (e) { resp = { __parseError: String(e), raw }; }
  return { ret, resp, raw, reqPath, resPath: target };
}

const TIMING = () => ({ introFrames: 30, frontCardFrames: 15, frontGapFrames: 45, endGapFrames: 45, endCardFrames: 20, outroFrames: 30, introSourceInFrames: 0, outroSourceInFrames: 0, fps: 30 });

function assetsPayload(env, flip = false) {
  const f = (p) => (flip ? p.replace(/\\/g, "/") : p);
  return {
    introPath: f(env.paths.intro), outroPath: f(env.paths.outro), overlayPath: f(env.paths.overlay),
    cardStartPath: f(env.paths.cardStart), cardEndPath: f(env.paths.cardEnd),
  };
}

function arrangePayload(env, extra = {}) {
  const flipAssets = !!extra.flipAssets;
  const clean = Object.assign({}, extra);
  delete clean.flipAssets;
  return Object.assign({
    sequenceName: env.target.name, subject: "درس تجريبي",
    assets: assetsPayload(env, flipAssets), timing: TIMING(),
  }, clean);
}

/* Layout in frames (30 fps exact) for compact assertions. */
function layoutF(seq) {
  const out = {};
  const read = (tracks, prefix) => tracks.forEach((t, i) => {
    out[prefix + (i + 1)] = t._clips.slice().sort((a, b) => a._start - b._start).map((c) => [c.name, c._start / F30, c._end / F30]);
  });
  read(seq._vt, "V");
  read(seq._at, "A");
  return out;
}

function standardLayoutF() {
  /* content stays at lecture = 2s..12s = 60..360 frames (300f).
     V4: intro [60,90], outro [360,390].
     V3: cardStart [S,S+15]=[60,75] -> gap1 45f -> overlay [120, 360-20-45=295] (175f)
         -> gap2 45f -> cardEnd [340, 360+30=390] (50f; lead 20f + whole outro 30f).
     Total = 390f. */
  return {
    V1: [["lecture.mp4", 60, 360]],
    V2: [["broll.mp4", 60, 120]],
    V3: [["FM_CARD_START", 60, 75], ["FM_OVERLAY", 120, 295], ["FM_CARD_END", 340, 390]],
    V4: [["FM_INTRO", 60, 90], ["FM_OUTRO", 360, 390]],
    A1: [["lecture_audio.wav", 60, 360]],
    A2: [],
  };
}

function findProjectItem(env, p) {
  let found = null;
  const want = path.resolve(p).toLowerCase();
  const walk = (node) => {
    for (const c of (node._children || [])) {
      if (c.mediaPath && path.resolve(c.mediaPath).toLowerCase() === want) { found = c; }
      if (c._children) { walk(c); }
    }
  };
  walk(env.project.rootItem);
  return found;
}
function countProjectItems(env, p) {
  let n = 0;
  const want = path.resolve(p).toLowerCase();
  const walk = (node) => {
    for (const c of (node._children || [])) {
      if (c.mediaPath && path.resolve(c.mediaPath).toLowerCase() === want) { n++; }
      if (c._children) { walk(c); }
    }
  };
  walk(env.project.rootItem);
  return n;
}
function binSequenceNames(bin) {
  return (bin._children || []).filter((c) => c.isSequence()).map((c) => c.name);
}
function findBinByName(env, name) {
  const walk = (node) => {
    for (const c of (node._children || [])) {
      if (c.type === "BIN" && c.name === name) { return c; }
      if (c.type === "BIN") { const hit = walk(c); if (hit) { return hit; } }
    }
    return null;
  };
  return walk(env.project.rootItem);
}
function warningCodes(resp) { return (resp.data.warnings || []).map((w) => w.code); }
function isAscii(s) { return /^[\x00-\x7F]*$/.test(s); }

/* ================================================================== *
 * 3. FUNCTIONAL TESTS                                                 *
 * ================================================================== */

console.log("\n[2] ping / listSequences");

test("ping returns app/project info and capability flags", () => {
  const env = makeFixture();
  const r = callHost(env, "ping");
  eq(r.ret, "OK");
  eq(r.resp.ok, true, "ok");
  eq(r.resp.action, "ping");
  eq(r.resp.data.appVersion, "22.2.0");
  eq(r.resp.data.projectPath, "C:/fake/fajr-test.prproj");
  eq(r.resp.data.projectName, "fajr-test.prproj");
  eq(r.resp.data.hasSequenceClone, true, "hasSequenceClone");
  eq(r.resp.data.hasTrackMove, true, "hasTrackMove");
  eq(r.resp.data.hasSetOutPoint, true, "hasSetOutPoint");
  eq(r.resp.data.capabilities.hasImportSequences, true);
  eq(r.resp.data.capabilities.hasImportFiles, true);
  eq(r.resp.data.capabilities.hasOverwriteClip, true);
  eq(r.resp.data.capabilities.hasExportDirect, true);
  chk(isAscii(r.raw), "response must be pure ASCII");
});

test("ping without an open project does not fail", () => {
  const env = makeFixture({ noProject: true, noHost: false });
  const r = callHost(env, "ping");
  eq(r.ret, "OK");
  eq(r.resp.ok, true);
  eq(r.resp.data.projectPath, null);
  eq(r.resp.data.projectName, null);
  eq(r.resp.data.appVersion, "25.0.0");
});

test("actions requiring a project return NO_PROJECT", () => {
  const env = makeFixture({ noProject: true });
  for (const action of ["listSequences", "createSequence", "arrangeSequence", "exportSequence", "getSequenceSummary"]) {
    const r = callHost(env, action, { sequenceName: "x", name: "x" });
    eq(r.ret, "OK");
    eq(r.resp.ok, false, action);
    eq(r.resp.error.code, "NO_PROJECT", action);
    chk(typeof r.resp.error.message === "string" && r.resp.error.message.length > 0);
  }
});

test("listSequences reports names, ids, endSeconds, active and arranged flags", () => {
  const env = makeFixture();
  let r = callHost(env, "listSequences");
  eq(r.ret, "OK");
  eq(r.resp.ok, true);
  eq(r.resp.data.activeSequenceName, null);
  eq(r.resp.data.sequences.length, 2);
  const tpl = r.resp.data.sequences.find((s) => s.name === "FAJR_TEMPLATE_30");
  const tgt = r.resp.data.sequences.find((s) => s.name === "درس 1");
  chk(!!tpl && !!tgt, "both sequences listed");
  eq(tgt.id, env.target.sequenceID);
  near(tgt.endSeconds, 12, 1e-9, "endSeconds");
  eq(tgt.isActive, false);
  eq(tgt.arranged, false);
  eq(tgt.hasManagedIntro, false);
  eq(tpl.arranged, false);

  env.project.openSequence(env.target.sequenceID);
  const a = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(a.resp.ok, true, "arrange ok");

  r = callHost(env, "listSequences");
  eq(r.resp.data.activeSequenceName, "درس 1");
  const tgt2 = r.resp.data.sequences.find((s) => s.name === "درس 1");
  eq(tgt2.isActive, true);
  eq(tgt2.arranged, true);
  eq(tgt2.hasManagedIntro, true);
  near(tgt2.endSeconds, 390 / 30, 1e-9, "arranged endSeconds");
  const tpl2 = r.resp.data.sequences.find((s) => s.name === "FAJR_TEMPLATE_30");
  eq(tpl2.arranged, false);
  eq(tpl2.isActive, false);
});

/* ---------------- createSequence ---------------- */

console.log("\n[3] createSequence");

test("createSequence clones the in-project template, renames, moves to bin, keeps template pristine", () => {
  const env = makeFixture({ withTarget: false });
  const payload = { name: "درس جديد 1", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" };
  const r1 = callHost(env, "createSequence", payload);
  eq(r1.ret, "OK");
  eq(r1.resp.ok, true);
  chk(isAscii(r1.raw), "ASCII response");
  eq(r1.resp.data.sequence.name, "درس جديد 1");
  chk(typeof r1.resp.data.sequence.id === "string" && r1.resp.data.sequence.id.length > 0, "sequence id");
  eq(r1.resp.data.existed, false);
  eq(r1.resp.data.method, "clone");
  eq(r1.resp.data.template.imported, false);
  eq(r1.resp.data.template.name, "FAJR_TEMPLATE_30");
  eq(r1.resp.data.bin, "Sequences");

  const seqs = env.project._sequences;
  eq(seqs.length, 2, "template + clone");
  const tpl = seqs.find((s) => s.sequenceID === "tpl-uid-0001");
  chk(!!tpl, "template still present with original id");
  eq(tpl.name, "FAJR_TEMPLATE_30", "template untouched");
  const tplBin = findBinByName(env, "Templates");
  deepEq(binSequenceNames(tplBin), ["FAJR_TEMPLATE_30"], "template remains in templates bin");

  const clipsBin = findBinByName(env, "Sequences");
  chk(!!clipsBin, "clips bin created");
  deepEq(binSequenceNames(clipsBin), ["درس جديد 1"], "clone moved into clips bin");
  eq(env.calls.importSequences.length, 0, "no import when template already in project");
  eq(env.calls.importFiles.length, 0, "no importFiles when template already in project");
  eq(env.project.activeSequence && env.project.activeSequence.name, "درس جديد 1", "clone opened");

  /* idempotent */
  const r2 = callHost(env, "createSequence", payload);
  eq(r2.resp.ok, true);
  eq(r2.resp.data.existed, true);
  eq(r2.resp.data.sequence.id, r1.resp.data.sequence.id);
  eq(env.project._sequences.length, 2, "no duplicate sequence");
  deepEq(binSequenceNames(tplBin), ["FAJR_TEMPLATE_30"], "no duplicate template");

  /* a second, different name creates another sequence from the same template */
  const r3 = callHost(env, "createSequence", { name: "درس جديد 2", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r3.resp.ok, true);
  eq(r3.resp.data.existed, false);
  chk(r3.resp.data.sequence.id !== r1.resp.data.sequence.id, "distinct ids");
  eq(env.project._sequences.length, 3);
  deepEq(binSequenceNames(tplBin), ["FAJR_TEMPLATE_30"], "still one template");
  deepEq(binSequenceNames(clipsBin), ["درس جديد 1", "درس جديد 2"], "two sequences in clips bin");
});

test("createSequence refuses to reuse the template name", () => {
  const env = makeFixture({ withTarget: false });
  const r = callHost(env, "createSequence", { name: "FAJR_TEMPLATE_30", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "NAME_CONFLICT_TEMPLATE");
  eq(env.project._sequences.length, 1, "nothing created");
});

test("createSequence imports the template pack once via importSequences(templatePath, ids)", () => {
  const env = makeFixture({ withTemplate: false, withTarget: false });
  const payload = { name: "New1", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30", templateSequenceIds: ["tpl-uid-0001"] };
  const r = callHost(env, "createSequence", payload);
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  eq(r.resp.data.method, "clone");
  eq(r.resp.data.template.imported, true);
  eq(r.resp.data.template.importMode, "importSequences");
  eq(env.calls.importSequences.length, 1, "importSequences called once");
  deepEq(env.calls.importSequences[0].ids, ["tpl-uid-0001"]);
  eq(env.calls.importSequences[0].path, env.paths.template);
  eq(env.project._sequences.length, 2, "template + new sequence");
  const tplBin = findBinByName(env, "Templates");
  chk(!!tplBin, "templates bin created on import");
  deepEq(binSequenceNames(tplBin), ["FAJR_TEMPLATE_30"], "template placed in templates bin");
  const tpl = env.project._sequences.find((s) => s.name === "FAJR_TEMPLATE_30");
  eq(tpl.sequenceID, "tpl-uid-0001", "template keeps pack id");
  deepEq(binSequenceNames(findBinByName(env, "Sequences")), ["New1"]);

  /* second call for another name: template already imported, no second import */
  const r2 = callHost(env, "createSequence", { name: "New2", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30", templateSequenceIds: ["tpl-uid-0001"] });
  eq(r2.resp.ok, true);
  eq(r2.resp.data.template.imported, false);
  eq(env.calls.importSequences.length, 1, "no repeated template import");
  eq(env.project._sequences.length, 3, "template not duplicated");
  eq(env.project._sequences.filter((s) => s.name === "FAJR_TEMPLATE_30").length, 1, "exactly one template");
  /* repeating the first call is idempotent */
  const r3 = callHost(env, "createSequence", payload);
  eq(r3.resp.data.existed, true);
  eq(r3.resp.data.sequence.id, r.resp.data.sequence.id);
  eq(env.project._sequences.length, 3);
});

test("createSequence reads sibling sequences.json (mapped shape) and imports all templates in one call", () => {
  const env = makeFixture({ withTemplate: false, withTarget: false });
  env.addPackTemplate({ id: "tpl-uid-0002", name: "FAJR_TEMPLATE_25" });
  fs.writeFileSync(path.join(env.dir, "sequences.json"), JSON.stringify({ "FAJR_TEMPLATE_30": "tpl-uid-0001", "FAJR_TEMPLATE_25": "tpl-uid-0002" }), "utf8");
  const r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  eq(r.resp.data.template.imported, true);
  eq(env.calls.importSequences.length, 1, "single import call for the whole pack");
  eq(env.calls.importSequences[0].ids.length, 2, "all template ids requested");
  const names = env.project._sequences.map((s) => s.name);
  chk(names.includes("FAJR_TEMPLATE_30") && names.includes("FAJR_TEMPLATE_25"), "both templates imported: " + names.join(","));
  chk(names.includes("S"), "clone created");
  deepEq(binSequenceNames(findBinByName(env, "Templates")).sort(), ["FAJR_TEMPLATE_25", "FAJR_TEMPLATE_30"], "both templates in templates bin");
});

test("createSequence reads sibling sequences.json ({sequences:[{name,id}]} and uid-only shapes)", () => {
  let env = makeFixture({ withTemplate: false, withTarget: false });
  fs.writeFileSync(path.join(env.dir, "sequences.json"), JSON.stringify({ sequences: [{ name: "FAJR_TEMPLATE_30", id: "tpl-uid-0001" }] }), "utf8");
  let r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  eq(r.resp.data.template.importMode, "importSequences");
  eq(r.resp.data.template.imported, true);

  env = makeFixture({ withTemplate: false, withTarget: false });
  fs.writeFileSync(path.join(env.dir, "sequences.json"), JSON.stringify({ "FAJR_TEMPLATE_30": "tpl-uid-0001" }), "utf8");
  r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  eq(r.resp.data.template.importMode, "importSequences");

  env = makeFixture({ withTemplate: false, withTarget: false });
  fs.writeFileSync(path.join(env.dir, "sequences.json"), JSON.stringify(["tpl-uid-0001"]), "utf8");
  r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  eq(r.resp.data.template.importMode, "importSequences");
});

test("createSequence falls back to importFiles when no ids are known", () => {
  const env = makeFixture({ withTemplate: false, withTarget: false, cfg: { importFilesImportsTemplate: true } });
  const r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  eq(r.resp.data.template.imported, true);
  eq(r.resp.data.template.importMode, "importFiles");
  eq(r.resp.data.method, "clone");
  eq(env.calls.importSequences.length, 0, "importSequences skipped without ids");
  eq(env.calls.importFiles.length, 1, "importFiles tried once");
  eq(env.calls.importFiles[0].paths[0], env.paths.template);
  eq(env.calls.importFiles[0].targetBinName, "Templates");
  deepEq(binSequenceNames(findBinByName(env, "Templates")), ["FAJR_TEMPLATE_30"]);
});

test("createSequence returns TEMPLATE_IMPORT_FAILED with attempts when nothing is imported", () => {
  const env = makeFixture({ withTemplate: false, withTarget: false, cfg: { importSequencesUnsupported: true } });
  const r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30", templateSequenceIds: ["tpl-uid-0001"] });
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "TEMPLATE_IMPORT_FAILED");
  eq(r.resp.error.details.attempts.length, 2, "importSequences + importFiles attempted");
  eq(r.resp.error.details.attempts[0].mode, "importSequences");
  eq(r.resp.error.details.attempts[1].mode, "importFiles");
  eq(env.project._sequences.length, 0);
});

test("createSequence reports TEMPLATE_NOT_FOUND for a missing template pack or unknown template name", () => {
  let env = makeFixture({ withTemplate: false, withTarget: false });
  let r = callHost(env, "createSequence", { name: "S", templatePath: path.join(env.dir, "nope.prproj"), templateName: "FAJR_TEMPLATE_30" });
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "TEMPLATE_NOT_FOUND");

  env = makeFixture({ withTarget: false });
  r = callHost(env, "createSequence", { name: "S", templateName: "NO_SUCH_TEMPLATE" });
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "TEMPLATE_NOT_FOUND");

  env = makeFixture({ withTarget: false });
  r = callHost(env, "createSequence", { name: "S" });
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "TEMPLATE_NOT_FOUND");
});

test("createSequence falls back to importSequences when clone is unavailable or fails", () => {
  for (const cfg of [{ cloneResult: false }, { cloneThrows: true }]) {
    const env = makeFixture({ withTarget: false, cfg });
    const r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
    eq(r.resp.ok, true, JSON.stringify(r.resp));
    eq(r.resp.data.method, "importSequences", "fallback method");
    eq(r.resp.data.sequence.name, "S");
    eq(env.calls.importSequences.length, 1, "fallback imported the template sequence by id");
    deepEq(env.calls.importSequences[0].ids, ["tpl-uid-0001"]);
    eq(env.project._sequences.filter((s) => s.name === "FAJR_TEMPLATE_30").length, 1, "template still exists once");
    eq(env.project._sequences.filter((s) => s.name === "S").length, 1, "one sequence named S");
    deepEq(binSequenceNames(findBinByName(env, "Sequences")), ["S"]);
  }
});

test("createSequence returns UNSUPPORTED_CREATE when neither clone nor import works", () => {
  const env = makeFixture({ withTarget: false, cfg: { cloneResult: false, importSequencesUnsupported: true } });
  const r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r.ret, "OK");
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "UNSUPPORTED_CREATE");
  eq(r.resp.error.details.cloneTried, true);
  eq(r.resp.error.details.importTried, true);
  eq(r.resp.error.details.templateName, "FAJR_TEMPLATE_30");
  eq(env.project._sequences.length, 1, "only the template");
});

test("createSequence cleans up and reports RENAME_FAILED when the clone cannot be renamed", () => {
  const env = makeFixture({ withTarget: false, cfg: { renameBlocked: true } });
  const r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "RENAME_FAILED");
  eq(r.resp.error.details.cleanedUp, true);
  eq(env.project._sequences.length, 1, "failed clone removed");
});

test("createSequence warns but still returns the sequence when bin move fails", () => {
  const env = makeFixture({ withTarget: false, cfg: { moveBinResult: 1 } });
  const r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  eq(r.resp.data.sequence.name, "S");
  chk(warningCodes(r.resp).includes("BIN_MOVE_FAILED"), "BIN_MOVE_FAILED warning expected");
});

test("createSequence validates payload.name", () => {
  const env = makeFixture({ withTarget: false });
  for (const payload of [{}, { name: "" }, { name: "   " }, { name: 5 }]) {
    const r = callHost(env, "createSequence", payload);
    eq(r.resp.ok, false);
    eq(r.resp.error.code, "INVALID_PAYLOAD");
  }
});

/* ---------------- arrangeSequence ---------------- */

console.log("\n[4] arrangeSequence");

test("arrangeSequence overlays the title blocks on the content and adds six Cross Dissolves", () => {
  const env = makeFixture();
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.ret, "OK");
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  chk(isAscii(r.raw), "ASCII response");
  deepEq(layoutF(env.target), standardLayoutF(), "layout (content NOT shifted)");
  deepEq(r.resp.data.warnings, [], "no warnings");

  const s = r.resp.data.summary;
  eq(s.sequenceName, "درس 1");
  eq(s.subject, "درس تجريبي");
  near(s.prefixSeconds, 2.0, 1e-12, "prefixSeconds = frontCard + gap1 before the overlay");
  near(s.contentStartSeconds, 2.0, 1e-12, "contentStartSeconds (kept)");
  near(s.contentEndSeconds, 12.0, 1e-12, "contentEndSeconds (kept)");
  near(s.totalSeconds, 390 / 30, 1e-12, "totalSeconds = content end + outro block");
  near(s.frontCardStart, 2.0, 1e-12, "frontCardStart = content start (card sits under the intro)");
  near(s.endCardStart, 340 / 30, 1e-12, "endCardStart = content end - endCard lead");
  near(s.outroStart, 12.0, 1e-12, "outroStart = content end");
  near(s.introStart, 2.0, 1e-12, "introStart = content start");
  near(s.overlayStartSeconds, 120 / 30, 1e-12, "overlayStart = S + frontCard + gap1");
  eq(s.contentClipCount, 1);
  eq(s.removedManaged, 0);
  eq(s.movedClips, 0, "content is never moved");
  eq(s.prefixTicks, F(60), "prefix = 15f cardStart + 45f gap1");
  eq(s.contentSpanTicks, F(300));
  eq(s.totalTicks, F(390));
  eq(s.overlayTicks, F(175), "overlay spans S+60 .. E-65");
  eq(s.frontCardTicks, F(15));
  eq(s.frontGapTicks, F(45));
  eq(s.endGapTicks, F(45));
  eq(s.endCardLeadTicks, F(20));
  eq(s.endCardTicks, F(50), "end card = 20f lead + 30f outro block");
  eq(s.minimumContentFrames, 185, "15+45+45+20 overhead + 2*30 transition frames");
  eq(s.transitionFrames, 30, "default transition = 1 s at 30 fps");
  eq(s.introClamped, false);
  eq(s.outroClamped, false);
  eq(s.layoutMode, "overlay-content");

  /* exactly six one-sided Cross Dissolve transitions, all 1 s (30 frames), applied through the QE DOM:
     FM_INTRO tail (V4), FM_CARD_START tail (V3), FM_OVERLAY head+tail (V3),
     FM_CARD_END head (V3), FM_OUTRO head (V4). Nothing else. */
  eq(env.transitions.length, 6, "6 transitions added");
  const byLabel = {};
  for (const t of env.transitions) { byLabel[[t.trackIndex, t.clipName, t.atEnd ? "end" : "start"].join("|")] = t; }
  const expectTrans = [
    [3, "FM_INTRO", true],
    [2, "FM_CARD_START", true],
    [2, "FM_OVERLAY", false], [2, "FM_OVERLAY", true],
    [2, "FM_CARD_END", false],
    [3, "FM_OUTRO", false],
  ];
  for (const [ti, tag, atEnd] of expectTrans) {
    const t = byLabel[[ti, tag, atEnd ? "end" : "start"].join("|")];
    chk(!!t, "transition at " + tag + " " + (atEnd ? "tail" : "head"));
    eq(t.rawArg, !atEnd, "QE second argument inverted (true = clip head, false = clip tail)");
    eq(t.sequence, "درس 1");
    eq(t.frames, 30);
    eq(t.transitionName, "Cross Dissolve");
    deepEq(t.args, ["30", "0", 0.5, true, true], "QE addTransition arguments");
  }
  eq(s.transitions.length, 6);
  chk(s.transitions.every((x) => x.applied === true), "all transitions reported applied");

  /* source in/out points prepared on the project items */
  eq(findProjectItem(env, env.paths.intro)._srcOut, F(30), "intro trimmed to requested frames");
  eq(findProjectItem(env, env.paths.intro)._srcIn, 0);
  eq(findProjectItem(env, env.paths.outro)._srcOut, null, "outro natural == requested -> cleared");
  eq(findProjectItem(env, env.paths.cardStart)._srcOut, F(15), "card start still out point");
  eq(findProjectItem(env, env.paths.cardEnd)._srcOut, F(50), "card end still out point = lead 20f + outro 30f");
  eq(findProjectItem(env, env.paths.overlay)._srcOut, F(175), "overlay out point");
  eq(findProjectItem(env, env.paths.cardStart)._srcIn, 0);

  /* assets imported into the assets bin */
  const assetsBin = findBinByName(env, "Assets");
  chk(!!assetsBin, "assets bin created");
  const importedInAssets = assetsBin._children.filter((c) => c.type === "CLIP").length;
  eq(importedInAssets, 5, "5 assets imported into assets bin");

  /* clips are linked on the content track: audio stays in sync, nothing shifted */
  const v1 = env.target._vt[0]._clips[0];
  const a1 = env.target._at[0]._clips[0];
  eq(v1._start, a1._start, "audio stays in sync with content");
  eq(v1._start, F(60), "content untouched at its original start");
});

test("arrangeSequence includes the outro head handle in the placed block and leaves the intro tail handle out", () => {
  const env = makeFixture();
  env.mediaDurations[env.paths.intro] = 75 * F30; // 30 requested + 45 unused tail handle frames
  env.mediaDurations[env.paths.outro] = 60 * F30; // 15 head handle + 30 real + 15 extra tail available
  const timing = Object.assign(TIMING(), { introSourceInFrames: 0, outroSourceInFrames: 15 });
  const r = callHost(env, "arrangeSequence", arrangePayload(env, { timing }));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  const expected = standardLayoutF();
  expected.V3[2] = ["FM_CARD_END", 340, 405]; // lead 20 + outro block (30 real + 15 head handle) = 65f
  expected.V4[1] = ["FM_OUTRO", 360, 405];    // the WHOLE outro block starts at the content end
  deepEq(layoutF(env.target), expected, "outro block includes its head handle; end card stretches under it");
  eq(findProjectItem(env, env.paths.intro)._srcIn, 0, "intro usable range starts at 0");
  eq(findProjectItem(env, env.paths.intro)._srcOut, F(30), "intro out point = requested, leaving a 45f tail handle unused");
  eq(findProjectItem(env, env.paths.outro)._srcIn, 0, "outro is NOT trimmed from the head: handle stays inside the clip");
  eq(findProjectItem(env, env.paths.outro)._srcOut, F(45), "outro out point = real requested + head handle");
  eq(findProjectItem(env, env.paths.cardEnd)._srcOut, F(65), "end card = lead 20 + outro block 45");
  eq(r.resp.data.summary.totalTicks, F(405));
  eq(r.resp.data.summary.endCardTicks, F(65));
  chk(env.transitions.every((t) => t.frames === 30), "transitions remain 30 frames");
  /* idempotent with handle offsets */
  const r2 = callHost(env, "arrangeSequence", arrangePayload(env, { timing }));
  eq(r2.resp.ok, true, JSON.stringify(r2.resp));
  deepEq(layoutF(env.target), expected, "idempotent with handles");
  eq(findProjectItem(env, env.paths.outro)._srcIn, 0);
  eq(findProjectItem(env, env.paths.outro)._srcOut, F(45));
});

test("arrangeSequence fails with SET_INPOINT_FAILED before mutating when an intro pre-roll in point is refused", () => {
  for (const cfg of [{ inPointNoop: true }, { inPointThrows: true }]) {
    const env = makeFixture({ cfg });
    env.mediaDurations[env.paths.intro] = 75 * F30;
    const before = layoutF(env.target);
    const timing = Object.assign(TIMING(), { introSourceInFrames: 15 });
    const r = callHost(env, "arrangeSequence", arrangePayload(env, { timing }));
    eq(r.resp.ok, false);
    eq(r.resp.error.code, "SET_INPOINT_FAILED", JSON.stringify(r.resp.error));
    eq(r.resp.error.details.asset, "intro");
    eq(r.resp.error.details.requestedTicks, F(15));
    deepEq(layoutF(env.target), before, "sequence untouched");
  }
});

test("arrangeSequence is idempotent (second and third call yield the same layout and transitions)", () => {
  const env = makeFixture();
  const r1 = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r1.resp.ok, true, JSON.stringify(r1.resp));
  const layout1 = layoutF(env.target);
  const importsAfterFirst = env.calls.importFiles.length;
  eq(importsAfterFirst, 5, "first arrange imports the 5 assets once each");
  eq(env.transitions.length, 6);

  /* second call with forward-slash asset paths: assets must be reused by normalized path */
  const r2 = callHost(env, "arrangeSequence", arrangePayload(env, { flipAssets: true }));
  eq(r2.resp.ok, true, JSON.stringify(r2.resp));
  deepEq(layoutF(env.target), layout1, "layout unchanged on re-arrange");
  eq(r2.resp.data.summary.removedManaged, 5, "5 managed clips removed");
  eq(r2.resp.data.summary.movedClips, 0, "nothing moved");
  eq(r2.resp.data.summary.prefixSeconds, r1.resp.data.summary.prefixSeconds);
  near(r2.resp.data.summary.totalSeconds, 390 / 30, 1e-12);
  eq(r2.resp.data.summary.contentClipCount, 1);
  eq(env.transitions.length, 12, "6 transitions re-added on re-arrange");
  for (const k of ["intro", "outro", "overlay", "cardStart", "cardEnd"]) {
    eq(countProjectItems(env, env.paths[k]), 1, "asset imported once: " + k);
  }
  eq(env.calls.importFiles.length, importsAfterFirst, "no new importFiles calls once assets exist");

  const r3 = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r3.resp.ok, true, JSON.stringify(r3.resp));
  deepEq(layoutF(env.target), layout1, "layout unchanged on third arrange");
  eq(r3.resp.data.summary.movedClips, 0);
  eq(r3.resp.data.summary.removedManaged, 5);
  eq(env.calls.importFiles.length, importsAfterFirst, "still no new importFiles calls");
  eq(env.transitions.length, 18);
  deepEq(r3.resp.data.warnings, [], "no warnings");
});

test("arrangeSequence never moves content, so move() semantics/availability do not matter", () => {
  for (const cfg of [{ moveMode: "delta" }, { moveMode: "none" }, { moveThrows: true }, {}]) {
    const env = makeFixture({ cfg });
    const target = env.target;
    if (Object.keys(cfg).length === 0) {
      for (const t of target._vt.concat(target._at)) { for (const c of t._clips) { c.move = undefined; } }
    }
    const orig = target._vt[0]._clips[0];
    const before = [orig._start, orig._end, layoutF(target).V2[0]];
    const r = callHost(env, "arrangeSequence", arrangePayload(env));
    eq(r.resp.ok, true, JSON.stringify(r.resp));
    deepEq(layoutF(target), standardLayoutF(), "standard layout regardless of move()");
    eq(r.resp.data.summary.movedClips, 0);
    deepEq([orig._start, orig._end, before[2]], [F(60), F(360), ["broll.mp4", 60, 120]], "user clips untouched");
  }
});

test("arrangeSequence handles linked clips without moving them", () => {
  const env = makeFixture({ cfg: { linkedMoves: true, moveMode: "delta" } });
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "layout with linked pairs");
  eq(r.resp.data.summary.movedClips, 0);
  const r2 = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r2.resp.ok, true, JSON.stringify(r2.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "idempotent with linked pairs");
});

test("arrangeSequence re-fits title blocks after the user adds another content clip", () => {
  const env = makeFixture();
  eq(callHost(env, "arrangeSequence", arrangePayload(env)).resp.ok, true);
  /* user appends a second content clip on V1 after the outro: 400f..430f (13.33s..14.33s) */
  const item = new env.Item({ name: "extra.mp4", mediaPath: "C:/media/extra.mp4", naturalTicks: 3600 * F30 });
  env.target._vt[0].addClip(new env.TrackItem({ item, name: "extra.mp4", startTicks: F(400), endTicks: F(430) }));

  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  const expected = {
    V1: [["lecture.mp4", 60, 360], ["extra.mp4", 400, 430]],
    V2: [["broll.mp4", 60, 120]],
    V3: [["FM_CARD_START", 60, 75], ["FM_OVERLAY", 120, 365], ["FM_CARD_END", 410, 460]],
    V4: [["FM_INTRO", 60, 90], ["FM_OUTRO", 430, 460]],
    A1: [["lecture_audio.wav", 60, 360]],
    A2: [],
  };
  deepEq(layoutF(env.target), expected, "re-fitted layout over the real content bounds");
  const s = r.resp.data.summary;
  eq(s.contentClipCount, 2);
  eq(s.removedManaged, 5);
  eq(s.movedClips, 0);
  eq(s.contentSpanTicks, F(370), "content span 60f..430f");
  near(s.contentEndSeconds - s.contentStartSeconds, 370 / 30, 1e-12, "new content span seconds");
  near(s.endCardStart, 410 / 30, 1e-12);
  near(s.totalSeconds, 460 / 30, 1e-12);
  eq(s.overlayTicks, F(245));
  eq(env.transitions.length, 12);
});

test("arrangeSequence recovers when the user deleted FM_OVERLAY", () => {
  const env = makeFixture();
  eq(callHost(env, "arrangeSequence", arrangePayload(env)).resp.ok, true);
  env.target._vt[2]._clips.pop(); /* user deletes the overlay */
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "layout restored");
  eq(r.resp.data.summary.removedManaged, 4);
  eq(r.resp.data.summary.movedClips, 0);
});

test("arrangeSequence recovers when FM_INTRO is missing", () => {
  const env = makeFixture();
  eq(callHost(env, "arrangeSequence", arrangePayload(env)).resp.ok, true);
  env.target._vt[3]._clips.shift(); /* user deletes FM_INTRO */
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "layout restored");
  eq(r.resp.data.summary.removedManaged, 4);
  eq(r.resp.data.summary.oldPrefixTicks, 0, "title track (V4) no longer carries FM_CARD_START, so the legacy prefix is 0");
  eq(r.resp.data.summary.deltaTicks, 0, "no shift delta any more");
});

test("arrangeSequence keeps inner gaps and never touches other tracks or audio", () => {
  const env = makeFixture({ target: { name: "gaps", clips: [{ name: "a", start: 3, end: 6 }, { name: "b", start: 8, end: 11 }], v2: [{ name: "broll.mp4", start: 4, end: 5 }] } });
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  /* S = 3s = 90f, E = 11s = 330f.
     V3: cardStart [90,105] -> gap1 [105,150] -> overlay [150,265] -> gap2 [265,310] -> cardEnd [310,360]
     V4: intro [90,120], outro [330,360]. */
  const expected = {
    V1: [["a.mp4", 90, 180], ["b.mp4", 240, 330]],
    V2: [["broll.mp4", 120, 150]],
    V3: [["FM_CARD_START", 90, 105], ["FM_OVERLAY", 150, 265], ["FM_CARD_END", 310, 360]],
    V4: [["FM_INTRO", 90, 120], ["FM_OUTRO", 330, 360]],
    A1: [["a_audio.wav", 90, 180], ["b_audio.wav", 240, 330]],
    A2: [],
  };
  deepEq(layoutF(env.target), expected, "gaps preserved and content untouched");
  eq(r.resp.data.summary.contentClipCount, 2);
  eq(r.resp.data.summary.movedClips, 0);
  near(r.resp.data.summary.totalSeconds, 360 / 30, 1e-12);
  /* second arrange keeps the inner gap */
  const r2 = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r2.resp.ok, true, JSON.stringify(r2.resp));
  deepEq(layoutF(env.target), expected, "gaps preserved on re-arrange");
});

test("arrangeSequence refuses to clobber non-managed clips on the title/overlay track (TRACK_OCCUPIED)", () => {
  const env = makeFixture();
  eq(callHost(env, "arrangeSequence", arrangePayload(env)).resp.ok, true);
  /* user adds a titled text clip on V4 after the outro */
  const item = new env.Item({ name: "my-title.png", mediaPath: "C:/media/my-title.png", naturalTicks: 3600 * F30 });
  env.target._vt[3].addClip(new env.TrackItem({ item, name: "my-title.png", startTicks: F(500), endTicks: F(520) }));
  const before = layoutF(env.target);

  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.ret, "OK");
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "TRACK_OCCUPIED");
  chk(r.resp.error.details.clips.some((c) => c.name === "my-title.png" && c.track === "V4"), "details list the offending clip");
  deepEq(layoutF(env.target), before, "sequence untouched on TRACK_OCCUPIED");

  /* a non-managed clip on the overlay track (V3) is refused as well */
  env.target._vt[3]._clips.pop();
  env.target._vt[2].addClip(new env.TrackItem({ item, name: "user-overlay.png", startTicks: F(100), endTicks: F(110) }));
  const r2 = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r2.resp.ok, false);
  eq(r2.resp.error.code, "TRACK_OCCUPIED");
});

test("arrangeSequence returns EMPTY_CONTENT when the content track has no clips", () => {
  const env = makeFixture({ target: { name: "empty", clips: [], v2: [{ name: "broll.mp4", start: 0, end: 2 }] } });
  const before = layoutF(env.target);
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "EMPTY_CONTENT");
  eq(r.resp.error.details.contentTrack, 0);
  deepEq(layoutF(env.target), before, "sequence untouched");
});

test("arrangeSequence validates track indices and rejects overlapping managed tracks", () => {
  const env = makeFixture();
  let r = callHost(env, "arrangeSequence", arrangePayload(env, { contentTrack: 3, titleTrack: 3 }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "INVALID_TRACKS");
  r = callHost(env, "arrangeSequence", arrangePayload(env, { titleTrack: 7 }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "INVALID_TRACKS");
  r = callHost(env, "arrangeSequence", arrangePayload(env, { overlayTrack: -1 }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "INVALID_TRACKS");
  r = callHost(env, "arrangeSequence", arrangePayload(env, { contentTrack: 1.5 }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "INVALID_TRACKS");
  deepEq(layoutF(env.target), layoutF(makeFixture().target), "untouched");

  /* V2 (index 1) holds user b-roll; using it as overlay track must be refused */
  r = callHost(env, "arrangeSequence", arrangePayload(env, { overlayTrack: 1 }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "TRACK_OCCUPIED");

  /* custom content track: move the content to V2 (index 1) and use V1 as overlay track */
  const env2 = makeFixture({ target: { name: "shifted", clips: [{ name: "lecture", start: 2, end: 12 }] } });
  const movedV = env2.target._vt[0]._clips.slice();
  env2.target._vt[0]._clips = [];
  for (const c of movedV) { env2.target._vt[1].addClip(c); }
  const movedA = env2.target._at[0]._clips.slice();
  env2.target._at[0]._clips = [];
  for (const c of movedA) { env2.target._at[1].addClip(c); }
  r = callHost(env2, "arrangeSequence", arrangePayload(env2, { contentTrack: 1, overlayTrack: 0 }));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  eq(r.resp.data.summary.contentClipCount, 1);
  const l = layoutF(env2.target);
  eq(l.V2[0][0], "lecture.mp4");
  eq(l.V2[0][1], 60, "content on custom track is not moved");
  deepEq(l.V1, standardLayoutF().V3, "cardStart + overlay + cardEnd strip on the custom overlay track");
  deepEq(l.V4, standardLayoutF().V4, "title track (intro + outro only) unchanged");
});

test("arrangeSequence errors on unknown sequence and invalid payload", () => {
  const env = makeFixture();
  let r = callHost(env, "arrangeSequence", arrangePayload(env, { sequenceName: "missing" }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "SEQUENCE_NOT_FOUND");
  r = callHost(env, "arrangeSequence", {});
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "INVALID_PAYLOAD");
  r = callHost(env, "arrangeSequence", arrangePayload(env, { timing: { introFrames: -5, frontCardFrames: 0, endCardFrames: 0, outroFrames: 0 } }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "INVALID_TIMING");
  r = callHost(env, "arrangeSequence", arrangePayload(env, { timing: { introFrames: "abc", frontCardFrames: 0, endCardFrames: 0, outroFrames: 0 } }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "INVALID_TIMING");
  r = callHost(env, "arrangeSequence", arrangePayload(env, { timing: Object.assign(TIMING(), { transitionFrames: -1 }) }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "INVALID_TIMING");
  r = callHost(env, "arrangeSequence", arrangePayload(env, { assets: { introPath: env.paths.intro } }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "INVALID_PAYLOAD");
});

test("arrangeSequence reports ASSET_MISSING and leaves the sequence untouched", () => {
  const env = makeFixture();
  const before = layoutF(env.target);
  const r = callHost(env, "arrangeSequence", arrangePayload(env, { assets: Object.assign(assetsPayload(env), { introPath: path.join(env.dir, "nope.mp4") }) }));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "ASSET_MISSING");
  eq(r.resp.error.details.asset, "intro");
  deepEq(layoutF(env.target), before, "untouched");
});

test("arrangeSequence waits for an asynchronous importFiles (item appears a few polls later)", () => {
  const env = makeFixture({ cfg: { importFilesDelayedPolls: 3 } });
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "standard layout despite delayed items");
  eq(env.pendingImports.length, 0, "all delayed asset items became visible");
  const assetsBin = findBinByName(env, "Assets");
  eq(assetsBin._children.filter((c) => c.type === "CLIP").length, 5, "5 assets imported into assets bin");
  for (const k of ["intro", "outro", "overlay", "cardStart", "cardEnd"]) {
    eq(countProjectItems(env, env.paths[k]), 1, "asset imported exactly once: " + k);
  }
});

test("arrangeSequence falls back to importing in the project root when the assets bin import fails", () => {
  const env = makeFixture({ cfg: { importFilesFailsInBin: true } });
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "standard layout after root fallback");
  eq(env.calls.importFiles.length, 10, "2 attempts per asset (bin failed, root succeeded)");
  eq(env.calls.importFiles[0].targetBinName, "Assets");
  eq(env.calls.importFiles[1].targetBinName, "Root Bin");
  const assetsBin = findBinByName(env, "Assets");
  eq(assetsBin._children.filter((c) => c.type === "CLIP").length, 5, "root-imported assets moved into the assets bin");
  for (const k of ["intro", "outro", "overlay", "cardStart", "cardEnd"]) {
    eq(countProjectItems(env, env.paths[k]), 1, "no duplicate asset: " + k);
  }
});

test("arrangeSequence reports why import failed (import-failed / imported-item-not-found / import-exception)", () => {
  let env = makeFixture({ cfg: { importFilesFails: true } });
  let before = layoutF(env.target);
  let r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "ASSET_IMPORT_FAILED");
  eq(r.resp.error.details.asset, "intro");
  eq(r.resp.error.details.reason, "import-failed");
  eq(r.resp.error.details.attempts.length, 3, "bin, root and forward-slash fallback attempted");
  eq(r.resp.error.details.attempts[0].mode, "bin");
  eq(r.resp.error.details.attempts[1].mode, "root");
  eq(r.resp.error.details.attempts[0].returned, "false");
  chk(String(r.resp.error.message).indexOf("import-failed") >= 0, "message names the reason");
  deepEq(layoutF(env.target), before, "sequence untouched on failure");

  env = makeFixture({ cfg: { importFilesLies: true } });
  r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "ASSET_IMPORT_FAILED");
  eq(r.resp.error.details.reason, "imported-item-not-found");
  eq(r.resp.error.details.attempts.length, 3);
  eq(r.resp.error.details.attempts[0].returned, "true");

  env = makeFixture({ cfg: { importFilesThrows: true } });
  r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "ASSET_IMPORT_FAILED");
  eq(r.resp.error.details.reason, "import-exception");
  chk(String(r.resp.error.details.message).indexOf("simulated importFiles exception") >= 0, "exception message kept");
});

test("arrangeSequence clamps a too-long intro to the media length and warns INTRO_CLAMPED", () => {
  const env = makeFixture();
  const timing = Object.assign(TIMING(), { introFrames: 60 });
  const r = callHost(env, "arrangeSequence", arrangePayload(env, { timing }));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  chk(warningCodes(r.resp).includes("INTRO_CLAMPED"), "INTRO_CLAMPED warning");
  const l = layoutF(env.target);
  deepEq(l.V4, [["FM_INTRO", 60, 105], ["FM_OUTRO", 360, 390]], "clamped intro over content start; outro alone on V4");
  deepEq(l.V3, [["FM_CARD_START", 60, 75], ["FM_OVERLAY", 120, 295], ["FM_CARD_END", 340, 390]], "card strip unaffected by the shorter intro");
  deepEq(l.V1, [["lecture.mp4", 60, 360]], "content untouched");
  deepEq(l.A1, [["lecture_audio.wav", 60, 360]]);
  deepEq(l.V2, [["broll.mp4", 60, 120]]);
  const s = r.resp.data.summary;
  near(s.prefixSeconds, 2.0, 1e-12);
  near(s.frontCardStart, 2.0, 1e-12);
  near(s.totalSeconds, 390 / 30, 1e-12);
  eq(s.introClamped, true);
  eq(s.outroClamped, false);
  eq(s.movedClips, 0);
  eq(findProjectItem(env, env.paths.intro)._srcOut, null, "intro no longer trimmed (full 45f used)");
  /* idempotent with clamping too */
  const r2 = callHost(env, "arrangeSequence", arrangePayload(env, { timing }));
  eq(r2.resp.ok, true, JSON.stringify(r2.resp));
  deepEq(layoutF(env.target), l, "clamped layout idempotent");
});

test("arrangeSequence clamps a too-long outro to the media length and warns OUTRO_CLAMPED", () => {
  const env = makeFixture();
  const timing = Object.assign(TIMING(), { outroFrames: 45 });
  const r = callHost(env, "arrangeSequence", arrangePayload(env, { timing }));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  chk(warningCodes(r.resp).includes("OUTRO_CLAMPED"), "OUTRO_CLAMPED warning");
  deepEq(layoutF(env.target), standardLayoutF(), "outro clamped to its 30 frames; end card follows the effective outro");
  const s = r.resp.data.summary;
  eq(s.outroClamped, true);
  eq(s.outroTicks, F(30));
  near(s.totalSeconds, 390 / 30, 1e-12);
  const w = r.resp.data.warnings.find((x) => x.code === "OUTRO_CLAMPED");
  near(w.details.naturalSeconds, 1.0, 1e-9);
  near(w.details.requestedSeconds, 1.5, 1e-9);
});

test("arrangeSequence places nothing for zero-frame blocks; overlay spans the whole content", () => {
  /* default content 60..360 (300f); all blocks and gaps zero -> total 360f, overlay 60..360, only 2 transitions */
  const env = makeFixture();
  const timing = { introFrames: 0, frontCardFrames: 0, frontGapFrames: 0, endGapFrames: 0, endCardFrames: 0, outroFrames: 0, introSourceInFrames: 0, outroSourceInFrames: 0, fps: 30 };
  const r = callHost(env, "arrangeSequence", arrangePayload(env, { timing }));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  const l = layoutF(env.target);
  deepEq(l.V4, [], "no title clips");
  deepEq(l.V3, [["FM_OVERLAY", 60, 360]], "overlay spans the full content");
  deepEq(l.V1, [["lecture.mp4", 60, 360]], "content untouched");
  deepEq(r.resp.data.warnings, [], "no warnings");
  eq(r.resp.data.summary.prefixTicks, 0);
  eq(r.resp.data.summary.totalTicks, F(360));
  eq(r.resp.data.summary.overlayTicks, F(300));
  eq(r.resp.data.summary.transitions.length, 2, "only overlay head/tail transitions");
  eq(env.transitions.length, 2);
  /* re-arrange stays idempotent without any intro prefix */
  const r2 = callHost(env, "arrangeSequence", arrangePayload(env, { timing }));
  eq(r2.resp.ok, true, JSON.stringify(r2.resp));
  deepEq(layoutF(env.target), l, "idempotent with all blocks zero");
  eq(r2.resp.data.summary.removedManaged, 1, "only FM_OVERLAY was managed");
});

test("arrangeSequence stops with a clear CONTENT_TOO_SHORT error before mutating when content is too short", () => {
  /* Fixed overhead = frontCard 15 + gap1 45 + gap2 45 + endCardLead 20 = 125f; overlay needs >= 2*30 = 60f
     -> minimum content = 185 frames. */
  const mk = (endFrame) => makeFixture({ target: { name: "short", clips: [{ name: "c", start: 0, end: endFrame / 30 }] } });

  const env = mk(15); // 15f: far too short
  const before = layoutF(env.target);
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "CONTENT_TOO_SHORT");
  eq(r.resp.error.details.contentFrames, 15);
  eq(r.resp.error.details.minimumContentFrames, 185);
  eq(r.resp.error.details.minimumOverlayFrames, 60);
  eq(r.resp.error.details.transitionFrames, 30);
  eq(r.resp.error.details.fixedOverheadFrames, 125);
  near(r.resp.error.details.minimumContentSeconds, 185 / 30, 1e-12);
  near(r.resp.error.details.contentSeconds, 0.5, 1e-12);
  chk(String(r.resp.error.message).includes("No clips were changed"), "message says nothing was changed");
  deepEq(layoutF(env.target), before, "sequence untouched on CONTENT_TOO_SHORT");
  deepEq(env.calls.importFiles, [], "assets not even imported");
  eq(env.transitions.length, 0);

  /* one frame under the minimum is still refused */
  const envShort = mk(184);
  const rShort = callHost(envShort, "arrangeSequence", arrangePayload(envShort));
  eq(rShort.resp.ok, false);
  eq(rShort.resp.error.code, "CONTENT_TOO_SHORT");

  /* exactly at the minimum (185f) the overlay is exactly 2 transition lengths (60f) and arranging succeeds */
  const envMin = mk(185);
  const rMin = callHost(envMin, "arrangeSequence", arrangePayload(envMin));
  eq(rMin.resp.ok, true, JSON.stringify(rMin.resp));
  const l = layoutF(envMin.target);
  deepEq(l.V3, [["FM_CARD_START", 0, 15], ["FM_OVERLAY", 60, 120], ["FM_CARD_END", 165, 215]], "minimum layout");
  deepEq(l.V4, [["FM_INTRO", 0, 30], ["FM_OUTRO", 185, 215]], "intro/outro at minimum");
  eq(rMin.resp.data.summary.overlayTicks, F(60));
  eq(envMin.transitions.length, 6, "all six transitions still fit (overlay head+tail touch at 60f)");
  /* idempotent at the boundary */
  const rMin2 = callHost(envMin, "arrangeSequence", arrangePayload(envMin));
  eq(rMin2.resp.ok, true, JSON.stringify(rMin2.resp));
  deepEq(layoutF(envMin.target), l, "idempotent at the boundary");
});

test("arrangeSequence adapts to setOutPoint expressed in seconds", () => {
  const env = makeFixture({ cfg: { outPointUnits: "seconds" } });
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "layout with seconds-based setOutPoint");
  eq(findProjectItem(env, env.paths.intro)._srcOut, F(30));
  eq(findProjectItem(env, env.paths.cardStart)._srcOut, F(15));
  eq(findProjectItem(env, env.paths.cardEnd)._srcOut, F(50));
  eq(findProjectItem(env, env.paths.overlay)._srcOut, F(175));
  chk(env.calls.setOutPoint.length >= 12, "helper tried ticks first and then seconds");
});

test("arrangeSequence adapts to setOutPoint that only accepts strings", () => {
  const env = makeFixture({ cfg: { outPointStringOnly: true } });
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "layout with string-only setOutPoint");
  eq(findProjectItem(env, env.paths.cardStart)._srcOut, F(15));
  eq(findProjectItem(env, env.paths.overlay)._srcOut, F(175));
});

test("arrangeSequence adapts to setOutPoint that only accepts numbers", () => {
  const env = makeFixture({ cfg: { outPointNumberOnly: true } });
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "layout with number-only setOutPoint");
});

test("arrangeSequence handles cardStartPath === cardEndPath with the library timing (317/510/45/45/180/256+30) on a long lesson", () => {
  /* Panel convention (controller.js arrangeAssets): cardStartPath and cardEndPath are both row.thumbPath.
     Content: 2s..32s = 60f..960f (900 frames) — above the new 840-frame minimum (780 overhead + 60 overlay). */
  const mkLong = () => makeFixture({ target: { name: "درس طويل", clips: [{ name: "lecture", start: 2, end: 32 }], v2: [{ name: "broll.mp4", start: 2, end: 4 }] } });
  const env = mkLong();
  env.mediaDurations[env.paths.intro] = 317 * F30;  // 317 usable + tail handle is not modelled: natural == requested
  env.mediaDurations[env.paths.outro] = 286 * F30;  // whole file: 30 head handle + 256 real
  env.mediaDurations[env.paths.overlay] = 3600 * F30;
  env.mediaDurations[env.paths.cardStart] = 1200 * F30; // shared still: long enough to be stretched to 510f and 466f
  const timing = { introFrames: 317, frontCardFrames: 510, frontGapFrames: 45, endGapFrames: 45, endCardFrames: 180, outroFrames: 256, introSourceInFrames: 0, outroSourceInFrames: 30, fps: 30 };
  const assets = Object.assign(assetsPayload(env), { cardEndPath: env.paths.cardStart });
  eq(assets.cardStartPath, assets.cardEndPath, "both card slots point at the same file");

  const r = callHost(env, "arrangeSequence", { sequenceName: env.target.name, subject: "تفسير", assets, timing });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(r.resp.data.warnings, [], "no warnings (intro/outro natural == requested; shared still is stretched to 510f and 466f)");

  /* S=60, E=960.
     V3: cardStart [60,570] -> gap1 45 -> overlay [615,735] (120f) -> gap2 45 -> cardEnd [780,1246]
     V4: intro [60,377], outro [960,1246] (whole 286f block).
     Total = 1246f. */
  const expected = {
    V1: [["lecture.mp4", 60, 960]],
    V2: [["broll.mp4", 60, 120]],
    V3: [["FM_CARD_START", 60, 570], ["FM_OVERLAY", 615, 735], ["FM_CARD_END", 780, 1246]],
    V4: [["FM_INTRO", 60, 377], ["FM_OUTRO", 960, 1246]],
    A1: [["lecture_audio.wav", 60, 960]],
    A2: [],
  };
  deepEq(layoutF(env.target), expected, "library timing layout with a shared card still");
  eq(countProjectItems(env, env.paths.cardStart), 1, "the shared card file is imported once");
  eq(countProjectItems(env, env.paths.cardEnd), 0, "the unused card_end.png is never imported");

  const s = r.resp.data.summary;
  near(s.prefixSeconds, 555 / 30, 1e-12, "prefixSeconds = 510 + 45");
  near(s.frontCardStart, 2.0, 1e-12, "frontCardStart = content start");
  near(s.contentStartSeconds, 2.0, 1e-12, "contentStartSeconds");
  near(s.contentEndSeconds, 32.0, 1e-12, "contentEndSeconds");
  near(s.endCardStart, 780 / 30, 1e-12, "endCardStart = content end - 180");
  near(s.outroStart, 32.0, 1e-12, "outroStart = content end");
  near(s.totalSeconds, 1246 / 30, 1e-12, "totalSeconds");
  eq(s.prefixTicks, F(555));
  eq(s.contentSpanTicks, F(900));
  eq(s.totalTicks, F(1246));
  eq(s.overlayTicks, F(120), "overlay spans S+555 .. E-225");
  eq(s.endCardTicks, F(466), "end card = 180 lead + 286 outro block");
  eq(s.minimumContentFrames, 840, "780 overhead + 60 overlay");
  eq(s.contentClipCount, 1);
  eq(s.removedManaged, 0);
  eq(s.movedClips, 0);
  eq(s.introClamped, false);
  eq(s.outroClamped, false);
  eq(env.transitions.length, 6);
  /* the shared item ends up carrying the end-card out point (466f) after the run */
  const shared = findProjectItem(env, env.paths.cardStart);
  eq(shared._srcOut, F(466), "shared still out point = end card frames after arranging");

  /* re-arrange is idempotent: FM_CARD_START must get 510f again, FM_CARD_END 466f */
  const r2 = callHost(env, "arrangeSequence", { sequenceName: env.target.name, subject: "تفسير", assets, timing });
  eq(r2.resp.ok, true, JSON.stringify(r2.resp));
  deepEq(layoutF(env.target), expected, "shared-card layout is idempotent");
  eq(r2.resp.data.summary.removedManaged, 5);
  eq(r2.resp.data.summary.movedClips, 0);
  eq(findProjectItem(env, env.paths.cardStart)._srcOut, F(466));
  eq(countProjectItems(env, env.paths.cardStart), 1, "still only one project item for the shared card");
  eq(env.transitions.length, 12);

  /* the same fixture with distinct card files (both stills stretched to 510f / 466f) gives the same layout */
  const env2 = mkLong();
  env2.mediaDurations[env2.paths.intro] = 317 * F30;
  env2.mediaDurations[env2.paths.outro] = 286 * F30;
  env2.mediaDurations[env2.paths.overlay] = 3600 * F30;
  env2.mediaDurations[env2.paths.cardStart] = 1200 * F30;
  env2.mediaDurations[env2.paths.cardEnd] = 1200 * F30;
  const r3 = callHost(env2, "arrangeSequence", { sequenceName: env2.target.name, subject: "تفسير", assets: assetsPayload(env2), timing });
  eq(r3.resp.ok, true, JSON.stringify(r3.resp));
  deepEq(layoutF(env2.target), expected, "distinct-card layout equals shared-card layout");
});

test("transitionFrames: 0 disables transitions; custom duration is honoured", () => {
  const env = makeFixture();
  const r = callHost(env, "arrangeSequence", arrangePayload(env, { timing: Object.assign(TIMING(), { transitionFrames: 0 }) }));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  eq(env.transitions.length, 0);
  eq(r.resp.data.summary.transitions.length, 0);
  deepEq(r.resp.data.warnings, [], "no warnings");
  deepEq(layoutF(env.target), standardLayoutF());

  const env2 = makeFixture();
  const r2 = callHost(env2, "arrangeSequence", arrangePayload(env2, { timing: Object.assign(TIMING(), { transitionFrames: 12 }) }));
  eq(r2.resp.ok, true, JSON.stringify(r2.resp));
  eq(env2.transitions.length, 6);
  chk(env2.transitions.every((t) => t.frames === 12), "12-frame transitions");
  eq(r2.resp.data.summary.transitionFrames, 12);
});

test("missing QE DOM or Cross Dissolve warns but still arranges; addTransition failures become warnings", () => {
  let env = makeFixture({ cfg: { qeUnavailable: true } });
  let r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "layout ok without QE");
  chk(warningCodes(r.resp).includes("TRANSITIONS_UNAVAILABLE"), "TRANSITIONS_UNAVAILABLE warning");
  eq(r.resp.data.summary.transitions.length, 6);
  chk(r.resp.data.summary.transitions.every((x) => x.applied === false && x.error === "qe-unavailable"), "results explain the skip");
  eq(env.transitions.length, 0);

  env = makeFixture({ cfg: { qeNoTransition: true } });
  r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  chk(warningCodes(r.resp).includes("TRANSITION_UNAVAILABLE"), "TRANSITION_UNAVAILABLE warning");
  eq(r.resp.data.summary.transitions[0].error, "transition-not-found");

  env = makeFixture({ cfg: { transitionThrows: true } });
  r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "layout ok despite transition failure");
  const tf = r.resp.data.warnings.filter((w) => w.code === "TRANSITION_FAILED");
  eq(tf.length, 6, "one warning per transition spot");
  chk(String(tf[0].details.error).includes("simulated addTransition failure"), "error surfaced");
  chk(r.resp.data.summary.transitions.every((x) => x.applied === false), "all reported unapplied");
});

test("arrangeSequence fails cleanly with SET_OUTPOINT_FAILED when a source out point is refused (sequence untouched)", () => {
  /* card still refuses its out point (intro trimming is fine) */
  let env = makeFixture({ cfg: { outPointReject: ["card_start.png"] } });
  let before = layoutF(env.target);
  let r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "SET_OUTPOINT_FAILED", JSON.stringify(r.resp.error));
  eq(r.resp.error.details.asset, "cardStart");
  eq(r.resp.error.details.requestedTicks, F(15));
  deepEq(layoutF(env.target), before, "sequence untouched (no clip removed or moved)");

  /* cardEnd refuses its out point: intro trimming succeeded, sequence still untouched */
  env = makeFixture({ cfg: { outPointReject: ["card_end.png"] } });
  before = layoutF(env.target);
  r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.error.code, "SET_OUTPOINT_FAILED");
  eq(r.resp.error.details.asset, "cardEnd");
  eq(r.resp.error.details.requestedTicks, F(50), "end card still = lead 20f + outro block 30f");
  deepEq(layoutF(env.target), before, "sequence untouched");

  /* setOutPoint not supported at all: the intro needs trimming (natural 45f -> 30f) and fails first */
  for (const cfg of [{ outPointNoop: true }, { outPointThrows: true }]) {
    env = makeFixture({ cfg });
    before = layoutF(env.target);
    r = callHost(env, "arrangeSequence", arrangePayload(env));
    eq(r.resp.ok, false);
    eq(r.resp.error.code, "SET_OUTPOINT_FAILED", JSON.stringify(r.resp.error));
    eq(r.resp.error.details.asset, "intro");
    eq(r.resp.error.details.requestedTicks, F(30));
    deepEq(layoutF(env.target), before, "sequence untouched");
  }
});

test("arrangeSequence warns and continues when only the shared overlay out point cannot be set", () => {
  const env = makeFixture({ cfg: { outPointReject: ["overlay.png"] } });
  /* natural overlay 200f (requested 175f): the un-trimmed clip stays inside the gap before cardEnd */
  env.mediaDurations[env.paths.overlay] = 200 * F30;
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  const codes = warningCodes(r.resp);
  chk(codes.includes("OVERLAY_OUTPOINT_NOT_SET"), "OVERLAY_OUTPOINT_NOT_SET warning");
  chk(codes.includes("OVERLAY_DURATION_MISMATCH"), "OVERLAY_DURATION_MISMATCH warning");
  const l = layoutF(env.target);
  deepEq(l.V4, standardLayoutF().V4, "title track exact");
  const ov = l.V3.find((c) => c[0] === "FM_OVERLAY");
  chk(!!ov, "overlay placed");
  eq(ov[1], 120, "overlay still starts after cardStart + gap1");
  eq(ov[2], 320, "overlay keeps its full natural duration (200f) from 120f");
  deepEq(l.V3.filter((c) => c[0] === "FM_CARD_END"), [["FM_CARD_END", 340, 390]], "end card placed after the lenient overlay");
  deepEq(l.V1, standardLayoutF().V1, "content exact");
  /* re-arranging still works: the oversized overlay clip is removed as managed */
  const r2 = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r2.resp.ok, true, JSON.stringify(r2.resp));
  eq(r2.resp.data.summary.removedManaged, 5);
  eq(layoutF(env.target).V3.find((c) => c[0] === "FM_OVERLAY")[2], 320);
});

test("arrangeSequence reports PLACEMENT_FAILED when overwriteClip does nothing or the clip name cannot be set", () => {
  let env = makeFixture({ cfg: { overwriteNoop: true } });
  let r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "PLACEMENT_FAILED");
  eq(r.resp.error.details.tag, "FM_INTRO");
  eq(r.resp.error.details.reason, "no-new-clip");

  env = makeFixture({ cfg: { overwriteThrows: true } });
  r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "PLACEMENT_FAILED");
  eq(r.resp.error.details.reason, "overwrite-exception");

  env = makeFixture({ cfg: { clipRenameBlocked: true } });
  r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "PLACEMENT_FAILED");
  eq(r.resp.error.details.reason, "name-not-set");
});

test("arrangeSequence reports PLACEMENT_FAILED when the placed clip ends later than expected", () => {
  const env = makeFixture();
  const orig = env.Track.prototype.overwriteClip;
  env.Track.prototype.overwriteClip = function (item, timeStr) {
    const saved = item._srcOut;
    item._srcOut = null;
    try { return orig.call(this, item, timeStr); } finally { item._srcOut = saved; }
  };
  /* intro natural 45f is placed although 30f were requested, starting at 60f -> ends 105f instead of 90f */
  const r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "PLACEMENT_FAILED");
  eq(r.resp.error.details.tag, "FM_INTRO");
  eq(r.resp.error.details.reason, "end-mismatch");
  eq(r.resp.error.details.actualEndTicks, F(105));
  eq(r.resp.error.details.expectedEndTicks, F(90));
});

test("arrangeSequence handles sequences whose timebase is unusable (falls back to timing.fps)", () => {
  const env = makeFixture();
  env.target.timebase = "0";
  const r = callHost(env, "arrangeSequence", arrangePayload(env, { timing: { introFrames: 15, frontCardFrames: 1, frontGapFrames: 20, endGapFrames: 20, endCardFrames: 1, outroFrames: 15, fps: 15 } }));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  const s = r.resp.data.summary;
  near(s.fps, 15, 1e-9, "fps from payload");
  eq(s.frameTicks, Math.round(TICKS / 15));
  /* content stays at 2s..12s (60f..360f in 30fps ticks); at 15fps every frame = 2 units of 1/30s:
     cardStart [60,62] -> gap1 40 -> overlay [102,318] -> gap2 40 -> cardEnd [358,390]; intro [60,90], outro [360,390]. */
  deepEq(layoutF(env.target).V1, [["lecture.mp4", 60, 360]], "content never moved, even with fallback fps");
  deepEq(layoutF(env.target).V4, [["FM_INTRO", 60, 90], ["FM_OUTRO", 360, 390]], "intro/outro on V4 in fallback-fps frames");
  deepEq(layoutF(env.target).V3, [["FM_CARD_START", 60, 62], ["FM_OVERLAY", 102, 318], ["FM_CARD_END", 358, 390]], "card strip on V3 in fallback-fps frames");
  eq(s.transitionFrames, 15, "1 s = 15 frames at 15 fps");
  eq(s.totalTicks, F(390));
});

test("arrangeSequence uses the sequence timebase (e.g. 25 fps) over timing.fps", () => {
  const env = makeFixture();
  const F25 = TICKS / 25;
  env.target.timebase = String(F25);
  const r = callHost(env, "arrangeSequence", arrangePayload(env, { timing: { introFrames: 25, frontCardFrames: 10, frontGapFrames: 10, endGapFrames: 10, endCardFrames: 10, outroFrames: 25, fps: 30 } }));
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  const s = r.resp.data.summary;
  near(s.fps, 25, 1e-9);
  eq(s.frameTicks, F25);
  near(s.prefixSeconds, 20 / 25, 1e-12, "prefix = (frontCard 10 + gap1 10) frames at 25 fps");
  /* 2s..12s content untouched; total = 12 s + 25 frames at 25 fps = 325 frames at 25 fps */
  eq(s.totalTicks, Math.round(300 * F25) + Math.round(25 * F25), "total at 25fps");
  eq(s.contentSpanTicks, Math.round(250 * F25), "content span follows the sequence timebase");
  eq(s.transitionFrames, 25, "1 s = 25 frames at 25 fps");
  const l = layoutF(env.target);
  deepEq(l.V1, [["lecture.mp4", 60, 360]], "content untouched");
  /* In 1/30-s units: cardStart [60,72]; prefix 20 frames@25 = 24 units -> overlay [84, 336]
     (336 = 360 - endGap 12 - endCardLead 12); cardEnd [348, 390] (lead 12 + outro block 1s = 30 units). */
  deepEq(l.V3, [["FM_CARD_START", 60, 72], ["FM_OVERLAY", 84, 336], ["FM_CARD_END", 348, 390]], "card strip at 25fps timing in 1/30-s units");
  deepEq(l.V4, [["FM_INTRO", 60, 90], ["FM_OUTRO", 360, 390]], "intro/outro only on V4 (25fps frames in 1/30-s units)");
});

test("arrangeSequence skips arranging the template sequence when the template is unarranged (template stays pristine)", () => {
  const env = makeFixture({ withTarget: false });
  const created = callHost(env, "createSequence", { name: "lesson", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(created.resp.ok, true);
  const seq = env.project._sequences.find((s) => s.name === "lesson");
  /* add one content clip on V1 */
  const item = new env.Item({ name: "c.mp4", mediaPath: "C:/media/c.mp4", naturalTicks: 3600 * F30 });
  seq._vt[0].addClip(new env.TrackItem({ item, name: "c.mp4", startTicks: 0, endTicks: F(300) }));
  const r = callHost(env, "arrangeSequence", { sequenceName: "lesson", subject: "x", assets: assetsPayload(env), timing: TIMING() });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  near(r.resp.data.summary.prefixSeconds, 2.0, 1e-12);
  near(r.resp.data.summary.totalSeconds, 330 / 30, 1e-12, "content 300f + outro 30f");
  const tpl = env.project._sequences.find((s) => s.sequenceID === "tpl-uid-0001");
  eq(tpl._vt[3]._clips.length, 0, "template title track untouched");
  eq(tpl.name, "FAJR_TEMPLATE_30", "template name untouched");
  eq(seq._vt[3]._clips.length, 2, "clone V4 arranged with intro + outro only");
  eq(seq._vt[2]._clips.length, 3, "clone V3 arranged with cardStart + overlay + cardEnd");
});

/* ---------------- exportSequence ---------------- */

console.log("\n[5] exportSequence");

test("exportSequence calls exportAsMediaDirect(outputPath, presetPath, workAreaType) and reports elapsedSeconds", () => {
  const env = makeFixture();
  const r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.ret, "OK");
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  eq(r.resp.data.outputPath, env.paths.output);
  eq(r.resp.data.sequenceName, "درس 1");
  eq(r.resp.data.workAreaType, 0);
  chk(typeof r.resp.data.elapsedSeconds === "number" && r.resp.data.elapsedSeconds >= 0, "elapsedSeconds");
  eq(env.calls.exportDirect.length, 1);
  eq(env.calls.exportDirect[0].outputPath, env.paths.output);
  eq(env.calls.exportDirect[0].presetPath, env.paths.preset);
  eq(env.calls.exportDirect[0].workAreaType, 0);
  chk(fs.existsSync(env.paths.output), "output exists");

  const r2 = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset, workAreaType: 2 });
  eq(r2.resp.ok, true);
  eq(env.calls.exportDirect[1].workAreaType, 2);
  eq(r2.resp.data.workAreaType, 2);
});

test("exportSequence reports readable errors for every failure mode", () => {
  let env = makeFixture();
  let r = callHost(env, "exportSequence", { sequenceName: "nope", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.error.code, "SEQUENCE_NOT_FOUND");

  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: path.join(env.dir, "missing.epr") });
  eq(r.resp.error.code, "PRESET_NOT_FOUND");

  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: path.join(env.dir, "no-such-dir", "out.mp4"), presetPath: env.paths.preset });
  eq(r.resp.error.code, "OUTPUT_DIR_MISSING");

  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset, workAreaType: 5 });
  eq(r.resp.error.code, "INVALID_PAYLOAD");

  env = makeFixture({ cfg: { exportResult: false } });
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "EXPORT_FAILED");
  eq(r.resp.error.details.result, "false");
  eq(env.calls.exportDirect.length, 1);

  env = makeFixture({ cfg: { exportReturnsUndefined: true } });
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.error.code, "EXPORT_NO_OUTPUT");

  /* Premiere 22.2 returns the string "No Error" on success (not true). */
  env = makeFixture({ cfg: { exportResult: "No Error" } });
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  chk(fs.existsSync(env.paths.output), "output written for No Error result");

  env = makeFixture({ cfg: { exportResult: "  no error  " } });
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.ok, true, "case-insensitive/trimmed No Error accepted");

  env = makeFixture({ cfg: { exportResult: "No Error", exportNoFile: true } });
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.error.code, "EXPORT_NO_OUTPUT");

  env = makeFixture({ cfg: { exportResult: undefined } });
  env.cfg.exportReturnsUndefined = true;
  env.target.exportAsMediaDirect = function (outputPath, presetPath, workAreaType) {
    env.calls.exportDirect.push({ outputPath, presetPath, workAreaType });
    fs.writeFileSync(outputPath, "fake-media");
    return undefined;
  };
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.ok, true, "undefined return with a written file is accepted");

  env = makeFixture({ cfg: { exportResult: "Disk Full" } });
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.error.code, "EXPORT_FAILED");
  eq(r.resp.error.details.result, "Disk Full");

  env = makeFixture({ cfg: { exportResult: 0 } });
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.error.code, "EXPORT_FAILED");

  env = makeFixture({ cfg: { exportNoFile: true } });
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.error.code, "EXPORT_NO_OUTPUT");

  env = makeFixture({ cfg: { exportThrows: true } });
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.error.code, "EXPORT_FAILED");
  chk(r.resp.error.message.includes("export crashed"), "error message surfaced");

  env = makeFixture();
  r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: "", presetPath: env.paths.preset });
  eq(r.resp.error.code, "INVALID_PAYLOAD");
});

test("exportSequence returns UNSUPPORTED_EXPORT when exportAsMediaDirect is missing", () => {
  const env = makeFixture();
  env.target.exportAsMediaDirect = undefined;
  const r = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "UNSUPPORTED_EXPORT");
});

/* ---------------- getSequenceSummary ---------------- */

console.log("\n[6] getSequenceSummary");

test("getSequenceSummary lists tracks and clips with seconds, track and type", () => {
  const env = makeFixture();
  eq(callHost(env, "arrangeSequence", arrangePayload(env)).resp.ok, true);
  const r = callHost(env, "getSequenceSummary", { sequenceName: "درس 1" });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  const d = r.resp.data;
  eq(d.sequence.name, "درس 1");
  eq(d.sequence.id, env.target.sequenceID);
  near(d.sequence.endSeconds, 390 / 30, 1e-9);
  near(d.sequence.fps, 30, 1e-9);
  eq(d.sequence.videoTrackCount, 4);
  eq(d.sequence.audioTrackCount, 2);
  eq(d.arranged, true);
  eq(d.hasManagedIntro, true);
  eq(d.tracks.length, 6);
  deepEq(d.tracks.map((t) => t.name), ["V1", "V2", "V3", "V4", "A1", "A2"]);
  deepEq(d.tracks.map((t) => t.clipCount), [1, 1, 3, 2, 1, 0]);
  eq(d.clips.length, 8);
  const intro = d.clips.find((c) => c.name === "FM_INTRO");
  eq(intro.track, "V4");
  eq(intro.trackIndex, 3);
  eq(intro.trackType, "video");
  near(intro.startSeconds, 2.0, 1e-12, "intro starts with the content");
  near(intro.endSeconds, 3.0, 1e-12);
  eq(intro.managedTag, "FM_INTRO");
  eq(intro.isManaged, true);
  const ov = d.clips.find((c) => c.name === "FM_OVERLAY");
  eq(ov.track, "V3");
  near(ov.startSeconds, 120 / 30, 1e-12, "overlay starts after cardStart + gap1");
  near(ov.endSeconds, 295 / 30, 1e-12, "overlay ends before gap2 + end card");
  const lec = d.clips.find((c) => c.name === "lecture.mp4");
  eq(lec.trackIndex, 0);
  eq(lec.isManaged, false);
  eq(lec.managedTag, null);
  const aud = d.clips.find((c) => c.name === "lecture_audio.wav");
  eq(aud.trackType, "audio");
  eq(aud.track, "A1");

  const r2 = callHost(env, "getSequenceSummary", { sequenceName: "FAJR_TEMPLATE_30" });
  eq(r2.resp.ok, true);
  eq(r2.resp.data.arranged, false);
  eq(r2.resp.data.clips.length, 0);

  const r3 = callHost(env, "getSequenceSummary", { sequenceName: "missing" });
  eq(r3.resp.ok, false);
  eq(r3.resp.error.code, "SEQUENCE_NOT_FOUND");
});

/* ---------------- transport / JSON fallback ---------------- */

console.log("\n[7] transport, envelope and JSON fallback");

test("handle writes the response to the default sibling path when no responsePath is given", () => {
  const env = makeFixture();
  const r = callHost(env, "ping", {}, { defaultResponse: true });
  eq(r.ret, "OK");
  eq(r.resPath, r.reqPath + ".response.json");
  chk(fs.existsSync(r.resPath), "default response file written");
  eq(r.resp.ok, true);
  eq(r.resp.action, "ping");
});

test("handle accepts payload.responsePath as the response destination", () => {
  const env = makeFixture();
  const custom = path.join(env.dir, "custom-response.json");
  const r = callHost(env, "ping", { responsePath: custom }, { defaultResponse: true });
  eq(r.ret, "OK");
  chk(fs.existsSync(custom), "payload.responsePath response written");
  eq(JSON.parse(fs.readFileSync(custom, "utf8")).ok, true);
  chk(!fs.existsSync(r.reqPath + ".response.json"), "default response path not used when payload.responsePath is given");

  /* top-level responsePath wins over payload.responsePath */
  const top = path.join(env.dir, "top-response.json");
  const both = path.join(env.dir, "payload-response.json");
  fs.writeFileSync(path.join(env.dir, "both-request.json"), JSON.stringify({ action: "ping", payload: { responsePath: both }, responsePath: top }), "utf8");
  eq(env.host.handle(path.join(env.dir, "both-request.json")), "OK");
  chk(fs.existsSync(top), "top-level responsePath preferred");
  chk(!fs.existsSync(both), "payload.responsePath not used when top-level is present");
});

test("unknown action and missing action return structured errors (handle still returns OK)", () => {
  const env = makeFixture();
  let r = callHost(env, "explode", {});
  eq(r.ret, "OK");
  eq(r.resp.ok, false);
  eq(r.resp.action, "explode");
  eq(r.resp.error.code, "UNKNOWN_ACTION");
  eq(r.resp.error.details.knownActions.length, 7);
  chk(r.resp.error.details.knownActions.includes("resetProject"), "resetProject is a known action");
  eq(r.resp.data, undefined);

  r = callHost(env, "toString", {});
  eq(r.resp.error.code, "UNKNOWN_ACTION", "prototype names must not dispatch");

  const reqPath = path.join(env.dir, "no-action.json");
  fs.writeFileSync(reqPath, JSON.stringify({ payload: {}, responsePath: path.join(env.dir, "no-action-response.json") }), "utf8");
  eq(env.host.handle(reqPath), "OK");
  const resp = JSON.parse(fs.readFileSync(path.join(env.dir, "no-action-response.json"), "utf8"));
  eq(resp.ok, false);
  eq(resp.error.code, "BAD_REQUEST");
});

test("handle returns ERR_READ and writes a default error response when the request file is missing", () => {
  const env = makeFixture();
  const reqPath = path.join(env.dir, "missing-request.json");
  const ret = env.host.handle(reqPath);
  eq(ret, "ERR_READ");
  const resp = JSON.parse(fs.readFileSync(reqPath + ".response.json", "utf8"));
  eq(resp.ok, false);
  eq(resp.error.code, "REQUEST_READ_FAILED");
  eq(resp.action, null);
});

test("handle returns ERR_PARSE / ERR_BAD_REQUEST for malformed requests", () => {
  const env = makeFixture();
  let r = callHost(env, "ping", {}, { rawRequest: "{ this is not json", defaultResponse: true });
  eq(r.ret, "ERR_PARSE");
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "BAD_REQUEST");
  chk(r.resp.error.message.includes("JSON"), "message mentions JSON");

  r = callHost(env, "ping", {}, { rawRequest: "[1,2,3]", defaultResponse: true });
  eq(r.ret, "ERR_BAD_REQUEST");
  eq(r.resp.ok, false);
  eq(r.resp.error.code, "BAD_REQUEST");

  r = callHost(env, "ping", {}, { rawRequest: "\"just a string\"", defaultResponse: true });
  eq(r.ret, "ERR_BAD_REQUEST");
});

test("handle returns ERR_WRITE when the response path cannot be written", () => {
  const env = makeFixture();
  const reqPath = path.join(env.dir, "write-fail-request.json");
  fs.writeFileSync(reqPath, JSON.stringify({ action: "ping", payload: {}, responsePath: path.join(env.dir, "no-such-dir", "resp.json") }), "utf8");
  eq(env.host.handle(reqPath), "ERR_WRITE");
});

test("request with UTF-8 BOM and non-ASCII payload text round-trips (Arabic preserved, response ASCII)", () => {
  const env = makeFixture();
  const reqPath = path.join(env.dir, "bom-request.json");
  const resPath = path.join(env.dir, "bom-response.json");
  const body = JSON.stringify({ action: "arrangeSequence", payload: arrangePayload(env), responsePath: resPath });
  fs.writeFileSync(reqPath, "\uFEFF" + body, "utf8");
  eq(env.host.handle(reqPath), "OK");
  const raw = fs.readFileSync(resPath, "utf8");
  chk(isAscii(raw), "response must be ASCII-only");
  chk(raw.includes("\\u062f") || raw.includes("\\u"), "non-ASCII escaped as \\uXXXX");
  const resp = JSON.parse(raw);
  eq(resp.ok, true, JSON.stringify(resp));
  eq(resp.data.summary.subject, "درس تجريبي");
  eq(resp.data.summary.sequenceName, "درس 1");
});

test("the JSON fallback parser/serializer handles escapes, unicode, numbers, nesting and rejects garbage", () => {
  const env = makeFixture();
  const J = env.host.internals.FajrJson;
  const fp = J.fallbackParse;
  const fsr = J.fallbackStringify;

  deepEq(fp("{\"a\":[1,2.5,-3e2,true,false,null,\"x\\u00e9\\n\\\"q\\\"\\\\\"]}"), { a: [1, 2.5, -300, true, false, null, "x\u00e9\n\"q\"\\"] });
  eq(fp("  \"\\u062f\\u0631\\u0633\" "), "درس");
  eq(fp("-0.5"), -0.5);
  eq(fp("1e+3"), 1000);
  deepEq(fp("[]"), []);
  deepEq(fp("{}"), {});
  eq(fp("true"), true);
  eq(fp("null"), null);
  deepEq(fp("{\"a\":{\"b\":{\"c\":[1,[2,[3]]]}}}"), { a: { b: { c: [1, [2, [3]]] } } });

  const bad = ["{", "[1,]", "{\"a\":}", "tru", "\"abc", "[1 2]", "{\"a\" 1}", "01x", ""];
  for (const b of bad) {
    let threw = false;
    try { fp(b); } catch (e) { threw = true; }
    chk(threw, "fallbackParse should reject: " + JSON.stringify(b));
  }
  /* deep nesting guard */
  let deep = "";
  for (let i = 0; i < 80; i++) { deep += "["; }
  for (let i = 0; i < 80; i++) { deep += "]"; }
  let threw = false;
  try { fp(deep); } catch (e) { threw = true; }
  chk(threw, "fallbackParse depth guard");

  eq(fsr({ a: [1, "x", true, false, null, undefined] }), "{\"a\":[1,\"x\",true,false,null,null]}");
  eq(fsr(undefined), "null");
  eq(fsr(1 / 0), "null");
  const str = fsr({ ar: "درس تجريبي", q: "a\"b\\c\n\t\u0001", n: -12.5 });
  chk(isAscii(str), "fallback stringify is pure ASCII");
  deepEq(JSON.parse(str), { ar: "درس تجريبي", q: "a\"b\\c\n\t\u0001", n: -12.5 });
  /* escaping high code points (surrogate pair char) */
  const emoji = "\uD83D\uDE00";
  deepEq(JSON.parse(fsr(emoji)), emoji);
  /* __proto__ keys are ignored by the fallback parser */
  const protoObj = fp("{\"__proto__\":{\"polluted\":1},\"ok\":true}");
  eq(protoObj.polluted, undefined);
  eq(protoObj.ok, true);
  eq(({}).polluted, undefined, "no prototype pollution");
});

test("host works fully when the JSON builtin is absent (ExtendScript fallback path)", () => {
  const env = makeFixture({ json: false });
  const ping = callHost(env, "ping");
  eq(ping.ret, "OK");
  eq(ping.resp.ok, true);
  eq(ping.resp.data.appVersion, "22.2.0");
  eq(ping.resp.data.capabilities.hasSequenceClone, true, "capabilities survive the fallback transport");

  const created = callHost(env, "createSequence", { name: "درس بدون JSON", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(created.ret, "OK");
  eq(created.resp.ok, true, JSON.stringify(created.resp));
  eq(created.resp.data.sequence.name, "درس بدون JSON");
  chk(isAscii(created.raw), "ASCII response via fallback stringify");

  const arranged = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(arranged.resp.ok, true, JSON.stringify(arranged.resp));
  deepEq(layoutF(env.target), standardLayoutF(), "layout identical with fallback JSON");
  eq(arranged.resp.data.summary.subject, "درس تجريبي");
  near(arranged.resp.data.summary.totalSeconds, 390 / 30, 1e-12);

  /* createSequence opened the new sequence, so it is the active one now */
  let listed = callHost(env, "listSequences");
  eq(listed.resp.data.activeSequenceName, "درس بدون JSON");
  eq(listed.resp.data.sequences.find((s) => s.name === "درس بدون JSON").isActive, true);
  eq(listed.resp.data.sequences.find((s) => s.name === "درس 1").isActive, false);
  eq(listed.resp.data.sequences.find((s) => s.name === "درس 1").arranged, true);
  eq(listed.resp.data.sequences.find((s) => s.name === "درس بدون JSON").arranged, false);
  env.project.openSequence(env.target.sequenceID);
  listed = callHost(env, "listSequences");
  eq(listed.resp.data.activeSequenceName, "درس 1");
  eq(listed.resp.data.sequences.find((s) => s.name === "درس 1").isActive, true);
  eq(listed.resp.data.sequences.find((s) => s.name === "درس بدون JSON").isActive, false);

  const exported = callHost(env, "exportSequence", { sequenceName: "درس 1", outputPath: env.paths.output, presetPath: env.paths.preset });
  eq(exported.resp.ok, true, JSON.stringify(exported.resp));
  chk(fs.existsSync(env.paths.output), "exported via fallback path");

  const err = callHost(env, "arrangeSequence", { sequenceName: "nope" });
  eq(err.resp.ok, false);
  eq(err.resp.error.code, "SEQUENCE_NOT_FOUND");
});

test("pure helper functions behave as specified", () => {
  const env = makeFixture();
  const I = env.host.internals;

  /* managed tags */
  eq(I.managedTag("FM_INTRO"), "FM_INTRO");
  eq(I.managedTag("FM_CARD_START"), "FM_CARD_START");
  eq(I.managedTag("FM_OVERLAY"), "FM_OVERLAY");
  eq(I.managedTag("FM_CARD_END"), "FM_CARD_END");
  eq(I.managedTag("FM_OUTRO"), "FM_OUTRO");
  eq(I.managedTag("FM_INTRO intro lesson"), "FM_INTRO", "prefix with separator");
  eq(I.managedTag("FM_INTRO|lesson"), "FM_INTRO", "prefix with pipe separator");
  eq(I.managedTag("FM_INTRO_notes"), null, "no separator -> not managed");
  eq(I.managedTag("My FM_INTRO"), null);
  eq(I.managedTag("lecture.mp4"), null);
  eq(I.managedTag(""), null);
  eq(I.managedTag(null), null);
  eq(I.managedTag("FM_OVERLAYX"), null);

  /* frame ticks */
  eq(I.frameTicksFromTimebase(F30, 30), F30);
  eq(I.frameTicksFromTimebase(String(F30), 25), F30, "string timebase from Sequence.timebase");
  eq(I.frameTicksFromTimebase(0, 25), Math.round(TICKS / 25), "bad timebase -> fps");
  eq(I.frameTicksFromTimebase(NaN, 0), Math.round(TICKS / 30), "bad fps -> 30");
  eq(I.frameTicksFromTimebase(-1, 100000), Math.round(TICKS / 30), "absurd fps -> 30");
  eq(I.frameTicksFromTimebase(TICKS / 240, 30), TICKS / 240, "240 fps accepted");
  eq(I.framesToTicks(15, F30), F(15));
  eq(I.framesToTicks(0.5, F30), Math.round(0.5 * F30));

  /* path keys */
  eq(I.pathKey("C:\\Users\\X\\intro.mp4"), "c:/users/x/intro.mp4");
  eq(I.pathKey("C:/Users/X//intro.mp4"), "c:/users/x/intro.mp4");
  eq(I.pathKey("C:/Users/X/INTRO.MP4"), "c:/users/x/intro.mp4");

  /* ticks conversion */
  const t = I.ticksToTime(F(30));
  eq(I.timeToTicks(t), F(30));
  eq(t.seconds, 1);

  /* moveClipTo direct: absolute, delta and failure modes */
  const mkClip = () => { const c = new env.TrackItem({ item: null, name: "c", startTicks: F(100), endTicks: F(130) }); c.track = new env.Track("video"); c.track._clips.push(c); return c; };
  env.cfg.moveMode = "absolute";
  let c = mkClip();
  let res = I.moveClipTo(c, F(40), F30);
  eq(res.ok, true); eq(res.semantics, "absolute"); eq(c._start, F(40)); eq(c._end, F(70));
  res = I.moveClipTo(c, F(40), F30);
  eq(res.ok, true); eq(res.moved, false, "already at target -> no-op");
  res = I.moveClipTo(c, F(50), F30);
  eq(res.ok, true); eq(res.moved, true);
  /* a sub-frame offset is corrected to the exact target (and duration is preserved) */
  c._start = F(50) + Math.floor(F30 / 2); c._end = c._start + F(30);
  res = I.moveClipTo(c, F(50), F30);
  eq(res.ok, true); eq(c._start, F(50)); eq(c._end - c._start, F(30), "duration preserved");
  /* a move that lands within one frame of the target (clamped by the engine) is accepted */
  env.cfg.moveMode = "absolute";
  c._start = F(100); c._end = F(130);
  c.move = function (t) { const n = Math.round(Number(t.ticks)); this._start = n - 1; this._end = this._start + (this._end - this._start); return 0; };
  res = I.moveClipTo(c, F(40), F30);
  eq(res.ok, true, "within-one-frame landing accepted");
  eq(res.semantics, "absolute");

  env.cfg.moveMode = "delta";
  c = mkClip();
  res = I.moveClipTo(c, F(40), F30);
  eq(res.ok, true); eq(res.semantics, "delta-or-corrected"); eq(c._start, F(40)); eq(c._end, F(70));
  res = I.moveClipTo(c, 0, F30);
  eq(res.ok, true); eq(c._start, 0, "delta mode can move to zero");

  env.cfg.moveMode = "none";
  c = mkClip();
  res = I.moveClipTo(c, F(40), F30);
  eq(res.ok, false); eq(res.reason, "verify-failed"); eq(res.startTicks, F(100)); eq(res.initialTicks, F(100));

  env.cfg.moveMode = "absolute";
  c.move = undefined;
  res = I.moveClipTo(c, F(40), F30);
  eq(res.ok, false); eq(res.reason, "no-move-method");

  /* template sidecar reader shapes directly */
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fajr-sidecar-"));
  const tpl = path.join(dir, "pack.prproj");
  fs.writeFileSync(tpl, "x");
  let sc = I.readTemplateIdsSidecar(tpl, "B");
  eq(sc.found, false);
  fs.writeFileSync(path.join(dir, "sequences.json"), JSON.stringify({ A: "id-a", B: { id: "id-b" }, C: ["id-c1", "id-c2"], generatedAt: "2026-01-01" }));
  sc = I.readTemplateIdsSidecar(tpl, "B");
  eq(sc.found, true);
  deepEq(sc.ids, ["id-a", "id-b", "id-c1", "id-c2"]);
  eq(sc.hintId, "id-b");
  eq(sc.nameMap.A, "id-a");
});

test("dispatch never throws and always produces the envelope shape", () => {
  const env = makeFixture();
  const good = env.host.dispatch({ action: "ping", payload: {} });
  eq(good.ok, true);
  eq(good.hostVersion, env.host.VERSION);
  chk("data" in good, "data present");
  const bad = env.host.dispatch({ action: "nope" });
  eq(bad.ok, false);
  chk(bad.error && typeof bad.error.code === "string" && typeof bad.error.message === "string", "error has code + message");
  const noPayload = env.host.dispatch({ action: "listSequences" });
  eq(noPayload.ok, true, "payload is optional");
  /* a throwing clone falls back to importSequences; with that also unavailable the error is structured */
  const tplSeq = env.project._sequences.find((s) => s.sequenceID === "tpl-uid-0001");
  tplSeq.clone = function () { throw new Error("boom"); };
  env.cfg.importSequencesUnsupported = true;
  const wrapped = env.host.dispatch({ action: "createSequence", payload: { name: "x", templateName: "FAJR_TEMPLATE_30" } });
  eq(wrapped.ok, false, "thrown host error is wrapped");
  eq(wrapped.error.code, "UNSUPPORTED_CREATE", "structured error code");
  eq(wrapped.error.details.cloneError, "boom", "clone error surfaced in details");

  /* an unexpected internal exception inside an action is converted to an INTERNAL envelope */
  const env2 = makeFixture();
  const throwingPayload = {};
  Object.defineProperty(throwingPayload, "name", { get() { throw new Error("kaboom"); }, enumerable: true });
  const internal = env2.host.dispatch({ action: "createSequence", payload: throwingPayload });
  eq(internal.ok, false);
  eq(internal.error.code, "INTERNAL");
  chk(internal.error.message.includes("kaboom"), "internal error message preserved");
});

/* ---------------- managed bins + resetProject ---------------- */

console.log("\n[8] managed bins and resetProject");

test("managed bins: one root bin with Sequences/Assets/Templates, migrating legacy root-level bins", () => {
  const env = makeFixture({ withTarget: false });
  /* legacy root-level assets bin with an item + legacy clips inside the old master bin */
  const oldAssets = env.project.rootItem.createBin("Fajr Montage Assets");
  const oldAssetItem = new env.Item({ name: "old-asset.png", mediaPath: "C:/media/old-asset.png", type: "CLIP" });
  oldAssetItem._parent = oldAssets;
  oldAssets._children.push(oldAssetItem);
  const oldMaster = env.project.rootItem.createBin("Fajr Montage");
  oldMaster._children.push(new env.Item({ name: "20261230 تفسير 1", type: "CLIP", seq: { name: "20261230 تفسير 1" } }));

  const r = callHost(env, "createSequence", { name: "S", templatePath: env.paths.template, templateName: "FAJR_TEMPLATE_30" });
  eq(r.resp.ok, true, JSON.stringify(r.resp));

  const rootBins = (env.project.rootItem._children || []).filter((c) => c.type === "BIN");
  eq(rootBins.length, 1, "exactly one managed bin at the project root");
  eq(rootBins[0].name, "Fajr Montage", "root bin name");
  const names = rootBins[0]._children.filter((c) => c.type === "BIN").map((c) => c.name).sort();
  deepEq(names, ["Assets", "Sequences", "Templates"], "three sub-bins inside the root");
  chk(!findBinByNameExact(env, "Fajr Montage Templates") && !findBinByNameExact(env, "Fajr Montage Assets"), "legacy top-level bins removed");
  eq(findBinByName(env, "Assets")._children.filter((c) => c.name === "old-asset.png").length, 1, "legacy asset moved into Assets");
  deepEq(binSequenceNames(findBinByName(env, "Templates")), ["FAJR_TEMPLATE_30"], "template moved into Templates");
  deepEq(binSequenceNames(findBinByName(env, "Sequences")), ["20261230 تفسير 1", "S"], "old and new sequences in Sequences");
});

test("resetProject deletes managed sequences and the managed root bin, leaving user sequences alone", () => {
  const env = makeFixture();
  const userSeq = env.makeContentSequence({ name: "User Sequence", clips: [{ name: "u", start: 0, end: 5 }] });
  let r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true, "arrange ok");

  r = callHost(env, "resetProject", { sequenceNames: [env.target.name, "20261230 تفسير 1"], titleTrack: 3 });
  eq(r.ret, "OK");
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  chk(isAscii(r.raw), "reset response is ASCII");
  deepEq(r.resp.data.deletedSequences.sort(), [env.target.name, "FAJR_TEMPLATE_30"].sort(), "listed managed sequence and the managed template deleted");
  deepEq(r.resp.data.skippedSequences, [], "nothing skipped");
  chk(r.resp.data.deletedBins.includes("Fajr Montage"), "managed root bin deleted");
  const remaining = env.project._sequences.map((s) => s.name);
  deepEq(remaining, ["User Sequence"], "only the user sequence remains");
  eq(findBinByName(env, "Fajr Montage"), null, "root bin is gone from the project");
  eq(countProjectItems(env, env.paths.intro), 0, "managed assets removed with the root bin");
  eq(userSeq.name, "User Sequence");
});

test("resetProject returns structured warnings when bin deletion is unsupported", () => {
  const env = makeFixture({ cfg: { deleteBinUnsupported: true } });
  let r = callHost(env, "arrangeSequence", arrangePayload(env));
  eq(r.resp.ok, true);
  r = callHost(env, "resetProject", { sequenceNames: [], titleTrack: 3 });
  eq(r.resp.ok, true, JSON.stringify(r.resp));
  chk(r.resp.data.deletedSequences.includes(env.target.name), "managed-intro sequence deleted even without a name list");
  chk(warningCodes(r.resp).includes("BIN_DELETE_FAILED"), "bin delete failure reported as warning");
  eq(env.project._sequences.map((s) => s.name).includes("FAJR_TEMPLATE_30"), false, "managed template sequence inside the bin tree is deleted");
});

function findBinByNameExact(env, name) {
  for (const c of (env.project.rootItem._children || [])) { if (c.type === "BIN" && c.name === name) { return c; } }
  return null;
}

/* ================================================================== *
 * Summary                                                             *
 * ================================================================== */

console.log("\n==================================================");
console.log("passed: " + passed + "   failed: " + failed);
if (failed > 0) {
  console.log("\nFailures:");
  for (const l of failureLines) { console.log(" - " + l); }
  process.exit(1);
}
console.log("ALL HOST TESTS PASSED");
