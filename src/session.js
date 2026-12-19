'use strict';
// One viewer's host side, independent of VS Code (so tools/devserver.js can drive the same webview in a browser): answers the
// webview's 'view' and 'spectrum' requests for a recording on the shared worker pool. Anything VS Code-specific (clipboard,
// metadata prompts) is passed in as `handlers`.

const path = require('path');
const formats = require('./iq/formats');
const compare = require('./compare');
/** formats.describe for compare.align's chains of extractions. */
const describeFile = (p, member) => formats.describe(p, { member });
const { planView } = require('./dsp/spectrogram');
const { WINDOWS } = require('./dsp/fft');
const { findEvents, validateMask } = require('./dsp/mask');
const candidates = require('./candidates');
const score = require('./score');
const { audioPlan } = require('./dsp/demod');
const codegen = require('./codegen');

const SCAN_MAX_ROWS = 4000;
const SCAN_COLS = 2048;

const ROW_FLUSH_MS = 30; // rows finished within this long go to the webview in one message
const AUDIO_CHUNK = 12000; // audio samples per message (0.25 s)
const AUDIO_AHEAD_S = 1.5; // compute at most this far ahead of what the webview reports it has played
const AUDIO_IN_FLIGHT = 3; // chunks computed at once (on different workers)
const AUDIO_SILENT_MS = 5000; // end a stream when the webview has reported no playback position for this long

/** A saved view (webview -> host -> workspace -> webview), reduced to what the viewer restores, or null if it is not one:
 *  {view: {t0, t1, f0, f1}, t, sampleRate, sampleCount (the recording it was saved for), dbMin, dbMax, rangeBinHz (or null)}. */
function viewState(s) {
  const num = (x) => typeof x === 'number' && Number.isFinite(x);
  if (!s || typeof s !== 'object' || !s.view || !['t0', 't1', 'f0', 'f1'].every((k) => num(s.view[k]))) return null;
  if (!(s.view.t1 > s.view.t0 && s.view.f1 > s.view.f0) || !num(s.t) || !(s.sampleRate > 0) || !(s.sampleCount > 0)) return null;
  const range = num(s.dbMin) && num(s.dbMax) && s.dbMax > s.dbMin;
  return {
    view: { t0: s.view.t0, t1: s.view.t1, f0: s.view.f0, f1: s.view.f1 }, t: s.t, sampleRate: s.sampleRate, sampleCount: s.sampleCount,
    dbMin: range ? s.dbMin : null, dbMax: range ? s.dbMax : null, rangeBinHz: range && s.rangeBinHz > 0 ? s.rangeBinHz : null,
  };
}

class ViewerSession {
  /** @param pool  dsp/pool.Pool
   *  @param getDesc  () -> the recording's current descriptor (it changes when metadata is edited)
   *  @param post  (msg) -> sends to the webview
   *  @param options  {fileName, maxFft: () -> number, settings: () -> {colormap}, loadMarks, loadView (a saved viewState), candidatesFile: () -> path|null and
   *                   rememberCandidates: (path|null) -> the candidates file shown over this recording, pickCandidates: async ()
   *                   -> path|null (a file dialog), handlers: {type: async (msg) => ...}} */
  constructor(pool, getDesc, post, options) {
    this.pool = pool;
    this.getDesc = getDesc;
    this.post = (m) => { if (!this.disposed) post(m); }; // work finishing after dispose (a switched page) posts nothing
    this.options = options;
    this.channel = pool.allocChannel();
    this.overviewChannel = pool.allocChannel(); // the minimap's whole-recording image
    this.scanChannel = pool.allocChannel(); // new-energy scans
    this.persistChannel = pool.allocChannel(); // persistence: a newer request abandons the one before
    this.viewSeq = { view: 0, overview: 0 }; // the latest id asked for, per kind
  }

  init() {
    this.post({
      type: 'init', info: info(this.getDesc(), this.options.fileName), settings: this.options.settings(), windows: WINDOWS,
      marks: this.options.loadMarks ? this.options.loadMarks() : null,
      viewState: this.options.loadView ? viewState(this.options.loadView()) : null,
    });
    const file = this.options.candidatesFile && this.options.candidatesFile();
    if (file) this.showCandidates(file, true);
    if (this.compare) this.postCompare(); // the webview was reloaded
    this.postTruth();
  }

  /** Posts the candidates in `file` (candidates.js) with any mismatch notes. `quiet`: a remembered file that has gone is forgotten
   *  rather than reported. */
  showCandidates(file, quiet = false) {
    let list;
    try {
      list = candidates.load(file);
    } catch (e) {
      if (quiet) { if (this.options.rememberCandidates) this.options.rememberCandidates(null); return; }
      this.post({ type: 'candidates', error: e.code === 'ENOENT' ? `${path.basename(file)} not found` : e.message });
      return;
    }
    this.candidatesPath = file;
    this.post({ type: 'candidates', name: path.basename(file), dir: path.basename(path.dirname(file)), ...list, notes: candidates.check(list, this.getDesc()) });
  }

  // ---------- ground truth and scoring ----------
  /** The truth file's boxes to the webview (drawn dashed); SigMF annotations are shown as annotations already. */
  postTruth() {
    let t = { source: null, boxes: [] };
    try { t = score.loadTruth(this.getDesc()); } catch (e) { this.post({ type: 'truth', error: e.message, boxes: [] }); return; }
    this.post({ type: 'truth', source: t.source, name: t.path ? path.basename(t.path) : null, boxes: t.source === 'file' ? t.boxes : [] });
  }
  /** Scores the loaded candidates against the recording's truth at overlap `threshold` (score.js). Posts {type: 'scoreResult',
   *  result, truth (boxes), truthSource, truthName} or {error}; keeps the last for saving. */
  scoreCandidates(threshold) {
    const fail = (error) => { this.lastScore = null; this.post({ type: 'scoreResult', error }); };
    if (!this.candidatesPath) return fail('load a candidates file (your detector\'s output) first');
    const desc = this.getDesc();
    let truth, det;
    try {
      truth = score.loadTruth(desc);
      if (!truth.boxes.length) return fail(`no ground truth: label boxes with Add to truth (selection panel), or put ${path.basename(score.truthPath(desc))} beside the recording`);
      // the file as it is now (the detector may have rerun since it was loaded), all of it: shown again first, so what is
      // coloured is what was scored (the view shows at most candidates.MAX_CANDIDATES)
      det = candidates.load(this.candidatesPath, { max: Infinity });
    } catch (e) { return fail(e.code === 'ENOENT' ? `${path.basename(e.path || '')} not found` : e.message); }
    // the list drawn is the one scored (one read of the file), cut to what the view draws
    const shown = { ...det, candidates: det.candidates.slice(0, candidates.MAX_CANDIDATES), truncated: det.candidates.length > candidates.MAX_CANDIDATES };
    this.post({ type: 'candidates', name: path.basename(this.candidatesPath), dir: path.basename(path.dirname(this.candidatesPath)), ...shown, notes: candidates.check(shown, desc) });
    const result = score.score(truth.boxes, det.candidates, { threshold });
    this.lastScore = {
      recording: path.basename(desc.dataPath), candidates_file: this.candidatesPath, truth_file: truth.path, truth_source: truth.source,
      candidates_skipped: det.skipped, ...result,
    };
    this.post({ type: 'scoreResult', result, truth: truth.boxes, truthSource: truth.source, truthName: path.basename(truth.path), shown: Math.min(det.candidates.length, candidates.MAX_CANDIDATES) });
  }

  async handle(msg) {
    try {
      if (msg.type === 'ready') this.init();
      else if (msg.type === 'view') await this.view(msg, 'view', this.channel);
      else if (msg.type === 'overview') await this.view(msg, 'overview', this.overviewChannel);
      else if (msg.type === 'spectrum') await this.spectrum(msg);
      else if (msg.type === 'measure' || msg.type === 'timedomain') await this.analyse(msg);
      else if (msg.type === 'maskScan') await this.maskScan(msg);
      else if (msg.type === 'maskScanCancel') this.pool.bump(this.scanChannel);
      else if (msg.type === 'persist') await this.persist(msg);
      else if (msg.type === 'copyCode') {
        const text = codegen.snippet(this.getDesc(), msg.box, msg.lang);
        if (this.options.handlers.copy) await this.options.handlers.copy({ type: 'copy', what: `${codegen.LANGS[msg.lang]} snippet`, text });
      }
      else if (msg.type === 'audioStart') await this.audio(msg);
      else if (msg.type === 'audioPos') { if (msg.reqId === this.audioId) { this.audioPlayed = msg.t; this.audioHeard = Date.now(); } }
      else if (msg.type === 'audioStop') { if (!msg.reqId || msg.reqId === this.audioId) this.audioId = 0; }
      else if (msg.type === 'pickCandidates') {
        const file = this.options.pickCandidates && (await this.options.pickCandidates());
        if (!file) return;
        if (this.options.rememberCandidates) this.options.rememberCandidates(file);
        this.showCandidates(file);
      } else if (msg.type === 'clearCandidates') { this.candidatesPath = null; if (this.options.rememberCandidates) this.options.rememberCandidates(null); }
      else if (msg.type === 'score') this.scoreCandidates(msg.threshold);
      else if (this.options.handlers[msg.type]) await this.options.handlers[msg.type](msg);
    } catch (e) {
      this.post({ type: 'error', message: e.message });
    }
  }

  /** A waterfall image: kind 'view' (the main waterfall) or 'overview' (the minimap), each on its own channel, so neither cancels
   *  the other. Messages: <kind>Plan, <kind>Rows, <kind>Done ('plan', 'rows', 'viewDone' for the main view). */
  async view(msg, kind, channel) {
    const desc = this.getDesc();
    if (desc.missing.length) return;
    const types = kind === 'view' ? ['plan', 'rows', 'viewDone'] : ['overviewPlan', 'overviewRows', 'overviewDone'];
    this.viewSeq[kind] = msg.viewId;
    const plan = planView(desc, msg, this.options.maxFft());
    this.post({ type: types[0], viewId: msg.viewId, plan });
    let batch = [], timer = null;
    const flush = () => {
      timer = null;
      if (!batch.length || this.viewSeq[kind] !== msg.viewId) { batch = []; return; }
      const rows = new Int32Array(batch.reduce((n, b) => n + b.rows.length, 0));
      const mean = new Float32Array(rows.length * plan.outCols), peak = new Float32Array(rows.length * plan.outCols);
      let o = 0;
      for (const b of batch) {
        rows.set(b.rows, o);
        mean.set(b.mean, o * plan.outCols); peak.set(b.peak, o * plan.outCols);
        o += b.rows.length;
      }
      batch = [];
      this.post({ type: types[1], viewId: msg.viewId, rows, mean, peak });
    };
    const done = await this.pool.runView(formats.workerView(desc), plan, channel, (rows, mean, peak) => {
      batch.push({ rows, mean, peak });
      timer ??= setTimeout(flush, ROW_FLUSH_MS);
    });
    if (timer) { clearTimeout(timer); flush(); }
    if (done) this.post({ type: types[2], viewId: msg.viewId });
  }

  /** New-energy scan: the whole recording (over the mask's frequency span) as a spectrogram at the mask's bin width -- each row the
   *  per-bin peak of every frame in it (detail 'full': nothing between rows is skipped, unless asked for 'sparse') --, then
   *  dsp/mask.findEvents. Posts maskScanProgress while running, then maskScanResult. */
  async maskScan(msg) {
    const desc = this.getDesc();
    if (desc.missing.length) return;
    validateMask(msg.mask);
    const fs = desc.sampleRate, fc = desc.centerFreq || 0, mask = msg.mask;
    const n = Math.min(this.options.maxFft(), Math.max(64, 2 ** Math.round(Math.log2(fs / mask.binHz))));
    const f0 = Math.max(-fs / 2, mask.points[0].f - fc), f1 = Math.min(fs / 2, mask.points[mask.points.length - 1].f - fc);
    if (!(f1 > f0)) throw new Error('the mask does not overlap the recording\'s band');
    const rows = Math.max(1, Math.min(SCAN_MAX_ROWS, Math.floor(desc.sampleCount / n)));
    const plan = planView(desc, { t0: 0, t1: desc.sampleCount / fs, f0, f1, rows, cols: SCAN_COLS, fftSize: n, window: msg.window, detail: msg.detail || 'full' }, this.options.maxFft());
    const peak = new Float32Array(plan.rows * plan.outCols);
    let done = 0, last = 0;
    const t = Date.now();
    const complete = await this.pool.runView(formats.workerView(desc), plan, this.scanChannel, (rowList, _mean, rowPeak) => {
      for (let i = 0; i < rowList.length; i++) peak.set(rowPeak.subarray(i * plan.outCols, (i + 1) * plan.outCols), rowList[i] * plan.outCols);
      done += rowList.length;
      if (Date.now() - last > 200) { last = Date.now(); this.post({ type: 'maskScanProgress', reqId: msg.reqId, done, total: plan.rows }); }
    });
    if (!complete) { this.post({ type: 'maskScanResult', reqId: msg.reqId, cancelled: true }); return; }
    const found = findEvents(peak, plan, fc, mask);
    this.post({
      type: 'maskScanResult', reqId: msg.reqId, ...found, seconds: (Date.now() - t) / 1000,
      plan: { rows: plan.rows, fftSize: plan.fftSize, binHz: plan.binHz, detail: plan.detail, rowDt: (plan.t1 - plan.t0) / plan.rows },
    });
  }

  /** Audio monitor: demodulates box msg {t0, t1, f0, f1, mode} from time msg.from and streams it as audioChunk messages
   *  ({t (recording time of the first sample), rate, samples}), staying at most AUDIO_AHEAD_S ahead of the playback position the
   *  webview reports (audioPos), then audioEnd. A newer audioStart, or audioStop, ends it. */
  async audio(msg) {
    const desc = this.getDesc();
    if (desc.missing.length) return;
    const req = { t0: msg.t0, t1: msg.t1, f0: msg.f0, f1: msg.f1, mode: msg.mode };
    const p = audioPlan(desc, req);
    const id = msg.reqId;
    this.audioId = id;
    const from = Math.max(p.t0, Math.min(msg.from ?? p.t0, p.t0 + p.nAudio / p.rate));
    this.audioPlayed = from;
    this.audioHeard = Date.now();
    this.post({ type: 'audioPlan', reqId: id, rate: p.rate, t0: p.t0, duration: p.nAudio / p.rate, channelRate: p.r1 });
    const view = formats.workerView(desc), live = () => this.audioId === id;
    const queue = [];
    let m = Math.floor((from - p.t0) * p.rate), error = null;
    try {
      while (live() && (m < p.nAudio || queue.length)) {
        // keep up to AUDIO_IN_FLIGHT chunks computing, while they are within AUDIO_AHEAD_S of the playback position
        while (m < p.nAudio && queue.length < AUDIO_IN_FLIGHT && p.t0 + m / p.rate - this.audioPlayed < AUDIO_AHEAD_S) {
          const m0 = m, m1 = Math.min(p.nAudio, m + AUDIO_CHUNK);
          // caught at once: a job that fails while an earlier one is awaited must not become an unhandled rejection
          const job = this.pool.analyse('audio', view, { ...req, m0, m1 }).catch((e) => ({ failed: e }));
          queue.push({ t: p.t0 + m0 / p.rate, job });
          m = m1;
        }
        if (!queue.length) {
          // the webview reports what it has played; silence from it (its panel hidden or gone) ends the stream
          if (Date.now() - this.audioHeard > AUDIO_SILENT_MS) break;
          await new Promise((r) => setTimeout(r, 40));
          continue;
        }
        const { t, job } = queue.shift();
        const samples = await job;
        if (!live()) return;
        if (samples && samples.failed) throw samples.failed;
        if (!samples) break; // the pool was disposed
        this.post({ type: 'audioChunk', reqId: id, t, rate: p.rate, samples });
      }
    } catch (e) {
      error = e.message || String(e);
    } finally {
      if (live()) { this.audioId = 0; this.post({ type: 'audioEnd', reqId: id, error }); }
    }
  }

  async analyse(msg) {
    const desc = this.getDesc();
    if (desc.missing.length) return;
    const result = await this.pool.analyse(msg.type, formats.workerView(desc), msg);
    this.post({ type: `${msg.type}Result`, reqId: msg.reqId, result });
  }

  async spectrum(msg) {
    const desc = this.getDesc();
    if (desc.missing.length) return;
    const r = await this.pool.spectrum(formats.workerView(desc), msg, this.options.maxFft());
    this.post({ type: 'spectrum', reqId: msg.reqId, t: msg.t, plan: r.plan, mean: r.mean, peak: r.peak });
    if (this.compare) this.queueCompare(desc, msg, r.plan);
  }

  // ---------- comparing with another recording ----------
  /** Compare with another recording (null: stop): `c` = {desc: () => its description, offset: s or null (null: worked out,
   *  compare.align), name}. Its spectrum then follows this one's, at the same absolute time and frequencies. */
  setCompare(c) {
    this.compare = c ? { ...c } : null;
    this.postCompare();
  }
  compareInfo() {
    const c = this.compare;
    if (!c) return null;
    const b = c.desc(), al = compare.align(this.getDesc(), b, { offset: c.offset, describe: describeFile });
    return { name: c.name, by: al.by, offset: al.offset, time: al.time, freq: al.freq, notes: al.notes, centerFreq: b.centerFreq || 0, sampleRate: b.sampleRate, linked: !!c.linked, linkZoom: !!c.linkZoom };
  }
  /** The comparison to the webview. A compared recording that cannot be read (deleted, half written) stays compared, with a
   *  note: it comes back when it can be read again. */
  postCompare() {
    let info = null;
    const c = this.compare;
    try { info = this.compareInfo(); } catch (e) {
      info = { name: c.name, by: 'start', offset: c.offset || 0, time: null, freq: null, notes: [`cannot read it: ${e.message}`], linked: !!c.linked, linkZoom: !!c.linkZoom };
    }
    this.post({ type: 'compare', info });
  }
  /** One compared spectrum at a time, for the latest request: the webview asks for the next spectrum as soon as this
   *  recording's arrives, and the other's may take longer (a larger FFT), so requests made meanwhile are dropped but the last. */
  queueCompare(a, msg, plan) {
    this.comparePending = { a, msg, plan };
    if (this.compareRunning) return;
    this.compareRunning = true;
    (async () => {
      try {
        while (this.comparePending && this.compare) {
          const { a: d, msg: m, plan: p } = this.comparePending;
          this.comparePending = null;
          try { await this.compareSpectrum(d, m, p); } catch (e) { this.post({ type: 'compareSpectrum', reqId: m.reqId, plan: null, why: e.message }); }
        }
      } finally { this.compareRunning = false; this.comparePending = null; }
    })();
  }
  /** The compared recording's spectrum for spectrum request `msg` (this recording's plan `plan`): at the matching time, over the
   *  same absolute frequencies, at about the same bin width. Posts {type: 'compareSpectrum', reqId, plan, mean, centerFreq} or
   *  {..., plan: null, why} when it holds nothing there. */
  async compareSpectrum(a, msg, plan) {
    const c = this.compare;
    let b;
    try { b = c.desc(); } catch (e) { this.post({ type: 'compareSpectrum', reqId: msg.reqId, plan: null, why: e.message }); return; }
    const al = compare.align(a, b, { offset: c.offset, describe: describeFile });
    const tb = compare.toOther(al, b, msg.t);
    const req = compare.otherSpectrumRequest(a, b, msg, plan.binHz, this.options.maxFft());
    if (tb === null || !req) {
      this.post({ type: 'compareSpectrum', reqId: msg.reqId, plan: null, why: tb === null ? 'not recording at this time' : 'covers none of this view' });
      return;
    }
    const r = await this.pool.spectrum(formats.workerView(b), { ...msg, ...req, t: tb }, this.options.maxFft());
    if (this.compare !== c) return; // cleared or replaced meanwhile
    this.post({ type: 'compareSpectrum', reqId: msg.reqId, plan: r.plan, mean: r.mean, centerFreq: b.centerFreq || 0 });
  }

  /** Persistence over every FFT frame of msg's span (spectrogram.persistFrames), split across the pool and summed.
   *  -> 'persist' {reqId, plan, hist, levels, lo, hi, frames, sampled (the span had more frames than were counted)}. */
  async persist(msg) {
    const desc = this.getDesc();
    if (desc.missing.length) return;
    this.persistId = msg.reqId;
    const on = { channel: this.persistChannel, generation: this.pool.cancel(this.persistChannel) }; // stop the previous request
    const view = formats.workerView(desc), of = this.pool.size, req = { ...msg, maxFft: this.options.maxFft() };
    const parts = await Promise.all(Array.from({ length: of }, (_, part) => this.pool.analyse('persist', view, { ...req, part, of }, on)));
    if (this.persistId !== msg.reqId || parts.some((r) => !r)) return; // superseded while computing
    const hist = parts[0].hist;
    for (const r of parts.slice(1)) for (let k = 0; k < hist.length; k++) hist[k] += r.hist[k];
    const frames = parts.reduce((t, r) => t + r.frames, 0);
    const avail = Math.floor(((msg.t1 - msg.t0) * desc.sampleRate) / parts[0].plan.fftSize);
    this.post({ type: 'persist', reqId: msg.reqId, plan: parts[0].plan, hist, levels: msg.levels, lo: msg.lo, hi: msg.hi, frames, sampled: avail > frames });
  }

  /** The recording changed on disk (or its metadata did): the webview keeps its view, selection and marks, clamped to the new
   *  recording, and asks for everything again. Work for the old file is abandoned. */
  reload() {
    this.audioId = 0;
    // a scan in progress carries on (on a growing capture it would otherwise never finish): it covers the part it planned
    for (const ch of [this.channel, this.overviewChannel, this.persistChannel]) this.pool.cancel(ch);
    this.post({ type: 'reload', info: info(this.getDesc(), this.options.fileName) });
    if (this.compare) this.postCompare(); // the overlap may have changed
    this.postTruth();
  }

  /** The recording changed on disk but can no longer be read (deleted, half written, broken metadata). */
  reloadFailed(message) {
    this.post({ type: 'reloadError', message });
  }

  dispose() {
    this.disposed = true;
    this.audioId = 0;
    for (const ch of [this.channel, this.overviewChannel, this.scanChannel, this.persistChannel]) this.pool.releaseChannel(ch);
  }
}

function info(d, fileName) {
  return {
    fileName: (fileName || path.basename(d.dataPath)) + (d.member ? `:${d.member}` : ''), format: d.format, datatype: d.datatype ? d.datatype.code : null,
    sampleRate: d.sampleRate, centerFreq: d.centerFreq, sampleCount: d.sampleCount, datetime: d.datetime,
    duration: d.sampleRate ? d.sampleCount / d.sampleRate : 0, sources: d.sources, notes: d.notes, missing: d.missing,
    annotations: d.annotations, title: d.title || null,
  };
}

/** The help overlay's contents: [group, [[keys, what they do]]] (HTML). Kept next to the page so it stays in step with it. */
const SHORTCUTS = [
  ['Waterfall', [
    ['Wheel', 'zoom time around the cursor'], ['Ctrl/⌘ + wheel', 'zoom frequency'], ['Shift + wheel', 'pan frequency'],
    ['Right-, middle- or Alt-drag', 'pan'], ['Drag', 'select a time × frequency box'], ['Click', 'move the playhead'],
    ['Double-click', 'reset the view'], ['<kbd>+</kbd> / <kbd>-</kbd>', 'zoom time in / out'], ['<kbd>0</kbd>', 'whole recording'],
  ]],
  ['Playback', [
    ['<kbd>Space</kbd>', 'play / pause'], ['<kbd>Home</kbd> / <kbd>End</kbd>', 'to start / end'],
    ['<kbd>←</kbd> / <kbd>→</kbd>', 'step the playhead'], ['<kbd>F</kbd>', 'follow the playhead on / off'],
  ]],
  ['Selection', [
    ['<kbd>X</kbd>', 'extract the box to SigMF'], ['<kbd>A</kbd>', 'listen to the box (FM / AM / USB / LSB) / stop'], ['<kbd>E</kbd>', 'run an external tool on the box'], ['<kbd>C</kbd>', 'copy code that loads the box (the language chosen last)'], ['<kbd>T</kbd>', 'Time / IQ view of the box'], ['<kbd>L</kbd>', 'label the box\'s band'],
    ['<kbd>Esc</kbd>', 'clear the selection / close a panel'],
  ]],
  ['Time / IQ window', [
    ['Wheel on the middle plot', 'zoom its time axis'], ['Double-click', 'whole I/Q window'],
    ['Drag', 'measure N symbols (sets the symbol rate)'], ['Click', 'align the symbol grid'], ['Click the power plot', 'move the I/Q window there'],
  ]],
  ['Markers and spectrum', [
    ['Shift + click', 'add a marker (snaps to the peak)'], ['<kbd>M</kbd>', 'marker at the cursor'], ['<kbd>P</kbd>', 'marker on the strongest point'],
    ['<kbd>Delete</kbd>', 'remove the last marker'], ['<kbd>R</kbd>', 'freeze the trace as a reference'], ['<kbd>?</kbd>', 'this help'],
  ]],
];

/** The viewer page. `uri(file)` -> URL of a media/ file; `csp` the Content-Security-Policy; `nonce` for the scripts. */
function viewerHtml(uri, csp, nonce) {
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${uri('viewer.css')}" rel="stylesheet">
<title>IQ Viewer</title>
</head><body>
<div id="app">
  <header id="toolbar">
    <div id="info"></div>
    <div id="controls">
      <label>FFT <select id="fft"></select></label>
      <label>Window <select id="window"></select></label>
      <label title="Sparse: 32 adjacent frames per row (fast overview). Full: every sample. Auto: full when the view is small enough.">Detail
        <select id="detail"><option value="auto">auto</option><option value="sparse">sparse</option><option value="full">full</option></select></label>
      <label title="Each waterfall row: mean power of its frames, or their per-bin peak (shows short bursts)">Row
        <select id="rowmode"><option value="mean">mean</option><option value="peak">peak</option></select></label>
      <label>Colour <select id="colormap"><option>nightfire</option><option>turbo</option><option>viridis</option><option>inferno</option><option>gray</option></select></label>
      <label title="Colour range, dBFS">Range <input id="dbmin" type="number" step="1"> to <input id="dbmax" type="number" step="1"></label>
      <button id="autorange" title="Fit the colour range to the current view">Auto</button>
      <label title="Time axis: seconds from the start, or wall-clock UTC (needs the recording's start time)">Time
        <select id="timeaxis"><option value="rel">relative</option><option value="utc">UTC</option></select></label>
      <label title="Whole-recording overview map (drag the box to move around)"><input id="overviewToggle" type="checkbox" checked> Overview</label>
      <label><input id="annot" type="checkbox" checked> Annotations</label>
      <button id="candload" title="Show a candidates JSON file (boxes from a detector or any tool; see the README) over the waterfall">Candidates…</button>
      <button id="meta" title="Set sample rate / centre frequency / datatype">Metadata…</button>
      <button id="helpbtn" title="Keyboard and mouse shortcuts (?)" aria-label="Keyboard and mouse shortcuts">?</button>
    </div>
    <div id="spectools">
      <span class="grp">Traces</span>
      <label title="The spectrum line at the playhead"><input id="livetrace" type="checkbox" checked> Live</label>
      <label title="Exponential average of the live lines (video averaging), in linear power"><input id="avgtrace" type="checkbox" checked> Average</label>
      <select id="avgdepth" title="Averaging depth: each new line weighs 1/N"></select>
      <label title="Persistence: how often each level occurred at each frequency over the visible waterfall rows (hot = often), behind the traces. Shows weak bursts that an average hides and a max hold merges"><input id="persist" type="checkbox"> Persistence</label>
      <label><input id="peakhold" type="checkbox"> Max hold</label>
      <label><input id="minhold" type="checkbox"> Min hold</label>
      <span class="sep"></span>
      <span class="grp">Reference</span>
      <button id="reffreeze" title="Keep the current trace (average if shown) as the reference (R)">Freeze</button>
      <button id="refclear">Clear</button>
      <button id="compare" title="Compare with another recording: its spectrum as a second trace (pink), at the same time and absolute frequency; or open it beside with the playheads linked">Compare…</button>
      <label title="Plot live (or average) minus the reference, in dB"><input id="refdiff" type="checkbox" disabled> Live − ref</label>
      <span class="sep"></span>
      <span class="grp">Mask</span>
      <button id="masklearn" title="Per-frequency peak of the visible waterfall + margin: mark a quiet stretch as the baseline">Learn from view</button>
      <button id="maskflat" title="Flat at the trace's median level + margin (a scan raises it to where the noise peaks, so the margin is over those)">Flat</button>
      <label title="Margin above the baseline">+<input id="maskmargin" type="number" step="1" value="6"> dB</label>
      <label title="Drag points; click to add; right- or Alt-click to delete"><input id="maskedit" type="checkbox" disabled> Edit</label>
      <button id="maskclear" disabled>Clear</button>
      <label title="Occupancy: the share of the visible waterfall rows in which each frequency is above the mask (green, 0–100 % on the right)"><input id="occupancy" type="checkbox" disabled> Occupancy</label>
      <button id="maskscan" class="primary" disabled title="Scan the whole recording for energy above the mask">Find new energy</button>
      <span id="maskinfo"></span>
    </div>
  </header>
  <main id="plots">
    <canvas id="dbaxis" class="axis"></canvas>
    <div id="specwrap"><canvas id="spec"></canvas>
      <div id="markpanel" hidden>
        <div class="head"><span>Markers &amp; bands</span><button id="peakmarker" title="Marker on the strongest point in view (P)">Peak</button><button id="clearmarks" title="Remove all markers">Clear</button></div>
        <table id="marktable"></table>
      </div>
    </div><div></div>
    <div class="corner" id="fftinfo"></div><canvas id="faxis" class="axis"></canvas><div class="corner">dBFS</div>
    <canvas id="taxis" class="axis"></canvas>
    <div id="wfwrap"><canvas id="wf"></canvas><canvas id="overlay" tabindex="0"></canvas>
      <canvas id="minimap" title="Whole recording: drag the box, or click to centre the view there"></canvas>
      <div id="selpanel" hidden>
        <div id="seltext" class="grid"></div>
        <div id="selmeasure" class="grid"></div>
        <div class="row"><button id="selzoom">Zoom</button><button id="selplay">Play</button><button id="seltd" title="Power, I/Q and constellation of the box (T)">Time / IQ</button><button id="sellabel" title="Name this frequency span as a band label (L)">Label…</button></div>
        <div class="row"><select id="listenmode" title="Demodulation for Listen"><option value="fm">FM</option><option value="am">AM</option><option value="usb">USB</option><option value="lsb">LSB</option></select><button id="sellisten" title="Demodulate the box and play it, from the playhead if it is inside the box (A)">Listen</button><span id="listennote"></span></div>
        <div class="row" id="labelrow" hidden><input id="labeltext" type="text" placeholder="band name" maxlength="40"><button id="labelok">Add</button></div>
        <div class="row"><button id="selextract" class="primary" title="Extract the box to a narrowband SigMF file (X)">Extract…</button><button id="seltool" title="Run an external tool (rftoolbench.tools) on the box (E)">Run tool…</button><button id="selcopy" title="Copy the box as a candidates-file entry (JSON)">Copy candidate</button><button id="seltruth" title="Label the box as ground truth (for scoring a detector's candidates): a SigMF annotation, or the recording's truth file">Add to truth</button><select id="selcode" title="Copy code that loads exactly the box's samples, scaled as shown here, with the box centre mixed to 0 Hz (C)"><option value="">Copy as code…</option><option value="python">Python / NumPy</option><option value="c">C</option><option value="matlab">MATLAB / Octave</option></select><button id="selclear" title="Clear selection (Esc)">✕</button></div>
      </div>
      <div id="eventpanel" hidden>
        <div class="head"><span id="eventtitle">New energy</span><label><input id="eventshow" type="checkbox" checked> boxes</label><button id="eventclose" title="Hide the list (the boxes stay)">✕</button></div>
        <table id="eventtable"></table>
      </div>
      <div id="candpanel" hidden>
        <div class="head"><span id="candtitle">Candidates</span><select id="candfilter" title="Show only candidates with this label" hidden></select><label><input id="candshow" type="checkbox" checked> boxes</label><label title="Write each box's id on the waterfall"><input id="candids" type="checkbox" checked> ids</label><label title="How much a candidate and a truth box must overlap to match: intersection over union of the two time-frequency boxes">IoU ≥ <input id="candiou" type="number" min="0.01" max="1" step="0.05" value="0.5"></label><button id="candscore" title="Score these candidates against the recording's ground truth (its truth file, else its SigMF annotations): hits green, false alarms red, misses dashed orange">Score</button><button id="candsavescore" title="Save the score as JSON" disabled>Save score…</button><button id="candextract" title="Extract every listed candidate (the current filter) to SigMF files in one folder">Extract all…</button><button id="candreload" title="Load another file">Load…</button><button id="candclear" title="Remove the candidates from this recording">Clear</button><button id="candclose" title="Hide the list (the boxes stay)">✕</button></div>
        <div id="candscoreline" hidden></div>
        <div id="candnotes"></div>
        <table id="candtable"></table>
      </div>
      <div id="status"></div>
    </div>
    <canvas id="cbar" class="axis"></canvas>
  </main>
  <footer id="transport">
    <button id="play" title="Play / pause (Space)">▶</button>
    <button id="rewind" title="To start (Home)">⏮</button>
    <span id="clock">0.000 s</span>
    <input id="scrub" type="range" min="0" max="100000" value="0" aria-label="Playback position">
    <label>Speed <select id="speed"></select></label>
    <label title="Scroll the view to keep the playhead in sight (F)"><input id="follow" type="checkbox" checked> Follow</label>
    <span id="viewspan" title="Visible time span × frequency span"></span>
    <span id="readout"></span>
  </footer>
  <section id="tdpanel" hidden>
    <div class="head"><span id="tdtitle">Time domain</span><span id="tdnote"></span><button id="tdclose" title="Close (Esc)">✕</button></div>
    <div class="body">
      <div class="col"><div class="lbl">Band power (dBFS) over the box</div><canvas id="tdpower"></canvas>
        <div class="lbl tdtools">
          <select id="tdview" title="What the plot below shows against time">
            <option value="iq">I (blue) / Q (orange)</option><option value="amp">Amplitude</option>
            <option value="freq">Frequency</option><option value="phase">Phase (unwrapped)</option></select>
          <label title="Symbol rate: drives the timing grid and the eye diagram">Symbol rate <input id="tdbaud" type="number" min="0" step="any" placeholder="Bd"> Bd</label>
          <button id="tdestimate" title="Estimate the symbol rate from the spectral lines of the power envelope (PSK, QAM, ASK) and of the frequency transitions (FSK)">Estimate</button>
          <label title="Symbol timing grid over the plot below. Drag across N symbols on the plot to measure the rate (N set here); click to align the grid"><input id="tdgrid" type="checkbox"> Grid</label>
          <label title="How many symbols a drag on the plot spans">drag = <input id="tdsyms" type="number" min="1" step="1" value="1"> sym</label>
          <span id="tdbaudnote"></span>
          <span id="tdiqnote"></span>
        </div>
        <canvas id="tdiq" title="Wheel: zoom · double-click: whole window · drag: measure symbols · click: align the grid"></canvas></div>
      <div class="col const"><div class="lbl tdtools">
          <select id="tdright" title="The analysis on the right">
            <option value="const">Constellation (I/Q density, raw)</option><option value="eye">Eye diagram</option>
            <option value="lines">Line spectrum (symbol rate / modulation order)</option><option value="ccdf">Power CCDF</option><option value="fold">Folded (repeats at a period)</option><option value="cyclic">Cyclic spectrum (spectral coherence)</option></select>
          <span id="tdfoldtools" hidden><select id="tdfoldsrc" title="What is folded"><option value="power">box power (whole box)</option><option value="amp">amplitude (I/Q window)</option></select>
            <label title="The repetition period, in ms; empty: estimated from the autocorrelation">period <input id="tdperiod" type="number" min="0" step="any" placeholder="auto"> ms</label></span>
          <select id="tdlines" title="Transform whose spectrum is shown: lines reveal the symbol rate or, for xⁿ, a carrier at n × the offset" hidden>
            <option value="env">|x|² (PSK / QAM / ASK baud)</option><option value="fsk">|Δf| (FSK baud)</option>
            <option value="x2">x² (BPSK)</option><option value="x4">x⁴ (QPSK)</option><option value="x8">x⁸ (8PSK)</option></select>
        </div><canvas id="tdconst"></canvas><div class="lbl" id="tdrightnote"></div></div>
    </div>
  </section>
  <section id="helppanel" hidden role="dialog" aria-label="Keyboard and mouse shortcuts">
    <div class="head"><span>Keyboard and mouse shortcuts</span><button id="helpclose" title="Close (Esc or ?)">✕</button></div>
    <div class="body">
${SHORTCUTS.map(([group, rows]) => `      <table><caption>${group}</caption>${rows.map(([k, what]) => `<tr><th>${k}</th><td>${what}</td></tr>`).join('')}</table>`).join('\n')}
    </div>
  </section>
</div>
<script nonce="${nonce}" src="${uri('colormaps.js')}"></script>
<script nonce="${nonce}" src="${uri('signal.js')}"></script>
<script nonce="${nonce}" src="${uri('panels.js')}"></script>
<script nonce="${nonce}" src="${uri('viewer.js')}"></script>
</body></html>`;
}

const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Likely causes and fixes for an error from formats.describe, as short sentences. */
function errorHints(message, fileName) {
  const m = String(message), hints = [];
  if (/sigmf-meta/i.test(m) || /\.sigmf-(meta|data)$/i.test(fileName)) hints.push('A SigMF recording is a pair: <name>.sigmf-meta (JSON) next to <name>.sigmf-data. Check that both are present and the .sigmf-meta is valid.');
  if (/CRC/.test(m)) hints.push('This .sdriq header failed its checksum. It may come from another program; renaming it to .cs16 and setting the sample rate may still let you view it.');
  if (/WAV|RIFF/.test(m)) hints.push('Only 2-channel (I = left, Q = right) IQ WAV files can be shown.');
  if (/no complete|no samples/.test(m)) hints.push('The file is empty or shorter than one sample. If it is still being recorded, try again once it has data.');
  if (/not found/.test(m)) hints.push('The data file has moved or been deleted.');
  if (/datatype/.test(m)) hints.push('Supported datatypes are SigMF names such as cf32_le, ci16_le, ci8 and cu8.');
  hints.push('Try again after fixing the file, or reopen it with another editor.');
  return hints;
}

/** The page shown instead of the viewer when a recording cannot be opened: what went wrong, likely fixes, and buttons that post
 *  {type: 'retry' | 'reopenWith' | 'openMeta'} back to the host. */
function errorHtml(fileName, message, csp, nonce, { metaPath = null } = {}) {
  const hints = errorHints(message, fileName).map((h) => `<li>${escapeHtml(h)}</li>`).join('');
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<title>IQ Viewer</title>
<style nonce="${nonce}">
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 24px 32px; max-width: 760px; }
  h2 { font-weight: 600; margin: 0 0 8px; }
  .msg { padding: 8px 12px; border-left: 3px solid var(--vscode-inputValidation-errorBorder, #be1100); background: var(--vscode-inputValidation-errorBackground, rgba(190, 17, 0, 0.15)); font-family: var(--vscode-editor-font-family, monospace); white-space: pre-wrap; word-break: break-word; }
  li { margin: 4px 0; color: var(--vscode-descriptionForeground); }
  button { background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff); border: none; padding: 4px 12px; margin-right: 6px; cursor: pointer; font: inherit; }
  button.secondary { background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #fff); }
</style>
</head><body>
<h2>RF Toolbench cannot open ${escapeHtml(fileName)}</h2>
<div class="msg" id="message">${escapeHtml(message)}</div>
<ul id="hints">${hints}</ul>
<p><button id="retry">Try again</button>${metaPath ? '<button id="openMeta" class="secondary">Open the .sigmf-meta</button>' : ''}<button id="reopenWith" class="secondary">Reopen with…</button></p>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  for (const id of ['retry', 'openMeta', 'reopenWith']) {
    const b = document.getElementById(id);
    if (b) b.addEventListener('click', () => vscode.postMessage({ type: id }));
  }
</script>
</body></html>`;
}

module.exports = { ViewerSession, viewerHtml, errorHtml, errorHints, SHORTCUTS, viewState };
