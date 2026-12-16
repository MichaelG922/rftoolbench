'use strict';
// Audio monitor DSP: a time x frequency box -> FM / AM / USB / LSB audio at ~48 kHz, computed in chunks that can be made in any
// order on any thread and still join without a seam. Every stage is a pure function of "give me samples [a, a + n)" of the stage
// before it, the same way the extraction channelizer works:
//
//   recording --mix to the box centre + FIR decimate by q in stages (channelize.cascadeBlock)--> complex baseband at r1 = fs / q
//             --box filter (FIR low-pass, cutoff bandwidth / 2)--> the box's band alone
//             --demodulate--> real audio at r1 (FM: phase step; AM: magnitude; USB / LSB: shift the box edge to 0 Hz, real part)
//             --polyphase resample r1 -> ~48 kHz (channelize.resampleBlock)--> audio
//
// Levels are left raw (FM: frequency deviation as a fraction of half the box width; AM: magnitude in full scale): the webview's
// SignalMath.audioPost removes DC and applies a slow AGC across chunks.

const { decimationFactor, smoothFactor, decimationStages, cascadeBlock, resamplingFilter, resampleRatio, lowpass, hamming } = require('./channelize');

const AUDIO_RATE = 48000;
const MODES = ['fm', 'am', 'usb', 'lsb'];
const MIN_CHANNEL_RATE = 12000; // keep the decimated rate above this, so the resampler has room and narrow boxes still work

const filters = new Map(); // cache: building a long filter for every chunk would cost more than the chunk
function cached(key, make) {
  let f = filters.get(key);
  if (!f) { f = make(); filters.set(key, f); if (filters.size > 64) filters.delete(filters.keys().next().value); }
  return f;
}

/** The demodulation of box `req` {t0, t1, f0, f1 (Hz relative to the centre), mode} of recording `desc`: sample window, rates and
 *  lengths. Throws on a box that holds nothing. */
function audioPlan(desc, req) {
  const fs = desc.sampleRate;
  if (!MODES.includes(req.mode)) throw new Error(`unknown demodulation ${req.mode}`);
  const dur = desc.sampleCount / fs;
  const t0 = Math.max(0, Math.min(req.t0, dur)), t1 = Math.max(t0, Math.min(req.t1, dur));
  const f0 = Math.max(-fs / 2, req.f0), f1 = Math.min(fs / 2, req.f1);
  const bw = f1 - f0;
  if (!(bw > 0)) throw new Error('the box has no bandwidth');
  const start = Math.round(t0 * fs), count = Math.round(t1 * fs) - start;
  if (count <= 0) throw new Error('the box holds no samples');
  // FM / AM work on the box centred at 0 Hz (content within ±bw / 2); SSB moves an edge to 0 Hz, so its audio reaches bw and the
  // rate must clear 2 bw, or the upper audio folds back into the band
  const ssb = req.mode === 'usb' || req.mode === 'lsb';
  if (!Number.isFinite(req.t0) || !Number.isFinite(req.t1)) throw new Error('the box has no time span');
  // a factor that splits into stages (decimationStages), so high-rate recordings still play in real time
  const q = smoothFactor(decimationFactor(fs, Math.max(bw * (ssb ? 2.5 : 1.25), MIN_CHANNEL_RATE)));
  const r1 = fs / q;
  const { up, down } = resampleRatio(r1, AUDIO_RATE);
  const nDec = Math.ceil(count / q);
  return {
    mode: req.mode, fs, t0: start / fs, start, count, q, r1, bw, offset: (f0 + f1) / 2, up, down,
    rate: (r1 * up) / down, nDec, nAudio: Math.floor((nDec * up) / down),
  };
}

/** The box filter at r1: a Hamming-windowed sinc with cutoff bw / 2, or none when the decimator already cuts there. */
function boxFilter(p) {
  const cut = p.bw / p.r1; // as a fraction of Nyquist (r1 / 2): (bw / 2) / (r1 / 2)
  if (cut >= 0.95) return { h: Float64Array.of(1), half: 0 };
  return cached(`box:${cut.toFixed(6)}`, () => {
    const half = Math.min(512, Math.ceil(4 / cut));
    return { h: lowpass(2 * half + 1, cut, hamming), half };
  });
}

/** Complex baseband samples [a, a + n) of the box (after the box filter), interleaved Float64. readWindow(start, n) reads
 *  recording samples relative to the box start (interleaved I/Q, zeros outside the recording). */
function channel(readWindow, p, a, n) {
  const stages = cached(`dec:${p.q}`, () => decimationStages(p.q));
  const bf = boxFilter(p), h = bf.half;
  const d = cascadeBlock(readWindow, p.count, a - h, a + n + h, stages, p.offset, p.fs);
  if (!h) return Float64Array.from(d);
  const out = new Float64Array(2 * n), taps = bf.h;
  for (let k = 0; k < n; k++) {
    let yr = 0, yi = 0;
    for (let j = 0; j < taps.length; j++) { const o = 2 * (k + j); yr += taps[j] * d[o]; yi += taps[j] * d[o + 1]; }
    out[2 * k] = yr; out[2 * k + 1] = yi;
  }
  return out;
}

/** Demodulated (real) samples [a, a + n) at r1, interleaved with zero imaginary parts (the resampler's input shape). */
function demodulated(readWindow, p, a, n) {
  const out = new Float32Array(2 * n);
  if (p.mode === 'fm') {
    const c = channel(readWindow, p, a - 1, n + 1), scale = p.r1 / (Math.PI * p.bw); // phase step -> Hz / (bw / 2)
    for (let k = 0; k < n; k++) {
      const xr = c[2 * k + 2], xi = c[2 * k + 3], yr = c[2 * k], yi = c[2 * k + 1];
      const pw = xr * xr + xi * xi;
      out[2 * k] = pw > 0 && yr * yr + yi * yi > 0 ? Math.atan2(xi * yr - xr * yi, xr * yr + xi * yi) * scale : 0;
    }
    return out;
  }
  const c = channel(readWindow, p, a, n);
  if (p.mode === 'am') {
    for (let k = 0; k < n; k++) out[2 * k] = Math.hypot(c[2 * k], c[2 * k + 1]);
    return out;
  }
  // SSB: move the box's lower (USB) or upper (LSB) edge to 0 Hz; the real part is the audio. The phase is taken from the absolute
  // sample index, so chunks agree with each other.
  const w = ((p.mode === 'usb' ? 1 : -1) * Math.PI * p.bw) / p.r1;
  for (let k = 0; k < n; k++) {
    const ph = (w * (a + k)) % (2 * Math.PI);
    out[2 * k] = c[2 * k] * Math.cos(ph) - c[2 * k + 1] * Math.sin(ph);
  }
  return out;
}

/** Audio samples [m0, m1) of plan `p` (Float32Array, at p.rate). readWindow as for channel(). */
function audioChunk(readWindow, p, m0, m1) {
  m1 = Math.min(m1, p.nAudio);
  if (m1 <= m0) return new Float32Array(0);
  const rf = cached(`rs:${p.up}:${p.down}`, () => resamplingFilter(p.up, p.down));
  const { h, half } = rf, taps = h.length;
  const ja = Math.ceil((m0 * p.down - half) / p.up), jb = Math.floor(((m1 - 1) * p.down + half) / p.up) + 1;
  const x = demodulated(readWindow, p, ja, jb - ja);
  for (let j = ja; j < jb; j++) if (j < 0 || j >= p.nDec) x[2 * (j - ja)] = 0;
  const out = new Float32Array(m1 - m0);
  for (let m = m0; m < m1; m++) { // polyphase: as channelize.resampleBlock, on the real part only
    const pos = m * p.down + half;
    let j = Math.floor(pos / p.up), phase = pos - j * p.up, y = 0;
    for (; phase < taps; phase += p.up, j--) y += h[phase] * x[2 * (j - ja)];
    out[m - m0] = y;
  }
  return out;
}

module.exports = { audioPlan, audioChunk, demodulated, AUDIO_RATE, MODES };
