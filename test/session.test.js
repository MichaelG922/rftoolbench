'use strict';
// The viewer's host side (src/session.js), driven the way the webview drives it: messages in, messages out.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ViewerSession, errorHtml, errorHints, viewState } = require('../src/session');
const { Pool } = require('../src/dsp/pool');
const { describe } = require('../src/iq/formats');
const { tmpdir, tones, encode } = require('./fixtures');

const FS = 1e6;

function setup(t, { desc, options = {} } = {}) {
  const dir = tmpdir();
  if (!desc) {
    const p = path.join(dir, 'sess_100MHz_1Msps.cf32');
    fs.writeFileSync(p, encode(tones(1 << 17, FS, [{ f: 100e3, amp: 0.5 }]), 'cf32_le'));
    desc = describe(p);
  }
  const pool = new Pool(2);
  const posted = [];
  const s = new ViewerSession(pool, () => desc, (m) => posted.push(m), {
    fileName: 'shown-name.cf32', maxFft: () => 262144, settings: () => ({ colormap: 'viridis' }), handlers: {}, ...options,
  });
  t.after(() => { s.dispose(); pool.dispose(); });
  return { s, posted, desc, dir, pool, of: (type) => posted.filter((m) => m.type === type) };
}

test('ready -> init with the recording info, settings, windows and saved marks', async (t) => {
  const marks = { markers: [{ f: 100.1e6 }], bands: [], mask: null };
  const { s, of } = setup(t, { options: { loadMarks: () => marks } });
  await s.handle({ type: 'ready' });
  const [init] = of('init');
  assert.ok(init);
  assert.strictEqual(init.info.fileName, 'shown-name.cf32');
  assert.strictEqual(init.info.sampleRate, FS);
  assert.strictEqual(init.info.centerFreq, 100e6);
  assert.strictEqual(init.info.duration, (1 << 17) / FS);
  assert.deepStrictEqual(init.info.missing, []);
  assert.strictEqual(init.settings.colormap, 'viridis');
  assert.ok(init.windows.includes('hann') && init.windows.includes('blackmanharris'));
  assert.deepStrictEqual(init.marks, marks);
});

test('view: plan, then every row exactly once, then viewDone', async (t) => {
  const { s, of } = setup(t);
  await s.handle({ type: 'view', viewId: 7, t0: 0, t1: 0.1, f0: -5e5, f1: 5e5, rows: 100, cols: 400, fftSize: 'auto', window: 'hann', detail: 'auto' });
  const [plan] = of('plan');
  assert.strictEqual(plan.viewId, 7);
  const seen = new Set();
  for (const m of of('rows')) {
    assert.strictEqual(m.viewId, 7);
    assert.strictEqual(m.mean.length, m.rows.length * plan.plan.outCols);
    for (const r of m.rows) { assert.ok(!seen.has(r), `row ${r} twice`); seen.add(r); }
  }
  assert.strictEqual(seen.size, 100);
  assert.strictEqual(of('viewDone').length, 1);
});

test('overview uses its own messages and channel, so it does not cancel the main view', async (t) => {
  const { s, of } = setup(t);
  const req = { t0: 0, t1: 0.13, f0: -5e5, f1: 5e5, rows: 40, cols: 200, fftSize: 'auto' };
  await Promise.all([s.handle({ type: 'view', viewId: 1, ...req }), s.handle({ type: 'overview', viewId: 1, ...req })]);
  assert.strictEqual(of('viewDone').length, 1);
  assert.strictEqual(of('overviewDone').length, 1);
  assert.strictEqual(of('overviewRows').reduce((n, m) => n + m.rows.length, 0), 40);
});

test('spectrum, measure and timedomain answer with the request id', async (t) => {
  const { s, of } = setup(t);
  await s.handle({ type: 'spectrum', reqId: 3, t: 0.05, integ: 0.01, f0: -5e5, f1: 5e5, cols: 300, fftSize: 'auto' });
  const [sp] = of('spectrum');
  assert.strictEqual(sp.reqId, 3);
  assert.strictEqual(sp.mean.length, sp.plan.outCols);
  await s.handle({ type: 'measure', reqId: 4, t0: 0, t1: 0.1, f0: 90e3, f1: 110e3 });
  assert.strictEqual(of('measureResult')[0].reqId, 4);
  assert.ok(Math.abs(of('measureResult')[0].result.peakFreq - 100e3) < 1e3);
  await s.handle({ type: 'timedomain', reqId: 5, t0: 0, t1: 0.1, f0: 90e3, f1: 110e3, focus: null });
  assert.strictEqual(of('timedomainResult')[0].reqId, 5);
});

test('nothing is computed while the sample rate is unknown', async (t) => {
  const p = path.join(tmpdir(), 'mystery.cf32');
  fs.writeFileSync(p, Buffer.alloc(800));
  const { s, posted } = setup(t, { desc: describe(p) });
  await s.handle({ type: 'view', viewId: 1, t0: 0, t1: 1, f0: -1, f1: 1, rows: 10, cols: 100 });
  await s.handle({ type: 'spectrum', reqId: 1, t: 0 });
  await s.handle({ type: 'measure', reqId: 1, t0: 0, t1: 1, f0: 0, f1: 1 });
  await s.handle({ type: 'maskScan', reqId: 1, mask: { binHz: 1, points: [{ f: 0, db: 0 }, { f: 1, db: 0 }] } });
  assert.deepStrictEqual(posted, []);
});

test('a bad mask is answered with an error message, not a crash', async (t) => {
  const { s, of } = setup(t);
  await s.handle({ type: 'maskScan', reqId: 1, mask: { binHz: 1000, points: [{ f: 100e6, db: -60 }] } });
  assert.match(of('error')[0].message, /at least two points/);
  await s.handle({ type: 'maskScan', reqId: 2, mask: { binHz: 1000, points: [{ f: 1e9, db: -60 }, { f: 1.1e9, db: -60 }] } });
  assert.match(of('error')[1].message, /does not overlap/);
  await s.handle({ type: 'maskScan', reqId: 3 });
  assert.match(of('error')[2].message, /no mask/);
});

test('candidates: picked, remembered, re-shown at init, cleared; a vanished file is forgotten quietly', async (t) => {
  let remembered = null;
  const dir = tmpdir();
  const file = path.join(dir, 'cands.json');
  fs.writeFileSync(file, JSON.stringify([{ id: 'a', frequency_hz: 100.1e6, bandwidth_hz: 10e3, start_time_s: 0, end_time_s: 0.05 }]));
  const { s, of } = setup(t, {
    options: { pickCandidates: async () => file, candidatesFile: () => remembered, rememberCandidates: (f) => { remembered = f; } },
  });
  await s.handle({ type: 'pickCandidates' });
  assert.strictEqual(remembered, file);
  const [c] = of('candidates');
  assert.strictEqual(c.name, 'cands.json');
  assert.deepStrictEqual(c.candidates.map((x) => x.id), ['a']);
  assert.deepStrictEqual(c.notes, []);
  await s.handle({ type: 'ready' });
  assert.strictEqual(of('candidates').length, 2, 'the remembered file comes back after init');
  await s.handle({ type: 'clearCandidates' });
  assert.strictEqual(remembered, null);
  remembered = path.join(dir, 'gone.json');
  await s.handle({ type: 'ready' });
  assert.strictEqual(of('candidates').length, 2, 'nothing posted for a remembered file that has gone');
  assert.strictEqual(remembered, null, 'and it is forgotten');
});

test('candidates that cannot be read are reported by name', (t) => {
  const { s, of, dir } = setup(t);
  s.showCandidates(path.join(dir, 'missing.json'));
  assert.strictEqual(of('candidates')[0].error, 'missing.json not found');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{"candidates": [');
  s.showCandidates(bad);
  assert.match(of('candidates')[1].error, /bad\.json is not valid JSON/);
});

test('other messages go to the host handlers; a throwing handler becomes an error message; unknown ones are ignored', async (t) => {
  const calls = [];
  const { s, of } = setup(t, {
    options: { handlers: { copy: async (m) => calls.push(m.text), extract: async () => { throw new Error('disk full'); } } },
  });
  await s.handle({ type: 'copy', text: 'hello' });
  await s.handle({ type: 'extract', candidate: {} });
  await s.handle({ type: 'no-such-message' });
  assert.deepStrictEqual(calls, ['hello']);
  assert.deepStrictEqual(of('error').map((m) => m.message), ['disk full']);
});

test('dispose releases the session\'s four channels for reuse', (t) => {
  const { s, pool } = setup(t);
  const mine = [s.channel, s.overviewChannel, s.scanChannel, s.persistChannel];
  s.dispose();
  assert.deepStrictEqual([...pool.freeChannels].sort(), mine.sort());
  s.dispose = () => {}; // already done (the t.after hook calls it again)
});

test('init carries the saved view for this recording, cleaned; none when nothing is saved', async (t) => {
  const stored = { view: { t0: 0.1, t1: 0.2, f0: -1e5, f1: 2e5 }, t: 0.15, sampleRate: FS, sampleCount: 1 << 17, dbMin: -90, dbMax: -20, rangeBinHz: 977, extra: 'x' };
  const { s, of } = setup(t, { options: { loadView: () => stored } });
  await s.handle({ type: 'ready' });
  const { extra, ...clean } = stored;
  assert.deepStrictEqual(of('init')[0].viewState, clean);
  const none = setup(t);
  await none.s.handle({ type: 'ready' });
  assert.strictEqual(none.of('init')[0].viewState, null);
});

test('viewState refuses what it cannot restore, and drops a bad colour range alone', () => {
  const ok = { view: { t0: 0, t1: 1, f0: -5, f1: 5 }, t: 0.5, sampleRate: 1e6, sampleCount: 1e6, dbMin: -90, dbMax: -20, rangeBinHz: 100 };
  assert.ok(viewState(ok));
  for (const bad of [null, 'x', 42, {}, { ...ok, view: null }, { ...ok, view: { ...ok.view, t1: NaN } }, { ...ok, view: { ...ok.view, t1: 0 } },
    { ...ok, view: { ...ok.view, f0: '1' } }, { ...ok, t: undefined }, { ...ok, sampleRate: 0 }, { ...ok, sampleCount: -1 }]) {
    assert.strictEqual(viewState(bad), null, JSON.stringify(bad));
  }
  for (const range of [{ dbMin: null, dbMax: -20 }, { dbMin: -20, dbMax: -90 }, { dbMin: -90, dbMax: Infinity }]) {
    const v = viewState({ ...ok, ...range });
    assert.ok(v && v.dbMin === null && v.dbMax === null && v.rangeBinHz === null, JSON.stringify(range));
  }
  assert.strictEqual(viewState({ ...ok, rangeBinHz: 0 }).rangeBinHz, null);
});

test('reload: the webview gets the new recording info; views are abandoned, a scan is not; a failure is reported', async (t) => {
  let desc = null;
  const { s, of, pool } = setup(t);
  desc = s.getDesc();
  const gens = [s.channel, s.overviewChannel, s.scanChannel, s.persistChannel].map((c) => pool.generation(c));
  s.getDesc = () => ({ ...desc, sampleCount: desc.sampleCount / 2 });
  s.reload();
  const [m] = of('reload');
  assert.strictEqual(m.info.sampleCount, desc.sampleCount / 2);
  assert.strictEqual(m.info.fileName, 'shown-name.cf32');
  assert.deepStrictEqual([s.channel, s.overviewChannel, s.scanChannel, s.persistChannel].map((c) => pool.generation(c)), [gens[0] + 1, gens[1] + 1, gens[2], gens[3] + 1],
    'a scan carries on (a growing capture reloads every 2 s; it would never finish)');
  s.reloadFailed('gone');
  assert.deepStrictEqual(of('reloadError').map((x) => x.message), ['gone']);
});

test('error page: escapes the message, offers fixes, and posts its buttons', () => {
  const html = errorHtml('a<b>.sigmf-data', 'x.sigmf-meta is not valid JSON (<oops> & "more")', "default-src 'none'", 'N0NCE', { metaPath: '/x.sigmf-meta' });
  assert.ok(!html.includes('<oops>') && html.includes('&lt;oops&gt; &amp; &quot;more&quot;'));
  assert.ok(html.includes('a&lt;b&gt;.sigmf-data'));
  for (const id of ['retry', 'openMeta', 'reopenWith']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes('<script nonce="N0NCE">') && html.includes('<style nonce="N0NCE">'));
  assert.ok(!errorHtml('a.cs8', 'boom', '', 'n').includes('id="openMeta"'), 'no metadata button without a .sigmf-meta');
  assert.match(errorHints('.sdriq header CRC mismatch', 'a.sdriq').join(' '), /checksum/);
  assert.match(errorHints('a.cs16 holds no complete ci16_le samples', 'a.cs16').join(' '), /empty/);
  assert.match(errorHints('WAV has 1 channel(s)', 'a.wav').join(' '), /2-channel/);
  assert.ok(errorHints('anything', 'x.bin').length >= 1);
});

test('audio: chunks stream back to back, cover the box, end with audioEnd; audioStop ends a stream early', async (t) => {
  const { s, of } = setup(t);
  await s.handle({ type: 'audioStart', reqId: 1, t0: 0.01, t1: 0.11, f0: 90e3, f1: 110e3, mode: 'fm', from: 0.01 });
  const [plan] = of('audioPlan');
  assert.ok(Math.abs(plan.rate - 48000) < 50 && Math.abs(plan.duration - 0.1) < 0.002, JSON.stringify(plan));
  const chunks = of('audioChunk');
  let expect = plan.t0, total = 0;
  for (const c of chunks) {
    assert.ok(Math.abs(c.t - expect) < 1e-9, `chunk at ${c.t}, expected ${expect}`);
    expect += c.samples.length / c.rate; total += c.samples.length;
  }
  assert.ok(Math.abs(total / plan.rate - plan.duration) < 1e-3, `${total} samples`);
  assert.strictEqual(of('audioEnd').length, 1);

  // a stream that is stopped: no audioEnd, and starting from the middle begins there
  const p = s.handle({ type: 'audioStart', reqId: 2, t0: 0, t1: 0.13, f0: -5e5, f1: 5e5, mode: 'am', from: 0.05 });
  await s.handle({ type: 'audioStop', reqId: 2 });
  await p;
  assert.strictEqual(of('audioEnd').length, 1, 'the stopped stream did not finish');
  const second = of('audioChunk').filter((m) => m.reqId === 2);
  assert.ok(second.length <= 1 && (!second.length || Math.abs(second[0].t - 0.05) < 1e-4));
  await s.handle({ type: 'audioStart', reqId: 3, t0: 0, t1: 0.1, f0: 0, f1: 0, mode: 'fm' });
  assert.match(of('error').pop().message, /no bandwidth/);
});

test('persist: the pool\'s parts are summed into one histogram', async (t) => {
  const { s, of } = setup(t);
  await s.handle({ type: 'persist', reqId: 7, t0: 0, t1: 0.1, f0: -5e5, f1: 5e5, cols: 200, fftSize: 512, window: 'hann', lo: -120, hi: 0, levels: 60 });
  const [m] = of('persist');
  assert.strictEqual(m.reqId, 7);
  const frames = Math.floor((0.1 * 1e6) / 512);
  assert.strictEqual(m.frames, frames);
  const cols = m.plan.outCols;
  for (const c of [0, Math.floor(cols / 2), cols - 1]) {
    let n = 0;
    for (let l = 0; l < 60; l++) n += m.hist[l * cols + c];
    assert.strictEqual(n, frames, `column ${c}`);
  }
});

test('persist: a newer request abandons the one in flight; only the newest is posted', async (t) => {
  const { s, of } = setup(t);
  const req = { t0: 0, t1: 0.13, f0: -5e5, f1: 5e5, cols: 200, fftSize: 256, window: 'hann', lo: -120, hi: 0, levels: 60 };
  await Promise.all([s.handle({ type: 'persist', reqId: 1, ...req }), s.handle({ type: 'persist', reqId: 2, ...req, t1: 0.05 })]);
  assert.deepStrictEqual(of('persist').map((m) => m.reqId), [2]);
  assert.strictEqual(of('persist')[0].frames, Math.floor((0.05 * 1e6) / 256));
});

test('audio: a failed job ends the stream with audioEnd {error}, without an unhandled rejection', async (t) => {
  const { s, of } = setup(t);
  let unhandled = null;
  const onUnhandled = (e) => { unhandled = e; };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  let calls = 0;
  s.pool.analyse = (type) => (type === 'audio' && ++calls === 1 ? Promise.reject(new Error('worker failed')) : new Promise((r) => setTimeout(() => r(new Float32Array(10)), 20)));
  await s.handle({ type: 'audioStart', reqId: 5, t0: 0, t1: 0.12, f0: 9e4, f1: 1.1e5, mode: 'am' });
  await new Promise((r) => setTimeout(r, 100));
  const end = of('audioEnd').pop();
  assert.ok(end && end.reqId === 5 && /worker failed/.test(end.error), JSON.stringify(end));
  assert.strictEqual(s.audioId, 0);
  assert.strictEqual(unhandled, null);
});
