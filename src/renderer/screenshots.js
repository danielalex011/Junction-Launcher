'use strict';
// The Screenshots page: pictures from every instance in one grid, by month or by instance. Plain script: shares one global scope with the other src/renderer files (load order is in index.html).
// The page only knows an instance's id and a file name; the main process finds the file and checks it (core/screenshots.js).

const SHOT_GROUPS = [{ value: 'month', label: 'Month' }, { value: 'instance', label: 'Instance' }];
const SHOT_SORTS = [{ value: 'newest', label: 'Newest first' }, { value: 'oldest', label: 'Oldest first' }];
const shotsUi = {
  query: '', // kept while Junction is open, like the Library's search
  shots: [],
  skipped: [],
  cards: new Map(), // version -> card, so searching and sorting don't load the pictures again
  watcher: null, // tells when a card scrolls into view
  redraw: null,
};

/** The screenshots that have every typed word in their file name or their instance's name. */
function searchShots(shots, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return shots.filter((s) => {
    const text = `${s.file} ${s.instanceName}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** A copy in the chosen order; screenshots from the same second keep the order of their file names. */
function sortShots(shots, order) {
  const dir = order === 'oldest' ? 1 : -1;
  return [...shots].sort((a, b) => dir * (a.taken - b.taken || byName(a.file, b.file)));
}

/** Sections [{ key, label, items }] of sorted screenshots: months in the same order as the pictures, instances by name. */
function groupShots(shots, by) {
  const groups = new Map();
  for (const s of shots) {
    const d = new Date(s.taken);
    const key = by === 'instance' ? `instance:${s.instanceId}` : `month:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (!groups.has(key)) groups.set(key, { key, label: by === 'instance' ? s.instanceName : d.toLocaleDateString('en', { month: 'long', year: 'numeric' }), items: [] });
    groups.get(key).items.push(s);
  }
  const list = [...groups.values()];
  return by === 'instance' ? list.sort((a, b) => byName(a.label, b.label)) : list;
}

const shotUrl = (s, size) => `junction-icon://screenshots/${s.instanceId}/${size}/${encodeURIComponent(s.file)}?v=${s.version}`;
const shotSetting = (key, choices) => (choices.some((c) => c.value === state.settings?.[key]) ? state.settings[key] : choices[0].value);

function saveShotSetting(patch) {
  state.settings = Object.assign(state.settings || {}, patch);
  call('settings:set', patch).catch((e) => toast(e.message, 'error'));
}

async function copyShot(s) {
  try {
    await call('shots:copy', s.instanceId, s.file);
    toast('Picture copied. Paste it anywhere with Ctrl+V.', 'good');
  } catch (e) { toast(e.message, 'error', 7000); }
}

async function showShot(s) {
  try { await call('shots:show', s.instanceId, s.file); } catch (e) { toast(e.message, 'error', 7000); }
}

/** Asks, then moves the file to the Recycle Bin. True when it is gone. */
async function deleteShot(s) {
  if (!(await confirmDialog('Delete this screenshot?', `"${s.file}" from ${s.instanceName} goes to the Recycle Bin. You can get it back from there.`, 'Delete', true))) return false;
  try {
    await call('shots:delete', s.instanceId, s.file);
  } catch (e) { toast(e.message, 'error', 9000); return false; }
  shotsUi.shots = shotsUi.shots.filter((x) => x.version !== s.version);
  if (state.view === 'screenshots') shotsUi.redraw?.();
  toast('Moved to the Recycle Bin', 'good');
  return true;
}

/** The large view, stepping through the pictures in the order the page shows them. */
function openShot(s, shown) {
  const pics = shown.map((x) => ({ shot: x, full: shotUrl(x, 'full'), title: x.instanceName, description: `${x.file} · ${fmtDayTime(x.taken)}` }));
  openPictureViewer(pics, shown.findIndex((x) => x.version === s.version), {
    actions: (p, viewer) => [
      h('button', { class: 'btn', type: 'button', onclick: () => copyShot(p.shot) }, icon('copy'), 'Copy image'),
      h('button', { class: 'btn', type: 'button', onclick: () => showShot(p.shot) }, icon('folder'), 'Show in folder'),
      h('button', { class: 'btn danger', type: 'button', onclick: async () => { if (await deleteShot(p.shot)) viewer.remove(p); } }, icon('trash'), 'Delete'),
    ],
  });
}

function shotMenu(anchor, s) {
  popupMenu(anchor, [
    { label: 'Copy image', icon: 'copy', onClick: () => copyShot(s) },
    { label: 'Show in folder', icon: 'folder', onClick: () => showShot(s) },
    '-',
    { label: 'Delete', icon: 'trash', danger: true, onClick: () => deleteShot(s) },
  ]);
}

/** Loads a card's thumbnail once it has been in view for a moment, so scrolling quickly past hundreds doesn't load them all. */
function watchShots() {
  shotsUi.watcher?.disconnect();
  const timers = new Map();
  shotsUi.watcher = new IntersectionObserver((entries, watcher) => {
    for (const { target, isIntersecting } of entries) {
      clearTimeout(timers.get(target));
      timers.delete(target);
      if (isIntersecting) timers.set(target, setTimeout(() => { timers.delete(target); watcher.unobserve(target); target.loadThumb(); }, 80));
    }
  }, { root: view(), rootMargin: '250px 0px' });
}

/** One screenshot in the grid. open() is asked at click time, because the list around it changes. */
function shotCard(s, open) {
  const thumb = h('div', { class: 'shot-thumb' });
  const when = fmtDayTime(s.taken);
  const el = h('div', { class: 'shot', oncontextmenu: (e) => { e.preventDefault(); shotMenu(pointAnchor(e.clientX, e.clientY), s); } },
    h('button', { class: 'shot-open', type: 'button', title: s.file, 'aria-label': `Open ${s.file} from ${s.instanceName}`, onclick: () => open(s) }, thumb),
    h('div', { class: 'shot-foot' },
      h('div', { class: 'grow' },
        h('div', { class: 'shot-inst ellipsis', title: s.instanceName }, s.instanceName),
        h('div', { class: 'shot-when ellipsis' }, when)),
      h('button', { class: 'btn ghost icon sm', type: 'button', title: 'Copy, show in folder or delete', 'aria-label': `Options for ${s.file}`, onclick: (e) => shotMenu(e.currentTarget, s) }, icon('more', 16))));
  el.loadThumb = () => thumb.replaceChildren(galleryPicture(shotUrl(s, 'thumb'), '', true));
  return el;
}

/** Says which instances' pictures are missing from the page, and what to do about it. */
function shotsSkippedNotice(skipped) {
  const names = (why) => andList(skipped.filter((s) => s.why === why).map((s) => s.instanceName));
  const links = names('link');
  const unreadable = names('unreadable');
  return h('div', { class: 'notice warn' }, icon('alert'), h('div', { class: 'grow' },
    unreadable ? h('div', null, `Junction couldn't read the screenshots folder of ${unreadable}. Close programs that may be using it, then open this page again.`) : null,
    links ? h('div', null, `The screenshots folder of ${links} is a link to another place, so Junction leaves it alone. Open that folder in File Explorer to see its pictures.`) : null));
}

async function renderScreenshots(_p, token) {
  const r = await call('shots:list');
  if (stale(token)) return;
  Object.assign(shotsUi, r, { cards: new Map() });
  drawShotsPage();
}

/** Looks for new screenshots while the page is open (a game closed). The scroll position, the search and an open picture stay. */
async function refreshScreenshots() {
  try {
    const r = await call('shots:list');
    if (state.view !== 'screenshots') return;
    Object.assign(shotsUi, r);
    if (shotsUi.redraw) shotsUi.redraw(); else drawShotsPage();
  } catch { /* the page keeps what it shows; opening it again says what is wrong */ }
}

function drawShotsPage() {
  const notice = h('div');
  const body = h('div');
  const count = h('span', { class: 'hint' });
  const toolbar = h('div', { class: 'toolbar' },
    h('div', { class: 'search', style: { maxWidth: '320px' } }, icon('search'),
      h('input', { type: 'search', id: 'shot-search', value: shotsUi.query, placeholder: 'Search by file or instance', 'aria-label': 'Search your screenshots', oninput: (e) => { shotsUi.query = e.target.value; draw(); } })),
    h('label', { class: 'group-by' }, 'Group by', select(SHOT_GROUPS, shotSetting('screenshotGroupBy', SHOT_GROUPS), (v) => { saveShotSetting({ screenshotGroupBy: v }); draw(); })),
    h('label', { class: 'group-by' }, 'Sort by', select(SHOT_SORTS, shotSetting('screenshotSort', SHOT_SORTS), (v) => { saveShotSetting({ screenshotSort: v }); draw(); })),
    count);
  let shown = []; // what the large view steps through: the open groups, in order
  const open = (s) => openShot(s, shown);
  watchShots();

  function toggle(key) {
    const folded = new Set(state.settings?.screenshotGroupsCollapsed || []);
    if (folded.has(key)) folded.delete(key); else folded.add(key);
    const there = new Set(SHOT_GROUPS.flatMap((g) => groupShots(shotsUi.shots, g.value).map((x) => x.key))); // groups that are gone are forgotten
    saveShotSetting({ screenshotGroupsCollapsed: [...folded].filter((k) => there.has(k)) });
    draw();
  }

  function draw() {
    const { shots, skipped, cards } = shotsUi;
    const top = view().scrollTop;
    const searching = Boolean(shotsUi.query.trim());
    const alive = new Set(shots.map((s) => s.version));
    for (const [version, el] of cards) if (!alive.has(version)) { shotsUi.watcher.unobserve(el); cards.delete(version); }
    notice.replaceChildren(skipped.length ? shotsSkippedNotice(skipped) : null);
    toolbar.hidden = !shots.length;
    if (!shots.length) {
      shown = [];
      body.replaceChildren(h('div', { class: 'empty' }, h('h2', null, 'No screenshots yet.'), h('div', null, 'Press F2 in Minecraft to take one.')));
      return;
    }
    const found = sortShots(searchShots(shots, shotsUi.query), shotSetting('screenshotSort', SHOT_SORTS));
    count.textContent = searching ? `${found.length} of ${shots.length}` : `${shots.length} screenshot${shots.length === 1 ? '' : 's'}`;
    if (!found.length) {
      shown = [];
      body.replaceChildren(h('div', { class: 'empty' }, h('h2', null, 'No screenshot matches that'), h('div', null, 'Try part of a file name, a date like 2027-01, or an instance name.')));
      return;
    }
    const folded = new Set(state.settings?.screenshotGroupsCollapsed || []);
    const groups = groupShots(found, shotSetting('screenshotGroupBy', SHOT_GROUPS)).map((g) => ({ ...g, shut: !searching && folded.has(g.key) }));
    shown = groups.filter((g) => !g.shut).flatMap((g) => g.items);
    const card = (s) => {
      if (!cards.has(s.version)) {
        const el = shotCard(s, open);
        cards.set(s.version, el);
        shotsUi.watcher.observe(el);
      }
      return cards.get(s.version);
    };
    body.replaceChildren(...groups.map((g) => h('section', { class: 'lib-group' },
      h('div', { class: `lib-group-head cgroup${g.shut ? ' folded' : ''}` },
        h('button', { class: 'cg-toggle', type: 'button', 'aria-expanded': String(!g.shut), disabled: searching, title: searching ? 'Groups stay open while you search' : g.shut ? 'Show this group' : 'Fold this group', onclick: () => toggle(g.key) },
          icon('chevronDown', 16), h('span', { class: 'cg-label ellipsis' }, g.label), h('span', { class: 'count' }, String(g.items.length)))),
      g.shut ? null : h('div', { class: 'shot-grid' }, g.items.map(card)))));
    view().scrollTop = top;
  }

  shotsUi.redraw = draw;
  draw();
  view().replaceChildren(h('div', { class: 'page page-full' }, h('div', { class: 'page-head' }, h('h1', null, 'Screenshots')), notice, toolbar, body));
}
