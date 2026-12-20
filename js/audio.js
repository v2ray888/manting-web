/*
 * 慢听 ManTing · Web Audio 音效引擎
 * 与 Android 端 dsp/DspEngine.kt 的参数映射逐项对齐：
 *   10 段参量 EQ(Q=1.41) → 低频搁架 85Hz + 谐波激励 → 临场感三节点
 *   → M/S 声场宽度 + 对侧延时串音 → 卷积混响 → 三段压缩 + 补偿增益
 *   → 软饱和 → 软限幅 → 输出增益
 */
(function () {
  'use strict';

  var EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

  function dbToGain(db) { return Math.pow(10, db / 20); }

  function saturationCurve(drive, norm) {
    var n = 4096, c = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var x = (i / (n - 1)) * 2 - 1;
      c[i] = Math.tanh(x * drive) * norm;
    }
    return c;
  }

  function limiterCurve() {
    var n = 8192, T = 0.82, C = 0.99, c = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var x = (i / (n - 1)) * 2 - 1;
      var a = Math.abs(x);
      if (a <= T) c[i] = x;
      else {
        var y = T + (C - T) * Math.tanh((a - T) / (C - T));
        c[i] = x < 0 ? -y : y;
      }
    }
    return c;
  }

  // 程序化生成混响脉冲：指数衰减噪声 + 一阶低通（damp 越大越暗）
  function makeImpulse(ctx, seconds, damp) {
    var len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
    var buf = ctx.createBuffer(2, len, ctx.sampleRate);
    var k = 0.12 + (1 - damp) * 0.72;
    for (var ch = 0; ch < 2; ch++) {
      var d = buf.getChannelData(ch);
      var lp = 0;
      for (var i = 0; i < len; i++) {
        var t = i / len;
        var env = Math.pow(1 - t, 2.4);
        var noise = Math.random() * 2 - 1;
        lp += k * (noise - lp);
        d[i] = lp * env * 0.9;
      }
      // 前 18ms 淡入，模拟预延迟
      var pre = Math.floor(ctx.sampleRate * 0.018);
      for (var p = 0; p < pre && p < len; p++) d[p] *= p / pre;
    }
    return buf;
  }

  function AudioEngine() {
    this.ctx = null;
    this.audio = null;
    this.src = null;
    this.built = false;
    this.preset = null;
    this.volume = 0.85;
    this._ir = null;
    this._n = null;
    this.useWorklet = false;
    this.aw = null;
    this._coreP = null;
    this._irCache = {};
  }

  function q10(v) {
    return Math.round(Math.min(Math.max(typeof v === 'number' ? v : 0, 0), 1) * 10) / 10;
  }

  AudioEngine.prototype.attach = function (audioEl) {
    var self = this;
    this.audio = audioEl;
    audioEl.crossOrigin = 'anonymous';
    audioEl.addEventListener('volumechange', function () {
      if (self.preset) self.apply(self.preset);
    });
    return this;
  };

  /** 首次播放时创建 AudioContext（浏览器要求用户手势触发）。 */
  AudioEngine.prototype.ensure = function () {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return this.ctx;
    }
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('当前浏览器不支持 Web Audio');
    var ctx;
    try {
      // 与 Android 端一致跑 48kHz，避免浏览器自行重采样导致高频细节差异
      ctx = new AC({ latencyHint: 'playback', sampleRate: 48000 });
    } catch (e) {
      ctx = new AC({ latencyHint: 'playback' });
    }
    this.ctx = ctx;
    this._build(ctx);
    return ctx;
  };

  AudioEngine.prototype._build = function (ctx) {
    var n = {};
    this._n = n;

    n.input = ctx.createGain();
    this.src = ctx.createMediaElementSource(this.audio);

    // ---- 1) 10 段参量 EQ ----
    n.eq = [];
    var prev = this.src;
    for (var i = 0; i < EQ_FREQS.length; i++) {
      var f = ctx.createBiquadFilter();
      f.type = 'peaking';
      f.frequency.value = EQ_FREQS[i];
      f.Q.value = 1.41;
      f.gain.value = 0;
      prev.connect(f);
      prev = f;
      n.eq.push(f);
    }
    prev.connect(n.input);

    // ---- 2) 低频搁架 + 谐波激励（并行支路）----
    n.bassShelf = ctx.createBiquadFilter();
    n.bassShelf.type = 'lowshelf';
    n.bassShelf.frequency.value = 85;
    n.bassShelf.Q.value = 0.7;
    n.input.connect(n.bassShelf);

    var excLp1 = ctx.createBiquadFilter(); excLp1.type = 'lowpass'; excLp1.frequency.value = 150;
    var excLp2 = ctx.createBiquadFilter(); excLp2.type = 'lowpass'; excLp2.frequency.value = 150;
    var excHp = ctx.createBiquadFilter(); excHp.type = 'highpass'; excHp.frequency.value = 45;
    n.excDrive = ctx.createWaveShaper();
    n.excDrive.curve = saturationCurve(3, 1 / Math.tanh(3));
    n.excDrive.oversample = '2x';
    n.excGain = ctx.createGain();
    n.excGain.gain.value = 0;
    n.bassShelf.connect(excLp1);
    excLp1.connect(excLp2);
    excLp2.connect(n.excDrive);
    n.excDrive.connect(excHp);
    excHp.connect(n.excGain);

    // 主链汇合点（搁架 + 激励支路相加）
    n.afterBass = ctx.createGain();
    n.bassShelf.connect(n.afterBass);
    n.excGain.connect(n.afterBass);

    // ---- 3) 临场感：2.8k 抬 / 320 去浑 / 6.5k 空气 ----
    n.presence = ctx.createBiquadFilter();
    n.presence.type = 'peaking'; n.presence.frequency.value = 2800; n.presence.Q.value = 0.9;
    n.mud = ctx.createBiquadFilter();
    n.mud.type = 'peaking'; n.mud.frequency.value = 320; n.mud.Q.value = 1.1;
    n.air = ctx.createBiquadFilter();
    n.air.type = 'highshelf'; n.air.frequency.value = 6500; n.air.Q.value = 0.7;

    n.afterBass.connect(n.presence);
    n.presence.connect(n.mud);
    n.mud.connect(n.air);

    // ---- 4) 声场：M/S 加宽 + 对侧延时串音 ----
    var split = ctx.createChannelSplitter(2);
    n.air.connect(split);

    var gML = ctx.createGain(); gML.gain.value = 0.5;
    var gMR = ctx.createGain(); gMR.gain.value = 0.5;
    var gSL = ctx.createGain(); gSL.gain.value = 0.5;
    var gSR = ctx.createGain(); gSR.gain.value = -0.5;
    split.connect(gML, 0); split.connect(gMR, 1);
    split.connect(gSL, 0); split.connect(gSR, 1);

    n.mid = ctx.createGain();
    gML.connect(n.mid); gMR.connect(n.mid);

    n.side = ctx.createGain();
    gSL.connect(n.side); gSR.connect(n.side);

    var outL = ctx.createGain();
    var outR = ctx.createGain();
    n.mid.connect(outL);
    n.mid.connect(outR);
    n.sideL = ctx.createGain(); n.sideL.gain.value = 1;
    n.sideR = ctx.createGain(); n.sideR.gain.value = -1;
    n.side.connect(n.sideL); n.sideL.connect(outL);
    n.side.connect(n.sideR); n.sideR.connect(outR);

    // 对侧串音（早期反射感）
    var dL = ctx.createDelay(0.2); dL.delayTime.value = 0.016;
    var dR = ctx.createDelay(0.2); dR.delayTime.value = 0.019;
    n.xL = ctx.createGain(); n.xL.gain.value = 0;
    n.xR = ctx.createGain(); n.xR.gain.value = 0;
    split.connect(dL, 0); dL.connect(n.xL); n.xL.connect(outR);
    split.connect(dR, 1); dR.connect(n.xR); n.xR.connect(outL);

    n.merge = ctx.createChannelMerger(2);
    outL.connect(n.merge, 0, 0);
    outR.connect(n.merge, 0, 1);

    // ---- 5) 混响（干湿并行）----
    n.dry = ctx.createGain(); n.dry.gain.value = 1;
    n.conv = ctx.createConvolver();
    n.conv.normalize = true;
    n.wet = ctx.createGain(); n.wet.gain.value = 0;
    n.revSum = ctx.createGain();
    n.merge.connect(n.dry); n.dry.connect(n.revSum);
    n.merge.connect(n.conv); n.conv.connect(n.wet); n.wet.connect(n.revSum);

    // ---- 6) 三段压缩 ----
    function band(type, freq, order) {
      var g = ctx.createGain();
      var node = g;
      for (var i = 0; i < order; i++) {
        var f = ctx.createBiquadFilter();
        f.type = type; f.frequency.value = freq; f.Q.value = 0.707;
        node.connect(f); node = f;
      }
      return { head: g, tail: node };
    }
    var lowB = band('lowpass', 180, 2);
    var midB = band('highpass', 180, 2);
    var midB2 = band('lowpass', 4000, 2);
    var highB = band('highpass', 4000, 2);
    n.revSum.connect(lowB.head);
    n.revSum.connect(midB.head);
    n.revSum.connect(highB.head);
    midB.tail.connect(midB2.head);

    n.cLow = ctx.createDynamicsCompressor();
    n.cMid = ctx.createDynamicsCompressor();
    n.cHigh = ctx.createDynamicsCompressor();
    [n.cLow, n.cMid, n.cHigh].forEach(function (c) { c.knee.value = 6; c.attack.value = 0.008; c.release.value = 0.12; });

    lowB.tail.connect(n.cLow);
    midB2.tail.connect(n.cMid);
    highB.tail.connect(n.cHigh);

    n.compSum = ctx.createGain();
    n.cLow.connect(n.compSum);
    n.cMid.connect(n.compSum);
    n.cHigh.connect(n.compSum);
    n.makeup = ctx.createGain(); n.makeup.gain.value = 1;
    n.compSum.connect(n.makeup);

    // ---- 7) 软饱和 ----
    n.warm = ctx.createWaveShaper();
    n.warm.curve = saturationCurve(1, 1);
    n.warm.oversample = '2x';
    n.warmGain = ctx.createGain(); n.warmGain.gain.value = 1;
    n.makeup.connect(n.warm);
    n.warm.connect(n.warmGain);

    // ---- 7.5) 动态等响补偿（音量小时补低频与空气）----
    n.loudLow = ctx.createBiquadFilter();
    n.loudLow.type = 'lowshelf'; n.loudLow.frequency.value = 90;
    n.loudHigh = ctx.createBiquadFilter();
    n.loudHigh.type = 'highshelf'; n.loudHigh.frequency.value = 8000;
    n.warmGain.connect(n.loudLow);
    n.loudLow.connect(n.loudHigh);

    // ---- 8) 软限幅 ----
    n.limiter = ctx.createWaveShaper();
    n.limiter.curve = limiterCurve();
    n.limiter.oversample = '4x';
    n.loudHigh.connect(n.limiter);

    // ---- 9) 输出增益 ----
    n.out = ctx.createGain(); n.out.gain.value = 1;
    n.limiter.connect(n.out);

    n.analyser = ctx.createAnalyser();
    n.analyser.fftSize = 2048;
    n.out.connect(n.analyser);
    n.analyser.connect(ctx.destination);

    this.built = true;
    this._ir = null;
    this._initWorklet();
  };

  /** 载入 AudioWorklet（与 Android DspEngine 同一套算法）；失败则保留节点链回退。 */
  AudioEngine.prototype._initWorklet = function () {
    var self = this, ctx = this.ctx;
    if (!ctx || !ctx.audioWorklet || typeof window.AudioWorkletNode === 'undefined') return;
    if (this._awP) return this._awP;
    this._awP = ctx.audioWorklet.addModule('js/dsp-processor.js?v=20261221040431').then(function () {
      var node = new AudioWorkletNode(ctx, 'mt-dsp', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers'
      });
      self.aw = node;
      try { self.src.disconnect(); } catch (e) { /* 未连接时忽略 */ }
      self.src.connect(node);
      node.connect(self._n.analyser);
      self.useWorklet = true;
      if (self.preset) self.apply(self.preset);
      self._prewarm();
      return node;
    }).catch(function (e) {
      if (self.aw) {
        if (window.console) console.warn('[manting] 音效预热出错（不影响音效）', e);
        return;
      }
      self.useWorklet = false;
      if (window.console) console.warn('[manting] AudioWorklet 不可用，使用节点链', e);
    });
    return this._awP;
  };

  AudioEngine.prototype._core = function () {
    if (!this._coreP) this._coreP = import('./dsp-core.js?v=20261221040431');
    return this._coreP;
  };

  AudioEngine.prototype._getIr = function (size, damp) {
    if (!this.ctx) return null;
    var key = this.ctx.sampleRate + '_' + q10(size) + '_' + q10(damp);
    return this._irCache[key] || null;
  };

  /** 空闲时把各预设用到的混响 IR 先在主线程算好，避免切音效时音频线程停顿。 */
  AudioEngine.prototype._prewarm = function () {
    var self = this;
    if (this._warmStarted) return;
    this._warmStarted = true;
    var list = window.MT_PRESETS || (window.MT && window.MT.PRESETS) || [];
    var seen = {}, jobs = [];
    list.forEach(function (p) {
      var sz = p.reverbSize == null ? 0.6 : p.reverbSize;
      var dp = p.reverbDamp == null ? 0.45 : p.reverbDamp;
      var k = q10(sz) + '/' + q10(dp);
      if (!seen[k]) { seen[k] = 1; jobs.push([sz, dp]); }
    });
    var idle = window.requestIdleCallback
      ? function (fn) { window.requestIdleCallback(fn, { timeout: 1200 }); }
      : function (fn) { setTimeout(fn, 120); };
    function step() {
      if (!jobs.length || !self.ctx) return;
      var j = jobs.shift();
      self._core().then(function (m) {
        var fs = self.ctx.sampleRate;
        var key = fs + '_' + q10(j[0]) + '_' + q10(j[1]);
        if (!self._irCache[key]) {
          try { self._irCache[key] = m.buildIrSamples(fs, j[0], j[1]); } catch (e) { /* 忽略单个失败 */ }
        }
        idle(step);
      }).catch(function () {});
    }
    setTimeout(function () { idle(step); }, 600);
  };

  /** 应用一组预设参数（对应 EffectParams）。 */
  AudioEngine.prototype.apply = function (p) {
    if (!this.ctx) return;
    this.preset = p;
    if (this.useWorklet && this.aw) {
      var sz = p.reverbSize == null ? 0.6 : p.reverbSize;
      var dp = p.reverbDamp == null ? 0.45 : p.reverbDamp;
      var ir = this._getIr(sz, dp);
      if (!ir) {
        var self = this;
        this._core().then(function (m) {
          var key = self.ctx.sampleRate + '_' + q10(sz) + '_' + q10(dp);
          if (!self._irCache[key]) self._irCache[key] = m.buildIrSamples(self.ctx.sampleRate, sz, dp);
          if (self.preset === p) self.apply(p);
        }).catch(function () {});
      }
      this.aw.port.postMessage({
        type: 'params',
        params: {
          enabled: p.enabled === false ? false : true,
          presetId: p.id || 'custom',
          eq: (p.eq || []).slice(),
          bassBoost: p.bassBoost || 0,
          clarity: p.clarity || 0,
          width: p.width || 0,
          surround: p.surround || 0,
          reverb: p.reverb || 0,
          reverbSize: sz,
          reverbDamp: dp,
          compressor: p.compressor || 0,
          loudness: p.loudness || 0,
          warmth: p.warmth || 0,
          gainDb: p.gainDb || 0,
          toneCut: p.toneCut || 0
        },
        volume: this.audio ? this.audio.volume : 1,
        ir: ir || null
      });
      return;
    }
    var n = this._n, ctx = this.ctx, t = ctx.currentTime, k = 0.03;

    for (var i = 0; i < n.eq.length; i++) {
      n.eq[i].gain.setTargetAtTime(p.eq ? (p.eq[i] || 0) : 0, t, k);
    }
    n.bassShelf.gain.setTargetAtTime((p.bassBoost || 0) * 6, t, k);
    n.excGain.gain.setTargetAtTime((p.bassBoost || 0) * 0.12, t, k);

    n.presence.gain.setTargetAtTime((p.clarity || 0) * 3.6, t, k);
    n.mud.gain.setTargetAtTime(-(p.clarity || 0) * 1.8, t, k);
    n.air.gain.setTargetAtTime((p.clarity || 0) * 1.8, t, k);

    var w = 1 + (p.width || 0) * 0.8;
    n.sideL.gain.setTargetAtTime(w, t, k);
    n.sideR.gain.setTargetAtTime(-w, t, k);

    var sx = (p.surround || 0) * 0.32;
    n.xL.gain.setTargetAtTime(sx, t, k);
    n.xR.gain.setTargetAtTime(sx, t, k);

    // 混响：尺寸/阻尼变化才重建 IR
    var size = p.reverbSize == null ? 0.6 : p.reverbSize;
    var damp = p.reverbDamp == null ? 0.45 : p.reverbDamp;
    var key = size.toFixed(2) + '/' + damp.toFixed(2);
    if (key !== this._ir) {
      this._ir = key;
      n.conv.buffer = makeImpulse(ctx, 0.35 + size * 2.6, damp);
    }
    n.wet.gain.setTargetAtTime((p.reverb || 0) * 0.95, t, k);

    var c = p.compressor || 0;
    if (c > 0.001) {
      n.cLow.threshold.setTargetAtTime(-9 - c * 9, t, k);
      n.cMid.threshold.setTargetAtTime(-6 - c * 10, t, k);
      n.cHigh.threshold.setTargetAtTime(-4 - c * 9, t, k);
      n.cLow.ratio.setTargetAtTime(1 + c * 5, t, k);
      n.cMid.ratio.setTargetAtTime(1 + c * 3, t, k);
      n.cHigh.ratio.setTargetAtTime(1 + c * 2.2, t, k);
      n.cLow.attack.setTargetAtTime(0.012, t, k);
      n.cLow.release.setTargetAtTime(0.16, t, k);
      n.cMid.attack.setTargetAtTime(0.006, t, k);
      n.cMid.release.setTargetAtTime(0.12, t, k);
      n.cHigh.attack.setTargetAtTime(0.003, t, k);
      n.cHigh.release.setTargetAtTime(0.09, t, k);
    } else {
      [n.cLow, n.cMid, n.cHigh].forEach(function (cc) { cc.threshold.setTargetAtTime(0, t, k); cc.ratio.setTargetAtTime(1, t, k); });
    }
    n.makeup.gain.setTargetAtTime(dbToGain(c * 3), t, k);

    var wm = p.warmth || 0;
    var drive = 1 + wm * 2.6;
    n.warm.curve = saturationCurve(drive, 1 / Math.tanh(drive));
    n.warmGain.gain.setTargetAtTime(1 / (1 + wm * 1.2), t, k);

    // 自动预留余量：按正增益 EQ 与低频/人声提升估算峰值抬升
    var boost = 0;
    var g = p.eq || [];
    for (var j = 0; j < g.length; j++) if (g[j] > 0) boost += g[j];
    boost = Math.min(boost, 6) * 0.28 + (p.bassBoost || 0) * 1.1 + (p.clarity || 0) * 0.8;
    boost = Math.max(0, Math.min(boost, 4));
    var preamp = dbToGain(-boost);
    var outDb = (p.gainDb || 0);
    n.out.gain.setTargetAtTime(dbToGain(outDb) * preamp, t, k);

    this.applyLoudness(p.loudness || 0);
  };

  /** 动态等响补偿：音量越小，低频与高频补得越多（对应 Android 的 loudness）。 */
  AudioEngine.prototype.applyLoudness = function (amount) {
    if (!this.ctx || !this._n) return;
    var v = this.audio ? this.audio.volume : 1;
    var comp = amount * (1 - v) * 5.5;
    var t = this.ctx.currentTime;
    if (this._n.loudLow) {
      this._n.loudLow.gain.setTargetAtTime(comp, t, 0.05);
      this._n.loudHigh.gain.setTargetAtTime(comp * 0.7, t, 0.05);
    }
  };

  /** 关闭音效：等响一条平直曲线。 */
  AudioEngine.prototype.bypass = function () {
    if (!this.ctx) return;
    if (this.useWorklet && this.aw) {
      this.preset = { enabled: false, reverbSize: 0.6, reverbDamp: 0.45 };
      this.aw.port.postMessage({
        type: 'params',
        params: { enabled: false, presetId: 'flat', eq: [] },
        volume: this.audio ? this.audio.volume : 1,
        ir: null
      });
      return;
    }
    var flat = {
      eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      bassBoost: 0, clarity: 0, width: 0, surround: 0,
      reverb: 0, reverbSize: 0.4, reverbDamp: 0.5,
      compressor: 0, loudness: 0, warmth: 0, gainDb: 0
    };
    this.apply(flat);
  };

  AudioEngine.prototype.setVolume = function (v) {
    if (this.audio) this.audio.volume = v;
    this.volume = v;
    if (this.useWorklet && this.aw) {
      this.aw.port.postMessage({ type: 'volume', volume: v });
      return;
    }
    if (this.preset) this.applyLoudness(this.preset.loudness || 0);
  };

  window.MT = window.MT || {};
  window.MT.AudioEngine = AudioEngine;
})();