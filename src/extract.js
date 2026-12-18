'use strict';
// Signal extraction, host side and independent of VS Code: cuts a time x frequency box out of a recording into a narrowband cf32
// SigMF pair with the pure-JS channelizer in dsp/channelize.js, run on worker threads (the extension host never blocks).
// src/editor.js adds the dialogs; test/extract.test.js runs it directly.
//
//  1. Decimate: the box's centre is mixed to 0 Hz and FIR-decimated by q = floor(fs / max(bandwidth x margin, output rate)),
//     split across worker threads, each writing its own stretch of the output file.
//  2. Resample (only when an exact output rate is asked for): a polyphase up / down resampler on one more worker, reading the
//     decimated stream back from a temporary file.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { parseDatatype } = require('./iq/datatypes');
const { decimationFactor, resampleRatio } = require('./dsp/channelize');

const WORKER = path.join(__dirname, 'dsp', 'extract_worker.js');
const CF32 = parseDatatype('cf32_le');
const MIN_OUTPUTS_PER_WORKER = 1 << 14;

/** A file name stem for an extraction: <recording stem>_<MHz>MHz_<bw>kHz_<t0>s. */
function defaultStem(desc, candidate) {
  const stem = path.basename(desc.dataPath).replace(/\.(sigmf-data|sigmf-meta|wav|sdriq|cu8|cs8|ci8|cs16|ci16|sc16|cf32|fc32|cfile|raw|iq|bin|dat|npy|npz)$/i, '')
    + (desc.member ? `_${desc.member.replace(/[^\w.-]/g, '_')}` : ''); // arrays of one .npz must not overwrite each other
  const mhz = (candidate.frequency_hz / 1e6).toFixed(4);
  const khz = +(candidate.bandwidth_hz / 1e3).toFixed(1);
  return `${stem}_${mhz}MHz_${khz}kHz_${candidate.start_time_s.toFixed(3)}s`;
}

/** ISO 8601 `datetime` plus `seconds`, or null when there is no (parsable) start time. Millisecond resolution. */
function offsetDatetime(datetime, seconds) {
  if (!datetime) return null;
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(datetime) ? datetime : datetime + 'Z');
  return Number.isFinite(ms) ? new Date(ms + seconds * 1000).toISOString() : null;
}

/** The extraction's plan: sample window, decimation, rates. Throws if the box holds no samples. */
function plan(desc, candidate, options) {
  const fs_ = desc.sampleRate;
  if (!(fs_ > 0)) throw new Error('the recording\'s sample rate is unknown: set it with Metadata… first');
  for (const k of ['frequency_hz', 'bandwidth_hz', 'start_time_s', 'end_time_s']) {
    if (!Number.isFinite(candidate[k])) throw new Error(`the selection's ${k} is not a number`);
  }
  if (!(candidate.bandwidth_hz > 0)) throw new Error('the selection has no bandwidth: drag a box that spans some frequency');
  const freqOffset = candidate.frequency_hz - (desc.centerFreq || 0);
  if (Math.abs(freqOffset) - candidate.bandwidth_hz / 2 >= fs_ / 2) {
    throw new Error('the selection lies outside the recording\'s band (check the centre frequency)');
  }
  if (options.output_rate !== null && options.output_rate !== undefined && !(options.output_rate > 0)) {
    throw new Error(`invalid output rate ${options.output_rate}`);
  }
  const guard = Math.max(0, options.guard_s || 0);
  const tStart = Math.max(0, candidate.start_time_s - guard);
  const start = Math.round(tStart * fs_);
  const end = Math.min(desc.sampleCount, Math.round((candidate.end_time_s + guard) * fs_));
  if (end <= start) throw new Error('the selection holds no samples');
  const count = end - start;
  // a margin under 1 would set the output rate below the bandwidth and alias the signal onto itself
  const margin = Math.max(1, options.bandwidth_margin || 2);
  const target = Math.max(candidate.bandwidth_hz * margin, options.output_rate || 0);
  const q = decimationFactor(fs_, target);
  const rate = fs_ / q;
  const nDec = Math.ceil(count / q);
  let resample = null;
  if (options.output_rate && Math.abs(options.output_rate - rate) > 1e-9 * rate) {
    const { up, down } = resampleRatio(rate, options.output_rate);
    resample = { up, down, nOut: Math.ceil((nDec * up) / down), rate: (rate * up) / down };
  }
  return { guard, tStart, start, count, q, rate, nDec, resample, outRate: resample ? resample.rate : rate, freqOffset };
}

/** Runs workers over `[0, total)` split into `parts` ranges. -> Promise; onDone(outputs finished so far). */
function runWorkers(jobFor, total, parts, onDone, signal) {
  const workers = [];
  const done = new Array(parts).fill(0);
  return new Promise((resolve, reject) => {
    let left = parts, settled = false;
    const onAbort = () => fail(new Error('cancelled'));
    const settle = () => { settled = true; if (signal) signal.removeEventListener('abort', onAbort); };
    const fail = (e) => { if (settled) return; settle(); for (const w of workers) w.terminate(); reject(e); };
    if (signal) {
      if (signal.aborted) { fail(new Error('cancelled')); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    for (let i = 0; i < parts; i++) {
      const from = Math.floor((total * i) / parts), to = Math.floor((total * (i + 1)) / parts);
      const w = new Worker(WORKER, { workerData: { ...jobFor(), from, to } });
      workers.push(w);
      w.on('message', (m) => {
        if (m.progress !== undefined) { done[i] = m.progress; onDone(done.reduce((a, b) => a + b, 0)); }
        if (m.error) fail(new Error(m.error));
        if (m.done && --left === 0 && !settled) { settle(); resolve(); }
      });
      w.on('error', fail);
      w.on('exit', (code) => { if (code !== 0) fail(new Error(`extraction worker exited with ${code}`)); });
    }
  });
}

/** Creates `file` sized for `samples` cf32 samples. */
function allocate(file, samples) {
  const fd = fs.openSync(file, 'w');
  try { fs.ftruncateSync(fd, samples * 8); } finally { fs.closeSync(fd); }
}

/** Runs one extraction. -> Promise of {meta_path, data_path, num_samples, sample_rate_hz, decimation, resampled ([up, down] | null)};
 *  onProgress(0..1); `signal` (AbortSignal) cancels it (rejects with 'cancelled' and removes the partial files).
 *  options: {bandwidth_margin (default 2), output_rate (null: the decimated rate), guard_s, threads (default CPUs - 1, at most 8)}. */
async function runExtraction({ desc, candidate, options = {}, outputBase, onProgress = () => {}, signal }) {
  const p = plan(desc, candidate, options);
  outputBase = path.resolve(outputBase);
  fs.mkdirSync(path.dirname(outputBase), { recursive: true });
  const dataPath = outputBase + '.sigmf-data', metaPath = outputBase + '.sigmf-meta';
  const isSource = (f) => [desc.dataPath, desc.metaPath].filter(Boolean).some((s) => path.resolve(s) === f);
  if (isSource(dataPath) || isSource(metaPath)) throw new Error('the output would overwrite the recording being read: choose another name');
  const tmpPath = p.resample ? `${outputBase}.decimated.tmp` : null;
  const threads = Math.max(1, Math.min(8, options.threads || (os.cpus().length || 2) - 1));
  const parts = Math.max(1, Math.min(threads, Math.floor(p.nDec / MIN_OUTPUTS_PER_WORKER)));
  const share = p.resample ? 0.9 : 1;
  const source = {
    dataPath: desc.dataPath, dataOffset: desc.dataOffset, sampleCount: desc.sampleCount, datatype: desc.datatype, sampleRate: desc.sampleRate,
  };
  const cleanup = () => { for (const f of [dataPath, metaPath, tmpPath]) if (f) fs.rmSync(f, { force: true }); };
  try {
    const decOut = tmpPath || dataPath;
    allocate(decOut, p.nDec);
    await runWorkers(() => ({
      stage: 'decimate', source, outPath: decOut, windowStart: p.start, count: p.count, q: p.q, freqOffset: p.freqOffset, sampleRate: desc.sampleRate,
    }), p.nDec, parts, (n) => onProgress((share * n) / p.nDec), signal);
    if (p.resample) {
      allocate(dataPath, p.resample.nOut);
      const tmpSource = { dataPath: tmpPath, dataOffset: 0, sampleCount: p.nDec, datatype: CF32, sampleRate: p.rate };
      await runWorkers(() => ({
        stage: 'resample', source: tmpSource, outPath: dataPath, nIn: p.nDec, up: p.resample.up, down: p.resample.down,
      }), p.resample.nOut, 1, (n) => onProgress(share + ((1 - share) * n) / p.resample.nOut), signal);
      fs.rmSync(tmpPath, { force: true });
    }
  } catch (e) {
    cleanup();
    throw e;
  }
  const numSamples = p.resample ? p.resample.nOut : p.nDec;
  const description = `RF Toolbench extraction of ${path.basename(desc.dataPath)}${desc.member ? ` (array ${desc.member})` : ''}: ${(candidate.frequency_hz / 1e6).toFixed(6)} MHz, `
    + `${(candidate.bandwidth_hz / 1e3).toFixed(3)} kHz wide, ${candidate.start_time_s.toFixed(6)}-${candidate.end_time_s.toFixed(6)} s `
    + `(guard ${p.guard} s); FIR decimation ${p.q}` + (p.resample ? `, resampled ${p.resample.up}/${p.resample.down} to ${p.outRate.toFixed(3)} sps` : '')
    // an output rate under the selection's bandwidth keeps only its middle: say so, or the description overstates the file
    + (p.outRate < candidate.bandwidth_hz ? `; only the middle ${(p.outRate / 1e3).toFixed(3)} kHz kept (the output rate is under the bandwidth)` : '');
  const capture = { 'core:sample_start': 0, 'core:frequency': candidate.frequency_hz };
  const datetime = offsetDatetime(desc.datetime, p.tStart);
  if (datetime) capture['core:datetime'] = datetime;
  const meta = {
    global: {
      'core:datatype': 'cf32_le', 'core:sample_rate': p.outRate, 'core:version': '1.0.0', 'core:num_channels': 1,
      'core:description': description, 'core:recorder': 'RF Toolbench',
      // where in its source this starts: Compare With lines the two up by it
      'rftoolbench:source': {
        file: path.basename(desc.dataPath), ...(desc.member ? { member: desc.member } : {}), offset_s: p.start / desc.sampleRate,
        sample_rate_hz: desc.sampleRate, sample_count: desc.sampleCount,
      },
    },
    captures: [capture],
    annotations: [],
  };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
  onProgress(1);
  return { meta_path: metaPath, data_path: dataPath, num_samples: numSamples, sample_rate_hz: p.outRate, decimation: p.q, resampled: p.resample ? [p.resample.up, p.resample.down] : null };
}

/** Candidate in the extraction's shape, from the viewer's candidate item {id, f0, f1, t0, t1}. */
function jobCandidate(item) {
  return { frequency_hz: (item.f0 + item.f1) / 2, bandwidth_hz: item.f1 - item.f0, start_time_s: item.t0, end_time_s: item.t1 };
}

/** Stem for one candidate of a batch: defaultStem plus the candidate id, so two boxes at the same place stay apart. */
function batchStem(desc, candidate, id) {
  const safe = String(id).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return safe ? `${defaultStem(desc, candidate)}_${safe}` : defaultStem(desc, candidate);
}

/** Extracts every candidate of `items` ({id, f0, f1, t0, t1}, as the viewer holds them) one after another into `outputDir`.
 *  A failing candidate is recorded and the batch goes on; cancelling (`signal`) stops it after killing the current one.
 *  onProgress(fraction of the whole batch, index, items.length). Names are made unique if two candidates share a stem.
 *  -> {done: [{id, meta_path, ...summary}], failed: [{id, error}], cancelled: bool}. */
async function runBatch({ desc, items, options, outputDir, onProgress = () => {}, signal, run = runExtraction }) {
  fs.mkdirSync(outputDir, { recursive: true });
  const done = [], failed = [], used = new Set();
  let cancelled = false;
  for (let i = 0; i < items.length; i++) {
    if (signal && signal.aborted) { cancelled = true; break; }
    const item = items[i], candidate = jobCandidate(item);
    let stem = batchStem(desc, candidate, item.id), n = 1;
    while (used.has(stem)) stem = `${batchStem(desc, candidate, item.id)}_${++n}`;
    used.add(stem);
    try {
      const r = await run({
        desc, candidate, options, outputBase: path.join(outputDir, stem), signal,
        onProgress: (p) => onProgress((i + p) / items.length, i, items.length),
      });
      done.push({ id: item.id, ...r });
    } catch (e) {
      if (e.message === 'cancelled') { cancelled = true; break; }
      failed.push({ id: item.id, error: e.message });
    }
    onProgress((i + 1) / items.length, i + 1, items.length);
  }
  return { done, failed, cancelled };
}

module.exports = { runExtraction, runBatch, jobCandidate, batchStem, defaultStem, offsetDatetime, plan };
