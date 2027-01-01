'use strict';
// The Home page: Minecraft news, a slim updates bar, your instances and popular modpacks. Plain script: shares one global scope with the other src/renderer files (load order is in index.html).

const homeUi = { cache: null, refreshing: false, newsIndex: 0, updOpen: readUpdOpen() };

function readUpdOpen() { try { return localStorage.getItem('junction.home.updOpen') === '1'; } catch { return false; } }
function saveUpdOpen(v) { try { localStorage.setItem('junction.home.updOpen', v ? '1' : '0'); } catch { /* private mode: just not remembered */ } }

/** New data from the main process. Which games run is read here only: a redraw from the cache would bring back an old state. */
function keepHomeData(data) {
  homeUi.cache = data;
  for (const i of data.recent || []) if (i.state) state.running.set(i.id, i.state);
}

async function renderHome(_p, token) {
  // Instant: draw from the cache. Then refresh in the background and redraw if anything changed.
  const data = await call('home:state');
  if (stale(token)) return;
  keepHomeData(data);
  if (data.updatesStale || data.popularStale) refreshHome(token); // sets "refreshing" at once, so the bar says Checking…
  drawHome(data, token);
}

async function refreshHome(token, force = false) {
  if (homeUi.refreshing) return;
  homeUi.refreshing = true;
  try {
    const data = await call('home:refresh', { force });
    keepHomeData(data);
    homeUi.refreshing = false;
    if (state.view === 'home' && (token === undefined || !stale(token))) drawHome(data, token);
  } catch { /* offline: keep showing the cache */ } finally { homeUi.refreshing = false; }
}

/**
 * The first visit: three steps in the order they happen. Step 2 offers the three ways to start as buttons that say who they are for,
 * the easiest first. Step 1 ticks itself once an account exists.
 */
function getStartedSteps() {
  const step1 = h('div', { class: 'gs-step' });
  const draw = (hasAccount) => step1.replaceChildren(
    h('span', { class: `gs-num${hasAccount ? ' done' : ''}` }, hasAccount ? icon('check', 13) : '1'),
    h('div', { class: 'grow' }, h('h2', null, hasAccount ? 'You are signed in' : 'Sign in'),
      hasAccount ? null : h('div', { class: 'muted' }, 'Use the Microsoft account you bought Minecraft with.')),
    hasAccount ? null : h('button', { class: 'btn primary', type: 'button', onclick: () => microsoftLogin() }, icon('login', 15), 'Sign in'));
  draw(false);
  call('accounts:list').then((r) => draw(r.accounts.length > 0)).catch(() => {});
  const way = (ico, title, text, onclick, tag) => h('button', { class: 'gs-way', type: 'button', onclick },
    h('span', { class: 'gs-way-ico' }, icon(ico, 22)),
    h('span', { class: 'gs-way-title' }, title, tag ? h('span', { class: 'badge plain' }, tag) : null),
    h('span', { class: 'muted' }, text));
  return h('div', { class: 'gs' },
    step1,
    h('div', { class: 'gs-step top' }, h('span', { class: 'gs-num' }, '2'),
      h('div', { class: 'grow' }, h('h2', null, 'Choose what to play'),
        h('div', { class: 'muted' }, 'Each one becomes its own copy of Minecraft, called an instance. You can have as many as you like.'),
        h('div', { class: 'gs-ways' },
          way('box', 'A modpack', 'Mods that someone already picked and tested together.', () => go('browse', { type: 'modpack' }), 'Easiest with mods'),
          way('play', 'Plain Minecraft', 'The normal game, without mods.', () => newInstanceDialog({ loader: 'vanilla' })),
          way('puzzle', 'Your own mods', 'Start empty and add the mods you want.', () => newInstanceDialog({ loader: 'fabric' }))),
        h('button', { class: 'btn ghost sm', type: 'button', onclick: () => importFromLaunchers() }, icon('login', 14), 'I already play with another launcher'))),
    h('div', { class: 'gs-step' }, h('span', { class: 'gs-num' }, '3'),
      h('div', { class: 'grow' }, h('h2', null, 'Press Play'), h('div', { class: 'muted' }, 'Junction downloads everything the game needs the first time, Java too.')),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => startTour() }, icon('compass', 14), 'Take a quick tour')));
}

function homeSection(title, sub, ...kids) {
  return h('section', { class: 'home-sec' },
    h('div', { class: 'home-sec-head' }, h('h2', null, title), sub || null),
    ...kids);
}

/** What the update badges need, per instance, from Home's cached list: { [id]: { count, pack, pack2 } } (each pack's update on its own). */
function badgeMap(updates) {
  return Object.fromEntries(updates.map((u) => [u.instanceId, { count: u.count, pack: u.pack || null, pack2: u.pack2 || null }]));
}

/**
 * The small "↑ 13" (mod updates) or "↑ 4.2.0" (modpack update) badges on an instance card. With two linked packs each pack's update
 * has its own badge (the second pack's in the two-pack colour), and each opens that pack's own review, so one is never updated by accident.
 * `info` comes from the cache only, so it costs no API calls.
 */
function updateBadge(instanceId, info) {
  if (!info || (!info.count && !info.pack && !info.pack2)) return null;
  const mods = `${info.count} mod update${info.count === 1 ? '' : 's'}`;
  const one = (p, second) => {
    const tip = `${second ? 'Second pack' : 'Modpack'} update: ${p.name ? `${p.name} ` : ''}${p.versionName} is available${info.count ? `, plus ${mods}` : ''}. Click to review.`;
    return h('button', {
      class: `upd-badge${second ? ' second' : ''}`, type: 'button', title: tip, 'aria-label': tip,
      onclick: (e) => { e.stopPropagation(); reviewHomeUpdates({ instanceId, [second ? 'pack2' : 'pack']: p }, e.currentTarget); },
    }, `↑ ${p.versionName}`);
  };
  const badges = [info.pack ? one(info.pack, false) : null, info.pack2 ? one(info.pack2, true) : null].filter(Boolean);
  if (!badges.length) {
    const tip = `${mods} available. Click to review.`;
    return h('button', {
      class: 'upd-badge', type: 'button', title: tip, 'aria-label': tip,
      onclick: (e) => { e.stopPropagation(); reviewHomeUpdates({ instanceId, count: info.count }, e.currentTarget); },
    }, `↑ ${info.count}`);
  }
  return badges.length === 1 ? badges[0] : h('span', { class: 'upd-badges' }, ...badges);
}

/** Home's update list: one row per pack update (main and second pack apart) and one for an instance's mod updates. */
function updateRows(updates) {
  const rows = [];
  for (const u of updates) {
    const base = { instanceId: u.instanceId, name: u.name, icon: u.icon, iconSrc: u.iconSrc, iconVersion: u.iconVersion };
    // Both packs have a new version: the main pack's row also offers "Update both" (one review, one backup, one Undo).
    const both = u.pack && u.pack2 ? { instanceId: u.instanceId, both: { main: { id: String(u.pack.versionId), versionNumber: u.pack.versionName }, second: { id: String(u.pack2.versionId), versionNumber: u.pack2.versionName } } } : null;
    if (u.pack) rows.push({ ...base, what: `${u.pack.name ? `${packShort(u.pack.name)} ` : ''}${u.pack.versionName} available`, review: { instanceId: u.instanceId, pack: u.pack }, both });
    if (u.pack2) rows.push({ ...base, what: `${u.pack2.name ? `${packShort(u.pack2.name)} ` : ''}${u.pack2.versionName} available (second pack)`, review: { instanceId: u.instanceId, pack2: u.pack2 } });
    if (u.count) rows.push({ ...base, what: `${u.count} ${u.pack || u.pack2 ? 'mod ' : ''}update${u.count === 1 ? '' : 's'}`, review: { instanceId: u.instanceId, count: u.count } });
  }
  return rows;
}

/**
 * "Jump back in": the instance you played last, big, at the top of Home. Its own icon, blown up, is the picture behind it.
 * Home has one filled button, and this is it: the Play buttons on the small cards stay quiet until you point at them.
 */
function resumeCard(inst, badge) {
  const open = () => go('instance', { id: inst.id });
  const played = [`Played ${ago(inst.lastPlayed)}`, inst.playtimeMs ? `${fmtDuration(inst.playtimeMs)} in total` : null].filter(Boolean).join(' · ');
  return h('section', { class: `resume${isCombined(inst) ? ' combined' : ''}`, 'aria-label': 'Jump back in', oncontextmenu: (e) => instanceContextMenu(e, inst) },
    h('div', { class: 'resume-art', 'aria-hidden': 'true' }, avatar(inst)),
    instAvatar(inst, 'lg'),
    h('div', { class: 'grow resume-text' },
      h('h2', null, h('button', { class: 'resume-name', type: 'button', title: inst.name, onclick: open }, inst.name)),
      h('div', { class: 'muted' }, instSubtitle(inst)),
      h('div', { class: 'row wrap resume-meta' }, h('span', { class: 'muted small' }, played), badge)),
    playButton(inst, 'lg'));
}

/** A compact instance card for the sideways row: the update badge if there is one, otherwise when it was last played. */
function instanceCard(inst, badge) {
  const open = () => go('instance', { id: inst.id });
  return h('div', { class: `card srow-card inst-card${isCombined(inst) ? ' combined' : ''}`, tabindex: 0, role: 'link', title: instSubtitle(inst), onclick: open, oncontextmenu: (e) => instanceContextMenu(e, inst),
    onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(); } },
  h('div', { class: 'c-top' }, instAvatar(inst),
    h('div', { class: 'grow' },
      h('div', { class: 'c-name', title: inst.name }, inst.name),
      h('div', { class: 'c-sub ellipsis' }, `${LOADER[(inst.loader || {}).type] || 'Vanilla'} · ${inst.mcVersion}`))),
  h('div', { class: 'c-foot' }, h('span', { class: 'row chips' }, badge || h('span', { class: 'ellipsis' }, inst.lastPlayed ? agoShort(inst.lastPlayed) : 'Never played')), playButton(inst, 'sm')));
}

// ---------------------------------------------------------------- Minecraft news
const newsDate = (d) => { const t = Date.parse(d); return Number.isNaN(t) ? '' : new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); };

function drawNews(host, n) {
  const items = n?.enabled ? n.items || [] : [];
  if (!items.length) { host.replaceChildren(); return; }
  homeUi.newsIndex = Math.min(Math.max(0, homeUi.newsIndex), items.length - 1);
  const show = (i) => { homeUi.newsIndex = (i + items.length) % items.length; drawNews(host, n); host.querySelector('.news')?.focus({ preventScroll: true }); };
  const it = items[homeUi.newsIndex];
  const pic = h('div', { class: 'news-pic' });
  if (it.image) {
    const img = h('img', { src: it.image, alt: '', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.remove());
    pic.append(img);
  }
  const meta = [it.category, newsDate(it.date)].filter(Boolean).join(' · ');
  host.replaceChildren(h('section', { class: 'news', tabindex: 0, role: 'region', 'aria-roledescription': 'carousel', 'aria-label': 'Minecraft news',
    onkeydown: (e) => { if (e.key === 'ArrowLeft') { e.preventDefault(); show(homeUi.newsIndex - 1); } else if (e.key === 'ArrowRight') { e.preventDefault(); show(homeUi.newsIndex + 1); } } },
  h('div', { class: 'news-slide', 'aria-live': 'polite' },
    pic,
    h('div', { class: 'news-text' },
      h('div', { class: 'news-meta' }, meta),
      h('h3', { class: 'news-title', title: it.title }, it.title),
      h('p', { class: 'news-sum' }, it.summary),
      h('div', { class: 'news-foot' },
        h('button', { class: 'btn sm', type: 'button', onclick: () => call('shell:open', it.url) }, 'Read more', icon('external', 13)),
        h('div', { class: 'news-dots' }, items.map((_, i) => h('button', { class: `news-dot${i === homeUi.newsIndex ? ' on' : ''}`, type: 'button', 'aria-label': `News ${i + 1} of ${items.length}`, 'aria-current': i === homeUi.newsIndex ? 'true' : null, onclick: () => show(i) })))))),
  items.length > 1 ? h('button', { class: 'news-arrow prev', type: 'button', 'aria-label': 'Previous news', title: 'Previous', onclick: () => show(homeUi.newsIndex - 1) }, icon('chevronDown', 18)) : null,
  items.length > 1 ? h('button', { class: 'news-arrow next', type: 'button', 'aria-label': 'Next news', title: 'Next', onclick: () => show(homeUi.newsIndex + 1) }, icon('chevronDown', 18)) : null));
}

/** Shows the cached news at once, then looks for newer news in the background (never blocks the page). */
async function fillNews(host, token) {
  try {
    const n = await call('news:get');
    if (stale(token)) return;
    drawNews(host, n);
    if (n.enabled && n.stale) {
      const r = await call('news:refresh');
      if (!stale(token)) drawNews(host, r);
    }
  } catch { /* no news is fine */ }
}

// ---------------------------------------------------------------- updates bar
function updatesBar(d) {
  const checking = homeUi.refreshing && d.updatesStale;
  const checked = checking ? 'Checking…' : d.updatesCheckedAt ? `Checked ${ago(d.updatesCheckedAt)}` : 'Not checked yet';
  if (!d.updates.length) {
    return h('div', { class: 'upd-line' }, checking ? h('div', { class: 'spinner', style: { width: '13px', height: '13px' } }) : icon('check', 14),
      checking ? 'Checking…' : d.updatesCheckedAt ? `Everything is up to date · ${checked.toLowerCase()}` : 'Junction checks for updates in the background.');
  }
  const open = homeUi.updOpen;
  const shown = d.updates.slice(0, 5);
  const more = d.updates.length - shown.length;
  const modsOnly = d.summary.mods > 0;
  const list = updateRows(d.updates);
  const onlyPack = !modsOnly && list.length === 1;
  const reviewAllBtn = modsOnly || onlyPack
    ? h('button', { class: 'btn sm', type: 'button', onclick: (e) => (modsOnly ? reviewAllUpdates(e.currentTarget) : reviewHomeUpdates(list[0].review, e.currentTarget)) }, icon('arrowUp', 14), modsOnly ? 'Review all' : 'Review')
    : null;
  const toggle = h('button', { class: `btn ghost icon sm upd-toggle${open ? ' open' : ''}`, type: 'button', 'aria-expanded': String(open), title: open ? 'Hide the list' : 'Show the list',
    onclick: () => { homeUi.updOpen = !homeUi.updOpen; saveUpdOpen(homeUi.updOpen); if (homeUi.cache) drawHome(homeUi.cache, renderTokenNow()); } }, icon('chevronDown', 16));
  const bar = h('div', { class: 'upd-bar' },
    h('div', { class: 'upd-stack', 'aria-hidden': 'true' }, ...shown.map((u) => avatar({ ...u, iconSrc: u.iconSrc }, 'sm')), more > 0 ? h('div', { class: 'avatar sm upd-more' }, `+${more}`) : null),
    h('div', { class: 'upd-text grow' }, d.summary.text),
    h('span', { class: 'muted small upd-checked' }, checked),
    reviewAllBtn, toggle);
  const rows = open ? h('div', { class: 'upd-rows' }, list.map((r) => h('div', { class: 'upd-mini' },
    avatar(r, 'sm'),
    h('div', { class: 'upd-mini-name ellipsis', title: r.name }, r.name),
    h('div', { class: 'muted small upd-mini-what ellipsis', title: r.what }, r.what),
    r.both ? h('button', { class: 'btn sm', type: 'button', title: 'Both packs in one review, with one backup and one Undo', onclick: (e) => reviewHomeUpdates(r.both, e.currentTarget) }, 'Update both') : h('span'),
    h('button', { class: 'btn sm', type: 'button', onclick: (e) => reviewHomeUpdates(r.review, e.currentTarget) }, 'Review')))) : null;
  return h('div', { class: 'upd-wrap' }, bar, rows);
}

// ---------------------------------------------------------------- page
let homeRenderToken;
const renderTokenNow = () => homeRenderToken;

function drawHome(d, token) {
  homeRenderToken = token;
  const sections = [];
  if (!d.empty && state.settings?.appearance && !state.settings.appearance.themeCardDismissed) sections.push(themeCard()); // a brand-new person sees the first steps, not the colour choices

  let newsHost = null;
  if (state.settings?.showNews !== false) {
    newsHost = h('div', { class: 'news-host' });
    fillNews(newsHost, token);
  }

  if (d.empty) {
    sections.push(h('section', { class: 'home-sec', 'aria-label': 'Get started' }, getStartedSteps()));
  } else {
    const badges = badgeMap(d.updates);
    const last = d.recent[0]?.lastPlayed ? d.recent[0] : null; // never played anything yet: no big card
    const rest = last ? d.recent.slice(1) : d.recent;
    if (last) sections.push(h('div', { class: 'home-sec' }, resumeCard(last, updateBadge(last.id, badges[last.id]))));
    sections.push(h('div', { class: 'home-sec upd-sec-home' }, updatesBar(d)));
    if (rest.length) sections.push(homeSection(last ? 'More instances' : 'Your instances',
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => go('library') }, 'See all →'),
      scrollRow(rest.map((inst) => instanceCard(inst, updateBadge(inst.id, badges[inst.id]))), { label: 'Your instances', cardWidth: '232px' })));
  }

  if (newsHost) sections.push(newsHost);

  const hits = d.popular || [];
  sections.push(homeSection('Popular modpacks',
    h('button', { class: 'btn ghost sm', type: 'button', onclick: () => go('browse', { type: 'modpack' }) }, 'See all →'),
    hits.length ? scrollRow(hits.map(popularCard), { label: 'Popular modpacks', cardWidth: '300px' })
      : h('div', { class: 'home-note' }, homeUi.refreshing ? 'Loading popular modpacks…' : 'Popular modpacks will show up here once Junction can reach Modrinth or CurseForge.')));

  view().replaceChildren(h('div', { class: 'page page-full home' },
    h('div', { class: 'page-head' }, h('h1', null, d.empty ? 'Welcome to Junction' : 'Home')), ...sections));
}

function popularCard(hit) {
  const sources = [{ source: hit.source, url: hit.url }, ...(hit.alsoOn || [])];
  const btn = h('button', { class: 'btn primary sm', type: 'button' }, icon('download'), 'Install');
  btn.onclick = async (e) => {
    e.stopPropagation();
    btn.disabled = true;
    try { await quickInstall(hit, null); } finally { btn.disabled = false; }
  };
  return h('div', { class: 'card home-card srow-card', onclick: () => projectDialog(hit, {}) },
    h('div', { class: 'c-top' }, avatar(hit),
      h('div', { class: 'grow' },
        h('div', { class: 'c-name', title: hit.title }, hit.title),
        h('div', { class: 'c-sub ellipsis' }, [hit.author ? `by ${hit.author}` : null, `${fmtNum(hit.totalDownloads || hit.downloads)} downloads`].filter(Boolean).join(' · ')))),
    h('div', { class: 'home-sum' }, hit.summary || ''),
    h('div', { class: 'c-foot' },
      h('span', { class: 'row' }, ...sources.map((s) => sourceBadge(s.source, s.url))),
      btn));
}

/** Redraw whichever page shows update badges after a review changed something. */
function afterUpdateReview() {
  if (state.view === 'home' || state.view === 'library') go(state.view);
}

/** Runs a fresh check for that instance (it is the quick path, one instance only), then opens the normal review window. */
async function reviewHomeUpdates(u, btn) {
  // A new modpack version: its review window lives on the instance page.
  if (u.pack) { go('instance', { id: u.instanceId, review: u.pack.versionId }); return; }
  if (u.pack2) { go('instance', { id: u.instanceId, tab: 'settings', review2: u.pack2.versionId }); return; }
  if (u.both) { go('instance', { id: u.instanceId, tab: 'settings', reviewBoth: u.both }); return; }
  btn.disabled = true;
  try {
    const inst = await call('inst:get', u.instanceId).catch((e) => { if (/Instance not found/.test(e.message)) return null; throw e; });
    if (!inst) { go('library'); return; } // deleted since the list was drawn
    const res = (await call('content:checkUpdates', u.instanceId)).filter((x) => !x.error);
    if (!res.length) { toast(`${inst.name} is already up to date.`, 'good'); await refreshHome(undefined, false); afterUpdateReview(); return; }
    updateReviewDialog(inst, res, afterUpdateReview);
  } catch (e) { toast(e.message, 'error'); } finally { btn.disabled = false; }
}

/** "Review all": one window with a section per instance that has mod updates. Modpack updates have their own review window (their rows open it). */
async function reviewAllUpdates(btn) {
  const targets = (homeUi.cache?.updates || []).filter((u) => u.count > 0);
  if (!targets.length) return;
  btn.disabled = true;
  const label = btn.textContent;
  const groups = new Array(targets.length).fill(null);
  let next = 0; let doneN = 0; let failed = 0;
  const worker = async () => {
    while (next < targets.length) {
      const i = next++;
      try {
        const inst = await call('inst:get', targets[i].instanceId);
        const res = (await call('content:checkUpdates', targets[i].instanceId)).filter((x) => !x.error);
        if (res.length) groups[i] = { inst, updates: res };
      } catch { failed++; }
      btn.replaceChildren(`Checking ${Math.min(++doneN, targets.length)}/${targets.length}…`);
    }
  };
  try {
    await Promise.all([worker(), worker(), worker()]);
    const found = groups.filter(Boolean);
    if (!found.length) {
      toast(failed ? "Couldn't check for updates right now. Try again in a minute." : 'Everything is already up to date.', failed ? 'warn' : 'good');
      await refreshHome(undefined, false);
      afterUpdateReview();
      return;
    }
    multiUpdateReviewDialog(found, afterUpdateReview);
  } catch (e) { toast(e.message, 'error'); } finally { btn.disabled = false; btn.replaceChildren(icon('arrowUp', 14), label); }
}
