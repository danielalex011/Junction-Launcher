'use strict';
// The Library page (instance cards). Plain script: shares one global scope with the other src/renderer files (load order is in index.html).

// ---------------------------------------------------------------- library
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
/** The orders offered in the Library. Instances that tie stay in the order they come in: last played first. */
const LIBRARY_SORTS = {
  played: { label: 'Last played' },
  name: { label: 'Name', compare: (a, b) => byName(a.name, b.name) },
  version: { label: 'Minecraft version', compare: (a, b) => byName(b.mcVersion, a.mcVersion) }, // newest first
  playtime: { label: 'Playtime', compare: (a, b) => (b.playtimeMs || 0) - (a.playtimeMs || 0) },
};
let libraryQuery = ''; // kept while Junction is open, so a redraw or a look at an instance doesn't lose it

/** The instances that have every typed word somewhere in their name, loader, Minecraft version, modpack or group. */
function searchLibrary(list, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter((i) => {
    const text = [i.name, instSubtitle(i), i.pack?.name, i.pack2?.name, i.group].filter(Boolean).join(' ').toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

async function renderLibrary(_p, token) {
  const [list, badges, added] = await Promise.all([call('inst:list'), call('home:badges').catch(() => ({})), call('inst:addedCounts').catch(() => ({}))]); // badges: cached update info, no network
  if (stale(token)) return;
  for (const i of list) if (i.state) state.running.set(i.id, i.state);
  const head = h('div', { class: 'page-head' },
    h('h1', null, 'Library'),
    list.length > 1 ? h('button', { class: 'btn', type: 'button', title: 'Sort your instances into groups', onclick: () => groupDialog() }, icon('grid'), 'New group') : null,
    h('button', { class: 'btn', type: 'button', onclick: (e) => importMenu(e.currentTarget) }, icon('login'), 'Import'),
    h('button', { class: 'btn primary', type: 'button', onclick: () => newInstanceDialog() }, icon('plus'), 'New instance'));
  let body;
  let toolbar = null;
  if (!list.length) {
    body = h('div', { class: 'empty' },
      h('h2', null, 'No instances yet'),
      h('div', null, 'Make your own, install a modpack from Modrinth or CurseForge, or bring instances over from another launcher.'),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn primary lg', type: 'button', onclick: () => newInstanceDialog() }, icon('plus'), 'Create an instance'),
        h('button', { class: 'btn lg', type: 'button', onclick: () => go('browse', { type: 'modpack' }) }, icon('box'), 'Browse modpacks'),
        h('button', { class: 'btn lg', type: 'button', onclick: () => importFromLaunchers() }, icon('login'), 'Import from another launcher')));
  } else {
    const sortBy = () => (LIBRARY_SORTS[state.settings?.librarySort] ? state.settings.librarySort : 'played');
    const groups = libraryGroups(list, (inst) => {
      const chips = [updateBadge(inst.id, badges[inst.id]), inst.pack ? sourceBadge(inst.pack.source === 'file' ? 'file' : inst.pack.source) : null, addedBadge(inst, added[inst.id])].filter(Boolean);
      const played = !inst.lastPlayed ? 'Never played' : sortBy() === 'playtime' ? `${fmtDuration(inst.playtimeMs)} played` : agoShort(inst.lastPlayed);
      const playedTip = inst.lastPlayed ? `Last played ${ago(inst.lastPlayed)}` : '';
      const crowded = chips.length >= 2; // with several chips the played text moves up under the name, so nothing in the footer is cut off
      const sub = crowded ? `${instSubtitle(inst)} · ${played}` : instSubtitle(inst);
      return h('div', { class: `card${isCombined(inst) ? ' combined' : ''}`, onclick: () => go('instance', { id: inst.id }), oncontextmenu: (e) => instanceContextMenu(e, inst) },
        h('div', { class: 'c-top' }, instAvatar(inst),
          h('div', { class: 'grow' },
            h('div', { class: 'c-name', title: inst.name }, inst.name),
            h('div', { class: 'c-sub', title: playedTip && crowded ? `${sub} (${playedTip})` : sub }, sub))),
        h('div', { class: 'c-foot' },
          h('span', { class: 'row chips' }, state.running.get(inst.id) === 'running' ? h('span', { class: 'state-dot' }) : null,
            ...chips,
            crowded ? null : h('span', { class: 'ellipsis', title: playedTip }, played)),
          playButton(inst, 'sm')));
    }, () => {
      const found = searchLibrary(list, libraryQuery);
      const { compare } = LIBRARY_SORTS[sortBy()];
      return { items: compare ? found.sort(compare) : found, searching: Boolean(libraryQuery.trim()) };
    });
    body = groups.el;
    if (list.length > 1) {
      const count = h('span', { class: 'hint' });
      const redraw = () => {
        count.textContent = libraryQuery.trim() ? `${searchLibrary(list, libraryQuery).length} of ${list.length}` : '';
        groups.draw();
      };
      toolbar = h('div', { class: 'toolbar' },
        h('div', { class: 'search', style: { maxWidth: '320px' } }, icon('search'),
          h('input', { type: 'search', id: 'lib-search', value: libraryQuery, placeholder: 'Search your instances', 'aria-label': 'Search your instances', oninput: (e) => { libraryQuery = e.target.value; redraw(); } })),
        h('label', { class: 'group-by' }, 'Sort by',
          select(Object.entries(LIBRARY_SORTS).map(([value, s]) => ({ value, label: s.label })), sortBy(), (v) => {
            state.settings = Object.assign(state.settings || {}, { librarySort: v });
            call('settings:set', { librarySort: v }).catch((e) => toast(e.message, 'error'));
            redraw();
          })),
        count);
      redraw();
    } else if (libraryQuery) { libraryQuery = ''; groups.draw(); } // no search box to clear it with
  }
  const typing = document.activeElement?.id === 'lib-search' ? document.activeElement.selectionStart : null; // the page also redraws by itself, e.g. when a game stops
  view().replaceChildren(h('div', { class: 'page page-full' }, head, toolbar, body));
  if (typing !== null && toolbar) { const box = $('#lib-search'); box.focus(); box.setSelectionRange(typing, typing); }
}

function importMenu(anchor) {
  popupMenu(anchor, [
    { label: 'Modpack file (.mrpack / CurseForge .zip)', icon: 'file', onClick: () => importPackFile() },
    { label: 'Instances from other launchers…', icon: 'folder', onClick: () => importFromLaunchers() },
  ]);
}

/** One sentence for a pack install that left files behind: how many, which, never a URL or an HTML page. */
function failedSummary(list) {
  const n = list.length;
  const names = list.slice(0, 5).map((f) => f.name).join(', ') + (n > 5 ? `, and ${n - 5} more` : '');
  return `${n} file${n === 1 ? '' : 's'} couldn't be downloaded: ${names}. Open the instance to retry them.`;
}

/** The notice at the top of an instance: files that failed to download, with a button to try again. */
function failedNotice(inst, list, onChanged) {
  const n = list.length;
  const reasons = [...new Set(list.map((f) => f.error).filter(Boolean))];
  const names = list.slice(0, 8).map((f) => f.name).join(', ') + (n > 8 ? `, and ${n - 8} more` : '');
  const btn = h('button', { class: 'btn sm primary', type: 'button', onclick: async () => {
    btn.disabled = true;
    try {
      const r = await call('content:retryFailed', inst.id);
      if (r.failed.length) toast(`${r.fixed.length ? `${r.fixed.length} downloaded, but ` : ''}${r.failed.length} still can't be downloaded. Try again in a few minutes.`, 'warn', 8000);
      else toast(`Downloaded ${r.fixed.length} file${r.fixed.length === 1 ? '' : 's'}`, 'good');
      onChanged();
    } catch (e) { toast(e.message, 'error'); btn.disabled = false; }
  } }, icon('refresh'), 'Retry failed downloads');
  return h('div', { class: 'notice warn' }, icon('alert'),
    h('div', { class: 'grow' },
      h('div', null, `${n} file${n === 1 ? '' : 's'} couldn't be downloaded`),
      h('div', { class: 'hint' }, names),
      reasons.length ? h('div', { class: 'hint' }, reasons.join(' · ')) : null),
    btn);
}

async function repairFlow(inst) {
  try {
    const r = await callPack('pack:repair', inst.id);
    if (r.cancelled) return;
    const fixed = r.repaired.length + r.restored.length;
    if (fixed) toast(`Repaired ${fixed} file${fixed === 1 ? '' : 's'} of ${inst.pack.name}`, r.failed.length ? 'warn' : 'good');
    else if (!r.failed.length && !r.blocked.length) toast(`Nothing to repair: all ${r.checked} pack files are in place.`, 'good');
    if (r.failed.length) toast(failedSummary(r.failed), 'warn', 10000);
    for (const w of (r.warnings || []).slice(0, 3)) toast(w, 'warn', 7000);
    if (r.blockedSession) blockedDialog(r.blockedSession, inst.id);
    if (state.view === 'instance' && state.params.id === inst.id) go('instance', state.params);
  } catch (e) { toast(e.message, 'error'); }
}

async function handleInstallResult(r, instId) {
  if (!r) return;
  const n = r.installed?.length || 0;
  const deps = Math.max(0, n - 1);
  if (r.instance && !instId) toast(`Installed ${r.instance.name}`, 'good');
  else if (n) toast(`Installed ${r.installed[0].title}${deps ? ` + ${deps} dependenc${deps > 1 ? 'ies' : 'y'}` : ''}`, 'good');
  else if (r.skipped?.length && !r.blocked?.length) toast(`${r.skipped[0].title}: ${r.skipped[0].reason}`, 'info');
  if (r.failed?.length) toast(failedSummary(r.failed), 'warn', 10000);
  for (const w of (r.warnings || []).slice(0, 4)) toast(w, 'warn', 7000);
  if (r.blockedSession) blockedDialog(r.blockedSession, instId || r.instance?.id);
}

async function importPackFile(filePath) {
  try {
    let r = await call('pack:importFile', filePath || null);
    if (r?.confirmUnknown) {
      if (!(await unknownFilesDialog(r.confirmUnknown))) return;
      r = await call('pack:importFile', r.file, true);
    }
    if (!r) return;
    await handleInstallResult(r);
    go('instance', { id: r.instance.id });
  } catch (e) { toast(e.message, 'error'); }
}
