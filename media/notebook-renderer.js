// RF Toolbench notebook renderer (ES module, loaded by VS Code's notebook webview). An output of MIME type
// application/vnd.rftoolbench.iq+json (python/rftoolbench_show.py) names a recording; this draws its waterfall and average
// spectrum, asking the extension (src/notebook.js, via renderer messaging) for the rows. Drag across the waterfall to zoom,
// double-click (or Reset) to see it all; Open in viewer opens the recording in the full IQ viewer.

const WATERFALL_H = 280, SPECTRUM_H = 120;

/** The request for a view {t0, t1, f0, f1} (null: everything) at w x h pixels. */
export function viewRequest(file, output, view, w, h, reqId) {
  return { type: 'view', file, output, reqId, rows: Math.max(16, Math.round(h)), cols: Math.max(16, Math.round(w)), ...(view || {}) };
}

/** The box dragged from pixel (x0, y0) to (x1, y1) on a w x h waterfall showing `plan` -> a view, or null when too small. */
export function zoomed(plan, x0, y0, x1, y1, w, h) {
  if (Math.abs(x1 - x0) < 4 || Math.abs(y1 - y0) < 4) return null;
  const fAt = (x) => plan.f0 + (Math.max(0, Math.min(w, x)) / w) * (plan.f1 - plan.f0);
  const tAt = (y) => plan.t0 + (Math.max(0, Math.min(h, y)) / h) * (plan.t1 - plan.t0);
  return { f0: fAt(Math.min(x0, x1)), f1: fAt(Math.max(x0, x1)), t0: tAt(Math.min(y0, y1)), t1: tAt(Math.max(y0, y1)) };
}

/** The bridge's dB values (base64 little-endian int16, hundredths of a dB; -32768: none) -> [dB or null]. */
export function decodeDb(b64) {
  const bin = atob(b64), out = new Array(bin.length >> 1);
  for (let k = 0; k < out.length; k++) {
    let v = bin.charCodeAt(2 * k) | (bin.charCodeAt(2 * k + 1) << 8);
    if (v & 0x8000) v -= 0x10000;
    out[k] = v === -32768 ? null : v / 100;
  }
  return out;
}

/** The average spectrum (dB) of `rows` rows of `cols` dB values: the mean power of each column over the rows that have it. */
export function spectrumOf(mean, rows, cols) {
  const out = new Float64Array(cols);
  for (let c = 0; c < cols; c++) {
    let s = 0, n = 0;
    for (let r = 0; r < rows; r++) { const v = mean[r * cols + c]; if (v !== null && Number.isFinite(v)) { s += 10 ** (v / 10); n++; } }
    out[c] = n ? 10 * Math.log10(s / n) : NaN;
  }
  return out;
}

/** The dB range to colour: from the 10th percentile (the noise) less 5 dB to the top plus 3. */
export function colourRange(values) {
  const v = values.filter((x) => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return [-120, 0];
  return [v[Math.floor(0.1 * (v.length - 1))] - 5, v[v.length - 1] + 3];
}

const fmtHz = (hz) => { const a = Math.abs(hz); return a >= 1e9 ? `${(hz / 1e9).toFixed(6)} GHz` : a >= 1e6 ? `${(hz / 1e6).toFixed(4)} MHz` : a >= 1e3 ? `${(hz / 1e3).toFixed(2)} kHz` : `${hz.toFixed(0)} Hz`; };
const fmtT = (s) => (s >= 1 ? `${s.toFixed(3)} s` : s >= 1e-3 ? `${(s * 1e3).toFixed(2)} ms` : `${(s * 1e6).toFixed(1)} µs`);

export async function activate(ctx) {
  let lut = null;
  try {
    await import(new URL('./colormaps.js', import.meta.url).href);
    lut = globalThis.Colormaps && globalThis.Colormaps.lut('nightfire');
  } catch { /* grey */ }
  const outputs = new Map(); // output id -> {draw(reply), fail(error)}
  let seq = 0;
  if (ctx.onDidReceiveMessage) {
    ctx.onDidReceiveMessage((m) => {
      const o = m && outputs.get(m.output);
      if (!o) { if (m && m.type === 'error') for (const x of outputs.values()) if (x.reqId === m.reqId) x.fail(m.error); return; }
      if (m.type === 'view' && m.reqId === o.reqId) o.draw(m);
      else if (m.type === 'error') o.fail(m.error);
    });
  }
  return {
    renderOutputItem(item, element) {
      const ref = item.json();
      element.innerHTML = '';
      const root = document.createElement('div');
      root.style.cssText = 'font: 12px var(--vscode-editor-font-family, monospace); color: var(--vscode-foreground);';
      const bar = document.createElement('div'), info = document.createElement('span');
      bar.style.cssText = 'display: flex; gap: 8px; align-items: center; margin-bottom: 4px;';
      const button = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; bar.appendChild(b); return b; };
      bar.appendChild(info);
      const wf = document.createElement('canvas'), sp = document.createElement('canvas'), note = document.createElement('div');
      for (const c of [wf, sp]) c.style.cssText = 'display: block; width: 100%; background: #020208;';
      wf.style.height = `${WATERFALL_H}px`; sp.style.height = `${SPECTRUM_H}px`; wf.style.cursor = 'crosshair';
      root.append(bar, wf, sp, note);
      element.appendChild(root);
      if (!ctx.postMessage) {
        wf.style.display = sp.style.display = 'none';
        info.textContent = `${ref.name}: open the notebook in VS Code with RF Toolbench to see it (${ref.file})`;
        return;
      }
      const id = item.id;
      const old = outputs.get(id);
      if (old && old.unhookOnly) old.unhookOnly();
      let view = null, last = null;
      const state = { reqId: null };
      const request = () => {
        const w = wf.clientWidth || 800;
        state.reqId = `${id}:${++seq}`;
        info.textContent = `${ref.name}: computing…`;
        ctx.postMessage({ ...viewRequest(ref.file, id, view, w, WATERFALL_H, state.reqId), host: ref.host });
      };
      button('Reset zoom', () => { view = null; request(); });
      button('Open in viewer', () => ctx.postMessage({ type: 'open', file: ref.file, output: id, host: ref.host }));
      const draw = (m) => {
        if (typeof m.mean === 'string') m = { ...m, mean: decodeDb(m.mean) };
        last = m;
        const { plan, info: rec } = m, cols = plan.outCols, rows = plan.rows, dpr = window.devicePixelRatio || 1;
        const [lo, hi] = colourRange(m.mean);
        // waterfall: time downward, columns resampled to the canvas width
        const W = Math.max(16, Math.round(wf.clientWidth * dpr)), H = Math.round(WATERFALL_H * dpr);
        wf.width = W; wf.height = H;
        const g = wf.getContext('2d'), img = g.createImageData(W, H);
        const colAt = (x) => Math.max(0, Math.min(cols - 1, Math.floor((plan.f0 + ((x + 0.5) / W) * (plan.f1 - plan.f0) - plan.freqLo) / plan.colHz)));
        for (let y = 0; y < H; y++) {
          const r = Math.min(rows - 1, Math.floor((y * rows) / H));
          for (let x = 0; x < W; x++) {
            const v = m.mean[r * cols + colAt(x)], k = v === null ? 0 : Math.max(0, Math.min(255, Math.round(((v - lo) / (hi - lo)) * 255)));
            const c = lut ? lut[k] : (255 << 24) | (k << 16) | (k << 8) | k, o = 4 * (y * W + x);
            img.data[o] = c & 255; img.data[o + 1] = (c >> 8) & 255; img.data[o + 2] = (c >> 16) & 255; img.data[o + 3] = 255;
          }
        }
        g.putImageData(img, 0, 0);
        // spectrum: the rows' average
        const s = spectrumOf(m.mean, rows, cols), SH = Math.round(SPECTRUM_H * dpr);
        sp.width = W; sp.height = SH;
        const h = sp.getContext('2d');
        h.fillStyle = '#020208'; h.fillRect(0, 0, W, SH);
        const [slo, shi] = colourRange(Array.from(s));
        h.strokeStyle = '#2f8cff'; h.lineWidth = dpr; h.beginPath();
        for (let x = 0; x < W; x++) { const v = s[colAt(x)], y = Number.isFinite(v) ? ((shi - v) / (shi - slo)) * (SH - 1) : SH; x ? h.lineTo(x, y) : h.moveTo(x, y); }
        h.stroke();
        const fc = rec.centerFreq;
        info.textContent = `${ref.name}: ${fmtT(plan.t0)} – ${fmtT(plan.t1)}, ${fmtHz(fc + plan.f0)} – ${fmtHz(fc + plan.f1)} · ${rec.samples.toLocaleString()} samples at ${fmtHz(rec.sampleRate).replace('Hz', 'sps')} · FFT ${plan.fftSize}`;
        note.textContent = 'Drag across the waterfall to zoom; double-click to see it all.';
      };
      outputs.set(id, {
        get reqId() { return state.reqId; },
        draw, fail: (error) => { info.textContent = `${ref.name}: ${error}`; },
        dispose: () => { if (state.unhook) state.unhook(); ctx.postMessage({ type: 'dispose', output: id }); },
        unhookOnly: () => { if (state.unhook) state.unhook(); },
      });
      // zoom by dragging; the drag shown as a box
      let from = null;
      wf.onmousedown = (e) => { from = [e.offsetX, e.offsetY]; };
      wf.onmousemove = (e) => {
        if (!from || !last) return;
        const g = wf.getContext('2d'), dpr = window.devicePixelRatio || 1;
        draw(last);
        g.strokeStyle = '#ffd166'; g.lineWidth = dpr;
        g.strokeRect(from[0] * dpr, from[1] * dpr, (e.offsetX - from[0]) * dpr, (e.offsetY - from[1]) * dpr);
      };
      wf.onmouseup = (e) => {
        if (!from || !last) { from = null; return; }
        const z = zoomed(last.plan, from[0], from[1], e.offsetX, e.offsetY, wf.clientWidth, WATERFALL_H);
        from = null;
        if (z) { view = z; request(); } else draw(last);
      };
      wf.ondblclick = () => { view = null; request(); };
      // a drag let go outside the canvas is over
      const drop = () => { if (from) { from = null; if (last) draw(last); } };
      if (typeof document.addEventListener === 'function') { document.addEventListener('mouseup', drop); state.unhook = () => document.removeEventListener('mouseup', drop); }
      request();
    },
    disposeOutputItem(id) {
      // the extension gives back what it kept for these outputs
      for (const [k, o] of [...outputs]) if (id === undefined || k === id) { o.dispose(); outputs.delete(k); }
    },
  };
}
