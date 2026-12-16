'use strict';
// Ground truth and detector scoring (src/score.js): matching at the overlap threshold exactly, one to one, totals that add up;
// labels written into a .sigmf-meta by insertion only (everything else byte for byte), or a truth file; the session, the
// editor's Add to truth, and `rftoolbench score` for CI.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const score = require('../src/score');
const { describe } = require('../src/iq/formats');
const { tmpdir, tones, encode } = require('./fixtures');

const box = (id, t0, t1, f0, f1) => ({ id, t0, t1, f0, f1 });
const totals = (r) => {
  assert.strictEqual(r.hits + r.misses, r.truth, 'every truth box is a hit or a miss');
  assert.strictEqual(r.hits + r.false_alarms, r.detections, 'every detection is a hit or a false alarm');
  assert.strictEqual(r.matches.length, r.hits);
};

test('iou of constructed boxes', () => {
  assert.strictEqual(score.iou(box('a', 0, 2, 0, 1), box('b', 0, 1, 0, 1)), 0.5);
  assert.strictEqual(score.iou(box('a', 0, 2, 0, 1), box('b', 1, 3, 0, 1)), 1 / 3);
  assert.strictEqual(score.iou(box('a', 0, 1, 0, 1), box('b', 0.25, 0.75, 0.25, 0.75)), 0.25);
  assert.strictEqual(score.iou(box('a', 0, 1, 0, 1), box('b', 1, 2, 0, 1)), 0, 'touching edges do not overlap');
  assert.strictEqual(score.iou(box('a', 0, 1, 0, 1), box('b', 0.5, 0.5, 0, 1)), 0, 'zero duration');
  assert.strictEqual(score.iou(box('a', 0, 1, 100e6, 100.1e6), box('b', 0, 1, 100e6, 100.1e6)), 1);
});

test('the threshold is followed exactly: an overlap equal to it matches, just under it does not', () => {
  const truth = [box('T', 0, 2, 0, 1)], half = [box('D', 0, 1, 0, 1)]; // IoU exactly 0.5
  let r = score.score(truth, half, { threshold: 0.5 });
  assert.deepStrictEqual([r.hits, r.misses, r.false_alarms], [1, 0, 0]);
  r = score.score(truth, half, { threshold: 0.5 + Number.EPSILON });
  assert.deepStrictEqual([r.hits, r.misses, r.false_alarms, r.missed, r.false], [0, 1, 1, ['T'], ['D']]);
  totals(r);
  // a third: matches at 1/3, not at 0.34
  const third = [box('D', 1, 3, 0, 1)];
  assert.strictEqual(score.score(truth, third, { threshold: 1 / 3 }).hits, 1);
  assert.strictEqual(score.score(truth, third, { threshold: 0.34 }).hits, 0);
  assert.throws(() => score.score(truth, half, { threshold: 0 }), /above 0 and at most 1/);
  assert.throws(() => score.score(truth, half, { threshold: 1.5 }), /above 0 and at most 1/);
});

test('one to one, best overlap first; totals add up; precision, recall, errors', () => {
  const truth = [box('T1', 0, 1, 0, 10), box('T2', 2, 3, 0, 10), box('T3', 5, 6, 0, 10)];
  const det = [
    box('d1', 0, 1, 0, 8), // T1, IoU 0.8
    box('d2', 0, 1, 0, 10), // T1, IoU 1: takes it, d1 becomes a false alarm
    box('d3', 2.1, 3.1, 1, 11), // T2
    box('d4', 9, 10, 0, 10), // nothing
  ];
  const r = score.score(truth, det, { threshold: 0.5 });
  totals(r);
  assert.deepStrictEqual(r.matches.map((m) => [m.truth, m.detection]), [['T1', 'd2'], ['T2', 'd3']]);
  assert.deepStrictEqual(r.missed, ['T3']);
  assert.deepStrictEqual(r.false.sort(), ['d1', 'd4']);
  assert.strictEqual(r.precision, 2 / 4);
  assert.strictEqual(r.recall, 2 / 3);
  assert.ok(Math.abs(r.f1 - (2 * 0.5 * (2 / 3)) / (0.5 + 2 / 3)) < 1e-12);
  const m = r.matches[1];
  assert.ok(Math.abs(m.start_error_s - 0.1) < 1e-12 && Math.abs(m.end_error_s - 0.1) < 1e-12 && m.centre_error_hz === 1 && m.bandwidth_error_hz === 0);
  assert.ok(Math.abs(r.errors.start_s.mean - 0.05) < 1e-12 && Math.abs(r.errors.start_s.max_abs - 0.1) < 1e-12);
  // a detection overlapping two truth boxes counts once; empty sides
  const wide = score.score([box('A', 0, 1, 0, 1), box('B', 0, 1, 1, 2)], [box('w', 0, 1, 0, 2)], { threshold: 0.5 });
  totals(wide);
  assert.deepStrictEqual([wide.hits, wide.misses, wide.matches[0].truth], [1, 1, 'A'], 'ties go to the earlier truth box');
  const none = score.score([box('A', 0, 1, 0, 1)], []);
  assert.deepStrictEqual([none.precision, none.recall, none.f1, none.errors.start_s], [null, 0, null, null]);
  assert.strictEqual(score.score([], [box('x', 0, 1, 0, 1)]).recall, null);
});

test('many random boxes: totals add up, every match is at or over the threshold, no box used twice', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const make = (p, n) => Array.from({ length: n }, (_, i) => { const t = rnd() * 10, f = rnd() * 1e6; return box(`${p}${i}`, t, t + 0.05 + rnd(), f, f + 1e3 + rnd() * 1e5); });
  for (const th of [0.1, 0.3, 0.5, 0.9]) {
    const truth = make('t', 60), det = make('d', 80), r = score.score(truth, det, { threshold: th });
    totals(r);
    const byId = (list) => new Map(list.map((b) => [b.id, b]));
    const T = byId(truth), D = byId(det);
    for (const m of r.matches) assert.ok(score.iou(T.get(m.truth), D.get(m.detection)) >= th);
    assert.strictEqual(new Set(r.matches.map((m) => m.truth)).size, r.hits);
    assert.strictEqual(new Set(r.matches.map((m) => m.detection)).size, r.hits);
  }
});

// ---------------------------------------------------------------- writing labels

/** The original text is the new text with one inserted run taken out: a common prefix and suffix that cover it all. */
function onlyInserted(before, after) {
  let p = 0;
  while (p < before.length && before[p] === after[p]) p++;
  let q = 0;
  while (q < before.length - p && before[before.length - 1 - q] === after[after.length - 1 - q]) q++;
  return p + q === before.length;
}

const SAMPLES = {
  empty: '{\n  "global": {"core:datatype": "cf32_le", "core:sample_rate": 1e6},\n  "captures": [],\n  "annotations": []\n}\n',
  none: '{"global":{"core:datatype":"cf32_le","core:sample_rate":1E6,"core:description":"the \\"annotations\\": [ ] key, in a string"},"captures":[{"core:sample_start":0}]}',
  items: '{\n\t"global": {\n\t\t"core:datatype": "ci16_le",\n\t\t"core:sample_rate": 2000000.0,\n\t\t"x:list": [1, [2, 3]]\n\t},\n\t"captures": [ { "core:sample_start": 0, "core:frequency": 1.0e8 } ],\n\t"annotations": [\n\t\t{ "core:sample_start": 10, "core:label": "ü ] }" }\n\t],\n\t"x:after": {"annotations": []}\n}\n',
  compact: '{"global":{"core:datatype":"cf32_le"},"annotations":[{"core:sample_start":1}],"captures":[]}',
  oneline: '{ "global": {}, "annotations": [] }',
};

test('Add to truth into a .sigmf-meta: only text inserted, the JSON gains exactly the annotations', () => {
  const dir = tmpdir();
  for (const [name, text] of Object.entries(SAMPLES)) {
    const p = path.join(dir, `${name}.sigmf-meta`);
    fs.writeFileSync(p, text);
    const anns = score.appendAnnotations(p, [box('x', 0.25, 0.5, 100.01e6, 100.02e6), { ...box('y', 0.75, 0.8, 99e6, 99.5e6), label: 'burst' }], { sampleRate: 1e6 });
    const out = fs.readFileSync(p, 'utf8');
    assert.ok(onlyInserted(text, out), `${name}: only inserted\n${out}`);
    const old = JSON.parse(text), now = JSON.parse(out);
    assert.deepStrictEqual(now.annotations, [...(old.annotations || []), ...anns], name);
    delete now.annotations; delete old.annotations;
    assert.deepStrictEqual(now, old, `${name}: the rest unchanged`);
    assert.deepStrictEqual(anns[0], {
      'core:sample_start': 250000, 'core:sample_count': 250000, 'core:freq_lower_edge': 100.01e6, 'core:freq_upper_edge': 100.02e6,
      'core:label': 'truth', 'core:comment': 'ground truth (RF Toolbench)',
    });
    assert.strictEqual(anns[1]['core:label'], 'burst');
    // and again: appends after what it added
    score.appendAnnotations(p, [box('z', 0, 0.1, 1, 2)], { sampleRate: 1e6 });
    assert.strictEqual(JSON.parse(fs.readFileSync(p, 'utf8')).annotations.length, (JSON.parse(text).annotations || []).length + 3, name);
  }
  // a file that is not JSON is left alone
  const bad = path.join(dir, 'bad.sigmf-meta');
  fs.writeFileSync(bad, '{"global": ');
  assert.throws(() => score.appendAnnotations(bad, [box('x', 0, 1, 0, 1)], { sampleRate: 1 }));
  assert.strictEqual(fs.readFileSync(bad, 'utf8'), '{"global": ');
});

test('truth file: made, appended with new ids, read before the annotations', () => {
  const dir = tmpdir(), data = path.join(dir, 'cap.cf32');
  fs.writeFileSync(data, encode(tones(1000, 1e3, [{ f: 10, amp: 0.5 }]), 'cf32_le'));
  fs.writeFileSync(path.join(dir, 'cap.sigmf-meta'), JSON.stringify({
    global: { 'core:datatype': 'cf32_le', 'core:sample_rate': 1000 }, captures: [{ 'core:sample_start': 0, 'core:frequency': 0 }],
    annotations: [{ 'core:sample_start': 100, 'core:sample_count': 200, 'core:freq_lower_edge': -50, 'core:freq_upper_edge': 50, 'core:label': 'a' }, { 'core:sample_start': 5, 'core:label': 'a point' }],
  }));
  fs.renameSync(data, path.join(dir, 'cap.sigmf-data'));
  const d = describe(path.join(dir, 'cap.sigmf-meta'));
  let t = score.loadTruth(d);
  assert.strictEqual(t.source, 'annotations');
  assert.deepStrictEqual(t.boxes, [{ id: 'a1', t0: 0.1, t1: 0.3, f0: -50, f1: 50, label: 'a' }], 'boxes only: the point is not one');
  const file = score.truthPath(d);
  assert.strictEqual(path.basename(file), 'cap.truth.json');
  assert.deepStrictEqual(score.appendTruthFile(file, [box('', 0, 0.1, 10, 20)], 'cap.sigmf-data'), ['t1']);
  assert.deepStrictEqual(score.appendTruthFile(file, [box('', 0.2, 0.4, 10, 20), box('', 0.5, 0.6, 10, 20)], 'cap.sigmf-data'), ['t2', 't3']);
  t = score.loadTruth(d);
  assert.strictEqual(t.source, 'file');
  assert.deepStrictEqual(t.boxes.map((b) => b.id), ['t1', 't2', 't3']);
  assert.deepStrictEqual(t.boxes[1], { id: 't2', f0: 10, f1: 20, t0: 0.2, t1: 0.4 });
});

// ---------------------------------------------------------------- session, editor, CLI

/** A SigMF recording with three truth annotations, and a detector's candidates: one hit, one shifted (IoU 1/3), one false. */
function scene() {
  const dir = tmpdir(), stem = path.join(dir, 'det');
  fs.writeFileSync(`${stem}.sigmf-data`, encode(tones(20000, 10e3, [{ f: 1e3, amp: 0.5 }]), 'cf32_le'));
  const ann = (t0, t1, f0, f1) => ({ 'core:sample_start': t0 * 1e4, 'core:sample_count': (t1 - t0) * 1e4, 'core:freq_lower_edge': 100e6 + f0, 'core:freq_upper_edge': 100e6 + f1 });
  fs.writeFileSync(`${stem}.sigmf-meta`, JSON.stringify({
    global: { 'core:datatype': 'cf32_le', 'core:sample_rate': 1e4 }, captures: [{ 'core:sample_start': 0, 'core:frequency': 100e6 }],
    annotations: [ann(0.1, 0.3, 0, 1000), ann(0.5, 0.7, 0, 1000), ann(1.0, 1.2, -2000, -1000)],
  }, null, 2));
  const cand = path.join(dir, 'detector_out.json');
  fs.writeFileSync(cand, JSON.stringify({ candidates: [
    { id: 'c1', frequency_hz: 100e6 + 500, bandwidth_hz: 1000, start_time_s: 0.1, end_time_s: 0.3 },
    { id: 'c2', frequency_hz: 100e6 + 500, bandwidth_hz: 1000, start_time_s: 0.6, end_time_s: 0.8 },
    { id: 'c3', frequency_hz: 100e6 + 4000, bandwidth_hz: 1000, start_time_s: 1.5, end_time_s: 1.6 },
  ] }));
  return { dir, meta: `${stem}.sigmf-meta`, cand };
}

test('session: Score posts the result for the overlay; errors without candidates or truth', async (t) => {
  const { ViewerSession } = require('../src/session');
  const { Pool } = require('../src/dsp/pool');
  const { meta, cand, dir } = scene();
  const pool = new Pool(1), posted = [];
  let desc = describe(meta);
  const s = new ViewerSession(pool, () => desc, (m) => posted.push(m), { fileName: 'det', maxFft: () => 65536, settings: () => ({}), handlers: {} });
  t.after(() => { s.dispose(); pool.dispose(); });
  await s.handle({ type: 'score', threshold: 0.5 });
  assert.match(posted.pop().error, /load a candidates file/);
  s.showCandidates(cand);
  await s.handle({ type: 'score', threshold: 0.5 });
  let r = posted.pop();
  assert.strictEqual(r.truthSource, 'annotations');
  assert.deepStrictEqual([r.result.hits, r.result.misses, r.result.false_alarms], [1, 2, 2]);
  assert.deepStrictEqual(r.result.matches.map((m) => [m.truth, m.detection]), [['a1', 'c1']]);
  assert.strictEqual(r.truth.length, 3);
  assert.strictEqual(s.lastScore.recording, 'det.sigmf-data');
  await s.handle({ type: 'score', threshold: 0.33 }); // c2 overlaps a2 by a third (a hair under it in floating point)
  r = posted.pop();
  assert.deepStrictEqual([r.result.hits, r.result.misses, r.result.false_alarms], [2, 1, 1]);
  // no truth at all
  const bare = path.join(dir, 'bare.cf32');
  fs.writeFileSync(bare, encode(tones(1000, 1e3, [{ f: 1, amp: 0.1 }]), 'cf32_le'));
  fs.writeFileSync(`${bare}.meta.json`, JSON.stringify({ sample_rate_hz: 1e3 }));
  desc = describe(bare);
  await s.handle({ type: 'score', threshold: 0.5 });
  assert.match(posted.pop().error, /no ground truth: label boxes with Add to truth .*bare\.cf32\.truth\.json/);
  // ready: the truth file's boxes are posted (none here)
  await s.handle({ type: 'ready' });
  assert.deepStrictEqual(posted.filter((m) => m.type === 'truth').pop().boxes, []);
});

test('editor: Add to truth asks once where labels go; SigMF reloads with the annotation; a truth file otherwise; Save score', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  for (const k of Object.keys(require.cache)) if (k.includes(`${path.sep}src${path.sep}`)) delete require.cache[k];
  const { IqEditorProvider } = require('../src/editor');
  const { Pool } = require('../src/dsp/pool');
  const { describe: describe2 } = require('../src/iq/formats');
  const pool = new Pool(1);
  const provider = new IqEditorProvider({ workspaceState: stubs.memento(), globalState: stubs.memento(), extensionUri: stub.vscode.Uri.file('/ext') }, pool);
  t.after(() => { pool.dispose(); uninstall(); });
  const { meta, cand, dir } = scene();
  const document = { uri: stub.vscode.Uri.file(meta), desc: describe2(meta), sessions: new Set() };
  const panel = stub.vscode.window.createWebviewPanel('rftoolbench.iqViewer', 'x');
  panel.active = true; panel.onDidChangeViewState = () => ({ dispose() {} });
  provider.showViewer(document, panel);
  t.after(() => panel.dispose());
  const before = fs.readFileSync(meta, 'utf8');
  stub.answers.quickPick.push((items) => items.find((i) => i.dest === 'sigmf'));
  await panel.receive({ type: 'addTruth', boxes: [box('', 1.5, 1.6, 100.0035e6, 100.0045e6)] });
  assert.deepStrictEqual(stub.log.error, []);
  const after = fs.readFileSync(meta, 'utf8');
  assert.ok(onlyInserted(before, after));
  assert.strictEqual(document.desc.annotations.length, 4, 'reloaded with the new annotation');
  assert.ok(panel.posted.some((m) => m.type === 'reload'));
  // asked once: the second goes straight in
  await panel.receive({ type: 'addTruth', boxes: [box('', 1.7, 1.8, 100e6, 100.001e6)] });
  assert.strictEqual(stub.log.quickPick.length, 1);
  assert.strictEqual(JSON.parse(fs.readFileSync(meta, 'utf8')).annotations.length, 5);
  // the score now finds c3 (labelled just now)
  await panel.receive({ type: 'pickCandidates' }).catch(() => {});
  const session = [...document.sessions][0];
  session.showCandidates(cand);
  await panel.receive({ type: 'score', threshold: 0.5 });
  const r = panel.posted.filter((m) => m.type === 'scoreResult').pop();
  assert.deepStrictEqual([r.result.hits, r.result.truth], [2, 5]);
  // Save score
  const out = path.join(dir, 'det.score.json');
  stub.vscode.window.showSaveDialog = async (opts) => { assert.strictEqual(path.basename(opts.defaultUri.fsPath), 'det.score.json'); return stub.vscode.Uri.file(out); };
  await panel.receive({ type: 'saveScore' });
  const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepStrictEqual([saved.hits, saved.truth, saved.truth_source, path.basename(saved.candidates_file), path.basename(saved.truth_file)], [2, 5, 'annotations', 'detector_out.json', 'det.sigmf-meta']);
  // a raw recording: always the truth file, nothing asked
  const raw = path.join(dir, 'raw.cf32');
  fs.writeFileSync(raw, encode(tones(1000, 1e3, [{ f: 1, amp: 0.1 }]), 'cf32_le'));
  fs.writeFileSync(`${raw}.meta.json`, JSON.stringify({ sample_rate_hz: 1e3 }));
  const doc2 = { uri: stub.vscode.Uri.file(raw), desc: describe2(raw), sessions: new Set() };
  const panel2 = stub.vscode.window.createWebviewPanel('rftoolbench.iqViewer', 'y');
  panel2.active = true; panel2.onDidChangeViewState = () => ({ dispose() {} });
  provider.showViewer(doc2, panel2);
  t.after(() => panel2.dispose());
  await panel2.receive({ type: 'addTruth', boxes: [box('', 0.1, 0.2, 10, 20)] });
  assert.strictEqual(stub.log.quickPick.length, 1, 'not asked');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'raw.cf32.truth.json'), 'utf8')).candidates.map((c) => c.id), ['t1']);
  assert.deepStrictEqual(panel2.posted.filter((m) => m.type === 'truth').pop().boxes.map((b) => b.id), ['t1']);
});

test('CLI: rftoolbench score prints the score; minimums give exit code 3', () => {
  const { meta, cand, dir } = scene();
  const BIN = path.join(__dirname, '..', 'bin', 'rftoolbench.js');
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { encoding: 'utf8' });
  let r = run('score', meta, '--candidates', cand);
  assert.strictEqual(r.status, 0, r.stderr);
  let j = JSON.parse(r.stdout);
  assert.deepStrictEqual([j.hits, j.misses, j.false_alarms, j.truth, j.truth_source, path.basename(j.truth_file), j.threshold], [1, 2, 2, 3, 'annotations', 'det.sigmf-meta', 0.5]);
  r = run('score', meta, '--candidates', cand, '--threshold', '0.3', '--min-recall', '0.6');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(Math.abs(JSON.parse(r.stdout).recall - 2 / 3) < 1e-12);
  r = run('score', meta, '--candidates', cand, '--min-precision', '0.9', '--min-recall', '0.2');
  assert.strictEqual(r.status, 3);
  j = JSON.parse(r.stdout);
  assert.deepStrictEqual(j.failed, ['precision 0.3333 < 0.9']);
  assert.match(r.stderr, /below the minimum: precision 0\.3333 < 0\.9/);
  // a truth file given on the command line
  const tf = path.join(dir, 'other_truth.json');
  fs.writeFileSync(tf, JSON.stringify([{ id: 'only', frequency_hz: 100e6 + 4000, bandwidth_hz: 1000, start_time_s: 1.5, end_time_s: 1.6 }]));
  j = JSON.parse(run('score', meta, '--candidates', cand, '--truth', tf).stdout);
  assert.deepStrictEqual([j.hits, j.truth, j.matches[0].detection], [1, 1, 'c3']);
  assert.match(run('score', meta).stderr, /needs --candidates/);
  assert.match(run('score', meta, '--candidates', cand, '--min-recall', '2').stderr, /--min-recall: 0 to 1/);
  assert.match(run('score', meta, '--candidates', cand, '--threshold', '0').stderr, /above 0 and at most 1/);
});
