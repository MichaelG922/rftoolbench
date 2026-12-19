'use strict';
// Spectrum masks and new-energy detection. A mask is a piecewise-linear level against frequency -- points [{f (absolute Hz), db}],
// flat beyond its ends -- set at FFT bin width `binHz`: at another bin width it moves by 10 log10 of the ratio, as the noise floor per
// bin does (the same rule the waterfall's colour range follows). findEvents labels the time x frequency cells of a spectrogram that
// rise above the mask into connected regions -- the "new energy" -- and returns each one's box.

const MAX_EVENTS = 1000;

/** Mask level at absolute frequency f (points sorted by f). */
function maskAt(points, f) {
  if (!points.length) return Infinity;
  if (f <= points[0].f) return points[0].db;
  const last = points[points.length - 1];
  if (f >= last.f) return last.db;
  let lo = 0, hi = points.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (points[mid].f <= f) lo = mid; else hi = mid; }
  const a = points[lo], b = points[hi];
  return a.db + ((f - a.f) / (b.f - a.f)) * (b.db - a.db);
}

/** Throws unless `mask` is {binHz > 0, points: at least two {f, db} numbers, sorted by f}. */
function validateMask(mask) {
  if (!mask || typeof mask !== 'object') throw new Error('no mask: learn one from the view, or draw a flat one, first');
  if (!(mask.binHz > 0)) throw new Error('the mask has no bin width');
  const pts = mask.points;
  if (!Array.isArray(pts) || pts.length < 2) throw new Error('a mask needs at least two points');
  for (let i = 0; i < pts.length; i++) {
    if (!Number.isFinite(pts[i].f) || !Number.isFinite(pts[i].db)) throw new Error(`mask point ${i + 1} is not a number`);
    if (i && pts[i].f < pts[i - 1].f) throw new Error('mask points must be in frequency order');
  }
}

/** How far over its mean a flat line must sit for noise alone to make about one event in a scan of `cells` cells, each the
 *  most of `per` independent bins (frames x pooled bins), where an event is two or more cells within `reach` cells of each
 *  other, in dB. A bin's power is exponential about its mean, so a cell is over x times the mean with chance q = per e^-x, and
 *  noise events number about cells q^2 reach: one for x = ln per + ln(cells reach) / 2. */
function noisePeakDb(cells, per, reach = 1) {
  return 10 * Math.log10(Math.log(Math.max(1, per)) + Math.log(Math.max(2, cells * Math.max(1, reach))) / 2);
}

/** A mask's basis: 'mean' (Flat: set against the averaged trace) or 'peak' (learned: the noise's own peaks). A mask saved
 *  before masks had one, two points at one level, can only be a Flat one. */
function basisOf(mask) {
  if (mask.basis === 'mean' || mask.basis === 'peak') return mask.basis;
  const p = mask.points;
  return p.length === 2 && p[0].db === p[1].db ? 'mean' : 'peak';
}

// cells above the mask this close join one event (a burst's skirts, keyed carriers, FSK tones flickering): columns either way,
// and rows or this long, whichever is more
const JOIN_COLS = 3, JOIN_ROWS = 2, JOIN_SECONDS = 0.01, JOIN_MAX_ROWS = 64;

/** Cells of `data` (rows x cols dBFS, view plan `plan`, centre frequency `centerFreq`) above `mask` ({points, binHz, basis}),
 *  joined into events -- cells within JOIN_COLS columns and JOIN_ROWS rows / JOIN_SECONDS of each other are one event -- sorted
 *  by start: [{t0, t1, f0 (absolute Hz), f1, peakDb, excessDb (most above the mask), cells}]. Columns outside the mask's span are
 *  not tested. A mask with basis 'mean' (Flat: set against the averaged trace) is raised by how far noise peaks over its mean
 *  in cells like these (noisePeakDb; the result's raisedDb), as a learned mask's baseline is already the noise's highest. */
function findEvents(data, plan, centerFreq, mask, { minCells = 2 } = {}) {
  validateMask(mask);
  const { rows, outCols: cols } = plan;
  const rowDt0 = (plan.t1 - plan.t0) / rows;
  const gapR = Math.min(JOIN_MAX_ROWS, Math.max(JOIN_ROWS, Math.ceil(JOIN_SECONDS / rowDt0))), gapC = JOIN_COLS;
  const raised = basisOf(mask) === 'mean' ? noisePeakDb(rows * cols, (plan.frames || 1) * (plan.pool || 1), (2 * gapC + 1) * (gapR + 1)) : 0;
  const shift = 10 * Math.log10(plan.binHz / mask.binHz) + raised;
  const fLo = mask.points[0].f, fHi = mask.points[mask.points.length - 1].f;
  const thr = new Float64Array(cols);
  for (let c = 0; c < cols; c++) {
    const f = centerFreq + plan.freqLo + (c + 0.5) * plan.colHz;
    thr[c] = f < fLo || f > fHi ? Infinity : maskAt(mask.points, f) + shift;
  }
  const parent = new Int32Array(rows * cols).fill(-1); // -1: not above the mask
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };
  // each column's latest cell above the mask: joining a cell to those within reach joins it to everything within reach (the
  // older ones in a column within reach of this cell are within reach of the latest, so already joined to it)
  const lastRow = new Int32Array(cols).fill(-1 << 30), lastIdx = new Int32Array(cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (!(data[i] > thr[c])) continue;
      parent[i] = i;
      for (let cc = Math.max(0, c - gapC); cc <= Math.min(cols - 1, c + gapC); cc++) if (r - lastRow[cc] <= gapR) union(i, lastIdx[cc]);
      lastRow[c] = r; lastIdx[c] = i;
    }
  }
  const boxes = new Map();
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (parent[i] < 0) continue;
      const root = find(i);
      let b = boxes.get(root);
      if (!b) { b = { r0: r, r1: r, c0: c, c1: c, peak: -Infinity, excess: -Infinity, cells: 0 }; boxes.set(root, b); }
      if (r > b.r1) b.r1 = r;
      if (c < b.c0) b.c0 = c;
      if (c > b.c1) b.c1 = c;
      if (data[i] > b.peak) b.peak = data[i];
      if (data[i] - thr[c] > b.excess) b.excess = data[i] - thr[c];
      b.cells++;
    }
  }
  const rowDt = (plan.t1 - plan.t0) / rows;
  const events = [...boxes.values()].filter((b) => b.cells >= minCells).map((b) => ({
    t0: plan.t0 + b.r0 * rowDt, t1: plan.t0 + (b.r1 + 1) * rowDt,
    f0: centerFreq + plan.freqLo + b.c0 * plan.colHz, f1: centerFreq + plan.freqLo + (b.c1 + 1) * plan.colHz,
    peakDb: b.peak, excessDb: b.excess, cells: b.cells,
  }));
  events.sort((a, b) => a.t0 - b.t0 || a.f0 - b.f0);
  return { events: events.slice(0, MAX_EVENTS), truncated: events.length > MAX_EVENTS, total: events.length, raisedDb: raised };
}

module.exports = { maskAt, findEvents, validateMask, noisePeakDb, basisOf, MAX_EVENTS };
