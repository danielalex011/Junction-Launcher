'use strict';
// "New template…" inside the New instance window: the three ways to make a template (from an instance, from a modpack, from mods picked
// by hand) and the small search they use. The window itself (which step shows, Back, Save) is in dialogs.js.
// Plain script: shares one global scope with the other src/renderer files (load order is in index.html).

/**
 * The Browse search as a small list for use inside a window: both sites, newest question wins, more results as you scroll down.
 * `row(hit)` makes one result. `popular`: with nothing typed, show the popular ones instead of "Type a name to search".
 * Returns { input, sort (the order dropdown), bar (both on one line), el, run() search again from the top, redraw() draw the same results again }.
 */
function miniSearch({ type, label, filters = () => ({}), row, popular = false, height = '260px' }) {
  const what = type === 'modpack' ? 'modpacks' : 'mods';
  const pager = searchPager();
  const hint = (text) => h('div', { class: 'hint', style: { padding: '10px 12px' } }, text);
  const tail = h('div', { role: 'status' }); // always the last row: loading, the end, or what went wrong
  let timer = null;
  let order = 'relevance';
  let scrolled = 0; // where the list was, also while it is off the page (Change modpack)
  let found = null; // { hits, warnings } of everything loaded so far
  const say = (text) => box.replaceChildren(hint(text));
  const warnings = () => found.warnings.map((w) => h('div', { class: 'hint', style: { padding: '8px 12px' } }, w));
  const draw = () => {
    if (!found) return;
    if (found.hits.length) box.replaceChildren(...found.hits.map(row), tail);
    else { say(`No ${what} found.`); box.append(...warnings()); }
    box.scrollTop = scrolled;
  };
  const drawEnd = () => tail.replaceChildren(...warnings(), pager.hasMore() ? null : hint('No more results'));
  const nearEnd = () => box.clientHeight > 0 && box.scrollHeight - box.scrollTop - box.clientHeight < 240;
  /** Adds a page. A project whose other site's copy is already listed becomes one row for both, like within a page. */
  const addHits = (hits) => {
    const keys = (x) => [matchKey(x.title), matchKey(x.slug)].filter(Boolean);
    const sites = (x) => [x, ...(x.alsoOn || [])];
    const fresh = [];
    for (const x of hits) {
      const same = found.hits.find((y) => keys(y).some((k) => keys(x).includes(k)) && !sites(y).some((s) => sites(x).some((z) => z.source === s.source)));
      if (same) same.alsoOn = [...(same.alsoOn || []), ...sites(x).map(({ source, id, slug, url, downloads }) => ({ source, id, slug, url, downloads }))];
      else fresh.push(x);
    }
    found.hits.push(...fresh);
    if (fresh.length < hits.length) draw();
    else box.append(...fresh.map(row), tail);
  };
  const loadMore = async () => {
    if (!found || !pager.hasMore() || tail.busy) return;
    const mine = found;
    tail.busy = true;
    tail.replaceChildren(hint('Loading more…'));
    try {
      const r = await pager.next();
      if (!r || found !== mine) return;
      found.warnings = r.warnings;
      addHits(r.hits);
      drawEnd();
    } catch (e) {
      tail.failed = true; // wait for the button instead of asking again on every scroll
      tail.replaceChildren(h('div', { class: 'row', style: { padding: '8px 12px' } }, h('span', { class: 'hint grow' }, e.message),
        h('button', { class: 'btn sm', type: 'button', onclick: () => { tail.failed = false; loadMore(); } }, 'Try again')));
    } finally { if (found === mine) tail.busy = false; }
    onScroll(); // a page that added little may leave the end in sight
  };
  const onScroll = () => {
    if (box.clientHeight > 0) scrolled = box.scrollTop;
    if (!tail.failed && nearEnd()) loadMore();
  };
  const box = h('div', { class: 'list', style: { maxHeight: height, overflow: 'auto', overflowAnchor: 'none' }, onscroll: onScroll });
  const run = async () => {
    clearTimeout(timer);
    const query = input.value.trim();
    found = null;
    tail.busy = false;
    tail.failed = false;
    if (!query && !popular) { pager.stop(); say('Type a name to search.'); return; }
    box.replaceChildren(loading('Searching…'));
    try {
      const r = await pager.start({ type, query, gameVersion: '', loader: '', sort: order, sources: ['modrinth', 'curseforge'], ...filters() });
      if (!r) return;
      found = r;
      scrolled = 0;
      drawEnd();
      draw();
      onScroll();
    } catch (e) { box.replaceChildren(h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), e.message)); }
  };
  const input = h('input', { type: 'text', class: 'grow', placeholder: label, 'aria-label': label, oninput: () => { clearTimeout(timer); timer = setTimeout(run, 300); } });
  const sort = select(SEARCH_SORTS, order, (v) => { order = v; run(); }, { 'aria-label': 'Sort by' });
  run();
  return { input, sort, bar: h('div', { class: 'row' }, input, sort), el: box, run, redraw: () => { draw(); onScroll(); } };
}

const tplLabel = (text) => h('span', { class: 'small muted', style: { fontWeight: 600 } }, text);
/** Where a search result can be had: "Modrinth + CurseForge". */
const hitSites = (hit) => [hit, ...(hit.alsoOn || [])].map((s) => SRC[s.source] || s.source).join(' + ');

const NEW_TEMPLATE_WAYS = [
  { id: 'instance', icon: 'grid', title: 'From one of your instances', sub: 'Save the mods an instance uses.' },
  { id: 'pack', icon: 'pack', title: 'From a modpack', sub: 'Find a modpack and save its mod list. The modpack is not installed.' },
  { id: 'mods', icon: 'puzzle', title: 'Start empty and pick mods', sub: 'Search for mods and build your own list.' },
];

/** The three ways to make a template, as a list to choose from. onPick(id). */
function newTemplateChoices(onPick) {
  return h('div', { class: 'list' }, NEW_TEMPLATE_WAYS.map((w) => h('button', { class: 'item tpl-way', type: 'button', onclick: () => onPick(w.id) },
    icon(w.icon, 18), h('div', null, h('div', { class: 'i-title' }, w.title), h('div', { class: 'i-file' }, w.sub)))));
}

/** The template name field: filled in with `set(name)` until the user types their own. */
function tplNameField(value = '') {
  let touched = false;
  const input = h('input', { type: 'text', value, oninput: () => { touched = true; } });
  return { el: h('label', { class: 'field' }, 'Template name', input), set: (v) => { if (!touched) input.value = v; }, get: () => input.value.trim() };
}

/**
 * One step: { title, el, focus?, busy?, save(live) }. save() makes the template and resolves to it, or to null when the user stopped halfway.
 * live() is asked right before anything is written: false means the user went back, so nothing is saved.
 * missing() says in a few words what is needed before there is something to save, or null; changed() is called when that may be different.
 */
function newTemplateStep(way, game, changed) {
  if (way === 'instance') return instanceTemplateStep(changed);
  if (way === 'pack') return packTemplateStep(changed);
  return modsTemplateStep(game, changed);
}

function instanceTemplateStep(changed) {
  let list = [];
  let inst = null;
  const pickBox = h('div', null, loading());
  const name = tplNameField();
  const also = tplIncludeBoxes();
  const choose = (id) => { inst = list.find((i) => i.id === id) || null; name.set(inst?.name || ''); changed(); };
  call('inst:list').then((all) => {
    list = all;
    if (!list.length) { pickBox.replaceChildren(h('div', { class: 'hint' }, 'You don’t have an instance yet. Go back and pick one of the other two.')); return; }
    pickBox.replaceChildren(select(list.map((i) => ({ value: i.id, label: `${i.name} (${instSubtitle(i)})` })), list[0].id, choose, { 'aria-label': 'Instance' }));
    choose(list[0].id);
  }).catch((e) => pickBox.replaceChildren(h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), e.message)));
  return {
    title: 'New template from an instance',
    el: [
      h('div', { class: 'field' }, tplLabel('Instance'), pickBox),
      name.el, also.el,
      h('div', { class: 'hint' }, 'Files that did not come from Modrinth or CurseForge cannot be rebuilt and are left out. The instance itself does not change.'),
    ],
    missing: () => (inst ? null : 'Pick an instance first'),
    async save(live) {
      return live() ? call('template:save', inst.id, { name: name.get(), include: also.value() }) : null;
    },
  };
}

function packTemplateStep(changed) {
  let hit = null; // the picked modpack
  let site = null; // { source, id }: which site's versions are listed
  let versions = [];
  let versionId = null;
  let seq = 0;
  const name = tplNameField();
  const versionBox = h('div');
  const body = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } });
  const blockedNote = h('div', { class: 'hint', hidden: true }, 'The author only allows downloads of this modpack from the CurseForge website. Junction shows you the file to download there, then reads its mod list.');
  const pickVersion = (id) => {
    versionId = id;
    const v = versions.find((x) => String(x.id) === String(id));
    const file = v?.files?.find((f) => f.primary) || v?.files?.[0];
    blockedNote.hidden = !(file && !file.url);
    changed();
  };
  async function loadVersions() {
    const mine = ++seq;
    versions = [];
    versionId = null;
    blockedNote.hidden = true;
    changed();
    versionBox.replaceChildren(loading('Fetching versions…'));
    try {
      const got = await call('browse:versions', site.source, site.id, {});
      if (mine !== seq) return;
      versions = got;
      const first = versions.find((v) => v.releaseType === 'release') || versions[0];
      if (!first) { versionBox.replaceChildren(h('div', { class: 'hint' }, 'This modpack has no version to read.')); return; }
      const label = (v) => [v.versionNumber || v.name, v.gameVersions.length ? `Minecraft ${v.gameVersions.join(', ')}` : null, v.loaders.map((l) => LOADER[l] || l).join(', ')].filter(Boolean).join(' · ') + (v.releaseType === 'release' ? '' : ` (${v.releaseType})`);
      versionBox.replaceChildren(select(versions.map((v) => ({ value: String(v.id), label: label(v) })), String(first.id), pickVersion, { 'aria-label': 'Modpack version' }));
      pickVersion(String(first.id));
    } catch (e) { if (mine === seq) versionBox.replaceChildren(h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), e.message)); }
  }
  const setSite = (s) => { site = { source: s.source, id: s.id }; draw(); loadVersions(); };
  const pickHit = (x) => {
    hit = x;
    name.set(x.title);
    const sites = [x, ...(x.alsoOn || [])];
    setSite(sites.find((s) => s.source === state.settings?.preferredSource) || x);
  };
  const search = miniSearch({
    type: 'modpack', label: 'Search modpacks on Modrinth and CurseForge', popular: true, height: '300px',
    row: (x) => h('button', { class: 'item tpl-hit', type: 'button', onclick: () => pickHit(x) },
      avatar(x, 'sm'), h('div', { style: { minWidth: 0 } }, h('div', { class: 'i-title ellipsis' }, x.title), h('div', { class: 'i-file ellipsis' }, `${hitSites(x)} · ${x.summary || ''}`))),
  });
  function draw() {
    if (!hit) { body.replaceChildren(search.bar, search.el); search.redraw(); return; }
    const sites = [hit, ...(hit.alsoOn || [])];
    body.replaceChildren(
      h('div', { class: 'field' }, tplLabel('Modpack'), h('div', { class: 'row', style: { gap: '10px' } }, avatar(hit, 'sm'), h('span', { class: 'grow ellipsis' }, hit.title),
        h('button', { class: 'btn sm', type: 'button', onclick: () => { hit = null; site = null; versionId = null; seq++; draw(); changed(); search.input.focus(); } }, icon('pack', 14), 'Change modpack'))),
      sites.length > 1 ? h('div', { class: 'field' }, tplLabel('Get it from'), h('div', { class: 'seg' }, sites.map((s) => h('button', { type: 'button', class: s.source === site.source ? 'on' : '', onclick: () => { if (s.source !== site.source) setSite(s); } }, SRC[s.source])))) : null,
      h('div', { class: 'field' }, tplLabel('Version'), versionBox),
      blockedNote, name.el,
      h('div', { class: 'hint' }, 'Junction reads which mods this version has and saves them as a template. Configs and files the modpack brings along itself are left out.'));
  }
  draw();
  return {
    title: 'New template from a modpack',
    busy: 'Reading the mod list…',
    el: body,
    focus: search.input,
    missing: () => (!hit ? 'Pick a modpack first' : !versionId ? 'Pick a version of the modpack first' : null),
    async save(live) {
      const r = await callPack('template:readPack', { source: site.source, projectId: site.id, versionId, name: hit.title });
      return r?.recipe && live() ? call('template:saveList', r.recipe, { name: name.get() }) : null;
    },
  };
}

function modsTemplateStep({ loader, mc, versions }, changed) {
  if (loader === 'vanilla') loader = 'fabric'; // mods need a loader
  const picked = []; // { source, projectId, title, icon }
  const name = tplNameField('My template');
  const listBox = h('div', { class: 'list', style: { maxHeight: '150px', overflow: 'auto' } });
  const count = tplLabel('');
  const sitesOf = (x) => [x, ...(x.alsoOn || [])];
  const indexOf = (x) => picked.findIndex((p) => sitesOf(x).some((s) => s.source === p.source && String(s.id) === p.projectId));
  // Whether a picked mod has a version for a loader and Minecraft version: true, false, null (couldn't check), undefined (asking now).
  // Remembered per choice, so going back to one is instant and a late answer can't land on the wrong choice.
  const known = new Map();
  const choiceKey = (p) => `${loader}|${mc}|${p.source}:${p.projectId}`;
  async function check() {
    const key = `${loader}|${mc}|`;
    const ask = picked.filter((p) => !known.has(choiceKey(p)) || known.get(choiceKey(p)) === null);
    for (const p of ask) known.set(choiceKey(p), undefined);
    drawPicked();
    if (!ask.length) return;
    const got = await call('template:checkMods', ask.map(({ source, projectId }) => ({ source, projectId })), { mcVersion: mc, loader: { type: loader } })
      .catch(() => ask.map(({ source, projectId }) => ({ source, projectId, ok: null })));
    for (const r of got) known.set(`${key}${r.source}:${r.projectId}`, r.ok);
    drawPicked();
  }
  const choose = () => { search.run(); check(); };
  const listChanged = () => { check(); search.redraw(); changed(); };
  const add = (x) => {
    if (indexOf(x) >= 0) return;
    const s = sitesOf(x).find((y) => y.source === state.settings?.preferredSource) || x;
    picked.push({ source: s.source, projectId: String(s.id), title: x.title, icon: x.icon || null });
    listChanged();
  };
  const remove = (p) => { picked.splice(picked.indexOf(p), 1); listChanged(); };
  const removeBtn = (title, onclick) => h('button', { class: 'btn ghost icon', type: 'button', title: `Remove ${title}`, 'aria-label': `Remove ${title}`, onclick }, icon('trash', 14));
  const without = h('div', { class: 'tpl-warn small', role: 'status', hidden: true });
  const modNote = (p) => {
    const ok = known.get(choiceKey(p));
    if (ok === false) return h('div', { class: 'i-file tpl-warn' }, icon('alert', 12), `No version for ${LOADER[loader]} ${mc}`);
    return h('div', { class: 'i-file' }, ok ? SRC[p.source] : `${SRC[p.source]} · ${ok === null ? 'couldn’t check the version right now' : 'checking…'}`);
  };
  function drawPicked() {
    const at = listBox.scrollTop;
    const noVersion = (p) => known.get(choiceKey(p)) === false;
    const n = picked.filter(noVersion).length;
    const rows = [...picked.filter(noVersion), ...picked.filter((p) => !noVersion(p))]; // warnings first; saved in the order they were picked
    count.textContent = `In your template (${picked.length})`;
    without.hidden = !n;
    without.replaceChildren(icon('alert', 14), `${n} mod${n === 1 ? ' has' : 's have'} no version for this choice`);
    listBox.replaceChildren(...(picked.length
      ? rows.map((p) => h('div', { class: 'item tpl-mod' }, avatar(p, 'sm'), h('div', { style: { minWidth: 0 } }, h('div', { class: 'i-title ellipsis' }, p.title), modNote(p)), removeBtn(p.title, () => remove(p))))
      : [h('div', { class: 'hint', style: { padding: '10px 12px' } }, 'No mods yet. Press Add next to a mod above.')]));
    listBox.scrollTop = at;
  }
  const search = miniSearch({
    type: 'mod', label: 'Search mods on Modrinth and CurseForge', popular: true, height: '163px', filters: () => ({ loader, gameVersion: mc }),
    row: (x) => h('div', { class: 'item tpl-mod' }, avatar(x, 'sm'),
      h('div', { style: { minWidth: 0 } }, h('div', { class: 'i-title ellipsis' }, x.title), h('div', { class: 'i-file ellipsis' }, `${hitSites(x)} · ${x.summary || ''}`)),
      indexOf(x) >= 0 ? h('span', { class: 'badge good plain' }, 'Added') : h('button', { class: 'btn sm', type: 'button', 'aria-label': `Add ${x.title}`, onclick: () => add(x) }, icon('plus', 14), 'Add')),
  });
  drawPicked();
  return {
    title: 'New template from mods you pick',
    el: [
      name.el,
      h('div', { class: 'field' }, tplLabel('Show mods for'), h('div', { class: 'row', style: { gap: '8px' } },
        select(Object.entries(LOADER).filter(([k]) => k !== 'vanilla').map(([value, label]) => ({ value, label })), loader, (v) => { loader = v; choose(); }, { 'aria-label': 'Mod loader' }),
        select(versions.map((v) => ({ value: v.id, label: `Minecraft ${v.id}` })), mc, (v) => { mc = v; choose(); }, { 'aria-label': 'Minecraft version' }))),
      search.bar, search.el,
      h('div', { class: 'field' }, h('div', { class: 'row wrap', style: { gap: '2px 12px' } }, h('span', { class: 'grow' }, count), without), listBox),
    ],
    focus: search.input,
    missing: () => (picked.length ? null : 'Add at least one mod'),
    async save(live) {
      return live() ? call('template:saveList', { mods: picked, mcVersion: mc, loader: { type: loader } }, { name: name.get() }) : null;
    },
  };
}
