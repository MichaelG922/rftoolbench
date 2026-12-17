'use strict';
// View in RF Toolbench, while debugging Python (debugpy): a NumPy array in the paused program -> a temporary cf32 SigMF
// recording, opened in the viewer, optionally rewritten at each stop (the viewer's auto-reload then shows the new values).
//
// Everything happens through the debug adapter's `evaluate` request, in the paused frame: one Python expression defines a small
// helper (HELPER below) and calls it on the user's expression. The user's expression goes in as a string literal through eval(),
// so nothing in it (quotes, comments, new lines) can break the expression around it. The helper writes the files itself and
// returns a short base64 JSON summary.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PYTHON_TYPES = ['python', 'debugpy'];
/** Variable names taken as the sample rate / centre frequency, in this order (locals before globals in plain Python; debugpy
 *  evaluates in one merged namespace, where a local only wins over a global of the same name). */
const RATE_NAMES = ['fs', 'Fs', 'FS', 'sample_rate', 'samp_rate', 'sampling_rate', 'sample_rate_hz', 'sr', 'rate'];
// ("freq" is not one: it is as often a tone's frequency as a centre)
const CENTRE_NAMES = ['fc', 'Fc', 'center_freq', 'centre_freq', 'center_frequency', 'center_frequency_hz', 'f_center'];

// The helper. mode 'probe': what the array is and any sample rate / centre found; 'write': the recording, at opts.out.
const HELPER = `
def __rftb_view(x, mode, opts, scopes):
    import json, base64, os
    opts = json.loads(opts)
    def done(res):
        return base64.b64encode(json.dumps(res).encode()).decode()
    try:
        import numpy as np
    except Exception as e:
        return done({'error': 'NumPy cannot be imported in the program being debugged (%s)' % e})
    try:
        a = np.asarray(x)
    except Exception as e:
        return done({'error': 'not an array (%s: %s)' % (type(x).__name__, e)})
    info = {'shape': list(a.shape), 'dtype': str(a.dtype), 'type': type(x).__module__ + '.' + type(x).__name__}
    s = a.squeeze() if a.ndim > 1 and a.dtype.kind == 'c' else a
    if s.dtype.kind == 'c' and s.ndim == 1:
        kind = 'complex'
    elif a.ndim == 2 and a.shape[1] == 2 and a.dtype.kind in 'fiu':
        kind = 'pairs'
    else:
        info['error'] = 'a %s array of shape %s: View in RF Toolbench needs a 1-D complex array (complex64 / complex128) or a real (N, 2) array of I, Q pairs' % (a.dtype, tuple(a.shape))
        return done(info)
    info['kind'] = kind
    info['samples'] = int(s.shape[0]) if kind == 'complex' else int(a.shape[0])
    if info['samples'] == 0:
        info['error'] = 'the array is empty'
        return done(info)
    def find(names, positive):
        # a real number (a Python int / float or a NumPy scalar), not a bool; a rate above 0
        for scope in scopes:
            for n in names:
                v = scope.get(n) if hasattr(scope, 'get') else None
                if v is None or isinstance(v, (bool, np.bool_)):
                    continue
                try:
                    if not (isinstance(v, (int, float)) or (isinstance(v, np.generic) and v.dtype.kind in 'iuf')):
                        continue
                    f = float(v)
                except Exception:
                    continue
                if f == f and abs(f) != float('inf') and (f > 0 or not positive):
                    return {'name': n, 'value': f}
        return None
    if mode == 'probe':
        info['rate'] = find(opts['rate_names'], True)
        info['centre'] = find(opts['centre_names'], False)
        return done(info)
    out = opts['out']
    if kind == 'complex':
        z = s.astype(np.complex64)
    else:
        # integers to full scale as the viewer reads them (int8 / 128, int16 / 32768, uint8 about 127.5), floats as they are
        scale, offset = 1.0, 0.0
        if a.dtype.kind == 'i':
            scale = float(2 ** (8 * a.dtype.itemsize - 1))
        elif a.dtype.kind == 'u':
            scale, offset = float(2 ** (8 * a.dtype.itemsize - 1)), float(2 ** (8 * a.dtype.itemsize - 1)) - 0.5
        z = np.empty(a.shape[0], dtype=np.complex64)
        z.real = (a[:, 0].astype(np.float32) - np.float32(offset)) / np.float32(scale)
        z.imag = (a[:, 1].astype(np.float32) - np.float32(offset)) / np.float32(scale)
        info['scaled'] = scale != 1.0
    meta = {
        'global': {'core:datatype': 'cf32_le', 'core:sample_rate': opts['rate'], 'core:version': '1.0.0',
                   'core:description': 'From the debugger: %s (%s %s)' % (opts['expr'], info['dtype'], tuple(info['shape'])),
                   'core:recorder': 'RF Toolbench: View in RF Toolbench (debugger)'},
        'captures': [dict({'core:sample_start': 0}, **({'core:frequency': opts['centre']} if opts['centre'] is not None else {}))],
        'annotations': [],
    }
    import tempfile
    d = os.path.dirname(out)
    if not os.path.isdir(d):
        os.makedirs(d, 0o700)
    # each file written new (mkstemp: created, never opened if there) and replaced whole, so a viewer reloading meanwhile never
    # reads half of one, and nothing placed in the folder beforehand is written through
    def put(final, write):
        fd, tmp = tempfile.mkstemp(dir=d, prefix='.rftb-')
        try:
            with os.fdopen(fd, 'wb') as f:
                write(f)
            os.replace(tmp, final)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    put(out + '.sigmf-data', lambda f: f.write(z.tobytes()))
    put(out + '.sigmf-meta', lambda f: f.write(json.dumps(meta, indent=2).encode()))
    info['written'] = out
    return done(info)
`;

/** The Python expression that runs the helper on `expr` in the paused frame (evaluated with the frame's locals over its globals
 *  as one namespace, so a comprehension or lambda in it sees the locals, as it would typed in the program). `mode`: 'probe' | 'write'; `opts`: what the helper
 *  reads (JSON). The helper's source and the user's expression are both string literals (JSON strings are valid Python ones). */
function buildExpression(expr, mode, opts = {}) {
  const o = JSON.stringify({ rate_names: RATE_NAMES, centre_names: CENTRE_NAMES, expr, ...opts });
  return '(lambda __rftb_g, __rftb_l: (lambda __rftb_ns: (exec(' + JSON.stringify(HELPER) + ', __rftb_ns), '
    + '__rftb_ns["__rftb_view"](eval(' + JSON.stringify(expr) + ', {**__rftb_g, **__rftb_l}), ' + JSON.stringify(mode) + ', '
    + JSON.stringify(o) + ', (__rftb_l, __rftb_g)))[1])({}))(globals(), locals())';
}

/** The helper's summary from an evaluate response's `result` (the repr of a base64 string, maybe quoted). Throws with the
 *  adapter's text when it is not one (the evaluation failed: e.g. a NameError in the expression). */
function parseResult(result) {
  const m = /^\s*(?:b?(['"]))?([A-Za-z0-9+/=]+)\1?\s*$/.exec(String(result));
  if (!m) {
    // a Python traceback: its last line says what went wrong ("NameError: name 'x' is not defined")
    const lines = String(result).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    throw new Error((lines.pop() || 'no result').slice(0, 300));
  }
  return JSON.parse(Buffer.from(m[2], 'base64').toString('utf8'));
}

/** A file name for an expression: letters, digits, '_', '.', '-' only, at most 60 characters, then a short hash of the whole
 *  expression (x[0] and x_0, or two long ones alike at the start, get files of their own). */
function safeName(expr) {
  const s = String(expr).replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[_.]+|_+$/g, '').slice(0, 60);
  return `${s || 'array'}-${crypto.createHash('sha1').update(String(expr)).digest('hex').slice(0, 8)}`;
}

/** The folder for this window's arrays. */
const tempRoot = (base = os.tmpdir(), pid = process.pid) => path.join(base, `rftoolbench-debug-${pid}`);

/** Makes `dir` private to this user (0700), or checks that it already is: a real folder (not a link), ours, closed to others.
 *  The temp folder is shared: anyone could make this name first, to read the arrays or have them written elsewhere. */
function ensurePrivateDir(dir) {
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const st = fs.lstatSync(dir);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} is not a folder: remove it`);
  if (process.platform !== 'win32' && ((uid !== null && st.uid !== uid) || (st.mode & 0o077) !== 0)) {
    throw new Error(`${dir} is not private to you (owner or permissions): remove it`);
  }
  return dir;
}

/** Removes the folders left by windows that have gone (their process no longer runs). */
function cleanStale(base = os.tmpdir(), alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }) {
  let removed = 0;
  for (const name of fs.readdirSync(base)) {
    const m = /^rftoolbench-debug-(\d+)$/.exec(name);
    if (!m || +m[1] === process.pid || alive(+m[1])) continue;
    try { fs.rmSync(path.join(base, name), { recursive: true, force: true }); removed++; } catch { /* in use: next time */ }
  }
  return removed;
}

/** The commands' logic, given the vscode module (so tests can pass a stand-in). */
class DebugViewer {
  constructor(vscode, context, { base = os.tmpdir() } = {}) {
    this.vscode = vscode;
    this.context = context;
    this.root = tempRoot(base);
    this.watches = new Map(); // debug session id -> Map(expr -> {expr, out, rate, centre, frameName})
    this.written = new Map(); // debug session id -> Set(out base)
    this.tracked = new Set(); // debug session ids whose adapter messages we see (stops come from there)
    try { cleanStale(base); } catch { /* the temp folder unreadable: nothing to clean */ }
  }

  /** The paused Python session and frame, or throws a message for the user. */
  target() {
    const v = this.vscode, item = v.debug.activeStackItem;
    const session = (item && item.session) || v.debug.activeDebugSession;
    if (!session) throw new Error('start debugging a Python program (debugpy) and pause it first');
    if (!PYTHON_TYPES.includes(session.type)) throw new Error(`View in RF Toolbench works in Python (debugpy) sessions; this one is "${session.type}"`);
    if (!item || item.frameId === undefined) throw new Error('pause the program (at a breakpoint) and pick a stack frame first');
    return { session, frameId: item.frameId };
  }

  async evaluate(session, frameId, expr, mode, opts) {
    let r;
    try {
      r = await session.customRequest('evaluate', { expression: buildExpression(expr, mode, opts), frameId, context: 'repl' });
    } catch (e) {
      throw new Error(`could not evaluate ${expr}: ${e.message}`);
    }
    try { return parseResult(r && r.result); } catch (e) { throw new Error(`could not evaluate ${expr}: ${e.message}`); }
  }

  /** From the Variables pane's context menu: `arg.variable` ({name, evaluateName}). */
  async viewVariable(arg) {
    const v = arg && arg.variable;
    const expr = v && (v.evaluateName || null);
    if (!expr) { this.vscode.window.showErrorMessage('RF Toolbench: the debugger gives no expression for this variable: select it in the editor and use View in RF Toolbench there.'); return; }
    return this.view(expr);
  }

  /** From the editor: the selection, else the word under the cursor. */
  async viewSelection() {
    const ed = this.vscode.window.activeTextEditor;
    if (!ed) return;
    let text = ed.document.getText(ed.selection);
    if (!text.trim()) { const r = ed.document.getWordRangeAtPosition(ed.selection.active); text = r ? ed.document.getText(r) : ''; }
    if (!text.trim()) { this.vscode.window.showErrorMessage('RF Toolbench: select the expression (an array) to view.'); return; }
    return this.view(text.trim());
  }

  async view(expr) {
    const v = this.vscode;
    try {
      const { session, frameId } = this.target();
      const probe = await this.evaluate(session, frameId, expr, 'probe');
      if (probe.error) throw new Error(`${expr}: ${probe.error}`);
      const remembered = this.context.workspaceState.get(`rftoolbench.debugRate:${expr}`);
      const guess = remembered || (probe.rate ? probe.rate.value : null);
      const answer = await v.window.showInputBox({
        title: `View ${expr} (${probe.samples.toLocaleString()} samples, ${probe.dtype}) in RF Toolbench`,
        prompt: `Sample rate, samples per second (2.4M, 48k)${probe.rate && !remembered ? `: from the variable ${probe.rate.name}` : ''}`,
        value: guess ? String(guess) : '',
        validateInput: (t) => (parseRate(t) ? null : 'a positive number, SI suffixes allowed (48k, 2.4M; M, not m)'),
      });
      if (answer === undefined) return;
      const rate = parseRate(answer);
      await this.context.workspaceState.update(`rftoolbench.debugRate:${expr}`, rate);
      const w = { expr, out: path.join(ensurePrivateDir(this.root), safeName(expr)), rate, centre: probe.centre ? probe.centre.value : null };
      await this.write(session, frameId, w);
      await v.commands.executeCommand('vscode.openWith', v.Uri.file(`${w.out}.sigmf-meta`), 'rftoolbench.iqViewer', v.ViewColumn.Beside);
      const keep = await v.window.showInformationMessage(
        `RF Toolbench: ${expr} at ${rate.toLocaleString()} sps${w.centre !== null ? `, centred on ${w.centre.toLocaleString()} Hz (from ${probe.centre.name})` : ''}.`,
        'Update at each stop',
      );
      if (keep === 'Update at each stop') this.watch(session, w);
    } catch (e) {
      v.window.showErrorMessage(`RF Toolbench: ${e.message}`);
    }
  }

  async write(session, frameId, w) {
    const r = await this.evaluate(session, frameId, w.expr, 'write', { out: w.out, rate: w.rate, centre: w.centre });
    if (r.error) throw new Error(`${w.expr}: ${r.error}`);
    if (!fs.existsSync(`${w.out}.sigmf-meta`)) {
      throw new Error(`the program wrote ${path.basename(w.out)} where this window cannot see it (is it running in a container or on another machine?)`);
    }
    if (!this.written.has(session.id)) this.written.set(session.id, new Set());
    this.written.get(session.id).add(w.out);
    return r;
  }

  watch(session, w) {
    if (!this.watches.has(session.id)) this.watches.set(session.id, new Map());
    this.watches.get(session.id).set(w.expr, w);
  }

  /** The program stopped (a debug adapter 'stopped' event): rewrites the watched arrays from the top frame of that thread.
   *  An expression that cannot be evaluated there (out of scope) is skipped, shown in the status bar. */
  async onStopped(session, threadId) {
    const list = this.watches.get(session.id);
    if (!list || !list.size) return;
    let frameId;
    try {
      const st = await session.customRequest('stackTrace', { threadId, startFrame: 0, levels: 1 });
      frameId = st.stackFrames[0].id;
    } catch { return; }
    for (const w of list.values()) {
      try { await this.write(session, frameId, w); } catch (e) { this.vscode.window.setStatusBarMessage(`RF Toolbench: ${w.expr} not updated (${e.message})`, 5000); }
    }
  }

  /** The focused stack frame changed. For a session without a tracker (it began before this extension was active), a newly
   *  paused thread's top frame is the only sign of a stop: rewrite the watched arrays then. Tracked sessions use 'stopped'. */
  onStackItem(item) {
    // every change to a paused frame (debugpy reuses frame ids from stop to stop, so they tell no stop from the last): picking
    // another frame by hand rewrites too, which is harmless
    if (!item || item.frameId === undefined || !item.session || this.tracked.has(item.session.id)) return;
    const list = this.watches.get(item.session.id);
    if (!list || !list.size) return;
    this.onStopped(item.session, item.threadId);
  }

  /** The debug session ended: its watches stop and its files go. */
  onTerminated(session) {
    this.watches.delete(session.id);
    const outs = this.written.get(session.id);
    this.written.delete(session.id);
    if (!outs) return;
    const stillUsed = new Set([...this.written.values()].flatMap((s) => [...s]));
    for (const out of outs) {
      if (stillUsed.has(out)) continue; // written by another session too
      for (const ext of ['.sigmf-meta', '.sigmf-data']) fs.rmSync(out + ext, { force: true });
    }
  }

  /** A debug adapter tracker factory: passes 'stopped' events of Python sessions to onStopped. */
  trackerFactory() {
    return {
      createDebugAdapterTracker: (session) => {
        if (!PYTHON_TYPES.includes(session.type)) return undefined;
        this.tracked.add(session.id);
        return {
          onDidSendMessage: (m) => { if (m && m.type === 'event' && m.event === 'stopped' && m.body) this.onStopped(session, m.body.threadId); },
          onExit: () => this.tracked.delete(session.id),
        };
      },
    };
  }

  dispose() {
    this.watches.clear();
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

/** "2.4M", "48k", "1e6", "250 ksps" -> samples per second, or null. A lower-case m is refused: milli or mega? */
function parseRate(t) {
  const m = /^\s*([0-9]*\.?[0-9]+(?:[eE][+-]?\d+)?)\s*([kKMgG]?)\s*(?:[sS][pP][sS]|[hH][zZ])?\s*$/.exec(String(t));
  if (!m) return null;
  const v = +m[1] * { '': 1, k: 1e3, m: 1e6, g: 1e9 }[m[2].toLowerCase()];
  return v > 0 && Number.isFinite(v) ? v : null;
}

module.exports = { DebugViewer, buildExpression, parseResult, safeName, tempRoot, ensurePrivateDir, cleanStale, parseRate, HELPER, PYTHON_TYPES };
