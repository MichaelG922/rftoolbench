'use strict';
// Positioned sample reads: read(start, count) -> interleaved I/Q Float32Array, zeros outside the recording. Nothing is mapped or
// cached, so a multi-GB capture costs only the window being read. Readers in different worker threads can share a lock (an Int32
// slot in shared memory) so only one of them is reading at a time.

const fs = require('fs');
const { decode } = require('./datatypes');

class SampleReader {
  /** @param {{dataPath, dataOffset, sampleCount, datatype}} desc  formats.workerView()
   *  @param {{array: Int32Array, index: number}} [lock]  shared read lock (0 = free, 1 = held) */
  constructor(desc, lock = null) {
    this.desc = desc;
    this.lock = lock;
    this.fd = fs.openSync(desc.dataPath, 'r');
    this.raw = new Uint8Array(0);
  }

  read(start, count, out) {
    const { sampleCount, datatype: dt, dataOffset } = this.desc;
    out = out && out.length >= 2 * count ? out : new Float32Array(2 * count);
    const a = Math.max(0, start), b = Math.min(sampleCount, start + count);
    if (b <= a) { out.fill(0, 0, 2 * count); return out; }
    const n = b - a, bytes = n * dt.sampleBytes;
    if (this.raw.length < bytes) this.raw = new Uint8Array(new ArrayBuffer(bytes)); // fresh ArrayBuffer: aligned for typed views
    const got = this.locked(() => fs.readSync(this.fd, this.raw, 0, bytes, dataOffset + a * dt.sampleBytes));
    const whole = Math.floor(got / dt.sampleBytes);
    const lead = a - start;
    if (lead > 0) out.fill(0, 0, 2 * lead);
    decode(dt, this.raw.subarray(0, whole * dt.sampleBytes), whole, lead ? out.subarray(2 * lead) : out);
    if (lead + whole < count) out.fill(0, 2 * (lead + whole), 2 * count);
    return out;
  }

  locked(fn) {
    const l = this.lock;
    if (!l) return fn();
    while (Atomics.compareExchange(l.array, l.index, 0, 1) !== 0) Atomics.wait(l.array, l.index, 1, 50);
    try { return fn(); } finally {
      Atomics.store(l.array, l.index, 0);
      Atomics.notify(l.array, l.index, 1);
    }
  }

  close() {
    if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null; }
  }
}

module.exports = { SampleReader };
