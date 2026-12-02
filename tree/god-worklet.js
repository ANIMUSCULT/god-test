// GOD engine inside an AudioWorklet: the C++ core as standalone WebAssembly, one node, events in, audio out.
// Parameters and notes arrive as port messages and are applied at the start of the next block.
// A recorded-808 kit (tools/make-kit.py) can arrive as one message; it is copied into the engine's sample arena once.

const BPM = 140;
// The shared demo phrase (mirrors core/include/god/demo.h): [step, on?, note]
const DEMO = [
  [0,1,28],[7,1,29],[7,0,28],[10,1,28],[10,0,29],[16,0,28],[16,1,28],[22,1,40],[22,0,28],[24,1,31],[24,0,40],
  [32,0,31],[32,1,28],[39,1,29],[39,0,28],[42,1,28],[42,0,29],[48,0,28],[48,1,26],[54,1,28],[54,0,26],
  [58,1,29],[58,0,28],[60,1,28],[60,0,29],[64,0,28],
];

class GodProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ex = null;
    this.queue = [];
    this.demo = false; this.dpos = 0; this.dnext = 0;
    this.peak = 0; this.blocks = 0;
    this.stepFrames = 60 / BPM / 4 * sampleRate;
    this.loopFrames = Math.round(64 * this.stepFrames);
    this.pendingKit = null;
    this.port.onmessage = e => {
      const m = e.data;
      if (m.type === 'wasm') this.load(m.bytes);
      else if (m.type === 'kit') { this.pendingKit = m; if (this.ex) this.loadKit(); }
      else this.queue.push(m);
    };
  }

  async load(bytes) {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const ex = instance.exports;
    if (ex._initialize) ex._initialize();
    ex.god_init(sampleRate);
    this.L = new Float32Array(ex.memory.buffer, ex.god_out_l(), 1024);
    this.R = new Float32Array(ex.memory.buffer, ex.god_out_r(), 1024);
    this.ex = ex;
    this.port.postMessage({ type: 'ready', sampleRate });
    if (this.pendingKit) this.loadKit();
  }

  loadKit() {
    const m = this.pendingKit, ex = this.ex; this.pendingKit = null;
    if (!ex.god_kit_arena) { this.port.postMessage({ type: 'kit-ready', count: 0 }); return; }
    const cap = ex.god_kit_capacity(), n = Math.min(cap, m.pcm.length);
    new Float32Array(ex.memory.buffer, ex.god_kit_arena(), cap).set(m.pcm.subarray(0, n));
    ex.god_kit_clear();
    let ok = 0;
    for (const s of m.entries) if (s.offset + s.frames <= n) ok += ex.god_kit_add(s.offset, s.frames, s.rootHz, m.rate, s.kit);
    this.port.postMessage({ type: 'kit-ready', count: ok });
  }

  apply(m) {
    const ex = this.ex;
    switch (m.type) {
      case 'on': ex.god_note_on(m.note, m.vel === undefined ? 1 : m.vel); break;
      case 'off': ex.god_note_off(m.note); break;
      case 'param': ex.god_set_param(m.id, m.value); break;
      case 'demo': ex.god_all_off(); this.demo = m.on; this.dpos = 0; this.dnext = 0; break;
      case 'panic': ex.god_all_off(); this.demo = false; break;
    }
  }

  fireDemo() {
    for (;;) {
      if (this.dnext >= DEMO.length) {
        if (this.dpos >= this.loopFrames) { this.dpos -= this.loopFrames; this.dnext = 0; continue; }
        return this.loopFrames;
      }
      const ev = DEMO[this.dnext], at = Math.round(ev[0] * this.stepFrames);
      if (at > this.dpos) return at;
      if (ev[1]) this.ex.god_note_on(ev[2], 1); else this.ex.god_note_off(ev[2]);
      this.dnext++;
    }
  }

  process(inputs, outputs) {
    const out = outputs[0], L = out[0], R = out[1] || out[0], n = L.length;
    if (!this.ex) return true;
    while (this.queue.length) this.apply(this.queue.shift());
    let off = 0, pk = 0;
    while (off < n) {
      let len = n - off;
      if (this.demo) { const nextAt = this.fireDemo(); len = Math.min(len, Math.max(1, nextAt - this.dpos)); }
      this.ex.god_process(len);
      const sl = this.L, sr = this.R, stereo = R !== L;   // GOD is stereo: both channels
      for (let i = 0; i < len; i++) {
        const vl = sl[i], vr = sr[i];
        L[off + i] = stereo ? vl : 0.5 * (vl + vr); if (stereo) R[off + i] = vr;
        const a = Math.max(vl < 0 ? -vl : vl, vr < 0 ? -vr : vr); if (a > pk) pk = a;
      }
      off += len;
      if (this.demo) this.dpos += len;
    }
    if (pk > this.peak) this.peak = pk;
    if (++this.blocks % 6 === 0) { this.port.postMessage({ type: 'meter', peak: this.peak }); this.peak = 0; }
    return true;
  }
}

registerProcessor('god-808', GodProcessor);
