'use strict';
// "Group by" on the instance page's Mods / Resource packs / Shaders list: the environment buckets, the cached
// Modrinth lookup behind them, the settings that remember the choice, and the real list script on a fake page.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Instances } = require('../src/core/instances');
const { createSources } = require('../src/core/sources');
const { ContentManager } = require('../src/core/content/manager');
const { makeCtx, fabricJar } = require('./helpers');
const { openPage } = require('./fakedom');

test('environment buckets: Modrinth sides first, then the jar; "unknown" on Modrinth is not "both"', async () => {
  const ctx = await makeCtx();
  const instances = new Instances(ctx);
  const inst = await instances.create({ name: 'Env', mcVersion: '1.20.1', loader: { type: 'fabric', version: '0.15.0' } });
  const mods = path.join(instances.gameDir(inst.id), 'mods');
  fs.writeFileSync(path.join(mods, 'zoom.jar'), fabricJar('zoom', 'Zoom', '1.0.0', { environment: 'client' }));
  for (const id of ['srv', 'lib', 'mystery', 'halfknown', 'plain']) fs.writeFileSync(path.join(mods, `${id}.jar`), fabricJar(id));
  await instances.listContent(inst.id, 'mod'); // reads the jars once
  await instances.withIndex(inst.id, (idx) => {
    idx.files['mods/srv.jar'].sides = { client: 'unsupported', server: 'required' };
    idx.files['mods/lib.jar'].sides = { client: 'required', server: 'optional' };
    idx.files['mods/mystery.jar'].sides = { client: 'unknown', server: 'unknown' };
    idx.files['mods/halfknown.jar'].sides = { client: 'required', server: 'unknown' };
  });
  const env = Object.fromEntries((await instances.listContent(inst.id, 'mod')).map((m) => [m.modId, m.env]));
  assert.deepEqual(env, { zoom: 'client', srv: 'server', lib: 'both', mystery: null, halfknown: null, plain: null });
});

test('client/server lookup: a Modrinth project that says nothing is remembered too, so opening the list asks once', async () => {
  const hits = { projects: 0 };
  const ctx = await makeCtx([
    ['GET', /\/v2\/projects\?ids=/, () => { hits.projects++; return { json: [{ id: 'P9', slug: 'p9', title: 'P9', project_type: 'mod' }] }; }],
  ]);
  const instances = new Instances(ctx);
  const content = new ContentManager(ctx, instances, createSources(ctx));
  const inst = await instances.create({ name: 'MR', mcVersion: '1.20.1', loader: { type: 'fabric', version: '0.15.0' } });
  await instances.withIndex(inst.id, (idx) => { idx.files['mods/p9.jar'] = { source: 'modrinth', projectId: 'P9', sha1: 'ccc' }; });
  assert.deepEqual(await content.refreshSides(inst.id), { updated: 0 });
  assert.ok((await instances.readIndex(inst.id)).files['mods/p9.jar'].sidesChecked);
  await content.refreshSides(inst.id);
  assert.equal(hits.projects, 1, 'not asked again');
});

test('settings keep the grouping and the folded headers, and refuse anything else', async () => {
  const ctx = await makeCtx();
  assert.equal(ctx.settings.get('contentGroupBy'), 'none');
  assert.deepEqual(ctx.settings.get('contentGroupsCollapsed'), []);
  await ctx.settings.update({ contentGroupBy: 'environment', contentGroupsCollapsed: ['environment:client', 'environment:client', 7] });
  assert.equal(ctx.settings.get('contentGroupBy'), 'environment');
  assert.deepEqual(ctx.settings.get('contentGroupsCollapsed'), ['environment:client']);
  await ctx.settings.update({ contentGroupBy: 'author', contentGroupsCollapsed: 'nope' });
  assert.equal(ctx.settings.get('contentGroupBy'), 'none');
  assert.deepEqual(ctx.settings.get('contentGroupsCollapsed'), []);
});

// ---- the list itself, on a fake page -------------------------------------------------------------
const mod = (file, title, source, env, extra = {}) => ({
  file: `mods/${file}`, fileName: file, enabled: true, size: 1, source, projectId: source === 'local' ? null : file, versionId: null, title,
  versionName: '1.0', icon: null, url: null, modId: file.replace('.jar', ''), loader: 'fabric', pinned: false, removed: null,
  layer: 'mine', fromPack: false, fromPack2: false, packChanged: false, sides: null, side: env, env, clientOnly: env === 'client', ...extra,
});

async function openList({ items, inst = { id: 'i1', name: 'Test' }, type = 'mod', settings = {} }) {
  const saved = [];
  const state = { settings: { ...settings } };
  const handlers = {
    'content:list': () => items,
    'content:refreshSides': () => ({ updated: 0 }),
    'content:updateHistory': () => [],
    'content:authors': () => ({}),
    'content:checkUpdates': () => [{ file: 'mods/sodium.jar', type: 'mod', next: '2.0' }],
    'settings:set': (patch) => { saved.push(patch); return {}; },
  };
  const page = openPage(['helpers.js', 'dialogs.js', 'content.js'], {
    call: async (channel, ...args) => { if (!handlers[channel]) throw new Error(`The page asked for ${channel}`); return JSON.parse(JSON.stringify(await handlers[channel](...args) ?? null)); },
    globals: {
      state, stale: () => false, renderToken: 1, go() {}, refreshRemovedBanner() {}, packUi: { info: new Map() }, convertBanner: () => null,
      updateReviewDialog() {}, projectDialog() {}, matchMedia: () => ({ matches: false }),
    },
  });
  const root = page.document.querySelector('#view');
  page.run(`renderContentTab(${JSON.stringify(inst)}, '${type}', document.querySelector('#view'), 1)`);
  await page.settle();
  const heads = () => page.all('.cgroup').map((g) => `${g.querySelector('.cg-label').textContent} ${g.querySelector('.count').textContent}${g.classList.contains('folded') ? ' (folded)' : ''}`);
  const rows = () => page.all('.item').filter((i) => i.querySelector('.i-title')).map((i) => i.querySelector('.i-title a, .i-title .mod-link')?.textContent || i.querySelector('.i-title').textContent);
  const groupBy = () => page.all('select').find((s) => s.className === 'group-by-select');
  const pick = async (v) => { const s = groupBy(); s.value = v; await s.fire('change', { target: s }); await page.settle(); };
  const head = (label) => page.all('.cgroup').find((g) => g.querySelector('.cg-label').textContent === label);
  const filter = async (text) => { const i = page.all('input').find((x) => x.attrs.type === 'search'); i.value = text; await i.fire('input', { target: i }); await page.settle(); };
  return { page, root, state, saved, heads, rows, groupBy, pick, head, filter, selected: () => page.document.querySelector('.sel-label')?.textContent || '' };
}

const ITEMS = [
  mod('sodium.jar', 'Sodium', 'modrinth', 'client'),
  mod('jei.jar', 'JEI', 'curseforge', 'both'),
  mod('ftb.jar', 'FTB Backups', 'curseforge', 'server'),
  mod('own.jar', 'My Own', 'local', null),
  mod('lithium.jar', 'Lithium', 'modrinth', 'both'),
];

test('Group by Environment: headers with counts in a fixed order, empty groups hidden, choice saved in settings', async () => {
  const l = await openList({ items: ITEMS });
  assert.deepEqual(l.heads(), [], 'no grouping by default');
  assert.deepEqual(l.groupBy().childNodes.map((o) => o.textContent), ['No grouping', 'Environment', 'Source']);
  await l.pick('environment');
  assert.deepEqual(l.saved, [{ contentGroupBy: 'environment' }]);
  assert.equal(l.state.settings.contentGroupBy, 'environment');
  assert.deepEqual(l.heads(), ['Client-side only 1', 'Server-side only 1', 'Client and server 2', 'Unknown environment 1']);
  assert.deepEqual(l.rows(), ['Sodium', 'FTB Backups', 'JEI', 'Lithium', 'My Own']);
  await l.pick('source');
  assert.deepEqual(l.heads(), ['Modrinth 2', 'CurseForge 2', 'Local file 1']);
  await l.filter('sod');
  assert.deepEqual(l.heads(), ['Modrinth 1'], 'filter works inside groups; empty ones go away');
});

test('a group header selects its group, folding hides it and is remembered, and updates still show inside groups', async () => {
  const l = await openList({ items: ITEMS, settings: { contentGroupBy: 'environment' } });
  const box = l.head('Client and server').querySelector('input');
  box.checked = true; // a real browser ticks it before the click handler runs
  await box.click();
  assert.match(l.selected(), /^2 selected/);
  assert.equal(box.checked, true);
  await l.head('Client and server').querySelector('.cg-toggle').click();
  assert.deepEqual(l.saved.at(-1), { contentGroupsCollapsed: ['environment:both'] });
  assert.deepEqual(l.heads(), ['Client-side only 1', 'Server-side only 1', 'Client and server 2 (folded)', 'Unknown environment 1']);
  assert.deepEqual(l.rows(), ['Sodium', 'FTB Backups', 'My Own']);
  assert.match(l.selected(), /2 not shown/);
  // Check for updates keeps working with groups on.
  await l.page.button('Check for updates').onclick(); // set as a property, which the fake page's click() doesn't run
  await l.page.settle();
  assert.ok(l.page.all('.badge').some((b) => b.textContent === '→ 2.0'));

  // Opened again: still grouped and folded.
  const again = await openList({ items: ITEMS, settings: l.state.settings });
  assert.deepEqual(again.heads(), ['Client-side only 1', 'Server-side only 1', 'Client and server 2 (folded)', 'Unknown environment 1']);
});

test('resource packs offer only Source; a saved Environment choice shows them ungrouped', async () => {
  const packs = [mod('a.zip', 'Faithful', 'modrinth', null), mod('b.zip', 'Mine', 'local', null)].map((p) => ({ ...p, file: `resourcepacks/${p.fileName}`, env: undefined }));
  const l = await openList({ items: packs, type: 'resourcepack', settings: { contentGroupBy: 'environment' } });
  assert.deepEqual(l.groupBy().childNodes.map((o) => o.textContent), ['No grouping', 'Source']);
  assert.equal(l.groupBy().value, 'none');
  assert.deepEqual(l.heads(), []);
  await l.pick('source');
  assert.deepEqual(l.heads(), ['Modrinth 1', 'Local file 1']);
});

test('linked modpack: the layers stay, grouping happens inside each, and locked groups have no checkbox', async () => {
  const items = [
    mod('mine.jar', 'Mine', 'modrinth', 'client'),
    mod('pa.jar', 'Pack A', 'curseforge', 'both', { layer: 'pack', fromPack: true }),
    mod('pb.jar', 'Pack B', 'curseforge', 'client', { layer: 'pack', fromPack: true }),
  ];
  const l = await openList({ items, inst: { id: 'i1', name: 'P', linked: true, pack: { name: 'Big Pack' } }, settings: { contentGroupBy: 'environment' } });
  const labels = l.page.all('.group-row, .cgroup').map((g) => (g.classList.contains('cgroup') ? `  ${g.querySelector('.cg-label').textContent}` : g.querySelector('.g-label').childNodes[0].textContent));
  assert.deepEqual(labels, ['Added by you', '  Client-side only', 'From Big Pack', '  Client-side only', '  Client and server']);
  const packHeads = l.page.all('.cgroup').slice(1);
  assert.ok(packHeads.every((g) => !g.querySelector('input')), 'pack files are never bulk-selected');
  await l.page.all('.cgroup')[2].querySelector('.cg-toggle').click();
  assert.deepEqual(l.saved.at(-1), { contentGroupsCollapsed: ['environment:pack:both'] }, 'folding is per layer');
});
