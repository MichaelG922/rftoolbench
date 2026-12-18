#!/usr/bin/env node
'use strict';
// RF Toolbench on the command line: render a spectrogram / spectrum PNG, or measure a box as JSON (see src/cli.js).
// A reader that stops early (| head) is not an error; output that cannot be written (a full disk) is, said in one line.
// (Output closed with >&- cannot be told from > /dev/null: Node opens /dev/null in place of a closed stdout.)
process.stdout.on('error', (e) => {
  if (e.code === 'EPIPE') process.exit(0);
  process.stderr.write(`rftoolbench: cannot write the output: ${e.code || e.message}${e.code === 'ENOSPC' ? ' (no space left on the device)' : ''}\n`);
  process.exit(1);
});
Promise.resolve(require('../src/cli').main(process.argv.slice(2))).then((code) => { process.exitCode = code; });
