'use strict';
// The Worlds tab: the worlds in an instance's saves/ folder, what their level.dat records (data packs, and on Forge /
// NeoForge the mods that were loaded), turning a world's own data packs on or off, and zip backups.
// level.dat is only ever read. Data packs are turned off by moving them out of datapacks/ into DISABLED_DIR, which the
// game ignores; nothing here writes to a world while the game has it open (main.js checks, and so does inUse()).
// Plain Node, no Electron.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const { exists, ensureDir, safeJoin, sniffImage, readJson, writeJson } = require('./util');
const { dirSize } = require('./storage');
const { checkSpace } = require('./space');
const { parseNbt, compareWorld } = require('./content/worldcopy');
const { openJar } = require('./content/jarfile');
const { readJar, collect } = require('./content/modreqs');
const { createZip } = require('./zipwrite');

const DISABLED_DIR = 'datapacks-disabled';
const GAME_MODES = ['survival', 'creative', 'adventure', 'spectator'];
const MAX_LEVEL_DAT = 64 * 1024 * 1024;
const MAX_ICON = 512 * 1024;
/** Data packs that come with Minecraft itself (feature packs included). */
const MINECRAFT_PACKS = new Set(['vanilla', 'bundle', 'trade_rebalance', 'update_1_19', 'update_1_20', 'update_1_21', 'winter_drop', 'minecart_improvements', 'redstone_experiments', 'tests']);
/** Packs a loader adds for itself (Fabric API's "Fabric Mods" group pack), not one mod's. */
const LOADER_PACKS = new Set(['fabric', 'quilt', 'mod_data']);
/** A Fabric / Quilt mod id. Anything else in the list ("Supplementaries Generated Pack", "x.zip") is a pack a mod made, not a mod. */
const FABRIC_ID = /^[a-z][a-z0-9_-]{1,63}$/;
/** Mod ids that are the game or the loader itself, not mods anyone installs. */
const BUILTIN_IDS = new Set(['minecraft', 'forge', 'neoforge', 'fml', 'javafml', 'lowcodefml', 'mcp', 'fmlcore', 'mixinextras']);

const envOf = (inst) => ({ loader: inst?.loader?.type || 'vanilla', loaderVersion: inst?.loader?.version || null, mcVersion: inst?.mcVersion });

// ---------------------------------------------------------------- reading a world

/** The root compound of a world's level.dat (gzip-compressed NBT), or null when it is missing or unreadable. */
async function readLevel(worldDir) {
  try {
    const p = path.join(worldDir, 'level.dat');
    const st = await fsp.stat(p);
    if (!st.isFile() || st.size > MAX_LEVEL_DAT) return null;
    const raw = await fsp.readFile(p);
    let data;
    try { data = zlib.gunzipSync(raw, { maxOutputLength: 4 * MAX_LEVEL_DAT }); } catch { data = raw; }
    return parseNbt(data);
  } catch { return null; }
}

/**
 * True when Minecraft seems to have the world open: the game keeps session.lock locked while it plays, and on Windows
 * reading a locked file fails. Only a hint on top of Junction's own "is it running" check (other launchers, a server).
 */
async function inUse(worldDir) {
  let fh;
  try {
    fh = await fsp.open(path.join(worldDir, 'session.lock'), 'r');
    await fh.read(Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch (e) {
    return ['EBUSY', 'EPERM', 'EACCES'].includes(e.code);
  } finally { await fh?.close().catch(() => {}); }
}

async function iconOf(worldDir) {
  try {
    const p = path.join(worldDir, 'icon.png');
    const st = await fsp.stat(p);
    if (!st.isFile() || st.size > MAX_ICON) return null;
    const buf = await fsp.readFile(p);
    return sniffImage(buf)?.mime === 'image/png' ? `data:image/png;base64,${buf.toString('base64')}` : null;
  } catch { return null; }
}

/** The plain facts of a world: name, game mode, last played, version, icon. */
async function summary(worldDir, folder, root, { size = true } = {}) {
  const d = root?.Data || {};
  const hardcore = Boolean(d.hardcore ?? d.difficulty_settings?.hardcore);
  const mode = GAME_MODES[d.GameType] || null;
  let lastPlayed = typeof d.LastPlayed === 'number' && d.LastPlayed > 0 ? d.LastPlayed : null;
  if (!lastPlayed) lastPlayed = (await fsp.stat(path.join(worldDir, 'level.dat')).catch(() => null))?.mtimeMs || null;
  const v = d.Version;
  return {
    folder,
    name: typeof d.LevelName === 'string' && d.LevelName.trim() ? d.LevelName : folder,
    gameMode: hardcore ? 'hardcore' : mode,
    lastPlayed,
    version: v && typeof v.Name === 'string' ? v.Name : null,
    snapshot: Boolean(v?.Snapshot),
    size: size ? await dirSize(worldDir) : null,
    icon: await iconOf(worldDir),
    readable: Boolean(root),
  };
}

const differs = (w, mc) => Boolean(w.version && mc && w.version !== String(mc));
const missingCount = (mods) => (mods?.list || []).filter((m) => m.status === 'missing').length;

/**
 * The warning for a world saved in another Minecraft version than the instance's, or null.
 * { kind: 'older' | 'newer' | 'other', level: 'bad' (Hardcore, or mods are missing) | 'warn', text }
 */
function versionWarning(w, mc, missing = 0) {
  if (!differs(w, mc)) return null;
  const kind = compareWorld({ name: w.version, snapshot: w.snapshot }, mc);
  if (kind === 'same') return null;
  const text = kind === 'older' ? `Made in ${w.version}. Opening it in ${mc} upgrades it for good, and it can't go back. Back it up first.`
    : kind === 'newer' ? `Made in ${w.version}, which is newer than ${mc}. Minecraft may refuse to open it here, or lose what the newer version added. Back it up first.`
    : `Made in ${w.version}, not ${mc}. Opening it here can change it for good. Back it up first.`;
  return { kind: kind === 'unknown' ? 'other' : kind, level: w.gameMode === 'hardcore' || missing > 0 ? 'bad' : 'warn', text };
}

/** Every world in a game folder's saves/, last played first. With `inst`, worlds from another Minecraft version get a `warning`. */
async function listWorlds(gameDir, inst = null, opts = {}) {
  const saves = path.join(gameDir, 'saves');
  const out = [];
  let installed;
  for (const e of await fsp.readdir(saves, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    const dir = path.join(saves, e.name);
    if (!(await exists(path.join(dir, 'level.dat')))) continue;
    const root = await readLevel(dir);
    const w = await summary(dir, e.name, root);
    if (inst && root && differs(w, inst.mcVersion)) {
      // Only a world from another version needs its mods compared (for the warning's colour); the jars are read once.
      const env = envOf(inst);
      if (installed === undefined) installed = env.loader === 'vanilla' ? null : await installedMods(gameDir, env, opts);
      w.warning = versionWarning(w, inst.mcVersion, missingCount(modsUsed(root, env, installed)));
    }
    out.push(w);
  }
  return out.sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0) || a.name.localeCompare(b.name));
}

/** The world folder for a name from the renderer: one folder directly inside saves/, never anything else. */
function worldDirOf(gameDir, folder) {
  const name = String(folder || '');
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error('That world could not be found.');
  return safeJoin(path.join(gameDir, 'saves'), name);
}

// ---------------------------------------------------------------- data packs

/** Where a pack named in level.dat comes from. */
function packSource(id) {
  if (id.startsWith('file/')) return 'world';
  if (MINECRAFT_PACKS.has(id)) return 'minecraft';
  return 'mod';
}

/** Does a data pack (zip or folder) change world generation? Turning such a pack off can break terrain that exists. */
async function changesWorldgen(p, isDir) {
  const hit = (rel) => /^data\/[^/]+\/(worldgen|dimension|dimension_type)\//.test(rel);
  if (!isDir) {
    try { return openJar(await fsp.readFile(p)).names.some(hit); } catch { return false; }
  }
  for (const ns of await fsp.readdir(path.join(p, 'data'), { withFileTypes: true }).catch(() => [])) {
    if (!ns.isDirectory()) continue;
    for (const sub of ['worldgen', 'dimension', 'dimension_type']) if (await exists(path.join(p, 'data', ns.name, sub))) return true;
  }
  return false;
}

async function packEntries(dir) {
  const out = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const isDir = e.isDirectory();
    if (!isDir && !(e.isFile() && /\.zip$/i.test(e.name))) continue;
    out.push({ name: e.name, isDir, full: path.join(dir, e.name) });
  }
  return out;
}

/**
 * The world's own data packs (its datapacks/ folder, plus the ones Junction turned off) with what level.dat says
 * about each, and every pack level.dat lists.
 *   state: 'on' | 'new' (not opened since it was added: it turns on next time) | 'off-game' (turned off inside
 *          Minecraft) | 'off' (turned off by Junction)
 *   canToggle + why: whether Junction may switch it, and the reason when not.
 */
async function dataPacks(worldDir, root) {
  const dp = root?.Data?.DataPacks || {};
  const enabled = (Array.isArray(dp.Enabled) ? dp.Enabled : []).map(String);
  const disabled = (Array.isArray(dp.Disabled) ? dp.Disabled : []).map(String);
  const inList = (list, name) => list.includes(`file/${name}`) || list.includes(name);
  const files = [];
  for (const e of await packEntries(path.join(worldDir, 'datapacks'))) {
    const worldgen = await changesWorldgen(e.full, e.isDir);
    const state = inList(enabled, e.name) ? 'on' : inList(disabled, e.name) ? 'off-game' : 'new';
    let why = null;
    if (state === 'off-game') why = `Turned off inside Minecraft. Turn it on there (or with /datapack enable "file/${e.name}"): Junction doesn't change level.dat.`;
    else if (worldgen) why = 'This pack changes world generation. Turning it off can break the parts of the world it already made, so Junction leaves it on.';
    files.push({ name: e.name, kind: e.isDir ? 'folder' : 'zip', state, worldgen, canToggle: !why, why, size: e.isDir ? await dirSize(e.full) : (await fsp.stat(e.full)).size });
  }
  for (const e of await packEntries(path.join(worldDir, DISABLED_DIR))) {
    if (files.some((f) => f.name === e.name)) continue; // the same name is back in datapacks/: that one counts
    files.push({ name: e.name, kind: e.isDir ? 'folder' : 'zip', state: 'off', worldgen: await changesWorldgen(e.full, e.isDir), canToggle: true, why: null, size: e.isDir ? await dirSize(e.full) : (await fsp.stat(e.full)).size });
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  const listed = [
    ...enabled.map((id) => ({ id, enabled: true, source: packSource(id) })),
    ...disabled.map((id) => ({ id, enabled: false, source: packSource(id) })),
  ];
  return { files, listed, recorded: Array.isArray(dp.Enabled) || Array.isArray(dp.Disabled) };
}

/** Turns one of the world's own data packs on or off by moving it between datapacks/ and DISABLED_DIR. */
async function setDataPack(gameDir, folder, name, on) {
  const worldDir = worldDirOf(gameDir, folder);
  if (await inUse(worldDir)) throw new Error('Minecraft has this world open. Close the game first.');
  const packs = await dataPacks(worldDir, await readLevel(worldDir));
  const pack = packs.files.find((f) => f.name === String(name));
  if (!pack) throw new Error('That data pack is no longer there. The list has been refreshed.');
  if (!pack.canToggle) throw new Error(pack.why);
  if ((pack.state === 'off') === !on) return { changed: false };
  const from = safeJoin(path.join(worldDir, on ? DISABLED_DIR : 'datapacks'), pack.name);
  const toDir = path.join(worldDir, on ? 'datapacks' : DISABLED_DIR);
  const to = safeJoin(toDir, pack.name);
  if (await exists(to)) throw new Error(`There is already a "${pack.name}" in ${on ? 'datapacks' : DISABLED_DIR}. Move one of them away first.`);
  await ensureDir(toDir);
  await fsp.rename(from, to);
  if (!on) {
    // Leave a note for anyone who finds the folder.
    const note = path.join(toDir, 'README.txt');
    if (!(await exists(note))) await fsp.writeFile(note, 'Data packs that Junction turned off for this world. Minecraft does not load anything in this folder.\r\nTurn them back on in Junction (Worlds tab), or move them back into the datapacks folder yourself.\r\n').catch(() => {});
  }
  return { changed: true };
}

// ---------------------------------------------------------------- mods

/** The mod list Forge / NeoForge write into level.dat ({ modId, version }), or null when there is none. */
function recordedMods(root) {
  const fml = root?.fml || root?.FML || root?.Data?.fml || root?.Data?.FML;
  const list = fml?.LoadingModList || fml?.ModList;
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const m of list) {
    const modId = String(m?.ModId ?? m?.modid ?? '').trim();
    if (modId) out.push({ modId, version: String(m.ModVersion ?? m.version ?? '') });
  }
  return out;
}

/**
 * Mod ids the instance's mods folder provides (nested jars included), switched on and switched off.
 * `enabledFiles`: [{ rel, jar }] already read (or a function giving them) (main passes DepFix's cached scan); otherwise the jars are read here.
 */
async function installedMods(gameDir, env, { enabledFiles } = {}) {
  const dir = path.join(gameDir, 'mods');
  const names = (await fsp.readdir(dir).catch(() => [])).sort();
  const read = (n) => ({ rel: `mods/${n}`, jar: readJar(path.join(dir, n)) });
  const given = typeof enabledFiles === 'function' ? await enabledFiles() : enabledFiles;
  const on = given || names.filter((n) => /\.jar$/i.test(n)).map(read);
  const off = names.filter((n) => /\.jar\.disabled$/i.test(n)).map(read);
  const enabled = collect(on, env).provided;
  // Read together with the switched-on mods, so Sinytra Connector (if it is on) counts for switched-off Fabric mods too.
  const disabled = new Map([...collect([...on, ...off], env).provided].filter(([id]) => !enabled.has(id)));
  return { enabled, disabled };
}

/** Sinytra Connector turns "-" in Fabric mod ids into "_", so the world records "mebahels_api" for "mebahels-api". */
const idKey = (id) => String(id).toLowerCase().replace(/-/g, '_');
const byKey = (map) => new Map([...(map || new Map())].map(([id, p]) => [idKey(id), p]));

/**
 * What the world records about mods, compared with the instance.
 *   recorded: false + why: the loader keeps no list (Fabric, Quilt), or the world was never opened with this loader.
 *   list: [{ modId, version, status: 'installed' | 'disabled' | 'missing', installedVersion, name }]
 */
function modsUsed(root, env, installed) {
  if (env.loader === 'vanilla') return { recorded: false, why: 'Vanilla Minecraft has no mods.', list: [] };
  if (env.loader === 'fabric' || env.loader === 'quilt') return fabricMods(root, installed);
  const rec = recordedMods(root);
  const loaderName = env.loader === 'neoforge' ? 'NeoForge' : 'Forge';
  if (!rec) return { recorded: false, why: `This world has no list of mods yet. ${loaderName} writes one the first time it saves the world.`, list: [] };
  const list = [];
  const onMap = byKey(installed?.enabled);
  const offMap = byKey(installed?.disabled);
  for (const m of rec) {
    if (BUILTIN_IDS.has(m.modId)) continue;
    const on = onMap.get(idKey(m.modId));
    const off = offMap.get(idKey(m.modId));
    const have = on || off;
    list.push({
      modId: m.modId, version: m.version,
      status: on ? 'installed' : off ? 'disabled' : 'missing',
      installedVersion: have?.version || null,
      name: have?.name || null,
      file: have ? String(have.rel).replace(/^mods\//, '') : null,
    });
  }
  const order = { missing: 0, disabled: 1, installed: 2 };
  list.sort((a, b) => order[a.status] - order[b.status] || a.modId.localeCompare(b.modId));
  return { recorded: true, why: null, from: 'loader', list };
}

const CLIENT_NOTE = "Mods that only change the client (like Sodium) don't show up here.";

/**
 * Fabric and Quilt keep no mod list, but every mod with game content (recipes, loot, tags, worldgen) is a data pack
 * named after its mod id in level.dat's DataPacks. "mod:sub" packs go under their mod; so does "mod/sub" when that
 * mod is installed (otherwise it can't be told from a pack another mod generated).
 */
function fabricMods(root, installed) {
  const dp = root?.Data?.DataPacks;
  const enabled = Array.isArray(dp?.Enabled) ? dp.Enabled.map(String) : null;
  const disabled = Array.isArray(dp?.Disabled) ? dp.Disabled.map(String) : null;
  if (!enabled && !disabled) return { recorded: false, why: "This loader doesn't record which mods a world uses, and this world lists no data packs.", list: [] };
  const onMap = byKey(installed?.enabled);
  const offMap = byKey(installed?.disabled);
  const known = (id) => onMap.has(idKey(id)) || offMap.has(idKey(id));
  const mods = new Map();
  const add = (id, inWorld) => {
    if (id.startsWith('file/') || MINECRAFT_PACKS.has(id) || LOADER_PACKS.has(id)) return;
    let modId = id; let sub = null;
    const colon = id.indexOf(':');
    if (colon > 0) { modId = id.slice(0, colon); sub = id.slice(colon + 1); }
    else if (id.includes('/')) {
      const first = id.split('/')[0];
      if (!known(first)) return;
      modId = first; sub = id.slice(first.length + 1);
    }
    if (!FABRIC_ID.test(modId) || LOADER_PACKS.has(modId)) return;
    const m = mods.get(modId) || { modId, packs: [], on: false };
    if (sub) m.packs.push({ id: sub, enabled: inWorld });
    if (inWorld) m.on = true;
    mods.set(modId, m);
  };
  for (const id of enabled || []) add(id, true);
  for (const id of disabled || []) add(id, false);
  const list = [];
  for (const m of mods.values()) {
    const on = onMap.get(idKey(m.modId));
    const off = offMap.get(idKey(m.modId));
    const have = on || off;
    list.push({
      modId: m.modId, version: null,
      status: on ? 'installed' : off ? 'disabled' : 'missing',
      installedVersion: have?.version || null,
      name: have?.name || null,
      file: have ? String(have.rel).replace(/^mods\//, '') : null,
      subPacks: m.packs.map((p) => p.id),
      offInWorld: !m.on, // only listed under Disabled
    });
  }
  const order = { missing: 0, disabled: 1, installed: 2 };
  list.sort((a, b) => order[a.status] - order[b.status] || a.modId.localeCompare(b.modId));
  return { recorded: true, why: null, from: 'datapacks', note: CLIENT_NOTE, list };
}

// ---------------------------------------------------------------- names from Modrinth

const NAMES_FORMAT = 1;
const FOUND_DAYS = 30; // a name found on Modrinth is asked again after this long
const MISSING_DAYS = 7; // and an id Modrinth doesn't know, after this
const searchUrl = (id) => `https://modrinth.com/mods?q=${encodeURIComponent(id)}`;
const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const MAX_SEARCHES = 25; // per lookup; the rest are asked the next time the page opens
/** The slugs a mod id may have on Modrinth: itself, and with "_" as "-" (toms_storage is toms-storage). */
const slugsFor = (id) => [...new Set([String(id).toLowerCase(), String(id).toLowerCase().replace(/_/g, '-')])];

/**
 * Looks mod ids up on Modrinth: by slug first, then (for ids no slug matched) with a search whose hit only counts when
 * its slug or title, without spaces and dashes, is the id (wilderwild -> "Wilder Wild"). Remembered in the cache folder. Returns Map id -> { projectId, title, slug, url,
 * icon } or null (Modrinth has no mod by that name). An id whose lookup failed (offline) is left out of the map.
 */
async function lookupModNames(ctx, modrinth, ids, { now = Date.now() } = {}) {
  const file = path.join(ctx.paths.cache, 'worlds', 'modrinth-names.json');
  const saved = await readJson(file, null);
  const cache = saved?.format === NAMES_FORMAT && saved.ids && typeof saved.ids === 'object' ? saved.ids : {};
  const out = new Map();
  const ask = [];
  for (const id of [...new Set(ids.map(String))]) {
    const c = cache[id];
    const days = c ? (now - c.at) / 86400000 : Infinity;
    if (c && days < (c.hit ? FOUND_DAYS : MISSING_DAYS)) out.set(id, c.hit);
    else ask.push(id);
  }
  if (ask.length) {
    let projects = null;
    try { projects = await modrinth.projects([...new Set(ask.flatMap(slugsFor))]); } catch { /* offline: no names this time */ }
    if (projects) {
      const bySlug = new Map(projects.filter((p) => p?.slug && p.type === 'mod').map((p) => [String(p.slug).toLowerCase(), p]));
      let searches = 0;
      for (const id of ask) {
        const p = slugsFor(id).map((s) => bySlug.get(s)).find(Boolean);
        let hit = p ? { projectId: p.id, title: p.title, slug: p.slug, url: p.url, icon: p.icon || null } : null;
        if (!hit) {
          if (++searches > MAX_SEARCHES) continue;
          try { hit = await searchByName(modrinth, id); } catch { continue; } // offline or refused: ask again next time
        }
        cache[id] = { at: now, hit };
        out.set(id, hit);
      }
      await ensureDir(path.dirname(file));
      await writeJson(file, { format: NAMES_FORMAT, ids: cache }).catch(() => {});
    }
  }
  return out;
}

/**
 * Modrinth searches for a mod id; a hit only counts when its slug or title is the id give or take spaces, dashes and "_".
 * Ids written as one word ("wilderwild") find nothing as a whole, so the second search is for their first 5 letters.
 */
async function searchByName(modrinth, id) {
  const want = squash(id);
  const queries = [...new Set([String(id).replace(/[_-]+/g, ' ').trim(), want.length > 5 ? want.slice(0, 5) : null].filter(Boolean))];
  for (const q of queries) {
    const url = `https://api.modrinth.com/v2/search?query=${encodeURIComponent(q)}&facets=${encodeURIComponent(JSON.stringify([['project_type:mod']]))}&limit=20`;
    const r = await modrinth.ctx.http.json(url);
    const h = (r?.hits || []).find((x) => squash(x.slug) === want || squash(x.title) === want);
    if (h) return { projectId: h.project_id, title: h.title, slug: h.slug, url: `https://modrinth.com/mod/${h.slug}`, icon: h.icon_url || null };
  }
  return null;
}

/**
 * Puts Modrinth names and links on the mods that aren't installed, and (data-pack lists only) folds a pack whose id
 * starts with another listed mod's id and that Modrinth doesn't know (mr_dungeons_andtavernsdeserttempleoverhaul)
 * under that mod. Every entry gets `findUrl`: the Modrinth page, or a Modrinth search for the id.
 */
function withModrinth(mods, names) {
  if (!mods?.list?.length) return mods;
  let list = mods.list.map((m) => {
    const hit = m.status === 'installed' ? null : names.get(m.modId) || null;
    return { ...m, name: m.name || hit?.title || null, modrinth: hit, findUrl: hit?.url || searchUrl(m.modId) };
  });
  if (mods.from === 'datapacks') {
    const ids = list.map((m) => m.modId);
    const parentOf = (m) => (m.status !== 'installed' && names.get(m.modId) === null
      ? ids.filter((p) => p !== m.modId && m.modId.startsWith(p)).sort((a, b) => b.length - a.length)[0] : null);
    const moved = new Map();
    for (const m of list) { const p = parentOf(m); if (p) moved.set(m.modId, p); }
    const top = (id) => { let p = id; while (moved.has(p)) p = moved.get(p); return p; };
    list = list.filter((m) => !moved.has(m.modId)).map((m) => {
      const kids = [...moved.keys()].filter((k) => top(k) === m.modId);
      if (!kids.length) return m;
      const extra = kids.flatMap((k) => [k, ...(list.find((x) => x.modId === k).subPacks || [])]);
      return { ...m, subPacks: [...(m.subPacks || []), ...extra] };
    });
  }
  return { ...mods, list };
}

/**
 * Whether "Install missing mods" may show: only when the world was saved in the instance's own Minecraft version
 * (otherwise Junction can't pick the versions the world was made with), and only for mods found on Modrinth.
 */
function installPlan(w, mc, mods) {
  const missing = (mods?.list || []).filter((m) => m.status === 'missing');
  const found = missing.filter((m) => m.modrinth?.projectId);
  const base = { count: found.length, missing: missing.length, notFound: missing.filter((m) => !m.modrinth?.projectId).map((m) => m.modId) };
  if (!missing.length) return { ...base, show: false, why: null };
  if (!w.version || String(w.version) !== String(mc)) {
    return { ...base, show: false, why: w.version
      ? `"Install missing mods" is hidden because this world was saved in Minecraft ${w.version} and this instance runs ${mc}. Junction can't tell which versions of the mods fit the world then, so add them yourself if you're sure.`
      : '"Install missing mods" is hidden because this world doesn\'t say which Minecraft version saved it.' };
  }
  if (!found.length) return { ...base, show: false, why: "None of the missing mods were found on Modrinth by their id, so there's nothing Junction can install for you." };
  return { ...base, show: true, why: null };
}

/** Everything the world page shows. */
async function worldDetails(gameDir, folder, inst, opts = {}) {
  const worldDir = worldDirOf(gameDir, folder);
  if (!(await exists(path.join(worldDir, 'level.dat')))) throw new Error('That world could not be found. It may have been moved or deleted.');
  const root = await readLevel(worldDir);
  const env = envOf(inst);
  const installed = env.loader === 'vanilla' ? null : await installedMods(gameDir, env, opts);
  const info = root?.Data?.modpackInfo;
  const w = await summary(worldDir, folder, root);
  const mods = root ? modsUsed(root, env, installed) : { recorded: false, why: "Junction couldn't read this world's level.dat.", list: [] };
  return {
    ...w,
    warning: versionWarning(w, inst?.mcVersion, missingCount(mods)),
    modded: root?.Data ? Boolean(root.Data.WasModded) : null,
    brands: Array.isArray(root?.Data?.ServerBrands) ? root.Data.ServerBrands.map(String) : [],
    modpack: info && typeof info.modpackName === 'string' ? { name: info.modpackName, version: typeof info.modpackVersion === 'string' ? info.modpackVersion : null } : null,
    dataPacks: await dataPacks(worldDir, root),
    mods,
    open: await inUse(worldDir),
  };
}

// ---------------------------------------------------------------- backup

async function walk(dir, base = '') {
  const out = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...await walk(path.join(dir, e.name), rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

const stampOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}-${String(d.getMinutes()).padStart(2, '0')}-${String(d.getSeconds()).padStart(2, '0')}`;

/**
 * Zips a world into `backupRoot` as "<folder> <date time>.zip", the world folder at the top of the zip, so unzipping
 * it into saves/ puts the world back. session.lock is left out. Returns { file, files, bytes }.
 */
async function backupWorld(ctx, gameDir, folder, backupRoot, { report = () => {}, onCancel } = {}) {
  const worldDir = worldDirOf(gameDir, folder);
  if (!(await exists(path.join(worldDir, 'level.dat')))) throw new Error('That world could not be found. It may have been moved or deleted.');
  if (await inUse(worldDir)) throw new Error('Minecraft has this world open. Close the game first, so the backup has everything saved.');
  const files = (await walk(worldDir)).filter((rel) => rel !== 'session.lock');
  let total = 0;
  for (const rel of files) total += (await fsp.stat(path.join(worldDir, ...rel.split('/'))).catch(() => ({ size: 0 }))).size;
  if (ctx) {
    const space = await checkSpace(ctx, total);
    if (space?.notEnough) throw new Error(`Not enough free space for the backup: ${space.message}`);
  }
  await ensureDir(backupRoot);
  const out = path.join(backupRoot, `${folder} ${stampOf(new Date())}.zip`);
  const zip = await createZip(out);
  let cancelled = false;
  onCancel?.(() => { cancelled = true; });
  let done = 0;
  try {
    for (const rel of files) {
      if (cancelled) throw new Error('Cancelled');
      const full = path.join(worldDir, ...rel.split('/'));
      if (!(await exists(full))) continue; // removed meanwhile
      await zip.add(`${folder}/${rel}`, full);
      done += (await fsp.stat(full)).size;
      report(total ? done / total : 0, rel);
    }
    const r = await zip.finish();
    report(1, 'Done');
    return { file: out, files: r.files, bytes: r.bytes };
  } catch (e) {
    await zip.abort();
    throw e;
  }
}

module.exports = { lookupModNames, withModrinth, installPlan, versionWarning, fabricMods, DISABLED_DIR, readLevel, inUse, listWorlds, worldDirOf, worldDetails, dataPacks, setDataPack, recordedMods, installedMods, modsUsed, packSource, backupWorld };
