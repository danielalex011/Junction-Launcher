'use strict';
// A second linked modpack on top of the main one (`inst.pack2`). Its files are their own locked layer (`fromPack2` in
// content.json, see layerOf) with their own record (pack-record-2.json). The main pack still sets the Minecraft version and the
// loader type, and wins every overlap: a mod or config file both packs ship is the main pack's.
//   - candidates / convertPreview / convert: an instance made as "modpack + template" whose template came from another pack
//     gets that pack linked as its second pack. Only files that are byte for byte the second pack's move into its layer, and only
//     content.json and instance.json are written: no file is downloaded, changed or deleted. Your own additions are not touched.
//   - missingPreview / addMissing: the second pack's files that aren't here yet, as a separate step with its own review.
//   - summary: what the Settings tab and the Content list show (layer size, missing files, which loader build is used and why).
//   - unlink: the second pack's files become your additions again.
const fsp = require('fs').promises;
const path = require('path');
const AdmZip = require('adm-zip');
const { isLinkedPack, hasSecondPack, layerOf } = require('../instances');
const { contentType } = require('./modpacks');
const { pickLoader, packFileOf, fileKey, fileStem, prettyName } = require('./packlink');
const { readModMetadata } = require('./metadata');
const { safeJoin, ensureDir, exists, matchKey } = require('../util');
const { describeError } = require('../http');
const { CurseForge } = require('../sources/curseforge');

const sha = (s) => String(s || '').toLowerCase();
const sameRef = (a, b) => a && b && a.source === b.source && String(a.projectId) === String(b.projectId);
const titleOf = (e, rel) => e?.title || e?.meta?.name || prettyName(rel);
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
      .filter((v) => !v.gameVersions?.length || v.gameVersions.includes(inst.mcVersion))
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
      if (rec) return { m: rec, pack: { source: o.pack.source, projectId: String(o.pack.projectId), versionId: String(o.pack.versionId), name: o.pack.name, versionName: o.pack.versionName || rec.versionName || null, url: o.pack.url || null } };
    }
    const m = await this.packlink.manifestFor({ source: ref.source, projectId: ref.projectId, versionId: ref.versionId });
    return { m, pack: { source: ref.source, projectId: String(ref.projectId), versionId: String(m.version?.id ?? ref.versionId), name: m.project?.title || ref.name || m.name, versionName: m.version?.versionNumber || m.versionName || null, url: m.project?.url || null } };
  }

  /** Why this pack version can't be the second pack (another Minecraft version or loader type), or null. */
  mismatch(inst, m, pack) {
    if (m.mcVersion === inst.mcVersion && (m.loader?.type || 'vanilla') === (inst.loader?.type || 'vanilla')) return null;
    return `${pack.name} ${pack.versionName || ''} is for Minecraft ${m.mcVersion} with ${m.loader?.type || 'no loader'}, but ${inst.pack.name} is for Minecraft ${inst.mcVersion} with ${inst.loader?.type || 'no loader'}. A second pack has to match the main pack's Minecraft version and loader.`.replace(/ {2,}/g, ' ');
  }

  // ---- converting a template layer -----------------------------------------------------------

  /** Pure: which files a conversion moves. Only template files that are byte for byte one the pack ships move; everything else stays. */
  conversionPlan(entries, m) {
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
      if (layerOf(e) !== 'mine' || !contentType(rel)) continue;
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

  /** What the conversion window shows for linking `ref` as the second pack. Reads; writes nothing to the instance. */
  async convertPreview(instId, ref) {
    const inst = await this.instances.get(instId);
    if (!isLinkedPack(inst)) throw new Error('This instance is not linked to a modpack.');
    if (hasSecondPack(inst)) throw new Error(`${inst.name} already follows a second modpack.`);
    if (sameRef(ref, inst.pack)) throw new Error(`${inst.pack.name} is already the main pack.`);
    const { m, pack } = await this.manifestOf(ref);
    const entries = await this.packlink.freshEntries(instId);
    const plan = this.conversionPlan(entries, m);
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
    const { m, pack } = await this.manifestOf(ref);
    const blocked = this.mismatch(inst, m, pack);
    if (blocked) throw new Error(blocked);
    const entries = await this.packlink.freshEntries(instId);
    const plan = this.conversionPlan(entries, m);
    if (expectMoves != null && Number(expectMoves) !== plan.moves.length) throw new Error('The files changed since the review. Nothing was changed. Open it again.');
    const pack2 = { ...pack, mcVersion: m.mcVersion, loader: m.loader || null, mainLoader: inst.loader || null, linkedAt: Date.now() };
    await this.instances.update(instId, { pack2 });
    await this.packlink.saveRecord(instId, pack2, m, 'pack2');
    await this.instances.withIndex(instId, (idx) => {
      for (const mv of plan.moves) {
        const e = idx.files[mv.rel];
        if (!e || layerOf(e) !== 'mine') continue;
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
    const missing = rec ? await this.missingPlan(inst, await this.packlink.freshEntries(instId), rec) : null;
    return {
      pack2: inst.pack2, owned,
      missing: missing ? missing.add.length + missing.configs.length : null,
      missingFiles: missing ? missing.add.length : null,
      missingConfigs: missing ? missing.configs.length : null,
      loader: { used: inst.loader, main, second: inst.pack2.loader || null, pick, pending: !sameLoader(pick.loader, inst.loader) },
    };
  }

  // ---- adding the second pack's missing files ---------------------------------------------------

  /**
   * Pure-ish (reads which config files are on disk): what "Add missing files" would do.
   *   add         the second pack's mods / resource packs / shaders that aren't here, with nothing else in their place
   *   configs     the second pack's config files that aren't here and that the main pack doesn't ship
   *   mainCovers  the main pack ships that mod (or file) itself: its copy is used
   *   yoursKept   you have another version of it: yours stays
   *   keptConfigs config files already here (never overwritten) · mainConfigs: the main pack's version is used
   */
  async missingPlan(inst, entries, rec) {
    const mainRec = await this.packlink.storedRecord(inst).catch(() => null);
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
      if (mainRels.has(f.rel) || mainKeys.has(fileKey(f)) || mainStems.has(fileStem(f.rel))) { mainCovers.push(title); continue; }
      const other = otherBy.get(fileKey(f)) || otherBy.get(`stem:${fileStem(f.rel)}`);
      if (other) { yoursKept.push({ title, yours: titleOf(other[1], other[0]), layer: layerOf(other[1]) }); continue; }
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
    return { add, configs, mainCovers, yoursKept, keptConfigs, mainConfigs: mainConfigCount };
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
    const plan = await this.missingPlan(inst, await this.packlink.freshEntries(instId), rec);
    const main = await this.mainLoader(inst);
    const pick = pickLoader(main, inst.pack2.loader, { mainName: inst.pack.name, secondName: inst.pack2.name });
    return {
      pack2: { name: inst.pack2.name, versionName: inst.pack2.versionName || null },
      add: plan.add.map((f) => ({ rel: f.rel, title: f.title || prettyName(f.rel), type: f.type, size: f.size || null, blocked: Boolean(f.blocked), fromZip: Boolean(f.override) })),
      configs: plan.configs.map((c) => c.rel).sort(),
      mainCovers: plan.mainCovers.sort(), yoursKept: plan.yoursKept, keptConfigs: plan.keptConfigs, mainConfigs: plan.mainConfigs,
      bytes: plan.add.reduce((n, f) => n + (Number(f.size) || 0), 0),
      needsPackFile: plan.add.some((f) => f.override) || plan.configs.length > 0,
      loader: sameLoader(pick.loader, inst.loader) ? null : { from: inst.loader, to: pick.loader, reason: pick.reason },
    };
  }

  /**
   * Adds what missingPreview listed (`expect` = { add, configs } counts from the review: if they changed, nothing happens).
   * A backup comes first (one Undo). Files go into the second pack's layer; blocked CurseForge files come back in `blocked`
   * for the manual-download flow, failed downloads are kept for Retry.
   */
  async addMissing(instId, { expect = null, report = () => {} } = {}) {
    const inst = await this.instances.get(instId);
    if (!hasSecondPack(inst)) throw new Error('This instance has no second modpack.');
    const rec = await this.record(inst);
    const plan = await this.missingPlan(inst, await this.packlink.freshEntries(instId), rec);
    if (expect && (Number(expect.add) !== plan.add.length || Number(expect.configs) !== plan.configs.length)) {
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
      for (const f of done) {
        const full = safeJoin(gameDir, f.rel);
        idx.files[f.rel] = {
          ...(idx.files[f.rel] || {}),
          source: f.source || (f.override ? 'pack' : 'local'), projectId: f.projectId ?? undefined, versionId: f.versionId ?? undefined,
          title: f.title || undefined, versionName: f.versionName || undefined, icon: f.icon || undefined, sha1: f.sha1 || undefined,
          fromPack: false, fromPack2: true, packFile: packFileOf(f), packChanged: undefined,
          meta: f.rel.startsWith('mods/') && (await exists(full)) ? readModMetadata(full) : null, metaSize: undefined, metaMtime: undefined, installedAt: Date.now(),
        };
      }
      idx.packLabels2 = { versionId: String(pack2.versionId), at: Date.now() };
    });
    await this.modpacks.recordFailures(instId, errors.map(({ item: f, error }) => ({
      path: f.rel, urls: f.urls, hashes: { sha1: f.sha1, sha512: f.sha512 }, size: f.size, source: f.source === 'curseforge' ? 'curseforge' : 'modrinth',
      ...(f.source === 'curseforge' ? { cf: { projectId: f.projectId, versionId: f.versionId, title: f.title, versionName: f.versionName, icon: f.icon, type: f.type } } : {}),
      packFile: packFileOf(f), error: describeError(error), at: Date.now(),
    })), 'pack2');
    // The newer loader build of the two packs (same Minecraft version and loader type).
    const pick = pickLoader(await this.mainLoader(inst), pack2.loader, { mainName: inst.pack.name, secondName: pack2.name });
    const loaderChanged = !sameLoader(pick.loader, inst.loader);
    if (loaderChanged) await this.instances.update(instId, { loader: pick.loader });
    // Blocked files from an older record have no page link yet: one CurseForge lookup gives every project's page.
    const noPage = blocked.filter((f) => !f.blocked?.pageUrl && f.projectId != null);
    if (noPage.length) {
      try {
        const projects = new Map((await this.sources.curseforge.mods([...new Set(noPage.map((f) => f.projectId))])).map((p) => [String(p.id), p]));
        for (const f of noPage) { const p = projects.get(String(f.projectId)); if (p) f.blocked = { pageUrl: CurseForge.filePageUrl(p, f.versionId) }; }
      } catch (e) { warnings.push(`Couldn't look up the CurseForge pages for ${noPage.length} files: ${describeError(e)}`); }
    }
    report(1, blocked.length ? `${blocked.length} files need a manual download` : 'Done');
    return {
      backup, added: done.map((f) => f.rel), configs, loader: loaderChanged ? pick.loader : null, warnings,
      failed: await this.modpacks.failedDownloads(instId),
      blocked: blocked.map((f) => ({
        title: f.title || prettyName(f.rel), fileName: path.basename(f.rel), sha1: f.sha1, size: f.size, rel: f.rel, dest: safeJoin(gameDir, f.rel),
        source: 'curseforge', projectId: f.projectId, versionId: f.versionId, icon: f.icon || null, projectUrl: null, versionName: f.versionName,
        fromPack: false, layer: 'pack2', pageUrl: f.blocked?.pageUrl || null, url: null, type: f.type,
      })),
    };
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
