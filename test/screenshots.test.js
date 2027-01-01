'use strict';
// The Screenshots page: collecting, the path checks, thumbnails in the cache (core/screenshots.js), and the page itself on a fake page.
// Every file here is made in a temp folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeCtx } = require('./helpers');
const { Instances } = require('../src/core/instances');
const { Screenshots, isShotName, takenAt } = require('../src/core/screenshots');
const { openPage } = require('./fakedom');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

async function core(names = ['Alpha', 'Beta']) {
  const ctx = await makeCtx();
  const instances = new Instances(ctx);
  const ids = [];
  for (const name of names) ids.push((await instances.create({ name, mcVersion: '1.21.1' })).id);
  const used = []; // what reached Electron's side
  const tools = {
    shrink: (buf) => { used.push(['shrink', buf.length]); return Buffer.from('small'); },
    copy: (f) => used.push(['copy', f]), reveal: (f) => used.push(['reveal', f]),
    trash: async (f) => { used.push(['trash', f]); fs.rmSync(f); },
  };
  const shots = new Screenshots(ctx, instances, tools);
  const dir = (id) => path.join(instances.gameDir(id), 'screenshots');
  const put = (id, name, data = PNG, mtime = null) => {
    fs.mkdirSync(dir(id), { recursive: true });
    fs.writeFileSync(path.join(dir(id), name), data);
    if (mtime) fs.utimesSync(path.join(dir(id), name), mtime, mtime);
  };
  return { ctx, instances, ids, used, tools, shots, dir, put };
}

/** Makes a link, or returns false where Windows doesn't allow it (file links need developer mode; folder junctions always work). */
function link(target, at, type) {
  try { fs.symlinkSync(target, at, type); return true; } catch (e) { if (e.code === 'EPERM') return false; throw e; }
}

test('screenshots: collected from every instance, newest first, only pictures, missing folders passed over', async () => {
  const { shots, ids: [a, b], put, dir } = await core(['Alpha', 'Beta', 'No folder']);
  put(a, '2026-11-02_10.00.00.png');
  put(a, '2027-01-01_09.30.00_1.png');
  put(a, 'notes.txt');
  put(a, 'old.PNG', PNG, new Date(2026, 5, 1));
  put(b, '2026-12-24_18.00.00.jpg', JPG);
  put(b, 'mod.jpeg', JPG, new Date(2026, 11, 30));
  fs.mkdirSync(path.join(dir(b), 'folder.png'));
  const r = await shots.list();
  assert.deepEqual(r.shots.map((s) => [s.instanceName, s.file]), [
    ['Alpha', '2027-01-01_09.30.00_1.png'], ['Beta', 'mod.jpeg'], ['Beta', '2026-12-24_18.00.00.jpg'], ['Alpha', '2026-11-02_10.00.00.png'], ['Alpha', 'old.PNG'],
  ]);
  assert.deepEqual(r.skipped, []);
  assert.ok(!/minecraft|[\\/]/i.test(JSON.stringify(r)), 'no paths are sent to the page');
  assert.deepEqual(await (await core([])).shots.list(), { shots: [], skipped: [] });
});

test('screenshots: the time comes from the name Minecraft gives, else from the file', () => {
  assert.equal(takenAt('2027-01-31_18.05.09.png', 5), new Date(2027, 0, 31, 18, 5, 9).getTime());
  assert.equal(takenAt('2027-02-31_18.05.09.png', 5), 5, 'no such day');
  assert.equal(takenAt('castle.png', 1234.6), 1235);
});

test('screenshots: only plain picture names are accepted', () => {
  for (const ok of ['a.png', 'My base (2).JPG', 'x..y.jpeg', 'æøå.png']) assert.ok(isShotName(ok), ok);
  for (const bad of ['', '..', '../a.png', '..\\a.png', 'sub/a.png', 'C:\\a.png', 'C:a.png', '/a.png', 'a.txt:b.png', 'a.png\0.png', 'a.png.', 'a.png ', 'a.exe', null, 7, ['a.png'], {}]) assert.ok(!isShotName(bad), String(bad));
});

test('screenshots: nothing outside the folder is read, copied, shown or deleted', async () => {
  const { shots, ids: [a, b], put, used, instances } = await core();
  put(a, 'mine.png');
  put(b, 'theirs.png');
  const secret = path.join(instances.gameDir(a), 'secret.png');
  fs.writeFileSync(secret, PNG);
  const tries = [
    [a, '../secret.png'], [a, '..\\secret.png'], [a, secret], [a, `../../../${b}/minecraft/screenshots/theirs.png`], [a, '..'], [a, 'x/../mine.png'], [a, undefined],
    ['..', 'mine.png'], ['.', 'mine.png'], [`../instances/${a}`, 'mine.png'], [`${a}/minecraft/..`, 'mine.png'], ['', 'mine.png'], [null, 'mine.png'], [[a], 'mine.png'],
  ];
  for (const [id, name] of tries) {
    for (const act of ['picture', 'thumbnail', 'copy', 'reveal', 'trash']) await assert.rejects(shots[act](id, name), { code: 'SHOT_REFUSED' }, `${act} ${id} ${name}`);
  }
  await assert.rejects(shots.trash(a, 'theirs.png'), /isn't there any more.*Open the Screenshots page again/);
  await assert.rejects(shots.copy('no-such-instance', 'mine.png'), /isn't there any more/);
  assert.deepEqual(used, [], 'nothing reached the clipboard, Explorer or the Recycle Bin');
  assert.ok(fs.existsSync(secret));
});

test('screenshots: links that lead out of the folder are refused, and a linked folder is left alone and named', async (t) => {
  const { shots, ids: [a, b], put, used, instances, dir, ctx } = await core();
  const outside = path.join(ctx.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'private.png'), PNG);
  put(a, 'real.png');
  // A folder link (junction) inside the screenshots folder, one even named like a picture.
  assert.ok(link(outside, path.join(dir(a), 'album.png'), 'junction'));
  // The whole screenshots folder is a link, out of the instance or to another folder of it.
  assert.ok(link(outside, dir(b), 'junction'));
  const check = async (id, name) => { for (const act of ['picture', 'thumbnail', 'copy', 'reveal', 'trash']) await assert.rejects(shots[act](id, name), { code: 'SHOT_REFUSED' }, `${act} ${name}`); };
  await check(a, 'album.png');
  await check(b, 'private.png');
  const r = await shots.list();
  assert.deepEqual(r.shots.map((s) => s.file), ['real.png']);
  assert.deepEqual(r.skipped, [{ instanceId: b, instanceName: 'Beta', why: 'link' }]);
  fs.rmdirSync(dir(b));
  assert.ok(link(path.join(instances.gameDir(b), 'mods'), dir(b), 'junction'));
  await check(b, 'x.png');
  if (link(path.join(outside, 'private.png'), path.join(dir(a), 'linked.png'), 'file')) {
    await check(a, 'linked.png');
    assert.deepEqual((await shots.list()).shots.map((s) => s.file), ['real.png']);
  } else t.diagnostic('file links are not allowed for this Windows user: only folder links were checked');
  assert.deepEqual(used, []);
  assert.ok(fs.existsSync(path.join(outside, 'private.png')));
});

test('screenshots: a thumbnail is made once, kept in the cache, made again for a changed picture, and cleaned up', async () => {
  const { shots, ids: [a], put, used, dir, ctx } = await core();
  const cache = path.join(ctx.paths.cache, 'screenshots');
  put(a, 'one.png');
  const [x, y] = await Promise.all([shots.thumbnail(a, 'one.png'), shots.thumbnail(a, 'one.png')]);
  assert.equal(String(x), 'small');
  assert.equal(String(y), 'small');
  await shots.thumbnail(a, 'one.png');
  assert.equal(used.length, 1, 'shrunk once');
  const first = fs.readdirSync(cache);
  assert.equal(first.length, 1);
  assert.equal(`${(await shots.list()).shots[0].version}.jpg`, first[0], 'the page\'s address changes with the picture');
  put(a, 'one.png', Buffer.concat([PNG, PNG]));
  await shots.thumbnail(a, 'one.png');
  assert.equal(used.length, 2);
  await shots.list();
  assert.equal(fs.readdirSync(cache).length, 1, 'the old one is gone');
  assert.notEqual(fs.readdirSync(cache)[0], first[0]);
  // Not really a picture: never handed to the image code.
  put(a, 'fake.png', Buffer.from('<script>'));
  await assert.rejects(shots.thumbnail(a, 'fake.png'), /isn't a picture/);
  assert.equal(used.length, 2);
  // Many at once: each is made, one at a time.
  for (let i = 0; i < 30; i++) put(a, `n${i}.png`, Buffer.concat([PNG, Buffer.from([i])]));
  assert.equal((await Promise.all(Array.from({ length: 30 }, (_, i) => shots.thumbnail(a, `n${i}.png`)))).filter(Boolean).length, 30);
  assert.ok(fs.existsSync(path.join(dir(a), 'one.png')));
});

test('screenshots: delete uses the Recycle Bin only; when that fails the file stays', async () => {
  const { shots, ids: [a], put, used, tools, dir, ctx } = await core();
  put(a, 'one.png');
  await shots.thumbnail(a, 'one.png');
  tools.trash = async () => { throw new Error('0x80270035'); };
  await assert.rejects(shots.trash(a, 'one.png'), (e) => /couldn't be moved to the Recycle Bin, so it was left where it is\..*try again/.test(e.message) && !/0x/.test(e.message));
  assert.ok(fs.existsSync(path.join(dir(a), 'one.png')));
  tools.trash = async (f) => { used.push(['trash', f]); fs.rmSync(f); };
  await shots.trash(a, 'one.png');
  assert.deepEqual(used.at(-1), ['trash', fs.realpathSync.native(dir(a)) + path.sep + 'one.png']);
  assert.deepEqual(fs.readdirSync(path.join(ctx.paths.cache, 'screenshots')), []);
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(main, /trash: \(file\) => shell\.trashItem\(file\)/);
});

test('screenshots: page settings keep to what the page knows', async () => {
  const ctx = await makeCtx();
  await ctx.settings.update({ screenshotGroupBy: 'colour', screenshotSort: 5, screenshotGroupsCollapsed: ['month:2027-01', 'month:2027-01', 7] });
  assert.equal(ctx.settings.get('screenshotGroupBy'), 'month');
  assert.equal(ctx.settings.get('screenshotSort'), 'newest');
  assert.deepEqual(ctx.settings.get('screenshotGroupsCollapsed'), ['month:2027-01']);
});

// ---- the page --------------------------------------------------------------------------------------
const shot = (instanceName, file, taken) => ({ instanceId: instanceName.toLowerCase(), instanceName, file, taken: taken.getTime(), size: 1, version: `${instanceName}-${file}` });
const LIST = [
  shot('Beta', 'new.png', new Date(2027, 0, 1, 12)), shot('Alpha', 'castle.png', new Date(2026, 11, 31, 23, 59)),
  shot('Beta', 'farm #1.png', new Date(2026, 11, 2)), shot('Alpha', 'old.png', new Date(2025, 11, 2)),
];

async function shotsPage(list = LIST, settings = {}, skipped = []) {
  const asked = [];
  const data = { shots: list, skipped };
  const keys = [];
  const state = { view: 'screenshots', settings: { ...settings }, running: new Map(), logListeners: new Map() };
  let seen;
  class IntersectionObserver { constructor(f) { this.f = f; this.els = new Set(); seen = this; } observe(e) { this.els.add(e); } unobserve(e) { this.els.delete(e); } disconnect() { this.els.clear(); } }
  const page = openPage(['helpers.js', 'dialogs.js', 'activity.js', 'library.js', 'browse.js', 'screenshots.js'], {
    call: async (channel, ...args) => {
      if (channel === 'shots:list') return structuredClone(data);
      asked.push([channel, ...args]);
      return null;
    },
    globals: { state, stale: () => false, IntersectionObserver, matchMedia: () => ({ matches: false }), go() {}, libraryGroups() {} },
  });
  page.run('window.addEventListener = (t, f) => { window.keys = f; }; window.removeEventListener = () => { window.keys = null; };');
  await page.run('renderScreenshots({}, 1)');
  const key = (k) => { keys.push(k); page.run('window').keys?.({ key: k, preventDefault() {}, stopPropagation() {} }); };
  const sections = () => page.all('.lib-group').map((g) => [g.querySelector('.cg-label').textContent, g.querySelector('.count').textContent, ...g.querySelectorAll('.shot-open').map((c) => c.title)]);
  const choose = (i, value) => page.all('select')[i].fire('change', { target: { value } });
  return { page, data, asked, sections, choose, key, state, scrollTo: (els) => seen.f(els.map((target) => ({ target, isIntersecting: true })), seen), watcher: () => seen };
}

test('screenshots page: by month or by instance, either order, folded groups with a count', async () => {
  const { page, sections, choose, asked, state } = await shotsPage();
  assert.deepEqual(sections(), [['January 2027', '1', 'new.png'], ['December 2026', '2', 'castle.png', 'farm #1.png'], ['December 2025', '1', 'old.png']]);
  assert.deepEqual(page.all('.shot-inst').map((e) => e.textContent), ['Beta', 'Alpha', 'Beta', 'Alpha']);
  await choose(1, 'oldest');
  assert.deepEqual(sections().map((s) => s[0]), ['December 2025', 'December 2026', 'January 2027']);
  assert.deepEqual(sections()[1].slice(2), ['farm #1.png', 'castle.png']);
  await choose(0, 'instance');
  assert.deepEqual(sections(), [['Alpha', '2', 'old.png', 'castle.png'], ['Beta', '2', 'farm #1.png', 'new.png']]);
  await page.all('.cg-toggle')[0].click();
  assert.deepEqual(sections(), [['Alpha', '2'], ['Beta', '2', 'farm #1.png', 'new.png']]);
  assert.deepEqual([...state.settings.screenshotGroupsCollapsed], ['instance:alpha']);
  assert.deepEqual(asked.map((a) => JSON.stringify(a[1])), ['{"screenshotSort":"oldest"}', '{"screenshotGroupBy":"instance"}', '{"screenshotGroupsCollapsed":["instance:alpha"]}']);
  // Searching by instance or file name opens the groups with a match.
  const box = page.all('#shot-search')[0];
  const type = (v) => box.fire('input', { target: { value: v } });
  await type('alpha CAST');
  assert.deepEqual(sections(), [['Alpha', '1', 'castle.png']]);
  await type('nothing like it');
  assert.match(page.all('.empty')[0].textContent, /No screenshot matches that/);
  await type('');
  assert.deepEqual(sections()[0], ['Alpha', '2']);
});

test('screenshots page: pictures load only when scrolled into view, as thumbnails', async () => {
  const { page, scrollTo, watcher } = await shotsPage();
  assert.equal(page.all('img').length, 0);
  assert.equal(watcher().els.size, 4);
  scrollTo([page.all('.shot')[2]]);
  await page.settle();
  assert.deepEqual(page.all('img').map((i) => i.attrs.src), ['junction-icon://screenshots/beta/thumb/farm%20%231.png?v=Beta-farm #1.png']);
});

test('screenshots page: empty and skipped folders are explained', async () => {
  const empty = await shotsPage([]);
  assert.equal(empty.page.all('.empty')[0].children.map((c) => c.textContent).join(' '), 'No screenshots yet. Press F2 in Minecraft to take one.');
  assert.equal(empty.page.all('.toolbar').length, 0);
  const { page } = await shotsPage(LIST, {}, [{ instanceId: 'x', instanceName: 'X', why: 'link' }, { instanceId: 'y', instanceName: 'Y', why: 'unreadable' }]);
  const text = page.all('.notice')[0].textContent;
  assert.match(text, /couldn't read the screenshots folder of Y\. Close programs/);
  assert.match(text, /folder of X is a link/);
});

test('screenshots page: the large view steps with the arrows, asks before deleting, and Esc closes it', async () => {
  const { page, key, asked, sections } = await shotsPage();
  const big = () => page.all('.lightbox img')[0]?.attrs.src.replace(/\?.*/, '');
  page.all('.shot-open')[1].click();
  assert.equal(big(), 'junction-icon://screenshots/alpha/full/castle.png');
  key('ArrowRight');
  assert.match(big(), /farm/);
  key('ArrowLeft'); key('ArrowLeft'); key('ArrowLeft');
  assert.match(big(), /old/, 'goes round');
  key('ArrowRight');
  await page.button('Copy image').click();
  await page.button('Show in folder').click();
  assert.deepEqual(asked, [['shots:copy', 'beta', 'new.png'], ['shots:show', 'beta', 'new.png']]);
  // Cancel keeps it; the arrows do nothing while the question is open.
  let wait = page.button('Delete').click();
  key('ArrowRight');
  assert.match(big(), /new/);
  await page.button('Cancel').click();
  await wait;
  assert.equal(asked.length, 2);
  wait = page.button('Delete').click();
  await page.all('.modal .danger')[0].click();
  await wait;
  assert.deepEqual(asked[2], ['shots:delete', 'beta', 'new.png']);
  assert.match(big(), /castle/, 'the next one is shown');
  assert.equal(sections()[0][0], 'December 2026');
  key('Escape');
  assert.equal(page.all('.lightbox').length, 0);
});

test('screenshots page: new pictures appear when a game closes, not when one starts', async () => {
  const { page, data, sections } = await shotsPage();
  data.shots = [shot('Beta', 'fresh.png', new Date(2027, 0, 2)), ...LIST];
  page.emit('inst:state', { id: 'beta', state: 'running' });
  await page.settle();
  assert.equal(sections()[0][1], '1');
  page.emit('inst:state', { id: 'beta', state: null });
  await page.settle();
  assert.deepEqual(sections()[0], ['January 2027', '2', 'fresh.png', 'new.png']);
  page.all('.shot-open')[1].click(); // a card from before the refresh still opens its own picture
  assert.match(page.all('.lightbox img')[0].attrs.src, /new\.png/);
});

test('screenshots: the page needs no looser security rules', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /img-src 'self' https: data: junction-icon: junction-skin: junction-bg:; /);
  assert.match(html, /connect-src 'none'; object-src 'none'/);
});
