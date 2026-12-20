/*
 * 慢听 ManTing · DSP 核心（Web 版）
 * 逐行移植自 Android 端 dsp/DspEngine.kt + FreeverbStereo.kt + Biquad.kt，
 * 目标是与安卓完全同一套算法、同一处理顺序、同一系数，逐样本可对拍。
 *
 * 信号流：
 *   10 段参量均衡 → 超重低音（低频搁架 + 谐波激励）→ 清澈人声（凸起/去浑浊/空气感 + 中置聚焦 + 齿音抑制）
 *   → 复古暖度（软饱和）→ 声场宽度(M/S) + 3D 环绕（对侧延时串音 + 早期反射）
 *   → 卷积混响（分块 FFT）→ 动态等响补偿 → 三频动态压缩 → 输出增益 → 软限幅
 */

const PI = Math.PI;
const F = Math.fround;  // Kotlin 侧全部是 Float（float32），关键运算按 float32 舍入才能逐样本对齐
const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const LIMIT_THRESHOLD = 0.82;
const LIMIT_CEILING = 0.99;

// ---------------------------------------------------------------------------
// 二阶 IIR（Transposed Direct Form II，RBJ cookbook）
// ---------------------------------------------------------------------------
class Biquad {
  constructor() {
    this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0;
    this.z1 = new Float64Array(2);
    this.z2 = new Float64Array(2);
  }
  get isBypassed() {
    return this.b0 === 1 && this.b1 === 0 && this.b2 === 0 && this.a1 === 0 && this.a2 === 0;
  }
  reset() {
    this.z1[0] = 0; this.z1[1] = 0; this.z2[0] = 0; this.z2[1] = 0;
  }
  setIdentity() {
    this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0;
  }
  setCoeffs(nb0, nb1, nb2, na0, na1, na2) {
    if (na0 === 0 || Number.isNaN(na0)) { this.setIdentity(); return; }
    const inv = 1 / na0;
    const fb0 = nb0 * inv, fb1 = nb1 * inv, fb2 = nb2 * inv;
    const fa1 = na1 * inv, fa2 = na2 * inv;
    if (fb0 === this.b0 && fb1 === this.b1 && fb2 === this.b2 && fa1 === this.a1 && fa2 === this.a2) return;
    this.b0 = F(fb0); this.b1 = F(fb1); this.b2 = F(fb2); this.a1 = F(fa1); this.a2 = F(fa2);
  }
  setPeaking(fs, fc, q, gainDb) {
    if (gainDb === 0) { this.setIdentity(); return; }
    const f = Math.min(Math.max(fc, 10), fs * 0.45);
    const w0 = 2 * PI * f / fs;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Math.max(q, 0.05));
    const a = Math.pow(10, gainDb / 40);
    this.setCoeffs(1 + alpha * a, -2 * cw, 1 - alpha * a,
      1 + alpha / a, -2 * cw, 1 - alpha / a);
  }
  setLowShelf(fs, fc, q, gainDb) {
    if (gainDb === 0) { this.setIdentity(); return; }
    const f = Math.min(Math.max(fc, 10), fs * 0.45);
    const w0 = 2 * PI * f / fs;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Math.max(q, 0.05));
    const a = Math.pow(10, gainDb / 40);
    const sa = 2 * Math.sqrt(a) * alpha;
    this.setCoeffs(
      a * ((a + 1) - (a - 1) * cw + sa),
      2 * a * ((a - 1) - (a + 1) * cw),
      a * ((a + 1) - (a - 1) * cw - sa),
      (a + 1) + (a - 1) * cw + sa,
      -2 * ((a - 1) + (a + 1) * cw),
      (a + 1) + (a - 1) * cw - sa
    );
  }
  setHighShelf(fs, fc, q, gainDb) {
    if (gainDb === 0) { this.setIdentity(); return; }
    const f = Math.min(Math.max(fc, 10), fs * 0.45);
    const w0 = 2 * PI * f / fs;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Math.max(q, 0.05));
    const a = Math.pow(10, gainDb / 40);
    const sa = 2 * Math.sqrt(a) * alpha;
    this.setCoeffs(
      a * ((a + 1) + (a - 1) * cw + sa),
      -2 * a * ((a - 1) + (a + 1) * cw),
      a * ((a + 1) + (a - 1) * cw - sa),
      (a + 1) - (a - 1) * cw + sa,
      2 * ((a - 1) - (a + 1) * cw),
      (a + 1) - (a - 1) * cw - sa
    );
  }
  setHighPass(fs, fc, q) {
    if (fc <= 0) { this.setIdentity(); return; }
    const f = Math.min(Math.max(fc, 5), fs * 0.45);
    const w0 = 2 * PI * f / fs;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Math.max(q, 0.05));
    this.setCoeffs((1 + cw) / 2, -(1 + cw), (1 + cw) / 2, 1 + alpha, -2 * cw, 1 - alpha);
  }
  setLowPass(fs, fc, q) {
    if (fc >= fs * 0.45) { this.setIdentity(); return; }
    const f = Math.min(Math.max(fc, 10), fs * 0.45);
    const w0 = 2 * PI * f / fs;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Math.max(q, 0.05));
    this.setCoeffs((1 - cw) / 2, 1 - cw, (1 - cw) / 2, 1 + alpha, -2 * cw, 1 - alpha);
  }
  process(ch, x) {
    const y = F(F(this.b0 * x) + this.z1[ch]);
    this.z1[ch] = F(F(F(this.b1 * x) - F(this.a1 * y)) + this.z2[ch]);
    this.z2[ch] = F(F(this.b2 * x) - F(this.a2 * y));
    return y;
  }
}

// ---------------------------------------------------------------------------
// 随机数：完全复现 Kotlin 的 XorWowRandom，保证 IR 噪声与安卓逐位一致
// ---------------------------------------------------------------------------
class XorWowRandom {
  // 与 Kotlin 2.0 stdlib 的 Random(seed) 完全一致：XorWowRandom(seed, 0)，
  // 即 x=seed、y=z=w=0、v=~seed、addend=seed<<10，并在构造时预热 64 次。
  constructor(seed) {
    seed |= 0;
    this.x = seed; this.y = 0; this.z = 0; this.w = 0;
    this.v = (~seed) | 0;
    this.addend = (seed << 10) | 0;
    if ((this.x | this.y | this.z | this.w | this.v) === 0) this.x = 1;
    for (let i = 0; i < 64; i++) this.nextInt();
  }
  nextInt() {
    let t = this.x;
    t = (t ^ (t >>> 2)) | 0;
    this.x = this.y; this.y = this.z; this.z = this.w; this.w = this.v;
    this.v = (this.v ^ ((this.v << 4) | 0) ^ (t ^ ((t << 1) | 0))) | 0;
    this.addend = (this.addend + 362437) | 0;
    return (this.v + this.addend) | 0;
  }
  nextFloat() {
    return (this.nextInt() >>> 8) / 16777216;
  }
}

// ---------------------------------------------------------------------------
// 分块 FFT 卷积混响（对应 FreeverbStereo.kt）
// ---------------------------------------------------------------------------
const BLOCK = 1024;
const FFT_SIZE = 2048;
const BINS = FFT_SIZE / 2 + 1;

const irCache = new Map();

function quantOne(v) {
  return Math.round(Math.min(Math.max(v, 0), 1) * 10) / 10;
}

function fft(re, im, inverse) {
  const n = re.length;
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  let len = 2;
  const sign = inverse ? 1 : -1;
  while (len <= n) {
    const ang = 2 * PI / len * sign;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const ur = re[i + k], ui = im[i + k];
        const xr = re[i + k + half], xi = im[i + k + half];
        const vr = xr * cr - xi * ci;
        const vi = xr * ci + xi * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + half] = ur - vr; im[i + k + half] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
    len <<= 1;
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

function makeIrChannel(fs, room, damp, len, total, seed) {
  const rng = new XorWowRandom(seed);
  const h = new Float64Array(len);
  const lpCoef = Math.min(Math.max(0.92 - damp * 0.62, 0.15), 0.95);
  const rt60 = 0.5 + room * 1.35;
  let lp = 0, lp2 = 0;
  const buildSamples = Math.max(Math.trunc(0.012 * fs), 1);
  for (let i = 0; i < total; i++) {
    const n = rng.nextFloat() * 2 - 1;
    lp += lpCoef * (n - lp);
    lp2 += lpCoef * (lp - lp2);
    const t = i / fs;
    const env = Math.exp(-6.9 * t / rt60);
    const ramp = i < buildSamples ? i / buildSamples : 1;
    h[i] = lp2 * env * ramp;
  }
  const erTimes = [0.011, 0.017, 0.023, 0.031, 0.041];
  const erGains = [0.55, -0.42, 0.34, -0.26, 0.20];
  for (let k = 0; k < erTimes.length; k++) {
    const pos = Math.trunc(erTimes[k] * fs) + (((seed % 17) | 0) - 8) * 5;
    if (pos >= 0 && pos < total) {
      h[pos] += erGains[k] * (0.9 - damp * 0.35);
      if (pos + 1 < total) h[pos + 1] += erGains[k] * 0.45 * (0.9 - damp * 0.35);
    }
  }
  const fade = Math.max(Math.trunc(0.06 * fs), 1);
  const lim = Math.min(fade, total);
  for (let i = 0; i < lim; i++) {
    const idx = total - 1 - i;
    h[idx] *= i / fade;
  }
  return h;
}

function normalizeEnergy(h, target) {
  let sum = 0;
  for (let i = 0; i < h.length; i++) sum += h[i] * h[i];
  if (sum <= 1e-12) return;
  const g = target / Math.sqrt(sum);
  for (let i = 0; i < h.length; i++) h[i] *= g;
}

function fillSpectra(h, re, im, partCount) {
  const wr = new Float64Array(FFT_SIZE);
  const wi = new Float64Array(FFT_SIZE);
  for (let p = 0; p < partCount; p++) {
    for (let i = 0; i < FFT_SIZE; i++) {
      wr[i] = i < BLOCK ? h[p * BLOCK + i] : 0;
      wi[i] = 0;
    }
    fft(wr, wi, false);
    const rr = re[p], ii = im[p];
    for (let k = 0; k < BINS; k++) { rr[k] = wr[k]; ii[k] = wi[k]; }
  }
}

function buildIr(fs, room, damp) {
  const durSec = 0.5 + room * 1.35;
  const total = Math.max(Math.trunc(durSec * fs), BLOCK);
  const partCount = Math.ceil(total / BLOCK);
  const len = partCount * BLOCK;
  const mk = () => Array.from({ length: partCount }, () => new Float64Array(BINS));
  const out = { partCount, reL: mk(), imL: mk(), reR: mk(), imR: mk() };
  const seedA = 1001 + Math.trunc(room * 100) * 7 + Math.trunc(damp * 100) * 13;
  const seedB = 9001 + Math.trunc(room * 100) * 11 + Math.trunc(damp * 100) * 17;
  const a = makeIrChannel(fs, room, damp, len, total, seedA);
  const b = makeIrChannel(fs, room, damp, len, total, seedB);
  normalizeEnergy(a, 1.35);
  normalizeEnergy(b, 1.35);
  fillSpectra(a, out.reL, out.imL, partCount);
  fillSpectra(b, out.reR, out.imR, partCount);
  return out;
}

function getIr(fs, room, damp) {
  const key = fs + '_' + room + '_' + damp;
  let v = irCache.get(key);
  if (v) return v;
  v = buildIr(fs, room, damp);
  if (irCache.size >= 10) irCache.clear();
  irCache.set(key, v);
  return v;
}

class VoiceReverb {
  constructor(fs) {
    this.fs = fs;
    this.room = 0.6;
    this.damp = 0.5;
    this.partCount = 0;
    this.hReL = []; this.hImL = []; this.hReR = []; this.hImR = [];
    this.histReL = []; this.histImL = []; this.histReR = []; this.histImR = [];
    this.histPos = 0;
    this.inL = new Float64Array(BLOCK);
    this.inR = new Float64Array(BLOCK);
    this.mixL = new Float64Array(BLOCK);
    this.mixR = new Float64Array(BLOCK);
    this.inFill = 0;
    this.outL = new Float64Array(BLOCK);
    this.outR = new Float64Array(BLOCK);
    this.outIdx = BLOCK;
    this.overlapL = new Float64Array(BLOCK);
    this.overlapR = new Float64Array(BLOCK);
    this.workRe = new Float64Array(FFT_SIZE);
    this.workIm = new Float64Array(FFT_SIZE);
    this.accRe = new Float64Array(BINS);
    this.accIm = new Float64Array(BINS);
    this.lastWetL = 0;
    this.lastWetR = 0;
    this.curKey = '';
  }
  setParams(roomSize, damping) {
    const room = quantOne(roomSize);
    const damp = quantOne(damping);
    this.room = room;
    this.damp = damp;
    const key = this.fs + '_' + room + '_' + damp;
    if (key === this.curKey && this.partCount > 0) return;
    this.curKey = key;
    this.assign(getIr(this.fs, room, damp));
  }
  assignSamples(s) {
    const mk = () => Array.from({ length: s.partCount }, () => new Float64Array(BINS));
    this.partCount = s.partCount;
    this.hReL = mk(); this.hImL = mk(); this.hReR = mk(); this.hImR = mk();
    fillSpectra(s.irL, this.hReL, this.hImL, s.partCount);
    fillSpectra(s.irR, this.hReR, this.hImR, s.partCount);
    const mkHist = () => Array.from({ length: s.partCount }, () => new Float64Array(BINS));
    this.histReL = mkHist(); this.histImL = mkHist();
    this.histReR = mkHist(); this.histImR = mkHist();
    this.histPos = 0;
    this.curKey = s.key || (this.fs + '_' + this.room + '_' + this.damp);
  }
  assign(ir) {
    this.partCount = ir.partCount;
    this.hReL = ir.reL; this.hImL = ir.imL; this.hReR = ir.reR; this.hImR = ir.imR;
    const mk = () => Array.from({ length: ir.partCount }, () => new Float64Array(BINS));
    this.histReL = mk(); this.histImL = mk(); this.histReR = mk(); this.histImR = mk();
    this.histPos = 0;
  }
  reset() {
    this.inFill = 0;
    this.outIdx = BLOCK;
    this.inL.fill(0); this.inR.fill(0); this.outL.fill(0); this.outR.fill(0);
    this.overlapL.fill(0); this.overlapR.fill(0);
    for (let p = 0; p < this.partCount; p++) {
      this.histReL[p].fill(0); this.histImL[p].fill(0);
      this.histReR[p].fill(0); this.histImR[p].fill(0);
    }
    this.histPos = 0;
    this.lastWetL = 0; this.lastWetR = 0;
  }
  process(inL, inR) {
    if (this.outIdx < BLOCK) {
      this.lastWetL = this.outL[this.outIdx];
      this.lastWetR = this.outR[this.outIdx];
      this.outIdx++;
    } else {
      this.lastWetL = 0;
      this.lastWetR = 0;
    }
    if (this.partCount === 0) return;

    this.inL[this.inFill] = inL;
    this.inR[this.inFill] = inR;
    this.inFill++;
    if (this.inFill < BLOCK) return;
    this.inFill = 0;

    for (let i = 0; i < BLOCK; i++) {
      const l = this.inL[i], r = this.inR[i];
      this.mixL[i] = 0.62 * l + 0.38 * r;
      this.mixR[i] = 0.62 * r + 0.38 * l;
    }
    const pos = this.histPos;
    this.convolve(this.mixL, this.histReL, this.histImL, this.hReL, this.hImL, this.overlapL, this.outL, pos);
    this.convolve(this.mixR, this.histReR, this.histImR, this.hReR, this.hImR, this.overlapR, this.outR, pos);
    this.histPos++;
    if (this.histPos >= this.partCount) this.histPos = 0;
    this.outIdx = 0;
  }
  convolve(input, histRe, histIm, hRe, hIm, overlap, out, histPos) {
    const wr = this.workRe, wi = this.workIm;
    for (let i = 0; i < FFT_SIZE; i++) {
      wr[i] = i < BLOCK ? input[i] : 0;
      wi[i] = 0;
    }
    fft(wr, wi, false);

    const xRe = histRe[histPos], xIm = histIm[histPos];
    for (let k = 0; k < BINS; k++) { xRe[k] = wr[k]; xIm[k] = wi[k]; }

    const accRe = this.accRe, accIm = this.accIm;
    accRe.fill(0); accIm.fill(0);
    const pc = this.partCount;
    for (let p = 0; p < pc; p++) {
      let idx = histPos - p;
      if (idx < 0) idx += pc;
      const hr = histRe[idx], hi = histIm[idx];
      const gr = hRe[p], gi = hIm[p];
      for (let k = 0; k < BINS; k++) {
        const ar = hr[k], ai = hi[k];
        const br = gr[k], bi = gi[k];
        accRe[k] += ar * br - ai * bi;
        accIm[k] += ar * bi + ai * br;
      }
    }
    for (let k = 0; k < BINS; k++) { wr[k] = accRe[k]; wi[k] = accIm[k]; }
    for (let k = 1; k < BINS - 1; k++) {
      wr[FFT_SIZE - k] = accRe[k];
      wi[FFT_SIZE - k] = -accIm[k];
    }
    fft(wr, wi, true);

    for (let i = 0; i < BLOCK; i++) {
      out[i] = wr[i] + overlap[i];
      overlap[i] = wr[i + BLOCK];
    }
  }
}

// ---------------------------------------------------------------------------
// 主引擎（对应 DspEngine.kt）
// ---------------------------------------------------------------------------
export const PROFILE_DEFAULT = 0;
export const PROFILE_SPEAKER = 1;
export const PROFILE_BLUETOOTH = 2;

function num(v, d) { return typeof v === 'number' && isFinite(v) ? v : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

export class DspEngine {
  constructor(fs) {
    this.sampleRate = fs || 44100;
    this.channels = 2;
    this.active = false;

    this.eq = EQ_FREQS.map(() => new Biquad());
    this.bassShelf = new Biquad();
    this.excLp1 = new Biquad(); this.excLp2 = new Biquad(); this.excHp = new Biquad();
    this.bassAmount = 0; this.exciterScale = 1;

    this.clarPresence = new Biquad(); this.clarMud = new Biquad(); this.clarAir = new Biquad();
    this.clarityAmount = 0;
    this.focusHp = new Biquad(); this.focusLp = new Biquad();
    this.sideFocusHp = new Biquad(); this.sideFocusLp = new Biquad();
    this.focusEnv = 0; this.focusAtt = 0.01; this.focusRel = 0.0005;
    this.deScHp = new Biquad(); this.deScLp = new Biquad(); this.deHp = new Biquad();
    this.deEnv = 0; this.deAtt = 0.01; this.deRel = 0.0005;

    this.systemVolume = 1;
    this.outputProfile = PROFILE_DEFAULT;

    this.sideHp = new Biquad();
    this.toneLp1 = new Biquad(); this.toneLp2 = new Biquad();
    this.toneOn = false;
    this.widthFactor = 1; this.surroundAmount = 0;
    this.delayCap = 4096; this.delay1 = 512; this.delay2 = 768;
    this.delayL = new Float64Array(4096); this.delayR = new Float64Array(4096);
    this.delayIdx = 0;

    this.reverb = new VoiceReverb(this.sampleRate);
    this.reverbWet = 0;

    this.loudBass = new Biquad(); this.loudTreble = new Biquad();
    this.loudnessAmount = 0; this.loudRms = 0;
    this.loudCounter = 0; this.loudMsAcc = 0; this.loudN = 0;

    this.compOn = false; this.compMakeup = 1;
    this.thrLow = 0.35; this.thrMid = 0.45; this.thrHigh = 0.5;
    this.ratioLow = 2; this.ratioMid = 2; this.ratioHigh = 2;
    this.attLow = 0.001; this.relLow = 0.0005;
    this.attMid = 0.001; this.relMid = 0.0005;
    this.attHigh = 0.001; this.relHigh = 0.0005;
    this.envLow = 0; this.envMid = 0; this.envHigh = 0;
    this.mbLowA = new Biquad(); this.mbLowB = new Biquad();
    this.mbHighA = new Biquad(); this.mbHighB = new Biquad();
    this.mbMidLpA = new Biquad(); this.mbMidLpB = new Biquad();
    this.mbMidHpA = new Biquad(); this.mbMidHpB = new Biquad();

    this.warmthAmount = 0; this.warmthDrive = 1; this.warmthNorm = 1; this.warmthTrim = 1;
    this.outGain = 1;

    this.outL = 0; this.outR = 0;
    this.eqActive = EQ_FREQS.map(() => false);
    this.configuredOnce = false;
    this.paramsDirty = false;
    this.pendingParams = null;
    this.appliedParams = null;
    this.configure(this.sampleRate, 2);
  }

  configure(fs, channels) {
    const rate = Math.min(Math.max(fs || 44100, 8000), 192000);
    const ch = Math.min(Math.max(channels || 2, 1), 2);
    if (this.configuredOnce && rate === this.sampleRate && ch === this.channels) return;
    this.configuredOnce = true;
    this.sampleRate = rate;
    this.channels = ch;
    this.reverb = new VoiceReverb(rate);
    // 与 Kotlin 一致：延迟线长度按采样率换算，环绕的延时量也随之缩放
    this.delayCap = Math.max(Math.trunc(rate * 0.05), 64);
    this.delayL = new Float64Array(this.delayCap);
    this.delayR = new Float64Array(this.delayCap);
    this.delay1 = Math.max(Math.trunc(rate * 0.0117), 8);
    this.delay2 = Math.max(Math.trunc(rate * 0.0173), 16);
    this.delayIdx = 0;
    this.resetState();
    this.appliedParams = null;
  }

  setSystemVolume(v) { this.systemVolume = clamp(num(v, 1), 0, 1); }

  setOutputProfile(p) {
    const np = p | 0;
    if (this.outputProfile !== np) {
      this.outputProfile = np;
      this.appliedParams = null;
      if (this.pendingParams) this.applyParams(this.pendingParams);
    }
  }

  /** 接收一个 preset 参数对象（字段与 js/presets.js 一致）。 */
  setParams(p) {
    this.pendingParams = p;
    this.applyParams(p);
  }

  resetState() {
    for (const f of this.eq) f.reset();
    this.bassShelf.reset(); this.excLp1.reset(); this.excLp2.reset(); this.excHp.reset();
    this.clarPresence.reset(); this.clarMud.reset(); this.clarAir.reset();
    this.focusHp.reset(); this.focusLp.reset(); this.sideFocusHp.reset(); this.sideFocusLp.reset();
    this.focusEnv = 0;
    this.deScHp.reset(); this.deScLp.reset(); this.deHp.reset(); this.deEnv = 0;
    this.sideHp.reset();
    this.delayL.fill(0); this.delayR.fill(0); this.delayIdx = 0;
    this.reverb.reset();
    this.loudBass.reset(); this.loudTreble.reset();
    this.loudRms = 0; this.loudCounter = 0; this.loudMsAcc = 0; this.loudN = 0;
    this.envLow = 0; this.envMid = 0; this.envHigh = 0;
    this.mbLowA.reset(); this.mbLowB.reset(); this.mbHighA.reset(); this.mbHighB.reset();
    this.mbMidLpA.reset(); this.mbMidLpB.reset(); this.mbMidHpA.reset(); this.mbMidHpB.reset();
    this.toneLp1.reset(); this.toneLp2.reset();
  }

  applyParams(raw) {
    const p = {
      enabled: !!raw.enabled,
      presetId: raw.presetId || 'flat',
      eqGains: (raw.eqGains && raw.eqGains.length ? raw.eqGains : raw.eq || []).map((v) => clamp(num(v, 0), -12, 12)),
      bassBoost: clamp(num(raw.bassBoost, 0), 0, 1),
      clarity: clamp(num(raw.clarity, 0), 0, 1),
      width: clamp(num(raw.width, 0), -1, 1),
      surround: clamp(num(raw.surround, 0), 0, 1),
      reverb: clamp(num(raw.reverb, 0), 0, 1),
      reverbSize: clamp(num(raw.reverbSize, 0.6), 0, 1),
      reverbDamp: clamp(num(raw.reverbDamp, 0.45), 0, 1),
      compressor: clamp(num(raw.compressor, 0), 0, 1),
      loudness: clamp(num(raw.loudness, 0), 0, 1),
      warmth: clamp(num(raw.warmth, 0), 0, 1),
      gainDb: clamp(num(raw.gainDb, 0), -12, 12),
      toneCut: clamp(num(raw.toneCut, 0), 0, 1)
    };
    while (p.eqGains.length < 10) p.eqGains.push(0);
    this.pendingParams = p;
    this.appliedParams = p;

    if (!p.enabled) {
      if (this.active) { this.active = false; this.resetState(); }
      return;
    }
    if (!this.active) this.resetState();
    this.active = true;
    const fs = this.sampleRate;

    this.eqActive = [];
    for (let i = 0; i < this.eq.length; i++) {
      this.eq[i].setPeaking(fs, EQ_FREQS[i], 1.41, p.eqGains[i]);
      this.eqActive[i] = !this.eq[i].isBypassed;
    }

    const prof = this.outputProfile;
    const bassTrim = prof === PROFILE_SPEAKER ? 1 : prof === PROFILE_BLUETOOTH ? 0.92 : 1;
    const excTrim = prof === PROFILE_SPEAKER ? 1.6 : prof === PROFILE_BLUETOOTH ? 0.85 : 1;
    const presenceTrim = prof === PROFILE_SPEAKER ? 1.22 : prof === PROFILE_BLUETOOTH ? 0.92 : 1;
    const airTrim = prof === PROFILE_SPEAKER ? 1.2 : prof === PROFILE_BLUETOOTH ? 0.8 : 1;
    const surroundTrim = prof === PROFILE_SPEAKER ? 0.8 : prof === PROFILE_BLUETOOTH ? 0.85 : 1;

    // 漆面低通：模拟「隔着一层介质」的高频衰减（雨夜车窗 / 老喇叭 / 磁带）
    this.toneOn = p.toneCut > 0.01;
    if (this.toneOn) {
      const fc = 20000 * Math.pow(0.16, p.toneCut);
      this.toneLp1.setLowPass(fs, fc, 0.5412);
      this.toneLp2.setLowPass(fs, fc, 1.3066);
    } else {
      this.toneLp1.setIdentity(); this.toneLp2.setIdentity();
    }

    this.bassAmount = p.bassBoost;
    this.bassShelf.setLowShelf(fs, 85, 0.7, p.bassBoost * 6 * bassTrim);
    this.excLp1.setLowPass(fs, 150, 0.707);
    this.excLp2.setLowPass(fs, 150, 0.707);
    this.excHp.setHighPass(fs, 45, 0.707);
    this.exciterScale = excTrim;

    this.clarityAmount = p.clarity;
    this.clarPresence.setPeaking(fs, 2800, 0.9, p.clarity * 3.6 * presenceTrim);
    this.clarMud.setPeaking(fs, 320, 1.1, -p.clarity * 1.8);
    this.clarAir.setHighShelf(fs, 6500, 0.7, p.clarity * 1.8 * airTrim);
    this.focusHp.setHighPass(fs, 450, 0.707); this.focusLp.setLowPass(fs, 4000, 0.707);
    this.sideFocusHp.setHighPass(fs, 450, 0.707); this.sideFocusLp.setLowPass(fs, 4000, 0.707);
    this.focusAtt = Math.exp(-1 / (0.005 * fs));
    this.focusRel = Math.exp(-1 / (0.12 * fs));
    this.deScHp.setHighPass(fs, 5000, 0.707); this.deScLp.setLowPass(fs, 9000, 0.707);
    this.deHp.setHighPass(fs, 5500, 0.707);
    this.deAtt = Math.exp(-1 / (0.001 * fs));
    this.deRel = Math.exp(-1 / (0.06 * fs));

    this.widthFactor = 1 + p.width * 0.8;
    this.surroundAmount = clamp(p.surround * surroundTrim, 0, 1);
    this.sideHp.setHighPass(fs, 140, 0.707);

    const wantKey = this.sampleRate + '_' + quantOne(p.reverbSize) + '_' + quantOne(p.reverbDamp);
    const ext = this._irSamples;
    if (ext && ext.key === wantKey) {
      if (this.reverb.curKey !== wantKey) this.reverb.assignSamples(ext);
    } else {
      this.reverb.setParams(p.reverbSize, p.reverbDamp);
    }
    this.reverbWet = p.reverb * 0.95 * (this.outputProfile === PROFILE_SPEAKER ? 0.85 : 1);

    this.loudnessAmount = p.loudness;
    this.loudCounter = 0;
    this.loudMsAcc = 0;
    this.loudN = 0;
    if (this.loudnessAmount <= 0) {
      this.loudBass.setIdentity();
      this.loudTreble.setIdentity();
      this.loudRms = 0;
    }

    const c = p.compressor;
    this.compOn = c > 0.001;
    this.mbLowA.setLowPass(fs, 180, 0.707); this.mbLowB.setLowPass(fs, 180, 0.707);
    this.mbHighA.setHighPass(fs, 180, 0.707); this.mbHighB.setHighPass(fs, 180, 0.707);
    this.mbMidLpA.setLowPass(fs, 4000, 0.707); this.mbMidLpB.setLowPass(fs, 4000, 0.707);
    this.mbMidHpA.setHighPass(fs, 4000, 0.707); this.mbMidHpB.setHighPass(fs, 4000, 0.707);
    this.thrLow = Math.pow(10, (-9 - c * 9) / 20);
    this.thrMid = Math.pow(10, (-6 - c * 10) / 20);
    this.thrHigh = Math.pow(10, (-4 - c * 9) / 20);
    this.ratioLow = 1 + c * 5;
    this.ratioMid = 1 + c * 3;
    this.ratioHigh = 1 + c * 2.2;
    this.attLow = Math.exp(-1 / (0.012 * fs)); this.relLow = Math.exp(-1 / (0.16 * fs));
    this.attMid = Math.exp(-1 / (0.006 * fs)); this.relMid = Math.exp(-1 / (0.12 * fs));
    this.attHigh = Math.exp(-1 / (0.003 * fs)); this.relHigh = Math.exp(-1 / (0.09 * fs));
    if (!this.compOn) { this.envLow = 0; this.envMid = 0; this.envHigh = 0; }
    this.compMakeup = Math.pow(10, (c * 3) / 20);

    this.warmthAmount = p.warmth;
    this.warmthDrive = 1 + this.warmthAmount * 2.6;
    this.warmthNorm = 1 / Math.tanh(this.warmthDrive);
    this.warmthTrim = 1 / (1 + this.warmthAmount * 1.2);

    let boostDb = 0;
    for (const g of p.eqGains) if (g > 0) boostDb += g;
    boostDb = Math.min(boostDb, 6) * 0.28 + this.bassAmount * 1.1 + this.clarityAmount * 0.8;
    const preamp = Math.pow(10, -clamp(boostDb, 0, 4) / 20);
    this.outGain = Math.pow(10, p.gainDb / 20) * preamp;
  }

  updateEnv(peak, env, att, rel) {
    return F(peak > env ? env + F((peak - env) * att) : env + F((peak - env) * rel));
  }
  compGain(env, threshold, ratio) {
    return (env > threshold && env > 1e-6) ? Math.pow(threshold / env, 1 - 1 / ratio) : 1;
  }
  softClip(x) {
    const a = Math.abs(x);
    if (a <= LIMIT_THRESHOLD) return x;
    const y = F(LIMIT_THRESHOLD + F((LIMIT_CEILING - LIMIT_THRESHOLD) *
      Math.tanh(F(F(a - LIMIT_THRESHOLD) / (LIMIT_CEILING - LIMIT_THRESHOLD)))));
    return x < 0 ? -y : y;
  }

  /** 处理一块立体声（in-place）。L/R 长度需 >= n。 */
  process(L, R, n) {
    if (!this.active) return;
    const fs = this.sampleRate;
    const eq = this.eq;
    const N = eq.length;

    for (let i = 0; i < n; i++) {
      let l = L[i], r = R[i];

      // 1) 10 段均衡
      const act = this.eqActive;
      for (let b = 0; b < N; b++) {
        if (!act[b]) continue;
        const f = eq[b];
        l = f.process(0, l);
        r = f.process(1, r);
      }

      // 2) 超重低音
      if (this.bassAmount > 0.001) {
        l = this.bassShelf.process(0, l);
        r = this.bassShelf.process(1, r);
        const xl = this.excLp2.process(0, this.excLp1.process(0, l));
        const xr = this.excLp2.process(1, this.excLp1.process(1, r));
        const hl = F(F(this.excHp.process(0, F(Math.tanh(F(xl * 3)))) * this.bassAmount) * 0.12 * this.exciterScale);
        const hr = F(F(this.excHp.process(1, F(Math.tanh(F(xr * 3)))) * this.bassAmount) * 0.12 * this.exciterScale);
        l = F(l + hl); r = F(r + hr);
      }

      // 3) 清澈人声 + 中置聚焦 + 齿音抑制
      if (this.clarityAmount > 0.001) {
        l = this.clarPresence.process(0, l); r = this.clarPresence.process(1, r);
        l = this.clarMud.process(0, l); r = this.clarMud.process(1, r);
        l = this.clarAir.process(0, l); r = this.clarAir.process(1, r);

        const m = F(F(l + r) * 0.5);
        const sd = F(F(l - r) * 0.5);
        const mBand = this.focusLp.process(0, this.focusHp.process(0, m));
        this.focusEnv = this.updateEnv(Math.abs(mBand), this.focusEnv, this.focusAtt, this.focusRel);
        const vGain = F(this.compGain(this.focusEnv, 0.16, 1.8));
        const sBand = this.sideFocusLp.process(0, this.sideFocusHp.process(0, sd));
        const mOut = F(m + F(mBand * F(F(this.clarityAmount * 0.34) * vGain)));
        const sOut = F(sd - F(sBand * F(this.clarityAmount * 0.24)));
        l = F(mOut + sOut);
        r = F(mOut - sOut);

        const mono = F(F(l + r) * 0.5);
        const sc = this.deScLp.process(0, this.deScHp.process(0, mono));
        this.deEnv = this.updateEnv(Math.abs(sc), this.deEnv, this.deAtt, this.deRel);
        const gr = F(clamp(F(F(this.deEnv - 0.06) * 3), 0, 0.5) * F(0.4 + F(this.clarityAmount * 0.6)));
        const hl = this.deHp.process(0, l);
        const hr = this.deHp.process(1, r);
        if (gr > 0.0005) { l = F(l - F(hl * gr)); r = F(r - F(hr * gr)); }
      }

      // 4) 复古暖度
      if (this.warmthAmount > 0.001) {
        const wl = F(Math.tanh(F(l * this.warmthDrive)) * this.warmthNorm);
        const wr = F(Math.tanh(F(r * this.warmthDrive)) * this.warmthNorm);
        l = F(F(l + F(F(wl - l) * this.warmthAmount)) * this.warmthTrim);
        r = F(F(r + F(F(wr - r) * this.warmthAmount)) * this.warmthTrim);
      }

      // 5) 声场宽度 + 3D 环绕
      if (this.widthFactor !== 1 || this.surroundAmount > 0.001) {
        const m = F(F(l + r) * 0.5);
        const s = F(F(l - r) * 0.5);
        const sHp = this.sideHp.process(0, s);
        const sLow = F(s - sHp);
        const sOut = F(F(sHp * this.widthFactor) + sLow);
        let nl = F(m + sOut);
        let nr = F(m - sOut);

        this.delayL[this.delayIdx] = nl;
        this.delayR[this.delayIdx] = nr;
        if (this.surroundAmount > 0.001) {
          let r1 = this.delayIdx - this.delay1;
          if (r1 < 0) r1 += this.delayCap;
          let r2 = this.delayIdx - this.delay2;
          if (r2 < 0) r2 += this.delayCap;
          const dL1 = this.delayL[r1], dR1 = this.delayR[r1];
          const dL2 = this.delayL[r2], dR2 = this.delayR[r2];
          const sur = this.surroundAmount;
          nl += sur * (0.22 * dR1 + 0.08 * dL2);
          nr += sur * (0.22 * dL1 + 0.08 * dR2);
          const norm = 1 / (1 + 0.12 * sur);
          nl = F(nl * norm); nr = F(nr * norm);
        }
        this.delayIdx++;
        if (this.delayIdx >= this.delayCap) this.delayIdx = 0;
        l = nl; r = nr;
      }

      // 6) 混响
      if (this.reverbWet > 0.0001) {
        this.reverb.process(l, r);
        l = F(l + F(this.reverb.lastWetL * this.reverbWet));
        r = F(r + F(this.reverb.lastWetR * this.reverbWet));
      }

      // 7) 动态等响补偿
      if (this.loudnessAmount > 0.001) {
        this.loudMsAcc += l * l + r * r;
        this.loudN += 2;
        this.loudCounter--;
        if (this.loudCounter <= 0) {
          this.loudCounter = 64;
          const rms = Math.sqrt(this.loudMsAcc / Math.max(this.loudN, 1));
          this.loudMsAcc = 0;
          this.loudN = 0;
          this.loudRms = this.loudRms === 0 ? rms : this.loudRms * 0.82 + rms * 0.18;
          const signalFactor = clamp((0.12 - this.loudRms) / 0.12, 0, 1);
          const volFactor = clamp(1 - this.systemVolume, 0, 1);
          const factor = clamp(signalFactor + volFactor * 1.2, 0, 1.35);
          this.loudBass.setLowShelf(fs, 90, 0.7, 4.5 * this.loudnessAmount * factor);
          this.loudTreble.setHighShelf(fs, 9000, 0.7, 2.5 * this.loudnessAmount * factor);
        }
        if (!this.loudBass.isBypassed) { l = this.loudBass.process(0, l); r = this.loudBass.process(1, r); }
        if (!this.loudTreble.isBypassed) { l = this.loudTreble.process(0, l); r = this.loudTreble.process(1, r); }
      }

      // 8) 三频动态压缩
      if (this.compOn) {
        const lLow = this.mbLowB.process(0, this.mbLowA.process(0, l));
        const rLow = this.mbLowB.process(1, this.mbLowA.process(1, r));
        const lRest = this.mbHighB.process(0, this.mbHighA.process(0, l));
        const rRest = this.mbHighB.process(1, this.mbHighA.process(1, r));
        const lMid = this.mbMidLpB.process(0, this.mbMidLpA.process(0, lRest));
        const rMid = this.mbMidLpB.process(1, this.mbMidLpA.process(1, rRest));
        const lHigh = this.mbMidHpB.process(0, this.mbMidHpA.process(0, lRest));
        const rHigh = this.mbMidHpB.process(1, this.mbMidHpA.process(1, rRest));

        this.envLow = this.updateEnv(Math.max(Math.abs(lLow), Math.abs(rLow)), this.envLow, this.attLow, this.relLow);
        this.envMid = this.updateEnv(Math.max(Math.abs(lMid), Math.abs(rMid)), this.envMid, this.attMid, this.relMid);
        this.envHigh = this.updateEnv(Math.max(Math.abs(lHigh), Math.abs(rHigh)), this.envHigh, this.attHigh, this.relHigh);
        const gLow = F(this.compGain(this.envLow, this.thrLow, this.ratioLow));
        const gMid = F(this.compGain(this.envMid, this.thrMid, this.ratioMid));
        const gHigh = F(this.compGain(this.envHigh, this.thrHigh, this.ratioHigh));

        const total = F(this.compMakeup * this.outGain);
        l = F(F(F(F(lLow * gLow) + F(lMid * gMid)) + F(lHigh * gHigh)) * total);
        r = F(F(F(F(rLow * gLow) + F(rMid * gMid)) + F(rHigh * gHigh)) * total);
      } else if (this.outGain !== 1) {
        l = F(l * this.outGain);
        r = F(r * this.outGain);
      }

      // 8.5) 漆面低通（隔层感）
      if (this.toneOn) {
        l = this.toneLp2.process(0, this.toneLp1.process(0, l));
        r = this.toneLp2.process(1, this.toneLp1.process(1, r));
      }

      // 9) 软限幅
      l = this.softClip(l);
      r = this.softClip(r);

      L[i] = l;
      R[i] = r;
    }
    this.outL = n > 0 ? L[n - 1] : this.outL;
    this.outR = n > 0 ? R[n - 1] : this.outR;
  }
}

/** 主线程预合成 IR 时域样本，供 Worklet 直接使用（避免音频线程里生成卡顿）。 */
export function buildIrSamples(fs, roomSize, damping) {
  const r = quantOne(roomSize);
  const d = quantOne(damping);
  const durSec = 0.5 + r * 1.35;
  const total = Math.max(Math.trunc(durSec * fs), BLOCK);
  const partCount = Math.ceil(total / BLOCK);
  const len = partCount * BLOCK;
  const seedA = 1001 + Math.trunc(r * 100) * 7 + Math.trunc(d * 100) * 13;
  const seedB = 9001 + Math.trunc(r * 100) * 11 + Math.trunc(d * 100) * 17;
  const a = makeIrChannel(fs, r, d, len, total, seedA);
  const b = makeIrChannel(fs, r, d, len, total, seedB);
  normalizeEnergy(a, 1.35);
  normalizeEnergy(b, 1.35);
  return {
    key: fs + '_' + r + '_' + d,
    partCount, len,
    irL: Float32Array.from(a),
    irR: Float32Array.from(b)
  };
}

export function createEngine(sampleRate) {
  return new DspEngine(sampleRate);
}