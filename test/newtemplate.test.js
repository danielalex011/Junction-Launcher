'use strict';
// "New template…" in the New instance window: the real window code (on a small stand-in page, test/fakedom.js) on top of the real
// core and the made-up network. Every way to make a template, the empty state, and going back without saving anything.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createContext } = require('../src/core/context');
const { Instances } = require('../src/core/instances');
const { createSources, searchAll } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { Modpacks } = require('../src/core/content/modpacks');
const { PackLink } = require('../src/core/content/packlink');
const { Templates } = require('../src/core/content/templates');
const { tmpDir, fabricJar } = require('./helpers');
const { openPage } = require('./fakedom');
const mock = require('../tools/mock-network');

async function openWindow({ templates: names = [], cf = false } = {}) {
  const ctx = await createContext(tmpDir(), { fetchImpl: (url, opts) => mock(String(url), opts) });
  if (cf) await ctx.settings.update({ cfApiKey: 'demo-key' });
  const instances = new Instances(ctx);
  const sources = createSources(ctx);
  const content = new ContentManager(ctx, instances, sources);
  const modpacks = new Modpacks(ctx, instances, content, sources);
  const packlink = new PackLink(ctx, instances, content, modpacks, sources);
  const templates = new Templates(ctx, instances, content);
  const inst = await instances.create({ name: 'Cosy world', mcVersion: '1.21.1', loader: { type: 'neoforge', version: '21.1.1' } });
  const mods = path.join(instances.gameDir(inst.id), 'mods');
  for (const f of ['sodium.jar', 'mine.jar']) fs.writeFileSync(path.join(mods, f), fabricJar(f.slice(0, -4)));
  await instances.withIndex(inst.id, (idx) => {
    idx.files['mods/sodium.jar'] = { source: 'modrinth', projectId: 'AANobbMI', title: 'Sodium' };
    idx.files['mods/mine.jar'] = { source: 'local', title: 'My Own Mod' };
  });
  for (const name of names) await templates.saveList({ mods: [{ source: 'modrinth', projectId: 'gvQqBUqZ', title: 'Lithium' }], mcVersion: '1.21.1', loader: { type: 'fabric' } }, { name });
  const asked = [];
  const gate = { readPack: Promise.resolve() };
  const handlers = {
    'mc:versions': () => ['26.1.2', '1.21.11', '1.21.1'].map((id) => ({ id, type: 'release' })),
    'loader:versions': () => ({ list: [{ version: '1.0', stable: true }], default: '1.0' }),
    'inst:list': () => instances.list(),
    'browse:search': (p) => searchAll(ctx, sources, p),
    'browse:versions': (source, id) => sources[source].versions(id, {}),
    'template:list': () => templates.list(),
    'template:save': (id, o) => templates.save(id, o),
    'template:saveList': (r, o) => templates.saveList(r, o),
    'template:readPack': async (ref) => { await gate.readPack; return { recipe: await templates.packRecipe(ref, packlink) }; },
    'template:checkMods': (mods, t) => templates.checkMods(mods, t),
    'template:plan': (id, t) => templates.plan(id, t),
  };
  const page = openPage(['helpers.js', 'dialogs.js', 'newtemplate.js', 'templates.js'], {
    call: async (channel, ...args) => { asked.push(channel); if (!handlers[channel]) throw new Error(`The window asked for ${channel}`); return JSON.parse(JSON.stringify(await handlers[channel](...args) ?? null)); },
    globals: { state: { settings: {} }, loadMcVersions: async () => handlers['mc:versions'](), go() {}, matchMedia: () => ({ matches: false }) },
  });
  page.run('newInstanceDialog()');
  await page.settle();
  const stored = (id) => JSON.parse(fs.readFileSync(path.join(ctx.paths.root, 'templates', id, 'template.json'), 'utf8'));
  const press = async (text) => { await page.button(text).click(); await page.settle(); };
  const dropdown = () => page.all('select').find((s) => s.getAttribute('aria-label') === 'Template');
  const pick = async (s, v) => { s.value = v; await s.fire('change', { target: s }); await page.settle(); };
  const field = (label) => page.all('label').find((l) => l.textContent.startsWith(label)).querySelector('input');
  const type = async (i, v) => { i.value = v; await i.fire('input'); await page.settle(); await page.settle(); };
  const row = (title) => page.all('.item').find((i) => i.querySelector('.i-title')?.textContent === title);
  const combo = (label) => page.all('select').find((s) => s.getAttribute('aria-label') === label);
  const saveState = () => { const b = page.button('Save template'); return b.disabled ? b.title : 'ready'; };
  return { handlers, combo, saveState, ctx, instances, templates, page, asked, gate, stored, press, dropdown, pick, field, type, row, inst };
}

const WAYS = ['From one of your instances', 'From a modpack', 'Start empty and pick mods'];

test('no templates yet: the Template tab shows the three ways right away, and Create asks for a template first', async () => {
  const w = await openWindow();
  await w.press('Template');
  assert.match(w.page.text(), /You don’t have a template yet\. Make one from:/);
  assert.equal(w.dropdown(), undefined, 'no empty dropdown');
  assert.deepEqual(w.page.all('.tpl-way').map((b) => b.querySelector('.i-title').textContent), WAYS);
  await w.press('Create');
  assert.match(w.page.document.querySelector('#toasts').textContent, /Make a template first/);
  assert.equal((await w.instances.list()).length, 1, 'nothing was created');
  await w.press('Modpack + template');
  assert.equal(w.page.all('.tpl-way').length, 3, 'the template picker of "Modpack + template" has them too');
  assert.match(w.page.text(), /No modpack chosen yet/);
  await w.press('Blank');
  assert.equal(w.page.all('.tpl-way').length, 0);
});

test('"New template…" is the last option, opens as a step in the same window, and Back leaves the picked template as it was', async () => {
  const w = await openWindow({ templates: ['One', 'Two'] });
  await w.press('Template');
  const options = w.dropdown().children;
  assert.equal(options.length, 3);
  assert.equal(options.at(-1).textContent, 'New template…');
  const one = (await w.templates.list()).find((t) => t.name === 'One').id;
  await w.pick(w.dropdown(), one);
  await w.pick(w.dropdown(), options.at(-1).value);
  assert.deepEqual(w.page.all('.tpl-way').map((b) => b.querySelector('.i-title').textContent), WAYS);
  assert.equal(w.page.all('.modal').length, 1, 'no second window');
  assert.throws(() => w.page.button('Create'), 'Create is put away during the step');
  await w.press('Back');
  assert.equal(w.dropdown().value, one);
  assert.ok(w.page.button('Create'));
});

test('from one of your instances: the same rules as Save as template, then picked with its own loader and version', async () => {
  const w = await openWindow();
  await w.press('Template');
  await w.press(WAYS[0]);
  assert.equal(w.field('Template name').value, 'Cosy world', 'the instance name is filled in');
  await w.press('Save template');
  const [t] = await w.templates.list();
  assert.equal(t.name, 'Cosy world');
  assert.deepEqual(w.stored(t.id).content.mod.map((m) => [m.source, m.projectId]), [['modrinth', 'AANobbMI']]);
  assert.equal(w.dropdown().value, t.id, 'the new template is selected');
  assert.equal(w.field('Name').value, 'Cosy world');
  assert.match(w.page.text(), /1 file was left out of this template/);
  assert.equal((await w.instances.list()).length, 1, 'nothing was installed or created');
  assert.ok(w.page.button('Create'));
  assert.ok(!w.asked.includes('template:plan') && !w.asked.includes('inst:create'));
});

test('from a modpack: search, version, name; its mod list becomes the template without installing the pack', async () => {
  const w = await openWindow({ templates: ['Lantern Pack'] });
  await w.press('Template');
  await w.pick(w.dropdown(), '+new');
  await w.press(WAYS[1]);
  await assert.doesNotReject(async () => w.press('Save template'));
  assert.equal((await w.templates.list()).length, 1, 'nothing to save before a pack is picked');
  await w.type(w.page.all('input').find((i) => /Search modpacks/.test(i.getAttribute('placeholder'))), 'lantern');
  await w.row('Lantern Pack').click();
  await w.page.settle();
  const versions = w.page.all('select').find((s) => s.getAttribute('aria-label') === 'Modpack version');
  assert.ok(versions.children.length >= 3);
  await w.pick(versions, 'lan419');
  assert.equal(w.field('Template name').value, 'Lantern Pack');
  await w.press('Save template');
  const t = (await w.templates.list()).find((x) => x.name === 'Lantern Pack (2)');
  assert.ok(t, 'a taken name gets "(2)"');
  const saved = w.stored(t.id);
  assert.equal(saved.sourcePack.versionId, 'lan419');
  assert.equal(saved.sourcePack.projectId, 'LANTERN');
  assert.ok(saved.content.mod.length >= 3);
  assert.ok(saved.content.mod.every((m) => m.source === 'modrinth' && m.projectId && m.title && !/\.jar/.test(m.title)));
  assert.equal(w.dropdown().value, t.id);
  assert.equal((await w.instances.list()).length, 1, 'the pack was not installed');
});

test('start empty: add and remove mods, then save them for the loader and version that were searched', async () => {
  const w = await openWindow();
  await w.press('Template');
  await w.press(WAYS[2]);
  assert.equal(w.field('Template name').value, 'My template');
  assert.deepEqual([w.page.button('Save template').disabled, w.page.button('Save template').title], [true, 'Add at least one mod']);
  await w.press('Save template');
  assert.deepEqual(await w.templates.list(), [], 'an empty list is not saved');
  const add = async (title) => { await w.row(title).querySelector('button').click(); await w.page.settle(); };
  await add('Sodium'); await add('Lithium'); await add('Iris Shaders');
  assert.match(w.page.text(), /In your template \(3\)/);
  assert.equal(w.row('Sodium').querySelector('button'), null, 'an added mod cannot be added twice');
  await w.page.all('button').find((b) => b.getAttribute('aria-label') === 'Remove Lithium').click();
  assert.match(w.page.text(), /In your template \(2\)/);
  assert.ok(w.row('Lithium').querySelector('button'), 'and can be added again after removing it');
  await w.type(w.field('Template name'), 'Pretty');
  await w.press('Save template');
  const [t] = await w.templates.list();
  assert.deepEqual([t.name, t.mcVersion, t.loader.type], ['Pretty', '26.1.2', 'fabric']);
  assert.deepEqual(w.stored(t.id).content.mod.map((m) => m.title), ['Sodium', 'Iris Shaders']);
  assert.equal(w.dropdown().value, t.id);
});

test('Save template is greyed out, saying what is missing, until there is something to save', async () => {
  const w = await openWindow();
  await w.press('Template');
  await w.press(WAYS[0]);
  assert.equal(w.saveState(), 'ready', 'an instance is picked from the start');
  await w.press('Back');
  await w.press(WAYS[1]);
  assert.equal(w.saveState(), 'Pick a modpack first');
  await w.row('Lantern Pack').click();
  await w.page.settle();
  assert.equal(w.saveState(), 'ready');
  await w.press('Change modpack');
  assert.equal(w.saveState(), 'Pick a modpack first');
  const real = w.handlers['browse:versions'];
  w.handlers['browse:versions'] = () => [];
  await w.row('Lantern Pack').click();
  await w.page.settle();
  assert.equal(w.saveState(), 'Pick a version of the modpack first');
  w.handlers['browse:versions'] = real;
  await w.press('Back');
  await w.press(WAYS[2]);
  assert.equal(w.saveState(), 'Add at least one mod');
  await w.row('Sodium').querySelector('button').click();
  await w.page.settle();
  assert.equal(w.saveState(), 'ready');
  await w.page.all('button').find((b) => b.getAttribute('aria-label') === 'Remove Sodium').click();
  assert.equal(w.saveState(), 'Add at least one mod');
  await w.press('Back');
  w.handlers['inst:list'] = () => [];
  await w.press(WAYS[0]);
  assert.equal(w.saveState(), 'Pick an instance first');
});

test('picked mods are checked again when the loader or version changes: marked and counted, never removed', async () => {
  const w = await openWindow();
  const only = { AANobbMI: ['fabric 26.1.2', 'fabric 1.21.1'], gvQqBUqZ: ['fabric 26.1.2'], YL57xq9U: ['fabric 26.1.2', 'neoforge 1.21.1'] };
  let asked = 0;
  w.handlers['template:checkMods'] = (mods, t) => { asked += mods.length; return mods.map((m) => ({ ...m, ok: only[m.projectId].includes(`${t.loader.type} ${t.mcVersion}`) })); };
  await w.press('Template');
  await w.press(WAYS[2]);
  const add = async (title) => { await w.row(title).querySelector('button').click(); await w.page.settle(); };
  const count = () => w.page.text().match(/\d+ mods? (has|have) no version for this choice/)?.[0] || null;
  const marked = () => w.page.all('.item').filter((i) => /No version for/.test(i.textContent)).map((i) => i.textContent);
  await add('Sodium'); await add('Lithium');
  assert.equal(count(), null);
  await w.pick(w.combo('Minecraft version'), '1.21.1');
  assert.equal(count(), '1 mod has no version for this choice');
  assert.deepEqual(marked().map((t) => /^Lithium|Lithium/.test(t) && /No version for Fabric 1\.21\.1/.test(t)), [true]);
  await add('Iris Shaders');
  assert.equal(count(), '2 mods have no version for this choice', 'a mod is marked when it is added too');
  await w.pick(w.combo('Mod loader'), 'neoforge');
  assert.equal(count(), '2 mods have no version for this choice');
  assert.ok(marked().every((t) => /NeoForge 1\.21\.1/.test(t) && !/Iris/.test(t)));
  assert.match(w.page.text(), /In your template \(3\)/, 'nothing was removed');
  assert.equal(w.saveState(), 'ready', 'a warning does not stop saving');
  await w.pick(w.combo('Mod loader'), 'fabric');
  await w.pick(w.combo('Minecraft version'), '26.1.2');
  assert.equal(count(), null);
  const before = asked;
  await w.pick(w.combo('Minecraft version'), '1.21.1');
  assert.equal(count(), '2 mods have no version for this choice');
  assert.equal(asked, before, 'a choice checked before is not asked again');
});

test('a slow answer for an earlier choice does not mark the new one, and a failed check is not "no version"', async () => {
  const w = await openWindow();
  await w.press('Template');
  await w.press(WAYS[2]);
  await w.row('Sodium').querySelector('button').click();
  await w.page.settle();
  let letGo;
  w.handlers['template:checkMods'] = async (mods, t) => {
    if (t.mcVersion === '1.21.1') { await new Promise((r) => { letGo = r; }); return mods.map((m) => ({ ...m, ok: false })); }
    throw new Error('offline');
  };
  const version = w.combo('Minecraft version');
  version.value = '1.21.1'; await version.fire('change');
  await new Promise((r) => setTimeout(r, 20));
  version.value = '1.21.11'; await version.fire('change');
  await new Promise((r) => setTimeout(r, 20));
  letGo();
  await w.page.settle();
  assert.doesNotMatch(w.page.text(), /no version/i);
  assert.match(w.page.text(), /couldn’t check the version right now/);
  // The core's own answer: yes, no and "couldn't check".
  const r = await w.templates.checkMods([{ source: 'modrinth', projectId: 'AANobbMI' }, { source: 'nowhere', projectId: 'x' }], { mcVersion: '26.1.2', loader: { type: 'fabric' } });
  assert.deepEqual(r.map((x) => x.ok), [true, null]);
  assert.equal((await w.templates.checkMods([{ source: 'modrinth', projectId: 'AANobbMI' }], { mcVersion: '1.21.1', loader: { type: 'forge' } }))[0].ok, false);
});

test('Cancel, Back, Esc and closing the window save nothing, also while a modpack is still being read', async () => {
  const w = await openWindow({ templates: ['Mine'] });
  const before = (await w.templates.list()).map((t) => t.id);
  const unchanged = async (why) => { assert.deepEqual((await w.templates.list()).map((t) => t.id), before, why); };
  const open = async (way) => { await w.pick(w.dropdown(), '+new'); await w.press(way); };
  await w.press('Template');
  for (const way of WAYS) for (const out of ['Cancel', 'Back']) {
    await open(way);
    await w.press(out);
    assert.equal(w.dropdown().value, before[0], `${out} returns to the template list`);
  }
  await open(WAYS[0]);
  await w.page.document.fire('keydown', { key: 'Escape' });
  assert.equal(w.dropdown().value, before[0], 'Esc goes back a step instead of closing the window');
  await unchanged('nothing saved');

  for (const leave of [() => w.press('Back'), () => w.page.all('button').find((b) => b.getAttribute('title') === 'Close').click()]) {
    await open(WAYS[1]);
    await w.row('Lantern Pack').click();
    await w.page.settle();
    let letGo;
    w.gate.readPack = new Promise((r) => { letGo = r; });
    const saving = w.page.button('Save template').click();
    await new Promise((r) => setTimeout(r, 20));
    await Promise.race([leave(), new Promise((r) => setTimeout(r, 60))]);
    letGo();
    await saving;
    await w.page.settle();
    await unchanged('leaving while the modpack is read saves nothing');
  }
  assert.ok(!w.asked.includes('template:saveList'));
});

test('a pack made into a template follows the same rules as one saved from an installed pack', async () => {
  const w = await openWindow();
  const t = await w.templates.saveList({ mods: [{ source: 'modrinth', projectId: 'A', title: 'A' }, { source: 'modrinth', projectId: 'A', title: 'A again' }, { source: 'local', projectId: 'x', title: 'Local' }], mcVersion: '1.20.1', loader: { type: 'forge' }, sourcePack: { source: 'modrinth', projectId: 'P', versionId: 'v', name: 'Old Pack' } }, { name: ' ' });
  assert.equal(t.name, 'My template');
  assert.equal(t.counts.mod, 1, 'one project once, and only projects');
  assert.match(await w.templates.clash(t.id, 'New Pack', { loaders: ['fabric'], mcVersions: ['1.21.1'] }), /can't run together/);
  await assert.rejects(w.templates.saveList({ mods: [], mcVersion: '1.21.1' }), /Add at least one mod/);
  await assert.rejects(w.templates.saveList({ mods: [], mcVersion: '1.21.1', sourcePack: {} }), /nothing to save/);
  const [a, b] = await Promise.all([1, 2].map(() => w.templates.save(w.inst.id, { name: 'Same' })));
  assert.deepEqual([a.name, b.name].sort(), ['Same', 'Same (2)'], 'two at once still get their own name');
});
