/*
 * 慢听 ManTing · 洛雪音乐（LX Music）自定义源运行时（Web Worker 版）
 * 移植自 Android 端 assets/lx/harness.html：
 *   - 构造 globalThis.lx（EVENT_NAMES / request / on / send / env / version / currentScriptInfo / utils）
 *   - lx.request 走宿主 fetch（经 Worker 代理转发，绕开跨域限制）
 *   - utils.crypto 优先用 crypto-js（同步 API，与洛雪脚本期望一致），zlib 用 pako
 */
'use strict';

var PROXY = '';
var handlers = {};
var scriptInfo = {};
var INITED = null;

function setProxy(p) { PROXY = p || ''; }

function proxied(url) {
  if (!PROXY) return url;
  if (/^(blob|data|file):/i.test(url)) return url;
  if (url.indexOf(PROXY) === 0) return url;
  return PROXY + (PROXY.indexOf('?') >= 0 ? '&' : '?') + 'url=' + encodeURIComponent(url);
}

// ---- 依赖：crypto-js（md5/aes）与 pako（inflate）----
var CRYPTO = null, PAKO = null;
(function loadDeps() {
  var cryptoUrls = [
    'https://fastly.jsdelivr.net/npm/crypto-js@4.2.0/crypto-js.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/crypto-js/4.2.0/crypto-js.min.js'
  ];
  for (var i = 0; i < cryptoUrls.length && !CRYPTO; i++) {
    try { importScripts(cryptoUrls[i]); CRYPTO = self.CryptoJS || null; } catch (e) { CRYPTO = null; }
  }
  var pakoUrls = [
    'https://fastly.jsdelivr.net/npm/pako@2.1.0/dist/pako.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/pako/2.1.0/pako.min.js'
  ];
  for (var j = 0; j < pakoUrls.length && !PAKO; j++) {
    try { importScripts(pakoUrls[j]); PAKO = self.pako || null; } catch (e) { PAKO = null; }
  }
})();

function doRequest(url, payload) {
  var opt = {
    method: payload.method || 'GET',
    headers: payload.headers || {},
    redirect: 'follow'
  };
  if (payload.body !== undefined && payload.body !== null && opt.method !== 'GET') {
    opt.body = typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body);
    if (payload.contentType) {
      opt.headers = Object.assign({ 'Content-Type': payload.contentType }, opt.headers);
    }
  }
  var timer = null;
  var timeout = payload.timeout || 10000;
  return Promise.race([
    fetch(proxied(String(url)), opt).then(function (res) {
      return res.text().then(function (body) {
        var headers = {};
        res.headers.forEach(function (v, k) { headers[k] = v; });
        return { statusCode: res.status, headers: headers, body: body };
      });
    }),
    new Promise(function (_, reject) {
      timer = setTimeout(function () { reject(new Error('请求超时')); }, timeout);
    })
  ]).finally(function () { if (timer) clearTimeout(timer); });
}

var lx = {
  EVENT_NAMES: { request: 'request', inited: 'inited', updateAlert: 'updateAlert' },
  env: 'mobile',
  version: '2.0.0',
  currentScriptInfo: scriptInfo,
  on: function (name, fn) { if (typeof fn === 'function') handlers[name] = fn; },
  send: function (name, data) {
    if (name === 'inited') {
      INITED = data || {};
      self.postMessage({ type: 'inited', data: INITED });
    }
    // updateAlert 等事件忽略
  },
  request: function (url, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    options = options || {};
    var cb = typeof callback === 'function' ? callback : function () {};
    var payload = {
      method: options.method || 'GET',
      headers: options.headers || {},
      timeout: options.timeout || 10000
    };
    if (options.body !== undefined && options.body !== null) payload.body = options.body;
    if (options.form !== undefined && options.form !== null) {
      payload.body = options.form;
      payload.contentType = 'application/x-www-form-urlencoded';
    }
    doRequest(url, payload).then(function (res) {
      if (res.statusCode >= 200 && res.statusCode < 300) cb(null, res, res.body);
      else cb(new Error('HTTP ' + res.statusCode), res, res.body);
    }, function (err) {
      cb(new Error(String(err && err.message || err)), null, null);
    });
  },
  utils: {
    crypto: {
      md5: function (str) {
        if (!CRYPTO) throw new Error('crypto-js 未加载，md5 不可用');
        return CRYPTO.MD5(String(str)).toString();
      },
      randomBytes: function (size) {
        var n = Math.max(1, size | 0);
        if (CRYPTO) return CRYPTO.lib.WordArray.random(n).toString();
        var out = '';
        for (var i = 0; i < n * 2; i++) out += Math.floor(Math.random() * 16).toString(16);
        return out;
      },
      aesEncrypt: function (buffer, mode, key, iv, padding) {
        if (!CRYPTO) throw new Error('crypto-js 未加载，aesEncrypt 不可用');
        var k = CRYPTO.enc.Utf8.parse(key);
        var opt = { mode: mode === 'cbc' ? CRYPTO.mode.CBC : CRYPTO.mode.ECB };
        if (iv) opt.iv = CRYPTO.enc.Utf8.parse(iv);
        if (padding === 'nopadding') opt.padding = CRYPTO.pad.NoPadding;
        var data = typeof buffer === 'string' ? buffer : CRYPTO.lib.WordArray.create(buffer);
        return CRYPTO.AES.encrypt(data, k, opt).toString();
      },
      aesDecrypt: function (buffer, mode, key, iv, padding) {
        if (!CRYPTO) throw new Error('crypto-js 未加载，aesDecrypt 不可用');
        var k = CRYPTO.enc.Utf8.parse(key);
        var opt = { mode: mode === 'cbc' ? CRYPTO.mode.CBC : CRYPTO.mode.ECB };
        if (iv) opt.iv = CRYPTO.enc.Utf8.parse(iv);
        if (padding === 'nopadding') opt.padding = CRYPTO.pad.NoPadding;
        var src = CRYPTO.lib.CipherParams.create({ ciphertext: CRYPTO.enc.Base64.parse(buffer) });
        var out = CRYPTO.AES.decrypt(src, k, opt);
        return CRYPTO.enc.Base64.stringify(out);
      },
      rsaEncrypt: function () { throw new Error('Web 版暂不支持 rsaEncrypt'); }
    },
    buffer: {
      from: function (data, encoding) {
        var s = String(data);
        var bytes = [];
        var enc = String(encoding || '').toLowerCase();
        if (enc === 'hex') {
          for (var i = 0; i + 1 < s.length; i += 2) bytes.push(parseInt(s.substr(i, 2), 16));
        } else if (enc === 'base64') {
          var bin = atob(s);
          for (var j = 0; j < bin.length; j++) bytes.push(bin.charCodeAt(j));
        } else {
          for (var k = 0; k < s.length; k++) bytes.push(s.charCodeAt(k) & 255);
        }
        return {
          type: 'Buffer', data: bytes, length: bytes.length,
          toString: function (e) {
            var t = String(e || '').toLowerCase();
            if (t === 'hex') return bytes.map(function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
            if (t === 'base64') return btoa(String.fromCharCode.apply(null, bytes));
            return bytes.map(function (b) { return String.fromCharCode(b); }).join('');
          }
        };
      }
    },
    zlib: {
      inflate: function (buf) {
        if (!PAKO) throw new Error('pako 未加载，inflate 不可用');
        var out = PAKO.inflate(new Uint8Array(buf.data || buf));
        return { type: 'Buffer', data: Array.from(out), length: out.length, toString: function () { return new TextDecoder().decode(out); } };
      },
      deflate: function (buf) {
        if (!PAKO) throw new Error('pako 未加载，deflate 不可用');
        var out = PAKO.deflate(new Uint8Array(buf.data || buf));
        return { type: 'Buffer', data: Array.from(out), length: out.length, toString: function () { return ''; } };
      }
    }
  }
};

self.lx = lx;
globalThis.lx = lx;

self.onmessage = function (ev) {
  var msg = ev.data || {};
  if (msg.type === 'proxy') { setProxy(msg.proxy); return; }

  if (msg.type === 'load') {
    setProxy(msg.proxy || '');
    Object.keys(scriptInfo).forEach(function (k) { delete scriptInfo[k]; });
    Object.assign(scriptInfo, msg.info || {});
    handlers = {};
    INITED = null;
    try {
      (0, eval)(msg.script);
      self.postMessage({ type: 'loaded', ok: true, inited: INITED });
    } catch (e) {
      self.postMessage({ type: 'loaded', ok: false, error: String(e && (e.stack || e.message) || e) });
    }
    return;
  }

  if (msg.type === 'invoke') {
    var handler = handlers[lx.EVENT_NAMES.request];
    if (typeof handler !== 'function') {
      self.postMessage({ type: 'result', id: msg.id, ok: false, error: '脚本未注册 request 处理器' });
      return;
    }
    var info;
    try { info = typeof msg.info === 'string' ? JSON.parse(msg.info) : (msg.info || {}); }
    catch (e) { info = {}; }
    Promise.resolve()
      .then(function () { return handler({ source: msg.source, action: msg.action, info: info }); })
      .then(function (res) {
        var data;
        if (res === undefined || res === null) data = '';
        else if (typeof res === 'string') data = res;
        else if (typeof res === 'object' && typeof res.url === 'string') data = res.url;
        else data = JSON.stringify(res);
        self.postMessage({ type: 'result', id: msg.id, ok: true, data: data });
      }, function (err) {
        self.postMessage({ type: 'result', id: msg.id, ok: false, error: String(err && err.message || err) });
      });
  }
};