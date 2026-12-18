'use strict';
// Candidate lists, for overlaying boxes on a recording. Any tool can write one; the format is documented in README.md
// ("Candidates file format") and docs/candidates.schema.json:
//
//   {"recording": "...", "capture": {"sample_rate_hz", "center_frequency_hz"}, "candidates": [{"id", "frequency_hz",
//    "bandwidth_hz", "start_time_s", "end_time_s", "label", "records"}, ...]}      or just the array of candidates.
//
// Each candidate needs frequency_hz (absolute centre), bandwidth_hz, start_time_s and end_time_s (seconds from the start of the
// recording); everything else is optional.

const fs = require('fs');
const path = require('path');
const { formatHz } = require('./util');

const MAX_CANDIDATES = 20000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The list of candidate-shaped objects in a parsed file, or null. */
function entriesOf(doc) {
  if (Array.isArray(doc)) return doc;
  if (doc && typeof doc === 'object' && Array.isArray(doc.candidates)) return doc.candidates;
  return null;
}

function normalise(e, i) {
  const f = num(e.frequency_hz), bw = num(e.bandwidth_hz), t0 = num(e.start_time_s), t1 = num(e.end_time_s);
  if (f === null || bw === null || t0 === null || t1 === null || bw < 0) return null;
  const c = { id: String(e.id ?? `#${i + 1}`), f0: f - bw / 2, f1: f + bw / 2, t0: Math.min(t0, t1), t1: Math.max(t0, t1) };
  if (e.label !== undefined && e.label !== null && e.label !== '') c.label = String(e.label);
  if (num(e.records) !== null) c.records = e.records;
  return c;
}

/** Parse a candidates file. -> {path, candidates: [{id, f0, f1 (absolute Hz), t0, t1 (s), label?, records?}], total, skipped
 *  (entries without the four fields, or with a negative bandwidth), truncated, recording (path of the source recording, if the file names it; relative paths
 *  are taken from the file's folder), capture ({sample_rate_hz, center_frequency_hz} if given)}. Throws if the file holds no
 *  candidate list. */
function load(file, { max = MAX_CANDIDATES } = {}) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e instanceof SyntaxError) throw new Error(`${path.basename(file)} is not valid JSON (${e.message})`);
    throw e;
  }
  const entries = entriesOf(doc);
  if (!entries) throw new Error(`${path.basename(file)}: no candidate list (expected {"candidates": [...]} or an array; see the README's Candidates file format)`);
  const candidates = [];
  let skipped = 0;
  entries.forEach((e, i) => {
    const c = e && typeof e === 'object' ? normalise(e, i) : null;
    if (c) candidates.push(c); else skipped++;
  });
  candidates.sort((a, b) => a.t0 - b.t0 || a.f0 - b.f0);
  const named = !Array.isArray(doc) && typeof doc.recording === 'string' && doc.recording ? doc.recording : null;
  const recording = named ? path.resolve(path.dirname(file), named) : null;
  const capture = !Array.isArray(doc) && doc.capture && typeof doc.capture === 'object' ? doc.capture : null;
  return {
    path: file, candidates: candidates.slice(0, max), total: candidates.length, truncated: candidates.length > max,
    skipped, recording, capture,
  };
}

const stem = (p) => path.basename(p).replace(/\.sigmf-(meta|data)$/i, '').replace(/\.[^.]+$/, '');

/** Warnings about laying `list` (from load) over the recording `desc`: a different source recording, sample rate or centre, and
 *  candidates that fall outside the recording. */
function check(list, desc) {
  const notes = [];
  if (list.recording && stem(list.recording) !== stem(desc.dataPath)) notes.push(`made for ${path.basename(list.recording)}, not this recording`);
  const cap = list.capture;
  if (cap) {
    if (num(cap.sample_rate_hz) && desc.sampleRate && Math.abs(cap.sample_rate_hz - desc.sampleRate) > 1) notes.push(`its capture ran at ${formatHz(cap.sample_rate_hz).replace('Hz', 'sps')}`);
    if (num(cap.center_frequency_hz) && desc.sources && desc.sources.centerFreq && Math.abs(cap.center_frequency_hz - desc.centerFreq) > 1) notes.push(`its capture was centred on ${formatHz(cap.center_frequency_hz)}`);
  }
  if (desc.sampleRate) {
    const fc = desc.centerFreq || 0, dur = desc.sampleCount / desc.sampleRate;
    const outside = list.candidates.filter((c) => c.f1 < fc - desc.sampleRate / 2 || c.f0 > fc + desc.sampleRate / 2 || c.t0 > dur).length;
    if (outside) notes.push(`${outside} of ${list.candidates.length} lie outside this recording`);
  }
  return notes;
}

module.exports = { load, check, entriesOf, MAX_CANDIDATES };
