'use strict';
// A stand-in for the `vscode` module, enough to drive src/editor.js in tests. install() makes require('vscode') return it.
// Dialogs answer from `answers` (queues per kind), and everything shown or run is recorded in `log`. A terminal runs what it
// is sent with /bin/sh in its cwd, as the real one would.
const Module = require('module');
const path = require('path');
const { execSync } = require('child_process');

function create() {
  const log = { info: [], warn: [], error: [], quickPick: [], commands: [], sent: [], status: [], terminals: [] };
  const answers = { info: [], quickPick: [], input: [] };
  const settings = {};
  const saveListeners = new Set();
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
      showInformationMessage: async (msg, ...buttons) => { log.info.push(msg); return take(answers.info, buttons); },
      showWarningMessage: async (msg) => { log.warn.push(msg); },
      showErrorMessage: async (msg) => { log.error.push(msg); },
      showQuickPick: async (items, opts) => { log.quickPick.push({ items, opts }); return take(answers.quickPick, items); },
      showInputBox: async () => take(answers.input),
      setStatusBarMessage: () => disposable(),
      withProgress: (opts, fn) => fn({ report: () => {} }, { onCancellationRequested: () => disposable() }),
      createTerminal: (opts) => {
        const t = {
          name: opts.name, cwd: opts.cwd, exitStatus: undefined, shown: 0,
          show: () => { t.shown++; },
          sendText: (text) => { log.sent.push(text); execSync(text, { cwd: opts.cwd, shell: '/bin/sh', stdio: 'pipe' }); },
          dispose: () => { t.exitStatus = { code: 0 }; },
        };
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
            onDidReceiveMessage: (fn) => { listeners.push(fn); return disposable(); },
          },
          reveal: () => {},
          onDidDispose: (fn) => { disposeListeners.push(fn); return disposable(); },
          dispose: () => { panel.disposed = true; disposeListeners.forEach((fn) => fn()); },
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
  return { vscode, log, answers, settings, save, textDocument, saveListeners };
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
