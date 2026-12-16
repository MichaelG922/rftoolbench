'use strict';
// The worker pool's bookkeeping: channels, analyses, a worker dying mid-job, and shutting down with work in flight.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Pool } = require('../src/dsp/pool');
const { planView } = require('../src/dsp/spectrogram');
const { describe, workerView } = require('../src/iq/formats');
const { tmpdir, tones, encode } = require('./fixtures');

const FS = 1e6;

function recording(n = 1 << 18) {
  const p = path.join(tmpdir(), 'pool_1Msps.cf32');
  fs.writeFileSync(p, encode(tones(n, FS, [{ f: 100e3, amp: 0.5 }]), 'cf32_le'));
  return describe(p);
}

test('channels are reused after release, and there is a limit', (t) => {
  const pool = new Pool(1);
  t.after(() => pool.dispose());
  const a = pool.allocChannel(), b = pool.allocChannel();
  assert.notStrictEqual(a, b);
  const g = pool.generation(a);
  pool.releaseChannel(a);
  assert.strictEqual(pool.generation(a), g + 1, 'releasing cancels whatever the channel was doing');
  assert.strictEqual(pool.allocChannel(), a);
  let more = 0;
  assert.throws(() => { for (;;) { pool.allocChannel(); more++; } }, /too many open viewers/);
  assert.strictEqual(more, 254, '256 channels in all');
  assert.strictEqual(pool.workers.length, 0, 'no threads until there is work');
});

test('analyses and spectrum lines run on the pool and return their results', async (t) => {
  const d = recording();
  const pool = new Pool(2);
  t.after(() => pool.dispose());
  const m = await pool.analyse('measure', workerView(d), { t0: 0, t1: 0.2, f0: 90e3, f1: 110e3 });
  assert.ok(Math.abs(m.channelPowerDb - 20 * Math.log10(0.5)) < 0.3, `channel power ${m.channelPowerDb}`);
  const td = await pool.analyse('timedomain', workerView(d), { t0: 0, t1: 0.1, f0: 90e3, f1: 110e3, focus: null });
  assert.ok(td.power.db instanceof Float32Array && td.iq.n > 0);
  const s = await pool.spectrum(workerView(d), { t: 0.1, integ: 0.01, f0: -5e5, f1: 5e5, cols: 256, fftSize: 'auto' }, 262144);
  assert.strictEqual(s.mean.length, s.plan.outCols);
});

test('a job that throws in the worker is rejected with its message, and the pool carries on', async (t) => {
  const d = recording();
  const pool = new Pool(1);
  t.after(() => pool.dispose());
  await assert.rejects(pool.analyse('measure', { ...workerView(d), dataPath: '/no/such/file.cf32' }, { t0: 0, t1: 0.1, f0: 0, f1: 1e3 }), /ENOENT/);
  const m = await pool.analyse('measure', workerView(d), { t0: 0, t1: 0.1, f0: 90e3, f1: 110e3 });
  assert.ok(Number.isFinite(m.channelPowerDb));
});

test('a worker that dies mid-job: its job is rejected, a replacement starts, later work succeeds', async (t) => {
  const d = recording(1 << 20);
  const pool = new Pool(2);
  t.after(() => pool.dispose());
  const ch = pool.allocChannel();
  const plan = planView(d, { t0: 0, t1: d.sampleCount / FS, f0: -5e5, f1: 5e5, rows: 2000, cols: 512, fftSize: 4096, detail: 'full' });
  const view = pool.runView(workerView(d), plan, ch, () => {});
  await new Promise((r) => setTimeout(r, 50));
  const busy = [...pool.pending.values()][0];
  assert.ok(busy, 'a chunk is running');
  await busy.worker.terminate(); // as if it had crashed
  await assert.rejects(view, /worker failed/);
  assert.strictEqual(pool.workers.length, 2, 'the dead worker was replaced');
  assert.ok(!pool.workers.includes(busy.worker));
  const small = planView(d, { t0: 0, t1: 0.1, f0: -5e5, f1: 5e5, rows: 20, cols: 256 });
  let rows = 0;
  assert.strictEqual(await pool.runView(workerView(d), small, pool.allocChannel(), (r) => { rows += r.length; }), true);
  assert.strictEqual(rows, 20);
});

test('dispose settles queued and running work instead of leaving it hanging', async () => {
  const d = recording(1 << 20);
  const pool = new Pool(1);
  const plan = planView(d, { t0: 0, t1: d.sampleCount / FS, f0: -5e5, f1: 5e5, rows: 500, cols: 512, fftSize: 8192, detail: 'full' });
  const view = pool.runView(workerView(d), plan, pool.allocChannel(), () => {});
  await new Promise((r) => setTimeout(r, 30));
  pool.dispose();
  assert.strictEqual(await view, false, 'the view reports itself superseded');
  assert.deepStrictEqual(await pool.run({ type: 'spectrum' }), { cancelled: true }, 'a disposed pool takes no new work');
  assert.strictEqual(pool.workers.length, 0);
});

test('cancel: queued jobs on the channel resolve cancelled at once, other channels and new jobs run', async (t) => {
  const pool = new Pool(1);
  t.after(() => pool.dispose());
  const d = recording(), view = workerView(d), ch = pool.allocChannel();
  const req = { t0: 0, t1: 0.25, f0: -5e5, f1: 5e5, cols: 100, fftSize: 256, window: 'hann', lo: -120, hi: 0, levels: 20, maxFft: 4096, part: 0, of: 1 };
  const g1 = pool.cancel(ch);
  const first = pool.analyse('persist', view, req, { channel: ch, generation: g1 }); // takes the only worker
  const queued = pool.analyse('persist', view, req, { channel: ch, generation: g1 }); // waits behind it
  const other = pool.analyse('measure', view, { t0: 0, t1: 0.1, f0: 90e3, f1: 110e3 }); // no channel: never cancelled
  const g2 = pool.cancel(ch);
  assert.strictEqual(g2, g1 + 1);
  assert.strictEqual(await queued, undefined, 'the queued job was dropped');
  await first; // finished or stopped part way: either way it settles
  assert.ok(await other, 'a job on no channel still ran');
  const fresh = await pool.analyse('persist', view, req, { channel: ch, generation: g2 });
  assert.ok(fresh && fresh.frames > 0, 'the new generation runs');
});
