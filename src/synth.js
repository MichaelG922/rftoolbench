'use strict';
// Generate test signal: a SigMF recording made from a recipe (JSON) of tones, chirps, band-limited noise and PSK / QAM / FSK / OOK
// bursts over white noise, each written as a SigMF annotation holding its true parameters ("rftoolbench:truth"). The same
// recipe (with its seed) always gives the same bytes.
//
// Levels: `noise_dbfs` is the total power of the background noise across the whole band (dBFS; null for none). A signal's
// level is `snr_db` over the noise in its own bandwidth (the symbol rate for PSK / QAM / FSK / OOK, the sweep for a chirp,
// the band for noise, the whole band for a tone), or `power_dbfs` directly.

const fs = require('fs');
const path = require('path');

const TAU = 2 * Math.PI;
const TYPES = ['tone', 'chirp', 'noise', 'psk', 'qam', 'fsk', 'ook'];
const DATATYPES = ['cf32_le', 'ci16_le'];
const MAX_SAMPLES = 1 << 27;

const RECIPE_KEYS = ['sample_rate', 'duration', 'center_frequency', 'seed', 'noise_dbfs', 'datatype', 'description', 'output', 'signals'];
const SIGNAL_KEYS = {
  common: ['type', 'frequency', 'start', 'duration', 'snr_db', 'power_dbfs', 'label', 'phase'],
  tone: [],
  chirp: ['to'],
  noise: ['bandwidth'],
  psk: ['order', 'symbol_rate', 'rolloff', 'timing'],
  qam: ['order', 'symbol_rate', 'rolloff', 'timing'],
  fsk: ['order', 'symbol_rate', 'deviation', 'timing'],
  ook: ['symbol_rate', 'rolloff', 'timing'],
};

/** An example recipe (the command offers it to start from). */
const EXAMPLE = {
  description: 'RF Toolbench test signal: edit and run "Generate Test Signal" again',
  sample_rate: 1e6, duration: 1, center_frequency: 433.92e6, seed: 1, noise_dbfs: -50, datatype: 'cf32_le',
  signals: [
    { type: 'tone', frequency: -300e3, start: 0, duration: 1, snr_db: 40 },
    { type: 'psk', order: 4, symbol_rate: 50e3, frequency: 100e3, start: 0.1, duration: 0.3, snr_db: 20 },
    { type: 'fsk', order: 2, symbol_rate: 10e3, deviation: 10e3, frequency: -100e3, start: 0.5, duration: 0.2, snr_db: 15 },
    { type: 'qam', order: 16, symbol_rate: 25e3, frequency: 250e3, start: 0.6, duration: 0.3, snr_db: 25 },
    { type: 'ook', symbol_rate: 2e3, frequency: 350e3, start: 0.2, duration: 0.5, snr_db: 20 },
    { type: 'chirp', frequency: -450e3, to: -350e3, start: 0.75, duration: 0.2, snr_db: 20 },
    { type: 'noise', frequency: 0, bandwidth: 40e3, start: 0.45, duration: 0.1, snr_db: 10 },
  ],
};

// ---------------------------------------------------------------- recipe

const RECORDER = 'RF Toolbench: Generate Test Signal';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** The recipe checked, with defaults filled in; throws naming the first problem. */
function normalise(recipe) {
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) throw new Error('a recipe is a JSON object');
  for (const k of Object.keys(recipe)) if (!RECIPE_KEYS.includes(k) && !k.startsWith('_')) throw new Error(`unknown recipe field "${k}" (known: ${RECIPE_KEYS.join(', ')})`);
  const r = {
    sample_rate: recipe.sample_rate ?? 1e6, duration: recipe.duration ?? 1, center_frequency: recipe.center_frequency ?? 0,
    seed: recipe.seed ?? 1, noise_dbfs: recipe.noise_dbfs === undefined ? -50 : recipe.noise_dbfs, datatype: recipe.datatype ?? 'cf32_le',
    description: recipe.description ?? '', output: recipe.output ?? null, signals: recipe.signals ?? [],
  };
  if (!(isNum(r.sample_rate) && r.sample_rate > 0)) throw new Error('sample_rate must be a positive number (Hz)');
  if (!(isNum(r.duration) && r.duration > 0)) throw new Error('duration must be a positive number (s)');
  if (Math.round(r.duration * r.sample_rate) < 16) throw new Error(`duration: ${Math.round(r.duration * r.sample_rate)} samples at this sample rate; at least 16`);
  if (Math.round(r.duration * r.sample_rate) > MAX_SAMPLES) throw new Error(`${Math.round(r.duration * r.sample_rate)} samples: at most ${MAX_SAMPLES}`);
  if (!isNum(r.center_frequency)) throw new Error('center_frequency must be a number (Hz)');
  if (!(Number.isInteger(r.seed) && r.seed >= 0 && r.seed < 2 ** 32)) throw new Error('seed must be a whole number from 0 to 2^32 - 1');
  if (r.noise_dbfs !== null && !(isNum(r.noise_dbfs) && r.noise_dbfs <= 20)) throw new Error('noise_dbfs must be a number (dBFS), at most +20, or null for no noise');
  if (!DATATYPES.includes(r.datatype)) throw new Error(`datatype must be one of ${DATATYPES.join(', ')}`);
  if (typeof r.description !== 'string') throw new Error('description must be text');
  if (!Array.isArray(r.signals)) throw new Error('signals must be a list');
  r.signals = r.signals.map((s, k) => signal(s, k, r));
  return r;
}

function signal(s, k, r) {
  const where = `signal ${k + 1}`;
  if (!s || typeof s !== 'object') throw new Error(`${where} must be an object`);
  if (!TYPES.includes(s.type)) throw new Error(`${where}: type must be one of ${TYPES.join(', ')}`);
  const known = [...SIGNAL_KEYS.common, ...SIGNAL_KEYS[s.type]];
  for (const key of Object.keys(s)) if (!known.includes(key) && !key.startsWith('_')) throw new Error(`${where} (${s.type}): unknown field "${key}" (known: ${known.join(', ')})`);
  const o = { ...s, frequency: s.frequency ?? 0, start: s.start ?? 0, phase: s.phase ?? null };
  o.duration = s.duration ?? r.duration - o.start;
  const nyq = r.sample_rate / 2;
  if (!isNum(o.frequency) || Math.abs(o.frequency) >= nyq) throw new Error(`${where}: frequency (offset from the centre, Hz) must be within ±${nyq}`);
  if (!isNum(o.start) || o.start < 0 || !isNum(o.duration) || o.duration <= 0 || o.start + o.duration > r.duration + 1e-12) {
    throw new Error(`${where}: start and duration must fall within the recording (0 to ${r.duration} s)`);
  }
  if (Math.round((o.start + o.duration) * r.sample_rate) - Math.round(o.start * r.sample_rate) < 1) throw new Error(`${where}: shorter than one sample (${o.duration} s at ${r.sample_rate} samples per second)`);
  if (s.label !== undefined && typeof s.label !== 'string') throw new Error(`${where}: label must be text`);
  if ((s.snr_db === undefined) === (s.power_dbfs === undefined)) throw new Error(`${where}: give snr_db or power_dbfs (one of them)`);
  if (s.snr_db !== undefined && (!isNum(s.snr_db) || r.noise_dbfs === null)) throw new Error(`${where}: snr_db needs a number and noise (noise_dbfs)`);
  if (s.power_dbfs !== undefined && !(isNum(s.power_dbfs) && s.power_dbfs <= 20)) throw new Error(`${where}: power_dbfs must be a number, at most 20 (0 is full scale; above it clips a ci16_le file)`);
  if (o.phase !== null && !isNum(o.phase)) throw new Error(`${where}: phase must be a number (rad)`);
  const needRate = ['psk', 'qam', 'fsk', 'ook'].includes(s.type);
  if (needRate) {
    if (!(isNum(s.symbol_rate) && s.symbol_rate > 0 && s.symbol_rate <= r.sample_rate / 2)) throw new Error(`${where}: symbol_rate must be positive and at most sample_rate / 2`);
    if (o.duration * s.symbol_rate < 2) throw new Error(`${where}: shorter than two symbols`);
    o.timing = s.timing ?? 0;
    if (!isNum(o.timing) || o.timing < 0 || o.timing >= 1) throw new Error(`${where}: timing (the first symbol's offset, in symbols) must be from 0 to < 1`);
  }
  if (s.type === 'psk') { o.order = s.order ?? 4; if (![2, 4, 8].includes(o.order)) throw new Error(`${where}: PSK order must be 2, 4 or 8`); }
  if (s.type === 'qam') { o.order = s.order ?? 16; if (![4, 16, 64, 256].includes(o.order)) throw new Error(`${where}: QAM order must be 4, 16, 64 or 256`); }
  if (s.type === 'fsk') {
    o.order = s.order ?? 2;
    if (![2, 4, 8].includes(o.order)) throw new Error(`${where}: FSK order must be 2, 4 or 8`);
    o.deviation = s.deviation ?? s.symbol_rate / 2;
    if (!(isNum(o.deviation) && o.deviation > 0)) throw new Error(`${where}: deviation must be positive (Hz)`);
  }
  if (s.type === 'psk' || s.type === 'qam' || s.type === 'ook') {
    o.rolloff = s.rolloff ?? 0.35;
    if (!(isNum(o.rolloff) && o.rolloff > 0 && o.rolloff <= 1)) throw new Error(`${where}: rolloff must be in (0, 1]`);
  }
  if (s.type === 'chirp') { o.to = s.to ?? o.frequency; if (!isNum(o.to) || Math.abs(o.to) >= nyq) throw new Error(`${where}: to (Hz) must be within ±${nyq}`); }
  if (s.type === 'noise') { o.bandwidth = s.bandwidth ?? r.sample_rate / 10; if (!(isNum(o.bandwidth) && o.bandwidth > 0 && o.bandwidth < r.sample_rate)) throw new Error(`${where}: bandwidth must be positive and under the sample rate (the band must fit inside ±sample_rate / 2)`); }
  o.noiseBandwidth = noiseBandwidth(o, r);
  // however it is set, a level the file can hold: at most +20 dBFS (snr_db and noise_dbfs could otherwise go anywhere)
  const dbfs = 10 * Math.log10(powerOf(o, r));
  if (!(dbfs <= 20)) throw new Error(`${where}: its level comes to ${dbfs.toFixed(1)} dBFS; at most +20 (lower snr_db or noise_dbfs)`);
  const [lo, hi] = occupied(o, r);
  if (lo <= -nyq || hi >= nyq) throw new Error(`${where}: occupies ${lo} to ${hi} Hz, outside ±${nyq} (move it or lower its rate)`);
  return o;
}

/** The bandwidth a signal's SNR is measured in. */
function noiseBandwidth(s, r) {
  if (s.symbol_rate) return s.symbol_rate;
  if (s.type === 'chirp') return Math.max(Math.abs(s.to - s.frequency), 1 / s.duration);
  if (s.type === 'noise') return s.bandwidth;
  return r.sample_rate; // a tone: its power over all the noise
}

/** The band a signal occupies [lo, hi] (offsets, Hz). */
function occupied(s, r) {
  const f = s.frequency;
  switch (s.type) {
    case 'psk': case 'qam': case 'ook': { const h = (s.symbol_rate * (1 + s.rolloff)) / 2; return [f - h, f + h]; }
    case 'fsk': { const h = s.deviation + s.symbol_rate; return [f - h, f + h]; } // Carson
    case 'chirp': return [Math.min(f, s.to), Math.max(f, s.to)];
    case 'noise': return [f - s.bandwidth / 2, f + s.bandwidth / 2];
    default: { const h = Math.max(r.sample_rate / 2 ** 20, 2 / s.duration); return [f - h, f + h]; }
  }
}

/** A signal's power (linear, full scale = 1). */
function powerOf(s, r) {
  if (s.power_dbfs !== undefined) return 10 ** (s.power_dbfs / 10);
  const n0 = 10 ** (r.noise_dbfs / 10) / r.sample_rate;
  return 10 ** (s.snr_db / 10) * n0 * s.noiseBandwidth;
}

// ---------------------------------------------------------------- random numbers

/** A seeded generator (mulberry32): uniform() in [0, 1), gauss() N(0, 1). */
function rng(seed) {
  let a = seed >>> 0, spare = null;
  const uniform = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = () => {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0;
    while (u <= 1e-300) u = uniform();
    const m = Math.sqrt(-2 * Math.log(u)), th = TAU * uniform();
    spare = m * Math.sin(th);
    return m * Math.cos(th);
  };
  return { uniform, gauss, int: (n) => Math.floor(uniform() * n) };
}
/** A seed for part `k` of a recipe seeded `seed` (adding a signal leaves the others as they were). */
const subSeed = (seed, k) => (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) + Math.imul(k + 1, 0xc2b2ae35)) >>> 0;

// ---------------------------------------------------------------- waveforms

/** Root-raised-cosine pulse at t (in symbols), rolloff b. */
function rrc(t, b) {
  if (Math.abs(t) < 1e-9) return 1 - b + (4 * b) / Math.PI;
  if (Math.abs(Math.abs(t) - 1 / (4 * b)) < 1e-9) {
    return (b / Math.SQRT2) * ((1 + 2 / Math.PI) * Math.sin(Math.PI / (4 * b)) + (1 - 2 / Math.PI) * Math.cos(Math.PI / (4 * b)));
  }
  return (Math.sin(Math.PI * t * (1 - b)) + 4 * b * t * Math.cos(Math.PI * t * (1 + b))) / (Math.PI * t * (1 - (4 * b * t) ** 2));
}

function constellation(type, order) {
  if (type === 'psk') return Array.from({ length: order }, (_, m) => [Math.cos((TAU * m) / order + (order === 4 ? Math.PI / 4 : 0)), Math.sin((TAU * m) / order + (order === 4 ? Math.PI / 4 : 0))]);
  const side = Math.sqrt(order), pts = [];
  for (let a = 0; a < side; a++) for (let b = 0; b < side; b++) pts.push([2 * a - side + 1, 2 * b - side + 1]);
  return pts;
}

/** One signal as complex baseband at its offset frequency, unscaled: {re, im} over its own samples [s0, s0 + n). */
function waveform(s, r, rand) {
  const fsr = r.sample_rate, s0 = Math.round(s.start * fsr), n = Math.round((s.start + s.duration) * fsr) - s0;
  const re = new Float64Array(n), im = new Float64Array(n);
  const phase0 = s.phase ?? TAU * rand.uniform();
  if (s.type === 'tone' || s.type === 'chirp') {
    const f1 = s.type === 'chirp' ? s.to : s.frequency, k = (f1 - s.frequency) / s.duration; // Hz / s
    for (let i = 0; i < n; i++) {
      const t = i / fsr, ph = phase0 + TAU * (s.frequency * t + (k * t * t) / 2);
      re[i] = Math.cos(ph); im[i] = Math.sin(ph);
    }
  } else if (s.type === 'noise') {
    // white noise shaped by an FFT-domain brick wall (with short raised-cosine skirts) to the band
    const N = 2 ** Math.ceil(Math.log2(Math.max(2, n)));
    const xr = new Float64Array(N), xi = new Float64Array(N);
    for (let i = 0; i < N; i++) { xr[i] = rand.gauss(); xi[i] = rand.gauss(); }
    const { fft } = require('./dsp/fft');
    fft(xr, xi);
    const skirt = Math.max(s.bandwidth * 0.02, (2 * fsr) / N);
    for (let j = 0; j < N; j++) {
      const f = (j < N / 2 ? j : j - N) * (fsr / N), d = Math.abs(f) - s.bandwidth / 2;
      const g = d <= -skirt / 2 ? 1 : d >= skirt / 2 ? 0 : 0.5 * (1 - Math.sin((Math.PI * d) / skirt));
      xr[j] *= g; xi[j] = -xi[j] * g; // conjugate: a forward FFT then inverts it
    }
    fft(xr, xi);
    for (let i = 0; i < n; i++) {
      const ph = TAU * s.frequency * (i / fsr), c = Math.cos(ph), sn = Math.sin(ph), a = xr[i], b = -xi[i];
      re[i] = a * c - b * sn; im[i] = a * sn + b * c;
    }
  } else {
    const T = fsr / s.symbol_rate, first = s.timing * T; // samples per symbol; the first symbol's position
    const count = Math.floor((n - first) / T) + 1;
    const pts = s.type === 'ook' ? [[0, 0], [1, 0]] : s.type === 'psk' || s.type === 'qam' ? constellation(s.type, s.order) : null;
    const sym = Array.from({ length: count }, () => rand.int(s.type === 'ook' ? 2 : s.order));
    if (s.type === 'psk' || s.type === 'qam' || s.type === 'ook') { // root-raised-cosine pulses (OOK: band-limited on / off)
      const span = 8; // symbols each side
      for (let i = 0; i < n; i++) {
        const u = (i - first) / T, k0 = Math.max(0, Math.ceil(u - span)), k1 = Math.min(count - 1, Math.floor(u + span));
        let a = 0, b = 0;
        for (let k = k0; k <= k1; k++) { const p = rrc(u - k, s.rolloff), [x, y] = pts[sym[k]]; a += x * p; b += y * p; }
        re[i] = a; im[i] = b;
      }
    } else if (s.type === 'fsk') {
      let ph = 0;
      for (let i = 0; i < n; i++) {
        const k = Math.min(count - 1, Math.max(0, Math.floor((i - first) / T)));
        const level = s.order === 1 ? 0 : (2 * sym[k] - (s.order - 1)) / (s.order - 1); // -1 .. 1
        ph += (TAU * (s.frequency + level * s.deviation)) / fsr;
        re[i] = Math.cos(phase0 + ph); im[i] = Math.sin(phase0 + ph);
      }
    }
    if (s.type === 'psk' || s.type === 'qam' || s.type === 'ook') {
      for (let i = 0; i < n; i++) {
        const ph = phase0 + TAU * s.frequency * (i / fsr), c = Math.cos(ph), sn = Math.sin(ph), a = re[i], b = im[i];
        re[i] = a * c - b * sn; im[i] = a * sn + b * c;
      }
    }
  }
  return { s0, n, re, im };
}

// ---------------------------------------------------------------- rendering

/** Renders a recipe. `only`: an index into its signals, or 'noise', to render just that part (tests).
 *  -> {recipe (normalised), iq: Float64Array (interleaved), parts: [{s0, n, power}]}. */
function render(recipe, { only = null } = {}) {
  const r = normalise(recipe);
  const N = Math.round(r.duration * r.sample_rate), iq = new Float64Array(2 * N);
  if (r.noise_dbfs !== null && (only === null || only === 'noise')) {
    const rand = rng(subSeed(r.seed, -1)), sd = Math.sqrt(10 ** (r.noise_dbfs / 10) / 2);
    for (let i = 0; i < 2 * N; i++) iq[i] = sd * rand.gauss();
  }
  const parts = r.signals.map((s, k) => {
    const w = waveform(s, r, rng(subSeed(r.seed, k)));
    let p = 0;
    for (let i = 0; i < w.n; i++) p += w.re[i] * w.re[i] + w.im[i] * w.im[i];
    p /= w.n;
    const power = powerOf(s, r), g = p > 0 ? Math.sqrt(power / p) : 0;
    if (only === null || only === k) {
      for (let i = 0; i < w.n && w.s0 + i < N; i++) { iq[2 * (w.s0 + i)] += g * w.re[i]; iq[2 * (w.s0 + i) + 1] += g * w.im[i]; }
    }
    return { s0: w.s0, n: w.n, power };
  });
  return { recipe: r, iq, parts };
}

const fmtRate = (v) => (v >= 1e6 ? `${+(v / 1e6).toPrecision(6)} M` : v >= 1e3 ? `${+(v / 1e3).toPrecision(6)} k` : `${+v.toPrecision(6)} `);

function label(s) {
  if (s.label) return s.label;
  const bd = s.symbol_rate ? ` ${fmtRate(s.symbol_rate)}Bd` : '';
  switch (s.type) {
    case 'psk': return `${{ 2: 'BPSK', 4: 'QPSK', 8: '8PSK' }[s.order]}${bd}`;
    case 'qam': return `${s.order}QAM${bd}`;
    case 'fsk': return `${s.order}FSK${bd}`;
    case 'ook': return `OOK${bd}`;
    case 'chirp': return 'chirp';
    case 'noise': return 'noise';
    default: return 'tone';
  }
}

/** The SigMF metadata of a rendered recipe. */
function sigmfMeta(rendered) {
  const { recipe: r, parts } = rendered;
  const annotations = r.signals.map((s, k) => {
    const [lo, hi] = occupied(s, r), truth = {
      type: s.type, frequency_hz: r.center_frequency + s.frequency, offset_hz: s.frequency,
      start_s: s.start, duration_s: s.duration, power_dbfs: 10 * Math.log10(parts[k].power),
      ...(r.noise_dbfs !== null ? { snr_db: 10 * Math.log10(parts[k].power / ((10 ** (r.noise_dbfs / 10) / r.sample_rate) * s.noiseBandwidth)), snr_bandwidth_hz: s.noiseBandwidth } : {}),
      ...(s.order ? { order: s.order } : {}), ...(s.symbol_rate ? { symbol_rate: s.symbol_rate, timing: s.timing } : {}),
      ...(s.rolloff ? { rolloff: s.rolloff } : {}), ...(s.deviation ? { deviation_hz: s.deviation } : {}),
      ...(s.type === 'chirp' ? { to_frequency_hz: r.center_frequency + s.to, sweep_rate_hz_per_s: (s.to - s.frequency) / s.duration } : {}),
      ...(s.type === 'noise' ? { bandwidth_hz: s.bandwidth } : {}),
    };
    return {
      'core:sample_start': parts[k].s0, 'core:sample_count': parts[k].n,
      'core:freq_lower_edge': r.center_frequency + lo, 'core:freq_upper_edge': r.center_frequency + hi,
      'core:label': label(s), 'core:comment': `generated: ${JSON.stringify(truth)}`, 'rftoolbench:truth': truth,
    };
  });
  return {
    global: {
      'core:datatype': r.datatype, 'core:sample_rate': r.sample_rate, 'core:version': '1.0.0',
      'core:description': r.description || `RF Toolbench test signal (${r.signals.length} signals, seed ${r.seed})`,
      'core:recorder': RECORDER,
      ...(r.noise_dbfs !== null ? { 'rftoolbench:noise_dbfs': r.noise_dbfs } : {}),
      'rftoolbench:recipe': { ...r, signals: r.signals.map(({ noiseBandwidth, ...s }) => s) },
    },
    captures: [{ 'core:sample_start': 0, 'core:frequency': r.center_frequency }],
    annotations,
  };
}

/** The data bytes of a rendered recipe; also how many samples clipped (ci16). */
function sigmfData(rendered) {
  const { iq, recipe: r } = rendered;
  if (r.datatype === 'cf32_le') {
    const out = Buffer.alloc(iq.length * 4);
    for (let i = 0; i < iq.length; i++) out.writeFloatLE(iq[i], 4 * i);
    return { data: out, clipped: 0 };
  }
  const out = Buffer.alloc(iq.length * 2);
  let clipped = 0;
  for (let i = 0; i < iq.length; i++) {
    let v = Math.round(iq[i] * 32767);
    if (v > 32767 || v < -32768) { clipped++; v = Math.max(-32768, Math.min(32767, v)); }
    out.writeInt16LE(v, 2 * i);
  }
  return { data: out, clipped };
}

/** The output base for a recipe file: its "output" (relative to the recipe), else the recipe's name. */
function outputBase(recipePath, recipe) {
  const dir = path.dirname(recipePath);
  if (recipe.output) return path.resolve(dir, String(recipe.output).replace(/\.sigmf(-meta|-data)?$/i, ''));
  return path.join(dir, path.basename(recipePath).replace(/(\.recipe)?\.json$/i, ''));
}

/** Renders `recipe` and writes `<base>.sigmf-meta` / `.sigmf-data`. -> {meta, data, clipped, recipe}. */
function writeRecording(recipe, base) {
  const rendered = render(recipe);
  const { data, clipped } = sigmfData(rendered);
  const meta = sigmfMeta(rendered);
  const metaPath = `${base}.sigmf-meta`, dataPath = `${base}.sigmf-data`;
  fs.mkdirSync(path.dirname(base), { recursive: true });
  fs.writeFileSync(dataPath, data);
  try { fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`); } catch (e) { fs.rmSync(dataPath, { force: true }); throw e; }
  return { meta: metaPath, data: dataPath, clipped, recipe: rendered.recipe };
}

/** Whether the recording at `base` may be written over: there is none, or this generator made it (core:recorder). */
function isOurs(base) {
  const meta = `${base}.sigmf-meta`;
  if (!fs.existsSync(meta) && !fs.existsSync(`${base}.sigmf-data`)) return true;
  try { return JSON.parse(fs.readFileSync(meta, 'utf8')).global['core:recorder'] === RECORDER; } catch { return false; }
}

module.exports = { RECORDER, isOurs, normalise, render, sigmfMeta, sigmfData, writeRecording, outputBase, rng, rrc, occupied, EXAMPLE, TYPES };

/** Renders on a worker thread (the extension host stays responsive). -> writeRecording's result. */
function writeRecordingAsync(recipe, base) {
  const { Worker } = require('worker_threads');
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'synth_worker.js'), { workerData: { recipe, base } });
    w.once('message', (m) => (m.ok ? resolve(m.result) : reject(new Error(m.message))));
    w.once('error', reject);
    w.once('exit', (code) => { if (code) reject(new Error(`the generator stopped (${code})`)); });
  });
}
module.exports.writeRecordingAsync = writeRecordingAsync;
