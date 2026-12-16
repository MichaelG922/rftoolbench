'use strict';
// worker_threads pool for spectrogram jobs. A view is split into small row chunks queued across all workers, so rows stream back
// to the webview as they finish; spectrum lines (playback) jump the queue. Each open viewer owns a "channel": bumping its
// generation abandons every queued and running chunk of its previous view. Rows are queued coarse to fine (rowPasses) and the
// workers take turns reading (one shared lock): on a spinning disk parallel seeks were ~3x slower than serial ones, while
// the FFTs still run in parallel.

const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');

const { rowPasses } = require('./spectrogram');

const MAX_CHANNELS = 256;
const ROWS_PER_CHUNK = 8;
const IO_LOCK_SLOT = MAX_CHANNELS; // generations[IO_LOCK_SLOT]: the workers' shared read lock (reader.js)
const WORKER = path.join(__dirname, 'worker.js');

class Pool {
  constructor(size) {
    this.size = size > 0 ? size : Math.max(1, Math.min(16, os.cpus().length - 1));
    this.generations = new Int32Array(new SharedArrayBuffer(4 * (MAX_CHANNELS + 1)));
    this.workers = [];
    this.idle = [];
    this.queue = [];
    this.pending = new Map();
    this.nextId = 1;
    this.nextChannel = 0;
    this.freeChannels = [];
    this.disposed = false;
  }

  start() {
    if (this.workers.length) return;
    for (let i = 0; i < this.size; i++) this.spawn();
  }

  /** One worker. If it dies (an uncaught error, out of memory), the job it held is rejected rather than left hanging, and a
   *  replacement takes its place. */
  spawn() {
    const w = new Worker(WORKER);
    w.postMessage({ type: 'init', generations: this.generations.buffer });
    w.on('message', (m) => this.onResult(w, m));
    w.on('error', (e) => this.onDeath(w, e));
    w.on('exit', (code) => { if (code !== 0 || this.workers.includes(w)) this.onDeath(w, new Error(`spectrogram worker exited with code ${code}`)); });
    this.workers.push(w);
    this.idle.push(w);
    return w;
  }

  onDeath(w, err) {
    if (!this.workers.includes(w)) return; // already handled (an 'error' is followed by an 'exit'), or disposed
    this.workers = this.workers.filter((x) => x !== w);
    this.idle = this.idle.filter((x) => x !== w);
    for (const [id, entry] of this.pending) {
      if (entry.worker !== w) continue;
      this.pending.delete(id);
      entry.job.reject(new Error(`worker failed: ${err && err.message ? err.message : err}`));
    }
    // it may have died holding the read lock: free it, or every other worker would wait on it for ever (at worst two reads
    // then overlap once, which only costs a seek)
    Atomics.store(this.generations, IO_LOCK_SLOT, 0);
    Atomics.notify(this.generations, IO_LOCK_SLOT);
    if (!this.disposed) { this.spawn(); this.dispatch(); }
  }

  allocChannel() {
    if (this.freeChannels.length) return this.freeChannels.pop();
    if (this.nextChannel >= MAX_CHANNELS) throw new Error('too many open viewers');
    return this.nextChannel++;
  }

  releaseChannel(ch) { this.bump(ch); this.freeChannels.push(ch); }

  bump(ch) { return Atomics.add(this.generations, ch, 1) + 1; }

  /** Abandons everything on channel `ch`: queued jobs resolve {cancelled: true} at once, running ones stop at their next check.
   *  -> the channel's new generation, for the jobs that replace them. */
  cancel(ch) {
    const generation = this.bump(ch);
    this.queue = this.queue.filter((job) => {
      if (job.task.channel === ch) { job.resolve({ cancelled: true }); return false; }
      return true;
    });
    return generation;
  }

  generation(ch) { return Atomics.load(this.generations, ch); }

  run(task, { urgent = false } = {}) {
    if (this.disposed) return Promise.resolve({ cancelled: true });
    this.start();
    return new Promise((resolve, reject) => {
      const job = { id: this.nextId++, task, resolve, reject };
      if (urgent) this.queue.unshift(job); else this.queue.push(job);
      this.dispatch();
    });
  }

  dispatch() {
    while (this.idle.length && this.queue.length) {
      const job = this.queue.shift();
      const t = job.task;
      if (t.channel !== undefined && this.generation(t.channel) !== t.generation) { job.resolve({ cancelled: true }); continue; }
      const w = this.idle.pop();
      this.pending.set(job.id, { job, worker: w });
      w.postMessage({ ...t, id: job.id });
    }
  }

  onResult(w, m) {
    const entry = this.pending.get(m.id);
    this.pending.delete(m.id);
    this.idle.push(w);
    if (entry) {
      if (m.error) entry.job.reject(new Error(m.error)); else entry.job.resolve(m);
    }
    this.dispatch();
  }

  /** Computes view `plan` of recording `desc` on `channel`, calling onRows(rows, mean, peak) as chunks finish (rows: the row
   *  indices, coarse passes first). Resolves true when complete, false if a newer view on the channel superseded it. */
  async runView(desc, plan, channel, onRows) {
    const generation = this.cancel(channel);
    const chunks = [];
    for (const pass of rowPasses(plan.rows)) {
      // small chunks in the coarse passes, so they spread over every worker
      const size = Math.max(1, Math.min(ROWS_PER_CHUNK, Math.ceil(pass.length / this.size)));
      for (let i = 0; i < pass.length; i += size) {
        const rows = pass.slice(i, i + size);
        chunks.push(this.run({ type: 'rows', channel, generation, desc, plan, rows }).then((m) => {
          if (m.cancelled || this.generation(channel) !== generation) return false;
          onRows(rows, m.mean, m.peak);
          return true;
        }));
      }
    }
    const done = await Promise.all(chunks);
    return done.every(Boolean);
  }

  spectrum(desc, req, maxFft) {
    return this.run({ type: 'spectrum', desc, req, maxFft }, { urgent: true });
  }

  /** A box analysis (dsp/analysis.js): type 'measure' or 'timedomain'; 'audio', 'persist'. -> its result, or undefined if
   *  `on` {channel, generation} is given and the channel has moved on (pool.cancel) before or while it ran. */
  async analyse(type, desc, req, on) {
    const m = await this.run(on ? { type, desc, req, channel: on.channel, generation: on.generation } : { type, desc, req }, { urgent: true });
    return m.result;
  }

  /** Closes the workers' open handles on `dataPath` (all files when omitted): after the file was rewritten or replaced, the next
   *  job reads the new one. Messages to a worker are handled in order, so a job queued after this sees the new file. */
  closeFiles(dataPath) {
    for (const w of this.workers) w.postMessage({ type: 'close', dataPath });
  }

  dispose() {
    this.disposed = true;
    const workers = this.workers;
    this.workers = []; this.idle = [];
    for (const w of workers) w.terminate();
    for (const job of this.queue) job.resolve({ cancelled: true });
    for (const { job } of this.pending.values()) job.resolve({ cancelled: true });
    this.queue = [];
    this.pending.clear();
  }
}

module.exports = { Pool };
