'use strict';
// Filter responses: FIR taps parsed from source text (Python / NumPy, C / C++, MATLAB, plain lists) or read from a file, and
// their frequency response (magnitude, phase, group delay) with the passband's -3 dB edges and the stopband measured.

const { fft } = require('./fft');

const MAX_TAPS = 1 << 18;

// ---------------------------------------------------------------- parsing

/** Removes comments: Python / shell #, C // and block comments, MATLAB % (never inside a number). */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(\/\/|#|%).*$/gm, ' ');
}

/** The [...] or {...} group (outermost) holding the most text, or null. */
function largestGroup(text) {
  let best = null;
  for (let i = 0; i < text.length; i++) {
    const open = text[i];
    if (open !== '[' && open !== '{') continue;
    let depth = 0, j = i;
    for (; j < text.length; j++) {
      if (text[j] === '[' || text[j] === '{') depth++;
      else if (text[j] === ']' || text[j] === '}') { depth--; if (depth === 0) break; }
    }
    if (j >= text.length) throw new Error(`unbalanced "${open}"`);
    const inner = text.slice(i + 1, j);
    if (!best || inner.length > best.length) best = inner;
    i = j;
  }
  return best;
}

const NUM = String.raw`(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[fFlL]?`;
const IMAG = String.raw`${NUM}\s*(?:\*\s*)?[jJiI](?![A-Za-z0-9_])`;
const ELEMENT = new RegExp(String.raw`([+-]?)\s*(?:(${IMAG})|(${NUM})(?:\s*([+-])\s*(${IMAG}))?)`, 'y');
const num = (s) => Number(s.replace(/[fFlL]$/, '').replace(/\s*(?:\*\s*)?[jJiI]$/, '').replace(/[fFlL]$/, ''));

/** The numbers in a flat list (separated by commas, semicolons or white space): [re[], im[] | null]. */
function parseList(body) {
  const re = [], im = [];
  let complex = false, i = 0;
  const skip = () => { while (i < body.length && /[\s,;()]/.test(body[i])) i++; };
  for (skip(); i < body.length; skip()) {
    ELEMENT.lastIndex = i;
    const m = ELEMENT.exec(body);
    if (!m || !m[0].trim() || (i + m[0].length < body.length && !/[\s,;()]/.test(body[i + m[0].length]))) {
      const near = body.slice(i, i + 24).replace(/\s+/g, ' ');
      if (/^[+-]?(nan|inf)/i.test(near)) throw new Error(`the taps hold ${near.split(/[\s,;]/)[0]}`);
      throw new Error(`not a number: "${near}${body.length > i + 24 ? '…' : ''}"`);
    }
    const sign = m[1] === '-' ? -1 : 1;
    if (m[2]) { re.push(0); im.push(sign * num(m[2])); complex = true; }
    else {
      re.push(sign * num(m[3]));
      if (m[5]) { im.push((m[4] === '-' ? -1 : 1) * num(m[5])); complex = true; } else im.push(0);
    }
    i += m[0].length;
  }
  return [re, complex ? im : null];
}

/** Taps from source text: a Python list or np.array([...]), a C / C++ initialiser ({...}, also {{re, im}, ...} pairs),
 *  a MATLAB vector ([a b c] or [a; b]), or a plain list (one per line, CSV...). Complex values as 1+2j, 1+2i, 1.0f + 2.0f*I,
 *  complex(1, 2), CMPLXF(1, 2), std::complex<float>(1, 2) or {re, im} pairs. -> {re: Float64Array, im: Float64Array | null}. */
function parseTaps(text) {
  let t = stripComments(String(text));
  // constructor forms -> a+bj
  t = t.replace(/(?:std::)?complex\s*(?:<\s*\w+\s*>)?\s*\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)|CMPLX[FL]?\s*\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)/g,
    (all, a, b, c, d) => {
      const [x, y] = [a ?? c, b ?? d].map((s) => s.replace(/[fFlL]$/, ''));
      return ` (${x}${/^[+-]/.test(y.trim()) ? '' : '+'}${y.trim()}j) `;
    });
  let body = largestGroup(t);
  if (body === null) body = t;
  else {
    // pairs: every inner group exactly two numbers -> complex
    const inner = [...body.matchAll(/[[{]([^[\]{}]*)[\]}]/g)];
    if (inner.length) {
      const rest = body.replace(/[[{][^[\]{}]*[\]}]/g, '').replace(/[\s,;]/g, '');
      if (rest) throw new Error('mixed nesting in the taps');
      const pairs = inner.map((g) => parseList(g[1]));
      if (pairs.every(([r, i]) => r.length === 2 && !i)) {
        return finish(pairs.map(([r]) => r[0]), pairs.map(([r]) => r[1]));
      }
      if (pairs.every(([r]) => r.length === 1)) body = inner.map((g) => g[1]).join(','); // [[a], [b]]: a column
      else throw new Error('a 2-D array of taps: give one row, or {re, im} pairs');
    }
  }
  body = body.replace(/\.\.\.\s*$/gm, ' '); // MATLAB continuation
  const [re, im] = parseList(body);
  return finish(re, im);
}

function finish(re, im) {
  if (!re.length) throw new Error('no taps found');
  if (re.length > MAX_TAPS) throw new Error(`${re.length} taps: at most ${MAX_TAPS}`);
  if (![...re, ...(im || [])].every(Number.isFinite)) throw new Error('the taps hold a value that is not finite');
  const complex = im && im.some((v) => v !== 0);
  return { re: Float64Array.from(re), im: complex ? Float64Array.from(im) : null };
}

/** Taps from a file: .npy / .npz (an array, real or complex), else text (parseTaps). */
function readTaps(filePath) {
  const fs = require('fs'), path = require('path');
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.npy' || ext === '.npz') {
    const { describe } = require('../iq/formats');
    const { SampleReader } = require('../iq/reader');
    const desc = describe(filePath);
    if (desc.sampleCount > MAX_TAPS) throw new Error(`${desc.sampleCount} taps: at most ${MAX_TAPS}`);
    const reader = new SampleReader(desc);
    try {
      const iq = reader.read(0, desc.sampleCount);
      const re = [], im = [];
      for (let k = 0; k < desc.sampleCount; k++) { re.push(iq[2 * k]); im.push(iq[2 * k + 1]); }
      // a real array reads as re + 0j; integers were scaled to ±1 by the reader, which a filter does not mind (gain is shown relative)
      return finish(re, desc.datatype.complex ? im : null);
    } finally { reader.close(); }
  }
  return parseTaps(fs.readFileSync(filePath, 'utf8'));
}

// ---------------------------------------------------------------- response

const nextPow2 = (n) => 2 ** Math.ceil(Math.log2(Math.max(2, n)));

/** H(f) at one frequency (Hz) by direct sum: [re, im]. */
function dtft(taps, f, fs) {
  const w = -2 * Math.PI * f / fs;
  let r = 0, i = 0;
  for (let n = 0; n < taps.re.length; n++) {
    const c = Math.cos(w * n), s = Math.sin(w * n), a = taps.re[n], b = taps.im ? taps.im[n] : 0;
    r += a * c - b * s; i += a * s + b * c;
  }
  return [r, i];
}
const dbAt = (taps, f, fs) => { const [r, i] = dtft(taps, f, fs); return 10 * Math.log10(r * r + i * i + 1e-300); };

/** The response on a grid of `points` (default: 8 per tap, at least 4096): real taps 0..fs/2, complex -fs/2..fs/2.
 *  -> {freq, magDb, phase (unwrapped, rad), groupDelay (samples; NaN where |H| is 40 dB under the peak), complex, fs}. */
function response(taps, fs = 1, points = 0) {
  const L = taps.re.length, complex = !!taps.im;
  const N = Math.min(1 << 20, nextPow2(Math.max(points || 0, 4096, 8 * L) * (complex ? 1 : 2)));
  const re = new Float64Array(N), im = new Float64Array(N), nr = new Float64Array(N), ni = new Float64Array(N);
  for (let n = 0; n < L; n++) {
    const k = n % N; // (never wraps: N >= 8L)
    re[k] += taps.re[n]; im[k] += complex ? taps.im[n] : 0;
    nr[k] += n * taps.re[n]; ni[k] += n * (complex ? taps.im[n] : 0);
  }
  fft(re, im); fft(nr, ni);
  const bins = complex ? N : N / 2 + 1, at = (j) => (complex ? (j + N / 2) % N : j);
  const freq = new Float64Array(bins), magDb = new Float64Array(bins), phase = new Float64Array(bins), groupDelay = new Float64Array(bins);
  let peak = -Infinity;
  for (let j = 0; j < bins; j++) {
    const k = at(j), p = re[k] * re[k] + im[k] * im[k];
    freq[j] = (complex ? j - N / 2 : j) * fs / N;
    magDb[j] = 10 * Math.log10(p + 1e-300);
    if (magDb[j] > peak) peak = magDb[j];
    phase[j] = Math.atan2(im[k], re[k]);
    // group delay = Re{ FFT(n h) / FFT(h) }
    groupDelay[j] = p > 0 ? (nr[k] * re[k] + ni[k] * im[k]) / p : NaN;
  }
  for (let j = 0; j < bins; j++) if (magDb[j] < peak - 40) groupDelay[j] = NaN; // meaningless (and wild near nulls) in a stopband
  for (let j = 1, off = 0; j < bins; j++) { // unwrap
    let d = phase[j] + off - phase[j - 1];
    while (d > Math.PI) { off -= 2 * Math.PI; d -= 2 * Math.PI; }
    while (d < -Math.PI) { off += 2 * Math.PI; d += 2 * Math.PI; }
    phase[j] += off;
  }
  return { freq, magDb, phase, groupDelay, complex, fs, peakDb: peak };
}

/** Bisection for the frequency between fa (where above(db) holds) and fb (where it does not). */
function crossing(taps, fs, fa, fb, level) {
  for (let k = 0; k < 60 && Math.abs(fb - fa) > fs * 1e-12; k++) {
    const m = (fa + fb) / 2;
    if (dbAt(taps, m, fs) > level) fa = m; else fb = m;
  }
  return (fa + fb) / 2;
}

/** Golden-section search for the largest |H| in [a, b]: {f, db}. */
function maxIn(taps, fs, a, b) {
  const g = (Math.sqrt(5) - 1) / 2;
  let c = b - g * (b - a), d = a + g * (b - a), fc = dbAt(taps, c, fs), fd = dbAt(taps, d, fs);
  for (let k = 0; k < 80 && b - a > fs * 1e-12; k++) {
    if (fc > fd) { b = d; d = c; fd = fc; c = b - g * (b - a); fc = dbAt(taps, c, fs); }
    else { a = c; c = d; fc = fd; d = a + g * (b - a); fd = dbAt(taps, d, fs); }
  }
  const f = (a + b) / 2;
  return { f, db: dbAt(taps, f, fs) };
}

/** The passband around the peak and the stopband on each side of it, refined on the exact response.
 *  -> {peak: {f, db}, dc: dB, edges3dB: [lo | null, hi | null], stopband: [{edge, level, attenuation} | null, same]}
 *  (attenuation = peak - the highest stopband lobe, in dB; edge = where the response first falls to that lobe's level). */
function measure(taps, resp) {
  const { freq, magDb, fs } = resp, n = freq.length, step = freq[1] - freq[0];
  let pk = 0;
  for (let j = 1; j < n; j++) if (magDb[j] > magDb[pk]) pk = j;
  const peak = maxIn(taps, fs, freq[Math.max(0, pk - 1)], freq[Math.min(n - 1, pk + 1)]);
  const level3 = peak.db - 3.0103;
  const side = (dir) => {
    let j = pk;
    while (j + dir >= 0 && j + dir < n && magDb[j + dir] > level3) j += dir;
    if (j + dir < 0 || j + dir >= n) return { edge3: null, stop: null };
    const edge3 = crossing(taps, fs, freq[j], freq[j + dir], level3);
    // the first null past the edge; the stopband runs from there to the end of the axis
    let k = j + dir;
    while (k + dir >= 0 && k + dir < n && magDb[k + dir] < magDb[k]) k += dir;
    if (k + dir < 0 || k + dir >= n) return { edge3, stop: null }; // falls all the way to the end: no lobes to measure
    let top = k;
    for (let m = k; m >= 0 && m < n; m += dir) if (magDb[m] > magDb[top]) top = m;
    const lobe = maxIn(taps, fs, freq[Math.max(0, top - 1)], freq[Math.min(n - 1, top + 1)]);
    const level = Math.max(lobe.db, magDb[top]);
    if (level >= level3) return { edge3, stop: null }; // another passband, not a stopband
    let e = j;
    while (magDb[e + dir] > level) e += dir;
    const edge = crossing(taps, fs, freq[e], freq[e + dir], level);
    return { edge3, stop: { edge, level, attenuation: peak.db - level, lobe: lobe.f } };
  };
  const lo = side(-1), hi = side(1);
  const sym = isLinearPhase(taps);
  return {
    peak, dc: dbAt(taps, 0, fs), step,
    edges3dB: [lo.edge3, hi.edge3], stopband: [lo.stop, hi.stop],
    linearPhase: sym, delay: sym ? (taps.re.length - 1) / 2 : null,
  };
}

/** Constant group delay: h[n] = e^(j theta) conj(h[L-1-n]) for one theta (symmetric or antisymmetric real taps, and those
 *  shifted in frequency). */
function isLinearPhase(taps) {
  const L = taps.re.length, im = taps.im || new Float64Array(L);
  let n0 = 0, big = 0;
  for (let n = 0; n < L; n++) { const a = Math.hypot(taps.re[n], im[n]); if (a > big) { big = a; n0 = n; } }
  if (!big) return false;
  const tol = 1e-9 * big;
  // z = h[n0] / conj(h[m0])
  const m0 = L - 1 - n0, cr = taps.re[m0], ci = -im[m0], d = cr * cr + ci * ci;
  if (!d) return false;
  const zr = (taps.re[n0] * cr + im[n0] * ci) / d, zi = (im[n0] * cr - taps.re[n0] * ci) / d;
  if (Math.abs(Math.hypot(zr, zi) - 1) > 1e-9) return false;
  for (let n = 0; n < L; n++) {
    const m = L - 1 - n, br = taps.re[m], bi = -im[m];
    if (Math.abs(taps.re[n] - (zr * br - zi * bi)) > tol || Math.abs(im[n] - (zr * bi + zi * br)) > tol) return false;
  }
  return true;
}

/** A windowed-sinc low-pass (for tests and examples): `count` taps, cutoff (Hz, -6 dB), window 'hamming' | 'blackman' | 'rect'. */
function windowedSinc(count, cutoff, fs, window = 'hamming') {
  const re = new Float64Array(count), M = count - 1, fc = cutoff / fs;
  for (let n = 0; n < count; n++) {
    const x = n - M / 2;
    const s = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const w = window === 'blackman' ? 0.42 - 0.5 * Math.cos(2 * Math.PI * n / M) + 0.08 * Math.cos(4 * Math.PI * n / M)
      : window === 'rect' ? 1 : 0.54 - 0.46 * Math.cos(2 * Math.PI * n / M);
    re[n] = s * w;
  }
  return { re, im: null };
}

/** What the panel draws: the response at `fs` cut to at most `maxPoints` (the largest magnitude in each run of points, so
 *  narrow peaks survive, and the phase / group delay at that point), with the measurements. */
function display(taps, fs, maxPoints = 4096) {
  const r = response(taps, fs), m = measure(taps, r), n = r.freq.length, step = Math.max(1, Math.ceil(n / maxPoints));
  const pick = [];
  for (let a = 0; a < n; a += step) {
    let best = a;
    for (let j = a + 1; j < Math.min(n, a + step); j++) if (r.magDb[j] > r.magDb[best]) best = j;
    pick.push(best);
  }
  const take = (arr, norm = 0) => pick.map((j) => (Number.isFinite(arr[j]) ? arr[j] - norm : null));
  return {
    fs, complex: r.complex, taps: taps.re.length,
    freq: take(r.freq), magDb: take(r.magDb, m.peak.db), phase: take(r.phase), groupDelay: take(r.groupDelay),
    measure: { ...m, peakDb: m.peak.db, dcDb: m.dc - m.peak.db },
  };
}

module.exports = { display, parseTaps, readTaps, response, measure, dtft, dbAt, windowedSinc, isLinearPhase, MAX_TAPS };
