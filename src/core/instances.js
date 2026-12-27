'use strict';
// Instance storage. Each instance is a folder:
//   instance.json   settings (version, loader, memory, ...)
//   content.json    where every mod/pack file came from (source, project, version)
//   minecraft/      the game directory (mods, config, saves, ...)
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { exists, readJson, writeJson, ensureDir, slugify, shortId, copyDir, hashFile, hashBuffer, safeJoin, imageTypeOfFile } = require('./util');
const { readModMetadata, isClientOnly } = require('./content/metadata');
const { cleanStyle, randomStyle, renderIcon, ART_VERSION } = require('./iconart');

// datapacks/ is only used by modpacks that ship global data packs (loaded by a mod); new instances don't get the folder.
const TYPE_DIR = { mod: 'mods', resourcepack: 'resourcepacks', shader: 'shaderpacks', datapack: 'datapacks' };
const ICON_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
const DIR_TYPE = { mods: 'mod', resourcepacks: 'resourcepack', shaderpacks: 'shader', datapacks: 'datapack' };
const CONTENT_EXT = { mod: ['.jar'], resourcepack: ['.zip'], shader: ['.zip'], datapack: ['.zip'] };

/** A modpack from Modrinth or CurseForge that the instance follows (gets pack updates, pack content is locked). */
function isLinkedPack(inst) {
  return Boolean(inst?.pack && ['modrinth', 'curseforge'].includes(inst.pack.source) && inst.pack.projectId != null);
}

/** A linked modpack that also follows a second modpack (`inst.pack2`, its own locked layer). The main pack still sets Minecraft and the loader. */
function hasSecondPack(inst) {
  return Boolean(isLinkedPack(inst) && inst.pack2 && ['modrinth', 'curseforge'].includes(inst.pack2.source) && inst.pack2.projectId != null);
}

/**
 * Which layer a content.json entry (or a listContent item) belongs to: 'pack' (the main linked modpack's own file),
 * 'pack2' (the second linked modpack's own file) or 'mine' (added by you, from a template too). A mod both packs ship
 * is in the layer of the pack whose copy is used (the newer one, see content/shared.js); the same file is the main pack's.
 */
function layerOf(entry) {
  if (entry?.fromPack) return 'pack';
  if (entry?.fromPack2) return 'pack2';
  if (entry?.layer === 'pack' || entry?.layer === 'pack2') return entry.layer; // a summary that carries the layer itself (listContent, haveList)
  return 'mine';
}

/** 'client', 'server', 'both' or null, from Modrinth's client_side/server_side or the jar's environment. */
function sideOf(entry) {
  const s = entry?.sides;
  // Modrinth says required / optional / unsupported, or 'unknown' when the author never filled it in.
  const runs = (v) => v === 'required' || v === 'optional';
  if (s && (s.client || s.server)) {
    if (s.server === 'unsupported' && s.client !== 'unsupported') return 'client';
    if (s.client === 'unsupported' && s.server !== 'unsupported') return 'server';
    if (runs(s.client) && runs(s.server)) return 'both';
  }
  const env = entry?.meta?.environment;
  if (env === 'client' || env === 'server') return env;
  if (env === '*' || env === 'both') return 'both';
  return null;
}

/** "1.3.0:" -> "1.3.0": versions read from a CurseForge file name could keep the punctuation before a subtitle. */
const tidyVersion = (v) => (typeof v === 'string' ? v.replace(/[\s:;,|-]+$/, '') : v);
function tidyInstance(j) {
  if (j?.pack?.versionName) j.pack.versionName = tidyVersion(j.pack.versionName);
  return j;
}

/** A group's name as it is stored: one line, at most 40 characters; null for none. */
const cleanGroup = (v) => String(v ?? '').replace(/[\s\u0000-\u001f]+/g, ' ').trim().slice(0, 40).trim() || null;
const sameGroup = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();

/** What a jar says about itself and its sha1, from reading the file once. */
async function readNewMod(full) {
  let buf;
  try { buf = await fsp.readFile(full); } catch { return { meta: readModMetadata(full), sha1: await hashFile(full, 'sha1') }; } // too big to hold in memory
  return { meta: readModMetadata(buf), sha1: hashBuffer(buf, 'sha1') };
}

class Instances {
  constructor(ctx) {
    this.ctx = ctx;
    this.dir = ctx.paths.instances;
    this.locks = new Map();
  }

  instDir(id) { return safeJoin(this.dir, id); }
  gameDir(id) { return path.join(this.instDir(id), 'minecraft'); }

  async list() {
    const out = [];
    for (const e of await fsp.readdir(this.dir, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory()) continue;
      const j = await readJson(path.join(this.dir, e.name, 'instance.json'), null);
      if (j) out.push(tidyInstance(j));
    }
    return out.sort((a, b) => (b.lastPlayed || b.created || 0) - (a.lastPlayed || a.created || 0));
  }

  async get(id) {
    const j = await readJson(path.join(this.instDir(id), 'instance.json'), null);
    if (!j) throw new Error(`Instance not found: ${id}`);
    return tidyInstance(j);
  }

  /** `name`, or `name (2)`, `name (3)`... when an instance with that name exists (ignoring case). Existing instances are never renamed. */
  async uniqueName(name) {
    const taken = new Set((await this.list()).map((i) => String(i.name || '').trim().toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    for (let n = 2; ; n++) if (!taken.has(`${name} (${n})`.toLowerCase())) return `${name} (${n})`;
  }

  /** Creates an instance. The name is made unique (see uniqueName); creations run one at a time so two at once can't pick the same name. */
  async create(opts) {
    const run = (this.creating || Promise.resolve()).then(() => this.createNow(opts));
    this.creating = run.catch(() => {});
    return run;
  }

  /**
   * autoIcon: an instance that would start without a picture gets a symbol on a colour (iconStyle, else a random one), saved as
   * icon.png like the icon editor does. Off for imports and copies, which bring their own picture (or none).
   */
  async createNow({ name, mcVersion, loader = { type: 'vanilla' }, icon = null, pack = null, iconStyle = null, autoIcon = false }) {
    if (!mcVersion) throw new Error('Pick a Minecraft version');
    name = await this.uniqueName(String(name || '').trim() || `${loader.type === 'vanilla' ? 'Vanilla' : loader.type} ${mcVersion}`);
    let id = slugify(name);
    if (await exists(path.join(this.dir, id))) id = `${id}-${shortId(4)}`;
    const inst = {
      id, name, mcVersion, loader, icon, pack,
      created: Date.now(), lastPlayed: null, playtimeMs: 0,
      memoryMax: null, memoryMin: null, jvmArgs: '', javaPath: '', resolution: null, joinServer: '',
    };
    await ensureDir(this.gameDir(id));
    for (const d of ['mods', 'resourcepacks', 'shaderpacks']) await ensureDir(path.join(this.gameDir(id), d));
    await writeJson(path.join(this.instDir(id), 'instance.json'), inst);
    await writeJson(path.join(this.instDir(id), 'content.json'), { files: {} });
    if (!icon && autoIcon) {
      const style = cleanStyle(iconStyle) || randomStyle();
      await fs.promises.writeFile(path.join(this.instDir(id), 'icon.png'), renderIcon(style, 256));
      Object.assign(inst, { icon: 'local:icon.png', iconStyle: style, iconArtVersion: ART_VERSION, iconVersion: Date.now() });
      await writeJson(path.join(this.instDir(id), 'instance.json'), inst);
    }
    return inst;
  }

  async update(id, patch) {
    const inst = await this.get(id);
    const allowed = ['name', 'mcVersion', 'loader', 'icon', 'pack', 'lastPlayed', 'playtimeMs', 'memoryMax', 'memoryMin', 'memoryMode', 'memoryWarnOff', 'jvmArgs', 'javaPath', 'resolution', 'joinServer', 'notes', 'importedFrom', 'originalIcon', 'iconVersion', 'iconStyle', 'iconArtVersion', 'unlinkedPack', 'template', 'pack2', 'unlinkedPack2', 'copyChoices', 'memSessions', 'group'];
    for (const k of allowed) if (k in patch) inst[k] = patch[k];
    await writeJson(path.join(this.instDir(id), 'instance.json'), inst);
    return inst;
  }

  // ---- groups ----------------------------------------------------------------
  // A group is a name on its instances (inst.group), so it exists as long as an instance is in it. Names ignore case.

  /**
   * Puts the instances `ids` in the group `name`. With `from` (the group being changed), its other instances leave it, so this
   * renames too. A name another group already has joins that group. Returns { name } as it is shown.
   */
  async saveGroup({ name, from = null, ids = [] }) {
    const typed = cleanGroup(name);
    if (!typed) throw new Error('Type a name for the group first.');
    const list = await this.list();
    const final = list.find((i) => sameGroup(i.group, typed) && !sameGroup(i.group, from))?.group || typed;
    const members = new Set(ids.map(String));
    for (const inst of list) {
      const next = members.has(inst.id) ? final : sameGroup(inst.group, from) ? null : inst.group || null;
      if (next !== (inst.group || null)) await this.update(inst.id, { group: next });
    }
    return { name: final };
  }

  /** Moves one instance to a group, or out of its group (an empty name). */
  async setGroup(id, name) {
    if (cleanGroup(name)) return this.saveGroup({ name, ids: [id] });
    await this.update(id, { group: null });
    return { name: null };
  }

  /** Takes a group away; its instances stay. */
  async removeGroup(name) {
    for (const inst of await this.list()) if (sameGroup(inst.group, name)) await this.update(inst.id, { group: null });
  }

  // ---- icons -----------------------------------------------------------------
  // inst.icon is either an https URL (from a modpack) or "local:<file>" for an
  // image stored in the instance folder.

  async iconFile(id) {
    const inst = await this.get(id).catch(() => null);
    if (!inst || typeof inst.icon !== 'string' || !inst.icon.startsWith('local:')) return null;
    const file = path.join(this.instDir(id), path.basename(inst.icon.slice(6)));
    return (await exists(file)) ? file : null;
  }

  async setIconFromFile(id, src) {
    // The file's contents decide, not its name: pictures from other launchers
    // often have no extension (or the wrong one).
    const type = await imageTypeOfFile(src);
    if (!type) throw new Error('Pick a PNG, JPG, WebP or GIF image.');
    const ext = type.ext;
    const st = await fsp.stat(src);
    if (st.size > 5 * 1024 * 1024) throw new Error('That picture is over 5 MB. Pick a smaller one, or save it smaller in an image editor first.');
    const inst = await this.get(id);
    for (const e of ICON_EXT) await fsp.rm(path.join(this.instDir(id), `icon${e}`), { force: true });
    await fsp.copyFile(src, path.join(this.instDir(id), `icon${ext}`));
    const patch = { icon: `local:icon${ext}`, iconVersion: Date.now(), iconStyle: null };
    if (inst.icon && /^https:\/\//.test(inst.icon) && !inst.originalIcon) patch.originalIcon = inst.icon;
    return this.update(id, patch);
  }

  async clearIcon(id) {
    const inst = await this.get(id);
    for (const e of ICON_EXT) await fsp.rm(path.join(this.instDir(id), `icon${e}`), { force: true });
    return this.update(id, { icon: inst.originalIcon || null, iconVersion: Date.now(), iconStyle: null });
  }

  async remove(id) {
    await fsp.rm(this.instDir(id), { recursive: true, force: true });
  }

  async duplicate(id, name) {
    const src = await this.get(id);
    const copy = await this.create({ name: name || `${src.name} (copy)`, mcVersion: src.mcVersion, loader: src.loader, icon: src.icon, pack: src.pack });
    await copyDir(this.instDir(id), this.instDir(copy.id), { filter: (p) => !p.endsWith('instance.json') });
    const merged = { ...src, ...copy, created: Date.now(), lastPlayed: null, playtimeMs: 0, name: copy.name, id: copy.id };
    await writeJson(path.join(this.instDir(copy.id), 'instance.json'), merged);
    return merged;
  }

  // ---- content index -------------------------------------------------------
  async readIndex(id) {
    const j = await readJson(path.join(this.instDir(id), 'content.json'), { files: {} });
    if (!j.files) j.files = {};
    return j;
  }

  async writeIndex(id, idx) {
    await writeJson(path.join(this.instDir(id), 'content.json'), idx);
  }

  /** Runs fn while holding the instance's lock: content.json and the pack record are written one at a time. Never nest it. */
  async withLock(id, fn) {
    const prev = this.locks.get(id) || Promise.resolve();
    let release;
    const cur = new Promise((r) => { release = r; });
    this.locks.set(id, prev.then(() => cur));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Serialises index edits per instance so parallel installs don't clobber each other. */
  async withIndex(id, fn) {
    return this.withLock(id, async () => {
      const idx = await this.readIndex(id);
      const r = await fn(idx);
      await this.writeIndex(id, idx);
      return r;
    });
  }

  /** Lists files of one content type, merged with index info and jar metadata. */
  async listContent(id, type) {
    const sub = TYPE_DIR[type];
    const dir = path.join(this.gameDir(id), sub);
    // Hashing a big mods folder takes a while, and files are added meanwhile (installs, manual downloads). So the scan works from a
    // snapshot and only what it computed is merged into the index under the lock: writing the snapshot back would undo those adds.
    let idx = await this.readIndex(id);
    const patches = new Map();
    const found = [];
    const unread = [];
    const names = await fsp.readdir(dir).catch(() => []);
    for (const name of names) {
      const enabled = !name.endsWith('.disabled');
      const base = enabled ? name : name.slice(0, -'.disabled'.length);
      if (!CONTENT_EXT[type].some((e) => base.toLowerCase().endsWith(e))) continue;
      const rel = `${sub}/${base}`;
      const full = path.join(dir, name);
      const st = await fsp.stat(full).catch(() => null);
      if (!st || !st.isFile()) continue;
      const entry = idx.files[rel];
      if (type === 'mod' && (entry?.metaSize !== st.size || entry?.metaMtime !== st.mtimeMs)) {
        unread.push({ rel, full, st });
      } else if (!entry?.sha1) {
        patches.set(rel, { sha1: await hashFile(full, 'sha1') });
      }
      found.push({ rel, base, enabled, size: st.size });
    }
    // New and changed jars, a few at a time.
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let job = unread.shift(); job; job = unread.shift()) {
        const { meta, sha1 } = await readNewMod(job.full);
        patches.set(job.rel, { meta: meta || null, metaSize: job.st.size, metaMtime: job.st.mtimeMs, sha1 });
      }
    }));
    // Index entries whose files were deleted outside the launcher.
    const present = new Set(found.map((f) => f.rel));
    const gone = Object.keys(idx.files).filter((rel) => rel.startsWith(`${sub}/`) && !present.has(rel));
    if (patches.size || gone.length) {
      await this.withIndex(id, async (fresh) => {
        const there = async (rel) => { const p = path.join(this.gameDir(id), rel); return (await exists(p)) || exists(`${p}.disabled`); };
        for (const [rel, patch] of patches) {
          const cur = fresh.files[rel];
          if (!cur && !(await there(rel))) continue;
          if (cur?.sha1 && !patch.metaSize) continue;
          fresh.files[rel] = { ...(cur || {}), ...patch };
        }
        for (const rel of gone) if (!(await there(rel))) delete fresh.files[rel];
        idx = fresh;
      });
    }
    const out = [];
    for (const { rel, base, enabled, size } of found) {
      const entry = idx.files[rel] || {};
      out.push({
        file: rel,
        fileName: base,
        enabled,
        size,
        source: entry.source || 'local',
        projectId: entry.projectId || null,
        versionId: entry.versionId || null,
        title: entry.title || entry.meta?.name || base.replace(/\.(jar|zip)$/i, ''),
        versionName: (entry.meta?.version && !String(entry.meta.version).includes('${') ? entry.meta.version : null) || entry.versionName || '',
        icon: entry.icon || null,
        url: entry.projectUrl || null,
        modId: entry.meta?.modId || null,
        loader: entry.meta?.loader || null,
        pinned: Boolean(entry.pinned),
        removed: entry.removed ? { platform: entry.removed.platform, what: entry.removed.what } : null,
        fromPack: layerOf(entry) === 'pack',
        fromPack2: layerOf(entry) === 'pack2',
        layer: layerOf(entry),
        packChanged: Boolean(layerOf(entry) !== 'mine' && entry.packChanged),
        sides: entry.sides || null,
        // What a hash lookup found for this very file (both sites, when it's on both), for the mod page.
        pageAlts: entry.lookup && entry.sha1 && entry.lookup.sha1 === entry.sha1 && (entry.lookup.modrinth || entry.lookup.curseforge) ? [entry.lookup.modrinth, entry.lookup.curseforge].filter(Boolean) : null,
        side: sideOf(entry),
        clientOnly: type === 'mod' && isClientOnly({ environment: entry.meta?.environment, sides: entry.sides }),
      });
      const o = out[out.length - 1];
      // The "Group by: Environment" bucket. Same answer as the Client badge: client-only wins, the rest follows sideOf.
      if (type === 'mod') o.env = o.clientOnly ? 'client' : (o.side === 'server' || o.side === 'both' ? o.side : null);
    }
    // Flag duplicate mod ids (e.g. the same mod from both Modrinth and CurseForge).
    if (type === 'mod') {
      const seen = new Map();
      for (const o of out) {
        if (!o.modId || !o.enabled) continue;
        if (seen.has(o.modId)) { o.duplicateOf = seen.get(o.modId); } else seen.set(o.modId, o.fileName);
      }
    }
    return out.sort((a, b) => a.title.localeCompare(b.title));
  }

  /**
   * Every mod in every instance, from the saved content.json files only (no jar is opened), for the quick search.
   * An instance whose mods have never been listed has no entries yet.
   */
  async modIndex() {
    const out = [];
    for (const inst of await this.list()) {
      const idx = await this.readIndex(inst.id).catch(() => null);
      for (const [rel, e] of Object.entries(idx?.files || {})) {
        if (!rel.startsWith('mods/')) continue;
        const title = e.title || e.meta?.name || path.basename(rel).replace(/\.(jar|zip)$/i, '');
        const v = e.versionName || (e.meta?.version && !String(e.meta.version).includes('${') ? e.meta.version : '');
        out.push({ instanceId: inst.id, instanceName: inst.name, file: rel, title, version: String(v || '') });
      }
    }
    return out;
  }

  /** How many mods are switched on in each instance ({ id: count }): counts the .jar files in mods/, nothing is opened. */
  async modCounts() {
    const out = {};
    for (const inst of await this.list()) {
      const names = await fs.promises.readdir(path.join(this.gameDir(inst.id), 'mods')).catch(() => []);
      out[inst.id] = names.filter((n) => /\.jar$/i.test(n)).length;
    }
    return out;
  }

  /**
   * How many mods, resource packs and shaders were added by the user on top of a linked modpack ({ id: count }, only instances with a count above 0).
   * Reads content.json only; a file counts when it is in neither pack's layer (layerOf 'mine').
   */
  async addedCounts() {
    const out = {};
    for (const inst of await this.list()) {
      if (!isLinkedPack(inst)) continue;
      const idx = await this.readIndex(inst.id).catch(() => null);
      const n = Object.entries(idx?.files || {}).filter(([rel, e]) => layerOf(e) === 'mine' && /^(mods|resourcepacks|shaderpacks)\//.test(rel)).length;
      if (n > 0) out[inst.id] = n;
    }
    return out;
  }

  contentPath(id, rel, enabled = true) {
    const full = safeJoin(this.gameDir(id), rel);
    return enabled ? full : `${full}.disabled`;
  }
}

module.exports = { Instances, tidyVersion, isLinkedPack, hasSecondPack, layerOf, sideOf, TYPE_DIR, DIR_TYPE, CONTENT_EXT, ICON_EXT };
