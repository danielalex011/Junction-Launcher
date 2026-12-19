'use strict';
// The Worlds tab: reading saves/ and level.dat (never writing it), the mods Forge / NeoForge record, data packs switched
// by moving files, zip backups, and the real tab script on a fake page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const { tmpDir, makeCtx, fabricJar, forgeJar, makePng } = require('./helpers');
const { openPage } = require('./fakedom');
const worlds = require('../src/core/worlds');
const { createZip } = require('../src/core/zipwrite');
const { tomlMods } = require('../src/core/content/modreqs');

// ---- a small NBT writer, enough for a level.dat
const str = (s) => { const b = Buffer.from(s); const l = Buffer.alloc(2); l.writeUInt16BE(b.length); return Buffer.concat([l, b]); };
const int = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const long = (n) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(n)); return b; };
const named = (type, name, payload) => Buffer.concat([Buffer.from([type]), str(name), payload]);
/** Plain JS -> NBT payload: numbers as int (or long when big), strings, arrays of strings or objects, objects as compounds. */
function payload(v) {
  if (typeof v === 'string') return [8, str(v)];
  if (typeof v === 'number') return Math.abs(v) > 0x7fffffff ? [4, long(v)] : [3, int(v)];
  if (typeof v === 'boolean') return [1, Buffer.from([v ? 1 : 0])];
  if (Array.isArray(v)) {
    const items = v.map(payload);
    const type = items[0]?.[0] ?? 8;
    return [9, Buffer.concat([Buffer.from([type]), int(items.length), ...items.map((i) => i[1])])];
  }
  return [10, Buffer.concat([...Object.entries(v).map(([k, x]) => { const [t, p] = payload(x); return named(t, k, p); }), Buffer.from([0])])];
}
const levelDat = (root) => zlib.gzipSync(named(10, '', payload(root)[1]));

function write(p, data = 'x') { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); }
const sha = (p) => crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');

function makeWorld(gameDir, folder, root, { icon } = {}) {
  const dir = path.join(gameDir, 'saves', folder);
  write(path.join(dir, 'level.dat'), levelDat(root));
  write(path.join(dir, 'region', 'r.0.0.mca'), Buffer.alloc(3000, 7));
  write(path.join(dir, 'session.lock'), '\u2603');
  if (icon) write(path.join(dir, 'icon.png'), icon);
  return dir;
}

const PAST = Date.UTC(2026, 10, 25, 20, 4, 26);

test('lists the worlds in saves/: name, game mode, last played, size and icon; other folders are skipped', async () => {
  const game = tmpDir();
  makeWorld(game, 'Base', { Data: { LevelName: 'My Base', GameType: 1, LastPlayed: PAST, Version: { Name: '1.20.1', Id: 3465 } } }, { icon: makePng(4, 4, () => [1, 2, 3, 255]) });
  makeWorld(game, 'HC', { Data: { LevelName: 'Hard', GameType: 0, LastPlayed: PAST + 1000, difficulty_settings: { hardcore: 1 } } });
  makeWorld(game, 'Old', { Data: { GameType: 0, hardcore: 1 } });
  write(path.join(game, 'saves', 'not-a-world', 'notes.txt'));
  write(path.join(game, 'saves', 'Broken', 'level.dat'), 'garbage');
  const list = await worlds.listWorlds(game);
  assert.deepEqual(list.map((w) => [w.folder, w.name, w.gameMode]).sort(), [['Base', 'My Base', 'creative'], ['Broken', 'Broken', null], ['HC', 'Hard', 'hardcore'], ['Old', 'Old', 'hardcore']]);
  const base = list.find((w) => w.folder === 'Base');
  assert.equal(base.lastPlayed, PAST);
  assert.equal(base.version, '1.20.1');
  assert.match(base.icon, /^data:image\/png;base64,/);
  assert.ok(base.size > 3000);
  assert.equal(list.find((w) => w.folder === 'HC').gameMode, 'hardcore', '26.x keeps hardcore under difficulty_settings');
  assert.equal(list.find((w) => w.folder === 'Broken').readable, false);
  assert.equal(list.find((w) => w.folder === 'HC').icon, null);
  assert.ok(!list.some((w) => w.folder === 'not-a-world'));
  assert.ok(list.findIndex((w) => w.folder === 'HC') < list.findIndex((w) => w.folder === 'Base'), 'last played first');
});

test('a world name from the window must be one folder inside saves/', () => {
  const game = tmpDir();
  for (const bad of ['..', '../x', 'a/b', 'a\\b', '', '.']) assert.throws(() => worlds.worldDirOf(game, bad), /could not be found/);
  assert.equal(worlds.worldDirOf(game, 'New World'), path.join(game, 'saves', 'New World'));
});

function modsFolder(game, files) {
  for (const [name, data] of Object.entries(files)) write(path.join(game, 'mods', name), data);
}

test('Forge / NeoForge: the mods level.dat records, compared with the mods folder (missing, turned off, nested, Connector names)', async () => {
  const game = tmpDir();
  const nested = new AdmZip(forgeJar('outer', 'Outer', '1.0', true));
  nested.addFile('META-INF/jarjar/inner.jar', forgeJar('innerlib', 'Inner Lib', '2.0', true));
  nested.addFile('META-INF/jarjar/metadata.json', Buffer.from(JSON.stringify({ jars: [{ path: 'META-INF/jarjar/inner.jar' }] })));
  modsFolder(game, {
    'jei.jar': forgeJar('jei', 'JEI', '19.0', true),
    'create.jar.disabled': forgeJar('create', 'Create', '6.0', true),
    'outer.jar': nested.toBuffer(),
    'connector.jar': forgeJar('connector', 'Connector', '2.0', true),
    'meb.jar': fabricJar('mebahels-api', "Mebahel's API", '1.0.20'),
  });
  const dir = makeWorld(game, 'W', {
    fml: { LoadingModList: [
      { ModId: 'minecraft', ModVersion: '1.21.1' }, { ModId: 'neoforge', ModVersion: '21.1.1' },
      { ModId: 'jei', ModVersion: '18.0' }, { ModId: 'create', ModVersion: '6.0' }, { ModId: 'innerlib', ModVersion: '2.0' },
      { ModId: 'gone', ModVersion: '1.0' }, { ModId: 'mebahels_api', ModVersion: '1.0.20' },
    ] },
    Data: { LevelName: 'W', GameType: 0, WasModded: 1, ServerBrands: ['neoforge'] },
  });
  const before = sha(path.join(dir, 'level.dat'));
  const d = await worlds.worldDetails(game, 'W', { mcVersion: '1.21.1', loader: { type: 'neoforge', version: '21.1.1' } });
  const by = Object.fromEntries(d.mods.list.map((m) => [m.modId, m]));
  assert.equal(d.mods.recorded, true);
  assert.deepEqual(Object.keys(by).sort(), ['create', 'gone', 'innerlib', 'jei', 'mebahels_api'], 'the game and loader themselves are left out');
  assert.equal(by.gone.status, 'missing');
  assert.equal(by.create.status, 'disabled');
  assert.equal(by.innerlib.status, 'installed', 'a library inside another jar counts');
  assert.equal(by.mebahels_api.status, 'installed', 'Connector turns "-" into "_"');
  assert.equal(by.jei.installedVersion, '19.0');
  assert.equal(by.jei.version, '18.0');
  assert.deepEqual(d.mods.list.slice(0, 2).map((m) => m.status), ['missing', 'disabled'], 'problems first');
  assert.equal(sha(path.join(dir, 'level.dat')), before, 'level.dat is never changed');
});

test('Fabric says plainly that it keeps no list; a Forge world never saved by Forge says so too', async () => {
  const game = tmpDir();
  makeWorld(game, 'F', { Data: { LevelName: 'F', ServerBrands: ['fabric'], modpackInfo: { modpackName: 'Prominence II', modpackVersion: 'v4.1.9' } } });
  const fab = await worlds.worldDetails(game, 'F', { mcVersion: '1.20.1', loader: { type: 'fabric' } });
  assert.equal(fab.mods.recorded, false);
  assert.match(fab.mods.why, /This loader doesn't record which mods a world uses/, 'no data packs listed at all');
  assert.deepEqual(fab.modpack, { name: 'Prominence II', version: 'v4.1.9' });
  const forge = await worlds.worldDetails(game, 'F', { mcVersion: '1.20.1', loader: { type: 'forge' } });
  assert.equal(forge.mods.recorded, false);
  assert.match(forge.mods.why, /Forge writes one/);
  assert.equal((await worlds.worldDetails(game, 'F', { mcVersion: '1.20.1', loader: { type: 'vanilla' } })).mods.why, 'Vanilla Minecraft has no mods.');
});

test('Fabric: mods with content are read from the data packs level.dat lists; sub-packs go under their mod', async () => {
  const game = tmpDir();
  modsFolder(game, {
    'shulker.jar': fabricJar('easyshulkerboxes', 'Easy Shulker Boxes', '21.0'),
    'way.jar.disabled': fabricJar('waystones', 'Waystones', '20.0'),
    'aqua.jar': fabricJar('aquamirae', 'Aquamirae', '6.0'),
    'sodium.jar': fabricJar('sodium', 'Sodium', '0.9'),
  });
  const dir = makeWorld(game, 'F', { Data: { LevelName: 'F', DataPacks: {
    Enabled: ['vanilla', 'fabric', 'fabric-convention-tags-v2', 'easyshulkerboxes', 'easyshulkerboxes:ender_chest', 'waystones', 'wilderwild', 'file/mine.zip',
      'aquamirae/packs/maze_expansion', 'generated/fragmentum_layer', 'Supplementaries Generated Pack', 'alms_oil_compat_1.20.1-1.0.0.zip', 'lithostitched:breaks_seed_parity'],
    Disabled: ['minecart_improvements', 'redstone_experiments', 'trade_rebalance', 'bundle', 'easyshulkerboxes:mod_support', 'axiom'],
  } } });
  const before = sha(path.join(dir, 'level.dat'));
  const d = await worlds.worldDetails(game, 'F', { mcVersion: '1.21.1', loader: { type: 'fabric' } });
  assert.equal(d.mods.from, 'datapacks');
  assert.equal(d.mods.note, "Mods that only change the client (like Sodium) don't show up here.");
  const by = Object.fromEntries(d.mods.list.map((m) => [m.modId, m]));
  assert.deepEqual(Object.keys(by).sort(), ['aquamirae', 'axiom', 'easyshulkerboxes', 'fabric-convention-tags-v2', 'lithostitched', 'waystones', 'wilderwild']);
  assert.equal(by.easyshulkerboxes.status, 'installed');
  assert.deepEqual(by.easyshulkerboxes.subPacks, ['ender_chest', 'mod_support']);
  assert.equal(by.waystones.status, 'disabled');
  assert.equal(by.wilderwild.status, 'missing');
  assert.equal(by.axiom.status, 'missing');
  assert.equal(by.axiom.offInWorld, true, 'only listed under Disabled');
  assert.deepEqual(by.aquamirae.subPacks, ['packs/maze_expansion'], '"mod/sub" counts when that mod is installed');
  assert.ok(!by.sodium, 'a client-only mod has no data pack');
  assert.equal(sha(path.join(dir, 'level.dat')), before, 'level.dat is never changed');
});

test('version warning: older upgrades for good, newer may not open; red for Hardcore or missing mods; also in the list', async () => {
  const w = (version, gameMode = 'survival') => ({ version, gameMode, snapshot: false });
  assert.equal(worlds.versionWarning(w('26.4.1'), '26.4.1'), null);
  assert.deepEqual(worlds.versionWarning(w('26.2'), '26.4.1'), { kind: 'older', level: 'warn', text: "Made in 26.2. Opening it in 26.4.1 upgrades it for good, and it can't go back. Back it up first." });
  assert.equal(worlds.versionWarning(w('26.2', 'hardcore'), '26.4.1').level, 'bad');
  assert.equal(worlds.versionWarning(w('26.2'), '26.4.1', 2).level, 'bad');
  assert.equal(worlds.versionWarning(w('1.21.5'), '1.21.1').kind, 'newer');
  assert.equal(worlds.versionWarning(w('1.20'), '1.20.0'), null, '1.20 is 1.20.0');
  assert.equal(worlds.versionWarning(w(null), '1.20.1'), null, 'very old worlds have no version');

  const game = tmpDir();
  makeWorld(game, 'Now', { Data: { LevelName: 'Now', Version: { Name: '26.4.1', Id: 1, Snapshot: 0 } } });
  makeWorld(game, 'Old HC', { Data: { LevelName: 'Old', difficulty_settings: { hardcore: 1 }, Version: { Name: '26.2', Id: 1, Snapshot: 0 }, DataPacks: { Enabled: ['vanilla'] } } });
  makeWorld(game, 'Old mods', { Data: { LevelName: 'Old mods', GameType: 0, Version: { Name: '26.2', Id: 1, Snapshot: 0 }, DataPacks: { Enabled: ['vanilla', 'waystones'] } } });
  makeWorld(game, 'Old fine', { Data: { LevelName: 'Old fine', GameType: 0, Version: { Name: '26.2', Id: 1, Snapshot: 0 }, DataPacks: { Enabled: ['vanilla'] } } });
  const inst = { mcVersion: '26.4.1', loader: { type: 'fabric' } };
  let asked = 0;
  const list = Object.fromEntries((await worlds.listWorlds(game, inst, { enabledFiles: () => { asked++; return []; } })).map((x) => [x.folder, x.warning?.level || null]));
  assert.deepEqual(list, { Now: null, 'Old HC': 'bad', 'Old mods': 'bad', 'Old fine': 'warn' });
  assert.equal(asked, 1, 'the jars are read once, and only because some world is from another version');
  const d = await worlds.worldDetails(game, 'Old mods', inst);
  assert.equal(d.warning.level, 'bad');
});

test('older Forge (FML.ModList) is read too', () => {
  assert.deepEqual(worlds.recordedMods({ FML: { ModList: [{ ModId: 'jei', ModVersion: '4.0' }] } }), [{ modId: 'jei', version: '4.0' }]);
  assert.equal(worlds.recordedMods({ Data: {} }), null);
});

function packZip(files) { const z = new AdmZip(); z.addFile('pack.mcmeta', Buffer.from('{"pack":{"pack_format":15}}')); for (const f of files) z.addFile(f, Buffer.from('{}')); return z.toBuffer(); }

test('data packs: what level.dat says about each, turning off and on by moving files, worldgen and in-game choices are left alone', async () => {
  const game = tmpDir();
  const dir = makeWorld(game, 'W', { Data: { LevelName: 'W', DataPacks: {
    Enabled: ['vanilla', 'file/loot.zip', 'mod:jei', 'file/terrain'], Disabled: ['bundle', 'file/hated.zip'],
  } } });
  write(path.join(dir, 'datapacks', 'loot.zip'), packZip(['data/x/loot_table/a.json']));
  write(path.join(dir, 'datapacks', 'hated.zip'), packZip([]));
  write(path.join(dir, 'datapacks', 'fresh.zip'), packZip([]));
  write(path.join(dir, 'datapacks', 'terrain', 'pack.mcmeta'), '{}');
  write(path.join(dir, 'datapacks', 'terrain', 'data', 'x', 'worldgen', 'biome', 'b.json'), '{}');
  write(path.join(dir, 'datapacks', 'readme.txt'), 'not a pack');
  const before = sha(path.join(dir, 'level.dat'));
  const d = await worlds.dataPacks(dir, await worlds.readLevel(dir));
  const st = Object.fromEntries(d.files.map((f) => [f.name, f]));
  assert.deepEqual(Object.keys(st), ['fresh.zip', 'hated.zip', 'loot.zip', 'terrain']);
  assert.equal(st['loot.zip'].state, 'on');
  assert.equal(st['fresh.zip'].state, 'new');
  assert.equal(st['hated.zip'].state, 'off-game');
  assert.equal(st['hated.zip'].canToggle, false);
  assert.match(st['hated.zip'].why, /datapack enable "file\/hated.zip"/);
  assert.equal(st.terrain.worldgen, true);
  assert.equal(st.terrain.canToggle, false);
  assert.deepEqual(d.listed.map((x) => [x.id, x.enabled, x.source]), [
    ['vanilla', true, 'minecraft'], ['file/loot.zip', true, 'world'], ['mod:jei', true, 'mod'], ['file/terrain', true, 'world'], ['bundle', false, 'minecraft'], ['file/hated.zip', false, 'world'],
  ]);

  assert.deepEqual(await worlds.setDataPack(game, 'W', 'loot.zip', false), { changed: true });
  assert.ok(!fs.existsSync(path.join(dir, 'datapacks', 'loot.zip')));
  assert.ok(fs.existsSync(path.join(dir, worlds.DISABLED_DIR, 'loot.zip')));
  const off = await worlds.dataPacks(dir, await worlds.readLevel(dir));
  assert.equal(off.files.find((f) => f.name === 'loot.zip').state, 'off');
  assert.deepEqual(await worlds.setDataPack(game, 'W', 'loot.zip', false), { changed: false });
  await worlds.setDataPack(game, 'W', 'loot.zip', true);
  assert.ok(fs.existsSync(path.join(dir, 'datapacks', 'loot.zip')));
  await assert.rejects(worlds.setDataPack(game, 'W', 'terrain', false), /world generation/);
  await assert.rejects(worlds.setDataPack(game, 'W', 'hated.zip', true), /Turned off inside Minecraft/);
  await assert.rejects(worlds.setDataPack(game, 'W', '../../level.dat', false), /no longer there/);
  assert.equal(sha(path.join(dir, 'level.dat')), before, 'level.dat is never changed');
});

test('backup: a zip of the world folder in the backups folder, without session.lock, that unzips back to the same files', async () => {
  const ctx = await makeCtx();
  const game = tmpDir();
  const dir = makeWorld(game, 'My World', { Data: { LevelName: 'Mine' } });
  write(path.join(dir, 'data', 'räum.dat'), crypto.randomBytes(5000));
  write(path.join(dir, 'empty.txt'), '');
  const backups = path.join(tmpDir(), 'backups', 'worlds');
  const seen = [];
  const r = await worlds.backupWorld(ctx, game, 'My World', backups, { report: (f) => seen.push(f) });
  assert.ok(r.file.startsWith(backups));
  assert.match(path.basename(r.file), /^My World \d{4}-\d\d-\d\d \d\d-\d\d-\d\d\.zip$/);
  assert.equal(seen.at(-1), 1);
  const zip = new AdmZip(r.file);
  const names = zip.getEntries().map((e) => e.entryName).sort();
  assert.deepEqual(names, ['My World/data/räum.dat', 'My World/empty.txt', 'My World/level.dat', 'My World/region/r.0.0.mca']);
  for (const n of names) assert.deepEqual(zip.readFile(n), fs.readFileSync(path.join(game, 'saves', ...n.split('/'))), n);
  await assert.rejects(worlds.backupWorld(ctx, game, 'Nope', backups), /could not be found/);
});

test('a cancelled backup leaves no half-written zip behind', async () => {
  const game = tmpDir();
  const dir = makeWorld(game, 'W', { Data: { LevelName: 'W' } });
  for (let i = 0; i < 5; i++) write(path.join(dir, 'region', `r.${i}.mca`), Buffer.alloc(100, i));
  const backups = tmpDir();
  let cancel;
  const job = worlds.backupWorld(null, game, 'W', backups, { onCancel: (fn) => { cancel = fn; }, report: () => cancel() });
  await assert.rejects(job, /Cancelled/);
  assert.deepEqual(fs.readdirSync(backups), []);
});

test('the zip writer stores what does not shrink and deflates the rest', async () => {
  const dir = tmpDir();
  write(path.join(dir, 'a.txt'), 'hello '.repeat(1000));
  write(path.join(dir, 'b.bin'), crypto.randomBytes(2000));
  const z = await createZip(path.join(dir, 'out.zip'));
  await z.add('a.txt', path.join(dir, 'a.txt'));
  await z.add('sub/b.bin', path.join(dir, 'b.bin'));
  const r = await z.finish();
  assert.equal(r.files, 2);
  const zip = new AdmZip(path.join(dir, 'out.zip'));
  assert.equal(zip.readAsText('a.txt'), 'hello '.repeat(1000));
  assert.deepEqual(zip.readFile('sub/b.bin'), fs.readFileSync(path.join(dir, 'b.bin')));
  assert.equal(zip.getEntry('a.txt').header.method, 8);
  assert.equal(zip.getEntry('sub/b.bin').header.method, 0);
});

test('mods.toml with an inline array of mods (mods = [ { modId = ... } ]) is read', () => {
  const toml = "modLoader = 'javafml'\nloaderVersion = '[1,)'\nmods = [\n\t{ modId = 'mes', version = '2.2.0', displayName = \"Moog's End Structures\", description = 'a, b and {c}' },\n]\nissueTrackerURL = 'x'\n[[dependencies.mes]]\nmodId = \"moogs_structures\"\nmandatory = true\nversionRange = \"[4.1.0,)\"\nside = \"BOTH\"\n";
  const mods = tomlMods(toml, '');
  assert.equal(mods.length, 1);
  assert.equal(mods[0].modId, 'mes');
  assert.equal(mods[0].version, '2.2.0');
  assert.equal(mods[0].name, "Moog's End Structures");
  assert.deepEqual(mods[0].deps.map((d) => [d.modId, d.range, d.type]), [['moogs_structures', '[4.1.0,)', 'required']]);
  assert.equal(tomlMods('[[mods]]\nmodId="a"\nversion="1"\n', '')[0].modId, 'a', 'the usual form still works');
});

// ---- the tab on a fake page ----------------------------------------------------------------------
async function openWorlds({ params = {}, handlers }) {
  const went = [];
  const calls = [];
  const page = openPage(['helpers.js', 'dialogs.js', 'worlds.js'], {
    call: async (channel, ...args) => { calls.push([channel, ...args]); if (!handlers[channel]) throw new Error(`The page asked for ${channel}`); return JSON.parse(JSON.stringify(await handlers[channel](...args) ?? null)); },
    globals: { state: { settings: {} }, stale: () => false, go: (...a) => went.push(a), fmtBytes: (n) => `${n} B`, matchMedia: () => ({ matches: false }) },
  });
  page.run(`renderWorldsTab({ id: 'i1', name: 'Test' }, document.querySelector('#view'), ${JSON.stringify(params)}, 1)`);
  await page.settle();
  return { page, went, calls, text: () => page.document.querySelector('#view').textContent };
}

test('Worlds tab: the list opens a world; the world page warns about missing mods and switches data packs', async () => {
  const l = await openWorlds({ handlers: { 'worlds:list': () => [{ folder: 'w1', name: 'Base', gameMode: 'survival', lastPlayed: Date.now(), size: 10, icon: null, readable: true }] } });
  assert.match(l.text(), /Base/);
  await l.page.all('.world-row')[0].fire('click', {});
  assert.deepEqual(JSON.parse(JSON.stringify(l.went)), [['instance', { id: 'i1', tab: 'worlds', world: 'w1' }]]);

  let packs = [{ name: 'loot.zip', kind: 'zip', state: 'on', worldgen: false, canToggle: true, why: null, size: 5 }, { name: 'terrain', kind: 'folder', state: 'on', worldgen: true, canToggle: false, why: 'This pack changes world generation.', size: 5 }];
  const details = () => ({
    folder: 'w1', name: 'Base', gameMode: 'survival', lastPlayed: Date.now(), version: '1.21.1', size: 10, icon: null, running: false, open: false, modpack: null,
    mods: { recorded: true, list: [{ modId: 'gone', version: '1', status: 'missing' }, { modId: 'create', version: '6', status: 'disabled', name: 'Create' }, { modId: 'jei', version: '19', status: 'installed', name: 'JEI', installedVersion: '19' }] },
    dataPacks: { recorded: true, files: packs, listed: [{ id: 'vanilla', enabled: true, source: 'minecraft' }] },
  });
  const w = await openWorlds({ params: { world: 'w1' }, handlers: {
    'worlds:details': details,
    'worlds:setPack': (id, folder, name, on) => { packs = packs.map((p) => (p.name === name ? { ...p, state: on ? 'new' : 'off' } : p)); return { changed: true }; },
  } });
  assert.match(w.text(), /1 isn't installed and 1 is turned off/);
  assert.match(w.text(), /Not installed/);
  assert.match(w.text(), /1 installed mods match/);
  assert.equal(w.page.all('.switch').length, 1, 'only the pack that is safe to switch gets a switch');
  const box = w.page.all('.switch')[0].querySelector('input');
  box.checked = false;
  await box.fire('change', { target: box });
  await w.page.settle();
  assert.deepEqual(w.calls.find((c) => c[0] === 'worlds:setPack'), ['worlds:setPack', 'i1', 'w1', 'loot.zip', false]);
  assert.match(w.text(), /Off/);

  const fab = await openWorlds({ params: { world: 'w1' }, handlers: { 'worlds:details': () => ({ ...details(), running: true, mods: { recorded: false, why: "This loader doesn't record which mods a world uses.", list: [] } }) } });
  assert.match(fab.text(), /This loader doesn't record which mods a world uses\./);
  assert.match(fab.text(), /The game is running/);
  assert.equal(fab.page.button('Back up').disabled, true);
});

test('Worlds tab: the version warning shows in the list and on top of the world page; Fabric rows show their packs and the client-mods line', async () => {
  const warning = { kind: 'older', level: 'bad', text: "Made in 26.2. Opening it in 26.4.1 upgrades it for good, and it can't go back. Back it up first." };
  const l = await openWorlds({ handlers: { 'worlds:list': () => [{ folder: 'hc', name: 'Hardcore', gameMode: 'hardcore', lastPlayed: Date.now(), size: 10, icon: null, readable: true, warning }] } });
  const line = l.page.all('.world-warn')[0];
  assert.ok(line.classList.contains('bad'));
  assert.match(line.textContent, /Made in 26\.2\. Opening it in 26\.4\.1 upgrades it for good/);

  const w = await openWorlds({ params: { world: 'hc' }, handlers: { 'worlds:details': () => ({
    folder: 'hc', name: 'Hardcore', gameMode: 'hardcore', lastPlayed: Date.now(), version: '26.2', size: 10, icon: null, running: false, open: false, modpack: null, warning,
    mods: { recorded: true, from: 'datapacks', note: "Mods that only change the client (like Sodium) don't show up here.", list: [
      { modId: 'easyshulkerboxes', status: 'missing', subPacks: ['ender_chest', 'shulker_boxes'] },
      { modId: 'fabric-convention-tags-v2', status: 'installed', name: 'Fabric Convention Tags', subPacks: [] },
    ] },
    dataPacks: { recorded: true, files: [], listed: [] },
  }) } });
  const top = w.page.all('.notice')[0];
  assert.ok(top.classList.contains('bad'), 'red for a Hardcore world');
  assert.match(top.textContent, /Made in 26\.2/);
  assert.match(top.textContent, /Hardcore world/);
  assert.match(w.text(), /Mods that only change the client \(like Sodium\) don't show up here\./);
  assert.match(w.text(), /Packs: ender_chest, shulker_boxes/);
});

// ---- names from Modrinth, grouping, and "Install missing mods"
function fakeModrinth(ctx, { projects = [], searches = {}, fail = false } = {}) {
  const asked = { projects: [], searches: [] };
  ctx.http.json = async (url) => {
    if (fail) throw new Error('offline');
    const q = decodeURIComponent(/query=([^&]*)/.exec(url)[1]);
    asked.searches.push(q);
    return { hits: searches[q] || [] };
  };
  return {
    asked, ctx,
    projects: async (ids) => { if (fail) throw new Error('offline'); asked.projects.push(...ids); return projects.filter((p) => ids.includes(p.slug)); },
  };
}
const proj = (slug, title, type = 'mod') => ({ id: `P-${slug}`, slug, title, type, url: `https://modrinth.com/${type}/${slug}`, icon: null });

test('mod names from Modrinth: slug first ("_" as "-"), then a search whose hit must be the id; remembered, and nothing kept when offline', async () => {
  const ctx = await makeCtx();
  const mr = fakeModrinth(ctx, {
    projects: [proj('waystones', 'Waystones'), proj('toms-storage', "Tom's Simple Storage"), proj('axiom', 'Axiom pack', 'modpack')],
    searches: { wilde: [{ project_id: 'P-ww', slug: 'wilder-wild', title: 'Wilder Wild' }], speed: [{ project_id: 'X', slug: 'speedy', title: 'Speedy' }] },
  });
  const names = await worlds.lookupModNames(ctx, mr, ['waystones', 'toms_storage', 'wilderwild', 'axiom', 'speed']);
  assert.equal(names.get('waystones').title, 'Waystones');
  assert.equal(names.get('toms_storage').url, 'https://modrinth.com/mod/toms-storage');
  assert.equal(names.get('wilderwild').title, 'Wilder Wild', 'found by its first 5 letters');
  assert.equal(names.get('axiom'), null, 'a modpack with that slug is not the mod');
  assert.equal(names.get('speed'), null, '"Speedy" is not "speed"');
  assert.ok(mr.asked.searches.includes('wilderwild') && mr.asked.searches.includes('wilde'));

  const again = fakeModrinth(ctx, { fail: true });
  const cached = await worlds.lookupModNames(ctx, again, ['waystones', 'axiom']);
  assert.equal(cached.get('waystones').title, 'Waystones');
  assert.equal(cached.get('axiom'), null);
  assert.deepEqual(again.asked.projects, [], 'answered from the cache');
  const later = await worlds.lookupModNames(ctx, again, ['axiom', 'newmod'], { now: Date.now() + 8 * 86400000 });
  assert.ok(!later.has('axiom') && !later.has('newmod'), 'offline: unknown, not "not on Modrinth"');
});

test('names and links go on mods that are not installed; packs named after another listed mod that Modrinth does not know go under it', () => {
  const mods = { recorded: true, from: 'datapacks', list: [
    { modId: 'mr_dungeons_andtaverns', status: 'missing', subPacks: [] },
    { modId: 'mr_dungeons_andtavernsdeserttempleoverhaul', status: 'missing', subPacks: [] },
    { modId: 'create', status: 'missing', subPacks: [] },
    { modId: 'createaddition', status: 'missing', subPacks: [] },
    { modId: 'waystones', status: 'missing', subPacks: ['a'] },
    { modId: 'jei', status: 'installed', name: 'JEI', subPacks: [] },
  ] };
  const names = new Map([['mr_dungeons_andtaverns', null], ['mr_dungeons_andtavernsdeserttempleoverhaul', null], ['create', { projectId: 'C', title: 'Create', url: 'https://modrinth.com/mod/create' }],
    ['createaddition', { projectId: 'CA', title: 'Create Crafts & Additions', url: 'https://modrinth.com/mod/createaddition' }]]);
  const out = worlds.withModrinth(mods, names);
  const by = Object.fromEntries(out.list.map((m) => [m.modId, m]));
  assert.deepEqual(Object.keys(by), ['mr_dungeons_andtaverns', 'create', 'createaddition', 'waystones', 'jei']);
  assert.deepEqual(by.mr_dungeons_andtaverns.subPacks, ['mr_dungeons_andtavernsdeserttempleoverhaul']);
  assert.equal(by.createaddition.name, 'Create Crafts & Additions', 'a real mod on Modrinth stays its own entry');
  assert.equal(by.create.findUrl, 'https://modrinth.com/mod/create');
  assert.equal(by.waystones.findUrl, 'https://modrinth.com/mods?q=waystones', 'not looked up (offline): a search link, and no grouping');
  assert.equal(by.jei.modrinth, null);
  const forge = worlds.withModrinth({ ...mods, from: 'loader' }, names);
  assert.equal(forge.list.length, 6, 'a Forge list names real mods: nothing is folded');
});

test('"Install missing mods" only when the world is from the instance\'s Minecraft version, and only for mods found on Modrinth', () => {
  const mods = { list: [{ modId: 'a', status: 'missing', modrinth: { projectId: 'A' } }, { modId: 'b', status: 'missing', modrinth: null }, { modId: 'c', status: 'installed' }] };
  assert.deepEqual(worlds.installPlan({ version: '26.4.1' }, '26.4.1', mods), { count: 1, missing: 2, notFound: ['b'], show: true, why: null });
  const other = worlds.installPlan({ version: '26.2' }, '26.4.1', mods);
  assert.equal(other.show, false);
  assert.match(other.why, /hidden because this world was saved in Minecraft 26\.2 and this instance runs 26\.4\.1/);
  assert.match(worlds.installPlan({ version: '26.4.1' }, '26.4.1', { list: [mods.list[1]] }).why, /None of the missing mods were found on Modrinth/);
  assert.equal(worlds.installPlan({ version: '26.4.1' }, '26.4.1', { list: [mods.list[2]] }).why, null);
});

test('Worlds tab: folder under the title, names, Find on Modrinth, and the install button or why it is hidden', async () => {
  const opened = [];
  const base = {
    folder: 'Hardcore (Season one) - Copy', name: 'Hardcore (Season one)', gameMode: 'hardcore', lastPlayed: Date.now(), version: '26.4.1', size: 10, icon: null, running: false, open: false, modpack: null,
    mods: { recorded: true, from: 'datapacks', note: 'x', list: [
      { modId: 'wilderwild', status: 'missing', name: 'Wilder Wild', subPacks: [], modrinth: { projectId: 'WW' }, findUrl: 'https://modrinth.com/mod/wilder-wild' },
      { modId: 'mr_speed', status: 'missing', subPacks: [], modrinth: null, findUrl: 'https://modrinth.com/mods?q=mr_speed' },
    ] },
    dataPacks: { recorded: true, files: [], listed: [] },
    install: { show: true, count: 1, missing: 2, notFound: ['mr_speed'], why: null },
  };
  let installs = 0;
  const w = await openWorlds({ params: { world: base.folder }, handlers: {
    'worlds:details': () => base, 'shell:open': (u) => { opened.push(u); },
    'worlds:installMissing': () => { installs++; return { installed: ['Wilder Wild'], failed: [], notFound: ['mr_speed'] }; },
  } });
  assert.equal(w.page.all('.world-folder')[0].textContent, 'Folder: Hardcore (Season one) - Copy');
  assert.match(w.text(), /Wilder Wild/);
  await w.page.button('Find on Modrinth').fire('click', {});
  await w.page.button('Search Modrinth').fire('click', {});
  assert.deepEqual(opened, ['https://modrinth.com/mod/wilder-wild', 'https://modrinth.com/mods?q=mr_speed']);
  assert.match(w.text(), /couldn't be found on Modrinth by their id: mr_speed/);
  await w.page.button('Install 1 missing mod').fire('click', {});
  await w.page.settle();
  assert.equal(installs, 1);

  const hidden = await openWorlds({ params: { world: base.folder }, handlers: { 'worlds:details': () => ({ ...base, version: '26.2', install: { show: false, count: 1, missing: 2, notFound: [], why: '"Install missing mods" is hidden because this world was saved in Minecraft 26.2 and this instance runs 26.4.1.' } }) } });
  assert.ok(!hidden.page.all('button').some((b) => b.textContent.startsWith('Install')));
  assert.match(hidden.text(), /hidden because this world was saved in Minecraft 26\.2/);
});
