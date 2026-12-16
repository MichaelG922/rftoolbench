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

const oscTables = new Map();
/** exp(i w k) for k < 1024, interleaved (cached: one per box offset). */
function oscTable(w) {
  let t = oscTables.get(w);
  if (!t) {
    t = new Float64Array(2048);
    for (let k = 0; k < 1024; k++) { t[2 * k] = Math.cos(w * k); t[2 * k + 1] = Math.sin(w * k); }
    oscTables.set(w, t);
    if (oscTables.size > 32) oscTables.delete(oscTables.keys().next().value);
  }
  return t;
}

/** Mixes and decimates outputs [k0, k1) of the window [0, count).
 *  read(start, n) -> interleaved Float32Array of window samples [start, start + n) (zeros outside the window is up to this function).
 *  freqOffset: Hz to shift down; sampleRate: input rate. -> interleaved Float32Array of k1 - k0 outputs. */
function decimateBlock(read, count, k0, k1, q, filter, freqOffset, sampleRate) {
  const { h, half } = filter, taps = h.length;
  const a = k0 * q - half, b = (k1 - 1) * q + half + 1; // input [a, b)
  const n = b - a;
  const raw = read(a, n);
  const re = new Float64Array(n), im = new Float64Array(n);
  // mix: exp(-2 pi i f t), t from the window start, as an exact anchor at every multiple of 1024 window samples times a table of
  // exp(i w k), k < 1024, so a sample's value does not depend on where its block (or its worker's share) began. (A running
  // recurrence is a serial chain per sample, and was the slowest part of a block.)
  const w = (-2 * Math.PI * freqOffset) / sampleRate, t = oscTable(w);
  const lo = Math.max(0, Math.min(n, -a)), hi = Math.max(lo, Math.min(n, count - a));
  for (let j = lo; j < hi;) {
    const idx = a + j, k0i = idx % 1024, ph = (w * (idx - k0i)) % (2 * Math.PI), ca = Math.cos(ph), sa = Math.sin(ph);
    for (let k = k0i, end = Math.min(hi, j + 1024 - k0i); j < end; j++, k++) {
      const tc = t[2 * k], ts = t[2 * k + 1], c = ca * tc - sa * ts, s = ca * ts + sa * tc;
      const xr = raw[2 * j], xi = raw[2 * j + 1];
      re[j] = xr * c - xi * s;
      im[j] = xr * s + xi * c;
    }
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

// Multi-stage decimation. One FIR stage costs ~20 complex multiply-adds per input sample whatever q is (20q + 1 taps every q
// inputs); at tens of Msps that is too slow for real time. A cascade only needs its early stages to keep out what would alias
// onto the final band, so they can have a wide transition band and few taps (~6 multiply-adds per input for the first, the
// rest run at a fraction of the rate); the last stage is the single-stage filter, so the final response is unchanged.

const STAGE_MAX = 32; // largest factor of one stage
const STAGE_ATTEN = 90; // dB, early stages' stopband
const CASCADE_MIN = 16; // below this q, one stage is cheap enough

/** The largest q' <= q, within 10 % of it, with every prime factor at most 13, so it splits into stages; q itself if none. */
function smoothFactor(q) {
  if (q < CASCADE_MIN) return q;
  for (let c = q; c >= Math.ceil(q * 0.9); c--) {
    let r = c;
    for (const p of [2, 3, 5, 7, 11, 13]) while (r % p === 0) r /= p;
    if (r === 1) return c;
  }
  return q;
}

function primeFactors(n) {
  const f = [];
  for (let p = 2; p * p <= n; p++) while (n % p === 0) { f.push(p); n /= p; }
  if (n > 1) f.push(n);
  return f;
}

/** Decimation by q as stages [{q, filter}], applied first to last. The last stage is decimatingFilter (cutoff at the final
 *  Nyquist); each earlier one is a Kaiser low-pass that passes 0.6 of the final rate and stops what would fold onto it. */
function decimationStages(q) {
  if (q < CASCADE_MIN) return [{ q, filter: decimatingFilter(q) }];
  // the last stage takes the smallest primes until it decimates by at least 8 (a shorter windowed sinc falls off more slowly,
  // and this stage sets the response near the final Nyquist); the rest are grouped first fit, largest primes first, <= STAGE_MAX
  const primes = primeFactors(q).sort((a, b) => a - b);
  let last = 1;
  while (primes.length > 1 && last < 8) last *= primes.shift();
  const groups = [];
  for (const p of primes.reverse()) {
    const i = groups.findIndex((x) => x * p <= STAGE_MAX);
    if (i >= 0) groups[i] *= p; else groups.push(p);
  }
  if (last === 1 || !groups.length || groups.some((g) => g > STAGE_MAX)) return [{ q, filter: decimatingFilter(q) }]; // a prime: no split
  groups.sort((a, b) => b - a); // largest first: every later stage runs at a lower rate
  groups.push(last);
  const stages = [];
  let before = 1; // decimation before this stage
  for (let i = 0; i < groups.length; i++) {
    const f = groups[i];
    if (i === groups.length - 1) { stages.push({ q: f, filter: decimatingFilter(f) }); break; }
    // as fractions of this stage's input rate: keep [0, P], stop from 1/f - P
    const P = (0.6 * before) / q, width = 1 / f - 2 * P;
    let filter;
    if (width < 0.2 / f) filter = decimatingFilter(f);
    else {
      let n = Math.ceil((STAGE_ATTEN - 8) / (2.285 * 2 * Math.PI * width)) + 1;
      if (n % 2 === 0) n++;
      filter = { h: lowpass(n, 1 / f, kaiser(0.1102 * (STAGE_ATTEN - 8.7))), half: (n - 1) / 2 };
    }
    stages.push({ q: f, filter });
    before *= f;
  }
  return stages;
}

const CASCADE_PIECE = 65536; // first-stage input samples per pass, so a long block does not hold all its input at once

/** As decimateBlock, through the stages of decimationStages: outputs [k0, k1) of the last stage. Every stage's sample is a pure
 *  function of its index, so blocks join without a seam. */
function cascadeBlock(read, count, k0, k1, stages, freqOffset, sampleRate) {
  const out = (i, a, b) => {
    const { q, filter } = stages[i];
    if (i === 0) {
      const y = new Float32Array(2 * (b - a)), piece = Math.max(1, Math.floor(CASCADE_PIECE / q));
      for (let k = a; k < b; k += piece) {
        const e = Math.min(b, k + piece);
        y.set(decimateBlock(read, count, k, e, q, filter, freqOffset, sampleRate), 2 * (k - a));
      }
      return y;
    }
    const { h, half } = filter, taps = h.length;
    const ia = a * q - half, x = out(i - 1, ia, (b - 1) * q + half + 1);
    const y = new Float32Array(2 * (b - a));
    for (let k = a; k < b; k++) {
      const base = 2 * (k * q - half - ia);
      let yr = 0, yi = 0;
      for (let j = 0; j < taps; j++) { const hj = h[j]; yr += hj * x[base + 2 * j]; yi += hj * x[base + 2 * j + 1]; }
      y[2 * (k - a)] = yr; y[2 * (k - a) + 1] = yi;
    }
    return y;
  };
  return out(stages.length - 1, k0, k1);
}

module.exports = {
  lowpass, hamming, kaiser, decimationFactor, decimatingFilter, resamplingFilter, limitDenominator, resampleRatio, decimateBlock, resampleBlock,
  smoothFactor, decimationStages, cascadeBlock,
};
