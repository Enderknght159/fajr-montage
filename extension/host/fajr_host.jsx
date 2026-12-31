/*
 * fajr_host.jsx
 * ExtendScript (ES3) host layer for the Fajr Montage CEP panel.
 * Tested against the documented Premiere Pro ExtendScript API (PPro 22.2+).
 *
 * Entry point (called by the panel through evalScript):
 *   FajrHost.handle("<path to ASCII request json>")  ->  "OK" | "ERR_READ" | "ERR_PARSE" | "ERR_BAD_REQUEST" | "ERR_WRITE"
 *
 * Request  : { "action": "<name>", "payload": { ... }, "responsePath": "<optional ascii path>" }
 * Response : { "ok": true,  "action": "...", "hostVersion": "...", "data": { ... } }
 *          | { "ok": false, "action": "...", "hostVersion": "...", "error": { "code": "...", "message": "...", "details": {...} } }
 * The response is written as pure-ASCII JSON (non-ASCII characters are \\uXXXX escaped), UTF-8 encoded.
 * This file itself is pure ASCII on purpose: Arabic text only ever travels through the JSON files.
 *
 * No file is written except the response file (and, when a request could not be parsed, the default
 * response file <requestPath>.response.json).
 */
var FajrHost = (function () {
    var HOST_VERSION = "1.0.0";
    var TICKS_PER_SECOND = 254016000000; /* 254016000000 ticks per second (Premiere Time base) */
    var MANAGED_TAGS = ["FM_INTRO", "FM_CARD_START", "FM_OVERLAY", "FM_CARD_END", "FM_OUTRO"];
    var ACTION_NAMES = ["ping", "listSequences", "createSequence", "arrangeSequence", "exportSequence", "getSequenceSummary", "resetProject"];
    /* One managed root bin with three sub-bins. The root name is also the legacy clips
   bin name, so an existing project reuses it as the master bin and its direct
   children are migrated into the clips sub-bin. */
var DEFAULT_BINS = { root: "Fajr Montage", templates: "Templates", clips: "Sequences", assets: "Assets" };
var LEGACY_BINS = { clips: "Fajr Montage", templates: "Fajr Montage Templates", assets: "Fajr Montage Assets", importedTemplates: "Fajr Templates" };
    var MAX_TREE_ITEMS = 4000;
    var MAX_TREE_DEPTH = 12;

    /* ------------------------------------------------------------------ *
     *  Basic helpers (ES3 only: no let/const/arrow/trim/indexOf/forEach) *
     * ------------------------------------------------------------------ */

    function hasOwn(o, k) {
        return o !== null && o !== undefined && Object.prototype.hasOwnProperty.call(o, k);
    }

    function isArray(v) {
        if (v === null || v === undefined) { return false; }
        if (v instanceof Array) { return true; }
        try { return Object.prototype.toString.call(v) === "[object Array]"; } catch (e) { return false; }
    }

    function trimStr(s) {
        if (s === null || s === undefined) { return ""; }
        return String(s).replace(/^\s+|\s+$/g, "");
    }

    function safeStr(v) {
        if (v === null || v === undefined) { return ""; }
        try { return String(v); } catch (e) { return ""; }
    }

    function safeErrMsg(e) {
        try {
            if (e === null || e === undefined) { return "unknown error"; }
            if (e.message !== undefined && e.message !== null) { return String(e.message); }
            return String(e);
        } catch (x) { return "unknown error"; }
    }

    function indexOfStr(arr, value) {
        if (!arr) { return -1; }
        for (var i = 0; i < arr.length; i++) { if (arr[i] === value) { return i; } }
        return -1;
    }

    function numberOr(v, def) {
        if (v === undefined || v === null || v === "") { return def; }
        var n = Number(v);
        if (isNaN(n)) { return def; }
        return n;
    }

    function collCount(coll) {
        if (!coll) { return 0; }
        try { if (typeof coll.numItems === "number") { return coll.numItems; } } catch (e) {}
        try { if (typeof coll.numSequences === "number") { return coll.numSequences; } } catch (e2) {}
        try { if (typeof coll.numTracks === "number") { return coll.numTracks; } } catch (e3) {}
        try { if (typeof coll.length === "number") { return coll.length; } } catch (e4) {}
        return 0;
    }

    function collGet(coll, i) {
        if (!coll) { return null; }
        try { var v = coll[i]; return (v === undefined) ? null : v; } catch (e) { return null; }
    }

    function hasMethod(obj, name) {
        try { return !!(obj && typeof obj[name] === "function"); } catch (e) { return false; }
    }

    function getApp() {
        try { if (typeof app !== "undefined" && app) { return app; } } catch (e) {}
        return null;
    }

    function getProject() {
        var a = getApp();
        if (!a) { return null; }
        try { var p = a.project; return p ? p : null; } catch (e) { return null; }
    }

    function requireProject() {
        var p = getProject();
        if (!p) { throw new FajrError("NO_PROJECT", "No Premiere Pro project is open.", null); }
        return p;
    }

    /* ------------------------------------------------------------- *
     *  JSON (native when present, small ES3 fallback otherwise)     *
     * ------------------------------------------------------------- */

    function jsonHex4(code) {
        var s = code.toString(16);
        while (s.length < 4) { s = "0" + s; }
        return s;
    }

    function jsonQuote(s) {
        var out = "\"";
        for (var i = 0; i < s.length; i++) {
            var c = s.charCodeAt(i);
            if (c === 34) { out += "\\\""; }
            else if (c === 92) { out += "\\\\"; }
            else if (c === 8) { out += "\\b"; }
            else if (c === 9) { out += "\\t"; }
            else if (c === 10) { out += "\\n"; }
            else if (c === 12) { out += "\\f"; }
            else if (c === 13) { out += "\\r"; }
            else if (c < 32 || c > 126) { out += "\\u" + jsonHex4(c); }
            else { out += s.charAt(i); }
        }
        return out + "\"";
    }

    function jsonFallbackStringify(v) {
        if (v === null || v === undefined) { return "null"; }
        var t = typeof v;
        if (t === "number") { return isFinite(v) ? String(v) : "null"; }
        if (t === "boolean") { return v ? "true" : "false"; }
        if (t === "string") { return jsonQuote(v); }
        if (isArray(v)) {
            var parts = [];
            for (var i = 0; i < v.length; i++) {
                var item = v[i];
                if (item === undefined || typeof item === "function") { parts.push("null"); }
                else { parts.push(jsonFallbackStringify(item)); }
            }
            return "[" + parts.join(",") + "]";
        }
        if (t === "object") {
            var chunks = [];
            for (var k in v) {
                if (!hasOwn(v, k)) { continue; }
                var val = v[k];
                if (val === undefined || typeof val === "function") { continue; }
                chunks.push(jsonQuote(String(k)) + ":" + jsonFallbackStringify(val));
            }
            return "{" + chunks.join(",") + "}";
        }
        return "null";
    }

    function jsonFallbackParse(text) {
        var s = String(text);
        if (s.charCodeAt(0) === 0xFEFF) { s = s.substring(1); }
        var i = 0;
        var n = s.length;
        var depth = 0;

        function fail(msg) { throw new Error("JSON parse error: " + msg + " at position " + i); }
        function ws() {
            while (i < n) {
                var c = s.charCodeAt(i);
                if (c === 32 || c === 9 || c === 10 || c === 13) { i++; } else { break; }
            }
        }
        function parseStr() {
            i++; /* opening quote */
            var out = "";
            while (i < n) {
                var ch = s.charAt(i);
                if (ch === "\"") { i++; return out; }
                if (ch === "\\") {
                    i++;
                    if (i >= n) { fail("bad escape"); }
                    var e = s.charAt(i);
                    if (e === "\"" || e === "\\" || e === "/") { out += e; }
                    else if (e === "b") { out += "\b"; }
                    else if (e === "f") { out += "\f"; }
                    else if (e === "n") { out += "\n"; }
                    else if (e === "r") { out += "\r"; }
                    else if (e === "t") { out += "\t"; }
                    else if (e === "u") {
                        var hex = s.substr(i + 1, 4);
                        if (!/^[0-9a-fA-F]{4}$/.test(hex)) { fail("bad unicode escape"); }
                        out += String.fromCharCode(parseInt(hex, 16));
                        i += 4;
                    } else { fail("bad escape"); }
                    i++;
                } else {
                    if (s.charCodeAt(i) < 32) { fail("control character in string"); }
                    out += ch;
                    i++;
                }
            }
            fail("unterminated string");
        }
        function parseNum() {
            var start = i;
            if (s.charAt(i) === "-") { i++; }
            var digits = 0;
            while (i < n && s.charAt(i) >= "0" && s.charAt(i) <= "9") { i++; digits++; }
            if (i < n && s.charAt(i) === ".") {
                i++;
                while (i < n && s.charAt(i) >= "0" && s.charAt(i) <= "9") { i++; digits++; }
            }
            if (digits === 0) { fail("bad number"); }
            if (i < n && (s.charAt(i) === "e" || s.charAt(i) === "E")) {
                i++;
                if (i < n && (s.charAt(i) === "+" || s.charAt(i) === "-")) { i++; }
                var ed = 0;
                while (i < n && s.charAt(i) >= "0" && s.charAt(i) <= "9") { i++; ed++; }
                if (ed === 0) { fail("bad exponent"); }
            }
            var num = Number(s.substring(start, i));
            if (isNaN(num)) { fail("bad number"); }
            return num;
        }
        function parseValue() {
            ws();
            if (i >= n) { fail("unexpected end of input"); }
            var ch = s.charAt(i);
            if (ch === "{") { return parseObj(); }
            if (ch === "[") { return parseArr(); }
            if (ch === "\"") { return parseStr(); }
            if (ch === "-" || (ch >= "0" && ch <= "9")) { return parseNum(); }
            if (s.substr(i, 4) === "true") { i += 4; return true; }
            if (s.substr(i, 5) === "false") { i += 5; return false; }
            if (s.substr(i, 4) === "null") { i += 4; return null; }
            fail("unexpected character '" + ch + "'");
        }
        function parseArr() {
            i++;
            depth++;
            if (depth > 64) { fail("nesting too deep"); }
            var a = [];
            ws();
            if (s.charAt(i) === "]") { i++; depth--; return a; }
            while (true) {
                a.push(parseValue());
                ws();
                var c = s.charAt(i);
                if (c === ",") { i++; continue; }
                if (c === "]") { i++; depth--; return a; }
                fail("expected ',' or ']'");
            }
        }
        function parseObj() {
            i++;
            depth++;
            if (depth > 64) { fail("nesting too deep"); }
            var o = {};
            ws();
            if (s.charAt(i) === "}") { i++; depth--; return o; }
            while (true) {
                ws();
                if (s.charAt(i) !== "\"") { fail("expected object key"); }
                var k = parseStr();
                ws();
                if (s.charAt(i) !== ":") { fail("expected ':'"); }
                i++;
                var v = parseValue();
                if (k !== "__proto__") { o[k] = v; }
                ws();
                var c = s.charAt(i);
                if (c === ",") { i++; continue; }
                if (c === "}") { i++; depth--; return o; }
                fail("expected ',' or '}'");
            }
        }

        var result = parseValue();
        ws();
        if (i < n) { fail("trailing characters"); }
        return result;
    }

    function escapeNonAscii(s) {
        return String(s).replace(/[\u007f-\uffff]/g, function (ch) {
            return "\\u" + jsonHex4(ch.charCodeAt(0));
        });
    }

    function nativeJsonOk() {
        try {
            return (typeof JSON !== "undefined") && JSON && (typeof JSON.parse === "function") && (typeof JSON.stringify === "function");
        } catch (e) { return false; }
    }

    var FajrJson = {
        hasNativeJSON: nativeJsonOk,
        parse: function (text) {
            if (nativeJsonOk()) {
                var s = String(text);
                if (s.charCodeAt(0) === 0xFEFF) { s = s.substring(1); }
                return JSON.parse(s);
            }
            return jsonFallbackParse(text);
        },
        stringify: function (value) {
            if (nativeJsonOk()) {
                var out = JSON.stringify(value);
                if (out === undefined) { return "null"; }
                return escapeNonAscii(out);
            }
            return jsonFallbackStringify(value);
        },
        fallbackParse: jsonFallbackParse,
        fallbackStringify: jsonFallbackStringify
    };

    /* ------------------------------------------------------------- *
     *  Errors                                                        *
     * ------------------------------------------------------------- */

    function FajrError(code, message, details) {
        this.isFajr = true;
        this.code = code;
        this.message = message;
        this.details = (details === undefined) ? null : details;
    }

    function errPayload(e) {
        if (e && e.isFajr) {
            var o = { code: String(e.code), message: String(e.message) };
            if (e.details !== null && e.details !== undefined) { o.details = e.details; }
            return o;
        }
        var msg = "Unexpected host error";
        var details = {};
        try { msg = (e && e.message !== undefined && e.message !== null) ? String(e.message) : String(e); } catch (x) { msg = "Unexpected host error"; }
        try {
            if (e && e.line !== undefined) { details.line = e.line; }
            if (e && e.fileName !== undefined) { details.fileName = String(e.fileName); }
            if (e && e.number !== undefined) { details.number = e.number; }
        } catch (x2) {}
        return { code: "INTERNAL", message: msg, details: details };
    }

    /* ------------------------------------------------------------- *
     *  Time / tick helpers (all layout math is done in integer ticks)*
     * ------------------------------------------------------------- */

    function timeToTicks(t) {
        if (t === null || t === undefined) { return null; }
        if (typeof t === "number") { return isNaN(t) ? null : Math.round(t); }
        var v = null;
        try { v = t.ticks; } catch (e) { v = null; }
        if (v !== null && v !== undefined && v !== "") {
            var n = Number(v);
            if (!isNaN(n)) { return Math.round(n); }
        }
        try { v = t.seconds; } catch (e2) { v = null; }
        if (v !== null && v !== undefined) {
            var n2 = Number(v);
            if (!isNaN(n2)) { return Math.round(n2 * TICKS_PER_SECOND); }
        }
        return null;
    }

    function ticksToTime(ticks) {
        var t = new Time();
        try { t.ticks = String(ticks); } catch (e) {}
        var got = timeToTicks(t);
        if (got === null || got !== ticks) {
            try {
                var t2 = new Time();
                t2.seconds = ticks / TICKS_PER_SECOND;
                var got2 = timeToTicks(t2);
                if (got2 !== null && Math.abs(got2 - ticks) <= 1) { return t2; }
            } catch (e2) {}
        }
        return t;
    }

    function readItemTicks(item, method) {
        try {
            if (!item || typeof item[method] !== "function") { return null; }
            return timeToTicks(item[method]());
        } catch (e) { return null; }
    }

    function readItemStartTicks(item) {
        try { return timeToTicks(item.start); } catch (e) { return null; }
    }

    function readItemEndTicks(item) {
        try { return timeToTicks(item.end); } catch (e) { return null; }
    }

    function isSaneTimebase(tb) {
        if (typeof tb !== "number" || isNaN(tb)) { return false; }
        return tb >= (TICKS_PER_SECOND / 240) && tb <= TICKS_PER_SECOND;
    }

    /* frameTicks = ticks per frame. Sequence timebase wins when sane, else payload fps, else 30. */
    function frameTicksFromTimebase(timebase, fallbackFps) {
        var tb = Number(timebase);
        if (isSaneTimebase(tb)) { return Math.round(tb); }
        var fps = Number(fallbackFps);
        if (!(fps > 0) || isNaN(fps) || fps > 1000) { fps = 30; }
        return Math.round(TICKS_PER_SECOND / fps);
    }

    function framesToTicks(frames, frameTicks) {
        return Math.round(Number(frames) * frameTicks);
    }

    /* ------------------------------------------------------------- *
     *  Payload validation helpers                                    *
     * ------------------------------------------------------------- */

    function reqString(payload, key, code, label) {
        var v = (payload && hasOwn(payload, key)) ? payload[key] : undefined;
        if (typeof v !== "string" || trimStr(v) === "") {
            throw new FajrError(code || "INVALID_PAYLOAD", (label || key) + " must be a non-empty string.", { field: key });
        }
        return trimStr(v);
    }

    function reqNonNegNumber(obj, key, def, code) {
        if (!obj || !hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) { return def; }
        var n = Number(obj[key]);
        if (isNaN(n) || n < 0) {
            throw new FajrError(code || "INVALID_TIMING", key + " must be a non-negative number.", { field: key, value: String(obj[key]) });
        }
        return n;
    }

    function trackIndexFrom(payload, key, def, trackCount, label) {
        var v = (payload && hasOwn(payload, key)) ? payload[key] : undefined;
        var n = def;
        if (v !== undefined && v !== null && v !== "") {
            n = Number(v);
            if (isNaN(n) || n !== Math.floor(n)) {
                throw new FajrError("INVALID_TRACKS", label + " must be an integer track index.", { field: key, value: String(v) });
            }
        }
        if (n < 0 || n >= trackCount) {
            throw new FajrError("INVALID_TRACKS", label + " is out of range for this sequence.", { field: key, trackIndex: n, videoTrackCount: trackCount });
        }
        return n;
    }

    /* ------------------------------------------------------------- *
     *  Path / file helpers                                           *
     * ------------------------------------------------------------- */

    function pathKey(p) {
        var s = safeStr(p);
        s = s.replace(/\\/g, "/");
        s = s.replace(/\/{2,}/g, "/");
        s = trimStr(s);
        return s.toLowerCase();
    }

    function dirNameOf(p) {
        var s = safeStr(p);
        var a = s.lastIndexOf("/");
        var b = s.lastIndexOf("\\");
        var i = (a > b) ? a : b;
        if (i < 0) { return ""; }
        if (i === 0) { return s.charAt(0); }
        return s.substring(0, i);
    }

    function fileBaseName(p) {
        var s = safeStr(p);
        var a = s.lastIndexOf("/");
        var b = s.lastIndexOf("\\");
        var i = (a > b) ? a : b;
        return (i < 0) ? s : s.substring(i + 1);
    }

    function fileOrFolderExists(p) {
        try { if (new File(p).exists) { return true; } } catch (e) {}
        try { if (typeof Folder !== "undefined" && new Folder(p).exists) { return true; } } catch (e2) {}
        return false;
    }

    function readTextFile(path) {
        try {
            var f = new File(path);
            f.encoding = "UTF-8";
            if (!f.open("r")) { return null; }
            var s = f.read();
            f.close();
            if (s === null || s === undefined) { return null; }
            s = String(s);
            if (s.charCodeAt(0) === 0xFEFF) { s = s.substring(1); }
            return s;
        } catch (e) { return null; }
    }

    function writeTextFile(path, text) {
        try {
            var f = new File(path);
            f.encoding = "UTF-8";
            if (!f.open("w")) { return false; }
            f.write(String(text));
            f.close();
            return true;
        } catch (e) { return false; }
    }

    /* ------------------------------------------------------------- *
     *  Project panel helpers (bins, items, media import)             *
     * ------------------------------------------------------------- */

    function itemTypeOf(item) {
        try { return safeStr(item.type); } catch (e) { return ""; }
    }

    function isSequenceItem(item) {
        try { if (typeof item.isSequence === "function") { return !!item.isSequence(); } } catch (e) {}
        return false;
    }

    function safeMediaPath(item) {
        try {
            if (typeof item.getMediaPath === "function") { return safeStr(item.getMediaPath()); }
        } catch (e) {}
        return "";
    }

    function nodeIdOf(item) {
        try {
            var v = item.nodeId;
            if (v === undefined || v === null) { return null; }
            var s = String(v);
            return s === "" ? null : s;
        } catch (e) { return null; }
    }

    /* Depth/breadth bounded search of the project panel tree for a media item with the given path key. */
    function findItemByMediaPath(project, key) {
        var root = null;
        try { root = project.rootItem; } catch (e) { return null; }
        if (!root) { return null; }
        var stack = [{ node: root, depth: 0 }];
        var visited = 0;
        while (stack.length > 0) {
            var cur = stack.pop();
            if (!cur || !cur.node || cur.depth > MAX_TREE_DEPTH) { continue; }
            var kids = null;
            try { kids = cur.node.children; } catch (e2) { kids = null; }
            var n = collCount(kids);
            for (var i = 0; i < n; i++) {
                var child = collGet(kids, i);
                if (!child) { continue; }
                visited++;
                if (visited > MAX_TREE_ITEMS) { return null; }
                var t = itemTypeOf(child);
                if (t === "BIN" || t === "ROOT") {
                    stack.push({ node: child, depth: cur.depth + 1 });
                    continue;
                }
                if (isSequenceItem(child)) { continue; }
                var mp = safeMediaPath(child);
                if (mp !== "" && pathKey(mp) === key) { return child; }
            }
        }
        return null;
    }

    function findChildBin(parent, binName) {
        if (!parent) { return null; }
        var kids = null;
        try { kids = parent.children; } catch (e) { kids = null; }
        var n = collCount(kids);
        for (var i = 0; i < n; i++) {
            var c = collGet(kids, i);
            if (c && itemTypeOf(c) === "BIN" && safeStr(c.name) === binName) { return c; }
        }
        return null;
    }

    function findBin(project, parent, binName) {
        return findChildBin(parent, binName);
    }

    function getOrCreateChildBin(project, parent, binName) {
        if (!parent) { throw new FajrError("BIN_FAILED", "Project root item is not available.", { bin: binName }); }
        var existing = findChildBin(parent, binName);
        if (existing) { return existing; }
        var b = null;
        try { b = parent.createBin(binName); } catch (e) { b = null; }
        if (!b) {
            /* Some builds return nothing but still create the bin; look again before failing. */
            b = findChildBin(parent, binName);
        }
        if (!b) { throw new FajrError("BIN_FAILED", "Could not create project bin.", { bin: binName }); }
        return b;
    }

    function getOrCreateBin(project, parent, binName) {
        return getOrCreateChildBin(project, parent, binName);
    }

    function binCfg(bins) {
        var b = (bins && typeof bins === "object") ? bins : {};
        return {
            root: trimStr(b.root) || DEFAULT_BINS.root,
            clips: trimStr(b.clips) || DEFAULT_BINS.clips,
            assets: trimStr(b.assets) || DEFAULT_BINS.assets,
            templates: trimStr(b.templates) || DEFAULT_BINS.templates
        };
    }

    function tryDeleteBin(bin, allowNonEmpty) {
        if (!bin) { return false; }
        if (!allowNonEmpty && collCount(bin.children) > 0) { return false; }
        if (!hasMethod(bin, "deleteBin")) { return false; }
        try {
            var r = bin.deleteBin();
            return !(r === false || r === -1);
        } catch (e) { return false; }
    }

    function tryDeleteEmptyBin(bin) {
        return tryDeleteBin(bin, false);
    }

    /* Names of every sequence item anywhere inside a bin tree. */
    function collectBinSequenceNames(project, bin, out) {
        if (!bin) { return out; }
        var kids = null;
        try { kids = bin.children; } catch (e) { kids = null; }
        var n = collCount(kids);
        for (var i = 0; i < n; i++) {
            var c = collGet(kids, i);
            if (!c) { continue; }
            var t = itemTypeOf(c);
            if (t === "BIN") { collectBinSequenceNames(project, c, out); continue; }
            if (isSequenceItem(c)) {
                var sq = sequenceForItem(project, c);
                if (sq) { out.push(safeStr(sq.name)); }
                else { out.push(safeStr(c.name)); }
            }
        }
        return out;
    }

    /* Moves every non-bin child of src into dst (skipping bins and dst itself). */
    function moveNonBinChildren(project, src, dst, warnings, label) {
        if (!src || !dst || src === dst) { return 0; }
        var kids = null;
        try { kids = src.children; } catch (e) { kids = null; }
        var n = collCount(kids);
        var list = [];
        var i;
        for (i = 0; i < n; i++) {
            var c = collGet(kids, i);
            if (c && itemTypeOf(c) !== "BIN") { list.push(c); }
        }
        var moved = 0;
        for (i = 0; i < list.length; i++) {
            try {
                if (hasMethod(list[i], "moveBin")) {
                    var mv = list[i].moveBin(dst);
                    if (mv === 0 || mv === true) { moved++; }
                    else if (warnings) { warnings.push({ code: "BIN_MOVE_FAILED", message: "Item could not be moved into " + label + ".", details: { item: safeStr(list[i].name), bin: label, result: String(mv) } }); }
                }
            } catch (e2) {
                if (warnings) { warnings.push({ code: "BIN_MOVE_FAILED", message: "Item could not be moved into " + label + ": " + safeErrMsg(e2), details: { item: safeStr(list[i].name), bin: label } }); }
            }
        }
        return moved;
    }

    function migrateLegacyBin(project, legacyName, dst, warnings, keepName) {
        if (!legacyName || legacyName === keepName) { return null; }
        var old = findChildBin(project.rootItem, legacyName);
        if (!old || old === dst) { return null; }
        moveNonBinChildren(project, old, dst, warnings, safeStr(dst.name));
        tryDeleteEmptyBin(old);
        return old;
    }

    /* Ensures the single managed root bin and its sub-bins exist, migrating legacy
       root-level bins and direct children of the old clips bin. */
    function ensureManagedBins(project, binsRaw, warnings) {
        var b = binCfg(binsRaw);
        if (!project || !project.rootItem) { throw new FajrError("BIN_FAILED", "Project root item is not available.", null); }
        var root = getOrCreateChildBin(project, project.rootItem, b.root);
        var clips = getOrCreateChildBin(project, root, b.clips);
        var assets = getOrCreateChildBin(project, root, b.assets);
        var templates = getOrCreateChildBin(project, root, b.templates);
        /* Legacy master was the clips bin: move its direct non-bin children into the clips sub-bin. */
        moveNonBinChildren(project, root, clips, warnings, b.clips);
        /* Legacy top-level bins. */
        migrateLegacyBin(project, LEGACY_BINS.assets, assets, warnings, LEGACY_BINS.clips);
        migrateLegacyBin(project, LEGACY_BINS.templates, templates, warnings, LEGACY_BINS.clips);
        migrateLegacyBin(project, LEGACY_BINS.importedTemplates, templates, warnings, LEGACY_BINS.clips);
        return {
            cfg: b, root: root, clips: clips, assets: assets, templates: templates,
            rootName: b.root, clipsName: b.clips, assetsName: b.assets, templatesName: b.templates
        };
    }

    function binContainsSequence(bin, seq) {
        if (!bin || !seq) { return false; }
        var kids = null;
        try { kids = bin.children; } catch (e) { kids = null; }
        var n = collCount(kids);
        var seqItem = null;
        try { seqItem = seq.projectItem; } catch (e1) { seqItem = null; }
        var wantedNode = seqItem ? nodeIdOf(seqItem) : null;
        for (var i = 0; i < n; i++) {
            var c = collGet(kids, i);
            if (!c || !isSequenceItem(c)) { continue; }
            var cn = nodeIdOf(c);
            if (wantedNode !== null && cn !== null && cn === wantedNode) { return true; }
            if (safeStr(c.name) === safeStr(seq.name)) { return true; }
        }
        return false;
    }

    /*
     * Media import is the fragile corner of the Premiere ExtendScript API:
     *  - importFiles may return true but expose the new project item only a
     *    moment later (or only after Premiere finishes parsing/conforming);
     *  - importing straight into a freshly created bin can fail on some
     *    builds, while importing into the project root succeeds;
     *  - a boolean return value alone is not trustworthy.
     * Strategy: try the assets bin first, then the project root (and a
     * forward-slash path variant), poll a bounded number of times for the
     * project item after every attempt, and move a root-imported item into
     * the assets bin afterwards. The raw bool returned by importFiles is
     * reported for diagnostics but never trusted on its own.
     */
    var IMPORT_POLL_TRIES = 20;
    var IMPORT_POLL_STEP_MS = 200;

    function sleepMs(ms) {
        try {
            if (typeof $ !== "undefined" && $ && typeof $.sleep === "function") { $.sleep(ms); }
        } catch (e) {}
    }

    function waitForProjectMedia(project, key, tries, stepMs) {
        for (var i = 0; i < tries; i++) {
            var found = findItemByMediaPath(project, key);
            if (found) { return found; }
            if (i < tries - 1) { sleepMs(stepMs); }
        }
        return null;
    }

    function briefValue(v) {
        if (v === null) { return "null"; }
        if (v === undefined) { return "undefined"; }
        if (typeof v === "boolean") { return v ? "true" : "false"; }
        if (typeof v === "number") { return isFinite(v) ? String(v) : "NaN"; }
        return String(v);
    }

    function getOrImportMedia(project, path, targetBin) {
        if (!path) { return { ok: false, reason: "missing-path" }; }
        var key = pathKey(path);
        var existing = findItemByMediaPath(project, key);
        if (existing) { return { ok: true, item: existing, reused: true }; }
        if (!fileOrFolderExists(path)) { return { ok: false, reason: "file-missing", path: path }; }
        var bin = (targetBin && typeof targetBin === "object")
            ? targetBin
            : getOrCreateChildBin(project, project.rootItem, (targetBin ? String(targetBin) : DEFAULT_BINS.assets));
        var attempts = [];
        var lastError = null;
        var lastReturn = null;

        function attempt(mode, importPath, target, moveToBin) {
            var result;
            var error = null;
            try { result = project.importFiles([importPath], true, target, false); } catch (e) {
                error = safeErrMsg(e);
                lastError = error;
            }
            if (error === null) { lastReturn = result; }
            attempts.push({
                mode: mode,
                target: (target === project.rootItem) ? "root" : "bin",
                returned: (error === null) ? briefValue(result) : null,
                error: error
            });
            /* Poll regardless of the raw return value: true can be premature and
               false/undefined can still be followed by a completed import. */
            var item = waitForProjectMedia(project, key, IMPORT_POLL_TRIES, IMPORT_POLL_STEP_MS);
            if (!item) { return null; }
            var moved = null;
            if (moveToBin) {
                moved = "not-attempted";
                try {
                    if (hasMethod(item, "moveBin")) {
                        var mv = item.moveBin(bin);
                        moved = (mv === 0 || mv === true) ? "ok" : ("moveBin:" + briefValue(mv));
                    }
                } catch (e2) { moved = "exception:" + safeErrMsg(e2); }
                if (moved !== "ok") {
                    attempts[attempts.length - 1].moveBin = moved;
                }
            }
            return { ok: true, item: item, reused: false, mode: mode, movedBin: moved };
        }

        /* 1) straight into the assets bin (classic path) */
        var r1 = attempt("bin", path, bin, false);
        if (r1) { return r1; }

        /* 2) into the project root, then move into the assets bin */
        var r2 = attempt("root", path, project.rootItem, true);
        if (r2) { return r2; }

        /* 3) forward-slash path variant in the root (Windows normalisation quirk) */
        var fwd = String(path).replace(/\\/g, "/");
        if (fwd !== String(path)) {
            var r3 = attempt("root-forward-slashes", fwd, project.rootItem, true);
            if (r3) { return r3; }
        }

        /* Failure: classify from the attempts, keeping every detail. */
        var sawException = false;
        var sawFalse = false;
        var sawTruthy = false;
        for (var ai = 0; ai < attempts.length; ai++) {
            if (attempts[ai].error !== null) { sawException = true; }
            else if (attempts[ai].returned === "false") { sawFalse = true; }
            else { sawTruthy = true; }
        }
        var reason;
        if (sawTruthy) { reason = "imported-item-not-found"; }
        else if (sawException && !sawFalse) { reason = "import-exception"; }
        else { reason = "import-failed"; }
        return {
            ok: false,
            reason: reason,
            message: lastError,
            lastReturn: (lastReturn === null || lastReturn === undefined) ? null : briefValue(lastReturn),
            path: path,
            attempts: attempts
        };
    }

    function firstMediaItem(project) {
        var root = null;
        try { root = project.rootItem; } catch (e) { return null; }
        if (!root) { return null; }
        var stack = [{ node: root, depth: 0 }];
        var visited = 0;
        while (stack.length > 0) {
            var cur = stack.pop();
            if (!cur || !cur.node || cur.depth > 4) { continue; }
            var kids = null;
            try { kids = cur.node.children; } catch (e2) { kids = null; }
            var n = collCount(kids);
            for (var i = 0; i < n; i++) {
                var child = collGet(kids, i);
                if (!child) { continue; }
                visited++;
                if (visited > 200) { return null; }
                var t = itemTypeOf(child);
                if (t === "BIN" || t === "ROOT") { stack.push({ node: child, depth: cur.depth + 1 }); continue; }
                if (isSequenceItem(child)) { continue; }
                return child;
            }
        }
        return null;
    }

    /* ------------------------------------------------------------- *
     *  Project item source in/out point helpers (units are adaptive)*
     * ------------------------------------------------------------- */

    function clearItemInOut(item) {
        try { if (item && typeof item.clearInPoint === "function") { item.clearInPoint(); } } catch (e) {}
        try { if (item && typeof item.clearOutPoint === "function") { item.clearOutPoint(); } } catch (e2) {}
    }

    /*
     * Sets a non-zero source in point with the same unit adaptivity as setItemOutPointVerified
     * (ticks as number/string, then seconds). Used when the media carries pre-roll handle frames
     * (e.g. outro.mp4 has 1 s of cloned first frames before the real outro). In point 0 uses
     * setItemInPointZero (0 is unit independent).
     */
    function setItemInPointTicks(item, desiredTicks, frameTicks) {
        if (!item || typeof item.setInPoint !== "function") {
            return { ok: false, mode: null, actualTicks: null, reason: "no-setInPoint" };
        }
        var tol = frameTicks ? frameTicks : 0;
        var attempts = [
            { mode: "ticks-number", v: desiredTicks, mediaType: 4 },
            { mode: "ticks-string", v: String(desiredTicks), mediaType: 4 },
            { mode: "seconds-number", v: desiredTicks / TICKS_PER_SECOND, mediaType: 4 },
            { mode: "seconds-number-video", v: desiredTicks / TICKS_PER_SECOND, mediaType: 1 }
        ];
        var last = null;
        var lastMode = null;
        for (var i = 0; i < attempts.length; i++) {
            var at = attempts[i];
            try { item.setInPoint(at.v, at.mediaType); } catch (e) { continue; }
            var got = readItemTicks(item, "getInPoint");
            last = got;
            lastMode = at.mode;
            if (got !== null && Math.abs(got - desiredTicks) <= tol) {
                return { ok: true, mode: at.mode, actualTicks: got };
            }
        }
        return { ok: false, mode: lastMode, actualTicks: last, reason: "verify-failed" };
    }

    /* Clears in/out and reads the full media duration in ticks (null when unknown). */
    function naturalDurationTicks(item) {
        clearItemInOut(item);
        var inT = readItemTicks(item, "getInPoint");
        var outT = readItemTicks(item, "getOutPoint");
        if (outT === null) { return null; }
        if (inT === null) { inT = 0; }
        if (outT > inT) { return outT - inT; }
        if (outT > 0 && inT === 0) { return outT; }
        return null;
    }

    /* Tries to set the in point to 0 (0 seconds == 0 ticks, so this is unit independent). */
    function setItemInPointZero(item, frameTicks) {
        var tol = frameTicks ? frameTicks : 1;
        try { if (item && typeof item.setInPoint === "function") { item.setInPoint(0, 4); } } catch (e) {}
        var got = readItemTicks(item, "getInPoint");
        if (got !== null && Math.abs(got) <= tol) { return true; }
        try { if (item && typeof item.clearInPoint === "function") { item.clearInPoint(); } } catch (e2) {}
        got = readItemTicks(item, "getInPoint");
        if (got === null || Math.abs(got) <= tol) { return true; }
        return false;
    }

    /*
     * setOutPoint units are inconsistent across Premiere docs/builds: the parameter is named
     * "seconds" while the description says "ticks". Try ticks (number), ticks (string, some builds
     * want a numeric string), then seconds; after each attempt verify via getOutPoint().
     */
    function setItemOutPointVerified(item, desiredTicks, frameTicks) {
        if (!item || typeof item.setOutPoint !== "function") {
            return { ok: false, mode: null, actualTicks: null, reason: "no-setOutPoint" };
        }
        var tol = frameTicks ? frameTicks : 0;
        var attempts = [
            { mode: "ticks-number", v: desiredTicks, mediaType: 4 },
            { mode: "ticks-string", v: String(desiredTicks), mediaType: 4 },
            { mode: "seconds-number", v: desiredTicks / TICKS_PER_SECOND, mediaType: 4 },
            { mode: "seconds-number-video", v: desiredTicks / TICKS_PER_SECOND, mediaType: 1 }
        ];
        var last = null;
        var lastMode = null;
        for (var i = 0; i < attempts.length; i++) {
            var at = attempts[i];
            try { item.setOutPoint(at.v, at.mediaType); } catch (e) { continue; }
            var got = readItemTicks(item, "getOutPoint");
            last = got;
            lastMode = at.mode;
            if (got !== null && Math.abs(got - desiredTicks) <= tol) {
                return { ok: true, mode: at.mode, actualTicks: got };
            }
        }
        return { ok: false, mode: lastMode, actualTicks: last, reason: "verify-failed" };
    }

    /* ------------------------------------------------------------- *
     *  Sequence helpers                                              *
     * ------------------------------------------------------------- */

    function sequenceSignature(seq) {
        return "k:" + safeStr(seq.sequenceID) + "\u0001" + safeStr(seq.name);
    }

    /*
     * Snapshot of the sequence collection used to detect sequences that appear because of a
     * clone or an import. It counts occurrences of (sequenceID + name) so that a new sequence is
     * detected even when a build reuses the same sequenceID/name as an existing one.
     */
    function snapshotSequences(project) {
        var snap = { counts: {}, ids: [], n: 0 };
        var seqs = null;
        try { seqs = project.sequences; } catch (e) { seqs = null; }
        var n = collCount(seqs);
        for (var i = 0; i < n; i++) {
            var s = collGet(seqs, i);
            if (!s) { continue; }
            var k = sequenceSignature(s);
            snap.counts[k] = hasOwn(snap.counts, k) ? (snap.counts[k] + 1) : 1;
            snap.ids.push(safeStr(s.sequenceID));
            snap.n++;
        }
        return snap;
    }

    function findSequenceByName(project, name) {
        var seqs = null;
        try { seqs = project.sequences; } catch (e) { seqs = null; }
        var n = collCount(seqs);
        var target = trimStr(name);
        var ciMatch = null;
        for (var i = 0; i < n; i++) {
            var s = collGet(seqs, i);
            if (!s) { continue; }
            var nm = safeStr(s.name);
            if (nm === target) { return s; }
            if (ciMatch === null && trimStr(nm).toLowerCase() === target.toLowerCase()) { ciMatch = s; }
        }
        return ciMatch;
    }

    /* Returns the sequences present now that did not exist in the snapshot (multiset difference). */
    function findNewSequences(project, snap) {
        var fresh = [];
        var seqs = null;
        try { seqs = project.sequences; } catch (e) { seqs = null; }
        var n = collCount(seqs);
        var used = {};
        var counts = (snap && snap.counts) ? snap.counts : {};
        for (var i = 0; i < n; i++) {
            var s = collGet(seqs, i);
            if (!s) { continue; }
            var k = sequenceSignature(s);
            var allowed = hasOwn(counts, k) ? counts[k] : 0;
            var u = hasOwn(used, k) ? used[k] : 0;
            if (u < allowed) { used[k] = u + 1; } else { fresh.push(s); }
        }
        return fresh;
    }

    /* Sequence.end is documented as a String of ticks; tolerate Number(seconds) as well. */
    function sequenceEndSeconds(seq) {
        var raw = null;
        try { raw = seq.end; } catch (e) { raw = null; }
        if (raw !== null && raw !== undefined) {
            var n = Number(raw);
            if (!isNaN(n) && n >= 0) {
                /* ticks are huge; seconds are small. Anything >= 1e6 is treated as ticks. */
                if (n >= 1000000) { return n / TICKS_PER_SECOND; }
                return n;
            }
        }
        var maxEnd = 0;
        var groups = [];
        try { groups.push(seq.videoTracks); } catch (e1) {}
        try { groups.push(seq.audioTracks); } catch (e2) {}
        for (var g = 0; g < groups.length; g++) {
            var tc = collCount(groups[g]);
            for (var ti = 0; ti < tc; ti++) {
                var track = collGet(groups[g], ti);
                var clips = null;
                try { clips = track.clips; } catch (e3) { clips = null; }
                var cc = collCount(clips);
                for (var ci = 0; ci < cc; ci++) {
                    var en = readItemEndTicks(collGet(clips, ci));
                    if (en !== null && en > maxEnd) { maxEnd = en; }
                }
            }
        }
        return maxEnd / TICKS_PER_SECOND;
    }

    function renameSequence(seq, newName) {
        if (safeStr(seq.name) !== newName) {
            try { seq.name = newName; } catch (e) {}
        }
        if (safeStr(seq.name) !== newName) {
            try { var pi = seq.projectItem; if (pi) { pi.name = newName; } } catch (e2) {}
        }
        return safeStr(seq.name) === newName;
    }

    function sequenceForItem(project, item) {
        var wantedNode = nodeIdOf(item);
        var wantedName = safeStr(item.name);
        var seqs = null;
        try { seqs = project.sequences; } catch (e) { seqs = null; }
        var n = collCount(seqs);
        var byName = null;
        for (var i = 0; i < n; i++) {
            var s = collGet(seqs, i);
            if (!s) { continue; }
            var pi = null;
            try { pi = s.projectItem; } catch (e1) { pi = null; }
            if (pi && wantedNode !== null && nodeIdOf(pi) === wantedNode) { return s; }
            if (byName === null && safeStr(s.name) === wantedName) { byName = s; }
        }
        return byName;
    }

    /* ------------------------------------------------------------- *
     *  Managed clip naming                                           *
     * ------------------------------------------------------------- */

    function managedTag(name) {
        if (name === null || name === undefined) { return null; }
        var s = String(name);
        for (var i = 0; i < MANAGED_TAGS.length; i++) {
            var tag = MANAGED_TAGS[i];
            if (s === tag) { return tag; }
            if (s.length > tag.length && s.substring(0, tag.length) === tag) {
                var sep = s.charAt(tag.length);
                if (sep === " " || sep === "|" || sep === "-" || sep === ":") { return tag; }
            }
        }
        return null;
    }

    function titleTrackIntroState(seq, titleTrackIndex) {
        try {
            var vt = seq.videoTracks;
            var vc = collCount(vt);
            if (titleTrackIndex < 0 || titleTrackIndex >= vc) { return false; }
            var track = collGet(vt, titleTrackIndex);
            var clips = track.clips;
            var cc = collCount(clips);
            for (var i = 0; i < cc; i++) {
                var c = collGet(clips, i);
                if (c && managedTag(safeStr(c.name)) === "FM_INTRO") { return true; }
            }
        } catch (e) {}
        return false;
    }

    /* ------------------------------------------------------------- *
     *  Sequence scan                                                 *
     * ------------------------------------------------------------- */

    function scanSequence(seq, cfg) {
        var out = {
            clips: [], managed: [], content: [], occupiedTitle: [], occupiedOverlay: [],
            oldPrefixTicks: 0, hasIntroOnTitle: false
        };
        var groups = [
            { type: "video", coll: null, label: "V" },
            { type: "audio", coll: null, label: "A" }
        ];
        try { groups[0].coll = seq.videoTracks; } catch (e0) { groups[0].coll = null; }
        try { groups[1].coll = seq.audioTracks; } catch (e1) { groups[1].coll = null; }
        for (var gi = 0; gi < groups.length; gi++) {
            var g = groups[gi];
            var tc = collCount(g.coll);
            for (var ti = 0; ti < tc; ti++) {
                var track = collGet(g.coll, ti);
                var clips = null;
                try { clips = track.clips; } catch (e2) { clips = null; }
                var cc = collCount(clips);
                for (var ci = 0; ci < cc; ci++) {
                    var item = collGet(clips, ci);
                    if (!item) { continue; }
                    var nm = safeStr(item.name);
                    var tag = managedTag(nm);
                    var st = readItemStartTicks(item);
                    var en = readItemEndTicks(item);
                    var rec = {
                        type: g.type,
                        trackIndex: ti,
                        trackLabel: g.label + (ti + 1),
                        name: nm,
                        tag: tag,
                        startTicks: st,
                        endTicks: en,
                        durationTicks: (st !== null && en !== null) ? (en - st) : null,
                        item: item,
                        nodeId: nodeIdOf(item)
                    };
                    out.clips.push(rec);
                    if (tag !== null) {
                        out.managed.push(rec);
                        if (g.type === "video" && ti === cfg.titleTrack) {
                            if (tag === "FM_INTRO" || tag === "FM_CARD_START") {
                                if (rec.durationTicks !== null && rec.durationTicks > 0) { out.oldPrefixTicks += rec.durationTicks; }
                            }
                            if (tag === "FM_INTRO") { out.hasIntroOnTitle = true; }
                        }
                    } else if (g.type === "video") {
                        if (ti === cfg.contentTrack) { out.content.push(rec); }
                        if (ti === cfg.titleTrack) { out.occupiedTitle.push(rec); }
                        if (ti === cfg.overlayTrack) { out.occupiedOverlay.push(rec); }
                    }
                }
            }
        }
        return out;
    }

    function contentBounds(records) {
        var s = null;
        var e = null;
        for (var i = 0; i < records.length; i++) {
            var r = records[i];
            if (r.startTicks === null || r.endTicks === null) {
                return { ok: false, reason: "unreadable-clip", name: r.name, track: r.trackLabel };
            }
            if (s === null || r.startTicks < s) { s = r.startTicks; }
            if (e === null || r.endTicks > e) { e = r.endTicks; }
        }
        if (s === null || e === null) { return { ok: false, reason: "no-content" }; }
        return { ok: true, startTicks: s, endTicks: e, spanTicks: e - s };
    }

    /* ------------------------------------------------------------- *
     *  Moving clips: closed loop over absolute vs delta semantics    *
     * ------------------------------------------------------------- */

    function callItemMove(item, ticks) {
        try {
            item.move(ticksToTime(ticks));
            return { ok: true, message: null };
        } catch (e) {
            return { ok: false, message: safeErrMsg(e) };
        }
    }

    /*
     * TrackItem.move(newInPoint) is documented as "moves the in point ... by shifting by a number
     * of seconds" which is ambiguous (absolute target vs relative delta). This helper tries the
     * absolute interpretation first, verifies by re-reading item.start, then falls back to a
     * relative delta from the current position, verifies again, and reports failure otherwise.
     * Returns { ok, moved, semantics, startTicks, attempts, reason, message }.
     */
    function moveClipTo(item, desiredTicks, frameTicks) {
        var tol = frameTicks ? frameTicks : 0;
        var s0 = readItemStartTicks(item);
        if (s0 === null) { return { ok: false, moved: false, reason: "unreadable", startTicks: null, attempts: 0 }; }
        if (Math.abs(s0 - desiredTicks) <= 0) {
            return { ok: true, moved: false, semantics: "none", startTicks: s0, attempts: 0 };
        }
        if (!hasMethod(item, "move")) {
            return { ok: false, moved: false, reason: "no-move-method", startTicks: s0, attempts: 0 };
        }
        /* Attempt 1: absolute hypothesis -> move to Time(desired). */
        var m1 = callItemMove(item, desiredTicks);
        var s1 = readItemStartTicks(item);
        if (s1 !== null && Math.abs(s1 - desiredTicks) <= tol) {
            return { ok: true, moved: (s1 !== s0), semantics: "absolute", startTicks: s1, attempts: 1 };
        }
        if (s1 === null) {
            return { ok: false, moved: false, reason: "unreadable-after-move", startTicks: null, attempts: 1, message: m1.message };
        }
        /* Attempt 2: move by the remaining difference from the current position.
           Under delta semantics this lands exactly on desiredTicks whatever attempt 1 did. */
        var diff = desiredTicks - s1;
        var m2 = callItemMove(item, diff);
        var s2 = readItemStartTicks(item);
        if (s2 !== null && Math.abs(s2 - desiredTicks) <= tol) {
            return { ok: true, moved: (s2 !== s0), semantics: "delta-or-corrected", startTicks: s2, attempts: 2 };
        }
        return {
            ok: false, moved: false, reason: "verify-failed",
            startTicks: (s2 === null ? null : s2), initialTicks: s0, desiredTicks: desiredTicks,
            attempts: 2, message: (m2.message !== null ? m2.message : m1.message)
        };
    }

    /*
     * Moves a set of clips by translation. Each record carries an absolute target tick, so clips
     * that Premiere already moved because they are linked to another clip simply verify as "at
     * target" and are skipped. Ordering avoids transient collisions: moving right processes the
     * right-most clips first, moving left processes the left-most clips first.
     */
    function shiftClips(records, frameTicks, movingRight, label) {
        var order = records.slice(0);
        order.sort(function (a, b) {
            if (a.toTicks === b.toTicks) { return 0; }
            if (movingRight) { return b.toTicks - a.toTicks; }
            return a.toTicks - b.toTicks;
        });
        var moved = 0;
        var failures = [];
        for (var i = 0; i < order.length; i++) {
            var r = order[i];
            var res = moveClipTo(r.item, r.toTicks, frameTicks);
            if (!res.ok) {
                failures.push({
                    name: r.name, track: r.trackLabel, fromTicks: r.fromTicks, toTicks: r.toTicks,
                    actualStartTicks: (res.startTicks === undefined ? null : res.startTicks),
                    reason: res.reason, message: (res.message === undefined ? null : res.message)
                });
                break; /* stop early rather than moving more clips into an unknown state */
            }
            if (res.moved) { moved++; }
        }
        return { ok: failures.length === 0, moved: moved, planned: order.length, failures: failures, label: label };
    }

    /* ------------------------------------------------------------- *
     *  Clip placement                                                *
     * ------------------------------------------------------------- */

    function snapshotTrackClipIds(track) {
        var ids = [];
        var clips = null;
        try { clips = track.clips; } catch (e) { clips = null; }
        var cc = collCount(clips);
        for (var i = 0; i < cc; i++) {
            var c = collGet(clips, i);
            ids.push(c ? nodeIdOf(c) : null);
        }
        return ids;
    }

    /*
     * Adds a clip with Track.overwriteClip(projectItem, ticksString) at an exact tick, renames it
     * to the managed tag, and verifies start/end against the expected span (within one frame).
     */
    function placeClip(track, item, startTicks, tag, expectedTicks, frameTicks, lenient) {
        var before = snapshotTrackClipIds(track);
        var ret;
        var threw = null;
        try { ret = track.overwriteClip(item, String(startTicks)); } catch (e) { threw = safeErrMsg(e); }
        if (threw !== null) {
            return { ok: false, reason: "overwrite-exception", message: threw, tag: tag };
        }
        var clips = null;
        try { clips = track.clips; } catch (e2) { clips = null; }
        var cc = collCount(clips);
        var useIds = true;
        for (var b = 0; b < before.length; b++) { if (before[b] === null) { useIds = false; break; } }
        var newClip = null;
        for (var i = 0; i < cc; i++) {
            var c = collGet(clips, i);
            if (!c) { continue; }
            if (useIds) {
                if (indexOfStr(before, nodeIdOf(c)) < 0) { newClip = c; }
            } else {
                /* Fallback when nodeId is unavailable: a clip beyond the old count that starts at the target. */
                if (i >= before.length) {
                    var cst = readItemStartTicks(c);
                    if (newClip === null) { newClip = c; }
                    if (cst !== null && Math.abs(cst - startTicks) <= frameTicks) { newClip = c; }
                }
            }
        }
        if (newClip === null) {
            return {
                ok: false, reason: "no-new-clip", tag: tag,
                returnValue: (ret === undefined || ret === null) ? String(ret) : String(ret),
                beforeCount: before.length, afterCount: cc
            };
        }
        var nameSet = false;
        try { newClip.name = tag; nameSet = (safeStr(newClip.name) === tag); } catch (e3) {}
        if (!nameSet) {
            return { ok: false, reason: "name-not-set", tag: tag, wantedName: tag };
        }
        var st = readItemStartTicks(newClip);
        var en = readItemEndTicks(newClip);
        if (st === null || en === null) {
            return { ok: false, reason: "unreadable-placed-clip", tag: tag };
        }
        var expectedEnd = startTicks + expectedTicks;
        var startOk = Math.abs(st - startTicks) <= frameTicks;
        var endOk = Math.abs(en - expectedEnd) <= frameTicks;
        if (!startOk || !endOk) {
            return {
                ok: false, lenientMismatch: true, tag: tag,
                reason: (!startOk) ? "start-mismatch" : "end-mismatch",
                expectedStartTicks: startTicks, actualStartTicks: st,
                expectedEndTicks: expectedEnd, actualEndTicks: en,
                expectedDurationTicks: expectedTicks, actualDurationTicks: en - st,
                clip: newClip
            };
        }
        return { ok: true, tag: tag, startTicks: st, endTicks: en, clip: newClip };
    }

    /* ------------------------------------------------------------- *
     *  Capability probes (informational; actions always try anyway)  *
     * ------------------------------------------------------------- */

    function protoHas(kind, method) {
        try {
            var ctor = null;
            if (kind === "Sequence") { if (typeof Sequence !== "undefined") { ctor = Sequence; } }
            else if (kind === "TrackItem") { if (typeof TrackItem !== "undefined") { ctor = TrackItem; } }
            else if (kind === "ProjectItem") { if (typeof ProjectItem !== "undefined") { ctor = ProjectItem; } }
            else if (kind === "Track") { if (typeof Track !== "undefined") { ctor = Track; } }
            if (ctor && ctor.prototype && typeof ctor.prototype[method] === "function") { return true; }
        } catch (e) {}
        return false;
    }

    function probeCaps() {
        var caps = {
            hasSequenceClone: false, hasTrackMove: false, hasSetOutPoint: false,
            hasImportSequences: false, hasImportFiles: false, hasOverwriteClip: false, hasExportDirect: false
        };
        var p = getProject();
        if (p) {
            caps.hasImportSequences = hasMethod(p, "importSequences");
            caps.hasImportFiles = hasMethod(p, "importFiles");
            var seqs = null;
            try { seqs = p.sequences; } catch (e0) { seqs = null; }
            var n = collCount(seqs);
            for (var i = 0; i < n && i < 64; i++) {
                var s = collGet(seqs, i);
                if (!s) { continue; }
                if (!caps.hasSequenceClone) { caps.hasSequenceClone = hasMethod(s, "clone"); }
                if (!caps.hasExportDirect) { caps.hasExportDirect = hasMethod(s, "exportAsMediaDirect"); }
                if (!caps.hasOverwriteClip || !caps.hasTrackMove) {
                    try {
                        var vt = s.videoTracks;
                        var vc = collCount(vt);
                        for (var ti = 0; ti < vc && ti < 32; ti++) {
                            var tr = collGet(vt, ti);
                            if (!tr) { continue; }
                            if (!caps.hasOverwriteClip) { caps.hasOverwriteClip = hasMethod(tr, "overwriteClip"); }
                            if (!caps.hasTrackMove) {
                                var cl = tr.clips;
                                var cc = collCount(cl);
                                for (var ci = 0; ci < cc && ci < 4; ci++) {
                                    var clip = collGet(cl, ci);
                                    if (clip && hasMethod(clip, "move")) { caps.hasTrackMove = true; break; }
                                }
                            }
                        }
                    } catch (e1) {}
                }
                if (caps.hasSequenceClone && caps.hasTrackMove && caps.hasOverwriteClip && caps.hasExportDirect) { break; }
            }
            if (!caps.hasSetOutPoint) {
                var probe = firstMediaItem(p);
                if (probe) { caps.hasSetOutPoint = hasMethod(probe, "setOutPoint"); }
            }
        }
        if (!caps.hasSequenceClone) { caps.hasSequenceClone = protoHas("Sequence", "clone"); }
        if (!caps.hasTrackMove) { caps.hasTrackMove = protoHas("TrackItem", "move"); }
        if (!caps.hasSetOutPoint) { caps.hasSetOutPoint = protoHas("ProjectItem", "setOutPoint"); }
        if (!caps.hasOverwriteClip) { caps.hasOverwriteClip = protoHas("Track", "overwriteClip"); }
        return caps;
    }

    /* ------------------------------------------------------------- *
     *  Template pack import / lookup                                 *
     * ------------------------------------------------------------- */

    /*
     * Reads the optional sibling "sequences.json" placed next to the template pack:
     *   { "templateName": "uid", ... }   |   { "sequences": [{ "name": "...", "id": "uid" }] }
     *   |   [{ "name": "...", "id": "uid" }]   |   { "name": "...", "id": "uid" }   |   ["uid"]
     */
    function readTemplateIdsSidecar(templatePath, requestedName) {
        var result = { ids: [], nameMap: {}, found: false, path: null, hintId: null };
        if (!templatePath) { return result; }
        var dir = dirNameOf(templatePath);
        if (!dir) { return result; }
        var sep = (templatePath.indexOf("\\") >= 0) ? "\\" : "/";
        var candidates = [dir + sep + "sequences.json", dir + sep + "SEQUENCES.JSON"];
        var parsed = null;
        for (var c = 0; c < candidates.length; c++) {
            if (!fileOrFolderExists(candidates[c])) { continue; }
            var text = readTextFile(candidates[c]);
            if (text === null) { continue; }
            result.found = true;
            result.path = candidates[c];
            try { parsed = FajrJson.parse(text); } catch (e) { parsed = null; }
            break;
        }
        if (!result.found || parsed === null || parsed === undefined) { return result; }
        var i;
        if (typeof parsed === "string") {
            result.ids.push(parsed);
        } else if (isArray(parsed)) {
            for (i = 0; i < parsed.length; i++) {
                var el = parsed[i];
                if (typeof el === "string" && trimStr(el) !== "") { result.ids.push(trimStr(el)); }
                else if (el && typeof el === "object" && typeof el.id === "string") {
                    result.ids.push(trimStr(el.id));
                    if (typeof el.name === "string") { result.nameMap[trimStr(el.name)] = trimStr(el.id); }
                }
            }
        } else if (typeof parsed === "object") {
            if (typeof parsed.id === "string") {
                result.ids.push(trimStr(parsed.id));
                if (typeof parsed.name === "string") { result.nameMap[trimStr(parsed.name)] = trimStr(parsed.id); }
            }
            if (isArray(parsed.sequences)) {
                for (i = 0; i < parsed.sequences.length; i++) {
                    var s = parsed.sequences[i];
                    if (s && typeof s.id === "string") {
                        result.ids.push(trimStr(s.id));
                        if (typeof s.name === "string") { result.nameMap[trimStr(s.name)] = trimStr(s.id); }
                    }
                }
            } else if (typeof parsed.id !== "string" || typeof parsed.name !== "string") {
                /* mapped shape: { "<templateName>": "<uid>" | { "id": "<uid>" } | [ ... ] } */
                for (var key in parsed) {
                    if (!hasOwn(parsed, key)) { continue; }
                    var val = parsed[key];
                    if (typeof val === "string" && trimStr(val) !== "" && key !== "generatedAt" && key !== "version" && key !== "path") {
                        result.nameMap[trimStr(key)] = trimStr(val);
                        result.ids.push(trimStr(val));
                    } else if (val && typeof val === "object" && typeof val.id === "string") {
                        result.nameMap[trimStr(key)] = trimStr(val.id);
                        result.ids.push(trimStr(val.id));
                    } else if (isArray(val)) {
                        for (i = 0; i < val.length; i++) {
                            if (typeof val[i] === "string") { result.ids.push(trimStr(val[i])); }
                            else if (val[i] && typeof val[i].id === "string") {
                                result.ids.push(trimStr(val[i].id));
                                if (typeof val[i].name === "string") { result.nameMap[trimStr(val[i].name)] = trimStr(val[i].id); }
                            }
                        }
                    }
                }
            }
        }
        var uniq = [];
        for (i = 0; i < result.ids.length; i++) {
            if (result.ids[i] !== "" && indexOfStr(uniq, result.ids[i]) < 0) { uniq.push(result.ids[i]); }
        }
        result.ids = uniq;
        if (requestedName && result.nameMap[requestedName] !== undefined) { result.hintId = result.nameMap[requestedName]; }
        return result;
    }

    function findTemplateSequence(project, templateName, ids, templatesBin) {
        var i;
        if (templateName) {
            var byName = findSequenceByName(project, templateName);
            if (byName) { return byName; }
        }
        var seqs = null;
        try { seqs = project.sequences; } catch (e) { seqs = null; }
        var n = collCount(seqs);
        if (ids && ids.length > 0) {
            for (i = 0; i < n; i++) {
                var s = collGet(seqs, i);
                if (s && indexOfStr(ids, safeStr(s.sequenceID)) >= 0) { return s; }
            }
        }
        if (templateName) {
            /* a named template that is not in the project at all must be imported, even if the
               templates bin holds other (or a single) template sequence */
            return null;
        }
        var bin = (templatesBin && typeof templatesBin === "object")
            ? templatesBin
            : findChildBin(project.rootItem, String(templatesBin || DEFAULT_BINS.templates));
        if (bin) {
            var kids = null;
            try { kids = bin.children; } catch (e2) { kids = null; }
            var kn = collCount(kids);
            var found = [];
            for (i = 0; i < kn; i++) {
                var it = collGet(kids, i);
                if (!it || !isSequenceItem(it)) { continue; }
                var sq = sequenceForItem(project, it);
                if (!sq) { continue; }
                found.push(sq);
            }
            if (found.length === 1) { return found[0]; }
            if (found.length > 1) {
                var names = [];
                for (i = 0; i < found.length; i++) { names.push(safeStr(found[i].name)); }
                throw new FajrError("TEMPLATE_AMBIGUOUS", "Several template sequences exist in the templates bin; pass templateName to choose one.", { candidateNames: names, bin: safeStr(bin && bin.name) });
            }
        }
        return null;
    }

    function pickImportedTemplate(fresh, templateName, ids, warnings, mode) {
        if (!fresh || fresh.length === 0) { return null; }
        var i;
        if (templateName) {
            for (i = 0; i < fresh.length; i++) { if (safeStr(fresh[i].name) === templateName) { return fresh[i]; } }
        }
        if (ids && ids.length > 0) {
            for (i = 0; i < fresh.length; i++) { if (indexOfStr(ids, safeStr(fresh[i].sequenceID)) >= 0) { return fresh[i]; } }
        }
        if (fresh.length === 1) {
            if (templateName && safeStr(fresh[0].name) !== templateName) {
                warnings.push({
                    code: "TEMPLATE_NAME_MISMATCH",
                    message: "The imported template sequence has a different name than templateName.",
                    details: { wanted: templateName, importedName: safeStr(fresh[0].name), mode: mode }
                });
            }
            return fresh[0];
        }
        var names = [];
        for (i = 0; i < fresh.length; i++) { names.push(safeStr(fresh[i].name)); }
        throw new FajrError("TEMPLATE_IMPORT_AMBIGUOUS", "Several sequences were imported from the template pack and none matches templateName.", { templateName: templateName, importedNames: names, mode: mode });
    }

    /*
     * Makes sure the template sequence exists in the current project:
     *  1) already in app.project.sequences (by templateName, then by known ids, then in the templates bin)
     *  2) else import once: app.project.importSequences(templatePath, [all known ids]) -> detect new sequences
     *  3) fallback: app.project.importFiles([templatePath], true, templatesBin, false) -> detect new sequences
     * Known ids come from payload.templateSequenceIds, else the sibling sequences.json, else the name map in it.
     */
    function ensureTemplate(project, templatePath, templateName, payload, warnings) {
        var managed = ensureManagedBins(project, (payload ? payload.bins : null), warnings);
        var templatesBin = managed.templates;
        var templatesBinName = managed.templatesName;
        var ids = [];
        var rawIds = payload ? payload.templateSequenceIds : undefined;
        var i;
        if (typeof rawIds === "string" && trimStr(rawIds) !== "") { ids.push(trimStr(rawIds)); }
        else if (isArray(rawIds)) {
            for (i = 0; i < rawIds.length; i++) { if (typeof rawIds[i] === "string" && trimStr(rawIds[i]) !== "") { ids.push(trimStr(rawIds[i])); } }
        }
        var sidecar = readTemplateIdsSidecar(templatePath, templateName);
        if (ids.length === 0 && sidecar.ids.length > 0) {
            ids = sidecar.ids.slice(0);
        } else if (ids.length > 0 && sidecar.ids.length > 0) {
            /* keep payload order but add the rest of the pack so one import call fetches everything */
            for (i = 0; i < sidecar.ids.length; i++) { if (indexOfStr(ids, sidecar.ids[i]) < 0) { ids.push(sidecar.ids[i]); } }
        }

        var lookup = findTemplateSequence(project, templateName, ids, templatesBin);
        if (lookup) {
            return { sequence: lookup, name: safeStr(lookup.name), sequenceId: safeStr(lookup.sequenceID), imported: false, importMode: null, sidecar: sidecar.path };
        }

        if (!templatePath) {
            throw new FajrError("TEMPLATE_NOT_FOUND", "No template sequence '" + (templateName || "") + "' exists in the project and no templatePath was provided.", { templateName: templateName, templateSequenceIds: ids });
        }
        if (!fileOrFolderExists(templatePath)) {
            throw new FajrError("TEMPLATE_NOT_FOUND", "Template project file was not found.", { templatePath: templatePath, templateName: templateName });
        }

        var attempts = [];
        var newSeq = null;
        var mode = null;
        var importedFresh = [];

        if (ids.length > 0 && hasMethod(project, "importSequences")) {
            var before = snapshotSequences(project);
            var res = null;
            var err = null;
            try { res = project.importSequences(templatePath, ids); } catch (e) { err = safeErrMsg(e); }
            attempts.push({ mode: "importSequences", ids: ids, result: (res === null || res === undefined) ? null : String(res), error: err });
            var fresh1 = findNewSequences(project, before);
            newSeq = pickImportedTemplate(fresh1, templateName, ids, warnings, "importSequences");
            if (newSeq) { mode = "importSequences"; importedFresh = fresh1; }
        }

        if (!newSeq && hasMethod(project, "importFiles")) {
            var before2 = snapshotSequences(project);
            var res2 = null;
            var err2 = null;
            try { res2 = project.importFiles([templatePath], true, templatesBin, false); } catch (e2) { err2 = safeErrMsg(e2); }
            attempts.push({ mode: "importFiles", result: (res2 === null || res2 === undefined) ? null : String(res2), error: err2 });
            var fresh2 = findNewSequences(project, before2);
            newSeq = pickImportedTemplate(fresh2, templateName, ids, warnings, "importFiles");
            if (newSeq) { mode = "importFiles"; importedFresh = fresh2; }
        }

        if (!newSeq) {
            throw new FajrError(
                "TEMPLATE_IMPORT_FAILED",
                "The template project could not be imported into the current project.",
                {
                    templatePath: templatePath, templateName: templateName, templateSequenceIds: ids,
                    sidecar: sidecar.path, attempts: attempts,
                    hint: "Provide payload.templateSequenceIds or a sibling sequences.json next to the template pack; or import the template project once manually."
                }
            );
        }

        /* every sequence that came in with the pack (all fps variants) is parked in the templates bin */
        try {
            /* importing a .prproj may also bring its own root-level bins; migrate them into the managed tree */
            managed = ensureManagedBins(project, (payload ? payload.bins : null), warnings);
            templatesBin = managed.templates;
            templatesBinName = managed.templatesName;
            for (var fi = 0; fi < importedFresh.length; fi++) {
                var fseq = importedFresh[fi];
                if (!fseq || binContainsSequence(templatesBin, fseq)) { continue; }
                var mv = fseq.projectItem ? fseq.projectItem.moveBin(templatesBin) : -1;
                if (mv !== 0 && mv !== true) {
                    warnings.push({ code: "TEMPLATE_BIN_MOVE_FAILED", message: "Imported template sequence could not be moved into the templates bin.", details: { bin: templatesBinName, sequence: safeStr(fseq.name), result: String(mv) } });
                }
            }
        } catch (e3) {
            warnings.push({ code: "TEMPLATE_BIN_MOVE_FAILED", message: "Imported template sequence could not be moved into the templates bin: " + safeErrMsg(e3) });
        }

        return { sequence: newSeq, name: safeStr(newSeq.name), sequenceId: safeStr(newSeq.sequenceID), imported: true, importMode: mode, sidecar: sidecar.path };
    }

    /* ------------------------------------------------------------- *
     *  Action: ping                                                  *
     * ------------------------------------------------------------- */

    function actionPing(payload) {
        var a = getApp();
        var p = getProject();
        var caps = probeCaps();
        var data = {
            appVersion: null,
            appBuild: null,
            projectPath: null,
            projectName: null,
            hostVersion: HOST_VERSION,
            nativeJSON: nativeJsonOk(),
            capabilities: caps,
            hasSequenceClone: caps.hasSequenceClone,
            hasTrackMove: caps.hasTrackMove,
            hasSetOutPoint: caps.hasSetOutPoint
        };
        if (a) {
            try { data.appVersion = a.version === undefined ? null : String(a.version); } catch (e1) {}
            try { data.appBuild = a.build === undefined ? null : String(a.build); } catch (e2) {}
        }
        if (p) {
            try { data.projectPath = safeStr(p.path); } catch (e3) {}
            try { data.projectName = safeStr(p.name); } catch (e4) {}
        }
        return data;
    }

    /* ------------------------------------------------------------- *
     *  Action: listSequences                                         *
     * ------------------------------------------------------------- */

    function actionListSequences(payload) {
        var project = requireProject();
        var titleTrack = trackIndexFrom(payload, "titleTrack", 3, 9999, "titleTrack"); /* validated per sequence below */
        if (titleTrack < 0) { titleTrack = 3; }
        var seqs = null;
        try { seqs = project.sequences; } catch (e) { seqs = null; }
        var active = null;
        try { active = project.activeSequence; } catch (e1) { active = null; }
        var activeId = active ? safeStr(active.sequenceID) : null;
        var activeName = active ? safeStr(active.name) : null;
        var n = collCount(seqs);
        var list = [];
        for (var i = 0; i < n; i++) {
            var s = collGet(seqs, i);
            if (!s) { continue; }
            var id = safeStr(s.sequenceID);
            var hasIntro = titleTrackIntroState(s, titleTrack);
            var isActive = (activeId !== null && id === activeId);
            list.push({
                name: safeStr(s.name),
                id: id,
                endSeconds: sequenceEndSeconds(s),
                isActive: isActive,
                hasManagedIntro: hasIntro,
                arranged: hasIntro
            });
        }
        return { activeSequenceName: activeName, activeSequenceId: activeId, sequences: list };
    }

    /* ------------------------------------------------------------- *
     *  Action: createSequence                                        *
     * ------------------------------------------------------------- */

    function actionCreateSequence(payload) {
        var project = requireProject();
        var name = reqString(payload, "name", "INVALID_PAYLOAD", "payload.name");
        var templatePath = (payload && typeof payload.templatePath === "string" && trimStr(payload.templatePath) !== "") ? trimStr(payload.templatePath) : null;
        var templateName = (payload && typeof payload.templateName === "string" && trimStr(payload.templateName) !== "") ? trimStr(payload.templateName) : null;
        var warnings = [];
        var managed = ensureManagedBins(project, (payload ? payload.bins : null), warnings);
        var clipsBinName = managed.clipsName;

        if (templateName && name === templateName) {
            throw new FajrError("NAME_CONFLICT_TEMPLATE", "The new sequence name must differ from the template sequence name.", { name: name, templateName: templateName });
        }

        /* Idempotent: a sequence with this name already exists -> return it. */
        var existing = findSequenceByName(project, name);
        if (existing) {
            return {
                sequence: { name: safeStr(existing.name), id: safeStr(existing.sequenceID) },
                existed: true, method: "existing",
                template: null, bin: null, warnings: warnings
            };
        }
        if (!templatePath && !templateName) {
            throw new FajrError("TEMPLATE_NOT_FOUND", "payload.templatePath or payload.templateName is required to create a sequence.", null);
        }

        var tpl = ensureTemplate(project, templatePath, templateName, payload, warnings);
        var tseq = tpl.sequence;
        if (tpl.name === name) {
            throw new FajrError("NAME_CONFLICT_TEMPLATE", "The new sequence name must differ from the template sequence name.", { name: name, templateName: tpl.name });
        }

        var newSeq = null;
        var method = null;
        var cloneTried = hasMethod(tseq, "clone");
        var cloneError = null;
        var cloneReturn = null;
        var importTried = false;

        if (cloneTried) {
            var before = snapshotSequences(project);
            try { cloneReturn = tseq.clone(); } catch (e) { cloneError = safeErrMsg(e); }
            if (cloneError === null && cloneReturn !== false) {
                var fresh = findNewSequences(project, before);
                if (fresh.length === 1) { newSeq = fresh[0]; method = "clone"; }
                else if (fresh.length > 1) {
                    /* pick the clone that is not another template-looking sequence */
                    for (var fi = 0; fi < fresh.length; fi++) { if (safeStr(fresh[fi].name) !== tpl.name) { newSeq = fresh[fi]; break; } }
                    if (!newSeq) { newSeq = fresh[0]; }
                    method = "clone";
                }
            }
        }

        /* Fallback: import the template sequence again by id, directly as the new sequence. */
        if (!newSeq && templatePath && tpl.sequenceId && hasMethod(project, "importSequences")) {
            importTried = true;
            var before2 = snapshotSequences(project);
            var res2 = null;
            var err2 = null;
            try { res2 = project.importSequences(templatePath, [tpl.sequenceId]); } catch (e2) { err2 = safeErrMsg(e2); }
            if (err2 === null) {
                var fresh2 = findNewSequences(project, before2);
                if (fresh2.length === 1) { newSeq = fresh2[0]; method = "importSequences"; }
                else if (fresh2.length > 1) {
                    for (var fj = 0; fj < fresh2.length; fj++) { if (safeStr(fresh2[fj].name) === tpl.name) { newSeq = fresh2[fj]; break; } }
                    if (!newSeq) { newSeq = fresh2[0]; }
                    method = "importSequences";
                }
            }
        }

        if (!newSeq) {
            throw new FajrError(
                "UNSUPPORTED_CREATE",
                "The template sequence could not be cloned or imported in this Premiere Pro version.",
                {
                    templateName: tpl.name, templateId: tpl.sequenceId, name: name,
                    cloneTried: cloneTried, cloneReturn: (cloneReturn === undefined || cloneReturn === null) ? null : String(cloneReturn),
                    cloneError: cloneError, importTried: importTried,
                    appVersion: (getApp() && getApp().version !== undefined) ? String(getApp().version) : null
                }
            );
        }

        if (!renameSequence(newSeq, name)) {
            var cleaned = false;
            try { if (hasMethod(project, "deleteSequence")) { project.deleteSequence(newSeq); cleaned = true; } } catch (e3) { cleaned = false; }
            throw new FajrError("RENAME_FAILED", "The cloned sequence could not be renamed.", {
                wantedName: name, currentName: safeStr(newSeq.name), method: method, cleanedUp: cleaned
            });
        }

        var binName = null;
        try {
            /* the template import may have re-created the tree; resolve the clips sub-bin again */
            managed = ensureManagedBins(project, (payload ? payload.bins : null), warnings);
            var bin = managed.clips;
            binName = clipsBinName;
            var mv = newSeq.projectItem ? newSeq.projectItem.moveBin(bin) : -1;
            if (mv !== 0 && mv !== true) {
                warnings.push({ code: "BIN_MOVE_FAILED", message: "The new sequence could not be moved into the clips bin.", details: { bin: clipsBinName, result: String(mv) } });
            }
        } catch (e4) {
            warnings.push({ code: "BIN_MOVE_FAILED", message: "The new sequence could not be moved into the clips bin: " + safeErrMsg(e4), details: { bin: clipsBinName } });
        }

        try { if (hasMethod(project, "openSequence")) { project.openSequence(newSeq.sequenceID); } } catch (e5) {}

        return {
            sequence: { name: safeStr(newSeq.name), id: safeStr(newSeq.sequenceID) },
            existed: false,
            method: method,
            template: { name: tpl.name, id: tpl.sequenceId, imported: tpl.imported, importMode: tpl.importMode },
            bin: binName,
            warnings: warnings
        };
    }

    /* ------------------------------------------------------------- *
     *  Cross Dissolve transitions through the Premiere QE DOM        *
     * ------------------------------------------------------------- */

    function qeObject() {
        try { if (typeof app !== "undefined" && app && typeof app.enableQE === "function") { app.enableQE(); } } catch (e0) {}
        try { if (typeof qe !== "undefined" && qe && qe.project) { return qe; } } catch (e1) {}
        try { if (typeof $ !== "undefined" && $ && $._qe && $._qe.project) { return $._qe; } } catch (e2) {}
        return null;
    }

    function qeLookupSequence(q, seq) {
        if (!q || !q.project || !seq) { return null; }
        var wantGuid = safeStr(seq.sequenceID);
        var count = 0;
        try { count = q.project.numSequences; } catch (e1) { return null; }
        for (var i = 0; i < count; i++) {
            try {
                var cand = q.project.getSequenceAt(i);
                if (cand && safeStr(cand.guid) === wantGuid) { return cand; }
            } catch (e2) {}
        }
        try {
            var active = q.project.getActiveSequence();
            if (active && safeStr(active.guid) === wantGuid) { return active; }
        } catch (e3) {}
        return null;
    }

    function qeSequenceFor(q, seq) {
        var found = qeLookupSequence(q, seq);
        if (found) { return found; }
        /* Some sequences are only addressable after being opened in the timeline. */
        try { if (typeof app !== "undefined" && app.project && typeof app.project.openSequence === "function") { app.project.openSequence(seq.sequenceID); } } catch (e1) {}
        try { if (typeof app !== "undefined" && app.project) { app.project.activeSequence = seq; } } catch (e2) {}
        sleepMs(250);
        return qeLookupSequence(q, seq);
    }

    function qeCrossDissolve(q) {
        var direct = null;
        try { direct = q.project.getVideoTransitionByName("Cross Dissolve"); } catch (e1) {}
        if (direct) { return direct; }
        var list = null;
        try { list = q.project.getVideoTransitionList(); } catch (e2) {}
        if (list) {
            for (var i = 0; i < list.length; i++) {
                var nm = safeStr(list[i]);
                if (/cross\s*dissolve/i.test(nm)) {
                    try {
                        var t = q.project.getVideoTransitionByName(nm);
                        if (t) { return t; }
                    } catch (e3) {}
                }
            }
        }
        return null;
    }

    function qeFindClip(qeTrack, domClip) {
        if (!qeTrack || !domClip) { return null; }
        var targetTicks = null;
        try { targetTicks = String(domClip.start.ticks); } catch (e) {}
        var best = null;
        var bestDelta = null;
        var n = 0;
        try { n = qeTrack.numItems; } catch (e2) { return null; }
        for (var i = 0; i < n; i++) {
            var item = null;
            try { item = qeTrack.getItemAt(i); } catch (e3) { continue; }
            if (!item) { continue; }
            var tp = "";
            try { tp = String(item.type); } catch (e4) {}
            if (tp !== "Clip") { continue; }
            var ticks = null;
            try { ticks = String(item.start.ticks); } catch (e5) {}
            if (ticks !== null && targetTicks !== null && ticks === targetTicks) { return item; }
            if (ticks !== null && targetTicks !== null) {
                var delta = Math.abs(parseInt(ticks, 10) - parseInt(targetTicks, 10));
                if (best === null || delta < bestDelta) { best = item; bestDelta = delta; }
            } else if (best === null) { best = item; }
        }
        return best;
    }

    /*
     * Adds one-sided Cross Dissolve transitions (~1 second, rounded to frames) at exactly six spots,
     * matching the approved timeline (V4 = intro/outro, V3 = cards + overlay, gaps reveal content):
     *   intro-out       tail of FM_INTRO        (V4; fades intro out over cardStart beneath)
     *   cardStart-out   tail of FM_CARD_START   (V3; fades cardStart out to the content)
     *   overlay-in      head of FM_OVERLAY      (V3; fades overlay in over the content)
     *   overlay-out     tail of FM_OVERLAY      (V3; fades overlay out to the content)
     *   cardEnd-in      head of FM_CARD_END     (V3; fades end card in over the content)
     *   outro-in        head of FM_OUTRO        (V4; fades outro in over cardEnd beneath)
     * Nothing is added to the head of cardStart, the tail of cardEnd, or the tail of outro, and
     * nothing on the content. Failures never abort the layout; each one becomes a warning and a
     * { applied:false, error } entry in summary.transitions.
     */
    function addArrangeTransitions(project, seq, placedClips, cfg, layout, warnings) {
        var results = [];
        var specs = [];
        function want(tag, atEnd, label, trackIndex) {
            if (layout.frames > 0) { specs.push({ tag: tag, atEnd: atEnd, label: label, trackIndex: trackIndex }); }
        }
        if (layout.intro) { want("FM_INTRO", true, "intro-out", layout.titleTrack); }
        if (layout.cardStart) { want("FM_CARD_START", true, "cardStart-out", layout.overlayTrack); }
        if (layout.overlay) {
            want("FM_OVERLAY", false, "overlay-in", layout.overlayTrack);
            want("FM_OVERLAY", true, "overlay-out", layout.overlayTrack);
        }
        if (layout.cardEnd) { want("FM_CARD_END", false, "cardEnd-in", layout.overlayTrack); }
        if (layout.outro) { want("FM_OUTRO", false, "outro-in", layout.titleTrack); }
        if (specs.length === 0) { return results; }

        function failAll(reason, message, code) {
            warnings.push({ code: code, message: message, details: { reason: reason, requested: specs.length } });
            for (var i = 0; i < specs.length; i++) {
                results.push({ label: specs[i].label, tag: specs[i].tag, trackIndex: specs[i].trackIndex, atEnd: specs[i].atEnd, frames: layout.frames, applied: false, error: reason });
            }
        }

        var q = qeObject();
        if (!q) { failAll("qe-unavailable", "Cross Dissolve transitions were skipped: the Premiere QE DOM is not available.", "TRANSITIONS_UNAVAILABLE"); return results; }
        var qseq = qeSequenceFor(q, seq);
        if (!qseq) { failAll("qe-sequence-unavailable", "Cross Dissolve transitions were skipped: the sequence could not be addressed through the QE DOM.", "TRANSITIONS_UNAVAILABLE"); return results; }
        var trans = qeCrossDissolve(q);
        if (!trans) { failAll("transition-not-found", "Cross Dissolve transitions were skipped: the 'Cross Dissolve' transition was not found in the QE DOM.", "TRANSITION_UNAVAILABLE"); return results; }

        for (var si = 0; si < specs.length; si++) {
            var spec = specs[si];
            var trackIndex = spec.trackIndex;
            var r = { label: spec.label, tag: spec.tag, trackIndex: trackIndex, atEnd: spec.atEnd, frames: layout.frames, applied: false };
            try {
                var qTrack = qseq.getVideoTrackAt(trackIndex);
                var domClip = placedClips[spec.tag] || null;
                var qClip = qeFindClip(qTrack, domClip);
                if (!qClip) { throw new Error("QE clip not found for " + spec.tag + " on V" + (trackIndex + 1)); }
                /* Live Premiere 22.2: the second argument of QE QClip.addTransition selects the clip
                   HEAD (true puts the dissolved side at the clip start, false at the clip end). Our
                   spec.atEnd is the intended side (true = tail), so pass its inverse: a tail fade
                   sits on the last frames of FM_INTRO / FM_CARD_START / FM_OVERLAY and a head fade
                   on the first frames of FM_OVERLAY / FM_CARD_END / FM_OUTRO. */
                qClip.addTransition(trans, !spec.atEnd, String(layout.frames), "0", 0.5, true, true);
                sleepMs(150);
                r.applied = true;
            } catch (eT) {
                r.error = safeErrMsg(eT);
                warnings.push({ code: "TRANSITION_FAILED", message: "Cross Dissolve could not be added at " + spec.label + ": " + r.error, details: r });
            }
            results.push(r);
        }
        return results;
    }

    /* ------------------------------------------------------------- *
     *  Action: arrangeSequence                                       *
     * ------------------------------------------------------------- */

    function actionArrangeSequence(payload) {
        var project = requireProject();
        var sequenceName = reqString(payload, "sequenceName", "INVALID_PAYLOAD", "payload.sequenceName");
        var seq = findSequenceByName(project, sequenceName);
        if (!seq) {
            throw new FajrError("SEQUENCE_NOT_FOUND", "Sequence not found: " + sequenceName, { sequenceName: sequenceName });
        }

        var timing = (payload.timing && typeof payload.timing === "object") ? payload.timing : {};
        var introFrames = reqNonNegNumber(timing, "introFrames", 0, "INVALID_TIMING");
        var frontCardFrames = reqNonNegNumber(timing, "frontCardFrames", 0, "INVALID_TIMING");
        var frontGapFrames = reqNonNegNumber(timing, "frontGapFrames", 45, "INVALID_TIMING");
        var endGapFrames = reqNonNegNumber(timing, "endGapFrames", 45, "INVALID_TIMING");
        var endCardFrames = reqNonNegNumber(timing, "endCardFrames", 0, "INVALID_TIMING");
        var outroFrames = reqNonNegNumber(timing, "outroFrames", 0, "INVALID_TIMING");
        var introSourceInFrames = reqNonNegNumber(timing, "introSourceInFrames", 0, "INVALID_TIMING");
        var outroSourceInFrames = reqNonNegNumber(timing, "outroSourceInFrames", 0, "INVALID_TIMING");
        var fallbackFps = numberOr(timing.fps, 30);

        var vCount = 0;
        try { vCount = collCount(seq.videoTracks); } catch (e0) { vCount = 0; }
        if (vCount <= 0) {
            throw new FajrError("INVALID_TRACKS", "The sequence has no video tracks.", { sequenceName: sequenceName });
        }
        var contentTrack = trackIndexFrom(payload, "contentTrack", 0, vCount, "contentTrack");
        var titleTrack = trackIndexFrom(payload, "titleTrack", 3, vCount, "titleTrack");
        var overlayTrack = trackIndexFrom(payload, "overlayTrack", 2, vCount, "overlayTrack");
        if (contentTrack === titleTrack || contentTrack === overlayTrack || titleTrack === overlayTrack) {
            throw new FajrError("INVALID_TRACKS", "contentTrack, titleTrack and overlayTrack must be three different video tracks.", {
                contentTrack: contentTrack, titleTrack: titleTrack, overlayTrack: overlayTrack, videoTrackCount: vCount
            });
        }

        var frameTicks = frameTicksFromTimebase((function () { try { return Number(seq.timebase); } catch (e1) { return NaN; } })(), fallbackFps);
        var tol = frameTicks;
        var cfg = { contentTrack: contentTrack, titleTrack: titleTrack, overlayTrack: overlayTrack };
        var warnings = [];

        var fpsValue = TICKS_PER_SECOND / frameTicks;
        var transitionFrames = Math.round(fpsValue * 1.0);
        if (timing.transitionFrames !== undefined && timing.transitionFrames !== null && timing.transitionFrames !== "") {
            var tfNum = Number(timing.transitionFrames);
            if (!isFinite(tfNum) || tfNum < 0 || Math.floor(tfNum) !== tfNum) {
                throw new FajrError("INVALID_TIMING", "payload.timing.transitionFrames must be a non-negative integer.", { field: "transitionFrames", value: String(timing.transitionFrames) });
            }
            transitionFrames = tfNum;
        }

        var titleTrackObj = collGet(seq.videoTracks, titleTrack);
        var overlayTrackObj = collGet(seq.videoTracks, overlayTrack);
        if (!hasMethod(titleTrackObj, "overwriteClip") || !hasMethod(overlayTrackObj, "overwriteClip")) {
            throw new FajrError("UNSUPPORTED_OVERWRITE", "Track.overwriteClip is not available in this Premiere Pro version.", { appVersion: (getApp() && getApp().version !== undefined) ? String(getApp().version) : null });
        }

        /* ---- 1. scan (no mutation yet) ---- */
        var scan = scanSequence(seq, cfg);
        if (scan.content.length === 0) {
            throw new FajrError("EMPTY_CONTENT", "No content clips were found on the content track (V" + (contentTrack + 1) + ").", { sequenceName: sequenceName, contentTrack: contentTrack });
        }
        if (scan.occupiedTitle.length > 0 || scan.occupiedOverlay.length > 0) {
            var occ = [];
            var oi;
            for (oi = 0; oi < scan.occupiedTitle.length; oi++) { occ.push({ name: scan.occupiedTitle[oi].name, track: scan.occupiedTitle[oi].trackLabel }); }
            for (oi = 0; oi < scan.occupiedOverlay.length; oi++) { occ.push({ name: scan.occupiedOverlay[oi].name, track: scan.occupiedOverlay[oi].trackLabel }); }
            throw new FajrError("TRACK_OCCUPIED", "The title track (V" + (titleTrack + 1) + ") or overlay track (V" + (overlayTrack + 1) + ") contains clips that are not managed by Fajr Montage; refusing to overwrite them.", {
                sequenceName: sequenceName, titleTrack: titleTrack, overlayTrack: overlayTrack, clips: occ
            });
        }
        var bounds = contentBounds(scan.content);
        if (!bounds.ok) {
            throw new FajrError("SCAN_FAILED", "Could not read the start/end of the content clips.", { sequenceName: sequenceName, reason: bounds.reason, clip: bounds.name || null, track: bounds.track || null });
        }
        var oldPrefixTicks = scan.oldPrefixTicks;

        /*
         * Fixed overhead on the card/overlay track before the overlay can start and after it must end:
         *   empty leading space + overlay offset = frontCardFrames + frontGapFrames
         *   tail = endGapFrames + endCard lead (endCardFrames, before the content ends)
         * The overlay fills whatever lies in between and needs at least 2 transition lengths so its head
         * and tail Cross Dissolves never overlap. Content shorter than that is refused BEFORE any mutation.
         */
        var fixedOverheadFrames = frontCardFrames + frontGapFrames + endGapFrames + endCardFrames;
        var minOverlayFrames = Math.max(transitionFrames * 2, 1);
        var minContentFrames = fixedOverheadFrames + minOverlayFrames;
        var contentSpanTicks0 = bounds.endTicks - bounds.startTicks;
        var minContentTicks = framesToTicks(minContentFrames, frameTicks);
        if (contentSpanTicks0 < minContentTicks) {
            var actualContentFrames = Math.floor(contentSpanTicks0 / frameTicks);
            throw new FajrError("CONTENT_TOO_SHORT",
                "The content is too short to arrange: it needs at least " + minContentFrames + " frames (" + (minContentFrames / fpsValue).toFixed(2) + " s) of content, but only " + actualContentFrames + " frames (" + (contentSpanTicks0 / TICKS_PER_SECOND).toFixed(2) + " s) were found. No clips were changed.",
                {
                    sequenceName: sequenceName, contentFrames: actualContentFrames, contentSeconds: contentSpanTicks0 / TICKS_PER_SECOND,
                    minimumContentFrames: minContentFrames, minimumContentSeconds: minContentFrames / fpsValue,
                    overlayFrames: 0, minimumOverlayFrames: minOverlayFrames, transitionFrames: transitionFrames,
                    fixedOverheadFrames: fixedOverheadFrames, frontCardFrames: frontCardFrames, frontGapFrames: frontGapFrames,
                    endGapFrames: endGapFrames, endCardFrames: endCardFrames, fps: fpsValue
                });
        }

        /* ---- 2. assets ---- */
        var assets = (payload.assets && typeof payload.assets === "object") ? payload.assets : {};
        var managed = ensureManagedBins(project, (payload.bins && typeof payload.bins === "object") ? payload.bins : null, warnings);
        var assetsBinName = managed.assetsName;
        var subject = (payload.subject === undefined || payload.subject === null) ? null : String(payload.subject);

        var assetSpecs = [
            { key: "introPath", tag: "FM_INTRO", label: "intro" },
            { key: "outroPath", tag: "FM_OUTRO", label: "outro" },
            { key: "overlayPath", tag: "FM_OVERLAY", label: "overlay" },
            { key: "cardStartPath", tag: "FM_CARD_START", label: "cardStart" },
            { key: "cardEndPath", tag: "FM_CARD_END", label: "cardEnd" }
        ];
        var items = {};
        var ai;
        for (ai = 0; ai < assetSpecs.length; ai++) {
            var spec = assetSpecs[ai];
            var apath = reqString(assets, spec.key, "INVALID_PAYLOAD", "assets." + spec.key);
            var imp = getOrImportMedia(project, apath, managed.assets);
            if (!imp.ok) {
                var code = (imp.reason === "file-missing") ? "ASSET_MISSING" : "ASSET_IMPORT_FAILED";
                throw new FajrError(code, "Asset '" + spec.label + "' could not be imported (" + imp.reason + ").", {
                    asset: spec.label, field: spec.key, path: apath, reason: imp.reason, message: imp.message || null,
                    lastReturn: (imp.lastReturn === undefined) ? null : imp.lastReturn,
                    attempts: imp.attempts || []
                });
            }
            items[spec.tag] = imp.item;
        }

        /* ---- 3. prepare item source in/out points (project panel only; sequence still untouched) ---- */
        var reqIntroTicks = framesToTicks(introFrames, frameTicks);
        var reqFrontCardTicks = framesToTicks(frontCardFrames, frameTicks);
        var frontGapTicks = framesToTicks(frontGapFrames, frameTicks);
        var endGapTicks = framesToTicks(endGapFrames, frameTicks);
        var reqEndCardLeadTicks = framesToTicks(endCardFrames, frameTicks);
        var reqOutroTicks = framesToTicks(outroFrames, frameTicks);
        /* The whole outro block is placed on the timeline: [0 .. outroFrames + head-handle]. The head
           handle (outroSourceInFrames cloned frames) is what the incoming fade-in Cross Dissolve sits on. */
        var reqOutroBlockTicks = framesToTicks(outroFrames + outroSourceInFrames, frameTicks);

        function applySourceRange(item, baseInTicks, requestedTicks, frameTicks, label, tag) {
            if (baseInTicks > 0) {
                var inRes = setItemInPointTicks(item, baseInTicks, frameTicks);
                if (!inRes.ok) {
                    throw new FajrError("SET_INPOINT_FAILED", "The source in point of '" + label + "' could not be set to the handle offset.", {
                        asset: label, field: tag, requestedTicks: baseInTicks, actualTicks: inRes.actualTicks, lastMode: inRes.mode, reason: inRes.reason
                    });
                }
            } else {
                setItemInPointZero(item, frameTicks);
            }
            var outRes = setItemOutPointVerified(item, baseInTicks + requestedTicks, frameTicks);
            if (!outRes.ok) {
                throw new FajrError("SET_OUTPOINT_FAILED", "The source out point of '" + label + "' could not be set to the requested duration.", {
                    asset: label, field: tag, requestedTicks: requestedTicks, sourceOutTicks: baseInTicks + requestedTicks, actualTicks: outRes.actualTicks, lastMode: outRes.mode, reason: outRes.reason
                });
            }
        }

        /*
         * Source trimming:
         *   intro.mp4 = 317 usable frames + unused tail handle -> source [introSourceIn, +introFrames]
         *   outro.mp4 = 30 cloned head handle + 256 real frames -> source [0, outroFrames + head handle]
         * The outro head handle is PART of the placed clip (the fade-in Cross Dissolve runs on it over
         * the end card underneath); nothing is trimmed away from the head.
         * baseInTicks is the first usable source frame (0 for both library media).
         */
        function prepareClipMedia(tag, requestedTicks, label, warnClamped, warnUnknown, baseInTicks) {
            if (requestedTicks <= 0) { return 0; }
            var item = items[tag];
            var nat = naturalDurationTicks(item);
            if (nat === null) {
                warnings.push({ code: warnUnknown, message: "Natural duration of the " + label + " media could not be determined; using the requested duration as-is.", details: { asset: label } });
                return requestedTicks;
            }
            var available = nat - baseInTicks;
            if (available < 0) { available = 0; }
            if (available + frameTicks < requestedTicks) {
                var clamped = Math.floor(available / frameTicks) * frameTicks;
                if (clamped <= 0) {
                    throw new FajrError("MEDIA_TOO_SHORT", "The " + label + " media is shorter than one frame.", { asset: label, naturalSeconds: nat / TICKS_PER_SECOND, preRollSeconds: baseInTicks / TICKS_PER_SECOND, requestedSeconds: requestedTicks / TICKS_PER_SECOND });
                }
                warnings.push({
                    code: warnClamped,
                    message: "The " + label + " media is shorter than the requested duration; the block was clamped to the media length.",
                    details: { asset: label, naturalSeconds: nat / TICKS_PER_SECOND, preRollSeconds: baseInTicks / TICKS_PER_SECOND, requestedSeconds: requestedTicks / TICKS_PER_SECOND, effectiveSeconds: clamped / TICKS_PER_SECOND }
                });
                if (baseInTicks === 0 && clamped === nat) { clearItemInOut(item); } else { applySourceRange(item, baseInTicks, clamped, frameTicks, label, tag); }
                return clamped;
            }
            if (nat > baseInTicks + requestedTicks || baseInTicks > 0) {
                applySourceRange(item, baseInTicks, requestedTicks, frameTicks, label, tag);
                return requestedTicks;
            }
            clearItemInOut(item);
            return requestedTicks;
        }

        var introBaseInTicks = framesToTicks(introSourceInFrames, frameTicks);
        var effIntroTicks = prepareClipMedia("FM_INTRO", reqIntroTicks, "intro", "INTRO_CLAMPED", "INTRO_DURATION_UNKNOWN", introBaseInTicks);
        var effOutroTicks = prepareClipMedia("FM_OUTRO", reqOutroBlockTicks, "outro", "OUTRO_CLAMPED", "OUTRO_DURATION_UNKNOWN", 0);
        var frontCardTicks = reqFrontCardTicks;
        var endCardLeadTicks = reqEndCardLeadTicks;
        /* The end card starts endCardFrames BEFORE the content end and stays under the outro until its
           very end, so its total duration is the lead plus the whole outro block. */
        var endCardTicks = endCardLeadTicks + effOutroTicks;

        function prepareStill(tag, requestedTicks, label, strictly) {
            if (requestedTicks <= 0) { return { ok: true, skipped: true }; }
            var item = items[tag];
            /* Stills can be stretched to any length in Premiere: always set and verify the out point
               (default still length is often 5 s = 150 frames, while the cards need 510 / 466 frames). */
            setItemInPointZero(item, frameTicks);
            var outRes = setItemOutPointVerified(item, requestedTicks, frameTicks);
            if (!outRes.ok) {
                if (strictly) {
                    throw new FajrError("SET_OUTPOINT_FAILED", "The still source out point of '" + label + "' could not be set to the requested duration.", {
                        asset: label, field: tag, requestedTicks: requestedTicks, actualTicks: outRes.actualTicks, lastMode: outRes.mode, reason: outRes.reason
                    });
                }
                return { ok: false, mode: outRes.mode, actualTicks: outRes.actualTicks, reason: outRes.reason };
            }
            return { ok: true, mode: outRes.mode, actualTicks: outRes.actualTicks };
        }

        prepareStill("FM_CARD_START", frontCardTicks, "cardStart", true);
        prepareStill("FM_CARD_END", endCardTicks, "cardEnd", true);

        /* ---- 4. layout (content stays where it is; title/overlay blocks sit on top of it) ---- */
        var movedClips = 0;
        var oldPrefixTicksLegacy = oldPrefixTicks;

        /* ================= MUTATION PHASE STARTS HERE ================= */

        /* ---- 5. remove managed clips without ripple ---- */
        var removedManaged = 0;
        for (var mi = 0; mi < scan.managed.length; mi++) {
            var m = scan.managed[mi];
            var remErr = null;
            try { m.item.remove(false, false); } catch (e2) { remErr = safeErrMsg(e2); }
            removedManaged++;
            if (remErr !== null) {
                warnings.push({ code: "REMOVE_EXCEPTION", message: "TrackItem.remove threw for " + m.name + ": " + remErr, details: { clip: m.name, track: m.trackLabel } });
            }
        }
        var afterRemove = scanSequence(seq, cfg);
        if (afterRemove.managed.length > 0) {
            var remain = [];
            for (var ri = 0; ri < afterRemove.managed.length; ri++) { remain.push({ name: afterRemove.managed[ri].name, track: afterRemove.managed[ri].trackLabel }); }
            throw new FajrError("REMOVE_FAILED", "Managed clips are still present after removal.", { remaining: remain, removedBefore: removedManaged });
        }
        if (afterRemove.content.length === 0) {
            throw new FajrError("EMPTY_CONTENT", "No content clips remain on the content track after removing managed clips.", { sequenceName: sequenceName, contentTrack: contentTrack });
        }
        var b1 = contentBounds(afterRemove.content);
        if (!b1.ok) {
            throw new FajrError("SCAN_FAILED", "Could not read the start/end of the content clips after removing managed clips.", { reason: b1.reason });
        }
        S = b1.startTicks;
        E = b1.endTicks;
        contentSpan = E - S;

        /* Layout (ticks) - mirrors the user's approved timeline:
           V4: FM_INTRO            [S, S+I]
               FM_OUTRO            [E, E+O+H]      (whole outro media: H head-handle + O real frames)
           V3: FM_CARD_START       [S, S+C1]       (sits under the intro; total C1 = 510f by default)
               gap 1               (frontGapFrames = 45f)
               FM_OVERLAY          [S+C1+G1, E-C2lead-G2]  (auto-stretched)
               gap 2               (endGapFrames = 45f)
               FM_CARD_END         [E-C2lead, E+O+H] (lead before the content end + under the whole outro)
           V1: content             [S, E]           (never moved)
           Ending: content ends at E; outro block runs [E, E+O+H]; sequence ends at E+O+H.
        */
        var introStartTicks = S;
        var frontCardStartTicks = S;
        var prefixTicks = frontCardTicks + frontGapTicks;
        var overlayStartTicks = S + prefixTicks;
        var overlayEndTicks = E - endCardLeadTicks - endGapTicks;
        var overlayTicks = overlayEndTicks - overlayStartTicks;
        var endCardStartTicks = E - endCardLeadTicks;
        var contentStartTicks = S;
        var contentEndTicks = E;
        var outroStartTicks = E;
        var totalTicks = outroStartTicks + effOutroTicks;

        /* Defensive guard: the pre-mutation validation already refused short content. */
        if (overlayTicks <= 0) {
            throw new FajrError("CONTENT_TOO_SHORT", "The content is too short to arrange the overlay between the two cards. No clips were changed.", {
                sequenceName: sequenceName, contentFrames: Math.floor(contentSpan / frameTicks), minimumContentFrames: minContentFrames,
                overlayFrames: 0, fps: fpsValue
            });
        }

        /* ---- 6. place managed clips (content is never moved) ----
           The old layout shifted the content to the right by the intro prefix and could fail
           with UNSUPPORTED_MOVE; the overlay layout no longer moves user clips at all. */
        var expected = [];
        var placedClips = {};

        function placeStrict(track, trackLabel, item, startTicks, tag, expectedTicks, lenient) {
            var r = placeClip(track, item, startTicks, tag, expectedTicks, frameTicks, lenient);
            if (r.ok) {
                expected.push({ tag: tag, track: trackLabel, trackIndex: (trackLabel === "title" ? titleTrack : overlayTrack), startTicks: startTicks, endTicks: startTicks + expectedTicks, lenient: !!lenient, placedOk: true });
                if (r.clip) { placedClips[tag] = r.clip; }
                return r;
            }
            if (lenient && r.lenientMismatch) {
                warnings.push({
                    code: "OVERLAY_DURATION_MISMATCH",
                    message: "FM_OVERLAY was placed but its duration does not match the expected overlay span.",
                    details: { expectedTicks: expectedTicks, actualTicks: r.actualDurationTicks, actualStartTicks: r.actualStartTicks, actualEndTicks: r.actualEndTicks }
                });
                expected.push({ tag: tag, track: trackLabel, trackIndex: (trackLabel === "title" ? titleTrack : overlayTrack), startTicks: startTicks, endTicks: startTicks + expectedTicks, lenient: true, placedOk: true });
                if (r.clip) { placedClips[tag] = r.clip; }
                return r;
            }
            throw new FajrError("PLACEMENT_FAILED", "Could not place " + tag + " on " + trackLabel + " track.", {
                tag: tag, trackLabel: trackLabel, reason: r.reason, message: r.message || null, returnValue: r.returnValue === undefined ? null : r.returnValue,
                expectedStartTicks: startTicks, expectedEndTicks: startTicks + expectedTicks,
                actualStartTicks: r.actualStartTicks === undefined ? null : r.actualStartTicks,
                actualEndTicks: r.actualEndTicks === undefined ? null : r.actualEndTicks
            });
        }

        /* V4 keeps only the intro and the outro. */
        if (effIntroTicks > 0) { placeStrict(titleTrackObj, "title", items.FM_INTRO, introStartTicks, "FM_INTRO", effIntroTicks, false); }

        /* V3 holds the whole card/overlay strip: cardStart -> gap1 -> overlay -> gap2 -> cardEnd. */
        if (frontCardTicks > 0) {
            /* cardStart and cardEnd may be the very same still file (one shared project item), so the
               source out point for THIS card is re-applied immediately before placing it. */
            prepareStill("FM_CARD_START", frontCardTicks, "cardStart", true);
            placeStrict(overlayTrackObj, "overlay", items.FM_CARD_START, frontCardStartTicks, "FM_CARD_START", frontCardTicks, false);
        }

        var overlayPlaced = false;
        var ovItem = items.FM_OVERLAY;
        setItemInPointZero(ovItem, frameTicks);
        var ovRes = setItemOutPointVerified(ovItem, overlayTicks, frameTicks);
        var ovLenient = false;
        if (!ovRes.ok) {
            ovLenient = true;
            warnings.push({
                code: "OVERLAY_OUTPOINT_NOT_SET",
                message: "The shared overlay source out point could not be set to the overlay span; the clip may be longer or shorter than intended.",
                details: { requestedTicks: overlayTicks, actualTicks: ovRes.actualTicks, lastMode: ovRes.mode, reason: ovRes.reason }
            });
        }
        placeStrict(overlayTrackObj, "overlay", ovItem, overlayStartTicks, "FM_OVERLAY", overlayTicks, ovLenient);
        overlayPlaced = true;

        if (endCardTicks > 0) {
            prepareStill("FM_CARD_END", endCardTicks, "cardEnd", true);
            placeStrict(overlayTrackObj, "overlay", items.FM_CARD_END, endCardStartTicks, "FM_CARD_END", endCardTicks, false);
        }

        if (effOutroTicks > 0) { placeStrict(titleTrackObj, "title", items.FM_OUTRO, outroStartTicks, "FM_OUTRO", effOutroTicks, false); }

        /* ---- 7. final verification scan (before transitions, which may adjust clip handles) ---- */
        var finalScan = scanSequence(seq, cfg);
        var problems = [];
        var ei;
        for (ei = 0; ei < expected.length; ei++) {
            var ex = expected[ei];
            var found = null;
            var dupes = 0;
            for (var k = 0; k < finalScan.clips.length; k++) {
                var rec = finalScan.clips[k];
                if (rec.tag === ex.tag && rec.type === "video" && rec.trackIndex === ex.trackIndex) { found = rec; dupes++; }
            }
            if (!found || found.startTicks === null || found.endTicks === null) {
                problems.push({ tag: ex.tag, problem: "missing", trackIndex: ex.trackIndex });
                continue;
            }
            if (ex.tag === "FM_OVERLAY" && ex.lenient) { continue; }
            var offStart = Math.abs(found.startTicks - ex.startTicks) > tol;
            var offEnd = Math.abs(found.endTicks - ex.endTicks) > tol;
            if (offStart || offEnd) {
                problems.push({ tag: ex.tag, problem: "position-mismatch", trackIndex: ex.trackIndex, expectedStartTicks: ex.startTicks, expectedEndTicks: ex.endTicks, actualStartTicks: found.startTicks, actualEndTicks: found.endTicks });
            }
        }
        var fBounds = finalScan.content.length > 0 ? contentBounds(finalScan.content) : { ok: false };
        if (!fBounds.ok || Math.abs(fBounds.startTicks - contentStartTicks) > tol || Math.abs(fBounds.endTicks - contentEndTicks) > tol) {
            problems.push({
                tag: "CONTENT", problem: "content-position-mismatch",
                expectedStartTicks: contentStartTicks, expectedEndTicks: contentEndTicks,
                actualStartTicks: fBounds.ok ? fBounds.startTicks : null, actualEndTicks: fBounds.ok ? fBounds.endTicks : null
            });
        }
        if (finalScan.occupiedTitle.length > 0 || finalScan.occupiedOverlay.length > 0) {
            problems.push({ tag: "TRACKS", problem: "non-managed-clips-on-title-or-overlay-track" });
        }
        if (problems.length > 0) {
            throw new FajrError("PLACEMENT_VERIFICATION_FAILED", "The arranged layout did not verify after placement.", { problems: problems });
        }

        /* ---- 8. Cross Dissolve transitions (~1 s) through the QE DOM ---- */
        var transitionResults = addArrangeTransitions(project, seq, placedClips, cfg, {
            titleTrack: titleTrack, overlayTrack: overlayTrack,
            frames: transitionFrames,
            intro: effIntroTicks > 0, cardStart: frontCardTicks > 0, overlay: overlayPlaced,
            cardEnd: endCardTicks > 0, outro: effOutroTicks > 0
        }, warnings);

        var summary = {
            sequenceName: safeStr(seq.name),
            subject: subject,
            prefixSeconds: prefixTicks / TICKS_PER_SECOND,
            contentStartSeconds: contentStartTicks / TICKS_PER_SECOND,
            contentEndSeconds: contentEndTicks / TICKS_PER_SECOND,
            totalSeconds: totalTicks / TICKS_PER_SECOND,
            frontCardStart: frontCardStartTicks / TICKS_PER_SECOND,
            endCardStart: endCardStartTicks / TICKS_PER_SECOND,
            outroStart: outroStartTicks / TICKS_PER_SECOND,
            introStart: introStartTicks / TICKS_PER_SECOND,
            overlayStartSeconds: overlayStartTicks / TICKS_PER_SECOND,
            contentClipCount: finalScan.content.length,
            removedManaged: removedManaged,
            movedClips: movedClips,
            transitionFrames: transitionFrames,
            transitions: transitionResults,
            /* extra diagnostics */
            layoutMode: "overlay-content",
            fps: fpsValue,
            frameTicks: frameTicks,
            prefixTicks: prefixTicks,
            contentSpanTicks: contentSpan,
            totalTicks: totalTicks,
            overlayTicks: overlayTicks,
            introTicks: effIntroTicks,
            frontCardTicks: frontCardTicks,
            frontGapTicks: frontGapTicks,
            endGapTicks: endGapTicks,
            endCardLeadTicks: endCardLeadTicks,
            endCardTicks: endCardTicks,
            outroTicks: effOutroTicks,
            outroHandleTicks: framesToTicks(outroSourceInFrames, frameTicks),
            minimumContentFrames: minContentFrames,
            oldPrefixTicks: oldPrefixTicksLegacy,
            deltaTicks: 0,
            introClamped: effIntroTicks < reqIntroTicks,
            outroClamped: effOutroTicks < reqOutroTicks
        };
        return { summary: summary, warnings: warnings };
    }

    /* ------------------------------------------------------------- *
     *  Action: exportSequence                                        *
     * ------------------------------------------------------------- */

    function actionExportSequence(payload) {
        var project = requireProject();
        var sequenceName = reqString(payload, "sequenceName", "INVALID_PAYLOAD", "payload.sequenceName");
        var outputPath = reqString(payload, "outputPath", "INVALID_PAYLOAD", "payload.outputPath");
        var presetPath = reqString(payload, "presetPath", "INVALID_PAYLOAD", "payload.presetPath");
        var workAreaType = 0;
        if (payload && hasOwn(payload, "workAreaType") && payload.workAreaType !== undefined && payload.workAreaType !== null) {
            workAreaType = Number(payload.workAreaType);
            if (isNaN(workAreaType) || (workAreaType !== 0 && workAreaType !== 1 && workAreaType !== 2)) {
                throw new FajrError("INVALID_PAYLOAD", "payload.workAreaType must be 0, 1 or 2.", { field: "workAreaType", value: String(payload.workAreaType) });
            }
        }
        var seq = findSequenceByName(project, sequenceName);
        if (!seq) {
            throw new FajrError("SEQUENCE_NOT_FOUND", "Sequence not found: " + sequenceName, { sequenceName: sequenceName });
        }
        if (!hasMethod(seq, "exportAsMediaDirect")) {
            throw new FajrError("UNSUPPORTED_EXPORT", "Sequence.exportAsMediaDirect is not available in this Premiere Pro version.", { sequenceName: sequenceName });
        }
        if (!fileOrFolderExists(presetPath)) {
            throw new FajrError("PRESET_NOT_FOUND", "Export preset (.epr) was not found.", { presetPath: presetPath });
        }
        var outDir = dirNameOf(outputPath);
        if (outDir && !fileOrFolderExists(outDir)) {
            throw new FajrError("OUTPUT_DIR_MISSING", "The output directory does not exist.", { outputPath: outputPath, outputDir: outDir });
        }

        var t0 = new Date().getTime();
        var res = null;
        var err = null;
        try { res = seq.exportAsMediaDirect(outputPath, presetPath, workAreaType); } catch (e) { err = safeErrMsg(e); }
        var elapsed = (new Date().getTime() - t0) / 1000;
        if (err !== null) {
            throw new FajrError("EXPORT_FAILED", "Premiere Pro raised an error while exporting the sequence: " + err, { sequenceName: sequenceName, outputPath: outputPath, elapsedSeconds: elapsed });
        }
        /* Live Premiere 22.2 returns the string "No Error" on a successful export instead of
           true. Accept true / 1 / "No Error" (case-insensitive), and treat undefined/null as
           inconclusive (judged by the output file below). Any other explicit value is a failure. */
        var resType = typeof res;
        var resOk = (res === true || res === 1);
        if (resType === "string" && res.replace(/^\s+|\s+$/g, "").toLowerCase() === "no error") { resOk = true; }
        if (res === undefined || res === null) { resOk = true; }
        if (!resOk) {
            throw new FajrError("EXPORT_FAILED", "Premiere Pro did not export the sequence (exportAsMediaDirect returned " + String(res) + ").", { sequenceName: sequenceName, outputPath: outputPath, result: String(res), elapsedSeconds: elapsed });
        }
        var outSize = -1;
        try {
            var outFile = new File(outputPath);
            if (outFile.exists) { outSize = Number(outFile.length); }
        } catch (eSize) { outSize = -1; }
        if (!fileOrFolderExists(outputPath) || !(outSize > 0)) {
            throw new FajrError("EXPORT_NO_OUTPUT", "Premiere Pro did not write a non-empty output file (exportAsMediaDirect returned " + String(res) + ").", { sequenceName: sequenceName, outputPath: outputPath, result: String(res), outputBytes: outSize, elapsedSeconds: elapsed });
        }
        return { sequenceName: safeStr(seq.name), outputPath: outputPath, elapsedSeconds: elapsed, workAreaType: workAreaType };
    }

    /* ------------------------------------------------------------- *
     *  Action: getSequenceSummary                                    *
     * ------------------------------------------------------------- */

    function actionGetSequenceSummary(payload) {
        var project = requireProject();
        var sequenceName = reqString(payload, "sequenceName", "INVALID_PAYLOAD", "payload.sequenceName");
        var seq = findSequenceByName(project, sequenceName);
        if (!seq) {
            throw new FajrError("SEQUENCE_NOT_FOUND", "Sequence not found: " + sequenceName, { sequenceName: sequenceName });
        }
        var vCount = 0;
        try { vCount = collCount(seq.videoTracks); } catch (e0) { vCount = 0; }
        var contentTrack = trackIndexFrom(payload, "contentTrack", 0, vCount, "contentTrack");
        var titleTrack = trackIndexFrom(payload, "titleTrack", 3, vCount, "titleTrack");
        var overlayTrack = trackIndexFrom(payload, "overlayTrack", 2, vCount, "overlayTrack");
        var cfg = { contentTrack: contentTrack, titleTrack: titleTrack, overlayTrack: overlayTrack };
        var scan = scanSequence(seq, cfg);
        var frameTicks = frameTicksFromTimebase((function () { try { return Number(seq.timebase); } catch (e1) { return NaN; } })(), 30);
        var clips = [];
        for (var i = 0; i < scan.clips.length; i++) {
            var r = scan.clips[i];
            clips.push({
                name: r.name,
                track: r.trackLabel,
                trackType: r.type,
                trackIndex: r.trackIndex,
                startSeconds: (r.startTicks === null) ? null : r.startTicks / TICKS_PER_SECOND,
                endSeconds: (r.endTicks === null) ? null : r.endTicks / TICKS_PER_SECOND,
                durationSeconds: (r.durationTicks === null) ? null : r.durationTicks / TICKS_PER_SECOND,
                startTicks: r.startTicks,
                endTicks: r.endTicks,
                managedTag: r.tag,
                isManaged: r.tag !== null,
                nodeId: r.nodeId
            });
        }
        var tracks = [];
        var gi;
        var groups = [
            { type: "video", coll: null, prefix: "V" },
            { type: "audio", coll: null, prefix: "A" }
        ];
        try { groups[0].coll = seq.videoTracks; } catch (e2) { groups[0].coll = null; }
        try { groups[1].coll = seq.audioTracks; } catch (e3) { groups[1].coll = null; }
        for (gi = 0; gi < groups.length; gi++) {
            var tc = collCount(groups[gi].coll);
            for (var ti = 0; ti < tc; ti++) {
                var tr = collGet(groups[gi].coll, ti);
                var cc = 0;
                var tname = "";
                try { cc = collCount(tr.clips); } catch (e4) { cc = 0; }
                try { tname = safeStr(tr.name); } catch (e5) { tname = ""; }
                tracks.push({ name: groups[gi].prefix + (ti + 1), trackType: groups[gi].type, trackIndex: ti, clipCount: cc, trackName: tname });
            }
        }
        return {
            sequence: {
                name: safeStr(seq.name),
                id: safeStr(seq.sequenceID),
                endSeconds: sequenceEndSeconds(seq),
                timebase: frameTicks,
                fps: TICKS_PER_SECOND / frameTicks,
                videoTrackCount: vCount,
                audioTrackCount: collCount(groups[1].coll)
            },
            arranged: scan.hasIntroOnTitle,
            hasManagedIntro: scan.hasIntroOnTitle,
            clips: clips,
            tracks: tracks
        };
    }

    /* ------------------------------------------------------------- *
     *  Action: resetProject                                          *
     * ------------------------------------------------------------- */

    /* Removes the sequences and bins created by Fajr Montage from the open project.
       Deletes only sequences listed in payload.sequenceNames (or arranged sequences that
       carry the managed FM_INTRO marker when no list is supplied), then deletes the
       managed root bin when it becomes empty. Exported MP4 files are never touched. */
    function actionResetProject(payload) {
        var project = requireProject();
        var titleTrack = 3;
        try { titleTrack = trackIndexFrom(payload, "titleTrack", 3, 9999, "titleTrack"); } catch (e0) { titleTrack = 3; }
        if (titleTrack < 0) { titleTrack = 3; }
        var wanted = {};
        var rawNames = payload ? payload.sequenceNames : null;
        var hasList = isArray(rawNames);
        if (hasList) {
            for (var wi = 0; wi < rawNames.length; wi++) {
                var wn = trimStr(safeStr(rawNames[wi]));
                if (wn !== "") { wanted[wn] = true; }
            }
        }
        /* Everything inside the managed root bin (lesson sequences, template sequences)
           belongs to the tool and is cleared by a reset. */
        var cfg = binCfg(payload ? payload.bins : null);
        var managedRoot = findChildBin(project.rootItem, cfg.root);
        if (managedRoot) {
            var inTree = collectBinSequenceNames(project, managedRoot, []);
            for (var ti = 0; ti < inTree.length; ti++) { wanted[inTree[ti]] = true; }
            hasList = true;
        }
        var deleted = [];
        var skipped = [];
        var warnings = [];
        var seqs = null;
        try { seqs = project.sequences; } catch (e1) { seqs = null; }
        var n = collCount(seqs);
        var list = [];
        var i;
        for (i = 0; i < n; i++) {
            var s = collGet(seqs, i);
            if (s) { list.push(s); }
        }
        for (i = 0; i < list.length; i++) {
            var seq = list[i];
            var name = safeStr(seq.name);
            var isManagedIntro = titleTrackIntroState(seq, titleTrack);
            var shouldDelete = (hasList && hasOwn(wanted, name)) || (!hasList && isManagedIntro) || isManagedIntro;
            if (!shouldDelete) { continue; }
            if (name.indexOf("_FM_TPL_") === 0) {
                skipped.push({ name: name, reason: "template" });
                continue;
            }
            var ok = false;
            var delErr = null;
            try {
                if (hasMethod(project, "deleteSequence")) { ok = project.deleteSequence(seq) !== false; }
            } catch (e2) { delErr = safeErrMsg(e2); }
            if (ok) { deleted.push(name); }
            else {
                skipped.push({ name: name, reason: delErr || "delete-failed" });
                warnings.push({ code: "SEQUENCE_DELETE_FAILED", message: "Sequence could not be deleted: " + name + (delErr ? " (" + delErr + ")" : ""), details: { sequence: name } });
            }
        }
        var deletedBins = [];
        managedRoot = findChildBin(project.rootItem, cfg.root);
        if (managedRoot) {
            /* Delete the managed root bin together with its remaining media/items. */
            if (tryDeleteBin(managedRoot, true)) { deletedBins.push(cfg.root); }
            else { warnings.push({ code: "BIN_DELETE_FAILED", message: "Managed root bin could not be deleted: " + cfg.root, details: { bin: cfg.root } }); }
        }
        return {
            deletedSequences: deleted,
            skippedSequences: skipped,
            deletedBins: deletedBins,
            remainingSequences: (function () { try { return collCount(project.sequences); } catch (e3) { return 0; } })(),
            warnings: warnings
        };
    }

    /* ------------------------------------------------------------- *
     *  Dispatch & transport                                          *
     * ------------------------------------------------------------- */

    var ACTIONS = {
        ping: actionPing,
        listSequences: actionListSequences,
        createSequence: actionCreateSequence,
        arrangeSequence: actionArrangeSequence,
        exportSequence: actionExportSequence,
        getSequenceSummary: actionGetSequenceSummary,
        resetProject: actionResetProject
    };

    function dispatch(req) {
        var action = (req && typeof req.action === "string") ? req.action : null;
        try {
            if (!action) { throw new FajrError("BAD_REQUEST", "Request.action is required.", null); }
            if (!hasOwn(ACTIONS, action)) {
                throw new FajrError("UNKNOWN_ACTION", "Unknown action: " + action, { action: action, knownActions: ACTION_NAMES });
            }
            var payload = (req.payload && typeof req.payload === "object" && !isArray(req.payload)) ? req.payload : {};
            var data = ACTIONS[action](payload);
            return { ok: true, action: action, hostVersion: HOST_VERSION, data: (data === undefined ? null : data) };
        } catch (e) {
            return { ok: false, action: action, hostVersion: HOST_VERSION, error: errPayload(e) };
        }
    }

    function handle(reqPath) {
        var rp;
        try { rp = String(reqPath); } catch (e) { return "ERR_BAD_REQUEST"; }
        if (rp === "") { return "ERR_BAD_REQUEST"; }
        var defaultResponsePath = rp + ".response.json";
        var text = readTextFile(rp);
        if (text === null) {
            writeTextFile(defaultResponsePath, FajrJson.stringify({
                ok: false, action: null, hostVersion: HOST_VERSION,
                error: { code: "REQUEST_READ_FAILED", message: "Could not read the request file.", details: { requestPath: rp } }
            }));
            return "ERR_READ";
        }
        var req = null;
        try { req = FajrJson.parse(text); } catch (e1) {
            writeTextFile(defaultResponsePath, FajrJson.stringify({
                ok: false, action: null, hostVersion: HOST_VERSION,
                error: { code: "BAD_REQUEST", message: "Request is not valid JSON: " + safeErrMsg(e1) }
            }));
            return "ERR_PARSE";
        }
        if (!req || typeof req !== "object" || isArray(req)) {
            writeTextFile(defaultResponsePath, FajrJson.stringify({
                ok: false, action: null, hostVersion: HOST_VERSION,
                error: { code: "BAD_REQUEST", message: "Request must be a JSON object." }
            }));
            return "ERR_BAD_REQUEST";
        }
        var responsePath = defaultResponsePath;
        if (typeof req.responsePath === "string" && trimStr(req.responsePath) !== "") {
            responsePath = req.responsePath;
        } else if (req.payload && typeof req.payload === "object" && typeof req.payload.responsePath === "string" && trimStr(req.payload.responsePath) !== "") {
            responsePath = req.payload.responsePath;
        }
        var resp = null;
        try { resp = dispatch(req); } catch (e2) {
            resp = { ok: false, action: (req && typeof req.action === "string") ? req.action : null, hostVersion: HOST_VERSION, error: errPayload(e2) };
        }
        if (!writeTextFile(responsePath, FajrJson.stringify(resp))) { return "ERR_WRITE"; }
        return "OK";
    }

    /* ------------------------------------------------------------- *
     *  Public surface                                                *
     * ------------------------------------------------------------- */

    return {
        VERSION: HOST_VERSION,
        TICKS_PER_SECOND: TICKS_PER_SECOND,
        MANAGED_TAGS: MANAGED_TAGS,
        ACTIONS: ACTION_NAMES,
        handle: handle,
        dispatch: dispatch,
        internals: {
            FajrJson: FajrJson,
            FajrError: FajrError,
            errPayload: errPayload,
            managedTag: managedTag,
            pathKey: pathKey,
            timeToTicks: timeToTicks,
            ticksToTime: ticksToTime,
            frameTicksFromTimebase: frameTicksFromTimebase,
            framesToTicks: framesToTicks,
            moveClipTo: moveClipTo,
            contentBounds: contentBounds,
            scanSequence: scanSequence,
            readTemplateIdsSidecar: readTemplateIdsSidecar
        }
    };
})();

if (typeof module !== "undefined" && module && module.exports) { module.exports = FajrHost; }
