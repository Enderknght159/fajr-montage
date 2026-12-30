/* دروس الفجر — جسر مولّد الثمبنيلات داخل إضافة CEP (سكربت كلاسيكي).
   يتطلّب تحميل js/vendor/fajr-thumbnails.js قبله (window.FajrThumbnails).
   يوفّر window.Fajr.generator بـ: preload، preview، ensureThumbnail.
   Fajr Montage — thumbnail generator bridge for the CEP extension (classic script).
   Exposes window.Fajr.generator = { preload, preview, ensureThumbnail }. */
(function (global) {
  'use strict';

  if (!global.Fajr) global.Fajr = {};

  const PNG_PREFIX = 'data:image/png;base64,';
  const EXPECTED_WIDTH = 1920;
  const EXPECTED_HEIGHT = 1080;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  let preloadPromise = null;

  /* ---------------------------------------------------------------- */
  /* Node / engine resolution                                          */
  /* ---------------------------------------------------------------- */

  // Node's require is exposed by CEP on window.cep_node.require (or window.require when nodeIntegration is on).
  function resolveNodeRequire() {
    if (global.cep_node && typeof global.cep_node.require === 'function') {
      return function (id) { return global.cep_node.require(id); };
    }
    if (typeof global.require === 'function') {
      return function (id) { return global.require(id); };
    }
    if (typeof require === 'function') return require;
    return null;
  }

  function nodeModule(id) {
    const req = resolveNodeRequire();
    if (!req) {
      throw new Error(
        'Node.js غير متاح (window.cep_node.require / require مفقود)؛ لا يمكن كتابة الثمبنيل إلى القرص. ' +
        '/ Node.js is unavailable (window.cep_node.require / require missing); cannot write the thumbnail to disk.'
      );
    }
    try {
      return req(id);
    } catch (err) {
      throw new Error(
        'تعذّر تحميل وحدة Node: ' + id + ' — ' + (err && err.message ? err.message : err) +
        ' / Failed to load Node module: ' + id
      );
    }
  }

  function engine() {
    const t = global.FajrThumbnails;
    if (!t || typeof t.renderThumb !== 'function' || typeof t.preload !== 'function'
      || typeof t.filenameFor !== 'function' || !Array.isArray(t.SUBJECTS)) {
      throw new Error(
        'محرّك الثمبنيلات غير محمّل؛ أضف js/vendor/fajr-thumbnails.js قبل js/generator.js. ' +
        '/ Thumbnail engine not loaded; include js/vendor/fajr-thumbnails.js before js/generator.js.'
      );
    }
    return t;
  }

  /* ---------------------------------------------------------------- */
  /* Validation                                                        */
  /* ---------------------------------------------------------------- */

  function validateArgs(args) {
    const a = args || {};
    const t = engine();
    const subject = t.SUBJECTS.find((s) => s.key === a.subjectKey);
    if (!subject) {
      throw new Error('مادة غير معروفة: ' + (a.subjectKey || '(فارغ)') + ' / Unknown subjectKey.');
    }
    if (typeof a.dateISO !== 'string' || !DATE_RE.test(a.dateISO)) {
      throw new Error('صيغة التاريخ غير صحيحة (YYYY-MM-DD): ' + (a.dateISO || '(فارغ)') + ' / Invalid dateISO.');
    }
    if (a.lessonNo === undefined || a.lessonNo === null || String(a.lessonNo).trim() === '') {
      throw new Error('رقم الدرس (lessonNo) مطلوب. / lessonNo is required.');
    }
    return a;
  }

  /* ---------------------------------------------------------------- */
  /* Preload + rendering                                               */
  /* ---------------------------------------------------------------- */

  // Loads the generator fonts and plate images once per page; later calls share the same promise.
  function preload() {
    if (!preloadPromise) {
      const t = engine();
      preloadPromise = Promise.resolve()
        .then(() => t.preload())
        .catch((err) => {
          preloadPromise = null;
          throw new Error(
            'تعذّر تحميل خطوط أو صور محرّك الثمبنيلات: ' + (err && err.message ? err.message : err) +
            ' / Failed to preload generator fonts/images: ' + (err && err.message ? err.message : err)
          );
        });
    }
    return preloadPromise;
  }

  async function renderDataUrl(args) {
    const a = validateArgs(args);
    const t = engine();
    await preload();

    const doc = global.document;
    if (!doc || typeof doc.createElement !== 'function') {
      throw new Error('بيئة المتصفح (document) غير متاحة لرسم الثمبنيل. / Browser document is unavailable.');
    }

    const canvas = doc.createElement('canvas');
    try {
      t.renderThumb(canvas, {
        subjectKey: a.subjectKey,
        lessonNo: a.lessonNo,
        dateISO: a.dateISO,
        bookTitle: a.bookTitle,
        scale: 1,
      });
    } catch (err) {
      throw new Error(
        'تعذّر رسم الثمبنيل: ' + (err && err.message ? err.message : err) + ' / Thumbnail render failed.'
      );
    }
    if (canvas.width !== EXPECTED_WIDTH || canvas.height !== EXPECTED_HEIGHT) {
      throw new Error(
        'أبعاد الثمبنيل غير صحيحة: ' + canvas.width + 'x' + canvas.height + ' بدل 1920x1080. ' +
        '/ Thumbnail size is not 1920x1080.'
      );
    }

    let dataUrl;
    try {
      dataUrl = canvas.toDataURL('image/png');
    } catch (err) {
      throw new Error('تعذّر إنشاء صورة PNG: ' + (err && err.message ? err.message : err) + ' / PNG encoding failed.');
    }
    if (typeof dataUrl !== 'string' || dataUrl.indexOf(PNG_PREFIX) !== 0) {
      throw new Error('بيانات PNG غير صالحة. / Invalid PNG data URL.');
    }

    return {
      dataUrl,
      filename: t.filenameFor({ subjectKey: a.subjectKey, dateISO: a.dateISO }),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Disk write                                                        */
  /* ---------------------------------------------------------------- */

  function writePng(fs, BufferCtor, dir, target, dataUrl) {
    const bytes = BufferCtor.from(dataUrl.slice(PNG_PREFIX.length), 'base64');
    if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
      throw new Error('بيانات PNG غير صالحة. / Invalid PNG bytes.');
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(target, bytes);
    } catch (err) {
      throw new Error(
        'تعذّر حفظ الثمبنيل في ' + dir + ': ' + (err && err.message ? err.message : err) +
        ' / Failed to save thumbnail to ' + dir
      );
    }
    return target;
  }

  /* ---------------------------------------------------------------- */
  /* Public API                                                        */
  /* ---------------------------------------------------------------- */

  // Renders the 1920x1080 PNG and returns its data URL without touching the disk.
  async function preview(args) {
    const out = await renderDataUrl(args);
    return out.dataUrl;
  }

  // Renders the PNG, writes it into cacheDir (Node fs) using the Hub filename, and returns
  // { ok, filename, path, dataUrl }. When cacheDir is omitted nothing is written and path is null.
  async function ensureThumbnail(args) {
    const a = args || {};
    const out = await renderDataUrl(a);
    const cacheDir = typeof a.cacheDir === 'string' ? a.cacheDir.trim() : '';
    if (!cacheDir) return { ok: true, filename: out.filename, path: null, dataUrl: out.dataUrl };

    const fs = nodeModule('fs');
    const BufferCtor = (global.Buffer) || nodeModule('buffer').Buffer;
    const pathMod = nodeModule('path');
    const dir = pathMod.resolve(cacheDir);
    const filePath = pathMod.join(dir, out.filename);
    writePng(fs, BufferCtor, dir, filePath, out.dataUrl);
    return { ok: true, filename: out.filename, path: filePath, dataUrl: out.dataUrl };
  }

  global.Fajr.generator = {
    preload: preload,
    preview: preview,
    ensureThumbnail: ensureThumbnail,
  };
})(typeof window !== 'undefined' ? window : globalThis);
