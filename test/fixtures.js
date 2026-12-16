'use strict';
// Synthetic recordings for the tests: complex tones in known formats, written to a temp directory.

const fs = require('fs');
const zlib = require('zlib');
const os = require('os');
const path = require('path');

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rftoolbench-test-')); }

/** n samples of sum_k amp_k * exp(2 pi i f_k t), interleaved Float64 I/Q. */
function tones(n, fs, list) {
  const iq = new Float64Array(2 * n);
  for (const { f, amp } of list) {
    for (let t = 0; t < n; t++) {
      const ph = (2 * Math.PI * f * t) / fs;
      iq[2 * t] += amp * Math.cos(ph); iq[2 * t + 1] += amp * Math.sin(ph);
    }
  }
  return iq;
}

function encode(iq, code) {
  const n = iq.length;
  switch (code) {
    case 'cf32_le': return Buffer.from(new Float32Array(iq).buffer);
    case 'ci16_le': { const b = Buffer.alloc(2 * n); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(iq[i] * 32767), 2 * i); return b; }
    case 'ci16_be': { const b = Buffer.alloc(2 * n); for (let i = 0; i < n; i++) b.writeInt16BE(Math.round(iq[i] * 32767), 2 * i); return b; }
    case 'ci8': { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b.writeInt8(Math.round(iq[i] * 127), i); return b; }
    case 'cu8': { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = Math.round(iq[i] * 127.5 + 127.5); return b; }
    case 'ci24_le': {
      const b = Buffer.alloc(3 * n);
      for (let i = 0; i < n; i++) b.writeIntLE(Math.round(iq[i] * 8388607), 3 * i, 3);
      return b;
    }
    default: throw new Error(code);
  }
}

function wav(iq, rate, { bits = 16, float = false, auxiCenter = null } = {}) {
  const data = float ? encode(iq, 'cf32_le') : bits === 16 ? encode(iq, 'ci16_le') : bits === 24 ? encode(iq, 'ci24_le') : encode(iq, 'cu8');
  const fmt = Buffer.alloc(16);
  const b = float ? 32 : bits;
  fmt.writeUInt16LE(float ? 3 : 1, 0); fmt.writeUInt16LE(2, 2); fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE((rate * 2 * b) / 8, 8); fmt.writeUInt16LE((2 * b) / 8, 12); fmt.writeUInt16LE(b, 14);
  const chunks = [chunk('fmt ', fmt)];
  if (auxiCenter !== null) {
    const auxi = Buffer.alloc(164);
    [2024, 7, 0, 13, 12, 34, 56, 789].forEach((v, i) => auxi.writeUInt16LE(v, 2 * i));
    auxi.writeUInt32LE(auxiCenter, 32);
    chunks.push(chunk('auxi', auxi));
  }
  chunks.push(chunk('data', data));
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(4 + body.length, 4); head.write('WAVE', 8, 'latin1');
  return Buffer.concat([head, body]);
}

function chunk(id, body) {
  const h = Buffer.alloc(8);
  h.write(id, 0, 'latin1'); h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body, Buffer.alloc(body.length & 1)]);
}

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

module.exports = { tmpdir, tones, encode, wav, npy, zip };
