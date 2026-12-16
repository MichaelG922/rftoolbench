'use strict';
// Show Filter Response: a panel with the magnitude, phase and group delay of FIR taps (from the selection, a file, or pasted),
// and an overlay of the response on an open recording's spectrum.

const vscode = require('vscode');
const crypto = require('crypto');
const path = require('path');
const filter = require('./dsp/filter');
const { parseSi } = require('./util');

const RATE_KEY = 'rftoolbench.filterRate';

/** A frequency with an optional sign and SI suffix (-500k). */
function parseFreq(text) {
  const m = /^\s*([+-]?)\s*(.*)$/.exec(text);
  const v = parseSi(m[2]);
  return m[1] === '-' ? -v : v;
}

/** Where the taps come from: a file (explorer), the selection, the whole active document if it parses, or an input box.
 *  -> {taps, name} or undefined (cancelled). Throws a parse error. */
async function pickTaps(uri) {
  const ed = vscode.window.activeTextEditor;
  // the editor's context menu passes the editor's own file: that means its selection, not the whole file
  const fromEditor = ed && (!uri || String(uri) === String(ed.document.uri));
  if (uri && uri.fsPath && !fromEditor) return { taps: filter.readTaps(uri.fsPath), name: path.basename(uri.fsPath) };
  if (ed && !ed.selection.isEmpty) {
    const line = ed.selection.start.line + 1;
    return { taps: filter.parseTaps(ed.document.getText(ed.selection)), name: `${path.basename(ed.document.fileName)}:${line}` };
  }
  if (ed) {
    try { return { taps: filter.parseTaps(ed.document.getText()), name: path.basename(ed.document.fileName) }; } catch { /* not a list of taps */ }
  }
  const text = await vscode.window.showInputBox({
    title: 'Filter taps', prompt: 'Paste the taps: a Python / C / MATLAB array or a list of numbers (select them in an editor to skip this)',
    validateInput: (v) => { try { filter.parseTaps(v); return null; } catch (e) { return e.message; } },
  });
  return text === undefined ? undefined : { taps: filter.parseTaps(text), name: 'pasted taps' };
}

class FilterPanel {
  /** `provider`: the IqEditorProvider (open recordings: provider.documents; provider.context.globalState). */
  constructor(provider, extensionUri) {
    this.provider = provider;
    this.extensionUri = extensionUri;
    this.panel = null;
    this.current = null; // {taps, name, fs}
  }

  async show(uri) {
    let got;
    try { got = await pickTaps(uri); } catch (e) { vscode.window.showErrorMessage(`RF Toolbench: filter taps: ${e.message}`); return; }
    if (!got) return;
    const state = this.provider.context.globalState;
    const recording = this.provider.active || [...this.provider.documents].find((d) => d.desc?.sampleRate);
    // the open recording's rate; with none, the last one typed in the panel
    const fs = recording?.desc?.sampleRate || state.get(RATE_KEY) || 1;
    this.current = { ...got, fs };
    if (!this.panel) this.create(); else this.panel.reveal(vscode.ViewColumn.Beside, true);
    this.panel.title = `Filter: ${got.name}`;
    this.send();
  }

  create() {
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel('rftoolbench.filter', 'Filter response', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true });
    const w = this.panel.webview, nonce = crypto.randomBytes(16).toString('base64');
    const csp = `default-src 'none'; style-src ${w.cspSource}; script-src 'nonce-${nonce}';`;
    const uri = (f) => w.asWebviewUri(vscode.Uri.joinPath(media, f));
    w.html = filterHtml(uri, csp, nonce);
    w.onDidReceiveMessage((msg) => this.onMessage(msg).catch((e) => w.postMessage({ type: 'error', message: e.message })));
    this.panel.onDidDispose(() => { this.panel = null; });
  }

  /** The open recordings, for the overlay menu: [{id, name, centre}]. */
  recordings() {
    return [...this.provider.documents].filter((d) => d.desc).map((d) => ({ id: String(d.uri), name: path.basename(d.uri.fsPath), centre: d.desc.centerFreq || 0, rate: d.desc.sampleRate }));
  }

  send() {
    if (!this.panel || !this.current) return;
    const { taps, name, fs } = this.current;
    this.panel.webview.postMessage({ type: 'response', name, ...filter.display(taps, fs), recordings: this.recordings() });
  }

  async onMessage(msg) {
    if (msg.type === 'ready') this.send();
    else if (msg.type === 'rate') {
      const fs = parseSi(String(msg.value));
      if (!(fs > 0 && Number.isFinite(fs))) throw new Error(`not a sample rate: ${msg.value}`);
      this.current.fs = fs;
      await this.provider.context.globalState.update(RATE_KEY, fs);
      this.send();
    } else if (msg.type === 'overlay') this.overlay(msg.recording, msg.centre);
    else if (msg.type === 'clearOverlay') this.overlay(msg.recording, null);
  }

  /** Draws the response (at the recording's sample rate, `centre` Hz absolute) on recording `id`'s spectrum; null clears it. */
  overlay(id, centre) {
    const doc = [...this.provider.documents].find((d) => d.desc && String(d.uri) === id);
    if (!doc) { this.send(); throw new Error('that recording is no longer open'); }
    let overlay = null;
    if (centre !== null) {
      const c = parseFreq(String(centre));
      if (!Number.isFinite(c)) throw new Error(`not a frequency: ${centre}`);
      if (!(doc.desc.sampleRate > 0)) throw new Error(`${path.basename(doc.uri.fsPath)} has no sample rate yet (Metadata…)`);
      const d = filter.display(this.current.taps, doc.desc.sampleRate, 8192);
      overlay = { name: this.current.name, f: d.freq.map((f) => f + c), db: d.magDb };
      if (!d.complex) { // a real filter's response is symmetric: draw both sides
        const neg = d.freq.slice(1).reverse().map((f) => c - f);
        overlay = { name: overlay.name, f: [...neg, ...overlay.f], db: [...d.magDb.slice(1).reverse(), ...d.magDb] };
      }
    }
    for (const s of doc.sessions || []) s.post({ type: 'filterOverlay', overlay });
  }
}

/** The panel page. */
function filterHtml(uri, csp, nonce) {
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('filter.css')}">
</head><body>
<div id="bar">
  <label>Sample rate <input id="rate" size="10" title="Hz; SI suffixes allowed (2.4M); 1 = normalised (cycles / sample)"></label>
  <label><input type="checkbox" id="db" checked> dB</label>
  <span id="overlay" hidden>
    Overlay on <select id="rec"></select> at <input id="centre" size="12" title="absolute centre frequency, Hz (SI suffixes allowed)">
    <button id="draw">Draw</button><button id="clear">Clear</button>
  </span>
</div>
<div id="summary"></div>
<div id="plots">
  <div><canvas id="mag"></canvas></div>
  <div><canvas id="phase"></canvas></div>
  <div><canvas id="gd"></canvas></div>
</div>
<div id="err"></div>
<script nonce="${nonce}" src="${uri('filter.js')}"></script>
</body></html>`;
}

module.exports = { FilterPanel, filterHtml, pickTaps, parseFreq };
