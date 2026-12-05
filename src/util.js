'use strict';

const SI = { '': 1, k: 1e3, m: 1e6, g: 1e9 };

/** "2.4M", "250k", "48000", "855.7 MHz", "10 Msps" -> number (Hz / sps), or NaN. */
function parseSi(text) {
  const m = /^\s*([0-9]*\.?[0-9]+(?:e[+-]?\d+)?)\s*([kmg]?)\s*(hz|sps|s\/s)?\s*$/i.exec(String(text));
  if (!m) return NaN;
  return +m[1] * SI[m[2].toLowerCase()];
}

function formatHz(hz) {
  const a = Math.abs(hz);
  if (a >= 1e9) return `${+(hz / 1e9).toFixed(6)} GHz`;
  if (a >= 1e6) return `${+(hz / 1e6).toFixed(6)} MHz`;
  if (a >= 1e3) return `${+(hz / 1e3).toFixed(3)} kHz`;
  return `${+hz.toFixed(1)} Hz`;
}

module.exports = { parseSi, formatHz };
