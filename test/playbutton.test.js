'use strict';
// Play / Stop follows the game, not the state an instance had when its page or card was drawn. The real renderer scripts run
// on test/fakedom.js; inst:state events are sent the way the main process sends them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openPage } = require('./fakedom');

const plain = { id: 'i1', name: 'Mine', mcVersion: '1.21.1', loader: { type: 'fabric', version: '0.16.10' }, playtimeMs: 0 };
const packed = { ...plain, linked: true, pack: { name: 'Big Pack', source: 'modrinth', projectId: 'P', versionId: 'V', versionName: '1.0' } };

/** The instance page (or Home) as the app opens it while the main process says the instance is in `now`. */
function open(inst, now) {
  const main = { now };
  const withState = () => ({ ...inst, state: main.now, running: Boolean(main.now) });
  const answers = {
    'inst:get': withState,
    'home:state': () => ({ recent: [withState()], updates: [], popular: [] }),
  };
  const state = { view: 'library', params: {}, running: new Map(), logListeners: new Map(), tasks: new Map(), settings: { showNews: false } };
  const page = openPage(['helpers.js', 'dialogs.js', 'activity.js', 'instance.js', 'pack.js', 'home.js'], {
    call: async (channel, ...args) => JSON.parse(JSON.stringify(answers[channel]?.(...args) ?? null)),
    globals: { state, stale: () => false, scrollRow: (cards) => cards, updateBadge: () => null, localStorage: { getItem: () => null, setItem() {} }, matchMedia: () => ({ matches: false }), CSS: { escape: (s) => s } },
  });
  // Only the header matters here; the tabs under it have their own tests.
  page.document.getElementById = (id) => page.document.querySelector(`#${id}`);
  page.run('renderContentTab = async () => {}; renderPackContent = async () => {}; go = async (v) => { state.view = v; if (v === "home") await renderHome({}, 1); };');
  const button = () => page.all('#inst-play button').map((b) => b.textContent).join();
  return {
    page, state, button,
    openInstance: async () => { state.view = 'instance'; state.params = { id: 'i1' }; await page.run("renderInstance({ id: 'i1' }, 1)"); await page.settle(); },
    /** The main process says the game's state changed. */
    game: async (st) => { main.now = st; page.emit('inst:state', { id: 'i1', state: st }); await page.settle(); },
    menu: () => { page.run(`instanceContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 5, clientY: 5 }, ${JSON.stringify({ ...inst, state: 'running' })})`); return page.all('.menu button')[0].textContent; },
  };
}

for (const [name, inst] of [['instance page', plain], ['modpack page', packed]]) {
  test(`${name}: opened while the game runs, Play comes back when it closes`, async () => {
    for (const during of ['running', 'preparing']) {
      const t = open(inst, during);
      await t.openInstance();
      assert.match(t.button(), during === 'running' ? /Stop/ : /Preparing/);
      await t.game(null);
      assert.match(t.button(), /Play/, during);
    }
  });

  test(`${name}: opened before the game starts, the button follows it`, async () => {
    const t = open(inst, null);
    await t.openInstance();
    assert.match(t.button(), /Play/);
    await t.game('preparing');
    assert.match(t.button(), /Preparing/);
    await t.game('running');
    assert.match(t.button(), /Stop/);
    await t.game(null);
    assert.match(t.button(), /Play/);
  });
}

test('right-click menu: a card drawn while the game ran offers Play after it closed', async () => {
  const t = open(plain, 'running');
  await t.openInstance();
  assert.match(t.menu(), /Stop/);
  await t.game(null);
  assert.match(t.menu(), /Play/);
});

test('Home: redrawing from its cached data does not bring back a game that has closed', async () => {
  const t = open(plain, 'running');
  t.state.view = 'home';
  await t.page.run('renderHome({}, 1)');
  assert.equal(t.state.running.get('i1'), 'running');
  t.state.view = 'settings'; // the game closes while another page is open, so Home isn't loaded again
  await t.game(null);
  t.page.run('drawHome(homeUi.cache, 1)');
  assert.equal(t.state.running.has('i1'), false);
  assert.match(t.page.all('.inst-card')[0].textContent, /Play/);
});

test('a game that closed while it was starting is never reported as running afterwards', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(src, /if \(running\.get\(id\) !== entry\) return true;[^\n]*\r?\n\s*send\('inst:state', \{ id, state: 'running' \}\)/);
});
