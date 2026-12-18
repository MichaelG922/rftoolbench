'use strict';
// Scoring a detector: its candidates (detections) against ground truth, as time-frequency boxes {t0, t1 (s), f0, f1 (absolute
// Hz)}. A detection matches a truth box when their overlap -- intersection over union of the two rectangles (IoU) -- is at
// least the threshold. Matching is one to one, so each box counts once, and optimal: the most hits, then the most overlap in
// all (best overlap first can cost a hit: truth A overlapping detections 1 and 2, B only 2, with A-2 the best pair).
// Truth comes from the recording's SigMF annotations or a truth file (the candidates format).

const fs = require('fs');
const path = require('path');
const candidates = require('./candidates');

/** Intersection over union of two boxes; 0 when they do not overlap. A box of zero width or duration overlaps nothing. */
function iou(a, b) {
  const dt = Math.min(a.t1, b.t1) - Math.max(a.t0, b.t0), df = Math.min(a.f1, b.f1) - Math.max(a.f0, b.f0);
  if (!(dt > 0 && df > 0)) return 0;
  const inter = dt * df, area = (x) => (x.t1 - x.t0) * (x.f1 - x.f0);
  return inter / (area(a) + area(b) - inter);
}

/** The one-to-one choice of `pairs` [{i (truth), j (detection), v (overlap)}] with the most pairs, then the greatest total
 *  overlap. Pairs only conflict within a connected group (boxes chained by overlaps), so each group is solved alone: a lone
 *  pair is taken as it is; a crowd by the dense Hungarian method (its cost grows with the cube), anything else (a chain) by
 *  shortest augmenting paths; past their budgets (per group, and for all groups together) best overlap first. -> {chosen
 *  pairs, greedy: the number of groups matched greedily}. */
const MAX_WORK = 3e9; // the dense method's rows^2 x columns for one group: a few seconds
const MAX_PAIRS = 8e6; // pairs in one group the augmenting paths take on (each copied with its adjacency: ~0.5 GB)
const TOTAL_WORK = 6e9, TOTAL_STEPS = 2.4e8; // and for all groups together: many large groups add up
const MAX_STEPS = 1.2e8; // the augmenting paths' work (edges looked at, nodes reset) for one group: a few seconds
function greedy(g) {
  const tUsed = new Set(), dUsed = new Set(), out = [];
  for (const p of g.sort((a, b) => b.v - a.v || a.i - b.i || a.j - b.j)) {
    if (tUsed.has(p.i) || dUsed.has(p.j)) continue;
    tUsed.add(p.i); dUsed.add(p.j); out.push(p);
  }
  return out;
}
function assign(pairs, nTruth, { maxWork = MAX_WORK, maxSteps = MAX_STEPS, totalWork = TOTAL_WORK, totalSteps = TOTAL_STEPS } = {}) {
  // groups: union-find over truth i and detection nTruth + j
  let size = nTruth;
  for (const p of pairs) if (nTruth + p.j + 1 > size) size = nTruth + p.j + 1;
  const parent = new Int32Array(size);
  for (let x = 0; x < size; x++) parent[x] = x;
  const find = (x) => { let r = x; while (parent[r] !== r) r = parent[r]; while (parent[x] !== r) { const n = parent[x]; parent[x] = r; x = n; } return r; };
  for (const p of pairs) { const a = find(p.i), b = find(nTruth + p.j); if (a !== b) parent[a] = b; }
  const groups = new Map();
  for (const p of pairs) { const g = find(p.i); const list = groups.get(g); if (list) list.push(p); else groups.set(g, [p]); }
  const chosen = [];
  let greedyGroups = 0;
  for (const g of groups.values()) {
    if (g.length === 1) { chosen.push(g[0]); continue; }
    const ti = [...new Set(g.map((p) => p.i))], dj = [...new Set(g.map((p) => p.j))];
    const lo = Math.min(ti.length, dj.length), hi = Math.max(ti.length, dj.length);
    // the cheaper exact method for the group's shape: the dense Hungarian method (rows^2 x columns) for a crowd of mutually
    // overlapping boxes, shortest augmenting paths over the pairs (hits x pairs x log) for a long chain of neighbours; best
    // overlap first only when both are too costly
    // weight (k + 1) + overlap per pair, k the most pairs the group can hold: the overlaps (each at most 1) sum to at most k,
    // so one more pair always outweighs them, and the number of hits comes first
    const big = lo + 1;
    const rows = ti.length <= dj.length ? ti : dj, cols = rows === ti ? dj : ti, byRow = rows === ti;
    const r = new Map(rows.map((x, k) => [x, k])), c = new Map(cols.map((x, k) => [x, k]));
    const rowOf = (p) => r.get(byRow ? p.i : p.j), colOf = (p) => c.get(byRow ? p.j : p.i);
    // a crowd (few rows, many pairs each): the dense method's cost is known in advance; anything else, shortest augmenting
    // paths, which give up past a budget of steps (their cost depends on the overlaps)
    const dense = lo * lo * hi, crowd = g.length * 4 >= rows.length * cols.length;
    // a crowd too large for the dense method and with too many pairs for augmenting paths to hold a second copy of (memory,
    // and they would give up) is matched best overlap first. Past the budgets for all groups together, so are the rest. (Tests force one exact
    // method: maxWork 0 the augmenting paths, maxSteps 0 the dense one.)
    if ((crowd && maxSteps !== 0 && maxWork !== 0 && dense > Math.min(maxWork, totalWork) && g.length > MAX_PAIRS) || totalSteps <= 0) {
      chosen.push(...greedy(g)); greedyGroups++;
      continue;
    }
    if (dense <= Math.min(maxWork, totalWork) && (crowd || maxSteps === 0)) {
      totalWork -= dense;
      const w = Array.from({ length: rows.length }, () => new Float64Array(cols.length));
      const at = new Int32Array(rows.length * cols.length); // pair index + 1 (no Map: a large group has more pairs than one holds)
      g.forEach((p, k) => { const a = rowOf(p), b = colOf(p); w[a][b] = big + p.v; at[a * cols.length + b] = k + 1; });
      hungarian(w).forEach((b, a) => { const k = at[a * cols.length + b]; if (k) chosen.push(g[k - 1]); });
      continue;
    }
    const edges = g.map((p) => ({ a: rowOf(p), b: colOf(p), w: big + p.v, p }));
    const work = { steps: 0 };
    const found = augmenting(rows.length, cols.length, edges, Math.min(maxSteps, totalSteps), work);
    totalSteps -= work.steps;
    if (found) { for (const e of found) chosen.push(e.p); continue; }
    chosen.push(...greedy(g)); greedyGroups++;
  }
  return { chosen, greedy: greedyGroups };
}

/** Maximum-weight matching of a sparse bipartite graph (nL left, nR right nodes; edges [{a (left), b (right), w > 0}]) whose
 *  weights put the number of pairs first (see assign): successive shortest augmenting paths on the costs -w, Dijkstra with
 *  potentials, from every free left node at once. Each path adds a pair, and the cheapest path at each count gives the best
 *  matching of that count, so augmenting until no path is left gives the most pairs, then the greatest weight. -> the edges,
 *  or null past `budget` steps of work. */
function augmenting(nL, nR, edges, budget = Infinity, work = {}) {
  let steps = 0;
  const adj = Array.from({ length: nL }, () => []);
  for (const e of edges) adj[e.a].push(e);
  const potL = new Float64Array(nL), potR = new Float64Array(nR);
  for (const e of edges) if (-e.w < potR[e.b]) potR[e.b] = -e.w; // reduced costs -w + potL - potR >= 0 from the start
  // a sink behind every free right node (cost 0 to it): paths ending at different right nodes are only comparable through it.
  // Its potential stays at most every free right node's, so the edges to it keep reduced costs potR - potT >= 0.
  let potT = Infinity;
  for (let b = 0; b < nR; b++) if (potR[b] < potT) potT = potR[b];
  let wMax = 0;
  for (const e of edges) if (e.w > wMax) wMax = e.w;
  const eps = 1e-9 * (1 + wMax);
  const matchL = new Array(nL).fill(null), matchR = new Array(nR).fill(null); // the matched edge
  const distL = new Float64Array(nL), distR = new Float64Array(nR), doneL = new Uint8Array(nL), doneR = new Uint8Array(nR);
  // a binary heap of (dist, node) in typed arrays (node < nL: left a; else right nL + b)
  let hd = new Float64Array(1024), hx = new Int32Array(1024), hn = 0;
  const push = (d, x) => {
    if (hn === hd.length) { const d2 = new Float64Array(2 * hn), x2 = new Int32Array(2 * hn); d2.set(hd); x2.set(hx); hd = d2; hx = x2; }
    let k = hn++;
    while (k) { const q = (k - 1) >> 1; if (hd[q] <= d) break; hd[k] = hd[q]; hx[k] = hx[q]; k = q; }
    hd[k] = d; hx[k] = x;
  };
  const pop = () => { // -> the node; its distance left in popD
    const x = hx[0]; popD = hd[0];
    const d = hd[--hn], y = hx[hn];
    let k = 0;
    for (;;) { const l = 2 * k + 1, r = l + 1; let m = -1, md = d; if (l < hn && hd[l] < md) { m = l; md = hd[l]; } if (r < hn && hd[r] < md) m = r; if (m < 0) break; hd[k] = hd[m]; hx[k] = hx[m]; k = m; }
    if (hn) { hd[k] = d; hx[k] = y; }
    return x;
  };
  let popD = 0;
  const seenR = new Int32Array(nR), stackA = new Int32Array(nL), stackK = new Int32Array(nL), via = new Array(nL);
  for (let phase = 1; ; phase++) {
    // shortest distances from every free left node over alternating paths, up to the nearest free right node
    distL.fill(Infinity); distR.fill(Infinity); doneL.fill(0); doneR.fill(0);
    steps += 3 * (nL + nR); // the resets and the potentials, as work
    hn = 0;
    for (let a = 0; a < nL; a++) if (!matchL[a]) { distL[a] = 0; push(0, a); }
    let D = Infinity;
    while (hn) {
      const x = pop(), d = popD;
      if (d > D) break;
      if (x < nL) {
        if (doneL[x] || d > distL[x]) continue;
        doneL[x] = 1;
        steps += adj[x].length;
        if (steps > budget) { work.steps = steps; return null; } // too costly: the caller matches best overlap first
        for (const e of adj[x]) {
          if (matchL[x] === e) continue;
          const nd = d + (-e.w + potL[x] - potR[e.b]);
          if (nd < distR[e.b]) { distR[e.b] = nd; push(nd, nL + e.b); }
        }
      } else {
        const b = x - nL;
        if (doneR[b] || d > distR[b]) continue;
        doneR[b] = 1;
        if (!matchR[b]) { D = Math.min(D, d + potR[b] - potT); continue; } // the sink's distance through b
        const e = matchR[b], a = e.a, nd = d + (e.w + potR[b] - potL[a]);
        if (nd < distL[a]) { distL[a] = nd; push(nd, a); }
      }
    }
    if (D === Infinity) break; // no augmenting path: done
    // potentials: every reduced cost stays >= 0, and every shortest augmenting path is now made of zero-cost edges
    for (let a = 0; a < nL; a++) potL[a] += Math.min(distL[a], D);
    for (let b = 0; b < nR; b++) potR[b] += Math.min(distR[b], D);
    potT += D;
    // every vertex-disjoint augmenting path of zero-cost edges at once (all shortest, so the matching stays optimal for its
    // size): a depth-first search from each free left node, each right node tried once a phase
    const tight = (e) => Math.abs(-e.w + potL[e.a] - potR[e.b]) <= eps;
    let grown = 0;
    for (let s0 = 0; s0 < nL; s0++) {
      if (matchL[s0]) continue;
      let top = 0;
      stackA[0] = s0; stackK[0] = 0;
      while (top >= 0) {
        const a = stackA[top], list = adj[a];
        let k = stackK[top], next = -1;
        for (; k < list.length; k++) {
          const e = list[k];
          steps++;
          if (matchL[a] === e || seenR[e.b] === phase || !tight(e)) continue;
          // a free right node ends a path only if its edge to the sink is tight too
          if (!matchR[e.b] && Math.abs(potR[e.b] - potT) > eps) continue;
          seenR[e.b] = phase;
          if (!matchR[e.b]) { // free: flip the path s0 .. a -> e.b
            let ee = e;
            for (let t = top; t >= 0; t--) {
              const aa = stackA[t], prev = matchL[aa];
              matchL[aa] = ee; matchR[ee.b] = ee;
              ee = t ? via[stackA[t - 1]] : null;
              void prev;
            }
            grown++;
            top = -2; // done with this source
            break;
          }
          via[a] = e; // go on through the left node matched to e.b
          next = matchR[e.b].a;
          k++;
          break;
        }
        if (top === -2) break;
        stackK[top] = k;
        if (next >= 0) { top++; stackA[top] = next; stackK[top] = 0; } else top--;
      }
    }
    if (!grown) throw new Error('matching: no zero-cost augmenting path (internal error)');
    if (steps > budget) { work.steps = steps; return null; }
  }
  work.steps = steps;
  return matchL.filter(Boolean);
}

/** Maximum-weight assignment of rows to columns (rows <= columns; weight 0: no pair) by the Hungarian method on the costs
 *  -weight. -> for each row, its column. O(rows^2 x columns). */
function hungarian(w) {
  const n = w.length, m = w[0].length, INF = Infinity;
  const u = new Float64Array(n + 1), v = new Float64Array(m + 1), p = new Int32Array(m + 1), way = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(m + 1).fill(INF), used = new Uint8Array(m + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = INF, j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = -w[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        // ties to a free column: it ends the search (identical boxes tie everywhere, and walking every assigned column is
        // the method's worst case)
        if (minv[j] < delta || (minv[j] === delta && p[j] === 0 && p[j1] !== 0)) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const out = new Array(n);
  for (let j = 1; j <= m; j++) if (p[j]) out[p[j] - 1] = j - 1;
  return out;
}

const stats = (xs) => {
  if (!xs.length) return null;
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  return { mean, rms: Math.sqrt(xs.reduce((s, x) => s + x * x, 0) / xs.length), max_abs: Math.max(...xs.map(Math.abs)) };
};

/** truth, detections: [{id, t0, t1, f0, f1}]. -> {threshold, truth, detections, hits, misses, false_alarms, precision, recall,
 *  f1, matches: [{truth, detection (ids), truth_index, detection_index, iou, start_error_s, end_error_s, centre_error_hz,
 *  bandwidth_error_hz}] (detection minus truth), missed / false: [ids], missed_index / false_index: [indices] (ids need not be
 *  unique: a detector may repeat them), matching ('optimal' or a note), errors: {start_s, end_s, centre_hz, bandwidth_hz: {mean, rms, max_abs}}}. */
function score(truth, detections, { threshold = 0.5, limits } = {}) {
  if (!(threshold > 0 && threshold <= 1)) throw new Error(`threshold: an overlap (IoU) above 0 and at most 1, got ${threshold}`);
  const pairs = [];
  // only pairs that overlap in time can match. Detections sorted by start: those that can overlap truth box t start after
  // t.t0 - (the longest detection) and before t.t1, a range found by binary search
  const order = detections.map((d, j) => j).sort((a, b) => detections[a].t0 - detections[b].t0);
  const starts = order.map((j) => detections[j].t0);
  const longest = detections.reduce((m, d) => Math.max(m, d.t1 - d.t0), 0);
  const firstAtLeast = (x) => { let lo = 0, hi = starts.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid] < x) lo = mid + 1; else hi = mid; } return lo; };
  truth.forEach((t, i) => {
    for (let k = firstAtLeast(t.t0 - longest); k < order.length; k++) {
      const j = order[k], d = detections[j];
      if (d.t0 >= t.t1) break;
      const v = iou(t, d);
      // an overlap of exactly 1/3 at 1/3 matches, rounding or not; boxes that do not overlap never do, whatever the threshold
      if (v > 0 && v >= threshold * (1 - 1e-9)) pairs.push({ i, j, v });
    }
  });
  const tUsed = new Array(truth.length).fill(false), dUsed = new Array(detections.length).fill(false), matches = [];
  const assigned = assign(pairs, truth.length, limits);
  for (const p of assigned.chosen) {
    tUsed[p.i] = dUsed[p.j] = true;
    const t = truth[p.i], d = detections[p.j];
    matches.push({
      truth: t.id, detection: d.id, truth_index: p.i, detection_index: p.j, iou: p.v, start_error_s: d.t0 - t.t0, end_error_s: d.t1 - t.t1,
      centre_error_hz: (d.f0 + d.f1) / 2 - (t.f0 + t.f1) / 2, bandwidth_error_hz: (d.f1 - d.f0) - (t.f1 - t.f0),
    });
  }
  matches.sort((a, b) => b.iou - a.iou || a.truth_index - b.truth_index); // best overlap first, as before
  const hits = matches.length;
  const missedAt = truth.map((_, i) => i).filter((i) => !tUsed[i]), falseAt = detections.map((_, j) => j).filter((j) => !dUsed[j]);
  const missed = missedAt.map((i) => truth[i].id), falses = falseAt.map((j) => detections[j].id);
  const precision = detections.length ? hits / detections.length : null, recall = truth.length ? hits / truth.length : null;
  return {
    threshold, truth: truth.length, detections: detections.length, hits, misses: missed.length, false_alarms: falses.length,
    precision, recall, f1: precision && recall ? (2 * precision * recall) / (precision + recall) : precision === null || recall === null ? null : 0,
    matches, missed, false: falses, missed_index: missedAt, false_index: falseAt,
    // 'optimal', or how many groups of overlapping boxes were too large to solve and were matched best overlap first
    matching: assigned.greedy ? `best overlap first in ${assigned.greedy} group${assigned.greedy > 1 ? 's' : ''} of overlapping boxes too large to solve exactly; optimal elsewhere` : 'optimal',
    errors: {
      start_s: stats(matches.map((m) => m.start_error_s)), end_s: stats(matches.map((m) => m.end_error_s)),
      centre_hz: stats(matches.map((m) => m.centre_error_hz)), bandwidth_hz: stats(matches.map((m) => m.bandwidth_error_hz)),
    },
  };
}

// ---------------------------------------------------------------- ground truth

/** The truth file beside a recording: <stem>.truth.json (the candidates format). */
function truthPath(desc) {
  return `${(desc.metaPath || desc.dataPath).replace(/\.sigmf-(meta|data)$/i, '')}.truth.json`;
}

/** Truth boxes from the recording's SigMF annotations (those with a sample count and both frequency edges; the rest are
 *  points or labels, not boxes). -> [{id, t0, t1, f0, f1, label?}]. */
function annotationBoxes(desc) {
  const fs_ = desc.sampleRate, out = [];
  (desc.annotations || []).forEach((a, i) => {
    if (!(a.sampleCount > 0) || a.freqLo === null || a.freqHi === null || !(fs_ > 0)) return;
    const b = { id: `a${i + 1}`, t0: a.sampleStart / fs_, t1: (a.sampleStart + a.sampleCount) / fs_, f0: Math.min(a.freqLo, a.freqHi), f1: Math.max(a.freqLo, a.freqHi) };
    if (a.label) b.label = a.label;
    out.push(b);
  });
  return out;
}

/** The recording's truth: its truth file if there is one, else its SigMF annotations. -> {source ('file' | 'annotations' |
 *  null), path, boxes}. */
function loadTruth(desc, file = truthPath(desc)) {
  if (fs.existsSync(file)) return { source: 'file', path: file, boxes: candidates.load(file, { max: Infinity }).candidates };
  const boxes = annotationBoxes(desc);
  return { source: boxes.length ? 'annotations' : null, path: boxes.length ? desc.metaPath : null, boxes };
}

/** A box as a candidates-format entry (truth files are candidates files). */
const asEntry = (b) => ({
  id: b.id, frequency_hz: (b.f0 + b.f1) / 2, bandwidth_hz: b.f1 - b.f0, start_time_s: b.t0, end_time_s: b.t1, ...(b.label ? { label: b.label } : {}),
});

/** Appends `boxes` to the truth file (made if missing), numbering new ids after the highest t<N>. -> the ids given. */
function appendTruthFile(file, boxes, recordingName) {
  let doc = { recording: recordingName, candidates: [] };
  if (fs.existsSync(file)) {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(doc)) doc = { candidates: doc };
    if (!candidates.entriesOf(doc)) throw new Error(`${path.basename(file)} holds no candidate list`);
  }
  const list = candidates.entriesOf(doc);
  let next = 1 + list.reduce((m, e) => { const k = /^t(\d+)$/.exec(String(e && e.id)); return k ? Math.max(m, +k[1]) : m; }, 0);
  const ids = [];
  for (const b of boxes) { const id = `t${next++}`; ids.push(id); list.push(asEntry({ ...b, id })); }
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  return ids;
}

/** Where the top-level "annotations" array of SigMF text `text` ends (the index of its ']'), and whether it holds anything; or
 *  where the top-level object closes when there is none. A small scanner (strings, escapes, nesting), so the file is changed
 *  only by what is inserted. */
function locateAnnotations(text) {
  let depth = 0, i = 0, key = null, keyAt = -1, lastKey = null, lastKeyAt = -1, annKeyAt = -1, arrayDepth = -1, arrayHasItems = false, rootClose = -1, inString = false, strStart = 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') { inString = false; key = text.slice(strStart, i); keyAt = strStart - 1; }
      continue;
    }
    // anything but white space and its own ']' inside the annotations array is an item
    if (arrayDepth === 2 && depth >= 2 && !/\s/.test(ch) && !(depth === 2 && ch === ']')) arrayHasItems = true;
    if (ch === '"') { inString = true; strStart = i + 1; continue; }
    if (ch === ':') { if (depth === 1) { lastKey = key; lastKeyAt = keyAt; } continue; }
    if (ch === '{' || ch === '[') {
      depth++;
      if (ch === '[' && depth === 2 && lastKey === 'annotations') { arrayDepth = 2; arrayHasItems = false; annKeyAt = lastKeyAt; }
      continue;
    }
    if (ch === '}' || ch === ']') {
      if (depth === 2 && arrayDepth === 2 && ch === ']') return { at: i, kind: 'array', empty: !arrayHasItems, keyAt: annKeyAt };
      depth--;
      if (depth === 0) { rootClose = i; break; }
      continue;
    }
    if (depth === 1 && ch === ',') lastKey = null;
  }
  if (rootClose < 0) throw new Error('not a JSON object');
  return { at: rootClose, kind: 'root' };
}

/** text cut at the white space ending just before index `at`: [up to it, the rest (that white space included)]. */
function split(text, at) {
  let k = at;
  while (k > 0 && /\s/.test(text[k - 1])) k--;
  return [text.slice(0, k), text.slice(k)];
}

/** Appends SigMF annotations for `boxes` to the .sigmf-meta at `metaPath`, inserting text only: everything already in the file
 *  stays byte for byte. -> the annotations written. */
function appendAnnotations(metaPath, boxes, { sampleRate, comment = 'ground truth (RF Toolbench)' }) {
  const text = fs.readFileSync(metaPath, 'utf8');
  const before = JSON.parse(text); // refuse to edit what is not JSON
  if (!before || typeof before !== 'object' || Array.isArray(before)) throw new Error(`${path.basename(metaPath)} is not a SigMF object`);
  if (before.annotations !== undefined && !Array.isArray(before.annotations)) throw new Error(`${path.basename(metaPath)}: its "annotations" is not a list`);
  const had = (before.annotations || []).length;
  const anns = boxes.map((b) => {
    const start = Math.max(0, Math.round(b.t0 * sampleRate)), end = Math.round(b.t1 * sampleRate);
    return {
      'core:sample_start': start, 'core:sample_count': Math.max(1, end - start),
      'core:freq_lower_edge': b.f0, 'core:freq_upper_edge': b.f1, 'core:label': b.label || 'truth', 'core:comment': comment,
    };
  });
  const loc = locateAnnotations(text);
  const indentOf = (k) => ' '.repeat(k);
  // the file's own line ending (Windows files keep CRLF)
  const crlf = (text.match(/\r\n/g) || []).length, lf = (text.match(/\n/g) || []).length;
  const NL = crlf * 2 > lf ? '\r\n' : '\n'; // the ending most lines use
  const item = (a, pad) => JSON.stringify(a, null, 2).split('\n').map((l) => pad + l).join(NL);
  let out;
  if (loc.kind === 'array') {
    // match the file's indentation: of the line holding "annotations", plus two
    const lineStart = text.lastIndexOf('\n', loc.keyAt) + 1;
    const lead = /^[ \t]*/.exec(text.slice(lineStart))[0], tabs = lead.includes('\t');
    // a tab-indented file: one more tab, and tabs within the item too
    const pad = tabs ? `${lead}\t` : indentOf(lead.length + 2);
    const body = anns.map((a) => (tabs ? JSON.stringify(a, null, '\t').split('\n').map((l) => pad + l).join(NL) : item(a, pad))).join(`,${NL}`);
    const [head, tail] = split(text, loc.at);
    // an empty "[]" on one line opens up; otherwise the new items go after the last, before the white space that closed it
    out = `${head}${loc.empty ? '' : ','}${NL}${body}${loc.empty && !/\n/.test(text.slice(head.length, loc.at)) ? `${NL}${lead}` : ''}${tail}`;
  } else {
    const [head, tail] = split(text, loc.at);
    const empty = /\{$/.test(head);
    out = `${head}${empty ? '' : ','}${NL}  "annotations": [${NL}${anns.map((a) => item(a, '    ')).join(`,${NL}`)}${NL}  ]${/\n/.test(tail.slice(0, tail.indexOf('}'))) ? '' : NL}${tail}`;
  }
  // never write a broken file, nor one that does not read back as the old annotations plus the new (an escaped or repeated
  // "annotations" key, where JSON's last-key-wins would hide what was inserted)
  const after = JSON.parse(out);
  const list = after && after.annotations;
  if (!Array.isArray(list) || list.length !== had + anns.length || JSON.stringify(list.slice(had)) !== JSON.stringify(anns)
    || JSON.stringify(list.slice(0, had)) !== JSON.stringify(before.annotations || [])) {
    throw new Error(`${path.basename(metaPath)}: could not add to its annotations safely (an unusual layout); use a truth file instead`);
  }
  fs.writeFileSync(metaPath, out);
  return anns;
}

module.exports = { iou, score, truthPath, annotationBoxes, loadTruth, appendTruthFile, appendAnnotations, locateAnnotations, asEntry };
