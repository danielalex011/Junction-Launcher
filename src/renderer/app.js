'use strict';
// App state, navigation, drag & drop and startup. Loaded last: it runs init(). Plain script: shares one global scope with the other src/renderer files (load order is in index.html).

// ---------------------------------------------------------------- state
const state = {
  view: 'home',
  params: {},
  info: null,
  settings: null,
  tasks: new Map(),
  running: new Map(),
  mcVersions: null,
  logListeners: new Map(),
};

async function loadMcVersions(snapshots = false) {
  if (!snapshots && state.mcVersions) return state.mcVersions;
  const list = await call('mc:versions', { snapshots });
  if (!snapshots) state.mcVersions = list;
  return list;
}

// ---------------------------------------------------------------- navigation
const NAV = [
  { id: 'home', label: 'Home', icon: 'home' },
  { id: 'library', label: 'Library', icon: 'grid' },
  { id: 'browse', label: 'Browse', icon: 'compass' },
  { id: 'screenshots', label: 'Screenshots', icon: 'camera' },
  { id: 'skins', label: 'Skins', icon: 'shirt' },
  { id: 'settings', label: 'Settings', icon: 'sliders' },
];

function renderNav() {
  const nav = $('#nav');
  nav.replaceChildren(...NAV.map((n) => h('button', {
    'data-nav': n.id,
    class: `nav-btn ${state.view === n.id || (n.id === 'library' && state.view === 'instance') ? 'active' : ''}`,
    type: 'button',
    onclick: () => go(n.id),
  }, icon(n.icon, 18), h('span', { class: 'nav-label' }, n.label))));
  for (const b of nav.children) b.title = b.textContent;
  const qs = $('#qs-btn');
  qs.replaceChildren(icon('search', 16), h('span', { class: 'nav-label grow' }, 'Search'), h('kbd', { class: 'nav-label' }, 'Ctrl K'));
  qs.onclick = () => openQuickSearch();
  const brush = $('#theme-btn');
  brush.replaceChildren(icon('brush', 16));
  brush.onclick = () => go('settings', { tab: 'appearance' });
}

let renderToken = 0;
async function go(viewName, params = {}) {
  if (state.view === 'skins' && viewName !== 'skins') skinsLeave();
  state.view = viewName;
  state.params = params;
  renderNav();
  const token = ++renderToken;
  view().scrollTop = 0;
  const pages = { home: renderHome, library: renderLibrary, instance: renderInstance, browse: renderBrowse, screenshots: renderScreenshots, skins: renderSkins, settings: renderSettings };
  try {
    await pages[viewName](params, token);
  } catch (e) {
    if (token === renderToken) view().replaceChildren(h('div', { class: 'page' }, h('div', { class: 'notice warn' }, icon('alert'), e.message)));
  }
}
const stale = (token) => token !== renderToken;

// ---------------------------------------------------------------- drag & drop, startup
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { $('#drop-hint').textContent = state.view === 'skins' ? 'Drop a skin (64×64 PNG) to add it to your wardrobe' : 'Drop a .mrpack or CurseForge .zip to import it'; dragDepth++; document.body.classList.add('dragging'); } });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const files = [...(e.dataTransfer?.files || [])].map((f) => window.junction.pathForFile(f)).filter(Boolean);
  for (const f of files) {
    if (/\.png$/i.test(f) && state.view === 'skins') { await skinsAddFromPath(f); continue; }
    if (/\.(png|jpe?g|webp|gif)$/i.test(f) && state.view === 'instance' && currentInstance) { await changeIcon(currentInstance, f); continue; }
    if (/\.(mrpack|zip)$/i.test(f)) await importPackFile(f);
    else toast('Drop a .mrpack or CurseForge .zip to import it, or an image on an instance page to use it as its picture.', 'warn');
  }
});

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') { e.preventDefault(); openQuickSearch(); }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && state.settings?.appearance) {
    if (e.key === '=' || e.key === '+') { e.preventDefault(); stepInterfaceSize(1); }
    else if (e.key === '-' || e.key === '_') { e.preventDefault(); stepInterfaceSize(-1); }
    else if (e.key === '0') { e.preventDefault(); stepInterfaceSize(0); }
  }
});

on('app:openFiles', (files) => { for (const f of files) importPackFile(f); });

/** Junction Dev (npm run deploy:dev): a DEV badge by the sidebar logo and its own page title, so it can't be mistaken for the release. */
function markDevBuild() {
  document.title = state.info.appName;
  const brand = document.querySelector('#sidebar .brand');
  if (brand && !brand.querySelector('.dev-badge')) brand.append(h('b', { class: 'dev-badge', title: `${state.info.appName} ${state.info.displayVersion}` }, 'DEV'));
}

(async function init() {
  try {
    state.info = await call('app:info');
    state.settings = await call('settings:get');
  } catch (e) {
    toast(e.message, 'error');
  }
  if (state.info?.devIdentity) markDevBuild();
  applyAppearance();
  renderNav();
  renderAccountChip();
  go(state.settings?.startPage === 'library' ? 'library' : 'home');
  initActivity();
  const snap = await call('tasks:list').catch(() => ({ active: [], history: [] }));
  for (const t of snap.active) state.tasks.set(t.id, t);
  activityUi.history = snap.history;
  renderActivity();
  renderHistory();
  const pending = await call('app:pendingFiles').catch(() => []);
  for (const f of pending) importPackFile(f);
}());
