'use strict';
// Viewport spectrograms. The webview asks for exactly what it shows -- a time span [t0, t1) as `rows` rows and a frequency span
// [f0, f1) (Hz relative to the centre) about `cols` device pixels wide -- and gets back a rows x outCols image in dBFS: so the
// resolution follows the zoom (FFT size picked from the frequency span, rows from the time span) instead of one fixed
// pre-computed picture being stretched.
//
// Each row averages K windowed FFT frames from its time slice (`mean`) and also keeps their per-bin maximum (`peak`, which shows
// short bursts a mean dilutes). "full" detail uses every non-overlapping frame of the slice; "sparse" (auto-picked by planView
// when the view covers more than FULL_READ_BUDGET_SAMPLES) uses SPARSE_FRAMES adjacent frames from the middle of the slice, so
// a long recording's overview costs one read per row -- it can miss a burst shorter than the row that falls outside them.

const { fft, windowFor } = require('./fft');

const SPARSE_FRAMES = 32;
const FULL_READ_BUDGET_SAMPLES = 2 ** 27; // auto detail: integrate every sample when the view covers at most this many
const MIN_FFT = 64;

function prevPow2(x) { return 2 ** Math.floor(Math.log2(Math.max(1, x))); }

/** Request {t0, t1, f0, f1, rows, cols, fftSize ('auto' | n), window, detail ('auto' | 'sparse' | 'full')} -> the full job
 *  parameters, including the bin range and pooling actually used (the webview draws from those, not from what it asked for). */
function planView(desc, req, maxFft = 262144) {
  const fs = desc.sampleRate;
  const duration = desc.sampleCount / fs;
  const t0 = clamp(req.t0, 0, duration), t1 = clamp(req.t1, t0, duration);
  const rows = Math.max(1, Math.min(4096, Math.round(req.rows)));
  const cols = Math.max(16, Math.min(8192, Math.round(req.cols)));
  const f0 = clamp(req.f0, -fs / 2, fs / 2), f1 = clamp(req.f1, f0, fs / 2);
  // auto: the largest FFT with no more bins in view than device pixels, so the image is only ever scaled up (smoothly) and a
  // narrow signal is never dropped by downscaling; a larger fixed FFT is max-pooled down to `cols` instead.
  const fixed = req.fftSize && req.fftSize !== 'auto' ? +req.fftSize : NaN;
  // a fixed size must be a power of two for the radix-2 FFT: round anything else down to one
  let n = fixed > 0 ? prevPow2(fixed) : prevPow2((fs * cols) / Math.max(1e-9, f1 - f0));
  n = clamp(n, MIN_FFT, Math.max(MIN_FFT, prevPow2(maxFft))); // the setting may not be a power of two
  const binHz = fs / n;
  // shifted bin s is centred on (s - n/2) * binHz
  let binLo = clamp(Math.floor(f0 / binHz + n / 2), 0, n - 1);
  let binHi = clamp(Math.ceil(f1 / binHz + n / 2) + 1, binLo + 1, n);
  const pool = Math.max(1, Math.ceil((binHi - binLo) / cols)); // at most one output column per device pixel
  const outCols = Math.ceil((binHi - binLo) / pool);
  const rowSamples = ((t1 - t0) * fs) / rows;
  const framesInRow = Math.max(1, Math.floor(rowSamples / n));
  const covered = (t1 - t0) * fs;
  const detail = req.detail === 'full' || (req.detail !== 'sparse' && covered <= FULL_READ_BUDGET_SAMPLES) ? 'full' : 'sparse';
  const frames = detail === 'full' ? framesInRow : Math.min(framesInRow, SPARSE_FRAMES);
  return {
    t0, t1, rows, fftSize: n, window: req.window || 'hann', binLo, binHi, pool, outCols, binHz,
    freqLo: (binLo - n / 2 - 0.5) * binHz, // left edge of output column 0
    colHz: pool * binHz, frames, framesInRow, detail,
  };
}

function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }

/** Shared scratch for one thread. */
class Scratch {
  constructor() { this.n = 0; }
  ensure(n, cols) {
    if (this.n !== n) {
      this.n = n;
      this.re = new Float64Array(n); this.im = new Float64Array(n);
      this.iq = new Float32Array(2 * n);
    }
    if (!this.sum || this.sum.length < cols) { this.sum = new Float64Array(cols); this.max = new Float64Array(cols); this.pw = new Float64Array(cols); }
  }
}

/** Power spectrum of one frame starting at sample `start`, pooled into scratch.pw[0..outCols) (max over each pool group). */
function framePower(reader, p, start, s, iq) {
  const n = p.fftSize;
  const { w } = windowFor(p.window, n);
  if (!iq) iq = reader.read(start, n, s.iq);
  const re = s.re, im = s.im;
  for (let i = 0; i < n; i++) { re[i] = iq[2 * i] * w[i]; im[i] = iq[2 * i + 1] * w[i]; }
  fft(re, im);
  const half = n >> 1, pw = s.pw;
  for (let c = 0; c < p.outCols; c++) {
    let m = 0;
    const lo = p.binLo + c * p.pool, hi = Math.min(p.binHi, lo + p.pool);
    for (let b = lo; b < hi; b++) {
      const k = (b + half) & (n - 1); // unshift
      const v = re[k] * re[k] + im[k] * im[k];
      if (v > m) m = v;
    }
    pw[c] = m;
  }
}

/** Rows `rowList` (indices into view `p`) -> {mean, peak} Float32Arrays (rowList.length x outCols, dBFS, in rowList order).
 *  `cancelled()` is polled per row. */
function computeRows(reader, desc, p, rowList, cancelled = () => false) {
  const n = p.fftSize, cols = p.outCols, fs = desc.sampleRate;
  const s = new Scratch();
  s.ensure(n, cols);
  const ref = windowFor(p.window, n).sum ** 2;
  const nrows = rowList.length;
  const mean = new Float32Array(nrows * cols), peak = new Float32Array(nrows * cols);
  const rowSamples = ((p.t1 - p.t0) * fs) / p.rows;
  const maxStart = Math.max(0, desc.sampleCount - n);
  let block = null;
  for (let i = 0; i < nrows; i++) {
    if (cancelled()) return null;
    const r = rowList[i];
    const rowStart = p.t0 * fs + r * rowSamples;
    const fit = Math.max(1, Math.floor(rowSamples / n));
    const k = Math.min(p.frames, fit);
    s.sum.fill(0, 0, cols); s.max.fill(0, 0, cols);
    // Every frame of the slice (k == fit: spread evenly, about back to back), or for a sparse row k adjacent frames from the
    // middle of the slice: one read per row rather than k scattered ones (on a spinning disk the seeks, not the FFTs, are the cost).
    const starts = new Array(k);
    const first = k === fit ? rowStart + rowSamples / k / 2 - n / 2 : rowStart + rowSamples / 2 - (k * n) / 2;
    const step = k === fit ? rowSamples / k : n;
    for (let j = 0; j < k; j++) starts[j] = Math.min(maxStart, Math.max(0, Math.round(first + j * step)));
    for (let j = 0; j < k;) {
      const g = Math.min(64, k - j); // frames per read
      const a = starts[j], len = starts[j + g - 1] + n - a;
      block = reader.read(a, len, block);
      for (let q = j; q < j + g; q++) {
        framePower(reader, p, starts[q], s, block.subarray(2 * (starts[q] - a), 2 * (starts[q] - a + n)));
        for (let c = 0; c < cols; c++) { s.sum[c] += s.pw[c]; if (s.pw[c] > s.max[c]) s.max[c] = s.pw[c]; }
      }
      j += g;
    }
    const o = i * cols;
    for (let c = 0; c < cols; c++) {
      mean[o + c] = 10 * Math.log10(s.sum[c] / k / ref + 1e-30);
      peak[o + c] = 10 * Math.log10(s.max[c] / ref + 1e-30);
    }
  }
  return { mean, peak };
}

/** One spectrum line at time t: up to `maxFrames` frames spread over [t - integ/2, t + integ/2] (at least one frame). */
function computeSpectrum(reader, desc, req, maxFft) {
  const fs = desc.sampleRate;
  const p0 = planView(desc, { ...req, t0: 0, t1: desc.sampleCount / fs, rows: 1, detail: 'sparse' }, maxFft);
  const integ = Math.max(req.integ || 0, p0.fftSize / fs);
  const t0 = Math.max(0, req.t - integ / 2);
  const p = { ...p0, t0, t1: t0 + integ, rows: 1, frames: Math.max(1, Math.min(req.maxFrames || 16, Math.floor((integ * fs) / p0.fftSize))) };
  const { mean, peak } = computeRows(reader, desc, p, [0]);
  return { plan: p, mean, peak };
}

const PERSIST_FRAME_BUDGET = 65536; // frames per persistence request; a longer span takes this many, evenly spaced

/** Persistence over every FFT frame: req {t0, t1, f0, f1, cols, fftSize, window, lo, hi (dBFS), levels, part, of} -> the frames
 *  of [t0, t1) back to back (or PERSIST_FRAME_BUDGET of them evenly spaced), this call taking share `part` of `of`, each frame's
 *  pooled power per column binned by level: {plan (the spectrum's bins), hist (Uint32Array levels x cols, row 0 = hi), frames,
 *  total (frames in the whole request)}. Parts sum to the whole. null once cancelled() turns true (checked between reads). */
function persistFrames(reader, desc, req, maxFft, cancelled = () => false) {
  const fs = desc.sampleRate;
  const p = planView(desc, { ...req, t0: 0, t1: desc.sampleCount / fs, rows: 1, detail: 'sparse' }, maxFft);
  const n = p.fftSize, cols = p.outCols, levels = Math.max(2, Math.min(1024, req.levels | 0)), scale = levels / (req.hi - req.lo);
  const a = Math.max(0, Math.round(req.t0 * fs)), b = Math.min(desc.sampleCount, Math.round(req.t1 * fs));
  const avail = Math.max(0, Math.floor((b - a) / n)), total = Math.min(avail, PERSIST_FRAME_BUDGET);
  const of = Math.max(1, req.of | 0), part = Math.max(0, Math.min(of - 1, req.part | 0));
  const j0 = Math.floor((total * part) / of), j1 = Math.floor((total * (part + 1)) / of);
  const hist = new Uint32Array(levels * cols), s = new Scratch();
  s.ensure(n, cols);
  const ref = windowFor(p.window, n).sum ** 2, step = avail / Math.max(1, total);
  let block = null;
  for (let j = j0; j < j1;) {
    if (cancelled()) return null;
    // back to back frames are read 64 at a time; spaced ones one by one
    const g = step === 1 ? Math.min(64, j1 - j) : 1, start = a + Math.floor(j * step) * n;
    block = reader.read(start, g * n, block);
    for (let q = 0; q < g; q++) {
      framePower(reader, p, start + q * n, s, block.subarray(2 * q * n, 2 * (q + 1) * n));
      for (let c = 0; c < cols; c++) {
        const v = 10 * Math.log10(s.pw[c] / ref + 1e-30);
        hist[Math.min(levels - 1, Math.max(0, Math.floor((req.hi - v) * scale))) * cols + c]++;
      }
    }
    j += g;
  }
  return { plan: p, hist, frames: j1 - j0, total };
}

/** The view's rows coarse to fine: every 64th row, then every 16th, 4th, and the rest, each pass top to bottom -- the whole span
 *  shows (nearest-row filled, in the webview) after the first pass, then sharpens. -> array of passes, each an array of rows. */
function rowPasses(rows) {
  const passes = [];
  const done = new Uint8Array(rows);
  for (const step of [64, 16, 4, 1]) {
    const pass = [];
    for (let r = 0; r < rows; r += step) if (!done[r]) { done[r] = 1; pass.push(r); }
    if (pass.length) passes.push(pass);
  }
  return passes;
}

module.exports = { planView, computeRows, computeSpectrum, persistFrames, rowPasses, PERSIST_FRAME_BUDGET };
