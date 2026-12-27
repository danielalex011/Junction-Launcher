'use strict';
// Mods that can't start together: a library too old for another mod, a missing one, two mods that refuse each other,
// or code that uses something another mod's installed version doesn't have.
//   - check: what the loader would refuse (modreqs.js), and what may crash later: what the compiled code uses that isn't
//     there (codecheck.js) and Junction's own notes (modknow.js). No network; used before every launch.
//   - plan: the review. Finds versions that satisfy everything (the packs' own copies first, then the newest on the mod's
//     site for this Minecraft version and loader), downloads them into the cache to read what *they* need, and changes
//     nothing in the instance. Clashing mods, and code no version was found for, become a choice: what to turn off.
//   - apply: carries out exactly that plan, after backing up every file it touches (Undo: PackLink.undo).
//   - remembered choices: warnings waved through ("Start anyway", "Leave it for now") aren't asked about before Play while
//     the same two files give the same warning (instance folder, modcheck.json). Loader problems are never remembered.
const fsp = require('fs').promises;
const path = require('path');
const { layerOf, isLinkedPack, hasSecondPack } = require('../instances');
const { readJar, modsFor, checkMods, discouraged, problemText, tooOld, mavenCompare, jarMisfit, CONNECTOR_IDS } = require('./modreqs');
const { foldModId, modName } = require('./modnames');
const { LOADER_NAMES } = require('../loaders');
const { readModMetadata } = require('./metadata');
const { CodeReader, symbolName, stamp } = require('./codecheck');
const codecache = require('./codecache');
const { packFileOf, fileStem } = require('./packlink');
const { entryKey, projectKey } = require('./shared');
const { sidesOf, pickFile } = require('./manager');
const { CurseForge } = require('../sources/curseforge');
const { exists, readJson, writeJson, ensureDir, safeJoin, matchKey, hashFile } = require('../util');
const { describeError } = require('../http');
const { CancelledError } = require('../taskcontext');

const CACHE_FORMAT = 3; // 2: Quilt dependencies and Fabric "conflicts" are read. 3: jars that list a file twice are read whole
const CODE_FORMAT = 2; // what the code check remembers about a mods folder
const MAX_TRIES = 10; // versions of one mod that are downloaded and read before giving up
const MAX_CHANGES = 40;
const MAX_PARTNERS = 3; // other mods the Fix screen swaps along with a linked pack's copy that would break them
const STALE = 'This review is out of date. Nothing was changed. Open it again.';
const RANK = { release: 0, beta: 1, alpha: 2 };
const sha = (s) => String(s || '').toLowerCase();
const envOf = (inst) => ({ loader: inst.loader?.type || 'vanilla', loaderVersion: inst.loader?.version || null, mcVersion: inst.mcVersion });
const problemKey = (p) => (p.kind === 'duplicate' ? `duplicate:${p.modId}` : `${p.kind}:${p.by.modId}:${p.modId}`);
const fileName = (rel) => String(rel).replace(/^mods\//, '');

/**
 * A loader problem as people read it: names, not IDs ("Fabric API", with Fabric API's modules folded in). A missing mod also
 * carries `missing: { id, name, off }` (off: it is there but switched off) and `by` (who needs it), so lists can group them.
 * names: the instance's mods, switched off ones too ([{ modId, title, enabled }]).
 */
function shownProblem(p, names = []) {
  if (p.kind !== 'missing' || p.dep?.any) return { kind: p.kind, text: problemText(p) };
  const id = foldModId(p.modId);
  const name = modName(id, { mods: names });
  const off = names.some((m) => m.modId && foldModId(m.modId) === id && m.enabled === false);
  return { kind: p.kind, text: problemText({ ...p, modId: name }), missing: { id, name, off }, by: p.by?.name || null };
}
const anyProvides = (jar, ids) => Boolean(jar) && Object.values(jar).some((list) => Array.isArray(list) && list.some((m) => (m?.modId && ids.includes(m.modId)) || (m && !m.modId && anyProvides(m, ids))));

class DepFix {
  constructor(ctx, instances, content, sources, packlink) {
    this.ctx = ctx;
    this.instances = instances;
    this.content = content;
    this.sources = sources;
    this.packlink = packlink;
    this.plans = new Map(); // instance id -> the plan the review on screen shows
  }

  // ---- reading the instance ---------------------------------------------------------------------

  /** The switched-on mods as [{ rel, jar }]. Jars are read once and remembered by size and date. */
  async scan(instId) {
    const dir = path.join(this.instances.gameDir(instId), 'mods');
    const cacheFile = path.join(this.ctx.paths.cache, 'modreqs', `${path.basename(this.instances.instDir(instId))}.json`);
    const saved = await readJson(cacheFile, null);
    const old = saved?.format === CACHE_FORMAT ? saved.files : {};
    const next = {};
    const files = [];
    let fresh = 0;
    for (const name of (await fsp.readdir(dir).catch(() => [])).sort()) {
      if (!name.toLowerCase().endsWith('.jar')) continue;
      const full = path.join(dir, name);
      const st = await fsp.stat(full).catch(() => null);
      if (!st?.isFile()) continue;
      const rel = `mods/${name}`;
      let hit = old[rel];
      if (!hit || hit.size !== st.size || hit.mtime !== st.mtimeMs) {
        hit = { size: st.size, mtime: st.mtimeMs, jar: readJar(full) };
        if (++fresh % 20 === 0) await new Promise((r) => setImmediate(r)); // the window stays responsive on a first read
      }
      next[rel] = hit;
      files.push({ rel, file: full, jar: hit.jar, size: st.size, mtime: st.mtimeMs });
    }
    if (fresh || Object.keys(old).length !== files.length) {
      await ensureDir(path.dirname(cacheFile));
      await writeJson(cacheFile, { format: CACHE_FORMAT, files: next }).catch(() => {});
    }
    return files;
  }

  /** The instance's mods, switched off ones too, for naming what is missing. */
  async modNames(instId) {
    return (await this.instances.listContent(instId, 'mod').catch(() => [])).map((m) => ({ modId: m.modId, title: m.title, enabled: m.enabled }));
  }

  /**
   * Switched-on jars the instance's loader will never load because they are made for another one (a NeoForge jar in a
   * Fabric instance: Fabric skips it with only "Found 1 non-fabric mod" in the log). Same rule as Send to instance
   * (modreqs.jarMisfit), so a jar for several loaders, or a Fabric jar with Sinytra Connector on NeoForge, isn't flagged.
   * Returns [{ file: rel, loaders: ['neoforge'], text: 'Made for NeoForge, Fabric won't load it' }].
   */
  async misfits(instId) {
    const inst = await this.instances.get(instId);
    const env = envOf(inst);
    if (env.loader === 'vanilla') return [];
    const files = await this.scan(instId);
    const connector = files.some((f) => anyProvides(f.jar, CONNECTOR_IDS) || /^mods\/connector-\d/i.test(f.rel));
    const name = (l) => LOADER_NAMES[l] || l;
    const out = [];
    for (const f of files) {
      const m = jarMisfit(f.jar, env, { connector });
      if (m?.kind !== 'loader') continue;
      out.push({ file: f.rel, loaders: m.loaders, text: `Made for ${m.loaders.map(name).join(' / ')}, ${name(env.loader)} won't load it` });
    }
    return out;
  }

  /**
   * What would stop the game from starting (problems), what may make it crash later (risks), and what mods merely advise
   * against. Returns { problems: [{ kind, text }], risks: [{ key, kind: 'code', text, accepted }], advice: [text],
   * remembered: [{ key, how: 'start'|'leave', at, text }] }.
   */
  async check(instId) {
    const inst = await this.instances.get(instId);
    const env = envOf(inst);
    if (env.loader === 'vanilla') return { problems: [], risks: [], advice: [], remembered: [] };
    const files = await this.scan(instId);
    const problems = checkMods(files, env);
    const names = problems.some((p) => p.kind === 'missing') ? await this.modNames(instId) : [];
    const code = await this.rememberedCode(inst, env, files);
    const remembered = await this.standingChoices(instId, code);
    // What a loader problem is already about isn't said a second time: the version that solves it brings the code with it.
    const said = (r) => problems.some((p) => p.by?.rel === r.from && p.have?.rel === r.to);
    const accepted = new Set(remembered.map((c) => c.key));
    return {
      problems: problems.map((p) => shownProblem(p, names)),
      risks: code.filter((r) => !said(r)).map((r) => ({ key: r.key, kind: r.kind, text: r.text, accepted: accepted.has(r.key) })),
      advice: discouraged(files, env).map(problemText),
      remembered,
    };
  }

  // ---- remembered choices -----------------------------------------------------------------------

  choicesFile(instId) { return path.join(this.instances.instDir(instId), 'modcheck.json'); }

  async readChoices(instId) {
    const saved = await readJson(this.choicesFile(instId), null);
    if (Array.isArray(saved?.choices)) return saved.choices;
    return (saved?.accepted || []).map((key) => ({ key, how: 'start', at: null })); // 0.2.11 dev builds saved only the keys
  }

  saveChoices(instId, choices) { return writeJson(this.choicesFile(instId), { choices: choices.slice(-500) }); }

  /** Don't ask about these warnings before Play. how: 'start' ("Start anyway") or 'leave' ("Leave it for now"). */
  async remember(instId, keys, how) {
    const set = new Set((keys || []).map(String));
    if (!set.size) return;
    const others = (await this.readChoices(instId)).filter((c) => !set.has(c.key));
    await this.saveChoices(instId, [...others, ...[...set].map((key) => ({ key, how, at: Date.now() }))]);
  }

  accept(instId, keys) { return this.remember(instId, keys, 'start'); }

  /** Asks about these warnings again; without `keys`, about every remembered one. */
  async forget(instId, keys = null) {
    const drop = keys && new Set(keys.map(String));
    await this.saveChoices(instId, drop ? (await this.readChoices(instId)).filter((c) => !drop.has(c.key)) : []);
  }

  /**
   * The remembered choices that still stand, each with what it is about. A key is the two files, so one whose warning is
   * no longer found (a mod in it was removed, turned off or updated) is dropped: if it comes back, it is asked again.
   */
  async standingChoices(instId, found) {
    const all = await this.readChoices(instId);
    const texts = new Map(found.map((r) => [r.key, r.text]));
    const standing = all.filter((c) => texts.has(c.key));
    if (standing.length !== all.length) await this.saveChoices(instId, standing);
    return standing.map((c) => ({ ...c, text: texts.get(c.key) }));
  }

  // ---- what may crash ---------------------------------------------------------------------------

  /** The sha1 of a file, read once per size and date. */
  async shaOf(file) {
    this.shas ||= new Map();
    const { size, mtime } = await stamp(file);
    const key = `${file}|${size}|${mtime}`;
    if (!this.shas.has(key)) this.shas.set(key, await hashFile(file));
    return this.shas.get(key);
  }

  /** What the code check read from each of the instance's jars, so a changed folder only needs its new jars read. */
  jarsFile(instId) { return path.join(this.ctx.paths.cache, 'codejars', `${path.basename(this.instances.instDir(instId))}.bin`); }

  /** Removes what the checks remember about a deleted instance. */
  async dropCaches(instId) {
    const id = path.basename(this.instances.instDir(instId));
    for (const f of [path.join('modreqs', `${id}.json`), path.join('codecheck', `${id}.json`), path.join('codejars', `${id}.bin`)]) await fsp.rm(path.join(this.ctx.paths.cache, f), { force: true }).catch(() => {});
  }

  /** The code check of the folder as it is, kept until a mod, the loader or a linked pack's version changes. */
  async rememberedCode(inst, env, files) {
    const cacheFile = path.join(this.ctx.paths.cache, 'codecheck', `${path.basename(this.instances.instDir(inst.id))}.json`);
    const signature = [CODE_FORMAT, env.loader, env.mcVersion, inst.pack?.versionId, inst.pack2?.versionId, signatureOf(files)].join('|');
    const saved = await readJson(cacheFile, null);
    if (saved?.signature === signature) return saved.risks;
    const pairs = await codecache.findBroken({ files, env, cacheFile: this.jarsFile(inst.id) });
    const lists = await this.packLists(inst);
    const title = await this.titles(inst.id, files, env);
    const risks = [];
    for (const f of await this.judged(pairs, files, lists)) risks.push({ key: f.key, kind: 'code', from: f.from, to: f.to, text: codeText(f, title) });
    await ensureDir(path.dirname(cacheFile));
    await writeJson(cacheFile, { signature, risks }).catch(() => {});
    return risks;
  }

  /** rel -> { name, version } as the lists show them. */
  async titles(instId, files, env) {
    const entries = (await this.instances.readIndex(instId)).files;
    const map = new Map(files.map((f) => {
      const mod = f.jar && modsFor(f.jar, env)?.[0];
      return [f.rel, { name: entries[f.rel]?.title || mod?.name || fileName(f.rel).replace(/\.jar$/i, ''), version: mod?.version || entries[f.rel]?.versionName || '' }];
    }));
    return (rel) => map.get(rel) || { name: fileName(rel), version: '' };
  }

  /** Whether one linked pack ships exactly these two files: its author has run them together. */
  async shippedTogether(lists, a, b) {
    if (!lists.length) return false;
    const x = sha(await this.shaOf(a));
    const y = sha(await this.shaOf(b));
    return lists.some((l) => l.files.some((f) => sha(f.sha1) === x) && l.files.some((f) => sha(f.sha1) === y));
  }

  /** Findings [{ from, to, symbols }] without the pairs a linked pack ships together, each with its key (the two files). */
  async judged(found, files, lists) {
    const byRel = new Map(files.map((f) => [f.rel, f]));
    const out = [];
    for (const p of found) {
      const a = byRel.get(p.from).file;
      const b = byRel.get(p.to).file;
      if (await this.shippedTogether(lists, a, b)) continue;
      out.push({ ...p, key: `${await this.shaOf(a)}|${await this.shaOf(b)}` });
    }
    return out;
  }

  /**
   * What mods use of each other that isn't there: [{ from, to, symbols, key }] (rels). With `before` (the folder before files
   * were swapped), also what `before` had and this folder lost. Pairs a linked pack ships together are left alone.
   */
  async broken(world, env, lists, before = null, renamed = new Map()) {
    const out = [];
    let n = 0;
    for (const f of world.files) {
      if (!f.jar || !modsFor(f.jar, env)) continue;
      if (++n % 40 === 0) await new Promise((r) => setImmediate(r));
      const found = world.broken(f);
      if (before) {
        for (const s of world.lost(f, before)) {
          const to = renamed.get(s.was.rel);
          if (!to || to === f.rel) continue;
          const list = found.get(to) || [];
          if (!list.some((x) => x.cls === s.cls && x.member === s.member)) list.push({ cls: s.cls, member: s.member });
          found.set(to, list);
        }
      }
      for (const [to, symbols] of found) out.push({ from: f.rel, to, symbols });
    }
    return this.judged(out, world.files, lists);
  }

  // ---- finding other versions -------------------------------------------------------------------

  /** The records of the linked packs, the second pack first: [{ layer, name, files }]. */
  async packLists(inst) {
    const out = [];
    for (const [layer, has, pack] of [['pack2', hasSecondPack(inst), inst.pack2], ['pack', isLinkedPack(inst), inst.pack]]) {
      if (!has) continue;
      const rec = await this.packlink.storedRecord(inst, layer).catch(() => null);
      if (rec) out.push({ layer, name: pack.name, files: rec.files.filter((f) => f.type === 'mod') });
    }
    return out;
  }

  fromVersion(v, project = null) {
    const file = pickFile(v);
    if (!file) return null;
    return {
      source: v.source, projectId: v.projectId, versionId: v.id, versionName: v.versionNumber, releaseType: v.releaseType, filename: file.filename,
      url: file.url || null, sha1: file.sha1 || null, sha512: file.sha512 || null, size: file.size || null, project,
      via: v.source === 'curseforge' ? 'CurseForge' : 'Modrinth', packLayer: null, packEntry: null,
    };
  }

  packCandidate(f, list) {
    return {
      source: f.source, projectId: f.projectId, versionId: f.versionId, versionName: f.versionName || null, releaseType: 'release', filename: path.basename(f.rel),
      url: f.urls?.[0] || null, sha1: f.sha1 || null, sha512: f.sha512 || null, size: f.size || null, project: null,
      via: list.name, packLayer: list.layer, packEntry: f, pageUrl: f.blocked?.pageUrl || null, title: f.title, icon: f.icon,
    };
  }

  /** Other files of the mod in `entry` (at `rel`): the packs' own copies, then everything on its site that fits, releases first. */
  async candidates(run, rel, entry) {
    const key = entry ? entryKey(entry) : null;
    const out = [];
    for (const list of run.lists) {
      const f = list.files.find((x) => (key ? projectKey(x) === key : fileStem(x.rel) === fileStem(rel)));
      if (f && sha(f.sha1) !== sha(entry?.sha1) && (f.urls?.length || f.source === 'curseforge')) out.push(this.packCandidate(f, list));
    }
    if (key) {
      const at = key.indexOf(':');
      out.push(...(await this.siteVersions(run, key.slice(0, at), key.slice(at + 1))).filter((c) => sha(c.sha1) !== sha(entry.sha1) && String(c.versionId) !== String(entry.versionId)));
    }
    const seen = new Set();
    return out.filter((c) => { const k = c.sha1 ? sha(c.sha1) : `${c.source}:${c.versionId}`; if (seen.has(k)) return false; seen.add(k); return true; });
  }

  async siteVersions(run, source, projectId) {
    const key = `${source}:${projectId}`;
    if (!run.versions.has(key)) {
      try {
        const list = await this.content.compatibleVersions(source, projectId, run.inst, 'mod');
        const sorted = [...list].sort((a, b) => ((RANK[a.releaseType] ?? 3) - (RANK[b.releaseType] ?? 3)) || (new Date(b.date) - new Date(a.date)));
        run.versions.set(key, sorted.map((v) => this.fromVersion(v)).filter(Boolean));
      } catch (e) {
        run.warnings.add(`Couldn't look up other versions: ${describeError(e)}`);
        run.versions.set(key, []);
      }
    }
    return run.versions.get(key);
  }

  /** Files that might provide the missing `modId`: a pack ships it by that name, or it is a listed dependency of the mod asking. */
  async missingCandidates(run, modId, byRel) {
    const want = matchKey(modId);
    const out = [];
    for (const list of run.lists) {
      for (const f of list.files) if (matchKey(f.title || '') === want || matchKey(fileStem(f.rel)) === want) out.push(this.packCandidate(f, list));
    }
    const e = run.entries[byRel];
    if (e?.versionId != null && (e.source === 'modrinth' || e.source === 'curseforge')) {
      try {
        const v = e.source === 'modrinth' ? await this.sources.modrinth.version(e.versionId) : (await this.sources.curseforge.files([e.versionId]))[0];
        const installed = new Set(Object.values(run.entries).map(entryKey));
        for (const d of v?.deps || []) {
          if (d.type !== 'required' || d.projectId == null || installed.has(`${d.source}:${d.projectId}`)) continue;
          out.push(...(await this.siteVersions(run, d.source, d.projectId)).slice(0, 2));
        }
      } catch (err) { run.warnings.add(`Couldn't look up a missing mod: ${describeError(err)}`); }
    }
    return out;
  }

  /** The candidate's file in the cache (downloaded once). */
  async fetch(c) {
    const dest = path.join(this.ctx.paths.cache, 'depfix', `${String(c.sha1 || `${c.source}-${c.versionId}`).replace(/[^\w-]/g, '')}.jar`);
    if (!(await exists(dest))) await this.ctx.http.download(c.url, dest, { sha1: c.sha1 || undefined, sha512: c.sha512 || undefined, size: c.size || undefined });
    return dest;
  }

  // ---- the plan ---------------------------------------------------------------------------------

  /**
   * One change that gets rid of `problem`: another version of the mod at `rel` (or, without `rel`, a new file for a missing
   * mod). Among the versions tried, the first that solves it without breaking anything else wins; else the one that solves
   * the most and breaks the least (what it breaks is worked on next). Returns { c, jar, file } or { manual: c } or null.
   */
  async findVersion(run, rel, problem, candidates) {
    const before = checkMods(run.files(), run.env);
    const had = new Set(before.map(problemKey));
    const concerns = (p) => (rel ? p.by?.rel === rel || p.have?.rel === rel : p.modId === problem.modId) && p.kind !== 'incompatible' && p.kind !== 'duplicate';
    const open = before.filter(concerns).map(problemKey);
    const current = rel ? run.virtual.get(rel) : null;
    let best = null;
    let manual = null;
    let tries = 0;
    for (const c of candidates) {
      const id = `${rel || problem.modId}|${c.sha1 || c.versionId}`;
      if (run.tried.has(id)) continue; // never back and forth
      if (!c.url) { manual ||= c; continue; }
      if (tries++ >= MAX_TRIES) break;
      let file; let jar; let size;
      try {
        file = await this.fetch(c);
        jar = readJar(file);
        size = await stamp(file);
      } catch (e) {
        if (e instanceof CancelledError || e?.name === 'CancelledError') throw e;
        run.warnings.add(`Couldn't download ${c.filename}: ${describeError(e)}`);
        continue;
      }
      const mods = jar && modsFor(jar, run.env);
      if (!mods?.length) continue; // not for this loader
      if (current && !modsFor(current.jar, run.env)?.every((m) => mods.some((n) => n.modId === m.modId))) continue; // not the same mod
      if (!rel && !mods.some((m) => m.modId === problem.modId)) continue;
      const newRel = `mods/${path.basename(c.filename)}`;
      const files = run.files().filter((f) => f.rel !== rel);
      if (files.some((f) => f.rel === newRel)) continue; // a different mod already uses that file name
      files.push({ rel: newRel, jar });
      const after = checkMods(files, run.env);
      const left = new Set(after.map(problemKey));
      if (left.has(problemKey(problem))) continue;
      const solved = open.filter((k) => !left.has(k)).length;
      const added = after.filter((p) => !had.has(problemKey(p)));
      const clash = added.filter((p) => p.kind === 'incompatible' || p.kind === 'duplicate').length;
      const score = solved * 10 - added.length - clash * 100;
      if (!best || score > best.score) best = { c, jar, file, size, newRel, score, id };
      if (!added.length && solved === open.length) break;
    }
    if (best) { run.tried.add(best.id); return best; }
    return manual ? { manual } : null;
  }

  /**
   * Which files could be changed for a missing or wrong-version problem, best first: the library when it is too old, else the
   * mod asking; the other of the two if the first has no version that does it. null: a new file for a missing mod.
   */
  targetsOf(run, p) {
    if (p.kind === 'missing') return [null];
    if (!p.have.rel) return [p.by.rel]; // Minecraft or the loader stays: the mod asking has to fit it
    if (p.have.rel === p.by.rel) return [p.by.rel];
    return tooOld(p.have.version, p.dep) ? [p.have.rel, p.by.rel] : [p.by.rel, p.have.rel];
  }

  async solve(run, report) {
    const failed = new Set();
    for (let n = 0; n < MAX_CHANGES; n++) {
      const problem = checkMods(run.files(), run.env).find((p) => (p.kind === 'version' || p.kind === 'missing') && !failed.has(problemKey(p)));
      if (!problem) return;
      let rel = null;
      let current = null;
      let found = null;
      let manual = null; // a version only the user can download: used when nothing Junction can fetch does it
      for (const target of this.targetsOf(run, problem)) {
        const node = target ? run.virtual.get(target) : null;
        report(null, `Looking for a version of ${node ? node.title : problem.modId}`);
        const candidates = node ? await this.candidates(run, node.origin, run.entries[node.origin] || node.entry) : await this.missingCandidates(run, problem.modId, run.virtual.get(problem.by.rel)?.origin);
        const r = await this.findVersion(run, target, problem, candidates);
        if (r && !r.manual) { found = r; rel = target; current = node; break; }
        if (r && !manual) manual = { r, rel: target, current: node };
      }
      if (!found && manual) ({ r: found, rel, current } = manual);
      if (!found) { failed.add(problemKey(problem)); continue; }
      const why = checkMods(run.files(), run.env).filter((p) => (p.kind === 'version' || p.kind === 'missing') && (rel ? p.by.rel === rel || p.have?.rel === rel : p.modId === problem.modId));
      if (found.manual) {
        for (const p of why) failed.add(problemKey(p));
        const c = found.manual;
        run.manual.push({ rel: current?.origin || null, title: current?.title || c.title || problem.modId, c, why: why.map(problemText) });
        for (const p of why) run.covered.add(problemKey(p));
        continue;
      }
      this.put(run, rel, found, current?.title || found.c.title, why.map(problemText), problem.modId);
    }
  }

  /** The change that puts `found` in the place of `rel` (or adds it, without `rel`). */
  prepare(run, rel, found, title, why, modId = null) {
    const current = rel ? run.virtual.get(rel) : null;
    const origin = current?.origin || null;
    const prior = run.changes.find((x) => x.node === current);
    const mods = modsFor(found.jar, run.env);
    const meta = mods.find((m) => m.modId === modId) || mods[0];
    const node = { rel: found.newRel, jar: found.jar, origin, file: found.file, size: found.size, entry: current?.entry || null, title: title || meta.name };
    return {
      node, prior, rel: origin, newRel: node.rel, c: found.c, file: found.file, title: node.title,
      from: origin ? run.shown(origin) : null, to: meta.version || found.c.versionName || path.basename(found.c.filename),
      why: [...new Set([...(prior?.why || []), ...why])],
    };
  }

  /** Records a version found for `rel` (or a new file, without it) in the plan. */
  put(run, rel, found, title, why, modId = null) {
    const change = this.prepare(run, rel, found, title, why, modId);
    if (rel) run.virtual.delete(rel);
    run.virtual.set(change.newRel, change.node);
    if (change.prior) run.changes.splice(run.changes.indexOf(change.prior), 1, change); else run.changes.push(change);
  }

  // ---- the code, after files were swapped -------------------------------------------------------

  /** The folder as the plan has it so far, as the code reader sees it. */
  async worldOf(run, files = run.files()) { return run.code.world(files); }

  /** Old rel -> the rel of what replaces it. */
  renamed(run) { return new Map(run.changes.filter((c) => c.rel).map((c) => [c.rel, c.newRel])); }

  /**
   * After the version ranges are satisfied: a mod whose code uses classes, methods or fields that a swapped mod had and its
   * new version hasn't would crash however wide its range is. It gets a version that fits (the packs' own copies first);
   * without one, the review offers to turn it off. Returns after one such change (the folder is different then: look again).
   */
  async companions(run, report) {
    if (!run.changes.length) return false;
    const world = await this.worldOf(run);
    const swapped = new Map(run.changes.filter((c) => c.rel).map((c) => [c.newRel, c]));
    for (const hit of await this.broken(world, run.env, run.lists, run.original, this.renamed(run))) {
      const lib = swapped.get(hit.to);
      const node = run.virtual.get(hit.from);
      if (!lib || !node || run.checked.has(pairKey(hit))) continue;
      // Something this swap took away, not something that was already missing before it.
      const gone = world.lost(world.byRel.get(hit.from), run.original).filter((s) => s.was.rel === lib.rel);
      if (!gone.length) continue;
      run.checked.add(pairKey(hit));
      report(null, `Looking for a ${node.title} that goes with ${lib.title} ${lib.to}`);
      const why = `${node.title}${node.origin ? ` ${run.shown(node.origin)}` : ''} uses parts of ${lib.title} that ${lib.to} no longer has (${symbolList(gone)}).`;
      const found = node.origin ? await this.findCompanion(run, world, node, hit.to, run.original.byRel.get(lib.rel)) : null;
      if (!found) { run.unfit.set(pairKey(hit), why); continue; }
      this.put(run, node.rel, found, node.title, [why]);
      return true;
    }
    return false;
  }

  /**
   * Other versions of the mod at `node` that could stand in for it: the same mods, no new clash. Each as
   * { c, jar, file, newRel, id, files: the folder with it in, added: new loader problems }.
   */
  async *standIns(run, node) {
    const before = new Set(checkMods(run.files(), run.env).map(problemKey));
    let tries = 0;
    for (const c of await this.candidates(run, node.origin, run.entries[node.origin] || node.entry)) {
      const id = `${node.rel}|${c.sha1 || c.versionId}`;
      if (run.tried.has(id) || !c.url) continue;
      if (tries++ >= MAX_TRIES) break;
      let file; let jar; let size;
      try { file = await this.fetch(c); jar = readJar(file); size = await stamp(file); } catch (e) {
        if (e instanceof CancelledError || e?.name === 'CancelledError') throw e;
        run.warnings.add(`Couldn't download ${c.filename}: ${describeError(e)}`);
        continue;
      }
      const mods = jar && modsFor(jar, run.env);
      if (!mods?.length || !modsFor(node.jar, run.env)?.every((m) => mods.some((n) => n.modId === m.modId))) continue;
      const newRel = `mods/${path.basename(c.filename)}`;
      const files = run.files().filter((f) => f.rel !== node.rel);
      if (files.some((f) => f.rel === newRel)) continue;
      files.push({ rel: newRel, file, jar, ...size });
      const added = checkMods(files, run.env).filter((p) => !before.has(problemKey(p)));
      if (added.some((p) => p.kind === 'incompatible' || p.kind === 'duplicate')) continue;
      yield { c, jar, file, size, newRel, id, files, added };
    }
  }

  /** The version of the mod at `node` that wants the least of what the new library at `libRel` hasn't got. */
  async findCompanion(run, world, node, libRel, before) {
    const current = world.lacking(world.byRel.get(node.rel), world.byRel.get(libRel), before);
    let best = null;
    for await (const s of this.standIns(run, node)) {
      const next = await this.worldOf(run, s.files);
      const missing = next.lacking(next.byRel.get(s.newRel), next.byRel.get(libRel), before);
      if (missing >= current) continue;
      const score = -missing * 100 - s.added.length;
      if (!best || score > best.score) best = { ...s, score };
      if (!missing && !s.added.length) break;
    }
    if (best) run.tried.add(best.id);
    return best;
  }

  // ---- the code, as it will be ------------------------------------------------------------------

  /**
   * Choices for what would still be missing after the planned changes, one per mod that is asking: another version of it
   * (or of the one mod it asks) that has everything, or turning it off.
   */
  async codeChoices(run, report) {
    const world = await this.worldOf(run);
    const hits = await this.broken(world, run.env, run.lists, run.original, this.renamed(run));
    const byMod = new Map();
    for (const h of hits) byMod.set(h.from, [...(byMod.get(h.from) || []), h]);
    const title = (rel) => {
      const node = run.virtual.get(rel);
      return { name: node.title, version: modsFor(node.jar, run.env)?.[0]?.version || '' };
    };
    const known = new Set(hits.map(pairKey));
    const out = [];
    for (const [rel, list] of byMod) {
      const swap = list.some((h) => run.unfit.has(pairKey(h)));
      const texts = list.map((h) => run.unfit.get(pairKey(h)) || codeText(h, title));
      const uses = [];
      if (!swap) {
        const asked = [...new Set(list.map((h) => h.to))];
        for (const target of [rel, ...(asked.length === 1 ? asked : [])]) {
          const node = run.virtual.get(target);
          if (!node.origin) continue;
          report(null, `Looking for a version of ${node.title} that fits`);
          const use = await this.findFitting(run, node, rel, known);
          if (use) { uses.push(this.prepare(run, target, use, node.title, texts)); break; }
        }
      }
      const to = list.every((h) => h.to === list[0].to) ? list[0].to : null;
      out.push({ id: `code:${rel}`, kind: 'code', keys: list.map((h) => h.key), texts, options: [this.option(run, rel)], uses, cause: to });
    }
    // Problems with the same cause (the mod that is missing something) go together. When both linked packs ship that mod,
    // the group offers the other pack's copy of it once, with how many problems it fixes and what it would break; when it
    // breaks mods that pack also ships, also that pack's copies of those together with it. The one that fixes most goes first.
    const byCause = new Map();
    for (const c of out) if (c.cause) byCause.set(c.cause, [...(byCause.get(c.cause) || []), c]);
    const groups = [];
    for (const [to, members] of byCause) {
      const swaps = await this.otherCopy(run, to, hits.filter((h) => h.to === to), members.flatMap((m) => m.texts), known, report);
      const swap = swaps[0];
      if (members.length < 2 && !swap) continue;
      const id = `cause:${to}`;
      const node = run.virtual.get(to);
      // A member's own fix that is that very copy is the group's option, not a second one.
      if (swap) for (const m of members) m.uses = m.uses.filter((u) => !(u.rel === swap.rel && sha(u.c.sha1) === sha(swap.c.sha1)));
      // What fixing them one by one does: the members that have a version that fits.
      const separate = members.filter((m) => m.uses.length).reduce((n, m) => n + m.keys.length, 0);
      for (const m of members) m.group = id;
      const score = (u) => u.fixes - u.breaks.length;
      swaps.sort((a, b) => score(b) - score(a));
      groups.push({
        id, kind: 'group', cause: node.title, causeVersion: modsFor(node.jar, run.env)?.[0]?.version || '', keys: members.flatMap((m) => m.keys),
        texts: [], options: [], uses: swaps, fixes: swaps[0]?.fixes || 0, breaks: swaps[0]?.breaks || [], separate,
        best: swaps.length && score(swaps[0]) > separate ? 'swap' : 'separate',
      });
    }
    return [...groups, ...out];
  }

  /**
   * The other linked pack's copy of the mod at `rel` (only when both packs ship it and the copy here is one of theirs), tried
   * in the folder. Returns the changes to offer, best first by nothing: the copy alone, and, when it breaks mods that pack
   * also ships, the copy together with that pack's copies of those (up to MAX_PARTNERS more), when that breaks less. Each
   * change has `fixes` (how many of `hits` it fixes) and `breaks` ([text] what it would newly break). [] when there is no
   * such copy, Junction can't fetch it, or it fixes none of them.
   */
  async otherCopy(run, rel, hits, why, known, report) {
    const node = run.virtual.get(rel);
    const entry = node ? run.entries[node.origin] || node.entry : null;
    const key = entry ? entryKey(entry) : null;
    if (!key) return [];
    const shipped = run.lists.map((list) => [list, list.files.find((f) => projectKey(f) === key)]).filter(([, f]) => f);
    if (shipped.length < 2) return [];
    const here = layerOf(entry);
    const pick = shipped.find(([list, f]) => list.layer !== here && sha(f.sha1) !== sha(entry.sha1) && f.urls?.length);
    if (!pick) return [];
    const list = pick[0];
    report(null, `Trying ${list.name}’s copy of ${node.title}`);
    const one = await this.tryCopies(run, list, [{ node, f: pick[1] }], hits, known);
    if (!one?.fixes) return [];
    const out = [this.copyChange(run, list, one, why)];
    const more = one.broken.length ? await this.withPartners(run, list, one, hits, known, report) : null;
    if (more) out.push(this.copyChange(run, list, more, why));
    return out;
  }

  /** The file `list` ships for the mod at `rel`, when both packs ship that mod and it isn't the file here: { node, f } or null. */
  shippedCopy(run, list, rel) {
    const node = run.virtual.get(rel);
    const entry = node ? run.entries[node.origin] || node.entry : null;
    const key = entry ? entryKey(entry) : null;
    if (!key || run.lists.filter((l) => l.files.some((f) => projectKey(f) === key)).length < 2) return null;
    const f = list.files.find((x) => projectKey(x) === key);
    return f && sha(f.sha1) !== sha(entry.sha1) && f.urls?.length ? { node, f } : null;
  }

  /**
   * `first` (one pack copy that breaks other mods) together with the same pack's copies of the mods it breaks, one at a time,
   * at most MAX_PARTNERS of them so it doesn't cascade through the whole pack. Returned only when it breaks less than `first`.
   */
  async withPartners(run, list, first, hits, known, report) {
    let res = first;
    const tried = new Set(first.fetched.map((x) => x.node.rel));
    while (res.fetched.length - 1 < MAX_PARTNERS && res.broken.length) {
      const rel = res.broken.flatMap((b) => b.rels).find((r) => !tried.has(r) && this.shippedCopy(run, list, r));
      if (!rel) break;
      tried.add(rel);
      const partner = this.shippedCopy(run, list, rel);
      report(null, `Trying ${list.name}’s ${first.fetched[0].node.title} with its ${partner.node.title}`);
      const why = res.broken.filter((b) => b.rels.includes(rel)).map((b) => b.text);
      const next = await this.tryCopies(run, list, [...res.fetched.map(({ node, f, why: w }) => ({ node, f, why: w })), { ...partner, why }], hits, known);
      if (next) res = next;
    }
    return res.fetched.length > 1 && res.fixes && res.breaks.length < first.breaks.length ? res : null;
  }

  /**
   * The folder with `list`'s copies of the mods in `picks` ([{ node, f, why? }]) in place of theirs: { fetched, fixes: how
   * many of `hits` it fixes, breaks: [text], broken: [{ text, rels }] what it newly breaks and which mods (as they are now)
   * that is about }. null when a copy can't be fetched or used.
   */
  async tryCopies(run, list, picks, hits, known) {
    const now = run.files();
    const gone = new Set(picks.map((p) => p.node.rel));
    const files = now.filter((f) => !gone.has(f.rel));
    const fetched = [];
    for (const p of picks) {
      const c = this.packCandidate(p.f, list);
      let file; let jar; let size;
      try { file = await this.fetch(c); jar = readJar(file); size = await stamp(file); } catch (e) {
        if (e instanceof CancelledError || e?.name === 'CancelledError') throw e;
        run.warnings.add(`Couldn't download ${c.filename}: ${describeError(e)}`);
        return null;
      }
      const mods = jar && modsFor(jar, run.env);
      if (!mods?.length) return null;
      const newRel = `mods/${path.basename(c.filename)}`;
      if (files.some((f) => f.rel === newRel)) return null;
      files.push({ rel: newRel, file, jar, ...size });
      fetched.push({ ...p, c, file, jar, size, newRel, version: mods[0].version || '' });
    }
    const before = new Set(checkMods(now, run.env).map(problemKey));
    const added = checkMods(files, run.env).filter((p) => !before.has(problemKey(p)));
    const world = await this.worldOf(run, files);
    const renamed = new Map([...this.renamed(run), ...fetched.filter((x) => x.node.origin).map((x) => [x.node.origin, x.newRel])]);
    const after = await this.broken(world, run.env, run.lists, run.original, renamed);
    const was = new Map(fetched.map((x) => [x.newRel, x.node.rel]));
    const back = (r) => was.get(r) || r;
    const left = new Set(after.map((h) => pairKey({ from: back(h.from), to: back(h.to) })));
    const fixes = hits.filter((h) => !left.has(pairKey(h))).length;
    const title = (r) => {
      const x = fetched.find((y) => y.newRel === r);
      if (x) return { name: x.node.title, version: x.version };
      const n = run.virtual.get(r);
      return { name: n?.title || fileName(r), version: (n && modsFor(n.jar, run.env)?.[0]?.version) || '' };
    };
    const broken = [
      ...added.map((p) => ({ text: problemText(p), rels: [p.by?.rel, p.have?.rel, ...(p.rels || [])].filter(Boolean).map(back) })),
      ...after.filter((h) => !known.has(pairKey({ from: back(h.from), to: back(h.to) }))).map((h) => ({ text: codeText(h, title), rels: [back(h.from), back(h.to)] })),
    ];
    return { fetched, fixes, breaks: broken.map((b) => b.text), broken };
  }

  /** The change a tried set of pack copies makes: the first mod's, with the others in `also`. */
  copyChange(run, list, res, why) {
    const [main, ...partners] = res.fetched;
    const change = this.prepare(run, main.node.rel, main, main.node.title, why);
    Object.assign(change, { swap: { pack: list.name, layer: list.layer }, fixes: res.fixes, breaks: res.breaks });
    if (partners.length) change.also = partners.map((x) => this.prepare(run, x.node.rel, x, x.node.title, x.why || []));
    return change;
  }

  /**
   * A version of the mod at `node` after which `asking` misses nothing, and nothing else misses more than it does now. A
   * linked pack's own copy, or a newer one: an old enough version "fits" only because it doesn't do the thing yet.
   */
  async findFitting(run, node, asking, known) {
    const installed = modsFor(node.jar, run.env)?.[0]?.version;
    for await (const s of this.standIns(run, node)) {
      if (s.added.length) continue;
      const offered = modsFor(s.jar, run.env)?.[0]?.version;
      if (!s.c.packLayer && !(installed && offered && mavenCompare(offered, installed) > 0)) continue;
      const world = await this.worldOf(run, s.files);
      const renamed = new Map([...this.renamed(run), ...(node.origin ? [[node.origin, s.newRel]] : [])]);
      const after = await this.broken(world, run.env, run.lists, run.original, renamed);
      const now = (rel) => (rel === s.newRel ? node.rel : rel);
      const me = asking === node.rel ? s.newRel : asking;
      if (after.some((h) => h.from === me || !known.has(pairKey({ from: now(h.from), to: now(h.to) })))) continue;
      return s;
    }
    return null;
  }

  /** The files that stop working when `rel` is turned off (and the ones that need those). */
  dependents(run, rel) {
    const off = new Set([rel]);
    const missing = (files) => checkMods(files, run.env).filter((p) => p.kind === 'missing');
    const had = new Set(missing(run.files()).map(problemKey));
    for (let again = true; again;) {
      again = false;
      for (const p of missing(run.files().filter((f) => !off.has(f.rel)))) {
        if (!had.has(problemKey(p)) && !off.has(p.by.rel)) { off.add(p.by.rel); again = true; }
      }
    }
    off.delete(rel);
    return [...off];
  }

  option(run, rel) {
    const node = run.virtual.get(rel);
    const e = run.entries[node.origin] || node.entry;
    const layer = layerOf(e);
    const from = layer === 'pack' ? run.inst.pack?.name : layer === 'pack2' ? run.inst.pack2?.name : 'Added by you';
    const also = this.dependents(run, rel);
    return { rel, title: node.title, from, also: also.map((r) => ({ rel: r, title: run.virtual.get(r).title })) };
  }

  /**
   * Works out the fix. Returns what the review shows: { problems: [text], risks: [text], changes: [...], manual: [...],
   * choices: [{ id, kind, texts, keys?, left, options: [{ rel, title, from, also }], uses: [{ id, title, from, to, via, beta, pack }] }],
   * remembered (as check), warnings, advice, token }. `left`: the user chose before not to be asked about it. Nothing in
   * the instance changes.
   */
  async plan(instId, { report = () => {} } = {}) {
    const inst = await this.instances.get(instId);
    const env = envOf(inst);
    report(0.05, 'Reading what the mods need');
    const entries = await this.packlink.freshEntries(instId);
    const files = await this.scan(instId);
    const now = await this.check(instId);
    const title = (rel) => entries[rel]?.title || entries[rel]?.meta?.name || fileName(rel).replace(/\.jar$/i, '');
    const virtual = new Map(files.map((f) => [f.rel, { rel: f.rel, origin: f.rel, file: f.file, jar: f.jar, size: { size: f.size, mtime: f.mtime }, entry: entries[f.rel] || null, title: title(f.rel) }]));
    const run = {
      inst, env, entries, virtual, lists: await this.packLists(inst), versions: new Map(), tried: new Set(), checked: new Set(), unfit: new Map(), path: (rel) => path.join(this.instances.gameDir(instId), rel), warnings: new Set(), changes: [], manual: [], covered: new Set(),
      files: () => [...virtual.values()].map((v) => ({ rel: v.rel, file: v.file, jar: v.jar, ...v.size })),
      code: new CodeReader(env), original: null,
    };
    const original = new Map(files.map((f) => [f.rel, f.jar]));
    run.shown = (rel) => (original.get(rel) && modsFor(original.get(rel), env)?.[0]?.version) || entries[rel]?.versionName || fileName(rel);
    const problems = checkMods(run.files(), env);
    const names = problems.length ? await this.modNames(instId) : [];
    const said = (p) => shownProblem(p, names).text;
    const choices = [];
    if (env.loader !== 'vanilla') {
      report(0.1, 'Reading what the mods use of each other');
      await codecache.restore(run.code, this.jarsFile(instId), files); // the check above has read them already
      run.original = await run.code.world(files);
      if (problems.length) {
        await this.solve(run, report);
        for (let pass = 0; pass < MAX_CHANGES && await this.companions(run, report); pass++) await this.solve(run, report); // a new version may need a newer library again
      }
      report(0.9, 'Putting the review together');
      for (const p of checkMods(run.files(), env)) {
        if (run.covered.has(problemKey(p))) continue;
        let rels;
        if (p.kind === 'incompatible') rels = [p.by.rel, p.have.rel];
        else if (p.kind === 'duplicate') rels = p.rels;
        else rels = [p.by.rel];
        const text = said(p);
        const same = choices.find((c) => c.options.map((o) => o.rel).sort().join('|') === [...rels].sort().join('|'));
        if (same) { if (!same.texts.includes(text)) same.texts.push(text); continue; }
        choices.push({ id: problemKey(p), kind: p.kind === 'incompatible' || p.kind === 'duplicate' ? p.kind : 'unsolved', texts: [text], options: rels.map((r) => this.option(run, r)), uses: [] });
      }
      choices.push(...await this.codeChoices(run, report));
    }
    const uses = new Map();
    for (const c of choices) c.uses.forEach((u, i) => uses.set(`${c.id}#${i}`, u));
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    run.code = null; // what was read from the jars is large, and applying doesn't need it
    run.original = null;
    // What was wrong before: after Fix, what is wrong that wasn't is told apart.
    const before = [...problems.map(said), ...now.risks.map((r) => r.text)]; // the same words check() uses, so apply can compare
    this.plans.set(instId, { token, run, choices, uses, before, signature: signatureOf(files) });
    const layerName = (rel) => { const l = layerOf(entries[rel]); return l === 'pack' ? inst.pack?.name : l === 'pack2' ? inst.pack2?.name : null; };
    const shown = (c) => ({ title: c.title, add: !c.rel, from: c.from, to: c.to, via: c.c.via, beta: c.c.releaseType && c.c.releaseType !== 'release' ? c.c.releaseType : null, pack: c.rel ? layerName(c.rel) : null, file: fileName(c.newRel), why: c.why, swap: c.swap?.pack || null,
      ...(c.swap ? { fixes: c.fixes, breaks: c.breaks, also: (c.also || []).map((a) => ({ title: a.title, from: a.from, to: a.to })) } : {}) });
    const kept = new Set(now.remembered.map((r) => r.key));
    return {
      token, name: inst.name, problems: problems.map(said), risks: now.risks.filter((r) => !r.accepted).map((r) => r.text), remembered: now.remembered, warnings: [...run.warnings], advice: discouraged(run.files(), env).map(problemText),
      choices: choices.map((c) => ({ ...c, left: Boolean(c.keys?.every((k) => kept.has(k))), uses: c.uses.map((u, i) => ({ id: `${c.id}#${i}`, ...shown(u) })) })),
      changes: run.changes.map(shown),
      manual: run.manual.map((m) => ({ title: m.title, to: m.c.versionName || m.c.filename, via: m.c.via, why: m.why })),
    };
  }

  // ---- carrying it out --------------------------------------------------------------------------

  /** The content.json entry for the file a change puts in. */
  async entryFor(run, c, rel, dest) {
    const old = c.rel ? run.entries[c.rel] : null;
    const k = c.c;
    const project = await this.content.projectInfo(k.source, k.projectId).catch(() => null);
    const st = await fsp.stat(dest);
    const e = {
      source: k.source || 'local', projectId: k.projectId, versionId: k.versionId, versionName: k.versionName || c.to,
      title: old?.title || project?.title || c.title, icon: old?.icon || k.icon || project?.icon || null,
      projectUrl: old?.projectUrl || project?.url || null, slug: old?.slug || project?.slug, fileUrl: k.url || undefined,
      sha1: k.sha1 || undefined, sides: old?.sides || (project ? sidesOf(project) : undefined), fromTemplate: old?.fromTemplate, pinned: old?.pinned,
      meta: readModMetadata(dest), metaSize: st.size, metaMtime: st.mtimeMs, installedAt: Date.now(), libraryFix: { from: c.from, at: Date.now() }, fromPack: false,
    };
    const was = layerOf(old);
    if (k.packLayer) { // a linked pack's own file: it goes in that pack's layer
      e.fromPack = k.packLayer === 'pack'; if (k.packLayer === 'pack2') e.fromPack2 = true;
      e.packFile = packFileOf(k.packEntry);
    } else if (was !== 'mine') { // a newer build than the pack ships: the pack's file, changed
      e.fromPack = was === 'pack'; if (was === 'pack2') e.fromPack2 = true;
      e.packChanged = true; e.packFile = old.packFile;
    }
    return e;
  }

  /** The plan the review on screen shows, if the mods are still the ones it was made from. */
  async reviewed(instId, token) {
    const plan = this.plans.get(instId);
    if (!plan || plan.token !== token) throw new Error(STALE);
    if (signatureOf(await this.scan(instId)) !== plan.signature) throw new Error('The mods changed since the review. Nothing was changed. Open it again.');
    return plan;
  }

  /** The warnings behind the choices left alone (loader problems have none: those are asked about every time). */
  leftKeys(plan, ids) {
    return ids.flatMap((id) => {
      const c = plan.choices.find((x) => x.id === String(id));
      if (!c) throw new Error(STALE);
      return c.keys || [];
    });
  }

  /** "Leave it for now" with nothing else to change: the choices in `leave` are remembered. Returns { left: [text] }. */
  async leave(instId, { token, leave = [] } = {}) {
    const keys = this.leftKeys(await this.reviewed(instId, token), leave);
    if (!keys.length) throw new Error('There is no warning to remember, so nothing was changed.');
    await this.remember(instId, keys, 'leave');
    this.plans.delete(instId);
    return { left: (await this.check(instId)).remembered.filter((r) => keys.includes(r.key)).map((r) => r.text) };
  }

  /**
   * A mod both linked packs ship that the fix moved to the other pack's copy: that pick is remembered (inst.copyChoices), so
   * the next update of either pack keeps it instead of switching back to the newer copy (see winnerOf). The review says so.
   */
  async rememberCopies(instId, run, changes) {
    const picks = {};
    for (const c of changes) {
      const layer = c.c?.packLayer;
      const old = c.rel ? run.entries[c.rel] : null;
      if (!layer || !old || layerOf(old) === layer) continue;
      const key = entryKey(old);
      if (key && run.lists.filter((l) => l.files.some((f) => projectKey(f) === key)).length > 1) picks[key] = { layer, at: Date.now() };
    }
    if (!Object.keys(picks).length) return;
    const inst = await this.instances.get(instId);
    await this.instances.update(instId, { copyChoices: { ...(inst.copyChoices || {}), ...picks } });
  }

  /**
   * Carries out the reviewed plan. `off`: the mods picked in the choices to turn off (with the ones that need them); `use`:
   * the other versions picked there; `leave`: the choices left alone, remembered. Every file that is replaced or turned off
   * is noted in a backup first. Returns { replaced, added, turnedOff, blocked, remaining, left, backup }.
   */
  async apply(instId, { token, off = [], use = [], leave = [], report = () => {} } = {}) {
    const plan = await this.reviewed(instId, token);
    const { run, choices } = plan;
    const keys = this.leftKeys(plan, leave);
    const allowed = new Map();
    for (const c of choices) for (const o of c.options) allowed.set(o.rel, o);
    const turnOff = new Set();
    for (const rel of off) {
      const o = allowed.get(String(rel));
      if (!o) throw new Error(STALE);
      turnOff.add(o.rel);
      for (const a of o.also) turnOff.add(a.rel);
    }
    let changes = [...run.changes];
    for (const id of use) {
      const picked = plan.uses.get(String(id));
      if (!picked) throw new Error(STALE);
      for (const part of [picked, ...(picked.also || [])]) { // a pack's copy can bring that pack's copies of other mods along
        const current = part.prior ? part.prior.node.rel : part.rel;
        if (turnOff.has(current) || changes.some((c) => c.newRel === part.newRel)) continue;
        changes = [...changes.filter((c) => c !== part.prior), part];
      }
    }
    if (!changes.length && !run.manual.length && !turnOff.size) throw new Error('Nothing was picked, so nothing was changed.');
    const gameDir = this.instances.gameDir(instId);
    const at = (rel) => safeJoin(gameDir, rel);
    const replacedRels = new Set([...changes, ...run.manual].map((c) => c.rel).filter(Boolean));
    const record = {
      action: 'fix', layer: 'fix', packName: null, from: null, to: null,
      fix: {
        added: [...changes.map((c) => c.newRel), ...run.manual.map((m) => `mods/${path.basename(m.c.filename)}`)],
        removed: [...replacedRels].map((rel) => ({ rel, entry: run.entries[rel] || null })),
        turnedOff: [], // filled below with names as they are before the change
      },
    };
    const offOriginal = [...turnOff].map((rel) => run.virtual.get(rel)?.origin).filter(Boolean);
    record.fix.turnedOff = offOriginal.filter((rel) => !replacedRels.has(rel));
    report(0.05, 'Backing up');
    const backup = await this.packlink.fixBackup(instId, record);
    const out = { replaced: [], added: [], turnedOff: [], blocked: [], remaining: [], backup };
    try {
      let i = 0;
      for (const c of changes) {
        report(0.1 + 0.8 * (i++ / changes.length), `Putting in ${c.title}`);
        if (c.rel) await this.content.removeFiles(instId, [c.rel]);
        const dest = at(c.newRel);
        await ensureDir(path.dirname(dest));
        await fsp.copyFile(c.file, dest);
        const entry = await this.entryFor(run, c, c.newRel, dest);
        await this.instances.withIndex(instId, (idx) => { idx.files[c.newRel] = entry; });
        (c.rel ? out.replaced : out.added).push({ title: c.title, from: c.from, to: c.to });
      }
      for (const rel of turnOff) {
        const node = run.virtual.get(rel);
        await this.content.setEnabled(instId, rel, false);
        out.turnedOff.push(node.title);
      }
    } catch (e) {
      await this.packlink.undo(instId, backup).catch(() => {});
      throw e;
    }
    for (const m of run.manual) {
      const k = m.c;
      const rel = `mods/${path.basename(k.filename)}`;
      const project = await this.content.projectInfo(k.source, k.projectId).catch(() => null);
      const layer = k.packLayer || (m.rel ? layerOf(run.entries[m.rel]) : 'mine');
      out.blocked.push({
        title: m.title, fileName: path.basename(k.filename), sha1: k.sha1, size: k.size, rel, dest: at(rel), source: k.source, projectId: k.projectId, versionId: k.versionId,
        versionName: k.versionName, icon: k.icon || project?.icon || null, projectUrl: project?.url || null, pageUrl: k.pageUrl || CurseForge.filePageUrl(project, k.versionId),
        fromPack: layer === 'pack', layer: layer === 'mine' ? null : layer, type: 'mod', url: null, ...(m.rel ? { replaces: [m.rel], replacesAny: true } : {}),
      });
    }
    this.plans.delete(instId);
    await this.remember(instId, keys, 'leave');
    await this.rememberCopies(instId, run, changes);
    const after = await this.check(instId); // drops the ones a change just made moot
    out.remaining = [...after.problems, ...after.risks.filter((r) => !r.accepted)].map((p) => p.text);
    const was = new Set(plan.before || []);
    out.fresh = out.remaining.filter((t) => !was.has(t)); // what the fix itself broke
    out.left = after.remembered.filter((r) => keys.includes(r.key)).map((r) => r.text);
    report(1, 'Done');
    return out;
  }
}

const pairKey = (h) => `${h.from}>${h.to}`;

/** "PlayerInventoryProvider.runOnBackpacks, and 2 more". */
const symbolList = (symbols) => {
  const names = [...new Set(symbols.map(symbolName))];
  return `${names.slice(0, 2).join(', ')}${names.length > 2 ? `, and ${names.length - 2} more` : ''}`;
};

const codeText = (h, title) => {
  const a = title(h.from);
  const b = title(h.to);
  return `${a.name}${a.version ? ` ${a.version}` : ''} uses something ${b.name}${b.version ? ` ${b.version}` : ''} doesn't have (${symbolList(h.symbols)}). The game can crash.`;
};

/** What the plan was made from: any added, removed or rewritten mod since then makes it stale. */
const signatureOf = (files) => files.map((f) => `${f.rel}:${f.size}:${f.mtime}`).join('|');

module.exports = { DepFix };
