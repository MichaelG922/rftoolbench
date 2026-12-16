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
  output: 'a path for the tool to write its result to (extension from the tool\'s "output", default cf32): it opens beside the recording',
};

/** The shell family of a shell path (vscode.env.shell): 'powershell', 'cmd' or 'posix'. An unknown shell on Windows is taken
 *  as PowerShell, VS Code's default there. */
function shellKind(shellPath = '', windows = process.platform === 'win32') {
  const base = String(shellPath).split(/[\\/]/).pop().toLowerCase();
  if (/^(pwsh|powershell)(\.exe)?$/.test(base)) return 'powershell';
  if (base === 'cmd.exe' || base === 'cmd') return 'cmd';
  return windows && !/^(bash|sh|zsh|fish)(\.exe)?$/.test(base) ? 'powershell' : 'posix';
}

/** Quotes `s` as one literal argument for shell family `kind` (shellKind): POSIX and PowerShell single quotes, inside which
 *  nothing expands; for cmd.exe double quotes, refusing what cmd would still expand or end the quotes with (" % ! line breaks). */
function quote(s, kind = 'posix') {
  s = String(s);
  if (/^[A-Za-z0-9_./:=+@-]+$/.test(s)) return s;
  if (kind === 'powershell') return `'${s.replace(/['‘’‚‛]/g, "''")}'`;
  if (kind === 'cmd') {
    if (/["%!\r\n]/.test(s)) throw new Error(`cannot pass ${JSON.stringify(s)} safely to cmd.exe: use PowerShell or rename the file`);
    return `"${s}"`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command with every ${name} filled from `vars` and quoted for shell family `kind`; an unknown name throws (a typo should
 *  not run as text). */
function expand(command, vars, kind = 'posix') {
  return command.replace(/\$\{(\w+)\}/g, (_, name) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) throw new Error(`unknown placeholder \${${name}} (known: ${Object.keys(PLACEHOLDERS).map((k) => `\${${k}}`).join(' ')})`);
    return quote(vars[name], kind);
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
    if (/['"]\$\{\w+\}|\$\{\w+\}['"]/.test(t.command)) { // quoting a placeholder again would undo its quoting
      problems.push(`"${t.name}": leave placeholders unquoted (they are quoted for you)`);
      return;
    }
    if (t.output !== undefined && !OUTPUT_TYPES.includes(String(t.output).toLowerCase().replace(/^\./, ''))) {
      problems.push(`"${t.name}": output must be one of ${OUTPUT_TYPES.join(', ')}`);
      return;
    }
    tools.push({ name: t.name.trim(), command: t.command.trim(), ...(t.output !== undefined ? { output: String(t.output).toLowerCase().replace(/^\./, '') } : {}) });
  });
  return { tools, problems };
}

/** File types a tool may write to ${output} (those the viewer opens). */
const OUTPUT_TYPES = ['cf32', 'fc32', 'cfile', 'cs16', 'ci16', 'sc16', 'cs8', 'ci8', 'cu8', 'npy', 'npz', 'wav', 'sigmf-meta'];

/** Placeholder values for an extraction result `done` of `candidate` from recording `desc`; `output`: the ${output} path. */
function variables(done, candidate, desc, output = '') {
  return {
    output,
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

module.exports = { shellKind, quote, expand, validateTools, variables, cleanTemp, PLACEHOLDERS, TEMP_PREFIX, OUTPUT_TYPES };
