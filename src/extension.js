'use strict';
const vscode = require('vscode');
const { FilterPanel } = require('./filterpanel');
const { IqEditorProvider } = require('./editor');
const { Pool } = require('./dsp/pool');
const { DebugViewer } = require('./debugview');

let pool = null;

/** The renderer messaging for notebook outputs (when this VS Code has it). */
function notebookParts() {
  if (!vscode.notebooks || !vscode.notebooks.createRendererMessaging) return [];
  const { NotebookBridge, RENDERER_ID } = require('./notebook');
  const bridge = new NotebookBridge(pool, {
    maxFft: () => vscode.workspace.getConfiguration('rftoolbench').get('maxFftSize', 262144),
    open: (file) => vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(file), 'rftoolbench.iqViewer', vscode.ViewColumn.Beside),
  });
  return [bridge.attach(vscode.notebooks.createRendererMessaging(RENDERER_ID))];
}

function activate(context) {
  pool = new Pool(vscode.workspace.getConfiguration('rftoolbench').get('workers', 0));
  const provider = new IqEditorProvider(context, pool);
  const options = { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: true };
  const filterPanel = new FilterPanel(provider, context.extensionUri);
  const debugViewer = new DebugViewer(vscode, context);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider('rftoolbench.iqViewer', provider, options),
    vscode.window.registerCustomEditorProvider('rftoolbench.iqViewerOptional', provider, options),
    vscode.commands.registerCommand('rftoolbench.openIq', (uri) => {
      uri = uri || vscode.window.activeTextEditor?.document.uri;
      if (uri) vscode.commands.executeCommand('vscode.openWith', uri, 'rftoolbench.iqViewerOptional');
    }),
    vscode.commands.registerCommand('rftoolbench.editMetadata', () => provider.editMetadata()),
    vscode.commands.registerCommand('rftoolbench.switchNpzArray', () => provider.switchArray()),
    vscode.commands.registerCommand('rftoolbench.openCandidates', (uri) => provider.openCandidates(uri)),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('rftoolbench.autoReload')) provider.autoReloadChanged(); }),
    vscode.commands.registerCommand('rftoolbench.stopRerun', () => provider.stopRerun()),
    vscode.commands.registerCommand('rftoolbench.compareWith', (uri) => provider.compareWith(uri)),
    provider,
    vscode.commands.registerCommand('rftoolbench.showFilterResponse', (uri) => filterPanel.show(uri)),
    vscode.commands.registerCommand('rftoolbench.generateSignal', (uri) => require('./synthcmd').generate(uri)),
    // notebooks: show(x, fs, fc) outputs drawn by media/notebook-renderer.js, rows from the pool
    ...notebookParts(),
    vscode.commands.registerCommand('rftoolbench.insertNotebookHelper', () => require('./notebook').insertHelper(vscode)),
    // View in RF Toolbench while debugging Python
    debugViewer,
    vscode.commands.registerCommand('rftoolbench.viewDebugVariable', (arg) => debugViewer.viewVariable(arg)),
    vscode.commands.registerCommand('rftoolbench.viewDebugExpression', () => debugViewer.viewSelection()),
    vscode.debug.registerDebugAdapterTrackerFactory('*', debugViewer.trackerFactory()),
    vscode.debug.onDidTerminateDebugSession((s) => debugViewer.onTerminated(s)),
    ...(vscode.debug.onDidChangeActiveStackItem ? [vscode.debug.onDidChangeActiveStackItem((item) => debugViewer.onStackItem(item))] : []),
    { dispose: () => pool.dispose() },
  );
}

function deactivate() {
  if (pool) pool.dispose();
}

module.exports = { activate, deactivate };
