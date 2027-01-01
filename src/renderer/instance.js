'use strict';
// The instance page: header, Logs tab, Settings tab. Plain script: shares one global scope with the other src/renderer files (load order is in index.html).

// ---------------------------------------------------------------- instance page
let currentInstance = null;
async function refreshInstanceHeader() {
  if (state.view !== 'instance') return;
  const slot = $('#inst-play');
  if (!slot || !currentInstance) return;
  slot.replaceChildren(playButton(currentInstance, 'lg'));
}

async function renderInstance(params, token) {
  const { id, tab = 'mod' } = params;
  let inst;
  try { inst = await call('inst:get', id); } catch (e) {
    // A link to an instance that was deleted (Activity, quick search, Home...): back to the Library, no error page.
    if (/Instance not found/.test(e.message)) { if (!stale(token)) go('library'); return; }
    throw e;
  }
  if (stale(token)) return;
  currentInstance = inst;
  if (inst.state) state.running.set(id, inst.state);
  if (inst.linked) { await renderPackInstance(inst, params, token); return; }
  const tabs = [
    { id: 'content', label: 'Content', icon: 'box' },
    { id: 'worlds', label: 'Worlds', icon: 'globe' },
    { id: 'logs', label: 'Logs', icon: 'terminal' },
    { id: 'settings', label: 'Settings', icon: 'sliders' },
  ];
  // Mods, resource packs and shaders are one tab with a row of kinds under it, the same as on a modpack's page (pack.js).
  // Links still name the kind itself ({ tab: 'shader' }), so activeTab stays the kind.
  const vanilla = inst.loader?.type === 'vanilla' || !inst.loader?.type;
  const kinds = ['mod', 'resourcepack', 'shader'].filter((k) => k !== 'mod' || !vanilla);
  const activeTab = kinds.includes(tab) || ['worlds', 'logs', 'settings'].includes(tab) ? tab : kinds[0];
  const inContent = kinds.includes(activeTab);
  const content = h('div');
  const iconBtn = h('button', {
    class: 'avatar-edit', type: 'button', title: 'Change picture (or drop an image here)',
    onclick: () => changeIcon(inst),
  }, avatar(inst, 'lg'), h('span', { class: 'avatar-edit-hint' }, 'Change'));
  const head = h('div', { class: 'inst-head' },
    iconBtn,
    h('div', { class: 'grow' },
      h('h1', { class: 'ellipsis' }, inst.name),
      h('div', { class: 'muted', style: { marginTop: '4px' } }, instSubtitle(inst)),
      h('div', { class: 'row small faint', style: { marginTop: '6px' } },
        inst.pack ? sourceBadge(inst.pack.source === 'file' ? 'file' : inst.pack.source, inst.pack.url) : null,
        inst.pack ? h('span', null, `${inst.pack.name} ${inst.pack.versionName || ''}`) : null,
        h('span', null, inst.lastPlayed ? `Played ${fmtDuration(inst.playtimeMs)} · last ${ago(inst.lastPlayed)}` : 'Never played'))),
    h('button', { class: 'btn', type: 'button', title: 'Open folder', onclick: () => call('inst:openFolder', id) }, icon('folder'), 'Folder'),
    h('button', { class: 'btn icon', type: 'button', title: 'More', onclick: (e) => instanceMenu(e.currentTarget, inst) }, icon('more', 18)),
    h('span', { id: 'inst-play' }, playButton(inst, 'lg')));
  const tabBar = h('div', { class: 'tabs' }, tabs.map((t) => h('button', {
    type: 'button', class: t.id === (inContent ? 'content' : activeTab) ? 'on' : '', onclick: () => go('instance', { id, tab: t.id }),
  }, icon(t.icon), t.label)));
  const back = h('button', { class: 'btn ghost sm', type: 'button', onclick: () => go('library'), style: { marginBottom: '12px' } }, icon('arrowLeft'), 'Library');
  const failedSlot = h('div');
  const removedSlot = h('div', { id: 'removed-slot' });
  view().replaceChildren(h('div', { class: 'page page-full instance-page' }, back, head, failedSlot, removedSlot, tabBar, content));
  refreshRemovedBanner(inst);
  call('content:failed', id).then((list) => {
    if (!stale(token) && list?.length) failedSlot.replaceChildren(failedNotice(inst, list, () => go('instance', state.params)));
  }).catch(() => {});
  if (inContent) {
    const counts = await call('content:counts', id).catch(() => null);
    if (stale(token)) return;
    const list = h('div');
    content.replaceChildren(
      h('div', { class: 'subtabs' }, kinds.map((k) => h('button', { type: 'button', class: k === activeTab ? 'on' : '', onclick: () => go('instance', { id, tab: k }) },
        TYPES[k], counts ? h('span', { class: 'count' }, String(counts[k] ?? 0)) : null))),
      vanilla ? h('div', { class: 'notice info' }, icon('info'), h('div', { class: 'grow' }, 'This is plain Minecraft, so it can\'t run mods. To add mods, pick a mod loader in Settings. Fabric is a good first choice.'),
        h('button', { class: 'btn sm', type: 'button', onclick: () => go('instance', { id, tab: 'settings' }) }, 'Open settings')) : null,
      list);
    await renderContentTab(inst, activeTab, list, token);
  }
  else if (activeTab === 'worlds') await renderWorldsTab(inst, content, params, token);
  else if (activeTab === 'logs') await renderLogsTab(inst, content);
  else await renderInstSettings(inst, content);
}

/** Red banner when installed files were taken down from Modrinth / CurseForge (found by the update check). */
function removedNotice(inst, list, onChange) {
  const on = list.filter((i) => i.enabled);
  const where = [...new Set(list.map((i) => i.platform))].join(' and ');
  const names = list.slice(0, 6).map((i) => i.title).join(', ') + (list.length > 6 ? `, and ${list.length - 6} more` : '');
  return h('div', { class: 'notice bad' }, icon('alert'),
    h('div', { class: 'grow' },
      h('div', null, `${list.length} file${list.length === 1 ? ' was' : 's were'} removed from ${where}`),
      h('div', { class: 'hint' }, `${names}. The ${list.length === 1 ? 'page or version' : 'pages or versions'} no longer exist${list.length === 1 ? 's' : ''} there. That can mean a problem was found or just a clean-up, so it's worth a look.${on.length ? '' : ' They are all turned off.'}`)),
    on.length ? h('button', { class: 'btn sm primary', type: 'button', onclick: async (e) => {
      e.currentTarget.disabled = true;
      try {
        for (const type of [...new Set(on.map((i) => i.type))]) await call('content:toggleMany', inst.id, on.filter((i) => i.type === type).map((i) => i.file), false);
        toast(`Turned off ${on.length} file${on.length === 1 ? '' : 's'}`, 'good');
        onChange();
      } catch (err) { toast(err.message, 'error'); e.currentTarget.disabled = false; }
    } }, 'Turn off') : null);
}

/** Fills the banner slot on the instance page (also called after an update check finds new removals). */
async function refreshRemovedBanner(inst) {
  const slot = document.getElementById('removed-slot');
  if (!slot) return;
  try {
    const list = await call('content:removed', inst.id);
    if (document.getElementById('removed-slot') !== slot) return; // the page changed meanwhile
    slot.replaceChildren(...(list?.length ? [removedNotice(inst, list, () => go('instance', state.params))] : []));
  } catch { /* the banner is a bonus; the list itself still works */ }
}

/** Opens the icon editor (iconeditor.js); with a file path (an image dropped on the page) it starts on that picture. */
function changeIcon(inst, filePath) {
  return openIconEditor(inst, filePath ? { file: filePath } : {});
}

function instanceMenu(anchor, inst) {
  popupMenu(anchor, instanceMenuItems(inst));
}

/** Right-click on an instance card: Play or Stop, Open, the folder, the logs, then everything the "…" menu offers. */
function instanceContextMenu(e, inst) {
  e.preventDefault();
  e.stopPropagation();
  const st = state.running.get(inst.id); // not inst.state: that is from when the card was drawn
  const first = st === 'running' ? { label: 'Stop', icon: 'stop', danger: true, onClick: () => call('inst:kill', inst.id) }
    : st === 'preparing' ? null : { label: 'Play', icon: 'play', onClick: () => play(inst) };
  popupMenu(pointAnchor(e.clientX, e.clientY), [
    ...(first ? [first] : []),
    { label: 'Open', icon: 'box', onClick: () => go('instance', { id: inst.id }) },
    { label: 'Open game folder', icon: 'folder', onClick: () => call('inst:openFolder', inst.id) },
    { label: 'Logs', icon: 'terminal', onClick: () => go('instance', { id: inst.id, tab: 'logs' }) },
    '-',
    ...instanceMenuItems(inst),
  ]);
}

function instanceMenuItems(inst) {
  // In groups: how it looks, its modpack, its mods and worlds, sharing it, and deleting it last and alone.
  const items = [
    { label: 'Rename…', icon: 'edit', onClick: () => renameInstanceDialog(inst) },
    { label: 'Change picture…', icon: 'file', onClick: () => changeIcon(inst) },
    { label: 'Move to group…', icon: 'grid', onClick: () => moveToGroupDialog(inst) },
  ];
  if (inst.linked) {
    items.push('-', { label: 'Switch modpack version…', icon: 'refresh', onClick: () => switchVersionDialog(inst) },
      { label: 'Repair modpack', icon: 'refresh', onClick: () => repairFlow(inst) },
      { label: 'Modpack settings', icon: 'sliders', onClick: () => go('instance', { id: inst.id, tab: 'settings' }) });
  }
  items.push('-',
    { label: 'Add mods from a template…', icon: 'plus', onClick: () => addTemplateDialog(inst) },
    ...(inst.loader?.type && inst.loader.type !== 'vanilla' ? [{ label: 'Check that the mods fit together…', icon: 'check', onClick: () => modCheckDialog(inst) }] : []),
    { label: 'Copy worlds and settings from…', icon: 'copy', onClick: () => copyWorldsDialog(inst) },
    { label: 'Open mods folder', icon: 'folder', onClick: () => call('inst:openFolder', inst.id, 'mods') },
    '-',
    { label: 'Duplicate', icon: 'copy', onClick: async () => { const c = await call('inst:duplicate', inst.id); toast(`Created ${c.name}`, 'good'); go('instance', { id: c.id }); } },
    { label: 'Save as template…', icon: 'box', onClick: () => saveTemplateDialog(inst) },
    { label: 'Export as Modrinth pack (.mrpack)', icon: 'upload', onClick: () => exportDialog(inst, 'mrpack') },
    { label: 'Export as CurseForge pack (.zip)', icon: 'upload', onClick: () => exportDialog(inst, 'curseforge') },
    '-',
    { label: 'Delete instance', icon: 'trash', danger: true, onClick: async () => {
      if (!(await confirmDialog(`Delete ${inst.name}?`, 'This deletes the instance folder including worlds, configs and mods. This cannot be undone.', 'Delete', true))) return;
      try { await call('inst:delete', inst.id); go(state.view === 'instance' ? 'library' : state.view); toast(`Deleted ${inst.name}`); } catch (e) { toast(e.message, 'error'); }
    } });
  return items;
}

// ----- logs tab
/**
 * The colour of one Logs-tab line. Lines from the game carry their real level ("[17:35:12] [Render thread/INFO]: …"),
 * so an INFO line that merely mentions "ERROR" (like OpenGL's "type=ERROR" notes) stays plain. Other lines (stack traces, plain output) are judged by their words.
 */
function logLineClass(l) {
  if (l.startsWith('[Junction]')) return 'l-j';
  const lvl = /^\[\d\d:\d\d:\d\d\] \[[^\]]*\/(TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\](?: \[[^\]]*\])?:/.exec(l); // NeoForge adds "[modname/]" before the colon
  if (lvl) return lvl[1] === 'ERROR' || lvl[1] === 'FATAL' ? 'l-err' : lvl[1] === 'WARN' ? 'l-warn' : '';
  return /\b(ERROR|FATAL)\b|(Exception|Error)\b/.test(l) ? 'l-err' : /\bWARN\b/.test(l) ? 'l-warn' : ''; // also java.lang.IllegalStateException, OutOfMemoryError
}

/** The one-line summary of a hint, for the card title and the toast. */
function logHintTitle(hint) {
  if (hint.kind === 'incompatible') return `${hint.file?.title || hint.modId} doesn't work with this modpack`;
  if (hint.kind === 'missing') return `${hint.requestedByTitle || hint.requestedByName || hint.requestedBy || 'A mod'} needs ${hint.name || hint.modId}, which isn't installed`;
  if (hint.kind === 'memory') return 'Minecraft ran out of memory';
  return 'Something stopped the game';
}

/** A plain-words card above the log: why the game didn't start, and one button that fixes it. */
function logHintCard(instId, hint) {
  const body = h('div', { class: 'grow' });
  const card = h('div', { class: 'notice warn log-hint' }, icon('alert'), body);
  const draw = (done) => {
    let text = '';
    let action = null;
    if (hint.kind === 'incompatible') {
      const title = hint.file?.title || hint.modId;
      text = `The modpack stopped loading on purpose${hint.reason ? `: "${hint.reason.replace(/\.$/, '')}".` : '.'} `;
      if (done || (hint.file && !hint.file.enabled)) text += `${title} is turned off now. Close the game and press Play again.`;
      else if (hint.file) {
        text += 'Turn it off, then press Play again.';
        action = h('button', { class: 'btn sm primary', type: 'button', onclick: async () => {
          try { await call('content:toggle', instId, hint.file.rel, false); toast(`${title} is turned off`, 'good'); draw(true); } catch (e) { toast(e.message, 'error'); }
        } }, `Turn off ${title}`);
      } else text += `Look for ${title} in the Content tab and turn it off.`;
    } else if (hint.kind === 'missing') {
      const dep = hint.name || hint.modId;
      text = `Install ${dep} (for the same Minecraft version and mod loader), then press Play again.`;
      action = h('button', { class: 'btn sm primary', type: 'button', onclick: () => go('browse', { instanceId: instId, type: 'mod', query: dep }) }, icon('compass', 14), `Find ${dep}`);
    } else if (hint.kind === 'memory') {
      text = 'Give this instance more memory in its Settings tab, then press Play again.';
      action = h('button', { class: 'btn sm primary', type: 'button', onclick: () => go('instance', { id: instId, tab: 'settings' }) }, icon('sliders', 14), 'Open settings');
    }
    body.replaceChildren(h('b', null, logHintTitle(hint)), h('div', { class: 'small' }, text), action ? h('div', { style: { marginTop: '8px' } }, action) : null);
  };
  draw(false);
  return card;
}

on('inst:hint', ({ id, name, hint }) => {
  toast(`${name}: ${logHintTitle(hint)}. Open its Logs tab for the fix.`, 'warn', 9000);
  const box = document.querySelector(`.log-hints[data-inst="${CSS.escape(String(id))}"]`);
  if (box) box.append(logHintCard(id, hint));
});

// ----- Crash Assistant: after a crash, what caused it in plain words and the fixes that make sense
const CRASH_SURE = { high: 'Very likely', medium: 'Likely', low: 'Not sure' };
const CRASH_FALLBACK_CAUSES = ['suspected-mod', 'stack-trace', 'unknown'];

/** A saved crash from before the verdict line existed still gets one. */
function crashVerdict(crash) {
  if (crash.verdict) return crash.verdict;
  return { sure: crash.confidence === 'high', label: crash.confidence === 'high' ? 'Cause' : 'Most likely cause', text: crash.short || crash.title, why: null, changeText: '', fixes: crash.fixes || [], others: [], hunt: crash.cause === 'unknown' };
}

/** One Crash Assistant button. f: a fix from the analyzer; again(): redraw the box (after a hunt starts, say). */
function crashFixButton(instId, crash, f, { primary = false, again = () => {} } = {}) {
  const busy = async (btn, fn) => { btn.disabled = true; try { await fn(); } catch (e) { toast(e.message, 'error'); btn.disabled = false; } };
  const settings = (what) => { go('instance', { id: instId, tab: 'settings' }); toast(what, 'info', 7000); };
  const locked = (file) => f.locked || ['pack', 'pack2'].includes((crash.mods || []).find((m) => m.file === file)?.layer);
  const offNote = (file, title) => (locked(file) ? ` ${title} belongs to the modpack: it is only turned off, not removed. Turn it on again from the Content tab.` : '');
  const done = (b, text) => b.replaceChildren(icon('check', 14), text);
  const kinds = {
    disable: ['power', async (b) => {
      const title = f.label.replace(/^Turn off /, '');
      await call('content:toggle', instId, f.file, false);
      toast(`${title} is turned off. Press Play to try again.${offNote(f.file, title)}`, 'good', 9000);
      done(b, 'Turned off');
    }],
    'retry-off': ['power', async (b) => {
      await call('content:toggle', instId, f.file, false);
      toast(`${f.title} is turned off. Starting the game again…${offNote(f.file, f.title)}`, 'good', 9000);
      done(b, 'Turned off');
      play(await call('inst:get', instId));
    }],
    rollback: ['undo', async (b) => {
      const r = await call('crash:rollback', instId, f.file, f.prev);
      toast(r?.already ? `${f.title} is already the version that worked.` : `${f.title} is back to ${f.to || 'the version that worked'}. Press Play to try again. Undo it under Updates if you change your mind.`, 'good', 9000);
      done(b, 'Done');
    }],
    restore: ['download', async (b) => {
      await call('content:install', instId, { source: f.prev.source, projectId: f.prev.projectId, type: 'mod', versionId: f.prev.versionId, title: f.title });
      toast(`${f.title} is back. Press Play to try again.`, 'good');
      done(b, 'Put back');
    }],
    enable: ['power', async (b) => { await call('content:toggle', instId, f.file, true); toast(`${f.title} is on again. Press Play to try again.`, 'good'); done(b, 'Turned on'); }],
    hunt: ['search', async () => { try { if (await startCulpritHunt(instId)) again(); } catch (e) { again(); throw e; } }], // a failed start can leave a test to stop
    install: ['compass', async () => go('browse', { instanceId: instId, type: 'mod', query: f.query })],
    page: ['external', async () => {
      const inst = await call('inst:get', instId);
      const item = (await call('content:list', instId, 'mod')).find((x) => x.file === f.file);
      if (!item) throw new Error("That mod isn't in this instance any more.");
      openModPage(inst, item, 'mod');
    }],
    java: ['sliders', async () => settings(f.version ? `Under Advanced, clear the Java path to use the automatic Java, or pick Java ${f.version} or newer.` : 'Under Advanced, clear the Java path to use the automatic Java.')],
    memory: ['sliders', async () => settings('Under Memory, pick Recommended or set a higher Custom amount.')],
    settings: ['sliders', async () => settings('Pick a newer loader version under General.')],
    config: ['file', async () => call('crash:openConfig', instId, f.path)],
    driver: ['external', async () => {
      if (f.url) await call('shell:open', f.url);
      else toast('Open Windows Update, or the website of your graphics card\'s maker (NVIDIA, AMD or Intel), and install the newest driver.', 'info', 9000);
    }],
    report: ['file', async () => call('crash:openReport', instId)],
  };
  const k = kinds[f.kind];
  if (!k) return null;
  const b = h('button', { class: `btn sm${primary ? ' primary' : ''}`, type: 'button', 'data-fix': f.kind, onclick: () => busy(b, () => k[1](b)) }, icon(k[0], 14), f.label);
  return b;
}


/**
 * The card above the log. crash: what crash:get / inst:crash give (already scrubbed in the main process).
 * Short on purpose: the headline (the cause, or the change that caused it), one sentence, the one fix that matters, the
 * mods as chips, then Copy summary and "What the logs say" (the lines, and the crash report).
 */
function crashCard(instId, crash, onDismiss, again = () => {}) {
  const sure = CRASH_SURE[crash.confidence] || CRASH_SURE.low;
  const v = crashVerdict(crash);
  const hasReport = Boolean(crash.files?.crashReport || crash.files?.hsErr);
  const btn = (f, primary) => crashFixButton(instId, crash, f, { primary, again });
  let main = (v.fixes || []).find((f) => crashFixButton(instId, crash, f)) || null;
  // Always a button right under the verdict: nothing to fix from here means the crash report is the next thing to read.
  if (!main && hasReport) main = { kind: 'report', label: 'Open crash report' };
  const headline = v.causeChange && v.changeText
    ? h('div', { class: 'crash-verdict' }, h('b', { class: 'crash-verdict-text' }, v.changeText.replace(/\.$/, '')))
    : h('div', { class: 'crash-verdict' }, h('span', { class: 'crash-verdict-label' }, `${v.label}: `), h('b', { class: 'crash-verdict-text' }, v.text));
  const sentence = v.sentence || v.why || crash.explanation;
  const shown = (crash.mods || []).slice(0, 6);
  const extraHunt = v.hunt && main?.kind !== 'hunt' ? { kind: 'hunt', label: 'Find the culprit' } : null;
  const reportBtn = hasReport && main?.kind !== 'report'
    ? h('button', { class: 'btn sm', type: 'button', onclick: (e) => { const b = e.currentTarget; b.disabled = true; call('crash:openReport', instId).catch((err) => toast(err.message, 'error')).finally(() => { b.disabled = false; }); } }, icon('file', 14), 'Open crash report')
    : null;
  return h('div', { class: 'notice bad crash-card', 'data-cause': crash.cause },
    icon('alert'),
    h('div', { class: 'grow' },
      h('div', { class: 'crash-head' },
        h('span', { class: 'crash-kicker' }, 'Crash Assistant'),
        h('span', { class: 'badge plain', title: 'How sure Junction is about the cause' }, sure),
        crash.at ? h('span', { class: 'faint small' }, ago(crash.at)) : null,
        h('button', { class: 'btn icon crash-x', type: 'button', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: async () => {
          try { await call('crash:dismiss', instId); } catch { /* already gone */ }
          onDismiss();
        } }, icon('x', 14))),
      headline,
      // Unsure: the change is a clue, said under the guess. Sure and caused by it: it is already the headline.
      v.changeText && !v.causeChange ? h('div', { class: 'crash-change small' }, v.changeText) : null,
      sentence ? h('div', { class: 'small crash-why' }, sentence) : null,
      main ? h('div', { class: 'row wrap crash-fixes crash-lead' }, btn(main, true)) : null,
      v.others?.length ? h('div', { class: 'crash-others small' },
        h('div', { class: 'faint' }, 'Other suspects'),
        h('ol', null, v.others.map((o) => h('li', null,
          h('span', null, h('b', null, o.title), h('span', { class: 'faint' }, ` · ${o.why}`)),
          h('span', { class: 'row wrap' }, (o.fixes || []).slice(0, 1).map((f) => btn(f, false))))))) : null,
      shown.length ? h('div', { class: 'crash-mods small' }, shown.map((m) => h('span', { class: 'badge plain' }, m.title)),
        crash.mods.length > shown.length ? h('span', { class: 'faint' }, `+${crash.mods.length - shown.length} more`) : null) : null,
      h('div', { class: 'row wrap crash-fixes' },
        extraHunt ? btn(extraHunt, false) : null,
        h('button', { class: 'btn sm', type: 'button', onclick: () => { navigator.clipboard.writeText(crash.summary || crash.title); toast('Summary copied. Usernames, tokens and IDs are left out.', 'good'); } }, icon('copy', 14), 'Copy summary')),
      crash.evidenceLines?.length || reportBtn ? h('details', { class: 'crash-lines' }, h('summary', null, crash.cause === 'unknown' ? 'The most relevant error lines' : 'What the logs say'),
        crash.evidenceLines?.length ? h('pre', null, crash.evidenceLines.join('\n')) : null,
        reportBtn ? h('div', { class: 'row wrap' }, reportBtn) : null) : null));
}

/** Asks before a culprit hunt starts (it says how many launches it takes and which modpack mods it turns off). Returns whether it started. */
async function startCulpritHunt(instId) {
  const p = await call('hunt:preview', instId);
  const ok = await new Promise((resolve) => {
    let answered = false;
    const para = (text) => (text ? h('p', { style: { margin: '0 0 10px', lineHeight: 1.5 } }, text) : null);
    modal({
      title: 'Find the culprit',
      body: h('div', null,
        para(`Junction turns off half of the ${p.total} mods in question, you press Play, and then you tell it whether the game crashed. It keeps the half with the culprit and repeats until one mod is left. That takes about ${p.rounds} launches.`),
        para(p.libraries ? `${p.libraries} ${p.libraries === 1 ? 'mod stays' : 'mods stay'} on the whole time because other mods need ${p.libraries === 1 ? 'it' : 'them'}.` : null),
        para(p.packMods ? `${p.packMods} of the mods in question belong to the modpack${p.packName ? ` ${p.packName}` : ''}. They are only turned off for the test, never removed or changed.` : null),
        para('At the end every mod is turned back on, except the one that crashes the game. You can stop at any time and everything is turned back on.')),
      actions: [
        { label: 'Cancel', class: 'ghost', onClick: () => { answered = true; resolve(false); } },
        { label: 'Start', class: 'primary', onClick: () => { answered = true; resolve(true); } },
      ],
      onClose: () => { if (!answered) resolve(false); },
    });
  });
  if (!ok) return false;
  const s = await call('hunt:start', instId);
  toast(`${s.offNow.length} mods are off for the first test. Press Play.`, 'info');
  return true;
}

/** The culprit hunt's panel in place of the crash card. */
function huntCard(instId, hunt, again) {
  const busy = async (btn, fn) => { btn.disabled = true; try { await fn(); } catch (e) { toast(e.message, 'error'); btn.disabled = false; } };
  const button = (label, ico, fn, cls = '') => { const b = h('button', { class: `btn sm ${cls}`.trim(), type: 'button', onclick: () => busy(b, fn) }, ico ? icon(ico, 14) : null, label); return b; };
  const answer = (crashed) => async () => { try { await call('hunt:answer', instId, crashed); } finally { again(); } };
  const stop = button('Stop and turn everything back on', 'x', async () => { const r = await call('hunt:stop', instId); toast(r.restored ? `${r.restored} mods are on again.` : 'The test is stopped.', 'good'); again(); }, 'ghost');
  const playBtn = (label = 'Play') => button(label, 'play', async () => play(await call('inst:get', instId)), 'primary');
  const left = hunt.candidates.length;
  const r = hunt.result;
  const title = (f) => hunt.mods[f]?.title || f;
  let head;
  let text;
  let actions;
  if (hunt.switching) { // a switch that neither finished nor could be undone: an answer now would point at the wrong mod
    head = 'The test was interrupted';
    text = 'Junction was closed, or a mod file was in use, while it was turning mods on and off. Stop the test to turn every mod back on, then start again.';
    actions = [stop];
  } else if (hunt.phase === 'done' && r?.culprit) {
    const locked = ['pack', 'pack2'].includes(r.layer);
    head = `Found it: ${r.title}`;
    text = `The game works with only ${r.title} turned off, so it is the culprit. It stays off and every other mod is back on.${locked ? ' It belongs to the modpack: it is only turned off, not removed.' : ''} Look for an update, or tell its author about the crash.`;
    actions = [
      button(`Open ${r.title}'s page`, 'external', async () => {
        const inst = await call('inst:get', instId);
        const item = (await call('content:list', instId, 'mod')).find((x) => x.file === r.culprit);
        if (!item) throw new Error("That mod isn't in this instance any more.");
        openModPage(inst, item, 'mod');
      }, 'primary'),
      button(`Turn ${r.title} back on`, 'power', async () => { await call('content:toggle', instId, r.culprit, true); await call('hunt:stop', instId); again(); }),
      button('Done', 'check', async () => { await call('hunt:stop', instId); again(); }),
    ];
  } else if (hunt.phase === 'done') {
    head = "It isn't one mod";
    text = `With only ${r?.title || 'the last mod'} turned off, the game still crashed. So the crash doesn't come from a single mod: it may take two mods together, a library mod, the loader or a setting. Every mod is back on.`;
    actions = [button('Done', 'check', async () => { await call('hunt:stop', instId); again(); }, 'primary')];
  } else if (hunt.lastExit) {
    const e = hunt.lastExit;
    head = 'Did it crash?';
    text = e.killed ? 'You stopped the game from Junction, so it can\'t tell.' : e.crashed ? 'Junction saw a crash.' : 'The game closed without crashing.';
    const yes = button('Yes, it crashed', null, answer(true), e.crashed && !e.killed ? 'primary' : '');
    const no = button('No, it worked', null, answer(false), !e.crashed && !e.killed ? 'primary' : '');
    actions = [yes, no, button('Play again', 'play', async () => play(await call('inst:get', instId)), 'ghost'), stop];
  } else if (hunt.phase === 'confirm') {
    head = `Last check: only ${title(hunt.offNow[0])} is off`;
    text = `If the game works now, ${title(hunt.offNow[0])} is the culprit. Press Play, then come back here.`;
    actions = [playBtn(), stop];
  } else {
    head = `${hunt.offNow.length} of ${left} mods are off for this test`;
    text = `The culprit is one of ${left} mods${hunt.step === 1 ? '' : ' (the others are ruled out and back on)'}. Press Play and see whether the game crashes, then come back here.`;
    actions = [playBtn(), stop];
  }
  return h('div', { class: 'notice warn crash-card hunt-card', 'data-phase': hunt.phase },
    icon('search'),
    h('div', { class: 'grow' },
      h('div', { class: 'crash-head' },
        h('span', { class: 'crash-kicker' }, 'Find the culprit'),
        hunt.phase === 'done' ? null : h('span', { class: 'badge plain' }, `Step ${hunt.step} of about ${Math.max(hunt.rounds, hunt.step)}`)),
      h('div', { class: 'crash-verdict' }, h('b', { class: 'crash-verdict-text' }, head)),
      h('div', { class: 'small crash-why' }, text),
      h('div', { class: 'row wrap crash-fixes crash-lead' }, actions)));
}

/** Fills (or empties) an instance's crash box: the culprit hunt while one runs, else the crash card. Live hints are hidden meanwhile. */
function showCrash(box, instId, crash, hunt = null) {
  const again = () => refreshCrashBox(box, instId);
  box.replaceChildren(hunt ? huntCard(instId, hunt, again) : crash ? crashCard(instId, crash, () => showCrash(box, instId, null), again) : '');
  const hints = box.parentNode?.querySelector('.log-hints'); // the same Logs tab
  if (hints) hints.hidden = Boolean(crash || hunt);
}
async function refreshCrashBox(box, instId) {
  const [hunt, crash] = await Promise.all([call('hunt:get', instId).catch(() => null), call('crash:get', instId).catch(() => null)]);
  if (document.body.contains(box)) showCrash(box, instId, crash, hunt);
}
const crashBoxOf = (id) => document.querySelector(`.crash-box[data-inst="${CSS.escape(String(id))}"]`);

on('inst:crash', ({ id, name, crash }) => {
  const box = crashBoxOf(id);
  if (box) showCrash(box, id, crash);
  if (!crash) return;
  const here = state.view === 'instance' && state.params.id === id && state.params.tab === 'logs';
  const v = crashVerdict(crash);
  toast(`Minecraft crashed: ${v.text || crash.short}${here ? '' : ` (${name})`}`, 'error', 12000, here ? null : { label: 'View', onClick: () => go('instance', { id, tab: 'logs' }) });
});

on('inst:hunt', ({ id, name, hunt }) => {
  const box = crashBoxOf(id);
  if (box) showCrash(box, id, null, hunt);
  const here = state.view === 'instance' && state.params.id === id && state.params.tab === 'logs';
  toast(`Test finished${here ? '' : ` (${name})`}. Did it crash?`, 'info', 12000, here ? null : { label: 'Answer', onClick: () => go('instance', { id, tab: 'logs' }) });
});

async function renderLogsTab(inst, root) {
  const box = h('div', { class: 'log' });
  const hintsBox = h('div', { class: 'log-hints', 'data-inst': inst.id });
  const crashBox = h('div', { class: 'crash-box', 'data-inst': inst.id });
  call('inst:hints', inst.id).then((list) => { for (const hint of list) hintsBox.append(logHintCard(inst.id, hint)); }).catch(() => {});
  let auto = true;
  box.addEventListener('scroll', () => { auto = box.scrollTop + box.clientHeight >= box.scrollHeight - 30; });
  const add = (lines) => {
    const frag = document.createDocumentFragment();
    for (const l of lines) {
      const cls = logLineClass(l);
      frag.append(h('div', { class: cls }, l));
    }
    box.append(frag);
    while (box.childElementCount > 4000) box.firstChild.remove();
    if (auto) box.scrollTop = box.scrollHeight;
  };
  const existing = await call('inst:log', inst.id);
  if (existing.length) add(existing); else box.append(h('div', { class: 'faint' }, 'Game output appears here while Minecraft is running.'));
  state.logListeners.set(inst.id, (lines) => { if (document.body.contains(box)) add(lines); });
  root.replaceChildren(
    h('div', { class: 'toolbar' },
      h('button', { class: 'btn', type: 'button', onclick: () => { navigator.clipboard.writeText([...box.children].map((c) => c.textContent).join('\n')); toast('Log copied'); } }, icon('copy'), 'Copy'),
      h('button', { class: 'btn', type: 'button', onclick: () => call('inst:openFolder', inst.id, 'logs') }, icon('folder'), 'Logs folder'),
      h('button', { class: 'btn', type: 'button', onclick: () => call('inst:openFolder', inst.id, 'crash-reports') }, icon('alert'), 'Crash reports')),
    crashBox,
    hintsBox,
    box);
  refreshCrashBox(crashBox, inst.id).catch(() => {}); // after the tab is on the page: the box checks it still is
}

// ----- instance settings tab
async function renderInstSettings(inst, root) {
  const s = state.settings || (state.settings = await call('settings:get'));
  const versions = await loadMcVersions(true);
  const f = {
    name: h('input', { type: 'text', value: inst.name }),
    memMin: h('input', { type: 'number', min: 256, step: 256, value: inst.memoryMin || '', placeholder: `${s.memoryMin} (default)` }),
    jvm: h('textarea', { rows: 3, placeholder: 'Extra JVM arguments, e.g. -XX:+UseZGC', value: inst.jvmArgs || '' }),
    java: h('input', { type: 'text', value: inst.javaPath || '', placeholder: 'Automatic (Java …)', title: 'Leave empty to use the automatic Java' }),
    width: h('input', { type: 'number', min: 0, value: inst.resolution?.width || '', placeholder: 'default' }),
    height: h('input', { type: 'number', min: 0, value: inst.resolution?.height || '', placeholder: 'default' }),
    server: h('input', { type: 'text', value: inst.joinServer || '', placeholder: 'e.g. play.example.net:25565' }),
  };
  const info = await call('inst:memoryInfo', inst.id).catch(() => null);
  let memMode = info?.mode || (inst.pack ? 'recommended' : 'default');
  const memCtl = memoryControl({ totalMB: state.info?.totalMemMB, valueMB: inst.memoryMax || info?.effectiveMB || s.memoryMax, defaultMB: s.memoryMax, name: inst.name });
  call('inst:modCounts').then((c) => memCtl.setMods(c[inst.id] ?? null)).catch(() => {});
  const memModeBox = h('div');
  const MEM_MODES = [['recommended', 'Recommended'], ['default', 'Global default'], ['custom', 'Custom']];
  function drawMemMode() {
    const rec = info?.rec;
    memCtl.style.display = memMode === 'custom' ? '' : 'none';
    memModeBox.replaceChildren(
      h('div', { class: 'row wrap mem-modes', role: 'radiogroup', 'aria-label': 'Memory mode' }, MEM_MODES.map(([v, label]) => h('button', {
        class: `btn sm${memMode === v ? ' primary' : ''}`, type: 'button', role: 'radio', 'aria-checked': String(memMode === v), onclick: () => { memMode = v; drawMemMode(); },
      }, label))),
      memMode === 'recommended' && rec ? h('div', { class: 'mem-rec' },
        h('div', null, rec.reason),
        h('div', { class: 'hint' }, rec.label),
        rec.pcShort ? h('div', { class: 'mem-hint' }, rec.source === 'measured' && rec.measured?.more
          ? 'The game ran short of memory and this PC can\'t give it more. Close other programs while playing, or use fewer or lighter mods.'
          : 'This PC has less memory than the pack asks for. It may run badly.') : null,
        rec.guideUrl ? h('a', { href: rec.guideUrl, onclick: (e) => { e.preventDefault(); call('shell:open', rec.guideUrl).catch(() => {}); } }, "Pack's memory guide") : null) : null,
      memMode === 'recommended' && !rec ? h('div', { class: 'hint' }, 'No recommendation for this instance. The global default is used.') : null,
      memMode === 'default' ? h('div', { class: 'hint' }, `Uses the default from Settings (${JunctionMemory.gbText(s.memoryMax)}).`) : null,
      memMode !== 'recommended' && info?.hint ? h('div', { class: 'mem-hint' }, info.hint) : null);
  }
  drawMemMode();
  const javaInfo = await call('inst:presets', inst.id).catch(() => ({ major: 0, presets: [] }));
  if (!inst.javaPath && javaInfo.major) f.java.placeholder = `Automatic (Java ${javaInfo.major})`;
  let mc = inst.mcVersion;
  let loader = inst.loader?.type || 'vanilla';
  let loaderVersion = inst.loader?.version || null;
  const lvWrap = h('div');
  async function loadLv() {
    if (loader === 'vanilla') { lvWrap.replaceChildren(h('div', { class: 'hint' }, 'No loader')); loaderVersion = null; return; }
    lvWrap.replaceChildren(loading());
    try {
      const { list, default: def } = await call('loader:versions', loader, mc);
      if (!list.length) { lvWrap.replaceChildren(h('div', { class: 'hint' }, `Not available for ${mc}`)); loaderVersion = null; return; }
      if (!list.find((v) => v.version === loaderVersion)) loaderVersion = def;
      lvWrap.replaceChildren(select(list.map((v) => ({ value: v.version, label: `${v.version}${v.recommended ? ' (recommended)' : ''}` })), loaderVersion, (v) => { loaderVersion = v; }));
    } catch (e) { lvWrap.replaceChildren(h('div', { class: 'hint' }, e.message)); }
  }
  if (!inst.linked) loadLv();
  const locked = inst.linked;
  const save = async () => {
    if (!memCtl.isValid()) { toast('Fix the memory amount first.', 'error'); return; }
    const changedGame = !locked && mc !== inst.mcVersion || loader !== (inst.loader?.type || 'vanilla') || (loaderVersion || null) !== (inst.loader?.version || null);
    if (changedGame && !(await confirmDialog('Change game version?', 'Mods made for the old version or loader may not work and may need updating. Worlds opened in a newer version can\'t safely go back.', 'Change it'))) return;
    const w = Number(f.width.value) || 0;
    const hgt = Number(f.height.value) || 0;
    await call('inst:update', inst.id, {
      name: f.name.value.trim() || inst.name,
      ...(locked ? {} : { mcVersion: mc, loader: loader === 'vanilla' ? { type: 'vanilla' } : { type: loader, version: loaderVersion } }),
      memoryMode: memMode,
      ...(memMode === 'custom' ? { memoryMax: memCtl.getValue() } : {}),
      memoryMin: Number(f.memMin.value) || null,
      jvmArgs: f.jvm.value.trim(),
      javaPath: f.java.value.trim(),
      resolution: w && hgt ? { width: w, height: hgt } : null,
      joinServer: f.server.value.trim(),
    });
    toast('Saved', 'good');
    go('instance', { id: inst.id, tab: 'settings' });
  };
  const lockedField = (label, value) => h('label', { class: 'field', title: `Set by ${inst.pack?.name}. Unlink the modpack to change it.` }, h('span', { class: 'row', style: { gap: '6px' } }, label, icon('lock', 12)), h('input', { type: 'text', value, disabled: true }));
  const windowSection = h('div', { class: 'section' }, h('h3', null, 'Game window & server'),
    h('div', { class: 'form-grid' },
      h('label', { class: 'field' }, 'Window width', f.width),
      h('label', { class: 'field' }, 'Window height', f.height),
      h('label', { class: 'field' }, 'Join server on launch', f.server)));
  root.replaceChildren(
    locked ? packSettingsSection(inst) : null,
    h('div', { class: 'section' }, h('h3', null, 'General'),
      locked ? h('p', null, `${inst.pack.name} sets the Minecraft version and the loader. Unlink the modpack above to change them.`) : null,
      h('div', { class: 'form-grid' },
        h('label', { class: 'field' }, 'Name', f.name),
        h('div', { class: 'field' }, 'Picture', h('div', { class: 'row', style: { gap: '10px' } }, avatar(inst, 'sm'),
          h('button', { class: 'btn', type: 'button', onclick: () => changeIcon(inst) }, icon('edit', 14), 'Change picture…'))),
        locked ? lockedField('Minecraft version', inst.mcVersion) : h('label', { class: 'field' }, 'Minecraft version', select(versions.map((v) => ({ value: v.id, label: v.type === 'release' ? v.id : `${v.id} (${v.type})` })), mc, (v) => { mc = v; loadLv(); })),
        locked ? lockedField('Loader', LOADER[inst.loader?.type] || inst.loader?.type || 'Vanilla') : h('label', { class: 'field' }, 'Loader', select(Object.entries(LOADER).map(([k, l]) => ({ value: k, label: l })), loader, (v) => { loader = v; loadLv(); })),
        locked ? lockedField('Loader version', inst.loader?.version || '—') : h('label', { class: 'field' }, 'Loader version', lvWrap))),
    h('div', { class: 'section' }, h('h3', null, 'Memory'),
      h('p', null, 'How much of your PC\'s memory the game may use. Recommended lets Junction choose.'),
      memModeBox,
      memCtl),
    windowSection,
    h('details', { class: 'section fold', open: Boolean(inst.javaPath || inst.jvmArgs || inst.memoryMin) }, h('summary', null, 'Advanced'),
      h('p', null, 'Most people never need this. Java is downloaded automatically in the version Minecraft needs.'),
      h('div', { class: 'form-grid' },
        h('label', { class: 'field' }, 'Minimum memory (MB)', f.memMin),
        h('label', { class: 'field' }, 'Java executable', h('div', { class: 'row' }, f.java, h('button', { class: 'btn', type: 'button', onclick: async () => { const p = await call('dialog:pickJava'); if (p) f.java.value = p; } }, 'Browse')))),
      h('label', { class: 'field', style: { marginTop: '14px' } }, 'JVM arguments', f.jvm),
      h('div', { class: 'row wrap', style: { marginTop: '8px' } }, h('span', { class: 'hint' }, 'Presets:'),
        javaInfo.presets.map((p) => h('button', {
          class: 'btn sm', type: 'button', disabled: !p.ok, title: p.ok ? p.hint : p.reason,
          onclick: async () => { const c = await call('inst:checkPreset', inst.id, p.id).catch(() => ({ ok: false, reason: 'Could not check the Java version.' })); if (!c.ok) { toast(c.reason, 'error'); return; } f.jvm.value = p.args; },
        }, p.label)),
        h('button', { class: 'btn sm ghost', type: 'button', onclick: () => { f.jvm.value = ''; } }, 'Clear')),
      javaInfo.presets.filter((p) => !p.ok).map((p) => h('div', { class: 'hint' }, `${p.label}: ${p.reason}`)),
      h('div', { class: 'hint', style: { marginTop: '8px' } }, 'Leave this empty unless a pack asks for something. Copied flag lists are often outdated and can make things worse.')),
    h('div', { class: 'inst-save' }, h('button', { class: 'btn primary', type: 'button', onclick: () => save().catch((e) => toast(e.message, 'error')) }, icon('check'), 'Save changes')),
  );
}

/** ⋯ → Rename…: only the name changes; the instance folder and everything in it stay as they are. */
function renameInstanceDialog(inst) {
  const name = h('input', { type: 'text', value: inst.name, 'aria-label': 'Instance name' });
  modal({
    title: `Rename ${inst.name}`,
    body: [h('label', { class: 'field' }, 'Name', name)],
    actions: [
      { label: 'Cancel', class: 'ghost' },
      { label: 'Rename', class: 'primary', onClick: async () => {
        const v = name.value.trim();
        if (!v) throw new Error('Type a name first.');
        if (v !== inst.name) await call('inst:update', inst.id, { name: v });
        toast(`Renamed to ${v}`, 'good');
        go('instance', state.params);
      } },
    ],
  });
}
