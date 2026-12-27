'use strict';
// A second linked modpack on top of the main one (`inst.pack2`). Its files are their own locked layer (`fromPack2` in
// content.json, see layerOf) with their own record (pack-record-2.json). The main pack still sets the Minecraft version and the
// loader type. A mod both packs ship (same project) is used in the newer of the two copies (v0.2.10, see shared.js); a config
// or other override file both ship is the main pack's.
//   - candidates / convertPreview / convert: an instance made as "modpack + template" whose template came from another pack
//     gets that pack linked as its second pack. Only files that are byte for byte the second pack's move into its layer, and only
//     content.json and instance.json are written: no file is downloaded, changed or deleted. Your own additions are not touched.
//   - missingPreview / addMissing: the second pack's files that aren't here yet, as a separate step with its own review.
//   - summary: what the Settings tab and the Content list show (layer size, missing files, which loader build is used and why).
//   - checkUpdate / versionList / updatePreview / applyVersion: the second pack's own version changes (v0.2.8). They only touch the
//     files the second pack owns, never move the instance to another Minecraft version or loader type, and make one backup (Undo).
//   - bothPreview / bothApply: "Update both" (v0.2.9). One review (the main pack first, then the second pack worked out against the
//     main pack's new files), one task, one backup, so one Undo puts both back.
//   - unlink: the second pack's files become your additions again.
const fsp = require('fs').promises;
const path = require('path');
const AdmZip = require('adm-zip');
const { isLinkedPack, hasSecondPack, layerOf, TYPE_DIR } = require('../instances');
const { contentType } = require('./modpacks');
const { pickLoader, packFileOf, fileKey, fileStem, prettyName, comparePacks, additionsCoveredBy } = require('./packlink');
const { fileVersion, sameFile, adoptable, projectKey, entryKey, sharedPairs, secondWins, shadowedRels, sharedPlan, virtualEntry } = require('./shared');
const { safeJoin, ensureDir, exists, matchKey } = require('../util');
const { describeError, isRetryable } = require('../http');
const fit = require('./fit');
const { CancelledError } = require('../taskcontext');

const sha = (s) => String(s || '').toLowerCase();
const sameRef = (a, b) => a && b && a.source === b.source && String(a.projectId) === String(b.projectId);
const titleOf = (e, rel) => e?.title || e?.meta?.name || prettyName(rel);
const webIcon = (u) => (typeof u === 'string' && /^https:\/\//i.test(u) ? u : null); // a pack's picture on Modrinth / CurseForge (never a local file)
// A failed step's own sentence, without its "Nothing was changed." (the caller says what happened instead).
const whyOf = (e) => (e && !e.status && e.message ? String(e.message) : describeError(e)).replace(/\s*Nothing was changed\.?/g, '').replace(/\.?\s*$/, '.');
// The short name of a pack in progress lines, like the renderer's packShort(): "Name (1.21.1) [NeoForge]" becomes "Name".
const packShortName = (n) => { const full = String(n || '').trim(); const cut = full.search(/\s[[(]/); const s = cut > 0 ? full.slice(0, cut).trim() : full; return s.length >= 3 ? s : full; };
const sameLoader = (a, b) => (a?.type || 'vanilla') === (b?.type || 'vanilla') && String(a?.version || '') === String(b?.version || '');

class SecondPack {
  constructor(ctx, instances, content, modpacks, sources, packlink, templates) {
    this.ctx = ctx;
    this.instances = instances;
    this.content = content;
    this.modpacks = modpacks;
    this.sources = sources;
    this.packlink = packlink;
    this.templates = templates;
  }

  // ---- finding the pack a template came from (no network) -----------------------------------

  /**
   * Packs the instance's template may have come from: [{ source, projectId, versionId, name, versionName, via, instanceName }].
   * A template made since v0.2.7 says so itself (`sourcePack`); an older one is matched by name to a linked instance with the same
   * Minecraft version and loader type. Empty when there is nothing to convert.
   */
  async candidates(instId) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst) || hasSecondPack(inst) || !inst.template?.id) return [];
    const idx = await this.instances.readIndex(instId);
    if (!Object.entries(idx.files).some(([rel, e]) => layerOf(e) === 'mine' && e.fromTemplate && contentType(rel))) return [];
    const t = this.templates ? await this.templates.get(inst.template.id).catch(() => null) : null;
    const want = matchKey(t?.name || inst.template.name || '');
    const out = [];
    const add = (c) => {
      if (sameRef(c, inst.pack) || !['modrinth', 'curseforge'].includes(c.source) || c.projectId == null || c.versionId == null) return;
      if (out.some((o) => sameRef(o, c) && String(o.versionId) === String(c.versionId))) return;
      out.push({ ...c, projectId: String(c.projectId), versionId: String(c.versionId) });
    };
    if (t?.sourcePack) add({ ...t.sourcePack, via: 'template', instanceName: null });
    for (const o of await this.instances.list()) {
      if (o.id === inst.id || !isLinkedPack(o) || o.mcVersion !== inst.mcVersion || o.loader?.type !== inst.loader?.type) continue;
      if (!want || (matchKey(o.pack.name || '') !== want && matchKey(o.name || '') !== want)) continue;
      add({ source: o.pack.source, projectId: o.pack.projectId, versionId: o.pack.versionId, name: o.pack.name, versionName: o.pack.versionName || null, url: o.pack.url || null, via: 'instance', instanceName: o.name });
    }
    return out;
  }

  /** The pack's versions for the same Minecraft version and loader type as the instance, newest first (for picking another one). */
  async versions(instId, ref) {
    const inst = await this.instances.get(instId);
    const list = await this.sources[ref.source].versions(ref.projectId, {});
    return list
      .filter((v) => fit.fits(fit.ofInstance(inst), fit.ofVersion(v)))
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .map((v) => ({ id: String(v.id), versionNumber: v.versionNumber, date: v.date, releaseType: v.releaseType }));
  }

  /**
   * The file list of a pack version: from the record of an instance already linked to that exact version (no download),
   * else from the pack's zip (downloaded into the cache once). Returns { m, pack }.
   */
  async manifestOf(ref) {
    for (const o of await this.instances.list()) {
      if (!isLinkedPack(o) || !sameRef(o.pack, ref) || String(o.pack.versionId) !== String(ref.versionId)) continue;
      const rec = await this.packlink.storedRecord(o).catch(() => null);
      if (rec) return { m: rec, pack: { source: o.pack.source, projectId: String(o.pack.projectId), versionId: String(o.pack.versionId), name: o.pack.name, versionName: o.pack.versionName || rec.versionName || null, url: o.pack.url || null, icon: webIcon(o.pack.icon) || webIcon(o.icon) } };
    }
    const m = await this.packlink.manifestFor({ source: ref.source, projectId: ref.projectId, versionId: ref.versionId });
    return { m, pack: { source: ref.source, projectId: String(ref.projectId), versionId: String(m.version?.id ?? ref.versionId), name: m.project?.title || ref.name || m.name, versionName: m.version?.versionNumber || m.versionName || null, url: m.project?.url || null, icon: webIcon(m.project?.icon) } };
  }

  /** Why a pack made for `made` (see fit.js) can't be the second pack: another Minecraft version or loader type. Else null. */
  convertRefusal(inst, name, made) {
    if (fit.fits(fit.ofInstance(inst), made)) return null;
    return `${fit.cantRun(fit.shortName(inst.pack.name), fit.ofInstance(inst), fit.shortName(name), made)} A second pack has to match the main pack's Minecraft version and loader.`;
  }

  mismatch(inst, m, pack) { return this.convertRefusal(inst, pack.name, fit.ofManifest(m)); }

  /**
   * convertRefusal going by the site's listing alone, so nothing has to be downloaded to say no: { blocked, pack } or null
   * (it fits, or the listing can't say: the pack's own file list is checked once it is read).
   */
  async convertClash(instId, ref) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst) || hasSecondPack(inst) || sameRef(ref, inst.pack)) return null;
    const l = await this.modpacks.listing(ref).catch(() => null);
    const name = l?.name || ref.name;
    const blocked = l && this.convertRefusal(inst, name, l.made);
    return blocked ? { blocked, pack: { source: ref.source, projectId: String(ref.projectId), versionId: l.versionId, name, versionName: l.versionName } } : null;
  }

  // ---- converting a template layer -----------------------------------------------------------

  /**
   * Pure: which files a conversion moves. Template files that are byte for byte one the pack ships move, and so does the only copy
   * of a mod both packs ship when it is byte for byte this pack's newer file (`newer`: their rels, see adoptable). Everything
   * else stays.
   */
  conversionPlan(entries, m, newer = new Set()) {
    const files = m.files.filter((f) => f.type);
    const bySha = new Map();
    for (const f of files) if (f.sha1 && !bySha.has(sha(f.sha1))) bySha.set(sha(f.sha1), f);
    const keys = new Set(files.map(fileKey));
    const stems = new Set(files.map((f) => fileStem(f.rel)));
    const mainShas = new Set(Object.values(entries).filter((e) => layerOf(e) === 'pack' && e.sha1).map((e) => sha(e.sha1)));
    const used = new Set();
    const moves = [];
    const stays = [];
    let yours = 0;
    for (const [rel, e] of Object.entries(entries)) {
      if (!contentType(rel)) continue;
      if (newer.has(rel)) {
        const own = bySha.get(sha(e.sha1));
        if (own && !used.has(own)) { used.add(own); moves.push({ rel, title: titleOf(e, rel), packFile: packFileOf(own) }); }
        continue;
      }
      if (layerOf(e) !== 'mine') continue;
      if (!e.fromTemplate) { yours++; continue; }
      const f = e.sha1 && bySha.get(sha(e.sha1));
      if (f && !used.has(f)) { used.add(f); moves.push({ rel, title: titleOf(e, rel), packFile: packFileOf(f) }); continue; }
      const similar = (e.projectId != null && e.source && keys.has(`${e.source}:${e.projectId}`)) || stems.has(fileStem(rel));
      stays.push({ rel, title: titleOf(e, rel), why: f ? 'second copy' : similar ? 'other version' : 'not in pack' });
    }
    const left = files.filter((f) => !used.has(f));
    const mainHas = left.filter((f) => f.sha1 && mainShas.has(sha(f.sha1))).length;
    return { moves, stays, yours, mainHas, missing: left.length - mainHas };
  }

  /** Files here that are `m`'s newer copy of a mod the main pack ships too (see adoptable): their rels. */
  async newerThanMain(inst, entries, m) {
    const mainFiles = this.packlink.mainFilesOf(entries, await this.packlink.storedRecord(inst).catch(() => null));
    const info = await this.packlink.versionInfo(sharedPairs(mainFiles, m.files), { inst });
    return new Set(adoptable(entries, mainFiles, m.files, info).map(([rel]) => rel));
  }

  /** What the conversion window shows for linking `ref` as the second pack. Reads; writes nothing to the instance. */
  async convertPreview(instId, ref) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) throw new Error('This instance is not linked to a modpack.');
    if (hasSecondPack(inst)) throw new Error(`${inst.name} already follows a second modpack.`);
    if (sameRef(ref, inst.pack)) throw new Error(`${inst.pack.name} is already the main pack.`);
    const early = await this.convertClash(instId, ref);
    if (early) return { early: true, ...early, moves: [], stays: [], yours: 0, mainHas: 0, missing: 0 };
    const { m, pack } = await this.manifestOf(ref);
    const entries = await this.packlink.freshEntries(instId);
    const plan = this.conversionPlan(entries, m, await this.newerThanMain(inst, entries, m));
    return {
      pack, mcVersion: m.mcVersion, loader: m.loader || null, blocked: this.mismatch(inst, m, pack),
      moves: plan.moves.map(({ rel, title }) => ({ rel, title })), stays: plan.stays, yours: plan.yours, mainHas: plan.mainHas, missing: plan.missing,
      loaderPick: pickLoader(inst.loader, m.loader, { mainName: inst.pack.name, secondName: pack.name }),
      fromRecord: Boolean(m.fromRecord),
    };
  }

  /**
   * Links `ref` as the second pack: saves its record, stores inst.pack2 and moves the exact matches into its layer.
   * `expectMoves` (from the review) must still be right, or nothing is written.
   */
  async convert(instId, ref, { expectMoves = null } = {}) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) throw new Error('This instance is not linked to a modpack.');
    if (hasSecondPack(inst)) throw new Error(`${inst.name} already follows a second modpack.`);
    if (sameRef(ref, inst.pack)) throw new Error(`${inst.pack.name} is already the main pack.`);
    const early = await this.convertClash(instId, ref);
    if (early) throw new Error(early.blocked);
    const { m, pack } = await this.manifestOf(ref);
    const blocked = this.mismatch(inst, m, pack);
    if (blocked) throw new Error(blocked);
    const entries = await this.packlink.freshEntries(instId);
    const plan = this.conversionPlan(entries, m, await this.newerThanMain(inst, entries, m));
    if (expectMoves != null && Number(expectMoves) !== plan.moves.length) throw new Error('The files changed since the review. Nothing was changed. Open it again.');
    const pack2 = { ...pack, mcVersion: m.mcVersion, loader: m.loader || null, mainLoader: inst.loader || null, linkedAt: Date.now() };
    await this.instances.update(instId, { pack2 });
    await this.packlink.saveRecord(instId, pack2, m, 'pack2');
    await this.instances.withIndex(instId, (idx) => {
      for (const mv of plan.moves) {
        const e = idx.files[mv.rel];
        if (!e || layerOf(e) === 'pack2') continue;
        if (layerOf(e) === 'pack') e.fromPack = false;
        e.fromPack2 = true; // fromTemplate stays: unlinking puts the file back exactly as it was
        e.packFile = mv.packFile;
        delete e.packChanged;
      }
      idx.packLabels2 = { versionId: String(pack2.versionId), at: Date.now() };
    });
    return { moved: plan.moves.length, stayed: plan.stays.length, missing: plan.missing };
  }

  // ---- what the page shows ------------------------------------------------------------------

  /** The main pack's loader build: from its record, else what the instance had when the second pack was linked. */
  async mainLoader(inst) {
    const rec = await this.packlink.storedRecord(inst).catch(() => null);
    return rec?.loader || inst.pack2?.mainLoader || inst.loader || null;
  }

  /** For the Settings tab and the Content list. null without a second pack. Never uses the network. */
  async summary(instId) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) return null;
    const idx = await this.instances.readIndex(instId);
    const owned = Object.entries(idx.files).filter(([rel, e]) => layerOf(e) === 'pack2' && contentType(rel)).length;
    const main = await this.mainLoader(inst);
    const pick = pickLoader(main, inst.pack2.loader, { mainName: inst.pack.name, secondName: inst.pack2.name });
    const rec = await this.packlink.storedRecord(inst, 'pack2');
    const missing = rec ? await this.missingPlan(inst, await this.packlink.freshEntries(instId), rec, { cacheOnly: true }) : null;
    return {
      pack2: inst.pack2, owned,
      missing: missing ? missing.add.length + missing.configs.length : null,
      missingFiles: missing ? missing.add.length : null,
      missingConfigs: missing ? missing.configs.length : null,
      newerCopies: missing ? missing.shared.bring.length : null,
      loader: { used: inst.loader, main, second: inst.pack2.loader || null, pick, pending: !sameLoader(pick.loader, inst.loader) },
    };
  }

  // ---- adding the second pack's missing files ---------------------------------------------------

  /**
   * Pure-ish (reads which config files are on disk): what "Add missing files" would do.
   *   add         the second pack's mods / resource packs / shaders that aren't here, with nothing else in their place
   *   configs     the second pack's config files that aren't here and that the main pack doesn't ship
   *   mainCovers  the main pack ships that mod (or file) itself, in the same or a newer copy: the main pack's is used
   *   shared      what it takes for the mods both ship to be here in the newer copy (see sharedPlan)
   *   yoursKept   you have another version of it: yours stays
   *   keptConfigs config files already here (never overwritten) · mainConfigs: the main pack's version is used
   */
  async missingPlan(inst, entries, rec, { cacheOnly = false } = {}) {
    const mainRec = await this.packlink.storedRecord(inst).catch(() => null);
    const mainFilesList = this.packlink.mainFilesOf(entries, mainRec);
    const info = await this.packlink.versionInfo(sharedPairs(mainFilesList, rec.files), { cacheOnly, soft: cacheOnly, inst });
    const shared = sharedPlan(entries, mainFilesList, rec.files, info);
    const newer = new Set(shared.bring.filter((b) => b.layer === 'pack2').map((b) => b.key));
    const mainEntries = Object.entries(entries).filter(([, e]) => layerOf(e) === 'pack');
    const mainFiles = [...(mainRec?.files || []).filter((f) => f.type), ...mainEntries.map(([rel, e]) => ({ rel, source: e.source, projectId: e.projectId }))];
    const mainKeys = new Set(mainFiles.map(fileKey));
    const mainStems = new Set(mainFiles.map((f) => fileStem(f.rel)));
    const mainRels = new Set(mainFiles.map((f) => f.rel));
    const present = new Set(Object.values(entries).filter((e) => e.sha1).map((e) => sha(e.sha1)));
    const others = Object.entries(entries).filter(([rel, e]) => layerOf(e) !== 'pack' && contentType(rel));
    const otherBy = new Map();
    for (const [rel, e] of others) {
      if (e.projectId != null && e.source) otherBy.set(`${e.source}:${e.projectId}`, [rel, e]);
      otherBy.set(`stem:${fileStem(rel)}`, [rel, e]);
    }
    const add = [];
    const mainCovers = [];
    const yoursKept = [];
    for (const f of rec.files.filter((x) => x.type)) {
      if (f.sha1 && present.has(sha(f.sha1))) continue; // already here (in some layer)
      const title = f.title || prettyName(f.rel);
      if (newer.has(projectKey(f))) continue; // listed with the newer copies
      if (mainRels.has(f.rel) || mainKeys.has(fileKey(f)) || mainStems.has(fileStem(f.rel))) {
        // A mod both ship in different versions is listed once, in the shared rows.
        if (!shared.rows.some((r) => r.key === projectKey(f))) mainCovers.push(title);
        continue;
      }
      const other = otherBy.get(fileKey(f)) || otherBy.get(`stem:${fileStem(f.rel)}`);
      if (other) {
        yoursKept.push({ key: fileKey(f), title, yours: titleOf(other[1], other[0]), layer: layerOf(other[1]), yourVersion: other[1].versionName || other[1].meta?.version || fileVersion(other[0]), packVersion: f.versionName || fileVersion(f.rel) });
        continue;
      }
      add.push(f);
    }
    const mainConfigs = new Set((mainRec?.config || []).map((c) => c.rel));
    const configs = [];
    let keptConfigs = 0;
    let mainConfigCount = 0;
    const gameDir = this.instances.gameDir(inst.id);
    for (const c of rec.config) {
      if (mainConfigs.has(c.rel)) { mainConfigCount++; continue; }
      let p;
      try { p = safeJoin(gameDir, c.rel); } catch { continue; }
      if (await exists(p)) keptConfigs++;
      else configs.push(c);
    }
    return { add, configs, mainCovers, yoursKept, keptConfigs, mainConfigs: mainConfigCount, shared, info, mainFiles: mainFilesList };
  }

  /**
   * The instance's files for a review or change of the second pack: its own newer copies of shared mods are put in its layer
   * first (adoptedEntries: labels only). `secondFiles`: what its installed version ships.
   */
  async entriesFor(inst, secondFiles) {
    if (!secondFiles?.length) return this.packlink.freshEntries(inst.id);
    const mainRec = await this.packlink.storedRecord(inst).catch(() => null);
    const entries = await this.packlink.freshEntries(inst.id);
    const mainFiles = this.packlink.mainFilesOf(entries, mainRec);
    const info = await this.packlink.versionInfo(sharedPairs(mainFiles, secondFiles), { inst });
    return this.packlink.adoptedEntries(inst.id, mainFiles, secondFiles, info);
  }

  /** The second pack's record; read from its zip (and kept) when there is none yet. */
  async record(inst) {
    const rec = await this.packlink.storedRecord(inst, 'pack2');
    if (rec) return rec;
    const m = await this.packlink.manifestFor(inst.pack2);
    await this.packlink.saveRecord(inst.id, inst.pack2, m, 'pack2');
    return this.packlink.storedRecord(await this.instances.get(inst.id), 'pack2');
  }

  /** The review for "Add missing files". Writes nothing to the instance. */
  async missingPreview(instId) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) throw new Error('This instance has no second modpack.');
    const rec = await this.record(inst);
    const entries = await this.entriesFor(inst, rec.files);
    const plan = await this.missingPlan(inst, entries, rec);
    const main = await this.mainLoader(inst);
    const pick = pickLoader(main, inst.pack2.loader, { mainName: inst.pack.name, secondName: inst.pack2.name });
    return {
      pack2: { name: inst.pack2.name, versionName: inst.pack2.versionName || null },
      add: plan.add.map((f) => ({ rel: f.rel, title: f.title || prettyName(f.rel), type: f.type, size: f.size || null, blocked: Boolean(f.blocked), fromZip: Boolean(f.override) })),
      configs: plan.configs.map((c) => c.rel).sort(),
      mainCovers: plan.mainCovers.sort(), yoursKept: plan.yoursKept, keptConfigs: plan.keptConfigs, mainConfigs: plan.mainConfigs,
      shared: this.packlink.sharedRows(plan.shared.rows, entries), newer: plan.shared.bring.length,
      bytes: [...plan.add, ...plan.shared.bring.map((b) => b.file)].reduce((n, f) => n + (Number(f.size) || 0), 0),
      needsPackFile: plan.add.some((f) => f.override) || plan.configs.length > 0,
      loader: sameLoader(pick.loader, inst.loader) ? null : { from: inst.loader, to: pick.loader, reason: pick.reason },
    };
  }

  /**
   * Adds what missingPreview listed (`expect` = { add, configs, newer } counts from the review: if they changed, nothing happens).
   * Newer copies of mods the main pack ships replace the main pack's here.
   * A backup comes first (one Undo). Files go into the second pack's layer; blocked CurseForge files come back in `blocked`
   * for the manual-download flow, failed downloads are kept for Retry.
   */
  async addMissing(instId, { expect = null, report = () => {} } = {}) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) throw new Error('This instance has no second modpack.');
    const rec = await this.record(inst);
    const plan = await this.missingPlan(inst, await this.entriesFor(inst, rec.files), rec);
    if (expect && (Number(expect.add) !== plan.add.length || Number(expect.configs) !== plan.configs.length || (expect.newer != null && Number(expect.newer) !== plan.shared.bring.length))) {
      throw new Error('What is missing changed since the review. Nothing was changed. Open it again.');
    }
    const pack2 = inst.pack2;
    // The pack's own zip first (its override files and configs come from it): if only the user can download it, nothing is backed up yet.
    let zipOf = null;
    if (plan.add.some((f) => f.override) || plan.configs.length) {
      report(0.01, `Reading ${pack2.name}`);
      const m = await this.packlink.manifestFor(pack2);
      const zip = new AdmZip(m.archive);
      const entry = new Map([...m.files, ...m.config].filter((x) => x.entry).map((x) => [x.rel, x.entry]));
      zipOf = (rel) => { const e = entry.get(rel); return e ? zip.getEntry(e)?.getData() : null; };
    }
    report(0.02, 'Backing up');
    const backup = await this.packlink.backup(instId, { action: 'add-missing', layer: 'pack2', packName: pack2.name, from: pack2.versionName, to: pack2.versionName, versionId: pack2.versionId }, { overrides: plan.configs.map((c) => c.rel) });
    const gameDir = this.instances.gameDir(instId);
    const blocked = plan.add.filter((f) => f.blocked);
    const fromZip = plan.add.filter((f) => !f.blocked && f.override);
    const downloads = plan.add.filter((f) => !f.blocked && !f.override);
    const warnings = [];
    const errors = await this.modpacks.downloadAll(downloads,
      (f) => this.modpacks.fetchFirst(f.urls, safeJoin(gameDir, f.rel), { sha1: f.sha1, sha512: f.sha512, size: f.size }),
      (done, total) => report(0.05 + 0.8 * (done / Math.max(1, total)), `Downloading ${pack2.name} files ${done}/${total}`));
    const failed = new Set(errors.map((e) => e.item));
    const written = [];
    for (const f of fromZip) {
      const data = zipOf?.(f.rel);
      if (!data) { warnings.push(`${prettyName(f.rel)} isn't in ${pack2.name}'s file any more.`); continue; }
      const dest = safeJoin(gameDir, f.rel);
      await ensureDir(path.dirname(dest));
      await fsp.rm(dest, { force: true });
      await fsp.writeFile(dest, data);
      written.push(f);
    }
    report(0.88, 'Adding config files');
    let configs = 0;
    for (const c of plan.configs) {
      const data = zipOf?.(c.rel);
      if (!data) continue;
      const dest = safeJoin(gameDir, c.rel);
      if (await exists(dest)) continue; // never overwritten
      await ensureDir(path.dirname(dest));
      await fsp.writeFile(dest, data);
      configs++;
    }
    report(0.92, `Adding to the ${pack2.name} layer`);
    const done = [...downloads.filter((f) => !failed.has(f)), ...written];
    await this.instances.withIndex(instId, async (idx) => {
      for (const f of done) idx.files[f.rel] = await this.packlink.layerEntry(idx.files[f.rel], f, safeJoin(gameDir, f.rel), 'pack2');
      idx.packLabels2 = { versionId: String(pack2.versionId), at: Date.now() };
    });
    await this.modpacks.recordFailures(instId, errors.map(({ item: f, error }) => this.packlink.failureRecord(f, error)), 'pack2');
    const settled = await this.packlink.settle(instId, sharedPlan(await this.packlink.freshEntries(instId), plan.mainFiles, rec.files, plan.info), { report: (p, msg) => report(0.93, msg) });
    // The newer loader build of the two packs (same Minecraft version and loader type).
    const pick = pickLoader(await this.mainLoader(inst), pack2.loader, { mainName: inst.pack.name, secondName: pack2.name });
    const loaderChanged = !sameLoader(pick.loader, inst.loader);
    if (loaderChanged) await this.instances.update(instId, { loader: pick.loader });
    const blockedOut = [...await this.packlink.blockedItems(gameDir, blocked, warnings, 'pack2'), ...settled.blocked];
    report(1, blockedOut.length ? `${blockedOut.length} files need a manual download` : 'Done');
    return { backup, added: done.map((f) => f.rel), switched: settled.switched, configs, loader: loaderChanged ? pick.loader : null, warnings: [...warnings, ...settled.warnings], failed: await this.modpacks.failedDownloads(instId), blocked: blockedOut };
  }

  // ---- the second pack's own version changes (v0.2.8) ---------------------------------------------

  /** Newest release of the second pack that fits the instance's Minecraft version and loader (it can't change those), if it is
   *  newer than the installed one (by date, like the main pack's check). */
  async checkUpdate(instId, sources = this.sources) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) return null;
    const p2 = inst.pack2;
    const latest = fit.newestUpdate(await sources[p2.source].versions(p2.projectId, {}), p2.versionId, fit.ofInstance(inst));
    if (!latest) return null;
    return { versionId: String(latest.id), versionName: latest.versionNumber, date: latest.date, releaseType: latest.releaseType, gameVersions: latest.gameVersions || [], loaders: latest.loaders || [] };
  }

  /** The second pack's versions, newest first, for its Change version window (all of them: the review says why one can't be used). */
  async versionList(instId) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) return [];
    const p2 = inst.pack2;
    const list = await this.sources[p2.source].versions(p2.projectId, {});
    return list.sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 100)
      .map((v) => {
        const made = fit.ofVersion(v);
        const otherGame = Boolean(made.mcVersions.length) && !made.mcVersions.includes(inst.mcVersion);
        const otherLoader = fit.fits(fit.ofInstance(inst), { loaders: made.loaders, mcVersions: [] }) ? null : made.loaders.map(fit.loaderName).join(' / ');
        return { id: String(v.id), versionNumber: v.versionNumber, date: v.date, releaseType: v.releaseType, gameVersions: v.gameVersions, current: String(v.id) === String(p2.versionId), otherGame, ...(otherLoader ? { otherLoader } : {}) };
      });
  }

  /** Why the second pack can't move to a version made for `made`: it never changes the instance's Minecraft version or loader type. */
  secondRefusal(inst, versionName, made) {
    const here = fit.ofInstance(inst);
    if (fit.fits(here, made)) return null;
    const main = fit.shortName(inst.pack.name);
    const two = fit.shortName(inst.pack2.name);
    return `${fit.cantRun(main, here, `${two} ${versionName || ''}`.trim(), made)} The second pack can't change those: pick a version of ${two} for ${fit.setup(here)}, or wait until ${main} moves on.`;
  }

  /** Why a second-pack version can't be used here, or null. `next`: its file list. */
  versionBlocked(inst, next) { return this.secondRefusal(inst, next.version?.versionNumber, fit.ofManifest(next)); }

  /** Why the main pack can't move to a version made for `made` as part of "Update both": the second pack has to stay where the instance is. */
  mainRefusal(inst, versionName, made) {
    const here = fit.ofInstance(inst);
    if (fit.fits(here, made)) return null;
    const two = fit.shortName(inst.pack2.name);
    return `${fit.cantRun(two, here, `${fit.shortName(inst.pack.name)} ${versionName || ''}`.trim(), made)} ${two} has to stay on ${fit.setup(here)}.`;
  }

  /** What the site lists for a version of the main ('pack') or second pack: { to: { versionId, versionName }, blocked } or null when it can't say. */
  async listed(inst, layer, versionId) {
    const p = layer === 'pack2' ? inst.pack2 : inst.pack;
    const l = await this.modpacks.listing({ source: p.source, projectId: p.projectId, versionId }).catch(() => null);
    if (!l) return null;
    const blocked = layer === 'pack2' ? this.secondRefusal(inst, l.versionName, l.made) : this.mainRefusal(inst, l.versionName, l.made);
    return { to: { versionId: String(versionId), versionName: l.versionName }, blocked };
  }

  /** The second pack's new version, going by the listing alone: { blocked, to } or null (it fits, or the listing can't say). */
  async updateClash(instId, versionId) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst) || String(versionId) === String(inst.pack2.versionId)) return null;
    const l = await this.listed(inst, 'pack2', versionId);
    return l?.blocked ? l : null;
  }

  /** "Update both", going by the listings alone: what bothPreview returns when one of them already can't be (nothing is downloaded), else null. */
  async bothClash(instId, mainVersionId, secondVersionId) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst) || String(mainVersionId) === String(inst.pack.versionId)) return null;
    const [a, b] = await Promise.all([this.listed(inst, 'pack', mainVersionId), this.listed(inst, 'pack2', secondVersionId)]);
    if (!a?.blocked && !b?.blocked) return null;
    return {
      both: true, early: true,
      packs: { main: { name: inst.pack.name, versionName: inst.pack.versionName || null }, second: { name: inst.pack2.name, versionName: inst.pack2.versionName || null } },
      main: { to: a?.to || { versionId: String(mainVersionId), versionName: null } },
      second: { to: b?.to || { versionId: String(secondVersionId), versionName: null } },
      blocked: { main: a?.blocked || null, second: b?.blocked || null },
      alone: { main: a?.blocked ? null : String(mainVersionId), second: b?.blocked ? null : String(secondVersionId) },
    };
  }

  /**
   * Pure-ish (reads nothing but its arguments): what moving the second pack to `next` does to its own layer.
   *   keep        [rel, packFile] its files the new version ships byte for byte (they stay, with the new version's pack file)
   *   add         the new version's mods / resource packs / shaders to put in (nothing else is in their place)
   *   remove      its files the new version no longer ships exactly (old versions, dropped mods, files you changed)
   *   mainCovers  the main pack ships it and its copy is used, nothing is added. Not the mods both packs ship in different
   *               versions: those are sharedPlan's rows, and each mod is listed once.
   *   newer       the main pack ships it, but this version's copy is newer and replaces the main pack's (sharedPlan does that)
   *   yoursKept   you have it (or another version of it) yourself: yours stays, nothing is added
   *               ({ key, title, yours, yourVersion, packVersion })
   *   notAdded    files the installed version ships too but that were never added here: they stay out, as before
   *               ("Add missing files" is its own step with its own review). Only known with the installed version's list (`cur`).
   */
  updatePlan(entries, next, mainRec, cur = null, info = new Map()) {
    const pairs = sharedPairs(this.packlink.mainFilesOf(entries, mainRec), next.files);
    const wins = secondWins(pairs, info);
    const inLayer = new Set(Object.values(entries).filter((e) => layerOf(e) === 'pack2').map(entryKey).filter(Boolean));
    // A copy you added or changed yourself is left alone, however new this version's is.
    const yourOwn = (k) => {
      const known = [pairs.get(k).main.sha1, pairs.get(k).second.sha1].filter(Boolean).map(sha);
      return Object.values(entries).some((e) => entryKey(e) === k && layerOf(e) !== 'pack2' && !(e.sha1 && known.includes(sha(e.sha1))));
    };
    const mainEntries = Object.entries(entries).filter(([, e]) => layerOf(e) === 'pack');
    const mainFiles = [...(mainRec?.files || []).filter((f) => f.type), ...mainEntries.map(([rel, e]) => ({ rel, source: e.source, projectId: e.projectId }))];
    const mainKeys = new Set(mainFiles.map(fileKey));
    const mainStems = new Set(mainFiles.map((f) => fileStem(f.rel)));
    const mainRels = new Set(mainFiles.map((f) => f.rel));
    const layer = Object.entries(entries).filter(([rel, e]) => layerOf(e) === 'pack2' && contentType(rel));
    const layerBySha = new Map();
    for (const [rel, e] of layer) if (e.sha1 && !layerBySha.has(sha(e.sha1))) layerBySha.set(sha(e.sha1), rel);
    const mine = Object.entries(entries).filter(([rel, e]) => layerOf(e) === 'mine' && contentType(rel));
    const mineBy = new Map();
    for (const [rel, e] of mine) {
      if (e.sha1) mineBy.set(`sha:${sha(e.sha1)}`, [rel, e]);
      if (e.projectId != null && e.source) mineBy.set(`${e.source}:${e.projectId}`, [rel, e]);
      mineBy.set(`stem:${fileStem(rel)}`, [rel, e]);
    }
    // Which files of the installed version are here in the layer: a newer version of one of those is an update; a newer version of
    // one that was never added is not added now either.
    const old = (cur?.files || []).filter((x) => x.type);
    const oldKeys = new Set([...old.map(fileKey), ...old.map((o) => `stem:${fileStem(o.rel)}`)]);
    const hereKeys = new Set();
    for (const o of old) if (o.sha1 && layerBySha.has(sha(o.sha1))) { hereKeys.add(fileKey(o)); hereKeys.add(`stem:${fileStem(o.rel)}`); }
    const keep = [];
    const kept = new Set();
    const add = [];
    const mainCovers = [];
    const yoursKept = [];
    const notAdded = [];
    const newer = [];
    for (const f of next.files.filter((x) => x.type)) {
      const title = f.title || prettyName(f.rel);
      const own = f.sha1 && layerBySha.get(sha(f.sha1));
      if (own && !kept.has(own)) { kept.add(own); keep.push([own, packFileOf(f)]); continue; }
      if (mainRels.has(f.rel) || mainKeys.has(fileKey(f)) || mainStems.has(fileStem(f.rel))) {
        const k = projectKey(f);
        // (A mod both ship in different versions isn't listed here: the shared rows say which copy is used.)
        if (!wins.has(k) || yourOwn(k)) { if (!pairs.has(k) || sameFile(pairs.get(k))) mainCovers.push(title); }
        else if (inLayer.has(k)) add.push(f); // its own copy was in use: an ordinary update of it
        else newer.push(title);
        continue;
      }
      const other = (f.sha1 && mineBy.get(`sha:${sha(f.sha1)}`)) || mineBy.get(fileKey(f)) || mineBy.get(`stem:${fileStem(f.rel)}`);
      if (other) {
        yoursKept.push({ key: fileKey(f), title, yours: titleOf(other[1], other[0]), yourVersion: other[1].versionName || other[1].meta?.version || fileVersion(other[0]), packVersion: f.versionName || fileVersion(f.rel) });
        continue;
      }
      const k = [fileKey(f), `stem:${fileStem(f.rel)}`];
      if (cur && k.some((x) => oldKeys.has(x)) && !k.some((x) => hereKeys.has(x))) { notAdded.push(title); continue; }
      add.push(f);
    }
    const remove = layer.map(([rel]) => rel).filter((rel) => !kept.has(rel));
    return { keep, add, remove, mainCovers, yoursKept, notAdded, newer, lost: new Set(remove.map((rel) => entryKey(entries[rel])).filter(Boolean)) };
  }

  /** The second pack's installed version, exactly: its record, else its zip. `missing` says why neither could be read. */
  async currentManifest(inst) {
    const rec = await this.packlink.storedRecord(inst, 'pack2');
    if (rec) return { cur: rec, missing: null };
    try {
      return { cur: await this.packlink.manifestFor(inst.pack2), missing: null };
    } catch (e) {
      return { cur: null, missing: { noFile: e.code === 'PACK_BLOCKED', fileName: e.blockedPack?.fileName || null, pageUrl: e.blockedPack?.pageUrl || null, why: describeError(e), retryable: isRetryable(e) } };
    }
  }

  /** Config files (and other non-content files) of a version, without the ones the main pack ships: the main pack's win. */
  ownConfig(m, mainRec) {
    const main = new Set((mainRec?.config || []).map((c) => c.rel));
    return { ...m, config: m.config.filter((c) => !main.has(c.rel)) };
  }

  /** The review for moving the second pack to `versionId`. Writes nothing to the instance. Same shape as the main pack's review. */
  async updatePreview(instId, versionId, { mainNext = null } = {}) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) throw new Error('This instance has no second modpack.');
    const p2 = inst.pack2;
    if (String(versionId) === String(p2.versionId)) throw new Error(`${p2.name} ${p2.versionName || ''} is the version you have.`.replace(/ {2,}/g, ' '));
    const early = mainNext ? null : await this.updateClash(instId, versionId);
    if (early) return { early: true, layer: 'pack2', ...early };
    const [{ cur, missing }, next, mainNow] = await Promise.all([this.currentManifest(inst), this.packlink.manifestFor(p2, versionId), mainNext ? null : this.packlink.storedRecord(inst).catch(() => null)]);
    // With "Update both" the main pack's new version is what the second pack is worked out against.
    const mainRec = mainNext || mainNow;
    // (With "Update both" the main pack's review has just sorted the files, against its installed version.)
    const now = mainNext ? await this.packlink.freshEntries(instId) : await this.entriesFor(inst, cur?.files.filter((f) => f.type));
    const mainFiles = this.packlink.mainFilesOf(now, mainRec);
    const info = await this.packlink.versionInfo(sharedPairs(mainFiles, next.files), { inst });
    const { entries, mainTakes } = this.projected(now, mainNext, next, info);
    const plan = this.updatePlan(entries, next, mainRec, cur, info);
    // Mods both packs ship, as they will be once the second pack's own changes are made.
    const after = Object.fromEntries(Object.entries(entries).filter(([rel]) => !plan.remove.includes(rel)));
    for (const f of plan.add) after[after[f.rel] ? f.rel.replace('/', '/~') : f.rel] = virtualEntry(f, 'pack2');
    const shared = sharedPlan(after, mainFiles, next.files, info, { lost: plan.lost });
    // Rows of its own changes that aren't used because the main pack's copy is the newer one say so.
    const mainNewer = new Map(shared.rows.filter((r) => r.use === 'pack' && r.state !== 'changed').map((r) => [r.key, r.usedVersion]));
    const layer = Object.entries(entries).filter(([rel, e]) => layerOf(e) === 'pack2' && contentType(rel));
    const from = cur || { files: layer.map(([rel, e]) => ({ rel, type: contentType(rel), sha1: e.sha1, source: e.source, projectId: e.projectId, versionId: e.versionId, title: e.title })), config: [] };
    const diff = comparePacks(from, next);
    await this.packlink.fillTitles([...diff.added, ...diff.removed, ...diff.updated], entries);
    const fromDate = cur?.date || cur?.version?.date || (await this.modpacks.lookupPack(p2.source, p2.projectId, p2.versionId).catch(() => null))?.version?.date || null;
    const keptDisabled = [];
    for (const t of Object.keys(TYPE_DIR)) {
      for (const it of await this.instances.listContent(instId, t)) if (layerOf(it) === 'pack2' && !it.enabled) keptDisabled.push(it.title);
    }
    // Rows that won't change anything here (your own copy stays, or the main pack's copy is the one used) aren't shown as
    // updates or additions: each is listed once, where it says which copy stays.
    const skip = new Set([...plan.yoursKept.map((y) => y.key), ...mainNewer.keys()]);
    const skipped = [...diff.added, ...diff.updated].filter((r) => skip.has(r.key)).length;
    const pick = pickLoader(mainNext ? mainNext.loader : await this.mainLoader(inst), next.loader, { mainName: inst.pack.name, secondName: p2.name });
    // A config file the installed version ships too that isn't here was never added (or you deleted it): it stays out.
    const config = await this.packlink.compareConfig(instId, cur ? this.ownConfig(cur, mainRec) : null, this.ownConfig(next, mainRec));
    return {
      layer: 'pack2',
      pack2: { name: p2.name, versionName: p2.versionName || null },
      from: { versionId: p2.versionId, versionName: p2.versionName, date: fromDate, mcVersion: inst.mcVersion, loader: inst.loader },
      to: { versionId: String(next.version.id), versionName: next.version.versionNumber, date: next.version.date, mcVersion: next.mcVersion, loader: next.loader, releaseType: next.version.releaseType },
      older: Boolean(fromDate && next.version.date && new Date(next.version.date) < new Date(fromDate)),
      blocked: this.versionBlocked(inst, next),
      ...diff,
      config: { ...config, restored: [] },
      notAddedConfigs: config.restored.length, notAdded: plan.notAdded.sort(),
      mainConfigs: next.config.length - this.ownConfig(next, mainRec).config.length,
      exact: Boolean(cur), missing,
      plan: { add: plan.add.length, remove: plan.remove.length, keep: plan.keep.length },
      blockedFiles: [...plan.add, ...shared.bring.map((b) => b.file)].filter((f) => f.blocked).map((f) => f.title || prettyName(f.rel)),
      shared: this.packlink.sharedRows(shared.rows, now),
      added: diff.added.filter((r) => !skip.has(r.key)), updated: diff.updated.filter((r) => !skip.has(r.key)), skipped,
      // main-pack mods this change brings back: the second pack's copy was in use and goes
      mainReturns: shared.bring.filter((b) => b.layer === 'pack').map((b) => b.file.title || prettyName(b.file.rel)).sort(),
      mainCovers: plan.mainCovers.sort(), yoursKept: plan.yoursKept,
      keptDisabled, mainTakes,
      loader: sameLoader(pick.loader, inst.loader) ? null : { from: inst.loader, to: pick.loader, reason: pick.reason },
      // the main pack's review fields, empty here: the second pack never removes your files
      covered: [], keptAdditions: Object.entries(entries).filter(([rel, e]) => layerOf(e) === 'mine' && contentType(rel)).length, replacedChanged: [], second: null, relabelled: 0,
    };
  }

  /**
   * Moves the second pack to `versionId`. Only its own layer changes: its files the new version doesn't ship exactly go, the new
   * ones come in (blocked CurseForge files to the manual-download flow, failed downloads to Retry), its config files are updated
   * the way the main pack's are (yours kept where the pack didn't change them), and the newer loader build of the two packs is used.
   * Refused for another Minecraft version or loader type. `exact` is what the review showed; `expect` its { add, remove } counts.
   */
  async applyVersion(instId, versionId, { exact, expect = null, backup: made = null, report = () => {} } = {}) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) throw new Error('This instance has no second modpack.');
    const p2 = inst.pack2;
    const early = made ? null : await this.updateClash(instId, versionId);
    if (early) throw new Error(`${early.blocked} Nothing was changed.`);
    const { cur, missing } = await this.currentManifest(inst);
    if (!cur && exact === true) throw new Error(`Junction can no longer read the ${p2.versionName || 'installed'} pack file of ${p2.name}, so it can't tell which config files to keep. Nothing was changed. Open the review again.`);
    if (!cur && exact === undefined && missing && !missing.noFile && missing.retryable) throw new Error(`Couldn't read ${p2.name} ${p2.versionName || ''}: ${missing.why} Nothing was changed. Try again in a minute.`);
    report(0.01, `Reading ${p2.name}`);
    const next = await this.packlink.manifestFor(p2, versionId);
    const blocked = this.versionBlocked(inst, next);
    if (blocked) throw new Error(`${blocked} Nothing was changed.`);
    const mainRec = await this.packlink.storedRecord(inst).catch(() => null);
    const entries = made ? await this.packlink.freshEntries(instId) : await this.entriesFor(inst, cur?.files.filter((f) => f.type));
    const mainFiles = this.packlink.mainFilesOf(entries, mainRec);
    const info = await this.packlink.versionInfo(sharedPairs(mainFiles, next.files), { inst });
    const plan = this.updatePlan(entries, next, mainRec, cur, info);
    if (expect && (Number(expect.add) !== plan.add.length || Number(expect.remove) !== plan.remove.length)) {
      throw new Error('The files changed since the review. Nothing was changed. Open it again.');
    }
    const cfg = await this.packlink.compareConfig(instId, cur ? this.ownConfig(cur, mainRec) : null, this.ownConfig(next, mainRec));
    const writeCfg = [...cfg.added, ...cfg.changed, ...cfg.replaced]; // never "restored": see updatePreview
    const zip = new AdmZip(next.archive);
    const entryOf = new Map([...next.files, ...next.config].filter((x) => x.entry).map((x) => [x.rel, x.entry]));
    const zipOf = (rel) => { const e = entryOf.get(rel); return e ? zip.getEntry(e)?.getData() : null; };

    report(0.03, made ? 'Updating' : 'Backing up');
    const backup = made || await this.packlink.backup(instId, { action: 'update', layer: 'pack2', packName: p2.name, from: p2.versionName, to: next.version.versionNumber, versionId: p2.versionId }, { overrides: writeCfg });
    const gameDir = this.instances.gameDir(instId);
    // Its files you had turned off stay off in the new version.
    const off = new Set();
    for (const t of Object.keys(TYPE_DIR)) {
      for (const it of await this.instances.listContent(instId, t)) {
        if (layerOf(it) !== 'pack2' || it.enabled) continue;
        const e = entries[it.file] || {};
        if (e.projectId != null && e.source) off.add(`${e.source}:${e.projectId}`);
        off.add(`stem:${fileStem(it.file)}`);
      }
    }
    report(0.05, `Removing ${p2.name} files it no longer ships`);
    await this.content.removeFiles(instId, plan.remove);
    const blockedFiles = plan.add.filter((f) => f.blocked);
    const fromZip = plan.add.filter((f) => !f.blocked && f.override);
    const downloads = plan.add.filter((f) => !f.blocked && !f.override);
    const warnings = [];
    const errors = await this.modpacks.downloadAll(downloads,
      (f) => this.modpacks.fetchFirst(f.urls, safeJoin(gameDir, f.rel), { sha1: f.sha1, sha512: f.sha512, size: f.size }),
      (done, total) => report(0.08 + 0.75 * (done / Math.max(1, total)), `Downloading ${p2.name} files ${done}/${total}`));
    const failed = new Set(errors.map((e) => e.item));
    const written = [];
    for (const f of fromZip) {
      const data = zipOf(f.rel);
      if (!data) { warnings.push(`${prettyName(f.rel)} isn't in ${p2.name}'s file.`); continue; }
      const dest = safeJoin(gameDir, f.rel);
      await ensureDir(path.dirname(dest));
      await fsp.rm(dest, { force: true });
      await fsp.writeFile(dest, data);
      written.push(f);
    }
    report(0.86, 'Updating config files');
    for (const rel of writeCfg) {
      const data = zipOf(rel);
      if (!data) continue;
      const dest = safeJoin(gameDir, rel);
      await ensureDir(path.dirname(dest));
      await fsp.writeFile(dest, data);
    }
    report(0.92, `Updating the ${p2.name} layer`);
    const pack2 = { ...p2, versionId: String(next.version.id), versionName: next.version.versionNumber || null, mcVersion: next.mcVersion, loader: next.loader || null };
    const done = [...downloads.filter((f) => !failed.has(f)), ...written];
    await this.instances.withIndex(instId, async (idx) => {
      for (const [rel, pf] of plan.keep) if (idx.files[rel]) { idx.files[rel].packFile = pf; delete idx.files[rel].packChanged; }
      for (const f of done) idx.files[f.rel] = await this.packlink.layerEntry(idx.files[f.rel], f, safeJoin(gameDir, f.rel), 'pack2');
      idx.packLabels2 = { versionId: pack2.versionId, at: Date.now() };
    });
    // Mods both packs ship. A new copy that isn't here yet (blocked, or the download failed) replaces the main pack's once it is.
    const coming = new Set([...blockedFiles, ...errors.map((e) => e.item)].map(projectKey).filter(Boolean));
    const shared = sharedPlan(await this.packlink.freshEntries(instId), mainFiles, next.files, info, { lost: plan.lost, coming });
    const replacesOf = (f) => shared.waiting.get(projectKey(f)) || [];
    await this.modpacks.recordFailures(instId, errors.map(({ item: f, error }) => this.packlink.failureRecord(f, error, replacesOf(f))), 'pack2');
    let keptOff = 0;
    for (const f of done) {
      const keys = [`stem:${fileStem(f.rel)}`, f.projectId != null && f.source ? `${f.source}:${f.projectId}` : null].filter(Boolean);
      if (keys.some((k) => off.has(k)) && (await exists(this.instances.contentPath(instId, f.rel, true)))) { await this.content.setEnabled(instId, f.rel, false); keptOff++; }
    }
    await this.instances.update(instId, { pack2 });
    await this.packlink.saveRecord(instId, pack2, next, 'pack2');
    const settled = await this.packlink.settle(instId, shared, { report: (p, msg) => report(0.95, msg) });
    // The newer loader build of the two packs (same Minecraft version and loader type).
    const pick = pickLoader(await this.mainLoader(inst), pack2.loader, { mainName: inst.pack.name, secondName: p2.name });
    const loaderChanged = !sameLoader(pick.loader, inst.loader);
    if (loaderChanged) await this.instances.update(instId, { loader: pick.loader });
    const blockedOut = [...await this.packlink.blockedItems(gameDir, blockedFiles, warnings, 'pack2', replacesOf), ...settled.blocked];
    report(1, blockedOut.length ? `${blockedOut.length} files need a manual download` : 'Done');
    return {
      backup, added: done.map((f) => f.rel), removed: plan.remove, kept: plan.keep.length, configs: writeCfg.length, keptOff, switched: settled.switched,
      loader: loaderChanged ? pick.loader : null, warnings: [...warnings, ...settled.warnings], failed: await this.modpacks.failedDownloads(instId), blocked: blockedOut,
    };
  }

  // ---- "Update both" (v0.2.9) -----------------------------------------------------------------------

  /**
   * The instance's files as they will be once the main pack is on `mainNext`: the main pack's layer replaced by its new files, and
   * without the second pack's files the main pack's copy wins over (`mainTakes`: they go). Where the second pack's new version
   * (`next`) has the newer copy, its file stays for its own step. Without `mainNext`, the files as they are.
   */
  projected(entries, mainNext, next = null, info = new Map()) {
    if (!mainNext) return { entries, mainTakes: [] };
    const wins = next ? secondWins(sharedPairs(mainNext.files, next.files), info) : new Set();
    const takes = new Set(additionsCoveredBy(entries, mainNext, new Set(), 'pack2').filter((rel) => !wins.has(entryKey(entries[rel]))));
    const out = Object.fromEntries(Object.entries(entries).filter(([rel, e]) => layerOf(e) !== 'pack' && !takes.has(rel)));
    const skip = next ? shadowedRels(out, mainNext.files, next.files, info) : new Set();
    for (const f of mainNext.files.filter((x) => x.type && !skip.has(x.rel))) out[out[f.rel] ? f.rel.replace('/', '/~') : f.rel] = virtualEntry(f, 'pack');
    return { entries: out, mainTakes: [...takes].map((rel) => titleOf(entries[rel], rel)).sort() };
  }

  /** Why the main pack's version `m` can't be part of "Update both" (it moves the instance to another Minecraft version or loader type), or null. */
  mainMoves(inst, m) { return this.mainRefusal(inst, m.version?.versionNumber, fit.ofManifest(m)); }

  /**
   * The combined review for "Update both": the main pack's own review (`main`, exactly what pack:preview shows), then the second pack's
   * (`second`, worked out against the main pack's new files), what keeps them from going together (`blocked`: { main, second }, each
   * a sentence or null) and the loader build the instance ends up on when that differs from now. Writes nothing to the instance
   * (apart from the main pack's labels, like its own review).
   */
  async bothPreview(instId, mainVersionId, secondVersionId) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) throw new Error('This instance has no second modpack.');
    if (String(mainVersionId) === String(inst.pack.versionId)) throw new Error(`${inst.pack.name} ${inst.pack.versionName || ''} is the version you have.`.replace(/ {2,}/g, ' '));
    const early = await this.bothClash(instId, mainVersionId, secondVersionId);
    if (early) return early;
    const mainNext = await this.packlink.manifestFor(inst.pack, mainVersionId);
    const secondNext = await this.packlink.manifestFor(inst.pack2, secondVersionId);
    const main = await this.packlink.preview(instId, mainVersionId, { secondNext });
    const second = await this.updatePreview(instId, secondVersionId, { mainNext });
    const blocked = { main: this.mainMoves(inst, mainNext), second: second.blocked || null };
    const pick = pickLoader(mainNext.loader, second.to.loader, { mainName: inst.pack.name, secondName: inst.pack2.name });
    return {
      both: true,
      packs: { main: { name: inst.pack.name, versionName: inst.pack.versionName || null }, second: { name: inst.pack2.name, versionName: inst.pack2.versionName || null } },
      main: { ...main, second: null }, second, blocked,
      // the version each pack can still take on its own when they can't go together (null: it can't either)
      alone: blocked.main || blocked.second ? { main: blocked.main ? null : String(main.to.versionId), second: blocked.second ? null : String(second.to.versionId) } : null,
      loader: sameLoader(pick.loader, inst.loader) ? null : { from: inst.loader, to: pick.loader, reason: pick.reason },
    };
  }

  /**
   * "Update both": one backup, then the main pack moves to `mainVersionId` and the second pack to `secondVersionId`, as one task.
   * Refused (nothing changed) when either version would move the instance to another Minecraft version or loader type, or when the
   * second pack's { add, remove } counts (`expect`) are no longer what the review showed. If either step fails, or the task is
   * cancelled, the backup is put back: both packs stay as they were. Undo (the newest backup) puts both back later.
   */
  async bothApply(instId, mainVersionId, secondVersionId, { exactMain, exactSecond, expect = null, removeCovered = [], keepCovered = [], report = () => {} } = {}) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) throw new Error('This instance has no second modpack.');
    const p2 = inst.pack2;
    if (String(mainVersionId) === String(inst.pack.versionId) || String(secondVersionId) === String(p2.versionId)) throw new Error('One of the packs is already on that version. Nothing was changed. Open the review again.');
    const early = await this.bothClash(instId, mainVersionId, secondVersionId);
    if (early) throw new Error(`${early.blocked.main || early.blocked.second} Nothing was changed.`);
    // Both new versions first: if one can only be downloaded by the user, or can't go here, nothing is backed up or changed yet.
    report(0.005, `Reading ${inst.pack.name}`);
    const mainNext = await this.packlink.manifestFor(inst.pack, mainVersionId);
    report(0.01, `Reading ${p2.name}`);
    const next2 = await this.packlink.manifestFor(p2, secondVersionId);
    const blocked = this.mainMoves(inst, mainNext) || this.versionBlocked(inst, next2);
    if (blocked) throw new Error(`${blocked} Nothing was changed.`);
    if (expect) {
      const { cur } = await this.currentManifest(inst);
      const info = await this.packlink.versionInfo(sharedPairs(mainNext.files, next2.files), { inst });
      const plan = this.updatePlan(this.projected(await this.packlink.freshEntries(instId), mainNext, next2, info).entries, next2, mainNext, cur, info);
      if (Number(expect.add) !== plan.add.length || Number(expect.remove) !== plan.remove.length) throw new Error('The files changed since the review. Nothing was changed. Open it again.');
    }
    report(0.015, 'Backing up');
    const overrides = [...new Set([...mainNext.config, ...next2.config].map((c) => c.rel))];
    const backup = await this.packlink.backup(instId, {
      action: 'update-both', layer: 'both',
      packName: inst.pack.name, from: inst.pack.versionName, to: mainNext.version?.versionNumber || null, versionId: inst.pack.versionId,
      packName2: p2.name, from2: p2.versionName, to2: next2.version?.versionNumber || null, versionId2: p2.versionId,
    }, { overrides });
    let r1;
    let r2;
    try {
      r1 = await this.packlink.applyVersion(instId, mainVersionId, { action: 'update', exact: exactMain, removeCovered, keepCovered, backup, secondNext: next2, report: (p, msg) => report(0.02 + 0.6 * (p ?? 0), msg && `${packShortName(inst.pack.name)}: ${msg}`) });
      r2 = await this.applyVersion(instId, secondVersionId, { exact: exactSecond, backup, report: (p, msg) => report(0.62 + 0.37 * (p ?? 0), msg && `${packShortName(p2.name)}: ${msg}`) });
    } catch (e) {
      // Half an "Update both" is never left behind: the backup puts both packs back.
      try { await this.packlink.undo(instId, backup); } catch (u) {
        if (e instanceof CancelledError) throw e;
        throw new Error(`${whyOf(e)} Putting the packs back failed too (${describeError(u)}): use Undo on the pack page.`);
      }
      if (e instanceof CancelledError) throw e;
      throw new Error(`${whyOf(e)} Both packs were put back as they were.`);
    }
    report(1, 'Done');
    // A main-pack file only the user can download isn't asked for where the second pack's newer copy stands in for it.
    const pairs = sharedPairs(mainNext.files, next2.files);
    const wins = secondWins(pairs, await this.packlink.versionInfo(pairs, { soft: true, inst }));
    return {
      ...r1, backup, switched: r2.switched,
      warnings: [...(r1.warnings || []), ...(r2.warnings || [])],
      blocked: [...(r1.blocked || []).filter((b) => !wins.has(projectKey(b))), ...(r2.blocked || [])],
      failed: r2.failed,
      secondResult: { added: r2.added, removed: r2.removed, kept: r2.kept, configs: r2.configs, keptOff: r2.keptOff },
      loader: r2.loader || null,
    };
  }

  /**
   * The second pack's picture (a web address), for its row on the Settings tab. Stored with the pack since v0.2.8; for a pack linked
   * before that: another instance that follows the same pack has it, else one project lookup finds it. Kept once found.
   */
  async icon(instId) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) return null;
    const p2 = inst.pack2;
    if (webIcon(p2.icon)) return p2.icon;
    let found = null;
    for (const o of await this.instances.list()) {
      if (o.id !== inst.id && isLinkedPack(o) && sameRef(o.pack, p2)) { found = webIcon(o.pack.icon) || webIcon(o.icon); if (found) break; }
    }
    if (!found) {
      const p = p2.source === 'modrinth' ? await this.sources.modrinth.project(p2.projectId) : await this.sources.curseforge.project(p2.projectId);
      found = webIcon(p?.icon);
    }
    if (found) {
      const now = await this.instances.get(instId);
      if (now.pack2 && sameRef(now.pack2, p2)) await this.instances.update(instId, { pack2: { ...now.pack2, icon: found } });
    }
    return found;
  }

  // ---- unlinking -------------------------------------------------------------------------------

  /** Stops following the second pack: its files become your additions again (nothing on disk changes). */
  async unlink(instId) {
    const inst = await this.instances.get(instId);
    if (!inst.pack2) return inst;
    await this.instances.withIndex(instId, (idx) => {
      for (const e of Object.values(idx.files)) {
        if (layerOf(e) !== 'pack2') continue;
        delete e.fromPack2; delete e.packFile; delete e.packChanged;
      }
      delete idx.packLabels2;
      if (idx.failed) {
        for (const [k, r] of Object.entries(idx.failed)) if (r.layer === 'pack2') delete idx.failed[k];
        if (!Object.keys(idx.failed).length) delete idx.failed;
      }
    });
    await this.instances.withLock(instId, () => fsp.rm(this.packlink.recordFile(instId, 'pack2'), { force: true }));
    return this.instances.update(instId, { pack2: null, unlinkedPack2: inst.pack2 });
  }
}

module.exports = { SecondPack };
