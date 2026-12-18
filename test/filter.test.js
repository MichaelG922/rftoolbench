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
  assert.deepStrictEqual(r.recordings, [{ id: String(doc.uri), name: 'rec.cf32', centre: 100e6, rate: 2e6 }]);
  await panel.receive({ type: 'rate', value: '48k' });
  r = panel.posted.at(-1);
  assert.ok(r.fs === 48e3 && Math.abs(r.freq[r.freq.length - 1] - 24e3) < 1e-9);
  assert.strictEqual(provider.context.globalState.get('rftoolbench.filterRate'), 48e3, 'remembered');
  await panel.receive({ type: 'rate', value: 'fast' });
  assert.ok(/not a sample rate/.test(panel.posted.at(-1).message));
  await panel.receive({ type: 'overlay', recording: String(doc.uri), centre: '100.25M' });
  const ov = posted.at(-1).overlay;
  assert.strictEqual(posted.at(-1).type, 'filterOverlay');
  assert.ok(Math.abs(ov.f[0] - (100.25e6 - 1e6)) < 1e-3 && Math.abs(ov.f.at(-1) - (100.25e6 + 1e6)) < 1e-3, 'both sides of a real filter, at the recording rate');
  const k = ov.db.indexOf(Math.max(...ov.db));
  assert.ok(Math.abs(ov.f[k] - 100.25e6) < 1e3 && Math.abs(ov.db[k]) < 1e-9, 'peak at the centre, 0 dB');
  await panel.receive({ type: 'clearOverlay', recording: String(doc.uri) });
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

// ---- regressions found in review ----

test('parseTaps: forms that were misread', () => {
  same(F.parseTaps('[[0.1, 0.2]]'), [[0.1, 0.2]], 'one row of two is two taps, not one complex');
  same(F.parseTaps('array([[0.1, 0.2, 0.3]])'), [[0.1, 0.2, 0.3]], 'one row');
  same(F.parseTaps('[1 -2i 3]'), [[1, 0, 3], [0, -2, 0]], 'MATLAB: space before the sign starts an element');
  same(F.parseTaps('[1 - 2i, 3]'), [[1, 3], [-2, 0]], 'with spaces both sides it is one complex value');
  assert.throws(() => F.parseTaps('[1 - 2, 3]'), /arithmetic/);
  assert.throws(() => F.parseTaps('signal.lfilter([0.5, 0.5], [1.0, -0.9, 0.2], x)'), /2 arrays here: select/);
  same(F.parseTaps('float h[3] = {0.25f, 0.5f, 0.25f};'), [[0.25, 0.5, 0.25]], 'a size in [] is not an array');
  same(F.parseTaps('x = [10%, 20%]'.replace(/%/g, '')), [[10, 20]], 'sanity');
  same(F.parseTaps('a = 10%3\n[1, 2]'.replace('a = 10%3\n', '')), [[1, 2]], 'sanity 2');
  same(F.parseTaps('[0.5, 0.25]  % MATLAB comment'), [[0.5, 0.25]], '% after white space is a comment');
  same(F.parseTaps('taps = (0.1, 0.2, 0.1)'), [[0.1, 0.2, 0.1]], 'a tuple');
  same(F.parseTaps('[np.float64(0.1), np.float64(-0.2)]'), [[0.1, -0.2]], 'NumPy 2 repr');
  same(F.parseTaps('{(float)0.5, (float)−0.25}'), [[0.5, -0.25]], 'C casts, unicode minus');
  same(F.parseTaps('b =\n\n   0.1000   0.2000   0.1000\n'), [[0.1, 0.2, 0.1]], 'MATLAB console');
  same(F.parseTaps('{0x10, -0x08}'), [[16, -8]], 'hex');
});

test('parseTaps: tables and .coe files', () => {
  same(F.parseTaps('tap\n0.1\n0.2\n0.1\n'), [[0.1, 0.2, 0.1]], 'a header line');
  same(F.parseTaps('0,0.1\n1,0.2\n2,0.1\n'), [[0.1, 0.2, 0.1]], 'index, value');
  same(F.parseTaps('re,im\n0.5,0.1\n0.25,-0.2\n'), [[0.5, 0.25], [0.1, -0.2]], 're, im');
  assert.throws(() => F.parseTaps('1,2,3\n4,5,6\n'), /3 columns/);
  same(F.parseTaps('; Xilinx\nradix=10;\ncoefficient_vector=1, -2, 3;\n'), [[1, -2, 3]], '.coe radix 10');
  same(F.parseTaps('radix = 16;\ncoefficient_vector = 0A, FF, 1;'), [[10, 255, 1]], '.coe radix 16');
  assert.throws(() => F.parseTaps('radix=2;\ncoefficient_vector=101;'), /radix 2/);
});

test('readTaps: unsigned integer .npy taps are their stored values', () => {
  const dir = tmpdir(), f = path.join(dir, 'u8.npy');
  fs.writeFileSync(f, npy('|u1', [3], Uint8Array.of(10, 20, 10)));
  same(F.readTaps(f), [[10, 20, 10]], 'u8');
});

test('measure: deep passband ripple, band-stops, a pure delay, extreme gains, all-zero taps', () => {
  // ripple > 3 dB: two passband lobes with a 5 dB dip between them, then a stopband
  const fs = 1, base = F.windowedSinc(201, 0.04, fs, 'blackman');
  const ripple = { re: base.re.map((v, n) => v + 2 * v * Math.cos(2 * Math.PI * 0.09 * n)), im: null }; // two humps, an 11 dB dip
  let m = F.measure(ripple, F.response(ripple, fs));
  let lowest = Infinity;
  for (let f = 0; f <= 0.09; f += 0.0005) lowest = Math.min(lowest, F.dbAt(ripple, f, fs) - m.peak.db);
  assert.ok(lowest < -8 && lowest > -20, `the dip is ${lowest} dB`);
  assert.ok(m.edges3dB[0] === null && m.edges3dB[1] > 0.12, `the edge is past the dip: ${m.edges3dB}`);
  assert.ok(m.stopband[1] && m.stopband[1].attenuation > 50, 'and the stopband is still measured');
  // band-stop: passbands either side of a notch at 0.25
  const bs = F.windowedSinc(101, 0.2, fs, 'blackman'), hp = F.windowedSinc(101, 0.3, fs, 'blackman');
  const stop = { re: bs.re.map((v, n) => v + (n === 50 ? 1 : 0) - hp.re[n]), im: null };
  m = F.measure(stop, F.response(stop, fs));
  assert.strictEqual(m.notches.length, 1);
  assert.ok(Math.abs(m.notches[0].f - 0.25) < 0.02 && m.notches[0].depth > 60, JSON.stringify(m.notches));
  assert.ok(m.notches[0].edges3dB[0] < 0.25 && m.notches[0].edges3dB[1] > 0.25);
  // a pure delay
  const delay = F.parseTaps('[0, 0, 1, 0, 0, 0]');
  assert.deepStrictEqual(F.isLinearPhase(delay), { delay: 2 });
  // gains far from 1 measure the same, offset by their dB
  for (const k of [1e-200, 1e200]) {
    const t = { re: F.windowedSinc(51, 0.1, 1).re.map((v) => v * k), im: null }, r = F.measure(t, F.response(t, 1)), r1 = F.measure(F.windowedSinc(51, 0.1, 1), F.response(F.windowedSinc(51, 0.1, 1), 1));
    assert.ok(Math.abs(r.peak.db - r1.peak.db - 20 * Math.log10(k)) < 1e-6, `gain ${k}`);
    assert.ok(Math.abs(r.edges3dB[1] - r1.edges3dB[1]) < 1e-9 && Math.abs(r.stopband[1].attenuation - r1.stopband[1].attenuation) < 1e-6, `edges at gain ${k}`);
  }
  assert.throws(() => F.parseTaps('[0, 0, 0]'), /all zero/);
});

test('the panel: the editor context menu uses the selection; overlay ids survive recordings closing; checks', async (t) => {
  const stubs = require('./vscode-stub');
  const stub = stubs.create(), uninstall = stubs.install(stub);
  t.after(uninstall);
  delete require.cache[require.resolve('../src/filterpanel')];
  const { FilterPanel, parseFreq } = require('../src/filterpanel');
  assert.strictEqual(parseFreq('-500k'), -500e3);
  assert.strictEqual(parseFreq('+1.5M'), 1.5e6);
  const dir = tmpdir(), file = path.join(dir, 'two.py');
  fs.writeFileSync(file, 'lp = [0.1, 0.2, 0.4, 0.2, 0.1]\nhp = [0.5, -0.5]\n');
  const uri = stub.vscode.Uri.file(file);
  stub.vscode.window.activeTextEditor = { document: { uri, fileName: file, getText: (sel) => (sel ? sel.text : fs.readFileSync(file, 'utf8')) }, selection: { isEmpty: false, start: { line: 1 }, text: '[0.5, -0.5]' } };
  const posted = { a: [], b: [] };
  const docA = { uri: stub.vscode.Uri.file('/r/a.cf32'), desc: { sampleRate: 1e6, centerFreq: 0 }, sessions: new Set([{ post: (m) => posted.a.push(m) }]) };
  const docB = { uri: stub.vscode.Uri.file('/r/b.cf32'), desc: { sampleRate: 2e6, centerFreq: 0 }, sessions: new Set([{ post: (m) => posted.b.push(m) }]) };
  const docC = { uri: stub.vscode.Uri.file('/r/c.bin'), desc: { sampleRate: null, centerFreq: 0 }, sessions: new Set([{ post: () => {} }]) };
  const state = stubs.memento();
  await state.update('rftoolbench.filterRate', 48e3);
  const provider = { documents: new Set([docA, docB, docC]), active: docB, context: { globalState: state } };
  const fp = new FilterPanel(provider, stub.vscode.Uri.file('/ext'));
  await fp.show(uri); // as the editor's context menu calls it
  const panel = stub.log.panels[0];
  assert.strictEqual(panel.posted.at(-1).taps, 2, 'the selection, not the largest array in the file');
  assert.strictEqual(panel.posted.at(-1).fs, 2e6, 'the open recording\'s rate wins over one typed for an earlier filter');
  provider.documents.delete(docA);
  await panel.receive({ type: 'overlay', recording: String(docA.uri), centre: '0' });
  assert.ok(/no longer open/.test(panel.posted.at(-1).message) || panel.posted.some((m) => /no longer open/.test(m.message || '')));
  assert.strictEqual(posted.b.length, 0, 'not drawn on another recording');
  await panel.receive({ type: 'overlay', recording: String(docB.uri), centre: '-500k' });
  assert.ok(Math.abs(Math.max(...posted.b[0].overlay.f) - (-500e3 + 1e6)) < 1, 'a negative centre');
  await panel.receive({ type: 'overlay', recording: String(docC.uri), centre: '0' });
  assert.ok(panel.posted.some((m) => /no sample rate/.test(m.message || '')));
  await panel.receive({ type: 'rate', value: '1e400' });
  assert.ok(/not a sample rate/.test(panel.posted.at(-1).message));
});

test('speed paths agree with the plain sums: one packed FFT for real taps, DTFT by rotation over 65536 taps', () => {
  const F = require('../src/dsp/filter');
  const L = 3001, re = Float64Array.from({ length: L }, (_, n) => Math.sin(0.37 * n) * Math.exp(-((n - 1500) ** 2) / 2e5) + (n === 1500 ? 1 : 0));
  const real = F.response({ re }, 2e6), cplx = F.response({ re, im: new Float64Array(L) }, 2e6, 2 * (real.freq.length - 1)); // the same bins
  // the complex path covers -fs/2..fs/2 on the same bin spacing: compare its upper half
  const off = cplx.freq.length / 2;
  let worst = 0, worstGd = 0;
  for (let j = 0; j < real.freq.length - 1; j += 7) {
    assert.ok(Math.abs(real.freq[j] - cplx.freq[off + j]) < 1e-6);
    worst = Math.max(worst, Math.abs(real.magDb[j] - cplx.magDb[off + j]));
    if (Number.isFinite(real.groupDelay[j])) worstGd = Math.max(worstGd, Math.abs(real.groupDelay[j] - cplx.groupDelay[off + j]));
  }
  assert.ok(worst < 1e-9 && worstGd < 1e-6, `magnitude ${worst} dB, group delay ${worstGd} samples apart`);
  // the rotation against sin / cos per tap, on a long filter, at awkward frequencies
  const N = 65536, long = Float64Array.from({ length: N }, (_, n) => Math.cos(0.001 * n * n) / (1 + n / 1000));
  for (const f of [0, 1234.567, 333333.3, 999999.9]) {
    const w = -2 * Math.PI * f / 2e6;
    let r = 0, i = 0, scale = 0;
    for (let n = 0; n < N; n++) scale = Math.max(scale, Math.abs(long[n]));
    for (let n = 0; n < N; n++) { r += long[n] * Math.cos(w * n); i += long[n] * Math.sin(w * n); }
    const [fr, fi] = F.dtft({ re: long }, f, 2e6);
    assert.ok(Math.hypot(fr * scale - r, fi * scale - i) < 1e-9 * (1 + Math.hypot(r, i)), `at ${f} Hz: ${fr * scale},${fi * scale} vs ${r},${i}`);
  }
});
