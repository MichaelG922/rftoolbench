#!/usr/bin/env node
'use strict';
// RF Toolbench on the command line: render a spectrogram / spectrum PNG, or measure a box as JSON (see src/cli.js).
process.exitCode = require('../src/cli').main(process.argv.slice(2));
