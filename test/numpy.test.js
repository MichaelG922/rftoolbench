'use strict';
// NumPy .npy / .npz: headers, dtypes and shapes, zip (and zip64) members, scalar metadata, and the samples read back through
// the normal reader. Fixtures are written here byte by byte (no Python needed).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { describe, workerView } = require('../src/iq/formats');
const { parseHeader, npyDatatype, npzContents } = require('../src/iq/numpy');
const { SampleReader } = require('../src/iq/reader');
const { tmpdir } = require('./fixtures');

/** An .npy: header dict padded so the data starts on a 64-byte boundary, as NumPy writes it. */
function npy(descr, shape, data, { version = 1, fortran = false } = {}) {
  const dict = `{'descr': '${descr}', 'fortran_order': ${fortran ? 'True' : 'False'}, 'shape': (${shape.join(', ')}${shape.length === 1 ? ',' : ''}), }`;
  const pre = version === 1 ? 10 : 12;
  const total = Math.ceil((pre + dict.length + 1) / 64) * 64, hlen = total - pre;
  const head = Buffer.alloc(total, 0x20);
  Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, version, 0]).copy(head);
  if (version === 1) head.writeUInt16LE(hlen, 8); else head.writeUInt32LE(hlen, 8);
  head.write(dict, pre, 'latin1');
  head[total - 1] = 0x0a;
  return Buffer.concat([head, Buffer.from(data.buffer, data.byteOffset, data.byteLength)]);
}

/** A zip of `members` {name: Buffer}; `deflate` lists members to compress; `zip64` writes the zip64 end records and extra fields. */
function zip(members, { deflate = [], zip64 = false } = {}) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(members)) {
    const data = deflate.includes(name) ? zlib.deflateRawSync(raw) : raw, method = deflate.includes(name) ? 8 : 0;
    const crc = zlib.crc32(raw) >>> 0, nameBuf = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(zip64 ? 45 : 20, 4); lh.writeUInt16LE(method, 8); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, data);
    const extra = zip64 ? Buffer.alloc(28) : Buffer.alloc(0);
    if (zip64) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(24, 2); extra.writeBigUInt64LE(BigInt(raw.length), 4); extra.writeBigUInt64LE(BigInt(data.length), 12); extra.writeBigUInt64LE(BigInt(offset), 20); }
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(45, 4); ch.writeUInt16LE(45, 6); ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(zip64 ? 0xffffffff : data.length, 20); ch.writeUInt32LE(zip64 ? 0xffffffff : raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt16LE(extra.length, 30); ch.writeUInt32LE(zip64 ? 0xffffffff : offset, 42);
    central.push(ch, nameBuf, extra);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central), count = Object.keys(members).length, tail = [];
  if (zip64) {
    const e64 = Buffer.alloc(56);
    e64.writeUInt32LE(0x06064b50, 0); e64.writeBigUInt64LE(44n, 4); e64.writeBigUInt64LE(BigInt(count), 24); e64.writeBigUInt64LE(BigInt(count), 32);
    e64.writeBigUInt64LE(BigInt(cd.length), 40); e64.writeBigUInt64LE(BigInt(offset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(BigInt(offset + cd.length), 8); loc.writeUInt32LE(1, 16);
    tail.push(e64, loc);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(zip64 ? 0xffff : count, 8); eocd.writeUInt16LE(zip64 ? 0xffff : count, 10);
  eocd.writeUInt32LE(zip64 ? 0xffffffff : cd.length, 12); eocd.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  return Buffer.concat([...locals, cd, ...tail, eocd]);
}

const N = 1000;
const iq = (k) => [Math.cos(k / 7), Math.sin(k / 7) * 0.5];
const write = (name, buf) => { const p = path.join(tmpdir(), name); fs.writeFileSync(p, buf); return p; };
/** All samples of `file` as interleaved floats, through the reader the workers use. */
function samples(file, opts) {
  const d = describe(file, opts), r = new SampleReader(workerView(d));
  try { return { d, x: r.read(0, d.sampleCount) }; } finally { r.close(); }
}
function interleaved(T, scale = 1) {
  const a = new T(2 * N);
  for (let k = 0; k < N; k++) { const [i, q] = iq(k); a[2 * k] = i * scale; a[2 * k + 1] = q * scale; }
  return a;
}

test('.npy: complex64 / complex128 / big-endian, every header version, samples read back exactly', () => {
  const c64 = interleaved(Float32Array), c128 = interleaved(Float64Array);
  const be = Buffer.alloc(8 * N);
  for (let k = 0; k < 2 * N; k++) be.writeFloatBE(c64[k], 4 * k);
  for (const [name, descr, data, code] of [['a.npy', '<c8', c64, 'cf32_le'], ['b.npy', '<c16', c128, 'cf64_le'], ['c.npy', '>c8', new Uint8Array(be), 'cf32_be']]) {
    for (const version of [1, 2, 3]) {
      const f = write(`v${version}_${name}`, npy(descr, [N], data, { version }));
      const { d, x } = samples(f);
      assert.strictEqual(d.format, 'NumPy .npy');
      assert.strictEqual(d.datatype.code, code, name);
      assert.strictEqual(d.sampleCount, N);
      assert.strictEqual(d.dataOffset % 64, 0, 'data after the padded header');
      for (const k of [0, 1, 500, 999]) {
        assert.ok(Math.abs(x[2 * k] - c64[2 * k]) < 1e-6 && Math.abs(x[2 * k + 1] - c64[2 * k + 1]) < 1e-6, `${name} v${version} sample ${k}`);
      }
    }
  }
});

test('.npy: (N, 2) real pairs of each integer / float type, size-1 axes, and the scale of integers', () => {
  const cases = [['<f4', Float32Array, 1, 'cf32_le'], ['<f8', Float64Array, 1, 'cf64_le'], ['<i2', Int16Array, 32767, 'ci16_le'],
    ['|i1', Int8Array, 127, 'ci8'], ['<i4', Int32Array, 2147483647, 'ci32_le']];
  for (const [descr, T, full, code] of cases) {
    const f = write(`pairs${descr.slice(1)}.npy`, npy(descr, [N, 2], interleaved(T, full * 0.9)));
    const { d, x } = samples(f);
    assert.strictEqual(d.datatype.code, code);
    assert.strictEqual(d.sampleCount, N);
    assert.ok(Math.abs(x[2 * 3] - 0.9 * iq(3)[0]) < 0.02, `${descr}: I at full scale ${full} (8-bit: quantised, and scaled by 1/128)`);
  }
  const u8 = new Uint8Array(2 * N).fill(128);
  assert.strictEqual(samples(write('u8.npy', npy('|u1', [N, 2], u8))).d.datatype.code, 'cu8');
  assert.strictEqual(samples(write('row.npy', npy('<c8', [1, N], interleaved(Float32Array)))).d.sampleCount, N, '(1, N) is 1-D');
  assert.strictEqual(samples(write('col.npy', npy('<f4', [N, 1, 2], interleaved(Float32Array)))).d.sampleCount, N, '(N, 1, 2) is (N, 2)');
});

test('.npy: a 1-D real array is shown as real, with a note', () => {
  const f = write('real.npy', npy('<f4', [N], new Float32Array(N).fill(0.25)));
  const { d, x } = samples(f);
  assert.strictEqual(d.datatype.code, 'rf32_le');
  assert.strictEqual(d.sampleCount, N);
  assert.ok(d.notes.some((n) => /real-valued/.test(n)));
  assert.strictEqual(x[0], 0.25); assert.strictEqual(x[1], 0);
});

test('.npy: what is not IQ is refused with a reason', () => {
  const bad = [
    [npy('<c8', [N / 2, 2], interleaved(Float32Array)), /expected one dimension/],
    [npy('<f4', [N, 2], interleaved(Float32Array), { fortran: true }), /Fortran order/],
    [npy('<f4', [2, N], interleaved(Float32Array)), /\(2, N\).*x\.T/],
    [npy('<f4', [10, 10, 20], interleaved(Float32Array)), /not IQ/],
    [npy('<U8', [N], new Uint8Array(32 * N)), /not a sample type/],
    [npy('<f2', [N, 2], new Uint8Array(4 * N)), /not a sample type/],
    [Buffer.from('not numpy at all'), /no \\x93NUMPY magic/],
    [Buffer.concat([npy('<c8', [N], interleaved(Float32Array)).subarray(0, 6), Buffer.from([9, 0, 0, 0])]), /version 9/],
  ];
  bad.forEach(([buf, re], i) => assert.throws(() => describe(write(`bad${i}.npy`, buf)), re, `case ${i}`));
  assert.throws(() => parseHeader("{'descr': [('re', '<f4'), ('im', '<f4')], 'fortran_order': False, 'shape': (3,), }", 'x'), /structured array/);
  assert.throws(() => describe(write('trunc.npy', npy('<c8', [N], interleaved(Float32Array)).subarray(0, 50))), /truncated/);
});

test('.npy: a header promising more samples than the file holds is cut to what is there', () => {
  const full = npy('<c8', [N], interleaved(Float32Array));
  const d = describe(write('short.npy', full.subarray(0, full.length - 8 * 10 - 3)));
  assert.strictEqual(d.sampleCount, N - 11);
});

test('npyDatatype: byte order of single-byte types needs no suffix', () => {
  assert.deepStrictEqual(npyDatatype('|i1', [5, 2], false, 'x'), { code: 'ci8', count: 5 });
  assert.deepStrictEqual(npyDatatype('>i2', [5, 2], false, 'x'), { code: 'ci16_be', count: 5 });
});

test('.npz: the first IQ array by default, a named one on request, scalars as sample rate and centre frequency', () => {
  const scalar = (v) => npy('<f8', [], Float64Array.of(v));
  const f = write('cap.npz', zip({
    'meta.npy': npy('<i4', [3], Int32Array.of(1, 2, 3)), // real 1-D: not offered next to complex arrays
    'iq.npy': npy('<c8', [N], interleaved(Float32Array)),
    'ref.npy': npy('<c16', [N / 2], interleaved(Float64Array).subarray(0, N)),
    'fs.npy': scalar(2.4e6), 'fc.npy': npy('<i8', [], BigInt64Array.of(433920000n)),
  }));
  const c = npzContents(f);
  assert.deepStrictEqual(c.arrays.map((a) => a.name), ['iq', 'ref']);
  const a = samples(f, { member: 'iq' });
  assert.strictEqual(a.d.format, 'NumPy .npz');
  assert.strictEqual(a.d.member, 'iq');
  assert.strictEqual(a.d.key, `${f}#iq`);
  assert.strictEqual(a.d.sampleRate, 2.4e6);
  assert.strictEqual(a.d.sources.sampleRate, '.npz scalar fs');
  assert.strictEqual(a.d.centerFreq, 433920000);
  assert.deepStrictEqual(a.d.missing, []);
  assert.ok(Math.abs(a.x[2 * 10] - iq(10)[0]) < 1e-6);
  assert.ok(a.d.notes.some((n) => /2 arrays/.test(n)));
  assert.strictEqual(a.d.sidecarPath, `${f}.iq.meta.json`, 'several arrays: one sidecar each');
  const r = samples(f, { member: 'ref' });
  assert.strictEqual(r.d.datatype.code, 'cf64_le');
  assert.strictEqual(r.d.sampleCount, N / 2);
  assert.strictEqual(samples(f).d.member, 'iq', 'default: the first complex array');
  assert.throws(() => describe(f, { member: 'nope' }), /no array named "nope".*meta, iq, ref, fs, fc/);
  assert.throws(() => describe(f, { member: 'fs' }), /single value/, 'a scalar cannot be shown');
});

test('.npz: the sidecar (Metadata…) wins over the scalars, and the scalars over the file name', () => {
  const f = write('cap_100MHz_1Msps.npz', zip({ 'x.npy': npy('<c8', [N], interleaved(Float32Array)), 'sample_rate.npy': npy('<f8', [], Float64Array.of(5e5)) }));
  let d = describe(f);
  assert.strictEqual(d.sampleRate, 5e5, 'scalar over file name');
  assert.strictEqual(d.centerFreq, 100e6, 'file name fills what the scalars do not');
  assert.strictEqual(d.sidecarPath, `${f}.meta.json`, 'one array: the plain sidecar');
  fs.writeFileSync(d.sidecarPath, JSON.stringify({ sample_rate_hz: 250000 }));
  d = describe(f);
  assert.strictEqual(d.sampleRate, 250000);
});

test('.npz: zip64 archives, compressed members refused with the fix, not-a-zip', () => {
  const f64 = write('z64.npz', zip({ 'iq.npy': npy('<c8', [N], interleaved(Float32Array)) }, { zip64: true }));
  const { d, x } = samples(f64);
  assert.strictEqual(d.sampleCount, N);
  assert.ok(Math.abs(x[2 * 999 + 1] - iq(999)[1]) < 1e-6);
  const fz = write('comp.npz', zip({ 'iq.npy': npy('<c8', [N], interleaved(Float32Array)) }, { deflate: ['iq.npy'] }));
  assert.throws(() => describe(fz), /savez_compressed.*np\.savez/);
  assert.throws(() => describe(write('nz.npz', Buffer.from('PK nothing here'))), /not a zip archive/);
  assert.throws(() => describe(write('empty.npz', zip({ 'fs.npy': npy('<f8', [], Float64Array.of(1e6)) }))), /no IQ array/);
});

// ---- regressions found in review ----

test('Python 2 shapes (8L,), empty arrays, a (1, 2) pair, and a non-ASCII v3 header', () => {
  assert.deepStrictEqual(parseHeader("{'descr': '<c8', 'fortran_order': False, 'shape': (8L,), }", 'x').shape, [8]);
  assert.throws(() => npyDatatype('<c8', [0], false, 'e'), /is empty/);
  assert.throws(() => npyDatatype('<f4', [0, 2], false, 'e'), /is empty/);
  assert.deepStrictEqual(npyDatatype('<f4', [1, 2], false, 'p'), { code: 'cf32_le', count: 1 });
  assert.deepStrictEqual(npyDatatype('<f4', [1, 5, 1, 2], false, 'p'), { code: 'cf32_le', count: 5 });
  assert.strictEqual(npyDatatype('<f4', [2], false, 'r').code, 'rf32_le', '(2,) is two real samples');
  const dict = "{'descr': [('\u03a9', '<f4'), ('im', '<f4')], 'fortran_order': False, 'shape': (10,), }".replace('\\u03a9', 'Ω');
  const body = Buffer.from(dict.padEnd(118, ' ') + '\n', 'utf8'), head = Buffer.alloc(12);
  Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 3, 0]).copy(head); head.writeUInt32LE(body.length, 8);
  assert.throws(() => describe(write('v3utf8.npy', Buffer.concat([head, body, Buffer.alloc(80)]))), /structured array/);
});

test('a shorter file than its header says gets a note', () => {
  const full = npy('<c8', [N], interleaved(Float32Array));
  const d = describe(write('cut.npy', full.subarray(0, full.length - 8 * 100)));
  assert.ok(d.notes.some((n) => /shorter than its header says: 900 of 1,000/.test(n)), d.notes.join('|'));
});

test('.npz: data before the archive, a comment holding the end signature, one message for savez_compressed', () => {
  const body = zip({ 'iq.npy': npy('<c8', [N], interleaved(Float32Array)) });
  const pre = write('pre.npz', Buffer.concat([Buffer.alloc(100), body]));
  assert.ok(Math.abs(samples(pre).x[2 * 7] - iq(7)[0]) < 1e-6, 'offsets shifted by the prefix');
  const comment = Buffer.from('xx PK\x05\x06 and more text that is long enough to hold a fake record....');
  const withComment = Buffer.concat([body.subarray(0, body.length - 2), Buffer.from([comment.length & 255, comment.length >> 8]), comment]);
  assert.strictEqual(samples(write('comment.npz', withComment)).d.sampleCount, N);
  const z = write('allcomp.npz', zip({ 'iq.npy': npy('<c8', [N], interleaved(Float32Array)), 'fs.npy': npy('<f8', [], Float64Array.of(1e6)) }, { deflate: ['iq.npy', 'fs.npy'] }));
  assert.throws(() => describe(z), (e) => /written by np\.savez_compressed/.test(e.message) && !/fs is compressed/.test(e.message));
});

test('.npz: array names made safe for sidecar file names; the whole-file sidecar as a fallback; unusable scalars noted', () => {
  const f = write('slash.npz', zip({ 'grp/iq.npy': npy('<c8', [N], interleaved(Float32Array)), 'b:2.npy': npy('<c8', [N], interleaved(Float32Array)), 'fs.npy': npy('<f8', [], Float64Array.of(-5)) }));
  const a = describe(f, { member: 'grp/iq' }), b = describe(f, { member: 'b:2' });
  assert.strictEqual(a.sidecarWrite, `${f}.grp_iq.meta.json`);
  assert.strictEqual(b.sidecarWrite, `${f}.b_2.meta.json`);
  assert.ok(a.notes.some((n) => /ignored scalar\(s\) fs: -5/.test(n)), a.notes.join('|'));
  assert.strictEqual(a.sampleRate, null, 'a negative fs is not used');
  fs.writeFileSync(`${f}.meta.json`, JSON.stringify({ sample_rate_hz: 1e6 }));
  assert.strictEqual(describe(f, { member: 'b:2' }).sampleRate, 1e6, 'no sidecar of its own: the whole file\'s');
  fs.writeFileSync(`${f}.b_2.meta.json`, JSON.stringify({ sample_rate_hz: 2e6 }));
  assert.strictEqual(describe(f, { member: 'b:2' }).sampleRate, 2e6, 'its own sidecar wins');
  assert.strictEqual(describe(f, { member: 'grp/iq' }).sampleRate, 1e6);
});

test('extraction file names and descriptions name the .npz array', () => {
  const { defaultStem } = require('../src/extract');
  const f = write('tones.npz', zip({ 'a.npy': npy('<c8', [N], interleaved(Float32Array)), 'b.npy': npy('<c8', [N], interleaved(Float32Array)) }));
  const cand = { frequency_hz: 100.2e6, bandwidth_hz: 1e4, start_time_s: 0.1 };
  const [sa, sb] = ['a', 'b'].map((m) => defaultStem(describe(f, { member: m }), cand));
  assert.notStrictEqual(sa, sb);
  assert.ok(sa.startsWith('tones_a_100.2000MHz'), sa);
  assert.ok(defaultStem(describe(write('c.npy', npy('<c8', [N], interleaved(Float32Array)))), cand).startsWith('c_100.2000MHz'));
});
