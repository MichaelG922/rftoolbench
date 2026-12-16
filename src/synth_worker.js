'use strict';
// Renders a recipe off the extension host's thread (a long recording takes a while): workerData {recipe, base}.
const { parentPort, workerData } = require('worker_threads');
const { writeRecording } = require('./synth');
try {
  parentPort.postMessage({ ok: true, result: writeRecording(workerData.recipe, workerData.base) });
} catch (e) {
  parentPort.postMessage({ ok: false, message: e.message });
}
