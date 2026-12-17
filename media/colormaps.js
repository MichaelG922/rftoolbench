'use strict';
// 256-entry colour lookup tables as packed little-endian RGBA (ImageData's byte order), from the usual polynomial fits:
// turbo (Google, Mikhailov 2019) and viridis / inferno (Matt Zucker's degree-6 fits of the matplotlib maps). "nightfire" (the
// default) is piecewise linear through hand-picked stops: navy noise floor -> blue -> purple -> crimson -> red -> orange -> gold,
// topped with pale yellow, so the noise stays dark and signals burn bright.
(function () {
  const poly = (c, x) => c.reduceRight((acc, k) => acc * x + k, 0);
  const fits = {
    turbo: [
      [0.13572138, 4.6153926, -42.66032258, 132.13108234, -152.94239396, 59.28637943],
      [0.09140261, 2.19418839, 4.84296658, -14.18503333, 4.27729857, 2.82956604],
      [0.1066733, 12.64194608, -60.58204836, 110.36276771, -89.90310912, 27.34824973],
    ],
    viridis: [
      [0.2777273272234177, 0.1050930431085774, -0.3308618287255563, -4.634230498983486, 6.228269936347081, 4.776384997670288, -5.435455855934631],
      [0.005407344544966578, 1.404613529898575, 0.214847559468213, -5.799100973351585, 14.17993336680509, -13.74514537774601, 4.645852612178535],
      [0.3340998053353061, 1.384590162594685, 0.09509516302823659, -19.33244095627987, 56.69055260068105, -65.35303263337234, 26.3124352495832],
    ],
    inferno: [
      [0.0002189403691192265, 0.1065134194856116, 11.60249308247187, -41.70399613139459, 77.162935699427, -71.31942824499214, 25.13112622477341],
      [0.001651004631001012, 0.5639564367884091, -3.972853965665698, 17.43639888205313, -33.40235894210092, 32.62606426397723, -12.24266895238567],
      [-0.01948089843709184, 3.932712388889277, -15.9423941062914, 44.35414519872813, -81.80730925738993, 73.20951985803202, -23.07032500287172],
    ],
  };
  const stops = {
    nightfire: [
      [0.0, 0x05031f], [0.06, 0x07064b], [0.15, 0x140b80], [0.3, 0x170acb], [0.4, 0x3a09a8], [0.48, 0x6e0c78],
      [0.56, 0xa91434], [0.66, 0xd12915], [0.76, 0xd65013], [0.86, 0xe0901c], [0.94, 0xf0c020], [1.0, 0xfff27a],
    ],
  };
  function fromStops(s, x) {
    let i = 1;
    while (i < s.length - 1 && x > s[i][0]) i++;
    const [x0, c0] = s[i - 1], [x1, c1] = s[i], u = Math.min(1, Math.max(0, (x - x0) / (x1 - x0)));
    return [16, 8, 0].map((sh) => (((c0 >> sh) & 255) * (1 - u) + ((c1 >> sh) & 255) * u) / 255);
  }
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
  function lut(name) {
    const out = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      const x = i / 255;
      let r, g, b;
      if (stops[name]) [r, g, b] = fromStops(stops[name], x);
      else if (fits[name]) [r, g, b] = fits[name].map((c) => poly(c, x));
      else r = g = b = x;
      out[i] = (255 << 24) | (clamp(b) << 16) | (clamp(g) << 8) | clamp(r);
    }
    return out;
  }
  /** CSS colour of LUT entry i (for the spectrum trace / legend). */
  function css(table, i) {
    const v = table[i];
    return `rgb(${v & 255},${(v >> 8) & 255},${(v >> 16) & 255})`;
  }
  window.Colormaps = { lut, css, names: [...Object.keys(fits), ...Object.keys(stops), "gray"] };
})();
