'use strict';
// Format detection beyond the happy path: broken or unusual metadata must give a clear error or a note, never a crash.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { describe, writeSidecar, workerView, RAW_EXTENSIONS } = require('../src/iq/formats');
const { SampleReader } = require('../src/iq/reader');
const { tmpdir, encode, wav } = require('./fixtures');

const IQ = Float64Array.from([0.5, -0.25, -1, 0.75, 0.125, 0, -0.5, 0.5]); // 4 samples

function raw(dir, name, bytes = encode(IQ, 'cf32_le')) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, bytes);
  return p;
}

test('every raw extension maps to a datatype the reader accepts', () => {
  const dir = tmpdir();
  for (const [ext, code] of Object.entries(RAW_EXTENSIONS)) {
    const d = describe(raw(dir, `x${ext}`, Buffer.alloc(64)));
    assert.strictEqual(d.datatype.code, code, ext);
    assert.strictEqual(d.sources.datatype, 'file extension');
  }
});

test('sidecar: SI strings are accepted, nonsense is ignored with a note', () => {
  const dir = tmpdir();
  const p = raw(dir, 'a.cf32');
  writeSidecar(p + '.meta.json', { sample_rate_hz: '2.4M', center_frequency_hz: '433.92 MHz' });
  let d = describe(p);
  assert.strictEqual(d.sampleRate, 2.4e6);
  assert.strictEqual(d.centerFreq, 433.92e6);
  fs.writeFileSync(p + '.meta.json', JSON.stringify({ sample_rate_hz: 'fast', center_frequency_hz: -5 }));
  d = describe(p);
  assert.strictEqual(d.sampleRate, null);
  assert.deepStrictEqual(d.missing, ['sampleRate']);
  assert.ok(d.notes.some((n) => /sample_rate_hz "fast"/.test(n)), d.notes.join(' | '));
  assert.ok(d.notes.some((n) => /center_frequency_hz -5/.test(n)), d.notes.join(' | '));
});

test('sidecar that is not an object, or not JSON, is ignored with a note', () => {
  const dir = tmpdir();
  for (const [name, text] of [['n.cf32', 'null'], ['a.cf32', '[1, 2]'], ['s.cf32', '"2.4M"'], ['j.cf32', '{ broken']]) {
    const p = raw(dir, name);
    fs.writeFileSync(p + '.meta.json', text);
    const d = describe(p);
    assert.strictEqual(d.notes.length, 1, `${text}: ${d.notes}`);
    assert.match(d.notes[0], /ignored/);
    assert.strictEqual(d.datatype.code, 'cf32_le');
  }
});

test('sidecar with an unknown datatype is reported and the rest still applies', () => {
  const dir = tmpdir();
  const p = raw(dir, 'mystery.bin', Buffer.alloc(64));
  writeSidecar(p + '.meta.json', { datatype: 'ci12_le', sample_rate_hz: 1e6 });
  const d = describe(p);
  assert.strictEqual(d.datatype, null);
  assert.strictEqual(d.sampleRate, 1e6);
  assert.deepStrictEqual(d.missing, ['datatype']);
  assert.match(d.notes.join(), /unsupported datatype "ci12_le"/);
});

test('writeSidecar merges into an existing sidecar and repairs a broken one', () => {
  const dir = tmpdir();
  const side = path.join(dir, 'x.cs8.meta.json');
  writeSidecar(side, { sample_rate_hz: 1e6, note: 'kept' });
  writeSidecar(side, { center_frequency_hz: 1e8 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(side, 'utf8')), { sample_rate_hz: 1e6, note: 'kept', center_frequency_hz: 1e8 });
  fs.writeFileSync(side, 'not json');
  writeSidecar(side, { sample_rate_hz: 2e6 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(side, 'utf8')), { sample_rate_hz: 2e6 });
});

test('a file that is not a whole number of samples gets a hint about the datatype', () => {
  const dir = tmpdir();
  const p = raw(dir, 'odd_1Msps.cf32', Buffer.concat([encode(IQ, 'cf32_le'), Buffer.alloc(3)]));
  const d = describe(p);
  assert.strictEqual(d.sampleCount, 4);
  assert.match(d.notes.join(), /3 trailing byte\(s\).*datatype right/);
});

test('an empty recording is refused with a clear message', () => {
  const dir = tmpdir();
  assert.throws(() => describe(raw(dir, 'empty.cs16', Buffer.alloc(0))), /no complete ci16_le samples/);
  assert.throws(() => describe(raw(dir, 'tiny.cf32', Buffer.alloc(7))), /no complete cf32_le samples \(7 byte/);
  // unknown datatype: nothing to count yet, so it opens and asks
  assert.deepStrictEqual(describe(raw(dir, 'empty.raw', Buffer.alloc(0))).missing, ['datatype', 'sampleRate']);
});

test('SigMF: missing, malformed or incomplete metadata gives a message naming the file', () => {
  const dir = tmpdir();
  raw(dir, 'lonely.sigmf-data');
  assert.throws(() => describe(path.join(dir, 'lonely.sigmf-data')), /lonely\.sigmf-meta not found/);
  raw(dir, 'bad.sigmf-data');
  fs.writeFileSync(path.join(dir, 'bad.sigmf-meta'), '{"global": ');
  assert.throws(() => describe(path.join(dir, 'bad.sigmf-meta')), /bad\.sigmf-meta is not valid JSON/);
  fs.writeFileSync(path.join(dir, 'bad.sigmf-meta'), JSON.stringify({ global: { 'core:sample_rate': 1 } }));
  assert.throws(() => describe(path.join(dir, 'bad.sigmf-meta')), /no global core:datatype/);
  fs.writeFileSync(path.join(dir, 'bad.sigmf-meta'), JSON.stringify({ global: { 'core:datatype': 'ci12_le' } }));
  assert.throws(() => describe(path.join(dir, 'bad.sigmf-meta')), /bad\.sigmf-meta: unsupported datatype/);
  fs.writeFileSync(path.join(dir, 'bad.sigmf-meta'), 'null');
  assert.throws(() => describe(path.join(dir, 'bad.sigmf-meta')), /does not hold a SigMF object/);
  fs.writeFileSync(path.join(dir, 'gone.sigmf-meta'), JSON.stringify({ global: { 'core:datatype': 'cf32_le' } }));
  assert.throws(() => describe(path.join(dir, 'gone.sigmf-meta')), /data file not found/);
});

test('SigMF: several channels or capture segments are flagged; description and comments are used', () => {
  const dir = tmpdir();
  raw(dir, 'multi.sigmf-data');
  fs.writeFileSync(path.join(dir, 'multi.sigmf-meta'), JSON.stringify({
    global: { 'core:datatype': 'cf32_le', 'core:sample_rate': 1e6, 'core:num_channels': 2, 'core:description': 'test capture' },
    captures: [{ 'core:sample_start': 0, 'core:frequency': 1e8 }, { 'core:sample_start': 2, 'core:frequency': 2e8 }],
    annotations: [{ 'core:sample_start': 0, 'core:comment': 'from comment' }, {}],
  }));
  const d = describe(path.join(dir, 'multi.sigmf-meta'));
  assert.strictEqual(d.notes.length, 2);
  assert.match(d.notes[0], /2 channels/);
  assert.match(d.notes[1], /2 capture segments/);
  assert.strictEqual(d.centerFreq, 1e8);
  assert.strictEqual(d.title, 'test capture');
  assert.deepStrictEqual(d.annotations.map((a) => a.label), ['from comment', '']);
  assert.deepStrictEqual(d.annotations[1], { sampleStart: 0, sampleCount: null, freqLo: null, freqHi: null, label: '' });
  assert.strictEqual(d.sidecarPath, null);
});

test('WAV: WAVE_FORMAT_EXTENSIBLE, RF64 with ds64, odd chunks, and refusals', () => {
  const dir = tmpdir();
  // extensible: fmt tag 0xfffe with the sub-format GUID's first word saying float (3)
  const base = wav(IQ, 48000, { float: true });
  const fmt = Buffer.alloc(40);
  base.copy(fmt, 0, 20, 36);
  fmt.writeUInt16LE(0xfffe, 0); fmt.writeUInt16LE(22, 16); fmt.writeUInt16LE(3, 24);
  const data = base.subarray(36);
  const ext = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.from('fmt '), u32(40), fmt, data]);
  const pe = raw(dir, 'ext.wav', ext);
  assert.strictEqual(describe(pe).datatype.code, 'cf32_le');

  // RF64: the data chunk's size is 0xffffffff and the real size is in ds64; an odd-length junk chunk before it is padded
  const pcm = encode(IQ, 'ci16_le');
  const ds64 = Buffer.alloc(28);
  ds64.writeBigUInt64LE(BigInt(pcm.length), 8);
  const fmt16 = wav(IQ, 8000).subarray(20, 36);
  const rf64 = Buffer.concat([
    Buffer.from('RF64'), u32(0xffffffff), Buffer.from('WAVE'), Buffer.from('ds64'), u32(28), ds64,
    Buffer.from('junk'), u32(3), Buffer.from([1, 2, 3, 0]), Buffer.from('fmt '), u32(16), fmt16, Buffer.from('data'), u32(0xffffffff), pcm,
  ]);
  const pr = raw(dir, 'big.wav', rf64);
  const d = describe(pr);
  assert.strictEqual(d.sampleCount, 4);
  assert.strictEqual(d.sampleRate, 8000);
  const r = new SampleReader(workerView(d));
  const got = r.read(0, 4);
  r.close();
  for (let i = 0; i < 8; i++) assert.ok(Math.abs(got[i] - IQ[i]) < 1e-4);

  assert.throws(() => describe(raw(dir, 'text.wav', Buffer.from('hello, this is not audio at all'))), /not a RIFF\/WAVE/);
  const noData = wav(IQ, 8000).subarray(0, 36);
  assert.throws(() => describe(raw(dir, 'nodata.wav', noData)), /no data chunk/);
  const mp3ish = Buffer.from(wav(IQ, 8000));
  mp3ish.writeUInt16LE(85, 20); // format tag: MPEG
  assert.throws(() => describe(raw(dir, 'mp3.wav', mp3ish)), /unsupported WAV sample format \(tag 85/);
});

test('.sdriq: short files and unsupported sample sizes are refused', () => {
  const dir = tmpdir();
  assert.throws(() => describe(raw(dir, 'short.sdriq', Buffer.alloc(10))), /shorter than the 32-byte/);
  const h = Buffer.alloc(32);
  h.writeUInt32LE(48000, 0); h.writeUInt32LE(8, 20);
  h.writeUInt32LE(zlib.crc32(h.subarray(0, 28)) >>> 0, 28);
  assert.throws(() => describe(raw(dir, 'eight.sdriq', Buffer.concat([h, Buffer.alloc(16)]))), /sample size 8/);
});

test('metadata precedence: header beats sidecar beats file name', () => {
  const dir = tmpdir();
  const p = raw(dir, 'cap_100MHz_2Msps.cf32');
  assert.deepStrictEqual([describe(p).sampleRate, describe(p).sources.sampleRate], [2e6, 'file name']);
  writeSidecar(p + '.meta.json', { sample_rate_hz: 3e6 });
  assert.deepStrictEqual([describe(p).sampleRate, describe(p).sources.sampleRate, describe(p).centerFreq], [3e6, 'cap_100MHz_2Msps.cf32.meta.json', 100e6]);
  const w = raw(dir, 'rec_5Msps.wav', wav(IQ, 96000));
  writeSidecar(w + '.meta.json', { sample_rate_hz: 1e6 });
  assert.strictEqual(describe(w).sampleRate, 96000); // the WAV header is not overridden
});

function u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; }

test('a sidecar centre of 0 is a baseband recording, not unknown (even over a frequency in the name); a sample rate of 0 is', () => {
  const dir = tmpdir(), p = path.join(dir, 'SDRSharp_20240101_120000Z_99900000Hz_IQ.cf32');
  fs.writeFileSync(p, Buffer.alloc(8 * 64));
  writeSidecar(p + '.meta.json', { sample_rate_hz: 48000, center_frequency_hz: 0 });
  const d = describe(p);
  assert.deepStrictEqual([d.centerFreq, d.sources.centerFreq], [0, path.basename(p) + '.meta.json']);
  writeSidecar(p + '.meta.json', { sample_rate_hz: 0, center_frequency_hz: null });
  const e = describe(p);
  assert.ok(e.missing.includes('sampleRate'), 'a rate of 0 is unknown');
  assert.strictEqual(e.centerFreq, 99.9e6, 'null: the name\'s guess');
  // the CLI: the centre known, absolute frequencies given, --freq accepted
  const cli = require('../src/cli');
  writeSidecar(p + '.meta.json', { sample_rate_hz: 48000, center_frequency_hz: 0 });
  let out = '';
  assert.strictEqual(cli.main(['measure', p, '--freq', '-10k:10k', '--no-time-domain'], { stdout: (s) => { out += s; }, stderr: () => {} }), 0);
  const r = JSON.parse(out);
  assert.deepStrictEqual([r.center_frequency_hz, r.box.low_hz, r.box.high_hz], [0, -10000, 10000]);
});

test('the Metadata dialog: the centre may be left empty (unknown, not written); 0 is written as baseband', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
  t.after(() => { uninstall(); for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k]; });
  const { promptMetadata } = require('../src/editor');
  const { describe: describe2 } = require('../src/iq/formats');
  const dir = tmpdir(), p = path.join(dir, 'rec.cu8');
  fs.writeFileSync(p, Buffer.alloc(4096));
  for (const [centre, written, source] of [['', undefined, undefined], ['0', 0, 'rec.cu8.meta.json'], ['100M', 100e6, 'rec.cu8.meta.json']]) {
    fs.rmSync(`${p}.meta.json`, { force: true });
    stub.answers.input.push('2.4M', centre);
    stub.answers.info.push('Save');
    const d = await promptMetadata(describe2(p));
    const side = JSON.parse(fs.readFileSync(`${p}.meta.json`, 'utf8'));
    assert.strictEqual(side.center_frequency_hz, written, `centre "${centre}"`);
    assert.strictEqual(d.sources.centerFreq, source, `centre "${centre}"`);
  }
  // the box starts empty when no centre is known, and accepts empty but not nonsense
  const seen = [], orig = stub.vscode.window.showInputBox;
  stub.vscode.window.showInputBox = async (opts) => { seen.push(opts); return orig(opts); };
  fs.rmSync(`${p}.meta.json`, { force: true });
  stub.answers.input.push('2.4M', '');
  stub.answers.info.push('Just this session');
  const d = await promptMetadata(describe2(p));
  const centre = seen.find((o) => /centre frequency/.test(o.title));
  assert.strictEqual(centre.value, '');
  assert.strictEqual(centre.validateInput(''), null);
  assert.match(centre.validateInput('fast'), /a frequency/);
  assert.strictEqual(d.sources.centerFreq, undefined, 'this session only, left empty: still unknown');
});
