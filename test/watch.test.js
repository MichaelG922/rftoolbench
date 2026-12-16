'use strict';
// Auto-reload: the watcher reports settled changes (rewrites, atomic replacements, growth, files appearing), and the workers
// read the new file after closeFiles.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { RecordingWatcher, watchedPaths } = require('../src/watch');
const { Pool } = require('../src/dsp/pool');
const { describe, workerView } = require('../src/iq/formats');
const { tmpdir, tones, encode } = require('./fixtures');

const FAST = { intervalMs: 40, settleMs: 150, maxWaitMs: 600 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Resolves with the number of calls seen once `ms` has passed. */
function counter(paths, opts = FAST) {
  const c = { n: 0, at: [] };
  c.w = new RecordingWatcher(paths, () => { c.n++; c.at.push(Date.now()); }, opts);
  return c;
}

test('a rewrite is reported once, after it settles', async (t) => {
  const f = path.join(tmpdir(), 'a.cf32');
  fs.writeFileSync(f, Buffer.alloc(800));
  const c = counter([f]);
  t.after(() => c.w.dispose());
  await sleep(100);
  for (let k = 0; k < 4; k++) { fs.appendFileSync(f, Buffer.alloc(80)); await sleep(50); } // one burst of writes
  await sleep(500);
  assert.strictEqual(c.n, 1);
});

test('an atomic replacement (write elsewhere, rename over) is seen', async (t) => {
  const dir = tmpdir(), f = path.join(dir, 'b.cf32');
  fs.writeFileSync(f, Buffer.alloc(800));
  const c = counter([f]);
  t.after(() => c.w.dispose());
  await sleep(100);
  fs.writeFileSync(path.join(dir, 'tmp'), Buffer.alloc(800, 1)); // same size: only the inode and mtime change
  fs.renameSync(path.join(dir, 'tmp'), f);
  await sleep(500);
  assert.strictEqual(c.n, 1);
});

test('a file that keeps growing is reported at least every maxWaitMs', async (t) => {
  const f = path.join(tmpdir(), 'c.cf32');
  fs.writeFileSync(f, Buffer.alloc(8));
  const c = counter([f]);
  t.after(() => c.w.dispose());
  await sleep(100);
  const end = Date.now() + 1900;
  while (Date.now() < end) { fs.appendFileSync(f, Buffer.alloc(64)); await sleep(60); }
  await sleep(400);
  assert.ok(c.n >= 3, `${c.n} reports over ~1.9 s of growth`);
});

test('a missing file that appears is reported; dispose and setPaths stop watching', async (t) => {
  const dir = tmpdir(), meta = path.join(dir, 'x.cf32.meta.json'), other = path.join(dir, 'y');
  const c = counter([meta, null, meta]);
  t.after(() => c.w.dispose());
  assert.deepStrictEqual(c.w.paths, [meta], 'nulls and duplicates dropped');
  await sleep(100);
  fs.writeFileSync(meta, '{"sample_rate_hz": 1000}');
  await sleep(450);
  assert.strictEqual(c.n, 1);
  c.w.setPaths([other]);
  fs.writeFileSync(meta, '{"sample_rate_hz": 2000}');
  await sleep(450);
  assert.strictEqual(c.n, 1, 'no longer watched');
  fs.writeFileSync(other, 'x');
  await sleep(450);
  assert.strictEqual(c.n, 2);
  c.w.dispose();
  fs.writeFileSync(other, 'yy');
  await sleep(450);
  assert.strictEqual(c.n, 2, 'disposed');
});

test('watchedPaths: data, SigMF meta and sidecars', () => {
  assert.deepStrictEqual(watchedPaths({ dataPath: 'd', metaPath: 'm', sidecarPath: 's', sidecarWrite: 'w' }), ['d', 'm', 's', 'w']);
});

test('after closeFiles the workers read the replaced file, not the old one they had open', async (t) => {
  const pool = new Pool(1);
  t.after(() => pool.dispose());
  const dir = tmpdir(), f = path.join(dir, 'r_1Msps.cf32'), fs_ = 1e6, n = 1 << 15;
  const write = (freq) => { const tmp = path.join(dir, 'tmp'); fs.writeFileSync(tmp, encode(tones(n, fs_, [{ f: freq, amp: 0.5 }]), 'cf32_le')); fs.renameSync(tmp, f); };
  const peak = async () => {
    const r = await pool.analyse('measure', workerView(describe(f)), { t0: 0, t1: 0.03, f0: -5e5, f1: 5e5 });
    return r.peakFreq;
  };
  write(100e3);
  const a = await peak();
  write(-200e3); // replaced by rename: the worker's open handle still points at the old file
  const stale = await peak();
  pool.closeFiles(f);
  const fresh = await peak();
  assert.ok(Math.abs(a - 100e3) < 2e3, `first ${a}`);
  assert.ok(Math.abs(stale - 100e3) < 2e3, `without closeFiles the old file is read (${stale}): the reason closeFiles exists`);
  assert.ok(Math.abs(fresh + 200e3) < 2e3, `after closeFiles ${fresh}`);
});
