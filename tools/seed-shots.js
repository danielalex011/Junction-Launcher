'use strict';
// The demo data for the README screenshots (tools/screenshots.js). It is tools/seed-home.js plus a few touches so the
// pictures look like real use. The test fixtures (seed-demo, seed-home, mock-network) stay as they are.
//   node tools/seed-shots.js <data folder> <hash map file>
//
// - two instances get ordinary names;
// - the update channel is "Releases only", so the review window's "Default to the newest of" says so;
// - the theme card for new users is closed, and some instances have a picture of their own;
// - some instances are in groups, for the Library picture;
// - "Fabric 26.1.2" has crashed: the real Crash Assistant reads a made-up crash report about a made-up mod;
// - <hash map file> tells tools/shots-network.js which mod each downloaded file is (sha1 -> project id), so the
//   simulated Modrinth can offer each one a newer version.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createContext } = require('../src/core/context');
const { Instances } = require('../src/core/instances');
const { InstanceIcons } = require('../src/core/instanceicons');
const crashfiles = require('../src/core/minecraft/crashfiles');
const modchanges = require('../src/core/minecraft/modchanges');

const RENAMES = { 'Fabric 26.1.2 test': 'Creative Builds', 'All the Mods 10 – the really long named expedition pack': 'Kitchen Sink' };
const GROUPS = { Modpacks: ['Craftoria', 'Lantern Pack', 'Prominence II', 'Create: Astral', 'Kitchen Sink', 'Skyblock Redux'], Building: ['Creative Builds', 'Builders Tools'] };
const PICTURES = { 'Creative Builds': ['house', 'sky'], 'Builders Tools': ['axe', 'green'], 'Fabric 26.1.2': ['gem', 'violet'], 'Vanilla 26.2': ['grass', 'teal'], 'Skyblock Redux': ['tree', 'blue'], 'Quilt Playground': ['slime', 'pink'] };

const CRASH_REPORT = `---- Minecraft Crash Report ----

Time: 2026-01-01 12:00:00
Description: Initializing game

java.lang.RuntimeException: Could not execute entrypoint stage 'client' due to errors, provided by 'fancyhud' at 'com.example.fancyhud.FancyHudClient'!
	at net.fabricmc.loader.impl.FabricLoaderImpl.lambda$invokeEntrypoints$2(FabricLoaderImpl.java:403)
	at net.fabricmc.loader.impl.FabricLoaderImpl.invokeEntrypoints(FabricLoaderImpl.java:401)
	at net.fabricmc.loader.impl.game.minecraft.Hooks.startClient(Hooks.java:53)
Caused by: java.lang.NullPointerException: Cannot read field "scale" because "config" is null
	at com.example.fancyhud.FancyHudClient.onInitializeClient(FancyHudClient.java:42)
`;

/** Fancy HUD (made up) was updated from 2.0 to 2.1 and now stops the game: what the app itself does after such a session. */
async function seedCrash(ctx, instances, inst) {
  const gameDir = instances.gameDir(inst.id);
  const instDir = instances.instDir(inst.id);
  fs.mkdirSync(path.join(gameDir, 'crash-reports'), { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'crash-reports', 'crash-2026-01-01_12.00.00-client.txt'), CRASH_REPORT);
  const idx = await instances.readIndex(inst.id);
  const mods = (await instances.listContent(inst.id, 'mod')).map((m) => ({ ...m, sha1: idx.files[m.file]?.sha1 || null }));
  const now = modchanges.snapshotMods(mods);
  const good = now.map((m) => (m.modId === 'fancyhud' ? { ...m, version: '2.0', sha1: '0'.repeat(40) } : m));
  await modchanges.saveGoodLaunch(instDir, good);
  await crashfiles.saveCrash(instDir, await crashfiles.diagnose({
    gameDir, exitCode: 1, mods, changes: modchanges.diffMods(good, now), cacheDir: ctx.paths.cache, meta: { instanceName: inst.name, mcVersion: inst.mcVersion, loader: 'Fabric' },
  }));
}

(async () => {
  const dir = path.resolve(process.argv[2] || 'demo-shots-data');
  const mapFile = path.resolve(process.argv[3] || path.join(dir, 'shots-hashes.json'));
  execFileSync(process.execPath, [path.join(__dirname, 'seed-home.js'), dir], { stdio: 'ignore' });
  const ctx = await createContext(dir);
  const instances = new Instances(ctx);
  await ctx.settings.update({ updateChannel: 'release', appearance: { themeCardDismissed: true } });
  const map = {};
  for (const inst of await instances.list()) {
    if (RENAMES[inst.name]) await instances.update(inst.id, { name: RENAMES[inst.name] });
    for (const t of ['mod', 'resourcepack', 'shader']) await instances.listContent(inst.id, t); // hashes every file into content.json
    const idx = await instances.readIndex(inst.id);
    for (const e of Object.values(idx.files)) if (e.sha1 && e.source === 'modrinth') map[e.sha1] = String(e.projectId);
  }
  fs.writeFileSync(mapFile, JSON.stringify(map));
  // Home's cached update counts: only what the simulated Modrinth really offers (the 4 mods of "Fabric 26.1.2") plus
  // Lantern Pack's pack update, so Home, Library and the review window all agree.
  const homeFile = path.join(ctx.paths.cache, 'home.json');
  const cache = JSON.parse(fs.readFileSync(homeFile, 'utf8'));
  const fabric = (await instances.list()).find((i) => i.name === 'Fabric 26.1.2');
  cache.updates.byInstance = { [fabric.id]: 4 };
  fs.writeFileSync(homeFile, JSON.stringify(cache));
  const all = await instances.list();
  for (const [name, members] of Object.entries(GROUPS)) await instances.saveGroup({ name, ids: all.filter((i) => members.includes(i.name)).map((i) => i.id) });
  const icons = new InstanceIcons(ctx, instances);
  for (const i of all) if (PICTURES[i.name]) await icons.setSymbol(i.id, { symbol: PICTURES[i.name][0], color: PICTURES[i.name][1] });
  await seedCrash(ctx, instances, fabric);
  console.log(`Screenshot data in ${dir}`);
})();
