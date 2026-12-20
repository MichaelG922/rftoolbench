'use strict';
// The viewer in a real browser (headless Chrome through test/ui/browser.js, the page served by tools/devserver.js): it draws,
// throws nothing, and its text does not overlap. Skipped when no browser is found (see browser.js).
//   node --test test/ui/*.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const synth = require('../../src/synth');
const { findChrome, launch, devserver, until, overlaps, closeAll } = require('./browser');

test.after(closeAll); // (a test that timed out never ran its own cleanup)

const skip = findChrome() ? false : 'no Chrome / Chromium found (set RFTB_CHROME, or install one)';

/** The README's example recording, and a candidates file with two boxes that start at the same corner. */
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rftb-ui-'));
  const base = path.join(dir, 'example');
  synth.writeRecording(synth.EXAMPLE, base);
  const cands = path.join(dir, 'candidates.json');
  fs.writeFileSync(cands, JSON.stringify({
    candidates: [ // over the QPSK burst (433.92 MHz + 100 kHz, 0.1-0.4 s), all from its start
      { id: 'burst-a', label: 'whole burst', frequency_hz: 434.02e6, bandwidth_hz: 80e3, start_time_s: 0.1, end_time_s: 0.4 },
      { id: 'burst-a-first', label: 'first part', frequency_hz: 434.02e6, bandwidth_hz: 80e3, start_time_s: 0.1, end_time_s: 0.25 },
      { id: 'burst-a-start', label: 'its start', frequency_hz: 434.02e6, bandwidth_hz: 80e3, start_time_s: 0.1, end_time_s: 0.15 },
    ],
  }));
  return { dir, meta: `${base}.sigmf-meta`, cands };
}

/** The viewer open on `file`, drawn. -> {page, server, close()}. */
async function open(file, args = []) {
  const server = await devserver(file, args);
  let page;
  try {
    page = await launch();
    await page.goto(server.url);
    // drawn: frequency labels on the axis and something other than one colour on the waterfall
    await until(() => page.eval(`(() => {
      const wf = document.getElementById('wf'); if (!wf || !wf.width) return false;
      const d = wf.getContext('2d').getImageData(0, 0, wf.width, wf.height).data;
      let lo = 255, hi = 0; for (let k = 0; k < d.length; k += 4 * 97) { lo = Math.min(lo, d[k + 1]); hi = Math.max(hi, d[k + 1]); }
      return hi - lo > 40 && (window.__text.faxis || []).length > 3;
    })()`), { what: 'the waterfall to draw', timeout: 30000 });
  } catch (e) {
    if (page) await page.close();
    await server.close();
    throw e;
  }
  return { page, server, close: async () => { await page.close(); await server.close(); } };
}

test('viewer in a browser: draws the recording, with no errors in the page', { skip, timeout: 120000 }, async () => {
  const { dir, meta } = fixture();
  const v = await open(meta);
  try {
    const info = await v.page.eval(`document.getElementById('info').textContent`);
    assert.match(info, /1 (M|Ms)ps|1\.000 MHz|1 MHz/i, info);
    assert.deepStrictEqual(v.page.errors, []);
    for (const id of ['faxis', 'taxis']) assert.deepStrictEqual(overlaps((await v.page.eval('window.__text'))[id] || []), [], `${id} labels overlap`);
  } finally { await v.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// #15: candidates that start at the same corner drew their labels over each other; the occupancy caption sat on the band bars
test('viewer in a browser: labels of co-located candidates, captions and band bars do not overlap', { skip, timeout: 120000 }, async () => {
  const { dir, meta, cands } = fixture();
  const v = await open(meta, ['--candidates', cands]);
  try {
    const { page } = v;
    await page.eval(`document.getElementById('candload').click()`);
    await until(() => page.eval(`(window.__text.overlay || []).filter((t) => /^burst-a/.test(t.text)).length`), { what: 'the candidate labels' });
    await page.eval(`document.getElementById('maskflat').click()`);
    await until(() => page.eval(`!document.getElementById('occupancy').disabled`), { what: 'the mask' });
    await page.eval(`document.getElementById('occupancy').click()`);
    await until(() => page.eval(`(window.__text.spec || []).some((t) => /^Occupancy above the mask/.test(t.text))`), { what: 'the occupancy caption' });
    const text = await page.eval('window.__text');
    // the example's bands draw labelled bars on both plots
    assert.ok((text.spec || []).some((t) => /chirp/.test(t.text)), `band bars on the spectrum: ${(text.spec || []).map((t) => t.text)}`);
    const shown = text.overlay.filter((t) => /^burst-a/.test(t.text)).map((t) => t.text);
    assert.ok(shown.length >= 2, `the nested candidates' labels, stacked: ${shown}`);
    for (const id of ['overlay', 'spec']) {
      const bad = overlaps(text[id] || []);
      assert.deepStrictEqual(bad.map(([a, b]) => `${a.text} | ${b.text}`), [], `${id}: text over text`);
    }
    assert.deepStrictEqual(page.errors, []);
  } finally { await v.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// #15: the selection panel, pinned bottom right, hid the box it describes (the 16QAM burst at +250 kHz, 0.6-0.9 s)
test('viewer in a browser: the selection panel moves off the selection', { skip, timeout: 120000 }, async () => {
  const { dir, meta } = fixture();
  const v = await open(meta);
  try {
    const { page } = v;
    const r = await page.eval(`(() => { const b = document.getElementById('overlay').getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; })()`);
    // the whole recording is in view: -500 to +500 kHz across, 0 to 1 s down
    const at = (f, t) => [r.x + ((f + 500e3) / 1e6) * r.w, r.y + t * r.h];
    const drag = async (from, to) => {
      await page.mouse('mouseMoved', ...from, { button: 'none' });
      await page.mouse('mousePressed', ...from);
      for (let k = 1; k <= 8; k++) await page.mouse('mouseMoved', from[0] + ((to[0] - from[0]) * k) / 8, from[1] + ((to[1] - from[1]) * k) / 8);
      await page.mouse('mouseReleased', ...to);
    };
    const rect = `(() => {
      const p = document.getElementById('selpanel'); if (p.hidden) return null;
      const a = p.getBoundingClientRect();
      return { a: [a.left, a.top, a.right, a.bottom] };
    })()`;
    const covered = () => page.eval(rect);
    covered.src = rect;
    // (the last two: dragged up and to the left, so the pointer ends above where the panel grows to; and a box the panel,
    // grown by the measurements, would cover in its first corner)
    for (const [f0, t0, f1, t1] of [[200e3, 0.6, 300e3, 0.9], [-450e3, 0.7, -350e3, 0.95], [200e3, 0.05, 480e3, 0.3], [480e3, 0.55, 200e3, 0.3], [200e3, 0.3, 480e3, 0.55]]) {
      const from = at(f0, t0), to = at(f1, t1);
      await page.eval(`(() => { const p = document.getElementById('selpanel'); if (!p.hidden) document.getElementById('selclear').click(); })()`);
      await drag(from, to);
      await until(covered, { what: 'the selection panel' });
      // (#20) the measurements make the panel taller when they arrive, and it is placed again on the next frame: wait for
      // them, then for two readings in a row that agree (not for the first reading again, which a slow machine never sees)
      await until(() => page.eval(`/Channel power/.test(document.getElementById('selmeasure').textContent)`), { what: 'the measurements' });
      // (each reading after two animation frames, so a starved frame loop cannot pass for a settled panel)
      const framed = () => page.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(${covered.src}))))`);
      let last = '';
      await until(async () => { const q = await framed(); const k = q ? q.a.join() : ''; const same = !!q && k === last; last = k; return same; }, { what: 'the panel to settle', every: 250 });
      const [l, t, rr, b] = (await covered()).a;
      const [x0, x1] = [Math.min(from[0], to[0]), Math.max(from[0], to[0])], [y0, y1] = [Math.min(from[1], to[1]), Math.max(from[1], to[1])];
      const ox = Math.max(0, Math.min(rr, x1) - Math.max(l, x0)), oy = Math.max(0, Math.min(b, y1) - Math.max(t, y0));
      assert.strictEqual(ox * oy, 0, `the panel (${[l, t, rr, b].map(Math.round)}) covers the selection (${[x0, y0, x1, y1].map(Math.round)})`);
    }
    assert.deepStrictEqual(page.errors, []);
  } finally { await v.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// #14: Flat then Find new energy flooded the list with noise; now about one event per signal, with the raise shown
test('viewer in a browser: Flat then Find new energy lists the signals, not the noise', { skip, timeout: 120000 }, async () => {
  const { dir, meta } = fixture();
  const v = await open(meta);
  try {
    const { page } = v;
    await page.eval(`document.getElementById('maskflat').click()`);
    await until(() => page.eval(`!document.getElementById('maskscan').disabled`), { what: 'the mask' });
    await page.eval(`document.getElementById('maskscan').click()`);
    const info = await until(() => page.eval(`(() => { const t = document.getElementById('maskinfo').textContent; return / events? in /.test(t) && t; })()`), { what: 'the scan', timeout: 60000 });
    const n = +info.match(/^(\d+) event/)[1];
    assert.ok(n >= 7 && n <= 30, info);
    assert.match(info, /flat line raised \d+\.\d dB to the noise's peaks/);
    assert.match(await page.eval(`document.getElementById('eventtitle').textContent`), new RegExp(`New energy: ${n} event`));
    assert.deepStrictEqual(page.errors, []);
  } finally { await v.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// #19: a Flat mask is set against the averaged trace, but Occupancy compared rows of single frames, or of per-bin peaks, with
// it: noise alone came out a few per cent (or, with peak rows, far more) occupied
test('viewer in a browser: Occupancy against a Flat mask is about 0 % for noise alone, in both row modes', { skip, timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rftb-ui-'));
  const base = path.join(dir, 'noise');
  synth.writeRecording({ sample_rate: 1e6, duration: 0.5, seed: 2, noise_dbfs: -50, center_frequency: 100e6, signals: [] }, base);
  const v = await open(`${base}.sigmf-meta`);
  try {
    const { page } = v;
    await page.eval(`document.getElementById('maskflat').click()`);
    await until(() => page.eval(`!document.getElementById('occupancy').disabled`), { what: 'the mask' });
    await page.eval(`document.getElementById('occupancy').click()`);
    const share = async () => {
      const t = await until(() => page.eval(`(() => { const c = (window.__text.spec || []).find((x) => /^Occupancy above the mask · mean/.test(x.text)); return c && c.text; })()`), { what: 'the occupancy caption' });
      return +t.match(/mean ([\d.]+) %/)[1];
    };
    const mean = await share();
    await page.eval(`(() => { const s = document.getElementById('rowmode'); s.value = 'peak'; s.dispatchEvent(new Event('change')); })()`);
    await until(async () => (await page.eval(`(window.__text.spec || []).length`)) > 0 && (await share()) !== null, { what: 'a redraw' });
    await new Promise((r) => setTimeout(r, 500));
    const peak = await share();
    assert.ok(mean <= 0.5 && peak <= 0.5, `noise only: ${mean} % (mean rows), ${peak} % (peak rows)`);
    assert.deepStrictEqual(page.errors, []);
  } finally { await v.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// #21: an FSK rate came from |Δf|, but the line spectrum opened on |x|², which can show another, louder-looking line
test('viewer in a browser: the line spectrum opens on the transform the symbol rate came from, until one is picked', { skip, timeout: 120000 }, async () => {
  const { dir, meta } = fixture();
  const v = await open(meta);
  try {
    const { page } = v;
    const r = await page.eval(`(() => { const b = document.getElementById('overlay').getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; })()`);
    const at = (f, t) => [r.x + ((f + 500e3) / 1e6) * r.w, r.y + t * r.h];
    const box = async ([f0, t0, f1, t1]) => { // a new box, its Time / IQ window open on the line spectrum, the rate estimated
      // (the Time / IQ window, closed first, lies over the waterfall)
      await page.eval(`(() => { if (!document.getElementById('tdpanel').hidden) document.getElementById('tdclose').click(); const p = document.getElementById('selpanel'); if (!p.hidden) document.getElementById('selclear').click(); })()`);
      const from = at(f0, t0), to = at(f1, t1);
      await page.mouse('mouseMoved', ...from, { button: 'none' });
      await page.mouse('mousePressed', ...from);
      for (let k = 1; k <= 8; k++) await page.mouse('mouseMoved', from[0] + ((to[0] - from[0]) * k) / 8, from[1] + ((to[1] - from[1]) * k) / 8);
      await page.mouse('mouseReleased', ...to);
      await until(() => page.eval(`!document.getElementById('selpanel').hidden`), { what: 'the selection panel' });
      await page.eval(`(() => { document.getElementById('tdbaudnote').textContent = ''; document.getElementById('seltd').click(); })()`);
      await page.eval(`(() => { const s = document.getElementById('tdright'); s.value = 'lines'; s.dispatchEvent(new Event('change')); })()`);
      const baud = await until(() => page.eval(`(() => { const t = document.getElementById('tdbaudnote').textContent; return / Bd from /.test(t) && t; })()`), { what: 'the symbol rate', timeout: 30000 });
      const note = await until(() => page.eval(`(() => { const t = document.getElementById('tdrightnote').textContent; return /^line at /.test(t) && t; })()`), { what: 'the line spectrum' });
      return { baud, note, lines: await page.eval(`document.getElementById('tdlines').value`) };
    };
    const FSK = [-120e3, 0.52, -80e3, 0.68], QPSK = [60e3, 0.15, 140e3, 0.35]; // the example's 10 kBd 2FSK and 50 kBd QPSK
    let s = await box(FSK);
    assert.match(s.baud, /^≈ 1\d{4}\.?\d* Bd from the frequency transitions/, s.baud);
    assert.strictEqual(s.lines, 'fsk');
    assert.match(s.note, /^line at (9\.9\d*|10\.0\d*) kHz/, s.note); // the line the rate came from
    s = await box(QPSK);
    assert.match(s.baud, /from the power envelope/, s.baud);
    assert.strictEqual(s.lines, 'env');
    // picked by hand: kept for the next box
    await page.eval(`(() => { const s = document.getElementById('tdlines'); s.value = 'x4'; s.dispatchEvent(new Event('change')); })()`);
    s = await box(FSK);
    assert.strictEqual(s.lines, 'x4');
    assert.deepStrictEqual(page.errors, []);
  } finally { await v.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
