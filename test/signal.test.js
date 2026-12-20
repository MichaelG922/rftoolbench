'use strict';
// media/signal.js (the Time / IQ window's signal-identification maths) on synthetic signals with known answers.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const sandbox = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'media', 'signal.js'), 'utf8'), sandbox);
const S = sandbox.SignalMath;

const RATE = 48000;

/** Deterministic pseudo-random generator (mulberry32). */
function rng(seed = 1) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** PSK with `order` phases at `baud`, band-limited by a moving average one symbol long (so the envelope dips at transitions, as
 *  any filtered PSK does), mixed to `offset` Hz. */
function psk(order, baud, offset, n = 1 << 16, seed = 3) {
  const r = rng(seed), sps = RATE / baud;
  const sym = Array.from({ length: Math.ceil(n / sps) + 2 }, () => Math.floor(r() * order));
  const bi = new Float64Array(n), bq = new Float64Array(n);
  for (let k = 0; k < n; k++) { const a = (2 * Math.PI * sym[Math.floor(k / sps)]) / order + Math.PI / 4; bi[k] = Math.cos(a); bq[k] = Math.sin(a); }
  const L = Math.round(sps), I = new Float32Array(n), Q = new Float32Array(n);
  let si = 0, sq = 0;
  for (let k = 0; k < n; k++) {
    si += bi[k] - (k >= L ? bi[k - L] : 0); sq += bq[k] - (k >= L ? bq[k - L] : 0);
    const ph = (2 * Math.PI * offset * k) / RATE, c = Math.cos(ph), s = Math.sin(ph), x = si / L, y = sq / L;
    I[k] = x * c - y * s; Q[k] = x * s + y * c;
  }
  return { i: I, q: Q, rate: RATE, t0: 0 };
}

/** Continuous-phase 2-FSK, +-dev Hz, at `baud`. */
function fsk(baud, dev, n = 1 << 16, seed = 5) {
  const r = rng(seed), sps = RATE / baud, bits = Array.from({ length: Math.ceil(n / sps) + 1 }, () => (r() < 0.5 ? -1 : 1));
  const I = new Float32Array(n), Q = new Float32Array(n);
  let ph = 0;
  for (let k = 0; k < n; k++) { ph += (2 * Math.PI * dev * bits[Math.floor(k / sps)]) / RATE; I[k] = Math.cos(ph); Q[k] = Math.sin(ph); }
  return { i: I, q: Q, rate: RATE, t0: 0 };
}

function tone(f, n = 4096, amp = 0.5) {
  const I = new Float32Array(n), Q = new Float32Array(n);
  for (let k = 0; k < n; k++) { I[k] = amp * Math.cos((2 * Math.PI * f * k) / RATE); Q[k] = amp * Math.sin((2 * Math.PI * f * k) / RATE); }
  return { i: I, q: Q, rate: RATE, t0: 0 };
}

function noise(n, seed = 9) {
  const r = rng(seed), I = new Float32Array(n), Q = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const m = Math.sqrt(-Math.log(r() + 1e-12)), a = 2 * Math.PI * r(); // unit-power complex Gaussian
    I[k] = m * Math.cos(a); Q[k] = m * Math.sin(a);
  }
  return { i: I, q: Q, rate: RATE, t0: 0 };
}

test('fft matches a direct DFT', () => {
  const n = 32, re = new Float64Array(n), im = new Float64Array(n);
  for (let k = 0; k < n; k++) { re[k] = Math.sin(k * 0.9) + k / n; im[k] = Math.cos(k * 1.7); }
  const xr = Float64Array.from(re), xi = Float64Array.from(im);
  S.fft(re, im);
  for (let f = 0; f < n; f++) {
    let sr = 0, si = 0;
    for (let t = 0; t < n; t++) { const a = (-2 * Math.PI * f * t) / n; sr += xr[t] * Math.cos(a) - xi[t] * Math.sin(a); si += xr[t] * Math.sin(a) + xi[t] * Math.cos(a); }
    assert.ok(Math.abs(sr - re[f]) < 1e-9 && Math.abs(si - im[f]) < 1e-9, `bin ${f}`);
  }
});

test('derived: a tone has constant amplitude, its frequency, and a phase ramp that keeps going past ±π', () => {
  const { amp, freq, phase } = S.derived(tone(-1500));
  for (let k = 0; k < amp.length; k++) assert.ok(Math.abs(amp[k] - 0.5) < 1e-6);
  for (let k = 0; k < freq.length; k++) assert.ok(Math.abs(freq[k] + 1500) < 0.01, `freq[${k}] ${freq[k]}`);
  const slope = (phase[4000] - phase[0]) / 4000;
  assert.ok(Math.abs(slope - (-2 * Math.PI * 1500) / RATE) < 1e-6, 'unwrapped: no 2π jumps');
  assert.ok(phase[4000] < -100, 'many turns');
});

test('derived: FSK frequency shows the two tones', () => {
  const { freq } = S.derived(fsk(1200, 2000));
  const near = (f) => freq.filter((v) => Math.abs(v - f) < 50).length;
  assert.ok(near(2000) + near(-2000) > 0.95 * freq.length);
  assert.ok(near(2000) > 0.3 * freq.length && near(-2000) > 0.3 * freq.length);
});

test('symbol rate: the power envelope finds filtered PSK, the frequency transitions find FSK', () => {
  for (const [sig, baud, kind] of [[psk(2, 2400, 700), 2400, 'env'], [psk(4, 4800, -300), 4800, 'env'], [fsk(1200, 2000), 1200, 'fsk']]) {
    const e = S.estimateSymbolRate(sig);
    assert.ok(e, `${kind} ${baud}: nothing found`);
    assert.strictEqual(e.kind, kind);
    assert.ok(Math.abs(e.rate - baud) / baud < 0.005, `${kind}: ${e.rate} vs ${baud}`);
  }
  assert.strictEqual(S.estimateSymbolRate(tone(1000, 1 << 14)), null, 'a pure tone has no symbol rate');
  assert.strictEqual(S.estimateSymbolRate(noise(1 << 15)), null, 'neither has noise');
});

/** Broadcast-style FM at 250 ksps: audio tones and noise plus a 19 kHz stereo pilot (10 % of the 75 kHz deviation). */
function broadcastFm(n = 1 << 17, seed = 9) {
  const r = rng(seed), fs = 250e3, I = new Float32Array(n), Q = new Float32Array(n);
  let ph = 0, lp = 0;
  for (let k = 0; k < n; k++) {
    const t = k / fs;
    lp += 0.05 * (r() - 0.5 - lp); // programme: low-passed noise
    const m = 0.4 * Math.sin(2 * Math.PI * 1100 * t) + 0.25 * Math.sin(2 * Math.PI * 5300 * t) + 4 * lp + 0.1 * Math.sin(2 * Math.PI * 19e3 * t);
    ph += (2 * Math.PI * 75e3 * m) / fs;
    I[k] = Math.cos(ph) + 0.01 * (r() - 0.5); Q[k] = Math.sin(ph) + 0.01 * (r() - 0.5);
  }
  return { i: I, q: Q, rate: fs, t0: 0, bandwidth: 200e3 };
}

test('symbol rate: analog FM is no symbol stream (its stereo pilot made |Δf| lines at 38 / 76 kHz); FSK idling on 1010 keeps its rate', () => {
  const fm = broadcastFm();
  assert.ok(S.modulationTones(fm, 125e3).some((f) => Math.abs(f - 19e3) < 50), `the pilot found: ${S.modulationTones(fm, 125e3)}`);
  assert.strictEqual(S.estimateSymbolRate(fm), null);
  // FSK alternating for the whole window: its frequency a square wave at half the rate, which holds all of its variation
  const n = 1 << 16, baud = 2400, sps = RATE / baud, I = new Float32Array(n), Q = new Float32Array(n);
  let ph = 0;
  for (let k = 0; k < n; k++) { ph += (2 * Math.PI * 2400 * (Math.floor(k / sps) % 2 ? 1 : -1)) / RATE; I[k] = Math.cos(ph); Q[k] = Math.sin(ph); }
  const e = S.estimateSymbolRate({ i: I, q: Q, rate: RATE, t0: 0 });
  assert.ok(e && Math.abs(e.rate / baud - 1) < 0.005, JSON.stringify(e));
  // random FSK and PSK: no tones in their frequency
  assert.strictEqual(JSON.stringify(S.modulationTones(fsk(1200, 2000), RATE / 2).filter((f) => f >= 1200 / 8)), "[]");
  assert.strictEqual(JSON.stringify(S.modulationTones(psk(4, 4800, -300), RATE / 2).filter((f) => f >= 4800 / 8 && f < 4800)), "[]");
});

// From review of 55d13b5: in a short window the spectrum of random FSK data's frequency (a hump near 0 Hz, a few coarse bins
// wide) passed for a steady tone and rejected the true rate. A tone must now be narrow.
test('symbol rate: short windows of random FSK keep their rate (the data\'s own spectrum is no tone)', () => {
  for (const [baud, dev, ms] of [[1200, 2000, 100], [1200, 2000, 50], [2400, 1200, 50], [4800, 2400, 30]]) {
    for (let seed = 1; seed <= 6; seed++) {
      const e = S.estimateSymbolRate(fsk(baud, dev, Math.round((RATE * ms) / 1000), seed));
      assert.ok(e && Math.abs(e.rate / baud - 1) < 0.01, `${baud} baud, ${ms} ms, seed ${seed}: ${JSON.stringify(e && e.rate)}`);
    }
  }
});

test('power-law lines: x² finds BPSK at twice its offset, x⁴ finds QPSK at four times; the wrong order finds nothing clear', () => {
  const bpsk = psk(2, 2400, 700), qpsk = psk(4, 2400, 300);
  const x2 = S.lineSpectrum(bpsk, 'x2').peak;
  assert.ok(Math.abs(x2.freq - 1400) < 10 && x2.prominence > 20, `BPSK x² ${x2.freq} Hz, ${x2.prominence} dB`);
  const x4 = S.lineSpectrum(qpsk, 'x4').peak;
  assert.ok(Math.abs(x4.freq - 1200) < 10 && x4.prominence > 20, `QPSK x⁴ ${x4.freq} Hz, ${x4.prominence} dB`);
  const qx2 = S.lineSpectrum(qpsk, 'x2').peak;
  assert.ok(qx2.prominence < x4.prominence - 10, `QPSK in x² is not a clean line (${qx2.prominence} dB)`);
  const s = S.lineSpectrum(bpsk, 'env');
  assert.strictEqual(s.freqs[0], 0);
  assert.ok(Math.abs(s.freqs[s.freqs.length - 1] - RATE / 2) < 1e-9, 'real transforms: 0..rate/2');
  assert.ok(S.lineSpectrum(bpsk, 'x8').freqs[0] < 0, 'complex transforms: from -rate/2');
  assert.throws(() => S.lineSpectrum(bpsk, 'x3'), /unknown/);
});

test('eye: clean NRZ folded at its rate is open in the middle of the symbol, and closes at the wrong rate', () => {
  const sps = 20, n = 4000, r = rng(4), bits = Array.from({ length: n / sps }, () => (r() < 0.5 ? -1 : 1));
  const series = Float32Array.from({ length: n }, (_, k) => bits[Math.floor(k / sps)]);
  const openness = (e) => { // hits in the middle band of rows, at the centre column of each symbol
    let mid = 0;
    for (const x of [Math.round(e.width / 4), Math.round((3 * e.width) / 4)]) {
      for (let y = Math.round(e.height * 0.3); y < e.height * 0.7; y++) mid += e.hist[y * e.width + x];
    }
    return mid;
  };
  const good = S.eye(series, RATE, RATE / sps, 0, { lo: -1.5, hi: 1.5 });
  assert.strictEqual(openness(good), 0, 'open eye');
  assert.ok(good.max > 0 && good.traces > 50);
  const wrong = S.eye(series, RATE, RATE / (sps * 1.37), 0, { lo: -1.5, hi: 1.5 });
  assert.ok(openness(wrong) > 0, 'a wrong rate smears transitions into the middle');
  const auto = S.eye(series, RATE, RATE / sps);
  assert.ok(auto.lo < -1 && auto.hi > 1, `auto range ${auto.lo}..${auto.hi}`);
  assert.throws(() => S.eye(series, RATE, 0), /positive symbol rate/);
});

test('ccdf: a constant envelope has no peaks, Gaussian noise follows exp(-x)', () => {
  const t = S.ccdf(tone(1000, 10000));
  assert.ok(Math.abs(t.papr) < 1e-4, `tone PAPR ${t.papr}`);
  const g = S.ccdf(noise(200000));
  // P(power > x * mean) = exp(-x): exceeded 1 % of the time at 10 log10(ln 100) = 6.63 dB, 10 % at 3.62 dB
  assert.ok(Math.abs(g.at.p1 - 6.63) < 0.15, `1 %: ${g.at.p1}`);
  assert.ok(Math.abs(g.at.p10 - 3.62) < 0.1, `10 %: ${g.at.p10}`);
  assert.ok(g.papr > 9 && g.papr < 13, `PAPR ${g.papr}`);
  for (let j = 1; j < g.points.length; j++) assert.ok(g.points[j].prob <= g.points[j - 1].prob && g.points[j].db > g.points[j - 1].db);
  const short = S.ccdf(noise(500));
  assert.strictEqual(short.at.p001, null, 'too few samples to state 0.01 %');
  assert.strictEqual(S.ccdf({ i: new Float32Array(10), q: new Float32Array(10) }).points.length, 0);
});

test('symbolPhase finds the middle of filtered symbols and the flat tops of FSK symbols', () => {
  // filtered PSK amplitude: the moving average peaks at the end of each symbol (the filter delay) -- k = sps - 1 within the symbol
  const sig = psk(4, 2400, 0, 1 << 15), sps = RATE / 2400;
  const amp = Float32Array.from(sig.i, (v, k) => Math.hypot(v, sig.q[k]));
  const t = S.symbolPhase(amp, RATE, 2400) * RATE;
  const d = Math.min(Math.abs(t - (sps - 1)), Math.abs(t + 1));
  assert.ok(d < sps * 0.1, `PSK timing ${t.toFixed(2)} samples into the symbol, expected ~${sps - 1}`);
  // FSK-like frequency: NRZ +-1 with symbols starting at k = 0 mod 20, smoothed by a 10-sample moving average, so each symbol's
  // flat top runs from k = 9 to 19 and its middle is ~14
  const r = rng(2), bits = Array.from({ length: 300 }, () => (r() < 0.5 ? -1 : 1));
  const nrz = Float32Array.from({ length: 6000 }, (_, k) => bits[Math.floor(k / 20)]);
  const smooth = Float32Array.from(nrz, (_, k) => { let a = 0; for (let j = 0; j < 10; j++) a += nrz[Math.max(0, k - j)]; return a / 10; });
  const tt = S.symbolPhase(Float32Array.from(smooth, (v) => v * 2000 + 500), RATE, RATE / 20, { centred: true }) * RATE;
  assert.ok(tt >= 9 && tt <= 19, `FSK timing ${tt} samples into the symbol, expected on the flat top 9..19`);
  assert.strictEqual(S.symbolPhase(amp, RATE, 0), 0);
});

test('persistence counts each level per column; occupancy is the share of rows above the threshold', () => {
  // 4 rows x 3 columns: column 0 always -80, column 1 -20 in one row (a burst) else -80, column 2 not finite in one row
  const data = Float32Array.from([-80, -80, -80, -80, -20, -80, -80, -80, NaN, -80, -80, -80]);
  const p = S.persistence(data, 4, 3, -100, 0, 10);
  const at = (lvl, c) => p.hist[lvl * 3 + c];
  assert.strictEqual(p.rows, 4);
  assert.strictEqual(at(8, 0), 4, '-80 dB is level 8 of 10 counted from the top');
  assert.deepStrictEqual([at(8, 1), at(2, 1)], [3, 1], 'the burst shows once at -20 dB');
  assert.strictEqual(at(8, 2), 3, 'NaN rows are skipped');
  assert.strictEqual(p.max, 4);
  const clamp = S.persistence(Float32Array.of(10, -500), 1, 2, -100, 0, 10);
  assert.deepStrictEqual([clamp.hist[0], clamp.hist[9 * 2 + 1]], [1, 1], 'out of range clamps to the end bins');
  const skip = S.persistence(data, 4, 3, -100, 0, 10, (r) => r !== 1);
  assert.strictEqual(skip.rows, 3);
  assert.strictEqual(skip.hist[2 * 3 + 1], 0, 'the skipped row is not counted');

  const occ = S.occupancy(data, 4, 3, (c) => (c === 0 ? Infinity : -50));
  assert.ok(Number.isNaN(occ[0]), 'untested column');
  assert.strictEqual(occ[1], 0.25);
  assert.strictEqual(occ[2], 0);
});

test('audioPost removes DC, levels to half scale, and carries its state across chunks', () => {
  const rate = 48000, n = 48000, x = Float32Array.from({ length: n }, (_, k) => 3 + 0.01 * Math.sin((2 * Math.PI * 500 * k) / rate));
  const y = S.audioPost({}, x, rate);
  let mean = 0, peak = 0;
  for (let k = n / 2; k < n; k++) { mean += y[k] / (n / 2); peak = Math.max(peak, Math.abs(y[k])); }
  assert.ok(Math.abs(mean) < 0.01, `DC left ${mean}`);
  assert.ok(Math.abs(peak - 0.5) < 0.02, `peak ${peak}`);
  const st = {}, a = S.audioPost(st, x.subarray(0, 1000), rate), b = S.audioPost(st, x.subarray(1000), rate);
  for (let k = 0; k < n; k++) assert.strictEqual(k < 1000 ? a[k] : b[k - 1000], y[k], `sample ${k}`);
  assert.strictEqual(S.audioPost({}, new Float32Array(10), rate)[5], 0, 'silence stays silent');
});

test('estimatePeriod finds a pulse train\'s period (not a multiple); fold lines the pulses up', () => {
  const dt = 1e-4, n = 5000, period = 0.0103; // 1 ms pulses every 10.3 ms, with noise, over 0.5 s
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const x = Float32Array.from({ length: n }, (_, k) => ((k * dt) % period < 0.001 ? -20 : -60) + 2 * (rnd() - 0.5));
  const e = S.estimatePeriod(x, dt);
  assert.ok(e && Math.abs(e.period - period) < 0.05 * dt, `period ${e && e.period}`);
  assert.ok(e.strength > 0.8, `strength ${e.strength}`);
  const f = S.fold(x, dt, period, { width: 103 });
  assert.strictEqual(f.rows, Math.floor((n * dt) / period));
  for (let r = 0; r < f.rows; r++) {
    assert.ok(f.img[r * f.width + 3] > -30, `row ${r}: pulse at the start of the period`);
    assert.ok(f.img[r * f.width + 60] < -50, `row ${r}: quiet mid-period`);
  }
  const noise = Float32Array.from({ length: n }, () => rnd());
  assert.strictEqual(S.estimatePeriod(noise, dt), null, 'noise does not repeat');
  assert.throws(() => S.fold(x, dt, 0), /period must be positive/);
});

test('cyclicProfile: QPSK in noise shows its symbol rate; noise shows nothing', () => {
  const sig = psk(4, 4800, 3000), nz = noise(sig.i.length, 21);
  for (let k = 0; k < sig.i.length; k++) { sig.i[k] += nz.i[k]; sig.q[k] += nz.q[k]; } // noise at about the signal's power
  const t0 = Date.now(), r = S.cyclicProfile(sig);
  const ms = Date.now() - t0;
  assert.ok(r.peak, 'a cyclic feature');
  assert.ok(Math.abs(r.peak.alpha - 4800) <= 2 * r.dAlpha, `alpha ${r.peak.alpha}, step ${r.dAlpha}`);
  assert.ok(ms < 3000, `took ${ms} ms`);
  const n = S.cyclicProfile(noise(1 << 16, 4));
  assert.ok(!n.peak || n.peak.prominence < 3, `noise peak ${JSON.stringify(n.peak)}`);
  assert.throws(() => S.cyclicProfile(tone(1000, 64)), /too few samples/);
  // band-limited (as the I/Q window is: cut from one FFT): the empty part of the band must not make false features
  const bl = psk(4, 4800, 0), re = new Float64Array(bl.i), im = new Float64Array(bl.q), N = re.length;
  S.fft(re, im);
  for (let k = 0; k < N; k++) { const f = (k < N / 2 ? k : k - N) * (RATE / N); if (Math.abs(f) > 6000) { re[k] = 0; im[k] = 0; } }
  for (let k = 0; k < N; k++) im[k] = -im[k];
  S.fft(re, im); // inverse via conjugation
  const blIq = { i: Float32Array.from(re, (v) => v / N), q: Float32Array.from(im, (v) => -v / N), rate: RATE, t0: 0 };
  const b = S.cyclicProfile(blIq);
  assert.ok(b.peak && Math.abs(b.peak.alpha - 4800) <= 2 * b.dAlpha, `band-limited: ${JSON.stringify(b.peak)}`);
});

test('regressions: no hangs on absurd symbol rates or eye outliers; no false lines on band-limited noise; NaN-safe', () => {
  const n = 1 << 15, x = new Float32Array(n);
  let t = Date.now();
  assert.strictEqual(S.symbolPhase(x, RATE, 1e9), 0, 'symbol rate far above the sample rate');
  x[100] = 1e6; // one huge outlier in a flat series
  S.eye(x, RATE, 4800, 0);
  assert.ok(Date.now() - t < 3000, `took ${Date.now() - t} ms`); // a hang, not a speed limit: the suite runs in parallel
  // noise filtered to 30 % of the band, as the I/Q window always is (wider than the box)
  const nz = noise(1 << 16, 13), re = new Float64Array(nz.i), im = new Float64Array(nz.q), N = re.length;
  S.fft(re, im);
  for (let k = 0; k < N; k++) { const f = k < N / 2 ? k : N - k; if (f > 0.15 * N) { re[k] = 0; im[k] = 0; } }
  for (let k = 0; k < N; k++) im[k] = -im[k];
  S.fft(re, im);
  const bl = { i: Float32Array.from(re, (v) => v / N), q: Float32Array.from(im, (v) => -v / N), rate: RATE, t0: 0 };
  assert.strictEqual(S.estimateSymbolRate(bl), null, 'no symbol rate in band-limited noise');
  assert.strictEqual(S.cyclicProfile(bl).peak, null, 'no cyclic feature in band-limited noise');
  const a = Float32Array.from({ length: 4800 }, (_, k) => Math.sin(k / 10));
  a[50] = NaN;
  const y = S.audioPost({}, a, RATE);
  assert.ok(Number.isFinite(y[4000]) && Math.abs(y[4000]) > 0.01, 'audio continues after a NaN');
  const pulses = Float32Array.from({ length: 4000 }, (_, k) => (k % 100 < 10 ? 1 : 0));
  pulses[7] = NaN;
  assert.ok(Math.abs(S.estimatePeriod(pulses, 1).period - 100) < 0.5, 'period found despite a NaN');
});

test('estimateSymbolRate needs enough samples and symbols', () => {
  const short = psk(4, 4800, 0, 200);
  assert.strictEqual(S.estimateSymbolRate(short), null, '200 samples');
  const tone = psk(4, 4800, 0, 2048); // 2048 samples: 205 symbols, plenty
  assert.ok(Math.abs(S.estimateSymbolRate(tone).rate - 4800) < 100);
});

// The whole path the Time / IQ window takes: a generated recording, the box's time-domain extraction, then the estimator.
// Cases the estimator once got wrong (a tight box folded the line at the symbol rate; a wide box drowned FSK in noise; a tone
// gave the noise's band edge as a "symbol rate").
test('symbol rate through the box extraction: tight and wide boxes, and a tone with no rate', () => {
  const os = require('os');
  const synth = require('../src/synth');
  const { describe: describeFile, workerView } = require('../src/iq/formats');
  const { SampleReader } = require('../src/iq/reader');
  const { timeDomain } = require('../src/dsp/analysis');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rftb-rate-'));
  const FS = 1e6;
  const estimate = (sig, margin, i) => {
    const recipe = { sample_rate: FS, duration: 0.3, seed: 1, noise_dbfs: -40, signals: [{ start: 0.02, duration: 0.25, ...sig }] };
    const base = path.join(dir, `r${i}`);
    synth.writeRecording(recipe, base);
    const [lo, hi] = synth.occupied(synth.normalise(recipe).signals[0], synth.normalise(recipe));
    const w = ((hi - lo) * margin) / 2;
    const desc = describeFile(`${base}.sigmf-meta`), reader = new SampleReader(workerView(desc));
    try {
      const td = timeDomain(reader, workerView(desc), { t0: 0.02, t1: 0.27, f0: Math.max(-FS / 2, lo - w), f1: Math.min(FS / 2, hi + w), focus: null });
      return S.estimateSymbolRate(td.iq);
    } finally { reader.close(); }
  };
  try {
    const cases = [
      [{ type: 'psk', order: 2, symbol_rate: 17325, rolloff: 0.35, snr_db: 14, frequency: -23126 }, 0],
      [{ type: 'qam', order: 4, symbol_rate: 17483, rolloff: 0.2, snr_db: 19, frequency: -21716 }, 0],
      [{ type: 'fsk', order: 8, symbol_rate: 6110, deviation: 1528, snr_db: 22, frequency: -171461 }, 2],
      [{ type: 'ook', symbol_rate: 1961, rolloff: 0.35, snr_db: 18, frequency: -195541 }, 2],
    ];
    cases.forEach(([sig, margin], i) => {
      const e = estimate(sig, margin, i);
      assert.ok(e && Math.abs(e.rate - sig.symbol_rate) / sig.symbol_rate < 0.01, `${sig.type} ${sig.symbol_rate} Bd, margin ${margin}: got ${e && e.rate}`);
    });
    for (const [bw, i] of [[2e3, 10], [20e3, 11], [200e3, 12]]) {
      const recipe = { sample_rate: FS, duration: 0.3, seed: 3, noise_dbfs: -40, signals: [{ type: 'tone', frequency: 100e3, snr_db: 25 }] };
      const base = path.join(dir, `t${i}`);
      synth.writeRecording(recipe, base);
      const desc = describeFile(`${base}.sigmf-meta`), reader = new SampleReader(workerView(desc));
      try {
        const td = timeDomain(reader, workerView(desc), { t0: 0.02, t1: 0.27, f0: 100e3 - bw / 2, f1: 100e3 + bw / 2, focus: null });
        assert.strictEqual(S.estimateSymbolRate(td.iq), null, `a tone in a ${bw} Hz box has no symbol rate`);
      } finally { reader.close(); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The 7f3ff16 tone rule took every steady line for an analog tone however weak (a 1010 preamble's square wave, cut by the box,
// leaves faint aliased lines), and rejected every rate for one tone; the width rule kept a dropped rate's harmonics.
test('symbol rate through the box extraction: paging preambles (1010 at +-4.5 kHz) keep their rate', () => {
  const os = require('os');
  const { encode } = require('./fixtures');
  const { describe: describeFile, workerView } = require('../src/iq/formats');
  const { SampleReader } = require('../src/iq/reader');
  const { timeDomain } = require('../src/dsp/analysis');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rftb-pre-'));
  const FS = 250e3, n = 250000, r = rng(12345), g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  try {
    for (const [baud, snr] of [[512, 25], [1200, 25], [2400, 25]]) { // (at 10 dB, 1200 fails in a 25 kHz box, as before)
      const iq = new Float32Array(2 * n), sd = Math.sqrt(10 ** (-snr / 10) / 2) * Math.sqrt(FS / 25e3); // snr in 25 kHz
      let ph = 0;
      for (let k = 0; k < n; k++) {
        ph += (2 * Math.PI * 4500 * (Math.floor((k * baud) / FS) & 1 ? 1 : -1)) / FS;
        iq[2 * k] = 0.5 * Math.cos(ph) + 0.5 * sd * g(); iq[2 * k + 1] = 0.5 * Math.sin(ph) + 0.5 * sd * g();
      }
      const file = path.join(dir, `p${baud}_${snr}_250ksps.cf32`);
      fs.writeFileSync(file, encode(iq, 'cf32_le'));
      const desc = describeFile(file), reader = new SampleReader(workerView(desc));
      try {
        for (const bw of [12.5e3, 25e3, 100e3]) {
          const td = timeDomain(reader, workerView(desc), { t0: 0, t1: 1, f0: -bw / 2, f1: bw / 2, focus: null });
          const e = S.estimateSymbolRate(td.iq);
          assert.ok(e && Math.abs(e.rate / baud - 1) < 0.01, `${baud} baud, ${snr} dB, ${bw / 1e3} kHz box: ${JSON.stringify(e && e.rate)}`);
        }
      } finally { reader.close(); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('no symbol rate for noise, chirps, or a tone anywhere in its box; none at the window\'s own rate', () => {
  const r = rng(11), n = 1 << 16;
  const make = (fn) => { const i = new Float32Array(n), q = new Float32Array(n); for (let k = 0; k < n; k++) { const [a, b] = fn(k); i[k] = a; q[k] = b; } return { i, q, rate: RATE, n }; };
  const g = () => (r() - 0.5) * 0.02;
  // white noise, with and without a box width
  for (const bandwidth of [undefined, 0.8 * RATE]) assert.strictEqual(S.estimateSymbolRate({ ...make(() => [g(), g()]), bandwidth }), null, `noise, box ${bandwidth}`);
  // a chirp across most of the box
  assert.strictEqual(S.estimateSymbolRate({ ...make((k) => { const ph = Math.PI * (-15000 + (30000 * k) / n) * (k / RATE); return [Math.cos(ph) + g(), Math.sin(ph) + g()]; }), bandwidth: 0.8 * RATE }), null, 'chirp');
  // a tone off-centre in its box, at several places and levels: the noise band's edges are not symbols
  for (const f of [-15000, -3000, 0, 7000, 17000]) for (const a of [0.05, 1]) {
    const e = S.estimateSymbolRate({ ...make((k) => [a * Math.cos((2 * Math.PI * f * k) / RATE) + g(), a * Math.sin((2 * Math.PI * f * k) / RATE) + g()]), bandwidth: 0.8 * RATE });
    assert.strictEqual(e, null, `tone at ${f} Hz, amplitude ${a}: ${JSON.stringify(e)}`);
  }
});

test('symbol rate: a signal beside a weaker one is still found; the estimate stays quick on the largest window', () => {
  // QPSK at 2400 Bd with a chirp beside it: the band is not narrowed to either
  const sig = psk(4, 2400, -8000, 1 << 16);
  const chirp = (k) => Math.PI * (6000 + (6000 * k) / sig.i.length) * (k / RATE);
  const i = Float32Array.from(sig.i, (v, k) => v + 0.3 * Math.cos(chirp(k))), q = Float32Array.from(sig.q, (v, k) => v + 0.3 * Math.sin(chirp(k)));
  const e = S.estimateSymbolRate({ i, q, rate: RATE, n: i.length, bandwidth: 0.8 * RATE });
  assert.ok(e && Math.abs(e.rate - 2400) / 2400 < 0.01, JSON.stringify(e));
  // 2^18 samples (the I/Q window's largest): the estimator takes the middle 2^17
  const big = psk(2, 4800, 1000, 1 << 18), t = Date.now();
  const b = S.estimateSymbolRate(big);
  assert.ok(b && Math.abs(b.rate - 4800) / 4800 < 0.01, JSON.stringify(b));
  assert.ok(Date.now() - t < 8000, `took ${Date.now() - t} ms`);
});

// #19: the level noise reaches in one spectrogram cell in a thousand, for mean and peak cells of frames x pooled bins
test('noiseQuantileDb: noise exceeds it in about 0.1 % of cells (Monte Carlo)', () => {
  let seed = 11;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed + 0.5) / 2 ** 32; };
  for (const [k, p, mode] of [[1, 1, 'mean'], [8, 1, 'mean'], [64, 1, 'mean'], [1, 4, 'mean'], [16, 4, 'mean'], [1, 1, 'peak'], [32, 2, 'peak']]) {
    const x = 10 ** (S.noiseQuantileDb(k, p, mode) / 10), N = 60000;
    let over = 0;
    for (let n = 0; n < N; n++) {
      let acc = 0;
      for (let f = 0; f < k; f++) {
        let m = 0;
        for (let j = 0; j < p; j++) m = Math.max(m, -Math.log(rnd()));
        acc = mode === 'peak' ? Math.max(acc, m) : acc + m / k;
      }
      if (acc > x) over++;
    }
    assert.ok(over / N > 0.0003 && over / N < 0.003, `${k} frames, ${p} pooled, ${mode}: ${over / N}`);
  }
  assert.ok(S.noiseQuantileDb(64, 1, 'mean') < S.noiseQuantileDb(1, 1, 'mean') - 5, 'averaging narrows the noise');
  for (const p of [1, 64, 176]) assert.strictEqual(S.noiseQuantileDb(1, p, 'mean'), S.noiseQuantileDb(1, p, 'peak'), 'one frame: its mean is its most');
  assert.ok(S.noiseQuantileDb(64, 1, 'peak') > S.noiseQuantileDb(1, 1, 'peak') + 1.5, 'the most of many reaches higher');
});

// #18: slow FSK at high SNR in a wide box lost its rate: its skirts, standing over the noise far out, made the measured band
// 2-3 times its real width, and the width rule (no rate under 1/50 of the signal's width) dropped the true rate
test('symbol rate: slow FSK in a box far wider than it keeps its rate (#18)', { timeout: 120000 }, () => {
  const formats = require('../src/iq/formats');
  const { SampleReader } = require('../src/iq/reader');
  const { timeDomain } = require('../src/dsp/analysis');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rftb-18-'));
  const FS = 250e3, N = 250000;
  let seed = 5;
  const U = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const G = () => Math.sqrt(-2 * Math.log(U() + 1e-12)) * Math.cos(2 * Math.PI * U());
  try {
    // rectangular, phase-continuous 2-FSK, random bits; SNR over the whole 250 kHz
    for (const [rate, dev, snr, boxHz] of [[512, 4500, 35, 100e3], [512, 4500, 45, 200e3], [600, 4500, 35, 100e3], [300, 4000, 25, 50e3], [300, 4000, 45, 200e3]]) {
      const sps = FS / rate, bits = Array.from({ length: Math.ceil(N / sps) + 1 }, () => (U() < 0.5 ? -1 : 1));
      const buf = new Float32Array(2 * N), sd = 10 ** (-snr / 20) / Math.SQRT2;
      let ph = 0;
      for (let k = 0; k < N; k++) {
        ph += (2 * Math.PI * dev * bits[Math.floor(k / sps)]) / FS;
        buf[2 * k] = 0.3 * (Math.cos(ph) + sd * G()); buf[2 * k + 1] = 0.3 * (Math.sin(ph) + sd * G());
      }
      const base = path.join(dir, `f${rate}-${snr}-${boxHz}`);
      fs.writeFileSync(`${base}.sigmf-data`, Buffer.from(buf.buffer));
      fs.writeFileSync(`${base}.sigmf-meta`, JSON.stringify({ global: { 'core:datatype': 'cf32_le', 'core:sample_rate': FS, 'core:version': '1.0.0' }, captures: [{ 'core:sample_start': 0, 'core:frequency': 0 }], annotations: [] }));
      const desc = formats.describe(`${base}.sigmf-meta`), reader = new SampleReader(formats.workerView(desc));
      try {
        const { iq } = timeDomain(reader, desc, { t0: 0, t1: 1, f0: -boxHz / 2, f1: boxHz / 2 });
        const e = S.estimateSymbolRate(iq);
        assert.ok(e && Math.abs(e.rate / rate - 1) < 0.01, `${rate} baud +-${dev} Hz, SNR ${snr} dB, ${boxHz / 1e3} kHz box: ${e && e.rate}`);
      } finally { reader.close(); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// #17: analog signals that got a rate with no word of doubt. FM whose frequency is one sine (a test tone, CTCSS alone) gave
// twice its frequency, and an SSB two-tone test its beat note. But a 1010 preamble is a sine on the frequency as well, and cut
// by a box to its middle pair of lines, two beating tones: the window cannot tell them apart, so the rate stays, marked
// (tone: the sine's Hz; twoTones: the pair's). FSK at a whole modulation index, two lines too, keeps a constant envelope and
// is no pair.
const SR17 = (() => {
  const formats = require('../src/iq/formats');
  const { SampleReader } = require('../src/iq/reader');
  const { timeDomain } = require('../src/dsp/analysis');
  const P = 2 * Math.PI;
  let seed = 9;
  const U = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const G = () => Math.sqrt(-2 * Math.log(U() + 1e-12)) * Math.cos(P * U());
  // the estimate for x (sample k -> [i, q]) with noise (SNR over the whole band), boxed as the viewer does
  const estimate = (dir, name, FS, N, iqAt, snr, boxHz) => {
    const buf = new Float32Array(2 * N), sd = 10 ** (-snr / 20) / Math.SQRT2;
    for (let k = 0; k < N; k++) { const [a, b] = iqAt(k); buf[2 * k] = 0.3 * (a + sd * G()); buf[2 * k + 1] = 0.3 * (b + sd * G()); }
    const base = path.join(dir, name);
    fs.writeFileSync(`${base}.sigmf-data`, Buffer.from(buf.buffer));
    fs.writeFileSync(`${base}.sigmf-meta`, JSON.stringify({ global: { 'core:datatype': 'cf32_le', 'core:sample_rate': FS, 'core:version': '1.0.0' }, captures: [{ 'core:sample_start': 0, 'core:frequency': 0 }], annotations: [] }));
    const desc = formats.describe(`${base}.sigmf-meta`), reader = new SampleReader(formats.workerView(desc));
    try { return S.estimateSymbolRate(timeDomain(reader, desc, { t0: 0, t1: N / FS, f0: -boxHz / 2, f1: boxHz / 2 }).iq); } finally { reader.close(); }
  };
  // FM of mod(t) at dev Hz
  const fm = (FS, dev, mod) => { let ph = 0; return (k) => { ph += (P * dev * mod(k / FS)) / FS; return [Math.cos(ph), Math.sin(ph)]; }; };
  // 2-FSK at rate, +-dev, bits(n) -> 0 / 1, rectangular or Gaussian-filtered (bt)
  const fsk = (FS, rate, dev, bits, bt = 0) => {
    const sps = FS / rate, sq = (k) => (bits(Math.floor(k / sps)) ? 1 : -1);
    if (!bt) return fm(FS, dev, (t) => sq(Math.round(t * FS)));
    const sig = (Math.sqrt(Math.log(2)) / (P * bt)) * sps, Lh = Math.ceil(4 * sig), h = [];
    for (let j = -Lh; j <= Lh; j++) h.push(Math.exp(-(j * j) / (2 * sig * sig)));
    const hs = h.reduce((a, b) => a + b, 0);
    return fm(FS, dev, (t) => { const k = Math.round(t * FS); let a = 0; for (let j = -Lh; j <= Lh; j++) a += sq(k + j) * h[j + Lh]; return a / hs; });
  };
  const random = () => { const b = []; return (n) => (b[n] ??= U() < 0.5 ? 1 : 0); };
  return { estimate, fm, fsk, random, P };
})();

test('symbol rate: FM test tones, CTCSS alone and a two-tone test give none, or a rate marked as maybe theirs (#17)', { timeout: 120000 }, () => {
  const { estimate, fm, P } = SR17, FS = 250e3, N = 250000;
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rftb-17-'));
  const twoTone = (k) => [0.5 * (Math.cos((P * 700 * k) / FS) + Math.cos((P * 1900 * k) / FS)), 0.5 * (Math.sin((P * 700 * k) / FS) + Math.sin((P * 1900 * k) / FS))];
  try {
    for (const [name, at, snr, box, mark] of [
      ['fm-1k-dev3k', fm(FS, 3000, (t) => Math.sin(P * 1000 * t)), 30, 12.5e3, 'tone'],
      ['fm-1k-dev1200', fm(FS, 1200, (t) => Math.sin(P * 1000 * t)), 30, 6e3, 'tone'],
      ['ctcss-100-dev600', fm(FS, 600, (t) => Math.sin(P * 100 * t)), 30, 3e3, 'tone'],
      ['ctcss-250-dev600', fm(FS, 600, (t) => Math.sin(P * 250.3 * t)), 10, 12.5e3, 'tone'],
      ['two-tone', twoTone, 12, 6e3, 'twoTones'],
      ['two-tone-wide', twoTone, 30, 20e3, 'twoTones'],
    ]) {
      const e = estimate(dir, name, FS, N, at, snr, box);
      assert.ok(e === null || e[mark], `${name}: ${JSON.stringify(e)}`);
    }
    // the marks name the tone (or pair) itself
    const e = estimate(dir, 'fm-1k', FS, N, fm(FS, 3000, (t) => Math.sin(P * 1000 * t)), 30, 12.5e3);
    if (e) assert.ok(Math.abs(e.tone - 1000) < 10, JSON.stringify(e));
    const t = estimate(dir, 'tt', FS, N, twoTone, 30, 20e3);
    if (t) assert.ok(Math.abs(t.twoTones[0] - 700) < 20 && Math.abs(t.twoTones[1] - 1900) < 20, JSON.stringify(t));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('symbol rate: FSK preambles at any index and FSK at a whole index keep their rates (#17)', { timeout: 120000 }, () => {
  const { estimate, fsk, random } = SR17;
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rftb-17b-'));
  const alt = (n) => n & 1;
  try {
    for (const [name, FS, dur, rate, dev, bits, bt, box] of [
      ['gfsk-alt-h5', 250e3, 1, 1200, 3000, alt, 0.5, 10e3], // the alternation: an FM tone at 600 Hz, index 5
      ['pocsag-alt', 250e3, 1, 512, 4500, alt, 0.5, 19e3], // index 17.6
      ['gfsk-alt-h1', 250e3, 1, 9600, 4800, alt, 0.5, 30e3], // mostly two lines at +-4800
      ['rect-alt-cut', 250e3, 0.05, 4800, 4800, alt, 0, 8640], // cut to its middle pair: two tones beating at 4800
      ['cpfsk-h1', 50e3, 1, 1200, 600, random(), 0, 1920], // random data at a whole index: two lines, constant envelope
      ['cpfsk-h2-cut', 50e3, 1, 300, 300, random(), 0, 720],
    ]) {
      const e = estimate(dir, name, FS, Math.round(FS * dur), fsk(FS, rate, dev, bits, bt), 30, box);
      assert.ok(e && Math.abs(e.rate / rate - 1) < 0.01, `${name}: ${JSON.stringify(e)}`);
      if (name.startsWith('cpfsk')) assert.ok(!e.tone && !e.twoTones, `${name} marked: ${JSON.stringify(e)}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// #17: a receiver's DC spike on a GFSK signal halved its rate (x + d swings in |x|^2 with x's phase) or hid it; and an FM tone
// in a short window, or the broadcast FM pilot alone (a sine swinging less than its frequency), got a rate with no mark
test('symbol rate: GFSK under a DC spike keeps its rate; short-window FM tones and a lone FM pilot are marked (#17)', { timeout: 120000 }, () => {
  const { estimate, fm, fsk, random, P } = SR17;
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rftb-17c-'));
  try {
    const FS = 250e3, N = 250000;
    // (an offset as strong as the signal or a few times stronger halves the rate found; a stronger one hides it, and a second
    // look without it is not taken from nothing: FM voice under an offset then finds lines)
    for (const g of [1, 3]) {
      const s = fsk(FS, 9600, 2400, random(), 0.5);
      const e = estimate(dir, `dc${g}`, FS, N, (k) => { const [a, b] = s(k); return [a + g, b]; }, 30, 20e3);
      assert.ok(e && Math.abs(e.rate / 9600 - 1) < 0.01, `GFSK 9600 under DC x${g}: ${JSON.stringify(e)}`);
    }
    // OOK keeps its own rate (its mean is its carrier, not an offset)
    const ook = random(), sps = FS / 4800;
    const o = estimate(dir, 'ook', FS, N, (k) => (ook(Math.floor(k / sps)) ? [1, 0] : [0, 0]), 30, 20e3);
    assert.ok(o && Math.abs(o.rate / 4800 - 1) < 0.01 && !o.dcRemoved, `OOK: ${JSON.stringify(o)}`);
    // a 1 kHz FM tone in 16 ms
    const t = estimate(dir, 'short', FS, 4000, fm(FS, 3000, (x) => Math.sin(P * 1000 * x)), 30, 12.5e3);
    assert.ok(t === null || Math.abs(t.tone - 1000) < 30, `short FM tone: ${JSON.stringify(t)}`);
    // the stereo pilot alone, 10 % of 75 kHz deviation
    const p = estimate(dir, 'pilot', FS, N, fm(FS, 7500, (x) => Math.sin(P * 19e3 * x)), 30, 60e3);
    assert.ok(p === null || Math.abs(p.tone - 19e3) < 50, `FM pilot: ${JSON.stringify(p)}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// #17: broadcast FM's 19 kHz stereo pilot gave itself (or twice itself) as the rate: its tone in the frequency sits at the
// rate, as BPSK's own does. No symbol rate in use is within 0.15 % of 19 / 38 kHz: with the pilot seen it is no rate; on
// a box of FM's sidebands alone (no carrier: no pilot tone to see) the rate is marked as maybe the pilot's
test('symbol rate: broadcast FM\'s stereo pilot gives no rate, or one marked as the pilot (#17)', { timeout: 120000 }, () => {
  const { estimate, fm, P } = SR17;
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rftb-17d-'));
  try {
    const FS = 500e3, N = 500000;
    // a quiet moment: the pilot at 10 % of 75 kHz deviation, with low audio
    const wfm = () => fm(FS, 75e3, (t) => 0.1 * Math.sin(P * 19e3 * t) + 0.04 * Math.sin(P * 450 * t) * (0.5 + 0.5 * Math.sin(P * 3 * t)) + 0.03 * Math.sin(P * 1300 * t + 2 * Math.sin(P * 2 * t)));
    for (const [name, box] of [['wfm-200k', 200e3], ['wfm-120k', 120e3], ['wfm-60k', 60e3]]) {
      const e = estimate(dir, name, FS, N, wfm(), 30, box);
      assert.ok(e === null || e.pilot || e.tone, `${name}: ${JSON.stringify(e)}`);
      if (e) assert.ok(!(Math.abs(e.rate / 19e3 - 1) < 0.0015 || Math.abs(e.rate / 38e3 - 1) < 0.0015) || e.pilot, `${name}: ${JSON.stringify(e)}`);
    }
    // PSK with a carrier offset puts tones at its rate's multiples: 1000 Bd's 19th sits at 19 kHz, and is no pilot
    for (const [M, off, box] of [[2, 70, 20e3], [2, 70, 50e3], [2, 400, 20e3], [2, 400, 25e3], [2, 400, 50e3], [4, 400, 25e3], [4, 400, 50e3]]) {
      const sps = FS / 1000, sym = SR17.random(), sym2 = SR17.random();
      const at = (k) => { const j = Math.floor(k / sps), ph = (P * off * k) / FS + (P * (M === 4 ? 2 * sym(j) + sym2(j) : sym(j))) / M + P / 8; return [Math.cos(ph), Math.sin(ph)]; };
      const e = estimate(dir, `psk${M}-${box}`, FS, 250000, at, 30, box);
      assert.ok(e && Math.abs(e.rate / 1000 - 1) < 0.005, `${M}PSK 1000 Bd, offset ${off} Hz, box ${box}: ${JSON.stringify(e)}`);
    }
    // a 19.2 kBd signal (1 % away) is not taken for it
    const g = estimate(dir, 'gfsk19k2', FS, 200000, SR17.fsk(FS, 19200, 9600, SR17.random(), 0.5), 30, 60e3);
    assert.ok(g && Math.abs(g.rate / 19200 - 1) < 0.005 && !g.pilot, `GFSK 19.2 kBd: ${JSON.stringify(g)}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// #24: FSK at a whole index (h = 2, 3) in a box a little wider than the signal gave 3 or 4 times its rate from |x|^2 (its tones'
// lines, turned into |x|^2 ripple by the box filter), its |Δf| line short of standing on its own. Each FSK case below was
// wrong on most seeds before; it holds on every seed tried.
test('symbol rate through the box extraction: whole-index FSK in a box a little wider than it keeps its rate (#24)', () => {
  const os = require('os');
  const synth = require('../src/synth');
  const { describe: describeFile, workerView } = require('../src/iq/formats');
  const { SampleReader } = require('../src/iq/reader');
  const { timeDomain } = require('../src/dsp/analysis');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rftb-24-'));
  const box = (meta, t0, t1, f0, f1) => {
    const desc = describeFile(meta), reader = new SampleReader(workerView(desc));
    try { return S.estimateSymbolRate(timeDomain(reader, workerView(desc), { t0, t1, f0, f1, focus: null }).iq); } finally { reader.close(); }
  };
  try {
    for (const [rate, h, snr, margin] of [[9600, 3, 14, 1.1], [10e3, 2, 15, 1.25], [25e3, 2, 13, 1.25]]) {
      for (const seed of [1, 4, 6]) {
        const recipe = { sample_rate: 1e6, duration: 0.3, seed, noise_dbfs: -50, signals: [{ type: 'fsk', order: 2, symbol_rate: rate, deviation: (h * rate) / 2, frequency: 0, start: 0.02, duration: 0.26, snr_db: snr }] };
        const base = path.join(dir, `f${rate}-${seed}`);
        synth.writeRecording(recipe, base);
        const [lo, hi] = synth.occupied(synth.normalise(recipe).signals[0], synth.normalise(recipe));
        const w = ((hi - lo) * margin) / 2, fc = (lo + hi) / 2;
        const e = box(`${base}.sigmf-meta`, 0.02, 0.27, fc - w, fc + w);
        assert.ok(e && Math.abs(e.rate / rate - 1) < 0.01, `2FSK ${rate} Bd h=${h} ${snr} dB, box ${margin}x, seed ${seed}: ${JSON.stringify(e)}`);
      }
    }
    // and PSK cut off-centre by a box whose window is 2 to 2.5 times as wide keeps its rate: |Δf| at the window's own rate
    // alone folds its lines (QPSK 2400 Bd half a symbol rate off the box centre, 3.8 kHz box at 7812.5 S/s, lost it)
    for (const seed of [1, 2]) {
      const recipe = { sample_rate: 250e3, duration: 0.5, seed, noise_dbfs: -50, signals: [{ type: 'psk', order: 4, symbol_rate: 2400, rolloff: 0.35, frequency: 1200, start: 0, duration: 0.5, snr_db: 25 }] };
      const base = path.join(dir, `q${seed}`);
      synth.writeRecording(recipe, base);
      const e = box(`${base}.sigmf-meta`, 0.02, 0.48, -1900, 1900);
      assert.ok(e && Math.abs(e.rate / 2400 - 1) < 0.01, `QPSK 2400 Bd off-centre, 3.8 kHz box, seed ${seed}: ${JSON.stringify(e)}`);
    }
    // the issue's own case: the README example's 10 kBd 2FSK (+-10 kHz) in a 50 kHz box gave 40 kBd from |x|^2
    const base = path.join(dir, 'example');
    synth.writeRecording(synth.EXAMPLE, base);
    for (const half of [20e3, 22e3, 25e3]) {
      const e = box(`${base}.sigmf-meta`, 0.52, 0.68, -100e3 - half, -100e3 + half);
      assert.ok(e && Math.abs(e.rate / 10e3 - 1) < 0.01, `example 2FSK, ${2 * half / 1e3} kHz box: ${JSON.stringify(e)}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
