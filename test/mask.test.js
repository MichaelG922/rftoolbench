'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { maskAt, findEvents } = require('../src/dsp/mask');
const { describe, workerView } = require('../src/iq/formats');
const { Pool } = require('../src/dsp/pool');
const { ViewerSession } = require('../src/session');
const { tmpdir, tones, encode } = require('./fixtures');

test('mask interpolation is linear between points and flat beyond them', () => {
  const pts = [{ f: 100, db: -80 }, { f: 200, db: -60 }, { f: 400, db: -60 }];
  assert.strictEqual(maskAt(pts, 50), -80);
  assert.strictEqual(maskAt(pts, 150), -70);
  assert.strictEqual(maskAt(pts, 300), -60);
  assert.strictEqual(maskAt(pts, 999), -60);
  assert.strictEqual(maskAt([], 1), Infinity);
});

test('findEvents: connected regions above the mask, a one-row gap bridged, RBW shift applied', () => {
  const rows = 10, cols = 8;
  const plan = { rows, outCols: cols, binHz: 10, colHz: 10, freqLo: -40, t0: 0, t1: 1 };
  const data = new Float32Array(rows * cols).fill(-100);
  for (const r of [1, 2, 4]) data[r * cols + 2] = data[r * cols + 3] = -50; // rows 1-2, gap at 3, row 4: one event
  data[8 * cols + 6] = -40; data[9 * cols + 6] = -40; // a second one
  data[5 * cols + 0] = -95; // below the mask
  const mask = { points: [{ f: 1000 - 40, db: -70 }, { f: 1000 + 40, db: -70 }], binHz: 10, basis: 'peak' };
  const { events } = findEvents(data, plan, 1000, mask);
  assert.strictEqual(events.length, 2);
  assert.deepStrictEqual([events[0].t0, events[0].t1, events[0].f0, events[0].f1], [0.1, 0.5, 980, 1000]);
  assert.strictEqual(events[0].excessDb, 20);
  assert.strictEqual(events[1].f0, 1020);
  // the same data at 10x the mask's bin width: the mask moves up 10 dB, -50 is then only 10 above it
  const coarse = findEvents(data, { ...plan, binHz: 100 }, 1000, { ...mask, binHz: 10 });
  assert.strictEqual(coarse.events[0].excessDb, 10);
});

test('maskScan over a recording finds bursts above a learned-style mask and nothing in the quiet part', async (t) => {
  const FS = 1e6, N = 1 << 19;
  const iq = tones(N, FS, [{ f: 200e3, amp: 0.2 }]);
  const burst = (a, b) => [a * N, b * N];
  const on = [burst(0.30, 0.35), burst(0.70, 0.72)];
  const RAMP = 4000; // raised-cosine edges, as a transmitter keys up: a hard on/off would splatter across the band
  for (let s = 0; s < N; s++) {
    let g = 0;
    for (const [a, b] of on) if (s >= a && s < b) g = Math.min(1, (s - a) / RAMP, (b - s) / RAMP);
    const w = 0.5 - 0.5 * Math.cos(Math.PI * g);
    iq[2 * s] *= w; iq[2 * s + 1] *= w;
  }
  for (let s = 0; s < 2 * N; s++) iq[s] += (Math.sin(s * 12.9898) * 43758.5453 % 1) * 1e-4; // a little deterministic noise
  const dir = tmpdir();
  const p = path.join(dir, 'bursts_1Msps.cf32');
  fs.writeFileSync(p, encode(iq, 'cf32_le'));
  const desc = describe(p);
  const pool = new Pool(3);
  t.after(() => pool.dispose());
  const posted = [];
  const s = new ViewerSession(pool, () => desc, (m) => posted.push(m), { maxFft: () => 262144, settings: () => ({}), handlers: {} });
  await s.handle({ type: 'maskScan', reqId: 1, window: 'hann', mask: { binHz: FS / 1024, points: [{ f: -5e5, db: -60 }, { f: 5e5, db: -60 }] } });
  const r = posted.find((m) => m.type === 'maskScanResult');
  assert.ok(r && !r.cancelled, 'result');
  assert.strictEqual(r.events.length, 2, JSON.stringify(r.events.map((e) => [e.t0, e.t1, e.f0, e.f1])));
  const dur = N / FS;
  for (const [i, [a, b]] of on.entries()) {
    const e = r.events[i];
    assert.ok(Math.abs(e.t0 - a / FS) <= 2 * r.plan.rowDt + RAMP / FS && Math.abs(e.t1 - b / FS) <= 2 * r.plan.rowDt + RAMP / FS, `event ${i}: ${e.t0}-${e.t1} vs ${a / FS}-${b / FS}`);
    assert.ok(e.f0 <= 200e3 && e.f1 >= 200e3 && e.f1 - e.f0 < 20e3, `event ${i} freq ${e.f0}-${e.f1}`);
  }
  assert.ok(r.plan.detail === 'full' && r.events.every((e) => e.t1 <= dur));
  s.dispose();
});

test('validateMask names the problem', () => {
  const { validateMask } = require('../src/dsp/mask');
  const pts = [{ f: 1, db: -60 }, { f: 2, db: -50 }];
  assert.doesNotThrow(() => validateMask({ binHz: 10, points: pts }));
  assert.throws(() => validateMask(null), /no mask/);
  assert.throws(() => validateMask({ binHz: 0, points: pts }), /bin width/);
  assert.throws(() => validateMask({ binHz: 10, points: [pts[0]] }), /two points/);
  assert.throws(() => validateMask({ binHz: 10, points: [pts[1], pts[0]] }), /frequency order/);
  assert.throws(() => validateMask({ binHz: 10, points: [pts[0], { f: 3, db: NaN }] }), /point 2 is not a number/);
});

test('findEvents: minCells drops single-cell specks; nothing above the mask gives no events', () => {
  const plan = { rows: 4, outCols: 4, binHz: 10, colHz: 10, freqLo: -20, t0: 0, t1: 4 };
  const mask = { points: [{ f: -20, db: -70 }, { f: 20, db: -70 }], binHz: 10, basis: 'peak' };
  const data = new Float32Array(16).fill(-100);
  assert.deepStrictEqual(findEvents(data, plan, 0, mask).events, []);
  data[5] = -10;
  assert.strictEqual(findEvents(data, plan, 0, mask).events.length, 0, 'one cell is below minCells = 2');
  assert.strictEqual(findEvents(data, plan, 0, mask, { minCells: 1 }).events.length, 1);
});

// #14: a flat line set against the averaged trace flooded the scan with noise peaks
test('findEvents: a flat (mean-based) mask is raised to where noise peaks in the scan\'s cells', () => {
  const { noisePeakDb } = require('../src/dsp/mask');
  const rows = 500, cols = 400, plan = { rows, outCols: cols, binHz: 10, colHz: 10, freqLo: -2000, t0: 0, t1: 1, frames: 1, pool: 1 };
  let seed = 7;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed + 0.5) / 2 ** 32; };
  const data = new Float32Array(rows * cols);
  for (let k = 0; k < data.length; k++) data[k] = -80 + 10 * Math.log10(-Math.log(rnd())); // a bin's power: exponential, mean -80
  // a burst 15 dB over the noise mean, 20 columns x 50 rows
  for (let r = 200; r < 250; r++) for (let c = 100; c < 120; c++) data[r * cols + c] = -80 + 15 + 10 * Math.log10(-Math.log(rnd()) + 0.3);
  const flat = { points: [{ f: -2000, db: -74 }, { f: 2000, db: -74 }], binHz: 10 }; // the mean + 6 dB
  const plain = findEvents(data, plan, 0, { ...flat, basis: 'peak' }); // as if a peak line
  assert.ok(plain.total > 300, `as a peak line, noise floods it: ${plain.total}`);
  assert.strictEqual(plain.raisedDb, 0);
  const r = findEvents(data, plan, 0, { ...flat, basis: 'mean' });
  assert.ok(r.raisedDb > 8 && r.raisedDb < 11, `${r.raisedDb}`);
  assert.strictEqual(r.total, 1, `only the burst: ${JSON.stringify(r.events.map((e) => [e.t0, e.f0, e.cells]))}`);
  assert.deepStrictEqual([r.events[0].t0, r.events[0].f0 >= -1000 && r.events[0].f1 <= -780], [0.4, true]);
  // more frames or pooled bins per cell: noise peaks higher, the raise with it
  assert.ok(noisePeakDb(1e6, 64) > noisePeakDb(1e6, 1) + 1);
  // about one noise event a scan, whatever its size and cells: pure noise against flat lines, raised
  for (const [R, C, per] of [[300, 300, 1], [1000, 1000, 1], [400, 400, 16]]) {
    let events = 0;
    for (let trial = 0; trial < 3; trial++) {
      const d = new Float32Array(R * C);
      for (let k = 0; k < d.length; k++) { let m = 0; for (let j = 0; j < per; j++) m = Math.max(m, -Math.log(rnd())); d[k] = -80 + 10 * Math.log10(m); }
      events += findEvents(d, { rows: R, outCols: C, binHz: 10, colHz: 10, freqLo: -5 * C, t0: 0, t1: R * 1e-3, frames: per, pool: 1 }, 0,
        { points: [{ f: -5 * C, db: -80 }, { f: 5 * C, db: -80 }], binHz: 10, basis: 'mean' }).total; // margin 0
    }
    assert.ok(events <= 6, `${R} x ${C}, ${per} per cell: ${events} noise events in 3 scans`);
  }
});

test('basisOf: Flat masks (and two-point level ones saved before basis) are mean-based; learned ones peak', () => {
  const { basisOf } = require('../src/dsp/mask');
  const two = [{ f: 0, db: -70 }, { f: 1, db: -70 }];
  assert.strictEqual(basisOf({ points: two }), 'mean');
  assert.strictEqual(basisOf({ points: two, basis: 'peak' }), 'peak');
  assert.strictEqual(basisOf({ points: [{ f: 0, db: -70 }, { f: 1, db: -69 }] }), 'peak');
  assert.strictEqual(basisOf({ points: [...two, { f: 2, db: -70 }] }), 'peak');
  assert.strictEqual(basisOf({ points: [...two, { f: 2, db: -60 }], basis: 'mean' }), 'mean'); // a Flat one edited
});

test('findEvents: cells within 3 columns and 10 ms (2 to 64 rows) join one event', () => {
  const ev = (cells, rows, t1, cols = 40) => {
    const plan = { rows, outCols: cols, binHz: 10, colHz: 10, freqLo: -200, t0: 0, t1 };
    const data = new Float32Array(rows * cols).fill(-100);
    for (const [r, c] of cells) { data[r * cols + c] = -50; data[r * cols + c + 1] = -50; } // pairs: minCells 2
    return findEvents(data, plan, 0, { points: [{ f: -200, db: -70 }, { f: 200, db: -70 }], binHz: 10, basis: 'peak' }).events.length;
  };
  // across: 3 columns apart joins (cols 5-6 and 9-10: a gap of 2 empty columns), 4 does not
  assert.strictEqual(ev([[5, 5], [5, 9]], 100, 0.1), 1);
  assert.strictEqual(ev([[5, 5], [5, 10]], 100, 0.1), 2);
  // down, 1 ms rows: 10 rows joins, 11 does not
  assert.strictEqual(ev([[5, 5], [15, 5]], 1000, 1), 1);
  assert.strictEqual(ev([[5, 5], [16, 5]], 1000, 1), 2);
  // 0.5 s rows: 2 rows at least; 0.01 ms rows: 64 at most
  assert.strictEqual(ev([[5, 5], [7, 5]], 20, 10), 1);
  assert.strictEqual(ev([[5, 5], [8, 5]], 20, 10), 2);
  assert.strictEqual(ev([[5, 5], [69, 5]], 4000, 0.04), 1);
  assert.strictEqual(ev([[5, 5], [70, 5]], 4000, 0.04), 2);
  // a diagonal chain joins; reach is to each column's latest cell, which keeps the older ones joined
  assert.strictEqual(ev([[0, 0], [3, 3], [6, 6], [9, 9], [12, 12]], 100, 0.1), 1);
});

test('Find new energy on the README example: Flat and a learned mask give about one event per signal (#14)', { timeout: 120000 }, () => {
  const synth = require('../src/synth');
  const { SampleReader } = require('../src/iq/reader');
  const { planView, computeRows } = require('../src/dsp/spectrogram');
  const dir = tmpdir(), base = path.join(dir, 'example');
  synth.writeRecording(synth.EXAMPLE, base);
  const d = describe(`${base}.sigmf-meta`), view = workerView(d), reader = new SampleReader(view);
  try {
    const fs_ = d.sampleRate, fc = d.centerFreq, dur = d.sampleCount / fs_;
    const rowsOf = (p) => computeRows(reader, view, p, Array.from({ length: p.rows }, (_, r) => r));
    const scan = (mask) => { // as session.maskScan
      const n = Math.max(64, 2 ** Math.round(Math.log2(fs_ / mask.binHz)));
      const plan = planView(view, { t0: 0, t1: dur, f0: -fs_ / 2, f1: fs_ / 2, rows: Math.min(4000, Math.floor(d.sampleCount / n)), cols: 2048, fftSize: n, window: 'hann', detail: 'full' }, 65536);
      return findEvents(rowsOf(plan).peak, plan, fc, mask);
    };
    // each signal of the recipe -> the events over it
    const over = (events, s) => events.filter((e) => e.t1 > s.start && e.t0 < s.start + s.duration && e.f1 > fc + s.lo && e.f0 < fc + s.hi);
    const sig = (type) => {
      const s = synth.EXAMPLE.signals.find((x) => x.type === type);
      const half = { tone: 2e3, psk: 35e3, fsk: 20e3, qam: 18e3, ook: 3e3, noise: 21e3 }[type];
      return type === 'chirp' ? { ...s, lo: -455e3, hi: -345e3 } : { ...s, lo: s.frequency - half, hi: s.frequency + half };
    };
    // Flat: the mean spectrum's median + 6 dB
    const p = planView(view, { t0: 0, t1: dur, f0: -fs_ / 2, f1: fs_ / 2, rows: 400, cols: 1024, fftSize: 1024, window: 'hann', detail: 'full' }, 65536);
    const { mean } = rowsOf(p), avg = new Float64Array(p.outCols);
    for (let r = 0; r < p.rows; r++) for (let c = 0; c < p.outCols; c++) avg[c] += 10 ** (mean[r * p.outCols + c] / 10);
    const level = Array.from(avg, (v) => 10 * Math.log10(v / p.rows)).sort((a, b) => a - b)[p.outCols >> 1] + 6;
    const flat = scan({ points: [{ f: fc - fs_ / 2, db: level }, { f: fc + fs_ / 2, db: level }], binHz: p.binHz, basis: 'mean' });
    assert.ok(flat.total <= 30, `Flat: ${flat.total} events`);
    // none is noise alone: every event lies over one of the signals
    const signals = synth.EXAMPLE.signals.map((x) => sig(x.type));
    for (const e of flat.events) assert.ok(signals.some((s) => over([e], s).length), `a noise event: ${JSON.stringify([e.t0, e.t1, e.f0 - fc, e.f1 - fc])}`);
    assert.ok(over(flat.events, sig('noise')).length >= 1, 'the 10 dB noise burst, at least in part');
    // a flat mask saved before masks had a basis is read as one
    const legacy = scan({ points: [{ f: fc - fs_ / 2, db: level }, { f: fc + fs_ / 2, db: level }], binHz: p.binHz });
    assert.deepStrictEqual([legacy.total, legacy.raisedDb], [flat.total, flat.raisedDb]);
    for (const type of ['tone', 'psk', 'qam', 'ook', 'chirp']) assert.strictEqual(over(flat.events, sig(type)).filter((e) => e.cells > 20).length, 1, `Flat, ${type}`);
    // learned from a quiet 5-85 ms stretch
    const q = planView(view, { t0: 0.005, t1: 0.085, f0: -fs_ / 2, f1: fs_ / 2, rows: 600, cols: 1400, fftSize: 'auto', window: 'hann', detail: 'auto' }, 65536);
    const { peak } = rowsOf(q), top = new Float64Array(q.outCols).fill(-Infinity);
    for (let r = 0; r < q.rows; r++) for (let c = 0; c < q.outCols; c++) top[c] = Math.max(top[c], peak[r * q.outCols + c]);
    const points = Array.from(top, (v, c) => ({ f: fc + q.freqLo + (c + 0.5) * q.colHz, db: v + 6 }));
    const learned = scan({ points, binHz: q.binHz });
    assert.ok(learned.total <= 12, `learned: ${learned.total} events`);
    for (const type of ['psk', 'qam', 'ook', 'chirp', 'noise']) assert.strictEqual(over(learned.events, sig(type)).length, 1, `learned, ${type}: ${JSON.stringify(over(learned.events, sig(type)).map((e) => [e.t0, e.f0 - fc, e.cells]))}`);
    // FSK: its two tones, nothing between them over the mask
    assert.ok(over(learned.events, sig('fsk')).length <= 2);
  } finally { reader.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
