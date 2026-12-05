'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { describe, filenameMetadata, writeSidecar, workerView } = require('../src/iq/formats');
const { parseDatatype } = require('../src/iq/datatypes');
const { SampleReader } = require('../src/iq/reader');
const { tmpdir, encode, wav } = require('./fixtures');

const IQ = Float64Array.from([0.5, -0.25, -1, 0.75, 0.125, 0, -0.5, 0.5]); // 4 samples

function readAll(d) {
  const r = new SampleReader(workerView(d));
  const out = r.read(0, d.sampleCount);
  r.close();
  return out;
}

function near(a, b, tol) {
  assert.strictEqual(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= tol, `[${i}] ${a[i]} vs ${b[i]}`);
}

test('raw datatypes round-trip through the reader', () => {
  const dir = tmpdir();
  for (const [ext, code, tol] of [['.cf32', 'cf32_le', 0], ['.cs16', 'ci16_le', 1e-4], ['.cs8', 'ci8', 1e-2], ['.cu8', 'cu8', 1e-2]]) {
    const p = path.join(dir, `x${ext}`);
    fs.writeFileSync(p, encode(IQ, code));
    writeSidecar(p + '.meta.json', { sample_rate_hz: 48000, center_frequency_hz: 1e8 });
    const d = describe(p);
    assert.strictEqual(d.datatype.code, code);
    assert.strictEqual(d.sampleCount, 4);
    assert.strictEqual(d.sampleRate, 48000);
    assert.strictEqual(d.sources.sampleRate, 'x' + ext + '.meta.json');
    near(readAll(d), IQ, tol);
  }
});

test('reads before / past the recording are zero-padded', () => {
  const dir = tmpdir();
  const p = path.join(dir, 'a_1Msps.cf32');
  fs.writeFileSync(p, encode(IQ, 'cf32_le'));
  const r = new SampleReader(workerView(describe(p)));
  near(r.read(-2, 4), [0, 0, 0, 0, 0.5, -0.25, -1, 0.75], 0);
  near(r.read(3, 3), [-0.5, 0.5, 0, 0, 0, 0], 0);
  r.close();
});

test('big-endian and real datatypes', () => {
  const be = parseDatatype('ci16_be');
  assert.strictEqual(be.le, false);
  const dir = tmpdir();
  const p = path.join(dir, 'b.sigmf-data');
  fs.writeFileSync(p, encode(IQ, 'ci16_be'));
  fs.writeFileSync(path.join(dir, 'b.sigmf-meta'), JSON.stringify({ global: { 'core:datatype': 'ci16_be', 'core:sample_rate': 1 } }));
  near(readAll(describe(p)), IQ, 1e-4);
  const real = parseDatatype('rf32_le');
  assert.strictEqual(real.sampleBytes, 4);
  assert.throws(() => parseDatatype('ci16'), /suffix/);
  assert.throws(() => parseDatatype('cu16_le'), /unsupported/);
});

test('SigMF metadata and annotations', () => {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, 'c.sigmf-data'), encode(IQ, 'cf32_le'));
  fs.writeFileSync(path.join(dir, 'c.sigmf-meta'), JSON.stringify({
    global: { 'core:datatype': 'cf32_le', 'core:sample_rate': 2e6 },
    captures: [{ 'core:sample_start': 0, 'core:frequency': 9.15e8, 'core:datetime': '2024-01-02T03:04:05Z' }],
    annotations: [{ 'core:sample_start': 1, 'core:sample_count': 2, 'core:freq_lower_edge': 9.149e8, 'core:freq_upper_edge': 9.151e8, 'core:label': 'burst' }],
  }));
  const d = describe(path.join(dir, 'c.sigmf-meta'));
  assert.strictEqual(d.dataPath, path.join(dir, 'c.sigmf-data'));
  assert.strictEqual(d.centerFreq, 9.15e8);
  assert.strictEqual(d.datetime, '2024-01-02T03:04:05Z');
  assert.deepStrictEqual(d.annotations[0], { sampleStart: 1, sampleCount: 2, freqLo: 9.149e8, freqHi: 9.151e8, label: 'burst' });
  assert.deepStrictEqual(d.missing, []);
});

test('SDRangel .sdriq header (16- and 24-bit)', () => {
  const dir = tmpdir();
  for (const bits of [16, 24]) {
    const h = Buffer.alloc(32);
    h.writeUInt32LE(48000, 0); h.writeBigUInt64LE(113500000n, 4); h.writeBigUInt64LE(1606139016114n, 12); h.writeUInt32LE(bits, 20);
    h.writeUInt32LE(zlib.crc32(h.subarray(0, 28)) >>> 0, 28);
    const body = bits === 16 ? encode(IQ, 'ci16_le') : Buffer.from(Int32Array.from(IQ, (v) => Math.round(v * 8388607)).buffer);
    const p = path.join(dir, `v${bits}.sdriq`);
    fs.writeFileSync(p, Buffer.concat([h, body]));
    const d = describe(p);
    assert.strictEqual(d.sampleRate, 48000);
    assert.strictEqual(d.centerFreq, 113500000);
    assert.strictEqual(d.datetime, '2020-11-23T13:43:36.114Z');
    assert.strictEqual(d.sampleCount, 4);
    near(readAll(d), IQ, 1e-4);
  }
  const bad = path.join(dir, 'bad.sdriq');
  fs.writeFileSync(bad, Buffer.alloc(40));
  assert.throws(() => describe(bad), /CRC/);
});

test('IQ WAV: PCM 8/16/24, float, auxi chunk, sidecar centre override', () => {
  const dir = tmpdir();
  for (const [opts, tol] of [[{ bits: 16 }, 1e-4], [{ bits: 24 }, 1e-6], [{ float: true }, 0], [{ bits: 8 }, 1e-2]]) {
    const p = path.join(dir, `w${opts.bits || 'f'}.wav`);
    fs.writeFileSync(p, wav(IQ, 96000, opts));
    const d = describe(p);
    assert.strictEqual(d.sampleRate, 96000);
    assert.strictEqual(d.sampleCount, 4);
    near(readAll(d), IQ, tol);
  }
  const p = path.join(dir, 'auxi.wav');
  fs.writeFileSync(p, wav(IQ, 96000, { auxiCenter: 118000000 }));
  let d = describe(p);
  assert.strictEqual(d.centerFreq, 118000000);
  assert.strictEqual(d.datetime, '2024-07-13T12:34:56.789Z');
  writeSidecar(p + '.meta.json', { center_frequency_hz: 119e6 });
  d = describe(p);
  assert.strictEqual(d.centerFreq, 119e6);
  const mono = path.join(dir, 'mono.wav');
  const buf = wav(IQ, 8000);
  buf.writeUInt16LE(1, 22); // channels
  fs.writeFileSync(mono, buf);
  assert.throws(() => describe(mono), /2-channel/);
});

test('raw file with no metadata reports what is missing', () => {
  const dir = tmpdir();
  const p = path.join(dir, 'mystery.raw');
  fs.writeFileSync(p, Buffer.alloc(64));
  const d = describe(p);
  assert.deepStrictEqual(d.missing, ['datatype', 'sampleRate']);
  writeSidecar(p + '.meta.json', { sample_rate_hz: 1e6, center_frequency_hz: 0, datatype: 'ci16_le' });
  const e = describe(p);
  assert.deepStrictEqual(e.missing, []);
  assert.strictEqual(e.sampleCount, 16);
});

test('file-name metadata (real recording names)', () => {
  assert.deepStrictEqual(filenameMetadata('20260929T003517Z_855.7000MHz_10Msps.cs8'), { sampleRate: 10e6, centerFreq: 855.7e6 });
  assert.deepStrictEqual(filenameMetadata('g001_912.6M_2359.3k.cs16'), { centerFreq: 912.6e6, sampleRate: 2359.3e3 });
  assert.deepStrictEqual(filenameMetadata('f1815.3_s19.2_bw20_0.08s_hackrf.cs8'), { centerFreq: 1815.3e6, sampleRate: 19.2e6 });
  assert.deepStrictEqual(filenameMetadata('gqrx_20230101_120000_145500000_2000000_fc.raw'),
    { centerFreq: 145500000, sampleRate: 2000000, datatype: 'cf32_le', datetime: '2023-01-01T12:00:00Z' });
  assert.deepStrictEqual(filenameMetadata('SDRSharp_20170807_193857Z_769656250Hz_IQ.wav'), { centerFreq: 769656250, datetime: '2017-08-07T19:38:57Z' });
  assert.deepStrictEqual(filenameMetadata('SDRSharp_20160101_231914Z_12kHz_IQ.wav'), { datetime: '2016-01-01T23:19:14Z' });
  assert.deepStrictEqual(filenameMetadata('baseband_145500000Hz_12-00-00_01-01-2024.wav'), { centerFreq: 145500000 });
  assert.deepStrictEqual(filenameMetadata('lora_mix_2Msps.cf32'), { sampleRate: 2e6 });
  assert.deepStrictEqual(filenameMetadata('p25_1_48000.raw'), {});
});
