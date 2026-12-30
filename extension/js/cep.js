/* مونتاج دروس الفجر — طبقة الاتصال مع CEP / Node / Premiere (سكربت كلاسيكي).
   Fajr Montage — CEP bridge (classic script, no ES modules).

   Exposes window.Fajr.cep:
     nodeRequire(id) · fs() · path() · os() · sha1(text) · paths
     readJson / writeJson / mkdirp / exists / isDir / copy / copyFile / move / replaceFile / unlink
     openFolder / chooseFolder / fetchJson
     evalHost / loadHostScript / callHost
     asciiTempDir / toFileUrl / randomHex / configure (اختبارات)

   Host bridge: writes a UTF-8 JSON request {action, payload, responsePath} to an ASCII temp
   path and calls evalScript('FajrHost.handle("<requestPath>")'). The JSX host writes the JSON
   response to responsePath; callHost resolves with the parsed response ({ok:true, data:...})
   and throws an Error carrying .code / .details when ok is false. */
(function (global) {
  'use strict';

  var Fajr = global.Fajr = global.Fajr || {};

  var HOST_JSX_REL = ['host', 'fajr_host.jsx'];
  var DEFAULT_TIMEOUT_MS = 12000;
  var DEFAULT_HOST_TIMEOUT_MS = 30000;

  /* ---------------------------------------------------------------- */
  /* Injection (tests)                                                */
  /* ---------------------------------------------------------------- */

  var injected = { nodeRequire: null, cep: null, rootOverride: '' };
  var modCache = {};
  var hostLoaded = false;
  var pathsReady = false;

  /* ---------------------------------------------------------------- */
  /* Node modules                                                      */
  /* ---------------------------------------------------------------- */

  function resolveRequire() {
    if (typeof injected.nodeRequire === 'function') return injected.nodeRequire;
    try {
      if (global.cep_node && typeof global.cep_node.require === 'function') {
        return function (id) { return global.cep_node.require(id); };
      }
    } catch (e) { /* ignore */ }
    try {
      if (typeof global.require === 'function') return global.require;
    } catch (e) { /* ignore */ }
    if (typeof require === 'function') return require;
    throw new Error(
      'Node.js غير متاح داخل Premiere Pro (window.cep_node.require مفقود). ' +
      'تأكد من تفعيل Node في الإضافة ثم أعد فتح Premiere Pro.'
    );
  }

  function nodeRequire(id) {
    var req = resolveRequire();
    if (Object.prototype.hasOwnProperty.call(modCache, id)) return modCache[id];
    var mod;
    try {
      mod = req(id);
    } catch (err) {
      throw new Error('تعذّر تحميل وحدة Node «' + id + '»: ' + (err && err.message ? err.message : err));
    }
    modCache[id] = mod;
    return mod;
  }

  function clearModules() {
    modCache = {};
    pathsReady = false;
  }

  function proc() {
    try { return nodeRequire('process'); } catch (e) { /* ignore */ }
    return global.process || null;
  }

  /* ---------------------------------------------------------------- */
  /* Paths                                                             */
  /* ---------------------------------------------------------------- */

  var paths = {};

  function joinPath() {
    var p = nodeRequire('path');
    return p.join.apply(p, arguments);
  }

  function fileExistsSafe(p) {
    try { return nodeRequire('fs').existsSync(p); } catch (e) { return false; }
  }

  function urlToWinPath(url) {
    var raw = String(url || '').replace(/^file:\/\/\/?/i, '');
    var decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch (e) { /* keep raw */ }
    return decoded.replace(/\\/g, '/');
  }

  function detectExtensionRoot(pathMod) {
    if (injected.rootOverride) return injected.rootOverride;
    var url = '';
    try {
      if (typeof document !== 'undefined' && document.currentScript && document.currentScript.src) {
        url = document.currentScript.src; // .../extension/js/cep.js
      } else if (typeof location !== 'undefined' && typeof location.href === 'string' && /^file:/i.test(location.href)) {
        url = location.href; // .../extension/index.html
      }
    } catch (e) { /* ignore */ }
    if (url && /^file:/i.test(url)) {
      var file = urlToWinPath(url);
      var dir = file.slice(0, file.lastIndexOf('/'));
      if (/\/js$/i.test(dir)) dir = dir.slice(0, dir.lastIndexOf('/'));
      if (dir) return pathMod.normalize(dir).replace(/[\\/]+$/, '');
    }
    try {
      if (typeof __dirname === 'string' && __dirname) return pathMod.resolve(__dirname, '..');
    } catch (e) { /* ignore */ }
    var pr = proc();
    var cwd = '.';
    try { cwd = pr && typeof pr.cwd === 'function' ? pr.cwd() : '.'; } catch (e) { /* ignore */ }
    return pathMod.join(cwd, 'extension');
  }

  function computePaths() {
    var p = nodeRequire('path');
    var os = nodeRequire('os');
    var pr = proc();
    var env = (pr && pr.env) || {};
    var root = detectExtensionRoot(p);
    var home = '';
    try { home = os.homedir(); } catch (e) { /* ignore */ }
    if (!home) home = env.USERPROFILE || env.HOME || '';
    var localAppData = env.LOCALAPPDATA || (home ? p.join(home, 'AppData', 'Local') : os.tmpdir());
    var appData = p.join(localAppData, 'FajrMontage');
    var userDocs = env.USERPROFILE ? p.join(env.USERPROFILE, 'Documents') : p.join(home, 'Documents');
    var installedLibrary = p.join(userDocs, 'Fajr Montage', 'Library');
    var devLibrary = p.resolve(root, '..', 'library');
    var libraryDir = fileExistsSafe(p.join(installedLibrary, 'library.json')) ? installedLibrary : devLibrary;
    return {
      extensionRoot: root,
      appData: appData,
      cache: p.join(appData, 'cache'),
      state: p.join(appData, 'state'),
      temp: p.join(appData, 'temp'),
      libraryDir: libraryDir,
      installedLibraryDir: installedLibrary,
      devLibraryDir: devLibrary,
      hostScriptPath: p.join(root, HOST_JSX_REL[0], HOST_JSX_REL[1]),
      snapshot: p.join(root, 'data', 'hub-data.snapshot.json')
    };
  }

  function initPaths() {
    var computed = computePaths();
    Object.keys(computed).forEach(function (k) { paths[k] = computed[k]; });
    pathsReady = true;
  }

  /* ---------------------------------------------------------------- */
  /* Small helpers                                                     */
  /* ---------------------------------------------------------------- */

  function sha1(text) {
    var crypto = nodeRequire('crypto');
    return crypto.createHash('sha1').update(String(text == null ? '' : text), 'utf8').digest('hex');
  }

  function randomHex(bytes) {
    var crypto = nodeRequire('crypto');
    return crypto.randomBytes(bytes || 8).toString('hex');
  }

  function isAscii(text) {
    return typeof text === 'string' && /^[\x20-\x7E]+$/.test(text);
  }

  function mkdirp(dir) {
    var fs = nodeRequire('fs');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function exists(p) {
    if (!p) return false;
    try { return nodeRequire('fs').existsSync(p); } catch (e) { return false; }
  }

  function isDir(p) {
    if (!p) return false;
    try { return nodeRequire('fs').statSync(p).isDirectory(); } catch (e) { return false; }
  }

  function unlink(p) {
    try { nodeRequire('fs').unlinkSync(p); return true; } catch (e) { return false; }
  }

  function readText(file) {
    return nodeRequire('fs').readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  }

  function writeText(file, text) {
    var p = nodeRequire('path');
    mkdirp(p.dirname(file));
    nodeRequire('fs').writeFileSync(file, String(text), 'utf8');
    return file;
  }

  function readJson(file, fallback) {
    try {
      if (!file || !exists(file)) return fallback;
      var text = readText(file);
      if (!text.trim()) return fallback;
      return JSON.parse(text);
    } catch (e) {
      return fallback;
    }
  }

  // Atomic-ish UTF-8 JSON write: temp file in the same folder, then rename over the target.
  function writeJson(file, value) {
    var p = nodeRequire('path');
    var fs = nodeRequire('fs');
    var dir = p.dirname(file);
    mkdirp(dir);
    var text = JSON.stringify(value, null, 2);
    var tmp = file + '.' + (randomHex(4)) + '.tmp';
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      try {
        fs.copyFileSync(tmp, file);
        unlink(tmp);
      } catch (e2) {
        unlink(tmp);
        throw new Error('تعذّر حفظ الملف «' + p.basename(file) + '»: ' + (e2 && e2.message ? e2.message : e2));
      }
    }
    return file;
  }

  function copy(src, dest) {
    var p = nodeRequire('path');
    var fs = nodeRequire('fs');
    mkdirp(p.dirname(dest));
    fs.copyFileSync(src, dest);
    return dest;
  }

  function moveRaw(fs, src, dest) {
    try {
      fs.renameSync(src, dest);
    } catch (e) {
      // Cross-device rename (EXDEV) or a locked target: fall back to copy + delete.
      fs.copyFileSync(src, dest);
      try { fs.unlinkSync(src); } catch (e2) { /* leave the temp copy behind */ }
    }
  }

  function move(src, dest, overwrite) {
    if (exists(dest)) {
      if (!overwrite) throw new Error('الملف موجود مسبقًا: ' + dest);
      return replaceFile(src, dest);
    }
    var p = nodeRequire('path');
    var fs = nodeRequire('fs');
    mkdirp(p.dirname(dest));
    moveRaw(fs, src, dest);
    return dest;
  }

  // Replaces dest with src. An existing dest is moved aside first and restored if the swap fails,
  // so the previous export survives until the new file is actually in place.
  function replaceFile(src, dest) {
    var p = nodeRequire('path');
    var fs = nodeRequire('fs');
    mkdirp(p.dirname(dest));
    var backup = null;
    if (exists(dest)) {
      backup = dest + '.bak-' + Date.now().toString(36) + '-' + randomHex(2);
      moveRaw(fs, dest, backup);
    }
    try {
      moveRaw(fs, src, dest);
    } catch (err) {
      if (backup) {
        try { moveRaw(fs, backup, dest); } catch (e) { /* best effort restore */ }
      }
      throw new Error('تعذّر نقل الملف إلى «' + dest + '»: ' + (err && err.message ? err.message : err));
    }
    if (backup) unlink(backup);
    return dest;
  }

  function toFileUrl(p) {
    var s = String(p || '').replace(/\\/g, '/');
    var encoded = encodeURI(s).replace(/#/g, '%23').replace(/\?/g, '%3F');
    return /^[A-Za-z]:\//.test(s) ? 'file:///' + encoded : 'file://' + encoded;
  }

  // Directory used for files whose names are passed to / read by ExtendScript (ASCII only).
  function asciiTempDir() {
    var p = nodeRequire('path');
    var dir = paths.temp;
    if (dir && isAscii(dir)) return mkdirp(dir);
    var os = nodeRequire('os');
    var fallback = p.join(os.tmpdir(), 'FajrMontage');
    if (!isAscii(fallback)) fallback = 'C:\\Temp\\FajrMontage';
    return mkdirp(fallback);
  }

  /* ---------------------------------------------------------------- */
  /* Folder dialog / explorer                                          */
  /* ---------------------------------------------------------------- */

  function psQuote(s) {
    return String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').replace(/'/g, "''");
  }

  // Native Windows folder picker (WinForms FolderBrowserDialog, PowerShell -STA). Resolves with
  // the chosen absolute path, or null when the user cancels. Never modifies anything.
  function chooseFolder(options) {
    options = options || {};
    return new Promise(function (resolve, reject) {
      var cp, BufferCtor;
      try {
        cp = nodeRequire('child_process');
        BufferCtor = global.Buffer || nodeRequire('buffer').Buffer;
      } catch (err) {
        reject(err);
        return;
      }
      var initial = typeof options.initialDir === 'string' ? options.initialDir.trim() : '';
      if (initial && !isDir(initial)) initial = '';
      var title = options.title || 'اختر مجلد تصدير الفيديوهات';
      var lines = [
        "$ErrorActionPreference = 'Stop'",
        '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        '$owner = New-Object System.Windows.Forms.Form',
        "$owner.Text = 'مونتاج دروس الفجر'",
        '$owner.TopMost = $true',
        '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
        '$owner.Location = New-Object System.Drawing.Point(-32000, -32000)',
        '$owner.Size = New-Object System.Drawing.Size(1, 1)',
        '$owner.ShowInTaskbar = $false',
        '$owner.Show()',
        '$owner.Hide()',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        "$dlg.Description = '" + psQuote(title) + "'",
        '$dlg.ShowNewFolderButton = $true',
        "$dlg.RootFolder = [System.Environment+SpecialFolder]::MyComputer",
        initial ? "$dlg.SelectedPath = '" + psQuote(initial) + "'" : '',
        'try {',
        '  $result = $dlg.ShowDialog($owner)',
        '  if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { [Console]::Out.Write($dlg.SelectedPath) }',
        '} finally { $owner.Close(); $owner.Dispose(); $dlg.Dispose() }'
      ];
      var script = lines.filter(function (l) { return l !== ''; }).join('\r\n');
      var encoded = BufferCtor.from(script, 'utf16le').toString('base64');
      var args = ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
      try {
        cp.execFile('powershell.exe', args, { windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8' }, function (err, stdout, stderr) {
          if (err) {
            var detail = String(stderr || '').trim() || err.message || String(err);
            reject(new Error('تعذّر فتح نافذة اختيار المجلد: ' + detail));
            return;
          }
          var chosen = String(stdout || '').replace(/^\uFEFF/, '').replace(/[\r\n]+$/g, '').trim();
          resolve(chosen || null);
        });
      } catch (err) {
        reject(new Error('تعذّر فتح نافذة اختيار المجلد: ' + (err && err.message ? err.message : err)));
      }
    });
  }

  // Opens a folder in the system file manager (Explorer). Returns false when the folder is missing.
  function openFolder(dir) {
    dir = String(dir == null ? '' : dir).trim();
    if (!dir) throw new Error('لم يتم تحديد مجلد لفتحه.');
    var p = nodeRequire('path');
    var target = p.normalize(dir);
    if (!isDir(target)) return false;
    var cp = nodeRequire('child_process');
    var pr = proc();
    var platform = (pr && pr.platform) || 'win32';
    var cmd = 'explorer.exe';
    if (platform === 'darwin') cmd = 'open';
    else if (platform !== 'win32') cmd = 'xdg-open';
    var child = cp.spawn(cmd, [target], { detached: true, stdio: 'ignore' });
    child.on('error', function () { /* nothing sensible to do */ });
    if (typeof child.unref === 'function') child.unref();
    return true;
  }

  /* ---------------------------------------------------------------- */
  /* HTTPS JSON (redirects + timeout)                                  */
  /* ---------------------------------------------------------------- */

  function fetchJson(url, timeoutMs, options) {
    options = options || {};
    var limit = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    var deadline = Date.now() + limit;
    var MAX_REDIRECTS = 5;
    var MAX_BYTES = 48 * 1024 * 1024;

    return new Promise(function (resolve, reject) {
      var urlMod;
      try { urlMod = nodeRequire('url'); } catch (e) { reject(e); return; }

      function go(target, redirectsLeft) {
        var lib;
        try { lib = /^http:\/\//i.test(target) ? nodeRequire('http') : nodeRequire('https'); } catch (e) { reject(e); return; }
        var remaining = Math.max(1, deadline - Date.now());
        var settled = false;
        var req = null;
        function fail(err) {
          if (settled) return;
          settled = true;
          if (req) { try { req.destroy(); } catch (e) { /* ignore */ } }
          reject(err);
        }
        try {
          req = lib.get(target, {
            headers: Object.assign({
              'Accept': 'application/json',
              'User-Agent': 'FajrMontage/1.0',
              'Cache-Control': 'no-cache'
            }, options.headers || {})
          }, function (res) {
            var status = res.statusCode || 0;
            if (status >= 300 && status < 400 && res.headers && res.headers.location) {
              res.resume();
              if (redirectsLeft <= 0) { fail(new Error('تعذّرت متابعة إعادة التوجيه من الخادم.')); return; }
              var next;
              try {
                var URLctor = urlMod.URL || global.URL;
                next = new URLctor(res.headers.location, target).href;
              } catch (e) { fail(new Error('عنوان إعادة توجيه غير صالح.')); return; }
              settled = true;
              go(next, redirectsLeft - 1);
              return;
            }
            if (status < 200 || status >= 300) {
              res.resume();
              fail(new Error('استجابة غير متوقعة من الخادم (HTTP ' + status + ').'));
              return;
            }
            var chunks = [];
            var size = 0;
            res.on('data', function (chunk) {
              size += chunk.length;
              if (size > MAX_BYTES) { fail(new Error('حجم البيانات القادمة من الخادم أكبر من المتوقع.')); return; }
              chunks.push(chunk);
            });
            res.on('end', function () {
              if (settled) return;
              settled = true;
              try {
                var text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
                resolve(JSON.parse(text));
              } catch (e) {
                reject(new Error('تعذّر قراءة بيانات الخادم: ' + (e && e.message ? e.message : e)));
              }
            });
            res.on('error', function (e) { fail(new Error('انقطع الاتصال بالخادم: ' + (e && e.message ? e.message : e))); });
          });
        } catch (e) {
          reject(new Error('تعذّر الاتصال بالخادم: ' + (e && e.message ? e.message : e)));
          return;
        }
        req.on('error', function (e) { fail(new Error('تعذّر الاتصال بالخادم: ' + (e && e.message ? e.message : e))); });
        req.setTimeout(remaining, function () { fail(new Error('انتهت مهلة الاتصال بالخادم.')); });
      }

      go(String(url), MAX_REDIRECTS);
    });
  }

  /* ---------------------------------------------------------------- */
  /* Premiere host bridge (ExtendScript via temp JSON files)           */
  /* ---------------------------------------------------------------- */

  function getCepObject() {
    if (injected.cep) return injected.cep;
    try {
      if (global.__adobe_cep__ && typeof global.__adobe_cep__.evalScript === 'function') return global.__adobe_cep__;
      if (global.cep && typeof global.cep.evalScript === 'function') return global.cep;
    } catch (e) { /* ignore */ }
    return null;
  }

  function looksLikeScriptError(result) {
    if (typeof result !== 'string') return false;
    var t = result.trim();
    if (!t) return false;
    if (/^EvalScript error/i.test(t)) return true;
    return /^(Error|ReferenceError|TypeError|SyntaxError|RangeError|URIError)\b/.test(t);
  }

  function evalHost(code, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var c = getCepObject();
      if (!c) {
        reject(new Error('طبقة CEP غير متاحة (__adobe_cep__ مفقود). افتح اللوحة من داخل Premiere Pro.'));
        return;
      }
      var done = false;
      var timer = null;
      function finish(fn, value) {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        fn(value);
      }
      if (timeoutMs > 0) {
        timer = setTimeout(function () {
          finish(reject, new Error('انتهت مهلة انتظار رد Premiere Pro.'));
        }, timeoutMs);
      }
      try {
        c.evalScript(code, function (result) { finish(resolve, result); });
      } catch (err) {
        finish(reject, new Error('تعذّر تنفيذ الأمر داخل Premiere Pro: ' + (err && err.message ? err.message : err)));
      }
    });
  }

  function loadHostScript(force) {
    if (hostLoaded && !force) return Promise.resolve(true);
    var file = paths.hostScriptPath || joinPath(paths.extensionRoot || '.', HOST_JSX_REL[0], HOST_JSX_REL[1]);
    var source;
    try {
      source = readText(file);
    } catch (err) {
      return Promise.reject(new Error('ملف جسر Premiere (fajr_host.jsx) غير موجود: ' + file));
    }
    if (!source.trim()) return Promise.reject(new Error('ملف جسر Premiere (fajr_host.jsx) فارغ: ' + file));
    return evalHost(source, DEFAULT_HOST_TIMEOUT_MS).then(function (result) {
      if (looksLikeScriptError(result)) {
        throw new Error('تعذّر تحميل جسر Premiere (fajr_host.jsx): ' + String(result).trim());
      }
      hostLoaded = true;
      return true;
    });
  }

  function hostCallError(message, code, details, action) {
    var err = new Error(message || 'فشل الأمر في Premiere Pro.');
    err.code = code || 'HOST_ERROR';
    err.details = details;
    err.action = action;
    return err;
  }

  function escapeJsString(text) {
    return String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function callHost(action, payload, options) {
    options = options || {};
    var actionName = String(action || '');
    if (!actionName) return Promise.reject(hostCallError('لم يُحدَّد أمر المضيف.', 'BAD_ACTION', null, actionName));
    var timeoutMs = options.timeoutMs === undefined ? DEFAULT_HOST_TIMEOUT_MS : options.timeoutMs;
    var p = nodeRequire('path');

    var reqPath, resPath, dir, nonce;
    try {
      dir = asciiTempDir();
      nonce = randomHex(8);
      reqPath = p.join(dir, 'fm_req_' + nonce + '.json');
      resPath = p.join(dir, 'fm_res_' + nonce + '.json');
      unlink(resPath);
      unlink(reqPath);
      writeJson(reqPath, { action: actionName, payload: payload == null ? {} : payload, responsePath: resPath });
    } catch (err) {
      return Promise.reject(hostCallError(err && err.message ? err.message : String(err), 'BRIDGE_IO', null, actionName));
    }

    var code = 'FajrHost.handle("' + escapeJsString(reqPath) + '")';

    function cleanup() {
      unlink(reqPath);
      unlink(resPath);
    }

    function readResponse() {
      try {
        if (!exists(resPath)) return null;
        return readText(resPath);
      } catch (e) {
        return null;
      }
    }

    function handleResponse(text, evalResult) {
      var res;
      try {
        res = JSON.parse(text.replace(/^\uFEFF/, ''));
      } catch (e) {
        throw hostCallError('استجابة غير صالحة من Premiere Pro للأمر "' + actionName + '".', 'BAD_RESPONSE', String(text).slice(0, 400), actionName);
      }
      if (!res || typeof res !== 'object') {
        throw hostCallError('استجابة فارغة من Premiere Pro للأمر "' + actionName + '".', 'BAD_RESPONSE', evalResult, actionName);
      }
      if (res.ok !== true) {
        var info = res.error && typeof res.error === 'object' ? res.error : res;
        var message = typeof res.error === 'string' ? res.error : (info.message || res.message || ('فشل الأمر «' + actionName + '» في Premiere Pro.'));
        throw hostCallError(message, info.code || res.code || 'HOST_ERROR', info.details !== undefined ? info.details : res.details, actionName);
      }
      return res;
    }

    function attempt(loaded, canReload) {
      var evalTimeout = timeoutMs > 0 ? timeoutMs + 5000 : 0;
      return evalHost(code, evalTimeout).then(function (evalResult) {
        var text = readResponse();
        if (text === null) {
          // The host answered nothing: JSX may not be loaded yet (fresh Premiere start / reload).
          if (canReload) {
            return loadHostScript(true).then(function () { return attempt(true, false); });
          }
          var hint = looksLikeScriptError(evalResult) ? String(evalResult).trim() : '';
          throw hostCallError(
            'لم يستجب Premiere Pro للأمر «' + actionName + '»' + (hint ? ' (' + hint + ')' : '') + '.',
            'NO_RESPONSE', hint || evalResult || null, actionName
          );
        }
        return handleResponse(text, evalResult);
      }, function (err) {
        if (err && (err.code === 'NO_RESPONSE' || err.code === 'BAD_RESPONSE' || err.code === 'HOST_ERROR')) throw err;
        if (canReload) {
          // Timeout could be a genuine slow host; only retry when the script was never confirmed loaded.
          if (!loaded) return loadHostScript(true).then(function () { return attempt(true, false); });
        }
        if (err && err.code) throw err;
        throw hostCallError(err && err.message ? err.message : String(err), 'EVAL_FAILED', null, actionName);
      });
    }

    return attempt(hostLoaded, true).then(function (res) {
      cleanup();
      return res;
    }, function (err) {
      cleanup();
      throw err;
    });
  }

  /* ---------------------------------------------------------------- */
  /* Public API                                                        */
  /* ---------------------------------------------------------------- */

  var api = {
    paths: paths,
    nodeRequire: nodeRequire,
    fs: function () { return nodeRequire('fs'); },
    path: function () { return nodeRequire('path'); },
    os: function () { return nodeRequire('os'); },
    process: proc,
    sha1: sha1,
    randomHex: randomHex,
    isAscii: isAscii,
    mkdirp: mkdirp,
    exists: exists,
    isDir: isDir,
    unlink: unlink,
    readText: readText,
    writeText: writeText,
    readJson: readJson,
    writeJson: writeJson,
    copy: copy,
    copyFile: copy,
    move: move,
    replaceFile: replaceFile,
    toFileUrl: toFileUrl,
    asciiTempDir: asciiTempDir,
    chooseFolder: chooseFolder,
    openFolder: openFolder,
    fetchJson: fetchJson,
    evalHost: evalHost,
    loadHostScript: loadHostScript,
    callHost: callHost,

    // Test hook: inject a node require / CEP object / path overrides (never needed in Premiere).
    configure: function (opts) {
      opts = opts || {};
      if (Object.prototype.hasOwnProperty.call(opts, 'nodeRequire')) {
        injected.nodeRequire = typeof opts.nodeRequire === 'function' ? opts.nodeRequire : null;
        clearModules();
      }
      if (Object.prototype.hasOwnProperty.call(opts, 'cep')) injected.cep = opts.cep || null;
      if (Object.prototype.hasOwnProperty.call(opts, 'extensionRoot')) {
        injected.rootOverride = opts.extensionRoot ? nodeRequire('path').resolve(opts.extensionRoot) : '';
        clearModules();
      }
      hostLoaded = false;
      initPaths();
      if (opts.paths) api.applyPaths(opts.paths);
      return api;
    },
    applyPaths: function (overrides) {
      var p = nodeRequire('path');
      var ov = Object.assign({}, overrides || {});
      if (ov.appData) {
        if (!ov.cache) ov.cache = p.join(ov.appData, 'cache');
        if (!ov.state) ov.state = p.join(ov.appData, 'state');
        if (!ov.temp) ov.temp = p.join(ov.appData, 'temp');
      }
      Object.keys(ov).forEach(function (k) {
        if (ov[k] !== undefined && ov[k] !== null && ov[k] !== '') paths[k] = ov[k];
      });
      return paths;
    }
  };

  try {
    initPaths();
  } catch (e) {
    // Node not injected yet (e.g. loaded for tests before configure()); paths are filled on configure().
    pathsReady = false;
  }

  Fajr.cep = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
