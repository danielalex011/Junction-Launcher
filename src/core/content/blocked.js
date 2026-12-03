'use strict';
// Some CurseForge authors don't allow third-party downloads. Instead of
// working around that, Junction opens the file page and watches your
// Downloads folder, then moves the file into place once it's there.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { EventEmitter } = require('events');
const { hashFile } = require('../util');
const { curseFingerprintFile } = require('../sources/fingerprint');

/** The sentence for a file that is not the one asked for. */
const notThatFile = (fileName) => `This isn't ${fileName}. Download that exact file from CurseForge and try again.`;

/**
 * Is this file the one CurseForge lists? `expected`: { sha1, size, fingerprint }.
 * With a SHA-1 it must match (that means the very same bytes). Without one, the CurseForge fingerprint (murmur2)
 * or the file length has to match.
 */
async function matchesExpected(file, expected) {
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile() || !st.size) return false;
  try {
    if (expected.sha1) return (await hashFile(file, 'sha1')) === String(expected.sha1).toLowerCase();
    if (expected.size && st.size === Number(expected.size)) return true;
    if (expected.fingerprint) return (await curseFingerprintFile(file)) === Number(expected.fingerprint);
  } catch { /* unreadable: not it */ }
  return false;
}

/** What to wait for when the author of a CurseForge modpack blocks third-party downloads of the pack zip itself. */
class PackBlockedError extends Error {
  constructor(info) {
    super(`The author of ${info.packName} only allows downloads from the CurseForge website. Download ${info.fileName} there, then Junction will pick it up.`);
    this.code = 'PACK_BLOCKED';
    this.blockedPack = info;
  }
}

/** "name.zip" and the "name (1).zip" copies browsers make. */
function isNameOf(fileName, candidate) {
  if (candidate === fileName) return true;
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  return candidate.startsWith(`${stem} (`) && candidate.endsWith(`)${ext}`) && /^\d+$/.test(candidate.slice(stem.length + 2, candidate.length - ext.length - 1));
}

class BlockedWatcher extends EventEmitter {
  /** `content` needs acceptManualFile(instId, item, file). Items: { title, fileName, pageUrl, sha1?, size?, fingerprint? }. */
  constructor(content, instId, items, downloadsDir) {
    super();
    this.content = content;
    this.instId = instId;
    this.items = items.map((i) => ({ ...i, done: false }));
    this.dir = downloadsDir;
    this.watcher = null;
    this.timer = null;
    this.busy = false;
    this.completed = false;
    this.message = null; // why the last hand-picked file was refused
    this.seen = new Map(); // path -> { key, ok }: a file is only hashed again when it changes
  }

  start() {
    try {
      this.watcher = fs.watch(this.dir, () => this.scan());
    } catch { /* fall back to polling only */ }
    this.timer = setInterval(() => this.scan(), 2500);
    this.scan();
    return this;
  }

  stop() {
    if (this.watcher) this.watcher.close();
    this.watcher = null;
    clearInterval(this.timer);
  }

  status() {
    return this.items.map(({ title, fileName, pageUrl, done, error }) => ({ title, fileName, pageUrl, done, error }));
  }

  async tryFile(item, file) {
    try {
      await this.content.acceptManualFile(this.instId, item, file);
      item.done = true;
      item.error = null;
      this.emit('update', this.status());
      return true;
    } catch (e) {
      item.error = e.message;
      this.emit('update', this.status());
      return false;
    }
  }

  finishIfDone() {
    if (this.completed || !this.items.every((i) => i.done)) return;
    this.completed = true;
    this.stop();
    this.emit('complete');
  }

  /** Looks through Downloads: files with the expected name, and renamed ones with the expected length. */
  async scan() {
    if (this.busy || this.completed) return;
    this.busy = true;
    try {
      const names = await fsp.readdir(this.dir).catch(() => []);
      const stats = new Map();
      const statOf = async (n) => {
        if (!stats.has(n)) stats.set(n, await fsp.stat(path.join(this.dir, n)).catch(() => null));
        return stats.get(n);
      };
      for (const item of this.items) {
        if (item.done) continue;
        const ext = path.extname(item.fileName).toLowerCase();
        for (const n of names) {
          if (path.extname(n).toLowerCase() !== ext) continue;
          const named = isNameOf(item.fileName, n);
          if (!named && !item.size) continue;
          const st = await statOf(n);
          if (!st || !st.isFile() || !st.size || (!named && st.size !== Number(item.size))) continue;
          const full = path.join(this.dir, n);
          const key = `${st.size}:${st.mtimeMs}`;
          const id = `${item.fileName}|${full}`;
          const before = this.seen.get(id);
          if (before?.key === key && before.settled) continue;
          if (await matchesExpected(full, item)) {
            this.seen.set(id, { key, settled: true });
            if (await this.tryFile(item, full)) break;
          } else if (named) {
            // Only complain once the file has stopped changing (a download may still be writing it).
            const settled = before?.key === key;
            this.seen.set(id, { key, settled });
            if (settled && !item.error) { item.error = notThatFile(item.fileName); this.emit('update', this.status()); }
          } else this.seen.set(id, { key, settled: true });
        }
      }
      this.finishIfDone();
    } finally {
      this.busy = false;
    }
  }

  /** User picked files by hand (file dialog). `message` says why one was refused. */
  async offer(filePaths) {
    this.message = null;
    for (const f of filePaths) {
      const base = path.basename(f);
      let item = null;
      for (const i of [...this.items].sort((a, b) => Number(isNameOf(b.fileName, base)) - Number(isNameOf(a.fileName, base)))) {
        if (await matchesExpected(f, i)) { item = i; break; }
      }
      if (item) { if (!item.done) await this.tryFile(item, f); continue; }
      const named = this.items.find((i) => !i.done && isNameOf(i.fileName, base)) || (this.items.length === 1 ? this.items[0] : null);
      this.message = named ? notThatFile(named.fileName) : `${base} isn't one of the files in this list. Download the exact files from CurseForge and try again.`;
    }
    this.finishIfDone();
    return this.status();
  }
}

module.exports = { BlockedWatcher, PackBlockedError, matchesExpected, notThatFile, isNameOf };
