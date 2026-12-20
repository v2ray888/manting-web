/**
 * 离线缓存：把听过的歌整首存到浏览器 Cache Storage，重听不再走网络。
 *
 * 设计要点：
 * - Cache Storage 是唯一真相，localStorage 只存「标题/上次访问时间」这类元数据；
 *   这样即使索引丢了也不会出现「有数据但永远不命中」的假失效
 * - 只存「播放超过 30 秒」的整首，避免试听一下就占空间
 * - 按 LRU 淘汰，默认上限 1.5GB，可在设置里调/清空
 * - 存的是音频字节（blob），不是链接——网易直链 20 分钟就过期
 */
(function () {
  var CACHE_NAME = 'mt-audio-v1';
  var IDX_KEY = 'mt.cache.idx';
  var LIMIT_KEY = 'mt.cache.limit';
  var DEFAULT_LIMIT = 1536 * 1024 * 1024;   // 1.5GB
  var MAX_ONE = 260 * 1024 * 1024;          // 单首超过 260MB 就不缓存
  var BASE = 'https://mt-cache.local/a/';

  var idx = null;
  var cacheObj = null;
  var opening = null;

  function loadIdx() {
    if (idx) return idx;
    try {
      idx = JSON.parse(localStorage.getItem(IDX_KEY) || '{}') || {};
    } catch (e) {
      idx = {};
    }
    return idx;
  }

  function saveIdx() {
    try { localStorage.setItem(IDX_KEY, JSON.stringify(idx)); } catch (e) { /* 配额满就放弃 */ }
  }

  function limit() {
    var v = parseInt(localStorage.getItem(LIMIT_KEY) || '0', 10);
    return v > 0 ? v : DEFAULT_LIMIT;
  }

  function open() {
    if (cacheObj) return Promise.resolve(cacheObj);
    if (opening) return opening;
    if (!('caches' in window)) return Promise.reject(new Error('不支持 Cache Storage'));
    opening = caches.open(CACHE_NAME).then(function (c) {
      cacheObj = c;
      return c;
    });
    return opening;
  }

  /** 缓存 key：平台~歌曲id~音质 */
  function keyOf(track, quality) {
    var x = (track && track.extras) || {};
    var id = x.songmid || x.hash128 || track.id || '';
    var plat = x.platform || track.sourceId || 'x';
    var q = quality || 'q';
    return BASE + plat + '~' + id + '~' + q;
  }

  function prefixOf(track) {
    var x = (track && track.extras) || {};
    var id = x.songmid || x.hash128 || track.id || '';
    var plat = x.platform || track.sourceId || 'x';
    return BASE + plat + '~' + id + '~';
  }

  function qualityOfKey(k) {
    var i = k.lastIndexOf('~');
    return i >= 0 ? k.slice(i + 1) : '';
  }

  /** 取某条缓存的字节数：优先索引，其次读响应头（不读 body） */
  function sizeOf(c, key) {
    var m = loadIdx()[key];
    if (m && m.size) return Promise.resolve(m.size);
    return c.match(key).then(function (res) {
      if (!res) return 0;
      var len = parseInt(res.headers.get('Content-Length') || '0', 10) || 0;
      if (len) return len;
      return res.blob().then(function (b) { return b.size; });
    }).catch(function () { return 0; });
  }

  // ---------- 读 ----------
  function get(track, quality) {
    var k = keyOf(track, quality);
    return open().then(function (c) { return c.match(k); }).then(function (res) {
      if (!res) return null;
      return res.blob().then(function (blob) {
        var m = loadIdx()[k] || (loadIdx()[k] = {
          size: blob.size, at: Date.now(), quality: quality || '',
          title: track.title || '', artist: track.artist || '', kbps: 0
        });
        m.at = Date.now();
        m.size = blob.size;
        saveIdx();
        return {
          url: URL.createObjectURL(blob), size: blob.size,
          quality: m.quality || quality || '', kbps: m.kbps || 0, cached: true
        };
      });
    }).catch(function () { return null; });
  }

  /** 有缓存就直接返回可播放地址（不看音质，挑最大的那条） */
  function getAny(track) {
    var prefix = prefixOf(track);
    return open().then(function (c) {
      return c.keys().then(function (reqs) {
        var cands = reqs.filter(function (r) { return r.url.indexOf(prefix) === 0; });
        if (!cands.length) return null;
        // 元数据里有大小的优先，挑最大的（一般就是无损那条）
        cands.sort(function (a, b) {
          var ma = loadIdx()[a.url], mb = loadIdx()[b.url];
          return ((mb && mb.size) || 0) - ((ma && ma.size) || 0);
        });
        var target = cands[0].url;
        return c.match(target).then(function (res) {
          if (!res) return null;
          return res.blob().then(function (blob) {
            var map = loadIdx();
            var m = map[target];
            if (!m) {
              m = map[target] = {
                size: blob.size, at: Date.now(), quality: qualityOfKey(target),
                title: track.title || '', artist: track.artist || '', kbps: 0
              };
            }
            m.at = Date.now();
            m.size = blob.size;
            saveIdx();
            return {
              url: URL.createObjectURL(blob), size: blob.size,
              quality: m.quality || qualityOfKey(target), kbps: m.kbps || 0, cached: true
            };
          });
        });
      });
    }).catch(function () { return null; });
  }

  // ---------- 淘汰 ----------
  function evict(c, need) {
    var map = loadIdx();
    var lim = limit();
    return c.keys().then(function (reqs) {
      var all = reqs.map(function (r) { return r.url; });
      return Promise.all(all.map(function (k) {
        return sizeOf(c, k).then(function (s) { return { k: k, s: s }; });
      }));
    }).then(function (items) {
      var total = items.reduce(function (a, b) { return a + b.s; }, 0);
      if (total + need <= lim) return;
      items.sort(function (a, b) {
        return ((map[a.k] && map[a.k].at) || 0) - ((map[b.k] && map[b.k].at) || 0);
      });
      var chain = Promise.resolve();
      var left = total;
      items.forEach(function (it) {
        chain = chain.then(function () {
          if (left + need <= lim) return null;
          left -= it.s;
          delete map[it.k];
          saveIdx();
          return c.delete(it.k).catch(function () {});
        });
      });
      return chain;
    }).catch(function () {});
  }

  // ---------- 写 ----------
  var saving = {};

  /**
   * 后台把整首下载下来存进缓存。
   * @param {object} track
   * @param {string} url   代理地址（同源 /api/proxy?url=...）或原始地址
   * @param {string} quality  'lossless' / '320' / '128'
   * @param {number} kbps
   */
  function save(track, url, quality, kbps) {
    if (!url || /^blob:/i.test(url)) return Promise.resolve(false);
    var k = keyOf(track, quality || 'q');
    if (saving[k]) return saving[k];

    var job = open().then(function (c) {
      return c.match(k).then(function (exist) {
        if (exist) {
          var m0 = loadIdx();
          if (!m0[k]) {
            m0[k] = {
              size: 0, at: Date.now(), quality: quality || '',
              title: track.title || '', artist: track.artist || '', kbps: kbps || 0
            };
            saveIdx();
          }
          return true;
        }
        return persist().then(function () {
          return fetch(url, { cache: 'no-store' });
        }).then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          var len = parseInt(r.headers.get('Content-Length') || '0', 10) || 0;
          if (len && len > MAX_ONE) throw new Error('too big');
          return evict(c, len || 1).then(function () {
            return c.put(k, r);
          }).then(function () {
            return c.match(k);
          }).then(function (res) {
            if (!res) throw new Error('put failed');
            return res.blob();
          }).then(function (blob) {
            if (blob.size > MAX_ONE) {
              return c.delete(k).then(function () { throw new Error('too big'); });
            }
            var map = loadIdx();
            map[k] = {
              size: blob.size, at: Date.now(), quality: quality || '',
              title: track.title || '', artist: track.artist || '', kbps: kbps || 0
            };
            saveIdx();
            return true;
          });
        });
      });
    }).catch(function () { return false; });

    saving[k] = job;
    job.then(function () { delete saving[k]; });
    return job;
  }

  // ---------- 持久化 / 统计 ----------
  function persist() {
    if (!navigator.storage || !navigator.storage.persist) return Promise.resolve(false);
    return navigator.storage.persisted().then(function (yes) {
      if (yes) return true;
      return navigator.storage.persist();
    }).catch(function () { return false; });
  }

  /** 统计以 Cache Storage 为准，元数据只用来补大小 */
  function stats() {
    return open().then(function (c) {
      return c.keys().then(function (reqs) {
        return Promise.all(reqs.map(function (r) {
          return sizeOf(c, r.url).then(function (s) { return { k: r.url, s: s }; });
        }));
      });
    }).then(function (items) {
      var bytes = 0, map = loadIdx(), dirty = false;
      items.forEach(function (it) {
        bytes += it.s;
        if (!map[it.k] && it.s) {
          map[it.k] = { size: it.s, at: 0, quality: qualityOfKey(it.k), title: '', artist: '', kbps: 0 };
          dirty = true;
        }
      });
      if (dirty) saveIdx();
      return { count: items.length, bytes: bytes, limit: limit() };
    }).catch(function () {
      return { count: 0, bytes: 0, limit: limit() };
    });
  }

  function clear() {
    return open().then(function (c) {
      return c.keys().then(function (reqs) {
        var keys = reqs.map(function (r) { return r.url; });
        idx = {};
        saveIdx();
        return Promise.all(keys.map(function (k) { return c.delete(k).catch(function () {}); }))
          .then(function () { return keys.length; });
      });
    }).catch(function () { return 0; });
  }


  /** 已经有字节了（下载产物），直接塞进离线缓存，省一次网络请求 */
  function putBlob(track, blob, quality, kbps) {
    if (!blob || blob.size < 1024) return Promise.resolve(false);
    var k = keyOf(track, quality || 'q');
    return open().then(function (c) {
      return c.match(k).then(function (exist) {
        if (exist) return true;
        return evict(c, blob.size).then(function () {
          return c.put(k, new Response(blob, {
            headers: { 'content-type': blob.type || 'audio/mpeg' }
          }));
        }).then(function () {
          var m = loadIdx();
          m[k] = {
            size: blob.size, at: Date.now(), quality: quality || '',
            title: track.title || '', artist: track.artist || '', kbps: kbps || 0
          };
          saveIdx();
          return true;
        });
      });
    }).catch(function () { return false; });
  }

  function setLimit(bytes) {
    localStorage.setItem(LIMIT_KEY, String(Math.max(0, Math.round(Number(bytes) || 0))));
  }

  window.MT = window.MT || {};
  window.MT.Cache = {
    get: get, getAny: getAny, save: save, putBlob: putBlob,
    stats: stats, clear: clear, setLimit: setLimit, limit: limit,
    DEFAULT_LIMIT: DEFAULT_LIMIT
  };
})();