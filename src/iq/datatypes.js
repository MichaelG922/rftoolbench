'use strict';
// Sample datatypes, named as SigMF core:datatype strings ("cf32_le", "ci16_le", "cu8", "rf32_le", ...) plus "ci24_le"
// (packed 3-byte PCM, as 24-bit WAV writes it). Integers are normalised to full scale: int8 / 128, int16 / 32768, int32 / 2^31,
// cu8 centred on 127.5 / 128.

const COMPONENTS = {
  u8: { bytes: 1, scale: 128, offset: 127.5 },
  i8: { bytes: 1, scale: 128, offset: 0 },
  i16: { bytes: 2, scale: 32768, offset: 0 },
  i24: { bytes: 3, scale: 8388608, offset: 0 },
  i32: { bytes: 4, scale: 2 ** 31, offset: 0 },
  f32: { bytes: 4, scale: 1, offset: 0 },
  f64: { bytes: 8, scale: 1, offset: 0 },
};

/** "cf32_le" -> {code, complex, comp, bytes (per component), sampleBytes, le, scale, offset}. `scale` may be overridden
 *  (an SDRangel 24-bit .sdriq stores 24-bit values in int32 words: ci32_le with scale 2^23). */
function parseDatatype(code, scaleOverride) {
  const m = /^([cr])([fiu])(8|16|24|32|64)(?:_(le|be))?$/.exec(String(code).trim().toLowerCase());
  if (!m) throw new Error(`unsupported datatype ${JSON.stringify(code)}`);
  const [, cr, kind, bits, endian] = m;
  const comp = (kind === 'f' ? 'f' : kind === 'u' ? 'u' : 'i') + bits;
  const spec = COMPONENTS[comp];
  if (!spec || (kind === 'f' && bits !== '32' && bits !== '64') || (kind === 'u' && bits !== '8')) {
    throw new Error(`unsupported datatype ${JSON.stringify(code)}`);
  }
  if (spec.bytes > 1 && !endian) throw new Error(`datatype ${code} needs an _le / _be suffix`);
  const complex = cr === 'c';
  return {
    code: `${cr}${kind}${bits}${spec.bytes > 1 ? '_' + endian : ''}`,
    complex,
    comp,
    bytes: spec.bytes,
    sampleBytes: spec.bytes * (complex ? 2 : 1),
    le: endian !== 'be',
    scale: scaleOverride || spec.scale,
    offset: spec.offset,
  };
}

/** Decodes `count` samples from `buf` (a Uint8Array holding whole samples) into interleaved I/Q floats in `out`
 *  (Float32Array of length >= 2 * count). Real datatypes get Q = 0. */
function decode(dt, buf, count, out) {
  const n = count * (dt.complex ? 2 : 1); // components
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const inv = 1 / dt.scale;
  const off = dt.offset;
  const le = dt.le;
  const comps = dt.complex ? out : new Float32Array(n);
  // Little-endian typed-array fast paths (this host is little-endian; the reader allocates aligned buffers).
  if (le && buf.byteOffset % dt.bytes === 0) {
    if (dt.comp === 'f32') { comps.set(new Float32Array(buf.buffer, buf.byteOffset, n)); return finish(dt, comps, n, out); }
    if (dt.comp === 'i16') {
      const src = new Int16Array(buf.buffer, buf.byteOffset, n);
      for (let i = 0; i < n; i++) comps[i] = src[i] * inv;
      return finish(dt, comps, n, out);
    }
  }
  switch (dt.comp) {
    case 'u8': for (let i = 0; i < n; i++) comps[i] = (buf[i] - off) * inv; break;
    case 'i8': for (let i = 0; i < n; i++) comps[i] = ((buf[i] << 24) >> 24) * inv; break;
    case 'i16': for (let i = 0; i < n; i++) comps[i] = view.getInt16(2 * i, le) * inv; break;
    case 'i32': for (let i = 0; i < n; i++) comps[i] = view.getInt32(4 * i, le) * inv; break;
    case 'f32': for (let i = 0; i < n; i++) comps[i] = view.getFloat32(4 * i, le); break;
    case 'f64': for (let i = 0; i < n; i++) comps[i] = view.getFloat64(8 * i, le); break;
    case 'i24':
      for (let i = 0; i < n; i++) {
        const b = 3 * i;
        const v = le ? buf[b] | (buf[b + 1] << 8) | (buf[b + 2] << 16) : (buf[b] << 16) | (buf[b + 1] << 8) | buf[b + 2];
        comps[i] = ((v << 8) >> 8) * inv;
      }
      break;
    default: throw new Error(`no decoder for ${dt.comp}`);
  }
  return finish(dt, comps, n, out);
}

function finish(dt, comps, n, out) {
  if (!dt.complex) {
    for (let i = n - 1; i >= 0; i--) { out[2 * i] = comps[i]; out[2 * i + 1] = 0; }
  }
  return out;
}

module.exports = { parseDatatype, decode };
