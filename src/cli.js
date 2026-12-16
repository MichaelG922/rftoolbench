'use strict';
// The command line: render a spectrogram / spectrum to PNG, or measure a box as JSON, with the viewer's own DSP code
// (spectrogram.planView / computeRows, analysis.measureBox / timeDomain, media/signal.js for the Time / IQ estimates).
//
//   rftoolbench render  <recording> [box] [--kind spectrogram|spectrum] [--width 1024] [--height 512] [--fft auto|N]
//                       [--window hann] [--colormap nightfire] [--range LO:HI (dBFS)] [--out file.png]
//   rftoolbench measure <recording> [box] [--window hann] [--no-time-domain]
//   box: [--time T0:T1 (s)] [--freq LO:HI (absolute Hz) | --offset LO:HI (Hz from the centre)]
//   recording: [--sample-rate R] [--center F] [--datatype T] [--member NAME (an .npz array)]
//   Values take SI suffixes (2.4M, 500k).

const fs = require('fs');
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
const pair = (v, what) => {
  const m = /^(.+?):(.+)$/.exec(String(v));
  if (!m) throw new Error(`${what} takes LO:HI, got ${v}`);
  return [num(m[1], what), num(m[2], what)];
};

const OPTIONS = {
  '--time': 'time', '--freq': 'freq', '--offset': 'offset', '--kind': 'kind', '--width': 'width', '--height': 'height', '--fft': 'fft',
  '--window': 'window', '--colormap': 'colormap', '--range': 'range', '--out': 'out', '--sample-rate': 'sampleRate', '--center': 'centerFreq',
  '--datatype': 'datatype', '--member': 'member',
};
const FLAGS = { '--no-time-domain': 'noTimeDomain' };

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (FLAGS[a]) o[FLAGS[a]] = true;
    else if (OPTIONS[a]) { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); o[OPTIONS[a]] = argv[++i]; }
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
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
  if (o.sampleRate !== undefined) { d.sampleRate = num(o.sampleRate, '--sample-rate'); d.sources.sampleRate = 'command line'; }
  if (o.centerFreq !== undefined) { d.centerFreq = num(o.centerFreq, '--center'); d.sources.centerFreq = 'command line'; }
  d.missing = [!d.datatype && 'datatype', !(d.sampleRate > 0) && 'sampleRate'].filter(Boolean);
  if (d.missing.length) throw new Error(`${path.basename(file)}: unknown ${d.missing.join(' and ')} (give --${d.missing.map((m) => (m === 'sampleRate' ? 'sample-rate' : m)).join(' / --')})`);
  if (!d.sampleCount) throw new Error(`${path.basename(file)} holds no samples`);
  return d;
}

/** The box (offsets from the centre) from --time / --freq / --offset; the whole recording by default. */
function boxOf(o, d) {
  const dur = d.sampleCount / d.sampleRate, fc = d.centerFreq || 0, half = d.sampleRate / 2;
  let [t0, t1] = o.time ? pair(o.time, '--time') : [0, dur];
  let [f0, f1] = o.offset ? pair(o.offset, '--offset') : o.freq ? pair(o.freq, '--freq').map((f) => f - fc) : [-half, half];
  if (o.offset && o.freq) throw new Error('give --freq or --offset, not both');
  if (!(t1 > t0)) throw new Error('--time: the end must come after the start');
  if (!(f1 > f0)) throw new Error('--freq / --offset: the high edge must be above the low one');
  t0 = Math.max(0, t0); t1 = Math.min(dur, t1); f0 = Math.max(-half, f0); f1 = Math.min(half, f1);
  if (!(t1 > t0) || !(f1 > f0)) throw new Error('the box lies outside the recording');
  return { t0, t1, f0, f1 };
}

// ---------------------------------------------------------------- measure

/** The selection panel's measurements and the Time / IQ window's estimates for a box, as the viewer computes them. */
function measure(d, box, { window = 'hann', timeDomain: withTd = true } = {}) {
  const view = formats.workerView(d), reader = new SampleReader(view), fc = d.centerFreq || 0;
  try {
    const m = measureBox(reader, view, { ...box, window });
    const out = {
      recording: path.basename(d.dataPath), sample_rate_hz: d.sampleRate, center_frequency_hz: fc,
      box: { start_s: box.t0, end_s: box.t1, low_hz: fc + box.f0, high_hz: fc + box.f1, offset_low_hz: box.f0, offset_high_hz: box.f1 },
      measure: {
        channel_power_dbfs: m.channelPowerDb, peak_dbfs: m.peakDb, peak_frequency_hz: fc + m.peakFreq,
        noise_floor_dbfs_per_bin: m.noiseFloorDb, noise_density_dbfs_per_hz: m.noiseDensityDbHz, cn_db: m.cnDb, peak_snr_db: m.peakSnrDb,
        occupied_bandwidth_hz: m.obwHz, occupied_low_hz: m.obwLo === null ? null : fc + m.obwLo, occupied_high_hz: m.obwHi === null ? null : fc + m.obwHi,
        fft_size: m.fftSize, frames: m.frames, bin_hz: m.binHz,
      },
    };
    if (withTd) {
      const { SignalMath: S } = webviewMaths();
      const r = timeDomain(reader, view, { ...box, focus: null, window });
      const iq = { ...r.iq };
      const sym = S.estimateSymbolRate(iq), cc = S.ccdf(iq);
      const lines = {};
      for (const k of ['x2', 'x4', 'x8']) { const s = S.lineSpectrum(iq, k); lines[k] = s.peak ? { frequency_hz: s.peak.freq, prominence_db: s.peak.prominence } : null; }
      out.time_domain = {
        iq_rate_hz: iq.rate, iq_samples: iq.n, iq_start_s: iq.t0, whole_box: iq.fullBox,
        symbol_rate: sym ? { rate_hz: sym.rate, from: sym.kind, prominence_db: sym.prominence } : null,
        ccdf: { papr_db: cc.papr, db_at: { '10%': cc.at.p10, '1%': cc.at.p1, '0.1%': cc.at.p01, '0.01%': cc.at.p001 } },
        carrier_lines: lines,
      };
    }
    return out;
  } finally { reader.close(); }
}

// ---------------------------------------------------------------- render

/** A PNG of an RGBA image (Uint8Array width x height x 4). Deterministic: no time stamps, fixed compression. */
function png(width, height, rgba) {
  const crcTable = png.table || (png.table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; }));
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) { raw[y * (width * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const BG = [2, 2, 8];

/** Auto level range: from 5 dB under the 10th percentile to 3 dB over the maximum. */
function autoRange(values) {
  const v = Float64Array.from(values).filter(Number.isFinite).sort();
  if (!v.length) return [-120, 0];
  return [Math.floor(v[Math.floor(0.1 * (v.length - 1))] - 5), Math.ceil(v[v.length - 1] + 3)];
}

/** Spectrogram (time downward, as the viewer) or average spectrum of a box. -> {png, width, height, range, plan}. */
function render(d, box, { kind = 'spectrogram', width = 1024, height = 512, fft = 'auto', window = 'hann', colormap = 'nightfire', range = null } = {}) {
  if (!['spectrogram', 'spectrum'].includes(kind)) throw new Error('--kind is spectrogram or spectrum');
  if (!(Number.isInteger(width) && width >= 16 && width <= 8192 && Number.isInteger(height) && height >= 16 && height <= 8192)) throw new Error('--width / --height: 16 to 8192 pixels');
  if (!WINDOWS.includes(window)) throw new Error(`--window: one of ${WINDOWS.join(', ')}`);
  const view = formats.workerView(d), reader = new SampleReader(view);
  try {
    const rows = kind === 'spectrogram' ? Math.min(height, 4096) : 1;
    const p = planView(view, { ...box, rows, cols: width, fftSize: fft, window, detail: 'full' });
    const { mean } = computeRows(reader, view, p, Array.from({ length: rows }, (_, r) => r));
    const [lo, hi] = range || autoRange(mean);
    const img = new Uint8Array(width * height * 4);
    // output column c covers [freqLo + c colHz, + colHz); pixel x covers the box's [f0, f1) evenly
    const colOf = (x) => Math.min(p.outCols - 1, Math.max(0, Math.floor((box.f0 + ((x + 0.5) / width) * (box.f1 - box.f0) - p.freqLo) / p.colHz)));
    const cols = Array.from({ length: width }, (_, x) => colOf(x));
    if (kind === 'spectrogram') {
      const { Colormaps } = webviewMaths(), lut = Colormaps.lut(colormap);
      for (let y = 0; y < height; y++) {
        const r = Math.min(rows - 1, Math.floor((y * rows) / height));
        for (let x = 0; x < width; x++) {
          const v = mean[r * p.outCols + cols[x]], i = Math.max(0, Math.min(255, Math.round(((v - lo) / (hi - lo)) * 255)));
          const c = lut[i], o = 4 * (y * width + x);
          img[o] = c & 255; img[o + 1] = (c >> 8) & 255; img[o + 2] = (c >> 16) & 255; img[o + 3] = 255;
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
    return { png: png(width, height, img), width, height, range: [lo, hi], plan: p };
  } finally { reader.close(); }
}

// ---------------------------------------------------------------- main

const USAGE = `usage:
  rftoolbench render  <recording> [--time T0:T1] [--freq LO:HI | --offset LO:HI] [--kind spectrogram|spectrum]
                      [--width 1024] [--height 512] [--fft auto|N] [--window hann] [--colormap nightfire] [--range LO:HI] [--out file.png]
  rftoolbench measure <recording> [--time T0:T1] [--freq LO:HI | --offset LO:HI] [--window hann] [--no-time-domain]
  recording metadata: [--sample-rate R] [--center F] [--datatype T] [--member NAME]`;

/** -> exit code. `io`: {stdout, stderr} writers (tests). */
function main(argv, io = { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) }) {
  let o;
  try { o = parseArgs(argv); } catch (e) { io.stderr(`${e.message}\n${USAGE}\n`); return 2; }
  const cmd = o._[0];
  if (!['render', 'measure'].includes(cmd) || o._.length !== 2) { io.stderr(`${USAGE}\n`); return 2; }
  try {
    const d = openRecording(o), box = boxOf(o, d);
    if (cmd === 'measure') {
      io.stdout(`${JSON.stringify(measure(d, box, { window: o.window || 'hann', timeDomain: !o.noTimeDomain }), null, 2)}\n`);
      return 0;
    }
    const r = render(d, box, {
      kind: o.kind || 'spectrogram', width: o.width ? +o.width : 1024, height: o.height ? +o.height : 512,
      fft: o.fft && o.fft !== 'auto' ? +o.fft : 'auto', window: o.window || 'hann', colormap: o.colormap || 'nightfire',
      range: o.range ? pair(o.range, '--range') : null,
    });
    const out = o.out || `${d.dataPath.replace(/\.(sigmf-data|sigmf-meta)$/i, '')}.${r.width}x${r.height}.${o.kind || 'spectrogram'}.png`;
    fs.writeFileSync(out, r.png);
    io.stdout(`${JSON.stringify({ png: out, width: r.width, height: r.height, range_dbfs: r.range, fft_size: r.plan.fftSize, bin_hz: r.plan.binHz, box: { start_s: box.t0, end_s: box.t1, low_hz: (d.centerFreq || 0) + box.f0, high_hz: (d.centerFreq || 0) + box.f1 } })}\n`);
    return 0;
  } catch (e) { io.stderr(`${e.message}\n`); return 1; }
}

module.exports = { main, measure, render, png, parseArgs, boxOf, openRecording, autoRange };
