'use strict';
// Watches a recording's files (data, SigMF meta, sidecar) for changes made outside the viewer: a script rewriting its output,
// a capture still being written. fs.watchFile polls stat(), which also follows a file replaced by rename (an atomic write), where
// fs.watch would keep watching the old inode. A change is reported once the files have been still for `settleMs`, or at least
// every `maxWaitMs` while they keep changing (a growing capture), so a half-written file is rarely read.

const fs = require('fs');

class RecordingWatcher {
  /** @param paths  files to watch (missing ones are watched too: they may appear)
   *  @param onChange  () => void, called after a change has settled
   *  @param opts  {intervalMs = 300, settleMs = 500, maxWaitMs = 2000} */
  constructor(paths, onChange, { intervalMs = 300, settleMs = 500, maxWaitMs = 2000 } = {}) {
    this.paths = [...new Set(paths.filter(Boolean))];
    this.onChange = onChange;
    this.opts = { intervalMs, settleMs, maxWaitMs };
    this.timer = null;
    this.first = 0; // when the current burst of changes began
    this.disposed = false;
    this.listener = (cur, prev) => { if (cur.mtimeMs !== prev.mtimeMs || cur.size !== prev.size || cur.ino !== prev.ino) this.changed(); };
    for (const p of this.paths) fs.watchFile(p, { interval: intervalMs, persistent: false }, this.listener);
  }

  changed() {
    if (this.disposed || Date.now() < (this.mutedUntil || 0)) return;
    const now = Date.now();
    if (!this.timer) this.first = now;
    clearTimeout(this.timer);
    // still changing: wait for quiet, but not longer than maxWaitMs from the first change
    const wait = Math.max(0, Math.min(this.opts.settleMs, this.first + this.opts.maxWaitMs - now));
    this.timer = setTimeout(() => { this.timer = null; if (!this.disposed) this.onChange(); }, wait);
  }

  /** Ignores changes for `ms` (and drops one pending): for a change the extension made itself and has already shown. */
  mute(ms = 1500) {
    clearTimeout(this.timer);
    this.timer = null;
    this.mutedUntil = Date.now() + ms;
  }

  /** Watches a different set of paths (the recording's sidecar or meta file may change with its metadata). */
  setPaths(paths) {
    const next = [...new Set(paths.filter(Boolean))];
    for (const p of this.paths) if (!next.includes(p)) fs.unwatchFile(p, this.listener);
    for (const p of next) if (!this.paths.includes(p)) fs.watchFile(p, { interval: this.opts.intervalMs, persistent: false }, this.listener);
    this.paths = next;
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    for (const p of this.paths) fs.unwatchFile(p, this.listener);
  }
}

/** The files whose changes change what the viewer shows. */
const watchedPaths = (desc) => [desc.dataPath, desc.metaPath, desc.sidecarPath, desc.sidecarWrite];

module.exports = { RecordingWatcher, watchedPaths };
