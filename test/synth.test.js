'use strict';
// Generate test signal: each signal type measured back from the written file (SNR, frequency, symbol rate through the same
// estimator as Time / IQ), the annotations, repeatability, and recipe checking.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const S = require('../src/synth');
const { describe, workerView } = require('../src/iq/formats');
const { SampleReader } = require('../src/iq/reader');
const { measureBox, timeDomain } = require('../src/dsp/analysis');
const { tmpdir } = require('./fixtures');

const sandbox = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'media', 'signal.js'), 'utf8'), sandbox);
const SM = sandbox.SignalMath;

const FS = 1e6;
/** Writes a recipe with one signal (from 0.05 s, leaving noise-only time before it) and opens it. */
function one(sig, extra = {}) {
  const dir = tmpdir(), base = path.join(dir, 'sig');
  const recipe = { sample_rate: FS, duration: 0.5, center_frequency: 100e6, seed: 7, noise_dbfs: -40, signals: [{ start: 0.05, duration: 0.4, ...sig }], ...extra };
  S.writeRecording(recipe, base);
  const desc = describe(`${base}.sigmf-meta`);
  const reader = new SampleReader(workerView(desc));
  return { desc, reader, ann: desc.annotations[0], truth: JSON.parse(fs.readFileSync(`${base}.sigmf-meta`, 'utf8')).annotations[0]['rftoolbench:truth'], base };
}

/** The SNR measured from the file: box power less the noise the box holds, over the noise in the SNR bandwidth. */
function measuredSnr({ reader, desc, truth }, lo, hi) {
  const m = measureBox(reader, workerView(desc), { t0: truth.start_s + 0.01, t1: truth.start_s + truth.duration_s - 0.01, f0: lo, f1: hi });
  const n0 = 10 ** (m.noiseDensityDbHz / 10), box = 10 ** (m.channelPowerDb / 10);
  return 10 * Math.log10((box - n0 * (hi - lo)) / (n0 * truth.snr_bandwidth_hz));
}

function symbolRate({ reader, desc, truth }, lo, hi) {
  const m = (hi - lo) / 2; // a box with some margin, as one is drawn
  lo -= m; hi += m;
  const r = timeDomain(reader, workerView(desc), { t0: truth.start_s, t1: truth.start_s + truth.duration_s, f0: lo, f1: hi, focus: null });
  return SM.estimateSymbolRate({ i: Array.from(r.iq.i), q: Array.from(r.iq.q), rate: r.iq.rate, n: r.iq.n });
}

const cases = [
  { sig: { type: 'psk', order: 2, symbol_rate: 20e3, frequency: 100e3, snr_db: 20 } },
  { sig: { type: 'psk', order: 4, symbol_rate: 50e3, frequency: -150e3, snr_db: 20, timing: 0.3 } },
  { sig: { type: 'psk', order: 8, symbol_rate: 31.25e3, frequency: 0, snr_db: 25, rolloff: 0.5 } },
  { sig: { type: 'qam', order: 16, symbol_rate: 25e3, frequency: 200e3, snr_db: 25 } },
  { sig: { type: 'qam', order: 64, symbol_rate: 12e3, frequency: -50e3, snr_db: 30 } },
  { sig: { type: 'fsk', order: 2, symbol_rate: 10e3, deviation: 10e3, frequency: 50e3, snr_db: 20 } },
  { sig: { type: 'fsk', order: 4, symbol_rate: 9.6e3, deviation: 12e3, frequency: -200e3, snr_db: 20 } },
  { sig: { type: 'ook', symbol_rate: 4e3, frequency: 300e3, snr_db: 20 } },
];

for (const { sig } of cases) {
  test(`${sig.type}${sig.order || ''} ${sig.symbol_rate / 1e3} kBd: SNR, centre and symbol rate measured from the file`, () => {
    const o = one(sig);
    const [lo, hi] = S.occupied(S.normalise({ sample_rate: FS, duration: 0.5, signals: [{ start: 0.05, duration: 0.4, ...sig }] }).signals[0], { sample_rate: FS });
    const snr = measuredSnr(o, lo, hi);
    assert.ok(Math.abs(snr - sig.snr_db) < 0.5, `SNR ${snr.toFixed(2)} dB, asked ${sig.snr_db}`);
    assert.ok(Math.abs(o.truth.snr_db - sig.snr_db) < 1e-9 && o.truth.symbol_rate === sig.symbol_rate);
    const est = symbolRate(o, lo, hi);
    assert.ok(est && Math.abs(est.rate / sig.symbol_rate - 1) < 0.01, `symbol rate ${est && est.rate} vs ${sig.symbol_rate}`);
    // the power-weighted centre of the box's spectrum is the signal's frequency
    const m = measureBox(o.reader, workerView(o.desc), { t0: 0.06, t1: 0.44, f0: lo, f1: hi });
    assert.ok(m.obwLo !== null && Math.abs((m.obwLo + m.obwHi) / 2 - sig.frequency) < sig.symbol_rate * 0.1, `centre ${(m.obwLo + m.obwHi) / 2}`);
    o.reader.close();
  });
}

test('tone: frequency to the bin, SNR over the whole band', () => {
  const o = one({ type: 'tone', frequency: 123456, snr_db: 30 });
  const m = measureBox(o.reader, workerView(o.desc), { t0: 0.06, t1: 0.44, f0: 120e3, f1: 127e3 });
  assert.ok(Math.abs(m.peakFreq - 123456) <= m.binHz, `peak ${m.peakFreq}`);
  const snr = measuredSnr(o, 120e3, 127e3);
  assert.ok(Math.abs(snr - 30) < 0.3, `SNR ${snr}`);
  o.reader.close();
});

test('chirp: starts and ends at the given frequencies; band-limited noise: its band', () => {
  const o = one({ type: 'chirp', frequency: -200e3, to: 100e3, snr_db: 30 });
  for (const [t, want] of [[0.06, -200e3 + 300e3 * (0.01 / 0.4)], [0.44, -200e3 + 300e3 * (0.39 / 0.4)]]) {
    const m = measureBox(o.reader, workerView(o.desc), { t0: t - 0.002, t1: t + 0.002, f0: -250e3, f1: 150e3 });
    assert.ok(Math.abs(m.peakFreq - want) < 3e3, `at ${t} s: ${m.peakFreq} vs ${want}`);
  }
  assert.strictEqual(o.truth.sweep_rate_hz_per_s, 300e3 / 0.4);
  o.reader.close();
  const n = one({ type: 'noise', frequency: 100e3, bandwidth: 50e3, snr_db: 15 });
  const pw = (f0, f1) => measureBox(n.reader, workerView(n.desc), { t0: 0.06, t1: 0.44, f0, f1 }).channelPowerDb;
  const inside = pw(80e3, 120e3), outside = [pw(20e3, 60e3), pw(140e3, 180e3)];
  for (const o of outside) assert.ok(Math.abs(inside - o - 10 * Math.log10(1 + 10 ** 1.5)) < 0.3, `in ${inside} out ${o}`);
  assert.ok(Math.abs(measuredSnr(n, 75e3, 125e3) - 15) < 0.5);
  n.reader.close();
});

test('annotations: one per signal with its true parameters; the viewer reads them as SigMF bands', () => {
  const dir = tmpdir(), base = path.join(dir, 'ex');
  S.writeRecording(S.EXAMPLE, base);
  const meta = JSON.parse(fs.readFileSync(`${base}.sigmf-meta`, 'utf8'));
  const d = describe(`${base}.sigmf-meta`);
  assert.strictEqual(d.annotations.length, S.EXAMPLE.signals.length);
  assert.deepStrictEqual(d.annotations.map((a) => a.label), ['tone', 'QPSK 50 kBd', '2FSK 10 kBd', '16QAM 25 kBd', 'OOK 2 kBd', 'chirp', 'noise']);
  const qpsk = meta.annotations[1];
  assert.deepStrictEqual(qpsk['rftoolbench:truth'], {
    type: 'psk', frequency_hz: 433.92e6 + 100e3, offset_hz: 100e3, start_s: 0.1, duration_s: 0.3, power_dbfs: qpsk['rftoolbench:truth'].power_dbfs,
    snr_db: 20, snr_bandwidth_hz: 50e3, order: 4, symbol_rate: 50e3, timing: 0, rolloff: 0.35,
  });
  assert.ok(Math.abs(qpsk['rftoolbench:truth'].snr_db - 20) < 1e-9);
  assert.strictEqual(qpsk['core:sample_start'], 100000);
  assert.strictEqual(qpsk['core:sample_count'], 300000);
  assert.strictEqual(qpsk['core:freq_lower_edge'], 433.92e6 + 100e3 - 50e3 * 1.35 / 2);
  assert.strictEqual(meta.global['rftoolbench:recipe'].seed, 1);
  assert.strictEqual(meta.global['core:datatype'], 'cf32_le');
});

test('repeatable: the same recipe and seed give the same bytes; another seed does not; adding a signal leaves the rest', () => {
  const dir = tmpdir(), bytes = (recipe, name) => { S.writeRecording(recipe, path.join(dir, name)); return [fs.readFileSync(path.join(dir, `${name}.sigmf-data`)), fs.readFileSync(path.join(dir, `${name}.sigmf-meta`))]; };
  const small = { ...S.EXAMPLE, duration: 0.2, signals: S.EXAMPLE.signals.slice(0, 3).map((s) => ({ ...s, start: 0, duration: 0.2 })) };
  const [a, am] = bytes(small, 'a'), [b, bm] = bytes(small, 'b');
  assert.ok(a.equals(b) && am.equals(bm), 'byte-identical');
  const [c] = bytes({ ...small, seed: 2 }, 'c');
  assert.ok(!a.equals(c));
  const first = S.render(small, { only: 1 }).iq, more = S.render({ ...small, signals: [...small.signals, { type: 'tone', frequency: 1e3, snr_db: 10 }] }, { only: 1 }).iq;
  assert.deepStrictEqual(Array.from(first), Array.from(more));
});

test('ci16_le output: scaled to full scale, clipping counted', () => {
  const dir = tmpdir();
  const ok = S.writeRecording({ duration: 0.01, datatype: 'ci16_le', noise_dbfs: -40, signals: [{ type: 'tone', frequency: 1e3, power_dbfs: -6 }] }, path.join(dir, 'q'));
  assert.strictEqual(ok.clipped, 0);
  const d = describe(ok.meta), r = new SampleReader(workerView(d)), iq = r.read(0, d.sampleCount);
  let p = 0;
  for (let i = 0; i < iq.length; i++) p += iq[i] * iq[i];
  r.close();
  assert.ok(Math.abs(10 * Math.log10(p / d.sampleCount) + 6) < 0.05, 'the tone is at -6 dBFS');
  const hot = S.writeRecording({ duration: 0.01, datatype: 'ci16_le', noise_dbfs: null, signals: [{ type: 'tone', power_dbfs: 6 }] }, path.join(dir, 'h'));
  assert.ok(hot.clipped > 0);
});

test('recipes: typos and impossible values are refused with what is wrong', () => {
  const bad = (r, re) => assert.throws(() => S.normalise(r), re);
  bad({ sample_rat: 1e6 }, /unknown recipe field "sample_rat"/);
  bad({ signals: [{ type: 'psk', symbol_rate: 1e3, snr: 10 }] }, /unknown field "snr"/);
  bad({ signals: [{ type: 'bpsk' }] }, /type must be one of/);
  bad({ signals: [{ type: 'tone' }] }, /snr_db or power_dbfs/);
  bad({ signals: [{ type: 'tone', snr_db: 1, power_dbfs: -10 }] }, /snr_db or power_dbfs/);
  bad({ noise_dbfs: null, signals: [{ type: 'tone', snr_db: 10 }] }, /needs a number and noise/);
  bad({ signals: [{ type: 'tone', frequency: 600e3, snr_db: 10 }] }, /within ±500000/);
  bad({ signals: [{ type: 'psk', symbol_rate: 400e3, frequency: 300e3, snr_db: 10 }] }, /outside ±500000/);
  bad({ signals: [{ type: 'tone', start: 0.9, duration: 0.2, snr_db: 10 }] }, /within the recording/);
  bad({ signals: [{ type: 'psk', order: 16, symbol_rate: 1e3, snr_db: 10 }] }, /PSK order/);
  bad({ seed: -1 }, /seed/);
  bad({ datatype: 'cu8' }, /datatype must be one of/);
  bad({ duration: 1e9 }, /at most/);
  bad({ duration: 1e-5 }, /at least 16/);
  bad({ description: 5 }, /description must be text/);
  bad({ signals: [{ type: 'tone', snr_db: 10, label: 7 }] }, /label must be text/);
  bad({ signals: [{ type: 'tone', snr_db: 10, start: 0.1, duration: 1e-8 }] }, /shorter than one sample/);
  bad({ signals: [{ type: 'tone', power_dbfs: 1000 }] }, /power_dbfs/);
  // a band ending exactly at the Nyquist edge is outside it
  bad({ signals: [{ type: 'noise', bandwidth: 200e3, frequency: 400e3, snr_db: 10 }] }, /outside ±500000/);
  S.normalise({ signals: [{ type: 'tone', power_dbfs: 6 }], noise_dbfs: null });
  // a level the file cannot hold, however it is reached
  bad({ signals: [{ type: 'tone', snr_db: 400 }] }, /comes to 350\.0 dBFS; at most \+20/);
  bad({ noise_dbfs: 30 }, /noise_dbfs must be a number \(dBFS\), at most \+20/);
  bad({ signals: [{ type: 'noise', bandwidth: 1e6, snr_db: 10 }] }, /under the sample rate/);
  S.normalise(S.EXAMPLE);
});

test('writeRecording: makes the output folder; a failed metadata write leaves no data file behind', () => {
  const dir = tmpdir(), r = { duration: 0.01, signals: [{ type: 'tone', snr_db: 10 }] };
  const out = S.writeRecording(r, path.join(dir, 'new', 'deeper', 'x'));
  assert.ok(fs.existsSync(out.meta) && fs.existsSync(out.data));
  fs.mkdirSync(path.join(dir, 'y.sigmf-meta')); // the metadata's name taken by a folder: its write fails
  assert.throws(() => S.writeRecording(r, path.join(dir, 'y')));
  assert.ok(!fs.existsSync(path.join(dir, 'y.sigmf-data')));
  // ours or not: nothing there, or written here, is ours; anything else is not
  assert.ok(S.isOurs(path.join(dir, 'none')) && S.isOurs(path.join(dir, 'new', 'deeper', 'x')));
  fs.writeFileSync(path.join(dir, 'z.sigmf-data'), '');
  assert.ok(!S.isOurs(path.join(dir, 'z')));
});

test('outputBase: beside the recipe, or its "output"', () => {
  assert.strictEqual(S.outputBase('/w/tests/bursts.recipe.json', {}), '/w/tests/bursts');
  assert.strictEqual(S.outputBase('/w/tests/bursts.json', {}), '/w/tests/bursts');
  assert.strictEqual(S.outputBase('/w/tests/bursts.json', { output: '../data/b.sigmf-meta' }), '/w/data/b');
});

test('the command: a recipe from the explorer or the open editor, written beside it, opened; a recording not made here is not overwritten silently', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  t.after(uninstall);
  delete require.cache[require.resolve('../src/synthcmd')];
  const cmd = require('../src/synthcmd');
  const dir = tmpdir(), recipe = path.join(dir, 'bursts.recipe.json');
  fs.writeFileSync(recipe, JSON.stringify({ duration: 0.05, signals: [{ type: 'psk', symbol_rate: 10e3, snr_db: 20 }] }));
  stub.vscode.window.withProgress = (o, fn) => fn();
  stub.vscode.window.showWarningMessage = async (msg) => { stub.log.warn.push(msg); return stub.answers.info.shift(); };
  await cmd.generate(stub.vscode.Uri.file(recipe));
  assert.deepStrictEqual(stub.log.error, []);
  const meta = path.join(dir, 'bursts.sigmf-meta');
  assert.ok(fs.existsSync(meta) && fs.existsSync(path.join(dir, 'bursts.sigmf-data')));
  const open = stub.log.commands.find((c) => c[0] === 'vscode.openWith');
  assert.ok(open && open[1].fsPath === meta && open[2] === 'rftoolbench.iqViewer');
  // regenerating its own output: no question
  await cmd.generate(stub.vscode.Uri.file(recipe));
  assert.strictEqual(stub.log.warn.length, 0);
  // someone else's recording of the same name: asked, and kept when declined
  const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
  m.global['core:recorder'] = 'a real receiver';
  fs.writeFileSync(meta, JSON.stringify(m));
  stub.answers.info.push(undefined);
  await cmd.generate(stub.vscode.Uri.file(recipe));
  assert.ok(/not generated here/.test(stub.log.warn[0]));
  assert.strictEqual(JSON.parse(fs.readFileSync(meta, 'utf8')).global['core:recorder'], 'a real receiver');
  // the open editor's (unsaved) text, and its errors
  stub.vscode.window.activeTextEditor = { document: { uri: stub.vscode.Uri.file(path.join(dir, 'x.json')), fileName: path.join(dir, 'x.json'), getText: () => '{"signals": [{"type": "tone", "snr": 3}]}' } };
  await cmd.generate();
  assert.ok(/unknown field "snr"/.test(stub.log.error[0]), stub.log.error[0]);
  // an untitled editor: asked where to save
  stub.vscode.window.activeTextEditor = { document: { uri: { scheme: 'untitled', toString: () => 'untitled:1' }, isUntitled: true, languageId: 'json', fileName: 'Untitled-1', getText: () => '{"duration": 0.02, "signals": [{"type": "tone", "snr_db": 10}]}' } };
  const saved = path.join(dir, 'picked.sigmf-meta');
  stub.vscode.window.showSaveDialog = async () => stub.vscode.Uri.file(saved);
  await cmd.generate();
  assert.ok(fs.existsSync(saved) && fs.existsSync(path.join(dir, 'picked.sigmf-data')));
  // the explorer's file, open with unsaved changes: the editor's text
  const dirty = path.join(dir, 'dirty.recipe.json');
  fs.writeFileSync(dirty, '{"signals": []}');
  stub.vscode.workspace.textDocuments = [{ uri: stub.vscode.Uri.file(dirty), getText: () => '{"duration": 0.02, "signals": [{"type": "tone", "snr_db": 10, "label": "unsaved"}]}' }];
  await cmd.generate(stub.vscode.Uri.file(dirty));
  assert.ok(/unsaved/.test(fs.readFileSync(path.join(dir, 'dirty.sigmf-meta'), 'utf8')));
  stub.vscode.workspace.textDocuments = [];
  // a JSON file that is not a recipe: said so
  const other = path.join(dir, 'package.json');
  fs.writeFileSync(other, '{"name": "x"}');
  const errors = stub.log.error.length;
  await cmd.generate(stub.vscode.Uri.file(other));
  assert.ok(/not a recipe/.test(stub.log.error[errors]), stub.log.error[errors]);
  // an open recipe with a JSON error: the error, not an offer to start over
  stub.vscode.window.activeTextEditor = { document: { uri: stub.vscode.Uri.file(path.join(dir, 'broken.recipe.json')), fileName: path.join(dir, 'broken.recipe.json'), languageId: 'json', getText: () => '{"signals": [' } };
  const before = stub.log.error.length;
  await cmd.generate();
  assert.match(stub.log.error[before], /broken\.recipe\.json: /);
  // nothing to generate from: offers the example
  stub.vscode.window.activeTextEditor = undefined;
  stub.answers.info.push(undefined);
  await cmd.generate();
  assert.ok(/start from an example/.test(stub.log.info.at(-1)));
});

test('tools/synth.js: writes beside the recipe or to --out; prints the example', () => {
  const { execFileSync } = require('child_process');
  const dir = tmpdir(), recipe = path.join(dir, 'r.json'), cli = path.join(__dirname, '..', 'tools', 'synth.js');
  fs.writeFileSync(recipe, execFileSync(process.execPath, [cli, '--example']));
  const small = JSON.parse(fs.readFileSync(recipe, 'utf8'));
  small.duration = 0.05; small.signals = [{ type: 'tone', snr_db: 10 }];
  fs.writeFileSync(recipe, JSON.stringify(small));
  const out = execFileSync(process.execPath, [cli, recipe, '--out', path.join(dir, 'o.sigmf-meta')], { encoding: 'utf8' });
  assert.deepStrictEqual(out.trim().split('\n'), [path.join(dir, 'o.sigmf-meta'), path.join(dir, 'o.sigmf-data')]);
  // --out before the recipe; into a folder not there yet
  const nested = path.join(dir, 'sub', 'p');
  execFileSync(process.execPath, [cli, '--out', nested, recipe], { encoding: 'utf8' });
  assert.ok(fs.existsSync(`${nested}.sigmf-data`));
  const fails = (args, re) => assert.throws(() => execFileSync(process.execPath, [cli, ...args], { stdio: 'pipe' }), (e) => re.test(String(e.stderr)));
  fails([recipe, '--out'], /--out needs a file name/);
  fails([recipe, '--out', '--force'], /--out needs a file name/);
  fails([recipe, '--bogus'], /unknown option --bogus/);
  fails([recipe, recipe], /one recipe at a time/);
  // someone else's recording: refused without --force
  const theirs = path.join(dir, 'theirs');
  fs.writeFileSync(`${theirs}.sigmf-meta`, JSON.stringify({ global: { 'core:recorder': 'a receiver' } }));
  fails([recipe, '--out', theirs], /give --force/);
  assert.ok(/a receiver/.test(fs.readFileSync(`${theirs}.sigmf-meta`, 'utf8')));
  execFileSync(process.execPath, [cli, recipe, '--out', theirs, '--force'], { stdio: 'pipe' });
  assert.ok(!/a receiver/.test(fs.readFileSync(`${theirs}.sigmf-meta`, 'utf8')));
  fs.writeFileSync(recipe, '{"signals": [{"type": "nope"}]}');
  assert.throws(() => execFileSync(process.execPath, [cli, recipe], { stdio: 'pipe' }), /type must be one of/);
});
