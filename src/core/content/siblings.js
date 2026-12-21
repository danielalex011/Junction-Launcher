'use strict';
// Some authors publish each loader as its own project: "c2me-fabric" and "c2me-neoforge" are two projects on Modrinth.
// When a mod is looked up again for another loader and its own project has nothing there, findSibling() looks for the
// same author's edition for that loader. A sibling is only accepted when ALL of these hold:
//   1. the same owner, by stable IDs, never display names: on Modrinth the team member marked as owner, or the same
//      organization; on CurseForge the primary (first) author. Other team members and co-authors don't count, so a port
//      that lists the original author as a helper is not "the same author's". If either side's owner can't be fetched,
//      there is no swap.
//   2. the name or slug is the same once loader words are taken out ("(Fabric)", "-neoforge", "for Forge" ...).
//   3. a version for the target loader + Minecraft version.
// A matching name alone is never enough: anyone can upload "c2me-neoforge".
const { pickVersion } = require('../sources/choose');

const LOADER_WORDS = new Set(['fabric', 'quilt', 'forge', 'neoforge', 'neoforged']);
const FILLER_WORDS = new Set(['for', 'edition', 'port', 'version']);

/** The words of a name or slug without loader words: "Concurrent Chunk Management Engine (Fabric)" -> ['concurrent', ...]. */
function nameWords(s) {
  return String(s || '').toLowerCase()
    .replace(/neo[\s._-]*forge/g, ' neoforge ')
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !LOADER_WORDS.has(w) && !FILLER_WORDS.has(w));
}
const nameKey = (s) => nameWords(s).join('');

/** Same name or same slug once the loader words are gone. Too-short leftovers ("" or one letter) never match. */
function namesMatch(a, b) {
  const same = (x, y) => { const k = nameKey(x); return k.length >= 2 && k === nameKey(y); };
  return same(a?.title, b?.title) || same(a?.slug, b?.slug);
}

/** A shared owner ID. null (couldn't be fetched) or an empty list never matches. */
function ownersMatch(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || !b.length) return false;
  const set = new Set(a.map(String));
  return b.some((id) => set.has(String(id)));
}

/**
 * The pure decision: original and candidate are { id, title, slug, owners: [id] | null }, hasVersion says whether the
 * candidate has a version for the target loader + Minecraft version.
 */
function acceptSibling(original, candidate, hasVersion) {
  if (!original || !candidate || String(original.id) === String(candidate.id)) return false;
  return Boolean(hasVersion) && namesMatch(original, candidate) && ownersMatch(original.owners, candidate.owners);
}

/**
 * Stable owner IDs of a project: ['mr-user:abc'] and/or ['mr-org:xyz'] (Modrinth), or ['cf-author:123'] (CurseForge).
 * Owners only, never other team members or co-authors. Throws when they can't be fetched.
 * `known` may be the project's details or a search hit (saves a request when it already carries what is needed).
 */
async function ownerIds(sources, source, id, known = null) {
  if (source === 'modrinth') {
    const users = await sources.modrinth.ownerUserIds(id); // accepted is_owner members only
    if (!Array.isArray(users)) throw new Error('No owner list');
    const org = known && known.organization !== undefined ? known.organization : (await sources.modrinth.project(id))?.organization;
    const out = users.filter(Boolean).map((u) => `mr-user:${u}`);
    if (org) out.push(`mr-org:${org}`);
    return out;
  }
  if (source === 'curseforge') {
    let ids = Array.isArray(known?.authorIds) ? known.authorIds : null;
    if (!ids) {
      const [m] = await sources.curseforge.mods([id]);
      if (!m || !Array.isArray(m.authorIds)) throw new Error('No author list');
      ids = m.authorIds;
    }
    // CurseForge has no owner field; its author list starts with the project's owner (checked on the live API, Dec 2026).
    const primary = ids.find((a) => a != null);
    return primary == null ? [] : [`cf-author:${primary}`];
  }
  throw new Error(`Unknown source ${source}`);
}

/**
 * The same author's edition of a mod for target ({ mcVersion, loader: { type } }), on the same site.
 * project: { source, projectId, title?, slug? }. Returns { project: hit, version } or null. Never throws: anything that
 * can't be checked means no swap.
 */
async function findSibling(content, project, target, type = 'mod') {
  if (type !== 'mod' || !target?.loader?.type || target.loader.type === 'vanilla') return null;
  const { source, projectId } = project;
  const sources = content.sources || {};
  if (!sources[source]?.search) return null;
  try {
    let info = project.title && project.slug ? project : null;
    if (!info || source === 'modrinth') info = { ...project, ...(await content.projectInfo(source, projectId)) };
    const original = { id: projectId, title: info.title, slug: info.slug, owners: await ownerIds(sources, source, projectId, info).catch(() => null) };
    if (!original.owners?.length) return null;
    const queries = [...new Set([nameWords(info.title).join(' '), nameWords(info.slug).join(' ')].filter((q) => q.length >= 2))];
    const seen = new Set([String(projectId)]);
    for (const query of queries) {
      const { hits = [] } = await sources[source].search({ query, type: 'mod', gameVersion: target.mcVersion, loader: target.loader.type, pageSize: 20 });
      const named = hits.filter((h) => !seen.has(String(h.id)) && namesMatch(original, h)).slice(0, 3);
      for (const hit of named) {
        seen.add(String(hit.id));
        const owners = await ownerIds(sources, source, hit.id, hit).catch(() => null);
        if (!ownersMatch(original.owners, owners)) continue;
        const version = pickVersion(await content.compatibleVersions(source, hit.id, target, 'mod'), 'mod');
        if (acceptSibling(original, { id: hit.id, title: hit.title, slug: hit.slug, owners }, Boolean(version))) return { project: hit, version };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Mod Menu: Fabric/Quilt only; Forge and NeoForge have their own mod list. */
function isModMenu({ modId, title, slug } = {}) {
  const k = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return k(modId) === 'modmenu' || k(slug) === 'modmenu' || k(title) === 'modmenu';
}
const hasOwnModList = (loader) => loader === 'forge' || loader === 'neoforge';

module.exports = { findSibling, acceptSibling, namesMatch, ownersMatch, ownerIds, nameWords, isModMenu, hasOwnModList };
