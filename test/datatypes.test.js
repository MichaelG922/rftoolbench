'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseDatatype, decode } = require('../src/iq/datatypes');

/** Bytes of `values` (components, already in integer / float units) written with DataView setter `set` of `bytes` each. */
function pack(values, bytes, set, le) {
  const buf = new Uint8Array(new ArrayBuffer(values.length * bytes));
  const v = new DataView(buf.buffer);
  values.forEach((x, i) => v[set](i * bytes, x, le));
  return buf;
}

function near(actual, expected, tol, what) {
  assert.strictEqual(actual.length, expected.length, `${what}: length`);
  for (let i = 0; i < expected.length; i++) assert.ok(Math.abs(actual[i] - expected[i]) <= tol, `${what}[${i}]: ${actual[i]} vs ${expected[i]}`);
}

test('parseDatatype: codes, sizes, scale and endianness', () => {
  const table = [
    ['cf32_le', { complex: true, comp: 'f32', bytes: 4, sampleBytes: 8, le: true, scale: 1 }],
    ['cf64_be', { complex: true, comp: 'f64', bytes: 8, sampleBytes: 16, le: false, scale: 1 }],
    ['ci16_le', { complex: true, comp: 'i16', bytes: 2, sampleBytes: 4, le: true, scale: 32768 }],
    ['ci32_be', { complex: true, comp: 'i32', bytes: 4, sampleBytes: 8, le: false, scale: 2 ** 31 }],
    ['ci24_le', { complex: true, comp: 'i24', bytes: 3, sampleBytes: 6, le: true, scale: 8388608 }],
    ['ci8', { complex: true, comp: 'i8', bytes: 1, sampleBytes: 2, scale: 128 }],
    ['cu8', { complex: true, comp: 'u8', bytes: 1, sampleBytes: 2, scale: 128, offset: 127.5 }],
    ['rf32_le', { complex: false, comp: 'f32', bytes: 4, sampleBytes: 4 }],
    ['ri16_le', { complex: false, comp: 'i16', sampleBytes: 2 }],
  ];
  for (const [code, want] of table) {
    const dt = parseDatatype(code);
    assert.strictEqual(dt.code, code);
    for (const [k, v] of Object.entries(want)) assert.strictEqual(dt[k], v, `${code}.${k}`);
  }
  assert.strictEqual(parseDatatype('  CF32_LE ').code, 'cf32_le'); // case and spaces forgiven
  assert.strictEqual(parseDatatype('ci32_le', 2 ** 23).scale, 2 ** 23); // .sdriq 24-in-32
  assert.strictEqual(parseDatatype('ci8_le').code, 'ci8'); // a needless suffix on one-byte types is dropped
});

test('parseDatatype refuses what it cannot decode', () => {
  for (const bad of ['', 'cf16_le', 'cu16_le', 'cf8', 'xi16_le', 'ci16', 'ci64_le', 'cf32_me', undefined, null]) {
    assert.throws(() => parseDatatype(bad), /unsupported|suffix/, String(bad));
  }
});

test('decode: every integer width, both byte orders, to full-scale floats', () => {
  const comps = [0.5, -0.25, -1, 0.75, 0.125, 0, -0.5, 0.999]; // 4 complex samples
  const cases = [
    ['ci8', 1, 'setInt8', 128, true],
    ['ci16_le', 2, 'setInt16', 32768, true], ['ci16_be', 2, 'setInt16', 32768, false],
    ['ci32_le', 4, 'setInt32', 2 ** 31, true], ['ci32_be', 4, 'setInt32', 2 ** 31, false],
  ];
  for (const [code, bytes, set, scale, le] of cases) {
    const ints = comps.map((x) => Math.max(-scale, Math.min(scale - 1, Math.round(x * scale))));
    const out = decode(parseDatatype(code), pack(ints, bytes, set, le), 4, new Float32Array(8));
    near(out, comps, Math.max(1.5 / scale, 1e-7), code); // float32 output: ~1e-7 relative
  }
});

test('decode: 24-bit packed PCM, sign-extended, both byte orders', () => {
  const vals = [8388607, -8388608, 1, -1, 0, 4194304];
  for (const le of [true, false]) {
    const buf = new Uint8Array(vals.length * 3);
    vals.forEach((v, i) => {
      const u = v & 0xffffff, b = [u & 255, (u >> 8) & 255, (u >> 16) & 255];
      buf.set(le ? b : b.reverse(), 3 * i);
    });
    const out = decode(parseDatatype(le ? 'ci24_le' : 'ci24_be'), buf, 3, new Float32Array(6));
    near(out, vals.map((v) => v / 8388608), 1e-7, le ? 'ci24_le' : 'ci24_be');
  }
});

test('decode: cu8 is centred on 127.5', () => {
  const out = decode(parseDatatype('cu8'), Uint8Array.of(0, 255, 127, 128), 2, new Float32Array(4));
  near(out, [-127.5 / 128, 127.5 / 128, -0.5 / 128, 0.5 / 128], 1e-7, 'cu8');
});

test('decode: floats in both byte orders and widths', () => {
  const comps = [0.1, -0.2, 3.5, -4e-6];
  near(decode(parseDatatype('cf32_be'), pack(comps, 4, 'setFloat32', false), 2, new Float32Array(4)), comps, 1e-6, 'cf32_be');
  near(decode(parseDatatype('cf64_le'), pack(comps, 8, 'setFloat64', true), 2, new Float32Array(4)), comps, 1e-6, 'cf64_le');
  near(decode(parseDatatype('cf64_be'), pack(comps, 8, 'setFloat64', false), 2, new Float32Array(4)), comps, 1e-6, 'cf64_be');
});

test('decode: the little-endian fast paths and the DataView path agree, aligned or not', () => {
  const comps = [0.5, -0.25, 0.125, -1];
  for (const [code, bytes, set, scale] of [['cf32_le', 4, 'setFloat32', 1], ['ci16_le', 2, 'setInt16', 32768]]) {
    const raw = pack(comps.map((x) => (scale === 1 ? x : Math.round(x * scale))), bytes, set, true);
    const aligned = decode(parseDatatype(code), raw, 2, new Float32Array(4));
    const shifted = new Uint8Array(raw.length + 1);
    shifted.set(raw, 1);
    const unaligned = decode(parseDatatype(code), shifted.subarray(1), 2, new Float32Array(4)); // byteOffset 1: no typed-array view
    near(aligned, comps, 1e-4, `${code} aligned`);
    near(unaligned, comps, 1e-4, `${code} unaligned`);
  }
});

test('decode: real datatypes come out with Q = 0', () => {
  const out = decode(parseDatatype('rf32_le'), pack([0.25, -0.5, 1], 4, 'setFloat32', true), 3, new Float32Array(6));
  near(out, [0.25, 0, -0.5, 0, 1, 0], 0, 'rf32_le');
  const ints = decode(parseDatatype('ri16_be'), pack([16384, -32768], 2, 'setInt16', false), 2, new Float32Array(4));
  near(ints, [0.5, 0, -1, 0], 0, 'ri16_be');
});
