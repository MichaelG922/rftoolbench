'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { quote, expand, validateTools, variables, cleanTemp, TEMP_PREFIX } = require('../src/tools');
const fs = require('fs');
const path = require('path');
const { tmpdir } = require('./fixtures');

test('quote: plain words stay bare; anything else survives a real shell as one argument', () => {
  assert.strictEqual(quote('/tmp/a_b-1.sigmf-meta', false), '/tmp/a_b-1.sigmf-meta');
  assert.strictEqual(quote(2e6, false), '2000000');
  const nasty = [`it's`, 'a b', '$(rm -rf ~)', '`x`', '"q"', 'semi;colon', 'new\nline', ''];
  if (process.platform !== 'win32') {
    for (const s of nasty) {
      const out = execFileSync('/bin/sh', ['-c', `printf %s ${quote(s, false)}`]).toString();
      assert.strictEqual(out, s, `round trip of ${JSON.stringify(s)}`);
    }
  }
  assert.strictEqual(quote('say "hi"', true), '"say ""hi"""');
});

test('expand fills and quotes placeholders, and refuses unknown ones', () => {
  const vars = { meta: '/x/my box.sigmf-meta', rate: 50000 };
  assert.strictEqual(expand('inspect ${meta} --rate ${rate} $HOME', vars, false), `inspect '/x/my box.sigmf-meta' --rate 50000 $HOME`);
  assert.throws(() => expand('run ${mta}', vars, false), /unknown placeholder \$\{mta\}/);
});

test('validateTools keeps good entries and explains bad ones', () => {
  const { tools, problems } = validateTools([
    { name: ' inspectrum ', command: 'inspectrum ${data}' }, { name: 'x' }, null, { name: 'inspectrum', command: 'other' }, { name: 'py', command: 'python3 a.py ${meta}' },
  ]);
  assert.deepStrictEqual(tools.map((t) => t.name), ['inspectrum', 'py']);
  assert.strictEqual(problems.length, 3);
  assert.deepStrictEqual(validateTools(undefined), { tools: [], problems: [] });
  assert.match(validateTools({ a: 1 }).problems[0], /must be a list/);
});

test('variables from an extraction', () => {
  const v = variables({ meta_path: '/o/x.sigmf-meta', data_path: '/o/x.sigmf-data', sample_rate_hz: 25e3 },
    { frequency_hz: 1e8, bandwidth_hz: 1e4, start_time_s: 0.1, end_time_s: 0.2 }, { dataPath: '/r/rec.cf32' });
  assert.deepStrictEqual(v, { meta: '/o/x.sigmf-meta', data: '/o/x.sigmf-data', base: '/o/x', rate: 25e3, frequency: 1e8, bandwidth: 1e4, start: 0.1, end: 0.2, recording: '/r/rec.cf32' });
});

test('cleanTemp removes only old tool folders', () => {
  const tmp = tmpdir(), mk = (name, ageH) => {
    const d = path.join(tmp, name); fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'x'), 'x');
    const t = new Date(Date.now() - ageH * 3600e3); fs.utimesSync(d, t, t); return d;
  };
  const old = mk(`${TEMP_PREFIX}old`, 30), fresh = mk(`${TEMP_PREFIX}new`, 1), other = mk('someone-else', 30);
  assert.strictEqual(cleanTemp(tmp), 1);
  assert.ok(!fs.existsSync(old) && fs.existsSync(fresh) && fs.existsSync(other));
});
