/*
 * 慢听 ManTing · 音源引擎
 * 三类音源：
 *   1) 内置公开接口（iTunes / Audius / ccMixter / Radio Browser）——免登录、合法可播
 *   2) JSON 模板音源：自定义搜索 / 播放 / 歌词接口
 *   3) 洛雪 JS 脚本音源：搜索由内置多平台适配完成，播放地址交给脚本的 musicUrl 动作
 */
(function () {
  'use strict';

  var MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';

  function proxy() { return (window.MT.Store.state.settings.proxy || '/api/proxy').trim(); }

  function px(url) {
    var p = proxy();
    if (!p) return url;
    // 同源相对路径（/api/proxy）直接拼；绝对地址同样拼
    return p + (p.indexOf('?') >= 0 ? '&' : '?') + 'url=' + encodeURIComponent(url);
  }

  function enc(s) { return encodeURIComponent(String(s)); }

  function clean(s) {
    return String(s == null ? '' : s)
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
      .replace(/<[^>]+>/g, '').trim();
  }

  var userCookie = '';

  function fetchText(url, opts) {
    opts = opts || {};
    var hdr = Object.assign({ 'User-Agent': MOBILE_UA }, opts.headers || {});
    if (userCookie) hdr['X-MT-Cookie'] = userCookie;
    var init = {
      method: opts.method || 'GET',
      headers: hdr,
      redirect: 'follow'
    };
    if (opts.body) init.body = opts.body;
    // 没有超时的请求在弱网下会一直挂着，首页就会永远停在「加载中」
    var ms = opts.timeout || 12000;
    var ctl = null, tid = null;
    if (typeof AbortController !== 'undefined') {
      ctl = new AbortController();
      init.signal = ctl.signal;
      tid = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, ms);
    }
    return fetch(px(url), init).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.text();
    }).then(function (t) {
      if (tid) clearTimeout(tid);
      return t;
    }, function (err) {
      if (tid) clearTimeout(tid);
      if (err && (err.name === 'AbortError' || /aborted/i.test(String(err)))) {
        throw new Error('请求超时');
      }
      throw err;
    });
  }

  // 酷我等接口返回单引号 JSON，先尝试标准解析，失败再做引号归一
  function looseJson(text) {
    var t = String(text == null ? '' : text).trim();
    if (!t) return null;
    try { return JSON.parse(t); } catch (e) { /* 继续宽松解析 */ }
    var s2 = t.replace(/\\'/g, '\u0001');
    s2 = s2.replace(/'/g, '"').replace(/\u0001/g, "'");
    try { return JSON.parse(s2); } catch (e2) { return null; }
  }

  function fetchJson(url, opts) {
    return fetchText(url, opts).then(function (t) {
      try { return JSON.parse(t); } catch (e) { throw new Error('返回内容不是 JSON'); }
    });
  }

  function joinNames(arr, key) {
    if (!arr || !arr.length) return '';
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var v = arr[i][key] || arr[i].name || '';
      if (v) out.push(v);
    }
    return out.join(' / ');
  }

  // =====================================================================
  // 一、内置公开接口
  // =====================================================================
  var BUILTIN = [
    {
      id: 'wyx', type: 'builtin', name: '网易云音乐', platform: 'wyx',
      desc: '搜索、榜单与歌词来自网易云，播放地址自动寻源'
    },
    {
      id: 'itunes', type: 'builtin', name: 'iTunes 试听', platform: 'itunes',
      desc: '苹果公开接口，30 秒试听片段（免费额度有限流）'
    },
    {
      id: 'audius', type: 'builtin', name: 'Audius', platform: 'audius',
      desc: '去中心化音乐平台，完整曲目，公开 API'
    },
    {
      id: 'ccmixter', type: 'builtin', name: 'ccMixter', platform: 'ccmixter',
      desc: 'CC 授权音乐库，完整曲目'
    },
    {
      id: 'radio', type: 'builtin', name: '网络电台', platform: 'radio',
      desc: 'Radio Browser 全球电台，直播流'
    }
  ];

  function searchItunes(kw) {
    var url = 'https://itunes.apple.com/search?term=' + enc(kw) + '&media=music&limit=25&country=cn';
    return fetchJson(url).then(function (o) {
      return (o.results || []).filter(function (r) { return r.previewUrl; }).map(function (r) {
        return {
          id: 'it_' + r.trackId, title: r.trackName, artist: r.artistName,
          album: r.collectionName || '', durationMs: (r.trackTimeMillis || 30000),
          cover: (r.artworkUrl100 || '').replace('100x100', '300x300'),
          url: r.previewUrl, kind: 'online', sourceId: 'itunes', sourceName: 'iTunes 试听',
          extras: { platform: 'itunes', songmid: String(r.trackId) }
        };
      });
    });
  }

  function searchAudius(kw) {
    return fetchJson('https://api.audius.co/v1/tracks/search?query=' + enc(kw) + '&limit=25').then(function (o) {
      var list = (o.data || []);
      return list.map(function (t) {
        return {
          id: 'au_' + t.id, title: t.title, artist: (t.user && t.user.name) || 'Audius',
          album: '', durationMs: (t.duration || 0) * 1000,
          cover: (t.artwork && (t.artwork['480x480'] || t.artwork['150x150'])) || '',
          url: 'https://api.audius.co/v1/tracks/' + t.id + '/stream?app_name=MANTING',
          kind: 'online', sourceId: 'audius', sourceName: 'Audius',
          extras: { platform: 'audius', songmid: t.id }
        };
      });
    });
  }

  function searchCcmixter(kw) {
    var url = 'https://ccmixter.org/api/query?f=json&search=' + enc(kw) + '&limit=25&dataview=links_by&lic=open';
    return fetchJson(url).then(function (arr) {
      return (arr || []).map(function (t) {
        return {
          id: 'cc_' + (t.upload_id || t.id), title: t.upload_name || t.name || '未命名',
          artist: t.user_real_name || t.user_name || 'ccMixter',
          album: '', durationMs: 0, cover: t.upload_image || '',
          url: t.files && t.files[0] ? (t.files[0].download_url || t.files[0].file_url) : '',
          kind: 'online', sourceId: 'ccmixter', sourceName: 'ccMixter',
          extras: { platform: 'ccmixter', songmid: String(t.upload_id || t.id) }
        };
      }).filter(function (t) { return t.url; });
    });
  }

  function searchRadio(kw) {
    return fetchJson('https://de1.api.radio-browser.info/json/stations/search?name=' + enc(kw) + '&limit=25&hidebroken=true').then(function (arr) {
      return (arr || []).map(function (s) {
        return {
          id: 'rb_' + s.stationuuid, title: s.name, artist: s.country || '电台',
          album: (s.tags || '').split(',').slice(0, 2).join(' · '), durationMs: 0,
          cover: s.favicon || '', url: s.url_resolved || s.url,
          kind: 'online', sourceId: 'radio', sourceName: '网络电台',
          extras: { platform: 'radio', songmid: s.stationuuid }
        };
      }).filter(function (t) { return t.url; });
    });
  }

  function retry(fn, times, delay) {
    var n = 0;
    return new Promise(function (resolve, reject) {
      (function attempt() {
        fn().then(resolve, function (e) {
          n++;
          if (n >= (times || 2)) reject(e);
          else setTimeout(attempt, (delay || 350) * n);
        });
      })();
    });
  }

  function md5hex(s) {
    function add(x, y) {
      var l = (x & 0xFFFF) + (y & 0xFFFF);
      var m = (x >> 16) + (y >> 16) + (l >> 16);
      return (m << 16) | (l & 0xFFFF);
    }
    function rol(n, c) { return (n << c) | (n >>> (32 - c)); }
    function cmn(q, a, b, x, s, t) { a = add(add(a, q), add(x, t)); return add(rol(a, s), b); }
    function ff(a, b, c, d, x, s, t) { return cmn((b & c) | (~b & d), a, b, x, s, t); }
    function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & ~d), a, b, x, s, t); }
    function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
    function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | ~d), a, b, x, s, t); }
    function sb(n) {
      var t = '';
      for (var i = 0; i < 4; i++) t += ('0' + ((n >>> (i * 8)) & 0xFF).toString(16)).slice(-2);
      return t;
    }
    var msg = unescape(encodeURIComponent(s));
    var x = [], i;
    for (i = 0; i < msg.length; i++) x[i >> 2] = (x[i >> 2] || 0) | (msg.charCodeAt(i) << ((i % 4) * 8));
    x[msg.length >> 2] = (x[msg.length >> 2] || 0) | (0x80 << ((msg.length % 4) * 8));
    var nblk = ((msg.length + 8) >> 6) + 1;
    for (i = 0; i < nblk * 16; i++) x[i] = x[i] | 0;
    x[nblk * 16 - 2] = msg.length * 8;
    var a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    for (i = 0; i < x.length; i += 16) {
      var oa = a, ob = b, oc = c, od = d;
      a = ff(a, b, c, d, x[i], 7, -680876936);       d = ff(d, a, b, c, x[i + 1], 12, -389564586);
      c = ff(c, d, a, b, x[i + 2], 17, 606105819);   b = ff(b, c, d, a, x[i + 3], 22, -1044525330);
      a = ff(a, b, c, d, x[i + 4], 7, -176418897);   d = ff(d, a, b, c, x[i + 5], 12, 1200080426);
      c = ff(c, d, a, b, x[i + 6], 17, -1473231341); b = ff(b, c, d, a, x[i + 7], 22, -45705983);
      a = ff(a, b, c, d, x[i + 8], 7, 1770035416);   d = ff(d, a, b, c, x[i + 9], 12, -1958414417);
      c = ff(c, d, a, b, x[i + 10], 17, -42063);     b = ff(b, c, d, a, x[i + 11], 22, -1990404162);
      a = ff(a, b, c, d, x[i + 12], 7, 1804603682);  d = ff(d, a, b, c, x[i + 13], 12, -40341101);
      c = ff(c, d, a, b, x[i + 14], 17, -1502002290); b = ff(b, c, d, a, x[i + 15], 22, 1236535329);
      a = gg(a, b, c, d, x[i + 1], 5, -165796510);   d = gg(d, a, b, c, x[i + 6], 9, -1069501632);
      c = gg(c, d, a, b, x[i + 11], 14, 643717713);  b = gg(b, c, d, a, x[i], 20, -373897302);
      a = gg(a, b, c, d, x[i + 5], 5, -701558691);   d = gg(d, a, b, c, x[i + 10], 9, 38016083);
      c = gg(c, d, a, b, x[i + 15], 14, -660478335); b = gg(b, c, d, a, x[i + 4], 20, -405537848);
      a = gg(a, b, c, d, x[i + 9], 5, 568446438);    d = gg(d, a, b, c, x[i + 14], 9, -1019803690);
      c = gg(c, d, a, b, x[i + 3], 14, -187363961);  b = gg(b, c, d, a, x[i + 8], 20, 1163531501);
      a = gg(a, b, c, d, x[i + 13], 5, -1444681467); d = gg(d, a, b, c, x[i + 2], 9, -51403784);
      c = gg(c, d, a, b, x[i + 7], 14, 1735328473);  b = gg(b, c, d, a, x[i + 12], 20, -1926607734);
      a = hh(a, b, c, d, x[i + 5], 4, -378558);      d = hh(d, a, b, c, x[i + 8], 11, -2022574463);
      c = hh(c, d, a, b, x[i + 11], 16, 1839030562); b = hh(b, c, d, a, x[i + 14], 23, -35309556);
      a = hh(a, b, c, d, x[i + 1], 4, -1530992060);  d = hh(d, a, b, c, x[i + 4], 11, 1272893353);
      c = hh(c, d, a, b, x[i + 7], 16, -155497632);  b = hh(b, c, d, a, x[i + 10], 23, -1094730640);
      a = hh(a, b, c, d, x[i + 13], 4, 681279174);   d = hh(d, a, b, c, x[i], 11, -358537222);
      c = hh(c, d, a, b, x[i + 3], 16, -722521979);  b = hh(b, c, d, a, x[i + 6], 23, 76029189);
      a = hh(a, b, c, d, x[i + 9], 4, -640364487);   d = hh(d, a, b, c, x[i + 12], 11, -421815835);
      c = hh(c, d, a, b, x[i + 15], 16, 530742520);  b = hh(b, c, d, a, x[i + 2], 23, -995338651);
      a = ii(a, b, c, d, x[i], 6, -198630844);       d = ii(d, a, b, c, x[i + 7], 10, 1126891415);
      c = ii(c, d, a, b, x[i + 14], 15, -1416354905); b = ii(b, c, d, a, x[i + 5], 21, -57434055);
      a = ii(a, b, c, d, x[i + 12], 6, 1700485571);  d = ii(d, a, b, c, x[i + 3], 10, -1894986606);
      c = ii(c, d, a, b, x[i + 10], 15, -1051523);   b = ii(b, c, d, a, x[i + 1], 21, -2054922799);
      a = ii(a, b, c, d, x[i + 8], 6, 1873313359);   d = ii(d, a, b, c, x[i + 15], 10, -30611744);
      c = ii(c, d, a, b, x[i + 6], 15, -1560198380); b = ii(b, c, d, a, x[i + 13], 21, 1309151649);
      a = ii(a, b, c, d, x[i + 4], 6, -145523070);   d = ii(d, a, b, c, x[i + 11], 10, -1120210379);
      c = ii(c, d, a, b, x[i + 2], 15, 718787259);   b = ii(b, c, d, a, x[i + 9], 21, -343485551);
      a = add(a, oa); b = add(b, ob); c = add(c, oc); d = add(d, od);
    }
    return sb(a) + sb(b) + sb(c) + sb(d);
  }

  // ---------- 在线取流：网易直链优先，酷狗兜底；统一过滤版权提示音 ----------
  // 提示音的特征：约 30 秒、总大小 480813 字节，或远小于「时长×16KB」
  /** 探测音频地址：是否可用 + 实际码率（用于判断到底拿到没拿到 320k/FLAC）。 */
  function probeInfo(url, durationMs) {
    var dur = (durationMs || 0) / 1000;
    var expect = dur > 5 ? dur * 16000 : 0;
    return fetch(px(url), { headers: { Range: 'bytes=0-1023' }, redirect: 'follow' }).then(function (r) {
      if (!r.ok && r.status !== 206) return null;
      var ct = String(r.headers.get('Content-Type') || '').toLowerCase();
      var cr = String(r.headers.get('Content-Range') || '');
      var total = parseInt((cr.split('/')[1] || '0'), 10) || 0;
      if (total === 480813) return null;
      if (expect && total && total < expect * 0.5) return null;
      var ok = false;
      if (/audio\//.test(ct)) ok = total ? total > 300 * 1024 : true;
      else if (/octet-stream/.test(ct)) ok = expect ? total > expect * 0.6 : total > 800 * 1024;
      if (!ok) return null;
      var kbps = (total && dur > 1) ? Math.round(total * 8 / dur / 1000) : 0;
      return { url: url, total: total, type: ct, kbps: kbps };
    }).catch(function () { return null; });
  }

  function probeAudio(url, durationMs) {
    return probeInfo(url, durationMs).then(function (r) { return !!r; });
  }

  /** 按实测码率给出音质标签 */
  function qualityOf(kbps, isLosslessHint) {
    if (!kbps) return isLosslessHint ? 'lossless' : '';
    if (kbps >= 550) return 'lossless';
    if (kbps >= 250) return '320';
    if (kbps >= 110) return '128';
    return 'low';
  }

  // ---------- 高码取流（FLAC / 320k）----------
  // 网易官方接口从 Cloudflare 出口请求会被判成未登录，只给 128k 提示音；
  // 这里改走公共聚合网关按网易 id 取 FLAC，拿不到再退回网易直链。
  var GD_BASE = 'https://music-api.gdstudio.xyz/api.php';
  var gdBlockedUntil = 0;
  var gdHits = 0;
  var gdLastAt = 0;

  function gdRequest(url) {
    // 请求之间至少隔 1.1s，避免触发网关频率限制（429 后熔断一段时间）
    var wait = Math.max(0, gdLastAt + 1100 - Date.now());
    gdLastAt = Date.now() + wait;
    return new Promise(function (resolve) {
      setTimeout(resolve, wait);
    }).then(function () {
      return fetchJson(url);
    }).then(function (o) {
      gdHits = 0;
      return o;
    }, function (e) {
      if (/429/.test(String(e && e.message))) {
        gdHits++;
        gdBlockedUntil = Date.now() + Math.min(150000, 30000 * gdHits);
      }
      throw e;
    });
  }

  function gdUrl(wyId, durationMs) {
    if (!wyId) return Promise.reject(new Error('no id'));
    if (Date.now() < gdBlockedUntil) return Promise.reject(new Error('cooling down'));
    var u = GD_BASE + '?types=url&id=' + enc(wyId) + '&source=netease&br=999';
    return gdRequest(u).then(function (o) {
      if (!o || !o.url) throw new Error('no url');
      var br = o.br || 0;
      var size = o.size || 0;
      var dur = (durationMs || 0) / 1000;
      if (br && br < 100) throw new Error('low bitrate');
      // 网关自带文件大小，直接按「大小 ÷ 时长」判断有没有拿到完整文件，
      // 省掉一次 Range 探测（经代理要 2 秒，会让高码错过播放窗口）
      if (br >= 100 && (!size || !dur || size / dur >= 12000)) {
        return { url: o.url, via: 'gd', quality: br >= 550 ? 'lossless' : qualityOf(br), kbps: br };
      }
      return probeInfo(o.url, durationMs).then(function (info) {
        if (!info) throw new Error('probe fail');
        var kb = br || info.kbps;
        return { url: info.url, via: 'gd', quality: qualityOf(kb >= 550 ? 600 : kb), kbps: kb };
      });
    });
  }

  function gdCoolingDown() { return Date.now() < gdBlockedUntil; }

  /**
   * 网易「播放地址」接口：免费曲可直接拿到 320k（有会员 cookie 时是 FLAC）。
   * 付费曲会返回 480813/481115 这类版权提示音，用「大小 ÷ 时长」判掉。
   */
  function wyEnhance(id, durationMs) {
    var dur = (durationMs || 0) / 1000;
    function attempt(level, encode) {
      var u;
      if (level) {
        u = 'https://music.163.com/api/song/enhance/player/url/v1?ids=%5B' + enc(id) + '%5D&level=' + level + '&encodeType=' + encode;
      } else {
        u = 'https://music.163.com/api/song/enhance/player/url?ids=%5B' + enc(id) + '%5D&br=320000';
      }
      return fetchJson(u).then(function (o) {
        var d = (o && o.data && o.data[0]) || {};
        if (!d.url) throw new Error('no url');
        var size = d.size || 0;
        var br = d.br || 0;
        if (size === 480813 || size === 481115 || size === 720813) throw new Error('preview');
        if (dur > 5 && size && size / dur < 20000) throw new Error('preview');
        if (br && br < 200000) throw new Error('low');
        return { url: d.url, br: br, size: size };
      });
    }
    // lossless（有会员才可能给 FLAC）→ 320k；设成「省流」就只要 320k
    var pf = 'auto';
    try { pf = window.MT.Store.state.settings.maxQuality || 'auto'; } catch (e) {}
    var chain = attempt('lossless', 'flac')
      .catch(function () { return attempt('exhigh', 'mp3'); })
      .catch(function () { return attempt('', ''); });
    if (pf === '320') {
      chain = attempt('exhigh', 'mp3').catch(function () { return attempt('', ''); });
    }
    return chain
      .then(function (r) {
        return probeInfo(r.url, durationMs).then(function (info) {
          if (!info) throw new Error('probe fail');
          var kb = info.kbps || Math.round(r.br / 1000);
          return { url: info.url, via: 'wy', quality: qualityOf(kb, false), kbps: kb };
        });
      });
  }

  function wyDirect(id, durationMs) {
    var u = 'https://music.163.com/song/media/outer/url?id=' + enc(id) + '.mp3';
    return probeInfo(u, durationMs).then(function (info) {
      if (!info) throw new Error('no direct');
      return { url: u, via: 'wy', quality: qualityOf(info.kbps), kbps: info.kbps };
    });
  }

  function trySeq(list, fn) {
    var i = 0;
    function next() {
      if (i >= list.length) return Promise.reject(new Error('none'));
      return fn(list[i++]).catch(next);
    }
    return next();
  }

  /** 取酷狗直链。br: 'flac' 取无损 / 'hq' 取 320k 或 128k（取决于传入的 hash）。 */
  function kgTrackUrl(hash, durationMs, br) {
    if (!hash) return Promise.reject(new Error('no hash'));
    var key = md5hex(String(hash) + 'kgcloudv2');
    var u = 'http://trackercdn.kugou.com/i/v2/?key=' + key + '&hash=' + enc(hash) +
      '&br=' + (br || 'hq') + '&appid=1005&pid=2&cmd=25&behavior=play';
    return fetchJson(u).then(function (o) {
      if (!o || o.status !== 1 || !o.url || !o.url[0]) throw new Error('no url');
      var size = o.fileSize || 0;
      var dur = (durationMs || 0) / 1000;
      if (size && (size < 300 * 1024 || size === 480813)) throw new Error('preview');
      if (dur > 5 && size && size < dur * 16000 * 0.5) throw new Error('preview');
      return { url: String(o.url[0]).replace(/\\\//g, '/'), size: size };
    });
  }

  /** 酷狗同一首歌的三档文件 hash（FLAC / 320k / 128k），优先级从高到低。 */
  function kgTiers(x) {
    x = x || {};
    var out = [];
    if (x.hashFlac) out.push({ hash: x.hashFlac, br: 'flac', hint: 'lossless' });
    if (x.hash320) out.push({ hash: x.hash320, br: 'hq', hint: '320' });
    if (x.hash128) out.push({ hash: x.hash128, br: 'hq', hint: '128' });
    if (!out.length && x.songmid) out.push({ hash: x.songmid, br: 'hq', hint: '128' });
    return out;
  }

  /** 对一首酷狗结果，按 FLAC → 320k → 128k 顺序取流，返回实测音质。 */
  function kgResolveTrack(t, durationMs) {
    var tiers = kgTiers(t.extras);
    var i = 0;
    function next() {
      if (i >= tiers.length) return Promise.reject(new Error('none'));
      var tr = tiers[i++];
      return kgTrackUrl(tr.hash, durationMs, tr.br).then(function (r) {
        return probeInfo(r.url, durationMs).then(function (info) {
          if (!info) throw new Error('probe fail');
          return {
            url: info.url, via: 'kg', matched: t, matchedKey: tr.hash,
            quality: qualityOf(info.kbps, tr.hint === 'lossless'),
            kbps: info.kbps
          };
        });
      }).catch(next);
    }
    return next();
  }

  // 并发抢第一个成功的结果（失败的忽略），比串行试快很多
  function firstOk(promises) {
    return new Promise(function (resolve, reject) {
      var left = promises.length, done = false;
      if (!left) return reject(new Error('none'));
      promises.forEach(function (p) {
        p.then(function (v) {
          if (!done) { done = true; resolve(v); }
        }, function () {
          left--;
          if (left === 0 && !done) reject(new Error('none'));
        });
      });
    });
  }

  /** 按标题匹配度给酷狗结果排序，取前几个候选 */
  function normName(x) {
    return String(x || '').toLowerCase().replace(/[\s\-_.·()（）\[\]【】,，&、]/g, '');
  }

  function kgPool(list, title, artist) {
    if (!list || !list.length) return [];
    var tl = normName(title), al = normName(artist);
    var same = list.filter(function (t) { return normName(t.title).indexOf(tl) >= 0; });
    if (al) {
      // 歌手对不上就换别的歌了，宁可回到 128k 也不要放错版本
      var both = same.filter(function (t) { return normName(t.artist).indexOf(al) >= 0 || al.indexOf(normName(t.artist)) >= 0; });
      if (both.length) same = both;
      else same = [];
    }
    return (same.length ? same : []).slice(0, 3);
  }

  /** 只要 FLAC / 320k：用于「优先高码」，拿不到就快速失败，交给 128k 兜底 */
  function kgHighOnly(t, durationMs) {
    var tiers = kgTiers(t.extras).filter(function (x) { return x.hint !== '128'; });
    var i = 0;
    function next() {
      if (i >= tiers.length) return Promise.reject(new Error('no hq'));
      var tr = tiers[i++];
      return kgTrackUrl(tr.hash, durationMs, tr.br).then(function (r) {
        return probeInfo(r.url, durationMs);
      }).then(function (info) {
        if (!info) throw new Error('probe fail');
        var q = qualityOf(info.kbps, true);
        if (q === '128' || q === 'low') throw new Error('not hq');
        return { url: info.url, via: 'kg', matched: t, quality: q, kbps: info.kbps };
      }).catch(next);
    }
    return next();
  }

  function kgFallback(title, artist, durationMs, pre) {
    var search = pre || searchKg((String(title || '') + ' ' + String(artist || '')).trim());
    return search.then(function (list) {
      if (!list || !list.length) throw new Error('none');
      // 串行而非并发：候选里第一个能出无损/320k 的就用它，避免抢到 128k 就收工
      return trySeq(kgPool(list, title, artist), function (t) {
        return kgResolveTrack(t, durationMs || t.durationMs);
      });
    }).catch(function () { throw new Error('这首暂时没有可播放的地址，换一首试试'); });
  }

  /**
   * 一首歌的取流策略（高码优先）：
   * 1) 酷狗 FLAC / 320k —— 命中就立刻播，音质最好
   * 2) 等 2.2 秒还没命中，就用网易直链（128k，最容易拿到）
   * 3) 网易也不可用时，退回酷狗 128k
   */
  function resolveBest(track) {
    var dur = track.durationMs || 0;
    var kw = (String(track.title || '') + ' ' + String(track.artist || '')).trim();
    var kgPre = searchKg(kw).catch(function () { return []; });
    var pHq = kgPre.then(function (list) {
      var pool = kgPool(list, track.title, track.artist);
      if (!pool.length) return null;
      return trySeq(pool, function (t) { return kgHighOnly(t, dur || t.durationMs); });
    }).catch(function () { return null; });
    var id = (track.extras && track.extras.songmid) || '';
    var pWy = wyDirect(id, dur).catch(function () { return null; });
    // 1) 聚合网关取 FLAC/320k（最快最稳）
    var pGd = gdCoolingDown() ? Promise.reject(new Error('cool')) : gdUrl(id, dur);

    return new Promise(function (resolve, reject) {
      var done = false, wyRes = null, wyDone = false;
      function win(r) {
        if (done || !r) return;
        done = true;
        resolve(r);
      }
      pGd.then(function (r) { if (r) win(r); }, function () {});
      pWy.then(function (r) { wyRes = r; wyDone = true; }, function () { wyDone = true; });

      // 3.2 秒还没拿到无损/320k：酷狗高码再试一轮，仍不行就用网易 128k
      setTimeout(function () {
        if (done) return;
        pHq.then(function (r) {
          if (r) return win(r);
          throw new Error('none');
        }).catch(function () {
          if (done) return;
          if (wyRes) return win(wyRes);
          if (wyDone) return kgFallback(track.title, track.artist, dur, kgPre).then(win, reject);
          pWy.then(function (r) { if (r) win(r); else kgFallback(track.title, track.artist, dur, kgPre).then(win, reject); }, reject);
        });
      }, 3200);
    }).then(function (r) { return r; });
  }

  var resolveCache = {};
  function cacheGet(k) {
    var v = resolveCache[k];
    return (v && Date.now() - v.t < 15 * 60000) ? v.r : null;
  }

  // ---------- 酷我直链（antiserver）----------
  function kwDirect(mid) {
    var url = 'http://antiserver.kuwo.cn/anti.s?type=convert_url&rid=MUSIC_' + enc(mid) + '&format=mp3&response=url&br=320kmp3';
    return retry(function () {
      return fetchText(url).then(function (t) {
        var u = String(t || '').trim();
        if (!/^https?:\/\//.test(u)) throw new Error('没有拿到可播放的地址');
        return { url: u };
      });
    }, 2, 400);
  }

  // 用「歌名 + 歌手」在酷我找同一首歌，拿它的直链
  function kwFallback(title, artist) {
    return searchKw((title + ' ' + (artist || '')).trim()).then(function (list) {
      if (!list.length) throw new Error('这首暂时没有可播放的地址');
      var titleL = String(title || '').toLowerCase();
      var best = list.filter(function (t) {
        return String(t.title || '').toLowerCase().indexOf(titleL) >= 0;
      })[0] || list[0];
      return kwDirect(best.extras.songmid).then(function (r) {
        r.matched = best;
        return r;
      });
    });
  }

  // ---------- 酷我 / 网易 歌词 ----------
  function lrcFromKw(mid) {
    var url = 'http://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=' + enc(mid);
    return retry(function () {
      return fetchText(url).then(function (t) {
      var o = looseJson(t);
      var list = (o && o.data && o.data.lrclist) || [];
      if (!list.length) throw new Error('no lyric');
      return list.map(function (l) {
        var sec = parseFloat(l.time) || 0;
        var m = Math.floor(sec / 60);
        var s = sec - m * 60;
        var mm = m < 10 ? '0' + m : '' + m;
        var ss = s.toFixed(2);
        if (s < 10) ss = '0' + ss;
        return '[' + mm + ':' + ss + ']' + (l.lineLyric || '');
      }).join('\n');
      });
    }, 2, 500).catch(function () { return ''; });
  }

  function lrcFromWy(id) {
    var url = 'https://music.163.com/api/song/lyric?id=' + enc(id) + '&lv=-1&kv=-1&tv=-1';
    return retry(function () {
      return fetchText(url, { headers: { Referer: 'https://music.163.com/' } }).then(function (t) {
        var o = looseJson(t);
        var v = (o && o.lrc && o.lrc.lyric) || '';
        if (!v) throw new Error('no lyric');
        return v;
      });
    }, 3, 450).catch(function () { return ''; });
  }

  // 按歌名在网易找一首，再取它的歌词（酷我歌词接口限流时的兜底）
  function lrcByTitle(title, artist) {
    return searchWy((title + ' ' + (artist || '')).trim()).then(function (list) {
      if (!list.length) return '';
      return lrcFromWy(list[0].extras.songmid);
    }).catch(function () { return ''; });
  }

  // =====================================================================
  // 二、洛雪平台搜索适配（与 Android LxSearch.kt 对齐）
  // =====================================================================
  function searchKw(kw) {
    var url = 'http://search.kuwo.cn/r.s?all=' + enc(kw) + '&ft=music&itemset=web_2013&client=kt&pn=0&rn=20&rformat=json&encoding=utf8';
    return fetchText(url, { headers: { Referer: 'http://www.kuwo.cn/' } }).then(function (body) {
      var o = looseJson(body);
      if (!o) return [];
      var arr = o.abslist || o.data && o.data.list || [];
      var list = arr.map(function (it) {
        var mid = it.DC_TARGETID || String(it.MUSICRID || '').replace('MUSIC_', '');
        return {
          id: 'kw_' + mid, title: clean(it.SONGNAME), artist: clean(it.ARTIST),
          album: clean(it.ALBUM), durationMs: (parseFloat(it.DURATION) || 0) * 1000,
          cover: '', url: '', kind: 'online', sourceId: 'kw', sourceName: '酷我',
          extras: { platform: 'kw', songmid: String(mid) }
        };
      }).filter(function (t) { return t.title && t.extras.songmid; });

      // 原版优先：命中歌名（关键词里最长的词）靠前，伴奏 / DJ / 翻唱版本靠后
      var words = String(kw).split(/[\s,，、]+/).filter(Boolean);
      var key = words.slice().sort(function (a, b) { return b.length - a.length; })[0] || String(kw);
      function score(t) {
        var title = String(t.title);
        var n = 0;
        if (key && title.indexOf(key) >= 0) n += 6;
        words.forEach(function (w) {
          if (w === key || w.length < 2) return;
          if (title.indexOf(w) >= 0) n += 2;
          if (String(t.artist).indexOf(w) >= 0) n += 2;
        });
        if (/伴奏|dj版|翻唱|cover|纯音乐|remix|铃声|片段|live|现场/i.test(title)) n -= 5;
        return n;
      }
      return list.sort(function (a, b) { return score(b) - score(a); });
    });
  }

  function searchKwSmart(kw) {
    return searchKw(kw).then(function (list) {
      var words = String(kw).split(/[\s,，、]+/).filter(Boolean);
      if (words.length < 2) return list;
      var longest = words.slice().sort(function (a, b) { return b.length - a.length; })[0];
      var hit = list.some(function (t) { return String(t.title).indexOf(longest) >= 0; });
      if (hit) return list;
      return searchKw(longest).then(function (list2) {
        var seen = {}, out = [];
        list2.concat(list).forEach(function (t) {
          if (!seen[t.id]) { seen[t.id] = 1; out.push(t); }
        });
        function sc(t) {
          var n = 0;
          if (String(t.title).indexOf(longest) >= 0) n += 4;
          if (/伴奏|dj|翻唱|cover|纯音乐|remix|铃声|片段/i.test(t.title)) n -= 3;
          return n;
        }
        return out.sort(function (a, b) { return sc(b) - sc(a); }).slice(0, 20);
      }).catch(function () { return list; });
    });
  }

  function searchKg(kw) {
    var url = 'https://mobiles.kugou.com/api/v3/search/song?format=json&keyword=' + enc(kw) + '&page=1&pagesize=20&showtype=1';
    return fetchJson(url).then(function (o) {
      var arr = (o.data && o.data.info) || [];
      return arr.map(function (it) {
        return {
          id: 'kg_' + (it.hash || it['320hash'] || it.sqhash), title: clean(it.songname),
          artist: clean(it.singername), album: clean(it.album_name),
          durationMs: (it.duration || 0) * 1000, cover: '', url: '', kind: 'online',
          sourceId: 'lx', sourceName: '洛雪音源',
          extras: {
            platform: 'kg', songmid: it.hash || it['320hash'] || it.sqhash,
            hash128: it.hash || '', hash320: it['320hash'] || '', hashFlac: it.sqhash || '',
            size128: it.filesize || 0, size320: it['320filesize'] || 0, sizeFlac: it.sqfilesize || 0,
            payType: it.pay_type, pay320: it.pay_type_320, payFlac: it.pay_type_sq
          }
        };
      }).filter(function (t) { return t.title && t.extras.songmid; });
    });
  }

  function searchWy(kw, retried) {
    var url = 'https://music.163.com/api/v1/search/get?s=' + enc(kw) + '&type=1&limit=20&offset=0';
    return fetchText(url, { headers: { Referer: 'https://music.163.com/', 'User-Agent': MOBILE_UA } }).then(function (body) {
      var o = looseJson(body);
      if (!o) return [];
      var arr = (o.result && o.result.songs) || [];
      if (!arr.length && !retried) {
        // 接口偶尔返回空，稍等再试一次
        return new Promise(function (r) { setTimeout(r, 350); }).then(function () { return searchWy(kw, true); });
      }
      return arr.map(function (it) {
        var album = it.album || {};
        return {
          id: 'wy_' + it.id, title: clean(it.name), artist: joinNames(it.artists, 'name'),
          album: clean(album.name || ''), durationMs: it.duration || 0,
          cover: (album.picUrl || '').startsWith('http') ? album.picUrl : '',
          url: '', kind: 'online', sourceId: 'lx', sourceName: '洛雪音源',
          extras: { platform: 'wy', songmid: String(it.id) }
        };
      }).filter(function (t) { return t.title && t.extras.songmid && t.extras.songmid !== 'null'; });
    });
  }

  function searchTx(kw) {
    var url = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=' + enc(kw) + '&format=json&p=1&n=20&cr=1&new_json=1';
    return fetchText(url, { headers: { Referer: 'https://y.qq.com/' } }).then(function (body) {
      var o = looseJson(body);
      if (!o) return [];
      var arr = (o.data && o.data.song && o.data.song.list) || [];
      return arr.map(function (it) {
        var albummid = it.albummid || (it.album && it.album.mid) || '';
        return {
          id: 'tx_' + (it.songmid || it.mid), title: clean(it.songname || it.name),
          artist: joinNames(it.singer, 'name'), album: clean(it.albumname || (it.album && it.album.name) || ''),
          durationMs: (it.interval || 0) * 1000,
          cover: albummid ? 'https://y.gtimg.cn/music/photo_new/T002R300x300M000' + albummid + '.jpg' : '',
          url: '', kind: 'online', sourceId: 'lx', sourceName: '洛雪音源',
          extras: { platform: 'tx', songmid: it.songmid || it.mid }
        };
      }).filter(function (t) { return t.title && t.extras.songmid; });
    });
  }

  var LX_PLATFORM_SEARCH = { kw: searchKw, kg: searchKg, wy: searchWy, tx: searchTx };
  var LX_PLATFORM_LABEL = { kw: '酷我', kg: '酷狗', wy: '网易云', tx: 'QQ音乐', mg: '咪咕' };

  // =====================================================================
  // 三、洛雪脚本运行时（Worker）
  // =====================================================================
  var worker = null;
  var workerReady = null;
  var seq = 0;
  var pending = {};
  var lxListeners = { init: null, result: null };

  function ensureWorker() {
    if (worker) return Promise.resolve(worker);
    if (workerReady) return workerReady;
    workerReady = new Promise(function (resolve, reject) {
      try {
        var w = new Worker('js/lx-worker.js');
        w.onmessage = function (ev) {
          var m = ev.data || {};
          if (m.type === 'inited' && lxListeners.init) lxListeners.init(m.data);
          if (m.type === 'loaded') {
            if (lxListeners.loaded) lxListeners.loaded(m);
          }
          if (m.type === 'result') {
            var p = pending[m.id];
            if (p) { delete pending[m.id]; p(m); }
          }
        };
        w.onerror = function (e) { reject(new Error('脚本运行时加载失败：' + (e.message || '未知错误'))); };
        worker = w;
        resolve(w);
      } catch (e) { reject(e); }
    });
    return workerReady;
  }

  var loadedScriptKey = '';

  function loadScript(script, info) {
    var key = String(script || '').length + ':' + String(script || '').slice(0, 64);
    if (loadedScriptKey === key) return Promise.resolve({});
    return ensureWorker().then(function (w) {
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { reject(new Error('脚本执行超时')); }, 20000);
        lxListeners.loaded = function (m) {
          clearTimeout(timer);
          if (m.ok) { loadedScriptKey = key; resolve(m.inited || {}); }
          else reject(new Error(m.error || '脚本执行出错'));
        };
        w.postMessage({ type: 'load', script: script, info: info || {}, proxy: proxy() });
      });
    });
  }

  function invokeScript(source, action, info) {
    return ensureWorker().then(function (w) {
      return new Promise(function (resolve, reject) {
        var id = 'c' + (++seq);
        pending[id] = function (m) {
          if (m.ok) resolve(m.data);
          else reject(new Error(m.error || '脚本执行失败'));
        };
        w.postMessage({ type: 'invoke', id: id, source: source, action: action, info: info });
        setTimeout(function () {
          if (pending[id]) { delete pending[id]; reject(new Error('脚本调用超时')); }
        }, 20000);
      });
    });
  }

  function buildMusicInfo(extras, quality) {
    var ex = extras || {};
    var q = String(quality || '320k').toLowerCase();
    var h128 = ex.hash128 || '', h320 = ex.hash320 || '', hFlac = ex.hashFlac || '';
    var mid = ex.songmid || '';
    var hash;
    if (q === 'flac' || q === 'lossless') hash = hFlac || h320 || h128 || mid;
    else if (q === '320k' || q === 'exhigh') hash = h320 || h128 || mid;
    else hash = h128 || h320 || mid;
    var types = [];
    if (h128) types.push({ type: '128k', hash: h128, songmid: mid, size: 0 });
    if (h320) types.push({ type: '320k', hash: h320, songmid: mid, size: 0 });
    if (hFlac) types.push({ type: 'flac', hash: hFlac, songmid: mid, size: 0 });
    if (!types.length) ['128k', '320k', 'flac'].forEach(function (t) { types.push({ type: t, hash: mid, songmid: mid, size: 0 }); });
    return { songmid: mid, hash: hash, id: mid, musicId: mid, platform: ex.platform || '', types: types };
  }

  // =====================================================================
  // 四、JSON 模板音源
  // =====================================================================
  function path(obj, p) {
    if (!p) return obj;
    var cur = obj;
    var parts = String(p).split('.');
    for (var i = 0; i < parts.length; i++) {
      if (cur == null) return undefined;
      var key = parts[i];
      var m = /^(\w+)\[(\d+)]$/.exec(key);
      if (m) cur = cur[m[1]] && cur[m[1]][parseInt(m[2], 10)];
      else cur = cur[key];
    }
    return cur;
  }

  function tplSearch(source, kw) {
    var t = source.template || {};
    var s = t.search || {};
    if (!s.url) return Promise.reject(new Error('模板未配置 search.url'));
    var url = s.url.replace(/\{keyword\}/g, enc(kw)).replace(/\{page}/g, '1');
    return fetchJson(url, { headers: s.headers || {} }).then(function (o) {
      var list = path(o, s.list || 'result.songs') || [];
      if (!Array.isArray(list)) list = [];
      return list.map(function (it, i) {
        var get = function (k, def) {
          var v = path(it, s[k] || '');
          return v == null ? def : v;
        };
        return {
          id: (source.id || 'tpl') + '_' + (get('id', i)),
          title: clean(get('title', '未命名')),
          artist: clean(get('artist', '')),
          album: clean(get('album', '')),
          durationMs: (parseFloat(get('duration', 0)) || 0) * (s.durationUnit === 'ms' ? 1 : 1000),
          cover: get('cover', '') || '',
          url: '', kind: 'online', sourceId: source.id, sourceName: source.name,
          extras: { platform: 'template', raw: it, songmid: String(get('id', i)) }
        };
      });
    });
  }

  function tplResolve(source, track) {
    var t = source.template || {};
    var u = t.url || {};
    if (!u.url) return Promise.resolve({ url: track.url || '' });
    var url = u.url
      .replace(/\{id}/g, enc(track.extras.songmid))
      .replace(/\{mid}/g, enc(track.extras.songmid));
    return fetchText(url, { headers: u.headers || {} }).then(function (body) {
      var result = body.trim();
      if (u.path) {
        try { result = path(JSON.parse(body), u.path); } catch (e) { /* 保留原文本 */ }
      }
      if (u.prefix && result) result = u.prefix + result;
      return { url: String(result || '').trim() };
    });
  }

  // =====================================================================
  // 对外接口
  // =====================================================================
  function allSources() {
    var st = window.MT.Store.state;
    return BUILTIN.map(function (b) { return Object.assign({ builtin: true }, b); })
      .concat(st.sources.map(function (s) { return Object.assign({ builtin: false }, s); }));
  }

  function findSource(id) {
    return allSources().filter(function (s) { return s.id === id; })[0] || null;
  }

  function search(sourceId, keyword) {
    var src = findSource(sourceId);
    if (!src) return Promise.reject(new Error('没有找到音源'));
    var kw = String(keyword || '').trim();
    if (!kw) return Promise.resolve([]);
    if (src.type === 'builtin') {
      if (src.id === 'wyx') {
        var smart = function (list) {
          list.forEach(function (t) { t.sourceId = 'wyx'; t.sourceName = '网易云'; });
          return list;
        };
        return searchWy(kw).then(function (list) {
          if (list.length) return smart(list);
          // 网易云没结果时用酷狗检索兜底
          return searchKg(kw).then(function (l2) {
            l2.forEach(function (t) { t.sourceId = 'wyx'; t.sourceName = '酷狗'; });
            return l2;
          });
        });
      }
      if (src.id === 'itunes') return searchItunes(kw);
      if (src.id === 'audius') return searchAudius(kw);
      if (src.id === 'ccmixter') return searchCcmixter(kw);
      if (src.id === 'radio') return searchRadio(kw);
    }
    if (src.type === 'template') return tplSearch(src, kw);
    if (src.type === 'js') {
      var platforms = (src.platforms && src.platforms.length) ? src.platforms : ['wy'];
      var chain = Promise.resolve([]);
      platforms.forEach(function (p) {
        chain = chain.then(function (acc) {
          if (acc.length) return acc;
          var fn = LX_PLATFORM_SEARCH[p];
          if (!fn) return acc;
          return fn(kw).then(function (list) {
            return list.map(function (t) {
              t.sourceId = src.id; t.sourceName = src.name;
              t.quality = src.quality || '320k';
              return t;
            });
          }).catch(function () { return acc; });
        });
      });
      return chain.then(function (list) {
        if (list.length) return list;
        throw new Error('脚本音源未搜到结果（尝试平台：' + platforms.join('/') + '）');
      });
    }
    return Promise.reject(new Error('未知音源类型'));
  }

  function resolve(sourceId, track) {
    var src = findSource(sourceId) || findSource(track.sourceId);
    if (!src) return Promise.resolve({ url: track.url || '' });
    if (src.type === 'builtin') {
      if (src.id === 'wyx') {
        var ck = 'r:' + track.id + ':' + (track.durationMs || 0);
        var hit = cacheGet(ck);
        if (hit) return Promise.resolve(hit);
        // 高码优先：酷狗 FLAC/320k 命中就播；2.2 秒没命中则退回网易直链
        return resolveBest(track)
          .then(function (r) { resolveCache[ck] = { r: r, t: Date.now() }; return r; });
      }
      return Promise.resolve({ url: track.url || '' });
    }
    if (src.type === 'js') {
      var quality = src.quality || '320k';
      var info = { type: 'musicUrl', musicInfo: buildMusicInfo(track.extras, quality) };
      return loadScript(src.script, src.info || {}).then(function () {
        return invokeScript(track.extras.platform || 'wy', 'musicUrl', info);
      }).then(function (url) {
        return { url: String(url || '').trim() };
      });
    }
    if (src.type === 'template') return tplResolve(src, track);
    return Promise.resolve({ url: track.url || '' });
  }

  function lyric(sourceId, track) {
    var src = findSource(sourceId) || findSource(track.sourceId);
    if (!src) return Promise.resolve('');
    if (src.type === 'builtin') {
      if (src.id === 'wyx') {
        return lrcFromWy(track.extras.songmid).then(function (t) {
          return t || lrcByTitle(track.title, track.artist);
        });
      }
      return Promise.resolve('');
    }
    if (src.type === 'js') {
      return loadScript(src.script, src.info || {}).then(function () {
        return invokeScript(track.extras.platform || 'wy', 'lyric', {
          type: 'lyric', musicInfo: buildMusicInfo(track.extras, src.quality || '320k')
        });
      }).then(function (raw) {
        var text = String(raw || '').trim();
        if (!text) return '';
        if (text[0] === '{' || text[0] === '[') {
          try {
            var o = JSON.parse(text);
            var v = o.lyric || o.tlyric || (o.data && (o.data.lyric || o.data.lrc)) || '';
            if (v) return v;
          } catch (e) { /* 非 JSON，按原文处理 */ }
        }
        return text;
      });
    }
    if (src.type === 'template' && src.template.lyric && src.template.lyric.url) {
      var u = src.template.lyric.url.replace(/\{id}/g, enc(track.extras.songmid));
      return fetchText(u, { headers: src.template.lyric.headers || {} })
        .then(function (t) { return t; }).catch(function () { return ''; });
    }
    return Promise.resolve('');
  }

  // =====================================================================
  // 五、网易云榜单与风格歌单
  // =====================================================================
  function httpsUrl(u) {
    if (!u) return '';
    return String(u).replace(/^http:\/\//i, 'https://');
  }

  function mapWyTrack(it) {
    var album = it.album || it.al || {};
    var artists = it.artists || it.ar || [];
    var names = [];
    for (var i = 0; i < artists.length; i++) {
      if (artists[i] && artists[i].name) names.push(artists[i].name);
    }
    return {
      id: 'wy_' + it.id,
      title: clean(it.name),
      artist: names.join(' / '),
      album: clean(album.name || ''),
      durationMs: it.duration || it.dt || 0,
      cover: httpsUrl(album.picUrl || ''),
      url: '', kind: 'online', sourceId: 'wyx', sourceName: '网易云',
      extras: { platform: 'wy', songmid: String(it.id) }
    };
  }

  function topLists() {
    return fetchText('https://music.163.com/api/toplist', {
      headers: { Referer: 'https://music.163.com/' }
    }).then(function (t) {
      var o = looseJson(t);
      var list = (o && o.list) || [];
      return list.map(function (x) {
        return {
          id: String(x.id), name: clean(x.name),
          cover: httpsUrl(x.coverImgUrl || x.coverImageUrl || ''),
          update: clean(x.updateFrequency || '')
        };
      }).filter(function (x) { return x.id && x.name; });
    });
  }

  // 老接口 /api/playlist/detail 只回 10 首预览，完整曲目要拿 trackIds 再分批查
  var TRACK_CHUNK = 40;      // song/detail 一次 40 个 id 最稳
  var TRACK_MAX_CHUNK = 9;   // 最多取 360 首，超出的长歌单先不追

  function fetchSongsChunk(ids) {
    var url = 'https://music.163.com/api/song/detail?ids=[' + ids.join(',') + ']';
    return fetchText(url, { headers: { Referer: 'https://music.163.com/' } })
      .then(function (t) {
        var d = looseJson(t);
        return (d && d.songs) || [];
      })
      .catch(function () { return []; });
  }

  function playlistDetail(id) {
    // 内置静态歌单（data/*.json），不走接口
    if (String(id).indexOf('static:') === 0) {
      var key = String(id).slice(7);
      return fetch('data/' + key + '.json').then(function (r) { return r.json(); }).then(function (o) {
        var tracks = (o.tracks || []).map(function (t) {
          t.sourceId = 'wyx'; t.sourceName = '网易云';
          return t;
        });
        return { id: String(id), name: o.name, cover: '', desc: o.desc || '', total: tracks.length, tracks: tracks };
      });
    }
    return fetchText('https://music.163.com/api/v6/playlist/detail?id=' + enc(id) + '&n=1000&s=0', {
      headers: { Referer: 'https://music.163.com/' }
    }).then(function (t) {
      var o = looseJson(t);
      var r = (o && o.playlist) || (o && o.result) || {};
      var preview = (r.tracks || r.songs || []).map(mapWyTrack).filter(function (x) { return x.title; });
      var ids = (r.trackIds || []).map(function (x) { return x && x.id; }).filter(Boolean);
      var meta = {
        id: String(id),
        name: clean(r.name || ''),
        cover: httpsUrl(r.coverImgUrl || ''),
        desc: clean(r.description || ''),
        total: r.trackCount || ids.length || preview.length
      };
      if (!ids.length) {
        meta.tracks = preview;
        return meta;
      }
      var chunks = [];
      for (var i = 0; i < ids.length && chunks.length < TRACK_MAX_CHUNK; i += TRACK_CHUNK) {
        chunks.push(ids.slice(i, i + TRACK_CHUNK));
      }
      return Promise.all(chunks.map(fetchSongsChunk)).then(function (groups) {
        var out = [];
        var seen = {};
        groups.forEach(function (g) {
          (g || []).forEach(function (song) {
            var tr = mapWyTrack(song);
            if (!tr.title || seen[tr.id]) return;
            seen[tr.id] = 1;
            out.push(tr);
          });
        });
        meta.tracks = out.length ? out : preview;
        return meta;
      });
    });
  }

  /** 网易编辑推荐歌单（更新比热门分类勤，首页「为你精选」用它） */
  function featuredPlaylists(limit) {
    return fetchText('https://music.163.com/api/personalized/playlist?limit=' + (limit || 30), {
      headers: { Referer: 'https://music.163.com/' }
    }).then(function (t) {
      var o = looseJson(t);
      var list = (o && o.result) || [];
      return list.map(function (x) {
        return {
          id: String(x.id), name: clean(x.name),
          cover: httpsUrl(x.picUrl || x.coverImgUrl || x.coverUrl || ''),
          count: x.trackCount || 0, plays: x.playCount || 0, cat: '精选'
        };
      }).filter(function (x) { return x.id && x.name; });
    });
  }

  function genrePlaylists(cat, limit) {
    var url = 'https://music.163.com/api/playlist/list?cat=' + enc(cat) + '&order=hot&offset=0&limit=' + (limit || 3) + '&total=true';
    return fetchText(url, { headers: { Referer: 'https://music.163.com/' } }).then(function (t) {
      var o = looseJson(t);
      var list = (o && o.playlists) || [];
      return list.map(function (x) {
        return {
          id: String(x.id), name: clean(x.name), cover: httpsUrl(x.coverImgUrl || ''),
          count: x.trackCount || 0, plays: x.playCount || 0, cat: cat
        };
      }).filter(function (x) { return x.id && x.name; });
    });
  }

  window.MT = window.MT || {};
  window.MT.Sources = {
    topLists: topLists, playlistDetail: playlistDetail, genrePlaylists: genrePlaylists,
    featuredPlaylists: featuredPlaylists,
    BUILTIN: BUILTIN, allSources: allSources, findSource: findSource,
    search: search, resolve: resolve, lyric: lyric,
    setCookie: function (v) { userCookie = String(v || '').trim(); },
    getCookie: function () { return userCookie; },
    gdState: function () { return { blockedUntil: gdBlockedUntil, hits: gdHits }; },
    label: LX_PLATFORM_LABEL,
    proxify: function (u) { try { return px(u); } catch (e) { return u; } }
  };
})();