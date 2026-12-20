'use strict';
// Signal-identification maths for the Time / IQ window, on the band-limited baseband I/Q the host sends (analysis.timeDomain):
//   derived    amplitude, instantaneous frequency and unwrapped phase against time (Inspectrum-style views)
//   lineSpectrum  spectra of nonlinear transforms that turn hidden periodicities into spectral lines:
//                 |x|^2 -> the symbol rate of PSK / QAM / ASK; |d(freq)/dt| -> the symbol rate of FSK;
//                 x^2, x^4, x^8 -> a carrier line at 2, 4, 8 x the offset for BPSK, QPSK, 8PSK (the modulation order hint)
//   estimateSymbolRate  the strongest such line
//   eye        a 2-symbol-wide density image of a series folded at the symbol rate
//   ccdf       how often the instantaneous power exceeds its average by x dB (and the peak-to-average ratio)
// Pure functions of arrays: the webview loads this file as a script (window.SignalMath); the tests run it in a vm.
(function (root) {
  const TAU = 2 * Math.PI;

  /** In-place radix-2 complex FFT (Float64Arrays, length a power of two). */
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, ang = -TAU / size, wr0 = Math.cos(ang), wi0 = Math.sin(ang);
      for (let start = 0; start < n; start += size) {
        let wr = 1, wi = 0;
        for (let k = 0; k < half; k++) {
          const a = start + k, b = a + half;
          const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
          const t = wr * wr0 - wi * wi0; wi = wr * wi0 + wi * wr0; wr = t;
        }
      }
    }
  }

  const prevPow2 = (x) => 2 ** Math.floor(Math.log2(Math.max(1, x)));

  /** iq {i, q, rate, t0} -> {amp, freq (Hz), phase (rad, unwrapped)}: Float32Arrays of the same length (freq[0] = freq[1]). */
  function derived(iq) {
    const { i: I, q: Q, rate } = iq, n = I.length;
    const amp = new Float32Array(n), freq = new Float32Array(n), phase = new Float32Array(n);
    let unwrapped = 0;
    for (let k = 0; k < n; k++) {
      amp[k] = Math.hypot(I[k], Q[k]);
      if (k === 0) { unwrapped = Math.atan2(Q[0], I[0]); phase[0] = unwrapped; continue; }
      // angle of x[k] conj(x[k-1]): the phase step, free of wrapping
      const d = Math.atan2(Q[k] * I[k - 1] - I[k] * Q[k - 1], I[k] * I[k - 1] + Q[k] * Q[k - 1]);
      unwrapped += d;
      phase[k] = unwrapped;
      freq[k] = (d * rate) / TAU;
    }
    if (n > 1) freq[0] = freq[1];
    return { amp, freq, phase };
  }

  const KINDS = {
    env: 'power envelope |x|²: symbol rate of PSK, QAM, ASK',
    fsk: 'frequency transitions |Δf|: symbol rate of FSK',
    x2: 'x²: carrier line at 2 × offset for BPSK',
    x4: 'x⁴: carrier line at 4 × offset for QPSK',
    x8: 'x⁸: carrier line at 8 × offset for 8PSK',
  };

  /** Spectrum of a transform of `iq` (kind: env | fsk | x2 | x4 | x8), averaged over segments of up to `maxFft` points with a Hann
   *  window and the mean removed (so DC does not swamp the lines). -> {kind, freqs: Float64Array (Hz, ascending), db: Float32Array,
   *  binHz, peak: {freq, db, prominence (dB over the median)} | null}. env / fsk are real, so only 0..rate/2 is returned and the
   *  lowest bins (below minHz, default 4 bins) are skipped for the peak; x^n are complex and cover -rate/2..rate/2. */
  function lineSpectrum(iq, kind, { maxFft = 65536, minHz = null, maxHz = null } = {}) {
    const { i: I, q: Q, rate } = iq, n = I.length;
    if (!KINDS[kind]) throw new Error(`unknown line spectrum ${kind}`);
    const re = new Float64Array(n), im = new Float64Array(n);
    if (kind === 'env') for (let k = 0; k < n; k++) re[k] = I[k] * I[k] + Q[k] * Q[k];
    else if (kind === 'fsk') {
      // the instantaneous frequency (Hz) as derived() gives it: the angle of x[k] conj(x[k-1]); then its steps
      const toHz = rate / TAU;
      let prev = 0;
      for (let k = 1; k < n; k++) {
        const f = Math.atan2(Q[k] * I[k - 1] - I[k] * Q[k - 1], I[k] * I[k - 1] + Q[k] * Q[k - 1]) * toHz;
        if (k > 1) re[k] = Math.abs(f - prev);
        prev = f;
      }
    } else {
      const p = +kind.slice(1);
      let peak = 1e-30;
      for (let k = 0; k < n; k++) {
        const m = Math.hypot(I[k], Q[k]), a = Math.atan2(Q[k], I[k]) * p, mp = m ** p;
        re[k] = mp * Math.cos(a); im[k] = mp * Math.sin(a);
        if (mp > peak) peak = mp;
      }
      for (let k = 0; k < n; k++) { re[k] /= peak; im[k] /= peak; } // keep x^8 of small signals in range
    }
    let mr = 0, mi = 0, ms = 0;
    for (let k = 0; k < n; k++) { mr += re[k]; mi += im[k]; ms += re[k] * re[k] + im[k] * im[k]; }
    mr /= n; mi /= n; ms /= n;
    let vr = 0;
    for (let k = 0; k < n; k++) { re[k] -= mr; im[k] -= mi; vr += re[k] * re[k] + im[k] * im[k]; }
    // a transform that is constant but for float rounding (the envelope of FM, |Δf| of a tone) has no lines, only rounding noise
    // (|Δf| is judged against the sample rate: frequency steps under 1e-4 of it are rounding, not transitions)
    const flat = kind === 'fsk' ? Math.sqrt(ms) < 1e-4 * rate : vr / n <= 1e-7 * Math.max(ms, 1e-30);

    // a window shorter than the largest FFT: all of it, zero-padded up to a power of two (cutting it down to one would throw
    // away up to half the symbols, and with them the line); a longer one: averaged segments
    const N = Math.max(16, Math.min(prevPow2(maxFft), n <= prevPow2(maxFft) ? 2 ** Math.ceil(Math.log2(Math.max(1, n))) : prevPow2(n)));
    const segs = Math.max(1, Math.floor(n / N));
    const acc = new Float64Array(N), sr = new Float64Array(N), si = new Float64Array(N);
    const w = new Float64Array(N);
    for (let k = 0; k < N; k++) w[k] = 0.5 - 0.5 * Math.cos((TAU * k) / N);
    for (let s = 0; s < segs; s++) {
      const o = segs === 1 ? Math.max(0, Math.floor((n - N) / 2)) : Math.floor((s * (n - N)) / Math.max(1, segs - 1));
      const len = Math.min(N, n), ww = len === N ? w : hann(len); // a short window: the taper over its own length
      for (let k = 0; k < N; k++) {
        const j = o + k;
        sr[k] = k < len ? re[j] * ww[k] : 0; si[k] = k < len ? im[j] * ww[k] : 0;
      }
      fft(sr, si);
      for (let k = 0; k < N; k++) acc[k] += sr[k] * sr[k] + si[k] * si[k];
    }
    const binHz = rate / N, real = kind === 'env' || kind === 'fsk';
    const count = real ? N / 2 + 1 : N;
    const freqs = new Float64Array(count), db = new Float32Array(count);
    for (let j = 0; j < count; j++) {
      const k = real ? j : (j + N / 2) % N; // complex: shift so frequencies ascend from -rate/2
      freqs[j] = real ? j * binHz : (j - N / 2) * binHz;
      db[j] = 10 * Math.log10(acc[k] / segs + 1e-30);
    }
    // the line: the strongest bin; for env / fsk the lowest local maximum within 6 dB of it instead, since a train of sharp
    // transitions puts nearly equal lines at every harmonic of the symbol rate and the fundamental is the one wanted
    const skip = real ? Math.max(4, Math.ceil((minHz || 0) / binHz)) : 0;
    const top = maxHz ? Math.min(count, Math.floor(maxHz / binHz) + 1) : count; // lines searched below maxHz only
    let best = -1;
    for (let j = skip; j < top; j++) if (best < 0 || db[j] > db[best]) best = j;
    const W = 16, buf = new Float64Array(W + 2);
    // the median of db over [a, b) (finite entries; at least W / 2 of them), by insertion into a small buffer
    const side = (a, b) => {
      let m = 0;
      for (let k = Math.max(skip, a), e = Math.min(count, b); k < e; k++) {
        const v = db[k];
        if (!Number.isFinite(v)) continue;
        let q = m++;
        while (q > 0 && buf[q - 1] > v) { buf[q] = buf[q - 1]; q--; }
        buf[q] = v;
      }
      return m >= W / 2 ? buf[m >> 1] : Infinity;
    };
    // a band edge (the box filter's, or the edge of noise mixed with a tone in |x|^2) is a step: one side well over the other.
    // A line stands over both.
    const stepLR = (j, l, r) => Number.isFinite(l) && Number.isFinite(r) && Math.abs(l - r) > 10 && db[j] - Math.min(l, r) < Math.abs(l - r) + 6;
    const isStep = (j) => stepLR(j, side(j - W - 2, j - 2), side(j + 3, j + W + 3));
    if (real && best >= 0) {
      for (let j = skip + 1; j < best; j++) {
        if (db[j] >= db[best] - 6 && db[j] >= db[j - 1] && db[j] >= db[j + 1]) { best = j; break; }
      }
    }
    let peak = null, fallback = false;
    const half = Math.max(32, count >> 6);
    if (real && best >= 0 && !flat && (db[best] - localMedian(db, best, half, 2, (k) => Number.isFinite(db[k]), skip) < 15 || isStep(best))) {
      const was = best;
      // the strongest bin is a broad hump, not a line (on / off keying's envelope: the data pattern piles up at low
      // frequencies): take the narrow line standing furthest over its surroundings, if one stands 15 dB clear (noise alone
      // puts a bin that far over its median about once in 10^9)
      // over the floor interpolated between its sides (a line on a slope), and at least 6 dB over each side (not a band edge)
      // each local maximum's standing, worked out once (the side medians are most of the cost)
      const stands = new Float64Array(top).fill(-Infinity);
      let line = -1, lineStand = -Infinity;
      for (let j = skip + 1; j < top - 1; j++) {
        if (!(db[j] >= db[j - 1] && db[j] >= db[j + 1])) continue;
        const l = side(j - W - 2, j - 2);
        if (db[j] - l < 6) continue; // not 6 dB over its left side: not a line, whatever the right
        const r = side(j + 3, j + W + 3);
        const st = db[j] - Math.max(l, r) < 6 || stepLR(j, l, r) ? -Infinity : db[j] - (l + r) / 2;
        stands[j] = st;
        if (st >= 15 && st > lineStand) { line = j; lineStand = st; }
      }
      if (line >= 0) {
        // the fundamental: the lowest line standing within 6 dB as clear
        for (let j = skip + 1; j < line; j++) if (stands[j] >= Math.max(15, lineStand - 6)) { line = j; break; }
        best = line;
        fallback = true;
      } else if (isStep(was)) best = -1; // only an edge: no line
    }
    if (best >= 0 && !flat) {
      const median = localMedian(db, best, half, 2, (k) => Number.isFinite(db[k]), skip);
      let delta = 0;
      if (best > 0 && best < count - 1) {
        const a = db[best - 1], b = db[best], c = db[best + 1], den = a - 2 * b + c;
        if (den < 0) delta = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
      }
      peak = Number.isFinite(median) ? { freq: freqs[best] + delta * binHz, db: db[best], prominence: db[best] - median, ...(fallback ? { fallback } : {}) } : null;
    }
    return { kind, freqs, db, binHz, peak, label: KINDS[kind] };
  }

  /** Whether a line at `freq` found in all of `iq` shows in each half of it too (a symbol rate does; a chance peak of noise
   *  does not land on the same bin twice): a local maximum within a bin and a half, 8 dB over its surroundings. */
  function repeats(iq, kind, freq, maxFft) {
    const n = iq.i.length, h = n >> 1;
    return [0, h].every((o) => {
      const part = { i: iq.i.slice(o, o + h), q: iq.q.slice(o, o + h), rate: iq.rate };
      const s = lineSpectrum(part, kind, { maxFft });
      const j = Math.round(freq / s.binHz);
      let top = -1;
      for (let k = Math.max(1, j - 1); k <= Math.min(s.db.length - 2, j + 1); k++) if (top < 0 || s.db[k] > s.db[top]) top = k;
      if (top < 0) return false;
      const med = localMedian(s.db, top, 16, 2, (k) => Number.isFinite(s.db[k]), 4);
      return s.db[top] - med >= 8;
    });
  }

  /** The symbol rate as the most prominent line of the env and fsk spectra. -> {rate, kind, prominence} or null when neither line
   *  stands at least `minProminence` dB over its spectrum's median (no periodic symbol structure found). */
  const plain = ({ rate, kind, prominence }) => ({ rate, kind, prominence });
  /** Broadcast FM's stereo pilot, 19 kHz (held to +-2 Hz): within 0.15 %. */
  const PILOT = 19e3, isPilot = (p) => Math.abs(p / PILOT - 1) < 0.0015;
  function estimateSymbolRate(iq, opts = {}) {
    const r = estimateRate(iq, opts);
    // A DC offset (a receiver's spike at the box's centre) added to a constant-envelope signal (FSK, GFSK) halves the rate
    // found or hides it: x + d has |x + d|^2 swinging with x's phase. Without it (x less the window's mean) the envelope is
    // flat again (balanced OOK / ASK less its mean is BPSK, flat too, with the same rate; AM voice is not, nor are an FM
    // tone's sidebands, which beat).
    // Taken only when it finds twice x's rate: not where x had none (any FM under an offset passes the flat-envelope test, and
    // FM voice or AFSK then finds lines; a stronger offset hides FSK's rate for good). (#17)
    const n = iq.i.length;
    if (n < 256 || !r || r.twoTones) return r;
    let mi = 0, mq = 0, pw = 0;
    for (let k = 0; k < n; k++) { mi += iq.i[k]; mq += iq.q[k]; pw += iq.i[k] * iq.i[k] + iq.q[k] * iq.q[k]; }
    mi /= n; mq /= n; pw /= n;
    if (!(mi * mi + mq * mq >= 0.1 * pw)) return r;
    const I = new Float32Array(n), Q = new Float32Array(n);
    let e1 = 0, e2 = 0;
    for (let k = 0; k < n; k++) { I[k] = iq.i[k] - mi; Q[k] = iq.q[k] - mq; const e = I[k] * I[k] + Q[k] * Q[k]; e1 += e; e2 += e * e; }
    e1 /= n; e2 /= n;
    if (!(e1 > 0 && e2 / (e1 * e1) - 1 <= 0.15)) return r; // the envelope's variance over its mean squared: flat
    const d = estimateRate({ ...iq, i: I, q: Q }, opts);
    if (d && r && Math.abs(d.rate / r.rate - 2) < 0.02) return { ...d, dcRemoved: true };
    return r;
  }
  function estimateRate(iq, { minProminence = 10, maxFft = 65536 } = {}) {
    if (iq.i.length < 256) return null; // too short for a spectrum line to mean anything
    // at most the middle 2^17 samples: plenty of symbols for any rate the window can show, and half the time of 2^18 (this runs
    // on the webview's thread)
    const MAX_IN = 1 << 17;
    if (iq.i.length > MAX_IN) {
      const o = (iq.i.length - MAX_IN) >> 1, cut = (a) => (a.subarray ? a.subarray(o, o + MAX_IN) : a.slice(o, o + MAX_IN));
      iq = { ...iq, i: cut(iq.i), q: cut(iq.q), n: MAX_IN };
    }
    const n = iq.i.length, found = [];
    // |x|^2 and Δf have twice the bandwidth of x: at an I/Q rate just over the signal's width (a tight box) the line at the
    // symbol rate would fold back to rate - Rs, so work at twice the rate
    // a signal filling little of a wide box: its band alone (the noise around it would swamp |Δf| and |x|^2)
    const pair = {};
    if (isTone(iq, pair)) return null;
    // the band, when it holds most of what is in the box (another signal beside it: neither narrowed to nor bounded by it)
    const found1 = signalBand(iq), band = found1 && !found1.fills && found1.share >= 0.7 ? found1 : null;
    // the signal's width: its band, or the box when it fills that (or nothing in it stands out: as flat as the box)
    // (filling the box, or nothing standing out: the band holding 99 % of the box's power. Not the box itself: a slow FSK at
    // high SNR fills a box with its skirts, which hold next to none of its power)
    // A measured band is no wider than the 99 % one either: at high SNR the skirts of rectangular FSK stand over the noise far
    // out (512 baud at +-4.5 kHz measured 32 kHz, against 12.7 kHz for 99 % of its power). The 99 % band runs wide when noise
    // holds much of the box's power, the measured one when the skirts do: the narrower of the two. (#18)
    const width = band ? Math.min(band.width, occupiedWidth(iq)) : (found1 === FILLS || found1 === null) && iq.bandwidth > 0 ? Math.min(iq.bandwidth, occupiedWidth(iq)) : null;
    const iqN = narrowToSignal(iq, band), iq2 = upsample2(iqN);
    // |Δf| at the window's own rate too, when that is already twice its box's: doubling it again oversamples the frequency,
    // and |Δf| between adjacent samples can then lose an FSK line to its noise (a box a little wider than the signal, cut to
    // twice the rate, gave 4x the rate from |x|^2 instead). Both are looked at, the better line kept: at the window's own rate
    // |Δf|'s lines at multiples of the rate fold (it is no linear transform), which can hide PSK's line where the doubled
    // window shows it. Not for a band narrowed out of a wide box: there the doubled window is what has served. (#24)
    const fskIn = iqN === iq && iq.bandwidth > 0 && iq.rate >= 2 * iq.bandwidth ? iqN : iq2;
    // a symbol rate is at most the signal's width (with room: a measured width runs short at low SNR), and at most the box's
    // (without one given, 80 % of the rate: the window's rate is a little over its box's width). Never the rate itself: the
    // interpolator leaves a trace of a line there.
    const boxHz = iq.bandwidth > 0 ? Math.min(iq.bandwidth, 0.95 * iq.rate) : 0.8 * iq.rate;
    const maxHz = Math.min(boxHz, band ? 1.5 * band.width + 2 * band.binHz : Infinity);
    // a spectrum's line, if it qualifies: at least 8 symbols in the window (fewer make a "line" out of the window's own
    // length), and standing clear or found again in each half of the window
    const qualifies = (s, x, kind) => s.peak && s.peak.prominence >= minProminence && (n * s.peak.freq) / iq.rate >= 8 && ((!s.peak.fallback && s.peak.prominence >= 15) || repeats(x, kind, s.peak.freq, 2 * maxFft));
    const spectra = {};
    for (const kind of ['env', 'fsk']) {
      const s = lineSpectrum(iq2, kind, { maxFft: 2 * maxFft, maxHz });
      let best = qualifies(s, iq2, kind) ? s.peak : null;
      if (kind === 'fsk' && fskIn !== iq2) {
        const s1 = spectra.fsk = lineSpectrum(fskIn, kind, { maxFft: 2 * maxFft, maxHz });
        // the better: a line standing on its own before one picked out of a hump-less spectrum, then the more prominent
        if (qualifies(s1, fskIn, kind) && (!best || (best.fallback && !s1.peak.fallback) || (!!best.fallback === !!s1.peak.fallback && s1.peak.prominence > best.prominence))) best = s1.peak;
      } else if (kind === 'fsk') spectra.fsk = s;
      if (best) found.push({ rate: best.freq, kind, prominence: best.prominence, fallback: !!best.fallback });
    }
    // analog FM (broadcast, with its stereo pilot; tones in its audio) is no symbol stream, but a steady tone in its
    // instantaneous frequency puts lines in |Δf| and, through the box filter, in |x|^2 (at its multiples, and from the audio
    // beside it): none is a symbol rate
    // no digital signal is more than 50 times as wide as its symbol rate (linear modulation is about (1 + rolloff) x it, FSK
    // the rate plus twice the deviation: wide paging FSK, 512 baud at +-4.5 kHz, is under 20): a slower line in a wide signal
    // is something else, as audio in analog FM turned into ripple by the box clipping it
    // (and its multiples go with it: harmonics of something that is no symbol rate, or of a rate whose sidelobes widened
    // the measured band, are no symbol rate either)
    if (width) {
      const slow = found.filter((l) => l.rate * 50 < width);
      for (let j = found.length - 1; j >= 0; j--) {
        const r = found[j].rate;
        if (slow.some((l) => { const k = Math.round(r / l.rate); return k >= 1 && Math.abs(r / l.rate - k) < 0.01 * k; })) found.splice(j, 1);
      }
    }
    // A tone within 8 times of a line found, either way, that is no whole multiple of it makes that line analog modulation
    // (the pilot, an audio tone): it goes, and a line under it of which it is a multiple stays (FSK's discriminator leaves
    // faint steady lines far above its rate, which can reject the rate's harmonic but not the rate); anything else goes too.
    // Whole multiples do not count: PSK's own transitions, swung the same way round the origin by a carrier offset, put lines
    // in the frequency at the symbol rate and its multiples. A far lower tone is slow wander.
    if (found.length) {
      const tones = modulationTones(iq2, maxHz);
      // a whole multiple of the rate, to 0.3 % (the rate itself included: BPSK with a carrier offset has a lone tone there)
      const harmonic = (p, r) => { const k = Math.round(p / r); return k >= 1 && Math.abs(p / r - k) < 0.003 * k; };
      // broadcast FM's stereo pilot (19 kHz, held to +-2 Hz) in the frequency: a broadcast FM station, whose lines are none of
      // them a symbol rate (the pilot's own, at the rate or half of it, escapes the rule above: a tone at the rate would be
      // BPSK's). A digital signal puts a tone there only at 19 or 38 kBd, rates not in use (19.2 kBd is 1 % away). (#17)
      // (A pilot standing alone: PSK's tones at its rate's multiples land near 19 kHz too, 1000 Bd's 19th.)
      if (tones.some((p) => isPilot(p) && !found.some((l) => Math.round(p / l.rate) >= 2 && harmonic(p, l.rate)))) return null;
      const analog = found.filter((l) => tones.some((p) => p >= l.rate / 8 && p <= 8 * l.rate && !harmonic(p, l.rate)));
      // what stays must be the rate under each line that went (a multiple of it): else the signal is analog throughout
      for (const l of analog) found.splice(found.indexOf(l), 1);
      if (analog.length && !found.every((l) => analog.every((a) => Math.round(a.rate / l.rate) >= 2 && harmonic(a.rate, l.rate)))) return null;
    }
    if (!found.length) return null;
    // a line that is the spectrum's own peak before one picked out of a hump-less spectrum (the fallback), then the more
    // prominent: a constant envelope's |x|^2 is flat but for filter ripple, which the fallback can take for a line
    found.sort((a, b) => a.fallback - b.fallback || b.prominence - a.prominence);
    // both lines found, one a whole multiple of the other: the lower is the symbol rate, the higher its harmonic (an FSK
    // burst's envelope, band-limited, can ripple at 4x its baud more prominently than its transitions show the baud itself)
    let pick = found[0];
    if (found.length === 2) {
      const [hi, lo] = found[0].rate > found[1].rate ? found : [found[1], found[0]], k = Math.round(hi.rate / lo.rate);
      if (k >= 2 && Math.abs(hi.rate / lo.rate - k) < 0.01 * k) pick = lo;
    }
    // the same from |x|^2 alone: FSK at a whole index (h = 1, 2, 3) has lines at its tones, which the box filter turns into
    // |x|^2 lines at 2, 3 or 4 times its rate, while its |Δf| line, at noise a box a little wider than the signal lets in, may
    // fall short of standing on its own. A line in |Δf| at that rate / k, clear of its surroundings and in both halves of the
    // window, is the rate: the lowest such line, |Δf| having lines at its multiples too. A lower one standing at least as clear
    // but not found again in each half leaves it open which is the rate: no change then. (PSK, QAM and OOK put no line in |Δf|
    // under their rate.) (#24)
    if (pick.kind === 'env' && !found.some((l) => l.kind === 'fsk')) {
      const sf = spectra.fsk, half = Math.max(32, sf.db.length >> 6), ok = (k) => Number.isFinite(sf.db[k]);
      let sub = null, doubt = -Infinity;
      for (let k = 4; k >= 2 && !sub; k--) {
        const f = pick.rate / k, c = Math.round(f / sf.binHz);
        if ((n * f) / iq.rate < 8 || c < 5 || c >= sf.db.length - 1) continue;
        let j = c;
        for (let q = c - 2; q <= c + 2; q++) if (sf.db[q] > sf.db[j]) j = q;
        if (!(sf.db[j] >= sf.db[j - 1] && sf.db[j] >= sf.db[j + 1])) continue;
        const prom = sf.db[j] - localMedian(sf.db, j, half, 2, ok, 4);
        if (!(prom >= 12)) continue;
        const a = sf.db[j - 1], b = sf.db[j], d = sf.db[j + 1], den = a - 2 * b + d;
        const freq = sf.freqs[j] + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - d)) / den)) : 0) * sf.binHz;
        if (repeats(fskIn, 'fsk', freq, 2 * maxFft)) sub = { rate: freq, kind: 'fsk', prominence: prom };
        else doubt = Math.max(doubt, prom);
      }
      if (sub && doubt < sub.prominence) pick = sub;
    }
    const r = plain(pick);
    // the frequency mostly one sine at half the rate (or at it): a 1010 preamble's, or an FM tone's (tone: its Hz). The window
    // cannot tell which: the rate stays, marked. (Random data spreads the frequency's variation over a continuum.) (#17)
    for (const hz of [r.rate / 2, r.rate]) {
      const t = sineIn(iqN, hz);
      if (t) { r.tone = t; break; }
    }
    // a rate of 19 or 38 kHz with no pilot tone seen (a box on FM's sidebands, without its carrier, sees the pilot only as the
    // spacing of their lines): marked as maybe the pilot's (#17)
    if (isPilot(r.rate) || isPilot(r.rate / 2)) r.pilot = true;
    // or two tones beating at the rate (pair.hz, from isTone)
    if (pair.hz && Math.abs((pair.hz[1] - pair.hz[0]) / r.rate - 1) < 0.01) r.twoTones = pair.hz; // Hz from the box's centre
    return r;
  }

  /** The median of a[k] for k within `half` of `at` (not counting `at` +- `gap`), over entries ok(k) accepts: the floor a peak is
   *  measured against. A median over the whole spectrum would sink with empty, out-of-band bins and make any bump look prominent. */
  /** The band around x's strongest part where its spectrum stands 6 dB over the noise (the median in-box bin of averaged
   *  spectra of up to 256 points): {centre, width, binHz, share} in Hz. FILLS when the signal fills most of the box (no noise to
   *  measure against); null when nothing stands out or the window is short. */
  const FILLS = { fills: true }; // signalBand: the signal fills most of the box
  /** The width holding all but 0.5 % of the box's power at either edge (iq.bandwidth, else the window), from the same averaged
   *  spectrum as signalBand. */
  function occupiedWidth(iq) {
    const n = iq.i.length, N = Math.min(256, prevPow2(n / 4));
    if (N < 32) return Infinity;
    const segs = Math.min(256, Math.floor(n / N)), acc = new Float64Array(N), re = new Float64Array(N), im = new Float64Array(N), w = hann(N);
    for (let s = 0; s < segs; s++) {
      const o = Math.floor((s * (n - N)) / Math.max(1, segs - 1));
      for (let k = 0; k < N; k++) { re[k] = iq.i[o + k] * w[k]; im[k] = iq.q[o + k] * w[k]; }
      fft(re, im);
      for (let k = 0; k < N; k++) acc[k] += re[k] * re[k] + im[k] * im[k];
    }
    const binHz = iq.rate / N, p = [];
    for (let j = 0; j < N; j++) if (!(iq.bandwidth > 0) || Math.abs((j - N / 2) * binHz) <= iq.bandwidth / 2) p.push(acc[(j + N / 2) % N]);
    const total = p.reduce((a, b) => a + b, 0);
    if (!(total > 0)) return Infinity;
    let lo = 0, hi = p.length - 1;
    for (let c = 0; lo < p.length && c + p[lo] <= 0.005 * total; lo++) c += p[lo];
    for (let c = 0; hi > lo && c + p[hi] <= 0.005 * total; hi--) c += p[hi];
    return (hi - lo + 1) * binHz;
  }

  function signalBand(iq) {
    const n = iq.i.length, N = Math.min(256, prevPow2(n / 4)); // at least four segments to average
    if (N < 32) return null;
    const segs = Math.min(256, Math.floor(n / N)), acc = new Float64Array(N), re = new Float64Array(N), im = new Float64Array(N), w = hann(N);
    for (let s = 0; s < segs; s++) {
      const o = Math.floor((s * (n - N)) / Math.max(1, segs - 1));
      for (let k = 0; k < N; k++) { re[k] = iq.i[o + k] * w[k]; im[k] = iq.q[o + k] * w[k]; }
      fft(re, im);
      for (let k = 0; k < N; k++) acc[k] += re[k] * re[k] + im[k] * im[k];
    }
    const p = Array.from({ length: N }, (_, j) => acc[(j + N / 2) % N]); // ascending frequency
    // the box's own bins (the window also holds the box filter's stopband either side, far quieter than any noise in the box)
    const inBox = (j) => !(iq.bandwidth > 0) || Math.abs((j - N / 2) * (iq.rate / N)) <= iq.bandwidth / 2;
    const box = p.filter((_, j) => inBox(j)).sort((a, b) => a - b);
    if (box.length < N / 16) return null;
    // the noise: the box's median bin, when the signal fills under half the box. When it fills more (a tight box) the median
    // is the signal itself, standing well over the box's quietest tenth (the signal's own skirts): nothing to narrow then.
    const floor = box[box.length >> 1];
    if (floor > 4 * box[Math.floor(0.1 * box.length)]) return FILLS;
    let top = 0;
    for (let j = 1; j < N; j++) if (p[j] > p[top]) top = j;
    if (!(p[top] > 4 * floor)) return null;
    let lo = top, hi = top;
    // the band: out from the strongest bin while it stands over the noise (gaps of up to 3 bins bridged: FSK's tones)
    for (let gap = 0, j = top - 1; j >= 0 && gap <= 3; j--) { if (p[j] > 4 * floor) { lo = j; gap = 0; } else gap++; }
    for (let gap = 0, j = top + 1; j < N && gap <= 3; j++) { if (p[j] > 4 * floor) { hi = j; gap = 0; } else gap++; }
    const binHz = iq.rate / N;
    // how much of what stands over the noise in the box lies in this band (another signal beside it: less)
    let inBand = 0, all = 0;
    for (let j = 0; j < N; j++) {
      if (!inBox(j)) continue;
      const e = Math.max(0, p[j] - floor);
      all += e;
      if (j >= lo && j <= hi) inBand += e;
    }
    return { centre: ((lo + hi) / 2 - N / 2) * binHz, width: (hi - lo + 1) * binHz, binHz, share: all > 0 ? inBand / all : 0 };
  }

  /** Whether x is an unmodulated carrier (and in pair.hz, two beating tones' Hz: see below): one fine-resolution line (a hann spectrum of up to 65536 points) holding over 80 % of
   *  the power that stands over the noise in the box. A tone has no symbol rate, but with noise beside it |x|^2 and Δf show
   *  the noise band's edges, as far from the tone as the box's edges are. */
  function isTone(iq, pair = {}) {
    const n = iq.i.length, N = Math.min(65536, prevPow2(n));
    if (N < 64) return false;
    const re = new Float64Array(N), im = new Float64Array(N), w = hann(N), o = (n - N) >> 1;
    for (let k = 0; k < N; k++) { re[k] = iq.i[o + k] * w[k]; im[k] = iq.q[o + k] * w[k]; }
    fft(re, im);
    const binHz = iq.rate / N, half = iq.bandwidth > 0 ? iq.bandwidth / 2 : iq.rate / 2;
    const p = [], f = [];
    for (let k = 0; k < N; k++) {
      const hz = (k < N / 2 ? k : k - N) * binHz;
      if (Math.abs(hz) <= half) { p.push(re[k] * re[k] + im[k] * im[k]); f.push(k); }
    }
    if (p.length < 32) return false;
    // a periodogram's noise bins are exponential: their mean is the median / ln 2
    const mu = Float64Array.from(p).sort()[p.length >> 1] / Math.LN2;
    let top = 0, excess = 0;
    for (let j = 0; j < p.length; j++) { excess += p[j] - mu; if (p[j] > p[top]) top = j; }
    if (!(excess > 0.5 * mu * Math.sqrt(p.length) * 4)) return false; // nothing clearly over the noise
    // (p is in the FFT's order, 0 Hz first and the negative frequencies at its end: a ring around 0 Hz)
    const L = p.length, ring = (j) => ((j % L) + L) % L;
    let line = 0;
    for (let j = Math.max(0, top - 4); j <= Math.min(L - 1, top + 4); j++) line += p[j] - mu;
    if (line >= 0.8 * excess) return true;
    for (let d = -4; d <= 4; d++) p[ring(top + d)] = 0; // (its leakage across 0 Hz too, before looking for a second line)
    // Or two lines (set in pair.hz, not counted as a carrier): a two-tone test (SSB's, 700 + 1900 Hz), whose beat makes a line
    // in |x|^2 that is no symbol rate (#17). But a 1010 preamble cut by a box to its middle pair of lines is two tones too,
    // beating at its rate: the estimate keeps the rate and says it may be the pair's beat.
    // The second must be a line too, clear of the first: 15 dB over the bins 6 away (a hann window's leakage there is some
    // 50 dB down; a keyed carrier's spectrum beside its line, cut by a tight box, is a smooth hump). And the two must beat:
    // two tones' sum swings in amplitude at their spacing (fully, when they are equal), while FSK, whose spectrum at a whole
    // modulation index is also mostly two lines (and a 1010 preamble's always), keeps a constant envelope, or near one: cut by
    // a box narrower than it, its envelope swings some 40 % (two tones: 2ab / (a^2 + b^2), 0.8 at 2:1 in amplitude).
    let second = 0;
    for (let j = 1; j < L; j++) if (p[j] > p[second]) second = j;
    const apart = Math.min(Math.abs(second - top), L - Math.abs(second - top));
    if (apart <= 10 || !(p[second] > 30 * Math.max(p[ring(second - 6)], p[ring(second + 6)]))) return false;
    for (let d = -4; d <= 4; d++) { const j = ring(second + d); if (p[j] > 0) line += p[j] - mu; }
    if (line < 0.8 * excess) return false;
    const hz = (j) => (f[j] < N / 2 ? f[j] : f[j] - N) * binHz;
    if (beatDepth(iq, o, N, Math.abs(hz(second) - hz(top)), binHz) >= 0.6) pair.hz = [hz(top), hz(second)].sort((a, b) => a - b);
    return false;
  }

  /** Whether x's instantaneous frequency is mostly one sine within 1 % of hz: its Hz, or null. A hann spectrum of the
   *  frequency (up to 2^16 points, the window's middle): the line's five bins hold over 70 % of its power (random data in a
   *  window of 30 symbols can put half there by chance). */
  function sineIn(iq, hz) {
    const n = iq.i.length - 1, N = Math.min(65536, prevPow2(n));
    if (N < 64 || !(hz > 0)) return null;
    const o = ((n - N) >> 1) + 1, re = new Float64Array(N), im = new Float64Array(N), w = hann(N);
    let m = 0;
    for (let k = 0; k < N; k++) {
      const a = o + k;
      re[k] = Math.atan2(iq.q[a] * iq.i[a - 1] - iq.i[a] * iq.q[a - 1], iq.i[a] * iq.i[a - 1] + iq.q[a] * iq.q[a - 1]);
      m += re[k];
    }
    m /= N;
    for (let k = 0; k < N; k++) re[k] = (re[k] - m) * w[k];
    fft(re, im);
    const binHz = iq.rate / N, p = new Float64Array(N / 2);
    let total = 0;
    for (let k = 1; k < N / 2; k++) { p[k] = re[k] * re[k] + im[k] * im[k]; total += p[k]; }
    const lo = Math.max(1, Math.floor((0.99 * hz) / binHz)), hi = Math.min(N / 2 - 1, Math.ceil((1.01 * hz) / binHz));
    if (lo > hi || !(total > 0)) return null;
    let k = lo;
    for (let j = lo; j <= hi; j++) if (p[j] > p[k]) k = j;
    let line = 0;
    for (let d = -2; d <= 2; d++) line += p[k + d] || 0;
    if (line < 0.7 * total) return null;
    const a = Math.log(p[k - 1] + 1e-300), b = Math.log(p[k] + 1e-300), c = Math.log((p[k + 1] || 0) + 1e-300), den = a - 2 * b + c;
    return (k + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0)) * binHz;
  }

  /** How deeply |x|^2 swings at df Hz (searched to a bin either side, binHz), over x's N samples from o: the amplitude of its
   *  line there over its mean. Two equal tones df apart: 1; constant-envelope modulation: near 0. */
  function beatDepth(iq, o, N, df, binHz) {
    const e = new Float64Array(N);
    let mean = 0;
    for (let k = 0; k < N; k++) { e[k] = iq.i[o + k] * iq.i[o + k] + iq.q[o + k] * iq.q[o + k]; mean += e[k]; }
    mean /= N;
    if (!(mean > 0)) return 0;
    let best = 0;
    for (let s = -4; s <= 4; s++) {
      const w = (2 * Math.PI * (df + (s / 4) * binHz)) / iq.rate;
      let re = 0, im = 0;
      for (let k = 0; k < N; k++) { re += (e[k] - mean) * Math.cos(w * k); im -= (e[k] - mean) * Math.sin(w * k); }
      best = Math.max(best, (2 * Math.hypot(re, im)) / N);
    }
    return best / mean;
  }

  /** Steady tones modulating x's frequency, as analog FM carries (broadcast FM's 19 kHz stereo pilot; tones in its audio): Hz
   *  of each narrow line of the instantaneous frequency's spectrum that stands 10 dB over its neighbours in every quarter of
   *  the window while it and its harmonics hold under half of the frequency's variation (other modulation rides on it). Random symbols leave
   *  no line in the frequency itself; an FSK preamble's alternation is no steady tone (only part of a burst), and FSK idling
   *  on one fills the frequency's variation. */
  const MIN_TONE_SHARE = 0.002;
  /** The level a line at bin k must stand over: the higher of the medians of bins 4..24 away on either side (on a slope, such
   *  as the hump random data puts near 0 Hz, a both-sides median would sit under the high side and make bumps look like lines). */
  function sideFloor(p, k) {
    const med = (sign) => { const v = []; for (let d = 4; d <= 24; d++) v.push(p[k + sign * d] || 0); v.sort((a, b) => a - b); return v[v.length >> 1]; };
    return Math.max(med(-1), med(1));
  }
  function modulationTones(iq, maxHz = Infinity) {
    // the frequency, averaged down to 2.5 x maxHz (only tones up to the highest rate looked for matter, and a wide box's rate
    // would leave too few points per hertz)
    const D = Math.max(1, Math.floor(iq.rate / (2.5 * maxHz))), n = Math.floor((iq.i.length - 1) / D), rate = iq.rate / D;
    const N = Math.min(16384, prevPow2(n / 4));
    if (N < 256) return [];
    const f = new Float64Array(n);
    for (let j = 0; j < n; j++) {
      let a = 0;
      for (let k = j * D + 1; k <= j * D + D; k++) a += Math.atan2(iq.q[k] * iq.i[k - 1] - iq.i[k] * iq.q[k - 1], iq.i[k] * iq.i[k - 1] + iq.q[k] * iq.q[k - 1]);
      f[j] = a / D;
    }
    const w = hann(N), binHz = rate / N, quarters = [], avg = new Float64Array(N / 2);
    for (let s = 0; s < 4; s++) {
      const o = Math.floor((s * (n - N)) / 3), re = new Float64Array(N), im = new Float64Array(N);
      let m = 0;
      for (let k = 0; k < N; k++) m += f[o + k];
      m /= N;
      for (let k = 0; k < N; k++) re[k] = (f[o + k] - m) * w[k];
      fft(re, im);
      const p = new Float64Array(N / 2);
      let total = 0;
      for (let k = 1; k < N / 2; k++) { p[k] = re[k] * re[k] + im[k] * im[k]; total += p[k]; }
      const lines = [];
      for (let k = 4; k < N / 2 - 24; k++) {
        if (!(p[k] >= p[k - 1] && p[k] > p[k + 1])) continue;
        if (p[k] < 10 * sideFloor(p, k)) continue; // 10 dB: chance peaks do not recur in all four quarters
        // and narrow: a tone's window leakage 3 bins out is some 30 dB down; a hump (random data's spectrum near 0 Hz, a few
        // bins wide in a short window's coarse spectrum) is not
        if (p[k] < 10 * Math.max(p[k - 3] || 0, p[k + 3] || 0)) continue;
        let line = 0;
        for (let d = -2; d <= 2; d++) line += p[k + d];
        // where between bins: a parabola through the log powers
        const a = Math.log(p[k - 1] + 1e-300), b = Math.log(p[k] + 1e-300), c = Math.log(p[k + 1] + 1e-300), den = a - 2 * b + c;
        lines.push({ k, kf: k + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0), share: total > 0 ? line / total : 0 });
      }
      quarters.push(lines);
      for (let k = 1; k < N / 2; k++) avg[k] += total > 0 ? p[k] / total : 0;
    }
    // lines in every quarter, with their mean share
    const steady = [];
    for (const { k } of quarters[0]) {
      const at = quarters.map((q) => q.find((l) => Math.abs(l.k - k) <= 1));
      // and over its neighbours in the four quarters' average too: a single spectrum's bins scatter widely (random data at a
      // low rate puts all its power in a few dozen bins, whose chance peaks can line up), a tone's do not
      if (!(Math.max(avg[k - 1], avg[k], avg[k + 1]) >= 10 * sideFloor(avg, k))) continue;
      if (at.every(Boolean)) steady.push({ k, kf: at.reduce((a, l) => a + l.kf, 0) / 4, share: at.reduce((a, l) => a + l.share, 0) / 4 });
    }
    // a line and its harmonics are one waveform (FSK idling on 1010 is a square wave: its third harmonic alone holds a tenth)
    // (h is b's m-th harmonic when within a bin plus a tenth of one per harmonic of m times b, b's place being known to about
    // that, interpolated; and no stronger than 2 / m of b, as a waveform's harmonics fade: the FM pilot is no harmonic of
    // an audio tone far below it)
    const isHarmonic = (h, b) => {
      const m = Math.round(h.kf / b.kf);
      return m >= 1 && Math.abs(h.kf - m * b.kf) <= 1 + 0.1 * m && (m === 1 || h.share <= (2 / m) * b.share);
    };
    const tones = [];
    for (const l of steady) {
      if (steady.some((b) => b.k < l.k - 1 && Math.round(l.kf / b.kf) >= 2 && isHarmonic(l, b))) continue; // a harmonic
      const family = steady.filter((h) => isHarmonic(h, l)).reduce((a, h) => a + h.share, 0);
      // a square wave (a 1010 preamble, its fundamental half the rate) has a third harmonic a ninth as strong; a tone
      // (a pilot, CTCSS, a test tone) has next to none. Noise can leave the square wave's family under half
      const third = steady.find((h) => Math.round(h.kf / l.kf) === 3 && isHarmonic(h, l));
      if (third && third.share >= l.share / 30) continue;
      // a tone holds a real part of the frequency's variation (the 19 kHz pilot of broadcast FM 1-3 %): steady lines far
      // weaker than that are artefacts (a square wave's aliased harmonics, an empty part of the band)
      if (family < 0.5 && l.share >= MIN_TONE_SHARE) tones.push(l.kf * binHz);
    }
    return tones;
  }

  /** x kept to its band (signalBand), widened by a quarter and tapered, when that is under half the box (iq.bandwidth, else
   *  the rate); x itself otherwise. */
  function narrowToSignal(iq, band) {
    const n = iq.i.length;
    if (!band) return iq;
    const centre = band.centre, half = (band.width * 1.25) / 2 + band.binHz;
    if (2 * half >= 0.5 * (iq.bandwidth > 0 ? iq.bandwidth : iq.rate)) return iq; // fills much of the box: leave it
    // the filter: the whole window's transform, kept within centre +- half, with a raised-cosine edge one eighth as wide
    const M = 2 ** Math.ceil(Math.log2(n)), R = new Float64Array(M), I = new Float64Array(M);
    for (let k = 0; k < n; k++) { R[k] = iq.i[k]; I[k] = iq.q[k]; }
    fft(R, I);
    const edge = half / 4;
    for (let k = 0; k < M; k++) {
      const f = (k < M / 2 ? k : k - M) * (iq.rate / M), d = Math.abs(f - centre);
      const g = d <= half ? 1 : d >= half + edge ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * (d - half)) / edge);
      R[k] *= g; I[k] *= -g; // conjugated: the inverse as a forward transform
    }
    fft(R, I);
    const oi = new Float32Array(n), oq = new Float32Array(n);
    for (let k = 0; k < n; k++) { oi[k] = R[k] / M; oq[k] = -I[k] / M; }
    return { ...iq, i: oi, q: oq };
  }

  /** x at twice its rate (zeros between the samples, then a half-band low-pass: a 4-term Blackman-Harris windowed sinc of 95
   *  taps, flat to 0.4 of the old rate and over 90 dB down from 0.6). */
  function upsample2(iq) {
    const n = iq.i.length, L = 95, h = new Float64Array(L), c = (L - 1) / 2;
    for (let k = 0; k < L; k++) {
      const x = k - c, sinc = x === 0 ? 1 : Math.sin((Math.PI * x) / 2) / ((Math.PI * x) / 2), t = (TAU * k) / (L - 1);
      h[k] = sinc * (0.35875 - 0.48829 * Math.cos(t) + 0.14128 * Math.cos(2 * t) - 0.01168 * Math.cos(3 * t));
    }
    // output sample m: the sum over input samples j of x[j] h[m - 2j + c]; only where the filter lies wholly over the input
    // (the ends, partly over nothing, would ramp). Even and odd outputs each use every other tap (two polyphase branches).
    const xi = Float32Array.from(iq.i), xq = Float32Array.from(iq.q);
    const m0 = c, m1 = 2 * (n - 1) - c, len = Math.max(0, m1 - m0 + 1);
    const I = new Float32Array(len), Q = new Float32Array(len);
    for (let phase = 0; phase < 2; phase++) {
      // outputs m = 2a + phase use taps t = m - 2j + c of parity (phase + c) % 2, for j from a - T + 1 .. a + ... : as a list
      const taps = [], offs = [];
      for (let t = (phase + c) % 2; t < L; t += 2) { taps.push(h[t]); offs.push((phase + c - t) / 2); } // j = a + offs
      const g = Float64Array.from(taps), d = Int32Array.from(offs), T = g.length;
      for (let m = m0 + ((m0 - phase) % 2 === 0 ? 0 : 1); m <= m1; m += 2) {
        const a = (m - phase) / 2;
        let si = 0, sq = 0;
        for (let k = 0; k < T; k++) { const x = a + d[k]; si += xi[x] * g[k]; sq += xq[x] * g[k]; }
        I[m - m0] = si; Q[m - m0] = sq;
      }
    }
    return { ...iq, i: I, q: Q, rate: 2 * iq.rate, n: len };
  }

  function hann(n) { const w = new Float64Array(n); for (let k = 0; k < n; k++) w[k] = 0.5 - 0.5 * Math.cos((TAU * k) / n); return w; }

  function localMedian(a, at, half, gap = 2, ok = (k) => Number.isFinite(a[k]), from = 0) {
    const v = [];
    for (let k = Math.max(from, at - half); k <= Math.min(a.length - 1, at + half); k++) if (Math.abs(k - at) > gap && ok(k)) v.push(a[k]);
    if (!v.length) return NaN;
    v.sort((x, y) => x - y);
    return v[v.length >> 1];
  }

  /** Symbol timing: the time (s from series[0], within the first symbol) at which `series` sampled once per symbol carries the
   *  most energy -- the maximum-energy timing estimate. For the amplitude of PSK / QAM leave `centred` false: |x| is largest at the
   *  middle of a filtered symbol and dips at transitions. For FSK frequency set it: the spread about the centre frequency is
   *  largest on the symbols' flat tops. Tested at `phases` points across the symbol. */
  function symbolPhase(series, rate, symRate, { centred = false, phases = 32 } = {}) {
    const n = series.length, sps = rate / symRate;
    if (!(symRate > 0) || !(sps >= 2) || n < 2 * sps) return 0; // under 2 samples a symbol there is no timing to find
    let mean = 0;
    if (centred) { for (let k = 0; k < n; k++) mean += series[k]; mean /= n; }
    let best = 0, bestE = -1;
    for (let j = 0; j < phases; j++) {
      const ph = (j / phases) * sps;
      let e = 0, c = 0;
      for (let p = ph; p < n - 1; p += sps) { // linear interpolation between samples
        const k = Math.floor(p), u = p - k, v = series[k] * (1 - u) + series[k + 1] * u - mean;
        e += v * v; c++;
      }
      if (c && e / c > bestE) { bestE = e / c; best = ph; }
    }
    return best / rate;
  }

  /** Folds `series` (sampled at `rate`) at symbol rate `symRate`, starting at time offset `offset` (s from series[0]), into a
   *  density image `width` x `height` spanning two symbols horizontally and [lo, hi] vertically (default: the 0.5 / 99.5
   *  percentiles, padded). Consecutive samples are joined by line segments, so a slowly sampled eye still shows its traces.
   *  -> {hist: Uint32Array(width * height), width, height, lo, hi, max, traces}. */
  function eye(series, rate, symRate, offset = 0, { width = 256, height = 160, lo = null, hi = null } = {}) {
    const n = series.length, sps = rate / symRate;
    if (!(symRate > 0) || !(rate > 0) || !n) throw new Error('eye: needs samples and a positive symbol rate');
    if (lo === null || hi === null) {
      const s = Float32Array.from(series).sort();
      const a = s[Math.floor(0.005 * (n - 1))], b = s[Math.floor(0.995 * (n - 1))], pad = 0.08 * Math.max(1e-12, b - a);
      lo = a - pad; hi = b + pad;
    }
    const hist = new Uint32Array(width * height);
    const pos = (k) => ((((k - offset * rate) / sps) % 2) + 2) % 2; // position within the 2-symbol window, 0..2
    const yOf = (v) => Math.round(((hi - v) / (hi - lo)) * (height - 1));
    let max = 0, traces = 0;
    const plot = (x, y) => {
      if (x < 0 || x >= width || y < 0 || y >= height) return;
      const v = ++hist[y * width + x];
      if (v > max) max = v;
    };
    for (let k = 0; k + 1 < n; k++) {
      const p0 = pos(k), p1 = pos(k + 1);
      if (p1 < p0) { traces++; continue; } // wraps: start a new trace
      // clamped just outside the image: an outlier far beyond [lo, hi] would otherwise be drawn towards, step by step, for ever
      const cy = (v) => Math.max(-1, Math.min(height, yOf(v)));
      const x0 = (p0 / 2) * (width - 1), x1 = (p1 / 2) * (width - 1), y0 = cy(series[k]), y1 = cy(series[k + 1]);
      if (!Number.isFinite(y0) || !Number.isFinite(y1)) continue;
      const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))));
      for (let s = 0; s < steps; s++) plot(Math.round(x0 + ((x1 - x0) * s) / steps), Math.round(y0 + ((y1 - y0) * s) / steps));
    }
    return { hist, width, height, lo, hi, max, traces };
  }

  /** Complementary cumulative distribution of instantaneous power relative to its mean. -> {points: [{db, prob}] (prob that the
   *  power exceeds the average by db, ascending db), papr (peak over average, dB), at: {p10, p1, p01, p001} (dB exceeded with
   *  probability 10 %, 1 %, 0.1 %, 0.01 %, or null when there are too few samples to say)}. */
  function ccdf(iq, { points = 200 } = {}) {
    const { i: I, q: Q } = iq, n = I.length;
    const p = new Float64Array(n);
    let mean = 0;
    for (let k = 0; k < n; k++) { p[k] = I[k] * I[k] + Q[k] * Q[k]; mean += p[k]; }
    mean /= n;
    if (!(mean > 0)) return { points: [], papr: 0, at: { p10: null, p1: null, p01: null, p001: null } };
    p.sort();
    const dbAt = (prob) => (n * prob >= 10 ? 10 * Math.log10(p[Math.min(n - 1, Math.floor((1 - prob) * n))] / mean) : null);
    const papr = 10 * Math.log10(p[n - 1] / mean);
    const out = [];
    const top = Math.max(0.1, papr);
    for (let j = 0; j <= points; j++) {
      const db = (top * j) / points, thr = mean * 10 ** (db / 10);
      let lo = 0, hi = n; // first index with p > thr
      while (lo < hi) { const m = (lo + hi) >> 1; if (p[m] > thr) hi = m; else lo = m + 1; }
      const prob = (n - lo) / n;
      if (prob <= 0) break;
      out.push({ db, prob });
    }
    return { points: out, papr, at: { p10: dbAt(0.1), p1: dbAt(0.01), p01: dbAt(0.001), p001: dbAt(0.0001) } };
  }

  /** Persistence (density) spectrum from spectrogram rows: for each column, a histogram of the rows' levels over [lo, hi) in
   *  `levels` steps -- how often each level occurred at each frequency, as a real-time analyser's digital-phosphor display shows.
   *  data: rows x cols dB values; rowOk(r): whether row r holds data (rows still computing are skipped). Levels outside the range
   *  are clamped into the top / bottom bin. -> {hist: Uint32Array(levels * cols), levels (row 0 = hi), cols, rows (counted), max}. */
  function persistence(data, rows, cols, lo, hi, levels, rowOk = () => true) {
    const hist = new Uint32Array(levels * cols), scale = levels / (hi - lo);
    let counted = 0, max = 0;
    for (let r = 0; r < rows; r++) {
      if (!rowOk(r)) continue;
      counted++;
      const o = r * cols;
      for (let c = 0; c < cols; c++) {
        const v = data[o + c];
        if (!Number.isFinite(v)) continue;
        const lvl = Math.min(levels - 1, Math.max(0, Math.floor((hi - v) * scale)));
        const x = ++hist[lvl * cols + c];
        if (x > max) max = x;
      }
    }
    return { hist, levels, cols, rows: counted, max };
  }

  /** How far over its mean noise must be for a spectrogram cell to exceed it with chance q, in dB. A cell is the mean ('mean')
   *  or the most ('peak') over `frames` frames of the most over `pool` adjacent bins; a bin's power is exponential about the
   *  mean. Peak: the most of frames x pool exponentials, exactly. Mean: the frame value (the most of pool: mean H_pool, variance
   *  sum 1/i^2) averaged over frames, as a gamma of the same mean and variance (Wilson-Hilferty), which is exact for pool 1 and
   *  a little light-tailed for few frames of many pooled bins (q up to 3x at 4 frames of 64). */
  function noiseQuantileDb(frames, pool, mode, q = 1e-3) {
    const k = Math.max(1, Math.round(frames) || 1), p = Math.max(1, Math.round(pool) || 1);
    // (one frame: its mean is its most, exactly)
    if (mode === 'peak' || k === 1) return 10 * Math.log10(-Math.log(1 - Math.pow(1 - q, 1 / (k * p))));
    let mu = 0, v = 0;
    for (let i = 1; i <= p; i++) { mu += 1 / i; v += 1 / (i * i); }
    const shape = (mu * mu * k) / v, nu = 2 * shape; // the mean of k: gamma(shape, mu / shape) = chi-square(nu) x mu / nu
    // z for upper tail q (Acklam-free: a rational approximation good to 1e-3 for q in 1e-6..0.5)
    const t = Math.sqrt(-2 * Math.log(q)), z = t - (2.515517 + 0.802853 * t + 0.010328 * t * t) / (1 + 1.432788 * t + 0.189269 * t * t + 0.001308 * t * t * t);
    const a = 2 / (9 * nu), chi = nu * Math.pow(Math.max(0, 1 - a + z * Math.sqrt(a)), 3);
    return 10 * Math.log10((chi / nu) * mu);
  }

  /** Occupancy: the fraction of rows in which each column is above threshold(c) (dB; Infinity = not tested -> NaN).
   *  -> Float32Array(cols) of 0..1. */
  function occupancy(data, rows, cols, threshold, rowOk = () => true) {
    const above = new Uint32Array(cols), thr = Float64Array.from({ length: cols }, (_, c) => threshold(c));
    let counted = 0;
    for (let r = 0; r < rows; r++) {
      if (!rowOk(r)) continue;
      counted++;
      const o = r * cols;
      for (let c = 0; c < cols; c++) if (data[o + c] > thr[c]) above[c]++;
    }
    return Float32Array.from(above, (a, c) => (counted && Number.isFinite(thr[c]) ? a / counted : NaN));
  }

  /** Audio post-processing across a stream of chunks: a DC blocker (high-pass at ~20 Hz: AM carries its carrier as DC, FM
   *  any tuning offset) and an AGC that follows peaks at once and lets go over ~1.5 s, scaling them to 0.5 full scale, then a
   *  hard limit at ±1. `state` ({} at the start of a stream) carries the filters from one chunk to the next. -> new Float32Array. */
  function audioPost(state, x, rate) {
    const R = 1 - (TAU * 20) / rate, decay = Math.exp(-1 / (1.5 * rate));
    let x1 = state.x1 ?? (x.length && Number.isFinite(x[0]) ? x[0] : 0), y1 = state.y1 ?? 0, env = state.env ?? 0;
    const out = new Float32Array(x.length);
    for (let k = 0; k < x.length; k++) {
      const xk = Number.isFinite(x[k]) ? x[k] : x1; // a bad sample must not poison the filters for the rest of the stream
      const y = xk - x1 + R * y1;
      x1 = xk; y1 = y;
      env = Math.max(Math.abs(y), env * decay);
      out[k] = Math.max(-1, Math.min(1, env > 1e-9 ? (0.5 * y) / env : 0));
    }
    state.x1 = x1; state.y1 = y1; state.env = env;
    return out;
  }

  /** The repetition period of `series` (sampled every `dt` s) from its autocorrelation: the first lag past the first zero
   *  crossing whose correlation is within 80 % of the strongest there (the fundamental, not a multiple), refined to a fraction of
   *  a sample. -> {period (s), strength (correlation / zero-lag, 0..1)} or null when nothing repeats (strength < 0.2) or the
   *  series spans fewer than three periods. */
  function estimatePeriod(series, dt) {
    const n = series.length;
    if (n < 16) return null;
    let mean = 0, finite = 0;
    for (let k = 0; k < n; k++) if (Number.isFinite(series[k])) { mean += series[k]; finite++; }
    if (finite < 16) return null;
    mean /= finite;
    const m = 1 << Math.ceil(Math.log2(2 * n)), re = new Float64Array(m), im = new Float64Array(m);
    for (let k = 0; k < n; k++) re[k] = Number.isFinite(series[k]) ? series[k] - mean : 0;
    fft(re, im);
    for (let k = 0; k < m; k++) { re[k] = re[k] * re[k] + im[k] * im[k]; im[k] = 0; }
    fft(re, im); // the autocorrelation (real, symmetric: a forward transform does as well as the inverse)
    const r0 = re[0];
    if (!(r0 > 0)) return null;
    const maxLag = Math.floor(n / 3), r = (k) => re[k] / r0 / (1 - k / n); // unbiased: lag k sums n - k products
    let z = 1;
    while (z < maxLag && r(z) > 0) z++;
    let best = -Infinity;
    for (let k = z; k < maxLag; k++) best = Math.max(best, r(k));
    if (!(best >= 0.2)) return null;
    let lag = z;
    for (let k = z + 1; k < maxLag - 1; k++) if (r(k) >= 0.8 * best && r(k) >= r(k - 1) && r(k) >= r(k + 1)) { lag = k; break; }
    const peakAt = (k) => { // k refined by a parabola through its neighbours
      const a = r(k - 1), b = r(k), c = r(k + 1), den = a - 2 * b + c;
      return k + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0);
    };
    // the peak at the largest multiple `mult` of the lag that fits pins the period down m times as finely
    let period = peakAt(lag);
    const mult = Math.floor((maxLag - 2) / period);
    if (mult >= 2) {
      const centre = Math.round(mult * period), reach = Math.max(1, Math.ceil(mult / 2));
      let k = centre;
      for (let j = Math.max(2, centre - reach); j <= Math.min(maxLag - 2, centre + reach); j++) if (r(j) > r(k)) k = j;
      if (r(k) >= 0.5 * r(lag)) period = peakAt(k) / mult;
    }
    return { period: period * dt, strength: Math.min(1, r(lag)) };
  }

  /** `series` (every `dt` s from `t0`) cut into rows of one `period`, stacked: what repeats at that period lines up in columns,
   *  a slightly wrong period leans. -> {img (Float32Array rows x width, the mean of each cell, NaN for an empty one), rows, width,
   *  lo, hi (2nd / 99.8th percentiles, for colour), period}. */
  function fold(series, dt, period, { width = 256, maxRows = 1024 } = {}) {
    if (!(period > 0)) throw new Error('fold: period must be positive');
    const span = series.length * dt, rows = Math.max(1, Math.min(maxRows, Math.floor(span / period)));
    const width2 = Math.max(4, Math.min(width, Math.round(period / dt)));
    const sum = new Float64Array(rows * width2), cnt = new Uint32Array(rows * width2);
    for (let k = 0; k < series.length; k++) {
      const v = series[k];
      if (!Number.isFinite(v)) continue;
      const t = (k + 0.5) * dt, row = Math.floor(t / period);
      if (row >= rows) break;
      const col = Math.min(width2 - 1, Math.floor(((t - row * period) / period) * width2));
      sum[row * width2 + col] += v; cnt[row * width2 + col]++;
    }
    const img = new Float32Array(rows * width2), vals = [];
    for (let k = 0; k < img.length; k++) { img[k] = cnt[k] ? sum[k] / cnt[k] : NaN; if (cnt[k]) vals.push(img[k]); }
    vals.sort((x, y) => x - y);
    const lo = vals.length ? vals[Math.floor(0.02 * (vals.length - 1))] : 0, hi = vals.length ? vals[Math.floor(0.998 * (vals.length - 1))] : 1;
    return { img, rows, width: width2, lo, hi: hi > lo ? hi : lo + 1, period };
  }

  /** Cyclic domain profile by the FFT accumulation method: for each cycle frequency α in 0..rate, the strongest spectral coherence
   *  |S^α(f)| / sqrt(S(f + α/2) S(f − α/2)) over f (0..1). Stationary noise has none (a floor near 1/sqrt(frames)); a digital
   *  signal shows α at its symbol rate and multiples, however its pulses are filtered. Uses the middle `frames` x channels/4
   *  samples of `iq`. -> {alphas (Hz), coh (Float32Array), dAlpha, frames, peak: {alpha, coh, prominence (x the median)} | null}. */
  function cyclicProfile(iq, { channels = 32, frames = 2048, minAlpha = null } = {}) {
    const { i: I, q: Q, rate } = iq, n = I.length, Np = channels, L = Np / 4;
    let P = 1;
    while (P * 2 <= frames && (P * 2 - 1) * L + Np <= n) P *= 2;
    if (P < 16) throw new Error('cyclicProfile: too few samples');
    const start = Math.floor((n - ((P - 1) * L + Np)) / 2);
    // channelizer: Hamming-windowed Np-point FFTs every L samples, each bin's phase referred to the absolute sample time
    const w = Float64Array.from({ length: Np }, (_, k) => 0.54 - 0.46 * Math.cos((TAU * k) / (Np - 1)));
    const Xr = new Float64Array(Np * P), Xi = new Float64Array(Np * P), S = new Float64Array(Np);
    const re = new Float64Array(Np), im = new Float64Array(Np);
    for (let k = 0; k < P; k++) {
      const a = start + k * L;
      for (let j = 0; j < Np; j++) { re[j] = I[a + j] * w[j]; im[j] = Q[a + j] * w[j]; }
      fft(re, im);
      for (let f = 0; f < Np; f++) {
        const fb = (f + Np / 2) % Np, ph = (-TAU * (f - Np / 2) * k * L) / Np; // fb: FFT bin of shifted channel f
        const c = Math.cos(ph), sn = Math.sin(ph), xr = re[fb] * c - im[fb] * sn, xi = re[fb] * sn + im[fb] * c;
        Xr[f * P + k] = xr; Xi[f * P + k] = xi; S[f] += (xr * xr + xi * xi) / P;
      }
    }
    // each channel pair: the product's FFT over frames resolves α = (f1 - f2) rate / Np + q dα, for |q dα| <= rate / (2 Np)
    const dAlpha = rate / (P * L), nA = Math.floor(rate / dAlpha) + 1, coh = new Float32Array(nA), seen = new Uint8Array(nA);
    const wk = Float64Array.from({ length: P }, (_, k) => 0.54 - 0.46 * Math.cos((TAU * k) / (P - 1)));
    let wsum = 0;
    for (let k = 0; k < P; k++) wsum += wk[k];
    const zr = new Float64Array(P), zi = new Float64Array(P), qMax = Math.floor(P / 8);
    // channels 30 dB under the strongest are left out: outside a band-limited signal they hold only rounding noise, and
    // normalising that by its tiny power turns any structure in it (block edges, the frame rate) into false coherence
    const floor = 1e-3 * Math.max(...S);
    for (let f1 = 0; f1 < Np; f1++) {
      for (let f2 = 0; f2 < Np; f2++) {
        const norm = Math.sqrt(S[f1] * S[f2]);
        if (!(norm > 0) || S[f1] < floor || S[f2] < floor) continue;
        for (let k = 0; k < P; k++) {
          const ar = Xr[f1 * P + k], ai = Xi[f1 * P + k], br = Xr[f2 * P + k], bi = Xi[f2 * P + k];
          zr[k] = (ar * br + ai * bi) * wk[k]; zi[k] = (ai * br - ar * bi) * wk[k];
        }
        fft(zr, zi);
        const a0 = ((f1 - f2) * rate) / Np;
        for (let q = -qMax; q <= qMax; q++) {
          const alpha = Math.abs(a0 + q * dAlpha), idx = Math.round(alpha / dAlpha);
          if (idx >= nA) continue;
          const b = (q + P) % P, v = Math.hypot(zr[b], zi[b]) / wsum / norm;
          seen[idx] = 1;
          if (v > coh[idx]) coh[idx] = v;
        }
      }
    }
    for (let k = 0; k < nA; k++) coh[k] = Math.min(1, coh[k]);
    const alphas = Float64Array.from({ length: nA }, (_, k) => k * dAlpha);
    // the peak: past the α = 0 lobe (one channel spacing), the lowest local maximum within 70 % of the strongest -- harmonics of
    // the symbol rate can be as strong as the rate itself -- if it stands clear of the median
    const from = Math.max(1, Math.ceil((minAlpha ?? rate / Np) / dAlpha));
    // a feature must stand 3.5x over the coherence around it (only α some channel pair reached: a narrow signal leaves the rest
    // at 0) and over what noise alone gives across this many frames
    const near = (k) => localMedian(coh, k, 256, 3, (j) => seen[j] === 1, from), noiseFloor = 6 / Math.sqrt(P);
    const stands = (k) => { const m = near(k); return coh[k] > noiseFloor && Number.isFinite(m) && coh[k] > 3.5 * m; };
    let best = -1;
    for (let k = from; k < nA; k++) if (seen[k] && (best < 0 || coh[k] > coh[best])) best = k;
    let pick = best;
    for (let k = from; k < best; k++) {
      if (seen[k] && coh[k] >= 0.7 * coh[best] && coh[k] >= coh[k - 1] && (k + 1 >= nA || coh[k] >= coh[k + 1]) && stands(k)) { pick = k; break; }
    }
    const peak = pick >= 0 && stands(pick) ? { alpha: alphas[pick], coh: coh[pick], prominence: coh[pick] / near(pick) } : null;
    return { alphas, coh, dAlpha, frames: P, peak };
  }

  root.SignalMath = { fft, derived, lineSpectrum, estimateSymbolRate, modulationTones, symbolPhase, eye, ccdf, persistence, occupancy, noiseQuantileDb, audioPost, estimatePeriod, fold, cyclicProfile, KINDS };
})(typeof window !== 'undefined' ? window : globalThis);
