'use strict';
// Toasts, modals and menus, plus the new-instance, export and blocked-download dialogs. Plain script: shares one global scope with the other src/renderer files (load order is in index.html).

// ---------------------------------------------------------------- toasts, modals, menus
/** action: { label, onClick } adds one button (the toast closes when it's pressed). */
function toast(msg, type = 'info', ms = 4500, action = null) {
  if (type === 'error' && msg === 'Cancelled') return; // the user stopped it themselves; the Activity panel already says so
  const t = h('div', { class: `toast ${type}${action ? ' has-action' : ''}` }, h('span', null, msg),
    action ? h('button', { class: 'btn sm', type: 'button', onclick: () => { t.remove(); action.onClick(); } }, action.label) : null);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), type === 'error' ? Math.max(ms, 8000) : ms);
}

/**
 * backdropClose: false keeps the window open when the dark area around it is clicked (only Back, X or Esc close it).
 * keepOpen('esc' | 'backdrop'): asked before either closes the window; true means the window used it itself (a step with a Back button).
 */
function modal({ title, body, actions = [], wide = false, onClose, headExtra, backdropClose = true, keepOpen = null }) {
  const root = $('#modal-root');
  if (typeof closeActivity === 'function' && activityUi?.open) closeActivity(); // the Activity panel would sit on top of (or behind) the window
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    if (onClose) onClose();
  };
  const onKey = (e) => {
    if (e.key !== 'Escape' || root.lastElementChild !== overlay) return; // Esc is for the window on top
    if (!keepOpen?.('esc')) close();
  };
  const foot = actions.length ? h('div', { class: 'm-foot' }, actions.map((a) => {
    const b = h('button', { class: `btn ${a.class || ''}`, type: 'button', disabled: a.disabled }, a.icon ? icon(a.icon) : null, a.label);
    b.addEventListener('click', async () => {
      if (!a.onClick) return close();
      b.disabled = true;
      try {
        const keep = await a.onClick(b);
        if (keep !== true) close();
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        if (!closed) b.disabled = false;
      }
    });
    return b;
  })) : null;
  const m = h('div', { class: `modal ${wide ? 'wide' : ''}`, role: 'dialog' },
    h('div', { class: 'm-head' }, headExtra || null, h('h2', null, title), h('button', { class: 'btn ghost icon', type: 'button', onclick: close, title: 'Close' }, icon('x'))),
    h('div', { class: 'm-body' }, body),
    foot);
  const overlay = h('div', { class: 'overlay', onmousedown: (e) => { if (backdropClose && e.target === overlay && !keepOpen?.('backdrop')) close(); } }, m);
  root.append(overlay);
  document.addEventListener('keydown', onKey);
  return { close, el: m, body: $('.m-body', m) };
}

function confirmDialog(title, text, okLabel = 'OK', danger = false, cancelLabel = 'Cancel') {
  return new Promise((resolve) => {
    let answered = false;
    modal({
      title,
      body: h('p', { style: { margin: 0, lineHeight: 1.5 } }, text),
      actions: [
        { label: cancelLabel, class: 'ghost', onClick: () => { answered = true; resolve(false); } },
        { label: okLabel, class: danger ? 'danger solid' : 'primary', onClick: () => { answered = true; resolve(true); } },
      ],
      onClose: () => { if (!answered) resolve(false); },
    });
  });
}

/**
 * Warning for files that aren't on Modrinth or CurseForge. d = { title, message, detail, buttons } from the core.
 * Resolves true only for "Install anyway"; "Don't install", Esc, X and a click outside all mean no.
 */
function unknownFilesDialog(d) {
  return new Promise((resolve) => {
    let answered = false;
    modal({
      title: d.title,
      backdropClose: false,
      body: h('div', null,
        h('div', { class: 'notice warn', style: { margin: '0 0 12px' } }, icon('alert'), h('strong', null, d.message)),
        h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.5 } }, d.detail)),
      actions: [
        { label: d.buttons[1], class: 'ghost', onClick: () => { answered = true; resolve(true); } },
        { label: d.buttons[0], class: 'primary', onClick: () => { answered = true; resolve(false); } },
      ],
      onClose: () => { if (!answered) resolve(false); },
    });
  });
}

/** Installs a pack from Modrinth / CurseForge; asks first when it brings files neither platform hosts. */
async function installPackChecked(opts) {
  let r = await callPack('pack:installFromSource', opts);
  if (r?.confirmUnknown) {
    if (!(await unknownFilesDialog(r.confirmUnknown))) return { cancelled: true };
    r = await callPack('pack:installFromSource', { ...opts, acceptUnknown: true });
  }
  return r;
}

/** A "place" a menu can open at, such as the mouse pointer for a right-click. */
function pointAnchor(x, y) {
  return { getBoundingClientRect: () => ({ left: x, right: x, top: y, bottom: y, width: 0, height: 0 }) };
}

function popupMenu(anchor, items) {
  document.querySelectorAll('.menu').forEach((m) => m.remove());
  const menu = h('div', { class: 'menu' }, items.map((it) => (it === '-' ? h('hr') : h('button', {
    type: 'button', class: it.danger ? 'danger' : '', onclick: () => { menu.remove(); it.onClick(); },
  }, it.icon ? icon(it.icon) : null, it.label))));
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const leftEdge = r.left + r.width / 2 < window.innerWidth / 2 ? r.left : r.right - mw; // open toward the middle of the window
  menu.style.left = `${Math.max(8, Math.min(leftEdge, window.innerWidth - mw - 8))}px`;
  const wanted = r.bottom + mh + 6 > window.innerHeight ? r.top - mh - 6 : r.bottom + 6;
  menu.style.top = `${Math.max(8, Math.min(wanted, window.innerHeight - mh - 8))}px`; // never off the top or bottom of the window
  const first = menu.querySelector('button');
  setTimeout(() => {
    const close = () => { menu.remove(); document.removeEventListener('mousedown', off, true); document.removeEventListener('keydown', esc, true); };
    function off(e) { if (!menu.contains(e.target)) close(); }
    function esc(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
    document.addEventListener('mousedown', off, true);
    document.addEventListener('keydown', esc, true);
    menu.addEventListener('click', close);
  }, 0);
  if (first && anchor.getBoundingClientRect().width === 0) first.focus(); // opened by right-click or the menu key: keyboard users can go straight in
}

function loading(text = 'Loading…') {
  return h('div', { class: 'loading' }, h('div', { class: 'spinner' }), text);
}

function select(options, value, onchange, attrs = {}) {
  const s = h('select', { ...attrs, onchange: (e) => onchange && onchange(e.target.value) },
    options.map((o) => (typeof o === 'string' ? h('option', { value: o }, o) : h('option', { value: o.value }, o.label))));
  s.value = value ?? '';
  return s;
}

// ---------------------------------------------------------------- new instance dialog
/** One plain sentence under the loader buttons, for people who have never heard of a "mod loader". */
const LOADER_HINTS = {
  vanilla: 'Plain Minecraft with no mods. Pick this if you just want to play.',
  fabric: 'The most popular choice for mods: light and fast. A good pick if you are not sure.',
  quilt: 'Works with most Fabric mods. Fewer mods are made only for it.',
  forge: 'The classic mod loader, used by many big, older modpacks.',
  neoforge: 'The newer branch of Forge. Pick it when a mod or modpack asks for NeoForge.',
};

async function newInstanceDialog(preset = {}) {
  let snapshots = Boolean(state.settings?.showSnapshots);
  let versions = await loadMcVersions(snapshots);
  let loader = preset.loader || 'fabric';
  let mc = preset.mcVersion || versions[0]?.id;
  let loaderVersion = null;
  let nameTouched = false;
  let templates = null; // null = still reading them
  let leftOut = null; // a template just made here that had to leave files out
  let templateId = null; // null = start blank
  let templateName = '';
  let startMode = 'blank'; // 'blank' | 'template' | 'pack' (a modpack plus a template)
  let pickedPack = null;
  const nameInput = h('input', { type: 'text', placeholder: 'Instance name', oninput: () => { nameTouched = true; drawNewPic(); } });
  // The new instance's picture: a random symbol (like the icon editor's Randomize), changed in the icon editor before it's made.
  // A modpack start uses the pack's own picture, so the button hides there.
  let iconChoice = null; // null until the symbols are loaded; then core picks a random one if it is still null
  const picBtn = h('button', {
    class: 'ni-pic', type: 'button', title: 'Change picture', 'aria-label': 'Change picture',
    onclick: () => openIconEditor({ id: null, name: nameInput.value.trim(), icon: null, iconStyle: iconChoice?.kind === 'symbol' ? { symbol: iconChoice.symbol, color: iconChoice.color } : null, iconSrc: iconChoice?.dataUrl || null },
      { draft: (c) => { iconChoice = c; drawNewPic(); }, choice: iconChoice }),
  });
  function drawNewPic() {
    picBtn.hidden = startMode === 'pack';
    if (iconChoice?.kind === 'symbol' && typeof iconEditorCatalog !== 'undefined' && iconEditorCatalog) picBtn.replaceChildren(iconSymbolTile(iconEditorCatalog, iconChoice.symbol, iconChoice.color, 40));
    else if (iconChoice?.dataUrl) picBtn.replaceChildren(h('img', { src: iconChoice.dataUrl, alt: '' }));
    else { const n = nameInput.value.trim() || '?'; picBtn.replaceChildren(h('span', { class: 'ni-letter', style: { background: hashColor(n) } }, n[0].toUpperCase())); }
  }
  if (typeof iconEditorLoadCatalog === 'function') iconEditorLoadCatalog().then((cat) => {
    if (!iconChoice) iconChoice = { kind: 'symbol', symbol: cat.symbols[Math.floor(Math.random() * cat.symbols.length)].id, color: cat.colors[Math.floor(Math.random() * cat.colors.length)].id };
    drawNewPic();
  }).catch(() => {});
  // Pre-filled until the user types their own: "<pack> + <template>", the template's name, or "<loader> <version>". The "(2)" rule only applies when the name is already taken.
  const autoName = () => {
    setTimeout(drawNewPic, 0); // after the name below is filled in (the letter picture uses it)
    if (nameTouched) return;
    if (startMode === 'pack') nameInput.value = pickedPack && templateId ? `${pickedPack.title} + ${templateName}` : '';
    else nameInput.value = templateId ? templateName : `${LOADER[loader]} ${mc}`;
  };
  const mcSelectWrap = h('div');
  const loaderVerWrap = h('div');
  // Folded: the picked loader version is right for nearly everyone. It opens by itself when the loader can't be used, so the reason is seen.
  const loaderVerBox = h('details', { class: 'adv' }, h('summary', null, 'Advanced: loader version'), loaderVerWrap);
  const status = h('div', { class: 'hint' });

  const renderMcSelect = () => {
    mcSelectWrap.replaceChildren(select(versions.map((v) => ({ value: v.id, label: v.type === 'release' ? v.id : `${v.id} (${v.type})` })), mc, (v) => { mc = v; autoName(); loadLoaderVersions(); }));
  };
  async function loadLoaderVersions() {
    loaderVersion = null;
    loaderVerBox.hidden = loader === 'vanilla';
    if (loader === 'vanilla') { loaderVerWrap.replaceChildren(h('div', { class: 'hint' }, 'No mod loader — plain Minecraft.')); status.textContent = ''; return; }
    loaderVerWrap.replaceChildren(loading('Fetching versions…'));
    try {
      const { list, default: def } = await call('loader:versions', loader, mc);
      if (!list.length) {
        loaderVerBox.open = true;
        loaderVerWrap.replaceChildren(h('div', { class: 'notice warn' }, icon('alert'), `${LOADER[loader]} isn't available for Minecraft ${mc}.`));
        return;
      }
      loaderVersion = def;
      loaderVerWrap.replaceChildren(select(list.map((v) => ({ value: v.version, label: `${v.version}${v.recommended ? '  (recommended)' : ''}${!v.stable ? '  (beta)' : ''}` })), def, (v) => { loaderVersion = v; }));
    } catch (e) {
      loaderVerBox.open = true;
      loaderVerWrap.replaceChildren(h('div', { class: 'notice warn' }, icon('alert'), e.message));
    }
  }
  const loaderHint = h('div', { class: 'hint' });
  const showLoaderHint = () => { loaderHint.textContent = LOADER_HINTS[loader] || ''; };
  const seg = h('div', { class: 'seg' }, Object.entries(LOADER).map(([k, label]) => h('button', {
    type: 'button', class: k === loader ? 'on' : '', onclick: (e) => {
      loader = k;
      showLoaderHint();
      seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.currentTarget));
      autoName();
      loadLoaderVersions();
    },
  }, label)));
  showLoaderHint();
  const snapToggle = h('label', { class: 'check small muted' }, h('input', {
    type: 'checkbox', checked: snapshots, onchange: async (e) => {
      snapshots = e.target.checked;
      versions = await loadMcVersions(snapshots);
      if (!versions.find((v) => v.id === mc)) mc = versions[0]?.id;
      renderMcSelect();
    },
  }), 'Show snapshots');

  // Start from: Blank, one of the saved templates, or a modpack plus a template (the modpack decides Minecraft version and loader)
  const templateWrap = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px', marginTop: '10px' } });
  const gameFields = h('div', { style: { display: 'contents' } });
  const startSeg = h('div', { class: 'seg' },
    h('button', { type: 'button', class: 'on', onclick: (e) => setStart(e.currentTarget, 'blank') }, 'Blank'),
    h('button', { type: 'button', onclick: (e) => setStart(e.currentTarget, 'template') }, 'Template'),
    h('button', { type: 'button', onclick: (e) => setStart(e.currentTarget, 'pack') }, 'Modpack + template'));
  /** Start with the template's own Minecraft version, loader and name. All of them can still be changed. */
  function useTemplateDefaults() {
    const t = templates?.find((x) => x.id === templateId);
    if (!t) return;
    templateName = t.name;
    if (startMode === 'pack') { autoName(); return; } // the modpack decides
    if (t.mcVersion) { if (!versions.some((v) => v.id === t.mcVersion)) versions = [{ id: t.mcVersion, type: 'release' }, ...versions]; mc = t.mcVersion; renderMcSelect(); }
    const k = t.loader?.type;
    if (k && LOADER[k]) { loader = k; showLoaderHint(); seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.textContent === LOADER[k])); }
    nameTouched = false;
    autoName();
    loadLoaderVersions();
  }
  function packPickRow() {
    const label = h('span', { class: 'grow ellipsis' }, pickedPack ? pickedPack.title : 'No modpack chosen yet');
    return h('div', { class: 'row', style: { gap: '10px' } }, pickedPack ? avatar({ icon: pickedPack.icon, title: pickedPack.title }, 'sm') : null, label,
      h('button', { class: 'btn sm', type: 'button', onclick: async () => {
        const p = await pickModpackDialog();
        if (p) { pickedPack = p; autoName(); drawStart(); }
      } }, icon('pack', 14), pickedPack ? 'Change modpack' : 'Choose modpack…'));
  }
  function drawStart() {
    gameFields.style.display = startMode === 'pack' ? 'none' : 'contents';
    if (startMode === 'blank') { templateWrap.replaceChildren(); return; }
    const make = { value: '+new', label: 'New template…' }; // '+' is never in a template's id
    const pick = !templates ? loading()
      : !templates.length ? [h('div', { class: 'small muted' }, 'You don’t have a template yet. Make one from:'), newTemplateChoices(openStep)]
        : select([...templates.map((t) => ({ value: t.id, label: `${t.name} (${tplCountText(t.counts)})` })), make], templateId, (v) => {
          if (v === make.value) { openStep('choose'); return; }
          templateId = v; leftOut = null; useTemplateDefaults(); drawStart();
        }, { 'aria-label': 'Template' });
    const lost = leftOut?.id === templateId ? leftOut.skipped.length : 0;
    templateWrap.replaceChildren(
      startMode === 'pack' ? h('div', { class: 'field' }, h('span', { class: 'small muted', style: { fontWeight: 600 } }, 'Modpack'), packPickRow()) : null,
      startMode === 'pack' ? h('div', { class: 'field' }, h('span', { class: 'small muted', style: { fontWeight: 600 } }, 'Template'), pick) : h('div', { class: 'field' }, pick),
      lost ? h('div', { class: 'row small muted' }, h('span', null, `${lost} file${lost === 1 ? ' was' : 's were'} left out of this template.`), h('button', { class: 'linklike', type: 'button', onclick: () => tplSkippedDialog(leftOut) }, 'Show')) : null,
      startMode === 'template' && !templates?.length ? null : h('div', { class: 'hint' }, startMode === 'pack'
        ? 'The modpack is installed as usual and decides the Minecraft version and loader. Junction then shows what the template would add, leaving out what the pack already has, and installs nothing until you confirm. Your additions are kept apart from the pack, so pack updates never touch them.'
        : 'Pick the Minecraft version and loader below. Junction looks up the newest matching version of each project and shows you a list before installing anything.'));
  }
  function setStart(btn, mode) {
    startSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
    startMode = mode;
    if (mode === 'blank' || !templates?.length) { templateId = null; autoName(); drawStart(); return; }
    templateId = templateId || templates[0].id;
    useTemplateDefaults();
    autoName();
    drawStart();
  }
  const startButton = () => startSeg.querySelector('button.on');
  call('template:list').catch(() => []).then((l) => { templates = l; if (startMode !== 'blank') setStart(startButton(), startMode); });

  // "New template…": the same window shows one step at a time instead of the fields. Nothing is saved until Save template, and
  // Back and Esc go back one step (to the three ways when they were a step of their own), Cancel returns to the fields.
  const stepBox = h('div', { class: 'tpl-step', hidden: true });
  const stepFoot = h('div', { class: 'm-foot', hidden: true });
  let step = null;
  let gone = false; // the window was closed
  function showStep(title) {
    for (const el of m.body.children) if (el !== stepBox) el.hidden = Boolean(step);
    stepBox.hidden = !step;
    stepFoot.hidden = !step;
    $('.m-foot', m.el).hidden = Boolean(step);
    $('h2', m.el).textContent = title;
    m.body.scrollTop = 0;
  }
  function closeStep() {
    step = null;
    showStep('New instance');
    stepBox.replaceChildren();
    drawStart(); // the dropdown shows the template that was picked before
    $('select, button', templateWrap)?.focus();
  }
  /** way: 'choose' (the three ways) or one of NEW_TEMPLATE_WAYS. fromChoose: it was picked in the 'choose' step, so Back returns there. */
  function openStep(way, fromChoose = false) {
    const mine = way === 'choose' ? { title: 'New template', el: [tplLabel('Make a template from:'), newTemplateChoices((w) => openStep(w, true))] } : newTemplateStep(way, { loader, mc, versions }, () => refreshSave());
    step = mine;
    mine.back = () => {
      if (!fromChoose) { closeStep(); return; }
      openStep('choose');
      stepBox.querySelectorAll('.tpl-way')[NEW_TEMPLATE_WAYS.findIndex((w) => w.id === way)]?.focus();
    };
    const back = h('button', { class: 'btn ghost sm tpl-back', type: 'button', onclick: mine.back }, icon('arrowLeft', 14), 'Back');
    const cancel = h('button', { class: 'btn ghost', type: 'button', onclick: closeStep }, 'Cancel');
    const save = mine.save ? h('button', { class: 'btn primary', type: 'button', onclick: saveStep }, icon('check'), 'Save template') : null;
    const busy = h('span', { class: 'grow row small muted', hidden: true }, h('div', { class: 'spinner', style: { width: '14px', height: '14px' } }), mine.busy || 'Saving…');
    let running = false;
    // Greyed out until the step has something to save; hovering it says what is missing.
    function refreshSave() {
      const why = mine.missing?.() || null;
      save.disabled = running || Boolean(why);
      save.title = why || '';
    }
    async function saveStep() {
      running = true;
      refreshSave();
      busy.hidden = false;
      try {
        // From the moment something is written there is no way back; before that (reading a modpack) Back simply stops it.
        const t = await mine.save(() => { if (step !== mine || gone) return false; mine.saving = back.disabled = cancel.disabled = true; return true; });
        if (t) await stepSaved(t);
      } catch (e) {
        if (step === mine && !gone) toast(e.message, 'error');
      } finally {
        mine.saving = back.disabled = cancel.disabled = running = false;
        refreshSave();
        busy.hidden = true;
      }
    }
    if (save) refreshSave();
    stepBox.replaceChildren(back, ...[mine.el].flat());
    stepFoot.replaceChildren(busy, cancel, save);
    showStep(mine.title);
    (mine.focus || $('.tpl-way, select, input', stepBox))?.focus();
  }
  async function stepSaved(t) {
    toast(`Saved template “${t.name}”: ${tplCountText(t.counts)}`, 'good');
    if (gone) return;
    templates = await call('template:list');
    templateId = t.id;
    leftOut = t.skipped.length ? t : null;
    useTemplateDefaults();
    closeStep();
  }

  renderMcSelect();
  autoName();
  loadLoaderVersions();
  const m = modal({
    title: 'New instance',
    onClose: () => { gone = true; },
    keepOpen: (why) => { if (!step) return false; if (why === 'esc' && !step.saving) step.back(); return true; },
    body: [
      stepBox,
      h('div', { class: 'field' }, h('span', { class: 'small muted', style: { fontWeight: 600 } }, 'Start from'), startSeg, templateWrap),
      h('div', { class: 'row ni-name' }, picBtn, h('label', { class: 'field' }, 'Name', nameInput)),
      (() => {
        gameFields.append(
          h('div', { class: 'field' }, h('span', { class: 'small muted', style: { fontWeight: 600 } }, 'Mod loader'), seg, loaderHint),
          h('label', { class: 'field' }, h('span', { class: 'row' }, h('span', { class: 'grow' }, 'Minecraft version'), snapToggle), mcSelectWrap),
          loaderVerBox,
          status);
        return gameFields;
      })(),
      h('div', { class: 'hint' }, 'Want a finished modpack instead? ', h('button', { class: 'linklike', type: 'button', onclick: () => { m.close(); go('browse', { type: 'modpack' }); } }, 'Browse modpacks')),
    ],
    actions: [
      { label: 'Cancel', class: 'ghost' },
      {
        label: 'Create', class: 'primary', icon: 'plus', onClick: async () => {
          if (startMode === 'pack') {
            if (!pickedPack) throw new Error('Choose a modpack first.');
            if (!templateId) throw new Error('Choose a template first.');
            const [pack, tid] = [pickedPack, templateId];
            const no = await call('template:packClash', tid, { source: pack.source, projectId: pack.projectId, versionId: pack.versionId, title: pack.title });
            if (no) throw new Error(no);
            setTimeout(() => packTemplateFlow(pack, tid, nameInput.value.trim()), 0); // the window closes; the install and the review carry on from here
            return;
          }
          if (loader !== 'vanilla' && !loaderVersion) throw new Error('Pick a loader version first');
          const loaderSpec = loader === 'vanilla' ? { type: 'vanilla' } : { type: loader, version: loaderVersion };
          if (startMode === 'template' && !templateId) throw new Error('Make a template first, or start from Blank.');
          if (templateId) {
            // Look everything up first and show the review. The instance is only created once it is confirmed.
            const plan = await call('template:plan', templateId, { mcVersion: mc, loader: loaderSpec });
            const name = nameInput.value.trim();
            setTimeout(() => templateReviewDialog(plan, async (chosen) => {
              const made = await call('inst:create', { name, mcVersion: mc, loader: loaderSpec, iconChoice });
              go('instance', { id: made.id });
              templateInstall(made, plan, chosen, templateId);
            }, { verb: 'Create and install', empty: 'Create instance' }), 0);
            return;
          }
          const inst = await call('inst:create', { name: nameInput.value.trim(), mcVersion: mc, loader: loaderSpec, iconChoice });
          toast(`Created ${inst.name}`, 'good');
          go('instance', { id: inst.id });
        },
      },
    ],
  });
  m.el.append(stepFoot);
}

// ----- export dialog
async function exportDialog(inst, format) {
  const entries = await call('export:entries', inst.id);
  const checks = new Map();
  const name = h('input', { type: 'text', value: inst.name });
  const version = h('input', { type: 'text', value: '1.0.0' });
  const author = h('input', { type: 'text', value: '', placeholder: 'optional' });
  const list = h('div', { class: 'list', style: { maxHeight: '280px', overflow: 'auto' } }, entries.map((e) => {
    const c = h('input', { type: 'checkbox', checked: e.defaultOn });
    checks.set(e.name, c);
    return h('label', { class: 'check', style: { padding: '8px 12px', borderBottom: '1px solid var(--border)' } }, c, icon(e.dir ? 'folder' : 'file', 14), e.name);
  }));
  modal({
    title: format === 'mrpack' ? 'Export as Modrinth pack' : 'Export as CurseForge pack',
    body: [
      h('div', { class: 'form-grid' }, h('label', { class: 'field' }, 'Pack name', name), h('label', { class: 'field' }, 'Version', version), format === 'curseforge' ? h('label', { class: 'field' }, 'Author', author) : null),
      h('div', { class: 'field' }, h('span', { class: 'small muted', style: { fontWeight: 600 } }, 'Include'), list),
      h('div', { class: 'hint' }, format === 'mrpack'
        ? 'Mods that exist on Modrinth are linked, not copied — so the pack stays small and authors get the downloads. Anything else (e.g. CurseForge-only mods) is bundled inside the pack; only share those packs if the mods\' licences allow it.'
        : 'Mods that exist on CurseForge are linked by ID. Anything else (e.g. Modrinth-only mods) is bundled inside the pack; only share those packs if the mods\' licences allow it.'),
    ],
    actions: [
      { label: 'Cancel', class: 'ghost' },
      {
        label: 'Export', class: 'primary', icon: 'upload', onClick: async () => {
          const include = [...checks.entries()].filter(([, c]) => c.checked).map(([n]) => n);
          const r = await call('export:run', inst.id, format, { name: name.value.trim(), version: version.value.trim() || '1.0.0', author: author.value.trim(), include });
          if (!r) return true;
          toast(`Exported: ${r.referenced} files linked, ${r.bundled} bundled.${r.bundledContent.length ? `\nBundled jars/packs: ${r.bundledContent.slice(0, 5).map((x) => x.split('/').pop()).join(', ')}${r.bundledContent.length > 5 ? '…' : ''}` : ''}`, 'good', 9000);
          return false;
        },
      },
    ],
  });
}

// ----- blocked downloads

/** Follows one watch of the Downloads folder. onStatus(status) on every change, onDone() once when everything is in. Returns stop(). */
function followBlocked(sessionId, onStatus, onDone) {
  let over = false;
  const finish = () => { if (over) return; over = true; stop(); onDone(); };
  const offUpdate = on('blocked:update', (e) => { if (e.sessionId === sessionId && !over) onStatus(e.status); });
  const offDone = on('blocked:complete', (e) => { if (e.sessionId === sessionId) finish(); });
  let stopped = false;
  function stop() { if (stopped) return; stopped = true; offUpdate(); offDone(); call('blocked:cancel', sessionId).catch(() => {}); }
  // The file may have been in Downloads already, before anyone was listening.
  call('blocked:status', sessionId).then((st) => { if (st && !stopped) { onStatus(st); if (st.every((s) => s.done)) finish(); } }).catch(() => {});
  return () => { over = true; stop(); };
}

/**
 * The "this pack zip can only be downloaded from CurseForge" part of a window: opens the file's page, watches Downloads and
 * takes a hand-picked zip. onFound() runs once, when the right file is in Junction's cache. Call stop() when the window closes.
 */
function blockedPackPanel(info, onFound) {
  const problem = h('div', { class: 'notice warn blocked-msg', role: 'alert', hidden: true });
  const say = (text) => { problem.hidden = !text; problem.replaceChildren(...(text ? [icon('alert'), h('span', null, text)] : [])); };
  const watching = h('div', { class: 'hint blocked-watch' }, h('div', { class: 'spinner', style: { width: '14px', height: '14px' } }), h('span', null, 'Looking in your Downloads folder…'));
  let sessionId = null;
  let stopFollow = null;
  let closed = false;
  const pick = h('button', { class: 'btn', type: 'button', disabled: true, onclick: async () => {
    pick.disabled = true;
    try { const r = await call('blocked:pickFiles', sessionId); if (r && !closed) say(r.message); } catch (e) { say(e.message); } finally { pick.disabled = false; }
  } }, icon('file', 14), 'Choose file…');
  const el = h('div', { class: 'blocked-pack' },
    h('p', null, `The author of ${info.packName} only allows downloads from the CurseForge website. Download `, h('b', null, info.fileName), ' there, then Junction will pick it up.'),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary', type: 'button', onclick: () => call('shell:open', info.pageUrl) }, icon('external', 14), 'Open on CurseForge'),
      pick),
    watching, problem);
  const found = () => { if (!closed) onFound(); };
  call('pack:watchBlocked', { source: info.source, projectId: info.projectId, versionId: info.versionId }).then((r) => {
    if (r.ready) { found(); return; }
    if (closed) { call('blocked:cancel', r.sessionId).catch(() => {}); return; }
    sessionId = r.sessionId;
    pick.disabled = false;
    watching.lastChild.textContent = `Watching: ${r.downloadsDir}`;
    stopFollow = followBlocked(sessionId, (st) => { if (st[0]?.error) say(st[0].error); }, found);
  }).catch((e) => { watching.hidden = true; say(e.message); });
  return { el, stop: () => { closed = true; stopFollow?.(); } };
}

/** Asks for a blocked pack zip in a window of its own. Resolves true once it is here, false if the window was closed. */
function blockedPackDialog(info) {
  return new Promise((resolve) => {
    let got = false;
    let m = null;
    const panel = blockedPackPanel(info, () => { got = true; queueMicrotask(() => m.close()); });
    m = modal({
      title: `Download ${info.packName} ${info.versionName || ''}`.trim(),
      body: [panel.el],
      actions: [{ label: 'Cancel', class: 'ghost' }],
      backdropClose: false,
      onClose: () => { panel.stop(); resolve(got); },
    });
  });
}

/** call() for the modpack actions: when the pack zip has to come from the CurseForge website, asks for it and tries again. */
async function callPack(channel, ...args) {
  for (;;) {
    const r = await call(channel, ...args);
    if (r?.usedDownload) toast(`Using ${r.usedDownload} from your Downloads folder.`, 'info');
    if (!r?.blockedPack) return r;
    if (!(await blockedPackDialog(r.blockedPack))) return { cancelled: true };
  }
}

function blockedDialog(session, instId) {
  let status = session.status;
  const listBox = h('div', { class: 'list blocked-list' });
  const summary = h('div', { class: 'blocked-sum', 'aria-live': 'polite' });
  const problem = h('div', { class: 'notice warn blocked-msg', role: 'alert', hidden: true });
  const say = (text) => { problem.hidden = !text; problem.replaceChildren(...(text ? [icon('alert'), h('span', null, text)] : [])); };
  const render = () => {
    const added = status.filter((s) => s.done).length;
    summary.textContent = `${added} of ${status.length} added${added < status.length ? ` · ${status.length - added} left` : ''}`;
    listBox.replaceChildren(...status.map((s) => h('div', { class: 'item', style: { gridTemplateColumns: '22px 1fr auto' } },
      s.done ? h('span', { style: { color: 'var(--good)' } }, icon('check')) : h('div', { class: 'spinner', style: { width: '14px', height: '14px' } }),
      h('div', { style: { minWidth: 0 } }, h('div', { class: 'i-title ellipsis' }, s.title), s.error ? h('div', { class: 'i-file blocked-err' }, `⚠ ${s.error}`) : h('div', { class: 'i-file ellipsis', title: s.fileName }, s.fileName)),
      s.done ? h('span', { class: 'badge good plain' }, 'Added') : h('button', { class: 'btn sm', type: 'button', onclick: () => call('shell:open', s.pageUrl) }, icon('external', 14), 'Open on CurseForge'))));
  };
  render();
  let m = null;
  const stop = followBlocked(session.sessionId, (st) => { status = st; render(); }, () => {
    toast('All manual downloads added', 'good');
    status = status.map((s) => ({ ...s, done: true }));
    queueMicrotask(() => m.close());
    if (state.view === 'instance' && state.params.id === instId) go('instance', state.params);
  });
  m = modal({
    title: `${status.length} file${status.length > 1 ? 's' : ''} ${status.length > 1 ? 'need' : 'needs'} a manual download`,
    body: [
      h('p', { style: { margin: 0, lineHeight: 1.5 } }, 'The authors of these files only allow downloads from the CurseForge website. Click each “Open on CurseForge” and download the file in your browser. Junction watches your Downloads folder and puts each file into place.'),
      h('div', { class: 'hint' }, `Watching: ${session.downloadsDir}`),
      summary,
      problem,
      listBox,
    ],
    actions: [
      { label: 'Choose file…', icon: 'file', onClick: async () => { const r = await call('blocked:pickFiles', session.sessionId); if (r) { status = r.status; render(); say(r.message); } return true; } },
      { label: 'Close', class: 'ghost' },
    ],
    onClose: () => { stop(); if (status.some((s) => !s.done)) toast('Stopped watching for manual downloads. Missing files can be added later with “Add files”.', 'warn'); },
  });
}
