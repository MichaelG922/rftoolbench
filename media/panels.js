'use strict';
// Drawing for the time-domain window: band power against time, I and Q against time, and the I/Q constellation (a density
// plot). Pure functions of their data -- viewer.js owns the state.
(function () {
  const PLOT_BG = '#020208';
  const GRID = 'rgba(255, 255, 255, 0.08)';
  const FG = '#aeb3bd';

  function niceStep(span, count) {
    const raw = span / Math.max(1, count), p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
    return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
  }

  function setup(canvas) {
    const r = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const c = canvas.getContext('2d');
    c.fillStyle = PLOT_BG; c.fillRect(0, 0, w, h);
    c.font = `${10 * dpr}px ${getComputedStyle(document.body).fontFamily || 'sans-serif'}`;
    return { c, w, h, dpr };
  }

  /** Plot frame: left margin for value labels, bottom for time labels. -> {x0, y0, pw, ph} */
  function frame(g, yLo, yHi, tLo, tHi, fmtT, fmtY) {
    const { c, w, h, dpr } = g;
    const x0 = 46 * dpr, y0 = 4 * dpr, pw = w - x0 - 6 * dpr, ph = h - y0 - 16 * dpr;
    c.strokeStyle = GRID; c.fillStyle = FG; c.lineWidth = 1;
    c.textAlign = 'right'; c.textBaseline = 'middle';
    const ys = niceStep(yHi - yLo, ph / (22 * dpr));
    for (let v = Math.ceil(yLo / ys) * ys; v <= yHi; v += ys) {
      const y = y0 + ph - ((v - yLo) / (yHi - yLo)) * ph;
      c.beginPath(); c.moveTo(x0, Math.round(y) + 0.5); c.lineTo(x0 + pw, Math.round(y) + 0.5); c.stroke();
      c.fillText(fmtY(v, ys), x0 - 4 * dpr, y);
    }
    c.textAlign = 'center'; c.textBaseline = 'top';
    const ts = niceStep(tHi - tLo, pw / (90 * dpr));
    let lastRight = -Infinity;
    for (let t = Math.ceil(tLo / ts) * ts; t <= tHi; t += ts) {
      const x = x0 + ((t - tLo) / (tHi - tLo)) * pw;
      c.beginPath(); c.moveTo(Math.round(x) + 0.5, y0); c.lineTo(Math.round(x) + 0.5, y0 + ph); c.stroke();
      const label = fmtT(t, ts), half = c.measureText(label).width / 2;
      if (x - half < x0 - 20 * dpr || x + half > x0 + pw || x - half < lastRight + 6 * dpr) continue; // would clip or collide
      c.fillText(label, x, y0 + ph + 3 * dpr);
      lastRight = x + half;
    }
    return { x0, y0, pw, ph };
  }

  function cursor(g, f, t, tLo, tHi) {
    if (t === null || t < tLo || t > tHi) return;
    const x = f.x0 + ((t - tLo) / (tHi - tLo)) * f.pw;
    g.c.strokeStyle = '#ff4d6d'; g.c.lineWidth = g.dpr;
    g.c.beginPath(); g.c.moveTo(x, f.y0); g.c.lineTo(x, f.y0 + f.ph); g.c.stroke();
  }

  /** power: {t0, dt, db}; opts: {fmtT, playT, iqSpan: [t0, t1] shaded (the I/Q window)} */
  function drawPower(canvas, power, opts) {
    const g = setup(canvas);
    const v = power.db, n = v.length;
    if (!n) return;
    const sorted = Float32Array.from(v).sort();
    const lo = Math.floor(sorted[Math.floor(0.02 * (n - 1))] - 3), hi = Math.ceil(sorted[n - 1] + 3);
    const tLo = power.t0 - power.dt / 2, tHi = power.t0 + (n - 0.5) * power.dt;
    const f = frame(g, lo, hi, tLo, tHi, opts.fmtT, (d) => `${Math.round(d)}`);
    const { c, dpr } = g;
    canvas.dataset.map = JSON.stringify({ x0: f.x0 / dpr, pw: f.pw / dpr, tLo, tHi }); // for clicks (CSS px)
    if (opts.iqSpan) {
      const xa = f.x0 + ((opts.iqSpan[0] - tLo) / (tHi - tLo)) * f.pw, xb = f.x0 + ((opts.iqSpan[1] - tLo) / (tHi - tLo)) * f.pw;
      c.fillStyle = 'rgba(47, 140, 255, 0.10)'; c.fillRect(xa, f.y0, Math.max(dpr, xb - xa), f.ph);
    }
    c.beginPath();
    for (let i = 0; i < n; i++) {
      const x = f.x0 + ((power.t0 + i * power.dt - tLo) / (tHi - tLo)) * f.pw;
      const y = f.y0 + f.ph - ((Math.max(lo, v[i]) - lo) / (hi - lo)) * f.ph;
      if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
    }
    c.strokeStyle = '#2f8cff'; c.lineWidth = 1.25 * dpr; c.stroke();
    cursor(g, f, opts.playT, tLo, tHi);
  }

  /** One or more series against time, each drawn as min/max envelopes per pixel column so long windows still show their shape.
   *  series: [{data: Float32Array, colour}], all sampled at `rate` from `t0`. opts: {fmtT, fmtY (value, step) -> label, playT,
   *  range: [tLo, tHi] (the visible span, default all), lo / hi (value range; default from the data, `symmetric` around 0),
   *  grid: {symRate, offset (s)} symbol timing lines, span: [ta, tb] a highlighted drag}. Stores the time mapping in
   *  canvas.dataset.map for the caller's mouse handling. */
  function drawSeries(canvas, series, t0, rate, opts) {
    const g = setup(canvas);
    const n = series[0].data.length;
    if (!n) return;
    const tAll = [t0, t0 + n / rate], [tLo, tHi] = opts.range || tAll;
    const a = Math.max(0, Math.floor((tLo - t0) * rate)), b = Math.min(n, Math.ceil((tHi - t0) * rate) + 1);
    let lo = opts.lo, hi = opts.hi;
    if (lo === undefined || hi === undefined) {
      let mn = Infinity, mx = -Infinity;
      for (const { data } of series) for (let k = a; k < b; k++) { if (data[k] < mn) mn = data[k]; if (data[k] > mx) mx = data[k]; }
      if (!Number.isFinite(mn)) { mn = -1; mx = 1; }
      if (opts.symmetric) { const m = Math.max(Math.abs(mn), Math.abs(mx), 1e-12) * 1.1; lo = -m; hi = m; } else {
        const pad = 0.08 * Math.max(1e-12, mx - mn); lo = mn - pad; hi = mx + pad;
      }
    }
    const f = frame(g, lo, hi, tLo, tHi, opts.fmtT, opts.fmtY || ((v, st) => v.toFixed(Math.max(0, -Math.floor(Math.log10(st))))));
    const { c, dpr } = g;
    canvas.dataset.map = JSON.stringify({ x0: f.x0 / dpr, pw: f.pw / dpr, tLo, tHi });
    const xOf = (t) => f.x0 + ((t - tLo) / (tHi - tLo)) * f.pw;
    const yOf = (v) => f.y0 + f.ph - ((v - lo) / (hi - lo)) * f.ph;
    if (opts.span) {
      const xa = xOf(Math.min(...opts.span)), xb = xOf(Math.max(...opts.span));
      c.fillStyle = 'rgba(255, 209, 102, 0.18)'; c.fillRect(xa, f.y0, Math.max(dpr, xb - xa), f.ph);
    }
    if (opts.grid && opts.grid.symRate > 0) {
      const T = 1 / opts.grid.symRate, px = (T / (tHi - tLo)) * f.pw;
      if (px >= 4 * dpr) {
        c.strokeStyle = 'rgba(255, 209, 102, 0.35)'; c.lineWidth = dpr;
        c.beginPath();
        for (let k = Math.ceil((tLo - opts.grid.offset) / T); opts.grid.offset + k * T <= tHi; k++) {
          const x = Math.round(xOf(opts.grid.offset + k * T)) + 0.5;
          c.moveTo(x, f.y0); c.lineTo(x, f.y0 + f.ph);
        }
        c.stroke();
      }
    }
    c.save();
    c.beginPath(); c.rect(f.x0, f.y0, f.pw, f.ph); c.clip();
    const cols = Math.max(1, Math.round(f.pw)), count = b - a;
    for (const { data, colour } of series) {
      c.strokeStyle = colour; c.lineWidth = dpr;
      c.beginPath();
      if (count <= cols * 2) {
        for (let k = a; k < b; k++) { const x = xOf(t0 + k / rate), y = yOf(data[k]); if (k === a) c.moveTo(x, y); else c.lineTo(x, y); }
        if (count <= cols / 6) { // few enough samples to mark each one
          c.stroke(); c.fillStyle = colour;
          for (let k = a; k < b; k++) c.fillRect(xOf(t0 + k / rate) - 1.5 * dpr, yOf(data[k]) - 1.5 * dpr, 3 * dpr, 3 * dpr);
          continue;
        }
      } else {
        for (let col = 0; col < cols; col++) {
          const ka = a + Math.floor((col * count) / cols), kb = Math.max(ka + 1, a + Math.floor(((col + 1) * count) / cols));
          let mn = Infinity, mx = -Infinity;
          for (let k = ka; k < kb; k++) { if (data[k] < mn) mn = data[k]; if (data[k] > mx) mx = data[k]; }
          const x = f.x0 + col + 0.5;
          c.moveTo(x, yOf(mx)); c.lineTo(x, yOf(mn) + 0.5);
        }
      }
      c.stroke();
    }
    c.restore();
    cursor(g, f, opts.playT, tLo, tHi);
  }

  /** The old I/Q plot: I and Q symmetric around 0. */
  function drawIQ(canvas, iq, opts) {
    drawSeries(canvas, [{ data: iq.i, colour: 'rgba(47, 140, 255, 0.9)' }, { data: iq.q, colour: 'rgba(255, 159, 67, 0.8)' }], iq.t0, iq.rate, { ...opts, symmetric: true });
  }

  /** A density image (SignalMath.eye) in colour map `lut`, two symbols wide, with the symbol centre and edges marked. */
  function drawEye(canvas, e, lut, fmtY) {
    const g = setup(canvas);
    const { c, dpr } = g;
    const f = frame(g, e.lo, e.hi, 0, 2, (v) => (v === 0 ? '0' : `${v} T`), fmtY || ((v, st) => v.toFixed(Math.max(0, -Math.floor(Math.log10(st))))));
    const img = c.createImageData(e.width, e.height), px = new Uint32Array(img.data.buffer), lt = Math.log1p(e.max || 1);
    for (let k = 0; k < e.hist.length; k++) px[k] = e.hist[k] ? lut[Math.min(255, 40 + Math.floor((Math.log1p(e.hist[k]) / lt) * 215))] : 0xff080202;
    const tmp = document.createElement('canvas');
    tmp.width = e.width; tmp.height = e.height;
    tmp.getContext('2d').putImageData(img, 0, 0);
    c.imageSmoothingEnabled = true;
    c.drawImage(tmp, f.x0, f.y0, f.pw, f.ph);
    c.strokeStyle = 'rgba(255, 209, 102, 0.35)'; c.lineWidth = dpr;
    c.beginPath();
    for (const x of [0.5, 1, 1.5]) { const px2 = Math.round(f.x0 + (x / 2) * f.pw) + 0.5; c.moveTo(px2, f.y0); c.lineTo(px2, f.y0 + f.ph); }
    c.stroke();
  }

  /** A folded series (SignalMath.fold): one period per row, the first at the top; x is the time within the period. */
  function drawFold(canvas, f, lut, fmtT) {
    const g = setup(canvas);
    const { c } = g;
    const fr = frame(g, -f.rows, 0, 0, f.period, fmtT, (v) => `${Math.round(-v)}`);
    const img = c.createImageData(f.width, f.rows), px = new Uint32Array(img.data.buffer), span = f.hi - f.lo;
    for (let k = 0; k < f.img.length; k++) {
      const v = f.img[k];
      px[k] = Number.isFinite(v) ? lut[Math.max(0, Math.min(255, Math.floor(((v - f.lo) / span) * 255)))] : 0xff080202;
    }
    const tmp = document.createElement('canvas');
    tmp.width = f.width; tmp.height = f.rows;
    tmp.getContext('2d').putImageData(img, 0, 0);
    c.imageSmoothingEnabled = false;
    c.drawImage(tmp, fr.x0, fr.y0, fr.pw, fr.ph);
  }

  /** A line spectrum (SignalMath.lineSpectrum): level against frequency, the found line marked and labelled. */
  function drawLines(canvas, s, fmtHz) {
    const g = setup(canvas);
    const { c, dpr } = g;
    const n = s.db.length;
    if (!n) return;
    const sorted = Float32Array.from(s.db).sort();
    const lo = sorted[Math.floor(0.05 * (n - 1))] - 3, hi = sorted[n - 1] + 6;
    const fLo = s.freqs[0], fHi = s.freqs[n - 1];
    const f = frame(g, lo, hi, fLo, fHi, (v, st) => fmtHz(v, st), (v) => `${Math.round(v)}`);
    const xOf = (fr) => f.x0 + ((fr - fLo) / (fHi - fLo)) * f.pw, yOf = (v) => f.y0 + f.ph - ((Math.max(lo, v) - lo) / (hi - lo)) * f.ph;
    const cols = Math.max(1, Math.round(f.pw));
    c.beginPath();
    for (let col = 0; col < cols; col++) { // max per pixel column: a one-bin line must survive the drawing
      const ka = Math.floor((col * n) / cols), kb = Math.max(ka + 1, Math.floor(((col + 1) * n) / cols));
      let mx = -Infinity;
      for (let k = ka; k < kb; k++) if (s.db[k] > mx) mx = s.db[k];
      const x = f.x0 + col + 0.5;
      if (col === 0) c.moveTo(x, yOf(mx)); else c.lineTo(x, yOf(mx));
    }
    c.strokeStyle = '#2f8cff'; c.lineWidth = dpr; c.stroke();
    if (s.peak) {
      const x = xOf(s.peak.freq), y = yOf(s.peak.db);
      c.strokeStyle = '#ffd166'; c.beginPath(); c.moveTo(x, y - 4 * dpr); c.lineTo(x, f.y0); c.stroke();
      c.fillStyle = '#ffd166'; c.textAlign = x > f.x0 + f.pw * 0.7 ? 'right' : 'left'; c.textBaseline = 'top';
      c.fillText(`${fmtHz(s.peak.freq)} · ${s.peak.prominence.toFixed(0)} dB`, x + (c.textAlign === 'left' ? 4 : -4) * dpr, f.y0 + 2 * dpr);
    }
  }

  /** A cyclic domain profile (SignalMath.cyclicProfile): coherence 0..1 against cycle frequency α, the picked α and its multiples
   *  marked. */
  function drawCyclic(canvas, r, fmtHz) {
    const g = setup(canvas);
    const { c, dpr } = g;
    const n = r.coh.length, aHi = r.alphas[n - 1];
    const f = frame(g, 0, 1, 0, aHi, (v, st) => fmtHz(v, st), (v, st) => v.toFixed(st < 0.1 ? 2 : 1));
    const xOf = (a) => f.x0 + (a / aHi) * f.pw, yOf = (v) => f.y0 + f.ph - v * f.ph;
    if (r.peak) {
      c.strokeStyle = 'rgba(255, 209, 102, 0.3)'; c.lineWidth = dpr; c.setLineDash([3 * dpr, 3 * dpr]);
      c.beginPath();
      for (let m = 2; m * r.peak.alpha <= aHi; m++) { const x = Math.round(xOf(m * r.peak.alpha)) + 0.5; c.moveTo(x, f.y0); c.lineTo(x, f.y0 + f.ph); }
      c.stroke(); c.setLineDash([]);
    }
    const cols = Math.max(1, Math.round(f.pw));
    c.beginPath();
    for (let col = 0; col < cols; col++) { // max per pixel column, so a narrow feature survives
      const ka = Math.floor((col * n) / cols), kb = Math.max(ka + 1, Math.floor(((col + 1) * n) / cols));
      let mx = 0;
      for (let k = ka; k < kb; k++) if (r.coh[k] > mx) mx = r.coh[k];
      const x = f.x0 + col + 0.5;
      if (col === 0) c.moveTo(x, yOf(mx)); else c.lineTo(x, yOf(mx));
    }
    c.strokeStyle = '#2f8cff'; c.lineWidth = dpr; c.stroke();
    if (r.peak) {
      const x = xOf(r.peak.alpha), y = yOf(r.peak.coh);
      c.strokeStyle = '#ffd166'; c.beginPath(); c.moveTo(x, y - 4 * dpr); c.lineTo(x, f.y0); c.stroke();
      c.fillStyle = '#ffd166'; c.textAlign = x > f.x0 + f.pw * 0.7 ? 'right' : 'left'; c.textBaseline = 'top';
      c.fillText(`α ${fmtHz(r.peak.alpha)} · ${r.peak.coh.toFixed(2)}`, x + (c.textAlign === 'left' ? 4 : -4) * dpr, f.y0 + 2 * dpr);
    }
  }

  /** CCDF (SignalMath.ccdf): probability (log, 100 % .. 0.001 %) against dB above the average power, with the Gaussian noise curve
   *  for comparison. */
  function drawCcdf(canvas, r) {
    const g = setup(canvas);
    const { c, dpr } = g;
    const top = Math.max(4, Math.ceil(r.papr + 1));
    const f = frame(g, -5, 0, 0, top, (v) => `${v} dB`, (v) => `${+(100 * 10 ** v).toPrecision(1)}%`);
    const xOf = (d) => f.x0 + (d / top) * f.pw, yOf = (p) => f.y0 + f.ph - ((Math.log10(Math.max(1e-5, p)) + 5) / 5) * f.ph;
    c.setLineDash([4 * dpr, 3 * dpr]); c.strokeStyle = 'rgba(255, 255, 255, 0.35)'; c.lineWidth = dpr;
    c.beginPath();
    for (let k = 0; k <= 100; k++) { const d = (top * k) / 100, x = xOf(d), y = yOf(Math.exp(-(10 ** (d / 10)))); if (k === 0) c.moveTo(x, y); else c.lineTo(x, y); }
    c.stroke(); c.setLineDash([]);
    c.strokeStyle = '#2f8cff'; c.lineWidth = 1.5 * dpr;
    c.beginPath();
    r.points.forEach((pt, k) => { const x = xOf(pt.db), y = yOf(pt.prob); if (k === 0) c.moveTo(x, y); else c.lineTo(x, y); });
    c.stroke();
    c.fillStyle = FG; c.textAlign = 'right'; c.textBaseline = 'top';
    c.fillText('dashed: Gaussian noise', f.x0 + f.pw - 4 * dpr, f.y0 + 2 * dpr);
  }

  /** I/Q density: a 2-D histogram of the samples, log-scaled into the colour map `lut` (Colormaps.lut). Raw samples, no carrier or
   *  timing recovery: a view of the signal, not a demodulator. */
  function drawConstellation(canvas, iq, lut) {
    const g = setup(canvas);
    const { c, w, h, dpr } = g;
    const n = iq.i.length;
    if (!n) return;
    const side = Math.min(w, h) - 8 * dpr, ox = (w - side) / 2, oy = (h - side) / 2;
    const mags = new Float32Array(n);
    for (let k = 0; k < n; k++) mags[k] = Math.hypot(iq.i[k], iq.q[k]);
    mags.sort();
    const lim = Math.max(1e-12, mags[Math.floor(0.995 * (n - 1))] * 1.15);
    const res = Math.max(32, Math.floor(side));
    const hist = new Uint32Array(res * res);
    let top = 0;
    for (let k = 0; k < n; k++) {
      const x = Math.floor(((iq.i[k] / lim + 1) / 2) * res), y = Math.floor(((1 - iq.q[k] / lim) / 2) * res);
      if (x < 0 || y < 0 || x >= res || y >= res) continue;
      const v = ++hist[y * res + x];
      if (v > top) top = v;
    }
    const img = c.createImageData(res, res), px = new Uint32Array(img.data.buffer), lt = Math.log1p(top);
    for (let k = 0; k < hist.length; k++) px[k] = hist[k] ? lut[Math.min(255, 40 + Math.floor((Math.log1p(hist[k]) / lt) * 215))] : 0xff080202;
    const tmp = document.createElement('canvas');
    tmp.width = res; tmp.height = res;
    tmp.getContext('2d').putImageData(img, 0, 0);
    c.imageSmoothingEnabled = false;
    c.drawImage(tmp, ox, oy, side, side);
    c.strokeStyle = 'rgba(255, 255, 255, 0.18)'; c.lineWidth = dpr;
    c.strokeRect(ox, oy, side, side);
    c.beginPath(); c.moveTo(ox + side / 2, oy); c.lineTo(ox + side / 2, oy + side); c.moveTo(ox, oy + side / 2); c.lineTo(ox + side, oy + side / 2); c.stroke();
    c.fillStyle = FG; c.textAlign = 'left'; c.textBaseline = 'top';
    c.fillText(`±${lim.toPrecision(2)} FS`, ox + 4 * dpr, oy + 3 * dpr);
  }

  window.Panels = { drawPower, drawIQ, drawSeries, drawEye, drawLines, drawCcdf, drawFold, drawCyclic, drawConstellation };
})();
