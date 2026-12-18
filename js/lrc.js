/* 慢听 ManTing · LRC 解析（与 Android data/Lrc.kt 对齐） */
(function () {
  'use strict';
  var TIME = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  var OFFSET = /\[offset:\s*([+-]?\d+)\]/i;

  function parse(text) {
    if (!text) return [];
    var lines = [];
    var offset = 0;
    var raw = String(text).split(/\r?\n/);
    for (var i = 0; i < raw.length; i++) {
      var line = raw[i].trim();
      if (!line) continue;
      var om = OFFSET.exec(line);
      if (om) { offset = parseInt(om[1], 10) || 0; continue; }
      TIME.lastIndex = 0;
      var ms = [], m;
      while ((m = TIME.exec(line)) !== null) ms.push(m);
      if (!ms.length) continue;
      var content = line.substring(ms[ms.length - 1].index + ms[ms.length - 1][0].length).trim();
      if (!content) continue;
      for (var j = 0; j < ms.length; j++) {
        var mm = parseInt(ms[j][1], 10) || 0;
        var ss = parseInt(ms[j][2], 10) || 0;
        var fracStr = ms[j][3] || '';
        var frac = 0;
        if (fracStr.length === 1) frac = (parseInt(fracStr, 10) || 0) * 100;
        else if (fracStr.length === 2) frac = (parseInt(fracStr, 10) || 0) * 10;
        else if (fracStr.length >= 3) frac = parseInt(fracStr.substring(0, 3), 10) || 0;
        lines.push({ t: mm * 60000 + ss * 1000 + frac, text: content });
      }
    }
    if (!lines.length) return [];
    lines.sort(function (a, b) { return a.t - b.t; });
    if (offset) lines.forEach(function (l) { l.t = Math.max(0, l.t + offset); });
    return lines;
  }

  function indexAt(lines, posMs) {
    var lo = 0, hi = lines.length - 1, ans = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (lines[mid].t <= posMs) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }

  function plain(text) {
    return String(text || '').split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
  }

  window.MT = window.MT || {};
  window.MT.Lrc = { parse: parse, indexAt: indexAt, plain: plain };
})();