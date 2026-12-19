/*
 * 慢听 ManTing · AudioWorklet 处理器
 * 只做胶水：把输入块交给 dsp-core 的引擎逐样本处理，参数与 IR 由主线程下发。
 */
import { createEngine } from './dsp-core.js';

class MtDsp extends AudioWorkletProcessor {
  constructor() {
    super();
    this.engine = createEngine(sampleRate);
    this.engine.configure(sampleRate, 2);
    this.engine.setSystemVolume(1);
    this.ready = false;
    this.port.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'params') {
        if (m.ir) this.engine._irSamples = m.ir;
        if (typeof m.volume === 'number') this.engine.setSystemVolume(m.volume);
        this.engine.setParams(m.params || { enabled: false });
        this.ready = true;
      } else if (m.type === 'volume') {
        this.engine.setSystemVolume(m.volume);
        if (this.engine.pendingParams) this.engine.applyParams(this.engine.pendingParams);
      } else if (m.type === 'profile') {
        this.engine.setOutputProfile(m.profile | 0);
      }
    };
  }

  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const L = out[0];
    const R = out.length > 1 ? out[1] : null;
    const inp = inputs[0];

    if (!inp || !inp.length) {
      L.fill(0);
      if (R) R.fill(0);
      return true;
    }
    const il = inp[0];
    const ir = inp.length > 1 ? inp[1] : inp[0];
    const n = L.length;
    if (R) {
      for (let i = 0; i < n; i++) { L[i] = il[i]; R[i] = ir[i]; }
      this.engine.process(L, R, n);
    } else {
      for (let i = 0; i < n; i++) L[i] = il[i];
      this.engine.process(L, L, n);
    }
    return true;
  }
}

registerProcessor('mt-dsp', MtDsp);
