'use strict';
// The IQ viewer custom editor: one IqDocument per recording (its descriptor), one webview panel + ViewerSession (session.js)
// per open editor. This file is the VS Code glue: panel setup, clipboard, metadata prompts and the sidecar.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const vscode = require('vscode');
const formats = require('./iq/formats');
const numpy = require('./iq/numpy');
const { RecordingWatcher, watchedPaths } = require('./watch');
const runner = require('./runner');

/** Marks a tool folder in use (tools.cleanTemp removes folders untouched for a day). */
function touch(dir) { const now = new Date(); fs.utimesSync(dir, now, now); }

/** Identifies a recording's contents on disk: changes when its data or metadata file is rewritten. */
function recordingStamp(desc) {
  return [desc.dataPath, desc.metaPath].filter(Boolean).map((f) => { try { const st = fs.statSync(f); return `${st.ino}:${st.size}:${st.mtimeMs}`; } catch { return 'gone'; } }).join('|');
}
const { parseDatatype } = require('./iq/datatypes');
const { ViewerSession, viewerHtml, errorHtml, viewState } = require('./session');
const { parseSi, formatHz } = require('./util');
const extract = require('./extract');
const tools = require('./tools');
const candidates = require('./candidates');
const compare = require('./compare');
const score = require('./score');

const candidatesKey = (dataPath) => `rftoolbench.candidates:${dataPath}`;
const viewKey = (dataPath) => `rftoolbench.view:${dataPath}`;
const rememberView = () => vscode.workspace.getConfiguration('rftoolbench').get('rememberView', true);
const { samePath } = runner;
/** A recording's identity for Compare With: its file and, in an .npz, its array. */
const keyOf = (desc) => runner.norm(desc.key || desc.dataPath);
const RERUN_STOP_MS = 3000; // a rerun waits this long for Ctrl+C to stop the last command before closing its terminal
const INTEGRATION_WAIT_MS = 3000; // and a new terminal this long for its shell integration

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether the run's last command (sent with shell integration) is still running in its terminal. */
const running = (run) => !!(run.execution && run.terminal && run.terminal.exitStatus === undefined);

/** Follows `execution` in `terminal` until it ends or the terminal closes (VS Code then announces no end): run.execution
 *  and run.executionDone (settling then) are cleared, the listeners dropped. */
function track(run, terminal, execution) {
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  const finish = () => {
    end.dispose(); close.dispose();
    if (run.execution === execution) { run.execution = null; run.executionDone = null; }
    settle();
  };
  const end = vscode.window.onDidEndTerminalShellExecution((e) => { if (e.execution === execution) finish(); });
  const close = vscode.window.onDidCloseTerminal ? vscode.window.onDidCloseTerminal((t) => { if (t === terminal) finish(); }) : { dispose() {} };
  run.execution = execution;
  run.executionDone = done;
}

/** The terminal's shell integration, waiting for a new terminal's to start; null when it has none (an old VS Code, a shell it
 *  does not support, cmd.exe, or turned off in the settings: not waited for). A terminal found without it once is not waited
 *  for again. */
async function shellIntegration(terminal) {
  if (terminal.shellIntegration) return terminal.shellIntegration;
  if (terminal.rftbNoIntegration || !vscode.window.onDidChangeTerminalShellIntegration) return null;
  if (vscode.workspace.getConfiguration('terminal.integrated').get('shellIntegration.enabled', true) === false
    || /(^|[\\/])cmd(\.exe)?$/i.test(vscode.env.shell || '')) return null;
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(timer); sub.dispose(); if (!v) terminal.rftbNoIntegration = true; resolve(v); };
    const sub = vscode.window.onDidChangeTerminalShellIntegration((e) => { if (e.terminal === terminal) done(e.shellIntegration); });
    const timer = setTimeout(() => done(terminal.shellIntegration || null), INTEGRATION_WAIT_MS);
  });
}
const nameOf = (desc) => `${path.basename(desc.dataPath)}${desc.member ? ` [${desc.member}]` : ''}`;
/** Sizes and change times of a description's files: a compared recording not open in a viewer is read again when they change. */
function stampOf(desc) {
  // sidecarWrite: an .npz array's own sidecar, which takes over from the whole file's once it is written
  return [desc.dataPath, desc.metaPath, desc.sidecarPath, desc.sidecarWrite].filter(Boolean).map((p) => { try { const st = fs.statSync(p); return `${st.size}:${st.mtimeMs}`; } catch { return '-'; } }).join('|');
}
const JSON_FILTER = { 'Candidates (JSON)': ['json'], 'All files': ['*'] };

/** For an .npz holding several IQ arrays, asks which to show, the one viewed last first (dismissing it shows that one).
 *  `memory`: workspaceState. With `current` (switching arrays), that one is marked as shown and dismissing changes nothing.
 *  -> its name, or undefined (not an .npz of several arrays; or dismissed while switching). */
async function pickNpzArray(file, memory, current = null) {
  if (path.extname(file).toLowerCase() !== '.npz') return undefined;
  const { arrays } = numpy.npzContents(file);
  if (arrays.length < 2) return undefined;
  const key = `rftoolbench.npzArray:${file}`, last = memory.get(key, null);
  const items = arrays.map((a) => ({
    label: a.name, description: `${a.descr} (${a.shape.join(', ')})${a.name === current ? ' · showing' : !current && a.name === last ? ' · viewed last' : ''}`,
    detail: `${a.count.toLocaleString()} samples as ${a.code}`,
  }));
  if (current) items.sort((a, b) => Number(a.label === current) - Number(b.label === current)); // the others first
  else items.sort((a, b) => Number(b.label === last) - Number(a.label === last));
  const pick = await vscode.window.showQuickPick(items, { title: `${path.basename(file)}: ${current ? 'show which array?' : 'which array?'}`, placeHolder: 'The arrays that hold IQ samples' });
  if (current) return pick ? pick.label : undefined; // switching: remembered once the switch is made
  const name = pick ? pick.label : items[0].label;
  await memory.update(key, name);
  return name;
}

class IqDocument {
  /** `error`: why the recording could not be described (the editor then shows an error page instead of the viewer). */
  constructor(uri, desc, error = null) {
    this.uri = uri;
    this.desc = desc;
    this.error = error;
    this.sessions = new Set();
  }
  dispose() {}
}

class IqEditorProvider {
  constructor(context, pool) {
    this.context = context;
    this.pool = pool;
    this.active = null; // the IqDocument of the focused viewer (editMetadata command)
    this.documents = new Set(); // IqDocuments with a viewer open
    // Compare With: recording dataPath -> {other (its dataPath), name, offset (s, by hand; null: worked out), linked, linkZoom}.
    // A linked pair has an entry each way, the offsets opposite.
    this.compares = new Map();
    this.otherDescs = new Map(); // dataPath -> {desc, stamp}: a compared recording not open in a viewer
    this.otherWatchers = new Map(); // dataPath -> RecordingWatcher on a compared recording, while anything compares with it
  }

  // ---------------------------------------------------------------- Compare With

  /** Compare the focused viewer's recording with another (`uri`, else picked): its spectrum as a second trace, lined up in time
   *  and absolute frequency (compare.js); optionally opened beside, playheads (and zoom) linked. */
  async compareWith(uri, doc = this.active) {
    if (!doc || !doc.desc) { vscode.window.showErrorMessage('RF Toolbench: focus the IQ viewer of the recording to compare first.'); return; }
    if (!uri) {
      const picked = await vscode.window.showOpenDialog({ title: `Compare ${path.basename(doc.desc.dataPath)} with`, canSelectMany: false, defaultUri: vscode.Uri.file(path.dirname(doc.desc.dataPath)) });
      if (!picked) return;
      uri = picked[0];
    }
    let other;
    try {
      // a recording open in a viewer: as it is shown there (its .npz array, metadata entered for this session)
      other = this.openDesc(uri.fsPath) || formats.describe(uri.fsPath);
      if (other.missing.length) throw new Error(`${path.basename(uri.fsPath)}: ${other.missing.join(' and ')} unknown: open it and set them with Metadata… first`);
    } catch (e) { vscode.window.showErrorMessage(`RF Toolbench: ${e.message}`); return; }
    if (keyOf(other) === keyOf(doc.desc)) { vscode.window.showErrorMessage('RF Toolbench: that is the recording already shown.'); return; }
    const how = await vscode.window.showQuickPick([
      { label: 'Spectrum trace', description: 'its spectrum over this one, at the same time and absolute frequency', mode: 'trace' },
      { label: 'Open beside, linked playhead', description: 'and the trace in both', mode: 'linked' },
      { label: 'Open beside, linked playhead and zoom', description: 'moving or zooming one moves the other', mode: 'zoom' },
    ], { title: `Compare with ${nameOf(other)}` });
    if (!how) return;
    this.otherDescs.set(keyOf(other), { desc: other, stamp: stampOf(other) });
    const linked = how.mode !== 'trace', linkZoom = how.mode === 'zoom';
    const entry = (d) => ({ other: keyOf(d), path: d.dataPath, member: d.member || null, name: nameOf(d), offset: null, linked, linkZoom });
    this.setCompare(doc.desc, entry(other));
    if (linked) {
      this.setCompare(other, entry(doc.desc));
      if (!this.openDesc(other.dataPath, other.member)) {
        await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(other.metaPath || other.dataPath), 'rftoolbench.iqViewerOptional', vscode.ViewColumn.Beside);
      }
    }
  }

  /** The description of `dataPath` (array `member`, else any) as an open viewer shows it, or null. */
  openDesc(dataPath, member) {
    for (const d of this.documents) {
      if (d.desc && !d.desc.missing.length && (samePath(d.desc.dataPath, dataPath) || (d.desc.metaPath && samePath(d.desc.metaPath, dataPath)))
        && (member === undefined || (d.desc.member || null) === (member || null))) return d.desc;
    }
    return null;
  }

  /** Records (entry null: removes) what recording `desc` is compared with and tells its open viewers. Whatever it was linked
   *  with before, and that still points back at it, is let go. */
  setCompare(desc, entry) {
    const key = keyOf(desc), old = this.compares.get(key);
    if (old && old.linked && (!entry || old.other !== entry.other)) {
      const back = this.compares.get(old.other);
      if (back && back.other === key) { this.compares.delete(old.other); this.refreshCompare(old.other); }
    }
    if (entry) this.compares.set(key, entry); else this.compares.delete(key);
    this.refreshCompare(key);
    this.watchOthers();
  }
  /** A watcher on each compared recording that is not open in a viewer (one that is has its own, whose reload refreshes the
   *  viewers comparing with it), while a viewer comparing with it is open; so those viewers see its changes. None with
   *  rftoolbench.autoReload off. */
  watchOthers() {
    if (this.disposed) return;
    const wanted = new Map();
    const open = new Set([...this.documents].filter((d) => d.desc && d.sessions.size).map((d) => keyOf(d.desc)));
    if (vscode.workspace.getConfiguration('rftoolbench').get('autoReload', true)) {
      for (const [k, e] of this.compares) if (open.has(k) && !open.has(e.other)) wanted.set(e.other, e);
    }
    // A hand-over (its viewer opened or closed) can fall inside a watcher's settling time, losing a change; and a viewer's
    // description can hold metadata entered for the session, which the file's does not: the comparers read it again
    const handedOver = [];
    for (const [key, w] of this.otherWatchers) if (!wanted.has(key)) { w.dispose(); this.otherWatchers.delete(key); this.otherDescs.delete(key); handedOver.push(key); }
    for (const [key, e] of wanted) {
      if (this.otherWatchers.has(key)) continue;
      const cached = this.otherDescs.get(key);
      if (cached) cached.stamp = null; // read it again
      handedOver.push(key);
      let paths;
      // unreadable now: watch for it to come back, metadata too
      try { paths = watchedPaths(this.describeOther(e)); } catch { paths = [e.path, e.path.replace(/\.sigmf-data$/i, '.sigmf-meta'), `${e.path}.meta.json`]; }
      this.otherWatchers.set(key, new RecordingWatcher(paths, () => this.othersChanged(key)));
    }
    for (const key of handedOver) this.othersChanged(key);
  }
  /** Recording `key`'s description changed: the viewers comparing with it see the new one (its centre, rate, length). */
  othersChanged(key) {
    for (const [k, e] of this.compares) if (e.other === key) this.refreshCompare(k);
  }
  refreshCompare(key) {
    for (const d of this.documents) if (d.desc && keyOf(d.desc) === key) for (const s of d.sessions) this.applyCompare(d, s);
  }
  applyCompare(document, session) {
    const e = document.desc && this.compares.get(keyOf(document.desc));
    session.setCompare(e ? { ...e, desc: () => this.describeOther(e) } : null);
  }
  /** A compared recording's description: its viewer's (kept up to date) if open, else read again when its files changed (and
   *  the workers' handles on the old file closed). */
  describeOther(e) {
    for (const d of this.documents) if (d.desc && keyOf(d.desc) === e.other && !d.desc.missing.length) return d.desc;
    const c = this.otherDescs.get(e.other);
    if (c && stampOf(c.desc) === c.stamp) return c.desc;
    if (c) this.pool.closeFiles(c.desc.dataPath);
    const desc = formats.describe(c ? c.desc.metaPath || c.desc.dataPath : e.path, { member: e.member || undefined });
    this.otherDescs.set(e.other, { desc, stamp: stampOf(desc) });
    return desc;
  }
  /** The webview's Compare messages: clear, set the offset, and the linked playhead / zoom. */
  async compareMessage(document, msg) {
    const here = keyOf(document.desc), e = this.compares.get(here);
    if (!e) return;
    const linkedBack = () => { const b = this.compares.get(e.other); return b && b.linked && b.other === here ? b : null; };
    if (msg.type === 'compareClear') {
      const back = linkedBack();
      this.setCompare(document.desc, null);
      if (back) { this.compares.delete(e.other); this.refreshCompare(e.other); }
    } else if (msg.type === 'compareOffset') {
      const v = await vscode.window.showInputBox({
        title: `Where ${e.name} starts on this recording's time axis`,
        prompt: 's (negative: before this one starts); empty: work it out again (extraction, core:datetime, or together)',
        value: e.offset === null ? '' : String(e.offset),
        validateInput: (t) => (t.trim() === '' || Number.isFinite(Number(t)) ? null : 'a number of seconds'),
      });
      // stopped or changed while the box was open: leave it as it now is
      if (v === undefined || this.compares.get(here) !== e) return;
      const offset = v.trim() === '' ? null : Number(v), back = linkedBack();
      this.compares.set(here, { ...e, offset });
      this.refreshCompare(here);
      if (back) { this.compares.set(e.other, { ...back, offset: offset === null ? null : -offset }); this.refreshCompare(e.other); }
    } else if (msg.type === 'linkCursor' || msg.type === 'linkView') {
      if (!linkedBack() || (msg.type === 'linkView' && !e.linkZoom)) return;
      let off;
      try { off = compare.align(document.desc, this.describeOther(e), { offset: e.offset, describe: (p, member) => formats.describe(p, { member }) }).offset; } catch { return; }
      for (const d of this.documents) {
        if (!d.desc || keyOf(d.desc) !== e.other) continue;
        for (const s of d.sessions) {
          s.post(msg.type === 'linkCursor' ? { type: 'linkTime', t: msg.t - off } : { type: 'linkView', t0: msg.t0 - off, t1: msg.t1 - off, f0: msg.f0, f1: msg.f1 });
        }
      }
    }
  }

  /** Explorer command on a candidates file: open the recording it came from with the candidates over it (or show them in its
   *  viewer if that is already open). The recording comes from the file (candidates.js), else the user picks it. */
  async openCandidates(uri) {
    if (!uri) {
      const picked = await vscode.window.showOpenDialog({ title: 'Candidates file', canSelectMany: false, filters: JSON_FILTER });
      if (!picked) return;
      uri = picked[0];
    }
    let list;
    try { list = candidates.load(uri.fsPath); } catch (e) { vscode.window.showErrorMessage(`RF Toolbench: ${e.message}`); return; }
    let recording = list.recording && fs.existsSync(list.recording) ? list.recording : null;
    if (!recording) {
      const why = list.recording ? `${list.recording} is not available` : 'the file does not name its recording';
      const picked = await vscode.window.showOpenDialog({
        title: `Recording for ${path.basename(uri.fsPath)} (${why})`, canSelectMany: false,
        defaultUri: vscode.Uri.file(path.dirname(list.recording || uri.fsPath)),
      });
      if (!picked) return;
      recording = picked[0].fsPath;
    }
    let dataPath;
    try { dataPath = formats.describe(recording).dataPath; } catch (e) {
      vscode.window.showErrorMessage(`RF Toolbench: cannot open ${path.basename(recording)}: ${e.message}`);
      return;
    }
    await this.context.workspaceState.update(candidatesKey(dataPath), uri.fsPath);
    for (const d of this.documents) if (d.desc.dataPath === dataPath) for (const s of d.sessions) s.showCandidates(uri.fsPath);
    await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(recording), 'rftoolbench.iqViewerOptional');
  }

  async pickCandidates(document) {
    const last = this.context.workspaceState.get(candidatesKey(document.desc.dataPath), null)
      || this.context.workspaceState.get('rftoolbench.candidatesDir', null);
    const start = last ? path.dirname(last) : (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || path.dirname(document.uri.fsPath));
    const picked = await vscode.window.showOpenDialog({
      title: `Candidates to show over ${path.basename(document.uri.fsPath)}`, canSelectMany: false, filters: JSON_FILTER,
      defaultUri: vscode.Uri.file(last && last.endsWith('.json') ? last : start),
    });
    if (!picked) return null;
    await this.context.workspaceState.update('rftoolbench.candidatesDir', picked[0].fsPath);
    return picked[0].fsPath;
  }

  async openCustomDocument(uri) {
    let desc, member;
    try {
      member = await pickNpzArray(uri.fsPath, this.context.workspaceState);
      desc = formats.describe(uri.fsPath, { member });
    } catch (e) { const doc = new IqDocument(uri, null, e.message); doc.member = member; return doc; }
    if (desc.missing.length) desc = (await promptMetadata(desc)) || desc;
    return new IqDocument(uri, desc);
  }

  async resolveCustomEditor(document, panel) {
    if (document.error) this.showError(document, panel); else this.showViewer(document, panel);
  }

  /** The page shown when the recording could not be read: the reason, hints, and Try again / Reopen with… buttons. */
  showError(document, panel) {
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [] };
    const nonce = crypto.randomBytes(16).toString('base64');
    const csp = `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';`;
    const file = document.uri.fsPath;
    const metaPath = /\.sigmf-(meta|data)$/i.test(file) ? file.replace(/\.sigmf-(meta|data)$/i, '.sigmf-meta') : null;
    webview.html = errorHtml(path.basename(file), document.error, csp, nonce, { metaPath: metaPath && fs.existsSync(metaPath) ? metaPath : null });
    const sub = webview.onDidReceiveMessage(async (m) => {
      if (m.type === 'retry') {
        let desc;
        try { desc = formats.describe(file, { member: document.member || (await pickNpzArray(file, this.context.workspaceState)) }); } catch (e) {
          document.error = e.message;
          this.showError(document, panel);
          sub.dispose();
          vscode.window.showWarningMessage(`RF Toolbench: still cannot open ${path.basename(file)}: ${e.message}`);
          return;
        }
        if (desc.missing.length) desc = (await promptMetadata(desc)) || desc;
        document.desc = desc;
        document.error = null;
        this.othersChanged(keyOf(desc));
        sub.dispose();
        this.showViewer(document, panel);
      } else if (m.type === 'openMeta' && metaPath) {
        vscode.window.showTextDocument(vscode.Uri.file(metaPath), { viewColumn: vscode.ViewColumn.Beside });
      } else if (m.type === 'reopenWith') {
        vscode.commands.executeCommand('workbench.action.reopenWithEditor', document.uri);
      }
    });
    panel.onDidDispose(() => sub.dispose());
  }

  showViewer(document, panel) {
    const webview = panel.webview;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = crypto.randomBytes(16).toString('base64');
    const csp = `default-src 'none'; img-src ${webview.cspSource} data: blob:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';`;
    webview.html = viewerHtml((f) => webview.asWebviewUri(vscode.Uri.joinPath(media, f)), csp, nonce);
    const session = new ViewerSession(this.pool, () => document.desc, (m) => webview.postMessage(m), {
      fileName: path.basename(document.uri.fsPath),
      maxFft: () => vscode.workspace.getConfiguration('rftoolbench').get('maxFftSize', 262144),
      settings: () => ({ colormap: vscode.workspace.getConfiguration('rftoolbench').get('colormap', 'nightfire') }),
      // markers and band labels, per recording, kept in the workspace (not written next to the recording)
      loadMarks: () => this.context.workspaceState.get(`rftoolbench.marks:${document.desc.key}`, null),
      // zoom, playhead and colour range, per recording, also in the workspace
      loadView: () => (rememberView() ? this.context.workspaceState.get(viewKey(document.desc.key), null) : null),
      candidatesFile: () => this.context.workspaceState.get(candidatesKey(document.desc.dataPath), null),
      rememberCandidates: (file) => this.context.workspaceState.update(candidatesKey(document.desc.dataPath), file || undefined),
      pickCandidates: () => this.pickCandidates(document),
      handlers: {
        copy: async (msg) => {
          await vscode.env.clipboard.writeText(msg.text);
          vscode.window.setStatusBarMessage(`RF Toolbench: ${msg.what || 'text'} copied`, 3000);
        },
        editMetadata: () => this.editMetadata(document),
        extract: (msg) => this.extract(document, msg.candidate),
        extractAll: (msg) => this.extractAll(document, msg.items),
        runTool: (msg) => this.runTool(document, msg.candidate),
        saveView: (msg) => (rememberView() ? this.context.workspaceState.update(viewKey(document.desc.key), viewState(msg.state)) : undefined),
        saveMarks: (msg) => this.context.workspaceState.update(`rftoolbench.marks:${document.desc.key}`, { markers: msg.markers, bands: msg.bands, mask: msg.mask || null }),
        error: (msg) => console.error('rftoolbench webview:', msg.message),
        compareWith: () => this.compareWith(null, document),
        compareClear: (msg) => this.compareMessage(document, msg),
        compareOffset: (msg) => this.compareMessage(document, msg),
        linkCursor: (msg) => this.compareMessage(document, msg),
        linkView: (msg) => this.compareMessage(document, msg),
        addTruth: (msg) => this.addTruth(document, msg),
        saveScore: () => this.saveScore(document, session),
      },
    });
    document.sessions.add(session);
    if (document.desc) this.applyCompare(document, session);
    this.watch(document);
    this.documents.add(document);
    this.watchOthers(); // this recording open: no separate watcher on it; one comparing it may now need one
    // a page being replaced (Show Another Array) can still send its last saveMarks / saveView: until this page says it is
    // ready, those are the old page's and would land under the new array's key
    let pageReady = false;
    const sub = webview.onDidReceiveMessage((m) => {
      if (m && m.type === 'ready') pageReady = true;
      else if (!pageReady && m && (m.type === 'saveMarks' || m.type === 'saveView')) return;
      return session.handle(m);
    });
    const track = () => { if (panel.active) this.active = document; };
    track();
    const viewSub = panel.onDidChangeViewState(track); // (not viewState: that names the saved-view helper saveView uses)
    // the page's session alone, leaving the panel (switchArray shows a new page in it)
    session.panel = panel;
    session.detach = () => { sub.dispose(); viewSub.dispose(); closed.dispose(); document.sessions.delete(session); session.dispose(); };
    const closed = panel.onDidDispose(() => {
      session.detach();
      if (!document.sessions.size) { this.documents.delete(document); if (document.watcher) { document.watcher.dispose(); document.watcher = null; } }
      this.watchOthers();
      if (this.active === document && !document.sessions.size) this.active = null;
    });
  }

  /** Shows another array of the active (or given) .npz recording in its viewers, in place: that array's metadata, markers,
   *  view and comparison, as if it had been picked when opening. */
  async switchArray(document = this.active) {
    if (!document) { vscode.window.showWarningMessage('RF Toolbench: open a recording in the IQ viewer first.'); return; }
    const file = document.uri.fsPath, current = document.desc ? document.desc.member : document.member;
    let arrays = [];
    try { if (path.extname(file).toLowerCase() === '.npz') arrays = numpy.npzContents(file).arrays; } catch { /* unreadable: said below */ }
    if (arrays.length < 2) { vscode.window.showInformationMessage(`RF Toolbench: ${path.basename(file)} holds no other IQ array to show.`); return; }
    const member = await pickNpzArray(file, this.context.workspaceState, current || null);
    if (!member || member === current) return;
    let desc;
    try { desc = formats.describe(file, { member }); } catch (e) { vscode.window.showErrorMessage(`RF Toolbench: cannot show ${member}: ${e.message}`); return; }
    if (desc.missing.length) { const entered = await promptMetadata(desc); if (!entered) return; desc = entered; } // cancelled: stay
    await this.context.workspaceState.update(`rftoolbench.npzArray:${file}`, member);
    document.member = member;
    document.desc = desc;
    document.error = null;
    if (document.watcher) document.watcher.setPaths(watchedPaths(desc));
    for (const s of [...document.sessions]) { s.detach(); this.showViewer(document, s.panel); }
  }

  /** What extraction needs from the settings for this recording. */
  extractSetup(document) {
    const cfg = vscode.workspace.getConfiguration('rftoolbench');
    const desc = document.desc;
    const roots = [...(vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath), path.dirname(desc.dataPath)];
    const options = (outputRate) => ({
      bandwidth_margin: cfg.get('extract.bandwidthMargin', 2), output_rate: outputRate, guard_s: cfg.get('extract.guardSeconds', 0),
    });
    return { cfg, desc, roots, margin: Math.max(1, cfg.get('extract.bandwidthMargin', 2)), options };
  }

  /** Asks for the output sample rate. -> null (the decimated rate), a rate in Hz, or undefined if cancelled. */
  async pickOutputRate(desc, bandwidthHz, margin, title) {
    const decimation = Math.max(1, Math.floor(desc.sampleRate / (bandwidthHz * margin)));
    const autoRate = desc.sampleRate / decimation;
    // a rate under the bandwidth keeps only the middle of the signal: offered, but said so, and last
    const fixed = (r) => (r < bandwidthHz
      ? { label: `$(warning) ${r / 1e3} ksps`, description: `cuts the ${formatHz(bandwidthHz)} selection to its middle ${formatHz(r)}`, value: r, cut: true }
      : { label: `${r / 1e3} ksps`, description: 'exact, polyphase resampling after decimation', value: r });
    const fixedRates = [48000, 96000].map(fixed).sort((x, y) => !!x.cut - !!y.cut);
    const rate = await vscode.window.showQuickPick([
      { label: `Decimated rate: ${formatHz(autoRate).replace('Hz', 'sps')}`, description: `decimate by ${decimation} (bandwidth × ${margin})`, value: null },
      ...fixedRates.filter((x) => !x.cut),
      { label: 'Exact rate…', value: 'custom' },
      ...fixedRates.filter((x) => x.cut),
    ], { title });
    if (!rate) return undefined;
    if (rate.value !== 'custom') return rate.value;
    const v = await vscode.window.showInputBox({
      title: 'Exact output sample rate', prompt: `e.g. 48k, 25k, 1.2M (the selection is ${formatHz(bandwidthHz)} wide: a lower rate keeps only its middle)`,
      validateInput: (t) => (parseSi(t) > 0 ? null : 'a positive rate'),
    });
    return v === undefined ? undefined : parseSi(v);
  }

  /** Extract every candidate in `items` (the viewer's filtered list) into one folder, one after another, with one progress
   *  notification. Failures are listed at the end; the rest are kept. */
  async extractAll(document, items) {
    if (!items || !items.length) { vscode.window.showWarningMessage('RF Toolbench: no candidates to extract.'); return; }
    const { cfg, desc, roots, margin, options } = this.extractSetup(document);
    const widest = Math.max(...items.map((c) => c.f1 - c.f0));
    const outputRate = await this.pickOutputRate(desc, widest, margin, `Extract ${items.length} candidates: output sample rate (the decimated rate is set by the widest, ${formatHz(widest)})`);
    if (outputRate === undefined) return;
    const base = cfg.get('extract.directory') || this.context.globalState.get('rftoolbench.extractDir') || path.join(roots[0], 'extracts');
    const picked = await vscode.window.showOpenDialog({
      title: `Folder for ${items.length} extracted signals`, openLabel: 'Extract here', canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
      defaultUri: vscode.Uri.file(base),
    });
    if (!picked) return;
    const outputDir = picked[0].fsPath;
    await this.context.globalState.update('rftoolbench.extractDir', outputDir);
    const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Extracting ${items.length} signals`, cancellable: true }, (progress, token) => {
      const abort = new AbortController();
      token.onCancellationRequested(() => abort.abort());
      let last = 0;
      return extract.runBatch({
        desc, items, options: options(outputRate), outputDir, signal: abort.signal,
        onProgress: (p, i, n) => { progress.report({ increment: (p - last) * 100, message: `${Math.min(i + 1, n)} of ${n}` }); last = p; },
      });
    });
    const parts = [`${result.done.length} extracted`];
    if (result.failed.length) parts.push(`${result.failed.length} failed (${result.failed.slice(0, 3).map((f) => `${f.id}: ${f.error}`).join('; ')}${result.failed.length > 3 ? '; …' : ''})`);
    if (result.cancelled) parts.push('cancelled');
    const show = result.failed.length ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    const pick = await show(`RF Toolbench: ${parts.join(', ')} in ${path.basename(outputDir)}`, ...(result.done.length ? ['Reveal in Explorer'] : []));
    if (pick === 'Reveal in Explorer') vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(result.done[0].meta_path));
  }

  async extract(document, candidate) {
    const { cfg, desc, roots, margin, options } = this.extractSetup(document);
    const outputRate = await this.pickOutputRate(desc, candidate.bandwidth_hz, margin,
      `Extract ${formatHz(candidate.frequency_hz)}, ${formatHz(candidate.bandwidth_hz)} wide, ${(candidate.end_time_s - candidate.start_time_s).toFixed(3)} s: output sample rate`);
    if (outputRate === undefined) return;
    const dirSetting = cfg.get('extract.directory');
    const lastDir = this.context.globalState.get('rftoolbench.extractDir');
    const dir = dirSetting || lastDir || path.join(roots[0], 'extracts');
    const target = await vscode.window.showSaveDialog({
      title: 'Save the extracted signal as SigMF', saveLabel: 'Extract',
      defaultUri: vscode.Uri.file(path.join(dir, extract.defaultStem(desc, candidate) + '.sigmf-meta')),
      filters: { SigMF: ['sigmf-meta'] },
    });
    if (!target) return;
    const outputBase = target.fsPath.replace(/\.sigmf-(meta|data)$/i, '');
    await this.context.globalState.update('rftoolbench.extractDir', path.dirname(outputBase));
    let done;
    try {
      done = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Extracting ${path.basename(outputBase)}`, cancellable: true }, (progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        let last = 0;
        return extract.runExtraction({
          desc, candidate, options: options(outputRate), outputBase, signal: abort.signal,
          onProgress: (p) => { progress.report({ increment: (p - last) * 100, message: `${Math.round(p * 100)}%` }); last = p; },
        });
      });
    } catch (e) {
      if (e.message !== 'cancelled') vscode.window.showErrorMessage(`RF Toolbench: extraction failed: ${e.message}`);
      return;
    }
    const meta = vscode.Uri.file(done.meta_path);
    await vscode.commands.executeCommand('vscode.openWith', meta, 'rftoolbench.iqViewer', vscode.ViewColumn.Beside);
    const note = `${done.num_samples.toLocaleString()} samples at ${formatHz(done.sample_rate_hz).replace('Hz', 'sps')}`;
    const pick = await vscode.window.showInformationMessage(`Extracted ${path.basename(done.meta_path)}: ${note}`, 'Reveal in Explorer', 'Copy path');
    if (pick === 'Reveal in Explorer') vscode.commands.executeCommand('revealInExplorer', meta);
    if (pick === 'Copy path') vscode.env.clipboard.writeText(done.meta_path);
  }

  /** Runs a configured external tool (rftoolbench.tools) on the box: extracts it to a temporary SigMF at the decimated rate,
   *  then runs the tool's command, placeholders filled, in a terminal. */
  async runTool(document, candidate) {
    const cfg = vscode.workspace.getConfiguration('rftoolbench');
    const { tools: list, problems } = tools.validateTools(cfg.get('tools'));
    if (problems.length) vscode.window.showWarningMessage(`RF Toolbench: rftoolbench.tools: ${problems.join('; ')}`);
    if (!list.length) {
      const pick = await vscode.window.showInformationMessage(
        'RF Toolbench: no external tools are set up. Add {"name", "command"} entries to rftoolbench.tools; the command can use '
        + Object.keys(tools.PLACEHOLDERS).map((k) => `\${${k}}`).join(', ') + '.', 'Open settings');
      if (pick) vscode.commands.executeCommand('workbench.action.openSettingsJson');
      return;
    }
    const tool = list.length === 1 ? list[0] : (await vscode.window.showQuickPick(
      list.map((t) => ({ label: t.name, detail: t.command, tool: t })), { title: 'Run which tool on the box?' }))?.tool;
    if (!tool) return;
    tools.cleanTemp(os.tmpdir());
    const run = { document, member: document.desc.member || null, candidate, tool, dir: fs.mkdtempSync(path.join(os.tmpdir(), tools.TEMP_PREFIX)), desc: null, done: null, stamp: null, terminal: null, extractions: 0 };
    try { // a typo in a placeholder, or a path this shell cannot take: say so before spending an extraction on it
      const dummy = Object.fromEntries(Object.keys(tools.PLACEHOLDERS).map((k) => [k, run.dir]));
      tools.expand(tool.command, { ...dummy, output: runner.outputPath(run.dir, tool) }, tools.shellKind(vscode.env.shell));
    } catch (e) {
      fs.rmSync(run.dir, { recursive: true, force: true });
      vscode.window.showErrorMessage(`RF Toolbench: ${tool.name}: ${e.message}`);
      return;
    }
    if (!(await this.launchTool(run))) { this.stopOutput(run); fs.rmSync(run.dir, { recursive: true, force: true }); return; }
    this.expireOutput(run);
    const choice = await vscode.window.showInformationMessage(
      `RF Toolbench: ${tool.name} is running in the terminal${run.outWatcher ? '; its ${output} opens here when it is written' : ''}.`, 'Rerun on save');
    if (choice) await this.bindRerun(run);
  }

  /** A run that is not bound watches for its output for 30 minutes more. */
  expireOutput(run) {
    clearTimeout(run.expire);
    if (!run.outWatcher) return;
    run.expire = setTimeout(() => { if (this.rerun?.run !== run) this.stopOutput(run); }, 30 * 60 * 1000);
    run.expire.unref?.();
  }

  /** The recording a run works on now: the open document of its file (it may have been closed and opened again), else the
   *  run's own; and its description, read again if the file changed on disk without a reload (auto-reload off, tab closed). */
  runRecording(run) {
    const file = run.document.uri.fsPath;
    const document = [...this.documents].find((d) => d.desc && runner.samePath(d.uri.fsPath, file)) || run.document;
    let desc = document.desc;
    if ((desc.member || null) !== run.member) {
      // the viewer shows another array of the .npz now (Show Another Array): the box was drawn on the run's own array
      desc = formats.describe(file, { member: run.member });
      if (run.desc) desc = carryEntered(run.desc, desc);
      return { document, desc, stamp: recordingStamp(desc) };
    }
    const stamp = recordingStamp(desc);
    if (run.stamp && stamp !== run.stamp && desc === run.desc) {
      desc = carryEntered(desc, formats.describe(desc.dataPath, { member: desc.member }));
      document.desc = desc;
      this.pool.closeFiles(desc.dataPath);
      for (const s of document.sessions || []) s.reload();
      this.othersChanged(keyOf(desc));
    }
    return { document, desc, stamp: recordingStamp(desc) };
  }

  /** Runs `run` ({document, candidate, tool, dir}): extracts the box (again only when the recording changed, or the extraction
   *  is gone), fills in the placeholders and sends the command to the run's terminal (a new one if it was closed).
   *  -> false on failure. */
  async launchTool(run, { rerun = false } = {}) {
    try {
      const { document, desc, stamp } = this.runRecording(run);
      const { options } = this.extractSetup(document);
      fs.mkdirSync(run.dir, { recursive: true }); // tools.cleanTemp may have removed an idle one
      if (!run.done || run.desc !== desc || run.stamp !== stamp || !fs.existsSync(run.done.data_path)) {
        // a new name each time: the tool may still be reading the last one
        const outputBase = path.join(run.dir, `${extract.defaultStem(desc, run.candidate)}${run.extractions ? `_${run.extractions}` : ''}`);
        run.done = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Preparing the box for ${run.tool.name}`, cancellable: true }, (progress, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => abort.abort());
          return extract.runExtraction({ desc, candidate: run.candidate, options: options(null), outputBase, signal: abort.signal });
        });
        run.desc = desc;
        run.stamp = stamp;
        run.extractions++;
      }
      const output = runner.outputPath(run.dir, run.tool), usesOutput = /\$\{output\}/.test(run.tool.command);
      if (usesOutput) runner.prepareOutput(output, run.done, run.candidate);
      const command = tools.expand(run.tool.command, tools.variables(run.done, run.candidate, desc, output), tools.shellKind(vscode.env.shell));
      if (usesOutput) this.watchOutput(run, output);
      touch(run.dir);
      return await this.sendToTerminal(run, command, { rerun });
    } catch (e) {
      if (e.message !== 'cancelled') vscode.window.showErrorMessage(`RF Toolbench: ${run.tool.name}: ${e.message}`);
      return false;
    }
  }

  /** Sends `command` to the run's terminal (a new one if it was closed). With shell integration (VS Code 1.93+ and a shell it
   *  supports) the run knows when its command ends, and a rerun stops the last command if it is still running -- Ctrl+C, and
   *  a new terminal if that does not stop it in 3 s -- instead of queueing behind it (rftoolbench.rerunStopsRunning).
   *  Off, the rerun waits for the last to end (or its terminal to close, the setting to be turned on). A rerun whose binding
   *  was stopped while it waited does not run. Without shell integration, the command is typed into the terminal, which runs
   *  it after the last one ends. -> false when it did not run. */
  async sendToTerminal(run, command, { rerun = false } = {}) {
    const W = vscode.window, cfg = () => vscode.workspace.getConfiguration('rftoolbench');
    const stops = () => cfg().get('rerunStopsRunning', true);
    const stillBound = () => !rerun || (this.rerun && this.rerun.run === run); // a rerun stopped meanwhile does not run
    // queued (setting off): until the last ends, its terminal closes, the setting is turned on or the binding stopped
    while (running(run) && !stops()) {
      await Promise.race([run.executionDone, sleep(500)]);
      if (!stillBound()) return false;
    }
    if (running(run)) {
      const done = run.executionDone;
      run.terminal.sendText('\x03', false);
      const ended = await Promise.race([done.then(() => true), sleep(RERUN_STOP_MS).then(() => false)]);
      if (!ended && running(run)) { // ignores Ctrl+C (a GUI, a trap): its terminal goes, taking it along
        run.terminal.dispose();
        run.terminal = null;
      }
    } else if (rerun && stops() && run.untracked && run.terminal && run.terminal.exitStatus === undefined && run.terminal.shellIntegration) {
      // the last command went in before the shell integration started: it may still be running
      run.terminal.sendText('\x03', false);
      await sleep(500);
    }
    if (!stillBound()) return false;
    if (!run.terminal || run.terminal.exitStatus !== undefined) run.terminal = W.createTerminal({ name: `RF Toolbench: ${run.tool.name}`, cwd: run.dir });
    run.terminal.show(true);
    const integration = await shellIntegration(run.terminal);
    if (!integration || !W.onDidEndTerminalShellExecution) { run.terminal.sendText(command); run.untracked = true; return true; }
    run.untracked = false;
    track(run, run.terminal, integration.executeCommand(command));
    return true;
  }

  /** Opens the tool's ${output} beside the recording once it is written and reads (a SigMF output once both of its files are
   *  there); later writes reload it in place (auto-reload). */
  watchOutput(run, output) {
    if (run.outWatcher) return;
    run.outWatcher = new RecordingWatcher(runner.outputFiles(output), () => {
      if (![...runner.outputFiles(output)].every((f) => fs.existsSync(f))) return;
      const open = [...this.documents].find((d) => runner.samePath(d.uri.fsPath, output));
      if (open) { // open already: auto-reload refreshes it; with that off, refresh it here
        if (!open.watcher) this.reloadDocument(open);
        return;
      }
      try { formats.describe(output); } catch { return; } // half-written: wait for the next change
      vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(output), 'rftoolbench.iqViewerOptional', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true });
    });
  }

  stopOutput(run) {
    clearTimeout(run.expire);
    if (run.outWatcher) { run.outWatcher.dispose(); run.outWatcher = null; }
  }

  /** Reruns `run` whenever a chosen file (or any file) is saved, until stopped from the status bar. One binding at a time. */
  async bindRerun(run) {
    const open = (vscode.window.tabGroups?.all || []).flatMap((g) => g.tabs).map((t) => t.input?.uri).filter(Boolean);
    const uris = open.length ? open : vscode.workspace.textDocuments.map((d) => d.uri);
    const files = [...new Map(uris.filter((u) => u.scheme === 'file' && !runner.inside(u.fsPath, run.dir) && !runner.samePath(u.fsPath, run.document.uri.fsPath))
      .map((u) => [runner.norm(u.fsPath), u])).values()];
    const items = [
      ...files.map((u) => ({ label: path.basename(u.fsPath), description: vscode.workspace.asRelativePath(u), file: u.fsPath })),
      { label: 'Any file I save', description: 'every save in this window reruns it', file: null },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: `Rerun ${run.tool.name} on the box when this file is saved` });
    if (!pick) return;
    this.stopRerun();
    clearTimeout(run.expire);
    const binding = new runner.SaveBinding({ file: pick.file, ignoreDir: run.dir, rerun: () => this.launchTool(run, { rerun: true }) });
    const sub = vscode.workspace.onDidSaveTextDocument((d) => binding.saved(d.uri.fsPath));
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    const name = run.tool.name.replace(/\$\(/g, '$​('); // not an icon
    item.text = `$(sync) ${name} on save`;
    item.tooltip = `RF Toolbench reruns ${run.tool.name} on the box when ${pick.file ? path.basename(pick.file) : 'any file'} is saved. Click to stop.`;
    item.command = 'rftoolbench.stopRerun';
    item.show();
    const keepAlive = setInterval(() => { try { touch(run.dir); } catch { /* recreated on the next run */ } }, 3600 * 1000);
    keepAlive.unref?.();
    vscode.commands.executeCommand('setContext', 'rftoolbench.rerunBound', true);
    this.rerun = {
      run, binding,
      dispose: () => {
        binding.dispose(); sub.dispose(); item.dispose(); clearInterval(keepAlive);
        this.expireOutput(run); // a run still going may yet write its output
        vscode.commands.executeCommand('setContext', 'rftoolbench.rerunBound', false);
      },
    };
  }

  stopRerun() {
    if (!this.rerun) return;
    this.rerun.dispose();
    this.rerun = null;
  }

  /** rftoolbench.autoReload changed: start or stop watching every open recording. */
  autoReloadChanged() {
    const on = vscode.workspace.getConfiguration('rftoolbench').get('autoReload', true);
    for (const d of this.documents) {
      if (on) this.watch(d);
      else if (d.watcher) { d.watcher.dispose(); d.watcher = null; }
    }
    this.watchOthers();
  }

  dispose() {
    this.disposed = true;
    this.stopRerun();
    for (const w of this.otherWatchers.values()) w.dispose();
    this.otherWatchers.clear();
  }

  /** Starts watching an open recording's files (rftoolbench.autoReload), once per document. */
  watch(document) {
    if (document.watcher || !vscode.workspace.getConfiguration('rftoolbench').get('autoReload', true)) return;
    document.watcher = new RecordingWatcher(watchedPaths(document.desc), () => this.reloadDocument(document));
  }

  /** The recording's files changed on disk: read its description again and refresh every viewer of it in place. */
  reloadDocument(document) {
    const old = document.desc;
    let desc;
    try {
      desc = carryEntered(old, formats.describe(old.dataPath, { member: old.member }));
      // what the viewer was showing can no longer be worked out (a sidecar removed): keep showing it as it was
      const lost = desc.missing.filter((m) => !old.missing.includes(m));
      if (lost.length) throw new Error(`its ${lost.map((m) => (m === 'sampleRate' ? 'sample rate' : m)).join(' and ')} is no longer known (metadata removed?)`);
    } catch (e) {
      for (const s of document.sessions) s.reloadFailed(e.message);
      return;
    }
    this.pool.closeFiles(desc.dataPath);
    document.desc = desc;
    if (document.watcher) document.watcher.setPaths(watchedPaths(desc));
    for (const s of document.sessions) s.reload();
    this.othersChanged(keyOf(desc));
  }

  // ---------------------------------------------------------------- ground truth

  /** Adds the webview's boxes ({t0, t1, f0, f1 (absolute Hz), label?}) to the recording's ground truth: a SigMF annotation in its
   *  .sigmf-meta (only text is inserted: the rest of the file stays as it was), or its truth file. The choice is asked once per
   *  recording; a recording with a truth file, or without SigMF metadata, always uses the file (which scoring reads first). */
  async addTruth(document, msg) {
    const desc = document.desc;
    // boxes kept to the recording: its time span and band
    const fc = desc.centerFreq || 0, dur = desc.sampleCount / desc.sampleRate, half = desc.sampleRate / 2;
    const boxes = (msg.boxes || []).filter((b) => b && Number.isFinite(b.t0 + b.t1 + b.f0 + b.f1))
      .map((b) => ({ ...b, t0: Math.max(0, b.t0), t1: Math.min(dur, b.t1), f0: Math.max(fc - half, b.f0), f1: Math.min(fc + half, b.f1) }))
      .filter((b) => b.t1 > b.t0 && b.f1 > b.f0);
    if (!boxes.length) { vscode.window.showWarningMessage('RF Toolbench: the box lies outside the recording: nothing added to the truth.'); return; }
    const file = score.truthPath(desc), key = `rftoolbench.truthDest:${desc.dataPath}`;
    // scoring reads a truth file before the annotations: a new one starts with them, so they still count
    const annotated = score.annotationBoxes(desc);
    let dest = 'file', remember = null;
    if (desc.metaPath && /\.sigmf-meta$/i.test(desc.metaPath) && !fs.existsSync(file)) {
      dest = this.context.workspaceState.get(key);
      if (!dest) {
        const pick = await vscode.window.showQuickPick([
          { label: `Into ${path.basename(desc.metaPath)}`, description: 'as SigMF annotations (only adds to the file)', dest: 'sigmf' },
          { label: `Into ${path.basename(file)}`, description: annotated.length ? `a truth file beside it; its ${annotated.length} SigMF annotation box${annotated.length === 1 ? ' is' : 'es are'} copied in first, as scoring then reads the file` : 'a truth file beside it, leaving the recording as it is', dest: 'file' },
        ], { title: 'Where should ground-truth labels go? (asked once for this recording)' });
        if (!pick) return;
        dest = remember = pick.dest;
      }
    }
    try {
      if (dest === 'sigmf') {
        score.appendAnnotations(desc.metaPath, boxes, { sampleRate: desc.sampleRate });
        if (document.watcher) document.watcher.mute(); // shown by the reload below
        this.reloadDocument(document);
      } else {
        if (!fs.existsSync(file) && annotated.length) score.appendTruthFile(file, annotated, path.basename(desc.dataPath));
        score.appendTruthFile(file, boxes, path.basename(desc.dataPath));
        for (const s of document.sessions) s.postTruth();
      }
    } catch (e) { vscode.window.showErrorMessage(`RF Toolbench: could not add the label: ${e.message}`); return; }
    // the choice is kept once it has worked (a failed write asks again next time)
    if (remember) await this.context.workspaceState.update(key, remember);
    vscode.window.setStatusBarMessage(`RF Toolbench: ${boxes.length === 1 ? 'label' : `${boxes.length} labels`} added to ${path.basename(dest === 'sigmf' ? desc.metaPath : file)}`, 4000);
  }

  /** Saves the session's last score (score.js) as JSON, for CI or a report. */
  async saveScore(document, session) {
    if (!session.lastScore) { vscode.window.showErrorMessage('RF Toolbench: score the candidates first.'); return; }
    const stem = (document.desc.metaPath || document.desc.dataPath).replace(/\.sigmf-(meta|data)$/i, '').replace(/\.[^.\\/]+$/, '');
    const target = await vscode.window.showSaveDialog({ title: 'Save the score', defaultUri: vscode.Uri.file(`${stem}.score.json`), filters: { JSON: ['json'] } });
    if (!target) return;
    fs.writeFileSync(target.fsPath, `${JSON.stringify(session.lastScore, null, 2)}\n`);
    vscode.window.setStatusBarMessage(`RF Toolbench: score saved to ${path.basename(target.fsPath)}`, 4000);
  }

  async editMetadata(document = this.active) {
    if (document && !document.desc) { vscode.window.showWarningMessage(`RF Toolbench: ${path.basename(document.uri.fsPath)} could not be read: ${document.error}`); return; }
    if (!document) { vscode.window.showWarningMessage('RF Toolbench: open a recording in the IQ viewer first.'); return; }
    if (document.desc.format === 'SigMF') {
      vscode.window.showInformationMessage('RF Toolbench: a SigMF recording\'s metadata lives in its .sigmf-meta -- edit that file.');
      return;
    }
    const desc = await promptMetadata(document.desc, true);
    if (!desc) return;
    document.desc = desc;
    if (document.watcher) { document.watcher.setPaths(watchedPaths(desc)); document.watcher.mute(); } // its sidecar write is shown already
    for (const s of document.sessions) s.init();
    this.othersChanged(keyOf(desc));
  }
}

/** Metadata typed in for this session only ("Just this session") still applies to a re-read descriptor. -> `desc`. */
function carryEntered(old, desc) {
  const fields = ['datatype', 'sampleRate', 'centerFreq'].filter((f) => old.sources[f] === 'entered' && old[f] !== null);
  if (!fields.length) return desc;
  for (const f of fields) { desc[f] = old[f]; desc.sources[f] = 'entered'; }
  desc.sampleCount = desc.datatype ? Math.floor(desc.dataBytes / desc.datatype.sampleBytes) : 0;
  desc.missing = [!desc.datatype && 'datatype', !desc.sampleRate && 'sampleRate'].filter(Boolean);
  if (desc.datatype && !desc.sampleCount) throw new Error(`${path.basename(desc.dataPath)} holds no whole ${desc.datatype.code} samples`);
  return desc;
}

/** Asks for whatever is missing (or, with `all`, everything editable) and offers to save it as a sidecar. -> new descriptor,
 *  or null if the user cancelled. */
async function promptMetadata(desc, all = false) {
  const name = path.basename(desc.dataPath);
  const fields = {};
  if (all || desc.missing.includes('datatype')) {
    const items = ['cf32_le', 'ci16_le', 'ci8', 'cu8', 'ci32_le', 'cf64_le', 'ci16_be', 'cf32_be'].map((c) => ({ label: c, picked: desc.datatype?.code === c }));
    if (desc.format !== 'raw IQ') items.length = 0;
    if (items.length) {
      const pick = await vscode.window.showQuickPick(items, { title: `${name}: sample format`, placeHolder: desc.datatype ? `now ${desc.datatype.code}` : 'interleaved I/Q sample format' });
      if (!pick) return null;
      fields.datatype = pick.label;
    }
  }
  if (all || desc.missing.includes('sampleRate')) {
    if (!(desc.format === 'SDRangel .sdriq' || desc.format === 'WAV IQ')) {
      const v = await vscode.window.showInputBox({
        title: `${name}: sample rate`, prompt: 'Samples per second, e.g. 2.4M, 250k, 10000000', value: desc.sampleRate ? String(desc.sampleRate) : '',
        validateInput: (t) => (parseSi(t) > 0 ? null : 'a positive rate, e.g. 2.4M'),
      });
      if (v === undefined) return null;
      fields.sample_rate_hz = parseSi(v);
    }
  }
  if (all || desc.missing.length) {
    // empty: left unknown (not written); 0: a baseband recording (frequencies shown as offsets either way)
    const v = await vscode.window.showInputBox({
      title: `${name}: centre frequency`, prompt: 'RF centre frequency, e.g. 855.7M; 0 for a baseband recording; empty if not known',
      value: desc.sources.centerFreq ? String(desc.centerFreq) : '',
      validateInput: (t) => (!t.trim() || parseSi(t) >= 0 ? null : 'a frequency, e.g. 162.025M (or empty: unknown)'),
    });
    if (v === undefined) return null;
    if (v.trim()) fields.center_frequency_hz = parseSi(v);
  }
  const summary = [
    fields.datatype,
    fields.sample_rate_hz && formatHz(fields.sample_rate_hz).replace('Hz', 'sps'),
    fields.center_frequency_hz !== undefined && `centre ${formatHz(fields.center_frequency_hz)}`,
  ].filter(Boolean).join(', ');
  const choice = await vscode.window.showInformationMessage(
    `Save ${summary} to ${path.basename(desc.sidecarWrite || desc.sidecarPath)} (a sidecar next to the recording) so it is remembered?`, 'Save', 'Just this session');
  if (!choice) return null;
  if (choice === 'Save') {
    formats.writeSidecar(desc.sidecarWrite || desc.sidecarPath, fields);
    return formats.describe(desc.dataPath, { member: desc.member });
  }
  // session only: re-describe, then lay the answers over it
  const d = formats.describe(desc.dataPath, { member: desc.member });
  if (fields.datatype) { d.datatype = parseDatatype(fields.datatype); d.sources.datatype = 'entered'; }
  if (fields.sample_rate_hz) { d.sampleRate = fields.sample_rate_hz; d.sources.sampleRate = 'entered'; }
  if (fields.center_frequency_hz !== undefined) { d.centerFreq = fields.center_frequency_hz; d.sources.centerFreq = 'entered'; }
  d.sampleCount = d.datatype ? Math.floor(d.dataBytes / d.datatype.sampleBytes) : 0;
  d.missing = [!d.datatype && 'datatype', !d.sampleRate && 'sampleRate'].filter(Boolean);
  return d;
}

module.exports = { IqEditorProvider, promptMetadata };
