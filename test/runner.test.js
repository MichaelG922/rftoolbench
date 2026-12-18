'use strict';
// Run tool's ${output} and "rerun on save": the runner module, then the whole flow through src/editor.js with a stand-in vscode
// module (test/vscode-stub.js) whose terminal really runs the command.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { outputPath, prepareOutput, outputFiles, SaveBinding, samePath, inside, norm } = require('../src/runner');
const { describe } = require('../src/iq/formats');
const { tmpdir, tones, encode, npy } = require('./fixtures');
const stubs = require('./vscode-stub');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('outputPath and prepareOutput: the output opens with the box rate and centre; a sidecar the tool wrote is kept', () => {
  const dir = tmpdir();
  assert.strictEqual(outputPath(dir, { name: 't' }), path.join(dir, 'output.cf32'));
  assert.strictEqual(outputPath(dir, { output: 'npy' }), path.join(dir, 'output.npy'));
  const out = outputPath(dir, { output: 'cs16' });
  const side = prepareOutput(out, { sample_rate_hz: 25e3 }, { frequency_hz: 433.92e6 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(side, 'utf8')), { sample_rate_hz: 25e3, center_frequency_hz: 433.92e6 });
  fs.writeFileSync(out, encode(tones(100, 25e3, [{ f: 1e3, amp: 0.5 }]), 'ci16_le'));
  let d = describe(out);
  assert.ok(d.sampleRate === 25e3 && d.centerFreq === 433.92e6 && !d.missing.length);
  prepareOutput(out, { sample_rate_hz: 50e3 }, { frequency_hz: 1e8 });
  assert.strictEqual(describe(out).sampleRate, 50e3, 'ours is rewritten each run (the recording may have changed)');
  fs.writeFileSync(side, JSON.stringify({ sample_rate_hz: 5e3 }));
  prepareOutput(out, { sample_rate_hz: 25e3 }, { frequency_hz: 1 });
  assert.strictEqual(JSON.parse(fs.readFileSync(side, 'utf8')).sample_rate_hz, 5e3, 'one the tool wrote is kept');
  // .npy: rate and centre (it would otherwise ask for the rate)
  const n = outputPath(dir, { output: 'npy' });
  prepareOutput(n, { sample_rate_hz: 25e3 }, { frequency_hz: 7e6 });
  fs.writeFileSync(n, npy('<c8', [64], new Float32Array(128)));
  d = describe(n);
  assert.ok(d.sampleRate === 25e3 && d.centerFreq === 7e6 && !d.missing.length, JSON.stringify(d.missing));
  // WAV: the centre only (its header has the rate)
  const w = outputPath(dir, { output: 'wav' });
  prepareOutput(w, { sample_rate_hz: 25e3 }, { frequency_hz: 7e6 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(`${w}.meta.json`, 'utf8')), { center_frequency_hz: 7e6 });
  assert.strictEqual(prepareOutput(outputPath(dir, { output: 'sigmf-meta' }), { sample_rate_hz: 1 }, { frequency_hz: 1 }), null);
  assert.deepStrictEqual(outputFiles(path.join(dir, 'output.sigmf-meta')), [path.join(dir, 'output.sigmf-meta'), path.join(dir, 'output.sigmf-data')]);
});

test('paths compare case-folded on Windows, exactly elsewhere', () => {
  assert.strictEqual(norm('C:\\Users\\x\\AppData\\Local\\Temp\\a', true), norm('c:\\users\\x\\appdata\\local\\temp\\a', true));
  assert.notStrictEqual(norm('/tmp/A', false), norm('/tmp/a', false));
  assert.ok(inside('/tmp/run/output.cf32', '/tmp/run') && !inside('/tmp/run2/x', '/tmp/run') && samePath('/tmp/a/../b', '/tmp/b'));
});

test('SaveBinding: which saves count, debounced to one rerun, never two at once, stopped by dispose', async () => {
  const dir = tmpdir(), script = path.join(dir, 'demod.py');
  let runs = 0, concurrent = 0, most = 0;
  const b = new SaveBinding({ file: script, ignoreDir: path.join(dir, 'out'), debounceMs: 40,
    rerun: async () => { runs++; concurrent++; most = Math.max(most, concurrent); await sleep(120); concurrent--; } });
  assert.ok(b.matches(script) && b.matches(path.join(dir, '.', 'demod.py')));
  assert.ok(!b.matches(path.join(dir, 'other.py')) && !b.matches(null));
  for (let k = 0; k < 5; k++) { b.saved(script); await sleep(10); }
  await sleep(100);
  assert.strictEqual(runs, 1, 'a burst of saves is one rerun');
  b.saved(script); // while the rerun runs: queued, not concurrent
  await sleep(400);
  assert.strictEqual(runs, 2);
  assert.strictEqual(most, 1);
  const any = new SaveBinding({ ignoreDir: path.join(dir, 'out'), rerun: () => {} });
  assert.ok(any.matches(path.join(dir, 'x.c')) && !any.matches(path.join(dir, 'out', 'output.cf32')), 'any file but the tool\'s own');
  b.dispose();
  b.saved(script);
  await sleep(100);
  assert.strictEqual(runs, 2, 'disposed');
  const failing = new SaveBinding({ file: script, debounceMs: 10, rerun: async () => { runs++; throw new Error('tool broke'); } });
  failing.saved(script); await sleep(50); failing.saved(script); await sleep(50);
  assert.strictEqual(runs, 4, 'a failing rerun does not stop the binding');
});

test('editor: Run tool writes ${output}, opens it beside the recording, and reruns on save reusing the extraction', async (t) => {
  const stub = stubs.create();
  const uninstall = stubs.install(stub);
  t.after(uninstall);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k]; // load editor.js against the stub
  const { IqEditorProvider } = require('../src/editor');
  const extract = require('../src/extract');
  const { Pool } = require('../src/dsp/pool');
  const pool = new Pool(1);
  t.after(() => pool.dispose());
  const dir = tmpdir(), rec = path.join(dir, 'rec_100.0000MHz_1Msps.cf32'), script = path.join(dir, 'tool.sh');
  fs.writeFileSync(rec, encode(tones(1 << 16, 1e6, [{ f: 100e3, amp: 0.5 }]), 'cf32_le'));
  fs.writeFileSync(script, '# the code under development\n');
  // the "tool": copies the extracted box to ${output}
  stub.settings.tools = [{ name: 'copy', command: 'cp ${data} ${output}', output: 'cf32' }];
  const provider = new IqEditorProvider({ workspaceState: stubs.memento(), globalState: stubs.memento(), extensionUri: stub.vscode.Uri.file('/ext') }, pool);
  const document = { uri: stub.vscode.Uri.file(rec), desc: describe(rec), sessions: new Set() };
  let extractions = 0;
  const real = extract.runExtraction;
  extract.runExtraction = (...a) => { extractions++; return real(...a); };
  t.after(() => { extract.runExtraction = real; provider.stopRerun(); });
  stub.workspace = stub.vscode.workspace;
  stub.vscode.workspace.textDocuments = [stub.textDocument(script)];
  stub.answers.info.push('Rerun on save');
  stub.answers.quickPick.push((items) => items.find((i) => i.file === path.resolve(script)));
  const candidate = { frequency_hz: 100.1e6, bandwidth_hz: 20e3, start_time_s: 0.01, end_time_s: 0.05 };
  await provider.runTool(document, candidate);
  assert.deepStrictEqual(stub.log.error, []);
  assert.strictEqual(stub.log.sent.length, 1);
  const out = stub.log.sent[0].split(' ').pop();
  assert.ok(fs.existsSync(out), 'the tool wrote ${output}');
  const outDesc = describe(out);
  assert.ok(Math.abs(outDesc.sampleRate - 40e3) < 1e-6 && outDesc.centerFreq === 100.1e6, 'the output opens with the box rate and centre');
  await sleep(1200); // the output watcher settles, then opens it beside
  const open = stub.log.commands.find((c) => c[0] === 'vscode.openWith');
  assert.ok(open && open[1].fsPath === out && open[3].viewColumn === stub.vscode.ViewColumn.Beside, JSON.stringify(stub.log.commands));
  const item = stub.log.status.find((s) => s.visible);
  assert.ok(item && /copy on save/.test(item.text) && item.command === 'rftoolbench.stopRerun');
  stub.save(path.join(dir, 'unrelated.txt'));
  stub.save(script); stub.save(script);
  await sleep(700);
  assert.strictEqual(stub.log.sent.length, 2, 'one rerun for two quick saves of the bound file only');
  assert.strictEqual(extractions, 1, 'the extraction is reused while the recording is unchanged');
  assert.strictEqual(stub.log.terminals.length, 1, 'the same terminal');
  document.desc = describe(rec); // the recording reloaded (auto-reload): a new descriptor
  stub.save(script);
  await sleep(700);
  assert.strictEqual(extractions, 2, 'a changed recording is extracted again');
  provider.stopRerun();
  assert.ok(item.disposed);
  stub.save(script);
  await sleep(600);
  assert.strictEqual(stub.log.sent.length, 3, 'stopped');
});

// ---- regressions found in review ----

/** The editor against the stub, a recording, and a tool; -> {stub, provider, document, rec, dir, extractions()}. */
function harness(t, { tool, autoReload = true } = {}) {
  const stub = stubs.create(), uninstall = stubs.install(stub);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
  const { IqEditorProvider } = require('../src/editor');
  const extract = require('../src/extract');
  const { Pool } = require('../src/dsp/pool');
  const pool = new Pool(1);
  const dir = tmpdir(), rec = path.join(dir, 'rec_100.0000MHz_1Msps.cf32');
  fs.writeFileSync(rec, encode(tones(1 << 16, 1e6, [{ f: 100e3, amp: 0.5 }]), 'cf32_le'));
  stub.settings.tools = [tool];
  stub.settings.autoReload = autoReload;
  const provider = new IqEditorProvider({ workspaceState: stubs.memento(), globalState: stubs.memento(), extensionUri: stub.vscode.Uri.file('/ext') }, pool);
  const document = { uri: stub.vscode.Uri.file(rec), desc: describe(rec), sessions: new Set() };
  let n = 0;
  const real = extract.runExtraction;
  extract.runExtraction = (...a) => { n++; return real(...a); };
  t.after(() => { extract.runExtraction = real; provider.dispose(); pool.dispose(); uninstall(); });
  return { stub, provider, document, rec, dir, extractions: () => n };
}
const BOX = { frequency_hz: 100.1e6, bandwidth_hz: 20e3, start_time_s: 0.01, end_time_s: 0.05 };

test('a SigMF output opens only once both of its files are written', async (t) => {
  const h = harness(t, { tool: { name: 'sigmf', command: 'cp ${meta} ${output}; (sleep 1.5; cp ${data} "$(dirname ${output})/output.sigmf-data") >/dev/null 2>&1 &', output: 'sigmf-meta' } });
  h.stub.answers.info.push(undefined);
  await h.provider.runTool(h.document, BOX);
  await sleep(1300);
  assert.ok(!h.stub.log.commands.some((c) => c[0] === 'vscode.openWith'), 'not before the data file exists');
  await sleep(2200);
  const open = h.stub.log.commands.filter((c) => c[0] === 'vscode.openWith');
  assert.strictEqual(open.length, 1);
  assert.ok(/output\.sigmf-meta$/.test(open[0][1].fsPath));
});

test('a binding survives its temp folder being removed, and notices a rewritten recording without auto-reload', async (t) => {
  const h = harness(t, { tool: { name: 'copy', command: 'cp ${data} ${output}' }, autoReload: false });
  const script = path.join(h.dir, 'tool.py');
  fs.writeFileSync(script, '');
  h.stub.vscode.workspace.textDocuments = [h.stub.textDocument(script)];
  h.stub.answers.info.push('Rerun on save');
  h.stub.answers.quickPick.push((items) => items.find((i) => i.file === path.resolve(script)));
  await h.provider.runTool(h.document, BOX);
  assert.strictEqual(h.extractions(), 1);
  const runDir = path.dirname(h.stub.log.sent[0].split(' ').pop());
  fs.rmSync(runDir, { recursive: true, force: true }); // as tools.cleanTemp does to a folder idle for a day
  h.stub.save(script);
  await sleep(800);
  assert.deepStrictEqual(h.stub.log.error, []);
  assert.strictEqual(h.extractions(), 2, 'extracted again into a recreated folder');
  assert.ok(fs.existsSync(path.join(runDir, 'output.cf32')), 'and the tool ran');
  // the recording is rewritten; nothing reloads it (auto-reload off), yet the rerun must not use the old extraction
  await sleep(20);
  fs.writeFileSync(h.rec, encode(tones(1 << 16, 1e6, [{ f: 120e3, amp: 0.5 }]), 'cf32_le'));
  h.stub.save(script);
  await sleep(800);
  assert.strictEqual(h.extractions(), 3, 'a rewritten recording is extracted again');
  h.stub.save(script);
  await sleep(800);
  assert.strictEqual(h.extractions(), 3, 'an unchanged one is not');
  assert.strictEqual(h.stub.log.sent.length, 4);
  const names = new Set(h.stub.log.sent.map((c) => c.split(' ')[1]));
  assert.strictEqual(names.size, 3, 'each extraction has its own name, so a tool still reading the last is not disturbed');
});

test('a failed first run leaves nothing behind; a placeholder the shell cannot take fails before extracting', async (t) => {
  const h = harness(t, { tool: { name: 'bad', command: 'true ${nope}' } });
  await h.provider.runTool(h.document, BOX);
  assert.ok(/unknown placeholder/.test(h.stub.log.error[0]));
  assert.strictEqual(h.extractions(), 0);
  h.stub.vscode.env.shell = 'C:\\Windows\\System32\\cmd.exe';
  h.stub.settings.tools = [{ name: 'p', command: 'echo ${output}' }];
  const os = require('os'), real = os.tmpdir;
  const odd = fs.mkdtempSync(path.join(real(), '100%-'));
  os.tmpdir = () => odd;
  t.after(() => { os.tmpdir = real; });
  await h.provider.runTool(h.document, BOX);
  assert.ok(/cmd\.exe/.test(h.stub.log.error[1]), h.stub.log.error[1]);
  assert.strictEqual(h.extractions(), 0, 'refused before extracting');
  assert.deepStrictEqual(fs.readdirSync(odd), [], 'its folder removed');
});

// A rerun used to queue behind a tool still running in the terminal (a GUI, a long job): with shell integration it now stops
// it (Ctrl+C, then a new terminal if Ctrl+C does not work), or with rerunStopsRunning off waits for it to end.
for (const mode of ['stops', 'closes', 'waits']) {
  test(`rerun on save while the tool still runs: ${mode === 'stops' ? 'Ctrl+C stops it' : mode === 'closes' ? 'a tool ignoring Ctrl+C has its terminal closed' : 'with rerunStopsRunning off, the rerun waits'}`, async (t) => {
    const command = { stops: 'sleep 20; cp ${data} ${output}', closes: "trap '' INT; sleep 20; cp ${data} ${output}", waits: 'sleep 2.5; cp ${data} ${output}' }[mode];
    const h = harness(t, { tool: { name: 'slow', command } });
    h.stub.shellIntegration = true;
    if (mode === 'waits') h.stub.settings.rerunStopsRunning = false;
    t.after(() => h.stub.log.terminals.forEach((term) => term.dispose()));
    const script = path.join(h.dir, 'tool.py');
    fs.writeFileSync(script, '');
    h.stub.vscode.workspace.textDocuments = [h.stub.textDocument(script)];
    h.stub.answers.info.push('Rerun on save');
    h.stub.answers.quickPick.push((items) => items.find((i) => i.file === path.resolve(script)));
    const t0 = Date.now();
    await h.provider.runTool(h.document, BOX);
    assert.ok(Date.now() - t0 < 5000, 'the first run does not wait for the tool');
    assert.strictEqual(h.stub.log.sent.length, 1);
    await sleep(300);
    h.stub.save(script);
    if (mode === 'stops') {
      await sleep(1200);
      assert.strictEqual(h.stub.log.interrupts, 1);
      assert.strictEqual(h.stub.log.sent.length, 2, 'the rerun started at once');
      assert.strictEqual(h.stub.log.terminals.length, 1, 'in the same terminal');
    } else if (mode === 'closes') {
      await sleep(1200);
      assert.strictEqual(h.stub.log.sent.length, 1, 'waiting for Ctrl+C to work');
      await sleep(3000);
      assert.strictEqual(h.stub.log.interrupts, 1);
      assert.strictEqual(h.stub.log.sent.length, 2, 'then the rerun started');
      assert.strictEqual(h.stub.log.terminals.length, 2, 'in a new terminal');
      assert.ok(h.stub.log.terminals[0].exitStatus, 'the old one closed');
    } else {
      await sleep(700);
      h.stub.save(script); h.stub.save(script); // more saves while it waits: one more run
      await sleep(600);
      assert.strictEqual(h.stub.log.sent.length, 1, 'not while the last still runs');
      assert.ok(!h.stub.log.interrupts, 'and not stopped');
      await sleep(4500);
      assert.strictEqual(h.stub.log.sent.length, 3, 'one rerun after it ended, then one for the saves made meanwhile');
      assert.ok(fs.existsSync(path.join(path.dirname(h.stub.log.sent[0].split(' ').pop()), 'output.cf32')), 'the first run finished');
    }
    assert.deepStrictEqual(h.stub.log.error, []);
  });
}

// From review of f957542: closing a terminal announces no end of the command running in it (VS Code), which left a waiting
// rerun stuck for good (setting off), or cost 3 s (on); a stopped binding still ran its queued rerun; listeners piled up.
test('rerun on save: the user closing the terminal, the binding stopped while waiting, no listeners left over', async (t) => {
  const h = harness(t, { tool: { name: 'slow', command: 'sleep 20; cp ${data} ${output}' } });
  h.stub.shellIntegration = true;
  h.stub.settings.rerunStopsRunning = false;
  t.after(() => h.stub.log.terminals.forEach((term) => term.dispose()));
  const script = path.join(h.dir, 'tool.py');
  fs.writeFileSync(script, '');
  h.stub.vscode.workspace.textDocuments = [h.stub.textDocument(script)];
  h.stub.answers.info.push('Rerun on save');
  h.stub.answers.quickPick.push((items) => items.find((i) => i.file === path.resolve(script)));
  await h.provider.runTool(h.document, BOX);
  h.stub.save(script);
  await sleep(800);
  assert.strictEqual(h.stub.log.sent.length, 1, 'queued behind the running tool');
  h.stub.log.terminals[0].dispose(); // the user closes the terminal
  await sleep(900);
  assert.strictEqual(h.stub.log.sent.length, 2, 'the queued rerun runs, in a new terminal');
  assert.strictEqual(h.stub.log.terminals.length, 2);
  // setting on, terminal closed by the user: the next save starts at once (no Ctrl+C to a closed terminal, no 3 s wait)
  delete h.stub.settings.rerunStopsRunning;
  h.stub.log.terminals[1].dispose();
  const t0 = Date.now();
  h.stub.save(script);
  while (h.stub.log.sent.length < 3 && Date.now() - t0 < 5000) await sleep(50);
  assert.ok(Date.now() - t0 < 1500, `started after ${Date.now() - t0} ms`);
  assert.ok(!h.stub.log.interrupts, 'no Ctrl+C sent');
  // setting off again: a rerun waiting when the binding is stopped does not run
  h.stub.settings.rerunStopsRunning = false;
  h.stub.save(script);
  await sleep(800);
  h.provider.stopRerun();
  await sleep(800);
  const sent = h.stub.log.sent.length;
  h.stub.log.terminals[2].dispose();
  await sleep(1000);
  assert.strictEqual(h.stub.log.sent.length, sent, 'stopped: the queued rerun is dropped');
  assert.deepStrictEqual(h.stub.listening(), { end: 0, close: 0 }, 'every execution\'s listeners are gone');
  assert.deepStrictEqual(h.stub.log.error, []);
});
