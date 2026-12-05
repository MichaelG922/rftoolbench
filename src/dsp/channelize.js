'use strict';
// Signal extraction DSP, pure JS: a complex mixer folded into a windowed-sinc FIR decimator, then (optionally) a polyphase
// rational resampler to an exact output rate. Both are zero-phase (the filter delay is removed) and work on blocks of outputs,
// reading just the input each block needs, so a recording of any length streams through in bounded memory.
//
//  decimate:  y[k] = sum_i h[i] x[k q + L - i],  h = 20q+1 taps, Hamming-windowed sinc, cutoff fs / (2q), unity DC gain
//  resample:  up / down with a Kaiser (beta 5) windowed sinc, 20 max(up, down) + 1 taps, cutoff at the lower Nyquist
// with x the input mixed down by the box's offset from the recording centre and zero outside the selected window.

/** Windowed-sinc low-pass, `numtaps` taps, cutoff as a fraction of Nyquist, normalised to unity gain at DC. */
function lowpass(numtaps, cutoff, window) {
  const h = new Float64Array(numtaps), m = (numtaps - 1) / 2;
  let sum = 0;
  for (let n = 0; n < numtaps; n++) {
    const x = cutoff * (n - m);
    const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    h[n] = cutoff * sinc * window(n, numtaps);
    sum += h[n];
  }
  for (let n = 0; n < numtaps; n++) h[n] /= sum;
  return h;
}

const hamming = (n, N) => (N === 1 ? 1 : 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (N - 1)));

function besselI0(x) {
  let sum = 1, term = 1;
  for (let k = 1; k < 200; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
    if (term < sum * 1e-17) break;
  }
  return sum;
}

const kaiser = (beta) => (n, N) => (N === 1 ? 1 : besselI0(beta * Math.sqrt(Math.max(0, 1 - ((2 * n) / (N - 1) - 1) ** 2))) / besselI0(beta));

/** The decimation factor for a box: the largest integer q with fs / q >= target (at least 1). */
function decimationFactor(sampleRate, targetRate) {
  return Math.max(1, Math.floor(sampleRate / targetRate));
}

/** The decimator's taps and half length for factor q (q = 1: no filter). */
function decimatingFilter(q) {
  if (q === 1) return { h: Float64Array.of(1), half: 0 };
  const half = 10 * q;
  return { h: lowpass(2 * half + 1, 1 / q, hamming), half };
}

/** The resampler's taps (gain `up`) and half length. */
function resamplingFilter(up, down) {
  const max = Math.max(up, down), half = 10 * max;
  const h = lowpass(2 * half + 1, 1 / max, kaiser(5));
  for (let i = 0; i < h.length; i++) h[i] *= up;
  return { h, half };
}

/** Best rational approximation p / q of x with q <= maxDen (continued fractions with the semiconvergent check, as Python's
 *  Fraction.limit_denominator). -> [p, q]. */
function limitDenominator(x, maxDen) {
  let p0 = 0, q0 = 1, p1 = 1, q1 = 0, r = x;
  for (let i = 0; i < 64; i++) {
    const a = Math.floor(r);
    const q2 = q0 + a * q1;
    if (q2 > maxDen) break;
    [p0, q0, p1, q1] = [p1, q1, p0 + a * p1, q2];
    const frac = r - a;
    if (frac < 1e-12 || Math.abs(p1 / q1 - x) < 1e-15 * Math.abs(x)) break;
    r = 1 / frac;
  }
  const k = Math.floor((maxDen - q0) / q1);
  const b1 = [p0 + k * p1, q0 + k * q1], b2 = [p1, q1];
  return Math.abs(b2[0] / b2[1] - x) <= Math.abs(b1[0] / b1[1] - x) ? b2 : b1;
}

/** up / down taking `rate` to `outRate`: the ratio limited to denominators of 4096. */
function resampleRatio(rate, outRate) {
  const [up, down] = limitDenominator(outRate / rate, 4096);
  const g = gcd(up, down);
  return { up: up / g, down: down / g };
}

function gcd(a, b) { while (b) [a, b] = [b, a % b]; return a; }

/** Mixes and decimates outputs [k0, k1) of the window [0, count).
 *  read(start, n) -> interleaved Float32Array of window samples [start, start + n) (zeros outside the window is up to this function).
 *  freqOffset: Hz to shift down; sampleRate: input rate. -> interleaved Float32Array of k1 - k0 outputs. */
function decimateBlock(read, count, k0, k1, q, filter, freqOffset, sampleRate) {
  const { h, half } = filter, taps = h.length;
  const a = k0 * q - half, b = (k1 - 1) * q + half + 1; // input [a, b)
  const n = b - a;
  const raw = read(a, n);
  const re = new Float64Array(n), im = new Float64Array(n);
  // mix: exp(-2 pi i f t), t from the window start; the oscillator is re-anchored at every multiple of 1024 window samples, so
  // a sample's value does not depend on where its block (or its worker's share) began
  const w = (-2 * Math.PI * freqOffset) / sampleRate;
  const cw = Math.cos(w), sw = Math.sin(w);
  const anchor = (idx) => { const ph = (w * idx) % (2 * Math.PI); c = Math.cos(ph); s = Math.sin(ph); };
  let c = 0, s = 0;
  const first = Math.floor(a / 1024) * 1024;
  anchor(first);
  for (let idx = first; idx < a; idx++) { const nc = c * cw - s * sw; s = c * sw + s * cw; c = nc; }
  for (let j = 0; j < n; j++) {
    const idx = a + j;
    if ((idx & 1023) === 0) anchor(idx);
    if (idx >= 0 && idx < count) {
      const xr = raw[2 * j], xi = raw[2 * j + 1];
      re[j] = xr * c - xi * s;
      im[j] = xr * s + xi * c;
    }
    const nc = c * cw - s * sw; s = c * sw + s * cw; c = nc;
  }
  const out = new Float32Array(2 * (k1 - k0));
  // y[k] = sum_i h[i] x[kq + half - i] = sum_j h[taps-1-j] x[kq - half + j]; h is symmetric, so h[taps-1-j] = h[j]
  for (let k = k0; k < k1; k++) {
    const base = k * q - half - a;
    let yr = 0, yi = 0;
    for (let j = 0; j < taps; j++) { const hj = h[j]; yr += hj * re[base + j]; yi += hj * im[base + j]; }
    out[2 * (k - k0)] = yr; out[2 * (k - k0) + 1] = yi;
  }
  return out;
}

/** Resamples outputs [m0, m1) of an input stream of nIn samples by up / down (zero-phase).
 *  read(start, n) -> interleaved Float32Array, zeros outside [0, nIn). -> interleaved Float32Array of m1 - m0 outputs. */
function resampleBlock(read, nIn, m0, m1, up, down, filter) {
  const { h, half } = filter, taps = h.length;
  const ja = Math.ceil((m0 * down - half) / up), jb = Math.floor(((m1 - 1) * down + half) / up) + 1; // input [ja, jb)
  const x = read(ja, jb - ja);
  for (let j = ja; j < jb; j++) if (j < 0 || j >= nIn) { x[2 * (j - ja)] = 0; x[2 * (j - ja) + 1] = 0; }
  const out = new Float32Array(2 * (m1 - m0));
  for (let m = m0; m < m1; m++) {
    const p = m * down + half; // upsampled-domain index the filter is centred on
    let j = Math.floor(p / up), phase = p - j * up, yr = 0, yi = 0;
    for (; phase < taps; phase += up, j--) {
      const o = 2 * (j - ja);
      yr += h[phase] * x[o]; yi += h[phase] * x[o + 1];
    }
    out[2 * (m - m0)] = yr; out[2 * (m - m0) + 1] = yi;
  }
  return out;
}

module.exports = {
  lowpass, hamming, kaiser, decimationFactor, decimatingFilter, resamplingFilter, limitDenominator, resampleRatio, decimateBlock, resampleBlock,
};
