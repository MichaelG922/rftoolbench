'use strict';
// Show Another Array of the .npz: an open viewer switches to another array in place (its own metadata, markers and view).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tmpdir, npy, zip } = require('./fixtures');

test('Show Another Array: the viewer switches in place, with that array\'s metadata and marks; dismissing changes nothing', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
  const { IqEditorProvider } = require('../src/editor');
  const { Pool } = require('../src/dsp/pool');
  const pool = new Pool(1);
  const ws = stubs.memento();
  const provider = new IqEditorProvider({ workspaceState: ws, globalState: stubs.memento(), extensionUri: stub.vscode.Uri.file('/ext') }, pool);
  t.after(() => { provider.dispose(); pool.dispose(); uninstall(); });
  const dir = tmpdir(), file = path.join(dir, 'cap.npz'), N = 4096;
  const tone = (f) => Float32Array.from({ length: 2 * N }, (_, k) => (k & 1 ? Math.sin : Math.cos)((2 * Math.PI * f * (k >> 1)) / N));
  fs.writeFileSync(file, zip({ 'first.npy': npy('<c8', [N], tone(100)), 'second.npy': npy('<c8', [2 * N], new Float32Array(4 * N)), 'fs.npy': npy('<f8', [], Float64Array.of(1e6)) }));
  // a sidecar for the second array alone: its own centre
  fs.writeFileSync(path.join(dir, 'cap.npz.second.meta.json'), JSON.stringify({ sample_rate_hz: 250e3, center_frequency_hz: 433.92e6 }));
  // opening asks which array: the first
  stub.answers.quickPick.push((items) => items.find((i) => i.label === 'first'));
  const document = await provider.openCustomDocument(stub.vscode.Uri.file(file));
  assert.strictEqual(document.desc.member, 'first');
  assert.match(document.desc.notes.join(' '), /Show Another Array/);
  const panel = stub.vscode.window.createWebviewPanel('rftoolbench.iqViewer', 'x');
  panel.active = true; panel.onDidChangeViewState = () => ({ dispose() {} });
  await provider.resolveCustomEditor(document, panel);
  const inits = () => panel.posted.filter((m) => m.type === 'init');
  await panel.receive({ type: 'ready' });
  assert.strictEqual(inits().length, 1);
  await panel.receive({ type: 'saveMarks', markers: [{ t: 0.001 }], bands: [] });
  assert.ok(ws.get(`rftoolbench.marks:${document.desc.key}`), 'marks kept for the first array');
  // dismissing the pick: nothing changes
  stub.answers.quickPick.push(undefined);
  await provider.switchArray(document);
  assert.strictEqual(document.desc.member, 'first');
  const asked = stub.log.quickPick[stub.log.quickPick.length - 1];
  assert.deepStrictEqual(asked.items.map((i) => i.label), ['second', 'first'], 'the others first');
  assert.match(asked.items[1].description, /showing/);
  // the view is saved per array (a shadowed helper used to make every saveView throw)
  const before = ws.keys ? ws.keys().length : null;
  await panel.receive({ type: 'saveView', state: { t0: 0, t1: 0.001, f0: -1e5, f1: 1e5 } });
  assert.ok(!panel.posted.some((m) => m.type === 'error'), JSON.stringify(panel.posted.filter((m) => m.type === 'error')));
  void before;
  // the second: the same panel, a new page, that array's own metadata and no marks
  stub.answers.quickPick.push((items) => items.find((i) => i.label === 'second'));
  await provider.switchArray(document);
  // the old page's last save, arriving before the new page is ready, is not stored under the new array
  await panel.receive({ type: 'saveMarks', markers: [{ t: 0.002 }, { t: 0.003 }], bands: [] });
  assert.ok(!ws.get(`rftoolbench.marks:${file}#second`), 'nothing stored for second before its page is ready');
  assert.deepStrictEqual(stub.log.error, []);
  assert.strictEqual(document.desc.member, 'second');
  assert.strictEqual(document.desc.sampleRate, 250e3);
  assert.strictEqual(document.desc.centerFreq, 433.92e6);
  assert.strictEqual(document.sessions.size, 1);
  assert.strictEqual(panel.listenerCount(), 1, 'the old page\'s session no longer listens');
  await panel.receive({ type: 'ready' });
  const init = inits().pop();
  assert.strictEqual(init.info.sampleCount, 2 * N);
  assert.match(init.info.fileName, /:second$/);
  assert.ok(!init.marks || !(init.marks.markers || []).length, 'the first array\'s markers stay with it');
  assert.strictEqual(ws.get(`rftoolbench.npzArray:${file}`), 'second', 'remembered for the next opening');
  // and back: the first array's markers return
  stub.answers.quickPick.push((items) => items.find((i) => i.label === 'first'));
  await provider.switchArray(document);
  await panel.receive({ type: 'ready' });
  const back = inits().pop();
  assert.strictEqual(back.info.sampleCount, N);
  assert.strictEqual(back.marks && back.marks.markers.length, 1);
  // closing after switches: one clean-up, the document let go
  panel.dispose();
  assert.strictEqual(document.sessions.size, 0);
  assert.ok(!provider.documents.has(document));
  // an .npz with one array, or no viewer: said, nothing asked
  const n = stub.log.quickPick.length;
  await provider.switchArray(null);
  assert.match(stub.log.warn.pop(), /open a recording/);
  const single = path.join(dir, 'one.npz');
  fs.writeFileSync(single, zip({ 'iq.npy': npy('<c8', [N], tone(5)) }));
  await provider.switchArray({ uri: stub.vscode.Uri.file(single), desc: require('../src/iq/formats').describe(single, { sampleRate: 1e6 }), sessions: new Set() });
  assert.match(stub.log.info.pop(), /no other IQ array/);
  assert.strictEqual(stub.log.quickPick.length, n);
});
