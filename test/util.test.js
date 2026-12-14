'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseSi, formatHz } = require('../src/util');

test('parseSi: plain numbers, SI prefixes, units and exponents', () => {
  const cases = [
    ['48000', 48000], ['2.4M', 2.4e6], ['250k', 250e3], ['1.2G', 1.2e9], ['855.7 MHz', 855.7e6], ['10 Msps', 10e6],
    ['433.92mhz', 433.92e6], ['96 kS/s', 96e3], ['  12.5 kHz  ', 12.5e3], ['1e6', 1e6], ['2.5e-3', 2.5e-3], ['.5k', 500], ['0', 0],
  ];
  for (const [text, want] of cases) assert.ok(Math.abs(parseSi(text) - want) < 1e-9 * Math.max(1, want), `${text} -> ${parseSi(text)}`);
});

test('parseSi: rubbish is NaN, never a partial number', () => {
  for (const text of ['', 'abc', '12x', '1.2.3', 'M', '-5', '5 Mbps', '1 THz', null, undefined]) {
    assert.ok(Number.isNaN(parseSi(text)), `${JSON.stringify(text)} -> ${parseSi(text)}`);
  }
  assert.strictEqual(parseSi(2400000), 2400000); // numbers pass through
});

test('formatHz picks the unit and trims trailing zeros', () => {
  assert.strictEqual(formatHz(855.7e6), '855.7 MHz');
  assert.strictEqual(formatHz(2.4e9), '2.4 GHz');
  assert.strictEqual(formatHz(12500), '12.5 kHz');
  assert.strictEqual(formatHz(999.94), '999.9 Hz');
  assert.strictEqual(formatHz(0), '0 Hz');
  assert.strictEqual(formatHz(-250e3), '-250 kHz');
  assert.strictEqual(formatHz(100.000001e6), '100.000001 MHz'); // 1 Hz resolution at MHz
});
