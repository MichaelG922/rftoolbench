'use strict';
// View in RF Toolbench from the Python debugger (src/debugview.js). The debug session is a stand-in whose `evaluate` runs the
// generated expression in real Python with NumPy (python3, or RFTB_PYTHON), inside a function frame holding test variables,
// as debugpy would in the paused frame.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const dv = require('../src/debugview');
const stubs = require('./vscode-stub');
const { tmpdir } = require('./fixtures');

const PY = process.env.RFTB_PYTHON || 'python3';
const HAVE = spawnSync(PY, ['-c', 'import numpy'], { encoding: 'utf8' }).status === 0;
const skip = !HAVE && 'no python3 with numpy (set RFTB_PYTHON)';

// The paused program: module globals and a function's locals. FRAME (the frame id) changes the data, as a later stop would.
const PROGRAM = `
import sys, os, numpy as np
fs = 2.4e6
def work():
    k = int(os.environ.get('FRAME', '1'))
    n = np.arange(1000)
    x = np.exp(2j * np.pi * 0.01 * k * n).astype(np.complex64)
    y = x.astype(np.complex128) * 0.5
    pairs = np.stack([x.real, x.imag], axis=1).astype(np.float64)
    pairs_i16 = (pairs * 1000).astype(np.int16)
    real = x.real.copy()
    lst = [1, 2, 3]
    weird = {'a"b\\\\': x}
    column = x.reshape(-1, 1)
    mat = np.zeros((3, 4), np.complex64)
    empty = np.zeros(0, np.complex64)
    fc = 433.92e6
    if os.environ.get('LOCAL_RATE'):
        sample_rate = 1e6
    if os.environ.get('BAD_RATES'):
        # not sample rates: a flag, zero, a NumPy bool, a negative one; the global fs is next
        Fs = True
        FS = 0
        sample_rate = np.bool_(True)
        samp_rate = -5.0
    expr = sys.stdin.read()
    print(repr(eval(expr, globals(), locals())))
work()
`;

/** A debug session stand-in: evaluate runs in PROGRAM (frame id -> FRAME); stackTrace gives frame `top`. */
function session(env = {}, type = 'debugpy') {
  const s = {
    id: `s${Math.random()}`, type, requests: [], top: 1,
    customRequest: async (cmd, args) => {
      s.requests.push({ cmd, args });
      if (cmd === 'stackTrace') return { stackFrames: [{ id: s.top }] };
      if (cmd !== 'evaluate') throw new Error(`unexpected ${cmd}`);
      const r = spawnSync(PY, ['-c', PROGRAM], { input: args.expression, encoding: 'utf8', env: { ...process.env, FRAME: String(args.frameId), ...env } });
      if (r.status !== 0) throw new Error(r.stderr.trim().split('\n').pop()); // debugpy answers an exception with an error response
      return { result: r.stdout.trim() };
    },
  };
  return s;
}

const evaluate = async (s, expr, mode, opts) => dv.parseResult((await s.customRequest('evaluate', { expression: dv.buildExpression(expr, mode, opts), frameId: 1, context: 'repl' })).result);
const readCf32 = (file) => { const b = fs.readFileSync(file); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };

test('the expression: complex64, complex128, (N, 2) float and int16 pairs, a column; the data written as cf32', { skip }, async () => {
  const s = session(), dir = tmpdir();
  for (const expr of ['x', 'y', 'pairs', 'pairs_i16', 'column']) {
    const out = path.join(dir, expr);
    const r = await evaluate(s, expr, 'write', { out, rate: 1e6, centre: null });
    assert.strictEqual(r.error, undefined, `${expr}: ${r.error}`);
    assert.strictEqual(r.samples, 1000, expr);
    const iq = readCf32(`${out}.sigmf-data`);
    assert.strictEqual(iq.length, 2000);
    // int16 pairs: to full scale as the viewer reads ci16 (/ 32768)
    const g = expr === 'y' ? 0.5 : expr === 'pairs_i16' ? 1000 / 32768 : 1;
    const want = (n) => [Math.cos(2 * Math.PI * 0.01 * n) * g, Math.sin(2 * Math.PI * 0.01 * n) * g];
    for (const n of [0, 1, 37, 999]) {
      const tol = expr === 'pairs_i16' ? 1 / 32768 : 1e-6;
      assert.ok(Math.abs(iq[2 * n] - want(n)[0]) < tol && Math.abs(iq[2 * n + 1] - want(n)[1]) < tol, `${expr}[${n}]`);
    }
    const meta = JSON.parse(fs.readFileSync(`${out}.sigmf-meta`, 'utf8'));
    assert.strictEqual(meta.global['core:datatype'], 'cf32_le');
    assert.strictEqual(meta.global['core:sample_rate'], 1e6);
    assert.ok(!('core:frequency' in meta.captures[0]));
    assert.ok(!fs.existsSync(`${out}.sigmf-data.tmp`));
  }
});

test('quoting: quotes, backslashes, a comment and new lines in the expression cannot break out', { skip }, async () => {
  const s = session(), dir = tmpdir();
  const expr = "weird['a\"b\\\\']  # the burst, \"quoted\" ) ; \n";
  const r = await evaluate(s, expr, 'write', { out: path.join(dir, 'w'), rate: 1e3, centre: 5 });
  assert.strictEqual(r.error, undefined, r.error);
  assert.strictEqual(r.samples, 1000);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'w.sigmf-meta'), 'utf8'));
  assert.strictEqual(meta.captures[0]['core:frequency'], 5);
  assert.ok(meta.global['core:description'].includes('weird['));
  assert.match(dv.safeName(expr), /^weird_a_b_the_burst_quoted-[0-9a-f]{8}$/);
  assert.match(dv.safeName('???'), /^array-[0-9a-f]{8}$/);
  // expressions that clean to the same name still get files of their own
  assert.notStrictEqual(dv.safeName('x[0]'), dv.safeName('x_0'));
  assert.notStrictEqual(dv.safeName(`${'a'.repeat(60)}1`), dv.safeName(`${'a'.repeat(60)}2`));
});

test('probe: the sample rate and centre found by name, locals first; clear messages for other types', { skip }, async () => {
  let r = await evaluate(session(), 'x', 'probe');
  assert.deepStrictEqual([r.kind, r.samples, r.dtype, r.rate, r.centre], ['complex', 1000, 'complex64', { name: 'fs', value: 2.4e6 }, { name: 'fc', value: 433.92e6 }]);
  r = await evaluate(session({ LOCAL_RATE: '1' }), 'x', 'probe');
  assert.deepStrictEqual(r.rate, { name: 'sample_rate', value: 1e6 }, 'a local before a global');
  r = await evaluate(session({ BAD_RATES: '1' }), 'x', 'probe');
  assert.deepStrictEqual(r.rate, { name: 'fs', value: 2.4e6 }, 'booleans, zero and negatives are not rates');
  // a comprehension in the expression sees the frame's locals (one namespace, as in the program)
  r = await evaluate(session(), '[x[i] for i in range(10)]', 'probe');
  assert.deepStrictEqual([r.error, r.kind, r.samples], [undefined, 'complex', 10]);
  for (const [expr, re] of [
    ['real', /a float32 array of shape \(1000,\): View in RF Toolbench needs a 1-D complex array \(complex64 \/ complex128\) or a real \(N, 2\) array/],
    ['lst', /a int64 array of shape \(3,\)/],
    ['mat', /complex64 array of shape \(3, 4\)/],
    ['empty', /the array is empty/],
  ]) {
    r = await evaluate(session(), expr, 'probe');
    assert.match(r.error, re, expr);
  }
  // an expression that fails: the adapter's error comes through
  await assert.rejects(session().customRequest('evaluate', { expression: dv.buildExpression('nope', 'probe'), frameId: 1 }), /NameError: name 'nope' is not defined/);
});

test('parseResult: quoted base64 as debugpy shows a str; anything else is reported', () => {
  const b = Buffer.from(JSON.stringify({ a: 1 })).toString('base64');
  assert.deepStrictEqual(dv.parseResult(`'${b}'`), { a: 1 });
  assert.deepStrictEqual(dv.parseResult(b), { a: 1 });
  assert.throws(() => dv.parseResult("Traceback (most recent call last): NameError"), /NameError/);
  // a traceback: its last line only
  assert.throws(() => dv.parseResult('Traceback (most recent call last):\n  File "<string>", line 1, in <module>\nNameError: name \'q\' is not defined\n'), (e) => e.message === "NameError: name 'q' is not defined");
  assert.strictEqual(dv.parseRate('2.4M'), 2.4e6);
  assert.strictEqual(dv.parseRate('5m'), null, 'milli or mega? refused');
  assert.strictEqual(dv.parseRate('48K'), 48e3);
  assert.strictEqual(dv.parseRate('1e6 SPS'), 1e6);
  assert.strictEqual(dv.parseRate('48 ksps'), 48e3);
  assert.strictEqual(dv.parseRate('-1'), null);
  assert.strictEqual(dv.parseRate('fast'), null);
});

/** The viewer's command logic against the stub, a session and its paused frame. */
function harness(t, sess) {
  const stub = stubs.create(), base = tmpdir();
  stub.vscode.debug = { activeStackItem: sess ? { session: sess, threadId: 1, frameId: 1 } : undefined, activeDebugSession: sess };
  const context = { workspaceState: stubs.memento() };
  const viewer = new dv.DebugViewer(stub.vscode, context, { base });
  t.after(() => viewer.dispose());
  return { stub, viewer, base, context };
}

test('the command: asks the rate (found or remembered), opens the recording, updates at each stop, cleans up', { skip }, async (t) => {
  const sess = session();
  const { stub, viewer, base, context } = harness(t, sess);
  stub.answers.input.push((v) => v); // keep what is offered
  let offered;
  stub.vscode.window.showInputBox = async (o) => { offered = o; return o.value; };
  stub.answers.info.push('Update at each stop');
  await viewer.viewVariable({ variable: { name: 'x', evaluateName: 'x' } });
  assert.deepStrictEqual(stub.log.error, []);
  assert.strictEqual(offered.value, '2400000');
  assert.match(offered.prompt, /from the variable fs/);
  assert.strictEqual(offered.validateInput('abc'), 'a positive number, SI suffixes allowed (48k, 2.4M; M, not m)');
  const out = path.join(dv.tempRoot(base), dv.safeName('x'));
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(dv.tempRoot(base)).mode & 0o777, 0o700, 'the folder is private');
  const open = stub.log.commands.find((c) => c[0] === 'vscode.openWith');
  assert.strictEqual(open[1].fsPath, `${out}.sigmf-meta`);
  assert.strictEqual(open[2], 'rftoolbench.iqViewer');
  assert.match(stub.log.info[0], /x at 2,400,000 sps, centred on 433,920,000 Hz \(from fc\)/);
  assert.strictEqual(context.workspaceState.get('rftoolbench.debugRate:x'), 2.4e6);
  const first = Buffer.from(fs.readFileSync(`${out}.sigmf-data`));
  // the program stops again (another frame: other data): rewritten in place
  sess.top = 3;
  viewer.trackerFactory().createDebugAdapterTracker(sess).onDidSendMessage({ type: 'event', event: 'stopped', body: { threadId: 1 } });
  for (let i = 0; i < 100 && fs.readFileSync(`${out}.sigmf-data`).equals(first); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.readFileSync(`${out}.sigmf-data`).equals(first), 'updated at the stop');
  assert.ok(sess.requests.some((r) => r.cmd === 'stackTrace' && r.args.threadId === 1));
  // other events, other sessions' types: ignored
  assert.strictEqual(viewer.trackerFactory().createDebugAdapterTracker({ type: 'cppdbg' }), undefined);
  // the session ends: no more updates, its files go
  viewer.onTerminated(sess);
  assert.ok(!fs.existsSync(`${out}.sigmf-data`) && !fs.existsSync(`${out}.sigmf-meta`));
  await viewer.onStopped(sess, 1);
  assert.ok(!fs.existsSync(`${out}.sigmf-data`));
  // dispose: the folder goes
  fs.mkdirSync(dv.tempRoot(base), { recursive: true });
  viewer.dispose();
  assert.ok(!fs.existsSync(dv.tempRoot(base)));
});

test('the command: a remembered rate wins; errors for other types, no session, other debuggers, a program elsewhere', { skip }, async (t) => {
  const sess = session();
  const { stub, viewer, context } = harness(t, sess);
  await context.workspaceState.update('rftoolbench.debugRate:x', 1e6);
  let offered;
  stub.vscode.window.showInputBox = async (o) => { offered = o; return undefined; }; // cancelled
  await viewer.view('x');
  assert.strictEqual(offered.value, '1000000');
  assert.doesNotMatch(offered.prompt, /from the variable/);
  assert.ok(!stub.log.commands.length, 'cancelled: nothing opened');
  await viewer.view('real');
  assert.match(stub.log.error.pop(), /RF Toolbench: real: a float32 array of shape \(1000,\)/);
  await viewer.view('nope');
  assert.match(stub.log.error.pop(), /could not evaluate nope: NameError/);
  await viewer.viewVariable({ variable: { name: 'x' } });
  assert.match(stub.log.error.pop(), /gives no expression for this variable/);
  // a program in a container: it says it wrote the file, but this window cannot see it
  const remote = { ...sess, customRequest: async (cmd) => (cmd === 'evaluate' ? { result: `'${Buffer.from(JSON.stringify({ kind: 'complex', samples: 10, dtype: 'complex64', shape: [10], rate: null, centre: null })).toString('base64')}'` } : null) };
  stub.vscode.debug.activeStackItem = { session: remote, frameId: 1 };
  stub.vscode.window.showInputBox = async () => '1M';
  await viewer.view('x');
  assert.match(stub.log.error.pop(), /where this window cannot see it \(is it running in a container or on another machine\?\)/);
  stub.vscode.debug.activeStackItem = { session: { ...sess, type: 'cppdbg' }, frameId: 1 };
  await viewer.view('x');
  assert.match(stub.log.error.pop(), /works in Python \(debugpy\) sessions; this one is "cppdbg"/);
  stub.vscode.debug.activeStackItem = undefined; stub.vscode.debug.activeDebugSession = undefined;
  await viewer.view('x');
  assert.match(stub.log.error.pop(), /start debugging a Python program/);
  stub.vscode.debug.activeDebugSession = sess;
  await viewer.view('x');
  assert.match(stub.log.error.pop(), /pause the program/);
});

test('folders of windows that have gone are removed; this window\'s and live ones stay', () => {
  const base = tmpdir();
  for (const pid of [process.pid, 999999901, 999999902]) fs.mkdirSync(path.join(base, `rftoolbench-debug-${pid}`));
  fs.mkdirSync(path.join(base, 'unrelated'));
  const removed = dv.cleanStale(base, (pid) => pid === 999999902);
  assert.strictEqual(removed, 1);
  assert.deepStrictEqual(fs.readdirSync(base).sort(), [`rftoolbench-debug-${process.pid}`, 'rftoolbench-debug-999999902', 'unrelated'].sort());
});

test('the folder: made private, and refused when someone else could have made it; files never written through a planted link', { skip }, async (t) => {
  if (process.platform === 'win32') return;
  const base = tmpdir(), dir = path.join(base, 'p');
  dv.ensurePrivateDir(dir);
  assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
  dv.ensurePrivateDir(dir); // already there and private: fine
  fs.chmodSync(dir, 0o777);
  assert.throws(() => dv.ensurePrivateDir(dir), /not private to you/);
  const elsewhere = path.join(base, 'elsewhere'), link = path.join(base, 'l');
  fs.mkdirSync(elsewhere, { mode: 0o700 });
  fs.symlinkSync(elsewhere, link);
  assert.throws(() => dv.ensurePrivateDir(link), /not a folder/);
  // the program writes new temporary files (never an existing name), so a link planted where one used to go is left alone
  const out = path.join(base, 'safe');
  fs.mkdirSync(out, { mode: 0o700 });
  const victim = path.join(base, 'victim.txt');
  fs.writeFileSync(victim, 'keep');
  for (const ext of ['.sigmf-data.tmp', '.sigmf-meta.tmp']) fs.symlinkSync(victim, path.join(out, `w${ext}`));
  const r = await evaluate(session(), 'x', 'write', { out: path.join(out, 'w'), rate: 1e3, centre: null });
  assert.strictEqual(r.error, undefined, r.error);
  assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'keep');
  assert.strictEqual(fs.statSync(path.join(out, 'w.sigmf-data')).size, 8000);
  assert.deepStrictEqual(fs.readdirSync(out).filter((n) => n.startsWith('.rftb-')), [], 'no temporary files left');
});

test('a session begun before the extension was active (no tracker): updates at each stop from the focused frame', { skip }, async (t) => {
  const sess = session();
  const { stub, viewer, base } = harness(t, sess);
  stub.vscode.window.showInputBox = async (o) => o.value;
  stub.answers.info.push('Update at each stop');
  await viewer.view('x');
  const out = path.join(dv.tempRoot(base), dv.safeName('x'));
  const first = fs.readFileSync(`${out}.sigmf-data`);
  sess.top = 4;
  viewer.onStackItem({ session: sess, threadId: 1, frameId: 4 });
  for (let i = 0; i < 100 && fs.readFileSync(`${out}.sigmf-data`).equals(first); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.readFileSync(`${out}.sigmf-data`).equals(first), 'updated');
  // the next stop reuses the frame id (debugpy does): still rewritten
  const second = fs.readFileSync(`${out}.sigmf-data`);
  sess.top = 6;
  viewer.onStackItem({ session: sess, threadId: 1, frameId: 4 });
  for (let i = 0; i < 100 && fs.readFileSync(`${out}.sigmf-data`).equals(second); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.readFileSync(`${out}.sigmf-data`).equals(second), 'updated again at a stop with the same frame id');
  // a tracked session: its 'stopped' events do it, the focused frame does not (no double writes)
  viewer.trackerFactory().createDebugAdapterTracker(sess);
  const n = sess.requests.length;
  viewer.onStackItem({ session: sess, threadId: 1, frameId: 5 });
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(sess.requests.length, n);
});

test('the package: activated by Python debug sessions (so their stops are seen); the editor entry only while paused', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  for (const t of ['debugpy', 'python']) assert.ok(pkg.activationEvents.includes(`onDebugAdapterProtocolTracker:${t}`), t);
  const ed = pkg.contributes.menus['editor/context'].find((m) => m.command === 'rftoolbench.viewDebugExpression');
  assert.match(ed.when, /debugState == 'stopped'/);
});
