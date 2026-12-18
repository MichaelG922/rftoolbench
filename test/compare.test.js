'use strict';
// Compare With (src/compare.js, the session's compareSpectrum): two recordings lined up in time and absolute frequency.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const compare = require('../src/compare');
const { describe, writeSidecar } = require('../src/iq/formats');
const { runExtraction } = require('../src/extract');
const { Pool } = require('../src/dsp/pool');
const { ViewerSession } = require('../src/session');
const { tmpdir, encode } = require('./fixtures');

const FS = 2e6, N = 400000; // 0.2 s at 100 MHz
const BURST = 205e3, STEADY = -300e3, ON = [0.1, 0.15]; // a tone at +205 kHz only from 0.1 to 0.15 s, another all along

/** A recording (cf32, sidecar metadata) with the burst and the steady tone. */
function source(dir, extra = {}) {
  const iq = new Float64Array(2 * N);
  for (let t = 0; t < N; t++) {
    const s = t / FS;
    let i = 0.3 * Math.cos(2 * Math.PI * STEADY * s), q = 0.3 * Math.sin(2 * Math.PI * STEADY * s);
    if (s >= ON[0] && s < ON[1]) { i += 0.4 * Math.cos(2 * Math.PI * BURST * s); q += 0.4 * Math.sin(2 * Math.PI * BURST * s); }
    iq[2 * t] = i; iq[2 * t + 1] = q;
  }
  const p = path.join(dir, 'wide.cf32');
  fs.writeFileSync(p, encode(iq, 'cf32_le'));
  writeSidecar(`${p}.meta.json`, { sample_rate_hz: FS, center_frequency_hz: 100e6, ...extra });
  return describe(p);
}

/** The burst's channel, decimated and shifted (centre 100.2 MHz), from 0.05 s to 0.19 s of the source. */
async function extracted(dir, a) {
  const base = path.join(dir, 'narrow');
  await runExtraction({ desc: a, candidate: { frequency_hz: 100.2e6, bandwidth_hz: 25e3, start_time_s: 0.05, end_time_s: 0.19 }, options: { bandwidth_margin: 2, output_rate: null, guard_s: 0 }, outputBase: base });
  return describe(`${base}.sigmf-meta`);
}

function session(t, a, b, offset = null) {
  const pool = new Pool(1), posted = [];
  const s = new ViewerSession(pool, () => a, (m) => posted.push(m), { fileName: 'wide.cf32', maxFft: () => 262144, settings: () => ({}), handlers: {} });
  t.after(() => { s.dispose(); pool.dispose(); });
  s.setCompare({ desc: () => b, offset, name: path.basename(b.dataPath) });
  return { s, posted, of: (type) => posted.filter((m) => m.type === type) };
}

/** The strongest column of a spectrum message -> absolute Hz. */
const peakOf = (m, fc) => { let k = 0; for (let i = 1; i < m.mean.length; i++) if (m.mean[i] > m.mean[k]) k = i; return { f: fc + m.plan.freqLo + (k + 0.5) * m.plan.colHz, db: m.mean[k] }; };

test('a decimated, shifted extraction lines up: the tone at the same absolute frequency, the burst at the same time', async (t) => {
  const dir = tmpdir(), a = source(dir), b = await extracted(dir, a);
  assert.ok(b.sampleRate < FS / 10 && b.centerFreq === 100.2e6, `extraction: ${b.sampleRate} sps at ${b.centerFreq}`);
  assert.deepStrictEqual(b.origin, { file: 'wide.cf32', offset_s: 0.05, sample_rate_hz: FS, sample_count: N });
  const al = compare.align(a, b);
  assert.strictEqual(al.by, 'extraction');
  assert.ok(Math.abs(al.offset - 0.05) < 1e-12);
  assert.deepStrictEqual(al.time.map((x) => +x.toFixed(9)), [0.05, 0.19]);
  assert.deepStrictEqual(al.freq, [100.2e6 - b.sampleRate / 2, 100.2e6 + b.sampleRate / 2]);
  assert.deepStrictEqual(al.notes, []);
  // the other way round: the source on the extraction's axis starts 0.05 s before it
  assert.ok(Math.abs(compare.align(b, a).offset + 0.05) < 1e-12);

  const { s, of } = session(t, a, b);
  const at = async (tA, reqId) => {
    await s.handle({ type: 'spectrum', reqId, t: tA, integ: 0.004, f0: -1e6, f1: 1e6, cols: 1024, fftSize: 'auto', window: 'hann', maxFrames: 8 });
    let theirs;
    for (let i = 0; i < 200 && !(theirs = of('compareSpectrum').find((m) => m.reqId === reqId)); i++) await new Promise((r) => setTimeout(r, 10));
    return { mine: of('spectrum').find((m) => m.reqId === reqId), theirs };
  };
  // while the burst is on: both put it at 100.205 MHz, within a bin of each other
  const on = await at(0.125, 1);
  const pa = peakOf(on.mine, 100e6);
  assert.ok(Math.abs(pa.f - (100e6 + BURST)) <= on.mine.plan.binHz, `mine at ${pa.f}`);
  assert.ok(on.theirs.plan, on.theirs.why);
  const pb = peakOf(on.theirs, on.theirs.centerFreq);
  assert.ok(Math.abs(pb.f - pa.f) <= Math.max(on.mine.plan.binHz, on.theirs.plan.binHz), `theirs at ${pb.f}, mine at ${pa.f}`);
  assert.ok(Math.abs(pb.db - pa.db) < 1.5, `levels ${pb.db} vs ${pa.db}`);
  // burst off but still inside the extraction: its trace drops (time lines up, not just frequency)
  const off = await at(0.17, 2);
  assert.ok(peakOf(off.theirs, off.theirs.centerFreq).db < pb.db - 40, `after the burst ${peakOf(off.theirs, off.theirs.centerFreq).db}`);
  // before the extraction starts: nothing to show, and it says why
  const before = await at(0.02, 3);
  assert.strictEqual(before.theirs.plan, null);
  assert.match(before.theirs.why, /not recording at this time/);
  // a view off its band: says so
  await s.handle({ type: 'spectrum', reqId: 4, t: 0.125, integ: 0.004, f0: -600e3, f1: -100e3, cols: 512, fftSize: 'auto', window: 'hann', maxFrames: 8 });
  await new Promise((r) => setTimeout(r, 50));
  assert.match(of('compareSpectrum').find((m) => m.reqId === 4).why, /covers none of this view/);
  // the info the webview gets
  s.postCompare();
  const info = of('compare').pop().info;
  assert.strictEqual(info.by, 'extraction');
  assert.strictEqual(info.name, 'narrow.sigmf-data');
  s.setCompare(null);
  assert.strictEqual(of('compare').pop().info, null);
});

test('alignment by start times keeps sub-millisecond digits; a hand-set offset wins', () => {
  assert.strictEqual(compare.secondsBetween('2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000250Z'), 0.00025);
  assert.strictEqual(compare.secondsBetween('2026-01-01T00:00:00.5Z', 'never'), null);
  assert.strictEqual(compare.isoSeconds('2026-01-01T01:00:00+01:00'), compare.isoSeconds('2026-01-01T00:00:00Z'));
  assert.strictEqual(compare.isoSeconds('yesterday'), null);
  const a = { dataPath: '/x/a.cf32', sampleRate: 1e6, sampleCount: 1e6, centerFreq: 100e6, datetime: '2026-01-01T00:00:00Z' };
  const b = { ...a, dataPath: '/x/b.cf32', datetime: '2026-01-01T00:00:00.250125Z' };
  const al = compare.align(a, b);
  assert.strictEqual(al.by, 'datetime');
  assert.ok(Math.abs(al.offset - 0.250125) < 1e-9);
  assert.deepStrictEqual(al.time, [al.offset, 1]);
  assert.strictEqual(compare.toOther(al, b, 0.1), null);
  assert.ok(Math.abs(compare.toOther(al, b, 0.5) - 0.249875) < 1e-9);
  const m = compare.align(a, b, { offset: -0.5 });
  assert.deepStrictEqual([m.by, m.offset, m.time], ['manual', -0.5, [0, 0.5]]);
  // nothing to go on: together, with a note
  const s = compare.align({ ...a, datetime: null }, { ...b, datetime: null });
  assert.deepStrictEqual([s.by, s.offset], ['start', 0]);
  assert.match(s.notes[0], /no shared time reference/);
});

test('recordings that do not overlap: noted, and no spectrum asked for', () => {
  const a = { dataPath: '/x/a.cf32', sampleRate: 1e6, sampleCount: 1e6, centerFreq: 100e6, datetime: '2026-01-01T00:00:00Z' };
  const later = { ...a, dataPath: '/x/b.cf32', datetime: '2026-01-01T01:00:00Z' };
  let al = compare.align(a, later);
  assert.strictEqual(al.time, null);
  assert.match(al.notes.join(), /do not overlap in time: b\.cf32 covers 3600 s to 3601 s/);
  assert.strictEqual(compare.toOther(al, later, 0.5), null);
  const elsewhere = { ...a, dataPath: '/x/c.cf32', centerFreq: 433.92e6 };
  al = compare.align(a, elsewhere);
  assert.strictEqual(al.freq, null);
  assert.match(al.notes.join(), /do not overlap in frequency: 433\.42 MHz to 434\.42 MHz against 99\.5 MHz to 100\.5 MHz/);
  assert.strictEqual(compare.otherSpectrumRequest(a, elsewhere, { f0: -5e5, f1: 5e5 }, 1000), null);
  // partly overlapping in frequency: clipped to its band, bin width matched
  const near = { ...a, centerFreq: 100.4e6, sampleRate: 250e3 };
  assert.deepStrictEqual(compare.otherSpectrumRequest(a, near, { f0: -5e5, f1: 5e5 }, 1e6 / 1024), { f0: -125e3, f1: 100e3, fftSize: 256 });
  const base = compare.align(a, { ...near, centerFreq: null, datetime: null });
  assert.match(base.notes.join(), /no centre frequency/);
});

test('the command: compare, open beside linked, playhead and zoom follow, offset by hand, stop', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
  const { IqEditorProvider } = require('../src/editor');
  const { Pool: StubPool } = require('../src/dsp/pool');
  const { describe: describe2 } = require('../src/iq/formats');
  const pool = new StubPool(1);
  const provider = new IqEditorProvider({ workspaceState: stubs.memento(), globalState: stubs.memento(), extensionUri: stub.vscode.Uri.file('/ext') }, pool);
  t.after(() => { provider.dispose && provider.dispose(); pool.dispose(); uninstall(); });
  const dir = tmpdir(), a = source(dir), b = await extracted(dir, a);
  const open = (desc) => {
    const document = { uri: stub.vscode.Uri.file(desc.metaPath || desc.dataPath), desc: describe2(desc.metaPath || desc.dataPath), sessions: new Set() };
    const panel = stub.vscode.window.createWebviewPanel('rftoolbench.iqViewer', 'x');
    panel.active = true; panel.onDidChangeViewState = () => ({ dispose() {} });
    provider.showViewer(document, panel);
    return { document, panel, last: (type) => panel.posted.filter((m) => m.type === type).pop() };
  };
  const A = open(a);
  stub.answers.quickPick.push((items) => items.find((i) => i.mode === 'zoom'));
  await provider.compareWith(stub.vscode.Uri.file(b.metaPath), A.document);
  assert.deepStrictEqual(stub.log.error, []);
  const info = A.last('compare').info;
  assert.deepStrictEqual([info.name, info.by, info.linked, info.linkZoom], ['narrow.sigmf-data', 'extraction', true, true]);
  const openWith = stub.log.commands.find((c) => c[0] === 'vscode.openWith');
  assert.ok(openWith && openWith[1].fsPath === b.metaPath && openWith[3] === stub.vscode.ViewColumn.Beside, JSON.stringify(openWith));
  // the beside viewer opens: it compares back, the offset the other way
  const B = open(b);
  assert.ok(Math.abs(B.last('compare').info.offset + 0.05) < 1e-12);
  // playhead and zoom: each way, moved by the offset; absolute frequencies pass through
  await A.panel.receive({ type: 'linkCursor', t: 0.12 });
  assert.ok(Math.abs(B.last('linkTime').t - 0.07) < 1e-12);
  await B.panel.receive({ type: 'linkView', t0: 0.01, t1: 0.03, f0: 100.19e6, f1: 100.21e6 });
  const v = A.last('linkView');
  assert.ok(Math.abs(v.t0 - 0.06) < 1e-12 && Math.abs(v.t1 - 0.08) < 1e-12 && v.f0 === 100.19e6 && v.f1 === 100.21e6);
  // an offset set by hand in one viewer: the other gets the opposite
  stub.answers.input.push('0.06');
  await A.panel.receive({ type: 'compareOffset' });
  assert.deepStrictEqual([A.last('compare').info.by, A.last('compare').info.offset], ['manual', 0.06]);
  assert.strictEqual(B.last('compare').info.offset, -0.06);
  await A.panel.receive({ type: 'linkCursor', t: 0.12 });
  assert.ok(Math.abs(B.last('linkTime').t - 0.06) < 1e-12);
  // emptied: worked out again
  stub.answers.input.push('');
  await B.panel.receive({ type: 'compareOffset' });
  assert.strictEqual(A.last('compare').info.by, 'extraction');
  // stop from either: both stop, and nothing more is relayed
  await B.panel.receive({ type: 'compareClear' });
  assert.strictEqual(A.last('compare').info, null);
  assert.strictEqual(B.last('compare').info, null);
  const n = B.panel.posted.length;
  await A.panel.receive({ type: 'linkCursor', t: 0.1 });
  assert.strictEqual(B.panel.posted.length, n);
  // the same recording, and one with no metadata, are refused
  await provider.compareWith(stub.vscode.Uri.file(a.dataPath), A.document);
  assert.match(stub.log.error.pop(), /already shown/);
  const bare = path.join(dir, 'bare.bin');
  fs.writeFileSync(bare, Buffer.alloc(800));
  await provider.compareWith(stub.vscode.Uri.file(bare), A.document);
  assert.match(stub.log.error.pop(), /unknown: open it and set them with Metadata/);
  // a trace only: no viewer opened, no link back
  stub.log.commands.length = 0;
  stub.answers.quickPick.push((items) => items.find((i) => i.mode === 'trace'));
  await provider.compareWith(stub.vscode.Uri.file(b.metaPath), A.document);
  assert.ok(!stub.log.commands.some((c) => c[0] === 'vscode.openWith'));
  assert.strictEqual(A.last('compare').info.linked, false);
  await A.panel.receive({ type: 'linkCursor', t: 0.1 });
  assert.strictEqual(B.panel.posted.filter((m) => m.type === 'linkTime').length, 2, 'not linked: nothing relayed');
});

test('the compared recording changes (its metadata edited, open or not): the viewers comparing with it see it', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
  const { IqEditorProvider } = require('../src/editor');
  const { Pool: StubPool } = require('../src/dsp/pool');
  const { describe: describe2 } = require('../src/iq/formats');
  const pool = new StubPool(1);
  const provider = new IqEditorProvider({ workspaceState: stubs.memento(), globalState: stubs.memento(), extensionUri: stub.vscode.Uri.file('/ext') }, pool);
  t.after(() => { provider.dispose(); pool.dispose(); uninstall(); });
  const dir = tmpdir(), a = source(dir), b = await extracted(dir, a);
  const open = (desc) => {
    const document = { uri: stub.vscode.Uri.file(desc.metaPath || desc.dataPath), desc: describe2(desc.metaPath || desc.dataPath), sessions: new Set() };
    const panel = stub.vscode.window.createWebviewPanel('rftoolbench.iqViewer', 'x');
    panel.active = true; panel.onDidChangeViewState = () => ({ dispose() {} });
    provider.showViewer(document, panel);
    return { document, panel, last: (type) => panel.posted.filter((m) => m.type === type).pop() };
  };
  const A = open(a);
  // a trace only: b is not open in a viewer, so only the comparison's own watcher sees it change
  stub.answers.quickPick.push((items) => items.find((i) => i.mode === 'trace'));
  await provider.compareWith(stub.vscode.Uri.file(b.metaPath), A.document);
  assert.strictEqual(A.last('compare').info.centerFreq, 100.2e6);
  assert.strictEqual(provider.otherWatchers.size, 1);
  // (fs.watchFile takes its first look at the file on its first poll: a change before that would be its starting point)
  await new Promise((r) => setTimeout(r, 1000));
  const meta = JSON.parse(fs.readFileSync(b.metaPath, 'utf8'));
  meta.captures[0]['core:frequency'] = 100.3e6;
  fs.writeFileSync(b.metaPath, JSON.stringify(meta));
  const until = Date.now() + 10000;
  while (A.last('compare').info.centerFreq !== 100.3e6 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(A.last('compare').info.centerFreq, 100.3e6, 'the new centre reached the viewer comparing with it');
  // b opened and its description replaced (Metadata..., a reload): A sees it at once
  const B = open(b);
  const before = A.panel.posted.filter((m) => m.type === 'compare').length;
  meta.captures[0]['core:frequency'] = 100.25e6;
  fs.writeFileSync(b.metaPath, JSON.stringify(meta));
  await provider.reloadDocument(B.document);
  assert.ok(A.panel.posted.filter((m) => m.type === 'compare').length > before);
  assert.strictEqual(A.last('compare').info.centerFreq, 100.25e6);
  // b open: its own watcher is enough (one watcher, one refresh per change)
  assert.strictEqual(provider.otherWatchers.size, 0);
  B.panel.dispose();
  assert.strictEqual(provider.otherWatchers.size, 1, 'b closed: watched for A again');
  // autoReload turned off and on while running
  stub.settings['rftoolbench.autoReload'] = false; stub.settings.autoReload = false;
  provider.autoReloadChanged();
  assert.strictEqual(provider.otherWatchers.size, 0);
  delete stub.settings['rftoolbench.autoReload']; delete stub.settings.autoReload;
  provider.autoReloadChanged();
  assert.strictEqual(provider.otherWatchers.size, 1);
  // A closed: nothing on screen compares with b, so nothing watches it
  A.panel.dispose();
  assert.strictEqual(provider.otherWatchers.size, 0);
  // reopened: the comparison (kept) is watched again; stopped: not
  const A2 = open(a);
  assert.strictEqual(provider.otherWatchers.size, 1);
  await A2.panel.receive({ type: 'compareClear' });
  assert.strictEqual(provider.otherWatchers.size, 0);
});

// ---- regressions found in review ----

test('the other recording\'s FFT is capped by the setting and by its length', () => {
  const a = { sampleRate: 20e3, sampleCount: 1e5, centerFreq: 100e6 }, b = { sampleRate: 2e6, sampleCount: 4e6, centerFreq: 100e6 };
  // a zoomed to +-100 Hz: a bin of about 0.2 Hz would want 2^23 points of b
  assert.strictEqual(compare.otherSpectrumRequest(a, b, { f0: -100, f1: 100 }, 0.2, 262144).fftSize, 262144);
  assert.strictEqual(compare.otherSpectrumRequest(a, { ...b, sampleCount: 5000 }, { f0: -100, f1: 100 }, 0.2, 262144).fftSize, 4096);
});

test('one compared spectrum at a time: requests made meanwhile are dropped but the latest', async (t) => {
  const dir = tmpdir(), a = source(dir), b = await extracted(dir, a);
  const { s } = session(t, a, b);
  const seen = [];
  let release;
  s.compareSpectrum = async (d, m) => { seen.push(m.reqId); await new Promise((r) => { release = r; }); };
  for (let k = 1; k <= 5; k++) s.queueCompare(a, { reqId: k }, {});
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(seen, [1]);
  release(); await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(seen, [1, 5]);
  release(); await new Promise((r) => setImmediate(r));
  assert.ok(!s.compareRunning);
});

test('a compared recording that cannot be read stays compared, with a note', async (t) => {
  const dir = tmpdir(), a = source(dir), b = await extracted(dir, a);
  let gone = false;
  const { s, of } = session(t, a, b);
  s.setCompare({ desc: () => { if (gone) throw new Error('narrow.sigmf-data not found'); return b; }, offset: null, name: 'narrow' });
  gone = true;
  s.postCompare();
  const info = of('compare').pop().info;
  assert.ok(s.compare && info && info.name === 'narrow');
  assert.match(info.notes[0], /cannot read it: narrow\.sigmf-data not found/);
  gone = false;
  s.postCompare();
  assert.strictEqual(of('compare').pop().info.by, 'extraction');
});

test('extraction origins: a same-named file of another rate is not the source; chains of extractions are followed', async () => {
  const dir = tmpdir(), a = source(dir), b = await extracted(dir, a);
  const other = { ...a, sampleRate: 1e6, datetime: null }; // wide.cf32 elsewhere, another recording
  assert.strictEqual(compare.align(other, b).by, 'start');
  // an extraction of the extraction: 0.02 s into it, so 0.07 s into the source
  const base2 = path.join(dir, 'hop2');
  await runExtraction({ desc: b, candidate: { frequency_hz: 100.2e6, bandwidth_hz: 10e3, start_time_s: 0.02, end_time_s: 0.1 }, options: { bandwidth_margin: 2, output_rate: null, guard_s: 0 }, outputBase: base2 });
  const c = describe(`${base2}.sigmf-meta`);
  const al = compare.align(a, c, { describe: (p, member) => describe(p, { member }) });
  assert.strictEqual(al.by, 'extraction');
  assert.ok(Math.abs(al.offset - 0.07) < 1e-9, `offset ${al.offset}`);
  assert.strictEqual(compare.align(a, c).by, 'start', 'without a way to read the middle one: not followed');
  const back = compare.align(c, a, { describe: (p, member) => describe(p, { member }) });
  assert.ok(Math.abs(back.offset + 0.07) < 1e-9);
});

test('editor: clearing while the offset box is open stays cleared; comparing with a third lets the old link go; a rewritten file is read again', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
  const { IqEditorProvider } = require('../src/editor');
  const { Pool: P } = require('../src/dsp/pool');
  const { describe: d2 } = require('../src/iq/formats');
  const pool = new P(1);
  const provider = new IqEditorProvider({ workspaceState: stubs.memento(), globalState: stubs.memento(), extensionUri: stub.vscode.Uri.file('/ext') }, pool);
  t.after(() => { pool.dispose(); uninstall(); });
  const dir = tmpdir(), a = source(dir), b = await extracted(dir, a);
  const open = (desc) => {
    const document = { uri: stub.vscode.Uri.file(desc.metaPath || desc.dataPath), desc: d2(desc.metaPath || desc.dataPath), sessions: new Set() };
    const panel = stub.vscode.window.createWebviewPanel('rftoolbench.iqViewer', 'x');
    panel.active = true; panel.onDidChangeViewState = () => ({ dispose() {} });
    provider.showViewer(document, panel);
    return { document, panel, last: (type) => panel.posted.filter((m) => m.type === type).pop() };
  };
  const A = open(a);
  stub.answers.quickPick.push((items) => items.find((i) => i.mode === 'linked'));
  await provider.compareWith(stub.vscode.Uri.file(b.metaPath), A.document);
  const B = open(b);
  // the offset box open; ✕ meanwhile; then a number typed: stays cleared
  let answer;
  stub.vscode.window.showInputBox = () => new Promise((r) => { answer = r; });
  const pending = A.panel.receive({ type: 'compareOffset' });
  await B.panel.receive({ type: 'compareClear' });
  answer('0.003');
  await pending;
  assert.strictEqual(A.last('compare').info, null);
  assert.strictEqual(B.last('compare').info, null);
  // linked again, then A compared with a third (trace only): B is let go
  stub.answers.quickPick.push((items) => items.find((i) => i.mode === 'linked'));
  await provider.compareWith(stub.vscode.Uri.file(b.metaPath), A.document);
  assert.strictEqual(B.last('compare').info.linked, true);
  const third = path.join(dir, 'third.cf32');
  fs.copyFileSync(a.dataPath, third);
  fs.writeFileSync(`${third}.meta.json`, JSON.stringify({ sample_rate_hz: FS, center_frequency_hz: 100e6 }));
  stub.answers.quickPick.push((items) => items.find((i) => i.mode === 'trace'));
  await provider.compareWith(stub.vscode.Uri.file(third), A.document);
  assert.strictEqual(A.last('compare').info.name, 'third.cf32');
  assert.strictEqual(B.last('compare').info, null, 'no longer linked to A');
  // third.cf32 rewritten (same size, its steady tone moved): the trace follows the new file
  const spectrumPeak = async (reqId) => {
    await A.panel.receive({ type: 'spectrum', reqId, t: 0.05, integ: 0.004, f0: -1e6, f1: 1e6, cols: 1024, fftSize: 'auto', window: 'hann', maxFrames: 8 });
    let m;
    for (let i = 0; i < 100 && !(m = A.panel.posted.find((x) => x.type === 'compareSpectrum' && x.reqId === reqId)); i++) await new Promise((r) => setTimeout(r, 20));
    return peakOf(m, m.centerFreq).f;
  };
  assert.ok(Math.abs((await spectrumPeak(1)) - (100e6 + STEADY)) < 5e3);
  const n = fs.statSync(third).size / 8, iq = new Float32Array(2 * n);
  for (let k = 0; k < n; k++) { iq[2 * k] = 0.3 * Math.cos(2 * Math.PI * 400e3 * k / FS); iq[2 * k + 1] = 0.3 * Math.sin(2 * Math.PI * 400e3 * k / FS); }
  fs.writeFileSync(`${third}.tmp`, Buffer.from(iq.buffer));
  fs.renameSync(`${third}.tmp`, third);
  const later = Date.now() / 1000 + 5;
  fs.utimesSync(third, later, later);
  assert.ok(Math.abs((await spectrumPeak(2)) - (100e6 + 400e3)) < 5e3, 'the new file, not the old handle');
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Found in review of afae7ce: a change within a watcher's settling time was lost when the compared recording's viewer closed or
// opened (the watcher handing over was disposed with its report pending); and a disposed provider made watchers again.
test('Compare With: a change made just before the compared viewer closes or opens still reaches the comparer', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
  const { IqEditorProvider } = require('../src/editor');
  const { Pool: StubPool } = require('../src/dsp/pool');
  const formats = require('../src/iq/formats');
  const pool = new StubPool(1);
  const provider = new IqEditorProvider({ workspaceState: stubs.memento(), globalState: stubs.memento(), extensionUri: stub.vscode.Uri.file('/ext') }, pool);
  t.after(() => { provider.dispose(); pool.dispose(); uninstall(); });
  const dir = tmpdir(), n = 4096;
  const a = path.join(dir, 'a.cf32');
  fs.writeFileSync(a, Buffer.alloc(n * 8));
  writeSidecar(`${a}.meta.json`, { sample_rate_hz: 1e6, center_frequency_hz: 100e6 });
  const b = path.join(dir, 'b.sigmf-meta');
  fs.writeFileSync(path.join(dir, 'b.sigmf-data'), Buffer.alloc(n * 8));
  const setB = (fc) => fs.writeFileSync(b, JSON.stringify({ global: { 'core:datatype': 'cf32_le', 'core:sample_rate': 1e6 }, captures: [{ 'core:sample_start': 0, 'core:frequency': fc }], annotations: [] }));
  setB(101e6);
  const open = (file) => {
    const document = { uri: stub.vscode.Uri.file(file), desc: formats.describe(file), sessions: new Set() };
    const panel = stub.vscode.window.createWebviewPanel('rftoolbench.iqViewer', 'x');
    panel.active = true; panel.onDidChangeViewState = () => ({ dispose() {} });
    provider.showViewer(document, panel);
    return { document, panel, fc: () => { const m = panel.posted.filter((x) => x.type === 'compare').pop(); return m && m.info && m.info.centerFreq; } };
  };
  const A = open(a);
  let B = open(b);
  provider.active = A.document;
  stub.answers.quickPick.push((items) => items.find((i) => i.mode === 'trace'));
  await provider.compareWith(stub.vscode.Uri.file(b), A.document);
  await sleep(1000); // the watchers' first polls
  setB(101.1e6);
  await sleep(350); // B's watcher saw it and is settling
  B.panel.dispose();
  await sleep(2500);
  assert.strictEqual(A.fc(), 101.1e6, 'closed while settling');
  setB(101.2e6);
  await sleep(350);
  B = open(b);
  await sleep(2500);
  assert.strictEqual(A.fc(), 101.2e6, 'opened while settling');
  provider.dispose();
  B.panel.dispose(); // after dispose: nothing is watched again
  assert.strictEqual(provider.otherWatchers.size, 0);
});
