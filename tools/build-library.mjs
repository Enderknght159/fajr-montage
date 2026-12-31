#!/usr/bin/env node
/* Fajr Montage — rebuild the self-contained asset library (library/) and resync the
   generator bundle (extension/js/vendor + extension/assets/generator) from the user's
   asset folder and fajr-hub. Idempotent: re-running only rewrites what changed.
   Usage: node tools/build-library.mjs [--assets <dir>] [--hub <fajr-hub>] [--force]
          (env FAJR_ASSETS / FAJR_HUB override the defaults) */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { syncHub, parseArgs, DEFAULT_HUB, GENERATOR_VERSION } from './sync-hub.mjs';

export const DEFAULT_ASSETS = 'C:/Users/HADI/Work/Al-Refa3i/مونتاج دروس الفجر/عناصر درس الفجر';
const LIBRARY_VERSION = '1.0.0';

const FPS = 30;
const WIDTH = 1920;
const HEIGHT = 1080;
const INTRO_FRAMES = 317;
const OUTRO_FRAMES = 256;
// Approved timeline shape (frames @ 30 fps, tidy round values):
//   V3: cardStart [S, S+510] | gap 45 | overlay [S+555, E-225] | gap 45 | cardEnd [E-180, E+286]
//   V4: intro [S, S+317] ... outro [E, E+286]  (whole outro block: 30 head handle + 256 real frames)
// frontCardFrames = TOTAL start-card length (it starts under the intro).
// endCardFrames  = end-card lead BEFORE the content ends; the whole outro block is added after it.
const FRONT_CARD_FRAMES = 510;
const FRONT_GAP_FRAMES = 45;
const END_GAP_FRAMES = 45;
const END_CARD_FRAMES = 180;
// Handle frames baked into intro.mp4 (cloned tail; unused by the current layout) and outro.mp4
// (cloned head; its first 30 frames carry the incoming fade-in Cross Dissolve over the end card).
const HANDLE_FRAMES = 30;

// Source ranges inside intro_outro.mp4, taken from the sample Premiere project
// ("project sample/مونتاج دروس الفجر.prproj", 30 fps sequence, Premiere ticks / 254016000000).
const ORIGINAL_FPS_NUM = 24000;
const ORIGINAL_FPS_DEN = 1001;
// intro: clip InPoint 0 .. OutPoint 2684102400000 ticks
const INTRO_SOURCE_IN_SEC = 0;
const INTRO_SOURCE_OUT_SEC = 2684102400000 / 254016000000; // 10.566667 s
// outro: clip InPoint 3115929600000 .. OutPoint 5283532800000 ticks
const OUTRO_SOURCE_IN_SEC = 3115929600000 / 254016000000; // 12.266667 s
const OUTRO_SOURCE_OUT_SEC = 5283532800000 / 254016000000; // 20.8 s

const ORIGINAL_REL = 'library/media/intro_outro.mp4';
const INTRO_REL = 'library/media/intro/intro.mp4';
const OUTRO_REL = 'library/media/outro/outro.mp4';
const PRESET_REL = 'library/presets/default.epr';

// Subject map. Hub keys stay identical; files are renamed to ASCII inside library/.
// baseThumb is only available for the four lessons that ship a template (tafsir, hadith, fikh, term).
export const SUBJECT_MAP = [
  {
    key: 'tafsir', sequenceLabel: 'تفسير',
    overlay: 'عناصر تفسير.png', logo: 'شعار درس التفسير.png', baseThumb: 'ثمبنيل التفسير.png',
  },
  {
    key: 'hadith', sequenceLabel: 'حديث',
    overlay: 'عناصر حديث.png', logo: 'شعار درس الحديث.png', baseThumb: 'ثمبنيل الحديث.png',
  },
  {
    key: 'fikh', sequenceLabel: 'فقه',
    overlay: 'عناصر فقه.png', logo: 'شعار درس الفقه.png', baseThumb: 'ثمبنيل الفقه.png',
  },
  {
    key: 'term', sequenceLabel: 'مصطلح',
    overlay: 'عناصر مصطلح.png', logo: 'شعار درس المصطلح.png', baseThumb: 'ثمبنيل المصطلح.png',
  },
  {
    key: 'sufi', sequenceLabel: 'تصوف',
    overlay: 'عناصر تصوف.png', logo: 'شعار درس التصوف.png', baseThumb: null,
  },
  {
    key: 'nahw', sequenceLabel: 'نحو',
    overlay: 'عناصر نحو.png', logo: 'شعار درس النحو.png', baseThumb: null,
  },
  {
    key: 'usul', sequenceLabel: 'أصول',
    overlay: 'عناصر أصول.png', logo: 'شعار درس الأصول.png', baseThumb: null,
  },
];

// Extra brand mark kept for the extension UI; not a subject logo.
const EXTRA_ASSETS = [
  { src: 'شعار الجامع.png', rel: 'library/assets/branding/jamia-logo.png' },
];

const FORBIDDEN_EXT = new Set(['.psd', '.xlsx', '.drp', '.lnk', '.ini']);

function findAssets(argv = []) {
  const args = parseArgs(argv);
  const dir = (typeof args.assets === 'string' && args.assets) || process.env.FAJR_ASSETS || DEFAULT_ASSETS;
  return path.resolve(dir);
}

function toolExists(bin) {
  const r = spawnSync(bin, ['-version'], { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

function probe(file) {
  const r = spawnSync('ffprobe', [
    '-v', 'error', '-count_frames',
    '-show_entries', 'format=duration,size,bit_rate:stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,nb_read_frames,pix_fmt,sample_rate,channels',
    '-of', 'json', file,
  ], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffprobe failed for ${file}: ${r.stderr || r.error}`);
  const j = JSON.parse(r.stdout);
  const v = (j.streams || []).find((s) => s.codec_type === 'video') || {};
  const a = (j.streams || []).find((s) => s.codec_type === 'audio') || null;
  return {
    width: Number(v.width) || null,
    height: Number(v.height) || null,
    videoCodec: v.codec_name || null,
    pixFmt: v.pix_fmt || null,
    frameRate: v.r_frame_rate || null,
    avgFrameRate: v.avg_frame_rate || null,
    frames: v.nb_read_frames ? Number(v.nb_read_frames) : null,
    durationSec: Number(j.format?.duration) || null,
    sizeBytes: Number(j.format?.size) || null,
    audio: a ? { codec: a.codec_name, sampleRate: Number(a.sample_rate), channels: Number(a.channels) } : null,
  };
}

function encodeClip(ffmpeg, src, out, startSec, durationSec, opts = {}) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const baseFrames = Math.round(durationSec * FPS);
  const head = opts.handleHead ?? 0;
  const tail = opts.handleTail ?? 0;
  const totalFrames = opts.totalFrames ?? (baseFrames + head + tail);
  const totalSec = totalFrames / FPS;
  const vf = [
    `fps=${FPS}`,
    `scale=${WIDTH}:${HEIGHT}:flags=lanczos`,
    'format=yuv420p',
    head > 0 ? `tpad=start_mode=clone:start_duration=${(head / FPS).toFixed(6)}` : null,
    tail > 0 ? `tpad=stop_mode=clone:stop_duration=${(tail / FPS).toFixed(6)}` : null,
  ].filter(Boolean).join(',');
  const af = [
    head > 0 ? `adelay=${Math.round((head / FPS) * 1000)}:all=1` : null,
    tail > 0 ? `apad=pad_dur=${(tail / FPS).toFixed(6)}` : null,
  ].filter(Boolean).join(',');
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', src,
    '-ss', startSec.toFixed(6), '-t', durationSec.toFixed(6),
    '-vf', vf,
    ...(af ? ['-af', af] : []),
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-profile:v', 'high', '-level', '4.1', '-g', '60',
    '-r', String(FPS), '-fps_mode', 'cfr',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-frames:v', String(totalFrames),
    '-t', totalSec.toFixed(6),
    '-movflags', '+faststart',
    out,
  ];
  const r = spawnSync(ffmpeg, args, { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`ffmpeg failed for ${path.basename(out)}: ${(r.stderr || r.error || '').toString().trim()}`);
  }
}

function copyIfChanged(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(src).size === fs.statSync(dest).size
    && fs.readFileSync(src).equals(fs.readFileSync(dest))) return false;
  fs.copyFileSync(src, dest);
  return true;
}

function walk(dir, base = dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, base, out);
    else out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/'), size: fs.statSync(full).size });
  }
  return out;
}

function dirSize(dir) {
  if (!fs.existsSync(dir)) return 0;
  return walk(dir).reduce((s, f) => s + f.size, 0);
}

export function buildLibrary({ assets = DEFAULT_ASSETS, hub = DEFAULT_HUB, force = false, log = () => {} } = {}) {
  assets = path.resolve(assets);
  hub = path.resolve(hub);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const abs = (rel) => path.join(root, rel);

  if (!fs.existsSync(assets)) throw new Error(`Asset folder not found: ${assets}`);

  // --- 1. Copy subject assets (never PSD / xlsx / drp / lnk / desktop.ini) ---
  const sources = [];
  for (const s of SUBJECT_MAP) {
    sources.push({ src: s.overlay, rel: `library/assets/overlays/${s.key}.png` });
    sources.push({ src: s.logo, rel: `library/assets/logos/${s.key}.png` });
    if (s.baseThumb) sources.push({ src: s.baseThumb, rel: `library/assets/thumbs/${s.key}.png` });
  }
  for (const e of EXTRA_ASSETS) sources.push({ src: e.src, rel: e.rel });

  const missing = sources.map((s) => s.src).filter((f) => !fs.existsSync(path.join(assets, f)));
  if (missing.length) throw new Error(`Source assets missing in ${assets}:\n  ${missing.join('\n  ')}`);

  let changed = 0;
  for (const s of sources) {
    if (copyIfChanged(path.join(assets, s.src), abs(s.rel))) changed++;
  }
  log(`assets: ${sources.length} files (${changed} updated)`);

  // --- 2. Hub sync: generator fonts/plates/bg/data snapshot + vendor IIFE ---
  const hubRes = syncHub({ hub, log });
  const appData = JSON.parse(fs.readFileSync(abs('library/hub-data/app-data.json'), 'utf8'));
  const hubSubjects = new Map((appData.subjects || []).map((s) => [s.key, s]));

  // --- 3. Video: keep original, split into clean 30 fps intro / outro ---
  fs.mkdirSync(path.dirname(abs(ORIGINAL_REL)), { recursive: true });
  if (force || !fs.existsSync(abs(ORIGINAL_REL))) {
    fs.copyFileSync(path.join(assets, 'intro_outro.mp4'), abs(ORIGINAL_REL));
    changed++;
  }

  const haveFfmpeg = toolExists('ffmpeg');
  const haveFfprobe = toolExists('ffprobe');
  let videoNote = null;
  const introExists = fs.existsSync(abs(INTRO_REL));
  const outroExists = fs.existsSync(abs(OUTRO_REL));
  const probeFrames = (rel) => {
    if (!haveFfprobe || !fs.existsSync(abs(rel))) return null;
    try { return probe(abs(rel))?.frames ?? null; } catch { return null; }
  };
  const introHasHandles = introExists && probeFrames(INTRO_REL) === INTRO_FRAMES + HANDLE_FRAMES;
  const outroHasHandles = outroExists && probeFrames(OUTRO_REL) === OUTRO_FRAMES + HANDLE_FRAMES;
  if (haveFfmpeg) {
    if (force || !introHasHandles) {
      encodeClip('ffmpeg', abs(ORIGINAL_REL), abs(INTRO_REL), INTRO_SOURCE_IN_SEC, INTRO_FRAMES / FPS, { handleTail: HANDLE_FRAMES });
      log(`video: encoded intro.mp4 (${INTRO_FRAMES} frames + ${HANDLE_FRAMES} tail handle frames @ 30 fps)`);
    }
    if (force || !outroHasHandles) {
      encodeClip('ffmpeg', abs(ORIGINAL_REL), abs(OUTRO_REL), OUTRO_SOURCE_IN_SEC, OUTRO_FRAMES / FPS, { handleHead: HANDLE_FRAMES });
      log(`video: encoded outro.mp4 (${HANDLE_FRAMES} head handle frames + ${OUTRO_FRAMES} frames @ 30 fps)`);
    }
  } else {
    videoNote = 'ffmpeg not found: intro/outro split skipped; original intro_outro.mp4 kept with default frame counts.';
    log('WARNING: ' + videoNote);
  }

  const clipInfo = (rel, inSec, outSec, frames, handleHead = 0, handleTail = 0) => {
    const file = abs(rel);
    if (!fs.existsSync(file)) return null;
    const info = haveFfprobe ? probe(file) : null;
    const totalFrames = info?.frames ?? (frames + handleHead + handleTail);
    return {
      path: rel,
      sourceInSec: Number(inSec.toFixed(6)),
      sourceOutSec: Number(outSec.toFixed(6)),
      // frames = usable frames of the clip (requested block length); file also carries handles
      frames,
      sourceInFrames: handleHead,
      handleFrames: handleHead + handleTail,
      handleHeadFrames: handleHead,
      handleTailFrames: handleTail,
      totalFrames,
      fps: info ? (info.frameRate === `${FPS}/1` ? `${FPS}/1` : info.frameRate) : `${FPS}/1`,
      durationSec: Number((frames / FPS).toFixed(6)),
      fileDurationSec: info?.durationSec ?? Number((totalFrames / FPS).toFixed(6)),
      width: info?.width ?? WIDTH,
      height: info?.height ?? HEIGHT,
      videoCodec: info?.videoCodec ?? 'h264',
      pixelFormat: info?.pixFmt ?? 'yuv420p',
      audio: info?.audio ?? { codec: 'aac', sampleRate: 48000, channels: 2 },
      sizeBytes: fs.statSync(file).size,
    };
  };

  const splitReady = fs.existsSync(abs(INTRO_REL)) && fs.existsSync(abs(OUTRO_REL));
  const originalInfo = haveFfprobe ? probe(abs(ORIGINAL_REL)) : null;
  const media = {
    original: {
      path: ORIGINAL_REL,
      width: originalInfo?.width ?? WIDTH,
      height: originalInfo?.height ?? HEIGHT,
      frameRate: originalInfo?.frameRate ?? `${ORIGINAL_FPS_NUM}/${ORIGINAL_FPS_DEN}`,
      frames: originalInfo?.frames ?? null,
      durationSec: originalInfo?.durationSec ?? null,
      videoCodec: originalInfo?.videoCodec ?? null,
      audio: originalInfo?.audio ?? null,
      sizeBytes: fs.statSync(abs(ORIGINAL_REL)).size,
    },
    intro: splitReady && haveFfmpeg
      ? clipInfo(INTRO_REL, INTRO_SOURCE_IN_SEC, INTRO_SOURCE_OUT_SEC, INTRO_FRAMES, 0, HANDLE_FRAMES)
      : {
        path: ORIGINAL_REL,
        pending: true,
        message: videoNote || 'intro.mp4 not built',
        frames: INTRO_FRAMES,
        reason: 'ffmpeg missing: use the original with the default timing',
      },
    outro: splitReady && haveFfmpeg
      ? clipInfo(OUTRO_REL, OUTRO_SOURCE_IN_SEC, OUTRO_SOURCE_OUT_SEC, OUTRO_FRAMES, HANDLE_FRAMES, 0)
      : {
        path: ORIGINAL_REL,
        pending: true,
        message: videoNote || 'outro.mp4 not built',
        frames: OUTRO_FRAMES,
        reason: 'ffmpeg missing: use the original with the default timing',
      },
  };
  if (!haveFfmpeg && videoNote) media.note = videoNote;

  // --- 4. library.json ---
  const subjects = SUBJECT_MAP.map((s) => {
    const h = hubSubjects.get(s.key);
    return {
      subjectKey: s.key,
      generatorSubjectKey: s.key,
      sequenceLabel: s.sequenceLabel,
      hubName: h?.name ?? null,
      book: h?.book ?? null,
      overlay: `library/assets/overlays/${s.key}.png`,
      logo: `library/assets/logos/${s.key}.png`,
      baseThumb: s.baseThumb ? `library/assets/thumbs/${s.key}.png` : null,
      intro: media.intro.path,
      outro: media.outro.path,
      introFrames: INTRO_FRAMES,
      outroFrames: OUTRO_FRAMES,
      frontCardFrames: FRONT_CARD_FRAMES,
      frontGapFrames: FRONT_GAP_FRAMES,
      endGapFrames: END_GAP_FRAMES,
      endCardFrames: END_CARD_FRAMES,
    };
  });

  const library = {
    name: 'fajr-montage-library',
    version: LIBRARY_VERSION,
    generatorVersion: GENERATOR_VERSION,
    defaults: {
      fps: FPS, width: WIDTH, height: HEIGHT,
      introFrames: INTRO_FRAMES,
      outroFrames: OUTRO_FRAMES,
      frontCardFrames: FRONT_CARD_FRAMES,
      frontGapFrames: FRONT_GAP_FRAMES,
      endGapFrames: END_GAP_FRAMES,
      endCardFrames: END_CARD_FRAMES,
      introSource: { inSec: Number(INTRO_SOURCE_IN_SEC.toFixed(6)), outSec: Number(INTRO_SOURCE_OUT_SEC.toFixed(6)) },
      outroSource: { inSec: Number(OUTRO_SOURCE_IN_SEC.toFixed(6)), outSec: Number(OUTRO_SOURCE_OUT_SEC.toFixed(6)) },
      // Handle frames baked into the split media: intro.mp4 = 317 real + 30 tail (tail unused);
      // outro.mp4 = 30 cloned head + 256 real. The host places the WHOLE outro block (256+30=286):
      // its head handle is the incoming fade-in Cross Dissolve over the end card underneath.
      handleFrames: HANDLE_FRAMES,
      introSourceInFrames: 0,
      outroSourceInFrames: HANDLE_FRAMES,
    },
    media,
    generator: {
      name: 'fajr-thumbnails',
      version: GENERATOR_VERSION,
      source: 'fajr-hub/assets/js/thumbnails.js',
      vendor: hubRes.vendor,
      api: 'extension/js/generator.js',
      assetsBase: hubRes.assetsBase,
      fonts: ['HacenAlgeriaHD.ttf', 'HacenAlgeria.ttf', 'HacenAlgeria-Bold.ttf'].map((f) => `fonts/${f}`),
      plates: Object.fromEntries(['tafsir', 'hadith', 'fikh', 'term', 'sufi', 'nahw'].map((k) => [k, `thumbs/${k}.webp`])),
      baseImage: 'img/bg.webp',
      output: { width: WIDTH, height: HEIGHT, type: 'image/png' },
    },
    hubData: {
      path: hubRes.hubData,
      generatedAt: appData.meta?.generated_at ?? null,
      counts: appData.meta?.counts ?? null,
    },
    bins: {
      root: 'Fajr Montage',
      clips: 'Sequences',
      assets: 'Assets',
      templates: 'Templates',
    },
    exportPreset: {
      path: PRESET_REL,
      status: fs.existsSync(abs(PRESET_REL)) ? 'ready' : 'missing',
      note: fs.existsSync(abs(PRESET_REL))
        ? 'Bundled default H.264 preset (library/presets/default.epr); build-library does not create or overwrite it.'
        : 'Run tools/build-templates.py to add library/presets/default.epr.',
    },
    subjects,
  };

  const libJsonPath = abs('library/library.json');
  const text = JSON.stringify(library, null, 2) + '\n';
  const jsonChanged = !fs.existsSync(libJsonPath) || fs.readFileSync(libJsonPath, 'utf8') !== text;
  if (jsonChanged) {
    fs.writeFileSync(libJsonPath, text, 'utf8');
    changed++;
  }

  // Sanity: never leave forbidden files inside library/.
  const bad = walk(abs('library')).filter((f) => FORBIDDEN_EXT.has(path.extname(f.rel).toLowerCase()) || /(^|\/)(desktop\.ini|thumbs\.db)$/i.test(f.rel));
  if (bad.length) throw new Error('Forbidden files found in library/: ' + bad.map((b) => b.rel).join(', '));

  log(`library.json ${jsonChanged ? 'written' : 'unchanged'} (${subjects.length} subjects)`);
  return { library, changed, totalBytes: dirSize(abs('library')), extensionGeneratorBytes: dirSize(abs('extension/assets/generator')) };
}

function fmt(n) {
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  if (args.help) {
    console.log(`Usage: node tools/build-library.mjs [--assets <dir>] [--hub <fajr-hub>] [--force]
  --assets  asset folder (default: env FAJR_ASSETS or ${DEFAULT_ASSETS})
  --hub     fajr-hub checkout (default: env FAJR_HUB or ${DEFAULT_HUB})
  --force   re-encode intro/outro and re-copy the original video`);
    process.exit(0);
  }
  try {
    const res = buildLibrary({
      assets: findAssets(argv),
      hub: (typeof args.hub === 'string' && args.hub) || process.env.FAJR_HUB || DEFAULT_HUB,
      force: Boolean(args.force),
      log: (m) => console.log(m),
    });
    const lib = res.library;
    console.log(`size: library/ ${fmt(res.totalBytes)} (${res.totalBytes} bytes) | extension/assets/generator/ ${fmt(res.extensionGeneratorBytes)}`);
    console.log(`media: original ${fmt(lib.media.original.sizeBytes)} | intro ${fmt(lib.media.intro.sizeBytes ?? 0)} (${lib.media.intro.frames} f) | outro ${fmt(lib.media.outro.sizeBytes ?? 0)} (${lib.media.outro.frames} f)`);
  } catch (err) {
    console.error('build-library failed: ' + (err && err.stack ? err.stack : err));
    process.exit(1);
  }
}
