'use strict';
// The instance page of a linked modpack (Modrinth or CurseForge): pack header, Content / Changelog / Logs / Settings,
// the pack update review window and the Modpack settings section. Plain script: shares one global scope with the
// other src/renderer files (load order is in index.html).

const CONTENT_TYPES = ['mod', 'resourcepack', 'shader', 'datapack'];
const packUi = { info: new Map() }; // instance id -> pack header info (icon, author, tags, banner)

function loaderLabel(inst) {
  const l = inst.loader || {};
  return l.type && l.type !== 'vanilla' ? `${LOADER[l.type] || l.type} ${l.version || ''}`.trim() : 'Vanilla';
}

async function renderPackInstance(inst, params, token) {
  const id = inst.id;
  // Old links point at a content type directly ("mod", "shader", ...): those live under Content now.
  let tab = params.tab || 'content';
  let sub = params.sub || 'mod';
  if (CONTENT_TYPES.includes(tab)) { sub = tab; tab = 'content'; }
  const tabs = [
    { id: 'content', label: 'Content', icon: 'box' },
    { id: 'changelog', label: 'Changelog', icon: 'file' },
    { id: 'worlds', label: 'Worlds', icon: 'globe' },
    { id: 'logs', label: 'Logs', icon: 'terminal' },
    { id: 'settings', label: 'Settings', icon: 'sliders' },
  ];
  if (!tabs.find((t) => t.id === tab)) tab = 'content';

  const hero = packHero(inst, token);
  const tabBar = h('div', { class: 'tabs' }, tabs.map((t) => h('button', {
    type: 'button', class: t.id === tab ? 'on' : '', onclick: () => go('instance', { id, tab: t.id }),
  }, icon(t.icon), t.label)));
  const back = h('button', { class: 'btn ghost sm', type: 'button', onclick: () => go('library'), style: { marginBottom: '12px' } }, icon('arrowLeft'), 'Library');
  const failedSlot = h('div');
  const body = h('div');
  view().replaceChildren(h('div', { class: 'page page-full instance-page' }, back, hero.el, failedSlot, tabBar, body));
  call('content:failed', id).then((list) => {
    if (!stale(token) && list?.length) failedSlot.replaceChildren(failedNotice(inst, list, () => go('instance', state.params)));
  }).catch(() => {});

  // Opened from Home's "Review": go straight to the review window.
  if (params.review) packReviewDialog(inst, { id: params.review });
  if (params.review2 && inst.pack2) packReviewDialog(inst, { id: params.review2 }, 'pack2');
  if (params.reviewBoth && inst.pack2) bothReviewDialog(inst, params.reviewBoth);

  if (tab === 'content') {
    // Once per pack version: work out which files are the pack's (instances from before Junction kept these labels).
    body.replaceChildren(loading('Sorting pack content from your additions…'));
    try {
      const r = await call('pack:label', id);
      if (r?.repaired) toast(`${r.repaired === 1 ? `${r.repairedTitles[0]} was` : `${r.repaired} pack files were`} listed as added by you. ${r.repaired === 1 ? "It's" : "They're"} back with the pack now.`, 'info', 7000);
      if (!r?.skipped && r?.changed) toast(r.changed === 1 ? `1 pack file is different from the pack's version. It's marked "Changed".` : `${r.changed} pack files are different from the pack's version. They're marked "Changed".`, 'info', 7000);
    } catch (e) { toast(`Couldn't read ${inst.pack.name}'s file list: ${e.message}`, 'warn', 8000); }
    if (stale(token)) return;
    await renderPackContent(inst, sub, body, token);
  } else if (tab === 'changelog') await renderPackChangelog(inst, body, token);
  else if (tab === 'worlds') await renderWorldsTab(inst, body, params, token);
  else if (tab === 'logs') await renderLogsTab(inst, body);
  else await renderInstSettings(inst, body);
}

// ---------------------------------------------------------------- header
function packHero(inst, token) {
  const bg = h('div', { class: 'ph-bg' });
  const title = h('h1', { class: 'ph-title', title: inst.pack.name }, inst.name);
  const byline = h('div', { class: 'ph-by' });
  const tags = h('div', { class: 'ph-tags' });
  const pill = h('div', { class: 'ph-version' });
  const undoSlot = h('span');
  const iconBtn = h('button', {
    class: 'avatar-edit', type: 'button', title: 'Change picture (or drop an image here)',
    onclick: () => changeIcon(inst),
  }, avatar(inst, 'lg'), h('span', { class: 'avatar-edit-hint' }, 'Change'));
  const meta = h('div', { class: 'ph-meta' },
    h('span', null, icon('clock', 14), inst.lastPlayed ? `Played ${ago(inst.lastPlayed)}` : 'Never played'),
    h('span', null, icon('activity', 14), `${fmtDuration(inst.playtimeMs)} played`),
    h('span', null, icon('box', 14), `Minecraft ${inst.mcVersion}`),
    h('span', null, icon('puzzle', 14), loaderLabel(inst)));
  const el = h('div', { class: 'pack-hero' }, bg,
    h('div', { class: 'ph-main' },
      iconBtn,
      h('div', { class: 'ph-text' },
        h('div', { class: 'row', style: { gap: '10px', flexWrap: 'wrap' } }, title, sourceBadge(inst.pack.source, inst.pack.url)),
        byline, tags,
        h('div', { class: 'row wrap', style: { gap: '8px', marginTop: '10px' } }, pill, undoSlot),
        meta),
      h('div', { class: 'ph-actions' },
        h('button', { class: 'btn', type: 'button', title: 'Open folder', onclick: () => call('inst:openFolder', inst.id) }, icon('folder'), 'Folder'),
        h('button', { class: 'btn icon', type: 'button', title: 'More', onclick: (e) => instanceMenu(e.currentTarget, inst) }, icon('more', 18)),
        h('span', { id: 'inst-play' }, playButton(inst, 'lg')))));

  const drawPill = (u, checking = false, u2 = null) => {
    const switchBtn = h('button', { class: 'btn sm ghost', type: 'button', onclick: () => switchVersionDialog(inst) }, icon('refresh', 14), 'Switch version');
    if (checking) {
      pill.replaceChildren(h('span', { class: 'vpill' }, inst.pack.versionName || '?', h('span', { class: 'faint' }, ' · Checking…')), switchBtn);
    } else if (u) {
      pill.replaceChildren(
        h('span', { class: 'vpill new', title: `You have ${inst.pack.versionName}` }, icon('arrowUp', 13), `${u.versionName} available`),
        h('button', { class: 'btn sm primary', type: 'button', onclick: () => packReviewDialog(inst, { id: u.versionId, versionNumber: u.versionName }) }, 'Update'),
        // Both packs have a new version: one review, one backup, one Undo.
        u2 ? h('button', { class: 'btn sm', type: 'button', title: `${packShort(inst.pack.name)} ${u.versionName} and ${packShort(inst.pack2.name)} ${u2.versionName} in one go, with one Undo`, onclick: () => bothReviewDialog(inst, bothTargets(u, u2)) }, icon('layers', 14), 'Update both') : null,
        switchBtn);
    } else {
      pill.replaceChildren(h('span', { class: 'vpill ok' }, inst.pack.versionName || '?', h('span', null, ' · Up to date')), switchBtn);
    }
  };
  drawPill(null, true);
  Promise.all([call('pack:checkUpdate', inst.id), inst.pack2 ? call('pack2:checkUpdate', inst.id).catch(() => null) : null]).then(([u, u2]) => { if (!stale(token)) drawPill(u, false, u2); }).catch(() => {
    if (!stale(token)) pill.replaceChildren(h('span', { class: 'vpill' }, inst.pack.versionName || '?', h('span', { class: 'faint' }, " · Couldn't check")),
      h('button', { class: 'btn sm ghost', type: 'button', onclick: () => switchVersionDialog(inst) }, icon('refresh', 14), 'Switch version'));
  });

  const drawInfo = (info) => {
    if (!info) return;
    if (info.author) byline.replaceChildren(`by ${info.author}`);
    tags.replaceChildren(...(info.tags || []).map((t) => h('span', { class: 'ph-tag' }, String(t).replace(/-/g, ' '))));
    if (info.banner && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(info.banner)) {
      bg.style.backgroundImage = `url("${info.banner.replace(/["\\\n\r]/g, '')}")`;
      el.classList.add('has-banner');
    }
  };
  if (packUi.info.has(inst.id)) drawInfo(packUi.info.get(inst.id));
  call('pack:info', inst.id).then((info) => { packUi.info.set(inst.id, info); if (!stale(token)) drawInfo(info); }).catch(() => {});

  call('pack:history', inst.id).then((hist) => {
    const last = hist?.[0];
    if (!last || stale(token)) return;
    // "Update both" is one backup: one Undo puts both packs back.
    const both = last.layer === 'both';
    const fix = last.action === 'fix'; // a mod fix (depfix.js): only the files it changed go back
    const what = fix ? 'mod fix' : both ? 'update of both packs' : last.action === 'reinstall' ? 'reinstall' : last.action === 'add-missing' ? 'added files' : 'update';
    const before = both
      ? [last.from ? `${packShort(last.packName || inst.pack.name)} ${last.from}` : null, last.from2 ? `${packShort(last.packName2 || inst.pack2?.name || '')} ${last.from2}` : null].filter(Boolean).join(' and ')
      : last.from;
    const back = before && last.action !== 'add-missing' ? ` (back to ${both ? [last.from, last.from2].filter(Boolean).join(' + ') : last.from})` : '';
    // With two packs, the button says which pack's change it takes back.
    const whose = last.layer === 'pack2' && last.packName ? `${packShort(last.packName)} ` : '';
    undoSlot.replaceChildren(h('button', {
      class: 'btn sm ghost', type: 'button', title: fix ? `Puts back the files the mod fix changed (${ago(last.date)}).` : `Puts back the mods, configs and settings from before the ${what} (${ago(last.date)}).`,
      onclick: async () => {
        if (fix) {
          if (!(await confirmDialog(`Undo the mod fix from ${ago(last.date)}?`, undoFixText(last, hist.slice(1).find((x) => x.action === 'fix')), 'Undo'))) return;
          try { await undoModFix(inst, last.stamp); } catch (e) { toast(e.message, 'error'); }
          return;
        }
        if (!(await confirmDialog(last.action === 'add-missing' ? `Undo adding ${whose}files?` : `Undo the ${whose}${what}?`, `This puts ${inst.name} back exactly as it was before (${both ? before || 'the previous versions' : `${whose}${last.from || 'the previous version'}`}): mods, resource packs, shaders and config files. Worlds are not touched.`, 'Undo'))) return;
        try { await call('pack:undo', inst.id, last.stamp); toast(`Back to ${before || 'the previous version'}`, 'good'); go('instance', { id: inst.id }); } catch (e) { toast(e.message, 'error'); }
      },
    }, icon('undo', 14), last.action === 'add-missing' ? `Undo adding ${whose}files` : both ? `Undo both updates${back}` : `Undo ${whose}${what}${back}`));
  }).catch(() => {});
  return { el };
}

// ---------------------------------------------------------------- content: sub-tabs + the list
/**
 * What "Undo mod fix" puts back: only the newest fix's own files. An older fix stays when something came after it (a pack
 * update), and the text says so, so nobody expects its files back too.
 */
function undoFixText(last, older) {
  const f = last.fix;
  const parts = [];
  if (f?.back.length) parts.push(`These come back as they were: ${andList(f.back)}.`);
  if (f?.on.length) parts.push(`Turned on again: ${andList(f.on)}.`);
  if (f?.removed) parts.push(`${f.removed === 1 ? 'The file it added is' : `The ${f.removed} files it added are`} removed.`);
  if (!f) parts.push('The files the fix replaced come back, what it added is removed, and the mods it turned off are on again.');
  parts.push('Nothing else changes.');
  if (older) parts.push(`The mod fix from ${ago(older.date)} stays: something changed after it, so it can’t be undone any more.`);
  return parts.join(' ');
}

async function renderPackContent(inst, sub, root, token) {
  const counts = await call('content:counts', inst.id).catch(() => ({}));
  if (stale(token)) return;
  const subs = CONTENT_TYPES.filter((t) => t !== 'datapack' || counts.datapack > 0).filter((t) => t !== 'mod' || inst.loader?.type !== 'vanilla');
  if (!subs.includes(sub)) sub = subs[0];
  const bar = h('div', { class: 'subtabs' }, subs.map((t) => h('button', {
    type: 'button', class: t === sub ? 'on' : '', onclick: () => go('instance', { id: inst.id, tab: 'content', sub: t }),
  }, TYPES[t], h('span', { class: 'count' }, String(counts[t] ?? 0)))));
  const list = h('div');
  root.replaceChildren(bar, list);
  await renderContentTab(inst, sub, list, token);
}

// ---------------------------------------------------------------- changelog
async function renderPackChangelog(inst, root, token) {
  root.replaceChildren(loading('Loading the changelog…'));
  let list;
  try { list = await call('pack:changelog', inst.id); } catch (e) { root.replaceChildren(h('div', { class: 'notice warn' }, icon('alert'), e.message)); return; }
  if (stale(token)) return;
  const newer = list.filter((v) => v.newer).length;
  const unusable = list.some((v) => v.otherSetup); // two packs: later versions made for another Minecraft version or loader
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sections = list.map((v) => `<section class="${v.newer ? 'newer' : v.current ? 'current' : ''}">
    <header><b>${esc(v.versionNumber)}</b>${v.newer ? '<span class="tag new">Newer</span>' : ''}${v.otherSetup ? `<span class="tag">For ${esc(v.otherSetup)} only</span>` : ''}${v.current ? '<span class="tag cur">Installed</span>' : ''}${v.releaseType && v.releaseType !== 'release' ? `<span class="tag">${esc(v.releaseType)}</span>` : ''}<span class="date">${esc(new Date(v.date).toLocaleDateString())}</span></header>
    <div class="body">${v.html || '<p class="none">No changelog for this version.</p>'}</div></section>`).join('');
  const frame = h('iframe', { class: 'desc-frame changelog-frame', sandbox: 'allow-popups allow-popups-to-escape-sandbox', referrerpolicy: 'no-referrer' });
  const f = frameTheme();
  frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>
    :root{color-scheme:${f.light ? 'light' : 'dark'}}
    body{font:14px/1.55 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;color:${f.text};background:${f.bg};margin:0;padding:14px 18px}
    a{color:${f.accent}} img,video,iframe{max-width:100%;height:auto;border-radius:6px} pre,code{background:${f.code};border-radius:5px;padding:2px 5px;font-size:12px;overflow:auto}
    section{border:1px solid ${f.border};border-radius:10px;padding:12px 16px;margin:0 0 12px;background:${f.panel}}
    section.newer{border-color:${f.accent};box-shadow:inset 3px 0 0 ${f.accent}}
    section.current{border-color:${f.good}}
    header{display:flex;align-items:center;gap:8px;font-size:15px;margin-bottom:6px}
    .tag{font-size:11px;font-weight:700;padding:1px 8px;border-radius:20px;background:${f.panel3};color:${f.muted}}
    .tag.new{color:${f.accent}}.tag.cur{color:${f.good}}
    .date{margin-left:auto;color:${f.faint};font-size:12px}.none{color:${f.faint};margin:0}
    h1,h2,h3{font-size:15px;margin:12px 0 6px} ul{padding-left:20px;margin:6px 0}
  </style></head><body>${sections || '<p class="none">This modpack has no changelogs.</p>'}</body></html>`;
  root.replaceChildren(
    h('div', { class: 'toolbar' },
      newer ? h('span', { class: 'badge plain', style: { color: 'var(--accent)', background: 'color-mix(in srgb, var(--accent) 14%, transparent)' } }, `${newer} newer version${newer === 1 ? '' : 's'}`) : h('span', { class: 'muted small' }, unusable ? `You have the newest version that works here (${inst.pack.versionName}).` : `You have the newest version (${inst.pack.versionName}).`),
      h('span', { class: 'muted small' }, newer ? 'Highlighted below: read what\'s coming before you update.' : ''),
      h('div', { class: 'grow' }),
      inst.pack.url ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => call('shell:open', inst.pack.url) }, icon('external', 14), `Open on ${SRC[inst.pack.source]}`) : null),
    frame);
}

// ---------------------------------------------------------------- switch version
/** Pick a version of the main pack, or (`layer` 'pack2') of the second pack: the review window comes next. */
async function switchVersionDialog(inst, layer = 'pack') {
  const two = layer === 'pack2';
  const P = two ? inst.pack2 : inst.pack;
  const box = h('div', { class: 'list pick-list', style: { maxHeight: '420px' } }, loading());
  let chosen = null;
  let goBtn;
  const m = modal({
    title: `Switch ${P.name} version`,
    body: [h('p', { style: { margin: 0, color: 'var(--muted)', lineHeight: 1.5 } }, two
      ? `Pick a version. ${packShort(P.name)}'s own files change (and which copy is used of a mod both packs ship), and nothing changes until you have reviewed what it adds, removes and updates. ${packShort(inst.pack.name)} keeps deciding the Minecraft version and the loader.`
      : 'Pick a version. Nothing changes until you have reviewed what it adds, removes and updates.'), box],
    actions: [
      { label: 'Cancel', class: 'ghost' },
      { label: 'Review', class: 'primary', icon: 'check', disabled: true, onClick: () => { packReviewDialog(inst, chosen, layer); } },
    ],
  });
  goBtn = m.el.querySelectorAll('.m-foot .btn')[1];
  try {
    const list = await call(two ? 'pack2:versionList' : 'pack:versions', inst.id);
    const draw = () => box.replaceChildren(...list.map((v) => h('div', {
      class: `item pick-row ${chosen?.id === v.id ? 'selected' : ''}`, onclick: () => { if (v.current) return; chosen = { ...v, older: new Date(v.date) < new Date(list.find((x) => x.current)?.date || 0) }; goBtn.disabled = false; draw(); },
      title: v.current ? 'This is the version you have' : null,
    }, h('input', { type: 'radio', name: 'pv', checked: chosen?.id === v.id, disabled: v.current }), releaseBadge(v.releaseType),
    h('div', { style: { minWidth: 0 } },
      h('div', { class: 'i-title ellipsis' }, v.versionNumber, v.current ? h('span', { class: 'badge good plain', style: { marginLeft: '8px' } }, 'Installed') : null),
      h('div', { class: 'i-file ellipsis' }, `${ago(v.date)}${v.gameVersions?.length ? ` · Minecraft ${v.gameVersions.join(', ')}` : ''}${v.otherGame ? ` · not for Minecraft ${inst.mcVersion}` : ''}${v.otherLoader ? ` · ${v.otherLoader} only` : ''}`)))));
    draw();
  } catch (e) { box.replaceChildren(h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), e.message)); }
}

/** The "your additions" line of the review: `kept` files that simply stay, `covered` ones listed in their own section above it. */
function additionsLine(kept, covered) {
  const above = covered === 1 ? 'the mod listed under “Mods you added that the pack now includes”' : 'the mods listed under “Mods you added that the pack now includes”';
  if (kept) return `${kept === 1 ? '1' : kept} ${covered ? 'other ' : ''}${kept === 1 ? 'file you added yourself stays.' : 'files you added yourself stay.'}`;
  return covered ? `Apart from ${above}, you have no additions of your own.` : 'You have no additions of your own.';
}

// ---------------------------------------------------------------- review window (update / switch)
/** The words of the review window: going back to an older pack version is not an update (its "Undo update" wording stays). */
function packReviewWords(older) {
  return older
    ? { go: 'Go back', moved: 'Downgraded', movedCount: 'downgraded', fallback: 'that version', gameChange: "Worlds saved in a newer Minecraft version may not open, or may break, in an older one." }
    : { go: 'Update', moved: 'Updated', movedCount: 'updated', fallback: 'the new version', gameChange: "Worlds opened in a newer version can't safely go back." };
}

/**
 * The review window for moving a pack to another version. `layer` 'pack2': the second pack's own update, which only touches its
 * own files and is refused (with the reason) for a version for another Minecraft version or loader type.
 */
async function packReviewDialog(inst, target, layer = 'pack') {
  const two = layer === 'pack2';
  const P = two ? inst.pack2 : inst.pack;
  if (!P) return;
  const short = packShort(P.name); // the full name is in the title; the rest of the window uses the short one
  const mainShort = packShort(inst.pack.name);
  const body = h('div', { class: 'pack-review' }, loading('Reading both versions of the modpack…'));
  let plan = null; // the second pack's { add, remove } counts from the review: the update is refused if they changed
  let goBtn;
  const running = state.running.get(inst.id) === 'running';
  let dupes = []; // your own copies of mods the pack now ships: { rel, title, fromTemplate, on }
  let exact; // whether the review on screen compares with the installed version's own file list
  let panel = null; // asking for a pack zip that only the CurseForge website gives out
  let closed = false;
  let relabelled = 0; // the review put files back on the right side: the Content list behind it is out of date
  let applied = false;
  // Back to an older version reads "Go back", only a newer one is an "Update".
  const goWord = (older) => packReviewWords(older).go;
  const m = modal({
    title: target.older ? `Go back to ${target.versionNumber}` : `Update ${P.name}`,
    body: [body],
    actions: [
      { label: 'Cancel', class: 'ghost' },
      { label: goWord(target.older), class: 'primary', icon: target.older ? 'undo' : 'arrowUp', disabled: true, onClick: async () => {
        const r = two
          ? await callPack('pack2:apply', inst.id, target.id, { exact, expect: plan })
          : await callPack('pack:apply', inst.id, target.id, { action: 'update', exact, removeCovered: dupes.filter((d) => d.on).map((d) => d.rel), keepCovered: dupes.filter((d) => !d.on).map((d) => d.rel) });
        if (r.cancelled) return true; // low disk space and the user chose Cancel: keep the window open
        applied = true;
        await handleInstallResult({ ...r, installed: [] }, inst.id);
        if (!r.blockedSession) setTimeout(() => afterModChange(inst.id), 0);
        if (two) {
          toast(`${short} is on ${target.versionNumber || packReviewWords(target.older).fallback}${r.loader ? `, now on ${LOADER[r.loader.type] || r.loader.type} ${r.loader.version || ''}` : ''}. Use "Undo" on the Settings tab if something breaks.`, 'good', 8000);
          go('instance', { id: inst.id, tab: 'settings' });
          return;
        }
        if (r.removedCovered?.length) toast(`Removed your own copy of ${r.removedCovered.slice(0, 3).join(', ')}${r.removedCovered.length > 3 ? ` and ${r.removedCovered.length - 3} more` : ''}: the pack includes ${r.removedCovered.length === 1 ? 'it' : 'them'} now.`, 'info', 9000);
        if (r.keptDuplicates?.length) toast(`Kept your own copy of ${r.keptDuplicates.slice(0, 3).join(', ')}${r.keptDuplicates.length > 3 ? ` and ${r.keptDuplicates.length - 3} more` : ''}: ${r.keptDuplicates.length === 1 ? 'it is' : 'they are'} in the pack too now.`, 'info', 9000);
        toast(`${short} is on ${target.versionNumber || packReviewWords(target.older).fallback}. Use "Undo update" if something breaks.`, 'good', 8000);
        go('instance', { id: inst.id });
      } },
    ],
    onClose: () => { closed = true; panel?.stop(); if (relabelled && !applied && state.view === 'instance' && state.params?.id === inst.id) go('instance', state.params); },
  });
  m.el.style.width = 'min(880px, 100%)';
  goBtn = m.el.querySelectorAll('.m-foot .btn')[1];
  const load = async () => {
    let p;
    try { p = await call(two ? 'pack2:updatePreview' : 'pack:preview', inst.id, target.id); } catch (e) { body.replaceChildren(h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), e.message)); return; }
    if (closed) return;
    panel?.stop(); panel = null;
    if (p.blockedPack) {
      // Update stays off until the zip is here; then the normal review replaces this.
      goBtn.disabled = true;
      m.el.querySelector('.m-head h2').textContent = `${goWord(target.older)} ${target.older ? 'to' : `${P.name} to`} ${p.blockedPack.versionName}`;
      panel = blockedPackPanel(p.blockedPack, () => { body.replaceChildren(loading('Found it. Reading both versions of the modpack…')); load(); });
      body.replaceChildren(panel.el);
      return;
    }
    if (p.early) { // another loader or Minecraft version, going by the site's listing: nothing was downloaded, nothing to compare
      goBtn.disabled = true;
      body.replaceChildren(h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), p.blocked));
      return;
    }
    exact = p.exact;
    relabelled = p.relabelled || 0;
    const older = p.older;
    target = { ...target, older }; // the toast after Go back / Update uses it
    m.el.querySelector('.m-head h2').textContent = older ? `Go back to ${p.to.versionName}` : `Update ${P.name} to ${p.to.versionName}`;
    if (two && older) m.el.querySelector('.m-head h2').textContent = `Go back to ${P.name} ${p.to.versionName}`;
    goBtn.replaceChildren(icon(older ? 'undo' : 'arrowUp'), `${goWord(older)} to ${p.to.versionName}`);
    goBtn.disabled = running || Boolean(p.blocked);
    plan = p.plan ? { add: p.plan.add, remove: p.plan.remove } : null;

    const part = packReviewBody(inst, p, { two, running });
    dupes = part.dupes;
    body.replaceChildren(usedFileHint(p.usedFile), ...part.nodes);
    m.el.tabIndex = -1;
    m.el.focus({ preventScroll: true }); // the window itself, not one of its sections
  };
  await load();
}

/** "Using X from your Downloads folder." under a review that read a pack zip the user downloaded. */
function usedFileHint(f) {
  return f ? h('div', { class: 'hint rv-using' }, f.from === 'downloads' ? `Using ${f.name} from your Downloads folder.` : `Using ${f.name}, which you downloaded from CurseForge.`) : null;
}

/**
 * The sections of a pack review (what pack:preview or pack2:updatePreview returned): versions, notices, what changes, configs and
 * what stays. `two`: the second pack's review. `combined`: one half of "Update both" (its window says once what is blocked, that a
 * backup is made, and whether the game is running). Returns { nodes, dupes } (dupes: the ticked "Mods you added that the pack now
 * includes", read when the update starts).
 */
function packReviewBody(inst, p, { two = false, combined = false, running = false } = {}) {
  const P = two ? inst.pack2 : inst.pack;
  const short = packShort(P.name);
  const mainShort = packShort(inst.pack.name);
  const older = p.older;
  const words = packReviewWords(older);
  // A row whose version isn't the one that ends up in the game: the other pack ships a newer copy of that mod.
  const notUsed = (r) => {
    if (r.usesSecond) return `${packShort(inst.pack2.name)}’s ${r.usesSecond === true ? 'copy' : r.usesSecond} is newer and is used instead`;
    if (r.usesMain) return `${mainShort}’s ${r.usesMain} is newer and is used instead`;
    return r.keptBySecond ? `The mod stays: ${packShort(inst.pack2.name)} ships it too` : null;
  };
  const modRow = (r, kind) => h('div', { class: `item rv-row ${kind}` },
    avatar({ icon: r.icon, title: r.title }, 'xs'),
    h('div', { style: { minWidth: 0 } }, h('div', { class: 'i-title ellipsis', title: r.title }, r.title), h('div', { class: `i-file ellipsis${notUsed(r) ? ' rv-notused' : ''}`, title: notUsed(r) || '' }, notUsed(r) || TYPES[r.type] || '')),
    kind === 'upd' && r.sameName ? h('div', { class: 'rv-ver ellipsis', title: `${r.toVersionName}: same file name, new contents` }, h('b', null, r.toVersionName), h('span', { class: 'faint' }, ' (new contents)'))
      : kind === 'upd' ? h('div', { class: 'rv-ver ellipsis', title: `${r.fromVersionName} → ${r.toVersionName}` }, h('span', { class: 'faint' }, r.fromVersionName || '?'), ' → ', h('b', null, r.toVersionName || '?'))
      : h('div', { class: 'rv-ver ellipsis' }, r.toVersionName || ''));
  const group = (title, cls, rows, render, open = true) => (rows.length ? h('details', { class: 'rv-group', open },
    h('summary', null, h('span', { class: `rv-dot ${cls}` }), `${title}`, h('span', { class: 'count' }, String(rows.length))),
    h('div', { class: 'list rv-list' }, rows.map(render))) : null);
  const dupes = p.covered.map((c) => ({ ...c, on: true }));
  const dupeGroup = dupes.length ? h('details', { class: 'rv-group', open: true },
    h('summary', null, h('span', { class: 'rv-dot del' }), 'Mods you added that the pack now includes', h('span', { class: 'count' }, String(dupes.length))),
    h('div', { class: 'hint', style: { margin: '0', padding: '8px 12px 6px' } }, "The pack ships these now. Ticked ones are removed so the pack's copy is used; untick one to keep yours (two copies of the same mod can stop the game from starting)."),
    h('div', { class: 'list rv-list' }, dupes.map((d) => h('label', { class: 'item rv-row', style: { gridTemplateColumns: '22px minmax(0, 1fr) auto', cursor: 'pointer' } },
      h('input', { type: 'checkbox', checked: true, 'aria-label': `Remove your copy of ${d.title}`, onchange: (e) => { d.on = e.target.checked; } }),
      h('div', { style: { minWidth: 0 } }, h('div', { class: 'i-title ellipsis', title: d.title }, d.title), h('div', { class: 'i-file ellipsis' }, d.fromTemplate ? `Added from the template “${d.fromTemplate}”` : 'Added by you')),
      h('span', { class: 'muted small' }, 'Remove my copy'))))) : null;
  const mine = p.config.replaced;
  const cfg = [
    ...mine.map((r) => [p.exact ? 'Your version is replaced' : 'Differs: replaced', 'warn', r]),
    ...p.config.changed.map((r) => ['Changed', 'warn', r]),
    ...p.config.added.map((r) => ['New', 'good', r]),
    ...p.config.restored.map((r) => ['Put back', 'good', r]),
    ...p.config.removed.map((r) => ['No longer shipped (kept)', 'plain', r]),
  ];
  const files = (n) => (n === 1 ? '1 config file' : `${n} config files`);
  // Your own config files that stay: one line with the count, the list behind "Show list".
  const keptList = h('div', { class: 'rv-cfg', hidden: true }, p.config.kept.map((r) => h('div', null, h('code', null, r))));
  const keptRow = p.config.kept.length ? h('div', { class: 'rv-cfg-kept' },
    h('div', null, h('span', { class: 'badge plain good' }, 'Yours is kept'), ` ${files(p.config.kept.length)}`,
      h('button', { class: 'btn ghost sm', type: 'button', onclick: (e) => { keptList.hidden = !keptList.hidden; e.currentTarget.textContent = keptList.hidden ? 'Show list' : 'Hide list'; } }, 'Show list')),
    keptList) : null;
  // A newer loader build is the one change outside the pack's own files: said near the top, not as a footnote.
  const loaderMove = two && p.loader ? `${LOADER[p.loader.from?.type] || p.loader.from?.type} ${p.loader.from?.version || ''} → ${p.loader.to?.version || ''}`.replace(/ {2,}/g, ' ') : null;
  const andLoader = loaderMove ? ' and the loader version' : '';
  const old = p.from.versionName || 'installed';
  const one = mine.length === 1;
  const listed = one ? 'It is listed first under Config files. Undo update brings it back.' : 'They are listed first under Config files. Undo update brings them back.';
  const mineNote = mine.length ? h('div', { class: 'notice warn rv-mine', style: { margin: 0 } }, icon('alert'), h('span', null, p.exact
    ? `${files(mine.length)} that ${p.to.versionName} changes or adds ${one ? 'is' : 'are'} also different on this computer (changed by you or by the game) and will be replaced. ${listed}`
    : `${files(mine.length)} here ${one ? 'differs' : 'differ'} from ${p.to.versionName} and will be replaced. ${listed}`)) : null;
  const exactHow = p.missing?.fileName ? `download ${p.missing.fileName} from CurseForge and open this again` : `open this again once the ${old} pack file can be read`;
  const fileOf = two ? `the ${short} ${old} pack file` : `the ${old} pack file`;
  const inexact = p.exact ? null : h('div', { class: 'notice info', style: { margin: 0 } }, icon('info'), h('span', { class: 'grow' },
    p.missing?.noFile ? `Junction doesn't have ${fileOf}` : `Junction couldn't read ${fileOf}`,
    `, so this compares with the files in your instance now. It can't tell which config files the pack changed, so every one that differs is replaced. For an exact comparison that keeps your version of the files the pack didn't change, ${exactHow}.`,
    p.missing && !p.missing.noFile ? ` ${p.missing.why || ''}` : null),
    p.missing?.pageUrl ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => call('shell:open', p.missing.pageUrl) }, icon('external', 13), 'Open on CurseForge') : null);
  // The second pack never changes Minecraft or the loader type (p.blocked says why); its loader build is a line of its own.
  const gameChange = !two && (p.to.mcVersion !== p.from.mcVersion || p.to.loader?.type !== p.from.loader?.type || p.to.loader?.version !== p.from.loader?.version);
  const mainHas = (n) => `${n} ${n === 1 ? 'file' : 'files'} ${mainShort} also ships: ${mainShort}'s copy is used`;
  const nodes = [
    h('div', { class: 'rv-head' },
      h('span', { class: 'vpill' }, p.from.versionName || '?'), icon('arrowLeft', 14), h('span', { class: `vpill ${older ? '' : 'new'}` }, p.to.versionName), releaseBadge(p.to.releaseType),
      h('span', { class: 'muted small' }, `${p.updated.length} ${words.movedCount} · ${p.added.length} added · ${p.removed.length} removed · ${p.unchanged} unchanged${p.skipped ? ` · ${p.skipped} not used (your copy or ${mainShort}'s stays)` : ''}`)),
    loaderMove && !combined ? h('div', { class: 'notice info rv-loader', style: { margin: 0 } }, icon('info'),
      h('span', null, h('b', null, `The loader changes: ${loaderMove}.`), ` ${shortNames(p.loader.reason, [inst.pack.name, P.name])}`)) : null,
    p.blocked && !combined ? h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), shortNames(p.blocked, [inst.pack.name, P.name])) : null,
    gameChange ? h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'),
      `This version moves to Minecraft ${p.to.mcVersion} with ${LOADER[p.to.loader?.type] || p.to.loader?.type} ${p.to.loader?.version || ''} (you have ${p.from.mcVersion}, ${loaderLabel(inst)}). Make a copy of your worlds first. ${words.gameChange}`) : null,
    inexact,
    mineNote,
    group(words.moved, 'upd', p.updated, (r) => modRow(r, 'upd')),
    group('Added by the pack', 'add', p.added, (r) => modRow(r, 'add')),
    group('Removed by the pack', 'del', p.removed, (r) => modRow(r, 'del')),
    dupeGroup,
    sharedGroup(inst, p.shared),
    two && p.mainCovers?.length ? h('details', { class: 'rv-group' },
      h('summary', null, h('span', { class: 'rv-dot cfg' }), `Not added: ${mainShort} has it`, h('span', { class: 'count' }, String(p.mainCovers.length))),
      h('div', { class: 'rv-cfg' }, p.mainCovers.map((t) => h('div', null, t)))) : null,
    two && p.yoursKept?.length ? h('details', { class: 'rv-group' },
      h('summary', null, h('span', { class: 'rv-dot cfg' }), 'Not added: you have your own copy', h('span', { class: 'count' }, String(p.yoursKept.length))),
      h('div', { class: 'rv-cfg' }, p.yoursKept.map((y) => h('div', null, yourCopyLine(y, `${short} ${p.to.versionName}`))))) : null,
    cfg.length || keptRow || p.config.same ? h('details', { class: 'rv-group', open: mine.length > 0 },
      h('summary', null, h('span', { class: 'rv-dot cfg' }), 'Config files', h('span', { class: 'count' }, String(cfg.length + p.config.kept.length)), p.config.same ? h('span', { class: 'muted small' }, `${p.config.same} unchanged`) : null),
      h('div', { class: 'rv-cfg' }, cfg.map(([k, cls, r]) => h('div', null, h('span', { class: `badge plain ${cls}` }, k), h('code', null, r)))), keptRow) : null,
    h('div', { class: 'rv-keep' },
      inst.pack2 && !combined ? h('div', null, icon('info', 14), MODFIX_AFTER_NOTE) : null,
      two && p.shared?.some((r) => r.switches) ? h('div', { class: 'rv-additions' }, icon('check', 14), `Apart from the mods both packs ship (listed above), only ${short}'s own files${andLoader} change.${p.keptAdditions ? ' The files you added yourself are not touched.' : ''}`)
        : two && combined ? h('div', { class: 'rv-additions' }, icon('check', 14), `This part only changes ${short}'s own files.${p.keptAdditions ? ' The files you added yourself are not touched.' : ''}`)
        : two ? h('div', { class: 'rv-additions' }, icon('check', 14), `Only ${short}'s own files${andLoader} change. ${mainShort}'s files${p.keptAdditions ? ' and the files you added yourself' : ''} are not touched.`)
        : h('div', { class: 'rv-additions' }, icon('check', 14), additionsLine(p.keptAdditions, p.covered.length)),
      two && p.blockedFiles?.length ? h('div', { class: 'warn' }, icon('alert', 14), `${p.blockedFiles.length} new ${p.blockedFiles.length === 1 ? 'file' : 'files'} can only be downloaded from CurseForge by you. Junction shows you which and watches your Downloads folder.`) : null,
      two && p.mainTakes?.length ? h('div', null, icon('info', 14), `${p.mainTakes.length === 1 ? `${p.mainTakes[0]} goes from ${short}'s layer` : `${p.mainTakes.length} of ${short}'s files go from its layer`}: the new ${mainShort} ships ${p.mainTakes.length === 1 ? 'it' : 'them'} too, in the same or a newer version${p.mainTakes.length > 1 ? ` (${p.mainTakes.slice(0, 4).join(', ')}${p.mainTakes.length > 4 ? '…' : ''})` : ''}.`) : null,
      two && p.mainReturns?.length ? h('div', null, icon('info', 14), `${mainShort}'s own copy of ${p.mainReturns.slice(0, 4).join(', ')}${p.mainReturns.length > 4 ? ` and ${p.mainReturns.length - 4} more` : ''} is put back: ${short}'s copy goes.`) : null,
      two && p.mainConfigs ? h('div', null, icon('check', 14), `${p.mainConfigs} config ${p.mainConfigs === 1 ? 'file' : 'files'} ${mainShort} also ships: the main pack's version stays.`) : null,
      two && p.mainCovers?.length ? h('div', null, icon('check', 14), `${mainHas(p.mainCovers.length)}.`) : null,
      two && (p.notAdded?.length || p.notAddedConfigs) ? h('div', null, icon('info', 14), `${missingText({ files: p.notAdded?.length || 0, configs: p.notAddedConfigs || 0 })} of ${short} that ${(p.notAdded?.length || 0) + (p.notAddedConfigs || 0) === 1 ? "isn't" : "aren't"} here now ${(p.notAdded?.length || 0) + (p.notAddedConfigs || 0) === 1 ? 'stays' : 'stay'} out. "Add missing files" on the Settings tab adds them, with its own review.`) : null,
      p.config.kept.length ? h('div', { class: 'rv-configs-kept' }, icon('check', 14), p.config.kept.length === 1
        ? "1 config file that differs on this computer stays as it is: the pack didn't change it between these versions."
        : `${p.config.kept.length} config files that differ on this computer stay as they are: the pack didn't change them between these versions.`) : null,
      p.keptDisabled.length ? h('div', null, icon('check', 14), `${p.keptDisabled.length === 1 ? `1 ${two ? short : 'pack'} mod you turned off stays off` : `${p.keptDisabled.length} ${two ? short : 'pack'} mods you turned off stay off`}: ${p.keptDisabled.slice(0, 4).join(', ')}${p.keptDisabled.length > 4 ? '…' : ''}`) : null,
      ...(p.replacedChanged || []).map((c) => h('div', { class: 'warn' }, icon('alert', 14), c.by
        ? `${c.title}: your changed file is replaced with ${packShort(c.by)}'s copy, the newer of the two packs'.`
        : c.replaced ? `${c.title}: your changed file is replaced with the pack's version.`
        : `${c.title}: your changed file is removed, because ${p.to.versionName} no longer includes it.`)),
      combined ? null : h('div', null, icon('info', 14), 'Mods, resource packs, shaders, configs and every other file the pack overwrites are backed up first, so you can undo this.')),
    running && !combined ? h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), 'Minecraft is running from this instance. Close the game first.') : null];
  return { nodes, dupes };
}

// ---------------------------------------------------------------- "Update both" (two linked packs)
/**
 * One review for updating both packs, then one task with one backup, so one Undo puts both back. The main pack's part comes first
 * (exactly its own review); the second pack's part is worked out against the main pack's new files. Blocked, with the reason, when
 * either new version would move the instance to another Minecraft version or loader type: the pack that is fine on its own can still
 * be updated alone from here. `targets` = { main: { id, versionNumber }, second: { id, versionNumber } }.
 */
/** The two update checks' results as bothReviewDialog's targets. */
function bothTargets(u, u2) {
  return { main: { id: String(u.versionId), versionNumber: u.versionName }, second: { id: String(u2.versionId), versionNumber: u2.versionName } };
}

async function bothReviewDialog(inst, targets) {
  if (!inst.pack || !inst.pack2 || !targets?.main?.id || !targets?.second?.id) return;
  const ms = packShort(inst.pack.name);
  const ss = packShort(inst.pack2.name);
  const body = h('div', { class: 'pack-review both-review' }, loading('Reading the new versions of both packs…'));
  const running = state.running.get(inst.id) === 'running';
  let p = null;
  let dupes = [];
  let panel = null;
  let closed = false;
  let applied = false;
  const m = modal({
    title: `Update ${inst.pack.name} and ${inst.pack2.name}`,
    body: [body],
    actions: [
      { label: 'Cancel', class: 'ghost' },
      { label: 'Update both', class: 'primary', icon: 'arrowUp', disabled: true, onClick: async () => {
        if (!p) return true;
        const r = await callPack('pack2:bothApply', inst.id, targets.main.id, targets.second.id, {
          exactMain: p.main.exact, exactSecond: p.second.exact, expect: p.second.plan ? { add: p.second.plan.add, remove: p.second.plan.remove } : null,
          removeCovered: dupes.filter((d) => d.on).map((d) => d.rel), keepCovered: dupes.filter((d) => !d.on).map((d) => d.rel),
        });
        if (r.cancelled) return true;
        applied = true;
        await handleInstallResult({ ...r, installed: [] }, inst.id);
        if (!r.blockedSession) setTimeout(() => afterModChange(inst.id), 0);
        if (r.removedCovered?.length) toast(`Removed your own copy of ${r.removedCovered.slice(0, 3).join(', ')}${r.removedCovered.length > 3 ? ` and ${r.removedCovered.length - 3} more` : ''}: ${ms} includes ${r.removedCovered.length === 1 ? 'it' : 'them'} now.`, 'info', 9000);
        if (r.keptDuplicates?.length) toast(`Kept your own copy of ${r.keptDuplicates.slice(0, 3).join(', ')}${r.keptDuplicates.length > 3 ? ` and ${r.keptDuplicates.length - 3} more` : ''}: ${r.keptDuplicates.length === 1 ? 'it is' : 'they are'} in ${ms} too now.`, 'info', 9000);
        toast(`${ms} is on ${p.main.to.versionName} and ${ss} on ${p.second.to.versionName}${r.loader ? `, now on ${LOADER[r.loader.type] || r.loader.type} ${r.loader.version || ''}` : ''}. Use "Undo both updates" if something breaks.`, 'good', 9000);
        go('instance', { id: inst.id });
      } },
    ],
    onClose: () => { closed = true; panel?.stop(); if (p?.main?.relabelled && !applied && state.view === 'instance' && state.params?.id === inst.id) go('instance', { ...state.params, reviewBoth: undefined }); },
  });
  m.el.style.width = 'min(920px, 100%)';
  const goBtn = m.el.querySelectorAll('.m-foot .btn')[1];
  // Updating one pack on its own, from the blocked notice: this window closes and that pack's own review opens.
  const alone = (layer, id, versionNumber) => h('button', { class: 'btn sm', type: 'button', onclick: () => { m.close(); packReviewDialog(inst, { id, versionNumber }, layer); } },
    icon('arrowUp', 14), `Update ${layer === 'pack2' ? ss : ms} on its own`);
  const part = (n, name, second, review, nodes, note) => h('section', { class: `both-part${second ? ' second' : ''}` },
    h('div', { class: 'both-title' },
      h('span', { class: 'both-num' }, String(n)), h('b', { class: 'ellipsis', title: name }, name),
      h('span', { class: 'badge plain' }, second ? 'Second pack' : 'Main pack')),
    note ? h('div', { class: 'hint' }, note) : null,
    ...nodes);
  const load = async () => {
    let r;
    try { r = await call('pack2:bothPreview', inst.id, targets.main.id, targets.second.id); } catch (e) { body.replaceChildren(h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), e.message)); return; }
    if (closed) return;
    panel?.stop(); panel = null;
    if (r.blockedPack) {
      // Update both stays off until the zip is here; then the review replaces this.
      goBtn.disabled = true;
      panel = blockedPackPanel(r.blockedPack, () => { body.replaceChildren(loading('Found it. Reading the new versions of both packs…')); load(); });
      body.replaceChildren(panel.el);
      return;
    }
    p = r;
    const blocked = [p.blocked.main, p.blocked.second].filter(Boolean);
    const names = [inst.pack.name, inst.pack2.name];
    goBtn.disabled = running || blocked.length > 0;
    goBtn.replaceChildren(icon('arrowUp'), 'Update both');
    const canAlone = p.alone && (p.alone.main || p.alone.second);
    const refusal = blocked.length ? h('div', { class: 'notice warn both-blocked', style: { margin: 0 } }, icon('alert'), h('div', { class: 'grow' },
      h('div', null, h('b', null, 'These two versions can’t be updated together. '), blocked.map((b) => shortNames(b, names)).join(' ')),
      canAlone ? h('div', { class: 'row wrap', style: { gap: '8px', marginTop: '8px' } },
        p.alone.main ? alone('pack', p.alone.main, p.main.to.versionName) : null,
        p.alone.second ? alone('pack2', p.alone.second, p.second.to.versionName) : null) : null)) : null;
    if (p.early) { body.replaceChildren(refusal); return; } // going by the listings: nothing was downloaded, nothing to compare
    const main = packReviewBody(inst, p.main, { combined: true });
    const second = packReviewBody(inst, p.second, { two: true, combined: true });
    dupes = main.dupes;
    body.replaceChildren(
      ...(p.usedFiles || []).map((f) => usedFileHint(f)),
      refusal,
      running ? h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), 'Minecraft is running from this instance. Close the game first.') : null,
      p.loader ? h('div', { class: 'notice info', style: { margin: 0 } }, icon('info'), `After both updates the loader is ${LOADER[p.loader.to?.type] || p.loader.to?.type} ${p.loader.to?.version || ''} (now ${LOADER[p.loader.from?.type] || p.loader.from?.type} ${p.loader.from?.version || ''}): ${shortNames(p.loader.reason, names)}`) : null,
      part(1, inst.pack.name, false, p.main, main.nodes, null),
      part(2, inst.pack2.name, true, p.second, second.nodes, `Worked out against ${ms} ${p.main.to.versionName}: where both ship a mod, the newer copy of the two is used.`),
      h('div', { class: 'rv-keep' },
        h('div', null, icon('info', 14), 'One backup of both packs’ mods, resource packs, shaders, configs and every other file they overwrite is made first, so one Undo puts both back.'),
        h('div', null, icon('info', 14), `${ms} is updated first, then ${ss}. If either part fails, both packs are put back as they were.`),
        h('div', null, icon('info', 14), MODFIX_AFTER_NOTE)));
    m.el.tabIndex = -1;
    m.el.focus({ preventScroll: true });
  };
  await load();
}

// ---------------------------------------------------------------- Settings → Modpack
function packSettingsSection(inst) {
  const info = packUi.info.get(inst.id);
  // Its update status, like the second pack's row; with two packs that both have a new version, "Update both" too.
  const status = h('span', { class: 'faint' }, ' · Checking for updates…');
  const bothBtn = h('button', { class: 'btn primary', type: 'button', hidden: true }, icon('layers'), 'Update both…');
  const mainCheck = call('pack:checkUpdate', inst.id);
  mainCheck.then((u) => {
    if (!u) { status.className = 'ps2-ok'; status.textContent = ' · Up to date'; return; }
    status.className = 'ps2-new';
    status.replaceChildren(' · ', h('button', { class: 'linkish', type: 'button', title: `Review ${packShort(inst.pack.name)} ${u.versionName}`, onclick: () => packReviewDialog(inst, { id: u.versionId, versionNumber: u.versionName }) }, `${u.versionName} available`));
  }).catch(() => { status.className = 'faint'; status.textContent = " · Couldn't check for updates"; });
  const second = inst.pack2 ? secondPackSettings(inst) : null;
  if (second) {
    Promise.all([mainCheck, second.check]).then(([u, u2]) => {
      if (!u || !u2) return;
      bothBtn.hidden = false;
      bothBtn.title = `${packShort(inst.pack.name)} ${u.versionName} and ${packShort(inst.pack2.name)} ${u2.versionName} in one review, with one backup and one Undo`;
      bothBtn.onclick = () => bothReviewDialog(inst, bothTargets(u, u2));
    }).catch(() => {});
  }
  return h('div', { class: 'section pack-settings' }, h('h3', null, 'Modpack'),
    h('p', null, `This instance follows ${inst.pack.name}. The pack decides the Minecraft version, the loader and its own mods; you can add your own on top.`),
    h('div', { class: 'ps-installed' },
      avatar({ icon: info?.icon || inst.iconSrc || inst.icon, title: inst.pack.name }, 'sm'),
      h('div', { class: 'grow', style: { minWidth: 0 } },
        h('div', { class: 'i-title ellipsis' }, inst.pack.name, inst.pack2 ? h('span', { class: 'badge plain', style: { marginLeft: '8px' } }, 'Main pack') : null),
        h('div', { class: 'muted small' }, `Version ${inst.pack.versionName || '?'} · ${SRC[inst.pack.source]}`, status)),
      h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap', justifyContent: 'flex-end' } }, bothBtn,
        h('button', { class: 'btn', type: 'button', onclick: () => switchVersionDialog(inst) }, icon('refresh'), 'Change version'))),
    second?.el || null,
    h('div', { class: 'ps-actions' },
      psAction('Repair', 'Downloads any pack file that is missing or damaged again. Your additions and configs are left alone.', h('button', { class: 'btn', type: 'button', onclick: () => repairFlow(inst) }, icon('refresh'), 'Repair')),
      psAction('Reinstall modpack', `Resets the pack's mods and configs to ${inst.pack.versionName}. A backup is made first.`, h('button', { class: 'btn', type: 'button', onclick: () => reinstallDialog(inst) }, icon('download'), 'Reinstall…')),
      psAction('Unlink modpack', 'Turns this into a normal instance. Everything can be edited, including the loader and Minecraft version, but there are no more pack updates.', h('button', { class: 'btn danger', type: 'button', onclick: () => unlinkDialog(inst) }, icon('x'), 'Unlink…'))));
}

function psAction(title, text, btn) {
  return h('div', { class: 'ps-row' }, h('div', { class: 'grow' }, h('div', { class: 'i-title' }, title), h('div', { class: 'muted small' }, text)), btn);
}

async function unlinkDialog(inst) {
  const ok = await confirmDialog(`Unlink ${inst.pack.name}?`,
    `${inst.name} becomes a normal instance: you can update, remove and replace every mod, and change the loader and Minecraft version. There will be no more updates from ${inst.pack.name}, and this can't be turned back on. Nothing is deleted.`,
    'Unlink', true);
  if (!ok) return;
  try { await call('pack:unlink', inst.id); toast(`${inst.name} is now a normal instance`, 'good'); go('instance', { id: inst.id, tab: 'settings' }); } catch (e) { toast(e.message, 'error'); }
}

function reinstallDialog(inst) {
  let keep = true;
  const opt = (value, title, text) => h('label', { class: 'ps-choice' },
    h('input', { type: 'radio', name: 'keep', checked: keep === value, onchange: () => { keep = value; } }),
    h('div', null, h('div', { class: 'i-title' }, title), h('div', { class: 'muted small' }, text)));
  modal({
    title: `Reinstall ${inst.pack.name} ${inst.pack.versionName || ''}`,
    body: [
      h('p', { style: { margin: 0, color: 'var(--muted)', lineHeight: 1.5 } }, "Every pack file is downloaded again and the pack's config files are put back. Pack mods you turned off are turned back on. Your worlds are not touched. A backup is made first, so you can undo this."),
      opt(true, 'Keep my additions', 'Mods, resource packs and shaders you added yourself stay.'),
      opt(false, 'Remove my additions', 'Only the modpack is left, exactly as its author made it.'),
    ],
    actions: [
      { label: 'Cancel', class: 'ghost' },
      { label: 'Reinstall', class: 'primary', icon: 'download', onClick: async () => {
        const r = await callPack('pack:apply', inst.id, inst.pack.versionId, { action: 'reinstall', keepAdditions: keep });
        if (r.cancelled) return true;
        await handleInstallResult({ ...r, installed: [] }, inst.id);
        if (!r.blockedSession) setTimeout(() => afterModChange(inst.id), 0);
        toast(`Reinstalled ${inst.pack.name}. Use "Undo reinstall" if you need anything back.`, 'good', 8000);
        go('instance', { id: inst.id });
      } },
    ],
  });
}
