'use strict';
// Instance groups: the Library's sections, and the windows that make and change them. Plain script: shares one global scope with the other src/renderer files (load order is in index.html).
// A group is only a name on its instances (instance.json `group`), so one without instances doesn't exist.

const groupKey = (name) => (name || '').toLowerCase(); // '' = the instances without a group

/** The Library's sections, by name, the instances without a group last. One nameless section when there are no groups. */
function librarySections(list) {
  const by = new Map();
  for (const inst of list) {
    const key = groupKey(inst.group);
    if (!by.has(key)) by.set(key, { key, name: inst.group || null, items: [] });
    by.get(key).items.push(inst);
  }
  return [...by.values()].sort((a, b) => !a.name - !b.name || String(a.name).localeCompare(String(b.name), undefined, { numeric: true, sensitivity: 'base' }));
}

/** The names of all groups, in the Library's order. */
const groupNames = (list) => librarySections(list).map((s) => s.name).filter(Boolean);

/** Draws the Library again after a change, at the same scroll position. Other pages don't show groups. */
async function groupsChanged() {
  if (state.view !== 'library') return;
  const top = view().scrollTop;
  await go('library');
  view().scrollTop = top;
}

/**
 * The cards of the Library: one plain grid, or a foldable section per group. card(inst) draws one card.
 * shown() says what to show: { items, searching }; while searching, every group with a match is open. Returns { el, draw }.
 */
function libraryGroups(list, card, shown = () => ({ items: list, searching: false })) {
  const box = h('div');
  const folded = new Set(state.settings?.libraryGroupsCollapsed || []);
  let dragged = null; // the instance whose card is being dragged to another group
  const stopDrag = () => { dragged = null; box.querySelectorAll('.lib-group').forEach((s) => { s.classList.remove('drop-here'); if (s.classList.contains('lib-out')) s.hidden = true; }); };
  const draw = () => {
    const { items, searching } = shown();
    const all = librarySections(list);
    if (!items.length) { box.replaceChildren(h('div', { class: 'empty' }, h('h2', null, 'No instance matches that'), h('div', null, 'Try part of its name, a Minecraft version, a loader or a group.'))); return; }
    if (all.length === 1 && !all[0].name) { box.replaceChildren(h('div', { class: 'grid' }, items.map(card))); return; }
    const toggle = (s) => {
      if (folded.has(s.key)) folded.delete(s.key); else folded.add(s.key);
      const patch = { libraryGroupsCollapsed: all.map((x) => x.key).filter((k) => folded.has(k)) }; // groups that are gone are forgotten
      state.settings = Object.assign(state.settings || {}, patch);
      call('settings:set', patch).catch((e) => toast(e.message, 'error'));
      draw();
    };
    const dragCard = (inst) => {
      const el = card(inst);
      el.setAttribute('draggable', 'true');
      el.addEventListener('dragstart', (e) => {
        dragged = inst;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('application/x-junction-instance', inst.id); // not text: nothing else should take it
        setTimeout(() => { if (dragged && out) out.hidden = false; }, 0); // changing the page during dragstart itself would end the drag
      });
      el.addEventListener('dragend', stopDrag);
      return el;
    };
    const dropOn = (el, s) => {
      const other = () => dragged && groupKey(dragged.group) !== s.key;
      el.addEventListener('dragover', (e) => {
        if (!dragged) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = other() ? 'move' : 'none';
        el.classList.toggle('drop-here', Boolean(other()));
      });
      el.addEventListener('dragleave', (e) => { if (!e.relatedTarget || !el.contains(e.relatedTarget)) el.classList.remove('drop-here'); });
      el.addEventListener('drop', async (e) => {
        const inst = other() ? dragged : null;
        stopDrag();
        if (!inst) return;
        e.preventDefault();
        try {
          await call('group:set', inst.id, s.name || '');
          toast(s.name ? `${inst.name} is in ${s.name}` : `${inst.name} is in no group`, 'good');
          await groupsChanged();
        } catch (err) { toast(err.message, 'error'); }
      });
      return el;
    };
    const sections = librarySections(items);
    // A place to drop a card to take it out of its group, when the page has no "No group" section. Shown while dragging.
    const out = sections.some((s) => !s.name) ? null
      : dropOn(h('section', { class: 'lib-group lib-out', hidden: true }, h('div', { class: 'lib-group-head cgroup' }, h('span', { class: 'cg-label' }, 'No group'), h('span', { class: 'hint' }, 'Drop here to take it out of its group'))), { key: '', name: null });
    box.replaceChildren(...sections.map((s) => {
      const shut = !searching && folded.has(s.key);
      const menu = (anchor) => popupMenu(anchor, [
        { label: 'Edit group…', icon: 'edit', onClick: () => groupDialog(s.name) },
        { label: 'Remove group', icon: 'x', onClick: () => removeGroup(all.find((x) => x.key === s.key)) },
      ]);
      const playing = shut && s.items.some((i) => state.running.get(i.id) === 'running');
      return dropOn(h('section', { class: 'lib-group' },
        h('div', { class: `lib-group-head cgroup${shut ? ' folded' : ''}`, oncontextmenu: s.name ? (e) => { e.preventDefault(); menu(pointAnchor(e.clientX, e.clientY)); } : null },
          h('button', { class: 'cg-toggle', type: 'button', 'aria-expanded': String(!shut), disabled: searching, title: searching ? 'Groups stay open while you search' : shut ? 'Show this group' : 'Fold this group', onclick: () => toggle(s) },
            icon('chevronDown', 16),
            h('span', { class: 'cg-label ellipsis' }, s.name || 'No group'),
            h('span', { class: 'count' }, String(s.items.length)),
            playing ? h('span', { class: 'state-dot', title: 'An instance in this group is running' }) : null),
          s.name ? h('button', { class: 'btn ghost icon sm', type: 'button', title: `Options for ${s.name}`, onclick: (e) => menu(e.currentTarget) }, icon('more', 16)) : null),
        shut ? null : h('div', { class: 'grid' }, s.items.map(dragCard))), s);
    }), out);
  };
  draw();
  return { el: box, draw };
}

/** The instances stay; they only move to "No group". */
async function removeGroup(section) {
  const n = section.items.length;
  if (!(await confirmDialog(`Remove the group ${section.name}?`, `Its ${n === 1 ? 'instance moves' : `${n} instances move`} to “No group”. Nothing is deleted.`, 'Remove group'))) return;
  try {
    await call('group:remove', section.name);
    toast(`Removed the group ${section.name}`, 'good');
    await groupsChanged();
  } catch (e) { toast(e.message, 'error'); }
}

/** Makes a group, or changes one (`group` = its name): the name, and which instances are in it. */
async function groupDialog(group = null) {
  let list;
  try { list = await call('inst:list'); } catch (e) { toast(e.message, 'error'); return; }
  const inIt = (i) => Boolean(group) && groupKey(i.group) === groupKey(group);
  const picked = new Set(list.filter(inIt).map((i) => i.id));
  const name = h('input', { type: 'text', value: group || '', maxlength: '40', placeholder: 'For example: Modpacks, With friends, Testing', 'aria-label': 'Group name' });
  const count = h('div', { class: 'hint' });
  const sync = () => { count.textContent = `${picked.size} of ${list.length} ticked. An instance is in one group at a time.`; };
  // Its own instances first, then those without a group.
  const rows = [...list].sort((a, b) => inIt(b) - inIt(a) || Boolean(a.group) - Boolean(b.group)).map((i) => ({
    text: `${i.name} ${instSubtitle(i)} ${i.group || ''}`.toLowerCase(),
    el: h('label', { class: 'item pick-row' },
      h('input', { type: 'checkbox', checked: picked.has(i.id), onchange: (e) => { if (e.target.checked) picked.add(i.id); else picked.delete(i.id); sync(); } }),
      avatar(i, 'sm'),
      h('div', { class: 'ellipsis' }, h('div', { class: 'ellipsis' }, i.name),
        h('div', { class: 'faint small ellipsis' }, i.group && !inIt(i) ? `${instSubtitle(i)} · now in ${i.group}` : instSubtitle(i)))),
  }));
  const none = h('div', { class: 'hint', hidden: true, style: { padding: '12px' } }, 'No instance matches that.');
  const search = h('input', { type: 'search', placeholder: 'Find an instance', 'aria-label': 'Find an instance', oninput: (e) => {
    const q = e.target.value.trim().toLowerCase();
    for (const r of rows) r.el.hidden = !r.text.includes(q);
    none.hidden = rows.some((r) => !r.el.hidden);
  } });
  sync();
  modal({
    title: group ? `Edit ${group}` : 'New group',
    body: [
      h('label', { class: 'field' }, 'Name', name),
      h('div', { class: 'field' }, 'Instances', search, h('div', { class: 'list pick-list' }, rows.map((r) => r.el), none), count),
    ],
    actions: [
      { label: 'Cancel', class: 'ghost' },
      { label: group ? 'Save' : 'Create group', class: 'primary', onClick: async () => {
        if (!name.value.trim()) throw new Error('Type a name for the group first.');
        if (!picked.size) throw new Error(group ? 'Tick at least one instance. To take the group away, pick Remove group in its menu.' : 'Tick at least one instance for the group.');
        const r = await call('group:save', { name: name.value, from: group, ids: [...picked] });
        toast(group ? `Saved the group ${r.name}` : `${picked.size} instance${picked.size === 1 ? '' : 's'} in ${r.name}`, 'good');
        await groupsChanged();
      } },
    ],
  });
  name.focus();
}

/** One instance: pick a group, type a new one, or leave it empty for none. */
async function moveToGroupDialog(inst) {
  let names;
  let now;
  try {
    const list = await call('inst:list');
    names = groupNames(list);
    now = list.find((i) => i.id === inst.id)?.group || null;
  } catch (e) { toast(e.message, 'error'); return; }
  const name = h('input', { type: 'text', value: now || '', maxlength: '40', placeholder: 'No group', 'aria-label': 'Group', oninput: () => mark() });
  const chips = names.map((n) => h('button', { class: 'chip', type: 'button', onclick: () => { name.value = groupKey(name.value) === groupKey(n) ? '' : n; mark(); } }, n));
  const mark = () => chips.forEach((c, i) => c.classList.toggle('on', groupKey(names[i]) === groupKey(name.value.trim())));
  mark();
  modal({
    title: `Group for ${inst.name}`,
    body: [
      chips.length ? h('div', { class: 'chips' }, chips) : null,
      h('label', { class: 'field' }, 'Group', name),
      h('div', { class: 'hint' }, `${chips.length ? 'Pick a group, or type' : 'Type'} a name to make a new one. Leave it empty for no group.`),
    ],
    actions: [
      { label: 'Cancel', class: 'ghost' },
      { label: 'Save', class: 'primary', onClick: async () => {
        const r = await call('group:set', inst.id, name.value);
        toast(r.name ? `${inst.name} is in ${r.name}` : `${inst.name} is in no group`, 'good');
        await groupsChanged();
      } },
    ],
  });
  name.focus();
}
