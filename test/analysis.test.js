'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { describe, workerView } = require('../src/iq/formats');
const { SampleReader } = require('../src/iq/reader');
const { measureBox, timeDomain } = require('../src/dsp/analysis');
const { tmpdir, tones, encode } = require('./fixtures');

const FS = 1e6;

/** Deterministic complex white noise of total power `power` (dBFS = 10 log10 power). */
function noise(n, power, seed = 1) {
  let s = seed >>> 0;
  const rnd = () => { // mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = new Float64Array(2 * n), sd = Math.sqrt(power / 2);
  for (let i = 0; i < n; i++) {
    const r = Math.sqrt(-2 * Math.log(rnd() + 1e-12)), th = 2 * Math.PI * rnd();
    out[2 * i] = sd * r * Math.cos(th); out[2 * i + 1] = sd * r * Math.sin(th);
  }
  return out;
}

function recording(iq) {
  const dir = tmpdir();
  const p = path.join(dir, 'r_1Msps.cf32');
  fs.writeFileSync(p, encode(iq, 'cf32_le'));
  const d = describe(p);
  return { d, reader: new SampleReader(workerView(d)) };
}

const N = 1 << 18;
const toneAmp = 0.3, toneF = 123456;
const noisePower = 1e-4; // -40 dBFS over the full 1 MHz: -100 dBFS/Hz

function mixed() {
  const t = tones(N, FS, [{ f: toneF, amp: toneAmp }]), w = noise(N, noisePower);
  for (let i = 0; i < t.length; i++) t[i] += w[i];
  return t;
}

test('box measurement: channel power, peak, noise density, C/N, occupied bandwidth', () => {
  const { d, reader } = recording(mixed());
  const m = measureBox(reader, workerView(d), { t0: 0.01, t1: 0.25, f0: toneF - 5e3, f1: toneF + 5e3 });
  const tone = 20 * Math.log10(toneAmp); // -10.5 dBFS
  assert.ok(Math.abs(m.channelPowerDb - tone) < 0.2, `channel power ${m.channelPowerDb} vs ${tone}`);
  assert.ok(Math.abs(m.peakFreq - toneF) <= m.binHz, `peak at ${m.peakFreq}`);
  assert.ok(Math.abs(m.peakDb - tone) < 1.5, `peak ${m.peakDb}`); // scalloping of an off-bin tone
  assert.ok(Math.abs(m.noiseDensityDbHz - -100) < 0.5, `noise density ${m.noiseDensityDbHz} dBFS/Hz`);
  // the box holds 10 kHz of noise: -60 dBFS; C/N = tone - that
  assert.ok(Math.abs(m.cnDb - (tone + 60)) < 0.5, `C/N ${m.cnDb}`);
  assert.ok(m.obwHz < 10 * m.binHz && m.obwLo <= toneF && m.obwHi >= toneF, `OBW ${m.obwHz} [${m.obwLo}, ${m.obwHi}]`);
  reader.close();
});

test('box over noise only: channel power = noise density x bandwidth, independent of FFT size', () => {
  const { d, reader } = recording(noise(N, noisePower, 7));
  for (const [f0, f1] of [[-200e3, 200e3], [-2e3, 2e3]]) {
    const m = measureBox(reader, workerView(d), { t0: 0, t1: N / FS, f0, f1 });
    const expect = -100 + 10 * Math.log10(f1 - f0);
    assert.ok(Math.abs(m.channelPowerDb - expect) < 0.5, `${f1 - f0} Hz box: ${m.channelPowerDb} vs ${expect} (fft ${m.fftSize})`);
  }
  reader.close();
});

test('time domain: burst power edges and the baseband I/Q of a tone', () => {
  const iq = tones(N, FS, [{ f: toneF, amp: toneAmp }]);
  for (let t = 0; t < N; t++) if (t < N / 4 || t >= N / 2) { iq[2 * t] = 0; iq[2 * t + 1] = 0; }
  const { d, reader } = recording(iq);
  const dur = N / FS;
  const box = { t0: 0, t1: dur, f0: toneF - 8e3, f1: toneF + 2e3, focus: (3 * dur) / 8 };
  const r = timeDomain(reader, workerView(d), box);
  const at = (t) => r.power.db[Math.floor((t - r.power.t0) / r.power.dt)];
  assert.ok(at(dur * 0.375) > -12 && at(dur * 0.375) < -9, `in burst ${at(dur * 0.375)}`);
  assert.ok(at(dur * 0.1) < -100 && at(dur * 0.8) < -100, `outside ${at(dur * 0.1)} / ${at(dur * 0.8)}`);
  // I/Q: the tone sits at toneF - box centre = +3 kHz, amplitude toneAmp, inside the burst
  const { i, q, rate, t0: iq0 } = r.iq;
  assert.ok(rate >= 10e3, `rate ${rate}`);
  const mid = Math.floor(((dur * 0.375 - iq0) * rate));
  const amp = Math.hypot(i[mid], q[mid]);
  assert.ok(Math.abs(amp - toneAmp) < 0.03, `amplitude ${amp}`);
  const dphi = Math.atan2(i[mid] * q[mid + 1] - q[mid] * i[mid + 1], i[mid] * i[mid + 1] + q[mid] * q[mid + 1]);
  const freq = (dphi * rate) / (2 * Math.PI);
  assert.ok(Math.abs(freq - 3e3) < 50, `baseband frequency ${freq}`);
  reader.close();
});

test('time domain without a focus puts the I/Q window on the strongest stretch of the box', () => {
  const iq = tones(N, FS, [{ f: toneF, amp: toneAmp }]);
  for (let t = 0; t < N; t++) if (t < (3 * N) / 4) { iq[2 * t] = 0; iq[2 * t + 1] = 0; } // burst in the last quarter only
  const { d, reader } = recording(iq);
  const dur = N / FS;
  // the whole band: the I/Q window (2^17 input samples) is half the box, so where it goes matters
  const r = timeDomain(reader, workerView(d), { t0: 0, t1: dur, f0: -FS / 2, f1: FS / 2, focus: null });
  assert.ok(!r.iq.fullBox);
  const mid = r.iq.t0 + r.iq.n / r.iq.rate / 2;
  assert.ok(mid >= 0.74 * dur, `I/Q window centred at ${mid} s, burst from ${0.75 * dur} s`);
  const centred = timeDomain(reader, workerView(d), { t0: 0, t1: dur, f0: -FS / 2, f1: FS / 2, focus: 0.1 });
  assert.ok(centred.iq.t0 + centred.iq.n / centred.iq.rate / 2 < 0.5 * dur, 'an explicit focus is honoured');
  reader.close();
});
