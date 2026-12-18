#!/usr/bin/env node
'use strict';
// Symbol-rate estimator accuracy sweep (media/signal.js estimateSymbolRate), for changing the estimator without guessing:
// seeded random bursts (PSK, QAM, FSK, OOK at random rates, SNRs and offsets) from src/synth.js, each estimated as the CLI's
// `measure` would (src/dsp/analysis.js timeDomain) with a tight box, a box with a margin and a wide one; plus signals with no
// symbol rate (tones, chirps, noise, analog FM with a stereo pilot), where any answer is a false alarm.
//
//   node tools/symrate-sweep.js [--seed 1] [--count 40] [--verbose]
//
// Prints, per box: how many estimates fall within 1 % of the true rate, and the false alarms. Exit 0.

const fs = require('fs');
const os = require('os');
const path = require('path');
require('../media/signal.js');
const S = globalThis.SignalMath;
const synth = require('../src/synth');
const formats = require('../src/iq/formats');
const { SampleReader } = require('../src/iq/reader');
const { timeDomain } = require('../src/dsp/analysis');

const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf(`--${name}`); return i >= 0 ? +args[i + 1] : d; };
const SEED = opt('seed', 1), COUNT = opt('count', 40), VERBOSE = args.includes('--verbose');
const FS = 1e6;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rftb-sweep-'));

/** The estimate for box {t0, t1, f0, f1} of a recording -> rate or null. */
function estimate(meta, box) {
  const desc = formats.describe(meta);
  const iq = timeDomain(new SampleReader(formats.workerView(desc)), desc, box).iq;
  const e = S.estimateSymbolRate(iq);
  return e ? e.rate : null;
}

/** A recording of one signal in noise, written as cf32 SigMF -> meta path. `samples` (Float64Array interleaved) replaces the
 *  synthesised signal when given (analog FM, which synth does not make). */
function write(name, recipe, samples) {
  const base = path.join(dir, name);
  if (samples) {
    const r = synth.render({ ...recipe, signals: [] });
    for (let k = 0; k < r.iq.length; k++) r.iq[k] += samples[k];
    fs.writeFileSync(`${base}.sigmf-data`, Buffer.from(Float32Array.from(r.iq).buffer));
    fs.writeFileSync(`${base}.sigmf-meta`, JSON.stringify({ global: { 'core:datatype': 'cf32_le', 'core:sample_rate': recipe.sample_rate, 'core:version': '1.0.0' }, captures: [{ 'core:sample_start': 0, 'core:frequency': 0 }], annotations: [] }));
  } else {
    synth.writeRecording(recipe, base);
  }
  return `${base}.sigmf-meta`;
}

/** Wideband FM (broadcast style): audio tones plus a 19 kHz pilot at 10 % of the 75 kHz deviation, offset `fc`. */
function analogFm(n, fs, fc, rand) {
  const out = new Float64Array(2 * n), tones = [[300 + 3000 * rand.uniform(), 0.4], [1000 + 8000 * rand.uniform(), 0.3], [19e3, 0.1]];
  let ph = 0;
  for (let k = 0; k < n; k++) {
    const t = k / fs;
    let m = 0;
    for (const [f, a] of tones) m += a * Math.sin(2 * Math.PI * f * t);
    m += 0.2 * (rand.uniform() - 0.5); // programme noise
    ph += (2 * Math.PI * (fc + 75e3 * m)) / fs;
    out[2 * k] = Math.cos(ph) * 0.3; out[2 * k + 1] = Math.sin(ph) * 0.3;
  }
  return out;
}

const rand = synth.rng(SEED);
const pick = (a) => a[Math.floor(rand.uniform() * a.length)];
const boxes = { tight: [], margin: [], wide: [] };
let falseAlarms = 0, nulls = 0;
const t0 = Date.now();
for (let c = 0; c < COUNT; c++) {
  const type = pick(['psk', 'psk', 'qam', 'fsk', 'fsk', 'ook']);
  const rate = Math.round(2e3 * 10 ** (rand.uniform() * 1.4)); // 2 k .. 50 k
  const sig = { type, symbol_rate: rate, frequency: Math.round((rand.uniform() - 0.5) * 200e3), start: 0.05, duration: 0.3, snr_db: 12 + 20 * rand.uniform() };
  if (type === 'psk') sig.order = pick([2, 4, 8]);
  if (type === 'qam') sig.order = pick([16, 64]);
  if (type === 'fsk') { sig.order = pick([2, 2, 4]); sig.deviation = rate * (0.5 + 1.5 * rand.uniform()); }
  const recipe = { sample_rate: FS, duration: 0.4, seed: SEED * 1000 + c, noise_dbfs: -40, signals: [sig] };
  let lo, hi;
  try { [lo, hi] = synth.occupied(synth.normalise(recipe).signals[0], synth.normalise(recipe)); } catch { c--; continue; }
  const meta = write(`c${c}`, recipe);
  const w = hi - lo;
  const cases = {
    tight: { t0: 0.06, t1: 0.34, f0: lo, f1: hi },
    margin: { t0: 0.03, t1: 0.37, f0: lo - 0.25 * w, f1: hi + 0.25 * w },
    wide: { t0: 0, t1: 0.4, f0: Math.max(-FS / 2, lo - 3 * w), f1: Math.min(FS / 2, hi + 3 * w) },
  };
  for (const [k, box] of Object.entries(cases)) {
    const e = estimate(meta, box), ok = e !== null && Math.abs(e / rate - 1) < 0.01;
    boxes[k].push(ok);
    if (e === null) nulls++;
    if (VERBOSE && !ok) console.log(`  miss ${k}: ${synth.normalise(recipe).signals[0].type}${sig.order || ''} ${rate} baud, snr ${sig.snr_db.toFixed(1)}: ${e === null ? 'null' : e.toFixed(1)}`);
  }
}
// no symbol rate: tones, chirps, noise, analog FM
const none = [];
for (let c = 0; c < Math.max(4, COUNT >> 2); c++) {
  const f = Math.round((rand.uniform() - 0.5) * 300e3), base = { sample_rate: FS, duration: 0.4, seed: SEED * 7000 + c, noise_dbfs: -40 };
  none.push(['tone', write(`t${c}`, { ...base, signals: [{ type: 'tone', frequency: f, start: 0, duration: 0.4, snr_db: 30 }] }), { f0: f - 20e3, f1: f + 20e3 }]);
  none.push(['chirp', write(`h${c}`, { ...base, signals: [{ type: 'chirp', frequency: f - 20e3, to: f + 20e3, start: 0, duration: 0.4, snr_db: 25 }] }), { f0: f - 40e3, f1: f + 40e3 }]);
  none.push(['noise', write(`n${c}`, { ...base, signals: [{ type: 'noise', frequency: f, bandwidth: 50e3, start: 0, duration: 0.4, snr_db: 15 }] }), { f0: f - 40e3, f1: f + 40e3 }]);
  const fmFs = 1e6, fc = Math.round((rand.uniform() - 0.5) * 200e3);
  none.push(['analog FM', write(`fm${c}`, { ...base, sample_rate: fmFs }, analogFm(0.4 * fmFs, fmFs, fc, synth.rng(c + 99))), { f0: fc - 100e3, f1: fc + 100e3 }]);
}
const fa = {};
for (const [kind, meta, band] of none) {
  const e = estimate(meta, { t0: 0, t1: 0.4, ...band });
  if (e !== null) { falseAlarms++; fa[kind] = (fa[kind] || 0) + 1; if (VERBOSE) console.log(`  false alarm: ${kind} -> ${e.toFixed(1)}`); }
}
fs.rmSync(dir, { recursive: true, force: true });
const n = boxes.tight.length, count = (a) => a.filter(Boolean).length;
console.log(`seed ${SEED}: within 1 % of ${n}: tight ${count(boxes.tight)}, margin ${count(boxes.margin)}, wide ${count(boxes.wide)}; `
  + `false alarms ${falseAlarms} of ${none.length}${falseAlarms ? ` ${JSON.stringify(fa)}` : ''} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
