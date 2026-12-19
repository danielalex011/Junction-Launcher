'use strict';
// The instance icon editor: a built-in pixel symbol on a colour, your own picture (cropped to a square
// here, checked and saved by the main process), or the first letter of the name. Modpack instances can
// go back to the pack's own picture. Opened by clicking the picture on the instance page, from the
// instance's Settings tab, and by dropping an image on the instance page.

let iconEditorCatalog = null; // { grid, palette, symbols, colors } from icon:catalog, loaded once
const ICON_EDITOR_VIEW = 220; // size of the crop square, in CSS pixels
const ICON_EDITOR_OUT = 256; // size of the saved picture
const ICON_EDITOR_SIZES = [{ px: 72, label: 'Instance page' }, { px: 48, label: 'Library' }, { px: 28, label: 'Lists' }];
const ICON_EDITOR_BROKEN = 'That picture could not be opened. It may be damaged. Try another file, or open it in an image editor and save it again as PNG.';

async function iconEditorLoadCatalog() {
  if (!iconEditorCatalog) iconEditorCatalog = await call('icon:catalog');
  return iconEditorCatalog;
}

/**
 * A symbol on its background colour, size x size CSS pixels: the colour with the symbol's see-through picture
 * (drawing + shadow, made by core/iconart.js) on top, so it looks exactly like the icon.png that is saved.
 */
function iconSymbolTile(cat, symbolId, colorId, size) {
  const sym = cat.symbols.find((s) => s.id === symbolId);
  const bg = cat.colors.find((c) => c.id === colorId);
  return h('span', { class: 'ie-symtile', 'aria-hidden': 'true', style: { width: `${size}px`, height: `${size}px`, background: bg?.hex || 'transparent' } },
    sym && /^data:image\/png;base64,/.test(sym.png) ? h('img', { src: sym.png, alt: '', draggable: 'false' }) : null);
}

/**
 * Opens the editor. `file` (a path) starts on "Your picture" with that image, e.g. after a drop.
 * `draft`: for an instance that isn't made yet (the New instance window). Nothing is saved; Save calls draft(choice) with
 * { kind: 'symbol', symbol, color, picked: true } | { kind: 'image', dataUrl } | { kind: 'recentImage', file, dataUrl } | { kind: 'letter' }.
 * `choice` is what the window shows now.
 */
async function openIconEditor(inst, { file = null, draft = null, choice = null } = {}) {
  let cat;
  try { cat = await iconEditorLoadCatalog(); } catch (e) { toast(e.message, 'error'); return; }
  const custom = typeof inst.icon === 'string' && inst.icon.startsWith('local:');
  const style = inst.iconStyle && cat.symbols.some((s) => s.id === inst.iconStyle.symbol) && cat.colors.some((c) => c.id === inst.iconStyle.color) ? inst.iconStyle : null;
  const seed = [...String(inst.id || inst.name || '')].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  const sel = {
    mode: 'current', // current | symbol | image | recentImage | letter
    symbol: style?.symbol || cat.symbols[seed % cat.symbols.length].id,
    color: style?.color || cat.colors[seed % cat.colors.length].id,
    img: null, imgName: '', zoom: 1, ox: 0, oy: 0, recent: null,
  };
  let tab = file || (custom && !style) ? 'image' : 'symbol';
  if (draft && choice?.kind === 'symbol' && style) sel.mode = 'symbol';
  if (draft && choice?.kind === 'letter') { sel.mode = 'letter'; tab = 'letter'; }
  const label = (inst.name || '?').trim();

  // ---- preview ----
  const previewRow = h('div', { class: 'ie-sizes' });
  function previewTile(px) {
    if (sel.mode === 'symbol') return h('span', { class: 'ie-tile', style: { width: `${px}px`, height: `${px}px` } }, iconSymbolTile(cat, sel.symbol, sel.color, px));
    if (sel.mode === 'image' && sel.img) {
      const c = document.createElement('canvas');
      c.className = 'ie-tile';
      c.width = px * 2; c.height = px * 2;
      c.style.width = `${px}px`; c.style.height = `${px}px`;
      iconEditorDraw(c.getContext('2d'), c.width);
      return c;
    }
    if (sel.mode === 'recentImage') return h('img', { class: 'ie-tile', src: sel.recent.dataUrl, alt: '', style: { width: `${px}px`, height: `${px}px` } });
    if (sel.mode === 'letter') return h('span', { class: 'ie-tile ie-letter', style: { width: `${px}px`, height: `${px}px`, background: hashColor(label), fontSize: `${Math.round(px * 0.42)}px` } }, label[0]?.toUpperCase() || '?');
    const now = avatar(inst);
    now.classList.add('ie-tile');
    now.style.width = `${px}px`; now.style.height = `${px}px`; now.style.fontSize = `${Math.round(px * 0.42)}px`;
    return now;
  }
  function drawPreview() {
    previewRow.replaceChildren(...ICON_EDITOR_SIZES.map((s) => h('div', { class: 'ie-size' }, previewTile(s.px), h('span', { class: 'faint small' }, s.label))));
    saveBtn().disabled = sel.mode === 'current' || (sel.mode === 'image' && !sel.img);
  }

  // ---- symbol tab ----
  const symbolGrid = h('div', { class: 'ie-symbols', role: 'listbox', 'aria-label': 'Symbols' });
  const colorRow = h('div', { class: 'ie-colors', role: 'listbox', 'aria-label': 'Background colour' });
  function drawSymbols() {
    symbolGrid.replaceChildren(...cat.symbols.map((s) => h('button', {
      type: 'button', class: `ie-sym${sel.mode === 'symbol' && sel.symbol === s.id ? ' on' : ''}`, title: s.name, 'aria-label': s.name, role: 'option', 'aria-selected': String(sel.mode === 'symbol' && sel.symbol === s.id),
      onclick: () => { sel.symbol = s.id; sel.mode = 'symbol'; drawAll(); },
    }, iconSymbolTile(cat, s.id, sel.color, 36))));
    colorRow.replaceChildren(...cat.colors.map((c) => h('button', {
      type: 'button', class: `ie-color${sel.color === c.id ? ' on' : ''}`, title: c.name, 'aria-label': c.name, role: 'option', 'aria-selected': String(sel.color === c.id), style: { background: c.hex },
      onclick: () => { sel.color = c.id; sel.mode = 'symbol'; drawAll(); },
    })));
  }
  const symbolPane = h('div', { class: 'ie-pane' },
    h('div', { class: 'row', style: { justifyContent: 'space-between' } },
      h('span', { class: 'small muted', style: { fontWeight: 600 } }, 'Symbol'),
      h('button', { class: 'btn sm', type: 'button', title: 'A random symbol and colour', onclick: () => {
        const pick = (list, not) => { const pool = list.filter((x) => x.id !== not); return pool[Math.floor(Math.random() * pool.length)].id; };
        sel.symbol = pick(cat.symbols, sel.symbol);
        sel.color = pick(cat.colors, sel.color);
        sel.mode = 'symbol';
        drawAll();
      } }, icon('refresh', 14), 'Randomize')),
    symbolGrid,
    h('span', { class: 'small muted', style: { fontWeight: 600 } }, 'Background'),
    colorRow);

  // ---- picture tab ----
  const stage = document.createElement('canvas');
  stage.className = 'ie-stage';
  stage.width = ICON_EDITOR_VIEW * 2; stage.height = ICON_EDITOR_VIEW * 2;
  stage.style.width = `${ICON_EDITOR_VIEW}px`; stage.style.height = `${ICON_EDITOR_VIEW}px`;
  const zoom = h('input', { type: 'range', min: 1, max: 4, step: 0.01, value: 1, 'aria-label': 'Zoom' });
  const picErr = h('div', { class: 'notice bad', hidden: true });
  const picName = h('span', { class: 'small muted ellipsis' });
  const cropBox = h('div', { class: 'ie-crop', hidden: true }, stage,
    h('div', { class: 'row ie-zoom' }, icon('search', 14), zoom),
    h('div', { class: 'hint' }, 'Drag the picture to move it. Only the square is kept.'));
  const chooseBtn = h('button', { class: 'btn', type: 'button', onclick: () => pickPicture() }, icon('file'), 'Choose a picture…');
  const currentPic = custom && !style ? h('div', { class: 'row', style: { gap: '10px' } }, avatar(inst, 'sm'), h('span', { class: 'small muted' }, 'This is the picture you use now.')) : null;
  const picturePane = h('div', { class: 'ie-pane' },
    h('div', { class: 'row', style: { gap: '10px' } }, chooseBtn, picName),
    h('div', { class: 'hint' }, 'PNG, JPG, WebP or GIF (the first frame), up to 5 MB.'),
    picErr, currentPic, cropBox);

  function clampCrop() {
    const { img } = sel;
    if (!img) return;
    const sc = (ICON_EDITOR_VIEW / Math.min(img.naturalWidth, img.naturalHeight)) * sel.zoom;
    const w = img.naturalWidth * sc; const hgt = img.naturalHeight * sc;
    sel.ox = Math.min(0, Math.max(ICON_EDITOR_VIEW - w, sel.ox));
    sel.oy = Math.min(0, Math.max(ICON_EDITOR_VIEW - hgt, sel.oy));
  }
  /** Draws the cropped picture into a square of `out` pixels. */
  function iconEditorDraw(g, out) {
    const { img } = sel;
    if (!img || !g) return;
    const sc = (ICON_EDITOR_VIEW / Math.min(img.naturalWidth, img.naturalHeight)) * sel.zoom;
    const f = out / ICON_EDITOR_VIEW;
    g.clearRect(0, 0, out, out);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, sel.ox * f, sel.oy * f, img.naturalWidth * sc * f, img.naturalHeight * sc * f);
  }
  let previewQueued = false;
  function redrawCrop() {
    iconEditorDraw(stage.getContext?.('2d'), stage.width);
    if (!previewQueued) { previewQueued = true; requestAnimationFrame(() => { previewQueued = false; drawPreview(); }); }
  }
  function showPicError(msg) {
    picErr.replaceChildren(icon('alert'), h('span', null, msg));
    picErr.hidden = false;
  }
  function loadPicture(info) {
    picErr.hidden = true;
    const img = new Image();
    img.onload = () => {
      if (!img.naturalWidth || !img.naturalHeight) { showPicError(ICON_EDITOR_BROKEN); return; }
      sel.img = img; sel.imgName = info.name || ''; sel.zoom = 1; zoom.value = 1;
      const sc = ICON_EDITOR_VIEW / Math.min(img.naturalWidth, img.naturalHeight);
      sel.ox = (ICON_EDITOR_VIEW - img.naturalWidth * sc) / 2; sel.oy = (ICON_EDITOR_VIEW - img.naturalHeight * sc) / 2;
      sel.mode = 'image';
      picName.textContent = sel.imgName;
      cropBox.hidden = false;
      if (currentPic) currentPic.hidden = true;
      tab = 'image';
      drawAll();
      redrawCrop();
    };
    img.onerror = () => showPicError(ICON_EDITOR_BROKEN);
    img.src = info.dataUrl;
  }
  async function pickPicture(path) {
    try {
      const info = path ? await call('icon:readImage', path) : await call('icon:pickImage');
      if (info) loadPicture(info);
    } catch (e) { showPicError(e.message); }
  }
  zoom.addEventListener('input', () => {
    const old = sel.zoom; const next = Number(zoom.value) || 1;
    const c = ICON_EDITOR_VIEW / 2; // zoom around the middle of the square
    sel.ox = c - ((c - sel.ox) * next) / old; sel.oy = c - ((c - sel.oy) * next) / old;
    sel.zoom = next; clampCrop(); redrawCrop();
  });
  let drag = null;
  stage.addEventListener('pointerdown', (e) => { if (!sel.img) return; drag = { x: e.clientX, y: e.clientY, ox: sel.ox, oy: sel.oy }; stage.setPointerCapture?.(e.pointerId); });
  stage.addEventListener('pointermove', (e) => { if (!drag) return; sel.ox = drag.ox + e.clientX - drag.x; sel.oy = drag.oy + e.clientY - drag.y; clampCrop(); redrawCrop(); });
  stage.addEventListener('pointerup', () => { drag = null; });
  stage.addEventListener('wheel', (e) => { if (!sel.img) return; e.preventDefault(); zoom.value = Math.min(4, Math.max(1, sel.zoom - e.deltaY / 500)); zoom.dispatchEvent(new Event('input')); }, { passive: false });

  // ---- letter tab ----
  const letterPane = h('div', { class: 'ie-pane' },
    h('div', { class: 'row', style: { gap: '12px' } },
      h('span', { class: 'ie-tile ie-letter', style: { width: '48px', height: '48px', background: hashColor(label), fontSize: '20px' } }, label[0]?.toUpperCase() || '?'),
      h('span', { class: 'muted' }, 'The first letter of the name on a colour. It changes when you rename the instance.')));

  // ---- recents ----
  const recentRow = h('div', { class: 'ie-recents' });
  call('icon:recents').then((list) => {
    if (!list?.length) { recentRow.replaceChildren(h('span', { class: 'faint small' }, 'Pictures you pick show up here.')); return; }
    recentRow.replaceChildren(...list.map((r) => h('button', {
      type: 'button', class: 'ie-recent', title: r.kind === 'symbol' ? `${cat.symbols.find((s) => s.id === r.symbol)?.name || ''} on ${cat.colors.find((c) => c.id === r.color)?.name || ''}` : 'A picture you used',
      onclick: () => {
        if (r.kind === 'symbol') { sel.symbol = r.symbol; sel.color = r.color; sel.mode = 'symbol'; tab = 'symbol'; } else { sel.recent = r; sel.mode = 'recentImage'; }
        drawAll();
      },
    }, r.kind === 'symbol' ? iconSymbolTile(cat, r.symbol, r.color, 32) : h('img', { src: r.dataUrl, alt: '', width: 32, height: 32 }))));
  }).catch(() => recentRow.replaceChildren());

  // ---- layout ----
  const TABS = [['symbol', 'Symbol'], ['image', 'Your picture'], ['letter', 'Letter']];
  const tabBar = h('div', { class: 'seg ie-tabs' });
  const paneBox = h('div');
  function drawTabs() {
    tabBar.replaceChildren(...TABS.map(([k, l]) => h('button', {
      type: 'button', class: tab === k ? 'on' : '', onclick: () => {
        tab = k;
        if (k === 'symbol') sel.mode = 'symbol';
        else if (k === 'letter') sel.mode = 'letter';
        else if (sel.img) sel.mode = 'image';
        drawAll();
        if (k === 'image' && sel.img) redrawCrop();
      },
    }, l)));
    paneBox.replaceChildren(tab === 'symbol' ? symbolPane : tab === 'image' ? picturePane : letterPane);
  }
  function drawAll() { drawTabs(); drawSymbols(); drawPreview(); }

  const body = h('div', { class: 'ie-grid' },
    h('div', { class: 'ie-main' }, tabBar, paneBox),
    h('div', { class: 'ie-side' },
      h('span', { class: 'small muted', style: { fontWeight: 600 } }, 'Preview'),
      previewRow,
      h('span', { class: 'small muted', style: { fontWeight: 600 } }, 'Recent'),
      recentRow));

  const done = (r, msg) => {
    toast(msg, 'good');
    if (typeof iconEditorAfterSave === 'function') iconEditorAfterSave(inst, r);
  };
  const dlg = modal({
    title: inst.name ? `Picture for ${inst.name}` : 'Picture for the new instance',
    wide: true,
    body,
    actions: [
      ...(inst.packIcon && !draft ? [{ label: 'Reset to pack icon', class: 'ghost', icon: 'undo', onClick: async () => done(await call('icon:resetPack', inst.id), 'Back to the modpack\'s picture') }] : []),
      { label: 'Cancel', class: 'ghost' },
      { label: 'Save', class: 'primary', icon: 'check', onClick: async () => {
        let pick = null;
        if (sel.mode === 'symbol') pick = { kind: 'symbol', symbol: sel.symbol, color: sel.color, picked: true };
        else if (sel.mode === 'recentImage') pick = { kind: 'recentImage', file: sel.recent.file, dataUrl: sel.recent.dataUrl };
        else if (sel.mode === 'letter') pick = { kind: 'letter' };
        else if (sel.mode === 'image' && sel.img) {
          const out = document.createElement('canvas');
          out.width = ICON_EDITOR_OUT; out.height = ICON_EDITOR_OUT;
          iconEditorDraw(out.getContext('2d'), ICON_EDITOR_OUT);
          try { pick = { kind: 'image', dataUrl: out.toDataURL('image/png') }; } catch { throw new Error(ICON_EDITOR_BROKEN); }
        }
        if (!pick) return undefined;
        if (draft) { draft(pick); return undefined; }
        let r;
        if (pick.kind === 'symbol') r = await call('icon:setSymbol', inst.id, { symbol: pick.symbol, color: pick.color });
        else if (pick.kind === 'recentImage') r = await call('icon:useRecent', inst.id, pick.file);
        else if (pick.kind === 'letter') r = await call('icon:setLetter', inst.id);
        else r = await call('icon:setImage', inst.id, pick.dataUrl);
        done(r, 'Picture updated');
        return undefined;
      } },
    ],
  });
  dlg.el.classList.add('fit', 'ie-modal');
  const saveBtn = () => [...dlg.el.querySelectorAll('button')].find((b) => b.textContent === 'Save') || {};
  drawAll();
  if (file) pickPicture(file);
  return dlg;
}

/** After the editor saved: show the new picture where the instance is on screen. */
function iconEditorAfterSave(inst) {
  if (state.view === 'instance' && state.params.id === inst.id) go('instance', state.params);
  else if (state.view === 'library' || state.view === 'home') go(state.view, state.params);
}
