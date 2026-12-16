// Filter response panel: magnitude (dB or linear), unwrapped phase and group delay over frequency, with the -3 dB and
// stopband edges marked. Data comes from src/filterpanel.js ({type: 'response', ...filter.display()}).
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  let data = null, hover = null;

  const fmtHz = (f) => {
    if (data && data.fs === 1) return `${(+f).toPrecision(4)} cyc/smp`;
    const a = Math.abs(f);
    if (a >= 1e9) return `${(f / 1e9).toPrecision(6)} GHz`;
    if (a >= 1e6) return `${(f / 1e6).toPrecision(6)} MHz`;
    if (a >= 1e3) return `${(f / 1e3).toPrecision(5)} kHz`;
    return `${(+f).toPrecision(4)} Hz`;
  };
  const niceStep = (span, count) => {
    const raw = span / Math.max(1, count), p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
    return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
  };

  function summary() {
    const el = $('summary'), m = data.measure;
    el.innerHTML = '';
    const add = (t, title, cls = 'chip') => { const s = document.createElement('span'); s.className = cls; s.textContent = t; if (title) s.title = title; el.appendChild(s); };
    add(`${data.name}`, '', 'chip');
    add(`${data.taps} taps${data.complex ? ', complex' : ''}`);
    add(m.linearPhase ? `linear phase, delay ${m.delay} samples` : 'not linear phase', m.linearPhase ? 'symmetric taps: every frequency is delayed the same' : '');
    add(`peak ${m.peakDb.toFixed(2)} dB at ${fmtHz(m.peak.f)}`, 'gain of the taps at the peak; the plot is relative to it');
    if (Number.isFinite(m.dcDb)) add(`DC ${m.dcDb.toFixed(2)} dB`, 'gain at 0 Hz, relative to the peak');
    const [lo, hi] = m.edges3dB;
    if (lo !== null || hi !== null) add(lo === null || hi === null ? `-3 dB at ${fmtHz(lo ?? hi)}` : `-3 dB: ${fmtHz(lo)} to ${fmtHz(hi)} (${fmtHz(hi - lo)} wide)`, 'the passband around the peak');
    for (const n of m.notches || []) add(`notch at ${fmtHz(n.f)}: ${n.depth.toFixed(1)} dB deep, -3 dB from ${fmtHz(n.edges3dB[0])} to ${fmtHz(n.edges3dB[1])}`, 'a stopband between two passbands');
    m.stopband.forEach((s, k) => {
      if (s) add(`stopband ${k ? 'above' : 'below'} ${fmtHz(s.edge)}: ${s.attenuation.toFixed(1)} dB`, `from where the response first falls to its highest stopband lobe (at ${fmtHz(s.lobe)})`);
    });
  }

  function plot(id, values, { label, unit, marks = true, clampLo = null, minSpan = 1e-9 }) {
    const cv = $(id), dpr = window.devicePixelRatio || 1;
    const w = cv.width = Math.round(cv.clientWidth * dpr), h = cv.height = Math.round(cv.clientHeight * dpr);
    const c = cv.getContext('2d');
    c.clearRect(0, 0, w, h);
    const left = 56 * dpr, bottom = 16 * dpr, pw = w - left - 6 * dpr, ph = h - bottom - 6 * dpr, top = 6 * dpr;
    const f = data.freq, f0 = f[0], f1 = f[f.length - 1];
    let lo = Infinity, hi = -Infinity;
    for (const v of values) if (v !== null) { if (v < lo) lo = v; if (v > hi) hi = v; }
    if (clampLo !== null) lo = Math.max(lo, clampLo);
    if (!(hi - lo >= minSpan)) { const mid = Number.isFinite(lo) ? (lo + hi) / 2 : 0; lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
    const pad = (hi - lo) * 0.05; lo -= pad; hi += pad;
    const x = (v) => left + ((v - f0) / (f1 - f0 || 1)) * pw, y = (v) => top + ph - ((v - lo) / (hi - lo)) * ph;
    c.font = `${10 * dpr}px sans-serif`; c.fillStyle = '#9aa0a6'; c.strokeStyle = 'rgba(255,255,255,0.09)'; c.lineWidth = dpr;
    const ys = niceStep(hi - lo, ph / (24 * dpr));
    for (let v = Math.ceil(lo / ys) * ys; v <= hi; v += ys) { const yy = Math.round(y(v)) + 0.5; c.beginPath(); c.moveTo(left, yy); c.lineTo(left + pw, yy); c.stroke(); c.fillText(v.toFixed(Math.max(0, -Math.floor(Math.log10(ys)))), 2 * dpr, yy + 3 * dpr); }
    const xs = niceStep(f1 - f0, pw / (90 * dpr));
    for (let v = Math.ceil(f0 / xs) * xs; v <= f1; v += xs) { const xx = Math.round(x(v)) + 0.5; c.beginPath(); c.moveTo(xx, top); c.lineTo(xx, top + ph); c.stroke(); c.fillText(fmtHz(v), xx + 2 * dpr, h - 3 * dpr); }
    c.fillStyle = '#ddd'; c.fillText(`${label} (${unit})`, left + 4 * dpr, top + 11 * dpr);
    if (marks) {
      const m = data.measure, vline = (fx, colour) => { if (fx === null || fx < f0 || fx > f1) return; c.strokeStyle = colour; c.setLineDash([4 * dpr, 3 * dpr]); c.beginPath(); c.moveTo(x(fx), top); c.lineTo(x(fx), top + ph); c.stroke(); c.setLineDash([]); };
      for (const e of m.edges3dB) vline(e, 'rgba(255, 209, 102, 0.9)');
      for (const s of m.stopband) if (s) vline(s.edge, 'rgba(255, 77, 109, 0.9)');
      if (id === 'mag' && $('db').checked) {
        for (const s of m.stopband) if (s) { c.strokeStyle = 'rgba(255, 77, 109, 0.5)'; c.beginPath(); c.moveTo(left, y(-s.attenuation)); c.lineTo(left + pw, y(-s.attenuation)); c.stroke(); }
      }
    }
    c.beginPath(); c.strokeStyle = '#2f8cff'; c.lineWidth = 1.5 * dpr;
    let pen = false;
    for (let i = 0; i < f.length; i++) {
      const v = values[i];
      if (v === null) { pen = false; continue; }
      const yy = Math.min(top + ph, Math.max(top, y(v)));
      if (pen) c.lineTo(x(f[i]), yy); else c.moveTo(x(f[i]), yy);
      pen = true;
    }
    c.stroke();
    if (hover !== null) {
      const i = Math.max(0, Math.min(f.length - 1, Math.round(((hover / dpr * dpr - left) / pw) * (f.length - 1))));
      c.strokeStyle = 'rgba(255,255,255,0.4)'; c.lineWidth = dpr; c.beginPath(); c.moveTo(x(f[i]), top); c.lineTo(x(f[i]), top + ph); c.stroke();
      c.fillStyle = '#fff';
      c.fillText(`${fmtHz(f[i])}: ${values[i] === null ? '—' : (+values[i]).toFixed(3)} ${unit}`, left + pw / 2, top + 11 * dpr);
    }
    return { left, pw };
  }

  function draw() {
    if (!data) return;
    const dB = $('db').checked;
    plot('mag', dB ? data.magDb : data.magDb.map((v) => (v === null ? null : 10 ** (v / 20))), { label: 'magnitude', unit: dB ? 'dB' : '×', minSpan: dB ? 1 : 0.01, clampLo: dB ? Math.max(-160, Math.min(...data.measure.stopband.filter(Boolean).map((s) => -s.attenuation - 30), -60)) : null });
    plot('phase', data.phase, { label: 'phase', unit: 'rad', minSpan: 0.1 });
    plot('gd', data.groupDelay, { label: 'group delay', unit: 'samples', minSpan: 2 });
  }

  for (const id of ['mag', 'phase', 'gd']) {
    $(id).addEventListener('mousemove', (e) => { hover = e.offsetX * (window.devicePixelRatio || 1); draw(); });
    $(id).addEventListener('mouseleave', () => { hover = null; draw(); });
  }
  $('db').addEventListener('change', draw);
  $('rate').addEventListener('change', (e) => vscode.postMessage({ type: 'rate', value: e.target.value }));
  $('rec').addEventListener('change', () => { const r = data.recordings.find((x) => String(x.id) === $('rec').value); if (r) $('centre').value = r.centre; });
  $('draw').addEventListener('click', () => vscode.postMessage({ type: 'overlay', recording: $('rec').value, centre: $('centre').value }));
  $('clear').addEventListener('click', () => vscode.postMessage({ type: 'clearOverlay', recording: $('rec').value }));
  window.addEventListener('resize', draw);

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.type === 'error') { $('err').textContent = msg.message; return; }
    if (msg.type !== 'response') return;
    $('err').textContent = '';
    data = msg;
    window.__filter = data; // for tests
    if (document.activeElement !== $('rate')) $('rate').value = String(data.fs);
    const sel = $('rec'), prev = sel.value;
    sel.innerHTML = '';
    data.recordings.forEach((r) => { const o = document.createElement('option'); o.value = r.id; o.textContent = r.name; sel.appendChild(o); });
    $('overlay').hidden = !data.recordings.length;
    if (data.recordings.length) {
      sel.value = data.recordings.some((r) => String(r.id) === prev) ? prev : String(data.recordings[0].id);
      if (!$('centre').value || sel.value !== prev) $('centre').value = data.recordings.find((r) => String(r.id) === sel.value).centre;
    }
    summary();
    draw();
  });
  vscode.postMessage({ type: 'ready' });
})();
