'use strict';
// Generate Test Signal: the VS Code side of src/synth.js.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const synth = require('./synth');

const { RECORDER } = synth;

/** A parsed JSON value that is a recipe: an object with a "signals" list or a "sample_rate". */
const isRecipe = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && (Array.isArray(v.signals) || 'sample_rate' in v);

/** The recipe to generate from: `uri` (the explorer's file; its editor's text if it is open, saved or not), else the active
 *  editor's JSON (an untitled one too). -> {recipe, file (null: not saved to disk)} or null. */
function findRecipe(uri) {
  if (uri && uri.fsPath) {
    const open = (vscode.workspace.textDocuments || []).find((d) => String(d.uri) === String(uri));
    const text = open ? open.getText() : fs.readFileSync(uri.fsPath, 'utf8');
    let recipe;
    try { recipe = JSON.parse(text); } catch (e) { throw new Error(`${path.basename(uri.fsPath)}: ${e.message}`); }
    if (!isRecipe(recipe)) throw new Error(`${path.basename(uri.fsPath)} is not a recipe (no "signals" list or "sample_rate")`);
    return { recipe, file: uri.fsPath };
  }
  const ed = vscode.window.activeTextEditor;
  if (ed && (ed.document.languageId === 'json' || ed.document.languageId === 'jsonc' || /\.json$/i.test(ed.document.fileName))) {
    let recipe;
    try { recipe = JSON.parse(ed.document.getText()); } catch (e) {
      // a file named as a recipe: its error, not an offer to start over
      if (/\.recipe\.json$/i.test(ed.document.fileName)) throw new Error(`${path.basename(ed.document.fileName)}: ${e.message}`);
      return null;
    }
    if (isRecipe(recipe)) return { recipe, file: ed.document.uri.scheme === 'file' && !ed.document.isUntitled ? ed.document.fileName : null };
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
  // never overwrite a recording this command did not make without asking
  if (!synth.isOurs(base)) {
    const go = await vscode.window.showWarningMessage(`RF Toolbench: ${path.basename(base)}.sigmf-meta / -data exist and were not generated here. Overwrite them?`, { modal: true }, 'Overwrite');
    if (!go) return;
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
