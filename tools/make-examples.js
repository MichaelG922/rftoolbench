#!/usr/bin/env node
'use strict';
// Builds example recordings for trying RF Toolbench, one folder per feature, each with a README of what to try.
//   node tools/make-examples.js [<folder>]   default test/workspace/ (the folder F5 opens), which git ignores
// Re-run any time: it rewrites only its own numbered folders. The same script gives byte-identical files.
const fs = require('fs');
const path = require('path');
const synth = require('../src/synth');
const fx = require('../test/fixtures');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..', 'test', 'workspace'));
const TAU = 2 * Math.PI;
const DATETIME = '2026-12-21T12:00:00.000000Z';

const dir = (name) => { const d = path.join(ROOT, name); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file, data) => { fs.writeFileSync(file, data); console.log('  ', path.relative(ROOT, file)); };
const readme = (d, text) => write(path.join(d, 'README.md'), `${text.trim()}\n`);
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;

/** A synth recipe as a SigMF pair, with a start time added (for UTC axes and Compare). */
function sigmf(d, name, recipe, { datetime = DATETIME } = {}) {
  const base = path.join(d, name);
  synth.writeRecording(recipe, base);
  const meta = JSON.parse(fs.readFileSync(`${base}.sigmf-meta`, 'utf8'));
  if (datetime) meta.captures[0]['core:datetime'] = datetime;
  fs.writeFileSync(`${base}.sigmf-meta`, json(meta));
  console.log('  ', path.relative(ROOT, base) + '.sigmf-meta / -data');
  return meta;
}

/** Writes interleaved float I/Q as a cf32 SigMF pair with our own metadata. */
function writeSigmf(base, iq, rate, center, { annotations = [], description, datetime = DATETIME } = {}) {
  write(`${base}.sigmf-data`, Buffer.from(new Float32Array(iq).buffer));
  write(`${base}.sigmf-meta`, json({
    global: { 'core:datatype': 'cf32_le', 'core:sample_rate': rate, 'core:version': '1.0.0', 'core:description': description },
    captures: [{ 'core:sample_start': 0, 'core:frequency': center, ...(datetime ? { 'core:datetime': datetime } : {}) }],
    annotations,
  }));
}

/** Candidates from SigMF annotations (absolute Hz, seconds). */
function boxes(meta) {
  const fs_ = meta.global['core:sample_rate'];
  return meta.annotations.map((a, i) => ({
    id: `s${i + 1}`, label: a['core:label'],
    frequency_hz: (a['core:freq_lower_edge'] + a['core:freq_upper_edge']) / 2,
    bandwidth_hz: a['core:freq_upper_edge'] - a['core:freq_lower_edge'],
    start_time_s: a['core:sample_start'] / fs_, end_time_s: (a['core:sample_start'] + a['core:sample_count']) / fs_,
  }));
}

/** Windowed-sinc (Hamming) low-pass, cutoff in cycles / sample. */
function lowpass(n, cutoff) {
  const h = [], m = (n - 1) / 2;
  for (let k = 0; k < n; k++) {
    const x = k - m, s = x === 0 ? 2 * cutoff : Math.sin(TAU * cutoff * x) / (Math.PI * x);
    h.push(s * (0.54 - 0.46 * Math.cos((TAU * k) / (n - 1))));
  }
  const g = h.reduce((a, b) => a + b, 0);
  return h.map((v) => v / g);
}

const clamp = (iq, lim = 0.999) => iq.map((v) => Math.max(-lim, Math.min(lim, v)));
const r6 = (v) => +v.toPrecision(6);

// ---------------------------------------------------------------------------------------------------------------- 01
function viewerBasics() {
  const d = dir('01-viewer-basics');
  sigmf(d, 'overview_433.92MHz', { ...synth.EXAMPLE, description: 'Seven signal types, each labelled: the place to start.' });
  const bursts = [];
  for (let k = 0; k < 12; k++) bursts.push({ type: 'ook', symbol_rate: 4e3, frequency: -300e3 + k * 50e3, start: 0.15 + k * 0.32, duration: 0.004, snr_db: 18, label: `burst ${k + 1}` });
  sigmf(d, 'short_bursts_4s', {
    sample_rate: 1e6, duration: 4, center_frequency: 915e6, seed: 3, noise_dbfs: -50, datatype: 'ci16_le',
    description: 'Twelve 4 ms bursts in 4 s: sparse detail can miss them, Row = peak shows them all.',
    signals: [{ type: 'tone', frequency: 380e3, start: 0, duration: 4, snr_db: 30, label: 'carrier' }, ...bursts],
  });
  readme(d, `
# Viewer basics

- **overview_433.92MHz**: tone, QPSK, 2FSK, 16QAM, OOK, chirp and noise, each a labelled band (magenta) from its SigMF
  annotation. Try: wheel / Ctrl+wheel zoom, drag a box (selection panel measurements), Shift+click or **M** for markers,
  **P** for peak, Space to play, **?** for every shortcut, the UTC time axis (the recording has a start time).
- **short_bursts_4s** (ci16): twelve 4 ms bursts. Switch *Detail* to *sparse* and some disappear; *Row = peak* brings
  them back. Good for playback with *Follow* and the overview minimap.

CLI (from the repo root, same DSP as the viewer):

    node bin/rftoolbench.js render  test/workspace/01-viewer-basics/overview_433.92MHz.sigmf-meta --out /tmp/overview.png
    node bin/rftoolbench.js measure test/workspace/01-viewer-basics/overview_433.92MHz.sigmf-meta --time 0.1:0.4 --offset 50k:150k
`);
}

// ---------------------------------------------------------------------------------------------------------------- 02
function timeIq() {
  const d = dir('02-time-iq');
  const list = [
    ['bpsk_25kBd', { type: 'psk', order: 2, symbol_rate: 25e3 }],
    ['qpsk_25kBd', { type: 'psk', order: 4, symbol_rate: 25e3 }],
    ['8psk_20kBd', { type: 'psk', order: 8, symbol_rate: 20e3 }],
    ['16qam_20kBd', { type: 'qam', order: 16, symbol_rate: 20e3 }],
    ['64qam_15kBd', { type: 'qam', order: 64, symbol_rate: 15e3 }],
    ['2fsk_9600Bd', { type: 'fsk', order: 2, symbol_rate: 9600, deviation: 4800 }],
    ['4fsk_4800Bd', { type: 'fsk', order: 4, symbol_rate: 4800, deviation: 3600 }],
    ['4fsk_4800Bd_dev5400_misread', { type: 'fsk', order: 4, symbol_rate: 4800, deviation: 5400 }, 16], // seed 16: estimator says 24 kHz (env line)
    ['ook_2kBd', { type: 'ook', symbol_rate: 2e3 }],
  ];
  list.forEach(([name, s, seed], k) => sigmf(d, name, {
    sample_rate: 250e3, duration: 0.4, center_frequency: 433.92e6, seed: seed ?? 10 + k, noise_dbfs: -55,
    signals: [{ ...s, frequency: 0, start: 0.05, duration: 0.3, snr_db: 25 }],
  }));
  sigmf(d, 'qpsk_low_snr_6dB', {
    sample_rate: 250e3, duration: 0.4, center_frequency: 433.92e6, seed: 30, noise_dbfs: -55,
    signals: [{ type: 'psk', order: 4, symbol_rate: 25e3, frequency: 0, start: 0.05, duration: 0.3, snr_db: 6 }],
  });
  readme(d, `
# Time / IQ

One clean signal per file (true parameters in each annotation's \`rftoolbench:truth\`). Drag a box over the burst and
press **T**: symbol rate, constellation, eye, line spectra (x², x⁴, x⁸), CCDF / PAPR, frequency vs time (FSK).

- PSK / QAM: compare the x² / x⁴ / x⁸ carrier lines between BPSK, QPSK and 8PSK.
- FSK: the *Frequency* plot shows the 2 or 4 levels.
- **qpsk_low_snr_6dB**: the same QPSK, close to the noise; see how the estimates hold up.
- **4fsk_4800Bd_dev5400_misread**: a known miss. The true rate is 4800 Bd, but the estimate is 24 kHz (from the
  envelope, 5 × the rate). It depends on the data: seed 16 shows it, other seeds may not. The same signal at 3600 or 7200 Hz deviation reads 4800 correctly.
`);
}

// ---------------------------------------------------------------------------------------------------------------- 03
/** A melody: [Hz, seconds] notes, as an audio-rate function plus its tone list per instant (for exact SSB). */
function melody(notes) {
  const ends = []; let t = 0;
  for (const [f, dur] of notes) { t += dur; ends.push([t, f]); }
  const total = t;
  return (time) => { const tt = time % total; for (const [e, f] of ends) if (tt < e) return f; return ends[ends.length - 1][1]; };
}

function listen() {
  const d = dir('03-listen-demod');
  const rate = 1e6, dur = 3, N = rate * dur, fc = 100e6;
  const iq = new Float64Array(2 * N);
  const rand = synth.rng(7), sd = Math.sqrt(10 ** (-60 / 10) / 2);
  for (let i = 0; i < 2 * N; i++) iq[i] = sd * rand.gauss();
  const scale = [523.25, 587.33, 659.25, 698.46, 783.99, 880, 987.77, 1046.5];
  const up = melody(scale.map((f) => [f, 0.2]));
  const down = melody([...scale].reverse().map((f) => [f, 0.2]));
  const arp = melody([[440, 0.15], [554.37, 0.15], [659.25, 0.15], [880, 0.3], [0, 0.15]]);
  const beep = melody([[1000, 0.1], [0, 0.1], [1000, 0.3], [0, 0.1]]); // dit dah
  const stations = [
    { name: 'WFM', off: -300e3, half: 100e3, amp: 0.12, kind: 'fm', dev: 75e3, audio: up },
    { name: 'NBFM', off: -120e3, half: 8e3, amp: 0.06, kind: 'fm', dev: 3e3, audio: arp },
    { name: 'AM', off: 60e3, half: 5e3, amp: 0.06, kind: 'am', audio: down },
    { name: 'USB', off: 200e3, half: 3e3, amp: 0.05, kind: 'usb', audio: up, lo: 0, hi: 3e3 },
    { name: 'LSB', off: 320e3, half: 3e3, amp: 0.05, kind: 'lsb', audio: beep, lo: -3e3, hi: 0 },
  ];
  for (const st of stations) {
    let pa = 0, pc = 0, pt = 0; // audio phase (for FM / AM / SSB), carrier phase
    for (let n = 0; n < N; n++) {
      const t = n / rate, fa = st.audio(t), a = fa ? Math.sin(pa) : 0;
      pa += (TAU * (fa || 0)) / rate;
      let re, im;
      if (st.kind === 'fm') { pc += (TAU * (st.off + st.dev * a)) / rate; re = Math.cos(pc); im = Math.sin(pc); }
      else if (st.kind === 'am') { pc += (TAU * st.off) / rate; const e = 1 + 0.7 * a; re = e * Math.cos(pc); im = e * Math.sin(pc); }
      else { // SSB of a tone: one complex exponential above (USB) or below (LSB) the suppressed carrier
        const sgn = st.kind === 'usb' ? 1 : -1;
        pt += (TAU * (st.off + sgn * (fa || 0))) / rate; const e = fa ? 1 : 0; re = e * Math.cos(pt); im = e * Math.sin(pt);
      }
      iq[2 * n] += st.amp * re; iq[2 * n + 1] += st.amp * im;
    }
  }
  const annotations = stations.map((st) => ({
    'core:sample_start': 0, 'core:sample_count': N, 'core:label': st.name,
    'core:freq_lower_edge': fc + st.off + (st.lo ?? -st.half), 'core:freq_upper_edge': fc + st.off + (st.hi ?? st.half),
  }));
  writeSigmf(path.join(d, 'analog_stations_100MHz'), iq, rate, fc, { annotations, description: 'WFM, NBFM, AM, USB and LSB stations playing tones.' });
  readme(d, `
# Listen (demodulation)

**analog_stations_100MHz**: five stations, 3 s, labelled:

| Band | Offset | Audio |
|---|---|---|
| WFM (75 kHz dev) | -300 kHz | scale going up |
| NBFM (3 kHz dev) | -120 kHz | arpeggio |
| AM (70 %) | +60 kHz | scale going down |
| USB | +200 kHz (carrier) | scale going up |
| LSB | +320 kHz (carrier) | Morse-like beeps |

Select a station's band (or click its magenta label), choose *Listen*, and pick the demodulator. Try the wrong
sideband on USB / LSB, and AM on the FM stations, to hear the difference.
`);
}

// ---------------------------------------------------------------------------------------------------------------- 04
function extract() {
  const d = dir('04-extract');
  const signals = [
    { type: 'fsk', order: 2, symbol_rate: 4800, deviation: 2400, frequency: -650e3, start: 0.1, duration: 0.6, snr_db: 22, label: 'NBFSK 12.5k' },
    { type: 'fsk', order: 4, symbol_rate: 4800, deviation: 1800, frequency: -312.5e3, start: 0.3, duration: 0.9, snr_db: 20, label: '4FSK 4.8k' },
    { type: 'psk', order: 4, symbol_rate: 18e3, frequency: 0, start: 0.05, duration: 1.3, snr_db: 25, label: 'QPSK 25k' },
    { type: 'psk', order: 2, symbol_rate: 9600, frequency: 237.5e3, start: 0.6, duration: 0.5, snr_db: 18, label: 'BPSK' },
    { type: 'qam', order: 16, symbol_rate: 40e3, frequency: 600e3, start: 0.2, duration: 0.4, snr_db: 28, label: '16QAM 50k' },
    { type: 'tone', frequency: 800e3, start: 0.9, duration: 0.4, snr_db: 30, label: 'CW' },
  ];
  const meta = sigmf(d, 'wideband_915.0000MHz_2Msps', {
    sample_rate: 2e6, duration: 1.5, center_frequency: 915e6, seed: 4, noise_dbfs: -50, datatype: 'ci16_le',
    description: 'Six narrow channels in 2 MHz, to cut out with Extract.', signals,
  });
  write(path.join(d, 'wideband_915.0000MHz_2Msps.candidates.json'), json({
    recording: 'wideband_915.0000MHz_2Msps.sigmf-meta',
    capture: { sample_rate_hz: 2e6, center_frequency_hz: 915e6 },
    candidates: boxes(meta).map((b) => ({ ...b, id: `ch${b.id.slice(1)}` })),
  }));
  readme(d, `
# Extract

**wideband_915.0000MHz_2Msps** (ci16): six narrow channels in 2 MHz.

- Draw a box round one channel and press **X** (or *Extract…*): pick the decimated rate or 48 k, and the new cf32 SigMF
  opens beside it, at the channel's real frequency. Open Time / IQ on the extraction.
- Load **wideband_915.0000MHz_2Msps.candidates.json** (candidates panel) and use *Extract all…*: one file per channel,
  named with the ids ch1…ch6.
- Then *Compare…* an extraction with this recording: it lines up in time and frequency on its own.
`);
}

// ---------------------------------------------------------------------------------------------------------------- 05
function masks() {
  const d = dir('05-mask-new-energy');
  const signals = [
    { type: 'tone', frequency: -400e3, start: 0, duration: 4, snr_db: 35, label: 'beacon A' },
    { type: 'tone', frequency: 150e3, start: 0, duration: 4, snr_db: 30, label: 'beacon B' },
    { type: 'psk', order: 4, symbol_rate: 30e3, frequency: -250e3, start: 0, duration: 4, snr_db: 15, label: 'always-on QPSK' },
  ];
  const fresh = [
    [{ type: 'ook', symbol_rate: 2e3, frequency: -100e3, start: 1.6, duration: 0.15, snr_db: 18 }, 'new OOK'],
    [{ type: 'fsk', order: 2, symbol_rate: 10e3, deviation: 8e3, frequency: 50e3, start: 2.0, duration: 0.3, snr_db: 15 }, 'new FSK'],
    [{ type: 'psk', order: 2, symbol_rate: 20e3, frequency: 300e3, start: 2.6, duration: 0.2, snr_db: 12 }, 'new BPSK'],
    [{ type: 'chirp', frequency: 380e3, to: 450e3, start: 3.0, duration: 0.5, snr_db: 15 }, 'new chirp'],
    [{ type: 'tone', frequency: -20e3, start: 3.4, duration: 0.05, snr_db: 25 }, 'new blip'],
  ];
  sigmf(d, 'quiet_then_busy_1Msps', {
    sample_rate: 1e6, duration: 4, center_frequency: 2.45e9, seed: 5, noise_dbfs: -50, datatype: 'ci16_le',
    description: 'Three always-on signals; five new ones appear after 1.5 s.',
    signals: [...signals, ...fresh.map(([s, label]) => ({ ...s, label }))],
  });
  readme(d, `
# Mask and new energy

**quiet_then_busy_1Msps**: three signals on all the time; from 1.5 s, five new ones appear.

1. Zoom to 0–1.4 s (nothing new yet) and *Learn from view* in the *Mask* row.
2. Zoom out and *Find new energy*: it should list the five new signals (OOK, FSK, BPSK, chirp, blip), not the three
   always-on ones.
3. Try a *Flat* mask instead: everything above it is listed, the beacons too.
4. Turn on *Occupancy*: the always-on signals sit near 100 %, the new ones low.
`);
}

// ---------------------------------------------------------------------------------------------------------------- 06
function scoring() {
  const d = dir('06-candidates-scoring');
  const rand = synth.rng(99);
  const signals = [];
  for (let k = 0; k < 10; k++) {
    signals.push({
      type: ['ook', 'psk', 'fsk'][k % 3], ...(k % 3 === 1 ? { order: 2 } : {}), ...(k % 3 === 2 ? { order: 2, deviation: 6e3 } : {}),
      symbol_rate: [3e3, 15e3, 8e3][k % 3], frequency: Math.round((rand.uniform() - 0.5) * 800e3 / 1e3) * 1e3,
      start: +(0.1 + k * 0.28).toFixed(3), duration: +(0.08 + 0.1 * rand.uniform()).toFixed(3), snr_db: 12 + Math.round(10 * rand.uniform()),
    });
  }
  const meta = sigmf(d, 'detections_3s', {
    sample_rate: 1e6, duration: 3, center_frequency: 433.92e6, seed: 6, noise_dbfs: -50,
    description: 'Ten bursts; their annotations are the ground truth for Score.', signals,
  });
  const truth = boxes(meta);
  const jitter = (b, dt, df) => ({ ...b, start_time_s: r6(b.start_time_s + dt), end_time_s: r6(b.end_time_s + dt), frequency_hz: r6(b.frequency_hz + df) });
  const good = truth.map((b, i) => ({ ...jitter(b, (rand.uniform() - 0.5) * 0.01, (rand.uniform() - 0.5) * 2e3), id: `d${i + 1}`, records: 1 + (i % 4) }));
  const noisy = [
    ...truth.filter((_, i) => i !== 3 && i !== 7).map((b, i) => ({ ...jitter(b, (rand.uniform() - 0.5) * 0.006, (rand.uniform() - 0.5) * 3e3), id: `d${i + 1}` })),
    { id: 'fa1', label: 'false alarm', frequency_hz: 433.92e6 + 410e3, bandwidth_hz: 20e3, start_time_s: 1.2, end_time_s: 1.3 },
    { id: 'fa2', label: 'false alarm', frequency_hz: 433.92e6 - 455e3, bandwidth_hz: 30e3, start_time_s: 2.5, end_time_s: 2.7 },
  ];
  noisy[0] = { ...noisy[0], frequency_hz: noisy[0].frequency_hz + noisy[0].bandwidth_hz * 0.8, label: 'off in frequency' };
  const wrap = (c) => json({ recording: 'detections_3s.sigmf-meta', capture: { sample_rate_hz: 1e6, center_frequency_hz: 433.92e6 }, candidates: c });
  write(path.join(d, 'detector_good.candidates.json'), wrap(good));
  write(path.join(d, 'detector_noisy.candidates.json'), wrap(noisy));
  readme(d, `
# Candidates and scoring

**detections_3s**: ten bursts. Its annotations are the truth (Generate Test Signal recordings carry their own).

- Load **detector_good.candidates.json** in the candidates panel: ten boxes, slightly jittered. *Score*: 10 hits.
- Load **detector_noisy.candidates.json**: two misses, two false alarms, one box off in frequency. *Score* draws hits
  green, false alarms red, misses dashed orange. Try changing the IoU threshold, *Save score…*, and *Add to truth*.
- The *Records* column and label filter work on the good file.

CLI (exits 3 below a minimum):

    node bin/rftoolbench.js score test/workspace/06-candidates-scoring/detections_3s.sigmf-meta \\
      --candidates test/workspace/06-candidates-scoring/detector_noisy.candidates.json --min-recall 0.9
`);
}

// ---------------------------------------------------------------------------------------------------------------- 07
function compare() {
  const d = dir('07-compare');
  const recipe = {
    sample_rate: 1e6, duration: 1, center_frequency: 433.92e6, seed: 8, noise_dbfs: -50,
    description: 'The input of a channel filter (see filter_output).',
    signals: [
      { type: 'psk', order: 4, symbol_rate: 40e3, frequency: 100e3, start: 0.1, duration: 0.8, snr_db: 20, label: 'wanted QPSK' },
      { type: 'tone', frequency: 160e3, start: 0, duration: 1, snr_db: 40, label: 'adjacent tone' },
      { type: 'fsk', order: 2, symbol_rate: 10e3, deviation: 10e3, frequency: -200e3, start: 0.3, duration: 0.5, snr_db: 15 },
    ],
  };
  sigmf(d, 'filter_input_1Msps', recipe);
  // The "DSP under test": shift +100 kHz to 0, 129-tap low-pass at 50 kHz, decimate by 4.
  const { iq } = synth.render(recipe);
  const N = iq.length / 2, D = 4, shift = 100e3, h = lowpass(129, 50e3 / 1e6), M = Math.floor(N / D), half = (h.length - 1) / 2;
  const x = new Float64Array(2 * N);
  for (let n = 0; n < N; n++) {
    const c = Math.cos((-TAU * shift * n) / 1e6), s = Math.sin((-TAU * shift * n) / 1e6);
    x[2 * n] = iq[2 * n] * c - iq[2 * n + 1] * s; x[2 * n + 1] = iq[2 * n] * s + iq[2 * n + 1] * c;
  }
  const y = new Float64Array(2 * M);
  for (let m = 0; m < M; m++) {
    let re = 0, im = 0;
    for (let k = 0; k < h.length; k++) { const n = m * D + half - k; if (n >= 0 && n < N) { re += h[k] * x[2 * n]; im += h[k] * x[2 * n + 1]; } }
    y[2 * m] = re; y[2 * m + 1] = im;
  }
  writeSigmf(path.join(d, 'filter_output_250ksps'), y, 1e6 / D, 433.92e6 + shift, { description: 'filter_input shifted by -100 kHz, low-passed at 50 kHz, decimated by 4.' });
  readme(d, `
# Compare

**filter_input_1Msps** goes through a channel filter (shift the QPSK at +100 kHz to 0, low-pass at 50 kHz, decimate by
4) to give **filter_output_250ksps**, centred on the QPSK. Both carry the same start time.

1. Open filter_input, *Compare…* (Traces bar) and pick filter_output: the pink trace lands on the QPSK; the adjacent
   tone at +160 kHz is gone in it.
2. Try *Live − ref*, and *Open beside, linked playhead* / *…and zoom*.
3. Click the **vs** chip to offset by hand.
`);
}

// ---------------------------------------------------------------------------------------------------------------- 08
function filters() {
  const d = dir('08-filter-response');
  const lp = lowpass(63, 0.1).map(r6);
  const bp = lowpass(81, 0.05).map((v, k) => r6(2 * v * Math.cos(TAU * 0.25 * (k - 40))));
  const hb = lowpass(31, 0.25);
  const cx = lowpass(48, 0.08).map((v, k) => [r6(v * Math.cos(TAU * 0.15 * k)), r6(v * Math.sin(TAU * 0.15 * k))]);
  write(path.join(d, 'lowpass_63.txt'), `${lp.join('\n')}\n`);
  write(path.join(d, 'bandpass.py'), `import numpy as np\n\n# select the array (or the whole line) and right-click > Show Filter Response\ntaps = np.array([${bp.join(', ')}])\n`);
  write(path.join(d, 'halfband.h'), `/* select the initialiser and right-click > Show Filter Response */\nstatic const float halfband[${hb.length}] = {\n  ${hb.map((v) => `${r6(v)}f`).join(', ')}\n};\n`);
  write(path.join(d, 'halfband.coe'), `radix=10;\ncoefficient_vector=${hb.map((v) => Math.round(v * 32767)).join(',')};\n`);
  write(path.join(d, 'complex_shifted.py'), `# complex taps: the response is asymmetric, shown from -fs/2 to fs/2\ntaps = [${cx.map(([a, b]) => `${a}${b < 0 ? '-' : '+'}${Math.abs(b)}j`).join(', ')}]\n`);
  write(path.join(d, 'matlab.m'), `b = [${lowpass(41, 0.2).map(r6).join(' ')}];\n`);
  write(path.join(d, 'iir_two_arrays.py'), `# two arrays: the command will not guess, select b or a\nfrom scipy.signal import lfilter\ny = lfilter([0.2, 0.4, 0.2], [1.0, -0.5, 0.3], x)\n`);
  write(path.join(d, 'lowpass_63.npy'), fx.npy('<f8', [lp.length], Float64Array.from(lp)));
  readme(d, `
# Filter response

Run **RF Toolbench: Show Filter Response** with each one:

- **lowpass_63.txt** / **lowpass_63.npy**: right-click the file in the explorer (63-tap Hamming, cutoff 0.1 fs).
- **bandpass.py**: select the \`np.array([...])\` and right-click (band-pass at fs / 4).
- **halfband.h**, **halfband.coe**, **matlab.m**: C initialiser, Xilinx coe, MATLAB vector.
- **complex_shifted.py**: complex taps; the response shows only on one side.
- **iir_two_arrays.py**: select the whole line and you are asked to pick one array.

With a recording open (any from 01), use *Overlay on* to draw the response over its spectrum.
`);
}

// ---------------------------------------------------------------------------------------------------------------- 09
function formats() {
  const d = dir('09-formats');
  const rate = 2.4e6, fc = 433.92e6;
  const { iq } = synth.render({
    sample_rate: rate, duration: 0.25, center_frequency: fc, seed: 9, noise_dbfs: -40,
    signals: [
      { type: 'tone', frequency: -600e3, start: 0, duration: 0.25, power_dbfs: -14 },
      { type: 'psk', order: 4, symbol_rate: 100e3, frequency: 200e3, start: 0.05, duration: 0.15, power_dbfs: -16 },
      { type: 'fsk', order: 2, symbol_rate: 20e3, deviation: 30e3, frequency: -150e3, start: 0.1, duration: 0.1, power_dbfs: -16 },
    ],
  });
  const x = clamp(iq), N = x.length / 2;
  write(path.join(d, 'capture_433.9200MHz_2.4Msps.cu8'), fx.encode(x, 'cu8'));
  write(path.join(d, 'capture_433.9200MHz_2.4Msps.cs8'), fx.encode(x, 'ci8'));
  write(path.join(d, 'capture_433.9200MHz_2.4Msps.cs16'), fx.encode(x, 'ci16_le'));
  write(path.join(d, 'capture_433.9200MHz_2.4Msps.cf32'), fx.encode(x, 'cf32_le'));
  write(path.join(d, 'g001_433.92M_2400k.cs16'), fx.encode(x, 'ci16_le'));
  write(path.join(d, 'with_sidecar.cs16'), fx.encode(x, 'ci16_le'));
  write(path.join(d, 'with_sidecar.cs16.meta.json'), json({ sample_rate_hz: '2.4M', center_frequency_hz: '433.92 MHz', datetime: '2026-12-21T12:00:00Z' }));
  write(path.join(d, 'no_metadata.bin'), fx.encode(x, 'ci16_le'));
  write(path.join(d, 'iq_16bit_auxi.wav'), fx.wav(x, rate, { bits: 16, auxiCenter: fc }));
  write(path.join(d, 'iq_float32.wav'), fx.wav(x, rate, { float: true }));
  // SDRangel .sdriq: 32-byte header (rate, centre, start ms, bits, filler, CRC32 of the first 28 bytes), then ci16
  const h = Buffer.alloc(32);
  h.writeUInt32LE(rate, 0); h.writeBigUInt64LE(BigInt(fc), 4); h.writeBigUInt64LE(BigInt(Date.parse(DATETIME)), 12); h.writeUInt32LE(16, 20);
  h.writeUInt32LE(require('zlib').crc32(h.subarray(0, 28)) >>> 0, 28);
  write(path.join(d, 'sdrangel_16bit.sdriq'), Buffer.concat([h, fx.encode(x, 'ci16_le')]));
  // NumPy
  write(path.join(d, 'complex64_433.9200MHz_2.4Msps.npy'), fx.npy('<c8', [N], new Float32Array(x)));
  const pairs = Int16Array.from(x, (v) => Math.round(v * 32767));
  write(path.join(d, 'pairs_int16_433.9200MHz_2.4Msps.npy'), fx.npy('<i2', [N, 2], pairs));
  const half = new Float32Array(x.length / 2); for (let i = 0; i < half.length; i++) half[i] = x[i] * 0.5;
  write(path.join(d, 'several_arrays.npz'), fx.zip({
    'iq.npy': fx.npy('<c8', [N], new Float32Array(x)),
    'iq_quiet.npy': fx.npy('<c8', [half.length / 2], half),
    'fs.npy': fx.npy('<f8', [], Float64Array.of(rate)),
    'fc.npy': fx.npy('<f8', [], Float64Array.of(fc)),
    't.npy': fx.npy('<f8', [4], Float64Array.of(0, 1, 2, 3)),
  }));
  write(path.join(d, 'fortran_order_refused.npy'), fx.npy('<f4', [N, 2], new Float32Array(x), { fortran: true }));
  // Broken files: the error page and the not-a-whole-number-of-samples note
  write(path.join(d, 'broken.sigmf-meta'), '{ "global": { "core:datatype": "cf32_le", "core:sample_rate": 1e6, \n');
  write(path.join(d, 'broken.sigmf-data'), Buffer.alloc(800));
  write(path.join(d, 'odd_size_433.92MHz_2.4Msps.cs16'), Buffer.concat([fx.encode(x.subarray(0, 20000), 'ci16_le'), Buffer.from([1])]));
  readme(d, `
# File formats

The same 0.25 s capture (CW at -600 kHz, QPSK at +200 kHz, FSK at -150 kHz; 2.4 Msps, 433.92 MHz) in every format:

| File | Rate / centre from |
|---|---|
| capture_433.9200MHz_2.4Msps.cu8 / .cs8 / .cs16 / .cf32 | file name |
| g001_433.92M_2400k.cs16 | rtl_433-style name |
| with_sidecar.cs16 | with_sidecar.cs16.meta.json (also gives the UTC start) |
| no_metadata.bin | nothing: right-click > *Open in RF Toolbench IQ Viewer*, you are asked (say ci16_le, 2.4M) |
| iq_16bit_auxi.wav | WAV header + auxi chunk; right-click to open |
| iq_float32.wav | WAV header only (no centre); right-click to open |
| sdrangel_16bit.sdriq | its header |
| complex64_…npy, pairs_int16_…npy | NumPy header + file name |
| several_arrays.npz | \`fs\` / \`fc\` scalars; asks which array (\`iq\`, \`iq_quiet\`); try *Show Another Array of the .npz* |

Errors on purpose: **broken.sigmf-meta** (error page with *Try again*), **odd_size_….cs16** (opens with a note),
**fortran_order_refused.npy** (refused with the fix). Use *Metadata…* (gear button) to change rate / centre later.
`);
}

// ---------------------------------------------------------------------------------------------------------------- 10
function autoReload() {
  const d = dir('10-auto-reload');
  write(path.join(d, 'live.js'), `#!/usr/bin/env node
'use strict';
// node live.js grow     appends 0.25 s every 0.5 s to live_100.0000MHz_1Msps.cf32 for 20 s (a capture being written)
// node live.js rewrite  rewrites it every 2 s with the tone somewhere else (a script re-running)
const fs = require('fs');
const path = require('path');
const FILE = path.join(__dirname, 'live_100.0000MHz_1Msps.cf32');
const RATE = 1e6, mode = process.argv[2] || 'grow';
let n0 = 0, step = 0;
function chunk(n, f) {
  const b = new Float32Array(2 * n);
  for (let i = 0; i < n; i++) {
    const ph = (2 * Math.PI * f * (n0 + i)) / RATE, g = () => (Math.random() - 0.5) * 0.004;
    b[2 * i] = 0.3 * Math.cos(ph) + g(); b[2 * i + 1] = 0.3 * Math.sin(ph) + g();
  }
  n0 += n;
  return Buffer.from(b.buffer);
}
if (mode === 'grow') {
  fs.writeFileSync(FILE, chunk(RATE / 4, -300e3));
  console.log('open', FILE, 'in the viewer; growing for 20 s');
  const t = setInterval(() => {
    fs.appendFileSync(FILE, chunk(RATE / 4, -300e3 + 15e3 * ++step));
    if (step >= 40) { clearInterval(t); console.log('done'); }
  }, 500);
} else {
  const write = () => { n0 = 0; const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, chunk(RATE / 2, -400e3 + 80e3 * (step++ % 10))); fs.renameSync(tmp, FILE); };
  write(); console.log('open', FILE, 'in the viewer; rewriting every 2 s, Ctrl+C to stop');
  setInterval(write, 2000);
}
`);
  readme(d, `
# Auto-reload

From a terminal in this folder (any Node 18+):

    node live.js grow      # a capture still being written: the viewer follows the end
    node live.js rewrite   # a script that rewrites its output (atomic rename): the view, markers and selection stay

Open **live_100.0000MHz_1Msps.cf32** once it exists (run the script first). Set a marker or selection and watch them
survive the reloads. Delete the file mid-way to see the "last version" note.
`);
}

// ---------------------------------------------------------------------------------------------------------------- 11
function generator() {
  const d = dir('11-generate-test-signal');
  write(path.join(d, 'my_bursts.recipe.json'), json({
    sample_rate: 500e3, duration: 1, center_frequency: 868e6, seed: 42, noise_dbfs: -50, datatype: 'cf32_le',
    description: 'Edit me and run Generate Test Signal again.',
    signals: [
      { type: 'fsk', order: 2, symbol_rate: 10e3, deviation: 20e3, frequency: -120e3, start: 0.1, duration: 0.15, snr_db: 15, label: '2FSK' },
      { type: 'chirp', frequency: -50e3, to: 50e3, start: 0.35, duration: 0.2, snr_db: 12 },
      { type: 'psk', order: 8, symbol_rate: 25e3, frequency: 140e3, start: 0.6, duration: 0.3, snr_db: 22 },
    ],
  }));
  write(path.join(d, 'bad.recipe.json'), json({ sample_rate: 500e3, duration: 1, signals: [{ type: 'tone', frequency: 400e3, start: 0, duration: 2, snr_db: 10, colour: 'red' }] }));
  readme(d, `
# Generate Test Signal

- Open **my_bursts.recipe.json** and run **RF Toolbench: Generate Test Signal** (or right-click the file): it writes
  my_bursts.sigmf-meta / -data here and opens it. Change a field, run it again: the viewer reloads.
- **bad.recipe.json** is refused with the reason (unknown field, tone out of band, burst past the end).
- With nothing open, the command offers *Create example recipe*.
`);
}

// ---------------------------------------------------------------------------------------------------------------- 12
function python() {
  const d = dir('12-python-debugger-notebook');
  write(path.join(d, 'debug_me.py'), `"""Set a breakpoint on the print line, debug with Python (debugpy), then right-click \`iq\` (or select \`iq * 2\`)
in Variables / the editor > View in RF Toolbench. Needs NumPy in the interpreter VS Code uses."""
import numpy as np

fs = 1e6            # offered as the sample rate
fc = 433.92e6       # picked up as the centre
t = np.arange(200_000) / fs
rng = np.random.default_rng(1)
iq = (0.3 * np.exp(2j * np.pi * 100e3 * t) + 0.2 * np.exp(2j * np.pi * (-200e3 * t + 1e6 * t**2))
      + 0.01 * (rng.standard_normal(t.size) + 1j * rng.standard_normal(t.size))).astype(np.complex64)
pairs = np.stack([iq.real, iq.imag], axis=1)   # (N, 2) float32 works too
for k in range(3):
    iq = iq * np.exp(2j * np.pi * 20e3 * t).astype(np.complex64)   # with "Update at each stop", the viewer follows
    print(k, iq.shape)
`);
  const cell = (type, src) => ({ cell_type: type, metadata: {}, source: src.split(/(?<=\n)/), ...(type === 'code' ? { outputs: [], execution_count: null } : {}) });
  write(path.join(d, 'show_demo.ipynb'), json({
    cells: [
      cell('markdown', '# RF Toolbench in a notebook\n\n1. Run **RF Toolbench: Insert Notebook Helper** (it adds the helper as the first cell) and run it.\n2. Run the cells below.'),
      cell('code', 'import numpy as np\nfs, fc = 1e6, 433.92e6\nt = np.arange(500_000) / fs\nrng = np.random.default_rng(0)\niq = 0.3 * np.exp(2j * np.pi * 150e3 * t) + 0.01 * (rng.standard_normal(t.size) + 1j * rng.standard_normal(t.size))\niq[200_000:260_000] += 0.2 * np.exp(2j * np.pi * (-250e3 * t[:60_000] + 2e6 * t[:60_000] ** 2))'),
      cell('code', 'show(iq, fs=fs, fc=fc, name="tone + chirp")'),
      cell('code', 'show(np.stack([iq.real, iq.imag], axis=1).astype(np.float32), fs=fs, fc=fc, name="(N, 2) pairs")'),
    ],
    metadata: { kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' }, language_info: { name: 'python' } },
    nbformat: 4, nbformat_minor: 5,
  }));
  readme(d, `
# Python debugger and notebooks

Both need **NumPy** (and debugpy / a Jupyter kernel) in the Python environment VS Code uses.

- **debug_me.py**: breakpoint on the \`print\`, start debugging, right-click \`iq\` in Variables > *View in RF Toolbench*.
  Accept *Update at each stop* and step: the viewer follows the shifting tone.
- **show_demo.ipynb**: run *Insert Notebook Helper* first, then the cells. Drag to zoom the output; *Open in viewer*.
`);
}

for (const f of [viewerBasics, timeIq, listen, extract, masks, scoring, compare, filters, formats, autoReload, generator, python]) {
  console.log(f.name);
  f();
}
