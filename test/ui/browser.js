'use strict';
// Browser tests without dependencies: a headless Chrome / Chromium driven over the DevTools protocol (Node's own WebSocket,
// Node 22+), showing the viewer through tools/devserver.js. Tests skip when no browser is found:
//   RFTB_CHROME=/path/to/chrome, else chromium / google-chrome on the PATH, else Playwright's download cache.
// The page records every fillText with its box (window.__text), so tests can find text drawn over other text.

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const ROOT = path.join(__dirname, '..', '..');

// everything started, so a test that times out (whose own cleanup never runs) leaves nothing behind: closeAll() in an after
// hook, and the same synchronously as the process exits
const live = new Set();
function closeAll() {
  for (const x of live) { try { x.kill(); } catch { /* gone */ } }
  live.clear();
}
process.on('exit', closeAll);

function findChrome() {
  if (process.env.RFTB_CHROME) return fs.existsSync(process.env.RFTB_CHROME) ? process.env.RFTB_CHROME : null;
  if (typeof WebSocket !== 'function') return null; // (Node 21 and older)
  for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome']) {
    const r = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    const dirs = fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => +b.split('-')[1] - +a.split('-')[1]);
    for (const d of dirs) {
      for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-win/chrome.exe']) {
        const f = path.join(cache, d, sub);
        if (fs.existsSync(f)) return f;
      }
    }
  } catch { /* no cache */ }
  return null;
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, { timeout = 15000, every = 50, what = 'a condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

// recorded in the page: each canvas's text since it was last cleared whole
const TEXT_PROBE = `(() => {
  const P = CanvasRenderingContext2D.prototype, fill = P.fillText, clear = P.clearRect, rect = P.fillRect;
  window.__text = {};
  const whole = (c, x, y, w, h) => x <= 0 && y <= 0 && x + w >= c.canvas.width && y + h >= c.canvas.height;
  P.clearRect = function (x, y, w, h) { if (whole(this, x, y, w, h)) window.__text[this.canvas.id || '?'] = []; return clear.apply(this, arguments); };
  P.fillRect = function (x, y, w, h) { if (whole(this, x, y, w, h)) window.__text[this.canvas.id || '?'] = []; return rect.apply(this, arguments); };
  P.fillText = function (text, x, y) {
    const m = this.measureText(text), t = this.getTransform();
    const asc = m.actualBoundingBoxAscent, desc = m.actualBoundingBoxDescent;
    const l = x - m.actualBoundingBoxLeft, r = x + m.actualBoundingBoxRight;
    // in canvas pixels (the transform's scale and offset applied)
    const box = { x0: t.a * l + t.e, x1: t.a * r + t.e, y0: t.d * (y - asc) + t.f, y1: t.d * (y + desc) + t.f };
    (window.__text[this.canvas.id || '?'] = window.__text[this.canvas.id || '?'] || []).push({ text: String(text), ...box });
    return fill.apply(this, arguments);
  };
})();`;

/** A headless browser on one page. -> {send(method, params), eval(expr), errors, close()}. */
async function launch({ width = 1600, height = 1000 } = {}) {
  const exe = findChrome();
  if (!exe) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rftb-chrome-'));
  // --no-sandbox, as Playwright launches Chromium by default: the sandbox needs user namespaces, which Ubuntu 23.10+'s
  // AppArmor withholds, and the page is only ever the local devserver
  const proc = spawn(exe, ['--headless=new', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--disable-extensions', '--hide-scrollbars', '--force-device-scale-factor=1', `--window-size=${width},${height}`, 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  const entry = { kill: () => { try { proc.kill('SIGKILL'); } catch { /* gone */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still held */ } } };
  live.add(entry);
  const close = async () => {
    try { proc.kill('SIGKILL'); } catch { /* gone */ }
    await sleep(100);
    fs.rmSync(dir, { recursive: true, force: true });
    live.delete(entry);
  };
  try {
    const port = await until(() => { if (proc.exitCode !== null || proc.signalCode) throw new Error(`the browser exited: ${stderr.trim().split('\n').slice(0, 2).join(' ')}`); try { return +fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0] || null; } catch { return null; } },
      { what: `the browser (${stderr.trim().split('\n').pop() || exe})` });
    const target = await until(async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.find((t) => t.type === 'page');
    }, { what: 'a page' });
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('DevTools connection failed')); });
    let id = 0;
    const pending = new Map(), errors = [], listeners = [];
    entry.ws = ws;
    const killEntry = entry.kill;
    entry.kill = () => { try { ws.close(); } catch { /* closed */ } killEntry(); };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) {
        const { resolve, reject } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) reject(new Error(`${m.error.message}`)); else resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        errors.push((d.exception && d.exception.description) || d.text);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
      }
      for (const l of listeners) l(m);
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, { resolve, reject });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`in the page: ${(r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text}`);
      return r.result.value;
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: TEXT_PROBE });
    return {
      send, eval: evaluate, errors,
      async goto(url) {
        const loaded = new Promise((resolve) => listeners.push((m) => { if (m.method === 'Page.loadEventFired') resolve(); }));
        await send('Page.navigate', { url });
        await loaded;
      },
      /** A mouse event at page pixel (x, y): type mousePressed / mouseReleased / mouseMoved. */
      mouse: (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra }),
      async close() { try { ws.close(); } catch { /* closed */ } await close(); },
    };
  } catch (e) {
    await close();
    throw e;
  }
}

/** tools/devserver.js on a recording. -> {url, close(), log()}. */
async function devserver(file, args = []) {
  const port = await freePort();
  const proc = spawn(process.execPath, [path.join(ROOT, 'tools', 'devserver.js'), file, '--port', String(port), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const entry = { kill: () => { try { proc.kill('SIGKILL'); } catch { /* gone */ } } };
  live.add(entry);
  proc.on('exit', () => live.delete(entry));
  await until(() => out.includes('http://') || proc.exitCode !== null, { what: 'the devserver' });
  if (proc.exitCode !== null) throw new Error(`devserver exited: ${out}`);
  return {
    url: `http://127.0.0.1:${port}/`,
    log: () => out,
    close: () => new Promise((resolve) => { if (proc.exitCode !== null) return resolve(); proc.on('exit', resolve); proc.kill('SIGTERM'); }),
  };
}

/** Boxes of text on one canvas that overlap (by more than `slack` pixels each way). -> [[a, b], ...]. */
function overlaps(boxes, slack = 1) {
  const out = [];
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (a.text === b.text && a.x0 === b.x0 && a.y0 === b.y0) continue; // the same text drawn twice (an outline, a redraw)
      if (Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > slack && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > slack) out.push([a, b]);
    }
  }
  return out;
}

module.exports = { findChrome, launch, devserver, until, sleep, overlaps, closeAll };
