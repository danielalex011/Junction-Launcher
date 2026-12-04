'use strict';
// Made-up modpacks for combining two packs, used by mock-network.js (search "combo" under Modpacks) and by
// test/combos.test.js. Nothing here exists anywhere: the names, mods and version numbers are invented.
//
//   Fabric 26.1.2     Meadow Pack  + Orchard Pack   Windmill needs a newer Gears Lib than Meadow ships; Wild Hives breaks
//                                                   Beekeeper; Cider Press "conflicts" with Meadow Flowers (advice only).
//   Forge 1.20.1      Foundry Pack + Smithy Pack    Tongs needs a newer Anvil Lib than Foundry ships.
//   NeoForge 1.21.1   Rocket Pack  + Orbit Pack     Both ship Thrust Lib (Orbit's newer); Lander and Parachute are incompatible.
//   Fabric 1.21.1     Old Meadow Pack               Same loader as Meadow, another Minecraft version.
const crypto = require('crypto');
const AdmZip = require('adm-zip');

const FIXED_TIME = new Date(2026, 0, 1); // the same bytes (and hashes) in every process
const stable = (zip) => { for (const e of zip.getEntries()) e.header.time = FIXED_TIME; return zip.toBuffer(); };
const sha = (buf, algo) => crypto.createHash(algo).update(buf).digest('hex');
const json = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
const published = (days) => new Date(Date.UTC(2026, 5, 1) - days * 864e5).toISOString();

const SETUPS = {
  fabric: { loader: 'fabric', mc: '26.1.2', key: 'fabric-loader' },
  oldfabric: { loader: 'fabric', mc: '1.21.1', key: 'fabric-loader' },
  forge: { loader: 'forge', mc: '1.20.1', key: 'forge' },
  neoforge: { loader: 'neoforge', mc: '1.21.1', key: 'neoforge' },
};

// project id -> [mod id, name, setup, { version: what it declares }]
const MODS = {
  CMBGEARS: ['gearslib', 'Gears Lib', 'fabric', { '1.0': { depends: { minecraft: '~26.1' } }, '2.1': { depends: { minecraft: '~26.1' } } }],
  CMBFLOWERS: ['meadowflowers', 'Meadow Flowers', 'fabric', { '1.0': { depends: { gearslib: '>=1.0', minecraft: '>=26.1', fabricloader: '>=0.17.0' } } }],
  CMBBEEK: ['beekeeper', 'Beekeeper', 'fabric', { '1.0': {} }],
  CMBWIND: ['windmill', 'Windmill', 'fabric', { '2.0': { depends: { gearslib: '>=2.0', minecraft: '26.1.x' } } }],
  CMBCIDER: ['ciderpress', 'Cider Press', 'fabric', { '1.0': { conflicts: { meadowflowers: '*' } } }],
  CMBHIVES: ['wildhives', 'Wild Hives', 'fabric', { '1.0': { breaks: { beekeeper: '*' } } }],
  CMBHAY: ['haybales', 'Hay Bales', 'oldfabric', { '1.0': { depends: { minecraft: '1.21.1' } } }],

  CMBANVIL: ['anvillib', 'Anvil Lib', 'forge', { '3.1.4': [], '3.2.0': [] }],
  CMBSMELT: ['smelter', 'Smelter', 'forge', { '1.0': [['anvillib', '[3.1.4,)'], ['forge', '[47,)'], ['minecraft', '[1.20.1,1.21)']] }],
  CMBTONGS: ['tongs', 'Tongs', 'forge', { '1.2': [['anvillib', '[3.2.0,)'], ['minecraft', '[1.20,1.21)']] }],
  CMBQUENCH: ['quench', 'Quench', 'forge', { '1.0': [] }],

  CMBTHRUST: ['thrustlib', 'Thrust Lib', 'neoforge', { '1.4.0': [], '1.5.2': [] }],
  CMBBOOST: ['booster', 'Booster', 'neoforge', { '1.0': [['thrustlib', '[1.4,)'], ['neoforge', '[21.1,)']] }],
  CMBCHUTE: ['parachute', 'Parachute', 'neoforge', { '1.0': [] }],
  CMBSAT: ['satellite', 'Satellite', 'neoforge', { '2.0': [['thrustlib', '[1.5.0,)'], ['minecraft', '[1.21.1,1.22)']] }],
  CMBLANDER: ['lander', 'Lander', 'neoforge', { '1.0': [['parachute', '', 'incompatible']] }],
};

// project id -> pack
const PACKS = {
  CMBMEADOW: { name: 'Meadow Pack', setup: 'fabric', build: '0.17.3', mods: [['CMBGEARS', '1.0'], ['CMBFLOWERS', '1.0'], ['CMBBEEK', '1.0']] },
  CMBORCHARD: { name: 'Orchard Pack', setup: 'fabric', build: '0.17.5', mods: [['CMBWIND', '2.0'], ['CMBCIDER', '1.0'], ['CMBHIVES', '1.0']] },
  CMBOLDMEADOW: { name: 'Old Meadow Pack', setup: 'oldfabric', build: '0.16.5', mods: [['CMBHAY', '1.0']] },
  CMBFOUNDRY: { name: 'Foundry Pack', setup: 'forge', build: '47.2.0', mods: [['CMBANVIL', '3.1.4'], ['CMBSMELT', '1.0']] },
  CMBSMITHY: { name: 'Smithy Pack', setup: 'forge', build: '47.3.0', mods: [['CMBTONGS', '1.2'], ['CMBQUENCH', '1.0']] },
  CMBROCKET: { name: 'Rocket Pack', setup: 'neoforge', build: '21.1.200', mods: [['CMBTHRUST', '1.4.0'], ['CMBBOOST', '1.0'], ['CMBCHUTE', '1.0']] },
  CMBORBIT: { name: 'Orbit Pack', setup: 'neoforge', build: '21.1.209', mods: [['CMBTHRUST', '1.5.2'], ['CMBSAT', '2.0'], ['CMBLANDER', '1.0']] },
};

const toml = (modId, name, version, deps, neo) => [
  'modLoader="javafml"', 'license="MIT"', '[[mods]]', `modId="${modId}"`, `version="${version}"`, `displayName="${name}"`,
  ...deps.flatMap(([id, range, type = 'required']) => [`[[dependencies.${modId}]]`, `modId="${id}"`, neo ? `type="${type}"` : `mandatory=${type === 'required'}`, `versionRange="${range}"`, 'side="BOTH"']),
].join('\n');

function modJar(pid, version) {
  const [modId, name, setup, versions] = MODS[pid];
  const { loader } = SETUPS[setup];
  const zip = new AdmZip();
  if (loader === 'fabric') zip.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ schemaVersion: 1, id: modId, name, version, ...versions[version] })));
  else zip.addFile(loader === 'neoforge' ? 'META-INF/neoforge.mods.toml' : 'META-INF/mods.toml', Buffer.from(toml(modId, name, version, versions[version], loader === 'neoforge')));
  zip.addFile(`${modId}/Main.class`, Buffer.from(`made-up class ${modId} ${version}`));
  return stable(zip);
}

const files = new Map(); // url -> bytes
const byHash = new Map(); // sha1 -> version
const versionsOf = new Map(); // project id -> [version], newest first
const slug = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, '-');

function addVersion(pid, number, setup, filename, bytes, days) {
  const { loader, mc } = SETUPS[setup];
  const id = `${pid.toLowerCase()}v${number.replace(/\D/g, '')}`;
  const url = `https://cdn.modrinth.com/data/${pid}/versions/${id}/${filename}`;
  const v = {
    id, project_id: pid, name: number, version_number: number, game_versions: [mc], loaders: [loader], version_type: 'release', date_published: published(days), dependencies: [],
    files: [{ url, filename, hashes: { sha1: sha(bytes, 'sha1'), sha512: sha(bytes, 'sha512') }, size: bytes.length, primary: true }],
  };
  files.set(url, bytes);
  byHash.set(v.files[0].hashes.sha1, v);
  versionsOf.set(pid, [v, ...(versionsOf.get(pid) || [])]);
  return v;
}

for (const [pid, [modId, , setup, versions]] of Object.entries(MODS)) {
  Object.keys(versions).forEach((number, i, all) => addVersion(pid, number, setup, `${modId}-${number}.jar`, modJar(pid, number), (all.length - i) * 10));
}
for (const [pid, p] of Object.entries(PACKS)) {
  const { mc, key } = SETUPS[p.setup];
  const zip = new AdmZip();
  const list = p.mods.map(([mod, number]) => {
    const f = versionsOf.get(mod).find((v) => v.version_number === number).files[0];
    return { path: `mods/${f.filename}`, hashes: f.hashes, downloads: [f.url], fileSize: f.size, env: { client: 'required', server: 'required' } };
  });
  zip.addFile('modrinth.index.json', Buffer.from(JSON.stringify({ formatVersion: 1, game: 'minecraft', versionId: '1.0', name: p.name, dependencies: { minecraft: mc, [key]: p.build }, files: list })));
  zip.addFile(`overrides/config/${slug(p.name)}.toml`, Buffer.from(`pack = "${p.name}"`));
  addVersion(pid, '1.0', p.setup, `${slug(p.name)}.mrpack`, stable(zip), 3);
}

function project(pid) {
  const pack = PACKS[pid];
  const [, name, setup] = pack ? [null, pack.name, pack.setup] : MODS[pid];
  return {
    id: pid, slug: slug(name), title: name, project_type: pack ? 'modpack' : 'mod', icon_url: null, team: `team-${pid}`,
    description: `A made-up ${pack ? 'modpack' : 'mod'} for ${SETUPS[setup].loader} ${SETUPS[setup].mc}.`, downloads: 100, followers: 1,
    loaders: [SETUPS[setup].loader], game_versions: [SETUPS[setup].mc], client_side: 'required', server_side: 'required',
  };
}
const known = (pid) => Boolean(PACKS[pid] || MODS[pid]);

/** Search hits for the made-up packs. */
const hits = () => Object.entries(PACKS).map(([pid, p]) => ({
  project_id: pid, slug: slug(p.name), title: p.name, author: 'demo', description: project(pid).description, downloads: 100, follows: 1,
  icon_url: null, date_modified: published(3), project_type: 'modpack', display_categories: ['adventure'], versions: [SETUPS[p.setup].mc],
}));

/** The made-up part of Modrinth: a Response, or null when the request is about something else. */
function handle(url, opts = {}) {
  const { pathname, hostname, searchParams } = new URL(url);
  if (hostname === 'cdn.modrinth.com') return files.has(url) ? new Response(files.get(url)) : null;
  if (hostname !== 'api.modrinth.com') return null;
  if (pathname === '/v2/version_files' && opts.method === 'POST') {
    const found = Object.fromEntries((JSON.parse(opts.body).hashes || []).filter((h) => byHash.has(h)).map((h) => [h, byHash.get(h)]));
    return Object.keys(found).length ? json(found) : null;
  }
  if (pathname === '/v2/projects' || pathname === '/v2/versions') {
    const ids = JSON.parse(searchParams.get('ids') || '[]');
    if (pathname === '/v2/projects') return ids.some(known) ? json(ids.filter(known).map(project)) : null;
    const found = [...versionsOf.values()].flat().filter((v) => ids.includes(v.id));
    return found.length ? json(found) : null;
  }
  const one = pathname.match(/^\/v2\/version\/([^/]+)$/);
  if (one) { const v = [...versionsOf.values()].flat().find((x) => x.id === one[1]); return v ? json(v) : null; }
  const p = pathname.match(/^\/v2\/project\/([^/]+)(\/version)?$/);
  if (!p || !known(p[1])) return null;
  if (!p[2]) return json(project(p[1]));
  const want = (name) => JSON.parse(searchParams.get(name) || 'null');
  const [loaders, games] = [want('loaders'), want('game_versions')];
  return json(versionsOf.get(p[1]).filter((v) => (!loaders || v.loaders.some((l) => loaders.includes(l))) && (!games || v.game_versions.some((g) => games.includes(g)))));
}

module.exports = { handle, hits, PACKS, MODS, modJar };
