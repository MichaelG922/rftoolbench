'use strict';
// Measurements and signal views of a time x frequency box (the waterfall selection), computed from the samples themselves:
//   measureBox: channel power, peak, noise floor, C/N and 99% occupied bandwidth;
//   timeDomain: the box's band power against time over the whole box, and its baseband I/Q (for the I/Q-vs-time plot and the
//               constellation) over up to IQ_MAX_INPUT samples of it.
// Powers are dBFS: a full-scale complex tone carries 0 dB. Per-bin levels use the display's normalisation (peak of a full-scale tone
// = 0 dB); band powers integrate bins with the window's equivalent noise bandwidth taken out, so a noise level does not depend on the
// FFT size.

const { fft, windowFor } = require('./fft');

const MEASURE_MAX_FRAMES = 256;
const TRACE_POINTS = 2000;
const IQ_MAX_INPUT = 2 ** 21; // samples of the recording turned into baseband I/Q at once (one FFT of up to this size)
const IQ_MAX_OUTPUT = 2 ** 18;

const nextPow2 = (x) => 2 ** Math.ceil(Math.log2(Math.max(1, x)));
const prevPow2 = (x) => 2 ** Math.floor(Math.log2(Math.max(1, x)));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const db = (p) => 10 * Math.log10(p + 1e-30);

function windowStats(name, n) {
  const { w, sum } = windowFor(name, n);
  let sq = 0;
  for (let i = 0; i < n; i++) sq += w[i] * w[i];
  return { w, sum, sq };
}

/** Power spectrum of n samples from `start`, unshifted, |X|^2 (no normalisation), added into acc. */
function accumulate(reader, start, n, w, re, im, acc) {
  const iq = reader.read(start, n);
  for (let i = 0; i < n; i++) { re[i] = iq[2 * i] * w[i]; im[i] = iq[2 * i + 1] * w[i]; }
  fft(re, im);
  for (let k = 0; k < n; k++) acc[k] += re[k] * re[k] + im[k] * im[k];
}

/** Box {t0, t1, f0, f1} (seconds; Hz relative to the centre), window -> measurements. */
function measureBox(reader, desc, req) {
  const fs = desc.sampleRate;
  const t0 = clamp(req.t0, 0, desc.sampleCount / fs), t1 = clamp(req.t1, t0, desc.sampleCount / fs);
  const f0 = clamp(req.f0, -fs / 2, fs / 2), f1 = clamp(req.f1, f0, fs / 2);
  const bw = Math.max(f1 - f0, fs / 2 ** 20);
  const span = Math.max(1, Math.round((t1 - t0) * fs));
  // >= ~256 bins across the box, but no longer than the box itself
  const n = clamp(Math.min(nextPow2((256 * fs) / bw), prevPow2(span)), 64, 262144);
  const k = clamp(Math.floor(span / n), 1, MEASURE_MAX_FRAMES);
  const ws = windowStats(req.window || 'hann', n);
  const re = new Float64Array(n), im = new Float64Array(n), acc = new Float64Array(n);
  const s0 = Math.round(t0 * fs);
  for (let j = 0; j < k; j++) { // k frames spread evenly over the box (one in its middle when only one fits)
    const offset = k === 1 ? (span - n) / 2 : (j * (span - n)) / (k - 1);
    accumulate(reader, Math.round(s0 + offset), n, ws.w, re, im, acc);
  }
  const binHz = fs / n, half = n / 2;
  const toBand = 1 / (k * n * ws.sq); // |X|^2 -> power (dBFS) carried by the bin
  const toPeak = 1 / (k * ws.sum * ws.sum); // |X|^2 -> display level of the bin
  const binOf = (f) => clamp(Math.round(f / binHz) + half, 0, n - 1); // shifted index
  const lo = binOf(f0), hi = Math.max(lo, binOf(f1));
  let total = 0, peak = -1, peakBin = lo;
  const band = [];
  for (let b = lo; b <= hi; b++) {
    const v = acc[(b + half) & (n - 1)];
    band.push(v);
    total += v;
    if (v > peak) { peak = v; peakBin = b; }
  }
  // noise floor: the median bin of the whole span (mostly noise unless the band is full), scaled to a mean -- a noise bin summed
  // over k frames is Gamma(k)-distributed, median ~ (k - 1/3 + 8/(405k)) / k of its mean (ln 2 for a single frame: -1.6 dB)
  const sorted = Float64Array.from(acc).sort();
  const noiseBin = (sorted[sorted.length >> 1] * k) / (k - 1 / 3 + 8 / (405 * k));
  // 99% occupied bandwidth: where the cumulative power in the box crosses 0.5% and 99.5%
  let cum = 0, obwLo = null, obwHi = null;
  for (let i = 0; i < band.length; i++) {
    cum += band[i];
    if (obwLo === null && cum >= 0.005 * total) obwLo = i;
    if (obwHi === null && cum >= 0.995 * total) obwHi = i;
  }
  const noiseDensity = (noiseBin * toBand) / binHz; // power per Hz
  const channelPower = total * toBand;
  return {
    fftSize: n, frames: k, binHz,
    channelPowerDb: db(channelPower),
    peakDb: db(peak * toPeak), peakFreq: (peakBin - half) * binHz,
    noiseFloorDb: db(noiseBin * toPeak), // per bin, as the display shows it
    noiseDensityDbHz: db(noiseDensity),
    cnDb: db(channelPower) - db(noiseDensity * (hi - lo + 1) * binHz), // carrier (box power) over the noise the box would hold alone
    peakSnrDb: db(peak * toPeak) - db(noiseBin * toPeak),
    obwHz: obwLo === null ? 0 : (obwHi - obwLo + 1) * binHz,
    obwLo: obwLo === null ? null : (lo + obwLo - half - 0.5) * binHz,
    obwHi: obwHi === null ? null : (lo + obwHi - half + 0.5) * binHz,
  };
}

/** Box {t0, t1, f0, f1, focus (s, or null: the strongest stretch of the box): where in a long box the I/Q window sits}
 *  -> {power: {t0, dt, db: Float32Array}, iq: {t0, rate,
 *  i, q: Float32Array, n}}. I/Q: the box's bins cut out of one FFT of the window, moved to 0 Hz and inverse-transformed with a short
 *  IFFT -- an ideal (brick-wall) band filter and decimator in one, good for looking at, not for processing. */
function timeDomain(reader, desc, req) {
  const fs = desc.sampleRate, dur = desc.sampleCount / fs;
  const t0 = clamp(req.t0, 0, dur), t1 = clamp(req.t1, t0, dur);
  const f0 = clamp(req.f0, -fs / 2, fs / 2), f1 = clamp(req.f1, f0, fs / 2);
  const bw = Math.max(f1 - f0, fs / 2 ** 20), fc = (f0 + f1) / 2;
  const span = Math.max(1, Math.round((t1 - t0) * fs)), s0 = Math.round(t0 * fs);

  // band power trace: frames ~4 bins per box width, up to TRACE_POINTS of them over the box
  const nf = clamp(Math.min(nextPow2((4 * fs) / bw), prevPow2(span)), 16, 65536);
  const points = clamp(Math.floor(span / Math.max(1, nf / 4)), 1, req.points || TRACE_POINTS);
  const hop = span / points;
  const ws = windowStats(req.window || 'hann', nf);
  const re = new Float64Array(nf), im = new Float64Array(nf), acc = new Float64Array(nf);
  const half = nf / 2, binHz = fs / nf;
  const lo = clamp(Math.round(f0 / binHz) + half, 0, nf - 1), hi = clamp(Math.round(f1 / binHz) + half, lo, nf - 1);
  const trace = new Float32Array(points);
  for (let j = 0; j < points; j++) {
    acc.fill(0);
    accumulate(reader, Math.round(s0 + (j + 0.5) * hop - nf / 2), nf, ws.w, re, im, acc);
    let p = 0;
    for (let b = lo; b <= hi; b++) p += acc[(b + half) & (nf - 1)];
    trace[j] = db(p / (nf * ws.sq));
  }

  // baseband I/Q of up to IQ_MAX_INPUT samples around `focus`
  const maxIn = Math.min(IQ_MAX_INPUT, prevPow2((IQ_MAX_OUTPUT * 0.8 * fs) / bw));
  const n = Math.min(span, maxIn);
  let centre = req.focus === null || req.focus === undefined ? null : Math.round(req.focus * fs);
  if (centre === null) { // the window of the trace holding the most energy
    const width = Math.max(1, Math.round(n / hop)), lin = Array.from(trace, (v) => 10 ** (v / 10));
    let sum = 0, best = -1, bestAt = 0;
    for (let j = 0; j < points; j++) {
      sum += lin[j] - (j >= width ? lin[j - width] : 0);
      if (j >= Math.min(width, points) - 1 && sum > best) { best = sum; bestAt = j - Math.min(width, points) + 1; }
    }
    centre = Math.round(s0 + (bestAt + Math.min(width, points) / 2) * hop);
  }
  const focus = clamp(centre, s0 + n / 2, s0 + span - n / 2);
  const a = Math.round(focus - n / 2);
  const L = nextPow2(n);
  const xr = new Float64Array(L), xi = new Float64Array(L);
  const iq = reader.read(a, n);
  for (let i = 0; i < n; i++) { xr[i] = iq[2 * i]; xi[i] = iq[2 * i + 1]; }
  fft(xr, xi);
  const bins = Math.ceil((bw / fs) * L);
  const M = Math.min(IQ_MAX_OUTPUT, Math.max(64, nextPow2(Math.ceil(bins * 1.25))));
  const kc = Math.round((fc / fs) * L);
  const yr = new Float64Array(M), yi = new Float64Array(M);
  const halfBins = Math.floor(bins / 2);
  for (let j = -halfBins; j <= halfBins; j++) {
    const src = ((kc + j) % L + L) % L, dst = (j + M) % M;
    yr[dst] = xr[src]; yi[dst] = -xi[src]; // conjugate: forward FFT of conj(Y) is conj(IFFT) x M
  }
  fft(yr, yi);
  const outN = Math.max(1, Math.round((n * M) / L));
  const I = new Float32Array(outN), Q = new Float32Array(outN);
  for (let m = 0; m < outN; m++) { I[m] = yr[m] / L; Q[m] = -yi[m] / L; }
  return {
    power: { t0: (s0 + hop / 2) / fs, dt: hop / fs, db: trace },
    iq: { t0: a / fs, rate: (fs * M) / L, i: I, q: Q, n: outN, inputSamples: n, fullBox: n >= span, bandwidth: Math.min(req.f1, fs / 2) - Math.max(req.f0, -fs / 2) },
  };
}

module.exports = { measureBox, timeDomain };
