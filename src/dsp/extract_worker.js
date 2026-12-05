'use strict';
// Extraction worker thread: computes one contiguous range of outputs of one extraction stage and writes them straight into the
// output file at their offset (several workers share a decimation; one resamples). Posts {progress: outputs done} now and then,
// then {done: true} or {error}.

const fs = require('fs');
const { parentPort, workerData } = require('worker_threads');
const { SampleReader } = require('../iq/reader');
const { decimateBlock, resampleBlock, decimatingFilter, resamplingFilter } = require('./channelize');

const INPUT_PER_BLOCK = 1 << 20; // input samples a block reads (plus the filter's overlap)

function run(job) {
  const reader = new SampleReader(job.source);
  const fd = fs.openSync(job.outPath, 'r+');
  try {
    let read, block, step;
    if (job.stage === 'decimate') {
      const filter = decimatingFilter(job.q);
      // window-relative reads: sample `start` of the window is recording sample job.windowStart + start
      read = (start, n) => reader.read(job.windowStart + start, n);
      step = Math.max(1, Math.floor(INPUT_PER_BLOCK / job.q));
      block = (k0, k1) => decimateBlock(read, job.count, k0, k1, job.q, filter, job.freqOffset, job.sampleRate);
    } else {
      const filter = resamplingFilter(job.up, job.down);
      read = (start, n) => reader.read(start, n);
      step = Math.max(1, Math.floor((INPUT_PER_BLOCK * job.up) / job.down));
      block = (m0, m1) => resampleBlock(read, job.nIn, m0, m1, job.up, job.down, filter);
    }
    let last = Date.now();
    for (let k = job.from; k < job.to; k += step) {
      const end = Math.min(job.to, k + step);
      const out = block(k, end);
      fs.writeSync(fd, new Uint8Array(out.buffer), 0, out.byteLength, k * 8);
      if (Date.now() - last > 150 || end === job.to) { last = Date.now(); parentPort.postMessage({ progress: end - job.from }); }
    }
  } finally {
    fs.closeSync(fd);
    reader.close();
  }
}

try {
  run(workerData);
  parentPort.postMessage({ done: true });
} catch (e) {
  parentPort.postMessage({ error: e.message || String(e) });
}
