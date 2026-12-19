'use strict';
// The Worlds tab of the instance page: the worlds in saves/, and one world's data packs and the mods it was saved with.
// Plain script: shares one global scope with the other src/renderer files (load order is in index.html).
// level.dat is only read (core/worlds.js); data packs are switched by moving files, only while the game is closed.

const WORLD_SHOWN = 10; // missing / turned-off mods listed before the rest folds away
const WORLD_MODES = { survival: 'Survival', creative: 'Creative', adventure: 'Adventure', spectator: 'Spectator', hardcore: 'Hardcore' };

function worldIcon(w, size = 40) {
  return w.icon
    ? h('img', { class: 'world-icon', src: w.icon, alt: '', width: size, height: size })
    : h('span', { class: 'world-icon world-icon-none', style: { width: `${size}px`, height: `${size}px` } }, icon('globe', Math.round(size / 2)));
}

function worldFacts(w) {
  return [WORLD_MODES[w.gameMode] || null, w.version ? `Minecraft ${w.version}` : null, w.lastPlayed ? `played ${ago(w.lastPlayed)}` : null, w.size != null ? fmtBytes(w.size) : null]
    .filter(Boolean).join(' · ');
}

async function renderWorldsTab(inst, root, params, token) {
  if (params.world) { await renderWorldDetail(inst, root, String(params.world), token); return; }
  root.replaceChildren(loading('Reading worlds…'));
  let list;
  try { list = await call('worlds:list', inst.id); } catch (e) { root.replaceChildren(h('div', { class: 'notice warn' }, icon('alert'), e.message)); return; }
  if (stale(token)) return;
  const toolbar = h('div', { class: 'toolbar' },
    h('button', { class: 'btn', type: 'button', onclick: () => call('inst:openFolder', inst.id, 'saves') }, icon('folder'), 'Saves folder'),
    h('button', { class: 'btn', type: 'button', onclick: () => call('worlds:showBackup', inst.id) }, icon('archive'), 'World backups'));
  if (!list.length) {
    root.replaceChildren(toolbar, h('div', { class: 'empty' }, h('h2', null, 'No worlds yet'), h('div', null, 'Worlds you create in Minecraft show up here.')));
    return;
  }
  root.replaceChildren(toolbar, h('div', { class: 'list world-list' }, list.map((w) => h('button', {
    class: 'item world-row', type: 'button', title: w.folder,
    onclick: () => go('instance', { id: inst.id, tab: 'worlds', world: w.folder }),
  },
  worldIcon(w),
  h('div', { style: { minWidth: 0 } },
    h('div', { class: 'i-title ellipsis' }, w.name),
    w.name !== w.folder || !w.readable ? h('div', { class: 'i-file ellipsis' }, w.name !== w.folder ? `Folder: ${w.folder}` : "level.dat couldn't be read") : null,
    w.warning ? h('div', { class: `i-file world-warn ${w.warning.level}` }, icon('alert', 13), w.warning.text) : null),
  h('span', { class: 'muted small' }, WORLD_MODES[w.gameMode] || ''),
  h('span', { class: 'muted small' }, w.lastPlayed ? ago(w.lastPlayed) : ''),
  h('span', { class: 'muted small' }, fmtBytes(w.size))))));
}

async function renderWorldDetail(inst, root, folder, token) {
  root.replaceChildren(loading('Reading the world…'));
  let w;
  try { w = await call('worlds:details', inst.id, folder); } catch (e) {
    root.replaceChildren(worldBackButton(inst), h('div', { class: 'notice warn' }, icon('alert'), e.message));
    return;
  }
  if (stale(token)) return;
  const reload = () => { if (!stale(token)) renderWorldDetail(inst, root, folder, token); };
  const busy = w.running || w.open;
  const backupNote = h('div');
  const backupBtn = h('button', {
    class: 'btn', type: 'button', disabled: busy,
    title: busy ? 'Close the game first, so the backup has everything saved' : 'Zip this world into the instance\'s backups folder',
    onclick: async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const r = await call('worlds:backup', inst.id, folder);
        const name = r.file.split(/[\\/]/).pop();
        toast(`Backed up "${w.name}" (${fmtBytes(r.bytes)})`, 'good');
        backupNote.replaceChildren(h('div', { class: 'notice info' }, icon('check'),
          h('div', { class: 'grow' }, `Saved as ${name} in this instance's backups folder. To restore it, unzip it into the saves folder.`),
          h('button', { class: 'btn sm', type: 'button', onclick: () => call('worlds:showBackup', inst.id, name) }, 'Show')));
      } catch (err) { if (!/cancel/i.test(err.message)) toast(err.message, 'error'); }
      if (document.body.contains(btn)) btn.disabled = false;
    },
  }, icon('archive'), 'Back up');

  root.replaceChildren(
    worldBackButton(inst),
    w.warning ? h('div', { class: `notice ${w.warning.level}` }, icon('alert'), h('div', { class: 'grow' },
      h('div', null, w.warning.text),
      w.warning.level === 'bad' ? h('div', { class: 'hint' }, [w.gameMode === 'hardcore' ? 'This is a Hardcore world: if the upgrade goes wrong, there is no second try.' : null,
        w.mods.list.some((m) => m.status === 'missing') ? 'Some of its mods are missing here too (see below).' : null].filter(Boolean).join(' ')) : null)) : null,
    h('div', { class: 'world-head' },
      worldIcon(w, 64),
      h('div', { class: 'grow', style: { minWidth: 0 } },
        h('h2', { class: 'ellipsis', title: w.folder }, w.name),
        w.name !== w.folder ? h('div', { class: 'small faint ellipsis world-folder', style: { marginBottom: '4px' } }, `Folder: ${w.folder}`) : null,
        h('div', { class: 'muted' }, worldFacts(w)),
        w.modpack ? h('div', { class: 'small faint', style: { marginTop: '4px' } }, `Saved with ${w.modpack.name}${w.modpack.version ? ` ${w.modpack.version}` : ''}`) : null),
      h('button', { class: 'btn', type: 'button', onclick: () => call('worlds:openFolder', inst.id, folder) }, icon('folder'), 'Open folder'),
      backupBtn),
    busy ? h('div', { class: 'notice warn' }, icon('alert'), w.running
      ? 'The game is running. Data packs can only be changed, and the world backed up, once it is closed.'
      : 'Minecraft seems to have this world open (maybe from another launcher). Close it before changing data packs or backing up.') : null,
    backupNote,
    worldModsSection(inst, w, folder, busy, reload),
    worldPacksSection(inst, w, folder, busy, reload));
}

function worldBackButton(inst) {
  return h('button', { class: 'btn ghost sm', type: 'button', style: { marginBottom: '12px' }, onclick: () => go('instance', { id: inst.id, tab: 'worlds' }) }, icon('arrowLeft'), 'All worlds');
}

function worldModsSection(inst, w, folder, busy, reload) {
  const m = w.mods;
  const head = h('h3', { class: 'world-sec' }, 'Mods this world uses');
  if (!m.recorded) return h('div', null, head, h('div', { class: 'hint' }, m.why));
  const missing = m.list.filter((x) => x.status === 'missing');
  const off = m.list.filter((x) => x.status === 'disabled');
  const ok = m.list.filter((x) => x.status === 'installed');
  const row = (x) => h('div', { class: 'item world-mod' },
    h('div', { style: { minWidth: 0 } },
      h('div', { class: 'i-title ellipsis' }, x.name || x.modId),
      h('div', { class: 'i-file ellipsis' }, [x.name && x.name !== x.modId ? x.modId : null, x.file].filter(Boolean).join(' · '))),
    x.version ? h('span', { class: 'muted small ellipsis', title: 'Version the world was last saved with' }, `Saved with ${x.version}`)
      : h('span', { class: 'muted small ellipsis', title: (x.subPacks || []).join(', ') }, [x.subPacks?.length ? `Packs: ${x.subPacks.join(', ')}` : '', x.offInWorld ? 'turned off in this world' : ''].filter(Boolean).join(' · ')),
    h('span', { class: 'muted small ellipsis' }, x.installedVersion && x.installedVersion !== x.version ? `Here: ${x.installedVersion}` : ''),
    x.status === 'missing' && x.findUrl ? h('button', { class: 'btn ghost sm world-find', type: 'button', title: x.modrinth ? x.findUrl : `Search Modrinth for "${x.modId}"`, onclick: () => call('shell:open', x.findUrl) },
      icon('external', 13), x.modrinth ? 'Find on Modrinth' : 'Search Modrinth') : h('span'),
    x.status === 'missing' ? h('span', { class: 'badge bad' }, 'Not installed')
      : x.status === 'disabled' ? h('span', { class: 'badge warn' }, 'Turned off')
      : h('span', { class: 'badge good' }, 'Installed'));
  const problems = missing.length + off.length;
  const parts = [];
  if (missing.length) parts.push(`${missing.length} ${missing.length === 1 ? "isn't" : "aren't"} installed`);
  if (off.length) parts.push(`${off.length} ${off.length === 1 ? 'is' : 'are'} turned off`);
  return h('div', null, head,
    h('div', { class: 'hint', style: { marginBottom: '8px' } }, m.from === 'datapacks'
      ? `${m.list.length} mod${m.list.length === 1 ? '' : 's'} with game content, from the data packs level.dat lists. ${m.note}`
      : `${m.list.length} mods were loaded the last time this world was saved (from level.dat).`),
    problems ? h('div', { class: 'notice warn' }, icon('alert'), h('div', { class: 'grow' },
      h('div', null, `Of the mods this world was saved with, ${parts.join(' and ')}.`),
      h('div', { class: 'hint' }, 'Blocks, items and creatures from them can disappear for good when you open the world. Back it up first, or put the mods back.'),
      worldInstallLine(inst, w, folder, busy, reload))) : null,
    problems ? h('div', { class: 'list', style: { marginBottom: '10px' } }, [...missing, ...off].slice(0, WORLD_SHOWN).map(row)) : null,
    problems > WORLD_SHOWN ? h('details', { class: 'world-more', style: { marginBottom: '10px' } },
      h('summary', null, `Show ${problems - WORLD_SHOWN} more`),
      h('div', { class: 'list' }, [...missing, ...off].slice(WORLD_SHOWN).map(row))) : null,
    ok.length ? h('details', { class: 'world-more' },
      h('summary', null, problems ? `${ok.length} installed mods match` : `All ${ok.length} mods are installed`),
      h('div', { class: 'list' }, ok.map(row))) : null);
}

/** The "Install missing mods" button, or the sentence saying why it isn't there. */
function worldInstallLine(inst, w, folder, busy, reload) {
  const plan = w.install;
  if (!plan || !plan.missing) return null;
  if (!plan.show) return plan.why ? h('div', { class: 'hint world-install-why', style: { marginTop: '6px' } }, plan.why) : null;
  const left = plan.notFound.length ? ` ${plan.notFound.length} couldn't be found on Modrinth by their id: ${plan.notFound.join(', ')}.` : '';
  return h('div', { class: 'row', style: { marginTop: '8px', gap: '10px', flexWrap: 'wrap' } },
    h('button', {
      class: 'btn sm primary', type: 'button', disabled: busy, title: busy ? 'Close the game first' : '',
      onclick: async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const r = await call('worlds:installMissing', inst.id, folder);
          if (r.installed.length) toast(`Installed ${r.installed.length} mod${r.installed.length === 1 ? '' : 's'}`, 'good');
          if (r.failed.length) toast(`Couldn't install ${r.failed.map((x) => `${x.title} (${x.why})`).join('; ')}`, 'warn', 12000);
          reload();
        } catch (err) { if (!/cancel/i.test(err.message)) toast(err.message, 'error'); if (document.body.contains(btn)) btn.disabled = false; }
      },
    }, icon('download', 14), `Install ${plan.count} missing mod${plan.count === 1 ? '' : 's'}`),
    left ? h('span', { class: 'hint' }, left.trim()) : null);
}

function worldPacksSection(inst, w, folder, busy, reload) {
  const dp = w.dataPacks;
  const STATE = {
    on: { text: 'On', cls: 'good' },
    new: { text: 'New: turns on when the world opens', cls: 'plain' },
    'off-game': { text: 'Off in Minecraft', cls: 'warn' },
    off: { text: 'Off', cls: 'plain' },
  };
  const row = (p) => {
    const st = STATE[p.state] || STATE.off;
    const isOn = p.state === 'on' || p.state === 'new';
    const sw = p.canToggle ? h('label', { class: 'switch', title: busy ? 'Close the game first' : isOn ? 'On: click to turn off' : 'Off: click to turn on' },
      h('input', {
        type: 'checkbox', checked: isOn, disabled: busy, onchange: async (e) => {
          try { await call('worlds:setPack', inst.id, folder, p.name, e.target.checked); reload(); } catch (err) { toast(err.message, 'error'); e.target.checked = isOn; }
        },
      }), h('span')) : h('span', { class: 'faint', title: p.why }, icon('lock'));
    return h('div', { class: 'item world-pack' },
      sw,
      h('div', { style: { minWidth: 0 } },
        h('div', { class: 'i-title ellipsis' }, p.name),
        h('div', { class: 'i-file' }, p.why || (p.worldgen ? 'Changes world generation' : p.kind === 'folder' ? 'Folder' : 'Zip file'))),
      h('span', { class: `badge ${st.cls}` }, st.text),
      h('span', { class: 'muted small' }, fmtBytes(p.size)));
  };
  const SRC = { world: "This world's datapacks folder", minecraft: 'Comes with Minecraft', mod: 'Added by a mod or the modpack' };
  return h('div', null,
    h('h3', { class: 'world-sec' }, 'Data packs'),
    dp.files.length
      ? h('div', null,
        h('div', { class: 'hint', style: { marginBottom: '8px' } }, 'Turning a pack off moves it into the world\'s datapacks-disabled folder; level.dat is never changed. Packs that change world generation stay on.'),
        h('div', { class: 'list' }, dp.files.map(row)))
      : h('div', { class: 'hint' }, "This world's datapacks folder is empty."),
    dp.recorded && dp.listed.length ? h('details', { class: 'world-more' },
      h('summary', null, `What level.dat lists (${dp.listed.filter((x) => x.enabled).length} on, ${dp.listed.filter((x) => !x.enabled).length} off)`),
      h('div', { class: 'list' }, dp.listed.map((x) => h('div', { class: 'item world-listed' },
        h('div', { class: 'i-title ellipsis', title: x.id }, x.id),
        h('span', { class: 'muted small' }, SRC[x.source]),
        h('span', { class: `badge ${x.enabled ? 'good' : 'plain'}` }, x.enabled ? 'Enabled' : 'Disabled'))))) : null);
}
