'use strict';
// Data for the Home page: which instances to jump back into, which have updates (cached) and a few popular modpacks (cached).
// Plain Node: the renderer gets this through the 'home:*' IPC handlers.
const path = require('path');
const { readJson, writeJson } = require('./util');
const { searchAll } = require('./sources');
const fit = require('./content/fit');
const { SharedLookups } = require('./content/sharedlookups');

const UPDATES_TTL = 4 * 60 * 60 * 1000; // re-check mod updates at most every 4 hours
const POPULAR_TTL = 6 * 60 * 60 * 1000;
const ROW_COUNT = 16; // how many instances the Home row holds (the Library has them all)
const POPULAR_COUNT = 8;

/** Your instances, for Home's sideways row: most recently played first, then the never-played ones, newest first. */
function orderInstances(list, limit = ROW_COUNT) {
  const played = list.filter((i) => i.lastPlayed).sort((a, b) => b.lastPlayed - a.lastPlayed);
  const fresh = list.filter((i) => !i.lastPlayed).sort((a, b) => (b.created || 0) - (a.created || 0));
  return [...played, ...fresh].slice(0, limit);
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The one-line summary for Home's update bar, from the list state() builds.
 *   "5 instances have 48 updates · Prominence II 4.2.0 available"
 * Mod updates are counted per instance; a modpack update is named by its pack (or counted when there are many). An instance with
 * two linked packs counts each pack's update on its own.
 */
function summarizeUpdates(updates) {
  const withMods = updates.filter((u) => u.count > 0);
  // Each linked pack on its own: an instance with two packs can have an update for either, or both.
  const packs = updates.flatMap((u) => [u.pack, u.pack2].filter(Boolean).map((p) => ({ ...p, name: p.name || u.name })));
  const mods = withMods.reduce((n, u) => n + u.count, 0);
  const parts = [];
  if (withMods.length) parts.push(`${plural(withMods.length, 'instance')} ${withMods.length === 1 ? 'has' : 'have'} ${plural(mods, 'update')}`);
  if (packs.length === 1) parts.push(`${packs[0].name} ${packs[0].versionName} available`);
  else if (packs.length > 1) parts.push(`${plural(packs.length, 'modpack update')} available`);
  return { instances: updates.length, mods, packs: packs.length, text: parts.join(' · ') };
}

// Raised when what counts as an offered pack update changes: pack updates cached under an older rule are checked again.
const PACK_UPDATE_RULE = 2;
/** What Home keeps of a pack update: enough to tell later whether a two-pack instance can still use it. */
const cachedUpdate = (u) => ({ versionId: u.versionId, versionName: u.versionName, gameVersions: u.gameVersions, loaders: u.loaders });

class Home {
  constructor(ctx, instances, content, sources, packs = null, second = null) {
    this.ctx = ctx;
    this.packs = packs; // PackLink: new versions of linked modpacks
    this.second = second; // SecondPack: new versions of a second linked modpack
    this.instances = instances;
    this.content = content;
    this.sources = sources;
    this.file = path.join(ctx.paths.cache, 'home.json');
    this.running = null;
  }

  async read() {
    const c = await readJson(this.file, null);
    const cache = { updates: { checkedAt: 0, byInstance: {}, rule: PACK_UPDATE_RULE }, popular: { checkedAt: 0, hits: [] }, ...(c || {}) };
    if (cache.updates.rule !== PACK_UPDATE_RULE) cache.updates = { ...cache.updates, checkedAt: 0, packs: {}, packs2: {}, rule: PACK_UPDATE_RULE };
    return cache;
  }

  /** What Home shows right now, straight from the cache (never touches the network). */
  async state(now = Date.now()) {
    const list = await this.instances.list();
    const cache = await this.read();
    const byId = new Map(list.map((i) => [i.id, i]));
    const packs = cache.updates.packs || {};
    const packs2 = cache.updates.packs2 || {};
    const ids = new Set([...Object.keys(cache.updates.byInstance), ...Object.keys(packs), ...Object.keys(packs2)]);
    // Each pack's update names its pack, so a two-pack instance never mixes them up; one for a pack since changed or unlinked is
    // dropped, and so is one a two-pack instance can't use (cached before the second pack was linked, say).
    const packUpdate = (u, p, inst) => (u && p && String(u.projectId ?? p.projectId) === String(p.projectId) && String(u.versionId) !== String(p.versionId)
      && (!inst.pack2 || fit.fits(fit.ofInstance(inst), fit.ofVersion(u)))
      ? { versionId: u.versionId, versionName: u.versionName, name: p.name || null, layer: u.layer } : null);
    const updates = [...ids]
      .filter((id) => byId.has(id))
      .map((id) => ({
        instanceId: id, name: byId.get(id).name, count: cache.updates.byInstance[id] || 0, icon: byId.get(id).icon || null, iconVersion: byId.get(id).iconVersion || 0,
        pack: packUpdate(packs[id] && { ...packs[id], layer: 'pack' }, byId.get(id).pack, byId.get(id)),
        pack2: byId.get(id).pack ? packUpdate(packs2[id] && { ...packs2[id], layer: 'pack2' }, byId.get(id).pack2, byId.get(id)) : null,
      }))
      .filter((u) => u.count > 0 || u.pack || u.pack2)
      .sort((a, b) => Boolean(b.pack || b.pack2) - Boolean(a.pack || a.pack2) || b.count - a.count || a.name.localeCompare(b.name));
    return {
      recent: orderInstances(list),
      empty: list.length === 0,
      updates,
      summary: summarizeUpdates(updates),
      updatesCheckedAt: cache.updates.checkedAt || null,
      updatesStale: now - (cache.updates.checkedAt || 0) > UPDATES_TTL,
      popular: cache.popular.hits,
      popularStale: now - (cache.popular.checkedAt || 0) > POPULAR_TTL || !cache.popular.hits.length,
    };
  }

  /** Remember the update count for one instance (called after the instance page checks or applies updates). */
  async record(instanceId, count) {
    const cache = await this.read();
    if (count > 0) cache.updates.byInstance[instanceId] = count; else delete cache.updates.byInstance[instanceId];
    await writeJson(this.file, cache);
  }

  /** Remember (or clear, with null) a newer version of an instance's modpack. */
  async recordPack(instanceId, update) {
    const cache = await this.read();
    cache.updates.packs = cache.updates.packs || {};
    if (update) cache.updates.packs[instanceId] = cachedUpdate(update); else delete cache.updates.packs[instanceId];
    await writeJson(this.file, cache);
  }

  /** The same for the second linked modpack (kept apart, with its project, so it is never shown as the main pack's). */
  async recordPack2(instanceId, update, projectId = null) {
    const cache = await this.read();
    cache.updates.packs2 = cache.updates.packs2 || {};
    if (update) cache.updates.packs2[instanceId] = { ...cachedUpdate(update), projectId: projectId != null ? String(projectId) : undefined };
    else delete cache.updates.packs2[instanceId];
    await writeJson(this.file, cache);
  }

  /**
   * Refreshes whatever is stale. Runs as a quiet task; only one refresh at a time.
   * `force` ignores the cache age (for a manual "check now").
   */
  refresh({ force = false } = {}) {
    if (this.running) return this.running;
    this.running = this.doRefresh(force).finally(() => { this.running = null; });
    return this.running;
  }

  async doRefresh(force) {
    const now = Date.now();
    const cache = await this.read();
    const needUpdates = force || now - (cache.updates.checkedAt || 0) > UPDATES_TTL;
    const needPopular = force || now - (cache.popular.checkedAt || 0) > POPULAR_TTL || !cache.popular.hits.length;
    if (!needUpdates && !needPopular) return false;

    if (needPopular) {
      try {
        const r = await searchAll(this.ctx, this.sources, { type: 'modpack', sort: 'downloads', pageSize: POPULAR_COUNT, page: 0 });
        if (r.hits.length) cache.popular = { checkedAt: Date.now(), hits: r.hits.slice(0, POPULAR_COUNT) };
      } catch { /* offline: keep what we had */ }
    }
    if (needUpdates) {
      await this.ctx.tasks.run('Checking instances for updates', async () => {
        const byInstance = {};
        const packs = {};
        const packs2 = {};
        let failures = 0;
        const list = await this.instances.list();
        const shared = new SharedLookups(this.sources); // every mod and pack is looked up once, however many instances have it
        await shared.prepare(this.instances, list);
        for (const inst of list) {
          if (this.packs) {
            // Old installs get their pack labels first, so the pack's own mods aren't counted as updates.
            try { if (await this.packs.needsLabels(inst.id)) await this.packs.label(inst.id); } catch { /* counted as before */ }
            try { const u = await this.packs.checkUpdate(inst.id, shared); if (u) packs[inst.id] = cachedUpdate(u); } catch { /* the mod check below decides about failures */ }
          }
          if (this.second && inst.pack2) {
            try { const u = await this.second.checkUpdate(inst.id, shared); if (u) packs2[inst.id] = { ...cachedUpdate(u), projectId: String(inst.pack2.projectId) }; } catch { /* same */ }
          }
          try {
            const ups = await this.content.checkUpdates(inst.id, shared);
            const n = ups.filter((u) => !u.error).length;
            if (n) byInstance[inst.id] = n;
            if (ups.some((u) => u.error)) failures++;
          } catch { failures++; }
        }
        // If every site failed, keep the old numbers and try again next time instead of claiming "all up to date".
        if (!list.length || failures < list.length) cache.updates = { checkedAt: Date.now(), byInstance, packs, packs2, rule: PACK_UPDATE_RULE };
      }, { kind: 'other' });
    }
    await writeJson(this.file, cache);
    return true;
  }
}

module.exports = { Home, orderInstances, summarizeUpdates, UPDATES_TTL, POPULAR_TTL };
