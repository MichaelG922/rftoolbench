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

  /** iq: {t0, rate, i, q}; I and Q drawn as min/max envelopes per pixel column, so long windows still show their shape. */
  function drawIQ(canvas, iq, opts) {
    const g = setup(canvas);
    const n = iq.i.length;
    if (!n) return;
    let peak = 1e-12;
    for (let k = 0; k < n; k++) peak = Math.max(peak, Math.abs(iq.i[k]), Math.abs(iq.q[k]));
    const lim = peak * 1.1, tLo = iq.t0, tHi = iq.t0 + n / iq.rate;
    const f = frame(g, -lim, lim, tLo, tHi, opts.fmtT, (v, s) => v.toFixed(Math.max(0, -Math.floor(Math.log10(s)))));
    const { c, dpr } = g;
    const cols = Math.max(1, Math.round(f.pw));
    const yOf = (v) => f.y0 + f.ph / 2 - (v / lim) * (f.ph / 2);
    for (const [arr, colour] of [[iq.i, 'rgba(47, 140, 255, 0.9)'], [iq.q, 'rgba(255, 159, 67, 0.8)']]) {
      c.strokeStyle = colour; c.lineWidth = dpr;
      c.beginPath();
      if (n <= cols * 2) {
        for (let k = 0; k < n; k++) { const x = f.x0 + (k / Math.max(1, n - 1)) * f.pw, y = yOf(arr[k]); if (k === 0) c.moveTo(x, y); else c.lineTo(x, y); }
      } else {
        for (let col = 0; col < cols; col++) {
          const a = Math.floor((col * n) / cols), b = Math.max(a + 1, Math.floor(((col + 1) * n) / cols));
          let mn = Infinity, mx = -Infinity;
          for (let k = a; k < b; k++) { if (arr[k] < mn) mn = arr[k]; if (arr[k] > mx) mx = arr[k]; }
          const x = f.x0 + col + 0.5;
          c.moveTo(x, yOf(mx)); c.lineTo(x, yOf(mn) + 0.5);
        }
      }
      c.stroke();
    }
    cursor(g, f, opts.playT, tLo, tHi);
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

  window.Panels = { drawPower, drawIQ, drawConstellation };
})();
