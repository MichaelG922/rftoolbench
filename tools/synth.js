#!/usr/bin/env node
'use strict';
// Generates a test-signal SigMF recording from a recipe (see "Generate Test Signal" in the README).
//   node tools/synth.js <recipe.json> [--out <base>] [--force]   writes <base>.sigmf-meta / .sigmf-data (default: beside the recipe)
//   node tools/synth.js --example > recipe.json          prints an example recipe
const fs = require('fs');
const path = require('path');
const synth = require('../src/synth');

const USAGE = 'usage: synth.js <recipe.json> [--out <base>] [--force] | --example\n';

function main(argv) {
  let file = null, out = null, force = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--example') { process.stdout.write(`${JSON.stringify(synth.EXAMPLE, null, 2)}\n`); return 0; }
    if (a === '--force') force = true;
    else if (a === '--out') { out = argv[++i]; if (!out || out.startsWith('--')) { process.stderr.write(`--out needs a file name\n${USAGE}`); return 2; } }
    else if (a.startsWith('--')) { process.stderr.write(`unknown option ${a}\n${USAGE}`); return 2; }
    else if (file) { process.stderr.write(`one recipe at a time\n${USAGE}`); return 2; }
    else file = a;
  }
  if (!file) { process.stderr.write(USAGE); return 2; }
  let recipe;
  try { recipe = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { process.stderr.write(`${file}: ${e.message}\n`); return 1; }
  try {
    const base = out ? path.resolve(out.replace(/\.sigmf(-meta|-data)?$/i, '')) : synth.outputBase(path.resolve(file), recipe);
    // as the command: never write over a recording this generator did not make, unless told to
    if (!force && !synth.isOurs(base)) {
      process.stderr.write(`${path.basename(base)}.sigmf-meta / -data exist and were not generated here: give --force to overwrite them\n`);
      return 1;
    }
    const r = synth.writeRecording(recipe, base);
    process.stdout.write(`${r.meta}\n${r.data}\n`);
    if (r.clipped) process.stderr.write(`warning: ${r.clipped} values clipped (lower the levels, or use cf32_le)\n`);
    return 0;
  } catch (e) { process.stderr.write(`${file}: ${e.message}\n`); return 1; }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
