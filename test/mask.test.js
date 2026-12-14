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
  const mask = { points: [{ f: 1000 - 40, db: -70 }, { f: 1000 + 40, db: -70 }], binHz: 10 };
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
  const mask = { points: [{ f: -20, db: -70 }, { f: 20, db: -70 }], binHz: 10 };
  const data = new Float32Array(16).fill(-100);
  assert.deepStrictEqual(findEvents(data, plan, 0, mask).events, []);
  data[5] = -10;
  assert.strictEqual(findEvents(data, plan, 0, mask).events.length, 0, 'one cell is below minCells = 2');
  assert.strictEqual(findEvents(data, plan, 0, mask, { minCells: 1 }).events.length, 1);
});
