'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { fft, windowFor } = require('../src/dsp/fft');
const { planView, computeRows, computeSpectrum, rowPasses } = require('../src/dsp/spectrogram');
const { Pool } = require('../src/dsp/pool');
const { SampleReader } = require('../src/iq/reader');
const { describe, workerView } = require('../src/iq/formats');
const { tmpdir, tones, encode } = require('./fixtures');

test('fft matches a direct DFT', () => {
  for (const n of [2, 8, 64, 512]) {
    const re = new Float64Array(n), im = new Float64Array(n);
    for (let i = 0; i < n; i++) { re[i] = Math.sin(i * 1.3) + 0.2 * i; im[i] = Math.cos(i * 0.7); }
    const xr = Float64Array.from(re), xi = Float64Array.from(im);
    fft(re, im);
    for (let k = 0; k < n; k++) {
      let sr = 0, si = 0;
      for (let t = 0; t < n; t++) {
        const a = (-2 * Math.PI * k * t) / n;
        sr += xr[t] * Math.cos(a) - xi[t] * Math.sin(a);
        si += xr[t] * Math.sin(a) + xi[t] * Math.cos(a);
      }
      assert.ok(Math.abs(sr - re[k]) < 1e-9 * n && Math.abs(si - im[k]) < 1e-9 * n, `n=${n} k=${k}`);
    }
  }
});

function makeRecording(fsHz, n, list, code = 'cf32_le') {
  const dir = tmpdir();
  const p = path.join(dir, 'tone.sigmf-data');
  fs.writeFileSync(p, encode(tones(n, fsHz, list), code));
  fs.writeFileSync(path.join(dir, 'tone.sigmf-meta'), JSON.stringify({
    global: { 'core:datatype': code, 'core:sample_rate': fsHz }, captures: [{ 'core:sample_start': 0, 'core:frequency': 100e6 }],
  }));
  return describe(p);
}

function argmax(a, from, len) {
  let best = from;
  for (let i = from; i < from + len; i++) if (a[i] > a[best]) best = i;
  return best - from;
}

test('a full-scale bin-centred tone reads 0 dBFS in the column holding its frequency', () => {
  const fsHz = 1e6, f = 250e3 - 1e6 / 1024 * 7; // on a bin centre at n = 1024
  const d = makeRecording(fsHz, 1 << 16, [{ f, amp: 1 }]);
  const p = planView(d, { t0: 0, t1: d.sampleCount / fsHz, f0: -fsHz / 2, f1: fsHz / 2, rows: 4, cols: 512, fftSize: 1024 });
  assert.strictEqual(p.fftSize, 1024);
  const reader = new SampleReader(workerView(d));
  const { mean, peak } = computeRows(reader, workerView(d), p, [...Array(p.rows).keys()]);
  for (let r = 0; r < p.rows; r++) {
    const c = argmax(mean, r * p.outCols, p.outCols);
    const lo = p.freqLo + c * p.colHz;
    assert.ok(f >= lo && f < lo + p.colHz, `tone ${f} not in column ${c} [${lo}, ${lo + p.colHz})`);
    assert.ok(Math.abs(mean[r * p.outCols + c]) < 0.01, `peak ${mean[r * p.outCols + c]} dBFS`);
    assert.ok(peak[r * p.outCols + c] >= mean[r * p.outCols + c] - 1e-6);
  }
  reader.close();
});

test('auto FFT size follows the frequency zoom and negative frequencies land left of centre', () => {
  const fsHz = 2e6, f = -312.5e3;
  const d = makeRecording(fsHz, 1 << 18, [{ f, amp: 0.5 }], 'ci16_le');
  const wide = planView(d, { t0: 0, t1: 0.1, f0: -1e6, f1: 1e6, rows: 10, cols: 1000 });
  const narrow = planView(d, { t0: 0, t1: 0.1, f0: -320e3, f1: -305e3, rows: 10, cols: 1000 });
  assert.strictEqual(wide.fftSize, 512);
  assert.ok(wide.outCols <= 1000);
  assert.ok(narrow.fftSize >= 65536, `narrow ${narrow.fftSize}`);
  const reader = new SampleReader(workerView(d));
  const { mean } = computeRows(reader, workerView(d), narrow, [0]);
  const c = argmax(mean, 0, narrow.outCols);
  const centre = narrow.freqLo + (c + 0.5) * narrow.colHz;
  assert.ok(Math.abs(centre - f) <= narrow.colHz, `found ${centre}`);
  assert.ok(Math.abs(mean[c] - 20 * Math.log10(0.5)) < 1.5, `level ${mean[c]}`);
  reader.close();
});

test('a burst shows in the rows covering its time span only', () => {
  const fsHz = 1e6, n = 1 << 17;
  const iq = tones(n, fsHz, [{ f: 100e3, amp: 1 }]);
  for (let t = 0; t < n; t++) if (t < n / 2 || t >= (3 * n) / 4) { iq[2 * t] = 0; iq[2 * t + 1] = 0; }
  const dir = tmpdir();
  const p = path.join(dir, 'burst_1Msps.cf32');
  fs.writeFileSync(p, encode(iq, 'cf32_le'));
  const d = describe(p);
  assert.strictEqual(d.sampleRate, 1e6);
  const plan = planView(d, { t0: 0, t1: n / fsHz, f0: -5e5, f1: 5e5, rows: 8, cols: 256, fftSize: 256 });
  const reader = new SampleReader(workerView(d));
  const { mean } = computeRows(reader, workerView(d), plan, [...Array(8).keys()]);
  const rowMax = [...Array(8).keys()].map((r) => Math.max(...mean.subarray(r * plan.outCols, (r + 1) * plan.outCols)));
  assert.deepStrictEqual(rowMax.map((v) => v > -20), [false, false, false, false, true, true, false, false]);
  reader.close();
});

test('spectrum line at a time inside the burst', () => {
  const fsHz = 1e6;
  const d = makeRecording(fsHz, 1 << 15, [{ f: -100e3, amp: 1 }]);
  const reader = new SampleReader(workerView(d));
  const { plan, mean } = computeSpectrum(reader, workerView(d), { t: 0.01, integ: 0.005, f0: -5e5, f1: 5e5, cols: 512, fftSize: 'auto' });
  const c = argmax(mean, 0, plan.outCols);
  assert.ok(Math.abs(plan.freqLo + (c + 0.5) * plan.colHz + 100e3) <= plan.colHz);
  assert.ok(plan.frames > 1);
  reader.close();
});

test('pool streams every row of a view and cancels superseded views', async (t) => {
  const fsHz = 1e6;
  const d = makeRecording(fsHz, 1 << 18, [{ f: 50e3, amp: 1 }]);
  const pool = new Pool(3);
  t.after(() => pool.dispose());
  const ch = pool.allocChannel();
  const plan = planView(d, { t0: 0, t1: d.sampleCount / fsHz, f0: -5e5, f1: 5e5, rows: 50, cols: 400 });
  const seen = new Set();
  const ok = await pool.runView(workerView(d), plan, ch, (rows, mean) => {
    assert.strictEqual(mean.length, rows.length * plan.outCols);
    for (const r of rows) { assert.ok(!seen.has(r)); seen.add(r); }
  });
  assert.ok(ok);
  assert.strictEqual(seen.size, 50);
  const big = planView(d, { t0: 0, t1: d.sampleCount / fsHz, f0: -5e5, f1: 5e5, rows: 2000, cols: 400, fftSize: 4096, detail: 'full' });
  const first = pool.runView(workerView(d), big, ch, () => {});
  const second = pool.runView(workerView(d), plan, ch, () => {});
  assert.strictEqual(await first, false);
  assert.strictEqual(await second, true);
});

test('row passes cover every row once, coarse first', () => {
  const passes = rowPasses(200);
  assert.deepStrictEqual(passes[0], [0, 64, 128, 192]);
  assert.deepStrictEqual(passes[1].slice(0, 3), [16, 32, 48]);
  const all = passes.flat().sort((a, b) => a - b);
  assert.deepStrictEqual(all, [...Array(200).keys()]);
});

test('a fixed FFT larger than the view is max-pooled to at most one column per pixel, keeping a narrow tone', () => {
  const fsHz = 1e6, f = 123e3;
  const d = makeRecording(fsHz, 1 << 16, [{ f, amp: 1 }]);
  const p = planView(d, { t0: 0, t1: 0.05, f0: -5e5, f1: 5e5, rows: 2, cols: 300, fftSize: 8192 });
  assert.ok(p.pool > 1 && p.outCols <= 300, `pool ${p.pool} cols ${p.outCols}`);
  const reader = new SampleReader(workerView(d));
  const { mean } = computeRows(reader, workerView(d), p, [0]);
  const c = argmax(mean, 0, p.outCols);
  assert.ok(f >= p.freqLo + c * p.colHz && f < p.freqLo + (c + 1) * p.colHz);
  assert.ok(mean[c] > -1, `pooled peak ${mean[c]}`);
  reader.close();
});

test('window sums', () => {
  assert.strictEqual(windowFor('rect', 16).sum, 16);
  assert.ok(Math.abs(windowFor('hann', 1024).sum - 512) < 1e-9);
});

test('planView: odd FFT sizes and settings are rounded to powers of two; rows, cols and the time span are clamped', () => {
  const d = { sampleRate: 1e6, sampleCount: 1e6 };
  assert.strictEqual(planView(d, { t0: 0, t1: 1, f0: -5e5, f1: 5e5, rows: 10, cols: 500, fftSize: 1000 }).fftSize, 512);
  assert.strictEqual(planView(d, { t0: 0, t1: 1, f0: -5e5, f1: 5e5, rows: 10, cols: 500, fftSize: '3000' }).fftSize, 2048);
  assert.strictEqual(planView(d, { t0: 0, t1: 1, f0: -10, f1: 10, rows: 10, cols: 500 }, 100000).fftSize, 65536, 'auto, capped at a non-power-of-two setting');
  assert.strictEqual(planView(d, { t0: 0, t1: 1, f0: -5e5, f1: 5e5, rows: 10, cols: 500, fftSize: 16 }).fftSize, 64, 'at least 64');
  const p = planView(d, { t0: -5, t1: 99, f0: -9e9, f1: 9e9, rows: 1e6, cols: 3 });
  assert.deepStrictEqual([p.t0, p.t1, p.rows], [0, 1, 4096]);
  assert.ok(p.outCols >= 1 && p.outCols <= 16);
});

test('planView: auto detail is full for short views, sparse past the read budget', () => {
  const short = planView({ sampleRate: 1e6, sampleCount: 1e7 }, { t0: 0, t1: 10, f0: -5e5, f1: 5e5, rows: 100, cols: 512 });
  assert.strictEqual(short.detail, 'full');
  const long = planView({ sampleRate: 1e7, sampleCount: 6e8 }, { t0: 0, t1: 60, f0: -5e6, f1: 5e6, rows: 100, cols: 512 });
  assert.strictEqual(long.detail, 'sparse');
  assert.ok(long.frames <= 32 && long.framesInRow > long.frames);
  assert.strictEqual(planView({ sampleRate: 1e7, sampleCount: 6e8 }, { t0: 0, t1: 60, f0: -5e6, f1: 5e6, rows: 100, cols: 512, detail: 'full' }).detail, 'full');
});

test('every window has unit peak, is symmetric, and FFT sizes that are not powers of two are refused', () => {
  const { WINDOWS } = require('../src/dsp/fft');
  for (const name of WINDOWS) {
    const { w } = windowFor(name, 256);
    let max = 0;
    for (let i = 1; i < 256; i++) { assert.ok(Math.abs(w[i] - w[256 - i]) < 1e-12, `${name} periodic symmetry`); max = Math.max(max, w[i]); }
    assert.ok(Math.abs(max - 1) < 0.01, `${name} peak ${max}`);
  }
  assert.strictEqual(windowFor('hann', 64), windowFor('hann', 64), 'cached');
  assert.throws(() => windowFor('kaiser', 64), /unknown window/);
  assert.throws(() => fft(new Float64Array(12), new Float64Array(12)), /not a power of two/);
});

test('SampleReader shares a lock between readers without deadlocking', () => {
  const d = makeRecording(1e6, 1 << 12, [{ f: 1e3, amp: 1 }]);
  const lock = { array: new Int32Array(new SharedArrayBuffer(4)), index: 0 };
  const a = new SampleReader(workerView(d), lock), b = new SampleReader(workerView(d), lock);
  const x = a.read(100, 50), y = b.read(100, 50);
  assert.deepStrictEqual([...x], [...y]);
  assert.strictEqual(Atomics.load(lock.array, 0), 0, 'released after each read');
  a.close(); a.close(); b.close(); // closing twice is harmless
});

test('persistFrames counts every frame: a burst on a quarter of the time shows as two levels, not an average', () => {
  const { persistFrames } = require('../src/dsp/spectrogram');
  const fsHz = 1e6, n = 1 << 17, f = 250e3 - (1e6 / 256) * 7; // bin-centred at n = 256
  const iq = tones(n, fsHz, [{ f, amp: 1 }]);
  for (let t = 0; t < n; t++) if (t < n / 2 || t >= (3 * n) / 4) { iq[2 * t] = 0; iq[2 * t + 1] = 0; }
  const dir = tmpdir(), p = path.join(dir, 'pburst_1Msps.cf32');
  fs.writeFileSync(p, encode(iq, 'cf32_le'));
  const d = describe(p), view = workerView(d), reader = new SampleReader(view);
  const req = { t0: 0, t1: n / fsHz, f0: -5e5, f1: 5e5, cols: 256, fftSize: 256, window: 'hann', lo: -100, hi: 10, levels: 110 };
  const whole = persistFrames(reader, view, { ...req, part: 0, of: 1 });
  const cols = whole.plan.outCols, c = Math.round((f - whole.plan.freqLo) / whole.plan.colHz - 0.5);
  assert.strictEqual(whole.frames, n / 256);
  let sum = 0;
  for (let l = 0; l < 110; l++) sum += whole.hist[l * cols + c];
  assert.strictEqual(sum, n / 256, 'every frame counted once in the column');
  // the tone's frames sit at ~0 dBFS (level 10, 1 dB per level from +10 dBFS), the silent ones at the bottom
  const near0 = whole.hist[9 * cols + c] + whole.hist[10 * cols + c] + whole.hist[11 * cols + c];
  assert.ok(Math.abs(near0 - n / 1024) <= 2, `frames near 0 dBFS: ${near0}`);
  assert.ok(whole.hist[109 * cols + c] >= (3 * n) / 1024 - 2, 'silent frames at the bottom');
  // parts add up to the whole
  const parts = [0, 1, 2].map((part) => persistFrames(reader, view, { ...req, part, of: 3 }));
  assert.strictEqual(parts.reduce((t, r) => t + r.frames, 0), whole.frames);
  for (let k = 0; k < whole.hist.length; k++) assert.strictEqual(parts[0].hist[k] + parts[1].hist[k] + parts[2].hist[k], whole.hist[k]);
  reader.close();
});

test('persistFrames stops when cancelled, between reads', () => {
  const { persistFrames } = require('../src/dsp/spectrogram');
  const p = path.join(tmpdir(), 'cancel_1Msps.cf32');
  fs.writeFileSync(p, encode(tones(1 << 18, 1e6, [{ f: 1e5, amp: 0.5 }]), 'cf32_le'));
  const view = workerView(describe(p)), reader = new SampleReader(view);
  const req = { t0: 0, t1: 0.26, f0: -5e5, f1: 5e5, cols: 100, fftSize: 256, window: 'hann', lo: -120, hi: 0, levels: 20, part: 0, of: 1 };
  let checks = 0;
  assert.strictEqual(persistFrames(reader, view, req, 4096, () => ++checks > 2), null);
  assert.strictEqual(checks, 3, 'it stopped at the first check after cancelling');
  assert.ok(persistFrames(reader, view, req, 4096, () => false).frames > 0);
  reader.close();
});
