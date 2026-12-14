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

/** Cells of `data` (rows x cols dBFS, view plan `plan`, centre frequency `centerFreq`) above `mask` ({points, binHz}), joined
 *  4-connected -- with one empty row bridged, so a burst flickering between rows stays one event -- into events sorted by start:
 *  [{t0, t1, f0 (absolute Hz), f1, peakDb, excessDb (most above the mask), cells}]. Columns outside the mask's span are not
 *  tested. */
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

function findEvents(data, plan, centerFreq, mask, { minCells = 2 } = {}) {
  validateMask(mask);
  const { rows, outCols: cols } = plan;
  const shift = 10 * Math.log10(plan.binHz / mask.binHz);
  const fLo = mask.points[0].f, fHi = mask.points[mask.points.length - 1].f;
  const thr = new Float64Array(cols);
  for (let c = 0; c < cols; c++) {
    const f = centerFreq + plan.freqLo + (c + 0.5) * plan.colHz;
    thr[c] = f < fLo || f > fHi ? Infinity : maskAt(mask.points, f) + shift;
  }
  const parent = new Int32Array(rows * cols).fill(-1); // -1: not above the mask
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (!(data[i] > thr[c])) continue;
      parent[i] = i;
      if (c > 0 && parent[i - 1] >= 0) union(i, i - 1);
      if (r > 0 && parent[i - cols] >= 0) union(i, i - cols);
      else if (r > 1 && parent[i - 2 * cols] >= 0) union(i, i - 2 * cols); // bridge a one-row gap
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
  return { events: events.slice(0, MAX_EVENTS), truncated: events.length > MAX_EVENTS, total: events.length };
}

module.exports = { maskAt, findEvents, validateMask, MAX_EVENTS };
