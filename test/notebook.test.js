'use strict';
// Notebook outputs: python/rftoolbench_show.py (run for real with NumPy), the extension's bridge (src/notebook.js) on a real worker
// pool, and the renderer (media/notebook-renderer.js) against a minimal stand-in DOM.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');
const { spawnSync } = require('child_process');
const nb = require('../src/notebook');
const { Pool } = require('../src/dsp/pool');
const { tmpdir } = require('./fixtures');

const PY = process.env.RFTB_PYTHON || 'python3';
const HAVE = spawnSync(PY, ['-c', 'import numpy'], { encoding: 'utf8' }).status === 0;
const skip = !HAVE && 'no python3 with numpy (set RFTB_PYTHON)';
const PYDIR = path.join(__dirname, '..', 'python');

/** Runs Python `code` with the helper importable and TMPDIR = `tmp`; -> stdout. */
function py(code, tmp) {
  const r = spawnSync(PY, ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(PYDIR)})\n${code}`], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp } });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
}

/** A tone at `f` Hz (2.4 Msps, 100k samples) shown through the helper -> the output's reference. */
function shownTone(tmp, f = 300e3, extra = '') {
  return JSON.parse(py(`
import json, numpy as np
from rftoolbench_show import show, MIME
n = np.arange(100000)
x = (np.exp(2j * np.pi * ${f} / 2.4e6 * n) + 0.01 * (np.random.default_rng(1).standard_normal(n.size) + 1j * np.random.default_rng(2).standard_normal(n.size))).astype(np.complex64)
s = show(x, fs=2.4e6, fc=433.92e6${extra})
b = s._repr_mimebundle_()
print(json.dumps({'ref': b[MIME], 'text': b['text/plain'], 'size': len(json.dumps(b))}))
`, tmp));
}

test('the helper: writes the recording, outputs only a small reference; pairs and real arrays; bad input refused', { skip }, () => {
  const tmp = tmpdir();
  const out = shownTone(tmp);
  assert.ok(out.size < 1000, `the output is ${out.size} bytes`);
  assert.ok(out.ref.file.startsWith(tmp) && out.ref.file.endsWith('.sigmf-meta'));
  assert.deepStrictEqual([out.ref.samples, out.ref.sample_rate, out.ref.center_frequency], [100000, 2.4e6, 433.92e6]);
  assert.strictEqual(out.ref.host, os.hostname(), 'the kernel\'s machine, for the not-found message');
  assert.match(out.text, /100000 samples at 2\.4e\+06 sps, centre 4\.3392e\+08 Hz/);
  const meta = JSON.parse(fs.readFileSync(out.ref.file, 'utf8'));
  assert.strictEqual(meta.global['core:recorder'], nb.RECORDER);
  assert.strictEqual(fs.statSync(out.ref.file.replace('-meta', '-data')).size, 800000);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.dirname(out.ref.file)).mode & 0o777, 0o700);
  // the same data again: the same file, rewritten
  assert.strictEqual(shownTone(tmp).ref.file, out.ref.file);
  // a path given
  const keep = path.join(tmp, 'kept', 'burst');
  assert.strictEqual(shownTone(tmp, 300e3, `, path=${JSON.stringify(keep)}, name='burst'`).ref.file, `${keep}.sigmf-meta`);
  // (N, 2) pairs and a real array
  const kinds = JSON.parse(py(`
import json, numpy as np
from rftoolbench_show import show
p = show(np.ones((64, 2), np.int16), 1e3).ref
r = show(np.ones(64), 1e3).ref
print(json.dumps([p['samples'], r['samples']]))
`, tmp));
  assert.deepStrictEqual(kinds, [64, 64]);
  for (const [expr, re] of [['np.ones((3, 4, 5))', /1-D complex array/], ['np.ones(4, complex)', /at least 16 samples/], ['np.ones(64, complex), 0', /finite number above 0/]]) {
    assert.throws(() => py(`import numpy as np\nfrom rftoolbench_show import show\nshow(${expr.includes(', 0') ? expr : `${expr}, 1e3`})`, tmp), re);
  }
});

test('the bridge: rows for a view through the worker pool; zoom; only the helper\'s recordings; open; newer requests win', { skip }, async (t) => {
  const tmp = tmpdir(), ref = shownTone(tmp).ref;
  const pool = new Pool(2), opened = [];
  t.after(() => pool.dispose());
  const bridge = new nb.NotebookBridge(pool, { maxFft: () => 65536, open: async (f) => { opened.push(f); } });
  let r = await bridge.handle({ type: 'view', file: ref.file, output: 'o1', reqId: 1, rows: 64, cols: 512 });
  assert.strictEqual(r.type, 'view', r.error);
  r.mean = decode(r.mean);
  assert.deepStrictEqual([r.reqId, r.output, r.plan.rows, r.mean.length], [1, 'o1', 64, 64 * r.plan.outCols]);
  assert.deepStrictEqual([r.info.sampleRate, r.info.centerFreq, r.info.samples], [2.4e6, 433.92e6, 100000]);
  // the tone's column is the strongest
  const colOf = (f) => Math.floor((f - r.plan.freqLo) / r.plan.colHz);
  const row = r.mean.slice(0, r.plan.outCols), top = row.indexOf(Math.max(...row));
  assert.ok(Math.abs(top - colOf(300e3)) <= 1, `strongest column ${top}, tone at ${colOf(300e3)}`);
  // the largest view the bridge allows is a few MB, not tens
  const big = await bridge.handle({ type: 'view', file: ref.file, output: 'o1', reqId: 'big', rows: 1e6, cols: 1e6 });
  assert.ok(big.plan.rows <= 512 && JSON.stringify(big).length < 3e6, `${big.plan.rows} rows, ${JSON.stringify(big).length} bytes`);
  // a zoomed view: the plan follows
  r = await bridge.handle({ type: 'view', file: ref.file, output: 'o1', reqId: 2, rows: 32, cols: 256, t0: 0.01, t1: 0.02, f0: 250e3, f1: 350e3 });
  assert.ok(r.plan.t0 === 0.01 && r.plan.t1 === 0.02 && r.plan.f0 === 250e3 && r.plan.f1 === 350e3, JSON.stringify(r.plan));
  // refused: not the helper's, relative, not a meta file, gone
  const other = path.join(tmp, 'other.sigmf-meta');
  fs.writeFileSync(other, JSON.stringify({ global: { 'core:datatype': 'cf32_le', 'core:sample_rate': 1e3 }, captures: [{ 'core:sample_start': 0 }] }));
  fs.writeFileSync(other.replace('-meta', '-data'), Buffer.alloc(800));
  // a forged tag with its data a link to another file; metadata that is a link to a secret (its contents never echoed); a pipe
  const forged = path.join(tmp, 'forged.sigmf-meta'), secret = path.join(tmp, 'secret.txt');
  fs.writeFileSync(secret, 'API_KEY=hunter2');
  fs.writeFileSync(forged, JSON.stringify({ global: { 'core:datatype': 'cf32_le', 'core:sample_rate': 1e3, 'core:recorder': nb.RECORDER }, captures: [{ 'core:sample_start': 0 }] }));
  fs.symlinkSync(secret, forged.replace('-meta', '-data'));
  const linked = path.join(tmp, 'linked.sigmf-meta');
  fs.symlinkSync(secret, linked);
  fs.writeFileSync(linked.replace('-meta', '-data'), Buffer.alloc(800));
  const pipe = path.join(tmp, 'pipe.sigmf-meta');
  const fifo = spawnSync('mkfifo', [pipe]).status === 0;
  for (const [file, re] of [[other, /not written by rftoolbench show/], ['rel.sigmf-meta', /not a recording from rftoolbench show/], ['/etc/passwd', /not a recording from/], [path.join(tmp, 'gone.sigmf-meta'), /is gone: run the cell again .*another machine/],
    [forged, /forged\.sigmf-meta was not written by/], [linked, /^linked\.sigmf-meta was not written by rftoolbench show\(\)$/], ...(fifo ? [[pipe, /not written by/]] : [])]) {
    r = await bridge.handle({ type: 'view', file, output: 'o2', reqId: 9 });
    assert.strictEqual(r.type, 'error');
    assert.match(r.error, re, file);
    assert.strictEqual(r.output, 'o2');
    assert.ok(!r.error.includes('hunter2') && !r.error.includes('API_KEY'), r.error);
  }
  // a missing file: written by a kernel elsewhere (the host the output recorded), or gone from here (a rerun will help)
  const gone = path.join(tmp, 'gone.sigmf-meta');
  for (const [host, re, not] of [
    ['kernel-box.example.com', /^gone\.sigmf-meta was written on kernel-box\.example\.com, not this machine \(.+\): run the cell again with a kernel on this machine/, /is gone/],
    [os.hostname().toUpperCase(), /^gone\.sigmf-meta is gone: run the cell again \(temporary files do not outlive a restart; or the kernel runs in a container or WSL/, /was written on/],
    // not a hostname (empty, not a string, too long, control characters, an emoji): as if none were given
    ...['', 42, 'h'.repeat(254), 'box\nInstall this', 'box\u202e', `${'x'.repeat(63)}\u{1F600}`].map((h) => [h, /is gone: run the cell again .*another machine writes/, /was written on|Install|\u202e|\ud83d/]),
  ]) {
    for (const type of ['view', 'open']) {
      r = await bridge.handle({ type, file: gone, output: 'o3', reqId: 10, host });
      assert.strictEqual(r.type, 'error');
      assert.match(r.error, re, `${type} ${host}`);
      assert.doesNotMatch(r.error, not, `${type} ${host}`);
    }
  }
  // views outside the recording or inside out: refused; partly outside: clamped, and the reply says what it shows
  for (const v of [{ f0: 5e6, f1: 6e6 }, { f0: 1e5, f1: -1e5 }, { t0: 0.03, t1: 0.01 }, { t0: 5, t1: 6 }]) {
    r = await bridge.handle({ type: 'view', file: ref.file, output: 'o2', reqId: 10, ...v });
    assert.match(r.error, /that view is empty/, JSON.stringify(v));
  }
  r = await bridge.handle({ type: 'view', file: ref.file, output: 'o2', reqId: 11, f0: -9e9, f1: 9e9, t0: -1, t1: 99, rows: NaN, cols: 'x' });
  assert.deepStrictEqual([r.plan.f0, r.plan.f1, r.plan.t0, r.plan.t1, r.plan.rows], [-1.2e6, 1.2e6, 0, 100000 / 2.4e6, 256]);
  // open in the viewer: only the helper's files
  assert.strictEqual(await bridge.handle({ type: 'open', file: ref.file }), null);
  assert.deepStrictEqual(opened, [ref.file]);
  assert.match((await bridge.handle({ type: 'open', file: other })).error, /not written by/);
  // two requests from one output at once: the older is dropped
  const [a, b] = await Promise.all([
    bridge.handle({ type: 'view', file: ref.file, output: 'o3', reqId: 'a', rows: 256, cols: 1024 }),
    bridge.handle({ type: 'view', file: ref.file, output: 'o3', reqId: 'b', rows: 16, cols: 64 }),
  ]);
  assert.strictEqual(a, null);
  assert.strictEqual(b.reqId, 'b');
  assert.strictEqual(await bridge.handle({ type: 'nonsense' }), null);
  // more outputs than kept channels loading at once: every one is answered
  const many = await Promise.all(Array.from({ length: 20 }, (_, i) => bridge.handle({ type: 'view', file: ref.file, output: `open${i}`, reqId: i, rows: 64, cols: 256 })));
  assert.deepStrictEqual(many.map((x) => x && x.type), Array(20).fill('view'));
  assert.ok(bridge.channels.size <= nb.NotebookBridge.MAX_CHANNELS, `${bridge.channels.size} kept`);
  // files swapped after a view was drawn: checked again
  const swap = shownTone(tmp, 100e3, ', path=' + JSON.stringify(path.join(tmp, 'swap'))).ref;
  assert.strictEqual((await bridge.handle({ type: 'view', file: swap.file, output: 's', reqId: 1, rows: 4, cols: 16 })).type, 'view');
  fs.rmSync(swap.file.replace('-meta', '-data'));
  fs.symlinkSync(secret, swap.file.replace('-meta', '-data'));
  assert.match((await bridge.handle({ type: 'view', file: swap.file, output: 's', reqId: 2 })).error, /not written by/);
  assert.match((await bridge.handle({ type: 'open', file: swap.file })).error, /not written by/);
  // pool channels: a few kept (least recently used given back), released on dispose; the viewers' channels never run out
  for (let i = 0; i < 300; i++) assert.strictEqual((await bridge.handle({ type: 'view', file: ref.file, output: `many${i}`, reqId: i, rows: 4, cols: 16 })).type, 'view');
  assert.ok(bridge.channels.size <= nb.NotebookBridge.MAX_CHANNELS);
  for (const k of [...bridge.channels.keys()]) await bridge.handle({ type: 'dispose', output: k });
  assert.strictEqual(bridge.channels.size, 0);
  const viewers = Array.from({ length: 200 }, () => pool.allocChannel());
  viewers.forEach((c) => pool.releaseChannel(c));
  // attach: replies go back to the editor the message came from
  const sent = [];
  let listener;
  bridge.attach({ onDidReceiveMessage: (fn) => { listener = fn; return { dispose() {} }; }, postMessage: (m, ed) => sent.push([m, ed]) });
  await listener({ editor: 'E', message: { type: 'view', file: other, output: 'o4', reqId: 3 } });
  assert.deepStrictEqual([sent[0][0].type, sent[0][1]], ['error', 'E']);
});

const decode = (b64) => { const b = Buffer.from(b64, 'base64'); return Array.from({ length: b.length / 2 }, (_, k) => { const v = b.readInt16LE(2 * k); return v === -32768 ? null : v / 100; }); };

test('the helper: non-finite rates, odd paths and masked arrays; path= recordings readable as usual; old temporary files go', { skip }, () => {
  const tmp = tmpdir();
  const fails = (args, re) => assert.throws(() => py(`import numpy as np\nfrom rftoolbench_show import show\nshow(np.ones(64, complex), ${args})`, tmp), re, args);
  fails('float("inf")', /finite number above 0/);
  fails('float("nan")', /finite number above 0/);
  fails('1e3, fc=float("nan")', /fc .* finite/);
  fails('1e3, fc=float("inf")', /fc .* finite/);
  for (const p of ["''", "'.'", "'sub/'", "'..'"]) fails(`1e3, path=${p}`, /path= names the recording/);
  fs.mkdirSync(path.join(tmp, 'afolder'));
  fails(`1e3, path=${JSON.stringify(path.join(tmp, 'afolder'))}`, /not a folder/);
  const out = JSON.parse(py(`
import json, os, warnings, numpy as np
from rftoolbench_show import show
os.chdir(${JSON.stringify(tmp)})
os.environ['HOME'] = ${JSON.stringify(tmp)}
a = show(np.ones(64, complex), np.float32(1e3), fc=np.int64(5), path='~/home.sigmf-meta').ref
b = show(np.ones(64, complex), 1e3, path=b'bytes').ref
with warnings.catch_warnings(record=True) as w:
    warnings.simplefilter('always')
    m = np.ma.masked_array(np.ones(64, complex), mask=[True] + [False] * 63)
    c = show(m, 1e3, path='masked').ref
x = np.ones(128, np.complex64)[::2]
d = show(x, 1e3, path='strided').ref
print(json.dumps([a['file'], a['center_frequency'], b['file'], len(w), d['samples'], oct(os.stat(d['file']).st_mode & 0o777)]))
`, tmp));
  assert.deepStrictEqual(out.slice(0, 5), [path.join(tmp, 'home.sigmf-meta'), 5, path.join(tmp, 'bytes.sigmf-meta'), 1, 64]);
  assert.notStrictEqual(out[5], '0o600', 'a recording kept with path= is readable as any other file');
  const mb = fs.readFileSync(path.join(tmp, 'masked.sigmf-data')), masked = [0, 1, 2, 3].map((k) => mb.readFloatLE(4 * k));
  assert.deepStrictEqual(masked, [0, 0, 1, 0]);
  // a recording not shown for a week is removed when the next is shown
  const folder = path.dirname(shownTone(tmp).ref.file), stale = path.join(folder, 'stale.sigmf-data');
  fs.writeFileSync(stale, 'x');
  fs.utimesSync(stale, new Date(Date.now() - 8 * 86400e3), new Date(Date.now() - 8 * 86400e3));
  shownTone(tmp, 200e3);
  assert.ok(!fs.existsSync(stale));
});

test('the bridge: replies carry dB as compact base64 int16', () => {
  const vals = new Float32Array([-12.345, NaN, 0, 400, -400]);
  assert.deepStrictEqual(decode(nb.encodeDb(vals)), [-12.35, null, 0, 327.67, -327.67]);
});

/** A minimal stand-in DOM: elements with style, children, text and canvases with a 2-D context that records nothing. */
function fakeDom() {
  const el = (tag) => ({
    tag, style: {}, children: [], textContent: '', innerHTML: '', clientWidth: 400, width: 0, height: 0,
    append(...c) { this.children.push(...c); }, appendChild(c) { this.children.push(c); return c; },
    getContext: () => ({ createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, strokeRect() {} }),
  });
  const listeners = new Set();
  return { createElement: el, addEventListener: (t, fn) => listeners.add(fn), removeEventListener: (t, fn) => listeners.delete(fn), listeners };
}

test('the renderer: asks for the view, draws the reply, shows errors, ignores stale replies; zoom and spectrum maths', async () => {
  const R = await import(pathToFileURL(path.join(__dirname, '..', 'media', 'notebook-renderer.js')).href);
  // pure parts
  const plan = { t0: 0, t1: 1, f0: -1000, f1: 1000 };
  assert.deepStrictEqual(R.zoomed(plan, 100, 50, 300, 150, 400, 200), { f0: -500, f1: 500, t0: 0.25, t1: 0.75 });
  assert.deepStrictEqual(R.zoomed(plan, 300, 150, 100, 50, 400, 200), { f0: -500, f1: 500, t0: 0.25, t1: 0.75 }, 'dragged either way');
  assert.strictEqual(R.zoomed(plan, 100, 50, 102, 150, 400, 200), null, 'a click is not a zoom');
  const s = R.spectrumOf([-10, -20, null, -20], 2, 2);
  assert.ok(Math.abs(s[0] - 10 * Math.log10(0.1)) < 1e-9 && Math.abs(s[1] - -20) < 1e-9);
  assert.deepStrictEqual(R.colourRange([null, -100, -100, -100, -100, -100, -100, -100, -100, -100, -10]), [-105, -7]);
  assert.deepStrictEqual(R.viewRequest('/f.sigmf-meta', 'o', null, 400.4, 280, 7), { type: 'view', file: '/f.sigmf-meta', output: 'o', reqId: 7, rows: 280, cols: 400 });
  // the whole round trip, against stand-ins
  globalThis.document = fakeDom();
  globalThis.window = { devicePixelRatio: 1 };
  const posted = [];
  let deliver;
  const r = await R.activate({ postMessage: (m) => posted.push(m), onDidReceiveMessage: (fn) => { deliver = fn; } });
  const element = document.createElement('div');
  r.renderOutputItem({ id: 'cell1', json: () => ({ file: '/tmp/x.sigmf-meta', name: 'x', samples: 100, host: 'kernel-box' }) }, element);
  assert.strictEqual(posted.length, 1);
  const req = posted[0];
  assert.deepStrictEqual([req.type, req.file, req.output, req.cols, req.rows, req.host], ['view', '/tmp/x.sigmf-meta', 'cell1', 400, 280, 'kernel-box']);
  const info = element.children[0].children[0].children[0];
  assert.match(info.textContent, /computing/);
  const reply = { type: 'view', reqId: req.reqId, output: 'cell1', info: { sampleRate: 1e6, centerFreq: 1e8, duration: 1e-4, samples: 100 }, plan: { t0: 0, t1: 1e-4, rows: 2, outCols: 2, freqLo: -5e5, colHz: 5e5, fftSize: 64, f0: -5e5, f1: 5e5 }, mean: nb.encodeDb(new Float32Array([-50, -10, -50, -10])) };
  assert.deepStrictEqual(R.decodeDb(reply.mean), [-50, -10, -50, -10]);
  deliver({ ...reply, reqId: 'old' }); // a stale reply
  assert.match(info.textContent, /computing/);
  deliver(reply);
  assert.match(info.textContent, /x: 0\.0 µs – 100\.0 µs, 99\.5000 MHz – 100\.5000 MHz · 100 samples/);
  deliver({ type: 'error', output: 'cell1', reqId: req.reqId, error: 'x.sigmf-meta is gone' });
  assert.match(info.textContent, /x: x\.sigmf-meta is gone/);
  // the buttons: Reset asks again; Open in viewer asks the extension
  const [reset, open] = element.children[0].children[0].children.slice(1);
  reset.onclick();
  open.onclick();
  assert.deepStrictEqual(posted.slice(1).map((m) => [m.type, m.host]), [['view', 'kernel-box'], ['open', 'kernel-box']]);
  // a drag let go outside the canvas does not zoom at the next mouseup on it
  const wf = element.children[0].children[1];
  wf.clientWidth = 400;
  wf.onmousedown({ offsetX: 10, offsetY: 10 });
  for (const fn of document.listeners) fn();
  const before = posted.length;
  wf.onmouseup({ offsetX: 300, offsetY: 200 });
  assert.strictEqual(posted.length, before, 'no zoom');
  // the output goes: the extension is told, the page listener removed
  r.disposeOutputItem('cell1');
  assert.deepStrictEqual(posted[posted.length - 1], { type: 'dispose', output: 'cell1' });
  assert.strictEqual(document.listeners.size, 0);
  // no messaging (another notebook host): the text only, no empty canvases
  const bare = await R.activate({});
  const e2 = document.createElement('div');
  bare.renderOutputItem({ id: 'c2', json: () => ({ file: '/tmp/y.sigmf-meta', name: 'y' }) }, e2);
  assert.match(e2.children[0].children[0].children[0].textContent, /open the notebook in VS Code/);
  assert.strictEqual(e2.children[0].children[1].style.display, 'none');
  delete globalThis.document; delete globalThis.window;
});

test('Insert Notebook Helper: a first cell holding the whole helper; on the clipboard with no notebook open', async () => {
  const log = [];
  class NotebookCellData { constructor(kind, value, language) { Object.assign(this, { kind, value, language }); } }
  const vscode = {
    NotebookCellKind: { Code: 2, Markup: 1 }, NotebookCellData,
    NotebookEdit: { insertCells: (i, cells) => ({ i, cells }) },
    WorkspaceEdit: class { set(uri, edits) { this.uri = uri; this.edits = edits; } },
    workspace: { applyEdit: async (e) => { log.push(['edit', e]); return true; } },
    env: { clipboard: { writeText: async (s) => log.push(['clip', s]) } },
    window: { activeNotebookEditor: undefined, showInformationMessage: (m) => log.push(['info', m]) },
  };
  await nb.insertHelper(vscode);
  assert.strictEqual(log[0][0], 'clip');
  assert.match(log[0][1], /def show\(x, fs, fc=None/);
  assert.match(log[1][1], /on the clipboard/);
  log.length = 0;
  vscode.window.activeNotebookEditor = { notebook: { uri: 'nb', getCells: () => [{ kind: 2, document: { languageId: 'python' } }] } };
  await nb.insertHelper(vscode);
  const [, edit] = log[0];
  assert.strictEqual(edit.uri, 'nb');
  assert.strictEqual(edit.edits[0].i, 0);
  assert.match(edit.edits[0].cells[0].value, /^# RF Toolbench: show\(x, fs, fc\)[\s\S]*MIME = 'application\/vnd\.rftoolbench\.iq\+json'/);
  assert.strictEqual(edit.edits[0].cells[0].language, 'python');
  // the helper's MIME type and recorder are the bridge's
  const src = fs.readFileSync(nb.HELPER_FILE, 'utf8');
  assert.ok(src.includes(`MIME = '${nb.MIME}'`) && src.includes(`RECORDER = '${nb.RECORDER}'`));
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const r = pkg.contributes.notebookRenderer[0];
  assert.deepStrictEqual([r.id, r.mimeTypes, fs.existsSync(path.join(__dirname, '..', r.entrypoint))], [nb.RENDERER_ID, [nb.MIME], true]);
  assert.ok(pkg.activationEvents.includes(`onRenderer:${nb.RENDERER_ID}`));
});
