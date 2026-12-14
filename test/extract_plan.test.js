'use strict';
// Extraction planning: what is refused (with a message a person can act on) and what the numbers come out as.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { plan, runExtraction, defaultStem, offsetDatetime } = require('../src/extract');
const { describe, writeSidecar } = require('../src/iq/formats');
const { tmpdir, tones, encode } = require('./fixtures');

const FS = 2e6;
const desc = { dataPath: '/r/rec.cs16', sampleRate: FS, sampleCount: FS, centerFreq: 100e6 }; // 1 s
const box = { frequency_hz: 100.2e6, bandwidth_hz: 25e3, start_time_s: 0.25, end_time_s: 0.5 };

test('plan: window, decimation and offset', () => {
  const p = plan(desc, box, { bandwidth_margin: 2 });
  assert.deepStrictEqual([p.start, p.count, p.q, p.rate, p.nDec, p.freqOffset, p.resample], [500000, 500000, 40, 50000, 12500, 200e3, null]);
  const g = plan(desc, box, { guard_s: 0.1 });
  assert.deepStrictEqual([g.start, g.count, g.tStart], [300000, 900000, 0.15]);
  // a guard reaching past either end is cut at the recording
  const edge = plan(desc, { ...box, start_time_s: 0.05, end_time_s: 0.99 }, { guard_s: 0.1 });
  assert.deepStrictEqual([edge.start, edge.start + edge.count], [0, FS]);
  // an exact rate equal to the decimated one needs no resampler
  assert.strictEqual(plan(desc, box, { output_rate: 50000 }).resample, null);
  const r = plan(desc, box, { output_rate: 48000 });
  assert.deepStrictEqual([r.resample.up, r.resample.down, r.outRate], [24, 25, 48000]);
});

test('plan: a margin below 1 is raised to 1 instead of aliasing', () => {
  assert.strictEqual(plan(desc, box, { bandwidth_margin: 0.25 }).q, 80); // 2 MHz / 25 kHz
  assert.strictEqual(plan(desc, box, { bandwidth_margin: 1 }).q, 80);
  assert.strictEqual(plan(desc, box, { bandwidth_margin: 4 }).q, 20);
});

test('plan: refusals say what is wrong', () => {
  const refuse = (cand, opts, re, d = desc) => assert.throws(() => plan(d, { ...box, ...cand }, opts || {}), re);
  refuse({ bandwidth_hz: 0 }, null, /no bandwidth/);
  refuse({ bandwidth_hz: -5 }, null, /no bandwidth/);
  refuse({ frequency_hz: NaN }, null, /frequency_hz is not a number/);
  refuse({ end_time_s: undefined }, null, /end_time_s is not a number/);
  refuse({ frequency_hz: 102e6 }, null, /outside the recording's band/); // 2 MHz above a 2 Msps centre
  refuse({ frequency_hz: 98.98e6 }, null, /outside/); // 1.02 MHz below: its upper edge is past -fs/2
  refuse({ start_time_s: 2, end_time_s: 3 }, null, /no samples/);
  refuse({}, { output_rate: -1 }, /invalid output rate/);
  refuse({}, null, /sample rate is unknown/, { ...desc, sampleRate: null });
  // a box that only overlaps the band edge is allowed (what is inside is extracted)
  assert.ok(plan(desc, { ...box, frequency_hz: 101.01e6, bandwidth_hz: 40e3 }, {}));
});

test('runExtraction will not overwrite the recording it reads', async () => {
  const dir = tmpdir();
  const src = path.join(dir, 'self.sigmf-data');
  fs.writeFileSync(src, encode(tones(1 << 16, FS, [{ f: 1e3, amp: 0.5 }]), 'cf32_le'));
  fs.writeFileSync(path.join(dir, 'self.sigmf-meta'), JSON.stringify({ global: { 'core:datatype': 'cf32_le', 'core:sample_rate': FS }, captures: [{ 'core:frequency': 0 }] }));
  const d = describe(src);
  const before = fs.readFileSync(src);
  await assert.rejects(runExtraction({ desc: d, candidate: { frequency_hz: 0, bandwidth_hz: 10e3, start_time_s: 0, end_time_s: 0.01 }, outputBase: path.join(dir, 'self') }), /overwrite the recording/);
  assert.ok(fs.readFileSync(src).equals(before), 'source untouched');
});

test('cancelling leaves no abort listeners behind on a shared signal', async () => {
  const dir = tmpdir();
  const src = path.join(dir, 'l.cs16');
  fs.writeFileSync(src, encode(tones(1 << 16, FS, [{ f: 1e3, amp: 0.5 }]), 'ci16_le'));
  writeSidecar(src + '.meta.json', { sample_rate_hz: FS, center_frequency_hz: 100e6 });
  const d = describe(src);
  let live = 0;
  const target = new EventTarget();
  const signal = {
    aborted: false,
    addEventListener: (...a) => { live++; target.addEventListener(...a); },
    removeEventListener: (...a) => { live--; target.removeEventListener(...a); },
  };
  for (let i = 0; i < 3; i++) {
    await runExtraction({ desc: d, candidate: { ...box, start_time_s: 0, end_time_s: 0.02 }, outputBase: path.join(dir, `o${i}`), signal });
  }
  assert.strictEqual(live, 0, 'every listener a run added was removed when it finished');
});

test('defaultStem and offsetDatetime', () => {
  assert.strictEqual(defaultStem({ dataPath: '/x/cap.sigmf-data' }, box), 'cap_100.2000MHz_25kHz_0.250s');
  assert.strictEqual(defaultStem({ dataPath: '/x/My Rec.2024.cs8' }, box), 'My Rec.2024_100.2000MHz_25kHz_0.250s');
  assert.strictEqual(offsetDatetime('2026-01-01T00:00:00', 0.25), '2026-01-01T00:00:00.250Z'); // no zone: UTC
  assert.strictEqual(offsetDatetime('2026-01-01T01:00:00+01:00', 1), '2026-01-01T00:00:01.000Z');
  assert.strictEqual(offsetDatetime('yesterday', 1), null);
});
