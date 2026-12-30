#!/usr/bin/env node
/* Fajr Montage — sync generator files, plates, fonts and the data snapshot from fajr-hub.
   Usage: node tools/sync-hub.mjs [--hub <fajr-hub path>]   (or env FAJR_HUB)
   Also rebuilds extension/js/vendor/fajr-thumbnails.js (hub ESM -> classic IIFE). */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_HUB = 'C:/Users/HADI/Work/Al-Refa3i/fajr-hub';
export const GENERATOR_VERSION = '1.0.0';

const FONTS = ['HacenAlgeriaHD.ttf', 'HacenAlgeria.ttf', 'HacenAlgeria-Bold.ttf'];
// Six plates: usul has no plate in the Hub (generic plate is drawn on img/bg.webp).
const PLATES = ['tafsir', 'hadith', 'fikh', 'term', 'sufi', 'nahw'];

const VENDOR_REL = 'extension/js/vendor/fajr-thumbnails.js';
const ASSETS_BASE_REL = 'extension/assets/generator';
const HUB_DATA_REL = 'library/hub-data/app-data.json';

const HUB_ASSET_BASE_LINE = "const ASSET_BASE = new URL('../../assets/', import.meta.url);";

/* [fajr-montage] Lesson pill text fix. The Hub drew "الدرس : (194)" as one mixed RTL/LTR canvas
   run; older CEP Chromium builds resolved the parentheses around the whole RTL run (visually
   "194) : الدرس("). We draw the number run and the Arabic label run separately in explicit
   LTR visual order: "(194)" + gap + ": الدرس" (read RTL: الدرس : (194)). No bidi ambiguity. */
const HUB_LESSON_LINE_A = 'ctx.fillText(`الدرس : (${lessonNo})`, layout.lesson.x, layout.lesson.y);';
const HUB_LESSON_LINE_B = 'ctx.fillText(`الدرس : (${lessonNumber})`, plate.lesson.x, plate.lesson.y);';
const VENDOR_LESSON_HELPER = [
  '/* [fajr-montage] Lesson pill: two explicit visual runs so the parentheses always wrap the',
  '   lesson number correctly, including in older CEP Chromium builds. */',
  'function drawLessonLabel(ctx, lessonNo, centerX, y) {',
  "  const numberText = '(' + String(lessonNo) + ')';",
  "  /* logical colon-first string so an LTR canvas run renders it visually as \": الدرس\" (left to right) */",
  "  const labelText = ': الدرس';",
  '  ctx.save();',
  "  ctx.textAlign = 'left';",
  "  try { ctx.direction = 'ltr'; } catch (e) {}",
  '  const numberWidth = ctx.measureText(numberText).width;',
  '  const labelWidth = ctx.measureText(labelText).width;',
  "  const spaceWidth = ctx.measureText(' ').width;",
  '  const gap = Math.max(2, (isFinite(spaceWidth) ? spaceWidth : 0) * 0.6);',
  '  const x = centerX - (numberWidth + gap + labelWidth) / 2;',
  '  ctx.fillText(numberText, x, y);',
  '  ctx.fillText(labelText, x + numberWidth + gap, y);',
  '  ctx.restore();',
  '}',
  '',
  '',
].join('\n');

const VENDOR_ASSET_BASE = [
  '// [fajr-montage] Asset base: extension/assets/generator/ (this file lives at extension/js/vendor/).',
  'const ASSET_BASE = (() => {',
  "  const rel = '../../assets/generator/';",
  "  if (typeof document !== 'undefined' && document.currentScript && document.currentScript.src) {",
  '    return new URL(rel, document.currentScript.src).href;',
  '  }',
  "  if (typeof __dirname === 'string') {",
  "    return new URL(rel, 'file:///' + __dirname.replace(/\\\\/g, '/') + '/fajr-thumbnails.js').href;",
  '  }',
  "  if (typeof location !== 'undefined' && location.href) return new URL(rel, location.href).href;",
  '  return rel;',
  '})();',
].join('\n');

const VENDOR_HEADER = [
  '/* Fajr Montage — vendored Fajr thumbnail engine (classic script / IIFE).',
  '   GENERATED from fajr-hub/assets/js/thumbnails.js by tools/sync-hub.mjs — do not edit by hand.',
  '   Rendering logic, coordinates, layout and colours are copied verbatim from the Hub; only the',
  '   module syntax (ESM -> IIFE), the asset base path and the export footer are adapted.',
  '   Exposes window.FajrThumbnails = { SUBJECTS, filenameFor, preload, renderThumb, renderToBlob }',
  '   and module.exports in Node. */',
  '(function (global) {',
  "  'use strict';",
  '',
].join('\n');

const VENDOR_FOOTER = [
  '',
  '  const api = { SUBJECTS, filenameFor, preload, renderThumb, renderToBlob };',
  '  global.FajrThumbnails = api;',
  "  if (typeof module !== 'undefined' && module.exports) module.exports = api;",
  "})(typeof window !== 'undefined' ? window : globalThis);",
  '',
].join('\n');

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--force' || a === '-f') out.force = true;
    else if (a.startsWith('--') && a.includes('=')) {
      const [k, ...v] = a.slice(2).split('=');
      out[k] = v.join('=');
    } else if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true;
      else { out[a.slice(2)] = next; i++; }
    }
  }
  return out;
}

export function findHub(argv = []) {
  const args = parseArgs(argv);
  const hub = (typeof args.hub === 'string' && args.hub) || process.env.FAJR_HUB || DEFAULT_HUB;
  return path.resolve(hub);
}

function copyIfChanged(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.existsSync(src)) {
    const a = fs.statSync(src);
    const b = fs.statSync(dest);
    if (a.size === b.size && Math.floor(a.mtimeMs) === Math.floor(b.mtimeMs)) return false;
    // Content comparison is cheap for these small files and keeps re-syncs no-op.
    if (a.size === b.size && fs.readFileSync(src).equals(fs.readFileSync(dest))) return false;
  }
  fs.copyFileSync(src, dest);
  return true;
}

function writeIfChanged(dest, text) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.readFileSync(dest, 'utf8') === text) return false;
  fs.writeFileSync(dest, text, 'utf8');
  return true;
}

/* Hub thumbnails.js (ESM) -> classic IIFE. Fails loudly if the Hub source shape changes. */
export function buildVendorSource(hubSource) {
  const required = [
    'export const SUBJECTS',
    'export function preload',
    'export function renderThumb',
    'export async function renderToBlob',
    'export function filenameFor',
    HUB_ASSET_BASE_LINE,
    HUB_LESSON_LINE_A,
    HUB_LESSON_LINE_B,
  ];
  for (const token of required) {
    if (!hubSource.includes(token)) {
      throw new Error(`Hub thumbnails.js no longer contains "${token}"; update the vendoring transform in tools/sync-hub.mjs.`);
    }
  }
  let src = hubSource.replace(/\r\n/g, '\n');
  src = src.replace(HUB_ASSET_BASE_LINE, VENDOR_ASSET_BASE);
  src = src.replace(/^export (const|function|async function) /gm, '$1 ');
  const helperAnchor = 'function renderThumb(';
  if (!src.includes(helperAnchor)) {
    throw new Error('Hub thumbnails.js has no "function renderThumb(" anchor; update the vendoring transform in tools/sync-hub.mjs.');
  }
  src = src.replace(helperAnchor, VENDOR_LESSON_HELPER + helperAnchor);
  src = src.replace(HUB_LESSON_LINE_A, 'drawLessonLabel(ctx, lessonNo, layout.lesson.x, layout.lesson.y);');
  src = src.replace(HUB_LESSON_LINE_B, 'drawLessonLabel(ctx, lessonNumber, plate.lesson.x, plate.lesson.y);');
  if (/^\s*(import|export)\b/m.test(src) || src.includes('import.meta')) {
    throw new Error('Vendored source still contains ESM syntax (import/export/import.meta); update tools/sync-hub.mjs.');
  }
  return VENDOR_HEADER + src.replace(/\n*$/, '\n') + VENDOR_FOOTER;
}

export function syncHub({ hub = DEFAULT_HUB, log = () => {} } = {}) {
  hub = path.resolve(hub);
  const hubSrc = path.join(hub, 'assets', 'js', 'thumbnails.js');
  const snapshotSrc = path.join(hub, 'data', 'app-data.json');
  const files = [
    hubSrc,
    snapshotSrc,
    ...FONTS.map((f) => path.join(hub, 'assets', 'fonts', f)),
    ...PLATES.map((k) => path.join(hub, 'assets', 'thumbs', `${k}.webp`)),
    path.join(hub, 'assets', 'img', 'bg.webp'),
  ];
  const missing = files.filter((f) => !fs.existsSync(f));
  if (missing.length) {
    throw new Error(`fajr-hub files missing under ${hub}:\n  ${missing.join('\n  ')}`);
  }

  const written = [];
  const copy = (src, rel) => {
    if (copyIfChanged(src, path.join(ROOT, rel))) written.push(rel);
  };

  for (const f of FONTS) copy(path.join(hub, 'assets', 'fonts', f), `${ASSETS_BASE_REL}/fonts/${f}`);
  for (const k of PLATES) copy(path.join(hub, 'assets', 'thumbs', `${k}.webp`), `${ASSETS_BASE_REL}/thumbs/${k}.webp`);
  copy(path.join(hub, 'assets', 'img', 'bg.webp'), `${ASSETS_BASE_REL}/img/bg.webp`);
  copy(snapshotSrc, HUB_DATA_REL);

  const vendor = buildVendorSource(fs.readFileSync(hubSrc, 'utf8'));
  if (writeIfChanged(path.join(ROOT, VENDOR_REL), vendor)) written.push(VENDOR_REL);

  log(`sync-hub: ${written.length ? 'updated ' + written.join(', ') : 'already up to date'}`);
  return { hub, written, vendor: VENDOR_REL, assetsBase: ASSETS_BASE_REL, hubData: HUB_DATA_REL };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage: node tools/sync-hub.mjs [--hub <path to fajr-hub>] [--force]
  --hub    fajr-hub checkout (default: env FAJR_HUB or ${DEFAULT_HUB})
Copies: generator fonts -> ${ASSETS_BASE_REL}/fonts, 6 plates -> ${ASSETS_BASE_REL}/thumbs,
        background -> ${ASSETS_BASE_REL}/img/bg.webp, data snapshot -> ${HUB_DATA_REL},
        and regenerates ${VENDOR_REL}.`);
    process.exit(0);
  }
  try {
    syncHub({ hub: findHub(process.argv.slice(2)), log: (m) => console.log(m) });
  } catch (err) {
    console.error('sync-hub failed: ' + err.message);
    process.exit(1);
  }
}
