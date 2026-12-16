'use strict';
// Generate Test Signal: the VS Code side of src/synth.js.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const synth = require('./synth');

const RECORDER = 'RF Toolbench: Generate Test Signal';

/** The recipe to use: the file given (explorer), or the active editor's JSON when it is one; null if neither.
 *  -> {recipe, file} (throws on bad JSON). */
function findRecipe(uri) {
  const ed = vscode.window.activeTextEditor;
  if (uri && uri.fsPath && !(ed && String(ed.document.uri) === String(uri))) return { recipe: JSON.parse(fs.readFileSync(uri.fsPath, 'utf8')), file: uri.fsPath };
  if (ed && /\.json$/i.test(ed.document.fileName)) {
    let recipe;
    try { recipe = JSON.parse(ed.document.getText()); } catch (e) { if (uri) throw new Error(`${path.basename(ed.document.fileName)}: ${e.message}`); return null; }
    if (recipe && typeof recipe === 'object' && Array.isArray(recipe.signals)) return { recipe, file: ed.document.uri.scheme === 'file' ? ed.document.fileName : null };
    if (uri) throw new Error(`${path.basename(ed.document.fileName)} is not a recipe (it has no "signals" list)`);
  }
  return null;
}

async function generate(uri) {
  let found;
  try { found = findRecipe(uri); } catch (e) { vscode.window.showErrorMessage(`RF Toolbench: ${e.message}`); return; }
  if (!found) { await newRecipe(); return; }
  const { recipe } = found;
  let base;
  try {
    synth.normalise(recipe);
    if (!found.file) {
      const pick = await vscode.window.showSaveDialog({ title: 'Save the test signal as', filters: { SigMF: ['sigmf-meta'] }, defaultUri: vscode.Uri.file(path.join(workspaceDir(), 'test-signal.sigmf-meta')) });
      if (!pick) return;
      base = pick.fsPath.replace(/\.sigmf(-meta|-data)?$/i, '');
    } else base = synth.outputBase(found.file, recipe);
  } catch (e) { vscode.window.showErrorMessage(`RF Toolbench: recipe: ${e.message}`); return; }
  // never overwrite a recording this command did not make
  const meta = `${base}.sigmf-meta`;
  if (fs.existsSync(meta) || fs.existsSync(`${base}.sigmf-data`)) {
    let ours = false;
    try { ours = JSON.parse(fs.readFileSync(meta, 'utf8')).global['core:recorder'] === RECORDER; } catch { /* not ours */ }
    if (!ours) {
      const go = await vscode.window.showWarningMessage(`RF Toolbench: ${path.basename(base)}.sigmf-meta / -data exist and were not generated here. Overwrite them?`, { modal: true }, 'Overwrite');
      if (!go) return;
    }
  }
  let result;
  try {
    result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Generating ${path.basename(base)}` }, () => synth.writeRecordingAsync(recipe, base));
  } catch (e) { vscode.window.showErrorMessage(`RF Toolbench: ${e.message}`); return; }
  if (result.clipped) vscode.window.showWarningMessage(`RF Toolbench: ${result.clipped} values clipped at ci16 full scale: lower the levels or use cf32_le.`);
  vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(result.meta), 'rftoolbench.iqViewer', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true });
}

function workspaceDir() {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || require('os').homedir();
}

/** No recipe open: offer to write the example one. */
async function newRecipe() {
  const go = await vscode.window.showInformationMessage('RF Toolbench: open a recipe (JSON) to generate from, or start from an example.', 'Create example recipe');
  if (!go) return;
  const pick = await vscode.window.showSaveDialog({ title: 'Save the example recipe as', filters: { JSON: ['json'] }, defaultUri: vscode.Uri.file(path.join(workspaceDir(), 'test-signal.recipe.json')) });
  if (!pick) return;
  fs.writeFileSync(pick.fsPath, `${JSON.stringify(synth.EXAMPLE, null, 2)}\n`);
  await vscode.window.showTextDocument(pick);
  vscode.window.showInformationMessage('RF Toolbench: edit the recipe, then run Generate Test Signal again with it open.');
}

module.exports = { generate, findRecipe, RECORDER };
