/* مونتاج دروس الفجر — طبقة التحكم والبيانات (سكربت كلاسيكي، بدون ES modules).
   Fajr Montage — panel controller / data layer.

   Exposes window.Fajr.controller = {
     init, refresh, setDate, addManualLesson, removeManualLesson, prepareLesson, arrangeLesson,
     exportLesson, chooseExportRoot, setContentTrack, openExportFolder, getSnapshot, onChange
   }
   In Node (tests): module.exports = controller, module.exports.createController(windowLike) -> fresh instance.

   Depends (resolved lazily from the window object, injected by tests):
     window.Fajr.cep          js/cep.js  (paths, fs helpers, fetchJson, chooseFolder, callHost ...)
     window.Fajr.generator    js/generator.js  ({ preload, preview, ensureThumbnail })
     window.FajrThumbnails    js/vendor/fajr-thumbnails.js  (filenameFor ...)                     */
(function (global) {
  'use strict';

  var HUB_URL = 'https://enderknght159.github.io/fajr-hub/data/app-data.json';
  var HUB_TIMEOUT_MS = 12000;
  var CONFIG_SCHEMA = 1;
  var TEMPLATE_REL = ['templates', 'fajr_templates.prproj'];
  var PRESET_REL = ['presets', 'default.epr'];
  var DEFAULT_TEMPLATE_PREFIX = '_FM_TPL_';
  var TITLE_TRACK = 3;
  var OVERLAY_TRACK = 2;

  // Built-in mapping used only when library/library.json cannot be found, so the panel still renders.
  var FALLBACK_SUBJECTS = [
    { key: 'tafsir', label: 'التفسير', sequenceLabel: 'تفسير', book: 'كتاب تفسير آيات الأحكام' },
    { key: 'hadith', label: 'الحديث', sequenceLabel: 'حديث', book: 'كتاب طرح التثريب في شرح التقريب' },
    { key: 'fikh', label: 'الفقه', sequenceLabel: 'فقه', book: 'كتاب فتح المعين بشرح قرَّة العين' },
    { key: 'term', label: 'مصطلح الحديث', sequenceLabel: 'مصطلح', book: 'كتاب نزهة النظر في شرح نخبة الفكر' },
    { key: 'sufi', label: 'التصوف', sequenceLabel: 'تصوف', book: 'كتاب التعرُّف لمذهب أهل التَّتصوف' },
    { key: 'nahw', label: 'النحو', sequenceLabel: 'نحو', book: 'كتاب الإعراب عن قواعد الإعراب' },
    { key: 'usul', label: 'أصول الفقه', sequenceLabel: 'أصول', book: 'كتاب سلم الوصول إلى علم الأصول' }
  ];
  var FALLBACK_TIMING = { introFrames: 317, frontCardFrames: 510, frontGapFrames: 45, endGapFrames: 45, endCardFrames: 180, outroFrames: 256, introSourceInFrames: 0, outroSourceInFrames: 30, fps: 30 };

  /* ---------------------------------------------------------------- */
  /* Pure helpers                                                      */
  /* ---------------------------------------------------------------- */

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function todayISO() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  var DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

  function dateParts(iso) {
    var m = DATE_RE.exec(String(iso == null ? '' : iso));
    if (!m) return null;
    return { y: +m[1], m: +m[2], d: +m[3] };
  }

  function isValidDate(iso) {
    var parts = dateParts(iso);
    if (!parts) return false;
    if (parts.y < 1000 || parts.y > 9999 || parts.m < 1 || parts.m > 12 || parts.d < 1 || parts.d > 31) return false;
    var dt = new Date(Date.UTC(parts.y, parts.m - 1, parts.d));
    return dt.getUTCFullYear() === parts.y && dt.getUTCMonth() === parts.m - 1 && dt.getUTCDate() === parts.d;
  }

  function compactDate(iso) {
    var parts = dateParts(iso);
    if (!parts) return String(iso == null ? '' : iso).replace(/-/g, '');
    return String(parts.y) + pad2(parts.m) + pad2(parts.d);
  }

  function dashedDate(iso) {
    var parts = dateParts(iso);
    return parts ? parts.d + '-' + parts.m + '-' + parts.y : '';
  }

  function str(v) { return v == null ? '' : String(v).trim(); }

  function cleanText(v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); }

  function numOr(v, fallback) {
    var n = Number(v);
    return isFinite(n) ? n : fallback;
  }

  function normalizeDigits(v) {
    return String(v == null ? '' : v)
      .replace(/[\u0660-\u0669]/g, function (d) { return String(d.charCodeAt(0) - 0x0660); })
      .replace(/[\u06F0-\u06F9]/g, function (d) { return String(d.charCodeAt(0) - 0x06F0); });
  }

  function toInt(v) {
    if (typeof v === 'number') return isFinite(v) && Math.floor(v) === v ? v : null;
    var s = normalizeDigits(v).trim();
    if (!/^[+-]?\d+$/.test(s)) return null;
    var n = parseInt(s, 10);
    return isFinite(n) ? n : null;
  }

  // Same shape as FajrThumbnails.filenameFor (used only when the vendored engine is unavailable).
  function sanitizeFileName(name) {
    return String(name).replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim();
  }

  // Normalize text for thumbnail signatures: drop Arabic diacritics/tatweel so
  // spelling-only differences do not force a needless re-render.
  function normSigText(v) {
    return String(v == null ? '' : v)
      .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function firstValue() {
    for (var i = 0; i < arguments.length; i++) {
      var v = arguments[i];
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return null;
  }

  /* ---------------------------------------------------------------- */
  /* Controller factory                                                */
  /* ---------------------------------------------------------------- */

  function createController(win) {
    var W = win || global;

    var state = {
      date: todayISO(),
      data: null,
      dayIndex: null,
      source: { status: 'error', message: 'لم تُحمَّل بيانات الدروس بعد.' },
      library: null,
      libraryDir: '',
      config: null,
      projectKey: '',
      projectState: { applied: {}, exported: {} },
      host: { connected: false, error: '', appVersion: '', projectName: '', projectPath: '' },
      sequences: [],
      activeSequenceName: '',
      rowErrors: {},
      busy: false,
      busyKey: null,
      busyLabel: '',
      lastReset: null,
      listeners: [],
      initPromise: null
    };

    /* ---------------------------- deps ---------------------------- */

    function cepApi() {
      var c = W.Fajr && W.Fajr.cep;
      if (!c) throw new Error('طبقة الاتصال (js/cep.js) غير محمّلة. أعد فتح اللوحة.');
      return c;
    }

    function cepSafe() {
      try { return (W.Fajr && W.Fajr.cep) || null; } catch (e) { return null; }
    }

    function defaultConfig() {
      return { exportRoot: '', exportPreset: '', contentTrack: 0, manualLessons: {}, schema: CONFIG_SCHEMA };
    }

    function currentConfig() {
      return state.config || defaultConfig();
    }

    function configPath() {
      var c = cepApi();
      return c.path().join(c.paths.appData, 'config.json');
    }

    function statePath(projectKey) {
      var c = cepApi();
      return c.path().join(c.paths.state, projectKey + '.json');
    }

    function templateNameFor(subject) {
      var lib = state.library;
      var prefix = (lib && lib.templatePrefix) || DEFAULT_TEMPLATE_PREFIX;
      return prefix + (subject.sequenceLabel || subject.label || subject.key);
    }

    /* ------------------------- persistence ------------------------ */

    function normalizeConfig(raw) {
      var c = defaultConfig();
      if (!raw || typeof raw !== 'object') return c;
      if (typeof raw.exportRoot === 'string') c.exportRoot = raw.exportRoot.trim();
      if (typeof raw.exportPreset === 'string') c.exportPreset = raw.exportPreset.trim();
      var ct = toInt(raw.contentTrack);
      if (ct !== null && ct >= 0) c.contentTrack = ct;
      if (raw.manualLessons && typeof raw.manualLessons === 'object') {
        Object.keys(raw.manualLessons).forEach(function (date) {
          var list = raw.manualLessons[date];
          if (!isValidDate(date) || !Array.isArray(list)) return;
          var clean = [];
          list.forEach(function (m) {
            if (!m || typeof m !== 'object') return;
            var no = toInt(m.lessonNo);
            var subjectKey = str(m.subjectKey);
            if (!subjectKey || !(no > 0)) return;
            clean.push({ subjectKey: subjectKey, lessonNo: no, title: cleanText(m.title).slice(0, 300), bookTitle: cleanText(m.bookTitle).slice(0, 300) });
          });
          if (clean.length) c.manualLessons[date] = clean;
        });
      }
      return c;
    }

    function loadConfig() {
      var c = cepApi();
      state.config = normalizeConfig(c.readJson(configPath(), null));
      return state.config;
    }

    function saveConfig() {
      var c = cepApi();
      var cfg = currentConfig();
      c.writeJson(configPath(), {
        exportRoot: cfg.exportRoot || '',
        exportPreset: cfg.exportPreset || '',
        contentTrack: cfg.contentTrack || 0,
        manualLessons: cfg.manualLessons || {},
        schema: CONFIG_SCHEMA
      });
      state.config = cfg;
    }

    function syncProjectState(projectPath) {
      var c = cepApi();
      var key = c.sha1(projectPath || 'no-project');
      if (state.projectKey === key && state.projectState) return;
      var raw = c.readJson(statePath(key), null);
      var ps = { applied: {}, exported: {} };
      if (raw && typeof raw === 'object') {
        if (raw.applied && typeof raw.applied === 'object') ps.applied = raw.applied;
        if (raw.exported && typeof raw.exported === 'object') ps.exported = raw.exported;
      }
      state.projectKey = key;
      state.projectState = ps;
    }

    function saveProjectState() {
      var c = cepApi();
      if (!state.projectKey) syncProjectState(state.host.projectPath || '');
      c.writeJson(statePath(state.projectKey), {
        applied: state.projectState.applied || {},
        exported: state.projectState.exported || {}
      });
    }

    /* --------------------------- library -------------------------- */

    function resolveLibPath(p, dir, value) {
      if (value === null || value === undefined) return null;
      var s = typeof value === 'object' ? (value.path || value.file || '') : value;
      s = str(s);
      if (!s) return null;
      s = s.replace(/\//g, '\\');
      if (/^[A-Za-z]:[\\/]/.test(s) || /^\\\\/.test(s)) return p.normalize(s);
      // library.json paths are project-root-relative ("library/assets/...", "library/media/...")
      // → strip the leading "library/" and resolve against the library folder.
      s = s.replace(/^library[\\/]+/i, '');
      return p.resolve(dir, s);
    }

    function entryAsset(entry, names) {
      var containers = [entry, entry.assets, entry.files, entry.media, entry.paths];
      for (var c = 0; c < containers.length; c++) {
        var o = containers[c];
        if (!o || typeof o !== 'object') continue;
        for (var i = 0; i < names.length; i++) {
          var v = o[names[i]];
          if (typeof v === 'string' && v.trim()) return v.trim();
          if (v && typeof v === 'object' && typeof v.path === 'string' && v.path.trim()) return v.path.trim();
        }
      }
      return null;
    }

    function normalizeEntry(key, e, raw, dir, p, defaults) {
      var defTiming = {
        introFrames: numOr(defaults.introFrames, 0),
        frontCardFrames: numOr(defaults.frontCardFrames, 0),
        frontGapFrames: numOr(defaults.frontGapFrames, 45),
        endGapFrames: numOr(defaults.endGapFrames, 45),
        endCardFrames: numOr(defaults.endCardFrames, 0),
        outroFrames: numOr(defaults.outroFrames, 0),
        fps: numOr(defaults.fps, 30)
      };
      var t = (e.timing && typeof e.timing === 'object') ? e.timing : {};
      var label = str(firstValue(e.hubName, e.label, e.name, e.subjectLabel, e.hubDisplayName, e.sequenceLabel)) || key;
      var sequenceLabel = str(firstValue(e.sequenceLabel, e.seqLabel, e.sequence, e.sequenceName, e.label, e.name)) || label;
      var generatorSubjectKey = str(firstValue(e.generatorSubjectKey, e.generatorKey, e.subjectKey, key)) || key;
      var subjectKey = str(firstValue(e.subjectKey, key)) || key;

      function asset(names) { return resolveLibPath(p, dir, entryAsset(e, names)); }

      return {
        key: subjectKey,
        label: label,
        sequenceLabel: sequenceLabel,
        generatorSubjectKey: generatorSubjectKey,
        book: str(firstValue(e.book, e.bookTitle, e.defaultBook)),
        intro: asset(['introPath', 'intro', 'introFile', 'introClip']),
        outro: asset(['outroPath', 'outro', 'outroFile', 'outroClip']),
        overlay: asset(['overlayPath', 'overlay', 'overlayFile']),
        logo: asset(['logoPath', 'logo', 'logoFile']),
        baseThumb: asset(['baseThumbPath', 'baseThumb', 'basePlate', 'baseThumbnail', 'thumbBase']),
        cardStart: asset(['cardStartPath', 'cardStart', 'cardStartFile', 'frontCardPath', 'frontCard']),
        cardEnd: asset(['cardEndPath', 'cardEnd', 'cardEndFile', 'endCardPath', 'endCard']),
        timing: {
          introFrames: numOr(firstValue(t.introFrames, t.intro, e.introFrames, e.introDurationFrames), defTiming.introFrames),
          frontCardFrames: numOr(firstValue(t.frontCardFrames, t.frontCard, t.cardStartFrames, e.frontCardFrames, e.frontCardDurationFrames), defTiming.frontCardFrames),
          frontGapFrames: numOr(firstValue(t.frontGapFrames, t.gapAfterCardStartFrames, t.cardGapFrames, e.frontGapFrames, e.gapAfterCardStartFrames, e.cardGapFrames), defTiming.frontGapFrames),
          endGapFrames: numOr(firstValue(t.endGapFrames, t.gapBeforeEndCardFrames, e.endGapFrames, e.gapBeforeEndCardFrames), defTiming.endGapFrames),
          endCardFrames: numOr(firstValue(t.endCardFrames, t.endCard, t.cardEndFrames, e.endCardFrames, e.endCardDurationFrames, e.endCardLeadFrames), defTiming.endCardFrames),
          outroFrames: numOr(firstValue(t.outroFrames, t.outro, e.outroFrames, e.outroDurationFrames), defTiming.outroFrames),
          // Handle pre-roll frames baked into the split media (0 when the media has no handles).
          introSourceInFrames: Math.max(0, Math.floor(numOr(firstValue(t.introSourceInFrames, e.introSourceInFrames, defaults.introSourceInFrames), 0))),
          outroSourceInFrames: Math.max(0, Math.floor(numOr(firstValue(t.outroSourceInFrames, e.outroSourceInFrames, defaults.outroSourceInFrames), 0))),
          fps: numOr(firstValue(t.fps, t.frameRate, e.fps, defaults.fps), defTiming.fps)
        },
        bins: (e.bins && typeof e.bins === 'object') ? e.bins : null
      };
    }

    function normalizeLibrary(raw, dir, p) {
      var defaults = (raw.defaults && typeof raw.defaults === 'object') ? raw.defaults : {};
      var rawSubjects = raw.subjects || (raw.library && raw.library.subjects) || {};
      var pairs = [];
      if (Array.isArray(rawSubjects)) {
        rawSubjects.forEach(function (e) {
          if (!e || typeof e !== 'object') return;
          var k = str(firstValue(e.subjectKey, e.key, e.generatorSubjectKey, e.id));
          if (k) pairs.push({ key: k, entry: e });
        });
      } else if (rawSubjects && typeof rawSubjects === 'object') {
        Object.keys(rawSubjects).forEach(function (k) {
          if (rawSubjects[k] && typeof rawSubjects[k] === 'object') pairs.push({ key: k, entry: rawSubjects[k] });
        });
      }
      var subjects = [];
      var index = {};
      pairs.forEach(function (pair) {
        var entry = normalizeEntry(pair.key, pair.entry, raw, dir, p, defaults);
        if (index[entry.key]) return;
        index[entry.key] = entry;
        subjects.push(entry);
      });

      var tpl = firstValue(raw.templates, raw.template, null);
      var tplRel = str(firstValue(
        raw.templatePath,
        tpl && typeof tpl === 'object' ? firstValue(tpl.path, tpl.prproj, tpl.project, tpl.file) : tpl,
        null
      ));
      var tplPrefix = str(firstValue(
        tpl && typeof tpl === 'object' ? firstValue(tpl.sequencePrefix, tpl.prefix, tpl.templatePrefix) : null,
        raw.templatePrefix,
        raw.templateNamePrefix
      )) || DEFAULT_TEMPLATE_PREFIX;
      var templatePath = resolveLibPath(p, dir, tplRel) || p.join(dir, TEMPLATE_REL[0], TEMPLATE_REL[1]);

      var presetRaw = firstValue(raw.exportPreset, raw.preset, raw.defaultPreset, raw.presets, null);
      var presetRel = firstValue(
        presetRaw && typeof presetRaw === 'object' ? firstValue(presetRaw.path, presetRaw.file, presetRaw.default) : presetRaw,
        null
      );
      var presetPath = resolveLibPath(p, dir, presetRel) || p.join(dir, PRESET_REL[0], PRESET_REL[1]);

      return {
        name: str(raw.name),
        version: str(firstValue(raw.version, raw.libraryVersion, raw.meta && raw.meta.version)),
        dir: dir,
        subjects: subjects,
        index: index,
        templatePath: templatePath,
        templatePrefix: tplPrefix,
        presetPath: presetPath,
        bins: (raw.bins && typeof raw.bins === 'object') ? raw.bins : null,
        missing: false
      };
    }

    function fallbackLibrary(dir, p) {
      var subjects = FALLBACK_SUBJECTS.map(function (s) {
        return {
          key: s.key,
          label: s.label,
          sequenceLabel: s.sequenceLabel,
          generatorSubjectKey: s.key,
          book: s.book,
          intro: dir ? p.join(dir, 'media', 'intro', 'intro.mp4') : null,
          outro: dir ? p.join(dir, 'media', 'outro', 'outro.mp4') : null,
          overlay: dir ? p.join(dir, 'assets', 'overlays', s.key + '.png') : null,
          logo: dir ? p.join(dir, 'assets', 'logos', s.key + '.png') : null,
          baseThumb: null,
          cardStart: null,
          cardEnd: null,
          timing: {
            introFrames: FALLBACK_TIMING.introFrames,
            frontCardFrames: FALLBACK_TIMING.frontCardFrames,
            frontGapFrames: FALLBACK_TIMING.frontGapFrames,
            endGapFrames: FALLBACK_TIMING.endGapFrames,
            endCardFrames: FALLBACK_TIMING.endCardFrames,
            outroFrames: FALLBACK_TIMING.outroFrames,
            introSourceInFrames: FALLBACK_TIMING.introSourceInFrames,
            outroSourceInFrames: FALLBACK_TIMING.outroSourceInFrames,
            fps: FALLBACK_TIMING.fps
          },
          bins: null
        };
      });
      var index = {};
      subjects.forEach(function (s) { index[s.key] = s; });
      return {
        name: '',
        version: '',
        dir: dir || '',
        subjects: subjects,
        index: index,
        templatePath: dir ? p.join(dir, TEMPLATE_REL[0], TEMPLATE_REL[1]) : null,
        templatePrefix: DEFAULT_TEMPLATE_PREFIX,
        presetPath: dir ? p.join(dir, PRESET_REL[0], PRESET_REL[1]) : null,
        bins: null,
        missing: true
      };
    }

    function libraryCandidates() {
      var c = cepApi();
      var p = c.path();
      var ps = c.paths || {};
      var list = [ps.libraryDir, ps.devLibraryDir, ps.installedLibraryDir];
      if (ps.extensionRoot) list.push(p.resolve(ps.extensionRoot, '..', 'library'));
      var out = [];
      list.forEach(function (d) {
        if (!d) return;
        var norm = p.resolve(String(d));
        if (out.indexOf(norm) < 0) out.push(norm);
      });
      return out;
    }

    function loadLibrary() {
      var c = cepApi();
      var p = c.path();
      var candidates = libraryCandidates();
      for (var i = 0; i < candidates.length; i++) {
        var dir = candidates[i];
        var file = p.join(dir, 'library.json');
        if (!c.exists(file)) continue;
        var raw = c.readJson(file, null);
        if (!raw || typeof raw !== 'object') continue;
        try {
          var lib = normalizeLibrary(raw, dir, p);
          if (!lib.subjects.length) continue;
          state.library = lib;
          state.libraryDir = dir;
          return true;
        } catch (e) { /* try the next candidate */ }
      }
      var fallbackDir = candidates.length ? candidates[0] : '';
      state.library = fallbackLibrary(fallbackDir, p);
      state.libraryDir = state.library.dir;
      return false;
    }

    function subjectEntry(subjectKey) {
      var lib = state.library;
      if (lib && lib.index && lib.index[subjectKey]) return lib.index[subjectKey];
      var hub = null;
      if (state.data && Array.isArray(state.data.subjects)) {
        for (var i = 0; i < state.data.subjects.length; i++) {
          if (state.data.subjects[i] && state.data.subjects[i].key === subjectKey) { hub = state.data.subjects[i]; break; }
        }
      }
      var fallbackLabel = (hub && hub.name) ? String(hub.name) : String(subjectKey);
      return {
        key: subjectKey, label: fallbackLabel, sequenceLabel: fallbackLabel,
        generatorSubjectKey: subjectKey, book: (hub && hub.book) ? String(hub.book) : '',
        intro: null, outro: null, overlay: null, logo: null, baseThumb: null, cardStart: null, cardEnd: null,
        timing: { introFrames: 0, frontCardFrames: 0, frontGapFrames: 0, endGapFrames: 0, endCardFrames: 0, outroFrames: 0, introSourceInFrames: 0, outroSourceInFrames: 0, fps: 30 },
        bins: null
      };
    }

    // Fallback for hub data that lacks lesson.book: resolve the control-sheet
    // book period (subjects[].books = [{ from, to, name }]) by subject and date.
    function bookForDate(subjectKey, dateISO) {
      var subs = state.data && Array.isArray(state.data.subjects) ? state.data.subjects : [];
      for (var i = 0; i < subs.length; i++) {
        var s = subs[i];
        if (!s || s.key !== subjectKey || !Array.isArray(s.books)) continue;
        for (var j = 0; j < s.books.length; j++) {
          var b = s.books[j];
          if (!b || !b.name || !b.from) continue;
          if (dateISO >= b.from && (!b.to || dateISO <= b.to)) return String(b.name);
        }
      }
      return '';
    }

    function subjectOrder(subjectKey) {
      var lib = state.library;
      if (lib && Array.isArray(lib.subjects)) {
        for (var i = 0; i < lib.subjects.length; i++) {
          if (lib.subjects[i].key === subjectKey) return i;
        }
      }
      return 99;
    }

    function subjectList() {
      var lib = state.library || fallbackLibrary('', cepApi().path());
      return lib.subjects.map(function (s) { return { key: s.key, label: s.label }; });
    }

    /* --------------------------- hub data ------------------------- */

    function isHubData(json) {
      return !!(json && typeof json === 'object' && Array.isArray(json.days) && Array.isArray(json.subjects));
    }

    function metaDate(json) {
      var g = json && json.meta && json.meta.generated_at;
      return typeof g === 'string' && g ? g.slice(0, 10) : '';
    }

    function setHubData(json) {
      state.data = json;
      var idx = {};
      (json.days || []).forEach(function (d) {
        if (d && typeof d.date === 'string') idx[d.date] = d;
      });
      state.dayIndex = idx;
    }

    async function loadData() {
      var c = cepApi();
      var p = c.path();
      var cachePath = p.join(c.paths.cache, 'hub-data.json');
      var snapPath = c.paths.snapshot || p.join(c.paths.extensionRoot || '', 'data', 'hub-data.snapshot.json');
      var onlineErr = null;

      try {
        var json = await c.fetchJson(HUB_URL, HUB_TIMEOUT_MS);
        if (!isHubData(json)) throw new Error('استجابة الخادم لا تحتوي بيانات دروس صالحة.');
        setHubData(json);
        var genAt = metaDate(json);
        state.source = { status: 'online', message: 'تم تحديث البيانات من الإنترنت' + (genAt ? ' (إصدار ' + genAt + ')' : '') + '.' };
        try { c.writeJson(cachePath, json); } catch (e) { /* cache is best effort */ }
        return;
      } catch (err) {
        onlineErr = err;
      }

      var cached = c.readJson(cachePath, null);
      if (isHubData(cached)) {
        setHubData(cached);
        var cachedAt = metaDate(cached);
        state.source = { status: 'cache', message: 'تعذّر الاتصال بالإنترنت — تُعرض بيانات مخزّنة مؤقتًا' + (cachedAt ? ' (إصدار ' + cachedAt + ')' : '') + '.' };
        return;
      }

      var snap = c.readJson(snapPath, null);
      if (isHubData(snap)) {
        setHubData(snap);
        var snapAt = metaDate(snap);
        state.source = { status: 'snapshot', message: 'تعذّر الاتصال بالإنترنت — تُعرض النسخة المدمجة مع الإضافة' + (snapAt ? ' (إصدار ' + snapAt + ')' : '') + '.' };
        return;
      }

      if (!state.data) setHubData({ meta: {}, subjects: [], days: [] });
      state.source = {
        status: 'error',
        message: 'تعذّر تحميل بيانات الدروس: ' + (onlineErr && onlineErr.message ? onlineErr.message : 'لا يوجد اتصال ولا نسخة مخزّنة.')
      };
    }

    /* ------------------------ host (Premiere) --------------------- */

    function hostData(res) {
      if (!res || typeof res !== 'object') return {};
      if (res.data && typeof res.data === 'object') return res.data;
      return res;
    }

    function normalizeSeq(raw) {
      if (!raw || typeof raw !== 'object') return { name: '', id: '', isActive: false, arranged: false, hasManagedIntro: false, endSeconds: 0 };
      var name = str(firstValue(raw.name, raw.sequenceName, raw.sequence));
      var hasManagedIntro = raw.hasManagedIntro === true || raw.hasManagedIntro === 'true';
      return {
        name: name,
        id: str(firstValue(raw.id, raw.sequenceID, raw.sequenceId)),
        isActive: raw.isActive === true || raw.active === true,
        arranged: raw.arranged === true || hasManagedIntro,
        hasManagedIntro: hasManagedIntro,
        endSeconds: Number(raw.endSeconds) > 0 ? Number(raw.endSeconds) : 0
      };
    }

    function findSequence(name) {
      for (var i = 0; i < state.sequences.length; i++) {
        if (state.sequences[i].name === name) return state.sequences[i];
      }
      return null;
    }

    function setHostFailure(err) {
      state.host = {
        connected: false,
        error: (err && err.message) ? err.message : String(err || 'Premiere غير متصل.'),
        appVersion: '', projectName: '', projectPath: ''
      };
      state.sequences = [];
      state.activeSequenceName = '';
    }

    async function refreshHost() {
      var c = cepApi();
      var pingRes;
      try {
        pingRes = await c.callHost('ping', {}, { timeoutMs: 15000 });
      } catch (err) {
        setHostFailure(err);
        try { if (!state.projectKey) syncProjectState(''); } catch (e) { /* ignore */ }
        return false;
      }
      var pd = hostData(pingRes);
      if (pd && pd.connected === false) {
        setHostFailure(new Error(str(firstValue(pd.message, pd.error)) || 'Premiere Pro غير متصل.'));
        try { if (!state.projectKey) syncProjectState(''); } catch (e) { /* ignore */ }
        return false;
      }
      state.host = {
        connected: true,
        error: '',
        appVersion: str(firstValue(pd.appVersion, pd.version)),
        projectName: str(firstValue(pd.projectName, pd.name)),
        projectPath: str(firstValue(pd.projectPath, pd.path))
      };
      try { syncProjectState(state.host.projectPath); } catch (e) { /* ignore */ }

      try {
        var listRes = await c.callHost('listSequences', {}, { timeoutMs: 30000 });
        var ld = hostData(listRes);
        var seqs = firstValue(ld.sequences, ld.list, []);
        state.sequences = Array.isArray(seqs) ? seqs.map(normalizeSeq).filter(function (s) { return !!s.name; }) : [];
        state.activeSequenceName = str(firstValue(ld.activeSequenceName, ld.active));
        if (!state.activeSequenceName) {
          for (var i = 0; i < state.sequences.length; i++) {
            if (state.sequences[i].isActive) { state.activeSequenceName = state.sequences[i].name; break; }
          }
        }
      } catch (err) {
        state.sequences = [];
        state.activeSequenceName = '';
        state.host.connected = false;
        state.host.error = (err && err.message) ? err.message : String(err);
        return false;
      }
      return true;
    }

    async function ensureHost() {
      if (state.host.connected) return;
      await refreshHost();
      if (!state.host.connected) {
        throw new Error(
          'Premiere Pro غير متصل أو لا يوجد مشروع مفتوح.' +
          (state.host.error ? ' (' + state.host.error + ')' : '') +
          ' افتح مشروعًا في Premiere ثم أعد المحاولة.'
        );
      }
    }

    /* ----------------------- naming / thumbnails ------------------ */

    function thumbNameFor(generatorSubjectKey, dateISO) {
      var t = W.FajrThumbnails;
      if (t && typeof t.filenameFor === 'function') {
        try { return t.filenameFor({ subjectKey: generatorSubjectKey, dateISO: dateISO }); } catch (e) { /* fall through */ }
      }
      var gen = W.Fajr && W.Fajr.generator;
      if (gen && typeof gen.filenameFor === 'function') {
        try { return gen.filenameFor({ subjectKey: generatorSubjectKey, dateISO: dateISO }); } catch (e) { /* fall through */ }
      }
      var name = '';
      if (t && Array.isArray(t.SUBJECTS)) {
        for (var i = 0; i < t.SUBJECTS.length; i++) {
          if (t.SUBJECTS[i].key === generatorSubjectKey) { name = t.SUBJECTS[i].name; break; }
        }
      }
      if (!name) {
        var entry = subjectEntry(generatorSubjectKey);
        name = entry.label || generatorSubjectKey;
      }
      return sanitizeFileName(name + '_' + dashedDate(dateISO) + '.png');
    }

    function effectivePresetPath() {
      var cfg = currentConfig();
      if (cfg.exportPreset && str(cfg.exportPreset)) return str(cfg.exportPreset);
      var lib = state.library;
      var def = lib && lib.presetPath;
      if (!def) {
        var c = cepApi();
        var dir = state.libraryDir || c.paths.libraryDir || c.paths.devLibraryDir;
        if (dir) def = c.path().join(dir, PRESET_REL[0], PRESET_REL[1]);
      }
      return def && cepApi().exists(def) ? def : '';
    }

    function contentTrackIndex() {
      var n = toInt(currentConfig().contentTrack);
      return n !== null && n >= 0 ? n : 0;
    }

    /* ----------------------------- rows --------------------------- */

    function sequenceNameFor(subjectKey, dateISO, lessonNo) {
      var entry = subjectEntry(subjectKey);
      var sequenceLabel = entry.sequenceLabel || entry.label || subjectKey;
      return compactDate(dateISO) + ' ' + sequenceLabel + ' ' + String(lessonNo);
    }

    // Signature of everything that is drawn on the lesson card. The cache path is
    // versioned by this signature, so a changed book/number/date always produces a
    // new file (Premiere keeps using the old project item if the path is reused).
    function thumbSigFor(generatorSubjectKey, dateISO, lessonNo, bookTitle) {
      var c = cepApi();
      var raw = [generatorSubjectKey, dateISO, String(lessonNo), normSigText(bookTitle)].join('|');
      return c.sha1(raw).slice(0, 12);
    }

    function thumbPathFor(generatorSubjectKey, dateISO, lessonNo, bookTitle, thumbFilename) {
      var c = cepApi();
      var p = c.path();
      var sig = thumbSigFor(generatorSubjectKey, dateISO, lessonNo, bookTitle);
      var dir = p.join(c.paths.cache, 'thumbs-v3', dateISO, sig);
      return { sig: sig, dir: dir, path: p.join(dir, thumbFilename) };
    }

    function makeRow(input) {
      var c = cepApi();
      var p = c.path();
      var date = input.date;
      var subjectKey = input.subjectKey;
      var lessonNo = input.lessonNo;
      var entry = subjectEntry(subjectKey);
      var sequenceLabel = entry.sequenceLabel || entry.label || subjectKey;
      var subjectLabel = entry.label || sequenceLabel || subjectKey;
      var generatorSubjectKey = entry.generatorSubjectKey || subjectKey;
      var sequenceName = sequenceNameFor(subjectKey, date, lessonNo);
      var bookTitle = input.bookTitle || '';
      var thumbFilename = thumbNameFor(generatorSubjectKey, date);
      var thumbInfo = thumbPathFor(generatorSubjectKey, date, lessonNo, bookTitle, thumbFilename);
      var thumbPath = thumbInfo.path;
      var exportRoot = str(currentConfig().exportRoot);
      var exportDir = exportRoot ? p.join(exportRoot, compactDate(date)) : '';
      var exportPath = exportDir ? p.join(exportDir, sequenceName + '.mp4') : '';
      var hostSeq = findSequence(sequenceName);
      var hostUp = !!state.host.connected;
      var applied = state.projectState.applied && state.projectState.applied[sequenceName];
      var exportedState = state.projectState.exported && state.projectState.exported[sequenceName];
      var sequenceExists = !!hostSeq;
      // When Premiere is connected, the project is the source of truth: a sequence
      // deleted from Premiere must not stay "arranged"/"exported" because of local state.
      var arranged = hostUp
        ? !!(hostSeq && hostSeq.arranged)
        : !!((hostSeq && hostSeq.arranged) || (applied && applied.arranged));
      var exportFileExists = safeExists(c, exportPath);
      var exported = hostUp
        ? !!(sequenceExists && arranged && (exportFileExists || (exportedState && arranged)))
        : !!(exportFileExists || (exportedState && arranged));
      var wasManaged = !!(applied || exportedState);
      var sequenceMissing = hostUp && !sequenceExists && wasManaged;
      var thumbStale = !!(hostUp && sequenceExists && arranged && applied && applied.thumbSig !== thumbInfo.sig);
      var error = state.rowErrors[input.key] || '';
      var thumbExists = safeExists(c, thumbPath);
      var status = error ? 'error' : exported ? 'exported' : arranged ? 'arranged'
        : sequenceMissing ? 'missing' : sequenceExists ? 'sequence' : 'new';
      return {
        key: input.key,
        date: date,
        subjectKey: subjectKey,
        subjectLabel: subjectLabel,
        lessonNo: lessonNo,
        title: input.title || '',
        bookTitle: bookTitle,
        reciter: input.reciter || '',
        sequenceName: sequenceName,
        thumbFilename: thumbFilename,
        thumbSig: thumbInfo.sig,
        thumbUrl: thumbExists ? c.toFileUrl(thumbPath) : '',
        thumbPath: thumbPath,
        thumbStale: thumbStale,
        exportDir: exportDir,
        exportPath: exportPath,
        exportFileExists: exportFileExists,
        status: status,
        sequenceExists: sequenceExists,
        arranged: arranged,
        exported: exported,
        sequenceMissing: sequenceMissing,
        isActive: !!(state.activeSequenceName && state.activeSequenceName === sequenceName) || !!(hostSeq && hostSeq.isActive),
        manual: !!input.manual,
        error: error
      };
    }

    function safeExists(c, file) {
      if (!c || !file) return false;
      try { return c.exists(file); } catch (e) { return false; }
    }

    function buildRows() {
      var date = state.date;
      var cfg = currentConfig();
      var rows = [];
      var seen = {};
      var day = state.dayIndex ? state.dayIndex[date] : null;
      var lessons = (day && Array.isArray(day.lessons)) ? day.lessons : [];

      lessons.forEach(function (l) {
        if (!l || typeof l !== 'object') return;
        var subjectKey = str(l.subject);
        var no = toInt(l.no);
        if (!subjectKey || !(no > 0)) return;
        var sig = subjectKey + '|' + no;
        if (seen[sig]) return;
        seen[sig] = true;
        rows.push(makeRow({
          key: date + '|' + subjectKey + '|' + no + '|a',
          date: date, subjectKey: subjectKey, lessonNo: no,
          title: cleanText(firstValue(l.topic, l.title, '')),
          bookTitle: cleanText(firstValue(l.book, l.bookTitle, bookForDate(subjectKey, date), '')),
          reciter: cleanText(l.reciter || ''),
          manual: false
        }));
      });

      var manualList = (cfg.manualLessons && Array.isArray(cfg.manualLessons[date])) ? cfg.manualLessons[date] : [];
      manualList.forEach(function (m) {
        if (!m || typeof m !== 'object') return;
        var subjectKey = str(m.subjectKey);
        var no = toInt(m.lessonNo);
        if (!subjectKey || !(no > 0)) return;
        var sig = subjectKey + '|' + no;
        if (seen[sig]) return; // dedupe manual vs auto (auto wins)
        seen[sig] = true;
        rows.push(makeRow({
          key: date + '|' + subjectKey + '|' + no + '|m',
          date: date, subjectKey: subjectKey, lessonNo: no,
          title: cleanText(m.title || ''),
          bookTitle: cleanText(m.bookTitle || ''),
          reciter: '',
          manual: true
        }));
      });

      rows.sort(function (a, b) {
        var sa = subjectOrder(a.subjectKey), sb = subjectOrder(b.subjectKey);
        if (sa !== sb) return sa - sb;
        if (a.subjectKey !== b.subjectKey) return a.subjectKey < b.subjectKey ? -1 : 1;
        if (a.lessonNo !== b.lessonNo) return a.lessonNo - b.lessonNo;
        return a.manual === b.manual ? 0 : (a.manual ? 1 : -1);
      });
      return rows;
    }

    function requireRow(key) {
      var rows = buildRows();
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].key === key) return rows[i];
      }
      throw new Error('الدرس غير موجود في قائمة هذا اليوم. حدّث القائمة ثم أعد المحاولة.');
    }

    /* --------------------------- snapshot ------------------------- */

    function getSnapshot() {
      var cfg = currentConfig();
      var lib = state.library;
      var rows = [];
      var subjects = [];
      var presetPath = '';
      var exportRoot = str(cfg.exportRoot);
      try { rows = buildRows(); } catch (e) { rows = []; }
      try { subjects = subjectList(); } catch (e) { subjects = FALLBACK_SUBJECTS.map(function (s) { return { key: s.key, label: s.label }; }); }
      try { presetPath = effectivePresetPath(); } catch (e) { presetPath = ''; }
      return {
        date: state.date,
        dateCompact: compactDate(state.date),
        source: { status: state.source.status, message: state.source.message },
        host: {
          connected: !!state.host.connected,
          error: state.host.error || '',
          appVersion: state.host.appVersion || '',
          projectName: state.host.projectName || '',
          projectPath: state.host.projectPath || ''
        },
        exportRoot: exportRoot,
        presetPath: presetPath,
        activeSequence: state.activeSequenceName ? { name: state.activeSequenceName } : null,
        contentTrack: contentTrackIndex(),
        busy: !!state.busy,
        busyKey: state.busyKey || null,
        busyLabel: state.busyLabel || '',
        rows: rows,
        subjects: subjects,
        library: { version: lib && lib.version ? String(lib.version) : '', missing: lib ? !!lib.missing : true },
        lastReset: state.lastReset,
        canExport: !!(exportRoot && state.host.connected)
      };
    }

    function emit() {
      var snap;
      try { snap = getSnapshot(); } catch (e) { return; }
      state.listeners.slice().forEach(function (cb) {
        try { cb(snap); } catch (e) { /* a listener must never break an action */ }
      });
    }

    /* ------------------------- busy + errors ---------------------- */

    function busyError() {
      return new Error('هناك عملية جارية الآن' + (state.busyLabel ? ' (' + state.busyLabel + ')' : '') + '. انتظر حتى تنتهي ثم أعد المحاولة.');
    }

    async function withBusy(key, label, fn) {
      if (state.busy) throw busyError();
      state.busy = true;
      state.busyKey = key || null;
      state.busyLabel = label || '';
      emit();
      try {
        return await fn(function setLabel(next) {
          state.busyLabel = next || state.busyLabel;
          emit();
        });
      } finally {
        state.busy = false;
        state.busyKey = null;
        state.busyLabel = '';
        emit();
      }
    }

    function failRow(key, err) {
      var msg = (err && err.message) ? err.message : String(err);
      if (key) state.rowErrors[key] = msg;
      var out = new Error(msg);
      if (err) {
        out.code = err.code;
        out.details = err.details;
        out.cause = err;
      }
      return out;
    }

    /* ---------------------- thumbnail + sequence ------------------ */

    function generateThumb(row, entry) {
      var gen = W.Fajr && W.Fajr.generator;
      if (!gen || typeof gen.ensureThumbnail !== 'function') {
        return Promise.reject(new Error('مولّد الصور المصغرة (js/generator.js) غير محمّل. أعد فتح اللوحة.'));
      }
      var c = cepApi();
      var cacheDir = c.path().dirname(row.thumbPath);
      var args = {
        subjectKey: entry.generatorSubjectKey || row.subjectKey,
        lessonNo: row.lessonNo,
        dateISO: row.date,
        bookTitle: row.bookTitle || entry.book || '',
        cacheDir: cacheDir
      };
      return Promise.resolve().then(function () { return gen.ensureThumbnail(args); }).then(function (res) {
        if (!res || res.ok === false) {
          throw new Error((res && (res.error || res.message)) || 'تعذّر توليد صورة الدرس.');
        }
        var file = res.path || row.thumbPath;
        if (!c.exists(file)) throw new Error('لم يُكتب ملف صورة الدرس: ' + (res.path || row.thumbPath));
        // Keep the canonical cache path in sync even if the generator returned another name.
        if (res.path && res.path !== row.thumbPath && !c.exists(row.thumbPath)) {
          try { c.copy(res.path, row.thumbPath); file = row.thumbPath; } catch (e) { /* use res.path */ }
        }
        return file;
      }, function (err) {
        throw new Error((err && err.message) ? err.message : ('تعذّر توليد صورة الدرس: ' + String(err)));
      });
    }

    async function ensureThumbFile(row, entry) {
      var c = cepApi();
      if (c.exists(row.thumbPath)) return row.thumbPath;
      return generateThumb(row, entry);
    }

    async function createSequenceHost(row, entry) {
      var c = cepApi();
      var lib = state.library;
      var templatePath = lib && lib.templatePath;
      if (!templatePath) throw new Error('مسار قالب السيكوينس غير معروف (library.json مفقود). أعد تثبيت مكتبة الوسائط.');
      if (!c.exists(templatePath)) throw new Error('ملف قوالب المكتبة غير موجود: ' + templatePath + ' — أعد تثبيت مكتبة الوسائط.');
      await c.callHost('createSequence', {
        name: row.sequenceName,
        templatePath: templatePath,
        templateName: templateNameFor(entry)
      }, { timeoutMs: 90000 });
      await refreshHost();
      var seq = findSequence(row.sequenceName);
      if (!seq) { await refreshHost(); seq = findSequence(row.sequenceName); }
      if (!seq) throw new Error('أُنشئ السيكوينس لكنه لم يظهر في قائمة تسلسلات المشروع: ' + row.sequenceName);
      return seq;
    }

    async function ensureSequence(row, entry) {
      var existing = findSequence(row.sequenceName);
      if (existing) return existing;
      return createSequenceHost(row, entry);
    }

    function arrangeAssets(row, entry) {
      var c = cepApi();
      function required(label, file) {
        if (!file) throw new Error('ملف «' + label + '» غير معرّف في مكتبة الوسائط (library.json). أعد تثبيت المكتبة.');
        if (!c.exists(file)) throw new Error('ملف «' + label + '» غير موجود في المكتبة: ' + file + ' — أعد تثبيت المكتبة.');
        return file;
      }
      function optional(file) { return file && c.exists(file) ? file : ''; }
      var card = c.exists(row.thumbPath) ? row.thumbPath : '';
      if (!card) throw new Error('صورة الدرس غير موجودة: ' + row.thumbPath + ' — أعد المحاولة.');
      return {
        introPath: required('المقدمة', entry.intro),
        outroPath: required('النهاية', entry.outro),
        overlayPath: required('عناصر الطبقة (overlay)', entry.overlay),
        cardStartPath: card,
        cardEndPath: card,
        logoPath: optional(entry.logo),
        baseThumbPath: optional(entry.baseThumb)
      };
    }

    async function arrangeCore(row, entry, setLabel) {
      var c = cepApi();
      await ensureHost();
      if (setLabel) setLabel('جارٍ تجهيز الصورة والسيكوينس…');
      await ensureThumbFile(row, entry);
      await ensureSequence(row, entry);

      var t = entry.timing || {};
      var timing = {
        introFrames: numOr(t.introFrames, 0),
        frontCardFrames: numOr(t.frontCardFrames, 0),
        frontGapFrames: numOr(t.frontGapFrames, 45),
        endGapFrames: numOr(t.endGapFrames, 45),
        endCardFrames: numOr(t.endCardFrames, 0),
        outroFrames: numOr(t.outroFrames, 0),
        introSourceInFrames: numOr(t.introSourceInFrames, 0),
        outroSourceInFrames: numOr(t.outroSourceInFrames, 0),
        fps: numOr(t.fps, 0)
      };
      if (!(timing.fps > 0)) throw new Error('إعدادات fps غير صالحة في مكتبة الوسائط (library.json).');

      var payload = {
        sequenceName: row.sequenceName,
        subject: row.subjectKey,
        assets: arrangeAssets(row, entry),
        timing: timing,
        contentTrack: contentTrackIndex(),
        titleTrack: TITLE_TRACK,
        overlayTrack: OVERLAY_TRACK
      };
      var bins = entry.bins || (state.library && state.library.bins);
      if (bins) payload.bins = bins;
      // Context extras — the host may ignore them.
      payload.subjectLabel = entry.label;
      payload.sequenceLabel = entry.sequenceLabel;
      payload.lessonNo = row.lessonNo;
      payload.title = row.title || '';
      payload.bookTitle = row.bookTitle || entry.book || '';
      payload.dateISO = row.date;
      payload.dateCompact = compactDate(row.date);

      if (setLabel) setLabel('جارٍ ترتيب المقدمة والنهاية…');
      try {
        await c.callHost('arrangeSequence', payload, { timeoutMs: 240000 });
      } catch (arrErr) {
        if (arrErr && arrErr.code === 'CONTENT_TOO_SHORT') {
          var det = arrErr.details || {};
          var foundSec = numOr(det.contentSeconds, 0);
          var minSec = numOr(det.minimumContentSeconds, 0);
          var minFrames = numOr(det.minimumContentFrames, 0);
          throw new Error('المحتوى قصير جدًا للترتيب: مدته ' + foundSec.toFixed(2) + ' ثانية، والحد الأدنى ' + minSec.toFixed(2) + ' ثانية (' + minFrames + ' إطارًا عند ' + numOr(det.fps, timing.fps) + ' fps). أضف مقطع المحتوى كاملًا أو لا تستخدم «رتّب». لم يُغيَّر شيء في التسلسل.');
        }
        throw arrErr;
      }

      state.projectState.applied[row.sequenceName] = {
        arranged: true,
        arrangedAt: new Date().toISOString(),
        thumbSig: row.thumbSig || null
      };
      try { saveProjectState(); } catch (e) { /* state is best effort; the host flag still counts */ }
      await refreshHost();
      return payload;
    }

    /* ----------------------------- init --------------------------- */

    function init() {
      if (state.initPromise) return state.initPromise;
      state.initPromise = withBusy(null, 'جارٍ تجهيز اللوحة…', async function (setLabel) {
        requireCepExists();
        loadConfig();
        loadLibrary();
        setLabel('جارٍ تحميل بيانات الدروس…');
        await loadData();
        setLabel('جارٍ الاتصال بـ Premiere Pro…');
        await refreshHost();
      }).then(function () {
        state.initPromise = null;
        return getSnapshot();
      }, function (err) {
        state.initPromise = null;
        throw err;
      });
      return state.initPromise;
    }

    function requireCepExists() {
      var c = W.Fajr && W.Fajr.cep;
      if (!c) throw new Error('طبقة الاتصال (js/cep.js) غير محمّلة. أعد فتح اللوحة.');
    }

    async function refresh() {
      return withBusy(null, 'جارٍ تحديث البيانات…', async function (setLabel) {
        requireCepExists();
        loadConfig();
        loadLibrary();
        setLabel('جارٍ تحميل بيانات الدروس…');
        await loadData();
        setLabel('جارٍ تحديث تسلسلات Premiere…');
        await refreshHost();
      }).then(function () { return getSnapshot(); });
    }

    /* ---------------------------- actions ------------------------- */

    async function setDate(dateISO) {
      if (state.busy) throw busyError();
      var iso = str(dateISO);
      if (!isValidDate(iso)) throw new Error('صيغة التاريخ غير صحيحة: «' + String(dateISO == null ? '' : dateISO) + '». الصيغة المطلوبة YYYY-MM-DD.');
      state.date = iso;
      emit();
      return getSnapshot();
    }

    async function addManualLesson(input) {
      if (state.busy) throw busyError();
      if (!state.config) loadConfig();
      input = input || {};
      var subjectKey = cleanText(input.subjectKey);
      if (!subjectKey) throw new Error('المادة مطلوبة.');
      if (!(state.library && state.library.index && state.library.index[subjectKey])) {
        throw new Error('مادة غير معروفة: ' + subjectKey);
      }
      var lessonNo = toInt(input.lessonNo);
      if (!(lessonNo > 0) || lessonNo > 99999) throw new Error('رقم الدرس غير صالح. أدخل رقمًا صحيحًا أكبر من صفر.');
      var date = state.date;
      var rows = buildRows();
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].subjectKey === subjectKey && rows[i].lessonNo === lessonNo) {
          throw new Error('الدرس «' + rows[i].subjectLabel + ' ' + lessonNo + '» مضاف بالفعل في هذا اليوم.');
        }
      }
      var cfg = currentConfig();
      if (!cfg.manualLessons) cfg.manualLessons = {};
      if (!Array.isArray(cfg.manualLessons[date])) cfg.manualLessons[date] = [];
      cfg.manualLessons[date].push({
        subjectKey: subjectKey,
        lessonNo: lessonNo,
        title: cleanText(input.title).slice(0, 300),
        bookTitle: cleanText(input.bookTitle).slice(0, 300)
      });
      saveConfig();
      emit();
      return getSnapshot();
    }

    async function removeManualLesson(key) {
      if (state.busy) throw busyError();
      if (!state.config) loadConfig();
      var parts = String(key == null ? '' : key).split('|');
      if (parts.length < 4 || parts[3] !== 'm') throw new Error('لا يمكن حذف هذا الدرس: الحذف متاح فقط للدروس المضافة يدويًا.');
      var date = parts[0], subjectKey = parts[1], lessonNo = toInt(parts[2]);
      var cfg = currentConfig();
      var list = cfg.manualLessons && cfg.manualLessons[date];
      var idx = -1;
      if (Array.isArray(list)) {
        for (var i = 0; i < list.length; i++) {
          if (list[i] && list[i].subjectKey === subjectKey && toInt(list[i].lessonNo) === lessonNo) { idx = i; break; }
        }
      }
      if (idx < 0) throw new Error('الدرس اليدوي غير موجود (ربما حُذف سابقًا).');
      list.splice(idx, 1);
      if (!list.length) delete cfg.manualLessons[date];
      delete state.rowErrors[key];
      saveConfig();
      emit();
      return getSnapshot();
    }

    async function prepareLesson(key) {
      await withBusy(key, 'جارٍ تجهيز السيكوينس…', async function (setLabel) {
        delete state.rowErrors[key];
        var row = requireRow(key);
        var entry = subjectEntry(row.subjectKey);
        emit();
        try {
          setLabel('جارٍ توليد صورة الدرس…');
          await ensureThumbFile(row, entry);
          await ensureHost();
          if (!findSequence(row.sequenceName)) {
            setLabel('جارٍ إنشاء السيكوينس…');
            await createSequenceHost(row, entry);
          } else {
            await refreshHost();
          }
        } catch (err) {
          throw failRow(key, err);
        }
      });
      return getSnapshot();
    }

    async function arrangeLesson(key) {
      await withBusy(key, 'جارٍ ترتيب السيكوينس…', async function (setLabel) {
        delete state.rowErrors[key];
        var row = requireRow(key);
        var entry = subjectEntry(row.subjectKey);
        emit();
        try {
          await arrangeCore(row, entry, setLabel);
        } catch (err) {
          throw failRow(key, err);
        }
      });
      return getSnapshot();
    }

    async function exportLesson(key) {
      await withBusy(key, 'جارٍ التصدير…', async function (setLabel) {
        delete state.rowErrors[key];
        var row = requireRow(key);
        var entry = subjectEntry(row.subjectKey);
        emit();
        var tmpPath = '';
        try {
          var c = cepApi();
          var p = c.path();
          var exportRoot = str(currentConfig().exportRoot);
          if (!exportRoot) throw new Error('لم يتم تحديد مجلد التصدير. اختر مجلد التصدير أولًا.');
          if (!c.isDir(exportRoot)) throw new Error('مجلد التصدير غير موجود: ' + exportRoot + ' — اختر مجلدًا آخر.');
          await ensureHost();

          var preset = effectivePresetPath();
          if (!preset) throw new Error('ملف إعدادات التصدير (preset) غير موجود في المكتبة. أعد تثبيت المكتبة أو حدّد ملف .epr.');
          if (!c.exists(preset)) throw new Error('ملف إعدادات التصدير غير موجود: ' + preset);

          var fresh = requireRow(key);
          if (!fresh.arranged || !fresh.sequenceExists || fresh.thumbStale) {
            setLabel('جارٍ ترتيب السيكوينس قبل التصدير…');
            await arrangeCore(fresh, entry, setLabel);
            fresh = requireRow(key);
          }
          if (!fresh.sequenceExists) throw new Error('التسلسل غير موجود في مشروع Premiere: ' + fresh.sequenceName);

          c.mkdirp(fresh.exportDir);
          tmpPath = p.join(c.asciiTempDir(), 'fm_export_' + c.sha1(fresh.sequenceName).slice(0, 12) + '_' + Date.now().toString(36) + '.mp4');
          c.unlink(tmpPath);

          setLabel('جارٍ التصدير من Premiere… (قد يستغرق دقائق)');
          try {
            await c.callHost('exportSequence', {
              sequenceName: fresh.sequenceName,
              outputPath: tmpPath,
              presetPath: preset,
              workAreaType: 0
            }, { timeoutMs: 0 });
          } catch (err) {
            c.unlink(tmpPath);
            throw err;
          }

          var size = 0;
          try { size = c.fs().statSync(tmpPath).size; } catch (e) { size = 0; }
          if (!c.exists(tmpPath) || !(size > 0)) {
            c.unlink(tmpPath);
            throw new Error('لم يُنتج Premiere ملف الفيديو. لم يُستبدل أي ملف سابق.');
          }

          setLabel('جارٍ نقل الملف إلى مجلد التصدير…');
          var finalPath = fresh.exportPath;
          c.replaceFile(tmpPath, finalPath);
          tmpPath = '';

          state.projectState.exported[fresh.sequenceName] = { exportedAt: new Date().toISOString(), outputPath: finalPath };
          try { saveProjectState(); } catch (e) { /* file existence still marks the row exported */ }
          await refreshHost();
        } catch (err) {
          if (tmpPath) { try { cepApi().unlink(tmpPath); } catch (e) { /* ignore */ } }
          throw failRow(key, err);
        }
      });
      return getSnapshot();
    }

    // Every sequence name this tool may have created in the current project:
    // arranged/exported state + all scheduled lesson days + manual lessons.
    function allManagedSequenceNames() {
      var names = {};
      var applied = (state.projectState && state.projectState.applied) || {};
      var exported = (state.projectState && state.projectState.exported) || {};
      Object.keys(applied).forEach(function (n) { names[n] = true; });
      Object.keys(exported).forEach(function (n) { names[n] = true; });
      var days = (state.data && Array.isArray(state.data.days)) ? state.data.days : [];
      days.forEach(function (day) {
        if (!day || !Array.isArray(day.lessons)) return;
        day.lessons.forEach(function (l) {
          if (!l || !str(l.subject) || !toInt(l.no)) return;
          names[sequenceNameFor(str(l.subject), day.date, toInt(l.no))] = true;
        });
      });
      var manual = currentConfig().manualLessons || {};
      Object.keys(manual).forEach(function (date) {
        if (!Array.isArray(manual[date])) return;
        manual[date].forEach(function (m) {
          if (!m || !str(m.subjectKey) || !toInt(m.lessonNo)) return;
          names[sequenceNameFor(str(m.subjectKey), date, toInt(m.lessonNo))] = true;
        });
      });
      return Object.keys(names).sort();
    }

    // Clears the tool's own sequences/bins from the Premiere project and resets the
    // local per-project state. Exported MP4 files are never touched.
    async function resetProject() {
      await withBusy(null, 'جارٍ تصفير المشروع…', async function () {
        await ensureHost();
        var c = cepApi();
        var payload = {
          sequenceNames: allManagedSequenceNames(),
          titleTrack: TITLE_TRACK
        };
        var libBins = state.library && state.library.bins;
        if (libBins) payload.bins = libBins;
        var res = await c.callHost('resetProject', payload, { timeoutMs: 180000 });
        var d = hostData(res);
        state.projectState = { applied: {}, exported: {} };
        state.rowErrors = {};
        try { saveProjectState(); } catch (e) { /* state is best effort */ }
        state.lastReset = {
          deletedSequences: Array.isArray(d.deletedSequences) ? d.deletedSequences : [],
          skippedSequences: Array.isArray(d.skippedSequences) ? d.skippedSequences : [],
          deletedBins: Array.isArray(d.deletedBins) ? d.deletedBins : [],
          warnings: Array.isArray(d.warnings) ? d.warnings : []
        };
        await refreshHost();
      });
      return getSnapshot();
    }

    async function chooseExportRoot() {
      await withBusy(null, 'جارٍ اختيار مجلد التصدير…', async function () {
        try {
          var c = cepApi();
          if (!state.config) loadConfig();
          var chosen = await c.chooseFolder({
            initialDir: str(currentConfig().exportRoot),
            title: 'اختر مجلد تصدير الفيديوهات'
          });
          if (!chosen) return; // cancelled
          if (!c.isDir(chosen)) throw new Error('المجلد المختار غير موجود: ' + chosen);
          state.config.exportRoot = c.path().normalize(chosen);
          if (!state.config.exportPreset) {
            var def = state.library && state.library.presetPath;
            if (def && c.exists(def)) state.config.exportPreset = def;
          }
          saveConfig();
        } catch (err) {
          var out = new Error((err && err.message) ? err.message : String(err));
          if (err) out.code = err.code;
          throw out;
        }
      });
      return getSnapshot();
    }

    async function setContentTrack(index) {
      if (state.busy) throw busyError();
      if (!state.config) loadConfig();
      var n = (typeof index === 'string' && index.trim() !== '') ? toInt(index) : index;
      if (typeof n !== 'number' || !isFinite(n) || Math.floor(n) !== n || n < 0 || n > 15) {
        throw new Error('رقم مسار المحتوى غير صالح: «' + String(index) + '». أدخل رقمًا صحيحًا من 0 إلى 15 (0 = V1).');
      }
      if (currentConfig().contentTrack !== n) {
        state.config.contentTrack = n;
        saveConfig();
      } else {
        state.config.contentTrack = n;
      }
      emit();
      return getSnapshot();
    }

    async function openExportFolder() {
      if (state.busy) throw busyError();
      var c = cepApi();
      if (!state.config) loadConfig();
      var root = str(currentConfig().exportRoot);
      if (!root) throw new Error('لم يتم تحديد مجلد التصدير بعد. اختر مجلد التصدير أولًا.');
      if (!c.isDir(root)) throw new Error('مجلد التصدير غير موجود: ' + root);
      var dated = c.path().join(root, compactDate(state.date));
      var target = c.isDir(dated) ? dated : root;
      var opened = c.openFolder(target);
      if (!opened) throw new Error('تعذّر فتح مجلد التصدير: ' + target);
      return getSnapshot();
    }

    function onChange(cb) {
      if (typeof cb !== 'function') throw new Error('onChange يتطلب دالة.');
      state.listeners.push(cb);
      return function unsubscribe() {
        var i = state.listeners.indexOf(cb);
        if (i >= 0) state.listeners.splice(i, 1);
      };
    }

    return {
      init: init,
      refresh: refresh,
      setDate: setDate,
      addManualLesson: addManualLesson,
      removeManualLesson: removeManualLesson,
      prepareLesson: prepareLesson,
      arrangeLesson: arrangeLesson,
      exportLesson: exportLesson,
      resetProject: resetProject,
      chooseExportRoot: chooseExportRoot,
      setContentTrack: setContentTrack,
      openExportFolder: openExportFolder,
      getSnapshot: getSnapshot,
      onChange: onChange
    };
  }

  var controller = createController(typeof window !== 'undefined' ? window : globalThis);
  if (global.Fajr || typeof window !== 'undefined') {
    var F = global.Fajr = global.Fajr || {};
    F.controller = controller;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = controller;
    module.exports.createController = createController;
  }
})(typeof window !== 'undefined' ? window : globalThis);
