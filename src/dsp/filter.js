'use strict';
// Filter responses: FIR taps parsed from source text (Python / NumPy, C / C++, MATLAB, plain lists) or read from a file, and
// their frequency response (magnitude, phase, group delay) with the passband's -3 dB edges and the stopband measured.

const { fft } = require('./fft');

const MAX_TAPS = 1 << 18;

// ---------------------------------------------------------------- parsing

/** Removes comments: C // and block comments, Python / shell #, MATLAB % (at a line start or after white space or ;, so
 *  "10%" is not one), and .coe ; comments (lines that start with ;). */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, ' ').replace(/#.*$/gm, ' ')
    .replace(/(^|[\s;])%.*$/gm, '$1').replace(/^\s*;.*$/gm, ' ');
}

/** The top-level [...] / {...} groups (or, with none, (...) groups) of `text`: [{open, inner}]. */
function groups(text) {
  const out = [];
  for (const [o, c] of [['[{', ']}'], ['(', ')']]) {
    for (let i = 0; i < text.length; i++) {
      if (!o.includes(text[i])) continue;
      let depth = 0, j = i;
      for (; j < text.length; j++) {
        if (o.includes(text[j])) depth++;
        else if (c.includes(text[j])) { depth--; if (depth === 0) break; }
      }
      if (j >= text.length) throw new Error(`unbalanced "${text[i]}"`);
      out.push({ open: text[i], inner: text.slice(i + 1, j) });
      i = j;
    }
    if (out.length) return out;
  }
  return out;
}

const NUM = String.raw`(?:0[xX][0-9a-fA-F]+|\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[fFlL]?`;
const IMAG = String.raw`${NUM}\s*(?:\*\s*)?[jJiI](?![A-Za-z0-9_])`;
const ELEMENT = new RegExp(String.raw`([+-]?)(\s*)(?:(${IMAG})|(${NUM})(?:(\s*)([+-])(\s*)(${IMAG}))?)`, 'y');
const num = (s) => {
  s = s.replace(/\s*(?:\*\s*)?[jJiI]$/, '');
  if (/^0[xX]/.test(s)) return parseInt(s, 16);
  return Number(s.replace(/[fFlL]$/, ''));
};

/** The numbers in a flat list (separated by commas, semicolons or white space): [re[], im[] | null]. Refuses arithmetic
 *  ("1 - 2") rather than guess at it; in a space-separated list "1 -2i" is two elements, as in MATLAB. */
function parseList(body) {
  const re = [], im = [];
  let complex = false, i = 0, separated = true;
  const skip = () => {
    separated = false;
    while (i < body.length && /[\s,;()]/.test(body[i])) { if (/[,;\n]/.test(body[i])) separated = true; i++; }
  };
  const bad = () => {
    const near = body.slice(i, i + 24).replace(/\s+/g, ' ');
    if (/^[+-]?\s*(nan|inf)/i.test(near)) return new Error(`the taps hold ${near.split(/[\s,;]/)[0]}`);
    return new Error(`not a number: "${near}${body.length > i + 24 ? '…' : ''}"`);
  };
  for (skip(), separated = true; i < body.length; skip()) {
    ELEMENT.lastIndex = i;
    let m = ELEMENT.exec(body);
    if (!m || !m[0].trim()) throw bad();
    // "1 -2i" (space before the sign, none after) in a space-separated list: two elements
    if (m[6] && m[5] && !m[7]) { ELEMENT.lastIndex = i; m = new RegExp(String.raw`([+-]?)(\s*)(${NUM})`, 'y'); m.lastIndex = i; m = m.exec(body); m = [m[0], m[1], m[2], undefined, m[3]]; }
    const end = i + m[0].length;
    if (end < body.length && !/[\s,;()]/.test(body[end])) throw bad();
    if (m[1] && m[2] && re.length && !separated) throw new Error(`arithmetic in the taps ("${body.slice(i, end).trim()}"): give the values`);
    const sign = m[1] === '-' ? -1 : 1;
    if (m[3]) { re.push(0); im.push(sign * num(m[3])); complex = true; }
    else {
      re.push(sign * num(m[4]));
      if (m[8]) { im.push((m[6] === '-' ? -1 : 1) * num(m[8])); complex = true; } else im.push(0);
    }
    i = end;
  }
  return [re, complex ? im : null];
}

/** Lines of numbers (CSV, a column): one column of taps; two columns of re, im (or index, value when the first column
 *  counts 0, 1, 2...). A header line is skipped. -> [re, im] or null when it is not a table. */
function parseTable(text) {
  let lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  if (!/\d/.test(lines[0]) || /^[A-Za-z_"']/.test(lines[0])) lines = lines.slice(1); // a header
  const rows = lines.map((l) => l.split(/\s*[,;\t]\s*|\s+/).filter(Boolean));
  const width = rows[0].length;
  if (!rows.every((r) => r.length === width)) return null;
  if (width === 1) return [rows.map((r) => { const [v, i] = parseList(r[0]); if (v.length !== 1) throw new Error(`not a number: "${r[0]}"`); return i ? [v[0], i[0]] : v[0]; }).map((v) => (Array.isArray(v) ? v[0] : v)), null];
  if (width > 2) throw new Error(`${width} columns: give one column of taps, or two (re, im)`);
  const cols = [0, 1].map((k) => rows.map((r) => { const [v, i] = parseList(r[k]); if (v.length !== 1 || i) throw new Error(`not a number: "${r[k]}"`); return v[0]; }));
  if (cols[0].every((v, k) => v === k)) return [cols[1], null];
  return [cols[0], cols[1]];
}

/** Taps from source text: a Python list, tuple or np.array([...]), a C / C++ initialiser ({...}, also {{re, im}, ...} pairs),
 *  a MATLAB vector ([a b c] or [a; b]), a Xilinx .coe, or a plain list (one per line, CSV...). Complex values as 1+2j, 1+2i,
 *  1.0f + 2.0f*I, complex(1, 2), CMPLXF(1, 2), std::complex<float>(1, 2) or {re, im} pairs. Several arrays in the text are
 *  refused (select the one you mean). -> {re: Float64Array, im: Float64Array | null}. */
function parseTaps(text) {
  let t = stripComments(String(text)).replace(/[−‒–]/g, '-');
  const coe = /coefficient_vector\s*=\s*([^;]*)/i.exec(t);
  if (coe) {
    const radix = +((/radix\s*=\s*(\d+)/i.exec(t) || [])[1] || 10);
    if (radix !== 10 && radix !== 16) throw new Error(`.coe radix ${radix}: only 10 and 16`);
    const vals = coe[1].split(/[\s,]+/).filter(Boolean).map((v) => {
      const x = radix === 16 ? parseInt(v, 16) : Number(v);
      if (!Number.isFinite(x) || (radix === 16 && !/^[0-9a-f]+$/i.test(v))) throw new Error(`not a number: "${v}"`);
      return x;
    });
    return finish(vals, null);
  }
  t = t.replace(/^\s*(?:Columns? \d+.*|\w+\s*=\s*)$/gm, ' ') // MATLAB console output
    .replace(/(?:np|numpy)\.(?:float|int|uint|complex)\d*\(\s*([^()]*?)\s*\)/g, ' $1 ') // NumPy 2 scalar reprs
    .replace(/\(\s*(?:const\s+)?(?:float|double|int|short|long|int\d+_t|uint\d+_t)\s*\)/g, ' '); // C casts
  // constructor forms -> a+bj
  t = t.replace(/(?:std::)?complex\s*(?:<\s*\w+\s*>)?\s*\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)|CMPLX[FL]?\s*\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)/g,
    (all, a, b, c, d) => {
      const [x, y] = [a ?? c, b ?? d].map((v) => v.replace(/[fFlL]$/, ''));
      return ` [${x}${/^[+-]/.test(y.trim()) ? '' : '+'}${y.trim()}j] `;
    }).replace(/\[([^[\]{}()]*j)\]/g, ' $1 ');
  const all = groups(t), found = all.filter((g) => /\d/.test(g.inner));
  if (all.length && !found.length) throw new Error('no taps found');
  let body;
  if (!found.length) {
    const table = parseTable(t);
    if (table) return finish(...table);
    body = t;
  } else {
    // the arrays among the groups: those with at least two values ([31] in "h[31] = {...}" is a size, not taps)
    const arrays = found.filter((g) => { try { return count(g.inner) >= 2; } catch { return true; } });
    if (arrays.length > 1) throw new Error(`${arrays.length} arrays here: select the one you mean`);
    body = (arrays[0] || found.sort((a, b) => b.inner.length - a.inner.length)[0]).inner;
    const inner = [...body.matchAll(/[[{]([^[\]{}]*)[\]}]/g)];
    if (inner.length) {
      const rest = body.replace(/[[{][^[\]{}]*[\]}]/g, '').replace(/[\s,;]/g, '');
      if (rest) throw new Error('mixed nesting in the taps');
      const rows = inner.map((g) => parseList(g[1]));
      if (rows.length === 1) body = inner[0][1]; // [[a, b, c]]: one row
      else if (rows.every(([r, i]) => r.length === 2 && !i)) return finish(rows.map(([r]) => r[0]), rows.map(([r]) => r[1])); // {re, im} pairs
      else if (rows.every(([r]) => r.length === 1)) body = inner.map((g) => g[1]).join(','); // [[a], [b]]: a column
      else throw new Error('a 2-D array of taps: give one row, or {re, im} pairs');
    }
  }
  body = body.replace(/\.\.\.\s*$/gm, ' '); // MATLAB continuation
  const [re, im] = parseList(body);
  return finish(re, im);
}

/** How many values a group holds (nested groups count as one each). */
function count(inner) {
  const flat = inner.replace(/[[{][^[\]{}]*[\]}]/g, ' 0 ');
  return parseList(flat.replace(/\.\.\.\s*$/gm, ' '))[0].length;
}

function finish(re, im) {
  if (!re.length) throw new Error('no taps found');
  if (re.length > MAX_TAPS) throw new Error(`${re.length} taps: at most ${MAX_TAPS}`);
  if (![...re, ...(im || [])].every(Number.isFinite)) throw new Error('the taps hold a value that is not finite');
  if (![...re, ...(im || [])].some((v) => v !== 0)) throw new Error('the taps are all zero');
  const complex = im && im.some((v) => v !== 0);
  return { re: Float64Array.from(re), im: complex ? Float64Array.from(im) : null };
}

/** Taps from a file: .npy / .npz (an array, real or complex; integers as stored), else text (parseTaps). */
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
      const iq = reader.read(0, desc.sampleCount), dt = desc.datatype;
      // the reader maps integers to ±1 (unsigned ones around their midpoint): undo that, taps are the stored values
      const raw = (v) => (dt.comp[0] === 'f' ? v : v * dt.scale + (dt.offset || 0));
      const re = [], im = [];
      for (let k = 0; k < desc.sampleCount; k++) { re.push(raw(iq[2 * k])); im.push(dt.complex ? raw(iq[2 * k + 1]) : 0); }
      return finish(re, dt.complex ? im : null);
    } finally { reader.close(); }
  }
  return parseTaps(fs.readFileSync(filePath, 'utf8'));
}

// ---------------------------------------------------------------- response

const nextPow2 = (n) => 2 ** Math.ceil(Math.log2(Math.max(2, n)));

/** H(f) at one frequency (Hz) by direct sum: [re, im]. e^(jwn) by rotation, set exactly again every 1024 taps (a sine and
 *  cosine per tap made long filters' measurements slow; the rotation's rounding stays near 1e-13 over a block). */
function dtft(taps, f, fs) {
  const w = -2 * Math.PI * f / fs, k = 1 / scaleOf(taps), L = taps.re.length, tr = taps.re, ti = taps.im;
  const dc = Math.cos(w), ds = Math.sin(w);
  let r = 0, i = 0;
  for (let n0 = 0; n0 < L; n0 += 1024) {
    let c = Math.cos(w * n0), s = Math.sin(w * n0);
    const end = Math.min(L, n0 + 1024);
    for (let n = n0; n < end; n++) {
      const a = tr[n], b = ti ? ti[n] : 0;
      r += a * c - b * s; i += a * s + b * c;
      const c2 = c * dc - s * ds;
      s = s * dc + c * ds; c = c2;
    }
  }
  return [r * k, i * k]; // of the taps over scaleOf(taps)
}
// worked on taps scaled to a largest of 1, so that tiny and huge gains neither underflow nor overflow; the dB put back
const scales = new WeakMap();
function scaleOf(taps) {
  let k = scales.get(taps);
  if (k === undefined) {
    k = 0;
    for (let n = 0; n < taps.re.length; n++) k = Math.max(k, Math.abs(taps.re[n]), taps.im ? Math.abs(taps.im[n]) : 0);
    k = k || 1;
    scales.set(taps, k);
  }
  return k;
}
const dbAt = (taps, f, fs) => { const [r, i] = dtft(taps, f, fs); return 10 * Math.log10(r * r + i * i + 1e-300) + 20 * Math.log10(scaleOf(taps)); };

/** The response on a grid of `points` (default: 8 per tap, at least 4096): real taps 0..fs/2, complex -fs/2..fs/2.
 *  -> {freq, magDb, phase (unwrapped, rad), groupDelay (samples; NaN where |H| is 40 dB under the peak), complex, fs}. */
function response(taps, fs = 1, points = 0) {
  const L = taps.re.length, complex = !!taps.im;
  const N = Math.min(1 << 20, nextPow2(Math.max(points || 0, 4096, 8 * L) * (complex ? 1 : 2)));
  const re = new Float64Array(N), im = new Float64Array(N), nr = new Float64Array(N), ni = new Float64Array(N);
  const g = 1 / scaleOf(taps), gainDb = 20 * Math.log10(scaleOf(taps));
  if (complex) {
    for (let n = 0; n < L; n++) {
      const k = n % N; // (wraps only past 2^20 points, i.e. for 2^17+ complex taps)
      const a = taps.re[n] * g, b = taps.im[n] * g;
      re[k] += a; im[k] += b; nr[k] += n * a; ni[k] += n * b;
    }
    fft(re, im); fft(nr, ni);
  } else {
    // real taps: h and n h are both real, so one transform of h + j n h gives both (half the work for long filters)
    for (let n = 0; n < L; n++) { const a = taps.re[n] * g; re[n % N] += a; im[n % N] += n * a; }
    fft(re, im);
    for (let k = 0; k <= N / 2; k++) {
      const m = (N - k) % N, zr = re[k], zi = im[k], wr = re[m], wi = im[m];
      // H = (Z[k] + conj Z[N-k]) / 2, G = (Z[k] - conj Z[N-k]) / 2j
      re[k] = (zr + wr) / 2; im[k] = (zi - wi) / 2;
      nr[k] = (zi + wi) / 2; ni[k] = -(zr - wr) / 2;
    }
  }
  const bins = complex ? N : N / 2 + 1, at = (j) => (complex ? (j + N / 2) % N : j);
  const freq = new Float64Array(bins), magDb = new Float64Array(bins), phase = new Float64Array(bins), groupDelay = new Float64Array(bins);
  let peak = -Infinity;
  for (let j = 0; j < bins; j++) {
    const k = at(j), p = re[k] * re[k] + im[k] * im[k];
    freq[j] = (complex ? j - N / 2 : j) * fs / N;
    magDb[j] = 10 * Math.log10(p + 1e-300) + gainDb;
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

/** The smallest |H| in [a, b]: {f, db}. */
function minIn(taps, fs, a, b) {
  const g = (Math.sqrt(5) - 1) / 2, f = (x) => -dbAt(taps, x, fs);
  let c = b - g * (b - a), d = a + g * (b - a), fc = f(c), fd = f(d);
  for (let k = 0; k < 80 && b - a > fs * 1e-12; k++) {
    if (fc > fd) { b = d; d = c; fd = fc; c = b - g * (b - a); fc = f(c); }
    else { a = c; c = d; fc = fd; d = a + g * (b - a); fd = f(d); }
  }
  const x = (a + b) / 2;
  return { f: x, db: dbAt(taps, x, fs) };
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
  const deep = peak.db - 20, inside = (j) => j >= 0 && j < n;
  const side = (dir) => {
    // the passband: everything above -3 dB around the peak, across ripple dips that come back up before falling 20 dB
    let j = pk;
    for (;;) {
      while (inside(j + dir) && magDb[j + dir] > level3) j += dir;
      if (!inside(j + dir)) return { edge3: null, stop: null, notch: null };
      let k = j + dir;
      while (inside(k) && magDb[k] <= level3 && magDb[k] > deep) k += dir;
      if (inside(k) && magDb[k] > level3) { j = k; continue; }
      break;
    }
    const edge3 = crossing(taps, fs, freq[j], freq[j + dir], level3);
    // the first null past the edge; the stopband runs from there to the end of the axis
    let k = j + dir;
    while (inside(k + dir) && magDb[k + dir] < magDb[k]) k += dir;
    if (!inside(k + dir)) return { edge3, stop: null, notch: null }; // falls all the way to the end: no lobes to measure
    let top = k;
    for (let m = k; inside(m); m += dir) if (magDb[m] > magDb[top]) top = m;
    const lobe = maxIn(taps, fs, freq[Math.max(0, top - 1)], freq[Math.min(n - 1, top + 1)]);
    const level = Math.max(lobe.db, magDb[top]);
    if (level >= level3) {
      // another passband beyond: a notch (band-stop) between the two
      let r = k;
      while (inside(r) && magDb[r] <= level3) r += dir;
      let lowest = j + dir;
      for (let m = j + dir; m !== r; m += dir) if (magDb[m] < magDb[lowest]) lowest = m;
      const bottom = minIn(taps, fs, freq[Math.max(0, lowest - 1)], freq[Math.min(n - 1, lowest + 1)]);
      const rise = crossing(taps, fs, freq[r], freq[r - dir], level3);
      return { edge3, stop: null, notch: { f: bottom.f, depth: peak.db - Math.min(bottom.db, magDb[lowest]), edges3dB: dir > 0 ? [edge3, rise] : [rise, edge3] } };
    }
    let e = j;
    while (magDb[e + dir] > level) e += dir;
    const edge = crossing(taps, fs, freq[e], freq[e + dir], level);
    return { edge3, stop: { edge, level, attenuation: peak.db - level, lobe: lobe.f }, notch: null };
  };
  const lo = side(-1), hi = side(1);
  const sym = isLinearPhase(taps);
  return {
    peak, dc: dbAt(taps, 0, fs), step,
    edges3dB: [lo.edge3, hi.edge3], stopband: [lo.stop, hi.stop], notches: [lo.notch, hi.notch].filter(Boolean),
    linearPhase: !!sym, delay: sym ? sym.delay : null,
  };
}

/** Constant group delay: after leading and trailing zero taps, h[n] = e^(j theta) conj(h[L-1-n]) for one theta (symmetric or
 *  antisymmetric real taps, and those shifted in frequency; a pure delay too). -> {delay} (samples) or null. */
function isLinearPhase(taps) {
  const N = taps.re.length, IM = taps.im || new Float64Array(N), nz = (n) => taps.re[n] !== 0 || IM[n] !== 0;
  let a = 0, b = N - 1;
  while (a < N && !nz(a)) a++;
  while (b > a && !nz(b)) b--;
  if (a >= N) return null;
  const L = b - a + 1, re = (n) => taps.re[a + n], im = (n) => IM[a + n];
  let n0 = 0, big = 0;
  for (let n = 0; n < L; n++) { const v = Math.hypot(re(n), im(n)); if (v > big) { big = v; n0 = n; } }
  const tol = 1e-9 * big;
  // z = h[n0] / conj(h[m0])
  const m0 = L - 1 - n0, cr = re(m0), ci = -im(m0), d = cr * cr + ci * ci;
  if (!d) return null;
  const zr = (re(n0) * cr + im(n0) * ci) / d, zi = (im(n0) * cr - re(n0) * ci) / d;
  if (Math.abs(Math.hypot(zr, zi) - 1) > 1e-9) return null;
  for (let n = 0; n < L; n++) {
    const m = L - 1 - n, br = re(m), bi = -im(m);
    if (Math.abs(re(n) - (zr * br - zi * bi)) > tol || Math.abs(im(n) - (zr * bi + zi * br)) > tol) return null;
  }
  return { delay: a + (L - 1) / 2 };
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
