'use strict';
// A second linked modpack (v0.2.7): its own locked layer (layerOf 'pack2'), converting a template layer (exact matches only,
// labels only), "Add missing files" with its own review, the main pack winning overlaps, the newer loader build, Undo of the
// newest backup only, unlinking. Plus one test per place that used to read `fromPack` directly and now goes through layerOf.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createContext } = require('../src/core/context');
const { Instances, layerOf, hasSecondPack } = require('../src/core/instances');
const { createSources } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { Modpacks } = require('../src/core/content/modpacks');
const { PackLink, pickLoader, additionsCoveredBy } = require('../src/core/content/packlink');
const { SecondPack } = require('../src/core/content/secondpack');
const { Templates } = require('../src/core/content/templates');
const { tmpDir, fabricJar } = require('./helpers');
const mock = require('../tools/mock-network');

const ROOT = path.join(__dirname, '..');

/**
 * Lantern Pack 4.1.9 (main) with a template "Ember Pack" on top, the way Junction made "pack + template" instances before
 * v0.2.7: Ember Core 1.0 (byte for byte Ember Pack's), Ember Tools 1.9 (Ember Pack has 2.0), plus mine.jar you added yourself.
 * An "Ember Pack" instance is linked to Ember Pack 1.0, so the template's pack can be found by name.
 */
async function setup() {
  const ctx = await createContext(tmpDir(), { fetchImpl: mock });
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const modpacks = new Modpacks(ctx, instances, content, sources);
  const packs = new PackLink(ctx, instances, content, modpacks, sources);
  const templates = new Templates(ctx, instances, content);
  const second = new SecondPack(ctx, instances, content, modpacks, sources, packs, templates);
  const ember = (await modpacks.installFromSource({ source: 'modrinth', projectId: 'EMBER', versionId: 'emb10' })).instance;
  await packs.label(ember.id);
  const main = (await modpacks.installFromSource({ source: 'modrinth', projectId: 'LANTERN', versionId: 'lan419' })).instance;
  await packs.label(main.id);
  const mods = path.join(instances.gameDir(main.id), 'mods');
  fs.copyFileSync(path.join(instances.gameDir(ember.id), 'mods', 'embercore-1.0.jar'), path.join(mods, 'embercore-1.0.jar'));
  fs.writeFileSync(path.join(mods, 'embertools-1.9.jar'), fabricJar('embertools', 'Ember Tools', '1.9'));
  fs.writeFileSync(path.join(mods, 'mine.jar'), fabricJar('minemod', 'Mine', '1.0'));
  await instances.listContent(main.id, 'mod');
  const tpl = { id: 'ember-pack', name: 'Ember Pack' };
  await instances.withIndex(main.id, (idx) => {
    idx.files['mods/embercore-1.0.jar'].fromTemplate = tpl;
    idx.files['mods/embertools-1.9.jar'].fromTemplate = tpl;
  });
  fs.mkdirSync(templates.dirOf('ember-pack'), { recursive: true });
  fs.writeFileSync(path.join(templates.dirOf('ember-pack'), 'template.json'), JSON.stringify({ id: 'ember-pack', name: 'Ember Pack', created: 1, mcVersion: '26.1.2', loader: { type: 'fabric' }, include: {}, content: { mod: [], resourcepack: [], shader: [] }, files: [], skipped: [] }));
  await instances.update(main.id, { template: tpl });
  return { ctx, instances, sources, content, modpacks, packs, templates, second, id: main.id, emberId: ember.id, gd: instances.gameDir(main.id) };
}

const ref = { source: 'modrinth', projectId: 'EMBER', versionId: 'emb10', name: 'Ember Pack' };
const index = (s, id = s.id) => JSON.parse(fs.readFileSync(path.join(s.instances.instDir(id), 'content.json'), 'utf8'));

function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = `${crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')}@${fs.statSync(p).mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}

async function converted() {
  const s = await setup();
  await s.second.convert(s.id, ref);
  return s;
}

// ------------------------------------------------------------------ pure parts
test('layerOf: the main pack wins, then the second pack, the rest is yours; hasSecondPack needs a linked main pack', () => {
  assert.equal(layerOf({ fromPack: true, fromPack2: true }), 'pack');
  assert.equal(layerOf({ fromPack2: true }), 'pack2');
  assert.equal(layerOf({ fromTemplate: { id: 'x' } }), 'mine');
  assert.equal(layerOf(null), 'mine');
  assert.equal(layerOf({ fromPack: false, layer: 'pack2' }), 'pack2', 'a summary item that only carries its layer');
  const pack = { source: 'modrinth', projectId: 'A', versionId: '1' };
  assert.equal(hasSecondPack({ pack, pack2: { source: 'curseforge', projectId: 5 } }), true);
  assert.equal(hasSecondPack({ pack: null, pack2: { source: 'curseforge', projectId: 5 } }), false);
  assert.equal(hasSecondPack({ pack, pack2: { source: 'file' } }), false);
});

test('pickLoader: same loader type, the newer build of the two wins and says why', () => {
  const main = { type: 'neoforge', version: '21.1.180' };
  const p = pickLoader(main, { type: 'neoforge', version: '21.1.200' }, { mainName: 'ATS', secondName: 'New World' });
  assert.deepEqual([p.loader.version, p.from], ['21.1.200', 'pack2']);
  assert.match(p.reason, /New World needs 21\.1\.200, newer than ATS's 21\.1\.180/);
  assert.equal(pickLoader(main, { type: 'neoforge', version: '21.1.90' }).from, 'pack', 'an older second build: the main one stays');
  assert.match(pickLoader(main, { type: 'neoforge', version: '21.1.180' }).reason, /Both packs/);
  assert.equal(pickLoader(main, { type: 'fabric', version: '9' }).loader, main, 'another loader type never mixes in');
});

test('additionsCoveredBy layer "pack2": the second pack\'s copies of what the main pack ships (the main pack wins)', () => {
  const manifest = { files: [{ rel: 'mods/zoomify-2.14.jar', type: 'mod', source: 'modrinth', projectId: 'ZOOMR' }] };
  const entries = {
    'mods/zoomify-2.15.jar': { fromPack2: true, source: 'modrinth', projectId: 'ZOOMR' },
    'mods/zoomify-2.13.jar': { source: 'modrinth', projectId: 'ZOOMR' },
  };
  assert.deepEqual(additionsCoveredBy(entries, manifest, new Set(), 'pack2'), ['mods/zoomify-2.15.jar']);
  assert.deepEqual(additionsCoveredBy(entries, manifest), ['mods/zoomify-2.13.jar'], 'the default still means your additions only');
});

// ------------------------------------------------------------------ converting a template layer
test('candidates: an older template is matched by name to a linked instance; a new one says which pack it came from', async () => {
  const s = await setup();
  const c = await s.second.candidates(s.id);
  assert.equal(c.length, 1);
  assert.deepEqual([c[0].projectId, c[0].versionId, c[0].via, c[0].instanceName], ['EMBER', 'emb10', 'instance', 'Ember Pack']);
  // A template saved from a linked instance remembers its pack (v0.2.7): found without an instance to match.
  const saved = await s.templates.save(s.emberId, { name: 'Ember saved' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.templates.dirOf(saved.id), 'template.json'), 'utf8')).sourcePack, { source: 'modrinth', projectId: 'EMBER', versionId: 'emb10', name: 'Ember Pack', versionName: '1.0' });
  const f = path.join(s.templates.dirOf('ember-pack'), 'template.json');
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), name: 'Renamed', sourcePack: { source: 'modrinth', projectId: 'EMBER', versionId: 'emb10', name: 'Ember Pack', versionName: '1.0' } }));
  await s.instances.update(s.id, { template: { id: 'ember-pack', name: 'Renamed' } });
  const c2 = await s.second.candidates(s.id);
  assert.deepEqual(c2.map((x) => x.via), ['template']);
  assert.deepEqual(await s.second.candidates(s.emberId), [], 'no template, nothing to convert');
});

test('convert preview: exact matches move, other versions and your own files stay, nothing is written', async () => {
  const s = await setup();
  const before = snapshot(s.gd);
  const idxBefore = fs.readFileSync(path.join(s.instances.instDir(s.id), 'content.json'), 'utf8');
  const p = await s.second.convertPreview(s.id, ref);
  assert.equal(p.blocked, null);
  assert.deepEqual(p.moves.map((m) => m.rel), ['mods/embercore-1.0.jar']);
  assert.deepEqual(p.stays.map((m) => [m.rel, m.why]), [['mods/embertools-1.9.jar', 'other version']]);
  assert.equal(p.yours, 1, 'mine.jar is yours and is not touched');
  assert.equal(p.mainHas, 1, 'Sodium 0.6.0 is the same file in both packs: the main pack keeps it');
  assert.equal(p.missing, 4);
  assert.equal(p.fromRecord, true, 'read from the Ember instance\'s record, no download');
  assert.deepEqual([p.loaderPick.from, p.loaderPick.loader.version], ['pack2', '0.17.5']);
  assert.deepEqual(snapshot(s.gd), before);
  assert.equal(fs.readFileSync(path.join(s.instances.instDir(s.id), 'content.json'), 'utf8'), idxBefore);
});

test('convert: links the second pack and relabels only; no file changes, the loader waits for Add missing files', async () => {
  const s = await setup();
  const before = snapshot(s.gd);
  await assert.rejects(s.second.convert(s.id, ref, { expectMoves: 5 }), /changed since the review/);
  assert.equal((await s.instances.get(s.id)).pack2, undefined, 'a stale review writes nothing');
  const r = await s.second.convert(s.id, ref, { expectMoves: 1 });
  assert.deepEqual([r.moved, r.stayed], [1, 1]);
  const inst = await s.instances.get(s.id);
  assert.deepEqual([inst.pack2.projectId, inst.pack2.versionId, inst.pack2.name, inst.pack2.loader.version], ['EMBER', 'emb10', 'Ember Pack', '0.17.5']);
  assert.equal(inst.loader.version, '0.17.3');
  const idx = index(s);
  assert.equal(layerOf(idx.files['mods/embercore-1.0.jar']), 'pack2');
  assert.equal(idx.files['mods/embercore-1.0.jar'].fromTemplate.id, 'ember-pack', 'kept, so unlinking puts it back exactly');
  assert.equal(layerOf(idx.files['mods/embertools-1.9.jar']), 'mine');
  assert.equal(layerOf(idx.files['mods/mine.jar']), 'mine');
  assert.equal(idx.packLabels2.versionId, 'emb10');
  assert.ok(fs.existsSync(path.join(s.instances.instDir(s.id), 'pack-record-2.json')));
  assert.deepEqual(snapshot(s.gd), before, 'no file was downloaded, changed or deleted');
  await assert.rejects(s.second.convert(s.id, ref), /already follows a second modpack/);
  assert.deepEqual(await s.second.candidates(s.id), [], 'no more offer once linked');
});

test('convert is refused for a pack for another Minecraft version or loader type', async () => {
  const s = await setup();
  await s.instances.update(s.id, { mcVersion: '26.2' });
  const p = await s.second.convertPreview(s.id, ref);
  assert.match(p.blocked, /^Lantern Pack is Fabric for 26\.2, Ember Pack is Fabric for 26\.1\.2\. They can't run together\./);
  await assert.rejects(s.second.convert(s.id, ref), /has to match the main pack/);
});

// ------------------------------------------------------------------ the second layer, place by place (layerOf)
test('instances: listContent gives the layer; added counts leave the second pack out', async () => {
  const s = await converted();
  const mods = await s.instances.listContent(s.id, 'mod');
  const it = mods.find((m) => m.file === 'mods/embercore-1.0.jar');
  assert.deepEqual([it.layer, it.fromPack, it.fromPack2], ['pack2', false, true]);
  assert.equal(mods.find((m) => m.file === 'mods/sodium-0.6.0.jar').layer, 'pack');
  assert.equal((await s.instances.addedCounts())[s.id], 2, 'Ember Tools 1.9 + mine.jar, not Ember Core');
});

test('manager: second-pack files are locked, skipped by Update all, said to be in the pack, and the Installed marks know the layer', async () => {
  const s = await converted();
  assert.deepEqual(await s.content.lockedRels(s.id, ['mods/embercore-1.0.jar', 'mods/mine.jar']), ['mods/embercore-1.0.jar']);
  const info = await s.content.installedInfo(s.id);
  assert.ok(info.titles.length);
  // installVersion: the same mod as a second-pack file is never added twice (the project a Modrinth hash lookup would give it)
  await s.instances.withIndex(s.id, (idx) => { Object.assign(idx.files['mods/embercore-1.0.jar'], { source: 'modrinth', projectId: 'EMBCORE' }); });
  assert.equal(info.projects['modrinth:EMBCORE'], undefined);
  assert.equal((await s.content.installedInfo(s.id)).projects['modrinth:EMBCORE'].layer, 'pack2');
  const r = await s.content.installVersion(s.id, { source: 'modrinth', projectId: 'EMBCORE', id: 'x', versionNumber: '1.1', files: [], deps: [] }, { project: { title: 'Ember Core' } });
  assert.deepEqual(r.skipped, [{ title: 'Ember Core', reason: 'already included in Ember Pack' }]);
  // checkUpdates never offers a second-pack file
  const ups = await s.content.checkUpdates(s.id).catch(() => []);
  assert.ok(!(ups || []).some((u) => u.file === 'mods/embercore-1.0.jar'));
});

test('manager: a blocked second-pack file added by hand goes into the second layer with its pack file', async () => {
  const s = await converted();
  const f = path.join(tmpDir(), 'blocked.jar');
  fs.writeFileSync(f, fabricJar('blockedmod', 'Blocked', '1.0'));
  await s.content.acceptManualFile(s.id, { rel: 'mods/blocked-1.0.jar', source: 'curseforge', projectId: 9, versionId: 90, title: 'Blocked', fromPack: false, layer: 'pack2' }, f);
  const e = index(s).files['mods/blocked-1.0.jar'];
  assert.equal(layerOf(e), 'pack2');
  assert.equal(e.packFile.rel, 'mods/blocked-1.0.jar');
});

test('packlink: main-pack labelling and label repair leave the second layer alone', async () => {
  const s = await converted();
  await s.packs.label(s.id);
  assert.equal(layerOf(index(s).files['mods/embercore-1.0.jar']), 'pack2');
  const fixed = await s.packs.repairLabels(s.id);
  assert.equal(fixed.moved, 0);
  assert.equal(layerOf(index(s).files['mods/embercore-1.0.jar']), 'pack2');
});

test('templates: backfill, matching and the plan see the second pack\'s files as pack files', async () => {
  const s = await converted();
  const have = await s.templates.haveList(s.id);
  assert.equal(have.find((x) => x.rel === 'mods/embercore-1.0.jar').layer, 'pack2');
  // the backfill only counts your additions: two here, below its minimum, so it stays quiet
  const done = await s.templates.backfillInstances();
  assert.deepEqual(done, []);
  // a template's mod that the second pack already has is "in the pack", named
  await s.instances.withIndex(s.id, (idx) => { Object.assign(idx.files['mods/embercore-1.0.jar'], { source: 'modrinth', projectId: 'EMBCORE' }); });
  const f = path.join(s.templates.dirOf('ember-pack'), 'template.json');
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), content: { mod: [{ source: 'modrinth', projectId: 'EMBCORE', title: 'Ember Core' }], resourcepack: [], shader: [] } }));
  const inst = await s.instances.get(s.id);
  const plan = await s.templates.plan('ember-pack', { mcVersion: inst.mcVersion, loader: inst.loader, instanceId: s.id });
  const item = plan.items.find((i) => i.projectId === 'EMBCORE');
  assert.deepEqual([item.status, item.have, item.reason], ['have', 'pack', 'Already in Ember Pack']);
});

test('modpacks: failed downloads are kept per layer, and a retried second-pack file returns to its layer', async () => {
  const s = await converted();
  const rec = JSON.parse(fs.readFileSync(path.join(s.instances.instDir(s.id), 'pack-record-2.json'), 'utf8'));
  const tools = rec.files.find((f) => f.rel === 'mods/embertools-2.0.jar');
  await s.modpacks.recordFailures(s.id, [{ path: tools.rel, urls: tools.urls, hashes: { sha1: tools.sha1, sha512: tools.sha512 }, size: tools.size, source: 'modrinth', packFile: { rel: tools.rel, sha1: tools.sha1 }, error: 'x' }], 'pack2');
  await s.modpacks.recordFailures(s.id, [], 'pack'); // the main pack's install clears only its own list
  assert.equal(index(s).failed['mods/embertools-2.0.jar'].layer, 'pack2');
  const r = await s.modpacks.retryFailed(s.id);
  assert.deepEqual(r.fixed, ['mods/embertools-2.0.jar']);
  const e = index(s).files['mods/embertools-2.0.jar'];
  assert.equal(layerOf(e), 'pack2');
  assert.equal(e.packFile.rel, 'mods/embertools-2.0.jar');
  assert.equal(index(s).failed, undefined);
});

// ------------------------------------------------------------------ adding the second pack's missing files
test('missing files review: what is added, what the main pack or you already have, configs, and the newer loader', async () => {
  const s = await converted();
  const before = snapshot(s.gd);
  const p = await s.second.missingPreview(s.id);
  assert.deepEqual(p.add.map((f) => f.rel).sort(), ['mods/ember-extras-1.0.jar', 'resourcepacks/ember-ui.zip']);
  assert.deepEqual(p.mainCovers, []);
  assert.deepEqual(p.shared.map((r) => [r.key, r.use, r.usedVersion, r.otherVersion, r.switches]), [['modrinth:ZOOMR', 'pack2', '2.15', '2.14', true]], "Ember's Zoomify is newer than Lantern's");
  assert.equal(p.newer, 1);
  assert.deepEqual(p.yoursKept.map((y) => [y.title, y.yours]), [['embertools-2.0', 'Ember Tools']]);
  assert.deepEqual(p.configs, ['config/ember.toml']);
  assert.equal(p.mainConfigs, 1, 'lantern.toml: the main pack\'s version is used');
  assert.equal(p.needsPackFile, true);
  assert.deepEqual([p.loader.from.version, p.loader.to.version], ['0.17.3', '0.17.5']);
  assert.deepEqual(snapshot(s.gd), before, 'the review writes nothing');
  const sum = await s.second.summary(s.id);
  assert.deepEqual([sum.missing, sum.newerCopies], [3, 1]);
});

test('add missing files: one backup, files into the second layer, configs never overwritten, the newer loader, a stale review refused', async () => {
  const s = await converted();
  const lantern = fs.readFileSync(path.join(s.gd, 'config', 'lantern.toml'), 'utf8');
  await assert.rejects(s.second.addMissing(s.id, { expect: { add: 9, configs: 1 } }), /changed since the review/);
  const r = await s.second.addMissing(s.id, { expect: { add: 2, configs: 1 } });
  assert.deepEqual(r.added.sort(), ['mods/ember-extras-1.0.jar', 'resourcepacks/ember-ui.zip']);
  assert.equal(r.configs, 1);
  assert.equal(r.loader.version, '0.17.5');
  assert.equal((await s.instances.get(s.id)).loader.version, '0.17.5');
  const idx = index(s);
  for (const rel of r.added) assert.equal(layerOf(idx.files[rel]), 'pack2', rel);
  assert.equal(fs.readFileSync(path.join(s.gd, 'config', 'ember.toml'), 'utf8'), 'embers = 3');
  assert.equal(fs.readFileSync(path.join(s.gd, 'config', 'lantern.toml'), 'utf8'), lantern, 'the main pack wins its config');
  const hist = await s.packs.history(s.id);
  assert.deepEqual([hist[0].layer, hist[0].action, hist[0].canUndo], ['pack2', 'add-missing', true]);
  const sum = await s.second.summary(s.id);
  assert.deepEqual([sum.missing, sum.loader.pending, sum.loader.pick.from], [0, false, 'pack2']);
});

test('a CurseForge file the author blocks goes to the manual-download flow, not the failed list (old records too)', async () => {
  const s = await converted();
  const f = path.join(s.instances.instDir(s.id), 'pack-record-2.json');
  const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
  // one as a v0.2.7 record keeps it, one as an older record did (no flag, no URL)
  rec.files.push({ rel: 'mods/blocked-a-1.0.jar', type: 'mod', sha1: 'aa', size: 5, urls: [], source: 'curseforge', projectId: 501, versionId: 5001, title: 'Blocked A', blocked: { pageUrl: 'https://www.curseforge.com/minecraft/mc-mods/a/files/5001' } });
  rec.files.push({ rel: 'mods/blocked-b-1.0.jar', type: 'mod', sha1: 'bb', size: 5, urls: [], source: 'curseforge', projectId: 502, versionId: 5002, title: 'Blocked B' });
  fs.writeFileSync(f, JSON.stringify(rec));
  const p = await s.second.missingPreview(s.id);
  assert.deepEqual(p.add.filter((x) => x.blocked).map((x) => x.title).sort(), ['Blocked A', 'Blocked B']);
  const r = await s.second.addMissing(s.id);
  assert.deepEqual(r.blocked.map((b) => [b.title, b.layer]).sort(), [['Blocked A', 'pack2'], ['Blocked B', 'pack2']]);
  assert.equal(r.blocked.find((b) => b.title === 'Blocked A').pageUrl, 'https://www.curseforge.com/minecraft/mc-mods/a/files/5001');
  assert.deepEqual(r.failed, [], 'never "failed": they need the user');
  // and saveRecord keeps the flag
  const m = { format: 'curseforge', files: [{ rel: 'mods/x.jar', type: 'mod', sha1: 'x', urls: [], source: 'curseforge', projectId: 1, versionId: 2, blocked: { pageUrl: 'https://www.curseforge.com/x/files/2' } }], config: [] };
  await s.packs.saveRecord(s.id, (await s.instances.get(s.id)).pack2, m, 'pack2');
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')).files[0].blocked, { pageUrl: 'https://www.curseforge.com/x/files/2' });
});

// ------------------------------------------------------------------ the main pack with a second pack on top
test('main pack update keeps the second layer, its failed list and the newer loader; Undo is for the newest backup only', async () => {
  const s = await converted();
  await s.second.addMissing(s.id);
  await s.modpacks.recordFailures(s.id, [{ path: 'mods/x.jar', urls: [], hashes: {}, size: 1, source: 'modrinth', error: 'x' }], 'pack2');
  const p = await s.packs.preview(s.id, 'lan420');
  assert.equal(p.second.blocked, null);
  assert.equal(p.keptAdditions, 2, 'only your additions count as kept additions');
  const r = await s.packs.applyVersion(s.id, 'lan420', { exact: true });
  assert.deepEqual(r.secondCovered, []);
  const inst = await s.instances.get(s.id);
  assert.equal(inst.pack.versionId, 'lan420');
  assert.equal(inst.loader.version, '0.17.5', 'the newer build of the two stays');
  const idx = index(s);
  for (const rel of ['mods/embercore-1.0.jar', 'mods/ember-extras-1.0.jar', 'resourcepacks/ember-ui.zip']) {
    assert.equal(layerOf(idx.files[rel]), 'pack2', rel);
    assert.ok(fs.existsSync(path.join(s.gd, rel)), rel);
  }
  assert.equal(idx.failed['mods/x.jar'].layer, 'pack2');
  const hist = await s.packs.history(s.id);
  assert.deepEqual(hist.map((x) => [x.layer, x.canUndo]), [['pack', true], ['pack2', false]]);
  await assert.rejects(s.packs.undo(s.id, hist[1].stamp), /Only the most recent/);
  await s.packs.undo(s.id, hist[0].stamp);
  assert.equal((await s.instances.get(s.id)).pack.versionId, 'lan419');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.instances.instDir(s.id), 'pack-record-2.json'), 'utf8')).versionId, 'emb10', 'the second record comes back too');
});

test('reinstall without your additions keeps the second layer', async () => {
  const s = await converted();
  await s.packs.applyVersion(s.id, 'lan419', { action: 'reinstall', keepAdditions: false });
  assert.ok(fs.existsSync(path.join(s.gd, 'mods', 'embercore-1.0.jar')));
  assert.ok(!fs.existsSync(path.join(s.gd, 'mods', 'mine.jar')));
  assert.equal(layerOf(index(s).files['mods/embercore-1.0.jar']), 'pack2');
});

test('main pack version for another Minecraft version or loader type is blocked while a second pack is linked', async () => {
  const s = await converted();
  const inst = await s.instances.get(s.id);
  const check = s.packs.secondPackCheck(inst, { mcVersion: '26.2', loader: { type: 'fabric' }, version: { versionNumber: '5.0' }, files: [] }, {});
  assert.equal(check.blocked, "Ember Pack is Fabric for 26.1.2, Lantern Pack 5.0 is Fabric for 26.2. They can't run together. Unlink Ember Pack first, or wait until it has a version for Fabric 26.1.2.");
  assert.equal(s.packs.secondPackCheck(inst, { mcVersion: '26.1.2', loader: { type: 'fabric', version: '0.18.0' }, version: {}, files: [] }, {}).loader.loader.version, '0.18.0');
  assert.equal(s.packs.secondPackCheck({ ...inst, pack2: null }, { files: [] }, {}), null);
});

test('restore a second-pack file the user changed puts the second pack\'s file back in its layer', async () => {
  const s = await converted();
  fs.writeFileSync(path.join(s.gd, 'mods', 'embercore-1.0.jar'), fabricJar('embercore', 'Ember Core', '9.9'));
  await s.instances.withIndex(s.id, (idx) => { idx.files['mods/embercore-1.0.jar'].packChanged = true; idx.files['mods/embercore-1.0.jar'].sha1 = 'changed'; });
  await s.packs.restoreFile(s.id, 'mods/embercore-1.0.jar');
  const e = index(s).files['mods/embercore-1.0.jar'];
  assert.equal(layerOf(e), 'pack2');
  assert.equal(e.packChanged, undefined);
  assert.equal(crypto.createHash('sha1').update(fs.readFileSync(path.join(s.gd, 'mods', 'embercore-1.0.jar'))).digest('hex'), e.packFile.sha1);
});

// ------------------------------------------------------------------ unlinking
test('unlinking the second pack makes its files yours again; unlinking the main pack unlinks both', async () => {
  const s = await converted();
  const before = snapshot(s.gd);
  await s.second.unlink(s.id);
  const inst = await s.instances.get(s.id);
  assert.equal(inst.pack2, null);
  assert.equal(inst.unlinkedPack2.projectId, 'EMBER');
  const e = index(s).files['mods/embercore-1.0.jar'];
  assert.deepEqual([layerOf(e), e.fromTemplate.id, e.packFile], ['mine', 'ember-pack', undefined]);
  assert.ok(!fs.existsSync(path.join(s.instances.instDir(s.id), 'pack-record-2.json')));
  assert.deepEqual(snapshot(s.gd), before);
  const main = fs.readFileSync(path.join(ROOT, 'src', 'main', 'main.js'), 'utf8');
  assert.match(main, /if \(inst\.pack2\) await secondpack\.unlink\(id\)/, 'pack:unlink unlinks the second pack first');
});

// ------------------------------------------------------------------ wiring and the rule
// ------------------------------------------------------------------ the second pack's own updates (v0.2.8)
// Ember Pack 1.1 (same Minecraft, loader 0.17.6): Ember Core 1.0 -> 1.1, Ember Tools dropped, Ember Bloom added, ember-ui v2,
// ember.toml changed, ember-bloom.toml new. Ember Pack 2.0 (beta) is for Minecraft 26.2.
async function withMissing() {
  const s = await converted();
  await s.second.addMissing(s.id);
  return s;
}
const mainLayer = (s) => Object.fromEntries(Object.entries(index(s).files).filter(([, e]) => layerOf(e) === 'pack').map(([rel, e]) => [rel, e.sha1]));

test('second pack: its own update check and version list (another Minecraft version is listed, and marked)', async () => {
  const s = await converted();
  const u = await s.second.checkUpdate(s.id);
  assert.deepEqual([u.versionId, u.versionName], ['emb11', '1.1'], 'the newest release, not the 26.2 beta');
  const list = await s.second.versionList(s.id);
  assert.deepEqual(list.map((v) => [v.id, v.current, v.otherGame]), [['emb20', false, true], ['emb11', false, false], ['emb10', true, false], ['emb09', false, false]]);
  assert.equal(await s.second.checkUpdate(s.emberId), null, 'no second pack, nothing to check');
});

test('second pack update review: exact, only its own layer, the main pack\'s files and configs win, nothing is written', async () => {
  const s = await withMissing();
  const before = snapshot(s.gd);
  const p = await s.second.updatePreview(s.id, 'emb11');
  assert.equal(p.layer, 'pack2');
  assert.equal(p.exact, true, 'compared with the record of 1.0');
  assert.equal(p.blocked, null);
  assert.equal(p.older, false);
  assert.deepEqual(p.updated.map((r) => r.rel).sort(), ['mods/embercore-1.1.jar', 'resourcepacks/ember-ui.zip']);
  assert.deepEqual(p.added.map((r) => r.rel), ['mods/emberbloom-1.0.jar']);
  assert.deepEqual(p.removed.map((r) => r.rel), ['mods/embertools-2.0.jar']);
  assert.deepEqual(p.config.changed, ['config/ember.toml']);
  assert.deepEqual(p.config.added, ['config/ember-bloom.toml']);
  assert.equal(p.mainConfigs, 1, 'lantern.toml is the main pack\'s: never compared or written');
  assert.deepEqual(p.mainCovers, ['sodium-0.6.0']);
  assert.deepEqual(p.shared.map((r) => [r.key, r.use, r.switches]), [['modrinth:ZOOMR', 'pack2', false]], "Ember's newer Zoomify is here and stays");
  assert.deepEqual(p.plan, { add: 3, remove: 2, keep: 2 }, 'adds Core 1.1, Bloom and ui v2; removes Core 1.0 and ui v1; keeps Extras and Zoomify');
  assert.deepEqual([p.loader.from.version, p.loader.to.version], ['0.17.5', '0.17.6']);
  assert.deepEqual(snapshot(s.gd), before, 'the review writes nothing');
  await assert.rejects(s.second.updatePreview(s.id, 'emb10'), /is the version you have/);
});

test('second pack update: only its own files change, configs like the main pack\'s, the loader, one backup and Undo', async () => {
  const s = await withMissing();
  const main = mainLayer(s);
  const mine = fs.readFileSync(path.join(s.gd, 'mods', 'mine.jar'));
  const lantern = fs.readFileSync(path.join(s.gd, 'config', 'lantern.toml'), 'utf8');
  await s.content.setEnabled(s.id, 'mods/embercore-1.0.jar', false); // turned off: the new version stays off
  await assert.rejects(s.second.applyVersion(s.id, 'emb11', { expect: { add: 9, remove: 2 } }), /changed since the review/);
  assert.equal((await s.packs.history(s.id))[0].action, 'add-missing', 'a stale review makes no backup');
  const r = await s.second.applyVersion(s.id, 'emb11', { exact: true, expect: { add: 3, remove: 2 } });
  assert.deepEqual(r.added.sort(), ['mods/emberbloom-1.0.jar', 'mods/embercore-1.1.jar', 'resourcepacks/ember-ui.zip']);
  assert.deepEqual(r.removed.sort(), ['mods/embercore-1.0.jar', 'resourcepacks/ember-ui.zip']);
  assert.equal(r.keptOff, 1);
  assert.equal(r.loader.version, '0.17.6');
  const inst = await s.instances.get(s.id);
  assert.deepEqual([inst.pack2.versionId, inst.pack2.versionName, inst.loader.version, inst.pack.versionId], ['emb11', '1.1', '0.17.6', 'lan419']);
  const idx = index(s);
  for (const rel of [...r.added, 'mods/ember-extras-1.0.jar']) assert.equal(layerOf(idx.files[rel]), 'pack2', rel);
  assert.equal(idx.files['mods/embercore-1.0.jar'], undefined);
  assert.ok(!fs.existsSync(path.join(s.gd, 'mods', 'embercore-1.0.jar')) && !fs.existsSync(path.join(s.gd, 'mods', 'embercore-1.0.jar.disabled')));
  assert.ok(fs.existsSync(path.join(s.gd, 'mods', 'embercore-1.1.jar.disabled')), 'it was off, so its new version is off too');
  assert.equal(fs.readFileSync(path.join(s.gd, 'resourcepacks', 'ember-ui.zip'), 'utf8'), 'ember ui v2');
  assert.equal(fs.readFileSync(path.join(s.gd, 'config', 'ember.toml'), 'utf8'), 'embers = 5');
  assert.equal(fs.readFileSync(path.join(s.gd, 'config', 'ember-bloom.toml'), 'utf8'), 'bloom = true');
  assert.equal(fs.readFileSync(path.join(s.gd, 'config', 'lantern.toml'), 'utf8'), lantern, 'the main pack wins its config');
  assert.deepEqual(mainLayer(s), main, 'the main pack\'s files are not touched');
  assert.deepEqual(fs.readFileSync(path.join(s.gd, 'mods', 'mine.jar')), mine, 'yours are not touched');
  assert.equal(layerOf(idx.files['mods/embertools-1.9.jar']), 'mine', 'your other version of Ember Tools stays yours');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.instances.instDir(s.id), 'pack-record-2.json'), 'utf8')).versionId, 'emb11');
  assert.equal(await s.second.checkUpdate(s.id), null);
  const hist = await s.packs.history(s.id);
  assert.deepEqual([hist[0].layer, hist[0].action, hist[0].from, hist[0].to, hist[0].canUndo], ['pack2', 'update', '1.0', '1.1', true]);
  await s.packs.undo(s.id, hist[0].stamp);
  const back = await s.instances.get(s.id);
  assert.deepEqual([back.pack2.versionId, back.loader.version], ['emb10', '0.17.5']);
  assert.ok(fs.existsSync(path.join(s.gd, 'mods', 'embercore-1.0.jar.disabled')) && !fs.existsSync(path.join(s.gd, 'mods', 'embercore-1.1.jar.disabled')));
  assert.equal(fs.readFileSync(path.join(s.gd, 'config', 'ember.toml'), 'utf8'), 'embers = 3');
  assert.ok(!fs.existsSync(path.join(s.gd, 'config', 'ember-bloom.toml')), 'a config the update added goes with Undo');
});

test('second pack update: a config you changed that the pack didn\'t is kept; one the pack changed is replaced (in the backup)', async () => {
  const s = await withMissing();
  // Pretend 1.0 already shipped 1.1's ember-bloom.toml: the pack didn't change it, yours differs -> kept.
  const f = path.join(s.instances.instDir(s.id), 'pack-record-2.json');
  const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
  rec.config.push({ rel: 'config/ember-bloom.toml', sha1: crypto.createHash('sha1').update('bloom = true').digest('hex') });
  fs.writeFileSync(f, JSON.stringify(rec));
  fs.writeFileSync(path.join(s.gd, 'config', 'ember-bloom.toml'), 'bloom = false');
  fs.writeFileSync(path.join(s.gd, 'config', 'ember.toml'), 'embers = 99');
  const p = await s.second.updatePreview(s.id, 'emb11');
  assert.deepEqual(p.config.kept, ['config/ember-bloom.toml']);
  assert.deepEqual(p.config.replaced, ['config/ember.toml']);
  await s.second.applyVersion(s.id, 'emb11', { exact: true });
  assert.equal(fs.readFileSync(path.join(s.gd, 'config', 'ember-bloom.toml'), 'utf8'), 'bloom = false');
  assert.equal(fs.readFileSync(path.join(s.gd, 'config', 'ember.toml'), 'utf8'), 'embers = 5');
});

test('second pack update: files you never added (Add missing files) stay out; new ones and updates of yours come in', async () => {
  const s = await converted(); // only Ember Core is in the layer: Extras, the ui pack and ember.toml were never added
  const p = await s.second.updatePreview(s.id, 'emb11');
  assert.deepEqual(p.plan, { add: 2, remove: 1, keep: 0 }, 'Core 1.0 -> 1.1, Bloom is new');
  assert.deepEqual(p.notAdded, ['ember-extras-1.0', 'ember-ui']);
  assert.equal(p.notAddedConfigs, 1, 'ember.toml was never added: not "restored"');
  assert.deepEqual(p.config.added, ['config/ember-bloom.toml']);
  const r = await s.second.applyVersion(s.id, 'emb11', { exact: true, expect: { add: 2, remove: 1 } });
  assert.deepEqual(r.added.sort(), ['mods/emberbloom-1.0.jar', 'mods/embercore-1.1.jar']);
  assert.ok(!fs.existsSync(path.join(s.gd, 'config', 'ember.toml')) && !fs.existsSync(path.join(s.gd, 'resourcepacks', 'ember-ui.zip')));
  assert.equal((await s.second.summary(s.id)).missingFiles, 2, 'still offered by Add missing files, for 1.1 now');
});

test('second pack update to another Minecraft version or loader type is refused before anything happens', async () => {
  const s = await withMissing();
  const before = snapshot(s.gd);
  const p = await s.second.updatePreview(s.id, 'emb20');
  assert.match(p.blocked, /^Lantern Pack is Fabric for 26\.1\.2, Ember Pack 2\.0 is Fabric for 26\.2\. They can't run together\. The second pack can't change those: pick a version of Ember Pack for Fabric 26\.1\.2/);
  const histBefore = (await s.packs.history(s.id)).length;
  await assert.rejects(s.second.applyVersion(s.id, 'emb20'), /Ember Pack 2\.0 is Fabric for 26\.2.*Nothing was changed/);
  assert.equal((await s.packs.history(s.id)).length, histBefore, 'no backup');
  assert.deepEqual(snapshot(s.gd), before);
  assert.equal((await s.instances.get(s.id)).pack2.versionId, 'emb10');
});

test('second pack picture: stored with the pack, or found from another instance that follows it', async () => {
  const s = await converted();
  assert.equal(await s.second.icon(s.id), null, 'Ember Pack has no picture on the mock site');
  await s.instances.update(s.emberId, { icon: 'https://cdn.modrinth.com/data/EMBER/icon.png' });
  assert.equal(await s.second.icon(s.id), 'https://cdn.modrinth.com/data/EMBER/icon.png');
  assert.equal((await s.instances.get(s.id)).pack2.icon, 'https://cdn.modrinth.com/data/EMBER/icon.png', 'kept');
  await s.instances.update(s.emberId, { icon: 'C:\\pictures\\mine.png' });
  await s.instances.update(s.id, { pack2: { ...(await s.instances.get(s.id)).pack2, icon: null } });
  assert.equal(await s.second.icon(s.id), null, 'a local picture is never used as the pack\'s');
});

test('home: each pack\'s update on its own row, named by its pack; a stale second-pack update is dropped', async () => {
  const s = await converted();
  const { Home } = require('../src/core/home');
  const home = new Home(s.ctx, s.instances, { checkUpdates: async () => [] }, s.sources, s.packs, s.second);
  await home.refresh({ force: true });
  let st = await home.state();
  const u = st.updates.find((x) => x.instanceId === s.id);
  assert.deepEqual(u.pack, { versionId: 'lan420', versionName: '4.2.0', name: 'Lantern Pack', layer: 'pack' });
  assert.deepEqual(u.pack2, { versionId: 'emb11', versionName: '1.1', name: 'Ember Pack', layer: 'pack2' });
  assert.equal(st.updates.find((x) => x.instanceId === s.emberId).pack2, null, 'Ember Pack as a main pack is not a second pack');
  assert.equal(st.summary.packs, 3, 'Lantern and Ember for the two-pack instance, Ember for the Ember instance');
  await s.second.applyVersion(s.id, 'emb11');
  st = await home.state();
  assert.equal(st.updates.find((x) => x.instanceId === s.id).pack2, null, 'already on 1.1: not shown');
  await home.recordPack2(s.id, { versionId: 'emb11', versionName: '1.1' }, 'OTHER');
  assert.equal((await home.state()).updates.find((x) => x.instanceId === s.id).pack2, null, 'an update for another project is never shown');
});

test('renderer: second pack review and Home rows use the pack\'s own channels; long names get a short form', () => {
  const r = (f) => fs.readFileSync(path.join(ROOT, 'src', 'renderer', f), 'utf8');
  const pack = r('pack.js');
  assert.match(pack, /two \? 'pack2:updatePreview' : 'pack:preview'/);
  assert.match(pack, /callPack\('pack2:apply', inst\.id, target\.id, \{ exact, expect: plan \}\)/);
  assert.match(pack, /goBtn\.disabled = running \|\| Boolean\(p\.blocked\)/);
  assert.match(r('secondpack.js'), /switchVersionDialog\(inst, 'pack2'\)/);
  assert.match(r('home.js'), /review2: u\.pack2\.versionId/);
  const packShort = new Function(`${r('helpers.js').match(/function packShort[\s\S]*?\n\}/)[0]}; return packShort;`)();
  assert.equal(packShort('Tensura: New World [Tensura Quests | Tensura Addons]'), 'Tensura: New World');
  assert.equal(packShort('Tensura All The Slime 1'), 'Tensura All The Slime 1');
  assert.equal(packShort('[Big] Pack'), '[Big] Pack', 'nothing before the bracket: the full name');
});

test('wiring: IPC handlers, the renderer file, and inst:update never sets pack2 from the page', () => {
  const main = fs.readFileSync(path.join(ROOT, 'src', 'main', 'main.js'), 'utf8');
  for (const ch of ['pack2:candidates', 'pack2:versions', 'pack2:summary', 'pack2:convertPreview', 'pack2:convert', 'pack2:missingPreview', 'pack2:addMissing', 'pack2:unlink', 'pack2:icon', 'pack2:checkUpdate', 'pack2:versionList', 'pack2:updatePreview', 'pack2:apply']) assert.ok(main.includes(`handle('${ch}'`), ch);
  assert.match(main, /const \{ pack2: _p2, unlinkedPack2: _u2, \.\.\.rest \} = patch/);
  const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
  assert.ok(html.indexOf('secondpack.js') > html.indexOf('pack.js') && html.indexOf('secondpack.js') < html.indexOf('content.js'));
  const contentJs = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'content.js'), 'utf8');
  assert.match(contentJs, /From \$\{pack2Name\}/);
  assert.match(contentJs, /Add missing files/);
});

test('the rule: nothing reads fromPack / fromPack2 directly except the two layerOf helpers', () => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'vendor' ? [] : walk(path.join(d, e.name))) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []));
  const bad = [];
  for (const f of walk(path.join(ROOT, 'src'))) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((l, i) => {
      // a read: `.fromPack` not followed by an assignment, and not a `delete`
      if (!/\??\.fromPack2?\b(?!\s*=[^=])/.test(l) || /delete [\w.]+\.fromPack2?/.test(l)) return;
      if (/function layerOf/.test(lines.slice(Math.max(0, i - 4), i).join('\n'))) return; // inside a layerOf helper
      bad.push(`${path.relative(ROOT, f)}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, []);
});

// ------------------------------------------------------------------ "Update both" (v0.2.9)
const hashes = (dir) => Object.fromEntries(Object.entries(snapshot(dir)).map(([k, v]) => [k, v.split('@')[0]]));

test('update both review: the main pack\'s own review first, the second pack worked out against its new files, nothing written', async () => {
  const s = await withMissing();
  const before = hashes(s.gd);
  const p = await s.second.bothPreview(s.id, 'lan420', 'emb11');
  assert.equal(p.both, true);
  assert.deepEqual(p.blocked, { main: null, second: null });
  assert.equal(p.alone, null);
  assert.deepEqual([p.main.from.versionName, p.main.to.versionName, p.main.exact], ['4.1.9', '4.2.0', true]);
  assert.ok(p.main.added.some((r) => r.rel === 'mods/bettercaves-3.0.jar'), 'the main pack\'s review as it is on its own');
  assert.deepEqual([p.second.from.versionName, p.second.to.versionName, p.second.exact, p.second.layer], ['1.0', '1.1', true, 'pack2']);
  assert.deepEqual(p.second.plan, { add: 3, remove: 2, keep: 2 });
  // Against Lantern 4.2.0, which ships a newer Sodium (0.6.1): listed once, as a mod both packs ship, not also as "Not added".
  assert.deepEqual(p.second.mainCovers, []);
  assert.ok(p.second.shared.some((r) => /sodium/i.test(r.title) && r.use === 'pack'), JSON.stringify(p.second.shared));
  assert.deepEqual(p.second.shared.map((r) => [r.key, r.use]), [['modrinth:AANobbMI', 'pack'], ['modrinth:ZOOMR', 'pack2']]);
  assert.deepEqual(p.main.shared, [], 'the combined review lists the shared mods once, in the second part');
  assert.equal(p.second.mainConfigs, 1);
  assert.deepEqual(p.second.mainTakes, []);
  assert.deepEqual([p.loader.from.version, p.loader.to.version], ['0.17.5', '0.17.6']);
  assert.deepEqual(hashes(s.gd), before, 'the review writes no files');
});

test('update both: one task, one backup, both packs move; one Undo puts both back', async () => {
  const s = await withMissing();
  const before = hashes(s.gd);
  const mine = fs.readFileSync(path.join(s.gd, 'mods', 'mine.jar'));
  const hist0 = (await s.packs.history(s.id)).length;
  const steps = [];
  await assert.rejects(s.second.bothApply(s.id, 'lan420', 'emb11', { expect: { add: 9, remove: 2 } }), /changed since the review\. Nothing was changed/);
  assert.equal((await s.packs.history(s.id)).length, hist0, 'a stale review makes no backup');
  const r = await s.second.bothApply(s.id, 'lan420', 'emb11', { exactMain: true, exactSecond: true, expect: { add: 3, remove: 2 }, report: (p, m) => steps.push([p, m]) });
  const inst = await s.instances.get(s.id);
  assert.deepEqual([inst.pack.versionId, inst.pack2.versionId, inst.pack2.versionName, inst.loader.version], ['lan420', 'emb11', '1.1', '0.17.6']);
  assert.deepEqual(r.secondResult.added.sort(), ['mods/emberbloom-1.0.jar', 'mods/embercore-1.1.jar', 'resourcepacks/ember-ui.zip']);
  assert.equal(r.loader.version, '0.17.6');
  const idx = index(s);
  assert.equal(layerOf(idx.files['mods/bettercaves-3.0.jar']), 'pack');
  assert.equal(layerOf(idx.files['mods/embercore-1.1.jar']), 'pack2');
  assert.equal(idx.files['mods/oldtweaks-2.2.jar'], undefined);
  assert.equal(fs.readFileSync(path.join(s.gd, 'config', 'lantern.toml'), 'utf8'), 'difficulty = "hard"\nlanterns = 12', 'the main pack\'s config, never the second pack\'s');
  assert.equal(fs.readFileSync(path.join(s.gd, 'config', 'ember.toml'), 'utf8'), 'embers = 5');
  assert.deepEqual(fs.readFileSync(path.join(s.gd, 'mods', 'mine.jar')), mine);
  assert.ok(steps.every(([p], i) => i === 0 || p >= steps[i - 1][0]), 'progress only goes forward');
  assert.ok(steps.some(([, m]) => /^Lantern Pack: /.test(m || '')) && steps.some(([, m]) => /^Ember Pack: /.test(m || '')), 'progress says which pack');
  const hist = await s.packs.history(s.id);
  assert.equal(hist.length, hist0 + 1, 'one backup for both');
  assert.deepEqual([hist[0].layer, hist[0].action, hist[0].from, hist[0].to, hist[0].packName2, hist[0].from2, hist[0].to2, hist[0].canUndo], ['both', 'update-both', '4.1.9', '4.2.0', 'Ember Pack', '1.0', '1.1', true]);
  assert.equal(await s.second.checkUpdate(s.id), null);
  assert.equal(await s.packs.checkUpdate(s.id), null);
  await s.packs.undo(s.id, hist[0].stamp);
  const back = await s.instances.get(s.id);
  assert.deepEqual([back.pack.versionId, back.pack2.versionId, back.loader.version], ['lan419', 'emb10', '0.17.5']);
  assert.deepEqual(hashes(s.gd), before, 'every file is back as it was');
  const rec = (f) => JSON.parse(fs.readFileSync(path.join(s.instances.instDir(s.id), f), 'utf8')).versionId;
  assert.deepEqual([rec('pack-record.json'), rec('pack-record-2.json')], ['lan419', 'emb10'], 'both records come back');
});

test('update both is blocked when either version moves Minecraft or the loader type; the other pack can still go alone', async () => {
  const s = await withMissing();
  const before = hashes(s.gd);
  const hist0 = (await s.packs.history(s.id)).length;
  const a = await s.second.bothPreview(s.id, 'lan50', 'emb11');
  assert.equal(a.blocked.main, "Ember Pack is Fabric for 26.1.2, Lantern Pack 5.0 is Fabric for 26.2. They can't run together. Ember Pack has to stay on Fabric 26.1.2.");
  assert.equal(a.blocked.second, null);
  assert.deepEqual(a.alone, { main: null, second: 'emb11' }, 'Ember Pack 1.1 can still go alone; Lantern 5.0 can\'t (Ember Pack is on 26.1.2)');
  const b = await s.second.bothPreview(s.id, 'lan420', 'emb20');
  assert.equal(b.blocked.main, null);
  assert.match(b.blocked.second, /Ember Pack 2\.0 is Fabric for 26\.2/);
  assert.deepEqual(b.alone, { main: 'lan420', second: null });
  await assert.rejects(s.second.bothApply(s.id, 'lan50', 'emb11'), /Lantern Pack 5\.0 is Fabric for 26\.2.*Nothing was changed\.$/);
  await assert.rejects(s.second.bothApply(s.id, 'lan420', 'emb20'), /Ember Pack 2\.0 is Fabric for 26\.2.*Nothing was changed\.$/);
  assert.equal((await s.packs.history(s.id)).length, hist0, 'no backup');
  assert.deepEqual(hashes(s.gd), before);
  const inst = await s.instances.get(s.id);
  assert.deepEqual([inst.pack.versionId, inst.pack2.versionId], ['lan419', 'emb10']);
  await assert.rejects(s.second.bothPreview(s.id, 'lan419', 'emb11'), /is the version you have/);
});

test('update both: if the second part fails, the backup puts both packs back and no half update is left', async () => {
  const s = await withMissing();
  const before = hashes(s.gd);
  const hist0 = (await s.packs.history(s.id)).length;
  s.second.applyVersion = async () => { throw new Error('Ember went missing. Nothing was changed.'); };
  await assert.rejects(s.second.bothApply(s.id, 'lan420', 'emb11'), (e) => e.message === 'Ember went missing. Both packs were put back as they were.');
  const inst = await s.instances.get(s.id);
  assert.deepEqual([inst.pack.versionId, inst.pack2.versionId, inst.loader.version], ['lan419', 'emb10', '0.17.5'], 'the main pack\'s part was taken back too');
  assert.deepEqual(hashes(s.gd), before);
  assert.equal((await s.packs.history(s.id)).length, hist0, 'the backup was used up');
});

test('update both: a second-pack file the main pack\'s new version ships goes (the main pack wins), and the plan knows it', async () => {
  const s = await converted();
  const entries = { 'mods/a.jar': { fromPack2: true, source: 'modrinth', projectId: 'AAA', sha1: '1' }, 'mods/b.jar': { fromPack2: true, sha1: '2', title: 'Bee' }, 'mods/lan.jar': { fromPack: true, sha1: '3' }, 'mods/mine.jar': { sha1: '4' } };
  const mainNext = { files: [{ rel: 'mods/a-2.jar', type: 'mod', source: 'modrinth', projectId: 'AAA', sha1: '9' }], config: [] };
  const r = s.second.projected(entries, mainNext);
  assert.deepEqual(Object.keys(r.entries).sort(), ['mods/a-2.jar', 'mods/b.jar', 'mods/mine.jar'], 'the main layer is the new version\'s, and a.jar is taken by it');
  assert.deepEqual(r.mainTakes, ['a']);
  assert.deepEqual(s.second.projected(entries, null), { entries, mainTakes: [] });
});

test('renderer and wiring: "Update both" in the hero, Settings and Home, one combined review; the main pack row shows its status', () => {
  const r = (f) => fs.readFileSync(path.join(ROOT, 'src', 'renderer', f), 'utf8');
  const pack = r('pack.js');
  assert.match(pack, /call\('pack2:bothPreview', inst\.id, targets\.main\.id, targets\.second\.id\)/);
  assert.match(pack, /callPack\('pack2:bothApply', inst\.id, targets\.main\.id, targets\.second\.id, \{/);
  assert.match(pack, /goBtn\.disabled = running \|\| blocked\.length > 0/);
  assert.match(pack, /packReviewBody\(inst, p\.main, \{ combined: true \}\)/);
  assert.match(pack, /packReviewBody\(inst, p\.second, \{ two: true, combined: true \}\)/);
  assert.match(pack, /u2 \? h\('button'[^\n]*bothReviewDialog\(inst, bothTargets\(u, u2\)\)/, 'hero');
  assert.match(pack, /Promise\.all\(\[mainCheck, second\.check\]\)/, 'Settings');
  assert.match(pack, /const mainCheck = call\('pack:checkUpdate', inst\.id\);\n  mainCheck\.then\(\(u\) => \{\n    if \(!u\) \{ status\.className = 'ps2-ok'; status\.textContent = ' · Up to date'; return; \}/, 'the main pack row says "Up to date"');
  assert.match(pack, /Undo both updates/);
  const home = r('home.js');
  assert.match(home, /reviewBoth: u\.both/);
  assert.match(home, /'Update both'/);
  assert.match(r('styles.css'), /\.pack-settings \.ps2-ok \{/, 'the status colours work outside the second pack\'s block too');
  const main = fs.readFileSync(path.join(ROOT, 'src', 'main', 'main.js'), 'utf8');
  for (const ch of ['pack2:bothPreview', 'pack2:bothApply']) assert.ok(main.includes(`handle('${ch}'`), ch);
});

// ------------------------------------------------------------------ mods both packs ship: the newer copy (v0.2.10)
const { entryKey, sharedPairs, winnerOf, sharedPlan } = require('../src/core/content/shared');
const modFile = (rel, projectId, versionId, sha1, source = 'curseforge') => ({ rel, type: 'mod', source, projectId, versionId, sha1 });
const here = (s, rel) => fs.existsSync(path.join(s.gd, rel));
const zoomify = (s) => ['2.13', '2.14', '2.15', '2.16-mine'].filter((v) => here(s, `mods/zoomify-${v}.jar`) || here(s, `mods/zoomify-${v}.jar.disabled`));

test('shared mods: the later upload wins; the same file, an unknown date or two files of one project leave it to the main pack', () => {
  const [pair] = sharedPairs([modFile('mods/t-3.jar', 7, 100, 'a')], [modFile('mods/tee-5.jar', 7, 200, 'b')]).values();
  assert.equal(winnerOf(pair), 'pack2', 'CurseForge: the higher file ID was uploaded later');
  assert.equal(winnerOf({ ...pair, main: { ...pair.main, versionId: 300 } }), 'pack');
  assert.equal(winnerOf({ ...pair, second: { ...pair.second, sha1: 'a' } }), 'pack', 'the same file');
  const mr = { key: 'modrinth:x', main: modFile('mods/a.jar', 'x', 'v1', 'a', 'modrinth'), second: modFile('mods/b.jar', 'x', 'v2', 'b', 'modrinth') };
  assert.equal(winnerOf(mr, new Map()), 'pack', 'no dates known');
  assert.equal(winnerOf(mr, new Map([['v1', { date: '2026-01-01' }], ['v2', { date: '2026-02-01' }]])), 'pack2');
  assert.equal(sharedPairs([modFile('mods/a.jar', 7, 1, 'a'), modFile('mods/b.jar', 7, 2, 'b')], [modFile('mods/c.jar', 7, 3, 'c')]).size, 0);
  assert.equal(sharedPairs([{ rel: 'mods/a.jar', sha1: 'a' }], [modFile('mods/c.jar', 7, 3, 'c')]).size, 0, 'a match by file name only is not the same project');
});

test('shared mods: another version you put in and a pack file you changed by hand are left alone', () => {
  const main = [modFile('mods/t-3.jar', 7, 100, 'a')];
  const second = [modFile('mods/t-5.jar', 7, 200, 'b')];
  const entry = (extra) => ({ source: 'curseforge', projectId: 7, ...extra });
  // A mod both packs ship is never "your own copy": a version that is neither pack's file stays, and the row says which one.
  const mine = sharedPlan({ 'mods/t-9.jar': entry({ sha1: 'z', versionName: '9' }) }, main, second);
  assert.deepEqual([mine.rows[0].state, mine.rows[0].hereVersion, mine.bring.length, mine.drop.length], ['changed', '9', 0, 0]);
  const changed = sharedPlan({ 'mods/t-9.jar': entry({ sha1: 'z', fromPack: true }) }, main, second);
  assert.deepEqual([changed.rows[0].state, changed.bring.length, changed.drop.length], ['changed', 0, 0]);
  const older = sharedPlan({ 'mods/t-3.jar': entry({ sha1: 'a', fromPack: true }) }, main, second);
  assert.deepEqual(older.bring.map((b) => [b.layer, b.file.rel, b.replaces]), [['pack2', 'mods/t-5.jar', ['mods/t-3.jar']]]);
});

test('add missing files brings the second pack\'s newer copy in place of the main pack\'s; off stays off; Undo', async () => {
  const s = await converted();
  await s.content.setEnabled(s.id, 'mods/zoomify-2.14.jar', false);
  const before = hashes(s.gd);
  await assert.rejects(s.second.addMissing(s.id, { expect: { add: 2, configs: 1, newer: 0 } }), /changed since the review/);
  const r = await s.second.addMissing(s.id, { expect: { add: 2, configs: 1, newer: 1 } });
  assert.deepEqual(r.switched, ['mods/zoomify-2.15.jar']);
  assert.deepEqual(zoomify(s), ['2.15']);
  assert.ok(here(s, 'mods/zoomify-2.15.jar.disabled'), 'it was off, so the newer copy is off');
  assert.equal(layerOf(index(s).files['mods/zoomify-2.15.jar']), 'pack2');
  await s.packs.undo(s.id, (await s.packs.history(s.id))[0].stamp);
  assert.deepEqual(hashes(s.gd), before);
});

test('main pack update and repair keep the second pack\'s newer copy: the main pack\'s older one is not installed', async () => {
  const s = await withMissing();
  const p = await s.packs.preview(s.id, 'lan420');
  assert.deepEqual(p.shared.map((r) => [r.key, r.use, r.switches]), [['modrinth:AANobbMI', 'pack', true], ['modrinth:ZOOMR', 'pack2', false]]);
  assert.deepEqual(p.second.covered, []);
  await s.packs.applyVersion(s.id, 'lan420', { exact: true });
  assert.deepEqual(zoomify(s), ['2.15']);
  assert.equal(layerOf(index(s).files['mods/zoomify-2.15.jar']), 'pack2');
  assert.equal(index(s).failed, undefined);
  const rep = await s.modpacks.repair(s.id);
  assert.deepEqual([rep.repaired, zoomify(s)], [[], ['2.15']]);
});

test('main pack update brings the newer copy in when it was never added', async () => {
  const s = await converted();
  const p = await s.packs.preview(s.id, 'lan420');
  assert.deepEqual(p.shared.filter((r) => r.use === 'pack2').map((r) => [r.key, r.switches]), [['modrinth:ZOOMR', true]]);
  const r = await s.packs.applyVersion(s.id, 'lan420', { exact: true });
  assert.deepEqual(r.switched, ['mods/zoomify-2.15.jar']);
  assert.deepEqual(zoomify(s), ['2.15']);
});

test('second pack going back to an older copy brings the main pack\'s back', async () => {
  const s = await withMissing();
  const p = await s.second.updatePreview(s.id, 'emb09');
  assert.deepEqual(p.shared.filter((r) => r.key === 'modrinth:ZOOMR').map((r) => [r.use, r.usedVersion, r.switches]), [['pack', '2.14', true]]);
  assert.deepEqual(p.mainReturns.length, 1);
  await s.second.applyVersion(s.id, 'emb09', { exact: true });
  assert.deepEqual(zoomify(s), ['2.14']);
  assert.equal(layerOf(index(s).files['mods/zoomify-2.14.jar']), 'pack');
});

test('second pack update brings a newer copy over the main pack\'s even if "Add missing files" was never run', async () => {
  const s = await converted();
  const p = await s.second.updatePreview(s.id, 'emb11');
  assert.deepEqual(p.shared.map((r) => [r.key, r.use, r.switches]), [['modrinth:ZOOMR', 'pack2', true]]);
  await s.second.applyVersion(s.id, 'emb11', { exact: true });
  assert.deepEqual(zoomify(s), ['2.15']);
});

test('a newer copy that fails to download leaves the old one in place; Retry swaps them', async () => {
  const s = await converted();
  const real = s.modpacks.fetchFirst.bind(s.modpacks);
  s.modpacks.fetchFirst = (urls, ...rest) => (String(urls[0]).includes('zoomify-2.15') ? Promise.reject(Object.assign(new Error('nope'), { status: 404 })) : real(urls, ...rest));
  await s.second.addMissing(s.id);
  assert.deepEqual(zoomify(s), ['2.14']);
  assert.deepEqual(index(s).failed['mods/zoomify-2.15.jar'].replaces, ['mods/zoomify-2.14.jar']);
  s.modpacks.fetchFirst = real;
  await s.modpacks.retryFailed(s.id);
  assert.deepEqual(zoomify(s), ['2.15']);
  assert.equal(layerOf(index(s).files['mods/zoomify-2.15.jar']), 'pack2');
});

test('a newer copy only you can download replaces the old one when it arrives, and only another copy of the same mod', async () => {
  const s = await converted();
  const file = path.join(tmpDir(), 'zoomify-9.jar');
  fs.writeFileSync(file, fabricJar('zoomify', 'Zoomify', '9'));
  await s.content.acceptManualFile(s.id, { rel: 'mods/zoomify-9.jar', source: 'modrinth', projectId: 'ZOOMR', layer: 'pack2', replaces: ['mods/zoomify-2.14.jar', 'mods/mine.jar'] }, file);
  assert.ok(!here(s, 'mods/zoomify-2.14.jar'));
  assert.ok(here(s, 'mods/mine.jar'));
});

test('a main-pack file changed to the second pack\'s newer one is the second pack\'s; one changed by hand is still replaced', async () => {
  const swap = async (name, data) => {
    const s = await setup();
    fs.rmSync(path.join(s.gd, 'mods', 'zoomify-2.14.jar'));
    fs.writeFileSync(path.join(s.gd, 'mods', name), data || fs.readFileSync(path.join(s.instances.gameDir(s.emberId), 'mods', name)));
    await s.packs.label(s.id);
    assert.equal(layerOf(index(s).files[`mods/${name}`]), 'pack', 'before the second pack: a changed main-pack file');
    return s;
  };
  const a = await swap('zoomify-2.15.jar');
  const c = await a.second.convertPreview(a.id, ref);
  assert.ok(c.moves.some((m) => m.rel === 'mods/zoomify-2.15.jar'));
  await a.second.convert(a.id, ref);
  assert.equal(layerOf(index(a).files['mods/zoomify-2.15.jar']), 'pack2');
  assert.deepEqual((await a.packs.preview(a.id, 'lan420')).replacedChanged, []);

  const b = await swap('zoomify-2.16-mine.jar', fabricJar('zoomify', 'Zoomify', '2.16-mine'));
  await b.second.convert(b.id, ref);
  const p = await b.packs.preview(b.id, 'lan420');
  assert.deepEqual(p.replacedChanged.map((x) => [x.rel, x.by]), [['mods/zoomify-2.16-mine.jar', 'Ember Pack']]);
  await b.second.addMissing(b.id);
  assert.deepEqual(zoomify(b), ['2.16-mine'], 'only a main pack change replaces your changed file');
  await b.packs.applyVersion(b.id, 'lan420', { exact: true });
  assert.deepEqual(zoomify(b), ['2.15']);
});

test('renderer: every review of a two-pack instance shows whose copy of a shared mod is used, and why', () => {
  const r = (f) => fs.readFileSync(path.join(ROOT, 'src', 'renderer', f), 'utf8');
  assert.match(r('pack.js'), /sharedGroup\(inst, p\.shared\)/, 'single and combined pack reviews');
  assert.match(r('secondpack.js'), /sharedGroup\(inst, p\.shared\),/, 'Add missing files');
  assert.match(r('secondpack.js'), /`newer in \$\{names\[r\.use\]\}`/);
  assert.match(r('secondpack.js'), /newer: p\.newer \|\| 0/, 'a stale review is refused');
  assert.match(r('pack.js'), /your changed file is replaced with \$\{packShort\(c\.by\)\}/);
});

test('the second pack\'s own newer file that counts as yours is recognised as its file: labels only, then an ordinary update', async () => {
  const s = await converted();
  fs.rmSync(path.join(s.gd, 'mods', 'zoomify-2.14.jar'));
  fs.copyFileSync(path.join(s.instances.gameDir(s.emberId), 'mods', 'zoomify-2.15.jar'), path.join(s.gd, 'mods', 'zoomify-2.15.jar'));
  await s.instances.listContent(s.id, 'mod');
  await s.instances.withIndex(s.id, (idx) => { idx.files['mods/zoomify-2.15.jar'] = { ...idx.files['mods/zoomify-2.15.jar'], source: 'local', projectId: undefined, versionId: undefined }; });
  assert.equal(layerOf(index(s).files['mods/zoomify-2.15.jar']), 'mine');
  const before = hashes(s.gd);
  const p = await s.second.missingPreview(s.id);
  assert.deepEqual([p.newer, p.shared.map((r) => [r.use, r.state, r.switches])], [0, [['pack2', 'stays', false]]]);
  assert.equal(layerOf(index(s).files['mods/zoomify-2.15.jar']), 'pack2');
  assert.deepEqual(hashes(s.gd), before, 'no file changes');
  const q = await s.packs.preview(s.id, 'lan420');
  assert.deepEqual([q.replacedChanged, q.covered, q.second.covered], [[], [], []]);
  const r = await s.packs.applyVersion(s.id, 'lan420', { exact: true });
  assert.deepEqual([r.secondCovered, r.switched, zoomify(s)], [[], [], ['2.15']], 'kept, not removed and downloaded again');
});

test('newer means the higher version number when the file names tell, else the later upload', () => {
  const file = (rel, id) => ({ rel, source: 'curseforge', projectId: 7, versionId: id, sha1: `s${id}` });
  const win = (main, second) => winnerOf({ main, second });
  assert.equal(win(file('mods/utils-0.1.2.jar', 100), file('mods/utils-0.1.0.jar', 900)), 'pack', 'a later upload of a lower version');
  assert.equal(win(file('mods/utils-0.1.2.jar', 900), file('mods/utils-0.1.10.jar', 100)), 'pack2', 'numbers, not text');
  assert.equal(win(file('mods/kube-2101.7.2-build.374.jar', 100), file('mods/kube-2101.7.2-build.377.jar', 900)), 'pack2');
  assert.equal(win(file('mods/utils-1.0.jar', 100), file('mods/utils-neoforge-0.9.jar', 900)), 'pack2', 'names that differ otherwise: the upload');
  assert.equal(win(file('mods/utils.jar', 900), file('mods/utils.jar', 100)), 'pack');
});

test('a pack file identified on the other site is still the pack\'s project', () => {
  const packFile = { rel: 'mods/a.jar', source: 'curseforge', projectId: 7, sha1: 'aa' };
  const e = { source: 'modrinth', projectId: 'xyz', sha1: 'aa', fromPack2: true, packFile };
  assert.equal(entryKey(e), 'curseforge:7');
  assert.equal(entryKey({ ...e, sha1: 'bb' }), 'modrinth:xyz', 'swapped by hand: what it says it is');
});
