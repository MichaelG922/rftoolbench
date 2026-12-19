'use strict';
// The command line (src/cli.js, bin/rftoolbench.js): render gives the same PNG every time and puts signals where they are;
// measure gives the viewer's own numbers (through the worker pool, as the viewer gets them); errors are clear.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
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

/** A PNG's size and RGBA pixels (filter type 0 rows, as cli.png writes: RGBA, or palette indices for a spectrogram). Each
 *  chunk's CRC checked. */
function decodePng(buf) {
  assert.deepStrictEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let o = 8, w = 0, h = 0, type6 = true, plte = null;
  const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8), data = buf.subarray(o + 8, o + 8 + len);
    assert.strictEqual(buf.readUInt32BE(o + 8 + len), zlib.crc32 ? zlib.crc32(buf.subarray(o + 4, o + 8 + len)) >>> 0 : buf.readUInt32BE(o + 8 + len), `${type} CRC`);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); assert.strictEqual(data[8], 8); assert.ok(data[9] === 6 || data[9] === 3); type6 = data[9] === 6; }
    if (type === 'PLTE') plte = data;
    if (type === 'IDAT') idat.push(data);
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), bpp = type6 ? 4 : 1;
  assert.strictEqual(raw.length, (w * bpp + 1) * h);
  assert.ok(type6 || (plte && plte.length % 3 === 0 && plte.length >= 3 && plte.length <= 3 * 256), 'a palette of 1 to 256 colours');
  if (!type6) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) assert.ok(3 * raw[y * (w + 1) + 1 + x] < plte.length, 'indices within the palette');
  const px = (x, y) => {
    const i = y * (w * bpp + 1) + 1 + bpp * x;
    return type6 ? [raw[i], raw[i + 1], raw[i + 2], raw[i + 3]] : [plte[3 * raw[i]], plte[3 * raw[i] + 1], plte[3 * raw[i] + 2], 255];
  };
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
    // values checked, not guessed at
    [['render', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--colormap', 'plasma'], /--colormap: one of (?=.*nightfire)(?=.*gray)/, 1],
    [['render', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--fft', '1000'], /power of two/, 1],
    [['render', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--fft', '-4096'], /power of two/, 1],
    [['render', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--width', '0x100'], /whole number of pixels/, 1],
    [['render', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--height', '1e3'], /whole number of pixels/, 1],
    [['render', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--range', '-20:-100'], /HI above LO/, 1],
    [['measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--time', '0:1m'], /not a time/, 1],
    [['measure', raw, '--datatype', 'ci16_le', '--sample-rate', '0'], /--sample-rate must be above 0/, 1],
    [['measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--freq', '1k:2k'], /centre frequency is unknown/, 1],
    [['measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--time', '0.1:0.2', '--focus', '0.3'], /outside the box/, 1],
    // the command line itself
    [['measure', raw, '--time', '0:1', '--time', '0:2'], /--time given twice/, 2],
    [['measure', raw, '--sample-rate', '--datatype', 'ci16_le'], /--sample-rate needs a value/, 2],
    [['measure', raw, '--sample-rate='], /--sample-rate needs a value/, 2],
    [['measure', raw, '--no-time-domain=1'], /takes no value/, 2],
    [['measure', raw, '--out', 'x.png'], /--out is for render, not measure/, 2],
    [['render', raw, '--focus', '0.1'], /--focus is for measure, not render/, 2],
    // from the second review
    [['measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--time', '0.1:0.1001'], /Time \/ IQ needs at least 64/, 1],
    [['measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--focus', '0.1', '--no-time-domain'], /--focus places the Time \/ IQ window/, 1],
    [['measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--member', 'x'], /--member is for \.npz files/, 1],
    [['render', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--kind', 'spectrum', '--colormap', 'bogus'], /--colormap: one of/, 1],
    [['render', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--fft', '32'], /from 64/, 1],
    [['measure', raw, '--bogus', '-h'], /^$/, 0],
  ]) {
    r = run(...args);
    assert.strictEqual(r.status, code, `${args.join(' ')}: ${r.stderr}`);
    assert.ok(re.test(r.stderr), `${args.join(' ')}: ${r.stderr}`);
  }
  // micro as u, the micro sign or Greek mu
  for (const mu of ['us', '\u00b5s', '\u03bcs']) {
    r = run('measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--time', `100000${mu}:300000${mu}`, '--no-time-domain');
    assert.strictEqual(r.status, 0, `${mu}: ${r.stderr}`);
    assert.ok(Math.abs(JSON.parse(r.stdout).box.start_s - 0.1) < 1e-9, mu);
  }
  // --help: the usage on stdout, success
  r = run('--help');
  assert.strictEqual(r.status, 0);
  assert.ok(/usage:/.test(r.stdout) && /--focus/.test(r.stdout));
  // --opt=value, times in ms, a k FFT size; no centre: absolute frequencies null, offsets given
  const png = path.join(dir, 'k.png');
  r = run('render', raw, '--datatype=ci16_le', '--sample-rate=48k', '--time=100ms:300ms', '--fft=1k', `--out=${png}`, '--colormap=gray');
  assert.strictEqual(r.status, 0, r.stderr);
  const info = JSON.parse(r.stdout);
  assert.strictEqual(info.fft_size, 1024);
  assert.ok(Math.abs(info.box.start_s - 0.1) < 1e-12 && Math.abs(info.box.end_s - 0.3) < 1e-12);
  assert.strictEqual(info.box.low_hz, null);
  assert.strictEqual(info.box.offset_low_hz, -24000);
  r = run('measure', raw, '--datatype', 'ci16_le', '--sample-rate', '48k', '--no-time-domain');
  const m = JSON.parse(r.stdout);
  assert.strictEqual(m.center_frequency_hz, null);
  assert.strictEqual(m.measure.peak_frequency_hz, null);
  assert.ok(Math.abs(m.measure.peak_offset_hz - 6e3) < 50);
});

test('measure --focus: the I/Q window sits around the given time, as the viewer\'s playhead', () => {
  const dir = tmpdir(), base = path.join(dir, 'long');
  // 3 s at 1 Msps: a box this long is cut to a window (about 1 s); noise early on, PSK late
  synth.writeRecording({ sample_rate: 1e6, duration: 3, seed: 2, noise_dbfs: -50, signals: [
    { type: 'psk', order: 2, symbol_rate: 50e3, frequency: 0, start: 1.9, duration: 1.05, snr_db: 25 },
  ] }, base);
  const at = (focus) => {
    const r = run('measure', `${base}.sigmf-meta`, '--offset', '-100k:100k', ...(focus === null ? [] : ['--focus', focus]));
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).time_domain;
  };
  const early = at('0.8s'), late = at('2450ms');
  assert.ok(early.whole_box === false && late.whole_box === false);
  const mid = (td) => td.iq_start_s + td.iq_samples / td.iq_rate_hz / 2;
  assert.ok(Math.abs(mid(early) - 0.8) < 0.01, `early window centred at ${mid(early)}`);
  assert.ok(Math.abs(mid(late) - 2.45) < 0.01, `late window centred at ${mid(late)}`);
  assert.strictEqual(early.symbol_rate, null, 'noise only around 0.8 s');
  assert.ok(late.symbol_rate && Math.abs(late.symbol_rate.rate_hz - 50e3) < 500, JSON.stringify(late.symbol_rate));
});

test('render: the default name carries an .npz member; stdout closed early is not an error', () => {
  const dir = tmpdir(), npz = path.join(dir, 'caps.npz');
  // two complex64 arrays in an uncompressed .npz (a zip of .npy files): the first and a second named "b"
  const npy = (n) => {
    const head = `{'descr': '<c8', 'fortran_order': False, 'shape': (${n},), }`;
    const pad = 64 - ((10 + head.length + 1) % 64);
    const h = Buffer.from(`${head}${' '.repeat(pad)}\n`);
    const pre = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0, h.length & 255, h.length >> 8]);
    const data = Buffer.alloc(8 * n);
    for (let k = 0; k < n; k++) { data.writeFloatLE(Math.cos(k * 0.3), 8 * k); data.writeFloatLE(Math.sin(k * 0.3), 8 * k + 4); }
    return Buffer.concat([pre, h, data]);
  };
  fs.writeFileSync(npz, zipStore([['a.npy', npy(4096)], ['b.npy', npy(4096)]]));
  const r = run('render', npz, '--member', 'b', '--sample-rate', '1M', '--width', '64', '--height', '32');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(r.stdout).png, path.join(dir, 'caps.npz.b.64x32.spectrogram.png'));
  // `| head -c1`: the reader goes away; no EPIPE trace
  const sh = spawnSync('/bin/sh', ['-c', `"${process.execPath}" "${BIN}" measure "${npz}" --sample-rate 1M --no-time-domain | head -c1`], { encoding: 'utf8' });
  assert.ok(!/EPIPE|Error/.test(sh.stderr), sh.stderr);
});

/** A zip of stored (uncompressed) entries: [[name, Buffer]]. */
function zipStore(entries) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const local = [], central = [];
  let off = 0;
  for (const [name, data] of entries) {
    const n = Buffer.from(name), c = crc(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(c, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(c, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    local.push(lh, n, data); central.push(ch, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...local, cd, end]);
}

test('png: a valid image of the given pixels', () => {
  const rgba = new Uint8Array(3 * 2 * 4).map((_, i) => (i * 37) & 255);
  const img = decodePng(cli.png(3, 2, rgba));
  assert.deepStrictEqual(img.px(2, 1), [...rgba.subarray(20, 24)]);
});

test('output that cannot be written (a full disk) is one line and exit 1; a reader stopping early is not an error', { skip: !fs.existsSync('/dev/full') && 'no /dev/full' }, () => {
  const dir = tmpdir(), rec = path.join(dir, 'x.cf32');
  fs.writeFileSync(rec, Buffer.alloc(8 * 4096));
  fs.writeFileSync(`${rec}.meta.json`, JSON.stringify({ sample_rate_hz: 48000 }));
  const fd = fs.openSync('/dev/full', 'w');
  try {
    const r = spawnSync(process.execPath, [BIN, 'measure', rec, '--no-time-domain'], { encoding: 'utf8', stdio: ['ignore', fd, 'pipe'] });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /^rftoolbench: cannot write the output: ENOSPC \(no space left on the device\)\n$/);
  } finally { fs.closeSync(fd); }
});

test('render: a large render on worker threads gives the same PNG as one thread; spectrograms are palette PNGs', () => {
  const { dir, meta } = (() => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rftb-big-')), base = path.join(d, 'big');
    require('../src/synth').writeRecording({ sample_rate: 2e6, duration: 1.5, seed: 4, noise_dbfs: -50,
      signals: [{ type: 'tone', frequency: 3e5, snr_db: 30 }, { type: 'fsk', order: 2, symbol_rate: 9600, deviation: 2400, frequency: -2e5, start: 0.2, duration: 1, snr_db: 20 }] }, base);
    return { dir: d, meta: `${base}.sigmf-meta` };
  })();
  try {
    const one = path.join(dir, 'one.png'), many = path.join(dir, 'many.png');
    const r1 = spawnSync(process.execPath, [BIN, 'render', meta, '--width', '512', '--height', '400', '--out', one], { encoding: 'utf8', env: { ...process.env, RFTB_RENDER_THREADS: '1' } });
    const r2 = spawnSync(process.execPath, [BIN, 'render', meta, '--width', '512', '--height', '400', '--out', many], { encoding: 'utf8', env: { ...process.env, RFTB_RENDER_THREADS: '4' } });
    assert.strictEqual(r1.status, 0, r1.stderr);
    assert.strictEqual(r2.status, 0, r2.stderr);
    assert.ok(fs.readFileSync(one).equals(fs.readFileSync(many)), 'byte-identical');
    assert.strictEqual(fs.readFileSync(one)[25], 3, 'colour type 3: indexed');
    const { w, h, px } = decodePng(fs.readFileSync(many));
    assert.deepStrictEqual([w, h], [512, 400]);
    // the tone at +300 kHz of the +-1 MHz span: a bright column at 0.65 of the width, all the way down
    const x = Math.round(0.65 * 512), lum = (p) => p[0] + p[1] + p[2];
    assert.ok(lum(px(x, 200)) > lum(px(x - 40, 200)) + 60, `${px(x, 200)} vs ${px(x - 40, 200)}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// #17: a rate that may be a tone's carries what else it may be, the pair as offsets from the box centre
test('measure: a two-tone test and an FM test tone come with or_two_tones_offset_hz / or_fm_tone_hz (#17)', () => {
  const dir = tmpdir(), FS = 250e3, N = 125000, P = 2 * Math.PI;
  const write = (name, at) => {
    const buf = new Float32Array(2 * N);
    let seed = 1;
    const u = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5; };
    for (let k = 0; k < N; k++) { const [a, b] = at(k); buf[2 * k] = 0.3 * a + 0.003 * u(); buf[2 * k + 1] = 0.3 * b + 0.003 * u(); }
    const base = path.join(dir, name);
    fs.writeFileSync(`${base}.sigmf-data`, Buffer.from(buf.buffer));
    fs.writeFileSync(`${base}.sigmf-meta`, JSON.stringify({ global: { 'core:datatype': 'cf32_le', 'core:sample_rate': FS, 'core:version': '1.0.0' }, captures: [{ 'core:sample_start': 0, 'core:frequency': 0 }], annotations: [] }));
    return `${base}.sigmf-meta`;
  };
  try {
    const tt = write('tt', (k) => [0.5 * (Math.cos((P * 700 * k) / FS) + Math.cos((P * 1900 * k) / FS)), 0.5 * (Math.sin((P * 700 * k) / FS) + Math.sin((P * 1900 * k) / FS))]);
    // a box centred on +2 kHz: the tones sit at -1300 and -100 Hz from it
    const a = JSON.parse(run('measure', tt, '--offset=0:4k').stdout).time_domain.symbol_rate;
    assert.ok(a && Math.abs(a.rate_hz - 1200) < 12, JSON.stringify(a));
    assert.ok(a.or_two_tones_offset_hz && Math.abs(a.or_two_tones_offset_hz[0] + 1300) < 20 && Math.abs(a.or_two_tones_offset_hz[1] + 100) < 20, JSON.stringify(a));
    let ph = 0;
    const fmTone = write('fm', (k) => { ph += (P * 3000 * Math.sin((P * 1000 * k) / FS)) / FS; return [Math.cos(ph), Math.sin(ph)]; });
    const b = JSON.parse(run('measure', fmTone, '--offset=-6.25k:6.25k').stdout).time_domain.symbol_rate;
    assert.ok(b === null || Math.abs(b.or_fm_tone_hz - 1000) < 10, JSON.stringify(b));
    assert.ok(b === null || !('or_two_tones_offset_hz' in b), JSON.stringify(b));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
