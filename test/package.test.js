'use strict';
// Static consistency of what VS Code and the webview see: package.json contributions against the code, the viewer page against
// the scripts that drive it, and the colour maps. These catch the breakages that no DSP test would (a renamed element id, a
// command declared but never registered, an extension opened by nobody).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { viewerHtml, SHORTCUTS } = require('../src/session');
const { RAW_EXTENSIONS } = require('../src/iq/formats');
const { WINDOWS } = require('../src/dsp/fft');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const pkg = JSON.parse(read('package.json'));
const html = viewerHtml((f) => `media/${f}`, "default-src 'none'", 'nonce');
const viewerJs = read('media/viewer.js');

test('every command in package.json is registered by the extension, and every registered one is declared', () => {
  const declared = pkg.contributes.commands.map((c) => c.command).sort();
  const registered = [...read('src/extension.js').matchAll(/registerCommand\('([\w.]+)'/g)].map((m) => m[1]).sort();
  assert.deepStrictEqual(registered, declared);
  for (const menu of Object.values(pkg.contributes.menus)) {
    for (const item of menu) assert.ok(declared.includes(item.command), `menu refers to unknown ${item.command}`);
  }
});

test('custom editors: both view types are registered and every readable extension has a selector', () => {
  const types = pkg.contributes.customEditors.map((e) => e.viewType);
  const ext = read('src/extension.js');
  for (const t of types) assert.ok(ext.includes(`'${t}'`), `${t} not registered`);
  const patterns = pkg.contributes.customEditors.flatMap((e) => e.selector.map((s) => s.filenamePattern));
  for (const e of [...Object.keys(RAW_EXTENSIONS), '.sigmf-meta', '.sigmf-data', '.sdriq', '.wav', '.npy', '.npz']) {
    assert.ok(patterns.includes(`*${e}`), `no editor opens ${e}`);
  }
  assert.strictEqual(pkg.contributes.customEditors.find((e) => e.viewType === 'rftoolbench.iqViewerOptional').priority, 'option',
    'generic extensions (.wav, .bin, ...) must not be taken over by default');
});

test('settings: defaults satisfy their own constraints, and the code reads the same keys', () => {
  const props = pkg.contributes.configuration.properties;
  for (const [key, p] of Object.entries(props)) {
    assert.ok(p.description || p.markdownDescription, `${key} has no description`);
    const d = p.default;
    if (p.enum) assert.ok(p.enum.includes(d), `${key}: default ${d} not in its enum`);
    if (p.minimum !== undefined) assert.ok(d >= p.minimum, `${key}: default below minimum`);
    if (p.maximum !== undefined) assert.ok(d <= p.maximum, `${key}: default above maximum`);
    if (p.type === 'number' || p.type === 'integer') assert.strictEqual(typeof d, 'number', key);
  }
  for (const n of props['rftoolbench.maxFftSize'].enum) assert.strictEqual(n & (n - 1), 0, `${n} is not a power of two`);
  const code = read('src/editor.js') + read('src/extension.js');
  const reads = [...code.matchAll(/(?:getConfiguration\('rftoolbench'\)|\bcfg)\.get\('([\w.]+)'/g)].map((m) => m[1]);
  assert.ok(reads.length >= 5, `found only ${reads.length} setting reads`);
  for (const k of reads) assert.ok(props[`rftoolbench.${k}`], `code reads undeclared setting ${k}`);
});

test('the colour map setting, the page\'s menu and colormaps.js offer the same maps, and each is a 256-entry opaque LUT', () => {
  const setting = pkg.contributes.configuration.properties['rftoolbench.colormap'].enum;
  const menu = [...html.matchAll(/<option>(\w+)<\/option>/g)].map((m) => m[1]);
  assert.deepStrictEqual(menu, setting);
  const sandbox = { window: {} };
  vm.runInNewContext(read('media/colormaps.js'), sandbox);
  for (const name of setting) {
    const lut = sandbox.window.Colormaps.lut(name);
    assert.strictEqual(lut.length, 256, name);
    assert.ok(lut.every((v) => v >>> 24 === 255), `${name}: not opaque`);
    const lum = (v) => 0.2126 * (v & 255) + 0.7152 * ((v >> 8) & 255) + 0.0722 * ((v >> 16) & 255);
    // turbo ends in dark red by design; the others climb from dark noise to bright signal
    if (name !== 'turbo') assert.ok(lum(lut[255]) > lum(lut[0]) + 100, `${name}: the top is not brighter than the bottom`);
  }
  const luts = setting.map((n) => sandbox.window.Colormaps.lut(n).join());
  assert.strictEqual(new Set(luts).size, setting.length, 'two map names give the same colours');
  assert.match(sandbox.window.Colormaps.css(sandbox.window.Colormaps.lut('gray'), 255), /rgb\(255,255,255\)/);
});

test('every element the webview scripts look up exists in the page, once', () => {
  const ids = new Set();
  for (const f of ['media/viewer.js', 'media/panels.js', 'media/signal.js']) {
    const src = read(f);
    for (const m of src.matchAll(/\$\('([\w-]+)'\)/g)) ids.add(m[1]);
    for (const m of src.matchAll(/onChange\('([\w-]+)'/g)) ids.add(m[1]);
    for (const m of src.matchAll(/\[((?:'[\w-]+',?\s*)+)\]\.(?:reduce|forEach)|for \(const id of \[((?:'[\w-]+',?\s*)+)\]\)/g)) {
      for (const id of (m[1] || m[2]).match(/[\w-]+/g)) ids.add(id);
    }
  }
  assert.ok(ids.size > 60, `found only ${ids.size} ids: the patterns above have drifted from the code`);
  for (const id of ids) {
    const n = html.split(`id="${id}"`).length - 1;
    assert.strictEqual(n, 1, `#${id}: ${n} elements in the page`);
  }
});

test('the page loads only scripts and styles that exist, all with the nonce', () => {
  const files = [...html.matchAll(/(?:src|href)="media\/([\w.]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(files.sort(), ['colormaps.js', 'panels.js', 'signal.js', 'viewer.css', 'viewer.js']);
  for (const f of files) assert.ok(fs.existsSync(path.join(ROOT, 'media', f)), f);
  for (const m of html.matchAll(/<script[^>]*>/g)) assert.match(m[0], /nonce="nonce"/);
});

test('every shortcut in the help overlay is handled by the key handler', () => {
  const names = { Space: "' '", Esc: "'Escape'", '←': "'ArrowLeft'", '→': "'ArrowRight'", Home: "'Home'", End: "'End'", Delete: "'Delete'" };
  const keys = SHORTCUTS.flatMap(([, rows]) => rows.flatMap(([k]) => [...k.matchAll(/<kbd>([^<]+)<\/kbd>/g)].map((m) => m[1])));
  assert.ok(keys.length >= 15, `${keys.length} keys`);
  for (const k of keys) {
    const literal = names[k] || `'${k.length === 1 ? k.toLowerCase() : k}'`;
    const handled = viewerJs.includes(`case ${literal}`) || viewerJs.includes(`e.key === ${literal}`);
    assert.ok(handled, `the help lists ${k} but nothing handles ${literal}`);
  }
});

test('the window menu is filled from the FFT module, and the FFT size menu offers only powers of two', () => {
  assert.ok(WINDOWS.includes('hann'));
  const sizes = JSON.parse(viewerJs.match(/const FFT_SIZES = (\[[^\]]+\])/)[1].replace(/'/g, '"'));
  for (const n of sizes.filter((x) => x !== 'auto')) assert.strictEqual(n & (n - 1), 0, `${n}`);
});

test('the packaged extension leaves out tests and tools, and every webview script parses', () => {
  const ignore = read('.vscodeignore');
  for (const p of ['test/**', 'tools/**', 'dist/**']) assert.ok(ignore.includes(p), p);
  for (const f of ['media/viewer.js', 'media/panels.js', 'media/colormaps.js', 'media/signal.js']) assert.doesNotThrow(() => new vm.Script(read(f), { filename: f }), f);
});

test('Generate Test Signal: in the explorer menu for *.recipe.json only', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const entry = pkg.contributes.menus['explorer/context'].find((m) => m.command === 'rftoolbench.generateSignal');
  const re = /^resourceFilename =~ \/(.*)\/(\w*)$/.exec(entry.when);
  assert.ok(re, entry.when);
  const matches = (name) => new RegExp(re[1], re[2]).test(name);
  assert.ok(matches('bursts.recipe.json') && matches('B.RECIPE.JSON'));
  assert.ok(!matches('package.json') && !matches('tsconfig.json') && !matches('x.recipe.json.bak'));
});

// #22: the development window opened ${workspaceFolder}, which VS Code won't open twice (No Folder Opened)
test('launch.json: the development host opens a folder of the checkout that exists, not the checkout itself', () => {
  const launch = JSON.parse(read('.vscode/launch.json').replace(/^\s*\/\/.*$/gm, '')); // (JSONC: whole-line comments)
  const cfg = launch.configurations.find((c) => c.type === 'extensionHost');
  assert.ok(cfg, 'an extensionHost configuration');
  assert.ok(cfg.args.includes('--extensionDevelopmentPath=${workspaceFolder}'));
  const folders = cfg.args.filter((a) => !a.startsWith('--'));
  assert.strictEqual(folders.length, 1, `one folder to open: ${folders}`);
  assert.notStrictEqual(folders[0].replace(/\/+$/, ''), '${workspaceFolder}');
  const rel = folders[0].replace(/^\$\{workspaceFolder\}\//, '');
  assert.notStrictEqual(rel, folders[0], 'a folder inside the checkout');
  assert.ok(fs.statSync(path.join(ROOT, rel)).isDirectory(), `${rel} exists`);
  // committed, so a fresh clone has it (git ignores the rest of the folder)
  const { execFileSync } = require('child_process');
  let tracked;
  try { tracked = execFileSync('git', ['ls-files', '--', rel], { cwd: ROOT, encoding: 'utf8' }); } catch { return; } // (no git: skip this part)
  assert.ok(tracked.trim(), `${rel} holds a committed file`);
});
