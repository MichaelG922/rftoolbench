'use strict';
// Scoring a detector: its candidates (detections) against ground truth, as time-frequency boxes {t0, t1 (s), f0, f1 (absolute
// Hz)}. A detection matches a truth box when their overlap -- intersection over union of the two rectangles (IoU) -- is at
// least the threshold. Matching is one to one, best overlap first (ties: earlier truth, then earlier detection), so each box
// counts once. Truth comes from the recording's SigMF annotations or a truth file (the candidates format).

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

const stats = (xs) => {
  if (!xs.length) return null;
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  return { mean, rms: Math.sqrt(xs.reduce((s, x) => s + x * x, 0) / xs.length), max_abs: Math.max(...xs.map(Math.abs)) };
};

/** truth, detections: [{id, t0, t1, f0, f1}]. -> {threshold, truth, detections, hits, misses, false_alarms, precision, recall,
 *  f1, matches: [{truth, detection (ids), truth_index, detection_index, iou, start_error_s, end_error_s, centre_error_hz,
 *  bandwidth_error_hz}] (detection minus truth), missed / false: [ids], missed_index / false_index: [indices] (ids need not be
 *  unique: a detector may repeat them), errors: {start_s, end_s, centre_hz, bandwidth_hz: {mean, rms, max_abs}}}. */
function score(truth, detections, { threshold = 0.5 } = {}) {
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
  pairs.sort((a, b) => b.v - a.v || a.i - b.i || a.j - b.j);
  const tUsed = new Array(truth.length).fill(false), dUsed = new Array(detections.length).fill(false), matches = [];
  for (const p of pairs) {
    if (tUsed[p.i] || dUsed[p.j]) continue;
    tUsed[p.i] = dUsed[p.j] = true;
    const t = truth[p.i], d = detections[p.j];
    matches.push({
      truth: t.id, detection: d.id, truth_index: p.i, detection_index: p.j, iou: p.v, start_error_s: d.t0 - t.t0, end_error_s: d.t1 - t.t1,
      centre_error_hz: (d.f0 + d.f1) / 2 - (t.f0 + t.f1) / 2, bandwidth_error_hz: (d.f1 - d.f0) - (t.f1 - t.f0),
    });
  }
  const hits = matches.length;
  const missedAt = truth.map((_, i) => i).filter((i) => !tUsed[i]), falseAt = detections.map((_, j) => j).filter((j) => !dUsed[j]);
  const missed = missedAt.map((i) => truth[i].id), falses = falseAt.map((j) => detections[j].id);
  const precision = detections.length ? hits / detections.length : null, recall = truth.length ? hits / truth.length : null;
  return {
    threshold, truth: truth.length, detections: detections.length, hits, misses: missed.length, false_alarms: falses.length,
    precision, recall, f1: precision && recall ? (2 * precision * recall) / (precision + recall) : precision === null || recall === null ? null : 0,
    matches, missed, false: falses, missed_index: missedAt, false_index: falseAt,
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
