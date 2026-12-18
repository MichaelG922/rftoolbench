'use strict';
// End to end: synthetic recordings -> the JS channelizer (src/extract.js on worker threads) -> the SigMF it writes, read back with
// the viewer's own reader and FFT.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { describe, workerView, writeSidecar } = require('../src/iq/formats');
const { SampleReader } = require('../src/iq/reader');
const { planView, computeRows } = require('../src/dsp/spectrogram');
const { runExtraction, runBatch, batchStem, jobCandidate, defaultStem, offsetDatetime } = require('../src/extract');
const { limitDenominator, resampleRatio, decimatingFilter } = require('../src/dsp/channelize');
const { tmpdir, tones, encode, wav } = require('./fixtures');


const FS = 2e6, N = 1 << 19; // 0.262 s
const WANTED = 205e3, OTHER = -300e3; // centre 100 MHz: the box is centred on 100.2 MHz, so WANTED lands at +5 kHz

/** Strongest column of the whole extracted recording -> {freq (baseband Hz), db}, plus the level at `probe` Hz. */
function spectrum(d, probe) {
  const p = planView(d, { t0: 0, t1: d.sampleCount / d.sampleRate, f0: -d.sampleRate / 2, f1: d.sampleRate / 2, rows: 1, cols: 1024, fftSize: 1024, detail: 'full' });
  const r = new SampleReader(workerView(d));
  const { mean } = computeRows(r, workerView(d), p, [0]);
  r.close();
  let best = 0;
  for (let c = 1; c < p.outCols; c++) if (mean[c] > mean[best]) best = c;
  const at = (f) => mean[Math.min(p.outCols - 1, Math.max(0, Math.floor((f - p.freqLo) / p.colHz)))];
  return { freq: p.freqLo + (best + 0.5) * p.colHz, db: mean[best], colHz: p.colHz, probe: probe === undefined ? null : at(probe), median: [...mean].sort((a, b) => a - b)[mean.length >> 1] };
}

const candidate = { frequency_hz: 100.2e6, bandwidth_hz: 25e3, start_time_s: 0.05, end_time_s: 0.2 };
const options = { bandwidth_margin: 2.0, output_rate: null, guard_s: 0 };

async function extract(src, opts = options, cand = candidate) {
  const d = describe(src);
  const out = path.join(path.dirname(src), 'out', defaultStem(d, cand));
  const progress = [];
  const done = await runExtraction({ desc: d, candidate: cand, options: opts, outputBase: out, onProgress: (p) => progress.push(p) });
  return { done, progress, x: describe(out + '.sigmf-meta') };
}

function recording(dir, name, code) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, encode(tones(N, FS, [{ f: WANTED, amp: 0.4 }, { f: OTHER, amp: 0.4 }]), code));
  writeSidecar(p + '.meta.json', { sample_rate_hz: FS, center_frequency_hz: 100e6, datetime: '2026-10-31T12:00:00Z' });
  return p;
}

test('cs16 selection -> narrowband SigMF at bandwidth x margin, tone at its offset, the other tone rejected', async () => {
  const { done, progress, x } = await extract(recording(tmpdir(), 'two_tones.cs16', 'ci16_le'));
  assert.strictEqual(done.decimation, 40); // 2 Msps / (25 kHz x 2)
  assert.strictEqual(x.sampleRate, 50e3);
  assert.strictEqual(x.centerFreq, 100.2e6);
  assert.strictEqual(x.datetime.slice(0, 23), '2026-10-31T12:00:00.050');
  assert.ok(Math.abs(x.sampleCount - 0.15 * 50e3) <= 1, `${x.sampleCount} samples`);
  assert.ok(progress.length >= 1 && progress[progress.length - 1] === 1);
  const s = spectrum(x);
  assert.ok(Math.abs(s.freq - 5e3) <= s.colHz, `tone at ${s.freq}`);
  assert.ok(Math.abs(s.db - 20 * Math.log10(0.4)) < 1.5, `tone level ${s.db}`);
  assert.ok(s.db - s.median > 60, `only ${s.db - s.median} dB above the rest (the -300 kHz tone leaked?)`);
});

test('exact output rate via the polyphase resampler', async () => {
  const { done, x } = await extract(recording(tmpdir(), 'two_tones.cf32', 'cf32_le'), { ...options, output_rate: 48000 });
  assert.strictEqual(x.sampleRate, 48000);
  assert.strictEqual(done.decimation, 40);
  const s = spectrum(x);
  assert.ok(Math.abs(s.freq - 5e3) <= s.colHz, `tone at ${s.freq}`);
});

test('an output rate under the bandwidth: the description says only the middle was kept', async () => {
  const src = recording(tmpdir(), 'two_tones.cf32', 'cf32_le');
  const cut = await extract(src, { ...options, output_rate: 48000 }, { ...candidate, bandwidth_hz: 200e3 });
  const descOf = (r) => JSON.parse(fs.readFileSync(r.done.meta_path, 'utf8')).global['core:description'];
  assert.match(descOf(cut), /200\.000 kHz wide.*only the middle 48\.000 kHz kept/);
  const whole = await extract(src, { ...options, output_rate: 48000 });
  assert.doesNotMatch(descOf(whole), /only the middle/);
});

test('the output-rate picker: rates under the selection\'s bandwidth come last, marked as cutting it', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
  const { IqEditorProvider } = require('../src/editor');
  const provider = new IqEditorProvider({ workspaceState: stubs.memento(), globalState: stubs.memento(), extensionUri: stub.vscode.Uri.file('/ext') }, { allocChannel: () => 0 });
  t.after(() => { uninstall(); for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k]; });
  const desc = { sampleRate: 2e6 };
  stub.answers.quickPick.push((items) => items[items.length - 1]);
  assert.strictEqual(await provider.pickOutputRate(desc, 295e3, 2, 'wide'), 96000);
  const wide = stub.log.quickPick[0].items;
  assert.deepStrictEqual(wide.map((i) => i.value), [null, 'custom', 48000, 96000]);
  assert.match(wide[2].description, /cuts the 295(\.0)? kHz selection to its middle 48(\.0)? kHz/);
  stub.answers.quickPick.push((items) => items[1]);
  assert.strictEqual(await provider.pickOutputRate(desc, 25e3, 2, 'narrow'), 48000);
  const narrow = stub.log.quickPick[1].items;
  assert.deepStrictEqual(narrow.map((i) => i.value), [null, 48000, 96000, 'custom']);
  assert.ok(narrow.every((i) => !/cuts/.test(i.description || '')));
});

test('headered formats: .sdriq (32-byte header, 24-bit) and 24-bit WAV read through their offsets', async () => {
  const dir = tmpdir();
  const iq = tones(N, FS, [{ f: WANTED, amp: 0.4 }, { f: OTHER, amp: 0.4 }]);
  const h = Buffer.alloc(32);
  h.writeUInt32LE(FS, 0); h.writeBigUInt64LE(100000000n, 4); h.writeUInt32LE(24, 20);
  h.writeUInt32LE(zlib.crc32(h.subarray(0, 28)) >>> 0, 28);
  const sdriq = path.join(dir, 'rec.sdriq');
  fs.writeFileSync(sdriq, Buffer.concat([h, Buffer.from(Int32Array.from(iq, (v) => Math.round(v * 8388607)).buffer)]));
  const w = path.join(dir, 'rec.wav');
  fs.writeFileSync(w, wav(iq, FS, { bits: 24, auxiCenter: 100000000 }));
  for (const src of [sdriq, w]) {
    const { x } = await extract(src);
    const s = spectrum(x);
    assert.ok(Math.abs(s.freq - 5e3) <= s.colHz && s.db - s.median > 60, `${path.basename(src)}: tone ${s.freq} Hz, ${s.db - s.median} dB`);
  }
});

test('an empty selection is refused', async () => {
  const src = recording(tmpdir(), 'x.cs8', 'ci8');
  await assert.rejects(extract(src, options, { ...candidate, start_time_s: 5, end_time_s: 6 }), /no samples/);
});

test('cancelling stops the workers and removes the partial files', async () => {
  const src = recording(tmpdir(), 'cancel.cs16', 'ci16_le');
  const abort = new AbortController();
  const out = path.join(path.dirname(src), 'out', 'cancelled');
  const p = runExtraction({ desc: describe(src), candidate, options, outputBase: out, signal: abort.signal });
  abort.abort();
  await assert.rejects(p, /cancelled/);
  assert.ok(!fs.existsSync(out + '.sigmf-data') && !fs.existsSync(out + '.sigmf-meta'));
});

test('one worker and many give the same samples', async () => {
  const src = recording(tmpdir(), 'threads.cs16', 'ci16_le');
  const d = describe(src);
  const wide = { ...candidate, bandwidth_hz: 200e3 }; // decimation 5: enough outputs to split
  const a = await runExtraction({ desc: d, candidate: wide, options: { ...options, threads: 1 }, outputBase: path.join(path.dirname(src), 'one') });
  const b = await runExtraction({ desc: d, candidate: wide, options: { ...options, threads: 4 }, outputBase: path.join(path.dirname(src), 'four') });
  assert.ok(fs.readFileSync(a.data_path).equals(fs.readFileSync(b.data_path)));
});

test('filter and ratio helpers', () => {
  const { h, half } = decimatingFilter(40);
  assert.strictEqual(h.length, 801);
  assert.strictEqual(half, 400);
  assert.ok(Math.abs(h.reduce((s, v) => s + v, 0) - 1) < 1e-12);
  assert.deepStrictEqual(limitDenominator(Math.PI, 1000), [355, 113]);
  assert.deepStrictEqual(resampleRatio(50e3, 48e3), { up: 24, down: 25 });
  assert.deepStrictEqual(resampleRatio(250e3, 44.1e3), { up: 441, down: 2500 });
  assert.strictEqual(offsetDatetime('2026-10-31T12:00:00Z', 1.5), '2026-10-31T12:00:01.500Z');
  assert.strictEqual(offsetDatetime(null, 1), null);
});

// ---------- batch extraction ----------
const items = [
  { id: 'c1', f0: 100.1875e6, f1: 100.2125e6, t0: 0.05, t1: 0.2 },
  { id: 'c1', f0: 100.1875e6, f1: 100.2125e6, t0: 0.05, t1: 0.2 }, // same id and place: needs a distinct name
  { id: 'bad/id', f0: 99.9e6, f1: 99.92e6, t0: 0.0, t1: 0.1 },
];
const fakeDesc = { dataPath: '/r/rec.sigmf-data', sampleRate: FS, sampleCount: N };

test('jobCandidate converts a viewer item to the job shape', () => {
  assert.deepStrictEqual(jobCandidate(items[0]), { frequency_hz: 100.2e6, bandwidth_hz: 25e3, start_time_s: 0.05, end_time_s: 0.2 });
});

test('batchStem appends a filename-safe id', () => {
  assert.ok(batchStem(fakeDesc, jobCandidate(items[2]), 'bad/id').endsWith('_bad_id'));
  assert.strictEqual(batchStem(fakeDesc, jobCandidate(items[0]), ''), defaultStem(fakeDesc, jobCandidate(items[0])));
});

test('runBatch: unique names, a failure does not stop the rest, progress reaches 1', async () => {
  const calls = [], progress = [];
  const run = async ({ candidate, outputBase, onProgress }) => {
    calls.push(path.basename(outputBase));
    onProgress(0.5);
    if (candidate.frequency_hz < 100e6) throw new Error('boom');
    return { meta_path: outputBase + '.sigmf-meta' };
  };
  const out = path.join(tmpdir(), 'batch');
  const r = await runBatch({ desc: fakeDesc, items, options, outputDir: out, run, onProgress: (p) => progress.push(p) });
  assert.strictEqual(new Set(calls).size, 3);
  assert.deepStrictEqual(r.done.map((d) => d.id), ['c1', 'c1']);
  assert.deepStrictEqual(r.failed, [{ id: 'bad/id', error: 'boom' }]);
  assert.strictEqual(r.cancelled, false);
  assert.strictEqual(progress[progress.length - 1], 1);
  assert.ok(fs.existsSync(out));
});

test('runBatch: cancelling stops after the current candidate', async () => {
  const abort = new AbortController();
  let n = 0;
  const run = async () => { if (++n === 2) { abort.abort(); throw new Error('cancelled'); } return { meta_path: 'x' }; };
  const r = await runBatch({ desc: fakeDesc, items, options, outputDir: path.join(tmpdir(), 'b2'), run, signal: abort.signal });
  assert.strictEqual(n, 2);
  assert.strictEqual(r.done.length, 1);
  assert.strictEqual(r.failed.length, 0);
  assert.strictEqual(r.cancelled, true);
});

test('runBatch end to end: two candidates -> two SigMF files, tone found at its offset', async () => {
  const src = recording(tmpdir(), 'batch.cs16', 'ci16_le');
  const out = path.join(path.dirname(src), 'batch_out');
  const d = describe(src);
  const two = [items[0], { id: 'c2', f0: 100.1875e6, f1: 100.2125e6, t0: 0.1, t1: 0.2 }];
  const r = await runBatch({ desc: d, items: two, options, outputDir: out });
  assert.strictEqual(r.failed.length, 0, JSON.stringify(r.failed));
  assert.strictEqual(r.done.length, 2);
  for (const e of r.done) {
    const x = describe(e.meta_path);
    assert.strictEqual(x.sampleRate, 50e3);
    assert.ok(Math.abs(spectrum(x).freq - 5e3) < 600, `${spectrum(x).freq}`);
  }
  assert.strictEqual(fs.readdirSync(out).filter((f) => f.endsWith('.sigmf-meta')).length, 2);
});
