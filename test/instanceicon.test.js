'use strict';
// The instance icon editor: Junction's own pixel symbols, saving icon.png (symbol, your own picture, letter,
// the modpack's picture), recents, and the editor window itself (test/fakedom.js) on top of the real core.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Instances } = require('../src/core/instances');
const { Templates } = require('../src/core/content/templates');
const { ContentManager } = require('../src/core/content/manager');
const { createSources } = require('../src/core/sources');
const art = require('../src/core/iconart');
const { InstanceIcons, packIconOf, MAX_RECENTS } = require('../src/core/instanceicons');
const { decodePng } = require('../src/core/png');
const { openPage } = require('./fakedom');
const { makeCtx, tmpDir } = require('./helpers');

const PACK_ICON = 'https://cdn.modrinth.com/data/abc/icon.png';
const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const squarePng = (side, rgb = [10, 200, 30]) => {
  const px = Buffer.alloc(side * side * 4);
  for (let i = 0; i < side * side; i++) px.set([...rgb, 255], i * 4);
  return art.encodePng(side, side, px);
};

async function setup() {
  const ctx = await makeCtx([]);
  const instances = new Instances(ctx);
  const icons = new InstanceIcons(ctx, instances);
  return { ctx, instances, icons };
}

test('symbols: 30 drawings, 16 x 16, in the Pixel Icons palette, with the same ids as before, plus 12 background colours', () => {
  assert.equal(art.GRID, 16);
  assert.deepEqual(art.SYMBOLS.map((s) => s.id), ['grass', 'cobble', 'log', 'planks', 'bomb', 'ore', 'gem', 'ingot', 'sword', 'pickaxe', 'axe', 'shovel', 'shield', 'apple', 'heart', 'potion', 'torch', 'chest', 'skull', 'slime', 'pig', 'spider', 'ghost', 'mushroom', 'tree', 'fish', 'flame', 'key', 'star', 'house'], 'saved iconStyle choices keep working');
  for (const [ch, hex] of Object.entries(art.PALETTE)) assert.match(hex, /^#[0-9a-f]{6}$/, ch);
  assert.equal(art.OUTLINE, '#1b1420');
  for (const s of art.SYMBOLS) {
    assert.ok(s.name, `${s.id} has a name`);
    assert.equal(s.rows.length, art.GRID, `${s.id} has ${art.GRID} rows`);
    for (const row of s.rows) {
      assert.equal(row.length, art.GRID, `${s.id}: "${row}"`);
      for (const ch of row) assert.ok(art.known(ch), `${s.id} uses a colour outside the palette: "${ch}"`);
    }
    assert.ok(s.rows.join('').replace(/[.k]/g, '').length > 25, `${s.id} draws something`);
  }
  assert.equal(art.COLORS.length, 12);
  for (const c of art.COLORS) assert.match(c.hex, /^#[0-9a-f]{6}$/);
  assert.equal(new Set(art.COLORS.map((c) => c.id)).size, 12);
});

test('symbols: a 1px outline wraps every shape, the star is symmetric, and the tile adds a soft shadow', () => {
  for (const s of art.SYMBOLS) {
    const at = (x, y) => (x < 0 || y < 0 || x >= 16 || y >= 16 ? '.' : s.rows[y][x]);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
      const ch = at(x, y);
      if (ch === '.' || ch === 'k') continue;
      assert.ok([at(x - 1, y), at(x + 1, y), at(x, y - 1), at(x, y + 1)].every((n) => n !== '.'), `${s.id}: colour at ${x},${y} touches the background without an outline`);
    }
  }
  const star = art.symbolById('star').rows.map((r) => r.replace(/[^.]/g, '#'));
  assert.deepEqual(star, star.map((r) => [...r].reverse().join('')), 'the star is the same on both sides');
  const heart = art.resolveSymbol(art.symbolById('heart'));
  assert.equal(heart[0][0], null, 'empty pixels stay see-through');
  assert.ok(heart.flat().includes(art.OUTLINE));
  const fill = [];
  heart.forEach((row, y) => row.forEach((hex, x) => { if (hex && hex !== art.OUTLINE) fill.push([x, y, hex]); }));
  const [fx, fy, fhex] = fill[Math.floor(fill.length / 2)];
  const tipY = Math.max(...heart.map((row, y) => (row[7] ? y : -1)));

  const png = art.renderIcon({ symbol: 'heart', color: 'blue' }, 256);
  const img = decodePng(png, { maxSide: 1024 });
  assert.equal(img.width, 256);
  assert.equal(img.height, 256);
  const at = (x, y) => [...img.rgba.subarray((y * 256 + x) * 4, (y * 256 + x) * 4 + 3)];
  const bg = hexRgb(art.colorById('blue').hex);
  const mid = (i) => 24 + i * 13 + 6; // 13 px per drawing pixel, 24 px border
  assert.deepEqual(at(2, 2), bg, 'corner is the background');
  assert.deepEqual(at(mid(fx), mid(fy)), hexRgb(fhex), 'the exact colour from the palette');
  assert.deepEqual(at(mid(7), mid(tipY)), hexRgb(art.OUTLINE));
  const under = at(mid(7), mid(tipY + 1));
  assert.ok(under.every((v, i) => v < bg[i] - 10), 'below the tip of the heart the background is darker: the shadow');
  assert.ok(at(mid(7), 255).every((v, i) => v > under[i]), 'and it fades out');
  assert.throws(() => art.renderIcon({ symbol: 'nope', color: 'blue' }), /symbol/);
  assert.equal(art.cleanStyle({ symbol: 'heart', color: 'pink', extra: 1 }).extra, undefined);
  assert.equal(art.cleanStyle({ symbol: 'heart', color: '#fff' }), null);
  const cat = art.catalog();
  assert.equal(cat.symbols.length, art.SYMBOLS.length);
  const layer = decodePng(Buffer.from(cat.symbols[0].png.split(',')[1], 'base64'), { maxSide: 1024 });
  assert.equal(layer.rgba[3], 0, 'the editor gets see-through pictures to lay over a colour');
});

test('symbol icons drawn with older drawings are drawn again; pictures, letters and up-to-date ones are left alone', async () => {
  const { instances, icons } = await setup();
  const old = await instances.create({ name: 'Old', mcVersion: '1.21.1', autoIcon: true, iconStyle: { symbol: 'gem', color: 'teal' } });
  await instances.update(old.id, { iconArtVersion: undefined });
  fs.writeFileSync(path.join(instances.instDir(old.id), 'icon.png'), squarePng(16));
  const fresh = await instances.create({ name: 'Fresh', mcVersion: '1.21.1', autoIcon: true });
  const freshBytes = fs.readFileSync(await instances.iconFile(fresh.id));
  const mine = await instances.create({ name: 'Mine', mcVersion: '1.21.1' });
  await icons.setImage(mine.id, squarePng(24));
  assert.equal(await icons.refreshArt(), 1);
  const redrawn = await instances.get(old.id);
  assert.equal(redrawn.iconArtVersion, art.ART_VERSION);
  assert.ok(fs.readFileSync(await instances.iconFile(old.id)).equals(art.renderIcon({ symbol: 'gem', color: 'teal' }, 256)));
  assert.ok(fs.readFileSync(await instances.iconFile(fresh.id)).equals(freshBytes));
  assert.ok(fs.readFileSync(await instances.iconFile(mine.id)).equals(squarePng(24)), 'your own picture is not touched');
  assert.equal(await icons.refreshArt(), 0, 'only once');
});

test('icon editor core: a symbol is saved as icon.png and its choice kept in instance.json', async () => {
  const { instances, icons } = await setup();
  const inst = await instances.create({ name: 'Sky', mcVersion: '1.21.1' });
  const r = await icons.setSymbol(inst.id, { symbol: 'gem', color: 'teal' });
  assert.equal(r.icon, 'local:icon.png');
  assert.deepEqual(r.iconStyle, { symbol: 'gem', color: 'teal' });
  const stored = JSON.parse(fs.readFileSync(path.join(instances.instDir(inst.id), 'instance.json'), 'utf8'));
  assert.deepEqual(stored.iconStyle, { symbol: 'gem', color: 'teal' });
  const file = await instances.iconFile(inst.id);
  assert.equal(path.basename(file), 'icon.png');
  assert.equal(decodePng(fs.readFileSync(file)).width, 256);
  await assert.rejects(icons.setSymbol(inst.id, { symbol: 'gem', color: 'nope' }), /symbol and a colour/);
});

test('icon editor core: your own picture is checked before it is saved; the old style is dropped', async () => {
  const { instances, icons } = await setup();
  const inst = await instances.create({ name: 'Mine', mcVersion: '1.21.1' });
  await icons.setSymbol(inst.id, { symbol: 'tree', color: 'green' });
  const png = squarePng(64);
  const r = await icons.setImage(inst.id, `data:image/png;base64,${png.toString('base64')}`);
  assert.equal(r.icon, 'local:icon.png');
  assert.equal(r.iconStyle, null);
  assert.ok(fs.readFileSync(await instances.iconFile(inst.id)).equals(png));
  await assert.rejects(icons.setImage(inst.id, 'data:image/png;base64,AAAA'), /could not be opened.*save it again as PNG/);
  await assert.rejects(icons.setImage(inst.id, 'not a picture'), /could not be opened/);
  const wide = art.encodePng(40, 20, Buffer.alloc(40 * 20 * 4, 255));
  await assert.rejects(icons.setImage(inst.id, wide), /square/);
  await assert.rejects(icons.setImage(inst.id, Buffer.alloc(5 * 1024 * 1024 + 1)), /over 5 MB/);
});

test('icon editor core: reading a picture for the crop step: over 5 MB, not a picture, a real one', async () => {
  const { icons } = await setup();
  const dir = tmpDir();
  const big = path.join(dir, 'big.png');
  fs.writeFileSync(big, Buffer.concat([squarePng(8), Buffer.alloc(5 * 1024 * 1024)]));
  await assert.rejects(icons.readImage(big), /over 5 MB\. Pick a smaller one/);
  const txt = path.join(dir, 'notes.png');
  fs.writeFileSync(txt, 'hello there, I am not a picture');
  await assert.rejects(icons.readImage(txt), /PNG, JPG, WebP or GIF/);
  await assert.rejects(icons.readImage(path.join(dir, 'gone.png')), /could not be found/);
  const gif = path.join(dir, 'anim');
  fs.writeFileSync(gif, Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40)]));
  assert.equal((await icons.readImage(gif)).mime, 'image/gif');
  const ok = path.join(dir, 'ok.png');
  fs.writeFileSync(ok, squarePng(32));
  const r = await icons.readImage(ok);
  assert.equal(r.name, 'ok.png');
  assert.match(r.dataUrl, /^data:image\/png;base64,/);
});

test('icon editor core: modpack instances keep the pack picture to go back to; letter and reset', async () => {
  const { instances, icons } = await setup();
  const inst = await instances.create({ name: 'Pack', mcVersion: '1.21.1', icon: PACK_ICON, pack: { source: 'modrinth', projectId: 'abc', name: 'Pack' } });
  assert.equal(packIconOf(inst), PACK_ICON);
  const a = await icons.setSymbol(inst.id, { symbol: 'star', color: 'amber' });
  assert.equal(a.originalIcon, PACK_ICON);
  assert.equal(packIconOf(a), PACK_ICON);
  const b = await icons.setLetter(inst.id);
  assert.equal(b.icon, null);
  assert.equal(b.iconStyle, null);
  assert.equal(await instances.iconFile(inst.id), null);
  assert.equal(packIconOf(b), PACK_ICON, 'the letter still lets you go back');
  await icons.setSymbol(inst.id, { symbol: 'star', color: 'amber' });
  const c = await icons.resetToPack(inst.id);
  assert.equal(c.icon, PACK_ICON);
  assert.equal(c.iconStyle, null);
  assert.ok(!fs.existsSync(path.join(instances.instDir(inst.id), 'icon.png')));
  const plain = await instances.create({ name: 'Plain', mcVersion: '1.21.1' });
  await assert.rejects(icons.resetToPack(plain.id), /no modpack picture/);
});

test('icon editor core: recents keep the last 12, newest first, without repeats', async () => {
  const { ctx, instances, icons } = await setup();
  const inst = await instances.create({ name: 'R', mcVersion: '1.21.1' });
  await icons.setImage(inst.id, squarePng(16, [1, 2, 3]));
  for (let i = 0; i < MAX_RECENTS; i++) await icons.setSymbol(inst.id, { symbol: art.SYMBOLS[i].id, color: 'red' });
  await icons.setSymbol(inst.id, { symbol: art.SYMBOLS[3].id, color: 'red' }); // again: moves to the front
  const list = await icons.recents();
  assert.equal(list.length, MAX_RECENTS);
  assert.deepEqual(list[0], { kind: 'symbol', symbol: art.SYMBOLS[3].id, color: 'red' });
  assert.equal(list.filter((r) => r.symbol === art.SYMBOLS[3].id).length, 1);
  assert.ok(!list.some((r) => r.kind === 'image'), 'the oldest (the picture) fell off');
  assert.deepEqual(fs.readdirSync(path.join(ctx.paths.root, 'icon-recents')), ['recents.json'], 'its stored copy is gone too');
  await icons.setImage(inst.id, squarePng(16, [9, 9, 9]));
  const [img] = await icons.recents();
  assert.equal(img.kind, 'image');
  assert.match(img.dataUrl, /^data:image\/png;base64,/);
  await icons.setSymbol(inst.id, { symbol: 'pig', color: 'pink' });
  const back = await icons.useRecentImage(inst.id, img.file);
  assert.equal(back.icon, 'local:icon.png');
  await assert.rejects(icons.useRecentImage(inst.id, '../instance.json'), /no longer in your recents/);
});

test('templates remember the instance they were saved from, for their picture', async () => {
  const { ctx, instances } = await setup();
  const content = new ContentManager(ctx, instances, createSources(ctx));
  const templates = new Templates(ctx, instances, content);
  const inst = await instances.create({ name: 'Base', mcVersion: '1.21.1', loader: { type: 'fabric', version: '0.16.0' }, icon: PACK_ICON });
  const t = await templates.save(inst.id, { name: 'Mine' });
  assert.equal(t.fromInstance, inst.id);
  assert.equal(t.icon, PACK_ICON);
  assert.equal((await templates.list())[0].fromInstance, inst.id);
});

// ---- the editor window --------------------------------------------------------

async function openEditor(inst, extra = {}) {
  const asked = [];
  const handlers = {
    'icon:catalog': () => art.catalog(),
    'icon:recents': () => [{ kind: 'symbol', symbol: 'fish', color: 'sky' }],
    'icon:setSymbol': (id, style) => ({ ...inst, icon: 'local:icon.png', iconStyle: style }),
    'icon:setLetter': () => ({ ...inst, icon: null }),
    'icon:resetPack': () => ({ ...inst, icon: inst.packIcon }),
    ...extra,
  };
  const page = openPage(['helpers.js', 'dialogs.js', 'iconeditor.js'], {
    call: async (channel, ...args) => { asked.push(JSON.parse(JSON.stringify([channel, ...args]))); if (!handlers[channel]) throw new Error(`The editor asked for ${channel}`); return JSON.parse(JSON.stringify(await handlers[channel](...args) ?? null)); },
    globals: { state: { view: 'library', params: {}, settings: {} }, go() {}, matchMedia: () => ({ matches: false }), requestAnimationFrame: (f) => setTimeout(f, 0) },
  });
  page.run(`openIconEditor(${JSON.stringify(inst)})`);
  await page.settle();
  const press = async (text) => { await page.button(text).click(); await page.settle(); };
  return { page, asked, press };
}

test('editor window: pick a symbol and a colour, see it at three sizes, save it', async () => {
  const { page, asked, press } = await openEditor({ id: 'sky-1', name: 'Sky', icon: null });
  assert.match(page.text(), /Picture for Sky/);
  assert.equal(page.all('.ie-sym').length, art.SYMBOLS.length);
  assert.equal(page.all('.ie-color').length, 12);
  assert.ok(page.button('Save').disabled, 'nothing to save until something is picked');
  assert.throws(() => page.button('Reset to pack icon'), /No "Reset/, 'no pack, no reset');
  await page.all('.ie-sym').find((b) => b.getAttribute('aria-label') === 'Potion').click();
  await page.all('.ie-color').find((b) => b.getAttribute('aria-label') === 'Violet').click();
  await page.settle();
  assert.equal(page.all('.ie-size').length, 3);
  assert.equal(page.all('.ie-size .ie-symtile').length, 3, 'the symbol is previewed at all three sizes');
  assert.ok(!page.button('Save').disabled);
  await press('Save');
  assert.deepEqual(asked.find((a) => a[0] === 'icon:setSymbol'), ['icon:setSymbol', 'sky-1', { symbol: 'potion', color: 'violet' }]);
  assert.equal(page.all('.ie-sym').length, 0, 'the window closed');
});

test('editor window: Randomize, Recents, the letter and Reset to pack icon', async () => {
  const inst = { id: 'pk', name: 'Packy', icon: PACK_ICON, packIcon: PACK_ICON, iconStyle: { symbol: 'gem', color: 'teal' } };
  const { page, asked, press } = await openEditor(inst);
  const chosen = () => page.all('.ie-sym').find((b) => b.classList.contains('on'))?.getAttribute('aria-label');
  await press('Randomize');
  const first = chosen();
  assert.ok(first && first !== 'Gem', 'a different symbol is picked');
  await page.all('.ie-recent')[0].click();
  await page.settle();
  assert.equal(chosen(), 'Fish', 'a recent symbol is picked again');
  await press('Letter');
  assert.equal(page.all('.ie-size .ie-letter').length, 3);
  assert.equal(page.all('.ie-size .ie-letter')[0].textContent, 'P');
  await press('Save');
  assert.ok(asked.some((a) => a[0] === 'icon:setLetter' && a[1] === 'pk'));
  const again = await openEditor(inst);
  await again.press('Reset to pack icon');
  assert.ok(again.asked.some((a) => a[0] === 'icon:resetPack' && a[1] === 'pk'));
});

test('editor window: a picture that is too big shows what to do next', async () => {
  const { page, press } = await openEditor({ id: 'x', name: 'X', icon: null }, {
    'icon:pickImage': () => { throw new Error('That picture is over 5 MB. Pick a smaller one, or save it smaller in an image editor first.'); },
  });
  await press('Your picture');
  await press('Choose a picture');
  assert.match(page.text(), /over 5 MB\. Pick a smaller one/);
  assert.ok(page.button('Save').disabled);
});

// ---- a picture for every new instance ------------------------------------------

test('new instances: a random symbol saved as icon.png; imports and copies keep what they bring', async () => {
  const { instances } = await setup();
  const a = await instances.create({ name: 'Blank', mcVersion: '1.21.1', autoIcon: true });
  assert.equal(a.icon, 'local:icon.png');
  assert.ok(art.cleanStyle(a.iconStyle), 'a known symbol and colour');
  assert.equal(decodePng(fs.readFileSync(await instances.iconFile(a.id))).width, 256);
  assert.deepEqual((await instances.get(a.id)).iconStyle, a.iconStyle, 'kept in instance.json');
  const b = await instances.create({ name: 'Chosen', mcVersion: '1.21.1', autoIcon: true, iconStyle: { symbol: 'fish', color: 'sky' } });
  assert.deepEqual(b.iconStyle, { symbol: 'fish', color: 'sky' });
  const c = await instances.create({ name: 'Imported', mcVersion: '1.21.1' });
  assert.equal(c.icon, null, 'without autoIcon (imports, copies) nothing is added');
  assert.equal((await instances.list()).find((i) => i.id === c.id).icon, null, 'existing instances are not given one later');
  const seen = new Set();
  for (let i = 0; i < 40; i++) seen.add(art.randomStyle().symbol);
  assert.ok(seen.size > 5, 'random really varies');
});

test('new modpack instances keep the pack picture; a pack without one gets a random symbol', async () => {
  const { ctx, instances } = await setup();
  const { Modpacks } = require('../src/core/content/modpacks');
  const sources = createSources(ctx);
  const modpacks = new Modpacks(ctx, instances, new ContentManager(ctx, instances, sources), sources);
  const withIcon = await modpacks.createOrReuse(null, { name: 'Has icon', mcVersion: '1.21.1', loader: { type: 'fabric', version: '0.16.0' }, icon: PACK_ICON, pack: { source: 'modrinth', projectId: 'p1', name: 'Has icon' } });
  assert.equal(withIcon.icon, PACK_ICON);
  assert.equal(await instances.iconFile(withIcon.id), null);
  const without = await modpacks.createOrReuse(null, { name: 'No icon', mcVersion: '1.21.1', loader: { type: 'fabric', version: '0.16.0' }, icon: null, pack: { source: 'file', name: 'No icon' } });
  assert.equal(without.icon, 'local:icon.png');
  assert.ok(art.cleanStyle(without.iconStyle));
});

test('New instance window choices: random, picked symbol (into recents), letter, your own picture, a broken one', async () => {
  const { instances, icons } = await setup();
  const plain = await icons.create({ name: 'A', mcVersion: '1.21.1' });
  assert.ok(art.cleanStyle(plain.iconStyle));
  const random = await icons.create({ name: 'B', mcVersion: '1.21.1', iconChoice: { kind: 'symbol', symbol: 'tree', color: 'green' } });
  assert.deepEqual(random.iconStyle, { symbol: 'tree', color: 'green' });
  assert.equal((await icons.recents()).length, 0, 'the window\'s random pick is not a recent');
  await icons.create({ name: 'C', mcVersion: '1.21.1', iconChoice: { kind: 'symbol', symbol: 'key', color: 'amber', picked: true } });
  assert.deepEqual(await icons.recents(), [{ kind: 'symbol', symbol: 'key', color: 'amber' }]);
  const letter = await icons.create({ name: 'D', mcVersion: '1.21.1', iconChoice: { kind: 'letter' } });
  assert.equal(letter.icon, null);
  const png = squarePng(32);
  const own = await icons.create({ name: 'E', mcVersion: '1.21.1', iconChoice: { kind: 'image', dataUrl: `data:image/png;base64,${png.toString('base64')}` } });
  assert.equal(own.iconStyle, null);
  assert.ok(fs.readFileSync(await instances.iconFile(own.id)).equals(png));
  const broken = await icons.create({ name: 'F', mcVersion: '1.21.1', iconChoice: { kind: 'image', dataUrl: 'data:image/png;base64,AAAA' } });
  assert.ok(art.cleanStyle(broken.iconStyle), 'made anyway, with a symbol');
});

test('editor window for an instance not made yet: Save hands the choice back, nothing is saved', async () => {
  const picks = [];
  const { page, asked, press } = await openEditor({ id: null, name: '', icon: null, iconStyle: { symbol: 'gem', color: 'teal' } });
  page.run('document.querySelector("#modal-root").replaceChildren()'); // the helper opened a plain one; open it as a draft instead
  page.run(`openIconEditor({ id: null, name: '', icon: null, iconStyle: { symbol: 'gem', color: 'teal' } }, { draft: (c) => { window.picked = c; }, choice: { kind: 'symbol', symbol: 'gem', color: 'teal' } })`);
  await page.settle();
  assert.match(page.text(), /Picture for the new instance/);
  assert.ok(!page.button('Save').disabled, 'the current pick can be saved as it is');
  await page.all('.ie-sym').find((b) => b.getAttribute('aria-label') === 'Skull').click();
  await press('Save');
  picks.push(JSON.parse(JSON.stringify(page.run('window.picked'))));
  assert.deepEqual(picks[0], { kind: 'symbol', symbol: 'skull', color: 'teal', picked: true });
  assert.ok(!asked.some((a) => /^icon:set|icon:use/.test(a[0])), 'nothing saved');
});

test('New instance window: a random picture button, changed in the editor, sent with Create', async () => {
  const asked = [];
  const handlers = {
    'mc:versions': () => [{ id: '1.21.1', type: 'release' }],
    'loader:versions': () => ({ list: [{ version: '1.0', stable: true }], default: '1.0' }),
    'inst:list': () => [],
    'template:list': () => [],
    'icon:catalog': () => art.catalog(),
    'icon:recents': () => [],
    'inst:create': (o) => ({ id: 'new-1', name: o.name }),
  };
  const page = openPage(['helpers.js', 'dialogs.js', 'iconeditor.js', 'searchpages.js', 'newtemplate.js', 'templates.js'], {
    call: async (channel, ...args) => { asked.push(JSON.parse(JSON.stringify([channel, ...args]))); if (!handlers[channel]) throw new Error(`The window asked for ${channel}`); return JSON.parse(JSON.stringify(await handlers[channel](...args) ?? null)); },
    globals: { state: { settings: {}, view: 'home', params: {} }, loadMcVersions: async () => handlers['mc:versions'](), go() {}, matchMedia: () => ({ matches: false }), requestAnimationFrame: (f) => setTimeout(f, 0) },
  });
  page.run('newInstanceDialog()');
  await page.settle();
  const pic = page.all('.ni-pic')[0];
  assert.ok(pic, 'the picture button is there');
  assert.equal(page.all('.ni-pic .ie-symtile').length, 1, 'it shows a random symbol before anything is picked');
  await pic.click();
  await page.settle();
  await page.all('.ie-sym').find((b) => b.getAttribute('aria-label') === 'Mushroom').click();
  await page.all('.ie-color').find((b) => b.getAttribute('aria-label') === 'Red').click();
  await page.button('Save').click();
  await page.settle();
  await page.button('Create').click();
  await page.settle();
  const made = asked.find((a) => a[0] === 'inst:create');
  assert.deepEqual(made[1].iconChoice, { kind: 'symbol', symbol: 'mushroom', color: 'red', picked: true });
});
