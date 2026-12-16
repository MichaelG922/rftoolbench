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

/** Before each run: ${output} gets a sidecar (<output>.meta.json) with the extraction's rate and the box centre, so it opens
 *  ready to view: raw files and .npy / .npz take both; a WAV keeps the rate in its header and takes the centre. A SigMF output
 *  carries its own. A sidecar the tool wrote itself (one we did not write, or changed since) is kept. -> the sidecar or null. */
function prepareOutput(out, done, candidate) {
  const ext = path.extname(out).toLowerCase();
  if (ext === '.sigmf-meta') return null;
  const meta = ext === '.wav' ? { center_frequency_hz: candidate.frequency_hz }
    : { sample_rate_hz: done.sample_rate_hz, center_frequency_hz: candidate.frequency_hz };
  if (!RAW_EXTENSIONS[ext] && ext !== '.npy' && ext !== '.npz' && ext !== '.wav') return null;
  const sidecar = `${out}.meta.json`, mark = `${out}.rftoolbench`; // mark: what we last wrote, to tell it from the tool's own
  let ours = true;
  if (fs.existsSync(sidecar)) {
    try { ours = fs.readFileSync(sidecar, 'utf8') === fs.readFileSync(mark, 'utf8'); } catch { ours = false; }
  }
  if (ours) {
    writeSidecar(sidecar, meta);
    fs.writeFileSync(mark, fs.readFileSync(sidecar, 'utf8'));
  }
  return sidecar;
}

/** The files that make up an output: a SigMF pair, or the file. */
function outputFiles(out) {
  return /\.sigmf-meta$/i.test(out) ? [out, out.replace(/\.sigmf-meta$/i, '.sigmf-data')] : [out];
}

/** A path for comparing: resolved, and case-folded on Windows (VS Code gives c:\ where os.tmpdir() gives C:\). */
const norm = (p, win = process.platform === 'win32') => (win ? path.resolve(p).toLowerCase() : path.resolve(p));
const samePath = (a, b) => norm(a) === norm(b);
const inside = (p, dir) => norm(p).startsWith(norm(dir) + path.sep);

/** A "rerun on save" binding: saves of `file` (or of any file, when null), apart from those under `ignoreDir` (the tool's own
 *  folder), call `rerun` once they stop for `debounceMs`. A rerun that is still running delays the next until it ends. */
class SaveBinding {
  constructor({ file = null, ignoreDir = null, rerun, debounceMs = 300 }) {
    this.file = file ? norm(file) : null;
    this.ignoreDir = ignoreDir;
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
    if (this.ignoreDir && inside(saved, this.ignoreDir)) return false;
    return this.file ? norm(saved) === this.file : true;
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

module.exports = { outputPath, prepareOutput, outputFiles, SaveBinding, samePath, inside, norm };
