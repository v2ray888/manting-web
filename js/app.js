/*
 * 慢听 ManTing · Web 主程序
 * 音乐库 / 搜索 / 26 款音效 / 歌单 / 歌词 / 全屏播放 / 划屏切歌 / 音源管理
 */
(function () {
  'use strict';

  var Store = window.MT.Store;
  var Lrc = window.MT.Lrc;
  var Sources = window.MT.Sources;
  var PRESETS = window.MT_PRESETS || [];
  var state = Store.state;
  Store.load();
  Store.loadLyrics();

  // =====================================================================
  // 基础工具
  // =====================================================================
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    var m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return m + ':' + (s < 10 ? '0' + s : s);
  }
  var toastTimer = null;
  function toast(msg, ms) {
    var t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, ms || 2200);
  }

  // ---------- IndexedDB：本地音频文件 ----------
  var DB_NAME = 'manting-files';
  var DB_STORE = 'blobs';
  var dbPromise = null;
  function db() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        var d = req.result;
        if (!d.objectStoreNames.contains(DB_STORE)) d.createObjectStore(DB_STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbPromise;
  }
  function dbPut(key, val) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var tx = d.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).put(val, key);
        tx.oncomplete = function () { res(true); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  function dbGet(key) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var tx = d.transaction(DB_STORE, 'readonly');
        var r = tx.objectStore(DB_STORE).get(key);
        r.onsuccess = function () { res(r.result || null); };
        r.onerror = function () { rej(r.error); };
      });
    });
  }
  function dbDel(key) {
    return db().then(function (d) {
      return new Promise(function (res) {
        var tx = d.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).delete(key);
        tx.oncomplete = function () { res(true); };
      });
    });
  }

  // =====================================================================
  // 运行状态
  // =====================================================================
  var S = {
    tab: 'library',
    libFilter: 'all',
    playlistId: '',
    queue: [],          // Track[]
    queueName: '',
    index: -1,
    playing: false,
    pos: 0,
    dur: 0,
    lyrics: [],
    lyricText: '',
    lyricNote: '',
    lyricOffset: 0,
    lyricIdx: -1,
    showLyrics: false,
    fxOn: state.settings.fxOn !== false,
    presetId: state.settings.presetId || 'smart',
    custom: null,       // 手动调过的参数副本
    searchResults: [],
    searchBusy: false,
    usingRaw: false,
    quality: '',
    kbps: 0,
    failStreak: 0,
    cacheTrack: null,
    cacheSrc: '',
    cacheQuality: '',
    cacheKbps: 0,
    cacheTried: false,
    cacheHit: false,
    listTracks: [],
    curPlId: null,
    listName: '',
    homeLoaded: false
  };

  var A = {
    fx: $('#audio'),
    raw: new Audio()
  };
  A.raw.preload = 'metadata';
  var engine = null;   // 延迟创建
  var currentUrlObj = null;

  function currentAudio() { return S.usingRaw ? A.raw : A.fx; }
  function currentTrack() { return S.queue[S.index] || null; }

  // =====================================================================
  // 音效
  // =====================================================================
  function presetById(id) {
    for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i].id === id) return PRESETS[i];
    return PRESETS[0];
  }

  function activeParams() {
    if (S.custom) return S.custom;
    return presetById(S.presetId);
  }

  function ensureEngine() {
    if (engine) return engine;
    if (!window.MT.AudioEngine) return null;
    engine = new window.MT.AudioEngine();
    engine.attach(A.fx);
    engine.setVolume(state.settings.volume == null ? 0.85 : state.settings.volume);
    return engine;
  }

  function pushFx() {
    if (S.usingRaw) return;
    var e = ensureEngine();
    if (!e) return;
    e.ensure();
    if (S.fxOn) e.apply(activeParams());
    else e.bypass();
    renderFxLabels();
  }

  function setPreset(id, opts) {
    S.presetId = id;
    S.custom = null;
    state.settings.presetId = id;
    Store.save();
    if (!S.fxOn) { S.fxOn = true; state.settings.fxOn = true; Store.save(); }
    pushFx();
    renderPresets();
    renderAdv();
    renderEq();
    if (!opts || !opts.silent) toast('音效 · ' + presetById(id).name);
  }

  // =====================================================================
  // 库数据
  // =====================================================================
  var localTracks = [];   // 由 state.library 持久化（含 localId / 直链）

  function allLocal() { return state.library || (state.library = []); }

  function isFav(t) { return state.favorites.some(function (x) { return x.id === t.id; }); }

  function saveLib() { Store.save(); renderLibrary(); }

  function filteredTracks() {
    if (S.libFilter === 'fav') return state.favorites;
    if (S.libFilter === 'recent') return state.recents.map(function (r) { return r.track; }).filter(Boolean);
    if (S.libFilter === 'playlist') {
      var pl = state.playlists.filter(function (p) { return p.id === S.playlistId; })[0];
      return pl ? pl.tracks : [];
    }
    return allLocal();
  }

  function addRecent(track) {
    state.recents = state.recents.filter(function (r) { return r.track && r.track.id !== track.id; });
    state.recents.unshift({ track: track, at: Date.now() });
    if (state.recents.length > 100) state.recents.length = 100;
    Store.save();
  }

  // =====================================================================
  // 渲染：库
  // =====================================================================
  function trackRow(t, idx, ctx) {
    var cover = t.cover ? 'style="background-image:url(\'' + esc(t.cover) + '\')"' : '';
    var tag = t.kind === 'local' ? '<span class="t-tag">本地</span>'
      : (t.quality === 'flac' ? '<span class="t-tag">无损</span>' : '');
    var sub = [t.artist, t.album].filter(Boolean).join(' · ') || (t.kind === 'local' ? '本地文件' : t.sourceName || '在线');
    var playing = currentTrack() && currentTrack().id === t.id && S.playing;
    return '<div class="track' + (playing ? ' playing' : '') + '" data-idx="' + idx + '" data-ctx="' + ctx + '" data-id="' + esc(t.id) + '">' +
      '<div class="t-cover" ' + cover + '>' + (t.cover ? '' : '♪') + '</div>' +
      '<div class="t-meta"><div class="t-title">' + esc(t.title) + tag + '</div>' +
      '<div class="t-sub">' + esc(sub) + '</div></div>' +
      '<button class="t-more" data-more="' + idx + '">⋯</button></div>';
  }

  function renderLibrary() {
    var list = filteredTracks();
    $('#cntAll').textContent = allLocal().length;
    $('#cntFav').textContent = state.favorites.length;
    $('#cntRecent').textContent = state.recents.length;

    var el = $('#trackList');
    if (!list.length) {
      el.innerHTML = '';
      $('#libHint').hidden = false;
    } else {
      $('#libHint').hidden = true;
      el.innerHTML = list.map(function (t, i) { return trackRow(t, i, 'lib'); }).join('');
    }
    $$('#libFilter .chip, .entry').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-filter') === S.libFilter);
    });
    renderPlaylists();
    renderMini();
  }

  function renderPlaylists() {
    var el = $('#playlistList');
    if (!state.playlists.length) {
      el.innerHTML = '<p class="hint" style="margin:4px 2px">还没有歌单，新建一个来整理喜欢的歌。</p>';
      return;
    }
    el.innerHTML = state.playlists.map(function (p) {
      return '<button class="pl-item" data-pl="' + esc(p.id) + '">' +
        '<span class="pl-ico">♪</span><span class="pl-meta">' +
        '<span class="pl-name">' + esc(p.name) + '</span>' +
        '<span class="pl-count">' + p.tracks.length + ' 首</span></span>' +
        '<span class="pl-count">›</span></button>';
    }).join('');
  }

  // =====================================================================
  // 首页：排行榜歌单 / 风格歌单
  // =====================================================================
  // 内置静态歌单（data/*.json），不依赖接口，永远排在精选最前面
  S.staticPls = [
    { id: 'static:pop',   name: '流行热歌 100', cover: '', count: 100, tint: ['#FF6A5C', '#FFB36B'] },
    { id: 'static:dj',    name: '车载 DJ 100',  cover: '', count: 100, tint: ['#7B5CFF', '#2BD6FF'] },
    { id: 'static:folk',  name: '民谣 100',     cover: '', count: 100, tint: ['#8FBF6A', '#D9C07A'] },
    { id: 'static:canto', name: '粤语经典 100', cover: '', count: 100, tint: ['#3F5F8F', '#8FB4D9'] },
    { id: 'static:hifi',  name: '经典试音 100', cover: '', count: 100, tint: ['#B08A28', '#E4D2A0'] },
    { id: 'static:edm',   name: '当下电音 100', cover: '', count: 100, tint: ['#1F8F79', '#6EE7C8'] }
  ];

  var HOME_KEY = 'manting.home.v2';
  var HOME_FRESH = 6 * 3600 * 1000;   // 6 小时内直接吃缓存，不再打扰接口
  // 分类从 10 个扩到 20 个：语言、风格、场景各占一段
  var GENRES = [
    '华语', '欧美', '粤语', '日语', '韩语',
    '流行', '摇滚', '民谣', '电子', '说唱',
    'R&B/Soul', '古风', '轻音乐', '爵士', '古典',
    '夜晚', '学习', '驾车', '运动', '治愈'
  ];

  function readHomeCache() {
    try {
      var o = JSON.parse(localStorage.getItem(HOME_KEY) || 'null');
      if (o && ((o.ranks && o.ranks.length) || (o.genres && o.genres.length) || (o.featured && o.featured.length))) return o;
    } catch (e) { /* 忽略 */ }
    return null;
  }

  function writeHomeCache(data) {
    try {
      localStorage.setItem(HOME_KEY, JSON.stringify({
        at: Date.now(),
        ranks: data.ranks || [],
        genres: data.genres || [],
        featured: data.featured || []
      }));
    } catch (e) { /* 配额满忽略 */ }
  }

  function railCard(item, kind) {
    var cover = item.cover ? 'style="background-image:url(\'' + item.cover + '\')"'
      : (item.tint ? 'style="background-image:linear-gradient(135deg,' + item.tint[0] + ',' + item.tint[1] + ')"' : '');
    var sub = kind === 'rank' ? (item.update || '')
      : (item.count ? item.count + ' 首' : '');
    return '<button class="rail-card" data-' + (kind === 'rank' ? 'rank' : 'pl') + '="' + esc(item.id) + '" data-name="' + esc(item.name) + '">' +
      '<div class="rc-cover" ' + cover + '></div>' +
      '<div class="rc-name">' + esc(item.name) + '</div>' +
      '<div class="rc-sub">' + esc(sub) + '</div></button>';
  }

  function renderHomeRails(data) {
    var feat = data.featured || [];
    var rank = data.ranks || [];
    var genres = data.genres || [];
    // 内置歌单排最前
    if (S.staticPls && S.staticPls.length) {
      var have = {};
      feat.forEach(function (x) { have[String(x.id)] = 1; });
      var front = S.staticPls.filter(function (x) { return !have[String(x.id)]; });
      if (front.length) feat = front.concat(feat);
    }
    var fEl = $('#featuredRail');
    if (fEl) {
      fEl.innerHTML = feat.length
        ? feat.map(function (x) { return railCard(x, 'genre'); }).join('')
        : '<div class="rail-loading">精选还没加载出来，点刷新重试</div>';
    }
    $('#rankRail').innerHTML = rank.length
      ? rank.map(function (x) { return railCard(x, 'rank'); }).join('')
      : '<div class="rail-loading">榜单没加载出来，点刷新重试</div>';
    $('#genreRail').innerHTML = genres.length
      ? genres.map(function (x) { return railCard(x, 'genre'); }).join('')
      : '<div class="rail-loading">风格歌单没加载出来，点刷新重试</div>';
  }

  function loadHome(force) {
    if (S.homeLoaded && !force) return;
    S.homeLoaded = true;

    var cache = readHomeCache();
    var ranks = (cache && cache.ranks) || [];
    var genres = (cache && cache.genres) || [];
    var featured = (cache && cache.featured) || [];

    var frame = 0, painted = false;
    function paint() {
      if (frame) return;
      frame = requestAnimationFrame(function () {
        frame = 0;
        if (!ranks.length && !genres.length && !featured.length) return;
        painted = true;
        renderHomeRails({ ranks: ranks, genres: genres, featured: featured });
      });
    }

    if (cache) {
      paint();
      // 缓存还新鲜就不再请求，弱网下也不折腾
      if (!force && Date.now() - (cache.at || 0) < HOME_FRESH) return;
    } else {
      var r0 = $('#rankRail'), g0 = $('#genreRail'), f0 = $('#featuredRail');
      if (f0) f0.innerHTML = '<div class="rail-loading">加载中…</div>';
      if (r0) r0.innerHTML = '<div class="rail-loading">加载中…</div>';
      if (g0) g0.innerHTML = '<div class="rail-loading">加载中…</div>';
    }

    var pending = 0, gotAny = false, wrote = false;
    function finishOne(ok) {
      pending--;
      if (ok) gotAny = true;
      if (pending > 0) return;
      if (gotAny) {
        writeHomeCache({ ranks: ranks, genres: genres, featured: featured });
        wrote = true;
      } else if (!painted) {
        renderHomeRails({ ranks: [], genres: [], featured: [] });
      }
    }

    // 编辑精选：一次拿 24 个，首页展示 12 个
    pending++;
    Sources.featuredPlaylists(24).then(function (l) {
      if (l && l.length) { featured = l.slice(0, 12); paint(); }
      finishOne(!!(l && l.length));
    }).catch(function () { finishOne(false); });

    // 排行榜
    pending++;
    Sources.topLists().then(function (l) {
      if (l && l.length) { ranks = l.slice(0, 12); paint(); }
      finishOne(!!(l && l.length));
    }).catch(function () { finishOne(false); });

    // 20 个分类分批发，避免一下打出 20 个请求
    var queue = GENRES.slice();
    function pump() {
      if (!queue.length) return;
      var batch = queue.splice(0, 5);
      batch.forEach(function (cat) {
        pending++;
        Sources.genrePlaylists(cat, 2).then(function (list) {
          (list || []).forEach(function (x) {
            if (genres.length < 48 && !genres.some(function (g) { return g.id === x.id; })) genres.push(x);
          });
          if (list && list.length) paint();
          finishOne(!!(list && list.length));
        }).catch(function () { finishOne(false); });
      });
      if (queue.length) setTimeout(pump, 280);
    }
    pump();

    // 兜底：8 秒还没画出任何东西，提示一下并重试榜单
    setTimeout(function () {
      if (painted || wrote) return;
      var r = $('#rankRail');
      if (r && /加载中/.test(r.textContent)) {
        r.innerHTML = '<div class="rail-loading">网络有点慢，正在重试…</div>';
        Sources.topLists().then(function (l) {
          ranks = (l || []).slice(0, 12);
          paint();
        }).catch(function () {
          if (!painted) renderHomeRails({ ranks: [], genres: [], featured: [] });
        });
      }
    }, 8000);
  }

  // 打开歌单（榜单也是官方歌单）
  // ---------- 歌单曲目缓存：点开过的歌单存本地，下次秒开、断网也能看 ----------
  var PL_KEY = 'manting.pl.v2.';   // v2：存的是完整曲目，旧的 10 首预览缓存直接作废
  var PL_TTL = 12 * 3600 * 1000;
  var PL_MAX = 40;

  // 清掉 v1 留下的「只有 10 首预览」的歌单缓存
  (function dropOldPlCache() {
    try {
      var dead = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf('manting.pl.') === 0 && k.indexOf('manting.pl.v2.') !== 0) dead.push(k);
      }
      dead.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) { /* 忽略 */ }
  })();

  function readPl(id) {
    try {
      var o = JSON.parse(localStorage.getItem(PL_KEY + id) || 'null');
      if (o && o.tracks && o.tracks.length) return o;
    } catch (e) { /* 忽略 */ }
    return null;
  }

  function prunePl() {
    var keys = [];
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (!k || k.indexOf(PL_KEY) !== 0) continue;
      var at = 0;
      try { at = (JSON.parse(localStorage.getItem(k)) || {}).at || 0; } catch (e) { /* 忽略 */ }
      keys.push({ k: k, at: at });
    }
    if (keys.length <= PL_MAX) return;
    keys.sort(function (a, b) { return a.at - b.at; });
    keys.slice(0, keys.length - PL_MAX).forEach(function (x) {
      try { localStorage.removeItem(x.k); } catch (e) { /* 忽略 */ }
    });
  }

  function writePl(id, pl) {
    var rec = { at: Date.now(), name: pl.name || '', cover: pl.cover || '', tracks: pl.tracks || [] };
    var raw = JSON.stringify(rec);
    try {
      localStorage.setItem(PL_KEY + id, raw);
    } catch (e) {
      // 配额满了先清掉最旧的几个歌单再试
      prunePl();
      try { localStorage.setItem(PL_KEY + id, raw); } catch (e2) { return; }
    }
    prunePl();
  }

  function openPlaylist(id, name) {
    S.listName = name || '歌单';
    S.curPlId = String(id);
    $('#listTitle').textContent = S.listName;
    showView('playlist');

    function paint(pl, fromCache) {
      if (S.curPlId !== String(id)) return;
      S.listTracks = pl.tracks || [];
      $('#listTitle').textContent = pl.name || S.listName;
      $('#listSub').textContent = S.listTracks.length + ' 首 · ' + (fromCache ? '已缓存' : '网易云歌单');
      $('#listTracks').innerHTML = S.listTracks.map(function (t, i) {
        return trackRow(t, i, 'list');
      }).join('');
      if (!S.listTracks.length) $('#listSub').textContent = '这个歌单暂时取不到曲目';
    }

    var cached = readPl(id);
    if (cached) {
      paint(cached, true);
      if (Date.now() - (cached.at || 0) < PL_TTL) return;   // 12 小时内直接用缓存
    } else {
      $('#listSub').textContent = '加载曲目…';
      $('#listTracks').innerHTML = '';
    }

    Sources.playlistDetail(id).then(function (pl) {
      paint(pl, false);
      writePl(id, pl);
    }).catch(function (e) {
      if (!cached && S.curPlId === String(id)) {
        $('#listSub').textContent = '加载失败：' + (e.message || e);
      }
    });
  }

  // =====================================================================
  // 渲染：搜索
  // =====================================================================
  function renderSearch() {
    var el = $('#searchList');
    if (S.searchBusy) { el.innerHTML = '<p class="hint">搜索中…</p>'; return; }
    if (!S.searchResults.length) { el.innerHTML = ''; return; }
    el.innerHTML = S.searchResults.map(function (t, i) { return trackRow(t, i, 'search'); }).join('');
  }

  // =====================================================================
  // 渲染：音效
  // =====================================================================
  var GROUP_LABEL = { FEATURED: '精选', STYLE: '风格', CAR: '车机音效' };

  function renderPresets() {
    var groups = {};
    PRESETS.forEach(function (p) { (groups[p.group] = groups[p.group] || []).push(p); });
    var html = '';
    ['FEATURED', 'STYLE', 'CAR'].forEach(function (g) {
      if (!groups[g]) return;
      html += '<div class="fx-group-title">' + (GROUP_LABEL[g] || g) + '</div><div class="preset-grid">';
      groups[g].forEach(function (p) {
        var tint = p.tint ? '#' + p.tint.replace(/^0x/, '').slice(2) : '#c6f24e';
        html += '<button class="preset' + (S.presetId === p.id && !S.custom ? ' on' : '') + '" data-preset="' + p.id + '" style="--tint:' + tint + '">' +
          '<span class="p-name">' + esc(p.name) + '</span>' +
          '<span class="p-sub">' + esc(p.subtitle) + '</span></button>';
      });
      html += '</div>';
    });
    $('#presetGroups').innerHTML = html;
  }

  var EQ_LABEL = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
  function renderEq() {
    var p = activeParams();
    var eq = (p && p.eq) || [];
    var html = '';
    for (var i = 0; i < 10; i++) {
      var v = eq[i] || 0;
      html += '<div class="eq-item"><input type="range" min="-10" max="10" step="0.5" value="' + v + '" data-eq="' + i + '">' +
        '<span class="eq-val" data-eqv="' + i + '">' + (v > 0 ? '+' : '') + v.toFixed(1) + '</span>' +
        '<span class="eq-lb">' + EQ_LABEL[i] + '</span></div>';
    }
    $('#eqGrid').innerHTML = html;
  }

  var ADV = [
    { key: 'bassBoost', name: '低频', min: 0, max: 1, step: 0.01, mul: 100, unit: '%' },
    { key: 'clarity', name: '人声清晰', min: 0, max: 1, step: 0.01, mul: 100, unit: '%' },
    { key: 'width', name: '声场宽度', min: 0, max: 1, step: 0.01, mul: 100, unit: '%' },
    { key: 'surround', name: '环绕', min: 0, max: 1, step: 0.01, mul: 100, unit: '%' },
    { key: 'reverb', name: '混响量', min: 0, max: 1, step: 0.01, mul: 100, unit: '%' },
    { key: 'reverbSize', name: '空间大小', min: 0.1, max: 1, step: 0.01, mul: 100, unit: '%' },
    { key: 'compressor', name: '动态压缩', min: 0, max: 1, step: 0.01, mul: 100, unit: '%' },
    { key: 'loudness', name: '等响补偿', min: 0, max: 1, step: 0.01, mul: 100, unit: '%' },
    { key: 'warmth', name: '暖度', min: 0, max: 1, step: 0.01, mul: 100, unit: '%' },
    { key: 'gainDb', name: '增益', min: -6, max: 9, step: 0.5, mul: 1, unit: 'dB' }
  ];
  function renderAdv() {
    var p = activeParams() || {};
    $('#advParams').innerHTML = ADV.map(function (a) {
      var v = p[a.key] == null ? 0 : p[a.key];
      var disp = (v * a.mul).toFixed(a.unit === 'dB' ? 1 : 0) + a.unit;
      return '<div class="adv-row"><span class="adv-name">' + a.name + '</span>' +
        '<input type="range" min="' + a.min + '" max="' + a.max + '" step="' + a.step + '" value="' + v + '" data-adv="' + a.key + '">' +
        '<span class="adv-val" data-advv="' + a.key + '">' + disp + '</span></div>';
    }).join('');
  }

  function renderFxLabels() {
    var p = activeParams() || {};
    $('#fxNowName').textContent = (S.custom ? '自定义 · 基于 ' : '') + (presetById(S.presetId).name);
    $('#fxNowSub').textContent = S.fxOn ? (S.custom ? '已手动调整参数' : presetById(S.presetId).subtitle) : '音效已关闭';
    $('#btnFxToggle').textContent = S.fxOn ? '音效开' : '音效关';
    var t = currentTrack();
    $('#pmFx').textContent = '音效 · ' + (S.fxOn ? presetById(S.presetId).name : '关闭') + (S.usingRaw ? '（无代理，音效不可用）' : '');
  }

  function editableParams() {
    var p = activeParams();
    if (!S.custom) S.custom = JSON.parse(JSON.stringify(p));
    return S.custom;
  }

  // =====================================================================
  // 渲染：音源
  // =====================================================================
  function renderSources() {
    var list = Sources.allSources();
    var active = state.activeSourceId || (list[0] && list[0].id);
    $('#srcChip').textContent = (Sources.findSource(active) || {}).name || '音源';
    var html = list.map(function (s) {
      var on = s.id === active;
      return '<div class="source' + (on ? ' on' : '') + '" data-src="' + esc(s.id) + '">' +
        '<span class="s-ico">' + (s.builtin ? '◉' : '⌁') + '</span>' +
        '<span class="s-meta"><span class="s-name">' + esc(s.name) + '</span>' +
        '<span class="s-desc">' + esc(s.desc || (s.type === 'js' ? '洛雪脚本音源' : 'JSON 模板音源')) + '</span></span>' +
        (s.builtin ? '' : '<button class="s-del" data-del="' + esc(s.id) + '">删除</button>') + '</div>';
    }).join('');
    $('#sourceList').innerHTML = html;
  }

  // =====================================================================
  // 渲染：迷你条 / 播放页
  // =====================================================================
  function renderMini() {
    var t = currentTrack();
    if (!t) {
      $('#miniTitle').textContent = '未在播放';
      $('#miniSub').textContent = '选择一首歌开始';
      $('#miniCover').style.backgroundImage = '';
      $('#miniPlay').textContent = '▶';
      return;
    }
    $('#miniTitle').textContent = t.title || '—';
    $('#miniSub').textContent = [t.artist, t.sourceName].filter(Boolean).join(' · ') || '—';
    $('#miniCover').style.backgroundImage = t.cover ? 'url("' + t.cover + '")' : '';
    $('#miniPlay').textContent = S.playing ? '❚❚' : '▶';
  }

  var QUALITY_LABEL = { lossless: 'FLAC 无损', '320': '320K', '128': '128K', low: '低码率' };
  function renderPlayer() {
    var t = currentTrack();
    var cover = $('#playerCover'), bg = $('#playerBg');
    if (t) {
      $('#pmTitle').textContent = t.title || '—';
      $('#pmSub').textContent = [t.artist, t.album].filter(Boolean).join(' · ') || t.sourceName || '';
      var ql = t.kind === 'local' ? '本地' : (QUALITY_LABEL[S.quality] || '');
      $('#playerSrc').textContent = (t.kind === 'local' ? '本地音乐' : (t.sourceName || '在线音源')) + (ql ? ' · ' + ql : '');
      cover.style.backgroundImage = t.cover ? 'url("' + t.cover + '")' : '';
      cover.textContent = t.cover ? '' : '♪';
      bg.style.backgroundImage = t.cover ? 'url("' + t.cover + '")' : '';
    }
    $('#btnPlay').textContent = S.playing ? '❚❚' : '▶';
    $('#posDur').textContent = fmtTime(S.dur);
    renderMini();
    renderFxLabels();
    $('#btnShuffle').classList.toggle('on', state.settings.shuffle === true);
    $('#btnRepeat').classList.toggle('on', state.settings.repeatMode === 'one');
    syncAwake();
  }

  // 通知原生壳：播放中要拉起前台服务 + 唤醒锁，否则息屏后 JS 会被冻结
  var lastAwake = null;
  function syncAwake() {
    var on = !!S.playing;
    if (on === lastAwake) return;
    lastAwake = on;
    try {
      if (window.AndroidBridge && AndroidBridge.keepAwake) AndroidBridge.keepAwake(on);
    } catch (e) {}
  }

  function renderLyric() {
    var box = $('#lyricScroll');
    var note = $('#lyricNote');
    if (!S.lyricText) {
      box.innerHTML = '<div class="lyric-line cur">暂无歌词</div>';
      note.textContent = S.lyricNote || '歌词';
      return;
    }
    if (!S.lyrics.length) {
      // 纯文本歌词：逐行显示，不打轴
      box.innerHTML = '<div class="lyric-inner">' + Lrc.plain(S.lyricText).map(function (l) {
        return '<div class="lyric-line">' + esc(l) + '</div>';
      }).join('') + '</div>';
      note.textContent = S.lyricNote || '歌词（无时间轴）';
      return;
    }
    box.innerHTML = '<div class="lyric-inner">' + S.lyrics.map(function (l, i) {
      return '<div class="lyric-line" data-li="' + i + '">' + esc(l.text) + '</div>';
    }).join('') + '</div>';
    note.textContent = S.lyricNote || '滚动歌词';
    S.lyricIdx = -1;
    // 等布局完成再定位，否则容器高度为 0 会算错偏移
    setTimeout(function () { syncLyric(true); }, 60);
  }

  function syncLyric(force) {
    if (!S.lyrics.length || !S.showLyrics) return;
    var ms = S.pos * 1000 + S.lyricOffset * 1000;
    var i = Lrc.indexAt(S.lyrics, ms);
    if (i === S.lyricIdx && !force) return;
    S.lyricIdx = i;
    var box = $('#lyricScroll');
    var inner = $('.lyric-inner', box);
    if (!inner) return;
    var lines = $$('.lyric-line', inner);
    lines.forEach(function (el, k) { el.classList.toggle('cur', k === i); });
    if (i >= 0 && lines[i]) {
      var h = box.clientHeight;
      var top = lines[i].offsetTop + lines[i].offsetHeight / 2;
      inner.style.transform = 'translateY(' + (h / 2 - top) + 'px)';
    }
  }

  // =====================================================================
  // 播放核心
  // =====================================================================
  function proxify(url) {
    var p = (state.settings.proxy || '/api/proxy').trim();
    if (!p) return url;
    return p + (p.indexOf('?') >= 0 ? '&' : '?') + 'url=' + encodeURIComponent(url);
  }

  function needResolve(track) {
    if (!track || track.kind === 'local') return false;
    if (track.sourceId && Sources.findSource(track.sourceId)) {
      var src = Sources.findSource(track.sourceId);
      if (src.type === 'js' || src.type === 'template') return true;
      if (src.type === 'builtin' && (src.id === 'kw' || src.id === 'wyx')) return true;
    }
    return false;
  }

  function releaseUrl() {
    if (currentUrlObj) { URL.revokeObjectURL(currentUrlObj); currentUrlObj = null; }
  }

  function stopAll() {
    A.fx.pause(); A.raw.pause();
  }

  function playTrack(track, list, index) {
    if (!track) return;
    if (list) { S.queue = list.slice(); S.index = index == null ? list.indexOf(track) : index; }
    else if (S.index < 0) { S.queue = [track]; S.index = 0; }

    var token = ++playToken;
    renderPlayer();
    setLoading(true);

    var timed = new Promise(function (_, rej) {
      setTimeout(function () { rej(new Error('解析超时')); }, 12000);
    });
    Promise.race([resolveUrl(track), timed]).then(function (r) {
      if (token !== playToken) return;
      setLoading(false);
      if (!r || !r.url) { toast('这首暂无可用音源，换一首试试'); return; }
      if (!playableUrl(r.url)) { skipBroken(); return; }
      startPlayback(track, r, token);
    }).catch(function (e) {
      if (token !== playToken) return;
      setLoading(false);
      if (e && e.message && /本地文件/.test(e.message)) {
        toast(e.message, 3200);
        return;
      }
      skipBroken();
    });
  }

  var playToken = 0;

  // 有些源会把分享短链当音频地址返回，这种直接判死，别喂给 audio
  var SHORT_LINK_HOSTS = ['goo.gl', 't.cn', 'bit.ly', 'dwz.cn', 'url.cn', 'suo.im', 'sourl.cn', 'xhslink.com'];

  function playableUrl(url) {
    var u = String(url || '');
    if (/^(blob|data):/i.test(u)) return true;
    // 走代理时是 /api/proxy?url=<真实地址>，要判断真实地址的域名
    var m = /[?&]url=([^&]+)/.exec(u);
    var target = m ? decodeURIComponent(m[1]) : u;
    if (target.charAt(0) === '/' ) return true;
    if (!/^https?:\/\//i.test(target)) return false;
    var host = '';
    try { host = new URL(target, location.href).hostname.toLowerCase(); } catch (e) { return false; }
    if (!host) return false;
    return SHORT_LINK_HOSTS.indexOf(host) < 0;
  }

  function resolveUrl(track) {
    if (track.kind === 'local') {
      return dbGet(track.localId).then(function (blob) {
        if (!blob) throw new Error('本地文件已丢失，请重新导入');
        releaseUrl();
        currentUrlObj = URL.createObjectURL(blob);
        return { url: currentUrlObj, canFx: true, quality: 'lossless' };
      });
    }
    // 先看离线缓存，命中就直接本地播放，不碰网络
    if (window.MT && MT.Cache && track.kind === 'online') {
      return MT.Cache.getAny(track).then(function (hit) {
        if (hit) {
          releaseUrl();
          currentUrlObj = hit.url;
          return { url: hit.url, canFx: true, quality: hit.quality, kbps: hit.kbps, cached: true };
        }
        return resolveOnline(track);
      }, function () { return resolveOnline(track); });
    }
    return resolveOnline(track);
  }

  // 有些音源 CDN 自带 CORS（实测网易 music.126.net 返回 access-control-allow-origin: *），
  // 这种就直接连、不绕 Cloudflare 代理——国内节点，快好几倍，音效也照样能用。
  var DIRECT_HOSTS = [
    'music.126.net', '126.net', 'music.163.com',
    'itunes.apple.com', 'apple.com',
    'ccmixter.org', 'audius.co', 'kxwa.top'
  ];
  // 直连失败的域名冷却 30 分钟：期间直接走代理，不再每首都先失败一次
  var DIRECT_COOLDOWN = 10 * 60 * 1000;
  function directBadHosts() {
    try {
      var raw = JSON.parse(localStorage.getItem('mt.direct.bad') || '[]');
      var now = Date.now(), out = [];
      raw.forEach(function (x) {
        if (typeof x === 'string') out.push({ h: x, t: now });
        else if (x && x.h && now - (x.t || 0) < DIRECT_COOLDOWN) out.push(x);
      });
      return out;
    } catch (e) { return []; }
  }
  function markDirectBad(url) {
    try {
      var h = new URL(url, location.href).hostname.toLowerCase();
      var a = directBadHosts().filter(function (x) { return x.h !== h; });
      a.push({ h: h, t: Date.now() });
      if (a.length > 20) a.shift();
      localStorage.setItem('mt.direct.bad', JSON.stringify(a));
    } catch (e) {}
  }
  function canDirect(url) {
    try {
      var h = new URL(url, location.href).hostname.toLowerCase();
      if (directBadHosts().some(function (x) { return x.h === h; })) return false;
      return DIRECT_HOSTS.some(function (d) { return h === d || h.endsWith('.' + d); });
    } catch (e) { return false; }
  }
  // 通道状态 & 一键测速（设置面板用）
  function netStatusHtml() {
    var off = state.settings.direct === false;
    var bad = directBadHosts();
    var now = Date.now();
    var out = ['通道：<b>' + (off ? '全部走代理' : '直连优先') + '</b>'];
    if (bad.length) {
      out.push('直连冷却中：' + bad.map(function (x) {
        var left = Math.max(0, Math.ceil((DIRECT_COOLDOWN - (now - (x.t || now))) / 60000));
        return x.h + '（' + left + ' 分钟）';
      }).join('、'));
    }
    if (S.directMode != null) out.push('正在播：' + (S.directMode ? '直连' : '代理'));
    return out.join('<br>');
  }

  function timeOne(url) {
    return new Promise(function (res) {
      var t0 = Date.now();
      var ctrl = window.AbortController ? new AbortController() : null;
      var done = false;
      var to = setTimeout(function () { if (!done) { done = true; if (ctrl) try { ctrl.abort(); } catch (e) {} res(-1); } }, 6000);
      fetch(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-1' },
        cache: 'no-store',
        signal: ctrl ? ctrl.signal : undefined
      }).then(function (r) { return r.arrayBuffer(); }).then(function () {
        if (done) return;
        done = true; clearTimeout(to); res(Date.now() - t0);
      }).catch(function () {
        if (done) return;
        done = true; clearTimeout(to); res(-1);
      });
    });
  }

  function diagChannel() {
    var u = S.realUrl || '';
    if (!u || !/^https?:/i.test(u)) {
      return Promise.resolve('先播一首在线歌曲，再点这里测（需要真实音频地址）');
    }
    return Promise.all([timeOne(httpsify(u)), timeOne(proxify(u))]).then(function (r) {
      var d = r[0], p = r[1];
      function f(x) { return x < 0 ? '失败' : x + ' ms'; }
      var verdict;
      if (d > 0 && p < 0) verdict = '直连通、代理不通 → 必须开直连';
      else if (d < 0 && p > 0) verdict = '直连不通 → 建议关掉直连走代理';
      else if (d > 0 && p > 0) verdict = d < p * 0.8 ? '直连明显更快 → 建议开着' : (p < d * 0.8 ? '代理更快 → 可以关掉直连' : '两者差不多');
      else verdict = '两条都不通，先检查手机网络';
      return '直连 ' + f(d) + ' · 代理 ' + f(p) + '<br>' + verdict;
    });
  }

  // https 页面里加载 http 音频会被当混合内容拦掉，能升就升
  function httpsify(url) {
    var u = String(url || '');
    return /^http:\/\//i.test(u) ? 'https://' + u.slice(7) : u;
  }

  function resolveOnline(track) {
    var p = (state.settings.proxy || '/api/proxy').trim();
    var rawUrl = track.url || '';
    var chain;
    if (needResolve(track) || !rawUrl) {
      chain = Sources.resolve(track.sourceId, track).then(function (r) {
        if (!r || !r.url) throw new Error('音源没有返回地址');
        return { url: r.url, quality: r.quality || '', kbps: r.kbps || 0, via: r.via || '' };
      });
    } else {
      chain = Promise.resolve({ url: rawUrl });
    }
    return chain.then(function (o) {
      var url = o.url;
      var isHttp = /^https?:/i.test(url);
      // 直连优先：省掉一圈国际回源，首字节快很多
      if (isHttp && state.settings.direct !== false && canDirect(url)) {
        return { url: httpsify(url), canFx: true, real: url, quality: o.quality, kbps: o.kbps, direct: true };
      }
      if (isHttp && p) return { url: proxify(url), canFx: true, real: url, quality: o.quality, kbps: o.kbps };
      if (isHttp && !p) {
        toast('未配置代理：可直接播放但音效无效', 3200);
        return { url: url, canFx: false, real: url, quality: o.quality, kbps: o.kbps };
      }
      return { url: url, canFx: true, quality: o.quality, kbps: o.kbps };
    });
  }

  // ---------- 后台 / 息屏续播守护 ----------
  // 息屏后浏览器可能拒绝 play()（NotAllowedError）或把定时器节流到分钟级，
  // 于是"播完一首就停住"。策略：失败都记 pending，等回前台、用户一碰、或心跳再续播。
  function retryPlaySoon(el, token, ms) {
    setTimeout(function () {
      if (token != null && token !== playToken) return;
      if (!S.playing) return;
      if (!el.paused) return;
      el.play().catch(function () { S.pendingAuto = true; });
    }, ms);
  }

  var resumeHooked = false;
  function hookResume() {
    if (resumeHooked) return;
    resumeHooked = true;
    var fire = function () { resumeIfPending(); };
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      // 息屏可能把 AudioContext 挂起：回来先唤醒，否则"在放但没声"
      try {
        if (S.playing) {
          var e = ensureEngine();
          if (e && e.ctx && e.ctx.state !== 'running' && e.ctx.resume) e.ctx.resume();
        }
      } catch (_) {}
      resumeIfPending();
      renderPlayer();
    });
    ['pointerdown', 'touchstart', 'keydown', 'click'].forEach(function (ev) {
      document.addEventListener(ev, fire, true);
    });
    // 心跳：后台被节流到 1 分钟一次也没关系，能救回来就行
    setInterval(function () {
      resumeIfPending();
      var el = currentAudio();
      if (!el) return;
      if (el.ended && S.playing) {
        var now = Date.now();
        if (now - (S.lastEndAt || 0) > 3000) { S.lastEndAt = now; next(true); }
      }
    }, 2000);
  }

  function resumeIfPending() {
    if (!S.pendingAuto || !S.playing) return;
    var el = currentAudio();
    if (!el) return;
    if (!el.paused) { S.pendingAuto = false; return; }
    if (!el.getAttribute('src')) return;
    el.play().then(function () { S.pendingAuto = false; renderPlayer(); }).catch(function () {});
  }

  // 起播看门狗：直连卡住（连上了但数据不来）是不会触发 error 的，只能靠这个兜
  function armStartWatch(el, token) {
    if (S.watchT) clearTimeout(S.watchT);
    if (!S.directMode) return;   // 只看直连：代理本身慢，别把正常加载误判成卡死
    S.watchT = setTimeout(function () {
      if (token !== playToken) return;
      if (!S.playing) return;
      if (el !== currentAudio()) return;
      if (el.currentTime > 0.4 || el.readyState >= 3) return;    // 已经出声了
      var pr = (state.settings.proxy || '/api/proxy').trim();
      if (S.directMode && !S.proxyFallback && S.realUrl && /^https?:/i.test(S.realUrl) && pr) {
        S.proxyFallback = true;
        markDirectBad(S.realUrl);
        startPlayback(currentTrack(), {
          url: proxify(S.realUrl), canFx: true, real: S.realUrl,
          quality: S.quality, kbps: S.kbps
        }, playToken);
        return;
      }
      skipBroken(true);
    }, 3500);
  }

  function startPlayback(track, r, token) {
    S.quality = r.quality || (track.kind === 'local' ? 'lossless' : '');
    S.kbps = r.kbps || 0;
    // 供「听满 30 秒自动缓存」使用：保存的是经代理的地址，缓存命中时不再重复存
    S.cacheTrack = r.cached ? null : track;
    S.cacheSrc = r.cached ? '' : (r.url || '');
    S.cacheQuality = S.quality;
    S.cacheKbps = S.kbps;
    S.cacheTried = false;
    S.cacheHit = !!r.cached;
    // 直连状态：出问题时好退回代理
    S.realUrl = r.real || '';
    S.directMode = !!r.direct;
    if (r.direct) S.proxyFallback = false;
    var useFx = S.fxOn && r.canFx;
    // 两个 audio 元素互斥：fx 走 Web Audio 链路，raw 直出
    var el;
    if (useFx) {
      el = A.fx;
      if (S.usingRaw) { A.raw.pause(); }
      S.usingRaw = false;
      el.crossOrigin = 'anonymous';
    } else {
      el = A.raw;
      if (!S.usingRaw && A.fx.src) { A.fx.pause(); }
      S.usingRaw = true;
      el.removeAttribute('crossorigin');
    }
    stopAll();
    S.playing = true;
    if (el.src !== r.url) el.src = r.url;
    else el.currentTime = 0;

    if (useFx) pushFx();
    var p = el.play();
    if (p && p.catch) p.catch(function (e) {
      if (token != null && token !== playToken) return;      // 早切到别的歌了
      var msg = String((e && e.message) || e);
      var aborted = (e && e.name === 'AbortError') || /interrupted by a call to pause|play\(\) request was interrupted/i.test(msg);
      if (aborted) {
        // 切后台、连点下一首、音频焦点被抢都会触发，属正常中断：不弹错，稍后确认状态
        S.pendingAuto = true;
        retryPlaySoon(el, token, 320);
        retryPlaySoon(el, token, 1500);   // 后台定时器被节流时的兜底
        hookResume();
        return;
      }
      if (e && (e.name === 'NotAllowedError' || /not allowed|user gesture/i.test(msg))) {
        // 息屏/后台被拦下：记 pending，等回前台或用户一碰接着播，不打断体验
        S.pendingAuto = true;
        S.playing = true;
        hookResume();
        renderPlayer();
        return;
      }
      toast('无法播放：' + msg);
      S.playing = false;
      renderPlayer();
    });

    // 歌词
    armStartWatch(el, token);
    loadLyrics(track);
    prewarmNext();
    precacheAhead();
    addRecent(track);
    updateMediaSession(track);
    renderPlayer();
    renderLibrary();
    if (S.tab === 'search') renderSearch();
  }

  // =====================================================================
  // 播放队列预缓存：开播后把队列里后面几首整首下好，切歌不用等网络
  // =====================================================================
  var PRECACHE_AHEAD = 3;
  var pcTimer = null;
  var pcRunning = false;
  var pcToken = -1;

  // 省流量模式、2G/3G 下不预缓存
  function precacheNetOk() {
    var c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!c) return true;
    if (c.saveData) return false;
    return !/^(slow-2g|2g|3g)$/.test(String(c.effectiveType || ''));
  }

  function precacheAhead() {
    if (pcRunning) return;
    if (state.settings.precache === false) return;
    if (Date.now() < pcHoldUntil) return;      // 刚卡过，先别抢带宽
    if (!window.MT || !MT.Cache) return;
    if (!precacheNetOk()) return;
    if (!S.queue || S.queue.length < 2) return;
    if (pcTimer) clearTimeout(pcTimer);
    pcTimer = setTimeout(pcRun, 5000);   // 等当前这首缓冲稳了再动手
  }

  function pcCandidates() {
    var out = [], n = S.queue.length;
    for (var i = 1; i <= PRECACHE_AHEAD; i++) {
      var t = S.queue[(S.index + i) % n];
      if (t && t.kind === 'online') out.push(t);
    }
    return out;
  }

  function pcRun() {
    if (pcRunning) return;
    if (state.settings.precache === false) return;
    var list = pcCandidates();
    if (!list.length) return;
    pcRunning = true;
    pcToken = playToken;
    var i = 0;
    var proxy = (state.settings.proxy || '/api/proxy').trim();

    function stop() { pcRunning = false; }

    function step() {
      if (i >= list.length) return stop();
      if (pcToken !== playToken) return stop();              // 已经切到别的队列
      if (state.settings.precache === false) return stop();
      if (Date.now() < pcHoldUntil) return stop();
      if (bufferAhead() < 12) { setTimeout(step, 4000); return; }   // 当前这首还没缓够，让路
      var t = list[i++];
      if (!window.MT || !MT.Cache) return stop();
      MT.Cache.getAny(t).then(function (hit) {
        if (hit) return null;                                 // 已经有了
        return Sources.resolve(t.sourceId, t).then(function (r) {
          if (!r || !r.url) return null;
          var url = /^https?:/i.test(r.url) && proxy ? proxify(r.url) : r.url;
          return MT.Cache.save(t, url, r.quality || '', r.kbps || 0);
        });
      }).catch(function () { /* 失败就算了，别影响播放 */ })
        .then(function () { setTimeout(step, 2500); });        // 串行慢跑，不和正在播的抢带宽
    }
    step();
  }

  // 预取下一首的播放地址，切歌/自动下一首时几乎无等待
  var prewarmTimer = null;
  function prewarmNext() {
    if (prewarmTimer) clearTimeout(prewarmTimer);
    prewarmTimer = setTimeout(function () {
      var nx = S.queue[S.index + 1];
      if (!nx || nx.kind === 'local') return;
      if (!needResolve(nx)) return;
      Sources.resolve(nx.sourceId, nx).catch(function () {});
    }, 2200);
  }

  function togglePlay() {
    if (!currentTrack()) {
      var list = filteredTracks();
      if (list.length) playTrack(list[0], list, 0);
      return;
    }
    var el = currentAudio();
    if (S.playing) { el.pause(); S.playing = false; }
    else {
      if (S.fxOn && !S.usingRaw) pushFx();
      var p = el.play();
      if (p && p.catch) p.catch(function () {});
      S.playing = true;
    }
    renderPlayer();
  }

  var AUTO_SKIP_MAX = 5;
  var lastSkipAt = 0;

  /** 某首歌拿不到音源 / 加载失败时，自动跳到下一首并继续播放 */
  function skipBroken(quiet) {
    if (!S.queue || !S.queue.length) return;
    var now = Date.now();
    if (now - lastSkipAt < 700) return;   // 同一个错误连发时只跳一次
    lastSkipAt = now;
    if (S.failStreak == null) S.failStreak = 0;
    S.failStreak++;
    if (S.failStreak > AUTO_SKIP_MAX) {
      S.failStreak = 0;
      S.playing = false;
      renderPlayer();
      toast('连着 ' + AUTO_SKIP_MAX + ' 首都播不了，检查一下网络或换个音源', 4000);
      return;
    }
    if (!quiet) toast('这首没拿到音源，自动下一首', 1500);
    var i;
    if (state.settings.shuffle === true && S.queue.length > 1) {
      i = Math.floor(Math.random() * S.queue.length);
      if (i === S.index) i = (i + 1) % S.queue.length;
    } else {
      i = S.index + 1;
      if (i >= S.queue.length) i = 0;
    }
    playTrack(S.queue[i], S.queue, i);
  }

  function next(auto) {
    if (!S.queue.length) return;
    var shuffle = state.settings.shuffle === true;
    var repeatOne = state.settings.repeatMode === 'one';
    if (auto && repeatOne) { playTrack(S.queue[S.index], S.queue, S.index); return; }
    var i;
    if (shuffle) {
      i = Math.floor(Math.random() * S.queue.length);
      if (S.queue.length > 1 && i === S.index) i = (i + 1) % S.queue.length;
    } else {
      i = S.index + 1;
      if (i >= S.queue.length) i = 0;
    }
    playTrack(S.queue[i], S.queue, i);
  }

  function prev() {
    if (!S.queue.length) return;
    var el = currentAudio();
    if (el.currentTime > 3) { el.currentTime = 0; return; }
    var i = S.index - 1;
    if (i < 0) i = S.queue.length - 1;
    playTrack(S.queue[i], S.queue, i);
  }

  function setLoading(on) {
    if (on) toast('正在匹配音源…', 1500);
  }

  // ---------- 缓冲余量 & 断续监测 ----------
  // 播放每 1 秒卡一下，通常是后台任务（预缓存/自动缓存）把带宽抢走了。
  // 这里盯着缓冲余量：不够就停手，等它缓过来再继续。
  function bufferAhead() {
    var el = currentAudio();
    if (!el) return 0;
    try {
      var b = el.buffered, t = el.currentTime, best = 0;
      for (var k = 0; k < b.length; k++) {
        if (b.start(k) <= t + 0.5 && b.end(k) > t) best = Math.max(best, b.end(k) - t);
      }
      // 有些环境读不到 buffered（一直是 0），这时按 readyState 兜底，别把后台任务卡死
      if (best === 0 && el.readyState >= 3) return 999;
      return best;
    } catch (e) {
      return (el && el.readyState >= 3) ? 999 : 0;
    }
  }

  var stallAt = [];
  var pcHoldUntil = 0;
  function onStall() {
    var now = Date.now();
    stallAt = stallAt.filter(function (t) { return now - t < 30000; });
    stallAt.push(now);
    if (stallAt.length >= 2) pcHoldUntil = now + 10 * 60 * 1000;   // 10 分钟别预缓存
    if (stallAt.length >= 3 && S.directMode && S.realUrl) {
      markDirectBad(S.realUrl);                                    // 通道不稳，下次走代理
      stallAt = [];
      toast('网络不太稳，已切到代理通道，下一首生效', 2600);
    }
  }

  // ---------- audio 事件 ----------
  function bindAudio(el) {
    el.addEventListener('timeupdate', function () {
      if (el !== currentAudio()) return;
      S.pos = el.currentTime || 0;
      if (!isFinite(S.dur) || S.dur <= 0) S.dur = el.duration || 0;
      $('#posNow').textContent = fmtTime(S.pos);
      $('#seekBar').value = S.dur ? Math.round((S.pos / S.dur) * 1000) : 0;
      syncLyric(false);
      if (S.pos > 30 && S.cacheSrc && !S.cacheTried && S.cacheTrack && window.MT && MT.Cache) {
        // 缓冲不够 / 在用移动数据时先别下，免得把正在播的带宽吃掉
        var conn = navigator.connection || {};
        var onWifi = !conn.type || conn.type === 'wifi' || conn.type === 'ethernet' || conn.type === 'unknown';
        if (bufferAhead() < 15 || !onWifi) return;
        S.cacheTried = true;
        var ct = S.cacheTrack, cs = S.cacheSrc, cq = S.cacheQuality, ck = S.cacheKbps;
        MT.Cache.save(ct, cs, cq, ck).then(function (ok) {
          if (ok) toast('已缓存到本地，重听不再耗流量', 1800);
        });
      }
    });
    el.addEventListener('loadedmetadata', function () {
      if (el !== currentAudio()) return;
      S.failStreak = 0;
      S.dur = el.duration || 0;
      $('#posDur').textContent = fmtTime(S.dur);
    });
    el.addEventListener('waiting', function () {
      if (el === currentAudio() && S.playing && el.currentTime > 1) onStall();
    });
    el.addEventListener('stalled', function () {
      if (el === currentAudio() && S.playing && el.currentTime > 1) onStall();
    });
    el.addEventListener('play', function () { if (el === currentAudio()) { S.playing = true; renderPlayer(); } });
    el.addEventListener('playing', function () { if (el === currentAudio()) { S.pendingAuto = false; S.playing = true; } });
    el.addEventListener('pause', function () { if (el === currentAudio()) { S.playing = false; renderPlayer(); } });
    el.addEventListener('ended', function () {
      if (el !== currentAudio()) return;
      S.lastEndAt = Date.now();
      next(true);
    });
    el.addEventListener('error', function () {
      if (el !== currentAudio()) return;
      if (!el.getAttribute('src')) return;      // 主动清空 src 时不算失败
      // 直连失败（CDN 拒了 / 证书 / 跨域）→ 退回代理再试一次，别直接跳歌
      var pr = (state.settings.proxy || '/api/proxy').trim();
      if (S.directMode && !S.proxyFallback && S.realUrl && /^https?:/i.test(S.realUrl) && pr) {
        S.proxyFallback = true;
        markDirectBad(S.realUrl);
        startPlayback(currentTrack(), {
          url: proxify(S.realUrl), canFx: true, real: S.realUrl,
          quality: S.quality, kbps: S.kbps
        }, playToken);
        return;
      }
      S.playing = false;
      renderPlayer();
      skipBroken();
    });
  }
  bindAudio(A.fx);
  bindAudio(A.raw);
  hookResume();

  // ---------- 歌词加载 ----------
  function loadLyrics(track) {
    S.lyrics = [];
    S.lyricText = '';
    S.lyricNote = '';
    S.lyricOffset = Number(state.settings['lyricShift_' + track.id] || 0);
    var cached = Store.lyricGet(track.id);
    if (cached) { applyLyricText(cached, '缓存'); return; }
    if (track.lrcText) { applyLyricText(track.lrcText, '本地歌词'); return; }

    S.lyricNote = '加载中…';
    renderLyric();

    var tasks = [];
    if (track.kind === 'online') {
      tasks.push(function () {
        return Sources.lyric(track.sourceId, track).then(function (t) {
          if (t && t.trim()) return t;
          throw new Error('empty');
        });
      });
      tasks.push(function () {
        var q = 'https://lrclib.net/api/get?artist_name=' + encodeURIComponent(track.artist || '') +
          '&track_name=' + encodeURIComponent(track.title || '') +
          (track.durationMs ? '&duration=' + Math.round(track.durationMs / 1000) : '');
        var url = proxify(q);
        return fetch(url).then(function (r) { return r.ok ? r.json() : null; }).then(function (o) {
          if (o && (o.syncedLyrics || o.plainLyrics)) return o.syncedLyrics || o.plainLyrics;
          throw new Error('empty');
        });
      });
    }

    var i = 0;
    function step() {
      if (i >= tasks.length) {
        S.lyricNote = '暂无歌词，可点「粘贴」手动导入';
        renderLyric();
        return;
      }
      var fn = tasks[i++];
      fn().then(function (text) {
        applyLyricText(text, '在线歌词');
        Store.lyricSet(track.id, text);
      }).catch(function () { step(); });
    }
    if (!tasks.length) {
      S.lyricNote = '暂无歌词，可点「粘贴」手动导入';
      renderLyric();
    } else step();
  }

  function applyLyricText(text, note) {
    S.lyricText = String(text || '');
    S.lyrics = Lrc.parse(S.lyricText);
    S.lyricNote = note + (S.lyrics.length ? '' : '（无时间轴）');
    renderLyric();
  }

  // ---------- 媒体会话 ----------
  function updateMediaSession(track) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: track.title || '',
        artist: track.artist || '',
        album: track.album || '',
        artwork: track.cover ? [{ src: track.cover, sizes: '300x300', type: 'image/jpeg' }] : []
      });
      navigator.mediaSession.setActionHandler('play', function () { if (!S.playing) togglePlay(); });
      navigator.mediaSession.setActionHandler('pause', function () { if (S.playing) togglePlay(); });
      navigator.mediaSession.setActionHandler('previoustrack', prev);
      navigator.mediaSession.setActionHandler('nexttrack', function () { next(false); });
    } catch (e) { /* 部分浏览器不支持 */ }
  }

  // =====================================================================
  // 弹窗
  // =====================================================================
  function openModal(html, onMount) {
    var m = $('#modal');
    $('#modalCard').innerHTML = html;
    m.hidden = false;
    if (onMount) onMount($('#modalCard'));
  }
  function closeModal() { $('#modal').hidden = true; }
  $('#modal').addEventListener('click', function (e) { if (e.target.id === 'modal') closeModal(); });

  // =====================================================================
  // 下载：单曲 / 整单
  // =====================================================================
  var DL = { busy: false, ok: 0, fail: 0 };

  function dlExt(url) {
    var m = /\.(flac|m4a|mp3|wav|ogg|aac)$/i.exec(String(url || '').split('?')[0]);
    return m ? m[1].toLowerCase() : 'mp3';
  }

  function dlFileName(t, ext) {
    var base = (t.artist ? t.artist + ' - ' : '') + (t.title || 'audio');
    return base.replace(/[\\/:*?"<>|\r\n\t]/g, '_').slice(0, 110) + '.' + ext;
  }

  function fmtMB(n) { return (n / 1048576).toFixed(1) + ' MB'; }

  // 二进制 → base64（分块，避免 String.fromCharCode 参数过多爆栈）
  function abToB64(buf) {
    var b = new Uint8Array(buf), s = '', CH = 0x8000;
    for (var i = 0; i < b.length; i += CH) {
      s += String.fromCharCode.apply(null, b.subarray(i, i + CH));
    }
    return btoa(s);
  }

  // 走安卓壳的原生通道：WebView 内 blob: 下载会被系统拦（"请在浏览器导出"），
  // 这里分块把字节交给 MainActivity 写进 Download 目录。
  function saveViaBridge(blob, name) {
    var br = window.AndroidBridge;
    return new Promise(function (res, rej) {
      if (!br || !br.dlStart) return rej(new Error('no bridge'));
      if (!br.dlStart(name)) return rej(new Error('无法创建文件'));
      var off = 0, CH = 512 * 1024;
      (function step() {
        if (off >= blob.size) {
          var path = br.dlEnd();
          return path ? res(path) : rej(new Error('写入失败'));
        }
        var part = blob.slice(off, Math.min(off + CH, blob.size));
        off += CH;
        part.arrayBuffer().then(function (buf) {
          var ok = false;
          try { ok = br.dlChunk(abToB64(buf)); } catch (e) { ok = false; }
          if (!ok) { try { br.dlAbort(); } catch (e2) {} return rej(new Error('写入中断')); }
          step();
        }, function (e) { try { br.dlAbort(); } catch (e2) {} rej(e); });
      })();
    });
  }

  function saveBlob(blob, name) {
    var br = window.AndroidBridge;
    if (br && br.dlStart) {
      return saveViaBridge(blob, name).catch(function (e) {
        toast('保存失败：' + ((e && e.message) || '未知') + '，改用系统下载', 3000);
        saveBlobWeb(blob, name);
      });
    }
    saveBlobWeb(blob, name);
    return Promise.resolve('');
  }

  function saveBlobWeb(blob, name) {
    var u = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = u; a.download = name; a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(u); if (a.parentNode) a.remove(); }, 5000);
  }

  function withTimeout(p, ms, msg) {
    return new Promise(function (res, rej) {
      var t = setTimeout(function () { rej(new Error(msg || '超时')); }, ms);
      p.then(function (v) { clearTimeout(t); res(v); }, function (e) { clearTimeout(t); rej(e); });
    });
  }

  function dlFetch(url, onProgress) {
    return fetch(url, { cache: 'no-store', mode: 'cors' }).then(function (resp) {
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      var total = Number(resp.headers.get('content-length') || 0);
      if (!resp.body || !resp.body.getReader) {
        return resp.blob().then(function (b) {
          if (onProgress) onProgress(b.size, b.size);
          return b;
        });
      }
      var reader = resp.body.getReader();
      var chunks = [];
      var got = 0;
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) return new Blob(chunks, { type: resp.headers.get('content-type') || 'audio/mpeg' });
          chunks.push(r.value);
          got += r.value.length;
          if (onProgress) onProgress(got, total);
          return pump();
        });
      }
      return pump();
    });
  }

  /** 下载一首：解析音源 → 流式读取（带进度）→ 触发保存 */
  function dlOne(track, i, total) {
    var tag = (i && total) ? '（' + i + '/' + total + '）' : '';
    return withTimeout(Sources.resolve(track.sourceId, track), 15000, '取源超时').then(function (r) {
      var url = (r && (r.url || r.real)) || track.url || '';
      if (!url) throw new Error('没有可用音源');
      if (/^blob:/i.test(url)) throw new Error('本地文件已在本机');
      var ext = dlExt(url);
      function run(u) {
        return dlFetch(u, function (got, tot) {
          var p = tot ? Math.round(got / tot * 100) + '%' : '';
          toast('下载中' + tag + ' ' + (p ? p + ' · ' : '') + fmtMB(got), 1500);
        });
      }
      // 直连被 CORS 挡了就退回同源代理再试一次
      return withTimeout((function () { return run(url); })(), 90000, '下载超时').catch(function (e1) {
        var p = Sources.proxify ? Sources.proxify(url) : '';
        if (!p || p === url) throw e1;
        return run(p).catch(function () { throw e1; });
      }).then(function (blob) {
        if (blob.size < 300 * 1024) throw new Error('文件过小，可能是试听片段');
        // 下完顺手存进离线缓存：以后播放直接读本地，不再走网络
        if (window.MT && MT.Cache && MT.Cache.putBlob) {
          var q = (r && r.quality) || 'q';
          MT.Cache.putBlob(track, blob, q, (r && r.kbps) || 0).catch(function () {});
        }
        return saveBlob(blob, dlFileName(track, ext));
      });
    });
  }

  function dlMany(list, count) {
    if (DL.busy) { toast('正在下载中，等这批完成'); return; }
    DL.busy = true; DL.ok = 0; DL.fail = 0; DL.err = '';
    var n = 0;
    (function step() {
      if (n >= count) {
        DL.busy = false;
        var where = (window.AndroidBridge && window.AndroidBridge.dlStart) ? '，存到「Download/慢听」' : '';
        toast('下载结束：成功 ' + DL.ok + ' 首' + (DL.fail ? '，失败 ' + DL.fail + ' 首（' + (DL.err || '原因不明') + '）' : '') + where, 5200);
        return;
      }
      var t = list[n];
      n++;
      dlOne(t, n, count).then(function () { DL.ok++; }, function (e) {
        DL.fail++;
        DL.err = DL.err || ((e && e.message) || String(e));
      }).then(function () {
        setTimeout(step, 700);
      });
    })();
  }

  function trackMenu(track, ctxList) {
    var fav = isFav(track);
    var plHtml = state.playlists.map(function (p) {
      return '<button data-addpl="' + esc(p.id) + '">加入「' + esc(p.name) + '」</button>';
    }).join('');
    openModal(
      '<h3>' + esc(track.title) + '</h3><p>' + esc([track.artist, track.album].filter(Boolean).join(' · ') || '—') + '</p>' +
      '<div class="modal-list">' +
      '<button data-act="play">立即播放</button>' +
      '<button data-act="fav">' + (fav ? '取消收藏' : '收藏') + '</button>' +
      '<button data-act="next">下一首播放</button>' +
      '<button data-act="dl">下载这首歌</button>' +
      (track.kind === 'local' || track.kind === 'online' ? '<button data-act="del">从列表移除</button>' : '') +
      '<button data-act="lyric">粘贴歌词</button>' +
      '</div>' +
      (state.playlists.length ? '<div class="fx-group-title">加入歌单</div><div class="modal-list">' + plHtml + '</div>' : ''),
      function (card) {
        card.addEventListener('click', function (e) {
          var b = e.target.closest('button');
          if (!b) return;
          var act = b.getAttribute('data-act');
          var plId = b.getAttribute('data-addpl');
          if (plId) {
            var pl = state.playlists.filter(function (p) { return p.id === plId; })[0];
            if (pl && !pl.tracks.some(function (t) { return t.id === track.id; })) {
              pl.tracks.push(track); Store.save(); toast('已加入「' + pl.name + '」');
            } else toast('这首歌已在歌单里');
            closeModal(); renderLibrary();
            return;
          }
          if (act === 'play') { playTrack(track, ctxList, ctxList.indexOf(track)); closeModal(); }
          if (act === 'fav') {
            if (fav) state.favorites = state.favorites.filter(function (x) { return x.id !== track.id; });
            else state.favorites.unshift(track);
            Store.save(); toast(fav ? '已取消收藏' : '已收藏');
            closeModal(); renderLibrary();
          }
          if (act === 'next') {
            if (!S.queue.length) S.queue = [track];
            else S.queue.splice(S.index + 1, 0, track);
            toast('已加入下一首'); closeModal();
          }
          if (act === 'del') {
            removeTrack(track); closeModal();
          }
          if (act === 'lyric') { closeModal(); askLyric(track); }
          if (act === 'dl') {
            closeModal();
            toast('正在解析音源…', 1500);
            dlOne(track).then(function () {
              toast('已保存：' + track.title, 2600);
            }, function (e) { toast('下载失败：' + ((e && e.message) || e), 3200); });
          }
        });
      }
    );
  }

  function removeTrack(track) {
    if (S.libFilter === 'fav') state.favorites = state.favorites.filter(function (t) { return t.id !== track.id; });
    else if (S.libFilter === 'playlist') {
      var pl = state.playlists.filter(function (p) { return p.id === S.playlistId; })[0];
      if (pl) pl.tracks = pl.tracks.filter(function (t) { return t.id !== track.id; });
    } else {
      state.library = allLocal().filter(function (t) { return t.id !== track.id; });
      if (track.localId) dbDel(track.localId);
    }
    Store.save();
    renderLibrary();
  }

  function askLyric(track) {
    openModal(
      '<h3>粘贴歌词</h3><p>支持 LRC 时间轴格式，例如 [00:12.30]第一句。<br>留空保存则清除该曲歌词。</p>' +
      '<textarea id="lyricInput" placeholder="[00:00.00]……">' + esc(Store.lyricGet(track.id) || track.lrcText || '') + '</textarea>' +
      '<div class="modal-actions"><button class="ghost-btn" data-x="cancel">取消</button>' +
      '<button class="primary-btn" data-x="ok">保存</button></div>',
      function (card) {
        card.addEventListener('click', function (e) {
          var x = e.target.getAttribute('data-x');
          if (x === 'cancel') closeModal();
          if (x === 'ok') {
            var text = $('#lyricInput').value.trim();
            Store.lyricSet(track.id, text);
            track.lrcText = text;
            if (currentTrack() && currentTrack().id === track.id) {
              if (text) applyLyricText(text, '手动导入'); else { S.lyricText = ''; S.lyrics = []; S.lyricNote = '暂无歌词'; renderLyric(); }
            }
            closeModal(); toast(text ? '歌词已保存' : '已清除歌词');
          }
        });
      }
    );
  }

  function askNewPlaylist() {
    openModal(
      '<h3>新建歌单</h3><p>给这个歌单起个名字。</p>' +
      '<input type="text" id="plName" placeholder="例如：深夜慢歌">' +
      '<div class="modal-actions"><button class="ghost-btn" data-x="cancel">取消</button>' +
      '<button class="primary-btn" data-x="ok">创建</button></div>',
      function (card) {
        $('#plName').focus();
        card.addEventListener('click', function (e) {
          var x = e.target.getAttribute('data-x');
          if (x === 'cancel') closeModal();
          if (x === 'ok') {
            var name = ($('#plName').value || '').trim();
            if (!name) { toast('名字不能为空'); return; }
            state.playlists.push({ id: Store.uid('pl'), name: name, tracks: [], createdAt: Date.now() });
            Store.save(); closeModal(); renderLibrary(); toast('歌单已创建');
          }
        });
      }
    );
  }

  function askAddUrl() {
    openModal(
      '<h3>添加音频直链</h3><p>填入 http(s) 音频地址，支持 mp3 / flac / m4a / wav 与直播流。<br>跨域直链建议先在设置里配置代理。</p>' +
      '<label>标题</label><input type="text" id="urlTitle" placeholder="歌曲名">' +
      '<label>歌手</label><input type="text" id="urlArtist" placeholder="可选">' +
      '<label>音频地址</label><input type="text" id="urlSrc" placeholder="https://…/song.mp3">' +
      '<div class="modal-actions"><button class="ghost-btn" data-x="cancel">取消</button>' +
      '<button class="primary-btn" data-x="ok">添加</button></div>',
      function (card) {
        card.addEventListener('click', function (e) {
          var x = e.target.getAttribute('data-x');
          if (x === 'cancel') closeModal();
          if (x === 'ok') {
            var url = ($('#urlSrc').value || '').trim();
            if (!/^https?:\/\//i.test(url)) { toast('请输入 http(s) 地址'); return; }
            var title = ($('#urlTitle').value || '').trim() || decodeURIComponent(url.split('/').pop().split('?')[0] || '未命名');
            var track = {
              id: Store.uid('url'), title: title, artist: ($('#urlArtist').value || '').trim(),
              album: '', durationMs: 0, cover: '', url: url, kind: 'online', sourceName: '直链'
            };
            allLocal().unshift(track);
            Store.save(); closeModal(); renderLibrary(); toast('已添加');
          }
        });
      }
    );
  }

  function askSettings() {
    var vol = Math.round((state.settings.volume == null ? 0.85 : state.settings.volume) * 100);
    openModal(
      '<h3>设置</h3><p>在线播放需要代理才能启用音效（浏览器跨域限制）。</p>' +
      '<label>代理地址（Cloudflare Worker）</label>' +
      '<input type="text" id="setProxy" placeholder="https://manting-proxy.xxx.workers.dev/" value="' + esc(state.settings.proxy || '') + '">' +
      '<label>音量 <span id="volLabel">' + vol + '%</span></label>' +
      '<input type="range" id="setVol" min="0" max="100" value="' + vol + '" style="width:100%">' +
      '<label>离线缓存 <span id="cacheStat">读取中…</span></label>' +
      '<p style="margin:0 0 6px;font-size:12px;opacity:.65">听满 30 秒的歌会自动存到本机；「预缓存」会在开播后把队列里后面几首也提前下好，切歌零等待。</p>' +
      '<div class="modal-actions" style="justify-content:space-between">' +
      '<button class="ghost-btn" data-x="cacheLimit">上限 1.5 GB</button>' +
      '<button class="ghost-btn" data-x="precache">预缓存：开</button></div>' +
      '<div class="modal-actions" style="justify-content:space-between">' +
      '<button class="ghost-btn" data-x="cacheClear">清空缓存</button>' +
      '<button class="ghost-btn" data-x="direct">直连音源：开</button></div>' +
      '<p id="netStat" style="margin:6px 0 8px;font-size:12px;opacity:.7;line-height:1.6"></p>' +
      '<div class="modal-actions" style="justify-content:space-between">' +
      '<button class="ghost-btn" data-x="directReset">重置直连</button>' +
      '<button class="ghost-btn" data-x="netDiag">测一下通道</button></div>' +
      '<div class="modal-actions" style="justify-content:space-between">' +
      '<button class="ghost-btn" data-x="maxq">音质：无损优先</button></div>' +
      '<div class="modal-actions" style="justify-content:space-between">' +
      '<button class="ghost-btn" data-x="export">导出备份</button>' +
      '<button class="ghost-btn" data-x="wipe">清空数据</button></div>' +
      '<div class="modal-actions"><button class="ghost-btn" data-x="cancel">关闭</button>' +
      '<button class="primary-btn" data-x="ok">保存</button></div>',
      function (card) {
        // ---- 离线缓存 ----
        var LIMITS = [512 * 1024 * 1024, 1536 * 1024 * 1024, 3 * 1024 * 1024 * 1024];
        function fmtBytes(n) {
          if (!n) return '0 MB';
          if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
          return Math.round(n / 1024 / 1024) + ' MB';
        }
        function refreshCacheStat() {
          var el = card.querySelector('#cacheStat');
          if (!el) return;
          if (!window.MT || !MT.Cache) { el.textContent = '当前浏览器不支持'; return; }
          el.textContent = '统计中…';
          MT.Cache.stats().then(function (st) {
            var t = card.querySelector('#cacheStat');
            if (!t) return;
            t.textContent = '已用 ' + fmtBytes(st.bytes) + ' / ' + fmtBytes(st.limit) + ' · ' + st.count + ' 首';
            var lb = card.querySelector('[data-x="cacheLimit"]');
            if (lb) lb.textContent = '上限 ' + fmtBytes(st.limit);
            var pb = card.querySelector('[data-x="precache"]');
            if (pb) pb.textContent = '预缓存：' + (state.settings.precache === false ? '关' : '开');
            var db2 = card.querySelector('[data-x="direct"]');
            if (db2) db2.textContent = '直连音源：' + (state.settings.direct === false ? '关' : '开');
            var ns = card.querySelector('#netStat');
            if (ns) ns.innerHTML = netStatusHtml();
            var mq = card.querySelector('[data-x="maxq"]');
            if (mq) mq.textContent = '音质：' + (state.settings.maxQuality === '320' ? '320K 省流' : '无损优先');
            if (window.navigator && navigator.storage && navigator.storage.estimate) {
              navigator.storage.estimate().then(function (e) {
                var t2 = card.querySelector('#cacheStat');
                if (t2 && e && e.quota) t2.textContent += '（可用 ' + fmtBytes(e.quota) + '）';
              }).catch(function () {});
            }
          });
        }
        refreshCacheStat();

        var volEl = $('#setVol');
        volEl.addEventListener('input', function () {
          $('#volLabel').textContent = volEl.value + '%';
          applyVolume(Number(volEl.value) / 100);
        });
        card.addEventListener('click', function (e) {
          var x = e.target.getAttribute('data-x');
          if (x === 'cacheClear') {
            if (!confirm('清空已缓存的歌曲？')) return;
            MT.Cache.clear().then(function (n) {
              toast('已清理 ' + n + ' 首缓存');
              refreshCacheStat();
            });
            return;
          }
          if (x === 'maxq') {
            state.settings.maxQuality = state.settings.maxQuality === '320' ? 'auto' : '320';
            Store.save();
            refreshCacheStat();
            toast(state.settings.maxQuality === '320' ? '已切到 320K 省流，体积约为无损的三分之一，弱网更稳' : '已恢复无损优先', 2600);
            return;
          }
          if (x === 'directReset') {
            try { localStorage.removeItem('mt.direct.bad'); } catch (e) {}
            refreshCacheStat();
            toast('已清掉直连黑名单，下一首重新试直连', 2200);
            return;
          }
          if (x === 'netDiag') {
            var ns2 = card.querySelector('#netStat');
            if (ns2) ns2.textContent = '正在测速…';
            diagChannel().then(function (txt) {
              if (ns2) ns2.textContent = txt;
            });
            return;
          }
          if (x === 'direct') {
            state.settings.direct = state.settings.direct === false;
            Store.save();
            refreshCacheStat();
            toast(state.settings.direct === false ? '已改为全部走代理（网络慢时可用）' : '已开启直连音源：不再绕代理，更快', 2400);
            return;
          }
          if (x === 'precache') {
            state.settings.precache = state.settings.precache === false;
            Store.save();
            refreshCacheStat();
            toast(state.settings.precache ? '已开启预缓存：开播后自动下好后面几首' : '已关闭预缓存', 2200);
            if (state.settings.precache) precacheAhead();
            return;
          }
          if (x === 'cacheLimit') {
            var cur = MT.Cache.limit();
            var i = LIMITS.indexOf(cur);
            var next = LIMITS[(i + 1) % LIMITS.length];
            MT.Cache.setLimit(next);
            refreshCacheStat();
            return;
          }
          if (x === 'cancel') closeModal();
          if (x === 'export') {
            var data = JSON.stringify({ state: state, lyrics: '略' }, null, 1);
            var blob = new Blob([data], { type: 'application/json' });
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'manting-backup.json';
            a.click();
            toast('备份已导出');
          }
          if (x === 'wipe') {
            if (!confirm('确定清空所有收藏、歌单、本地歌曲记录？')) return;
            localStorage.removeItem('manting.state.v1');
            localStorage.removeItem('manting.lyrics.v1');
            location.reload();
          }
          if (x === 'ok') {
            state.settings.proxy = ($('#setProxy').value || '').trim();
            state.settings.volume = Number(volEl.value) / 100;
            Store.save();
            closeModal();
            toast('设置已保存');
            if (currentTrack()) { var t = currentTrack(); playTrack(t, S.queue, S.index); }
          }
        });
      }
    );
  }

  function applyVolume(v) {
    state.settings.volume = v;
    if (engine) engine.setVolume(v);
    A.fx.volume = v;
    A.raw.volume = v;
  }

  // =====================================================================
  // 导入本地文件
  // =====================================================================
  var AUDIO_EXT = /\.(mp3|flac|m4a|aac|wav|ogg|opus|ape|wma|m4b|aiff?|mp4)$/i;

  function fileBaseName(name) { return name.replace(/\.[^.]+$/, ''); }

  function parseFileName(name) {
    var base = fileBaseName(name);
    var parts = base.split(' - ');
    if (parts.length >= 2) return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
    return { artist: '', title: base };
  }

  function importFiles(files) {
    var audioFiles = [], lrcFiles = [];
    Array.prototype.forEach.call(files, function (f) {
      if (/\.lrc$/i.test(f.name)) lrcFiles.push(f);
      else if (AUDIO_EXT.test(f.name) || /^audio\//.test(f.type)) audioFiles.push(f);
    });
    if (!audioFiles.length) { toast('没有找到音频文件'); return; }
    toast('正在导入 ' + audioFiles.length + ' 首…', 4000);
    var i = 0, added = 0;
    function step() {
      if (i >= audioFiles.length) {
        Store.save();
        renderLibrary();
        toast('已导入 ' + added + ' 首');
        return;
      }
      var f = audioFiles[i++];
      var id = Store.uid('lf');
      dbPut(id, f).then(function () {
        var meta = parseFileName(f.name);
        var lrc = lrcFiles.filter(function (l) { return fileBaseName(l.name) === fileBaseName(f.name); })[0];
        var track = {
          id: 'local_' + id, title: meta.title, artist: meta.artist, album: '',
          durationMs: 0, cover: '', url: '', kind: 'local', localId: id, sourceName: '本地'
        };
        allLocal().unshift(track);
        added++;
        if (lrc) {
          lrc.text().then(function (text) {
            Store.lyricSet(track.id, text);
            track.lrcText = text;
            Store.save();
          });
        }
        step();
      }).catch(function () {
        toast('「' + f.name + '」写入失败，可能空间不足');
        step();
      });
    }
    step();
  }

  // =====================================================================
  // 搜索
  // =====================================================================
  function doSearch() {
    var kw = ($('#searchInput').value || '').trim();
    if (!kw) return;
    var srcId = state.activeSourceId || Sources.allSources()[0].id;
    S.searchBusy = true;
    S.searchResults = [];
    renderSearch();
    $('#searchHint').textContent = '正在 ' + (Sources.findSource(srcId) || {}).name + ' 搜索「' + kw + '」…';
    Sources.search(srcId, kw).then(function (list) {
      S.searchBusy = false;
      S.searchResults = list;
      $('#searchHint').textContent = '找到 ' + list.length + ' 首 · 来源 ' + (Sources.findSource(srcId) || {}).name;
      renderSearch();
      if (!list.length) $('#searchHint').textContent = '没有结果。换个关键词，或者切换音源。';
    }).catch(function (e) {
      S.searchBusy = false;
      S.searchResults = [];
      renderSearch();
      $('#searchHint').textContent = '搜索失败：' + (e.message || e) + '（第三方接口通常需要配代理）';
    });
  }

  // =====================================================================
  // 音源导入
  // =====================================================================
  var importMode = 'js';

  function guessSourceName(script, fallback) {
    var m = /name\s*[=:]\s*['"]([^'"]{2,40})['"]/.exec(script || '');
    if (m) return m[1];
    return fallback || '自定义音源';
  }

  function importSource(text) {
    var raw = String(text || '').trim();
    if (!raw) { toast('内容为空'); return; }

    if (importMode === 'json') {
      var o;
      try { o = JSON.parse(raw); } catch (e) { toast('JSON 解析失败'); return; }
      var src = {
        id: Store.uid('tpl'), type: 'template', name: o.name || '模板音源',
        desc: o.desc || 'JSON 模板音源', template: o.template || o, platforms: []
      };
      state.sources.push(src);
      state.activeSourceId = src.id;
      Store.save(); renderSources(); closeModalish(); toast('模板音源已导入');
      return;
    }

    if (importMode === 'url') {
      if (!/^https?:\/\//i.test(raw)) { toast('请输入 http(s) 链接'); return; }
      var url = proxify(raw);
      fetch(url).then(function (r) { return r.text(); }).then(function (script) {
        if (script.length < 50) throw new Error('内容过短');
        addJsSource(script, guessSourceName(script, raw.split('/').pop()));
      }).catch(function (e) { toast('拉取脚本失败：' + (e.message || e)); });
      return;
    }

    addJsSource(raw, guessSourceName(raw, '脚本音源'));
  }

  function addJsSource(script, name) {
    var src = {
      id: Store.uid('js'), type: 'js', name: name,
      desc: '洛雪脚本音源 · 搜索走内置多平台适配',
      script: script, info: { name: name, type: 'music' },
      platforms: ['wy', 'kw', 'kg', 'tx'], quality: '320k'
    };
    state.sources.push(src);
    state.activeSourceId = src.id;
    Store.save(); renderSources(); closeModalish();
    toast('已导入音源「' + name + '」');
  }

  function closeModalish() { if (!$('#modal').hidden) closeModal(); }

  // =====================================================================
  // 事件绑定
  // =====================================================================
  function showView(name) {
    S.view = name;
    $$('.view').forEach(function (v) { v.hidden = v.getAttribute('data-view') !== name; });
    $$('.tab').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-tab') === name); });
    $('#main').scrollTop = 0;
    if (name === 'effects') { renderPresets(); renderEq(); renderAdv(); renderFxLabels(); }
    if (name === 'sources') renderSources();
  }

  function switchTab(tab) {
    S.tab = tab;
    showView(tab);
  }

  // 首页横滑卡片：点开歌单
  $('#rankRail').addEventListener('click', function (e) {
    var b = e.target.closest('[data-rank]');
    if (b) openPlaylist(b.getAttribute('data-rank'), b.getAttribute('data-name'));
  });
  $('#genreRail').addEventListener('click', function (e) {
    var b = e.target.closest('[data-pl]');
    if (b) openPlaylist(b.getAttribute('data-pl'), b.getAttribute('data-name'));
  });
  var featRail = $('#featuredRail');
  if (featRail) featRail.addEventListener('click', function (e) {
    var b = e.target.closest('[data-pl]');
    if (b) openPlaylist(b.getAttribute('data-pl'), b.getAttribute('data-name'));
  });
  $('#rankRefresh').addEventListener('click', function () {
    localStorage.removeItem(HOME_KEY);
    loadHome(true);
    toast('正在刷新首页歌单');
  });
  $('#listBack').addEventListener('click', function () { switchTab('library'); });
  $('#playerDl').addEventListener('click', function () {
    var t = S.queue[S.index];
    if (!t) { toast('还没有在播的歌'); return; }
    if (DL.busy) { toast('正在批量下载中，等这批完成'); return; }
    toast('正在解析音源…', 1500);
    dlOne(t).then(function () { toast('已保存：' + t.title, 2600); },
      function (e) { toast('下载失败：' + ((e && e.message) || e), 3200); });
  });

  $('#listDl').addEventListener('click', function () {
    var n = S.listTracks.length;
    if (!n) { toast('这个歌单还没有曲目'); return; }
    openModal(
      '<h3>下载整个歌单</h3><p>共 ' + n + ' 首，逐首保存到手机的「下载」目录。<br>' +
      '第一次下载多个文件时，浏览器会问“是否允许下载多个文件”，要选允许。<br>' +
      '默认下无损，一首 30~60 MB，20 首要跑十分钟；把设置里的音质切成「320K 省流」再来下，体积只有三分之一、速度快三倍。</p>' +
      '<div class="modal-actions">' +
      '<button class="ghost-btn" data-x="c20">前 20 首</button>' +
      '<button class="ghost-btn" data-x="all">全部 ' + n + ' 首</button>' +
      '<button class="ghost-btn" data-x="cancel">取消</button></div>',
      function (card) {
        card.addEventListener('click', function (e) {
          var x = e.target.getAttribute('data-x');
          if (!x) return;
          closeModal();
          if (x === 'cancel') return;
          var cnt = x === 'c20' ? Math.min(20, n) : n;
          dlMany(S.listTracks.slice(0, cnt), cnt);
        });
      }
    );
  });

  $('#listPlayAll').addEventListener('click', function () {
    if (!S.listTracks.length) { toast('这个歌单还没有曲目'); return; }
    playTrack(S.listTracks[0], S.listTracks, 0);
  });

  // 顶栏 / 导航
  $('#tabbar').addEventListener('click', function (e) {
    var b = e.target.closest('.tab');
    if (b) switchTab(b.getAttribute('data-tab'));
  });
  $('#btnSettings').addEventListener('click', askSettings);
  $('#srcChip').addEventListener('click', function () { switchTab('sources'); });

  // 库
  $('#btnPickFiles').addEventListener('click', pickFiles);
  $('#btnPickFolder').addEventListener('click', pickFolder);
  $('#btnAddUrl').addEventListener('click', askAddUrl);
  $('#btnNewPlaylist').addEventListener('click', askNewPlaylist);

  function pickFiles() {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*,.mp3,.flac,.m4a,.wav,.ogg,.lrc';
    input.multiple = true;
    input.addEventListener('change', function () { importFiles(input.files); });
    input.click();
  }

  function pickFolder() {
    if (window.showDirectoryPicker) {
      window.showDirectoryPicker({ mode: 'read' }).then(async function (dir) {
        var files = [];
        async function walk(handle) {
          for await (var entry of handle.values()) {
            if (entry.kind === 'file') {
              var f = await entry.getFile();
              if (AUDIO_EXT.test(f.name) || /\.lrc$/i.test(f.name)) files.push(f);
            } else if (entry.kind === 'directory') {
              await walk(entry);
            }
          }
        }
        await walk(dir);
        if (!files.length) { toast('这个文件夹里没有音频'); return; }
        importFiles(files);
      }).catch(function () { /* 用户取消 */ });
      return;
    }
    var input = document.createElement('input');
    input.type = 'file';
    input.webkitdirectory = true;
    input.multiple = true;
    input.addEventListener('change', function () { importFiles(input.files); });
    input.click();
  }

  $('#libFilter').addEventListener('click', function (e) {
    var b = e.target.closest('.chip');
    if (!b) return;
    S.libFilter = b.getAttribute('data-filter');
    S.playlistId = '';
    renderLibrary();
  });
  $$('.entry').forEach(function (b) {
    b.addEventListener('click', function () {
      S.libFilter = b.getAttribute('data-filter');
      S.playlistId = '';
      renderLibrary();
      $('#main').scrollTop = 240;
    });
  });
  $('#playlistList').addEventListener('click', function (e) {
    var b = e.target.closest('[data-pl]');
    if (!b) return;
    S.playlistId = b.getAttribute('data-pl');
    S.libFilter = 'playlist';
    var pl = state.playlists.filter(function (p) { return p.id === S.playlistId; })[0];
    renderLibrary();
    toast('歌单「' + (pl ? pl.name : '') + '」');
    $('#main').scrollTop = 300;
  });

  // 列表点击播放 / 更多
  document.addEventListener('click', function (e) {
    var more = e.target.closest('[data-more]');
    var row = e.target.closest('.track');
    if (!row) return;
    var ctx = row.getAttribute('data-ctx');
    var idx = Number(row.getAttribute('data-idx'));
    var list = ctx === 'search' ? S.searchResults
      : ctx === 'list' ? S.listTracks
      : filteredTracks();
    var track = list[idx];
    if (!track) return;
    if (more) {
      e.stopPropagation();
      trackMenu(track, list);
      return;
    }
    var startIdx = list.findIndex(function (t) { return t.id === track.id; });
    playTrack(track, list, startIdx < 0 ? idx : startIdx);
    if (!S.showLyrics) { /* 保持浏览 */ }
  });

  // 迷你条
  $('#miniPlay').addEventListener('click', function (e) { e.stopPropagation(); togglePlay(); });
  $('#miniPrev').addEventListener('click', function (e) { e.stopPropagation(); prev(); });
  $('#miniNext').addEventListener('click', function (e) { e.stopPropagation(); next(false); });
  $('#mini').addEventListener('click', function () { if (currentTrack()) openPlayer(); });

  // 搜索
  $('#btnSearch').addEventListener('click', doSearch);
  $('#searchInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSearch(); });

  // 音效
  $('#btnFxToggle').addEventListener('click', function () {
    S.fxOn = !S.fxOn;
    state.settings.fxOn = S.fxOn;
    Store.save();
    pushFx();
    if (currentTrack()) { var t = currentTrack(); playTrack(t, S.queue, S.index); }
    toast(S.fxOn ? '音效已开启' : '音效已关闭');
  });
  $('#presetGroups').addEventListener('click', function (e) {
    var b = e.target.closest('[data-preset]');
    if (!b) return;
    setPreset(b.getAttribute('data-preset'));
  });
  $('#eqGrid').addEventListener('input', function (e) {
    var el = e.target.closest('[data-eq]');
    if (!el) return;
    var i = Number(el.getAttribute('data-eq'));
    var v = Number(el.value);
    var p = editableParams();
    p.eq = p.eq || [];
    p.eq[i] = v;
    var lab = $('[data-eqv="' + i + '"]');
    if (lab) lab.textContent = (v > 0 ? '+' : '') + v.toFixed(1);
    pushFx();
    markCustom();
  });
  $('#btnEqReset').addEventListener('click', function () {
    var p = editableParams();
    p.eq = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    pushFx(); renderEq(); markCustom();
  });
  $('#advParams').addEventListener('input', function (e) {
    var el = e.target.closest('[data-adv]');
    if (!el) return;
    var key = el.getAttribute('data-adv');
    var v = Number(el.value);
    var p = editableParams();
    p[key] = v;
    var def = ADV.filter(function (a) { return a.key === key; })[0];
    var lab = $('[data-advv="' + key + '"]');
    if (lab && def) lab.textContent = (v * def.mul).toFixed(def.unit === 'dB' ? 1 : 0) + def.unit;
    pushFx();
    markCustom();
  });

  function markCustom() {
    S.custom = S.custom || {};
    renderPresets();
    renderFxLabels();
  }

  // 音源
  $('#sourceList').addEventListener('click', function (e) {
    var del = e.target.closest('[data-del]');
    if (del) {
      var id = del.getAttribute('data-del');
      state.sources = state.sources.filter(function (s) { return s.id !== id; });
      if (state.activeSourceId === id) state.activeSourceId = '';
      Store.save(); renderSources(); toast('已删除音源');
      return;
    }
    var row = e.target.closest('[data-src]');
    if (!row) return;
    state.activeSourceId = row.getAttribute('data-src');
    Store.save(); renderSources();
    toast('已切换到 ' + (Sources.findSource(state.activeSourceId) || {}).name);
  });

  $$('[data-import]').forEach(function (b) {
    b.addEventListener('click', function () {
      importMode = b.getAttribute('data-import');
      $$('[data-import]').forEach(function (x) { x.classList.toggle('active', x === b); });
      $('#importText').placeholder = importMode === 'json'
        ? '{\n  "name": "我的音源",\n  "template": { "search": { "url": "…{keyword}…", "list": "data.songs" } }\n}'
        : (importMode === 'url' ? 'https://example.com/lx-source.js' : '粘贴洛雪自定义源脚本…');
    });
  });
  $('#btnImport').addEventListener('click', function () { importSource($('#importText').value); });
  $('#btnPickScript').addEventListener('click', function () {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.js,.json,text/plain';
    input.addEventListener('change', function () {
      var f = input.files[0];
      if (!f) return;
      f.text().then(function (t) {
        importMode = /\.json$/i.test(f.name) ? 'json' : 'js';
        $$('[data-import]').forEach(function (x) { x.classList.toggle('active', x.getAttribute('data-import') === importMode); });
        $('#importText').value = t;
        importSource(t);
      });
    });
    input.click();
  });

  // =====================================================================
  // 全屏播放页
  // =====================================================================
  function openPlayer() {
    $('#player').hidden = false;
    renderPlayer();
    if (S.showLyrics) renderLyric();
    document.body.style.overflow = 'hidden';
  }
  function closePlayer() {
    $('#player').hidden = true;
    document.body.style.overflow = '';
  }
  $('#playerClose').addEventListener('click', closePlayer);
  $('#playerLyricBtn').addEventListener('click', function () {
    S.showLyrics = !S.showLyrics;
    $('#lyricWrap').hidden = !S.showLyrics;
    $('#coverWrap').hidden = S.showLyrics;
    renderLyric();
    $('#playerLyricBtn').style.color = S.showLyrics ? 'var(--acc)' : '';
  });

  $('#btnPlay').addEventListener('click', togglePlay);
  $('#btnPrev').addEventListener('click', prev);
  $('#btnNext').addEventListener('click', function () { next(false); });
  $('#btnShuffle').addEventListener('click', function () {
    state.settings.shuffle = !state.settings.shuffle;
    Store.save(); renderPlayer();
    toast(state.settings.shuffle ? '随机播放' : '顺序播放');
  });
  $('#btnRepeat').addEventListener('click', function () {
    state.settings.repeatMode = state.settings.repeatMode === 'one' ? 'all' : 'one';
    Store.save(); renderPlayer();
    toast(state.settings.repeatMode === 'one' ? '单曲循环' : '列表循环');
  });

  var seeking = false;
  $('#seekBar').addEventListener('input', function () {
    seeking = true;
    var v = Number($('#seekBar').value) / 1000;
    $('#posNow').textContent = fmtTime(v * S.dur);
  });
  $('#seekBar').addEventListener('change', function () {
    var v = Number($('#seekBar').value) / 1000;
    var el = currentAudio();
    if (S.dur) el.currentTime = v * S.dur;
    seeking = false;
  });

  // 歌词工具
  $('#lyricMinus').addEventListener('click', function () { shiftLyric(-0.5); });
  $('#lyricPlus').addEventListener('click', function () { shiftLyric(0.5); });
  $('#lyricReset').addEventListener('click', function () { shiftLyric(-S.lyricOffset); });
  $('#lyricRetry').addEventListener('click', function () {
    var t = currentTrack(); if (!t) return;
    Store.lyricSet(t.id, '');
    loadLyrics(t);
    toast('已重新获取歌词');
  });
  $('#lyricImport').addEventListener('click', function () {
    var t = currentTrack(); if (t) askLyric(t);
  });
  function shiftLyric(delta) {
    S.lyricOffset = Math.round((S.lyricOffset + delta) * 10) / 10;
    var t = currentTrack();
    if (t) { state.settings['lyricShift_' + t.id] = S.lyricOffset; Store.save(); }
    syncLyric(true);
    toast('歌词偏移 ' + (S.lyricOffset > 0 ? '+' : '') + S.lyricOffset + 's');
  }

  // =====================================================================
  // 划屏手势
  // =====================================================================
  // 播放页：左右切歌、下滑收起
  (function () {
    var sx = 0, sy = 0, tracking = false, moved = false;
    var stage = $('#playerInner');
    stage.addEventListener('pointerdown', function (e) {
      if (e.target.closest('input,button')) return;
      sx = e.clientX; sy = e.clientY; tracking = true; moved = false;
    });
    stage.addEventListener('pointermove', function (e) {
      if (!tracking) return;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) > 12 || Math.abs(dy) > 12) moved = true;
      if (Math.abs(dx) > Math.abs(dy) * 1.2 && Math.abs(dx) > 10) {
        stage.style.transform = 'translateX(' + dx * 0.35 + 'px)';
      } else if (dy > 10) {
        stage.style.transform = 'translateY(' + dy * 0.4 + 'px)';
      }
    });
    stage.addEventListener('pointerup', function (e) {
      if (!tracking) return;
      tracking = false;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      stage.style.transform = '';
      stage.style.transition = 'transform .2s';
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        if (dx < 0) { toast('下一首'); next(false); }
        else { toast('上一首'); prev(); }
      } else if (dy > 90 && Math.abs(dx) < 70) {
        closePlayer();
      }
    });
    stage.addEventListener('pointercancel', function () { tracking = false; stage.style.transform = ''; });
    $('#player').addEventListener('wheel', function (e) {
      if (e.deltaY > 40) closePlayer();
    }, { passive: true });
  })();

  // 主页四页签左右滑动
  (function () {
    var ORDER = ['library', 'search', 'effects', 'sources'];
    var sx = 0, sy = 0, tracking = false;
    var main = $('#main');
    main.addEventListener('pointerdown', function (e) {
      if (e.target.closest('input,textarea')) return;
      if (e.target.closest('[type=range]')) return;
      sx = e.clientX; sy = e.clientY; tracking = true;
    });
    main.addEventListener('pointerup', function (e) {
      if (!tracking) return;
      tracking = false;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      if (S.view === 'playlist') {
        if (dx > 0) switchTab('library');
        return;
      }
      var i = ORDER.indexOf(S.tab);
      if (dx < 0) i = Math.min(ORDER.length - 1, i + 1);
      else i = Math.max(0, i - 1);
      switchTab(ORDER[i]);
    });
  })();

  // 键盘（桌面）
  window.addEventListener('resize', function () { if (S.showLyrics) setTimeout(function () { syncLyric(true); }, 60); });

  document.addEventListener('keydown', function (e) {
    if (/input|textarea/i.test(e.target.tagName)) return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    if (e.code === 'ArrowRight') next(false);
    if (e.code === 'ArrowLeft') prev();
    if (e.code === 'Escape') { if (!$('#modal').hidden) closeModal(); else if (!$('#player').hidden) closePlayer(); }
  });

  // =====================================================================
  // 启动
  // =====================================================================
  function boot() {
    if (!state.library) state.library = [];
    applyVolume(state.settings.volume == null ? 0.85 : state.settings.volume);

    // 首次使用的音源：内置 iTunes
    if (!state.activeSourceId || !Sources.findSource(state.activeSourceId)) {
      state.activeSourceId = 'wyx';
      Store.save();
    }

    renderLibrary();
    renderSources();
    renderPresets();
    renderEq();
    renderAdv();
    renderFxLabels();
    renderMini();
    switchTab('library');
    loadHome(false);

    if (!state.settings.proxy) {
      state.settings.proxy = '/api/proxy';
      Store.save();
    }
  }

  boot();

  // 调试出口：便于排查播放状态（不影响功能）
  window.MT.app = {
    S: S, A: A,
    get engine() { return engine; },
    play: playTrack, toggle: togglePlay, preset: setPreset,
    search: doSearch, setProxy: function (u) { state.settings.proxy = u; Store.save(); }
  };
})();