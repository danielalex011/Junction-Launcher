'use strict';
// The instance icon editor's engine: a built-in symbol on a colour, your own picture
// (already cropped to a square PNG by the editor), the letter, or the modpack's own picture.
// Everything ends up as icon.png in the instance folder; the symbol + colour choice is kept
// in instance.json (iconStyle) so the editor can open on it again. Recents (the last 12
// pictures used, any instance) live in <data>/icon-recents/.
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson, ensureDir, safeJoin, sniffImage } = require('./util');
const { decodePng } = require('./png');
const { cleanStyle, renderIcon, catalog, ART_VERSION } = require('./iconart');
const { ICON_EXT } = require('./instances');

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_RECENTS = 12;
const TOO_BIG = 'That picture is over 5 MB. Pick a smaller one, or save it smaller in an image editor first.';
const BROKEN = 'That picture could not be opened. It may be damaged. Try another file, or open it in an image editor and save it again as PNG.';
const RECENT_FILE = /^[a-f0-9]{40}\.png$/;

/** The modpack's own picture (an https URL), or null for an instance without one. */
function packIconOf(inst) {
  if (!inst) return null;
  if (typeof inst.originalIcon === 'string' && /^https:\/\//.test(inst.originalIcon)) return inst.originalIcon;
  if (inst.pack && typeof inst.icon === 'string' && /^https:\/\//.test(inst.icon)) return inst.icon;
  return null;
}

/** Bytes of a PNG from a "data:image/png;base64,..." string or a Buffer, or null. */
function pngBytes(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  const m = typeof input === 'string' && /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(input);
  return m ? Buffer.from(m[1], 'base64') : null;
}

class InstanceIcons {
  constructor(ctx, instances) {
    this.ctx = ctx;
    this.instances = instances;
    this.recentDir = path.join(ctx.paths.root, 'icon-recents');
    this.recentIndex = path.join(this.recentDir, 'recents.json');
  }

  catalog() { return catalog(); }

  /** Reads a picture the user picked, for the editor's crop step. Over 5 MB or not a picture: a sentence saying what to do. */
  async readImage(file) {
    let st;
    try { st = await fsp.stat(file); } catch { throw new Error('That file could not be found. Pick it again.'); }
    if (!st.isFile()) throw new Error('Pick a picture file (PNG, JPG, WebP or GIF).');
    if (st.size > MAX_BYTES) throw new Error(TOO_BIG);
    const buf = await fsp.readFile(file);
    const type = sniffImage(buf.subarray(0, 16));
    if (!type) throw new Error('That is not a picture Junction can use. Pick a PNG, JPG, WebP or GIF image.');
    if (buf.length < 24) throw new Error(BROKEN);
    return { name: path.basename(file), mime: type.mime, size: st.size, dataUrl: `data:${type.mime};base64,${buf.toString('base64')}` };
  }

  async writeIcon(id, png, extra) {
    const inst = await this.instances.get(id);
    const dir = this.instances.instDir(id);
    for (const e of ICON_EXT) await fsp.rm(path.join(dir, `icon${e}`), { force: true });
    const tmp = path.join(dir, `icon.png.${process.pid}.tmp`);
    await fsp.writeFile(tmp, png);
    await fsp.rename(tmp, path.join(dir, 'icon.png'));
    const patch = { icon: 'local:icon.png', iconVersion: Date.now(), iconStyle: null, iconArtVersion: null, ...extra };
    const pack = packIconOf(inst);
    if (pack && !inst.originalIcon) patch.originalIcon = pack;
    return this.instances.update(id, patch);
  }

  /** A built-in symbol on a background colour. */
  async setSymbol(id, style) {
    const st = cleanStyle(style);
    if (!st) throw new Error('Pick a symbol and a colour.');
    const inst = await this.writeIcon(id, renderIcon(st, 256), { iconStyle: st, iconArtVersion: ART_VERSION });
    await this.remember({ kind: 'symbol', ...st });
    return inst;
  }

  /** Your own picture, already cropped to a square PNG by the editor. Checked before it is saved. */
  async setImage(id, input) {
    const png = pngBytes(input);
    if (!png) throw new Error(BROKEN);
    if (png.length > MAX_BYTES) throw new Error(TOO_BIG);
    let img;
    try { img = decodePng(png, { maxSide: 1024 }); } catch { throw new Error(BROKEN); }
    if (img.width !== img.height || img.width < 16) throw new Error('The picture must be square. Crop it again.');
    const inst = await this.writeIcon(id, png, {});
    await this.remember({ kind: 'image', png });
    return inst;
  }

  /** Back to the first letter of the name (the modpack picture stays available through Reset). */
  async setLetter(id) {
    const inst = await this.instances.get(id);
    const dir = this.instances.instDir(id);
    for (const e of ICON_EXT) await fsp.rm(path.join(dir, `icon${e}`), { force: true });
    const pack = packIconOf(inst);
    return this.instances.update(id, { icon: null, iconStyle: null, iconVersion: Date.now(), ...(pack && !inst.originalIcon ? { originalIcon: pack } : {}) });
  }

  /** The modpack's own picture again. */
  async resetToPack(id) {
    const inst = await this.instances.get(id);
    const pack = packIconOf(inst);
    if (!pack) throw new Error('This instance has no modpack picture to go back to.');
    const dir = this.instances.instDir(id);
    for (const e of ICON_EXT) await fsp.rm(path.join(dir, `icon${e}`), { force: true });
    return this.instances.update(id, { icon: pack, iconStyle: null, iconVersion: Date.now() });
  }

  /**
   * A new instance from the New instance window. iconChoice is what its picture button shows: { kind: 'symbol', symbol, color, picked }
   * (picked = chosen in the icon editor, so it goes into recents), { kind: 'image', dataUrl }, { kind: 'recentImage', file } or
   * { kind: 'letter' }. Without one it gets a random symbol. A picture that can't be used leaves the symbol; the instance is made anyway.
   */
  async create(opts = {}) {
    const { iconChoice, ...rest } = opts || {};
    const c = iconChoice && typeof iconChoice === 'object' ? iconChoice : {};
    const inst = await this.instances.create({ ...rest, iconStyle: c.kind === 'symbol' ? { symbol: c.symbol, color: c.color } : null, autoIcon: c.kind !== 'letter' });
    try {
      if (c.kind === 'image') return await this.setImage(inst.id, c.dataUrl);
      if (c.kind === 'recentImage') return await this.useRecentImage(inst.id, c.file);
      if (c.kind === 'symbol' && c.picked && inst.iconStyle) await this.remember({ kind: 'symbol', ...inst.iconStyle });
    } catch { /* its picture can be changed later */ }
    return inst;
  }

  /**
   * Instances whose icon.png is a built-in symbol drawn with older drawings get it drawn again (on start, once per
   * ART_VERSION). Pictures you chose yourself, letters and pack pictures are left alone. Returns how many were redrawn.
   */
  async refreshArt() {
    let n = 0;
    for (const inst of await this.instances.list().catch(() => [])) {
      const st = cleanStyle(inst.iconStyle);
      if (!st || inst.icon !== 'local:icon.png' || inst.iconArtVersion === ART_VERSION) continue;
      try {
        const dir = this.instances.instDir(inst.id);
        const tmp = path.join(dir, `icon.png.${process.pid}.tmp`);
        await fsp.writeFile(tmp, renderIcon(st, 256));
        await fsp.rename(tmp, path.join(dir, 'icon.png'));
        await this.instances.update(inst.id, { iconArtVersion: ART_VERSION, iconVersion: Date.now() });
        n++;
      } catch { /* that one keeps its old picture */ }
    }
    return n;
  }

  // ---- recents ---------------------------------------------------------------

  async readRecents() {
    const list = await readJson(this.recentIndex).catch(() => null);
    return Array.isArray(list) ? list.filter((r) => (r?.kind === 'symbol' && cleanStyle(r)) || (r?.kind === 'image' && RECENT_FILE.test(String(r.file)))) : [];
  }

  async remember(entry) {
    await ensureDir(this.recentDir);
    let item;
    if (entry.kind === 'image') {
      const file = `${crypto.createHash('sha1').update(entry.png).digest('hex')}.png`;
      await fsp.writeFile(safeJoin(this.recentDir, file), entry.png);
      item = { kind: 'image', file };
    } else item = { kind: 'symbol', ...cleanStyle(entry) };
    const key = (r) => (r.kind === 'image' ? `i:${r.file}` : `s:${r.symbol}:${r.color}`);
    const list = [item, ...(await this.readRecents()).filter((r) => key(r) !== key(item))];
    const keep = list.slice(0, MAX_RECENTS);
    for (const r of list.slice(MAX_RECENTS)) {
      if (r.kind === 'image' && !keep.some((k) => k.file === r.file)) await fsp.rm(safeJoin(this.recentDir, r.file), { force: true }).catch(() => {});
    }
    await writeJson(this.recentIndex, keep);
  }

  /** Recents for the editor: symbols as { kind, symbol, color }, pictures as { kind, file, dataUrl }. */
  async recents() {
    const out = [];
    for (const r of await this.readRecents()) {
      if (r.kind === 'symbol') { out.push({ kind: 'symbol', symbol: r.symbol, color: r.color }); continue; }
      const buf = await fsp.readFile(safeJoin(this.recentDir, r.file)).catch(() => null);
      if (buf) out.push({ kind: 'image', file: r.file, dataUrl: `data:image/png;base64,${buf.toString('base64')}` });
    }
    return out;
  }

  /** Uses one of the recent pictures again. */
  async useRecentImage(id, file) {
    if (!RECENT_FILE.test(String(file))) throw new Error('That picture is no longer in your recents.');
    const png = await fsp.readFile(safeJoin(this.recentDir, String(file))).catch(() => null);
    if (!png) throw new Error('That picture is no longer in your recents.');
    return this.setImage(id, png);
  }
}

module.exports = { InstanceIcons, packIconOf, MAX_BYTES, MAX_RECENTS };
