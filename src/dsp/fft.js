'use strict';
// In-place complex FFT (iterative radix-2, split real / imaginary Float64Arrays) and the analysis windows.

const plans = new Map();

function plan(n) {
  let p = plans.get(n);
  if (p) return p;
  if (n < 2 || (n & (n - 1)) !== 0) throw new Error(`FFT size ${n} is not a power of two`);
  const bits = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0, x = i; b < bits; b++, x >>= 1) r = (r << 1) | (x & 1);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = -Math.sin((2 * Math.PI * i) / n); }
  p = { n, rev, cos, sin };
  plans.set(n, p);
  return p;
}

/** Forward DFT X[k] = sum x[t] e^{-2 pi i k t / n}, in place. */
function fft(re, im) {
  const n = re.length;
  const { rev, cos, sin } = plan(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0, tw = 0; k < half; k++, tw += step) {
        const a = start + k, b = a + half;
        const wr = cos[tw], wi = sin[tw];
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

const WINDOWS = {
  rect: () => 1,
  hann: (x) => 0.5 - 0.5 * Math.cos(2 * Math.PI * x),
  hamming: (x) => 0.54 - 0.46 * Math.cos(2 * Math.PI * x),
  blackmanharris: (x) => 0.35875 - 0.48829 * Math.cos(2 * Math.PI * x) + 0.14128 * Math.cos(4 * Math.PI * x) - 0.01168 * Math.cos(6 * Math.PI * x),
  flattop: (x) => 0.21557895 - 0.41663158 * Math.cos(2 * Math.PI * x) + 0.277263158 * Math.cos(4 * Math.PI * x)
    - 0.083578947 * Math.cos(6 * Math.PI * x) + 0.006947368 * Math.cos(8 * Math.PI * x),
};

const windowCache = new Map();

/** {w: Float64Array(n) (periodic), sum: sum of w} -- a full-scale complex tone's peak |X|^2 is sum^2, the dBFS reference. */
function windowFor(name, n) {
  const key = `${name}:${n}`;
  let v = windowCache.get(key);
  if (v) return v;
  const f = WINDOWS[name];
  if (!f) throw new Error(`unknown window ${name}`);
  const w = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) { w[i] = f(i / n); sum += w[i]; }
  v = { w, sum };
  windowCache.set(key, v);
  return v;
}

module.exports = { fft, windowFor, WINDOWS: Object.keys(WINDOWS) };
