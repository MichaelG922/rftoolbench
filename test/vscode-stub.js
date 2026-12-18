'use strict';
// A stand-in for the `vscode` module, enough to drive src/editor.js in tests. install() makes require('vscode') return it.
// Dialogs answer from `answers` (queues per kind), and everything shown or run is recorded in `log`. A terminal runs what it
// is sent with /bin/sh in its cwd, as the real one would.
const Module = require('module');
const path = require('path');
const { execSync, spawn } = require('child_process');

function create() {
  const log = { info: [], warn: [], error: [], quickPick: [], commands: [], sent: [], status: [], terminals: [] };
  const answers = { info: [], quickPick: [], input: [] };
  const settings = {};
  const saveListeners = new Set(), endListeners = new Set(), closeListeners = new Set();
  const take = (q, items) => {
    const a = q.shift();
    return typeof a === 'function' ? a(items) : a;
  };
  const disposable = (fn = () => {}) => ({ dispose: fn });
  const Uri = {
    file: (p) => ({ scheme: 'file', fsPath: path.resolve(p), path: path.resolve(p), toString: () => `file://${path.resolve(p)}` }),
    joinPath: (u, ...parts) => Uri.file(path.join(u.fsPath, ...parts)),
  };
  const vscode = {
    Uri,
    ViewColumn: { Beside: -2, Active: -1 },
    ProgressLocation: { Notification: 15 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    env: { shell: '/bin/sh', clipboard: { writeText: async (t) => { log.clipboard = t; } } },
    window: {
      onDidEndTerminalShellExecution: (fn) => { endListeners.add(fn); return disposable(() => endListeners.delete(fn)); },
      onDidChangeTerminalShellIntegration: () => disposable(),
      onDidCloseTerminal: (fn) => { closeListeners.add(fn); return disposable(() => closeListeners.delete(fn)); },
      showInformationMessage: async (msg, ...buttons) => { log.info.push(msg); return take(answers.info, buttons); },
      showWarningMessage: async (msg) => { log.warn.push(msg); },
      showErrorMessage: async (msg) => { log.error.push(msg); },
      showQuickPick: async (items, opts) => { log.quickPick.push({ items, opts }); return take(answers.quickPick, items); },
      showInputBox: async () => take(answers.input),
      setStatusBarMessage: () => disposable(),
      withProgress: (opts, fn) => fn({ report: () => {} }, { onCancellationRequested: () => disposable() }),
      // With stub.shellIntegration on, a terminal has shell integration (VS Code 1.93+): executeCommand runs the command in
      // the background in its own process group, ended executions are announced, Ctrl+C (sendText('\x03', false))
      // interrupts the group. Closing the terminal (dispose, as the user's close) kills it and, as in VS Code, announces the
      // close but no end of the command running in it. Without, sendText runs the command to its end before returning.
      createTerminal: (opts) => {
        let child = null;
        const t = {
          name: opts.name, cwd: opts.cwd, exitStatus: undefined, shown: 0,
          show: () => { t.shown++; },
          sendText: (text, newline = true) => {
            if (text === '\x03' && !newline) { log.interrupts = (log.interrupts || 0) + 1; if (child) try { process.kill(-child.pid, 'SIGINT'); } catch { /* gone */ } return; }
            log.sent.push(text); execSync(text, { cwd: opts.cwd, shell: '/bin/sh', stdio: 'pipe' });
          },
          dispose: () => {
            if (t.exitStatus) return;
            t.exitStatus = { code: 0 };
            if (child) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
            for (const fn of [...closeListeners]) fn(t);
          },
        };
        if (stub.shellIntegration) {
          t.shellIntegration = {
            executeCommand: (text) => {
              log.sent.push(text);
              const execution = { commandLine: { value: text } };
              child = spawn('/bin/sh', ['-c', text], { cwd: opts.cwd, stdio: 'ignore', detached: true });
              const me = child;
              me.on('exit', (code) => { if (child === me) child = null; if (!t.exitStatus) for (const fn of [...endListeners]) fn({ terminal: t, execution, exitCode: code }); });
              return execution;
            },
          };
        }
        log.terminals.push(t);
        return t;
      },
      createStatusBarItem: () => {
        const item = { text: '', tooltip: '', command: null, visible: false, disposed: false, show: () => { item.visible = true; }, dispose: () => { item.disposed = true; item.visible = false; } };
        log.status.push(item);
        return item;
      },
      visibleTextEditors: [],
      activeTextEditor: undefined,
      createWebviewPanel: (viewType, title) => {
        const listeners = [], disposeListeners = [];
        const panel = {
          viewType, title, posted: [], disposed: false,
          webview: {
            html: '', cspSource: 'vscode-resource:', asWebviewUri: (u) => u,
            postMessage: async (m) => { panel.posted.push(m); return true; },
            onDidReceiveMessage: (fn) => { listeners.push(fn); return disposable(() => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }); },
          },
          reveal: () => {},
          onDidDispose: (fn) => { disposeListeners.push(fn); return disposable(() => { const i = disposeListeners.indexOf(fn); if (i >= 0) disposeListeners.splice(i, 1); }); },
          dispose: () => { panel.disposed = true; [...disposeListeners].forEach((fn) => fn()); },
          listenerCount: () => listeners.length,
          receive: (m) => Promise.all(listeners.map((fn) => fn(m))),
        };
        log.panels = (log.panels || []).concat([panel]);
        return panel;
      },
    },
    workspace: {
      workspaceFolders: [],
      textDocuments: [],
      getConfiguration: () => ({ get: (k, d) => (Object.prototype.hasOwnProperty.call(settings, k) ? settings[k] : d) }),
      onDidSaveTextDocument: (fn) => { saveListeners.add(fn); return disposable(() => saveListeners.delete(fn)); },
      asRelativePath: (u) => path.basename(u.fsPath || u),
    },
    commands: { executeCommand: async (...args) => { log.commands.push(args); } },
  };
  /** Simulates saving a text file. */
  const save = (file) => { for (const fn of saveListeners) fn({ uri: Uri.file(file) }); };
  const textDocument = (file) => ({ uri: Uri.file(file), isUntitled: false });
  const stub = { vscode, log, answers, settings, save, textDocument, saveListeners, shellIntegration: false, listening: () => ({ end: endListeners.size, close: closeListeners.size }) };
  return stub;
}

/** Makes require('vscode') return `stub.vscode` until the returned function is called. */
function install(stub) {
  const orig = Module._load;
  Module._load = function load(request, ...rest) { return request === 'vscode' ? stub.vscode : orig.call(this, request, ...rest); };
  return () => { Module._load = orig; };
}

/** An ExtensionContext's workspaceState / globalState. */
function memento() {
  const m = new Map();
  return { get: (k, d) => (m.has(k) ? m.get(k) : d), update: async (k, v) => { if (v === undefined) m.delete(k); else m.set(k, v); }, keys: () => [...m.keys()] };
}

module.exports = { create, install, memento };
