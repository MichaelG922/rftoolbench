'use strict';
// Run tool, the parts that do not need VS Code: where a tool's ${output} goes (with a sidecar so a raw result opens with the
// box's rate and centre), and "rerun on save" bindings (which saves rerun the tool, debounced).

const fs = require('fs');
const path = require('path');
const { RAW_EXTENSIONS, writeSidecar } = require('./iq/formats');

/** The ${output} path of a run in `dir` for `tool` ({output: extension, default cf32}). */
function outputPath(dir, tool) {
  return path.join(dir, `output.${tool.output || 'cf32'}`);
}

/** Before the tool runs: a raw ${output} gets a sidecar with the extraction's rate and the box centre (a tool that keeps the rate
 *  and frequency needs nothing more; one that changes them can write its own <output>.meta.json). Keeps an existing sidecar. */
function prepareOutput(out, done, candidate) {
  if (!RAW_EXTENSIONS[path.extname(out).toLowerCase()]) return null;
  const sidecar = `${out}.meta.json`;
  if (!fs.existsSync(sidecar)) writeSidecar(sidecar, { sample_rate_hz: done.sample_rate_hz, center_frequency_hz: candidate.frequency_hz });
  return sidecar;
}

const norm = (p) => path.resolve(p);

/** A "rerun on save" binding: saves of `file` (or of any file, when null), apart from those under `ignoreDir` (the tool's own
 *  folder), call `rerun` once they stop for `debounceMs`. A rerun that is still running delays the next until it ends. */
class SaveBinding {
  constructor({ file = null, ignoreDir = null, rerun, debounceMs = 300 }) {
    this.file = file ? norm(file) : null;
    this.ignoreDir = ignoreDir ? norm(ignoreDir) + path.sep : null;
    this.rerun = rerun;
    this.debounceMs = debounceMs;
    this.timer = null;
    this.running = null; // the rerun in progress (a promise)
    this.pending = false;
    this.disposed = false;
  }

  /** Whether a save of `saved` reruns the tool. */
  matches(saved) {
    if (!saved) return false;
    const p = norm(saved);
    if (this.ignoreDir && p.startsWith(this.ignoreDir)) return false;
    return this.file ? p === this.file : true;
  }

  /** Call on every save; returns whether it counted. */
  saved(file) {
    if (this.disposed || !this.matches(file)) return false;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fire(), this.debounceMs);
    return true;
  }

  async fire() {
    this.timer = null;
    if (this.disposed) return;
    if (this.running) { this.pending = true; return; }
    this.running = Promise.resolve().then(() => this.rerun());
    try { await this.running; } catch { /* the rerun reports its own errors */ } finally { this.running = null; }
    if (this.pending && !this.disposed) { this.pending = false; this.fire(); }
  }

  dispose() { this.disposed = true; clearTimeout(this.timer); }
}

module.exports = { outputPath, prepareOutput, SaveBinding };
