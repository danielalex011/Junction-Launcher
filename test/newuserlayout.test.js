'use strict';
// The layout a new person meets: the first visit to Home, the instance page's tabs, the ⋯ menu and the folded Advanced parts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openPage } = require('./fakedom');
const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', f), 'utf8');

test('first visit: three steps, and every way to start goes somewhere', async () => {
  const went = [];
  const page = openPage(['helpers.js', 'home.js'], {
    call: async () => ({ accounts: [] }),
    globals: { state: { settings: { showNews: false }, running: new Map(), view: 'home' }, localStorage: { getItem: () => null, setItem() {} },
      go: (...a) => went.push(['go', ...a]), newInstanceDialog: (p) => went.push(['new', p.loader]), importFromLaunchers: () => went.push(['import']), startTour: () => went.push(['tour']), microsoftLogin: () => went.push(['login']) },
  });
  page.run("drawHome({ empty: true, recent: [], updates: [], popular: [], summary: {} })");
  await page.settle();
  const text = page.document.querySelector('#view').textContent;
  assert.match(text, /Welcome to Junction.*Sign in.*Choose what to play.*Press Play/);
  for (const b of ['Sign in', 'A modpack', 'Plain Minecraft', 'Your own mods', 'I already play', 'Take a quick tour']) await page.button(b).click();
  assert.deepEqual(JSON.parse(JSON.stringify(went)), [['login'], ['go', 'browse', { type: 'modpack' }], ['new', 'vanilla'], ['new', 'fabric'], ['import'], ['tour']]);
});

async function instancePage(loader, tab) {
  const page = openPage(['helpers.js', 'instance.js'], {
    call: async (ch) => ({ 'inst:get': { id: 'i1', name: 'Mine', mcVersion: '1.21.1', loader, playtimeMs: 0 }, 'content:counts': { mod: 3, resourcepack: 2, shader: 0 } })[ch] ?? [],
    globals: { state: { view: 'instance', params: { id: 'i1' }, running: new Map(), logListeners: new Map() }, go() {}, stale: () => false, playButton: () => null, loading: () => null, TYPES: { mod: 'Mods', resourcepack: 'Resource packs', shader: 'Shaders' }, shownKind: [] },
  });
  page.document.getElementById = () => null;
  page.run('globalThis.renderContentTab = async (_i, kind) => { shownKind.push(kind); }');
  await page.run(`renderInstance({ id: 'i1'${tab ? `, tab: '${tab}'` : ''} }, 1)`);
  return { page, kind: page.run('shownKind[0]'), tabs: page.all('.tabs button').map((b) => b.textContent), on: page.all('.tabs .on').map((b) => b.textContent), subs: page.all('.subtabs button').map((b) => b.textContent), subOn: page.all('.subtabs .on').map((b) => b.textContent) };
}

test('a normal instance has the same tabs as a modpack, and links to one kind of content still work', async () => {
  const a = await instancePage({ type: 'fabric', version: '0.16.5' });
  assert.deepEqual(a.tabs, ['Content', 'Worlds', 'Logs', 'Settings']); assert.deepEqual(a.on, ['Content']);
  assert.deepEqual(a.subs, ['Mods3', 'Resource packs2', 'Shaders0']); assert.equal(a.kind, 'mod');
  const b = await instancePage({ type: 'fabric', version: '0.16.5' }, 'shader');
  assert.deepEqual(b.on, ['Content']); assert.deepEqual(b.subOn, ['Shaders0']); assert.equal(b.kind, 'shader');
});

test('plain Minecraft says why there is no Mods list and where to change it', async () => {
  const p = await instancePage({ type: 'vanilla' });
  assert.deepEqual(p.subs, ['Resource packs2', 'Shaders0']); assert.equal(p.kind, 'resourcepack');
  const text = p.page.document.querySelector('#view').textContent;
  assert.match(text, /can't run mods.*Open settings/);
  assert.match(text, /Never played/); assert.doesNotMatch(text, /last never/);
});

test('the instance menu ends with Delete, on its own, and keeps every entry', () => {
  const page = openPage(['helpers.js', 'instance.js'], { call: async () => null, globals: { state: { running: new Map(), logListeners: new Map() } } });
  const labels = JSON.parse(page.run("JSON.stringify(instanceMenuItems({ id: 'i', loader: { type: 'fabric' }, linked: true, pack: {} }).map((x) => (x === '-' ? '-' : x.label)))"));
  assert.deepEqual(labels.slice(-2), ['-', 'Delete instance']);
  for (const l of ['Rename…', 'Change picture…', 'Move to group…', 'Switch modpack version…', 'Repair modpack', 'Modpack settings', 'Add mods from a template…', 'Check that the mods fit together…', 'Copy worlds and settings from…', 'Open mods folder', 'Duplicate', 'Save as template…', 'Export as Modrinth pack (.mrpack)', 'Export as CurseForge pack (.zip)']) assert.equal(labels.filter((x) => x === l).length, 1, l);
});

test('a folded loader version opens when the loader cannot be used, so the reason is seen', () => {
  const d = src('dialogs.js');
  assert.equal((d.match(/loaderVerBox\.open = true/g) || []).length, 2);
});
