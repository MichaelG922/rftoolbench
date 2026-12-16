'use strict';
// The command line (src/cli.js, bin/rftoolbench.js): render gives the same PNG every time and puts signals where they are;
// measure gives the viewer's own numbers (through the worker pool, as the viewer gets them); errors are clear.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const vm = require('vm');
const { execFileSync, spawnSync } = require('child_process');
const cli = require('../src/cli');
const synth = require('../src/synth');
const { describe, workerView } = require('../src/iq/formats');
const { Pool } = require('../src/dsp/pool');
const { tmpdir, tones, encode } = require('./fixtures');

const BIN = path.join(__dirname, '..', 'bin', 'rftoolbench.js');
const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });

/** A small generated recording (seeded: the same every run): a tone and a QPSK burst. */
function fixture() {
  const dir = tmpdir(), base = path.join(dir, 'fx');
  synth.writeRecording({
    sample_rate: 1e6, duration: 0.4, center_frequency: 100e6, seed: 3, noise_dbfs: -50,
    signals: [{ type: 'tone', frequency: -250e3, snr_db: 50, phase: 0 }, { type: 'psk', order: 4, symbol_rate: 40e3, frequency: 150e3, start: 0.1, duration: 0.2, snr_db: 25 }],
  }, base);
  return { dir, meta: `${base}.sigmf-meta` };
}

/** A PNG's size and RGBA pixels (filter type 0 rows, as cli.png writes). */
function decodePng(buf) {
  assert.deepStrictEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let o = 8, w = 0, h = 0;
  const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8), data = buf.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); assert.strictEqual(data[8], 8); assert.strictEqual(data[9], 6); }
    if (type === 'IDAT') idat.push(data);
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  assert.strictEqual(raw.length, (w * 4 + 1) * h);
  const px = (x, y) => { const i = y * (w * 4 + 1) + 1 + 4 * x; return [raw[i], raw[i + 1], raw[i + 2], raw[i + 3]]; };
  return { w, h, px };
}

test('render: the same input gives the same PNG; signals sit where they are; the spectrum line too', () => {
  const { dir, meta } = fixture();
  const a = path.join(dir, 'a.png'), b = path.join(dir, 'b.png');
  for (const out of [a, b]) assert.strictEqual(run('render', meta, '--width', '400', '--height', '200', '--out', out).status, 0);
  assert.ok(fs.readFileSync(a).equals(fs.readFileSync(b)), 'byte-identical');
  const img = decodePng(fs.readFileSync(a));
  assert.deepStrictEqual([img.w, img.h], [400, 200]);
  // the tone (-250 kHz of a 1 MHz span) is the brightest column: x = (0.25 / 1) * 400 = 100
  const lum = (x, y) => img.px(x, y).slice(0, 3).reduce((s, v) => s + v, 0);
  let best = 0;
  for (let x = 0; x < img.w; x++) if (lum(x, 100) > lum(best, 100)) best = x;
  assert.ok(Math.abs(best - 100) <= 1, `tone at x=${best}`);
  // the burst (150 kHz, 0.1..0.3 s) lights its band only while it is on: x = 0.65 * 400 = 260, y = 100 vs y = 20
  assert.ok(lum(260, 100) > lum(260, 20) + 60, `burst ${lum(260, 100)} vs before it ${lum(260, 20)}`);
  // a narrower box: --freq is absolute, --offset relative, the same image
  const c = path.join(dir, 'c.png'), d = path.join(dir, 'd.png');
  run('render', meta, '--freq', '100.1M:100.2M', '--time', '0.1:0.3', '--out', c, '--width', '128', '--height', '64');
  run('render', meta, '--offset', '100k:200k', '--time', '0.1:0.3', '--out', d, '--width', '128', '--height', '64');
  assert.ok(fs.readFileSync(c).equals(fs.readFileSync(d)));
  // the spectrum: the trace's highest point is over the tone
  const s = path.join(dir, 's.png');
  const info = JSON.parse(run('render', meta, '--kind', 'spectrum', '--out', s, '--width', '400', '--height', '200').stdout);
  assert.strictEqual(info.png, s);
  const sp = decodePng(fs.readFileSync(s));
  let top = { x: -1, y: 1e9 };
  for (let x = 0; x < sp.w; x++) for (let y = 0; y < sp.h; y++) { const [r, g, bb] = sp.px(x, y); if (r === 47 && g === 140 && bb === 255 && y < top.y) top = { x, y }; }
  assert.ok(Math.abs(top.x - 100) <= 1, `spectrum peak at x=${top.x}`);
});

test('measure: the viewer\'s numbers, through the worker pool as the viewer gets them', async (t) => {
  const { meta } = fixture();
  const d = describe(meta), pool = new Pool(1);
  t.after(() => pool.dispose());
  const box = { t0: 0.12, t1: 0.28, f0: 110e3, f1: 190e3 };
  const viewerMeasure = await pool.analyse('measure', workerView(d), { ...box, window: 'hann' });
  const viewerTd = await pool.analyse('timedomain', workerView(d), { ...box, focus: null, window: 'hann' });
  const sandbox = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'media', 'signal.js'), 'utf8'), sandbox);
  const est = sandbox.SignalMath.estimateSymbolRate(viewerTd.iq), cc = sandbox.SignalMath.ccdf(viewerTd.iq);
  const r = JSON.parse(run('measure', meta, '--time', '0.12:0.28', '--offset', '110k:190k').stdout);
  assert.strictEqual(r.measure.channel_power_dbfs, viewerMeasure.channelPowerDb);
  assert.strictEqual(r.measure.cn_db, viewerMeasure.cnDb);
  assert.strictEqual(r.measure.occupied_bandwidth_hz, viewerMeasure.obwHz);
  assert.strictEqual(r.measure.peak_frequency_hz, 100e6 + viewerMeasure.peakFreq);
  assert.strictEqual(r.time_domain.symbol_rate.rate_hz, est.rate);
  assert.strictEqual(r.time_domain.ccdf.papr_db, cc.papr);
  assert.strictEqual(r.time_domain.iq_rate_hz, viewerTd.iq.rate);
  // and against stored values, with tolerances (what a CI check of DSP code would do)
  assert.ok(Math.abs(r.time_domain.symbol_rate.rate_hz - 40e3) < 40, `symbol rate ${r.time_domain.symbol_rate.rate_hz}`);
  assert.ok(Math.abs(r.measure.channel_power_dbfs - (-50 + 25 + 10 * Math.log10(40e3 / 1e6))) < 0.3, `power ${r.measure.channel_power_dbfs}`);
  assert.ok(r.time_domain.carrier_lines.x4 && Math.abs(r.time_domain.carrier_lines.x4.frequency_hz) < 2e3, 'QPSK: an x^4 line at 4 x its (zero) offset');
  const noTd = JSON.parse(run('measure', meta, '--no-time-domain').stdout);
  assert.ok(!('time_domain' in noTd) && noTd.box.low_hz === 100e6 - 500e3 && noTd.box.end_s === 0.4);
});

test('a raw file with its metadata given on the command line; errors are clear and exit non-zero', () => {
  const dir = tmpdir(), raw = path.join(dir, 'capture.bin');
  fs.writeFileSync(raw, encode(tones(20000, 48e3, [{ f: 6e3, amp: 0.5 }]), 'ci16_le'));
  let r = run('measure', raw, '--no-time-domain');
  assert.strictEqual(r.status, 1);
  assert.ok(/unknown datatype and sampleRate \(give --datatype \/ --sample-rate\)/.test(r.stderr), r.stderr);
  r = run('measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--center', '0', '--offset', '5k:7k', '--no-time-domain');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(Math.abs(JSON.parse(r.stdout).measure.peak_frequency_hz - 6e3) < 50);
  for (const [args, re, code] of [
    [['render'], /usage/, 2], [['frobnicate', raw], /usage/, 2], [['measure', raw, '--bogus'], /unknown option --bogus/, 2],
    [['measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--time', '5:6'], /outside the recording/, 1],
    [['measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--time', '0.2:0.1'], /end must come after/, 1],
    [['render', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--kind', 'waterfall'], /spectrogram or spectrum/, 1],
    [['render', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--width', '5'], /16 to 8192/, 1],
    [['measure', path.join(dir, 'missing.cf32')], /not found|ENOENT|no such/i, 1],
  ]) {
    r = run(...args);
    assert.strictEqual(r.status, code, `${args.join(' ')}: ${r.stderr}`);
    assert.ok(re.test(r.stderr), `${args.join(' ')}: ${r.stderr}`);
  }
});

test('png: a valid image of the given pixels', () => {
  const rgba = new Uint8Array(3 * 2 * 4).map((_, i) => (i * 37) & 255);
  const img = decodePng(cli.png(3, 2, rgba));
  assert.deepStrictEqual(img.px(2, 1), [...rgba.subarray(20, 24)]);
});
