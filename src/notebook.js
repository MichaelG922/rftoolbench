'use strict';
// Jupyter notebooks in VS Code: python/rftoolbench_show.py's show(x, fs, fc) writes the array as a cf32 SigMF recording and
// outputs only a reference to it (MIME type below). The renderer (media/notebook-renderer.js) draws a waterfall and spectrum
// in the cell output, asking this bridge (renderer messaging) for spectrogram rows, computed by the viewer's worker pool.
// Only recordings the helper wrote are read: a notebook is a document from anyone, and its outputs name files.

const fs = require('fs');
const path = require('path');
const os = require('os');
const formats = require('./iq/formats');
const { planView } = require('./dsp/spectrogram');

const RENDERER_ID = 'rftoolbench.iq-renderer';
const MIME = 'application/vnd.rftoolbench.iq+json';
const RECORDER = 'RF Toolbench: show (notebook)';
const HELPER_FILE = path.join(__dirname, '..', 'python', 'rftoolbench_show.py');

const MAX_META = 1 << 20; // show() writes a few hundred bytes

const notOurs = (file) => new Error(`${path.basename(file)} was not written by rftoolbench show()`);

/** Why the file an output names is not here: written by a kernel on another machine (host: the hostname show() recorded,
 *  absent in outputs from older helpers), or gone (temporary files do not outlive a restart). */
function missing(file, host) {
  const here = os.hostname();
  // (a hostname only: the output is from a notebook, anyone's document)
  const known = typeof host === 'string' && /^[A-Za-z0-9._-]{1,253}$/.test(host) ? host : null;
  if (known && known.toLowerCase() !== here.toLowerCase()) {
    return new Error(`${path.basename(file)} was written on ${known}, not this machine (${here}): run the cell again with a kernel on this machine. The waterfall is computed where VS Code's extensions run (with VS Code Remote, the remote machine)`);
  }
  // the same name can still be another filesystem (a container or WSL kernel)
  return new Error(`${path.basename(file)} is gone: run the cell again (temporary files do not outlive a restart${known ? '; or the kernel runs in a container or WSL, which this machine cannot read' : '; a kernel on another machine writes where VS Code cannot read'})`);
}

/** The output's file and its data file are plain files (not links, pipes or devices), the metadata small. Throws otherwise.
 *  Errors never echo file contents. Run on every request: the files may be swapped after a view was drawn. */
function checkFiles(file, host) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.sigmf-meta$/i.test(file)) throw new Error('not a recording from rftoolbench show()');
  const plain = (f) => {
    let st;
    try { st = fs.lstatSync(f); } catch (e) {
      if (e.code === 'ENOENT') throw missing(file, host);
      throw notOurs(file);
    }
    if (!st.isFile()) throw notOurs(file);
    return st;
  };
  if (plain(file).size > MAX_META) throw notOurs(file);
  plain(file.replace(/\.sigmf-meta$/i, '.sigmf-data'));
}

/** The recording an output names, if it looks like one the helper wrote: -> desc. Throws a message for the renderer otherwise.
 *  The recorder tag is a sanity check, not a proof: anyone can write it (see the README). */
function openShown(file, host) {
  checkFiles(file, host);
  let meta;
  try { meta = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw notOurs(file); }
  if (!meta || !meta.global || meta.global['core:recorder'] !== RECORDER) throw notOurs(file);
  const desc = formats.describe(file);
  if (desc.missing.length) throw new Error(`${path.basename(file)}: unknown ${desc.missing.join(', ')}`);
  return desc;
}


class NotebookBridge {
  /** pool: dsp/pool; options: {maxFft()}; open(file): opens a recording in the full viewer. */
  constructor(pool, { maxFft = () => 65536, open = async () => {} } = {}) {
    this.pool = pool;
    this.options = { maxFft, open };
    this.descs = new Map(); // file -> {desc, mtime}
    // output id -> pool channel (a newer request from the same output cancels the older). At most MAX_CHANNELS, least recently
    // used given back first: the pool's channels are shared with the viewers, and outputs come and go with every rerun.
    this.channels = new Map();
  }

  /** The output's channel, marked busy until done(key). Only idle channels are given back to stay within MAX_CHANNELS: a busy
   *  one's request would be cancelled with no reply (several outputs load at once when a notebook opens). */
  channel(key) {
    let c = this.channels.get(key);
    if (c) this.channels.delete(key);
    else c = { ch: this.pool.allocChannel(), busy: 0 };
    c.busy++;
    this.channels.set(key, c);
    this.trim();
    return c.ch;
  }

  done(key) {
    const c = this.channels.get(key);
    if (c) c.busy--;
    this.trim();
  }

  trim() {
    for (const [k, c] of [...this.channels]) {
      if (this.channels.size <= NotebookBridge.MAX_CHANNELS) return;
      if (!c.busy) this.release(k);
    }
  }

  release(key) {
    const c = this.channels.get(key);
    if (!c) return;
    this.channels.delete(key);
    this.pool.cancel(c.ch);
    this.pool.releaseChannel(c.ch);
  }

  desc(file, host) {
    checkFiles(file, host);
    const st = (() => { try { return fs.statSync(file).mtimeMs; } catch { return null; } })();
    const hit = this.descs.get(file);
    if (hit && hit.mtime === st) return hit.desc;
    const desc = openShown(file, host);
    if (hit) this.pool.closeFiles(desc.dataPath); // rewritten by a rerun of the cell
    this.descs.set(file, { desc, mtime: st });
    return desc;
  }

  /** A message from a renderer -> the reply to post (null for none). */
  async handle(m) {
    if (!m || typeof m !== 'object') return null;
    if (m.type === 'open') {
      try { this.desc(m.file, m.host); await this.options.open(m.file); return null; } catch (e) { return { type: 'error', reqId: m.reqId, output: m.output, error: e.message }; }
    }
    if (m.type === 'dispose') { this.release(String(m.output || '')); return null; }
    if (m.type !== 'view') return null;
    try {
      const desc = this.desc(m.file, m.host), fsr = desc.sampleRate, dur = desc.sampleCount / fsr;
      const num = (v, d) => (Number.isFinite(v) ? v : d);
      const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
      const t0 = clamp(num(m.t0, 0), 0, dur), t1 = clamp(num(m.t1, dur), 0, dur), f0 = clamp(num(m.f0, -fsr / 2), -fsr / 2, fsr / 2), f1 = clamp(num(m.f1, fsr / 2), -fsr / 2, fsr / 2);
      if (!(t1 > t0 && f1 > f0)) throw new Error('that view is empty (outside the recording, or its edges the wrong way round)');
      const req = {
        t0, t1, f0, f1,
        rows: Math.max(1, Math.min(512, Math.round(num(m.rows, 256)))), cols: Math.max(16, Math.min(2048, Math.round(num(m.cols, 512)))),
        // as the viewer: every sample in view when that is affordable, a sample of frames per row when not
        fftSize: 'auto', window: 'hann', detail: 'auto',
      };
      const plan = planView(desc, req, this.options.maxFft());
      const key = String(m.output || '');
      const mean = new Float32Array(plan.rows * plan.outCols).fill(NaN);
      let done;
      try {
        done = await this.pool.runView(formats.workerView(desc), plan, this.channel(key), (rows, part) => {
          rows.forEach((r, k) => mean.set(part.subarray(k * plan.outCols, (k + 1) * plan.outCols), r * plan.outCols));
        });
      } finally { this.done(key); }
      if (!done) return null; // replaced by a newer request
      return {
        type: 'view', reqId: m.reqId, output: m.output,
        info: { sampleRate: fsr, centerFreq: desc.centerFreq || 0, duration: dur, samples: desc.sampleCount },
        plan: { t0: plan.t0, t1: plan.t1, rows: plan.rows, outCols: plan.outCols, freqLo: plan.freqLo, colHz: plan.colHz, fftSize: plan.fftSize, f0: req.f0, f1: req.f1, detail: plan.detail },
        mean: encodeDb(mean),
      };
    } catch (e) {
      return { type: 'error', reqId: m.reqId, output: m.output, error: e.message };
    }
  }

  /** Wires to vscode.notebooks.createRendererMessaging(RENDERER_ID). -> disposable. */
  attach(messaging) {
    return messaging.onDidReceiveMessage(async ({ editor, message }) => {
      const reply = await this.handle(message);
      if (reply) messaging.postMessage(reply, editor);
    });
  }
}

NotebookBridge.MAX_CHANNELS = 8;

/** dB values as base64 little-endian int16 in hundredths of a dB (-32768: none), a fifth of the size of a JSON array. */
function encodeDb(values) {
  const b = Buffer.alloc(2 * values.length);
  for (let k = 0; k < values.length; k++) {
    const v = values[k];
    b.writeInt16LE(Number.isFinite(v) ? Math.max(-32767, Math.min(32767, Math.round(v * 100))) : -32768, 2 * k);
  }
  return b.toString('base64');
}

/** The helper's source as a notebook cell: the whole of it, so it works with any kernel (a remote one cannot import a file
 *  from this machine). */
function helperCell() {
  const src = fs.readFileSync(HELPER_FILE, 'utf8');
  return `# RF Toolbench: show(x, fs, fc) draws a complex array as a waterfall below the cell (inserted by RF Toolbench)\n${src}`;
}

/** The command: the helper as a new code cell at the top of the active notebook; on the clipboard when there is none. */
async function insertHelper(vscode) {
  const nb = vscode.window.activeNotebookEditor;
  if (!nb) {
    await vscode.env.clipboard.writeText(helperCell());
    vscode.window.showInformationMessage('RF Toolbench: no notebook open: the helper (show(x, fs, fc)) is on the clipboard to paste into a cell.');
    return;
  }
  const language = (nb.notebook.getCells().find((c) => c.kind === vscode.NotebookCellKind.Code) || {}).document?.languageId || 'python';
  const edit = new vscode.WorkspaceEdit();
  edit.set(nb.notebook.uri, [vscode.NotebookEdit.insertCells(0, [new vscode.NotebookCellData(vscode.NotebookCellKind.Code, helperCell(), language)])]);
  await vscode.workspace.applyEdit(edit);
  vscode.window.showInformationMessage('RF Toolbench: run the new first cell, then show(iq, fs=..., fc=...) in any cell.');
}

module.exports = { NotebookBridge, openShown, encodeDb, helperCell, insertHelper, RENDERER_ID, MIME, RECORDER, HELPER_FILE };
