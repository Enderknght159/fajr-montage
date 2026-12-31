/* مونتاج دروس الفجر: واجهة اللوحة (classic script, no modules).
   Exposes window.Fajr.ui = { mount(root, { mock }) }. Falls back to a built-in mock
   when window.Fajr.controller is absent or ?mock=1 is present. */
(function () {
  'use strict';

  var Fajr = window.Fajr = window.Fajr || {};

  var MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  var DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
  var STATUS_TEXT = { 'new': 'جديد', sequence: 'السيكوينس جاهز', arranged: 'مرتّب', exported: 'تم التصدير', missing: 'السيكوينس محذوف', error: 'خطأ' };
  var BUSY_TEXT = {
    prepare: 'جارٍ تجهيز السيكوينس…',
    arrange: 'جارٍ ترتيب المقدمة والنهاية…',
    'export': 'جارٍ التصدير…',
    remove: 'جارٍ حذف الدرس…',
    'choose-root': 'جارٍ اختيار المجلد…',
    refresh: 'جارٍ التحديث…',
    'open-folder': 'جارٍ فتح المجلد…',
    today: 'جارٍ التحميل…',
    add: 'جارٍ إضافة الدرس…',
    'reset-project': 'جارٍ تصفير المشروع…'
  };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function attrEsc(v) {
    return String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function parseIso(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!m) return null;
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return isNaN(d.getTime()) ? null : d;
  }

  function formatDate(iso) {
    var d = parseIso(iso);
    if (!d) return '';
    return DAYS[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
  }

  function todayIso() {
    var n = new Date();
    return n.getFullYear() + '-' + pad2(n.getMonth() + 1) + '-' + pad2(n.getDate());
  }

  function countLabel(n) {
    if (n === 1) return 'درس واحد';
    if (n === 2) return 'درسان';
    if (n >= 3 && n <= 10) return n + ' دروس';
    return n + ' درسًا';
  }

  /* ------------------------------------------------------------------ mock */

  function mockThumb(text) {
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90">' +
      '<rect width="160" height="90" fill="#006843"/>' +
      '<rect x="5" y="5" width="150" height="80" fill="none" stroke="#c9ab5f" stroke-width="2"/>' +
      '<text x="80" y="52" font-size="19" font-family="Tahoma, Arial, sans-serif" font-weight="bold" fill="#f2ecdf" text-anchor="middle">' + text + '</text>' +
      '</svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function createMock() {
    var params = {};
    String(window.location.search || '').replace(/^\?/, '').split('&').forEach(function (kv) {
      if (!kv) return;
      var p = kv.split('=');
      params[decodeURIComponent(p[0])] = decodeURIComponent(p[1] || '');
    });
    var forced = params.state || '';
    var subjects = [
      { key: 'fiqh', label: 'الفقه' },
      { key: 'hadith', label: 'الحديث' },
      { key: 'tafsir', label: 'التفسير' },
      { key: 'nahw', label: 'النحو' }
    ];
    var listeners = [];
    var manualByDate = {};
    var now = new Date();
    var TODAY = todayIso();
    var y = new Date(now.getTime() - 86400000);
    var YESTERDAY = y.getFullYear() + '-' + pad2(y.getMonth() + 1) + '-' + pad2(y.getDate());

    var snapshot = {
      date: TODAY,
      source: { status: 'online', message: '' },
      exportRoot: 'D:\\Fajr\\Exports',
      presetPath: 'D:\\Fajr\\Presets\\fajr-lesson-2026.prproj',
      activeSequence: null,
      contentTrack: 0,
      busy: false,
      rows: [],
      subjects: subjects,
      exportRootError: ''
    };

    function labelOf(key) {
      for (var i = 0; i < subjects.length; i++) if (subjects[i].key === key) return subjects[i].label;
      return key;
    }

    function makeRow(o, date) {
      return {
        key: o.key, date: date, subjectKey: o.subjectKey, subjectLabel: labelOf(o.subjectKey),
        lessonNo: o.lessonNo, title: o.title || '', bookTitle: o.bookTitle || '', reciter: o.reciter || '',
        sequenceName: o.sequenceName || '', thumbFilename: o.thumbFilename || '', thumbUrl: o.thumbUrl || '',
        exportDir: o.exportDir || '', exportPath: o.exportPath || '', status: o.status || 'new',
        sequenceExists: !!o.sequenceExists, arranged: !!o.arranged, exported: !!o.exported,
        isActive: !!o.isActive, manual: !!o.manual, error: o.error || ''
      };
    }

    function baseRows(date) {
      if (forced === 'empty' || forced === 'error') return [];
      if (date === TODAY) {
        return [
          makeRow({ key: 'fiqh-12', subjectKey: 'fiqh', lessonNo: 12, title: 'كتاب الطهارة: باب الوضوء', bookTitle: 'منهاج الطالبين', reciter: 'الشيخ عبد الكريم الرفاعي', sequenceName: 'فقه 12', thumbFilename: 'fiqh-12.png', thumbUrl: mockThumb('فقه 12'), status: 'exported', sequenceExists: true, arranged: true, exported: true, exportDir: 'D:\\Fajr\\Exports\\' + date, exportPath: 'D:\\Fajr\\Exports\\' + date + '\\fiqh-12.mp4' }, date),
          makeRow({ key: 'fiqh-13', subjectKey: 'fiqh', lessonNo: 13, title: 'كتاب الصلاة: شروط الصلاة', reciter: 'الشيخ عبد الكريم الرفاعي', status: 'error', error: 'لم يُعثر على تسجيل الدرس 13 في مجلد المصدر.' }, date),
          makeRow({ key: 'hadith-4', subjectKey: 'hadith', lessonNo: 4, title: 'الأربعون النووية: الحديث الرابع', bookTitle: 'الأربعون النووية', reciter: 'الشيخ عبد الكريم الرفاعي', sequenceName: 'حديث 4', thumbFilename: 'hadith-4.png', thumbUrl: mockThumb('حديث 4'), status: 'arranged', sequenceExists: true, arranged: true, isActive: true }, date),
          makeRow({ key: 'tafsir-7', subjectKey: 'tafsir', lessonNo: 7, title: 'سورة البقرة: آية الكرسي', reciter: 'الشيخ عبد الكريم الرفاعي', sequenceName: 'تفسير 7', thumbFilename: 'tafsir-7.png', thumbUrl: mockThumb('تفسير 7'), status: 'sequence', sequenceExists: true }, date),
          makeRow({ key: 'nahw-3', subjectKey: 'nahw', lessonNo: 3, title: '', reciter: '', status: 'new' }, date)
        ];
      }
      if (date === YESTERDAY) {
        return [
          makeRow({ key: 'tafsir-6', subjectKey: 'tafsir', lessonNo: 6, title: 'سورة الفاتحة: تفسير الآيات', sequenceName: 'تفسير 6', thumbFilename: 'tafsir-6.png', thumbUrl: mockThumb('تفسير 6'), status: 'sequence', sequenceExists: true }, date),
          makeRow({ key: 'hadith-3', subjectKey: 'hadith', lessonNo: 3, title: 'الأربعون النووية: الحديث الثالث', status: 'new' }, date)
        ];
      }
      return [];
    }

    function seed(date) {
      return baseRows(date).concat((manualByDate[date] || []).map(function (r) { return r; }));
    }

    function emit() {
      var snap = snapshot;
      listeners.slice().forEach(function (cb) { try { cb(snap); } catch (e) { /* listener errors stay local */ } });
    }

    function wait(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }

    function rowOf(key) {
      for (var i = 0; i < snapshot.rows.length; i++) if (snapshot.rows[i].key === key) return snapshot.rows[i];
      return null;
    }

    function mutate(key, ms, fn) {
      if (snapshot.busy) return Promise.resolve(snapshot);
      snapshot.busy = true;
      emit();
      return wait(ms).then(function () {
        var row = rowOf(key);
        if (row) fn(row);
        snapshot.busy = false;
        emit();
        return snapshot;
      });
    }

    function withSequence(row) {
      if (!row.sequenceName) row.sequenceName = row.subjectLabel + ' ' + row.lessonNo;
      if (!row.thumbUrl) row.thumbUrl = mockThumb(row.subjectLabel + ' ' + row.lessonNo);
      if (!row.thumbFilename) row.thumbFilename = row.subjectKey + '-' + row.lessonNo + '.png';
      row.sequenceExists = true;
      row.error = '';
    }

    function init() {
      if (forced === 'loading') return new Promise(function () {});
      snapshot.rows = seed(snapshot.date);
      if (forced === 'error') snapshot.source = { status: 'error', message: 'تعذّر الاتصال بمجلد الدروس. تحقق من الاتصال ثم أعد المحاولة.' };
      else if (forced === 'cache') snapshot.source = { status: 'cache', message: 'معروضة نسخة محفوظة من دروس اليوم.' };
      if (snapshot.rows.length) {
        var first = snapshot.rows[0];
        for (var i = 0; i < snapshot.rows.length; i++) if (snapshot.rows[i].isActive) first = snapshot.rows[i];
        if (first.sequenceName) snapshot.activeSequence = { name: first.sequenceName };
      }
      return Promise.resolve(snapshot);
    }

    function refresh() {
      if (snapshot.busy) return Promise.resolve(snapshot);
      snapshot.busy = true;
      emit();
      return wait(350).then(function () {
        snapshot.rows = seed(snapshot.date);
        snapshot.source = { status: 'online', message: '' };
        snapshot.busy = false;
        emit();
        return snapshot;
      });
    }

    function setDate(iso) {
      if (!parseIso(iso) || snapshot.busy) return Promise.resolve(snapshot);
      snapshot.busy = true;
      emit();
      return wait(300).then(function () {
        snapshot.date = iso;
        snapshot.rows = seed(iso);
        snapshot.exportRootError = '';
        snapshot.activeSequence = null;
        for (var i = 0; i < snapshot.rows.length; i++) {
          if (snapshot.rows[i].isActive && snapshot.rows[i].sequenceName) snapshot.activeSequence = { name: snapshot.rows[i].sequenceName };
        }
        snapshot.busy = false;
        emit();
        return snapshot;
      });
    }

    function addManualLesson(input) {
      input = input || {};
      if (snapshot.busy) return Promise.resolve(snapshot);
      var date = snapshot.date;
      var lessonNo = Number(input.lessonNo);
      snapshot.busy = true;
      emit();
      return wait(350).then(function () {
        var key = 'manual-' + date + '-' + input.subjectKey + '-' + lessonNo;
        if (!rowOf(key)) {
          var row = makeRow({
            key: key, subjectKey: input.subjectKey, lessonNo: lessonNo,
            title: String(input.title || '').trim(), bookTitle: String(input.bookTitle || '').trim(), manual: true
          }, date);
          (manualByDate[date] = manualByDate[date] || []).push(row);
          snapshot.rows = snapshot.rows.concat([row]);
        }
        snapshot.busy = false;
        emit();
        return snapshot;
      });
    }

    function removeManualLesson(key) {
      return mutate(key, 250, function (row) {
        snapshot.rows = snapshot.rows.filter(function (r) { return r.key !== key; });
        var list = manualByDate[row.date] || [];
        manualByDate[row.date] = list.filter(function (r) { return r.key !== key; });
      });
    }

    function prepareLesson(key) {
      return mutate(key, 700, function (row) {
        withSequence(row);
        row.arranged = false;
        row.exported = false;
        row.status = 'sequence';
      });
    }

    function arrangeLesson(key) {
      return mutate(key, 700, function (row) {
        withSequence(row);
        row.arranged = true;
        row.exported = false;
        row.status = 'arranged';
      });
    }

    function exportLesson(key) {
      if (snapshot.busy) return Promise.resolve(snapshot);
      if (!snapshot.exportRoot) {
        snapshot.exportRootError = 'اختر مجلد التصدير أولًا.';
        emit();
        return Promise.reject(new Error('اختر مجلد التصدير أولًا ثم أعد التصدير.'));
      }
      return mutate(key, 800, function (row) {
        withSequence(row);
        row.arranged = true;
        row.exported = true;
        row.status = 'exported';
        row.exportDir = snapshot.exportRoot + '\\' + snapshot.date;
        row.exportPath = row.exportDir + '\\' + row.subjectKey + '-' + row.lessonNo + '.mp4';
      });
    }

    function resetProject() {
      return wait(300).then(function () {
        snapshot.rows.forEach(function (row) {
          row.arranged = false;
          row.exported = false;
          row.sequenceExists = false;
          row.sequenceMissing = false;
          row.thumbStale = false;
          row.status = 'new';
        });
        snapshot.lastReset = { deletedSequences: [], skippedSequences: [], deletedBins: ['Fajr Montage'], warnings: [] };
        emit();
        return snapshot;
      });
    }

    function chooseExportRoot() {
      if (snapshot.busy) return Promise.resolve(snapshot);
      snapshot.busy = true;
      emit();
      return wait(350).then(function () {
        snapshot.exportRoot = 'D:\\Fajr\\Exports';
        snapshot.exportRootError = '';
        snapshot.busy = false;
        emit();
        return snapshot;
      });
    }

    function setContentTrack(index) {
      var idx = Number(index);
      if (isNaN(idx)) return Promise.resolve(snapshot);
      snapshot.contentTrack = Math.max(0, Math.min(3, idx));
      emit();
      return Promise.resolve(snapshot);
    }

    function openExportFolder() {
      return wait(200).then(function () { return snapshot; });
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
      getSnapshot: function () { return snapshot; },
      onChange: function (cb) {
        listeners.push(cb);
        return function () {
          var i = listeners.indexOf(cb);
          if (i >= 0) listeners.splice(i, 1);
        };
      }
    };
  }

  /* --------------------------------------------------------------- mounting */

  function mount(root, options) {
    options = options || {};
    if (typeof root === 'string') root = document.querySelector(root);
    if (!root) throw new Error('Fajr.ui.mount: root element not found');
    if (root.__fajrMounted) return root.__fajrMounted;

    var search = String(window.location.search || '');
    var explicitMock = options.mock === true || window.FAJR_MOCK === true || /[?&]mock=1(&|$)/.test(search);
    var controller = (Fajr && Fajr.controller) ? Fajr.controller : null;
    if (!controller || explicitMock) controller = createMock();

    var state = {
      snapshot: null,
      pending: null,
      focusId: '',
      notice: '',
      addOpen: null,
      settingsOpen: false,
      addDraft: null,
      addError: ''
    };

    root.innerHTML =
      '<div class="app">' +
        '<header class="topbar">' +
          '<div class="brand">' +
            '<img class="brand__emblem" src="assets/brand/emblem.png" width="44" height="50" alt="شعار دروس الفجر">' +
            '<div class="brand__text">' +
              '<h1 class="brand__title">مونتاج دروس الفجر</h1>' +
              '<p class="brand__subtitle">جامع الشيخ عبد الكريم الرفاعي</p>' +
            '</div>' +
          '</div>' +
          '<div class="toolbar" id="fajr-toolbar"></div>' +
        '</header>' +
        '<p class="notice" id="fajr-notice" role="status" aria-live="polite"></p>' +
        '<main class="main" id="fajr-main"></main>' +
      '</div>';

    var toolbarEl = root.querySelector('#fajr-toolbar');
    var noticeEl = root.querySelector('#fajr-notice');
    var mainEl = root.querySelector('#fajr-main');

    var api = { controller: controller, isMock: controller !== Fajr.controller, destroy: function () { root.__fajrMounted = null; } };
    root.__fajrMounted = api;

    function isBusy() {
      return !!state.pending || !!(state.snapshot && state.snapshot.busy);
    }

    function currentOrEmpty() {
      return state.snapshot || {
        date: '', source: { status: 'online', message: '' }, exportRoot: '', presetPath: '',
        activeSequence: null, contentTrack: 0, busy: false, rows: [], subjects: [], exportRootError: ''
      };
    }

    function setNotice(text) {
      state.notice = text || '';
      if (noticeEl) noticeEl.textContent = state.notice;
    }

    function stripMode(row) {
      if (row.arranged || row.exported || row.status === 'arranged' || row.status === 'exported') return 'arranged';
      if (row.sequenceExists || row.status === 'sequence') return 'sequence';
      return 'new';
    }

    /* ------------------------------------------------------------- markup */

    function actionBtn(a, row) {
      var busy = isBusy();
      var running = !!(state.pending && state.pending.kind === a.kind && (a.key == null || state.pending.key === a.key));
      var label = running ? BUSY_TEXT[a.kind] : a.label;
      var cls = a.cls === 'primary' ? 'btn btn--primary' : a.cls === 'danger' ? 'btn btn--danger' : 'btn btn--quiet';
      var focus = a.kind + ':' + (row ? row.key : 'none');
      return '<button class="' + cls + '" type="button" data-act="' + a.kind + '"' +
        (a.key != null ? ' data-key="' + esc(a.key) + '"' : '') +
        ' data-focus="' + esc(focus) + '"' + (busy ? ' disabled' : '') + '>' + esc(label) + '</button>';
    }

    function rowActions(row) {
      var list = [];
      var exported = !!row.exported || row.status === 'exported';
      var arranged = !!row.arranged || exported || row.status === 'arranged';
      var hasSeq = !!row.sequenceExists || arranged || row.status === 'sequence';
      var missing = row.status === 'missing' || !!row.sequenceMissing;
      if (exported) {
        list.push({ kind: 'export', key: row.key, label: 'تصدير مرة أخرى', cls: 'quiet' });
        list.push({ kind: 'arrange', key: row.key, label: 'إعادة الترتيب', cls: 'quiet' });
        if (typeof controller.openExportFolder === 'function') {
          list.push({ kind: 'open-folder', key: row.key, label: 'فتح مجلد التصدير', cls: 'quiet' });
        }
      } else if (arranged && hasSeq) {
        list.push({ kind: 'export', key: row.key, label: 'تصدير', cls: 'primary' });
        list.push({ kind: 'arrange', key: row.key, label: 'إعادة الترتيب', cls: 'quiet' });
      } else if (missing) {
        list.push({ kind: 'prepare', key: row.key, label: 'إعادة إنشاء السيكوينس', cls: 'primary' });
        if (row.exportFileExists && typeof controller.openExportFolder === 'function') {
          list.push({ kind: 'open-folder', key: row.key, label: 'فتح مجلد التصدير', cls: 'quiet' });
        }
      } else if (hasSeq) {
        list.push({ kind: 'arrange', key: row.key, label: 'رتّب المقدمة والنهاية', cls: 'primary' });
      } else {
        list.push({ kind: 'prepare', key: row.key, label: 'جهّز السيكوينس', cls: 'primary' });
      }
      if (row.manual) list.push({ kind: 'remove', key: row.key, label: 'حذف الدرس اليدوي', cls: 'danger' });
      return list;
    }

    function stripHtml(row) {
      var mode = stripMode(row);
      var segs = [
        { cls: 'intro', label: 'مقدمة', text: '' },
        { cls: 'thumb', label: 'ثمبنيل أول', text: '' },
        { cls: 'content', label: 'المقطع', text: 'المقطع' },
        { cls: 'thumb', label: 'ثمبنيل أخير', text: '' },
        { cls: 'outro', label: 'أوترو', text: '' }
      ];
      return '<div class="strip strip--' + mode + '" role="img" aria-label="شريط الدرس: مقدمة، ثمبنيل أول، المقطع، ثمبنيل أخير، أوترو">' +
        segs.map(function (sg) {
          return '<span class="strip__seg strip__seg--' + sg.cls + '" title="' + sg.label + '">' +
            (sg.text ? '<span class="strip__label">' + sg.text + '</span>' : '') + '</span>';
        }).join('') +
      '</div>';
    }

    function rowHtml(row) {
      var tone = STATUS_TEXT[row.status] ? row.status : 'new';
      var titleText = row.title ? row.title : (row.subjectLabel + '، الدرس ' + row.lessonNo);
      var subParts = [];
      if (row.title) subParts.push(row.subjectLabel + '، الدرس ' + row.lessonNo);
      if (row.manual) subParts.push('مضاف يدويًا');
      if (row.bookTitle) subParts.push('الكتاب: ' + row.bookTitle);
      var sub = subParts.join('، ');

      var thumb = row.thumbUrl
        ? '<div class="thumb"><img class="thumb__img" src="' + esc(row.thumbUrl) + '" width="160" height="90" alt=""></div>'
        : '<div class="thumb"><span class="thumb__placeholder">الثمبنيل يُولَّد عند التجهيز</span></div>';

      var pathText = row.exportPath || row.exportDir || '';
      var seqVal = row.sequenceName
        ? '<span class="path" dir="auto">' + esc(row.sequenceName) + '</span>'
        : '<span class="meta__none">لم يُجهَّز بعد</span>';
      var pathVal = pathText
        ? '<span class="path" dir="ltr">' + esc(pathText) + '</span>' +
          '<button class="btn btn--link" type="button" data-act="copy" data-path="' + esc(pathText) + '" data-focus="copy:' + esc(row.key) + '">نسخ</button>'
        : '<span class="meta__none">' + (row.exported ? 'غير متاح' : 'يُحدَّد عند التصدير') + '</span>';

      return '<li class="row' + (row.isActive ? ' is-active' : '') + '" data-row="' + esc(row.key) + '">' +
        thumb +
        '<div class="row__main">' +
          '<div class="row__head">' +
            '<h4 class="row__title">' + esc(titleText) + '</h4>' +
            '<span class="status status--' + tone + '">' + esc(STATUS_TEXT[tone]) + '</span>' +
          '</div>' +
          (sub ? '<p class="row__sub">' + esc(sub) + '</p>' : '') +
          (row.reciter ? '<p class="row__reciter">القارئ: ' + esc(row.reciter) + '</p>' : '') +
          '<dl class="meta">' +
            '<div class="meta__row"><dt>السيكوينس</dt><dd>' + seqVal + '</dd></div>' +
            '<div class="meta__row"><dt>مسار التصدير</dt><dd>' + pathVal + '</dd></div>' +
          '</dl>' +
          stripHtml(row) +
          (row.error ? '<p class="row__error">' + esc(row.error) + '</p>' : '') +
          '<div class="actions">' + rowActions(row).map(function (a) { return actionBtn(a, row); }).join('') + '</div>' +
        '</div>' +
      '</li>';
    }

    function groupsHtml(rows) {
      var groups = [];
      var index = {};
      rows.forEach(function (r) {
        var k = r.subjectKey || 'other';
        if (!index[k]) {
          index[k] = { key: k, label: r.subjectLabel || 'دروس', rows: [] };
          groups.push(index[k]);
        }
        index[k].rows.push(r);
      });
      return groups.map(function (g, gi) {
        return '<section class="group" aria-labelledby="fajr-group-' + gi + '">' +
          '<h3 class="group__title" id="fajr-group-' + gi + '"><span>' + esc(g.label) + '</span><span class="group__count">' + esc(countLabel(g.rows.length)) + '</span></h3>' +
          '<ul class="rows" role="list">' + g.rows.map(rowHtml).join('') + '</ul>' +
        '</section>';
      }).join('');
    }

    function skeletonHtml() {
      var one = '<li class="row row--sk" aria-hidden="true">' +
        '<div class="sk sk--thumb"></div>' +
        '<div class="row__main"><div class="sk sk--title"></div><div class="sk sk--line"></div><div class="sk sk--line sk--short"></div><div class="sk sk--strip"></div></div>' +
      '</li>';
      return '<p class="sr-only" role="status">جارٍ تحميل دروس اليوم…</p>' +
        '<ul class="rows" role="list">' + one + one + one + '</ul>';
    }

    function addHtml(s, open) {
      var d = state.addDraft || {
        subjectKey: (s.subjects && s.subjects[0]) ? s.subjects[0].key : '',
        lessonNo: '', title: '', bookTitle: ''
      };
      var subjects = (s.subjects || []).map(function (sub) {
        return '<option value="' + esc(sub.key) + '"' + (d.subjectKey === sub.key ? ' selected' : '') + '>' + esc(sub.label) + '</option>';
      }).join('');
      var busy = isBusy();
      var running = !!(state.pending && state.pending.kind === 'add');
      var err = state.addError === 'lessonNo';
      return '<details class="add"' + (open ? ' open' : '') + '>' +
        '<summary class="btn btn--quiet add__summary" data-disclosure="add">إضافة درس يدوي</summary>' +
        '<form class="add__form" id="fajr-add-form" novalidate>' +
          '<div class="form__grid">' +
            '<div class="field"><label class="field__label" for="fajr-add-subject">المادة</label>' +
              '<span class="select-wrap"><select class="control control--select" id="fajr-add-subject" name="subjectKey" data-draft="subjectKey"' + (busy ? ' disabled' : '') + '>' + subjects + '</select></span></div>' +
            '<div class="field"><label class="field__label" for="fajr-add-no">رقم الدرس</label>' +
              '<input class="control" id="fajr-add-no" name="lessonNo" type="number" inputmode="numeric" min="1" step="1" placeholder="12" value="' + esc(d.lessonNo) + '" data-draft="lessonNo"' + (err ? ' aria-invalid="true"' : '') + (busy ? ' disabled' : '') + '></div>' +
            '<div class="field"><label class="field__label" for="fajr-add-title">العنوان (اختياري)</label>' +
              '<input class="control" id="fajr-add-title" name="title" type="text" autocomplete="off" value="' + esc(d.title) + '" data-draft="title"' + (busy ? ' disabled' : '') + '></div>' +
            '<div class="field"><label class="field__label" for="fajr-add-book">اسم الكتاب (اختياري)</label>' +
              '<input class="control" id="fajr-add-book" name="bookTitle" type="text" autocomplete="off" value="' + esc(d.bookTitle) + '" data-draft="bookTitle"' + (busy ? ' disabled' : '') + '></div>' +
          '</div>' +
          '<p class="form__error" id="fajr-add-error" role="alert"' + (err ? '' : ' hidden') + '>' + (err ? 'اختر المادة وأدخل رقم درس صحيحًا (رقم موجب).' : '') + '</p>' +
          '<div class="form__foot">' +
            '<button class="btn btn--primary" type="submit" data-focus="add"' + (busy ? ' disabled' : '') + '>' + (running ? BUSY_TEXT.add : 'إضافة الدرس') + '</button>' +
            '<p class="hint">يُضاف الدرس إلى التاريخ المحدد أعلاه.</p>' +
          '</div>' +
        '</form>' +
      '</details>';
    }

    function bannerHtml(s) {
      if (!s || !s.source || s.source.status !== 'error') return '';
      var retrying = !!(state.pending && state.pending.kind === 'retry');
      return '<div class="banner" role="alert">' +
        '<p class="banner__text"><strong>تعذّر تحديث دروس اليوم.</strong>' + (s.source.message ? ' ' + esc(s.source.message) : '') + '</p>' +
        '<button class="btn btn--quiet" type="button" data-act="retry" data-focus="retry"' + (isBusy() ? ' disabled' : '') + '>' + (retrying ? BUSY_TEXT.refresh : 'إعادة المحاولة') + '</button>' +
      '</div>';
    }

    function sourceNoteHtml(s) {
      if (!s || !s.source) return '';
      if (s.source.status === 'cache' || s.source.status === 'snapshot') {
        return '<p class="note">' + esc(s.source.message || 'معروضة نسخة محفوظة من دروس اليوم.') + '</p>';
      }
      return '';
    }

    function toolbarHtml(s) {
      var busy = isBusy();
      var dateVal = s.date || todayIso();
      var rootTxt = s.exportRoot
        ? '<span class="path" dir="ltr">' + esc(s.exportRoot) + '</span>'
        : '<span class="field__none">لم يُحدَّد بعد</span>';
      var choosing = !!(state.pending && state.pending.kind === 'choose-root');
      var todayRunning = !!(state.pending && state.pending.kind === 'today');
      var resetting = !!(state.pending && state.pending.kind === 'reset-project');
      var tracks = [0, 1, 2, 3].map(function (i) {
        return '<option value="' + i + '"' + (s.contentTrack === i ? ' selected' : '') + '>V' + (i + 1) + '</option>';
      }).join('');
      return '' +
        '<div class="toolbar__group">' +
          '<div class="field">' +
            '<label class="field__label" for="fajr-date">تاريخ الدروس</label>' +
            '<input class="control control--date" id="fajr-date" type="date" value="' + esc(dateVal) + '" data-focus="date" dir="ltr"' + (busy ? ' disabled' : '') + '>' +
          '</div>' +
          '<button class="btn btn--quiet" type="button" data-act="today" data-focus="today"' + (busy ? ' disabled' : '') + '>' + (todayRunning ? BUSY_TEXT.today : 'اليوم') + '</button>' +
        '</div>' +
        '<div class="toolbar__group">' +
          '<div class="field field--grow">' +
            '<span class="field__label" id="fajr-folder-label">مجلد التصدير</span>' +
            '<p class="field__value' + (s.exportRoot ? ' field__value--set' : '') + '" aria-labelledby="fajr-folder-label">' + rootTxt + '</p>' +
            (s.exportRootError ? '<p class="field__error">' + esc(s.exportRootError) + '</p>' : '') +
          '</div>' +
          '<button class="btn btn--quiet" type="button" data-act="choose-root" data-focus="choose-root"' + (busy ? ' disabled' : '') + '>' + (choosing ? BUSY_TEXT['choose-root'] : 'اختيار المجلد') + '</button>' +
        '</div>' +
        '<details class="settings"' + (state.settingsOpen ? ' open' : '') + '>' +
          '<summary class="settings__summary" data-disclosure="settings">إعدادات السيكوينس</summary>' +
          '<div class="settings__body">' +
            '<label class="field__label" for="fajr-track">مسار المحتوى</label>' +
            '<span class="select-wrap"><select class="control control--select" id="fajr-track" data-focus="track"' + (busy ? ' disabled' : '') + '>' + tracks + '</select></span>' +
            '<p class="hint">المسار الذي تُوضع فيه لقطات الدرس داخل السيكوينس.</p>' +
            (s.presetPath ? '<p class="hint">قالب السيكوينس: <span class="path" dir="ltr">' + esc(s.presetPath) + '</span></p>' : '') +
            '<div class="settings__danger">' +
              '<button class="btn btn--danger" type="button" data-act="reset-project" data-focus="reset-project"' + (busy ? ' disabled' : '') + '>' + (resetting ? BUSY_TEXT['reset-project'] : 'تصفير المشروع') + '</button>' +
              '<p class="hint">يحذف السيكوينسات التي أنشأتها الأداة من مشروع Premiere ويعيد كل الدروس إلى «جديد». لا يحذف ملفات MP4 المصدّرة.</p>' +
            '</div>' +
          '</div>' +
        '</details>';
    }

    function mainHtml(s) {
      var loading = !s;
      var rows = s ? (s.rows || []) : [];
      var dateText = s ? formatDate(s.date) : '';
      var isErrorSource = !!(s && s.source && s.source.status === 'error');
      var head = '<div class="sheet__head">' +
        '<h2 class="sheet__title" id="fajr-worklist-title">دروس ' +
          (dateText ? '<time datetime="' + esc(s.date) + '">' + esc(dateText) + '</time>' : 'اليوم') +
        '</h2>' +
        (rows.length ? '<p class="sheet__meta">' + esc(countLabel(rows.length)) + '</p>' : '') +
        (s && s.activeSequence && s.activeSequence.name
          ? '<p class="sheet__active">السيكوينس المفتوح الآن: <span class="path" dir="auto">' + esc(s.activeSequence.name) + '</span></p>'
          : '') +
      '</div>';

      var body;
      if (loading) {
        body = '<div class="sheet__body">' + skeletonHtml() + '</div>';
      } else if (rows.length) {
        body = '<div class="sheet__body">' + groupsHtml(rows) + '</div>' + addHtml(s, state.addOpen === true);
      } else {
        var addOpen = state.addOpen === null ? true : state.addOpen;
        body = '<div class="sheet__body"><div class="state">' +
            '<h3 class="state__title">' + (isErrorSource ? 'لم تُحمَّل دروس هذا اليوم' : 'لا توجد دروس في هذا اليوم') + '</h3>' +
            '<p class="state__text">' + (isErrorSource
              ? 'أعد المحاولة بعد قليل، أو أضف الدرس يدويًا إن كان موجودًا في الجدول.'
              : 'جرّب تاريخًا آخر، أو أضف الدرس يدويًا إن لم يكن مدرجًا في الجدول.') + '</p>' +
          '</div></div>' + addHtml(s, addOpen);
      }

      return bannerHtml(s) + sourceNoteHtml(s) +
        '<section class="sheet" aria-labelledby="fajr-worklist-title">' + head + body + '</section>';
    }

    function restoreFocus() {
      if (!state.focusId) return;
      var id = String(state.focusId);
      var el = null;
      try { el = root.querySelector('[data-focus="' + attrEsc(id) + '"]'); } catch (e) { el = null; }
      if (el && el.disabled) return;
      if (!el) {
        var idx = id.indexOf(':');
        var key = idx >= 0 ? id.slice(idx + 1) : '';
        if (key && key !== 'none') {
          try { el = root.querySelector('[data-row="' + attrEsc(key) + '"] .actions button:not([disabled])'); } catch (e2) { el = null; }
        }
        if (!el) { state.focusId = ''; return; }
      }
      if (el.disabled) { state.focusId = ''; return; }
      try { el.focus({ preventScroll: true }); } catch (e3) { try { el.focus(); } catch (e4) { /* ignore */ } }
      state.focusId = '';
    }

    function render() {
      toolbarEl.innerHTML = toolbarHtml(currentOrEmpty());
      mainEl.innerHTML = mainHtml(state.snapshot);
      if (noticeEl) noticeEl.textContent = state.notice || '';
      restoreFocus();
    }

    function apply(snap) {
      if (!snap) { render(); return; }
      var prev = state.snapshot;
      state.snapshot = snap;
      if (prev && prev.date && snap.date && prev.date !== snap.date) {
        state.addDraft = null;
        state.addError = '';
        state.addOpen = null;
      }
      render();
    }

    function finish(kind, ok, err) {
      state.pending = null;
      var snap = state.snapshot;
      try {
        if (controller && typeof controller.getSnapshot === 'function') snap = controller.getSnapshot() || snap;
      } catch (e) { /* keep last snapshot */ }
      if (!ok) {
        setNotice((err && err.message) || 'تعذّر تنفيذ الإجراء. حاول مرة أخرى.');
      } else if (kind === 'choose-root') {
        setNotice('تم تحديد مجلد التصدير.');
      } else if (kind === 'retry') {
        setNotice('تم تحديث دروس اليوم.');
      } else if (kind === 'open-folder') {
        setNotice('طُلب فتح مجلد التصدير.');
      } else if (kind === 'add') {
        state.addError = '';
        state.addDraft = null;
        state.addOpen = false;
      } else if (kind === 'reset-project') {
        var lr = snap && snap.lastReset;
        var del = lr && lr.deletedSequences ? lr.deletedSequences.length : 0;
        var skipped = lr && lr.skippedSequences ? lr.skippedSequences.length : 0;
        setNotice('تم تصفير المشروع: حُذف ' + del + ' سيكوينس' + (skipped ? '، وتعذّر حذف ' + skipped : '') + '.');
      }
      apply(snap);
    }

    function run(kind, key, fn) {
      if (isBusy()) return;
      setNotice('');
      state.pending = { kind: kind, key: key == null ? null : key };
      render();
      var p;
      try { p = fn(); } catch (err) { finish(kind, false, err); return; }
      Promise.resolve(p).then(function () { finish(kind, true); }, function (err) { finish(kind, false, err); });
    }

    function draftSet(name, value) {
      if (!state.addDraft) {
        var s = currentOrEmpty();
        state.addDraft = { subjectKey: (s.subjects && s.subjects[0]) ? s.subjects[0].key : '', lessonNo: '', title: '', bookTitle: '' };
      }
      state.addDraft[name] = value;
    }

    function legacyCopy(text) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch (e) { return false; }
    }

    function copyPath(text) {
      if (!text) return;
      var done = function () { setNotice('تم نسخ مسار التصدير.'); };
      var fail = function () {
        if (legacyCopy(text)) done();
        else setNotice('تعذّر النسخ من هذه النافذة.');
      };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done, fail);
          return;
        }
      } catch (e) { /* fall through to legacy copy */ }
      fail();
    }

    /* -------------------------------------------------------------- events */

    root.addEventListener('click', function (ev) {
      var t = ev.target;
      var sum = t && t.closest ? t.closest('summary[data-disclosure]') : null;
      if (sum) {
        var det = sum.parentElement;
        var willOpen = !(det && det.open);
        if (sum.getAttribute('data-disclosure') === 'settings') state.settingsOpen = willOpen;
        else state.addOpen = willOpen;
        return;
      }
      var btn = t && t.closest ? t.closest('[data-act]') : null;
      if (!btn || btn.disabled) return;
      var act = btn.getAttribute('data-act');
      var key = btn.getAttribute('data-key') || null;
      var focusId = btn.getAttribute('data-focus') || '';
      if (act === 'copy') { ev.preventDefault(); copyPath(btn.getAttribute('data-path') || ''); return; }
      state.focusId = focusId;
      if (act === 'today') run('today', null, function () { return controller.setDate(todayIso()); });
      else if (act === 'choose-root') run('choose-root', null, function () { return controller.chooseExportRoot(); });
      else if (act === 'retry') run('retry', null, function () { return controller.refresh(); });
      else if (act === 'prepare' && key) run('prepare', key, function () { return controller.prepareLesson(key); });
      else if (act === 'arrange' && key) run('arrange', key, function () { return controller.arrangeLesson(key); });
      else if (act === 'export' && key) run('export', key, function () { return controller.exportLesson(key); });
      else if (act === 'remove' && key) run('remove', key, function () { return controller.removeManualLesson(key); });
      else if (act === 'reset-project') {
        if (typeof controller.resetProject !== 'function') { setNotice('إجراء التصفير غير متاح في هذه النسخة.'); return; }
        var ok = !window.confirm || window.confirm('تصفير المشروع؟ سيتم حذف السيكوينسات التي أنشأتها الأداة من مشروع Premiere وإعادة كل الدروس إلى «جديد». ملفات MP4 المصدّرة لن تُحذف.');
        if (!ok) return;
        run('reset-project', null, function () { return controller.resetProject(); });
      }
      else if (act === 'open-folder' && key && typeof controller.openExportFolder === 'function') {
        run('open-folder', key, function () { return controller.openExportFolder(); });
      }
    });

    root.addEventListener('change', function (ev) {
      var t = ev.target;
      if (!t || !t.id) {
        if (t && t.getAttribute && t.getAttribute('data-draft')) draftSet(t.getAttribute('data-draft'), t.value);
        return;
      }
      if (t.id === 'fajr-date') {
        var v = t.value;
        if (!parseIso(v) || isBusy() || (state.snapshot && v === state.snapshot.date)) return;
        state.focusId = 'date';
        run('set-date', null, function () { return controller.setDate(v); });
      } else if (t.id === 'fajr-track') {
        var idx = parseInt(t.value, 10);
        if (isNaN(idx) || isBusy()) return;
        state.focusId = 'track';
        if (state.snapshot) state.snapshot.contentTrack = idx;
        var p;
        try { p = controller.setContentTrack(idx); } catch (err) { finish('track', false, err); return; }
        Promise.resolve(p).then(function () { finish('track', true); }, function (err) { finish('track', false, err); });
      } else if (t.getAttribute('data-draft')) {
        draftSet(t.getAttribute('data-draft'), t.value);
      }
    });

    root.addEventListener('input', function (ev) {
      var t = ev.target;
      if (!t || !t.getAttribute || !t.getAttribute('data-draft')) return;
      draftSet(t.getAttribute('data-draft'), t.value);
      if (state.addError && t.id === 'fajr-add-no') {
        state.addError = '';
        var errEl = root.querySelector('#fajr-add-error');
        if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
        t.removeAttribute('aria-invalid');
      }
    });

    root.addEventListener('submit', function (ev) {
      var form = ev.target;
      if (!form || form.id !== 'fajr-add-form') return;
      ev.preventDefault();
      if (isBusy()) return;
      var s = currentOrEmpty();
      var d = state.addDraft || {};
      var subjectKey = d.subjectKey || ((s.subjects && s.subjects[0]) ? s.subjects[0].key : '');
      var rawNo = String(d.lessonNo == null ? '' : d.lessonNo).trim();
      var no = Number(rawNo);
      if (!subjectKey || !/^\d+$/.test(rawNo) || !(no >= 1)) {
        state.addError = 'lessonNo';
        render();
        var noEl = root.querySelector('#fajr-add-no');
        if (noEl) noEl.focus();
        return;
      }
      state.focusId = 'add';
      var payload = {
        subjectKey: subjectKey,
        lessonNo: no,
        title: String(d.title == null ? '' : d.title).trim(),
        bookTitle: String(d.bookTitle == null ? '' : d.bookTitle).trim()
      };
      run('add', null, function () { return controller.addManualLesson(payload); });
    });

    /* ------------------------------------------------------------ start up */

    if (controller && typeof controller.onChange === 'function') {
      controller.onChange(function (snap) { if (snap) apply(snap); });
    }

    render();

    var initResult;
    try {
      initResult = (typeof controller.init === 'function') ? controller.init() : controller.getSnapshot();
    } catch (err) {
      initResult = Promise.reject(err);
    }
    Promise.resolve(initResult).then(function (snap) {
      apply(snap || (controller.getSnapshot ? controller.getSnapshot() : null));
    }, function (err) {
      var base = null;
      try { base = (typeof controller.getSnapshot === 'function') ? controller.getSnapshot() : null; } catch (e) { base = null; }
      apply({
        date: (base && base.date) || todayIso(),
        source: { status: 'error', message: (err && err.message) || (base && base.source && base.source.message) || 'تعذّر تحميل بيانات الدروس.' },
        exportRoot: (base && base.exportRoot) || '',
        presetPath: (base && base.presetPath) || '',
        activeSequence: (base && base.activeSequence) || null,
        contentTrack: (base && base.contentTrack) || 0,
        busy: false,
        rows: [],
        subjects: (base && base.subjects) || [],
        exportRootError: ''
      });
    });

    return api;
  }

  Fajr.ui = { mount: mount };

  function autoMount() {
    var el = document.querySelector('[data-fajr-app]');
    if (el && !el.__fajrMounted) mount(el, {});
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', autoMount);
  else autoMount();
})();
