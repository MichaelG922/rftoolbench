'use strict';
// Comparing two recordings: how their times and frequencies line up. A recording (b) is placed on another's (a) time axis by,
// in order: an offset given by hand; b being an extraction of a (or a of b: the extraction records where in its source it
// started, 'rftoolbench:source'); both carrying an absolute start time (core:datetime); else both starting together.
// Frequencies are absolute (each recording's centre + offset), so a decimated, shifted copy lands where it came from.

const path = require('path');

/** An ISO 8601 time -> [whole seconds since 1970, fraction of a second (every digit kept)]; null if unreadable. Kept apart:
 *  as one double, a time near 2026 keeps only about 0.2 us. */
function isoParts(s) {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(String(s || '').trim());
  if (!m) return null;
  const whole = Date.parse(`${m[1]}${m[3] ? m[3].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2') : 'Z'}`);
  return Number.isFinite(whole) ? [whole / 1000, m[2] ? +`0${m[2]}` : 0] : null;
}
function isoSeconds(s) { const p = isoParts(s); return p && p[0] + p[1]; }
/** b - a in seconds, from two ISO times, without losing their fractions; null if either is unreadable. */
function secondsBetween(a, b) {
  const pa = isoParts(a), pb = isoParts(b);
  return pa && pb ? (pb[0] - pa[0]) + (pb[1] - pa[1]) : null;
}

/** [low, high] absolute Hz that a recording covers (a centre of null counts as 0: baseband). */
function band(desc) {
  const fc = desc.centerFreq || 0, h = desc.sampleRate / 2;
  return [fc - h, fc + h];
}
const duration = (desc) => desc.sampleCount / desc.sampleRate;
const fold = (n) => (process.platform === 'win32' || process.platform === 'darwin' ? n.toLowerCase() : n);
const names = (desc) => [desc.dataPath, desc.metaPath].filter(Boolean).map((p) => fold(path.basename(p)));
/** Whether `origin` (an extraction's rftoolbench:source) names recording `src`: its file name, and where recorded, its member,
 *  sample rate and length (so a different file of the same name elsewhere does not count). */
function isSource(origin, src) {
  if (!origin || !names(src).includes(fold(String(origin.file)))) return false;
  if (origin.member !== undefined && (origin.member || null) !== (src.member || null)) return false;
  if (origin.sample_rate_hz !== undefined && Math.abs(origin.sample_rate_hz - src.sampleRate) > 1e-6 * src.sampleRate) return false;
  if (origin.sample_count !== undefined && origin.sample_count !== src.sampleCount) return false;
  return true;
}
/** Where `desc` starts in `src` (s) if it was extracted from it, directly or through extractions of extractions (each found
 *  beside the one made from it; at most 8 steps): null otherwise. `describe` reads a recording's description (formats.describe). */
function extractedFrom(desc, src, describe) {
  let d = desc, off = 0;
  for (let hop = 0; hop < 8 && d && d.origin; hop++) {
    off += d.origin.offset_s;
    if (isSource(d.origin, src)) return off;
    if (!describe) return null;
    const next = path.join(path.dirname(d.dataPath), d.origin.file);
    try { d = describe(next, d.origin.member); } catch { return null; }
  }
  return null;
}

/** b on a's time axis (`describe(path, member)`, if given, follows chains of extractions): {offset (a's time at which b starts, s), by ('manual' | 'extraction' | 'datetime' | 'start'),
 *  time: [t0, t1] (a's time both cover) or null, freq: [lo, hi] (absolute Hz both cover) or null, notes: [text]}. */
function align(a, b, { offset = null, describe = null } = {}) {
  const notes = [];
  let by, off;
  const ab = extractedFrom(b, a, describe), ba = ab === null ? extractedFrom(a, b, describe) : null;
  const between = secondsBetween(a.datetime, b.datetime);
  if (Number.isFinite(offset)) { by = 'manual'; off = offset; }
  else if (ab !== null) { by = 'extraction'; off = ab; }
  else if (ba !== null) { by = 'extraction'; off = -ba; }
  else if (between !== null) { by = 'datetime'; off = between; }
  else { by = 'start'; off = 0; notes.push('no shared time reference: lined up at their starts (set an offset if they do not start together)'); }
  const t0 = Math.max(0, off), t1 = Math.min(duration(a), off + duration(b));
  const time = t1 > t0 ? [t0, t1] : null;
  if (!time) notes.push(`they do not overlap in time: ${path.basename(b.dataPath)} covers ${fmtS(off)} to ${fmtS(off + duration(b))} of this recording's ${fmtS(duration(a))}`);
  const [alo, ahi] = band(a), [blo, bhi] = band(b);
  const freq = Math.min(ahi, bhi) > Math.max(alo, blo) ? [Math.max(alo, blo), Math.min(ahi, bhi)] : null;
  if (!freq) notes.push(`they do not overlap in frequency: ${fmtHz(blo)} to ${fmtHz(bhi)} against ${fmtHz(alo)} to ${fmtHz(ahi)}`);
  if ((a.centerFreq == null) !== (b.centerFreq == null)) notes.push('one recording has no centre frequency: taken as 0 Hz (baseband)');
  return { offset: off, by, time, freq, notes };
}

/** a's time -> b's (s); null when b holds nothing there. */
function toOther(al, b, t) {
  const tb = t - al.offset;
  return tb >= 0 && tb <= duration(b) ? tb : null;
}

/** The request for b's spectrum matching a's: a's view [f0, f1] (offsets from a's centre) as b's offsets, clipped to b's band,
 *  and an FFT size giving about a's bin width (so levels per bin compare). null when b covers none of the view. */
function otherSpectrumRequest(a, b, req, binHz, maxFft = 262144) {
  const fa = a.centerFreq || 0, fb = b.centerFreq || 0, h = b.sampleRate / 2;
  const f0 = Math.max(-h, req.f0 + fa - fb), f1 = Math.min(h, req.f1 + fa - fb);
  if (!(f1 > f0)) return null;
  // no larger than the FFT size setting allows, nor than the recording holds (a narrow, short extraction against a zoomed view
  // of a wide one would otherwise ask for millions of points)
  const cap = Math.min(maxFft, 2 ** Math.floor(Math.log2(Math.max(16, b.sampleCount))));
  const n = Math.min(2 ** Math.round(Math.log2(Math.max(16, b.sampleRate / binHz))), 2 ** Math.floor(Math.log2(Math.max(16, cap))));
  return { f0, f1, fftSize: n };
}

function fmtS(s) { return `${+s.toFixed(6)} s`; }
function fmtHz(f) {
  const a = Math.abs(f);
  return a >= 1e9 ? `${+(f / 1e9).toFixed(6)} GHz` : a >= 1e6 ? `${+(f / 1e6).toFixed(6)} MHz` : a >= 1e3 ? `${+(f / 1e3).toFixed(3)} kHz` : `${+f.toFixed(1)} Hz`;
}

module.exports = { align, toOther, band, otherSpectrumRequest, isoSeconds, secondsBetween };
