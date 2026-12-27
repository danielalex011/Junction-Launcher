'use strict';
// Instances that follow a modpack from Modrinth or CurseForge.
//   - Labels every file the pack ships (index / manifest files and overrides) as pack content in content.json,
//     also for instances installed before Junction kept these labels (matched by hash). Labelling only ever
//     writes content.json: it never moves, changes or deletes a file.
//   - Compares two pack versions (mods added / removed / updated, config files changed) for the review window.
//   - Pack updates and reinstalls with a backup first, keeping your additions and the pack mods you turned off.
//   - Keeps a small record of the installed pack version (pack-record.json: its file list and the hash of every override file),
//     so the next update compares exactly even when that version's zip is gone from the cache or can't be downloaded.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const AdmZip = require('adm-zip');
const { TYPE_DIR, isLinkedPack, hasSecondPack, layerOf, tidyVersion } = require('../instances');
const { detectPackFormat, contentType, normRel, layerMark } = require('./modpacks');
const { fileVersion, adoptable, projectKey, entryKey, sharedPairs, secondWins, shadowedRels, sharedPlan, virtualEntry, winnerOf } = require('./shared');
const { readModMetadata } = require('./metadata');
const { CurseForge } = require('../sources/curseforge');
const { safeJoin, ensureDir, exists, hashBuffer, hashFile, readJson, writeJson, matchKey } = require('../util');
const { describeError, isRetryable } = require('../http');
const fit = require('./fit');
const { mavenCompare } = require('./modreqs');

const MR_CDN = /^https:\/\/cdn\.modrinth\.com\/data\/([^/]+)\/versions\/([^/]+)\//;
const PACK_BACKUPS_KEPT = 3;
const RECORD_FILE = 'pack-record.json';
const RECORD_FILE_2 = 'pack-record-2.json'; // the second linked pack's record (same format)
const RECORD_FORMAT = 1;

/**
 * The loader build an instance with two packs runs on. Same Minecraft version and loader type only (anything else is refused
 * before it gets here): the newer build of the two wins, because a mod may need a newer loader, never an older one.
 * Returns { loader, from: 'pack'|'pack2', reason }.
 */
function pickLoader(mainLoader, secondLoader, { mainName = 'the main pack', secondName = 'the second pack' } = {}) {
  const main = mainLoader || { type: 'vanilla' };
  if (!secondLoader || secondLoader.type !== main.type || !secondLoader.version) return { loader: main, from: 'pack', reason: `${mainName} sets it.` };
  // (mavenCompare, so "21.4.0-beta" counts as older than "21.4.0".)
  if (!main.version || mavenCompare(String(secondLoader.version), String(main.version)) > 0) {
    return { loader: { ...main, version: secondLoader.version }, from: 'pack2', reason: `${secondName} needs ${secondLoader.version}, newer than ${mainName}'s ${main.version || 'build'}.` };
  }
  const same = String(secondLoader.version) === String(main.version);
  return { loader: main, from: 'pack', reason: same ? 'Both packs use this build.' : `${mainName}'s build is newer than ${secondName}'s ${secondLoader.version}.` };
}

/** "sodium-fabric-0.5.13+mc1.20.1.jar" -> "sodium-fabric": the file name without its version, to match files across versions. */
function fileStem(rel) {
  const base = path.basename(String(rel)).replace(/\.disabled$/i, '').replace(/\.(jar|zip)$/i, '').toLowerCase();
  const parts = base.split(/[-_+ ]/);
  const keep = [];
  for (const p of parts) {
    if (/^(v|mc)?\d/.test(p) && keep.length) break;
    keep.push(p);
  }
  return `${path.dirname(String(rel)).split(/[\\/]/)[0]}/${keep.join('-') || base}`;
}

const prettyName = (rel) => path.basename(String(rel)).replace(/\.(jar|zip)$/i, '');

/** The key that says "the same mod / pack in another version". */
function fileKey(f) {
  if (f.projectId != null && f.source) return `${f.source}:${f.projectId}`;
  return `stem:${fileStem(f.rel)}`;
}

// ---- reading a pack archive into one shape ----------------------------------------------------

/**
 * A pack version as a plain list:
 *   { format, name, versionName, mcVersion, loader,
 *     files: [{ rel, type, sha1, sha512, size, urls, source, projectId, versionId, title, override, blocked }],
 *     config: [{ rel, sha1 }],    // override files that are not mods / resource packs / shaders / data packs
 *     gone: [sentence] }          // CurseForge files the manifest names that no longer exist
 * CurseForge manifests need the API (file names and hashes are not in the zip): pass `resolveCurseForge`.
 */
async function readPackArchive(zipPath, { resolveCurseForge } = {}) {
  const zip = new AdmZip(zipPath);
  const fmt = detectPackFormat(zip);
  if (!fmt) throw new Error('The downloaded file is not a modpack.');
  const out = { format: fmt, files: [], config: [], gone: [] };
  const seenOverride = new Map();
  const addOverrides = (prefixes) => {
    for (const prefix of prefixes) {
      const p = prefix.endsWith('/') ? prefix : `${prefix}/`;
      for (const e of zip.getEntries()) {
        if (e.isDirectory || !e.entryName.startsWith(p)) continue;
        const rel = normRel(e.entryName.slice(p.length));
        if (!rel) continue;
        try { safeJoin('/x', rel); } catch { continue; }
        seenOverride.set(rel, { rel, sha1: hashBuffer(e.getData(), 'sha1'), size: e.header.size, entry: e.entryName });
      }
    }
  };
  if (fmt === 'mrpack') {
    const index = JSON.parse(zip.readAsText('modrinth.index.json'));
    const deps = index.dependencies || {};
    const { mrpackLoader } = require('./modpacks');
    Object.assign(out, { name: index.name, versionName: index.versionId, mcVersion: deps.minecraft, loader: mrpackLoader(deps) });
    for (const f of index.files || []) {
      if (f.env?.client === 'unsupported') continue;
      const rel = normRel(f.path || '');
      try { safeJoin('/x', rel); } catch { continue; }
      const m = (f.downloads || []).map((u) => String(u).match(MR_CDN)).find(Boolean);
      out.files.push({
        rel, type: contentType(rel), sha1: f.hashes?.sha1, sha512: f.hashes?.sha512, size: f.fileSize, urls: f.downloads || [],
        source: m ? 'modrinth' : null, projectId: m ? m[1] : null, versionId: m ? m[2] : null, title: null, override: false,
      });
    }
    addOverrides(['overrides', 'client-overrides']);
  } else {
    const manifest = JSON.parse(zip.readAsText('manifest.json'));
    const { parseLoaderId } = require('../loaders');
    const le = (manifest.minecraft?.modLoaders || []).find((l) => l.primary) || manifest.minecraft?.modLoaders?.[0];
    Object.assign(out, { name: manifest.name, versionName: manifest.version, mcVersion: manifest.minecraft?.version, loader: le ? parseLoaderId(le.id) || { type: 'vanilla' } : { type: 'vanilla' } });
    if ((manifest.files || []).some((f) => f.required !== false)) {
      if (!resolveCurseForge) throw new Error('Reading a CurseForge pack needs the CurseForge API.');
      const { jobs, blocked, warnings = [] } = await resolveCurseForge(manifest);
      out.gone = warnings;
      for (const j of [...jobs, ...blocked]) {
        out.files.push({
          rel: j.rel, type: contentType(j.rel) || j.type, sha1: j.sha1, size: j.size, urls: j.url ? [j.url] : [],
          source: 'curseforge', projectId: j.projectId, versionId: j.versionId, title: j.title, versionName: j.versionName, icon: j.icon, override: false,
          blocked: j.url ? null : { pageUrl: j.pageUrl },
        });
      }
    }
    addOverrides([manifest.overrides || 'overrides']);
  }
  for (const o of seenOverride.values()) {
    const type = contentType(o.rel);
    if (type) {
      // An override replaces an index file at the same path.
      out.files = out.files.filter((f) => f.rel !== o.rel);
      out.files.push({ rel: o.rel, type, sha1: o.sha1, size: o.size, urls: [], source: null, projectId: null, versionId: null, title: null, override: true, entry: o.entry });
    } else out.config.push({ rel: o.rel, sha1: o.sha1, entry: o.entry });
  }
  return out;
}

/** The files a pack archive writes straight into the game folder: relative path -> SHA-1. */
function overrideHashes(zipPath) {
  const zip = new AdmZip(zipPath);
  const prefixes = detectPackFormat(zip) === 'mrpack' ? ['overrides', 'client-overrides'] : [JSON.parse(zip.readAsText('manifest.json')).overrides || 'overrides'];
  const out = new Map();
  for (const prefix of prefixes) {
    const p = prefix.endsWith('/') ? prefix : `${prefix}/`;
    for (const e of zip.getEntries()) {
      if (e.isDirectory || !e.entryName.startsWith(p)) continue;
      const rel = normRel(e.entryName.slice(p.length));
      try { if (rel) { safeJoin('/x', rel); out.set(rel, hashBuffer(e.getData(), 'sha1')); } } catch { /* the install refuses it too */ }
    }
  }
  return out;
}

// ---- labelling (pure: decides, the caller writes content.json) --------------------------------

/**
 * Works out which index entries are the pack's. `entries` is content.json's files (with sha1s filled in).
 * Returns { labels: { rel: { packChanged, packFile } }, notPack: [rel], missing: [packFile] }.
 *   - same hash as a pack file (anywhere)                     -> pack content
 *   - same path, or same project, but a different file          -> pack content, "changed"
 *   - everything else                                           -> added by you
 */
function planLabels(entries, manifest) {
  const files = manifest.files.filter((f) => f.type);
  const bySha = new Map();
  for (const f of files) if (f.sha1) bySha.set(String(f.sha1).toLowerCase(), f);
  const byRel = new Map(files.map((f) => [f.rel, f]));
  const byProject = new Map(files.filter((f) => f.projectId != null && f.source).map((f) => [`${f.source}:${f.projectId}`, f]));
  const byStem = new Map(files.map((f) => [fileStem(f.rel), f]));
  const used = new Set();
  const labels = {};
  const notPack = [];
  const rels = Object.keys(entries).filter((rel) => contentType(rel));
  // Exact matches first, so a "changed" guess never steals a file that is really there.
  const pending = [];
  for (const rel of rels) {
    const e = entries[rel];
    const f = e.sha1 && bySha.get(String(e.sha1).toLowerCase());
    if (f && !used.has(f)) { used.add(f); labels[rel] = { packChanged: false, packFile: packFileOf(f) }; } else pending.push(rel);
  }
  for (const rel of pending) {
    const e = entries[rel];
    const cands = [byRel.get(rel), e.projectId != null && e.source ? byProject.get(`${e.source}:${e.projectId}`) : null, byStem.get(fileStem(rel))];
    const f = cands.find((c) => c && !used.has(c));
    if (f) { used.add(f); labels[rel] = { packChanged: true, packFile: packFileOf(f) }; } else notPack.push(rel);
  }
  const missing = files.filter((f) => !used.has(f)).map(packFileOf);
  return { labels, notPack, missing };
}

function packFileOf(f) {
  return {
    rel: f.rel, sha1: f.sha1 || null, sha512: f.sha512 || null, size: f.size || null, urls: (f.urls || []).filter((u) => /^https:\/\//i.test(u)),
    override: Boolean(f.override), source: f.source || null, projectId: f.projectId ?? null, versionId: f.versionId ?? null,
  };
}

// ---- comparing two versions (pure) ------------------------------------------------------------

/**
 * What changes from one pack version to the next.
 * Returns { added, removed, updated, unchanged, config: { added, removed, changed } }.
 * Each mod row: { key, type, title, rel, fromRel?, toRel?, projectId, source, versionId, fromVersionId }.
 */
function comparePacks(from, to) {
  const index = (m) => {
    const map = new Map();
    for (const f of m.files.filter((x) => x.type)) map.set(fileKey(f), f);
    return map;
  };
  const a = index(from);
  const b = index(to);
  const added = [];
  const removed = [];
  const updated = [];
  let unchanged = 0;
  const row = (f, extra = {}) => ({ key: fileKey(f), type: f.type, title: f.title || prettyName(f.rel), rel: f.rel, source: f.source, projectId: f.projectId, versionId: f.versionId, icon: f.icon || null, ...extra });
  for (const [k, f] of b) {
    const old = a.get(k);
    if (!old) added.push(row(f));
    else if ((old.sha1 || old.rel) !== (f.sha1 || f.rel)) updated.push(row(f, { fromRel: old.rel, toRel: f.rel, fromVersionId: old.versionId, fromVersionName: old.versionName, toVersionName: f.versionName }));
    else unchanged++;
  }
  for (const [k, f] of a) if (!b.has(k)) removed.push(row(f));
  const ca = new Map(from.config.map((c) => [c.rel, c.sha1]));
  const cb = new Map(to.config.map((c) => [c.rel, c.sha1]));
  const config = {
    added: [...cb.keys()].filter((r) => !ca.has(r)).sort(),
    removed: [...ca.keys()].filter((r) => !cb.has(r)).sort(),
    changed: [...cb.keys()].filter((r) => ca.has(r) && ca.get(r) !== cb.get(r)).sort(),
  };
  const byTitle = (x, y) => x.title.localeCompare(y.title);
  return { added: added.sort(byTitle), removed: removed.sort(byTitle), updated: updated.sort(byTitle), unchanged, config };
}

/**
 * Index entries you added yourself that a pack version now ships too (same project, same mod id, or same file name).
 * `layer` 'pack2': the second pack's files the main pack now ships instead (the main pack wins).
 */
function additionsCoveredBy(entries, manifest, modIdsOfPack = new Set(), layer = 'mine') {
  const keys = new Set(manifest.files.filter((f) => f.type).map(fileKey));
  const stems = new Set(manifest.files.filter((f) => f.type).map((f) => fileStem(f.rel)));
  const titles = new Set(manifest.files.filter((f) => f.type && f.title).map((f) => matchKey(f.title)));
  const out = [];
  for (const [rel, e] of Object.entries(entries)) {
    if (layerOf(e) !== layer || !contentType(rel)) continue;
    const hit = (e.projectId != null && e.source && keys.has(`${e.source}:${e.projectId}`))
      || (e.meta?.modId && modIdsOfPack.has(e.meta.modId))
      || stems.has(fileStem(rel))
      || (e.title && titles.has(matchKey(e.title)));
    if (hit) out.push(rel);
  }
  return out;
}

// ---- the service ----------------------------------------------------------------------------------

class PackLink {
  constructor(ctx, instances, content, modpacks, sources) {
    this.ctx = ctx;
    this.instances = instances;
    this.content = content;
    this.modpacks = modpacks;
    this.sources = sources;
    modpacks.packlink = this; // repair asks which main-pack files the second pack's newer copy stands in for
  }

  async readArchive(file) {
    const resolveCurseForge = async (manifest) => {
      if (!this.sources.curseforge.configured()) throw new Error('Reading a CurseForge pack needs your CurseForge API key. Add it in Settings.');
      return this.modpacks.resolveCurseForge(manifest, path.join(this.ctx.paths.cache, 'nowhere'));
    };
    return readPackArchive(file, { resolveCurseForge });
  }

  async manifestFor(pack, versionId = pack.versionId) {
    const { path: file, project, version } = await this.modpacks.packArchive(pack, versionId);
    return { ...(await this.readArchive(file)), archive: file, project, version };
  }

  // ---- the record of the installed pack version ----------------------------------------------

  recordFile(instId, layer = 'pack') { return path.join(this.instances.instDir(instId), layer === 'pack2' ? RECORD_FILE_2 : RECORD_FILE); }

  /** Saves what the installed pack version ships (as read from its zip), under the instance's lock. `layer` 'pack2': the second pack's record. */
  async saveRecord(instId, pack, m, layer = 'pack') {
    const keep = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));
    const rec = {
      format: RECORD_FORMAT, source: pack.source, projectId: pack.projectId, versionId: String(pack.versionId), versionName: pack.versionName || null,
      packFormat: m.format, name: m.name || null, mcVersion: m.mcVersion || null, loader: m.loader || null, date: m.version?.date || m.date || null, savedAt: Date.now(),
      files: m.files.map((f) => keep({
        rel: f.rel, type: f.type || null, sha1: f.sha1, sha512: f.sha512, size: f.size, urls: (f.urls || []).filter((u) => /^https:\/\//i.test(u)),
        source: f.source, projectId: f.projectId, versionId: f.versionId, title: f.title, versionName: f.versionName, icon: f.icon, override: f.override || undefined,
        // the author blocks third-party downloads: only the user can download it (from this page)
        blocked: f.blocked ? { pageUrl: typeof f.blocked.pageUrl === 'string' && /^https:\/\//i.test(f.blocked.pageUrl) ? f.blocked.pageUrl : null } : undefined,
      })),
      config: m.config.map((c) => ({ rel: c.rel, sha1: c.sha1 })),
    };
    await this.instances.withLock(instId, () => writeJson(this.recordFile(instId, layer), rec));
  }

  /** The record of the version the instance is linked to now, in the shape readPackArchive gives; null if there is none (or it is for another version). */
  async storedRecord(inst, layer = 'pack') {
    if (layer === 'pack2' ? !hasSecondPack(inst) : !isLinkedPack(inst)) return null;
    const rec = await readJson(this.recordFile(inst.id, layer), null);
    if (!rec || rec.format !== RECORD_FORMAT || !Array.isArray(rec.files) || !Array.isArray(rec.config)) return null;
    const p = layer === 'pack2' ? inst.pack2 : inst.pack;
    if (rec.source !== p.source || String(rec.projectId) !== String(p.projectId) || rec.versionId !== String(p.versionId)) return null;
    const safe = (rel) => { try { return typeof rel === 'string' && Boolean(rel) && Boolean(safeJoin('/x', rel)); } catch { return false; } };
    return {
      format: rec.packFormat, name: rec.name, versionName: rec.versionName, mcVersion: rec.mcVersion, loader: rec.loader, date: rec.date || null, fromRecord: true,
      // A CurseForge file with no download URL is one only the user can download (records before v0.2.7 didn't say so).
      files: rec.files.filter((f) => f && safe(f.rel)).map((f) => {
        const urls = Array.isArray(f.urls) ? f.urls : [];
        const blocked = f.blocked || (!f.override && !urls.length && f.source === 'curseforge' ? { pageUrl: null } : null);
        return { ...f, type: typeof f.type === 'string' ? f.type : null, urls, override: Boolean(f.override), blocked };
      }),
      config: rec.config.filter((c) => c && safe(c.rel) && typeof c.sha1 === 'string'),
    };
  }

  /** Records the installed version from its zip (after a repair: the zip was just read). */
  async remember(instId) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) return false;
    await this.saveRecord(instId, inst.pack, await this.manifestFor(inst.pack));
    return true;
  }

  /** An instance from before records: makes one if the installed version's zip is in the cache. Never downloads the zip. */
  async recordFromCache(instId) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst) || (await this.storedRecord(inst))) return false;
    const { version, file } = await this.modpacks.lookupPack(inst.pack.source, inst.pack.projectId, inst.pack.versionId);
    const local = await this.modpacks.cachedArchive(inst.pack.source, version.id, file);
    if (!local) return false;
    await this.saveRecord(instId, inst.pack, await this.readArchive(local));
    return true;
  }

  // ---- mods both packs ship (the newer copy is used, see shared.js) -----------------------------

  /** The main pack's file list: its record, else what its files in this instance say they are. */
  mainFilesOf(entries, mainRec) {
    if (mainRec) return mainRec.files.filter((f) => f.type);
    return Object.entries(entries).filter(([rel, e]) => layerOf(e) === 'pack' && contentType(rel)).map(([rel, e]) => ({ ...(e.packFile || { rel, source: e.source, projectId: e.projectId, versionId: e.versionId, sha1: e.sha1 }), type: contentType(rel), title: e.title }));
  }

  /** The second pack's file list: its record, else its zip. Empty without a second pack or when neither can be read. */
  async secondFiles(inst) {
    if (!hasSecondPack(inst)) return [];
    const rec = await this.storedRecord(inst, 'pack2');
    if (rec) return rec.files.filter((f) => f.type);
    return (await this.manifestFor(inst.pack2).catch(() => null))?.files.filter((f) => f.type) || [];
  }

  /**
   * Publish date and version number of the Modrinth files that need comparing (CurseForge file IDs say which is newer by
   * themselves): Map versionId -> { date, name }. Looked up once and kept in the cache. `cacheOnly`: never uses the network.
   * `soft`: a failed lookup isn't an error (those mods keep the main pack's copy).
   */
  async versionInfo(pairs, { cacheOnly = false, soft = false, inst = null } = {}) {
    const file = path.join(this.ctx.paths.cache, 'modrinth-versions.json');
    const known = (await readJson(file, null)) || {};
    const want = [...new Set([...pairs.values()].flatMap((p) => [p.main, p.second]).filter((f) => f.source === 'modrinth' && f.versionId != null).map((f) => String(f.versionId)))];
    const missing = want.filter((id) => !known[id]);
    if (missing.length && !cacheOnly) {
      try {
        for (let i = 0; i < missing.length; i += 100) {
          for (const v of await this.sources.modrinth.versionsById(missing.slice(i, i + 100))) known[String(v.id)] = { date: v.date, name: v.versionNumber };
        }
        await ensureDir(path.dirname(file));
        await writeJson(file, known);
      } catch (e) {
        if (!soft) throw new Error(`Couldn't check which of the two packs has the newer copy of some mods: ${describeError(e)} Nothing was changed. Try again in a minute.`);
      }
    }
    const out = new Map(want.filter((id) => known[id]).map((id) => [id, known[id]]));
    out.prefer = inst ? await this.copyPrefs(inst) : null;
    return out;
  }

  /**
   * The copies of shared mods picked in the mod check (`inst.copyChoices`: project key -> { layer, at }): project key -> layer,
   * for the picks that are still in place (a copy of that mod is in that pack's layer). sharedPlan keeps those, whichever is newer.
   */
  async copyPrefs(inst) {
    const picks = Object.entries(inst?.copyChoices || {});
    if (!picks.length) return null;
    const entries = await this.freshEntries(inst.id);
    const here = new Set(Object.values(entries).map((e) => `${layerOf(e)}|${entryKey(e)}`));
    const out = new Map(picks.filter(([key, c]) => here.has(`${c.layer}|${key}`)).map(([key, c]) => [key, c.layer]));
    return out.size ? out : null;
  }

  /** `entries` with the files of `moves` (Map rel -> the second pack's file) in the second pack's layer. */
  asSecond(entries, moves) {
    return Object.fromEntries(Object.entries(entries).map(([rel, e]) => [rel, moves.has(rel) ? this.secondEntry({ ...e }, moves.get(rel)) : e]));
  }

  /** Puts the entry of the second pack's own file `f` in its layer, saying where it is from if nothing did. */
  secondEntry(e, f) {
    Object.assign(e, layerMark('pack2'));
    e.packFile = packFileOf(f);
    delete e.packChanged;
    if (!e.source || e.source === 'local' || e.source === 'pack') Object.assign(e, { source: f.source, projectId: f.projectId, versionId: f.versionId });
    return e;
  }

  /** Writes asSecond's change into content.json's `idx`; returns how many files moved. Labels only: no file is touched. */
  moveToSecond(idx, moves) {
    let n = 0;
    for (const [rel, f] of moves) {
      const e = idx.files[rel];
      if (!e || layerOf(e) === 'pack2') continue;
      this.secondEntry(e, f);
      n++;
    }
    return n;
  }

  /**
   * The instance's files, after putting the second pack's own newer copies of shared mods into its layer (see adoptable), so
   * that what follows treats them as the pack's. Only content.json is written, and only when there is such a file.
   */
  async adoptedEntries(instId, mainFiles, secondFiles, info) {
    const entries = await this.freshEntries(instId);
    const moves = new Map(adoptable(entries, mainFiles || this.mainFilesOf(entries, null), secondFiles, info));
    if (!moves.size) return entries;
    await this.instances.withIndex(instId, (idx) => { this.moveToSecond(idx, moves); });
    return this.freshEntries(instId);
  }

  /** Main-pack files (rel) the second pack's newer copy stands in for, as things are now. Empty without a second pack. */
  async shadowed(instId) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) return new Set();
    const entries = await this.freshEntries(instId);
    const mainFiles = this.mainFilesOf(entries, (await this.storedRecord(inst)) || (await this.manifestFor(inst.pack).catch(() => null)));
    const secondFiles = await this.secondFiles(inst);
    return shadowedRels(entries, mainFiles, secondFiles, await this.versionInfo(sharedPairs(mainFiles, secondFiles), { soft: true, inst }));
  }

  /** The index entry for a pack file that is now on disk at `full`, in `layer` ('pack' or 'pack2'). */
  async layerEntry(old, f, full, layer) {
    return {
      ...(old || {}),
      source: f.source || (f.override ? 'pack' : 'local'), projectId: f.projectId ?? undefined, versionId: f.versionId ?? undefined,
      title: f.title || undefined, versionName: f.versionName || undefined, icon: f.icon || undefined, sha1: f.sha1 || undefined,
      fileUrl: f.urls?.[0] || undefined, ...layerMark(layer), packFile: packFileOf(f), packChanged: undefined,
      meta: f.rel.startsWith('mods/') && (await exists(full)) ? readModMetadata(full) : null, metaSize: undefined, metaMtime: undefined, installedAt: Date.now(),
    };
  }

  /**
   * Files only the user can download, for the manual-download flow, into `layer`. `replacesOf(file)`: the older copies of the
   * same mod that go once the user's download arrives (until then they stay).
   */
  async blockedItems(gameDir, blocked, warnings, layer, replacesOf = () => []) {
    // Blocked files from an older record have no page link yet: one CurseForge lookup gives every project's page.
    const noPage = blocked.filter((f) => !f.blocked?.pageUrl && f.projectId != null);
    if (noPage.length) {
      try {
        const projects = new Map((await this.sources.curseforge.mods([...new Set(noPage.map((f) => f.projectId))])).map((p) => [String(p.id), p]));
        for (const f of noPage) { const p = projects.get(String(f.projectId)); if (p) f.blocked = { pageUrl: CurseForge.filePageUrl(p, f.versionId) }; }
      } catch (e) { warnings.push(`Couldn't look up the CurseForge pages for ${noPage.length} files: ${describeError(e)}`); }
    }
    return blocked.map((f) => {
      const replaces = replacesOf(f);
      return {
        title: f.title || prettyName(f.rel), fileName: path.basename(f.rel), sha1: f.sha1, size: f.size, rel: f.rel, dest: safeJoin(gameDir, f.rel),
        source: 'curseforge', projectId: f.projectId, versionId: f.versionId, icon: f.icon || null, projectUrl: null, versionName: f.versionName,
        fromPack: layer === 'pack', layer, pageUrl: f.blocked?.pageUrl || null, url: null, type: f.type, ...(replaces.length ? { replaces } : {}),
      };
    });
  }

  /** What's kept for Retry when a pack file can't be downloaded. `replaces`: older copies that go once it arrives. */
  failureRecord(f, error, replaces = []) {
    return {
      path: f.rel, urls: f.urls, hashes: { sha1: f.sha1, sha512: f.sha512 }, size: f.size, source: f.source === 'curseforge' ? 'curseforge' : 'modrinth',
      ...(f.source === 'curseforge' ? { cf: { projectId: f.projectId, versionId: f.versionId, title: f.title, versionName: f.versionName, icon: f.icon, type: f.type } } : {}),
      packFile: packFileOf(f), error: describeError(error), at: Date.now(), ...(replaces.length ? { replaces } : {}),
    };
  }

  /**
   * Carries out a sharedPlan: the winning copy of each shared mod ends up in its pack's layer and the other copy goes. A copy
   * that has to be downloaded replaces the old one only once it is here: if it fails (Retry) or only the user can download it,
   * the old copy stays until it arrives. A mod that was turned off stays off.
   */
  async settle(instId, plan, { report = () => {} } = {}) {
    const gameDir = this.instances.gameDir(instId);
    const out = { switched: [], blocked: [], warnings: [] };
    if (plan.relabel.length) {
      await this.instances.withIndex(instId, (idx) => {
        for (const r of plan.relabel) if (idx.files[r.rel]) { Object.assign(idx.files[r.rel], layerMark(r.layer)); idx.files[r.rel].packFile = packFileOf(r.file); delete idx.files[r.rel].packChanged; }
      });
    }
    if (plan.drop.length) await this.content.removeFiles(instId, plan.drop);
    const downloads = plan.bring.filter((b) => !b.file.blocked);
    const staged = (b) => `${safeJoin(gameDir, b.file.rel)}.newer`;
    const errors = downloads.length ? await this.modpacks.downloadAll(downloads,
      (b) => this.modpacks.fetchFirst(b.file.urls, staged(b), { sha1: b.file.sha1, sha512: b.file.sha512, size: b.file.size }),
      (done, total) => report(done / Math.max(1, total), `Getting newer copies ${done}/${total}`)) : [];
    const failed = new Map(errors.map((e) => [e.item, e.error]));
    for (const b of downloads) {
      if (failed.has(b)) { await fsp.rm(staged(b), { force: true }); continue; }
      const off = await this.content.allOff(instId, b.replaces);
      await this.content.removeFiles(instId, b.replaces);
      const on = safeJoin(gameDir, b.file.rel);
      const dest = off ? `${on}.disabled` : on;
      await ensureDir(path.dirname(dest));
      await fsp.rm(dest, { force: true });
      await fsp.rename(staged(b), dest);
      const entry = await this.layerEntry((await this.instances.readIndex(instId)).files[b.file.rel], b.file, dest, b.layer);
      await this.instances.withIndex(instId, (idx) => { idx.files[b.file.rel] = entry; });
      out.switched.push(b.file.rel);
    }
    for (const layer of ['pack', 'pack2']) {
      const mine = plan.bring.filter((b) => b.layer === layer && b.file.blocked);
      if (mine.length) out.blocked.push(...await this.blockedItems(gameDir, mine.map((b) => b.file), out.warnings, layer, (f) => mine.find((b) => b.file === f).replaces));
    }
    await this.instances.withIndex(instId, (idx) => {
      const all = { ...(idx.failed || {}) };
      // The main pack's file isn't needed any more where the second pack's newer copy stands in for it.
      for (const rel of plan.superseded) if (all[rel] && (all[rel].layer || 'pack') === 'pack') delete all[rel];
      for (const [b, error] of failed) all[b.file.rel] = { ...this.failureRecord(b.file, error, b.replaces), layer: b.layer };
      if (Object.keys(all).length) idx.failed = all; else delete idx.failed;
    });
    return out;
  }

  /** Brings every content type's index up to date (sha1s), then returns content.json's files. */
  async freshEntries(instId) {
    for (const t of Object.keys(TYPE_DIR)) await this.instances.listContent(instId, t);
    return (await this.instances.readIndex(instId)).files;
  }

  /**
   * Labels the pack's files in content.json from the linked version's index / manifest. Only content.json
   * is written; files on disk are never touched. Safe to run again (it is quick when the archive is cached).
   */
  async label(instId, { manifest = null } = {}) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) return { labelled: 0, changed: 0, additions: 0, skipped: true };
    const m = manifest || (await this.storedRecord(inst)) || (await this.manifestFor(inst.pack));
    // Read from the installed version's own zip: keep it as the record, so later updates compare exactly without the zip.
    if (!m.fromRecord && m.archive && String(m.version?.id) === String(inst.pack.versionId)) await this.saveRecord(instId, inst.pack, m);
    const all = await this.freshEntries(instId);
    // The second pack's files stay in its layer, unless the main pack ships that exact file (the main pack wins). They are
    // never guessed as "changed" main-pack files, and never turned into your additions here.
    const low = (s) => String(s || '').toLowerCase();
    const mainShas = new Set(m.files.filter((f) => f.type && f.sha1).map((f) => low(f.sha1)));
    // The only copy of a shared mod that is byte for byte the second pack's newer file is the second pack's, not a changed
    // main-pack file or yours.
    const secondFiles = await this.secondFiles(inst);
    const pairs = sharedPairs(m.files, secondFiles);
    const info = pairs.size ? await this.versionInfo(pairs, { soft: true, inst }) : new Map();
    const toSecond = new Map(adoptable(all, m.files, secondFiles, info));
    const seen = this.asSecond(all, toSecond);
    // Where the second pack's copy stands in, the main pack's file is not looked for (nothing else is taken to be it).
    const shadowed = shadowedRels(seen, m.files, secondFiles, info);
    const entries = Object.fromEntries(Object.entries(seen).filter(([, e]) => layerOf(e) !== 'pack2' || (e.sha1 && mainShas.has(low(e.sha1)))));
    const plan = planLabels(entries, shadowed.size ? { ...m, files: m.files.filter((f) => !shadowed.has(f.rel)) } : m);
    let changed = 0;
    let moved = 0; // files that change sides (yours <-> the pack's): the Content list on screen is out of date then
    await this.instances.withIndex(instId, (idx) => {
      moved += this.moveToSecond(idx, toSecond);
      for (const [rel, l] of Object.entries(plan.labels)) {
        if (!idx.files[rel]) continue;
        const e = idx.files[rel];
        if (layerOf(e) !== 'pack') moved++;
        e.fromPack = true;
        delete e.fromPack2;
        e.packChanged = l.packChanged || undefined;
        e.packFile = l.packFile;
        if (l.packChanged) changed++;
        // A file nobody had identified yet, but the pack's index says where it's from.
        if ((!e.source || e.source === 'local') && l.packFile.source && !l.packChanged) {
          e.source = l.packFile.source; e.projectId = l.packFile.projectId; e.versionId = l.packFile.versionId;
        }
        if ((!e.source || e.source === 'local') && l.packFile.override) e.source = 'pack';
      }
      for (const rel of plan.notPack) {
        const e = idx.files[rel];
        if (!e || layerOf(e) === 'pack2') continue;
        if (layerOf(e) === 'pack') moved++;
        delete e.packChanged; delete e.packFile;
        e.fromPack = false;
        if (e.source === 'pack') e.source = 'local';
      }
      idx.packLabels = { versionId: String(inst.pack.versionId), at: Date.now() };
    });
    return { labelled: Object.keys(plan.labels).length, changed, additions: plan.notPack.length, missing: plan.missing.length, moved };
  }

  /**
   * Pack files listed as yours although the labels are for this version (an index entry lost its pack label, for example a blocked
   * mod added from Downloads while the folder was being listed). Uses the pack record, never the network, and only moves a file that
   * is byte for byte one the pack ships and that no pack file already accounts for: a mod you added or changed yourself stays yours.
   */
  async repairLabels(instId) {
    const inst = await this.instances.get(instId);
    const m = await this.storedRecord(inst);
    if (!m) return { moved: 0, titles: [] };
    const entries = await this.freshEntries(instId);
    const bySha = new Map();
    for (const f of m.files) if (f.type && f.sha1) bySha.set(String(f.sha1).toLowerCase(), f);
    const claimed = new Set(Object.values(entries).filter((e) => layerOf(e) === 'pack' && e.sha1).map((e) => String(e.sha1).toLowerCase()));
    const fix = [];
    for (const [rel, e] of Object.entries(entries)) {
      if (layerOf(e) !== 'mine' || !contentType(rel) || !e.sha1) continue; // the second pack's files keep their layer
      const sha = String(e.sha1).toLowerCase();
      const f = bySha.get(sha);
      if (!f || claimed.has(sha)) continue;
      claimed.add(sha); // two copies of the same file: only one is the pack's
      fix.push([rel, f]);
    }
    if (!fix.length) return { moved: 0, titles: [] };
    const titles = [];
    await this.instances.withIndex(instId, (idx) => {
      for (const [rel, f] of fix) {
        const e = idx.files[rel];
        if (!e || layerOf(e) !== 'mine' || String(e.sha1 || '').toLowerCase() !== String(f.sha1).toLowerCase()) continue;
        e.fromPack = true;
        delete e.packChanged;
        e.packFile = packFileOf(f);
        if (!e.source || e.source === 'local') {
          if (f.source) { e.source = f.source; e.projectId = f.projectId; e.versionId = f.versionId; } else if (f.override) e.source = 'pack';
        }
        titles.push(e.title || e.meta?.name || prettyName(rel));
      }
    });
    return { moved: titles.length, titles };
  }

  /** Whether the labels belong to the version the instance is linked to now. */
  async needsLabels(instId) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) return false;
    const idx = await this.instances.readIndex(instId);
    return idx.packLabels?.versionId !== String(inst.pack.versionId);
  }

  /** Labels the pack's files when needed. A zip only the user can download isn't an error here: the install's own labels stay. */
  async labelIfPossible(instId) {
    if (!(await this.needsLabels(instId))) return;
    try { await this.label(instId); } catch (e) { if (e.code !== 'PACK_BLOCKED') throw e; }
  }

  // ---- what the pack page shows -------------------------------------------------------------

  /** Newest version of the linked pack, if it is newer than the installed one (by date; a beta you picked is not "behind").
   *  Next to a second pack only versions for the instance's Minecraft version and loader count: others can't be used. */
  async checkUpdate(instId, sources = this.sources) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) return null;
    const list = await sources[inst.pack.source].versions(inst.pack.projectId, {});
    const latest = fit.newestUpdate(list, inst.pack.versionId, hasSecondPack(inst) ? fit.ofInstance(inst) : null);
    if (!latest) return null;
    return { versionId: latest.id, versionName: latest.versionNumber, date: latest.date, releaseType: latest.releaseType, gameVersions: latest.gameVersions || [], loaders: latest.loaders || [] };
  }

  /** The pack's versions, newest first, for Switch version. */
  async versions(instId) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) return [];
    const list = await this.sources[inst.pack.source].versions(inst.pack.projectId, {});
    return list.sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 100)
      .map((v) => ({ id: v.id, versionNumber: v.versionNumber, date: v.date, releaseType: v.releaseType, gameVersions: v.gameVersions, current: String(v.id) === String(inst.pack.versionId) }));
  }

  /** Header data: icon, name, author, tags and a featured / gallery picture. */
  async info(instId) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) return null;
    const { source, projectId } = inst.pack;
    const p = source === 'modrinth' ? await this.sources.modrinth.project(projectId) : await this.sources.curseforge.project(projectId);
    let author = p.author || p.authors?.[0] || '';
    if (!author && source === 'modrinth' && p.team) author = (await this.sources.modrinth.teamOwners([p.team]).catch(() => ({})))[p.team] || '';
    const pic = (p.gallery || []).find((g) => g.featured) || (p.gallery || [])[0] || null;
    return {
      source, projectId, title: p.title, icon: p.icon, url: p.url, author, summary: p.summary,
      tags: (p.categories || []).slice(0, 6), banner: pic && /^https:\/\//.test(pic.url) ? pic.url : null,
    };
  }

  /** Changelogs of the installed version and everything newer (plus a few older ones). Bodies are Markdown (Modrinth) or HTML (CurseForge). */
  async changelog(instId, { older = 4, newerMax = 15 } = {}) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) return [];
    const { source, projectId } = inst.pack;
    const list = (await this.sources[source].versions(projectId, {})).sort((a, b) => new Date(b.date) - new Date(a.date));
    let at = list.findIndex((v) => String(v.id) === String(inst.pack.versionId));
    if (at === -1) at = list.length;
    const pick = [...list.slice(Math.max(0, at - newerMax), at), ...list.slice(at, at + 1 + older)];
    const out = [];
    for (const v of pick) {
      let body = v.changelog || '';
      if (source === 'curseforge') body = await this.sources.curseforge.changelog(projectId, v.id).catch(() => '');
      const idx = list.indexOf(v);
      // Next to a second pack, a later version for another Minecraft version or loader is not "newer": it can't be used here.
      const cantUse = idx < at && hasSecondPack(inst) && !fit.fits(fit.ofInstance(inst), fit.ofVersion(v));
      out.push({ id: v.id, versionNumber: v.versionNumber, date: v.date, releaseType: v.releaseType, newer: idx < at && !cantUse, current: idx === at, ...(cantUse ? { otherSetup: fit.setup(fit.ofVersion(v)) } : {}), body, bodyFormat: source === 'modrinth' ? 'markdown' : 'html' });
    }
    return out;
  }

  /**
   * Who made each mod, for the Author column: one request per site (plus one for Modrinth teams),
   * cached for a month in cache/authors.json. Returns { rel: author }.
   */
  async authors(instId) {
    const file = path.join(this.ctx.paths.cache, 'authors.json');
    const cache = await readJson(file, {});
    const idx = await this.instances.readIndex(instId);
    const month = 30 * 24 * 3600e3;
    const fresh = (k) => cache[k] && Date.now() - cache[k].at < month;
    const want = { modrinth: new Set(), curseforge: new Set() };
    for (const e of Object.values(idx.files)) {
      if (e.projectId == null || !want[e.source] || fresh(`${e.source}:${e.projectId}`)) continue;
      want[e.source].add(String(e.projectId));
    }
    let changed = false;
    if (want.modrinth.size) {
      try {
        const projects = await this.sources.modrinth.projects([...want.modrinth]);
        const owners = await this.sources.modrinth.teamOwners([...new Set(projects.map((p) => p.team).filter(Boolean))]);
        for (const p of projects) { cache[`modrinth:${p.id}`] = { name: owners[p.team] || '', at: Date.now() }; changed = true; }
      } catch { /* the column stays empty for now */ }
    }
    if (want.curseforge.size && this.sources.curseforge.configured()) {
      try {
        for (const m of await this.sources.curseforge.mods([...want.curseforge])) { cache[`curseforge:${m.id}`] = { name: m.author || '', at: Date.now() }; changed = true; }
      } catch { /* same */ }
    }
    if (changed) await writeJson(file, cache);
    const out = {};
    for (const [rel, e] of Object.entries(idx.files)) {
      const c = e.projectId != null ? cache[`${e.source}:${e.projectId}`] : null;
      const a = c?.name || e.meta?.authors?.[0] || null;
      if (a) out[rel] = a;
    }
    return out;
  }

  // ---- restore one changed file ---------------------------------------------------------------

  async restoreFile(instId, rel) {
    const inst = await this.instances.get(instId);
    const idx = await this.instances.readIndex(instId);
    const e = idx.files[rel];
    const layer = layerOf(e);
    if (layer === 'mine' || !e.packFile || (layer === 'pack2' && !hasSecondPack(inst))) throw new Error('That file is not part of the modpack.');
    const pack = layer === 'pack2' ? inst.pack2 : inst.pack;
    const pf = e.packFile;
    const dest = this.instances.contentPath(instId, pf.rel);
    const tmp = `${dest}.restore`;
    const on = this.instances.contentPath(instId, rel, true);
    const wasDisabled = !(await exists(on)) && (await exists(this.instances.contentPath(instId, rel, false)));
    if (pf.urls?.length) {
      await this.modpacks.fetchFirst(pf.urls, tmp, { sha1: pf.sha1, sha512: pf.sha512, size: pf.size });
    } else {
      const m = await this.manifestFor(pack);
      const f = m.files.find((x) => x.rel === pf.rel && x.entry);
      if (!f) throw new Error(`${path.basename(pf.rel)} isn't in ${pack.name} ${pack.versionName || ''} any more.`);
      const data = new AdmZip(m.archive).getEntry(f.entry).getData();
      await ensureDir(path.dirname(tmp));
      await fsp.writeFile(tmp, data);
    }
    // Only now that the pack's file is here: take out the changed one (the switched-off state stays).
    await this.content.removeFiles(instId, [rel]);
    const final = wasDisabled ? `${dest}.disabled` : dest;
    await fsp.rm(final, { force: true });
    await fsp.rename(tmp, final);
    await this.instances.withIndex(instId, (fresh) => {
      fresh.files[pf.rel] = { ...e, fromPack: layer === 'pack', fromPack2: layer === 'pack2' || undefined, packChanged: undefined, packFile: pf, sha1: pf.sha1 || undefined, metaSize: undefined, metaMtime: undefined,
        source: pf.source || (pf.override ? 'pack' : e.source), projectId: pf.projectId ?? undefined, versionId: pf.versionId ?? undefined, versionName: undefined };
    });
    return { restored: pf.rel };
  }

  // ---- review a version change ------------------------------------------------------------

  /** Why the main pack can't move to something made for `made` while the second pack is linked (that one can't change), or null. */
  secondRefusal(inst, versionName, made) {
    const p2 = inst.pack2;
    const there = { loaders: [p2.loader?.type || inst.loader?.type || 'vanilla'], mcVersions: [p2.mcVersion || inst.mcVersion] };
    if (fit.fits(there, made)) return null;
    const main = fit.shortName(inst.pack.name);
    const two = fit.shortName(p2.name);
    return `${fit.cantRun(two, there, `${main} ${versionName || ''}`.trim(), made)} Unlink ${two} first, or wait until it has a version for ${fit.setup(there)}.`;
  }

  /**
   * secondRefusal going by the site's listing alone, so nothing is downloaded to say no: { blocked, to } or null (it fits,
   * there is no second pack, or the listing can't say).
   */
  async listedClash(inst, versionId) {
    if (!hasSecondPack(inst) || String(versionId) === String(inst.pack.versionId)) return null;
    const l = await this.modpacks.listing({ source: inst.pack.source, projectId: inst.pack.projectId, versionId }).catch(() => null);
    const blocked = l && this.secondRefusal(inst, l.versionName, l.made);
    return blocked ? { blocked, to: { versionId: l.versionId, versionName: l.versionName } } : null;
  }

  /** Everything the review window shows for moving to `versionId` (the same version: a reinstall). */
  async preview(instId, versionId, { secondNext = null } = {}) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) throw new Error('This instance is not linked to a modpack.');
    const early = secondNext ? null : await this.listedClash(inst, versionId);
    if (early) return { early: true, ...early };
    let missing = null; // why the installed version's file list can't be read
    const record = await this.storedRecord(inst); // the installed version's file list, kept at install: no zip needed
    const [cur, next] = await Promise.all([
      record || this.manifestFor(inst.pack).catch((e) => { missing = { noFile: e.code === 'PACK_BLOCKED', fileName: e.blockedPack?.fileName || null, pageUrl: e.blockedPack?.pageUrl || null, why: describeError(e) }; return null; }),
      this.manifestFor(inst.pack, versionId),
    ]);
    // With the installed version's list at hand the labels are brought up to date: "yours" and "the pack's" must be right here.
    const relabelled = cur ? (await this.label(instId, { manifest: cur })).moved : 0;
    // Which way the switch goes: back to an older version is not an "update".
    let fromDate = cur?.version?.date || cur?.date || null;
    if (!fromDate) fromDate = (await this.modpacks.lookupPack(inst.pack.source, inst.pack.projectId, inst.pack.versionId).catch(() => null))?.version?.date || null;
    const entries = await this.freshEntries(instId);
    const switching = String(versionId) !== String(inst.pack.versionId);
    const from = cur || { files: Object.entries(entries).filter(([, e]) => layerOf(e) === 'pack').map(([rel, e]) => ({ rel, type: contentType(rel), sha1: e.sha1, source: e.source, projectId: e.projectId, versionId: e.versionId, title: e.title })), config: [] };
    const diff = comparePacks(from, next);
    await this.fillTitles([...diff.added, ...diff.removed, ...diff.updated], entries);
    const covered = additionsCoveredBy(entries, next);
    // Mods a template added: the pack may now ship the same mod under another site's ID (a Modrinth pack's index has no names,
    // so compare with the names of what it adds).
    const addedNames = new Set(diff.added.filter((r) => r.type === 'mod' && r.title).map((r) => matchKey(r.title)));
    for (const [rel, e] of Object.entries(entries)) {
      if (layerOf(e) !== 'mine' || !e.fromTemplate || !contentType(rel) || covered.includes(rel)) continue;
      if (e.title && addedNames.has(matchKey(e.title))) covered.push(rel);
    }
    const disabledPack = [];
    for (const t of Object.keys(TYPE_DIR)) {
      for (const it of await this.instances.listContent(instId, t)) if (layerOf(it) === 'pack' && !it.enabled) disabledPack.push(it.title);
    }
    const additions = Object.entries(entries).filter(([rel, e]) => layerOf(e) === 'mine' && contentType(rel));
    // Pack files you changed: the update puts the pack's own file in their place (or drops them with the pack).
    const nextKeys = new Set(next.files.filter((f) => f.type).map(fileKey));
    // Mods both packs ship: which copy is used afterwards (with "Update both" the second pack's own part says that).
    const two = hasSecondPack(inst) ? await this.sharedAfter(inst, next, secondNext?.files || null, entries, covered) : null;
    const wins = two?.wins || new Set();
    const second = this.secondPackCheck(inst, next, entries, wins);
    for (const r of [...diff.added, ...diff.updated]) if (wins.has(r.key)) r.usesSecond = two.versions.get(r.key) || true;
    for (const r of diff.removed) if (two?.secondKeys.has(r.key)) r.keptBySecond = true;
    const replacedChanged = Object.entries(entries).filter(([rel, e]) => layerOf(e) === 'pack' && e.packChanged && contentType(rel)).map(([rel, e]) => {
      const pf = e.packFile || { rel };
      const stays = nextKeys.has(fileKey({ ...pf, rel: pf.rel || rel })) || nextKeys.has(fileKey({ rel }));
      const k = projectKey(pf) || projectKey(e);
      return { rel, title: e.title || e.meta?.name || prettyName(rel), replaced: stays, ...(k && wins.has(k) ? { by: inst.pack2.name } : {}) };
    });
    return {
      from: { versionId: inst.pack.versionId, versionName: inst.pack.versionName, date: fromDate, mcVersion: inst.mcVersion, loader: inst.loader },
      to: { versionId: next.version.id, versionName: next.version.versionNumber, date: next.version.date, mcVersion: next.mcVersion, loader: next.loader, releaseType: next.version.releaseType },
      older: Boolean(fromDate && next.version.date && new Date(next.version.date) < new Date(fromDate)),
      blocked: secondNext ? null : second?.blocked || null, // "Update both" says this about the two together
      relabelled,
      ...diff,
      config: await this.compareConfig(instId, cur, next, { keepUnchanged: switching }),
      exact: Boolean(cur),
      missing,
      keptAdditions: additions.filter(([rel]) => !covered.includes(rel)).length,
      covered: covered.map((rel) => ({ rel, title: entries[rel]?.title || entries[rel]?.meta?.name || prettyName(rel), fromTemplate: entries[rel]?.fromTemplate?.name || null })),
      keptDisabled: disabledPack,
      replacedChanged,
      second,
      shared: two && !secondNext ? two.rows : [],
    };
  }

  /**
   * What the main pack's version `next` means for the mods both packs ship: `rows` (see sharedPlan, plus `switches`: the copy
   * in use changes), `wins` (project keys where the second pack's copy is used), `versions` (key -> that copy's version) and
   * `secondKeys` (the second pack's projects). `covered`: your copies the review offers to remove.
   */
  async sharedAfter(inst, next, secondNextFiles, entries, covered = []) {
    const secondFiles = secondNextFiles || await this.secondFiles(inst);
    const pairs = sharedPairs(next.files, secondFiles);
    const info = await this.versionInfo(pairs, { inst });
    const after = Object.fromEntries(Object.entries(entries).filter(([rel, e]) => layerOf(e) !== 'pack' && !covered.includes(rel)));
    const skip = shadowedRels(after, next.files, secondFiles, info);
    for (const f of next.files.filter((x) => x.type && !skip.has(x.rel))) after[after[f.rel] ? f.rel.replace('/', '/~') : f.rel] = virtualEntry(f, 'pack');
    const plan = sharedPlan(after, next.files, secondFiles, info);
    return {
      rows: this.sharedRows(plan.rows, entries), wins: secondWins(pairs, info), secondKeys: new Set(secondFiles.map(projectKey).filter(Boolean)),
      versions: new Map(plan.rows.filter((r) => r.use === 'pack2').map((r) => [r.key, r.usedVersion])),
    };
  }

  /** sharedPlan rows for a review: `switches` when the copy in use isn't the one here now. */
  sharedRows(rows, now) {
    const here = new Set(Object.values(now).filter((e) => e.sha1).map((e) => String(e.sha1).toLowerCase())); // a pack's file labelled yours counts too
    return rows.filter((r) => r.state !== 'absent').map(({ sha1, ...r }) => ({ ...r, switches: (r.state === 'stays' || r.state === 'switch') && Boolean(sha1) && !here.has(String(sha1).toLowerCase()) }));
  }

  /**
   * What a main-pack version means for the second pack (null without one):
   *   blocked  a sentence when the new version moves to another Minecraft version or loader type than the second pack's (secondRefusal)
   *   covered  the second pack's files the main pack now ships too (the main pack's copy wins, the second pack's goes)
   *   loader   the build the instance would run on ({ loader, from, reason }, see pickLoader)
   */
  secondPackCheck(inst, next, entries, wins = new Set()) {
    if (!hasSecondPack(inst)) return null;
    const p2 = inst.pack2;
    const mc2 = p2.mcVersion || inst.mcVersion;
    const type2 = p2.loader?.type || inst.loader?.type;
    const blocked = this.secondRefusal(inst, next.version?.versionNumber, fit.ofManifest(next));
    // (Mod ids are only known once the jars are here: the update itself also matches by mod id.)
    const covered = additionsCoveredBy(entries, next, new Set(), 'pack2').filter((rel) => !wins.has(entryKey(entries[rel]))).map((rel) => ({ rel, title: entries[rel]?.title || entries[rel]?.meta?.name || prettyName(rel) }));
    return { name: p2.name, versionName: p2.versionName || null, blocked, covered, loader: pickLoader(next.loader, p2.loader, { mainName: inst.pack.name, secondName: p2.name }) };
  }

  /**
   * What an update does to the files the new version ships outside the content folders (configs, options, scripts):
   *   added     not here yet                       restored  the pack had it before, it is missing here
   *   kept      the pack didn't change it between the two versions and yours differs: yours stays
   *   changed   the pack changed it, yours was untouched
   *   replaced  the pack changed (or newly ships) it and yours differs too: yours is overwritten (it is in the backup)
   *   removed   no longer shipped (the file stays)  same      already identical
   * Without the installed version's file list (`cur` null) nothing can be known to be unchanged: every file that differs
   * is replaced. `keepUnchanged` false (a reinstall) resets those too.
   */
  async compareConfig(instId, cur, next, { keepUnchanged = true } = {}) {
    const gameDir = this.instances.gameDir(instId);
    const old = cur ? new Map(cur.config.map((c) => [c.rel, c.sha1])) : null;
    const onDisk = async (rel) => { const p = safeJoin(gameDir, rel); return (await exists(p)) ? hashFile(p, 'sha1') : null; };
    const out = { added: [], restored: [], kept: [], changed: [], replaced: [], removed: [], same: 0 };
    for (const c of next.config) {
      const have = await onDisk(c.rel);
      if (!have) out[old?.has(c.rel) ? 'restored' : 'added'].push(c.rel);
      else if (have === c.sha1) out.same++;
      else if (keepUnchanged && old?.get(c.rel) === c.sha1) out.kept.push(c.rel);
      else out[old && old.get(c.rel) === have ? 'changed' : 'replaced'].push(c.rel);
    }
    const shipped = new Set(next.config.map((c) => c.rel));
    for (const rel of old ? old.keys() : []) if (!shipped.has(rel) && (await onDisk(rel))) out.removed.push(rel);
    for (const k of ['added', 'restored', 'kept', 'changed', 'replaced', 'removed']) out[k].sort();
    return out;
  }

  /** Project names (and version numbers) for diff rows, in bulk: one request per site. */
  async fillTitles(rows, entries) {
    const byKey = new Map();
    for (const e of Object.values(entries)) if (e.projectId != null && e.source && e.title) byKey.set(`${e.source}:${e.projectId}`, e);
    const mrIds = [...new Set(rows.filter((r) => r.source === 'modrinth' && r.projectId && !byKey.has(r.key)).map((r) => r.projectId))];
    try {
      for (const p of await this.sources.modrinth.projects(mrIds)) byKey.set(`modrinth:${p.id}`, { title: p.title, icon: p.icon });
    } catch { /* names fall back to file names */ }
    const vIds = [...new Set(rows.flatMap((r) => (r.source === 'modrinth' ? [r.versionId, r.fromVersionId] : [])).filter(Boolean))];
    const vNames = new Map();
    try { for (const v of await this.sources.modrinth.versionsById(vIds)) vNames.set(v.id, v.versionNumber); } catch { /* file names instead */ }
    for (const r of rows) {
      const k = byKey.get(r.key);
      if (k?.title) r.title = k.title;
      if (k?.icon && !r.icon) r.icon = k.icon;
      // Without a version number (files shipped in the pack's overrides), the version in the file names says what changes.
      r.toVersionName = r.toVersionName || vNames.get(r.versionId) || fileVersion(r.toRel || r.rel || '', r.fromRel) || null;
      if (r.fromRel) r.fromVersionName = r.fromVersionName || vNames.get(r.fromVersionId) || fileVersion(r.fromRel, r.toRel);
      // Two builds with the same version number (some sites do that): the file names say which is which.
      if (r.fromRel && r.fromVersionName === r.toVersionName && r.fromRel !== r.toRel) [r.fromVersionName, r.toVersionName] = [fileVersion(r.fromRel, r.toRel), fileVersion(r.toRel, r.fromRel)];
      if (r.fromRel && r.fromVersionName === r.toVersionName) { r.fromVersionName = null; r.sameName = true; } // same file name, new contents
    }
  }

  // ---- backups ------------------------------------------------------------------------------

  backupsDir(instId) { return path.join(this.instances.instDir(instId), 'backups', 'pack'); }

  /**
   * Copies the content folders, config, content.json and instance.json aside. Content files are hard-linked
   * where the disk allows it (pack updates only ever replace them, never write into them), configs are copied.
   */
  async backup(instId, record, { overrides = [] } = {}) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(this.backupsDir(instId), stamp);
    const gameDir = this.instances.gameDir(instId);
    const copyTree = async (from, to, link) => {
      if (!(await exists(from))) return;
      await ensureDir(to);
      for (const e of await fsp.readdir(from, { withFileTypes: true })) {
        const a = path.join(from, e.name);
        const b = path.join(to, e.name);
        if (e.isDirectory()) await copyTree(a, b, link);
        else if (e.isFile()) {
          if (link) { try { await fsp.link(a, b); continue; } catch { /* another drive or no permission: copy */ } }
          await fsp.copyFile(a, b);
        }
      }
    };
    for (const sub of Object.values(TYPE_DIR)) await copyTree(path.join(gameDir, sub), path.join(dir, 'files', sub), true);
    await copyTree(path.join(gameDir, 'config'), path.join(dir, 'files', 'config'), false);
    // Anything else the new version writes over (options.txt, scripts, ...) is kept too, and what it adds there is noted.
    const covered = new Set([...Object.values(TYPE_DIR), 'config']);
    const other = [];
    const created = [];
    for (const rel of overrides) {
      if (covered.has(rel.split('/')[0])) continue;
      const from = safeJoin(gameDir, rel);
      if (!(await exists(from))) { created.push(rel); continue; }
      const to = safeJoin(path.join(dir, 'other'), rel);
      await ensureDir(path.dirname(to));
      await fsp.copyFile(from, to);
      other.push(rel);
    }
    await fsp.copyFile(path.join(this.instances.instDir(instId), 'content.json'), path.join(dir, 'content.json')).catch(() => {});
    await fsp.copyFile(path.join(this.instances.instDir(instId), 'instance.json'), path.join(dir, 'instance.json'));
    await fsp.copyFile(this.recordFile(instId), path.join(dir, RECORD_FILE)).catch(() => {});
    await fsp.copyFile(this.recordFile(instId, 'pack2'), path.join(dir, RECORD_FILE_2)).catch(() => {});
    await writeJson(path.join(dir, 'pack-backup.json'), { stamp, date: Date.now(), ...record, other, created });
    await this.pruneBackups(instId);
    return stamp;
  }

  async pruneBackups(instId) {
    const all = (await fsp.readdir(this.backupsDir(instId)).catch(() => [])).sort().reverse();
    for (const old of all.slice(PACK_BACKUPS_KEPT)) await fsp.rm(path.join(this.backupsDir(instId), old), { recursive: true, force: true });
  }

  /**
   * The backup of a mod fix (depfix.js): only the files it replaces or adds, so undoing it leaves everything else as it is then.
   * `record.fix`: { added: [rel], removed: [{ rel, entry }], turnedOff: [rel] }.
   */
  async fixBackup(instId, record) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(this.backupsDir(instId), stamp);
    const gameDir = this.instances.gameDir(instId);
    await ensureDir(dir);
    for (const { rel } of record.fix.removed) {
      const from = safeJoin(gameDir, rel);
      const to = safeJoin(path.join(dir, 'files'), rel);
      if (!(await exists(from))) continue;
      await ensureDir(path.dirname(to));
      await fsp.copyFile(from, to);
    }
    await writeJson(path.join(dir, 'pack-backup.json'), { stamp, date: Date.now(), ...record });
    await this.pruneBackups(instId);
    return stamp;
  }

  async undoFix(instId, dir, fix) {
    const gameDir = this.instances.gameDir(instId);
    for (const rel of fix.turnedOff || []) await this.content.setEnabled(instId, rel, true);
    await this.content.removeFiles(instId, fix.added || []);
    for (const { rel, entry } of fix.removed || []) {
      const saved = safeJoin(path.join(dir, 'files'), rel);
      if (!(await exists(saved))) continue;
      const to = safeJoin(gameDir, rel);
      await ensureDir(path.dirname(to));
      await fsp.rm(`${to}.disabled`, { force: true });
      await fsp.copyFile(saved, to);
      if (entry) await this.instances.withIndex(instId, (idx) => { idx.files[rel] = { ...entry, metaSize: undefined, metaMtime: undefined }; });
    }
  }

  async history(instId) {
    const out = [];
    for (const name of (await fsp.readdir(this.backupsDir(instId)).catch(() => [])).sort().reverse()) {
      const rec = await readJson(path.join(this.backupsDir(instId), name, 'pack-backup.json'), null);
      if (!rec) continue;
      const both = rec.layer === 'both' ? { packName2: rec.packName2 || null, from2: tidyVersion(rec.from2), to2: tidyVersion(rec.to2) } : {};
      // A mod fix says what Undo puts back: only that fix's files, not an earlier fix's.
      const fix = rec.action === 'fix' && rec.fix ? {
        back: (rec.fix.removed || []).map(({ rel, entry }) => [entry?.title || path.basename(rel), entry?.versionName].filter(Boolean).join(' ')),
        on: (rec.fix.turnedOff || []).map((rel) => path.basename(rel)),
        removed: Math.max(0, (rec.fix.added || []).length - (rec.fix.removed || []).length),
      } : null;
      out.push({ stamp: rec.stamp, date: rec.date, action: rec.action, layer: rec.layer || 'pack', packName: rec.packName || null, from: tidyVersion(rec.from), to: tidyVersion(rec.to), ...both, ...(fix ? { fix } : {}), canUndo: !out.length });
    }
    return out;
  }

  /**
   * Puts the instance back exactly as it was before that pack update or reinstall. Only the newest backup can be undone:
   * an older one would also throw away what came after it (with two packs, the other pack's change).
   */
  async undo(instId, stamp) {
    if (!/^[\w-]+$/.test(String(stamp))) throw new Error('Bad backup id');
    const dir = path.join(this.backupsDir(instId), stamp);
    if (!(await exists(path.join(dir, 'pack-backup.json')))) throw new Error('That backup no longer exists.');
    const newest = (await fsp.readdir(this.backupsDir(instId)).catch(() => [])).sort().reverse()[0];
    if (newest !== stamp) throw new Error('Only the most recent modpack change can be undone. Undo that one first.');
    const rec0 = await readJson(path.join(dir, 'pack-backup.json'), {});
    if (rec0.action === 'fix') {
      await this.undoFix(instId, dir, rec0.fix || {});
      await fsp.rm(dir, { recursive: true, force: true });
      return { restored: true };
    }
    const gameDir = this.instances.gameDir(instId);
    for (const sub of [...Object.values(TYPE_DIR), 'config']) {
      const saved = path.join(dir, 'files', sub);
      const live = path.join(gameDir, sub);
      if (!(await exists(saved))) {
        if (sub !== 'config' && (await exists(live))) await fsp.rm(live, { recursive: true, force: true });
        continue;
      }
      await fsp.rm(live, { recursive: true, force: true });
      await fsp.cp(saved, live, { recursive: true });
    }
    const rec = await readJson(path.join(dir, 'pack-backup.json'), {});
    for (const rel of rec.created || []) await fsp.rm(safeJoin(gameDir, rel), { force: true });
    for (const rel of rec.other || []) {
      const to = safeJoin(gameDir, rel);
      await ensureDir(path.dirname(to));
      await fsp.rm(to, { force: true });
      await fsp.copyFile(safeJoin(path.join(dir, 'other'), rel), to);
    }
    await fsp.copyFile(path.join(dir, 'instance.json'), path.join(this.instances.instDir(instId), 'instance.json'));
    if (await exists(path.join(dir, 'content.json'))) await fsp.copyFile(path.join(dir, 'content.json'), path.join(this.instances.instDir(instId), 'content.json'));
    // The record goes back with the version (a backup from before records: none, so the newer version's record goes).
    await this.instances.withLock(instId, async () => {
      if (await exists(path.join(dir, RECORD_FILE))) await fsp.copyFile(path.join(dir, RECORD_FILE), this.recordFile(instId));
      else await fsp.rm(this.recordFile(instId), { force: true });
      if (await exists(path.join(dir, RECORD_FILE_2))) await fsp.copyFile(path.join(dir, RECORD_FILE_2), this.recordFile(instId, 'pack2'));
      else await fsp.rm(this.recordFile(instId, 'pack2'), { force: true });
    });
    await fsp.rm(dir, { recursive: true, force: true });
    return { restored: true };
  }

  // ---- update / switch version / reinstall --------------------------------------------------

  /**
   * Moves the instance to another pack version (or the same one: a reinstall).
   *   keepAdditions: false removes the files you added yourself (reinstall only).
   *   keepDisabled: pack mods you turned off stay off in the new version.
   *   removeCovered / keepCovered: your own copies of mods the pack now ships are removed (the pack's copy wins). The review
   *     offers each one: the ticked ones come as removeCovered (also removed when only a name match found them), the unticked
   *     ones as keepCovered and stay (they come back in `keptDuplicates`).
   * With a second pack, a mod both ship ends up in the newer of the two copies (settle). `secondNext` ("Update both"): the
   * second pack's new version; its own step brings its copies in afterwards.
   * Returns the install result plus { backup, removedCovered: [title], keptDuplicates: [title], keptOff, switched }.
   */
  async applyVersion(instId, versionId, { action = 'update', exact, keepAdditions = true, keepDisabled = true, removeCovered = [], keepCovered = [], backup: made = null, secondNext = null, report = () => {} } = {}) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) throw new Error('This instance is not linked to a modpack.');
    const early = await this.listedClash(inst, versionId);
    if (early) throw new Error(`${early.blocked} Nothing was changed.`);
    // Both archives first: if the new one can only be downloaded by the user, nothing is backed up or removed yet.
    // The installed version's file list says which configs the pack leaves unchanged; those keep your version.
    // (A reinstall resets everything.) `exact` is what the review showed: true promised that, false said it can't be done.
    // The record kept at install has that list; the old zip is only read when there is no record.
    let before = null;
    const record = action === 'update' && String(versionId) !== String(inst.pack.versionId) ? await this.storedRecord(inst) : null;
    if (record) before = new Map(record.config.map((c) => [c.rel, c.sha1]));
    else if (action === 'update' && String(versionId) !== String(inst.pack.versionId)) {
      try { before = overrideHashes((await this.modpacks.packArchive(inst.pack)).path); } catch (e) {
        if (exact === true) throw new Error(`Junction can no longer read the ${inst.pack.versionName || 'installed'} pack file, so it can't tell which config files to keep. Nothing was changed. Open the review again.`);
        if (exact === undefined && e.code !== 'PACK_BLOCKED' && isRetryable(e)) throw e; // no review was shown: try again later rather than replace more than needed
      }
    }
    const { path: nextArchive, version: nextVersion } = await this.modpacks.packArchive(inst.pack, versionId);
    // With a second pack: never move to a Minecraft version or loader type the second pack isn't for.
    let nextInfo = null;
    if (hasSecondPack(inst)) {
      nextInfo = await this.readArchive(nextArchive).catch(() => null);
      const check = nextInfo && this.secondPackCheck(inst, { ...nextInfo, version: nextVersion }, {});
      if (!nextInfo) throw new Error(`Junction couldn't read ${inst.pack.name} ${nextVersion?.versionNumber || ''}, so it can't check it against ${inst.pack2.name}. Nothing was changed.`);
      if (check.blocked) throw new Error(`${check.blocked} Nothing was changed.`);
    }
    const shipped = overrideHashes(nextArchive);
    const keepFiles = new Set([...shipped].filter(([rel, sha1]) => !contentType(rel) && before?.get(rel) === sha1).map(([rel]) => rel));
    // Labels next, so "the pack's files" and "your additions" are right before anything is replaced.
    if (await this.needsLabels(instId)) { report(0.005, 'Sorting pack content from your additions'); await this.labelIfPossible(instId); } else await this.label(instId).catch(() => {});
    // Mods both packs ship: where the second pack's newer copy is already here, the new main version's isn't installed.
    let two = null;
    if (nextInfo) {
      const secondFiles = secondNext?.files || await this.secondFiles(inst);
      const pairs = sharedPairs(nextInfo.files, secondFiles);
      const info = await this.versionInfo(pairs, { inst });
      two = { secondFiles, pairs, info, wins: secondWins(pairs, info), skip: shadowedRels(await this.freshEntries(instId), nextInfo.files, secondFiles, info) };
    }
    // `made`: "Update both" made one backup for both packs already.
    report(0.01, made ? 'Updating' : 'Backing up');
    const backup = made || await this.backup(instId, { action, layer: 'pack', packName: inst.pack.name, from: inst.pack.versionName, to: null, versionId: inst.pack.versionId }, { overrides: [...shipped.keys()] });
    const entries = await this.freshEntries(instId);
    const off = new Set();
    for (const t of Object.keys(TYPE_DIR)) {
      for (const it of await this.instances.listContent(instId, t)) {
        if (layerOf(it) !== 'pack' || it.enabled) continue;
        const e = entries[it.file] || {};
        if (e.projectId != null && e.source) off.add(`${e.source}:${e.projectId}`);
        if (e.meta?.modId) off.add(`mod:${e.meta.modId}`);
        off.add(`stem:${fileStem(it.file)}`);
      }
    }
    if (!keepAdditions) {
      const mine = Object.keys(entries).filter((rel) => layerOf(entries[rel]) === 'mine' && contentType(rel)); // the second pack's layer stays
      await this.content.removeFiles(instId, mine);
    }
    const r = await this.modpacks.installFromSource({ source: inst.pack.source, projectId: inst.pack.projectId, versionId, instanceId: instId, keepFiles, skipFiles: two?.skip, report: (p, msg) => report(0.03 + 0.85 * (p ?? 0), msg) });
    report(0.9, 'Sorting pack content from your additions');
    let manifest = null;
    try { manifest = await this.manifestFor((await this.instances.get(instId)).pack); } catch (e) { r.warnings = [...(r.warnings || []), `Couldn't re-read the pack's file list: ${describeError(e)}`]; }
    if (manifest) await this.label(instId, { manifest });
    const after = await this.freshEntries(instId);
    // Your own copy of something the pack now ships: the pack's copy wins.
    const removedCovered = [];
    const keptDuplicates = [];
    const secondCovered = [];
    if (manifest) {
      const packModIds = new Set(Object.values(after).filter((e) => layerOf(e) === 'pack' && e.meta?.modId).map((e) => e.meta.modId));
      const found = additionsCoveredBy(after, manifest, packModIds);
      // The ones the review offered and the user ticked count too (a name match the manifest alone can't see); unticked ones stay.
      const keep = new Set(keepCovered || []);
      const ticked = (removeCovered || []).filter((rel) => after[rel] && layerOf(after[rel]) === 'mine' && contentType(rel));
      const covered = [...new Set([...found, ...ticked])].filter((rel) => !keep.has(rel));
      for (const rel of covered) removedCovered.push(after[rel]?.title || after[rel]?.meta?.name || prettyName(rel));
      for (const rel of keep) if (after[rel] && layerOf(after[rel]) === 'mine') keptDuplicates.push(after[rel].title || after[rel].meta?.name || prettyName(rel));
      // The second pack's copy of a mod the main pack now ships goes, unless the second pack's is the newer one.
      const stays = (e) => {
        const p = two?.wins.has(entryKey(e)) ? two.pairs.get(entryKey(e)) : null;
        return Boolean(p && (secondNext || String(e.sha1 || '').toLowerCase() === String(p.second.sha1 || '').toLowerCase()));
      };
      const p2 = hasSecondPack(await this.instances.get(instId)) ? additionsCoveredBy(after, manifest, packModIds, 'pack2').filter((rel) => !stays(after[rel])) : [];
      for (const rel of p2) secondCovered.push(after[rel]?.title || after[rel]?.meta?.name || prettyName(rel));
      if (covered.length || p2.length) await this.content.removeFiles(instId, [...covered, ...p2]);
    }
    // Two packs: the installer set the main pack's loader build; the newer build of the two is used.
    const now0 = await this.instances.get(instId);
    if (hasSecondPack(now0)) {
      const pick = pickLoader(now0.loader, now0.pack2.loader);
      if (JSON.stringify(pick.loader) !== JSON.stringify(now0.loader)) await this.instances.update(instId, { loader: pick.loader });
    }
    // Pack mods you had turned off stay off.
    let keptOff = 0;
    if (keepDisabled && off.size) {
      for (const [rel, e] of Object.entries(after)) {
        if (layerOf(e) !== 'pack' || !contentType(rel)) continue;
        const keys = [`stem:${fileStem(rel)}`, e.projectId != null && e.source ? `${e.source}:${e.projectId}` : null, e.meta?.modId ? `mod:${e.meta.modId}` : null].filter(Boolean);
        if (keys.some((k) => off.has(k)) && (await exists(this.instances.contentPath(instId, rel, true)))) { await this.content.setEnabled(instId, rel, false); keptOff++; }
      }
    }
    // The newer copy of every mod both packs ship ("Update both" does this once, in the second pack's step).
    let switched = [];
    if (two && manifest && !secondNext) {
      report(0.95, 'Keeping the newer copy of mods both packs have');
      const plan = sharedPlan(await this.freshEntries(instId), manifest.files, two.secondFiles, two.info);
      const done = await this.settle(instId, plan);
      switched = done.switched;
      r.blocked = [...(r.blocked || []).filter((b) => !plan.superseded.includes(b.rel)), ...done.blocked];
      r.warnings = [...(r.warnings || []), ...done.warnings];
      r.failed = await this.modpacks.failedDownloads(instId);
    }
    const now = await this.instances.get(instId);
    if (!made) {
      const recFile = path.join(this.backupsDir(instId), backup, 'pack-backup.json');
      const rec = await readJson(recFile, {});
      await writeJson(recFile, { ...rec, to: now.pack?.versionName });
    }
    report(1, 'Done');
    return { ...r, backup, removedCovered, keptDuplicates, keptOff, secondCovered, switched };
  }
}

module.exports = { PackLink, readPackArchive, planLabels, comparePacks, additionsCoveredBy, pickLoader, packFileOf, fileStem, fileKey, prettyName, RECORD_FILE_2 };
