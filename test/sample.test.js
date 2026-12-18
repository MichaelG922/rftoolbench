'use strict';
// Real recordings: every recording in sample/ (not in git: put captures there) is described, measured and rendered by the CLI
// without error, with sane results. Skipped when sample/ holds none. Recordings with a <name>.expect.json beside them are held
// to it: {"symbol_rate": null | Hz, "occupied_bandwidth_hz": [lo, hi], "box": {"time": "T0:T1", "freq": "LO:HI"}}.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cli = require('../src/cli');
const formats = require('../src/iq/formats');

const DIR = process.env.RFTB_SAMPLE_DIR || path.join(__dirname, '..', 'sample'); // another folder of recordings: RFTB_SAMPLE_DIR
const RECORDING = /\.(sigmf-meta|wav|sdriq|cu8|cs8|ci8|cs16|ci16|sc16|cf32|fc32|cfile|npy)$/i;
const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => RECORDING.test(f)).sort() : [];
const skip = !files.length && 'no recordings in sample/';

/** A recording's expectations ({} without a file), checked: an object of known keys, a box of time / freq strings. */
function expectations(file) {
  const p = file.replace(RECORDING, '.expect.json');
  if (!fs.existsSync(p)) return {};
  const e = JSON.parse(fs.readFileSync(p, 'utf8')), name = path.basename(p);
  assert.ok(e && typeof e === 'object' && !Array.isArray(e), `${name}: an object`);
  const unknown = Object.keys(e).filter((k) => !['note', 'symbol_rate', 'occupied_bandwidth_hz', 'box'].includes(k));
  assert.deepStrictEqual(unknown, [], `${name}: unknown keys (symbol_rate, occupied_bandwidth_hz, box, note)`);
  if ('symbol_rate' in e) assert.ok(e.symbol_rate === null || e.symbol_rate > 0, `${name}: symbol_rate null or Hz`);
  if ('occupied_bandwidth_hz' in e) assert.ok(Array.isArray(e.occupied_bandwidth_hz) && e.occupied_bandwidth_hz.length === 2 && e.occupied_bandwidth_hz.every(Number.isFinite), `${name}: occupied_bandwidth_hz [lo, hi]`);
  if ('box' in e) {
    assert.ok(e.box && typeof e.box === 'object' && !Array.isArray(e.box), `${name}: box {time, freq}`);
    assert.deepStrictEqual(Object.keys(e.box).filter((k) => !['time', 'freq'].includes(k) || typeof e.box[k] !== 'string'), [], `${name}: box {time: "T0:T1", freq: "LO:HI"} (strings)`);
  }
  return e;
}

test('sample/: every .expect.json is well formed and belongs to a recording', { skip: !fs.existsSync(DIR) && 'no sample/' }, () => {
  const stems = new Set(files.map((f) => f.replace(RECORDING, '')));
  for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.expect.json'))) {
    assert.ok(stems.has(f.slice(0, -'.expect.json'.length)), `${f}: no recording of that name beside it`);
    expectations(path.join(DIR, f.slice(0, -'.expect.json'.length) + '.cs8')); // (any recording extension: only the stem counts)
  }
});

/** Runs the CLI -> {code, out, err}. */
function run(...argv) {
  let out = '', err = '';
  const code = cli.main(argv, { stdout: (s) => { out += s; }, stderr: (s) => { err += s; } });
  return Promise.resolve(code).then((c) => ({ code: c, out, err }));
}

test('sample/: every recording is described, measured and rendered', { skip }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rftb-sample-'));
  let checked = 0;
  try {
    for (const f of files) {
      const file = path.join(DIR, f), desc = formats.describe(file);
      if (desc.missing.length) continue; // needs --sample-rate etc.: nothing to check without them
      assert.ok(desc.sampleRate > 0 && desc.sampleCount > 0, f);
      const expect = expectations(file); // (checked by the test above too, metadata or not)
      const box = [...(expect.box && expect.box.time ? ['--time', expect.box.time] : []), ...(expect.box && expect.box.freq ? ['--freq', expect.box.freq] : [])];
      checked++;
      const m = await run('measure', file, ...box);
      assert.strictEqual(m.code, 0, `${f}: ${m.err}`);
      const r = JSON.parse(m.out);
      for (const k of ['channel_power_dbfs', 'noise_floor_dbfs_per_bin', 'occupied_bandwidth_hz']) assert.ok(Number.isFinite(r.measure[k]), `${f}: ${k} ${r.measure[k]}`);
      assert.ok(r.measure.occupied_bandwidth_hz <= desc.sampleRate, `${f}: occupied ${r.measure.occupied_bandwidth_hz}`);
      if ('symbol_rate' in expect) {
        const got = r.time_domain && r.time_domain.symbol_rate ? r.time_domain.symbol_rate.rate_hz : null;
        if (expect.symbol_rate === null) assert.strictEqual(got, null, `${f}: no symbol rate expected, got ${got}`);
        else assert.ok(got && Math.abs(got / expect.symbol_rate - 1) < 0.01, `${f}: symbol rate ${got}, expected ${expect.symbol_rate}`);
      }
      if (expect.occupied_bandwidth_hz) {
        const [lo, hi] = expect.occupied_bandwidth_hz, ob = r.measure.occupied_bandwidth_hz;
        assert.ok(ob >= lo && ob <= hi, `${f}: occupied ${ob}, expected ${lo}..${hi}`);
      }
      const png = path.join(tmp, `${f}.png`), g = await run('render', file, ...box, '--width', '256', '--height', '128', '--out', png);
      assert.strictEqual(g.code, 0, `${f}: ${g.err}`);
      assert.ok(fs.statSync(png).size > 1000, `${f}: a PNG`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  if (!checked) t.skip('every recording in sample/ needs metadata it lacks (a sidecar, or a name carrying its rate)');
});
