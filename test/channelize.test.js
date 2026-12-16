'use strict';
// The extraction DSP against straightforward reference implementations (direct convolution, no blocks, no oscillator tricks).
const test = require('node:test');
const assert = require('node:assert');
const {
  lowpass, hamming, kaiser, decimationFactor, decimatingFilter, resamplingFilter, limitDenominator, resampleRatio, decimateBlock, resampleBlock,
} = require('../src/dsp/channelize');

/** Deterministic complex test signal: two tones plus a little pseudo-random wobble. */
function signal(n, fs) {
  const x = new Float32Array(2 * n);
  for (let t = 0; t < n; t++) {
    const a = (2 * Math.PI * 1234 * t) / fs, b = (2 * Math.PI * -40000 * t) / fs, w = Math.sin(t * 12.9898) * 0.01;
    x[2 * t] = 0.5 * Math.cos(a) + 0.3 * Math.cos(b) + w;
    x[2 * t + 1] = 0.5 * Math.sin(a) + 0.3 * Math.sin(b) - w;
  }
  return x;
}

/** read(start, n) over `x` (interleaved), zeros outside it. */
const reader = (x) => (start, n) => {
  const out = new Float32Array(2 * n), len = x.length / 2;
  for (let i = 0; i < n; i++) {
    const j = start + i;
    if (j >= 0 && j < len) { out[2 * i] = x[2 * j]; out[2 * i + 1] = x[2 * j + 1]; }
  }
  return out;
};

/** Reference: mix by exp(-2 pi i f t / fs) in float64, then y[k] = sum_i h[i] x[kq + half - i]. */
function referenceDecimate(x, count, q, f, fs) {
  const { h, half } = decimatingFilter(q);
  const mixed = new Float64Array(2 * count);
  for (let t = 0; t < count; t++) {
    const ph = (-2 * Math.PI * f * t) / fs, c = Math.cos(ph), s = Math.sin(ph);
    mixed[2 * t] = x[2 * t] * c - x[2 * t + 1] * s;
    mixed[2 * t + 1] = x[2 * t] * s + x[2 * t + 1] * c;
  }
  const n = Math.ceil(count / q), out = new Float64Array(2 * n);
  for (let k = 0; k < n; k++) {
    for (let i = 0; i < h.length; i++) {
      const j = k * q + half - i;
      if (j < 0 || j >= count) continue;
      out[2 * k] += h[i] * mixed[2 * j]; out[2 * k + 1] += h[i] * mixed[2 * j + 1];
    }
  }
  return out;
}

function near(a, b, tol, what) {
  assert.strictEqual(a.length, b.length, `${what}: length ${a.length} vs ${b.length}`);
  let worst = 0;
  for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
  assert.ok(worst <= tol, `${what}: worst difference ${worst}`);
}

test('lowpass: unity DC gain, symmetric, and the windows behave', () => {
  for (const [taps, cut, win] of [[41, 0.25, hamming], [101, 0.1, kaiser(5)], [1, 1, hamming]]) {
    const h = lowpass(taps, cut, win);
    assert.ok(Math.abs(h.reduce((s, v) => s + v, 0) - 1) < 1e-12);
    for (let i = 0; i < taps; i++) assert.ok(Math.abs(h[i] - h[taps - 1 - i]) < 1e-15, `symmetry at ${i}`);
  }
  assert.strictEqual(hamming(0, 1), 1);
  assert.ok(Math.abs(hamming(0, 11) - 0.08) < 1e-12 && Math.abs(hamming(5, 11) - 1) < 1e-12);
  const k = kaiser(5);
  assert.ok(Math.abs(k(10, 21) - 1) < 1e-12 && k(0, 21) < 0.04 && k(0, 21) > 0.03); // 1 / I0(5) = 0.0367
});

test('decimationFactor and the filters it implies', () => {
  assert.strictEqual(decimationFactor(2e6, 50e3), 40);
  assert.strictEqual(decimationFactor(2e6, 3e6), 1);
  assert.strictEqual(decimationFactor(10e6, 25e3 * 2), 200);
  assert.deepStrictEqual(decimatingFilter(1), { h: Float64Array.of(1), half: 0 });
  const r = resamplingFilter(3, 2);
  assert.strictEqual(r.h.length, 61);
  assert.ok(Math.abs(r.h.reduce((s, v) => s + v, 0) - 3) < 1e-9, 'resampler gain = up');
});

test('limitDenominator / resampleRatio match Fraction.limit_denominator', () => {
  assert.deepStrictEqual(limitDenominator(0.5, 10), [1, 2]);
  assert.deepStrictEqual(limitDenominator(Math.E, 100), [193, 71]);
  assert.deepStrictEqual(limitDenominator(1 / 3, 2), [1, 2]); // the semiconvergent check: 1/2 is nearer than 0/1
  assert.deepStrictEqual(limitDenominator(2, 1), [2, 1]);
  assert.deepStrictEqual(resampleRatio(48e3, 48e3), { up: 1, down: 1 });
  assert.deepStrictEqual(resampleRatio(2.4e6 / 50, 44.1e3), { up: 147, down: 160 });
});

test('decimateBlock equals a direct mix + convolution, whatever the block boundaries', () => {
  const fs = 1e6, count = 5000, q = 7, f = 1500;
  const x = signal(count, fs);
  const ref = referenceDecimate(x, count, q, f, fs);
  const filter = decimatingFilter(q), nOut = Math.ceil(count / q);
  const whole = decimateBlock(reader(x), count, 0, nOut, q, filter, f, fs);
  near(whole, ref, 2e-6, 'one block');
  // odd-sized blocks, starting anywhere: the oscillator is re-anchored, so the result does not depend on the split
  const parts = new Float32Array(2 * nOut);
  for (const [a, b] of [[0, 13], [13, 200], [200, 201], [201, nOut]]) parts.set(decimateBlock(reader(x), count, a, b, q, filter, f, fs), 2 * a);
  near(parts, whole, 1e-6, 'split blocks');
});

test('decimateBlock with q = 1 is a pure frequency shift', () => {
  const fs = 48000, count = 2048, f = 1234;
  const x = signal(count, fs);
  const y = decimateBlock(reader(x), count, 0, count, 1, decimatingFilter(1), f, fs);
  // the 1234 Hz tone is now at DC: its average over the record is ~0.5 + 0j, the other tone averages out
  let re = 0, im = 0;
  for (let t = 0; t < count; t++) { re += y[2 * t]; im += y[2 * t + 1]; }
  assert.ok(Math.abs(re / count - 0.5) < 0.01 && Math.abs(im / count) < 0.01, `DC ${re / count}, ${im / count}`);
});

test('resampleBlock equals a direct upsample-filter-downsample, and blocks join seamlessly', () => {
  const nIn = 3000, up = 3, down = 4;
  const x = signal(nIn, 1e5);
  const filter = resamplingFilter(up, down);
  const { h, half } = filter;
  const nOut = Math.ceil((nIn * up) / down);
  // reference: zero-stuff by `up`, convolve with h (centred), keep every `down`-th
  const ref = new Float64Array(2 * nOut);
  for (let m = 0; m < nOut; m++) {
    const centre = m * down;
    for (let i = 0; i < h.length; i++) {
      const u = centre + half - i; // upsampled-domain index
      if (u < 0 || u % up) continue;
      const j = u / up;
      if (j >= nIn) continue;
      ref[2 * m] += h[i] * x[2 * j]; ref[2 * m + 1] += h[i] * x[2 * j + 1];
    }
  }
  const whole = resampleBlock(reader(x), nIn, 0, nOut, up, down, filter);
  near(whole, ref, 2e-6, 'one block');
  const parts = new Float32Array(2 * nOut);
  for (const [a, b] of [[0, 1], [1, 777], [777, nOut]]) parts.set(resampleBlock(reader(x), nIn, a, b, up, down, filter), 2 * a);
  near(parts, whole, 0, 'split blocks');
});

test('resampleBlock keeps a tone at its frequency and level', () => {
  const fsIn = 50e3, up = 24, down = 25, nIn = 20000, f = 3000;
  const x = new Float32Array(2 * nIn);
  for (let t = 0; t < nIn; t++) { x[2 * t] = 0.4 * Math.cos((2 * Math.PI * f * t) / fsIn); x[2 * t + 1] = 0.4 * Math.sin((2 * Math.PI * f * t) / fsIn); }
  const y = resampleBlock(reader(x), nIn, 0, Math.floor((nIn * up) / down), up, down, resamplingFilter(up, down));
  const fsOut = (fsIn * up) / down, mid = 5000;
  const amp = Math.hypot(y[2 * mid], y[2 * mid + 1]);
  const dphi = Math.atan2(y[2 * mid] * y[2 * mid + 3] - y[2 * mid + 1] * y[2 * mid + 2], y[2 * mid] * y[2 * mid + 2] + y[2 * mid + 1] * y[2 * mid + 3]);
  assert.ok(Math.abs(amp - 0.4) < 0.005, `amplitude ${amp}`);
  assert.ok(Math.abs((dphi * fsOut) / (2 * Math.PI) - f) < 1, `frequency ${(dphi * fsOut) / (2 * Math.PI)}`);
});

// ---- multi-stage decimation (audio monitor) ----
const { smoothFactor, decimationStages, cascadeBlock } = require('../src/dsp/channelize');

/** A single complex tone, as a read function over an infinite-ish window of `count` samples. */
const toneReader = (f, fs, amp = 1) => (start, n) => {
  const out = new Float32Array(2 * n);
  for (let k = 0; k < n; k++) { const ph = (2 * Math.PI * f * (start + k)) / fs; out[2 * k] = amp * Math.cos(ph); out[2 * k + 1] = amp * Math.sin(ph); }
  return out;
};
const rms = (y, from = 0) => { let s = 0, m = 0; for (let k = from; k < y.length / 2; k++, m++) s += y[2 * k] ** 2 + y[2 * k + 1] ** 2; return Math.sqrt(s / m); };

test('smoothFactor / decimationStages: factors multiply to q, few stages, small q untouched', () => {
  for (const q of [2, 8, 15]) { assert.strictEqual(smoothFactor(q), q); assert.strictEqual(decimationStages(q).length, 1); }
  for (const q of [16, 80, 128, 1666, 1667, 4166, 9973]) {
    const s = smoothFactor(q);
    assert.ok(s <= q && s >= 0.9 * q, `${q} -> ${s}`);
    const st = decimationStages(s);
    assert.strictEqual(st.reduce((p, x) => p * x.q, 1), s, `stages of ${s}`);
    assert.ok(st.every((x) => x.q <= 32) || st.length === 1, `${s}: ${st.map((x) => x.q)}`);
    assert.deepStrictEqual(st[st.length - 1].filter.h, decimatingFilter(st[st.length - 1].q).h, 'last stage is the single-stage design');
  }
  for (const q of [17, 31, 9973]) assert.strictEqual(decimationStages(q).length, 1, `prime ${q} does not split`);
});

test('cascadeBlock: blocks join exactly, and in-band it matches the single-stage decimator', () => {
  const fs = 2e6, q = 160, n = 400, count = q * n;
  const x = signal(count, fs), read = reader(x, count), stages = decimationStages(q);
  assert.ok(stages.length >= 2);
  const whole = cascadeBlock(read, count, 0, n, stages, 3000, fs);
  const parts = new Float32Array(2 * n);
  for (const [a, b] of [[0, 37], [37, 38], [38, 211], [211, n]]) parts.set(cascadeBlock(read, count, a, b, stages, 3000, fs), 2 * a);
  assert.deepStrictEqual(parts, whole);
  // the 1234 Hz tone, moved to -1766 Hz, is well inside fs / q / 2 = 6.25 kHz: both decimators keep it the same (away from edges)
  const single = decimateBlock(read, count, 0, n, q, decimatingFilter(q), 3000, fs);
  let err = 0;
  for (let k = 40; k < n - 40; k++) err = Math.max(err, Math.hypot(whole[2 * k] - single[2 * k], whole[2 * k + 1] - single[2 * k + 1]));
  assert.ok(err < 1e-3, `max difference ${err}`);
});

test('cascadeBlock: what would alias onto the output band is rejected, as single-stage', () => {
  const fs = 20e6, q = 1664, r1 = fs / q, stages = decimationStages(q), n = 300, count = 1e12;
  const leak = (f, st) => 20 * Math.log10(rms(st ? cascadeBlock(toneReader(f, fs), count, 0, n, st, 0, fs)
    : decimateBlock(toneReader(f, fs), count, 0, n, q, decimatingFilter(q), 0, fs), 20) + 1e-30);
  // tones that the early stages alone must stop (they fold onto the band at the first stage's output, or far out)
  for (const f of [fs / stages[0].q + 0.25 * r1, 7.25 * r1, 3.3 * r1]) {
    const db = leak(f, stages);
    assert.ok(db < -70, `tone at ${(f / r1).toFixed(2)} r1 leaks at ${db.toFixed(1)} dB`);
  }
  // just past the final Nyquist the last stage decides, the same filter as single-stage
  const near = leak(0.7 * r1, stages), single = leak(0.7 * r1, null);
  assert.ok(near < single + 1, `0.7 r1: cascade ${near.toFixed(1)} dB, single-stage ${single.toFixed(1)} dB`);
  const pass = cascadeBlock(toneReader(0.2 * r1, fs), count, 0, n, stages, 0, fs);
  assert.ok(Math.abs(rms(pass, 20) - 1) < 0.01, `passband gain ${rms(pass, 20)}`);
});
