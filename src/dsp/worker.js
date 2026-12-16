'use strict';
// Spectrogram worker thread: computes row ranges of a planned view. A job is abandoned between rows once the pool's
// generation counter (shared memory, one slot per channel) moves past the job's generation.

const { parentPort } = require('worker_threads');
const { SampleReader } = require('../iq/reader');
const { computeRows, computeSpectrum, persistFrames } = require('./spectrogram');
const { measureBox, timeDomain } = require('./analysis');
const { audioPlan, audioChunk } = require('./demod');

let generations = null; // Int32Array over a SharedArrayBuffer
let ioLock = null; // {array, index}: the read lock slot
const readers = new Map(); // dataPath -> SampleReader

function readerFor(desc) {
  const key = `${desc.dataPath}|${desc.dataOffset}|${desc.datatype.code}|${desc.datatype.scale}`;
  let r = readers.get(key);
  if (!r) { r = new SampleReader(desc, ioLock); readers.set(key, r); }
  r.desc = desc;
  return r;
}

parentPort.on('message', (msg) => {
  try {
    if (msg.type === 'init') {
      generations = new Int32Array(msg.generations);
      ioLock = { array: generations, index: generations.length - 1 };
      return;
    }
    if (msg.type === 'close') { // all files, or one (it changed on disk: the next job opens it afresh)
      for (const [key, r] of readers) if (!msg.dataPath || r.desc.dataPath === msg.dataPath) { r.close(); readers.delete(key); }
      return;
    }
    if (msg.type === 'rows') {
      const cancelled = () => Atomics.load(generations, msg.channel) !== msg.generation;
      const out = computeRows(readerFor(msg.desc), msg.desc, msg.plan, msg.rows, cancelled);
      if (!out) { parentPort.postMessage({ id: msg.id, cancelled: true }); return; }
      parentPort.postMessage({ id: msg.id, mean: out.mean, peak: out.peak }, [out.mean.buffer, out.peak.buffer]);
      return;
    }
    if (msg.type === 'measure') { parentPort.postMessage({ id: msg.id, result: measureBox(readerFor(msg.desc), msg.desc, msg.req) }); return; }
    if (msg.type === 'timedomain') {
      const r = timeDomain(readerFor(msg.desc), msg.desc, msg.req);
      parentPort.postMessage({ id: msg.id, result: r }, [r.power.db.buffer, r.iq.i.buffer, r.iq.q.buffer]);
      return;
    }
    if (msg.type === 'persist') {
      const cancelled = msg.channel === undefined ? () => false : () => Atomics.load(generations, msg.channel) !== msg.generation;
      const r = persistFrames(readerFor(msg.desc), msg.desc, msg.req, msg.req.maxFft, cancelled);
      if (!r) { parentPort.postMessage({ id: msg.id, cancelled: true }); return; }
      parentPort.postMessage({ id: msg.id, result: r }, [r.hist.buffer]);
      return;
    }
    if (msg.type === 'audio') {
      const reader = readerFor(msg.desc), p = audioPlan(msg.desc, msg.req);
      const out = audioChunk((start, n) => reader.read(p.start + start, n), p, msg.req.m0, msg.req.m1);
      parentPort.postMessage({ id: msg.id, result: out }, [out.buffer]);
      return;
    }
    if (msg.type === 'spectrum') {
      const out = computeSpectrum(readerFor(msg.desc), msg.desc, msg.req, msg.maxFft);
      parentPort.postMessage({ id: msg.id, plan: out.plan, mean: out.mean, peak: out.peak }, [out.mean.buffer, out.peak.buffer]);
    }
  } catch (e) {
    parentPort.postMessage({ id: msg.id, error: e.stack || String(e) });
  }
});
