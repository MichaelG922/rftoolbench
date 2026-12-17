#!/usr/bin/env node
'use strict';
// RF Toolbench on the command line: render a spectrogram / spectrum PNG, or measure a box as JSON (see src/cli.js).
// a reader that stops early (| head) is not an error
process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); throw e; });
process.exitCode = require('../src/cli').main(process.argv.slice(2));
