'use strict';
// Run tool's ${output} and "rerun on save": the runner module, then the whole flow through src/editor.js with a stand-in vscode
// module (test/vscode-stub.js) whose terminal really runs the command.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { outputPath, prepareOutput, SaveBinding } = require('../src/runner');
const { describe } = require('../src/iq/formats');
const { tmpdir, tones, encode } = require('./fixtures');
const stubs = require('./vscode-stub');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('outputPath and prepareOutput: a raw output gets a sidecar with the box rate and centre, others none', () => {
  const dir = tmpdir();
  assert.strictEqual(outputPath(dir, { name: 't' }), path.join(dir, 'output.cf32'));
  assert.strictEqual(outputPath(dir, { output: 'npy' }), path.join(dir, 'output.npy'));
  const out = outputPath(dir, { output: 'cs16' });
  const side = prepareOutput(out, { sample_rate_hz: 25e3 }, { frequency_hz: 433.92e6 });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(side, 'utf8')), { sample_rate_hz: 25e3, center_frequency_hz: 433.92e6 });
  fs.writeFileSync(out, encode(tones(100, 25e3, [{ f: 1e3, amp: 0.5 }]), 'ci16_le'));
  const d = describe(out);
  assert.strictEqual(d.sampleRate, 25e3);
  assert.strictEqual(d.centerFreq, 433.92e6);
  fs.writeFileSync(side, JSON.stringify({ sample_rate_hz: 5e3 }));
  prepareOutput(out, { sample_rate_hz: 25e3 }, { frequency_hz: 1 });
  assert.strictEqual(JSON.parse(fs.readFileSync(side, 'utf8')).sample_rate_hz, 5e3, 'a sidecar the tool wrote is kept');
  assert.strictEqual(prepareOutput(outputPath(dir, { output: 'npy' }), { sample_rate_hz: 1 }, { frequency_hz: 1 }), null);
  assert.strictEqual(prepareOutput(outputPath(dir, { output: 'sigmf-meta' }), { sample_rate_hz: 1 }, { frequency_hz: 1 }), null);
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
