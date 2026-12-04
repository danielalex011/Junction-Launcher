'use strict';
// Any two packs, not one particular pair: made-up packs from tools/mock-packs.js, put together the way a player does it
// (pack B saved as a template, added on top of pack A, linked as the second pack, its missing files added, then the mod check
// and fix). Plus what has to be refused before anything is downloaded.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createContext } = require('../src/core/context');
const { Instances, layerOf } = require('../src/core/instances');
const { createSources } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { Modpacks } = require('../src/core/content/modpacks');
const { PackLink } = require('../src/core/content/packlink');
const { SecondPack } = require('../src/core/content/secondpack');
const { Templates } = require('../src/core/content/templates');
const { DepFix } = require('../src/core/content/depfix');
const { tmpDir, fabricJar, forgeJar } = require('./helpers');
const mock = require('../tools/mock-network');

async function services() {
  const asked = [];
  const ctx = await createContext(tmpDir(), { fetchImpl: (url, opts) => { asked.push(String(url)); return mock(String(url), opts); } });
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const modpacks = new Modpacks(ctx, instances, content, sources);
  const packs = new PackLink(ctx, instances, content, modpacks, sources);
  const templates = new Templates(ctx, instances, content);
  const second = new SecondPack(ctx, instances, content, modpacks, sources, packs, templates);
  const depfix = new DepFix(ctx, instances, content, sources, packs);
  return { ctx, asked, instances, sources, content, modpacks, packs, templates, second, depfix };
}

const ref = (projectId) => ({ source: 'modrinth', projectId, versionId: `${projectId.toLowerCase()}v10` });
const downloads = (s, projectId) => s.asked.filter((u) => u.includes(`/data/${projectId}/`)).length;
const mods = (s, id) => fs.readdirSync(path.join(s.instances.gameDir(id), 'mods')).sort();

async function install(s, projectId) {
  const inst = (await s.modpacks.installFromSource(ref(projectId))).instance;
  await s.packs.label(inst.id);
  return inst;
}

/** Pack `b` saved as a template, as Junction does it: install it, then "Save as template". */
async function templateOf(s, b) {
  const inst = await install(s, b);
  return { inst, template: await s.templates.save(inst.id, { name: inst.name }) };
}

async function addTemplate(s, instId, templateId) {
  const plan = await s.templates.plan(templateId, { instanceId: instId });
  const chosen = plan.items.filter((i) => i.status === 'add');
  const done = await s.templates.apply(instId, chosen, { confirmed: true, templateId });
  assert.deepEqual(done.problems, []);
  return plan;
}

/** Pack A with pack B on top as its second pack, all of B's files added. */
async function combine(a, b) {
  const s = await services();
  const main = await install(s, a);
  const { template } = await templateOf(s, b);
  await addTemplate(s, main.id, template.id);
  const cands = await s.second.candidates(main.id);
  assert.deepEqual(cands.map((c) => c.projectId), [b]);
  const preview = await s.second.convertPreview(main.id, cands[0]);
  assert.equal(preview.blocked, null);
  await s.second.convert(main.id, cands[0], { expectMoves: preview.moves.length });
  const missing = await s.second.missingPreview(main.id);
  await s.second.addMissing(main.id);
  return { s, id: main.id, missing };
}

/** Runs the review and applies it, turning off the mod file starting with `off` for each choice. */
async function fix(s, id, off = []) {
  const plan = await s.depfix.plan(id);
  const rels = off.map((start) => {
    const o = plan.choices.flatMap((c) => c.options).find((x) => x.rel.startsWith(`mods/${start}`));
    assert.ok(o, `a choice offers ${start}`);
    return o.rel;
  });
  const done = await s.depfix.apply(id, { token: plan.token, off: rels });
  return { plan, done };
}

test('Fabric + Fabric: a library too old for the other pack is replaced, "breaks" is your pick, "conflicts" is only advice', async () => {
  const { s, id } = await combine('CMBMEADOW', 'CMBORCHARD');
  const inst = await s.instances.get(id);
  assert.deepEqual([inst.loader.type, inst.loader.version, inst.mcVersion], ['fabric', '0.17.5', '26.1.2'], 'the newer loader build of the two');
  const before = mods(s, id);
  const check = await s.depfix.check(id);
  assert.deepEqual(check.problems.map((p) => p.text).sort(), ['Wild Hives doesn\'t work together with Beekeeper.', 'Windmill needs Gears Lib version >=2.0, but 1.0 is installed.']);
  assert.deepEqual(check.advice, ['Cider Press advises against using it with Meadow Flowers.']);
  const { plan, done } = await fix(s, id, ['wildhives']);
  assert.deepEqual(plan.changes.map((c) => [c.title, c.from, c.to, c.pack]), [['Gears Lib', '1.0', '2.1', 'Meadow Pack']]);
  assert.deepEqual(plan.choices.map((c) => c.kind), ['incompatible']);
  assert.deepEqual(done.remaining, []);
  assert.deepEqual((await s.depfix.check(id)).problems, []);
  assert.ok(mods(s, id).includes('gearslib-2.1.jar') && mods(s, id).includes('wildhives-1.0.jar.disabled'));
  const idx = await s.instances.readIndex(id);
  assert.equal(layerOf(idx.files['mods/gearslib-2.1.jar']), 'pack', 'still the main pack\'s file, changed');
  assert.equal(idx.files['mods/gearslib-2.1.jar'].packChanged, true);
  await s.packs.undo(id, done.backup);
  assert.deepEqual(mods(s, id), before);
});

test('Forge + Forge: mods.toml ranges are read and the library is raised to one both packs can use', async () => {
  const { s, id } = await combine('CMBFOUNDRY', 'CMBSMITHY');
  const inst = await s.instances.get(id);
  assert.deepEqual([inst.loader.type, inst.loader.version, inst.mcVersion], ['forge', '47.3.0', '1.20.1']);
  assert.deepEqual((await s.depfix.check(id)).problems.map((p) => p.text), ['Tongs needs Anvil Lib 3.2.0 or newer, but 3.1.4 is installed.']);
  const { plan, done } = await fix(s, id);
  assert.deepEqual(plan.changes.map((c) => [c.title, c.from, c.to]), [['Anvil Lib', '3.1.4', '3.2.0']]);
  assert.deepEqual(plan.choices, []);
  assert.deepEqual(done.remaining, []);
  assert.deepEqual(mods(s, id), ['anvillib-3.2.0.jar', 'quench-1.0.jar', 'smelter-1.0.jar', 'tongs-1.2.jar']);
});

test('NeoForge + NeoForge: the newer shared library is used by itself, the incompatible pair is your pick', async () => {
  const { s, id } = await combine('CMBROCKET', 'CMBORBIT');
  const inst = await s.instances.get(id);
  assert.deepEqual([inst.loader.type, inst.loader.version, inst.mcVersion], ['neoforge', '21.1.209', '1.21.1']);
  assert.ok(mods(s, id).includes('thrustlib-1.5.2.jar') && !mods(s, id).includes('thrustlib-1.4.0.jar'));
  assert.deepEqual((await s.depfix.check(id)).problems.map((p) => p.text), ['Lander doesn\'t work together with Parachute.']);
  const { plan, done } = await fix(s, id, ['parachute']);
  assert.deepEqual(plan.changes, []);
  assert.deepEqual(plan.choices[0].options.map((o) => [o.title, o.from]).sort(), [['Lander', 'Orbit Pack'], ['Parachute', 'Rocket Pack']]);
  assert.deepEqual(done.remaining, []);
  assert.ok(mods(s, id).includes('parachute-1.0.jar.disabled'));
});

const blocked = [
  ['Fabric + Forge', 'CMBMEADOW', 'CMBFOUNDRY', 'Meadow Pack is Fabric for 26.1.2', 'Foundry Pack is Forge for 1.20.1'],
  ['the same loader on another Minecraft version', 'CMBMEADOW', 'CMBOLDMEADOW', 'Meadow Pack is Fabric for 26.1.2', 'Old Meadow Pack is Fabric for 1.21.1'],
  ['Forge + NeoForge', 'CMBFOUNDRY', 'CMBROCKET', 'Foundry Pack is Forge for 1.20.1', 'Rocket Pack is NeoForge for 1.21.1'],
];
for (const [what, a, b, isA, isB] of blocked) {
  test(`${what} is refused, with the reason, before anything is downloaded`, async () => {
    const s = await services();
    const main = await install(s, a);
    const { template } = await templateOf(s, b);
    const files = mods(s, main.id);
    s.asked.length = 0;
    // "Modpack + template": the template's pack against the pack about to be installed, from the listing alone.
    const listing = await s.modpacks.listing(ref(a));
    assert.ok((await s.templates.clash(template.id, listing.name, listing.made)).startsWith(`${isA}, the template “`));
    // Adding it to the installed pack.
    await assert.rejects(s.templates.plan(template.id, { instanceId: main.id }), (e) => e.message.startsWith(`${isA}, the template “`) && e.message.includes(`is ${isB.split(' is ')[1]}. They can't run together.`));
    await assert.rejects(s.templates.apply(main.id, [], { confirmed: true, templateId: template.id, copyFiles: true }), /They can't run together\..*Nothing was added\.$/);
    // Linking it as a second pack.
    const sentence = `${isA}, ${isB}. They can't run together. A second pack has to match the main pack's Minecraft version and loader.`;
    s.asked.length = 0;
    const preview = await s.second.convertPreview(main.id, ref(b));
    assert.deepEqual([preview.early, preview.blocked], [true, sentence]);
    await assert.rejects(s.second.convert(main.id, ref(b)), (e) => e.message === sentence);
    assert.deepEqual(s.asked.filter((u) => u.startsWith('https://cdn.')), [], 'only listings were read');
    assert.deepEqual(mods(s, main.id), files);
    assert.equal((await s.instances.get(main.id)).pack2, undefined);
  });
}

test('a template saved before packs were remembered still counts as its pack; a hand-made one is looked up again with a note', async () => {
  const s = await services();
  const main = await install(s, 'CMBMEADOW');
  const { template } = await templateOf(s, 'CMBFOUNDRY');
  const file = path.join(s.templates.dirOf(template.id), 'template.json');
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete old.sourcePack;
  fs.writeFileSync(file, JSON.stringify(old));
  await assert.rejects(s.templates.plan(template.id, { instanceId: main.id }), /\(from the modpack Foundry Pack\)/);

  const own = await s.instances.create({ name: 'My picks', mcVersion: '1.21.1', loader: { type: 'fabric', version: '0.16.5' } });
  await s.content.installProject(own.id, { source: 'modrinth', id: 'CMBHAY' });
  const hand = await s.templates.save(own.id, { name: 'My picks' });
  const plan = await s.templates.plan(hand.id, { instanceId: main.id });
  assert.equal(plan.note, 'This template was saved on Fabric 1.21.1, Meadow Pack is on Fabric 26.1.2. Junction looked every project up again for Fabric 26.1.2: what has no version there is left out.');
  assert.deepEqual(plan.items.map((i) => [i.title, i.status]), [['Hay Bales', 'unavailable']]);
  // A new, empty instance made from a pack's template isn't "adding" to anything: it is looked up again, with the note.
  const fresh = await s.templates.plan(template.id, { mcVersion: '26.1.2', loader: { type: 'fabric' } });
  assert.match(fresh.note, /^This template was saved on Forge 1\.20\.1, you are making Fabric 26\.1\.2\./);
});

test('the sentence for two packs that cannot run together', () => {
  const fit = require('../src/core/content/fit');
  const cobblemon = { loaders: ['fabric'], mcVersions: ['1.21.1'] };
  const better = fit.ofVersion({ loaders: ['forge'], gameVersions: ['1.20.1', '1.20'] }); // as CurseForge lists it
  assert.equal(fit.cantRun(fit.shortName('Cobblemon Official [Fabric]'), cobblemon, fit.shortName('Better MC [FORGE] BMC4'), better),
    'Cobblemon Official is Fabric for 1.21.1, Better MC is Forge for 1.20.1. They can\'t run together.');
  assert.equal(fit.fits(cobblemon, fit.ofVersion({ loaders: [], gameVersions: [] })), true, 'a listing that says nothing blocks nothing');
});

test('mods for another loader or Minecraft version: refused when picked on the site, added by hand or sent over', async () => {
  const s = await services();
  const meadow = await install(s, 'CMBMEADOW');
  s.asked.length = 0;
  await assert.rejects(s.content.installProject(meadow.id, { source: 'modrinth', id: 'CMBTONGS' }, 'mod', { versionId: 'cmbtongsv12' }),
    (e) => e.message === 'Meadow Pack is Fabric for 26.1.2, Tongs 1.2 is Forge for 1.20.1. They can\'t run together. Pick a version for Fabric 26.1.2.');
  assert.equal(downloads(s, 'CMBTONGS'), 0);

  const dir = tmpDir();
  const put = (name, bytes) => { const f = path.join(dir, name); fs.writeFileSync(f, bytes); return f; };
  const picked = [
    put('forge-thing.jar', forgeJar('forgething', 'Forge Thing')),
    put('old-thing.jar', fabricJar('oldthing', 'Old Thing', '1.0', { depends: { minecraft: '1.20.x' } })),
    put('good-thing.jar', fabricJar('goodthing', 'Good Thing', '1.0', { depends: { minecraft: '>=26.1' } })),
    put('mystery.jar', Buffer.from('not a zip at all')),
  ];
  const before = mods(s, meadow.id);
  const r = await s.content.addLocalFiles(meadow.id, picked);
  assert.deepEqual(r.added, ['mods/good-thing.jar', 'mods/mystery.jar'], 'a file that says nothing is let in');
  assert.deepEqual(r.rejected.map((x) => x.why), [
    'forge-thing.jar is a Forge mod, Meadow Pack is Fabric for 26.1.2. They can\'t run together.',
    'old-thing.jar needs Minecraft 1.20.x. Meadow Pack is Fabric for 26.1.2, so they can\'t run together.',
  ]);
  assert.deepEqual(mods(s, meadow.id), [...before, 'good-thing.jar', 'mystery.jar'].sort());

  // Sent from a Forge instance: the local file stays behind, with the reason.
  const foundry = await install(s, 'CMBFOUNDRY');
  fs.writeFileSync(path.join(s.instances.gameDir(foundry.id), 'mods', 'own.jar'), forgeJar('own', 'Own Mod'));
  await s.instances.listContent(foundry.id, 'mod');
  const sent = await s.content.sendToInstance(foundry.id, ['mods/own.jar'], meadow.id);
  assert.deepEqual(sent.unavailable, [{ title: 'Own Mod', reason: 'built for forge, but the target uses fabric' }]);
});

test('the second pack is only offered updates made for the instance\'s loader and Minecraft version', async () => {
  const { s, id } = await combine('CMBFOUNDRY', 'CMBSMITHY');
  const source = s.second.sources.modrinth;
  const real = source.versions.bind(source);
  const [current] = await real('CMBSMITHY', {});
  const later = (vid, days, loaders, gameVersions) => ({ ...current, id: vid, versionNumber: vid, date: new Date(new Date(current.date).getTime() + days * 864e5).toISOString(), loaders, gameVersions });
  const wrong = [later('othergame', 3, ['forge'], ['1.21.1']), later('otherloader', 2, ['neoforge'], ['1.20.1'])];
  let extra = wrong;
  source.versions = async (pid, q) => [...(pid === 'CMBSMITHY' ? extra : []), ...await real(pid, q)];
  assert.equal(await s.second.checkUpdate(id), null, 'nothing newer fits');
  extra = [...wrong, later('fitting', 1, ['forge'], ['1.20.1'])];
  assert.equal((await s.second.checkUpdate(id)).versionId, 'fitting');
});

test('next to a second pack, the main pack is only offered updates for the instance\'s loader and Minecraft version: check, Home, changelog', async () => {
  const { s, id } = await combine('CMBFOUNDRY', 'CMBSMITHY');
  const alone = (await install(s, 'CMBFOUNDRY')).id; // the same pack without a second one
  const source = s.packs.sources.modrinth;
  const real = source.versions.bind(source);
  const [foundry] = await real('CMBFOUNDRY', {});
  const [smithy] = await real('CMBSMITHY', {});
  const later = (base, vid, days, loaders, gameVersions) => ({ ...base, id: vid, versionNumber: vid, date: new Date(new Date(base.date).getTime() + days * 864e5).toISOString(), loaders, gameVersions });
  const wrong = [later(foundry, 'othergame', 3, ['forge'], ['1.21.1']), later(foundry, 'otherloader', 2, ['neoforge'], ['1.20.1'])];
  let main = wrong;
  source.versions = async (pid, q) => [...(pid === 'CMBFOUNDRY' ? main : pid === 'CMBSMITHY' ? [later(smithy, 'smithynext', 1, ['forge'], ['1.20.1'])] : []), ...await real(pid, q)];

  assert.equal(await s.packs.checkUpdate(id), null, 'nothing newer can be used here');
  assert.equal((await s.packs.checkUpdate(alone)).versionId, 'othergame', 'with one pack an update may move the Minecraft version');

  const { Home } = require('../src/core/home');
  const home = new Home(s.ctx, s.instances, { checkUpdates: async () => [] }, s.sources, s.packs, s.second);
  await home.refresh({ force: true });
  const row = async (which) => (await home.state()).updates.find((u) => u.instanceId === which);
  assert.deepEqual([(await row(id)).pack, (await row(id)).pack2.versionId], [null, 'smithynext'], 'no main update, so no "Update both"');
  assert.equal((await row(alone)).pack.versionId, 'othergame');
  // Cached before the second pack was linked: not shown either.
  const cached = { versionId: 'othergame', versionName: 'othergame', gameVersions: ['1.21.1'], loaders: ['forge'] };
  await home.recordPack(id, cached);
  assert.equal((await row(id)).pack, null);

  const log = await s.packs.changelog(id);
  assert.deepEqual(log.filter((v) => !v.current).map((v) => [v.id, v.newer, v.otherSetup]), [['othergame', false, 'Forge 1.21.1'], ['otherloader', false, 'NeoForge 1.20.1']]);

  main = [...wrong, later(foundry, 'fitting', 1, ['forge'], ['1.20.1'])];
  assert.equal((await s.packs.checkUpdate(id)).versionId, 'fitting');
  await home.refresh({ force: true });
  assert.deepEqual([(await row(id)).pack.versionId, (await row(id)).pack2.versionId], ['fitting', 'smithynext'], 'both usable: "Update both" is offered');

  // Pack updates cached by an older Junction (before this rule) are checked again instead of shown.
  const old = await home.read();
  delete old.updates.rule;
  fs.writeFileSync(home.file, JSON.stringify(old));
  const st = await home.state();
  assert.deepEqual([st.updates.filter((u) => u.pack || u.pack2), st.updatesStale], [[], true]);
});

/** Settings → Modpack as the app builds it (the page's own functions), with `call` answering like main.js. Returns "Update both…". */
async function settingsUpdateBoth(s, id) {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', f), 'utf8');
  const take = (f, name) => read(f).match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`))[0];
  const made = [];
  const h = (tag, props, ...kids) => {
    const el = { tag, kids: kids.flat(), hidden: Boolean(props?.hidden), onclick: props?.onclick, className: props?.class || '', textContent: '', replaceChildren() {} };
    made.push(el);
    return el;
  };
  const channels = { 'pack:checkUpdate': () => s.packs.checkUpdate(id), 'pack2:checkUpdate': () => s.second.checkUpdate(id), 'pack2:icon': async () => null, 'pack2:summary': async () => null };
  const opened = [];
  const stubs = { h, icon: () => null, avatar: () => null, call: (ch) => channels[ch](), packUi: { info: new Map() }, SRC: {}, bothReviewDialog: (inst, targets) => opened.push(targets) };
  const code = [take('helpers.js', 'packShort'), take('pack.js', 'bothTargets'), take('pack.js', 'psAction'), take('pack.js', 'packSettingsSection'), take('secondpack.js', 'secondPackSettings')].join('\n');
  new Function(...Object.keys(stubs), `${code}\nreturn packSettingsSection;`)(...Object.values(stubs))(await s.instances.get(id));
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10)); // both checks answer
  const button = made.find((el) => el.kids.includes('Update both…'));
  return { button, opened };
}

test('"Update both…" on the Settings tab is hidden unless both packs have a usable newer version', async () => {
  const { s, id } = await combine('CMBFOUNDRY', 'CMBSMITHY');
  const source = s.packs.sources.modrinth;
  const real = source.versions.bind(source);
  const newer = {};
  source.versions = async (pid, q) => {
    const list = await real(pid, q);
    return [...(newer[pid] || []).map(([vid, mc]) => ({ ...list[0], id: vid, versionNumber: vid, date: new Date(new Date(list[0].date).getTime() + 864e5).toISOString(), gameVersions: [mc] })), ...list];
  };
  const shown = async () => { const r = await settingsUpdateBoth(s, id); return [!r.button.hidden, Boolean(r.button.onclick)]; };

  assert.deepEqual([await s.packs.checkUpdate(id), await s.second.checkUpdate(id)], [null, null], 'both packs are up to date');
  assert.deepEqual(await shown(), [false, false], 'two up-to-date packs: hidden');
  newer.CMBFOUNDRY = [['foundrynext', '1.20.1']];
  assert.deepEqual(await shown(), [false, false], 'only the main pack has an update');
  newer.CMBSMITHY = [['smithyother', '1.21.1']];
  assert.deepEqual(await shown(), [false, false], 'the second pack\'s newer version is for another Minecraft version');
  newer.CMBSMITHY = [['smithynext', '1.20.1']];
  const both = await settingsUpdateBoth(s, id);
  assert.equal(both.button.hidden, false);
  both.button.onclick();
  assert.deepEqual([both.opened[0].main.id, both.opened[0].second.id], ['foundrynext', 'smithynext']);

  // The flag only works if the stylesheet lets it: .btn sets display, which showed the "hidden" button in the app.
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
  assert.match(css, /^\[hidden\] \{ display: none !important; \}/m, 'hidden always hides');
  assert.deepEqual([...css.matchAll(/display:\s*([a-z-]+)\s*!important/g)].map((m) => m[1]).filter((v) => v !== 'none'), [], 'nothing forces a hidden element back');
});

test('a second pack\'s version for another setup is refused from the listing', async () => {
  const { s, id } = await combine('CMBFOUNDRY', 'CMBSMITHY');
  // A made-up listing: Smithy's "next version" moved to NeoForge.
  const real = s.modpacks.listing.bind(s.modpacks);
  s.modpacks.listing = async (r) => (r.versionId === 'next' ? { name: 'Smithy Pack', versionName: '2.0', versionId: 'next', made: { loaders: ['neoforge'], mcVersions: ['1.21.1'] } } : real(r));
  s.asked.length = 0;
  const p = await s.second.updatePreview(id, 'next');
  assert.equal(p.early, true);
  assert.match(p.blocked, /^Foundry Pack is Forge for 1\.20\.1, Smithy Pack 2\.0 is NeoForge for 1\.21\.1\. They can't run together\./);
  await assert.rejects(s.second.applyVersion(id, 'next'), /They can't run together\..*Nothing was changed\.$/);
  const main = await s.packs.preview(id, 'next');
  assert.equal(main.early, true);
  await assert.rejects(s.packs.applyVersion(id, 'next'), /Nothing was changed\.$/);
  assert.deepEqual(s.asked.filter((u) => u.startsWith('https://cdn.')), []);
});
