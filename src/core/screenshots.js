'use strict';
// The Screenshots page: the pictures in every instance's screenshots/ folder, small thumbnails for the grid (kept in
// cache/screenshots) and copy / show in folder / delete. The page only ever names an instance and a file; locate() turns
// that into a real path and refuses anything that isn't a picture directly inside that instance's screenshots folder.
// Plain Node, no Electron: main.js passes in what needs it (shrinking a picture, the clipboard, Explorer, the Recycle Bin).
const fsp = require('fs').promises;
const path = require('path');
const { ensureDir, hashBuffer, pool, imageTypeOfFile } = require('./util');

const SHOT_EXT = /\.(png|jpe?g)$/i;
const FOLDER = 'screenshots';
const GONE = "That screenshot isn't there any more. It may have been moved or deleted. Open the Screenshots page again to refresh the list.";
const REFUSED = "Junction can only open pictures that are in an instance's own screenshots folder. Open the Screenshots page again and pick one from there.";

const refused = () => Object.assign(new Error(REFUSED), { code: 'SHOT_REFUSED' });
const gone = () => Object.assign(new Error(GONE), { code: 'SHOT_GONE' });
const LOCKED = "Windows didn't let Junction open that screenshot. Close any program that has it open, then try again.";
const isMissing = (e) => ['ENOENT', 'ENOTDIR'].includes(e?.code);

/** A plain file name of a picture: no folders, no "..", no drive letter or ":stream". */
function isShotName(name) {
  return typeof name === 'string' && name.length <= 255 && !/[\\/:\u0000-\u001f]/.test(name) && SHOT_EXT.test(name) && name.isWellFormed();
}

/** When it was taken: from Minecraft's own file name (2027-01-31_18.05.09.png, in local time), else the file's modified time. */
function takenAt(name, mtimeMs) {
  const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})\.(\d{2})\.(\d{2})/.exec(name);
  if (m) {
    const [y, mo, d, hh, mi, s] = m.slice(1).map(Number);
    const t = new Date(y, mo - 1, d, hh, mi, s);
    if (t.getFullYear() === y && t.getMonth() === mo - 1 && t.getDate() === d && hh < 24 && mi < 60 && s < 60) return t.getTime();
  }
  return Math.round(mtimeMs);
}

/** The thumbnail's name in the cache: another path, size or modified time is another picture. */
const thumbKey = (file, st) => hashBuffer(Buffer.from(`${file}|${st.size}|${st.mtimeMs}`));

class Screenshots {
  /**
   * tools: { shrink(buffer) -> JPEG buffer or null, copy(path), reveal(path), trash(path) }, each may be async.
   * They are only ever given a path that locate() accepted.
   */
  constructor(ctx, instances, tools = {}) {
    this.instances = instances;
    this.tools = tools;
    this.cacheDir = path.join(ctx.paths.cache, FOLDER);
    this.making = new Map(); // thumbnail key -> promise, so one picture is never shrunk twice at once
    this.waiting = []; // thumbnails to make; the newest request goes first, because that is what is on screen now
    this.busy = false;
  }

  /** The real path of an instance's screenshots folder, or null when there is none. Refused when the folder itself is a link to somewhere else. */
  async folder(id) {
    if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id)) throw refused();
    try {
      const game = await fsp.realpath(this.instances.gameDir(id));
      const dir = await fsp.realpath(path.join(game, FOLDER));
      if (path.dirname(dir) !== game || path.basename(dir).toLowerCase() !== FOLDER) throw refused();
      return dir;
    } catch (e) {
      if (isMissing(e)) return null;
      throw e.code === 'SHOT_REFUSED' ? e : new Error(LOCKED);
    }
  }

  /** The checked real path of one screenshot, with its stat. Links are never followed, wherever they lead. */
  async locate(id, name) {
    if (!isShotName(name)) throw refused();
    const dir = await this.folder(id);
    if (!dir) throw gone();
    try {
      const full = path.join(dir, name);
      const st = await fsp.lstat(full);
      if (!st.isFile()) throw refused();
      const real = await fsp.realpath(full);
      if (path.dirname(real) !== dir) throw refused();
      return { file: real, stat: st };
    } catch (e) {
      if (isMissing(e)) throw gone();
      throw e.code === 'SHOT_REFUSED' ? e : new Error(LOCKED);
    }
  }

  /**
   * Every screenshot of every instance, newest first: { shots: [{ instanceId, instanceName, file, taken, size, version }], skipped }.
   * Instances without the folder are passed over; `skipped` names the ones whose folder is there but can't be used ('link' or 'unreadable').
   */
  async list() {
    const shots = [];
    const skipped = [];
    const keep = new Set();
    for (const inst of await this.instances.list()) {
      try {
        const dir = await this.folder(inst.id);
        if (!dir) continue;
        const names = (await fsp.readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && isShotName(e.name)).map((e) => e.name);
        await pool(names, 16, async (file) => {
          const full = path.join(dir, file);
          const st = await fsp.stat(full); // a file that vanished meanwhile is left out (pool collects the error)
          const version = thumbKey(full, st);
          keep.add(`${version}.jpg`);
          shots.push({ instanceId: inst.id, instanceName: inst.name, file, taken: takenAt(file, st.mtimeMs), size: st.size, version });
        }, { count: false });
      } catch (e) {
        skipped.push({ instanceId: inst.id, instanceName: inst.name, why: e.code === 'SHOT_REFUSED' ? 'link' : 'unreadable' });
      }
    }
    shots.sort((a, b) => b.taken - a.taken || a.instanceId.localeCompare(b.instanceId) || a.file.localeCompare(b.file));
    if (!skipped.length) await this.prune(keep);
    return { shots, skipped };
  }

  /** Deletes cached thumbnails of pictures that are gone or changed. */
  async prune(keep) {
    const old = (await fsp.readdir(this.cacheDir).catch(() => [])).filter((f) => f.endsWith('.jpg') && !keep.has(f));
    await pool(old, 8, (f) => fsp.rm(path.join(this.cacheDir, f), { force: true }), { count: false });
  }

  /** The full picture: { file, mime }. Anything that isn't really a PNG or JPEG inside is refused. */
  async picture(id, name) {
    const { file } = await this.locate(id, name);
    const type = await imageTypeOfFile(file);
    if (!type || !['image/png', 'image/jpeg'].includes(type.mime)) throw new Error("That file isn't a picture Junction can read. Open it from its folder to check it.");
    return { file, mime: type.mime };
  }

  /** A small JPEG of a screenshot, from the cache or made now. Null when the picture can't be read (half-written, damaged). */
  async thumbnail(id, name) {
    const { file, stat } = await this.locate(id, name);
    const key = thumbKey(file, stat);
    const cached = path.join(this.cacheDir, `${key}.jpg`);
    const ready = await fsp.readFile(cached).catch(() => null);
    if (ready?.length) return ready;
    if (!this.making.has(key)) {
      const job = new Promise((resolve, reject) => { this.waiting.push({ id, name, cached, resolve, reject }); });
      this.making.set(key, job);
      const done = () => this.making.delete(key);
      job.then(done, done);
      this.work();
    }
    return this.making.get(key);
  }

  /** Makes the waiting thumbnails one at a time, with a breath in between so the rest of Junction stays quick. */
  async work() {
    if (this.busy) return;
    this.busy = true;
    while (this.waiting.length) {
      const job = this.waiting.pop();
      try { job.resolve(await this.make(job)); } catch (e) { job.reject(e); }
      await new Promise((r) => setImmediate(r));
    }
    this.busy = false;
  }

  async make({ id, name, cached }) {
    const { file } = await this.picture(id, name); // checked again: it may have waited a while
    const small = await this.tools.shrink(await fsp.readFile(file));
    if (!small?.length) return null;
    const tmp = `${cached}.${process.pid}.tmp`;
    try { // without a cache the page still works, only slower
      await ensureDir(this.cacheDir);
      await fsp.writeFile(tmp, small);
      await fsp.rename(tmp, cached);
    } catch { await fsp.rm(tmp, { force: true }).catch(() => {}); }
    return small;
  }

  async copy(id, name) {
    await this.tools.copy((await this.picture(id, name)).file);
  }

  async reveal(id, name) {
    await this.tools.reveal((await this.locate(id, name)).file);
  }

  /** To the Recycle Bin, never a permanent delete: when that fails the file stays where it is. */
  async trash(id, name) {
    const { file, stat } = await this.locate(id, name);
    try { await this.tools.trash(file); } catch {
      throw new Error(`"${name}" couldn't be moved to the Recycle Bin, so it was left where it is. Close any program that has it open and try again, or use Show in folder and delete it there.`);
    }
    await fsp.rm(path.join(this.cacheDir, `${thumbKey(file, stat)}.jpg`), { force: true }).catch(() => {});
  }
}

module.exports = { Screenshots, isShotName, takenAt };
