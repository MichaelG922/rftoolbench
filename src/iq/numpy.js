'use strict';
// NumPy files, read in place (no conversion): .npy (format versions 1-3) and the arrays stored uncompressed in an .npz (a zip of
// .npy members, np.savez; np.savez_compressed members are deflated and cannot be read in place).
//
// An array is IQ when it is 1-D complex (c8 / c16 -> cf32 / cf64), or N x 2 real in C order (I and Q interleaved: f4, f8, i1, u1,
// i2, i4), or 1-D real (shown as a real signal). Size-1 axes are ignored, so (1, N) and (N, 1) are 1-D. Small scalar members of an
// .npz named like a sample rate (fs, sample_rate, ...) or centre frequency (fc, center_freq, ...) are read as metadata.

const fs = require('fs');
const path = require('path');

const MAGIC = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]); // \x93NUMPY
const RATE_NAMES = ['fs', 'sample_rate', 'samp_rate', 'sample_rate_hz', 'samplerate', 'sr']; // not 'rate': often a symbol rate
const FREQ_NAMES = ['fc', 'center_freq', 'centre_freq', 'center_frequency', 'centre_frequency', 'center_frequency_hz']; // not freq / f0: often a tone

function readAt(fd, position, length) {
  const b = Buffer.alloc(length);
  const n = fs.readSync(fd, b, 0, length, position);
  return b.subarray(0, n);
}

/** The header of the .npy that starts at `offset` of open file `fd` -> {descr, fortran, shape, dataOffset (absolute)}. */
function npyHeader(fd, offset, name) {
  const pre = readAt(fd, offset, 12);
  if (pre.length < 10 || !pre.subarray(0, 6).equals(MAGIC)) throw new Error(`${name} is not a NumPy .npy array (no \\x93NUMPY magic)`);
  const major = pre[6];
  if (![1, 2, 3].includes(major)) throw new Error(`${name}: unsupported .npy format version ${major}.${pre[7]}`);
  const long = major >= 2;
  if (long && pre.length < 12) throw new Error(`${name}: truncated .npy header`);
  const hlen = long ? pre.readUInt32LE(8) : pre.readUInt16LE(8), start = offset + (long ? 12 : 10);
  if (hlen > 1 << 20) throw new Error(`${name}: implausible .npy header length ${hlen}`);
  const raw = readAt(fd, start, hlen);
  if (raw.length < hlen) throw new Error(`${name}: truncated .npy header`);
  const text = raw.toString(major === 3 ? 'utf8' : 'latin1');
  return { ...parseHeader(text, name), dataOffset: start + hlen };
}

/** The header dict, a Python literal such as {'descr': '<c8', 'fortran_order': False, 'shape': (1000,), } -> {descr, fortran, shape}. */
function parseHeader(text, name) {
  const descr = /['"]descr['"]\s*:\s*(['"])([^'"]*)\1/.exec(text);
  if (!descr) {
    if (/['"]descr['"]\s*:\s*\[/.test(text)) throw new Error(`${name} holds a structured array (record dtype): save the IQ as one complex array`);
    throw new Error(`${name}: .npy header has no descr`);
  }
  const fortran = /['"]fortran_order['"]\s*:\s*(True|False)/.exec(text);
  const shape = /['"]shape['"]\s*:\s*\(([^)]*)\)/.exec(text);
  if (!fortran || !shape) throw new Error(`${name}: .npy header is missing fortran_order or shape`);
  const dims = shape[1].split(',').map((s) => s.trim().replace(/L$/, '')).filter(Boolean).map(Number); // 8L: written by Python 2
  if (dims.some((n) => !Number.isInteger(n) || n < 0)) throw new Error(`${name}: bad .npy shape (${shape[1]})`);
  return { descr: descr[2], fortran: fortran[1] === 'True', shape: dims };
}

const KINDS = { c8: ['c', 'f', 32], c16: ['c', 'f', 64], f4: ['r', 'f', 32], f8: ['r', 'f', 64], i1: ['r', 'i', 8], u1: ['r', 'u', 8], i2: ['r', 'i', 16], i4: ['r', 'i', 32] };

/** A .npy dtype and shape -> {code (a datatypes.js code), count (samples)}, or throws saying why it is not IQ. */
function npyDatatype(descr, shape, fortran, name) {
  const m = /^([<>|=])([a-z])(\d+)$/.exec(descr);
  const kind = m && KINDS[m[2] + m[3]];
  if (!kind) throw new Error(`${name}: dtype ${descr} is not a sample type (complex64 / complex128, or float32 / float64 / int8 / uint8 / int16 / int32)`);
  const endian = kind[2] === 8 ? '' : m[1] === '>' ? '_be' : '_le';
  const size = shape.reduce((a, b) => a * b, 1);
  if (size === 0) throw new Error(`${name} is empty (shape (${shape.join(', ')}))`);
  const dims = shape.filter((n) => n !== 1);
  // real (…, 2): pairs when the other axes reduce to one (so (1, 2) is one I/Q pair, not two real samples)
  const lead = shape.slice(0, -1).filter((n) => n !== 1);
  if (kind[0] !== 'c' && shape.length >= 2 && shape[shape.length - 1] === 2 && lead.length <= 1) {
    if (fortran && lead.length) throw new Error(`${name}: (N, 2) array in Fortran order (all I, then all Q): save it with np.ascontiguousarray`);
    return { code: `c${kind[1]}${kind[2]}${endian}`, count: lead[0] ?? 1 };
  }
  if (size < 2) throw new Error(`${name} holds a single value, not a signal`);
  if (kind[0] === 'c') {
    if (dims.length > 1) throw new Error(`${name}: complex array of shape (${shape.join(', ')}): expected one dimension`);
    return { code: `cf${kind[2]}${endian}`, count: dims[0] ?? (shape.length ? 0 : 1) };
  }
  if (dims.length === 2 && dims[0] === 2) throw new Error(`${name}: shape (2, N) is I and Q as rows: save x.T (shape (N, 2)) or I + 1j*Q`);
  if (dims.length <= 1) return { code: `r${kind[1]}${kind[2]}${endian}`, count: dims[0] ?? 1, real: true };
  throw new Error(`${name}: array of shape (${shape.join(', ')}) is not IQ: expected (N,) complex or (N, 2) real`);
}

/** A whole .npy file -> {code, count, dataOffset, shape, descr, real}. */
function describeNpy(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const name = path.basename(filePath);
    const h = npyHeader(fd, 0, name);
    return { ...h, ...npyDatatype(h.descr, h.shape, h.fortran, name) };
  } finally { fs.closeSync(fd); }
}

// ---- zip (.npz) ----

const hasZip64 = (tail, eocd) => eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50;

/** The members of zip file `fd` (size `size`) from its central directory -> [{name, method, compressed, size, local}]. */
function zipEntries(fd, size, name) {
  const tail = readAt(fd, Math.max(0, size - 65557), Math.min(size, 65557));
  let eocd = -1; // the end record whose comment runs exactly to the end of the file (a comment may contain the signature)
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { eocd = i; break; }
  if (eocd < 0) for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error(`${name} is not a zip archive (an .npz is written by np.savez)`);
  let count = tail.readUInt16LE(eocd + 10), cdSize = tail.readUInt32LE(eocd + 12), cdOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) { // zip64: the locator sits just before the EOCD
    const loc = eocd - 20;
    if (loc < 0 || tail.readUInt32LE(loc) !== 0x07064b50) throw new Error(`${name}: zip64 archive without its locator`);
    const e64 = readAt(fd, Number(tail.readBigUInt64LE(loc + 8)), 56);
    if (e64.readUInt32LE(0) !== 0x06064b50) throw new Error(`${name}: bad zip64 end record`);
    count = Number(e64.readBigUInt64LE(32)); cdSize = Number(e64.readBigUInt64LE(40)); cdOffset = Number(e64.readBigUInt64LE(48));
  }
  // data before the archive (a stub, or bytes prepended): offsets are then relative to the archive's start
  const eocdAt = size - tail.length + eocd, shift = cdOffset + cdSize < eocdAt && !hasZip64(tail, eocd) ? eocdAt - (cdOffset + cdSize) : 0;
  cdOffset += shift;
  if (cdOffset + cdSize > size) throw new Error(`${name}: truncated zip archive`);
  const cd = readAt(fd, cdOffset, cdSize), out = [];
  for (let p = 0, k = 0; k < count && p + 46 <= cd.length; k++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error(`${name}: bad zip central directory`);
    const method = cd.readUInt16LE(p + 10), nlen = cd.readUInt16LE(p + 28), xlen = cd.readUInt16LE(p + 30), clen = cd.readUInt16LE(p + 32);
    let compressed = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24), local = cd.readUInt32LE(p + 42);
    const entryName = cd.toString('utf8', p + 46, p + 46 + nlen);
    // zip64 extra field: the 64-bit values, in this order, for exactly those fields that are 0xffffffff
    for (let x = p + 46 + nlen, end = x + xlen; x + 4 <= end;) {
      const id = cd.readUInt16LE(x), len = cd.readUInt16LE(x + 2);
      if (id === 0x0001) {
        let q = x + 4;
        if (usize === 0xffffffff) { usize = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (compressed === 0xffffffff) { compressed = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (local === 0xffffffff) { local = Number(cd.readBigUInt64LE(q)); q += 8; }
      }
      x += 4 + len;
    }
    out.push({ name: entryName, method, compressed, size: usize, local: local + shift });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

/** The arrays of an .npz -> [{name (member without .npy), error (why it cannot be shown) | {code, count, dataOffset, shape, descr,
 *  real}, value (a scalar's value, when small and numeric)}]. */
function npzArrays(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const file = path.basename(filePath), size = fs.fstatSync(fd).size;
    return zipEntries(fd, size, file).filter((e) => e.name.endsWith('.npy')).map((e) => {
      const name = e.name.slice(0, -4), label = `${file}:${name}`;
      if (e.method !== 0) return { name, error: `${label} is compressed (np.savez_compressed): it cannot be read in place; save with np.savez` };
      try {
        const lh = readAt(fd, e.local, 30);
        if (lh.length < 30 || lh.readUInt32LE(0) !== 0x04034b50) throw new Error(`${label}: bad zip local header`);
        const h = npyHeader(fd, e.local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28), label);
        const a = { name, descr: h.descr, shape: h.shape, dataOffset: h.dataOffset };
        if (h.shape.reduce((x, y) => x * y, 1) === 1) a.value = scalar(fd, h);
        try { Object.assign(a, npyDatatype(h.descr, h.shape, h.fortran, label)); } catch (err) { a.error = err.message; }
        return a;
      } catch (err) { return { name, error: err.message }; }
    });
  } finally { fs.closeSync(fd); }
}

/** The value of a one-element numeric array, or undefined. */
function scalar(fd, h) {
  const m = /^([<>|=])([fiu])(\d)$/.exec(h.descr);
  if (!m) return undefined;
  const n = Number(m[3]), b = readAt(fd, h.dataOffset, n), le = m[1] !== '>';
  if (b.length < n) return undefined;
  const r = { f4: 'Float', f8: 'Double', i1: 'Int8', u1: 'UInt8', i2: 'Int16', u2: 'UInt16', i4: 'Int32', u4: 'UInt32', i8: 'BigInt64', u8: 'BigUInt64' }[m[2] + n];
  if (!r) return undefined;
  const fn = `read${r}${n > 1 ? (le ? 'LE' : 'BE') : ''}`;
  const v = Number(b[fn](0));
  return Number.isFinite(v) ? v : undefined;
}

/** An .npz's members (all), those that can be shown (arrays: complex and (N, 2) first, then real), and the scalars named like a
 *  sample rate / centre frequency (rate, freq: {value, name}). */
function npzContents(filePath) {
  const all = npzArrays(filePath);
  const ignored = [];
  const find = (names, min) => {
    for (const n of names) {
      const a = all.find((x) => x.name.toLowerCase() === n);
      if (!a) continue;
      if (a.value !== undefined && a.value >= min && (min === 0 || a.value > 0)) return { value: a.value, name: a.name };
      ignored.push(`${a.name}: ${a.value !== undefined ? a.value : a.descr || 'not a number'}`);
    }
    return null;
  };
  // the arrays to choose from: complex and (N, 2) ones; real 1-D arrays (time axes, taps, ...) only when there is nothing else
  const iq = all.filter((a) => !a.error && a.count > 1);
  const arrays = iq.some((a) => !a.real) ? iq.filter((a) => !a.real) : iq;
  return { all, arrays, rate: find(RATE_NAMES, Number.MIN_VALUE), freq: find(FREQ_NAMES, 0), ignored };
}

module.exports = { describeNpy, npzContents, npzArrays, parseHeader, npyDatatype };
