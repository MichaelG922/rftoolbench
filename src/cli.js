'use strict';
// The command line: render a spectrogram / spectrum to PNG, or measure a box as JSON, with the viewer's own DSP code
// (spectrogram.planView / computeRows, analysis.measureBox / timeDomain, media/signal.js for the Time / IQ estimates).
//
//   rftoolbench render  <recording> [box] [--kind spectrogram|spectrum] [--width 1024] [--height 512] [--fft auto|N]
//                       [--window hann] [--colormap nightfire] [--range LO:HI (dBFS)] [--out file.png]
//   rftoolbench measure <recording> [box] [--window hann] [--no-time-domain]
//   box: [--time T0:T1 (s)] [--freq LO:HI (absolute Hz) | --offset LO:HI (Hz from the centre)]
//   rftoolbench score   <recording> --candidates FILE [--truth FILE] [--threshold 0.5] [--min-precision P] [--min-recall R]
//   recording: [--sample-rate R] [--center F] [--datatype T] [--member NAME (an .npz array)]
//   Values take SI suffixes (2.4M, 500k).

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const formats = require('./iq/formats');
const { parseDatatype } = require('./iq/datatypes');
const { SampleReader } = require('./iq/reader');
const { planView, computeRows } = require('./dsp/spectrogram');
const { measureBox, timeDomain } = require('./dsp/analysis');
const { WINDOWS } = require('./dsp/fft');
const { parseSi } = require('./util');
const candidates = require('./candidates');
const score = require('./score');

const MEDIA = path.join(__dirname, '..', 'media');
let media = null;
/** media/signal.js and colormaps.js, as the webview loads them. */
function webviewMaths() {
  if (!media) {
    const sandbox = { window: {} };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    for (const f of ['colormaps.js', 'signal.js']) vm.runInContext(fs.readFileSync(path.join(MEDIA, f), 'utf8'), sandbox, { filename: f });
    media = { SignalMath: sandbox.SignalMath || sandbox.window.SignalMath, Colormaps: sandbox.window.Colormaps };
  }
  return media;
}

// ---------------------------------------------------------------- arguments

const num = (v, what) => {
  const m = /^\s*([+-]?)\s*(.+)$/.exec(String(v));
  const x = parseSi(m[2]);
  if (!Number.isFinite(x)) throw new Error(`${what}: not a number: ${v}`);
  return m[1] === '-' ? -x : x;
};
/** A time in seconds: "1.5", "1.5s", "250ms", "40us" / "40µs". ("m" alone would be mega for a frequency: refused.) */
const seconds = (v, what) => {
  // micro: u, the micro sign (U+00B5) or Greek mu (U+03BC)
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(s|ms|[uµμ]s)?\s*$/i.exec(String(v));
  if (!m) throw new Error(`${what}: not a time (seconds, or with s / ms / us): ${v}`);
  const unit = (m[2] || 's').toLowerCase(), x = +m[1] * (unit === 's' ? 1 : unit === 'ms' ? 1e-3 : 1e-6);
  if (!Number.isFinite(x)) throw new Error(`${what}: not a time: ${v}`);
  return x;
};
const pair = (v, what, parse = num) => {
  const m = /^(.+?):(.+)$/.exec(String(v));
  if (!m) throw new Error(`${what} takes LO:HI, got ${v}`);
  return [parse(m[1], what), parse(m[2], what)];
};
/** A whole number of pixels, written plainly. */
const pixels = (v, what) => {
  if (!/^\d+$/.test(String(v))) throw new Error(`${what}: a whole number of pixels, 16 to 8192: ${v}`);
  return +v;
};
/** "auto", or a power of two from 16: "4096", or with k = 1024 ("64k"). */
const fftSize = (v) => {
  if (v === undefined || v === 'auto') return 'auto';
  const m = /^(\d+)(k?)$/i.exec(String(v)), n = m ? +m[1] * (m[2] ? 1024 : 1) : NaN;
  if (!(n >= 64 && n <= 262144 && (n & (n - 1)) === 0)) throw new Error(`--fft: auto, or a power of two from 64 to 262144 (k = 1024: 64k): ${v}`);
  return n;
};

const OPTIONS = {
  '--time': 'time', '--freq': 'freq', '--offset': 'offset', '--kind': 'kind', '--width': 'width', '--height': 'height', '--fft': 'fft',
  '--window': 'window', '--colormap': 'colormap', '--range': 'range', '--out': 'out', '--sample-rate': 'sampleRate', '--center': 'centerFreq',
  '--datatype': 'datatype', '--member': 'member', '--focus': 'focus', '--candidates': 'candidates', '--truth': 'truth', '--threshold': 'threshold',
  '--min-precision': 'minPrecision', '--min-recall': 'minRecall',
};
const FLAGS = { '--no-time-domain': 'noTimeDomain' };
// options only one command takes
const ONLY = {
  render: ['kind', 'width', 'height', 'fft', 'colormap', 'range', 'out'],
  measure: ['noTimeDomain', 'focus'],
  score: ['candidates', 'truth', 'threshold', 'minPrecision', 'minRecall'],
};

function parseArgs(argv) {
  const o = { _: [] }, given = new Set();
  const once = (name, key) => { if (given.has(key)) throw new Error(`${name} given twice`); given.add(key); };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i], value;
    if (a === '--help' || a === '-h') { o.help = true; continue; }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    if (eq > 0) { value = a.slice(eq + 1); a = a.slice(0, eq); }
    if (FLAGS[a]) {
      if (value !== undefined) throw new Error(`${a} takes no value`);
      once(a, FLAGS[a]); o[FLAGS[a]] = true;
    } else if (OPTIONS[a]) {
      once(a, OPTIONS[a]);
      if (value === undefined) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error(`${a} needs a value`);
        value = argv[++i];
      }
      if (value === '') throw new Error(`${a} needs a value`);
      o[OPTIONS[a]] = value;
    } else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else o._.push(a);
  }
  return o;
}

/** The recording, with --sample-rate / --center / --datatype filling (or overriding) its metadata. */
function openRecording(o) {
  const file = path.resolve(o._[1]);
  const d = formats.describe(file, { member: o.member });
  // as tools/devserver.js: the command line fills in (or overrides) the metadata
  if (o.datatype) { d.datatype = parseDatatype(o.datatype); d.sources.datatype = 'command line'; d.sampleCount = Math.floor(d.dataBytes / d.datatype.sampleBytes); }
  if (o.sampleRate !== undefined) {
    d.sampleRate = num(o.sampleRate, '--sample-rate');
    if (!(d.sampleRate > 0)) throw new Error(`--sample-rate must be above 0: ${o.sampleRate}`);
    d.sources.sampleRate = 'command line';
  }
  if (o.centerFreq !== undefined) { d.centerFreq = num(o.centerFreq, '--center'); d.sources.centerFreq = 'command line'; }
  // describe() shows an unknown centre as 0 Hz (baseband) with no source for it: here it is unknown
  d.centreKnown = !!d.sources.centerFreq && typeof d.centerFreq === 'number' && Number.isFinite(d.centerFreq);
  if (d.sources.centerFreq && !d.centreKnown) d.centerFreq = 0; // a centre that is not a number (a string in the meta): unknown
  d.missing = [!d.datatype && 'datatype', !(d.sampleRate > 0) && 'sampleRate'].filter(Boolean);
  if (d.missing.length) throw new Error(`${path.basename(file)}: unknown ${d.missing.join(' and ')} (give --${d.missing.map((m) => (m === 'sampleRate' ? 'sample-rate' : m)).join(' / --')})`);
  if (!d.sampleCount) throw new Error(`${path.basename(file)} holds no samples`);
  return d;
}

/** The box (offsets from the centre) from --time / --freq / --offset; the whole recording by default. */
function boxOf(o, d) {
  const dur = d.sampleCount / d.sampleRate, fc = d.centerFreq || 0, half = d.sampleRate / 2;
  if (o.offset && o.freq) throw new Error('give --freq or --offset, not both');
  if (o.freq && !d.centreKnown) throw new Error('--freq is absolute, and the centre frequency is unknown: give --center, or the box as --offset');
  let [t0, t1] = o.time ? pair(o.time, '--time', seconds) : [0, dur];
  let [f0, f1] = o.offset ? pair(o.offset, '--offset') : o.freq ? pair(o.freq, '--freq').map((f) => f - fc) : [-half, half];
  if (!(t1 > t0)) throw new Error('--time: the end must come after the start');
  if (!(f1 > f0)) throw new Error('--freq / --offset: the high edge must be above the low one');
  t0 = Math.max(0, t0); t1 = Math.min(dur, t1); f0 = Math.max(-half, f0); f1 = Math.min(half, f1);
  if (!(t1 > t0) || !(f1 > f0)) throw new Error('the box lies outside the recording');
  let focus = null;
  if (o.focus !== undefined) {
    focus = seconds(o.focus, '--focus');
    if (focus < t0 || focus > t1) throw new Error(`--focus ${focus} s lies outside the box (${t0} to ${t1} s)`);
  }
  return { t0, t1, f0, f1, focus };
}

// ---------------------------------------------------------------- measure

/** The selection panel's measurements and the Time / IQ window's estimates for a box, as the viewer computes them. */
function measure(d, box, { window = 'hann', timeDomain: withTd = true } = {}) {
  const view = formats.workerView(d), reader = new SampleReader(view);
  // absolute frequencies only with a known centre (offsets from it always)
  const known = d.centreKnown !== false, abs = (off) => (known && off !== null ? d.centerFreq + off : null);
  try {
    const { focus, ...area } = box;
    const m = measureBox(reader, view, { ...area, window });
    const out = {
      recording: path.basename(d.dataPath), ...(d.member ? { member: d.member } : {}), sample_rate_hz: d.sampleRate, center_frequency_hz: known ? d.centerFreq : null,
      box: { start_s: box.t0, end_s: box.t1, low_hz: abs(box.f0), high_hz: abs(box.f1), offset_low_hz: box.f0, offset_high_hz: box.f1 },
      measure: {
        channel_power_dbfs: m.channelPowerDb, peak_dbfs: m.peakDb, peak_frequency_hz: abs(m.peakFreq), peak_offset_hz: m.peakFreq,
        noise_floor_dbfs_per_bin: m.noiseFloorDb, noise_density_dbfs_per_hz: m.noiseDensityDbHz, cn_db: m.cnDb, peak_snr_db: m.peakSnrDb,
        occupied_bandwidth_hz: m.obwHz, occupied_low_hz: abs(m.obwLo), occupied_high_hz: abs(m.obwHi),
        fft_size: m.fftSize, frames: m.frames, bin_hz: m.binHz,
      },
    };
    if (withTd) {
      const { SignalMath: S } = webviewMaths();
      // the I/Q window: around --focus (as the viewer's playhead, when inside the box), else the box's strongest stretch
      const samples = Math.round((area.t1 - area.t0) * d.sampleRate);
      if (samples < 64) throw new Error(`the box is ${samples} sample${samples === 1 ? '' : 's'} long: Time / IQ needs at least 64 (a longer --time, or --no-time-domain)`);
      const r = timeDomain(reader, view, { ...area, focus: focus ?? null, window });
      const iq = { ...r.iq };
      const sym = S.estimateSymbolRate(iq), cc = S.ccdf(iq);
      const lines = {};
      for (const k of ['x2', 'x4', 'x8']) { const s = S.lineSpectrum(iq, k); lines[k] = s.peak ? { frequency_hz: s.peak.freq, prominence_db: s.peak.prominence } : null; }
      out.time_domain = {
        iq_rate_hz: iq.rate, iq_samples: iq.n, iq_start_s: iq.t0, whole_box: iq.fullBox,
        symbol_rate: sym ? { rate_hz: sym.rate, from: sym.kind, prominence_db: sym.prominence, ...(sym.dcRemoved ? { dc_removed: true } : {}), ...(sym.tone ? { or_fm_tone_hz: sym.tone } : {}), ...(sym.pilot ? { or_fm_stereo_pilot: true } : {}), ...(sym.twoTones ? { or_two_tones_offset_hz: sym.twoTones } : {}) } : null,
        ccdf: { papr_db: cc.papr, db_at: { '10%': cc.at.p10, '1%': cc.at.p1, '0.1%': cc.at.p01, '0.01%': cc.at.p001 } },
        carrier_lines: lines,
      };
    }
    return out;
  } finally { reader.close(); }
}

// ---------------------------------------------------------------- render

/** A PNG of an RGBA image (Uint8Array width x height x 4). Deterministic: no time stamps, fixed compression. */
function png(width, height, pixels, { palette = null } = {}) {
  const crcTable = png.table || (png.table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; }));
  // (zlib's own where Node has it, 22+: the byte loop took most of a second on a large image)
  const crc = zlib.crc32 ? (buf) => zlib.crc32(buf) >>> 0 : (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  // 8-bit RGBA, or with a palette (a spectrogram: the colormap's 256 colours) 8-bit indices: a quarter of the data, which
  // deflates in a fraction of the time (a 4096 x 2048 render: 0.3 s against 4 s) into a smaller file
  const bpp = palette ? 1 : 4, stride = width * bpp;
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = palette ? 3 : 6;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) { raw[y * (stride + 1)] = 0; Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1); }
  const plte = palette ? [chunk('PLTE', Buffer.from(palette.flatMap((c) => [c & 255, (c >> 8) & 255, (c >> 16) & 255])))] : [];
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...plte, chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const BG = [2, 2, 8];

/** Auto level range: from 5 dB under the 10th percentile to 3 dB over the maximum. */
function autoRange(values) {
  const v = Float64Array.from(values).filter(Number.isFinite);
  if (!v.length) return [-120, 0];
  let max = -Infinity;
  for (let k = 0; k < v.length; k++) if (v[k] > max) max = v[k];
  return [Math.floor(select(v, Math.floor(0.1 * (v.length - 1))) - 5), Math.ceil(max + 3)];
}

/** The k-th smallest of v (reordered in place): quickselect, linear on average (a sort of a large render's 8 M levels took
 *  seconds). */
function select(v, k) {
  let lo = 0, hi = v.length - 1;
  while (hi > lo) {
    const pivot = v[(lo + hi) >> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (v[i] < pivot) i++;
      while (v[j] > pivot) j--;
      if (i <= j) { const t = v[i]; v[i] = v[j]; v[j] = t; i++; j--; }
    }
    if (k <= j) hi = j; else if (k >= i) lo = i; else return v[k];
  }
  return v[k];
}

/** Spectrogram (time downward, as the viewer) or average spectrum of a box. -> {png, width, height, range, plan}. */
/** The plan's rows: in this thread for a small box, else spread over a worker pool as the viewer does (a 5 s, 2 Msps capture
 *  at 4096 x 2048 took 11 s in one thread). -> {mean} as computeRows gives it. */
async function rowsOf(reader, view, p, rows) {
  const samples = (p.t1 - p.t0) * view.sampleRate;
  const threads = +process.env.RFTB_RENDER_THREADS || Math.min(RENDER_THREADS, Math.max(1, os.cpus().length - 1)); // (1: one thread)
  if (threads < 2 || rows < 16 || !(samples > POOL_SAMPLES)) return computeRows(reader, view, p, Array.from({ length: rows }, (_, r) => r));
  const { Pool } = require('./dsp/pool');
  const pool = new Pool(threads);
  try {
    const mean = new Float32Array(rows * p.outCols);
    const ok = await pool.runView(view, p, pool.allocChannel(), (list, part) => {
      list.forEach((r, k) => mean.set(part.subarray(k * p.outCols, (k + 1) * p.outCols), r * p.outCols));
    });
    if (!ok) throw new Error('the render was cancelled');
    return { mean };
  } finally { pool.dispose(); }
}
const RENDER_THREADS = 8, POOL_SAMPLES = 2e6; // workers for a large render; below this many samples one thread is quicker

async function render(d, box, { kind = 'spectrogram', width = 1024, height = 512, fft = 'auto', window = 'hann', colormap = 'nightfire', range = null } = {}) {
  if (!['spectrogram', 'spectrum'].includes(kind)) throw new Error('--kind is spectrogram or spectrum');
  if (!(Number.isInteger(width) && width >= 16 && width <= 8192 && Number.isInteger(height) && height >= 16 && height <= 8192)) throw new Error('--width / --height: 16 to 8192 pixels');
  if (!WINDOWS.includes(window)) throw new Error(`--window: one of ${WINDOWS.join(', ')}`);
  const { Colormaps } = webviewMaths();
  if (!Colormaps.names.includes(colormap)) throw new Error(`--colormap: one of ${Colormaps.names.join(', ')}`);
  if (range && !(range[1] > range[0])) throw new Error('--range: LO:HI with HI above LO (dBFS)');
  const view = formats.workerView(d), reader = new SampleReader(view);
  try {
    const rows = kind === 'spectrogram' ? Math.min(height, 4096) : 1;
    const p = planView(view, { ...box, rows, cols: width, fftSize: fft, window, detail: 'full' });
    const { mean } = await rowsOf(reader, view, p, rows);
    const [lo, hi] = range || autoRange(mean);
    const img = new Uint8Array(width * height * (kind === 'spectrogram' ? 1 : 4)); // colormap indices, or RGBA
    // output column c covers [freqLo + c colHz, + colHz); pixel x covers the box's [f0, f1) evenly
    const colOf = (x) => Math.min(p.outCols - 1, Math.max(0, Math.floor((box.f0 + ((x + 0.5) / width) * (box.f1 - box.f0) - p.freqLo) / p.colHz)));
    const cols = Array.from({ length: width }, (_, x) => colOf(x));
    if (kind === 'spectrogram') {
      for (let y = 0; y < height; y++) {
        const r = Math.min(rows - 1, Math.floor((y * rows) / height));
        for (let x = 0; x < width; x++) {
          const v = mean[r * p.outCols + cols[x]];
          img[y * width + x] = Math.max(0, Math.min(255, Math.round(((v - lo) / (hi - lo)) * 255))) || 0;
        }
      }
    } else {
      for (let o = 0; o < img.length; o += 4) { img[o] = BG[0]; img[o + 1] = BG[1]; img[o + 2] = BG[2]; img[o + 3] = 255; }
      const set = (x, y, [r, g, b]) => { if (x < 0 || y < 0 || x >= width || y >= height) return; const o = 4 * (y * width + x); img[o] = r; img[o + 1] = g; img[o + 2] = b; };
      // grid: every 10 dB
      for (let db = Math.ceil(lo / 10) * 10; db <= hi; db += 10) { const y = Math.round(((hi - db) / (hi - lo)) * (height - 1)); for (let x = 0; x < width; x++) set(x, y, [30, 30, 40]); }
      let prev = null;
      for (let x = 0; x < width; x++) {
        const v = mean[cols[x]], y = Math.round(((hi - Math.max(lo, Math.min(hi, v))) / (hi - lo)) * (height - 1));
        const a = prev === null ? y : prev;
        for (let yy = Math.min(a, y); yy <= Math.max(a, y); yy++) set(x, yy, [47, 140, 255]);
        prev = y;
      }
    }
    // only the colormap's colours in use, renumbered in order (a small image need not carry all 256; lut() builds its table
    // on each call, so once)
    let palette = null;
    if (kind === 'spectrogram') {
      const lut = Colormaps.lut(colormap), seen = new Uint8Array(256), index = new Uint8Array(256);
      for (let k = 0; k < img.length; k++) seen[img[k]] = 1;
      palette = [];
      for (let i = 0; i < 256; i++) if (seen[i]) { index[i] = palette.length; palette.push(lut[i]); }
      for (let k = 0; k < img.length; k++) img[k] = index[img[k]];
    }
    return { png: png(width, height, img, { palette }), width, height, range: [lo, hi], plan: p };
  } finally { reader.close(); }
}

// ---------------------------------------------------------------- main

// ---------------------------------------------------------------- score

/** Scores a candidates file against the recording's ground truth (score.js). -> {result (JSON-ready), pass}. */
function scoreRecording(d, o) {
  if (!o.candidates) throw new Error('score needs --candidates FILE (the detector output)');
  // plain decimals only ("0x1", "1e", "" are refused rather than read as something else)
  const fraction = (v, what) => {
    if (!/^(\d+\.?\d*|\.\d+)$/.test(String(v)) || !(+v >= 0 && +v <= 1)) throw new Error(`${what}: a number from 0 to 1, got ${v}`);
    return +v;
  };
  const threshold = o.threshold === undefined ? 0.5 : fraction(o.threshold, '--threshold');
  if (!(threshold > 0)) throw new Error('--threshold: an overlap (IoU) above 0 and at most 1, got 0');
  const truth = o.truth ? { source: 'file', path: path.resolve(o.truth), boxes: candidates.load(path.resolve(o.truth), { max: Infinity }).candidates } : score.loadTruth(d);
  if (!truth.boxes.length) throw new Error(`no ground truth: give --truth FILE, put ${path.basename(score.truthPath(d))} beside the recording, or annotate its SigMF`);
  const det = candidates.load(path.resolve(o.candidates), { max: Infinity }); // every candidate (the viewer draws at most 20000)
  const result = score.score(truth.boxes, det.candidates, { threshold });
  const limits = {
    precision: o.minPrecision === undefined ? null : fraction(o.minPrecision, '--min-precision'),
    recall: o.minRecall === undefined ? null : fraction(o.minRecall, '--min-recall'),
  };
  // an undefined precision (no candidates) or recall (no truth) meets only a minimum of 0
  const below = (x, v) => (x === null ? v > 0 : x < v - 1e-12);
  const fails = Object.entries(limits).filter(([k, v]) => v !== null && below(result[k], v)).map(([k, v]) => `${k} ${result[k] === null ? 'undefined' : result[k].toFixed(4)} < ${v}`);
  return {
    result: {
      recording: path.basename(d.dataPath), candidates_file: path.resolve(o.candidates), truth_file: truth.path, truth_source: truth.source,
      candidates_skipped: det.skipped, ...result, ...(fails.length ? { failed: fails } : {}),
    },
    pass: !fails.length,
  };
}

const USAGE = `usage:
  rftoolbench render  <recording> [--time T0:T1] [--freq LO:HI | --offset LO:HI] [--kind spectrogram|spectrum]
                      [--width 1024] [--height 512] [--fft auto|N] [--window hann] [--colormap nightfire] [--range LO:HI] [--out file.png]
  rftoolbench measure <recording> [--time T0:T1] [--freq LO:HI | --offset LO:HI] [--window hann] [--focus T] [--no-time-domain]
  rftoolbench score   <recording> --candidates FILE [--truth FILE] [--threshold 0.5 (IoU)] [--min-precision P] [--min-recall R]
                      (exit 3 when below a minimum)
  recording metadata: [--sample-rate R] [--center F] [--datatype T] [--member NAME]
  times in s (or 250ms, 40us); frequencies in Hz (or 2.4M, 250k); --opt=value works too`;

/** -> exit code. `io`: {stdout, stderr} writers (tests). */
function main(argv, io = { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) }) {
  if (argv.includes('--help') || argv.includes('-h')) { io.stdout(`${USAGE}\n`); return 0; }
  let o;
  try { o = parseArgs(argv); } catch (e) { io.stderr(`${e.message}\n${USAGE}\n`); return 2; }
  if (o.help) { io.stdout(`${USAGE}\n`); return 0; }
  const cmd = o._[0];
  if (!['render', 'measure', 'score'].includes(cmd) || o._.length !== 2) { io.stderr(`${USAGE}\n`); return 2; }
  const wrong = Object.keys(ONLY).filter((c) => c !== cmd).flatMap((c) => ONLY[c].filter((k) => o[k] !== undefined && !ONLY[cmd].includes(k)).map((k) => [c, k]))[0];
  if (wrong) {
    const [owner, key] = wrong;
    const flag = Object.keys(OPTIONS).find((f) => OPTIONS[f] === key) || Object.keys(FLAGS).find((f) => FLAGS[f] === key);
    io.stderr(`${flag} is for ${owner}, not ${cmd}\n${USAGE}\n`);
    return 2;
  }
  try {
    const d = openRecording(o);
    for (const n of d.notes || []) {
      // an .npz with several arrays: the viewer's advice does not apply here
      if (/ arrays in .*: showing /.test(n)) { if (!o.member) io.stderr(`note: ${n.replace(/ \(close the tab.*\)$/, '')} (give --member NAME for another)\n`); continue; }
      io.stderr(`note: ${n}\n`);
    }
    if (o.member && d.format !== 'NumPy .npz') throw new Error('--member is for .npz files');
    if (o.focus !== undefined && o.noTimeDomain) throw new Error('--focus places the Time / IQ window, which --no-time-domain leaves out');
    if (cmd === 'score') {
      const r = scoreRecording(d, o);
      io.stdout(`${JSON.stringify(r.result, null, 2)}\n`);
      if (!r.pass) io.stderr(`below the minimum: ${r.result.failed.join(', ')}\n`);
      return r.pass ? 0 : 3;
    }
    const box = boxOf(o, d); // after the notes, which may explain why the box does not fit
    if (cmd === 'measure') {
      io.stdout(`${JSON.stringify(measure(d, box, { window: o.window || 'hann', timeDomain: !o.noTimeDomain }), null, 2)}\n`);
      return 0;
    }
    // render answers with a promise (its rows may be computed on worker threads); measure and score at once
    return render(d, box, {
      kind: o.kind || 'spectrogram', width: o.width ? pixels(o.width, '--width') : 1024, height: o.height ? pixels(o.height, '--height') : 512,
      fft: fftSize(o.fft), window: o.window || 'hann', colormap: o.colormap || 'nightfire',
      range: o.range ? pair(o.range, '--range') : null,
    }).then((r) => {
    // beside the recording, named for it (and for the .npz array drawn)
    const stem = `${d.dataPath.replace(/\.(sigmf-data|sigmf-meta)$/i, '')}${d.member ? `.${d.member.replace(/[^\w.-]+/g, '_')}` : ''}`;
    const out = o.out || `${stem}.${r.width}x${r.height}.${o.kind || 'spectrogram'}.png`;
    fs.writeFileSync(out, r.png);
    io.stdout(`${JSON.stringify({ png: out, width: r.width, height: r.height, range_dbfs: r.range, fft_size: r.plan.fftSize, bin_hz: r.plan.binHz, box: { start_s: box.t0, end_s: box.t1, low_hz: d.centreKnown ? d.centerFreq + box.f0 : null, high_hz: d.centreKnown ? d.centerFreq + box.f1 : null, offset_low_hz: box.f0, offset_high_hz: box.f1 } })}\n`);
    return 0;
    }).catch((e) => { io.stderr(`${e.message}\n`); return 1; });
  } catch (e) { io.stderr(`${e.message}\n`); return 1; }
}

module.exports = { scoreRecording, main, measure, render, png, parseArgs, boxOf, openRecording, autoRange };
