'use strict';
// Instance groups: the name kept on each instance, and the Library's sections and windows on a fake page.
const test = require('node:test');
const assert = require('node:assert');
const { makeCtx } = require('./helpers');
const { Instances } = require('../src/core/instances');
const { openPage } = require('./fakedom');

async function core(names) {
  const ctx = await makeCtx();
  const instances = new Instances(ctx);
  const id = {};
  for (const n of names) id[n] = (await instances.create({ name: n, mcVersion: '1.21.1' })).id;
  const groups = async () => Object.fromEntries((await instances.list()).map((i) => [i.name, i.group || null]));
  return { ctx, instances, id, groups };
}

test('groups: make, rename, change members, join by name (ignoring case), and remove without touching the instances', async () => {
  const { instances, id, groups } = await core(['A', 'B', 'C', 'D']);
  assert.deepEqual(await instances.saveGroup({ name: '  With   friends ', ids: [id.A, id.B] }), { name: 'With friends' });
  assert.deepEqual(await groups(), { A: 'With friends', B: 'With friends', C: null, D: null });
  // Renamed, B leaves and C comes in.
  await instances.saveGroup({ name: 'Friends', from: 'With friends', ids: [id.A, id.C] });
  assert.deepEqual(await groups(), { A: 'Friends', B: null, C: 'Friends', D: null });
  await instances.saveGroup({ name: 'FRIENDS', from: 'Friends', ids: [id.A, id.C] });
  assert.equal((await groups()).A, 'FRIENDS', 'only the capitals change');
  assert.deepEqual(await instances.setGroup(id.D, 'friends'), { name: 'FRIENDS' }, 'joins the group that is there');
  await instances.saveGroup({ name: 'Solo', ids: [id.B] });
  await instances.saveGroup({ name: 'solo', from: 'FRIENDS', ids: [id.A] }); // renamed to another group: they become one
  assert.deepEqual(await groups(), { A: 'Solo', B: 'Solo', C: null, D: null });
  assert.deepEqual(await instances.setGroup(id.A, '  '), { name: null });
  await instances.removeGroup('SOLO');
  assert.deepEqual(await groups(), { A: null, B: null, C: null, D: null });
  await assert.rejects(instances.saveGroup({ name: ' ', ids: [id.A] }), /Type a name for the group first/);
  assert.equal((await instances.setGroup(id.A, 'x'.repeat(90))).name.length, 40);
});

test('groups: a copy of an instance is in the same group, and folded groups are kept in settings', async () => {
  const { ctx, instances, id } = await core(['A']);
  await instances.setGroup(id.A, 'Testing');
  assert.equal((await instances.duplicate(id.A)).group, 'Testing');
  await ctx.settings.update({ libraryGroupsCollapsed: ['testing', '', 'testing', 5, 'y'.repeat(100)] });
  assert.deepEqual(ctx.settings.get('libraryGroupsCollapsed'), ['testing', '']);
  await ctx.settings.update({ libraryGroupsCollapsed: 'nonsense' });
  assert.deepEqual(ctx.settings.get('libraryGroupsCollapsed'), []);
});

// ---- the Library ---------------------------------------------------------------------------------
const inst = (name, group = null) => ({ id: name.toLowerCase().replace(/\W/g, '-'), name, group, mcVersion: '1.21.1', loader: { type: 'vanilla' }, created: 1 });

async function library(list, settings = {}) {
  const asked = [];
  const state = { view: 'library', settings: { ...settings }, running: new Map() };
  const handlers = {
    'inst:list': () => list, 'home:badges': () => ({}), 'inst:addedCounts': () => ({}), 'settings:set': () => ({}),
    'group:save': (g) => ({ name: g.name.trim() }), 'group:set': (_id, name) => ({ name: name || null }), 'group:remove': () => null,
  };
  let page;
  const went = [];
  const globals = {
    state, stale: () => false, went, updateBadge: () => null, matchMedia: () => ({ matches: false }), activityUi: {},
    playButton: () => null, instanceContextMenu() {}, go: async (v) => { went.push(v); await page.run('renderLibrary({}, 1)'); },
  };
  page = openPage(['helpers.js', 'dialogs.js', 'groups.js', 'library.js'], {
    call: async (channel, ...args) => { if (!handlers[channel]) throw new Error(`The page asked for ${channel}`); if (/^group|^settings/.test(channel)) asked.push([channel, ...args]); return JSON.parse(JSON.stringify(handlers[channel](...args) ?? null)); },
    globals,
  });
  await page.run('renderLibrary({}, 1)');
  await page.settle();
  const sections = () => page.all('.lib-group').map((g) => [g.querySelector('.cg-label').textContent, g.querySelector('.count').textContent, ...g.querySelectorAll('.c-name').map((c) => c.textContent)]);
  const plain = (v) => JSON.parse(JSON.stringify(v)); // objects from the page belong to another realm
  return { page, state, went, sections, asked: () => plain(asked), row: (name) => page.all('.pick-row').find((r) => r.textContent.includes(name)) };
}

test('Library: one plain grid without groups; sections by name with "No group" last when there are some', async () => {
  const none = await library([inst('Alpha'), inst('Beta')]);
  assert.deepEqual(none.sections(), []);
  assert.deepEqual(none.page.all('.c-name').map((c) => c.textContent), ['Alpha', 'Beta']);
  const l = await library([inst('Alpha'), inst('Beta', 'Pack 10'), inst('Gamma', 'pack 2'), inst('Delta', 'Pack 2')]);
  assert.deepEqual(l.sections(), [['pack 2', '2', 'Gamma', 'Delta'], ['Pack 10', '1', 'Beta'], ['No group', '1', 'Alpha']]);
});

test('Library: folding hides a group and is remembered; a running instance inside still shows a dot', async () => {
  const l = await library([inst('Alpha', 'Packs'), inst('Beta')], { libraryGroupsCollapsed: ['deleted group'] });
  l.state.running.set('alpha', 'running');
  await l.page.all('.cg-toggle')[0].click();
  assert.deepEqual(l.sections(), [['Packs', '1'], ['No group', '1', 'Beta']]);
  assert.deepEqual(l.asked(), [['settings:set', { libraryGroupsCollapsed: ['packs'] }]], 'groups that are gone are forgotten');
  assert.equal(l.page.all('.lib-group-head .state-dot').length, 1);
  const again = await library([inst('Alpha', 'Packs'), inst('Beta')], l.state.settings);
  assert.deepEqual(again.sections()[0], ['Packs', '1']);
});

test('New group and Edit group: a name and ticked instances, with a search; both are required', async () => {
  const l = await library([inst('Alpha'), inst('Beta', 'Old'), inst('Gamma')]);
  await l.page.button('New group').click();
  await l.page.settle();
  await l.page.button('Create group').click();
  assert.match(l.page.document.querySelector('#toasts').textContent, /Type a name for the group first/);
  const [name] = l.page.all('.modal input');
  name.value = 'Mine';
  await l.page.button('Create group').click();
  assert.match(l.page.document.querySelector('#toasts').textContent, /Tick at least one instance/);
  assert.match(l.row('Beta').textContent, /now in Old/);
  const search = l.page.all('.modal input').find((i) => i.attrs.type === 'search');
  search.value = 'bet';
  await search.fire('input');
  assert.deepEqual([l.row('Alpha'), Boolean(l.row('Beta'))], [undefined, true]);
  const box = l.row('Beta').querySelector('input');
  box.checked = true;
  await box.fire('change');
  await l.page.button('Create group').click();
  assert.deepEqual(l.asked(), [['group:save', { name: 'Mine', from: null, ids: ['beta'] }]]);
  assert.deepEqual([l.went, l.page.all('.modal').length], [['library'], 0]);

  await l.page.run("groupDialog('Old')");
  assert.equal(l.page.all('.modal input')[0].value, 'Old');
  assert.equal(l.row('Beta').querySelector('input').checked, true);
  await l.page.button('Save').click();
  assert.deepEqual(l.asked().at(-1), ['group:save', { name: 'Old', from: 'Old', ids: ['beta'] }]);
});

test('Move to group… picks a group, and picking it again means none; Remove group asks first', async () => {
  const l = await library([inst('Alpha'), inst('Beta', 'Packs')]);
  await l.page.run("moveToGroupDialog({ id: 'alpha', name: 'Alpha' })");
  await l.page.all('.modal .chip')[0].click();
  await l.page.button('Save').click();
  await l.page.run("moveToGroupDialog({ id: 'beta', name: 'Beta' })");
  assert.equal(l.page.all('.modal .chip')[0].classList.contains('on'), true);
  await l.page.all('.modal .chip')[0].click();
  await l.page.button('Save').click();
  assert.deepEqual(l.asked(), [['group:set', 'alpha', 'Packs'], ['group:set', 'beta', '']]);

  await l.page.all('.lib-group-head')[0].fire('contextmenu', { clientX: 5, clientY: 5 }); // the same menu as the … button
  const remove = l.page.button('Remove group').click();
  await l.page.settle();
  assert.match(l.page.text(), /Nothing is deleted/);
  assert.equal(l.asked().length, 2, 'not yet');
  await l.page.button('Remove group').click();
  await remove;
  await l.page.settle();
  assert.deepEqual(l.asked().at(-1), ['group:remove', 'Packs']);
});

test('Library: search looks at name, loader, version, pack and group; it opens folded groups and keeps its text', async () => {
  const list = [inst('Alpha', 'Packs'), { ...inst('Beta'), pack: { name: 'Lantern', source: 'modrinth' } }, { ...inst('Gamma', 'Packs'), mcVersion: '26.1.2' }];
  const l = await library(list, { libraryGroupsCollapsed: ['packs'] });
  const search = async (q) => { const b = l.page.document.querySelector('#lib-search'); b.value = q; await b.fire('input'); };
  await search('packs 1.21');
  assert.deepEqual(l.sections(), [['Packs', '1', 'Alpha']]);
  assert.equal(l.page.all('.cg-toggle')[0].disabled, true);
  assert.match(l.page.document.querySelector('.toolbar').textContent, /1 of 3/);
  await search('LANTERN');
  assert.deepEqual(l.sections(), [['No group', '1', 'Beta']]);
  await search('nothing like this');
  assert.match(l.page.document.querySelector('#view').textContent, /No instance matches that/);
  await search('gam');
  await l.page.run('renderLibrary({}, 1)'); // the page redraws by itself, for example when a game stops
  assert.equal(l.page.document.querySelector('#lib-search').value, 'gam');
  assert.deepEqual(l.sections(), [['Packs', '1', 'Gamma']]);
  // Remove group speaks of all its instances, not only the ones found.
  await l.page.all('.lib-group-head')[0].fire('contextmenu', { clientX: 5, clientY: 5 });
  l.page.button('Remove group').click();
  await l.page.settle();
  assert.match(l.page.text(), /Its 2 instances move/);
  await l.page.button('Cancel').click();
  await search('');
  assert.deepEqual(l.sections(), [['Packs', '2'], ['No group', '1', 'Beta']], 'folded again');
  assert.deepEqual(l.asked(), [], 'searching saves nothing');
});

test('Library: sorting by name, version and playtime works inside groups and is remembered', async () => {
  const list = [{ ...inst('Pack 10', 'G'), playtimeMs: 60000, lastPlayed: 1 }, { ...inst('Pack 2', 'G'), mcVersion: '26.1.2' }, { ...inst('alpha'), mcVersion: '1.8.9' }, { ...inst('Zeta', 'G'), mcVersion: '1.9', playtimeMs: 7200000, lastPlayed: 1 }];
  const l = await library(list);
  const names = () => l.page.all('.c-name').map((c) => c.textContent);
  const pick = async (v) => { const s = l.page.all('select')[0]; s.value = v; await s.fire('change'); };
  assert.deepEqual(names(), ['Pack 10', 'Pack 2', 'Zeta', 'alpha'], 'last played: the order the list comes in');
  await pick('name');
  assert.deepEqual(names(), ['Pack 2', 'Pack 10', 'Zeta', 'alpha']);
  await pick('version');
  assert.deepEqual(names(), ['Pack 2', 'Pack 10', 'Zeta', 'alpha']);
  await pick('playtime');
  assert.deepEqual(names(), ['Zeta', 'Pack 10', 'Pack 2', 'alpha']);
  assert.match(l.page.all('.card')[0].textContent, /2 h 0 min played/);
  assert.deepEqual(l.asked().at(-1), ['settings:set', { librarySort: 'playtime' }]);
  assert.equal((await library(list, l.state.settings)).page.all('select')[0].value, 'playtime');
  await pick('played');
  assert.deepEqual(names(), ['Pack 10', 'Pack 2', 'Zeta', 'alpha']);
  const { ctx } = await core([]);
  await ctx.settings.update({ librarySort: 'colour' });
  assert.equal(ctx.settings.get('librarySort'), 'played');
});

test('Library: dragging a card to another group moves it; its own group does nothing; "No group" shows up while dragging', async () => {
  const l = await library([inst('Alpha', 'Packs'), inst('Beta', 'Other')]);
  const data = {};
  const dataTransfer = { setData: (k, v) => { data[k] = v; } };
  const card = (name) => l.page.all('.card').find((c) => c.textContent.includes(name));
  const group = (name) => l.page.all('.lib-group').find((g) => g.querySelector('.cg-label').textContent === name);
  assert.equal(group('No group'), undefined);
  await card('Alpha').fire('dragstart', { dataTransfer });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(data, { 'application/x-junction-instance': 'alpha' });
  await group('Packs').fire('dragover', { dataTransfer });
  assert.deepEqual([dataTransfer.dropEffect, group('Packs').classList.contains('drop-here')], ['none', false]);
  await group('Other').fire('dragover', { dataTransfer });
  assert.deepEqual([dataTransfer.dropEffect, group('Other').classList.contains('drop-here')], ['move', true]);
  await group('No group').fire('drop', { dataTransfer });
  assert.deepEqual(l.asked(), [['group:set', 'alpha', '']]);
  await card('Alpha').fire('dragstart', { dataTransfer });
  await group('Packs').fire('drop', { dataTransfer });
  await card('Alpha').fire('dragstart', { dataTransfer });
  await card('Alpha').fire('dragend');
  await group('Other').fire('drop', { dataTransfer }); // a file from outside, say: no card is being dragged
  assert.equal(l.asked().length, 1);
  await card('Alpha').fire('dragstart', { dataTransfer });
  await group('Other').fire('drop', { dataTransfer });
  assert.deepEqual(l.asked().at(-1), ['group:set', 'alpha', 'Other']);
  // Without groups there is nowhere to drag to.
  assert.equal((await library([inst('Alpha'), inst('Beta')])).page.all('.card')[0].getAttribute('draggable'), null);
});
