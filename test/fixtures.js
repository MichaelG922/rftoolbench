'use strict';
// Synthetic recordings for the tests: complex tones in known formats, written to a temp directory.

const fs = require('fs');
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

module.exports = { tmpdir, tones, encode, wav };
