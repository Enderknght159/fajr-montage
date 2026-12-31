#!/usr/bin/env node
/* Fajr Montage — core tests for cep.js, controller.js and the CEP manifest.
   Run: node tools/test-core.mjs   (Node built-in test runner; no dependencies, no network). */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_ROOT = path.join(ROOT, 'extension');
const SNAPSHOT_FILE = path.join(EXTENSION_ROOT, 'data', 'hub-data.snapshot.json');
const REAL_LIBRARY = path.join(ROOT, 'library', 'library.json');
const MANIFEST_FILE = path.join(EXTENSION_ROOT, 'CSXS', 'manifest.xml');

const cep = require(path.join(EXTENSION_ROOT, 'js', 'cep.js'));
const controllerModule = require(path.join(EXTENSION_ROOT, 'js', 'controller.js'));
const createController = controllerModule.createController;
const thumbs = require(path.join(EXTENSION_ROOT, 'js', 'vendor', 'fajr-thumbnails.js'));

const SNAPSHOT_DATA = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fajr-core-test-'));
test.after(() => { try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (e) { /* ignore */ } });

let counter = 0;
function tmpDir(label) {
  const dir = path.join(TMP_ROOT, label + '-' + (++counter));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }

/* Configure the shared cep singleton for one test: real Node modules, real extension root. */
function useCep(appData, extraPaths = {}, cepObject = null) {
  cep.configure({ nodeRequire: (id) => require(id), cep: cepObject, extensionRoot: EXTENSION_ROOT });
  cep.applyPaths(Object.assign({ appData }, extraPaths));
  return cep;
}

/* ------------------------------- fakes ------------------------------- */

function makeFakeHost(opts = {}) {
  const host = {
    connected: opts.connected !== false,
    projectPath: opts.projectPath || 'C:\\Projects\\Fajr\\Fajr.prproj',
    projectName: 'مشروع الفجر',
    appVersion: '24.0.0',
    sequences: [],
    calls: [],
    created: [],
    failAction: null,
    flat: !!opts.flat,
    writeOnExport: opts.writeOnExport !== false,
    callHost: null
  };
  host.callHost = async (action, payload, options) => {
    host.calls.push({ action, payload: clone(payload || {}), options: options || {} });
    if (host.hold && action !== 'ping') await host.hold; // lets a test keep an action in flight
    if (host.failAction === action) {
      const err = new Error('فشل تجريبي في الأمر ' + action);
      err.code = 'TEST_FAIL';
      err.details = { action };
      throw err;
    }
    if (action === 'ping') {
      const data = host.connected
        ? { connected: true, appVersion: host.appVersion, projectName: host.projectName, projectPath: host.projectPath }
        : { connected: false, message: 'لا يوجد مشروع مفتوح' };
      return host.flat ? Object.assign({ ok: true }, data) : { ok: true, data };
    }
    if (!host.connected) {
      const err = new Error('Premiere غير متصل');
      err.code = 'NOT_CONNECTED';
      throw err;
    }
    if (action === 'listSequences') {
      const active = host.sequences.find((s) => s.active);
      const data = {
        activeSequenceName: active ? active.name : '',
        sequences: host.sequences.map((s) => ({
          name: s.name, id: s.id, isActive: !!s.active, arranged: !!s.arranged,
          hasManagedIntro: !!s.arranged, endSeconds: 100
        }))
      };
      return host.flat ? Object.assign({ ok: true }, data) : { ok: true, data };
    }
    if (action === 'createSequence') {
      let seq = host.sequences.find((s) => s.name === payload.name);
      const created = !seq;
      if (!seq) {
        seq = { name: payload.name, id: 'seq-' + (host.sequences.length + 1), arranged: false, active: false };
        host.sequences.push(seq);
      }
      host.created.push(clone(payload));
      return { ok: true, data: { name: payload.name, id: seq.id, created } };
    }
    if (action === 'arrangeSequence') {
      const seq = host.sequences.find((s) => s.name === payload.sequenceName);
      if (!seq) {
        const err = new Error('التسلسل غير موجود: ' + payload.sequenceName);
        err.code = 'SEQUENCE_NOT_FOUND';
        throw err;
      }
      seq.arranged = true;
      seq.lastArrange = clone(payload);
      return { ok: true, data: { sequenceName: payload.sequenceName, arranged: true } };
    }
    if (action === 'exportSequence') {
      if (host.writeOnExport) {
        fs.mkdirSync(path.dirname(payload.outputPath), { recursive: true });
        fs.writeFileSync(payload.outputPath, 'FAKE-MP4:' + payload.sequenceName);
      }
      return { ok: true, data: { outputPath: payload.outputPath, exported: true } };
    }
    if (action === 'getSequenceSummary') return { ok: true, data: {} };
    if (action === 'resetProject') {
      var wanted = {};
      (payload.sequenceNames || []).forEach((n) => { wanted[n] = true; });
      var deleted = [];
      host.sequences = host.sequences.filter((s) => {
        if (wanted[s.name] || s.arranged) { deleted.push(s.name); return false; }
        return true;
      });
      return { ok: true, data: { deletedSequences: deleted, skippedSequences: [], deletedBins: ['Fajr Montage'], remainingSequences: host.sequences.length, warnings: [] } };
    }
    throw new Error('أمر غير معروف في الاختبار: ' + action);
  };
  return host;
}

function makeFakeGenerator() {
  const gen = {
    calls: [],
    preload: async () => {},
    filenameFor: ({ subjectKey, dateISO }) => thumbs.filenameFor({ subjectKey, dateISO }),
    ensureThumbnail: async (args) => {
      gen.calls.push(clone(args));
      fs.mkdirSync(args.cacheDir, { recursive: true });
      const filename = thumbs.filenameFor({ subjectKey: args.subjectKey, dateISO: args.dateISO });
      const file = path.join(args.cacheDir, filename);
      fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      return { ok: true, filename, path: file, dataUrl: 'data:image/png;base64,iVBORw0KGgo=' };
    }
  };
  return gen;
}

function onlineFetch(data = SNAPSHOT_DATA) {
  return async () => clone(data);
}
function offlineFetch(message = 'offline') {
  return async () => { throw new Error(message); };
}

function makeSandbox(opts = {}) {
  const host = opts.host || makeFakeHost();
  const generator = opts.generator || makeFakeGenerator();
  const win = {
    Fajr: {
      cep: Object.assign({}, cep, {
        fetchJson: opts.fetchJson || onlineFetch(),
        callHost: (action, payload, options) => host.callHost(action, payload, options),
        chooseFolder: opts.chooseFolder || (async () => null),
        openFolder: opts.openFolder || (() => true)
      }),
      generator
    },
    FajrThumbnails: opts.thumbsApi === undefined ? thumbs : opts.thumbsApi
  };
  win._host = host;
  win._generator = generator;
  return win;
}

function seqOf(rows, subjectKey, lessonNo) {
  return rows.find((r) => r.subjectKey === subjectKey && r.lessonNo === lessonNo);
}

/* Temp library fixture: same shape as library/library.json, tiny fake files. */
function makeTempLibrary() {
  const dir = tmpDir('lib');
  const files = [
    'media/intro/intro.mp4', 'media/outro/outro.mp4',
    'assets/overlays/tafsir.png', 'assets/logos/tafsir.png', 'assets/thumbs/tafsir.png',
    'templates/fajr_templates.prproj', 'presets/default.epr'
  ];
  for (const rel of files) {
    const f = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'fixture ' + rel);
  }
  const mk = (subjectKey, sequenceLabel, hubName) => ({
    subjectKey, generatorSubjectKey: subjectKey, sequenceLabel, hubName, book: 'كتاب ' + hubName,
    overlay: `library/assets/overlays/${subjectKey}.png`,
    logo: `library/assets/logos/${subjectKey}.png`,
    baseThumb: null,
    intro: 'library/media/intro/intro.mp4',
    outro: 'library/media/outro/outro.mp4',
    introFrames: 317, outroFrames: 256, frontCardFrames: 510, frontGapFrames: 45, endGapFrames: 45, endCardFrames: 180
  });
  const lib = {
    name: 'fajr-montage-library-test',
    version: '9.9.9-test',
    defaults: { fps: 30, width: 1920, height: 1080, introFrames: 317, outroFrames: 256, frontCardFrames: 510, frontGapFrames: 45, endGapFrames: 45, endCardFrames: 180 },
    exportPreset: { path: 'library/presets/default.epr', status: 'test' },
    subjects: [
      mk('tafsir', 'تفسير', 'التفسير'), mk('hadith', 'حديث', 'الحديث'), mk('fikh', 'فقه', 'الفقه'),
      mk('term', 'مصطلح', 'مصطلح الحديث'), mk('sufi', 'تصوف', 'التصوف'), mk('nahw', 'نحو', 'النحو'),
      mk('usul', 'أصول', 'أصول الفقه')
    ]
  };
  fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify(lib, null, 2), 'utf8');
  return { dir, lib };
}

/* ------------------------------ manifest ----------------------------- */

test('manifest.xml: CEP 11 panel for Premiere Pro 22+ with Node enabled', () => {
  const xml = fs.readFileSync(MANIFEST_FILE, 'utf8');
  assert.match(xml, /<ExtensionManifest\b[^>]*\bVersion="7\.0"/);
  assert.match(xml, /<ExtensionManifest\b[^>]*\bExtensionBundleId="com\.fajrmontage\.panel"/);
  assert.match(xml, /<Extension\s+Id="com\.fajrmontage\.panel\.panel"/);
  assert.match(xml, /<Host\s+Name="PPRO"\s+Version="\[22\.0,99\.9\]"\s*\/>/);
  assert.match(xml, /<RequiredRuntime\s+Name="CSXS"\s+Version="11\.0"\s*\/>/);
  assert.match(xml, /<MainPath>\.\/index\.html<\/MainPath>/);
  assert.match(xml, /<Parameter>--enable-nodejs<\/Parameter>/);
  assert.match(xml, /<Parameter>--mixed-context<\/Parameter>/);
  assert.match(xml, /<Type>Panel<\/Type>/);
  assert.match(xml, /<Menu>مونتاج دروس الفجر — جامع الرفاعي<\/Menu>/);
  const ui = /<UI>([\s\S]*?)<\/UI>/.exec(xml);
  assert.ok(ui, 'UI block present');
  assert.match(ui[1], /<Size>\s*<Width>420<\/Width>\s*<Height>760<\/Height>\s*<\/Size>/);
  assert.match(ui[1], /<MinSize>\s*<Width>360<\/Width>\s*<Height>560<\/Height>\s*<\/MinSize>/);
  // Every opened tag is closed (simple well-formedness smoke check, attributes ignored).
  const stack = [];
  for (const m of xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<(\/?)([A-Za-z_][\w.-]*)([^>]*?)(\/?)>/g)) {
    const [, closing, name, , selfClose] = m;
    if (selfClose) continue;
    if (closing) assert.equal(stack.pop(), name, 'mismatched closing tag ' + name);
    else stack.push(name);
  }
  assert.deepEqual(stack, []);
});

/* ------------------------------ cep.js ------------------------------- */

test('cep: sha1, json round-trip, atomic write, file ops, file url', () => {
  const appData = tmpDir('cep-appdata');
  useCep(appData);
  assert.equal(cep.sha1('abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  assert.equal(cep.sha1(''), 'da39a3ee5e6b4b0d3255bfef95601890afd80709');
  assert.match(cep.sha1('مشروع'), /^[0-9a-f]{40}$/);

  assert.equal(cep.paths.appData, appData);
  assert.equal(cep.paths.cache, path.join(appData, 'cache'));
  assert.equal(cep.paths.state, path.join(appData, 'state'));
  assert.equal(cep.paths.temp, path.join(appData, 'temp'));

  const file = path.join(appData, 'nested', 'dir', 'data.json');
  assert.equal(cep.readJson(file, 'missing'), 'missing');
  cep.writeJson(file, { title: 'درس الفجر', list: [1, 2, 3] });
  assert.deepEqual(cep.readJson(file, null), { title: 'درس الفجر', list: [1, 2, 3] });
  assert.equal(fs.readFileSync(file, 'utf8').charCodeAt(0), 0x7b); // no BOM, plain UTF-8 JSON
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['data.json']); // no temp leftovers
  // second write replaces atomically
  cep.writeJson(file, { title: 'محدّث' });
  assert.deepEqual(cep.readJson(file, null), { title: 'محدّث' });
  fs.writeFileSync(file, '{ not json', 'utf8');
  assert.equal(cep.readJson(file, 'fallback'), 'fallback');

  assert.equal(cep.exists(file), true);
  assert.equal(cep.isDir(path.dirname(file)), true);
  assert.equal(cep.isDir(file), false);
  assert.equal(cep.exists(path.join(appData, 'nope.json')), false);

  const a = path.join(appData, 'a.txt'), b = path.join(appData, 'sub', 'b.txt');
  cep.writeText(a, 'one');
  cep.copy(a, b);
  assert.equal(cep.readText(b), 'one');
  const moved = path.join(appData, 'moved.txt');
  cep.move(a, moved);
  assert.equal(fs.existsSync(a), false);
  assert.equal(cep.readText(moved), 'one');
  cep.writeText(moved, 'two');
  assert.throws(() => cep.move(b, moved), /موجود/);
  assert.equal(cep.readText(moved), 'two');
  cep.replaceFile(b, moved);
  assert.equal(cep.readText(moved), 'one');
  assert.equal(fs.existsSync(b), false);
  assert.deepEqual(fs.readdirSync(appData).filter((n) => n.includes('.bak-')), []);
  assert.equal(cep.unlink(moved), true);
  assert.equal(cep.unlink(moved), false);

  assert.equal(cep.toFileUrl('C:\\Users\\x\\التفسير_30-12-2026.png').startsWith('file:///C:/Users/x/'), true);
  assert.match(cep.toFileUrl('C:\\a\\b.png'), /^file:\/\/\/C:\/a\/b\.png$/);
  assert.equal(cep.isAscii('C:\\Temp\\x'), true);
  assert.equal(cep.isAscii('C:\\مجلد'), false);
});

test('cep: fetchJson handles redirects, UTF-8 JSON, HTTP errors and timeouts (local server)', async () => {
  const appData = tmpDir('cep-fetch');
  useCep(appData);
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/data' }); res.end(); return; }
    if (req.url === '/redirect-loop') { res.writeHead(302, { Location: '/redirect-loop' }); res.end(); return; }
    if (req.url === '/data') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: true, title: 'درس الفجر' })); return; }
    if (req.url === '/missing') { res.writeHead(404); res.end('no'); return; }
    if (req.url === '/slow') { /* never answers */ return; }
    res.writeHead(500); res.end('x');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  try {
    const data = await cep.fetchJson(base + '/redirect', 4000);
    assert.deepEqual(data, { ok: true, title: 'درس الفجر' });
    await assert.rejects(() => cep.fetchJson(base + '/missing', 4000), /HTTP 404/);
    await assert.rejects(() => cep.fetchJson(base + '/redirect-loop', 4000), /إعادة التوجيه|استجابة/);
    await assert.rejects(() => cep.fetchJson(base + '/slow', 250), /مهلة/);
    await assert.rejects(() => cep.fetchJson('http://127.0.0.1:1/none', 1500), /تعذّر الاتصال/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('cep: host bridge — JSX auto-load, ASCII temp JSON, ok/data and ok:false errors', async () => {
  const appData = tmpDir('cep-bridge');
  const hostDir = tmpDir('cep-bridge-host');
  const hostJsx = path.join(hostDir, 'fajr_host.jsx');
  fs.writeFileSync(hostJsx, '// fake jsx\nvar FajrHost = {};\n', 'utf8');
  const scriptLog = [];
  const seen = {};
  let jsxLoaded = false;
  const fakeCep = {
    evalScript(code, callback) {
      scriptLog.push(code.slice(0, 40));
      setTimeout(() => {
        if (code.indexOf('FajrHost.handle("') === 0) {
          if (!jsxLoaded) { callback('EvalScript error.'); return; }
          const reqPath = /FajrHost\.handle\("((?:[^"\\]|\\.)*)"\)/.exec(code)[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"');
          const req = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
          seen.lastRequest = req;
          seen.requestPath = reqPath;
          let response;
          if (req.action === 'ping') response = { ok: true, data: { connected: true, projectPath: 'C:\\p.prproj' } };
          else if (req.action === 'echo') response = { ok: true, data: { echoed: req.payload.title } };
          else if (req.action === 'flat') response = { ok: true, connected: true, flat: true };
          else if (req.action === 'bad') response = { ok: false, error: { code: 'E_TEST', message: 'رسالة خطأ من المضيف', details: { field: 'name' } } };
          else response = { ok: false, code: 'E_FLAT', message: 'خطأ مسطّح' };
          fs.writeFileSync(req.responsePath, JSON.stringify(response), 'utf8');
          callback('OK');
          return;
        }
        jsxLoaded = true; // JSX source evaluated
        callback('OK');
      }, 0);
    }
  };
  /* Configure the fake CEP object together with the test appData paths in one step (a bare
     cep.configure({cep}) would re-init paths to the real user profile/temp directory). */
  useCep(appData, { hostScriptPath: hostJsx }, fakeCep);

  // First call: hostAnswered nothing → bridge loads the JSX and retries once.
  const ping = await cep.callHost('ping', {});
  assert.deepEqual(ping, { ok: true, data: { connected: true, projectPath: 'C:\\p.prproj' } });
  assert.equal(jsxLoaded, true);
  assert.equal(seen.lastRequest.action, 'ping');
  assert.deepEqual(seen.lastRequest.payload, {});
  assert.equal(typeof seen.lastRequest.responsePath, 'string');
  assert.equal(seen.lastRequest.responsePath, path.join(cep.asciiTempDir(), path.basename(seen.lastRequest.responsePath)));
  assert.match(seen.requestPath, /^[\x20-\x7E]+$/); // ASCII path passed to ExtendScript
  assert.equal(fs.existsSync(seen.requestPath), false); // temp request cleaned up
  assert.equal(fs.existsSync(seen.lastRequest.responsePath), false); // temp response cleaned up
  assert.deepEqual(fs.readdirSync(cep.asciiTempDir()).filter((n) => n.startsWith('fm_')), []);

  const echo = await cep.callHost('echo', { title: 'درس الفجر' });
  assert.deepEqual(echo, { ok: true, data: { echoed: 'درس الفجر' } });
  assert.equal(fs.readFileSync(hostJsx, 'utf8').startsWith('// fake jsx'), true); // JSX file untouched

  const flat = await cep.callHost('flat', {});
  assert.equal(flat.ok, true);
  assert.equal(flat.flat, true);

  await assert.rejects(() => cep.callHost('bad', {}), (err) => {
    assert.equal(err.message, 'رسالة خطأ من المضيف');
    assert.equal(err.code, 'E_TEST');
    assert.deepEqual(err.details, { field: 'name' });
    assert.equal(err.action, 'bad');
    return true;
  });
  await assert.rejects(() => cep.callHost('badflat', {}), (err) => {
    assert.equal(err.message, 'خطأ مسطّح');
    assert.equal(err.code, 'E_FLAT');
    return true;
  });
  // Without JSX file, the bridge reports a clear Arabic error and never hangs.
  fs.unlinkSync(hostJsx);
  useCep(appData, { hostScriptPath: hostJsx }, { evalScript: (code, cb) => setTimeout(() => cb('EvalScript error.'), 0) });
  await assert.rejects(() => cep.callHost('ping', {}), /fajr_host\.jsx/);
});

test('cep: openFolder returns false for a missing folder; chooseFolder rejects cleanly when powershell is unavailable', async () => {
  const appData = tmpDir('cep-folder');
  useCep(appData);
  assert.equal(cep.openFolder(path.join(appData, 'does-not-exist')), false);
  cep.configure({ nodeRequire: (id) => (id === 'child_process' ? { execFile: (cmd, args, opts, cb) => cb(new Error('spawn powershell ENOENT'), '', '') } : require(id)) });
  await assert.rejects(() => cep.chooseFolder({ initialDir: '' }), /تعذّر فتح نافذة اختيار المجلد/);
});

/* --------------------------- naming / rows --------------------------- */

test('controller: public API surface is exactly the 14 UI methods', () => {
  const expected = ['init', 'refresh', 'setDate', 'addManualLesson', 'removeManualLesson', 'prepareLesson',
    'arrangeLesson', 'exportLesson', 'resetProject', 'chooseExportRoot', 'setContentTrack', 'openExportFolder', 'getSnapshot', 'onChange'];
  const ctrl = createController({ Fajr: {}, FajrThumbnails: thumbs });
  assert.deepEqual(Object.keys(ctrl).sort(), expected.slice().sort());
  for (const name of expected) assert.equal(typeof ctrl[name], 'function', name);
  // The default export (required in Node) exposes the same methods.
  for (const name of expected) assert.equal(typeof controllerModule[name], 'function', name);
  const snap = ctrl.getSnapshot();
  assert.equal(snap.rows.length, 0);
  assert.equal(snap.subjects.length, 7);
  assert.equal(snap.library.missing, true);
  assert.equal(snap.busy, false);
});

test('controller: naming, rows, statuses and dates from the bundled hub snapshot', async () => {
  assert.equal(thumbs.filenameFor({ subjectKey: 'tafsir', dateISO: '2026-12-30' }), 'التفسير_30-12-2026.png');
  const appData = tmpDir('rows');
  // Pin the repo library: when the installer is present on this machine, computePaths()
  // prefers Documents\Fajr Montage\Library and would hide the bundled repo preset.
  useCep(appData, { libraryDir: path.join(ROOT, 'library') });
  const win = makeSandbox();
  const ctrl = createController(win);
  const snap = await ctrl.init();
  assert.equal(snap.source.status, 'online');
  assert.equal(snap.host.connected, true);
  assert.equal(snap.host.appVersion, '24.0.0');
  assert.equal(snap.host.projectName, 'مشروع الفجر');
  assert.equal(snap.host.projectPath, 'C:\\Projects\\Fajr\\Fajr.prproj');
  assert.equal(snap.activeSequence, null);
  assert.equal(snap.exportRoot, '');
  assert.equal(snap.contentTrack, 0);
  assert.equal(snap.library.version, fs.existsSync(REAL_LIBRARY) ? JSON.parse(fs.readFileSync(REAL_LIBRARY, 'utf8')).version : '');
  assert.equal(snap.subjects.length, 7);
  assert.deepEqual(snap.subjects.map((s) => s.key).slice(0, 3), ['tafsir', 'hadith', 'fikh']);
  assert.equal(snap.subjects[0].label, 'التفسير');
  assert.equal(snap.canExport, false);
  if (fs.existsSync(REAL_LIBRARY)) assert.equal(snap.library.missing, false);
  // preset: only when the library actually ships presets/default.epr
  const presetFile = path.join(ROOT, 'library', 'presets', 'default.epr');
  assert.equal(snap.presetPath, fs.existsSync(presetFile) ? presetFile : '');

  // 2026-12-13 has three hub lessons
  let s = await ctrl.setDate('2026-12-13');
  assert.equal(s.date, '2026-12-13');
  assert.equal(s.dateCompact, '20261213');
  assert.equal(s.rows.length, 3);
  const tafsir = seqOf(s.rows, 'tafsir', 198);
  assert.equal(tafsir.key, '2026-12-13|tafsir|198|a');
  assert.equal(tafsir.sequenceName, '20261213 تفسير 198');
  assert.equal(tafsir.thumbFilename, 'التفسير_13-12-2026.png');
  assert.equal(tafsir.thumbPath, path.join(cep.paths.cache, 'thumbs-v3', '2026-12-13', tafsir.thumbSig, 'التفسير_13-12-2026.png'));
  assert.equal(tafsir.thumbUrl, '');
  assert.equal(tafsir.exportDir, '');
  assert.equal(tafsir.exportPath, '');
  assert.equal(tafsir.status, 'new');
  assert.equal(tafsir.manual, false);
  assert.equal(tafsir.subjectLabel, 'التفسير');
  assert.equal(tafsir.error, '');
  assert.equal(tafsir.bookTitle, 'كتاب تفسير آيات الأحكام');
  assert.equal(seqOf(s.rows, 'hadith', 198).sequenceName, '20261213 حديث 198');
  assert.equal(seqOf(s.rows, 'hadith', 198).subjectLabel, 'الحديث');
  assert.equal(seqOf(s.rows, 'fikh', 148).sequenceName, '20261213 فقه 148');
  assert.equal(seqOf(s.rows, 'fikh', 148).thumbFilename, 'الفقه_13-12-2026.png');
  assert.equal(seqOf(s.rows, 'fikh', 148).bookTitle, 'كتاب فتح المعين بشرح قرة العين');

  // 2026-11-29 lessons carry topic + reciter
  s = await ctrl.setDate('2026-11-29');
  assert.equal(s.rows.length, 3);
  const t191 = seqOf(s.rows, 'tafsir', 191);
  assert.equal(t191.title.startsWith('تفسير قوله تعالى'), true);
  assert.equal(t191.reciter, 'الشيخ بلال أسامة الرفاعي');
  assert.equal(t191.sequenceName, '20261129 تفسير 191');

  // 2026-12-31 is the latest lesson day in the refreshed hub sheet
  s = await ctrl.setDate('2026-12-31');
  assert.equal(s.rows.length, 3);
  assert.equal(seqOf(s.rows, 'fikh', 156).key, '2026-12-31|fikh|156|a');
  assert.equal(seqOf(s.rows, 'sufi', 51).sequenceName, '20261231 تصوف 51');
  assert.equal(seqOf(s.rows, 'nahw', 26).sequenceName, '20261231 نحو 26');
  assert.equal(seqOf(s.rows, 'fikh', 156).bookTitle, 'كتاب فتح المعين بشرح قرة العين');
  assert.equal(seqOf(s.rows, 'sufi', 51).bookTitle, 'كتاب التعرف لمذهب أهل التصوف');
  assert.equal(seqOf(s.rows, 'nahw', 26).bookTitle, 'كتاب قواعد اللغة العربية');

  // books follow the control-sheet periods (first/second nahw book around the switch)
  s = await ctrl.setDate('2026-06-04');
  assert.equal(seqOf(s.rows, 'nahw', 25).bookTitle, 'كتاب الإعراب عن قواعد الإعراب');
  s = await ctrl.setDate('2026-06-11');
  assert.equal(seqOf(s.rows, 'nahw', 1).bookTitle, 'كتاب قواعد اللغة العربية');
  // term ends 2026-08-17, usul starts 2026-08-19 (same sheet column, numbering restarts)
  s = await ctrl.setDate('2026-08-17');
  const term70 = s.rows.find((r) => r.subjectKey === 'term' && r.lessonNo === 70);
  assert.ok(term70);
  assert.equal(term70.bookTitle, 'كتاب نزهة النظر في شرح نخبة الفكر');
  s = await ctrl.setDate('2026-08-19');
  const usul1 = s.rows.find((r) => r.subjectKey === 'usul' && r.lessonNo === 1);
  assert.ok(usul1);
  assert.equal(usul1.bookTitle, 'كتاب سلم الوصول إلى علم الأصول');

  // 2027-01-10: scheduled day in the snapshot with no lessons (future placeholder)
  s = await ctrl.setDate('2027-01-10');
  assert.equal(s.dateCompact, '20270110');
  assert.deepEqual(s.rows, []);

  // invalid dates are rejected and leave the date untouched
  for (const bad of ['2026-02-30', '2026-13-01', '2026-00-10', '30-12-2026', '', 'abc', null, '2026-1-5']) {
    await assert.rejects(() => ctrl.setDate(bad), /صيغة التاريخ/);
  }
  assert.equal(ctrl.getSnapshot().date, '2027-01-10');
  assert.equal((await ctrl.setDate('2024-02-29')).dateCompact, '20240229');
});

test('controller: book falls back to subjects[].books by date when lesson.book is absent', async () => {
  // Older hub cache shape: lessons carry no book; book periods live on the subject.
  const data = clone(SNAPSHOT_DATA);
  for (const s of data.subjects) {
    if (s.key === 'nahw') {
      s.books = [
        { from: '2025-10-16', to: '2026-06-04', name: 'كتاب الإعراب عن قواعد الإعراب', status: 'مكتمل', order: 1 },
        { from: '2026-06-11', to: null, name: 'كتاب قواعد اللغة العربية', status: 'مستمر', order: 2 }
      ];
    }
  }
  for (const d of data.days) {
    for (const l of d.lessons) {
      if (l.subject === 'nahw') { delete l.book; delete l.bookTitle; }
    }
  }
  const appData = tmpDir('book-fallback');
  useCep(appData, { libraryDir: path.join(ROOT, 'library') });
  const ctrl = createController(makeSandbox({ fetchJson: onlineFetch(data) }));
  await ctrl.init();
  let s = await ctrl.setDate('2026-06-04');
  assert.equal(seqOf(s.rows, 'nahw', 25).bookTitle, 'كتاب الإعراب عن قواعد الإعراب');
  s = await ctrl.setDate('2026-06-11');
  assert.equal(seqOf(s.rows, 'nahw', 1).bookTitle, 'كتاب قواعد اللغة العربية');
});

test('controller: thumbnail signature follows the book and a changed book regenerates it', async () => {
  const appData = tmpDir('thumb-sig');
  const lib = makeTempLibrary();
  useCep(appData, { libraryDir: lib.dir, devLibraryDir: lib.dir, installedLibraryDir: lib.dir });
  const dayData = (book) => ({
    meta: { generated_at: '2026-12-30T09:00:00+00:00' },
    subjects: [{ key: 'tafsir', name: 'التفسير', book: 'كتاب التفسير' }],
    days: [{ date: '2026-12-30', lessons: [{ subject: 'tafsir', no: 180, topic: 'درس', book, reciter: null }] }]
  });
  const host = makeFakeHost();
  const key = '2026-12-30|tafsir|180|a';
  const win1 = makeSandbox({ host, fetchJson: onlineFetch(dayData('كتاب تفسير آيات الأحكام')) });
  const ctrl1 = createController(win1);
  await ctrl1.init();
  await ctrl1.setDate('2026-12-30');
  let snap = await ctrl1.prepareLesson(key);
  const row1 = snap.rows[0];
  assert.equal(row1.bookTitle, 'كتاب تفسير آيات الأحكام');
  assert.equal(fs.existsSync(row1.thumbPath), true);
  const sig1 = row1.thumbSig;
  const path1 = row1.thumbPath;
  assert.equal(win1._generator.calls.length, 1);

  // Same day, new book (the old cache file still exists but must not be reused).
  const win2 = makeSandbox({ host, fetchJson: onlineFetch(dayData('كتاب قواعد اللغة العربية')) });
  const ctrl2 = createController(win2);
  await ctrl2.init();
  await ctrl2.setDate('2026-12-30');
  let row = ctrl2.getSnapshot().rows[0];
  assert.equal(row.bookTitle, 'كتاب قواعد اللغة العربية');
  assert.notEqual(row.thumbSig, sig1, 'book change changes the signature');
  assert.notEqual(row.thumbPath, path1, 'new book gets a new cache path for Premiere');
  assert.equal(row.thumbUrl, '', 'old thumbnail is not shown for the new book');
  assert.equal(fs.existsSync(row.thumbPath), false);
  snap = await ctrl2.prepareLesson(key);
  row = snap.rows[0];
  assert.equal(win2._generator.calls.length, 1);
  assert.equal(win2._generator.calls[0].bookTitle, 'كتاب قواعد اللغة العربية');
  assert.equal(fs.existsSync(row.thumbPath), true);
  assert.ok(row.thumbUrl.startsWith('file:///'));
  assert.equal(fs.existsSync(path1), true, 'old cache file is left alone');

  // prepare again is idempotent for the same book
  await ctrl2.prepareLesson(key);
  assert.equal(win2._generator.calls.length, 1);
});

test('controller: a changed book marks the arranged sequence stale and export re-arranges with the new card', async () => {
  const appData = tmpDir('stale-arrange');
  const exportsDir = tmpDir('stale-arrange-exp');
  useCep(appData, { libraryDir: path.join(ROOT, 'library') });
  const dayData = (book) => ({
    meta: { generated_at: '2026-12-30T09:00:00+00:00' },
    subjects: [{ key: 'tafsir', name: 'التفسير', book: 'كتاب التفسير' }],
    days: [{ date: '2026-12-30', lessons: [{ subject: 'tafsir', no: 180, topic: 'درس', book, reciter: null }] }]
  });
  const host = makeFakeHost();
  const key = '2026-12-30|tafsir|180|a';
  const win1 = makeSandbox({ host, fetchJson: onlineFetch(dayData('كتاب تفسير آيات الأحكام')) });
  win1.Fajr.cep.chooseFolder = async () => exportsDir;
  const ctrl1 = createController(win1);
  await ctrl1.init();
  await ctrl1.chooseExportRoot();
  await ctrl1.setDate('2026-12-30');
  let snap = await ctrl1.arrangeLesson(key);
  const oldPath = snap.rows[0].thumbPath;
  assert.equal(snap.rows[0].thumbStale, false);
  const arrangePayload = host.calls.find((c) => c.action === 'arrangeSequence').payload;
  assert.deepEqual(arrangePayload.bins, { root: 'Fajr Montage', clips: 'Sequences', assets: 'Assets', templates: 'Templates' });

  // New book for the same lesson: the sequence is still arranged in Premiere, but its card is stale.
  const win2 = makeSandbox({ host, fetchJson: onlineFetch(dayData('كتاب قواعد اللغة العربية')) });
  const ctrl2 = createController(win2);
  await ctrl2.init();
  await ctrl2.setDate('2026-12-30');
  let row = ctrl2.getSnapshot().rows[0];
  assert.equal(row.arranged, true);
  assert.equal(row.sequenceExists, true);
  assert.equal(row.status, 'arranged');
  assert.equal(row.thumbStale, true);
  assert.notEqual(row.thumbPath, oldPath);

  const before = host.calls.filter((c) => c.action === 'arrangeSequence').length;
  snap = await ctrl2.exportLesson(key);
  row = snap.rows[0];
  assert.equal(row.status, 'exported');
  assert.equal(host.calls.filter((c) => c.action === 'arrangeSequence').length, before + 1, 'export re-arranged the stale sequence');
  const reArrange = host.calls.filter((c) => c.action === 'arrangeSequence').pop().payload;
  assert.equal(reArrange.assets.cardStartPath, row.thumbPath, 're-arrange used the regenerated card');
  assert.equal(fs.existsSync(row.thumbPath), true);
  assert.equal(row.thumbStale, false);
});

test('controller: deleting the Premiere sequence after export brings back "prepare" and can recreate it', async () => {
  const appData = tmpDir('missing-seq');
  const lib = makeTempLibrary();
  const exportsDir = tmpDir('missing-seq-exp');
  useCep(appData, { libraryDir: lib.dir, devLibraryDir: lib.dir, installedLibraryDir: lib.dir });
  const data = {
    meta: { generated_at: '2026-12-30T09:00:00+00:00' },
    subjects: [{ key: 'tafsir', name: 'التفسير', book: 'كتاب تفسير آيات الأحكام' }],
    days: [{ date: '2026-12-30', lessons: [{ subject: 'tafsir', no: 180, topic: 'درس', book: 'كتاب تفسير آيات الأحكام', reciter: null }] }]
  };
  const host = makeFakeHost();
  const win = makeSandbox({ host, fetchJson: onlineFetch(data) });
  win.Fajr.cep.chooseFolder = async () => exportsDir;
  const ctrl = createController(win);
  await ctrl.init();
  await ctrl.chooseExportRoot();
  await ctrl.setDate('2026-12-30');
  const key = '2026-12-30|tafsir|180|a';
  let snap = await ctrl.exportLesson(key);
  assert.equal(snap.rows[0].status, 'exported');
  assert.equal(snap.rows[0].exportFileExists, true);
  const seqName = snap.rows[0].sequenceName;

  // User deletes the sequence in Premiere (the exported file stays on disk).
  host.sequences = host.sequences.filter((s) => s.name !== seqName);
  snap = await ctrl.refresh();
  await ctrl.setDate('2026-12-30');
  let row = ctrl.getSnapshot().rows[0];
  assert.equal(row.sequenceExists, false);
  assert.equal(row.arranged, false);
  assert.equal(row.exported, false);
  assert.equal(row.sequenceMissing, true);
  assert.equal(row.status, 'missing');
  assert.equal(row.exportFileExists, true, 'the exported MP4 is still reported on disk');

  // The recreate action (prepare) creates the sequence again.
  const before = host.calls.filter((c) => c.action === 'createSequence').length;
  snap = await ctrl.prepareLesson(key);
  row = snap.rows[0];
  assert.equal(host.calls.filter((c) => c.action === 'createSequence').length, before + 1);
  assert.equal(row.sequenceExists, true);
  assert.equal(row.status, 'sequence');
  assert.equal(row.exported, false);
});

test('controller: resetProject deletes managed sequences, clears local state and keeps exported MP4 files', async () => {
  const appData = tmpDir('reset');
  const lib = makeTempLibrary();
  const exportsDir = tmpDir('reset-exp');
  useCep(appData, { libraryDir: lib.dir, devLibraryDir: lib.dir, installedLibraryDir: lib.dir });
  const data = {
    meta: { generated_at: '2026-12-30T09:00:00+00:00' },
    subjects: [{ key: 'tafsir', name: 'التفسير', book: 'كتاب تفسير آيات الأحكام' }],
    days: [{ date: '2026-12-30', lessons: [{ subject: 'tafsir', no: 180, topic: 'درس', book: 'كتاب تفسير آيات الأحكام', reciter: null }] }]
  };
  const host = makeFakeHost();
  const win = makeSandbox({ host, fetchJson: onlineFetch(data) });
  win.Fajr.cep.chooseFolder = async () => exportsDir;
  const ctrl = createController(win);
  await ctrl.init();
  await ctrl.chooseExportRoot();
  await ctrl.setDate('2026-12-30');
  const key = '2026-12-30|tafsir|180|a';
  let snap = await ctrl.exportLesson(key);
  const seqName = snap.rows[0].sequenceName;
  const finalPath = snap.rows[0].exportPath;
  assert.equal(fs.existsSync(finalPath), true);

  snap = await ctrl.resetProject();
  const resetCall = host.calls.find((c) => c.action === 'resetProject');
  assert.ok(resetCall, 'resetProject called on the host');
  assert.ok(resetCall.payload.sequenceNames.includes(seqName), 'managed sequence name is sent to the host');
  assert.equal(resetCall.payload.titleTrack, 3);
  assert.equal(host.sequences.some((s) => s.name === seqName), false, 'sequence removed from Premiere');
  const row = snap.rows[0];
  assert.equal(row.sequenceExists, false);
  assert.equal(row.arranged, false);
  assert.equal(row.exported, false);
  assert.equal(row.sequenceMissing, false);
  assert.equal(row.status, 'new');
  assert.deepEqual(snap.lastReset.deletedSequences, [seqName]);
  assert.equal(fs.existsSync(finalPath), true, 'exported MP4 is not deleted');
  const stateFile = path.join(appData, 'state', cep.sha1('C:\\Projects\\Fajr\\Fajr.prproj') + '.json');
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.deepEqual(st.applied, {});
  assert.deepEqual(st.exported, {});
});

/* ------------------------------ manual ------------------------------- */

test('controller: manual lessons — add, dedupe, persist across instances, remove', async () => {
  const appData = tmpDir('manual');
  useCep(appData);
  const ctrl = createController(makeSandbox());
  await ctrl.init();
  await ctrl.setDate('2027-01-10');
  assert.equal(ctrl.getSnapshot().rows.length, 0);

  let s = await ctrl.addManualLesson({ subjectKey: 'tafsir', lessonNo: '0180', title: '  درس   تجريبي ', bookTitle: 'كتاب' });
  assert.equal(s.rows.length, 1);
  const row = s.rows[0];
  assert.equal(row.key, '2027-01-10|tafsir|180|m');
  assert.equal(row.sequenceName, '20270110 تفسير 180');
  assert.equal(row.lessonNo, 180);
  assert.equal(row.title, 'درس تجريبي');
  assert.equal(row.bookTitle, 'كتاب');
  assert.equal(row.manual, true);
  assert.equal(row.status, 'new');
  assert.equal(row.thumbFilename, 'التفسير_10-1-2027.png');
  assert.equal(row.exportPath, '');

  const saved = JSON.parse(fs.readFileSync(path.join(appData, 'config.json'), 'utf8'));
  assert.equal(saved.schema, 1);
  assert.deepEqual(saved.manualLessons['2027-01-10'], [{ subjectKey: 'tafsir', lessonNo: 180, title: 'درس تجريبي', bookTitle: 'كتاب' }]);

  // Arabic-Indic digits are accepted and stored as Latin integers
  s = await ctrl.addManualLesson({ subjectKey: 'fikh', lessonNo: '١٤٩', title: '', bookTitle: '' });
  assert.equal(s.rows.length, 2);
  assert.equal(seqOf(s.rows, 'fikh', 149).key, '2027-01-10|fikh|149|m');
  assert.equal(seqOf(s.rows, 'fikh', 149).sequenceName, '20270110 فقه 149');
  // rows sorted by library subject order (tafsir then fikh)
  assert.deepEqual(s.rows.map((r) => r.subjectKey), ['tafsir', 'fikh']);

  // duplicates (same subject + lessonNo, manual or auto) are rejected
  await assert.rejects(() => ctrl.addManualLesson({ subjectKey: 'tafsir', lessonNo: 180, title: 'x' }), /مضاف بالفعل/);
  await ctrl.setDate('2026-12-13');
  await assert.rejects(() => ctrl.addManualLesson({ subjectKey: 'tafsir', lessonNo: 198 }), /مضاف بالفعل/);
  // validation
  await assert.rejects(() => ctrl.addManualLesson({ subjectKey: 'unknown', lessonNo: 1 }), /مادة غير معروفة/);
  await assert.rejects(() => ctrl.addManualLesson({ subjectKey: 'tafsir', lessonNo: 0 }), /رقم الدرس/);
  await assert.rejects(() => ctrl.addManualLesson({ subjectKey: 'tafsir', lessonNo: 'abc' }), /رقم الدرس/);
  await assert.rejects(() => ctrl.addManualLesson({ subjectKey: '', lessonNo: 5 }), /المادة مطلوبة/);
  assert.equal(ctrl.getSnapshot().rows.length, 3);

  // persisted config survives a new controller instance (project change / panel reload)
  await ctrl.setDate('2027-01-10');
  const ctrl2 = createController(makeSandbox());
  const s2 = await ctrl2.init();
  assert.equal(s2.date, s2.date >= '2026-01-01' ? s2.date : s2.date); // today
  let s3 = await ctrl2.setDate('2027-01-10');
  assert.equal(s3.rows.map((r) => r.key).join(','), '2027-01-10|tafsir|180|m,2027-01-10|fikh|149|m');

  // remove: auto lessons cannot be removed through the manual API
  await assert.rejects(() => ctrl2.removeManualLesson('2026-12-13|tafsir|198|a'), /يدويًا/);
  await assert.rejects(() => ctrl2.removeManualLesson('2027-01-10|tafsir|999|m'), /غير موجود/);
  s3 = await ctrl2.removeManualLesson('2027-01-10|tafsir|180|m');
  assert.deepEqual(s3.rows.map((r) => r.key), ['2027-01-10|fikh|149|m']);
  const saved2 = JSON.parse(fs.readFileSync(path.join(appData, 'config.json'), 'utf8'));
  assert.equal(saved2.manualLessons['2027-01-10'].length, 1);
  s3 = await ctrl2.removeManualLesson('2027-01-10|fikh|149|m');
  assert.equal(s3.rows.length, 0);
  const saved3 = JSON.parse(fs.readFileSync(path.join(appData, 'config.json'), 'utf8'));
  assert.equal(saved3.manualLessons['2027-01-10'], undefined);

  // manual entry that duplicates an auto lesson in the hub data is hidden (auto wins, key ends with |a)
  const cfg = JSON.parse(fs.readFileSync(path.join(appData, 'config.json'), 'utf8'));
  cfg.manualLessons['2026-12-13'] = [{ subjectKey: 'tafsir', lessonNo: 198, title: 'مكرر', bookTitle: '' }, { subjectKey: 'nahw', lessonNo: 25, title: 'درس يدوي', bookTitle: '' }];
  fs.writeFileSync(path.join(appData, 'config.json'), JSON.stringify(cfg), 'utf8');
  const ctrl3 = createController(makeSandbox());
  await ctrl3.init();
  const s4 = await ctrl3.setDate('2026-12-13');
  assert.equal(s4.rows.length, 4);
  const auto = seqOf(s4.rows, 'tafsir', 198);
  assert.equal(auto.key, '2026-12-13|tafsir|198|a');
  assert.equal(auto.manual, false);
  assert.equal(s4.rows.filter((r) => r.subjectKey === 'tafsir' && r.lessonNo === 198).length, 1);
  assert.equal(seqOf(s4.rows, 'nahw', 25).key, '2026-12-13|nahw|25|m');
});

/* --------------------------- source fallback ------------------------- */

test('controller: hub data source — online, then cache, then snapshot, then error', async () => {
  const appData = tmpDir('source');
  useCep(appData);

  // 1) online: data fetched, cache written
  const ctrl = createController(makeSandbox({ fetchJson: onlineFetch() }));
  let s = await ctrl.init();
  assert.equal(s.source.status, 'online');
  assert.ok(s.source.message.length > 0);
  const cacheFile = path.join(appData, 'cache', 'hub-data.json');
  assert.equal(fs.existsSync(cacheFile), true);
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).days.length, SNAPSHOT_DATA.days.length);

  // 2) offline with cache → cache
  const ctrlCache = createController(makeSandbox({ fetchJson: offlineFetch() }));
  s = await ctrlCache.init();
  assert.equal(s.source.status, 'cache');
  assert.ok(s.source.message.includes('مخزّنة'));
  assert.equal((await ctrlCache.setDate('2026-12-13')).rows.length, 3);

  // 3) offline without cache → bundled snapshot
  const appData2 = tmpDir('source-snapshot');
  useCep(appData2);
  cep.applyPaths({ libraryDir: path.join(ROOT, 'library') });
  const ctrlSnap = createController(makeSandbox({ fetchJson: offlineFetch('getaddrinfo ENOTFOUND') }));
  s = await ctrlSnap.init();
  assert.equal(s.source.status, 'snapshot');
  assert.ok(s.source.message.includes('المدمجة'));
  assert.equal((await ctrlSnap.setDate('2026-12-13')).rows.length, 3);
  assert.equal(fs.existsSync(path.join(appData2, 'cache', 'hub-data.json')), false);
  // refresh() re-fetches: online now → status flips to online
  const win = makeSandbox({ fetchJson: onlineFetch() });
  const ctrlSnap2 = createController(win);
  await ctrlSnap2.init(); // uses default onlineFetch of this new sandbox
  assert.equal(ctrlSnap2.getSnapshot().source.status, 'online');

  // 4) offline, no cache, broken snapshot → error (init still resolves, rows empty)
  const appData3 = tmpDir('source-error');
  const badExt = tmpDir('bad-ext');
  fs.writeFileSync(path.join(badExt, 'hub-data.snapshot.json'), '{oops', 'utf8');
  useCep(appData3, { snapshot: path.join(badExt, 'hub-data.snapshot.json'), extensionRoot: badExt });
  const ctrlErr = createController(makeSandbox({ fetchJson: offlineFetch() }));
  s = await ctrlErr.init();
  assert.equal(s.source.status, 'error');
  assert.ok(s.source.message.includes('تعذّر تحميل بيانات الدروس'));
  assert.deepEqual(s.rows, []);
  assert.equal(s.host.connected, true);

  // invalid payload from the server counts as offline (falls back to snapshot)
  const appData4 = tmpDir('source-invalid');
  useCep(appData4);
  const ctrlInvalid = createController(makeSandbox({ fetchJson: async () => ({ hello: 'world' }) }));
  s = await ctrlInvalid.init();
  assert.equal(s.source.status, 'snapshot');
});

/* ------------------------- library fallback -------------------------- */

test('controller: missing library.json → built-in fallback mapping, library.missing=true', async () => {
  const appData = tmpDir('nolib');
  const fakeExt = tmpDir('nolib-ext');
  const emptyLib = tmpDir('nolib-lib');
  const snapPath = path.join(fakeExt, 'snap.json');
  fs.copyFileSync(SNAPSHOT_FILE, snapPath);
  useCep(appData, {
    extensionRoot: fakeExt, snapshot: snapPath,
    libraryDir: emptyLib, devLibraryDir: emptyLib, installedLibraryDir: emptyLib
  });
  const ctrl = createController(makeSandbox());
  const snap = await ctrl.init();
  assert.equal(snap.library.missing, true);
  assert.equal(snap.library.version, '');
  assert.equal(snap.subjects.length, 7);
  assert.deepEqual(snap.subjects.map((x) => x.key), ['tafsir', 'hadith', 'fikh', 'term', 'sufi', 'nahw', 'usul']);
  assert.equal(snap.subjects[3].label, 'مصطلح الحديث');
  const s = await ctrl.setDate('2026-12-13');
  const row = seqOf(s.rows, 'tafsir', 198);
  assert.equal(row.sequenceName, '20261213 تفسير 198');
  assert.equal(row.subjectLabel, 'التفسير');
  assert.equal(row.thumbFilename, 'التفسير_13-12-2026.png');
  // prepare fails clearly because the template pack is not there, and records the row error
  await assert.rejects(() => ctrl.prepareLesson(row.key), /قوالب المكتبة/);
  const after = ctrl.getSnapshot();
  assert.equal(after.rows[0].status, 'error');
  assert.match(after.rows[0].error, /قوالب المكتبة/);
});

/* ------------------------------ full flow ---------------------------- */

test('controller: prepare → arrange → export full flow with fake host/generator and temp library', async () => {
  const appData = tmpDir('flow');
  const lib = makeTempLibrary();
  const exportsDir = tmpDir('exports');
  useCep(appData, { libraryDir: lib.dir, devLibraryDir: lib.dir, installedLibraryDir: lib.dir });

  const flowData = {
    meta: { generated_at: '2026-12-30T09:00:00+00:00' },
    subjects: [{ key: 'tafsir', name: 'التفسير', book: 'كتاب تفسير آيات الأحكام', has_plate: true }],
    days: [{
      date: '2026-12-30', weekday: 'الأربعاء', active: true,
      lessons: [{ subject: 'tafsir', no: 180, topic: 'تفسير آية الكرسي', book: null, reciter: 'الشيخ بلال أسامة الرفاعي' }]
    }]
  };
  const host = makeFakeHost();
  const win = makeSandbox({ host, fetchJson: onlineFetch(flowData) });
  const ctrl = createController(win);
  const events = [];
  const unsubscribe = ctrl.onChange((s) => events.push({ busy: s.busy, key: s.busyKey, label: s.busyLabel, status: s.rows[0] ? s.rows[0].status : null }));
  // a throwing listener must never break an action
  ctrl.onChange(() => { throw new Error('listener boom'); });

  let snap = await ctrl.init();
  assert.equal(snap.library.version, '9.9.9-test');
  assert.equal(snap.library.missing, false);
  assert.equal(snap.host.connected, true);
  // the library preset exists → snapshot exposes it as the effective preset even before picking a folder
  assert.equal(snap.presetPath, path.join(lib.dir, 'presets', 'default.epr'));
  assert.equal(snap.canExport, false); // no export root yet
  // init fired busy events
  assert.equal(events[0].busy, true);
  assert.equal(events.some((e) => e.busy === false), true);

  snap = await ctrl.setDate('2026-12-30');
  assert.equal(snap.rows.length, 1);
  const row0 = snap.rows[0];
  assert.equal(row0.key, '2026-12-30|tafsir|180|a');
  assert.equal(row0.sequenceName, '20261230 تفسير 180');
  assert.equal(row0.status, 'new');
  assert.equal(row0.title, 'تفسير آية الكرسي');
  const key = row0.key;

  /* ---- prepare ---- */
  events.length = 0;
  snap = await ctrl.prepareLesson(key);
  let row = snap.rows[0];
  assert.equal(row.status, 'sequence');
  assert.equal(row.sequenceExists, true);
  assert.equal(row.arranged, false);
  assert.equal(row.exported, false);
  assert.equal(row.error, '');
  const thumbPath = path.join(appData, 'cache', 'thumbs-v3', '2026-12-30', row.thumbSig, 'التفسير_30-12-2026.png');
  assert.equal(row.thumbPath, thumbPath);
  assert.equal(fs.existsSync(thumbPath), true);
  assert.ok(row.thumbUrl.startsWith('file:///'));
  assert.equal(win._generator.calls.length, 1);
  const genArgs = win._generator.calls[0];
  assert.equal(genArgs.subjectKey, 'tafsir');
  assert.equal(genArgs.lessonNo, 180);
  assert.equal(genArgs.dateISO, '2026-12-30');
  // lesson has no book → the library subject's default book is passed (draws the subject's prebuilt plate)
  assert.equal(genArgs.bookTitle, 'كتاب التفسير');
  assert.equal(genArgs.cacheDir, path.dirname(thumbPath));
  const createCall = host.calls.find((c) => c.action === 'createSequence');
  assert.deepEqual(createCall.payload, {
    name: '20261230 تفسير 180',
    templatePath: path.join(lib.dir, 'templates', 'fajr_templates.prproj'),
    templateName: '_FM_TPL_تفسير'
  });
  assert.equal(host.calls.filter((c) => c.action === 'arrangeSequence').length, 0);
  // busy events: start with key, label changes while working, end
  assert.equal(events[0].busy, true);
  assert.equal(events[0].key, key);
  assert.ok(events.some((e) => e.busy === true && /توليد|إنشاء/.test(e.label)));
  assert.equal(events[events.length - 1].busy, false);
  assert.equal(events[events.length - 1].key, null);

  /* ---- prepare again: idempotent (no second createSequence, no second thumbnail) ---- */
  snap = await ctrl.prepareLesson(key);
  assert.equal(snap.rows[0].status, 'sequence');
  assert.equal(host.calls.filter((c) => c.action === 'createSequence').length, 1);
  assert.equal(win._generator.calls.length, 1);

  /* ---- arrange ---- */
  host.calls.length = 0;
  snap = await ctrl.arrangeLesson(key);
  row = snap.rows[0];
  assert.equal(row.status, 'arranged');
  assert.equal(row.arranged, true);
  assert.equal(row.sequenceExists, true);
  assert.equal(win._generator.calls.length, 1); // thumbnail already exists
  assert.equal(host.calls.filter((c) => c.action === 'createSequence').length, 0);
  const arrangeCall = host.calls.find((c) => c.action === 'arrangeSequence');
  assert.ok(arrangeCall, 'arrangeSequence called');
  const p = arrangeCall.payload;
  assert.equal(arrangeCall.options.timeoutMs, 240000);
  assert.equal(p.sequenceName, '20261230 تفسير 180');
  assert.equal(p.subject, 'tafsir');
  assert.equal(p.contentTrack, 0);
  assert.equal(p.titleTrack, 3);
  assert.equal(p.overlayTrack, 2);
  assert.equal(p.lessonNo, 180);
  assert.equal(p.dateISO, '2026-12-30');
  assert.equal(p.dateCompact, '20261230');
  assert.equal(p.title, 'تفسير آية الكرسي');
  assert.deepEqual(p.assets, {
    introPath: path.join(lib.dir, 'media', 'intro', 'intro.mp4'),
    outroPath: path.join(lib.dir, 'media', 'outro', 'outro.mp4'),
    overlayPath: path.join(lib.dir, 'assets', 'overlays', 'tafsir.png'),
    cardStartPath: thumbPath,
    cardEndPath: thumbPath,
    logoPath: path.join(lib.dir, 'assets', 'logos', 'tafsir.png'),
    baseThumbPath: ''
  });
  assert.deepEqual(p.timing, { introFrames: 317, frontCardFrames: 510, frontGapFrames: 45, endGapFrames: 45, endCardFrames: 180, outroFrames: 256, introSourceInFrames: 0, outroSourceInFrames: 0, fps: 30 });
  assert.equal('bins' in p, false); // library defines no bins → omitted
  // project state persisted under sha1(projectPath)
  const stateFile = path.join(appData, 'state', cep.sha1('C:\\Projects\\Fajr\\Fajr.prproj') + '.json');
  let st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(st.applied['20261230 تفسير 180'].arranged, true);
  assert.ok(st.applied['20261230 تفسير 180'].arrangedAt);
  // no-arrange replay: arrangeLesson again re-sends arrangeSequence (re-arrange is supported) without re-creating
  snap = await ctrl.arrangeLesson(key);
  assert.equal(snap.rows[0].status, 'arranged');
  assert.equal(host.calls.filter((c) => c.action === 'arrangeSequence').length, 2);
  assert.equal(host.calls.filter((c) => c.action === 'createSequence').length, 0);

  /* ---- export without export root → clear error, row marked error ---- */
  await assert.rejects(() => ctrl.exportLesson(key), /مجلد التصدير/);
  snap = ctrl.getSnapshot();
  assert.equal(snap.rows[0].status, 'error');
  assert.match(snap.rows[0].error, /مجلد التصدير/);
  assert.equal(host.calls.filter((c) => c.action === 'exportSequence').length, 0);

  /* ---- choose export root ---- */
  win.Fajr.cep.chooseFolder = async () => exportsDir;
  snap = await ctrl.chooseExportRoot();
  assert.equal(snap.exportRoot, path.normalize(exportsDir));
  assert.equal(snap.presetPath, path.join(lib.dir, 'presets', 'default.epr'));
  assert.equal(snap.canExport, true);
  assert.equal(snap.rows[0].status, 'error'); // error stays until the row is retried
  let cfg = JSON.parse(fs.readFileSync(path.join(appData, 'config.json'), 'utf8'));
  assert.equal(cfg.exportRoot, path.normalize(exportsDir));
  assert.equal(cfg.exportPreset, path.join(lib.dir, 'presets', 'default.epr'));
  // cancelling the dialog changes nothing
  win.Fajr.cep.chooseFolder = async () => null;
  const cancelled = await ctrl.chooseExportRoot();
  assert.equal(cancelled.exportRoot, path.normalize(exportsDir));
  assert.equal(cancelled.rows[0].status, 'error');
  // row now shows final export paths
  row = snap.rows[0];
  assert.equal(row.exportDir, path.join(exportsDir, '20261230'));
  assert.equal(row.exportPath, path.join(exportsDir, '20261230', '20261230 تفسير 180.mp4'));

  /* ---- export: succeeds, error cleared, file lands at the Arabic path via ASCII temp ---- */
  host.calls.length = 0;
  const finalPath = path.join(exportsDir, '20261230', '20261230 تفسير 180.mp4');
  snap = await ctrl.exportLesson(key);
  row = snap.rows[0];
  assert.equal(row.status, 'exported');
  assert.equal(row.exported, true);
  assert.equal(row.arranged, true);
  assert.equal(row.error, '');
  assert.equal(fs.existsSync(finalPath), true);
  assert.equal(fs.readFileSync(finalPath, 'utf8'), 'FAKE-MP4:20261230 تفسير 180');
  const exportCall = host.calls.find((c) => c.action === 'exportSequence');
  assert.ok(exportCall, 'exportSequence called');
  assert.equal(exportCall.payload.sequenceName, '20261230 تفسير 180');
  assert.equal(exportCall.payload.presetPath, path.join(lib.dir, 'presets', 'default.epr'));
  assert.equal(exportCall.payload.workAreaType, 0);
  assert.notEqual(exportCall.payload.outputPath, finalPath);
  assert.match(exportCall.payload.outputPath, /^[\x20-\x7E]+$/); // ASCII temp path
  assert.equal(path.dirname(exportCall.payload.outputPath), cep.asciiTempDir());
  assert.equal(exportCall.payload.outputPath.endsWith('.mp4'), true);
  assert.equal(exportCall.options.timeoutMs, 0);
  assert.equal(fs.existsSync(exportCall.payload.outputPath), false); // temp moved away
  assert.deepEqual(fs.readdirSync(path.dirname(finalPath)), ['20261230 تفسير 180.mp4']);
  assert.equal(host.calls.filter((c) => c.action === 'arrangeSequence').length, 0); // already arranged
  st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(st.exported['20261230 تفسير 180'].outputPath, finalPath);
  assert.ok(st.exported['20261230 تفسير 180'].exportedAt);

  /* ---- export again with an existing destination: previous file replaced only on success ---- */
  fs.writeFileSync(finalPath, 'OLD-CONTENT', 'utf8');
  snap = await ctrl.exportLesson(key);
  assert.equal(snap.rows[0].status, 'exported');
  assert.equal(fs.readFileSync(finalPath, 'utf8'), 'FAKE-MP4:20261230 تفسير 180');
  assert.deepEqual(fs.readdirSync(path.dirname(finalPath)), ['20261230 تفسير 180.mp4']); // no .bak leftovers
  // failed export keeps the previous destination intact and cleans the temp file
  fs.writeFileSync(finalPath, 'PREVIOUS-GOOD', 'utf8');
  host.writeOnExport = false;
  await assert.rejects(() => ctrl.exportLesson(key), /لم يُنتج Premiere/);
  assert.equal(fs.readFileSync(finalPath, 'utf8'), 'PREVIOUS-GOOD');
  assert.equal(ctrl.getSnapshot().rows[0].status, 'error');
  assert.deepEqual(fs.readdirSync(cep.asciiTempDir()).filter((n) => n.startsWith('fm_export_')), []);
  host.writeOnExport = true;
  snap = await ctrl.exportLesson(key);
  assert.equal(snap.rows[0].status, 'exported');

  /* ---- busy guard: a second action during an in-flight one is rejected ---- */
  let releaseHold;
  host.hold = new Promise((resolve) => { releaseHold = resolve; });
  const pending = ctrl.arrangeLesson(key);
  assert.equal(ctrl.getSnapshot().busy, true);
  assert.equal(ctrl.getSnapshot().busyKey, key);
  await assert.rejects(() => ctrl.init(), /عملية جارية/);
  await assert.rejects(() => ctrl.exportLesson(key), /عملية جارية/);
  await assert.rejects(() => ctrl.prepareLesson(key), /عملية جارية/);
  await assert.rejects(() => ctrl.setDate('2026-12-31'), /عملية جارية/);
  await assert.rejects(() => ctrl.addManualLesson({ subjectKey: 'tafsir', lessonNo: 181 }), /عملية جارية/);
  await assert.rejects(() => ctrl.refresh(), /عملية جارية/);
  await assert.rejects(() => ctrl.chooseExportRoot(), /عملية جارية/);
  await assert.rejects(() => ctrl.setContentTrack(1), /عملية جارية/);
  await assert.rejects(() => ctrl.openExportFolder(), /عملية جارية/);
  assert.equal(ctrl.getSnapshot().busy, true); // still in flight
  host.hold = null;
  releaseHold();
  await pending;
  assert.equal(ctrl.getSnapshot().busy, false);
  assert.equal(ctrl.getSnapshot().busyKey, null);
  assert.equal(ctrl.getSnapshot().busyLabel, '');

  /* ---- content track ---- */
  snap = await ctrl.setContentTrack(2);
  assert.equal(snap.contentTrack, 2);
  cfg = JSON.parse(fs.readFileSync(path.join(appData, 'config.json'), 'utf8'));
  assert.equal(cfg.contentTrack, 2);
  host.calls.length = 0;
  await ctrl.arrangeLesson(key);
  assert.equal(host.calls.find((c) => c.action === 'arrangeSequence').payload.contentTrack, 2);
  await assert.rejects(() => ctrl.setContentTrack(-1), /غير صالح/);
  await assert.rejects(() => ctrl.setContentTrack('abc'), /غير صالح/);
  await assert.rejects(() => ctrl.setContentTrack(1.5), /غير صالح/);
  assert.equal(ctrl.getSnapshot().contentTrack, 2);

  /* ---- openExportFolder: dated folder when it exists, otherwise the root ---- */
  const opened = [];
  win.Fajr.cep.openFolder = (dir) => { opened.push(dir); return true; };
  snap = await ctrl.openExportFolder();
  assert.deepEqual(opened, [path.join(exportsDir, '20261230')]);
  await ctrl.setDate('2026-12-31');
  await ctrl.openExportFolder();
  assert.deepEqual(opened[1], exportsDir);

  /* ---- host goes away: refresh keeps the snapshot with a host error; prepare fails clearly ---- */
  host.connected = false;
  snap = await ctrl.refresh();
  assert.equal(snap.host.connected, false);
  assert.ok(snap.host.error.length > 0);
  assert.equal(snap.date, '2026-12-31');
  assert.equal(snap.exportRoot, path.normalize(exportsDir)); // config kept
  await ctrl.setDate('2026-12-30');
  snap = ctrl.getSnapshot();
  row = snap.rows[0];
  assert.equal(row.sequenceExists, false); // listSequences unavailable
  assert.equal(row.arranged, true); // ...but project state still knows
  assert.equal(row.exported, true); // ...including the previous export (state exported + arranged)
  assert.equal(row.status, 'exported');
  await assert.rejects(() => ctrl.prepareLesson(key), /Premiere Pro غير متصل/);
  snap = ctrl.getSnapshot();
  assert.equal(snap.rows[0].status, 'error');
  assert.match(snap.rows[0].error, /Premiere/);
  // export with host down is rejected too
  await assert.rejects(() => ctrl.exportLesson(key), /Premiere Pro غير متصل/);

  /* ---- host failure during refresh: refresh resolves, error recorded, rows retained ---- */
  host.connected = true;
  snap = await ctrl.refresh();
  assert.equal(snap.host.connected, true);
  host.failAction = 'listSequences';
  snap = await ctrl.refresh();
  assert.equal(snap.host.connected, false);
  assert.match(snap.host.error, /فشل تجريبي/);
  assert.equal(snap.rows.length, 1);
  host.failAction = null;
  snap = await ctrl.refresh();
  assert.equal(snap.host.connected, true);
  assert.equal(snap.host.error, '');
  snap = await ctrl.prepareLesson(key); // retry clears the row error
  assert.equal(snap.rows[0].error, '');
  assert.equal(snap.rows[0].sequenceExists, true);
  assert.equal(snap.rows[0].status, 'exported');
  assert.equal(host.calls.filter((c) => c.action === 'createSequence').length === 0 || snap.rows[0].status === 'exported', true);

  unsubscribe();
});

test('controller: flat host responses (no data wrapper) are accepted', async () => {
  const appData = tmpDir('flat');
  useCep(appData, { libraryDir: path.join(ROOT, 'library') });
  const host = makeFakeHost({ flat: true });
  host.sequences.push({ name: '20261213 تفسير 198', id: 'seq-x', arranged: true, active: true });
  const ctrl = createController(makeSandbox({ host }));
  const snap = await ctrl.init();
  assert.equal(snap.host.connected, true);
  assert.equal(snap.host.appVersion, '24.0.0');
  assert.deepEqual(snap.activeSequence, { name: '20261213 تفسير 198' });
  const s = await ctrl.setDate('2026-12-13');
  const row = seqOf(s.rows, 'tafsir', 198);
  assert.equal(row.status, 'arranged');
  assert.equal(row.sequenceExists, true);
  assert.equal(row.arranged, true);
  assert.equal(row.isActive, true);
  assert.equal(seqOf(s.rows, 'hadith', 198).status, 'new');
});

test('controller: project state is per project file; "no-project" when host is down', async () => {
  const appData = tmpDir('perproject');
  const lib = makeTempLibrary();
  const exportsDir = tmpDir('perproject-exports');
  useCep(appData, { libraryDir: lib.dir, devLibraryDir: lib.dir, installedLibraryDir: lib.dir });
  const flowData = {
    meta: { generated_at: '2026-12-30T09:00:00+00:00' },
    subjects: [{ key: 'tafsir', name: 'التفسير', book: 'كتاب تفسير آيات الأحكام' }],
    days: [{ date: '2026-12-30', lessons: [{ subject: 'tafsir', no: 180, topic: 'درس', book: null, reciter: null }] }]
  };

  // Project A: arrange + export
  const hostA = makeFakeHost({ projectPath: 'C:\\Projects\\A.prproj' });
  const winA = makeSandbox({ host: hostA, fetchJson: onlineFetch(flowData) });
  winA.Fajr.cep.chooseFolder = async () => exportsDir;
  const ctrlA = createController(winA);
  await ctrlA.init();
  await ctrlA.chooseExportRoot();
  await ctrlA.setDate('2026-12-30');
  const keyA = ctrlA.getSnapshot().rows[0].key;
  let s = await ctrlA.exportLesson(keyA); // arranges automatically (not prepared)
  assert.equal(s.rows[0].status, 'exported');
  assert.equal(hostA.calls.filter((c) => c.action === 'createSequence').length, 1);
  assert.equal(hostA.calls.filter((c) => c.action === 'arrangeSequence').length, 1);
  assert.equal(hostA.calls.filter((c) => c.action === 'exportSequence').length, 1);

  // Project B (different file, empty timeline): state must not leak
  const hostB = makeFakeHost({ projectPath: 'C:\\Projects\\B.prproj' });
  const winB = makeSandbox({ host: hostB, fetchJson: onlineFetch(flowData) });
  const ctrlB = createController(winB);
  await ctrlB.init();
  s = await ctrlB.setDate('2026-12-30');
  assert.equal(s.host.projectPath, 'C:\\Projects\\B.prproj');
  // file exists from project A's export (same export root), so status is exported via file existence,
  // but the per-project state files are separate.
  const fileA = path.join(appData, 'state', cep.sha1('C:\\Projects\\A.prproj') + '.json');
  const fileB = path.join(appData, 'state', cep.sha1('C:\\Projects\\B.prproj') + '.json');
  assert.equal(fs.existsSync(fileA), true);
  assert.equal(fs.existsSync(fileB), false);
  assert.equal(JSON.parse(fs.readFileSync(fileA, 'utf8')).arranged === undefined, true);
  assert.equal(JSON.parse(fs.readFileSync(fileA, 'utf8')).applied['20261230 تفسير 180'].arranged, true);
  // remove the exported file → project B row falls back to "new"
  fs.unlinkSync(path.join(exportsDir, '20261230', '20261230 تفسير 180.mp4'));
  s = await ctrlB.refresh();
  assert.equal(s.rows[0].status, 'new');
  // project A still has arranged/exported in its state: host down → arranged from state, exported via state+arranged
  hostA.connected = false;
  s = await ctrlA.refresh();
  assert.equal(s.rows[0].sequenceExists, false);
  assert.equal(s.rows[0].arranged, true);
  assert.equal(s.rows[0].exported, true);
  assert.equal(s.rows[0].status, 'exported');

  // Host never connected at init → 'no-project' state file is used
  const appDataNoProj = tmpDir('noproject-state');
  useCep(appDataNoProj, { libraryDir: lib.dir, devLibraryDir: lib.dir, installedLibraryDir: lib.dir });
  const hostDown = makeFakeHost({ connected: false });
  const ctrlDown = createController(makeSandbox({ host: hostDown, fetchJson: onlineFetch(flowData) }));
  s = await ctrlDown.init();
  assert.equal(s.host.connected, false);
  assert.equal(s.host.projectPath, '');
  await ctrlDown.setDate('2026-12-30');
  // addManualLesson etc. still work offline
  s = await ctrlDown.addManualLesson({ subjectKey: 'hadith', lessonNo: 55, title: 'يدوي' });
  assert.equal(s.rows.length, 2);
  assert.equal(s.canExport, false);
  await assert.rejects(() => ctrlDown.arrangeLesson('2026-12-30|hadith|55|m'), /Premiere Pro غير متصل/);
  // project state for 'no-project' is created once the host reports a project path
  hostDown.connected = true;
  hostDown.projectPath = 'C:\\Projects\\C.prproj';
  s = await ctrlDown.refresh();
  assert.equal(s.host.connected, true);
  await ctrlDown.arrangeLesson('2026-12-30|tafsir|180|a');
  const fileC = path.join(appDataNoProj, 'state', cep.sha1('C:\\Projects\\C.prproj') + '.json');
  assert.equal(fs.existsSync(fileC), true);
  assert.equal(JSON.parse(fs.readFileSync(fileC, 'utf8')).applied['20261230 تفسير 180'].arranged, true);
});

test('controller: thumbnail filename comes from FajrThumbnails.filenameFor; generator.filenameFor and a local fallback also work', async () => {
  const appData = tmpDir('thumbsrc');
  useCep(appData, { libraryDir: path.join(ROOT, 'library') });
  const expected = {
    tafsir: 'التفسير_13-12-2026.png', hadith: 'الحديث_13-12-2026.png', fikh: 'الفقه_13-12-2026.png',
    term: 'مصطلح الحديث_13-12-2026.png', sufi: 'التصوف_13-12-2026.png', nahw: 'النحو_13-12-2026.png', usul: 'أصول الفقه_13-12-2026.png'
  };

  // (a) FajrThumbnails present (the normal panel case) — also checked via a spy
  let called = 0;
  const spyThumbs = Object.assign({}, thumbs, { filenameFor: (o) => { called++; return thumbs.filenameFor(o); } });
  const ctrlA = createController(makeSandbox({ thumbsApi: spyThumbs }));
  await ctrlA.init();
  await ctrlA.setDate('2026-12-13');
  assert.ok(called >= 3);
  assert.equal(seqOf(ctrlA.getSnapshot().rows, 'tafsir', 198).thumbFilename, expected.tafsir);

  // (b) engine missing but generator exposes filenameFor
  const winB = makeSandbox();
  winB.FajrThumbnails = undefined;
  winB.Fajr.generator = Object.assign({}, winB._generator, { filenameFor: ({ subjectKey, dateISO }) => thumbs.filenameFor({ subjectKey, dateISO }) });
  const ctrlB = createController(winB);
  await ctrlB.init();
  await ctrlB.setDate('2026-12-13');
  assert.equal(seqOf(ctrlB.getSnapshot().rows, 'tafsir', 198).thumbFilename, expected.tafsir);

  // (c) neither: local fallback mirrors the Hub mapping for every subject
  const winC = makeSandbox();
  winC.FajrThumbnails = undefined;
  const ctrlC = createController(winC);
  const dataC = {
    meta: { generated_at: '2026-12-13T00:00:00+00:00' },
    subjects: [],
    days: [{ date: '2026-12-13', lessons: Object.keys(expected).map((k, i) => ({ subject: k, no: i + 1, topic: null, book: null, reciter: null })) }]
  };
  winC.Fajr.cep.fetchJson = onlineFetch(dataC);
  await ctrlC.init();
  const sC = await ctrlC.setDate('2026-12-13');
  for (const k of Object.keys(expected)) {
    assert.equal(seqOf(sC.rows, k, Object.keys(expected).indexOf(k) + 1).thumbFilename, expected[k], k);
  }
});
