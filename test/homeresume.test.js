'use strict';
// Home's "Jump back in" card and the small cards beside it: the real renderer code on test/fakedom.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openPage } = require('./fakedom');
const T = require('../src/renderer/themes');
const C = require('../src/renderer/color');

const inst = (id, extra = {}) => ({ id, name: id, mcVersion: '1.21.1', loader: { type: 'fabric', version: '0.16.5' }, ...extra });

function draw(recent, updates = []) {
  const page = openPage(['helpers.js', 'home.js'], {
    call: async () => ({ enabled: false, accounts: [] }),
    globals: { state: { settings: { showNews: false }, running: new Map(), view: 'home' }, go() {}, localStorage: { getItem: () => null, setItem() {} }, instanceContextMenu() {} },
  });
  page.run("globalThis.scrollRow = (cards, o) => h('div', { class: 'srow', 'aria-label': o.label }, ...cards); globalThis.playButton = (i, size) => h('button', { class: `btn good ${size}` }, 'Play');");
  page.run(`drawHome(${JSON.stringify({ recent, updates, summary: { text: '', mods: updates.length }, updatesCheckedAt: 1, popular: [], empty: false })})`);
  return { withClass: (c) => page.all(`.${c}`), text: page.document.querySelector('#view').textContent };
}

test('the instance played last gets the big card and is not repeated in the row', () => {
  const p = draw([inst('Alpha', { lastPlayed: Date.now() - 36e5, playtimeMs: 72e5 }), inst('Beta', { lastPlayed: Date.now() - 864e5 }), inst('Gamma')]);
  const big = p.withClass('resume');
  assert.equal(big.length, 1);
  assert.match(big[0].textContent, /Alpha.*Fabric 0\.16\.5 · Minecraft 1\.21\.1.*Played 1 hour ago · 2 h 0 min in total/);
  const small = p.withClass('inst-card').map((c) => c.textContent);
  assert.equal(small.length, 2);
  assert.ok(!small.some((t) => t.includes('Alpha')));
  assert.match(small[0], /1 d ago/); assert.match(small[1], /Never played/);
  assert.match(p.text, /More instances/);
});

test('with nothing played yet there is no big card, and one instance alone has no empty row under it', () => {
  const fresh = draw([inst('Alpha'), inst('Beta')]);
  assert.equal(fresh.withClass('resume').length, 0); assert.equal(fresh.withClass('inst-card').length, 2); assert.match(fresh.text, /Your instances/);
  const one = draw([inst('Alpha', { lastPlayed: Date.now() })]);
  assert.equal(one.withClass('resume').length, 1); assert.equal(one.withClass('inst-card').length, 0); assert.doesNotMatch(one.text, /More instances/);
});

test('hints are readable (4.5:1) in every theme, and so are the tinted Play and Install buttons', () => {
  for (const id of T.PRESET_IDS) {
    const v = T.cssVars({ theme: id, accent: '#8ea2ff' });
    for (const s of ['--bg', '--sidebar', '--panel', '--panel-2']) assert.ok(C.contrast(v['--faint'], v[s]) >= 4.5, `${id}: hints on ${s}`);
    for (const c of ['--good', '--accent']) assert.ok(C.contrast(v[c], C.mix(v['--panel'], v[c], 0.12)) >= 4.5, `${id}: ${c} on its own tint`);
  }
});

test('over a background picture or the translucent window, the Save bar has no solid strip behind it', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
  assert.match(css, /body\.has-bg \.inst-save, body\.translucent \.inst-save \{ background: none;/);
});

test('Settings has no Sources tab, so nothing sends people there', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'browse.js'), 'utf8'), /Settings → Sources/);
});
