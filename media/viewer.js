'use strict';
// IQ viewer webview: draws what the extension host computes. The waterfall is requested for exactly the visible viewport at device
// pixel resolution; while a new one streams in (coarse rows first), the previous image is drawn re-mapped to the new viewport,
// so zoom and pan respond at once. The spectrum above shows the line at the playhead.
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const saved = vscode.getState() || {};

  const FFT_SIZES = ['auto', 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144];
  const SPEEDS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 10, 30, 100];
  const VIEW_DEBOUNCE_MS = 50;

  let info = null;
  const ui = {
    fft: saved.fft || 'auto', window: saved.window || 'hann', detail: saved.detail || 'auto', rowmode: saved.rowmode || 'mean',
    colormap: saved.colormapChosen ? saved.colormap : null, // a pick from the menu sticks; otherwise the setting's default
    dbMin: saved.dbMin ?? null, dbMax: saved.dbMax ?? null, annotations: true,
    timeAxis: saved.timeAxis || 'rel', overview: saved.overview ?? true,
    // the FFT bin width the colour range was set at: when zooming changes the bin width, the noise floor per bin moves by
    // 10 log10 of the ratio, and the range follows it so noise keeps its colour
    rangeBinHz: saved.rangeBinHz ?? null,
    speed: saved.speed || 1, colormapChosen: !!saved.colormapChosen, follow: true, peakHold: false, avgTrace: true,
    liveTrace: true, minHold: false, avgDepth: saved.avgDepth || 8, refDiff: false, maskEdit: false, helpSeen: !!saved.helpSeen,
    persist: !!saved.persist, occupancy: false, codeLang: saved.codeLang || 'python',
  };
  let lut = null;
  let view = null; // {t0, t1, f0, f1}: seconds from start, Hz relative to the centre frequency
  let viewId = 0, viewTimer = null;
  let cur = null, prev = null; // waterfall images (see newImage)
  let rangeFitted = ui.dbMin !== null;
  const play = { t: saved.t || 0, playing: false, last: 0, until: null };
  const spec = { reqId: 0, inflight: false, again: false, line: null, plan: null, hold: null, min: null, avg: null, holdKey: '' };
  // the averaged trace: exponential average of the live lines, in linear power, each new line weighing 1 / ui.avgDepth
  let reference = null; // frozen trace: {freqLo (absolute Hz, left edge of column 0), colHz, binHz, data}
  // Compare With: the other recording ({name, by, offset, time, freq, notes, linked, linkZoom}) and its spectrum at the playhead
  // (like reference, or {why} when it holds nothing there)
  let compared = null, compareTrace = null;
  const link = { applying: false, last: 0, timer: null, viewLast: 0, viewTimer: null };
  let mask = null; // {points: [{f (absolute Hz), db}], binHz}: levels are per bin at binHz, moved by 10 log10 of other bin widths
  let maskDrag = null;
  const scan = { reqId: 0, running: false, events: [], selected: -1, show: true };
  // a candidates file shown over the recording (README: Candidates file format): items {id, f0, f1 (absolute Hz), t0, t1, label?, records?}
  const cands = { items: [], selected: null, show: true, ids: true, filter: '', name: '' };
  // ground truth: the truth file's boxes (SigMF annotations show as annotations), and the last score ({result, truth, byCand:
  // candidate index -> 'hit' | 'false', byTruth: truth index -> 'hit' | 'miss'}), cleared when the candidates or the truth change
  let truth = { boxes: [], name: null }, scored = null;
  const SCORE_COLOUR = { hit: '#3ddc84', false: '#ff5c5c', miss: '#ffa53d' };
  const CAND = '#4dd8ff';
  const CAND_ROWS = 2000; // rows listed at once (all of them are drawn)
  const MASK = '#ff5a36';
  const PLOT_BG = '#020208';
  let sel = null; // {t0, t1, f0, f1}
  // markers ({id, f}) and band labels ({f0, f1, label, user}), frequencies absolute (Hz); user ones are saved per recording
  let markers = [], userBands = [], annotationBands = [], nextMarker = 1;
  let markDrag = null, bandHits = []; // band bars drawn on the spectrum: [{x0, x1, y0, y1, band}] in CSS px
  const MARKER = '#3ddc84', BAND = '#c23cc2';
  const mini = { id: 0, im: null, drag: null }; // whole-recording overview image
  const meas = { reqId: 0 }; // box measurement in flight
  // time-domain window: the box, its data and derived series, the middle plot's zoom (range) and drag (span), the symbol rate and
  // grid phase, and cached analyses
  const td = { reqId: 0, data: null, box: null, derived: null, range: null, span: null, baud: 0, baudAuto: false, gridOffset: null, lineCache: {}, linesPicked: false, ccdf: null, cyclic: null, freqRange: null };
  let hover = null; // {x, y} CSS px in the waterfall
  let drag = null;
  const dirty = { wf: true, overlay: true, spec: true, axes: true, mini: true, marks: true, td: false };

  // ---------- setup ----------
  const fill = (el, items, value, label = (v) => String(v)) => {
    el.innerHTML = '';
    for (const v of items) { const o = document.createElement('option'); o.value = String(v); o.textContent = label(v); el.appendChild(o); }
    el.value = String(value);
  };
  fill($('fft'), FFT_SIZES, ui.fft);
  fill($('speed'), SPEEDS, ui.speed, (v) => `${v}×`);
  fill($('avgdepth'), [2, 4, 8, 16, 32, 64, 128], ui.avgDepth, (v) => `/${v}`);
  $('detail').value = ui.detail;
  $('rowmode').value = ui.rowmode;
  $('timeaxis').value = ui.timeAxis;
  $('overviewToggle').checked = ui.overview;
  $('persist').checked = ui.persist;

  const canvases = ['spec', 'dbaxis', 'faxis', 'taxis', 'wf', 'overlay', 'cbar', 'minimap'].reduce((m, id) => ((m[id] = $(id)), m), {});
  const ctx = Object.fromEntries(Object.entries(canvases).map(([k, c]) => [k, c.getContext('2d')]));

  function size(c) {
    const r = c.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; return true; }
    return false;
  }
  function resize() {
    let changed = false;
    for (const c of Object.values(canvases)) changed = size(c) || changed;
    if (changed) { Object.keys(dirty).forEach((k) => (dirty[k] = true)); dirty.td = !!td.data; requestView(); requestSpectrum(); }
  }
  new ResizeObserver(resize).observe($('plots'));

  // the view per recording, kept by the host (rftoolbench.rememberView) so it survives closing the tab: sent once changes settle
  let viewSaveTimer = null;
  function saveView() {
    clearTimeout(viewSaveTimer); viewSaveTimer = null;
    if (!info || info.missing.length || !view) return;
    vscode.postMessage({ type: 'saveView', state: {
      view, t: play.t, sampleRate: info.sampleRate, sampleCount: info.sampleCount, dbMin: ui.dbMin, dbMax: ui.dbMax, rangeBinHz: ui.rangeBinHz,
    } });
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden && (viewSaveTimer || play.playing)) saveView(); });
  window.addEventListener('pagehide', () => { if (viewSaveTimer || play.playing) saveView(); });

  function persist() {
    clearTimeout(viewSaveTimer);
    viewSaveTimer = setTimeout(saveView, 400);
    vscode.setState({
      fileName: info && info.fileName, view, t: play.t, fft: ui.fft, window: ui.window, detail: ui.detail, rowmode: ui.rowmode,
      colormap: ui.colormap, colormapChosen: ui.colormapChosen, dbMin: ui.dbMin, dbMax: ui.dbMax, rangeBinHz: ui.rangeBinHz, speed: ui.speed,
      timeAxis: ui.timeAxis, overview: ui.overview, avgDepth: ui.avgDepth, helpSeen: ui.helpSeen, persist: ui.persist, codeLang: ui.codeLang,
    });
  }

  const fontFamily = () => getComputedStyle(document.body).fontFamily || 'sans-serif';

  // ---------- formatting ----------
  function fmtHz(hz, step) {
    const a = Math.max(Math.abs(hz), Math.abs(step || 0));
    const [unit, div] = a >= 1e9 ? ['GHz', 1e9] : a >= 1e6 ? ['MHz', 1e6] : a >= 1e3 ? ['kHz', 1e3] : ['Hz', 1];
    const dec = Math.max(0, Math.min(9, Math.ceil(-Math.log10((step || 1) / div) - 1e-9))); // to 1 Hz unless a step is given
    return `${(hz / div).toFixed(dec)} ${unit}`;
  }
  function fmtRate(sps) { return fmtHz(sps).replace(/\.?0+ /, ' ').replace('Hz', 'sps'); }
  function fmtTime(s, step) {
    const dec = step ? Math.max(0, Math.min(6, Math.ceil(-Math.log10(step) - 1e-9))) : 3;
    if (info && info.duration >= 120 && (!step || step >= 1)) {
      const m = Math.floor(s / 60), r = s - 60 * m;
      return `${m}:${r.toFixed(dec).padStart(dec ? 3 + dec : 2, '0')}`;
    }
    return `${s.toFixed(dec)} s`;
  }
  function absTime(s) {
    if (!info || !info.datetime) return '';
    const t0 = Date.parse(info.datetime);
    return Number.isNaN(t0) ? '' : new Date(t0 + s * 1000).toISOString().slice(11, 23) + 'Z';
  }
  const absFreq = (f) => (info ? info.centerFreq : 0) + f;
  const relFreq = (f) => f - (info ? info.centerFreq : 0);
  const startEpoch = () => (info && info.datetime ? Date.parse(info.datetime) / 1000 : NaN);
  const utc = () => ui.timeAxis === 'utc' && Number.isFinite(startEpoch());
  /** Wall-clock UTC of recording time s: [HH:MM:SS, fraction ('.fff' to the step's precision, or '')]. */
  function utcParts(s, step = 0.001) {
    const epoch = startEpoch() + s, whole = Math.floor(epoch);
    const dec = step < 1 ? Math.min(6, Math.ceil(-Math.log10(step) - 1e-9)) : 0;
    const frac = dec ? (epoch - whole).toFixed(dec).slice(1) : '';
    return [new Date(whole * 1000).toISOString().slice(11, 19), frac === '.' ? '' : frac];
  }
  /** Recording time as the time axis shows it: UTC wall clock or seconds from the start. */
  function fmtT(s, step) { if (!utc()) return fmtTime(s, step); const [a, b] = utcParts(s, step); return a + b; }
  function niceStep(span, count) {
    const raw = span / Math.max(1, count), p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
    return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
  }

  // ---------- viewport ----------
  function fullView() { return { t0: 0, t1: info.duration, f0: -info.sampleRate / 2, f1: info.sampleRate / 2 }; }
  function clampView(v) {
    const fs = info.sampleRate, dur = info.duration;
    const minT = Math.min(dur, 64 / fs), minF = fs / 2 ** 22;
    let tspan = Math.min(dur, Math.max(minT, v.t1 - v.t0)), fspan = Math.min(fs, Math.max(minF, v.f1 - v.f0));
    let t0 = Math.min(Math.max(0, v.t0), dur - tspan), f0 = Math.min(Math.max(-fs / 2, v.f0), fs / 2 - fspan);
    if (!(tspan > 0)) { t0 = 0; tspan = dur || 1; }
    return { t0, t1: t0 + tspan, f0, f1: f0 + fspan };
  }
  function setView(v) {
    view = clampView(v);
    Object.keys(dirty).forEach((k) => (dirty[k] = true));
    requestView();
    requestSpectrum();
    linkView();
    persist();
  }
  const wfCss = () => canvases.overlay.getBoundingClientRect();
  const xToF = (x, w) => view.f0 + (x / w) * (view.f1 - view.f0);
  const yToT = (y, h) => view.t0 + (y / h) * (view.t1 - view.t0);
  const fToX = (f, w) => ((f - view.f0) / (view.f1 - view.f0)) * w;
  const tToY = (t, h) => ((t - view.t0) / (view.t1 - view.t0)) * h;

  function requestView() {
    if (!info || info.missing.length || !view) return;
    clearTimeout(viewTimer);
    viewTimer = setTimeout(() => {
      viewId++;
      vscode.postMessage({
        type: 'view', viewId, ...view, rows: canvases.wf.height, cols: canvases.wf.width,
        fftSize: ui.fft, window: ui.window, detail: ui.detail,
      });
    }, VIEW_DEBOUNCE_MS);
  }

  // ---------- waterfall images ----------
  function newImage(id, plan) {
    const rows = plan.rows, cols = plan.outCols;
    const canvas = document.createElement('canvas');
    canvas.width = cols; canvas.height = rows;
    const c2 = canvas.getContext('2d');
    const img = c2.createImageData(cols, rows);
    return {
      viewId: id, plan, rows, cols, canvas, c2, img, px: new Uint32Array(img.data.buffer),
      mean: new Float32Array(rows * cols), peak: new Float32Array(rows * cols),
      have: new Uint8Array(rows), src: new Int32Array(rows).fill(-1), count: 0, done: false,
    };
  }

  /** Each row not yet computed shows the nearest computed row above it (below, before the first): recolours rows whose source
   *  changed, plus `updated` ones, and returns [first, last] dirty row or null. */
  function refill(im, updated) {
    let lo = Infinity, hi = -1, last = -1, firstHave = -1;
    for (let r = 0; r < im.rows; r++) if (im.have[r]) { firstHave = r; break; }
    for (let r = 0; r < im.rows; r++) {
      if (im.have[r]) last = r;
      const s = last >= 0 ? last : firstHave;
      if (s !== im.src[r] || updated.has(s)) {
        im.src[r] = s;
        colourRow(im, r);
        if (r < lo) lo = r;
        if (r > hi) hi = r;
      }
    }
    return hi >= 0 ? [lo, hi] : null;
  }

  function colourRow(im, r) {
    const s = im.src[r], cols = im.cols, o = r * cols;
    if (s < 0) { im.px.fill(0, o, o + cols); return; }
    const data = ui.rowmode === 'peak' ? im.peak : im.mean, so = s * cols;
    // an image at another bin width (the overview) sits 10 log10(ratio) away from the range's: shift so noise matches
    const shift = im.binShift && ui.rangeBinHz ? 10 * Math.log10(im.plan.binHz / ui.rangeBinHz) : 0;
    const lo = ui.dbMin + shift, k = 255 / Math.max(1e-6, ui.dbMax - ui.dbMin), px = im.px, table = lut;
    for (let c = 0; c < cols; c++) {
      let i = ((data[so + c] - lo) * k) | 0;
      i = i < 0 ? 0 : i > 255 ? 255 : i;
      px[o + c] = table[i];
    }
  }

  function recolourAll(im) {
    if (!im) return;
    for (let r = 0; r < im.rows; r++) colourRow(im, r);
    im.c2.putImageData(im.img, 0, 0);
  }

  function onRows(msg) {
    if (!cur || msg.viewId !== cur.viewId) return;
    const rows = toArray(msg.rows, Int32Array), mean = toArray(msg.mean, Float32Array), peak = toArray(msg.peak, Float32Array);
    const cols = cur.cols, updated = new Set();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      cur.mean.set(mean.subarray(i * cols, (i + 1) * cols), r * cols);
      cur.peak.set(peak.subarray(i * cols, (i + 1) * cols), r * cols);
      if (!cur.have[r]) { cur.have[r] = 1; cur.count++; }
      updated.add(r);
    }
    if (!rangeFitted || ui.dbMin === null) { fitRange(); return; } // first rows of a new recording: they are spread over its whole span
    const span = refill(cur, updated);
    if (span) cur.c2.putImageData(cur.img, 0, 0, 0, span[0], cols, span[1] - span[0] + 1);
    if (cur.count) prev = null;
    dirty.wf = true;
    if (ui.persist || ui.occupancy) dirty.spec = true; // both are built from these rows
    status();
  }

  function toArray(x, T) {
    if (x instanceof T) return x;
    if (ArrayBuffer.isView(x)) return new T(x.buffer, x.byteOffset, x.byteLength / T.BYTES_PER_ELEMENT);
    if (x instanceof ArrayBuffer) return new T(x);
    return T.from(Object.values(x));
  }

  /** Colour range from the current image: the noise (median bin) low on the scale -- navy with blue speckle in the nightfire
   *  map --, the ceiling just over the strongest bins. */
  function fitRange() {
    const im = cur;
    if (!im || !im.count) return;
    const data = ui.rowmode === 'peak' ? im.peak : im.mean, vals = [];
    const stride = Math.max(1, Math.floor((im.count * im.cols) / 200000));
    for (let r = 0; r < im.rows; r++) {
      if (!im.have[r]) continue;
      for (let c = 0; c < im.cols; c += stride) { const v = data[r * im.cols + c]; if (Number.isFinite(v) && v > -290) vals.push(v); }
    }
    if (!vals.length) return;
    vals.sort((a, b) => a - b);
    const q = (p) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))];
    ui.dbMin = Math.floor(q(0.5) - 3);
    ui.dbMax = Math.ceil(Math.max(q(0.9995) + 3, ui.dbMin + 20));
    rangeFitted = true;
    ui.rangeBinHz = im.plan.binHz;
    showRange();
    im.src.fill(-1);
    refill(im, new Set());
    im.c2.putImageData(im.img, 0, 0);
    if (prev) recolourAll(prev);
    if (mini.im) { mini.im.src.fill(-1); refill(mini.im, new Set()); mini.im.c2.putImageData(mini.im.img, 0, 0); }
    Object.keys(dirty).forEach((k) => (dirty[k] = true));
    persist();
  }

  function showRange() { $('dbmin').value = Math.round(ui.dbMin); $('dbmax').value = Math.round(ui.dbMax); }

  /** Moves the colour range with the bin width of a new plan (see ui.rangeBinHz). */
  function followBinWidth(binHz) {
    if (ui.dbMin === null || !ui.rangeBinHz || binHz === ui.rangeBinHz) { if (ui.dbMin !== null) ui.rangeBinHz ??= binHz; return; }
    const d = 10 * Math.log10(binHz / ui.rangeBinHz);
    ui.dbMin += d; ui.dbMax += d; ui.rangeBinHz = binHz;
    showRange();
    if (prev) recolourAll(prev);
    Object.keys(dirty).forEach((k) => (dirty[k] = true));
  }

  function drawImageMapped(c, im, w, h) {
    const p = im.plan, tspan = view.t1 - view.t0, fspan = view.f1 - view.f0;
    const fA = p.freqLo, fB = p.freqLo + im.cols * p.colHz;
    const dx = ((fA - view.f0) / fspan) * w, dw = ((fB - fA) / fspan) * w;
    const dy = ((p.t0 - view.t0) / tspan) * h, dh = ((p.t1 - p.t0) / tspan) * h;
    c.drawImage(im.canvas, dx, dy, dw, dh);
  }

  function drawWaterfall() {
    const c = ctx.wf, w = canvases.wf.width, h = canvases.wf.height;
    c.fillStyle = PLOT_BG;
    c.fillRect(0, 0, w, h);
    if (!view) return;
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    if (prev) drawImageMapped(c, prev, w, h);
    if (cur && cur.count) drawImageMapped(c, cur, w, h);
  }

  // ---------- overlay: playhead, selection, annotations, crosshair ----------
  // the overlay's labels this frame, so none is drawn over another (#15): each takes the first free line at or below where it
  // belongs, within its box; with none free it is left out (hover or select the box to read it). The band bars' lanes are taken.
  // (indexed in a grid of 128 x 16 pixel cells: a thousand candidates' labels stay cheap)
  let labelsPlaced = new Map();
  const LABEL_TRIES = 12;
  const gridKeys = (x0, x1, y0, y1, fn) => {
    for (let gy = Math.floor(y0 / 16); gy <= Math.floor((y1 - 1e-6) / 16); gy++) for (let gx = Math.floor(x0 / 128); gx <= Math.floor((x1 - 1e-6) / 128); gx++) fn(`${gx},${gy}`);
  };
  function reserveLabel(r) { gridKeys(r.x0, r.x1, r.y0, r.y1, (k) => { const a = labelsPlaced.get(k); if (a) a.push(r); else labelsPlaced.set(k, [r]); }); }
  /** Text with its top-left at (x, y), or on a free line below it down to yMax (at most LABEL_TRIES lines). force: drawn even
   *  with no free line (on a backing, over whatever is there): the selected box's. -> whether drawn. */
  function placeLabel(c, text, x, y, yMax, dpr, force = false) {
    const tw = c.measureText(text).width, lh = 13 * dpr;
    const free = (y0) => {
      let ok = true;
      gridKeys(x, x + tw, y0, y0 + lh, (k) => { if (ok) for (const r of labelsPlaced.get(k) || []) if (x < r.x1 && x + tw > r.x0 && y0 < r.y1 && y0 + lh > r.y0) { ok = false; break; } });
      return ok;
    };
    let at = y;
    for (let n = 1; !free(at) && n < LABEL_TRIES && at + 2 * lh <= Math.max(yMax, y + lh); n++) at += lh;
    if (!free(at)) {
      if (!force) return false;
      at = y;
      const fill = c.fillStyle;
      c.fillStyle = 'rgba(0, 0, 0, 0.75)'; c.fillRect(x - dpr, at - dpr, tw + 2 * dpr, lh);
      c.fillStyle = fill;
    }
    c.textBaseline = 'top';
    c.fillText(text, x, at);
    reserveLabel({ x0: x, x1: x + tw, y0: at, y1: at + lh });
    return true;
  }

  function drawOverlay() {
    const c = ctx.overlay, w = canvases.overlay.width, h = canvases.overlay.height, dpr = window.devicePixelRatio || 1;
    c.clearRect(0, 0, w, h);
    if (!view) return;
    { const lay = bandLayout(w, dpr); labelsPlaced = new Map(); for (const v of lay.items) reserveLabel({ x0: v.x0, x1: v.x1, y0: v.y, y1: v.y + lay.barH }); }
    c.font = `${11 * dpr}px ${fontFamily()}`;
    // the selected candidate's label first of all: it is the one being looked at (#15)
    const selLabel = selectedCandLabel(c, w, h, dpr);
    if (ui.annotations && info.annotations.length) {
      c.lineWidth = dpr;
      for (const a of info.annotations) {
        const t0 = a.sampleStart / info.sampleRate, t1 = a.sampleCount === null ? info.duration : (a.sampleStart + a.sampleCount) / info.sampleRate;
        const f0 = a.freqLo === null ? -info.sampleRate / 2 : a.freqLo - info.centerFreq;
        const f1 = a.freqHi === null ? info.sampleRate / 2 : a.freqHi - info.centerFreq;
        const x0 = fToX(f0, w), x1 = fToX(f1, w), y0 = tToY(t0, h), y1 = tToY(t1, h);
        if (x1 < 0 || x0 > w || y1 < 0 || y0 > h) continue;
        c.strokeStyle = 'rgba(120, 220, 255, 0.85)';
        c.strokeRect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
        if (a.label) { c.fillStyle = 'rgba(120, 220, 255, 0.95)'; placeLabel(c, a.label, Math.max(2, x0 + 3 * dpr), Math.max(0, y0) + 2 * dpr, Math.min(h, y1), dpr); }
      }
    }
    if (sel) {
      const x0 = fToX(sel.f0, w), x1 = fToX(sel.f1, w), y0 = tToY(sel.t0, h), y1 = tToY(sel.t1, h);
      placeSelPanel({ x0: x0 / dpr, x1: x1 / dpr, y0: y0 / dpr, y1: y1 / dpr });
      c.fillStyle = 'rgba(255, 209, 102, 0.12)';
      c.fillRect(x0, y0, x1 - x0, y1 - y0);
      c.strokeStyle = '#ffd166';
      c.lineWidth = 1.5 * dpr;
      c.setLineDash([5 * dpr, 3 * dpr]);
      c.strokeRect(x0, y0, x1 - x0, y1 - y0);
      c.setLineDash([]);
    }
    drawMarkers(c, w, h, dpr, false);
    drawEvents(c, w, h, dpr);
    drawTruth(c, w, h, dpr);
    drawCandidates(c, w, h, dpr, selLabel);
    for (const b of allBands()) { // faint band edges down the waterfall; the labelled bars sit at its top
      c.strokeStyle = 'rgba(194, 60, 194, 0.35)'; c.lineWidth = dpr; c.setLineDash([4 * dpr, 4 * dpr]);
      for (const f of [b.f0, b.f1]) { const x = Math.round(fToX(relFreq(f), w)) + 0.5; c.beginPath(); c.moveTo(x, 0); c.lineTo(x, h); c.stroke(); }
      c.setLineDash([]);
    }
    drawBandBars(c, w, dpr, dpr);
    const py = tToY(play.t, h);
    if (py >= 0 && py <= h) {
      c.strokeStyle = '#ff4d6d';
      c.lineWidth = 1.5 * dpr;
      c.beginPath(); c.moveTo(0, py); c.lineTo(w, py); c.stroke();
    }
    if (hover && !drag) {
      c.strokeStyle = 'rgba(255, 255, 255, 0.35)';
      c.lineWidth = dpr;
      c.beginPath();
      c.moveTo(hover.x * dpr, 0); c.lineTo(hover.x * dpr, h);
      c.moveTo(0, hover.y * dpr); c.lineTo(w, hover.y * dpr);
      c.stroke();
    }
  }

  /** dB colour legend in its own column right of the waterfall. */
  function drawColourBar(fg, font) {
    const c = ctx.cbar, w = canvases.cbar.width, h = canvases.cbar.height, dpr = window.devicePixelRatio || 1;
    c.clearRect(0, 0, w, h);
    if (ui.dbMin === null || !lut) return;
    const bw = 10 * dpr, top = 6 * dpr, bot = h - 6 * dpr, x = 3 * dpr;
    for (let y = Math.floor(top); y < bot; y++) { c.fillStyle = Colormaps.css(lut, Math.round(((bot - y) / (bot - top)) * 255)); c.fillRect(x, y, bw, 1); }
    c.fillStyle = fg; c.font = font; c.textAlign = 'left'; c.textBaseline = 'middle';
    const step = niceStep(ui.dbMax - ui.dbMin, (bot - top) / (40 * dpr));
    for (let d = Math.ceil(ui.dbMin / step) * step; d <= ui.dbMax; d += step) {
      const y = bot - ((d - ui.dbMin) / (ui.dbMax - ui.dbMin)) * (bot - top);
      c.fillRect(x + bw, Math.round(y), 3 * dpr, dpr);
      c.fillText(String(Math.round(d)), x + bw + 5 * dpr, Math.min(bot, Math.max(top, y)));
    }
  }

  // ---------- spectrum ----------
  const diffRef = () => reference || (compareTrace && compareTrace.data ? compareTrace : null);
  const diffMode = () => ui.refDiff && diffRef();
  function specRange() { return diffMode() ? [-30, 30] : [ui.dbMin - 10, ui.dbMax + 10]; }
  /** The trace the markers, mask and reference work from: the average when shown, else the live line. */
  const primaryTrace = () => (ui.avgTrace && spec.avg ? spec.avg : ui.liveTrace ? spec.line : null);
  function maskAt(points, f) {
    if (f <= points[0].f) return points[0].db;
    for (let i = 1; i < points.length; i++) {
      if (f <= points[i].f) { const a = points[i - 1], b = points[i]; return a.db + ((f - a.f) / (b.f - a.f || 1)) * (b.db - a.db); }
    }
    return points[points.length - 1].db;
  }

  // a filter's response (Show Filter Response -> Overlay): its gain in dB, 0 dB at the top of the spectrum plot, at absolute
  // frequencies {name, f: Hz[], db: dB[] (peak 0)}
  let filterOverlay = null;
  function drawFilterOverlay(c, w, h, dpr, lo, hi) {
    const fo = filterOverlay, fc = info.centerFreq || 0, yOf = (db) => ((-db) / (hi - lo)) * h;
    c.beginPath();
    let pen = false;
    for (let i = 0; i < fo.f.length; i++) {
      const x = fToX(fo.f[i] - fc, w);
      if (x < -w || x > 2 * w || !Number.isFinite(fo.db[i])) { pen = false; continue; }
      const y = Math.min(h + dpr, yOf(fo.db[i]));
      if (pen) c.lineTo(x, y); else c.moveTo(x, y);
      pen = true;
    }
    c.strokeStyle = 'rgba(120, 255, 140, 0.9)'; c.lineWidth = 1.5 * dpr; c.setLineDash([6 * dpr, 3 * dpr]); c.stroke(); c.setLineDash([]);
    c.fillStyle = 'rgba(120, 255, 140, 0.9)'; c.font = `${10 * dpr}px ${fontFamily()}`;
    caption(c, `${fo.name} (0 dB = top)`, 'left', dpr);
  }

  // the spectrum's captions stack down each top corner, under the band bars (#15)
  let captionY = { left: 0, right: 0 };
  function caption(c, text, side, dpr) {
    c.textBaseline = 'top'; c.textAlign = side;
    c.fillText(text, side === 'left' ? 6 * dpr : c.canvas.width - 6 * dpr, captionY[side]);
    captionY[side] += 13 * dpr;
    c.textBaseline = 'alphabetic'; c.textAlign = 'left';
  }

  function drawSpectrum() {
    const c = ctx.spec, w = canvases.spec.width, h = canvases.spec.height, dpr = window.devicePixelRatio || 1;
    c.fillStyle = PLOT_BG;
    c.fillRect(0, 0, w, h);
    if (!view || ui.dbMin === null) return;
    { const top = bandLayout(w, dpr).bottom + 3 * dpr; captionY = { left: top, right: top }; }
    const [lo, hi] = specRange(), yOf = (db) => h - ((db - lo) / (hi - lo)) * h;
    c.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    c.lineWidth = 1;
    const dbStep = niceStep(hi - lo, h / (28 * dpr));
    for (let d = Math.ceil(lo / dbStep) * dbStep; d <= hi; d += dbStep) { const y = Math.round(yOf(d)) + 0.5; c.beginPath(); c.moveTo(0, y); c.lineTo(w, y); c.stroke(); }
    const fstep = niceStep(view.f1 - view.f0, w / (110 * dpr));
    const fc = info.centerFreq;
    for (let f = Math.ceil((view.f0 + fc) / fstep) * fstep; f <= view.f1 + fc; f += fstep) { const x = Math.round(fToX(f - fc, w)) + 0.5; c.beginPath(); c.moveTo(x, 0); c.lineTo(x, h); c.stroke(); }
    if (sel) { c.fillStyle = 'rgba(255, 209, 102, 0.10)'; const x0 = fToX(sel.f0, w), x1 = fToX(sel.f1, w); c.fillRect(x0, 0, x1 - x0, h); }
    const p = spec.plan;
    if (!p || !spec.line) return;
    const colF = (i) => p.freqLo + (i + 0.5) * p.colHz;
    const path = (n, value) => { // a polyline over the columns, broken where value() is not a number
      c.beginPath();
      let pen = false;
      for (let i = 0; i < n; i++) {
        const v = value(i);
        if (!Number.isFinite(v)) { pen = false; continue; }
        const x = fToX(colF(i), w), y = yOf(v);
        if (pen) c.lineTo(x, y); else c.moveTo(x, y);
        pen = true;
      }
    };
    const stroke = (colour, width, dash) => { c.strokeStyle = colour; c.lineWidth = width * dpr; c.setLineDash(dash ? dash.map((d) => d * dpr) : []); c.stroke(); c.setLineDash([]); };
    const n = spec.line.length;
    // the reference at this column's frequency, moved to this bin width (it may have been frozen at another zoom)
    // A frozen reference is moved to this bin width, so noise levels compare. A compared recording is not: a tone reads the same
    // at any bin width, and its FFT may not reach this one (a narrow extraction has too few bins); the label says when noise
    // levels then differ.
    const traceAt = (tr) => {
      if (tr === reference) {
        const adjust = 10 * Math.log10(p.binHz / tr.binHz);
        return (i) => {
          const j = Math.floor((absFreq(colF(i)) - tr.freqLo) / tr.colHz);
          return j >= 0 && j < tr.data.length ? tr.data[j] + adjust : NaN;
        };
      }
      // a compared recording: the peak of its columns under this one, as the waterfall pools (narrower columns sampled one per
      // column would skip a tone's peak)
      return (i) => {
        const lo = absFreq(colF(i) - p.colHz / 2) - tr.freqLo, hi = absFreq(colF(i) + p.colHz / 2) - tr.freqLo;
        const j0 = Math.max(0, Math.floor(lo / tr.colHz)), j1 = Math.min(tr.data.length - 1, Math.ceil(hi / tr.colHz) - 1);
        if (j1 < j0) return NaN;
        let m = -Infinity;
        for (let j = j0; j <= j1; j++) if (tr.data[j] > m) m = tr.data[j];
        return m;
      };
    };
    const refAt = reference && traceAt(reference);
    const primary = primaryTrace();
    if (ui.persist && !diffMode()) drawPersistence(c, w, h, lo, hi);
    if (diffMode()) {
      c.strokeStyle = 'rgba(255, 255, 255, 0.35)'; c.lineWidth = dpr;
      c.beginPath(); c.moveTo(0, yOf(0)); c.lineTo(w, yOf(0)); c.stroke();
      const at = traceAt(diffRef());
      if (primary) { path(n, (i) => primary[i] - at(i)); stroke('#4dd0e1', 1.5); }
    } else {
      if (ui.peakHold && spec.hold) { path(n, (i) => spec.hold[i]); stroke('rgba(255, 170, 60, 0.85)', 1); }
      if (ui.minHold && spec.min) { path(n, (i) => spec.min[i]); stroke('rgba(77, 208, 225, 0.85)', 1); }
      if (reference) { path(n, refAt); stroke('rgba(200, 200, 210, 0.75)', 1.25, [5, 3]); }
      // the averaged trace in blue over a thin white live trace
      if (primary) {
        path(n, (i) => primary[i]);
        c.lineTo(fToX(colF(n - 1), w), h); c.lineTo(fToX(colF(0), w), h); c.closePath();
        c.fillStyle = 'rgba(47, 140, 255, 0.16)'; c.fill();
      }
      if (ui.liveTrace && primary !== spec.line) { path(n, (i) => spec.line[i]); stroke('rgba(240, 240, 240, 0.85)', 1); }
      if (primary) { path(n, (i) => primary[i]); stroke('#2f8cff', 1.5); }
      // the compared recording on top: where the two agree it would otherwise be hidden
      if (compareTrace && compareTrace.data) { path(n, traceAt(compareTrace)); stroke('rgba(255, 121, 198, 0.9)', 1.25, [6, 2]); }
      if (mask) drawMask(c, w, h, dpr, yOf, primary, colF);
    }
    if (filterOverlay) drawFilterOverlay(c, w, h, dpr, lo, hi);
    if (compared) {
      const binDb = compareTrace && compareTrace.data ? 10 * Math.log10(p.binHz / compareTrace.binHz) : 0;
      const label = `${diffMode() && !reference ? 'live − ' : ''}${compared.name}${compareTrace && compareTrace.why ? `: ${compareTrace.why}` : ''}`
        + (Math.abs(binDb) >= 1 ? ` (bins ${fmtHz(compareTrace.binHz)} vs ${fmtHz(p.binHz)}: its noise ${binDb > 0 ? `${binDb.toFixed(1)} dB lower` : `${(-binDb).toFixed(1)} dB higher`})` : '');
      c.font = `${10 * dpr}px ${fontFamily()}`; c.fillStyle = 'rgba(255, 121, 198, 0.95)';
      caption(c, label, 'right', dpr);
    }
    if (ui.occupancy && mask && !diffMode()) drawOccupancy(c, w, h, dpr);
    c.font = `${10 * dpr}px ${fontFamily()}`;
    drawMarkers(c, w, h, dpr, true);
    bandHits = drawBandBars(c, w, dpr, dpr);
    if (hover) { c.strokeStyle = 'rgba(255, 255, 255, 0.35)'; c.lineWidth = dpr; c.beginPath(); c.moveTo(hover.x * dpr, 0); c.lineTo(hover.x * dpr, h); c.stroke(); }
  }

  // ---------- persistence and occupancy (from the waterfall rows in view) ----------
  const persistCache = { key: '', canvas: null }, occCache = { key: '', occ: null };
  /** The visible waterfall's rows as a density image behind the traces: per frequency column, how often each level occurred.
   *  Levels are moved to the spectrum's bin width (the waterfall may be computed at another), like the reference trace. */
  // Every FFT frame of the view, counted by the workers (session.persist). Until it arrives for the current view, the waterfall
  // rows stand in: each of those is already an average of many frames, so short bursts read lower than they are.
  const pframes = { want: '', key: '', reqId: 0, msg: null, timer: 0, canvas: null, drawn: '' };
  function persistImage(hist, cols, levels, max, cv) {
    cv.width = cols; cv.height = levels;
    const c2 = cv.getContext('2d'), img = c2.createImageData(cols, levels), px = new Uint32Array(img.data.buffer);
    const lt = Math.log1p(max || 1);
    for (let k = 0; k < hist.length; k++) px[k] = hist[k] ? (lut[Math.min(255, 30 + Math.floor((Math.log1p(hist[k]) / lt) * 225))] & 0x00ffffff) | 0xd0000000 : 0;
    c2.putImageData(img, 0, 0);
  }
  function drawPersistence(c, w, h, lo, hi) {
    const levels = Math.max(32, Math.min(256, Math.round(h / 2)));
    const want = [view.t0, view.t1, view.f0, view.f1, canvases.spec.width, ui.fft, ui.window, lo, hi, levels].join(':');
    if (pframes.msg && pframes.key === want) {
      const m = pframes.msg, cols = m.plan.outCols;
      if (pframes.drawn !== `${want}:${ui.colormap}`) {
        let max = 0;
        for (let k = 0; k < m.hist.length; k++) if (m.hist[k] > max) max = m.hist[k];
        persistImage(m.hist, cols, m.levels, max, pframes.canvas || (pframes.canvas = document.createElement('canvas')));
        pframes.drawn = `${want}:${ui.colormap}`;
      }
      const x0 = fToX(m.plan.freqLo, w), x1 = fToX(m.plan.freqLo + cols * m.plan.colHz, w), dpr = devicePixelRatio || 1;
      c.imageSmoothingEnabled = false;
      c.drawImage(pframes.canvas, x0, 0, x1 - x0, h);
      const label = `persistence · ${m.frames.toLocaleString()} FFT frames${m.sampled ? ' (evenly spaced)' : ''}`;
      c.font = `${10 * dpr}px ${fontFamily()}`; c.textAlign = 'left'; c.textBaseline = 'bottom';
      c.fillStyle = 'rgba(0, 0, 0, 0.7)'; c.fillRect(2 * dpr, h - 17 * dpr, c.measureText(label).width + 8 * dpr, 15 * dpr);
      c.fillStyle = 'rgba(255, 255, 255, 0.85)'; c.fillText(label, 6 * dpr, h - 4 * dpr);
      return;
    }
    if (pframes.want !== want) { // ask for it once the view has settled
      pframes.want = want;
      clearTimeout(pframes.timer);
      pframes.timer = setTimeout(() => {
        if (!ui.persist || !info || info.missing.length) return;
        vscode.postMessage({ type: 'persist', reqId: ++pframes.reqId, t0: view.t0, t1: view.t1, f0: view.f0, f1: view.f1, cols: canvases.spec.width, fftSize: ui.fft, window: ui.window, lo, hi, levels });
        pframes.pending = want;
      }, 300);
    }
    drawRowPersistence(c, w, h, lo, hi);
  }
  function onPersist(msg) {
    if (msg.reqId !== pframes.reqId) return;
    pframes.msg = { ...msg, hist: toArray(msg.hist, Uint32Array) };
    pframes.key = pframes.pending;
    pframes.drawn = '';
    dirty.spec = true;
  }
  function drawRowPersistence(c, w, h, lo, hi) {
    const im = cur && cur.count ? cur : prev;
    if (!im || !im.count || !spec.plan) return;
    const p = im.plan, shift = 10 * Math.log10(spec.plan.binHz / p.binHz), levels = Math.max(32, Math.min(256, Math.round(h / 2)));
    const key = `${im.viewId}:${im.count}:${ui.rowmode}:${lo}:${hi}:${levels}:${shift.toFixed(3)}:${ui.colormap}`;
    if (persistCache.key !== key) {
      const data = ui.rowmode === 'peak' ? im.peak : im.mean;
      const d = SignalMath.persistence(data, im.rows, im.cols, lo - shift, hi - shift, levels, (r) => im.have[r] === 1);
      persistImage(d.hist, im.cols, levels, d.max, persistCache.canvas || (persistCache.canvas = document.createElement('canvas')));
      persistCache.key = key;
    }
    const x0 = fToX(p.freqLo, w), x1 = fToX(p.freqLo + im.cols * p.colHz, w);
    c.imageSmoothingEnabled = false;
    c.drawImage(persistCache.canvas, x0, 0, x1 - x0, h);
  }

  /** The share of the visible waterfall rows in which each column is above the mask, as a green line on a 0-100 % scale. */
  function drawOccupancy(c, w, h, dpr) {
    const im = cur && cur.count ? cur : prev;
    if (!im || !im.count) return;
    const p = im.plan;
    // a Flat (mean-based) mask: raised to where noise reaches in one row in a thousand, for what the rows hold (#19): as the
    // scan raises it, the margin is then over the noise's own spread
    const raise = mask.basis === 'mean' ? SignalMath.noiseQuantileDb(p.frames, p.pool, ui.rowmode === 'peak' ? 'peak' : 'mean') : 0;
    const shift = 10 * Math.log10(p.binHz / mask.binHz) + raise, fLo = mask.points[0].f, fHi = mask.points[mask.points.length - 1].f;
    const thr = (col) => { const f = absFreq(p.freqLo + (col + 0.5) * p.colHz); return f < fLo || f > fHi ? Infinity : maskAt(mask.points, f) + shift; };
    const key = `${im.viewId}:${im.count}:${ui.rowmode}:${JSON.stringify(mask)}`;
    if (occCache.key !== key) {
      occCache.key = key;
      occCache.occ = SignalMath.occupancy(ui.rowmode === 'peak' ? im.peak : im.mean, im.rows, im.cols, thr, (r) => im.have[r] === 1);
    }
    const occ = occCache.occ;
    const yOf = (v) => h - 4 * dpr - v * (h - 16 * dpr);
    c.beginPath();
    let pen = false, sum = 0, cnt = 0;
    for (let i = 0; i < occ.length; i++) {
      if (!Number.isFinite(occ[i])) { pen = false; continue; }
      sum += occ[i]; cnt++;
      const x = fToX(p.freqLo + (i + 0.5) * p.colHz, w), y = yOf(occ[i]);
      if (pen) c.lineTo(x, y); else c.moveTo(x, y);
      pen = true;
    }
    c.strokeStyle = '#3ddc84'; c.lineWidth = 1.25 * dpr; c.stroke();
    c.fillStyle = '#3ddc84'; c.font = `${10 * dpr}px ${fontFamily()}`; c.textBaseline = 'top';
    caption(c, `Occupancy above the mask${cnt ? ` · mean ${(100 * sum / cnt).toFixed(1)} % over its span` : ''}${raise > 0 ? ` · cut ${raise.toFixed(1)} dB over the flat line` : ''}`, 'left', dpr);
    c.textBaseline = 'top'; c.textAlign = 'right';
    // (100 % only where it belongs: not when captions on the right take its place)
    for (const v of [0, 0.5, 1]) if (v < 1 || yOf(1) >= captionY.right) c.fillText(`${v * 100}%`, w - 6 * dpr, v === 1 ? yOf(1) : yOf(v) - 11 * dpr);
    c.textAlign = 'left';
  }

  /** The mask line over its own span (the only part a scan tests), the trace's excess over it filled red, and (editing) its points
   *  as handles. */
  function drawMask(c, w, h, dpr, yOf, primary, colF) {
    const p = spec.plan, shift = 10 * Math.log10(p.binHz / mask.binHz);
    const lvl = (fRel) => maskAt(mask.points, absFreq(fRel)) + shift;
    const fA = relFreq(mask.points[0].f), fB = relFreq(mask.points[mask.points.length - 1].f);
    if (primary) {
      c.fillStyle = 'rgba(255, 60, 40, 0.45)';
      for (let i = 0; i < primary.length; i++) {
        if (colF(i) < fA || colF(i) > fB) continue;
        const m = lvl(colF(i));
        if (primary[i] <= m) continue;
        const x0 = fToX(colF(i) - p.colHz / 2, w), x1 = fToX(colF(i) + p.colHz / 2, w);
        c.fillRect(x0, yOf(primary[i]), Math.max(dpr, x1 - x0), yOf(m) - yOf(primary[i]));
      }
    }
    const xa = Math.max(0, fToX(fA, w)), xb = Math.min(w, fToX(fB, w));
    if (xb > xa) {
      c.beginPath();
      for (let x = xa; x <= xb; x = Math.min(xb, x + 2 * dpr)) {
        const y = yOf(lvl(xToF(x, w)));
        if (x === xa) c.moveTo(x, y); else c.lineTo(x, y);
        if (x === xb) break;
      }
      c.strokeStyle = MASK; c.lineWidth = 1.5 * dpr; c.stroke();
      // a flat mask after a scan: where the scan cut, raised to the noise's peaks (dashed)
      if (mask.basis === 'mean' && scan.raisedDb > 0 && scan.raisedFor === mask) {
        c.beginPath();
        for (let x = xa; x <= xb; x = Math.min(xb, x + 2 * dpr)) {
          const y = yOf(lvl(xToF(x, w)) + scan.raisedDb);
          if (x === xa) c.moveTo(x, y); else c.lineTo(x, y);
          if (x === xb) break;
        }
        c.setLineDash([5 * dpr, 4 * dpr]); c.lineWidth = dpr; c.stroke(); c.setLineDash([]);
      }
      c.strokeStyle = 'rgba(255, 90, 54, 0.35)'; c.lineWidth = dpr; // span edges
      for (const x of [fToX(fA, w), fToX(fB, w)]) if (x >= 0 && x <= w) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x, h); c.stroke(); }
    }
    if (ui.maskEdit) {
      c.fillStyle = MASK;
      for (const pt of mask.points) { const x = fToX(relFreq(pt.f), w), y = yOf(pt.db + shift); c.fillRect(x - 4 * dpr, y - 4 * dpr, 8 * dpr, 8 * dpr); }
    }
  }

  function requestSpectrum() {
    if (!info || info.missing.length || !view) return;
    if (spec.inflight) { spec.again = true; return; }
    spec.inflight = true;
    const fs = info.sampleRate;
    // playing: one display frame's worth of recording; paused: the waterfall row under the playhead
    const integ = play.playing ? Math.min(0.5, ui.speed / 30) : (view.t1 - view.t0) / Math.max(1, canvases.wf.height);
    vscode.postMessage({
      type: 'spectrum', reqId: ++spec.reqId, t: play.t, integ: Math.max(integ, 1 / fs), f0: view.f0, f1: view.f1,
      cols: canvases.spec.width, fftSize: ui.fft, window: ui.window, maxFrames: 32,
    });
  }

  function onSpectrum(msg) {
    spec.inflight = false;
    if (msg.reqId <= (spec.staleBelow || 0)) { spec.again = false; requestSpectrum(); return; } // computed on the file before a reload
    const p = msg.plan, line = toArray(msg.mean, Float32Array);
    const key = `${p.fftSize}:${p.binLo}:${p.pool}:${p.window}`;
    if (key !== spec.holdKey || !spec.hold || spec.hold.length !== line.length) {
      spec.hold = Float32Array.from(line); spec.min = Float32Array.from(line); spec.avg = Float32Array.from(line); spec.holdKey = key;
    } else {
      const alpha = 1 / ui.avgDepth;
      for (let i = 0; i < line.length; i++) {
        if (line[i] > spec.hold[i]) spec.hold[i] = line[i];
        if (line[i] < spec.min[i]) spec.min[i] = line[i];
        spec.avg[i] = 10 * Math.log10(alpha * 10 ** (line[i] / 10) + (1 - alpha) * 10 ** (spec.avg[i] / 10));
      }
    }
    spec.plan = p; spec.line = line;
    dirty.spec = true;
    if (markers.length) dirty.marks = true;
    if (spec.again) { spec.again = false; requestSpectrum(); }
  }

  // ---------- axes ----------
  function drawAxes() {
    const dpr = window.devicePixelRatio || 1, fg = getComputedStyle(document.body).getPropertyValue('--axis-fg').trim() || '#9aa0a6';
    const font = `${10.5 * dpr}px ${fontFamily()}`;
    // frequency (absolute)
    let c = ctx.faxis, w = canvases.faxis.width, h = canvases.faxis.height;
    c.clearRect(0, 0, w, h);
    if (!view) return;
    c.fillStyle = fg; c.strokeStyle = fg; c.font = font; c.textBaseline = 'middle'; c.textAlign = 'center';
    const fc = info.centerFreq, fstep = niceStep(view.f1 - view.f0, w / (110 * dpr));
    for (let f = Math.ceil((view.f0 + fc) / fstep) * fstep; f <= view.f1 + fc + fstep * 1e-6; f += fstep) {
      const x = fToX(f - fc, w), label = fmtHz(f, fstep), half = c.measureText(label).width / 2 + 2 * dpr;
      c.fillRect(Math.round(x), 0, dpr, 4 * dpr);
      if (x - half >= 0 && x + half <= w) c.fillText(label, x, h / 2 + 2 * dpr);
    }
    // time
    c = ctx.taxis; w = canvases.taxis.width; h = canvases.taxis.height;
    c.clearRect(0, 0, w, h);
    c.fillStyle = fg; c.font = font; c.textBaseline = 'middle'; c.textAlign = 'right';
    if (utc()) { // ticks on round wall-clock times, labelled HH:MM:SS with the fraction under it
      const tstep = niceStep(view.t1 - view.t0, h / (52 * dpr)), e0 = startEpoch();
      for (let a = Math.ceil((e0 + view.t0) / tstep) * tstep; a <= e0 + view.t1 + tstep * 1e-6; a += tstep) {
        const t = a - e0, y = tToY(t, h), [hms, frac] = utcParts(t, tstep);
        c.fillRect(w - 4 * dpr, Math.round(y), 4 * dpr, dpr);
        const yc = Math.min(h - 14 * dpr, Math.max(6 * dpr, y));
        c.fillText(hms, w - 6 * dpr, yc);
        if (frac) c.fillText(frac, w - 6 * dpr, yc + 11 * dpr);
      }
    } else {
      const tstep = niceStep(view.t1 - view.t0, h / (44 * dpr));
      for (let t = Math.ceil(view.t0 / tstep) * tstep; t <= view.t1 + tstep * 1e-6; t += tstep) {
        const y = tToY(t, h);
        c.fillRect(w - 4 * dpr, Math.round(y), 4 * dpr, dpr);
        c.fillText(fmtTime(t, tstep), w - 6 * dpr, Math.min(h - 6 * dpr, Math.max(6 * dpr, y)));
      }
    }
    $('viewspan').textContent = `View ${fmtTime(view.t1 - view.t0)} × ${fmtHz(view.f1 - view.f0)}`;
    drawColourBar(fg, font);
    // dB
    c = ctx.dbaxis; w = canvases.dbaxis.width; h = canvases.dbaxis.height;
    c.clearRect(0, 0, w, h);
    if (ui.dbMin === null) return;
    c.fillStyle = fg; c.font = font; c.textBaseline = 'middle'; c.textAlign = 'right';
    const [lo, hi] = specRange(), dstep = niceStep(hi - lo, h / (28 * dpr));
    for (let d = Math.ceil(lo / dstep) * dstep; d <= hi; d += dstep) {
      const y = h - ((d - lo) / (hi - lo)) * h;
      c.fillText(`${d}`, w - 6 * dpr, Math.min(h - 6 * dpr, Math.max(6 * dpr, y)));
    }
    c.textAlign = 'left'; c.fillText(diffMode() ? 'Δ dB' : 'dBFS', 4 * dpr, 8 * dpr);
    const p = (cur && cur.plan) || spec.plan;
    $('fftinfo').textContent = p ? `FFT ${p.fftSize} · ${fmtHz(p.binHz, p.binHz / 10)}` : '';
    $('fftinfo').title = p ? `FFT ${p.fftSize}, bin ${fmtHz(p.binHz)}${p.pool > 1 ? `, ${p.pool} bins per column (max)` : ''}` : '';
  }

  // ---------- status, readout, transport ----------
  function status() {
    let s = '';
    if (cur && !cur.done) s = `computing ${cur.count}/${cur.rows} rows · ${cur.plan.detail}${cur.plan.detail === 'sparse' ? ` (${cur.plan.frames} of ${cur.plan.framesInRow} frames/row)` : ''}`;
    $('status').textContent = s;
  }

  function readout() {
    if (!hover || !view) { $('readout').textContent = ui.helpSeen ? '' : 'Tip: press ? for keyboard and mouse shortcuts'; return; }
    const r = wfCss(), f = xToF(hover.x, r.width), t = yToT(hover.y, r.height);
    if (hover.y < 0) { // over the spectrum
      const p = spec.plan, col = p ? Math.floor((f - p.freqLo) / p.colHz) : -1;
      const v = p && col >= 0 && col < spec.line.length ? ` · ${spec.line[col].toFixed(1)} dBFS` : '';
      $('readout').textContent = `${fmtHz(absFreq(f))}${v}`;
      return;
    }
    let db = '';
    if (cur && cur.count) {
      const p = cur.plan, col = Math.floor((f - p.freqLo) / p.colHz), row = Math.floor(((t - p.t0) / (p.t1 - p.t0)) * p.rows);
      if (col >= 0 && col < cur.cols && row >= 0 && row < cur.rows && cur.src[row] >= 0) {
        const v = (ui.rowmode === 'peak' ? cur.peak : cur.mean)[cur.src[row] * cur.cols + col];
        db = ` · ${v.toFixed(1)} dBFS`;
      }
    }
    const abs = absTime(t), c = candidateAt(hover.x, hover.y);
    const ci = c ? ` · ${c.id}${c.label ? ` (${c.label})` : ''}` : '';
    $('readout').textContent = `${fmtHz(absFreq(f))} · ${fmtTime(t)}${abs ? ` (${abs})` : ''}${db}${ci}`;
  }

  function setTime(t, { fromScrub = false } = {}) {
    play.t = Math.min(Math.max(0, t), info.duration);
    const abs = absTime(play.t);
    $('clock').textContent = `${fmtTime(play.t)} / ${fmtTime(info.duration)}${abs ? ` · ${abs}` : ''}`;
    if (!fromScrub) $('scrub').value = String(Math.round((play.t / Math.max(1e-12, info.duration)) * 100000));
    if (ui.follow && play.playing && (play.t > view.t1 || play.t < view.t0)) {
      const span = view.t1 - view.t0;
      setView({ ...view, t0: play.t - 0.02 * span, t1: play.t + 0.98 * span });
    }
    dirty.overlay = dirty.mini = true;
    if (td.data) dirty.td = true;
    requestSpectrum();
    linkCursor();
    if (!play.playing) persist(); // a click or a scrub; while playing, pausing saves
  }

  function setPlaying(on) {
    if (on) stopListening();
    play.playing = on;
    if (on) {
      if (play.t >= info.duration) setTime(0);
      play.last = performance.now();
    } else { play.until = null; persist(); }
    $('play').textContent = on ? '⏸' : '▶';
    requestSpectrum();
  }

  function frame(ts) {
    if (audio.active && audio.ctx) audioFrame();
    if (play.playing && info) {
      const dt = (ts - play.last) / 1000;
      play.last = ts;
      let t = play.t + dt * ui.speed;
      const stop = play.until !== null ? play.until : info.duration;
      if (t >= stop) { t = stop; setTime(t); setPlaying(false); } else setTime(t);
    }
    if (dirty.wf) { dirty.wf = false; drawWaterfall(); }
    if (dirty.overlay) { dirty.overlay = false; drawOverlay(); readout(); }
    if (dirty.spec) { dirty.spec = false; drawSpectrum(); }
    if (dirty.axes) { dirty.axes = false; drawAxes(); }
    if (dirty.mini) { dirty.mini = false; drawMinimap(); }
    if (dirty.marks) { dirty.marks = false; renderMarkPanel(); }
    if (dirty.td) { dirty.td = false; drawTimeDomain(); }
    requestAnimationFrame(frame);
  }

  // ---------- selection ----------
  const audio = { reqId: 0, ctx: null, active: false, ended: false, nextAt: 0, chunks: [], sources: [], post: {}, lastPos: 0 };
  let listenedBox = null; // the box being listened to: a cleared or different box stops it (its Stop button goes with the panel)
  function showSelection() {
    const panel = $('selpanel');
    if (audio.active && (!sel || !listenedBox || ['t0', 't1', 'f0', 'f1'].some((k) => sel[k] !== listenedBox[k]))) stopListening();
    if (!sel) { panel.hidden = true; dirty.overlay = dirty.spec = true; return; }
    const centre = absFreq((sel.f0 + sel.f1) / 2), bw = sel.f1 - sel.f0;
    const rows = [
      ['Centre', fmtHz(centre)], ['Bandwidth', fmtHz(bw)], ['Low – high', `${fmtHz(absFreq(sel.f0))} – ${fmtHz(absFreq(sel.f1))}`],
      ['Start', fmtT(sel.t0)], ['End', fmtT(sel.t1)], ['Duration', fmtTime(sel.t1 - sel.t0)],
    ];
    if (drag) $('selmeasure').textContent = '';
    $('seltext').innerHTML = '';
    for (const [k, v] of rows) for (const text of [k, v]) { const s = document.createElement('span'); s.textContent = text; $('seltext').appendChild(s); }
    panel.hidden = false;
    dirty.overlay = dirty.spec = true;
  }

  /** The selection panel in the waterfall corner where it hides least of the selection `box` (CSS pixels of the waterfall)
   *  and none of the other panels shown there (#15): bottom right, else bottom left, top right (under the overview), top left. */
  function placeSelPanel(box) {
    const panel = $('selpanel');
    if (panel.hidden || drag) return; // (held during a drag: it would jump under the pointer)
    const W = canvases.overlay.clientWidth, H = canvases.overlay.clientHeight, pw = panel.offsetWidth, ph = panel.offsetHeight;
    if (!W || !H || !pw) return;
    const shown = (id) => { const e = $(id); return e && !e.hidden && e.offsetWidth ? { x0: e.offsetLeft, x1: e.offsetLeft + e.offsetWidth, y0: e.offsetTop, y1: e.offsetTop + e.offsetHeight } : null; };
    const others = ['minimap', 'eventpanel', 'candpanel'].map(shown).filter(Boolean);
    const miniBottom = shown('minimap') ? shown('minimap').y1 + 8 : 10;
    const spots = [
      { right: 10, bottom: 10, x0: W - 10 - pw, y0: H - 10 - ph },
      { left: 10, bottom: 10, x0: 10, y0: H - 10 - ph },
      { right: 10, top: miniBottom, x0: W - 10 - pw, y0: miniBottom },
      { left: 10, top: 10, x0: 10, y0: 10 },
    ];
    const cover = (s, r) => Math.max(0, Math.min(s.x0 + pw, r.x1) - Math.max(s.x0, r.x0)) * Math.max(0, Math.min(s.y0 + ph, r.y1) - Math.max(s.y0, r.y0));
    // (a window too small for any corner: the one hiding least)
    const fits = (s) => (ph > H - 20 ? true : s.y0 >= 0 && s.y0 + ph <= H);
    let best = spots[0], bestCost = Infinity;
    for (const sp of spots) {
      if (!fits(sp)) continue;
      const cost = cover(sp, box) + 4 * others.reduce((a, r) => a + cover(sp, r), 0);
      if (cost < bestCost - 1) { best = sp; bestCost = cost; }
      if (cost === 0) break;
    }
    const css = (v) => (v === undefined ? 'auto' : `${v}px`);
    if (panel.dataset.spot !== `${best.left}/${best.right}/${best.top}/${best.bottom}`) {
      panel.dataset.spot = `${best.left}/${best.right}/${best.top}/${best.bottom}`;
      Object.assign(panel.style, { left: css(best.left), right: css(best.right), top: css(best.top), bottom: css(best.bottom) });
    }
  }

  function candidate() {
    // a selection made by picking a candidate box keeps its id and label
    const k = cands.selected, same = k && Math.abs(k.t0 - sel.t0) < 1e-6 && Math.abs(k.t1 - sel.t1) < 1e-6 && Math.abs(relFreq(k.f0) - sel.f0) < 1 && Math.abs(relFreq(k.f1) - sel.f1) < 1;
    return {
      id: same ? k.id : 'sel-0001',
      frequency_hz: Math.round(absFreq((sel.f0 + sel.f1) / 2) * 1000) / 1000,
      bandwidth_hz: Math.round((sel.f1 - sel.f0) * 1000) / 1000,
      start_time_s: +sel.t0.toFixed(6),
      end_time_s: +sel.t1.toFixed(6),
      ...(same && k.label ? { label: k.label } : {}),
    };
  }

  // ---------- overview minimap ----------
  function requestOverview() {
    if (!info || info.missing.length || !ui.overview) return;
    const dpr = window.devicePixelRatio || 1; // the minimap's CSS size is fixed (viewer.css): 200 x 130
    mini.id++;
    vscode.postMessage({
      type: 'overview', viewId: mini.id, t0: 0, t1: info.duration, f0: -info.sampleRate / 2, f1: info.sampleRate / 2,
      rows: Math.round(130 * dpr), cols: Math.round(200 * dpr), fftSize: 'auto', window: ui.window, detail: 'sparse',
    });
  }
  const isFullView = () => view && view.t1 - view.t0 >= info.duration * 0.999 && view.f1 - view.f0 >= info.sampleRate * 0.999;

  function drawMinimap() {
    const el = canvases.minimap;
    const show = ui.overview && view && !isFullView();
    el.style.display = show ? 'block' : 'none';
    if (!show) return;
    size(el);
    const c = ctx.minimap, w = el.width, h = el.height, dpr = window.devicePixelRatio || 1;
    c.fillStyle = PLOT_BG; c.fillRect(0, 0, w, h);
    if (mini.im && mini.im.count) { c.imageSmoothingEnabled = true; c.drawImage(mini.im.canvas, 0, 0, w, h); }
    const fs = info.sampleRate, dur = info.duration;
    const x0 = ((view.f0 + fs / 2) / fs) * w, x1 = ((view.f1 + fs / 2) / fs) * w, y0 = (view.t0 / dur) * h, y1 = (view.t1 / dur) * h;
    c.fillStyle = 'rgba(255, 255, 255, 0.10)'; c.fillRect(x0, y0, Math.max(2, x1 - x0), Math.max(2, y1 - y0));
    c.strokeStyle = '#ffffff'; c.lineWidth = 1.5 * dpr; c.strokeRect(x0, y0, Math.max(2, x1 - x0), Math.max(2, y1 - y0));
    const py = (play.t / dur) * h;
    c.strokeStyle = '#ff4d6d'; c.lineWidth = dpr; c.beginPath(); c.moveTo(0, py); c.lineTo(w, py); c.stroke();
  }

  function onOverview(msg) {
    if (msg.viewId !== mini.id) return;
    if (msg.type === 'overviewPlan') { mini.im = newImage(msg.viewId, msg.plan); mini.im.binShift = true; return; }
    if (msg.type === 'overviewDone' || !mini.im) { dirty.mini = true; return; }
    const im = mini.im, rows = toArray(msg.rows, Int32Array), mean = toArray(msg.mean, Float32Array), peak = toArray(msg.peak, Float32Array);
    for (let i = 0; i < rows.length; i++) {
      im.mean.set(mean.subarray(i * im.cols, (i + 1) * im.cols), rows[i] * im.cols);
      im.peak.set(peak.subarray(i * im.cols, (i + 1) * im.cols), rows[i] * im.cols);
      if (!im.have[rows[i]]) { im.have[rows[i]] = 1; im.count++; }
    }
    if (ui.dbMin === null) return;
    refill(im, new Set(rows));
    im.c2.putImageData(im.img, 0, 0);
    dirty.mini = true;
  }

  const mm = canvases.minimap;
  function minimapPoint(e) {
    const r = mm.getBoundingClientRect();
    return { t: ((e.clientY - r.top) / r.height) * info.duration, f: ((e.clientX - r.left) / r.width - 0.5) * info.sampleRate };
  }
  mm.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    mm.setPointerCapture(e.pointerId);
    const p = minimapPoint(e);
    const inside = p.t >= view.t0 && p.t <= view.t1 && p.f >= view.f0 && p.f <= view.f1;
    if (!inside) { // centre the view on the click
      const ht = (view.t1 - view.t0) / 2, hf = (view.f1 - view.f0) / 2;
      setView({ t0: p.t - ht, t1: p.t + ht, f0: p.f - hf, f1: p.f + hf });
    }
    mini.drag = { p: minimapPoint(e), view: { ...view } };
  });
  mm.addEventListener('pointermove', (e) => {
    if (!mini.drag) return;
    const p = minimapPoint(e), v = mini.drag.view, dt = p.t - mini.drag.p.t, df = p.f - mini.drag.p.f;
    setView({ t0: v.t0 + dt, t1: v.t1 + dt, f0: v.f0 + df, f1: v.f1 + df });
  });
  mm.addEventListener('pointerup', () => { mini.drag = null; });
  mm.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });

  // ---------- markers and band labels ----------
  function saveMarks() {
    vscode.postMessage({ type: 'saveMarks', markers: markers.map((m) => ({ f: m.f })), bands: userBands.map(({ f0, f1, label }) => ({ f0, f1, label })), mask });
    dirty.marks = dirty.spec = dirty.overlay = true;
  }
  const allBands = () => [...annotationBands, ...userBands];
  const traceForMarkers = () => primaryTrace() || spec.line;

  /** Level of the trace (averaged if shown) at absolute frequency f, or null. */
  function levelAt(f) {
    const p = spec.plan, tr = traceForMarkers();
    if (!p || !tr) return null;
    const col = Math.floor((relFreq(f) - p.freqLo) / p.colHz);
    return col >= 0 && col < tr.length ? tr[col] : null;
  }

  /** Adds a marker at relative frequency f, moved onto the trace's local peak within a few pixels (snap = false: exactly there). */
  function addMarker(f, snap = true) {
    const p = spec.plan, tr = traceForMarkers();
    if (snap && p && tr) {
      const w = canvases.spec.getBoundingClientRect().width, reach = (6 / w) * (view.f1 - view.f0);
      let best = null;
      for (let c = Math.max(0, Math.floor((f - reach - p.freqLo) / p.colHz)); c <= Math.min(tr.length - 1, Math.ceil((f + reach - p.freqLo) / p.colHz)); c++) {
        if (best === null || tr[c] > tr[best]) best = c;
      }
      if (best !== null) f = p.freqLo + (best + 0.5) * p.colHz;
    }
    markers.push({ id: nextMarker++, f: absFreq(f) });
    saveMarks();
  }

  function peakMarker() {
    const p = spec.plan, tr = traceForMarkers();
    if (!p || !tr) return;
    let best = 0;
    for (let c = 1; c < tr.length; c++) if (tr[c] > tr[best]) best = c;
    addMarker(p.freqLo + (best + 0.5) * p.colHz, false);
  }

  function renderMarkPanel() {
    const bands = allBands(), panel = $('markpanel'), table = $('marktable');
    panel.hidden = !markers.length && !bands.length;
    table.innerHTML = '';
    const row = (cells, onDelete) => {
      const tr = document.createElement('tr');
      for (const [text, cls] of cells) { const td = document.createElement('td'); td.textContent = text; if (cls) td.className = cls; tr.appendChild(td); }
      const td = document.createElement('td');
      if (onDelete) { const b = document.createElement('button'); b.textContent = '✕'; b.title = 'Remove'; b.onclick = onDelete; td.appendChild(b); }
      tr.appendChild(td);
      table.appendChild(tr);
    };
    const ref = markers[0], refLevel = ref ? levelAt(ref.f) : null;
    for (const m of markers) {
      const lv = levelAt(m.f), d = (v, unit) => `${v >= 0 ? '+' : ''}${unit === 'Hz' ? fmtHz(v) : `${v.toFixed(1)} dB`}`;
      const delta = m === ref ? ['', ''] : [`Δ ${d(m.f - ref.f, 'Hz')}`, lv !== null && refLevel !== null ? `Δ ${d(lv - refLevel)}` : ''];
      row([[`M${m.id}`, 'm'], [fmtHz(m.f)], [lv === null ? '–' : `${lv.toFixed(1)} dBFS`], [delta[0]], [delta[1]]],
        () => { markers = markers.filter((x) => x !== m); saveMarks(); });
    }
    for (const b of bands) {
      row([[b.label || 'band', 'b'], [`${fmtHz(b.f0)} – ${fmtHz(b.f1)}`], [fmtHz(b.f1 - b.f0)], [b.user ? '' : 'SigMF'], ['']],
        b.user ? () => { userBands = userBands.filter((x) => x !== b); saveMarks(); } : null);
    }
  }

  /** Where the band bars go across the top of a plot w wide: overlapping bands in separate lanes.
   *  -> {items: [{b, x0, x1, y}] (clipped to the plot), barH, bottom (the y under the last lane; 0 for none)}. */
  function bandLayout(w, dpr) {
    const lanes = [], barH = 15 * dpr, items = [];
    const bands = allBands().map((b) => ({ b, x0: fToX(relFreq(b.f0), w), x1: fToX(relFreq(b.f1), w) })).filter((v) => v.x1 > 0 && v.x0 < w).sort((a, b) => a.x0 - b.x0);
    for (const v of bands) {
      let lane = lanes.findIndex((end) => end < v.x0);
      if (lane < 0) { lane = lanes.length; lanes.push(0); }
      lanes[lane] = v.x1 + 2 * dpr;
      items.push({ b: v.b, x0: Math.max(0, v.x0), x1: Math.min(w, v.x1), y: 2 * dpr + lane * (barH + 2 * dpr) });
    }
    return { items, barH, bottom: lanes.length ? 2 * dpr + lanes.length * (barH + 2 * dpr) : 0 };
  }

  /** Band bars (labelled magenta bars) across the top of a plot. -> hit boxes. */
  function drawBandBars(c, w, dpr, cssScale) {
    const hits = [], { items, barH } = bandLayout(w, dpr);
    c.font = `${10 * dpr}px ${fontFamily()}`; c.textAlign = 'center'; c.textBaseline = 'middle';
    for (const v of items) {
      const { y, x0, x1 } = v;
      c.fillStyle = v.b.user ? 'rgba(194, 60, 194, 0.9)' : 'rgba(150, 70, 200, 0.85)';
      c.fillRect(x0, y, Math.max(2 * dpr, x1 - x0), barH);
      const label = `${v.b.label || 'band'}  ${fmtHz(v.b.f1 - v.b.f0)}`;
      if (x1 - x0 > c.measureText(v.b.label || 'band').width + 8 * dpr) {
        c.fillStyle = '#fff';
        c.fillText(x1 - x0 > c.measureText(label).width + 8 * dpr ? label : v.b.label || 'band', (x0 + x1) / 2, y + barH / 2 + 0.5);
      }
      hits.push({ x0: x0 / cssScale, x1: x1 / cssScale, y0: y / cssScale, y1: (y + barH) / cssScale, band: v.b });
    }
    c.textAlign = 'left';
    return hits;
  }

  function drawMarkers(c, w, h, dpr, onSpectrum) {
    for (const m of markers) {
      const x = Math.round(fToX(relFreq(m.f), w)) + 0.5;
      if (x < 0 || x > w) continue;
      c.strokeStyle = onSpectrum ? MARKER : 'rgba(61, 220, 132, 0.55)'; c.lineWidth = dpr;
      c.beginPath(); c.moveTo(x, 0); c.lineTo(x, h); c.stroke();
      if (!onSpectrum) continue;
      const label = `M${m.id}`, lw = c.measureText(label).width + 6 * dpr, top = h - 16 * dpr;
      c.fillStyle = MARKER; c.fillRect(x - lw / 2, top, lw, 14 * dpr);
      c.fillStyle = '#04140a'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(label, x, top + 7 * dpr);
      c.textAlign = 'left';
      const lv = diffMode() ? null : levelAt(m.f);
      if (lv !== null) {
        const [lo, hi] = specRange(), y = h - ((lv - lo) / (hi - lo)) * h;
        c.fillStyle = MARKER; c.beginPath(); c.moveTo(x, y - 1); c.lineTo(x - 5 * dpr, y - 9 * dpr); c.lineTo(x + 5 * dpr, y - 9 * dpr); c.closePath(); c.fill();
      }
    }
  }

  // ---------- box measurement ----------
  function requestMeasure() {
    if (!sel) return;
    $('selmeasure').textContent = 'measuring…';
    vscode.postMessage({ type: 'measure', reqId: ++meas.reqId, ...sel, window: ui.window });
  }
  function onMeasure(msg) {
    if (msg.reqId !== meas.reqId || !sel) return;
    const m = msg.result, el = $('selmeasure');
    el.innerHTML = '';
    el.title = `FFT ${m.fftSize} (${fmtHz(m.binHz, 0.1)} bins), ${m.frames} frames over the box`;
    const rows = [
      ['Channel power', `${m.channelPowerDb.toFixed(1)} dBFS`],
      ['Peak', `${m.peakDb.toFixed(1)} dBFS @ ${fmtHz(absFreq(m.peakFreq))}`],
      ['Noise floor', `${m.noiseDensityDbHz.toFixed(1)} dBFS/Hz`],
      ['C/N in box', `${m.cnDb.toFixed(1)} dB`],
      ['Peak SNR', `${m.peakSnrDb.toFixed(1)} dB (per ${fmtHz(m.binHz, 0.1)} bin)`],
      ['99% OBW', m.obwLo === null ? '–' : `${fmtHz(m.obwHz)} (${fmtHz(absFreq(m.obwLo))} – ${fmtHz(absFreq(m.obwHi))})`],
    ];
    for (const [k, v] of rows) for (const text of [k, v]) { const s = document.createElement('span'); s.textContent = text; el.appendChild(s); }
    dirty.overlay = true; // (#20) the panel is taller now: placed again, off the selection
  }

  // ---------- time domain / constellation window ----------
  /** focus: where the I/Q window sits -- given, the playhead when it is inside the box, else null (the host picks the box's
   *  strongest stretch). */
  function openTimeDomain(focus) {
    if (!sel) return;
    td.box = { ...sel };
    td.data = null; td.ccdf = null; td.cyclic = null; td.freqRange = null; td.lineCache = {};
    if (td.baudAuto) td.gridOffset = null;
    if (focus === undefined) focus = play.t >= sel.t0 && play.t <= sel.t1 ? play.t : null;
    $('tdpanel').hidden = false;
    $('tdtitle').textContent = `${fmtHz(absFreq((sel.f0 + sel.f1) / 2))} · ${fmtHz(sel.f1 - sel.f0)} wide · ${fmtTime(sel.t1 - sel.t0)}`;
    $('tdnote').textContent = 'computing…';
    $('tdiqnote').textContent = '';
    vscode.postMessage({ type: 'timedomain', reqId: ++td.reqId, ...sel, focus, window: ui.window });
  }
  function closeTimeDomain() { $('tdpanel').hidden = true; td.data = null; }
  function onTimeDomain(msg) {
    if (msg.reqId !== td.reqId || $('tdpanel').hidden) return;
    const r = msg.result;
    td.data = {
      power: { ...r.power, db: toArray(r.power.db, Float32Array) },
      iq: { ...r.iq, i: toArray(r.iq.i, Float32Array), q: toArray(r.iq.q, Float32Array) },
    };
    const iq = td.data.iq, span = iq.n / iq.rate;
    td.derived = SignalMath.derived(iq);
    td.range = null; td.span = null; td.lineCache = {};
    $('tdnote').textContent = `${fmtRate(info.sampleRate)} → band-limited I/Q at ${fmtRate(iq.rate)}`;
    $('tdiqnote').textContent = `${iq.n.toLocaleString()} samples, ${fmtTime(span)}${iq.fullBox ? '' : ` of the box, around ${fmtT(iq.t0 + span / 2)} (shaded above; click the power plot to move it)`}`;
    if (!(td.baud > 0) || td.baudAuto) estimateBaud(true);
    dirty.td = true;
    td.constDrawn = false;
  }

  // what the middle plot shows: [{data, colour}], value formatter, symmetric range
  const SERIES = {
    iq: () => ({ series: [{ data: td.data.iq.i, colour: 'rgba(47, 140, 255, 0.9)' }, { data: td.data.iq.q, colour: 'rgba(255, 159, 67, 0.8)' }], symmetric: true }),
    amp: () => ({ series: [{ data: td.derived.amp, colour: '#3ddc84' }] }),
    freq: () => ({ series: [{ data: td.derived.freq, colour: '#c792ea' }], fmtY: (v, st) => fmtHz(v, st), clip: true }),
    phase: () => ({ series: [{ data: td.derived.phase, colour: '#4dd8ff' }], fmtY: (v) => `${(v / Math.PI).toFixed(1)}π` }),
  };
  /** The frequency plot's value range: the 1st..99th percentile, so the spikes between symbols (noise at low amplitude) do not
   *  flatten the tones. */
  function freqRange() {
    if (td.freqRange) return td.freqRange;
    const s = Float32Array.from(td.derived.freq).sort(), n = s.length;
    const a = s[Math.floor(0.01 * (n - 1))], b = s[Math.floor(0.99 * (n - 1))], pad = 0.15 * Math.max(1, b - a);
    return (td.freqRange = { lo: a - pad, hi: b + pad });
  }

  function estimateBaud(auto = false) {
    if (!td.data) return;
    const e = SignalMath.estimateSymbolRate(td.data.iq);
    if (!e) {
      $('tdbaudnote').textContent = 'no symbol-rate line found';
      // a rate the user typed stays; one estimated for an earlier box does not describe this one
      if (!auto || td.baudAuto) { td.baud = 0; td.baudAuto = false; $('tdbaud').value = ''; td.constDrawn = false; dirty.td = true; }
      return;
    }
    td.baud = e.rate; td.baudAuto = true;
    $('tdbaud').value = e.rate.toPrecision(6);
    $('tdbaudnote').textContent = `≈ ${e.rate.toPrecision(5)} Bd from the ${e.kind === 'env' ? 'power envelope' : 'frequency transitions'} (${e.prominence.toFixed(0)} dB line${e.dcRemoved ? ', with the DC offset taken out' : ''})` +
      (e.tone ? ` — or an FM tone at ${e.tone < 100 ? e.tone.toPrecision(3) : e.tone.toFixed(0)} Hz: the frequency is one sine, as a 1010 preamble's is` : '') +
      (e.pilot ? ' — or broadcast FM\'s 19 kHz stereo pilot' : '') +
      (e.twoTones ? ` — or two tones (${e.twoTones.map((f) => f.toFixed(0)).join(' and ')} Hz from the box centre) beating: a two-tone test, or a 1010 preamble cut to two lines` : '');
    alignSymbols(e.kind === 'fsk' ? 'freq' : 'amp');
    // (#21) the line spectrum shows the transform the rate came from, so its line is the one in the note: |Δf| for FSK, whose
    // |x|² can hold another, louder-looking line. Not once the user has picked a transform there, nor for a rate found with the
    // DC offset taken out: the line spectrum is of the I/Q as recorded, where |Δf| can show half that rate.
    if (!td.linesPicked && !e.dcRemoved && $('tdlines').value !== e.kind) { $('tdlines').value = e.kind; td.constDrawn = false; dirty.td = true; }
    $('tdgrid').checked = true; // drawn only once zoomed in far enough to see the symbols
  }

  /** Puts the grid lines on the symbol boundaries: half a symbol before the maximum-energy sampling phase of the amplitude (PSK,
   *  QAM, ASK) or frequency (FSK) -- which is then also the middle of the eye diagram. */
  function alignSymbols(kind) {
    if (!td.data || !(td.baud > 0)) return;
    const iq = td.data.iq, series = kind === 'freq' ? td.derived.freq : td.derived.amp;
    const best = SignalMath.symbolPhase(series, iq.rate, td.baud, { centred: kind === 'freq' });
    td.gridOffset = iq.t0 + best - 0.5 / td.baud;
    td.constDrawn = false; dirty.td = true;
  }

  function drawRight() {
    const right = $('tdright').value, iq = td.data.iq;
    $('tdlines').hidden = right !== 'lines';
    $('tdfoldtools').hidden = right !== 'fold';
    let note = '';
    if (right === 'const') Panels.drawConstellation($('tdconst'), iq, lut);
    else if (right === 'eye') {
      if (!(td.baud > 0)) { Panels.drawConstellation($('tdconst'), { i: new Float32Array(0), q: new Float32Array(0) }, lut); note = 'Set or estimate a symbol rate for the eye.'; } else {
        const view = $('tdview').value, src = view === 'iq' ? iq.i : view === 'amp' ? td.derived.amp : view === 'freq' ? td.derived.freq : iq.i;
        const range = view === 'freq' ? freqRange() : {};
        const e = SignalMath.eye(src, iq.rate, td.baud, (td.gridOffset ?? iq.t0) - iq.t0, { width: 256, height: 160, ...range });
        Panels.drawEye($('tdconst'), e, lut, view === 'freq' ? (v, st) => fmtHz(v, st) : undefined);
        note = `${view === 'iq' ? 'I' : view === 'freq' ? 'Frequency' : view === 'amp' ? 'Amplitude' : 'I'} folded at ${td.baud.toPrecision(5)} Bd (${(iq.rate / td.baud).toFixed(1)} samples/symbol), ${e.traces} traces`;
      }
    } else if (right === 'lines') {
      const kind = $('tdlines').value;
      const sp = td.lineCache[kind] || (td.lineCache[kind] = SignalMath.lineSpectrum(iq, kind));
      Panels.drawLines($('tdconst'), sp, fmtHz);
      const order = kind[0] === 'x' ? +kind.slice(1) : 0;
      note = !sp.peak ? 'no line: this transform is flat' : order
        ? `line at ${fmtHz(sp.peak.freq)} → carrier offset ${fmtHz(sp.peak.freq / order)} if ${order === 2 ? 'BPSK' : order === 4 ? 'QPSK' : '8PSK'} (${sp.peak.prominence.toFixed(0)} dB over the median; a weak line means another order)`
        : `line at ${fmtHz(sp.peak.freq)} (${sp.peak.prominence.toFixed(0)} dB over the median): the symbol rate, if it stands clear`;
    } else if (right === 'fold') {
      const src = $('tdfoldsrc').value, pw = td.data.power;
      const series = src === 'power' ? pw.db : td.derived.amp, dt = src === 'power' ? pw.dt : 1 / iq.rate;
      const typed = parseFloat($('tdperiod').value) / 1e3;
      const est = typed > 0 ? null : SignalMath.estimatePeriod(series, dt);
      const period = typed > 0 ? typed : est && est.period;
      if (typed > 0 && typed < 2 * dt) {
        Panels.drawConstellation($('tdconst'), { i: new Float32Array(0), q: new Float32Array(0) }, lut);
        note = `A period under two samples (${(2 * dt * 1e3).toPrecision(3)} ms here) cannot be folded.`;
      } else if (!period) {
        Panels.drawConstellation($('tdconst'), { i: new Float32Array(0), q: new Float32Array(0) }, lut);
        note = `Nothing repeats clearly in the ${src === 'power' ? 'box power' : 'amplitude'}: type a period.`;
      } else {
        const f = SignalMath.fold(series, dt, period, { width: 256 });
        Panels.drawFold($('tdconst'), f, lut, (t, st) => fmtTime(t, st));
        $('tdperiod').placeholder = est ? `auto: ${(est.period * 1e3).toPrecision(5)}` : 'auto';
        note = `${src === 'power' ? 'Box power' : 'Amplitude'} folded at ${(period * 1e3).toPrecision(6)} ms${est ? ` (estimated, correlation ${est.strength.toFixed(2)})` : ''}: ${f.rows} periods, one per row. `
          + 'What repeats lines up in columns; a lean means the period is a little off.';
      }
    } else if (right === 'cyclic') {
      let r = td.cyclic;
      if (!r) { try { r = td.cyclic = SignalMath.cyclicProfile(iq); } catch (e) { r = null; note = `${e.message.replace(/^cyclicProfile: /, '')}: widen the box in time.`; } }
      if (r) {
        Panels.drawCyclic($('tdconst'), r, fmtHz);
        note = r.peak
          ? `Strongest cyclic feature at α = ${fmtHz(r.peak.alpha)} (coherence ${r.peak.coh.toFixed(2)}, ${r.peak.prominence.toFixed(0)}× the median; dashed: its multiples). For a digital signal, α is usually the symbol rate.`
          : 'No cyclic feature stands out: noise, an analogue signal, or too little of the signal in the window.';
        note += ` ${r.frames} frames, α resolution ${fmtHz(r.dAlpha)}.`;
      } else Panels.drawConstellation($('tdconst'), { i: new Float32Array(0), q: new Float32Array(0) }, lut);
    } else {
      const r = td.ccdf || (td.ccdf = SignalMath.ccdf(iq));
      Panels.drawCcdf($('tdconst'), r);
      const at = (v) => (v === null ? '–' : `${v.toFixed(1)} dB`);
      note = `PAPR ${r.papr.toFixed(1)} dB · exceeded 10 %: ${at(r.at.p10)} · 1 %: ${at(r.at.p1)} · 0.1 %: ${at(r.at.p01)}. Constant envelope (FM, FSK) hugs 0 dB; noise and OFDM follow the dashed curve.`;
    }
    $('tdrightnote').textContent = note;
  }

  function drawTimeDomain() {
    if (!td.data || $('tdpanel').hidden) return;
    const { power, iq } = td.data, fmt = (t, step) => fmtT(t, step);
    Panels.drawPower($('tdpower'), power, { fmtT: fmt, playT: play.t, iqSpan: [iq.t0, iq.t0 + iq.n / iq.rate] });
    const v = SERIES[$('tdview').value]();
    const range = v.clip ? freqRange() : {};
    Panels.drawSeries($('tdiq'), v.series, iq.t0, iq.rate, {
      fmtT: fmt, fmtY: v.fmtY, playT: play.t, symmetric: v.symmetric, ...range, range: td.range,
      grid: $('tdgrid').checked && td.baud > 0 ? { symRate: td.baud, offset: td.gridOffset ?? iq.t0 } : null, span: td.span,
    });
    if (!td.constDrawn) { drawRight(); td.constDrawn = true; }
  }

  // the middle plot: wheel zooms around the cursor, double-click shows the whole window, a drag measures N symbols, a click aligns
  // the symbol grid
  const tdMap = () => $('tdiq').dataset.map && JSON.parse($('tdiq').dataset.map);
  const tdTimeAt = (e) => { const m = tdMap(), x = e.clientX - $('tdiq').getBoundingClientRect().left; return m.tLo + ((x - m.x0) / m.pw) * (m.tHi - m.tLo); };
  $('tdiq').addEventListener('wheel', (e) => {
    if (!td.data || !tdMap()) return;
    e.preventDefault();
    const iq = td.data.iq, all = [iq.t0, iq.t0 + iq.n / iq.rate], [a, b] = td.range || all, at = tdTimeAt(e);
    const k = e.deltaY > 0 ? 1.25 : 0.8, minSpan = 8 / iq.rate;
    let na = at - (at - a) * k, nb = at + (b - at) * k;
    if (nb - na < minSpan) { na = at - minSpan / 2; nb = at + minSpan / 2; }
    td.range = nb - na >= all[1] - all[0] ? null : [Math.max(all[0], na), Math.min(all[1], nb)];
    dirty.td = true;
  }, { passive: false });
  $('tdiq').addEventListener('dblclick', () => { td.range = null; dirty.td = true; });
  $('tdiq').addEventListener('mousedown', (e) => {
    if (!td.data || !tdMap() || e.button !== 0) return;
    const t = tdTimeAt(e);
    td.dragStart = t; td.span = null;
    const move = (ev) => { td.span = [td.dragStart, tdTimeAt(ev)]; dirty.td = true; };
    const up = (ev) => {
      window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
      const t1 = tdTimeAt(ev), dt = Math.abs(t1 - td.dragStart), m = tdMap(), pxPerS = m.pw / (m.tHi - m.tLo);
      if (dt * pxPerS < 3) { td.gridOffset = td.dragStart; td.span = null; } else { // a click aligns the grid; a drag measures
        const syms = Math.max(1, Math.round(+$('tdsyms').value || 1));
        td.baud = syms / dt; td.baudAuto = false; td.gridOffset = Math.min(td.dragStart, t1);
        $('tdbaud').value = td.baud.toPrecision(6);
        $('tdbaudnote').textContent = `${syms} symbol${syms > 1 ? 's' : ''} in ${fmtTime(dt)}`;
      }
      $('tdgrid').checked = true;
      td.constDrawn = false; dirty.td = true;
    };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  });
  $('tdview').addEventListener('change', () => { td.constDrawn = false; dirty.td = true; });
  $('tdright').addEventListener('change', () => { td.constDrawn = false; dirty.td = true; });
  $('tdlines').addEventListener('change', () => { td.linesPicked = true; td.constDrawn = false; dirty.td = true; });
  for (const id of ['tdfoldsrc', 'tdperiod']) $(id).addEventListener('change', () => { td.constDrawn = false; dirty.td = true; });
  $('tdgrid').addEventListener('change', () => { dirty.td = true; });
  $('tdestimate').addEventListener('click', () => estimateBaud(false));
  $('tdbaud').addEventListener('change', () => {
    const v = +$('tdbaud').value, nyq = td.data ? td.data.iq.rate / 2 : Infinity;
    td.baud = v > 0 ? Math.min(v, nyq) : 0; td.baudAuto = false;
    if (v > nyq) $('tdbaud').value = String(nyq);
    $('tdbaudnote').textContent = v > nyq ? `at most ${nyq} Bd: half the I/Q rate` : '';
    td.constDrawn = false; dirty.td = true;
    alignSymbols($('tdview').value === 'freq' ? 'freq' : 'amp');
  });
  $('tdclose').addEventListener('click', closeTimeDomain);
  $('tdpower').addEventListener('click', (e) => { // move the I/Q window to the clicked time
    const map = $('tdpower').dataset.map && JSON.parse($('tdpower').dataset.map);
    if (!map || !td.box) return;
    const x = e.clientX - $('tdpower').getBoundingClientRect().left;
    const t = map.tLo + ((x - map.x0) / map.pw) * (map.tHi - map.tLo);
    sel = { ...td.box };
    openTimeDomain(Math.min(map.tHi, Math.max(map.tLo, t)));
  });
  new ResizeObserver(() => { td.constDrawn = false; dirty.td = true; }).observe($('tdpanel'));

  // ---------- reference trace ----------
  function freezeReference() {
    const p = spec.plan, tr = primaryTrace();
    if (!p || !tr) return;
    reference = { freqLo: absFreq(p.freqLo), colHz: p.colHz, binHz: p.binHz, data: Float32Array.from(tr) };
    $('refdiff').disabled = false;
    dirty.spec = dirty.axes = true;
  }
  function clearReference() {
    reference = null;
    if (!compared) { ui.refDiff = false; $('refdiff').checked = false; $('refdiff').disabled = true; }
    dirty.spec = dirty.axes = true;
  }

  // ---------- Compare With ----------
  function onCompare(c) {
    compared = c; compareTrace = null;
    if (c) $('refdiff').disabled = false;
    else if (!reference) { ui.refDiff = false; $('refdiff').checked = false; $('refdiff').disabled = true; }
    renderInfo();
    dirty.spec = dirty.axes = true;
    requestSpectrum();
  }
  function onCompareSpectrum(msg) {
    if (!compared || msg.reqId < (compareTrace ? compareTrace.reqId : 0)) return;
    const p = msg.plan;
    compareTrace = p ? { reqId: msg.reqId, freqLo: msg.centerFreq + p.freqLo, colHz: p.colHz, binHz: p.binHz, data: toArray(msg.mean, Float32Array) } : { reqId: msg.reqId, why: msg.why };
    dirty.spec = true;
  }
  /** Linked viewers: this one's playhead (and, linked zoom, its view) to the other, at most 20 times a second while playing. */
  function linkCursor() {
    if (!compared || !compared.linked || link.applying) return;
    const send = () => { link.timer = null; link.last = performance.now(); vscode.postMessage({ type: 'linkCursor', t: play.t }); };
    if (link.timer) return;
    const wait = 50 - (performance.now() - link.last);
    if (wait > 0) link.timer = setTimeout(send, wait); else send();
  }
  /** Linked zoom: this one's view to the other, at most 20 times a second while dragging or wheeling (the last one always
   *  sent, after the gesture stops). */
  function linkView() {
    if (!compared || !compared.linkZoom || link.applying || !view) return;
    const send = () => {
      link.viewTimer = null; link.viewLast = performance.now();
      if (!compared || !compared.linkZoom || !view) return;
      vscode.postMessage({ type: 'linkView', t0: view.t0, t1: view.t1, f0: absFreq(view.f0), f1: absFreq(view.f1) });
    };
    if (link.viewTimer) return;
    const wait = 50 - (performance.now() - (link.viewLast || 0));
    if (wait > 0) link.viewTimer = setTimeout(send, wait); else send();
  }
  function applyLinked(fn) { link.applying = true; try { fn(); } finally { link.applying = false; } }
  function onLinkTime(t) {
    if (!info || !view || info.missing.length) return;
    applyLinked(() => {
      setTime(t);
      // keep the playhead in view: centre it if it left
      if (play.t < view.t0 || play.t > view.t1) { const span = view.t1 - view.t0; setView({ ...view, t0: play.t - span / 2, t1: play.t + span / 2 }); }
    });
  }
  function onLinkView(m) {
    if (!info || !view || info.missing.length) return;
    applyLinked(() => setView({ t0: m.t0, t1: m.t1, f0: m.f0 - (info.centerFreq || 0), f1: m.f1 - (info.centerFreq || 0) }));
  }

  // ---------- mask and new-energy scan ----------
  const margin = () => +$('maskmargin').value || 0;
  function setMask(m) {
    mask = m;
    if (!mask) { ui.maskEdit = false; $('maskedit').checked = false; }
    for (const id of ['maskedit', 'maskclear', 'maskscan', 'occupancy']) $(id).disabled = !mask;
    maskInfo();
    saveMarks();
  }
  function maskInfo(text) {
    $('maskinfo').textContent = text || (mask ? `${mask.points.length} points, levels per ${fmtHz(mask.binHz, 0.1)} bin` : '');
  }
  /** Mask = the per-frequency peak of the visible waterfall (every computed row, per-bin peak) + margin: everything on screen now
   *  becomes the baseline, so a scan finds what is new. Points max-pooled down to at most 400. */
  function learnMask() {
    const im = cur;
    if (!im || !im.count) return;
    const top = new Float32Array(im.cols).fill(-Infinity);
    for (let r = 0; r < im.rows; r++) {
      if (!im.have[r]) continue;
      for (let c = 0; c < im.cols; c++) { const v = im.peak[r * im.cols + c]; if (v > top[c]) top[c] = v; }
    }
    const g = Math.max(1, Math.ceil(im.cols / 400)), points = [];
    for (let c0 = 0; c0 < im.cols; c0 += g) {
      let m = -Infinity;
      for (let c = c0; c < Math.min(im.cols, c0 + g); c++) m = Math.max(m, top[c]);
      if (!Number.isFinite(m)) continue;
      points.push({ f: absFreq(im.plan.freqLo + (c0 + Math.min(g, im.cols - c0) / 2) * im.plan.colHz), db: m + margin() });
    }
    if (points.length >= 2) setMask({ points, binHz: im.plan.binHz });
  }
  /** Mask = flat at the trace's median + margin. Set against the averaged trace, so a scan raises it by how far noise peaks over
   *  its average in the scan's cells (basis 'mean'; see dsp/mask.findEvents): the margin is then over the noise's peaks, as a
   *  learned mask's is. */
  function flatMask() {
    const p = spec.plan, tr = primaryTrace();
    if (!p || !tr) return;
    // (a trace whose columns are each the most of several bins sits that much over a bin's mean: H_pool, as noise goes)
    let hp = 0;
    for (let i = 1; i <= (p.pool || 1); i++) hp += 1 / i;
    const sorted = Float32Array.from(tr).sort(), level = sorted[sorted.length >> 1] - 10 * Math.log10(hp) + margin();
    setMask({ points: [{ f: absFreq(view.f0), db: level }, { f: absFreq(view.f1), db: level }], binHz: p.binHz, basis: 'mean' });
  }
  function startScan() {
    if (!mask) return;
    if (scan.running) { vscode.postMessage({ type: 'maskScanCancel' }); return; }
    scan.running = true;
    $('maskscan').textContent = 'Cancel scan';
    maskInfo('scanning…');
    vscode.postMessage({ type: 'maskScan', reqId: ++scan.reqId, mask, window: ui.window, detail: 'full' });
  }
  function onScan(msg) {
    if (msg.reqId !== scan.reqId) return;
    if (msg.type === 'maskScanProgress') { maskInfo(`scanning ${Math.round((100 * msg.done) / msg.total)}%`); return; }
    scan.running = false;
    $('maskscan').textContent = 'Find new energy';
    if (msg.cancelled) { maskInfo('scan cancelled'); return; }
    scan.events = msg.events; scan.selected = -1;
    scan.raisedDb = msg.raisedDb || 0; scan.raisedFor = mask; dirty.spec = true;
    maskInfo(`${msg.total} event${msg.total === 1 ? '' : 's'} in ${msg.seconds.toFixed(1)} s (FFT ${msg.plan.fftSize}, ${fmtTime(msg.plan.rowDt)} rows, every sample${msg.raisedDb > 0 ? `; flat line raised ${msg.raisedDb.toFixed(1)} dB to the noise's peaks` : ''})`);
    renderEvents(msg);
    dirty.overlay = true;
  }
  function renderEvents(msg) {
    const panel = $('eventpanel'), table = $('eventtable');
    panel.hidden = false;
    $('eventtitle').textContent = `New energy: ${msg.total} event${msg.total === 1 ? '' : 's'}${msg.truncated ? ` (first ${scan.events.length} shown)` : ''}`;
    table.innerHTML = '';
    const head = document.createElement('tr');
    for (const t of ['#', 'Start', 'Duration', 'Centre', 'Width', 'Peak', 'Over mask']) { const th = document.createElement('th'); th.textContent = t; head.appendChild(th); }
    table.appendChild(head);
    scan.events.forEach((e, k) => {
      const tr = document.createElement('tr');
      tr.className = 'ev';
      for (const t of [k + 1, fmtT(e.t0), fmtTime(e.t1 - e.t0), fmtHz((e.f0 + e.f1) / 2), fmtHz(e.f1 - e.f0), `${e.peakDb.toFixed(1)} dBFS`, `+${e.excessDb.toFixed(1)} dB`]) {
        const td = document.createElement('td'); td.textContent = String(t); tr.appendChild(td);
      }
      tr.onclick = () => goToEvent(k);
      table.appendChild(tr);
    });
  }
  /** Select an event's box (with its measurement), bring it into view and put the playhead on its start. */
  function goToEvent(k) {
    const e = scan.events[k];
    scan.selected = k;
    [...$('eventtable').querySelectorAll('tr.ev')].forEach((tr, i) => tr.classList.toggle('on', i === k));
    goToBox(e);
  }
  /** Select box e ({t0, t1, f0, f1}, absolute Hz) and measure it, zoom out to it if it is not in view, playhead on its start. */
  function goToBox(e) {
    sel = { t0: e.t0, t1: e.t1, f0: relFreq(e.f0), f1: relFreq(e.f1) };
    const inView = e.t0 >= view.t0 && e.t1 <= view.t1 && relFreq(e.f0) >= view.f0 && relFreq(e.f1) <= view.f1;
    if (!inView) {
      const dt = Math.max(e.t1 - e.t0, 0.002) * 2, df = Math.max(e.f1 - e.f0, info.sampleRate / 2000) * 2;
      setView({ t0: e.t0 - dt, t1: e.t1 + dt, f0: relFreq(e.f0) - df, f1: relFreq(e.f1) + df });
    }
    setTime(e.t0);
    showSelection();
    requestMeasure();
  }
  function drawEvents(c, w, h, dpr) {
    if (!scan.show || !scan.events.length) return;
    c.lineWidth = dpr;
    scan.events.forEach((e, k) => {
      let x0 = fToX(relFreq(e.f0), w), x1 = fToX(relFreq(e.f1), w), y0 = tToY(e.t0, h), y1 = tToY(e.t1, h);
      if (x1 < 0 || x0 > w || y1 < 0 || y0 > h) return;
      const minPx = 5 * dpr; // keep narrow / short events visible when zoomed out
      if (x1 - x0 < minPx) { const m = (x0 + x1) / 2; x0 = m - minPx / 2; x1 = m + minPx / 2; }
      if (y1 - y0 < minPx) { const m = (y0 + y1) / 2; y0 = m - minPx / 2; y1 = m + minPx / 2; }
      c.strokeStyle = k === scan.selected ? '#ffd166' : 'rgba(255, 90, 54, 0.95)';
      c.lineWidth = 1.5 * dpr;
      c.strokeRect(x0, y0, x1 - x0, y1 - y0);
    });
  }

  // ---------- candidates (a candidates JSON file: README, Candidates file format) ----------
  function onCandidates(msg) {
    if (msg.error) { $('status').textContent = `Candidates: ${msg.error}`; return; }
    cands.items = msg.candidates; cands.selected = null; cands.name = msg.name;
    if (scored) clearScore(); // another detector's output
    const statuses = [...new Set(msg.candidates.map(candStatus).filter(Boolean))].sort();
    const f = $('candfilter');
    f.innerHTML = '';
    f.hidden = !statuses.length;
    const opt = (value, text) => { const o = document.createElement('option'); o.value = value; o.textContent = text; f.appendChild(o); };
    opt('', `all (${msg.candidates.length})`);
    for (const st of statuses) opt(st, `${st} (${msg.candidates.filter((c) => candStatus(c) === st).length})`);
    cands.filter = '';
    const notes = [];
    if (msg.truncated) notes.push(`first ${msg.candidates.length} of ${msg.total} loaded`);
    if (msg.skipped) notes.push(`${msg.skipped} entr${msg.skipped === 1 ? 'y' : 'ies'} without frequency/bandwidth/start/end skipped`);
    $('candnotes').textContent = [...msg.notes, ...notes].map((n) => `⚠ ${n}`).join(' · ');
    $('candnotes').hidden = !$('candnotes').textContent;
    $('candtitle').textContent = `${msg.name}${msg.dir ? ` (${msg.dir})` : ''}`;
    $('candtitle').title = msg.path;
    renderCandidates();
    $('candpanel').hidden = false;
    dirty.overlay = true;
  }
  /** A candidate's label (what the file says it is, e.g. a protocol or classifier class), '' when it has none. */
  const candStatus = (c) => c.label || '';
  const candVisible = (c) => !cands.filter || candStatus(c) === cands.filter;
  function renderCandidates() {
    const table = $('candtable'), shown = cands.items.filter(candVisible);
    const withLabel = cands.items.some((c) => candStatus(c)), withRecords = cands.items.some((c) => c.records !== undefined);
    table.innerHTML = '';
    const head = document.createElement('tr');
    for (const t of ['ID', 'Start', 'Duration', 'Centre', 'Width', ...(withLabel ? ['Label'] : []), ...(withRecords ? ['Records'] : [])]) {
      const th = document.createElement('th'); th.textContent = t; head.appendChild(th);
    }
    table.appendChild(head);
    for (const c of shown.slice(0, CAND_ROWS)) {
      const tr = document.createElement('tr');
      tr.className = 'ev' + (c === cands.selected ? ' on' : '');
      const cells = [c.id, fmtT(c.t0), fmtTime(c.t1 - c.t0), fmtHz((c.f0 + c.f1) / 2), fmtHz(c.f1 - c.f0)];
      if (withLabel) cells.push(candStatus(c) || '—');
      if (withRecords) cells.push(c.records ?? '');
      for (const t of cells) { const td = document.createElement('td'); td.textContent = String(t); tr.appendChild(td); }
      tr.onclick = () => goToCandidate(c);
      c.row = tr;
      table.appendChild(tr);
    }
    if (shown.length > CAND_ROWS) {
      const tr = document.createElement('tr'), td = document.createElement('td');
      td.colSpan = 7; td.className = 'more'; td.textContent = `… ${shown.length - CAND_ROWS} more (all drawn on the waterfall; click a box to select it)`;
      tr.appendChild(td); table.appendChild(tr);
    }
  }
  function goToCandidate(c) {
    if (cands.selected && cands.selected.row) cands.selected.row.classList.remove('on');
    cands.selected = c;
    if (c.row && c.row.isConnected) { c.row.classList.add('on'); c.row.scrollIntoView({ block: 'nearest' }); }
    goToBox(c);
  }
  /** On-screen box of candidate c (device px, widened to a 5 px minimum so narrow or short ones stay visible), or null. */
  function candBox(c, w, h, dpr) {
    let x0 = fToX(relFreq(c.f0), w), x1 = fToX(relFreq(c.f1), w), y0 = tToY(c.t0, h), y1 = tToY(c.t1, h);
    if (x1 < 0 || x0 > w || y1 < 0 || y0 > h) return null;
    const minPx = 5 * dpr;
    if (x1 - x0 < minPx) { const m = (x0 + x1) / 2; x0 = m - minPx / 2; x1 = m + minPx / 2; }
    if (y1 - y0 < minPx) { const m = (y0 + y1) / 2; y0 = m - minPx / 2; y1 = m + minPx / 2; }
    return { x0, x1, y0, y1 };
  }
  /** The selected candidate's label, placed before every other: -> the candidate, or null. */
  function selectedCandLabel(c, w, h, dpr) {
    const k = cands.selected;
    if (!k || !cands.show || !cands.ids || !candVisible(k)) return null;
    const b = candBox(k, w, h, dpr);
    if (!b || !(b.y1 - b.y0 > 12 * dpr)) return null;
    c.fillStyle = '#ffd166';
    placeLabel(c, k.label ? `${k.id} ${k.label}` : k.id, Math.max(0, b.x0) + 2 * dpr, Math.max(0, b.y0) + 2 * dpr, Math.min(h, b.y1), dpr, true);
    return k;
  }
  function drawCandidates(c, w, h, dpr, labelled = null) {
    if (!cands.show || !cands.items.length) return;
    c.lineWidth = 1.25 * dpr;
    c.textBaseline = 'top'; c.textAlign = 'left';
    // the selected box first: its label gets its own spot
    const sel0 = cands.items.indexOf(cands.selected), order = cands.items.map((_, n) => n);
    if (sel0 > 0) { order.splice(sel0, 1); order.unshift(sel0); }
    for (const n of order) {
      const k = cands.items[n];
      if (!candVisible(k)) continue;
      const b = candBox(k, w, h, dpr);
      if (!b) continue;
      const on = k === cands.selected, st = scored && scored.byCand.get(n);
      c.strokeStyle = on ? '#ffd166' : st ? SCORE_COLOUR[st] : CAND;
      c.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
      if (cands.ids && k !== labelled && (b.x1 - b.x0 > 30 * dpr || on) && b.y1 - b.y0 > 12 * dpr) {
        c.fillStyle = on ? '#ffd166' : st ? SCORE_COLOUR[st] : CAND;
        placeLabel(c, k.label ? `${k.id} ${k.label}` : k.id, Math.max(0, b.x0) + 2 * dpr, Math.max(0, b.y0) + 2 * dpr, Math.min(h, b.y1), dpr, on);
      }
    }
  }
  /** Truth boxes, dashed: the truth file's always (cyan), and after scoring the missed ones (orange) and the found (green). */
  function drawTruth(c, w, h, dpr) {
    const boxes = scored ? scored.truth : truth.boxes;
    if (!boxes.length) return;
    c.lineWidth = 1.25 * dpr; c.setLineDash([4 * dpr, 3 * dpr]);
    c.textBaseline = 'bottom'; c.textAlign = 'left';
    for (let n = 0; n < boxes.length; n++) {
      const k = boxes[n], b = candBox(k, w, h, dpr);
      if (!b) continue;
      const st = scored && scored.byTruth.get(n);
      const colour = st ? SCORE_COLOUR[st] : 'rgba(77, 216, 255, 0.85)';
      c.strokeStyle = colour;
      c.strokeRect(b.x0 - 2 * dpr, b.y0 - 2 * dpr, b.x1 - b.x0 + 4 * dpr, b.y1 - b.y0 + 4 * dpr);
      if (cands.ids && b.y1 - b.y0 > 12 * dpr) { c.fillStyle = colour; placeLabel(c, `${k.id}${st === 'miss' ? ' missed' : ''}`, Math.max(0, b.x0), Math.min(h - 13 * dpr, b.y1 + 2 * dpr), Math.min(h, b.y1 + 2 * dpr + 4 * 13 * dpr), dpr); }
    }
    c.setLineDash([]); c.textBaseline = 'top';
  }
  function onTruth(msg) {
    truth = { boxes: msg.boxes || [], name: msg.name || null };
    if (msg.error) $('status').textContent = `Truth: ${msg.error}`;
    if (scored) clearScore(); // scored against the old truth
    dirty.overlay = true;
  }
  function clearScore() {
    scored = null;
    $('candscoreline').hidden = true; $('candsavescore').disabled = true;
    dirty.overlay = true;
  }
  function onScoreResult(msg) {
    if (msg.error) { clearScore(); $('candscoreline').hidden = false; $('candscoreline').textContent = `⚠ ${msg.error}`; return; }
    const r = msg.result, pct = (x) => (x === null ? '–' : x > 0 && x < 0.001 ? `${(100 * x).toPrecision(2)} %` : `${(100 * x).toFixed(1)} %`);
    scored = {
      result: r, truth: msg.truth,
      // by position, not id: a detector may repeat ids
      byCand: new Map([...r.matches.map((m) => [m.detection_index, 'hit']), ...r.false_index.map((j) => [j, 'false'])]),
      byTruth: new Map([...r.matches.map((m) => [m.truth_index, 'hit']), ...r.missed_index.map((i) => [i, 'miss'])]),
    };
    const el = $('candscoreline');
    el.innerHTML = '';
    const span = (text, cls, title) => { const e = document.createElement('span'); e.textContent = text; if (cls) e.className = cls; if (title) e.title = title; el.appendChild(e); };
    span(`vs ${msg.truthName} (${r.truth} truth, IoU ≥ ${r.threshold}): `, '', msg.truthSource === 'annotations' ? 'the recording\'s SigMF annotations' : 'the truth file');
    span(`${r.hits} hit${r.hits === 1 ? '' : 's'}`, 'hit'); span(' · ');
    span(`${r.misses} missed`, 'miss'); span(' · ');
    span(`${r.false_alarms} false alarm${r.false_alarms === 1 ? '' : 's'}`, 'fa');
    span(` · precision ${pct(r.precision)} · recall ${pct(r.recall)} · F1 ${r.f1 === null ? '–' : r.f1.toFixed(3)}`);
    if (msg.shown < r.detections) span(` · all ${r.detections.toLocaleString()} candidates scored, the first ${msg.shown.toLocaleString()} drawn`, 'fa');
    if (r.errors.start_s) span(` · start error rms ${fmtTime(r.errors.start_s.rms)}, centre error rms ${fmtHz(r.errors.centre_hz.rms)}`);
    el.hidden = false;
    $('candsavescore').disabled = false;
    dirty.overlay = true;
  }
  /** The visible candidate under CSS point (x, y) of the waterfall (the smallest, when they overlap), or null. */
  function candidateAt(x, y) {
    if (!cands.show || !cands.items.length || !view) return null;
    const r = wfCss(), dpr = window.devicePixelRatio || 1, w = r.width * dpr, h = r.height * dpr;
    let best = null, bestArea = Infinity;
    for (const k of cands.items) {
      if (!candVisible(k)) continue;
      const b = candBox(k, w, h, dpr);
      if (!b || x * dpr < b.x0 || x * dpr > b.x1 || y * dpr < b.y0 || y * dpr > b.y1) continue;
      const area = (b.x1 - b.x0) * (b.y1 - b.y0);
      if (area < bestArea) { best = k; bestArea = area; }
    }
    return best;
  }

  // ---------- input ----------
  const ov = canvases.overlay;
  ov.addEventListener('contextmenu', (e) => e.preventDefault());
  ov.addEventListener('pointerdown', (e) => {
    if (!view) return;
    ov.focus();
    ov.setPointerCapture(e.pointerId);
    const r = wfCss();
    const pan = e.button === 1 || e.button === 2 || e.altKey;
    drag = { mode: pan ? 'pan' : 'select', x: e.clientX - r.left, y: e.clientY - r.top, view: { ...view }, moved: false };
    if (pan) ov.classList.add('panning');
  });
  ov.addEventListener('pointermove', (e) => {
    const r = wfCss(), x = e.clientX - r.left, y = e.clientY - r.top;
    hover = { x, y };
    dirty.overlay = dirty.spec = true;
    if (!drag) return;
    if (Math.abs(x - drag.x) + Math.abs(y - drag.y) > 4) drag.moved = true;
    if (drag.mode === 'pan') {
      const v = drag.view, df = ((x - drag.x) / r.width) * (v.f1 - v.f0), dt = ((y - drag.y) / r.height) * (v.t1 - v.t0);
      setView({ t0: v.t0 - dt, t1: v.t1 - dt, f0: v.f0 - df, f1: v.f1 - df });
    } else if (drag.moved) {
      const fa = xToF(drag.x, r.width), fb = xToF(x, r.width), ta = yToT(drag.y, r.height), tb = yToT(y, r.height);
      const fs = info.sampleRate;
      sel = {
        f0: Math.max(-fs / 2, Math.min(fa, fb)), f1: Math.min(fs / 2, Math.max(fa, fb)),
        t0: Math.max(0, Math.min(ta, tb)), t1: Math.min(info.duration, Math.max(ta, tb)),
      };
      showSelection();
    }
  });
  ov.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const r = wfCss();
    if (drag.mode === 'select' && !drag.moved && e.shiftKey) addMarker(xToF(e.clientX - r.left, r.width));
    else if (drag.mode === 'select' && !drag.moved) {
      const c = candidateAt(e.clientX - r.left, e.clientY - r.top);
      if (c) { goToCandidate(c); setTime(yToT(e.clientY - r.top, r.height)); } else {
        setTime(yToT(e.clientY - r.top, r.height));
        if (sel) { sel = null; showSelection(); }
      }
    } else if (drag.mode === 'select' && sel) { drag = null; showSelection(); requestMeasure(); }
    ov.classList.remove('panning');
    drag = null;
    dirty.overlay = true;
  });
  ov.addEventListener('pointerleave', () => { hover = null; dirty.overlay = dirty.spec = true; });
  ov.addEventListener('dblclick', () => setView(fullView()));

  function zoomAround(v, axis, at, factor) {
    if (axis === 't') return { ...v, t0: at - (at - v.t0) * factor, t1: at + (v.t1 - at) * factor };
    return { ...v, f0: at - (at - v.f0) * factor, f1: at + (v.f1 - at) * factor };
  }
  ov.addEventListener('wheel', (e) => {
    if (!view) return;
    e.preventDefault();
    const r = wfCss(), x = e.clientX - r.left, y = e.clientY - r.top;
    const factor = Math.exp(Math.max(-1, Math.min(1, e.deltaY * 0.0015)));
    if (e.shiftKey) {
      const df = (e.deltaY + e.deltaX) * 0.001 * (view.f1 - view.f0);
      setView({ ...view, f0: view.f0 + df, f1: view.f1 + df });
    } else if (e.ctrlKey || e.metaKey) setView(zoomAround(view, 'f', xToF(x, r.width), factor));
    else setView(zoomAround(view, 't', yToT(y, r.height), factor));
  }, { passive: false });

  const sp = canvases.spec;
  let specDrag = null;
  sp.addEventListener('wheel', (e) => {
    if (!view) return;
    e.preventDefault();
    const r = sp.getBoundingClientRect();
    setView(zoomAround(view, 'f', xToF(e.clientX - r.left, r.width), Math.exp(Math.max(-1, Math.min(1, e.deltaY * 0.0015)))));
  }, { passive: false });
  sp.addEventListener('pointerdown', (e) => {
    if (!view) return;
    sp.setPointerCapture(e.pointerId);
    const r = sp.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    if (ui.maskEdit && mask && !diffMode() && spec.plan) { maskPointer(e, x, y, r); return; }
    const bar = bandHits.find((b) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1);
    if (bar) { // zoom to the band
      const pad = (bar.band.f1 - bar.band.f0) * 0.15;
      setView({ ...view, f0: relFreq(bar.band.f0) - pad, f1: relFreq(bar.band.f1) + pad });
      return;
    }
    const near = markers.find((m) => Math.abs(fToX(relFreq(m.f), r.width) - x) < 5);
    if (near) { markDrag = near; return; }
    specDrag = { x: e.clientX, view: { ...view }, moved: false, shift: e.shiftKey };
  });
  sp.addEventListener('pointermove', (e) => {
    const r = sp.getBoundingClientRect();
    hover = { x: e.clientX - r.left, y: -1 };
    dirty.spec = dirty.overlay = true;
    if (markDrag) { markDrag.f = absFreq(xToF(e.clientX - r.left, r.width)); dirty.marks = true; return; }
    if (maskDrag !== null) { moveMaskPoint(maskDrag, e.clientX - r.left, e.clientY - r.top, r); return; }
    if (!specDrag) return;
    if (Math.abs(e.clientX - specDrag.x) > 3) specDrag.moved = true;
    if (specDrag.shift) return;
    const v = specDrag.view, df = ((e.clientX - specDrag.x) / r.width) * (v.f1 - v.f0);
    setView({ ...view, f0: v.f0 - df, f1: v.f1 - df });
  });
  sp.addEventListener('pointerup', (e) => {
    if (markDrag) { markDrag = null; saveMarks(); return; }
    if (maskDrag !== null) { maskDrag = null; setMask(mask); return; }
    if (specDrag && specDrag.shift && !specDrag.moved) addMarker(xToF(e.clientX - sp.getBoundingClientRect().left, sp.getBoundingClientRect().width));
    specDrag = null;
  });
  sp.addEventListener('pointerleave', () => { hover = null; dirty.spec = dirty.overlay = true; });
  sp.addEventListener('contextmenu', (e) => e.preventDefault());
  // mask editing (CSS px in, mask levels at the mask's own bin width)
  const maskShift = () => 10 * Math.log10(spec.plan.binHz / mask.binHz);
  function dbAtY(y, r) { const [lo, hi] = specRange(); return lo + ((r.height - y) / r.height) * (hi - lo); }
  function maskPointer(e, x, y, r) {
    const [lo, hi] = specRange(), sh = maskShift();
    const hit = mask.points.findIndex((pt) => Math.abs(fToX(relFreq(pt.f), r.width) - x) < 7 && Math.abs(r.height - ((pt.db + sh - lo) / (hi - lo)) * r.height - y) < 7);
    if (hit >= 0 && (e.button === 2 || e.altKey)) { if (mask.points.length > 2) { mask.points.splice(hit, 1); setMask(mask); } return; }
    if (hit >= 0) { maskDrag = hit; return; }
    if (e.button !== 0) return;
    const f = absFreq(xToF(x, r.width)), at = mask.points.findIndex((pt) => pt.f > f);
    const idx = at < 0 ? mask.points.length : at;
    mask.points.splice(idx, 0, { f, db: dbAtY(y, r) - sh });
    maskDrag = idx;
    dirty.spec = true;
  }
  function moveMaskPoint(i, x, y, r) {
    const pts = mask.points, lo = i > 0 ? pts[i - 1].f : -Infinity, hi = i < pts.length - 1 ? pts[i + 1].f : Infinity;
    pts[i] = { f: Math.min(hi - 1, Math.max(lo + 1, absFreq(xToF(x, r.width)))), db: dbAtY(y, r) - maskShift() };
    dirty.spec = true;
  }
  sp.addEventListener('dblclick', () => { const f = fullView(); setView({ ...view, f0: f.f0, f1: f.f1 }); });

  // ---------- help overlay ----------
  function showHelp(on = $('helppanel').hidden) {
    $('helppanel').hidden = !on;
    if (on && !ui.helpSeen) { ui.helpSeen = true; persist(); }
    if (on) $('helpclose').focus(); else $('overlay').focus();
  }
  $('helpbtn').addEventListener('click', () => showHelp());
  $('helpclose').addEventListener('click', () => showHelp(false));

  document.addEventListener('keydown', (e) => {
    const typing = ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName);
    if (e.key === '?' && !typing) { e.preventDefault(); showHelp(); return; }
    if (e.key === 'Escape' && !$('helppanel').hidden) { showHelp(false); return; }
    if (!info || info.missing.length) return;
    if (typing && e.key !== 'Escape') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return; // Ctrl+A, Ctrl+E ... belong to VS Code and the browser, not to the viewer
    const span = view.t1 - view.t0;
    switch (e.key) {
      case ' ': e.preventDefault(); setPlaying(!play.playing); break;
      case 'Home': setTime(0); break;
      case 'End': setTime(info.duration); break;
      case 'ArrowLeft': setTime(play.t - span / 100); break;
      case 'ArrowRight': setTime(play.t + span / 100); break;
      case 'Escape': if (audio.active) stopListening(); else if (!$('tdpanel').hidden) closeTimeDomain(); else { sel = null; showSelection(); } break;
      case 'm': if (hover) addMarker(xToF(hover.x, wfCss().width)); break;
      case 'p': peakMarker(); break;
      case 'r': freezeReference(); break;
      case 't': openTimeDomain(); break;
      case 'l': if (sel) { e.preventDefault(); showLabelInput(); } break; // preventDefault: the 'l' must not land in the input
      case 'Delete': case 'Backspace': if (markers.length) { markers.pop(); saveMarks(); } break;
      case '+': case '=': setView(zoomAround(view, 't', play.t, 0.5)); break;
      case '-': setView(zoomAround(view, 't', play.t, 2)); break;
      case '0': setView(fullView()); break;
      case 'f': $('follow').checked = ui.follow = !ui.follow; break;
      case 'x': extractSelection(); break;
      case 'e': runTool(); break;
      case 'c': copyCode(ui.codeLang); break;
      case 'a': if (audio.active) stopListening(); else startListening(); break;
    }
  });

  const onChange = (id, fn) => $(id).addEventListener('change', fn);
  onChange('fft', (e) => { ui.fft = e.target.value === 'auto' ? 'auto' : +e.target.value; requestView(); requestSpectrum(); persist(); });
  onChange('window', (e) => { ui.window = e.target.value; requestView(); requestSpectrum(); requestOverview(); persist(); });
  onChange('persist', (e) => { ui.persist = e.target.checked; dirty.spec = true; persist(); });
  onChange('occupancy', (e) => { ui.occupancy = e.target.checked; dirty.spec = true; });
  onChange('detail', (e) => { ui.detail = e.target.value; requestView(); persist(); });
  onChange('rowmode', (e) => { ui.rowmode = e.target.value; recolourAll(cur); recolourAll(prev); recolourAll(mini.im); dirty.wf = dirty.mini = true; persist(); });
  onChange('colormap', (e) => {
    ui.colormap = e.target.value; ui.colormapChosen = true; lut = Colormaps.lut(ui.colormap);
    recolourAll(cur); recolourAll(prev); recolourAll(mini.im); td.constDrawn = false;
    dirty.wf = dirty.axes = dirty.mini = dirty.td = true; persist();
  });
  const onRange = () => {
    const lo = +$('dbmin').value, hi = +$('dbmax').value;
    if (!(hi > lo)) return;
    ui.dbMin = lo; ui.dbMax = hi; rangeFitted = true;
    if (cur) ui.rangeBinHz = cur.plan.binHz;
    recolourAll(cur); recolourAll(prev); recolourAll(mini.im);
    Object.keys(dirty).forEach((k) => (dirty[k] = true));
    persist();
  };
  onChange('dbmin', onRange); onChange('dbmax', onRange);
  $('autorange').addEventListener('click', fitRange);
  onChange('annot', (e) => { ui.annotations = e.target.checked; dirty.overlay = true; });
  $('meta').addEventListener('click', () => vscode.postMessage({ type: 'editMetadata' }));
  $('play').addEventListener('click', () => setPlaying(!play.playing));
  $('rewind').addEventListener('click', () => setTime(0));
  $('scrub').addEventListener('input', (e) => setTime((+e.target.value / 100000) * info.duration, { fromScrub: true }));
  onChange('speed', (e) => { ui.speed = +e.target.value; persist(); });
  onChange('follow', (e) => { ui.follow = e.target.checked; });
  onChange('peakhold', (e) => { ui.peakHold = e.target.checked; spec.hold = null; dirty.spec = true; });
  onChange('minhold', (e) => { ui.minHold = e.target.checked; spec.hold = null; dirty.spec = true; });
  onChange('livetrace', (e) => { ui.liveTrace = e.target.checked; dirty.spec = dirty.marks = true; });
  onChange('avgdepth', (e) => { ui.avgDepth = +e.target.value; persist(); });
  $('reffreeze').addEventListener('click', freezeReference);
  $('refclear').addEventListener('click', clearReference);
  $('compare').addEventListener('click', () => vscode.postMessage({ type: 'compareWith' }));
  onChange('refdiff', (e) => { ui.refDiff = e.target.checked; dirty.spec = dirty.axes = true; });
  $('masklearn').addEventListener('click', learnMask);
  $('maskflat').addEventListener('click', flatMask);
  $('maskclear').addEventListener('click', () => setMask(null));
  onChange('maskedit', (e) => { ui.maskEdit = e.target.checked; dirty.spec = true; });
  $('maskscan').addEventListener('click', startScan);
  onChange('eventshow', (e) => { scan.show = e.target.checked; dirty.overlay = true; });
  $('eventclose').addEventListener('click', () => { $('eventpanel').hidden = true; });
  $('candload').addEventListener('click', () => {
    if (cands.items.length && $('candpanel').hidden) { $('candpanel').hidden = false; return; } // reopen the list first
    vscode.postMessage({ type: 'pickCandidates' });
  });
  $('candreload').addEventListener('click', () => vscode.postMessage({ type: 'pickCandidates' }));
  $('candclose').addEventListener('click', () => { $('candpanel').hidden = true; });
  $('candscore').addEventListener('click', () => {
    const th = +$('candiou').value;
    if (!(th > 0 && th <= 1)) { $('candscoreline').hidden = false; $('candscoreline').textContent = '⚠ IoU threshold: above 0, at most 1'; return; }
    vscode.postMessage({ type: 'score', threshold: th });
  });
  $('candsavescore').addEventListener('click', () => vscode.postMessage({ type: 'saveScore' }));
  $('seltruth').addEventListener('click', () => {
    if (!sel) return;
    vscode.postMessage({ type: 'addTruth', boxes: [{ t0: sel.t0, t1: sel.t1, f0: absFreq(sel.f0), f1: absFreq(sel.f1) }] });
  });
  $('candclear').addEventListener('click', () => {
    if (scored) clearScore();
    cands.items = []; cands.selected = null; $('candpanel').hidden = true; dirty.overlay = true;
    vscode.postMessage({ type: 'clearCandidates' });
  });
  onChange('candshow', (e) => { cands.show = e.target.checked; dirty.overlay = true; });
  onChange('candids', (e) => { cands.ids = e.target.checked; dirty.overlay = true; });
  $('candextract').addEventListener('click', () => {
    const items = cands.items.filter(candVisible).map(({ id, f0, f1, t0, t1, label }) => ({ id, f0, f1, t0, t1, label: label || null }));
    vscode.postMessage({ type: 'extractAll', items });
  });
  onChange('candfilter', (e) => { cands.filter = e.target.value; renderCandidates(); dirty.overlay = true; });
  onChange('avgtrace', (e) => { ui.avgTrace = e.target.checked; spec.avg = spec.line && Float32Array.from(spec.line); dirty.spec = true; });
  $('selzoom').addEventListener('click', () => {
    if (!sel) return;
    const pt = (sel.t1 - sel.t0) * 0.1, pf = (sel.f1 - sel.f0) * 0.1;
    setView({ t0: sel.t0 - pt, t1: sel.t1 + pt, f0: sel.f0 - pf, f1: sel.f1 + pf });
  });
  $('selplay').addEventListener('click', () => { if (!sel) return; setTime(sel.t0); play.until = sel.t1; setPlaying(true); });
  $('selcopy').addEventListener('click', () => { if (sel) vscode.postMessage({ type: 'copy', what: 'candidate', text: JSON.stringify(candidate(), null, 2) }); });
  $('selclear').addEventListener('click', () => { sel = null; showSelection(); });
  const extractSelection = () => { if (sel) vscode.postMessage({ type: 'extract', candidate: candidate() }); };
  /** Code that loads the box's samples (src/codegen.js), copied by the host; C repeats the language chosen last. */
  function copyCode(lang) {
    if (!sel || !lang) return;
    ui.codeLang = lang; persist();
    vscode.postMessage({ type: 'copyCode', lang, box: { t0: sel.t0, t1: sel.t1, f0: sel.f0, f1: sel.f1 } });
  }
  $('selcode').addEventListener('change', (e) => { copyCode(e.target.value); e.target.value = ''; e.target.blur(); }); // so C and the other keys work again
  $('seltd').addEventListener('click', () => openTimeDomain());
  function showLabelInput() { $('labelrow').hidden = false; $('labeltext').value = ''; $('labeltext').focus(); }
  function addBandFromSelection() {
    const label = $('labeltext').value.trim();
    if (!sel || !label) return;
    userBands.push({ f0: absFreq(sel.f0), f1: absFreq(sel.f1), label, user: true });
    $('labelrow').hidden = true;
    saveMarks();
  }
  $('sellabel').addEventListener('click', showLabelInput);
  $('labelok').addEventListener('click', addBandFromSelection);
  $('labeltext').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addBandFromSelection();
    if (e.key === 'Escape') $('labelrow').hidden = true;
    e.stopPropagation();
  });
  $('peakmarker').addEventListener('click', peakMarker);
  $('clearmarks').addEventListener('click', () => { markers = []; nextMarker = 1; saveMarks(); });
  onChange('timeaxis', (e) => { ui.timeAxis = e.target.value; Object.keys(dirty).forEach((k) => (dirty[k] = true)); showSelection(); persist(); });
  onChange('overviewToggle', (e) => { ui.overview = e.target.checked; if (ui.overview && !mini.im) requestOverview(); dirty.mini = true; persist(); });
  $('selextract').addEventListener('click', extractSelection);
  const runTool = () => { if (sel) vscode.postMessage({ type: 'runTool', candidate: candidate() }); };
  $('seltool').addEventListener('click', runTool);

  // ---------- audio monitor ----------
  // The host streams demodulated audio chunks (session.audio); each is scheduled back to back on a Web Audio clock. `chunks` maps
  // audio-clock time to recording time, so the playhead follows what is heard.
  function startListening() {
    if (!sel) return;
    stopListening();
    if (!audio.ctx) audio.ctx = new AudioContext();
    audio.ctx.resume();
    setPlaying(false);
    const from = play.t >= sel.t0 && play.t < sel.t1 ? play.t : sel.t0;
    listenedBox = { ...sel };
    Object.assign(audio, { reqId: audio.reqId + 1, active: true, ended: false, nextAt: 0, chunks: [], sources: [], post: {}, lastPos: 0 });
    $('sellisten').textContent = 'Stop';
    $('listennote').textContent = 'starting…';
    vscode.postMessage({ type: 'audioStart', reqId: audio.reqId, t0: sel.t0, t1: sel.t1, f0: sel.f0, f1: sel.f1, mode: $('listenmode').value, from });
  }
  function stopListening() {
    if (!audio.active) return;
    vscode.postMessage({ type: 'audioStop', reqId: audio.reqId });
    for (const src of audio.sources) { try { src.stop(); } catch { /* not started yet */ } }
    audio.active = false; audio.sources = []; audio.chunks = [];
    $('sellisten').textContent = 'Listen';
    $('listennote').textContent = '';
  }
  function onAudio(msg) {
    if (msg.reqId !== audio.reqId || !audio.active) return;
    if (msg.type === 'audioPlan') { $('listennote').textContent = `${$('listenmode').value.toUpperCase()} · channel ${fmtRate(msg.channelRate)}`; return; }
    if (msg.type === 'audioEnd') {
      audio.ended = true;
      if (msg.error) { stopListening(); $('listennote').textContent = `audio failed: ${msg.error}`; }
      else if (!audio.chunks.length) stopListening();
      return;
    }
    if (!msg.samples) return;
    const ctx = audio.ctx, x = SignalMath.audioPost(audio.post, toArray(msg.samples, Float32Array), msg.rate);
    if (!x.length) return;
    const buf = ctx.createBuffer(1, x.length, msg.rate);
    buf.copyToChannel(x, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const when = Math.max(audio.nextAt, ctx.currentTime + 0.08); // after the previous chunk, or a little ahead after a gap
    src.start(when);
    src.onended = () => { audio.sources = audio.sources.filter((s2) => s2 !== src); };
    audio.sources.push(src);
    audio.chunks.push({ at: when, t: msg.t, dur: x.length / msg.rate });
    if (audio.chunks.length > 64) audio.chunks.shift();
    audio.nextAt = when + x.length / msg.rate;
  }
  /** Each frame while listening: the playhead to the recording time being heard; report it to the host (flow control). */
  function audioFrame() {
    const now = audio.ctx.currentTime;
    const c = audio.chunks.find((k) => now >= k.at && now < k.at + k.dur);
    if (c) {
      const t = c.t + (now - c.at);
      setTime(t);
      if (ui.follow && (t > view.t1 || t < view.t0)) { const span = view.t1 - view.t0; setView({ ...view, t0: t - 0.02 * span, t1: t + 0.98 * span }); }
      if (performance.now() - audio.lastPos > 150) { audio.lastPos = performance.now(); vscode.postMessage({ type: 'audioPos', reqId: audio.reqId, t }); }
      if ($('listennote').textContent.startsWith('buffering')) $('listennote').textContent = '';
    } else if (audio.chunks.length && now >= audio.nextAt) {
      if (audio.ended) stopListening(); else $('listennote').textContent = 'buffering…';
    }
  }
  $('sellisten').addEventListener('click', () => (audio.active ? stopListening() : startListening()));
  $('listenmode').addEventListener('change', () => { if (audio.active) startListening(); });

  // ---------- host messages ----------
  function onInit(msg) {
    reloadNote = null;
    info = msg.info;
    fill($('window'), msg.windows, ui.window);
    ui.colormap = ui.colormap || msg.settings.colormap;
    $('colormap').value = ui.colormap;
    lut = Colormaps.lut(ui.colormap);
    renderInfo();
    cur = prev = null; sel = null; showSelection();
    closeTimeDomain();
    mini.im = null;
    shrunk = null;
    filterOverlay = null; // drawn for the old metadata
    refreshAnnotations();
    markers = (msg.marks && msg.marks.markers || []).map((m, i) => ({ id: i + 1, f: m.f }));
    nextMarker = markers.length + 1;
    userBands = (msg.marks && msg.marks.bands || []).map((b) => ({ ...b, user: true }));
    mask = msg.marks && msg.marks.mask && msg.marks.mask.points && msg.marks.mask.points.length >= 2 ? msg.marks.mask : null;
    // saved before masks had a basis: two points at one level can only be Flat (dsp/mask.basisOf)
    if (mask && !mask.basis && mask.points.length === 2 && mask.points[0].db === mask.points[1].db) mask.basis = 'mean';
    for (const id of ['maskedit', 'maskclear', 'maskscan', 'occupancy']) $(id).disabled = !mask;
    maskInfo();
    scan.events = []; scan.running = false; $('eventpanel').hidden = true;
    cands.items = []; cands.selected = null; $('candpanel').hidden = true; // the host re-sends a remembered file after init
    clearReference();
    dirty.marks = true;
    if (info.missing.length) {
      $('status').textContent = `Unknown ${info.missing.join(' and ')}: use Metadata… to set ${info.missing.length > 1 ? 'them' : 'it'}.`;
      return;
    }
    // the tab's own state first (it is the newest); else the view saved for this recording, if the recording has not changed since
    const sameFile = saved.fileName === info.fileName && saved.view;
    const stored = !sameFile && msg.viewState && msg.viewState.sampleRate === info.sampleRate && msg.viewState.sampleCount === info.sampleCount
      ? msg.viewState : null;
    view = clampView(sameFile ? saved.view : stored ? stored.view : fullView());
    if (stored) {
      play.t = Math.min(Math.max(0, stored.t), info.duration);
      if (stored.dbMin !== null) { ui.dbMin = stored.dbMin; ui.dbMax = stored.dbMax; ui.rangeBinHz = stored.rangeBinHz; }
      rangeFitted = stored.dbMin !== null;
    } else if (!sameFile) { play.t = 0; rangeFitted = false; }
    if (ui.dbMin !== null) showRange();
    setTime(play.t);
    Object.keys(dirty).forEach((k) => (dirty[k] = true));
    resize();
    requestView();
    requestSpectrum();
    requestOverview();
  }

  /** The recording changed on disk (src/watch.js): keep the view, playhead, selection and marks, clamped to the new recording.
   *  When the view showed the end of a recording that grew, it follows the new end (the whole recording stays whole). */
  let reloadNote = null; // {text, title, warn}: the info bar's note after the file changed on disk
  // what a shrink of the file took away (view, selection, Time / IQ open), restored if the file grows back while the user has
  // not moved: a slow rewrite in place passes through shorter versions of the file on its way back to full length
  let shrunk = null;

  function onReload(msg) {
    const old = info;
    info = msg.info;
    stopListening();
    reloadNote = { text: `reloaded ${new Date().toLocaleTimeString()}`, title: 'The file changed on disk and was read again (rftoolbench.autoReload)' };
    if (old && (old.sampleRate !== info.sampleRate || old.centerFreq !== info.centerFreq)) filterOverlay = null; // drawn for the old metadata
    refreshAnnotations();
    renderInfo();
    if (info.missing.length) { $('status').textContent = `Reloaded: unknown ${info.missing.join(' and ')} (Metadata…)`; return; }
    const tol = 2 / (info.sampleRate || 1), same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    let v = view || fullView(), restored = false, reopenTd = !$('tdpanel').hidden;
    if (shrunk && same(view, shrunk.after.view) && same(sel, shrunk.after.sel) && info.sampleRate === shrunk.rate) {
      if (info.duration >= shrunk.duration - tol) { v = shrunk.view; sel = shrunk.sel; reopenTd = reopenTd || shrunk.td; restored = true; shrunk = null; }
    } else shrunk = null; // the user has moved on since the shrink
    if (!restored && old && view && info.duration > old.duration && view.t1 >= old.duration - tol) {
      const span = view.t1 - view.t0; // the view showed the end: follow it
      v = view.t0 <= tol ? { ...view, t0: 0, t1: info.duration } : { ...view, t0: info.duration - span, t1: info.duration };
    }
    if (old && !restored && info.duration < old.duration - tol && !shrunk) {
      shrunk = { view, sel, td: !$('tdpanel').hidden, duration: old.duration, rate: old.sampleRate };
    }
    if (old && view && (info.sampleRate !== old.sampleRate) && view.f1 - view.f0 >= old.sampleRate * 0.999) v = { ...v, f0: -info.sampleRate / 2, f1: info.sampleRate / 2 };
    view = clampView(v);
    play.t = Math.min(play.t, info.duration);
    const half = info.sampleRate / 2;
    if (sel && (sel.t0 >= info.duration || sel.f0 >= half || sel.f1 <= -half)) { sel = null; closeTimeDomain(); }
    else if (sel) sel = { ...sel, t1: Math.min(sel.t1, info.duration), f0: Math.max(sel.f0, -half), f1: Math.min(sel.f1, half) };
    if (shrunk) shrunk.after = { view, sel };
    showSelection();
    // keep the old waterfall on screen until the new rows arrive (no black flash on every reload of a live capture)
    if (cur && cur.count) prev = cur;
    cur = null; mini.im = null; spec.holdKey = ''; spec.staleBelow = spec.reqId; pframes.want = ''; pframes.msg = null;
    setTime(play.t);
    Object.keys(dirty).forEach((k) => (dirty[k] = true));
    requestView(); requestSpectrum(); requestOverview();
    if (sel) requestMeasure();
    if (sel && reopenTd) openTimeDomain();
    persist();
  }

  /** SigMF annotations (bands) and the absolute time axis from the recording's metadata, at init and on each reload. */
  function refreshAnnotations() {
    $('timeaxis').disabled = !info.datetime;
    if (!info.datetime) { ui.timeAxis = 'rel'; $('timeaxis').value = 'rel'; }
    annotationBands = info.annotations.filter((a) => a.freqLo !== null && a.freqHi !== null && a.label)
      .map((a) => ({ f0: a.freqLo, f1: a.freqHi, label: a.label, user: false }))
      .filter((b, i, all) => all.findIndex((x) => x.f0 === b.f0 && x.f1 === b.f1 && x.label === b.label) === i);
    renderMarkPanel();
    dirty.spec = dirty.wf = true;
  }

  function renderInfo() {
    const el = $('info');
    el.innerHTML = '';
    const add = (text, title, cls = 'chip') => { const s = document.createElement('span'); s.className = cls; s.textContent = text; if (title) s.title = title; el.appendChild(s); };
    add(info.fileName, info.title || '', 'name');
    const src = (k) => (info.sources[k] ? `from ${info.sources[k]}` : '');
    add(info.format, '');
    if (info.datatype) add(info.datatype, src('datatype'));
    if (info.sampleRate) add(fmtRate(info.sampleRate), src('sampleRate'));
    // a centre of 0 given by the metadata is a baseband recording; none given, the centre is unknown
    add(info.centerFreq ? `fc ${fmtHz(info.centerFreq)}` : info.sources.centerFreq ? 'baseband (fc 0)' : 'baseband (fc unknown)', src('centerFreq'));
    if (info.duration) add(fmtTime(info.duration), `${info.sampleCount.toLocaleString()} samples`);
    if (info.datetime) add(info.datetime.replace('T', ' '), src('datetime'));
    for (const n of info.notes) add('note', n, 'chip warn');
    for (const m of info.missing) add(`${m} unknown`, 'use Metadata…', 'chip warn');
    if (reloadNote) add(reloadNote.text, reloadNote.title, reloadNote.warn ? 'chip warn' : 'chip');
    if (filterOverlay) {
      add(`filter: ${filterOverlay.name} ✕`, 'the filter response drawn on the spectrum: click to remove', 'chip filter');
      el.lastChild.addEventListener('click', () => { filterOverlay = null; renderInfo(); dirty.spec = true; });
    }
    if (compared) {
      const by = { extraction: 'by where it was extracted', datetime: 'by their start times (core:datetime)', manual: 'by the offset set by hand', start: 'at their starts (nothing else to go on)' }[compared.by];
      const off = compared.offset ? `, starts at ${compared.offset > 0 ? '+' : ''}${fmtTime(compared.offset)}` : '';
      add(`vs ${compared.name}${compared.linked ? ' (linked)' : ''}`, `Compared with ${compared.name}: its spectrum is the pink trace, lined up ${by}${off}. Click to set its time offset.`, 'chip compare');
      el.lastChild.addEventListener('click', () => vscode.postMessage({ type: 'compareOffset' }));
      add('✕', 'stop comparing', 'chip compare');
      el.lastChild.addEventListener('click', () => vscode.postMessage({ type: 'compareClear' }));
      for (const n of compared.notes) add('note', n, 'chip warn');
    }
  }

  window.addEventListener('message', (e) => {
    const msg = e.data;
    switch (msg.type) {
      case 'init': onInit(msg); break;
      case 'reload': onReload(msg); break;
      case 'reloadError':
        reloadNote = { text: 'file unreadable: showing it as it was', title: `The file changed on disk and cannot be read now: ${msg.message}. It reloads when it is readable again.`, warn: true };
        if (info) renderInfo();
        break;
      case 'plan':
        if (msg.viewId !== viewId) break;
        if (cur && cur.count) prev = cur;
        cur = newImage(msg.viewId, msg.plan);
        followBinWidth(msg.plan.binHz);
        dirty.axes = true;
        status();
        break;
      case 'rows': onRows(msg); break;
      case 'viewDone': if (cur && cur.viewId === msg.viewId) { cur.done = true; prev = null; status(); dirty.wf = true; } break;
      case 'spectrum': onSpectrum(msg); break;
      case 'persist': onPersist(msg); break;
      case 'overviewPlan': case 'overviewRows': case 'overviewDone': onOverview(msg); break;
      case 'measureResult': onMeasure(msg); break;
      case 'timedomainResult': onTimeDomain(msg); break;
      case 'maskScanProgress': case 'maskScanResult': onScan(msg); break;
      case 'candidates': onCandidates(msg); break;
      case 'truth': onTruth(msg); break;
      case 'scoreResult': onScoreResult(msg); break;
      case 'audioPlan': case 'audioChunk': case 'audioEnd': onAudio(msg); break;
      case 'filterOverlay': filterOverlay = msg.overlay; renderInfo(); dirty.spec = true; break;
      case 'compare': onCompare(msg.info); break;
      case 'compareSpectrum': onCompareSpectrum(msg); break;
      case 'linkTime': onLinkTime(msg.t); break;
      case 'linkView': onLinkView(msg); break;
      case 'error': $('status').textContent = `Error: ${msg.message}`; spec.inflight = false; break;
    }
  });

  requestAnimationFrame(frame);
  vscode.postMessage({ type: 'ready' });
})();
