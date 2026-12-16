'use strict';
// Audio monitor DSP (src/dsp/demod.js) on synthetic signals: each mode must give back the tone that was modulated onto the carrier,
// and audio made in chunks must match audio made in one piece.
const test = require('node:test');
const assert = require('node:assert');
const { audioPlan, audioChunk, AUDIO_RATE } = require('../src/dsp/demod');
const { fft } = require('../src/dsp/fft');

const FS = 1e6, N = 1 << 19; // 0.52 s

/** A recording as a readWindow function over interleaved I/Q `iq`, zeros outside it. */
const reader = (iq) => (start, n) => {
  const out = new Float32Array(2 * n), len = iq.length / 2;
  for (let k = 0; k < n; k++) { const j = start + k; if (j >= 0 && j < len) { out[2 * k] = iq[2 * j]; out[2 * k + 1] = iq[2 * j + 1]; } }
  return out;
};

function synth(fn) {
  const iq = new Float32Array(2 * N);
  for (let k = 0; k < N; k++) { const [i, q] = fn(k / FS); iq[2 * k] = i; iq[2 * k + 1] = q; }
  return iq;
}

/** The strongest frequency (Hz) of real `x` at `rate`, from an n-point FFT of its middle, and that tone's amplitude. */
function dominant(x, rate, n = 16384) {
  assert.ok(x.length >= n, `${x.length} samples for a ${n}-point FFT`);
  const re = new Float64Array(n), im = new Float64Array(n), o = Math.floor((x.length - n) / 2);
  let mean = 0;
  for (let k = 0; k < n; k++) mean += x[o + k] / n; // AM carries its carrier as DC: the webview removes it, so does this
  for (let k = 0; k < n; k++) re[k] = (x[o + k] - mean) * (0.5 - 0.5 * Math.cos((2 * Math.PI * k) / n));
  fft(re, im);
  let best = 1;
  for (let k = 2; k < n / 2; k++) if (re[k] ** 2 + im[k] ** 2 > re[best] ** 2 + im[best] ** 2) best = k;
  return { freq: (best * rate) / n, amp: (4 * Math.hypot(re[best], im[best])) / n };
}

const whole = (iq, p) => audioChunk(reader(iq), p, 0, p.nAudio);

test('plan: decimated rate covers the box, audio at ~48 kHz, bad boxes refused', () => {
  const desc = { sampleRate: FS, sampleCount: N };
  const p = audioPlan(desc, { t0: 0.1, t1: 0.3, f0: 90e3, f1: 110e3, mode: 'fm' });
  assert.ok(p.r1 >= 25e3 && p.q <= Math.floor(FS / 25e3) && p.q >= 0.9 * Math.floor(FS / 25e3), `r1 ${p.r1}, q ${p.q}`);
  assert.ok(Math.abs(p.rate - AUDIO_RATE) / AUDIO_RATE < 1e-3, `audio rate ${p.rate}`);
  assert.strictEqual(p.offset, 100e3);
  assert.ok(Math.abs(p.nAudio / p.rate - 0.2) < 0.001);
  const narrow = audioPlan(desc, { t0: 0, t1: 0.1, f0: 0, f1: 2.7e3, mode: 'usb' });
  assert.ok(narrow.r1 >= 12e3, 'a narrow box still decimates to at least 12 kHz');
  assert.throws(() => audioPlan(desc, { t0: 0, t1: 0.1, f0: 5, f1: 5, mode: 'am' }), /no bandwidth/);
  assert.throws(() => audioPlan(desc, { t0: 9, t1: 10, f0: 0, f1: 1e3, mode: 'am' }), /no samples/);
  assert.throws(() => audioPlan(desc, { t0: 0, t1: 1, f0: 0, f1: 1e3, mode: 'cw' }), /unknown demodulation/);
});

test('FM: a 1 kHz tone at 5 kHz deviation comes back as 1 kHz at 0.4 of half the box width', () => {
  const fc = 100e3, dev = 5e3, fm = 1e3;
  const iq = synth((t) => { const ph = 2 * Math.PI * fc * t + (dev / fm) * Math.sin(2 * Math.PI * fm * t); return [0.5 * Math.cos(ph), 0.5 * Math.sin(ph)]; });
  const p = audioPlan({ sampleRate: FS, sampleCount: N }, { t0: 0, t1: N / FS, f0: fc - 12.5e3, f1: fc + 12.5e3, mode: 'fm' });
  const d = dominant(whole(iq, p), p.rate);
  assert.ok(Math.abs(d.freq - fm) < 5, `tone ${d.freq}`);
  assert.ok(Math.abs(d.amp - dev / 12.5e3) < 0.03, `level ${d.amp}`);
});

test('AM: 50 % modulation at 700 Hz', () => {
  const fc = -200e3;
  const iq = synth((t) => { const a = 0.4 * (1 + 0.5 * Math.cos(2 * Math.PI * 700 * t)), ph = 2 * Math.PI * fc * t; return [a * Math.cos(ph), a * Math.sin(ph)]; });
  const p = audioPlan({ sampleRate: FS, sampleCount: N }, { t0: 0, t1: N / FS, f0: fc - 5e3, f1: fc + 5e3, mode: 'am' });
  const d = dominant(whole(iq, p), p.rate);
  assert.ok(Math.abs(d.freq - 700) < 5, `tone ${d.freq}`);
  assert.ok(Math.abs(d.amp - 0.2) < 0.02, `level ${d.amp}`);
});

test('USB and LSB: a tone 1.5 kHz inside the box edge plays at 1.5 kHz; the other sideband is rejected', () => {
  const lo = 300e3, hi = lo + 3e3; // a 3 kHz channel
  const usbTone = lo + 1500, lsbTone = hi - 1200, outside = lo - 1500; // `outside`: the opposite sideband of a USB channel
  const tones = (list) => synth((t) => list.reduce(([i, q], [f, a]) => [i + a * Math.cos(2 * Math.PI * f * t), q + a * Math.sin(2 * Math.PI * f * t)], [0, 0]));
  const desc = { sampleRate: FS, sampleCount: N };
  const usb = audioPlan(desc, { t0: 0, t1: N / FS, f0: lo, f1: hi, mode: 'usb' });
  const du = dominant(whole(tones([[usbTone, 0.3], [outside, 0.3]]), usb), usb.rate);
  assert.ok(Math.abs(du.freq - 1500) < 5, `USB tone ${du.freq}`);
  const only = whole(tones([[outside, 0.3]]), usb);
  const leak = dominant(only, usb.rate).amp;
  assert.ok(leak < 0.01 * du.amp, `opposite sideband leaks at ${leak} vs ${du.amp}`);
  const lsb = audioPlan(desc, { t0: 0, t1: N / FS, f0: lo, f1: hi, mode: 'lsb' });
  const dl = dominant(whole(tones([[lsbTone, 0.3]]), lsb), lsb.rate);
  assert.ok(Math.abs(dl.freq - 1200) < 5, `LSB tone ${dl.freq}`);
});

test('audio made in chunks joins seamlessly', () => {
  const iq = synth((t) => { const ph = 2 * Math.PI * 50e3 * t + 3 * Math.sin(2 * Math.PI * 440 * t); return [0.5 * Math.cos(ph), 0.5 * Math.sin(ph)]; });
  for (const mode of ['fm', 'am', 'usb', 'lsb']) {
    const p = audioPlan({ sampleRate: FS, sampleCount: N }, { t0: 0.05, t1: 0.25, f0: 40e3, f1: 60e3, mode });
    const all = audioChunk(reader(iq), p, 0, 6000);
    const parts = new Float32Array(6000);
    for (const [a, b] of [[0, 1], [1, 2500], [2500, 2501], [2501, 6000]]) parts.set(audioChunk(reader(iq), p, a, b), a);
    let worst = 0;
    for (let k = 0; k < 6000; k++) worst = Math.max(worst, Math.abs(all[k] - parts[k]));
    assert.ok(worst < 1e-6, `${mode}: chunks differ by ${worst}`);
  }
  const p = audioPlan({ sampleRate: FS, sampleCount: N }, { t0: 0, t1: 0.01, f0: 0, f1: 20e3, mode: 'am' });
  assert.strictEqual(audioChunk(reader(iq), p, p.nAudio, p.nAudio + 10).length, 0, 'past the end: nothing');
});

test('wide USB box: audio above 24 kHz does not fold back into the band', () => {
  const lo = 100e3, tone = lo + 35e3; // 35 kHz above the lower edge of a 40 kHz box
  const iq = synth((t) => [0.5 * Math.cos(2 * Math.PI * tone * t), 0.5 * Math.sin(2 * Math.PI * tone * t)]);
  const p = audioPlan({ sampleRate: FS, sampleCount: N }, { t0: 0, t1: N / FS, f0: lo, f1: lo + 40e3, mode: 'usb' });
  assert.ok(p.r1 >= 80e3, `channel rate ${p.r1}`);
  const a = whole(iq, p);
  let rms = 0;
  for (let k = 2000; k < a.length - 2000; k++) rms += a[k] * a[k] / (a.length - 4000);
  assert.ok(Math.sqrt(rms) < 0.01, `alias at ${Math.sqrt(rms)}`);
});

test('a high-rate recording decimates in stages and still demodulates cleanly, chunk by chunk', () => {
  const fs = 20e6, n = 1 << 21, fc = 2.3e6, fm = 700, dev = 3e3; // 0.1 s of narrowband FM off-centre, plus a strong tone nearby
  const read = (start, len) => {
    const out = new Float32Array(2 * len);
    for (let k = 0; k < len; k++) {
      const j = start + k;
      if (j < 0 || j >= n) continue;
      const t = j / fs, ph = 2 * Math.PI * fc * t + (dev / fm) * Math.sin(2 * Math.PI * fm * t), ph2 = 2 * Math.PI * (fc + 60e3) * t;
      out[2 * k] = 0.3 * Math.cos(ph) + 0.6 * Math.cos(ph2); out[2 * k + 1] = 0.3 * Math.sin(ph) + 0.6 * Math.sin(ph2);
    }
    return out;
  };
  const p = audioPlan({ sampleRate: fs, sampleCount: n }, { t0: 0, t1: n / fs, f0: fc - 6e3, f1: fc + 6e3, mode: 'fm' });
  assert.ok(p.q >= 16, `q ${p.q}`);
  const whole = audioChunk(read, p, 0, p.nAudio);
  const parts = new Float32Array(p.nAudio);
  for (let m = 0; m < p.nAudio; m += 1777) parts.set(audioChunk(read, p, m, m + 1777), m);
  assert.deepStrictEqual(parts, whole, 'chunks join without a seam');
  const d = dominant(whole, p.rate, 4096); // 0.1 s: ~4800 samples, 11.7 Hz bins
  assert.ok(Math.abs(d.freq - fm) < 15, `tone ${d.freq}`);
});
