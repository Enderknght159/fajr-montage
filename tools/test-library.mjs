#!/usr/bin/env node
/* Fajr Montage — self-checks for the asset library, the vendored thumbnail engine and the
   CEP generator bridge. Run: node tools/test-library.mjs   (Node >= 20, built-ins only) */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildVendorSource, DEFAULT_HUB } from './sync-hub.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const abs = (rel) => path.join(ROOT, rel);
const read = (rel) => fs.readFileSync(abs(rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));
const exists = (rel) => typeof rel === 'string' && rel.length > 0 && fs.existsSync(abs(rel));
const lib = readJson('library/library.json');

const EXPECTED_KEYS = ['tafsir', 'hadith', 'fikh', 'term', 'sufi', 'nahw', 'usul'];
const EXPECTED_LABELS = {
  tafsir: 'تفسير', hadith: 'حديث', fikh: 'فقه', term: 'مصطلح', sufi: 'تصوف', nahw: 'نحو', usul: 'أصول',
};
const BASE_THUMB_KEYS = ['tafsir', 'hadith', 'fikh', 'term'];
const FORBIDDEN_EXT = new Set(['.psd', '.xlsx', '.drp', '.lnk', '.ini', '.tmp', '.log']);
const VENDOR_REL = 'extension/js/vendor/fajr-thumbnails.js';
const GENERATOR_REL = 'extension/js/generator.js';
const isPng = (buf) => buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
const isWebp = (buf) => buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, base, out);
    else out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/'), size: fs.statSync(full).size });
  }
  return out;
}

function fmtBytes(n) {
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

function ffprobe(file) {
  const r = spawnSync('ffprobe', [
    '-v', 'error', '-count_frames',
    '-show_entries', 'format=duration,size:stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,nb_read_frames,pix_fmt,sample_rate,channels',
    '-of', 'json', abs(file),
  ], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  return JSON.parse(r.stdout);
}

function findFfprobe() {
  const r = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' });
  return !r.error && r.status === 0;
}

/* ------------------------------------------------------------------ */
/* library.json                                                       */
/* ------------------------------------------------------------------ */

test('library.json: metadata, versions and timing defaults', () => {
  assert.equal(lib.name, 'fajr-montage-library');
  assert.match(lib.version, /^\d+\.\d+\.\d+$/);
  assert.match(lib.generatorVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(lib.generator.version, lib.generatorVersion);
  assert.equal(lib.generator.name, 'fajr-thumbnails');
  assert.equal(lib.generator.vendor, VENDOR_REL);
  assert.equal(lib.generator.api, GENERATOR_REL);
  assert.equal(lib.generator.assetsBase, 'extension/assets/generator');
  assert.equal(lib.exportPreset.path, 'library/presets/default.epr');
  assert.equal(lib.exportPreset.status, 'ready');
  assert.deepEqual(lib.bins, { root: 'Fajr Montage', clips: 'Sequences', assets: 'Assets', templates: 'Templates' });
  assert.ok(fs.existsSync(path.join(ROOT, 'library/presets/default.epr')), 'library/presets/default.epr must exist');

  assert.deepEqual(
    {
      fps: lib.defaults.fps, width: lib.defaults.width, height: lib.defaults.height,
      introFrames: lib.defaults.introFrames, outroFrames: lib.defaults.outroFrames,
      frontCardFrames: lib.defaults.frontCardFrames, frontGapFrames: lib.defaults.frontGapFrames,
      endGapFrames: lib.defaults.endGapFrames, endCardFrames: lib.defaults.endCardFrames,
    },
    { fps: 30, width: 1920, height: 1080, introFrames: 317, outroFrames: 256, frontCardFrames: 510, frontGapFrames: 45, endGapFrames: 45, endCardFrames: 180 }
  );
  assert.equal(lib.defaults.introSource.inSec, 0);
  assert.ok(Math.abs(lib.defaults.introSource.outSec - 10.566667) < 1e-4);
  assert.ok(Math.abs(lib.defaults.outroSource.inSec - 12.266667) < 1e-4);
  assert.ok(Math.abs(lib.defaults.outroSource.outSec - 20.8) < 1e-4);
});

test('subjects: all 7 hub keys mapped exactly', () => {
  const keys = lib.subjects.map((s) => s.subjectKey);
  assert.deepEqual(keys, EXPECTED_KEYS);
  for (const s of lib.subjects) {
    assert.equal(s.sequenceLabel, EXPECTED_LABELS[s.subjectKey], `sequenceLabel for ${s.subjectKey}`);
    assert.equal(s.generatorSubjectKey, s.subjectKey, `generatorSubjectKey for ${s.subjectKey}`);
    assert.equal(s.introFrames, 317);
    assert.equal(s.outroFrames, 256);
    assert.equal(s.frontCardFrames, 510);
    assert.equal(s.frontGapFrames, 45);
    assert.equal(s.endGapFrames, 45);
    assert.equal(s.endCardFrames, 180);
    assert.ok(BASE_THUMB_KEYS.includes(s.subjectKey) ? typeof s.baseThumb === 'string' : s.baseThumb === null,
      `baseThumb availability for ${s.subjectKey}`);
    assert.ok(s.overlay.endsWith(`/overlays/${s.subjectKey}.png`));
    assert.ok(s.logo.endsWith(`/logos/${s.subjectKey}.png`));
    assert.ok(s.book && s.book.length > 5, `book title for ${s.subjectKey}`);
  }
  const hubSubjects = readJson('library/hub-data/app-data.json').subjects;
  assert.deepEqual(hubSubjects.map((s) => s.key), EXPECTED_KEYS, 'hub data snapshot keys');
});

test('assets: every file referenced by library.json exists and is valid', () => {
  const paths = [];
  paths.push(['media.original.path', lib.media.original.path]);
  paths.push(['media.intro.path', lib.media.intro.path]);
  paths.push(['media.outro.path', lib.media.outro.path]);
  paths.push(['hubData.path', lib.hubData.path]);
  paths.push(['generator.vendor', lib.generator.vendor]);
  paths.push(['generator.api', lib.generator.api]);
  for (const f of lib.generator.fonts) paths.push(['generator.fonts ' + f, `${lib.generator.assetsBase}/${f}`]);
  for (const [k, p] of Object.entries(lib.generator.plates)) paths.push(['generator.plates ' + k, `${lib.generator.assetsBase}/${p}`]);
  paths.push(['generator.baseImage', `${lib.generator.assetsBase}/${lib.generator.baseImage}`]);
  for (const s of lib.subjects) {
    paths.push([`${s.subjectKey}.overlay`, s.overlay]);
    paths.push([`${s.subjectKey}.logo`, s.logo]);
    paths.push([`${s.subjectKey}.intro`, s.intro]);
    paths.push([`${s.subjectKey}.outro`, s.outro]);
    if (s.baseThumb) paths.push([`${s.subjectKey}.baseThumb`, s.baseThumb]);
  }

  const missing = paths.filter(([, p]) => !exists(p));
  assert.deepEqual(missing, [], 'missing referenced files');

  // Binary sanity: PNGs and WebPs really are such, videos are non-trivial.
  for (const s of lib.subjects) {
    assert.ok(isPng(fs.readFileSync(abs(s.overlay))), `${s.overlay} is PNG`);
    assert.ok(isPng(fs.readFileSync(abs(s.logo))), `${s.logo} is PNG`);
    if (s.baseThumb) assert.ok(isPng(fs.readFileSync(abs(s.baseThumb))), `${s.baseThumb} is PNG`);
  }
  for (const [k, p] of Object.entries(lib.generator.plates)) {
    assert.ok(isWebp(fs.readFileSync(abs(`${lib.generator.assetsBase}/${p}`))), `plate ${k} is WebP`);
  }
  assert.ok(isWebp(fs.readFileSync(abs(`${lib.generator.assetsBase}/${lib.generator.baseImage}`))), 'bg.webp is WebP');
  for (const v of [lib.media.original.path, lib.media.intro.path, lib.media.outro.path]) {
    assert.ok(fs.statSync(abs(v)).size > 100 * 1024, `${v} is non-empty`);
  }
  assert.equal(lib.media.original.path, 'library/media/intro_outro.mp4');
  if (!lib.media.intro.pending) {
    assert.equal(lib.media.intro.path, 'library/media/intro/intro.mp4');
    assert.equal(lib.media.intro.frames, 317, 'usable intro frames');
    assert.equal(lib.media.intro.handleTailFrames, 30, 'intro tail handle frames');
    assert.equal(lib.media.intro.sourceInFrames, 0);
    assert.equal(lib.media.intro.totalFrames, 347);
  }
  if (!lib.media.outro.pending) {
    assert.equal(lib.media.outro.path, 'library/media/outro/outro.mp4');
    assert.equal(lib.media.outro.frames, 256, 'usable outro frames');
    assert.equal(lib.media.outro.handleHeadFrames, 30, 'outro head handle frames');
    assert.equal(lib.media.outro.sourceInFrames, 30);
    assert.equal(lib.media.outro.totalFrames, 286);
  }
  assert.equal(lib.defaults.handleFrames, 30);
  assert.equal(lib.defaults.introSourceInFrames, 0);
  assert.equal(lib.defaults.outroSourceInFrames, 30);
  // The export preset (library/presets/default.epr) is a documented placeholder owned by
  // another worker; it is intentionally not part of the referenced assets checked above.
});

test('library/: no forbidden files (PSD / xlsx / drp / lnk / desktop.ini)', () => {
  const files = walk(abs('library'));
  assert.ok(files.length > 0, 'library/ is not empty');
  const forbidden = files.filter((f) => FORBIDDEN_EXT.has(path.extname(f.rel).toLowerCase())
    || /(^|\/)(desktop\.ini|thumbs\.db|\.ds_store)$/i.test(f.rel));
  assert.deepEqual(forbidden.map((f) => f.rel), [], 'forbidden files in library/');
  // Nothing huge slipped in (the 461 MB PSD alone would exceed this).
  const total = files.reduce((n, f) => n + f.size, 0);
  assert.ok(total < 80 * 1024 * 1024, `library/ should stay small, got ${total} bytes`);
  for (const f of files) assert.ok(f.size < 40 * 1024 * 1024, `${f.rel} is ${f.size} bytes`);
});

/* ------------------------------------------------------------------ */
/* Vendor engine + generator bridge                                   */
/* ------------------------------------------------------------------ */

test('vendor: classic script, no ESM syntax, matches the Hub source transform', () => {
  const code = read(VENDOR_REL);
  assert.doesNotThrow(() => new vm.Script(code, { filename: VENDOR_REL }), 'vendor compiles as a classic script');
  assert.equal(/^\s*(import|export)\b/m.test(code), false, 'no import/export statements');
  assert.equal(code.includes('import.meta'), false, 'no import.meta');
  assert.ok(code.includes('global.FajrThumbnails = api;'));
  assert.ok(code.includes('module.exports = api;'));
  assert.ok(code.includes("'../../assets/generator/'"));
  assert.equal(code.includes("new URL('../../assets/', import.meta.url)"), false);
  /* lesson pill: two explicit runs so parentheses always wrap the number (no mixed bidi run) */
  assert.ok(code.includes('function drawLessonLabel(ctx, lessonNo, centerX, y)'), 'lesson label helper present');
  assert.ok(code.includes('drawLessonLabel(ctx, lessonNo, layout.lesson.x, layout.lesson.y);'), 'plate lesson label uses helper');
  assert.ok(code.includes('drawLessonLabel(ctx, lessonNumber, plate.lesson.x, plate.lesson.y);'), 'generic lesson label uses helper');
  assert.equal(code.includes('fillText(`الدرس : ('), false, 'no single mixed RTL/LTR lesson label run left');

  const hubDir = process.env.FAJR_HUB || DEFAULT_HUB;
  const hubSrc = path.join(hubDir, 'assets', 'js', 'thumbnails.js');
  if (fs.existsSync(hubSrc)) {
    assert.equal(code, buildVendorSource(fs.readFileSync(hubSrc, 'utf8')),
      'vendor drifted from fajr-hub/assets/js/thumbnails.js — run node tools/sync-hub.mjs');
  }
});

test('vendor: pure exports SUBJECTS, filenameFor, preload, renderThumb, renderToBlob', () => {
  const require = createRequire(import.meta.url);
  const api = require(abs(VENDOR_REL));
  assert.equal(api.SUBJECTS.length, 7);
  assert.deepEqual(api.SUBJECTS.map((s) => s.key), EXPECTED_KEYS);
  assert.equal(typeof api.preload, 'function');
  assert.equal(typeof api.renderThumb, 'function');
  assert.equal(typeof api.renderToBlob, 'function');
  assert.equal(typeof api.filenameFor, 'function');

  // Hub naming: <subject display name>_<d-m-yyyy>.png (matches sample project الحديث_2-12-2026.png).
  assert.equal(api.filenameFor({ subjectKey: 'tafsir', dateISO: '2026-12-30' }), 'التفسير_30-12-2026.png');
  assert.equal(api.filenameFor({ subjectKey: 'hadith', dateISO: '2026-12-02' }), 'الحديث_2-12-2026.png');
  assert.equal(api.filenameFor({ subjectKey: 'term', dateISO: '2026-12-30' }), 'مصطلح الحديث_30-12-2026.png');
  assert.equal(api.filenameFor({ subjectKey: 'sufi', dateISO: '2026-01-05' }), 'التصوف_5-1-2026.png');
  assert.equal(api.filenameFor({ subjectKey: 'usul', dateISO: '2026-12-30' }), 'أصول الفقه_30-12-2026.png');
  assert.equal(api.filenameFor({ subjectKey: 'unknown', dateISO: '2026-12-30' }), 'ثمبنيل_30-12-2026.png');
  assert.equal(api.filenameFor({ subjectKey: 'tafsir', dateISO: 'bad' }), 'التفسير_—.png');

  // In Node the IIFE falls back to globalThis.
  assert.equal(globalThis.FajrThumbnails, api);
});

test('generator.js: classic script, exposes window.Fajr.generator', async () => {
  const code = read(GENERATOR_REL);
  assert.doesNotThrow(() => new vm.Script(code, { filename: GENERATOR_REL }), 'generator compiles as a classic script');
  assert.equal(/^\s*(import|export)\b/m.test(code), false, 'no import/export statements');

  const sandbox = { window: {}, console };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: GENERATOR_REL });
  const gen = sandbox.window.Fajr && sandbox.window.Fajr.generator;
  assert.ok(gen, 'window.Fajr.generator is defined');
  assert.equal(typeof gen.preload, 'function');
  assert.equal(typeof gen.preview, 'function');
  assert.equal(typeof gen.ensureThumbnail, 'function');

  // Without the engine loaded, calls fail with a readable bilingual error.
  await assert.rejects(() => gen.preview({ subjectKey: 'tafsir', dateISO: '2026-12-30', lessonNo: 1 }),
    /محرّك الثمبنيلات غير محمّل|Thumbnail engine not loaded/);
  await assert.rejects(() => gen.ensureThumbnail({ subjectKey: 'tafsir', dateISO: '2026-12-30', lessonNo: 1, cacheDir: 'x' }),
    /محرّك الثمبنيلات غير محمّل|Thumbnail engine not loaded/);

  // With the engine loaded (pure path), argument validation answers before any DOM/canvas work.
  const vendorCode = read(VENDOR_REL);
  vm.runInContext(vendorCode, sandbox, { filename: VENDOR_REL });
  assert.equal(sandbox.window.FajrThumbnails.SUBJECTS.length, 7);
  await assert.rejects(() => gen.preview({ subjectKey: 'nope', dateISO: '2026-12-30', lessonNo: 1 }),
    /مادة غير معروفة|Unknown subjectKey/);
  await assert.rejects(() => gen.preview({ subjectKey: 'tafsir', dateISO: '30-12-2026', lessonNo: 1 }),
    /صيغة التاريخ غير صحيحة|Invalid dateISO/);
  await assert.rejects(() => gen.ensureThumbnail({ subjectKey: 'tafsir', dateISO: '2026-12-30', cacheDir: 'x' }),
    /lessonNo/);
  assert.ok(code.includes('cep_node'), 'resolves Node require through window.cep_node');
  assert.ok(code.includes('ensureThumbnail') && code.includes('preview') && code.includes('preload'));
  assert.ok(code.includes('1920') && code.includes('1080'), 'checks 1920x1080 output');
});

test('extension/assets/generator: fonts, 6 plates and base background present', () => {
  const base = 'extension/assets/generator';
  for (const f of ['HacenAlgeriaHD.ttf', 'HacenAlgeria.ttf', 'HacenAlgeria-Bold.ttf']) {
    const p = `${base}/fonts/${f}`;
    assert.ok(exists(p), `${p} exists`);
    assert.ok(fs.statSync(abs(p)).size > 10 * 1024, `${p} non-trivial`);
    // TrueType signature: 0x00010000 or 'true'
    const head = fs.readFileSync(abs(p)).subarray(0, 4).toString('hex');
    assert.ok(head === '00010000' || head === '74727565', `${p} is a TTF font`);
  }
  for (const k of ['tafsir', 'hadith', 'fikh', 'term', 'sufi', 'nahw']) {
    assert.ok(isWebp(fs.readFileSync(abs(`${base}/thumbs/${k}.webp`))), `plate ${k}.webp is WebP`);
  }
  assert.ok(isWebp(fs.readFileSync(abs(`${base}/img/bg.webp`))), 'img/bg.webp is WebP');
});

/* ------------------------------------------------------------------ */
/* Video specs (skipped automatically when ffprobe is not installed)  */
/* ------------------------------------------------------------------ */

test('video: intro.mp4 = 317 + 30 tail handle frames, outro.mp4 = 30 head handle frames + 256 @ 30 fps 1080p H.264/AAC', (t) => {
  if (!findFfprobe() || lib.media.intro.pending || lib.media.outro.pending) {
    t.skip('ffprobe unavailable or intro/outro split pending');
    return;
  }
  const checks = [
    [lib.media.intro.path, 347, 317],
    [lib.media.outro.path, 286, 256],
  ];
  for (const [rel, frames, usable] of checks) {
    const info = ffprobe(rel);
    assert.ok(info, `ffprobe ${rel}`);
    const v = info.streams.find((s) => s.codec_type === 'video');
    const a = info.streams.find((s) => s.codec_type === 'audio');
    assert.ok(v, `${rel} has video`);
    assert.equal(v.codec_name, 'h264');
    assert.equal(Number(v.width), 1920);
    assert.equal(Number(v.height), 1080);
    assert.equal(v.r_frame_rate, '30/1');
    assert.equal(v.avg_frame_rate, '30/1');
    assert.equal(Number(v.nb_read_frames), frames, `${rel} frame count (usable + handles)`);
    assert.equal(frames - usable, 30, `${rel} carries 30 handle frames`);
    assert.equal(v.pix_fmt, 'yuv420p');
    assert.ok(a, `${rel} has audio`);
    assert.equal(a.codec_name, 'aac');
    assert.equal(Number(a.sample_rate), 48000);
    assert.equal(Number(a.channels), 2);
    const dur = Number(info.format.duration);
    assert.ok(Math.abs(dur - frames / 30) < 0.02, `${rel} duration ${dur} ≈ ${frames / 30}`);
  }
});

/* ------------------------------------------------------------------ */
/* Size report                                                        */
/* ------------------------------------------------------------------ */

test('report: sizes', () => {
  const libFiles = walk(abs('library'));
  const libTotal = libFiles.reduce((n, f) => n + f.size, 0);
  const genTotal = walk(abs('extension/assets/generator')).reduce((n, f) => n + f.size, 0);
  const lines = [
    `library/ total: ${fmtBytes(libTotal)} (${libTotal} bytes, ${libFiles.length} files)`,
    `extension/assets/generator/: ${fmtBytes(genTotal)}`,
    `media.original intro_outro.mp4: ${fmtBytes(lib.media.original.sizeBytes)}`,
    `media.intro intro.mp4: ${fmtBytes(lib.media.intro.sizeBytes ?? 0)} (${lib.media.intro.frames} frames)`,
    `media.outro outro.mp4: ${fmtBytes(lib.media.outro.sizeBytes ?? 0)} (${lib.media.outro.frames} frames)`,
    `subjects: ${lib.subjects.map((s) => `${s.subjectKey}=${s.sequenceLabel}`).join(', ')}`,
  ];
  // Sizes may differ on other machines only if ffmpeg/encoder versions differ; nothing to assert.
  console.log('\n' + lines.join('\n'));
});
