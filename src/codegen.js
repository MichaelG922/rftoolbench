'use strict';
// "Copy as code": the selected box as a snippet that loads exactly its samples, for Python / NumPy, C and MATLAB / Octave. The
// snippet reads the file as the viewer does (src/iq/datatypes.js): the same byte offset, sample format and scaling (integers to
// full scale), then (optionally) mixes the box centre to 0 Hz. Comments carry the rates and the box's frequency span.

const path = require('path');

const LANGS = { python: 'Python / NumPy', c: 'C', matlab: 'MATLAB / Octave' };

/** The box {t0, t1 (s), f0, f1 (Hz from the centre)} of recording `desc` as samples -> {start, count, offset (bytes), centre,
 *  bandwidth, mix (Hz to shift down so the box centre is at 0 Hz)}. Throws if the box holds no samples. */
function boxSamples(desc, box) {
  const fs = desc.sampleRate;
  if (!(fs > 0) || !desc.datatype) throw new Error('the recording needs a sample rate and format first (Metadata…)');
  if (![box.t0, box.t1, box.f0, box.f1].every(Number.isFinite)) throw new Error('the box has no finite edges');
  // rounded as extraction, Listen and Time / IQ do (an edge on a sample boundary must not gain a sample)
  const [t0, t1] = box.t0 <= box.t1 ? [box.t0, box.t1] : [box.t1, box.t0], [f0, f1] = box.f0 <= box.f1 ? [box.f0, box.f1] : [box.f1, box.f0];
  const start = Math.max(0, Math.round(t0 * fs)), end = Math.min(desc.sampleCount, Math.round(t1 * fs));
  if (!(end > start)) throw new Error('the box holds no samples');
  const mix = (f0 + f1) / 2;
  return {
    start, count: end - start, offset: desc.dataOffset + start * desc.datatype.sampleBytes,
    centre: desc.centerFreq + mix, bandwidth: f1 - f0, mix,
  };
}

const num = (x) => (Number.isInteger(x) ? String(x) : Number(x.toPrecision(12)).toString());
const hz = (x) => {
  const a = Math.abs(x);
  const [u, d] = a >= 1e9 ? ['GHz', 1e9] : a >= 1e6 ? ['MHz', 1e6] : a >= 1e3 ? ['kHz', 1e3] : ['Hz', 1];
  return `${Number((x / d).toFixed(6))} ${u}`;
};

/** Python string literal (JSON's escapes are valid Python). */
const pyStr = (s) => JSON.stringify(s);
/** C string literal: printable ASCII as is, everything else as octal escapes of its UTF-8 bytes. */
function cStr(s) {
  let out = '"';
  for (const b of Buffer.from(s, 'utf8')) {
    if (b === 0x22 || b === 0x5c) out += '\\' + String.fromCharCode(b);
    else if (b >= 0x20 && b < 0x7f && b !== 0x3f) out += String.fromCharCode(b); // '?' escaped: no trigraphs
    else out += '\\' + b.toString(8).padStart(3, '0');
  }
  return out + '"';
}
/** MATLAB char literal: single quotes doubled. */
const mStr = (s) => {
  const parts = String(s).split(/([\x00-\x1f\x7f])/).filter((p) => p !== '');
  const lit = parts.map((p) => (/^[\x00-\x1f\x7f]$/.test(p) ? `char(${p.charCodeAt(0)})` : `'${p.replace(/'/g, "''")}'`));
  return lit.length === 1 ? lit[0] : `[${lit.join(' ')}]`;
};

/** Text for a line comment: control and line-separator characters (which would end the comment and turn the rest of a crafted
 *  file or array name into code) and non-ASCII shown as \u escapes. */
const commentSafe = (s) => String(s).replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.codePointAt(0).toString(16).padStart(4, '0')}`);

function header(desc, b, lead) {
  const fs = desc.sampleRate;
  const lines = [
    `${path.basename(desc.dataPath)}${desc.member ? ` (array ${desc.member})` : ''}: ${desc.datatype.code}, ${hz(fs).replace('Hz', 'sps')}`,
    `box: samples ${b.start}..${b.start + b.count - 1} (${num(b.start / fs)} s to ${num((b.start + b.count) / fs)} s, ${b.count} samples)`,
    `     ${hz(b.centre - b.bandwidth / 2)} to ${hz(b.centre + b.bandwidth / 2)} (centre ${hz(b.centre)}, ${hz(b.bandwidth)} wide)`,
  ];
  return lines.map((l) => `${lead} ${commentSafe(l)}`).join('\n');
}

// ---- Python ----
function python(desc, box) {
  const b = boxSamples(desc, box), dt = desc.datatype, fs = desc.sampleRate, file = pyStr(desc.dataPath);
  const out = ['import numpy as np', '', header(desc, b, '#'), `fs = ${num(fs)}`];
  // NumPy files too: the array's bytes are read at their offset in the file (works for a cut-short .npy and an .npz member alike)
  const order = dt.le ? '<' : '>';
  if (dt.comp === 'i24') {
    out.push(
      `raw = np.fromfile(${file}, dtype=np.uint8, count=${b.count * dt.sampleBytes}, offset=${b.offset}).reshape(-1, 3).astype(np.int32)`,
      dt.le ? 'v = raw[:, 0] | (raw[:, 1] << 8) | (raw[:, 2] << 16)  # packed 24-bit little-endian'
        : 'v = (raw[:, 0] << 16) | (raw[:, 1] << 8) | raw[:, 2]  # packed 24-bit big-endian',
      'v = np.where(v >= 1 << 23, v - (1 << 24), v) / 8388608.0',
      dt.complex ? 'x = v[0::2] + 1j * v[1::2]' : 'x = v',
    );
  } else {
    const npt = { u8: 'u1', i8: 'i1', i16: 'i2', i32: 'i4', f32: 'f4', f64: 'f8' }[dt.comp];
    const single = dt.bytes === 1 ? '' : order;
    if (dt.complex && (dt.comp === 'f32' || dt.comp === 'f64')) {
      out.push(`x = np.fromfile(${file}, dtype="${order}c${dt.bytes * 2}", count=${b.count}, offset=${b.offset})`);
    } else {
      const n = b.count * (dt.complex ? 2 : 1);
      out.push(`raw = np.fromfile(${file}, dtype="${single}${npt}", count=${n}, offset=${b.offset}).astype(np.float64)`);
      const scaled = `${dt.offset ? `(raw - ${num(dt.offset)})` : 'raw'}${dt.scale !== 1 ? ` / ${num(dt.scale)}` : ''}`;
      if (scaled !== 'raw') out.push(`raw = ${scaled}  # to full scale, as the viewer shows it`);
      out.push(dt.complex ? 'x = raw[0::2] + 1j * raw[1::2]' : 'x = raw');
    }
  }
  if (b.mix) {
    out.push('', `# move the box centre (${hz(b.mix)} from the recording centre) to 0 Hz; then low-pass to +/-${hz(b.bandwidth / 2)} as needed`,
      `x = x * np.exp(-2j * np.pi * ${num(b.mix)} / fs * np.arange(${b.start}, ${b.start + b.count}))`);
  }
  return out.join('\n') + '\n';
}

// ---- C ----
function c(desc, box) {
  const b = boxSamples(desc, box), dt = desc.datatype, fs = desc.sampleRate;
  const comps = b.count * (dt.complex ? 2 : 1);
  const ctype = { u8: 'uint8_t', i8: 'int8_t', i16: 'int16_t', i24: 'uint8_t', i32: 'int32_t', f32: 'float', f64: 'double' }[dt.comp];
  const out = [
    '#define _POSIX_C_SOURCE 200809L /* fseeko */', '#define _FILE_OFFSET_BITS 64', '#include <complex.h>', '#include <stdint.h>', '#include <stdio.h>', '#include <stdlib.h>', '',
    header(desc, b, '//'),
    `// The box as ${b.count} complex samples at full scale (integers scaled as the viewer shows them).`,
    `static float complex *load_box(void) {`,
    `    const double fs = ${num(fs)};`,
    `    const long long offset = ${b.offset}LL; /* bytes */`,
    `    const size_t count = ${b.count};`,
    `    FILE *f = fopen(${cStr(desc.dataPath)}, "rb");`,
    '    if (!f) return NULL;',
    '#ifdef _WIN32 /* MinGW; MSVC has no C99 complex types */',
    '    if (_fseeki64(f, offset, SEEK_SET) != 0) { fclose(f); return NULL; }',
    '#else',
    '    if (fseeko(f, (off_t)offset, SEEK_SET) != 0) { fclose(f); return NULL; }',
    '#endif',
    `    size_t ncomp = ${comps};`,
    dt.comp === 'i24' ? '    uint8_t *raw = malloc(ncomp * 3);' : `    ${ctype} *raw = malloc(ncomp * sizeof *raw);`,
    '    float complex *x = malloc(count * sizeof *x);',
    `    if (!raw || !x || fread(raw, ${dt.comp === 'i24' ? '3' : 'sizeof *raw'}, ncomp, f) != ncomp) { fclose(f); free(raw); free(x); return NULL; }`,
    '    fclose(f);',
  ];
  if (!dt.le && dt.bytes > 1 && dt.comp !== 'i24') out.push(`    /* big-endian data: swap the bytes of each ${dt.bytes}-byte component on a little-endian machine */`,
    `    for (size_t i = 0; i < ncomp; i++) { uint8_t *p = (uint8_t *)&raw[i]; for (int a = 0, z = ${dt.bytes - 1}; a < z; a++, z--) { uint8_t t = p[a]; p[a] = p[z]; p[z] = t; } }`);
  const val = (i) => (dt.comp === 'i24'
    ? `(double)(((int32_t)((uint32_t)raw[3 * (${i}) + ${dt.le ? 0 : 2}] << 8 | (uint32_t)raw[3 * (${i}) + 1] << 16 | (uint32_t)raw[3 * (${i}) + ${dt.le ? 2 : 0}] << 24)) >> 8)`
    : `(double)raw[${i}]`);
  const scale = (e) => `${dt.offset ? `(${e} - ${num(dt.offset)})` : e}${dt.scale !== 1 ? ` / ${num(dt.scale)}` : ''}`;
  out.push(dt.complex
    ? `    for (size_t k = 0; k < count; k++) x[k] = (float)(${scale(val('2 * k'))}) + I * (float)(${scale(val('2 * k + 1'))});`
    : `    for (size_t k = 0; k < count; k++) x[k] = (float)(${scale(val('k'))});`);
  out.push('    free(raw);');
  if (b.mix) {
    out.push(`    /* move the box centre (${hz(b.mix)} from the recording centre) to 0 Hz; then low-pass to +/-${hz(b.bandwidth / 2)} as needed */`,
      `    for (size_t k = 0; k < count; k++) { double ph = -2.0 * 3.14159265358979323846 * ${num(b.mix)} / fs * (double)(${b.start}LL + (long long)k); x[k] *= (float complex)(cos(ph) + I * sin(ph)); }`);
    out.splice(out.indexOf('#include <stdint.h>'), 0, '#include <math.h>');
  } else out.push('    (void)fs;');
  out.push('    return x;', '}');
  return out.join('\n') + '\n';
}

// ---- MATLAB / Octave ----
function matlab(desc, box) {
  const b = boxSamples(desc, box), dt = desc.datatype, fs = desc.sampleRate;
  const prec = { u8: 'uint8', i8: 'int8', i16: 'int16', i32: 'int32', f32: 'float32', f64: 'float64' }[dt.comp];
  const out = [
    header(desc, b, '%'),
    `fs = ${num(fs)};`,
    `fid = fopen(${mStr(desc.dataPath)}, 'r', '${dt.le ? 'ieee-le' : 'ieee-be'}');`,
    "if fid < 0, error('cannot open the recording'); end",
    `fseek(fid, ${b.offset}, 'bof');`,
    ...(dt.comp === 'i24' ? [ // packed 3-byte integers, assembled by hand (Octave's fread has no 24-bit precision)
      `b = fread(fid, [3, ${b.count * (dt.complex ? 2 : 1)}], 'uint8=>double');`,
      `v = ${dt.le ? 'b(1, :) + 256 * b(2, :) + 65536 * b(3, :)' : '65536 * b(1, :) + 256 * b(2, :) + b(3, :)'};`,
      'v = v - (v >= 2^23) * 2^24;',
      dt.complex ? 'raw = reshape(v, 2, []);' : 'raw = v;',
    ] : [dt.complex ? `raw = fread(fid, [2, ${b.count}], '${prec}=>double');` : `raw = fread(fid, [1, ${b.count}], '${prec}=>double');`]),
    'fclose(fid);',
  ];
  const scaled = `${dt.offset ? `(raw - ${num(dt.offset)})` : 'raw'}${dt.scale !== 1 ? ` / ${num(dt.scale)}` : ''}`;
  if (scaled !== 'raw') out.push(`raw = ${scaled};  % to full scale, as the viewer shows it`);
  out.push(dt.complex ? 'x = complex(raw(1, :), raw(2, :)).\';' : 'x = raw.\';');
  if (b.mix) {
    out.push(`% move the box centre (${hz(b.mix)} from the recording centre) to 0 Hz; then low-pass to +/-${hz(b.bandwidth / 2)} as needed`,
      `x = x .* exp(-2i * pi * ${num(b.mix)} / fs * (${b.start}:${b.start + b.count - 1}).');`);
  }
  return out.join('\n') + '\n';
}

/** The snippet for `lang` (python, c, matlab). */
function snippet(desc, box, lang) {
  if (lang === 'python') return python(desc, box);
  if (lang === 'c') return c(desc, box);
  if (lang === 'matlab') return matlab(desc, box);
  throw new Error(`unknown language ${lang}`);
}

module.exports = { snippet, boxSamples, LANGS, cStr, pyStr, mStr };
