#!/usr/bin/env node
'use strict';
// Generates a test-signal SigMF recording from a recipe (see "Generate Test Signal" in the README).
//   node tools/synth.js <recipe.json> [--out <base>]     writes <base>.sigmf-meta / .sigmf-data (default: beside the recipe)
//   node tools/synth.js --example > recipe.json          prints an example recipe
const fs = require('fs');
const path = require('path');
const synth = require('../src/synth');

function main(argv) {
  if (argv.includes('--example')) { process.stdout.write(`${JSON.stringify(synth.EXAMPLE, null, 2)}\n`); return 0; }
  const file = argv.find((a) => !a.startsWith('--'));
  const at = argv.indexOf('--out');
  if (!file || (at >= 0 && !argv[at + 1])) {
    process.stderr.write('usage: synth.js <recipe.json> [--out <base>] | --example\n');
    return 2;
  }
  let recipe;
  try { recipe = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { process.stderr.write(`${file}: ${e.message}\n`); return 1; }
  try {
    const base = at >= 0 ? path.resolve(argv[at + 1].replace(/\.sigmf(-meta|-data)?$/i, '')) : synth.outputBase(path.resolve(file), recipe);
    const r = synth.writeRecording(recipe, base);
    process.stdout.write(`${r.meta}\n${r.data}\n`);
    if (r.clipped) process.stderr.write(`warning: ${r.clipped} values clipped (lower the levels, or use cf32_le)\n`);
    return 0;
  } catch (e) { process.stderr.write(`${file}: ${e.message}\n`); return 1; }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
