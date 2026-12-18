/* 慢听 ManTing · 本地存储（收藏 / 最近 / 歌单 / 音源 / 设置 / 歌词缓存） */
(function () {
  'use strict';

  var KEY = 'manting.state.v1';
  var LRC_KEY = 'manting.lyrics.v1';

  var state = {
    library: [],            // Track[] 本地/直链曲目
    favorites: [],          // Track[]
    recents: [],            // {track, at}
    playlists: [],          // {id, name, tracks: Track[], createdAt}
    sources: [],            // 音源定义
    activeSourceId: '',
    settings: {
      theme: 'dark',
      volume: 0.85,
      proxy: '/api/proxy',
      presetId: 'smart',
      playbackRate: 1
    }
  };

  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      if (raw) {
        var o = JSON.parse(raw);
        state.library = o.library || [];
        state.favorites = o.favorites || [];
        state.recents = o.recents || [];
        state.playlists = o.playlists || [];
        state.sources = o.sources || [];
        state.activeSourceId = o.activeSourceId || '';
        state.settings = Object.assign(state.settings, o.settings || {});
      }
    } catch (e) { /* 忽略损坏数据 */ }
    return state;
  }

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* 配额满时静默 */ }
  }

  var lyrics = {};
  function loadLyrics() {
    try {
      var raw = localStorage.getItem(LRC_KEY);
      if (raw) lyrics = JSON.parse(raw) || {};
    } catch (e) { lyrics = {}; }
  }
  function lyricGet(id) { return lyrics[id] || ''; }
  function lyricSet(id, text) {
    if (!id || !text) return;
    lyrics[id] = String(text).slice(0, 60000);
    // 控制体积：超过 60 首就丢最早的一半
    var keys = Object.keys(lyrics);
    if (keys.length > 60) {
      keys.slice(0, keys.length - 40).forEach(function (k) { delete lyrics[k]; });
    }
    try { localStorage.setItem(LRC_KEY, JSON.stringify(lyrics)); } catch (e) {}
  }

  function uid(prefix) {
    return (prefix || 'x') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  window.MT = window.MT || {};
  window.MT.Store = {
    state: state, load: load, save: save, uid: uid,
    loadLyrics: loadLyrics, lyricGet: lyricGet, lyricSet: lyricSet
  };
})();