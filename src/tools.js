'use strict';
// External tools (the rftoolbench.tools setting): run your own command on a selected box. The box is extracted to a temporary
// SigMF recording first; the command's ${...} placeholders are filled in, shell-quoted, and it runs in a VS Code terminal.

const PLACEHOLDERS = {
  meta: 'the extracted .sigmf-meta path',
  data: 'the extracted .sigmf-data path (cf32_le)',
  base: 'the extracted path without .sigmf-meta / .sigmf-data',
  rate: 'its sample rate (sps)',
  frequency: 'the box centre (Hz)',
  bandwidth: 'the box width (Hz)',
  start: 'the box start (s from the start of the recording)',
  end: 'the box end (s)',
  recording: 'the original recording\'s data file',
};

/** Quotes `s` as one argument for a POSIX shell (single quotes) or Windows (cmd / PowerShell: double quotes). */
function quote(s, windows = process.platform === 'win32') {
  s = String(s);
  if (windows) return `"${s.replace(/"/g, '""')}"`;
  return /^[A-Za-z0-9_./:=+@%-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command with every ${name} filled from `vars` and quoted; an unknown name throws (a typo should not run as text). */
function expand(command, vars, windows) {
  return command.replace(/\$\{(\w+)\}/g, (_, name) => {
    if (!(name in vars)) throw new Error(`unknown placeholder \${${name}} (known: ${Object.keys(PLACEHOLDERS).map((k) => `\${${k}}`).join(' ')})`);
    return quote(vars[name], windows);
  });
}

/** The usable entries of the setting: {name, command}, both non-empty strings, names unique (the first wins). -> {tools, problems}. */
function validateTools(list) {
  const tools = [], problems = [];
  if (list == null) return { tools, problems };
  if (!Array.isArray(list)) return { tools, problems: ['rftoolbench.tools must be a list of {"name", "command"} entries'] };
  list.forEach((t, k) => {
    if (!t || typeof t !== 'object' || typeof t.name !== 'string' || !t.name.trim() || typeof t.command !== 'string' || !t.command.trim()) {
      problems.push(`entry ${k + 1} needs a "name" and a "command"`);
      return;
    }
    if (tools.some((u) => u.name === t.name.trim())) { problems.push(`"${t.name}" is listed twice; the first is used`); return; }
    tools.push({ name: t.name.trim(), command: t.command.trim() });
  });
  return { tools, problems };
}

/** Placeholder values for an extraction result `done` of `candidate` from recording `desc`. */
function variables(done, candidate, desc) {
  return {
    meta: done.meta_path, data: done.data_path, base: done.meta_path.replace(/\.sigmf-meta$/i, ''), rate: done.sample_rate_hz,
    frequency: candidate.frequency_hz, bandwidth: candidate.bandwidth_hz, start: candidate.start_time_s, end: candidate.end_time_s,
    recording: desc.dataPath,
  };
}

const fs = require('fs');
const path = require('path');
const TEMP_PREFIX = 'rftoolbench-tool-';
const TEMP_MAX_AGE_MS = 24 * 3600 * 1000;

/** Removes this extension's tool folders under `tmp` older than TEMP_MAX_AGE_MS (a tool may still be reading a newer one). */
function cleanTemp(tmp, now = Date.now()) {
  let removed = 0;
  for (const name of fs.readdirSync(tmp)) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const dir = path.join(tmp, name);
    try {
      if (now - fs.statSync(dir).mtimeMs > TEMP_MAX_AGE_MS) { fs.rmSync(dir, { recursive: true, force: true }); removed++; }
    } catch { /* gone already, or not ours to remove */ }
  }
  return removed;
}

module.exports = { quote, expand, validateTools, variables, cleanTemp, PLACEHOLDERS, TEMP_PREFIX };
