'use strict';
// Temp-folder cleanup for dev scripts (tools/ui-check.js). Only ever touches folders whose name starts with the
// given prefix, directly inside the given folder.
const fs = require('node:fs');
const path = require('node:path');

const DAY = 24 * 60 * 60 * 1000;

// Removes leftover <prefix>* folders older than maxAge (by modification time). Files, links and other names are left alone.
// Returns the names it removed.
function sweepOld(dir, prefix, { maxAge = DAY, now = Date.now() } = {}) {
  if (!prefix) throw new Error('sweepOld needs a prefix');
  const removed = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return removed; }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isDirectory() || now - st.mtimeMs <= maxAge) continue;
      fs.rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      removed.push(name);
    } catch { /* in use or gone: try again next time */ }
  }
  return removed;
}

// Deletes a folder, retrying while files in it are still locked (Windows keeps them busy for a moment after a process exits).
function removeFolder(folder) {
  try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* left for the next sweep */ }
  return !fs.existsSync(folder);
}

// Stops a child process and waits (up to `ms`) until it has exited.
function stopChild(child, ms = 10000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { child.kill(); } catch { clearTimeout(t); resolve(); }
  });
}

module.exports = { sweepOld, removeFolder, stopChild, DAY };
