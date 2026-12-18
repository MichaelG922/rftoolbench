'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const candidates = require('../src/candidates');
const { describe } = require('../src/iq/formats');
const { tmpdir, tones, encode } = require('./fixtures');

const write = (dir, name, doc) => { const p = path.join(dir, name); fs.writeFileSync(p, typeof doc === 'string' ? doc : JSON.stringify(doc)); return p; };

test('object form: recording (relative to the file), capture, labels and records', () => {
  const dir = tmpdir();
  const rec = path.join(dir, '20260101T000000Z_100.0000MHz_1Msps.cs8');
  const file = write(dir, 'candidates.json', {
    recording: path.basename(rec),
    capture: { sample_rate_hz: 1e6, center_frequency_hz: 100e6 },
    candidates: [
      { id: 'cand-0002', frequency_hz: 100.2e6, bandwidth_hz: 12.5e3, start_time_s: 0.5, end_time_s: 0.75, label: 'DMR', records: 4 },
      { id: 'cand-0001', frequency_hz: 99.9e6, bandwidth_hz: 25e3, start_time_s: 0.1, end_time_s: 0.4 },
      { id: 'cand-0003', frequency_hz: 100e6 }, // incomplete
    ],
  });
  const l = candidates.load(file);
  assert.strictEqual(l.recording, rec);
  assert.strictEqual(l.skipped, 1);
  assert.deepStrictEqual(l.candidates.map((c) => c.id), ['cand-0001', 'cand-0002']); // by start time
  const [a, b] = l.candidates;
  assert.deepStrictEqual([a.f0, a.f1, a.t0, a.t1, a.label, a.records], [99.8875e6, 99.9125e6, 0.1, 0.4, undefined, undefined]);
  assert.deepStrictEqual([b.label, b.records], ['DMR', 4]);

  // laid over its own recording: no notes
  fs.writeFileSync(rec, encode(tones(1_000_000, 1e6, [{ f: 1e3, amp: 0.5 }]), 'ci8'));
  assert.deepStrictEqual(candidates.check(l, describe(rec)), []);
  // over another one: a different recording and centre, and the candidates miss it
  const other = path.join(dir, '20260101T000000Z_400.0000MHz_1Msps.cs8');
  fs.copyFileSync(rec, other);
  const notes = candidates.check(l, describe(other));
  assert.match(notes[0], /not this recording/);
  assert.match(notes[1], /centred on 100 MHz/);
  assert.match(notes[2], /2 of 2 lie outside/);
});

test('bare arrays load (ids numbered, times ordered); other JSON is refused', () => {
  const dir = tmpdir();
  const arr = candidates.load(write(dir, 'mine.json', [{ frequency_hz: 5, bandwidth_hz: 2, start_time_s: 3, end_time_s: 1 }]));
  assert.deepStrictEqual([arr.candidates[0].id, arr.candidates[0].t0, arr.candidates[0].t1], ['#1', 1, 3]);
  assert.strictEqual(arr.recording, null);
  assert.strictEqual(arr.capture, null);
  assert.throws(() => candidates.load(write(dir, 'other.json', { hello: 1 })), /no candidate list/);
});

test('the schema in docs/ matches what the loader reads', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'candidates.schema.json'), 'utf8'));
  const item = schema.$defs.candidate;
  assert.deepStrictEqual(item.required.sort(), ['bandwidth_hz', 'end_time_s', 'frequency_hz', 'start_time_s']);
  for (const k of ['id', 'label', 'records']) assert.ok(item.properties[k], k);
});

test('negative bandwidths and non-numbers are skipped; numeric ids become strings; empty labels are dropped', () => {
  const dir = tmpdir();
  const l = candidates.load(write(dir, 'mixed.json', { candidates: [
    { id: 7, frequency_hz: 1e6, bandwidth_hz: 0, start_time_s: 0, end_time_s: 1, label: '' },
    { frequency_hz: 1e6, bandwidth_hz: -10, start_time_s: 0, end_time_s: 1 },
    { frequency_hz: '1e6', bandwidth_hz: 10, start_time_s: 0, end_time_s: 1 },
    { frequency_hz: 1e6, bandwidth_hz: 10, start_time_s: 0, end_time_s: Infinity },
    null, 'text', 42,
  ] }));
  assert.strictEqual(l.candidates.length, 1);
  assert.strictEqual(l.skipped, 6);
  assert.deepStrictEqual(l.candidates[0], { id: '7', f0: 1e6, f1: 1e6, t0: 0, t1: 1 });
});

test('invalid JSON is reported with the file name; a missing file keeps its ENOENT code', () => {
  const dir = tmpdir();
  assert.throws(() => candidates.load(write(dir, 'broken.json', '{"candidates": [')), /broken\.json is not valid JSON/);
  assert.throws(() => candidates.load(path.join(dir, 'nope.json')), (e) => e.code === 'ENOENT');
});

test('very long lists are truncated at MAX_CANDIDATES, keeping the earliest', () => {
  const dir = tmpdir();
  const n = candidates.MAX_CANDIDATES + 5;
  const list = Array.from({ length: n }, (_, i) => ({ frequency_hz: 1e6, bandwidth_hz: 1e3, start_time_s: n - i, end_time_s: n - i + 0.5 }));
  const l = candidates.load(write(dir, 'many.json', list));
  assert.strictEqual(l.candidates.length, candidates.MAX_CANDIDATES);
  assert.strictEqual(l.total, n);
  assert.strictEqual(l.truncated, true);
  assert.strictEqual(l.candidates[0].t0, 1);
});

test('check: a recording without a known sample rate only compares names', () => {
  const l = { recording: '/x/a.cs8', capture: { sample_rate_hz: 1e6 }, candidates: [{ f0: 0, f1: 1, t0: 1e9, t1: 1e9 }] };
  assert.deepStrictEqual(candidates.check(l, { dataPath: '/y/a.cs8', sampleRate: null, centerFreq: 0, sampleCount: 0 }), []);
  assert.deepStrictEqual(candidates.check({ ...l, recording: '/x/a.sigmf-meta' }, { dataPath: '/x/a.sigmf-data', sampleRate: null }), [], 'a SigMF pair is one recording');
});

test('check: a capture centred elsewhere is noted against a known centre of 0 (baseband), not against an unknown one', () => {
  const list = { recording: null, capture: { center_frequency_hz: 433.92e6 }, candidates: [] };
  const base = { dataPath: '/x/rec.cf32', sampleRate: 48000, sampleCount: 48000, centerFreq: 0 };
  assert.match(candidates.check(list, { ...base, sources: { centerFreq: 'rec.cf32.meta.json' } }).join(), /centred on 433\.92/);
  assert.doesNotMatch(candidates.check(list, { ...base, sources: {} }).join(), /centred on/);
});
