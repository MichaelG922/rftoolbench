'use strict';
// Show Filter Response: parsing taps from source text and files, and the measured response against analytic values.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const F = require('../src/dsp/filter');
const { tmpdir, npy } = require('./fixtures');

const same = (got, want, msg) => {
  assert.strictEqual(got.re.length, want[0].length, `${msg}: count`);
  want[0].forEach((v, k) => assert.ok(Math.abs(got.re[k] - v) < 1e-12, `${msg}: re[${k}] ${got.re[k]} != ${v}`));
  if (want[1]) want[1].forEach((v, k) => assert.ok(Math.abs(got.im[k] - v) < 1e-12, `${msg}: im[${k}] ${got.im[k]} != ${v}`));
  else assert.strictEqual(got.im, null, `${msg}: real`);
};

test('parseTaps: Python, NumPy, C, C++, MATLAB and plain lists, scientific notation, complex values', () => {
  same(F.parseTaps('taps = [0.1, -0.25, 3e-2, 1E+1, .5, 7.]  # a list'), [[0.1, -0.25, 0.03, 10, 0.5, 7]], 'python');
  same(F.parseTaps('h = np.array([0.1, 0.2,\n  0.3], dtype=np.float32)'), [[0.1, 0.2, 0.3]], 'np.array');
  same(F.parseTaps('array([ 1.+2.j, -3.-0.j, 4e-3j, 2])'), [[1, -3, 0, 2], [2, -0, 0.004, 0]], 'numpy repr');
  same(F.parseTaps('[complex(1, 2), complex(3,-4)]'), [[1, 3], [2, -4]], 'complex()');
  same(F.parseTaps('static const float h[4] = { 0.1f, -2.5e-1f, /* mid */ .3, 4.0L }; // C'), [[0.1, -0.25, 0.3, 4]], 'C initialiser');
  same(F.parseTaps('float complex h[] = { 1.0f + 2.0f*I, CMPLXF(3, -4), -1.5f*I };'), [[1, 3, 0], [2, -4, -1.5]], 'C99 complex');
  same(F.parseTaps('std::complex<float> h[] = {{1, 2}, {3, -4.5e-1}};'), [[1, 3], [2, -0.45]], 'C++ pairs');
  same(F.parseTaps('std::vector<std::complex<double>> h{std::complex<double>(1, 2), std::complex<double>(0.5, 0)};'), [[1, 0.5], [2, 0]], 'std::complex()');
  same(F.parseTaps('h = [0.1 0.2 ...\n  0.3; -4e-1]; % MATLAB'), [[0.1, 0.2, 0.3, -0.4]], 'MATLAB');
  same(F.parseTaps('h = [1+2i, 3 - 4i];'), [[1, 3], [2, -4]], 'MATLAB complex');
  same(F.parseTaps('0.5\n-0.25\n1e-3\n'), [[0.5, -0.25, 0.001]], 'one per line');
  same(F.parseTaps('0.5, 0.25, 0.125'), [[0.5, 0.25, 0.125]], 'CSV');
  same(F.parseTaps('[[0.5], [0.25]]'), [[0.5, 0.25]], 'a column');
  same(F.parseTaps('[1+0j, 2+0j]'), [[1, 2]], 'complex with zero imaginary parts is real');
});

test('parseTaps: errors say what is wrong', () => {
  assert.throws(() => F.parseTaps('[0.1, foo, 0.3]'), /not a number: "foo/);
  assert.throws(() => F.parseTaps('[0.1, nan]'), /nan/);
  assert.throws(() => F.parseTaps('[]'), /no taps/);
  assert.throws(() => F.parseTaps('[0.1, 0.2'), /unbalanced/);
  assert.throws(() => F.parseTaps('[[1, 2, 3], [4, 5, 6]]'), /2-D/);
  assert.throws(() => F.parseTaps('1e999'), /not finite/);
});

test('readTaps: .npy real and complex, and text files', () => {
  const dir = tmpdir();
  const real = path.join(dir, 'h.npy'), cplx = path.join(dir, 'hc.npy'), txt = path.join(dir, 'h.txt');
  fs.writeFileSync(real, npy('<f8', [3], Float64Array.of(0.25, 0.5, 0.25)));
  fs.writeFileSync(cplx, npy('<c8', [2], Float32Array.of(1, 2, 3, -4)));
  fs.writeFileSync(txt, '0.25\n0.5\n0.25\n');
  same(F.readTaps(real), [[0.25, 0.5, 0.25]], 'real npy');
  same(F.readTaps(cplx), [[1, 3], [2, -4]], 'complex npy');
  same(F.readTaps(txt), [[0.25, 0.5, 0.25]], 'text');
});

test('a moving average: -3 dB edge and first sidelobe match the closed form within 0.1 dB', () => {
  const L = 16, fs = 1e3, taps = { re: new Float64Array(L).fill(1 / L), im: null };
  const H = (f) => { const x = Math.PI * f / fs; return f === 0 ? 0 : 20 * Math.log10(Math.abs(Math.sin(L * x) / (L * Math.sin(x)))); };
  const m = F.measure(taps, F.response(taps, fs));
  assert.ok(Math.abs(m.peak.db) < 1e-9 && Math.abs(m.peak.f) < fs * 1e-6);
  assert.ok(Math.abs(H(m.edges3dB[1]) + 3.0103) < 0.01, `-3 dB edge at ${m.edges3dB[1]}: H = ${H(m.edges3dB[1])}`);
  // the closed form's highest lobe past the first null (fs / L), by dense search
  let best = -Infinity;
  for (let f = fs / L + 1e-6; f <= fs / 2; f += 1e-3) best = Math.max(best, H(f));
  assert.ok(Math.abs(m.stopband[1].attenuation + best) < 0.1, `attenuation ${m.stopband[1].attenuation} vs ${-best}`);
  assert.ok(Math.abs(m.stopband[1].attenuation - 13.15) < 0.2, 'the familiar ~13 dB of a boxcar');
  assert.strictEqual(m.edges3dB[0], null, 'a low-pass has no lower edge');
  assert.ok(m.linearPhase && m.delay === (L - 1) / 2);
});

test('windowed-sinc low-passes: cutoff at -6 dB, -3 dB edge and stopband attenuation within 0.1 dB of the exact response', () => {
  const fs = 1e6, cutoff = 100e3;
  for (const [win, atten] of [['hamming', 53], ['blackman', 74]]) {
    const taps = F.windowedSinc(101, cutoff, fs, win), m = F.measure(taps, F.response(taps, fs));
    const exact = (f) => F.dbAt(taps, f, fs);
    assert.ok(Math.abs(exact(cutoff) - m.peak.db + 6.02) < 0.1, `${win}: -6 dB at the cutoff`);
    assert.ok(Math.abs(exact(m.edges3dB[1]) - m.peak.db + 3.0103) < 0.01, `${win}: -3 dB edge`);
    // exact: the highest lobe of the direct sum past the first null, searched densely
    let fnull = m.edges3dB[1];
    while (exact(fnull + 10) < exact(fnull)) fnull += 10;
    let best = -Infinity;
    for (let f = fnull; f <= fs / 2; f += 25) best = Math.max(best, exact(f));
    const s = m.stopband[1];
    assert.ok(Math.abs(s.attenuation - (m.peak.db - best)) < 0.1, `${win}: attenuation ${s.attenuation} vs ${m.peak.db - best}`);
    assert.ok(Math.abs(s.attenuation - atten) < 2, `${win}: ~${atten} dB`);
    assert.ok(s.edge > m.edges3dB[1] && Math.abs(exact(s.edge) - s.level) < 0.01, `${win}: stopband edge where the response meets the lobe level`);
  }
});

test('complex taps: a frequency-shifted low-pass is asymmetric, measured on both sides', () => {
  const fs = 1e6, shift = 200e3, base = F.windowedSinc(63, 50e3, fs, 'blackman');
  const taps = { re: base.re.map((v, n) => v * Math.cos(2 * Math.PI * shift * n / fs)), im: base.re.map((v, n) => v * Math.sin(2 * Math.PI * shift * n / fs)) };
  const r = F.response(taps, fs), m = F.measure(taps, r);
  assert.ok(r.complex && r.freq[0] === -fs / 2 && r.freq[r.freq.length - 1] < fs / 2);
  assert.ok(Math.abs(m.peak.f - shift) < 20e3, `peak at ${m.peak.f}`);
  assert.ok(m.edges3dB[0] < shift && m.edges3dB[1] > shift && Math.abs((m.edges3dB[0] + m.edges3dB[1]) / 2 - shift) < 1);
  assert.ok(m.stopband[0] && m.stopband[1] && m.stopband[0].attenuation > 70 && m.stopband[1].attenuation > 70);
  assert.ok(m.linearPhase, 'conjugate-symmetric about the centre: still linear phase');
  const gd = r.groupDelay[r.freq.findIndex((f) => f >= shift)];
  assert.ok(Math.abs(gd - 31) < 1e-6, `group delay ${gd}`);
});

test('display: at most maxPoints, normalised to the peak, narrow features kept', () => {
  const taps = F.windowedSinc(1001, 10e3, 1e6, 'hamming'), d = F.display(taps, 1e6, 1000);
  assert.ok(d.freq.length <= 1000 && d.freq.length > 900);
  assert.ok(Math.abs(Math.max(...d.magDb.filter((v) => v !== null))) < 0.05);
  assert.ok(d.measure.stopband[1].attenuation > 50 && d.taps === 1001 && !d.complex);
  JSON.stringify(d); // it is posted to a webview
});

test('isLinearPhase: symmetric, antisymmetric, shifted; not a minimum-phase or random filter', () => {
  assert.ok(F.isLinearPhase({ re: Float64Array.of(1, 2, 1), im: null }));
  assert.ok(F.isLinearPhase({ re: Float64Array.of(1, 0, -1), im: null }));
  assert.ok(!F.isLinearPhase({ re: Float64Array.of(1, 0.5, 0.25), im: null }));
  assert.ok(!F.isLinearPhase({ re: Float64Array.of(1, 2, 1), im: Float64Array.of(0, 0, 1) }));
});

test('the panel: taps from the selection, a sample rate change, and the overlay sent to the recording\'s viewers', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  t.after(uninstall);
  delete require.cache[require.resolve('../src/filterpanel')];
  const { FilterPanel } = require('../src/filterpanel');
  const text = 'import numpy as np\ntaps = [0.25, 0.5, 0.25]\n';
  stub.vscode.window.activeTextEditor = {
    document: { fileName: '/w/lpf.py', getText: (sel) => (sel ? sel.text : text) },
    selection: { isEmpty: false, start: { line: 1 }, text: '[0.25, 0.5, 0.25]' },
  };
  const posted = [];
  const doc = { uri: stub.vscode.Uri.file('/r/rec.cf32'), desc: { sampleRate: 2e6, centerFreq: 100e6 }, sessions: new Set([{ post: (m) => posted.push(m) }]) };
  const provider = { documents: new Set([doc]), active: doc, context: { globalState: stubs.memento() } };
  const fp = new FilterPanel(provider, stub.vscode.Uri.file('/ext'));
  await fp.show();
  const panel = stub.log.panels[0];
  assert.strictEqual(panel.title, 'Filter: lpf.py:2');
  assert.ok(/filter\.js/.test(panel.webview.html) && /Content-Security-Policy/.test(panel.webview.html));
  let r = panel.posted.at(-1);
  assert.strictEqual(r.fs, 2e6, 'the open recording\'s rate by default');
  assert.strictEqual(r.taps, 3);
  assert.deepStrictEqual(r.recordings, [{ id: 0, name: 'rec.cf32', centre: 100e6, rate: 2e6 }]);
  await panel.receive({ type: 'rate', value: '48k' });
  r = panel.posted.at(-1);
  assert.ok(r.fs === 48e3 && Math.abs(r.freq[r.freq.length - 1] - 24e3) < 1e-9);
  assert.strictEqual(provider.context.globalState.get('rftoolbench.filterRate'), 48e3, 'remembered');
  await panel.receive({ type: 'rate', value: 'fast' });
  assert.ok(/not a sample rate/.test(panel.posted.at(-1).message));
  await panel.receive({ type: 'overlay', recording: 0, centre: '100.25M' });
  const ov = posted.at(-1).overlay;
  assert.strictEqual(posted.at(-1).type, 'filterOverlay');
  assert.ok(Math.abs(ov.f[0] - (100.25e6 - 1e6)) < 1e-3 && Math.abs(ov.f.at(-1) - (100.25e6 + 1e6)) < 1e-3, 'both sides of a real filter, at the recording rate');
  const k = ov.db.indexOf(Math.max(...ov.db));
  assert.ok(Math.abs(ov.f[k] - 100.25e6) < 1e3 && Math.abs(ov.db[k]) < 1e-9, 'peak at the centre, 0 dB');
  await panel.receive({ type: 'clearOverlay', recording: 0 });
  assert.strictEqual(posted.at(-1).overlay, null);
  // the whole document when nothing is selected and it parses; else an input box
  stub.vscode.window.activeTextEditor = { document: { fileName: '/w/h.txt', getText: () => '1\n2\n1\n' }, selection: { isEmpty: true } };
  await fp.show();
  assert.strictEqual(panel.title, 'Filter: h.txt');
  stub.vscode.window.activeTextEditor = { document: { fileName: '/w/main.c', getText: () => 'int main(void) { return 0; }' }, selection: { isEmpty: true } };
  stub.answers.input.push('{1, -1}');
  await fp.show();
  assert.strictEqual(panel.title, 'Filter: pasted taps');
  stub.answers.input.push(undefined);
  await fp.show();
  assert.strictEqual(panel.title, 'Filter: pasted taps', 'cancelled: unchanged');
});
