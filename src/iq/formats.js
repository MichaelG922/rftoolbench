'use strict';
// Recording descriptors: where the samples are and what they mean. describe(path) reads only headers / metadata, never sample data.
//
// Supported: SigMF pairs (.sigmf-meta / .sigmf-data), SDRangel .sdriq, IQ WAV (RIFF / RF64; 8/16/24/32-bit PCM and float32,
// optional SpectraVue 'auxi' chunk), NumPy .npy and uncompressed .npz arrays (numpy.js), and headerless raw files (.cu8 .cs8 .cs16 .cf32 .cfile ...). Metadata the file itself does not
// carry comes, in order, from a sidecar "<file>.meta.json" (sample_rate_hz, center_frequency_hz, datetime, and for raw files
// "datatype"), then from the file name (<f>MHz_<rate>Msps stems, rtl_433, gqrx, SDR#, SDR++ naming).

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { parseDatatype } = require('./datatypes');
const { parseSi } = require('../util');
const numpy = require('./numpy');

const RAW_EXTENSIONS = {
  '.cu8': 'cu8', '.cs8': 'ci8', '.ci8': 'ci8', '.cs16': 'ci16_le', '.ci16': 'ci16_le', '.sc16': 'ci16_le',
  '.cf32': 'cf32_le', '.fc32': 'cf32_le', '.cfile': 'cf32_le',
};

/** -> descriptor {format, dataPath, member (an .npz array's name, else null), key (dataPath, plus #member), metaPath, sidecarPath,
 *  dataOffset, datatype (parsed), sampleCount, sampleRate, centerFreq, datetime, annotations, sources {field: where it came from},
 *  missing [fields still unknown]}. opts.member: which array of an .npz (default: the first that is IQ). */
function describe(filePath, opts = {}) {
  const ext = path.extname(filePath).toLowerCase();
  let d;
  if (ext === '.sigmf-meta' || ext === '.sigmf-data') d = describeSigmf(filePath);
  else if (ext === '.sdriq') d = describeSdriq(filePath);
  else if (ext === '.wav') d = describeWav(filePath);
  else if (ext === '.npy') d = describeNpy(filePath);
  else if (ext === '.npz') d = describeNpz(filePath, opts.member);
  else d = describeRaw(filePath);
  applySidecar(d);
  for (const [field, value, source] of d.afterSidecar || []) set(d, field, value, source);
  delete d.afterSidecar;
  applyFilename(d);
  finalise(d);
  return d;
}

function base(format, dataPath) {
  return {
    format, dataPath, member: null, key: dataPath, metaPath: null, sidecarPath: dataPath + '.meta.json', dataOffset: 0, dataBytes: null, datatype: null,
    sampleCount: 0, sampleRate: null, centerFreq: null, datetime: null, annotations: [], sources: {}, missing: [], notes: [],
  };
}

function set(d, field, value, source) {
  if (value === null || value === undefined || Number.isNaN(value)) return;
  if (d[field] !== null && d[field] !== undefined) return; // first source wins
  d[field] = value;
  d.sources[field] = source;
}

function describeSigmf(filePath) {
  const stem = filePath.replace(/\.sigmf-(meta|data)$/i, '');
  const metaPath = stem + '.sigmf-meta';
  const d = base('SigMF', stem + '.sigmf-data');
  d.metaPath = metaPath;
  d.sidecarPath = null; // SigMF carries its own metadata
  if (!fs.existsSync(metaPath)) throw new Error(`${path.basename(metaPath)} not found: a SigMF recording needs its metadata file next to the data`);
  let meta;
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) { throw new Error(`${path.basename(metaPath)} is not valid JSON (${e.message})`); }
  if (!meta || typeof meta !== 'object') throw new Error(`${path.basename(metaPath)} does not hold a SigMF object`);
  const g = meta.global || {};
  if (!g['core:datatype']) throw new Error(`${path.basename(metaPath)} has no global core:datatype`);
  try { d.datatype = parseDatatype(g['core:datatype']); } catch (e) { throw new Error(`${path.basename(metaPath)}: ${e.message}`); }
  d.sources.datatype = 'sigmf-meta';
  set(d, 'sampleRate', g['core:sample_rate'], 'sigmf-meta');
  const cap = (meta.captures || [])[0] || {};
  set(d, 'centerFreq', cap['core:frequency'], 'sigmf-meta');
  set(d, 'datetime', cap['core:datetime'], 'sigmf-meta');
  const src = g['rftoolbench:source']; // an extraction: the file it came from and where in it it starts
  if (src && typeof src.file === 'string' && Number.isFinite(src.offset_s)) {
    d.origin = { file: src.file, offset_s: src.offset_s };
    if (typeof src.member === 'string') d.origin.member = src.member;
    if (Number.isFinite(src.sample_rate_hz)) d.origin.sample_rate_hz = src.sample_rate_hz;
    if (Number.isInteger(src.sample_count)) d.origin.sample_count = src.sample_count;
  }
  if ((g['core:num_channels'] || 1) > 1) d.notes.push(`${g['core:num_channels']} channels interleaved: showing them as one stream`);
  if ((meta.captures || []).length > 1) d.notes.push(`${meta.captures.length} capture segments: using the first segment's frequency`);
  d.annotations = (meta.annotations || []).map((a) => ({
    sampleStart: a['core:sample_start'] || 0,
    sampleCount: a['core:sample_count'] ?? null,
    freqLo: a['core:freq_lower_edge'] ?? null,
    freqHi: a['core:freq_upper_edge'] ?? null,
    label: a['core:label'] || a['core:comment'] || '',
  }));
  d.title = g['core:description'] || null;
  return d;
}

function describeSdriq(filePath) {
  const d = base('SDRangel .sdriq', filePath);
  const h = readBytes(filePath, 0, 32);
  if (h.length < 32) throw new Error('shorter than the 32-byte .sdriq header');
  const v = new DataView(h.buffer, h.byteOffset, 32);
  const rate = v.getUint32(0, true);
  const freq = Number(v.getBigUint64(4, true));
  const start = Number(v.getBigUint64(12, true));
  const bits = v.getUint32(20, true);
  const crc = v.getUint32(28, true);
  if ((zlib.crc32(h.subarray(0, 28)) >>> 0) !== crc) throw new Error('.sdriq header CRC mismatch (not an SDRangel recording?)');
  if (bits !== 16 && bits !== 24) throw new Error(`unsupported .sdriq sample size ${bits}`);
  d.dataOffset = 32;
  d.datatype = bits === 16 ? parseDatatype('ci16_le') : parseDatatype('ci32_le', 2 ** 23);
  d.sources.datatype = 'sdriq header';
  set(d, 'sampleRate', rate, 'sdriq header');
  set(d, 'centerFreq', freq, 'sdriq header');
  if (start) set(d, 'datetime', new Date(start > 1e11 ? start : start * 1000).toISOString(), 'sdriq header');
  return d;
}

function describeWav(filePath) {
  const d = base('WAV IQ', filePath);
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    const riff = head.toString('latin1', 0, 4);
    if ((riff !== 'RIFF' && riff !== 'RF64') || head.toString('latin1', 8, 12) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
    const size = fs.fstatSync(fd).size;
    let pos = 12, fmt = null, ds64DataSize = null, dataOffset = null, dataBytes = null;
    const ch = Buffer.alloc(8);
    while (pos + 8 <= size) {
      fs.readSync(fd, ch, 0, 8, pos);
      const id = ch.toString('latin1', 0, 4);
      const len = ch.readUInt32LE(4);
      const body = pos + 8;
      if (id === 'fmt ') {
        const b = Buffer.alloc(Math.min(len, 40));
        fs.readSync(fd, b, 0, b.length, body);
        fmt = { tag: b.readUInt16LE(0), channels: b.readUInt16LE(2), rate: b.readUInt32LE(4), bits: b.readUInt16LE(14) };
        if (fmt.tag === 0xfffe && b.length >= 26) fmt.tag = b.readUInt16LE(24); // WAVE_FORMAT_EXTENSIBLE: sub-format GUID's first word
      } else if (id === 'ds64') {
        const b = Buffer.alloc(24);
        fs.readSync(fd, b, 0, 24, body);
        ds64DataSize = Number(b.readBigUInt64LE(8));
      } else if (id === 'auxi') {
        const b = Buffer.alloc(Math.min(len, 36));
        fs.readSync(fd, b, 0, b.length, body);
        if (b.length >= 36) {
          const center = b.readUInt32LE(32);
          if (center) set(d, 'centerFreq', center, 'WAV auxi chunk');
          const [y, mo, , day, hh, mm, ss, ms] = [0, 2, 4, 6, 8, 10, 12, 14].map((o) => b.readUInt16LE(o));
          if (y && mo && day) set(d, 'datetime', new Date(Date.UTC(y, mo - 1, day, hh, mm, ss, ms)).toISOString(), 'WAV auxi chunk');
        }
      } else if (id === 'data') {
        dataOffset = body;
        dataBytes = (len === 0xffffffff && ds64DataSize !== null) ? ds64DataSize : Math.min(len, size - body);
        break;
      }
      pos = body + len + (len & 1);
    }
    if (!fmt) throw new Error('WAV has no fmt chunk');
    if (dataOffset === null) throw new Error('WAV has no data chunk');
    if (fmt.channels !== 2) throw new Error(`WAV has ${fmt.channels} channel(s): IQ WAV is 2-channel (left = I, right = Q)`);
    let code;
    if (fmt.tag === 3 && fmt.bits === 32) code = 'cf32_le';
    else if (fmt.tag === 1 && fmt.bits === 8) code = 'cu8';
    else if (fmt.tag === 1 && [16, 24, 32].includes(fmt.bits)) code = `ci${fmt.bits}_le`;
    else throw new Error(`unsupported WAV sample format (tag ${fmt.tag}, ${fmt.bits}-bit)`);
    d.datatype = parseDatatype(code);
    d.sources.datatype = 'WAV header';
    d.dataOffset = dataOffset;
    d.dataBytes = dataBytes;
    set(d, 'sampleRate', fmt.rate, 'WAV header');
  } finally {
    fs.closeSync(fd);
  }
  return d;
}

function useNpy(d, a, source) {
  d.datatype = parseDatatype(a.code);
  d.sources.datatype = source;
  d.dataOffset = a.dataOffset;
  d.dataBytes = a.count * d.datatype.sampleBytes;
  const have = Math.floor((fs.statSync(d.dataPath).size - a.dataOffset) / d.datatype.sampleBytes);
  if (have < a.count) d.notes.push(`the file is shorter than its header says: ${have.toLocaleString()} of ${a.count.toLocaleString()} samples`);
  if (a.real) d.notes.push(`real-valued array (${a.descr}): shown as I with Q = 0, so the spectrum is mirrored about 0 Hz`);
}

function describeNpy(filePath) {
  const d = base('NumPy .npy', filePath);
  useNpy(d, numpy.describeNpy(filePath), '.npy header');
  return d;
}

/** One array of an .npz; its scalar members named like a sample rate / centre frequency (np.savez(f, iq=x, fs=2e6)) fill those in. */
function describeNpz(filePath, member) {
  const c = numpy.npzContents(filePath), file = path.basename(filePath);
  let a;
  if (member) {
    a = c.all.find((x) => x.name === member);
    if (!a) throw new Error(`${file} has no array named ${JSON.stringify(member)} (it holds ${c.all.map((x) => x.name).join(', ') || 'none'})`);
    if (a.error) throw new Error(a.error);
  } else {
    a = c.arrays[0];
    if (!a) {
      const errs = c.all.filter((x) => x.error && x.value === undefined); // scalars are metadata, not candidates
      if (errs.length && errs.every((x) => /savez_compressed/.test(x.error))) {
        throw new Error(`${file} was written by np.savez_compressed: its arrays are compressed and cannot be read in place; save with np.savez`);
      }
      const why = errs.filter((x) => !/single value/.test(x.error)).map((x) => x.error);
      throw new Error(`${file} holds no IQ array (expected a complex array, or real (N, 2))${why.length ? `: ${why.join('; ')}` : ''}`);
    }
  }
  const d = base('NumPy .npz', filePath);
  d.member = a.name;
  d.key = `${filePath}#${a.name}`;
  // with several arrays each keeps its own sidecar (the name made safe for a file name), falling back to the whole file's
  if (c.arrays.length > 1) {
    const own = `${filePath}.${a.name.replace(/[^\w.-]/g, '_')}.meta.json`;
    d.sidecarPath = fs.existsSync(own) || !fs.existsSync(`${filePath}.meta.json`) ? own : `${filePath}.meta.json`;
    d.sidecarWrite = own;
  }
  useNpy(d, a, `.npz array ${a.name}`);
  if (c.arrays.length > 1) d.notes.push(`${c.arrays.length} arrays in ${file}: showing ${a.name} (RF Toolbench: Show Another Array of the .npz picks another)`);
  if (c.ignored.length) d.notes.push(`ignored scalar(s) ${c.ignored.join(', ')}: not a usable sample rate / centre frequency`);
  // after the sidecar (an edit in Metadata… wins), before the file name
  d.afterSidecar = [];
  if (c.rate && c.rate.value > 0) d.afterSidecar.push(['sampleRate', c.rate.value, `.npz scalar ${c.rate.name}`]);
  if (c.freq && c.freq.value >= 0) d.afterSidecar.push(['centerFreq', c.freq.value, `.npz scalar ${c.freq.name}`]);
  return d;
}

function describeRaw(filePath) {
  const d = base('raw IQ', filePath);
  const code = RAW_EXTENSIONS[path.extname(filePath).toLowerCase()];
  if (code) { d.datatype = parseDatatype(code); d.sources.datatype = 'file extension'; }
  return d;
}

function applySidecar(d) {
  if (!d.sidecarPath || !fs.existsSync(d.sidecarPath)) return;
  let meta;
  try { meta = JSON.parse(fs.readFileSync(d.sidecarPath, 'utf8')); } catch (e) {
    d.notes.push(`ignored unreadable sidecar ${path.basename(d.sidecarPath)}: ${e.message}`);
    return;
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    d.notes.push(`ignored sidecar ${path.basename(d.sidecarPath)}: expected a JSON object such as {"sample_rate_hz": 2400000}`);
    return;
  }
  const src = path.basename(d.sidecarPath);
  // The sidecar overrides what the file name guesses but not a self-describing header (null means "unknown"; so does 0 for
  // the sample rate and start time, but a centre of 0 is a baseband recording: the Metadata dialog writes it for "show
  // baseband offsets"). A WAV's centre frequency / start time are only ever guesses (auxi chunk, name), so there the
  // sidecar wins.
  const known = (v, zero = false) => v !== null && v !== undefined && (zero || v !== 0);
  const force = d.format === 'WAV IQ';
  // numbers, or SI strings as a person might type them ("2.4M", "433.92 MHz")
  const number = (key, min) => {
    const v = meta[key];
    if (!known(v, key === 'center_frequency_hz')) return null;
    const x = typeof v === 'number' ? v : parseSi(v);
    if (Number.isFinite(x) && x >= min) return x;
    d.notes.push(`${src}: ignored ${key} ${JSON.stringify(v)} (expected a number)`);
    return null;
  };
  const rate = number('sample_rate_hz', Number.MIN_VALUE);
  if (rate !== null) set(d, 'sampleRate', rate, src);
  const values = { centerFreq: number('center_frequency_hz', 0), datetime: known(meta.datetime) ? String(meta.datetime) : null };
  for (const field of ['centerFreq', 'datetime']) {
    if (values[field] === null) continue;
    if (force) d[field] = null;
    set(d, field, values[field], src);
  }
  if (meta.datatype && (d.format === 'raw IQ')) {
    try { d.datatype = parseDatatype(meta.datatype); d.sources.datatype = src; } catch (e) { d.notes.push(`${src}: ${e.message} (ignored)`); }
  }
}

const UNIT = { '': 1, hz: 1, k: 1e3, khz: 1e3, m: 1e6, mhz: 1e6, g: 1e9, ghz: 1e9 };

/** {sampleRate, centerFreq, datatype, datetime} guessed from a recording's name (each only if found). Exported for tests. */
function filenameMetadata(name) {
  const out = {};
  let m;
  // gqrx: gqrx_YYYYMMDD_HHMMSS_<freq Hz>_<rate>_fc.raw
  if ((m = /gqrx_(\d{8})_(\d{6})_(\d+)_(\d+)_fc/i.exec(name))) {
    out.centerFreq = +m[3]; out.sampleRate = +m[4]; out.datatype = 'cf32_le';
    out.datetime = `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6)}T${m[2].slice(0, 2)}:${m[2].slice(2, 4)}:${m[2].slice(4)}Z`;
    return out;
  }
  // SDR#: SDRSharp_YYYYMMDD_HHMMSSZ_<freq><unit>_IQ
  if ((m = /SDRSharp_(\d{8})_(\d{6})Z_(\d+(?:\.\d+)?)(Hz|kHz|MHz)_IQ/i.exec(name))) {
    const f = +m[3] * UNIT[m[4].toLowerCase()];
    if (f >= 1e6) out.centerFreq = f; // SDR# also writes "..._12kHz_IQ" for recordings not tuned to an RF frequency
    out.datetime = `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6)}T${m[2].slice(0, 2)}:${m[2].slice(2, 4)}:${m[2].slice(4)}Z`;
    return out;
  }
  // SDR++: baseband_<freq>Hz_HH-MM-SS_DD-MM-YYYY (local time: frequency only)
  if ((m = /baseband_(\d+)Hz_\d{2}-\d{2}-\d{2}_\d{2}-\d{2}-\d{4}/i.exec(name))) { out.centerFreq = +m[1]; return out; }
  // <stamp>_855.7000MHz_10Msps ; also "..._2.4Msps", "..._250ksps"
  if ((m = /(?:^|[_\-.])(\d+(?:\.\d+)?)\s*(k|M|G)?sps(?=$|[_\-.])/i.exec(name))) out.sampleRate = +m[1] * UNIT[(m[2] || '').toLowerCase()];
  if ((m = /(?:^|[_\-.])(\d+(?:\.\d+)?)\s*(Hz|kHz|MHz|GHz)(?=$|[_\-.])/i.exec(name))) {
    const f = +m[1] * UNIT[m[2].toLowerCase()];
    if (f >= 1e5) out.centerFreq = f;
  }
  // rtl_433: g001_912.6M_2359.3k.cs16 (centre in M, rate in k)
  if ((m = /_(\d+(?:\.\d+)?)M_(\d+(?:\.\d+)?)k(?=$|[_\-.])/i.exec(name))) {
    out.centerFreq ??= +m[1] * 1e6; out.sampleRate ??= +m[2] * 1e3;
  }
  // f1815.3_s19.2_bw20 (MHz / Msps)
  if ((m = /(?:^|_)f(\d+(?:\.\d+)?)_s(\d+(?:\.\d+)?)(?=$|_)/i.exec(name))) {
    out.centerFreq ??= +m[1] * 1e6; out.sampleRate ??= +m[2] * 1e6;
  }
  return out;
}

function applyFilename(d) {
  const meta = filenameMetadata(path.basename(d.dataPath));
  set(d, 'sampleRate', meta.sampleRate, 'file name');
  set(d, 'centerFreq', meta.centerFreq, 'file name');
  set(d, 'datetime', meta.datetime, 'file name');
  if (!d.datatype && meta.datatype) { d.datatype = parseDatatype(meta.datatype); d.sources.datatype = 'file name'; }
}

function finalise(d) {
  if (!fs.existsSync(d.dataPath)) throw new Error(`data file not found: ${d.dataPath}`);
  const size = fs.statSync(d.dataPath).size;
  if (d.dataBytes === null) d.dataBytes = size - d.dataOffset;
  d.dataBytes = Math.max(0, Math.min(d.dataBytes, size - d.dataOffset));
  if (d.datatype) {
    d.sampleCount = Math.floor(d.dataBytes / d.datatype.sampleBytes);
    const extra = d.dataBytes - d.sampleCount * d.datatype.sampleBytes;
    // a raw file that is not a whole number of samples was often given the wrong datatype
    if (extra) d.notes.push(`${extra} trailing byte(s) are not a whole ${d.datatype.code} sample and are ignored${d.format === 'raw IQ' ? ' (is the datatype right?)' : ''}`);
  }
  if (d.datatype && d.sampleCount === 0) {
    throw new Error(`${path.basename(d.dataPath)} holds no complete ${d.datatype.code} samples (${d.dataBytes} byte(s) of data)`);
  }
  d.missing = [];
  if (!d.datatype) d.missing.push('datatype');
  if (!d.sampleRate) d.missing.push('sampleRate');
  if (d.centerFreq === null) d.centerFreq = 0; // baseband: frequencies shown relative to the centre
}

/** Writes / merges a <file>.meta.json sidecar next to a non-SigMF recording. */
function writeSidecar(sidecarPath, fields) {
  let meta = {};
  if (fs.existsSync(sidecarPath)) { try { meta = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')); } catch { meta = {}; } }
  Object.assign(meta, fields);
  fs.writeFileSync(sidecarPath, JSON.stringify(meta, null, 2) + '\n');
}

function readBytes(filePath, position, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const b = Buffer.alloc(length);
    const n = fs.readSync(fd, b, 0, length, position);
    return b.subarray(0, n);
  } finally { fs.closeSync(fd); }
}

/** The part of a descriptor a worker needs (plain JSON). */
function workerView(d) {
  return { dataPath: d.dataPath, dataOffset: d.dataOffset, sampleCount: d.sampleCount, datatype: d.datatype, sampleRate: d.sampleRate };
}

module.exports = { describe, filenameMetadata, writeSidecar, workerView, RAW_EXTENSIONS };
