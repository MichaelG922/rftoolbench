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

test('mute: a change the extension made itself (a metadata save) does not reload again', async (t) => {
  const dir = tmpdir(), f = path.join(dir, 'a.cf32.meta.json');
  fs.writeFileSync(f, '{}');
  let n = 0;
  const w = new RecordingWatcher([f], () => n++, FAST);
  t.after(() => w.dispose());
  await sleep(100);
  fs.writeFileSync(f, '{"sample_rate_hz": 1000}');
  await sleep(60);
  w.mute(500);
  await sleep(700);
  assert.strictEqual(n, 0);
  fs.writeFileSync(f, '{"sample_rate_hz": 2000}');
  await sleep(500);
  assert.strictEqual(n, 1, 'later changes still count');
});

// ---- the editor's reload, through the vscode stand-in ----

function editorHarness(t) {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
  const { IqEditorProvider } = require('../src/editor');
  const pool = { closeFiles: () => {}, dispose: () => {} };
  const provider = new IqEditorProvider({ workspaceState: stubs.memento(), globalState: stubs.memento(), extensionUri: stub.vscode.Uri.file('/ext') }, pool);
  t.after(() => { for (const d of provider.documents) if (d.watcher) d.watcher.dispose(); uninstall(); });
  const session = () => { const s = { reloads: 0, failures: [], reload() { s.reloads++; }, reloadFailed(m) { s.failures.push(m); } }; return s; };
  return { stub, provider, session };
}

test('reload: metadata that vanishes keeps the old view (with a note) instead of a half-alive viewer', (t) => {
  const { provider, session } = editorHarness(t);
  const dir = tmpdir(), f = path.join(dir, 'nometa.cf32');
  fs.writeFileSync(f, encode(tones(1000, 1e6, [{ f: 1e3, amp: 0.5 }]), 'cf32_le'));
  fs.writeFileSync(`${f}.meta.json`, JSON.stringify({ sample_rate_hz: 1e6 }));
  const s = session(), document = { uri: { fsPath: f }, desc: describe(f), sessions: new Set([s]) };
  fs.rmSync(`${f}.meta.json`);
  provider.reloadDocument(document);
  assert.strictEqual(s.reloads, 0);
  assert.ok(/sample rate is no longer known/.test(s.failures[0]), s.failures[0]);
  assert.strictEqual(document.desc.sampleRate, 1e6, 'the old description is kept');
});

test('reload: an emptied file whose datatype was entered by hand is unreadable, not 0 samples', (t) => {
  const { provider, session } = editorHarness(t);
  const dir = tmpdir(), f = path.join(dir, 'capture.bin');
  fs.writeFileSync(f, Buffer.alloc(8000));
  const d = describe(f);
  const { parseDatatype } = require('../src/iq/datatypes');
  d.datatype = parseDatatype('cf32_le'); d.sources.datatype = 'entered'; d.sampleRate = 1e6; d.sources.sampleRate = 'entered';
  d.sampleCount = 1000; d.missing = [];
  const s = session(), document = { uri: { fsPath: f }, desc: d, sessions: new Set([s]) };
  fs.writeFileSync(f, Buffer.alloc(3));
  provider.reloadDocument(document);
  assert.strictEqual(s.reloads, 0);
  assert.ok(/no whole cf32_le samples/.test(s.failures[0]), s.failures[0]);
  fs.writeFileSync(f, Buffer.alloc(16000));
  provider.reloadDocument(document);
  assert.strictEqual(s.reloads, 1);
  assert.strictEqual(document.desc.sampleCount, 2000, 'the entered datatype carried over');
});

test('the autoReload setting applies to tabs already open', (t) => {
  const { stub, provider } = editorHarness(t);
  const dir = tmpdir(), f = path.join(dir, 'a_1Msps.cf32');
  fs.writeFileSync(f, Buffer.alloc(800));
  const document = { uri: { fsPath: f }, desc: describe(f), sessions: new Set() };
  provider.documents.add(document);
  stub.settings.autoReload = false;
  provider.autoReloadChanged();
  assert.ok(!document.watcher);
  stub.settings.autoReload = true;
  provider.autoReloadChanged();
  assert.ok(document.watcher, 'turned on: watched');
  stub.settings.autoReload = false;
  provider.autoReloadChanged();
  assert.strictEqual(document.watcher, null, 'turned off: no longer');
});
