'use strict';
// v0.2.13: the second pack's update review puts each mod in one group and doesn't show what won't change as an update; the
// mod check's Fix screen groups problems by the mod that causes them, offers the other pack's copy of that mod once, says what
// it would break, remembers the pick for later updates, and tells after Fix what is new. Small made-up packs, any names.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { Instances, layerOf } = require('../src/core/instances');
const { createSources } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { Modpacks } = require('../src/core/content/modpacks');
const { PackLink } = require('../src/core/content/packlink');
const { SecondPack } = require('../src/core/content/secondpack');
const { DepFix } = require('../src/core/content/depfix');
const { sharedPlan, sharedPairs, fileVersion, winnerOf } = require('../src/core/content/shared');
const { makeCtx, sha1, classFile } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

// ---- Part A: the second pack's update review ---------------------------------------------------------

const modFile = (rel, projectId, versionId, sha, extra = {}) => ({ rel, type: 'mod', source: 'curseforge', projectId, versionId, sha1: sha, ...extra });
const entry = (projectId, sha, extra = {}) => ({ source: 'curseforge', projectId, sha1: sha, ...extra });

test('a copy labelled yours that is one of the packs\' files is that pack\'s file, never "your own copy"', () => {
  // The main pack ships utils 0.1.2, the second pack 0.1.0; the only copy here is the second pack's 0.1.0, labelled yours.
  const main = [modFile('mods/utils-0.1.2.jar', 11, 200, 'm')];
  const second = [modFile('mods/utils-0.1.0.jar', 11, 100, 's')];
  const plan = sharedPlan({ 'mods/utils-0.1.0.jar': entry(11, 's') }, main, second);
  assert.deepEqual(plan.rows.map((r) => [r.state, r.use, r.usedVersion, r.otherVersion]), [['switch', 'pack', '0.1.2', '0.1.0']]);
  assert.deepEqual(plan.bring.map((b) => [b.layer, b.file.rel, b.replaces]), [['pack', 'mods/utils-0.1.2.jar', ['mods/utils-0.1.0.jar']]]);
  // The winning file labelled yours: it is relabelled into the winner's layer, nothing is downloaded.
  const won = sharedPlan({ 'mods/utils-0.1.2.jar': entry(11, 'm') }, main, second);
  assert.deepEqual([won.rows[0].state, won.bring, won.relabel.map((r) => [r.rel, r.layer])], ['stays', [], [['mods/utils-0.1.2.jar', 'pack']]]);
});

/** updatePlan with nothing but its arguments: the main pack's record is `mainRec`. */
const planner = () => {
  const packlink = { mainFilesOf: (entries, rec) => rec.files.filter((f) => f.type) };
  return new SecondPack({}, {}, {}, {}, {}, packlink, {});
};

test('update review: each mod lands in one group; "the main pack has it" never lists a mod whose second-pack copy is newer', () => {
  const mainRec = { files: [modFile('mods/utils-0.1.2.jar', 11, 200, 'm1'), modFile('mods/wiki-1.0.2.6.jar', 12, 300, 'm2'), modFile('mods/same-1.jar', 13, 400, 'm3')] };
  const next = { files: [
    modFile('mods/utils-0.1.0.jar', 11, 100, 's1'), // older than the main pack's
    modFile('mods/wiki-1.0.2.8.jar', 12, 310, 's2'), // newer than the main pack's
    modFile('mods/same-1.jar', 13, 400, 'm3'), // the very same file
    modFile('mods/melodies-0.8.6.jar', 14, 500, 's4', { versionName: '0.8.6' }), // only the second pack ships it; you have 0.8.5
  ] };
  const entries = {
    'mods/utils-0.1.0.jar': entry(11, 's1'), // the second pack's file, labelled yours
    'mods/wiki-1.0.2.9.jar': entry(12, 'x2', { versionName: '1.0.2.9' }), // another version you put in
    'mods/same-1.jar': entry(13, 'm3', { fromPack: true }),
    'mods/melodies-0.8.5.jar': entry(14, 'x4', { versionName: '0.8.5', title: 'Melodies' }),
  };
  const plan = planner().updatePlan(entries, next, mainRec, null, new Map());
  assert.deepEqual(plan.mainCovers, ['same-1'], 'only the identical file: utils and wiki are listed with the mods both packs ship');
  assert.deepEqual(plan.yoursKept.map((y) => [y.key, y.yourVersion, y.packVersion]), [['curseforge:14', '0.8.5', '0.8.6']]);
  const shared = sharedPlan(entries, mainRec.files, next.files, new Map());
  assert.deepEqual(shared.rows.map((r) => [r.key, r.state]).sort(), [['curseforge:11', 'switch'], ['curseforge:12', 'changed']]);
  const all = [...plan.mainCovers, ...plan.yoursKept.map((y) => y.title), ...shared.rows.map((r) => r.title)];
  assert.equal(new Set(all).size, all.length, 'no mod is in two groups');
});

test('version numbers, not jar names, for two builds with the same version number', () => {
  assert.equal(fileVersion('mods/kubejs-neoforge-2101.7.2-build.377.jar', 'mods/kubejs-neoforge-2101.7.2-build.374.jar'), '2101.7.2-build.377');
  assert.equal(fileVersion('mods/lithostitched-1.8.1-neoforge-21.1.jar', 'mods/lithostitched-1.8.0-neoforge-21.1.jar'), '1.8.1');
  assert.equal(fileVersion('mods/thing-2.4.jar'), '2.4');
  const plan = sharedPlan({}, [modFile('mods/lith-1.8.0-neo-21.1.jar', 15, 1, 'a', { versionName: '21.1' })],
    [modFile('mods/lith-1.8.1-neo-21.1.jar', 15, 2, 'b', { versionName: '21.1' })], new Map(), { lost: new Set(['curseforge:15']) });
  assert.deepEqual([plan.rows[0].usedVersion, plan.rows[0].otherVersion], ['1.8.1', '1.8.0']);
});

test('update review screen: skipped rows, the loader notice, plain wording and the kept configs behind "Show list"', () => {
  const core = read('src/core/content/secondpack.js');
  assert.match(core, /skipped/, 'the review says how many rows were left out of Updated / Added');
  assert.doesNotMatch(core, /usesMain/, 'a row whose copy isn\'t used is not shown as an update');
  const pack = read('src/renderer/pack.js');
  assert.match(pack, /rv-loader/, 'the loader change is a notice near the top');
  assert.match(pack, /own files\$\{andLoader\} change/, '"only its own files change" mentions the loader when it changes');
  assert.match(pack, /'Show list'/);
  assert.doesNotMatch(pack, /\.\.\.p\.config\.kept\.map\(\(r\) => \['Yours is kept'/, 'kept configs are one count line, not a row each');
  const second = read('src/renderer/secondpack.js');
  assert.doesNotMatch(second, /Changes from the copy here now/);
  assert.match(second, /Already this version here\./);
  assert.doesNotMatch(second, /You added your own copy/);
  // "X (you have X)": the brackets only when the names differ.
  const src = second.match(/function yourCopyLine[\s\S]*?\n}\n/)[0];
  const yourCopyLine = new Function(`${src}; return yourCopyLine;`)();
  assert.equal(yourCopyLine({ title: 'Melodies', yours: 'Melodies', yourVersion: '0.8.5', packVersion: '0.8.6' }, 'New World 2.4.0'), 'Melodies: your 0.8.5 stays, New World 2.4.0 ships 0.8.6');
  assert.equal(yourCopyLine({ title: 'Melodies', yours: 'Immersive Melodies', yourVersion: '0.8.5', packVersion: '0.8.5' }, 'NW'), 'Melodies (you have Immersive Melodies): your 0.8.5 stays');
});

// ---- Part B: the mod check's Fix screen -------------------------------------------------------------

/** A NeoForge jar. deps: [[modId, range, type]]. */
function neoJar(modId, version, deps = []) {
  const zip = new AdmZip();
  const toml = ['modLoader="javafml"', 'license="MIT"', '[[mods]]', `modId="${modId}"`, `version="${version}"`, `displayName="${modId[0].toUpperCase()}${modId.slice(1)}"`,
    ...deps.flatMap(([id, range, type = 'required']) => [`[[dependencies.${modId}]]`, `modId="${id}"`, `type="${type}"`, `versionRange="${range}"`, 'side="BOTH"'])].join('\n');
  zip.addFile('META-INF/neoforge.mods.toml', Buffer.from(toml));
  return zip.toBuffer();
}
const withClasses = (jar, classes) => { const zip = new AdmZip(jar); for (const [name, parts] of Object.entries(classes)) zip.addFile(`${name}.class`, classFile(name, parts)); return zip.toBuffer(); };
const API = 'net/ex/render/Api';
/** "Render": the main pack ships 1.0 (has old()), the second pack 2.0 (has neu() instead). */
const render = (version, members) => withClasses(neoJar('render', version), { [API]: { members } });
const addon = (modId, uses) => withClasses(neoJar(modId, '1.0'), { [`net/ex/${modId}/Main`]: { uses } });

/**
 * Two linked packs that both ship Render; the second pack's newer 2.0 is in use. The main pack's add-ons (`addons`) call
 * Render's old(); `newUser` adds a second-pack mod that calls neu() (so the main pack's 1.0 would break it). `chain`: that
 * many mods both packs ship, Link1 needing Render, Link2 needing Link1 and so on: the main pack's 1.0 copies need 1.x of the
 * one before, the second pack's 2.0 copies (the ones in use) need 2.0 or newer. Like Iris going with one Sodium line.
 */
async function twoPacks({ addons = ['addone', 'addtwo'], newUser = true, chain = 0 } = {}) {
  const jars = { 'render-1.0.jar': render('1.0', ['old()V']), 'render-2.0.jar': render('2.0', ['neu()V']) };
  const links = Array.from({ length: chain }, (_, i) => [`link${i + 1}`, i ? `link${i}` : 'render']);
  for (const [id, before] of links) {
    jars[`${id}-1.0.jar`] = neoJar(id, '1.0', [[before, '[1,2)']]);
    jars[`${id}-2.0.jar`] = neoJar(id, '2.0', [[before, '[2,)']]);
  }
  const ctx = await makeCtx([
    ['GET', /\/versions\?ids=/, () => ({ json: [] })], // no upload dates: the version numbers in the file names decide
    ['GET', /cdn\.modrinth\.com/, (url) => ({ body: jars[url.split('/').pop()] })],
  ]);
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const packs = new PackLink(ctx, instances, content, new Modpacks(ctx, instances, content, sources), sources);
  const fix = new DepFix(ctx, instances, content, sources, packs);
  const inst = await instances.create({ name: 'Two packs', mcVersion: '1.21.1', loader: { type: 'neoforge', version: '21.1.265' } });
  const mods = path.join(instances.gameDir(inst.id), 'mods');
  fs.mkdirSync(mods, { recursive: true });
  const main = { source: 'modrinth', projectId: 'MAIN', versionId: 'm1', name: 'Main Pack' };
  const second = { source: 'modrinth', projectId: 'SECOND', versionId: 's1', name: 'Second Pack' };
  await instances.update(inst.id, { pack: main, pack2: second });
  const file = (name, buf, projectId) => ({ rel: `mods/${name}`, type: 'mod', source: 'modrinth', projectId, versionId: `${projectId}-${name}`, versionName: name.match(/\d[\d.]*(?=\.jar)/)?.[0], sha1: sha1(buf), urls: [`https://cdn.modrinth.com/${name}`] });
  const mainFiles = [file('render-1.0.jar', jars['render-1.0.jar'], 'RENDER')];
  const secondFiles = [file('render-2.0.jar', jars['render-2.0.jar'], 'RENDER')];
  const put = (name, buf, layer, projectId) => { fs.writeFileSync(path.join(mods, name), buf); return [name, layer, projectId, buf]; };
  const placed = [put('render-2.0.jar', jars['render-2.0.jar'], 'pack2', 'RENDER')];
  for (const [id] of links) {
    const P = id.toUpperCase();
    mainFiles.push(file(`${id}-1.0.jar`, jars[`${id}-1.0.jar`], P));
    secondFiles.push(file(`${id}-2.0.jar`, jars[`${id}-2.0.jar`], P));
    placed.push(put(`${id}-2.0.jar`, jars[`${id}-2.0.jar`], 'pack2', P));
  }
  for (const id of addons) { const b = addon(id, [[API, 'old()V']]); placed.push(put(`${id}.jar`, b, 'pack', id.toUpperCase())); mainFiles.push(file(`${id}.jar`, b, id.toUpperCase())); }
  if (newUser) { const b = addon('newer', [[API, 'neu()V']]); placed.push(put('newer.jar', b, 'pack2', 'NEWER')); secondFiles.push(file('newer.jar', b, 'NEWER')); }
  await instances.listContent(inst.id, 'mod');
  await instances.withIndex(inst.id, (idx) => {
    for (const [name, layer, projectId, buf] of placed) {
      Object.assign(idx.files[`mods/${name}`], { source: 'modrinth', projectId, versionId: `${projectId}-${name}`, title: projectId[0] + projectId.slice(1).toLowerCase(), sha1: sha1(buf), ...(layer === 'pack' ? { fromPack: true } : { fromPack2: true }) });
    }
  });
  await packs.saveRecord(inst.id, main, { format: 'mrpack', mcVersion: '1.21.1', config: [], files: mainFiles }, 'pack');
  await packs.saveRecord(inst.id, second, { format: 'mrpack', mcVersion: '1.21.1', config: [], files: secondFiles }, 'pack2');
  return { ctx, instances, packs, fix, id: inst.id, mods, mainFiles, secondFiles };
}

test('fix screen: problems with the same cause are one group, offering the other pack\'s copy once, with what it fixes and breaks', async () => {
  const s = await twoPacks();
  const p = await s.fix.plan(s.id);
  const g = p.choices.find((c) => c.kind === 'group');
  assert.ok(g, JSON.stringify(p.choices.map((c) => c.kind)));
  assert.deepEqual([g.cause, g.causeVersion, g.fixes, g.separate], ['Render', '2.0', 2, 0]);
  assert.deepEqual(g.uses.map((u) => [u.title, u.from, u.to, u.via, u.swap]), [['Render', '2.0', '1.0', 'Main Pack', 'Main Pack']]);
  assert.equal(g.breaks.length, 1, 'the main pack\'s older copy breaks the second pack\'s mod that needs the newer one');
  assert.match(g.breaks[0], /^Newer 1\.0 uses something Render 1\.0 doesn't have \(Api\.neu\)/);
  assert.equal(g.best, 'swap', 'it fixes more problems (2, minus 1 it breaks) than separate fixes do (none fit)');
  const members = p.choices.filter((c) => c.group === g.id);
  assert.deepEqual(members.map((m) => m.options[0].title).sort(), ['Addone', 'Addtwo']);
  assert.ok(members.every((m) => !m.uses.length));

  // Fix with the other pack's copy: it goes into that pack's layer, the check runs again and says what is new.
  const r = await s.fix.apply(s.id, { token: p.token, use: [g.uses[0].id] });
  assert.deepEqual(fs.readdirSync(s.mods).sort(), ['addone.jar', 'addtwo.jar', 'newer.jar', 'render-1.0.jar']);
  const idx = JSON.parse(fs.readFileSync(path.join(s.instances.instDir(s.id), 'content.json'), 'utf8')).files;
  assert.equal(layerOf(idx['mods/render-1.0.jar']), 'pack');
  assert.equal(r.fresh.length, 1);
  assert.match(r.fresh[0], /^Newer 1\.0 uses something Render 1\.0/);

  // The pick is remembered: the next update of either pack keeps the main pack's copy, though the second pack's is newer.
  const inst = await s.instances.get(s.id);
  assert.equal(inst.copyChoices['modrinth:RENDER'].layer, 'pack');
  const info = await s.packs.versionInfo(sharedPairs(s.mainFiles, s.secondFiles), { inst });
  const pair = sharedPairs(s.mainFiles, s.secondFiles).get('modrinth:RENDER');
  assert.equal(winnerOf(pair, info), 'pack');
  assert.equal(winnerOf(pair, new Map()), 'pack2', 'without the pick the newer copy would win');
  const plan = sharedPlan(idx, s.mainFiles, s.secondFiles, info);
  assert.deepEqual(plan.rows.map((x) => [x.use, x.state, x.chosen]), [['pack', 'stays', true]]);

  // Undo puts the second pack's copy back: the pick no longer applies.
  await s.packs.undo(s.id, r.backup);
  assert.equal(await s.packs.copyPrefs(await s.instances.get(s.id)), null);
});

test('fix screen: the other pack\'s copy that breaks nothing says so; one cause with one problem is still offered', async () => {
  const s = await twoPacks({ addons: ['addone'], newUser: false });
  const p = await s.fix.plan(s.id);
  const g = p.choices.find((c) => c.kind === 'group');
  assert.deepEqual([g.fixes, g.breaks, g.best], [1, [], 'swap']);
  const r = await s.fix.apply(s.id, { token: p.token, use: [g.uses[0].id] });
  assert.deepEqual([r.remaining, r.fresh], [[], []]);
});

test('fix screen: a remembered "Leave it for now" is only under Remembered choices, not in "What\'s wrong now"', async () => {
  const s = await twoPacks({ addons: ['addone'], newUser: false });
  const p = await s.fix.plan(s.id);
  const member = p.choices.find((c) => c.kind === 'code');
  await s.fix.leave(s.id, { token: p.token, leave: [member.id] });
  const again = await s.fix.plan(s.id);
  assert.deepEqual(again.risks, []);
  assert.equal(again.remembered.length, 1);
  assert.ok(again.choices.filter((c) => c.kind === 'code').every((c) => c.left));
});

test('fix screen renderer: groups, "Turn off" by default when nothing fits, remembered ones hidden, new problems after Fix', () => {
  const src = read('src/renderer/depfix.js');
  assert.match(src, /\(c\.kind === 'unsolved' \|\| c\.kind === 'code'\) && c\.options\.length\) return \{ off: c\.options\[0\]\.rel \}/);
  assert.match(src, /c\.best === 'swap'/, 'the other pack\'s copy is the default when it fixes more');
  assert.match(src, /fixes \$\{fixes\}/);
  assert.match(src, /It would also break/);
  assert.match(src, /!c\.left && !c\.group/, 'remembered choices and group members are not listed on their own');
  assert.match(src, /New since the fix/);
  assert.match(read('src/core/content/depfix.js'), /risks: now\.risks\.filter\(\(r\) => !r\.accepted\)/);
});


test('fix screen: a pack copy that breaks a mod both packs ship is also offered with that pack\'s copy of it, first when it fixes most', async () => {
  const s = await twoPacks({ newUser: false, chain: 1 });
  const p = await s.fix.plan(s.id);
  const g = p.choices.find((c) => c.kind === 'group');
  assert.deepEqual(g.uses.map((u) => [u.title, u.via, u.also.map((a) => [a.title, a.from, a.to]), u.fixes, u.breaks.length]), [
    ['Render', 'Main Pack', [['Link1', '2.0', '1.0']], 2, 0],
    ['Render', 'Main Pack', [], 2, 1],
  ], 'Render and Link1 together first: it fixes as much and breaks nothing');
  assert.match(g.uses[1].breaks[0], /^Link1 needs Render/);
  assert.deepEqual([g.best, g.fixes, g.breaks], ['swap', 2, []]);

  const r = await s.fix.apply(s.id, { token: p.token, use: [g.uses[0].id] });
  assert.deepEqual([r.remaining, r.fresh], [[], []]);
  assert.deepEqual(fs.readdirSync(s.mods).sort(), ['addone.jar', 'addtwo.jar', 'link1-1.0.jar', 'render-1.0.jar']);
  const idx = JSON.parse(fs.readFileSync(path.join(s.instances.instDir(s.id), 'content.json'), 'utf8')).files;
  assert.deepEqual([layerOf(idx['mods/render-1.0.jar']), layerOf(idx['mods/link1-1.0.jar'])], ['pack', 'pack']);
  const inst = await s.instances.get(s.id);
  assert.deepEqual(Object.keys(inst.copyChoices).sort(), ['modrinth:LINK1', 'modrinth:RENDER'], 'both picks are kept on later updates');
  await s.packs.undo(s.id, r.backup);
  assert.deepEqual(fs.readdirSync(s.mods).sort(), ['addone.jar', 'addtwo.jar', 'link1-2.0.jar', 'render-2.0.jar']);
});

test('fix screen: the copies brought along stop after 3 more mods', async () => {
  const three = (await twoPacks({ newUser: false, chain: 3 }));
  const g3 = (await three.fix.plan(three.id)).choices.find((c) => c.kind === 'group');
  assert.deepEqual(g3.uses.map((u) => [u.also.map((a) => a.title), u.breaks.length]), [[['Link1', 'Link2', 'Link3'], 0], [[], 1]]);
  const four = (await twoPacks({ newUser: false, chain: 4 }));
  const g4 = (await four.fix.plan(four.id)).choices.find((c) => c.kind === 'group');
  assert.deepEqual(g4.uses.map((u) => [u.also.map((a) => a.title), u.breaks.length]), [[[], 1]], 'with a 4th still broken, only the copy alone is offered');
});

test('fix screen renderer: the copies together are named as one pick', () => {
  const src = read('src/renderer/depfix.js');
  assert.match(src, /Use \$\{packShort\(u\.via\)\}’s \$\{andList\(parts\.map/);
  const fn = read('src/renderer/helpers.js').match(/function andList[\s\S]*?\r?\n}/)[0];
  const andList = new Function(`${fn}; return andList;`)();
  assert.deepEqual([andList(['Sodium']), andList(['Sodium', 'Iris']), andList(['A', 'B', 'C'])], ['Sodium', 'Sodium and Iris', 'A, B and C']);
});

test('Undo of a mod fix says what comes back, and only the newest fix is undone: an older one stays', async () => {
  const s = await twoPacks({ newUser: false, chain: 1 });
  const first = await s.fix.plan(s.id);
  const g = first.choices.find((c) => c.kind === 'group');
  await s.fix.apply(s.id, { token: first.token, use: [g.uses[0].id] }); // Render and Link1 from the main pack
  // Something comes after it (here a second fix that puts the second pack's Link1 back by hand, like a pack update would).
  const before = (await s.packs.history(s.id))[0];
  assert.deepEqual([before.action, before.fix.back.map((t) => t.split(' ')[0]).sort(), before.fix.on, before.fix.removed], ['fix', ['Link1', 'Render'], [], 0]);
  await new Promise((r) => setTimeout(r, 5)); // backups are named by the time
  const later = { action: 'fix', layer: 'fix', fix: { added: [], removed: [{ rel: 'mods/addone.jar', entry: { title: 'Addone', versionName: '1.0' } }], turnedOff: ['mods/addtwo.jar'] } };
  const stamp = await s.packs.fixBackup(s.id, later);
  const hist = await s.packs.history(s.id);
  assert.deepEqual(hist.map((x) => [x.stamp === stamp, x.canUndo]), [[true, true], [false, false]]);
  assert.deepEqual(hist[0].fix, { back: ['Addone 1.0'], on: ['addtwo.jar'], removed: 0 });

  const fn = read('src/renderer/pack.js').match(/function undoFixText[\s\S]*?\r?\n}/)[0];
  const andList = (n) => (n.length > 1 ? `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}` : n.join(''));
  const undoFixText = new Function('andList', 'ago', `${fn}; return undoFixText;`)(andList, () => '10 days ago');
  assert.equal(undoFixText(hist[0], hist[1]), 'These come back as they were: Addone 1.0. Turned on again: addtwo.jar. Nothing else changes. The mod fix from 10 days ago stays: something changed after it, so it can’t be undone any more.');
  assert.match(read('src/renderer/pack.js'), /undoFixText\(last, hist\.slice\(1\)\.find\(\(x\) => x\.action === 'fix'\)\)/);

  // Undo of the newest fix leaves the older fix's files alone.
  await s.packs.undo(s.id, stamp);
  assert.deepEqual(fs.readdirSync(s.mods).sort(), ['addone.jar', 'addtwo.jar', 'link1-1.0.jar', 'render-1.0.jar']);
  await assert.rejects(s.packs.undo(s.id, 'nope-0'), /no longer exists/);
});

test('fix screen window: a group with one problem shows that mod\'s own picks next to the other pack\'s copy, no "one by one"', async () => {
  const { openPage } = require('./fakedom');
  const s = await twoPacks({ addons: ['addone'] }); // one problem; the main pack's copy would break Newer
  const page = openPage(['helpers.js', 'dialogs.js', 'depfix.js'], {
    call: async (channel, ...args) => {
      if (channel !== 'deps:plan') throw new Error(`The window asked for ${channel}`);
      return JSON.parse(JSON.stringify(await s.fix.plan(...args)));
    },
    globals: { state: { settings: {} }, go() {}, matchMedia: () => ({ matches: false }) },
  });
  page.run(`modFixDialog({ id: '${s.id}', name: 'Two packs' })`);
  await page.settle();
  const text = page.text();
  assert.match(text, /Addone 1\.0 uses something Render 2\.0 doesn't have/);
  assert.match(text, /Use Main Pack’s copy of Render/);
  assert.match(text, /Turn off Addone/);
  assert.match(text, /Leave it for now/);
  assert.doesNotMatch(text, /one by one|pick for each/);
  const radios = page.all('input').filter((i) => i.getAttribute('type') === 'radio');
  assert.equal(new Set(radios.map((r) => r.getAttribute('name'))).size, 1, 'one set of radios: the copy, or the mod\'s own picks');
  const checked = () => radios.filter((r) => r.checked).length;
  assert.equal(checked(), 1);
  const off = page.all('label').find((l) => l.textContent.startsWith('Turn off Addone')).querySelector('input');
  off.checked = true;
  await off.fire('change', { target: off });
  await page.settle();
  const again = page.all('input').filter((i) => i.getAttribute('type') === 'radio');
  assert.deepEqual(again.filter((r) => r.checked).map((r) => r.parentNode.textContent.slice(0, 15)), ['Turn off Addone']);
  assert.doesNotMatch(read('src/renderer/depfix.js'), /you pick for each below/);
});
