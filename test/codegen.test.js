'use strict';
// "Copy as code": the snippets load exactly the box's samples, scaled and mixed as documented. Where an interpreter is available
// the snippets are run and compared with the viewer's own reader: Python with NumPy (python3, or RFTB_PYTHON), C (cc), and
// Octave (octave-cli). Without them those checks are skipped; the offset and format checks always run.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { describe, workerView } = require('../src/iq/formats');
const { SampleReader } = require('../src/iq/reader');
const { snippet, boxSamples, cStr, pyStr, mStr } = require('../src/codegen');
const { tmpdir, tones, encode, wav, npy, zip } = require('./fixtures');

const FS = 1e6, N = 4000;
const BOX = { t0: 0.0011, t1: 0.0023, f0: 50e3, f1: 150e3 }; // samples 1100..2299, centre 100 kHz above the recording's
const IQ = tones(N, FS, [{ f: 100e3, amp: 0.5 }, { f: -230e3, amp: 0.3 }]);

const has = (cmd, args) => { try { return spawnSync(cmd, args, { stdio: 'ignore', timeout: 60000 }).status === 0; } catch { return false; } };
const PY = process.env.RFTB_PYTHON || 'python3';
const HAVE = { python: has(PY, ['-c', 'import numpy']), c: has('cc', ['--version']), octave: has('octave-cli', ['--version']) };

/** Encoders beyond fixtures.encode: name -> (iq) -> Buffer. */
function enc(code, iq) {
  const n = iq.length, put = (bytes, fn) => { const b = Buffer.alloc(bytes * n); for (let i = 0; i < n; i++) fn(b, i); return b; };
  switch (code) {
    case 'cf64_be': return put(8, (b, i) => b.writeDoubleBE(iq[i], 8 * i));
    case 'ci32_le': return put(4, (b, i) => b.writeInt32LE(Math.round(iq[i] * 2147483000), 4 * i));
    case 'ci24_be': return put(3, (b, i) => b.writeIntBE(Math.round(iq[i] * 8388607), 3 * i, 3));
    case 'rf32_le': { const b = Buffer.alloc(4 * (n / 2)); for (let i = 0; i < n / 2; i++) b.writeFloatLE(iq[2 * i], 4 * i); return b; }
    default: return encode(iq, code);
  }
}

/** The recordings to try, each -> its path (described with opts). */
function fixtures(dir) {
  const w = (name, buf) => { const p = path.join(dir, name); fs.writeFileSync(p, buf); return p; };
  const sigmf = (stem, code) => {
    w(`${stem}.sigmf-data`, enc(code, IQ));
    w(`${stem}.sigmf-meta`, JSON.stringify({ global: { 'core:datatype': code, 'core:sample_rate': FS }, captures: [{ 'core:sample_start': 0, 'core:frequency': 915e6 }] }));
    return path.join(dir, `${stem}.sigmf-meta`);
  };
  const f32 = new Float32Array(IQ), i16 = Int16Array.from(IQ, (v) => Math.round(v * 32767)), u8 = Uint8Array.from(IQ, (v) => Math.round(v * 127.5 + 127.5));
  const side = (p, meta) => { fs.writeFileSync(`${p}.meta.json`, JSON.stringify(meta)); return p; };
  return [
    ['raw cf32', side(w('a.cf32', enc('cf32_le', IQ)), { sample_rate_hz: FS })],
    ['raw ci16', side(w('a.cs16', enc('ci16_le', IQ)), { sample_rate_hz: FS })],
    ['raw ci16_be', side(w('a.iq', enc('ci16_be', IQ)), { sample_rate_hz: FS, datatype: 'ci16_be' })],
    ['raw cu8', side(w('a.cu8', enc('cu8', IQ)), { sample_rate_hz: FS })],
    ['raw ci8', side(w('a.cs8', enc('ci8', IQ)), { sample_rate_hz: FS })],
    ['WAV 24-bit', w('a.wav', wav(IQ, FS, { bits: 24 }))],
    ['SigMF cf64_be', sigmf('b', 'cf64_be')],
    ['SigMF ci32_le', sigmf('c', 'ci32_le')],
    ['SigMF ci24_be', sigmf('d', 'ci24_be')],
    ['SigMF rf32 (real)', sigmf('e', 'rf32_le')],
    ['npy complex64', side(w('n.npy', npy('<c8', [N], f32)), { sample_rate_hz: FS })],
    ['npy (N, 1, 2) int16 pairs', side(w('p.npy', npy('<i2', [N, 1, 2], i16)), { sample_rate_hz: FS })],
    ['npz uint8 pairs + fs', w('z.npz', zip({ 'big.npy': npy('<c8', [N], f32), 'iq.npy': npy('|u1', [N, 2], u8), 'fs.npy': npy('<f8', [], Float64Array.of(FS)) })), { member: 'iq' }],
  ];
}

/** What the snippet must produce: the reader's samples of the box, mixed by -mix Hz from the absolute sample index. */
function expected(desc, box) {
  const b = boxSamples(desc, box), r = new SampleReader(workerView(desc));
  try {
    const x = r.read(b.start, b.count), out = [];
    for (let k = 0; k < b.count; k++) {
      const ph = (-2 * Math.PI * b.mix * (b.start + k)) / desc.sampleRate, c = Math.cos(ph), s = Math.sin(ph);
      out.push([x[2 * k] * c - x[2 * k + 1] * s, x[2 * k] * s + x[2 * k + 1] * c]);
    }
    return out;
  } finally { r.close(); }
}

function compare(got, want, what) {
  assert.strictEqual(got.length, want.length, `${what}: ${got.length} samples, expected ${want.length}`);
  let err = 0;
  for (let k = 0; k < want.length; k++) err = Math.max(err, Math.abs(got[k][0] - want[k][0]), Math.abs(got[k][1] - want[k][1]));
  assert.ok(err < 2e-5, `${what}: max difference ${err}`);
}
const parsePairs = (text) => text.trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));

const cases = (() => { const dir = tmpdir(); return fixtures(dir).map(([name, file, opts]) => ({ name, dir, desc: describe(file, opts) })); })();

test('boxSamples: the box as whole samples and a byte offset, clamped to the recording', () => {
  for (const { name, desc } of cases) {
    const b = boxSamples(desc, BOX);
    assert.strictEqual(b.start, 1100, name);
    assert.strictEqual(b.count, 1200, name);
    assert.strictEqual(b.offset, desc.dataOffset + 1100 * desc.datatype.sampleBytes, name);
    assert.strictEqual(b.mix, 100e3);
  }
  const d = cases[0].desc;
  assert.deepStrictEqual([boxSamples(d, { t0: -1, t1: 1, f0: 0, f1: 1 }).start, boxSamples(d, { t0: -1, t1: 1, f0: 0, f1: 1 }).count], [0, N]);
  assert.throws(() => boxSamples(d, { t0: 0.5, t1: 0.6, f0: 0, f1: 1 }), /no samples/);
  assert.throws(() => boxSamples({ ...d, sampleRate: null }, BOX), /sample rate/);
});

test('string literals survive quotes, backslashes, non-ASCII and control characters', () => {
  const s = 'a "b" \\c\'d ü\n?? end';
  assert.strictEqual(JSON.parse(pyStr(s)), s);
  assert.strictEqual(cStr('a"b\\c'), '"a\\"b\\\\c"');
  assert.ok(/^"[\x20-\x7e]*"$/.test(cStr(s)) && !cStr(s).includes('??'), 'C: ASCII only, no trigraphs');
  assert.strictEqual(mStr("it's"), "'it''s'");
});

test('Python, C and MATLAB snippets name the right offset, format and mixing', () => {
  for (const { name, desc } of cases) {
    const b = boxSamples(desc, BOX);
    const py = snippet(desc, BOX, 'python'), c = snippet(desc, BOX, 'c'), m = snippet(desc, BOX, 'matlab');
    if (!desc.npy) assert.ok(py.includes(`offset=${b.offset}`), `${name}: python offset`);
    assert.ok(c.includes(`${b.offset}LL`), `${name}: C offset`);
    assert.ok(m.includes(`fseek(fid, ${b.offset}, 'bof')`), `${name}: MATLAB offset`);
    for (const s of [py, c, m]) assert.ok(s.includes('100000'), `${name}: mixes by the box centre`);
    assert.ok(m.includes(desc.datatype.le ? 'ieee-le' : 'ieee-be'), `${name}: MATLAB byte order`);
  }
  assert.throws(() => snippet(cases[0].desc, BOX, 'fortran'), /unknown language/);
});

test('the Python snippet, run with NumPy, returns the box as the viewer reads it', { skip: !HAVE.python && 'no python3 with numpy (set RFTB_PYTHON)' }, () => {
  for (const { name, dir, desc } of cases) {
    const file = path.join(dir, `snip_${name.replace(/\W+/g, '_')}.py`);
    fs.writeFileSync(file, snippet(desc, BOX, 'python')
      + '\nimport sys\nfor v in np.asarray(x, dtype=np.complex128).reshape(-1):\n    sys.stdout.write("%.9g %.9g\\n" % (v.real, v.imag))\n');
    compare(parsePairs(execFileSync(PY, [file], { encoding: 'utf8', maxBuffer: 1 << 26 })), expected(desc, BOX), `python ${name}`);
  }
});

test('the C snippet compiles cleanly and returns the box as the viewer reads it', { skip: !HAVE.c && 'no C compiler' }, () => {
  for (const { name, dir, desc } of cases) {
    const base = path.join(dir, `snip_${name.replace(/\W+/g, '_')}`), b = boxSamples(desc, BOX);
    fs.writeFileSync(`${base}.c`, snippet(desc, BOX, 'c')
      + `\nint main(void) {\n    float complex *x = load_box();\n    if (!x) return 1;\n    for (size_t k = 0; k < ${b.count}; k++) printf("%.9g %.9g\\n", crealf(x[k]), cimagf(x[k]));\n    free(x);\n    return 0;\n}\n`);
    execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-o', base, `${base}.c`, '-lm'], { stdio: 'pipe' });
    compare(parsePairs(execFileSync(base, { encoding: 'utf8', maxBuffer: 1 << 26 })), expected(desc, BOX), `C ${name}`);
  }
});

test('the MATLAB snippet, run in Octave, returns the box as the viewer reads it', { skip: !HAVE.octave && 'no octave-cli' }, () => {
  for (const { name, dir, desc } of cases) {
    if (desc.npy) continue; // NumPy files: MATLAB reads the raw bytes after the header, as for any other file
    const file = path.join(dir, `snip_${name.replace(/\W+/g, '_')}.m`);
    fs.writeFileSync(file, snippet(desc, BOX, 'matlab') + '\nprintf("%.9g %.9g\\n", [real(x) imag(x)].\');\n');
    compare(parsePairs(execFileSync('octave-cli', ['--no-gui', '--quiet', '--no-window-system', file], { encoding: 'utf8', maxBuffer: 1 << 26 })), expected(desc, BOX), `Octave ${name}`);
  }
});
