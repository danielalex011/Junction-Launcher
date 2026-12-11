'use strict';
// Fake network for offline UI work and screenshots. Load it with:
//   JUNCTION_FETCH_MOCK=<absolute path to this file> npm start
// Serves a small Mojang version list, Fabric loader versions, and canned
// Modrinth/CurseForge search results and versions. Everything else returns 503.
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const { fabricJar, demoSkin, makePng } = require('../test/helpers');
const combo = require('./mock-packs');
const json = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
const daysAgo = (d) => new Date(Date.now() - d * 864e5).toISOString();

const mr = (id, slug, title, author, desc, dl, cats) => ({
  project_id: id, slug, title, author, description: desc, downloads: dl, follows: dl / 300, icon_url: null,
  date_modified: daysAgo(3), project_type: 'mod', display_categories: cats, versions: ['26.1.2'],
});
const cf = (id, slug, name, author, summary, dl, cats) => ({
  id, slug, name, summary, authors: [{ name: author }], downloadCount: dl, classId: 6, dateModified: daysAgo(5),
  links: { websiteUrl: `https://www.curseforge.com/minecraft/mc-mods/${slug}` }, categories: cats.map((n) => ({ name: n })),
  latestFilesIndexes: [{ gameVersion: '26.1.2', fileId: 1, modLoader: 4 }],
});
// One tiny, distinct jar per project, so installs (e.g. "Send to instance") really download and verify.
const jars = new Map();
const jarFor = (pid) => { if (!jars.has(pid)) jars.set(pid, fabricJar(String(pid).toLowerCase(), String(pid), '0.9.5')); return jars.get(pid); };
const SIDES = { AANobbMI: ['required', 'unsupported'], gvQqBUqZ: ['required', 'required'], YL57xq9U: ['required', 'unsupported'], uCdwusMi: ['required', 'optional'] };
const mrProject = (id) => ({
  id, slug: String(id).toLowerCase(), title: { AANobbMI: 'Sodium', gvQqBUqZ: 'Lithium', YL57xq9U: 'Iris Shaders', uCdwusMi: 'Distant Horizons', OLDTW: 'Old Tweaks', BCAVE: 'Better Caves', ZOOMR: 'Zoomify' }[id] || id,
  project_type: 'mod', icon_url: null, team: `team-${id}`, client_side: (SIDES[id] || ['required', 'required'])[0], server_side: (SIDES[id] || ['required', 'required'])[1],
});
const versions = (pid) => [['5', '0.9.6-beta.4', 'beta', 2], ['4', '0.9.5', 'release', 9], ['3', '0.9.4', 'release', 20], ['2', '0.9.3-alpha.2', 'alpha', 30]]
  .map(([n, num, type, d]) => ({
    id: `${pid}-${n}`, project_id: pid, name: num, version_number: num, game_versions: ['26.1.2'], loaders: ['fabric'], version_type: type,
    date_published: daysAgo(d), files: [{ url: `https://cdn.modrinth.com/data/${pid}/${n}.jar`, filename: `${String(pid).toLowerCase()}-${num}.jar`, hashes: {}, size: jarFor(pid).length, primary: true }], dependencies: [],
  }));

// ---- "Flaky Pack": a Modrinth modpack (search for "flaky" under Modpacks) whose downloads misbehave,
// to try the retry / repair buttons. a: 503 twice, then fine. b: down for the first 10 requests (a whole
// install, two passes). c: fine. d: 404 once (the CDN hasn't caught up yet), then fine.
const FLAKY = { a: (n) => (n <= 2 ? 503 : 200), b: (n) => (n <= 10 ? 503 : 200), c: () => 200, d: (n) => (n <= 1 ? 404 : 200) };
const flakyHits = {};
const flakyJars = {};
const flakyJar = (k) => { if (!flakyJars[k]) flakyJars[k] = fabricJar(`flaky${k}`, `Flaky ${k.toUpperCase()}`, '1.0'); return flakyJars[k]; };
const sha = (buf, algo) => crypto.createHash(algo).update(buf).digest('hex');
let flakyPackBuf = null;
const flakyPack = () => {
  if (flakyPackBuf) return flakyPackBuf;
  const zip = new AdmZip();
  zip.addFile('modrinth.index.json', Buffer.from(JSON.stringify({
    formatVersion: 1, game: 'minecraft', versionId: '1.0', name: 'Flaky Pack', dependencies: { minecraft: '26.1.2', 'fabric-loader': '0.17.3' },
    files: Object.keys(FLAKY).map((k) => ({ path: `mods/flaky-${k}.jar`, hashes: { sha1: sha(flakyJar(k), 'sha1'), sha512: sha(flakyJar(k), 'sha512') }, downloads: [`https://cdn.modrinth.com/data/FLAKY/files/${k}.jar`], fileSize: flakyJar(k).length, env: { client: 'required', server: 'required' } })),
  })));
  zip.addFile('overrides/mods/pack-extras.jar', fabricJar('packextras', 'Pack Extras', '2.0'));
  zip.addFile('overrides/config/flaky.toml', Buffer.from('tuned = true'));
  flakyPackBuf = zip.toBuffer();
  return flakyPackBuf;
};
const flakyVersion = () => ({
  id: 'flaky1', project_id: 'FLAKY', name: 'Flaky Pack 1.0', version_number: '1.0', game_versions: ['26.1.2'], loaders: ['fabric'], version_type: 'release', date_published: daysAgo(4), dependencies: [],
  files: [{ url: 'https://cdn.modrinth.com/data/FLAKY/versions/flaky1/flaky.mrpack', filename: 'flaky.mrpack', hashes: { sha1: sha(flakyPack(), 'sha1'), sha512: sha(flakyPack(), 'sha512') }, size: flakyPack().length, primary: true }],
});
const flakyProject = { id: 'FLAKY', slug: 'flaky-pack', title: 'Flaky Pack', project_type: 'modpack', icon_url: null, description: 'A pack whose download server has a bad day.', downloads: 4200, followers: 12 };
const HTML_503 = '<html><head><title>503 Service Temporarily Unavailable</title></head><body><center><h1>503 Service Temporarily Unavailable</h1></center><hr><center>first byte timeout</center></body></html>';

// ---- "Slow Pack": a Modrinth modpack (search for "slow" under Modpacks) with big files that stream slowly
// (JUNCTION_SLOW_MBPS per file, default 1.5), so the Activity panel has progress, speed and ETA to show,
// and Pause / Resume / Cancel have something to act on.
const SLOW = { a: 40, b: 20, c: 10, d: 5 }; // sizes in MB
const SLOW_MBPS = Number(process.env.JUNCTION_SLOW_MBPS) || 1.5;
const SLOW_PIECE = 128 * 1024;
const slowPiece = (k) => Buffer.alloc(SLOW_PIECE, k.charCodeAt(0));
const slowBody = (k) => { const n = Math.round((SLOW[k] * 1024 * 1024) / SLOW_PIECE); return Buffer.concat(Array.from({ length: n }, () => slowPiece(k))); };
const slowHashes = {};
const slowHash = (k) => (slowHashes[k] = slowHashes[k] || (() => { const b = slowBody(k); return { sha1: sha(b, 'sha1'), sha512: sha(b, 'sha512'), size: b.length }; })());
let slowPackBuf = null;
const slowPack = () => {
  if (slowPackBuf) return slowPackBuf;
  const zip = new AdmZip();
  zip.addFile('modrinth.index.json', Buffer.from(JSON.stringify({
    formatVersion: 1, game: 'minecraft', versionId: '1.0', name: 'Slow Pack', dependencies: { minecraft: '26.1.2', 'fabric-loader': '0.17.3' },
    files: Object.keys(SLOW).map((k) => ({ path: `mods/slow-${k}.jar`, hashes: { sha1: slowHash(k).sha1, sha512: slowHash(k).sha512 }, downloads: [`https://cdn.modrinth.com/data/SLOW/files/${k}.jar`], fileSize: slowHash(k).size, env: { client: 'required', server: 'required' } })),
  })));
  zip.addFile('overrides/config/slow.toml', Buffer.from('patient = true'));
  slowPackBuf = zip.toBuffer();
  return slowPackBuf;
};
const slowVersion = () => ({
  id: 'slow1', project_id: 'SLOW', name: 'Slow Pack 1.0', version_number: '1.0', game_versions: ['26.1.2'], loaders: ['fabric'], version_type: 'release', date_published: daysAgo(2), dependencies: [],
  files: [{ url: 'https://cdn.modrinth.com/data/SLOW/versions/slow1/slow.mrpack', filename: 'slow.mrpack', hashes: { sha1: sha(slowPack(), 'sha1'), sha512: sha(slowPack(), 'sha512') }, size: slowPack().length, primary: true }],
});
const slowProject = { id: 'SLOW', slug: 'slow-pack', title: 'Slow Pack', project_type: 'modpack', icon_url: null, description: 'A big pack on a slow connection. Watch the Activity panel.', downloads: 900, followers: 4 };
/** A body that arrives at SLOW_MBPS and stops when the request is aborted, like a real fetch. */
function slowResponse(k, signal) {
  const body = slowBody(k);
  let at = 0;
  const msPerPiece = (SLOW_PIECE / (SLOW_MBPS * 1024 * 1024)) * 1000;
  const stream = new ReadableStream({
    pull(ctrl) {
      return new Promise((resolve) => {
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          if (at >= body.length) ctrl.close(); else { ctrl.enqueue(new Uint8Array(body.subarray(at, at + SLOW_PIECE))); at += SLOW_PIECE; }
          resolve();
        }, msPerPiece);
        const onAbort = () => { clearTimeout(t); ctrl.error(signal.reason); resolve(); };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  return new Response(stream, { headers: { 'content-length': String(body.length) } });
}

// ---- "Lantern Pack": a linked Modrinth modpack with a newer version (search "lantern" under Modpacks, or seed-demo's
// "Lantern Pack" instance). 4.1.9 -> 4.2.0: Sodium updated, Old Tweaks removed, Better Caves and Distant Horizons added,
// config files changed. Projects come with authors (teams), a featured gallery picture and changelogs.
const LANTERN_MODS = {
  '4.1.9': [['AANobbMI', 'sodium', 'Sodium', '0.6.0'], ['gvQqBUqZ', 'lithium', 'Lithium', '0.13.1'], ['YL57xq9U', 'iris', 'Iris Shaders', '1.8.0'], ['OLDTW', 'oldtweaks', 'Old Tweaks', '2.2'], ['ZOOMR', 'zoomify', 'Zoomify', '2.14']],
  '4.2.0': [['AANobbMI', 'sodium', 'Sodium', '0.6.1'], ['gvQqBUqZ', 'lithium', 'Lithium', '0.13.1'], ['YL57xq9U', 'iris', 'Iris Shaders', '1.8.0'], ['BCAVE', 'bettercaves', 'Better Caves', '3.0'], ['uCdwusMi', 'distanthorizons', 'Distant Horizons', '2.3.0'], ['ZOOMR', 'zoomify', 'Zoomify', '2.14']],
  // 5.0 (beta) moves to Minecraft 26.2: with a second pack linked it can't be part of "Update both".
  '5.0': [['AANobbMI', 'sodium', 'Sodium', '0.7.0'], ['BCAVE', 'bettercaves', 'Better Caves', '3.1']],
};
const LANTERN_VID = { '4.1.9': 'lan419', '4.2.0': 'lan420', '5.0': 'lan50' };
const LANTERN_GAME = { '4.1.9': ['26.1.2', '0.17.3', 30, 'release'], '4.2.0': ['26.1.2', '0.17.3', 2, 'release'], '5.0': ['26.2', '0.18.0', 1, 'beta'] };
// Zips with fixed timestamps, so the same file has the same hash in every process (seed-demo, the app, scripts).
const FIXED_TIME = new Date(2026, 0, 1);
const stable = (zipOrBuf) => { const z = Buffer.isBuffer(zipOrBuf) ? new AdmZip(zipOrBuf) : zipOrBuf; for (const e of z.getEntries()) e.header.time = FIXED_TIME; return z.toBuffer(); };
const lanJars = new Map();
const lanJar = (modId, name, ver) => { const k = `${modId}@${ver}`; if (!lanJars.has(k)) lanJars.set(k, stable(fabricJar(modId, name, ver, modId === 'zoomify' || modId === 'iris' ? { environment: 'client', authors: ['isXander'] } : { authors: ['Lantern Team'] }))); return lanJars.get(k); };
const lanVid = (pid, ver) => `${pid.toLowerCase()}-${ver.replace(/\./g, '')}`;
const lanFiles = {};
const lanPacks = {};
const lanterPack = (pv) => {
  if (lanPacks[pv]) return lanPacks[pv];
  const zip = new AdmZip();
  const files = LANTERN_MODS[pv].map(([pid, modId, name, ver]) => {
    const buf = lanJar(modId, name, ver);
    const url = `https://cdn.modrinth.com/data/${pid}/versions/${lanVid(pid, ver)}/${modId}-${ver}.jar`;
    lanFiles[url] = buf;
    return { path: `mods/${modId}-${ver}.jar`, hashes: { sha1: sha(buf, 'sha1'), sha512: sha(buf, 'sha512') }, downloads: [url], fileSize: buf.length, env: { client: 'required', server: modId === 'zoomify' ? 'unsupported' : 'required' } };
  });
  zip.addFile('modrinth.index.json', Buffer.from(JSON.stringify({ formatVersion: 1, game: 'minecraft', versionId: pv, name: 'Lantern Pack', dependencies: { minecraft: LANTERN_GAME[pv][0], 'fabric-loader': LANTERN_GAME[pv][1] }, files })));
  zip.addFile('overrides/mods/lantern-core-1.0.jar', stable(fabricJar('lanterncore', 'Lantern Core', '1.0', { authors: ['Lantern Team'] })));
  zip.addFile('overrides/resourcepacks/lantern-ui.zip', Buffer.from(`lantern ui ${pv === '4.1.9' ? 'v1' : 'v2'}`));
  zip.addFile('overrides/datapacks/lantern-loot.zip', Buffer.from('lantern loot tables'));
  zip.addFile('overrides/config/lantern.toml', Buffer.from(pv !== '4.1.9' ? 'difficulty = "hard"\nlanterns = 12' : 'difficulty = "normal"\nlanterns = 8'));
  zip.addFile('overrides/config/sodium-options.json', Buffer.from('{"quality":{"weather_quality":"FAST"}}'));
  if (pv !== '4.1.9') zip.addFile('overrides/config/bettercaves.toml', Buffer.from('caves = "big"'));
  else zip.addFile('overrides/config/oldtweaks.json', Buffer.from('{}'));
  lanPacks[pv] = stable(zip);
  return lanPacks[pv];
};
const lanVersion = (pv) => {
  const buf = lanterPack(pv);
  const vid = LANTERN_VID[pv];
  return {
    id: vid, project_id: 'LANTERN', name: `Lantern Pack ${pv}`, version_number: pv, game_versions: [LANTERN_GAME[pv][0]], loaders: ['fabric'], version_type: LANTERN_GAME[pv][3], date_published: daysAgo(LANTERN_GAME[pv][2]), dependencies: [],
    changelog: pv === '5.0' ? '## 5.0 (beta)\n- Moves to Minecraft 26.2' : pv === '4.2.0'
      ? '## 4.2.0\n- **Added** Better Caves and Distant Horizons\n- Updated Sodium to 0.6.1\n- Removed Old Tweaks (merged into Lantern Core)\n- Harder default difficulty, more lanterns'
      : '## 4.1.9\n- Fixed a crash when opening the lantern menu\n- Tuned Sodium defaults',
    files: [{ url: `https://cdn.modrinth.com/data/LANTERN/versions/${vid}/lantern-${pv}.mrpack`, filename: `lantern-${pv}.mrpack`, hashes: { sha1: sha(buf, 'sha1'), sha512: sha(buf, 'sha512') }, size: buf.length, primary: true }],
  };
};
const lanProject = {
  id: 'LANTERN', slug: 'lantern-pack', title: 'Lantern Pack', project_type: 'modpack', icon_url: null, team: 'team-lantern',
  description: 'Cosy caves, warm light, a tested set of mods.', downloads: 310000, followers: 2400, categories: ['adventure', 'exploration', 'quests'], loaders: ['fabric'], game_versions: ['26.1.2'],
  gallery: [{ url: 'https://cdn.modrinth.com/data/LANTERN/images/banner.png', title: 'Lantern-lit caves', featured: true }],
};
// ---- "Ember Pack": a second modpack for the same Minecraft (26.1.2) and loader type (Fabric) as Lantern, on a newer loader build
// (0.17.5). It shares Sodium 0.6.0 with Lantern 4.1.9 (the same file), has a newer Zoomify (Ember's copy is used), its own
// mods, an override jar, a resource pack and configs (one of them, lantern.toml, Lantern ships too). For two-pack instances.
const EMBER_MODS = {
  // 0.9 (older): its Zoomify (2.13) is older than Lantern's, so going back to it brings Lantern's copy back.
  '0.9': [['AANobbMI', 'sodium', 'Sodium', '0.6.0'], ['EMBCORE', 'embercore', 'Ember Core', '1.0'], ['EMBTOOL', 'embertools', 'Ember Tools', '2.0'], ['ZOOMR', 'zoomify', 'Zoomify', '2.13']],
  '1.0': [['AANobbMI', 'sodium', 'Sodium', '0.6.0'], ['EMBCORE', 'embercore', 'Ember Core', '1.0'], ['EMBTOOL', 'embertools', 'Ember Tools', '2.0'], ['ZOOMR', 'zoomify', 'Zoomify', '2.15']],
  // 1.1: Ember Core updated, Ember Tools dropped, Ember Bloom added, a newer loader build; 2.0 (beta) moves to Minecraft 26.2.
  '1.1': [['AANobbMI', 'sodium', 'Sodium', '0.6.0'], ['EMBCORE', 'embercore', 'Ember Core', '1.1'], ['EMBBLOOM', 'emberbloom', 'Ember Bloom', '1.0'], ['ZOOMR', 'zoomify', 'Zoomify', '2.15']],
  '2.0': [['EMBCORE', 'embercore', 'Ember Core', '2.0'], ['EMBBLOOM', 'emberbloom', 'Ember Bloom', '2.0']],
};
const EMBER_VID = { '0.9': 'emb09', '1.0': 'emb10', '1.1': 'emb11', '2.0': 'emb20' };
const EMBER_GAME = { '0.9': ['26.1.2', '0.17.5', 20, 'release'], '1.0': ['26.1.2', '0.17.5', 10, 'release'], '1.1': ['26.1.2', '0.17.6', 3, 'release'], '2.0': ['26.2', '0.18.0', 1, 'beta'] };
const emberBufs = {};
const emberPack = (pv = '1.0') => {
  if (emberBufs[pv]) return emberBufs[pv];
  const zip = new AdmZip();
  const files = EMBER_MODS[pv].map(([pid, modId, name, ver]) => {
    const buf = lanJar(modId, name, ver);
    const url = `https://cdn.modrinth.com/data/${pid}/versions/${lanVid(pid, ver)}/${modId}-${ver}.jar`;
    lanFiles[url] = buf;
    return { path: `mods/${modId}-${ver}.jar`, hashes: { sha1: sha(buf, 'sha1'), sha512: sha(buf, 'sha512') }, downloads: [url], fileSize: buf.length, env: { client: 'required', server: 'required' } };
  });
  const [mc, loader] = EMBER_GAME[pv];
  zip.addFile('modrinth.index.json', Buffer.from(JSON.stringify({ formatVersion: 1, game: 'minecraft', versionId: pv, name: 'Ember Pack', dependencies: { minecraft: mc, 'fabric-loader': loader }, files })));
  zip.addFile('overrides/mods/ember-extras-1.0.jar', stable(fabricJar('emberextras', 'Ember Extras', '1.0', { authors: ['Ember Team'] })));
  zip.addFile('overrides/resourcepacks/ember-ui.zip', Buffer.from(pv < '1.1' ? 'ember ui v1' : 'ember ui v2'));
  zip.addFile('overrides/config/ember.toml', Buffer.from(pv < '1.1' ? 'embers = 3' : 'embers = 5'));
  if (pv >= '1.1') zip.addFile('overrides/config/ember-bloom.toml', Buffer.from('bloom = true'));
  zip.addFile('overrides/config/lantern.toml', Buffer.from('difficulty = "peaceful"'));
  emberBufs[pv] = stable(zip);
  return emberBufs[pv];
};
const emberVersion = (pv = '1.0') => {
  const buf = emberPack(pv);
  const vid = EMBER_VID[pv];
  const [mc, , days, type] = EMBER_GAME[pv];
  return {
    id: vid, project_id: 'EMBER', name: `Ember Pack ${pv}`, version_number: pv, game_versions: [mc], loaders: ['fabric'], version_type: type, date_published: daysAgo(days), dependencies: [],
    files: [{ url: `https://cdn.modrinth.com/data/EMBER/versions/${vid}/ember-${pv}.mrpack`, filename: `ember-${pv}.mrpack`, hashes: { sha1: sha(buf, 'sha1'), sha512: sha(buf, 'sha512') }, size: buf.length, primary: true }],
  };
};
const emberProject = { id: 'EMBER', slug: 'ember-pack', title: 'Ember Pack', project_type: 'modpack', icon_url: null, team: 'team-lantern', description: 'Warm add-ons for Lantern.', downloads: 4200, followers: 30, loaders: ['fabric'], game_versions: ['26.1.2'] };

let lanBanner = null;
const lanternBanner = () => (lanBanner = lanBanner || makePng(96, 54, (x, y) => [40 + x * 1.6, 30 + y * 1.2, 90 + ((x * y) % 60), 255].map((v, i) => (i < 3 ? Math.min(255, Math.round(v)) : v))));

// ---- "Twin Pack": the same modpack on both sites, to try the "Install from…" window (search "twin" under Modpacks).
// Modrinth has the older 26.1.2 / Fabric build, CurseForge a newer 26.2 / NeoForge one that needs a manual download.
// Sodium (a mod, on both sites) has a CurseForge file too, newer than Modrinth's, for 26.1.2 only.
const twinMr = { id: 'TWIN', slug: 'twin-pack', title: 'Twin Pack', project_type: 'modpack', icon_url: null, description: 'The same pack on both sites.', downloads: 1200000, followers: 300 };
const twinMrVersion = () => ({
  id: 'twin1', project_id: 'TWIN', name: 'Twin Pack 1.0', version_number: '1.0', game_versions: ['26.1.2'], loaders: ['fabric'], version_type: 'release', date_published: daysAgo(12), downloads: 52000, dependencies: [],
  files: [{ url: 'https://cdn.modrinth.com/data/TWIN/versions/twin1/twin.mrpack', filename: 'twin.mrpack', hashes: {}, size: 48 * 1024 * 1024, primary: true }],
});
const cfFile = (id, modId, name, file, days, gv, size, dl, url) => ({
  id, modId, displayName: name, fileName: file, fileDate: daysAgo(days), downloadCount: dl, fileLength: size, releaseType: 1, downloadUrl: url,
  gameVersions: gv, hashes: [], dependencies: [],
});
const twinCf = () => ({
  ...cf(777001, 'twin-pack', 'Twin Pack', 'demo', 'The same pack on both sites.', 3400000, ['Adventure']), classId: 4471,
  links: { websiteUrl: 'https://www.curseforge.com/minecraft/modpacks/twin-pack' }, latestFilesIndexes: [{ gameVersion: '26.2', fileId: 5, modLoader: 6 }],
});

// ---- Sodium's project window, filled in on both sites: info panel, gallery (one picture that fails to load), a YouTube embed.
const pic = (hue) => `data:image/png;base64,${makePng(192, 108, (x, y) => { const k = 0.55 + 0.45 * Math.sin((x + y * 1.7) / 23 + hue); return [Math.round(60 + 150 * k * ((hue % 3) / 2)), Math.round(70 + 120 * k), Math.round(110 + 120 * (1 - k)), 255]; }).toString('base64')}`;
const SODIUM_BODY = '## Sodium\n\nA rendering engine that makes the game much faster.\n\n<iframe width="560" height="315" src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" frameborder="0" allowfullscreen></iframe>\n\n- Faster chunk rendering\n- Smoother frame times\n\n<iframe src="https://example.com/benchmarks"></iframe>\n';
const SODIUM_GALLERY = [['Chunk rendering', 'Far render distance at 200+ FPS', 3, 400], ['Before and after', null, 1, 380], ['Settings screen', 'The video settings, sorted into pages', 5, 360], ['Shaders with Iris', null, 7, 120], ['Broken picture', 'This one fails to load on purpose', 0, 90]];
const sodiumMr = () => ({
  id: 'AANobbMI', slug: 'sodium', title: 'Sodium', project_type: 'mod', team: 'team-AANobbMI', organization: 'caffeine', icon_url: null, description: 'Rendering optimization mod.', body: SODIUM_BODY,
  downloads: 98123456, followers: 31000, published: daysAgo(1700), updated: daysAgo(9), categories: ['optimization', 'fabric'], additional_categories: ['utility'],
  loaders: ['fabric', 'neoforge', 'quilt'], environment: ['client_only'], client_side: 'required', server_side: 'unsupported',
  game_versions: ['1.16.2', '1.16.3', '1.16.4', '1.16.5', '1.17', '1.17.1', '1.18', '1.18.1', '1.18.2', '1.19', '1.19.1', '1.19.2', '1.19.3', '1.19.4', '1.20', '1.20.1', '1.20.2', '1.20.4', '1.21', '1.21.1', '26.1', '26.1.1', '26.1.2', '26.2'],
  license: { id: 'LicenseRef-Polyform-Shield-1.0.0', name: 'Polyform Shield License 1.0.0', url: 'https://github.com/CaffeineMC/sodium/blob/dev/LICENSE.md' },
  issues_url: 'https://github.com/CaffeineMC/sodium/issues', source_url: 'https://github.com/CaffeineMC/sodium', wiki_url: 'https://github.com/CaffeineMC/sodium/wiki', discord_url: 'https://caffeinemc.net/discord',
  donation_urls: [{ id: 'ko-fi', platform: 'Ko-fi', url: 'https://ko-fi.com/jellysquid_' }],
  gallery: SODIUM_GALLERY.map(([title, description, hue, days], i) => ({ url: i === 4 ? 'https://cdn.modrinth.com/data/AANobbMI/images/missing_350.webp' : pic(hue), raw_url: i === 4 ? 'https://cdn.modrinth.com/data/AANobbMI/images/missing.png' : pic(hue), title, description, created: daysAgo(days), featured: i === 0, ordering: i })),
});
const sodiumMembers = () => [
  { team_id: 'team-AANobbMI', role: 'Lead developer', is_owner: false, ordering: 1, user: { username: 'jellysquid3', avatar_url: pic(2) } },
  { team_id: 'team-AANobbMI', role: 'Developer', is_owner: false, ordering: 2, user: { username: 'IMS212', avatar_url: pic(4) } },
];
const sodiumOrg = () => ({ id: 'caffeine', slug: 'caffeinemc', name: 'CaffeineMC', icon_url: pic(6), members: [] });
const sodiumCf = () => ({
  ...cf(394468, 'sodium', 'Sodium', 'jellysquid3_', 'Rendering engine.', 41e6, ['Performance', 'Utility & QoL']), dateCreated: daysAgo(1500), dateReleased: daysAgo(4),
  links: { websiteUrl: 'https://www.curseforge.com/minecraft/mc-mods/sodium', issuesUrl: 'https://github.com/CaffeineMC/sodium/issues', sourceUrl: 'https://github.com/CaffeineMC/sodium', wikiUrl: null },
  socialLinks: [{ type: 2, url: 'https://discord.gg/caffeinemc' }, { type: 3, url: 'https://caffeinemc.net' }, { type: 13, url: 'https://github.com/CaffeineMC/sodium' }, { type: 7, url: 'https://www.patreon.com/caffeinemc' }],
  licenseType: 'Custom License',
  authors: [{ id: 1, name: 'jellysquid3_', url: 'https://www.curseforge.com/members/jellysquid3_', avatarUrl: pic(2) }, { id: 2, name: 'IMS212', url: 'https://www.curseforge.com/members/ims212', avatarUrl: null }],
  screenshots: SODIUM_GALLERY.slice(0, 3).map(([title, description, hue], i) => ({ id: i, modId: 394468, title, description, thumbnailUrl: pic(hue), url: pic(hue) })),
  latestFilesIndexes: [{ gameVersion: '26.1.2', fileId: 9, filename: 'sodium-fabric-0.9.7.jar', releaseType: 1, modLoader: 4 }, { gameVersion: '26.1.1', fileId: 8, filename: 'sodium-fabric-0.9.6.jar', releaseType: 2, modLoader: 4 }, { gameVersion: '1.21.1', fileId: 4, filename: 'sodium-fabric-0.6.0.jar', releaseType: 1, modLoader: 4 }],
  latestFiles: [{ id: 9, displayName: 'sodium-fabric-0.9.7', fileName: 'sodium-fabric-0.9.7.jar', fileDate: daysAgo(4), releaseType: 1, gameVersions: ['26.1.2', 'Fabric'] }],
});

const TEAM_OWNERS = { 'team-AANobbMI': 'jellysquid3', 'team-gvQqBUqZ': 'jellysquid3', 'team-YL57xq9U': 'coderbot', 'team-uCdwusMi': 'jeseibel', 'team-OLDTW': 'tweakmaster', 'team-BCAVE': 'YUNGNICKYOUNG', 'team-ZOOMR': 'isXander', 'team-lantern': 'LanternTeam' };

module.exports = async (url, opts = {}) => {
  const skinRes = await require('./mock-skins').handle(url, opts);
  if (skinRes) return skinRes;
  // Made-up packs for combining two packs (search "combo" under Modpacks)
  if (url.startsWith('https://api.modrinth.com/v2/search') && url.includes('project_type%3Amodpack') && /[?&]query=combo/i.test(url)) return json({ total_hits: combo.hits().length, hits: combo.hits() });
  const comboRes = combo.handle(url, opts);
  if (comboRes) return comboRes;
  // Lantern Pack
  if (url === 'https://api.modrinth.com/v2/project/LANTERN') return json(lanProject);
  if (url.startsWith('https://api.modrinth.com/v2/project/LANTERN/version')) return json([lanVersion('5.0'), lanVersion('4.2.0'), lanVersion('4.1.9')]);
  const lanV = Object.entries(LANTERN_VID).find(([, vid]) => url === `https://api.modrinth.com/v2/version/${vid}`);
  if (lanV) return json(lanVersion(lanV[0]));
  const lanArchive = url.match(/^https:\/\/cdn\.modrinth\.com\/data\/LANTERN\/versions\/(lan\d+)\/lantern-([\d.]+)\.mrpack$/);
  if (lanArchive) return new Response(lanterPack(lanArchive[2]));
  if (url === 'https://cdn.modrinth.com/data/LANTERN/images/banner.png') return new Response(lanternBanner(), { headers: { 'content-type': 'image/png' } });
  // Ember Pack (a second pack for Lantern instances)
  if (url === 'https://api.modrinth.com/v2/project/EMBER') return json(emberProject);
  if (url.startsWith('https://api.modrinth.com/v2/project/EMBER/version')) return json(['2.0', '1.1', '1.0', '0.9'].map(emberVersion));
  const embV = Object.entries(EMBER_VID).find(([, vid]) => url === `https://api.modrinth.com/v2/version/${vid}`);
  if (embV) return json(emberVersion(embV[0]));
  const embArchive = url.match(/^https:\/\/cdn\.modrinth\.com\/data\/EMBER\/versions\/emb\d+\/ember-([\d.]+)\.mrpack$/);
  if (embArchive && EMBER_MODS[embArchive[1]]) return new Response(emberPack(embArchive[1]));
  if (lanFiles[url] || /\/versions\/[a-z]+-\d+\//.test(url)) { for (const pv of Object.keys(LANTERN_MODS)) lanterPack(pv); for (const pv of Object.keys(EMBER_MODS)) emberPack(pv); if (lanFiles[url]) return new Response(lanFiles[url]); }
  const teams = url.match(/api\.modrinth\.com\/v2\/teams\?ids=(.+)$/);
  if (teams) return json(JSON.parse(decodeURIComponent(teams[1])).map((t) => [{ team_id: t, role: 'Owner', is_owner: true, user: { username: TEAM_OWNERS[t] || 'someone' } }]));
  const vids = url.match(/api\.modrinth\.com\/v2\/versions\?ids=(.+)$/);
  if (vids) {
    // A higher version number was published later (this is what says which of two packs has the newer copy of a mod).
    const published = (ver) => { const [a, b = 0, c = 0] = ver.split('.').map(Number); return new Date(Date.UTC(2024, 0, 1) + (a * 10000 + b * 100 + c) * 36e5).toISOString(); };
    const all = [...Object.values(LANTERN_MODS), ...Object.values(EMBER_MODS)].flat().map(([pid, , , ver]) => ({ id: lanVid(pid, ver), project_id: pid, version_number: ver, date_published: published(ver), files: [], game_versions: ['26.1.2'], loaders: ['fabric'], dependencies: [] }));
    return json(JSON.parse(decodeURIComponent(vids[1])).map((id) => all.find((v) => v.id === id)).filter(Boolean));
  }
  if (url === 'https://textures.minecraft.net/texture/demo-skin') return new Response(demoSkin(), { headers: { 'content-type': 'image/png' } });
  if (url === 'https://api.modrinth.com/v2/project/TWIN') return json(twinMr);
  if (url.startsWith('https://api.modrinth.com/v2/project/TWIN/version')) return json([twinMrVersion()]);
  if (url === 'https://api.modrinth.com/v2/version/twin1') return json(twinMrVersion());
  if (/api\.curseforge\.com\/v1\/mods\/777001\/files/.test(url)) return json({ pagination: { totalCount: 1 }, data: [cfFile(5, 777001, 'Twin Pack 1.1', 'twin-1.1.zip', 3, ['26.2', 'NeoForge'], 61 * 1024 * 1024, 91000, null)] });
  if (/api\.curseforge\.com\/v1\/mods\/394468\/files/.test(url)) return json({ pagination: { totalCount: 1 }, data: [cfFile(9, 394468, 'sodium-fabric-0.9.7', 'sodium-fabric-0.9.7.jar', 4, ['26.1.2', 'Fabric'], jarFor('394468').length, 7000000, 'https://mediafilez.forgecdn.net/files/9/sodium.jar')] });
  if (url === 'https://mediafilez.forgecdn.net/files/9/sodium.jar') return new Response(jarFor('394468'));
  if (/api\.curseforge\.com\/v1\/mods\/777001\/description/.test(url)) return json({ data: '<p>The same pack on both sites.</p>' });
  if (/api\.curseforge\.com\/v1\/mods\/777001$/.test(url)) return json({ data: twinCf() });
  if (/api\.curseforge\.com\/v1\/mods\/394468\/description/.test(url)) return json({ data: '<p>Rendering engine.</p><p><iframe allowfullscreen="allowfullscreen" src="https://www.youtube.com/embed/dQw4w9WgXcQ?wmode=transparent" height="358" width="638"></iframe></p><p>Made by CaffeineMC.</p>' });
  if (/api\.curseforge\.com\/v1\/mods\/394468$/.test(url)) return json({ data: sodiumCf() });
  if (url === 'https://api.modrinth.com/v2/project/AANobbMI') return json(sodiumMr());
  if (url === 'https://api.modrinth.com/v2/project/AANobbMI/members') return json(sodiumMembers());
  if (url === 'https://api.modrinth.com/v3/project/AANobbMI/organization') return json(sodiumOrg());
  const members = url.match(/^https:\/\/api\.modrinth\.com\/v2\/project\/([^/]+)\/members$/);
  if (members) { const owner = TEAM_OWNERS[`team-${decodeURIComponent(members[1])}`]; return json(owner ? [{ role: 'Owner', is_owner: true, ordering: 0, user: { username: owner, avatar_url: null } }] : []); }
  if (/^https:\/\/api\.modrinth\.com\/v3\/project\/[^/]+\/organization$/.test(url)) return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  // Browse categories (a short, realistic slice of what the two sites list)
  if (url === 'https://api.modrinth.com/v2/tag/category') {
    return json([
      ...['adventure', 'decoration', 'economy', 'food', 'magic', 'mobs', 'optimization', 'storage', 'technology', 'utility', 'worldgen', 'cursed'].map((name) => ({ name, project_type: 'mod', icon: '', header: 'categories' })),
      ...['adventure', 'combat', 'lightweight', 'magic', 'multiplayer', 'optimization', 'quests', 'technology'].map((name) => ({ name, project_type: 'modpack', icon: '', header: 'categories' })),
      ...['16x', '32x', '64x', 'blocks', 'fonts', 'realistic', 'vanilla-like'].map((name) => ({ name, project_type: 'resourcepack', icon: '', header: 'categories' })),
      ...['cartoon', 'fantasy', 'realistic', 'pbr'].map((name) => ({ name, project_type: 'shader', icon: '', header: 'categories' })),
    ]);
  }
  const cfCat = url.match(/^https:\/\/api\.curseforge\.com\/v1\/categories\?gameId=432&classId=(\d+)$/);
  if (cfCat) {
    const cls = Number(cfCat[1]);
    const names = { 6: ['Adventure and RPG', 'Magic', 'Technology', 'Utility & QoL', 'Performance', 'World Gen', 'Food', 'Storage'], 4471: ['Adventure and RPG', 'Magic', 'Quests', 'Combat / PvP'], 12: ['16x', '32x', '64x', 'Photo Realistic'], 6552: ['Fantasy', 'Realistic', 'Vanilla'], 6945: ['Adventure', 'Magic', 'Tech'] }[cls] || [];
    return json({ data: [{ id: cls, name: 'Class', isClass: true }, ...names.map((name, i) => ({ id: cls * 10 + i, name, parentCategoryId: cls }))] });
  }
  if (url.startsWith('https://api.curseforge.com/v1/mods/search') && url.includes('classId=4471')) return json({ pagination: { totalCount: 1 }, data: [twinCf()] });
  const slowFile = url.match(/^https:\/\/cdn\.modrinth\.com\/data\/SLOW\/files\/(\w)\.jar$/);
  if (slowFile && SLOW[slowFile[1]]) return slowResponse(slowFile[1], opts.signal);
  if (url === 'https://cdn.modrinth.com/data/SLOW/versions/slow1/slow.mrpack') return new Response(slowPack());
  if (url.startsWith('https://api.modrinth.com/v2/project/SLOW/version')) return json([slowVersion()]);
  if (url === 'https://api.modrinth.com/v2/version/slow1') return json(slowVersion());
  if (url === 'https://api.modrinth.com/v2/project/SLOW') return json(slowProject);
  const flakyFile = url.startsWith('https://cdn.modrinth.com/data/FLAKY/files/') ? url.slice(-5, -4) : null; // .../files/b.jar -> "b"
  if (flakyFile && FLAKY[flakyFile]) {
    flakyHits[flakyFile] = (flakyHits[flakyFile] || 0) + 1;
    const status = FLAKY[flakyFile](flakyHits[flakyFile]);
    if (status === 503) return new Response(HTML_503, { status, headers: { 'content-type': 'text/html' } });
    if (status === 404) return new Response('<html><body><h1>404 Not Found</h1></body></html>', { status, headers: { 'content-type': 'text/html' } });
    return new Response(flakyJar(flakyFile));
  }
  if (url === 'https://cdn.modrinth.com/data/FLAKY/versions/flaky1/flaky.mrpack') return new Response(flakyPack());
  if (url.startsWith('https://api.modrinth.com/v2/project/FLAKY/version')) return json([flakyVersion()]);
  if (url === 'https://api.modrinth.com/v2/version/flaky1') return json(flakyVersion());
  if (url === 'https://api.modrinth.com/v2/project/FLAKY') return json(flakyProject);
  if (url.endsWith('/v2/version_files') && opts.method === 'POST') return json({}); // nothing in a pack is known by hash
  if (url.startsWith('https://api.modrinth.com/v2/search') && url.includes('project_type%3Amodpack')) {
    return json({ total_hits: 4, hits: [
      { ...mr('LANTERN', 'lantern-pack', 'Lantern Pack', 'LanternTeam', 'A linked modpack with a newer version (4.1.9 → 4.2.0). Install 4.1.9 from its versions to try pack updates.', 310000, ['adventure']), project_type: 'modpack' },
      { ...mr('TWIN', 'twin-pack', 'Twin Pack', 'demo', 'The same pack on both sites. Click Install to try the "Install from…" window.', 1200000, ['adventure']), project_type: 'modpack' },
      { ...mr('FLAKY', 'flaky-pack', 'Flaky Pack', 'demo', 'A pack whose download server has a bad day. Try the retry and repair buttons.', 4200, ['adventure']), project_type: 'modpack' },
      { ...mr('SLOW', 'slow-pack', 'Slow Pack', 'demo', 'Big files on a slow connection. Watch the Activity panel (pause, resume, cancel).', 900, ['adventure']), project_type: 'modpack' },
    ] });
  }
  // Every Modrinth file hash gets a newer version offered, so update review has something to show.
  if (url.endsWith('/v2/version_files/update') && opts.body) {
    const out = {};
    for (const hash of JSON.parse(opts.body).hashes) out[hash] = { ...versions('AANobbMI')[1], id: `upd-${hash.slice(0, 6)}`, files: [{ ...versions('AANobbMI')[1].files[0], hashes: { sha1: 'newer' } }] };
    return json(out);
  }
  const jar = url.match(/^https:\/\/cdn\.modrinth\.com\/data\/([^/]+)\/\d+\.jar$/);
  if (jar) return new Response(jarFor(decodeURIComponent(jar[1])));
  const mps = url.match(/api\.modrinth\.com\/v2\/projects\?ids=(.+)$/);
  if (mps) return json(JSON.parse(decodeURIComponent(mps[1])).map(mrProject));
  const mp = url.match(/api\.modrinth\.com\/v2\/project\/([^/?]+)$/);
  if (mp) return json(mrProject(decodeURIComponent(mp[1])));
  const mv = url.match(/api\.modrinth\.com\/v2\/project\/([^/]+)\/version/);
  if (mv) return json(versions(decodeURIComponent(mv[1])));
  if (url.includes('version_manifest')) {
    return json({ versions: ['26.2', '26.1.2', '26.1.1', '26.1', '1.21.11', '1.21.1', '1.20.1'].map((id) => ({ id, type: 'release', url: 'x', sha1: 'y' })) });
  }
  if (url.includes('meta.fabricmc.net/v2/versions/loader/')) {
    return json([{ loader: { version: '0.17.3', stable: true } }, { loader: { version: '0.17.2', stable: true } }, { loader: { version: '0.18.0-beta.1', stable: false } }]);
  }
  if (url.startsWith('https://api.modrinth.com/v2/search')) {
    return json({ total_hits: 4, hits: [
      mr('AANobbMI', 'sodium', 'Sodium', 'jellysquid3', 'Rendering optimization mod.', 98e6, ['optimization']),
      mr('gvQqBUqZ', 'lithium', 'Lithium', 'jellysquid3', 'Game logic optimization mod.', 61e6, ['optimization']),
      mr('YL57xq9U', 'iris', 'Iris Shaders', 'coderbot', 'Shader pack loader.', 70e6, ['decoration']),
      mr('uCdwusMi', 'distanthorizons', 'Distant Horizons', 'jeseibel', 'See farther.', 12e6, ['optimization']),
    ] });
  }
  if (url.startsWith('https://api.curseforge.com/v1/mods/search')) {
    return json({ pagination: { totalCount: 3 }, data: [
      cf(394468, 'sodium', 'Sodium', 'jellysquid3_', 'Rendering engine.', 41e6, ['Performance']),
      cf(238222, 'jei', 'Just Enough Items (JEI)', 'mezz', 'View items and recipes.', 380e6, ['API and Library']),
      cf(263420, 'xaeros-minimap', "Xaero's Minimap", 'xaero96', 'Minimap.', 120e6, ['Map and Information']),
    ] });
  }
  return new Response('offline (mock network)', { status: 503 });
};
