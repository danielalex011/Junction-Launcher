'use strict';
// A second linked modpack (inst.pack2): the offer to link a template's own pack (Content → Mods), the conversion review,
// "Add missing files" with its own review, and the second pack's block on the Settings tab. Nothing is written without a review.

const loaderText = (l) => (l ? `${LOADER[l.type] || l.type}${l.version ? ` ${l.version}` : ''}` : 'no loader');

/** "45 files and 205 config files" (what Add missing files would add). */
function missingText({ files = 0, configs = 0 } = {}) {
  const f = files ? `${files} ${files === 1 ? 'file' : 'files'}` : '';
  const c = configs ? `${configs} config ${configs === 1 ? 'file' : 'files'}` : '';
  return [f, c].filter(Boolean).join(' and ');
}

/** "Immersive Melodies: your 0.8.5 stays, New World ships 0.8.6" (a mod you have yourself that a pack also ships). */
function yourCopyLine(y, packName) {
  const named = y.yours && y.yours !== y.title ? ` (you have ${y.yours})` : '';
  return `${y.title}${named}${y.yourVersion ? `: your ${y.yourVersion} stays${y.packVersion && y.packVersion !== y.yourVersion ? `, ${packName} ships ${y.packVersion}` : ''}` : ''}`;
}

/**
 * The "Mods both packs ship" part of a review (rows from the core, see sharedPlan): whose copy of each mod is used and why.
 * The ones whose copy in use changes come first; the section is open when there are any.
 */
function sharedGroup(inst, rows) {
  if (!rows?.length || !inst.pack2) return null;
  const names = { pack: packShort(inst.pack.name), pack2: packShort(inst.pack2.name) };
  const other = (r) => names[r.use === 'pack2' ? 'pack' : 'pack2'];
  const changing = rows.filter((r) => r.switches);
  const fromSecond = rows.filter((r) => r.use === 'pack2' && r.state !== 'changed').length;
  const line = (r) => {
    const here = r.switches ? (r.blocked ? ' Only you can download it: the copy here stays until you do.' : ' Junction puts it in place of the copy here.')
      : r.state === 'stays' ? ' Already this version here.' : '';
    if (r.state === 'changed') {
      return { badge: 'Your version stays', cls: 'warn', text: `The copy here${r.hereVersion ? ` (${r.hereVersion})` : ''} isn’t either pack’s file, so it stays. ${names[r.use]} ships ${r.usedVersion}, ${other(r)} ships ${r.otherVersion}.` };
    }
    if (r.chosen) return { badge: `${names[r.use]}’s copy: your pick`, cls: r.use === 'pack2' ? 'second' : 'good', text: `You picked ${names[r.use]}’s ${r.usedVersion} in the mod check, so it stays; ${other(r)} ships ${r.otherVersion}.${here}` };
    return { badge: `newer in ${names[r.use]}`, cls: r.use === 'pack2' ? 'second' : 'good', text: `${names[r.use]}’s ${r.usedVersion} is used; ${other(r)} ships ${r.otherVersion}.${here}` };
  };
  const sorted = [...changing, ...rows.filter((r) => !r.switches)];
  return h('details', { class: 'rv-group rv-shared', open: changing.length > 0 },
    h('summary', null, h('span', { class: 'rv-dot upd' }), 'Mods both packs ship', h('span', { class: 'count' }, String(rows.length)),
      h('span', { class: 'muted small' }, `${fromSecond} from ${names.pack2}${changing.length ? ` · ${changing.length} ${changing.length === 1 ? 'changes' : 'change'}` : ''}`)),
    h('div', { class: 'rv-shared-list' }, sorted.map((r) => {
      const l = line(r);
      return h('div', { class: 'rv-shared-row' },
        h('div', { class: 'rv-shared-top' }, h('b', { class: 'ellipsis', title: r.title }, r.title), h('span', { class: `badge plain ${l.cls}` }, l.badge)),
        h('div', { class: 'muted small' }, l.text));
    })));
}

/** Content → Mods of a "pack + template" instance: a quiet offer when the template's own pack can be found. Fills in later. */
function convertBanner(inst, onDone) {
  const slot = h('div');
  call('pack2:candidates', inst.id).then((cands) => {
    if (!cands?.length || !document.body.contains(slot)) return;
    const c = cands[0];
    slot.replaceChildren(h('div', { class: 'notice info pack2-offer' }, icon('layers'),
      h('div', { class: 'grow' },
        h('div', null, `The mods from the template “${inst.template?.name || c.name}” come from the modpack ${c.name}.`),
        h('div', { class: 'hint' }, 'Link it as a second pack to give those mods their own locked layer. You see exactly what moves before anything changes.')),
      h('button', { class: 'btn sm', type: 'button', onclick: () => convertDialog(inst, cands, onDone) }, 'Review…')));
  }).catch(() => {});
  return slot;
}

/** The conversion review: which template files become the second pack's (exact matches only) and which stay "Added by you". */
async function convertDialog(inst, cands, onDone) {
  let pick = cands[0];
  let preview = null;
  const body = h('div', { class: 'pack2-review' }, h('div', { class: 'muted' }, 'Comparing…'));
  const versionSel = h('select', { class: 'input', onchange: (e) => { pick = { ...pick, versionId: e.target.value, versionName: e.target.selectedOptions[0]?.dataset.name || null }; load(); } });
  const packSel = cands.length > 1 ? h('select', { class: 'input', onchange: (e) => { pick = cands[Number(e.target.value)]; fillVersions(); load(); } },
    cands.map((c, i) => h('option', { value: String(i) }, `${c.name}${c.instanceName ? ` (from “${c.instanceName}”)` : ''}`))) : null;
  const fillVersions = async () => {
    versionSel.replaceChildren(h('option', { value: pick.versionId }, pick.versionName || pick.versionId));
    try {
      const list = await call('pack2:versions', inst.id, pick);
      if (!list?.length) return;
      versionSel.replaceChildren(...list.map((v) => h('option', { value: v.id, 'data-name': v.versionNumber, selected: String(v.id) === String(pick.versionId) }, `${v.versionNumber}${v.releaseType && v.releaseType !== 'release' ? ` (${v.releaseType})` : ''}`)));
    } catch { /* only the found version */ }
  };
  const m = modal({
    title: 'Link a second modpack',
    wide: true,
    body,
    actions: [
      { label: 'Cancel', class: 'ghost' },
      { label: 'Link as second pack', class: 'primary', icon: 'layers', onClick: async () => {
        if (!preview || preview.blocked) return true;
        const r = await call('pack2:convert', inst.id, pick, { expectMoves: preview.moves.length });
        toast(`${preview.pack.name} is now the second pack: ${r.moved} ${r.moved === 1 ? 'file' : 'files'} moved into its layer`, 'good');
        onDone?.();
        setTimeout(() => afterModChange(inst.id), 0);
        return false;
      } },
    ],
  });
  const linkBtn = () => $('.m-foot .btn.primary', m.el);
  const load = async () => {
    preview = null;
    if (linkBtn()) linkBtn().disabled = true;
    body.replaceChildren(head(), h('div', { class: 'muted' }, 'Comparing…'));
    let p;
    try { p = await callPack('pack2:convertPreview', inst.id, pick); } catch (e) { body.replaceChildren(head(), h('div', { class: 'notice warn' }, icon('alert'), e.message)); return; }
    if (!p || p.cancelled) { m.close(); return; }
    preview = p;
    if (linkBtn()) linkBtn().disabled = Boolean(p.blocked) || !p.moves.length;
    if (p.early) { body.replaceChildren(head(), h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), p.blocked)); return; } // nothing was downloaded
    const ps = packShort(p.pack.name);
    const ms = packShort(inst.pack.name);
    const why = { 'other version': 'another version than the pack’s', 'second copy': 'a second copy', 'not in pack': 'not in the pack' };
    body.replaceChildren(
      head(),
      p.blocked ? h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), p.blocked) : null,
      !p.blocked && !p.moves.length ? h('div', { class: 'notice warn', style: { margin: 0 } }, icon('alert'), `None of the template’s files are exactly ${ps} ${p.pack.versionName || ''}’s. Try another version.`) : null,
      h('div', { class: 'rv-keep' },
        h('div', null, icon('check', 14), `${p.moves.length} ${p.moves.length === 1 ? 'file is' : 'files are'} exactly ${ps}’s and move${p.moves.length === 1 ? 's' : ''} into its layer.`),
        p.stays.length ? h('div', null, icon('check', 14), `${p.stays.length} template ${p.stays.length === 1 ? 'file stays' : 'files stay'} “Added by you” (not an exact match).`) : null,
        h('div', null, icon('check', 14), p.yours ? `${p.yours} ${p.yours === 1 ? 'file' : 'files'} you added yourself ${p.yours === 1 ? 'is' : 'are'} not touched.` : 'Nothing you added yourself is touched.'),
        p.mainHas ? h('div', null, icon('info', 14), `${p.mainHas} of ${ps}’s files are already in ${ms}: the main pack keeps them.`) : null,
        p.missing ? h('div', null, icon('info', 14), `${p.missing} of ${ps}’s files aren’t here. Adding them is a separate step afterwards, with its own review.`) : null,
        h('div', null, icon('info', 14), 'Only Junction’s list of which file belongs where changes. No file is downloaded, changed or deleted.'),
        p.loaderPick?.from === 'pack2' ? h('div', null, icon('info', 14), `${loaderText(p.loader)}: ${shortNames(p.loaderPick.reason, [inst.pack.name, p.pack.name])} The loader switches when you add the missing files.`) : null),
      group('Moves into the second pack', p.moves.map((x) => x.title)),
      group('Stays “Added by you”', p.stays.map((x) => `${x.title} (${why[x.why] || x.why})`)));
  };
  const head = () => h('div', { class: 'pack2-pick' },
    h('p', { style: { margin: 0 } }, `${inst.pack.name} stays the main pack: it sets Minecraft ${inst.mcVersion} and the loader, and its config files win. Where both packs ship a mod, the newer copy is used.`),
    h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap' } }, packSel, versionSel));
  const group = (title, rows) => (rows.length ? h('details', { class: 'rv-group' },
    h('summary', null, title, h('span', { class: 'count' }, String(rows.length))),
    h('div', { class: 'rv-cfg' }, rows.slice().sort((a, b) => a.localeCompare(b)).map((t) => h('div', null, t)))) : null);
  await fillVersions();
  await load();
}

/** "Add missing files": shows exactly what would be added (and what isn't, and why) before anything is downloaded or written. */
async function addMissingDialog(inst, onDone) {
  const p = await callPack('pack2:missingPreview', inst.id).catch((e) => { toast(e.message, 'error'); return null; });
  if (!p || p.cancelled) return;
  const full = p.pack2.name;
  const name = packShort(full); // the title has the full name
  const mainName = packShort(inst.pack.name);
  const nothing = !p.add.length && !p.configs.length && !p.newer;
  const total = p.add.length + p.configs.length + (p.newer || 0);
  const group = (title, rows, open = false) => (rows.length ? h('details', { class: 'rv-group', open },
    h('summary', null, title, h('span', { class: 'count' }, String(rows.length))),
    h('div', { class: 'rv-cfg' }, rows.map((t) => h('div', null, t)))) : null);
  const blocked = p.add.filter((f) => f.blocked).length;
  modal({
    title: `Add ${full}’s missing files`,
    wide: true,
    body: h('div', { class: 'pack2-review' },
      nothing ? h('p', { style: { margin: 0 } }, `Nothing is missing: every file of ${name} ${p.pack2.versionName || ''} is here, or the main pack ships it, or you have your own copy.`) : null,
      h('div', { class: 'rv-keep' },
        p.add.length ? h('div', null, icon('download', 14), `${p.add.length} ${p.add.length === 1 ? 'file is' : 'files are'} added to the ${name} layer${p.bytes ? ` (about ${fmtBytes(p.bytes)})` : ''}.`) : null,
        p.newer ? h('div', null, icon('download', 14), `${p.newer} ${p.newer === 1 ? 'mod gets' : 'mods get'} the newer copy in place of the one here (listed under “Mods both packs ship”).`) : null,
        blocked ? h('div', { class: 'warn' }, icon('alert', 14), `${blocked} of them can only be downloaded from CurseForge by you. Junction shows you which and watches your Downloads folder.`) : null,
        p.configs.length ? h('div', null, icon('download', 14), `${p.configs.length} config ${p.configs.length === 1 ? 'file is' : 'files are'} added. Config files that are already here are never overwritten.`) : null,
        p.keptConfigs ? h('div', null, icon('check', 14), `${p.keptConfigs} config ${p.keptConfigs === 1 ? 'file stays' : 'files stay'} as ${p.keptConfigs === 1 ? 'it is' : 'they are'}.`) : null,
        p.mainConfigs ? h('div', null, icon('check', 14), `${p.mainConfigs} config ${p.mainConfigs === 1 ? 'file' : 'files'} ${mainName} also ships: the main pack’s version is used.`) : null,
        p.mainCovers.length ? h('div', null, icon('check', 14), `${p.mainCovers.length} ${p.mainCovers.length === 1 ? 'mod' : 'mods'} ${mainName} ships too: its copy is used.`) : null,
        p.yoursKept.length ? h('div', null, icon('check', 14), `${p.yoursKept.length} ${p.yoursKept.length === 1 ? 'mod you have' : 'mods you have'} in another version: yours ${p.yoursKept.length === 1 ? 'stays' : 'stay'}.`) : null,
        p.loader ? h('div', null, icon('info', 14), `The loader changes from ${loaderText(p.loader.from)} to ${loaderText(p.loader.to)}: ${shortNames(p.loader.reason, [inst.pack.name, full])}`) : null,
        p.needsPackFile ? h('div', null, icon('info', 14), `${name}’s own pack file is read for its config and bundled files (downloaded into the cache if it isn’t there).`) : null,
        nothing ? null : h('div', null, icon('info', 14), 'Mods, resource packs, shaders and configs are backed up first, so you can undo this.'),
        nothing ? null : h('div', null, icon('info', 14), MODFIX_AFTER_NOTE)),
      sharedGroup(inst, p.shared),
      group('Added', p.add.map((f) => `${f.title}${f.blocked ? ' (download from CurseForge)' : ''}`), p.add.length <= 12),
      group('Config files added', p.configs),
      group(`Not added: ${mainName} has it`, p.mainCovers),
      group('Not added: you have your own copy', p.yoursKept.map((y) => yourCopyLine(y, name)))),
    actions: nothing ? [{ label: 'Close', class: 'primary' }] : [
      { label: 'Cancel', class: 'ghost' },
      { label: `Add ${total} ${total === 1 ? 'file' : 'files'}`, class: 'primary', icon: 'download', onClick: async () => {
        const r = await callPack('pack2:addMissing', inst.id, { add: p.add.length, configs: p.configs.length, newer: p.newer || 0 });
        if (r.cancelled) return true;
        const n = r.added.length + r.configs + (r.switched?.length || 0);
        toast(`Added ${n} ${name} ${n === 1 ? 'file' : 'files'}${r.loader ? `, now on ${loaderText(r.loader)}` : ''}`, 'good');
        await handleInstallResult({ ...r, installed: [] }, inst.id);
        onDone?.();
        if (!r.blockedSession) setTimeout(() => afterModChange(inst.id), 0);
        return false;
      } },
    ],
  });
}

/**
 * Settings → Modpack: the second pack with its own picture, version, update check and Change version (only its own files change),
 * which loader build is used and why, Add missing files and Unlink. Its full name is said once; the rest of the block uses the short one.
 * Returns { el, check } (check: its update check, for "Update both" next to the main pack).
 */
function secondPackSettings(inst) {
  const p2 = inst.pack2;
  const short = packShort(p2.name);
  const mainShort = packShort(inst.pack.name);
  const loaderLine = h('div', { class: 'muted small' }, 'Loader: …');
  const missingBtn = h('button', { class: 'btn', type: 'button', hidden: true, onclick: () => addMissingDialog(inst, () => go('instance', { id: inst.id, tab: 'settings' })) }, icon('download'), 'Add missing files…');
  const changeBtn = h('button', { class: 'btn', type: 'button', onclick: () => switchVersionDialog(inst, 'pack2') }, icon('refresh'), 'Change version');
  const status = h('span', { class: 'faint' }, ' · Checking for updates…');
  const pic = h('span', { class: 'ps2-pic' }, avatar({ icon: p2.icon || null, title: p2.name }, 'sm'));
  call('pack2:icon', inst.id).then((url) => { if (url && url !== p2.icon) pic.replaceChildren(avatar({ icon: url, title: p2.name }, 'sm')); }).catch(() => {});
  const check = call('pack2:checkUpdate', inst.id);
  check.then((u) => {
    if (!u) { status.className = 'ps2-ok'; status.textContent = ' · Up to date'; return; }
    status.className = 'ps2-new';
    status.replaceChildren(' · ', h('button', { class: 'linkish', type: 'button', title: `Review ${short} ${u.versionName}`, onclick: () => packReviewDialog(inst, { id: u.versionId, versionNumber: u.versionName }, 'pack2') }, `${u.versionName} available`));
  }).catch(() => { status.className = 'faint'; status.textContent = " · Couldn't check for updates"; });
  call('pack2:summary', inst.id).then((s) => {
    if (!s) return;
    const l = s.loader;
    const used = `${loaderText(l.used)} is used.`;
    const why = l.pending
      ? `${l.pick.reason} It switches to ${loaderText(l.pick.loader)} when you add ${short}’s missing files.`
      : l.pick.from === 'pack2' ? l.pick.reason : l.second?.version && l.main?.version ? l.pick.reason : `${mainShort} sets it.`;
    loaderLine.textContent = `Loader: ${used} ${shortNames(why, [inst.pack.name, p2.name])}`;
    if (s.missing > 0 || s.newerCopies > 0) {
      missingBtn.hidden = false;
      const absent = s.missing > 0 ? `${missingText({ files: s.missingFiles, configs: s.missingConfigs })} of ${short} aren't here yet. ` : '';
      const newer = s.newerCopies > 0 ? `${s.newerCopies} ${s.newerCopies === 1 ? 'mod has' : 'mods have'} a newer copy to bring in. ` : '';
      missingBtn.title = `${absent}${newer}Shows what would change first.`;
      missingBtn.replaceChildren(icon('download'), `Add missing files (${(s.missingFiles || 0) + (s.newerCopies || 0) || s.missingConfigs})…`);
    }
  }).catch(() => { loaderLine.textContent = ''; });
  const el = h('div', { class: 'ps-second' },
    h('div', { class: 'ps-installed' },
      pic,
      h('div', { class: 'grow', style: { minWidth: 0 } },
        h('div', { class: 'i-title ellipsis', title: p2.name }, p2.name, h('span', { class: 'badge plain', style: { marginLeft: '8px' } }, 'Second pack')),
        h('div', { class: 'muted small' }, `Version ${p2.versionName || '?'} · ${SRC[p2.source] || p2.source}`, status),
        h('div', { class: 'muted small' }, `Its own locked layer. A mod both packs ship is used in the newer version; ${mainShort}’s config files win, and it sets Minecraft and the loader type.`),
        loaderLine),
      h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap', justifyContent: 'flex-end' } }, missingBtn, changeBtn)),
    psAction(`Unlink ${short}`, `Its files stay and become “Added by you”. ${mainShort} stays linked.`, h('button', { class: 'btn danger', type: 'button', onclick: () => unlinkSecondDialog(inst) }, icon('x'), 'Unlink…')));
  return { el, check: check.catch(() => null) };
}

/** A sentence from the core names packs in full: after the first full mention on screen, the short names read better. */
function shortNames(text, names) {
  let out = String(text || '');
  for (const n of names) if (n && packShort(n) !== n) out = out.split(n).join(packShort(n));
  return out;
}

async function unlinkSecondDialog(inst) {
  const short = packShort(inst.pack2.name);
  const ok = await confirmDialog(`Unlink ${inst.pack2.name}?`,
    `${short}’s files stay in this instance and become “Added by you”, with all the normal controls. ${packShort(inst.pack.name)} stays linked. Nothing is deleted.`,
    'Unlink', true);
  if (!ok) return;
  try { await call('pack2:unlink', inst.id); toast(`${short} is unlinked`, 'good'); go('instance', { id: inst.id, tab: 'settings' }); } catch (e) { toast(e.message, 'error'); }
}
