'use strict';
// What the project window shows next to the description: the info panel (compatibility, links, tags, creators, details,
// latest file), the gallery, and the description itself with embedded videos turned into plain link cards.
// Works on the normalised project from modrinth.js / curseforge.js. Plain Node, no Electron.
const { marked } = require('marked');
const { niceName } = require('./categories');

const RELEASE_ID = /^\d+\.\d+(\.\d+)?$/; // 1.21.4, 26.1 — not snapshots, pre-releases or "Forge"
const VISIBLE_VERSIONS = 5;

const numParts = (v) => String(v).split('.').map(Number);
function cmpVersion(a, b) {
  const x = numParts(a); const y = numParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; }
  return 0;
}
/** "1.21.4" -> "1.21", "26.1.2" -> "26.1": the line a version belongs to. */
const lineOf = (v) => String(v).split('.').slice(0, 2).join('.');
const patchOf = (v) => numParts(v)[2] || 0;

/**
 * Minecraft versions grouped the way Modrinth shows them, newest first: "1.21.x" when every release of 1.21 is supported,
 * otherwise runs like "1.18.1–1.18.2" or single versions. `known`: every release id (Mojang's list), to tell whether a line
 * is complete and which versions sit between two others. Without it, a run is consecutive patch numbers and nothing becomes ".x".
 */
function groupGameVersions(list, known = null) {
  const all = [...new Set((list || []).map(String))];
  const releases = all.filter((v) => RELEASE_ID.test(v));
  if (!releases.length) return all.reverse(); // snapshots only: show them as they are, newest first
  const knownReleases = Array.isArray(known) && known.length ? known.map(String).filter((v) => RELEASE_ID.test(v)) : null;
  const byLine = new Map();
  for (const v of releases) { if (!byLine.has(lineOf(v))) byLine.set(lineOf(v), new Set()); byLine.get(lineOf(v)).add(v); }
  const out = [];
  for (const line of [...byLine.keys()].sort((a, b) => cmpVersion(b, a))) {
    const have = byLine.get(line);
    const knownInLine = knownReleases ? knownReleases.filter((v) => lineOf(v) === line) : [];
    const seq = [...new Set([...knownInLine, ...have])].sort(cmpVersion);
    if (knownInLine.length > 1 && seq.every((v) => have.has(v))) { out.push(`${line}.x`); continue; }
    const runs = [];
    let run = [];
    for (const v of seq) {
      const joins = have.has(v) && run.length && (knownInLine.length ? true : patchOf(v) === patchOf(run[run.length - 1]) + 1);
      if (!have.has(v)) { if (run.length) runs.push(run); run = []; continue; }
      if (joins) run.push(v); else { if (run.length) runs.push(run); run = [v]; }
    }
    if (run.length) runs.push(run);
    for (const r of runs.reverse()) out.push(r.length === 1 ? r[0] : `${r[0]}–${r[r.length - 1]}`);
  }
  return out;
}

/** The first `n` labels, and the rest behind a "+N versions" button. */
function splitVersions(labels, n = VISIBLE_VERSIONS) {
  return { shown: labels.slice(0, n), more: labels.slice(n) };
}

const LOADER_LABEL = { fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge', liteloader: 'LiteLoader', iris: 'Iris', optifine: 'OptiFine', canvas: 'Canvas', vanilla: 'Vanilla shaders', datapack: 'Data pack', bukkit: 'Bukkit', paper: 'Paper', spigot: 'Spigot', velocity: 'Velocity', bungeecord: 'BungeeCord', folia: 'Folia', purpur: 'Purpur', sponge: 'Sponge', waterfall: 'Waterfall' };
// CurseForge ModLoaderType (documented): 0 Any, 1 Forge, 2 Cauldron, 3 LiteLoader, 4 Fabric, 5 Quilt, 6 NeoForge.
const CF_LOADER = { 1: 'forge', 2: 'cauldron', 3: 'liteloader', 4: 'fabric', 5: 'quilt', 6: 'neoforge' };
const CF_RELEASE = { 1: 'release', 2: 'beta', 3: 'alpha' };
const loaderLabel = (l) => LOADER_LABEL[l] || niceName(l);

// Modrinth's `environment` values (replace client_side / server_side).
const ENVIRONMENT = {
  client_and_server: 'Client and server', client_only: 'Client-side', client_only_server_optional: 'Client-side, server optional',
  singleplayer_only: 'Singleplayer only', server_only: 'Server-side', server_only_client_optional: 'Server-side, client optional',
  dedicated_server_only: 'Dedicated server only', client_or_server: 'Client or server', client_or_server_prefers_both: 'Client or server, best on both',
};

/** Where a Modrinth project runs, in words, or null when it doesn't say. */
function sidesLabel(p) {
  const env = (p.environment || []).map((e) => ENVIRONMENT[e]).filter(Boolean);
  if (env.length) return [...new Set(env)].join(' · ');
  const c = p.clientSide; const s = p.serverSide;
  if (!c || !s || c === 'unknown' || s === 'unknown') return null;
  if (c === 'unsupported' && s === 'unsupported') return null;
  if (s === 'unsupported') return 'Client-side';
  if (c === 'unsupported') return 'Server-side';
  if (c === 'required' && s === 'required') return 'Client and server';
  if (c === 'optional' && s === 'optional') return 'Client or server';
  return c === 'required' ? 'Client-side, server optional' : 'Server-side, client optional';
}

const isWebUrl = (u) => { try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; } };

// Names for links by where they point; CurseForge social link types seen in live data: 1 Mastodon, 2 Discord, 3 Website, 13 GitHub.
const HOSTS = [
  [/(^|\.)discord\.(gg|com)$/, 'discord', 'Discord'], [/(^|\.)github\.com$/, 'social', 'GitHub'], [/(^|\.)gitlab\.com$/, 'social', 'GitLab'],
  [/(^|\.)patreon\.com$/, 'donate', 'Patreon'], [/(^|\.)ko-fi\.com$/, 'donate', 'Ko-fi'], [/(^|\.)buymeacoffee\.com$/, 'donate', 'Buy Me a Coffee'],
  [/(^|\.)paypal\.(com|me)$/, 'donate', 'PayPal'], [/(^|\.)opencollective\.com$/, 'donate', 'Open Collective'],
  [/(^|\.)(youtube\.com|youtu\.be)$/, 'social', 'YouTube'], [/(^|\.)(twitter|x)\.com$/, 'social', 'X (Twitter)'], [/(^|\.)bsky\.app$/, 'social', 'Bluesky'],
  [/(^|\.)reddit\.com$/, 'social', 'Reddit'], [/(^|\.)twitch\.tv$/, 'social', 'Twitch'], [/(^|\.)instagram\.com$/, 'social', 'Instagram'],
  [/(^|\.)facebook\.com$/, 'social', 'Facebook'], [/(^|\.)tiktok\.com$/, 'social', 'TikTok'], [/(^|\.)pinterest\.com$/, 'social', 'Pinterest'],
];
const CF_SOCIAL = { 1: ['social', 'Mastodon'], 2: ['discord', 'Discord'], 3: ['website', 'Website'], 13: ['social', 'GitHub'] };
function nameLink(url, fallbackType) {
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* checked by the caller */ }
  if (/(^|\.)github\.com$/.test(host) && /\/sponsors\//.test(url)) return ['donate', 'GitHub Sponsors'];
  const hit = HOSTS.find(([re]) => re.test(host));
  if (hit) return [hit[1], hit[2]];
  if (CF_SOCIAL[fallbackType]) return CF_SOCIAL[fallbackType];
  return ['social', host || 'Link'];
}

const LINK_ORDER = ['issues', 'source', 'wiki', 'discord', 'website', 'donate', 'social'];

/** [{ kind, label, url }] — issues, source, wiki, Discord, website, donations, then other social links. No duplicates. */
function projectLinks(p) {
  const out = [];
  const add = (kind, label, url) => { if (url && isWebUrl(url) && !out.some((l) => l.url === url)) out.push({ kind, label, url }); };
  add('issues', 'Issues', p.links?.issues);
  add('source', 'Source code', p.links?.source);
  add('wiki', 'Wiki', p.links?.wiki);
  add('discord', 'Discord', p.links?.discord);
  for (const d of p.donations || []) {
    const platform = d.platform && !/^other$/i.test(d.platform) ? d.platform : nameLink(d.url)[0] === 'donate' ? nameLink(d.url)[1] : '';
    add('donate', platform ? `Donate on ${platform}` : 'Donate', d.url);
  }
  for (const s of p.socialLinks || []) {
    const [kind, label] = nameLink(s.url, s.type);
    add(kind, kind === 'donate' ? `Donate on ${label}` : label, s.url);
  }
  return out.sort((a, b) => LINK_ORDER.indexOf(a.kind) - LINK_ORDER.indexOf(b.kind));
}

/** A license for people: "All rights reserved" instead of LicenseRef-All-Rights-Reserved; custom ones keep their link. */
function licenseInfo({ id, name, url } = {}) {
  const raw = id || name;
  if (!raw) return null;
  const link = url && isWebUrl(url) ? url : null;
  if (/^LicenseRef-All-Rights-Reserved$/i.test(id || '') || /^all rights reserved$/i.test(raw)) return { label: 'All rights reserved', url: null, custom: false };
  if (/^LicenseRef-/i.test(id || '')) {
    const label = name && !/^LicenseRef-/i.test(name) ? name : String(id).slice('LicenseRef-'.length).replace(/[-_]+/g, ' ');
    return { label: label || 'Custom license', url: link, custom: true };
  }
  if (/^custom license$/i.test(raw)) return { label: 'Custom license', url: link, custom: true };
  return { label: id || name, title: name && name !== id ? name : null, url: link, custom: false };
}

/** The newest file for the newest Minecraft version, from normalised versions (any order). */
function latestFile(versions) {
  let best = null;
  for (const v of versions || []) {
    const gv = (v.gameVersions || []).filter((g) => RELEASE_ID.test(g)).sort(cmpVersion).pop();
    if (!gv) continue;
    const d = best ? cmpVersion(gv, best.gameVersion) : 1;
    // Same Minecraft version: the later upload; without dates (CurseForge's index), the bigger file id.
    const later = () => (v.date && best.date ? Date.parse(v.date) > Date.parse(best.date) : Number(v.id) > Number(best.id));
    const newer = d > 0 || (d === 0 && later());
    if (newer) best = { id: v.id, name: v.name || v.versionNumber || '', versionNumber: v.versionNumber || '', gameVersion: gv, loaders: (v.loaders || []).map(loaderLabel), releaseType: v.releaseType || 'release', date: v.date || null };
  }
  return best;
}

/** CurseForge's latestFilesIndexes (+ latestFiles for the dates) as version-like entries for latestFile(). */
function cfLatestFiles(p) {
  const byFile = new Map();
  for (const ix of p.latestFilesIndexes || []) {
    if (!byFile.has(ix.fileId)) {
      const f = (p.latestFiles || []).find((x) => String(x.id) === String(ix.fileId));
      byFile.set(ix.fileId, { id: ix.fileId, name: f?.displayName || ix.filename || '', versionNumber: '', gameVersions: [], loaders: [], releaseType: CF_RELEASE[ix.releaseType] || 'release', date: f?.fileDate || null });
    }
    const e = byFile.get(ix.fileId);
    if (ix.gameVersion && !e.gameVersions.includes(ix.gameVersion)) e.gameVersions.push(ix.gameVersion);
    const l = CF_LOADER[ix.modLoader];
    if (l && !e.loaders.includes(l)) e.loaders.push(l);
  }
  return [...byFile.values()];
}

const cfLatest = (p) => latestFile(cfLatestFiles(p));

/** The tags people read: the project's categories, without loader names. */
function projectTags(p) {
  const loaders = new Set([...(p.loaders || []), 'fabric', 'quilt', 'forge', 'neoforge', 'minecraft', 'iris', 'optifine', 'canvas', 'vanilla', 'datapack']);
  const raw = [...(p.categories || []), ...(p.additionalCategories || [])];
  const names = p.source === 'modrinth' ? raw.filter((c) => !loaders.has(c)).map(niceName) : raw;
  return [...new Set(names.filter(Boolean))];
}

/** Modrinth's team + organization as [{ name, role, avatar, url }], organization first, owner next. */
function modrinthCreators(members, org) {
  const out = [];
  if (org?.name) out.push({ name: org.name, role: 'Organization', avatar: org.icon_url || null, url: org.slug ? `https://modrinth.com/organization/${org.slug}` : null });
  const sorted = [...(members || [])].sort((a, b) => (b.is_owner ? 1 : 0) - (a.is_owner ? 1 : 0) || (a.ordering ?? 0) - (b.ordering ?? 0));
  for (const m of sorted) {
    const name = m.user?.username;
    if (!name || out.some((c) => c.name === name)) continue;
    out.push({ name, role: m.is_owner ? 'Owner' : (m.role || 'Member'), avatar: m.user?.avatar_url || null, url: `https://modrinth.com/user/${encodeURIComponent(name)}` });
  }
  return out;
}

function cfCreators(p) {
  return (p.authorList || []).map((a, i) => ({ name: a.name, role: i === 0 ? 'Owner' : 'Author', avatar: a.avatar || null, url: a.url && isWebUrl(a.url) ? a.url : null }));
}

/**
 * The info panel's sections, each present only when there is something to show:
 * { compat: { versions: { shown, more }, loaders, sides }, links, tags, creators, details, latest, extrasPending }.
 * `known`: Mojang's release ids, for grouping versions. Modrinth's creators and latest file come later (projectExtras).
 */
function projectInfo(p, { known = null } = {}) {
  const info = {};
  const labels = groupGameVersions(p.gameVersions, known);
  const loaders = (p.source === 'curseforge'
    ? [...new Set((p.latestFilesIndexes || []).map((i) => CF_LOADER[i.modLoader]).filter(Boolean))]
    : (p.loaders || []).filter((l) => l !== 'minecraft')).map(loaderLabel);
  const sides = p.source === 'modrinth' ? sidesLabel(p) : null;
  if (labels.length || loaders.length || sides) info.compat = { versions: labels.length ? splitVersions(labels) : null, loaders: [...new Set(loaders)], sides };
  const links = projectLinks(p);
  if (links.length) info.links = links;
  const tags = projectTags(p);
  if (tags.length) info.tags = tags;
  const details = {};
  if (Number.isFinite(p.downloads)) details.downloads = p.downloads;
  const lic = p.source === 'modrinth' ? licenseInfo({ id: p.license, name: p.licenseName, url: p.licenseUrl }) : licenseInfo({ name: p.license });
  if (lic) details.license = lic;
  const created = p.source === 'modrinth' ? p.published : p.created;
  const updated = p.source === 'modrinth' ? p.updated : (p.released || p.updated);
  if (created) details.created = created;
  if (updated) details.updated = updated;
  if (p.id !== undefined && p.id !== null) details.id = String(p.id);
  if (Object.keys(details).length) info.details = details;
  if (p.source === 'curseforge') {
    const creators = cfCreators(p);
    if (creators.length) info.creators = creators;
    const latest = cfLatest(p);
    if (latest) info.latest = latest;
  } else {
    info.extrasPending = true; // creators + latest file: one more round of requests, shown when they arrive
  }
  return info;
}

/** Gallery pictures in the site's order: [{ thumb, full, title, description, date }]. */
function galleryOf(p) {
  const ok = (u) => isWebUrl(u) || /^data:image\/(png|jpeg|gif|webp);base64,/.test(u || '');
  return [...(p.gallery || [])]
    .sort((a, b) => (a.ordering ?? 0) - (b.ordering ?? 0))
    .filter((g) => ok(g.url) || ok(g.full))
    .map((g) => ({ thumb: ok(g.url) ? g.url : g.full, full: ok(g.full) ? g.full : g.url, title: g.title || null, description: g.description || null, date: g.date || null }));
}

// ---- description: embedded videos become link cards (iframes never reach the page)

const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescAttr = (s) => String(s).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** The 11-character video id of a YouTube embed or watch link, or null. */
function youtubeId(src) {
  let u;
  try { u = new URL(String(src).replace(/^\/\//, 'https://')); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  let id = null;
  if (/^youtube(-nocookie)?\.com$/.test(host)) {
    const m = u.pathname.match(/^\/(?:embed|v|shorts|live)\/([\w-]{11})/);
    id = m ? m[1] : u.searchParams.get('v');
  } else if (host === 'youtu.be') {
    id = u.pathname.slice(1, 12);
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

const PLAY_SVG = '<svg viewBox="0 0 68 48" width="68" height="48" aria-hidden="true"><path d="M66.5 7.7A8.5 8.5 0 0 0 60.5 1.7C55.2.3 34 .3 34 .3S12.8.3 7.5 1.7A8.5 8.5 0 0 0 1.5 7.7C.1 13 .1 24 .1 24s0 11 1.4 16.3a8.5 8.5 0 0 0 6 6c5.3 1.4 26.5 1.4 26.5 1.4s21.2 0 26.5-1.4a8.5 8.5 0 0 0 6-6C67.9 35 67.9 24 67.9 24s0-11-1.4-16.3z" fill="#f00"/><path d="M45 24 27 14v20" fill="#fff"/></svg>';

const OUT_SVG = '<svg class="jx-out" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';

function videoCard(id) {
  const watch = `https://www.youtube.com/watch?v=${id}`;
  return `<a class="jx-embed jx-video" href="${watch}" target="_blank" rel="noopener noreferrer">`
    + `<span class="jx-thumb"><img src="https://i.ytimg.com/vi/${id}/hqdefault.jpg" alt="" loading="lazy" referrerpolicy="no-referrer">${PLAY_SVG}</span>`
    + `<span class="jx-label">Watch on YouTube${OUT_SVG}</span></a>`;
}

function linkCard(url) {
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* checked before */ }
  return `<a class="jx-embed jx-link" href="${escAttr(url)}" target="_blank" rel="noopener noreferrer"><span class="jx-label">Open link</span><span class="jx-host">${escAttr(host)}</span></a>`;
}

/** Every <iframe> in a description becomes a card: YouTube -> thumbnail + "Watch on YouTube", anything else -> "Open link". */
function embedsToCards(html) {
  if (!html) return '';
  let out = String(html).replace(/<iframe\b([^>]*)>(?:[\s\S]*?<\/iframe\s*>)?/gi, (_m, attrs) => {
    const m = attrs.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const src = m ? unescAttr((m[1] ?? m[2] ?? m[3] ?? '').trim()).replace(/^\/\//, 'https://') : '';
    const yt = src && youtubeId(src);
    if (yt) return videoCard(yt);
    return src && isWebUrl(src) ? linkCard(src) : '';
  });
  out = out.replace(/<\/?iframe\b[^>]*>/gi, ''); // stray or broken tags: never leave one behind
  // A picture that links to a YouTube video (Markdown's [![Video](thumbnail)](watch link)) gets the same card, so it reads as a video.
  out = out.replace(/<a\b([^>]*)>\s*(<img\b[^>]*>)\s*<\/a\s*>/gi, (whole, attrs) => {
    const m = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const yt = m && youtubeId(unescAttr((m[1] ?? m[2] ?? m[3] ?? '').trim()));
    return yt ? videoCard(yt) : whole;
  });
  return out;
}

/** The description as HTML for the sandboxed frame. */
function descriptionHtml(p) {
  if (!p?.body) return '';
  const html = p.bodyFormat === 'markdown' ? marked.parse(p.body, { gfm: true, breaks: false }) : p.body;
  return embedsToCards(html);
}

// ---- the parts that need more requests: Modrinth's creators and latest file. Fetched once per project.

const extrasCache = new Map();
const EXTRAS_MAX = 100;

async function projectExtras(sources, source, id) {
  const key = `${source}:${id}`;
  if (extrasCache.has(key)) return extrasCache.get(key);
  if (source !== 'modrinth') return {};
  const mr = sources.modrinth;
  const [members, org, versions] = await Promise.all([
    mr.members(id).catch(() => null),
    mr.organization(id).catch(() => null),
    mr.versions(id).catch(() => null),
  ]);
  const out = {};
  if (members || org) { const c = modrinthCreators(members, org); if (c.length) out.creators = c; }
  if (versions) { const l = latestFile(versions); if (l) out.latest = l; }
  if (members && versions) { // only keep complete answers; a failed request is tried again next time
    if (extrasCache.size >= EXTRAS_MAX) extrasCache.delete(extrasCache.keys().next().value);
    extrasCache.set(key, out);
  }
  return out;
}

module.exports = {
  groupGameVersions, splitVersions, sidesLabel, projectLinks, licenseInfo, latestFile, cfLatest, projectTags, modrinthCreators,
  projectInfo, galleryOf, youtubeId, embedsToCards, descriptionHtml, projectExtras, extrasCache, cmpVersion,
};
