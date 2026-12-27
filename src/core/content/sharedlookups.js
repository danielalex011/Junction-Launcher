'use strict';
// The update check of all instances at once (home.js) asks Modrinth and CurseForge about the same mods and packs over and over.
// This stands in for `sources` during one such check: everything is asked once, in full batches, and every instance gets the
// answer from memory. Only answers are remembered: what failed is asked again by the instance that needs it, so an error (or an
// ID a site chokes on) stays that instance's own. Made for one check and thrown away after it, so nothing gets old.
const { layerOf, isLinkedPack } = require('../instances');
const { compatibleLoaders } = require('../sources');

/** Changelogs are by far the largest part of an answer, and no update check reads them. */
const lean = (v) => ({ ...v, changelog: '' });
const byId = (list) => new Map(list.map((x) => [String(x.id), x]));
const filterKey = ({ loaders, gameVersions } = {}) => JSON.stringify([loaders || [], gameVersions || []]);

class SharedLookups {
  constructor(sources) {
    const known = new Map(); // question -> Map id -> answer (null: the site answered and doesn't have it)
    /** The answers for `ids`, asking (`ask(ids)` -> Map) only for the new ones, `size` at a time. */
    const answers = async (question, ids, size, ask) => {
      if (!known.has(question)) known.set(question, new Map());
      const have = known.get(question);
      const wanted = [...new Set(ids.map(String))];
      const missing = wanted.filter((id) => !have.has(id));
      for (let i = 0; i < missing.length; i += size) {
        const part = missing.slice(i, i + size);
        const got = await ask(part);
        for (const id of part) have.set(id, got.get(id) ?? null);
      }
      return wanted.map((id) => [id, have.get(id)]).filter(([, v]) => v);
    };
    const list = async (...args) => (await answers(...args)).map(([, v]) => v);
    const leanMap = (hashes) => new Map(Object.entries(hashes).map(([h, v]) => [h, lean(v)]));
    const versions = (source) => async (projectId, filter = {}) => {
      const [all] = await list(`${source} versions ${filterKey({ loaders: filter.loaders, gameVersions: filter.gameVersion ? [filter.gameVersion] : [] })}`, [projectId], 1,
        async () => new Map([[String(projectId), (await sources[source].versions(projectId, filter)).map(lean)]]));
      return [...all];
    };
    this.modrinth = {
      versionsByHash: async (sha1s) => Object.fromEntries(await answers('hash', sha1s, 500, async (part) => leanMap(await sources.modrinth.versionsByHash(part)))),
      latestByHash: async (sha1s, filter) => Object.fromEntries(await answers(`latest ${filterKey(filter)}`, sha1s, 500, async (part) => leanMap(await sources.modrinth.latestByHash(part, filter)))),
      versionsById: (ids) => list('version', ids, 100, async (part) => byId((await sources.modrinth.versionsById(part)).map(lean))),
      projects: (ids) => list('project', ids, 100, async (part) => byId(await sources.modrinth.projects(part))),
      versions: versions('modrinth'),
    };
    this.curseforge = {
      configured: () => sources.curseforge.configured(),
      mods: (ids) => list('mod', ids, 500, async (part) => byId(await sources.curseforge.mods(part))),
      files: (ids) => list('file', ids, 500, async (part) => byId(await sources.curseforge.files(part))),
      versions: versions('curseforge'),
    };
  }

  /**
   * Asks for what the checks of `list` (instances) are going to need, so the batches are full. Read from content.json, so it is only
   * an advance: what it misses is asked when an instance needs it. Stops at the first failure and never throws.
   */
  async prepare(instances, list) {
    const mr = { hashes: [], versions: [], latest: new Map() };
    const cf = { mods: [], files: [] };
    try {
      for (const inst of list) {
        const linked = isLinkedPack(inst);
        for (const [rel, e] of Object.entries((await instances.readIndex(inst.id)).files)) {
          const checked = !e.pinned && !(linked && layerOf(e) !== 'mine'); // as in ContentManager.checkUpdates
          if (e.source === 'modrinth') {
            if (e.versionId != null && e.projectId != null) mr.versions.push(e.versionId);
            if (!checked || !e.sha1) continue;
            mr.hashes.push(e.sha1);
            if (!rel.startsWith('mods/')) continue; // other content is asked for by the kind of its installed file, known only later
            const filter = { loaders: compatibleLoaders(inst.loader?.type, inst.mcVersion), gameVersions: [inst.mcVersion] };
            const key = filterKey(filter);
            if (!mr.latest.has(key)) mr.latest.set(key, { filter, hashes: [] });
            mr.latest.get(key).hashes.push(e.sha1);
          } else if (e.source === 'curseforge' && e.projectId != null) {
            if (e.versionId != null) cf.files.push(e.versionId);
            if (checked) cf.mods.push(e.projectId);
          }
        }
      }
      await this.modrinth.versionsByHash(mr.hashes);
      for (const { filter, hashes } of mr.latest.values()) await this.modrinth.latestByHash(hashes, filter);
      await this.modrinth.versionsById(mr.versions);
      if (this.curseforge.configured()) {
        await this.curseforge.mods(cf.mods);
        await this.curseforge.files(cf.files);
      }
    } catch { /* each instance asks for the rest itself, and reports what fails */ }
  }
}

module.exports = { SharedLookups };
