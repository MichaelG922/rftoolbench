'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { shellKind, quote, expand, validateTools, variables, cleanTemp, TEMP_PREFIX } = require('../src/tools');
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
  assert.strictEqual(quote("it's $(x) `y`", 'powershell'), "'it''s $(x) `y`'");
  assert.strictEqual(quote('C:\\a b\\c.cf32', 'cmd'), '"C:\\a b\\c.cf32"');
  for (const bad of ['%PATH%', 'a"b', 'x!y']) assert.throws(() => quote(bad, 'cmd'), /cmd\.exe/);
  assert.strictEqual(shellKind('/bin/bash', false), 'posix');
  assert.strictEqual(shellKind('C:\\Program Files\\PowerShell\\7\\pwsh.exe', true), 'powershell');
  assert.strictEqual(shellKind('C:\\Windows\\System32\\cmd.exe', true), 'cmd');
  assert.strictEqual(shellKind('', true), 'powershell');
});

test('expand fills and quotes placeholders, and refuses unknown ones', () => {
  const vars = { meta: '/x/my box.sigmf-meta', rate: 50000 };
  assert.strictEqual(expand('inspect ${meta} --rate ${rate} $HOME', vars, false), `inspect '/x/my box.sigmf-meta' --rate 50000 $HOME`);
  assert.throws(() => expand('run ${mta}', vars, false), /unknown placeholder \$\{mta\}/);
  assert.throws(() => expand('run ${constructor}', vars), /unknown placeholder/);
  // a hostile file name stays one literal argument
  const evil = { data: "/tmp/$(echo PWNED)/x';echo PWNED3;'`y`.cf32" };
  if (process.platform !== 'win32') assert.strictEqual(execFileSync('/bin/sh', ['-c', expand('printf %s ${data}', evil)]).toString(), evil.data);
});

test('validateTools keeps good entries and explains bad ones', () => {
  const { tools, problems } = validateTools([
    { name: ' inspectrum ', command: 'inspectrum ${data}' }, { name: 'x' }, null, { name: 'inspectrum', command: 'other' }, { name: 'py', command: 'python3 a.py ${meta}' },
    { name: 'quoted', command: 'echo "${data}"' },
  ]);
  assert.deepStrictEqual(tools.map((t) => t.name), ['inspectrum', 'py']);
  assert.strictEqual(problems.length, 4);
  assert.match(problems[3], /leave placeholders unquoted/);
  assert.deepStrictEqual(validateTools(undefined), { tools: [], problems: [] });
  assert.match(validateTools({ a: 1 }).problems[0], /must be a list/);
});

test('variables from an extraction', () => {
  const v = variables({ meta_path: '/o/x.sigmf-meta', data_path: '/o/x.sigmf-data', sample_rate_hz: 25e3 },
    { frequency_hz: 1e8, bandwidth_hz: 1e4, start_time_s: 0.1, end_time_s: 0.2 }, { dataPath: '/r/rec.cf32' });
  assert.deepStrictEqual(v, { output: '', meta: '/o/x.sigmf-meta', data: '/o/x.sigmf-data', base: '/o/x', rate: 25e3, frequency: 1e8, bandwidth: 1e4, start: 0.1, end: 0.2, recording: '/r/rec.cf32' });
  assert.strictEqual(variables({ meta_path: '/o/x.sigmf-meta' }, {}, {}, '/o/output.npy').output, '/o/output.npy');
});

test('validateTools: an output type the viewer can open, normalised; anything else refused', () => {
  const { tools: ok, problems } = validateTools([{ name: 'a', command: 'x ${output}', output: '.NPY' }, { name: 'b', command: 'y' }, { name: 'c', command: 'z', output: 'exe' }]);
  assert.deepStrictEqual(ok, [{ name: 'a', command: 'x ${output}', output: 'npy' }, { name: 'b', command: 'y' }]);
  assert.ok(/"c": output must be one of cf32/.test(problems[0]), problems[0]);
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
