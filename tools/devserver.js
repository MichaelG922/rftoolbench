'use strict';
// Runs the IQ viewer webview in an ordinary browser, outside VS Code, against a recording -- for developing the UI and for the
// browser tests (test/ui/, headless Chrome). The page gets a stand-in acquireVsCodeApi(): webview -> host messages are POSTed, host -> webview
// messages arrive over Server-Sent Events, typed arrays base64-encoded.
//
//   node tools/devserver.js <recording> [--port 8765] [--sample-rate 2.4M --center 100M --datatype ci16_le] [--candidates run/candidates.json]
//                           [--member iq (which array of an .npz)]

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const formats = require('../src/iq/formats');
const { RecordingWatcher, watchedPaths } = require('../src/watch');
const { parseDatatype } = require('../src/iq/datatypes');
const { Pool } = require('../src/dsp/pool');
const { ViewerSession, viewerHtml } = require('../src/session');
const { parseSi } = require('../src/util');

const MEDIA = path.join(__dirname, '..', 'media');
const TYPES = { '.js': 'text/javascript', '.css': 'text/css' };

function args(argv) {
  const out = { port: 8765 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = +argv[++i];
    else if (a === '--sample-rate') out.sampleRate = parseSi(argv[++i]);
    else if (a === '--center') out.centerFreq = parseSi(argv[++i]);
    else if (a === '--datatype') out.datatype = argv[++i];
    else if (a === '--candidates') out.candidates = argv[++i];
    else if (a === '--member') out.member = argv[++i];
    else if (a === '--compare') out.compare = argv[++i];
    else if (a === '--link') out.link = argv[++i];
    else out.file = a;
  }
  if (!out.file) { console.error('usage: node tools/devserver.js <recording> [--port N] [--sample-rate R --center F --datatype T] [--candidates FILE] [--member NAME (an .npz array)] [--compare OTHER [--link trace|linked|zoom]]'); process.exit(2); }
  return out;
}

function describe(o) {
  const d = formats.describe(path.resolve(o.file), { member: o.member });
  if (o.datatype) { d.datatype = parseDatatype(o.datatype); d.sources.datatype = 'command line'; }
  if (o.sampleRate) { d.sampleRate = o.sampleRate; d.sources.sampleRate = 'command line'; }
  if (o.centerFreq !== undefined) { d.centerFreq = o.centerFreq; d.sources.centerFreq = 'command line'; }
  d.sampleCount = d.datatype ? Math.floor(d.dataBytes / d.datatype.sampleBytes) : 0;
  d.missing = [!d.datatype && 'datatype', !d.sampleRate && 'sampleRate'].filter(Boolean);
  return d;
}

/** Typed arrays -> {__typed, data (base64)} so they survive JSON. */
function encode(msg) {
  return JSON.stringify(msg, (k, v) => (ArrayBuffer.isView(v)
    ? { __typed: v.constructor.name, data: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') } : v));
}

const SHIM = `
(function () {
  const decode = (k, v) => {
    if (v && v.__typed) {
      const bin = atob(v.data), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new self[v.__typed](bytes.buffer);
    }
    return v;
  };
  const events = new EventSource('/events');
  events.onmessage = (e) => window.dispatchEvent(new MessageEvent('message', { data: JSON.parse(e.data, decode) }));
  window.__devLog = [];
  let state = null;
  window.acquireVsCodeApi = () => ({
    postMessage: (m) => { window.__devLog.push(m.type); fetch('/msg', { method: 'POST', body: JSON.stringify(m) }); },
    getState: () => state,
    setState: (s) => { state = s; window.__devState = s; },
  });
})();`;

function main() {
  const o = args(process.argv.slice(2));
  let desc = describe(o);
  const pool = new Pool(0);
  const clients = new Set();
  let session = null;
  let marks = null; // markers / bands, kept for the server's lifetime
  let savedView = null; // zoom, playhead, colour range (rftoolbench.rememberView): reloading the page reopens where it was
  let candidatesFile = o.candidates || null; // shown at start; "Candidates…" (no dialog here) loads --candidates again
  const post = (m) => { const line = `data: ${encode(m)}\n\n`; for (const c of clients) c.write(line); };
  const newSession = () => {
    if (session) session.dispose();
    session = new ViewerSession(pool, () => desc, post, {
      fileName: path.basename(o.file), maxFft: () => 262144, settings: () => ({ colormap: 'nightfire' }), loadMarks: () => marks, loadView: () => savedView,
      candidatesFile: () => candidatesFile, rememberCandidates: (f) => { candidatesFile = f; },
      pickCandidates: async () => o.candidates || (console.log('[pickCandidates] start with --candidates FILE'), null),
      handlers: {
        copy: (m) => { console.log(`[copy ${m.what}]\n${m.text}`); post({ type: 'devCopied', text: m.text }); },
        editMetadata: () => console.log('[editMetadata] (use --sample-rate / --center / --datatype)'),
        extract: (m) => { console.log(`[extract]\n${JSON.stringify(m.candidate)}`); post({ type: 'devExtract', candidate: m.candidate }); },
        error: (m) => console.error('[webview error]', m.message),
        saveView: (m) => { savedView = m.state; },
        saveMarks: (m) => { marks = { markers: m.markers, bands: m.bands, mask: m.mask || null }; },
        compareWith: () => console.log('[compareWith] (start with --compare OTHER)'),
        compareClear: () => { session.setCompare(null); console.log('[compareClear]'); },
        compareOffset: () => console.log('[compareOffset]'),
        linkCursor: (m) => { console.log(`[linkCursor] ${m.t}`); post({ ...m, type: 'devLink', link: m.type }); }, // (for drivers: not a real linkView back)
        linkView: (m) => { console.log(`[linkView] ${JSON.stringify(m)}`); post({ ...m, type: 'devLink', link: m.type }); }, // (for drivers: not a real linkView back)
        addTruth: (m) => console.log(`[addTruth] ${JSON.stringify(m.boxes)}`),
        saveScore: () => console.log(`[saveScore]\n${JSON.stringify(session.lastScore)}`),
      },
    });
    // Compare With, as the extension sets it up: the other recording's spectrum as a second trace
    if (o.compare) {
      const other = formats.describe(path.resolve(o.compare));
      session.setCompare({ desc: () => other, offset: null, name: path.basename(other.dataPath), linked: !!o.link && o.link !== 'trace', linkZoom: o.link === 'zoom' });
    }
  };

  // as the extension does (rftoolbench.autoReload): a change on disk refreshes the open page in place
  const watcher = new RecordingWatcher(watchedPaths(desc), () => {
    try { desc = describe(o); } catch (e) { if (session) session.reloadFailed(e.message); console.log('[reload failed]', e.message); return; }
    pool.closeFiles(desc.dataPath);
    watcher.setPaths(watchedPaths(desc));
    if (session) session.reload();
    console.log(`[reloaded] ${desc.sampleCount} samples`);
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/') {
      newSession();
      desc = describe(o);
      const nonce = crypto.randomBytes(16).toString('base64');
      const csp = `default-src 'none'; img-src data: blob:; style-src 'self'; script-src 'nonce-${nonce}'; connect-src 'self';`;
      const html = viewerHtml((f) => `/media/${f}`, csp, nonce).replace('<link', `<script nonce="${nonce}">${SHIM}</script>\n<link`);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html);
    } else if (url.pathname.startsWith('/media/')) {
      const f = path.join(MEDIA, path.basename(url.pathname));
      if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
      fs.createReadStream(f).pipe(res);
    } else if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
    } else if (url.pathname === '/msg' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(204); res.end();
        const m = JSON.parse(body);
        // the page can post before its EventSource is connected: hold 'ready' until it is
        const go = () => (clients.size ? session.handle(m) : setTimeout(go, 20));
        go();
      });
    } else { res.writeHead(404); res.end(); }
  });
  server.listen(o.port, '127.0.0.1', () => console.log(`IQ viewer for ${o.file}: http://127.0.0.1:${o.port}/`));
  process.on('SIGINT', () => { pool.dispose(); process.exit(0); });
  process.on('SIGTERM', () => { pool.dispose(); process.exit(0); });
}

main();
